/**
 * Reconcile an infrastructure retry or terminal failure transition against
 * durable row state (jumi#1364).
 *
 * A refused, failed or ambiguous write is never reported as committed. A
 * successful write is still re-read before publication: no row, a failed read
 * or a throw starts no work and claims no outcome, leaving the lease for the
 * normal bounded recovery to recheck. A durable queued delay is honored, and a
 * saved failure is retried for publication without rerunning inference.
 */

import { EngineFailedError } from "./engine.ts";
import { isGithubPrReadWaitError } from "./github_pr_read.ts";
import { decideInfraRetry } from "./infra.ts";
import type { PiAttemptStamp } from "./pi_attempt.ts";
import type { PiJobSeams } from "./pi_jobs.ts";
import { effectivePiRetryError } from "./pi_pool_hold.ts";
import type { PersistReviewResult } from "./review.ts";
import { hasPersistedResult, type ReviewJobRecord, type ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

type InfraRole = "engine" | "worker";

/** Pass the tick's injectable clock into Pi seams that did not carry their own. */
export function piSeamsWithClock(
  seams: PiJobSeams | undefined,
  now: (() => number) | undefined
): PiJobSeams | undefined {
  if (!seams || !now || seams.nowMs) return seams;
  return { ...seams, nowMs: now };
}

type InfraReadStore = Pick<ReviewJobStore, "get" | "expireLease" | "isCancelRequested" | "markCancelled">;

type InfraCancelOutcome = { status: "cancelled"; settled: boolean };

type InfraRequeueOutcome =
  | { status: "requeued" }
  | { status: "reconciled-queued"; row: ReviewJobRecord }
  | { status: "saved-result"; row: ReviewJobRecord }
  | InfraCancelOutcome
  | { status: "handled" }
  | { status: "failed" }
  | { status: "uncertain" };

async function settleCancelForInfra(
  store: InfraReadStore,
  row: ReviewJobRecord,
  leasedBy: string,
  role: InfraRole,
  logger: (message: string) => void
): Promise<InfraCancelOutcome | { status: "uncertain" }> {
  if (row.state === "cancelled") return { status: "cancelled", settled: true };
  if (!row.cancelRequested) return { status: "cancelled", settled: false };
  if (row.state === "leased" && row.leasedBy === leasedBy) {
    try {
      await store.markCancelled(row.id, leasedBy);
    } catch (err) {
      logger(`${role} cancel settle failed ${row.jobKey}: ${errorMessage(err)}`);
      return { status: "uncertain" };
    }
    logger(`${row.jobKey} cancelled`);
    return { status: "cancelled", settled: true };
  }
  return { status: "cancelled", settled: false };
}

function isTerminalState(state: string): boolean {
  return state === "failed" || state === "succeeded" || state === "skipped" || state === "cancelled";
}

export async function cancelStateFor(
  store: InfraReadStore,
  row: ReviewJobRecord,
  leasedBy: string,
  role: InfraRole,
  logger: (message: string) => void
): Promise<"cancelled" | "not-cancelled" | "uncertain"> {
  if (row.state === "cancelled" || row.cancelRequested) return "cancelled";
  if (row.state !== "leased" || row.leasedBy !== leasedBy) return "not-cancelled";
  try {
    return (await store.isCancelRequested(row.id)) ? "cancelled" : "not-cancelled";
  } catch (err) {
    logger(`${role} cancel check failed ${row.jobKey}: ${errorMessage(err)}`);
    return "uncertain";
  }
}

export async function expireOnUncertain(
  store: InfraReadStore,
  rowId: number,
  leasedBy: string,
  failedRunner: string | null | undefined,
  role: InfraRole,
  jobKey: string,
  logger: (message: string) => void
): Promise<void> {
  try {
    await store.expireLease(rowId, leasedBy, new Date(), failedRunner ?? null);
  } catch (err) {
    logger(`${role} expire failed ${jobKey}: ${errorMessage(err)}`);
  }
}

/**
 * Settle a cancellation, expiring the still-owned lease for ordinary
 * recovery when the cancel write itself fails or its ack is lost. Without
 * the expiry an `uncertain` outcome would leave the row leased to a job
 * that is about to exit, blocking same-issue work until the full lease
 * timeout. `expireLease` is fenced by `leasedBy`, so a lease already
 * settled or taken over is untouched.
 */
export async function settleCancelWithExpiry(
  store: InfraReadStore,
  row: ReviewJobRecord,
  leasedBy: string,
  failedRunner: string | null | undefined,
  role: InfraRole,
  logger: (message: string) => void
): Promise<InfraCancelOutcome | { status: "uncertain" }> {
  const outcome = await settleCancelForInfra(store, row, leasedBy, role, logger);
  if (outcome.status === "uncertain") {
    await expireOnUncertain(store, row.id, leasedBy, failedRunner, role, row.jobKey, logger);
  }
  return outcome;
}

/**
 * Requeue one still-owned row on the ordinary infrastructure ladder. Only a
 * `true` acknowledgement or a reconciled durable queue write logs the retry;
 * a refused write, a thrown write, or an unreadable reconcile never does.
 */
export async function requeueInfraAfterFailure(opts: {
  store: InfraReadStore & Pick<ReviewJobStore, "requeueInfra">;
  row: ReviewJobRecord;
  leasedBy: string;
  backoffMs: number;
  marker: string;
  count: number;
  now: Date;
  failedRunner: string | null;
  stamp?: { harnessMode?: unknown; piAttempt?: PiAttemptStamp };
  /** Payload-generation fence for the requeue write, when the caller owns one. */
  fence?: { generation?: number };
  role: InfraRole;
  logger: (message: string) => void;
}): Promise<InfraRequeueOutcome> {
  const { store, row, leasedBy, backoffMs, marker, count, now, failedRunner, stamp, role, logger } = opts;
  if (row.state === "leased" && row.leasedBy === leasedBy) {
    let cancelRequested: boolean;
    try {
      cancelRequested = await store.isCancelRequested(row.id);
    } catch (err) {
      logger(`${role} cancel check failed ${row.jobKey}: ${errorMessage(err)}`);
      await expireOnUncertain(store, row.id, leasedBy, failedRunner, role, row.jobKey, logger);
      return { status: "uncertain" };
    }
    if (cancelRequested)
      return settleCancelWithExpiry(store, { ...row, cancelRequested: true }, leasedBy, failedRunner, role, logger);
  }
  let acknowledged = false;
  let failure = "";
  try {
    acknowledged = await store.requeueInfra(row.id, leasedBy, backoffMs, marker, now, failedRunner, stamp, opts.fence);
    if (!acknowledged) failure = "refused by ledger";
  } catch (err) {
    failure = errorMessage(err);
  }
  if (acknowledged) return { status: "requeued" };
  logger(`${role} infra requeue failed ${row.jobKey}: ${failure}`);
  let current: ReviewJobRecord | undefined;
  try {
    current = await store.get(row.id);
  } catch (err) {
    logger(`${role} infra reconcile failed ${row.jobKey}: ${errorMessage(err)}`);
    await expireOnUncertain(store, row.id, leasedBy, failedRunner, role, row.jobKey, logger);
    return { status: "uncertain" };
  }
  if (!current) {
    logger(`${role} infra reconcile found no row ${row.jobKey}`);
    await expireOnUncertain(store, row.id, leasedBy, failedRunner, role, row.jobKey, logger);
    return { status: "uncertain" };
  }
  const cancelState = await cancelStateFor(store, current, leasedBy, role, logger);
  if (cancelState === "uncertain") {
    await expireOnUncertain(store, row.id, leasedBy, failedRunner, role, row.jobKey, logger);
    return { status: "uncertain" };
  }
  if (cancelState === "cancelled") {
    return settleCancelWithExpiry(store, { ...current, cancelRequested: true }, leasedBy, failedRunner, role, logger);
  }
  if (current.state === "queued") {
    if (current.leasedBy == null && current.error === marker) {
      logger(`infra-requeue-confirmed ${row.jobKey} backoff=${backoffMs} n=${count}`);
      return { status: "reconciled-queued", row: current };
    }
    return { status: "handled" };
  }
  if (current.state === "leased" && current.leasedBy === leasedBy) {
    if (hasPersistedResult(current)) return { status: "saved-result", row: current };
    await expireOnUncertain(store, current.id, leasedBy, failedRunner, role, current.jobKey, logger);
    return { status: "failed" };
  }
  if (current.state === "leased") return { status: "handled" };
  if (isTerminalState(current.state)) return { status: "handled" };
  return { status: "handled" };
}

type InfraSaveOutcome =
  | { status: "saved" }
  | { status: "reconciled-saved"; row: ReviewJobRecord }
  | InfraCancelOutcome
  | { status: "handled" }
  | { status: "failed" }
  | { status: "uncertain" };

/** Pi attempt stamp carried by a Pi transient retry error, when present. */
export function piInfraAttempt(err: unknown): PiAttemptStamp | undefined {
  return (err as { piAttempt?: PiAttemptStamp } | null | undefined)?.piAttempt;
}

/**
 * Result payload for an exhausted infrastructure failure. A Pi transient
 * retry error already carries the job's sanitized failure cause (with HTTP
 * status) and attempt stamp; a later clock read in the tick must not replace
 * them with the bare spawn reason. Every other infra error keeps the generic
 * reason.
 */
function terminalInfraFailureResult(
  err: unknown,
  spawnReason: string,
  harnessMode: string
): Extract<PersistReviewResult, { kind: "error" }> {
  const piAttempt = piInfraAttempt(err);
  if (piAttempt) {
    return { kind: "error", error: errorMessage(err) || spawnReason, harnessMode: "pi", piAttempt };
  }
  return { kind: "error", error: spawnReason, harnessMode };
}

/**
 * Save a terminal failure result and reconcile a thrown/refused write. A
 * committed result with a lost acknowledgement is returned so the caller can
 * publish it without rerunning inference.
 */
async function saveInfraFailureWithReconcile(opts: {
  store: InfraReadStore & Pick<ReviewJobStore, "saveResult">;
  row: ReviewJobRecord;
  leasedBy: string;
  result: PersistReviewResult;
  failedRunner?: string | null;
  role: InfraRole;
  logger: (message: string) => void;
}): Promise<InfraSaveOutcome> {
  const { store, row, leasedBy, result, failedRunner, role, logger } = opts;
  try {
    await store.saveResult(row.id, leasedBy, result);
    return { status: "saved" };
  } catch (err) {
    logger(`${role} infra save failed ${row.jobKey}: ${errorMessage(err)}`);
  }
  let current: ReviewJobRecord | undefined;
  try {
    current = await store.get(row.id);
  } catch (err) {
    logger(`${role} infra reconcile failed ${row.jobKey}: ${errorMessage(err)}`);
    await expireOnUncertain(store, row.id, leasedBy, failedRunner, role, row.jobKey, logger);
    return { status: "uncertain" };
  }
  if (!current) {
    logger(`${role} infra reconcile found no row ${row.jobKey}`);
    await expireOnUncertain(store, row.id, leasedBy, failedRunner, role, row.jobKey, logger);
    return { status: "uncertain" };
  }
  const cancelState = await cancelStateFor(store, current, leasedBy, role, logger);
  if (cancelState === "uncertain") {
    await expireOnUncertain(store, row.id, leasedBy, failedRunner, role, row.jobKey, logger);
    return { status: "uncertain" };
  }
  if (cancelState === "cancelled") {
    return settleCancelWithExpiry(store, { ...current, cancelRequested: true }, leasedBy, failedRunner, role, logger);
  }
  if (current.state === "leased" && current.leasedBy === leasedBy) {
    if (hasPersistedResult(current)) return { status: "reconciled-saved", row: current };
    await expireOnUncertain(store, current.id, leasedBy, failedRunner, role, current.jobKey, logger);
    return { status: "failed" };
  }
  if (current.state === "queued") return { status: "handled" };
  if (isTerminalState(current.state)) return { status: "handled" };
  return { status: "handled" };
}

type InfraPublishReadOutcome =
  | { status: "row"; row: ReviewJobRecord }
  | InfraCancelOutcome
  | { status: "handled" }
  | { status: "failed" }
  | { status: "uncertain" };

/**
 * Re-read the durable row before publishing a terminal failure. No row, a
 * failed read or a throw claims no outcome; a durable queue delay or terminal
 * result is honored; a still-owned row with the saved result is returned.
 */
export interface FailureRowReadOpts {
  store: InfraReadStore;
  rowId: number;
  jobKey: string;
  leasedBy: string;
  failedRunner?: string | null;
  role: InfraRole;
  logger: (message: string) => void;
  /** Log prefix for read failures; defaults to `infra publish read`. */
  readLabel?: string;
}

export async function readRowForFailurePublish(opts: FailureRowReadOpts): Promise<InfraPublishReadOutcome> {
  const { store, rowId, jobKey, leasedBy, failedRunner, role, logger } = opts;
  const readLabel = opts.readLabel ?? "infra publish read";
  let current: ReviewJobRecord | undefined;
  try {
    current = await store.get(rowId);
  } catch (err) {
    logger(`${role} ${readLabel} failed ${jobKey}: ${errorMessage(err)}`);
    await expireOnUncertain(store, rowId, leasedBy, failedRunner, role, jobKey, logger);
    return { status: "uncertain" };
  }
  if (!current) {
    logger(`${role} ${readLabel} found no row ${jobKey}`);
    await expireOnUncertain(store, rowId, leasedBy, failedRunner, role, jobKey, logger);
    return { status: "uncertain" };
  }
  const cancelState = await cancelStateFor(store, current, leasedBy, role, logger);
  if (cancelState === "uncertain") {
    await expireOnUncertain(store, rowId, leasedBy, failedRunner, role, jobKey, logger);
    return { status: "uncertain" };
  }
  if (cancelState === "cancelled") {
    return settleCancelWithExpiry(store, { ...current, cancelRequested: true }, leasedBy, failedRunner, role, logger);
  }
  if (current.state !== "leased" || current.leasedBy !== leasedBy) {
    return { status: "handled" };
  }
  if (!hasPersistedResult(current)) {
    await expireOnUncertain(store, current.id, leasedBy, failedRunner, role, current.jobKey, logger);
    return { status: "failed" };
  }
  return { status: "row", row: current };
}

type InfraPublishOrigin = "exhaust" | "saved-result";

export interface SettleInfraFailureOpts {
  store: InfraReadStore & Pick<ReviewJobStore, "requeueInfra" | "saveResult">;
  row: ReviewJobRecord;
  leasedBy: string;
  err: unknown;
  failedRunner: string | null;
  nowMs: number;
  harnessMode: string;
  role: InfraRole;
  logger: (message: string) => void;
  /** Terminal reason saved on ladder exhaustion (defaults to the decision reason). */
  exhaustReason?: string | undefined;
  /** Payload generation the lease was taken under; fences the requeue write. */
  expectedGeneration?: number | undefined;
  /** Stated retry delay floor, when the failure carries one outside `EngineFailedError`. */
  retryAfterMs?: number | undefined;
  /** Publish one saved failure; throw to trigger lease expiry and recovery. */
  publish: (saved: ReviewJobRecord, origin: InfraPublishOrigin) => Promise<void>;
  onCancelled?: (row: ReviewJobRecord, settled: boolean) => Promise<void> | void;
  /** Release a fresh issue-work place after a confirmed requeue (pre-model limit waits). */
  onRequeued?: () => Promise<void> | void;
  /** Re-pend a retried/released row (worker provenance; no-op for engine). */
  onRecovery?: () => Promise<void> | void;
}

export interface FailurePublishRecoveryOpts {
  store: InfraReadStore;
  row: ReviewJobRecord;
  leasedBy: string;
  failedRunner?: string | null;
  role: InfraRole;
  logger: (message: string) => void;
  publish: () => Promise<void>;
  onRecovery?: () => Promise<void> | void;
}

/** Publish a saved failure; when publication throws, release the lease and re-pend. */
export async function publishFailureWithRecovery(opts: FailurePublishRecoveryOpts): Promise<void> {
  const { store, row, leasedBy, failedRunner, role, logger } = opts;
  try {
    await opts.publish();
  } catch (publishErr) {
    logger(`${role} infra publish failed ${row.jobKey}: ${errorMessage(publishErr)}`);
    await expireOnUncertain(store, row.id, leasedBy, failedRunner, role, row.jobKey, logger);
    await opts.onRecovery?.();
  }
}

async function publishInfraFailureWithRecovery(
  opts: SettleInfraFailureOpts,
  saved: ReviewJobRecord,
  origin: InfraPublishOrigin
): Promise<void> {
  await publishFailureWithRecovery({
    store: opts.store,
    row: opts.row,
    leasedBy: opts.leasedBy,
    failedRunner: opts.failedRunner,
    role: opts.role,
    logger: opts.logger,
    publish: () => opts.publish(saved, origin),
    ...(opts.onRecovery ? { onRecovery: opts.onRecovery } : {}),
  });
}

/**
 * One shared failed-transition state machine for engine and worker infra
 * failures: requeue on the ordinary ladder or save and publish the terminal
 * failure, reconciling every uncertain write against durable row state.
 */
export async function settleInfraFailure(opts: SettleInfraFailureOpts): Promise<void> {
  const { store, row, leasedBy, err, failedRunner, nowMs, harnessMode, role, logger } = opts;
  const decision = decideInfraRetry(
    effectivePiRetryError(row.error),
    nowMs,
    opts.retryAfterMs ?? (err instanceof EngineFailedError ? err.retryAfterMs : undefined),
    // A GitHub PR-read deferral (jumi#1445) carries the PR-read suffix so
    // lease reclaim preserves the marker and the next lease repeats the
    // fresh-detail checks.
    isGithubPrReadWaitError(err) ? { githubPrReadRetry: true } : undefined
  );
  if (decision.action === "exhaust") {
    const savedOutcome = await saveInfraFailureWithReconcile({
      store,
      row,
      leasedBy,
      result: terminalInfraFailureResult(err, opts.exhaustReason ?? decision.reason, harnessMode),
      failedRunner,
      role,
      logger,
    });
    if (savedOutcome.status === "cancelled") {
      await opts.onCancelled?.(row, savedOutcome.settled);
      return;
    }
    let rowToPublish: ReviewJobRecord | undefined;
    if (savedOutcome.status === "reconciled-saved") rowToPublish = savedOutcome.row;
    else if (savedOutcome.status === "saved") {
      const read = await readRowForFailurePublish({
        store,
        rowId: row.id,
        jobKey: row.jobKey,
        leasedBy,
        failedRunner,
        role,
        logger,
      });
      if (read.status === "row") rowToPublish = read.row;
      else if (read.status === "cancelled") {
        await opts.onCancelled?.(row, read.settled);
        return;
      }
    }
    if (rowToPublish) await publishInfraFailureWithRecovery(opts, rowToPublish, "exhaust");
    else await opts.onRecovery?.();
    return;
  }
  const piAttempt = piInfraAttempt(err);
  const outcome = await requeueInfraAfterFailure({
    store,
    row,
    leasedBy,
    backoffMs: decision.backoffMs,
    marker: decision.marker,
    count: decision.count,
    now: new Date(nowMs),
    failedRunner,
    ...(piAttempt ? { stamp: { harnessMode: "pi", piAttempt } } : {}),
    ...(opts.expectedGeneration !== undefined ? { fence: { generation: opts.expectedGeneration } } : {}),
    role,
    logger,
  });
  if (outcome.status === "requeued") {
    logger(`infra-retry ${row.jobKey} backoff=${decision.backoffMs} n=${decision.count}`);
    await opts.onRequeued?.();
    await opts.onRecovery?.();
  } else if (outcome.status === "reconciled-queued") {
    await opts.onRequeued?.();
    await opts.onRecovery?.();
  } else if (outcome.status === "saved-result") {
    await publishInfraFailureWithRecovery(opts, outcome.row, "saved-result");
  } else if (outcome.status === "cancelled") {
    await opts.onCancelled?.(row, outcome.settled);
  } else if (outcome.status === "failed" || outcome.status === "uncertain") {
    await opts.onRecovery?.();
  }
}
