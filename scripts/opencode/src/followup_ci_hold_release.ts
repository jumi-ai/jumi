/**
 * Durable consumption and release for follow-up CI holds.
 *
 * A hold is consumed only after the equivalent worker job or pending wake
 * cause is durable in `review_jobs` or `follow_up_wake_causes`. Every write is
 * conditional on the observed hold row; a zero-row match or an unreadable
 * conflict yields to the next due pass instead of deleting or rescheduling a
 * newer refresher. After a write error the row is reread to confirm the
 * effect or defer the outstanding step.
 */
import {
  deleteFollowUpCiHold,
  type FollowUpCiHoldRow,
  findFollowUpCiHold,
  holdRowMatches,
  rearmFollowUpCiHold,
  setFollowUpCiHoldDelivery,
} from "./followup_ci_hold.ts";
import { followUpHoldWriteRetryDueMs } from "./followup_ci_hold_schedule.ts";
import { type DurableWakeTarget, durableWakeState } from "./followup_ci_hold_wake.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";

export { durableWakeState, hasDurableWakeReader } from "./followup_ci_hold_wake.ts";

export type HoldWorkerEnqueue = {
  enqueue: (
    job: IssueJob
  ) =>
    | { key: string; queued: boolean; deferred?: boolean }
    | Promise<{ key: string; queued: boolean; deferred?: boolean }>;
};

export const FOLLOWUP_CI_HOLD_RETIRE_MARKER = "followup-ci-hold-retire-pending";

export async function writeHoldDueMs(
  store: object,
  hold: FollowUpCiHoldRow,
  dueMs: number,
  logger: (message: string) => void
): Promise<"done" | "gone" | "stale" | "retained" | "unknown"> {
  try {
    const outcome = await rearmFollowUpCiHold(store, hold, dueMs);
    return outcome === "matched" ? "done" : "stale";
  } catch (err) {
    logger(`followup-ci-hold defer write failed for ${hold.jobKey}: ${errorMessage(err)}`);
  }
  try {
    const fresh = await findFollowUpCiHold(store, hold.jobKey);
    if (!fresh) return "gone";
    if (holdRowMatches(fresh, hold, { waitUntilMs: dueMs })) return "done";
    if (holdRowMatches(fresh, hold)) return "retained";
    return "stale";
  } catch (err) {
    logger(`followup-ci-hold defer reread failed for ${hold.jobKey}: ${errorMessage(err)}`);
    return "unknown";
  }
}

export async function deleteHoldDurably(
  store: object,
  hold: FollowUpCiHoldRow,
  logger: (message: string) => void
): Promise<"deleted" | "retained" | "stale" | "unknown"> {
  try {
    const outcome = await deleteFollowUpCiHold(store, hold);
    if (outcome === "stale") return "stale";
    try {
      const fresh = await findFollowUpCiHold(store, hold.jobKey);
      if (!fresh) return "deleted";
      return holdRowMatches(fresh, hold) ? "retained" : "stale";
    } catch (err) {
      logger(`followup-ci-hold delete reread failed for ${hold.jobKey}: ${errorMessage(err)}`);
      return "deleted";
    }
  } catch (err) {
    logger(`followup-ci-hold delete write failed for ${hold.jobKey}: ${errorMessage(err)}`);
  }
  try {
    const fresh = await findFollowUpCiHold(store, hold.jobKey);
    if (!fresh) return "deleted";
    if (holdRowMatches(fresh, hold)) return "retained";
    return "stale";
  } catch (err) {
    logger(`followup-ci-hold delete reread failed for ${hold.jobKey}: ${errorMessage(err)}`);
    return "unknown";
  }
}

async function deferRetireStep(
  store: object,
  hold: FollowUpCiHoldRow,
  state: "retained" | "unknown",
  nowMs: number,
  logger: (message: string) => void
): Promise<"deleted" | "retained" | "stale" | "unknown"> {
  const deferred = await writeHoldDueMs(store, hold, followUpHoldWriteRetryDueMs(nowMs), logger);
  if (deferred === "gone") return "deleted";
  if (deferred === "stale") return "stale";
  if (deferred === "unknown") return "unknown";
  return state;
}

export async function retireHoldDurably(
  store: object,
  hold: FollowUpCiHoldRow,
  nowMs: number,
  logger: (message: string) => void
): Promise<"deleted" | "retained" | "stale" | "unknown"> {
  const state = await deleteHoldDurably(store, hold, logger);
  if (state === "deleted" || state === "stale") return state;

  try {
    const outcome = await setFollowUpCiHoldDelivery(store, hold, FOLLOWUP_CI_HOLD_RETIRE_MARKER);
    if (outcome === "stale") return "stale";
  } catch (err) {
    logger(`followup-ci-hold retire marker failed for ${hold.jobKey}: ${errorMessage(err)}`);
    try {
      const fresh = await findFollowUpCiHold(store, hold.jobKey);
      if (!fresh) return "deleted";
      if (!holdRowMatches(fresh, hold, { delivery: FOLLOWUP_CI_HOLD_RETIRE_MARKER })) {
        if (holdRowMatches(fresh, hold)) return deferRetireStep(store, hold, state, nowMs, logger);
        return "stale";
      }
    } catch (rereadErr) {
      logger(`followup-ci-hold retire marker reread failed for ${hold.jobKey}: ${errorMessage(rereadErr)}`);
      return deferRetireStep(store, hold, state, nowMs, logger);
    }
  }

  const marked = { ...hold, delivery: FOLLOWUP_CI_HOLD_RETIRE_MARKER };
  const reread = await writeHoldDueMs(store, marked, followUpHoldWriteRetryDueMs(nowMs), logger);
  if (reread === "gone") return "deleted";
  if (reread === "stale") return "stale";
  if (reread === "unknown") return "unknown";
  return state;
}

async function claimHoldDelivery(
  store: object,
  hold: FollowUpCiHoldRow,
  delivery: string,
  logger: (message: string) => void
): Promise<"done" | "gone" | "stale" | "unknown"> {
  const targetDelivery = delivery.trim() ? delivery : hold.delivery;
  try {
    const outcome = await setFollowUpCiHoldDelivery(store, hold, targetDelivery);
    return outcome === "matched" ? "done" : "stale";
  } catch (err) {
    logger(`followup-ci-hold delivery write failed for ${hold.jobKey}: ${errorMessage(err)}`);
  }
  try {
    const fresh = await findFollowUpCiHold(store, hold.jobKey);
    if (!fresh) return "gone";
    if (holdRowMatches(fresh, hold, { delivery: targetDelivery })) return "done";
    if (holdRowMatches(fresh, hold)) return "unknown";
    return "stale";
  } catch {
    return "unknown";
  }
}

async function verifiedHoldWait(store: object, hold: FollowUpCiHoldRow, nowMs: number): Promise<boolean | "unknown"> {
  try {
    const fresh = await findFollowUpCiHold(store, hold.jobKey);
    if (!fresh) return false;
    if (
      fresh.owner !== hold.owner ||
      fresh.repo !== hold.repo ||
      fresh.prNumber !== hold.prNumber ||
      fresh.headSha !== hold.headSha
    ) {
      return false;
    }
    if (fresh.delivery === FOLLOWUP_CI_HOLD_RETIRE_MARKER) return false;
    if (!Number.isFinite(fresh.waitUntilMs) || fresh.waitUntilMs <= nowMs) return false;
    return true;
  } catch {
    return "unknown";
  }
}

export interface ReleaseHoldResult {
  status: "released" | "waiting" | "error";
  key: string;
  queued: boolean;
  deferred?: boolean;
  holdDeleted: boolean;
  holdChanged?: boolean;
  reason?: string;
  error?: unknown;
}

/**
 * Release one held wake: claim the observed row, enqueue (or confirm an
 * ambiguous prior commit), confirm the equivalent worker job or pending cause,
 * then consume the hold. Conflicts and uncertainties report an error unless a
 * verified durable wake or future hold wait covers the request.
 */
export async function releaseHoldDurably(opts: {
  store: object;
  workerQueue: HoldWorkerEnqueue;
  hold: FollowUpCiHoldRow;
  job: IssueJob;
  logger: (message: string) => void;
  nowMs: number;
}): Promise<ReleaseHoldResult> {
  const { store, workerQueue, hold, job, logger, nowMs } = opts;
  const jobKey = hold.jobKey;
  const delivery = job.delivery ?? "";
  let held: FollowUpCiHoldRow = hold;
  const target: DurableWakeTarget = {
    jobKey,
    delivery,
    owner: hold.owner,
    repo: hold.repo,
    prNumber: hold.prNumber,
  };

  const coveredOrError = async (reason: string, error: unknown, holdChanged: boolean): Promise<ReleaseHoldResult> => {
    const wake = await durableWakeState(store, target);
    if (wake === "job" || wake === "cause") {
      return {
        status: "released",
        key: jobKey,
        queued: false,
        ...(wake === "cause" ? { deferred: true } : {}),
        holdDeleted: false,
        ...(holdChanged ? { holdChanged: true } : {}),
        ...(error !== undefined ? { error } : {}),
      };
    }
    const wait = await verifiedHoldWait(store, hold, nowMs);
    if (wait === true) {
      return {
        status: "waiting",
        key: jobKey,
        queued: false,
        holdDeleted: false,
        ...(holdChanged ? { holdChanged: true } : {}),
        reason,
        ...(error !== undefined ? { error } : {}),
      };
    }
    const unreadable = wake === "unknown" || wake === "unavailable" || wait === "unknown";
    return {
      status: "error",
      key: jobKey,
      queued: false,
      holdDeleted: false,
      ...(holdChanged ? { holdChanged: true } : {}),
      reason: unreadable ? `${reason}; durability unreadable` : reason,
      ...(error !== undefined ? { error } : {}),
    };
  };

  const defer = async (reason: string, error?: unknown): Promise<ReleaseHoldResult> => {
    const state = await writeHoldDueMs(store, held, followUpHoldWriteRetryDueMs(nowMs), logger);
    if (state === "gone") {
      return {
        status: "error",
        key: jobKey,
        queued: false,
        holdDeleted: false,
        reason: "hold gone before release was durable",
        ...(error !== undefined ? { error } : {}),
      };
    }
    if (state === "stale") return coveredOrError("hold changed before release was durable", error, true);
    if (state === "done") {
      return {
        status: "waiting",
        key: jobKey,
        queued: false,
        holdDeleted: false,
        reason,
        ...(error !== undefined ? { error } : {}),
      };
    }
    if (state === "retained") {
      const wait = await verifiedHoldWait(store, hold, nowMs);
      if (wait === true) {
        return {
          status: "waiting",
          key: jobKey,
          queued: false,
          holdDeleted: false,
          reason,
          ...(error !== undefined ? { error } : {}),
        };
      }
      return {
        status: "error",
        key: jobKey,
        queued: false,
        holdDeleted: false,
        reason,
        ...(error !== undefined ? { error } : {}),
      };
    }
    return coveredOrError(reason, error, false);
  };

  // Persist the release delivery before any wake can become durable so a
  // later durable read (including after a restart) confirms that delivery
  // instead of releasing the hold a second time under the old one. This
  // conditional claim also verifies ownership before the enqueue.
  const deliveryState = await claimHoldDelivery(store, hold, delivery, logger);
  if (deliveryState === "gone") {
    const wake = await durableWakeState(store, target);
    if (wake === "job" || wake === "cause") {
      return {
        status: "released",
        key: jobKey,
        queued: false,
        ...(wake === "cause" ? { deferred: true } : {}),
        holdDeleted: true,
      };
    }
    const reason =
      wake === "unknown" || wake === "unavailable"
        ? "hold gone and release durability unreadable"
        : "hold gone without durable wake";
    return { status: "error", key: jobKey, queued: false, holdDeleted: false, reason };
  }
  if (deliveryState === "stale") return coveredOrError("hold changed before release", undefined, true);
  if (deliveryState === "unknown") {
    return defer("release delivery write uncertain");
  }
  held = delivery && hold.delivery !== delivery ? { ...hold, delivery } : hold;

  const consume = async (queued: boolean, deferred: boolean | undefined): Promise<ReleaseHoldResult> => {
    const deleted = await deleteHoldDurably(store, held, logger);
    if (deleted === "deleted") {
      return { status: "released", key: jobKey, queued, ...(deferred ? { deferred } : {}), holdDeleted: true };
    }
    if (deleted === "stale") {
      return {
        status: "released",
        key: jobKey,
        queued,
        ...(deferred ? { deferred } : {}),
        holdDeleted: false,
        holdChanged: true,
      };
    }
    const reread = await writeHoldDueMs(store, held, followUpHoldWriteRetryDueMs(nowMs), logger);
    if (reread === "gone") {
      return { status: "released", key: jobKey, queued, ...(deferred ? { deferred } : {}), holdDeleted: true };
    }
    if (reread === "stale") {
      return {
        status: "released",
        key: jobKey,
        queued,
        ...(deferred ? { deferred } : {}),
        holdDeleted: false,
        holdChanged: true,
      };
    }
    logger(
      `followup-ci-hold release durable ${jobKey}; hold ${
        deleted === "retained" ? "retained for delete retry" : "delete state uncertain"
      }`
    );
    return { status: "released", key: jobKey, queued, ...(deferred ? { deferred } : {}), holdDeleted: false };
  };

  const first = await durableWakeState(store, target);
  if (first === "job" || first === "cause") {
    return consume(false, first === "cause" ? true : undefined);
  }
  if (first === "unknown" || first === "unavailable") {
    return defer("release durability unreadable");
  }

  const ownership = await claimHoldDelivery(store, held, held.delivery, logger);
  if (ownership === "stale" || ownership === "gone") {
    return coveredOrError("hold changed before release enqueue", undefined, true);
  }
  if (ownership === "unknown") return defer("release ownership write uncertain");

  let result: { key: string; queued: boolean; deferred?: boolean } | undefined;
  let enqueueError: unknown;
  try {
    result = await workerQueue.enqueue(job);
  } catch (err) {
    enqueueError = err;
  }
  if (enqueueError !== undefined) {
    const committed = await durableWakeState(store, target);
    if (committed === "job" || committed === "cause") {
      logger(`followup-ci-hold release ${jobKey} committed despite enqueue error: ${errorMessage(enqueueError)}`);
      return consume(committed === "job", committed === "cause" ? true : undefined);
    }
    logger(`followup-ci-hold release enqueue failed for ${jobKey}: ${errorMessage(enqueueError)}`);
    return defer(errorMessage(enqueueError), enqueueError);
  }

  const confirmed = await durableWakeState(store, target);
  if (confirmed === "job" || confirmed === "cause") {
    return consume(
      result?.queued ?? confirmed === "job",
      result?.deferred ?? (confirmed === "cause" ? true : undefined)
    );
  }
  logger(`followup-ci-hold release ${jobKey} not confirmed after enqueue (state=${confirmed})`);
  const deferred = await defer(`release not confirmed (${confirmed})`);
  return { ...deferred, key: result?.key ?? jobKey };
}
