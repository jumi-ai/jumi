/**
 * Parent-effective status expectation for Pi Gitea recovery (jumi#1281).
 *
 * Recomputes the publisher's effective verdict from the saved markdown with
 * the same parent normalization `publishReviewResult` applies (published
 * finding counts, never the model free-text reason; third-review advisory
 * downgrade; blocking-question gate; escalation-bypass enforcement), then
 * applies the same forge-limited transform (`omitOpenCodeStderr` + 255-byte
 * truncate). A bare model trailer still yields a concrete effective reason
 * (`No blocking issues` or the published counts), so recovery never matches
 * any same-head terminal status on state alone.
 */

import { CI_ABSENT_NOTE } from "./ci.ts";
import { selectEffectiveVerdictWithEscalationBypass } from "./ci_escalation.ts";
import { parseBlockingFindings, partitionRisksForAdvisoryRule } from "./review_findings.ts";
import {
  GITEA_STATUS_DESCRIPTION_MAX_BYTES,
  omitOpenCodeStderr,
  truncateStatusDescription,
} from "./status_description.ts";
import {
  capSuggestionFindings,
  countBugFindings,
  countMaintainerQuestionFindings,
  countNonMaintainerQuestionFindings,
  countRiskFindings,
  countSuggestionFindings,
  describeBlockingReason,
  describeSuccessReason,
  describeSuccessWithNonBlockingRisks,
  isBlockingQuestionAuthor,
  keepReviewFindingLines,
  MAX_SUGGESTION_FINDINGS,
  openQuestionDescription,
  parseReviewOutput,
  THIRD_REVIEW_ADVISORY_ROUND,
} from "./verdict.ts";

export interface PiRecoveryExpectedInput {
  markdown: string;
  previousFindings?: readonly string[];
  reviewRound?: number;
  blockingQuestionAuthors?: readonly string[];
  prAuthor?: string | undefined;
  singleFilePath?: string;
  escalationBypassCheck?: string | null;
}

export function piRecoveryEffectiveDescription(input: PiRecoveryExpectedInput): {
  state: "success" | "failure" | undefined;
  reason: string | undefined;
} {
  const parsed = parseReviewOutput(input.markdown);
  if (parsed.verdict.incomplete) return { state: undefined, reason: undefined };
  const kept = keepReviewFindingLines(parsed.comment, {
    ...(input.singleFilePath ? { singleFilePath: input.singleFilePath } : {}),
    keep: [CI_ABSENT_NOTE],
  });
  const capped = capSuggestionFindings(kept, {
    ...(input.singleFilePath ? { singleFilePath: input.singleFilePath } : {}),
    keep: [CI_ABSENT_NOTE],
    maxSuggestions: MAX_SUGGESTION_FINDINGS,
  });
  const comment = capped.comment;
  const opts = input.singleFilePath ? { singleFilePath: input.singleFilePath } : {};
  const publishedBugs = countBugFindings(comment, opts);
  const publishedRisksTotal = countRiskFindings(comment, opts);
  const publishedSuggestions = countSuggestionFindings(comment, opts);
  const _risksBlock = true;
  const reviewRound = Math.max(1, Math.floor(input.reviewRound ?? 1));
  let blockingRisks = publishedRisksTotal;
  let nonBlockingRisks = 0;
  if (publishedRisksTotal > 0 && reviewRound >= THIRD_REVIEW_ADVISORY_ROUND) {
    const currRisks = parseBlockingFindings(comment, opts).filter((finding) => finding.severity === "risk");
    const prevText = (input.previousFindings ?? []).join("\n\n");
    const prevBlocking = prevText ? parseBlockingFindings(prevText, opts) : [];
    const split = partitionRisksForAdvisoryRule(currRisks, prevBlocking);
    blockingRisks = split.blocking.length;
    nonBlockingRisks = split.advisory.length;
  }
  const publishedFailureReason = describeBlockingReason(publishedBugs, blockingRisks);
  const publishedMaintainers = countMaintainerQuestionFindings(comment, opts);
  const countedMaintainers = publishedMaintainers;
  const publishedSuccessReason =
    nonBlockingRisks > 0
      ? describeSuccessWithNonBlockingRisks(publishedSuggestions, nonBlockingRisks, countedMaintainers)
      : describeSuccessReason(publishedSuggestions, countedMaintainers);
  const blockingQuestions =
    !parsed.verdict.incomplete &&
    parsed.verdict.state === "success" &&
    isBlockingQuestionAuthor(input.prAuthor, input.blockingQuestionAuthors)
      ? countNonMaintainerQuestionFindings(comment, opts)
      : 0;
  const { rejectedBypass: _rejected, ...effective } = selectEffectiveVerdictWithEscalationBypass({
    escalationBypassCheck: input.escalationBypassCheck ?? null,
    resultMarkdown: input.markdown,
    verdictIncomplete: parsed.verdict.incomplete,
    verdictState: parsed.verdict.state,
    verdictDescription: parsed.verdict.description,
    openMaintainerQuestions: countedMaintainers,
    blockingQuestions,
    blockingQuestionDescription: openQuestionDescription(blockingQuestions),
    publishedFailureDescription: publishedFailureReason,
    publishedSuccessDescription: publishedSuccessReason || "No blocking issues",
    hasBlockingContent: publishedBugs > 0 || blockingRisks > 0,
  });
  void _rejected;
  let description = effective.description;
  if (effective.state === "success") {
    const carriedFrom = /Carried forward from\s+`([0-9a-f]{7,40})`/i.exec(comment)?.[1];
    if (carriedFrom) description = `Carried from ${carriedFrom.slice(0, 12)}`;
  }
  return { state: effective.state, reason: description };
}

/** Forge-limited comparison form of the effective reason. */
export function piRecoveryTruncatedDescription(reason: string | undefined): string | undefined {
  if (reason == null) return undefined;
  return truncateStatusDescription(omitOpenCodeStderr(reason), {
    maxBytes: GITEA_STATUS_DESCRIPTION_MAX_BYTES,
  });
}
