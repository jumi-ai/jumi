/**
 * Shared failure-settlement precedence for engine ticks whose review run
 * threw (jumi#1368): lost ownership stops, cancellation wins over a saved
 * result, and a saved result publishes as saved before any lease recovery.
 * Kept outside `server.ts` and `pi_final_retry_tick.ts` so both failure
 * catches share one copy of the rules.
 */
import type { ServiceConfig } from "./config.ts";
import { recordJobCompleted } from "./control_metrics.ts";
import type { ReviewApi } from "./ports.ts";
import type { ReviewResult } from "./review.ts";
import { hasPersistedResult, type ReviewJobRecord, type ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

export function publishedState(result: ReviewResult): "succeeded" | "skipped" {
  return result.status === "skipped" ? "skipped" : "succeeded";
}

export function publishedJobResult(row: ReviewJobRecord, result: ReviewResult): "succeeded" | "skipped" | "failed" {
  if (row.error && !row.resultMarkdown) return "failed";
  return publishedState(result);
}

type FailedEngineSettlement = "stopped" | "cancelled" | "published" | "not-persisted" | "unsettled";

export interface SettleFailedEngineRowOptions {
  store: ReviewJobStore;
  api: ReviewApi;
  config: ServiceConfig;
  rowId: number;
  leasedBy: string;
  logger: (message: string) => void;
  /** Caller-specific operator-history label (`engine`, `engine final-retry`). */
  logPrefix?: string;
  jobKey?: string;
  /**
   * Reports a still-owned saved result before its publication attempt, so
   * a caller whose settlement leaves the lease to expire (publication
   * failed) can stamp the runner that actually saved the result instead
   * of the thrown error's runner.
   */
  onPersistedResult?: (row: ReviewJobRecord) => void;
}

/**
 * Settle a failed engine row after rereading it. Returns `"stopped"` on lost
 * ownership/supersession, `"cancelled"` when cancellation is recorded,
 * `"published"` when a saved result is published, `"not-persisted"` when the
 * still-owned row has nothing saved yet, and `"unsettled"` when the reread or
 * a settlement write failed so the caller must leave recovery to its lease
 * path.
 */
export async function settleFailedEngineRow(opts: SettleFailedEngineRowOptions): Promise<FailedEngineSettlement> {
  const { store, api, config, rowId, leasedBy, logger } = opts;
  const prefix = opts.logPrefix ?? "engine";
  const job = opts.jobKey ?? String(rowId);
  let current: ReviewJobRecord | undefined;
  try {
    current = await store.get(rowId);
  } catch (readErr) {
    logger(`${prefix} reread failed ${job}: ${errorMessage(readErr)}`);
    return "unsettled";
  }
  if (!current) return "unsettled";
  if (current.state !== "leased" || current.leasedBy !== leasedBy) return "stopped";
  if (current.cancelRequested) {
    try {
      await store.markCancelled(rowId, leasedBy);
      return "cancelled";
    } catch (cancelErr) {
      logger(`${prefix} cancel settle failed ${job}: ${errorMessage(cancelErr)}`);
      return "unsettled";
    }
  }
  if (hasPersistedResult(current)) {
    opts.onPersistedResult?.(current);
    try {
      const { publishAndCompleteJob } = await import("./server.ts");
      const published = await publishAndCompleteJob(store, api, config, current, logger);
      recordJobCompleted(current.kind, publishedJobResult(current, published));
      return "published";
    } catch (publishErr) {
      logger(`${prefix} publish failed ${job}: ${errorMessage(publishErr)}`);
      return "unsettled";
    }
  }
  return "not-persisted";
}
