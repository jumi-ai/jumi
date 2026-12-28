/**
 * Pi worker checkout (split from pi_jobs for the file-size ratchet).
 *
 * Clone plus branch checkout for one Pi worker attempt: implement starts a
 * new `jumi/issue-<n>-<slug>` branch off the default branch; follow-up and
 * conflict resume the pull's head branch (same repo or fork).
 */

import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { EngineFailedError } from "./engine.ts";
import { ensureEngineScratchIgnored } from "./engine_scratch.ts";
import {
  githubPrReadWaitErrorFrom,
  isOrdinaryGithubFollowUpPrRead,
  malformedGithubPrDetailError,
} from "./github_pr_read.ts";
import { createPiParentGitCredentials, type PiParentGitCredentials } from "./pi_git_credentials.ts";
import type { PiWorkerJobOptions } from "./pi_jobs.ts";
import { PI_PARENT_GIT_EXPECTED_ORIGIN_ENV } from "./pi_parent_git.ts";
import { dueGithubPrReadRetryValidation, isDueInfraRetryMarker } from "./pi_pool_hold.ts";
import { fetchPrHeadWithCloseRecheck, PiClosedPrSkip, resolvePrHeadForPiCheckout } from "./pi_pr_close.ts";
import type { IssueApi, Pull } from "./ports.ts";
import {
  gitAuthResolverFor,
  gitConfigArgs,
  gitEnv,
  gitRemoteUrl,
  hasGitCredentials,
  runGit,
  validateCloneUrl,
} from "./workspace.ts";

/** Checked-out worktree a Pi worker session edits and the parent releases. */
export interface PiWorkerCheckout {
  branch: string;
  env: Record<string, string | undefined>;
  cleanup: () => Promise<void>;
  headSha?: string;
  /** Fresh-credential renewer for long-running GitHub App release Git. */
  gitCredentials?: PiParentGitCredentials;
}

function piBranchName(issueNumber: number, title: string): string {
  const slug =
    (title ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "task";
  return `jumi/issue-${issueNumber}-${slug}`;
}

async function piCloneRepo(opts: {
  workdir: string;
  cloneUrl: string;
  giteaUrl: string;
  username: string;
  token: string;
  logger: (message: string) => void;
  abortSignal?: AbortSignal;
}): Promise<Record<string, string | undefined>> {
  const configArgs = gitConfigArgs();
  const auth = { giteaUrl: opts.giteaUrl, username: opts.username, token: opts.token };
  const env = gitEnv(auth) as Record<string, string | undefined>;
  const run = (args: string[], cwd: string) =>
    opts.abortSignal
      ? runGit([...configArgs, ...args], { cwd, env, signal: opts.abortSignal })
      : runGit([...configArgs, ...args], { cwd, env });
  await mkdir(join(opts.workdir, ".."), { recursive: true }).catch(() => undefined);
  await rm(opts.workdir, { recursive: true, force: true });
  opts.logger(`Cloning for pi worker`);
  const remote = gitRemoteUrl(validateCloneUrl(opts.cloneUrl, opts.giteaUrl), auth);
  await run(["clone", remote, opts.workdir], process.cwd());
  return env;
}

function usesRefreshableGitAuth(api: unknown): boolean {
  const check = (api as { usesInstallationTokenAuth?: () => boolean } | undefined)?.usesInstallationTokenAuth;
  if (typeof check !== "function") return true;
  try {
    return check.call(api) === true;
  } catch {
    return false;
  }
}

/**
 * Check out the job branch for a Pi worker attempt: implement starts a new
 * `jumi/issue-<n>-<slug>` branch off the default branch; follow-up and
 * conflict resume the pull's head branch (same repo or fork).
 */
export async function preparePiWorkerCheckout(
  opts: PiWorkerJobOptions,
  workdir: string,
  log: (message: string) => void
): Promise<PiWorkerCheckout> {
  const resolveGitAuth = gitAuthResolverFor(
    { giteaUrl: opts.config.giteaUrl, giteaToken: opts.config.giteaToken, botUsername: opts.config.botUsername },
    opts.api,
    { owner: opts.owner, repo: opts.repo }
  );
  const auth = await resolveGitAuth();
  const repoInfo = await (opts.api as IssueApi).getRepo(opts.owner, opts.repo);
  const cloneUrl = opts.cloneUrl ?? repoInfo.clone_url;
  const defaultBranch = opts.defaultBranch ?? repoInfo.default_branch;
  // Parent-owned transport pin (jumi#1143): the validated clone URL without
  // credentials. It lives in parent memory (`release.env`), never in the
  // agent-writable `.git/config`, so `runPiParentGit` can rewrite `origin`
  // transports to this explicit URL and refuse when it is missing.
  const expectedOrigin = validateCloneUrl(cloneUrl, opts.config.giteaUrl);
  const env = await piCloneRepo({
    workdir,
    cloneUrl,
    giteaUrl: opts.config.giteaUrl,
    username: auth.username,
    token: auth.token,
    logger: log,
    ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
  });
  const run = (args: string[], cwd: string) =>
    opts.abortSignal
      ? runGit([...gitConfigArgs(), ...args], { cwd, env, signal: opts.abortSignal })
      : runGit([...gitConfigArgs(), ...args], { cwd, env });
  let branch: string;
  if (opts.kind === "implement") {
    branch = piBranchName(opts.issueNumber, opts.title ?? "");
    await run(["checkout", "-B", branch, `origin/${defaultBranch}`], workdir);
  } else {
    if (opts.prNumber === undefined) {
      throw new EngineFailedError(`pi ${opts.kind} needs a pull request number`, false);
    }
    const getPR = (opts.api as unknown as { getPR: (o: string, r: string, n: number) => Promise<Pull> }).getPR.bind(
      opts.api
    );
    const prReadEligible = isOrdinaryGithubFollowUpPrRead(opts);
    const prNumber = opts.prNumber;
    // Due infra-retry lease: fresh detail is validated inside the
    // resolver, before its closed/merged skip, so malformed detail
    // (missing state, malformed merged, ...) fails ordinarily for
    // reclaim instead of settling as a terminal closed-PR skip.
    // Confirmed obsolete detail still takes the PiClosedPrSkip path.
    const dueRetryValidatePr =
      prReadEligible && isDueInfraRetryMarker(opts.prevError)
        ? (pr: Pull) => {
            const validation = dueGithubPrReadRetryValidation(opts.prevError, pr, opts.headSha ?? "", prNumber);
            if (validation?.status === "malformed") {
              throw malformedGithubPrDetailError(opts.owner, opts.repo, prNumber, validation.reason);
            }
            if (validation?.status === "obsolete") throw new PiClosedPrSkip(validation.reason);
          }
        : undefined;
    let resolved: Awaited<ReturnType<typeof resolvePrHeadForPiCheckout>>;
    try {
      resolved = await resolvePrHeadForPiCheckout(getPR, opts.owner, opts.repo, prNumber, {
        validatePr: dueRetryValidatePr,
      });
    } catch (err) {
      // Ordinary follow-up checkout (jumi#1445): a qualifying GitHub
      // PR-detail 5xx/timeout defers this leased row on the shared infra
      // ladder. A confirmed close/merge keeps its PiClosedPrSkip settlement.
      if (!(err instanceof PiClosedPrSkip)) {
        const wait = githubPrReadWaitErrorFrom(err, prReadEligible);
        if (wait) throw wait;
      }
      throw err;
    }
    const headRef = resolved.headRef;
    const headClone = resolved.headCloneUrl ?? cloneUrl;
    const fetchHead = (args: string[]): Promise<void> =>
      fetchPrHeadWithCloseRecheck({
        run,
        getPR,
        owner: opts.owner,
        repo: opts.repo,
        prNumber: opts.prNumber as number,
        workdir,
        args,
      });
    if (headClone !== cloneUrl) {
      await fetchHead([
        "fetch",
        gitRemoteUrl(validateCloneUrl(headClone, opts.config.giteaUrl), auth),
        "+refs/heads/" + headRef + ":refs/remotes/head/" + headRef,
      ]);
      await run(["checkout", "-B", headRef, "refs/remotes/head/" + headRef], workdir);
    } else {
      await fetchHead(["fetch", "origin", "+refs/heads/" + headRef + ":refs/remotes/origin/" + headRef]);
      await run(["checkout", "-B", headRef, "refs/remotes/origin/" + headRef], workdir);
    }
    branch = headRef;
  }
  // Parent-owned harness scratch lives inside this worktree
  // (`.jumi-tmp/scratch`, `.jumi-tmp/pi-shell-home`): keep it untracked and
  // out of `git status` noise the same way legacy checkouts do, so the
  // release commit below cannot stage provider auth or transcripts.
  await ensureEngineScratchIgnored(workdir);
  const headSha = (await run(["rev-parse", "HEAD"], workdir)).trim();
  env[PI_PARENT_GIT_EXPECTED_ORIGIN_ENV] = expectedOrigin;
  const forge = opts.forgeKind ?? opts.provenanceJob?.forge;
  const gitCredentials =
    forge !== "gitea" && hasGitCredentials(opts.api) && usesRefreshableGitAuth(opts.api)
      ? createPiParentGitCredentials({
          env,
          resolve: (signal) => resolveGitAuth(signal),
          nowMs: () => {
            try {
              return opts.seams?.nowMs?.() ?? Date.now();
            } catch {
              return Date.now();
            }
          },
          ...(typeof auth.expiresAt === "number" && Number.isFinite(auth.expiresAt)
            ? { initialExpiresAt: auth.expiresAt }
            : {}),
          log,
        })
      : undefined;
  return {
    branch,
    env,
    headSha,
    cleanup: async () => rm(workdir, { recursive: true, force: true }).catch(() => undefined),
    ...(gitCredentials ? { gitCredentials } : {}),
  };
}
