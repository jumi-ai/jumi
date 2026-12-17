/**
 * Durable row storage for GitHub Pi follow-up CI holds.
 *
 * Every mutation is keyed to the exact observed row: job key, generation,
 * delivery, issue and both timestamps. A zero-row conditional match means a
 * concurrent refresh changed the row, so callers yield to the next due pass
 * instead of deleting or rescheduling the newer hold.
 */
import type { SqlClient } from "./sql_client.ts";

export interface FollowUpCiHoldRow {
  jobKey: string;
  owner: string;
  repo: string;
  prNumber: number;
  issueNumber: number;
  headSha: string;
  delivery: string;
  generation: number;
  firstSeenMs: number;
  waitUntilMs: number;
}

export type HoldMutationOutcome = "matched" | "stale";

const FOLLOWUP_CI_HOLDS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS followup_ci_holds (
  job_key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  issue_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  delivery TEXT NOT NULL DEFAULT '',
  generation INTEGER NOT NULL DEFAULT 0,
  first_seen_ms BIGINT NOT NULL,
  wait_until_ms BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS followup_ci_holds_pr
  ON followup_ci_holds (owner, repo, pr_number);
`;

const memoryHolds = new WeakMap<object, Map<string, FollowUpCiHoldRow>>();

function memoryMapFor(store: object): Map<string, FollowUpCiHoldRow> {
  let map = memoryHolds.get(store);
  if (!map) {
    map = new Map();
    memoryHolds.set(store, map);
  }
  return map;
}

function holdSqlFor(store: unknown): SqlClient | undefined {
  const sql = (store as { sql?: SqlClient }).sql;
  return sql && typeof sql.unsafe === "function" ? sql : undefined;
}

async function ensureHoldTable(sql: SqlClient): Promise<void> {
  await sql.unsafe(FOLLOWUP_CI_HOLDS_SCHEMA_SQL);
}

export type HoldStore = object;

/** True when `actual` still carries every observed ownership field plus the requested overrides. */
export function holdRowMatches(
  actual: FollowUpCiHoldRow,
  expected: FollowUpCiHoldRow,
  overrides?: { delivery?: string; waitUntilMs?: number }
): boolean {
  const delivery = overrides?.delivery ?? expected.delivery;
  const waitUntilMs = overrides?.waitUntilMs ?? expected.waitUntilMs;
  return (
    actual.jobKey === expected.jobKey &&
    actual.generation === expected.generation &&
    actual.delivery === delivery &&
    actual.issueNumber === expected.issueNumber &&
    actual.firstSeenMs === expected.firstSeenMs &&
    actual.waitUntilMs === waitUntilMs
  );
}

function rowFromSql(row: Record<string, unknown>): FollowUpCiHoldRow {
  return {
    jobKey: String(row.job_key),
    owner: String(row.owner),
    repo: String(row.repo),
    prNumber: Number(row.pr_number),
    issueNumber: Number(row.issue_number),
    headSha: String(row.head_sha),
    delivery: String(row.delivery ?? ""),
    generation: Number(row.generation ?? 0),
    firstSeenMs: Number(row.first_seen_ms),
    waitUntilMs: Number(row.wait_until_ms),
  };
}

export async function findFollowUpCiHold(store: HoldStore, holdKey: string): Promise<FollowUpCiHoldRow | undefined> {
  const sql = holdSqlFor(store);
  // No `sql` client means the in-process test store; production SQL errors
  // propagate so the router fails open instead of claiming a durable wait
  // from memory (a restart would lose the collapsed wake with no retry).
  if (!sql) return memoryMapFor(store as object).get(holdKey);
  await ensureHoldTable(sql);
  const rows = (await sql.unsafe(
    `SELECT job_key, owner, repo, pr_number, issue_number, head_sha, delivery, generation, first_seen_ms, wait_until_ms FROM followup_ci_holds WHERE job_key = $1 LIMIT 1`,
    [holdKey]
  )) as Array<Record<string, unknown>>;
  const row = rows[0];
  if (!row) return undefined;
  return rowFromSql(row);
}

export async function insertFollowUpCiHoldIfMissing(
  store: HoldStore,
  hold: FollowUpCiHoldRow,
  refreshExisting = false
): Promise<boolean> {
  const sql = holdSqlFor(store);
  if (!sql) {
    const map = memoryMapFor(store as object);
    const existing = map.has(hold.jobKey);
    if (existing && !refreshExisting) return false;
    map.set(hold.jobKey, { ...hold });
    return !existing;
  }
  // Production SQL failures throw: the router fails open (enqueue as today) and
  // never reports a durable `waiting` hold backed only by memory.
  await ensureHoldTable(sql);
  const conflict = refreshExisting
    ? "DO UPDATE SET delivery = EXCLUDED.delivery, generation = EXCLUDED.generation, issue_number = EXCLUDED.issue_number, first_seen_ms = EXCLUDED.first_seen_ms, wait_until_ms = EXCLUDED.wait_until_ms"
    : "DO NOTHING";
  const rows = (await sql.unsafe(
    `INSERT INTO followup_ci_holds (job_key, owner, repo, pr_number, issue_number, head_sha, delivery, generation, first_seen_ms, wait_until_ms) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (job_key) ${conflict} RETURNING job_key`,
    [
      hold.jobKey,
      hold.owner,
      hold.repo,
      hold.prNumber,
      hold.issueNumber,
      hold.headSha,
      hold.delivery,
      hold.generation,
      hold.firstSeenMs,
      hold.waitUntilMs,
    ]
  )) as Array<unknown>;
  return rows.length > 0;
}

export function deleteFollowUpCiHold(store: HoldStore, hold: FollowUpCiHoldRow): Promise<HoldMutationOutcome>;
/** Legacy key-only fixture overload; release/recovery paths always pass the observed row. */
export function deleteFollowUpCiHold(store: HoldStore, holdKey: string): Promise<undefined>;
export async function deleteFollowUpCiHold(
  store: HoldStore,
  holdOrKey: FollowUpCiHoldRow | string
): Promise<HoldMutationOutcome | undefined> {
  const sql = holdSqlFor(store);
  if (typeof holdOrKey === "string") {
    const holdKey = holdOrKey;
    if (!sql) {
      memoryMapFor(store as object).delete(holdKey);
      return;
    }
    await ensureHoldTable(sql);
    await sql.unsafe(`DELETE FROM followup_ci_holds WHERE job_key = $1`, [holdKey]);
    return;
  }
  const hold = holdOrKey;
  if (!sql) {
    const map = memoryMapFor(store as object);
    const current = map.get(hold.jobKey);
    if (!current || !holdRowMatches(current, hold)) return "stale";
    map.delete(hold.jobKey);
    return "matched";
  }
  await ensureHoldTable(sql);
  const rows = (await sql.unsafe(
    `DELETE FROM followup_ci_holds WHERE job_key = $1 AND generation = $2 AND delivery = $3 AND issue_number = $4 AND first_seen_ms = $5 AND wait_until_ms = $6 RETURNING job_key`,
    [hold.jobKey, hold.generation, hold.delivery, hold.issueNumber, hold.firstSeenMs, hold.waitUntilMs]
  )) as Array<unknown>;
  return rows.length > 0 ? "matched" : "stale";
}

/** Select holds, optionally only those due by `dueBeforeMs`, oldest due first. */
export async function listFollowUpCiHolds(
  store: HoldStore,
  opts?: { dueBeforeMs?: number; limit?: number }
): Promise<FollowUpCiHoldRow[]> {
  const sql = holdSqlFor(store);
  const dueBeforeMs = opts?.dueBeforeMs;
  const limit = Math.max(1, Math.min(500, Math.trunc(opts?.limit ?? 200)));
  if (!sql) {
    let rows = [...memoryMapFor(store as object).values()];
    if (dueBeforeMs !== undefined) rows = rows.filter((row) => row.waitUntilMs <= dueBeforeMs);
    return rows
      .sort((a, b) =>
        dueBeforeMs !== undefined
          ? a.waitUntilMs - b.waitUntilMs || a.firstSeenMs - b.firstSeenMs || a.jobKey.localeCompare(b.jobKey)
          : a.firstSeenMs - b.firstSeenMs || a.jobKey.localeCompare(b.jobKey)
      )
      .slice(0, limit)
      .map((row) => ({ ...row }));
  }
  await ensureHoldTable(sql);
  const rows = (await sql.unsafe(
    dueBeforeMs !== undefined
      ? `SELECT job_key, owner, repo, pr_number, issue_number, head_sha, delivery, generation, first_seen_ms, wait_until_ms FROM followup_ci_holds WHERE wait_until_ms <= $1::bigint ORDER BY wait_until_ms ASC, first_seen_ms ASC, job_key ASC LIMIT $2`
      : `SELECT job_key, owner, repo, pr_number, issue_number, head_sha, delivery, generation, first_seen_ms, wait_until_ms FROM followup_ci_holds ORDER BY first_seen_ms ASC, job_key ASC LIMIT $1`,
    dueBeforeMs !== undefined ? [dueBeforeMs, limit] : [limit]
  )) as Array<Record<string, unknown>>;
  return rows.map(rowFromSql);
}

export function rearmFollowUpCiHold(
  store: HoldStore,
  hold: FollowUpCiHoldRow,
  waitUntilMs: number
): Promise<HoldMutationOutcome>;
/** Legacy key-only fixture overload; release/recovery paths always pass the observed row. */
export function rearmFollowUpCiHold(store: HoldStore, holdKey: string, waitUntilMs: number): Promise<undefined>;
export async function rearmFollowUpCiHold(
  store: HoldStore,
  holdOrKey: FollowUpCiHoldRow | string,
  waitUntilMs: number
): Promise<HoldMutationOutcome | undefined> {
  const sql = holdSqlFor(store);
  if (typeof holdOrKey === "string") {
    const holdKey = holdOrKey;
    if (!sql) {
      const map = memoryMapFor(store as object);
      const existing = map.get(holdKey);
      if (existing) map.set(holdKey, { ...existing, waitUntilMs });
      return;
    }
    await ensureHoldTable(sql);
    await sql.unsafe(`UPDATE followup_ci_holds SET wait_until_ms = $2 WHERE job_key = $1`, [holdKey, waitUntilMs]);
    return;
  }
  const hold = holdOrKey;
  if (!sql) {
    const map = memoryMapFor(store as object);
    const current = map.get(hold.jobKey);
    if (!current || !holdRowMatches(current, hold)) return "stale";
    map.set(hold.jobKey, { ...current, waitUntilMs });
    return "matched";
  }
  await ensureHoldTable(sql);
  const rows = (await sql.unsafe(
    `UPDATE followup_ci_holds SET wait_until_ms = $7 WHERE job_key = $1 AND generation = $2 AND delivery = $3 AND issue_number = $4 AND first_seen_ms = $5 AND wait_until_ms = $6 RETURNING job_key`,
    [hold.jobKey, hold.generation, hold.delivery, hold.issueNumber, hold.firstSeenMs, hold.waitUntilMs, waitUntilMs]
  )) as Array<unknown>;
  return rows.length > 0 ? "matched" : "stale";
}

export function setFollowUpCiHoldDelivery(
  store: HoldStore,
  hold: FollowUpCiHoldRow,
  delivery: string
): Promise<HoldMutationOutcome>;
/** Legacy key-only fixture overload; release/recovery paths always pass the observed row. */
export function setFollowUpCiHoldDelivery(store: HoldStore, holdKey: string, delivery: string): Promise<undefined>;
export async function setFollowUpCiHoldDelivery(
  store: HoldStore,
  holdOrKey: FollowUpCiHoldRow | string,
  delivery: string
): Promise<HoldMutationOutcome | undefined> {
  const sql = holdSqlFor(store);
  if (typeof holdOrKey === "string") {
    const holdKey = holdOrKey;
    if (!sql) {
      const map = memoryMapFor(store as object);
      const existing = map.get(holdKey);
      if (existing) map.set(holdKey, { ...existing, delivery });
      return;
    }
    await ensureHoldTable(sql);
    await sql.unsafe(`UPDATE followup_ci_holds SET delivery = $2 WHERE job_key = $1`, [holdKey, delivery]);
    return;
  }
  const hold = holdOrKey;
  if (!sql) {
    const map = memoryMapFor(store as object);
    const current = map.get(hold.jobKey);
    if (!current || !holdRowMatches(current, hold)) return "stale";
    map.set(hold.jobKey, { ...current, delivery });
    return "matched";
  }
  await ensureHoldTable(sql);
  const rows = (await sql.unsafe(
    `UPDATE followup_ci_holds SET delivery = $7 WHERE job_key = $1 AND generation = $2 AND delivery = $3 AND issue_number = $4 AND first_seen_ms = $5 AND wait_until_ms = $6 RETURNING job_key`,
    [hold.jobKey, hold.generation, hold.delivery, hold.issueNumber, hold.firstSeenMs, hold.waitUntilMs, delivery]
  )) as Array<unknown>;
  return rows.length > 0 ? "matched" : "stale";
}
