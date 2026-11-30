import type { OwnerLoginLists } from "./owner_login_lists.ts";
import { effectiveTrustedSenderLoginsWithOwner } from "./owner_trust.ts";
import type { RepoPolicy } from "./repo_policy.ts";
import {
  DEFAULT_AUTOMERGE_LABEL,
  DEFAULT_NO_AUTOMERGE_LABEL,
  effectiveBlockingQuestionAuthors,
  effectiveCiGateWait,
  effectiveConflictRounds,
  effectiveFollowupIgnoreLogins,
  effectiveFollowupRounds,
  effectiveIgnoreConflictsLabel,
  effectivePickupLabel,
  isReviewDraftsEnabled,
  isRiskBlockingEnabled,
  isRiskFollowupEnabled,
  isSuggestionFollowupEnabled,
  type RepoSettingsLoad,
  repoMode,
} from "./repo_settings.ts";

/** Deployment values a repository file can narrow or extend. */
export interface RepoPolicyDeployment {
  trustedSenderLogins?: readonly string[] | undefined | null;
  followupIgnoreLogins?: readonly string[] | undefined | null;
  ignoreConflictsLabel?: string | undefined | null;
  blockingQuestionAuthors?: readonly string[] | undefined | null;
  maxFollowupRounds: number;
  maxConflictRounds: number;
}

/**
 * Deployment baseline for call sites that only read repository-authored
 * fields (labels, globs, author lists): every deployer list unset and both
 * caps zero. Callers that need a real deployer value spread it on top, so a
 * new `loadRepoSettings` reader becomes one `resolveRepoPolicy` call plus the
 * fields it actually consumes.
 */
export function fallbackPolicyDeployment(overrides?: Partial<RepoPolicyDeployment>): RepoPolicyDeployment {
  return {
    trustedSenderLogins: undefined,
    followupIgnoreLogins: undefined,
    ignoreConflictsLabel: undefined,
    blockingQuestionAuthors: undefined,
    maxFollowupRounds: 0,
    maxConflictRounds: 0,
    ...overrides,
  };
}

/** Owner baselines combined for one derivation: additive lists plus the trusted-sender default. */
export type RepoPolicyOwner = OwnerLoginLists & {
  trustedSenders?: readonly string[] | undefined | null;
};

/** Pure derivation from an already-loaded settings file. Reuses the existing `effective*` helpers. */
export function deriveRepoPolicy(
  load: RepoSettingsLoad,
  deployment: RepoPolicyDeployment,
  owner?: RepoPolicyOwner | readonly string[] | undefined | null
): Omit<RepoPolicy, "load" | "status" | "error"> {
  const valid = load.state === "valid";
  const norm: RepoPolicyOwner | undefined =
    owner == null
      ? undefined
      : Array.isArray(owner)
        ? { trustedSenders: owner as readonly string[] }
        : (owner as RepoPolicyOwner);
  return {
    trustedSenderLogins: effectiveTrustedSenderLoginsWithOwner(
      deployment.trustedSenderLogins,
      load,
      norm?.trustedSenders
    ),
    followupIgnoreLogins: effectiveFollowupIgnoreLogins(
      deployment.followupIgnoreLogins,
      load,
      norm?.followupIgnoreLogins
    ),
    ignoreConflictsLabel: effectiveIgnoreConflictsLabel(deployment.ignoreConflictsLabel, load),
    blockingQuestionAuthors: effectiveBlockingQuestionAuthors(
      deployment.blockingQuestionAuthors,
      load,
      norm?.blockingQuestionAuthors
    ),
    maxFollowupRounds: effectiveFollowupRounds(deployment.maxFollowupRounds, load),
    maxConflictRounds: effectiveConflictRounds(deployment.maxConflictRounds, load),
    followupOnSuggestions: isSuggestionFollowupEnabled(load),
    followupOnRisks: isRiskFollowupEnabled(load),
    blockingRisks: isRiskBlockingEnabled(load),
    pickupLabel: effectivePickupLabel(load),
    ciGateWait: effectiveCiGateWait(load),
    mode: repoMode(load),
    automergeLabel: valid ? load.automergeLabel : DEFAULT_AUTOMERGE_LABEL,
    noAutomergeLabel: valid ? load.noAutomergeLabel : DEFAULT_NO_AUTOMERGE_LABEL,
    reviewExclude: valid ? [...load.reviewExclude] : [],
    reviewDrafts: isReviewDraftsEnabled(load),
    takeoverAuthors: valid ? [...(load.takeoverAuthors ?? [])] : [],
    ignoreConflictsAuthors: valid ? [...(load.ignoreConflictsAuthors ?? [])] : [],
    conflictRegenerate: valid ? [...(load.conflictRegenerate ?? [])] : [],
  };
}
