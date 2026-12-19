/**
 * Live eligibility for one due follow-up CI hold.
 *
 * Retires a hold only when fresh GitHub detail confirms it is stale or
 * ordinary pickup would no longer admit it. Missing fields, partial reads,
 * throws and ambiguous 404s retain the hold for another due check.
 */

import {
  classifyDuePullEligibility,
  type DuePullApiLike,
  type DuePullEligibility,
  type DuePullPolicy,
} from "./due_pull_eligibility.ts";
import type { FollowUpCiHoldRow } from "./followup_ci_hold.ts";
import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import { errorMessage } from "./util/error.ts";

export type HoldPickupPolicy = DuePullPolicy;
export type HoldApiLike = DuePullApiLike;

export type HoldEligibility =
  | { status: "eligible"; pr: Record<string, unknown>; issueNumber: number }
  | { status: "retire"; reason: string }
  | { status: "retain"; reason: string };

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
    const { loadDefaultBranchSettings, repoMode } = await import("./repo_settings.ts");
    const branch = (defaultBranch ?? "").trim();
    const { load } = await loadDefaultBranchSettings(api as never, owner, repo, branch || undefined, log as never, {
      rethrowRateLimit,
    });
    const mode = repoMode(load);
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
  const result: DuePullEligibility = await classifyDuePullEligibility({
    api: opts.api,
    owner: opts.hold.owner,
    repo: opts.hold.repo,
    prNumber: opts.hold.prNumber,
    headSha: opts.hold.headSha,
    issueNumber: opts.hold.issueNumber,
    mode: "follow-up",
    policy: opts.policy,
  });
  if (result.status === "eligible") {
    return { status: "eligible", pr: result.pr, issueNumber: result.issueNumber ?? opts.hold.issueNumber };
  }
  return result;
}
