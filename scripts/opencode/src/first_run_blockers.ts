import { blockedOnComment, checkIssueBlockers } from "./dependencies.ts";
import { dependencyReadFailureReason } from "./dependency_read_errors.ts";
import type { LinkedIssue, Pull } from "./ports.ts";
import { isOwnerFileUnreadableError } from "./repo_settings_owner.ts";

/**
 * Shared first-run blocker decision (jumi#1206): one mapping for the
 * legacy implement gate and the Pi gate so stuck/blocked/unknown text
 * cannot drift. Returns `ready` when the issue may proceed, otherwise a
 * retryable `skip` with the exact worker-visible reason (`blocked on …`
 * for confirmed blockers, the stuck reason, or `failed to load
 * dependencies …` for an unknown read). Callers own persistence
 * (worker comment, claim/checkpoint cleanup vs Pi skip save).
 *
 * Split from `dependencies.ts` for the file-size ratchet: the blocker
 * walk stays there, the first-run decision lives here.
 */
export type FirstRunBlockerDecision =
  | { status: "ready" }
  | { status: "skip"; kind: "stuck" | "blocked" | "unknown"; reason: string };

export async function decideFirstRunBlockerSkip(
  api: {
    listIssueDependencies(owner: string, repo: string, index: number): Promise<LinkedIssue[]>;
    listOpenPulls(owner: string, repo: string): Promise<Pull[]>;
  },
  owner: string,
  repo: string,
  issueNumber: number,
  opts?: { branchPrefix?: string }
): Promise<FirstRunBlockerDecision> {
  try {
    const blockers = await checkIssueBlockers(api, owner, repo, issueNumber, opts);
    if (blockers.status === "stuck") return { status: "skip", kind: "stuck", reason: blockers.reason };
    if (blockers.status === "blocked")
      return { status: "skip", kind: "blocked", reason: blockedOnComment(blockers.blockers, owner, repo) };
    return { status: "ready" };
  } catch (err) {
    if (isOwnerFileUnreadableError(err)) throw err;
    return { status: "skip", kind: "unknown", reason: dependencyReadFailureReason(owner, repo, issueNumber, err) };
  }
}
