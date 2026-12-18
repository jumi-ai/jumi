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

import type { AutomergeLabelList } from "./automerge_decision.ts";
import type { Forge } from "./ports.ts";
import type { RepoPolicyFileApi } from "./repo_policy.ts";
import {
  derivePublishedReviewOutcome,
  outcomeNeedsSuggestionHold,
  type PublishedReviewOutcome,
  singleFilePathFromFiles,
} from "./review_effective.ts";
import {
  effectivePolicyFromPublishPolicy,
  loadReviewPublishPolicy,
  type ReviewPublishPolicy,
  resolveReviewStatusHold,
} from "./review_publish_policy.ts";
import type { SkipLatchStore } from "./skip_latches.ts";

interface PiPublicationPullRequest {
  labels?: AutomergeLabelList | null;
  title?: string;
  body?: string | null;
  head?: { ref?: string };
}

export interface PiReviewPublicationInput {
  api: RepoPolicyFileApi &
    Partial<Pick<Forge, "listIssueTimeline" | "getCollaboratorPermission">> & {
      getPR?: (owner: string, repo: string, prNumber: number) => Promise<PiPublicationPullRequest>;
    };
  owner: string;
  repo: string;
  prNumber?: number | undefined;
  botUsername?: string | undefined;
  pullRequest?: PiPublicationPullRequest | undefined;
  automergeEnabled?: boolean | undefined;
  skipLatches?: SkipLatchStore | undefined;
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
  const deriveInput = {
    markdown: input.markdown,
    policy: effectivePolicyFromPublishPolicy(policy),
    ...(input.sameFamilyDisclosure !== undefined ? { sameFamilyDisclosure: input.sameFamilyDisclosure } : {}),
    ...(singleFilePath !== undefined ? { singleFilePath } : {}),
    ...(input.runner !== undefined ? { runner: input.runner } : {}),
    ...(input.previousFindings ? { previousFindings: input.previousFindings } : {}),
    ...(input.reviewRound !== undefined ? { reviewRound: input.reviewRound } : {}),
    ...(input.prAuthor !== undefined ? { prAuthor: input.prAuthor } : {}),
    ...(input.escalationBypassCheck !== undefined ? { escalationBypassCheck: input.escalationBypassCheck } : {}),
  };
  let outcome = derivePublishedReviewOutcome(deriveInput);
  if (outcomeNeedsSuggestionHold(outcome)) {
    // Re-read the PR so labels added during inference are in the snapshot;
    // fall back to the caller's copy when the read is unavailable.
    let prForHold = input.pullRequest;
    if (typeof input.api.getPR === "function" && input.prNumber !== undefined) {
      try {
        prForHold = await input.api.getPR(input.owner, input.repo, input.prNumber);
      } catch {
        /* keep the caller's PR copy */
      }
    }
    const statusHold = await resolveReviewStatusHold({
      api: input.api,
      owner: input.owner,
      repo: input.repo,
      prNumber: input.prNumber,
      botUsername: input.botUsername,
      pr: prForHold,
      policy,
      automergeEnabled: input.automergeEnabled,
      skipLatches: input.skipLatches,
      log: input.log,
    });
    outcome = derivePublishedReviewOutcome({ ...deriveInput, statusHold }) ?? outcome;
  }
  return { policy, outcome, singleFilePath };
}
