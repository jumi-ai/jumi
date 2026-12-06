/**
 * Same-head `followup-body` re-review for Pi follow-ups (split from
 * `pi_jobs.ts` for the file-size ratchet).
 *
 * Mirrors legacy `maybeQueueBodyOnlyReview`: after a Pi follow-up that
 * pushed nothing on a no-changes outcome, queue exactly one `followup-body`
 * review when the Jumi body region changed and the latest Jumi review on the
 * live head failed. Only no-changes outcomes queue, so a `stuck:` skip never
 * re-queues even though Pi refreshes the body there too. Fail-open: a forge
 * read or enqueue failure only logs.
 */

import type { ConflictResult } from "./conflict.ts";
import type { FollowUpResult } from "./followup.ts";
import type { ImplementResult } from "./implement.ts";
import type { IssueApi } from "./ports.ts";
import type { ReviewJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";

export interface PiBodyOnlyReviewOptions {
  api: IssueApi;
  owner: string;
  repo: string;
  prNumber: number;
  result: ImplementResult | FollowUpResult | ConflictResult;
  kind: "implement" | "follow-up" | "conflict";
  refreshed: { changed: boolean; headSha: string; prUpdatedAt?: string };
  fallbackHeadSha?: string;
  botUsername: string;
  reviewQueue?: {
    enqueue(job: ReviewJob): Promise<{ key: string; queued: boolean }> | { key: string; queued: boolean };
  };
  log: (message: string) => void;
}

export async function maybeQueuePiBodyOnlyReview(opts: PiBodyOnlyReviewOptions): Promise<void> {
  if (opts.kind !== "follow-up") return;
  if (opts.result.status !== "no-changes") return;
  if (!opts.reviewQueue) return;
  const headSha = opts.refreshed.headSha || opts.fallbackHeadSha || "";
  if (!headSha) return;
  if (!opts.refreshed.changed) return;
  let lastReviewFailed = false;
  try {
    const { isLastJumiReviewFailedOnHead, shouldQueueReviewAfterBodyChange } = await import("./followup.ts");
    const { BODY_ONLY_REVIEW_ACTION } = await import("./review.ts");
    const [comments, reviews] = await Promise.all([
      opts.api.listIssueComments(opts.owner, opts.repo, opts.prNumber),
      opts.api.listPullReviews(opts.owner, opts.repo, opts.prNumber),
    ]);
    lastReviewFailed = isLastJumiReviewFailedOnHead(
      { jumiReviews: reviews, jumiStickies: comments },
      headSha,
      opts.botUsername
    );
    if (!shouldQueueReviewAfterBodyChange(opts.refreshed.changed, lastReviewFailed)) return;
    const job: ReviewJob = {
      delivery: `followup-body-${opts.prNumber}-${headSha}`,
      owner: opts.owner,
      repo: opts.repo,
      prNumber: opts.prNumber,
      action: BODY_ONLY_REVIEW_ACTION,
      headSha,
      receivedAt: new Date().toISOString(),
      ...(opts.refreshed.prUpdatedAt ? { prUpdatedAt: opts.refreshed.prUpdatedAt } : {}),
    };
    try {
      await opts.reviewQueue.enqueue(job);
    } catch (err) {
      opts.log(`body-only review requeue failed for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`);
    }
  } catch (err) {
    opts.log(`body-only review requeue skipped for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`);
  }
}
