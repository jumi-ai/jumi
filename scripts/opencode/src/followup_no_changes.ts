import { isQuotaError, isQuotaWaitError, quotaStuckReasonForText } from "./quota.ts";
import { errorMessage } from "./util/error.ts";
import { WorkerResultStore } from "./worker_mcp.ts";

type NoChangesContinuationEngine = (
  label: string,
  prompt?: string,
  extra?: { continueSession?: boolean },
) => Promise<{ status: "skipped"; reason: string } | undefined>;

/**
 * One same-session continuation when the first turn left a clean tree
 * without `no_changes`: ask only for the reason, keeping everything the
 * first turn recorded (body, title, remaining, finding responses,
 * handoff). A naive rotation would drop that diagnosis, so the merge below
 * only adds the `no_changes` reason.
 */
export async function runNoChangesContinuation(deps: {
  log: (message: string) => void;
  runEngine: NoChangesContinuationEngine;
  getStore: () => WorkerResultStore;
  destroyWorkspace: () => Promise<void>;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
}): Promise<{ skipped: { status: "skipped"; reason: string } } | { store: WorkerResultStore }> {
  const first = deps.getStore();
  const firstBody = first.getPrBody();
  const firstRemaining = first.getPrRemaining();
  const firstTitle = first.getPrTitle();
  const firstTitleReason = first.getPrTitleReason();
  const firstSkip = first.getSkipReason();
  const firstBlocked = first.getBlockedOn();
  const firstHandoff = first.getHandoff();
  const firstResponses = first.getFindingResponses();
  let continuationSkipped: { status: "skipped"; reason: string } | undefined;
  try {
    continuationSkipped = await deps.runEngine(
      `Re-running OpenCode to record no_changes for ${deps.owner}/${deps.repo}#${deps.issueNumber} PR ${deps.prNumber}`,
      "The working tree is unchanged but you did not call the `no_changes` tool. " +
        "Call `no_changes` now with the reason (1-3 sentences): what triggered this round and why nothing changed. " +
        "Do not call any other tool and do not edit files.",
      { continueSession: true },
    );
  } catch (err) {
    if (isQuotaError(err) || isQuotaWaitError(err)) {
      const reason = quotaStuckReasonForText(errorMessage(err));
      deps.log(`no_changes continuation hit quota, skipping without hopping: ${reason}`);
      await deps.destroyWorkspace().catch(() => undefined);
      return { skipped: { status: "skipped", reason } };
    }
    throw err;
  }
  if (continuationSkipped) return { skipped: continuationSkipped };
  const continuedReason = deps.getStore().getNoChangesReason();
  const merged = new WorkerResultStore();
  const restore = (result: { ok: boolean }, label: string) => {
    if (!result.ok) deps.log(`worker result: no_changes continuation restore failed for ${label}`);
  };
  if (firstBody != null) {
    restore(merged.setPrBody({ markdown: firstBody, remaining: firstRemaining ?? undefined }), "pr_body");
  }
  if (firstTitle != null) {
    restore(merged.setPrTitle({ title: firstTitle, reason: firstTitleReason ?? undefined }), "pr_title");
  }
  if (firstSkip != null) {
    restore(merged.setSkip({ reason: firstSkip }), "skip");
  }
  if (firstBlocked != null) {
    restore(merged.setBlockedOn({ ref: firstBlocked.ref, reason: firstBlocked.reason }), "blocked_on");
  }
  if (firstHandoff != null) {
    restore(merged.setHandoff({ notes: firstHandoff }), "handoff");
  }
  for (const entry of firstResponses) {
    restore(
      merged.setFindingResponse({ finding: entry.finding, status: entry.status, reason: entry.reason }),
      "finding_response",
    );
  }
  if (continuedReason != null) {
    restore(merged.setNoChanges({ reason: continuedReason }), "no_changes");
  }
  return { store: merged };
}
