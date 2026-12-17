/**
 * Clean in-place handoff between Pi worker routes after an interrupted
 * attempt (jumi#1364). Split from `pi_jobs_provenance.ts` for the file-size
 * ratchet so the handoff pin, staged-input capture and scratch cleanup stay
 * together.
 */

import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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

/**
 * Capture the parent-staged inputs present before the first route attempt.
 * An existing input that cannot be read is a capture failure (`undefined`),
 * never a silent omission: clean handoff must not confirm a tree it cannot
 * restore. Verified-absent candidates are returned so a route-created file
 * (including `.jumi-tmp/pi-task.md` on a PR-only job) is removed on reset.
 */
async function capturePiHopInputs(
  workdir: string
): Promise<{ staged: PiHopStagedInput[]; absent: string[] } | undefined> {
  const staged: PiHopStagedInput[] = [];
  const absent: string[] = [];
  for (const path of piHopInputPaths(workdir)) {
    try {
      await lstat(path);
    } catch (err) {
      if (isMissingError(err)) {
        absent.push(path);
        continue;
      }
      return undefined;
    }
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

async function restorePiHopBaselineInputs(baseline: PiHopBaseline): Promise<boolean> {
  for (const path of baseline.absentInputs) {
    try {
      await rm(path, { recursive: true, force: true });
      try {
        await lstat(path);
        return false;
      } catch (err) {
        if (!isMissingError(err)) return false;
      }
    } catch {
      return false;
    }
  }
  for (const input of baseline.stagedInputs) {
    try {
      await mkdir(dirname(input.path), { recursive: true });
      await writeFile(input.path, input.content, "utf8");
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
  baseline?: PiHopBaseline | readonly PiHopStagedInput[]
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
    await rm(join(workdir, ".jumi-tmp", "scratch"), { recursive: true, force: true });
    if (!(await restorePiHopBaselineInputs(pinned))) return false;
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
  return confirmClean();
}
