/**
 * Effective posting policy for a review publication (jumi#1382).
 *
 * Shared by `publishReviewResult`, the Pi one-shot review pre-save outcome
 * snapshot, and strict Pi recovery when no saved outcome exists. The
 * fail-open path reproduces the publisher's existing defaults (deployer
 * question list, repository/owner file union, suggestion cap, risk policy
 * and maintainer opt-out); the strict path throws on forge read errors so
 * recovery withholds writes instead of guessing a weaker gate.
 */

import { loadOwnerLoginLists } from "./owner_login_lists.ts";
import { fallbackPolicyDeployment, type RepoPolicyFileApi, resolveRepoPolicy } from "./repo_policy.ts";
import {
  effectiveBlockingQuestionAuthors,
  effectiveSuggestionCap,
  isMaintainerQuestionsHoldEnabled,
  isOwnerFileUnreadableError,
  isRiskBlockingEnabled,
  loadEffectiveBlockingQuestionAuthors,
  loadRepoSettings,
  type RepoSettingsLoad,
} from "./repo_settings.ts";
import type { EffectiveReviewPolicy } from "./review_effective.ts";
import { errorMessage } from "./util/error.ts";
import { MAX_SUGGESTION_FINDINGS } from "./verdict.ts";

export interface ReviewPublishPolicy {
  blockingQuestionAuthors: readonly string[] | undefined;
  suggestionCap: number;
  settingsForHold: RepoSettingsLoad | undefined;
  holdTrusted: readonly string[] | undefined;
  defaultBranch: string;
}

/**
 * The one `ReviewPublishPolicy` → effective posting policy mapping shared
 * by the publisher, the Pi pre-save snapshot and strict recovery, so a new
 * policy key lands in a single edit site instead of diverging copies.
 */
export function effectivePolicyFromPublishPolicy(
  policy: ReviewPublishPolicy
): EffectiveReviewPolicy & { suggestionCap: number } {
  return {
    blockingQuestionAuthors: policy.blockingQuestionAuthors,
    risksBlock: isRiskBlockingEnabled(policy.settingsForHold ?? { state: "missing" }),
    maintainerQuestionsHoldEnabled: isMaintainerQuestionsHoldEnabled(policy.settingsForHold),
    suggestionCap: policy.suggestionCap,
  };
}

export interface ReviewPublishPolicyInput {
  api: RepoPolicyFileApi;
  owner: string;
  repo: string;
  blockingQuestionAuthors?: readonly string[] | undefined;
  trustedSenderLogins?: readonly string[] | undefined;
  log?: ((message: string) => void) | undefined;
}

/**
 * Fail-open policy load matching the publisher's long-standing block:
 * missing/invalid/unreadable repository settings contribute nothing, while
 * an owner-file lookup error denies trust and leaves the owner/repo lists
 * out. Never throws.
 */
export async function loadReviewPublishPolicy(input: ReviewPublishPolicyInput): Promise<ReviewPublishPolicy> {
  const log = input.log ?? (() => undefined);
  let blockingQuestionAuthors = input.blockingQuestionAuthors;
  let suggestionCap = MAX_SUGGESTION_FINDINGS;
  let settingsForHold: RepoSettingsLoad | undefined;
  let holdTrusted: readonly string[] | undefined;
  let defaultBranch = "";
  try {
    const repoInfo = await input.api.getRepo(input.owner, input.repo);
    defaultBranch = repoInfo.default_branch?.trim() ? repoInfo.default_branch : "";
    if (defaultBranch) {
      const ownerLists = await loadOwnerLoginLists(input.api, input.owner, log);
      blockingQuestionAuthors = await loadEffectiveBlockingQuestionAuthors(
        input.api,
        input.owner,
        input.repo,
        defaultBranch,
        input.blockingQuestionAuthors,
        { ownerLogins: ownerLists.blockingQuestionAuthors, log }
      );
      try {
        const holdPolicy = await resolveRepoPolicy(
          { api: input.api, owner: input.owner, repo: input.repo, ref: defaultBranch },
          fallbackPolicyDeployment({ trustedSenderLogins: input.trustedSenderLogins }),
          { onUnreadable: "throw" }
        );
        settingsForHold = holdPolicy.load;
        holdTrusted = holdPolicy.trustedSenderLogins;
        if (settingsForHold.state === "valid") {
          suggestionCap = effectiveSuggestionCap(settingsForHold, MAX_SUGGESTION_FINDINGS);
        }
      } catch (holdErr) {
        if (isOwnerFileUnreadableError(holdErr)) {
          holdTrusted = [];
          settingsForHold = {
            state: "invalid",
            error: `owner file ".jumi.yml" unreadable: ${errorMessage(holdErr)}`,
          };
        }
      }
    }
  } catch (outerErr) {
    if (isOwnerFileUnreadableError(outerErr)) {
      holdTrusted = [];
      settingsForHold = {
        state: "invalid",
        error: `owner file ".jumi.yml" unreadable: ${errorMessage(outerErr)}`,
      };
      defaultBranch = "";
    }
  }
  return { blockingQuestionAuthors, suggestionCap, settingsForHold, holdTrusted, defaultBranch };
}

/**
 * Strict policy load for recovery without a saved outcome. Any forge read
 * error propagates so callers withhold writes and use bounded reclaim;
 * missing or invalid settings files keep their documented fail-open
 * semantics.
 */
export async function loadReviewPublishPolicyStrict(input: ReviewPublishPolicyInput): Promise<ReviewPublishPolicy> {
  const log = input.log ?? (() => undefined);
  const repoInfo = await input.api.getRepo(input.owner, input.repo);
  const defaultBranch = repoInfo.default_branch?.trim() ? repoInfo.default_branch : "";
  if (!defaultBranch) {
    return {
      blockingQuestionAuthors: input.blockingQuestionAuthors,
      suggestionCap: MAX_SUGGESTION_FINDINGS,
      settingsForHold: undefined,
      holdTrusted: input.trustedSenderLogins,
      defaultBranch,
    };
  }
  const ownerLists = await loadOwnerLoginLists(input.api, input.owner, log);
  const settings = await loadRepoSettings(input.api, input.owner, input.repo, defaultBranch);
  const blockingQuestionAuthors = effectiveBlockingQuestionAuthors(input.blockingQuestionAuthors, settings, {
    ownerLogins: ownerLists.blockingQuestionAuthors,
  });
  const suggestionCap =
    settings.state === "valid" ? effectiveSuggestionCap(settings, MAX_SUGGESTION_FINDINGS) : MAX_SUGGESTION_FINDINGS;
  return {
    blockingQuestionAuthors,
    suggestionCap,
    settingsForHold: settings,
    holdTrusted: input.trustedSenderLogins,
    defaultBranch,
  };
}
