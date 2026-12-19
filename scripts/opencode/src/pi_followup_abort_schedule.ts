/**
 * Pacing and deferral schedule for aborted GitHub Pi follow-up recovery
 * (jumi#1357).
 *
 * A freshly discovered source may be checked immediately, and the router
 * starts at most one scheduled candidate check per minute. Deferrals persist
 * the ladder 1m, 2m, 5m, then a 15m cap; a recognized GitHub limit with a
 * longer stated delay wins over the ladder.
 */
import {
  githubRateLimitResetAtMs,
  githubRateLimitRetryAfterMs,
  isGithubRateLimitError,
  isGithubRateLimitWaitError,
} from "./github_rate_limit.ts";

/** Deferral ladder: first through fourth+ deferral. */
export const PI_FOLLOWUP_ABORT_DEFER_DELAYS_MS = [60_000, 120_000, 300_000, 900_000] as const;
/** Cap of the deferral ladder. */
export const PI_FOLLOWUP_ABORT_MAX_DELAY_MS = 900_000;
/** Router-wide pace between scheduled candidate checks. */
export const PI_FOLLOWUP_ABORT_MIN_CHECK_INTERVAL_MS = 60_000;
/** Same pace under the shorter name used by callers/tests. */
export const PI_FOLLOWUP_ABORT_CHECK_INTERVAL_MS = PI_FOLLOWUP_ABORT_MIN_CHECK_INTERVAL_MS;
/** First paced retry for a failed or uncertain durable effect write. */
export const PI_FOLLOWUP_ABORT_WRITE_RETRY_MS = 60_000;
/** Claim lease: a crashed check is retried after this interval. */
export const PI_FOLLOWUP_ABORT_CLAIM_LEASE_MS = 60_000;
/** Secondary GitHub limits without headers ask for at least one minute. */
const GITHUB_RATE_LIMIT_FALLBACK_MS = 60_000;

/** Delay for the next deferral given how many deferrals are already persisted. */
export function piFollowupAbortDeferDelayMs(deferralsAlready: number): number {
  const index = Math.max(0, Math.min(Math.trunc(deferralsAlready), PI_FOLLOWUP_ABORT_DEFER_DELAYS_MS.length - 1));
  return PI_FOLLOWUP_ABORT_DEFER_DELAYS_MS[index] ?? PI_FOLLOWUP_ABORT_MAX_DELAY_MS;
}

/** Due time after one more deferral at `nowMs`. */
export function nextPiFollowupAbortDueMs(nowMs: number, deferralsAlready: number): number {
  return nowMs + piFollowupAbortDeferDelayMs(deferralsAlready);
}

/** Delay for a failed or uncertain durable effect write. */
export function nextPiFollowupAbortWriteRetryMs(nowMs: number, attempts = 1): number {
  const exponent = Math.max(0, Math.min(Math.trunc(attempts) - 1, 10));
  const delay = Math.min(PI_FOLLOWUP_ABORT_WRITE_RETRY_MS * 2 ** exponent, PI_FOLLOWUP_ABORT_MAX_DELAY_MS);
  return nowMs + delay;
}

/** Recognized GitHub rate-limit retry delay in ms, honoring Retry-After/reset. */
export function piFollowupAbortRateLimitDelayMs(err: unknown, nowMs: number): number | undefined {
  if (isGithubRateLimitWaitError(err)) {
    const backoff = Number.isFinite(err.backoffMs) && err.backoffMs > 0 ? err.backoffMs : GITHUB_RATE_LIMIT_FALLBACK_MS;
    const resetDelay =
      typeof err.resetAtMs === "number" && Number.isFinite(err.resetAtMs) && err.resetAtMs > nowMs
        ? err.resetAtMs - nowMs
        : 0;
    const delay = Math.max(backoff, resetDelay);
    return delay > 0 ? delay : GITHUB_RATE_LIMIT_FALLBACK_MS;
  }
  if (!isGithubRateLimitError(err)) return undefined;
  let delay = 0;
  const retry = githubRateLimitRetryAfterMs(err, nowMs);
  if (typeof retry === "number" && Number.isFinite(retry) && retry > 0) delay = Math.max(delay, retry);
  const reset = githubRateLimitResetAtMs(err);
  if (typeof reset === "number" && Number.isFinite(reset) && reset > nowMs) delay = Math.max(delay, reset - nowMs);
  return delay > 0 ? delay : GITHUB_RATE_LIMIT_FALLBACK_MS;
}
