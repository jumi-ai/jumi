/**
 * Git-only catch-up for pinned Pi conflict resolutions (jumi#1096).
 *
 * Split from `pi_jobs.ts` for the file-size ratchet: the publish path
 * validates against the pinned base, then catches up to the newest target
 * here. A clean newer base merges without losing the resolution; a
 * conflicting or unreadable base reports `base-moved` so the stale attempt
 * never pushes partial work and the tick durably schedules a fresh attempt
 * on the newest observed pair.
 */

import type { PiAttemptStamp } from "./pi_attempt.ts";
import { checkPiConflictCommitted, piAbortMerge, piCommitAll } from "./pi_conflict_merge.ts";
import {
  decidePiConflictBaseMovedRetry,
  PI_CONFLICT_BASE_MOVED_MAX_ATTEMPTS,
  PiConflictBaseMovedError,
  piConflictBaseMovedExhaustedReason,
  piConflictBaseMovedMessage,
} from "./pi_conflict_retry.ts";
import { isPiGitCredentialFailure, type PiParentGitCredentials } from "./pi_git_credentials.ts";
import { runPiParentGit } from "./pi_parent_git.ts";
import { effectivePiRetryError } from "./pi_pool_hold.ts";

function piLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

async function piGit(
  workdir: string,
  env: Record<string, string | undefined>,
  args: string[],
  abortSignal?: AbortSignal,
  credentials?: PiParentGitCredentials
): Promise<string> {
  // The `file://` test hatch lives in the shared wrapper now (jumi#1143).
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
    await piGit(workdir, env, ["merge-base", "--is-ancestor", ancestorRef, headRef], abortSignal);
    return true;
  } catch {
    return false;
  }
}

async function piUnmerged(
  workdir: string,
  env: Record<string, string | undefined>,
  abortSignal?: AbortSignal
): Promise<string[]> {
  try {
    return piLines(
      await piGit(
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

/** Latest target observation. `fetchOk` false is not proof of an unchanged base. */
export interface PiConflictLatestBase {
  baseSha: string | undefined;
  fetchOk: boolean;
}

export async function readPiConflictLatestBase(opts: {
  workdir: string;
  env: Record<string, string | undefined>;
  defaultBranch: string;
  abortSignal?: AbortSignal;
  credentials?: PiParentGitCredentials;
}): Promise<PiConflictLatestBase> {
  const { workdir, env, defaultBranch, abortSignal, credentials } = opts;
  const originDefault = `origin/${defaultBranch}`;
  let fetchOk = true;
  try {
    await piGit(
      workdir,
      env,
      ["fetch", "origin", `+refs/heads/${defaultBranch}:refs/remotes/${originDefault}`],
      abortSignal,
      credentials
    );
  } catch (err) {
    if (isPiGitCredentialFailure(err)) throw err;
    fetchOk = false;
  }
  try {
    const baseSha = (await piGit(workdir, env, ["rev-parse", originDefault], abortSignal)).trim();
    if (!baseSha) return { baseSha: undefined, fetchOk: false };
    return { baseSha, fetchOk };
  } catch {
    return { baseSha: undefined, fetchOk: false };
  }
}

export type PiConflictCatchUpAttempt =
  | { status: "already-current"; latestBaseSha: string }
  | { status: "needs-commit"; latestBaseSha: string }
  | { status: "conflicted"; latestBaseSha: string; paths: string[] };

/**
 * Git-only catch-up of a validated pinned resolution onto the newest base.
 * A clean merge stays in the worktree for the caller to commit through the
 * guarded path; a conflicting merge is aborted and reported so the stale
 * attempt never pushes partial work.
 */
export async function attemptPiConflictCatchUp(opts: {
  workdir: string;
  env: Record<string, string | undefined>;
  latestBaseSha: string;
  abortSignal?: AbortSignal;
}): Promise<PiConflictCatchUpAttempt> {
  const { workdir, env, latestBaseSha, abortSignal } = opts;
  const latest = latestBaseSha.trim();
  if (await piIsAncestor(workdir, env, latest, "HEAD", abortSignal)) {
    return { status: "already-current", latestBaseSha: latest };
  }
  try {
    await piGit(workdir, env, ["merge", "--no-ff", "--no-commit", latest], abortSignal);
  } catch {
    const unmerged = await piUnmerged(workdir, env, abortSignal);
    await piAbortMerge(workdir, env, abortSignal);
    if (unmerged.length === 0) return { status: "conflicted", latestBaseSha: latest, paths: [] };
    return { status: "conflicted", latestBaseSha: latest, paths: unmerged };
  }
  const unmerged = await piUnmerged(workdir, env, abortSignal);
  if (unmerged.length > 0) {
    await piAbortMerge(workdir, env, abortSignal);
    return { status: "conflicted", latestBaseSha: latest, paths: unmerged };
  }
  return { status: "needs-commit", latestBaseSha: latest };
}

/** Git-only catch-up budget: how many freshest-base merges one attempt chases. */
const PI_CONFLICT_CATCHUP_MAX_REFRESHES = 3;

type PiConflictCatchUpOutcome =
  { status: "ok" } | { status: "base-moved"; latestBaseSha?: string; pinnedBaseSha?: string; readFailed?: boolean };

/**
 * Publish-time catch-up for a pinned-validated resolution. Never pushes
 * partial work: a clean newer base is merged and committed on top of the
 * validated resolution, a conflicting/unreadable/ever-moving base reports
 * `base-moved` for a durable fresh attempt on the newest pair.
 */
async function catchUpPiConflictToLatestBase(opts: {
  workdir: string;
  env: Record<string, string | undefined>;
  defaultBranch: string;
  pinnedBaseSha?: string;
  commitMessage: string;
  author: { name: string; email: string };
  log: (message: string) => void;
  abortSignal?: AbortSignal;
  credentials?: PiParentGitCredentials;
}): Promise<PiConflictCatchUpOutcome> {
  const { workdir, env, defaultBranch, commitMessage, author, log, abortSignal, credentials } = opts;
  let pinned = opts.pinnedBaseSha?.trim() || "";
  for (let refresh = 0; refresh <= PI_CONFLICT_CATCHUP_MAX_REFRESHES; refresh += 1) {
    const latest = await readPiConflictLatestBase({
      workdir,
      env,
      defaultBranch,
      ...(credentials ? { credentials } : {}),
      ...(abortSignal ? { abortSignal } : {}),
    });
    if (!latest.baseSha || !latest.fetchOk) {
      return {
        status: "base-moved",
        latestBaseSha: undefined,
        ...(pinned ? { pinnedBaseSha: pinned } : {}),
        readFailed: true,
      };
    }
    const newest = latest.baseSha.trim();
    if (!pinned) pinned = newest;
    if (newest === pinned) return { status: "ok" };
    const attempt = await attemptPiConflictCatchUp({
      workdir,
      env,
      latestBaseSha: newest,
      ...(abortSignal ? { abortSignal } : {}),
    });
    if (attempt.status === "already-current") return { status: "ok" };
    if (attempt.status === "conflicted") {
      log(
        `pi conflict base moved: base ${defaultBranch} advanced to ${newest.slice(0, 12)} and conflicts with the validated resolution; scheduling a fresh attempt`
      );
      return { status: "base-moved", latestBaseSha: newest, pinnedBaseSha: pinned };
    }
    const committed = await piCommitAll(workdir, env, commitMessage, author, abortSignal, credentials);
    if (!committed) continue;
    const rechecked = await checkPiConflictCommitted({
      workdir,
      env,
      defaultBranch,
      pinnedBaseSha: newest,
      ...(abortSignal ? { abortSignal } : {}),
    });
    if (!rechecked.ok) {
      await piAbortMerge(workdir, env, abortSignal);
      return { status: "base-moved", latestBaseSha: newest, pinnedBaseSha: pinned };
    }
    pinned = newest;
    if (refresh >= PI_CONFLICT_CATCHUP_MAX_REFRESHES) {
      const latestAgain = await readPiConflictLatestBase({
        workdir,
        env,
        defaultBranch,
        ...(credentials ? { credentials } : {}),
        ...(abortSignal ? { abortSignal } : {}),
      });
      if (latestAgain.baseSha && latestAgain.fetchOk && latestAgain.baseSha.trim() !== pinned) {
        return { status: "base-moved", latestBaseSha: latestAgain.baseSha.trim(), pinnedBaseSha: pinned };
      }
      return { status: "ok" };
    }
  }
  const latest = await readPiConflictLatestBase({
    workdir,
    env,
    defaultBranch,
    ...(credentials ? { credentials } : {}),
    ...(abortSignal ? { abortSignal } : {}),
  });
  if (!latest.baseSha || !latest.fetchOk) {
    return {
      status: "base-moved",
      latestBaseSha: undefined,
      ...(pinned ? { pinnedBaseSha: pinned } : {}),
      readFailed: true,
    };
  }
  if (pinned && latest.baseSha.trim() === pinned) {
    return { status: "ok" };
  }
  return {
    status: "base-moved",
    latestBaseSha: latest.baseSha.trim(),
    ...(pinned ? { pinnedBaseSha: pinned } : {}),
  };
}

interface PiConflictBaseMovedSettlement {
  savePi: (result: { kind: "error"; error: string; piAttempt: PiAttemptStamp }) => Promise<void>;
  stamp: PiAttemptStamp;
  log: (message: string) => void;
  prevError?: string | null;
  nowMs: () => number;
}

/**
 * Distinct `base moved` settlement: never publishes partial work. On budget
 * it throws `PiConflictBaseMovedError` so the tick durably requeues the
 * same row; after exhaustion it saves the distinct reason with the operator
 * action and returns a terminal skip for the board.
 */
async function settlePiConflictBaseMoved(
  settlement: PiConflictBaseMovedSettlement,
  opts: {
    defaultBranch: string;
    pinnedBaseSha: string;
    latestBaseSha?: string;
    readFailed?: boolean;
  }
): Promise<{ status: "skipped"; reason: string } | undefined> {
  const readFailed = opts.readFailed === true;
  const observed = opts.latestBaseSha?.trim() || undefined;
  const newest = observed || opts.pinnedBaseSha.trim();
  const message = readFailed
    ? `pi conflict base moved: base ${opts.defaultBranch} could not be read after the validated resolution (pinned ${opts.pinnedBaseSha.slice(0, 12)}); nothing partial was pushed`
    : piConflictBaseMovedMessage({
        defaultBranch: opts.defaultBranch,
        pinnedBaseSha: opts.pinnedBaseSha,
        latestBaseSha: newest,
      });
  const decision = decidePiConflictBaseMovedRetry(
    effectivePiRetryError(settlement.prevError) ?? null,
    settlement.nowMs(),
    readFailed ? observed : newest
  );
  if (decision.action === "requeue") {
    settlement.log(
      `${message}; retry ${decision.count}/${PI_CONFLICT_BASE_MOVED_MAX_ATTEMPTS} in ${decision.backoffMs}ms`
    );
    throw new PiConflictBaseMovedError(message, decision, {
      ...(readFailed ? (observed ? { latestBaseSha: observed } : {}) : { latestBaseSha: newest }),
      pinnedBaseSha: opts.pinnedBaseSha.trim(),
      piAttempt: settlement.stamp,
    });
  }
  const exhausted = readFailed
    ? `pi conflict base moved: base ${opts.defaultBranch} could not be read after the validated resolution (pinned ${opts.pinnedBaseSha.slice(0, 12)}) beyond the retry budget (${PI_CONFLICT_BASE_MOVED_MAX_ATTEMPTS} attempts); run a stuck kick or requeue from the board to retry`
    : piConflictBaseMovedExhaustedReason({
        defaultBranch: opts.defaultBranch,
        attempts: PI_CONFLICT_BASE_MOVED_MAX_ATTEMPTS,
        ...(newest ? { latestBaseSha: newest } : {}),
      });
  await settlement.savePi({ kind: "error", error: exhausted, piAttempt: settlement.stamp });
  return { status: "skipped", reason: exhausted };
}

/** Shared publish-time validation for conflict jobs (keeps `pi_jobs.ts` small). */
export interface PiConflictPublishCheck {
  workdir: string;
  env: Record<string, string | undefined>;
  defaultBranch: string;
  pinnedBaseSha?: string;
  abortSignal?: AbortSignal;
  credentials?: PiParentGitCredentials;
  settlement: PiConflictBaseMovedSettlement;
}

/** No-change path: the pin must validate and the newest base must be merged. */
export async function checkPiConflictNoChanges(
  check: PiConflictPublishCheck,
  saveError: (reason: string) => Promise<void>
): Promise<{ status: "skipped"; reason: string } | undefined> {
  const { workdir, env, defaultBranch, pinnedBaseSha, abortSignal, credentials, settlement } = check;
  const checked = await checkPiConflictCommitted({
    workdir,
    env,
    defaultBranch,
    ...(pinnedBaseSha ? { pinnedBaseSha } : {}),
    ...(abortSignal ? { abortSignal } : {}),
  });
  if (!checked.ok) {
    await piAbortMerge(workdir, env, abortSignal);
    await saveError(checked.reason);
    return { status: "skipped", reason: checked.reason };
  }
  const latest = await readPiConflictLatestBase({
    workdir,
    env,
    defaultBranch,
    ...(credentials ? { credentials } : {}),
    ...(abortSignal ? { abortSignal } : {}),
  });
  if (latest.baseSha && latest.fetchOk) {
    const pinned = (pinnedBaseSha ?? latest.baseSha).trim();
    if (latest.baseSha.trim() !== pinned) {
      return settlePiConflictBaseMoved(settlement, {
        defaultBranch,
        pinnedBaseSha: pinned,
        latestBaseSha: latest.baseSha.trim(),
      });
    }
    return undefined;
  }
  if (pinnedBaseSha) {
    return settlePiConflictBaseMoved(settlement, {
      defaultBranch,
      pinnedBaseSha: pinnedBaseSha.trim(),
      latestBaseSha: undefined,
      readFailed: true,
    });
  }
  return undefined;
}

/** Dirty path: validate the pin, then Git-only catch up to the newest base. */
export async function checkAndCatchUpPiConflict(
  check: PiConflictPublishCheck & {
    commitMessage: string;
    author: { name: string; email: string };
  },
  saveError: (reason: string) => Promise<void>
): Promise<{ status: "skipped"; reason: string } | undefined> {
  const { workdir, env, defaultBranch, pinnedBaseSha, abortSignal, credentials, settlement } = check;
  const checked = await checkPiConflictCommitted({
    workdir,
    env,
    defaultBranch,
    ...(pinnedBaseSha ? { pinnedBaseSha } : {}),
    ...(abortSignal ? { abortSignal } : {}),
  });
  if (!checked.ok) {
    await saveError(checked.reason);
    return { status: "skipped", reason: checked.reason };
  }
  const caughtUp = await catchUpPiConflictToLatestBase({
    workdir,
    env,
    defaultBranch,
    pinnedBaseSha: pinnedBaseSha?.trim(),
    commitMessage: check.commitMessage,
    author: check.author,
    log: settlement.log,
    ...(credentials ? { credentials } : {}),
    ...(abortSignal ? { abortSignal } : {}),
  });
  if (caughtUp.status !== "base-moved") return undefined;
  return settlePiConflictBaseMoved(settlement, {
    defaultBranch,
    pinnedBaseSha: (pinnedBaseSha ?? caughtUp.pinnedBaseSha ?? caughtUp.latestBaseSha ?? "").trim() || "unknown",
    latestBaseSha: caughtUp.latestBaseSha,
    readFailed: caughtUp.readFailed === true,
  });
}
