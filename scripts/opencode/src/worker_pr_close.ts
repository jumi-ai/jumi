import {
  type FollowUpWakeCauseStore,
  type PgFollowUpWakeCauseStore,
  payloadGenerationOf,
} from "./followup_wake_causes.ts";
import type { JobKind, ReviewJobRecord } from "./review_jobs.ts";
import type { RouterSitStore } from "./router_sits.ts";
import type { SqlClient } from "./sql_client.ts";
import { isQueueUnavailable, pgTextArrayLiteral } from "./sql_client.ts";
import type { StrictRefreshSlotStore } from "./strict_refresh_queue.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Worker close/settle ledger primitives for already-closed or merged pulls
 * (issue #1098). Queued conflict/follow-up rows stop by exact repository and
 * PR number; leased rows are flagged so the running job settles itself.
 * Follow-up wake causes park generation-scoped with no promotion, so stale
 * pending triggers never promote and a newer reopen wake stays pending.
 * Implement rows, other PRs, and other repos are untouched.
 *
 * The row-mapping and wake helpers below mirror `review_jobs.ts` so this
 * module owns the close path with a single dependency direction:
 * `review_jobs.ts` imports these operations, and this module only ever calls
 * back into the stores through explicit callbacks (plus erased type imports).
 */

export function asRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

export function num(value: unknown): number {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return value;
  if (typeof value === "string" && value !== "") return Number(value);
  throw new Error(`expected number, got ${typeof value}`);
}

export function str(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  return String(value);
}

/** Follow-up wake-cause park reasons (mirrors `review_jobs.ts`). */
export const WAKE_PARK_CANCELLED = "cancelled";
export const WAKE_PARK_DROPPED = "dropped";
export const WAKE_PARK_OBSOLETE_HEAD = "obsolete-head";
export const WAKE_PARK_GENERATION_RESET = "generation-reset";

export function isFollowUpKind(kind: JobKind | string | null | undefined): boolean {
  return kind === "follow-up";
}

/** Per-key advisory serialization for follow-up wake handling (Postgres). */
export async function pgLockWakeKeys(tx: SqlClient, keys: readonly string[]): Promise<void> {
  const sorted = [...new Set(keys)].sort();
  for (const key of sorted) {
    await tx.unsafe(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [key]);
  }
}

export function pgPayloadGeneration(payload: unknown): number {
  let parsed: unknown = payload;
  if (typeof payload === "string") {
    try {
      parsed = JSON.parse(payload);
    } catch {
      return 0;
    }
  }
  return payloadGenerationOf(parsed);
}

export function payloadGeneration(payload: unknown): number {
  return payloadGenerationOf(payload);
}

/**
 * Predicate matching a jsonb payload stored as an object string scalar.
 * Pre-#1412 writers (including old-image job pods still running during a
 * rollout) bind `JSON.stringify(payload)` to `::jsonb`, so the object lands as
 * a jsonb string scalar. Shared by the migration unwrap and SQL generation
 * fences so a row written after the router's one-time migrate() still reads
 * its generation. The type and prefix guards keep the cast off any other scalar.
 */
export function payloadObjectScalarPredicate(col = "payload"): string {
  return `jsonb_typeof(${col}) = 'string' AND (${col} #>> '{}') ~ '^[[:space:]]*[{]'`;
}

/** Scalar-aware SQL text extraction for `payload.generation` (NULL when absent). */
export function payloadGenerationTextExpr(col = "payload"): string {
  return `COALESCE(${col}->>'generation', CASE WHEN ${payloadObjectScalarPredicate(col)} THEN ((${col} #>> '{}')::jsonb)->>'generation' END)`;
}

/** Scalar-aware SQL numeric extraction for `payload.generation` (0 when absent or non-numeric). */
export function payloadGenerationNumberExpr(col = "payload", cast: "integer" | "bigint" = "integer"): string {
  const text = payloadGenerationTextExpr(col);
  return `CASE WHEN ${text} ~ '^-?[0-9]+$' THEN (${text})::${cast} ELSE 0 END`;
}

export async function pgLatchGenerationTx(
  tx: SqlClient,
  owner: string,
  repo: string,
  issueNumber: number | null
): Promise<number> {
  if (issueNumber == null) return 0;
  const rows = asRows<{ generation: unknown }>(
    await tx.unsafe(`SELECT generation FROM issue_skip_latches WHERE owner = $1 AND repo = $2 AND issue_number = $3`, [
      owner,
      repo,
      issueNumber,
    ])
  );
  return rows[0] ? num(rows[0].generation) : 0;
}

/**
 * Promote the oldest still-valid pending cause for `key` into an ordinary
 * queued follow-up row. Must run inside the caller's transaction while the
 * caller holds `pg_advisory_xact_lock(hashtext(key))`, so a racing admission
 * (lock, recheck active row, then record pending or insert ordinary) cannot
 * slip between the settle and the promotion. Returns 1 when a row was
 * promoted, 0 otherwise. An in-flight insert conflict leaves the cause
 * pending only behind an actual queued/leased successor.
 */
export async function pgPromoteOldestPendingTx(
  tx: SqlClient,
  wakeCauses: PgFollowUpWakeCauseStore,
  key: string
): Promise<number> {
  const pending = await wakeCauses.peekOldestPending(key, tx);
  if (!pending) return 0;
  const inflight = asRows<{ one: unknown }>(
    await tx.unsafe(`SELECT 1 AS one FROM review_jobs WHERE job_key = $1 AND state IN ('queued', 'leased') LIMIT 1`, [
      key,
    ])
  );
  if (inflight.length > 0) return 0;
  const inserted = asRows<{ id: unknown }>(
    await tx.unsafe(
      `INSERT INTO review_jobs (
         job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state, attempt
       ) VALUES ($1, 'follow-up', $2, $3, $4, $5, $6, $7::jsonb, $8, 'queued', 0)
       ON CONFLICT (job_key) WHERE state IN ('queued', 'leased')
       DO NOTHING
       RETURNING id`,
      [
        pending.jobKey,
        pending.owner,
        pending.repo,
        pending.prNumber,
        pending.headSha,
        pending.issueNumber,
        // Bound object, not a pre-stringified string: Bun JSON-encodes values
        // for a ::jsonb target, so a string lands as a jsonb string scalar.
        pending.payload,
        pending.delivery,
      ]
    )
  );
  if (inserted.length === 0) {
    const recheck = asRows<{ one: unknown }>(
      await tx.unsafe(`SELECT 1 AS one FROM review_jobs WHERE job_key = $1 AND state IN ('queued', 'leased') LIMIT 1`, [
        key,
      ])
    );
    // Conflict behind a real successor: leave pending for the next settle.
    // No successor means the conflict came from nowhere; leave pending rather
    // than strand with a silent drop (the next settle re-attempts).
    void recheck;
    return 0;
  }
  const newId = num(inserted[0].id);
  const ok = await wakeCauses.markPromoted(pending.id, newId, tx);
  if (!ok) {
    await tx.unsafe(`DELETE FROM review_jobs WHERE id = $1`, [newId]);
    return 0;
  }
  return 1;
}

/** Ledger/log reason for worker rows settled obsolete because their pull closed or merged. No sticky write. */
export const PR_CLOSED_OBSOLETE_REASON = "PR is closed";

/** Ledger/log reason variant for merged pulls; equally obsolete, never promoted. */
export const PR_MERGED_OBSOLETE_REASON = "PR is already merged";

/** True when a settle reason marks a worker row obsolete because its pull closed or merged. */
export function isClosedPrObsoleteReason(reason: string | null | undefined): boolean {
  return reason === PR_CLOSED_OBSOLETE_REASON || reason === PR_MERGED_OBSOLETE_REASON;
}

/** Explicit callbacks into the memory store's locked internals. */
export interface MemoryCloseLedger {
  rows: ReviewJobRecord[];
  wakeCauses: FollowUpWakeCauseStore;
  sits: Pick<RouterSitStore, "isPullClosed">;
  latchGenerationFor: (owner: string, repo: string, issueNumber: number | null) => number;
  promote: (key: string) => Promise<number>;
  runExclusive: <T>(fn: () => T | Promise<T>) => Promise<T>;
}

/**
 * Close/merge settle for worker rows (memory): queued conflict/follow-up rows
 * for the exact repository and PR number become `cancelled`; leased rows stay
 * `leased` but are flagged `cancel_requested`. Stale pending triggers park
 * with no promotion, so a newer reopen wake stays pending. Returns queued
 * rows cancelled.
 */
export function cancelMemoryWorkerJobsForPull(
  ledger: MemoryCloseLedger,
  owner: string,
  repo: string,
  prNumber: number
): Promise<number> {
  return ledger.runExclusive(async () => {
    const now = Date.now();
    type Affected = { key: string; generation: number; kind: string };
    const affected: Affected[] = [];
    let n = 0;
    for (const row of ledger.rows) {
      if (row.owner !== owner || row.repo !== repo || row.prNumber !== prNumber) continue;
      const kind = row.kind || "review";
      if (kind !== "follow-up" && kind !== "conflict") continue;
      if (row.state !== "queued" && row.state !== "leased") continue;
      affected.push({ key: row.jobKey, generation: payloadGeneration(row.payload), kind });
    }
    affected.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const row of ledger.rows) {
      if (row.owner !== owner || row.repo !== repo || row.prNumber !== prNumber) continue;
      const kind = row.kind || "review";
      if (kind !== "follow-up" && kind !== "conflict") continue;
      if (row.state === "queued") {
        row.state = "cancelled";
        row.leasedBy = null;
        row.leasedUntil = null;
        delete row.leasedStartedAt;
        row.cancelRequested = false;
        row.error = null;
        row.updatedAt = now;
        n++;
      } else if (row.state === "leased") {
        row.cancelRequested = true;
        row.updatedAt = now;
      }
    }
    const latchGenByIssue = new Map<number | null, number>();
    for (const entry of affected) {
      if (!isFollowUpKind(entry.kind)) continue;
      const row = ledger.rows.find((r) => r.jobKey === entry.key);
      const issueNumber = row?.issueNumber ?? null;
      let latchGen = latchGenByIssue.get(issueNumber);
      if (latchGen === undefined) {
        latchGen = ledger.latchGenerationFor(owner, repo, issueNumber);
        latchGenByIssue.set(issueNumber, latchGen);
      }
      if (latchGen > 0) {
        await ledger.wakeCauses.parkPendingForKey(entry.key, WAKE_PARK_GENERATION_RESET, {
          generation: latchGen,
        });
      }
      await ledger.wakeCauses.parkPendingForKey(entry.key, WAKE_PARK_CANCELLED, {
        generation: entry.generation + 1,
      });
      // No promotion: a closed PR must not promote stale pending triggers,
      // and a newer reopen wake (higher generation) stays pending.
    }
    return n;
  });
}

/**
 * Close/merge settle for worker rows (Postgres). Same semantics as the memory
 * path, inside the caller's transaction with lock-before-row ordering.
 */
export function pgCancelWorkerJobsForPull(
  sql: SqlClient,
  wakeCauses: PgFollowUpWakeCauseStore,
  owner: string,
  repo: string,
  prNumber: number
): Promise<number> {
  return sql.begin(async (tx) => {
    const affected = asRows<{ job_key: unknown; kind: unknown }>(
      await tx.unsafe(
        `SELECT job_key, kind FROM review_jobs WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND kind = ANY($4::text[]) AND state IN ('queued', 'leased')`,
        [owner, repo, prNumber, pgTextArrayLiteral(["follow-up", "conflict"])]
      )
    );
    const followKeys = [
      ...new Set(affected.filter((r) => isFollowUpKind(str(r.kind))).map((r) => str(r.job_key))),
    ].sort();
    if (followKeys.length > 0) await pgLockWakeKeys(tx, followKeys);
    const cancelled = asRows<{
      id: unknown;
      state: unknown;
      job_key: unknown;
      kind: unknown;
      payload: unknown;
      issue_number: unknown;
    }>(
      await tx.unsafe(
        `UPDATE review_jobs SET state = CASE WHEN state = 'queued' THEN 'cancelled' ELSE state END, leased_by = CASE WHEN state = 'queued' THEN NULL ELSE leased_by END, leased_until = CASE WHEN state = 'queued' THEN NULL ELSE leased_until END, leased_started_at = CASE WHEN state = 'queued' THEN NULL ELSE leased_started_at END, cancel_requested = CASE WHEN state = 'leased' THEN TRUE WHEN state = 'queued' THEN FALSE ELSE cancel_requested END, error = CASE WHEN state = 'queued' THEN NULL ELSE error END, updated_at = NOW() WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND kind = ANY($4::text[]) AND state IN ('queued', 'leased') RETURNING id, state, job_key, kind, payload, issue_number`,
        [owner, repo, prNumber, pgTextArrayLiteral(["follow-up", "conflict"])]
      )
    );
    const sorted = [...cancelled].sort((a, b) => {
      const ka = str(a.job_key);
      const kb = str(b.job_key);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    const latchCache = new Map<string, number>();
    for (const row of sorted) {
      if (!isFollowUpKind(str(row.kind))) continue;
      const key = str(row.job_key);
      const issueNumber = row.issue_number == null || row.issue_number === "" ? null : num(row.issue_number);
      const cacheKey = issueNumber == null ? "null" : String(issueNumber);
      let latchGen = latchCache.get(cacheKey);
      if (latchGen === undefined) {
        latchGen = await pgLatchGenerationTx(tx, owner, repo, issueNumber);
        latchCache.set(cacheKey, latchGen);
      }
      if (latchGen > 0) {
        await wakeCauses.parkPendingForKey(key, WAKE_PARK_GENERATION_RESET, { generation: latchGen, tx });
      }
      await wakeCauses.parkPendingForKey(key, WAKE_PARK_CANCELLED, {
        generation: pgPayloadGeneration(row.payload) + 1,
        tx,
      });
      // No promotion: a closed PR must not promote stale pending triggers.
    }
    return cancelled.filter((row) => str(row.state) === "cancelled").length;
  });
}

export interface MemoryCancelledFollowUpRow {
  jobKey: string;
  settlingGen: number;
  owner: string;
  repo: string;
  issueNumber: number | null;
  prNumber: number;
}

/**
 * Cancelled-state tail for a follow-up row (memory): park stale pending
 * triggers generation-scoped, then promote unless the row is obsolete for a
 * closed pull. A closed pull never promotes: the parked causes stay parked
 * and a newer reopen wake stays pending.
 */
export async function settleMemoryCancelledFollowUp(
  ledger: Pick<MemoryCloseLedger, "wakeCauses" | "sits" | "latchGenerationFor" | "promote">,
  row: MemoryCancelledFollowUpRow,
  obsolete: boolean
): Promise<{ promoted: number; parked: number }> {
  let parked = 0;
  const latchGen = ledger.latchGenerationFor(row.owner, row.repo, row.issueNumber);
  if (latchGen > 0) {
    parked += await ledger.wakeCauses.parkPendingForKey(row.jobKey, WAKE_PARK_GENERATION_RESET, {
      generation: latchGen,
    });
  }
  parked += await ledger.wakeCauses.parkPendingForKey(row.jobKey, WAKE_PARK_CANCELLED, {
    generation: row.settlingGen + 1,
  });
  if (!obsolete) {
    try {
      if (row.prNumber > 0 && (await ledger.sits.isPullClosed?.(row.owner, row.repo, row.prNumber))) {
        return { promoted: 0, parked };
      }
    } catch (lookupErr) {
      // Fail-closed on a transient ledger outage so the caller retries
      // instead of promoting stale work for a possibly-closed pull.
      if (isQueueUnavailable(lookupErr)) throw lookupErr;
      // Fail-open to promotion when the closed marker is otherwise unreadable.
    }
  } else {
    return { promoted: 0, parked };
  }
  const promoted = await ledger.promote(row.jobKey);
  return { promoted, parked };
}

/**
 * Obsolete-settle tail for a follow-up row (memory): park stale pending
 * triggers generation-scoped with no promotion, so a newer reopen wake stays
 * pending. Used when the ledger reason already records the closed pull.
 */
export async function parkMemoryObsoleteFollowUp(
  ledger: Pick<MemoryCloseLedger, "wakeCauses" | "latchGenerationFor">,
  row: { jobKey: string; settlingGen: number; owner: string; repo: string; issueNumber: number | null }
): Promise<{ promoted: 0; parked: number }> {
  let parked = 0;
  const latchGen = ledger.latchGenerationFor(row.owner, row.repo, row.issueNumber);
  if (latchGen > 0) {
    parked += await ledger.wakeCauses.parkPendingForKey(row.jobKey, WAKE_PARK_GENERATION_RESET, {
      generation: latchGen,
    });
  }
  parked += await ledger.wakeCauses.parkPendingForKey(row.jobKey, WAKE_PARK_CANCELLED, {
    generation: row.settlingGen + 1,
  });
  return { promoted: 0, parked };
}

export interface PgCloseSettledRow {
  jobKey: string;
  kind: string;
  owner: string;
  repo: string;
  issueNumber: number | null;
  prNumber: number;
  payload: unknown;
}

/**
 * Cancelled-state tail for a follow-up row (Postgres): park stale pending
 * triggers generation-scoped, then promote unless the row is obsolete for a
 * closed pull. Runs inside the caller's transaction.
 */
export async function settlePgCancelledFollowUp(
  tx: SqlClient,
  wakeCauses: PgFollowUpWakeCauseStore,
  row: PgCloseSettledRow,
  obsolete: boolean
): Promise<{ promoted: number; parked: number }> {
  let parked = 0;
  const latchGen = await pgLatchGenerationTx(tx, row.owner, row.repo, row.issueNumber);
  if (latchGen > 0) {
    parked += await wakeCauses.parkPendingForKey(row.jobKey, WAKE_PARK_GENERATION_RESET, {
      generation: latchGen,
      tx,
    });
  }
  parked += await wakeCauses.parkPendingForKey(row.jobKey, WAKE_PARK_CANCELLED, {
    generation: pgPayloadGeneration(row.payload) + 1,
    tx,
  });
  if (!obsolete) {
    try {
      if (row.prNumber > 0) {
        const closed = asRows<{ one: unknown }>(
          await tx.unsafe(`SELECT 1 AS one FROM closed_pulls WHERE owner = $1 AND repo = $2 AND number = $3`, [
            row.owner,
            row.repo,
            row.prNumber,
          ])
        );
        if (closed.length > 0) return { promoted: 0, parked };
      }
    } catch (lookupErr) {
      // Fail-closed on a transient ledger outage so the caller retries
      // instead of promoting stale work for a possibly-closed pull.
      if (isQueueUnavailable(lookupErr)) throw lookupErr;
      // Fail-open to promotion when the closed marker is otherwise unreadable.
    }
  } else {
    return { promoted: 0, parked };
  }
  const promoted = await pgPromoteOldestPendingTx(tx, wakeCauses, row.jobKey);
  return { promoted, parked };
}

/**
 * Obsolete-settle tail for a follow-up row (Postgres): park stale pending
 * triggers generation-scoped with no promotion. Runs inside the caller's
 * transaction.
 */
export async function parkPgObsoleteFollowUp(
  tx: SqlClient,
  wakeCauses: PgFollowUpWakeCauseStore,
  row: { jobKey: string; owner: string; repo: string; issueNumber: number | null; payload: unknown }
): Promise<{ promoted: 0; parked: number }> {
  let parked = 0;
  const latchGen = await pgLatchGenerationTx(tx, row.owner, row.repo, row.issueNumber);
  if (latchGen > 0) {
    parked += await wakeCauses.parkPendingForKey(row.jobKey, WAKE_PARK_GENERATION_RESET, {
      generation: latchGen,
      tx,
    });
  }
  parked += await wakeCauses.parkPendingForKey(row.jobKey, WAKE_PARK_CANCELLED, {
    generation: pgPayloadGeneration(row.payload) + 1,
    tx,
  });
  return { promoted: 0, parked };
}

/**
 * Best-effort settle for a closed pull's worker rows by exact PR number:
 * queued conflict/follow-up rows become `cancelled`, leased rows are flagged
 * so the running job settles itself. A live-open read means the pull reopened:
 * clear the marker and cancel nothing, so duplicate/late closes never cancel
 * new eligible work. An unreadable PR (lookup error, missing row, or
 * unexpected shape) is distinct from a confirmed close: fail open by
 * deferring the cancel, so a duplicate/late close that hits a transient
 * forge error never cancels healthy reopened work.
 */
async function cancelWorkerJobsForPullClosedBestEffort(
  review: unknown,
  sits: Pick<RouterSitStore, "markPullClosed" | "clearPullClosed"> | undefined,
  api: unknown,
  owner: string,
  repo: string,
  prNumber: number,
  logger: (message: string) => void
): Promise<void> {
  const cancel = (review as { cancelWorkerJobsForPull?: unknown } | undefined)?.cancelWorkerJobsForPull;
  if (typeof cancel !== "function" || !owner || !repo || !Number.isFinite(prNumber)) return;
  try {
    const getPR = (api as { getPR?: unknown } | undefined)?.getPR;
    if (typeof getPR === "function") {
      let pr: { state?: unknown; merged?: unknown } | undefined;
      try {
        pr = await (getPR as (o: string, r: string, n: number) => Promise<{ state?: unknown; merged?: unknown }>).call(
          api,
          owner,
          repo,
          prNumber
        );
      } catch {
        pr = undefined;
      }
      if (!pr || typeof pr.state !== "string") {
        logger(`close deferred: pull ${owner}/${repo}#${prNumber} unreadable; keeping worker rows`);
        return;
      }
      if (pr.state === "open" && !pr.merged) {
        // Live-open: lift suppression through the one shared reopen helper
        // so the legacy closed marker and the repair suppression clear
        // together. Every clear failure propagates so the caller answers
        // 503 and the forge retries instead of stranding the open pull.
        const { handleRecoveryReopen } = await import("./board_recovery_closure.ts");
        await handleRecoveryReopen(sits as never, owner, repo, prNumber);
        logger(`close skipped: pull ${owner}/${repo}#${prNumber} is open again`);
        return;
      }
      if (pr.state !== "closed" && !pr.merged) {
        logger(`close deferred: pull ${owner}/${repo}#${prNumber} unreadable; keeping worker rows`);
        return;
      }
    }
  } catch (probeErr) {
    // Fail-closed on a transient ledger outage so the caller can answer 503;
    // any other probe error stays best-effort.
    if (isQueueUnavailable(probeErr)) throw probeErr;
    // Never fail the close settle on the live-state probe.
  }
  try {
    const cancelled = await (cancel as (o: string, r: string, n: number) => Promise<number>).call(
      review,
      owner,
      repo,
      prNumber
    );
    if (cancelled > 0) logger(`cancelled ${cancelled} queued worker row(s) for closed ${owner}/${repo}#${prNumber}`);
  } catch (err) {
    // Fail-closed on a transient ledger outage so the caller can answer 503
    // and the forge retries; any other error stays best-effort.
    if (isQueueUnavailable(err)) throw err;
    logger(`worker cancel for closed pull failed: ${errorMessage(err)}`);
  }
}

/**
 * Obsolete-work settle for a worker reclaim row whose pull closed or merged.
 * Settles the ledger with a clear reason and no issue-sticky write (neither
 * the max-attempts comment nor the cancellation-race "stopped" comment). The
 * ledger parks stale pending follow-up triggers generation-scoped without
 * promoting them, so a newer reopen wake stays pending; the strict slot
 * settles fenced on the holder so a newer slot is never released. Push
 * confirmations are untouched. Returns true when the row was handled here.
 */
export async function settleClosedPullWorkerReclaimRow(
  store: {
    sits?: { isPullClosed?: (owner: string, repo: string, number: number) => Promise<boolean> };
    strictSlots?: StrictRefreshSlotStore;
    markPublished: (id: number, leasedBy: string, outcome: { state: "skipped"; reason: string }) => Promise<unknown>;
  },
  row: {
    id: number;
    jobKey: string;
    kind: string;
    owner: string;
    repo: string;
    prNumber: number;
    headSha: string;
    leasedBy: string | null;
    payload?: { generation?: unknown; strictBaseSha?: unknown } | null;
  },
  logger: (message: string) => void
): Promise<boolean> {
  if ((row.kind !== "follow-up" && row.kind !== "conflict") || !(row.prNumber > 0)) return false;
  let closed = false;
  try {
    closed = (await store.sits?.isPullClosed?.(row.owner, row.repo, row.prNumber)) === true;
  } catch (lookupErr) {
    // Fail-closed on a transient ledger outage so the caller defers (lease
    // expiry/retry) instead of treating an unreadable marker as "not
    // closed" and writing a stale failure sticky for a closed pull.
    if (isQueueUnavailable(lookupErr)) throw lookupErr;
    closed = false;
  }
  if (!closed) return false;
  if (row.leasedBy == null) throw new Error(`cannot mark published for job ${row.id}`);
  await store.markPublished(row.id, row.leasedBy, { state: "skipped", reason: PR_CLOSED_OBSOLETE_REASON });
  logger(`${row.jobKey} skipped: ${PR_CLOSED_OBSOLETE_REASON}`);
  try {
    if (store.strictSlots && row.kind === "follow-up") {
      const { releaseStrictSlotForTerminalJob } = await import("./strict_refresh_terminal.ts");
      const payload = row.payload;
      const generation =
        typeof payload?.generation === "number" && Number.isFinite(payload.generation) ? payload.generation : undefined;
      const baseSha =
        typeof payload?.strictBaseSha === "string" && payload.strictBaseSha ? payload.strictBaseSha : undefined;
      await releaseStrictSlotForTerminalJob({
        slots: store.strictSlots,
        owner: row.owner,
        repo: row.repo,
        prNumber: row.prNumber,
        headSha: row.headSha ?? "",
        ...(baseSha !== undefined ? { baseSha } : {}),
        reason: PR_CLOSED_OBSOLETE_REASON,
        ...(generation !== undefined ? { expectedGeneration: generation } : {}),
        log: logger,
      });
    }
  } catch {
    // Best-effort slot settle only.
  }
  return true;
}

/** Closed/merged marker for the board requeue filter. Best-effort except
 * queue-unavailable, which is rethrown so the caller can answer 503. */
async function markPullClosedBestEffort(
  sits: RouterSitStore | undefined,
  owner: string,
  repo: string,
  number: number,
  logger: (message: string) => void
): Promise<void> {
  if (!sits?.markPullClosed || !owner || !repo || !Number.isFinite(number)) return;
  try {
    await sits.markPullClosed(owner, repo, number);
  } catch (err) {
    if (isQueueUnavailable(err)) throw err;
    logger(`closed marker remember failed: ${errorMessage(err)}`);
  }
}

/** Settle for a closed pull's review rows (queued -> cancelled, leased ->
 * cancel_requested). Best-effort except queue-unavailable, which is rethrown
 * so the caller can answer 503. */
async function cancelReviewsForPullClosedBestEffort(
  review: unknown,
  owner: string,
  repo: string,
  prNumber: number,
  logger: (message: string) => void
): Promise<void> {
  const cancel = (review as { cancelQueuedForPull?: unknown } | undefined)?.cancelQueuedForPull;
  if (typeof cancel !== "function" || !owner || !repo || !Number.isFinite(prNumber)) return;
  try {
    const fn = cancel as (o: string, r: string, n: number) => Promise<number>;
    const cancelled = await fn.call(review, owner, repo, prNumber);
    if (cancelled > 0) logger(`cancelled ${cancelled} queued review row(s) for closed ${owner}/${repo}#${prNumber}`);
  } catch (err) {
    if (isQueueUnavailable(err)) throw err;
    logger(`review cancel for closed pull failed: ${errorMessage(err)}`);
  }
}

/**
 * Shared closed-pull settle: board marker, review cancel, and worker cancel,
 * each best-effort and independent except queue-unavailable, which is
 * rethrown so the caller can answer 503 and the forge retries.
 *
 * Returns `{ deferred: true }` when the live PR probe is unreadable (lookup
 * error, missing row, or unexpected shape): nothing was marked or cancelled,
 * so the caller must not ack 202 for the close. A 503 lets the forge retry
 * the genuine close later; acking 202 would permanently strand queued
 * conflict/follow-up plus review rows behind a transient forge error. All
 * other outcomes return `{ deferred: false }` (settled, or deliberately
 * skipped because the pull is open again).
 */
export async function settleReviewsForClosedPull(
  sits: Pick<RouterSitStore, "markPullClosed" | "clearPullClosed"> | undefined,
  review: unknown,
  owner: string,
  repo: string,
  prNumber: number,
  logger: (message: string) => void,
  opts?: { api?: unknown; botUsername?: string }
): Promise<{ deferred: boolean }> {
  const getPR = (opts?.api as { getPR?: unknown } | undefined)?.getPR;
  let probeConfirmed = false;
  if (typeof getPR === "function" && owner && repo && Number.isFinite(prNumber)) {
    let pr: { state?: unknown; merged?: unknown } | undefined;
    try {
      pr = await (getPR as (o: string, r: string, n: number) => Promise<{ state?: unknown; merged?: unknown }>).call(
        opts?.api,
        owner,
        repo,
        prNumber
      );
    } catch {
      pr = undefined;
    }
    if (!pr || typeof pr.state !== "string" || (pr.state !== "open" && pr.state !== "closed" && !pr.merged)) {
      logger(`close deferred: pull ${owner}/${repo}#${prNumber} unreadable; keeping rows`);
      return { deferred: true };
    }
    if (pr.state === "open" && !pr.merged) {
      // One shared helper clears both the legacy closed marker and the
      // repair suppression; every clear failure propagates so the caller
      // answers 503 and the forge retries instead of acking 202 behind
      // stale state.
      const { handleRecoveryReopen } = await import("./board_recovery_closure.ts");
      await handleRecoveryReopen(sits as never, owner, repo, prNumber);
      logger(`close skipped: pull ${owner}/${repo}#${prNumber} is open again`);
      return { deferred: false };
    }
    probeConfirmed = true;
  }
  await markPullClosedBestEffort(sits as RouterSitStore | undefined, owner, repo, prNumber, logger);
  await cancelReviewsForPullClosedBestEffort(review, owner, repo, prNumber, logger);
  await cancelWorkerJobsForPullClosedBestEffort(
    review,
    sits,
    probeConfirmed ? undefined : opts?.api,
    owner,
    repo,
    prNumber,
    logger
  );
  if (opts?.api && opts.botUsername) {
    try {
      const { reconcileLimitWaitCommentForClosedTarget } = await import("./limit_wait_comment.ts");
      await reconcileLimitWaitCommentForClosedTarget({
        store: review as import("./review_jobs.ts").ReviewJobStore,
        api: opts.api,
        botUsername: opts.botUsername,
        target: { owner, repo, number: prNumber },
        logger,
      });
    } catch (err) {
      logger(`limit wait comment close reconcile failed: ${errorMessage(err)}`);
    }
  }
  if (opts?.api) {
    try {
      const { finishReviewLimitWaitForClosedPull } = await import("./review_limit_wait.ts");
      await finishReviewLimitWaitForClosedPull({
        store: review as import("./review_jobs.ts").ReviewJobStore,
        api: opts.api as import("./review_limit_wait.ts").ReviewLimitWaitApi,
        owner,
        repo,
        prNumber,
        logger,
      });
    } catch (err) {
      logger(`review limit wait close reconcile failed: ${errorMessage(err)}`);
    }
  }
  const store = review as
    | { markFindingsOpenAtMerge?: (o: string, r: string, n: number) => Promise<number> }
    | undefined;
  if (store && typeof store.markFindingsOpenAtMerge === "function") {
    try {
      await store.markFindingsOpenAtMerge(owner, repo, prNumber);
    } catch (err) {
      if (isQueueUnavailable(err)) throw err;
      logger(`finding merge settle failed: ${errorMessage(err)}`);
    }
  }
  return { deferred: false };
}
