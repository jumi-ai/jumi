/**
 * Live eligibility for one due follow-up CI hold.
 *
 * Retires a hold only when fresh GitHub detail confirms it is stale or
 * ordinary pickup would no longer admit it. Missing fields, partial reads,
 * throws and ambiguous 404s retain the hold for another due check.
 */

import type { FollowUpCiHoldRow } from "./followup_ci_hold.ts";
import {
  extractWorkingIssueNumber,
  isForeignPrIdentity,
  isInScopeJumiPR,
  isJumiPrIdentity,
  isWipOrDraft,
} from "./gitea_issues.ts";
import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import { errorMessage } from "./util/error.ts";

export interface HoldPickupPolicy {
  botUsername: string;
  pickupLabel?: string | undefined;
  isPickedUp?: ((issue: { labels?: Array<string | { name?: string }> | null }) => boolean) | undefined;
}

export interface HoldApiLike {
  getPR?: (owner: string, repo: string, index: number) => Promise<unknown>;
  getIssue?: (owner: string, repo: string, issueNumber: number) => Promise<unknown>;
  [key: string]: unknown;
}

export type HoldEligibility =
  | { status: "eligible"; pr: Record<string, unknown>; issueNumber: number }
  | { status: "retire"; reason: string }
  | { status: "retain"; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameSha(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function isRateLimit(err: unknown): boolean {
  return isGithubRateLimitError(err) || isGithubRateLimitWaitError(err);
}

/** Repo mode for ordinary eligibility; recovery rethrows recognized GitHub limits. */
export async function resolveRepoModeFull(
  api: { getRepoFile?: unknown; getRepo?: unknown },
  owner: string,
  repo: string,
  defaultBranch: string | undefined,
  log?: (message: string) => void,
  rethrowRateLimit = false
): Promise<"full" | "other" | "unknown"> {
  try {
    const { loadDefaultBranchSettings } = await import("./repo_settings.ts");
    const branch = (defaultBranch ?? "").trim();
    const load = await loadDefaultBranchSettings(api as never, owner, repo, branch || undefined, log as never, {
      rethrowRateLimit,
    });
    const mode = (load as { mode?: string }).mode ?? "full";
    return mode === "full" ? "full" : "other";
  } catch (err) {
    if (rethrowRateLimit && isRateLimit(err)) throw err;
    return "unknown";
  }
}

export async function readHoldLatchGeneration(
  store: object,
  owner: string,
  repo: string,
  issueNumber: number
): Promise<{ ok: true; generation: number } | { ok: false; error?: unknown }> {
  const shaped = store as {
    readIssueSkipLatch?: (
      owner: string,
      repo: string,
      issueNumber: number
    ) => Promise<{ generation?: unknown } | undefined>;
    sql?: { unsafe?: (query: string, params?: unknown[]) => Promise<unknown> };
  };
  if (typeof shaped.readIssueSkipLatch === "function") {
    try {
      const latch = await shaped.readIssueSkipLatch.call(store, owner, repo, issueNumber);
      const generation = (latch as { generation?: unknown } | undefined)?.generation;
      if (typeof generation !== "number" || !Number.isFinite(generation)) return { ok: false };
      return { ok: true, generation: Math.trunc(generation) };
    } catch (err) {
      return { ok: false, error: err };
    }
  }
  const sql = shaped.sql;
  if (!sql || typeof sql.unsafe !== "function") return { ok: true, generation: 0 };
  try {
    const result = await sql.unsafe(
      `SELECT generation FROM issue_skip_latches WHERE owner = $1 AND repo = $2 AND issue_number = $3`,
      [owner, repo, issueNumber]
    );
    const rows = Array.isArray(result)
      ? result
      : result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)
        ? (result as { rows: unknown[] }).rows
        : [];
    const row = rows[0] as { generation?: unknown } | undefined;
    const generation = row?.generation;
    if (row && (typeof generation !== "number" || !Number.isFinite(generation))) return { ok: false };
    return { ok: true, generation: typeof generation === "number" ? Math.trunc(generation) : 0 };
  } catch (err) {
    if (/issue_skip_latches/i.test(errorMessage(err)) && /does not exist/i.test(errorMessage(err))) {
      return { ok: true, generation: 0 };
    }
    return { ok: false, error: err };
  }
}

function pickupFromLabels(labels: unknown, policy: HoldPickupPolicy): "yes" | "no" | "unknown" {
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

/**
 * Classify one due hold against live PR detail, ordinary pickup rules and
 * working-issue state. Recognized GitHub rate-limit errors propagate so the
 * recovery pass can stop and honor the stated reset.
 */
export async function classifyDueHoldEligibility(opts: {
  api: HoldApiLike;
  hold: FollowUpCiHoldRow;
  policy: HoldPickupPolicy;
}): Promise<HoldEligibility> {
  const { api, hold, policy } = opts;
  const owner = hold.owner;
  const repo = hold.repo;
  const fullName = `${owner}/${repo}`.toLowerCase();
  if (typeof api.getPR !== "function") return { status: "retain", reason: "PR reader unavailable" };
  let raw: unknown;
  try {
    raw = await api.getPR(owner, repo, hold.prNumber);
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
  if (pr.merged === true || mergedAtPresent) return { status: "retire", reason: "PR is merged" };
  const mergedKnown = typeof pr.merged === "boolean" || mergedAt === null || typeof mergedAt === "string";
  if (!mergedKnown) return { status: "retain", reason: "PR merged state missing" };

  if (pr.draft === true) return { status: "retire", reason: "PR is draft" };
  if (typeof pr.title !== "string" || !pr.title.trim()) return { status: "retain", reason: "PR title missing" };
  if (isWipOrDraft({ title: pr.title, draft: false })) return { status: "retire", reason: "PR is WIP" };
  if (typeof pr.draft !== "boolean") return { status: "retain", reason: "PR draft field missing" };

  if (!isRecord(pr.head)) return { status: "retain", reason: "PR head missing" };
  const head = pr.head;
  if (typeof head.sha !== "string" || !head.sha.trim()) return { status: "retain", reason: "PR head SHA missing" };
  if (!sameSha(head.sha, hold.headSha)) return { status: "retire", reason: "PR head changed" };
  const headRepo = isRecord(head.repo) ? head.repo : undefined;
  const headRepoName = headRepo && typeof headRepo.full_name === "string" ? headRepo.full_name.trim() : "";
  if (!headRepoName) return { status: "retain", reason: "PR head repository missing" };
  if (headRepoName.toLowerCase() !== fullName) return { status: "retire", reason: "fork pull request" };
  if (typeof head.ref !== "string" || !head.ref.trim()) return { status: "retain", reason: "PR head branch missing" };

  if (!Object.hasOwn(pr, "body") || (pr.body !== null && typeof pr.body !== "string")) {
    return { status: "retain", reason: "PR body missing" };
  }
  if (!isRecord(pr.user) || typeof pr.user.login !== "string" || !pr.user.login.trim()) {
    return { status: "retain", reason: "PR author missing" };
  }
  if (!isRecord(pr.base) || typeof pr.base.ref !== "string" || !pr.base.ref.trim()) {
    return { status: "retain", reason: "PR base missing" };
  }

  const isJumi = isJumiPrIdentity(pr as never, policy.botUsername);
  const workingIssue = extractWorkingIssueNumber(pr as never);
  if (isJumi && workingIssue !== undefined) {
    if (!isInScopeJumiPR(pr as never, owner, repo, policy.botUsername)) {
      return { status: "retire", reason: "not an in-scope jumi pull request" };
    }
    if (workingIssue !== hold.issueNumber) return { status: "retire", reason: "working issue changed" };
    if (typeof api.getIssue !== "function") return { status: "retain", reason: "issue reader unavailable" };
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
  if (isForeignPrIdentity(pr as never, owner, repo, policy.botUsername)) {
    const picked = pickupFromLabels(pr.labels, policy);
    if (picked === "unknown") return { status: "retain", reason: "PR pickup unreadable" };
    if (picked === "yes") return { status: "eligible", pr, issueNumber: hold.issueNumber };
    return { status: "retire", reason: "PR not picked up" };
  }
  return { status: "retire", reason: isJumi ? "working issue missing" : "not an in-scope jumi pull request" };
}
