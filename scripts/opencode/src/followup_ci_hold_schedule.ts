/**
 * Recovery pacing for GitHub Pi follow-up CI holds.
 *
 * The first scheduled due check is `firstSeenMs + 5 minutes`; each later
 * scheduled check doubles the interval up to a 30-minute cap. The next due
 * time is persisted in `followup_ci_holds.wait_until_ms`, which survives a
 * router restart and replay. The router starts at most one scheduled check
 * pass per minute; duplicate ticks share the same opportunity.
 */
export const FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS = 5 * 60 * 1000;
export const FOLLOWUP_CI_HOLD_MAX_DELAY_MS = 30 * 60 * 1000;
export const FOLLOWUP_CI_HOLD_MIN_CHECK_INTERVAL_MS = 60 * 1000;

export function initialFollowUpHoldDueMs(firstSeenMs: number): number {
  return firstSeenMs + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS;
}

/**
 * Next scheduled due time after a due check at `nowMs`.
 *
 * The persisted `previousDueMs` anchors the doubling interval ladder
 * (5m, 10m, 20m, 30m, 30m, ...) at `firstSeenMs`. A missed tick skips any
 * slots already in the past instead of firing several checks at once.
 */
export function nextFollowUpHoldDueMs(firstSeenMs: number, previousDueMs: number, nowMs: number): number {
  let due = initialFollowUpHoldDueMs(firstSeenMs);
  let interval = FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS;
  const previous = Number.isFinite(previousDueMs) ? previousDueMs : due;
  let guard = 0;
  while (due <= previous && guard++ < 1000) {
    interval = Math.min(interval * 2, FOLLOWUP_CI_HOLD_MAX_DELAY_MS);
    due += interval;
  }
  while (due <= nowMs && guard++ < 2000) {
    interval = Math.min(interval * 2, FOLLOWUP_CI_HOLD_MAX_DELAY_MS);
    due += interval;
  }
  return due;
}

/** Backoff after a failed or uncertain hold/release write. */
export function followUpHoldWriteRetryDueMs(nowMs: number): number {
  return nowMs + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS;
}
