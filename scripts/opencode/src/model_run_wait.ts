/**
 * Tick settlement for a job held by a rolling model-run limit (jumi#1554).
 *
 * The held job goes back to `queued` with its prior attempt count, retry
 * budgets, conflict rounds, runner choice and wake causes untouched. The
 * `limit-wait:` marker carries its previous error so elapsed-time budgets
 * pause until the next lease resumes it. Cancel still wins.
 */

import {
  encodeLimitWaitMarker,
  isLimitWaitMarker,
  type ModelRunLimitWaitError,
  resumeLimitWaitError,
} from "./model_run_limit.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

export async function settleModelRunLimitWait(opts: {
  store: Pick<ReviewJobStore, "parkModelRunWait" | "isCancelRequested" | "markCancelled" | "get" | "expireLease">;
  row: Pick<ReviewJobRecord, "id" | "jobKey" | "error">;
  leasedBy: string;
  err: ModelRunLimitWaitError;
  previousError?: string | null;
  nowMs: number;
  logger: (message: string) => void;
}): Promise<boolean> {
  const { store, row, leasedBy, err, nowMs, logger } = opts;
  try {
    if (await store.isCancelRequested(row.id)) {
      await store.markCancelled(row.id, leasedBy);
      logger(`limit-wait cancelled ${row.jobKey}`);
      return true;
    }
  } catch {
    // A cancel-read blip falls through to the fenced park; cancel still wins there.
  }
  const rawPrevious = opts.previousError ?? row.error ?? null;
  const previous =
    typeof rawPrevious === "string" && isLimitWaitMarker(rawPrevious)
      ? (resumeLimitWaitError(rawPrevious, nowMs) ?? null)
      : rawPrevious;
  const dueAtMs = Math.max(err.dueAtMs, nowMs + 1);
  const marker = encodeLimitWaitMarker({
    limitName: err.limitName,
    dueAtMs,
    parkedAtMs: nowMs,
    carriedError: previous,
    limit: err.limit,
  });
  const piAttempt = (err as { piAttempt?: unknown }).piAttempt;
  try {
    const parked = await store.parkModelRunWait(
      row.id,
      leasedBy,
      marker,
      new Date(dueAtMs),
      new Date(nowMs),
      err.issueWorkWakeToken !== undefined || err.quotaRecoveryRevision !== undefined || piAttempt !== undefined
        ? {
            ...(err.issueWorkWakeToken !== undefined ? { issueWorkWakeToken: err.issueWorkWakeToken } : {}),
            ...(err.quotaRecoveryRevision !== undefined ? { quotaRecoveryRevision: err.quotaRecoveryRevision } : {}),
            ...(piAttempt !== undefined ? { stamp: { harnessMode: "pi", piAttempt } } : {}),
          }
        : undefined
    );
    if (parked) {
      logger(`limit-wait ${row.jobKey} limit=${err.limitName} due=${new Date(dueAtMs).toISOString()}`);
      return true;
    }
  } catch (parkErr) {
    logger(`limit-wait park failed ${row.jobKey}: ${errorMessage(parkErr)}`);
  }
  let fresh: ReviewJobRecord | undefined;
  try {
    fresh = await store.get(row.id);
  } catch {
    fresh = undefined;
  }
  if (fresh?.state === "cancelled") {
    logger(`limit-wait cancelled ${row.jobKey}`);
    return true;
  }
  if (fresh?.state === "leased" && fresh.leasedBy === leasedBy) {
    try {
      await store.expireLease(row.id, leasedBy, new Date(nowMs));
    } catch (expireErr) {
      logger(`limit-wait expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
    }
  }
  return true;
}
