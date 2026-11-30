import { type OwnerLoginLists, resolvePolicyOwner } from "./owner_login_lists.ts";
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
  effectiveTrustedSenderLogins,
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

/**
 * Forge reads accepted by the resolver: the settings file plus the owner-file
 * branch lookup. The file read stays optional for file-API-less callers, but
 * `getRepo` is required whenever the file can be read: without the owner
 * branch lookup the `<owner>/jumi-config` owner file would be silently skipped
 * (fail-open). `getRepo` is intentionally the narrow `default_branch` read
 * (not the full `Forge["getRepo"]`): every production caller only needs the
 * owner repo's default branch, and the narrow test doubles supply just that.
 */
export type RepoPolicyFileApi = Pick<Forge, "getRepoFile"> & {
  getRepo: (owner: string, repo: string) => Promise<{ default_branch?: string }>;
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
  /** Memoised policy: returned verbatim unless combined with new owner baselines. */
  reuse?: RepoPolicy | undefined;
  /** Owner baselines; when absent the resolver reads `<owner>/jumi-config` itself. */
  ownerBlockingQuestionAuthors?: readonly string[] | undefined | null;
  ownerFollowupIgnoreLogins?: readonly string[] | undefined | null;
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
  owner?: OwnerLoginLists | undefined | null
): Omit<RepoPolicy, "load" | "status" | "error"> {
  const valid = load.state === "valid";
  return {
    trustedSenderLogins: effectiveTrustedSenderLogins(deployment.trustedSenderLogins, load),
    followupIgnoreLogins: effectiveFollowupIgnoreLogins(
      deployment.followupIgnoreLogins,
      load,
      owner?.followupIgnoreLogins
    ),
    ignoreConflictsLabel: effectiveIgnoreConflictsLabel(deployment.ignoreConflictsLabel, load),
    blockingQuestionAuthors: effectiveBlockingQuestionAuthors(
      deployment.blockingQuestionAuthors,
      load,
      owner?.blockingQuestionAuthors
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

function deploymentOnlyPolicy(
  load: RepoSettingsLoad,
  status: RepoPolicyStatus,
  deployment: RepoPolicyDeployment,
  error?: string,
  owner?: OwnerLoginLists | undefined | null
): RepoPolicy {
  const derived = deriveRepoPolicy(load, deployment, owner);
  return {
    load,
    status,
    ...(error !== undefined ? { error } : {}),
    ...derived,
  };
}

/**
 * Resolve the effective per-repository policy: one `.jumi.yml` read through
 * `loadRepoSettings` plus the owner baselines from `<owner>/jumi-config` when
 * the caller does not supply them (a missing, invalid, or unreadable owner
 * file contributes nothing). Callers keep their own log wording by reading
 * `status`/`error`. `onUnreadable: "fallback"` returns the deployment-only
 * policy with `status: "unreadable"`; `"throw"` rethrows. A memoised `reuse`
 * policy already carries its derivation, so it is returned verbatim unless
 * combined with new owner baselines (re-derived from the memoised load).
 */
export async function resolveRepoPolicy(
  ctx: RepoPolicyContext,
  deployment: RepoPolicyDeployment,
  opts: ResolveRepoPolicyOptions
): Promise<RepoPolicy> {
  const explicit: OwnerLoginLists | undefined =
    opts.ownerBlockingQuestionAuthors !== undefined || opts.ownerFollowupIgnoreLogins !== undefined
      ? {
          blockingQuestionAuthors: opts.ownerBlockingQuestionAuthors ?? undefined,
          followupIgnoreLogins: opts.ownerFollowupIgnoreLogins ?? undefined,
        }
      : undefined;
  if (opts.reuse) {
    if (explicit === undefined) return opts.reuse;
    const { load, status, error } = opts.reuse;
    return {
      load,
      status,
      ...(error !== undefined ? { error } : {}),
      ...deriveRepoPolicy(load, deployment, explicit),
    };
  }
  const ref = (ctx.ref ?? ctx.defaultBranch ?? "").trim();
  const api = ctx.api;
  const ownerFor = (load: RepoSettingsLoad): Promise<OwnerLoginLists | undefined> =>
    resolvePolicyOwner(api, ctx.owner, ctx.repo, explicit, load);
  let load: RepoSettingsLoad = { state: "missing" };
  let status: RepoPolicyStatus = "missing";
  let error: string | undefined;
  if (ref && api && typeof api.getRepoFile === "function") {
    try {
      load = await loadRepoSettings(api, ctx.owner, ctx.repo, ref);
    } catch (err) {
      if (opts.onUnreadable === "throw") throw err;
      return deploymentOnlyPolicy(
        { state: "missing" },
        "unreadable",
        deployment,
        errorMessage(err),
        await ownerFor(load)
      );
    }
    if (load.state === "invalid") {
      status = "invalid";
      error = load.error;
    } else if (load.state === "valid") {
      status = "ok";
    }
  }
  const owner = await ownerFor(load);
  if (status === "ok") return { load, status, ...deriveRepoPolicy(load, deployment, owner) };
  return deploymentOnlyPolicy(load, status, deployment, error, owner);
}
