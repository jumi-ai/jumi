import { readFollowUpLatch } from "./followup.ts";
import { loginInList } from "./followup_webhook.ts";
import { isEligibleWorkerPR, resolveWorkerPullRequest } from "./gitea_issues.ts";
import { senderCanSteer } from "./permissions.ts";
import type { SkipLatchStore } from "./skip_latches.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import { loginEquals } from "./util/login.ts";

export interface LatchedSkipNoticeDeps {
  api: Parameters<typeof resolveWorkerPullRequest>[0] &
    Parameters<typeof senderCanSteer>[0] & {
      createIssueComment: (owner: string, repo: string, index: number, body: string) => Promise<unknown>;
    };
  job: IssueJob;
  latchReason: string;
  skipLatches: SkipLatchStore;
  botUsername: string;
  trustedSenderLogins?: readonly string[] | null;
  followupIgnoreLogins?: readonly string[];
  forgeKind?: string;
  log: (message: string) => void;
}

function triggerLabel(job: IssueJob): { label: string; idForBody: number | undefined } {
  const commentId = job.trigger?.commentId;
  const reviewId = job.trigger?.reviewId;
  if (commentId !== undefined) return { label: `comment ${commentId}`, idForBody: commentId };
  if (reviewId !== undefined) return { label: `review ${reviewId}`, idForBody: reviewId };
  return { label: "wake", idForBody: undefined };
}

function pickupResetText(forgeKind?: string): string {
  if ((forgeKind ?? "").toLowerCase() === "github") return "re-label to reset pickup";
  return "unassign/re-assign to reset pickup";
}

/**
 * Visible notice for a follow-up wake skipped under a `stuck:` latch.
 *
 * Ordinary comment/review wakes only. Fail-closed: any unreadable PR,
 * trust, or handled state posts nothing. At most one send per trigger:
 * the trigger id is claimed in the durable follow-up handled latch under
 * the current lease/generation before the send; a stale lease or bumped
 * generation claims nothing and posts nothing. A failed send is logged,
 * never retried (the claim already blocks a redelivery duplicate).
 */
export async function maybePostLatchedSkipNotice(deps: LatchedSkipNoticeDeps): Promise<void> {
  const { api, job, latchReason, skipLatches, botUsername, log } = deps;
  const { label } = triggerLabel(job);
  const prefix = `${job.owner}/${job.repo}#${job.issueNumber}`;
  if (job.mode !== "follow-up") {
    log(`latched skip notice skipped for ${prefix} ${label}: not a follow-up wake`);
    return;
  }
  const commentId = job.trigger?.commentId;
  const reviewId = job.trigger?.reviewId;
  if (commentId === undefined && reviewId === undefined) {
    log(`latched skip notice skipped for ${prefix} ${label}: not a comment/review wake`);
    return;
  }
  const sender = job.trigger?.sender;
  if (loginEquals(sender, botUsername)) {
    log(`latched skip notice skipped for ${prefix} ${label}: sender is bot`);
    return;
  }
  if (loginInList(sender, deps.followupIgnoreLogins)) {
    log(`latched skip notice skipped for ${prefix} ${label}: sender ignored`);
    return;
  }
  let trusted = false;
  try {
    trusted = await senderCanSteer(api, job.owner, job.repo, sender, deps.trustedSenderLogins ?? undefined);
  } catch {
    trusted = false;
  }
  if (!trusted) {
    log(`latched skip notice skipped for ${prefix} ${label}: untrusted sender`);
    return;
  }
  let prNumber: number;
  try {
    const pr = await resolveWorkerPullRequest(api, job.owner, job.repo, job.issueNumber, botUsername, job.prNumber);
    if (!pr || !isEligibleWorkerPR(pr, job.owner, job.repo) || pr.state !== "open" || pr.merged) {
      log(`latched skip notice skipped for ${prefix} ${label}: PR not open or eligible`);
      return;
    }
    prNumber = pr.number;
  } catch (err) {
    log(`latched skip notice skipped for ${prefix} ${label}: PR lookup failed: ${errorMessage(err)}`);
    return;
  }
  const key = { owner: job.owner, repo: job.repo, issueNumber: job.issueNumber };
  let handled: Awaited<ReturnType<typeof readFollowUpLatch>>;
  try {
    handled = await readFollowUpLatch(skipLatches, key);
  } catch (err) {
    log(`latched skip notice skipped for ${prefix} ${label}: handled read failed: ${errorMessage(err)}`);
    return;
  }
  if (commentId !== undefined && handled.handledCommentIds.includes(commentId)) {
    log(`latched skip notice skipped for ${prefix} ${label}: already handled`);
    return;
  }
  if (reviewId !== undefined && handled.handledReviewIds.includes(reviewId)) {
    log(`latched skip notice skipped for ${prefix} ${label}: already handled`);
    return;
  }
  try {
    const nextCommentIds =
      commentId !== undefined && !handled.handledCommentIds.includes(commentId)
        ? [...handled.handledCommentIds, commentId]
        : [...handled.handledCommentIds];
    const nextReviewIds =
      reviewId !== undefined && !handled.handledReviewIds.includes(reviewId)
        ? [...handled.handledReviewIds, reviewId]
        : [...handled.handledReviewIds];
    await skipLatches.put(key, {
      followup: {
        prNumber: handled.prNumber || prNumber,
        round: handled.round,
        lastHeadSha: handled.lastHeadSha,
        handledCommentIds: nextCommentIds,
        handledReviewIds: nextReviewIds,
        handledReviewFindings: handled.handledReviewFindings,
        updatedAt: new Date().toISOString(),
        ...(handled.suggestionHold ? { suggestionHold: handled.suggestionHold } : {}),
        ...(handled.prClosing ? { prClosing: handled.prClosing } : {}),
      },
    });
  } catch (err) {
    log(`latched skip notice skipped for ${prefix} ${label}: stale lease or generation: ${errorMessage(err)}`);
    return;
  }
  const kind = commentId !== undefined ? "comment" : "review";
  const id = commentId ?? reviewId;
  const body =
    `Jumi did not act on your ${kind}${id !== undefined ? ` ${id}` : ""}: ${latchReason}. ` +
    `To retry, use the board stuck kick, or ${pickupResetText(deps.forgeKind)}.`;
  try {
    await api.createIssueComment(job.owner, job.repo, prNumber, body);
  } catch (err) {
    log(`latched skip notice failed for ${prefix} ${label}: ${errorMessage(err)}`);
    return;
  }
  log(`latched skip notice posted for ${prefix} ${label}`);
}
