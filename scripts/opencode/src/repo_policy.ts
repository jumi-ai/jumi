import { effectiveTrustedSenderLoginsWithOwner, loadOwnerTrustedSenders } from "./owner_settings.ts";
import type { Forge } from "./ports.ts";
import {
  type CiGateWait,
  type ConflictRegenerateEntry,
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
  loadRepoSettings,
  type RepoMode,
  type RepoSettingsLoad,
  repoMode,
} from "./repo_settings.ts";
import { errorMessage } from "./util/error.ts";

/** Forge reads accepted by the resolver: the repository file plus the owner file's default branch. */
type RepoPolicyFileApi = Pick<Forge, "getRepoFile"> & {
  getRepo?: (owner: string, repo: string) => Promise<{ default_branch?: string }>;
};

/** Who and where to read the default-branch `.jumi.yml` for. */
export interface RepoPolicyContext {
  api: RepoPolicyFileApi | undefined;
  owner: string;
  repo: string;
  /** Preferred ref; falls back to `defaultBranch` when absent. */
  ref?: string | undefined | null;
  defaultBranch?: string | undefined | null;
}

/** Deployment values a repository file can narrow or extend. */
export interface RepoPolicyDeployment {
  trustedSenderLogins?: readonly string[] | undefined | null;
  followupIgnoreLogins?: readonly string[] | undefined | null;
  ignoreConflictsLabel?: string | undefined | null;
  blockingQuestionAuthors?: readonly string[] | undefined | null;
  maxFollowupRounds: number;
  maxConflictRounds: number;
}

type RepoPolicyStatus = "ok" | "missing" | "invalid" | "unreadable";

/** Derived per-repository job policy plus the load it came from. */
export interface RepoPolicy {
  load: RepoSettingsLoad;
  status: RepoPolicyStatus;
  error?: string;
  trustedSenderLogins: readonly string[] | undefined;
  followupIgnoreLogins: string[];
  ignoreConflictsLabel: string;
  blockingQuestionAuthors: string[];
  maxFollowupRounds: number;
  maxConflictRounds: number;
  followupOnSuggestions: boolean;
  followupOnRisks: boolean;
  blockingRisks: boolean;
  pickupLabel: string;
  ciGateWait: CiGateWait;
  mode: RepoMode;
  automergeLabel: string;
  noAutomergeLabel: string;
  reviewExclude: string[];
  reviewDrafts: boolean;
  takeoverAuthors: string[];
  ignoreConflictsAuthors: string[];
  conflictRegenerate: ConflictRegenerateEntry[];
}

export interface ResolveRepoPolicyOptions {
  onUnreadable: "fallback" | "throw";
  /** Memoised policy: when present no forge read happens. */
  reuse?: RepoPolicy | undefined;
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

/** Pure derivation from an already-loaded settings file. Reuses the existing `effective*` helpers. */
export function deriveRepoPolicy(
  load: RepoSettingsLoad,
  deployment: RepoPolicyDeployment,
  ownerTrusted?: readonly string[] | undefined | null
): Omit<RepoPolicy, "load" | "status" | "error"> {
  const valid = load.state === "valid";
  return {
    trustedSenderLogins: effectiveTrustedSenderLoginsWithOwner(deployment.trustedSenderLogins, load, ownerTrusted),
    followupIgnoreLogins: effectiveFollowupIgnoreLogins(deployment.followupIgnoreLogins, load),
    ignoreConflictsLabel: effectiveIgnoreConflictsLabel(deployment.ignoreConflictsLabel, load),
    blockingQuestionAuthors: effectiveBlockingQuestionAuthors(deployment.blockingQuestionAuthors, load),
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

function deploymentOnlyPolicy(
  load: RepoSettingsLoad,
  status: RepoPolicyStatus,
  deployment: RepoPolicyDeployment,
  error?: string,
  ownerTrusted?: readonly string[] | undefined | null
): RepoPolicy {
  const derived = deriveRepoPolicy(load, deployment, ownerTrusted);
  return {
    load,
    status,
    ...(error !== undefined ? { error } : {}),
    ...derived,
  };
}

/**
 * Resolve the effective per-repository policy with one `.jumi.yml` read
 * through `loadRepoSettings` (still the only reader). Callers keep their own
 * log wording by reading `status`/`error`. `onUnreadable: "fallback"` returns
 * the deployment-only policy with `status: "unreadable"`; `"throw"` rethrows
 * so the caller can log in its own catch. Empty refs and a missing file API
 * return the deployment-only policy with `status: "missing"` without reading.
 */
export async function resolveRepoPolicy(
  ctx: RepoPolicyContext,
  deployment: RepoPolicyDeployment,
  opts: ResolveRepoPolicyOptions
): Promise<RepoPolicy> {
  if (opts.reuse) return opts.reuse;
  const ref = (ctx.ref ?? ctx.defaultBranch ?? "").trim();
  // The owner default applies even without a repository ref or file API
  // read: a missing repository file still inherits the owner list.
  const loadOwner = async (): Promise<readonly string[] | undefined> => {
    try {
      const api = ctx.api as Parameters<typeof loadOwnerTrustedSenders>[0];
      return await loadOwnerTrustedSenders(api, ctx.owner);
    } catch {
      return undefined;
    }
  };
  if (!ref) {
    return deploymentOnlyPolicy({ state: "missing" }, "missing", deployment, undefined, await loadOwner());
  }
  const api = ctx.api;
  if (!api || typeof api.getRepoFile !== "function") {
    return deploymentOnlyPolicy({ state: "missing" }, "missing", deployment, undefined, await loadOwner());
  }
  let load: RepoSettingsLoad;
  try {
    load = await loadRepoSettings(api, ctx.owner, ctx.repo, ref);
  } catch (err) {
    if (opts.onUnreadable === "throw") throw err;
    return deploymentOnlyPolicy({ state: "missing" }, "unreadable", deployment, errorMessage(err), await loadOwner());
  }
  if (load.state === "missing") {
    return deploymentOnlyPolicy(load, "missing", deployment, undefined, await loadOwner());
  }
  if (load.state === "invalid") {
    return deploymentOnlyPolicy(load, "invalid", deployment, load.error, await loadOwner());
  }
  if (load.state === "valid" && load.trustedSenders !== undefined) {
    return {
      load,
      status: "ok",
      ...deriveRepoPolicy(load, deployment),
    };
  }
  return {
    load,
    status: "ok",
    ...deriveRepoPolicy(load, deployment, await loadOwner()),
  };
}
