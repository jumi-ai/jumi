/**
 * Monthly USD cap for legacy Claude API-key runners (jumi#1541).
 *
 * Claude Code's final `result` event reports `total_cost_usd`, its own
 * estimate of the session's spend (not the bill). One deployment-wide cap
 * covers every legacy `claude` runner with `auth: api-key` (reviews and
 * worker jobs together) per UTC calendar month. Costs are charged to the
 * run's UTC start month; a resumed session reports cumulative spend, so only
 * the increase over previously reported spend counts and any assumed costs
 * the report covers are replaced exactly once.
 */

import { parsePositiveNumberValue } from "./util/env.ts";

export const MAX_API_KEY_USD_PER_MONTH_ENV = "MAX_API_KEY_USD_PER_MONTH";
/** Assumed cost for an API-key run while no positive reported run cost exists. */
export const DEFAULT_API_KEY_RUN_ASSUMED_USD = 10;

export function resolveApiKeyUsdCap(
  config: { maxApiKeyUsdPerMonth?: number | null } = {},
  env: Record<string, string | undefined> = process.env
): number | null {
  const configured = config.maxApiKeyUsdPerMonth;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) return configured;
  try {
    const raw = env[MAX_API_KEY_USD_PER_MONTH_ENV];
    return raw !== undefined && raw.trim() !== "" ? parsePositiveNumberValue(MAX_API_KEY_USD_PER_MONTH_ENV, raw) : null;
  } catch {
    return null;
  }
}

export interface UtcMonthBounds {
  monthStartMs: number;
  nextMonthStartMs: number;
}

/** The UTC calendar month containing `nowMs`, as [monthStart, nextMonthStart). */
export function utcMonthBounds(nowMs: number): UtcMonthBounds {
  const date = new Date(nowMs);
  const monthStartMs = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  const nextMonthStartMs = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
  return { monthStartMs, nextMonthStartMs };
}

/** True for the legacy Claude runner billed to an API key (the only scoped runner). */
export function isApiKeyClaudeRunner(
  runner: { type?: string | undefined; auth?: string | undefined } | undefined
): boolean {
  return runner?.type === "claude" && runner?.auth === "api-key";
}

export interface ApiKeySpendSnapshot {
  capUsd: number | null;
  monthStartMs: number;
  nextMonthStartMs: number;
  spentUsd: number;
  resting: boolean;
}

export function buildApiKeySpendSnapshot(input: {
  nowMs: number;
  spentUsd: number;
  capUsd: number | null;
}): ApiKeySpendSnapshot {
  const bounds = utcMonthBounds(input.nowMs);
  const spentUsd = Number.isFinite(input.spentUsd) && input.spentUsd > 0 ? input.spentUsd : 0;
  return {
    capUsd: input.capUsd,
    ...bounds,
    spentUsd,
    resting: input.capUsd != null && input.capUsd > 0 && spentUsd >= input.capUsd,
  };
}

export function isApiKeySpendResting(
  runtime: { apiKeySpend?: ApiKeySpendSnapshot | undefined },
  nowMs: number
): boolean {
  const snapshot = runtime.apiKeySpend;
  if (!snapshot || snapshot.capUsd == null || !(snapshot.capUsd > 0)) return false;
  if (nowMs < snapshot.monthStartMs || nowMs >= snapshot.nextMonthStartMs) return false;
  return snapshot.spentUsd >= snapshot.capUsd;
}

/** When resting API-key runners return: the first instant of the next UTC month. */
export function apiKeySpendRestUntilMs(
  runtime: { apiKeySpend?: ApiKeySpendSnapshot | undefined },
  nowMs: number
): number | undefined {
  if (!isApiKeySpendResting(runtime, nowMs)) return undefined;
  return utcMonthBounds(nowMs).nextMonthStartMs;
}

export interface ApiKeySpendMetricsInput {
  monthSpendUsd: number;
  capUsd: number | null;
  resting: boolean;
}

export interface ApiKeySpendView {
  monthStartMs: number;
  monthStart: string;
  monthSpendUsd: number;
  capUsd: number | null;
  resting: boolean;
}

export function buildApiKeySpendView(input: {
  monthStartMs: number;
  spentUsd: number;
  capUsd: number | null;
}): ApiKeySpendView {
  const capUsd = input.capUsd != null && Number.isFinite(input.capUsd) && input.capUsd > 0 ? input.capUsd : null;
  const spent = Number.isFinite(input.spentUsd) && input.spentUsd > 0 ? input.spentUsd : 0;
  return {
    monthStartMs: input.monthStartMs,
    monthStart: new Date(input.monthStartMs).toISOString(),
    monthSpendUsd: spent,
    capUsd,
    resting: capUsd != null && spent >= capUsd,
  };
}

export function sanitizeApiKeySpendView(value: unknown): ApiKeySpendView | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const rec = value as Record<string, unknown>;
  const monthSpendUsd = rec.monthSpendUsd;
  const monthStartMs = rec.monthStartMs;
  if (typeof monthSpendUsd !== "number" || !Number.isFinite(monthSpendUsd) || monthSpendUsd < 0) return undefined;
  if (typeof monthStartMs !== "number" || !Number.isFinite(monthStartMs) || monthStartMs <= 0) return undefined;
  let capUsd: number | null = null;
  if (rec.capUsd !== null && rec.capUsd !== undefined) {
    if (typeof rec.capUsd !== "number" || !Number.isFinite(rec.capUsd) || rec.capUsd < 0) return undefined;
    capUsd = rec.capUsd;
  }
  const resting = rec.resting === true && capUsd != null && capUsd > 0 && monthSpendUsd >= capUsd;
  return {
    monthStartMs,
    monthStart: new Date(monthStartMs).toISOString(),
    monthSpendUsd,
    capUsd,
    resting,
  };
}

/** Prometheus lines for the current UTC month's API-key spend cap. */
export function renderApiKeySpendMetrics(input: ApiKeySpendMetricsInput): string {
  const spend = Number.isFinite(input.monthSpendUsd) && input.monthSpendUsd > 0 ? input.monthSpendUsd : 0;
  const cap = input.capUsd != null && Number.isFinite(input.capUsd) && input.capUsd > 0 ? input.capUsd : 0;
  return [
    "# HELP jumi_api_key_spend_usd Estimated Claude API-key spend charged to the current UTC month (ledger)",
    "# TYPE jumi_api_key_spend_usd gauge",
    `jumi_api_key_spend_usd ${spend}`,
    "# HELP jumi_api_key_spend_cap_usd Configured MAX_API_KEY_USD_PER_MONTH cap (0 when unset)",
    "# TYPE jumi_api_key_spend_cap_usd gauge",
    `jumi_api_key_spend_cap_usd ${cap}`,
    "# HELP jumi_api_key_resting Whether legacy Claude API-key runners rest at the monthly spend cap (1 = resting)",
    "# TYPE jumi_api_key_resting gauge",
    `jumi_api_key_resting ${input.resting ? 1 : 0}`,
    "",
  ].join("\n");
}
