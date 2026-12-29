/**
 * Pi repository `setup` for implement, follow-up and conflict (jumi#1235).
 *
 * Shared GitHub/Gitea Pi worker path runs the repository's own `setup`
 * once per admitted implement, ordinary follow-up or conflict, after the existing
 * skip gates and before the first Pi session, independently of `verify`.
 * Same default-branch selection, kind filtering, timeout/cap, worktree
 * cleanup, prompt block and failure policy as legacy (`runRepoSetupForKind`),
 * except that cleanup unable to establish a safe checkout fails under either
 * policy. Parent status/reset/clean/recheck use the shared credential-free
 * parent Git policy (`runPiParentGit`).
 *
 * The command runs via the helper's `runScript` seam using the existing Pi
 * verify-child confinement and credential-free environment
 * (`preparePiVerifyChild`): job-private build state, Landlock domain, `sh
 * -e`, no forge/provider credentials, no authenticated Git proxy. The
 * writable HOME and scratch are initialized before the command so the child
 * sees the same scratch HOME as the session. Authenticated Git and
 * publication stay in the parent; the helper is called without a forge
 * token so a bare worker call never starts the legacy write-capable proxy.
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CI_LOG_FILE } from "./ci.ts";
import { EngineFailedError } from "./engine.ts";
import { PR_DESCRIPTION_FILE } from "./implement.ts";
import { preparePiVerifyChild } from "./pi_build_env.ts";
import { piParentGitReadOnlyEnv, runPiParentGit } from "./pi_parent_git.ts";
import { assertPiWorkerSandboxAvailable, type PiWorkerSandboxProbe } from "./pi_worker.ts";
import { type RepoSetupRunScript, runRepoSetupForKind } from "./repo_setup.ts";
import { ensureSandboxedShellHome } from "./review_sandbox.ts";
import type { GitRunner } from "./workspace.ts";

export interface PiRepoSetupOptions {
  api: { getRepoFile?: unknown; getRepo?: unknown };
  owner: string;
  repo: string;
  kind: "implement" | "follow-up" | "conflict";
  workdir: string;
  defaultBranch?: string;
  giteaUrl: string;
  botUsername: string;
  log: (message: string) => void;
  /** Kept for caller compatibility; cleanup always uses the credential-free parent Git env. */
  gitEnv?: Record<string, string | undefined>;
  /** Deployer maximum for `setup` runs. Unset falls back to the env default. */
  timeoutMaxMs?: number;
  sandboxProbe: PiWorkerSandboxProbe;
  /** Injectable setup script runner (tests stub the shell). Receives the credential-free Pi env. */
  runScript?: RepoSetupRunScript;
  /** Injectable parent Git runner (tests record/fail status/reset/clean). */
  git?: GitRunner;
}

/** Parent-staged files setup must not see as dirty; restored afterwards. */
function piSetupStashPaths(workdir: string): string[] {
  return [join(workdir, PR_DESCRIPTION_FILE), join(workdir, "JUMI_FEEDBACK.md"), join(workdir, CI_LOG_FILE)];
}

async function stashParentStaged(workdir: string): Promise<Array<{ path: string; content: string }>> {
  const stashed: Array<{ path: string; content: string }> = [];
  for (const path of piSetupStashPaths(workdir)) {
    try {
      const content = await readFile(path, "utf8");
      stashed.push({ path, content });
      await rm(path, { force: true });
    } catch {
      // Missing is the common case; leave it missing.
    }
  }
  return stashed;
}

async function restoreParentStaged(stashed: Array<{ path: string; content: string }>): Promise<void> {
  for (const { path, content } of stashed) {
    try {
      await writeFile(path, content, "utf8");
    } catch {
      // Best effort: the checkout still cleans up via the caller.
    }
  }
}

/**
 * Run the repository setup once for a Pi implement/follow-up/conflict job. Never
 * throws for a setup outcome (the failure policy decides); throws only for
 * input-delivery failures (scratch/sandbox) like the session would.
 */
export async function runPiRepoSetupForWorker(
  opts: PiRepoSetupOptions
): Promise<{ ran: boolean; promptBlock?: string; failureReason?: string }> {
  const shellHome = join(opts.workdir, ".jumi-tmp", "pi-shell-home");
  const scratchDir = join(opts.workdir, ".jumi-tmp", "scratch");
  try {
    await mkdir(scratchDir, { recursive: true });
    await mkdir(shellHome, { recursive: true });
    await ensureSandboxedShellHome(scratchDir);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new EngineFailedError(`pi worker refused: cannot create shell scratch dirs: ${message}`, false);
  }
  assertPiWorkerSandboxAvailable(opts.sandboxProbe);

  const piVerify = await preparePiVerifyChild({
    workdir: opts.workdir,
    scratchDir,
    shellHome,
    logger: opts.log,
  });
  const verifyEnv = piVerify.verifyEnv;
  const productionRun = piVerify.runScript;
  const effectiveRunScript: RepoSetupRunScript = async ({ workdir, run, timeoutMs }) =>
    (opts.runScript ?? productionRun)({ workdir, run, timeoutMs, env: verifyEnv });

  const localGitEnv = piParentGitReadOnlyEnv({ ...process.env, ...(opts.gitEnv ?? {}) });
  const git: GitRunner =
    opts.git ??
    ((args, runOpts) =>
      runPiParentGit(args, {
        cwd: runOpts.cwd,
        env: localGitEnv,
        ...(runOpts.signal ? { signal: runOpts.signal } : {}),
      }));

  const stashed = await stashParentStaged(opts.workdir);
  try {
    return await runRepoSetupForKind({
      api: opts.api as never,
      kind: opts.kind,
      workdir: opts.workdir,
      ...(opts.defaultBranch !== undefined ? { defaultBranch: opts.defaultBranch } : {}),
      auth: {
        giteaUrl: opts.giteaUrl,
        username: opts.botUsername,
        token: "",
        authorName: "jumi",
        authorEmail: "jumi@localhost",
      },
      owner: opts.owner,
      repo: opts.repo,
      home: shellHome,
      ...(opts.timeoutMaxMs !== undefined ? { timeoutMaxMs: opts.timeoutMaxMs } : {}),
      log: opts.log,
      git,
      gitEnv: localGitEnv,
      runScript: effectiveRunScript,
      failOnUnsafeCleanup: true,
    });
  } finally {
    await restoreParentStaged(stashed);
  }
}
