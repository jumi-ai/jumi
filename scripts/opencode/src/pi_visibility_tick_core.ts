/**
 * Tick settlement for GitHub repository visibility waits (jumi#1356, #1442).
 *
 * SDK-free on purpose: `server.ts` and `worker.ts` statically import
 * `pi_visibility_tick.ts`, so legacy processes must never evaluate the Pi SDK
 * through it. A carry-aware marker decoder keeps a visibility wait's counts
 * and timing through credit deferrals and fresh-checkout retries. Every
 * requeue, cancellation and terminal write reconciles refused, failed or
 * ambiguous results by rereading ownership, generation, result, marker and
 * wake state before doing anything else.
 */

import { payloadGenerationOf } from "./followup_wake_causes.ts";
import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import {
  decideVisibilityWait,
  formatVisibilityExhaustedReason,
  isPiVisibilityCancelledError,
  isPiVisibilitySettleError,
  isPiVisibilityStoppedError,
  isPiVisibilityWaitError,
  isVisibilityWaitMarker,
  visibilityFailureFromError,
} from "./github_visibility.ts";
import { releaseIssueWorkOnLimitWait } from "./issue_work_admission.ts";
import { isDeferredOwnerRateLimit } from "./owner_rate_limit_defer.ts";
import { isPiCreditWaitMarker } from "./pi_credit_marker.ts";
import { hasPersistedResult, type ReviewJobRecord, type ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

export interface PiVisibilityTickOpts {
  store: Pick<
    ReviewJobStore,
    | "get"
    | "requeueInfra"
    | "expireLease"
    | "isCancelRequested"
    | "markCancelled"
    | "releaseIssueWorkPlaceIfNoModelStart"
  >;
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

function generationOf(row: ReviewJobRecord): number {
  return payloadGenerationOf(row.payload);
}

/** Fenced check that the due lease is still held by this owner in the same
 * generation with no persisted result. */
export async function dueLeaseCurrent(
  store: Pick<ReviewJobStore, "get">,
  id: number,
  leasedBy: string,
  payload: unknown
): Promise<boolean> {
  const fresh = await store.get(id);
  return (
    fresh?.state === "leased" &&
    fresh.leasedBy === leasedBy &&
    payloadGenerationOf(fresh.payload) === payloadGenerationOf(payload) &&
    !hasPersistedResult(fresh)
  );
}

async function expireVisibilityLease(deps: PiVisibilityTickOpts): Promise<void> {
  await expireVisibilityLeaseLogged(
    deps.store,
    deps.row,
    deps.leasedBy,
    new Date(visibilityNowMs(deps)),
    deps.logger,
    `${deps.role} visibility expire failed`
  );
}

type RowRead = { ok: true; row: ReviewJobRecord | undefined } | { ok: false };

/** Read one job row, logging a ledger failure instead of throwing so every
 * reconcile caller treats unreadable state the same way. */
async function readVisibilityRowLogged(
  store: Pick<ReviewJobStore, "get">,
  id: number,
  logger: (message: string) => void,
  label: string,
  jobKey: string
): Promise<RowRead> {
  try {
    return { ok: true, row: await store.get(id) };
  } catch (err) {
    logger(`${label} ${jobKey}: ${errorMessage(err)}`);
    return { ok: false };
  }
}

/** Fenced lease release whose ledger failure is logged, never thrown. */
export async function expireVisibilityLeaseLogged(
  store: Pick<ReviewJobStore, "expireLease">,
  row: Pick<ReviewJobRecord, "id" | "jobKey">,
  leasedBy: string,
  now: Date,
  logger: (message: string) => void,
  label: string
): Promise<void> {
  try {
    await store.expireLease(row.id, leasedBy, now);
  } catch (err) {
    logger(`${label} ${row.jobKey}: ${errorMessage(err)}`);
  }
}

async function readVisibilityRow(deps: PiVisibilityTickOpts, label: string): Promise<RowRead> {
  return readVisibilityRowLogged(deps.store, deps.row.id, deps.logger, `${deps.role} ${label}`, deps.row.jobKey);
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

type VisibilityExhaustedMark = { cancelled: boolean };

type SettleVisibilityExhaustedCoreOpts = {
  store: Pick<ReviewJobStore, "get" | "saveResult">;
  row: ReviewJobRecord;
  leasedBy: string;
  role: "engine" | "worker";
  reason: string;
  logger: (message: string) => void;
  harnessMode: string;
  markSkipped: (row: ReviewJobRecord, leasedBy: string, reason: string) => Promise<VisibilityExhaustedMark>;
  onSkipped: (row: ReviewJobRecord) => Promise<void>;
  onCancelled: (row: ReviewJobRecord) => Promise<void>;
  onForeignPersisted: (row: ReviewJobRecord) => Promise<boolean>;
};

function isOwnVisibilityResult(row: ReviewJobRecord, reason: string): boolean {
  return row.error === reason || row.resultReason === reason;
}

function isOwnSettledSkip(current: ReviewJobRecord, expected: ReviewJobRecord, reason: string): boolean {
  return (
    current.state === "skipped" &&
    isOwnVisibilityResult(current, reason) &&
    payloadGenerationOf(current.payload) === payloadGenerationOf(expected.payload)
  );
}

/** Shared terminal settlement for an exhausted visibility wait: save the
 * visibility error, settle the same row as a skipped job, and reconcile every
 * refused, failed or ambiguous write before retrying or leaving the lease. */
export async function settleVisibilityExhaustedCore(opts: SettleVisibilityExhaustedCoreOpts): Promise<boolean> {
  const { store, row, leasedBy, role, reason, logger, harnessMode } = opts;
  let saved = false;

  const before = await readVisibilityRowLogged(store, row.id, logger, `${role} visibility pre-read failed`, row.jobKey);
  if (!before.ok) return false;
  if (!before.row) {
    logger(`${role} visibility pre-read found no row ${row.jobKey}`);
    return false;
  }
  const base = before.row;
  if (base.cancelRequested === true || base.state === "cancelled") return false;
  if (base.state !== "leased" || base.leasedBy !== leasedBy) {
    if (isOwnSettledSkip(base, row, reason)) {
      logger(`${role} visibility exhaust kept settled row ${row.jobKey}`);
      return true;
    }
    logger(`${role} visibility exhaust stopped ${row.jobKey}: lease not owned`);
    return true;
  }
  if (payloadGenerationOf(base.payload) !== payloadGenerationOf(row.payload)) {
    logger(`${role} visibility exhaust stopped ${row.jobKey}: generation changed`);
    return false;
  }
  if (hasPersistedResult(base)) {
    if (!isOwnVisibilityResult(base, reason)) {
      logger(`${role} visibility exhaust kept persisted result ${row.jobKey}`);
      return await opts.onForeignPersisted(base);
    }
    saved = true;
  }

  if (!saved) {
    try {
      const ack = (await store.saveResult(row.id, leasedBy, {
        kind: "error",
        error: reason,
        harnessMode,
      })) as unknown;
      if (ack === false) throw new Error("refused by ledger");
      saved = true;
    } catch (saveErr) {
      logger(`${role} visibility exhaust failed ${row.jobKey}: ${errorMessage(saveErr)}`);
      const read = await readVisibilityRowLogged(
        store,
        row.id,
        logger,
        `${role} visibility reconcile read failed`,
        row.jobKey
      );
      if (!read.ok || !read.row) return false;
      const current = read.row;
      if (current.cancelRequested === true || current.state === "cancelled") return false;
      if (current.state !== "leased" || current.leasedBy !== leasedBy) {
        if (isOwnSettledSkip(current, row, reason)) {
          logger(`${role} visibility exhaust kept settled row ${row.jobKey}`);
          return true;
        }
        logger(`${role} visibility exhaust stopped ${row.jobKey}: lease not owned`);
        return true;
      }
      if (payloadGenerationOf(current.payload) !== payloadGenerationOf(row.payload)) {
        logger(`${role} visibility exhaust stopped ${row.jobKey}: generation changed`);
        return false;
      }
      if (!hasPersistedResult(current)) return false;
      if (!isOwnVisibilityResult(current, reason)) {
        logger(`${role} visibility exhaust kept persisted result ${row.jobKey}`);
        return false;
      }
      saved = true;
    }
  }
  if (!saved) return false;

  let outcome: VisibilityExhaustedMark | undefined;
  try {
    const marked = (await opts.markSkipped(row, leasedBy, reason)) as unknown;
    if (!marked || typeof (marked as { cancelled?: unknown }).cancelled !== "boolean") {
      throw new Error("refused by ledger");
    }
    outcome = marked as VisibilityExhaustedMark;
  } catch (markErr) {
    logger(`${role} visibility exhaust failed ${row.jobKey}: ${errorMessage(markErr)}`);
  }
  if (!outcome) {
    const after = await readVisibilityRowLogged(
      store,
      row.id,
      logger,
      `${role} visibility reconcile read failed`,
      row.jobKey
    );
    if (after.ok && after.row) {
      const current = after.row;
      if (isOwnSettledSkip(current, row, reason)) {
        await opts.onSkipped(current);
        return true;
      }
      if (current.state === "cancelled") {
        await opts.onCancelled(current);
        return true;
      }
      if (current.cancelRequested === true) return false;
    }
    return false;
  }
  if (outcome.cancelled) {
    await opts.onCancelled(row);
    return true;
  }
  await opts.onSkipped(row);
  return true;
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

function logVisibilityWait(deps: PiVisibilityTickOpts, wait: VisibilityWaitRequeue): void {
  const resetSuffix = wait.resetAtMs != null ? ` reset=${new Date(wait.resetAtMs).toISOString()}` : "";
  deps.logger(
    `visibility-wait ${deps.row.jobKey} backoff=${wait.backoffMs} n=${wait.count} cause=${wait.causeCode}${resetSuffix}`
  );
}

async function reconcileWaitRequeueFailure(
  deps: PiVisibilityTickOpts,
  wait: VisibilityWaitRequeue,
  expectedGeneration: number,
  failure: string
): Promise<boolean> {
  deps.logger(`${deps.role} visibility wait requeue failed ${deps.row.jobKey}: ${failure}`);
  const read = await readVisibilityRow(deps, "visibility wait reread failed");
  if (!read.ok) return true;
  const current = read.row;
  if (!current) {
    deps.logger(`${deps.role} visibility wait reread found no row ${deps.row.jobKey}`);
    return true;
  }
  if (current.state === "cancelled") return true;
  if (current.state === "leased" && current.leasedBy !== deps.leasedBy) {
    deps.logger(`${deps.role} visibility wait stopped ${deps.row.jobKey}: lease not owned`);
    return true;
  }
  if (current.state === "queued") {
    if (current.leasedBy == null && current.error === wait.marker && generationOf(current) === expectedGeneration) {
      logVisibilityWait(deps, wait);
      await releaseIssueWorkOnLimitWait({
        store: deps.store,
        row: deps.row,
        nowMs: visibilityNowMs(deps),
        logger: deps.logger,
      });
      await deps.onRecovery?.();
    } else {
      deps.logger(`${deps.role} visibility wait stopped ${deps.row.jobKey}: queued state confirmed`);
    }
    return true;
  }
  if (current.state === "leased" && current.leasedBy === deps.leasedBy) {
    if (generationOf(current) !== expectedGeneration) {
      deps.logger(`${deps.role} visibility wait stopped ${deps.row.jobKey}: generation changed`);
      await expireVisibilityLease(deps);
      await deps.onRecovery?.();
      return true;
    }
    if (hasPersistedResult(current)) {
      deps.logger(`${deps.role} visibility wait kept persisted result ${deps.row.jobKey}`);
    }
    const outcome = await recoverVisibilityLease(deps);
    if (outcome === "recovered" || outcome === "uncertain") await deps.onRecovery?.();
    return true;
  }
  deps.logger(`${deps.role} visibility wait stopped ${deps.row.jobKey}: ${current.state}`);
  return true;
}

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
  const expectedGeneration = generationOf(deps.row);
  let acknowledged = false;
  let failure = "";
  try {
    acknowledged = await deps.store.requeueInfra(
      deps.row.id,
      deps.leasedBy,
      wait.backoffMs,
      wait.marker,
      new Date(visibilityNowMs(deps)),
      deps.row.resultRunner ?? null,
      undefined,
      { generation: expectedGeneration }
    );
    if (!acknowledged) failure = "refused by ledger";
  } catch (writeErr) {
    failure = errorMessage(writeErr);
  }
  if (acknowledged) {
    logVisibilityWait(deps, wait);
    await releaseIssueWorkOnLimitWait({
      store: deps.store,
      row: deps.row,
      nowMs: visibilityNowMs(deps),
      logger: deps.logger,
    });
    await deps.onRecovery?.();
    return true;
  }
  return await reconcileWaitRequeueFailure(deps, wait, expectedGeneration, failure);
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

function hasVisibilityRateContext(deps: PiVisibilityTickOpts, err: unknown): boolean {
  return (
    isVisibilityWaitMarker(deps.row.error) || isPiCreditWaitMarker(deps.row.error) || isDeferredOwnerRateLimit(err)
  );
}

export async function handlePiVisibilityTickError(deps: PiVisibilityTickOpts, err: unknown): Promise<boolean> {
  if (isPiVisibilityCancelledError(err)) {
    await recoverVisibilityLease(deps, { forceCancel: true });
    return true;
  }
  if (isPiVisibilityStoppedError(err)) {
    const read = await readVisibilityRow(deps, "visibility stop reread failed");
    if (read.ok && read.row?.state === "leased" && read.row.leasedBy === deps.leasedBy) {
      await expireVisibilityLease(deps);
    }
    deps.logger(`${deps.role} visibility stopped ${deps.row.jobKey}: lease not current`);
    return true;
  }
  if (isPiVisibilityWaitError(err)) {
    return await handleVisibilityWaitRequeue(deps, err);
  }
  if (hasVisibilityRateContext(deps, err) && (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err))) {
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
