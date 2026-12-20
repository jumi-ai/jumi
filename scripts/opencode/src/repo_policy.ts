import type { OwnerLoginLists } from "./owner_login_lists.ts";
import type { Forge } from "./ports.ts";
import { denyOwnerPolicy } from "./repo_policy_deny.ts";
import { deriveRepoPolicy, type RepoPolicyDeployment, type RepoPolicyOwner } from "./repo_policy_derive.ts";
import { createPolicyOwnerResolver } from "./repo_policy_owner.ts";
import {
  type CiGateWait,
  type ConflictRegenerateEntry,
  isOwnerFileUnreadableError,
  loadRepoSettings,
  type RepoMode,
  type RepoSettingsLoad,
} from "./repo_settings.ts";
import { errorMessage } from "./util/error.ts";

export { deriveRepoPolicy, fallbackPolicyDeployment, type RepoPolicyDeployment } from "./repo_policy_derive.ts";

/**
 * Forge reads accepted by the resolver: the settings file plus the owner-file
 * branch lookup. The file read stays optional for file-API-less callers, but
 * `getRepo` is required whenever the file can be read: without the owner
 * branch lookup the `<owner>/.jumi` (`<owner>/jumi-config` alias) owner file would be silently skipped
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
  /** Recovery reads rethrow recognized GitHub limits instead of failing open. */
  rethrowRateLimit?: boolean;
  /** Memoised policy: returned verbatim unless combined with new owner baselines. */
  reuse?: RepoPolicy | undefined;
  /** Owner baselines; when absent the resolver reads `<owner>/.jumi` itself (`<owner>/jumi-config` alias). */
  ownerBlockingQuestionAuthors?: readonly string[] | undefined | null;
  ownerFollowupIgnoreLogins?: readonly string[] | undefined | null;
}

function deploymentOnlyPolicy(
  load: RepoSettingsLoad,
  status: RepoPolicyStatus,
  deployment: RepoPolicyDeployment,
  error?: string,
  owner?: RepoPolicyOwner | readonly string[] | undefined | null
): RepoPolicy {
  const derived = deriveRepoPolicy(load, deployment, owner);
  return { load, status, ...(error !== undefined ? { error } : {}), ...derived };
}

/**
 * Resolve the effective per-repository policy: one `.jumi.yml` read through
 * `loadRepoSettings` plus the owner baselines from `<owner>/.jumi` (`<owner>/jumi-config`
 * alias fallback) when
 * the caller does not supply them (a missing or invalid owner file contributes
 * nothing; an unreadable owner file denies, see below). Callers keep their own log wording by reading
 * `status`/`error`. `onUnreadable: "fallback"` returns the deployment-only
 * policy with `status: "unreadable"` — except an owner lookup error, which
 * denies instead (owner-named invalid: `mode: off`, trusted nobody).
 * `"throw"` rethrows. A memoised `reuse` policy returns verbatim unless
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
    return { load, status, ...(error !== undefined ? { error } : {}), ...deriveRepoPolicy(load, deployment, explicit) };
  }
  const ref = (ctx.ref ?? ctx.defaultBranch ?? "").trim();
  const api = ctx.api;
  // Single owner-file read serving trusted-sender default plus additive
  // baselines. Explicit caller lists win; repository trusted list replaces
  // the owner list. An unreadable owner snapshot throws a marked error so
  // the resolver fails closed (lookup-error vs missing not conflated).
  const rethrowRateLimit = opts.rethrowRateLimit === true;
  const ownerFor = createPolicyOwnerResolver({ api, owner: ctx.owner, repo: ctx.repo }, explicit, rethrowRateLimit);
  let load: RepoSettingsLoad = { state: "missing" };
  let status: RepoPolicyStatus = "missing";
  let error: string | undefined;
  if (ref && api && typeof api.getRepoFile === "function") {
    try {
      load = await loadRepoSettings(api, ctx.owner, ctx.repo, ref, { rethrowRateLimit });
    } catch (err) {
      if (opts.onUnreadable === "throw") throw err;
      if (isOwnerFileUnreadableError(err)) return denyOwnerPolicy(deployment, err) as RepoPolicy;
      try {
        return deploymentOnlyPolicy(
          { state: "missing" },
          "unreadable",
          deployment,
          errorMessage(err),
          await ownerFor(load)
        );
      } catch (ownerErr) {
        if (isOwnerFileUnreadableError(ownerErr)) return denyOwnerPolicy(deployment, ownerErr) as RepoPolicy;
        throw ownerErr;
      }
    }
    if (load.state === "invalid") {
      status = "invalid";
      error = load.error;
    } else if (load.state === "valid") {
      status = "ok";
    }
  }
  let owner: RepoPolicyOwner | undefined;
  try {
    owner = await ownerFor(load);
  } catch (ownerErr) {
    if (opts.onUnreadable === "throw") throw ownerErr;
    if (isOwnerFileUnreadableError(ownerErr)) return denyOwnerPolicy(deployment, ownerErr) as RepoPolicy;
    throw ownerErr;
  }
  if (status === "ok") return { load, status, ...deriveRepoPolicy(load, deployment, owner) };
  return deploymentOnlyPolicy(load, status, deployment, error, owner);
}

/**
 * Default-branch policy with deployer baselines unset except the blocking
 * authors and the two round caps. Shared by the handover and board
 * round-cap readers (#1420) so both decide from the same deployment
 * object. Unreadable evidence throws (`onUnreadable: "throw"`); callers
 * keep their own invalid/unreadable handling around the returned policy.
 */
export async function resolveRepoPolicyAtRef(input: {
  api: RepoPolicyFileApi | undefined;
  owner: string;
  repo: string;
  ref: string;
  maxFollowupRounds: number;
  maxConflictRounds: number;
  blockingQuestionAuthors?: readonly string[] | undefined;
}): Promise<RepoPolicy> {
  return resolveRepoPolicy(
    { api: input.api, owner: input.owner, repo: input.repo, ref: input.ref },
    {
      trustedSenderLogins: undefined,
      followupIgnoreLogins: undefined,
      ignoreConflictsLabel: undefined,
      blockingQuestionAuthors: input.blockingQuestionAuthors,
      maxFollowupRounds: input.maxFollowupRounds,
      maxConflictRounds: input.maxConflictRounds,
    },
    { onUnreadable: "throw" }
  );
}
