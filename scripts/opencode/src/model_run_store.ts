/**
 * Durable model-run start ledger (jumi#1554): one row per model runner start,
 * inserted before the runner spawns so a dead pod still leaves the run
 * counted. Both the memory and Postgres stores share the same admission,
 * wait-parking and counting semantics; `jumi_model_runs` is the rolling
 * 24-hour window source.
 */

import { memoryAdmitApiKeyModelRun, pgAdmitApiKeyModelRun } from "./api_key_spend_store.ts";
import {
  memoryIssueWorkWakeToken,
  memoryModelRunIssueFields,
  pgInsertPlainModelRun,
  pgParkModelRunWaitWithWake,
  pgParkQueuedModelRunWait,
} from "./issue_work_store.ts";
import {
  isLimitWaitMarker,
  MODEL_RUN_WINDOW_MS,
  type ModelRunAdmissionInput,
  type ModelRunAdmissionResult,
  type ModelRunRecordInput,
  type ModelRunRow,
  parseLimitWaitMarker,
  resumeLimitWaitError,
} from "./model_run_limit.ts";
import { type PiAttemptStamp, piAttemptStampToRecord } from "./pi_attempt.ts";
import { pgLockQuotaRecoveryRevision } from "./quota_recovery_ledger.ts";
import { type SqlClient, wrapSqlError } from "./sql_client.ts";

export const MODEL_RUNS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS jumi_model_runs (
  id BIGSERIAL PRIMARY KEY,
  job_id BIGINT NULL,
  job_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS jumi_model_runs_started_at
  ON jumi_model_runs (started_at);
`;

export interface MemoryModelRunHost {
  modelRuns: ModelRunRow[];
  rows: Array<{
    id: number;
    state: string;
    error: string | null;
    leasedBy: string | null;
    leasedUntil: number | null;
    leasedStartedAt?: number | null;
    cancelRequested: boolean;
    resultMarkdown: string | null;
    resultReason: string | null;
    updatedAt: number;
  }>;
  quotaRecoveryRevision?: number;
}

function nextModelRunId(host: MemoryModelRunHost): number {
  const last = host.modelRuns[host.modelRuns.length - 1];
  return (last?.id ?? 0) + 1;
}

function inWindowRuns(host: MemoryModelRunHost, nowMs: number): ModelRunRow[] {
  const windowStart = nowMs - MODEL_RUN_WINDOW_MS;
  return host.modelRuns
    .filter((row) => row.startedAt > windowStart)
    .sort((a, b) => a.startedAt - b.startedAt || a.id - b.id);
}

function memoryDueAtMs(runs: ModelRunRow[], limit: number): number {
  const index = Math.max(0, Math.min(runs.length - limit, runs.length - 1));
  return (runs[index] as ModelRunRow).startedAt + MODEL_RUN_WINDOW_MS;
}

export function memoryAdmitModelRun(
  host: MemoryModelRunHost,
  input: ModelRunAdmissionInput
): Promise<ModelRunAdmissionResult> {
  const nowMs = input.now?.getTime() ?? Date.now();
  if (input.apiKey === true) return memoryAdmitApiKeyModelRun(host, input);
  const limit = input.limit != null && input.limit > 0 ? input.limit : null;
  const issueFields = memoryModelRunIssueFields(host, input);
  if (limit == null) {
    host.modelRuns.push({
      id: nextModelRunId(host),
      jobId: input.jobId,
      jobKey: input.jobKey,
      kind: input.kind,
      startedAt: nowMs,
      ...issueFields,
    });
    return Promise.resolve({ admitted: true });
  }
  const runs = inWindowRuns(host, nowMs);
  if (runs.length >= limit) {
    return Promise.resolve({
      admitted: false,
      limit,
      windowCount: runs.length,
      dueAtMs: memoryDueAtMs(runs, limit),
    });
  }
  host.modelRuns.push({
    id: nextModelRunId(host),
    jobId: input.jobId,
    jobKey: input.jobKey,
    kind: input.kind,
    startedAt: nowMs,
    ...issueFields,
  });
  return Promise.resolve({ admitted: true, limit, windowCount: runs.length + 1 });
}

export function memoryRecordModelRun(host: MemoryModelRunHost, input: ModelRunRecordInput): Promise<void> {
  const nowMs = input.now?.getTime() ?? Date.now();
  const iw = input.issueWork;
  host.modelRuns.push({
    id: nextModelRunId(host),
    jobId: input.jobId,
    jobKey: input.jobKey,
    kind: input.kind,
    startedAt: nowMs,
    ...(iw ? { owner: iw.owner, repo: iw.repo, issueNumber: iw.issueNumber, newIssueStart: false } : {}),
  });
  return Promise.resolve();
}

export function memoryParkModelRunWait(
  host: MemoryModelRunHost,
  args: {
    id: number;
    leasedBy: string;
    marker: string;
    dueAt: Date;
    now?: Date;
    issueWorkWakeToken?: string;
    quotaRecoveryRevision?: string;
    stamp?: { harnessMode?: unknown; piAttempt?: PiAttemptStamp };
  }
): Promise<boolean> {
  const row = host.rows.find((candidate) => candidate.id === args.id);
  if (!row || row.state !== "leased" || row.leasedBy !== args.leasedBy) return Promise.resolve(false);
  if (row.cancelRequested) return Promise.resolve(false);
  if (row.resultMarkdown || row.resultReason) return Promise.resolve(false);
  const nowMs = args.now?.getTime() ?? Date.now();
  const owner = (row as { owner?: string }).owner ?? "";
  const repo = (row as { repo?: string }).repo ?? "";
  const wakeChanged =
    args.issueWorkWakeToken !== undefined &&
    memoryIssueWorkWakeToken(host as never, owner, repo) !== args.issueWorkWakeToken;
  // A quota recovery landing between refusal and park advances the revision;
  // park due instead of losing that wake (#1602).
  const quotaWakeChanged =
    args.quotaRecoveryRevision !== undefined && String(host.quotaRecoveryRevision ?? 0) !== args.quotaRecoveryRevision;
  row.state = "queued";
  row.leasedBy = null;
  row.leasedUntil = wakeChanged || quotaWakeChanged ? nowMs : args.dueAt.getTime();
  delete row.leasedStartedAt;
  row.error = args.marker;
  row.updatedAt = nowMs;
  if (args.stamp !== undefined) {
    const record = row as unknown as Record<string, unknown>;
    const mode = args.stamp.harnessMode;
    if (typeof mode === "string" && mode !== "" && mode !== "legacy") record.harnessMode = mode;
    else if (mode === "legacy") delete record.harnessMode;
    if (args.stamp.piAttempt) {
      const pi = piAttemptStampToRecord(args.stamp.piAttempt);
      record.piProfile = pi.piProfile;
      record.piRole = pi.piRole;
      record.piModel = pi.piModel;
      record.piFundingPool = pi.piFundingPool;
      record.piPayer = pi.piPayer;
      record.piOutcome = pi.piOutcome;
      record.piTokensInput = pi.piTokensInput;
      record.piTokensCacheRead = pi.piTokensCacheRead;
      record.piTokensOutput = pi.piTokensOutput;
      record.piTokensCacheWrite = pi.piTokensCacheWrite;
      record.piTokensReasoning = pi.piTokensReasoning;
    }
  }
  return Promise.resolve(true);
}

export function memoryCountModelRunsInWindow(host: MemoryModelRunHost, now = new Date()): Promise<number> {
  return Promise.resolve(inWindowRuns(host, now.getTime()).length);
}

export function memoryCountModelRunWaiters(host: MemoryModelRunHost, limitName?: string): Promise<number> {
  return Promise.resolve(
    host.rows.filter((row) => {
      if (row.state !== "queued" || !isLimitWaitMarker(row.error)) return false;
      if (!limitName) return true;
      return parseLimitWaitMarker(row.error)?.limitName === limitName;
    }).length
  );
}

export async function pgAdmitModelRun(sql: SqlClient, input: ModelRunAdmissionInput): Promise<ModelRunAdmissionResult> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  try {
    if (input.apiKey === true) return await pgAdmitApiKeyModelRun(sql, input);
    const limit = input.limit != null && input.limit > 0 ? input.limit : null;
    if (limit == null) {
      await pgInsertPlainModelRun(sql, input, nowIso);
      return { admitted: true };
    }
    const limitValue = limit;
    return await sql.begin(async (tx) => {
      await tx.unsafe(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ["jumi_model_run_limit"]);
      const windowStartIso = new Date(now.getTime() - MODEL_RUN_WINDOW_MS).toISOString();
      const countRows = asPgRows<{ n: unknown }>(
        await tx.unsafe(`SELECT COUNT(*)::bigint AS n FROM jumi_model_runs WHERE started_at > $1::timestamptz`, [
          windowStartIso,
        ])
      );
      const count = Number(countRows[0]?.n ?? 0);
      if (count >= limitValue) {
        const dueRows = asPgRows<{ started_at: unknown }>(
          await tx.unsafe(
            `SELECT started_at FROM jumi_model_runs
             WHERE started_at > $1::timestamptz
             ORDER BY started_at ASC, id ASC
             OFFSET $2 LIMIT 1`,
            [windowStartIso, count - limitValue]
          )
        );
        const raw = dueRows[0]?.started_at;
        const dueMs = raw instanceof Date ? raw.getTime() : typeof raw === "string" ? Date.parse(raw) : Number.NaN;
        return {
          admitted: false,
          limit: limitValue,
          windowCount: count,
          dueAtMs: Number.isFinite(dueMs) ? dueMs + MODEL_RUN_WINDOW_MS : now.getTime() + MODEL_RUN_WINDOW_MS,
        };
      }
      await pgInsertPlainModelRun(tx, input, nowIso);
      return { admitted: true, limit: limitValue, windowCount: count + 1 };
    });
  } catch (err) {
    wrapSqlError(err);
  }
}

export async function pgRecordModelRun(sql: SqlClient, input: ModelRunRecordInput): Promise<void> {
  const now = input.now ?? new Date();
  const iw = input.issueWork;
  try {
    await sql.unsafe(
      `INSERT INTO jumi_model_runs
         (job_id, job_key, kind, started_at, owner, repo, issue_number, new_issue_start)
       VALUES ($1, $2, $3, $4::timestamptz, $5, $6, $7, FALSE)`,
      [
        input.jobId,
        input.jobKey,
        input.kind,
        now.toISOString(),
        iw?.owner ?? null,
        iw?.repo ?? null,
        iw?.issueNumber ?? null,
      ]
    );
  } catch (err) {
    wrapSqlError(err);
  }
}

export async function pgParkModelRunWait(
  sql: SqlClient,
  args: {
    id: number;
    leasedBy: string;
    marker: string;
    dueAt: Date;
    now?: Date;
    issueWorkWakeToken?: string;
    quotaRecoveryRevision?: string;
    stamp?: { harnessMode?: unknown; piAttempt?: PiAttemptStamp };
  }
): Promise<boolean> {
  try {
    if (args.issueWorkWakeToken !== undefined) {
      return await pgParkModelRunWaitWithWake(sql, { ...args, issueWorkWakeToken: args.issueWorkWakeToken });
    }
    if (args.quotaRecoveryRevision !== undefined) {
      const quotaRecoveryRevision = args.quotaRecoveryRevision;
      return await sql.begin(async (tx) => {
        // Locking the revision row serializes against recovery wakes, which
        // bump it in their transaction: a changed revision parks due (#1602).
        const current = await pgLockQuotaRecoveryRevision(tx);
        const dueAt = current !== quotaRecoveryRevision ? (args.now ?? new Date()) : args.dueAt;
        return pgParkQueuedModelRunWait(tx, {
          id: args.id,
          leasedBy: args.leasedBy,
          marker: args.marker,
          dueAt,
          ...(args.stamp ? { stamp: args.stamp } : {}),
        });
      });
    }
    return pgParkQueuedModelRunWait(sql, {
      id: args.id,
      leasedBy: args.leasedBy,
      marker: args.marker,
      dueAt: args.dueAt,
      ...(args.stamp ? { stamp: args.stamp } : {}),
    });
  } catch (err) {
    wrapSqlError(err);
  }
}

export async function pgCountModelRunsInWindow(sql: SqlClient, now = new Date()): Promise<number> {
  const windowStartIso = new Date(now.getTime() - MODEL_RUN_WINDOW_MS).toISOString();
  const rows = asPgRows<{ n: unknown }>(
    await sql.unsafe(`SELECT COUNT(*)::bigint AS n FROM jumi_model_runs WHERE started_at > $1::timestamptz`, [
      windowStartIso,
    ])
  );
  return Number(rows[0]?.n ?? 0);
}

export async function pgCountModelRunWaiters(sql: SqlClient, limitName?: string): Promise<number> {
  const base = limitName ? `limit-wait:${encodeURIComponent(limitName)}:` : "limit-wait:";
  const pattern = `${base.replace(/[!%_]/g, (ch) => `!${ch}`)}%`;
  const rows = asPgRows<{ n: unknown }>(
    await sql.unsafe(
      `SELECT COUNT(*)::bigint AS n FROM review_jobs WHERE state = 'queued' AND error LIKE $1 ESCAPE '!'`,
      [pattern]
    )
  );
  return Number(rows[0]?.n ?? 0);
}

/**
 * Restore a leased row's pre-wait error marker in place and durably. A
 * `limit-wait:` marker is only meaningful while the row waits in the queue;
 * on lease it becomes the marker carried before the wait, with elapsed
 * budgets paused by the wait duration.
 */
export async function pgRestoreLimitWaitOnLease(
  sql: SqlClient,
  rawRow: Record<string, unknown>,
  nowMs: number
): Promise<void> {
  const rawError = typeof rawRow.error === "string" ? rawRow.error : null;
  if (!rawError || !isLimitWaitMarker(rawError)) return;
  const restored = resumeLimitWaitError(rawError, nowMs) ?? null;
  rawRow.error = restored;
  await sql.unsafe(
    `UPDATE review_jobs SET error = $3 WHERE id = $1 AND state = 'leased' AND ($2::text IS NULL OR leased_by = $2)`,
    [Number(rawRow.id), rawRow.leased_by ?? null, restored]
  );
}

function asPgRows<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}
