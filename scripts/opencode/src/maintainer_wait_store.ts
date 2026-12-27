import { type SqlClient, wrapSqlError } from "./sql_client.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Explicit PR identity for new maintainer waits.
 *
 * Split from `router_sits.ts` to keep the file-size ratchet green: the
 * store owns the ledger rows, this module owns the maintainer-wait table
 * plus its best-effort helpers. No periodic scans, no forge reads.
 */

export interface MaintainerWaitRecord {
  owner: string;
  repo: string;
  /** Pull number carrying the maintainer question. Explicit PR identity for new waits. */
  prNumber: number;
  /** Head SHA the question was asked on. Empty when unknown. */
  headSha: string;
  /** Epoch ms when the wait was recorded. Guards delayed completions. */
  decidedAt: number;
}

export const MAINTAINER_WAITS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS maintainer_waits (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL DEFAULT '',
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, pr_number)
);
`;

/** Board-list bound shared with router sits. Memory and Postgres drop the same tail. */
const MAINTAINER_WAIT_LIST_LIMIT = 500;

function num(value: unknown): number {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return value;
  if (typeof value === "string" && value !== "") return Number(value);
  throw new Error(`expected number, got ${typeof value}`);
}

function epoch(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function asRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

function maintainerWaitKey(owner: string, repo: string, prNumber: number): string {
  // Forge logins are case-insensitive: fold so `Acme/Demo#892` and
  // `acme/demo#892` share one entry, matching `boardWaitKey`.
  return foldedLedgerKey(owner, repo, prNumber);
}

/**
 * Folded identity shared by sits, closed markers, and maintainer waits.
 * Forge logins are case-insensitive, so `Acme/Demo#892` and
 * `acme/demo#892` are one entry everywhere, matching `boardWaitKey`.
 */
export function foldedLedgerKey(owner: string, repo: string, number: number): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;
}

/**
 * Collapse legacy cross-case duplicates (`Acme/Demo#892` vs `acme/demo#892`)
 * so Postgres lists match the single folded entry Memory keeps. Keeps the
 * first row per folded key; callers re-apply their sort/cap afterwards.
 */
export function dedupeByKey<T>(rows: T[], key: (row: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    const k = key(row);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(row);
  }
  return out;
}

export function memoryRememberMaintainerWait(
  rows: Map<string, MaintainerWaitRecord>,
  owner: string,
  repo: string,
  prNumber: number,
  headSha?: string,
  decidedAtMs?: number
): void {
  if (!owner || !repo || !Number.isFinite(prNumber)) return;
  const sha = typeof headSha === "string" ? headSha.trim() : "";
  let decidedAt = Number.isFinite(decidedAtMs) ? Number(decidedAtMs) : Date.now();
  // Monotonic version: an overwrite within the same millisecond must still
  // change the version so the guarded clear can tell newer from older.
  const prev = rows.get(maintainerWaitKey(owner, repo, prNumber))?.decidedAt;
  if (Number.isFinite(prev) && Number(prev) >= decidedAt) decidedAt = Number(prev) + 1;
  rows.set(maintainerWaitKey(owner, repo, prNumber), { owner, repo, prNumber, headSha: sha, decidedAt });
}

export function memoryClearMaintainerWait(
  rows: Map<string, MaintainerWaitRecord>,
  owner: string,
  repo: string,
  prNumber: number
): void {
  rows.delete(maintainerWaitKey(owner, repo, prNumber));
}

export function memoryGetMaintainerWait(
  rows: Map<string, MaintainerWaitRecord>,
  owner: string,
  repo: string,
  prNumber: number
): MaintainerWaitRecord | undefined {
  const row = rows.get(maintainerWaitKey(owner, repo, prNumber));
  return row ? { ...row } : undefined;
}

export function memoryListMaintainerWaits(rows: Map<string, MaintainerWaitRecord>): MaintainerWaitRecord[] {
  return [...rows.values()]
    .map((row) => ({ ...row }))
    .sort((a, b) => {
      if (a.owner !== b.owner) return a.owner < b.owner ? -1 : 1;
      if (a.repo !== b.repo) return a.repo < b.repo ? -1 : 1;
      return a.prNumber - b.prNumber;
    })
    .slice(0, MAINTAINER_WAIT_LIST_LIMIT);
}

export async function pgRememberMaintainerWait(
  sql: SqlClient,
  owner: string,
  repo: string,
  prNumber: number,
  headSha?: string,
  decidedAtMs?: number
): Promise<void> {
  if (!owner || !repo || !Number.isFinite(prNumber)) return;
  const sha = typeof headSha === "string" ? headSha.trim() : "";
  // Optional explicit timestamp for tests. Production callers omit it and
  // keep NOW() so rolling old/new images share the column without a schema
  // change. `to_timestamp` keeps Postgres parity with Memory's epoch ms.
  const explicit = Number.isFinite(decidedAtMs) ? Number(decidedAtMs) : undefined;
  try {
    // Case-insensitive upsert without a schema change (rolling-compatible):
    // a legacy row stored as `Acme/Demo` must match a lookup for `acme/demo`.
    // Storage keeps the caller's verbatim case so old-image verbatim reads
    // keep working; matching below is case-insensitive either way.
    const existing = asRows<{ one: unknown }>(
      await sql.unsafe(
        `SELECT 1 AS one FROM maintainer_waits WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND pr_number = $3 LIMIT 1`,
        [owner, repo, prNumber]
      )
    );
    if (existing.length > 0) {
      if (explicit !== undefined) {
        await sql.unsafe(
          `UPDATE maintainer_waits SET head_sha = $4, decided_at = to_timestamp($5 / 1000.0) WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND pr_number = $3`,
          [owner, repo, prNumber, sha, explicit]
        );
        return;
      }
      await sql.unsafe(
        `UPDATE maintainer_waits SET head_sha = $4, decided_at = NOW() WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND pr_number = $3`,
        [owner, repo, prNumber, sha]
      );
      return;
    }
    if (explicit !== undefined) {
      await sql.unsafe(
        `INSERT INTO maintainer_waits (owner, repo, pr_number, head_sha, decided_at)
       VALUES ($1, $2, $3, $4, to_timestamp($5 / 1000.0))
       ON CONFLICT (owner, repo, pr_number)
       DO UPDATE SET head_sha = EXCLUDED.head_sha, decided_at = EXCLUDED.decided_at`,
        [owner, repo, prNumber, sha, explicit]
      );
      return;
    }
    await sql.unsafe(
      `INSERT INTO maintainer_waits (owner, repo, pr_number, head_sha, decided_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (owner, repo, pr_number)
       DO UPDATE SET head_sha = EXCLUDED.head_sha, decided_at = NOW()`,
      [owner, repo, prNumber, sha]
    );
  } catch (err) {
    wrapSqlError(err);
  }
}

export async function pgClearMaintainerWait(
  sql: SqlClient,
  owner: string,
  repo: string,
  prNumber: number
): Promise<void> {
  try {
    await sql.unsafe(
      `DELETE FROM maintainer_waits WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND pr_number = $3`,
      [owner, repo, prNumber]
    );
  } catch (err) {
    wrapSqlError(err);
  }
}

export async function pgGetMaintainerWait(
  sql: SqlClient,
  owner: string,
  repo: string,
  prNumber: number
): Promise<MaintainerWaitRecord | undefined> {
  if (!owner || !repo || !Number.isFinite(prNumber)) return undefined;
  try {
    const rows = asRows<{
      owner: unknown;
      repo: unknown;
      pr_number: unknown;
      head_sha: unknown;
      decided_at: unknown;
    }>(
      await sql.unsafe(
        `SELECT owner, repo, pr_number, head_sha, decided_at FROM maintainer_waits WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND pr_number = $3 LIMIT 1`,
        [owner, repo, prNumber]
      )
    );
    const row = rows[0];
    if (!row) return undefined;
    return {
      owner: String(row.owner),
      repo: String(row.repo),
      prNumber: num(row.pr_number),
      headSha: typeof row.head_sha === "string" ? row.head_sha : "",
      decidedAt: epoch(row.decided_at),
    };
  } catch (err) {
    wrapSqlError(err);
  }
}

export async function pgListMaintainerWaits(sql: SqlClient): Promise<MaintainerWaitRecord[]> {
  try {
    const rows = asRows<{
      owner: unknown;
      repo: unknown;
      pr_number: unknown;
      head_sha: unknown;
      decided_at: unknown;
    }>(
      await sql.unsafe(
        `SELECT owner, repo, pr_number, head_sha, decided_at FROM maintainer_waits ORDER BY owner ASC, repo ASC, pr_number ASC LIMIT ${MAINTAINER_WAIT_LIST_LIMIT}`
      )
    );
    // Legacy cross-case duplicates collapse to one folded entry, matching
    // the single entry Memory keeps for the same pair.
    return dedupeByKey(
      rows.map((row) => ({
        owner: String(row.owner),
        repo: String(row.repo),
        prNumber: num(row.pr_number),
        headSha: typeof row.head_sha === "string" ? row.head_sha : "",
        decidedAt: epoch(row.decided_at),
      })),
      (row) => foldedLedgerKey(row.owner, row.repo, row.prNumber)
    );
  } catch (err) {
    wrapSqlError(err);
  }
}

/**
 * Case-insensitive ledger writes shared with `router_sits`.
 *
 * Lives here so `router_sits.ts` stays within the file-size ratchet: the
 * router sit store delegates its two upserts, keeping one folded identity
 * (`Acme/Demo` vs `acme/demo`) for sits, closed markers, and maintainer
 * waits without a schema change (rolling-compatible). Storage keeps the
 * caller's verbatim case; matching folds via `LOWER()`, so old-image
 * verbatim reads keep working. No periodic scans, no forge reads.
 */

/** Upsert one `router_sits` row matched case-insensitively. Caller validates `reason`. */
export async function pgRememberSitRow(
  sql: SqlClient,
  owner: string,
  repo: string,
  number: number,
  reason: string
): Promise<void> {
  try {
    const existing = asRows<{ one: unknown }>(
      await sql.unsafe(
        `SELECT 1 AS one FROM router_sits WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3 LIMIT 1`,
        [owner, repo, number]
      )
    );
    if (existing.length > 0) {
      await sql.unsafe(
        `UPDATE router_sits SET reason = $4, decided_at = NOW(), updated_at = NOW() WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3`,
        [owner, repo, number, reason]
      );
      return;
    }
    await sql.unsafe(
      `INSERT INTO router_sits (owner, repo, number, reason, decided_at, updated_at)
       VALUES ($1, $2, $3, $4, NOW(), NOW())
       ON CONFLICT (owner, repo, number)
       DO UPDATE SET reason = EXCLUDED.reason, decided_at = NOW(), updated_at = NOW()`,
      [owner, repo, number, reason]
    );
  } catch (err) {
    wrapSqlError(err);
  }
}

/** Insert one `router_sits` row only when no case-insensitive row exists; true when inserted. */
export async function pgRememberSitRowIfAbsent(
  sql: SqlClient,
  owner: string,
  repo: string,
  number: number,
  reason: string
): Promise<boolean> {
  try {
    const rows = asRows<{ one: unknown }>(
      await sql.unsafe(
        `INSERT INTO router_sits (owner, repo, number, reason, decided_at, updated_at)
         SELECT $1::text, $2::text, $3::integer, $4::text, NOW(), NOW()
         WHERE NOT EXISTS (
           SELECT 1 FROM router_sits WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3
         )
         ON CONFLICT (owner, repo, number) DO NOTHING
         RETURNING 1 AS one`,
        [owner, repo, number, reason]
      )
    );
    return rows.length > 0;
  } catch (err) {
    wrapSqlError(err);
  }
}

/**
 * Conditional delete for the board's dismissal snapshot: remove one sit only
 * when the case-folded coordinates, exact reason, and epoch-ms decision
 * timestamp still match what the operator confirmed. Postgres stores
 * timestamps at microsecond precision, so compare the millisecond bucket the
 * board actually exposes (`decidedAt` epoch ms) instead of exact equality.
 */
export async function pgClearSitIfMatch(
  sql: SqlClient,
  owner: string,
  repo: string,
  number: number,
  reason: string,
  decidedAt: number
): Promise<boolean> {
  try {
    const result = await sql.unsafe(
      `DELETE FROM router_sits
       WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3
         AND reason = $4
         AND decided_at >= to_timestamp($5 / 1000.0)
         AND decided_at < to_timestamp(($5 + 1) / 1000.0)
       RETURNING 1 AS one`,
      [owner, repo, number, reason, decidedAt]
    );
    const rows = asRows<unknown>(result);
    if (rows.length > 0) return true;
    if (result && typeof result === "object") {
      const rec = result as { rowCount?: unknown; count?: unknown };
      if (typeof rec.rowCount === "number") return rec.rowCount > 0;
      if (typeof rec.count === "number") return rec.count > 0;
    }
    return false;
  } catch (err) {
    wrapSqlError(err);
  }
}

/** Upsert one `closed_pulls` marker matched case-insensitively. */
export async function pgMarkPullClosedRow(sql: SqlClient, owner: string, repo: string, number: number): Promise<void> {
  try {
    const existing = asRows<{ one: unknown }>(
      await sql.unsafe(
        `SELECT 1 AS one FROM closed_pulls WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3 LIMIT 1`,
        [owner, repo, number]
      )
    );
    if (existing.length > 0) {
      await sql.unsafe(
        `UPDATE closed_pulls SET closed_at = NOW() WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3`,
        [owner, repo, number]
      );
      return;
    }
    await sql.unsafe(
      `INSERT INTO closed_pulls (owner, repo, number, closed_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (owner, repo, number)
       DO UPDATE SET closed_at = NOW()`,
      [owner, repo, number]
    );
  } catch (err) {
    wrapSqlError(err);
  }
}

/** Explicit PR identity methods shared by the sit store. No import cycle with the sit store. */
export interface MaintainerWaitMethods {
  rememberMaintainerWait?(
    owner: string,
    repo: string,
    prNumber: number,
    headSha?: string,
    decidedAtMs?: number
  ): Promise<void>;
  clearMaintainerWait?(owner: string, repo: string, prNumber: number): Promise<void>;
  getMaintainerWait?(owner: string, repo: string, prNumber: number): Promise<MaintainerWaitRecord | undefined>;
  listMaintainerWaits?(): Promise<MaintainerWaitRecord[]>;
}

/** Minimal structural surface for the best-effort helpers. No import cycle with the sit store. */
export interface MaintainerWaitSink extends MaintainerWaitMethods {
  clear(owner: string, repo: string, number: number): Promise<void>;
}

/** Best-effort explicit PR identity for a new maintainer wait. Never throws. */
export async function rememberMaintainerWaitBestEffort(
  sits: MaintainerWaitSink | undefined,
  owner: string,
  repo: string,
  prNumber: number,
  headSha?: string,
  logger?: (message: string) => void,
  decidedAtMs?: number
): Promise<void> {
  if (!sits?.rememberMaintainerWait) return;
  if (!owner || !repo || !Number.isFinite(prNumber)) return;
  try {
    await sits.rememberMaintainerWait(owner, repo, prNumber, headSha, decidedAtMs);
  } catch (err) {
    logger?.(`maintainer wait remember failed ${owner}/${repo}#${prNumber}: ${errorMessage(err)}`);
  }
}

/** Best-effort clear of both the sit row and its explicit PR identity. Never throws. */
async function clearMaintainerWaitBestEffort(
  sits: MaintainerWaitSink | undefined,
  owner: string,
  repo: string,
  prNumber: number,
  logger?: (message: string) => void
): Promise<void> {
  if (!sits) return;
  try {
    await sits.clear(owner, repo, prNumber);
  } catch (err) {
    logger?.(`sit clear failed ${owner}/${repo}#${prNumber}: ${errorMessage(err)}`);
  }
  try {
    await sits.clearMaintainerWait?.(owner, repo, prNumber);
  } catch (err) {
    logger?.(`maintainer wait clear failed ${owner}/${repo}#${prNumber}: ${errorMessage(err)}`);
  }
}

/**
 * Guarded maintainer-wait clear: a delayed completion for an older review
 * must not clear a newer wait, even on the same head SHA. The single per-PR
 * row is overwritten by each new question, so the caller snapshots
 * `decidedAt` (the ledger version) before its fresh forge reads and passes
 * it as `expectedDecidedAtMs`: the clear only proceeds when the stored row
 * still carries that version. A newer wait that overwrote the row mid-settle
 * (or a fresh wait that appeared after an absent snapshot) keeps the board
 * state. When explicit PR identity exists, the settled head must also match
 * the current wait's head (or the wait has no head). Without identity, never
 * clear here. When `expectedDecidedAtMs` is omitted the head-only guard
 * applies so older callers keep working.
 */
export async function clearSettledMaintainerWaitBestEffort(
  sits: MaintainerWaitSink | undefined,
  owner: string,
  repo: string,
  prNumber: number,
  settledHeadSha: string,
  logger?: (message: string) => void,
  expectedDecidedAtMs?: number
): Promise<boolean> {
  if (!sits) return false;
  const want = (settledHeadSha ?? "").trim().toLowerCase();
  const settled = Number(expectedDecidedAtMs);
  const haveExpected = Number.isFinite(settled) ? settled : undefined;
  try {
    const detail = await sits.getMaintainerWait?.(owner, repo, prNumber);
    if (detail) {
      const have = (detail.headSha ?? "").trim().toLowerCase();
      if (have && want && have !== want) return false;
      // Same-head delayed completion: only the matching review's board state
      // clears. Equal versions clear (no overwrite since the snapshot).
      if (haveExpected !== undefined && detail.decidedAt !== haveExpected) {
        return false;
      }
    }
  } catch {
    // Missing table on old images reads as no detail: fall through to clear.
  }
  await clearMaintainerWaitBestEffort(sits, owner, repo, prNumber, logger);
  return true;
}

/** Ledger version snapshot for the guarded clear. Lives here so `hold_settlement.ts` stays small. */
export interface MaintainerWaitVersionSnapshot {
  expectedDecidedAtMs?: number;
  hadWait: boolean;
  snapshotFailed: boolean;
}

/**
 * Snapshot the ledger version before the fresh forge reads. The single
 * per-PR row is overwritten by each new question, so the guarded clear only
 * clears when the row still carries this version. Best-effort: an
 * unreadable snapshot clears nothing by itself (the guarded clear falls
 * back to the head check).
 */
export async function snapshotMaintainerWaitVersionBestEffort(
  sits: MaintainerWaitSink | undefined,
  owner: string,
  repo: string,
  prNumber: number
): Promise<MaintainerWaitVersionSnapshot> {
  try {
    const snap = await sits?.getMaintainerWait?.(owner, repo, prNumber);
    if (snap && Number.isFinite(snap.decidedAt)) {
      return { expectedDecidedAtMs: snap.decidedAt, hadWait: true, snapshotFailed: false };
    }
    if (snap) return { hadWait: true, snapshotFailed: false };
  } catch {
    return { expectedDecidedAtMs: undefined, hadWait: false, snapshotFailed: true };
  }
  return { expectedDecidedAtMs: undefined, hadWait: false, snapshotFailed: false };
}
