/**
 * Worker settlement for GitHub Pi visibility waits and exhausted retries
 * (jumi#1442). Cancellation settles the owned row before running the shared
 * worker cleanup and provenance abandonment; exhaustion saves the visibility
 * error, settles a visible skip with normal wake and best-effort sit handling,
 * and reconciles every uncertain write without replacing a saved result.
 */
import { recordJobCompleted } from "./control_metrics.ts";
import { settleVisibilityExhaustedCore } from "./pi_visibility_tick_core.ts";
import type { IssueApi } from "./ports.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { rememberSitBestEffort } from "./router_sits.ts";
import type { OwnedWorkerCancelSettler } from "./worker_cancel_settle.ts";
import { abandonWorkerProvenance } from "./worker_provenance.ts";

type WorkerVisibilityConfig = { botUsername: string; home: string };

async function workerVisibilitySkipEffects(opts: {
  store: ReviewJobStore;
  row: ReviewJobRecord;
  reason: string;
  logger: (message: string) => void;
}): Promise<void> {
  const { store, row, reason, logger } = opts;
  await rememberSitBestEffort(store.sits, row.owner, row.repo, row.issueNumber ?? 0, reason, logger);
  recordJobCompleted(row.kind, "skipped");
  logger(`visibility-exhausted ${row.jobKey}: ${reason}`);
  await abandonWorkerProvenance(store, row.id, "github rate-limit exhausted without push");
}

export async function settleWorkerVisibilityExhausted(opts: {
  store: ReviewJobStore;
  api: IssueApi;
  config: WorkerVisibilityConfig;
  row: ReviewJobRecord;
  leasedBy: string;
  reason: string;
  logger: (message: string) => void;
  cancelSettler?: OwnedWorkerCancelSettler | undefined;
}): Promise<boolean> {
  const { store, row, leasedBy, reason, logger, cancelSettler } = opts;
  return settleVisibilityExhaustedCore({
    store,
    row,
    leasedBy,
    role: "worker",
    reason,
    logger,
    harnessMode: "pi",
    markSkipped: async (target, leaseOwner, skipReason) => {
      cancelSettler?.noteTerminalWriteAttempt();
      try {
        return await store.markPublished(target.id, leaseOwner, { state: "skipped", reason: skipReason });
      } catch (markErr) {
        if (cancelSettler) await cancelSettler.noteTerminalWriteFailure(markErr);
        throw markErr;
      }
    },
    onSkipped: (current) => workerVisibilitySkipEffects({ store, row: current, reason, logger }),
    onCancelled: async () => {
      if (cancelSettler) {
        await cancelSettler.settle();
        return;
      }
      await abandonWorkerProvenance(store, row.id, "job cancelled");
    },
    onForeignPersisted: async () => false,
  });
}
