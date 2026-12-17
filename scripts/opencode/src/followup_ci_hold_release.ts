/**
 * Durable consumption and release for follow-up CI holds.
 *
 * A hold is consumed only after the equivalent worker job or pending wake
 * cause is durable in `review_jobs` or `follow_up_wake_causes`. Failed or
 * uncertain writes reread durable state, retry only the outstanding step, and
 * keep the hold for a backed-off later pass instead of deleting it first.
 */
import {
  deleteFollowUpCiHold,
  type FollowUpCiHoldRow,
  findFollowUpCiHold,
  rearmFollowUpCiHold,
  setFollowUpCiHoldDelivery,
} from "./followup_ci_hold.ts";
import { followUpHoldWriteRetryDueMs } from "./followup_ci_hold_schedule.ts";
import { resolveFollowUpWakeCauseId } from "./followup_wake_causes.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";

export type HoldWorkerEnqueue = {
  enqueue: (
    job: IssueJob
  ) =>
    | { key: string; queued: boolean; deferred?: boolean }
    | Promise<{ key: string; queued: boolean; deferred?: boolean }>;
};

export type DurableWakeState = "job" | "cause" | "none" | "unavailable" | "unknown";

export interface DurableWakeTarget {
  jobKey: string;
  delivery: string;
  owner?: string;
  repo?: string;
  prNumber?: number;
  causeId?: string;
}

function asRows<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === "object" && Array.isArray((value as { rows?: unknown }).rows)) {
    return (value as { rows: T[] }).rows;
  }
  return [];
}

function field(row: unknown, key: string): unknown {
  if (!row || typeof row !== "object") return undefined;
  return (row as Record<string, unknown>)[key];
}

interface WakeCauseRowLike {
  state?: unknown;
}

interface WakeCauseReader {
  get?: (jobKey: string, causeId: string) => Promise<WakeCauseRowLike | undefined>;
}

interface RowReader {
  listRowsForNumber?: (
    owner: string,
    repo: string,
    number: number,
    limit?: number
  ) => Promise<Array<Record<string, unknown>>>;
  listInflight?: (limit?: number) => Promise<Array<Record<string, unknown>>>;
}

interface SqlLike {
  unsafe?: (query: string, params?: unknown[]) => Promise<unknown>;
}

interface HoldStoreShape extends WakeCauseReader, RowReader {
  sql?: SqlLike;
  wakeCauses?: WakeCauseReader;
}

/**
 * True when `durableWakeState` can read both the job ledger and wake causes
 * from this store. A hold created against a store without them could never
 * confirm a release, so admission falls back to ordinary enqueue instead.
 */
export function hasDurableWakeReader(store: object): boolean {
  const shaped = store as HoldStoreShape;
  const hasSql = Boolean(shaped.sql && typeof shaped.sql.unsafe === "function");
  const hasCauses = hasSql || Boolean(shaped.wakeCauses && typeof shaped.wakeCauses.get === "function");
  const hasJobs = hasSql || typeof shaped.listRowsForNumber === "function" || typeof shaped.listInflight === "function";
  return hasCauses && hasJobs;
}

/** Check whether the release job or a pending wake cause is durable. */
export async function durableWakeState(store: object, target: DurableWakeTarget): Promise<DurableWakeState> {
  const delivery = target.delivery.trim();
  const causeId = target.causeId ?? (delivery ? resolveFollowUpWakeCauseId({ delivery }) : undefined);
  const shaped = store as HoldStoreShape;
  const wakeCauses = shaped.wakeCauses;
  const listRows = shaped.listRowsForNumber;
  const listInflight = shaped.listInflight;
  const sqlUnsafe =
    shaped.sql && typeof shaped.sql.unsafe === "function" ? shaped.sql.unsafe.bind(shaped.sql) : undefined;
  let queried = false;
  let causePromoted = false;

  if (wakeCauses && typeof wakeCauses.get === "function" && causeId) {
    queried = true;
    try {
      const cause = await wakeCauses.get(target.jobKey, causeId);
      if (cause) {
        const state = String(cause.state ?? "").toLowerCase();
        if (state === "pending") return "cause";
        if (state === "promoted") causePromoted = true;
      }
    } catch {
      return "unknown";
    }
  }
  if (typeof listRows === "function" && target.owner && target.repo && typeof target.prNumber === "number") {
    queried = true;
    try {
      const rows = await listRows.call(store, target.owner, target.repo, target.prNumber, 50);
      if (
        rows.some((row) => {
          const key = field(row, "jobKey") ?? field(row, "job_key");
          return String(key ?? "") === target.jobKey && String(field(row, "delivery") ?? "") === delivery;
        })
      ) {
        return "job";
      }
    } catch {
      return "unknown";
    }
  } else if (typeof listInflight === "function") {
    queried = true;
    try {
      const rows = await listInflight.call(store, 500);
      if (
        rows.some(
          (row) =>
            String(field(row, "jobKey") ?? field(row, "job_key") ?? "") === target.jobKey &&
            String(field(row, "delivery") ?? "") === delivery
        )
      ) {
        return "job";
      }
    } catch {
      return "unknown";
    }
  } else if (sqlUnsafe) {
    queried = true;
    let failed = false;
    if (causeId) {
      try {
        const rows = asRows<Record<string, unknown>>(
          await sqlUnsafe(`SELECT state FROM follow_up_wake_causes WHERE job_key = $1 AND cause_id = $2 LIMIT 1`, [
            target.jobKey,
            causeId,
          ])
        );
        const row = rows[0];
        if (row) {
          const state = String(row.state ?? "").toLowerCase();
          if (state === "pending") return "cause";
          if (state === "promoted") causePromoted = true;
        }
      } catch (err) {
        if (!/does not exist/i.test(errorMessage(err))) failed = true;
      }
    }
    try {
      const rows = asRows<Record<string, unknown>>(
        await sqlUnsafe(`SELECT 1 AS one FROM review_jobs WHERE job_key = $1 AND delivery = $2 LIMIT 1`, [
          target.jobKey,
          delivery,
        ])
      );
      if (rows.length > 0) return "job";
    } catch (err) {
      if (!/does not exist/i.test(errorMessage(err))) failed = true;
    }
    if (failed) return "unknown";
  }
  if (causePromoted) return "cause";
  if (queried) return "none";
  return "unavailable";
}

export async function writeHoldDueMs(
  store: object,
  hold: FollowUpCiHoldRow,
  dueMs: number,
  logger: (message: string) => void
): Promise<"done" | "gone" | "retained" | "unknown"> {
  try {
    await rearmFollowUpCiHold(store, hold.jobKey, dueMs);
  } catch (err) {
    logger(`followup-ci-hold defer write failed for ${hold.jobKey}: ${errorMessage(err)}`);
  }
  try {
    const fresh = await findFollowUpCiHold(store, hold.jobKey);
    if (!fresh) return "gone";
    if (fresh.waitUntilMs === dueMs) return "done";
    return "retained";
  } catch (err) {
    logger(`followup-ci-hold defer reread failed for ${hold.jobKey}: ${errorMessage(err)}`);
    return "unknown";
  }
}

export async function deleteHoldDurably(
  store: object,
  hold: FollowUpCiHoldRow,
  logger: (message: string) => void
): Promise<"deleted" | "retained" | "unknown"> {
  try {
    await deleteFollowUpCiHold(store, hold.jobKey);
  } catch (err) {
    logger(`followup-ci-hold delete write failed for ${hold.jobKey}: ${errorMessage(err)}`);
  }
  try {
    const fresh = await findFollowUpCiHold(store, hold.jobKey);
    if (!fresh) return "deleted";
    return "retained";
  } catch (err) {
    logger(`followup-ci-hold delete reread failed for ${hold.jobKey}: ${errorMessage(err)}`);
    return "unknown";
  }
}

export const FOLLOWUP_CI_HOLD_RETIRE_MARKER = "followup-ci-hold-retire-pending";

export async function retireHoldDurably(
  store: object,
  hold: FollowUpCiHoldRow,
  nowMs: number,
  logger: (message: string) => void
): Promise<"deleted" | "retained" | "unknown"> {
  const state = await deleteHoldDurably(store, hold, logger);
  if (state === "deleted") return "deleted";
  try {
    await setFollowUpCiHoldDelivery(store, hold.jobKey, FOLLOWUP_CI_HOLD_RETIRE_MARKER);
  } catch (err) {
    logger(`followup-ci-hold retire marker failed for ${hold.jobKey}: ${errorMessage(err)}`);
  }
  const reread = await writeHoldDueMs(store, hold, followUpHoldWriteRetryDueMs(nowMs), logger);
  if (reread === "gone") return "deleted";
  return state;
}

async function updateHoldDelivery(
  store: object,
  hold: FollowUpCiHoldRow,
  delivery: string,
  logger: (message: string) => void
): Promise<"done" | "gone" | "unknown"> {
  if (!delivery || hold.delivery === delivery) return "done";
  try {
    await setFollowUpCiHoldDelivery(store, hold.jobKey, delivery);
    return "done";
  } catch (err) {
    logger(`followup-ci-hold delivery write failed for ${hold.jobKey}: ${errorMessage(err)}`);
  }
  try {
    const fresh = await findFollowUpCiHold(store, hold.jobKey);
    if (!fresh) return "gone";
    return fresh.delivery === delivery ? "done" : "unknown";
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
  reason?: string;
  error?: unknown;
}

/**
 * Release one held wake: enqueue (or confirm an ambiguous prior commit) first,
 * confirm the equivalent worker job or pending cause, then consume the hold.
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
  const target: DurableWakeTarget = {
    jobKey,
    delivery,
    owner: hold.owner,
    repo: hold.repo,
    prNumber: hold.prNumber,
  };

  const defer = async (reason: string, error?: unknown): Promise<ReleaseHoldResult> => {
    const state = await writeHoldDueMs(store, hold, followUpHoldWriteRetryDueMs(nowMs), logger);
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
    return {
      status: state === "done" || state === "retained" ? "waiting" : "error",
      key: jobKey,
      queued: false,
      holdDeleted: false,
      reason,
      ...(error !== undefined ? { error } : {}),
    };
  };

  // Persist the release delivery before any wake can become durable so a
  // later durable read (including after a restart) confirms that delivery
  // instead of releasing the hold a second time under the old one.
  const deliveryState = await updateHoldDelivery(store, hold, delivery, logger);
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
  if (deliveryState === "unknown") {
    return defer("release delivery write uncertain");
  }
  const held = delivery && hold.delivery !== delivery ? { ...hold, delivery } : hold;

  const consume = async (queued: boolean, deferred: boolean | undefined): Promise<ReleaseHoldResult> => {
    const deleted = await deleteHoldDurably(store, held, logger);
    if (deleted === "deleted") {
      return { status: "released", key: jobKey, queued, ...(deferred ? { deferred } : {}), holdDeleted: true };
    }
    const reread = await writeHoldDueMs(store, held, followUpHoldWriteRetryDueMs(nowMs), logger);
    if (reread === "gone") {
      return { status: "released", key: jobKey, queued, ...(deferred ? { deferred } : {}), holdDeleted: true };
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
