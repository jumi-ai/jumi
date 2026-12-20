import { isNotFoundError } from "./forge_errors.ts";
import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import type { CollaboratorPermission } from "./ports.ts";
import { errorMessage } from "./util/error.ts";

export type { CollaboratorPermission };

/** Review refusal reason for a fork author without write access to the base repository. */
export const PR_AUTHOR_CANNOT_PUSH = "PR author cannot push to the base repository";

export type PermissionApi = {
  getCollaboratorPermission(owner: string, repo: string, username: string): Promise<CollaboratorPermission>;
  /** GitHub only: the permissions an App's installations hold, e.g. `{ contents: "write" }`. */
  getAppPermissions?(slug: string): Promise<Record<string, string> | undefined>;
};

/**
 * Same write-or-stronger bar for people and Apps.
 * Gitea reports `admin` / `write` / `read`.
 * GitHub reports `admin` / `maintain` / `write` / `triage` / `read`.
 * Fail-closed: anything else (including triage/read/none/unknown) is not write.
 */
const WRITE_PERMISSIONS = new Set(["write", "admin", "owner"]);
const WRITE_ROLE_NAMES = new Set(["write", "admin", "owner", "maintain", "push"]);

export function hasWritePermission(permission: string | undefined, roleName?: string | undefined): boolean {
  const perm = (permission ?? "").toLowerCase();
  if (WRITE_PERMISSIONS.has(perm)) return true;
  const role = (roleName ?? "").toLowerCase();
  if (WRITE_ROLE_NAMES.has(role)) return true;
  return false;
}

export function hasWriteAccessFromPermission(info: CollaboratorPermission | undefined): boolean {
  if (!info) return false;
  return hasWritePermission(info.permission, info.role_name);
}

function normalizePermission(permission: string | undefined | null): string {
  if (typeof permission !== "string" || !permission.trim()) return "none";
  return permission.trim().toLowerCase();
}

/**
 * Best-effort author-permission fill for the framed worker task (#438).
 *
 * Looks up the forge collaborator permission for the recorded issue author
 * and stores it lowercased, so `<untrusted_issue permission="...">` reflects
 * the author's actual write access instead of always reading `"unknown"`.
 * Never throws and never overwrites an existing value: when the API is
 * unavailable or the lookup fails the job is returned unchanged and the
 * prompt keeps rendering `unknown`.
 */
export async function withIssueAuthorPermission<
  T extends { owner: string; repo: string } & Partial<{
    issueAuthor: string;
    issueAuthorPermission: string;
  }>,
>(job: T, api: Partial<PermissionApi> | undefined): Promise<T> {
  if (job.issueAuthorPermission || typeof job.issueAuthor !== "string" || !job.issueAuthor.trim()) return job;
  if (!api || typeof api.getCollaboratorPermission !== "function") return job;
  try {
    const result = await api.getCollaboratorPermission(job.owner, job.repo, job.issueAuthor.trim());
    const raw = permissionFromResult(result);
    if (typeof raw !== "string" || !raw.trim()) return job;
    return { ...job, issueAuthorPermission: raw.trim().toLowerCase() };
  } catch {
    return job;
  }
}

function loginKey(login: string | undefined | null): string | undefined {
  if (typeof login !== "string") return undefined;
  const trimmed = login.trim();
  if (!trimmed) return undefined;
  return trimmed.toLowerCase();
}

function permissionFromResult(result: CollaboratorPermission | undefined | null): string | undefined {
  if (result == null) return undefined;
  if (typeof result.permission === "string" && result.permission.trim()) return result.permission;
  if (typeof result.role_name === "string" && result.role_name.trim()) return result.role_name;
  return undefined;
}

export interface ResolvePermissionsResult {
  /** Raw forge permission per lowercased login, fail-closed `"none"` on any lookup failure. */
  detail: Map<string, string>;
  /**
   * Can push, per login: the collaborator lookup, or for an App, a manifest
   * requesting `contents: write`. Reviewer context only, not the `canPush` gate.
   */
  writes: Map<string, boolean>;
  /** Distinct logins queried. */
  lookups: number;
  /** Lookups that failed (including unavailable API); detail holds `"none"` for each. */
  failures: number;
  /** First forge error message (truncated), for server-side warning logs. Not for the prompt. */
  sampleError?: string;
}

/**
 * Raw permission strings per login, lowercased. Fail-closed entries are `"none"`.
 * Counts per-login failures so callers can warn when a systemic forge denial
 * demotes every writer to discussion instead of looking like a thread with no writers.
 */
export async function resolvePermissions(
  api: Partial<PermissionApi> | undefined,
  owner: string,
  repo: string,
  logins: Iterable<string | undefined | null>
): Promise<ResolvePermissionsResult> {
  const distinct = new Map<string, string>();
  for (const login of logins) {
    const key = loginKey(login);
    if (!key) continue;
    if (!distinct.has(key) && typeof login === "string" && login.trim()) {
      distinct.set(key, login.trim());
    }
  }
  const out = new Map<string, string>();
  const writes = new Map<string, boolean>();
  if (typeof api?.getCollaboratorPermission !== "function") {
    for (const key of distinct.keys()) {
      out.set(key, "none");
      writes.set(key, false);
    }
    return {
      detail: out,
      writes,
      lookups: distinct.size,
      failures: distinct.size,
      ...(distinct.size > 0 ? { sampleError: "collaborator permission API unavailable" } : {}),
    };
  }
  const errors: string[] = [];
  await Promise.all(
    [...distinct.entries()].map(async ([key, login]) => {
      const access = await pushAccess(api, owner, repo, login);
      if (access.error !== undefined) errors.push(access.error);
      out.set(key, access.permission);
      writes.set(key, access.push);
    })
  );
  return {
    detail: out,
    writes,
    lookups: distinct.size,
    failures: errors.length,
    ...(errors.length > 0 && errors[0] ? { sampleError: errors[0].slice(0, 240) } : {}),
  };
}

/** `renovate[bot]` → `renovate`. GitHub Apps act as `<slug>[bot]`; plain users return undefined. */
export function appSlugFromLogin(login: string | undefined | null): string | undefined {
  if (typeof login !== "string") return undefined;
  const match = /^(.+)\[bot\]$/i.exec(login.trim());
  return match?.[1] || undefined;
}

interface PushAccess {
  /** Raw forge permission, lowercased; `"write"` for an App whose installation can push. */
  permission: string;
  push: boolean;
  /** Collaborator lookup failure that the App check did not overrule. */
  error?: string;
}

function errorText(err: unknown): string {
  return errorMessage(err);
}

/**
 * Reviewer context only (`resolvePermissions`): GitHub reports no collaborator
 * permission for Apps that push branches onto the repo, Renovate among them,
 * so an App whose manifest requests `contents: write` is labelled a writer
 * there.
 *
 * Not a gate: `GET /apps/{slug}` reports the permissions the App requests,
 * not what a given repo installation was granted, and a repo-scoped check for
 * another App is not available here. The sender gate (`canPush`) and fork
 * heads (`pullAuthorCanPush`) never use it; the trusted sender list is how an
 * operator admits such an App.
 */
async function appCanPush(api: Partial<PermissionApi>, login: string): Promise<boolean> {
  const slug = appSlugFromLogin(login)?.toLowerCase();
  if (!slug || typeof api.getAppPermissions !== "function") return false;
  try {
    const permissions = await api.getAppPermissions(slug);
    return (permissions?.contents ?? "").toLowerCase() === "write";
  } catch {
    return false;
  }
}

async function pushAccess(
  api: Partial<PermissionApi> | undefined,
  owner: string,
  repo: string,
  login: string
): Promise<PushAccess> {
  if (!api || typeof api.getCollaboratorPermission !== "function") {
    return { permission: "none", push: false, error: "collaborator permission API unavailable" };
  }
  let permission = "none";
  let error: string | undefined;
  try {
    const result = await api.getCollaboratorPermission(owner, repo, login);
    permission = normalizePermission(permissionFromResult(result));
    if (hasWriteAccessFromPermission(result)) return { permission, push: true };
  } catch (err) {
    error = errorText(err);
  }
  if (await appCanPush(api, login)) return { permission: "write", push: true };
  return { permission, push: false, ...(error !== undefined ? { error } : {}) };
}

/**
 * Fail-closed push check from the collaborator lookup alone: write, admin, or
 * owner, or a maintain/push role. `none`, `read`, `triage`, a 404, a missing
 * record, a failed lookup, or a missing method is false. No App manifest, team,
 * or unit map is consulted: a grant the lookup does not show is not obvious.
 */
export async function canPush(
  api: Partial<PermissionApi> | undefined,
  owner: string,
  repo: string,
  login: string | undefined,
  rethrowRateLimit = false
): Promise<boolean> {
  if (typeof login !== "string" || !login.trim()) return false;
  if (!api || typeof api.getCollaboratorPermission !== "function") return false;
  try {
    return hasWriteAccessFromPermission(await api.getCollaboratorPermission(owner, repo, login.trim()));
  } catch (err) {
    if (rethrowRateLimit && (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err))) throw err;
    return false;
  }
}

/**
 * Throwing twin of `canPush`: readable `read`/`none` and a 404 (no collaborator record) answer `false`; a missing
 * method or any other thrown lookup (5xx/403/rate-limit/network) rethrows. Blank login stays `false`.
 */
async function canPushStrict(
  api: Partial<PermissionApi> | undefined,
  owner: string,
  repo: string,
  login: string | undefined
): Promise<boolean> {
  if (typeof login !== "string" || !login.trim()) return false;
  if (!api || typeof api.getCollaboratorPermission !== "function")
    throw new Error("collaborator permission API unavailable");
  try {
    return hasWriteAccessFromPermission(await api.getCollaboratorPermission(owner, repo, login.trim()));
  } catch (err) {
    if (isNotFoundError(err)) return false;
    throw err;
  }
}

/** Whole-login match against a configured list: case-insensitive, surrounding space ignored. */
export function isListedLogin(login: string | undefined | null, logins: readonly string[] | undefined): boolean {
  const key = loginKey(login);
  if (!key) return false;
  return (logins ?? []).some((item) => loginKey(item) === key);
}

/**
 * Whether an effective trusted-sender policy is configured. An explicitly
 * configured empty list (`[]`, from narrowing a set deployment list to no
 * eligible senders) counts as configured and denies by default. Only a truly
 * unconfigured policy (`undefined`, or only blank tokens) falls back to the
 * collaborator permission check.
 */
export function hasTrustedSenders(trustedSenderLogins: readonly string[] | undefined | null): boolean {
  if (trustedSenderLogins == null) return false;
  if (trustedSenderLogins.length === 0) return true;
  return trustedSenderLogins.some((item) => loginKey(item) !== undefined);
}

/**
 * Map a raw deployment sender list to its fallback value: a list naming at
 * least one login and `undefined` pass through untouched, while an empty or
 * blank-only list (unset deployment input) maps to absent (`undefined`) so a
 * raw `[]` never reads as an explicitly configured empty policy downstream.
 */
export function normalizeBlankTrustedSenders(
  trustedSenderLogins: readonly string[] | undefined
): readonly string[] | undefined {
  if ((trustedSenderLogins ?? []).some((entry) => entry.trim() !== "")) return trustedSenderLogins;
  return undefined;
}

/**
 * Who may steer Jumi. A configured effective policy is the whole answer: a
 * listed login is admitted and nobody else is, with no forge lookup either
 * way. An explicitly empty effective policy (`[]`) therefore denies everyone
 * without a lookup. Only a truly unconfigured policy (`undefined`, or only
 * blank tokens) admits whoever the collaborator lookup obviously calls a
 * writer (`canPush`), so a new image does not lock out an owner before GitOps
 * sets the list, and an App manifest is never trusted by default.
 */
export async function senderCanSteer(
  api: Partial<PermissionApi> | undefined,
  owner: string,
  repo: string,
  login: string | undefined,
  trustedSenderLogins?: readonly string[] | null,
  rethrowRateLimit = false
): Promise<boolean> {
  return senderCanSteerCore(login, trustedSenderLogins, () => canPush(api, owner, repo, login, rethrowRateLimit));
}

/**
 * Throwing twin of `senderCanSteer` (jumi#1443): configured trust-list answers stay conclusive with no lookup; only an
 * unconfigured policy (`undefined`/blank-only) runs the collaborator check, and there a missing method or thrown read
 * rethrows instead of a conclusive denial — except a 404, a conclusive no-collaborator-record denial.
 */
export async function senderCanSteerStrict(
  api: Partial<PermissionApi> | undefined,
  owner: string,
  repo: string,
  login: string | undefined,
  trustedSenderLogins?: readonly string[] | null
): Promise<boolean> {
  return senderCanSteerCore(login, trustedSenderLogins, () => canPushStrict(api, owner, repo, login));
}

/**
 * Shared steer policy: a configured list answers with no lookup; an
 * unconfigured one (`null`/`undefined`/blank-only) delegates to `lookup`.
 */
async function senderCanSteerCore(
  login: string | undefined,
  trustedSenderLogins: readonly string[] | null | undefined,
  lookup: () => Promise<boolean>
): Promise<boolean> {
  if (trustedSenderLogins == null) return lookup();
  if (trustedSenderLogins.length === 0) return false;
  if (hasTrustedSenders(trustedSenderLogins)) return isListedLogin(login, trustedSenderLogins);
  return lookup();
}

type PullAuthorPermissionApi = {
  getCollaboratorPermission?: (
    owner: string,
    repo: string,
    username: string
  ) => Promise<CollaboratorPermission | undefined>;
};

/**
 * Tri-state fork-head author eligibility shared by `pullAuthorCanPush` and
 * due-work revalidation. A head branch that already lives on the base
 * repository is `"yes"`; otherwise only the collaborator lookup counts, an App
 * manifest is never consulted because `GET /apps/{slug}` reports the
 * permissions the app requests, not a repo-scoped installation — anyone can
 * mint an app requesting `contents: write` and open a fork PR as
 * `<app>[bot]`. Only recognized GitHub rate limits throw so limit-aware
 * callers can defer on them.
 */
export async function pullAuthorPushAccess(
  api: PullAuthorPermissionApi | undefined,
  owner: string,
  repo: string,
  pr: { user?: { login?: string } | null; head?: { repo?: { full_name?: string } | null } | null }
): Promise<"yes" | "no" | "unavailable"> {
  const headRepo = pr.head?.repo?.full_name;
  if (typeof headRepo === "string" && headRepo.trim().toLowerCase() === `${owner}/${repo}`.toLowerCase()) {
    return "yes";
  }
  const login = pr.user?.login;
  if (typeof login !== "string" || !login.trim()) return "unavailable";
  if (!api || typeof api.getCollaboratorPermission !== "function") return "unavailable";
  try {
    const permission = await api.getCollaboratorPermission(owner, repo, login.trim());
    return hasWriteAccessFromPermission(permission) ? "yes" : "no";
  } catch (err) {
    if (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err)) throw err;
    return "unavailable";
  }
}

/**
 * Boolean wrapper around `pullAuthorPushAccess`; lookup failures, including
 * recognized rate limits, fail closed as `false` for legacy and ordinary Pi
 * callers.
 */
export async function pullAuthorCanPush(
  api: Partial<PermissionApi> | undefined,
  owner: string,
  repo: string,
  pr: { user?: { login?: string } | null; head?: { repo?: { full_name?: string } | null } | null }
): Promise<boolean> {
  try {
    return (await pullAuthorPushAccess(api, owner, repo, pr)) === "yes";
  } catch {
    return false;
  }
}

/**
 * Batch steer check (`senderCanSteer`) with per-round caching. Fail-closed:
 * logins that cannot be confirmed are absent from the returned set.
 */
export async function trustedPushLogins(
  api: Partial<PermissionApi> | undefined,
  owner: string,
  repo: string,
  logins: readonly (string | undefined)[],
  trustedSenderLogins?: readonly string[] | null,
  rethrowRateLimit = false
): Promise<Set<string>> {
  const trusted = new Set<string>();
  const seen = new Set<string>();
  const pending: Array<Promise<void>> = [];
  for (const raw of logins) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    pending.push(
      (async () => {
        if (await senderCanSteer(api, owner, repo, raw, trustedSenderLogins, rethrowRateLimit)) trusted.add(key);
      })()
    );
  }
  await Promise.all(pending);
  return trusted;
}
