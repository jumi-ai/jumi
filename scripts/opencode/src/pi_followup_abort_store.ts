/**
 * Durable backoff and retirement state for aborted GitHub Pi follow-up
 * recovery (jumi#1357).
 *
 * Each failed `review_jobs` source is tracked by its row id plus repo/PR/head
 * and keeps its saved abort error. The recovery row is separate from the
 * failed source so history, the source error and ordinary wakes stay intact.
 * Postgres is the production store; tests without a `sql` client use an
 * in-process map keyed by the store's rows array (so a thin wrapper around
 * one memory store shares state).
 */
import { normalizeHarnessMode } from "./harness_mode.ts";
import type { ReviewJobRecord } from "./review_jobs.ts";
import type { SqlClient } from "./sql_client.ts";

/** Saved provider abort from the Pi hop (`pi_profiles.ts` classifies it as `cancelled`). */
const PI_FOLLOWUP_ABORT_RE = /The operation was aborted/i;
/** Delivery prefix linking one recovery job to its failed source row. */
const PI_FOLLOWUP_ABORT_RETRY_DELIVERY_PREFIX = "pi-abort-retry:";

export const PI_FOLLOWUP_ABORT_RECOVERY_TABLE = "pi_followup_abort_recoveries";

export const PI_FOLLOWUP_ABORT_RECOVERY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE} (
  source_job_id BIGINT PRIMARY KEY,
  owner TEXT NOT NULL DEFAULT '',
  repo TEXT NOT NULL DEFAULT '',
  pr_number INTEGER NOT NULL DEFAULT 0,
  head_sha TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  source_error TEXT NOT NULL DEFAULT '',
  issue_number INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'active',
  due_at_ms BIGINT NOT NULL DEFAULT 0,
  deferrals INTEGER NOT NULL DEFAULT 0,
  checks INTEGER NOT NULL DEFAULT 0,
  claim_token TEXT,
  claimed_at_ms BIGINT,
  recovery_delivery TEXT,
  recovery_job_key TEXT,
  retired_reason TEXT,
  retired_at_ms BIGINT,
  head_settled BOOLEAN NOT NULL DEFAULT FALSE,
  sit_pending BOOLEAN NOT NULL DEFAULT FALSE,
  park_pending BOOLEAN NOT NULL DEFAULT FALSE,
  created_at_ms BIGINT NOT NULL DEFAULT 0,
  updated_at_ms BIGINT NOT NULL DEFAULT 0
);
ALTER TABLE ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE} ADD COLUMN IF NOT EXISTS head_settled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE} ADD COLUMN IF NOT EXISTS sit_pending BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE} ADD COLUMN IF NOT EXISTS park_pending BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS pi_followup_abort_recoveries_due
  ON ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE} (state, due_at_ms, source_job_id);
CREATE INDEX IF NOT EXISTS ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE}_head
  ON ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE} (owner, repo, pr_number, head_sha);
`;

export type PiFollowupAbortRecoveryState = "active" | "claimed" | "starting" | "started" | "retired" | "exhausted";

export interface PiFollowupAbortRecovery {
  sourceJobId: number;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  /** Saved source error text, preserved across state transitions. */
  error: string;
  issueNumber: number;
  state: PiFollowupAbortRecoveryState;
  dueAtMs: number;
  deferrals: number;
  checks: number;
  claimToken: string | null;
  claimedAtMs: number | null;
  recoveryDelivery: string | null;
  recoveryJobKey: string | null;
  retiredReason: string | null;
  retiredAtMs: number | null;
  /** This head reached a terminal outcome; later unmatched abort sources stay out. */
  headSettled: boolean;
  /** Exhaustion persisted but its visible terminal-result sit still needs repair. */
  sitPending: boolean;
  /** Coalesced recovery cause still needs a durable targeted park before retirement. */
  parkPending: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}

export function isAbortFailureText(text: string | null | undefined): boolean {
  if (typeof text !== "string" || !text) return false;
  return PI_FOLLOWUP_ABORT_RE.test(text);
}

export function isAbortRetryDelivery(delivery: string | null | undefined): boolean {
  if (typeof delivery !== "string" || !delivery) return false;
  return delivery.startsWith(PI_FOLLOWUP_ABORT_RETRY_DELIVERY_PREFIX);
}

export function abortRetryDeliveryFor(sourceId: number): string {
  return `${PI_FOLLOWUP_ABORT_RETRY_DELIVERY_PREFIX}${sourceId}`;
}

export function abortRetrySourceIdFor(delivery: string | null | undefined): number | undefined {
  if (!isAbortRetryDelivery(delivery)) return undefined;
  const raw = (delivery as string).slice(PI_FOLLOWUP_ABORT_RETRY_DELIVERY_PREFIX.length).trim();
  if (!/^\d+$/.test(raw)) return undefined;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export interface AbortRetryCandidateFilter {
  forgeKind?: string | null;
  harnessMode?: string | null;
}

/** Pure ledger gate: failed Pi follow-up with the saved abort, not cancelled. */
export function isAbortRetryCandidateRow(
  row: Pick<ReviewJobRecord, "kind" | "state" | "harnessMode" | "error" | "resultMarkdown" | "cancelRequested">,
  filter?: AbortRetryCandidateFilter
): boolean {
  if ((filter?.forgeKind ?? "github").trim().toLowerCase() !== "github") return false;
  if ((filter?.harnessMode ?? "").trim().toLowerCase() !== "pi") return false;
  // Ordinary Pi follow-ups only: pre-rollout legacy rows (`harness_mode`
  // NULL reads as legacy) and non-pi harness rows keep today's behavior.
  if (normalizeHarnessMode(row.harnessMode) !== "pi") return false;
  if (row.kind !== "follow-up") return false;
  if (row.state !== "failed") return false;
  if (row.cancelRequested === true) return false;
  if (row.resultMarkdown) return false;
  if (!isAbortFailureText(row.error)) return false;
  return true;
}

/** Whether a review row is an eligible untracked abort source. */
function isAbortSourceRow(row: ReviewJobRecord): boolean {
  return isAbortRetryCandidateRow(row, { forgeKind: "github", harnessMode: "pi" });
}

function asRows<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === "object" && Array.isArray((value as { rows?: unknown }).rows)) {
    return (value as { rows: T[] }).rows;
  }
  return [];
}

function num(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return fallback;
}

function numOrNull(value: unknown): number | null {
  if (value == null) return null;
  const parsed = num(value, Number.NaN);
  return Number.isFinite(parsed) ? parsed : null;
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function bool(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    return text === "true" || text === "t" || text === "1";
  }
  return false;
}

function sqlFor(store: object): SqlClient | undefined {
  const sql = (store as { sql?: SqlClient }).sql;
  return sql && typeof sql.unsafe === "function" ? sql : undefined;
}

function memoryRowsFor(store: object): ReviewJobRecord[] | undefined {
  const rows = (store as { rows?: ReviewJobRecord[] }).rows;
  return Array.isArray(rows) ? rows : undefined;
}

function recoveryRoot(store: object): object {
  return memoryRowsFor(store) ?? store;
}

const memoryRecoveries = new WeakMap<object, Map<number, PiFollowupAbortRecovery>>();
const memoryLocks = new WeakMap<object, Promise<void>>();

function memoryMapFor(store: object): Map<number, PiFollowupAbortRecovery> {
  const root = recoveryRoot(store);
  let map = memoryRecoveries.get(root);
  if (!map) {
    map = new Map();
    memoryRecoveries.set(root, map);
  }
  return map;
}

async function withMemoryLock<T>(store: object, fn: () => T | Promise<T>): Promise<T> {
  const root = recoveryRoot(store);
  const previous = memoryLocks.get(root) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => gate);
  memoryLocks.set(root, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (memoryLocks.get(root) === chained) memoryLocks.delete(root);
  }
}

const ensuredSql = new WeakSet<object>();

async function ensurePiFollowupAbortRecoveryTable(sql: SqlClient): Promise<void> {
  if (ensuredSql.has(sql as object)) return;
  await sql.unsafe(PI_FOLLOWUP_ABORT_RECOVERY_SCHEMA_SQL);
  ensuredSql.add(sql as object);
}

function mapRecoveryRow(row: Record<string, unknown>): PiFollowupAbortRecovery {
  const stateRaw = str(row.state, "active");
  const state: PiFollowupAbortRecoveryState =
    stateRaw === "claimed" ||
    stateRaw === "starting" ||
    stateRaw === "started" ||
    stateRaw === "retired" ||
    stateRaw === "exhausted"
      ? stateRaw
      : "active";
  const error = str(row.error) || str(row.source_error);
  return {
    sourceJobId: num(row.source_job_id),
    owner: str(row.owner),
    repo: str(row.repo),
    prNumber: num(row.pr_number),
    headSha: str(row.head_sha),
    error,
    issueNumber: num(row.issue_number),
    state,
    dueAtMs: num(row.due_at_ms),
    deferrals: num(row.deferrals),
    checks: num(row.checks),
    claimToken: strOrNull(row.claim_token),
    claimedAtMs: numOrNull(row.claimed_at_ms),
    recoveryDelivery: strOrNull(row.recovery_delivery),
    recoveryJobKey: strOrNull(row.recovery_job_key),
    retiredReason: strOrNull(row.retired_reason),
    retiredAtMs: numOrNull(row.retired_at_ms),
    headSettled: bool(row.head_settled),
    sitPending: bool(row.sit_pending),
    parkPending: bool(row.park_pending),
    createdAtMs: num(row.created_at_ms),
    updatedAtMs: num(row.updated_at_ms),
  };
}

const RECOVERY_COLUMNS = `source_job_id, owner, repo, pr_number, head_sha, error, source_error,
  issue_number, state, due_at_ms, deferrals, checks, claim_token, claimed_at_ms,
  recovery_delivery, recovery_job_key, retired_reason, retired_at_ms, head_settled, sit_pending,
  park_pending, created_at_ms, updated_at_ms`;

export async function readPiFollowupAbortRecovery(
  store: object,
  sourceJobId: number
): Promise<PiFollowupAbortRecovery | undefined> {
  const sql = sqlFor(store);
  if (!sql) {
    const existing = memoryMapFor(store).get(sourceJobId);
    return existing ? { ...existing } : undefined;
  }
  await ensurePiFollowupAbortRecoveryTable(sql);
  const rows = asRows<Record<string, unknown>>(
    await sql.unsafe(
      `SELECT ${RECOVERY_COLUMNS} FROM ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE} WHERE source_job_id = $1 LIMIT 1`,
      [sourceJobId]
    )
  );
  return rows[0] ? mapRecoveryRow(rows[0]) : undefined;
}

export async function listPiFollowupAbortRecoveries(store: object): Promise<PiFollowupAbortRecovery[]> {
  const sql = sqlFor(store);
  if (!sql) {
    return [...memoryMapFor(store).values()].sort((a, b) => a.sourceJobId - b.sourceJobId).map((row) => ({ ...row }));
  }
  await ensurePiFollowupAbortRecoveryTable(sql);
  const rows = asRows<Record<string, unknown>>(
    await sql.unsafe(`SELECT ${RECOVERY_COLUMNS} FROM ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE} ORDER BY source_job_id ASC`)
  );
  return rows.map(mapRecoveryRow);
}

export interface AbortRecoverySource {
  sourceJobId: number;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  error: string;
  issueNumber?: number;
}

/** Insert a paced active retry marker when a claim write failed before commit. */
export async function schedulePiFollowupAbortRecoveryRetry(
  store: object,
  source: AbortRecoverySource,
  dueAtMs: number,
  nowMs: number
): Promise<boolean> {
  const sql = sqlFor(store);
  if (!sql) {
    return withMemoryLock(store, () => {
      const map = memoryMapFor(store);
      if (map.has(source.sourceJobId)) return false;
      map.set(source.sourceJobId, {
        sourceJobId: source.sourceJobId,
        owner: source.owner,
        repo: source.repo,
        prNumber: source.prNumber,
        headSha: source.headSha,
        error: source.error,
        issueNumber: source.issueNumber ?? 0,
        state: "active",
        dueAtMs,
        deferrals: 0,
        checks: 0,
        claimToken: null,
        claimedAtMs: null,
        recoveryDelivery: null,
        recoveryJobKey: null,
        retiredReason: null,
        retiredAtMs: null,
        headSettled: false,
        sitPending: false,
        parkPending: false,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      });
      return true;
    });
  }
  await ensurePiFollowupAbortRecoveryTable(sql);
  const rows = asRows<{ source_job_id: unknown }>(
    await sql.unsafe(
      `INSERT INTO ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE} (
         source_job_id, owner, repo, pr_number, head_sha, error, source_error, issue_number,
         state, due_at_ms, deferrals, checks, created_at_ms, updated_at_ms
       ) VALUES ($1,$2,$3,$4,$5,$6,$6,$7,'active',$8,0,0,$9,$9)
       ON CONFLICT (source_job_id) DO NOTHING
       RETURNING source_job_id`,
      [
        source.sourceJobId,
        source.owner,
        source.repo,
        source.prNumber,
        source.headSha,
        source.error,
        source.issueNumber ?? 0,
        dueAtMs,
        nowMs,
      ]
    )
  );
  return rows.length > 0;
}

let claimSequence = 0;

function newClaimToken(nowMs: number, sourceJobId: number): string {
  claimSequence += 1;
  return `${nowMs}:${sourceJobId}:${claimSequence}`;
}

/**
 * Atomically claim one due source for a scheduled check. Inserts the recovery
 * row when untracked, or transitions a due active/claimed row to claimed with
 * an incrementing check count. Returns the claimed record, or undefined when
 * another tick owns it, it is retired, or its persisted due time has not
 * arrived.
 */
export async function claimPiFollowupAbortRecovery(
  store: object,
  source: AbortRecoverySource,
  nowMs: number,
  claimLeaseMs: number,
  claimToken?: string
): Promise<PiFollowupAbortRecovery | undefined> {
  const token = claimToken ?? newClaimToken(nowMs, source.sourceJobId);
  const claimedDue = nowMs + Math.max(1, Math.trunc(claimLeaseMs));
  const sql = sqlFor(store);
  if (!sql) {
    return withMemoryLock(store, () => {
      const map = memoryMapFor(store);
      const existing = map.get(source.sourceJobId);
      if (!existing) {
        const created: PiFollowupAbortRecovery = {
          sourceJobId: source.sourceJobId,
          owner: source.owner,
          repo: source.repo,
          prNumber: source.prNumber,
          headSha: source.headSha,
          error: source.error,
          issueNumber: source.issueNumber ?? 0,
          state: "claimed",
          dueAtMs: claimedDue,
          deferrals: 0,
          checks: 1,
          claimToken: token,
          claimedAtMs: nowMs,
          recoveryDelivery: null,
          recoveryJobKey: null,
          retiredReason: null,
          retiredAtMs: null,
          headSettled: false,
          sitPending: false,
          parkPending: false,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        };
        map.set(source.sourceJobId, created);
        return { ...created };
      }
      if (existing.state !== "active" && existing.state !== "claimed") return undefined;
      if (existing.dueAtMs > nowMs) return undefined;
      const next: PiFollowupAbortRecovery = {
        ...existing,
        state: "claimed",
        checks: existing.checks + 1,
        claimToken: token,
        claimedAtMs: nowMs,
        dueAtMs: claimedDue,
        updatedAtMs: nowMs,
      };
      map.set(source.sourceJobId, next);
      return { ...next };
    });
  }
  await ensurePiFollowupAbortRecoveryTable(sql);
  const rows = asRows<Record<string, unknown>>(
    await sql.unsafe(
      `INSERT INTO ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE} (
         source_job_id, owner, repo, pr_number, head_sha, error, source_error, issue_number,
         state, due_at_ms, deferrals, checks, claim_token, claimed_at_ms, created_at_ms, updated_at_ms
       ) VALUES ($1,$2,$3,$4,$5,$6,$6,$7,'claimed',$8,0,1,$9,$10,$10,$10)
       ON CONFLICT (source_job_id) DO UPDATE SET
         state = 'claimed',
         checks = ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE}.checks + 1,
         claim_token = $9,
         claimed_at_ms = $10,
         due_at_ms = $8,
         updated_at_ms = $10,
         issue_number = CASE WHEN EXCLUDED.issue_number > 0
           THEN EXCLUDED.issue_number ELSE ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE}.issue_number END
       WHERE ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE}.state IN ('active', 'claimed')
         AND ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE}.due_at_ms <= $10
       RETURNING ${RECOVERY_COLUMNS}`,
      [
        source.sourceJobId,
        source.owner,
        source.repo,
        source.prNumber,
        source.headSha,
        source.error,
        source.issueNumber ?? 0,
        claimedDue,
        token,
        nowMs,
      ]
    )
  );
  return rows[0] ? mapRecoveryRow(rows[0]) : undefined;
}

/**
 * Compare-and-swap write of one recovery transition. The caller holds the
 * record read/claimed at `expectedState`/`expectedChecks`. Returns false when
 * another writer advanced the row first.
 */
export async function writePiFollowupAbortRecovery(
  store: object,
  next: PiFollowupAbortRecovery,
  expected: { state: PiFollowupAbortRecoveryState; checks: number }
): Promise<boolean> {
  const sql = sqlFor(store);
  if (!sql) {
    return withMemoryLock(store, () => {
      const map = memoryMapFor(store);
      const current = map.get(next.sourceJobId);
      if (!current) return false;
      if (current.state !== expected.state || current.checks !== expected.checks) return false;
      map.set(next.sourceJobId, { ...next });
      return true;
    });
  }
  await ensurePiFollowupAbortRecoveryTable(sql);
  const rows = asRows<{ source_job_id: unknown }>(
    await sql.unsafe(
      `UPDATE ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE} SET state = $2, due_at_ms = $3, deferrals = $4,
           issue_number = $5, claim_token = $6, claimed_at_ms = $7, recovery_delivery = $8,
           recovery_job_key = $9, retired_reason = $10, retired_at_ms = $11, updated_at_ms = $12,
           head_settled = $15, sit_pending = $16, park_pending = $17
       WHERE source_job_id = $1 AND state = $13 AND checks = $14
       RETURNING source_job_id`,
      [
        next.sourceJobId,
        next.state,
        next.dueAtMs,
        next.deferrals,
        next.issueNumber,
        next.claimToken,
        next.claimedAtMs,
        next.recoveryDelivery,
        next.recoveryJobKey,
        next.retiredReason,
        next.retiredAtMs,
        next.updatedAtMs,
        expected.state,
        expected.checks,
        next.headSettled,
        next.sitPending,
        next.parkPending,
      ]
    )
  );
  return rows.length > 0;
}

export interface PiFollowupAbortCandidate {
  sourceJobId: number;
  untracked: boolean;
  state?: PiFollowupAbortRecoveryState | undefined;
  dueAtMs: number;
}

/**
 * Every same-head sibling row that can affect abort recovery on a PR: all
 * follow-up/conflict rows and any cancelled row. Queried directly by
 * repo/PR/head rather than through the newest-50 window so a second abort on
 * the head is never hidden by later unrelated rows.
 */
export async function listAbortRetrySiblingRows(
  store: object,
  owner: string,
  repo: string,
  prNumber: number,
  headSha: string
): Promise<ReviewJobRecord[]> {
  const needle = headSha.trim().toLowerCase();
  const matches = (row: ReviewJobRecord): boolean =>
    row.owner === owner &&
    row.repo === repo &&
    (row.prNumber === prNumber || row.issueNumber === prNumber) &&
    (row.headSha ?? "").trim().toLowerCase() === needle &&
    (row.cancelRequested === true || row.kind === "follow-up" || row.kind === "conflict");
  const rows = memoryRowsFor(store);
  if (rows) {
    return rows
      .filter(matches)
      .sort((a, b) => b.id - a.id)
      .map((row) => ({ ...row }));
  }
  const sql = sqlFor(store);
  if (!sql) {
    const fallback = (
      store as {
        listRowsForNumber?: (o: string, r: string, n: number, limit?: number) => Promise<ReviewJobRecord[]>;
      }
    ).listRowsForNumber;
    if (typeof fallback === "function") {
      const recent = await fallback.call(store, owner, repo, prNumber, 50);
      return recent.filter(matches);
    }
    return [];
  }
  const result = await sql.unsafe(
    `SELECT id, job_key, kind, owner, repo, pr_number, issue_number, head_sha, delivery, state, error,
            cancel_requested, result_markdown, harness_mode, created_at, updated_at
       FROM review_jobs
      WHERE owner = $1 AND repo = $2
        AND (pr_number = $3 OR issue_number = $3)
        AND LOWER(head_sha) = $4
        AND (cancel_requested = TRUE OR kind IN ('follow-up', 'conflict'))
      ORDER BY id DESC`,
    [owner, repo, prNumber, needle]
  );
  return asRows<Record<string, unknown>>(result).map(
    (row) =>
      ({
        id: num(row.id),
        jobKey: str(row.job_key),
        kind: str(row.kind) as ReviewJobRecord["kind"],
        owner: str(row.owner),
        repo: str(row.repo),
        prNumber: num(row.pr_number),
        headSha: str(row.head_sha),
        issueNumber: row.issue_number == null || row.issue_number === "" ? null : num(row.issue_number),
        payload: null,
        delivery: str(row.delivery),
        state: str(row.state) as ReviewJobRecord["state"],
        attempt: 0,
        leasedBy: null,
        leasedUntil: null,
        resultMarkdown: strOrNull(row.result_markdown),
        resultRunner: null,
        resultReason: null,
        error: strOrNull(row.error),
        pendingStatusAt: null,
        publishedAt: null,
        prUpdatedAt: null,
        cancelRequested: bool(row.cancel_requested),
        createdAt: 0,
        updatedAt: 0,
      }) as ReviewJobRecord
  );
}

function cappedCandidateLimit(limit: number | undefined): number {
  const value = limit ?? 50;
  if (!Number.isFinite(value) || value <= 0) return 50;
  return Math.min(Math.floor(value), 50);
}

/** First unretired failed recovery-job row on a saved abort, for ledger-only exhaustion. */
export async function findAbortedPiFollowupRecoveryJob(store: object): Promise<number | undefined> {
  const sql = sqlFor(store);
  if (!sql) {
    const rows = memoryRowsFor(store) ?? [];
    const map = memoryMapFor(store);
    for (const row of rows) {
      if (row.kind !== "follow-up" || row.state !== "failed") continue;
      if (!isAbortRetryDelivery(row.delivery)) continue;
      if (row.cancelRequested === true || row.resultMarkdown) continue;
      if (!isAbortFailureText(row.error)) continue;
      const rec = map.get(row.id);
      if (rec && rec.state !== "active" && rec.state !== "claimed" && rec.state !== "starting") continue;
      return row.id;
    }
    return undefined;
  }
  await ensurePiFollowupAbortRecoveryTable(sql);
  const rows = asRows<{ id: unknown }>(
    await sql.unsafe(
      `SELECT r.id FROM review_jobs r
       LEFT JOIN ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE} rec ON rec.source_job_id = r.id
       WHERE r.kind = 'follow-up'
         AND r.state = 'failed'
         AND r.delivery LIKE 'pi-abort-retry:%'
         AND r.error ILIKE '%The operation was aborted%'
         AND r.cancel_requested = FALSE
         AND r.result_markdown IS NULL
         AND (rec.source_job_id IS NULL OR rec.state IN ('active', 'claimed', 'starting'))
       ORDER BY r.id ASC
       LIMIT 1`
    )
  );
  return rows[0] ? num(rows[0].id) : undefined;
}

/**
 * Exhausted recoveries whose visible terminal-result sit still needs writing.
 * Ledger-only repair retried at the persisted due time across restarts.
 */
export async function listDuePiFollowupAbortSitRepairs(
  store: object,
  nowMs: number,
  limit?: number
): Promise<PiFollowupAbortRecovery[]> {
  const cap = cappedCandidateLimit(limit);
  const sql = sqlFor(store);
  if (!sql) {
    const rows: PiFollowupAbortRecovery[] = [];
    for (const recovery of memoryMapFor(store).values()) {
      if (recovery.state !== "exhausted" || !recovery.sitPending) continue;
      if (recovery.dueAtMs > nowMs) continue;
      rows.push({ ...recovery });
    }
    return rows.sort((a, b) => a.dueAtMs - b.dueAtMs || a.sourceJobId - b.sourceJobId).slice(0, cap);
  }
  await ensurePiFollowupAbortRecoveryTable(sql);
  const rows = asRows<Record<string, unknown>>(
    await sql.unsafe(
      `SELECT ${RECOVERY_COLUMNS} FROM ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE}
       WHERE state = 'exhausted' AND sit_pending = TRUE AND due_at_ms <= $1
       ORDER BY due_at_ms ASC, source_job_id ASC
       LIMIT $2`,
      [nowMs, cap]
    )
  );
  return rows.map(mapRecoveryRow);
}

/**
 * Due recovery work, filtered and ordered before the 50-candidate cap:
 * persisted active/claimed/starting sources due now plus untracked eligible
 * failed Pi abort rows (immediate first check). Retired, started, exhausted,
 * future-due, legacy, cancelled and unlabelled-by-row-stamp matches are not
 * candidates and cannot crowd out due work.
 */
export async function listDuePiFollowupAbortCandidates(
  store: object,
  nowMs: number,
  limit?: number
): Promise<PiFollowupAbortCandidate[]> {
  const cap = cappedCandidateLimit(limit);
  const sql = sqlFor(store);
  if (!sql) {
    const rows = memoryRowsFor(store) ?? [];
    const map = memoryMapFor(store);
    const rowsById = new Map(rows.map((row) => [row.id, row]));
    const candidates: Array<PiFollowupAbortCandidate & { stale: boolean }> = [];
    const settledHeads = new Set<string>();
    for (const recovery of map.values()) {
      if (recovery.state === "exhausted" || (recovery.state === "retired" && recovery.headSettled)) {
        settledHeads.add(
          `${recovery.owner.toLowerCase()}/${recovery.repo.toLowerCase()}#${recovery.prNumber}:${recovery.headSha.toLowerCase()}`
        );
      }
      if (recovery.state !== "active" && recovery.state !== "claimed" && recovery.state !== "starting") continue;
      if (recovery.dueAtMs > nowMs) continue;
      const source = rowsById.get(recovery.sourceJobId);
      const current =
        source !== undefined &&
        (isAbortSourceRow(source) ||
          (isAbortRetryDelivery(source.delivery) &&
            source.kind === "follow-up" &&
            source.state === "failed" &&
            source.cancelRequested !== true &&
            !source.resultMarkdown &&
            isAbortFailureText(source.error)));
      candidates.push({
        sourceJobId: recovery.sourceJobId,
        untracked: false,
        state: recovery.state,
        dueAtMs: recovery.dueAtMs,
        stale: !current,
      });
    }
    for (const row of rows) {
      const eligible =
        isAbortSourceRow(row) ||
        (isAbortRetryDelivery(row.delivery) &&
          row.kind === "follow-up" &&
          row.state === "failed" &&
          row.cancelRequested !== true &&
          !row.resultMarkdown &&
          isAbortFailureText(row.error));
      if (!eligible) continue;
      if (map.has(row.id)) continue;
      const headKey = `${row.owner.toLowerCase()}/${row.repo.toLowerCase()}#${row.prNumber}:${(row.headSha ?? "").toLowerCase()}`;
      if (!isAbortRetryDelivery(row.delivery) && settledHeads.has(headKey)) continue;
      candidates.push({ sourceJobId: row.id, untracked: true, dueAtMs: nowMs, stale: false });
    }
    return candidates
      .sort((a, b) => Number(a.stale) - Number(b.stale) || a.dueAtMs - b.dueAtMs || a.sourceJobId - b.sourceJobId)
      .slice(0, cap)
      .map(({ stale: _stale, ...candidate }) => candidate);
  }
  await ensurePiFollowupAbortRecoveryTable(sql);
  const rows = asRows<Record<string, unknown>>(
    await sql.unsafe(
      `SELECT source_job_id, untracked, state, due_at_ms, stale FROM (
         SELECT rec.source_job_id, 0 AS untracked, rec.state, rec.due_at_ms,
           CASE WHEN r.id IS NULL
             OR r.kind <> 'follow-up'
             OR r.state <> 'failed'
             OR r.cancel_requested = TRUE
             OR r.result_markdown IS NOT NULL
             OR r.error NOT ILIKE '%The operation was aborted%'
             OR NOT (r.harness_mode = 'pi' OR r.delivery LIKE 'pi-abort-retry:%')
           THEN 1 ELSE 0 END AS stale
         FROM ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE} rec
         LEFT JOIN review_jobs r ON r.id = rec.source_job_id
         WHERE rec.state IN ('active', 'claimed', 'starting') AND rec.due_at_ms <= $1
         UNION ALL
         SELECT r.id AS source_job_id, 1 AS untracked, NULL::text AS state, $1::bigint AS due_at_ms, 0 AS stale
         FROM review_jobs r
         LEFT JOIN ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE} rec ON rec.source_job_id = r.id
         WHERE rec.source_job_id IS NULL
           AND r.kind = 'follow-up'
           AND r.state = 'failed'
           AND r.error ILIKE '%The operation was aborted%'
           AND r.cancel_requested = FALSE
           AND r.result_markdown IS NULL
           AND (r.harness_mode = 'pi' OR r.delivery LIKE 'pi-abort-retry:%')
           AND (
             r.delivery LIKE 'pi-abort-retry:%'
             OR NOT EXISTS (
               SELECT 1 FROM pi_followup_abort_recoveries same_head
               WHERE same_head.owner = r.owner
                 AND same_head.repo = r.repo
                 AND same_head.pr_number = r.pr_number
                 AND LOWER(same_head.head_sha) = LOWER(r.head_sha)
                 AND (
                   same_head.state = 'exhausted'
                   OR (same_head.state = 'retired' AND same_head.head_settled = TRUE)
                 )
             )
           )
       ) due
       ORDER BY stale ASC, due_at_ms ASC, source_job_id ASC
       LIMIT $2`,
      [nowMs, cap]
    )
  );
  return rows.map((row) => {
    const stateRaw = str(row.state);
    const state: PiFollowupAbortRecoveryState | undefined =
      stateRaw === "active" ||
      stateRaw === "claimed" ||
      stateRaw === "starting" ||
      stateRaw === "started" ||
      stateRaw === "retired" ||
      stateRaw === "exhausted"
        ? stateRaw
        : undefined;
    return {
      sourceJobId: num(row.source_job_id),
      untracked: num(row.untracked) === 1,
      ...(state ? { state } : {}),
      dueAtMs: num(row.due_at_ms),
    };
  });
}
