/**
 * Board runner-state projection of shared subscription quota readings
 * (jumi#1540). Every account reports its newest percentage per window, the
 * window reset, the configured limit and whether it is resting.
 */

import {
  type QuotaAccountStatus,
  type QuotaPercentLimits,
  type QuotaReading,
  type QuotaWindow,
  quotaAccountStatuses,
  SubscriptionQuotaStore,
} from "./subscription_quota.ts";

interface BoardQuotaWindow {
  window: QuotaWindow;
  percent?: number;
  resetAtMs?: number;
  resetAt?: string;
  observedAtMs?: number;
  limitPercent?: number;
  overLimit: boolean;
  expired: boolean;
}

export interface BoardQuotaAccount {
  account: "claude" | "codex";
  resting: boolean;
  restUntilMs?: number;
  restUntil?: string;
  windows: BoardQuotaWindow[];
}

function statusToAccount(status: QuotaAccountStatus): BoardQuotaAccount {
  const windows: BoardQuotaWindow[] = (["5h", "weekly"] as const).map((window) => {
    const entry = status.windows[window];
    return {
      window,
      ...(entry.percent !== undefined ? { percent: entry.percent } : {}),
      ...(entry.resetAtMs !== undefined
        ? { resetAtMs: entry.resetAtMs, resetAt: new Date(entry.resetAtMs).toISOString() }
        : {}),
      ...(entry.observedAtMs !== undefined ? { observedAtMs: entry.observedAtMs } : {}),
      ...(entry.limitPercent !== undefined ? { limitPercent: entry.limitPercent } : {}),
      overLimit: entry.overLimit,
      expired: entry.expired,
    };
  });
  return {
    account: status.account,
    resting: status.resting,
    ...(status.restUntilMs !== undefined
      ? { restUntilMs: status.restUntilMs, restUntil: new Date(status.restUntilMs).toISOString() }
      : {}),
    windows,
  };
}

export function buildBoardQuotaAccounts(
  readings: readonly QuotaReading[],
  limits: QuotaPercentLimits,
  nowMs = Date.now()
): BoardQuotaAccount[] {
  const store = new SubscriptionQuotaStore();
  for (const reading of readings) store.restore(reading);
  return quotaAccountStatuses(store, limits, nowMs).map(statusToAccount);
}

function numberOrUndefined(value: unknown, min = 0): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) return undefined;
  return value;
}

/** Validate a peer's quota accounts; unknown fields are dropped, never thrown. */
export function sanitizeBoardQuotaAccounts(value: unknown, nowMs = Date.now()): BoardQuotaAccount[] {
  if (!Array.isArray(value)) return [];
  const out: BoardQuotaAccount[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const account = rec.account === "claude" || rec.account === "codex" ? rec.account : undefined;
    if (!account) continue;
    const windows: BoardQuotaWindow[] = [];
    if (Array.isArray(rec.windows)) {
      for (const rawWindow of rec.windows) {
        if (!rawWindow || typeof rawWindow !== "object" || Array.isArray(rawWindow)) continue;
        const win = rawWindow as Record<string, unknown>;
        if (win.window !== "5h" && win.window !== "weekly") continue;
        const resetAtMs = numberOrUndefined(win.resetAtMs, 1);
        const percent = numberOrUndefined(win.percent, 0);
        windows.push({
          window: win.window,
          ...(percent !== undefined && percent <= 100 ? { percent } : {}),
          ...(resetAtMs !== undefined && resetAtMs > nowMs
            ? { resetAtMs, resetAt: new Date(resetAtMs).toISOString() }
            : {}),
          ...(numberOrUndefined(win.observedAtMs, 1) !== undefined
            ? { observedAtMs: numberOrUndefined(win.observedAtMs, 1) }
            : {}),
          ...(numberOrUndefined(win.limitPercent, 1) !== undefined
            ? { limitPercent: numberOrUndefined(win.limitPercent, 1) }
            : {}),
          overLimit: win.overLimit === true,
          expired: win.expired === true,
        });
      }
    }
    const restUntilMs = numberOrUndefined(rec.restUntilMs, 1);
    const resting = rec.resting === true && restUntilMs !== undefined && restUntilMs > nowMs;
    out.push({
      account,
      resting,
      ...(resting && restUntilMs !== undefined ? { restUntilMs, restUntil: new Date(restUntilMs).toISOString() } : {}),
      windows,
    });
  }
  out.sort((a, b) => a.account.localeCompare(b.account));
  return out;
}
