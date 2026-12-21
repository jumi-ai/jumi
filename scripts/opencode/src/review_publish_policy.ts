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

import type { AutomergeLabelList } from "./automerge_decision.ts";
import { resolveSuggestionHoldOptIn } from "./automerge_label_admission.ts";
import { loadOwnerLoginLists } from "./owner_login_lists.ts";
import { normalizeBlankTrustedSenders } from "./permissions.ts";
import type { Forge } from "./ports.ts";
import { fallbackPolicyDeployment, type RepoPolicyFileApi, resolveRepoPolicy } from "./repo_policy.ts";
import {
  effectiveBlockingQuestionAuthors,
  effectiveSuggestionCap,
  hasRepoUnreadableMarker,
  isMaintainerQuestionsHoldEnabled,
  isOwnerFileUnreadableError,
  isReviewDraftsEnabled,
  isRiskBlockingEnabled,
  type RepoSettingsLoad,
} from "./repo_settings.ts";
import {
  type EffectiveReviewPolicy,
  type ReviewStatusHoldInput,
  suggestionHoldEnabledFor,
  suggestionHoldLabelAdmissionMaterial,
} from "./review_effective.ts";
import type { SkipLatchStore } from "./skip_latches.ts";
import { readSuggestionHold, suggestionHoldIssueNumber, suggestionHoldLatchKey } from "./suggestion_hold.ts";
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
    reviewDraftsEnabled: isReviewDraftsEnabled(policy.settingsForHold ?? { state: "missing" }),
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
 * Load the effective posting policy once: `getRepo` -> owner lists -> a
 * single `resolveRepoPolicy` read whose load derives both the hold
 * settings/trust and the blocking-question union (deployment + owner +
 * repository), so a new policy key lands in this one path. Fail-open
 * (the default) matches the publisher's long-standing block and never
 * throws: missing/invalid/unreadable repository settings contribute
 * nothing beyond the deployment+owner union, while an owner-file lookup
 * error denies trust (`holdTrusted: []`) and leaves the owner/repo lists
 * out. Strict (`{ strict: true }`, recovery without a saved outcome)
 * propagates any forge read error so callers withhold writes instead of
 * guessing a weaker gate; missing or invalid settings files keep their
 * documented fail-open semantics.
 */
export async function loadReviewPublishPolicy(
  input: ReviewPublishPolicyInput,
  opts?: { strict?: boolean }
): Promise<ReviewPublishPolicy> {
  const strict = opts?.strict === true;
  const log = input.log ?? (() => undefined);
  // Deployment-only fallback: no settings read landed. Fail-open keeps the
  // publisher's historical `holdTrusted: undefined` (label admission falls
  // back to the collaborator check); strict normalizes a raw deployment
  // `[]` (unset env) to unconfigured instead of an explicit deny-all.
  const deploymentOnly = (defaultBranch: string): ReviewPublishPolicy => ({
    blockingQuestionAuthors: input.blockingQuestionAuthors,
    suggestionCap: MAX_SUGGESTION_FINDINGS,
    settingsForHold: undefined,
    holdTrusted: strict ? normalizeBlankTrustedSenders(input.trustedSenderLogins) : undefined,
    defaultBranch,
  });
  const ownerDenied = (
    err: unknown,
    blockingQuestionAuthors: readonly string[] | undefined,
    defaultBranch: string
  ): ReviewPublishPolicy => ({
    blockingQuestionAuthors,
    suggestionCap: MAX_SUGGESTION_FINDINGS,
    settingsForHold: {
      state: "invalid",
      error: `owner file ".jumi.yml" unreadable: ${errorMessage(err)}`,
    },
    holdTrusted: [],
    defaultBranch,
  });
  let defaultBranch = "";
  let ownerLogins: readonly string[] | undefined;
  try {
    const repoInfo = await input.api.getRepo(input.owner, input.repo);
    defaultBranch = repoInfo.default_branch?.trim() ? repoInfo.default_branch : "";
    if (!defaultBranch && strict) {
      // A blank default branch names no ref to read the repository file
      // from, so deployment-only defaults cannot stand in for complete
      // policy under strict recovery (jumi#1443): withhold until a later
      // reclaim can read the branch afresh. Fail-open keeps its fallback.
      throw new Error(
        `blocking settings unreadable for ${input.owner}/${input.repo}: default branch cannot be resolved`
      );
    }
    if (!defaultBranch) return deploymentOnly(defaultBranch);
    ownerLogins = (await loadOwnerLoginLists(input.api, input.owner, log)).blockingQuestionAuthors;
  } catch (err) {
    if (strict) throw err;
    if (isOwnerFileUnreadableError(err)) return ownerDenied(err, input.blockingQuestionAuthors, "");
    return deploymentOnly(defaultBranch);
  }
  // One settings read (`onUnreadable: "throw"`) serves hold settings/trust
  // and the blocking-question union, exactly as the publisher derives them
  // (`resolveRepoPolicy` -> owner/repo trusted senders capped by the
  // deployment list; `[]` from an unset deployment list becomes
  // `undefined`, never a deny-all raw list).
  let settings: RepoSettingsLoad;
  let holdTrusted: readonly string[] | undefined;
  try {
    const holdPolicy = await resolveRepoPolicy(
      { api: input.api, owner: input.owner, repo: input.repo, ref: defaultBranch },
      fallbackPolicyDeployment({ trustedSenderLogins: input.trustedSenderLogins }),
      { onUnreadable: "throw" }
    );
    if (strict && holdPolicy.status === "unreadable") {
      throw new Error(
        `blocking settings unreadable for ${input.owner}/${input.repo}@${defaultBranch}: ${holdPolicy.error ?? "settings read failed"}`
      );
    }
    settings = holdPolicy.load;
    holdTrusted = holdPolicy.trustedSenderLogins;
    if (strict && hasRepoUnreadableMarker(settings)) {
      // The repository file read failed and only the guarded owner-only
      // fallback landed (owner values plus safeguards, no repo lists or
      // risk policy). That cannot derive a conclusive outcome under
      // strict recovery (jumi#1443); a readable invalid file keeps its
      // documented fail-open treatment below instead.
      throw new Error(
        `blocking settings unreadable for ${input.owner}/${input.repo}@${defaultBranch}: repository settings file unreadable (owner-only fallback)`
      );
    }
  } catch (err) {
    if (strict) throw err;
    log(`blocking settings unreadable for ${input.owner}/${input.repo}@${defaultBranch}: ${errorMessage(err)}`);
    // The settings read itself failed: fall back to the deployment+owner
    // union (never a weaker trust answer than the owner list allows).
    const fallbackAuthors = effectiveBlockingQuestionAuthors(
      input.blockingQuestionAuthors,
      { state: "missing" },
      {
        ownerLogins,
      }
    );
    if (isOwnerFileUnreadableError(err)) return ownerDenied(err, fallbackAuthors, defaultBranch);
    return {
      blockingQuestionAuthors: fallbackAuthors,
      suggestionCap: MAX_SUGGESTION_FINDINGS,
      settingsForHold: undefined,
      holdTrusted: undefined,
      defaultBranch,
    };
  }
  if (settings.state === "invalid") {
    log(`blocking settings invalid for ${input.owner}/${input.repo}@${defaultBranch}: ${settings.error}`);
  }
  return {
    blockingQuestionAuthors: effectiveBlockingQuestionAuthors(input.blockingQuestionAuthors, settings, {
      ownerLogins,
    }),
    suggestionCap:
      settings.state === "valid" ? effectiveSuggestionCap(settings, MAX_SUGGESTION_FINDINGS) : MAX_SUGGESTION_FINDINGS,
    settingsForHold: settings,
    holdTrusted,
    defaultBranch,
  };
}

export interface ReviewStatusHoldResolveInput {
  api: Partial<Pick<Forge, "listIssueTimeline" | "getCollaboratorPermission">>;
  owner: string;
  repo: string;
  prNumber?: number;
  botUsername?: string;
  pr?: {
    labels?: AutomergeLabelList | null;
    title?: string;
    body?: string | null;
    head?: { ref?: string };
  };
  policy: ReviewPublishPolicy;
  automergeEnabled?: boolean;
  skipLatches?: SkipLatchStore;
  /**
   * Strict recovery: an unreadable hold latch or an unreadable
   * label-admission lookup throws instead of predicting no hold.
   */
  strictLatch?: boolean;
  log?: ((message: string) => void) | undefined;
}

/**
 * Snapshot the suggestion-hold decision inputs the publisher reads at
 * publication time (settings, label opt-in, one-hold latch) so a saved Pi
 * review outcome carries the exact final status it will post. Shared by
 * the one-shot pre-save derivation and strict recovery fallback.
 */
export async function resolveReviewStatusHold(input: ReviewStatusHoldResolveInput): Promise<ReviewStatusHoldInput> {
  const log = input.log ?? (() => undefined);
  const settingsForHold = input.policy.settingsForHold;
  const automergeEnabled = input.automergeEnabled ?? true;
  if (!settingsForHold || !automergeEnabled) {
    return {
      settingsForHold,
      holdOptedIn: false,
      holdForcedByLabel: false,
      automergeEnabled,
      suggestionHoldLatch: input.skipLatches ? "consumed" : "absent",
    };
  }
  let holdOptedIn = false;
  let holdForcedByLabel = false;
  if (input.prNumber !== undefined && input.botUsername) {
    const optIn = await resolveSuggestionHoldOptIn({
      api: input.api,
      owner: input.owner,
      repo: input.repo,
      prNumber: input.prNumber,
      issueNumber: suggestionHoldIssueNumber(input.pr ?? {}, input.prNumber),
      botUsername: input.botUsername,
      settings: settingsForHold,
      labels: input.pr?.labels ?? [],
      trustedSenderLogins: input.policy.holdTrusted,
      log,
    });
    // A thrown timeline/collaborator read behind the `automerge` label
    // must not stand in for a conclusive "label not admitted" under
    // strict recovery (jumi#1443) when admission could change the derived
    // status (`suggestionHoldLabelAdmissionMaterial`): readable settings
    // ruling every hold/skip branch out keep the fail-closed no-hold
    // answer instead of withholding on conclusive policy, as with the
    // latch guard below. Non-strict resolution always keeps that answer.
    if (
      optIn.unreadable === true &&
      input.strictLatch === true &&
      suggestionHoldLabelAdmissionMaterial({ settingsForHold, automergeEnabled })
    ) {
      throw new Error(`suggestion hold label admission unreadable for ${input.owner}/${input.repo}#${input.prNumber}`);
    }
    holdOptedIn = optIn.optedIn;
    holdForcedByLabel = optIn.forcedByLabel;
  }
  let suggestionHoldLatch: ReviewStatusHoldInput["suggestionHoldLatch"] = input.skipLatches ? "consumed" : "absent";
  // Read the one-hold latch only when the hold can actually apply (the
  // publisher's predicate, with a placeholder positive count): when opt-in,
  // settings or follow-up already rule the hold out, the latch cannot
  // change the final status, so even strict recovery must not withhold
  // writes on an unreadable latch store.
  const holdEnabled = suggestionHoldEnabledFor({
    holdSuggestionCount: 1,
    settingsForHold,
    holdOptedIn,
    holdForcedByLabel,
    automergeEnabled,
  });
  if (holdEnabled && input.skipLatches && input.prNumber !== undefined) {
    const latchKey = suggestionHoldLatchKey(input.owner, input.repo, input.pr ?? {}, input.prNumber);
    try {
      const hold = await readSuggestionHold(input.skipLatches, latchKey);
      suggestionHoldLatch = hold.consumed ? "consumed" : "unconsumed";
    } catch (err) {
      if (input.strictLatch) throw err;
      log(`suggestion hold latch unreadable for ${input.owner}/${input.repo}: ${errorMessage(err)}`);
      suggestionHoldLatch = "unavailable";
    }
  }
  return { settingsForHold, holdOptedIn, holdForcedByLabel, automergeEnabled, suggestionHoldLatch };
}
