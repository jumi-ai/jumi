import { type OwnerLoginLists, ownerLoginListsFromSnapshot } from "./owner_login_lists.ts";
import { type OwnerSnapshot, resolveOwnerSnapshot } from "./owner_settings.ts";
import { effectiveTrustedSenderLoginsWithOwner } from "./owner_trust.ts";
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

function deploymentOnlyPolicy(
  load: RepoSettingsLoad,
  status: RepoPolicyStatus,
  deployment: RepoPolicyDeployment,
  error?: string,
  owner?: RepoPolicyOwner | readonly string[] | undefined | null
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
  // Single owner-file read serving both the trusted-sender default (HEAD)
  // and the additive baselines (MAIN). Explicit caller lists win for the
  // additive keys; the repository list replaces the owner trusted list.
  const ownerFor = async (load: RepoSettingsLoad): Promise<RepoPolicyOwner | undefined> => {
    const isSelf = ctx.repo.trim().toLowerCase() === "jumi-config";
    if (isSelf) {
      if (load.state !== "valid") {
        if (explicit === undefined) return undefined;
        return { ...explicit, trustedSenders: undefined };
      }
      const selfBlocking =
        explicit?.blockingQuestionAuthors ??
        (load.blockingQuestionAuthors !== undefined ? [...load.blockingQuestionAuthors] : undefined);
      const selfIgnore =
        explicit?.followupIgnoreLogins ??
        (load.followupIgnoreLogins !== undefined ? [...load.followupIgnoreLogins] : undefined);
      if (selfBlocking === undefined && selfIgnore === undefined) return explicit ? { ...explicit } : undefined;
      return { blockingQuestionAuthors: selfBlocking, followupIgnoreLogins: selfIgnore, trustedSenders: undefined };
    }
    const repoSetsTrusted = load.state === "valid" && load.trustedSenders !== undefined;
    if (repoSetsTrusted && explicit !== undefined) return { ...explicit, trustedSenders: undefined };
    let snapshot: OwnerSnapshot | undefined;
    try {
      snapshot = await resolveOwnerSnapshot(api as never, ctx.owner);
    } catch {
      snapshot = undefined;
    }
    if (!snapshot || snapshot.state !== "valid") {
      if (explicit === undefined) return undefined;
      return { ...explicit, trustedSenders: undefined };
    }
    const additive = ownerLoginListsFromSnapshot(snapshot);
    const rec = snapshot as unknown as Record<string, unknown>;
    const rawTrusted =
      (rec["trustedSenders"] as readonly string[] | undefined) ??
      (rec["trusted_senders"] as readonly string[] | undefined);
    const ownerTrusted = Array.isArray(rawTrusted) ? [...rawTrusted] : undefined;
    const result: RepoPolicyOwner = {
      blockingQuestionAuthors: explicit?.blockingQuestionAuthors ?? additive.blockingQuestionAuthors,
      followupIgnoreLogins: explicit?.followupIgnoreLogins ?? additive.followupIgnoreLogins,
      trustedSenders: repoSetsTrusted ? undefined : ownerTrusted,
    };
    if (
      result.blockingQuestionAuthors === undefined &&
      result.followupIgnoreLogins === undefined &&
      result.trustedSenders === undefined
    ) {
      return undefined;
    }
    return result;
  };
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
