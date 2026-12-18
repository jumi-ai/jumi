/**
 * Shared parent-effective publication calculation for reviews (jumi#1382).
 *
 * `publishReviewResult` and Pi Gitea recovery must derive the same comment,
 * finding counts, trailer and status description from one saved outcome.
 * Keeping the pure derivation in one module prevents recovery from
 * re-implementing the publisher (question authors, risk policy, suggestion
 * cap, maintainer opt-out, escalation and review round) and guessing a
 * different verdict.
 */

import { CI_ABSENT_NOTE } from "./ci.ts";
import { selectEffectiveVerdictWithEscalationBypass } from "./ci_escalation.ts";
import {
  hasIndependentFallbackLine,
  stripIndependentFallbackLine,
  withIndependentFallbackLine,
} from "./independent_review_fallback.ts";
import { attachCarryNote } from "./review_carry.ts";
import { parseBlockingFindings, partitionRisksForAdvisoryRule } from "./review_findings.ts";
import {
  GITEA_STATUS_DESCRIPTION_MAX_BYTES,
  omitOpenCodeStderr,
  truncateStatusDescription,
} from "./status_description.ts";
import {
  buildCheckTrailer,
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
  openQuestionDescription,
  type ParsedReviewOutput,
  parseCheckLine,
  parseReviewOutput,
  THIRD_REVIEW_ADVISORY_ROUND,
} from "./verdict.ts";

export interface PreparedReviewComment {
  parsed: ParsedReviewOutput;
  sameFamilyDisclosure: boolean;
  cleanComment: string;
}

/** Parse the saved markdown and strip the parent-owned disclosure line. */
export function prepareReviewComment(markdown: string, sameFamilyDisclosure?: boolean): PreparedReviewComment {
  const parsed = parseReviewOutput(markdown);
  return {
    parsed,
    sameFamilyDisclosure: sameFamilyDisclosure ?? hasIndependentFallbackLine(markdown),
    cleanComment: stripIndependentFallbackLine(parsed.comment),
  };
}

export function needsSingleFilePath(text: string): boolean {
  for (const original of text.split(/\r?\n/)) {
    const line = original.trim().replace(/^(?:[-*]|\d+\.)\s+/, "");
    if (/^L\d+:\s+\S/.test(line)) return true;
  }
  return false;
}

export function singleFilePathFromFiles(markdown: string, files: readonly { filename?: string }[]): string | undefined {
  const prepared = prepareReviewComment(markdown);
  if (!needsSingleFilePath(prepared.cleanComment)) return undefined;
  const names = [
    ...new Set(
      files.map((file) => file.filename).filter((name): name is string => typeof name === "string" && name !== "")
    ),
  ];
  return names.length === 1 ? names[0] : undefined;
}

export interface AssembledReviewComment {
  comment: string;
  capped: { comment: string; posted: number; dropped: number };
}

/** Assemble the final published top-level comment from prepared markdown and cap. */
export function assembleReviewComment(input: {
  prepared: PreparedReviewComment;
  singleFilePath?: string;
  suggestionCap: number;
  excludedNote?: string;
}): AssembledReviewComment {
  const opts = { singleFilePath: input.singleFilePath };
  const kept = keepReviewFindingLines(input.prepared.cleanComment, { ...opts, keep: [CI_ABSENT_NOTE] });
  const capped = capSuggestionFindings(kept, {
    ...opts,
    keep: [CI_ABSENT_NOTE],
    maxSuggestions: input.suggestionCap,
  });
  const excludedNote = input.excludedNote ?? "";
  const baseComment = excludedNote
    ? capped.comment
      ? `${capped.comment.trimEnd()}\n\n${excludedNote}`
      : excludedNote
    : capped.comment;
  const commented = attachCarryNote(baseComment, input.prepared.cleanComment);
  const comment = input.prepared.sameFamilyDisclosure
    ? withIndependentFallbackLine(stripIndependentFallbackLine(commented))
    : commented;
  return { comment, capped };
}

export interface EffectiveReviewPolicy {
  blockingQuestionAuthors?: readonly string[];
  risksBlock: boolean;
  maintainerQuestionsHoldEnabled: boolean;
}

export interface DerivedEffectivePublication {
  blockingQuestions: number;
  publishedBugs: number;
  publishedRisksTotal: number;
  publishedSuggestions: number;
  blockingRisks: number;
  nonBlockingRisks: number;
  publishedFailureReason: string;
  publishedSuccessReason: string;
  publishedMaintainers: number;
  countedMaintainers: number;
  rejectedBypass?: string;
  effectiveVerdict: {
    state: "success" | "failure";
    description: string;
    incomplete: boolean;
  };
  publishedCheckLine: string | undefined;
  modelReason: string;
}

/** Derive the publisher's effective verdict/trailer from assembled counts and policy. */
export function deriveEffectivePublication(input: {
  parsed: ParsedReviewOutput;
  comment: string;
  singleFilePath?: string;
  previousFindings?: readonly string[];
  reviewRound?: number;
  prAuthor?: string;
  escalationBypassCheck?: string | null;
  resultMarkdown: string;
  policy: EffectiveReviewPolicy;
}): DerivedEffectivePublication {
  const opts = { singleFilePath: input.singleFilePath };
  const blockingQuestions =
    !input.parsed.verdict.incomplete &&
    input.parsed.verdict.state === "success" &&
    isBlockingQuestionAuthor(input.prAuthor, input.policy.blockingQuestionAuthors)
      ? countNonMaintainerQuestionFindings(input.comment, opts)
      : 0;
  const publishedBugs = countBugFindings(input.comment, opts);
  const publishedRisksTotal = countRiskFindings(input.comment, opts);
  const publishedSuggestions = countSuggestionFindings(input.comment, opts);
  const risksBlock = input.policy.risksBlock;
  const reviewRound = Math.max(1, Math.floor(input.reviewRound ?? 1));
  let blockingRisks = risksBlock ? publishedRisksTotal : 0;
  let nonBlockingRisks = risksBlock ? 0 : publishedRisksTotal;
  if (risksBlock && publishedRisksTotal > 0 && reviewRound >= THIRD_REVIEW_ADVISORY_ROUND) {
    const currRisks = parseBlockingFindings(input.comment, opts).filter((finding) => finding.severity === "risk");
    const prevText = (input.previousFindings ?? []).join("\n\n");
    const prevBlocking = prevText ? parseBlockingFindings(prevText, opts) : [];
    const split = partitionRisksForAdvisoryRule(currRisks, prevBlocking);
    blockingRisks = split.blocking.length;
    nonBlockingRisks = split.advisory.length;
  }
  const publishedFailureReason = describeBlockingReason(publishedBugs, blockingRisks);
  const publishedMaintainers = countMaintainerQuestionFindings(input.comment, opts);
  const countedMaintainers = input.policy.maintainerQuestionsHoldEnabled ? publishedMaintainers : 0;
  const publishedSuccessReason =
    nonBlockingRisks > 0
      ? describeSuccessWithNonBlockingRisks(publishedSuggestions, nonBlockingRisks, countedMaintainers)
      : describeSuccessReason(publishedSuggestions, countedMaintainers);
  const { rejectedBypass, ...effectiveVerdict } = selectEffectiveVerdictWithEscalationBypass({
    escalationBypassCheck: input.escalationBypassCheck,
    resultMarkdown: input.resultMarkdown,
    verdictIncomplete: input.parsed.verdict.incomplete,
    verdictState: input.parsed.verdict.state,
    verdictDescription: input.parsed.verdict.description,
    openMaintainerQuestions: countedMaintainers,
    blockingQuestions,
    blockingQuestionDescription: openQuestionDescription(blockingQuestions),
    publishedFailureDescription: publishedFailureReason,
    publishedSuccessDescription: publishedSuccessReason || "No blocking issues",
    hasBlockingContent: publishedBugs > 0 || blockingRisks > 0,
  });
  const modelReason = input.parsed.checkLine ? (parseCheckLine(input.parsed.checkLine)?.reason ?? "") : "";
  const needsMaintainerTrailer =
    countedMaintainers > 0 && !input.parsed.verdict.incomplete && input.parsed.verdict.state === "success";
  const needsSuggestionTrailer =
    publishedSuggestions > 0 && !input.parsed.verdict.incomplete && input.parsed.verdict.state === "success";
  const needsDowngradeTrailer =
    !input.parsed.verdict.incomplete &&
    (effectiveVerdict.state !== input.parsed.verdict.state ||
      (effectiveVerdict.state === "success" && nonBlockingRisks > 0));
  const publishedCheckLine =
    modelReason.trim() !== "" || needsMaintainerTrailer || needsSuggestionTrailer || needsDowngradeTrailer
      ? buildCheckTrailer(effectiveVerdict.state, effectiveVerdict.description)
      : input.parsed.checkLine;
  return {
    blockingQuestions,
    publishedBugs,
    publishedRisksTotal,
    publishedSuggestions,
    blockingRisks,
    nonBlockingRisks,
    publishedFailureReason,
    publishedSuccessReason,
    publishedMaintainers,
    countedMaintainers,
    ...(rejectedBypass !== undefined ? { rejectedBypass } : {}),
    effectiveVerdict,
    publishedCheckLine,
    modelReason,
  };
}

/** Carried-review status description override shared by publisher and recovery. */
export function carriedStatusReason(
  effective: { state: "success" | "failure"; description: string },
  comment: string
): string {
  let description = effective.description;
  if (effective.state === "success") {
    const carriedFrom = /Carried forward from\s+`([0-9a-f]{7,40})`/i.exec(comment)?.[1];
    if (carriedFrom) description = `Carried from ${carriedFrom.slice(0, 12)}`;
  }
  return description;
}

export interface PublishedReviewOutcome {
  version: 1;
  /** Effective verdict trailer state. */
  state: "success" | "failure";
  /** Effective description before forge status truncation (incl. carried override). */
  reason: string;
  /** Exact forge-limited status description posted for this outcome. */
  statusDescription: string;
  /** Final published top-level comment body (without marker/header/trailer). */
  comment: string;
  /** Check trailer line placed in the verdict body, when one is published. */
  checkLine?: string;
  singleFilePath?: string;
  runner?: string | null;
  blockingQuestionAuthors?: string[];
  blockingQuestions?: number;
  risksBlock?: boolean;
  maintainerQuestionsHoldEnabled?: boolean;
  suggestionCap?: number;
  suggestionPosted?: number;
  suggestionDropped?: number;
}

function isPublishedReviewOutcome(value: unknown): value is PublishedReviewOutcome {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.version === 1 &&
    (rec.state === "success" || rec.state === "failure") &&
    typeof rec.reason === "string" &&
    typeof rec.statusDescription === "string" &&
    typeof rec.comment === "string"
  );
}

export function parsePublishedReviewOutcome(value: unknown): PublishedReviewOutcome | undefined {
  if (typeof value === "string") {
    try {
      return parsePublishedReviewOutcome(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  return isPublishedReviewOutcome(value) ? value : undefined;
}

/** Forge-limited status description transformation shared with recovery. */
export function truncatedStatusDescription(reason: string): string {
  return truncateStatusDescription(omitOpenCodeStderr(reason), {
    maxBytes: GITEA_STATUS_DESCRIPTION_MAX_BYTES,
  });
}

/** Outcome computed before the first forge write for Pi Gitea recovery. */
export function derivePublishedReviewOutcome(input: {
  markdown: string;
  policy: EffectiveReviewPolicy & { suggestionCap: number };
  sameFamilyDisclosure?: boolean;
  singleFilePath?: string;
  runner?: string | null;
  excludedNote?: string;
  previousFindings?: readonly string[];
  reviewRound?: number;
  prAuthor?: string;
  escalationBypassCheck?: string | null;
}): PublishedReviewOutcome | undefined {
  const prepared = prepareReviewComment(input.markdown, input.sameFamilyDisclosure);
  if (prepared.parsed.verdict.incomplete) return undefined;
  if (prepared.parsed.verdict.state === "failure") {
    const singleFilePath = input.singleFilePath;
    const hasBlocking =
      countBugFindings(prepared.cleanComment, { singleFilePath }) +
      countRiskFindings(prepared.cleanComment, { singleFilePath });
    if (hasBlocking <= 0) return undefined;
  }
  const assembled = assembleReviewComment({
    prepared,
    ...(input.singleFilePath !== undefined ? { singleFilePath: input.singleFilePath } : {}),
    suggestionCap: input.policy.suggestionCap,
    ...(input.excludedNote !== undefined ? { excludedNote: input.excludedNote } : {}),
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
      blockingQuestionAuthors: input.policy.blockingQuestionAuthors,
      risksBlock: input.policy.risksBlock,
      maintainerQuestionsHoldEnabled: input.policy.maintainerQuestionsHoldEnabled,
    },
  });
  const reason = carriedStatusReason(derived.effectiveVerdict, assembled.comment);
  return {
    version: 1,
    state: derived.effectiveVerdict.state,
    reason,
    statusDescription: truncatedStatusDescription(reason),
    comment: assembled.comment,
    ...(derived.publishedCheckLine !== undefined ? { checkLine: derived.publishedCheckLine } : {}),
    ...(input.singleFilePath !== undefined ? { singleFilePath: input.singleFilePath } : {}),
    ...(input.runner !== undefined ? { runner: input.runner } : {}),
    ...(input.policy.blockingQuestionAuthors
      ? { blockingQuestionAuthors: [...input.policy.blockingQuestionAuthors] }
      : {}),
    blockingQuestions: derived.blockingQuestions,
    risksBlock: input.policy.risksBlock,
    maintainerQuestionsHoldEnabled: input.policy.maintainerQuestionsHoldEnabled,
    suggestionCap: input.policy.suggestionCap,
    suggestionPosted: assembled.capped.posted,
    suggestionDropped: assembled.capped.dropped,
  };
}
