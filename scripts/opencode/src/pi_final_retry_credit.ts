/**
 * Credit-pool deferral handling for the GitHub delayed final-review retry
 * (jumi#1412). Kept outside `pi_final_retry_tick.ts` for the file-size
 * ratchet. The retry stays bounded by its original `latestAt`: pool holds
 * restore the same pending obligation due at the earlier of pool
 * availability and expiry, an attempted credit rejection records the hold
 * but never refills the spent attempt or sets a role gate, and no route
 * opening inside the window takes the existing expiry path.
 */

import { payloadGenerationOf } from "./followup_wake_causes.ts";
import type { PiAttemptStamp } from "./pi_attempt.ts";
import { encodePiFinalRetryMarker, type PiFinalRetryMarker } from "./pi_final_retry.ts";
import { isPiCreditDeferError, isPiCreditFenceError, isPiPoolHoldLedgerError } from "./pi_pool_hold.ts";
import { isQuotaWaitError } from "./quota.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

export async function settleFinalRetrySpentFailure(opts: {
  store: Pick<ReviewJobStore, "get" | "saveResult" | "expireLease">;
  row: ReviewJobRecord;
  leasedBy: string;
  cause: string;
  harnessMode: string;
  piAttempt?: PiAttemptStamp;
  logger: (message: string) => void;
  finishHeartbeat: () => void;
  publishSaved: (current: ReviewJobRecord) => Promise<void>;
}): Promise<void> {
  const { store, row, leasedBy, cause, harnessMode, logger, finishHeartbeat, publishSaved } = opts;
  let fresh: ReviewJobRecord | undefined;
  try {
    fresh = await store.get(row.id);
  } catch (readErr) {
    logger(`engine final-retry spent read failed ${row.jobKey}: ${errorMessage(readErr)}`);
    finishHeartbeat();
    try {
      await store.expireLease(row.id, leasedBy, new Date(), null);
    } catch {
      // best-effort
    }
    return;
  }
  if (!fresh || fresh.state !== "leased" || fresh.leasedBy !== leasedBy) {
    finishHeartbeat();
    logger(`engine job ${row.jobKey} cancelled`);
    return;
  }
  if (fresh.resultMarkdown || fresh.resultReason) {
    finishHeartbeat();
    try {
      await publishSaved(fresh);
    } catch (publishErr) {
      logger(`final-retry publish failed ${row.jobKey}: ${errorMessage(publishErr)}`);
      try {
        await store.expireLease(row.id, leasedBy, new Date(), null);
      } catch {
        // best-effort
      }
    }
    return;
  }
  try {
    await store.saveResult(row.id, leasedBy, {
      kind: "error",
      error: cause,
      harnessMode,
      ...(opts.piAttempt ? { piAttempt: opts.piAttempt } : {}),
    });
  } catch (saveErr) {
    finishHeartbeat();
    logger(`engine final-retry settle failed ${row.jobKey}: ${errorMessage(saveErr)}`);
    try {
      await store.expireLease(row.id, leasedBy, new Date(), null);
    } catch {
      // best-effort
    }
    return;
  }
  const current = await store.get(row.id).catch(() => undefined);
  finishHeartbeat();
  if (current) {
    try {
      await publishSaved(current);
    } catch (publishErr) {
      logger(`final-retry publish failed ${row.jobKey}: ${errorMessage(publishErr)}`);
      try {
        await store.expireLease(row.id, leasedBy, new Date(), null);
      } catch {
        // best-effort
      }
      return;
    }
  }
  logger(`final-retry settled ${row.jobKey} failed: ${cause}`);
}

export async function handleFinalRetryCreditFailure(opts: {
  store: Pick<ReviewJobStore, "get" | "requeueInfra" | "expireLease">;
  row: ReviewJobRecord;
  leasedBy: string;
  err: unknown;
  marker: PiFinalRetryMarker;
  nowMs: number;
  logger: (message: string) => void;
  finishHeartbeat: () => void;
  settleExpired: (piAttempt?: PiAttemptStamp) => Promise<void>;
}): Promise<boolean> {
  const { store, row, leasedBy, err, marker, nowMs, logger, finishHeartbeat, settleExpired } = opts;
  let attempted = false;
  let untilMs: number | undefined;
  let pool: string | undefined;
  let piAttempt: PiAttemptStamp | undefined;
  if (isPiCreditDeferError(err)) {
    if (err.kind !== "hold") return false;
    attempted = err.attempted;
    untilMs = err.untilMs;
    pool = err.pool;
    piAttempt = err.piAttempt;
  } else if (isQuotaWaitError(err)) {
    const credit = (err as { creditExhausted?: readonly { fundingPool?: string }[] }).creditExhausted;
    if (!Array.isArray(credit) || credit.length === 0) return false;
    attempted = true;
    pool = credit[0]?.fundingPool;
    piAttempt = (err as { piAttempt?: PiAttemptStamp }).piAttempt;
  } else if (isPiCreditFenceError(err) || isPiPoolHoldLedgerError(err)) {
    return false;
  } else {
    return false;
  }
  if (attempted) {
    logger(`[diag] final-retry credit-rejected ${row.jobKey} pool=${pool ?? "unknown"}`);
    await settleExpired(piAttempt);
    finishHeartbeat();
    return true;
  }
  if (untilMs === undefined) return false;
  const dueAt = Math.min(untilMs, marker.latestAt);
  if (dueAt <= nowMs) {
    logger(
      `[diag] final-retry credit-expired ${row.jobKey} pool=${pool ?? "unknown"} latest=${new Date(marker.latestAt).toISOString()}`
    );
    await settleExpired(undefined);
    finishHeartbeat();
    return true;
  }
  const pendingMarker = encodePiFinalRetryMarker({
    phase: "pending",
    count: marker.count,
    firstFailAt: marker.firstFailAt,
    dueAt,
    latestAt: marker.latestAt,
    status: marker.status,
    cause: marker.cause,
  });
  try {
    const ok = await store.requeueInfra(
      row.id,
      leasedBy,
      Math.max(0, dueAt - nowMs),
      pendingMarker,
      new Date(nowMs),
      null,
      undefined,
      { generation: payloadGenerationOf(row.payload) }
    );
    finishHeartbeat();
    if (!ok) logger(`final-retry credit defer requeue failed ${row.jobKey}: lease lost or result persisted`);
    else
      logger(
        `[diag] final-retry credit-deferred ${row.jobKey} pool=${pool ?? "unknown"} next=${new Date(dueAt).toISOString()} latest=${new Date(marker.latestAt).toISOString()}`
      );
  } catch (deferErr) {
    finishHeartbeat();
    logger(`engine final-retry credit defer failed ${row.jobKey}: ${errorMessage(deferErr)}`);
    try {
      await store.expireLease(row.id, leasedBy, new Date(nowMs), null);
    } catch {
      // best-effort
    }
  }
  return true;
}
