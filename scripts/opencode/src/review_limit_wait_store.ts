/**
 * Durable notice records for the review limit-wait status (jumi#1606).
 *
 * One record per reviewed head (owner, repo, pull, head SHA) that Jumi has
 * claimed a pending `jumi/opencode-review` limit-wait status for. The record
 * names the review row that owns the pending status and the last description
 * Jumi confirmed on the forge, so a later pass can finish that exact pending
 * status as skipped after a cancellation, a newer commit, a closure or
 * `mode: off` — including after a forge outage — without rerunning the job,
 * and can leave a pending status it cannot attribute to its row alone. The
 * shape mirrors the worker wait-comment ledger (`limit_wait_comment_store.ts`)
 * with claims and a five-minute failure retry floor kept here so a tick never
 * re-reads the forge for a settled record.
 */

import type { SqlClient } from "./sql_client.ts";

export interface ReviewLimitWaitRecord {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  /** Review row that owns the pending status; null until a row claims it. */
  rowId: number | null;
  /**
   * Settled description for this head, or null: normally the last one
   * Jumi confirmed on the forge, but over a precedence verdict/hold it
   * is the desired limit/running text settled without posting, keeping
   * the row's resume identity (see `review_limit_wait.ts`).
   */
  description: string | null;
  /** When set, the pending status must finish as skipped with this reason. */
  endReason: string | null;
  updatedAtMs: number;
  claimToken: string | null;
  claimExpiresAtMs: number | null;
  retryAfterMs: number | null;
}

export interface ReviewLimitWaitRecordKey {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
}

export interface ReviewLimitWaitConfirmFields {
  rowId: number | null;
  description: string | null;
  endReason: string | null;
  updatedAtMs: number;
}

export interface ReviewLimitWaitClaimInput {
  token: string;
  nowMs: number;
  expiresAtMs: number;
  /** Pending record fields used only when no record exists yet. */
  initial?: ReviewLimitWaitConfirmFields;
  /**
   * Skip the failure retry floor (an active claim still fences). A model
   * admission is a one-shot event: the resumed pass must be able to
   * confirm "running" in the record even though an earlier failed
   * park/read set a five-minute floor, or an executor's independent
   * running post would leave the forge ahead of the record.
   */
  bypassRetryFloor?: boolean;
}

export interface ReviewLimitWaitNoticeStore {
  get(key: ReviewLimitWaitRecordKey): Promise<ReviewLimitWaitRecord | undefined>;
  delete(key: ReviewLimitWaitRecordKey): Promise<void>;
  list(limit?: number): Promise<ReviewLimitWaitRecord[]>;
  /** Records for one pull only, oldest first; never bounded by other pulls' rows. */
  listForPull(owner: string, repo: string, prNumber: number): Promise<ReviewLimitWaitRecord[]>;
  /** Records for one repository only, oldest first; never bounded by other repositories' rows. */
  listForRepo(owner: string, repo: string): Promise<ReviewLimitWaitRecord[]>;
  /** Atomically claim a record when unclaimed and past its retry floor. */
  claim(key: ReviewLimitWaitRecordKey, input: ReviewLimitWaitClaimInput): Promise<ReviewLimitWaitRecord | undefined>;
  /** Fenced confirmed-state write: succeeds only while the token holds the claim. */
  confirm(key: ReviewLimitWaitRecordKey, token: string, fields: ReviewLimitWaitConfirmFields): Promise<boolean>;
  /** Fenced delete: removes the record only while the token holds the claim. */
  deleteClaimed(key: ReviewLimitWaitRecordKey, token: string): Promise<boolean>;
  /** Release a held claim (fenced by token) and set the next retry floor (or null on success). */
  release(key: ReviewLimitWaitRecordKey, token: string, retryAfterMs: number | null): Promise<void>;
}

export const REVIEW_LIMIT_WAIT_NOTICES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS jumi_review_limit_wait_notices (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  row_id BIGINT,
  description TEXT,
  end_reason TEXT,
  updated_at_ms BIGINT NOT NULL,
  claim_token TEXT,
  claim_expires_at_ms BIGINT,
  retry_after_ms BIGINT,
  PRIMARY KEY (owner, repo, pr_number, head_sha)
);
`;

const RECORD_COLUMNS =
  "owner, repo, pr_number, head_sha, row_id, description, end_reason, updated_at_ms, claim_token, claim_expires_at_ms, retry_after_ms";

function recordKey(key: ReviewLimitWaitRecordKey): string {
  return `${key.owner}\0${key.repo}\0${key.prNumber}\0${key.headSha}`;
}

function cloneRecord(record: ReviewLimitWaitRecord): ReviewLimitWaitRecord {
  return { ...record };
}

/** Oldest-first order shared by both stores (matches the Postgres ORDER BY). */
function compareRecords(a: ReviewLimitWaitRecord, b: ReviewLimitWaitRecord): number {
  return (
    a.updatedAtMs - b.updatedAtMs ||
    a.owner.localeCompare(b.owner) ||
    a.repo.localeCompare(b.repo) ||
    a.prNumber - b.prNumber ||
    a.headSha.localeCompare(b.headSha)
  );
}

export class MemoryReviewLimitWaitNoticeStore implements ReviewLimitWaitNoticeStore {
  readonly records = new Map<string, ReviewLimitWaitRecord>();

  get(key: ReviewLimitWaitRecordKey): Promise<ReviewLimitWaitRecord | undefined> {
    const found = this.records.get(recordKey(key));
    return Promise.resolve(found ? cloneRecord(found) : undefined);
  }

  delete(key: ReviewLimitWaitRecordKey): Promise<void> {
    this.records.delete(recordKey(key));
    return Promise.resolve();
  }

  list(limit?: number): Promise<ReviewLimitWaitRecord[]> {
    const cap = limit === undefined ? undefined : Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : 200;
    const sorted = [...this.records.values()].sort(compareRecords);
    return Promise.resolve(sorted.slice(0, cap).map(cloneRecord));
  }

  listForPull(owner: string, repo: string, prNumber: number): Promise<ReviewLimitWaitRecord[]> {
    const wantedOwner = owner.toLowerCase();
    const wantedRepo = repo.toLowerCase();
    const sorted = [...this.records.values()]
      .filter(
        (record) =>
          record.owner.toLowerCase() === wantedOwner &&
          record.repo.toLowerCase() === wantedRepo &&
          record.prNumber === prNumber
      )
      .sort(compareRecords);
    return Promise.resolve(sorted.map(cloneRecord));
  }

  listForRepo(owner: string, repo: string): Promise<ReviewLimitWaitRecord[]> {
    const wantedOwner = owner.toLowerCase();
    const wantedRepo = repo.toLowerCase();
    const sorted = [...this.records.values()]
      .filter((record) => record.owner.toLowerCase() === wantedOwner && record.repo.toLowerCase() === wantedRepo)
      .sort(compareRecords);
    return Promise.resolve(sorted.map(cloneRecord));
  }

  claim(key: ReviewLimitWaitRecordKey, input: ReviewLimitWaitClaimInput): Promise<ReviewLimitWaitRecord | undefined> {
    const mapKey = recordKey(key);
    const existing = this.records.get(mapKey);
    if (!existing && !input.initial) return Promise.resolve(undefined);
    const current: ReviewLimitWaitRecord = existing
      ? cloneRecord(existing)
      : {
          owner: key.owner,
          repo: key.repo,
          prNumber: key.prNumber,
          headSha: key.headSha,
          rowId: input.initial?.rowId ?? null,
          description: input.initial?.description ?? null,
          endReason: input.initial?.endReason ?? null,
          updatedAtMs: input.initial?.updatedAtMs ?? input.nowMs,
          claimToken: null,
          claimExpiresAtMs: null,
          retryAfterMs: null,
        };
    if (current.claimToken != null && current.claimExpiresAtMs != null && current.claimExpiresAtMs > input.nowMs) {
      return Promise.resolve(undefined);
    }
    if (input.bypassRetryFloor !== true && current.retryAfterMs != null && current.retryAfterMs > input.nowMs)
      return Promise.resolve(undefined);
    const claimed: ReviewLimitWaitRecord = {
      ...current,
      claimToken: input.token,
      claimExpiresAtMs: input.expiresAtMs,
      retryAfterMs: null,
    };
    this.records.set(mapKey, cloneRecord(claimed));
    return Promise.resolve(cloneRecord(claimed));
  }

  confirm(key: ReviewLimitWaitRecordKey, token: string, fields: ReviewLimitWaitConfirmFields): Promise<boolean> {
    const mapKey = recordKey(key);
    const existing = this.records.get(mapKey);
    if (!existing || existing.claimToken !== token) return Promise.resolve(false);
    this.records.set(mapKey, { ...existing, ...fields });
    return Promise.resolve(true);
  }

  deleteClaimed(key: ReviewLimitWaitRecordKey, token: string): Promise<boolean> {
    const mapKey = recordKey(key);
    const existing = this.records.get(mapKey);
    if (!existing || existing.claimToken !== token) return Promise.resolve(false);
    this.records.delete(mapKey);
    return Promise.resolve(true);
  }

  release(key: ReviewLimitWaitRecordKey, token: string, retryAfterMs: number | null): Promise<void> {
    const mapKey = recordKey(key);
    const existing = this.records.get(mapKey);
    if (!existing || existing.claimToken !== token) return Promise.resolve();
    this.records.set(mapKey, { ...existing, claimToken: null, claimExpiresAtMs: null, retryAfterMs });
    return Promise.resolve();
  }
}

function asRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function mapRecord(row: Record<string, unknown>): ReviewLimitWaitRecord {
  const updated = Number(row.updated_at_ms);
  return {
    owner: String(row.owner ?? ""),
    repo: String(row.repo ?? ""),
    prNumber: Number(row.pr_number ?? 0),
    headSha: String(row.head_sha ?? ""),
    rowId: numberOrNull(row.row_id),
    description: stringOrNull(row.description),
    endReason: stringOrNull(row.end_reason),
    updatedAtMs: Number.isFinite(updated) ? updated : 0,
    claimToken: stringOrNull(row.claim_token),
    claimExpiresAtMs: numberOrNull(row.claim_expires_at_ms),
    retryAfterMs: numberOrNull(row.retry_after_ms),
  };
}

export class PgReviewLimitWaitNoticeStore implements ReviewLimitWaitNoticeStore {
  constructor(private readonly sql: SqlClient) {}

  async get(key: ReviewLimitWaitRecordKey): Promise<ReviewLimitWaitRecord | undefined> {
    const rows = await this.sql.unsafe(
      `SELECT ${RECORD_COLUMNS}
       FROM jumi_review_limit_wait_notices
       WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND head_sha = $4`,
      [key.owner, key.repo, key.prNumber, key.headSha]
    );
    const row = asRows<Record<string, unknown>>(rows)[0];
    return row ? mapRecord(row) : undefined;
  }

  async delete(key: ReviewLimitWaitRecordKey): Promise<void> {
    await this.sql.unsafe(
      `DELETE FROM jumi_review_limit_wait_notices WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND head_sha = $4`,
      [key.owner, key.repo, key.prNumber, key.headSha]
    );
  }

  async list(limit?: number): Promise<ReviewLimitWaitRecord[]> {
    const cap = limit === undefined ? undefined : Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : 200;
    const rows =
      cap === undefined
        ? await this.sql.unsafe(
            `SELECT ${RECORD_COLUMNS}
             FROM jumi_review_limit_wait_notices
             ORDER BY updated_at_ms, owner, repo, pr_number, head_sha`
          )
        : await this.sql.unsafe(
            `SELECT ${RECORD_COLUMNS}
             FROM jumi_review_limit_wait_notices
             ORDER BY updated_at_ms, owner, repo, pr_number, head_sha
             LIMIT $1`,
            [cap]
          );
    return asRows<Record<string, unknown>>(rows).map(mapRecord);
  }

  async listForPull(owner: string, repo: string, prNumber: number): Promise<ReviewLimitWaitRecord[]> {
    const rows = await this.sql.unsafe(
      `SELECT ${RECORD_COLUMNS}
       FROM jumi_review_limit_wait_notices
       WHERE lower(owner) = lower($1) AND lower(repo) = lower($2) AND pr_number = $3
       ORDER BY updated_at_ms, owner, repo, pr_number, head_sha`,
      [owner, repo, prNumber]
    );
    return asRows<Record<string, unknown>>(rows).map(mapRecord);
  }

  async listForRepo(owner: string, repo: string): Promise<ReviewLimitWaitRecord[]> {
    const rows = await this.sql.unsafe(
      `SELECT ${RECORD_COLUMNS}
       FROM jumi_review_limit_wait_notices
       WHERE lower(owner) = lower($1) AND lower(repo) = lower($2)
       ORDER BY updated_at_ms, owner, repo, pr_number, head_sha`,
      [owner, repo]
    );
    return asRows<Record<string, unknown>>(rows).map(mapRecord);
  }

  async claim(
    key: ReviewLimitWaitRecordKey,
    input: ReviewLimitWaitClaimInput
  ): Promise<ReviewLimitWaitRecord | undefined> {
    const rows = input.initial
      ? await this.sql.unsafe(
          `INSERT INTO jumi_review_limit_wait_notices
             (owner, repo, pr_number, head_sha, row_id, description, end_reason, updated_at_ms,
              claim_token, claim_expires_at_ms, retry_after_ms)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL)
           ON CONFLICT (owner, repo, pr_number, head_sha) DO UPDATE SET
             claim_token = $9, claim_expires_at_ms = $10, retry_after_ms = NULL
           WHERE (jumi_review_limit_wait_notices.claim_token IS NULL
                  OR jumi_review_limit_wait_notices.claim_expires_at_ms IS NULL
                  OR jumi_review_limit_wait_notices.claim_expires_at_ms <= $11)
             AND ($12::boolean OR jumi_review_limit_wait_notices.retry_after_ms IS NULL
                  OR jumi_review_limit_wait_notices.retry_after_ms <= $11)
           RETURNING ${RECORD_COLUMNS}`,
          [
            key.owner,
            key.repo,
            key.prNumber,
            key.headSha,
            input.initial.rowId,
            input.initial.description,
            input.initial.endReason,
            input.initial.updatedAtMs,
            input.token,
            input.expiresAtMs,
            input.nowMs,
            input.bypassRetryFloor === true,
          ]
        )
      : await this.sql.unsafe(
          `UPDATE jumi_review_limit_wait_notices
           SET claim_token = $5, claim_expires_at_ms = $6, retry_after_ms = NULL
           WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND head_sha = $4
             AND (claim_token IS NULL OR claim_expires_at_ms IS NULL OR claim_expires_at_ms <= $7)
             AND ($8::boolean OR retry_after_ms IS NULL OR retry_after_ms <= $7)
           RETURNING ${RECORD_COLUMNS}`,
          [
            key.owner,
            key.repo,
            key.prNumber,
            key.headSha,
            input.token,
            input.expiresAtMs,
            input.nowMs,
            input.bypassRetryFloor === true,
          ]
        );
    const row = asRows<Record<string, unknown>>(rows)[0];
    return row ? mapRecord(row) : undefined;
  }

  async confirm(key: ReviewLimitWaitRecordKey, token: string, fields: ReviewLimitWaitConfirmFields): Promise<boolean> {
    const rows = await this.sql.unsafe(
      `UPDATE jumi_review_limit_wait_notices
       SET row_id = $6, description = $7, end_reason = $8, updated_at_ms = $9
       WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND head_sha = $4 AND claim_token = $5
       RETURNING owner`,
      [
        key.owner,
        key.repo,
        key.prNumber,
        key.headSha,
        token,
        fields.rowId,
        fields.description,
        fields.endReason,
        fields.updatedAtMs,
      ]
    );
    return asRows(rows).length > 0;
  }

  async deleteClaimed(key: ReviewLimitWaitRecordKey, token: string): Promise<boolean> {
    const rows = await this.sql.unsafe(
      `DELETE FROM jumi_review_limit_wait_notices
       WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND head_sha = $4 AND claim_token = $5
       RETURNING owner`,
      [key.owner, key.repo, key.prNumber, key.headSha, token]
    );
    return asRows(rows).length > 0;
  }

  async release(key: ReviewLimitWaitRecordKey, token: string, retryAfterMs: number | null): Promise<void> {
    await this.sql.unsafe(
      `UPDATE jumi_review_limit_wait_notices
       SET claim_token = NULL, claim_expires_at_ms = NULL, retry_after_ms = $6
       WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND head_sha = $4 AND claim_token = $5`,
      [key.owner, key.repo, key.prNumber, key.headSha, token, retryAfterMs]
    );
  }
}

/** The review limit-wait notice store on a job store, when it carries the full surface. */
export function reviewLimitWaitNoticesOf(store: unknown): ReviewLimitWaitNoticeStore | undefined {
  const candidate = (store as { reviewLimitWaitNotices?: unknown } | null | undefined)?.reviewLimitWaitNotices;
  if (!candidate || typeof candidate !== "object") return undefined;
  const methods = candidate as Partial<ReviewLimitWaitNoticeStore>;
  if (
    typeof methods.get !== "function" ||
    typeof methods.delete !== "function" ||
    typeof methods.list !== "function" ||
    typeof methods.listForPull !== "function" ||
    typeof methods.listForRepo !== "function" ||
    typeof methods.claim !== "function" ||
    typeof methods.confirm !== "function" ||
    typeof methods.deleteClaimed !== "function" ||
    typeof methods.release !== "function"
  ) {
    return undefined;
  }
  return methods as ReviewLimitWaitNoticeStore;
}
