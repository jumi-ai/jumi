/**
 * Tick settlement for GitHub repository visibility waits (jumi#1356).
 *
 * SDK-free on purpose: `server.ts` and `worker.ts` statically import this
 * module, so legacy processes must never evaluate the Pi SDK through it. The
 * gate helpers that need `pi_runtime.ts` stay in `pi_visibility_admission.ts`
 * reachable only through the dynamically imported `pi_jobs.ts`.
 */

import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import {
  decideVisibilityWait,
  formatVisibilityExhaustedReason,
  isPiVisibilityCancelledError,
  isPiVisibilitySettleError,
  isPiVisibilityWaitError,
  isVisibilityWaitMarker,
  visibilityFailureFromError,
} from "./github_visibility.ts";
import { hasPersistedResult, type ReviewJobRecord, type ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

export interface PiVisibilityTickOpts {
  store: Pick<ReviewJobStore, "get" | "requeueInfra" | "expireLease" | "isCancelRequested" | "markCancelled">;
  row: ReviewJobRecord;
  leasedBy: string;
  nowMs: number | (() => number);
  role: "engine" | "worker";
  logger: (message: string) => void;
  /** Full cancellation settlement (worker cleanup / engine mark); true when settled. */
  onCancel?: (() => Promise<boolean>) | undefined;
  /** Re-pend worker provenance after a retry/recovery; no-op for engine. */
  onRecovery?: (() => Promise<void> | void) | undefined;
  /** Settle a visibility exhaustion surfaced as a tick error; false leaves recovery to the lease. */
  onExhausted?: ((reason: string, nowMs: number) => Promise<boolean>) | undefined;
}

function visibilityNowMs(deps: PiVisibilityTickOpts): number {
  return typeof deps.nowMs === "function" ? deps.nowMs() : deps.nowMs;
}

async function expireVisibilityLease(deps: PiVisibilityTickOpts): Promise<void> {
  try {
    await deps.store.expireLease(deps.row.id, deps.leasedBy, new Date(visibilityNowMs(deps)), null);
  } catch (err) {
    deps.logger(`${deps.role} visibility expire failed ${deps.row.jobKey}: ${errorMessage(err)}`);
  }
}

/** Strict cancel read: a throw or non-boolean answer is unreadable, never a quiet `false`. */
async function readVisibilityCancel(deps: PiVisibilityTickOpts, id: number): Promise<boolean | undefined> {
  try {
    const value: unknown = await deps.store.isCancelRequested(id);
    if (typeof value !== "boolean") {
      deps.logger(`${deps.role} visibility cancel check returned no answer ${deps.row.jobKey}`);
      return undefined;
    }
    return value;
  } catch (err) {
    deps.logger(`${deps.role} visibility cancel check failed ${deps.row.jobKey}: ${errorMessage(err)}`);
    return undefined;
  }
}

/** Reread logs its own failure; null means the read threw, undefined means no row. */
async function rereadVisibilityRow(deps: PiVisibilityTickOpts): Promise<ReviewJobRecord | undefined | null> {
  try {
    const row = await deps.store.get(deps.row.id);
    if (!row) deps.logger(`${deps.role} visibility reread found no row ${deps.row.jobKey}`);
    return row;
  } catch (err) {
    deps.logger(`${deps.role} visibility reread failed ${deps.row.jobKey}: ${errorMessage(err)}`);
    return null;
  }
}

/** Run the tick cancel settlement, logging a throw as unsettled. */
async function runVisibilityCancel(deps: PiVisibilityTickOpts): Promise<boolean> {
  if (!deps.onCancel) return false;
  try {
    return await deps.onCancel();
  } catch (err) {
    deps.logger(`${deps.role} visibility cancel settle failed ${deps.row.jobKey}: ${errorMessage(err)}`);
    return false;
  }
}

async function recoverVisibilityLease(
  deps: PiVisibilityTickOpts,
  opts?: { forceCancel?: boolean }
): Promise<"cancelled" | "recovered" | "stopped" | "uncertain"> {
  const current = await rereadVisibilityRow(deps);
  if (current == null) {
    await expireVisibilityLease(deps);
    return "uncertain";
  }
  if (current.state === "cancelled") {
    // The worker settler decides proof: cleanup only when this tick
    // attempted the terminal write; another owner's unattributed
    // cancellation returns false here and stops with no cleanup.
    if (deps.role === "worker" && deps.onCancel) {
      return (await runVisibilityCancel(deps)) ? "cancelled" : "stopped";
    }
    return "cancelled";
  }
  if (current.state !== "leased" || current.leasedBy !== deps.leasedBy) return "stopped";

  let cancel = opts?.forceCancel === true || current.cancelRequested === true;
  if (!cancel) {
    const read = await readVisibilityCancel(deps, current.id);
    if (read === undefined) {
      await expireVisibilityLease(deps);
      return "uncertain";
    }
    cancel = read;
  }
  if (cancel) {
    if (deps.onCancel) {
      if (await runVisibilityCancel(deps)) return "cancelled";
      if (deps.role === "worker") {
        // Unproven settlement: never bare-cancel or clean up blindly; expire
        // the still-owned lease for ordinary recovery, which rechecks cancel.
        const after = await rereadVisibilityRow(deps);
        if (after == null) {
          await expireVisibilityLease(deps);
          return "uncertain";
        }
        if (after.state === "cancelled") {
          // Post-attempt reread: retry the settler once for a proven commit
          // whose ack/reread was lost (an unknown outcome). Its
          // attempted-write gate still denies cleanup when the attempt was
          // a proven fence refusal or another owner settled meanwhile.
          return (await runVisibilityCancel(deps)) ? "cancelled" : "stopped";
        }
        if (after.state !== "leased" || after.leasedBy !== deps.leasedBy) return "stopped";
        await expireVisibilityLease(deps);
        return after.cancelRequested === true ? "uncertain" : "recovered";
      }
    }
    try {
      await deps.store.markCancelled(current.id, deps.leasedBy);
      deps.logger(`${deps.role} job ${deps.row.jobKey} cancelled`);
      return "cancelled";
    } catch (err) {
      deps.logger(`${deps.role} visibility cancel settle failed ${deps.row.jobKey}: ${errorMessage(err)}`);
      await expireVisibilityLease(deps);
      return "uncertain";
    }
  }
  await expireVisibilityLease(deps);
  return "recovered";
}

type VisibilityWaitRequeue = {
  backoffMs: number;
  marker: string;
  count: number;
  resetAtMs?: number | undefined;
  causeCode: string;
};

async function handleVisibilityWaitRequeue(deps: PiVisibilityTickOpts, wait: VisibilityWaitRequeue): Promise<boolean> {
  const cancelRequested = await readVisibilityCancel(deps, deps.row.id);
  if (cancelRequested === undefined) {
    const outcome = await recoverVisibilityLease(deps);
    if (outcome === "recovered" || outcome === "uncertain") await deps.onRecovery?.();
    return true;
  }
  if (cancelRequested) {
    await recoverVisibilityLease(deps, { forceCancel: true });
    return true;
  }
  let acknowledged = false;
  let failure = "";
  try {
    acknowledged = await deps.store.requeueInfra(
      deps.row.id,
      deps.leasedBy,
      wait.backoffMs,
      wait.marker,
      new Date(visibilityNowMs(deps)),
      null
    );
    if (!acknowledged) failure = "refused by ledger";
  } catch (writeErr) {
    failure = errorMessage(writeErr);
  }
  if (acknowledged) {
    const resetSuffix = wait.resetAtMs != null ? ` reset=${new Date(wait.resetAtMs).toISOString()}` : "";
    deps.logger(
      `visibility-wait ${deps.row.jobKey} backoff=${wait.backoffMs} n=${wait.count} cause=${wait.causeCode}${resetSuffix}`
    );
    await deps.onRecovery?.();
    return true;
  }
  deps.logger(`${deps.role} visibility wait requeue failed ${deps.row.jobKey}: ${failure}`);
  const outcome = await recoverVisibilityLease(deps);
  if (outcome === "recovered" || outcome === "uncertain") await deps.onRecovery?.();
  return true;
}

async function handleVisibilityExhaust(deps: PiVisibilityTickOpts, reason: string, nowMs: number): Promise<boolean> {
  const cancelRequested = await readVisibilityCancel(deps, deps.row.id);
  if (cancelRequested === undefined) {
    const outcome = await recoverVisibilityLease(deps);
    if (outcome === "recovered" || outcome === "uncertain") await deps.onRecovery?.();
    return true;
  }
  if (cancelRequested) {
    await recoverVisibilityLease(deps, { forceCancel: true });
    return true;
  }
  let settled = false;
  if (deps.onExhausted) {
    try {
      settled = await deps.onExhausted(reason, nowMs);
    } catch (settleErr) {
      deps.logger(`${deps.role} visibility exhaust settle failed ${deps.row.jobKey}: ${errorMessage(settleErr)}`);
    }
  }
  if (!settled) {
    const outcome = await recoverVisibilityLease(deps);
    if (outcome === "recovered" || outcome === "uncertain") await deps.onRecovery?.();
  }
  return true;
}

async function stopForPersistedVisibilityResult(deps: PiVisibilityTickOpts): Promise<boolean> {
  const current = await rereadVisibilityRow(deps);
  if (current === null) {
    const outcome = await recoverVisibilityLease(deps);
    if (outcome === "recovered" || outcome === "uncertain") await deps.onRecovery?.();
    return true;
  }
  if (current?.state === "cancelled") {
    // Gated worker settler: cleanup only on this tick's proven terminal
    // write; an unattributed cancellation stops here with no cleanup.
    if (deps.role === "worker" && deps.onCancel) await runVisibilityCancel(deps);
    return true;
  }
  if (!current || current.state !== "leased" || current.leasedBy !== deps.leasedBy) {
    deps.logger(`${deps.role} visibility exhaust stopped ${deps.row.jobKey}: lease not owned`);
    return true;
  }
  if (!hasPersistedResult(current)) return false;
  deps.logger(`${deps.role} visibility exhaust kept persisted result ${deps.row.jobKey}`);
  const outcome = await recoverVisibilityLease(deps);
  if (outcome === "recovered" || outcome === "uncertain") await deps.onRecovery?.();
  return true;
}

export async function handlePiVisibilityTickError(deps: PiVisibilityTickOpts, err: unknown): Promise<boolean> {
  if (isPiVisibilityCancelledError(err)) {
    await recoverVisibilityLease(deps, { forceCancel: true });
    return true;
  }
  if (isPiVisibilityWaitError(err)) {
    return await handleVisibilityWaitRequeue(deps, err);
  }
  if (isVisibilityWaitMarker(deps.row.error) && (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err))) {
    const nowMs = visibilityNowMs(deps);
    const failure = visibilityFailureFromError(err, "GitHub rate limit wait");
    const decision = decideVisibilityWait(deps.row.error, nowMs, failure);
    if (decision.action === "requeue") return await handleVisibilityWaitRequeue(deps, decision);
    const reason = formatVisibilityExhaustedReason(deps.row.owner, deps.row.repo, decision);
    deps.logger(`${deps.role} visibility exhausted ${deps.row.jobKey}: ${reason}`);
    if (await stopForPersistedVisibilityResult(deps)) return true;
    return await handleVisibilityExhaust(deps, reason, nowMs);
  }
  if (isPiVisibilitySettleError(err)) {
    deps.logger(`${deps.role} visibility settlement failed ${deps.row.jobKey}: ${errorMessage(err.cause ?? err)}`);
    const outcome = await recoverVisibilityLease(deps);
    if (outcome === "recovered" || outcome === "uncertain") await deps.onRecovery?.();
    return true;
  }
  return false;
}
