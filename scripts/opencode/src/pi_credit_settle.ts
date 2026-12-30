/**
 * Tick settlement for Pi credit deferrals (jumi#1412).
 *
 * Split from `pi_credit_flow.ts` for the file-size ratchet. Handles a
 * deferral or fence failure in an engine/worker tick catch without a role
 * quota/infra gate, exhausted-quota latch, synthetic attempt stamp, result
 * save, or partial publication.
 */

import { payloadGenerationOf } from "./followup_wake_causes.ts";
import type { PiAttemptStamp } from "./pi_attempt.ts";
import { isPiCreditDeferError, isPiCreditFenceError } from "./pi_pool_hold.ts";
import { isBackoffMarker } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

type SettleRow = {
  id: number;
  jobKey: string;
  state: string;
  leasedBy: string | null;
  cancelRequested?: boolean;
  payload?: unknown;
  resultMarkdown?: string | null;
  resultReason?: string | null;
  resultRunner?: string | null;
  error?: string | null;
};

type SettleStore = {
  get(id: number): Promise<SettleRow | undefined>;
  requeueInfra(
    id: number,
    leasedBy: string,
    backoffMs: number,
    marker: string,
    now?: Date,
    failedRunner?: string | null,
    stamp?: { harnessMode?: unknown; piAttempt?: PiAttemptStamp },
    fence?: { generation?: number }
  ): Promise<boolean>;
  expireLease?(id: number, leasedBy: string, now?: Date, failedRunner?: string | null): Promise<boolean>;
  isCancelRequested?(id: number): Promise<boolean>;
  releaseIssueWorkPlaceIfNoModelStart?(input: {
    jobId: number | null;
    jobKey: string;
    now?: Date | (() => Date);
  }): Promise<{ released: boolean; woken: number }>;
};

export type PiCreditSettleOutcome = "handled" | "cancelled" | "unhandled";

/**
 * Handle a Pi credit deferral or fence failure in a tick catch. Returns
 * `"cancelled"` when cancellation wins (caller runs existing cancelled
 * settlement/cleanup only after confirming it durably), `"handled"` when
 * the same-row deferral or stale stop is complete, and `"unhandled"` for
 * every other error (quota/infra/generic paths stay unchanged).
 */
export async function settlePiCreditFailure(opts: {
  store: SettleStore;
  row: { id: number; jobKey: string; owner?: string; repo?: string; issueNumber?: number | null };
  leasedBy: string;
  err: unknown;
  nowMs: number | (() => number);
  logger: (message: string) => void;
  role: "engine" | "worker";
}): Promise<PiCreditSettleOutcome> {
  const { store, row, leasedBy, err, logger, role } = opts;

  const currentNowMs = (): number => (typeof opts.nowMs === "function" ? opts.nowMs() : opts.nowMs);
  const releasePlace = async (atMs: number) => {
    if (typeof store.releaseIssueWorkPlaceIfNoModelStart !== "function") return;
    try {
      await store.releaseIssueWorkPlaceIfNoModelStart({
        jobId: row.id,
        jobKey: row.jobKey,
        now: new Date(atMs),
      });
    } catch (releaseErr) {
      logger(`pi credit ${role} issue work place release failed ${row.jobKey}: ${errorMessage(releaseErr)}`);
    }
  };
  const expire = async (reason: string) => {
    if (!store.expireLease) return;
    try {
      await store.expireLease(row.id, leasedBy, new Date(currentNowMs()));
    } catch (expireErr) {
      logger(`pi credit ${reason} expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
    }
  };

  if (isPiCreditFenceError(err)) {
    if (err.status === "cancelled") return "cancelled";
    let current: SettleRow | undefined;
    try {
      current = await store.get(row.id);
    } catch (readErr) {
      logger(`pi credit fence reread failed ${row.jobKey}: ${errorMessage(readErr)}`);
      return "handled";
    }
    if (current && (current.cancelRequested === true || current.state === "cancelled")) return "cancelled";
    if (!current || current.state !== "leased" || current.leasedBy !== leasedBy) {
      logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=lease-lost`);
      return "handled";
    }
    if (current.resultMarkdown || current.resultReason || (current.error && !isBackoffMarker(current.error))) {
      logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=result-settled`);
      await expire("result");
      return "handled";
    }
    logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=ownership-changed`);
    await expire("stale");
    return "handled";
  }
  if (!isPiCreditDeferError(err)) return "unhandled";
  const nowMs = currentNowMs();
  const rowPayload = (row as { payload?: unknown }).payload;
  const expectedGeneration = err.generation ?? (rowPayload !== undefined ? payloadGenerationOf(rowPayload) : undefined);
  let fresh: SettleRow | undefined;
  try {
    fresh = await store.get(row.id);
  } catch (readErr) {
    logger(`pi credit defer reread failed ${row.jobKey}: ${errorMessage(readErr)}`);
    return "handled";
  }
  if (fresh && (fresh.cancelRequested === true || fresh.state === "cancelled")) return "cancelled";
  if (!fresh || fresh.state !== "leased" || fresh.leasedBy !== leasedBy) {
    logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=lease-lost`);
    return "handled";
  }
  if (expectedGeneration !== undefined && payloadGenerationOf(fresh.payload) !== expectedGeneration) {
    logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=generation-changed`);
    await expire("generation-changed");
    return "handled";
  }
  if (fresh.resultMarkdown || fresh.resultReason) {
    logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=result-settled`);
    await expire("result");
    return "handled";
  }
  if (fresh.error && !isBackoffMarker(fresh.error)) {
    // Existing backoff markers (including credit waits) are replaceable; a
    // non-backoff error is a saved result.
    logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=result-settled`);
    await expire("result");
    return "handled";
  }
  const backoffMs = err.kind === "fresh-checkout" ? 0 : Math.max(0, (err.untilMs ?? nowMs) - nowMs);
  const stamp = err.piAttempt ? { harnessMode: "pi" as const, piAttempt: err.piAttempt } : undefined;
  const fence = expectedGeneration !== undefined ? { generation: expectedGeneration } : undefined;
  let requeueFailure = "";
  try {
    const ok = await store.requeueInfra(
      row.id,
      leasedBy,
      backoffMs,
      err.marker,
      new Date(nowMs),
      fresh.resultRunner ?? null,
      stamp,
      fence
    );
    if (ok) {
      await releasePlace(nowMs);
      const next = err.untilMs !== undefined ? new Date(err.untilMs).toISOString() : new Date(nowMs).toISOString();
      logger(
        err.kind === "fresh-checkout"
          ? `[diag] pi credit-handoff-requeue ${role} job=${row.jobKey} pool=${err.pool} backoff=${backoffMs}`
          : `[diag] pi credit-defer-requeue ${role} job=${row.jobKey} pool=${err.pool} next=${next} backoff=${backoffMs}`
      );
      return "handled";
    }
    requeueFailure = "refused by ledger";
  } catch (requeueErr) {
    requeueFailure = errorMessage(requeueErr);
    logger(`pi credit defer requeue failed ${row.jobKey}: ${requeueFailure}`);
  }
  try {
    const after = await store.get(row.id);
    if (after && (after.cancelRequested === true || after.state === "cancelled")) return "cancelled";
    if (!after) {
      logger(`pi credit defer reconcile found no row ${row.jobKey}`);
      return "handled";
    }
    if (after.state === "queued") {
      if (
        after.leasedBy == null &&
        after.error === err.marker &&
        (expectedGeneration === undefined || payloadGenerationOf(after.payload) === expectedGeneration)
      ) {
        logger(
          err.kind === "fresh-checkout"
            ? `[diag] pi credit-handoff-requeue ${role} job=${row.jobKey} pool=${err.pool} backoff=${backoffMs}`
            : `[diag] pi credit-defer-requeue ${role} job=${row.jobKey} pool=${err.pool} backoff=${backoffMs}`
        );
      } else {
        logger(`[diag] pi credit defer stopped ${role} job=${row.jobKey} reason=queued-state-confirmed`);
      }
      await releasePlace(nowMs);
      return "handled";
    }
    if (after.state !== "leased" || after.leasedBy !== leasedBy) {
      logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=lease-lost`);
      return "handled";
    }
    if (expectedGeneration !== undefined && payloadGenerationOf(after.payload) !== expectedGeneration) {
      logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=generation-changed`);
      await expire("generation-changed");
      return "handled";
    }
    if (after.resultMarkdown || after.resultReason) {
      logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=result-settled`);
      await expire("result");
      return "handled";
    }
    if (after.error && !isBackoffMarker(after.error)) {
      logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=result-settled`);
      await expire("result");
      return "handled";
    }
    logger(`pi credit defer requeue refused ${row.jobKey}: ${requeueFailure || "lease lost or generation changed"}`);
    await expire("refused");
  } catch (rereadErr) {
    logger(`pi credit defer reconcile failed ${row.jobKey}: ${errorMessage(rereadErr)}`);
  }
  return "handled";
}
