/**
 * Pi Gitea one-shot review pre-save outcome snapshot (jumi#1382).
 *
 * The effective verdict/status depends on mutable default-branch policy
 * (question-author lists, risk policy, suggestion cap, maintainer opt-out)
 * and on review history. Compute it once under the policy loaded for this
 * publication and persist it with the saved markdown before the first forge
 * write, so recovery replays the outcome that produced the review even when
 * router defaults or repository policy change later.
 */

import type { RepoPolicyFileApi } from "./repo_policy.ts";
import { isMaintainerQuestionsHoldEnabled, isRiskBlockingEnabled } from "./repo_settings.ts";
import {
  derivePublishedReviewOutcome,
  type PublishedReviewOutcome,
  singleFilePathFromFiles,
} from "./review_effective.ts";
import { loadReviewPublishPolicy, type ReviewPublishPolicy } from "./review_publish_policy.ts";

export interface PiReviewPublicationInput {
  api: RepoPolicyFileApi;
  owner: string;
  repo: string;
  prAuthor?: string | undefined;
  markdown: string;
  runner?: string | null | undefined;
  files: readonly { filename?: string }[];
  sameFamilyDisclosure?: boolean | undefined;
  previousFindings?: readonly string[] | undefined;
  reviewRound?: number | undefined;
  escalationBypassCheck?: string | null | undefined;
  blockingQuestionAuthors?: readonly string[] | undefined;
  trustedSenderLogins?: readonly string[] | undefined;
  log?: ((message: string) => void) | undefined;
}

export interface PiReviewPublication {
  policy: ReviewPublishPolicy;
  outcome: PublishedReviewOutcome | undefined;
  singleFilePath: string | undefined;
}

export async function buildPiReviewPublication(input: PiReviewPublicationInput): Promise<PiReviewPublication> {
  const policy = await loadReviewPublishPolicy({
    api: input.api,
    owner: input.owner,
    repo: input.repo,
    blockingQuestionAuthors: input.blockingQuestionAuthors,
    trustedSenderLogins: input.trustedSenderLogins,
    log: input.log,
  });
  const singleFilePath = singleFilePathFromFiles(input.markdown, input.files);
  const outcome = derivePublishedReviewOutcome({
    markdown: input.markdown,
    policy: {
      blockingQuestionAuthors: policy.blockingQuestionAuthors,
      risksBlock: isRiskBlockingEnabled(policy.settingsForHold ?? { state: "missing" }),
      maintainerQuestionsHoldEnabled: isMaintainerQuestionsHoldEnabled(policy.settingsForHold),
      suggestionCap: policy.suggestionCap,
    },
    ...(input.sameFamilyDisclosure !== undefined ? { sameFamilyDisclosure: input.sameFamilyDisclosure } : {}),
    ...(singleFilePath !== undefined ? { singleFilePath } : {}),
    ...(input.runner !== undefined ? { runner: input.runner } : {}),
    ...(input.previousFindings ? { previousFindings: input.previousFindings } : {}),
    ...(input.reviewRound !== undefined ? { reviewRound: input.reviewRound } : {}),
    ...(input.prAuthor !== undefined ? { prAuthor: input.prAuthor } : {}),
    ...(input.escalationBypassCheck !== undefined ? { escalationBypassCheck: input.escalationBypassCheck } : {}),
  });
  return { policy, outcome, singleFilePath };
}
