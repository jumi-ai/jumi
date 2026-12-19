/**
 * Pre-dispatch fences for one leased worker tick.
 *
 * The tick awaits latch-gate and fresh-admission store/forge reads
 * between the lease and dispatch. A router cancel or a lease loss
 * landing during those reads must stand the tick down before any
 * child starts: otherwise the run does checkout/setup/model work
 * until the next heartbeat, or runs concurrently with the
 * replacement lease. Both fences fail open on a read error like the
 * original pre-dispatch cancel check — the heartbeat retries the
 * cancel poll and every run write stays leasedBy-fenced — but a
 * successful read showing the cancel mark or a lost lease always
 * settles or stands down here. A lost lease re-pends provenance for
 * the replacement holder instead of settling under the stale owner.
 */
import { issueJobKey } from "./implement.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import type { IssueJob } from "./types.ts";
import { abandonWorkerProvenance, rependWorkerProvenance } from "./worker_provenance.ts";

export function createDispatchFence(deps: {
  store: ReviewJobStore;
  row: ReviewJobRecord;
  job: IssueJob;
  leasedBy: string;
  logger: (message: string) => void;
  stopHeartbeat: () => void;
  settleObservedCancel: (owner: string, repo: string, issueNumber: number, jobKey: string) => Promise<boolean>;
}) {
  const { store, row, job, leasedBy, logger, stopHeartbeat, settleObservedCancel } = deps;
  const jobKey = issueJobKey(job);

  async function settleIfCancelled(cancelObserved: boolean): Promise<boolean> {
    let observed = cancelObserved;
    try {
      if (await store.isCancelRequested(row.id)) observed = true;
    } catch {
      // Fall through and run; the heartbeat poll retries the read.
    }
    if (!observed) return false;
    stopHeartbeat();
    await settleObservedCancel(job.owner, job.repo, job.issueNumber, jobKey);
    await abandonWorkerProvenance(store, row.id, "job cancelled before run without push");
    return true;
  }

  return {
    /** Cancel landed before dispatch: settle without starting a child. */
    cancelBeforeDispatch: (cancelObserved: boolean): Promise<boolean> => settleIfCancelled(cancelObserved),
    /**
     * Recheck lease ownership, then the cancel mark, after the fresh
     * admission reads and before dispatching the admitted run.
     */
    afterAdmission: async (cancelObserved: boolean): Promise<boolean> => {
      let leaseLost = false;
      try {
        const current = await store.get(row.id);
        leaseLost = current?.state !== "leased" || current.leasedBy !== leasedBy;
      } catch {
        // Fall through and run; heartbeat/report fences retry.
      }
      if (leaseLost) {
        stopHeartbeat();
        logger(`${jobKey} cancelled`);
        await rependWorkerProvenance(store, row.id);
        return true;
      }
      return settleIfCancelled(cancelObserved);
    },
  };
}
