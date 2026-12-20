/**
 * Pi one-shot review pre-save outcome snapshot for both forges
 * (jumi#1382, jumi#1384).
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
  type ReviewStatusHoldInput,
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

export interface DerivePiReviewOutcomeInput {
  markdown: string;
  policy: ReviewPublishPolicy;
  runner?: string | null | undefined;
  previousFindings?: readonly string[] | undefined;
  reviewRound?: number | undefined;
  prAuthor?: string | undefined;
  sameFamilyDisclosure?: boolean | undefined;
  escalationBypassCheck?: string | null | undefined;
  singleFilePath?: string | undefined;
  /**
   * Resolves the suggestion-hold snapshot, invoked only when the first
   * derivation can be held. Callers own where the PR comes from and how
   * read errors surface (fail-open re-read vs strict recovery).
   */
  resolveHold?: (() => Promise<ReviewStatusHoldInput>) | undefined;
}

/**
 * The one Pi outcome derivation shared by the one-shot pre-save snapshot
 * and strict recovery: assemble the derive input from the loaded policy,
 * derive, and — only when the outcome can be held — resolve the hold
 * through the caller-supplied resolver and re-derive with it. A new
 * derivation input lands here once instead of in both callers.
 */
export async function derivePiReviewOutcome(
  input: DerivePiReviewOutcomeInput
): Promise<PublishedReviewOutcome | undefined> {
  const deriveInput = {
    markdown: input.markdown,
    policy: effectivePolicyFromPublishPolicy(input.policy),
    ...(input.sameFamilyDisclosure !== undefined ? { sameFamilyDisclosure: input.sameFamilyDisclosure } : {}),
    ...(input.singleFilePath !== undefined ? { singleFilePath: input.singleFilePath } : {}),
    ...(input.runner !== undefined ? { runner: input.runner } : {}),
    ...(input.previousFindings ? { previousFindings: input.previousFindings } : {}),
    ...(input.reviewRound !== undefined ? { reviewRound: input.reviewRound } : {}),
    ...(input.prAuthor !== undefined ? { prAuthor: input.prAuthor } : {}),
    ...(input.escalationBypassCheck !== undefined ? { escalationBypassCheck: input.escalationBypassCheck } : {}),
  };
  let outcome = derivePublishedReviewOutcome(deriveInput);
  if (outcomeNeedsSuggestionHold(outcome) && input.resolveHold) {
    const statusHold = await input.resolveHold();
    outcome = derivePublishedReviewOutcome({ ...deriveInput, statusHold }) ?? outcome;
  }
  return outcome;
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
  const outcome = await derivePiReviewOutcome({
    markdown: input.markdown,
    policy,
    runner: input.runner,
    previousFindings: input.previousFindings,
    reviewRound: input.reviewRound,
    prAuthor: input.prAuthor,
    sameFamilyDisclosure: input.sameFamilyDisclosure,
    escalationBypassCheck: input.escalationBypassCheck,
    singleFilePath,
    resolveHold: async () => {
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
      return resolveReviewStatusHold({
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
    },
  });
  return { policy, outcome, singleFilePath };
}
