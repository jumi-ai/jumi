import type { IssueApi } from "./gitea_issues.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Review-last opt-in (issue #1100): `review_last: true` on the repository's
 * default branch. Off unless a valid file sets it to `true`; missing,
 * invalid, or unreadable files behave as `false` (an unknown setting or
 * unreadable protection never authorizes merge). Read from the default
 * branch only, never from a PR head. Opting in does not grant auto-merge
 * authority: the existing repo/PR authorization and exclusions still decide
 * whether Jumi may act.
 *
 * In this mode admission must not depend on Jumi's own green verdict
 * (today's review-green gate would deadlock: the review runs after the
 * refresh). Ordinary reviews, non-strict targets, and `no-automerge` PRs
 * keep their existing review path.
 */
export type ReviewLastLoad = { state: string; reviewLast?: unknown };

export function isReviewLastEnabledForLoad(load: ReviewLastLoad | undefined | null): boolean {
  if (!load || load.state !== "valid") return false;
  return load.reviewLast === true;
}

/** Resolve the review-last opt-in from the default-branch settings file. Never throws. */
export async function resolveReviewLastEnabled(opts: {
  api: Partial<Pick<IssueApi, "getRepoFile">> | undefined;
  owner: string;
  repo: string;
  defaultBranch: string;
  log?: (message: string) => void;
}): Promise<boolean> {
  const ref = (opts.defaultBranch ?? "").trim();
  const getRepoFile = opts.api?.getRepoFile;
  if (!ref || typeof getRepoFile !== "function") return false;
  try {
    const { loadRepoSettings } = await import("./repo_settings.ts");
    const load = await loadRepoSettings(opts.api as never, opts.owner, opts.repo, ref);
    if (load.state !== "valid") return false;
    return (load as { reviewLast?: unknown }).reviewLast === true;
  } catch (err) {
    opts.log?.(`review-last settings unreadable for ${opts.owner}/${opts.repo}@${ref}: ${errorMessage(err)}`);
    return false;
  }
}

/** True when the durable slot names this PR head (case-insensitive). Gates automerge and late deliveries. */
export function isReviewLastTurnHolder(
  slot: { prNumber: number; headSha: string; generation?: number } | undefined | null,
  prNumber: number,
  headSha: string,
  expectedGeneration?: number
): boolean {
  if (!slot) return false;
  if (slot.prNumber !== prNumber) return false;
  if ((slot.headSha ?? "").toLowerCase() !== (headSha ?? "").toLowerCase()) return false;
  if (expectedGeneration !== undefined && slot.generation !== undefined && slot.generation !== expectedGeneration)
    return false;
  return true;
}

/** Human-readable queue/wait/fallback reason surfaced on the turn. */
export function reviewLastWaitReason(reason: string, prNumber?: number): string {
  const head = prNumber !== undefined ? `review-last #${prNumber}` : "review-last";
  return `${head} waiting: ${reason}`;
}

/**
 * Yield decision for the review-last turn. The slot is kept through CI and
 * the final review while progress is possible, and yielded (never
 * monopolized) on failed CI, requested changes, an existing suggestion hold
 * needing follow-up, required human action, expiry, loss of eligibility, or
 * a conflict. Pure so both forges and tests share it.
 */
export type ReviewLastYieldKind =
  | "failed-ci"
  | "changes-requested"
  | "suggestion-hold"
  | "human-action"
  | "expired"
  | "ineligible"
  | "conflict"
  | "unknown-readiness";

export function classifyReviewLastYield(signal: {
  failedCi?: boolean;
  changesRequested?: boolean;
  suggestionHold?: boolean;
  humanAction?: boolean;
  expired?: boolean;
  ineligible?: boolean;
  conflict?: boolean;
  unknownReadiness?: boolean;
}): ReviewLastYieldKind | undefined {
  if (signal.conflict) return "conflict";
  if (signal.failedCi) return "failed-ci";
  if (signal.changesRequested) return "changes-requested";
  if (signal.suggestionHold) return "suggestion-hold";
  if (signal.humanAction) return "human-action";
  if (signal.expired) return "expired";
  if (signal.ineligible) return "ineligible";
  if (signal.unknownReadiness) return "unknown-readiness";
  return undefined;
}

export function isReviewLastYieldTerminal(kind: ReviewLastYieldKind | undefined): boolean {
  return kind === "conflict" || kind === "failed-ci" || kind === "changes-requested";
}
