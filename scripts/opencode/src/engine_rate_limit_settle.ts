/**
 * Shared engine terminal settlement for GitHub rate-limit give-up and
 * visibility exhaustion surfaced in the tick catch (jumi#1356): save the
 * terminal error first, publish best-effort (rate-limit give-up) or settle
 * the visible skipped row (visibility exhaustion), and leave failed writes to
 * the caller's ownership reread and lease recovery.
 */
import type { ServiceConfig } from "./config.ts";
import { recordJobCompleted } from "./control_metrics.ts";
import { publishedJobResult } from "./engine_settle.ts";
import type { ReviewApi } from "./ports.ts";
import { hasPersistedResult, type ReviewJobRecord, type ReviewJobStore } from "./review_jobs.ts";
import { rememberSitBestEffort } from "./router_sits.ts";
import { errorMessage } from "./util/error.ts";

/** Settle a consumed GitHub rate-limit budget. Returns false when the saved
 * result could not be written so the caller can expire the lease. */
export async function settleEngineRateLimitGiveUp(opts: {
  store: ReviewJobStore;
  api: ReviewApi;
  config: ServiceConfig;
  row: ReviewJobRecord;
  leasedBy: string;
  logger: (message: string) => void;
  reason: string;
  settleCancel?: (() => Promise<boolean>) | undefined;
}): Promise<boolean> {
  const { store, api, config, row, leasedBy, logger, reason } = opts;
  try {
    await store.saveResult(row.id, leasedBy, {
      kind: "error",
      error: reason,
      harnessMode: config.harnessMode ?? "legacy",
    });
  } catch (saveErr) {
    logger(`engine rate-limit exhaust failed ${row.jobKey}: ${errorMessage(saveErr)}`);
    return false;
  }
  if (await opts.settleCancel?.()) return true;
  try {
    const current = await store.get(row.id);
    if (current) {
      try {
        const { publishAndCompleteJob } = await import("./server.ts");
        const published = await publishAndCompleteJob(store, api, config, current, logger);
        recordJobCompleted(current.kind, publishedJobResult(current, published));
      } catch (publishErr) {
        // Best-effort while still rate-limited: settle the ledger without
        // GitHub so no attempt is used.
        logger(`engine rate-limit publish best-effort ${row.jobKey}: ${errorMessage(publishErr)}`);
        try {
          const after = await store.get(row.id);
          if (after && after.leasedBy === leasedBy && hasPersistedResult(after)) {
            await store
              .markPublishedWithHandover(row.id, leasedBy, { state: "failed", reason }, "skipped")
              .catch(() => undefined);
            recordJobCompleted(row.kind, "failed");
          }
        } catch {
          // Best-effort: the saved rate-limit reason already settles.
        }
      }
    }
    logger(`github-rate-limit-exhausted ${row.jobKey}: ${reason}`);
  } catch (exhaustErr) {
    logger(`engine rate-limit exhaust failed ${row.jobKey}: ${errorMessage(exhaustErr)}`);
  }
  return true;
}

/** Settle an exhausted visibility wait as a visible skipped error row. Returns
 * false on a failed/uncertain write so the caller rereads ownership and lets
 * normal lease recovery publish the saved result. */
export async function settleEngineVisibilityExhausted(opts: {
  store: ReviewJobStore;
  row: ReviewJobRecord;
  leasedBy: string;
  logger: (message: string) => void;
  reason: string;
  harnessMode?: string | undefined;
}): Promise<boolean> {
  const { store, row, leasedBy, logger, reason } = opts;
  try {
    await store.saveResult(row.id, leasedBy, {
      kind: "error",
      error: reason,
      harnessMode: opts.harnessMode ?? "legacy",
    });
    const outcome = await store.markPublishedWithHandover(row.id, leasedBy, { state: "skipped", reason }, "skipped");
    if (!outcome.cancelled) {
      recordJobCompleted(row.kind, "skipped");
      await rememberSitBestEffort(store.sits, row.owner, row.repo, row.prNumber, reason, logger);
    }
    logger(`visibility-exhausted ${row.jobKey}: ${reason}`);
    return true;
  } catch (err) {
    logger(`engine visibility exhaust failed ${row.jobKey}: ${errorMessage(err)}`);
    return false;
  }
}
