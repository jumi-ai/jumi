import type { IssueSkipLatch, ReviewJobRecord } from "./review_jobs.ts";
import { TOO_MANY_FOLLOWUP_ROUNDS_REASON } from "./skip_why_texts.ts";
import type { SqlClient } from "./sql_client.ts";
import { asRows } from "./worker_pr_close.ts";

/**
 * Atomic settlement for a blocking GitHub Pi round-cap handover (#1420).
 *
 * One transaction clears the review's pending handover, persists the exact
 * `stuck: too many follow-up rounds` issue reason (generation and every
 * worker latch cell preserved), and remembers the issue-keyed
 * `implement-latch` sit. A generation change (kick/reset), a stronger
 * reason/sit, or a newer terminal review row for the same pull makes the
 * settlement stale: only the pending obligation is retired, never a latch
 * from superseded evidence. Competing queued/leased work is busy: nothing
 * mutates and the pending obligation survives for the next drain. Memory
 * and Postgres run the same decision order.
 */

export interface RoundCapHandoverSettlementInput {
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  reviewJobId: number;
  /** Issue latch generation read when the cap decision was made. */
  expectedGeneration: number;
  /**
   * Follow-up round observed at the cap decision. When present, the stored
   * round must still meet it inside the settlement, so a round clear that
   * lands without a generation bump cannot re-latch from spent evidence.
   */
  expectedRound?: number;
}

export type RoundCapHandoverSettlementOutcome = "settled" | "stale" | "busy";

export interface RoundCapLatchedIssue {
  owner: string;
  repo: string;
  issueNumber: number;
  generation: number;
  skipReason: string;
}

const WORKER_KINDS = new Set(["implement", "follow-up", "conflict"]);

/** Terminal review states: a newer row in one of these supersedes an older pending handover. */
const TERMINAL_REVIEW_STATES = new Set(["succeeded", "skipped", "failed", "cancelled"]);

/** True when a newer terminal review row for the same pull supersedes `reviewJobId`. */
function hasNewerTerminalReview(rows: readonly ReviewJobRecord[], input: RoundCapHandoverSettlementInput): boolean {
  return rows.some(
    (row) =>
      row.id > input.reviewJobId &&
      row.kind === "review" &&
      row.owner === input.owner &&
      row.repo === input.repo &&
      row.prNumber === input.prNumber &&
      TERMINAL_REVIEW_STATES.has(row.state)
  );
}

/** Follow-up round stored in one latch cell (object or JSON text). */
function followupRound(cell: unknown): number {
  let parsed: unknown = cell;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return 0;
    }
  }
  if (!parsed || typeof parsed !== "object") return 0;
  const round = Number((parsed as { round?: unknown }).round);
  return Number.isFinite(round) ? round : 0;
}

/** Structural view of the memory store internals the settlement needs. */
interface MemoryStoreInternals {
  rows: ReviewJobRecord[];
  skipLatches?: {
    get(key: { owner: string; repo: string; issueNumber: number }): Promise<{ followup: unknown }>;
  };
  sits: {
    get(owner: string, repo: string, number: number): Promise<{ reason: string } | undefined>;
    remember(owner: string, repo: string, number: number, reason: "implement-latch"): Promise<void>;
  };
  issueSkipLatches: Map<string, IssueSkipLatch>;
  locked<T>(fn: () => T | Promise<T>): Promise<T>;
  __reviewHandoverPending?: Map<number, { reviewJobId: number; publishedStatus: string; createdAt: number }>;
}

function latchKey(input: RoundCapHandoverSettlementInput): string {
  return `${input.owner}/${input.repo}#${input.issueNumber}`;
}

export async function memorySettleRoundCapHandover(
  store: unknown,
  input: RoundCapHandoverSettlementInput
): Promise<RoundCapHandoverSettlementOutcome> {
  const internals = store as MemoryStoreInternals;
  return internals.locked(async () => {
    const clearPending = (): void => void internals.__reviewHandoverPending?.delete(input.reviewJobId);
    const state = internals.rows.find((row) => row.id === input.reviewJobId)?.state;
    if (state === undefined || state === "cancelled" || state === "queued") {
      clearPending();
      return "stale";
    }
    if (hasNewerTerminalReview(internals.rows, input)) {
      clearPending();
      return "stale";
    }
    const key = latchKey(input);
    const latch = internals.issueSkipLatches.get(key) ?? { generation: 0, skipReason: null };
    if (latch.generation !== input.expectedGeneration) {
      clearPending();
      return "stale";
    }
    if (input.expectedRound !== undefined) {
      const cells = internals.skipLatches
        ? await internals.skipLatches.get({ owner: input.owner, repo: input.repo, issueNumber: input.issueNumber })
        : undefined;
      if (!cells || followupRound(cells.followup) < input.expectedRound) {
        clearPending();
        return "stale";
      }
    }
    if (latch.skipReason !== null && latch.skipReason !== TOO_MANY_FOLLOWUP_ROUNDS_REASON) {
      clearPending();
      return "stale";
    }
    const sit = await internals.sits.get(input.owner, input.repo, input.issueNumber);
    if (sit !== undefined && sit.reason !== "implement-latch") {
      clearPending();
      return "stale";
    }
    const competing = internals.rows.some(
      (row) =>
        row.id !== input.reviewJobId &&
        row.owner === input.owner &&
        row.repo === input.repo &&
        (row.state === "queued" || row.state === "leased") &&
        ((row.issueNumber === input.issueNumber && WORKER_KINDS.has(row.kind)) ||
          (row.kind === "review" && row.prNumber === input.prNumber))
    );
    if (competing) return "busy";
    internals.issueSkipLatches.set(key, { generation: latch.generation, skipReason: TOO_MANY_FOLLOWUP_ROUNDS_REASON });
    await internals.sits.remember(input.owner, input.repo, input.issueNumber, "implement-latch");
    clearPending();
    return "settled";
  });
}

/** Parse one `owner/repo#issue` memory latch key; null for foreign keys. */
function parseMemoryLatchKey(key: string): { owner: string; repo: string; issueNumber: number } | null {
  const hash = key.lastIndexOf("#");
  const slash = key.lastIndexOf("/", hash);
  if (hash <= 0 || slash <= 0 || slash === hash - 1) return null;
  const issueNumber = Number(key.slice(hash + 1));
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) return null;
  return { owner: key.slice(0, slash), repo: key.slice(slash + 1, hash), issueNumber };
}

export function listRoundCapLatchedMemory(store: unknown, limit?: number): RoundCapLatchedIssue[] {
  const entries = (store as MemoryStoreInternals).issueSkipLatches;
  const cap = Number.isFinite(limit) && limit && limit > 0 ? Math.min(Math.floor(limit as number), 500) : 200;
  const out: RoundCapLatchedIssue[] = [];
  for (const [key, latch] of entries) {
    if (latch.skipReason !== TOO_MANY_FOLLOWUP_ROUNDS_REASON) continue;
    const parsed = parseMemoryLatchKey(key);
    if (!parsed) continue;
    out.push({ ...parsed, generation: latch.generation, skipReason: latch.skipReason });
  }
  out.sort((a, b) =>
    a.owner < b.owner
      ? -1
      : a.owner > b.owner
        ? 1
        : a.repo < b.repo
          ? -1
          : a.repo > b.repo
            ? 1
            : a.issueNumber - b.issueNumber
  );
  return out.slice(0, cap);
}

export async function pgListRoundCapLatchedIssues(sql: SqlClient, limit?: number): Promise<RoundCapLatchedIssue[]> {
  const cap = Number.isFinite(limit) && limit && limit > 0 ? Math.min(Math.floor(limit as number), 500) : 200;
  const rows = asRows<{ owner: unknown; repo: unknown; issue_number: unknown; generation: unknown }>(
    await sql.unsafe(
      `SELECT owner, repo, issue_number, generation FROM issue_skip_latches
       WHERE skip_reason = $1 ORDER BY owner ASC, repo ASC, issue_number ASC LIMIT $2`,
      [TOO_MANY_FOLLOWUP_ROUNDS_REASON, cap]
    )
  );
  return rows.map((row) => ({
    owner: String(row.owner),
    repo: String(row.repo),
    issueNumber: Number(row.issue_number),
    generation: Number(row.generation),
    skipReason: TOO_MANY_FOLLOWUP_ROUNDS_REASON,
  }));
}

export async function pgSettleRoundCapHandover(
  sql: SqlClient,
  input: RoundCapHandoverSettlementInput
): Promise<RoundCapHandoverSettlementOutcome> {
  return sql.begin(async (tx) => {
    const clearPending = async (): Promise<void> => {
      await tx.unsafe(`DELETE FROM review_handover_pending WHERE review_job_id = $1`, [input.reviewJobId]);
    };
    const rowRows = asRows<{ state: unknown }>(
      await tx.unsafe(`SELECT state FROM review_jobs WHERE id = $1`, [input.reviewJobId])
    );
    const state = rowRows[0] ? String(rowRows[0].state) : undefined;
    if (state === undefined || state === "cancelled" || state === "queued") {
      await clearPending();
      return "stale";
    }
    const newerRows = asRows<{ one: unknown }>(
      await tx.unsafe(
        `SELECT 1 AS one FROM review_jobs
         WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND kind = 'review' AND id > $4
           AND state IN ('succeeded', 'skipped', 'failed', 'cancelled') LIMIT 1`,
        [input.owner, input.repo, input.prNumber, input.reviewJobId]
      )
    );
    if (newerRows.length > 0) {
      await clearPending();
      return "stale";
    }
    const latchRows = asRows<{ generation: unknown; skip_reason: unknown; followup: unknown }>(
      await tx.unsafe(
        `SELECT generation, skip_reason, followup FROM issue_skip_latches WHERE owner = $1 AND repo = $2 AND issue_number = $3`,
        [input.owner, input.repo, input.issueNumber]
      )
    );
    const generation = latchRows[0] ? Number(latchRows[0].generation) : 0;
    const skipReason = latchRows[0]
      ? latchRows[0].skip_reason == null
        ? null
        : String(latchRows[0].skip_reason)
      : null;
    if (generation !== input.expectedGeneration) {
      await clearPending();
      return "stale";
    }
    if (input.expectedRound !== undefined && followupRound(latchRows[0]?.followup) < input.expectedRound) {
      await clearPending();
      return "stale";
    }
    if (skipReason !== null && skipReason !== TOO_MANY_FOLLOWUP_ROUNDS_REASON) {
      await clearPending();
      return "stale";
    }
    // Sits fold case everywhere else (`LOWER(owner)=LOWER($1)`): a stronger
    // sit stored as `Acme/Demo` must win over a settlement for `acme/demo`,
    // matching the memory store's case-insensitive sit key.
    const sitRows = asRows<{ reason: unknown }>(
      await tx.unsafe(
        `SELECT reason FROM router_sits WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3`,
        [input.owner, input.repo, input.issueNumber]
      )
    );
    if (sitRows.some((row) => String(row.reason) !== "implement-latch")) {
      await clearPending();
      return "stale";
    }
    const busyRows = asRows<{ one: unknown }>(
      await tx.unsafe(
        `SELECT 1 AS one FROM review_jobs
         WHERE owner = $1 AND repo = $2 AND state IN ('queued', 'leased') AND id <> $3 AND (
           (issue_number = $4 AND kind IN ('implement', 'follow-up', 'conflict')) OR
           (kind = 'review' AND pr_number = $5)
         ) LIMIT 1`,
        [input.owner, input.repo, input.reviewJobId, input.issueNumber, input.prNumber]
      )
    );
    if (busyRows.length > 0) return "busy";
    const updated = asRows<{ generation: unknown }>(
      await tx.unsafe(
        `INSERT INTO issue_skip_latches (owner, repo, issue_number, generation, skip_reason, updated_at)
         VALUES ($1, $2, $3, $4, $5, NOW())
         ON CONFLICT (owner, repo, issue_number)
         DO UPDATE SET skip_reason = EXCLUDED.skip_reason, updated_at = NOW()
         WHERE issue_skip_latches.generation = $4
           AND (issue_skip_latches.skip_reason IS NULL OR issue_skip_latches.skip_reason = $5)
         RETURNING generation`,
        [input.owner, input.repo, input.issueNumber, input.expectedGeneration, TOO_MANY_FOLLOWUP_ROUNDS_REASON]
      )
    );
    if (!updated[0]) {
      // A concurrent kick/reset changed the latch after the read above:
      // retire only this review's obligation, never rearm the stop.
      await clearPending();
      return "stale";
    }
    // Folded sit write: every folded row must already be `implement-latch`
    // (checked under `FOR UPDATE` below); the folded rows are then replaced
    // by one exact-cased upsert. A stronger folded sit appearing after the
    // read rolls the whole settlement back so no partial stop is exposed;
    // the caller keeps the pending obligation and the next drain retires
    // it as stale.
    const lockedSitRows = asRows<{ reason: unknown }>(
      await tx.unsafe(
        `SELECT reason FROM router_sits WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3 FOR UPDATE`,
        [input.owner, input.repo, input.issueNumber]
      )
    );
    if (lockedSitRows.some((row) => String(row.reason) !== "implement-latch")) {
      throw new Error("round-cap sit settlement raced a stronger wait");
    }
    if (lockedSitRows.length > 0) {
      // Canonicalize the folded row(s) to the settlement's casing, like
      // memory's `remember` overwriting its row: board latch reads and the
      // stuck kick key both tables by exact case, so leaving a mixed-case
      // `Acme/Demo` row in place would strand the latch. Deleting every
      // folded `implement-latch` row also collapses folded duplicates.
      await tx.unsafe(
        `DELETE FROM router_sits
         WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3 AND reason = 'implement-latch'`,
        [input.owner, input.repo, input.issueNumber]
      );
    }
    const sitUpsert = asRows<{ reason: unknown }>(
      await tx.unsafe(
        `INSERT INTO router_sits (owner, repo, number, reason, decided_at, updated_at)
         VALUES ($1, $2, $3, 'implement-latch', NOW(), NOW())
         ON CONFLICT (owner, repo, number)
         DO UPDATE SET reason = EXCLUDED.reason, decided_at = EXCLUDED.decided_at, updated_at = NOW()
         WHERE router_sits.reason = 'implement-latch'
         RETURNING reason`,
        [input.owner, input.repo, input.issueNumber]
      )
    );
    if (!sitUpsert[0]) {
      throw new Error("round-cap sit settlement raced a stronger wait");
    }
    await clearPending();
    return "settled";
  });
}
