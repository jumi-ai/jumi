/**
 * Durable notice records for the worker limit wait comment (jumi#1544).
 *
 * One record per issue or pull request that has (or still needs) a wait
 * comment. The comment itself lives on the forge; this ledger row remembers
 * the last confirmed body and which queued wait it shows so a router tick can
 * finish an edit after a forge outage and never repost or overwrite a newer
 * wait. Kept out of `review_jobs.ts` for the file-size ratchet.
 */

import type { SqlClient } from "./sql_client.ts";

export interface LimitWaitNoticeRecord {
  owner: string;
  repo: string;
  number: number;
  commentId: number | null;
  /** Last confirmed comment body written by Jumi, or null until a write lands. */
  body: string | null;
  /** Last confirmed visible wait key, or null for a pending ended notice. */
  waitKey: string | null;
  /** Queued wait row displayed by the comment; null once the wait ended. */
  waitRowId: number | null;
  updatedAt: number;
  /** Process holding the ledger claim while it makes a forge call, if any. */
  claimToken: string | null;
  /** Wall-clock time the claim expires on its own. */
  claimExpiresAt: number | null;
  /** Failed attempt retry floor: no process may claim the notice before this time. */
  retryAfter: number | null;
  /** A late finisher lost its claim after a forge edit: next pass must verify the visible body. */
  needsCheck: boolean;
}

export type LimitWaitNoticeFields = Pick<
  LimitWaitNoticeRecord,
  "commentId" | "body" | "waitKey" | "waitRowId" | "updatedAt"
>;

export interface LimitWaitNoticeClaimInput {
  token: string;
  nowMs: number;
  expiresAtMs: number;
  /** Pending record fields used only when no notice exists yet. */
  initial?: LimitWaitNoticeFields;
}

export interface LimitWaitNoticeStore {
  get(owner: string, repo: string, number: number): Promise<LimitWaitNoticeRecord | undefined>;
  put(record: LimitWaitNoticeRecord): Promise<void>;
  delete(owner: string, repo: string, number: number): Promise<void>;
  list(owner?: string, repo?: string): Promise<LimitWaitNoticeRecord[]>;
  /** Atomically claim a record when unclaimed and past its retry floor. */
  claim(
    owner: string,
    repo: string,
    number: number,
    input: LimitWaitNoticeClaimInput
  ): Promise<LimitWaitNoticeRecord | undefined>;
  /** Fenced confirmed-body write: succeeds only while the token still holds the claim. */
  confirm(owner: string, repo: string, number: number, token: string, fields: LimitWaitNoticeFields): Promise<boolean>;
  /** Fenced delete: removes the notice only while the token still holds the claim. */
  deleteClaimed(owner: string, repo: string, number: number, token: string): Promise<boolean>;
  /** Force the next pass to verify the visible body after a lost-claim forge write. */
  markNeedsCheck(owner: string, repo: string, number: number, commentId: number | null, nowMs: number): Promise<void>;
  /** Release a held claim (fenced by token) and set the next retry floor (or null on success). */
  release(owner: string, repo: string, number: number, token: string, retryAfterMs: number | null): Promise<void>;
}

export interface QueuedLimitWaitRow {
  id: number;
  kind: string;
  owner: string;
  repo: string;
  issueNumber: number | null;
  prNumber: number;
  state: string;
  error: string | null;
  createdAt: number;
}

export interface QueuedLimitWaitTarget {
  owner: string;
  repo: string;
  number: number;
}

export const LIMIT_WAIT_NOTICES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS jumi_limit_wait_notices (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  comment_id BIGINT,
  body TEXT,
  wait_key TEXT,
  wait_row_id BIGINT,
  updated_at_ms BIGINT NOT NULL,
  claim_token TEXT,
  claim_expires_at_ms BIGINT,
  retry_after_ms BIGINT,
  needs_check BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (owner, repo, number)
);
ALTER TABLE jumi_limit_wait_notices ADD COLUMN IF NOT EXISTS claim_token TEXT;
ALTER TABLE jumi_limit_wait_notices ADD COLUMN IF NOT EXISTS claim_expires_at_ms BIGINT;
ALTER TABLE jumi_limit_wait_notices ADD COLUMN IF NOT EXISTS retry_after_ms BIGINT;
ALTER TABLE jumi_limit_wait_notices ADD COLUMN IF NOT EXISTS needs_check BOOLEAN NOT NULL DEFAULT FALSE;
`;

const NOTICE_COLUMNS =
  "owner, repo, number, comment_id, body, wait_key, wait_row_id, updated_at_ms, claim_token, claim_expires_at_ms, retry_after_ms, needs_check";

function noticeKey(owner: string, repo: string, number: number): string {
  return `${owner}\0${repo}\0${number}`;
}

function asRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

function cloneNotice(record: LimitWaitNoticeRecord): LimitWaitNoticeRecord {
  return { ...record };
}

export class MemoryLimitWaitNoticeStore implements LimitWaitNoticeStore {
  readonly records = new Map<string, LimitWaitNoticeRecord>();

  get(owner: string, repo: string, number: number): Promise<LimitWaitNoticeRecord | undefined> {
    const found = this.records.get(noticeKey(owner, repo, number));
    return Promise.resolve(found ? cloneNotice(found) : undefined);
  }

  put(record: LimitWaitNoticeRecord): Promise<void> {
    const key = noticeKey(record.owner, record.repo, record.number);
    const existing = this.records.get(key);
    const next = cloneNotice(record);
    next.claimToken = existing?.claimToken ?? null;
    next.claimExpiresAt = existing?.claimExpiresAt ?? null;
    next.retryAfter = existing?.retryAfter ?? null;
    this.records.set(key, next);
    return Promise.resolve();
  }

  delete(owner: string, repo: string, number: number): Promise<void> {
    this.records.delete(noticeKey(owner, repo, number));
    return Promise.resolve();
  }

  claim(
    owner: string,
    repo: string,
    number: number,
    input: LimitWaitNoticeClaimInput
  ): Promise<LimitWaitNoticeRecord | undefined> {
    const key = noticeKey(owner, repo, number);
    const existing = this.records.get(key);
    if (!existing && !input.initial) return Promise.resolve(undefined);
    const current: LimitWaitNoticeRecord = existing
      ? cloneNotice(existing)
      : {
          owner,
          repo,
          number,
          commentId: input.initial?.commentId ?? null,
          body: input.initial?.body ?? null,
          waitKey: input.initial?.waitKey ?? null,
          waitRowId: input.initial?.waitRowId ?? null,
          updatedAt: input.initial?.updatedAt ?? input.nowMs,
          claimToken: null,
          claimExpiresAt: null,
          retryAfter: null,
          needsCheck: false,
        };
    if (current.claimToken != null && current.claimExpiresAt != null && current.claimExpiresAt > input.nowMs) {
      return Promise.resolve(undefined);
    }
    if (current.retryAfter != null && current.retryAfter > input.nowMs) return Promise.resolve(undefined);
    const claimed: LimitWaitNoticeRecord = {
      ...current,
      claimToken: input.token,
      claimExpiresAt: input.expiresAtMs,
      retryAfter: null,
    };
    this.records.set(key, cloneNotice(claimed));
    return Promise.resolve(cloneNotice(claimed));
  }

  confirm(owner: string, repo: string, number: number, token: string, fields: LimitWaitNoticeFields): Promise<boolean> {
    const key = noticeKey(owner, repo, number);
    const existing = this.records.get(key);
    if (!existing || existing.claimToken !== token) return Promise.resolve(false);
    this.records.set(key, {
      ...existing,
      ...fields,
      needsCheck: false,
    });
    return Promise.resolve(true);
  }

  deleteClaimed(owner: string, repo: string, number: number, token: string): Promise<boolean> {
    const key = noticeKey(owner, repo, number);
    const existing = this.records.get(key);
    if (!existing || existing.claimToken !== token) return Promise.resolve(false);
    this.records.delete(key);
    return Promise.resolve(true);
  }

  markNeedsCheck(owner: string, repo: string, number: number, commentId: number | null, nowMs: number): Promise<void> {
    const key = noticeKey(owner, repo, number);
    const existing = this.records.get(key);
    if (existing) {
      this.records.set(key, { ...existing, needsCheck: true });
      return Promise.resolve();
    }
    this.records.set(key, {
      owner,
      repo,
      number,
      commentId,
      body: null,
      waitKey: null,
      waitRowId: null,
      updatedAt: nowMs,
      claimToken: null,
      claimExpiresAt: null,
      retryAfter: null,
      needsCheck: true,
    });
    return Promise.resolve();
  }

  release(owner: string, repo: string, number: number, token: string, retryAfterMs: number | null): Promise<void> {
    const key = noticeKey(owner, repo, number);
    const existing = this.records.get(key);
    if (!existing || existing.claimToken !== token) return Promise.resolve();
    this.records.set(key, {
      ...existing,
      claimToken: null,
      claimExpiresAt: null,
      retryAfter: retryAfterMs,
    });
    return Promise.resolve();
  }

  list(owner?: string, repo?: string): Promise<LimitWaitNoticeRecord[]> {
    const out = [...this.records.values()]
      .filter(
        (record) =>
          (owner === undefined || record.owner.toLowerCase() === owner.toLowerCase()) &&
          (repo === undefined || record.repo.toLowerCase() === repo.toLowerCase())
      )
      .sort((a, b) => a.owner.localeCompare(b.owner) || a.repo.localeCompare(b.repo) || a.number - b.number)
      .map(cloneNotice);
    return Promise.resolve(out);
  }
}

export class PgLimitWaitNoticeStore implements LimitWaitNoticeStore {
  constructor(private readonly sql: SqlClient) {}

  async get(owner: string, repo: string, number: number): Promise<LimitWaitNoticeRecord | undefined> {
    const rows = await this.sql.unsafe(
      `SELECT ${NOTICE_COLUMNS}
       FROM jumi_limit_wait_notices
       WHERE owner = $1 AND repo = $2 AND number = $3`,
      [owner, repo, number]
    );
    const row = asRows<Record<string, unknown>>(rows)[0];
    return row ? mapNotice(row) : undefined;
  }

  async put(record: LimitWaitNoticeRecord): Promise<void> {
    // Claim columns belong to claim()/release() and stay untouched on update.
    await this.sql.unsafe(
      `INSERT INTO jumi_limit_wait_notices
         (owner, repo, number, comment_id, body, wait_key, wait_row_id, updated_at_ms, needs_check)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (owner, repo, number) DO UPDATE SET
         comment_id = EXCLUDED.comment_id,
         body = EXCLUDED.body,
         wait_key = EXCLUDED.wait_key,
         wait_row_id = EXCLUDED.wait_row_id,
         updated_at_ms = EXCLUDED.updated_at_ms,
         needs_check = EXCLUDED.needs_check`,
      [
        record.owner,
        record.repo,
        record.number,
        record.commentId,
        record.body,
        record.waitKey,
        record.waitRowId,
        record.updatedAt,
        record.needsCheck,
      ]
    );
  }

  async delete(owner: string, repo: string, number: number): Promise<void> {
    await this.sql.unsafe(`DELETE FROM jumi_limit_wait_notices WHERE owner = $1 AND repo = $2 AND number = $3`, [
      owner,
      repo,
      number,
    ]);
  }

  async list(owner?: string, repo?: string): Promise<LimitWaitNoticeRecord[]> {
    const rows =
      owner !== undefined && repo !== undefined
        ? await this.sql.unsafe(
            `SELECT ${NOTICE_COLUMNS}
             FROM jumi_limit_wait_notices
             WHERE lower(owner) = lower($1) AND lower(repo) = lower($2)
             ORDER BY owner, repo, number`,
            [owner, repo]
          )
        : await this.sql.unsafe(
            `SELECT ${NOTICE_COLUMNS}
             FROM jumi_limit_wait_notices
             ORDER BY owner, repo, number`
          );
    return asRows<Record<string, unknown>>(rows).map((row) => mapNotice(row));
  }

  async claim(
    owner: string,
    repo: string,
    number: number,
    input: LimitWaitNoticeClaimInput
  ): Promise<LimitWaitNoticeRecord | undefined> {
    const rows = input.initial
      ? await this.sql.unsafe(
          `INSERT INTO jumi_limit_wait_notices
             (owner, repo, number, comment_id, body, wait_key, wait_row_id, updated_at_ms,
              claim_token, claim_expires_at_ms, retry_after_ms)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL)
           ON CONFLICT (owner, repo, number) DO UPDATE SET
             claim_token = EXCLUDED.claim_token,
             claim_expires_at_ms = EXCLUDED.claim_expires_at_ms,
             retry_after_ms = NULL
           WHERE (jumi_limit_wait_notices.claim_token IS NULL
                  OR jumi_limit_wait_notices.claim_expires_at_ms IS NULL
                  OR jumi_limit_wait_notices.claim_expires_at_ms <= $11)
             AND (jumi_limit_wait_notices.retry_after_ms IS NULL
                  OR jumi_limit_wait_notices.retry_after_ms <= $11)
           RETURNING ${NOTICE_COLUMNS}`,
          [
            owner,
            repo,
            number,
            input.initial.commentId,
            input.initial.body,
            input.initial.waitKey,
            input.initial.waitRowId,
            input.initial.updatedAt,
            input.token,
            input.expiresAtMs,
            input.nowMs,
          ]
        )
      : await this.sql.unsafe(
          `UPDATE jumi_limit_wait_notices
           SET claim_token = $4, claim_expires_at_ms = $5, retry_after_ms = NULL
           WHERE owner = $1 AND repo = $2 AND number = $3
             AND (claim_token IS NULL OR claim_expires_at_ms IS NULL OR claim_expires_at_ms <= $6)
             AND (retry_after_ms IS NULL OR retry_after_ms <= $6)
           RETURNING ${NOTICE_COLUMNS}`,
          [owner, repo, number, input.token, input.expiresAtMs, input.nowMs]
        );
    const row = asRows<Record<string, unknown>>(rows)[0];
    return row ? mapNotice(row) : undefined;
  }

  async confirm(
    owner: string,
    repo: string,
    number: number,
    token: string,
    fields: LimitWaitNoticeFields
  ): Promise<boolean> {
    const rows = await this.sql.unsafe(
      `UPDATE jumi_limit_wait_notices
       SET comment_id = $5, body = $6, wait_key = $7, wait_row_id = $8, updated_at_ms = $9,
           needs_check = FALSE
       WHERE owner = $1 AND repo = $2 AND number = $3 AND claim_token = $4
       RETURNING owner`,
      [owner, repo, number, token, fields.commentId, fields.body, fields.waitKey, fields.waitRowId, fields.updatedAt]
    );
    return asRows(rows).length > 0;
  }

  async deleteClaimed(owner: string, repo: string, number: number, token: string): Promise<boolean> {
    const rows = await this.sql.unsafe(
      `DELETE FROM jumi_limit_wait_notices
       WHERE owner = $1 AND repo = $2 AND number = $3 AND claim_token = $4
       RETURNING owner`,
      [owner, repo, number, token]
    );
    return asRows(rows).length > 0;
  }

  async markNeedsCheck(
    owner: string,
    repo: string,
    number: number,
    commentId: number | null,
    nowMs: number
  ): Promise<void> {
    await this.sql.unsafe(
      `INSERT INTO jumi_limit_wait_notices
         (owner, repo, number, comment_id, body, wait_key, wait_row_id, updated_at_ms, needs_check)
       VALUES ($1, $2, $3, $4, NULL, NULL, NULL, $5, TRUE)
       ON CONFLICT (owner, repo, number) DO UPDATE SET needs_check = TRUE`,
      [owner, repo, number, commentId, nowMs]
    );
  }

  async release(
    owner: string,
    repo: string,
    number: number,
    token: string,
    retryAfterMs: number | null
  ): Promise<void> {
    await this.sql.unsafe(
      `UPDATE jumi_limit_wait_notices
       SET claim_token = NULL, claim_expires_at_ms = NULL, retry_after_ms = $5
       WHERE owner = $1 AND repo = $2 AND number = $3 AND claim_token = $4`,
      [owner, repo, number, token, retryAfterMs]
    );
  }
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function mapNotice(row: Record<string, unknown>): LimitWaitNoticeRecord {
  const updated = Number(row.updated_at_ms);
  return {
    owner: String(row.owner ?? ""),
    repo: String(row.repo ?? ""),
    number: Number(row.number ?? 0),
    commentId: numberOrNull(row.comment_id),
    body: stringOrNull(row.body),
    waitKey: stringOrNull(row.wait_key),
    waitRowId: numberOrNull(row.wait_row_id),
    updatedAt: Number.isFinite(updated) ? updated : 0,
    claimToken: stringOrNull(row.claim_token),
    claimExpiresAt: numberOrNull(row.claim_expires_at_ms),
    retryAfter: numberOrNull(row.retry_after_ms),
    needsCheck: boolOf(row.needs_check),
  };
}

function boolOf(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "t" || value === "true";
}

export function limitWaitNoticesOf(store: unknown): LimitWaitNoticeStore | undefined {
  const candidate = (store as { limitWaitNotices?: unknown } | null | undefined)?.limitWaitNotices;
  if (!candidate || typeof candidate !== "object") return undefined;
  const methods = candidate as Partial<LimitWaitNoticeStore>;
  if (
    typeof methods.get !== "function" ||
    typeof methods.put !== "function" ||
    typeof methods.delete !== "function" ||
    typeof methods.list !== "function" ||
    typeof methods.claim !== "function" ||
    typeof methods.confirm !== "function" ||
    typeof methods.deleteClaimed !== "function" ||
    typeof methods.markNeedsCheck !== "function" ||
    typeof methods.release !== "function"
  ) {
    return undefined;
  }
  return methods as LimitWaitNoticeStore;
}

function waitRowMatchesNumber(row: QueuedLimitWaitRow, number: number): boolean {
  if (row.kind === "implement") return row.issueNumber === number;
  if (row.kind === "follow-up" || row.kind === "conflict") return row.prNumber === number;
  return false;
}

function compareNewestFirst(a: QueuedLimitWaitRow, b: QueuedLimitWaitRow): number {
  return b.createdAt - a.createdAt || b.id - a.id;
}

export function memoryListQueuedLimitWaitRows(
  rows: readonly QueuedLimitWaitRow[],
  owner: string,
  repo: string,
  number: number
): QueuedLimitWaitRow[] {
  return rows
    .filter(
      (row) =>
        row.owner === owner &&
        row.repo === repo &&
        row.state === "queued" &&
        typeof row.error === "string" &&
        row.error.startsWith("limit-wait:") &&
        waitRowMatchesNumber(row, number)
    )
    .map((row) => ({ ...row }))
    .sort(compareNewestFirst);
}

function queuedLimitWaitTargetOf(row: QueuedLimitWaitRow): QueuedLimitWaitTarget | undefined {
  if (row.kind !== "implement" && row.kind !== "follow-up" && row.kind !== "conflict") return undefined;
  const number = row.kind === "implement" ? row.issueNumber : row.prNumber;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return undefined;
  if (!row.owner || !row.repo) return undefined;
  return { owner: row.owner, repo: row.repo, number };
}

function compareTargets(a: QueuedLimitWaitTarget, b: QueuedLimitWaitTarget): number {
  return a.owner.localeCompare(b.owner) || a.repo.localeCompare(b.repo) || a.number - b.number;
}

export function memoryListQueuedLimitWaitTargets(rows: readonly QueuedLimitWaitRow[]): QueuedLimitWaitTarget[] {
  const targets = new Map<string, QueuedLimitWaitTarget>();
  for (const row of rows) {
    if (row.state !== "queued") continue;
    if (typeof row.error !== "string" || !row.error.startsWith("limit-wait:")) continue;
    const target = queuedLimitWaitTargetOf(row);
    if (!target) continue;
    targets.set(`${target.owner.toLowerCase()}\0${target.repo.toLowerCase()}\0${target.number}`, target);
  }
  return [...targets.values()].sort(compareTargets);
}

function mapQueuedRow(row: Record<string, unknown>): QueuedLimitWaitRow {
  const created = row.created_at;
  const createdAt =
    created instanceof Date
      ? created.getTime()
      : typeof created === "number"
        ? created
        : typeof created === "string"
          ? Date.parse(created)
          : 0;
  return {
    id: Number(row.id),
    kind: String(row.kind ?? ""),
    owner: String(row.owner ?? ""),
    repo: String(row.repo ?? ""),
    issueNumber: numberOrNull(row.issue_number),
    prNumber: Number(row.pr_number ?? 0),
    state: String(row.state ?? ""),
    error: stringOrNull(row.error),
    createdAt: Number.isFinite(createdAt) ? createdAt : 0,
  };
}

export async function pgListQueuedLimitWaitRows(
  sql: SqlClient,
  owner: string,
  repo: string,
  number: number
): Promise<QueuedLimitWaitRow[]> {
  const rows = await sql.unsafe(
    `SELECT id, kind, owner, repo, issue_number, pr_number, state, error, created_at
     FROM review_jobs
     WHERE owner = $1 AND repo = $2 AND state = 'queued'
       AND error LIKE 'limit-wait:%'
       AND ((kind = 'implement' AND issue_number = $3)
         OR (kind IN ('follow-up', 'conflict') AND pr_number = $3))
     ORDER BY created_at DESC, id DESC`,
    [owner, repo, number]
  );
  return asRows<Record<string, unknown>>(rows).map((raw) => mapQueuedRow(raw));
}

export async function pgListQueuedLimitWaitTargets(sql: SqlClient): Promise<QueuedLimitWaitTarget[]> {
  const rows = await sql.unsafe(
    `SELECT DISTINCT owner, repo,
       CASE WHEN kind = 'implement' THEN issue_number ELSE pr_number END AS number
     FROM review_jobs
     WHERE state = 'queued'
       AND error LIKE 'limit-wait:%'
       AND ((kind = 'implement' AND issue_number IS NOT NULL AND issue_number > 0)
         OR (kind IN ('follow-up', 'conflict') AND pr_number IS NOT NULL AND pr_number > 0))
     ORDER BY owner, repo, number`
  );
  return asRows<Record<string, unknown>>(rows)
    .map((row) => ({
      owner: String(row.owner ?? ""),
      repo: String(row.repo ?? ""),
      number: Number(row.number),
    }))
    .filter(
      (target) => target.owner !== "" && target.repo !== "" && Number.isSafeInteger(target.number) && target.number > 0
    );
}
