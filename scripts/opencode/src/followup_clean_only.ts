import {
  hasIgnoreConflictsLabel,
  ignoreConflictsReason,
  isIgnoreConflictsAuthor,
  leaveConflictsAuthorReason,
  loadIgnoreConflictsAuthors,
  normalizeIgnoreConflictsLabel,
} from "./ignore_conflicts.ts";
import { needsCleanOnlyMerge } from "./ignore_conflicts_clean_only.ts";

type CleanOnlyApi = Parameters<typeof needsCleanOnlyMerge>[0];
type CleanOnlyPr = Parameters<typeof needsCleanOnlyMerge>[3];
type Logger = (message: string) => void;

/**
 * Re-resolve clean-only mode when a merge-only job runs: the label or the
 * commits can change between enqueue and run. A labelled or author-listed PR
 * whose commit lookup cannot be resolved merges clean-only and never falls
 * back to a full conflict merge.
 *
 * Split out of `runMergeOnlyFollowUp` (`followup.ts`) to keep the file-size
 * ratchet green; the logic is unchanged.
 */
export async function resolveMergeOnlyCleanOnly(args: {
  api: CleanOnlyApi;
  owner: string;
  repo: string;
  pr: CleanOnlyPr;
  botUsername: string;
  ignoreConflictsLabel?: string;
  defaultBranch?: string | null;
  flaggedCleanOnly: boolean;
  log: Logger;
}): Promise<boolean> {
  let cleanOnly = args.flaggedCleanOnly;
  try {
    cleanOnly = await needsCleanOnlyMerge(
      args.api,
      args.owner,
      args.repo,
      args.pr,
      {
        botUsername: args.botUsername,
        ignoreConflictsLabel: args.ignoreConflictsLabel,
        defaultBranch: args.defaultBranch ?? undefined,
      },
      args.log
    );
  } catch {
    try {
      if (hasIgnoreConflictsLabel(args.pr, args.ignoreConflictsLabel)) {
        cleanOnly = true;
      }
    } catch {
      cleanOnly = true;
    }
  }
  return cleanOnly;
}

/**
 * Skip reason for a clean-only merge that hit a conflict: the existing
 * left-to-author reason (`IGNORE_CONFLICTS_PREFIX` text), preferring the
 * author phrasing when the PR is unlabelled but author-listed.
 *
 * Split out of `runMergeOnlyFollowUp` (`followup.ts`) to keep the file-size
 * ratchet green; the logic is unchanged.
 */
export async function cleanOnlyConflictSkipReason(args: {
  api: CleanOnlyApi;
  owner: string;
  repo: string;
  pr: CleanOnlyPr;
  ignoreConflictsLabel?: string;
  defaultBranch?: string | null;
  log: Logger;
}): Promise<string> {
  const reasonLabel = normalizeIgnoreConflictsLabel(args.ignoreConflictsLabel);
  let leftReason = ignoreConflictsReason(reasonLabel);
  try {
    const authors = await loadIgnoreConflictsAuthors(
      args.api,
      args.owner,
      args.repo,
      args.defaultBranch ?? undefined,
      args.log
    );
    if (!hasIgnoreConflictsLabel(args.pr, reasonLabel) && isIgnoreConflictsAuthor(args.pr.user?.login, authors)) {
      leftReason = leaveConflictsAuthorReason(args.pr.user?.login);
    }
  } catch {
    // Fail-open to the label reason; the prefix still records the skip.
  }
  return leftReason;
}
