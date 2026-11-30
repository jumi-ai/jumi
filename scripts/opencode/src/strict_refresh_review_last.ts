import type { IssueApi } from "./gitea_issues.ts";
import { isPiHarnessMode } from "./harness_mode.ts";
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
/**
 * Effective review-last flag (issue #1100). An explicit boolean wins (webhook/tick callers that already
 * resolved the default-branch `.jumi.yml` do no second read); `undefined` resolves from the repository's
 * default branch via `resolveReviewLastEnabled`. When the branch is unknown, a `getRepo` capable api is
 * asked for it so status wakes without a branch still resolve. Never throws: unreadable/invalid behaves
 * as `false` and preserves today's green-gated order.
 */
export async function effectiveReviewLast(
  explicit: boolean | undefined,
  api: unknown,
  owner: string,
  repo: string,
  defaultBranch: string | undefined,
  log?: (message: string) => void,
  env?: Record<string, string | undefined>
): Promise<boolean> {
  // Pi fence (issue #1100): Pi workers cannot run the guarded merge-only
  // branch update yet (#1095), so the opt-in resolves to off in code on Pi
  // even when a caller already resolved `true`. Ordinary path preserved.
  if (isPiHarnessMode(env)) return false;
  if (explicit === true) return true;
  if (explicit === false) return false;
  let ref = (defaultBranch ?? "").trim();
  if (!ref) {
    try {
      const getRepo = (api as { getRepo?: unknown })?.getRepo;
      if (typeof getRepo === "function") {
        const info = (await (getRepo as (o: string, r: string) => Promise<{ default_branch?: unknown }>).call(
          api,
          owner,
          repo
        )) as { default_branch?: unknown };
        if (typeof info?.default_branch === "string") ref = info.default_branch.trim();
      }
    } catch {
      return false;
    }
  }
  try {
    return await resolveReviewLastEnabled({ api: api as never, owner, repo, defaultBranch: ref });
  } catch {
    log?.(`review-last settings unreadable for ${owner}/${repo}@${ref}: Fallback to off`);
    return false;
  }
}

/** Resolve the review-last opt-in from the default-branch settings file. Never throws. */
export async function resolveReviewLastEnabled(opts: {
  api: Partial<Pick<IssueApi, "getRepoFile">> | undefined;
  owner: string;
  repo: string;
  defaultBranch: string;
  log?: (message: string) => void;
  env?: Record<string, string | undefined>;
}): Promise<boolean> {
  // Pi fence (issue #1100): enforced in code, not just docs. See above.
  if (isPiHarnessMode(opts.env)) return false;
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
  // Fail closed like every other turn fence (`releaseStrictSlotForTerminalJob`,
  // `releaseIfHolder`, queue `release`/`releaseIfHolder`): an unknown stored
  // generation never proves the expected turn is held.
  if (expectedGeneration !== undefined && (slot.generation ?? 0) !== expectedGeneration) return false;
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
