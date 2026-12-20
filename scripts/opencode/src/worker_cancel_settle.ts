/**
 * Owned worker cancellation settlement for the GitHub visibility tick
 * (jumi#1441).
 *
 * The tick's owner-list preflight runs before the worker tick has built its
 * heartbeat/abort state, so its cancellation settlement cannot go through
 * that state: this helper is deliberately free of it and re-reads the
 * durable row instead. Only a reread that still shows this worker's lease
 * on the same generation may settle, and only a proven settlement (the
 * cancelled ack, or a reread showing `cancelled` after a refused/lost-ack
 * write) runs the normal worker cleanup exactly once for this attempt.
 * Every other outcome — a missing row, a changed lease owner, a superseded
 * generation, an empty/failed/throwing read, or a still-unsettled lease —
 * returns `false` with no cleanup, leaving the lease to ordinary recovery,
 * which checks cancellation again. Cleanup effects are the shared
 * upsert/claim/checkpoint/hold/intent writes, so a proven commit found on
 * reread is honored once here rather than replayed blindly.
 */

import { payloadGenerationOf } from "./followup_wake_causes.ts";
import type { IssueApi } from "./ports.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";
import { runWorkerCancelCleanup } from "./worker_infra_settle.ts";
import { abandonWorkerProvenance } from "./worker_provenance.ts";

function sameWork(current: ReviewJobRecord, row: ReviewJobRecord): boolean {
  return (
    current.id === row.id &&
    current.owner === row.owner &&
    current.repo === row.repo &&
    current.issueNumber === row.issueNumber &&
    current.prNumber === row.prNumber &&
    payloadGenerationOf(current.payload) === payloadGenerationOf(row.payload)
  );
}

async function runCancelCleanupOnce(opts: {
  store: ReviewJobStore;
  api: IssueApi;
  config: { botUsername: string; home: string };
  row: ReviewJobRecord;
  logger: (message: string) => void;
}): Promise<void> {
  try {
    await runWorkerCancelCleanup({
      api: opts.api,
      store: opts.store,
      config: opts.config,
      row: opts.row,
      logger: opts.logger,
    });
  } catch (cleanupErr) {
    // The row stays cancelled; a cleanup failure never reopens it.
    opts.logger(`cancel cleanup failed ${opts.row.jobKey}: ${errorMessage(cleanupErr)}`);
  }
  await abandonWorkerProvenance(opts.store, opts.row.id, "job cancelled");
  opts.logger(`${opts.row.jobKey} cancelled`);
}

/**
 * Settle a durably requested cancellation on this worker's current lease.
 * Returns true only when this worker's settlement is proven (and its
 * cleanup has run); false means no authority or no proof — no cleanup ran.
 */
export async function settleOwnedWorkerCancel(opts: {
  store: ReviewJobStore;
  api: IssueApi;
  config: { botUsername: string; home: string };
  row: ReviewJobRecord;
  leasedBy: string;
  logger: (message: string) => void;
}): Promise<boolean> {
  const { store, row, leasedBy, logger } = opts;
  let current: ReviewJobRecord | undefined;
  try {
    current = await store.get(row.id);
  } catch (readErr) {
    logger(`worker cancel ownership reread failed ${row.jobKey}: ${errorMessage(readErr)}`);
    return false;
  }
  if (!current) {
    logger(`worker cancel ownership reread found no row ${row.jobKey}`);
    return false;
  }
  if (!sameWork(current, row)) {
    logger(`worker cancel stale ${row.jobKey}: row work or generation changed`);
    return false;
  }
  if (current.state === "cancelled") {
    // A settlement committed during this lease (terminal-write race or a
    // lost acknowledgement above us) still owes this tick its cleanup.
    await runCancelCleanupOnce({ ...opts, row: current });
    return true;
  }
  if (current.state !== "leased" || current.leasedBy !== leasedBy) {
    logger(`worker cancel stale ${row.jobKey}: lease no longer owned`);
    return false;
  }
  if (current.cancelRequested !== true) {
    let requested: boolean;
    try {
      const value: unknown = await store.isCancelRequested(row.id);
      if (typeof value !== "boolean") {
        logger(`worker cancel check returned no answer ${row.jobKey}`);
        return false;
      }
      requested = value;
    } catch (readErr) {
      logger(`worker cancel check failed ${row.jobKey}: ${errorMessage(readErr)}`);
      return false;
    }
    if (!requested) return false;
  }
  try {
    await store.markCancelled(row.id, leasedBy);
  } catch (settleErr) {
    logger(`worker cancel settle failed ${row.jobKey}: ${errorMessage(settleErr)}`);
    let after: ReviewJobRecord | undefined;
    try {
      after = await store.get(row.id);
    } catch (rereadErr) {
      logger(`worker cancel settle reread failed ${row.jobKey}: ${errorMessage(rereadErr)}`);
      return false;
    }
    if (!after || !sameWork(after, row) || after.state !== "cancelled") return false;
    await runCancelCleanupOnce({ ...opts, row: after });
    return true;
  }
  await runCancelCleanupOnce({ ...opts, row: current });
  return true;
}
