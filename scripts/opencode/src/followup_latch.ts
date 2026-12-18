import type { FollowUpState, HandledReviewFinding } from "./followup.ts";
import type { PersistedPrClosing } from "./pr_closing.ts";

/**
 * Extras every follow-up latch rewrite must carry forward: the recorded
 * answer-round grant identity (so a pushed or failed attempt never clears
 * the one-grant record and a distinct later wake stays capped), plus the
 * suggestion hold, PR-closing state and last Pi failure-advance identity.
 * All latch write sites spread this helper instead of repeating the
 * conditional spreads, so a new write path cannot silently drop the grant.
 */
export function preservedFollowUpExtras(
  source: Pick<FollowUpState, "suggestionHold" | "prClosing" | "answerGrant" | "failureAdvance">
): Pick<FollowUpState, "suggestionHold" | "prClosing" | "answerGrant" | "failureAdvance"> {
  return {
    ...(source.suggestionHold ? { suggestionHold: source.suggestionHold } : {}),
    ...(source.prClosing ? { prClosing: source.prClosing } : {}),
    ...(source.answerGrant ? { answerGrant: source.answerGrant } : {}),
    ...(source.failureAdvance ? { failureAdvance: source.failureAdvance } : {}),
  };
}

/**
 * Latch payload shared by a pushed/no-change attempt (`recordAttempt`) and
 * the engine-failure catch: bump the round when the round carried feedback
 * and carry the grant, suggestion hold and closing state forward. Callers
 * pass the closing record explicitly so the attempt shape (latest only) and
 * the failure shape (latest falling back to the stored record) stay distinct.
 */
export function buildAttemptLatchPayload(
  state: FollowUpState,
  opts: {
    prNumber: number;
    headSha: string;
    handledCommentIds: number[];
    handledReviewIds: number[];
    handledReviewFindings: HandledReviewFinding[];
    hasFeedback: boolean;
    updatedAt: string;
    prClosing?: PersistedPrClosing;
  }
): FollowUpState {
  return {
    prNumber: opts.prNumber,
    round: opts.hasFeedback ? state.round + 1 : state.round,
    lastHeadSha: opts.headSha,
    handledCommentIds: opts.handledCommentIds,
    handledReviewIds: opts.handledReviewIds,
    handledReviewFindings: opts.handledReviewFindings,
    updatedAt: opts.updatedAt,
    ...preservedFollowUpExtras({
      suggestionHold: state.suggestionHold,
      prClosing: opts.prClosing,
      answerGrant: state.answerGrant,
      failureAdvance: state.failureAdvance,
    }),
  };
}

/**
 * Latch payload for `persistPrClosingRecord`: keep the round, head and
 * handled state, set the closing record, and carry the grant forward.
 */
export function buildPrClosingLatch(
  current: FollowUpState,
  record: PersistedPrClosing,
  updatedAt: string,
  prNumber?: number
): FollowUpState {
  return {
    prNumber: prNumber ?? current.prNumber,
    round: current.round,
    lastHeadSha: current.lastHeadSha,
    handledCommentIds: current.handledCommentIds,
    handledReviewIds: current.handledReviewIds,
    handledReviewFindings: current.handledReviewFindings,
    updatedAt,
    ...preservedFollowUpExtras(current),
    prClosing: record,
  };
}

/**
 * Latch payload that records a post-cap trigger as handled without bumping
 * the round: a redelivered webhook for the same comment/review id hits
 * `comment-already-handled` instead of posting a second refusal, and the
 * recorded grant survives so a distinct later wake stays capped.
 */
export function buildPostCapHandledLatch(
  current: FollowUpState,
  trigger: { commentId?: number; reviewId?: number },
  updatedAt: string,
  prNumber?: number
): FollowUpState {
  const handledCommentIds = [...current.handledCommentIds];
  const handledReviewIds = [...current.handledReviewIds];
  if (trigger.commentId !== undefined && !handledCommentIds.includes(trigger.commentId)) {
    handledCommentIds.push(trigger.commentId);
  }
  if (trigger.reviewId !== undefined && !handledReviewIds.includes(trigger.reviewId)) {
    handledReviewIds.push(trigger.reviewId);
  }
  return {
    prNumber: prNumber ?? current.prNumber,
    round: current.round,
    lastHeadSha: current.lastHeadSha,
    handledCommentIds,
    handledReviewIds,
    handledReviewFindings: current.handledReviewFindings,
    updatedAt,
    ...preservedFollowUpExtras(current),
  };
}
