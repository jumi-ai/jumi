/**
 * Engine terminal settlement for an exhausted GitHub visibility wait
 * (jumi#1356, #1442). The shared reconcile flow lives in
 * `pi_visibility_tick_core.ts`; this adapter saves the visibility error with
 * the engine harness mode, settles the same row as a visible skip (no review
 * handover), and records the board sit best-effort.
 */
import { recordJobCompleted } from "./control_metrics.ts";
import { settleVisibilityExhaustedCore } from "./pi_visibility_tick_core.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { rememberSitBestEffort } from "./router_sits.ts";
import { errorMessage } from "./util/error.ts";

type EngineVisibilityStore = Pick<ReviewJobStore, "get" | "saveResult" | "markPublishedWithHandover" | "expireLease">;

async function settleEffects(
  row: ReviewJobRecord,
  reason: string,
  logger: (message: string) => void,
  store: Pick<ReviewJobStore, "sits">
): Promise<void> {
  recordJobCompleted(row.kind, "skipped");
  await rememberSitBestEffort(store.sits, row.owner, row.repo, row.prNumber, reason, logger);
  logger(`visibility-exhausted ${row.jobKey}: ${reason}`);
}

export async function settleEngineVisibilityExhausted(opts: {
  store: EngineVisibilityStore & Pick<ReviewJobStore, "sits">;
  row: ReviewJobRecord;
  leasedBy: string;
  logger: (message: string) => void;
  reason: string;
  harnessMode?: string | undefined;
}): Promise<boolean> {
  const { store, row, leasedBy, logger, reason } = opts;
  return settleVisibilityExhaustedCore({
    store,
    row,
    leasedBy,
    role: "engine",
    logger,
    reason,
    harnessMode: opts.harnessMode ?? "legacy",
    markSkipped: (target, leaseOwner, skipReason) =>
      store.markPublishedWithHandover(target.id, leaseOwner, { state: "skipped", reason: skipReason }, "skipped"),
    onSkipped: (current) => settleEffects(current, reason, logger, store),
    onCancelled: async (current) => {
      logger(`visibility-exhausted ${current.jobKey}: ${reason}`);
    },
    onForeignPersisted: async (current) => {
      try {
        await store.expireLease(current.id, leasedBy, new Date());
      } catch (err) {
        logger(`engine visibility expire failed ${current.jobKey}: ${errorMessage(err)}`);
      }
      return true;
    },
  });
}
