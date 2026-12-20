/**
 * Worker settlement for GitHub Pi visibility waits and exhausted retries
 * (jumi#1442). Cancellation settles the owned row before running the shared
 * worker cleanup and provenance abandonment; exhaustion saves the visibility
 * error, settles a visible skip with normal wake and best-effort sit handling,
 * and reconciles every uncertain write without replacing a saved result.
 */
import { recordJobCompleted } from "./control_metrics.ts";
import {
  expireVisibilityLeaseLogged,
  readVisibilityRowLogged,
  settleVisibilityExhaustedCore,
} from "./pi_visibility_tick_core.ts";
import type { IssueApi } from "./ports.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { rememberSitBestEffort } from "./router_sits.ts";
import { errorMessage } from "./util/error.ts";
import { runWorkerCancelCleanup } from "./worker_infra_settle.ts";
import { abandonWorkerProvenance } from "./worker_provenance.ts";

type WorkerVisibilityConfig = { botUsername: string; home: string };

async function cancelCleanupBestEffort(opts: {
  api: IssueApi;
  store: ReviewJobStore;
  config: WorkerVisibilityConfig;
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
  } catch (err) {
    opts.logger(`worker visibility cancel cleanup failed ${opts.row.jobKey}: ${errorMessage(err)}`);
  }
}

export async function settleWorkerVisibilityCancel(opts: {
  store: ReviewJobStore;
  api: IssueApi;
  config: WorkerVisibilityConfig;
  row: ReviewJobRecord;
  leasedBy: string;
  logger: (message: string) => void;
  abortAndKill?: (() => void) | undefined;
}): Promise<boolean> {
  const { store, api, config, row, leasedBy, logger } = opts;
  opts.abortAndKill?.();
  let settled = false;
  try {
    const ack = (await store.markCancelled(row.id, leasedBy)) as unknown;
    if (ack === false) throw new Error("refused by ledger");
    settled = true;
  } catch (err) {
    logger(`worker visibility cancel settle failed ${row.jobKey}: ${errorMessage(err)}`);
    const read = await readVisibilityRowLogged(
      store,
      row.id,
      logger,
      "worker visibility cancel reread failed",
      row.jobKey
    );
    if (!read.ok || !read.row) return true;
    const current = read.row;
    if (current.state === "cancelled") settled = true;
    else if (current.state === "leased" && current.leasedBy === leasedBy) {
      await expireVisibilityLeaseLogged(
        store,
        current,
        leasedBy,
        new Date(),
        logger,
        "worker visibility expire failed"
      );
      await abandonWorkerProvenance(store, row.id, "job cancelled");
      return true;
    } else {
      logger(`worker visibility cancel stopped ${row.jobKey}: lease not owned`);
      return true;
    }
  }
  if (!settled) return false;
  await cancelCleanupBestEffort({ api, store, config, row, logger });
  logger(`${row.jobKey} cancelled`);
  await abandonWorkerProvenance(store, row.id, "job cancelled");
  return true;
}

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
}): Promise<boolean> {
  const { store, api, config, row, leasedBy, reason, logger } = opts;
  return settleVisibilityExhaustedCore({
    store,
    row,
    leasedBy,
    role: "worker",
    reason,
    logger,
    harnessMode: "pi",
    markSkipped: (target, leaseOwner, skipReason) =>
      store.markPublished(target.id, leaseOwner, { state: "skipped", reason: skipReason }),
    onSkipped: (current) => workerVisibilitySkipEffects({ store, row: current, reason, logger }),
    onCancelled: async () => {
      await cancelCleanupBestEffort({ api, store, config, row, logger });
      logger(`${row.jobKey} cancelled`);
      await abandonWorkerProvenance(store, row.id, "job cancelled");
    },
    onForeignPersisted: async () => false,
  });
}
