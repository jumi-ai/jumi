/**
 * Shared live pull-request eligibility classification for due GitHub work:
 * follow-up CI hold recovery and visibility-deferred Pi review/follow-up
 * revalidation. One classifier keeps PR-detail validation, fork/same-repo
 * head rules, draft/WIP checks and pickup labels or open working issue
 * admission in a single place.
 */

import { extractWorkingIssueNumber, isInScopeJumiPR, isJumiPrIdentity, isWipOrDraft } from "./gitea_issues.ts";
import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import { hasWriteAccessFromPermission, PR_AUTHOR_CANNOT_PUSH } from "./permissions.ts";
import { errorMessage } from "./util/error.ts";

export interface DuePullPolicy {
  botUsername: string;
  pickupLabel?: string | undefined;
  isPickedUp?: ((issue: { labels?: Array<string | { name?: string }> | null }) => boolean) | undefined;
}

export interface DuePullApiLike {
  getPR?: (owner: string, repo: string, index: number) => Promise<unknown>;
  getIssue?: (owner: string, repo: string, issueNumber: number) => Promise<unknown>;
  getCollaboratorPermission?: (
    owner: string,
    repo: string,
    username: string
  ) => Promise<{ permission: string; role_name?: string } | undefined>;
  [key: string]: unknown;
}

export type DuePullEligibility =
  | { status: "eligible"; pr: Record<string, unknown>; issueNumber?: number }
  | { status: "retain"; reason: string }
  | { status: "retire"; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameSha(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function isRateLimit(err: unknown): boolean {
  return isGithubRateLimitError(err) || isGithubRateLimitWaitError(err);
}

function pickupFromLabels(labels: unknown, policy: DuePullPolicy): "yes" | "no" | "unknown" {
  if (!Array.isArray(labels)) return "unknown";
  if (typeof policy.isPickedUp === "function") {
    try {
      return policy.isPickedUp({ labels: labels as Array<string | { name?: string }> }) ? "yes" : "no";
    } catch {
      return "unknown";
    }
  }
  const needle = (policy.pickupLabel ?? "").trim() || "jumi";
  const wanted = needle.toLowerCase();
  for (const label of labels) {
    const name =
      typeof label === "string" ? label : isRecord(label) && typeof label.name === "string" ? label.name : "";
    if (name.trim().toLowerCase() === wanted) return "yes";
  }
  return "no";
}

async function classifyReviewHead(
  api: DuePullApiLike,
  pr: Record<string, unknown>,
  owner: string,
  repo: string
): Promise<DuePullEligibility> {
  const head = isRecord(pr.head) ? pr.head : undefined;
  const headRepo = head && isRecord(head.repo) ? head.repo : undefined;
  const headRepoName = headRepo && typeof headRepo.full_name === "string" ? headRepo.full_name.trim() : "";
  const sameRepo = headRepoName.toLowerCase() === `${owner}/${repo}`.toLowerCase();
  if (sameRepo) return { status: "eligible", pr };
  const user = isRecord(pr.user) ? pr.user : undefined;
  const login = user && typeof user.login === "string" ? user.login.trim() : "";
  const getPermission = api.getCollaboratorPermission;
  if (typeof getPermission !== "function" || !login) {
    return { status: "retain", reason: "PR author permission unavailable" };
  }
  let permission: { permission: string; role_name?: string } | undefined;
  try {
    permission = await getPermission.call(api, owner, repo, login);
  } catch (err) {
    if (isRateLimit(err)) throw err;
    return { status: "retain", reason: `author permission read failed: ${errorMessage(err)}` };
  }
  if (!hasWriteAccessFromPermission(permission)) {
    return { status: "retire", reason: PR_AUTHOR_CANNOT_PUSH };
  }
  return { status: "eligible", pr };
}

async function classifyFollowUp(
  api: DuePullApiLike,
  pr: Record<string, unknown>,
  owner: string,
  repo: string,
  issueNumber: number | undefined,
  policy: DuePullPolicy
): Promise<DuePullEligibility> {
  const fullName = `${owner}/${repo}`.toLowerCase();
  const head = isRecord(pr.head) ? pr.head : undefined;
  const headRepo = head && isRecord(head.repo) ? head.repo : undefined;
  const headRepoName = headRepo && typeof headRepo.full_name === "string" ? headRepo.full_name.trim() : "";
  if (!headRepoName) return { status: "retain", reason: "PR head repository missing" };
  if (headRepoName.toLowerCase() !== fullName) return { status: "retire", reason: "fork pull request" };
  if (!head || typeof head.ref !== "string" || !head.ref.trim()) {
    return { status: "retain", reason: "PR head branch missing" };
  }
  if (pr.draft === true) return { status: "retire", reason: "draft or WIP pull request" };
  if (typeof pr.title !== "string" || !pr.title.trim()) {
    return { status: "retain", reason: "PR title missing" };
  }
  if (isWipOrDraft({ title: pr.title, draft: false })) {
    return { status: "retire", reason: "draft or WIP pull request" };
  }
  if (typeof pr.draft !== "boolean") return { status: "retain", reason: "PR draft field missing" };
  if (!Object.hasOwn(pr, "body") || (pr.body !== null && typeof pr.body !== "string")) {
    return { status: "retain", reason: "PR body missing" };
  }
  if (!isRecord(pr.user) || typeof pr.user.login !== "string" || !pr.user.login.trim()) {
    return { status: "retain", reason: "PR author missing" };
  }
  if (!isRecord(pr.base) || typeof pr.base.ref !== "string" || !pr.base.ref.trim()) {
    return { status: "retain", reason: "PR base missing" };
  }

  // Identity-dependent pickup precedence mirrors ordinary admission: Jumi
  // PRs admit only through their open, picked working issue; foreign PRs
  // admit only through matching PR labels, never a body/branch issue number.
  const isJumi = isJumiPrIdentity(pr as never, policy.botUsername);
  if (isJumi) {
    const workingIssue = extractWorkingIssueNumber(pr as never);
    if (workingIssue === undefined) return { status: "retire", reason: "working issue missing" };
    if (!isInScopeJumiPR(pr as never, owner, repo, policy.botUsername)) {
      return { status: "retire", reason: "not an in-scope jumi pull request" };
    }
    if (
      typeof issueNumber === "number" &&
      Number.isFinite(issueNumber) &&
      issueNumber > 0 &&
      workingIssue !== issueNumber
    ) {
      return { status: "retire", reason: "working issue changed" };
    }
    if (typeof api.getIssue !== "function") {
      return { status: "retain", reason: "issue reader unavailable" };
    }
    let rawIssue: unknown;
    try {
      rawIssue = await api.getIssue(owner, repo, workingIssue);
    } catch (err) {
      if (isRateLimit(err)) throw err;
      return { status: "retain", reason: `issue read failed: ${errorMessage(err)}` };
    }
    if (!isRecord(rawIssue)) return { status: "retain", reason: "issue detail missing" };
    if (typeof rawIssue.state !== "string" || !rawIssue.state.trim()) {
      return { status: "retain", reason: "issue state missing" };
    }
    if (rawIssue.state.trim().toLowerCase() !== "open") return { status: "retire", reason: "working issue closed" };
    const picked = pickupFromLabels(rawIssue.labels, policy);
    if (picked === "unknown") return { status: "retain", reason: "issue labels missing" };
    if (picked === "no") return { status: "retire", reason: "working issue not picked up" };
    return { status: "eligible", pr, issueNumber: workingIssue };
  }

  if (!Array.isArray(pr.labels)) return { status: "retain", reason: "PR labels missing" };
  const picked = pickupFromLabels(pr.labels, policy);
  if (picked === "unknown") return { status: "retain", reason: "PR pickup unreadable" };
  if (picked === "yes") {
    return { status: "eligible", pr, ...(issueNumber !== undefined ? { issueNumber } : {}) };
  }
  return { status: "retire", reason: "PR not picked up" };
}

/**
 * Classify one due PR against live detail and ordinary admission rules.
 * Recognized GitHub rate-limit errors propagate so callers can honor their
 * stated wait; missing or malformed detail returns `retain`.
 */
export async function classifyDuePullEligibility(opts: {
  api: DuePullApiLike;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  issueNumber?: number | undefined;
  mode: "review" | "follow-up";
  policy: DuePullPolicy;
}): Promise<DuePullEligibility> {
  const { api, owner, repo, prNumber, headSha, mode, policy } = opts;
  if (typeof api.getPR !== "function") return { status: "retain", reason: "PR reader unavailable" };
  let raw: unknown;
  try {
    raw = await api.getPR(owner, repo, prNumber);
  } catch (err) {
    if (isRateLimit(err)) throw err;
    return { status: "retain", reason: `PR read failed: ${errorMessage(err)}` };
  }
  if (!isRecord(raw)) return { status: "retain", reason: "PR detail missing" };
  const pr = raw;
  if (typeof pr.number !== "number" || !Number.isFinite(pr.number) || pr.number <= 0) {
    return { status: "retain", reason: "PR number missing" };
  }
  if (typeof pr.state !== "string" || !pr.state.trim()) {
    return { status: "retain", reason: "PR state missing" };
  }
  const state = pr.state.trim().toLowerCase();
  if (state === "closed") return { status: "retire", reason: "PR is closed" };
  if (state !== "open") return { status: "retain", reason: `PR state unreadable (${state})` };

  const mergedAt = pr.merged_at;
  const mergedAtPresent =
    (typeof mergedAt === "string" && mergedAt.trim() !== "") ||
    (typeof mergedAt === "number" && Number.isFinite(mergedAt));
  if (pr.merged === true || mergedAtPresent) return { status: "retire", reason: "PR is already merged" };
  if (pr.merged !== undefined && typeof pr.merged !== "boolean") {
    return { status: "retain", reason: "PR merged state malformed" };
  }
  const hasMergedAtNull = Object.hasOwn(pr, "merged_at") && mergedAt === null;
  if (pr.merged !== false && !hasMergedAtNull) {
    return { status: "retain", reason: "PR merged state missing" };
  }

  const head = isRecord(pr.head) ? pr.head : undefined;
  if (!head) return { status: "retain", reason: "PR head missing" };
  if (typeof head.sha !== "string" || !head.sha.trim()) {
    return { status: "retain", reason: "PR head SHA missing" };
  }
  const expected = headSha.trim();
  if (!expected) return { status: "retain", reason: "stored PR head SHA missing" };
  if (!sameSha(head.sha, expected)) {
    return { status: "retire", reason: `PR head changed from ${expected} to ${head.sha.trim()}` };
  }

  if (mode === "review") return classifyReviewHead(api, pr, owner, repo);
  return classifyFollowUp(api, pr, owner, repo, opts.issueNumber, policy);
}
