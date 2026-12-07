import {
  hasIgnoreConflictsLabel,
  hasJumiCommitOnPull,
  isIgnoreConflictsAuthor,
  loadIgnoreConflictsAuthors,
} from "./ignore_conflicts.ts";
import type { PullCommit } from "./ports.ts";

/**
 * Fail-closed clean-only check for the cheap default-branch merges
 * (CI refresh and shared-waiter wake). Returns true when the PR is labelled
 * with `ignore-conflicts` or listed in `ignore_conflicts_authors` and Jumi
 * has not committed to it. Unlike `isLeftToAuthor`, an unresolvable commit
 * lookup (missing API or a thrown error) resolves to true, so a labelled PR
 * never falls back to a full conflict merge. An unreadable authors list
 * forces clean-only (matching `isLeftToAuthor` and the waiter enqueue
 * path): a lookup error stays distinct from an empty list, so an
 * author-listed waiter never downgrades to a full conflict merge.
 *
 * Split out of `ignore_conflicts.ts` to keep the file-size ratchet green;
 * the logic is unchanged.
 */
export async function needsCleanOnlyMerge(
  api:
    | {
        listPullCommits?: (owner: string, repo: string, index: number) => Promise<PullCommit[]>;
        getRepoFile?: (
          owner: string,
          repo: string,
          path: string,
          ref: string
        ) => Promise<{ found: boolean; content?: string }>;
        getRepo: (owner: string, repo: string) => Promise<{ default_branch?: string }>;
      }
    | undefined,
  owner: string,
  repo: string,
  pr: {
    number: number;
    labels?: Array<string | { name?: string }> | null;
    user?: { login?: string } | null;
  },
  opts: {
    botUsername: string;
    ignoreConflictsLabel?: string;
    extraNames?: readonly (string | undefined)[];
    extraEmails?: readonly (string | undefined)[];
    ignoreConflictsAuthors?: readonly string[] | undefined;
    prAuthor?: string | undefined | null;
    defaultBranch?: string | undefined | null;
  },
  logger?: (message: string) => void
): Promise<boolean> {
  const labeled = hasIgnoreConflictsLabel(pr, opts.ignoreConflictsLabel);
  let authors = opts.ignoreConflictsAuthors;
  if (authors === undefined && typeof opts.defaultBranch === "string" && opts.defaultBranch.trim()) {
    authors = await loadIgnoreConflictsAuthors(api, owner, repo, opts.defaultBranch, logger);
    // An unreadable authors list cannot prove an unlabelled PR is unlisted:
    // fail closed to clean-only, matching `isLeftToAuthor` and the waiter
    // enqueue path. A lookup error stays distinct from an empty list.
    if (authors === undefined) return true;
  }
  const authorLogin = opts.prAuthor ?? pr.user?.login;
  const authorListed = isIgnoreConflictsAuthor(authorLogin, authors);
  if (!labeled && !authorListed) return false;
  const committed = await hasJumiCommitOnPull(
    api,
    owner,
    repo,
    pr.number,
    { botUsername: opts.botUsername, extraNames: opts.extraNames, extraEmails: opts.extraEmails },
    logger
  );
  if (committed === true) return false;
  return true;
}
