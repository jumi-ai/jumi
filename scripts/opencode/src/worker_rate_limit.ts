/**
 * GitHub rate-limit settlement for a leased worker row.
 *
 * Shared by the worker tick's dispatch catch and by the preflight owner
 * login-list lookup, which runs before that catch is entered. Both paths
 * reuse the existing `github-rate-limit-wait` marker, reset/Retry-After
 * handling, and bounded budget from `github_rate_limit.ts`; neither creates
 * a replacement row, spends an attempt, or calls a model.
 *
 * Settlement is conditional on the still-owned, uncancelled lease with no
 * saved result (the store fences enforce the same, and the durable row is
 * re-read before the outcome is decided). Cancellation and ownership loss
 * win. A refused, failed, or unclear write is never reported as a
 * successful wait: the still-owned lease is expired (fenced, so a no-op
 * when the write actually landed or the lease was lost) and left to
 * ordinary reclaim, which is the only path that counts the attempt.
 */

import { recordJobCompleted } from "./control_metrics.ts";
import {
  decideGithubRateLimitRetry,
  type GithubRateLimitDecision,
  githubRateLimitResetAtMs,
  githubRateLimitRetryAfterMs,
  isGithubRateLimitWaitError,
} from "./github_rate_limit.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { rememberSitBestEffort } from "./router_sits.ts";
import { errorMessage } from "./util/error.ts";
import { abandonWorkerProvenance, rependWorkerProvenance } from "./worker_provenance.ts";

export interface SettleWorkerGithubRateLimitInput {
  store: ReviewJobStore;
  row: ReviewJobRecord;
  leasedBy: string;
  err: unknown;
  nowMs: number;
  logger: (message: string) => void;
  failedRunner?: string | null;
}

interface CurrentRow {
  known: boolean;
  row: ReviewJobRecord | undefined;
}

function hasSavedResult(row: ReviewJobRecord): boolean {
  return Boolean(row.resultMarkdown || row.resultReason);
}

export async function settleWorkerGithubRateLimit(input: SettleWorkerGithubRateLimitInput): Promise<void> {
  const { store, row, leasedBy, err, nowMs, logger } = input;
  const failedRunner = input.failedRunner ?? null;

  const readCurrent = async (): Promise<CurrentRow> => {
    try {
      return { known: true, row: await store.get(row.id) };
    } catch {
      return { known: false, row: undefined };
    }
  };
  const expireForRecovery = async (): Promise<void> => {
    try {
      await store.expireLease(row.id, leasedBy, new Date(nowMs), failedRunner);
    } catch (expireErr) {
      logger(`worker expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
    }
  };
  const settleCancel = async (initial: CurrentRow): Promise<boolean> => {
    let cancelled = initial.row?.state === "cancelled" || initial.row?.cancelRequested === true;
    if (!cancelled && !initial.known) {
      try {
        cancelled = await store.isCancelRequested(row.id);
      } catch {
        return false;
      }
    }
    if (!cancelled) return false;
    if (initial.row?.state !== "cancelled") {
      try {
        await store.markCancelled(row.id, leasedBy);
        logger(`${row.jobKey} cancelled`);
      } catch (cancelErr) {
        logger(`worker rate-limit cancel failed ${row.jobKey}: ${errorMessage(cancelErr)}`);
        const after = await readCurrent();
        if (after.row?.state !== "cancelled") await expireForRecovery();
      }
    }
    await abandonWorkerProvenance(store, row.id, "job cancelled");
    return true;
  };

  const initial = await readCurrent();
  if (await settleCancel(initial)) return;
  if (initial.row) {
    if (initial.row.state !== "leased" || initial.row.leasedBy !== leasedBy) {
      logger(`worker rate-limit defer skipped ${row.jobKey}: lease lost`);
      return;
    }
    if (hasSavedResult(initial.row)) {
      logger(`worker rate-limit defer skipped ${row.jobKey}: result persisted`);
      return;
    }
  }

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
        row.error,
        nowMs,
        githubRateLimitRetryAfterMs(err, nowMs),
        githubRateLimitResetAtMs(err)
      );

  if (decision.action === "requeue") {
    let writeOk = false;
    let writeError: string | undefined;
    try {
      writeOk = await store.requeueInfra(row.id, leasedBy, decision.backoffMs, decision.marker, new Date(nowMs), null);
    } catch (rateErr) {
      writeError = errorMessage(rateErr);
      logger(`worker rate-limit requeue failed ${row.jobKey}: ${writeError}`);
    }
    const current = await readCurrent();
    const markerLanded =
      current.row?.state === "queued" && current.row.error === decision.marker && !hasSavedResult(current.row);
    // A lost ack (throw after the write landed) is decided by the re-read;
    // an acked write whose re-read is unavailable is decided by the ack.
    if (markerLanded || (writeOk && !current.known)) {
      const resetSuffix = decision.resetAtMs != null ? ` reset=${new Date(decision.resetAtMs).toISOString()}` : "";
      logger(`github-rate-limit-wait ${row.jobKey} backoff=${decision.backoffMs} n=${decision.count}${resetSuffix}`);
      await rependWorkerProvenance(store, row.id);
      return;
    }
    if (await settleCancel(current)) return;
    logger(`worker rate-limit defer unsettled ${row.jobKey}${writeError ? `: ${writeError}` : ""}`);
    if (!current.known || (current.row?.state === "leased" && current.row.leasedBy === leasedBy)) {
      await expireForRecovery();
    }
    await rependWorkerProvenance(store, row.id);
    return;
  }

  let confirmed = false;
  try {
    const published = await store.markPublished(row.id, leasedBy, { state: "skipped", reason: decision.reason });
    const current = await readCurrent();
    if (current.row?.state === "cancelled" || published.cancelled) {
      if (await settleCancel(current)) return;
    }
    // The terminal write is confirmed by the re-read, or by its own ack
    // when the re-read is unavailable (a cancelled ack is handled above).
    confirmed =
      (current.row?.state === "skipped" && current.row.resultReason === decision.reason) ||
      (!current.known && !published.cancelled);
  } catch (exhaustErr) {
    logger(`worker rate-limit exhaust failed ${row.jobKey}: ${errorMessage(exhaustErr)}`);
    const current = await readCurrent();
    if (await settleCancel(current)) return;
    confirmed = current.row?.state === "skipped" && current.row.resultReason === decision.reason;
    if (!confirmed) {
      if (!current.known || (current.row?.state === "leased" && current.row.leasedBy === leasedBy)) {
        await expireForRecovery();
      }
      await rependWorkerProvenance(store, row.id);
      return;
    }
  }
  if (!confirmed) {
    logger(`worker rate-limit exhaust unsettled ${row.jobKey}`);
    await expireForRecovery();
    await rependWorkerProvenance(store, row.id);
    return;
  }
  await rememberSitBestEffort(store.sits, row.owner, row.repo, row.issueNumber ?? 0, decision.reason, logger);
  recordJobCompleted(row.kind, "skipped");
  logger(`github-rate-limit-exhausted ${row.jobKey}: ${decision.reason}`);
  await abandonWorkerProvenance(store, row.id, "github rate-limit exhausted without push");
}
