/**
 * Worker infrastructure-failure settlement (jumi#1364): requeue on the
 * ordinary ladder or save and publish the terminal failure, reconciling every
 * uncertain write against durable row state. Kept out of worker.ts for the
 * file-size ratchet.
 */

import { recordJobCompleted } from "./control_metrics.ts";
import { EngineFailedError } from "./engine.ts";
import { resolveWorkerHeld } from "./exhausted_hold.ts";
import { cancelIssueWork } from "./implement.ts";
import { decideInfraRetry } from "./infra.ts";
import {
  piInfraAttempt,
  readRowForFailurePublish,
  requeueInfraAfterFailure,
  saveInfraFailureWithReconcile,
  terminalInfraFailureResult,
} from "./infra_reconcile.ts";
import { advancePiFollowUpFailureRound, piFollowUpFailureAdvanceOf } from "./pi_followup_failure.ts";
import type { PiInfraRetryError } from "./pi_jobs.ts";
import type { IssueApi } from "./ports.ts";
import { hasPersistedResult, type ReviewJobRecord, type ReviewJobStore } from "./review_jobs.ts";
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
      await store.markCancelled(current.id, leasedBy);
      settled = true;
    } catch (cancelErr) {
      logger(`worker cancel settle failed ${current.jobKey}: ${errorMessage(cancelErr)}`);
      return;
    }
  }
  if (settled) {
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
    logger(`${current.jobKey} cancelled`);
  }
  await abandonWorkerProvenance(store, current.id, settings.provenanceReason ?? "job cancelled");
}

async function publishSavedWorkerFailure(opts: WorkerInfraSettleOpts, saved: ReviewJobRecord): Promise<void> {
  const { store, api, config, logger } = opts;
  const published = await publishWorkerFailureRow(store, api, config, saved, logger);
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

async function publishOrExpireWorkerFailure(opts: WorkerInfraSettleOpts, saved: ReviewJobRecord): Promise<void> {
  const { store, row, leasedBy, failedRunner, logger } = opts;
  try {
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
  } catch (publishErr) {
    logger(`worker infra publish failed ${row.jobKey}: ${errorMessage(publishErr)}`);
    try {
      await store.expireLease(row.id, leasedBy, new Date(), failedRunner);
    } catch (expireErr) {
      logger(`worker expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
    }
    await rependWorkerProvenance(store, row.id);
  }
}

async function settleCancelledWorkerFailure(opts: WorkerInfraSettleOpts, current: ReviewJobRecord): Promise<void> {
  await settleCancelledWorker(opts, current, { provenanceReason: "job cancelled" });
}

async function publishWorkerInfraExhaustRow(opts: WorkerInfraSettleOpts, saved: ReviewJobRecord): Promise<void> {
  const { store, api, row, leasedBy, failedRunner, logger } = opts;
  const reason = saved.error ?? saved.resultReason ?? "Jumi failed: infra/spawn";
  try {
    const published = await store.markPublished(row.id, leasedBy, { state: "failed", reason });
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
  } catch (publishErr) {
    logger(`worker infra publish failed ${row.jobKey}: ${errorMessage(publishErr)}`);
    try {
      await store.expireLease(row.id, leasedBy, new Date(), failedRunner);
    } catch (expireErr) {
      logger(`worker expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
    }
    await rependWorkerProvenance(store, row.id);
  }
}

export async function settleWorkerInfraFailure(opts: WorkerInfraSettleOpts): Promise<void> {
  const { store, row, leasedBy, err, failedRunner, nowMs, logger } = opts;
  const decision = decideInfraRetry(row.error, nowMs, err instanceof EngineFailedError ? err.retryAfterMs : undefined);
  if (decision.action === "exhaust") {
    const savedOutcome = await saveInfraFailureWithReconcile({
      store,
      row,
      leasedBy,
      result: terminalInfraFailureResult(err, decision.reason, opts.config.harnessMode ?? "legacy"),
      failedRunner,
      role: "worker",
      logger,
    });
    if (savedOutcome.status === "cancelled") {
      await settleCancelledWorker(opts, row, { markCancelled: false, settled: savedOutcome.settled });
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
        role: "worker",
        logger,
      });
      if (read.status === "row") rowToPublish = read.row;
      else if (read.status === "cancelled") {
        await settleCancelledWorker(opts, row, { markCancelled: false, settled: read.settled });
        return;
      }
    }
    if (rowToPublish) {
      // A Pi exhaustion uses normal failure publication (sticky comment and
      // hold rules); legacy infra exhaustion keeps its original settle.
      if (piInfraAttempt(err) || rowToPublish.harnessMode === "pi") {
        await publishOrExpireWorkerFailure(opts, rowToPublish);
      } else {
        await publishWorkerInfraExhaustRow(opts, rowToPublish);
      }
    } else await rependWorkerProvenance(store, row.id);
    return;
  }
  const piAttempt = (err as Partial<Pick<PiInfraRetryError, "piAttempt">>).piAttempt;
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
    role: "worker",
    logger,
  });
  if (outcome.status === "requeued") {
    logger(`infra-retry ${row.jobKey} backoff=${decision.backoffMs} n=${decision.count}`);
    await rependWorkerProvenance(store, row.id);
  } else if (outcome.status === "reconciled-queued") {
    await rependWorkerProvenance(store, row.id);
  } else if (outcome.status === "saved-result") {
    await publishOrExpireWorkerFailure(opts, outcome.row);
  } else if (outcome.status === "cancelled") {
    await settleCancelledWorker(opts, row, { markCancelled: false, settled: outcome.settled });
  } else if (outcome.status === "failed" || outcome.status === "uncertain") {
    await rependWorkerProvenance(store, row.id);
  }
}

/** Generic failure path: publish a saved failure without rerunning inference, else expire as before. */
export async function settleWorkerGenericFailure(opts: WorkerInfraSettleOpts): Promise<void> {
  const { store, row, leasedBy, failedRunner, logger } = opts;
  let current: ReviewJobRecord | undefined;
  try {
    current = await store.get(row.id);
  } catch (readErr) {
    logger(`worker failure read failed ${row.jobKey}: ${errorMessage(readErr)}`);
    try {
      await store.expireLease(row.id, leasedBy, new Date(), failedRunner);
    } catch (expireErr) {
      logger(`worker expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
    }
    return;
  }
  if (!current) {
    logger(`worker failure read found no row ${row.jobKey}`);
    try {
      await store.expireLease(row.id, leasedBy, new Date(), failedRunner);
    } catch (expireErr) {
      logger(`worker expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
    }
    return;
  }
  if (current.cancelRequested || current.state === "cancelled") {
    await settleCancelledWorkerFailure(opts, current);
    return;
  }
  if (current.state === "leased" && current.leasedBy === leasedBy) {
    let cancelRequested: boolean;
    try {
      cancelRequested = await store.isCancelRequested(row.id);
    } catch (cancelErr) {
      logger(`worker cancel check failed ${row.jobKey}: ${errorMessage(cancelErr)}`);
      try {
        await store.expireLease(row.id, leasedBy, new Date(), failedRunner);
      } catch (expireErr) {
        logger(`worker expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
      }
      return;
    }
    if (cancelRequested) {
      await settleCancelledWorkerFailure(opts, { ...current, cancelRequested: true });
      return;
    }
    if (hasPersistedResult(current)) {
      await publishOrExpireWorkerFailure(opts, current);
      return;
    }
    try {
      await store.expireLease(row.id, leasedBy, new Date(), failedRunner);
    } catch (expireErr) {
      logger(`worker expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
    }
    await rependWorkerProvenance(store, row.id);
    return;
  }
  await rependWorkerProvenance(store, row.id);
}
