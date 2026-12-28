/**
 * GitHub API rate-limit wait.
 *
 * A GitHub rate-limit response is a temporary wait, not a job failure:
 * primary limits (`403`/`429` with `x-ratelimit-remaining: 0`) wait until the
 * `x-ratelimit-reset` epoch, secondary limits (`403`/`429` with a rate-limit
 * message and/or `retry-after`) wait until `retry-after` or back off on a
 * bounded budget. A real `403` (permissions, App not installed, Actions
 * disabled) carries neither signal and behaves as it does today.
 *
 * Upstream shape (https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api):
 * primary limit -> `403`/`429` with `x-ratelimit-remaining: 0`, retry after
 * `x-ratelimit-reset` (UTC epoch seconds); secondary limit -> `403`/`429`
 * with a message indicating a secondary limit, `retry-after` when present,
 * otherwise wait at least one minute with exponential backoff.
 *
 * Leaf module: no imports from job or forge code so every worker and the
 * ledger can depend on it without a cycle.
 */

export const GITHUB_RATE_LIMIT_WAIT_PREFIX = "github-rate-limit-wait:";

/** Terminal reason when the wait budget runs out. Starts with `stuck:` so the
 * board keeps it as an `implement-latch` sit (stuck kick) for worker jobs and
 * as a kickable requeue for review jobs; it names the rate limit so the
 * operator can tell it apart from quota. */
export const GITHUB_RATE_LIMIT_EXHAUSTED_REASON = "stuck: GitHub rate limit wait exhausted";

/** Total waiting budget from the first hit, like the CI-lookup (10m) and
 * quota (30h) waits. Covers a primary window (about an hour) with room for a
 * secondary retry ladder. */
export const GITHUB_RATE_LIMIT_WAIT_BUDGET_MS = 60 * 60 * 1000;
const GITHUB_RATE_LIMIT_WAIT_MAX_ATTEMPTS = 24;

/** Single-wait bounds. No 1h floor like quota: a reset seconds away waits seconds. */
const GITHUB_RATE_LIMIT_WAIT_MIN_MS = 5_000;
const GITHUB_RATE_LIMIT_WAIT_MAX_MS = 60 * 60 * 1000;

/** Ladder when no reset is stated (secondary without headers): at least one
 * minute first (per upstream), then exponential, capped. */
const GITHUB_RATE_LIMIT_BACKOFF_LADDER_MS = [60_000, 120_000, 300_000, 600_000] as const;

export interface GithubRateLimitHeaders {
  remaining?: string | undefined;
  used?: string | undefined;
  limit?: string | undefined;
  reset?: string | undefined;
  resource?: string | undefined;
  retryAfter?: string | undefined;
}

export interface GithubRateLimitInfo {
  status: number;
  remaining?: string | undefined;
  resetAtMs?: number | undefined;
  retryAfterMs?: number | undefined;
  isRateLimit: boolean;
}

function parseEpochSecondsToMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  // `x-ratelimit-reset` is UTC epoch seconds; guard against ms values.
  if (n > 1e12) return undefined;
  if (n > 1e10) return n;
  return n * 1000;
}

function parseRetryAfterToMs(value: string | undefined, nowMs = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && trimmed.match(/^[0-9]+(?:\.[0-9]+)?$/)) {
    if (seconds <= 0) return undefined;
    if (seconds > 1e10) return undefined;
    return seconds * 1000;
  }
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) return Math.max(0, at - nowMs);
  return undefined;
}

/**
 * Parse a raw `Retry-After` header value (delta-seconds or HTTP-date) to a
 * delay, or undefined when missing/invalid. Unlike the rate-limit info
 * reader this never derives a delay from `x-ratelimit-reset`.
 */
export function parseGithubRetryAfterMs(value: string | undefined, nowMs?: number): number | undefined {
  return parseRetryAfterToMs(value, nowMs ?? Date.now());
}

export function normalizeGithubRateLimitHeaders(
  headers?: Headers | Record<string, string | string[] | undefined | null> | undefined
): GithubRateLimitHeaders {
  if (!headers) return {};
  const get = (name: string): string | undefined => {
    if (typeof (headers as Headers).get === "function") {
      const value = (headers as Headers).get(name);
      return typeof value === "string" ? value : undefined;
    }
    const rec = headers as Record<string, string | string[] | undefined | null>;
    for (const key of Object.keys(rec)) {
      if (key.toLowerCase() === name) {
        const value = rec[key];
        if (Array.isArray(value)) return value[0] ?? undefined;
        return value ?? undefined;
      }
    }
    return undefined;
  };
  const entries: Array<[keyof GithubRateLimitHeaders, string]> = [
    ["remaining", "x-ratelimit-remaining"],
    ["used", "x-ratelimit-used"],
    ["limit", "x-ratelimit-limit"],
    ["reset", "x-ratelimit-reset"],
    ["resource", "x-ratelimit-resource"],
    ["retryAfter", "retry-after"],
  ];
  const out: GithubRateLimitHeaders = {};
  for (const [field, header] of entries) {
    const value = get(header);
    if (value !== undefined) out[field] = value;
  }
  return out;
}

const RATE_LIMIT_MESSAGE_RE = /rate[\s_-]*limit|secondary|abuse/i;

export function isRateLimitBodyText(body: string | null | undefined): boolean {
  if (!body) return false;
  return RATE_LIMIT_MESSAGE_RE.test(body);
}

/**
 * Pure detection from status, headers, and body. Gitea behaviour stays
 * unchanged because callers only invoke this for GitHub errors (message
 * starts with `GitHub API` / `GitHub attachment` / `GitHub GraphQL`).
 */
function isGithubRateLimitResponse(input: {
  status: number;
  headers?: GithubRateLimitHeaders | undefined;
  body?: string | null | undefined;
}): boolean {
  if (input.status !== 403 && input.status !== 429) return false;
  const remainingZero = (input.headers?.remaining ?? "").trim() === "0";
  if (remainingZero) return true;
  const retryAfterMs = parseRetryAfterToMs(input.headers?.retryAfter);
  if (retryAfterMs != null) return true;
  if (isRateLimitBodyText(input.body)) return true;
  return false;
}

export function githubRateLimitInfoFromParts(input: {
  status: number;
  headers?: GithubRateLimitHeaders | undefined;
  body?: string | null | undefined;
  nowMs?: number;
}): GithubRateLimitInfo {
  const nowMs = input.nowMs ?? Date.now();
  const resetAtMs = parseEpochSecondsToMs(input.headers?.reset);
  const retryAfterMs =
    parseRetryAfterToMs(input.headers?.retryAfter) ?? (resetAtMs != null ? Math.max(0, resetAtMs - nowMs) : undefined);
  return {
    status: input.status,
    ...(input.headers?.remaining !== undefined ? { remaining: input.headers.remaining } : {}),
    ...(resetAtMs != null ? { resetAtMs } : {}),
    ...(retryAfterMs != null ? { retryAfterMs } : {}),
    isRateLimit: isGithubRateLimitResponse({ status: input.status, headers: input.headers, body: input.body }),
  };
}

type RateLimitErrorShape = {
  githubRateLimit?: Partial<GithubRateLimitInfo> | undefined;
  githubRateStatus?: unknown;
  status?: unknown;
};

/**
 * Whether this thrown error is a GitHub rate limit (not a real 403).
 * Reads the structured attachment the GitHub client sets; falls back to the
 * message for GraphQL errors and secondary responses without headers.
 * Gitea errors (`Gitea API ...`) never match: the prefix check requires GitHub.
 */
export function isGithubRateLimitError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof GithubRateLimitWaitError) return false;
  const shaped = err as RateLimitErrorShape;
  // Gitea behaviour stays unchanged: only GitHub errors ever count, even when
  // structured metadata is present.
  if (err instanceof Error) {
    if (err.message.startsWith("Gitea API") || err.message.startsWith("Gitea attachment")) return false;
  }
  if (shaped.githubRateLimit?.isRateLimit === true) return true;
  // An explicit non-rate-limit attachment from the client wins over the message fallback.
  if (shaped.githubRateLimit && shaped.githubRateLimit.isRateLimit === false) return false;
  if (
    typeof shaped.githubRateStatus === "number" &&
    shaped.githubRateStatus !== 403 &&
    shaped.githubRateStatus !== 429
  ) {
    return false;
  }
  if (!(err instanceof Error)) return false;
  const message = err.message;
  if (
    !message.startsWith("GitHub API") &&
    !message.startsWith("GitHub attachment") &&
    !message.startsWith("GitHub GraphQL")
  ) {
    return false;
  }
  const statusMatch = /→\s*(\d+)\s*:/.exec(message);
  const status =
    statusMatch?.[1] !== undefined
      ? Number(statusMatch[1])
      : typeof shaped.githubRateStatus === "number"
        ? shaped.githubRateStatus
        : typeof shaped.status === "number"
          ? shaped.status
          : undefined;
  if (status !== 403 && status !== 429) return false;
  const attached = shaped.githubRateLimit as { retryAfterMs?: unknown; remaining?: unknown } | undefined;
  if (typeof attached?.remaining === "string" && attached.remaining.trim() === "0") return true;
  if (typeof attached?.retryAfterMs === "number" && Number.isFinite(attached.retryAfterMs)) return true;
  return isRateLimitBodyText(message);
}

/** Reset epoch (ms) attached to this rate-limit error, if the headers stated one. */
export function githubRateLimitResetAtMs(err: unknown): number | undefined {
  const shaped = err as RateLimitErrorShape;
  const reset = shaped.githubRateLimit?.resetAtMs;
  if (typeof reset === "number" && Number.isFinite(reset)) return reset;
  // A pre-classified wait error carries the reset it already decided on, so
  // a visibility wait continuing past it keeps the stated retry/reset wait.
  const direct = (err as { resetAtMs?: unknown } | null)?.resetAtMs;
  return err instanceof GithubRateLimitWaitError && typeof direct === "number" && Number.isFinite(direct)
    ? direct
    : undefined;
}

/** Retry-after delay (ms) attached to this rate-limit error, if present. */
export function githubRateLimitRetryAfterMs(err: unknown, nowMs = Date.now()): number | undefined {
  const shaped = err as RateLimitErrorShape;
  const retry = shaped.githubRateLimit?.retryAfterMs;
  if (typeof retry === "number" && Number.isFinite(retry) && retry > 0) return retry;
  const reset = githubRateLimitResetAtMs(err);
  if (reset != null) return Math.max(0, reset - nowMs);
  return undefined;
}

export function isGithubRateLimitWaitMarker(error: string | null | undefined): boolean {
  return Boolean(error?.startsWith(GITHUB_RATE_LIMIT_WAIT_PREFIX));
}

function parseGithubRateLimitMarker(
  error: string | null | undefined
): { count: number; firstHitAt: number; resetAtMs?: number } | undefined {
  if (!isGithubRateLimitWaitMarker(error) || !error) return undefined;
  const parts = error.slice(GITHUB_RATE_LIMIT_WAIT_PREFIX.length).split(":");
  const count = Number(parts[0]);
  const firstHitAt = Number(parts[1]);
  if (!Number.isFinite(count) || count < 1 || !Number.isFinite(firstHitAt)) return undefined;
  const resetRaw = parts[2];
  const resetAtMs = resetRaw == null || resetRaw === "" || resetRaw === "-" ? undefined : Number(resetRaw);
  if (resetAtMs !== undefined && !Number.isFinite(resetAtMs)) return undefined;
  return resetAtMs !== undefined ? { count, firstHitAt, resetAtMs } : { count, firstHitAt };
}

export function encodeGithubRateLimitMarker(count: number, firstHitAt: number, resetAtMs?: number): string {
  if (resetAtMs != null && Number.isFinite(resetAtMs)) {
    return `${GITHUB_RATE_LIMIT_WAIT_PREFIX}${count}:${firstHitAt}:${Math.trunc(resetAtMs)}`;
  }
  return `${GITHUB_RATE_LIMIT_WAIT_PREFIX}${count}:${firstHitAt}:-`;
}

function clampGithubRateLimitWaitMs(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return GITHUB_RATE_LIMIT_WAIT_MIN_MS;
  return Math.min(GITHUB_RATE_LIMIT_WAIT_MAX_MS, Math.max(GITHUB_RATE_LIMIT_WAIT_MIN_MS, ms));
}

function ladderBackoffMs(count: number): number {
  const index = Math.min(Math.max(count, 1), GITHUB_RATE_LIMIT_BACKOFF_LADDER_MS.length) - 1;
  return GITHUB_RATE_LIMIT_BACKOFF_LADDER_MS[index] ?? 600_000;
}

function githubRateLimitJitterMs(delayMs: number, random: () => number = Math.random): number {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return 0;
  const n = random();
  if (!Number.isFinite(n)) return 0;
  return Math.floor(delayMs * 0.1 * Math.min(1, Math.max(0, n)));
}

export type GithubRateLimitDecision =
  | {
      action: "requeue";
      count: number;
      firstHitAt: number;
      backoffMs: number;
      marker: string;
      resetAtMs?: number;
      budgetRemainingMs: number;
    }
  | { action: "exhaust"; reason: string };

export interface GithubRateLimitRetryState {
  count: number;
  firstHitAt: number;
  resetAtMs?: number | undefined;
}

export function decideGithubRateLimitRetry(
  prevError: string | null | undefined,
  nowMs: number,
  waitMs?: number,
  resetAtMs?: number,
  random: () => number = Math.random
): GithubRateLimitDecision {
  const parsed = parseGithubRateLimitMarker(prevError);
  return decideGithubRateLimitRetryFromState(
    parsed
      ? {
          count: parsed.count,
          firstHitAt: parsed.firstHitAt,
          ...(parsed.resetAtMs !== undefined ? { resetAtMs: parsed.resetAtMs } : {}),
        }
      : undefined,
    nowMs,
    waitMs,
    resetAtMs,
    random
  );
}

export function decideGithubRateLimitRetryFromState(
  prev: GithubRateLimitRetryState | undefined,
  nowMs: number,
  waitMs?: number,
  resetAtMs?: number,
  random: () => number = Math.random
): GithubRateLimitDecision {
  const count = (prev?.count ?? 0) + 1;
  // The attempt cap always bounds stated-reset waits too, so a job that
  // keeps hitting the limit still gives up eventually with the rate-limit
  // reason. There is no env knob for this bound.
  if (count >= GITHUB_RATE_LIMIT_WAIT_MAX_ATTEMPTS) {
    return { action: "exhaust", reason: GITHUB_RATE_LIMIT_EXHAUSTED_REASON };
  }
  const prevReset = prev?.resetAtMs;
  const prevFinished = prevReset != null && Number.isFinite(prevReset) && nowMs >= prevReset;
  // A hit after a finished wait (the stored reset has passed) is not the
  // same wait continuing: the budget window restarts here. Stated waits
  // never counted against the budget, so dropping the finished stated
  // interval is exact, not a reset of unstated backoff.
  const effectiveFirstHitAt = prev == null ? nowMs : prevFinished ? nowMs : prev.firstHitAt;
  const hasStated =
    (waitMs != null && Number.isFinite(waitMs) && waitMs > 0) ||
    (resetAtMs != null && Number.isFinite(resetAtMs) && resetAtMs > nowMs);
  if (hasStated) {
    // Time spent waiting for a reset or `retry-after` GitHub actually stated
    // does not count against the budget: only the attempt cap applies, and
    // the single-wait clamp (not the budget remainder) bounds this wait.
    const base = waitMs != null && Number.isFinite(waitMs) && waitMs > 0 ? waitMs : (resetAtMs as number) - nowMs;
    const backoff = clampGithubRateLimitWaitMs(base) + githubRateLimitJitterMs(base, random);
    const newReset =
      resetAtMs != null && Number.isFinite(resetAtMs) && resetAtMs > nowMs
        ? Math.trunc(resetAtMs)
        : waitMs != null && Number.isFinite(waitMs) && waitMs > 0
          ? Math.trunc(nowMs + waitMs)
          : prevFinished
            ? undefined
            : prevReset;
    const elapsed = Math.max(0, nowMs - effectiveFirstHitAt);
    const budgetRemainingMs = Math.max(0, GITHUB_RATE_LIMIT_WAIT_BUDGET_MS - elapsed);
    return {
      action: "requeue",
      count,
      firstHitAt: effectiveFirstHitAt,
      backoffMs: backoff,
      marker: encodeGithubRateLimitMarker(count, effectiveFirstHitAt, newReset),
      ...(newReset != null && Number.isFinite(newReset) ? { resetAtMs: newReset } : {}),
      budgetRemainingMs,
    };
  }
  // No stated reset and no `retry-after`: the bounded ladder budget applies.
  const elapsed = nowMs - effectiveFirstHitAt;
  if (elapsed >= GITHUB_RATE_LIMIT_WAIT_BUDGET_MS) {
    return { action: "exhaust", reason: GITHUB_RATE_LIMIT_EXHAUSTED_REASON };
  }
  const ladder = ladderBackoffMs(count);
  const backoff = ladder + githubRateLimitJitterMs(ladder, random);
  const budgetRemainingMs = Math.max(0, GITHUB_RATE_LIMIT_WAIT_BUDGET_MS - elapsed);
  // Never overshoot the budget in one unstated wait: cap, and the next hit exhausts.
  const capped = Math.min(backoff, Math.max(GITHUB_RATE_LIMIT_WAIT_MIN_MS, budgetRemainingMs));
  const carriedReset = prevFinished ? undefined : prevReset;
  return {
    action: "requeue",
    count,
    firstHitAt: effectiveFirstHitAt,
    backoffMs: capped,
    marker: encodeGithubRateLimitMarker(count, effectiveFirstHitAt, carriedReset),
    ...(carriedReset != null && Number.isFinite(carriedReset) ? { resetAtMs: carriedReset } : {}),
    budgetRemainingMs,
  };
}

export class GithubRateLimitWaitError extends Error {
  readonly backoffMs: number;
  readonly marker: string;
  readonly count: number;
  readonly firstHitAt: number;
  readonly resetAtMs?: number;
  readonly budgetRemainingMs: number;

  constructor(decision: Extract<GithubRateLimitDecision, { action: "requeue" }>) {
    super("github rate limit wait");
    this.name = "GithubRateLimitWaitError";
    this.backoffMs = decision.backoffMs;
    this.marker = decision.marker;
    this.count = decision.count;
    this.firstHitAt = decision.firstHitAt;
    if (decision.resetAtMs != null) this.resetAtMs = decision.resetAtMs;
    this.budgetRemainingMs = decision.budgetRemainingMs;
  }
}

export function isGithubRateLimitWaitError(err: unknown): err is GithubRateLimitWaitError {
  return err instanceof GithubRateLimitWaitError;
}

/**
 * Delay a stated GitHub rate limit asks for, if any: the latest stated
 * deadline wins — the larger of `Retry-After` and `x-ratelimit-reset`,
 * even beyond a caller's backoff cap — for a rate-limit error; the
 * decided wait (backoff vs reset) for a pre-classified wait error. A
 * secondary limit without headers waits at least one minute. Non-
 * rate-limit errors (including ordinary GitHub errors that merely carry
 * `x-ratelimit-reset`, and Gitea errors) return undefined.
 */
export function githubRateLimitDelayMs(err: unknown, nowMs: number): number | undefined {
  if (err instanceof GithubRateLimitWaitError) {
    const resetDelay = err.resetAtMs != null ? Math.max(0, err.resetAtMs - nowMs) : 0;
    const wait = Math.max(Number.isFinite(err.backoffMs) ? err.backoffMs : 0, resetDelay);
    return wait > 0 ? wait : undefined;
  }
  if (!isGithubRateLimitError(err)) return undefined;
  const retryAfter = (err as RateLimitErrorShape).githubRateLimit?.retryAfterMs;
  const reset = githubRateLimitResetAtMs(err);
  const resetDelay = reset !== undefined ? Math.max(0, reset - nowMs) : 0;
  const stated = Math.max(
    typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 0,
    resetDelay
  );
  if (stated > 0) return stated;
  // Secondary limits without headers: upstream asks for at least one minute.
  return 60_000;
}

/**
 * Throw a `GithubRateLimitWaitError` when `err` is a GitHub rate limit and
 * budget remains; return the exhaust reason when the budget ran out so the
 * caller settles with a rate-limit reason. Non-rate-limit errors return
 * undefined and the caller keeps today's behaviour.
 */
export function throwIfGithubRateLimitWait(input: {
  err: unknown;
  previousError?: string | null | undefined;
  nowMs?: number;
  random?: () => number;
}): string | undefined {
  if (!isGithubRateLimitError(input.err)) return undefined;
  if (input.err instanceof GithubRateLimitWaitError) throw input.err;
  const nowMs = input.nowMs ?? Date.now();
  const waitMs = githubRateLimitRetryAfterMs(input.err, nowMs);
  const resetAtMs = githubRateLimitResetAtMs(input.err);
  const decision = decideGithubRateLimitRetry(input.previousError, nowMs, waitMs, resetAtMs, input.random);
  if (decision.action === "exhaust") return decision.reason;
  throw new GithubRateLimitWaitError(decision);
}

export function githubRateLimitMarkerResetAtMs(marker: string | null | undefined): number | undefined {
  return parseGithubRateLimitMarker(marker)?.resetAtMs;
}

export function describeGithubRateLimitWait(marker: string | null | undefined, nowMs = Date.now()): string {
  const parsed = parseGithubRateLimitMarker(marker);
  if (!parsed) return "waiting on GitHub rate limit";
  const reset = parsed.resetAtMs;
  if (reset != null && Number.isFinite(reset) && reset > nowMs) {
    return `waiting on GitHub rate limit (reset at ${new Date(reset).toISOString()})`;
  }
  if (reset != null && Number.isFinite(reset)) {
    return `waiting on GitHub rate limit (reset was ${new Date(reset).toISOString()})`;
  }
  return "waiting on GitHub rate limit";
}

/** Attach rate-limit metadata to a forged error (client + tests share the shape). */
export function attachGithubRateLimitInfo(err: Error, info: GithubRateLimitInfo): Error {
  (err as Error & { githubRateLimit?: GithubRateLimitInfo; githubRateStatus?: number }).githubRateLimit = info;
  (err as Error & { githubRateLimit?: GithubRateLimitInfo; githubRateStatus?: number }).githubRateStatus = info.status;
  return err;
}
