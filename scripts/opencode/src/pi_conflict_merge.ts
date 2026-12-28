/**
 * Parent-owned git merge for Pi conflict jobs (jumi#1023).
 *
 * The Pi session must see real conflict markers, so the parent starts the
 * merge (`merge --no-ff --no-commit`) before the session runs and verifies
 * the resolution afterwards: no markers may remain, the base must be an
 * ancestor of HEAD before any push, and an unresolved tree aborts instead
 * of pushing. A clean merge (or an already-merged base) settles
 * `up-to-date` without running a session or pushing.
 */

import { EngineFailedError } from "./engine.ts";
import { ATTACHMENTS_DIR, ENGINE_TEMP_DIR } from "./engine_scratch.ts";
import { forgeCommitterEmail, forgeCommitterName } from "./forge.ts";
import { isPiGitCredentialFailure, type PiParentGitCredentials } from "./pi_git_credentials.ts";
import { runPiParentGit } from "./pi_parent_git.ts";
import type { IssueApi } from "./ports.ts";

export async function piCommitAll(
  workdir: string,
  env: Record<string, string | undefined>,
  message: string,
  author: { name: string; email: string },
  abortSignal?: AbortSignal,
  credentials?: PiParentGitCredentials
): Promise<boolean> {
  const run = (args: string[]) =>
    abortSignal
      ? runPiParentGit(args, { cwd: workdir, env, signal: abortSignal, ...(credentials ? { credentials } : {}) })
      : runPiParentGit(args, { cwd: workdir, env, ...(credentials ? { credentials } : {}) });
  const withoutScratch = (status: string): string =>
    status
      .split(/\r?\n/)
      .filter((line) => {
        if (!line.trim()) return false;
        const rest = line.length >= 4 ? line.slice(3) : line;
        const parts = rest.split(" -> ").map((part) => part.trim().replace(/^"|"$/g, "").replace(/\/$/, ""));
        if (parts.length === 0) return true;
        // A rename line counts as scratch-only when every side is scratch.
        return !parts.every(
          (path) =>
            path === ENGINE_TEMP_DIR ||
            path.startsWith(`${ENGINE_TEMP_DIR}/`) ||
            path === ATTACHMENTS_DIR ||
            path.startsWith(`${ATTACHMENTS_DIR}/`)
        );
      })
      .join("\n")
      .trim();
  const status = await run(["status", "--porcelain"]);
  if (!withoutScratch(status)) return false;
  // The checkout's `.git/info/exclude` (written by `preparePiWorkerCheckout`)
  // already ignores scratch, so a plain `add -A` skips provider auth and
  // session transcripts. An explicit `:(exclude)` pathspec is not used here:
  // on some git versions it errors when the path is ignored. As defense in
  // depth for a missing exclude entry, unstage anything under scratch that
  // the add above may have picked up; this is a no-op when nothing was
  // staged and exits quietly when the paths do not exist.
  await run(["add", "-A"]);
  await run(["reset", "-q", "--", ENGINE_TEMP_DIR, ATTACHMENTS_DIR]);
  const again = await run(["status", "--porcelain"]);
  if (!withoutScratch(again)) return false;
  await run(["-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`, "commit", "-m", message]);
  return true;
}

function piGitLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

async function piGitOrThrow(
  workdir: string,
  env: Record<string, string | undefined>,
  args: string[],
  abortSignal?: AbortSignal,
  credentials?: PiParentGitCredentials
): Promise<string> {
  // The `file://` test hatch lives in the shared wrapper now; the trailing
  // `-c` there still wins over the earlier `never` (jumi#1143).
  return abortSignal
    ? runPiParentGit(args, { cwd: workdir, env, signal: abortSignal, ...(credentials ? { credentials } : {}) })
    : runPiParentGit(args, { cwd: workdir, env, ...(credentials ? { credentials } : {}) });
}

async function piIsAncestor(
  workdir: string,
  env: Record<string, string | undefined>,
  ancestorRef: string,
  headRef: string,
  abortSignal?: AbortSignal
): Promise<boolean> {
  try {
    await piGitOrThrow(workdir, env, ["merge-base", "--is-ancestor", ancestorRef, headRef], abortSignal);
    return true;
  } catch {
    return false;
  }
}

async function piUnmergedPaths(
  workdir: string,
  env: Record<string, string | undefined>,
  abortSignal?: AbortSignal
): Promise<string[]> {
  try {
    return piGitLines(
      await piGitOrThrow(
        workdir,
        env,
        ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "--diff-filter=U"],
        abortSignal
      )
    );
  } catch {
    return [];
  }
}

async function piMarkerPaths(
  workdir: string,
  env: Record<string, string | undefined>,
  abortSignal?: AbortSignal
): Promise<string[]> {
  try {
    return piGitLines(await piGitOrThrow(workdir, env, ["grep", "-l", "^<<<<<<<"], abortSignal));
  } catch {
    return [];
  }
}

export async function piAbortMerge(
  workdir: string,
  env: Record<string, string | undefined>,
  abortSignal?: AbortSignal
): Promise<void> {
  try {
    await piGitOrThrow(workdir, env, ["merge", "--abort"], abortSignal);
  } catch {
    // No merge in progress or abort unsupported: leave the tree as-is.
  }
}

export async function piResolveConflictDefaultBranch(opts: {
  defaultBranch?: string;
  owner: string;
  repo: string;
  api: Pick<IssueApi, "getRepo">;
}): Promise<string> {
  if (opts.defaultBranch?.trim()) return opts.defaultBranch.trim();
  const repo = await opts.api.getRepo(opts.owner, opts.repo);
  const fallback = repo.default_branch?.trim();
  if (!fallback) throw new EngineFailedError("pi conflict needs a default branch", false);
  return fallback;
}

/**
 * Fetch the default branch, then run `merge --no-ff --no-commit` so the
 * session sees real conflict markers. A clean merge (or an already-merged
 * base) aborts back to a clean tree and reports `up-to-date`; a real
 * conflict stays in the worktree for the session to resolve.
 */
export async function startPiConflictMerge(opts: {
  workdir: string;
  env: Record<string, string | undefined>;
  defaultBranch: string;
  log: (message: string) => void;
  abortSignal?: AbortSignal;
  credentials?: PiParentGitCredentials;
}): Promise<{ status: "up-to-date" | "conflicted"; headSha: string; baseSha: string }> {
  const { workdir, env, defaultBranch, log, abortSignal, credentials } = opts;
  const originDefault = `origin/${defaultBranch}`;
  // `git merge` (even `--no-commit`) requires a committer identity and
  // fails with exit 128 when neither the repo, the config, nor the env
  // provides one. Plain CI runners have none, so fall back exactly as the
  // legacy conflict commit does instead of depending on ambient identity.
  const mergeEnv: Record<string, string | undefined> = {
    ...env,
    GIT_AUTHOR_NAME: env.GIT_AUTHOR_NAME ?? forgeCommitterName(),
    GIT_AUTHOR_EMAIL: env.GIT_AUTHOR_EMAIL ?? forgeCommitterEmail(),
    GIT_COMMITTER_NAME: env.GIT_COMMITTER_NAME ?? forgeCommitterName(),
    GIT_COMMITTER_EMAIL: env.GIT_COMMITTER_EMAIL ?? forgeCommitterEmail(),
  };
  await piGitOrThrow(
    workdir,
    mergeEnv,
    ["fetch", "origin", `+refs/heads/${defaultBranch}:refs/remotes/${originDefault}`],
    abortSignal,
    credentials
  );
  const headSha = (await piGitOrThrow(workdir, mergeEnv, ["rev-parse", "HEAD"], abortSignal)).trim();
  const baseSha = (await piGitOrThrow(workdir, mergeEnv, ["rev-parse", originDefault], abortSignal)).trim();
  if (await piIsAncestor(workdir, mergeEnv, originDefault, "HEAD", abortSignal)) {
    return { status: "up-to-date", headSha, baseSha };
  }
  try {
    await piGitOrThrow(workdir, mergeEnv, ["merge", "--no-ff", "--no-commit", originDefault], abortSignal);
  } catch (err) {
    const unmerged = await piUnmergedPaths(workdir, mergeEnv, abortSignal);
    if (unmerged.length === 0) throw err;
    log(`pi conflict merge started: ${unmerged.length} conflicted path(s)`);
    return { status: "conflicted", headSha, baseSha };
  }
  // Clean merge with no conflicts: nothing for the session to resolve.
  await piAbortMerge(workdir, env, abortSignal);
  log(`pi conflict merge of ${defaultBranch} is clean; nothing to resolve`);
  return { status: "up-to-date", headSha, baseSha };
}

/**
 * Verify the session's resolution before the parent commits: no conflict
 * markers may remain. The resolution is staged first, because a resolved
 * file still carries unmerged index entries until `git add` runs; staged
 * leftovers fail the check below instead of being committed.
 */
export async function checkPiConflictPreCommit(opts: {
  workdir: string;
  env: Record<string, string | undefined>;
  defaultBranch: string;
  abortSignal?: AbortSignal;
  credentials?: PiParentGitCredentials;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { workdir, env, defaultBranch, abortSignal, credentials } = opts;
  const originDefault = `origin/${defaultBranch}`;
  try {
    await piGitOrThrow(
      workdir,
      env,
      ["fetch", "origin", `+refs/heads/${defaultBranch}:refs/remotes/${originDefault}`],
      abortSignal,
      credentials
    );
  } catch (err) {
    if (isPiGitCredentialFailure(err)) throw err;
    // The checks below fail closed when the fetch fails.
  }
  const markers = await piMarkerPaths(workdir, env, abortSignal);
  if (markers.length > 0) {
    return {
      ok: false,
      reason: `pi conflict unresolved: conflict markers remain in: ${markers.slice(0, 10).join(", ")}`,
    };
  }
  try {
    await piGitOrThrow(workdir, env, ["add", "-A"], abortSignal);
  } catch {
    // The unmerged check below fails closed when staging fails.
  }
  const unmerged = await piUnmergedPaths(workdir, env, abortSignal);
  if (unmerged.length > 0) {
    return { ok: false, reason: `pi conflict unresolved: unmerged paths remain: ${unmerged.slice(0, 10).join(", ")}` };
  }
  return { ok: true };
}

/**
 * Verify the committed (or clean) tree before any push.
 *
 * When `pinnedBaseSha` is set the resolution is validated against the
 * base pinned at attempt start: the pinned base must be an ancestor of
 * HEAD plus no markers may remain. A target advance after the pin does not
 * invalidate a genuine resolution; the caller catches up to the newest base
 * through the guarded path instead. Without a pin the live tracking ref is
 * used (legacy behavior for callers that never pinned). A clean tree whose
 * pinned base is still unmerged (for example after a session-side
 * `merge --abort`) fails here instead of settling `up-to-date`.
 */
export async function checkPiConflictCommitted(opts: {
  workdir: string;
  env: Record<string, string | undefined>;
  defaultBranch: string;
  pinnedBaseSha?: string;
  abortSignal?: AbortSignal;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { workdir, env, defaultBranch, pinnedBaseSha, abortSignal } = opts;
  const originDefault = `origin/${defaultBranch}`;
  const ancestorRef = pinnedBaseSha?.trim() ? pinnedBaseSha.trim() : originDefault;
  if (!(await piIsAncestor(workdir, env, ancestorRef, "HEAD", abortSignal))) {
    if (pinnedBaseSha?.trim()) {
      return { ok: false, reason: `pi conflict unresolved: pinned base ${defaultBranch} is not an ancestor of HEAD` };
    }
    return { ok: false, reason: `pi conflict unresolved: base ${defaultBranch} is not an ancestor of HEAD` };
  }
  const markers = await piMarkerPaths(workdir, env, abortSignal);
  if (markers.length > 0) {
    return {
      ok: false,
      reason: `pi conflict unresolved: conflict markers remain in: ${markers.slice(0, 10).join(", ")}`,
    };
  }
  const unmerged = await piUnmergedPaths(workdir, env, abortSignal);
  if (unmerged.length > 0) {
    return { ok: false, reason: `pi conflict unresolved: unmerged paths remain: ${unmerged.slice(0, 10).join(", ")}` };
  }
  return { ok: true };
}
