/**
 * Shared worker failure publication for reclaim and immediate saved-result
 * settlement (jumi#1364 keeps this out of server.ts for the file-size ratchet).
 */

import { resolveExhaustedFollowUpHoldOrThrow } from "./exhausted_hold.ts";
import { upsertWorkerComment } from "./gitea_issues.ts";
import { settleIssueWorkTerminal } from "./issue_work_admission.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { PR_CLOSED_OBSOLETE_REASON, settleClosedPullWorkerReclaimRow } from "./worker_pr_close.ts";

export interface WorkerFailurePublishResult {
  cancelled: boolean;
  skipped: boolean;
  reason: string;
}

type WorkerFailureApi = Parameters<typeof upsertWorkerComment>[0] &
  Parameters<typeof resolveExhaustedFollowUpHoldOrThrow>[0]["api"];

/**
 * Publish a saved worker failure to the issue sticky and settle the row to
 * `failed` once. A closed/merged pull settles as skipped without a sticky; a
 * follow-up resolves only its suggestion-origin hold (maintainer stays
 * pending); a cancellation that wins the settle posts `stopped`.
 */
export async function publishWorkerFailureRow(
  store: ReviewJobStore,
  api: WorkerFailureApi | undefined,
  config: { botUsername: string },
  row: ReviewJobRecord,
  logger: (message: string) => void,
  now: Date = new Date()
): Promise<WorkerFailurePublishResult> {
  if (row.leasedBy == null) throw new Error(`cannot mark published for job ${row.id}`);
  const token = row.leasedBy;
  if (await settleClosedPullWorkerReclaimRow(store, row, logger)) {
    return { cancelled: false, skipped: true, reason: PR_CLOSED_OBSOLETE_REASON };
  }
  const reason = row.error ?? row.resultReason ?? "Jumi failed: max attempts exceeded";
  if (row.issueNumber != null) {
    if (api) {
      await upsertWorkerComment(api, row.owner, row.repo, row.issueNumber, config.botUsername, reason);
    } else {
      logger(`reclaim-publish ${row.jobKey} has no forge api; marking failed without a forge comment`);
    }
  } else {
    logger(`reclaim-publish ${row.jobKey} has no issue number; marking failed without a forge comment`);
  }
  if (api && row.kind === "follow-up" && row.issueNumber != null) {
    const cancelled = await store.isCancelRequested(row.id).catch(() => false);
    if (!cancelled) {
      await resolveExhaustedFollowUpHoldOrThrow({
        api,
        store,
        row,
        ownerToken: token,
        kind: "skipped",
        reason: "job failed",
      });
    }
  }
  const published = await store.markPublished(row.id, token, { state: "failed", reason }, now);
  await settleIssueWorkTerminal({ store, row, nowMs: now.getTime(), logger });
  if (published.cancelled && row.issueNumber != null && api) {
    await upsertWorkerComment(api, row.owner, row.repo, row.issueNumber, config.botUsername, "stopped");
  }
  if (!published.cancelled) {
    const { settleStrictSlotForWorkerRow } = await import("./strict_refresh_terminal.ts");
    await settleStrictSlotForWorkerRow({ slots: store.strictSlots, row, status: "failed", reason, log: logger });
  }
  return { cancelled: published.cancelled, skipped: false, reason };
}
