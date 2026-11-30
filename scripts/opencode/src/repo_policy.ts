import { type OwnerLoginLists, ownerLoginListsFromSnapshot } from "./owner_login_lists.ts";
import { type OwnerSnapshot, resolveOwnerSnapshot } from "./owner_settings.ts";
import type { Forge } from "./ports.ts";
import { deriveRepoPolicy, type RepoPolicyDeployment, type RepoPolicyOwner } from "./repo_policy_derive.ts";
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
 * the caller does not supply them (a missing or invalid owner file contributes
 * nothing; an unreadable owner file denies, see below). Callers keep their own log wording by reading
 * `status`/`error`. `onUnreadable: "fallback"` returns the deployment-only
 * policy with `status: "unreadable"` — except an owner-file lookup error
 * (forge error resolving/reading `<owner>/jumi-config`, not a 404), which
 * denies instead (an owner-named invalid load: `mode: off`, trusted nobody)
 * so a 500/429 never widens access by dropping owner narrowing; `"throw"`
 * rethrows. A memoised `reuse` policy already carries its derivation, so it
 * is returned verbatim unless combined with new owner baselines (re-derived
 * from the memoised load).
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
  // An unreadable owner snapshot (forge error resolving/reading
  // `<owner>/jumi-config`, not a 404) throws a marked owner-unreadable error
  // so the resolver fails closed instead of silently dropping owner entries
  // (lookup-error vs missing are not conflated): `loadRepoSettings` already
  // throws for the same failure, and this second read must agree with it.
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
    const hasFileApi =
      !!api && typeof (api as unknown as { getRepoFile?: unknown }).getRepoFile === "function";
    if (!hasFileApi) {
      if (explicit === undefined) return undefined;
      return { ...explicit, trustedSenders: undefined };
    }
    let snapshot: OwnerSnapshot | undefined;
    try {
      snapshot = await resolveOwnerSnapshot(api as never, ctx.owner);
    } catch (err) {
      if (isOwnerFileUnreadableError(err)) throw err;
      snapshot = undefined;
    }
    if (snapshot && snapshot.state === "unreadable") {
      const message = snapshot.error ?? `owner file ".jumi.yml" unreadable for ${ctx.owner}/jumi-config`;
      const marked = new Error(
        message.includes("owner file") ? message : `owner file ".jumi.yml" unreadable: ${message}`
      );
      try {
        (marked as unknown as Record<string, unknown>)["__jumiOwnerUnreadable"] = true;
      } catch {
        // Non-extensible error objects keep identity; `isOwnerFileUnreadableError`
        // falls back to message matching via the "owner file" prefix.
      }
      throw marked;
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
      if (isOwnerFileUnreadableError(err)) {
        const message = errorMessage(err);
        const deny: RepoSettingsLoad = {
          state: "invalid",
          error: message.includes("owner file") ? message : `owner file ".jumi.yml" unreadable: ${message}`,
        };
        return deploymentOnlyPolicy(deny, "unreadable", deployment, message, undefined);
      }
      try {
        return deploymentOnlyPolicy(
          { state: "missing" },
          "unreadable",
          deployment,
          errorMessage(err),
          await ownerFor(load)
        );
      } catch (ownerErr) {
        if (opts.onUnreadable === "throw") throw ownerErr;
        if (isOwnerFileUnreadableError(ownerErr)) {
          const message = errorMessage(ownerErr);
          const deny: RepoSettingsLoad = {
            state: "invalid",
            error: message.includes("owner file") ? message : `owner file ".jumi.yml" unreadable: ${message}`,
          };
          return deploymentOnlyPolicy(deny, "unreadable", deployment, message, undefined);
        }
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
    if (isOwnerFileUnreadableError(ownerErr)) {
      const message = errorMessage(ownerErr);
      const deny: RepoSettingsLoad = {
        state: "invalid",
        error: message.includes("owner file") ? message : `owner file ".jumi.yml" unreadable: ${message}`,
      };
      return deploymentOnlyPolicy(deny, "unreadable", deployment, message, undefined);
    }
    throw ownerErr;
  }
  if (status === "ok") return { load, status, ...deriveRepoPolicy(load, deployment, owner) };
  return deploymentOnlyPolicy(load, status, deployment, error, owner);
}
