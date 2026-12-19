/**
 * Shared bounded-retry ladder for durable Pi worker markers.
 *
 * Two Pi ticks requeue the same row on a short ladder when a forge read
 * cannot decide yet (`pi_conflict_retry.ts`, `pi_fresh_pr_admission.ts`).
 * The marker (`<prefix><count>:<firstHitAt>[:<suffix>]`) lives in
 * `row.error`, so the budget survives worker and control restarts and
 * repeated wakes coalesce onto the single row. This module owns the
 * codec, the backoff table, and the count/budget decision; each caller
 * keeps its own prefix, decision wrapper, and error subclass so the
 * tick handlers stay distinct.
 */

/** One ladder for every Pi bounded retry: five attempts inside 30 minutes. */
const BOUNDED_PI_RETRY_MAX_ATTEMPTS = 5;
const BOUNDED_PI_RETRY_BUDGET_MS = 30 * 60 * 1000;
const BOUNDED_PI_RETRY_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000, 120_000] as const;

export interface BoundedRetryLadderConfig {
  prefix: string;
  maxAttempts: number;
  budgetMs: number;
  backoffMs: readonly number[];
}

/** The shared ladder shape for one marker prefix. */
export function boundedPiRetryConfig(prefix: string): BoundedRetryLadderConfig {
  return {
    prefix,
    maxAttempts: BOUNDED_PI_RETRY_MAX_ATTEMPTS,
    budgetMs: BOUNDED_PI_RETRY_BUDGET_MS,
    backoffMs: BOUNDED_PI_RETRY_BACKOFF_MS,
  };
}

export interface BoundedRetryMarker {
  count: number;
  firstHitAt: number;
  suffix?: string;
}

export type BoundedRetryDecision =
  | { action: "requeue"; count: number; firstHitAt: number; backoffMs: number; marker: string }
  | { action: "exhaust"; count: number; firstHitAt: number };

export function isBoundedRetryMarker(error: string | null | undefined, prefix: string): boolean {
  return typeof error === "string" && error.startsWith(prefix);
}

export function parseBoundedRetryMarker(
  error: string | null | undefined,
  prefix: string
): BoundedRetryMarker | undefined {
  if (!isBoundedRetryMarker(error, prefix) || !error) return undefined;
  const parts = error.slice(prefix.length).split(":");
  const count = Number(parts[0]);
  const firstHitAt = Number(parts[1]);
  if (!Number.isFinite(count) || count < 1 || !Number.isFinite(firstHitAt)) return undefined;
  const suffix = parts[2]?.trim() ? parts[2]!.trim() : undefined;
  return suffix ? { count, firstHitAt, suffix } : { count, firstHitAt };
}

function encodeBoundedRetryMarker(prefix: string, count: number, firstHitAt: number, suffix?: string): string {
  const trimmed = suffix?.trim();
  return trimmed ? `${prefix}${count}:${firstHitAt}:${trimmed}` : `${prefix}${count}:${firstHitAt}`;
}

function boundedRetryBackoffMs(backoffs: readonly number[], count: number): number {
  const index = Math.min(Math.max(count, 1), backoffs.length) - 1;
  return backoffs[index] ?? 60_000;
}

/**
 * Advance the ladder one step from the previous marker. `suffix` is the
 * caller-normalized extra marker segment (already trimmed/sliced); when
 * omitted, the previous marker's suffix carries over.
 */
export function decideBoundedRetry(
  config: BoundedRetryLadderConfig,
  prevError: string | null | undefined,
  nowMs: number,
  suffix?: string
): BoundedRetryDecision {
  const prev = parseBoundedRetryMarker(prevError, config.prefix);
  const count = (prev?.count ?? 0) + 1;
  const firstHitAt = prev?.firstHitAt ?? nowMs;
  if (count >= config.maxAttempts || nowMs - firstHitAt >= config.budgetMs) {
    return { action: "exhaust", count, firstHitAt };
  }
  const markerSuffix = suffix?.trim() ? suffix.trim() : prev?.suffix;
  return {
    action: "requeue",
    count,
    firstHitAt,
    backoffMs: boundedRetryBackoffMs(config.backoffMs, count),
    marker: encodeBoundedRetryMarker(config.prefix, count, firstHitAt, markerSuffix),
  };
}

/**
 * Base for the per-tick retry errors. Subclasses keep their own names and
 * `instanceof` checks so each tick handler matches only its ladder; the
 * fields and construction live here once.
 */
export class BoundedPiRetryError extends Error {
  readonly backoffMs: number;
  readonly marker: string;
  readonly count: number;
  readonly firstHitAt: number;

  constructor(name: string, message: string, decision: Extract<BoundedRetryDecision, { action: "requeue" }>) {
    super(message);
    this.name = name;
    this.backoffMs = decision.backoffMs;
    this.marker = decision.marker;
    this.count = decision.count;
    this.firstHitAt = decision.firstHitAt;
  }
}
