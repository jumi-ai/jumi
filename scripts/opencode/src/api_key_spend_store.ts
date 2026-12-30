/**
 * Ledger operations for the API-key monthly spend cap (jumi#1541).
 *
 * API-key run rows live on `jumi_model_runs`: admission inserts the assumed
 * cost under the model-run advisory lock, and a reported cumulative session
 * total replaces covered assumed costs in the row's UTC start month.
 */

import { DEFAULT_API_KEY_RUN_ASSUMED_USD, MAX_API_KEY_USD_PER_MONTH_ENV, utcMonthBounds } from "./api_key_spend.ts";
import { memoryModelRunIssueFields, pgInsertApiKeyModelRun } from "./issue_work_store.ts";
import type { MemoryModelRunHost } from "./model_run_store.ts";
import {
  type ApiKeyMonthSpend,
  MODEL_RUN_WINDOW_MS,
  type ModelRunAdmissionInput,
  type ModelRunAdmissionResult,
  type ModelRunCostInput,
  type ModelRunCostResult,
  type ModelRunReleaseInput,
  type ModelRunRow,
} from "./model_run_types.ts";
import { pgBumpQuotaRecoveryRevision } from "./quota_recovery_ledger.ts";
import { type SqlClient, wrapSqlError } from "./sql_client.ts";

export const API_KEY_SPEND_SCHEMA_SQL = `
ALTER TABLE jumi_model_runs ADD COLUMN IF NOT EXISTS api_key BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE jumi_model_runs ADD COLUMN IF NOT EXISTS cost_usd DOUBLE PRECISION NULL;
ALTER TABLE jumi_model_runs ADD COLUMN IF NOT EXISTS cost_reported BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE jumi_model_runs ADD COLUMN IF NOT EXISTS session_id TEXT NULL;
ALTER TABLE jumi_model_runs ADD COLUMN IF NOT EXISTS reported_total_usd DOUBLE PRECISION NULL;

CREATE INDEX IF NOT EXISTS jumi_model_runs_api_key_month
  ON jumi_model_runs (api_key, started_at);
`;

/** The columns `API_KEY_SPEND_SCHEMA_SQL` adds to `jumi_model_runs`; the ledger schema check requires them. */
export const API_KEY_SPEND_COLUMNS = [
  "api_key",
  "cost_usd",
  "cost_reported",
  "session_id",
  "reported_total_usd",
] as const;

function cleanUsd(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return value;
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

function memoryMonthSpendUsd(host: MemoryModelRunHost, nowMs: number): number {
  const { monthStartMs, nextMonthStartMs } = utcMonthBounds(nowMs);
  let spent = 0;
  for (const row of host.modelRuns) {
    if (row.apiKey !== true) continue;
    if (row.startedAt < monthStartMs || row.startedAt >= nextMonthStartMs) continue;
    const cost = typeof row.costUsd === "number" && Number.isFinite(row.costUsd) && row.costUsd > 0 ? row.costUsd : 0;
    spent += cost;
  }
  return spent;
}

function memoryAssumedRunCost(host: MemoryModelRunHost): number {
  let highest = 0;
  for (const row of host.modelRuns) {
    if (row.apiKey !== true || row.costReported !== true) continue;
    if (typeof row.costUsd === "number" && Number.isFinite(row.costUsd) && row.costUsd > highest) {
      highest = row.costUsd;
    }
  }
  return highest > 0 ? highest : DEFAULT_API_KEY_RUN_ASSUMED_USD;
}

function memoryMaxReportedTotal(host: MemoryModelRunHost, sessionId: string, excludeRowId: number): number {
  let highest = 0;
  for (const row of host.modelRuns) {
    if (row.apiKey !== true || row.costReported !== true) continue;
    if (row.id === excludeRowId || row.sessionId !== sessionId) continue;
    if (
      typeof row.reportedTotalUsd === "number" &&
      Number.isFinite(row.reportedTotalUsd) &&
      row.reportedTotalUsd > highest
    ) {
      highest = row.reportedTotalUsd;
    }
  }
  return highest;
}

function memorySpendResult(
  host: MemoryModelRunHost,
  nowMs: number,
  recorded?: { chargedUsd: number },
  priorMonthSpendUsd?: number
): ModelRunCostResult {
  const { monthStartMs, nextMonthStartMs } = utcMonthBounds(nowMs);
  const monthSpendUsd = memoryMonthSpendUsd(host, nowMs);
  // A spend decrease may end the cap rest (this layer does not know the cap);
  // advance the recovery revision so a job between refusal and park rechecks.
  if (priorMonthSpendUsd !== undefined && monthSpendUsd < priorMonthSpendUsd) {
    host.quotaRecoveryRevision = (host.quotaRecoveryRevision ?? 0) + 1;
  }
  return {
    monthStartMs,
    nextMonthStartMs,
    monthSpendUsd,
    ...(recorded ? { recorded: true, chargedUsd: recorded.chargedUsd } : {}),
    ...(priorMonthSpendUsd !== undefined ? { priorMonthSpendUsd } : {}),
  };
}

export function memoryAdmitApiKeyModelRun(
  host: MemoryModelRunHost,
  input: ModelRunAdmissionInput
): Promise<ModelRunAdmissionResult> {
  const nowMs = input.now?.getTime() ?? Date.now();
  const limit = input.limit != null && input.limit > 0 ? input.limit : null;
  let windowCount: number | undefined;
  if (limit != null) {
    const runs = inWindowRuns(host, nowMs);
    if (runs.length >= limit) {
      return Promise.resolve({
        admitted: false,
        limit,
        windowCount: runs.length,
        dueAtMs: memoryDueAtMs(runs, limit),
      });
    }
    windowCount = runs.length + 1;
  }
  const usdCap = cleanUsd(input.usdCap) ?? null;
  const bounds = utcMonthBounds(nowMs);
  let monthSpendUsd = memoryMonthSpendUsd(host, nowMs);
  if (usdCap != null && monthSpendUsd >= usdCap) {
    return Promise.resolve({
      admitted: false,
      limit: usdCap,
      limitName: MAX_API_KEY_USD_PER_MONTH_ENV,
      dueAtMs: bounds.nextMonthStartMs,
      monthSpendUsd,
    });
  }
  const assumed = memoryAssumedRunCost(host);
  const row: ModelRunRow = {
    id: nextModelRunId(host),
    jobId: input.jobId,
    jobKey: input.jobKey,
    kind: input.kind,
    startedAt: nowMs,
    ...memoryModelRunIssueFields(host, input),
    apiKey: true,
    costUsd: assumed,
    costReported: false,
    sessionId: null,
    reportedTotalUsd: null,
  };
  host.modelRuns.push(row);
  monthSpendUsd += assumed;
  return Promise.resolve({
    admitted: true,
    ...(limit != null ? { limit, windowCount } : {}),
    runId: row.id,
    assumedUsd: assumed,
    monthSpendUsd,
  });
}

export function memoryRecordModelRunCost(
  host: MemoryModelRunHost,
  input: ModelRunCostInput
): Promise<ModelRunCostResult> {
  const nowMs = input.now?.getTime() ?? Date.now();
  const priorMonthSpendUsd = memoryMonthSpendUsd(host, nowMs);
  const row = host.modelRuns.find((candidate) => candidate.id === input.runId);
  if (!row || row.apiKey !== true)
    return Promise.resolve(memorySpendResult(host, nowMs, undefined, priorMonthSpendUsd));
  const inputSession = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
  if (!row.sessionId && inputSession) row.sessionId = inputSession;
  const total = typeof input.totalCostUsd === "number" && Number.isFinite(input.totalCostUsd) ? input.totalCostUsd : 0;
  if (total <= 0) return Promise.resolve(memorySpendResult(host, nowMs, undefined, priorMonthSpendUsd));
  const sessionId = typeof row.sessionId === "string" && row.sessionId.trim() ? row.sessionId.trim() : null;
  const baseline = sessionId ? memoryMaxReportedTotal(host, sessionId, row.id) : 0;
  if (row.costReported === true) {
    const ownTotal =
      typeof row.reportedTotalUsd === "number" && Number.isFinite(row.reportedTotalUsd) ? row.reportedTotalUsd : 0;
    const base = Math.max(baseline, ownTotal);
    const increase = Math.max(0, total - base);
    if (increase <= 0) return Promise.resolve(memorySpendResult(host, nowMs, undefined, priorMonthSpendUsd));
    row.costUsd = (typeof row.costUsd === "number" && Number.isFinite(row.costUsd) ? row.costUsd : 0) + increase;
    row.reportedTotalUsd = Math.max(base, total);
    return Promise.resolve(memorySpendResult(host, nowMs, { chargedUsd: increase }, priorMonthSpendUsd));
  }
  const increase = Math.max(0, total - baseline);
  if (sessionId) {
    for (const candidate of host.modelRuns) {
      if (candidate.apiKey !== true || candidate.costReported === true) continue;
      if (candidate.id > row.id || candidate.sessionId !== sessionId) continue;
      candidate.costUsd = 0;
      candidate.costReported = true;
    }
  } else {
    row.costUsd = 0;
    row.costReported = true;
  }
  row.costUsd = increase;
  row.costReported = true;
  row.reportedTotalUsd = Math.max(baseline, total);
  if (sessionId) row.sessionId = sessionId;
  return Promise.resolve(memorySpendResult(host, nowMs, { chargedUsd: increase }, priorMonthSpendUsd));
}

export function memoryReleaseModelRun(
  host: MemoryModelRunHost,
  input: ModelRunReleaseInput
): Promise<ModelRunCostResult> {
  const nowMs = input.now?.getTime() ?? Date.now();
  const priorMonthSpendUsd = memoryMonthSpendUsd(host, nowMs);
  const row = host.modelRuns.find((candidate) => candidate.id === input.runId);
  if (row && row.apiKey === true && row.costReported !== true) {
    const inputSession = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
    if (!row.sessionId?.trim() && inputSession) row.sessionId = inputSession;
    row.costUsd = 0;
  }
  return Promise.resolve(memorySpendResult(host, nowMs, undefined, priorMonthSpendUsd));
}

export function memoryGetApiKeyMonthlySpend(host: MemoryModelRunHost, now = new Date()): Promise<ApiKeyMonthSpend> {
  const nowMs = now.getTime();
  const { monthStartMs, nextMonthStartMs } = utcMonthBounds(nowMs);
  return Promise.resolve({ monthStartMs, nextMonthStartMs, spentUsd: memoryMonthSpendUsd(host, nowMs) });
}

export async function pgAdmitApiKeyModelRun(
  sql: SqlClient,
  input: ModelRunAdmissionInput
): Promise<ModelRunAdmissionResult> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  try {
    const limit = input.limit != null && input.limit > 0 ? input.limit : null;
    const usdCap = cleanUsd(input.usdCap) ?? null;
    return await sql.begin(async (tx) => {
      await tx.unsafe(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ["jumi_model_run_limit"]);
      let windowCount: number | undefined;
      if (limit != null) {
        const windowStartIso = new Date(now.getTime() - MODEL_RUN_WINDOW_MS).toISOString();
        const countRows = asPgRows<{ n: unknown }>(
          await tx.unsafe(`SELECT COUNT(*)::bigint AS n FROM jumi_model_runs WHERE started_at > $1::timestamptz`, [
            windowStartIso,
          ])
        );
        const count = Number(countRows[0]?.n ?? 0);
        if (count >= limit) {
          const dueRows = asPgRows<{ started_at: unknown }>(
            await tx.unsafe(
              `SELECT started_at FROM jumi_model_runs
               WHERE started_at > $1::timestamptz
               ORDER BY started_at ASC, id ASC
               OFFSET $2 LIMIT 1`,
              [windowStartIso, count - limit]
            )
          );
          const raw = dueRows[0]?.started_at;
          const dueMs = raw instanceof Date ? raw.getTime() : typeof raw === "string" ? Date.parse(raw) : Number.NaN;
          return {
            admitted: false,
            limit,
            windowCount: count,
            dueAtMs: Number.isFinite(dueMs) ? dueMs + MODEL_RUN_WINDOW_MS : now.getTime() + MODEL_RUN_WINDOW_MS,
          };
        }
        windowCount = count + 1;
      }
      const bounds = utcMonthBounds(now.getTime());
      const spendRows = asPgRows<{ total: unknown }>(
        await tx.unsafe(
          `SELECT COALESCE(SUM(cost_usd), 0)::double precision AS total
           FROM jumi_model_runs
           WHERE api_key = TRUE AND started_at >= $1::timestamptz AND started_at < $2::timestamptz`,
          [new Date(bounds.monthStartMs).toISOString(), new Date(bounds.nextMonthStartMs).toISOString()]
        )
      );
      let spent = Number(spendRows[0]?.total ?? 0);
      if (!Number.isFinite(spent) || spent < 0) spent = 0;
      if (usdCap != null && spent >= usdCap) {
        return {
          admitted: false,
          limit: usdCap,
          limitName: MAX_API_KEY_USD_PER_MONTH_ENV,
          dueAtMs: bounds.nextMonthStartMs,
          monthSpendUsd: spent,
        };
      }
      const maxRows = asPgRows<{ m: unknown }>(
        await tx.unsafe(
          `SELECT COALESCE(MAX(cost_usd), 0)::double precision AS m
           FROM jumi_model_runs
           WHERE api_key = TRUE AND cost_reported = TRUE AND cost_usd > 0`
        )
      );
      const highest = Number(maxRows[0]?.m ?? 0);
      const assumed = Number.isFinite(highest) && highest > 0 ? highest : DEFAULT_API_KEY_RUN_ASSUMED_USD;
      const runId = await pgInsertApiKeyModelRun(tx, input, nowIso, assumed);
      spent += assumed;
      return {
        admitted: true,
        ...(limit != null ? { limit, windowCount } : {}),
        ...(Number.isFinite(runId) && runId > 0 ? { runId } : {}),
        assumedUsd: assumed,
        monthSpendUsd: spent,
      };
    });
  } catch (err) {
    wrapSqlError(err);
  }
}

async function pgMonthSpendUsd(sql: SqlClient, nowMs: number): Promise<ApiKeyMonthSpend> {
  const bounds = utcMonthBounds(nowMs);
  const rows = asPgRows<{ total: unknown }>(
    await sql.unsafe(
      `SELECT COALESCE(SUM(cost_usd), 0)::double precision AS total
       FROM jumi_model_runs
       WHERE api_key = TRUE AND started_at >= $1::timestamptz AND started_at < $2::timestamptz`,
      [new Date(bounds.monthStartMs).toISOString(), new Date(bounds.nextMonthStartMs).toISOString()]
    )
  );
  const raw = Number(rows[0]?.total ?? 0);
  const spentUsd = Number.isFinite(raw) && raw > 0 ? raw : 0;
  return { ...bounds, spentUsd };
}

export async function pgGetApiKeyMonthlySpend(sql: SqlClient, now = new Date()): Promise<ApiKeyMonthSpend> {
  try {
    return await pgMonthSpendUsd(sql, now.getTime());
  } catch (err) {
    wrapSqlError(err);
  }
}

export async function pgRecordModelRunCost(sql: SqlClient, input: ModelRunCostInput): Promise<ModelRunCostResult> {
  const now = input.now ?? new Date();
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ["jumi_model_run_limit"]);
      const priorMonthSpendUsd = (await pgMonthSpendUsd(tx, now.getTime())).spentUsd;
      const spend = async (recorded?: { chargedUsd: number }): Promise<ModelRunCostResult> => {
        const month = await pgMonthSpendUsd(tx, now.getTime());
        // A spend decrease may end the cap rest; advance the recovery revision
        // in this transaction so a job between refusal and park rechecks.
        if (month.spentUsd < priorMonthSpendUsd) await pgBumpQuotaRecoveryRevision(tx);
        return {
          monthStartMs: month.monthStartMs,
          nextMonthStartMs: month.nextMonthStartMs,
          monthSpendUsd: month.spentUsd,
          priorMonthSpendUsd,
          ...(recorded ? { recorded: true, chargedUsd: recorded.chargedUsd } : {}),
        };
      };
      const rows = asPgRows<{
        id: unknown;
        api_key: unknown;
        cost_usd: unknown;
        cost_reported: unknown;
        session_id: unknown;
        reported_total_usd: unknown;
      }>(
        await tx.unsafe(
          `SELECT id, api_key, cost_usd, cost_reported, session_id, reported_total_usd
           FROM jumi_model_runs WHERE id = $1 FOR UPDATE`,
          [input.runId]
        )
      );
      const row = rows[0];
      if (!row || row.api_key !== true) return spend();
      const rowId = Number(row.id);
      const inputSession = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
      let sessionId = typeof row.session_id === "string" && row.session_id.trim() ? row.session_id.trim() : null;
      if (!sessionId && inputSession) {
        sessionId = inputSession;
        await tx.unsafe(`UPDATE jumi_model_runs SET session_id = $2 WHERE id = $1`, [rowId, sessionId]);
      }
      const total =
        typeof input.totalCostUsd === "number" && Number.isFinite(input.totalCostUsd) ? input.totalCostUsd : 0;
      if (total <= 0) return spend();
      let baseline = 0;
      if (sessionId) {
        const maxRows = asPgRows<{ m: unknown }>(
          await tx.unsafe(
            `SELECT COALESCE(MAX(reported_total_usd), 0)::double precision AS m
             FROM jumi_model_runs
             WHERE api_key = TRUE AND session_id = $1 AND id <> $2 AND reported_total_usd IS NOT NULL`,
            [sessionId, rowId]
          )
        );
        const raw = Number(maxRows[0]?.m ?? 0);
        if (Number.isFinite(raw) && raw > 0) baseline = raw;
      }
      const currentCost = Number(row.cost_usd ?? 0);
      const safeCurrent = Number.isFinite(currentCost) && currentCost > 0 ? currentCost : 0;
      if (row.cost_reported === true) {
        const ownRaw = Number(row.reported_total_usd ?? 0);
        const ownTotal = Number.isFinite(ownRaw) && ownRaw > 0 ? ownRaw : 0;
        const base = Math.max(baseline, ownTotal);
        const increase = Math.max(0, total - base);
        if (increase <= 0) return spend();
        await tx.unsafe(`UPDATE jumi_model_runs SET cost_usd = $2, reported_total_usd = $3 WHERE id = $1`, [
          rowId,
          safeCurrent + increase,
          Math.max(base, total),
        ]);
        return spend({ chargedUsd: increase });
      }
      const increase = Math.max(0, total - baseline);
      if (sessionId) {
        await tx.unsafe(
          `UPDATE jumi_model_runs
           SET cost_usd = 0, cost_reported = TRUE
           WHERE api_key = TRUE AND session_id = $1 AND cost_reported = FALSE AND id <= $2`,
          [sessionId, rowId]
        );
      } else {
        await tx.unsafe(`UPDATE jumi_model_runs SET cost_usd = 0, cost_reported = TRUE WHERE id = $1`, [rowId]);
      }
      await tx.unsafe(
        `UPDATE jumi_model_runs
         SET cost_usd = $2, cost_reported = TRUE, reported_total_usd = $3, session_id = COALESCE(session_id, $4)
         WHERE id = $1`,
        [rowId, increase, Math.max(baseline, total), sessionId]
      );
      return spend({ chargedUsd: increase });
    });
  } catch (err) {
    wrapSqlError(err);
  }
}

export async function pgReleaseModelRun(sql: SqlClient, input: ModelRunReleaseInput): Promise<ModelRunCostResult> {
  const now = input.now ?? new Date();
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ["jumi_model_run_limit"]);
      const priorMonthSpendUsd = (await pgMonthSpendUsd(tx, now.getTime())).spentUsd;
      const inputSession = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
      await tx.unsafe(
        `UPDATE jumi_model_runs
         SET cost_usd = 0,
             session_id = CASE
               WHEN (session_id IS NULL OR btrim(session_id) = '') AND $2 <> '' THEN $2
               ELSE session_id
             END
         WHERE id = $1 AND api_key = TRUE AND cost_reported = FALSE`,
        [input.runId, inputSession]
      );
      const month = await pgMonthSpendUsd(tx, now.getTime());
      if (month.spentUsd < priorMonthSpendUsd) await pgBumpQuotaRecoveryRevision(tx);
      return {
        monthStartMs: month.monthStartMs,
        nextMonthStartMs: month.nextMonthStartMs,
        monthSpendUsd: month.spentUsd,
        priorMonthSpendUsd,
      };
    });
  } catch (err) {
    wrapSqlError(err);
  }
}

function asPgRows<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}
