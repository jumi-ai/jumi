/**
 * Parent-effective status expectation for Pi Gitea recovery (jumi#1281,
 * jumi#1382).
 *
 * Recomputes the publisher's effective verdict from the saved markdown with
 * the same shared parent derivation `publishReviewResult` uses: published
 * finding counts, never the model free-text reason; deployment plus owner and
 * repository question-author lists; non-maintainer question classification;
 * effective risk policy; suggestion cap; maintainer opt-out; third-review
 * advisory downgrade; escalation-bypass enforcement; and review round. Then
 * applies the same forge-limited transform (`omitOpenCodeStderr` + 255-byte
 * truncate). A bare model trailer still yields a concrete effective reason
 * (`No blocking issues` or the published counts), so recovery never matches
 * any same-head terminal status on state alone.
 */

import type { RepoPolicyFileApi } from "./repo_policy.ts";
import { isMaintainerQuestionsHoldEnabled, isRiskBlockingEnabled } from "./repo_settings.ts";
import {
  assembleReviewComment,
  carriedStatusReason,
  deriveEffectivePublication,
  derivePublishedReviewOutcome,
  needsSingleFilePath,
  type PublishedReviewOutcome,
  prepareReviewComment,
  singleFilePathFromFiles,
  truncatedStatusDescription,
} from "./review_effective.ts";
import { loadReviewPublishPolicyStrict, type ReviewPublishPolicy } from "./review_publish_policy.ts";
import { errorMessage } from "./util/error.ts";
import { MAX_SUGGESTION_FINDINGS } from "./verdict.ts";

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
} {
  if (input.savedOutcome) {
    return { state: input.savedOutcome.state, reason: input.savedOutcome.reason };
  }
  const prepared = prepareReviewComment(input.markdown);
  if (prepared.parsed.verdict.incomplete) return { state: undefined, reason: undefined };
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
  return {
    state: derived.effectiveVerdict.state,
    reason: carriedStatusReason(derived.effectiveVerdict, assembled.comment),
  };
}

/** Forge-limited comparison form of the effective reason. */
export function piRecoveryTruncatedDescription(reason: string | undefined): string | undefined {
  if (reason == null) return undefined;
  return truncatedStatusDescription(reason);
}

export interface PiRecoveryOutcomeInput {
  api: RepoPolicyFileApi & {
    getPR(owner: string, repo: string, prNumber: number): Promise<{ user?: { login?: string } }>;
    getPRFiles(owner: string, repo: string, prNumber: number): Promise<readonly { filename?: string }[]>;
  };
  owner: string;
  repo: string;
  prNumber: number;
  rowId: number | string;
  markdown: string;
  runner?: string | null;
  previousFindings?: readonly string[];
  reviewRound?: number;
  blockingQuestionAuthors?: readonly string[];
  trustedSenderLogins?: readonly string[];
  log?: ((message: string) => void) | undefined;
}

/**
 * Resolve the exact effective outcome for a Pi Gitea row from the current
 * policy and history. Strict: an unreadable forge policy, PR author or
 * single-file listing throws so recovery withholds writes instead of
 * guessing a weaker gate; missing/invalid policy files keep their documented
 * fail-open defaults.
 */
export async function resolvePiRecoveryOutcome(
  opts: PiRecoveryOutcomeInput
): Promise<PublishedReviewOutcome | undefined> {
  let prAuthor: string | undefined;
  try {
    const pr = await opts.api.getPR(opts.owner, opts.repo, opts.prNumber);
    prAuthor = pr.user?.login;
  } catch (err) {
    throw new Error(`pi recovery head unreadable for row ${opts.rowId}: ${errorMessage(err)}`);
  }
  let policy: ReviewPublishPolicy;
  try {
    policy = await loadReviewPublishPolicyStrict({
      api: opts.api,
      owner: opts.owner,
      repo: opts.repo,
      blockingQuestionAuthors: opts.blockingQuestionAuthors,
      trustedSenderLogins: opts.trustedSenderLogins,
      log: opts.log,
    });
  } catch (err) {
    throw new Error(`pi recovery withholds writes for row ${opts.rowId}: policy unreadable: ${errorMessage(err)}`);
  }
  const prepared = prepareReviewComment(opts.markdown);
  let singleFilePath: string | undefined;
  if (needsSingleFilePath(prepared.cleanComment)) {
    try {
      const files = await opts.api.getPRFiles(opts.owner, opts.repo, opts.prNumber);
      singleFilePath = singleFilePathFromFiles(opts.markdown, files);
    } catch (err) {
      throw new Error(
        `pi recovery withholds writes for row ${opts.rowId}: single-file path unreadable: ${errorMessage(err)}`
      );
    }
  }
  return derivePublishedReviewOutcome({
    markdown: opts.markdown,
    policy: {
      blockingQuestionAuthors: policy.blockingQuestionAuthors,
      risksBlock: isRiskBlockingEnabled(policy.settingsForHold ?? { state: "missing" }),
      maintainerQuestionsHoldEnabled: isMaintainerQuestionsHoldEnabled(policy.settingsForHold),
      suggestionCap: policy.suggestionCap,
    },
    ...(singleFilePath !== undefined ? { singleFilePath } : {}),
    ...(opts.runner !== undefined ? { runner: opts.runner } : {}),
    ...(opts.previousFindings ? { previousFindings: opts.previousFindings } : {}),
    ...(opts.reviewRound !== undefined ? { reviewRound: opts.reviewRound } : {}),
    ...(prAuthor !== undefined ? { prAuthor } : {}),
  });
}
