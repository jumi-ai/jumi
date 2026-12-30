/**
 * GitHub rate-limit settlement for a leased worker row.
 *
 * Shared by the worker tick's dispatch catch and by the preflight owner
 * login-list lookup, which runs before that catch is entered. Both paths
 * reuse the existing `github-rate-limit-wait` marker, reset/Retry-After
 * handling, and bounded budget from `github_rate_limit.ts`; neither creates
 * a replacement row, spends an attempt, or calls a model.
 *
 * The durable-row reconciliation is the shared infra state machine's
 * (`infra_reconcile.ts`): the cancel check and fenced requeue, the
 * refused/ambiguous-write re-read, and lease expiry for recovery all live
 * there, together with the store fences (still-owned, uncancelled, no
 * persisted result). This module keeps only the GitHub decision and the
 * terminal `markPublished` confirmation. Cancellation and ownership loss
 * win; a refused, failed, or unclear write is never reported as a
 * successful wait. A settled cancellation runs the shared cancelled-worker
 * cleanup tail (`finishCancelledWorkerCleanup`: the `stopped` note, the
 * follow-up hold resolution, and the provenance abandon) exactly like the
 * other worker cancel paths, because the router only flags leased rows
 * and posts nothing for them.
 */

import { recordJobCompleted } from "./control_metrics.ts";
import {
  decideGithubRateLimitRetry,
  type GithubRateLimitDecision,
  githubRateLimitResetAtMs,
  githubRateLimitRetryAfterMs,
  isGithubRateLimitWaitError,
} from "./github_rate_limit.ts";
import {
  cancelStateFor,
  expireOnUncertain,
  requeueInfraAfterFailure,
  settleCancelWithExpiry,
} from "./infra_reconcile.ts";
import { releaseIssueWorkOnLimitWait } from "./issue_work_admission.ts";
import { effectivePiRetryError } from "./pi_pool_hold.ts";
import type { IssueApi } from "./ports.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { rememberSitBestEffort } from "./router_sits.ts";
import { errorMessage } from "./util/error.ts";
import { finishCancelledWorkerCleanup } from "./worker_infra_settle.ts";
import { abandonWorkerProvenance, rependWorkerProvenance } from "./worker_provenance.ts";

export interface SettleWorkerGithubRateLimitInput {
  store: ReviewJobStore;
  api: IssueApi;
  config: { botUsername: string; home: string };
  row: ReviewJobRecord;
  leasedBy: string;
  err: unknown;
  nowMs: number;
  logger: (message: string) => void;
  failedRunner?: string | null;
}

export async function settleWorkerGithubRateLimit(input: SettleWorkerGithubRateLimitInput): Promise<void> {
  const { store, api, config, row, leasedBy, err, nowMs, logger } = input;
  const failedRunner = input.failedRunner ?? null;

  // A settled cancellation still owes the worker cancel cleanup (the
  // router posts nothing for leased rows, only flagging them). An
  // unsettled one does not: expiry/recovery owns the row from here.
  const settleCancelledRateLimit = async (cleanupRow: ReviewJobRecord, settled: boolean): Promise<void> => {
    if (settled) {
      await finishCancelledWorkerCleanup({ api, store, config, row: cleanupRow, logger });
      return;
    }
    await abandonWorkerProvenance(store, row.id, "job cancelled");
  };

  const decision: GithubRateLimitDecision = isGithubRateLimitWaitError(err)
    ? {
        action: "requeue",
        count: err.count,
        firstHitAt: err.firstHitAt,
        backoffMs: err.backoffMs,
        marker: err.marker,
        budgetRemainingMs: err.budgetRemainingMs,
        ...(err.resetAtMs != null ? { resetAtMs: err.resetAtMs } : {}),
      }
    : decideGithubRateLimitRetry(
        effectivePiRetryError(row.error),
        nowMs,
        githubRateLimitRetryAfterMs(err, nowMs),
        githubRateLimitResetAtMs(err)
      );

  if (decision.action === "requeue") {
    const outcome = await requeueInfraAfterFailure({
      store,
      row,
      leasedBy,
      backoffMs: decision.backoffMs,
      marker: decision.marker,
      count: decision.count,
      now: new Date(nowMs),
      failedRunner,
      role: "worker",
      logger,
    });
    if (outcome.status === "requeued" || outcome.status === "reconciled-queued") {
      const resetSuffix = decision.resetAtMs != null ? ` reset=${new Date(decision.resetAtMs).toISOString()}` : "";
      logger(`github-rate-limit-wait ${row.jobKey} backoff=${decision.backoffMs} n=${decision.count}${resetSuffix}`);
      await releaseIssueWorkOnLimitWait({ store, row, nowMs, logger });
      await rependWorkerProvenance(store, row.id);
      return;
    }
    if (outcome.status === "cancelled") {
      await settleCancelledRateLimit(row, outcome.settled);
      return;
    }
    if (outcome.status === "saved-result") {
      // A result is already persisted: never defer over it. Expire the lease
      // so ordinary recovery publishes the saved result.
      logger(`worker rate-limit defer skipped ${row.jobKey}: result persisted`);
      await expireOnUncertain(store, row.id, leasedBy, failedRunner, "worker", row.jobKey, logger);
      await rependWorkerProvenance(store, row.id);
      return;
    }
    if (outcome.status === "failed" || outcome.status === "uncertain") {
      // Expire the still-owned lease for ordinary recovery. The shared
      // helper already does this (including for an uncertain cancel
      // settle, where `markCancelled` threw); repeating it here is fenced
      // by `leasedBy`, so it is a no-op when the lease already expired,
      // and it keeps this path correct if the helper's outcome changes.
      await expireOnUncertain(store, row.id, leasedBy, failedRunner, "worker", row.jobKey, logger);
      await rependWorkerProvenance(store, row.id);
      return;
    }
    // Handled by another owner, a terminal state, or a foreign queue state:
    // the row is no longer ours to settle.
    logger(`worker rate-limit defer unsettled ${row.jobKey}`);
    return;
  }

  let publishedAck = false;
  let publishedCancelled = false;
  try {
    const published = await store.markPublished(row.id, leasedBy, { state: "skipped", reason: decision.reason });
    publishedAck = true;
    publishedCancelled = published.cancelled;
  } catch (exhaustErr) {
    logger(`worker rate-limit exhaust failed ${row.jobKey}: ${errorMessage(exhaustErr)}`);
  }
  let current: ReviewJobRecord | undefined;
  try {
    current = await store.get(row.id);
  } catch {
    current = undefined;
  }
  if (current) {
    const cancelState = await cancelStateFor(store, current, leasedBy, "worker", logger);
    if (cancelState === "cancelled") {
      const settled = await settleCancelWithExpiry(
        store,
        { ...current, cancelRequested: true },
        leasedBy,
        failedRunner,
        "worker",
        logger
      );
      if (settled.status === "uncertain") {
        // The cancel write failed or its ack was lost: the helper already
        // expired the leased row for ordinary recovery, and no cancel
        // cleanup runs yet, since the cancellation is not durably settled.
        await abandonWorkerProvenance(store, row.id, "job cancelled");
        return;
      }
      await settleCancelledRateLimit(current, settled.settled);
      return;
    }
    if (cancelState === "uncertain") {
      await expireOnUncertain(store, row.id, leasedBy, failedRunner, "worker", row.jobKey, logger);
      await rependWorkerProvenance(store, row.id);
      return;
    }
  } else if (publishedCancelled) {
    // The store settled the row cancelled atomically; its ack is the
    // confirmation available when the re-read is unavailable. The
    // cancellation is settled, so it owes the same cancel cleanup.
    await settleCancelledRateLimit(row, true);
    return;
  }
  // The terminal write is confirmed by the re-read, or by its own ack when
  // the re-read is unavailable (a cancelled ack is handled above).
  const confirmed = current
    ? current.state === "skipped" && current.resultReason === decision.reason
    : publishedAck && !publishedCancelled;
  if (!confirmed) {
    logger(`worker rate-limit exhaust unsettled ${row.jobKey}`);
    await expireOnUncertain(store, row.id, leasedBy, failedRunner, "worker", row.jobKey, logger);
    await rependWorkerProvenance(store, row.id);
    return;
  }
  await rememberSitBestEffort(store.sits, row.owner, row.repo, row.issueNumber ?? 0, decision.reason, logger);
  recordJobCompleted(row.kind, "skipped");
  logger(`github-rate-limit-exhausted ${row.jobKey}: ${decision.reason}`);
  await abandonWorkerProvenance(store, row.id, "github rate-limit exhausted without push");
}
