/**
 * Durable retry for Pi conflict jobs whose target branch moved mid-attempt
 * (jumi#1096).
 *
 * A clean resolution validated against the pinned base stays valid when the
 * target advances. The stale attempt must not push partial work: it throws
 * `PiConflictBaseMovedError` so the worker tick requeues the same row on a
 * bounded ladder. The marker (`pi-conflict-base-moved:`) is a backoff
 * marker like `infra-retry:`/`quota-wait:` so the obligation survives worker
 * and control restarts, coalesces repeated wakes on the single row, and
 * surfaces a distinct reason with an operator action after exhaustion. The
 * next attempt re-reads the live forge pair, so it always prefers the newest
 * observed head/base; when that pair is already clean the attempt settles
 * `up-to-date` without spending a model attempt. No scan of open PRs.
 */

import type { PiAttemptStamp } from "./pi_attempt.ts";
import {
  BoundedPiRetryError,
  boundedPiRetryConfig,
  decideBoundedRetry,
  isBoundedRetryMarker,
  parseBoundedRetryMarker,
} from "./pi_bounded_retry.ts";

export const PI_CONFLICT_BASE_MOVED_PREFIX = "pi-conflict-base-moved:";

const PI_CONFLICT_BASE_MOVED_LADDER = boundedPiRetryConfig(PI_CONFLICT_BASE_MOVED_PREFIX);

/** Bounded ladder: a handful of fast retries, well inside a single shift. */
export const PI_CONFLICT_BASE_MOVED_MAX_ATTEMPTS = PI_CONFLICT_BASE_MOVED_LADDER.maxAttempts;

export function isPiConflictBaseMovedMarker(error: string | null | undefined): boolean {
  return isBoundedRetryMarker(error, PI_CONFLICT_BASE_MOVED_PREFIX);
}

interface PiConflictBaseMovedMarker {
  count: number;
  firstHitAt: number;
  latestBaseSha?: string;
}

function parsePiConflictBaseMovedMarker(error: string | null | undefined): PiConflictBaseMovedMarker | undefined {
  const parsed = parseBoundedRetryMarker(error, PI_CONFLICT_BASE_MOVED_PREFIX);
  if (!parsed) return undefined;
  return parsed.suffix
    ? { count: parsed.count, firstHitAt: parsed.firstHitAt, latestBaseSha: parsed.suffix }
    : { count: parsed.count, firstHitAt: parsed.firstHitAt };
}

/** Distinct stale-attempt reason. Always starts with the same prefix so the board can filter it. */
export function piConflictBaseMovedMessage(opts: {
  defaultBranch: string;
  pinnedBaseSha: string;
  latestBaseSha: string;
}): string {
  const pinned = opts.pinnedBaseSha.slice(0, 12);
  const latest = opts.latestBaseSha.slice(0, 12);
  return (
    `pi conflict base moved: base ${opts.defaultBranch} advanced from ${pinned} to ${latest} during the attempt; ` +
    `the validated resolution was kept and nothing partial was pushed`
  );
}

export function piConflictBaseMovedExhaustedReason(opts: {
  defaultBranch: string;
  attempts: number;
  latestBaseSha?: string;
}): string {
  const suffix = opts.latestBaseSha?.trim() ? ` (latest base ${opts.latestBaseSha.trim().slice(0, 12)})` : "";
  return (
    `pi conflict base moved: base ${opts.defaultBranch} kept advancing beyond the retry budget ` +
    `(${opts.attempts} attempts)${suffix}; run a stuck kick or requeue from the board to retry`
  );
}

export type PiConflictBaseMovedDecision =
  | {
      action: "requeue";
      count: number;
      firstHitAt: number;
      backoffMs: number;
      marker: string;
      latestBaseSha?: string;
    }
  | { action: "exhaust"; reason: string };

export function decidePiConflictBaseMovedRetry(
  prevError: string | null | undefined,
  nowMs: number,
  latestBaseSha?: string
): PiConflictBaseMovedDecision {
  const prev = parsePiConflictBaseMovedMarker(prevError);
  const latest = latestBaseSha?.trim() ? latestBaseSha.trim().slice(0, 40) : prev?.latestBaseSha;
  const decision = decideBoundedRetry(PI_CONFLICT_BASE_MOVED_LADDER, prevError, nowMs, latest);
  if (decision.action === "exhaust") {
    return {
      action: "exhaust",
      reason: piConflictBaseMovedExhaustedReason({
        defaultBranch: "base",
        attempts: decision.count,
        ...(latest ? { latestBaseSha: latest } : {}),
      }),
    };
  }
  return {
    action: "requeue",
    count: decision.count,
    firstHitAt: decision.firstHitAt,
    backoffMs: decision.backoffMs,
    marker: decision.marker,
    ...(latest ? { latestBaseSha: latest } : {}),
  };
}

/**
 * Thrown when a validated pinned resolution cannot be published because the
 * target moved (catch-up conflicted, the base kept moving, or the latest
 * base could not be read). The tick requeues without a `saveResult` so the
 * retry is not blocked; the marker carries the attempt stamp and the newest
 * observed base. Never a role hold.
 */
export class PiConflictBaseMovedError extends BoundedPiRetryError {
  readonly latestBaseSha?: string;
  readonly pinnedBaseSha?: string;
  readonly piAttempt?: PiAttemptStamp;

  constructor(
    message: string,
    decision: Extract<PiConflictBaseMovedDecision, { action: "requeue" }>,
    opts?: { latestBaseSha?: string; pinnedBaseSha?: string; piAttempt?: PiAttemptStamp }
  ) {
    super("PiConflictBaseMovedError", message, decision);
    if (opts?.latestBaseSha) this.latestBaseSha = opts.latestBaseSha;
    if (opts?.pinnedBaseSha) this.pinnedBaseSha = opts.pinnedBaseSha;
    if (opts?.piAttempt) this.piAttempt = opts.piAttempt;
  }
}

export function isPiConflictBaseMovedError(err: unknown): err is PiConflictBaseMovedError {
  return err instanceof PiConflictBaseMovedError;
}
