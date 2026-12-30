/**
 * Shared in-memory terminal transition for `markPublished` and
 * `markPublishedWithHandover`. Split out of review_jobs.ts for the file-size
 * ratchet; the memory store and its tests call these helpers.
 */

import { isCiWaitSkipReason } from "./ci.ts";

export type MarkPublishedOutcome = {
  state: "succeeded" | "skipped" | "failed";
  reason?: string;
  parkWakesReason?: string;
};

type MarkPublishedRow = {
  cancelRequested: boolean;
  rewakeRequested?: boolean;
  state: string;
  leasedBy: string | null;
  leasedUntil: number | null;
  leasedStartedAt?: number | null;
  updatedAt: number;
  resultReason: string | null;
  publishedAt: number | null;
};

// A finished sibling check is the wake after a CI skip, so one that lands while the
// row is leased (and is deduped against it) must not be lost when the lease ends in a CI wait.
export function isCiRewakeOutcome(outcome: { state: string; reason?: string }): boolean {
  return outcome.state === "skipped" && isCiWaitSkipReason(outcome.reason);
}

export function isHandoverPendingStatus(status: string): boolean {
  return status === "posted" || status === "updated";
}

// Shared memory terminal transition so `markPublished` and
// `markPublishedWithHandover` cannot drift. Returns whether the row settled to
// `cancelled` (cancel wins) or requeued (CI-wait rewake).
export function applyMarkPublishedRow(
  row: MarkPublishedRow,
  outcome: MarkPublishedOutcome,
  ts: number
): { cancelled: boolean; requeued: boolean } {
  if (row.cancelRequested) {
    row.rewakeRequested = false;
    row.cancelRequested = false;
    row.state = "cancelled";
    row.leasedBy = null;
    row.leasedUntil = null;
    delete row.leasedStartedAt;
    row.updatedAt = ts;
    return { cancelled: true, requeued: false };
  }
  const rewake = Boolean(row.rewakeRequested) && isCiRewakeOutcome(outcome);
  row.rewakeRequested = false;
  row.cancelRequested = false;
  if (rewake) {
    row.state = "queued";
    row.resultReason = null;
    row.leasedBy = null;
    row.leasedUntil = null;
    delete row.leasedStartedAt;
    row.updatedAt = ts;
    return { cancelled: false, requeued: true };
  }
  row.state = outcome.state;
  if (outcome.reason) row.resultReason = outcome.reason;
  row.publishedAt = ts;
  row.leasedBy = null;
  row.leasedUntil = null;
  delete row.leasedStartedAt;
  row.updatedAt = ts;
  return { cancelled: false, requeued: false };
}
