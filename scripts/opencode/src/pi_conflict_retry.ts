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

export const PI_CONFLICT_BASE_MOVED_PREFIX = "pi-conflict-base-moved:";

/** Bounded ladder: a handful of fast retries, well inside a single shift. */
export const PI_CONFLICT_BASE_MOVED_MAX_ATTEMPTS = 5;
export const PI_CONFLICT_BASE_MOVED_BUDGET_MS = 30 * 60 * 1000;
const PI_CONFLICT_BASE_MOVED_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000, 120_000] as const;

function baseMovedBackoffMs(count: number): number {
  const index = Math.min(Math.max(count, 1), PI_CONFLICT_BASE_MOVED_BACKOFF_MS.length) - 1;
  return PI_CONFLICT_BASE_MOVED_BACKOFF_MS[index] ?? 60_000;
}

export function isPiConflictBaseMovedMarker(error: string | null | undefined): boolean {
  return typeof error === "string" && error.startsWith(PI_CONFLICT_BASE_MOVED_PREFIX);
}

export interface PiConflictBaseMovedMarker {
  count: number;
  firstHitAt: number;
  latestBaseSha?: string;
}

function parsePiConflictBaseMovedMarker(error: string | null | undefined): PiConflictBaseMovedMarker | undefined {
  if (!isPiConflictBaseMovedMarker(error) || !error) return undefined;
  const rest = error.slice(PI_CONFLICT_BASE_MOVED_PREFIX.length);
  const parts = rest.split(":");
  const count = Number(parts[0]);
  const firstHitAt = Number(parts[1]);
  if (!Number.isFinite(count) || count < 1 || !Number.isFinite(firstHitAt)) return undefined;
  const latestBaseSha = parts[2]?.trim() ? parts[2]!.trim() : undefined;
  return latestBaseSha ? { count, firstHitAt, latestBaseSha } : { count, firstHitAt };
}

function encodePiConflictBaseMovedMarker(
  count: number,
  firstHitAt: number,
  latestBaseSha?: string
): string {
  const base = `${PI_CONFLICT_BASE_MOVED_PREFIX}${count}:${firstHitAt}`;
  const suffix = latestBaseSha?.trim() ? `:${latestBaseSha.trim().slice(0, 40)}` : "";
  return `${base}${suffix}`;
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
  const count = (prev?.count ?? 0) + 1;
  const firstHitAt = prev?.firstHitAt ?? nowMs;
  const latest = latestBaseSha?.trim() ? latestBaseSha.trim().slice(0, 40) : prev?.latestBaseSha;
  if (count >= PI_CONFLICT_BASE_MOVED_MAX_ATTEMPTS || nowMs - firstHitAt >= PI_CONFLICT_BASE_MOVED_BUDGET_MS) {
    return {
      action: "exhaust",
      reason: piConflictBaseMovedExhaustedReason({
        defaultBranch: "base",
        attempts: count,
        ...(latest ? { latestBaseSha: latest } : {}),
      }),
    };
  }
  return {
    action: "requeue",
    count,
    firstHitAt,
    backoffMs: baseMovedBackoffMs(count),
    marker: encodePiConflictBaseMovedMarker(count, firstHitAt, latest),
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
export class PiConflictBaseMovedError extends Error {
  readonly backoffMs: number;
  readonly marker: string;
  readonly count: number;
  readonly firstHitAt: number;
  readonly latestBaseSha?: string;
  readonly pinnedBaseSha?: string;
  readonly piAttempt?: PiAttemptStamp;

  constructor(
    message: string,
    decision: Extract<PiConflictBaseMovedDecision, { action: "requeue" }>,
    opts?: { latestBaseSha?: string; pinnedBaseSha?: string; piAttempt?: PiAttemptStamp }
  ) {
    super(message);
    this.name = "PiConflictBaseMovedError";
    this.backoffMs = decision.backoffMs;
    this.marker = decision.marker;
    this.count = decision.count;
    this.firstHitAt = decision.firstHitAt;
    if (opts?.latestBaseSha) this.latestBaseSha = opts.latestBaseSha;
    if (opts?.pinnedBaseSha) this.pinnedBaseSha = opts.pinnedBaseSha;
    if (opts?.piAttempt) this.piAttempt = opts.piAttempt;
  }
}

export function isPiConflictBaseMovedError(err: unknown): err is PiConflictBaseMovedError {
  return err instanceof PiConflictBaseMovedError;
}
