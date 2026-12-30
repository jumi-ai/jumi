/**
 * Shared, durable subscription quota readings (jumi#1540).
 *
 * Readings live per subscription account and quota window so reviews (engine
 * role) and worker jobs read and write the same newest sample across pods.
 * The memory and Postgres stores share newest-observation-wins semantics.
 */

import { buildApiKeySpendSnapshot, resolveApiKeyUsdCap } from "./api_key_spend.ts";
import { type ApiKeyMonthSpend, isLimitWaitMarker, parseLimitWaitMarker } from "./model_run_limit.ts";
import { pgBumpQuotaRecoveryRevision } from "./quota_recovery_ledger.ts";
import { type SqlClient, wrapSqlError } from "./sql_client.ts";
import {
  normalizeQuotaReading,
  type QuotaPercentLimits,
  type QuotaReading,
  type QuotaRuntime,
  quotaAccountStatuses,
  resolveQuotaLimits,
  SubscriptionQuotaStore,
} from "./subscription_quota.ts";

export const RUNNER_QUOTA_READINGS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runner_quota_readings (
  account TEXT NOT NULL,
  window_name TEXT NOT NULL,
  percent DOUBLE PRECISION NOT NULL,
  reset_at TIMESTAMPTZ NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account, window_name)
);
`;

export async function pgRecordRunnerQuotaReading(sql: SqlClient, raw: QuotaReading): Promise<void> {
  const reading = normalizeQuotaReading(raw);
  if (!reading) return;
  try {
    await sql.begin(async (tx) => {
      const rows = (await tx.unsafe(
        `INSERT INTO runner_quota_readings (account, window_name, percent, reset_at, observed_at, updated_at)
         VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, NOW())
         ON CONFLICT (account, window_name) DO UPDATE SET
           percent = EXCLUDED.percent,
           reset_at = EXCLUDED.reset_at,
           observed_at = EXCLUDED.observed_at,
           updated_at = NOW()
         WHERE EXCLUDED.observed_at >= runner_quota_readings.observed_at
         RETURNING account`,
        [
          reading.account,
          reading.window,
          reading.percent,
          new Date(reading.resetAtMs).toISOString(),
          new Date(reading.observedAtMs).toISOString(),
        ]
      )) as Array<{ account: unknown }>;
      // An accepted newer reading may end a rest (this layer does not know the
      // configured limits); advance the revision so a job between refusal and
      // park rechecks instead of sleeping on the old deadline.
      if (rows.length > 0) await pgBumpQuotaRecoveryRevision(tx);
    });
  } catch (err) {
    wrapSqlError(err);
  }
}

function timeToMs(raw: unknown): number {
  if (raw instanceof Date) return raw.getTime();
  if (typeof raw === "number") return raw;
  if (typeof raw === "string") return Date.parse(raw);
  return Number.NaN;
}

export async function pgListRunnerQuotaReadings(sql: SqlClient): Promise<QuotaReading[]> {
  try {
    const result = await sql.unsafe(
      `SELECT account, window_name, percent, reset_at, observed_at FROM runner_quota_readings ORDER BY account, window_name`
    );
    const rows = Array.isArray(result) ? (result as Array<Record<string, unknown>>) : [];
    const out: QuotaReading[] = [];
    for (const row of rows) {
      const reading = normalizeQuotaReading({
        account: typeof row.account === "string" ? row.account : undefined,
        window: typeof row.window_name === "string" ? row.window_name : undefined,
        percent: typeof row.percent === "number" ? row.percent : Number(row.percent),
        resetAtMs: timeToMs(row.reset_at),
        observedAtMs: timeToMs(row.observed_at),
      });
      if (reading) out.push(reading);
    }
    return out;
  } catch (err) {
    wrapSqlError(err);
  }
}

function escapeLike(value: string): string {
  return value.replace(/[!%_]/g, (ch) => `!${ch}`);
}

export async function pgWakeQuotaRestWaiters(
  sql: SqlClient,
  limitNames: readonly string[],
  now = new Date()
): Promise<number> {
  if (limitNames.length === 0) return 0;
  try {
    const patterns = limitNames.map((name) => `limit-wait:${escapeLike(encodeURIComponent(name))}:%`);
    const clauses = patterns.map((_, index) => `error LIKE $${index + 2} ESCAPE '!'`).join(" OR ");
    // Bump the recovery revision in the same transaction as the wake: a job
    // refused before this recovery but not yet parked rechecks the revision
    // at park time and parks due, instead of losing this wake (#1602).
    return await sql.begin(async (tx) => {
      await pgBumpQuotaRecoveryRevision(tx);
      const result = await tx.unsafe(
        // Stamp the release time instead of clearing leased_until: the worker
        // priority order counts an implement's due age from leased_until, so a
        // cleared value would fall back to created_at and count the whole
        // rest as due time (#1543). A past leased_until stays runnable.
        `UPDATE review_jobs
       SET leased_until = $1::timestamptz, updated_at = NOW()
       WHERE state = 'queued' AND leased_until IS NOT NULL AND leased_until > $1::timestamptz
         AND (${clauses})
       RETURNING id`,
        [now.toISOString(), ...patterns]
      );
      return Array.isArray(result) ? result.length : 0;
    });
  } catch (err) {
    wrapSqlError(err);
  }
}

export interface MemoryQuotaWakeHost {
  rows: Array<{ state: string; error: string | null; leasedUntil: number | null; updatedAt: number }>;
  quotaRecoveryRevision?: number;
}

export function memoryWakeQuotaRestWaiters(
  host: MemoryQuotaWakeHost,
  limitNames: readonly string[],
  nowMs = Date.now()
): number {
  const names = new Set(limitNames);
  if (names.size === 0) return 0;
  // Advance the recovery revision even when no row is parked yet: a job
  // between refusal and park rechecks it and parks due (#1602). Callers hold
  // the store lock (or the synchronous body is atomic), matching the PG tx.
  host.quotaRecoveryRevision = (host.quotaRecoveryRevision ?? 0) + 1;
  let woken = 0;
  for (const row of host.rows) {
    if (row.state !== "queued" || row.leasedUntil == null || row.leasedUntil <= nowMs) continue;
    if (!isLimitWaitMarker(row.error)) continue;
    const parsed = parseLimitWaitMarker(row.error);
    if (!parsed || !names.has(parsed.limitName)) continue;
    // Stamp the release time (see pgWakeQuotaRestWaiters): not null, or the
    // worker priority order falls back to created_at (#1543).
    row.leasedUntil = nowMs;
    row.updatedAt = nowMs;
    woken++;
  }
  return woken;
}

export interface QuotaReadingLedger {
  listRunnerQuotaReadings?(): Promise<QuotaReading[]>;
  recordRunnerQuotaReading?(reading: QuotaReading): Promise<void>;
  wakeQuotaRestWaiters?(limitNames: readonly string[], now?: Date): Promise<number>;
  getQuotaRecoveryRevision?(): Promise<string>;
  getApiKeyMonthlySpend?(now?: Date): Promise<ApiKeyMonthSpend>;
}

export interface PrepareQuotaRuntimeInput {
  store: QuotaReadingLedger;
  config?: {
    maxQuotaPercent5h?: number | null;
    maxQuotaPercentWeekly?: number | null;
    maxApiKeyUsdPerMonth?: number | null;
  };
  prior?: QuotaRuntime;
  now?: () => number;
  log?: (message: string) => void;
}

/**
 * Per-tick runtime: hydrate the newest persisted readings and wire write-through
 * persistence plus early wake when a newer reading ends a rest.
 */
export async function prepareQuotaRuntime(input: PrepareQuotaRuntimeInput): Promise<QuotaRuntime> {
  const limits = input.prior
    ? { ...resolveQuotaLimits(input.config ?? {}, process.env), ...input.prior.limits }
    : resolveQuotaLimits(input.config ?? {}, process.env);
  const apiKeyCapUsd = resolveApiKeyUsdCap(input.config ?? {}) ?? input.prior?.apiKeySpend?.capUsd ?? null;
  const store = input.prior?.store ?? new SubscriptionQuotaStore();
  const baseNow = input.now ?? input.prior?.now ?? (() => Date.now());
  const ledger = input.store;
  const runtime: QuotaRuntime = {
    store,
    limits,
    now: baseNow,
    ...(input.prior?.persist
      ? { persist: input.prior.persist }
      : typeof ledger.recordRunnerQuotaReading === "function"
        ? {
            persist: async (reading: QuotaReading) => {
              await ledger.recordRunnerQuotaReading?.(reading);
            },
          }
        : {}),
    ...(input.prior?.wakeWaiters
      ? { wakeWaiters: input.prior.wakeWaiters }
      : typeof ledger.wakeQuotaRestWaiters === "function"
        ? {
            wakeWaiters: async ({ limitNames }: { limitNames: string[] }) => {
              await ledger.wakeQuotaRestWaiters?.(limitNames, new Date(baseNow()));
            },
          }
        : {}),
    ...(input.prior?.getQuotaRecoveryRevision
      ? { getQuotaRecoveryRevision: input.prior.getQuotaRecoveryRevision }
      : typeof ledger.getQuotaRecoveryRevision === "function"
        ? {
            getQuotaRecoveryRevision: async () => await ledger.getQuotaRecoveryRevision?.(),
          }
        : {}),
    ...((input.log ?? input.prior?.log) ? { log: input.log ?? input.prior?.log } : {}),
  };
  const refreshReadings =
    input.prior?.refresh ??
    (typeof ledger.listRunnerQuotaReadings === "function"
      ? async () => {
          const persisted = (await ledger.listRunnerQuotaReadings?.()) ?? [];
          for (const reading of persisted) store.restore(reading);
        }
      : undefined);
  // Without a cap the snapshot can never rest a runner, so skip the spend
  // lookup (and its clock read) entirely.
  const refreshSpend =
    apiKeyCapUsd != null && typeof ledger.getApiKeyMonthlySpend === "function"
      ? async () => {
          const now = new Date(baseNow());
          const spent = await ledger.getApiKeyMonthlySpend?.(now);
          runtime.apiKeySpend = buildApiKeySpendSnapshot({
            nowMs: now.getTime(),
            spentUsd: spent?.spentUsd ?? 0,
            capUsd: apiKeyCapUsd,
          });
        }
      : undefined;
  if (refreshReadings || refreshSpend) {
    runtime.refresh = async () => {
      if (refreshReadings) await refreshReadings();
      if (refreshSpend) await refreshSpend();
    };
  }
  if (runtime.refresh) {
    try {
      await runtime.refresh();
    } catch (err) {
      // A lookup error is not an empty reading list: log and fail the tick
      // before it leases a job that could spawn past a shared rest.
      const log = input.log ?? input.prior?.log;
      log?.(`quota reading hydration failed: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }
  return runtime;
}

export interface QuotaMetricsOpts {
  limits?: QuotaPercentLimits;
}

function escapeLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
}

/** Prometheus text for the shared quota readings and rest state. */
export async function renderQuotaRestMetrics(
  store: Pick<QuotaReadingLedger, "listRunnerQuotaReadings">,
  now = new Date(),
  opts: QuotaMetricsOpts = {}
): Promise<string> {
  const readings = (await store.listRunnerQuotaReadings?.()) ?? [];
  const quotaStore = new SubscriptionQuotaStore();
  for (const reading of readings) quotaStore.restore(reading);
  const limits = opts.limits ?? resolveQuotaLimits({}, process.env);
  const statuses = quotaAccountStatuses(quotaStore, limits, now.getTime());
  const lines: string[] = [
    "# HELP jumi_runner_quota_used_percent Newest subscription quota utilization percentage by account and window",
    "# TYPE jumi_runner_quota_used_percent gauge",
  ];
  const pushWindow = (account: string, window: string, value: number) => {
    lines.push(
      `jumi_runner_quota_used_percent{account="${escapeLabel(account)}",window="${escapeLabel(window)}"} ${value}`
    );
  };
  for (const status of statuses) {
    for (const window of ["5h", "weekly"] as const) {
      const entry = status.windows[window];
      pushWindow(status.account, window, entry.percent ?? 0);
    }
  }
  lines.push(
    "# HELP jumi_runner_quota_limit_percent Configured rest limit percentage by account and window (0 when unset)",
    "# TYPE jumi_runner_quota_limit_percent gauge"
  );
  for (const status of statuses) {
    for (const window of ["5h", "weekly"] as const) {
      const entry = status.windows[window];
      lines.push(
        `jumi_runner_quota_limit_percent{account="${escapeLabel(status.account)}",window="${window}"} ${entry.limitPercent ?? 0}`
      );
    }
  }
  lines.push(
    "# HELP jumi_runner_quota_reset_seconds Subscription quota window reset time in unix seconds (0 when unknown)",
    "# TYPE jumi_runner_quota_reset_seconds gauge"
  );
  for (const status of statuses) {
    for (const window of ["5h", "weekly"] as const) {
      const entry = status.windows[window];
      lines.push(
        `jumi_runner_quota_reset_seconds{account="${escapeLabel(status.account)}",window="${window}"} ${entry.resetAtMs ? Math.floor(entry.resetAtMs / 1000) : 0}`
      );
    }
  }
  lines.push(
    "# HELP jumi_runner_quota_resting Whether a subscription account is resting at its quota limit (1 = resting)",
    "# TYPE jumi_runner_quota_resting gauge"
  );
  for (const status of statuses) {
    lines.push(`jumi_runner_quota_resting{account="${escapeLabel(status.account)}"} ${status.resting ? 1 : 0}`);
  }
  lines.push(
    "# HELP jumi_runner_quota_rest_until_seconds Unix seconds when a resting account's latest offending window resets (0 when not resting)",
    "# TYPE jumi_runner_quota_rest_until_seconds gauge"
  );
  for (const status of statuses) {
    lines.push(
      `jumi_runner_quota_rest_until_seconds{account="${escapeLabel(status.account)}"} ${status.restUntilMs ? Math.floor(status.restUntilMs / 1000) : 0}`
    );
  }
  return `${lines.join("\n")}\n`;
}
