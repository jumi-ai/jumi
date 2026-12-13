/**
 * Pi worker review-rules input (jumi#1252).
 *
 * Shares the base-branch REVIEW.md rules with admitted Pi implement and
 * ordinary model-driven follow-up workers in the existing first session.
 * Same effective settings, rule selection, size limits and read failures
 * as the legacy loaders (`loadImplementReviewRules` /
 * `loadFollowupReviewRules`): the worker gets the severity bar, the
 * pre-write questions and the applicable sections plus the shared
 * before-finish check, and names deliberate exceptions in its PR
 * description. Conflict jobs never receive rules.
 *
 * Trust: settings come from the target repository's effective
 * default-branch file only; the REVIEW.md read uses the implementation
 * base (implement) or the PR target base (follow-up). The PR head is
 * never a policy or rules source. When the parent cannot establish a
 * trusted target (no default branch for implement, no base ref and no
 * default branch for follow-up) the loader omits the block. Read
 * failures fail open to today's prompt; an unavailable PR file list
 * falls back to the implement superset inside the legacy loader. An
 * owner-file lookup error rethrows like legacy instead of dropping
 * owner narrowing.
 */

import type { IssueApi } from "./ports.ts";
import { failOpenLoadFromSnapshot, isOwnerFileUnreadableError, type SettingsSnapshot } from "./repo_settings.ts";
import { errorMessage } from "./util/error.ts";
import { loadFollowupReviewRules, loadImplementReviewRules } from "./worker_review_rules.ts";

export interface PiWorkerReviewRulesOptions {
  api: IssueApi;
  owner: string;
  repo: string;
  kind: "implement" | "follow-up" | "conflict";
  defaultBranch?: string;
  /** PR number for follow-up (rule selection scope). */
  prNumber?: number;
  /** PR target base for follow-up (preferred REVIEW.md ref). */
  baseRef?: string;
  /** Snapshot settings for follow-up (default-branch read). */
  snapshotSettings?: SettingsSnapshot;
  log: (message: string) => void;
}

/**
 * Load the parent-written review-rules section for a Pi worker's first
 * session. Returns the markdown to append to the session prompt, or
 * undefined when there is nothing new to inject (switch off, no
 * REVIEW.md, no matching section, no trusted target, conflict kind).
 * Never starts a session and never calls a model: only the legacy
 * parent forge reads.
 */
export async function loadPiWorkerReviewRulesForJob(opts: PiWorkerReviewRulesOptions): Promise<string | undefined> {
  if (opts.kind !== "implement" && opts.kind !== "follow-up") return undefined;
  if (opts.kind === "implement") {
    const ref = (opts.defaultBranch ?? "").trim();
    if (!ref) return undefined;
    try {
      return await loadImplementReviewRules({
        api: opts.api as never,
        owner: opts.owner,
        repo: opts.repo,
        defaultBranch: ref,
        log: opts.log,
      });
    } catch (err) {
      if (isOwnerFileUnreadableError(err)) throw err;
      opts.log?.(`pi worker review rules unavailable for ${opts.owner}/${opts.repo}@${ref}: ${errorMessage(err)}`);
      return undefined;
    }
  }
  if (opts.prNumber === undefined) return undefined;
  const ref = (opts.baseRef ?? "").trim() || (opts.defaultBranch ?? "").trim();
  if (!ref) return undefined;
  const settings =
    opts.snapshotSettings !== undefined
      ? failOpenLoadFromSnapshot(opts.snapshotSettings)
      : { state: "missing" as const };
  try {
    return await loadFollowupReviewRules({
      api: opts.api as never,
      owner: opts.owner,
      repo: opts.repo,
      ref,
      settings,
      prNumber: opts.prNumber,
      log: opts.log,
    });
  } catch (err) {
    opts.log?.(
      `pi worker review rules unavailable for ${opts.owner}/${opts.repo}#${opts.prNumber}@${ref}: ${errorMessage(err)}`
    );
    return undefined;
  }
}
