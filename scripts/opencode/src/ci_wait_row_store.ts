/**
 * Ledger reads and compare-and-swap writes for the router's wait probe.
 * Covers `ci-wait-pending` rows on every forge and (on Gitea) queued
 * `conflict-wait` rows in the same bounded scan. Kept out of `review_jobs.ts`
 * so the store file stays under the file-size ratchet; both memory and
 * Postgres implementations share these row filters and the same atomic
 * "still this exact queued row" predicate.
 */
import type { ReviewJobRecord } from "./review_jobs.ts";
import type { SqlClient } from "./sql_client.ts";

const CI_PENDING_PROBE_LIST_LIMIT = 500;

export interface QueuedCiWaitScanOptions {
  /** False narrows the scan to pending rows only; defaults to including Gitea `conflict-wait` rows too. */
  includeConflictWait?: boolean;
}

export interface QueuedCiWaitPendingRow {
  id: number;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  error: string;
  leasedUntil: number | null;
  createdAt: number;
}

export type QueuedCiWaitChange =
  /** Still waiting: persist probe timing in the marker, keep `leased_until`. */
  | { action: "reschedule"; marker: string; nowMs: number }
  /** Clear the wait on the same queued row for ordinary Job handling. */
  | { action: "promote"; nowMs: number }
  /** Complete absence: shorter `ci-wait-absent` wait capped by the fallback. */
  | { action: "absent"; marker: string; untilMs: number; nowMs: number }
  /** Confirmed conflict deferral on the same queued row. */
  | { action: "conflict"; marker: string; untilMs: number; nowMs: number }
  /** Terminal settle without dispatch or publication. */
  | { action: "settle"; state: "cancelled" | "skipped"; reason?: string; nowMs: number };

function cappedLimit(limit: number | undefined): number {
  const value = limit ?? 200;
  if (!Number.isFinite(value) || value <= 0) return 200;
  return Math.min(Math.floor(value), CI_PENDING_PROBE_LIST_LIMIT);
}

function isPendingWaitError(error: string | null | undefined): error is string {
  return typeof error === "string" && error.startsWith("ci-wait-pending:");
}

function isConflictWaitError(error: string | null | undefined): error is string {
  return typeof error === "string" && error.startsWith("conflict-wait:");
}

function pendingRowOf(row: ReviewJobRecord, includeConflictWait = false): QueuedCiWaitPendingRow | undefined {
  if ((row.kind ?? "review") !== "review") return undefined;
  if (row.state !== "queued") return undefined;
  if (!isPendingWaitError(row.error) && !(includeConflictWait && isConflictWaitError(row.error))) return undefined;
  return {
    id: row.id,
    owner: row.owner,
    repo: row.repo,
    prNumber: row.prNumber,
    headSha: row.headSha,
    error: row.error,
    leasedUntil: row.leasedUntil ?? null,
    createdAt: row.createdAt,
  };
}

export function listQueuedCiWaitPendingMemory(
  rows: readonly ReviewJobRecord[],
  limit?: number,
  options?: QueuedCiWaitScanOptions
): QueuedCiWaitPendingRow[] {
  const cap = cappedLimit(limit);
  const includeConflictWait = options?.includeConflictWait !== false;
  return rows
    .map((row) => pendingRowOf(row, includeConflictWait))
    .filter((row): row is QueuedCiWaitPendingRow => row !== undefined)
    .sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)
    .slice(0, cap);
}

function matchesQueuedRow(
  row: ReviewJobRecord | undefined,
  id: number,
  expectedMarker: string
): row is ReviewJobRecord {
  return (
    row !== undefined &&
    row.id === id &&
    (row.kind ?? "review") === "review" &&
    row.state === "queued" &&
    row.error === expectedMarker
  );
}

export function applyQueuedCiWaitChangeMemory(
  rows: ReviewJobRecord[],
  id: number,
  expectedMarker: string,
  change: QueuedCiWaitChange
): boolean {
  const row = rows.find((item) => item.id === id);
  if (!matchesQueuedRow(row, id, expectedMarker)) return false;
  switch (change.action) {
    case "reschedule":
      row.error = change.marker;
      row.updatedAt = change.nowMs;
      return true;
    case "promote":
      row.error = null;
      row.leasedUntil = null;
      row.updatedAt = change.nowMs;
      return true;
    case "absent":
    case "conflict":
      row.error = change.marker;
      row.leasedUntil = change.untilMs;
      row.updatedAt = change.nowMs;
      return true;
    case "settle":
      row.state = change.state;
      row.error = null;
      row.resultReason = change.reason ?? null;
      row.leasedBy = null;
      row.leasedUntil = null;
      row.cancelRequested = false;
      delete row.leasedStartedAt;
      row.updatedAt = change.nowMs;
      return true;
  }
}

function intOf(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  return Number(value);
}

function epochOf(value: unknown): number | null {
  if (value == null) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export async function listQueuedCiWaitPendingPg(
  sql: SqlClient,
  limit?: number,
  options?: QueuedCiWaitScanOptions
): Promise<QueuedCiWaitPendingRow[]> {
  const cap = cappedLimit(limit);
  const markerFilter =
    options?.includeConflictWait === false
      ? `error LIKE 'ci-wait-pending:%'`
      : `(error LIKE 'ci-wait-pending:%' OR error LIKE 'conflict-wait:%')`;
  const rows = (await sql.unsafe(
    `SELECT id, owner, repo, pr_number, head_sha, error, leased_until, created_at
     FROM review_jobs
     WHERE kind = 'review' AND state = 'queued' AND ${markerFilter}
     ORDER BY created_at ASC, id ASC
     LIMIT $1`,
    [cap]
  )) as Array<Record<string, unknown>>;
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => ({
    id: intOf(row.id),
    owner: String(row.owner),
    repo: String(row.repo),
    prNumber: intOf(row.pr_number),
    headSha: String(row.head_sha ?? ""),
    error: String(row.error ?? ""),
    leasedUntil: epochOf(row.leased_until),
    createdAt: epochOf(row.created_at) ?? 0,
  }));
}

export async function applyQueuedCiWaitChangePg(
  sql: SqlClient,
  id: number,
  expectedMarker: string,
  change: QueuedCiWaitChange
): Promise<boolean> {
  let rows: unknown;
  switch (change.action) {
    case "reschedule":
      rows = await sql.unsafe(
        `UPDATE review_jobs
         SET error = $3, updated_at = $4::timestamptz
         WHERE id = $1 AND kind = 'review' AND state = 'queued' AND error = $2
         RETURNING id`,
        [id, expectedMarker, change.marker, new Date(change.nowMs).toISOString()]
      );
      break;
    case "promote":
      rows = await sql.unsafe(
        `UPDATE review_jobs
         SET error = NULL, leased_until = NULL, updated_at = $3::timestamptz
         WHERE id = $1 AND kind = 'review' AND state = 'queued' AND error = $2
         RETURNING id`,
        [id, expectedMarker, new Date(change.nowMs).toISOString()]
      );
      break;
    case "absent":
    case "conflict":
      rows = await sql.unsafe(
        `UPDATE review_jobs
         SET error = $3, leased_until = $4::timestamptz, updated_at = $5::timestamptz
         WHERE id = $1 AND kind = 'review' AND state = 'queued' AND error = $2
         RETURNING id`,
        [
          id,
          expectedMarker,
          change.marker,
          new Date(change.untilMs).toISOString(),
          new Date(change.nowMs).toISOString(),
        ]
      );
      break;
    case "settle":
      rows = await sql.unsafe(
        `UPDATE review_jobs
         SET state = $3, error = NULL, result_reason = $4, leased_by = NULL, leased_until = NULL,
             leased_started_at = NULL, cancel_requested = FALSE, updated_at = $5::timestamptz
         WHERE id = $1 AND kind = 'review' AND state = 'queued' AND error = $2
         RETURNING id`,
        [id, expectedMarker, change.state, change.reason ?? null, new Date(change.nowMs).toISOString()]
      );
      break;
  }
  return Array.isArray(rows) && rows.length > 0;
}
