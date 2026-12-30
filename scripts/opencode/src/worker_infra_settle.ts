/**
 * Worker infrastructure-failure settlement (jumi#1364): requeue on the
 * ordinary ladder or save and publish the terminal failure, reconciling every
 * uncertain write against durable row state. Kept out of worker.ts for the
 * file-size ratchet.
 */

import { recordJobCompleted } from "./control_metrics.ts";
import { resolveWorkerHeld } from "./exhausted_hold.ts";
import { cancelIssueWork } from "./implement.ts";
import {
  piInfraAttempt,
  publishFailureWithRecovery,
  readRowForFailurePublish,
  settleInfraFailure,
} from "./infra_reconcile.ts";
import { releaseIssueWorkOnLimitWait, settleIssueWorkTerminal } from "./issue_work_admission.ts";
import { advancePiFollowUpFailureRound, piFollowUpFailureAdvanceOf } from "./pi_followup_failure.ts";
import type { IssueApi } from "./ports.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import type { SkipLatchStore } from "./skip_latches.ts";
import { errorMessage } from "./util/error.ts";
import { publishWorkerFailureRow } from "./worker_failure_publish.ts";
import { abandonWorkerProvenance, rependWorkerProvenance } from "./worker_provenance.ts";

export interface WorkerInfraSettleOpts {
  store: ReviewJobStore;
  api: IssueApi;
  config: { botUsername: string; home: string; harnessMode?: string };
  row: ReviewJobRecord;
  leasedBy: string;
  err: unknown;
  failedRunner: string | null;
  nowMs: number;
  logger: (message: string) => void;
  skipLatches?: SkipLatchStore;
  /** Terminal reason saved on ladder exhaustion (jumi#1445 PR-read deferrals). */
  exhaustReason?: string | undefined;
  /** Payload generation the lease was taken under; fences the requeue write. */
  expectedGeneration?: number | undefined;
  /** Stated retry delay floor carried by the failure, when any. */
  retryAfterMs?: number | undefined;
}

/**
 * Worker cancellation cleanup for a row whose cancellation is already
 * durably settled: post `stopped` (and clear the checkpoint/claim) and
 * resolve a pending follow-up hold. Leased rows are only flagged by the
 * router, so the settling job owns this cleanup; every worker cancel path
 * that settles a cancellation must run it.
 */
async function runWorkerCancelCleanup(opts: {
  api: IssueApi;
  store: ReviewJobStore;
  config: { botUsername: string; home: string };
  row: ReviewJobRecord;
  logger: (message: string) => void;
}): Promise<void> {
  const { api, store, config, row: current, logger } = opts;
  if (current.issueNumber != null) {
    try {
      await cancelIssueWork({
        api,
        owner: current.owner,
        repo: current.repo,
        issueNumber: current.issueNumber,
        botUsername: config.botUsername,
        home: config.home,
        killPid: () => undefined,
      });
    } catch (cancelErr) {
      logger(`cancel cleanup failed ${current.jobKey}: ${errorMessage(cancelErr)}`);
    }
  }
  if (current.kind === "follow-up" && current.issueNumber != null) {
    await resolveWorkerHeld(
      api,
      store,
      current.owner,
      current.repo,
      current.issueNumber,
      current.headSha,
      "skipped",
      "job cancelled",
      current.prNumber
    );
  }
}

/**
 * Shared cancelled-worker cleanup tail for an already-settled cancellation:
 * run the notice/hold cleanup, log the cancellation, then abandon any
 * pending publication intent. `runWorkerCancelCleanup` already catches its
 * notice and hold failures, so a cleanup failure never reopens the row and
 * the independent abandon still runs.
 */
export async function finishCancelledWorkerCleanup(opts: {
  api: IssueApi;
  store: ReviewJobStore;
  config: { botUsername: string; home: string };
  row: ReviewJobRecord;
  logger: (message: string) => void;
  provenanceReason?: string;
}): Promise<void> {
  await runWorkerCancelCleanup({
    api: opts.api,
    store: opts.store,
    config: opts.config,
    row: opts.row,
    logger: opts.logger,
  });
  opts.logger(`${opts.row.jobKey} cancelled`);
  await abandonWorkerProvenance(opts.store, opts.row.id, opts.provenanceReason ?? "job cancelled");
}

async function settleCancelledWorker(
  opts: WorkerInfraSettleOpts,
  current: ReviewJobRecord,
  settings: { markCancelled?: boolean; settled?: boolean; provenanceReason?: string } = {}
): Promise<void> {
  const { store, api, config, leasedBy, logger } = opts;
  let settled = settings.settled ?? current.state === "cancelled";
  if ((settings.markCancelled ?? true) && current.state === "leased" && current.leasedBy === leasedBy) {
    try {
      await store.markCancelled(current.id, leasedBy, new Date(opts.nowMs));
      settled = true;
    } catch (cancelErr) {
      logger(`worker cancel settle failed ${current.jobKey}: ${errorMessage(cancelErr)}`);
      return;
    }
  }
  if (settled) {
    await finishCancelledWorkerCleanup({
      api,
      store,
      config,
      row: current,
      logger,
      provenanceReason: settings.provenanceReason,
    });
    return;
  }
  await abandonWorkerProvenance(store, current.id, settings.provenanceReason ?? "job cancelled");
}

async function publishSavedWorkerFailure(opts: WorkerInfraSettleOpts, saved: ReviewJobRecord): Promise<void> {
  const { store, api, config, logger } = opts;
  const published = await publishWorkerFailureRow(store, api, config, saved, logger, new Date(opts.nowMs));
  if (published.cancelled) {
    await settleCancelledWorker(opts, saved, {
      markCancelled: false,
      settled: true,
      provenanceReason: "worker failure without push",
    });
    return;
  }
  if (published.skipped) {
    recordJobCompleted(saved.kind, "skipped");
    logger(`infra-published ${saved.jobKey} skipped: ${published.reason}`);
  } else {
    recordJobCompleted(saved.kind, "failed");
    logger(`infra-published ${saved.jobKey} failed: ${saved.error ?? saved.resultReason ?? "saved failure"}`);
  }
  await abandonWorkerProvenance(store, saved.id, "worker failure without push");
}

async function publishSavedWithAdvance(opts: WorkerInfraSettleOpts, saved: ReviewJobRecord): Promise<void> {
  const advance = piFollowUpFailureAdvanceOf(opts.err);
  if (advance?.hasFeedbackWork && saved.issueNumber != null) {
    await advancePiFollowUpFailureRound({
      advance,
      home: opts.config.home,
      owner: saved.owner,
      repo: saved.repo,
      issueNumber: saved.issueNumber,
      ...(opts.skipLatches ? { skipLatches: opts.skipLatches } : {}),
    });
  }
  await publishSavedWorkerFailure(opts, saved);
}

async function publishWorkerInfraExhaustRow(opts: WorkerInfraSettleOpts, saved: ReviewJobRecord): Promise<void> {
  const { store, api, row, leasedBy, logger } = opts;
  const reason = saved.error ?? saved.resultReason ?? "Jumi failed: infra/spawn";
  const published = await store.markPublished(row.id, leasedBy, { state: "failed", reason }, new Date(opts.nowMs));
  await settleIssueWorkTerminal({ store, row, nowMs: opts.nowMs, logger });
  if (published.cancelled) {
    await settleCancelledWorker(opts, row, {
      markCancelled: false,
      settled: true,
      provenanceReason: "infra retries exhausted without push",
    });
    return;
  }
  const { settleStrictSlotForWorkerRow } = await import("./strict_refresh_terminal.ts");
  await settleStrictSlotForWorkerRow({ slots: store.strictSlots, row, status: "failed", reason, log: logger });
  if (row.kind === "follow-up" && row.issueNumber != null) {
    await resolveWorkerHeld(
      api,
      store,
      row.owner,
      row.repo,
      row.issueNumber,
      row.headSha,
      "skipped",
      "job failed",
      row.prNumber
    );
  }
  recordJobCompleted(row.kind, "failed");
  logger(`infra-published ${row.jobKey} failed: ${reason}`);
  await abandonWorkerProvenance(store, row.id, "infra retries exhausted without push");
}

export async function settleWorkerInfraFailure(opts: WorkerInfraSettleOpts): Promise<void> {
  const { store, row, err, logger } = opts;
  await settleInfraFailure({
    store,
    row,
    leasedBy: opts.leasedBy,
    err,
    failedRunner: opts.failedRunner,
    nowMs: opts.nowMs,
    harnessMode: opts.config.harnessMode ?? "legacy",
    role: "worker",
    logger,
    ...(opts.exhaustReason !== undefined ? { exhaustReason: opts.exhaustReason } : {}),
    ...(opts.expectedGeneration !== undefined ? { expectedGeneration: opts.expectedGeneration } : {}),
    ...(opts.retryAfterMs !== undefined ? { retryAfterMs: opts.retryAfterMs } : {}),
    publish: async (saved, origin) => {
      // A Pi exhaustion uses normal failure publication (sticky comment and
      // hold rules); legacy infra exhaustion keeps its original settle.
      if (origin === "saved-result" || piInfraAttempt(err) || saved.harnessMode === "pi") {
        await publishSavedWithAdvance(opts, saved);
      } else {
        await publishWorkerInfraExhaustRow(opts, saved);
      }
    },
    onCancelled: (current, settled) => settleCancelledWorker(opts, current, { markCancelled: false, settled }),
    onRequeued: () => releaseIssueWorkOnLimitWait({ store, row, nowMs: opts.nowMs, logger }),
    onRecovery: () => rependWorkerProvenance(store, row.id),
  });
}

/** Generic failure path: publish a saved failure without rerunning inference, else expire as before. */
export async function settleWorkerGenericFailure(opts: WorkerInfraSettleOpts): Promise<void> {
  const { store, row, leasedBy, failedRunner, logger } = opts;
  const read = await readRowForFailurePublish({
    store,
    rowId: row.id,
    jobKey: row.jobKey,
    leasedBy,
    failedRunner,
    role: "worker",
    logger,
    readLabel: "failure read",
  });
  if (read.status === "row") {
    await publishFailureWithRecovery({
      store,
      row,
      leasedBy,
      failedRunner,
      role: "worker",
      logger,
      publish: () => publishSavedWithAdvance(opts, read.row),
      onRecovery: () => rependWorkerProvenance(store, row.id),
    });
    return;
  }
  if (read.status === "cancelled") {
    await settleCancelledWorker(opts, row, { markCancelled: false, settled: read.settled });
    return;
  }
  await rependWorkerProvenance(store, row.id);
}
