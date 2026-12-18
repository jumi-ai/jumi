/**
 * Fallback effective-status expectation for Pi Gitea recovery (jumi#1382).
 *
 * Used only when no saved or strictly resolved outcome exists: recomputes
 * the publisher's effective verdict (and its incomplete-no-findings skip
 * expectation) from the saved markdown so attribution never upgrades a
 * failure with no blocking findings to a green success.
 */

import {
  assembleReviewComment,
  carriedStatusReason,
  deriveEffectivePublication,
  INCOMPLETE_NO_FINDINGS_REASON,
  type PublishedReviewOutcome,
  postedStatusOfOutcome,
  prepareReviewComment,
  truncatedStatusDescription,
} from "./review_effective.ts";
import { hasBlockingFindings, MAX_SUGGESTION_FINDINGS } from "./verdict.ts";

export interface PiRecoveryExpectedInput {
  markdown: string;
  previousFindings?: readonly string[];
  reviewRound?: number;
  blockingQuestionAuthors?: readonly string[];
  prAuthor?: string | undefined;
  singleFilePath?: string;
  escalationBypassCheck?: string | null;
  risksBlock?: boolean;
  suggestionCap?: number;
  maintainerQuestionsHoldEnabled?: boolean;
  savedOutcome?: PublishedReviewOutcome | null;
}

export function piRecoveryEffectiveDescription(input: PiRecoveryExpectedInput): {
  state: "success" | "failure" | undefined;
  reason: string | undefined;
  postedState?: "success" | "failure" | "pending";
  postedDescription?: string;
  incompleteNoFindings?: boolean;
} {
  if (input.savedOutcome) {
    const posted = postedStatusOfOutcome(input.savedOutcome);
    return {
      state: input.savedOutcome.state,
      reason: input.savedOutcome.reason,
      postedState: posted.state,
      postedDescription: posted.description,
      ...(input.savedOutcome.incompleteNoFindings ? { incompleteNoFindings: true } : {}),
    };
  }
  const prepared = prepareReviewComment(input.markdown);
  if (prepared.parsed.verdict.incomplete) return { state: undefined, reason: undefined };
  // Mirror the publisher's incomplete branch: a failure trailer with no
  // published blocking finding expects the failure skip status, never the
  // upgraded success the effective-verdict derivation would pick.
  if (
    prepared.parsed.verdict.state === "failure" &&
    !hasBlockingFindings(prepared.cleanComment, { singleFilePath: input.singleFilePath })
  ) {
    return {
      state: "failure",
      reason: INCOMPLETE_NO_FINDINGS_REASON,
      postedState: "failure",
      postedDescription: INCOMPLETE_NO_FINDINGS_REASON,
      incompleteNoFindings: true,
    };
  }
  const assembled = assembleReviewComment({
    prepared,
    ...(input.singleFilePath !== undefined ? { singleFilePath: input.singleFilePath } : {}),
    suggestionCap: input.suggestionCap ?? MAX_SUGGESTION_FINDINGS,
  });
  const derived = deriveEffectivePublication({
    parsed: prepared.parsed,
    comment: assembled.comment,
    ...(input.singleFilePath !== undefined ? { singleFilePath: input.singleFilePath } : {}),
    ...(input.previousFindings ? { previousFindings: input.previousFindings } : {}),
    ...(input.reviewRound !== undefined ? { reviewRound: input.reviewRound } : {}),
    ...(input.prAuthor !== undefined ? { prAuthor: input.prAuthor } : {}),
    ...(input.escalationBypassCheck !== undefined ? { escalationBypassCheck: input.escalationBypassCheck } : {}),
    resultMarkdown: input.markdown,
    policy: {
      blockingQuestionAuthors: input.blockingQuestionAuthors,
      risksBlock: input.risksBlock ?? true,
      maintainerQuestionsHoldEnabled: input.maintainerQuestionsHoldEnabled ?? true,
    },
  });
  const reason = carriedStatusReason(derived.effectiveVerdict, assembled.comment);
  return {
    state: derived.effectiveVerdict.state,
    reason,
    postedState: derived.effectiveVerdict.state,
    postedDescription: reason,
  };
}

/** Forge-limited comparison form of the effective reason. */
export function piRecoveryTruncatedDescription(reason: string | undefined): string | undefined {
  if (reason == null) return undefined;
  return truncatedStatusDescription(reason);
}
