/**
 * Shared parent-effective publication calculation for reviews (jumi#1382).
 *
 * `publishReviewResult` and Pi recovery must derive the same comment,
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
import { isSuggestionFollowupEnabled, isSuggestionHoldEnabled, type RepoSettingsLoad } from "./repo_settings.ts";
import { attachCarryNote } from "./review_carry.ts";
import { parseBlockingFindings, partitionRisksForAdvisoryRule } from "./review_findings.ts";
import {
  GITEA_STATUS_DESCRIPTION_MAX_BYTES,
  omitOpenCodeStderr,
  truncateStatusDescription,
} from "./status_description.ts";
import { suggestionHoldPendingDescription, suggestionHoldSkippedDescription } from "./suggestion_hold.ts";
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
  hasBlockingFindings,
  isBlockingQuestionAuthor,
  keepReviewFindingLines,
  maintainerHoldPendingDescription,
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
  /**
   * `review_drafts` opt-in captured with the policy that produced the
   * verdict. Carried into the saved outcome so replay re-evaluates the
   * draft/WIP gate against the PR's current draft state under the policy
   * that produced the verdict, not a later settings change. Absent on
   * callers that never loaded settings; the publisher then fails closed.
   */
  reviewDraftsEnabled?: boolean;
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

/** Publisher skip outcome for a failure trailer with no published blocking finding. */
export const INCOMPLETE_NO_FINDINGS_REASON = "Incomplete review: no findings";

/** Snapshot of the inputs the suggestion-hold / skip-note branches read. */
export interface ReviewStatusHoldInput {
  settingsForHold?: RepoSettingsLoad;
  holdOptedIn?: boolean;
  holdForcedByLabel?: boolean;
  automergeEnabled?: boolean;
  /** One-hold latch state at decision time; `absent` when no latch store is wired. */
  suggestionHoldLatch?: "absent" | "unconsumed" | "consumed" | "unavailable";
}

/** Whether the one-round suggestion hold itself is active (before the latch gate). */
export function suggestionHoldEnabledFor(input: {
  holdSuggestionCount: number;
  settingsForHold?: RepoSettingsLoad;
  holdOptedIn?: boolean;
  holdForcedByLabel?: boolean;
  automergeEnabled?: boolean;
}): boolean {
  return (
    input.holdSuggestionCount > 0 &&
    (input.holdOptedIn ?? false) &&
    input.settingsForHold != null &&
    isSuggestionHoldEnabled(input.settingsForHold, input.automergeEnabled ?? true, input.holdForcedByLabel ?? false) &&
    isSuggestionFollowupEnabled(input.settingsForHold)
  );
}

/**
 * Whether an unreadable `automerge`-label admission lookup could change
 * the derived final status under these readable settings if the label
 * were admitted (`holdOptedIn` + `holdForcedByLabel`): the suggestion
 * hold itself, or either `deriveFinalReviewStatus` skip-note branch
 * (follow-up off, restricted mode), which also read `holdOptedIn`.
 * Settings that rule every branch out (an invalid file, or a valid
 * `suggestions_hold_merge: false` file in full mode with follow-up on)
 * make the admission answer immaterial to the outcome.
 */
export function suggestionHoldLabelAdmissionMaterial(input: {
  settingsForHold?: RepoSettingsLoad;
  automergeEnabled?: boolean;
}): boolean {
  const settingsForHold = input.settingsForHold;
  if (settingsForHold == null) return false;
  const automergeEnabled = input.automergeEnabled ?? true;
  return (
    suggestionHoldEnabledFor({
      holdSuggestionCount: 1,
      settingsForHold,
      holdOptedIn: true,
      holdForcedByLabel: true,
      automergeEnabled,
    }) ||
    (automergeEnabled &&
      settingsForHold.state === "valid" &&
      (!isSuggestionFollowupEnabled(settingsForHold) || settingsForHold.mode !== "full"))
  );
}

export interface FinalReviewStatus {
  state: "success" | "failure" | "pending";
  description: string;
  suggestionHoldPending: boolean;
  maintainerHeld: boolean;
}

/**
 * Final forge status the publisher posts for an effective verdict: the
 * suggestion hold / skip-note branches, then the maintainer hold, then the
 * carried override. One pure implementation shared by `publishReviewResult`
 * and the saved-outcome derivation, so recovery predicts the exact status
 * the first publication posted (including `pending`) instead of the bare
 * effective verdict.
 */
export function deriveFinalReviewStatus(input: {
  effectiveState: "success" | "failure";
  effectiveDescription: string;
  comment: string;
  parsedIncomplete: boolean;
  blockingQuestions: number;
  publishedSuggestions: number;
  maintainerQuestions: number;
  maintainerQuestionsHoldEnabled: boolean;
  hold?: ReviewStatusHoldInput;
}): FinalReviewStatus {
  const settingsForHold = input.hold?.settingsForHold;
  const holdOptedIn = input.hold?.holdOptedIn ?? false;
  const holdDeployOn = input.hold?.automergeEnabled ?? true;
  const latch = input.hold?.suggestionHoldLatch ?? "absent";
  const holdSuggestionCount =
    !input.parsedIncomplete && input.effectiveState === "success" && input.blockingQuestions === 0
      ? input.publishedSuggestions
      : 0;
  const holdEnabled = suggestionHoldEnabledFor({
    holdSuggestionCount,
    settingsForHold,
    holdOptedIn,
    holdForcedByLabel: input.hold?.holdForcedByLabel ?? false,
    automergeEnabled: holdDeployOn,
  });
  let state: FinalReviewStatus["state"] = input.effectiveState;
  let description = input.effectiveDescription;
  let suggestionHoldPending = false;
  if (holdEnabled && latch !== "absent") {
    if (latch === "unconsumed") {
      state = "pending";
      description = suggestionHoldPendingDescription(holdSuggestionCount);
      suggestionHoldPending = true;
    }
  } else if (
    holdSuggestionCount > 0 &&
    holdOptedIn &&
    settingsForHold != null &&
    holdDeployOn &&
    !isSuggestionFollowupEnabled(settingsForHold)
  ) {
    state = "success";
    description = suggestionHoldSkippedDescription(holdSuggestionCount, "suggestions disabled");
  } else if (
    holdSuggestionCount > 0 &&
    holdOptedIn &&
    settingsForHold?.state === "valid" &&
    holdDeployOn &&
    settingsForHold.mode !== "full"
  ) {
    state = "success";
    description = suggestionHoldSkippedDescription(holdSuggestionCount, "mode restricted");
  }
  const holdMaintainerCount =
    !input.parsedIncomplete && input.effectiveState === "success" && input.blockingQuestions === 0
      ? input.maintainerQuestions
      : 0;
  const maintainerHeld = holdMaintainerCount > 0 && input.maintainerQuestionsHoldEnabled;
  if (maintainerHeld) {
    state = "pending";
    description = maintainerHoldPendingDescription(holdMaintainerCount);
  }
  if (state === "success") description = carriedStatusReason({ state, description }, input.comment);
  return { state, description, suggestionHoldPending, maintainerHeld };
}

/** Carried-review status description override for the final-status and saved-outcome derivations. */
function carriedStatusReason(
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
  /** Final posted status state after hold/skip branches; defaults to `state` on legacy rows. */
  postedState?: "success" | "failure" | "pending";
  /** Final posted status description before forge truncation; defaults to `reason` on legacy rows. */
  postedDescription?: string;
  /** True when the final posted status is the one-round suggestion hold (`pending`). */
  suggestionHoldPending?: boolean;
  /** True when publishing this outcome posts only the incomplete-no-findings failure status (no verdict). */
  incompleteNoFindings?: boolean;
  /** `review_drafts` opt-in from the policy that produced this outcome; legacy rows omit it. */
  reviewDraftsEnabled?: boolean;
}

function isPublishedReviewOutcome(value: unknown): value is PublishedReviewOutcome {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  if (
    rec.postedState !== undefined &&
    rec.postedState !== "success" &&
    rec.postedState !== "failure" &&
    rec.postedState !== "pending"
  ) {
    return false;
  }
  if (rec.postedDescription !== undefined && typeof rec.postedDescription !== "string") return false;
  if (rec.suggestionHoldPending !== undefined && typeof rec.suggestionHoldPending !== "boolean") return false;
  if (rec.incompleteNoFindings !== undefined && typeof rec.incompleteNoFindings !== "boolean") return false;
  if (rec.reviewDraftsEnabled !== undefined && typeof rec.reviewDraftsEnabled !== "boolean") return false;
  return (
    rec.version === 1 &&
    (rec.state === "success" || rec.state === "failure") &&
    typeof rec.reason === "string" &&
    typeof rec.statusDescription === "string" &&
    typeof rec.comment === "string"
  );
}

/** Final posted status for a saved outcome: the hold-aware snapshot, or the effective verdict on legacy rows. */
export function postedStatusOfOutcome(outcome: PublishedReviewOutcome): {
  state: "success" | "failure" | "pending";
  description: string;
} {
  return { state: outcome.postedState ?? outcome.state, description: outcome.postedDescription ?? outcome.reason };
}

/** Whether the suggestion-hold decision can affect this outcome's final status. */
export function outcomeNeedsSuggestionHold(outcome: PublishedReviewOutcome | undefined): boolean {
  return (
    outcome !== undefined &&
    outcome.state === "success" &&
    outcome.incompleteNoFindings !== true &&
    (outcome.blockingQuestions ?? 0) === 0 &&
    (outcome.suggestionPosted ?? 0) > 0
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

/** Outcome computed before the first forge write for Pi recovery. */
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
  statusHold?: ReviewStatusHoldInput;
}): PublishedReviewOutcome | undefined {
  const prepared = prepareReviewComment(input.markdown, input.sameFamilyDisclosure);
  if (prepared.parsed.verdict.incomplete) return undefined;
  const assembled = assembleReviewComment({
    prepared,
    ...(input.singleFilePath !== undefined ? { singleFilePath: input.singleFilePath } : {}),
    suggestionCap: input.policy.suggestionCap,
    ...(input.excludedNote !== undefined ? { excludedNote: input.excludedNote } : {}),
  });
  // Mirror the publisher's incomplete branch exactly: a failure trailer with
  // no published blocking finding posts only the `Incomplete review: no
  // findings` failure status and no top-level verdict. Saving that outcome
  // lets recovery recognize the status instead of upgrading the same
  // verdict to a green success.
  if (
    prepared.parsed.verdict.state === "failure" &&
    !hasBlockingFindings(prepared.cleanComment, { singleFilePath: input.singleFilePath })
  ) {
    return {
      version: 1,
      state: "failure",
      reason: INCOMPLETE_NO_FINDINGS_REASON,
      statusDescription: truncatedStatusDescription(INCOMPLETE_NO_FINDINGS_REASON),
      comment: assembled.comment,
      ...(input.singleFilePath !== undefined ? { singleFilePath: input.singleFilePath } : {}),
      ...(input.runner !== undefined ? { runner: input.runner } : {}),
      ...(input.policy.blockingQuestionAuthors
        ? { blockingQuestionAuthors: [...input.policy.blockingQuestionAuthors] }
        : {}),
      blockingQuestions: 0,
      risksBlock: input.policy.risksBlock,
      maintainerQuestionsHoldEnabled: input.policy.maintainerQuestionsHoldEnabled,
      suggestionCap: input.policy.suggestionCap,
      suggestionPosted: assembled.capped.posted,
      suggestionDropped: assembled.capped.dropped,
      postedState: "failure",
      postedDescription: INCOMPLETE_NO_FINDINGS_REASON,
      incompleteNoFindings: true,
      ...(input.policy.reviewDraftsEnabled !== undefined
        ? { reviewDraftsEnabled: input.policy.reviewDraftsEnabled }
        : {}),
    };
  }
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
  const finalStatus = deriveFinalReviewStatus({
    effectiveState: derived.effectiveVerdict.state,
    effectiveDescription: derived.effectiveVerdict.description,
    comment: assembled.comment,
    parsedIncomplete: false,
    blockingQuestions: derived.blockingQuestions,
    publishedSuggestions: derived.publishedSuggestions,
    maintainerQuestions: derived.publishedMaintainers,
    maintainerQuestionsHoldEnabled: input.policy.maintainerQuestionsHoldEnabled,
    ...(input.statusHold !== undefined ? { hold: input.statusHold } : {}),
  });
  return {
    version: 1,
    state: derived.effectiveVerdict.state,
    reason,
    statusDescription: truncatedStatusDescription(finalStatus.description),
    postedState: finalStatus.state,
    postedDescription: finalStatus.description,
    ...(finalStatus.suggestionHoldPending ? { suggestionHoldPending: true } : {}),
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
    ...(input.policy.reviewDraftsEnabled !== undefined
      ? { reviewDraftsEnabled: input.policy.reviewDraftsEnabled }
      : {}),
  };
}
