/**
 * Percentage-based rest for subscription quota windows (jumi#1540).
 *
 * A deployment may cap the Claude subscription and Codex subscription usage
 * Jumi may reach per quota window (`MAX_QUOTA_PERCENT_5H` and
 * `MAX_QUOTA_PERCENT_WEEKLY`). A reading at or above its configured limit
 * holds every runner on that account until the window resets or a newer
 * reading below the limit arrives. Readings are per subscription account and
 * shared by every runner name with the same credential; API-key runners never
 * read or write them.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import {
  type ApiKeySpendSnapshot,
  isApiKeyClaudeRunner,
  isApiKeySpendResting,
  MAX_API_KEY_USD_PER_MONTH_ENV,
} from "./api_key_spend.ts";

export const MAX_QUOTA_PERCENT_5H_ENV = "MAX_QUOTA_PERCENT_5H";
export const MAX_QUOTA_PERCENT_WEEKLY_ENV = "MAX_QUOTA_PERCENT_WEEKLY";

export type QuotaWindow = "5h" | "weekly";
export type QuotaAccount = "claude" | "codex";
const QUOTA_WINDOWS: readonly QuotaWindow[] = ["5h", "weekly"];
const QUOTA_ACCOUNTS: readonly QuotaAccount[] = ["claude", "codex"];

export interface QuotaPercentLimits {
  fiveHour?: number;
  weekly?: number;
}

function parseQuotaPercentLimit(name: string, raw: string | undefined | null): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (!/^[1-9][0-9]*$/.test(trimmed)) {
    throw new Error(`Invalid ${name}: expected an integer from 1 to 100`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new Error(`Invalid ${name}: expected an integer from 1 to 100`);
  }
  return value;
}

function normalizeLimitValue(name: string, value: number | null | undefined): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || value < 1 || value > 100) {
    throw new Error(`Invalid ${name}: expected an integer from 1 to 100`);
  }
  return value;
}

export function parseQuotaPercentLimits(input: {
  fiveHour?: string | undefined | null;
  weekly?: string | undefined | null;
}): QuotaPercentLimits {
  const out: QuotaPercentLimits = {};
  const fiveHour = parseQuotaPercentLimit(MAX_QUOTA_PERCENT_5H_ENV, input.fiveHour);
  const weekly = parseQuotaPercentLimit(MAX_QUOTA_PERCENT_WEEKLY_ENV, input.weekly);
  if (fiveHour !== undefined) out.fiveHour = fiveHour;
  if (weekly !== undefined) out.weekly = weekly;
  return out;
}

export function resolveQuotaLimits(
  config: { maxQuotaPercent5h?: number | null; maxQuotaPercentWeekly?: number | null } = {},
  env: Record<string, string | undefined> = process.env
): QuotaPercentLimits {
  const out: QuotaPercentLimits = {};
  const fiveHour =
    config.maxQuotaPercent5h !== undefined && config.maxQuotaPercent5h !== null
      ? normalizeLimitValue(MAX_QUOTA_PERCENT_5H_ENV, config.maxQuotaPercent5h)
      : parseQuotaPercentLimit(MAX_QUOTA_PERCENT_5H_ENV, env[MAX_QUOTA_PERCENT_5H_ENV]);
  const weekly =
    config.maxQuotaPercentWeekly !== undefined && config.maxQuotaPercentWeekly !== null
      ? normalizeLimitValue(MAX_QUOTA_PERCENT_WEEKLY_ENV, config.maxQuotaPercentWeekly)
      : parseQuotaPercentLimit(MAX_QUOTA_PERCENT_WEEKLY_ENV, env[MAX_QUOTA_PERCENT_WEEKLY_ENV]);
  if (fiveHour !== undefined) out.fiveHour = fiveHour;
  if (weekly !== undefined) out.weekly = weekly;
  return out;
}

export function roundQuotaPercent(value: number): number {
  return Math.round(value * 100) / 100;
}

function quotaLimitForWindow(limits: QuotaPercentLimits, window: QuotaWindow): number | undefined {
  return window === "5h" ? limits.fiveHour : limits.weekly;
}

function quotaLimitNameForWindow(window: QuotaWindow): string {
  return window === "5h" ? MAX_QUOTA_PERCENT_5H_ENV : MAX_QUOTA_PERCENT_WEEKLY_ENV;
}

export function quotaLimitNames(): string[] {
  return [MAX_QUOTA_PERCENT_5H_ENV, MAX_QUOTA_PERCENT_WEEKLY_ENV];
}

/**
 * Every limit a quota recovery may wake (jumi#1602): a waiting job stores only
 * the earliest-ending limit, so a recovery of one runner must reach jobs
 * parked on any of the subscription or API-key spend limits. The 24-hour
 * model-run limit is deliberately absent: its waiters keep their deadline.
 */
export function quotaRecoveryLimitNames(): string[] {
  return [...quotaLimitNames(), MAX_API_KEY_USD_PER_MONTH_ENV];
}

export interface QuotaReading {
  account: QuotaAccount;
  window: QuotaWindow;
  /** Utilization percentage from 0 to 100. */
  percent: number;
  /** Absolute reset time of the window, milliseconds since epoch. */
  resetAtMs: number;
  /** When the sample was taken/observed, milliseconds since epoch. */
  observedAtMs: number;
}

function quotaWindowOf(value: unknown): QuotaWindow | undefined {
  return value === "5h" || value === "weekly" ? value : undefined;
}

function quotaAccountOf(value: unknown): QuotaAccount | undefined {
  return value === "claude" || value === "codex" ? value : undefined;
}

export function normalizeQuotaReading(raw: unknown): QuotaReading | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const account = quotaAccountOf(rec.account);
  const window = quotaWindowOf(rec.window);
  const percent = rec.percent;
  const resetAtMs = rec.resetAtMs;
  const observedAtMs = rec.observedAtMs;
  if (!account || !window) return undefined;
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) return undefined;
  if (typeof resetAtMs !== "number" || !Number.isFinite(resetAtMs) || resetAtMs <= 0) return undefined;
  if (typeof observedAtMs !== "number" || !Number.isFinite(observedAtMs) || observedAtMs <= 0) return undefined;
  return { account, window, percent, resetAtMs, observedAtMs };
}

function readingKey(account: QuotaAccount, window: QuotaWindow): string {
  return `${account}:${window}`;
}

export class SubscriptionQuotaStore {
  private readonly readings = new Map<string, QuotaReading>();

  /**
   * Record a reading when it is valid, not expired at `nowMs`, and not older
   * than the stored reading for the same account/window. Returns the accepted
   * copy, or undefined when the sample was ignored.
   */
  ingest(raw: QuotaReading, nowMs?: number): QuotaReading | undefined {
    const reading = normalizeQuotaReading(raw);
    if (!reading) return undefined;
    if (nowMs !== undefined && reading.resetAtMs <= nowMs) return undefined;
    const key = readingKey(reading.account, reading.window);
    const previous = this.readings.get(key);
    if (previous && reading.observedAtMs < previous.observedAtMs) return undefined;
    this.readings.set(key, { ...reading });
    return { ...reading };
  }

  /** Hydrate a persisted row: newest observed reading wins, expired rows stay readable for status. Returns true when stored. */
  restore(raw: QuotaReading): boolean {
    const reading = normalizeQuotaReading(raw);
    if (!reading) return false;
    const key = readingKey(reading.account, reading.window);
    const previous = this.readings.get(key);
    if (previous && reading.observedAtMs < previous.observedAtMs) return false;
    this.readings.set(key, { ...reading });
    return true;
  }

  get(account: QuotaAccount, window: QuotaWindow): QuotaReading | undefined {
    const reading = this.readings.get(readingKey(account, window));
    return reading ? { ...reading } : undefined;
  }

  list(): QuotaReading[] {
    return [...this.readings.values()]
      .map((reading) => ({ ...reading }))
      .sort(
        (a, b) =>
          (a.account < b.account ? -1 : a.account > b.account ? 1 : 0) ||
          (a.window < b.window ? -1 : a.window > b.window ? 1 : 0)
      );
  }

  reset(): void {
    this.readings.clear();
  }
}

interface QuotaWindowStatus {
  window: QuotaWindow;
  percent?: number;
  resetAtMs?: number;
  observedAtMs?: number;
  limitPercent?: number;
  expired: boolean;
  overLimit: boolean;
}

export interface QuotaAccountStatus {
  account: QuotaAccount;
  windows: Record<QuotaWindow, QuotaWindowStatus>;
  resting: boolean;
  restUntilMs?: number;
}

function windowStatus(
  store: SubscriptionQuotaStore,
  account: QuotaAccount,
  window: QuotaWindow,
  limits: QuotaPercentLimits,
  nowMs: number
): QuotaWindowStatus {
  const reading = store.get(account, window);
  const limitPercent = quotaLimitForWindow(limits, window);
  if (!reading) {
    return { window, ...(limitPercent !== undefined ? { limitPercent } : {}), expired: false, overLimit: false };
  }
  const expired = reading.resetAtMs <= nowMs;
  const overLimit = !expired && limitPercent !== undefined && reading.percent >= limitPercent;
  return {
    window,
    percent: reading.percent,
    resetAtMs: reading.resetAtMs,
    observedAtMs: reading.observedAtMs,
    ...(limitPercent !== undefined ? { limitPercent } : {}),
    expired,
    overLimit,
  };
}

export function quotaAccountStatus(
  store: SubscriptionQuotaStore,
  account: QuotaAccount,
  limits: QuotaPercentLimits,
  nowMs = Date.now()
): QuotaAccountStatus {
  const windows = {
    "5h": windowStatus(store, account, "5h", limits, nowMs),
    weekly: windowStatus(store, account, "weekly", limits, nowMs),
  } as Record<QuotaWindow, QuotaWindowStatus>;
  let restUntilMs: number | undefined;
  for (const window of QUOTA_WINDOWS) {
    const status = windows[window];
    if (!status.overLimit || status.resetAtMs === undefined) continue;
    if (restUntilMs === undefined || status.resetAtMs > restUntilMs) restUntilMs = status.resetAtMs;
  }
  return {
    account,
    windows,
    resting: restUntilMs !== undefined,
    ...(restUntilMs !== undefined ? { restUntilMs } : {}),
  };
}

export function quotaAccountStatuses(
  store: SubscriptionQuotaStore,
  limits: QuotaPercentLimits,
  nowMs = Date.now()
): QuotaAccountStatus[] {
  return QUOTA_ACCOUNTS.map((account) => quotaAccountStatus(store, account, limits, nowMs));
}

export function runnerQuotaAccount(runner: {
  type?: string | undefined;
  auth?: string | undefined;
}): QuotaAccount | undefined {
  if (runner.auth === "api-key") return undefined;
  if (runner.type === "claude") return "claude";
  if (runner.type === "codex") return "codex";
  return undefined;
}

function runnerQuotaStatus(
  store: SubscriptionQuotaStore,
  limits: QuotaPercentLimits,
  runner: { type?: string | undefined; auth?: string | undefined },
  nowMs = Date.now()
): QuotaAccountStatus | undefined {
  const account = runnerQuotaAccount(runner);
  if (!account) return undefined;
  return quotaAccountStatus(store, account, limits, nowMs);
}

function runnerIsResting(
  store: SubscriptionQuotaStore,
  limits: QuotaPercentLimits,
  runner: { type?: string | undefined; auth?: string | undefined },
  nowMs = Date.now()
): boolean {
  return runnerQuotaStatus(store, limits, runner, nowMs)?.resting === true;
}

/** Resting for either subscription quota windows or the monthly API-key spend cap. */
export function runnerIsRestingInRuntime(
  runtime: {
    store: SubscriptionQuotaStore;
    limits: QuotaPercentLimits;
    apiKeySpend?: ApiKeySpendSnapshot | undefined;
  },
  runner: { type?: string | undefined; auth?: string | undefined },
  nowMs = Date.now()
): boolean {
  if (isApiKeyClaudeRunner(runner)) return isApiKeySpendResting(runtime, nowMs);
  return runnerIsResting(runtime.store, runtime.limits, runner, nowMs);
}

export function restingLimitForStatus(status: QuotaAccountStatus): { limitName: string; limit: number } | undefined {
  let chosen: { limitName: string; limit: number; resetAtMs: number } | undefined;
  for (const window of QUOTA_WINDOWS) {
    const entry = status.windows[window];
    if (!entry.overLimit || entry.limitPercent === undefined || entry.resetAtMs === undefined) continue;
    if (!chosen || entry.resetAtMs > chosen.resetAtMs) {
      chosen = {
        limitName: quotaLimitNameForWindow(window),
        limit: entry.limitPercent,
        resetAtMs: entry.resetAtMs,
      };
    }
  }
  return chosen ? { limitName: chosen.limitName, limit: chosen.limit } : undefined;
}

export interface QuotaRuntime {
  store: SubscriptionQuotaStore;
  limits: QuotaPercentLimits;
  apiKeySpend?: ApiKeySpendSnapshot;
  now: () => number;
  persist?: (reading: QuotaReading) => Promise<void> | void;
  wakeWaiters?: (options: { limitNames: string[] }) => Promise<void> | void;
  /** Durable quota recovery revision, captured before a rest decision so a recovery landing before park is not lost. */
  getQuotaRecoveryRevision?: () => Promise<string | undefined>;
  /** Reload the newest persisted readings into `store` (newest observation wins). */
  refresh?: () => Promise<void> | void;
  log?: (message: string) => void;
}

const quotaStorage = new AsyncLocalStorage<QuotaRuntime>();

export function runWithQuotaRuntime<T>(runtime: QuotaRuntime, fn: () => T): T {
  return quotaStorage.run(runtime, fn);
}

let defaultRuntime: { key: string; runtime: QuotaRuntime } | undefined;

export function resolveQuotaRuntime(explicit?: QuotaRuntime | null): QuotaRuntime {
  if (explicit) return explicit;
  const active = quotaStorage.getStore();
  if (active) return active;
  const limits = resolveQuotaLimits({}, process.env);
  const key = `${limits.fiveHour ?? ""}:${limits.weekly ?? ""}`;
  if (!defaultRuntime || defaultRuntime.key !== key) {
    const store = new SubscriptionQuotaStore();
    defaultRuntime = {
      key,
      runtime: { store, limits, now: () => Date.now() },
    };
  }
  return defaultRuntime.runtime;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Reload the newest shared readings before a policy decision. A lookup error
 * is never treated as an empty reading list: log it and reject so callers fail
 * closed rather than spawn on an account another pod may have rested.
 */
export async function refreshQuotaRuntime(runtime: Pick<QuotaRuntime, "refresh" | "log">): Promise<void> {
  if (!runtime.refresh) return;
  try {
    await runtime.refresh();
  } catch (err) {
    runtime.log?.(`quota reading refresh failed: ${errorText(err)}`);
    throw err;
  }
}

/** Apply one reading to the runtime, persist it, and wake waiters when an account stops resting. */
async function ingestQuotaReading(runtime: QuotaRuntime, raw: QuotaReading, refreshFailed: boolean): Promise<boolean> {
  const reading = normalizeQuotaReading(raw);
  if (!reading) return false;
  const nowMs = runtime.now();
  const beforeResting = quotaAccountStatus(runtime.store, reading.account, runtime.limits, nowMs).resting;
  const accepted = runtime.store.ingest(reading, nowMs);
  if (!accepted) return false;
  if (runtime.persist) {
    try {
      await runtime.persist(accepted);
    } catch (err) {
      runtime.log?.(`quota reading persist failed: ${errorText(err)}`);
    }
  }
  const after = quotaAccountStatus(runtime.store, reading.account, runtime.limits, runtime.now());
  // A rest may have been written by another pod after this tick hydrated, so
  // also wake when the refresh that preceded this ingest failed: the accepted
  // below-limit reading is then the newest shared state.
  if ((beforeResting || refreshFailed) && !after.resting && runtime.wakeWaiters) {
    try {
      await runtime.wakeWaiters({ limitNames: quotaRecoveryLimitNames() });
    } catch (err) {
      // Best-effort: a failed wake leaves the row to its due time, but log it
      // so a broken wake query is visible instead of silently waiting for days.
      runtime.log?.(`quota rest waiter wake failed: ${errorText(err)}`);
    }
  }
  return true;
}

export async function ingestQuotaReadings(runtime: QuotaRuntime, readings: readonly QuotaReading[]): Promise<number> {
  if (readings.length === 0) return 0;
  // Refresh from the shared ledger first so beforeResting reflects a rest
  // another pod recorded after this runtime hydrated.
  let refreshFailed = false;
  if (runtime.refresh) {
    try {
      await runtime.refresh();
    } catch (err) {
      refreshFailed = true;
      runtime.log?.(`quota reading refresh failed: ${errorText(err)}; continuing with local readings`);
    }
  }
  let accepted = 0;
  for (const reading of readings) {
    if (await ingestQuotaReading(runtime, reading, refreshFailed)) accepted++;
  }
  return accepted;
}
