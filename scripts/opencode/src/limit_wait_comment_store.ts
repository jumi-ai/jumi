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
}

export interface LimitWaitNoticeStore {
  get(owner: string, repo: string, number: number): Promise<LimitWaitNoticeRecord | undefined>;
  put(record: LimitWaitNoticeRecord): Promise<void>;
  delete(owner: string, repo: string, number: number): Promise<void>;
  list(owner?: string, repo?: string): Promise<LimitWaitNoticeRecord[]>;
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
  PRIMARY KEY (owner, repo, number)
);
`;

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
    this.records.set(noticeKey(record.owner, record.repo, record.number), cloneNotice(record));
    return Promise.resolve();
  }

  delete(owner: string, repo: string, number: number): Promise<void> {
    this.records.delete(noticeKey(owner, repo, number));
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
      `SELECT owner, repo, number, comment_id, body, wait_key, wait_row_id, updated_at_ms
       FROM jumi_limit_wait_notices
       WHERE owner = $1 AND repo = $2 AND number = $3`,
      [owner, repo, number]
    );
    const row = asRows<Record<string, unknown>>(rows)[0];
    return row ? mapNotice(row) : undefined;
  }

  async put(record: LimitWaitNoticeRecord): Promise<void> {
    await this.sql.unsafe(
      `INSERT INTO jumi_limit_wait_notices
         (owner, repo, number, comment_id, body, wait_key, wait_row_id, updated_at_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (owner, repo, number) DO UPDATE SET
         comment_id = EXCLUDED.comment_id,
         body = EXCLUDED.body,
         wait_key = EXCLUDED.wait_key,
         wait_row_id = EXCLUDED.wait_row_id,
         updated_at_ms = EXCLUDED.updated_at_ms`,
      [
        record.owner,
        record.repo,
        record.number,
        record.commentId,
        record.body,
        record.waitKey,
        record.waitRowId,
        record.updatedAt,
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
            `SELECT owner, repo, number, comment_id, body, wait_key, wait_row_id, updated_at_ms
             FROM jumi_limit_wait_notices
             WHERE lower(owner) = lower($1) AND lower(repo) = lower($2)
             ORDER BY owner, repo, number`,
            [owner, repo]
          )
        : await this.sql.unsafe(
            `SELECT owner, repo, number, comment_id, body, wait_key, wait_row_id, updated_at_ms
             FROM jumi_limit_wait_notices
             ORDER BY owner, repo, number`
          );
    return asRows<Record<string, unknown>>(rows).map((row) => mapNotice(row));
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
  };
}

export function limitWaitNoticesOf(store: unknown): LimitWaitNoticeStore | undefined {
  const candidate = (store as { limitWaitNotices?: unknown } | null | undefined)?.limitWaitNotices;
  if (!candidate || typeof candidate !== "object") return undefined;
  const methods = candidate as Partial<LimitWaitNoticeStore>;
  if (
    typeof methods.get !== "function" ||
    typeof methods.put !== "function" ||
    typeof methods.delete !== "function" ||
    typeof methods.list !== "function"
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

export function memoryListAllQueuedLimitWaitRows(rows: readonly QueuedLimitWaitRow[]): QueuedLimitWaitRow[] {
  return rows
    .filter(
      (row) =>
        (row.kind === "implement" || row.kind === "follow-up" || row.kind === "conflict") &&
        row.state === "queued" &&
        typeof row.error === "string" &&
        row.error.startsWith("limit-wait:")
    )
    .map((row) => ({ ...row }))
    .sort(compareNewestFirst);
}

export async function pgListAllQueuedLimitWaitRows(sql: SqlClient): Promise<QueuedLimitWaitRow[]> {
  const rows = await sql.unsafe(
    `SELECT id, kind, owner, repo, issue_number, pr_number, state, error, created_at
     FROM review_jobs
     WHERE state = 'queued'
       AND kind IN ('implement', 'follow-up', 'conflict')
       AND error LIKE 'limit-wait:%'
     ORDER BY created_at DESC, id DESC
     LIMIT 1000`
  );
  return asRows<Record<string, unknown>>(rows).map((raw) => mapQueuedRow(raw));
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
