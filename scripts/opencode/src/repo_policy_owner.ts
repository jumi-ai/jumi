import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import { type OwnerLoginLists, ownerLoginListsFromSnapshot } from "./owner_login_lists.ts";
import { type OwnerSnapshot, resolveOwnerSnapshot } from "./owner_settings.ts";
import type { RepoPolicyOwner } from "./repo_policy_derive.ts";
import type { RepoSettingsLoad } from "./repo_settings.ts";
import { isOwnerFileUnreadableError, ownerUnreadableError } from "./repo_settings.ts";

/** Resolver context for the owner-baseline read (mirrors `RepoPolicyContext`). */
export interface PolicyOwnerContext {
  api:
    | { getRepoFile?: unknown; getRepo?: (owner: string, repo: string) => Promise<{ default_branch?: string }> }
    | undefined;
  owner: string;
  repo: string;
}

/** Build the owner-baseline reader for `resolveRepoPolicy` (fail-closed on lookup errors). */
export function createPolicyOwnerResolver(
  ctx: PolicyOwnerContext,
  explicit: OwnerLoginLists | undefined,
  rethrowRateLimit = false
): (load: RepoSettingsLoad) => Promise<RepoPolicyOwner | undefined> {
  const api = ctx.api;
  return async (load: RepoSettingsLoad): Promise<RepoPolicyOwner | undefined> => {
    const repoLower = ctx.repo.trim().toLowerCase();
    const isSelf = repoLower === "jumi-config" || repoLower === ".jumi";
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
    const hasFileApi = !!api && typeof (api as unknown as { getRepoFile?: unknown }).getRepoFile === "function";
    if (!hasFileApi) {
      if (explicit === undefined) return undefined;
      return { ...explicit, trustedSenders: undefined };
    }
    let snapshot: OwnerSnapshot | undefined;
    try {
      snapshot = await resolveOwnerSnapshot(api as never, ctx.owner, {
        ...(rethrowRateLimit ? { rethrowRateLimit: true } : {}),
      });
    } catch (err) {
      if (isOwnerFileUnreadableError(err)) throw err;
      if (rethrowRateLimit && (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err))) throw err;
      snapshot = undefined;
    }
    if (snapshot && snapshot.state === "unreadable") {
      const message = snapshot.error ?? `owner file ".jumi.yml" unreadable for ${ctx.owner}/jumi-config`;
      throw ownerUnreadableError(
        message.includes("owner file") ? message : `owner file ".jumi.yml" unreadable: ${message}`
      );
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
}
