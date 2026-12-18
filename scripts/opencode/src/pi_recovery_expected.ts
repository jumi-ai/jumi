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

import type { AutomergeLabelList } from "./automerge_decision.ts";
import type { Forge } from "./ports.ts";
import type { RepoPolicyFileApi } from "./repo_policy.ts";
import {
  derivePublishedReviewOutcome,
  needsSingleFilePath,
  outcomeNeedsSuggestionHold,
  type PublishedReviewOutcome,
  prepareReviewComment,
  type ReviewStatusHoldInput,
  singleFilePathFromFiles,
} from "./review_effective.ts";
import {
  effectivePolicyFromPublishPolicy,
  loadReviewPublishPolicyStrict,
  type ReviewPublishPolicy,
  resolveReviewStatusHold,
} from "./review_publish_policy.ts";
import type { SkipLatchStore } from "./skip_latches.ts";
import { errorMessage } from "./util/error.ts";

export interface PiRecoveryOutcomeInput {
  api: RepoPolicyFileApi & {
    getPR(
      owner: string,
      repo: string,
      prNumber: number
    ): Promise<{
      user?: { login?: string };
      labels?: AutomergeLabelList | null;
      title?: string;
      body?: string | null;
      head?: { ref?: string };
    }>;
    getPRFiles(owner: string, repo: string, prNumber: number): Promise<readonly { filename?: string }[]>;
  } & Partial<Pick<Forge, "listIssueTimeline" | "getCollaboratorPermission">>;
  owner: string;
  repo: string;
  prNumber: number;
  rowId: number | string;
  markdown: string;
  runner?: string | null;
  botUsername?: string;
  automergeEnabled?: boolean;
  skipLatches?: SkipLatchStore;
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
  let pr: Awaited<ReturnType<typeof opts.api.getPR>> | undefined;
  try {
    pr = await opts.api.getPR(opts.owner, opts.repo, opts.prNumber);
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
  const deriveInput = {
    markdown: opts.markdown,
    policy: effectivePolicyFromPublishPolicy(policy),
    ...(singleFilePath !== undefined ? { singleFilePath } : {}),
    ...(opts.runner !== undefined ? { runner: opts.runner } : {}),
    ...(opts.previousFindings ? { previousFindings: opts.previousFindings } : {}),
    ...(opts.reviewRound !== undefined ? { reviewRound: opts.reviewRound } : {}),
    ...(prAuthor !== undefined ? { prAuthor } : {}),
  };
  let outcome = derivePublishedReviewOutcome(deriveInput);
  if (outcomeNeedsSuggestionHold(outcome)) {
    let statusHold: ReviewStatusHoldInput;
    try {
      statusHold = await resolveReviewStatusHold({
        api: opts.api,
        owner: opts.owner,
        repo: opts.repo,
        prNumber: opts.prNumber,
        botUsername: opts.botUsername,
        pr,
        policy,
        automergeEnabled: opts.automergeEnabled,
        skipLatches: opts.skipLatches,
        strictLatch: true,
        log: opts.log,
      });
    } catch (err) {
      throw new Error(
        `pi recovery withholds writes for row ${opts.rowId}: suggestion hold unreadable: ${errorMessage(err)}`
      );
    }
    outcome = derivePublishedReviewOutcome({ ...deriveInput, statusHold }) ?? outcome;
  }
  return outcome;
}
