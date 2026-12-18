/**
 * Clean in-place handoff between Pi worker routes after an interrupted
 * attempt (jumi#1364). Split from `pi_jobs_provenance.ts` for the file-size
 * ratchet so the handoff pin, staged-input capture and scratch cleanup stay
 * together.
 */

import { lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { startPiConflictMerge } from "./pi_conflict_merge.ts";
import { piParentGitReadOnlyEnv, runPiParentGit } from "./pi_parent_git.ts";
import { piSnapshotWorktreeStatus } from "./pi_provenance.ts";
import { PI_WORKER_TASK_FILE } from "./pi_task_brief.ts";
import { JUMI_SENTINEL_FILES } from "./sentinels.ts";

type PiHopStagedInput = { path: string; content: string };

export interface PiHopBaseline {
  headSha: string;
  branch: string | null;
  stagedInputs: PiHopStagedInput[];
  absentInputs: string[];
}

type PiHopSnapshot = { before: string | undefined; after: string | undefined };

function isMissingError(err: unknown): boolean {
  return (err as { code?: string } | null | undefined)?.code === "ENOENT";
}

function piHopInputPaths(workdir: string): string[] {
  return [...JUMI_SENTINEL_FILES, PI_WORKER_TASK_FILE].map((name) => join(workdir, name));
}

async function piHopRealWorkdir(workdir: string): Promise<string | undefined> {
  try {
    const real = await realpath(workdir);
    return (await lstat(real)).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

function piHopRelativeParts(workdir: string, path: string): string[] | undefined {
  const rel = relative(resolve(workdir), resolve(path));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  const parts = rel.split(sep);
  return parts.some((part) => !part || part === "." || part === "..") ? undefined : parts;
}

/**
 * Walk a directory below the workdir without following a link. `inspect`
 * only reports; `sanitize` unlinks a non-directory in a directory position
 * and reports `absent`; `create` also recreates the real directory chain.
 */
async function piHopDirState(
  workdir: string,
  relDir: string,
  mode: "inspect" | "sanitize" | "create"
): Promise<"ok" | "absent" | "unsafe"> {
  const root = await piHopRealWorkdir(workdir);
  if (!root) return "unsafe";
  if (relDir === "") return "ok";
  if (relDir.startsWith("..") || isAbsolute(relDir)) return "unsafe";
  const parts = relDir.split(sep);
  if (parts.some((part) => !part || part === "." || part === "..")) return "unsafe";
  let cur = root;
  for (const part of parts) {
    const next = join(cur, part);
    let info: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
      info = await lstat(next);
    } catch (err) {
      if (!isMissingError(err)) return "unsafe";
    }
    if (info && !info.isDirectory()) {
      if (mode === "inspect") return "unsafe";
      try {
        // A symlink is unlinked, never followed; a file or directory in a
        // directory position is removed before recreating the real dir.
        await rm(next, { recursive: true, force: true });
      } catch {
        return "unsafe";
      }
      info = undefined;
    }
    if (!info) {
      if (mode !== "create") return "absent";
      try {
        await mkdir(next);
        info = await lstat(next);
      } catch {
        return "unsafe";
      }
    }
    if (!info.isDirectory()) return "unsafe";
    try {
      if ((await realpath(next)) !== next) return "unsafe";
    } catch {
      return "unsafe";
    }
    cur = next;
  }
  return "ok";
}

async function preparePiHopParent(workdir: string, path: string, create: boolean): Promise<"ok" | "absent" | "unsafe"> {
  const parts = piHopRelativeParts(workdir, path);
  if (!parts) return "unsafe";
  parts.pop();
  return piHopDirState(workdir, parts.join(sep), create ? "create" : "sanitize");
}

async function removePiHopPath(path: string, recursive: boolean): Promise<boolean> {
  try {
    await rm(path, { ...(recursive ? { recursive: true } : {}), force: true });
    try {
      await lstat(path);
      return false;
    } catch (err) {
      return isMissingError(err);
    }
  } catch {
    return false;
  }
}

/**
 * Capture the parent-staged inputs present before the first route attempt.
 * An existing input that cannot be read, is not a regular file (a symlink
 * or directory cannot be restored without following it), or has a symlinked
 * parent directory is a capture failure (`undefined`), never a silent
 * omission: clean handoff must not confirm a tree it cannot restore. Verified
 * absent candidates are returned so a route-created file (including
 * `.jumi-tmp/pi-task.md` on a PR-only job) is removed on reset.
 */
async function capturePiHopInputs(
  workdir: string
): Promise<{ staged: PiHopStagedInput[]; absent: string[] } | undefined> {
  const staged: PiHopStagedInput[] = [];
  const absent: string[] = [];
  for (const path of piHopInputPaths(workdir)) {
    const parts = piHopRelativeParts(workdir, path);
    if (!parts) return undefined;
    parts.pop();
    const dirState = await piHopDirState(workdir, parts.join(sep), "inspect");
    if (dirState === "unsafe") return undefined;
    if (dirState === "absent") {
      absent.push(path);
      continue;
    }
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(path);
    } catch (err) {
      if (isMissingError(err)) {
        absent.push(path);
        continue;
      }
      return undefined;
    }
    if (!info.isFile()) return undefined;
    try {
      staged.push({ path, content: await readFile(path, "utf8") });
    } catch {
      return undefined;
    }
  }
  return { staged, absent };
}

/** Present parent-staged inputs (sentinels plus the worker task snapshot). */
export async function capturePiHopStagedInputs(workdir: string): Promise<PiHopStagedInput[]> {
  return (await capturePiHopInputs(workdir))?.staged ?? [];
}

/**
 * Pin the pre-attempt HEAD (and checked-out branch) plus the parent-staged
 * inputs. Returns `undefined` when any of it cannot be captured; the caller
 * then skips the in-place hop and retries on a fresh checkout.
 */
export async function capturePiHopBaseline(
  workdir: string,
  env: Record<string, string | undefined> = process.env
): Promise<PiHopBaseline | undefined> {
  const gitEnv = piParentGitReadOnlyEnv(env);
  let headSha: string;
  try {
    headSha = (await runPiParentGit(["rev-parse", "--verify", "HEAD"], { cwd: workdir, env: gitEnv })).trim();
  } catch {
    return undefined;
  }
  if (!/^[0-9a-f]{40,64}$/i.test(headSha)) return undefined;
  let branch: string | null = null;
  try {
    const ref = (
      await runPiParentGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: workdir, env: gitEnv })
    ).trim();
    if (ref) branch = ref;
  } catch {
    branch = null;
  }
  const captured = await capturePiHopInputs(workdir);
  if (!captured) return undefined;
  return { headSha, branch, stagedInputs: captured.staged, absentInputs: captured.absent };
}

async function restorePiHopBaselineInputs(workdir: string, baseline: PiHopBaseline): Promise<boolean> {
  for (const path of baseline.absentInputs) {
    const parent = await preparePiHopParent(workdir, path, false);
    if (parent === "unsafe") return false;
    // A missing (or sanitized-away symlink) parent means the absent input
    // itself cannot exist; nothing to remove.
    if (parent === "absent") continue;
    if (!(await removePiHopPath(path, true))) return false;
  }
  for (const input of baseline.stagedInputs) {
    if ((await preparePiHopParent(workdir, input.path, true)) !== "ok") return false;
    try {
      const existing = await lstat(input.path).catch((err) => {
        if (isMissingError(err)) return undefined;
        throw err;
      });
      if (existing?.isDirectory()) return false;
      if (existing) {
        // Unlink any symlink or other non-regular worker artifact before
        // creating the fresh file; `writeFile` below never follows a link.
        if (!(await removePiHopPath(input.path, false))) return false;
      }
      await writeFile(input.path, input.content, { encoding: "utf8", flag: "wx" });
      if (!(await lstat(input.path)).isFile()) return false;
      if ((await readFile(input.path, "utf8")) !== input.content) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export async function resetPiHopWorktreeForCleanHop(
  snapshots: PiHopSnapshot[],
  workdir: string,
  env: Record<string, string>,
  seamWorkdir?: string | undefined,
  baseline?: PiHopBaseline | readonly PiHopStagedInput[],
  afterReset?: () => Promise<boolean>
): Promise<boolean> {
  const prev = snapshots.at(-1);
  const confirmClean = async (): Promise<boolean> => {
    const after = await piSnapshotWorktreeStatus(workdir);
    if (after === undefined) return false;
    const expected = prev?.before ?? "";
    if (after !== expected) return false;
    if (prev && prev.before !== undefined && prev.after !== undefined) prev.after = prev.before;
    return true;
  };
  // A caller-provided worktree is never modified. The handoff is clean only
  // when a read-only snapshot proves no repository edits exist right now.
  if (seamWorkdir !== undefined) {
    const current = await piSnapshotWorktreeStatus(workdir);
    if (current !== "") return false;
    return confirmClean();
  }
  if (!baseline) return false;
  const gitEnv = piParentGitReadOnlyEnv({ ...process.env, ...env });
  try {
    let pinned: PiHopBaseline;
    if (Array.isArray(baseline)) {
      const headSha = (await runPiParentGit(["rev-parse", "--verify", "HEAD"], { cwd: workdir, env: gitEnv })).trim();
      if (!headSha) return false;
      let branch: string | null = null;
      try {
        branch = (
          await runPiParentGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: workdir, env: gitEnv })
        ).trim();
      } catch {
        branch = null;
      }
      pinned = { headSha, branch, stagedInputs: [...baseline], absentInputs: [] };
    } else {
      pinned = baseline as PiHopBaseline;
    }
    await runPiParentGit(["reset", "--hard", pinned.headSha], { cwd: workdir, env: gitEnv });
    await runPiParentGit(["clean", "-fd", "-e", ".jumi-tmp"], { cwd: workdir, env: gitEnv });
    if (pinned.branch !== null) {
      await runPiParentGit(["checkout", "--quiet", "--force", "-B", pinned.branch, pinned.headSha], {
        cwd: workdir,
        env: gitEnv,
      });
    } else {
      await runPiParentGit(["checkout", "--quiet", "--force", "--detach", pinned.headSha], {
        cwd: workdir,
        env: gitEnv,
      });
    }
    // Sanitize `.jumi-tmp` before touching scratch or restoring inputs: route A
    // can replace it (or an input) with a symlink that would redirect the
    // parent's unconfined writes or deletes outside the checkout.
    const scratchDir = await piHopDirState(workdir, ".jumi-tmp", "sanitize");
    if (scratchDir === "unsafe") return false;
    if (scratchDir === "ok") {
      if (!(await removePiHopPath(join(workdir, ".jumi-tmp", "scratch"), true))) return false;
    }
    if (!(await restorePiHopBaselineInputs(workdir, pinned))) return false;
    const head = (await runPiParentGit(["rev-parse", "--verify", "HEAD"], { cwd: workdir, env: gitEnv })).trim();
    if (head !== pinned.headSha) return false;
    if (pinned.branch !== null) {
      const branch = (
        await runPiParentGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: workdir, env: gitEnv })
      ).trim();
      if (branch !== pinned.branch) return false;
    }
  } catch {
    return false;
  }
  if (afterReset) {
    try {
      if (!(await afterReset())) return false;
    } catch {
      return false;
    }
  }
  return confirmClean();
}

/**
 * Clean-hop hook for conflict jobs: after the reset, replay the parent-owned
 * merge so route B resolves the same conflicted state route A saw instead of
 * a silently clean tree. Returns false (fresh-checkout retry) when the replay
 * no longer conflicts, and reports the replayed pin for later validation.
 */
export function piConflictCleanHopReplay(opts: {
  workdir: string;
  env: Record<string, string | undefined>;
  defaultBranch: string;
  log: (message: string) => void;
  abortSignal?: AbortSignal;
  setPinned: (pinned: { headSha: string; baseSha: string }) => void;
}): () => Promise<boolean> {
  return async () => {
    const restarted = await startPiConflictMerge({
      workdir: opts.workdir,
      env: opts.env,
      defaultBranch: opts.defaultBranch,
      log: opts.log,
      ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    });
    if (restarted.status !== "conflicted") return false;
    opts.setPinned({ headSha: restarted.headSha, baseSha: restarted.baseSha });
    return true;
  };
}
