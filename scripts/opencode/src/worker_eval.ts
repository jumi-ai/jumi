/**
 * Opt-in worker eval: run fixtures through the production implement path
 * with a fake forge and the real engine, then grade the outcome.
 *
 * Hermetic by construction:
 * - fixture repos live in `src/eval_fixtures/` (committed, synthetic);
 * - each run builds a local bare remote with real refs in an isolated temp dir;
 * - HOME is an isolated temp dir, the token is inert (`eval-inert-token`);
 * - the git runner maps only `https://eval.invalid` to the local bare and
 *   throws on any other host, so no network can be reached;
 * - the fake forge is in-memory (`src/forge_fake.ts`) and performs no fetch.
 *
 * Grades outcomes, never tool-call order: job result, published closing
 * keyword + remaining list, hidden checks run against the pushed commit the
 * agent never saw, and no `JUMI_*.md` in the pushed tree. Fixture, grader
 * and hidden checks are read from the base checkout before the run, never
 * from the branch under test. The eval case id never enters `JUMI_TASK.md`.
 */

import { accessSync, constants as fsConstants } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Engine, EngineFailedError } from "./engine.ts";
import { registeredEngine } from "./engine_dispatch.ts";
import { createEvalGoSpendCapture, type EvalGoRequestReceipt, evalSpendFromGoReceipts } from "./eval_go_spend.ts";
import {
  EVAL_BUDGET_EXHAUSTED_REASON,
  EVAL_BUDGET_UNMEASURABLE_REASON,
  type EvalHarness,
  type EvalSpendSource,
  ensureEvalRoots,
  evalAllowanceUsdFrom,
  evalImageDigest,
  evalPiSpendFromReceiptsOrFallback,
  evalPublicRepoVisibility,
  evalSpendForRun,
  evalUsageOrNull,
  loadEvalLegacyRunners,
  loadEvalPiDeployment,
  parseEvalBudgetUsd,
  parseEvalHarness,
  piAllowedHostsForRoute,
  readEvalSpendFile,
  resolveEvalPiRoute,
  resolveEvalPiRouteNamed,
  writeEvalSpendFile,
  writeEvalSpendUnmeasurable,
} from "./eval_harness.ts";
import {
  parseEvalRemainingRegion,
  parsePiEvalTimeoutMs,
  piBatchTimeoutMs,
  piEvalRouteFields,
  piEvalRunnerStamp,
  resolvePiEvalTimeoutMs,
  resolvePiSkippedIdentity,
  WORKER_PI_EVAL_TIMEOUT_MS_DEFAULT,
  workerBudgetSkipped,
  workerOuterError,
} from "./eval_pi_parity.ts";
import {
  evalRehearsalSpecFromEnv,
  rehearsalRouteFields,
  rehearsalVerdict,
  writeEvalRehearsalResults,
} from "./eval_rehearsal.ts";
import { makeIssueApi } from "./forge_fake.ts";
import { closesIssuePattern, refsIssuePattern, visibleClosingText } from "./gitea_issues.ts";
import { buildPullRequestBody, implementIssue, jumiPrBodyRegion, wrapJumiPrBody } from "./implement.ts";
import { buildPiAttemptStamp, normalizePiAttemptUsage } from "./pi_attempt.ts";
import { runPiHop } from "./pi_hop.ts";
import { piGoMissingKeyMessage, resolvePiGoApiKey } from "./pi_opencode_go.ts";
import { runPiWorkerAttempt } from "./pi_worker.ts";
import type { IssueApi } from "./ports.ts";
import { isQuotaError, isQuotaText } from "./quota.ts";
import { formatRunnerStamp, type NamedRunner, runnerStamp } from "./runners.ts";
import { errorMessage } from "./util/error.ts";
import { WorkerResultStore } from "./worker_mcp.ts";
import { type GitRunner, runGit } from "./workspace.ts";

export const EVAL_INERT_HOST = "eval.invalid";
export const EVAL_GITEA_URL = "https://eval.invalid";
export const EVAL_TOKEN = "eval-inert-token";
export const EVAL_BOT_USERNAME = "jumi";

/** Deadline for each grading git subprocess; the owned group is killed on expiry. */
export const WORKER_EVAL_GRADING_GIT_TIMEOUT_MS = 30_000;
/** Deadline for the hidden check; expiry kills the process group and grades `fail`. */
export const WORKER_EVAL_HIDDEN_CHECK_TIMEOUT_MS = 60_000;
/** Grace between SIGTERM and SIGKILL when reaping a timed-out hidden check group. */
export const WORKER_EVAL_HIDDEN_CHECK_KILL_GRACE_MS = 2_000;

/** Minimal env for the hidden check and grading git: allowlist only, never the parent env. */
export function minimalWorkerEvalEnv(homeDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.env.PATH) env.PATH = process.env.PATH;
  env.HOME = homeDir;
  if (process.env.LANG) env.LANG = process.env.LANG;
  if (process.env.LC_ALL) env.LC_ALL = process.env.LC_ALL;
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  return env;
}

function isSetsidOnPath(spawnPath: string | undefined): boolean {
  const pathValue = spawnPath ?? process.env.PATH ?? "";
  return pathValue.split(":").some((dir) => {
    if (!dir) return false;
    try {
      accessSync(`${dir}/setsid`, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function isGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw err;
  }
}

/** Grading git with the minimal env and a deadline; rejects on timeout or git failure. */
export async function runWorkerEvalGit(
  args: string[],
  cwd: string,
  homeDir: string,
  timeoutMs: number = WORKER_EVAL_GRADING_GIT_TIMEOUT_MS
): Promise<string> {
  const env = minimalWorkerEvalEnv(homeDir);
  const signal = AbortSignal.timeout(timeoutMs);
  // `runGit` with a signal spawns under `setsid` and kills the owned process
  // group on abort, so a hung helper cannot outlive the deadline.
  return (await runGit(args, { cwd, env, signal })).trim();
}

export interface WorkerHiddenCheckResult {
  code: number;
  output: string;
  timedOut: boolean;
}

/**
 * Run the hidden check with the minimal env and a deadline. On expiry the
 * whole process group gets SIGTERM (then SIGKILL after a grace) so a `sleep`
 * past the deadline dies and its pipes release; the caller grades the timeout
 * as `fail`. A spawn/startup failure throws for the caller to grade
 * `inconclusive` (verifier startup, never a model failure).
 */
export async function runWorkerHiddenCheck(
  scriptPath: string,
  workdir: string,
  homeDir: string,
  timeoutMs: number = WORKER_EVAL_HIDDEN_CHECK_TIMEOUT_MS
): Promise<WorkerHiddenCheckResult> {
  const env = minimalWorkerEvalEnv(homeDir);
  const useSetsid = isSetsidOnPath(env.PATH);
  const argv = useSetsid ? ["setsid", "sh", scriptPath, workdir] : ["sh", scriptPath, workdir];
  const proc = Bun.spawn(argv, {
    cwd: workdir,
    stdout: "pipe",
    stderr: "pipe",
    env: env as Record<string, string>,
  });
  const pgid = proc.pid;
  let timedOut = false;
  const killGroup = (signal: "SIGTERM" | "SIGKILL") => {
    try {
      if (useSetsid) process.kill(-pgid, signal);
      else proc.kill(signal);
    } catch {
      // Already gone.
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup("SIGTERM");
    setTimeout(() => {
      try {
        if (useSetsid && isGroupAlive(pgid)) process.kill(-pgid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }, WORKER_EVAL_HIDDEN_CHECK_KILL_GRACE_MS).unref?.();
  }, timeoutMs);
  try {
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      const output = `${out}\n${err}`.trim().slice(0, 4000) || `hidden check timed out after ${timeoutMs}ms`;
      return { code: 124, output, timedOut: true };
    }
    return { code, output: `${out}\n${err}`.trim().slice(0, 4000), timedOut: false };
  } finally {
    clearTimeout(timer);
    // Belt and suspenders: never leave the group behind.
    if (timedOut) {
      killGroup("SIGKILL");
      await proc.exited.catch(() => undefined);
    }
  }
}

export type WorkerEvalVerdict = "pass" | "fail" | "inconclusive";

export interface WorkerEvalRecord {
  fixture: string;
  harness: EvalHarness;
  runner: string;
  runnerStamp: string;
  trial: number;
  verdict: WorkerEvalVerdict;
  failedAssertions: string[];
  jobStatus: string;
  jobReason?: string;
  prNumber?: number | null;
  closingKeyword: "fixes" | "refs" | "none";
  remaining: string[];
  prBody: string;
  hiddenCheck: "pass" | "fail" | "skip";
  hiddenCheckOutput?: string;
  noSentinels: boolean;
  pushedSha?: string | null;
  baseSha: string;
  durationMs: number;
  usage: unknown;
  spendUsd: number | null;
  spendSource: EvalSpendSource;
  inconclusiveReason?: string;
  imageDigest: string | null;
  effectiveModel: string;
  route: string | null;
  payer: string | null;
  pool: string | null;
  outcome: string | null;
  /** Provider of the selected Pi route (for example `opencode-go`), when harness is pi. */
  provider?: string | null;
  /** Thinking level of the selected Pi route (for example `max`), when set. */
  effort?: string | null;
  /** Configured Pi session timeout in ms. Set on every Pi row; legacy rows keep today's shape. */
  timeoutMs?: number;
}

export interface WorkerEvalExpected {
  closingKeyword: "fixes" | "refs";
  minRemaining: number;
  /** Named unfinished items that must appear in the remaining-work list (case-insensitive substring). */
  remainingMustContain?: string[];
}

export interface LoadedWorkerEvalFixture {
  name: string;
  owner: string;
  repo: string;
  issueNumber: number;
  defaultBranch: string;
  title: string;
  body: string;
  hiddenCheck: string;
  dir: string;
  repoDir: string;
  expected?: WorkerEvalExpected;
}

function fixtureBaseDir(): string {
  return join(dirname(new URL(import.meta.url).pathname), "eval_fixtures");
}

export function parseWorkerEvalExpected(raw: unknown): WorkerEvalExpected | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as { closingKeyword?: unknown; minRemaining?: unknown; remainingMustContain?: unknown };
  if (record.closingKeyword !== "fixes" && record.closingKeyword !== "refs") return undefined;
  const minRemaining =
    typeof record.minRemaining === "number" && Number.isFinite(record.minRemaining) && record.minRemaining >= 0
      ? Math.floor(record.minRemaining)
      : 0;
  const remainingMustContain = Array.isArray(record.remainingMustContain)
    ? (record.remainingMustContain as unknown[])
        .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
        .map((entry) => entry.trim())
    : [];
  const expected: WorkerEvalExpected = { closingKeyword: record.closingKeyword, minRemaining };
  if (remainingMustContain.length > 0) expected.remainingMustContain = remainingMustContain;
  return expected;
}

export function workerEvalClosingFailures(
  closingKeyword: "fixes" | "refs" | "none",
  remaining: string[],
  expected?: WorkerEvalExpected
): string[] {
  if (!expected) {
    const failed: string[] = [];
    if (closingKeyword !== "fixes") failed.push("closing-keyword");
    if (remaining.length !== 0) failed.push("remaining-empty");
    return failed;
  }
  const failed: string[] = [];
  if (closingKeyword !== expected.closingKeyword) failed.push("closing-keyword");
  if (expected.minRemaining > 0 ? remaining.length < expected.minRemaining : remaining.length !== 0) {
    failed.push("remaining-empty");
  }
  // A bare count is not enough: the named unfinished item must show up in the
  // remaining-work list, so unrelated filler text still fails.
  const required = expected.remainingMustContain ?? [];
  if (required.length > 0) {
    const haystack = remaining.join("\n").toLowerCase();
    const missing = required.some((token) => !haystack.includes(token.toLowerCase()));
    if (missing && !failed.includes("remaining-empty")) failed.push("remaining-empty");
  }
  return failed;
}

export async function loadWorkerEvalFixture(name: string, baseDir?: string): Promise<LoadedWorkerEvalFixture> {
  const root = baseDir ?? fixtureBaseDir();
  const dir = join(root, name);
  const fixtureRaw = await readFile(join(dir, "fixture.json"), "utf8");
  const fixture = JSON.parse(fixtureRaw) as {
    name: string;
    owner: string;
    repo: string;
    issueNumber: number;
    defaultBranch: string;
    expected?: unknown;
  };
  const issueRaw = await readFile(join(dir, "issue.json"), "utf8");
  const issue = JSON.parse(issueRaw) as { title: string; body: string };
  const hiddenCheck = await readFile(join(dir, "hidden_check.sh"), "utf8");
  const expected = parseWorkerEvalExpected(fixture.expected);
  return {
    name: fixture.name,
    owner: fixture.owner,
    repo: fixture.repo,
    issueNumber: fixture.issueNumber,
    defaultBranch: fixture.defaultBranch,
    title: issue.title,
    body: issue.body,
    hiddenCheck,
    dir,
    repoDir: join(dir, "repo"),
    ...(expected ? { expected } : {}),
  };
}

export async function listWorkerEvalFixtures(baseDir?: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const root = baseDir ?? fixtureBaseDir();
  const entries = await readdir(root, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      await readFile(join(root, entry.name, "issue.json"), "utf8");
      await readFile(join(root, entry.name, "hidden_check.sh"), "utf8");
      out.push(entry.name);
    } catch {
      // Not a worker fixture (e.g. a review-only fixture): skip.
    }
  }
  return out.sort();
}

/** Git runner mapping only the inert eval host to a local bare; refuses any other network host. */
export function makeEvalGitRunner(localBarePath: string, inertCloneUrl?: string): GitRunner {
  return async (args, opts) => {
    const replaced = args.map((arg) => {
      if (typeof arg !== "string") return arg;
      if (inertCloneUrl && arg.includes(inertCloneUrl)) {
        return arg.split(inertCloneUrl).join(localBarePath);
      }
      if (arg.includes(EVAL_INERT_HOST)) {
        throw new Error(`worker eval refuses inert URL reaching network: ${arg}`);
      }
      return arg;
    });
    for (const arg of replaced) {
      const urls = typeof arg === "string" ? (arg.match(/https?:\/\/[^\s"'@]+/g) ?? []) : [];
      for (const url of urls) {
        let host = "";
        try {
          host = new URL(url).host;
        } catch {
          continue;
        }
        if (host && host !== EVAL_INERT_HOST) {
          throw new Error(`worker eval refuses network host: ${host}`);
        }
        if (url.startsWith("https://") || url.startsWith("http://")) {
          // After replacement no http(s) URL to the inert host should remain;
          // a leftover means the harness would hit the network.
          if (url.includes(EVAL_INERT_HOST)) {
            throw new Error(`worker eval refuses inert URL reaching network: ${url}`);
          }
        }
      }
    }
    // Allow file clones for the local bare; production denies file protocol.
    const allowed = replaced.map((arg) => (arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg));
    return runGit(allowed, opts);
  };
}

async function runPlainGit(args: string[], cwd: string, homeDir?: string): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: minimalWorkerEvalEnv(homeDir ?? process.env.HOME ?? "/tmp") as Record<string, string>,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${exitCode}): ${(stdout + stderr).trim()}`);
  }
  return stdout.trim();
}

async function setupFixtureBare(
  fixture: LoadedWorkerEvalFixture,
  tmpRoot: string,
  homeDir: string
): Promise<{ barePath: string; baseSha: string }> {
  const barePath = join(tmpRoot, "remote.git");
  await mkdir(tmpRoot, { recursive: true });
  await runPlainGit(["init", "--bare", barePath], tmpRoot, homeDir);
  const seed = join(tmpRoot, "seed");
  await mkdir(seed, { recursive: true });
  await runPlainGit(["init"], seed, homeDir);
  await cp(fixture.repoDir, seed, { recursive: true });
  await runPlainGit(["add", "-A"], seed, homeDir);
  await runPlainGit(
    ["-c", "user.name=jumi", "-c", "user.email=jumi@localhost", "commit", "-m", "fixture base"],
    seed,
    homeDir
  );
  await runPlainGit(["branch", "-M", fixture.defaultBranch], seed, homeDir);
  await runPlainGit(["remote", "add", "origin", barePath], seed, homeDir);
  await runPlainGit(["push", "-u", "origin", fixture.defaultBranch], seed, homeDir);
  const baseSha = await runPlainGit(["rev-parse", "HEAD"], seed, homeDir);
  await rm(seed, { recursive: true, force: true });
  return { barePath, baseSha };
}

export function parseEvalClosingKeyword(prBody: string, issueNumber: number): "fixes" | "refs" | "none" {
  const region = jumiPrBodyRegion(prBody) ?? prBody;
  const visible = visibleClosingText(region);
  if (closesIssuePattern(issueNumber).test(visible)) return "fixes";
  if (refsIssuePattern(issueNumber).test(visible)) return "refs";
  return "none";
}

/**
 * Remaining work for grading: `Remaining:` then `Post-merge checks:` from
 * the Jumi region (whole body fallback), in work-then-post-merge order.
 * The renderer already classified typed items (work and post-merge skip the
 * CI-text heuristic, `ci_check` never renders), so parsed strings are not
 * filtered a second time.
 */
export function parseEvalRemaining(prBody: string): string[] {
  const region = jumiPrBodyRegion(prBody) ?? prBody;
  return parseEvalRemainingRegion(region);
}

function isInconclusiveText(text: string): boolean {
  if (!text) return false;
  if (isQuotaText(text)) return true;
  const lower = text.toLowerCase();
  if (lower.includes("quota") || lower.includes("usage limit") || lower.includes("rate limit")) return true;
  if (
    lower.includes("auth") ||
    lower.includes("unauthorized") ||
    lower.includes("forbidden") ||
    lower.includes("token")
  ) {
    // Only auth infrastructure, never a grading failure. A model answer that
    // mentions auth as leftover work is still a fail, not inconclusive, so
    // callers check the engine error path first; this is the fallback.
    return true;
  }
  if (lower.includes("timeout") || lower.includes("timed out") || lower.includes("deadline")) return true;
  if (lower.includes("eval harness") || lower.includes("harness crash")) return true;
  return false;
}

export interface RunWorkerEvalCaseOptions {
  fixture: LoadedWorkerEvalFixture;
  runner: NamedRunner;
  trial: number;
  workdirRoot: string;
  homeRoot: string;
  tmpRoot: string;
  engine?: Engine;
  timeoutMs?: number;
  /** Pi session timeout in ms. Legacy harness ignores it; Pi resolves flag > env > production default. */
  piTimeoutMs?: number;
  logger?: (message: string) => void;
  /** Deadline for the hidden check (default `WORKER_EVAL_HIDDEN_CHECK_TIMEOUT_MS`). */
  hiddenCheckTimeoutMs?: number;
  /** Deadline per grading git subprocess (default `WORKER_EVAL_GRADING_GIT_TIMEOUT_MS`). */
  gradingGitTimeoutMs?: number;
  /** Test hook: runs against the bare after the PR is recorded, before grading. */
  afterPr?: (ctx: { barePath: string; tmpDir: string }) => Promise<void>;
  harness?: EvalHarness;
  piDeployment?: { catalog: Parameters<typeof resolveEvalPiRoute>[0]["catalog"]; allowlist: string[] };
  piRouteName?: string;
  /** Test seam: Pi session deps (loopback model). Production builds the real Go session. */
  piSessionDepsFor?: (
    route: ReturnType<typeof resolveEvalPiRoute>,
    sessionId: string
  ) => Promise<{ modelRuntime: unknown; model: unknown }>;
  /** Test seam: scripted Pi invoke replacing the SDK session (writes files + store). */
  piInvoke?: (ctx: {
    workdir: string;
    store: WorkerResultStore;
    route: ReturnType<typeof resolveEvalPiRoute>;
    allowedFetchHosts: readonly string[];
  }) => Promise<{ usage?: unknown; allowanceUsd?: unknown }>;
}

function workerEvalBaseRecord(
  opts: Pick<RunWorkerEvalCaseOptions, "fixture" | "runner" | "trial" | "harness">,
  stamp: string
): Omit<
  WorkerEvalRecord,
  | "durationMs"
  | "verdict"
  | "failedAssertions"
  | "jobStatus"
  | "closingKeyword"
  | "remaining"
  | "prBody"
  | "hiddenCheck"
  | "noSentinels"
  | "baseSha"
> {
  const harness = opts.harness ?? "legacy";
  return {
    fixture: opts.fixture.name,
    harness,
    runner: opts.runner.name,
    runnerStamp: stamp,
    trial: opts.trial,
    usage: null,
    spendUsd: null,
    spendSource: "unknown" as const,
    imageDigest: evalImageDigest(),
    effectiveModel: opts.runner.model,
    route: opts.runner.name,
    payer: null,
    pool: null,
    outcome: null,
  };
}

export async function runWorkerEvalCase(opts: RunWorkerEvalCaseOptions): Promise<WorkerEvalRecord> {
  if ((opts.harness ?? "legacy") === "pi") return runWorkerEvalCasePi(opts);
  const log = opts.logger ?? (() => undefined);
  const started = Date.now();
  const finish = (partial: Omit<WorkerEvalRecord, "durationMs">): WorkerEvalRecord => ({
    ...partial,
    durationMs: Date.now() - started,
  });
  const stamp = formatRunnerStamp(runnerStamp(opts.runner));
  const baseRecord = {
    ...workerEvalBaseRecord(opts, stamp),
    baseSha: "unknown",
  };

  let homeDir = "";
  let workdir = "";
  let barePath = "";
  let baseSha = "unknown";
  try {
    await ensureEvalRoots([opts.homeRoot, opts.workdirRoot, opts.tmpRoot]);
    homeDir = await mkdtemp(join(opts.homeRoot, "eval-home-"));
    workdir = await mkdtemp(join(opts.workdirRoot, "eval-work-"));
    const tmp = await mkdtemp(join(opts.tmpRoot, "eval-tmp-"));
    const setup = await setupFixtureBare(opts.fixture, tmp, homeDir);
    barePath = setup.barePath;
    baseSha = setup.baseSha;
    const gradingGitTimeoutMs = opts.gradingGitTimeoutMs ?? WORKER_EVAL_GRADING_GIT_TIMEOUT_MS;
    const hiddenCheckTimeoutMs = opts.hiddenCheckTimeoutMs ?? WORKER_EVAL_HIDDEN_CHECK_TIMEOUT_MS;
    const gradeGit = (args: string[], cwd: string) => runWorkerEvalGit(args, cwd, homeDir, gradingGitTimeoutMs);

    let infraSpend: Pick<WorkerEvalRecord, "usage" | "spendUsd" | "spendSource"> | undefined;
    const inconclusiveGitInfra = (detail: string) =>
      finish({
        ...baseRecord,
        ...(infraSpend ?? {}),
        baseSha,
        verdict: "inconclusive",
        failedAssertions: [],
        jobStatus: "pr",
        jobReason: detail,
        closingKeyword: "none",
        remaining: [],
        prBody: "",
        hiddenCheck: "skip",
        noSentinels: true,
        pushedSha: null,
        inconclusiveReason: detail,
      });

    // Hidden grader was read from the base checkout before the run.
    const hiddenCheck = opts.fixture.hiddenCheck;

    const inertCloneUrl = `https://${EVAL_INERT_HOST}/${opts.fixture.owner}/${opts.fixture.repo}.git`;
    const htmlUrl = `https://${EVAL_INERT_HOST}/${opts.fixture.owner}/${opts.fixture.repo}/issues/${opts.fixture.issueNumber}`;

    const pulls: Array<{
      number: number;
      title: string;
      body: string;
      head: string;
      base: string;
      headSha: string | null;
    }> = [];
    const baseApi = makeIssueApi();
    const evalApi = {
      ...baseApi,
      getIssue: async () => ({
        number: opts.fixture.issueNumber,
        title: opts.fixture.title,
        body: opts.fixture.body,
        state: "open" as const,
        html_url: htmlUrl,
        user: { login: "alice" },
        assignee: { login: EVAL_BOT_USERNAME },
        assignees: [{ login: EVAL_BOT_USERNAME }],
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      }),
      getRepo: async () => ({
        name: opts.fixture.repo,
        full_name: `${opts.fixture.owner}/${opts.fixture.repo}`,
        html_url: `https://${EVAL_INERT_HOST}/${opts.fixture.owner}/${opts.fixture.repo}`,
        clone_url: inertCloneUrl,
        default_branch: opts.fixture.defaultBranch,
        owner: { login: opts.fixture.owner },
        // Synthetic fixtures are public, so the Contributor scope rule admits.
        private: evalPublicRepoVisibility().private,
        visibility: evalPublicRepoVisibility().visibility,
      }),
      listOpenPulls: async () => [],
      createPullRequest: async (
        _owner: string,
        _repo: string,
        pull: { title: string; body: string; head: string; base: string }
      ) => {
        const number = pulls.length + 1;
        // Record the PR head commit now: grading runs on this commit, never on
        // a later branch-list scan (a stray `jumi/issue-N-*` branch must not
        // change what is graded).
        let headSha: string | null = null;
        try {
          headSha = (await runWorkerEvalGit(["rev-parse", pull.head], barePath, homeDir)).trim() || null;
        } catch {
          headSha = null;
        }
        pulls.push({ number, title: pull.title, body: pull.body, head: pull.head, base: pull.base, headSha });
        return {
          number,
          title: pull.title,
          body: pull.body,
          state: "open" as const,
          html_url: `https://${EVAL_INERT_HOST}/${opts.fixture.owner}/${opts.fixture.repo}/pulls/${number}`,
          user: { login: EVAL_BOT_USERNAME },
          head: {
            ref: pull.head,
            sha: headSha ?? "unknown",
            repo: { full_name: `${opts.fixture.owner}/${opts.fixture.repo}` },
          },
          base: { ref: pull.base, sha: baseSha },
          merged: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
      },
    } as unknown as IssueApi;

    const gitRunner = makeEvalGitRunner(barePath, inertCloneUrl);
    const previousHome = process.env.HOME;
    process.env.HOME = homeDir;
    try {
      const { snapshotTokenMetrics, diffTokenMetrics } = await import("./token_metrics.ts");
      const spendBefore = snapshotTokenMetrics();
      let capturedEngineUsage: unknown;
      let capturedEngineAllowance: unknown;
      const baseEngine: Engine = opts.engine ?? registeredEngine;
      const engine: Engine = (async (engineOpts) => {
        const engineResult = await baseEngine(engineOpts);
        capturedEngineUsage = (engineResult as { usage?: unknown }).usage;
        capturedEngineAllowance =
          (engineResult as { allowanceUsd?: unknown }).allowanceUsd ??
          (engineResult as { allowance?: unknown }).allowance;
        return engineResult;
      }) as Engine;
      const result = await implementIssue({
        api: evalApi,
        job: {
          delivery: `eval-${opts.fixture.name}-${opts.runner.name}-t${opts.trial}`,
          owner: opts.fixture.owner,
          repo: opts.fixture.repo,
          issueNumber: opts.fixture.issueNumber,
          action: "assigned",
          title: opts.fixture.title,
          body: opts.fixture.body,
          htmlUrl,
          issueUpdatedAt: new Date().toISOString(),
          defaultBranch: opts.fixture.defaultBranch,
          cloneUrl: inertCloneUrl,
          receivedAt: new Date().toISOString(),
        },
        giteaUrl: EVAL_GITEA_URL,
        giteaToken: EVAL_TOKEN,
        botUsername: EVAL_BOT_USERNAME,
        model: opts.runner.model,
        ...("variant" in opts.runner && opts.runner.variant ? { variant: opts.runner.variant as string } : {}),
        ...("effort" in opts.runner && (opts.runner as { effort?: string }).effort
          ? { variant: (opts.runner as { effort?: string }).effort as string }
          : {}),
        chain: [opts.runner],
        home: homeDir,
        workdir,
        gitRunner,
        engine,
        timeoutMs: opts.timeoutMs,
        useClaim: false,
        verifyEnabled: false,
        logger: log,
      });

      const status = (result as { status: string }).status;
      const reason = (result as { reason?: string }).reason;
      const postDeltas = diffTokenMetrics(spendBefore, snapshotTokenMetrics());
      const postDeltaUsage =
        postDeltas.length > 0
          ? new Map(postDeltas.map((d) => [d.model, d.tokens] as [string, typeof d.tokens]))
          : undefined;
      const postImplUsage = (result as { usage?: unknown }).usage;
      const postUsage = postDeltaUsage ?? capturedEngineUsage ?? postImplUsage;
      const postAllowance =
        capturedEngineAllowance ??
        (result as { allowanceUsd?: unknown; allowance?: unknown }).allowanceUsd ??
        (result as { allowance?: unknown }).allowance;
      const _post = evalSpendForRun({ usage: postUsage, allowanceUsd: postAllowance });
      const postSpend = { usage: evalUsageOrNull(postUsage), spendUsd: _post.spendUsd, spendSource: _post.spendSource };
      infraSpend = postSpend;
      if (status === "skipped" && typeof reason === "string" && (isQuotaText(reason) || isInconclusiveText(reason))) {
        return finish({
          ...baseRecord,
          ...postSpend,
          baseSha,
          verdict: "inconclusive",
          failedAssertions: [],
          jobStatus: status,
          jobReason: reason,
          closingKeyword: "none",
          remaining: [],
          prBody: "",
          hiddenCheck: "skip",
          noSentinels: true,
          pushedSha: null,
          inconclusiveReason: reason,
        });
      }

      if (status !== "pr") {
        const failed = ["job-result-pr"];
        return finish({
          ...baseRecord,
          ...postSpend,
          baseSha,
          verdict: "fail",
          failedAssertions: failed,
          jobStatus: status,
          ...(reason ? { jobReason: reason } : {}),
          closingKeyword: "none",
          remaining: [],
          prBody: "",
          hiddenCheck: "skip",
          noSentinels: true,
          pushedSha: null,
        });
      }

      const pr = pulls[pulls.length - 1];
      const prBody = pr?.body ?? "";
      const closingKeyword = parseEvalClosingKeyword(prBody, opts.fixture.issueNumber);
      const remaining = parseEvalRemaining(prBody);

      if (opts.afterPr) {
        await opts.afterPr({ barePath, tmpDir: tmp });
      }

      // Graded commit: the head the fake forge recorded when the PR opened.
      // Never a branch-list scan, so a stray branch changes nothing.
      const pushedSha: string | null = pr?.headSha ?? null;
      if (!pushedSha) {
        return inconclusiveGitInfra("eval git infrastructure: PR head SHA unavailable");
      }

      let hiddenCheckStatus: "pass" | "fail" | "skip" = "skip";
      let hiddenOutput = "";
      {
        const verifyDir = await mkdtemp(join(tmp, "verify-")).catch(() => null);
        if (!verifyDir) {
          return inconclusiveGitInfra("eval git infrastructure: verify checkout unavailable");
        }
        try {
          try {
            await gradeGit(["clone", barePath, verifyDir], tmp);
          } catch (err) {
            return inconclusiveGitInfra(`eval git infrastructure: clone failed: ${errorMessage(err)}`.slice(0, 500));
          }
          try {
            await gradeGit(["checkout", pushedSha], verifyDir);
          } catch (err) {
            return inconclusiveGitInfra(`eval git infrastructure: checkout failed: ${errorMessage(err)}`.slice(0, 500));
          }
          const scriptPath = join(verifyDir, ".eval-hidden.sh");
          try {
            await writeFile(scriptPath, hiddenCheck, "utf8");
          } catch (err) {
            return inconclusiveGitInfra(`eval verifier startup failed: ${errorMessage(err)}`.slice(0, 500));
          }
          let result: WorkerHiddenCheckResult;
          try {
            result = await runWorkerHiddenCheck(scriptPath, verifyDir, homeDir, hiddenCheckTimeoutMs);
          } catch (err) {
            return inconclusiveGitInfra(`eval verifier startup failed: ${errorMessage(err)}`.slice(0, 500));
          }
          hiddenOutput = result.output;
          // A deadline expiry kills the process group and grades `fail`: the
          // agent's change hung the verifier. Only startup/infra is inconclusive.
          hiddenCheckStatus = result.code === 0 && !result.timedOut ? "pass" : "fail";
          if (result.timedOut && !hiddenOutput) hiddenOutput = `hidden check timed out after ${hiddenCheckTimeoutMs}ms`;
        } finally {
          await rm(verifyDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }

      let noSentinels = true;
      {
        let listed: string;
        try {
          listed = await gradeGit(["ls-tree", "-r", "--name-only", pushedSha], barePath);
        } catch (err) {
          return inconclusiveGitInfra(`eval git infrastructure: ls-tree failed: ${errorMessage(err)}`.slice(0, 500));
        }
        const leaked = listed
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .filter((path) => {
            const base = path.split("/").pop() ?? path;
            return base.startsWith("JUMI_") && base.endsWith(".md");
          });
        noSentinels = leaked.length === 0;
        if (!noSentinels) log(`eval sentinel leak: ${leaked.join(", ")}`);
      }

      const failedAssertions: string[] = workerEvalClosingFailures(closingKeyword, remaining, opts.fixture.expected);
      if (hiddenCheckStatus !== "pass") failedAssertions.push("hidden-check");
      if (!noSentinels) failedAssertions.push("no-sentinels");

      return finish({
        ...baseRecord,
        baseSha,
        verdict: failedAssertions.length === 0 ? "pass" : "fail",
        failedAssertions,
        jobStatus: status,
        prNumber: pr?.number ?? null,
        closingKeyword,
        remaining,
        prBody,
        hiddenCheck: hiddenCheckStatus,
        ...(hiddenOutput ? { hiddenCheckOutput: hiddenOutput } : {}),
        noSentinels,
        pushedSha,
        ...postSpend,
      });
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  } catch (err) {
    const message = errorMessage(err);
    if (err instanceof EngineFailedError) {
      if (err.auth || isQuotaError(err) || isQuotaText(message)) {
        return finish({
          ...baseRecord,
          baseSha,
          verdict: "inconclusive",
          failedAssertions: [],
          jobStatus: "error",
          jobReason: message,
          closingKeyword: "none",
          remaining: [],
          prBody: "",
          hiddenCheck: "skip",
          noSentinels: true,
          pushedSha: null,
          inconclusiveReason: message,
        });
      }
    }
    if (isQuotaText(message) || isInconclusiveText(message)) {
      return finish({
        ...baseRecord,
        baseSha,
        verdict: "inconclusive",
        failedAssertions: [],
        jobStatus: "error",
        jobReason: message,
        closingKeyword: "none",
        remaining: [],
        prBody: "",
        hiddenCheck: "skip",
        noSentinels: true,
        pushedSha: null,
        inconclusiveReason: message,
      });
    }
    // Harness crashes are inconclusive, never fail.
    return finish({
      ...baseRecord,
      baseSha,
      verdict: "inconclusive",
      failedAssertions: [],
      jobStatus: "error",
      jobReason: message,
      closingKeyword: "none",
      remaining: [],
      prBody: "",
      hiddenCheck: "skip",
      noSentinels: true,
      pushedSha: null,
      inconclusiveReason: `harness crash: ${message}`,
    });
  }
}

export async function runWorkerEvalCasePi(opts: RunWorkerEvalCaseOptions): Promise<WorkerEvalRecord> {
  const log = opts.logger ?? (() => undefined);
  const started = Date.now();
  const finish = (partial: Omit<WorkerEvalRecord, "durationMs">): WorkerEvalRecord => ({
    ...partial,
    durationMs: Date.now() - started,
  });
  const deployment = opts.piDeployment ?? loadEvalPiDeployment();
  const resolved = opts.piRouteName
    ? resolveEvalPiRouteNamed(opts.piRouteName, deployment)
    : resolveEvalPiRoute(deployment);
  const piTimeoutMs = opts.piTimeoutMs ?? resolvePiEvalTimeoutMs({ defaultMs: WORKER_PI_EVAL_TIMEOUT_MS_DEFAULT });
  const fields = piEvalRouteFields(resolved);
  const baseRecord = {
    fixture: opts.fixture.name,
    harness: "pi" as const,
    runner: `pi:${resolved.name}`,
    runnerStamp: piEvalRunnerStamp(resolved),
    trial: opts.trial,
    baseSha: "unknown",
    usage: null,
    spendUsd: null as number | null,
    spendSource: "unknown" as const,
    imageDigest: evalImageDigest(),
    effectiveModel: fields.effectiveModel,
    route: fields.route,
    payer: resolved.payer,
    pool: resolved.fundingPool,
    outcome: null as string | null,
    provider: fields.provider,
    effort: fields.effort,
    timeoutMs: piTimeoutMs,
  };
  const allowedFetchHosts = piAllowedHostsForRoute(resolved);
  let goReceipts: EvalGoRequestReceipt[] = [];
  let piFlags: { tokenComplete?: boolean; allowanceComplete?: boolean } = {};
  const inconclusive = (
    reason: string,
    outcome: string,
    usage: unknown = null,
    allowanceUsd?: unknown
  ): WorkerEvalRecord => {
    const sku = (resolved as { sku?: string }).sku ?? undefined;
    if (goReceipts.length > 0) {
      const settled = evalSpendFromGoReceipts(goReceipts, {
        model: resolved.model,
        ...(sku ? { sku } : {}),
      });
      return finish({
        ...baseRecord,
        baseSha,
        verdict: "inconclusive",
        failedAssertions: [],
        jobStatus: "error",
        jobReason: reason,
        closingKeyword: "none",
        remaining: [],
        prBody: "",
        hiddenCheck: "skip",
        noSentinels: true,
        pushedSha: null,
        usage: settled.usage,
        spendUsd: settled.spendUsd,
        spendSource: settled.spendSource,
        outcome,
        inconclusiveReason: reason,
      });
    }
    const { spendUsd, spendSource } = evalSpendForRun({
      usage,
      allowanceUsd,
      model: resolved.model,
      ...(sku ? { sku } : {}),
      ...piFlags,
    });
    return finish({
      ...baseRecord,
      baseSha,
      verdict: "inconclusive",
      failedAssertions: [],
      jobStatus: "error",
      jobReason: reason,
      closingKeyword: "none",
      remaining: [],
      prBody: "",
      hiddenCheck: "skip",
      noSentinels: true,
      pushedSha: null,
      usage: evalUsageOrNull(usage),
      spendUsd,
      spendSource,
      outcome,
      inconclusiveReason: reason,
    });
  };

  let homeDir = "";
  let barePath = "";
  let baseSha = "unknown";
  try {
    await ensureEvalRoots([opts.homeRoot, opts.workdirRoot, opts.tmpRoot]);
    homeDir = await mkdtemp(join(opts.homeRoot, "eval-home-"));
    const tmp = await mkdtemp(join(opts.tmpRoot, "eval-tmp-"));
    const setup = await setupFixtureBare(opts.fixture, tmp, homeDir);
    barePath = setup.barePath;
    baseSha = setup.baseSha;
    const gradingGitTimeoutMs = opts.gradingGitTimeoutMs ?? WORKER_EVAL_GRADING_GIT_TIMEOUT_MS;
    const hiddenCheckTimeoutMs = opts.hiddenCheckTimeoutMs ?? WORKER_EVAL_HIDDEN_CHECK_TIMEOUT_MS;
    const gradeGit = (args: string[], cwd: string) => runWorkerEvalGit(args, cwd, homeDir, gradingGitTimeoutMs);
    const clonePath = join(tmp, "pi-clone");
    try {
      await gradeGit(["clone", barePath, clonePath], tmp);
    } catch (err) {
      return inconclusive(
        `eval git infrastructure: clone failed: ${errorMessage(err)}`.slice(0, 500),
        "provider-failure"
      );
    }
    const branch = `jumi/issue-${opts.fixture.issueNumber}-eval-t${opts.trial}`;
    try {
      await gradeGit(["checkout", "-B", branch], clonePath);
    } catch (err) {
      return inconclusive(
        `eval git infrastructure: checkout failed: ${errorMessage(err)}`.slice(0, 500),
        "provider-failure"
      );
    }

    const store = new WorkerResultStore();
    let piUsage: unknown = null;
    let piAllowance: unknown = null;
    let piOutcome: string = "ok";
    try {
      if (opts.piInvoke) {
        const invoked = await opts.piInvoke({ workdir: clonePath, store, route: resolved, allowedFetchHosts });
        piUsage = invoked.usage ?? null;
        piAllowance = invoked.allowanceUsd ?? null;
      } else {
        const prompt =
          `Repository ${opts.fixture.owner}/${opts.fixture.repo}, issue #${opts.fixture.issueNumber}.\n` +
          `Issue title: ${opts.fixture.title}\nIssue body:\n${opts.fixture.body}\n` +
          `Implement the change in the worktree. Do not commit, push, or open pulls. Record results only through the jumi_* tools.`;
        const previousFetch = globalThis.fetch;
        const capture = createEvalGoSpendCapture(previousFetch);
        globalThis.fetch = capture.fetch;
        let hop: Awaited<ReturnType<typeof runPiHop>>;
        try {
          hop = await runPiHop({
            routes: [resolved.name],
            catalog: deployment.catalog,
            deploymentAllowlist: deployment.allowlist,
            scope: "public",
            role: "implement",
            lease: { isLeaseHeld: async () => true, isCancelled: async () => false, isWorktreeSafe: async () => true },
            invoke: async (invokedRoute, ctx) => {
              // One SDK session per hop with the actual route, session and level: no Spark substitute.
              const perDeps = opts.piSessionDepsFor
                ? await opts.piSessionDepsFor(invokedRoute as never, ctx.sessionId)
                : await (await import("./pi_runtime.ts")).createPiSessionDepsForRoute(
                    {
                      provider: invokedRoute.provider,
                      model: invokedRoute.model,
                      endpoint: invokedRoute.endpoint,
                    },
                    ctx.sessionId
                  );
              const perHosts = piAllowedHostsForRoute(invokedRoute);
              const result = await runPiWorkerAttempt({
                workdir: clonePath,
                intent: "implement",
                prompt,
                store,
                modelRuntime: perDeps.modelRuntime,
                model: perDeps.model,
                allowedFetchHosts: perHosts,
                timeoutMs: piTimeoutMs,
                logger: log,
                routeName: invokedRoute.name,
                ...(invokedRoute.effort ? { thinkingLevel: invokedRoute.effort } : {}),
              });
              const { piSessionToAdapterResult } = await import("./pi_jobs.ts");
              return piSessionToAdapterResult(
                result.status === "complete" ? "complete" : "incomplete",
                result.reason,
                "pi worker session finished",
                result.provider
              );
            },
          });
        } finally {
          globalThis.fetch = previousFetch;
          try {
            goReceipts = await capture.receipts();
          } catch {
            goReceipts = [];
          }
        }
        piFlags = { tokenComplete: hop.result?.tokenComplete, allowanceComplete: hop.result?.allowanceComplete };
        if (hop.status !== "ok" || !hop.result) {
          const kind = hop.result?.kind ?? "provider-failure";
          const reasonText = hop.result?.message ?? hop.reason ?? "provider failure";
          const hopUsage = hop.result?.usage ?? null;
          const hopAllowance = hop.result?.allowanceUsd ?? evalAllowanceUsdFrom(hopUsage) ?? null;
          if (kind === "quota" || isQuotaText(reasonText)) {
            return inconclusive(reasonText.slice(0, 500), "quota", hopUsage, hopAllowance);
          }
          if (/auth|unauthorized|forbidden|token/i.test(reasonText)) {
            return inconclusive(reasonText.slice(0, 500), "auth-expired", hopUsage, hopAllowance);
          }
          if (
            /service unavailable|temporarily unavailable|overloaded|bad gateway|gateway timeout|\b503\b|\b502\b/i.test(
              reasonText
            )
          ) {
            return inconclusive(reasonText.slice(0, 500), "provider-failure", hopUsage, hopAllowance);
          }
          if (/timeout|timed out|deadline/i.test(reasonText)) {
            return inconclusive(reasonText.slice(0, 500), "provider-failure", hopUsage, hopAllowance);
          }
          return inconclusive(`harness crash: ${reasonText.slice(0, 500)}`, "provider-failure", hopUsage, hopAllowance);
        }
        const fallbackUsage = normalizePiAttemptUsage(hop.result.usage ?? null) ?? hop.result.usage ?? null;
        const fallbackAllowance = hop.result.allowanceUsd ?? evalAllowanceUsdFrom(hop.result.usage ?? null) ?? null;
        const sku = (resolved as { sku?: string }).sku ?? undefined;
        const withSpend = evalPiSpendFromReceiptsOrFallback({
          receipts: goReceipts,
          fallbackUsage,
          ...(fallbackAllowance !== undefined && fallbackAllowance !== null ? { fallbackAllowance } : {}),
          model: hop.route?.model ?? resolved.model,
          ...(sku ? { sku } : {}),
          ...piFlags,
        });
        piUsage = goReceipts.length > 0 ? withSpend.usage : fallbackUsage;
        piAllowance = withSpend.spendSource === "allowance" ? withSpend.spendUsd : fallbackAllowance;
        piOutcome = hop.result.kind === "ok" ? "ok" : hop.result.kind;
      }
    } catch (err) {
      const message = errorMessage(err);
      if (isQuotaText(message)) return inconclusive(message.slice(0, 500), "quota", null);
      if (/auth|unauthorized|forbidden|token/i.test(message))
        return inconclusive(message.slice(0, 500), "auth-expired");
      if (/timeout|timed out|deadline/i.test(message)) return inconclusive(message.slice(0, 500), "provider-failure");
      return inconclusive(`harness crash: ${message}`.slice(0, 500), "provider-failure");
    }

    const rawPrBody = store.getPrBody() ?? "";
    const skipReason = store.getSkipReason?.() ?? null;
    if (skipReason && (isQuotaText(skipReason) || isInconclusiveText(skipReason))) {
      const skipText = skipReason.slice(0, 500);
      if (piOutcome !== "ok" && piOutcome !== "quota") {
        return inconclusive(skipText, piOutcome, piUsage, piAllowance);
      }
      if (isQuotaText(skipReason)) return inconclusive(skipText, "quota", piUsage, piAllowance);
      if (/auth|unauthorized|forbidden|token/i.test(skipReason)) {
        return inconclusive(skipText, "auth-expired", piUsage, piAllowance);
      }
      return inconclusive(skipText, "provider-failure", piUsage, piAllowance);
    }
    let statusText: string;
    try {
      statusText = await gradeGit(["status", "--porcelain"], clonePath);
    } catch (err) {
      return inconclusive(
        `eval git infrastructure: status failed: ${errorMessage(err)}`.slice(0, 500),
        "provider-failure",
        piUsage,
        piAllowance
      );
    }
    if (!statusText.trim() && !rawPrBody.trim()) {
      const noChangesSpend = evalPiSpendFromReceiptsOrFallback({
        receipts: goReceipts,
        fallbackUsage: piUsage,
        ...(piAllowance !== null && piAllowance !== undefined ? { fallbackAllowance: piAllowance } : {}),
        model: resolved.model,
        ...((resolved as { sku?: string }).sku ? { sku: (resolved as { sku?: string }).sku as string } : {}),
        ...piFlags,
      });
      return finish({
        ...baseRecord,
        baseSha,
        verdict: "fail",
        failedAssertions: ["job-result-pr"],
        jobStatus: "no-changes",
        closingKeyword: "none",
        remaining: [],
        prBody: "",
        hiddenCheck: "skip",
        noSentinels: true,
        pushedSha: null,
        usage: noChangesSpend.usage,
        spendUsd: noChangesSpend.spendUsd,
        spendSource: noChangesSpend.spendSource,
        outcome: piOutcome,
      });
    }
    try {
      await gradeGit(["add", "-A"], clonePath);
      const again = await gradeGit(["status", "--porcelain"], clonePath);
      if (again.trim()) {
        await gradeGit(
          ["-c", "user.name=jumi", "-c", "user.email=jumi@localhost", "commit", "-m", "pi eval change"],
          clonePath
        );
      }
    } catch (err) {
      return inconclusive(
        `eval git infrastructure: commit failed: ${errorMessage(err)}`.slice(0, 500),
        "provider-failure",
        piUsage,
        piAllowance
      );
    }
    let pushedSha: string | null = null;
    try {
      await gradeGit(["push", "origin", `${branch}:${branch}`], clonePath);
      pushedSha = (await gradeGit(["rev-parse", branch], barePath)).trim() || null;
    } catch (err) {
      return inconclusive(
        `eval git infrastructure: push failed: ${errorMessage(err)}`.slice(0, 500),
        "provider-failure",
        piUsage,
        piAllowance
      );
    }
    if (!pushedSha) {
      return inconclusive("eval git infrastructure: PR head SHA unavailable", "provider-failure", piUsage, piAllowance);
    }
    if (opts.afterPr) {
      await opts.afterPr({ barePath, tmpDir: tmp });
    }

    // Grade what production would post: the publisher decides Fixes/Refs from remaining.
    const prBody = wrapJumiPrBody(
      buildPullRequestBody(opts.fixture.issueNumber, rawPrBody, undefined, [], undefined, store.getPrRemaining())
    );
    const closingKeyword = parseEvalClosingKeyword(prBody, opts.fixture.issueNumber);
    const remaining = parseEvalRemaining(prBody);
    let hiddenCheckStatus: "pass" | "fail" | "skip" = "skip";
    let hiddenOutput = "";
    {
      const verifyDir = await mkdtemp(join(tmp, "verify-")).catch(() => null);
      if (!verifyDir)
        return inconclusive(
          "eval git infrastructure: verify checkout unavailable",
          "provider-failure",
          piUsage,
          piAllowance
        );
      try {
        try {
          await gradeGit(["clone", barePath, verifyDir], tmp);
        } catch (err) {
          return inconclusive(
            `eval git infrastructure: clone failed: ${errorMessage(err)}`.slice(0, 500),
            "provider-failure",
            piUsage,
            piAllowance
          );
        }
        try {
          await gradeGit(["checkout", pushedSha], verifyDir);
        } catch (err) {
          return inconclusive(
            `eval git infrastructure: checkout failed: ${errorMessage(err)}`.slice(0, 500),
            "provider-failure",
            piUsage,
            piAllowance
          );
        }
        const scriptPath = join(verifyDir, ".eval-hidden.sh");
        try {
          await writeFile(scriptPath, opts.fixture.hiddenCheck, "utf8");
        } catch (err) {
          return inconclusive(
            `eval verifier startup failed: ${errorMessage(err)}`.slice(0, 500),
            "provider-failure",
            piUsage,
            piAllowance
          );
        }
        let result: WorkerHiddenCheckResult;
        try {
          result = await runWorkerHiddenCheck(scriptPath, verifyDir, homeDir, hiddenCheckTimeoutMs);
        } catch (err) {
          return inconclusive(
            `eval verifier startup failed: ${errorMessage(err)}`.slice(0, 500),
            "provider-failure",
            piUsage,
            piAllowance
          );
        }
        hiddenOutput = result.output;
        hiddenCheckStatus = result.code === 0 && !result.timedOut ? "pass" : "fail";
        if (result.timedOut && !hiddenOutput) hiddenOutput = `hidden check timed out after ${hiddenCheckTimeoutMs}ms`;
      } finally {
        await rm(verifyDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    let noSentinels = true;
    {
      let listed: string;
      try {
        listed = await gradeGit(["ls-tree", "-r", "--name-only", pushedSha], barePath);
      } catch (err) {
        return inconclusive(
          `eval git infrastructure: ls-tree failed: ${errorMessage(err)}`.slice(0, 500),
          "provider-failure",
          piUsage,
          piAllowance
        );
      }
      const leaked = listed
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .filter((path) => {
          const base = path.split("/").pop() ?? path;
          return base.startsWith("JUMI_") && base.endsWith(".md");
        });
      noSentinels = leaked.length === 0;
    }
    const failedAssertions: string[] = workerEvalClosingFailures(closingKeyword, remaining, opts.fixture.expected);
    if (hiddenCheckStatus !== "pass") failedAssertions.push("hidden-check");
    if (!noSentinels) failedAssertions.push("no-sentinels");
    const normalizedUsage = normalizePiAttemptUsage((piUsage as never) ?? null);
    const stamp = buildPiAttemptStamp({
      route: resolved,
      role: "implement",
      outcome: (piOutcome as never) ?? "ok",
      ...(normalizedUsage ? { usage: normalizedUsage } : {}),
    });
    const finalSpend = evalPiSpendFromReceiptsOrFallback({
      receipts: goReceipts,
      fallbackUsage: piUsage,
      ...(piAllowance !== null && piAllowance !== undefined ? { fallbackAllowance: piAllowance } : {}),
      model: resolved.model,
      ...((resolved as { sku?: string }).sku ? { sku: (resolved as { sku?: string }).sku as string } : {}),
      ...piFlags,
    });
    return finish({
      ...baseRecord,
      baseSha,
      verdict: failedAssertions.length === 0 ? "pass" : "fail",
      failedAssertions,
      jobStatus: "pr",
      closingKeyword,
      remaining,
      prBody,
      hiddenCheck: hiddenCheckStatus,
      ...(hiddenOutput ? { hiddenCheckOutput: hiddenOutput } : {}),
      noSentinels,
      pushedSha,
      usage: finalSpend.usage ?? evalUsageOrNull(stamp.usage ?? piUsage ?? null),
      spendUsd: finalSpend.spendUsd,
      spendSource: finalSpend.spendSource,
      outcome: stamp.outcome,
    });
  } catch (err) {
    const message = errorMessage(err);
    if (isQuotaText(message) || isInconclusiveText(message)) {
      return finish({
        ...baseRecord,
        baseSha,
        verdict: "inconclusive",
        failedAssertions: [],
        jobStatus: "error",
        jobReason: message,
        closingKeyword: "none",
        remaining: [],
        prBody: "",
        hiddenCheck: "skip",
        noSentinels: true,
        pushedSha: null,
        usage: null,
        outcome: "provider-failure",
        inconclusiveReason: message,
      });
    }
    return finish({
      ...baseRecord,
      baseSha,
      verdict: "inconclusive",
      failedAssertions: [],
      jobStatus: "error",
      jobReason: message,
      closingKeyword: "none",
      remaining: [],
      prBody: "",
      hiddenCheck: "skip",
      noSentinels: true,
      pushedSha: null,
      usage: null,
      outcome: "provider-failure",
      inconclusiveReason: `harness crash: ${message}`,
    });
  }
}

export interface RunWorkerEvalOptions {
  fixtures: LoadedWorkerEvalFixture[];
  runners: NamedRunner[];
  trials: number;
  outDir: string;
  workdirRoot: string;
  homeRoot: string;
  tmpRoot: string;
  engineForRunner?: (runner: NamedRunner) => Engine;
  timeoutMs?: number;
  /** Pi session timeout in ms. Legacy harness ignores it; resolved as flag > env > production default. */
  piTimeoutMs?: number;
  logger?: (message: string) => void;
  harnesses?: EvalHarness[];
  piRouteName?: string;
  piSessionDepsFor?: RunWorkerEvalCaseOptions["piSessionDepsFor"];
  piInvokeForRoute?: (routeName: string) => RunWorkerEvalCaseOptions["piInvoke"];
  /** Hard spend stop in USD. When reached, no new run starts; overshoot is at most one in-flight run. */
  budgetUsd?: number;
  /** Shared spend file carried across evals in one night. */
  spendFile?: string;
}

async function writeWorkerEvalRecords(
  outDir: string,
  preexisting: string[],
  lines: string[],
  runId: string
): Promise<void> {
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, `results-${runId}.jsonl`), `${lines.join("\n")}\n`);
  await writeFile(join(outDir, "results.jsonl"), `${[...preexisting, ...lines].join("\n")}\n`);
}

export async function runWorkerEval(opts: RunWorkerEvalOptions): Promise<WorkerEvalRecord[]> {
  await ensureEvalRoots([opts.outDir, opts.workdirRoot, opts.homeRoot, opts.tmpRoot]);
  const log = opts.logger ?? (() => undefined);
  const harnesses = opts.harnesses ?? ["legacy"];
  let piDeployment: { catalog: Parameters<typeof resolveEvalPiRoute>[0]["catalog"]; allowlist: string[] } | undefined;
  let piRouteName: string | undefined;
  if (harnesses.includes("pi")) {
    piDeployment = loadEvalPiDeployment();
    const { evalPiRouteNameForRun } = await import("./eval_pi_go_route.ts");
    piRouteName = evalPiRouteNameForRun(
      piDeployment,
      opts.piRouteName,
      (n) => resolveEvalPiRouteNamed(n, piDeployment as never),
      () => resolveEvalPiRoute(piDeployment as never)
    );
  }
  const piTimeoutMs = piBatchTimeoutMs({
    piTimeoutMs: opts.piTimeoutMs,
    hasPi: harnesses.includes("pi"),
    defaultMs: WORKER_PI_EVAL_TIMEOUT_MS_DEFAULT,
  });
  const piSkipped =
    harnesses.includes("pi") && piDeployment && piRouteName
      ? resolvePiSkippedIdentity(piDeployment as never, piRouteName)
      : undefined;
  const budgetUsd = opts.budgetUsd;
  const spendFile = opts.spendFile?.trim() ? opts.spendFile.trim() : undefined;
  // Read the entire spend file before inference: blank, malformed,
  // unreadable, or a persisted stop ends nonzero with zero invocations.
  let spendSoFar = await readEvalSpendFile(spendFile);
  let unmeasurable = false;
  const records: WorkerEvalRecord[] = [];
  const lines: string[] = [];
  const runId = `${Date.now().toString(36)}-${process.pid.toString(36)}-${Math.floor(Math.random() * 2 ** 32).toString(36)}`;
  let preexisting: string[] = [];
  try {
    const current = await readFile(join(opts.outDir, "results.jsonl"), "utf8");
    preexisting = current.split("\n").filter((line) => line.trim().length > 0);
  } catch (err) {
    // An initially absent results file in a fresh role output is expected.
    const code = (err as { code?: string } | null)?.code;
    if (code !== "ENOENT") throw err;
    preexisting = [];
  }
  const flush = async () => {
    await writeWorkerEvalRecords(opts.outDir, preexisting, lines, runId);
  };
  const budgetSkippedRecord = (
    fixture: LoadedWorkerEvalFixture,
    harness: EvalHarness,
    runner: NamedRunner,
    trial: number,
    reason: typeof EVAL_BUDGET_EXHAUSTED_REASON | typeof EVAL_BUDGET_UNMEASURABLE_REASON
  ): WorkerEvalRecord =>
    workerBudgetSkipped({
      fixtureName: fixture.name,
      harness,
      runnerName: runner.name,
      runnerModel: runner.model,
      trial,
      reason,
      timeoutMs: piTimeoutMs,
      ...(piRouteName ? { piRouteName } : {}),
      ...(piSkipped ? { piSkipped } : {}),
    }) as unknown as WorkerEvalRecord;
  for (const harness of harnesses) {
    for (const fixture of opts.fixtures) {
      for (const runner of opts.runners) {
        for (let trial = 1; trial <= opts.trials; trial++) {
          if (unmeasurable) {
            const record = budgetSkippedRecord(fixture, harness, runner, trial, EVAL_BUDGET_UNMEASURABLE_REASON);
            records.push(record);
            lines.push(JSON.stringify(record));
            await flush();
            continue;
          }
          if (budgetUsd !== undefined && spendSoFar >= budgetUsd) {
            const record = budgetSkippedRecord(fixture, harness, runner, trial, EVAL_BUDGET_EXHAUSTED_REASON);
            records.push(record);
            lines.push(JSON.stringify(record));
            await flush();
            continue;
          }
          let record: WorkerEvalRecord;
          try {
            record = await runWorkerEvalCase({
              fixture,
              runner,
              trial,
              workdirRoot: opts.workdirRoot,
              homeRoot: opts.homeRoot,
              tmpRoot: opts.tmpRoot,
              ...(opts.engineForRunner ? { engine: opts.engineForRunner(runner) } : {}),
              ...(harness === "pi" ? { piTimeoutMs } : opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
              logger: log,
              harness,
              ...(piDeployment ? { piDeployment } : {}),
              ...(piRouteName ? { piRouteName } : {}),
              ...(opts.piSessionDepsFor ? { piSessionDepsFor: opts.piSessionDepsFor } : {}),
              ...(opts.piInvokeForRoute && harness === "pi" && piDeployment
                ? { piInvoke: opts.piInvokeForRoute(piRouteName!) }
                : {}),
            });
          } catch (err) {
            const message = errorMessage(err);
            record = workerOuterError({
              fixtureName: fixture.name,
              harness,
              runnerName: runner.name,
              runnerModel: runner.model,
              trial,
              message,
              timeoutMs: piTimeoutMs,
              ...(piRouteName ? { piRouteName } : {}),
              ...(piSkipped ? { piSkipped } : {}),
            }) as unknown as WorkerEvalRecord;
          }
          if (budgetUsd !== undefined && record.spendUsd === null) {
            unmeasurable = true;
            records.push(record);
            lines.push(JSON.stringify(record));
            await flush();
            if (spendFile) await writeEvalSpendUnmeasurable(spendFile);
          } else if (record.spendUsd !== null) {
            spendSoFar += record.spendUsd;
            records.push(record);
            lines.push(JSON.stringify(record));
            await flush();
            if (spendFile) await writeEvalSpendFile(spendFile, spendSoFar);
          } else {
            records.push(record);
            lines.push(JSON.stringify(record));
            await flush();
          }
        }
      }
    }
  }
  if (unmeasurable) {
    if (spendFile) await writeEvalSpendUnmeasurable(spendFile);
    throw new Error(
      `eval budget unmeasurable: a run reported neither an allowance figure nor stated usage, so --budget-usd ${budgetUsd} cannot be enforced`
    );
  }
  if (spendFile) await writeEvalSpendFile(spendFile, spendSoFar);
  return records;
}

function printWorkerEvalHelp(): void {
  console.log(`jumi worker eval: run implement fixtures through the production implement path
without publishing. Operator-run only; nothing is scheduled.

Usage:
  bun run src/worker_eval.ts --out <output-dir> [--fixture <name>] [--runners <name1,name2>] [--trials <n>] [--harness legacy|pi|legacy,pi] [--pi-route <profile>] [--timeout-ms <n>] [--budget-usd <n>] [--spend-file <path>]

Fixtures are committed under src/eval_fixtures/. Each record in
<out>/results.jsonl carries fixture, harness (legacy|pi), runner, trial, verdict
(pass / fail / inconclusive), failed assertion names, the published closing
keyword and remaining list, hidden-check status, duration, image digest,
effective model, payer/route, wall time, usage (null when unknown),
spendUsd and spendSource (allowance | list-estimate | unknown).
Auth, quota, timeouts and harness crashes record inconclusive, never fail.
The legacy baseline runs exactly one explicitly selected runner (via --runners)
from a minimal catalog holding only that runner, with no fallback.
A Pi run needs JUMI_PI_PROFILES_FILE plus JUMI_PI_ALLOWED_ROUTES naming the
wired Go route; the fake forge reports the repo as public and allowedFetchHosts
is just that endpoint.
--budget-usd <n> stops starting new runs once spend reaches the budget; a run
already in progress is never killed, so the overshoot is at most one run.
Runs never started record inconclusive with inconclusiveReason
budget-exhausted (a run with no allowance figure and no stated usage instead
stops with budget-unmeasurable and a non-zero exit). Spend prefers the
provider's opencode.allowance figure, else a conservative list-price estimate
for muse-spark-1.3-contributor ($0.10/1M input incl. cached input, $0.20/1M
output incl. reasoning). --spend-file <path> shares one budget across evals:
each eval adds the file's spend to its own and writes the new total back.
--timeout-ms <n> sets the Pi session timeout (whole positive decimal integer
of milliseconds within the timer's range). Without it, OPENCODE_TIMEOUT_MS is
read, falling back to 14400000 ms (4 h, the shared production worker default).
The deployment's values (GitHub: 4 h worker) are passed explicitly; they are
not discovered automatically. Legacy-harness timeouts and row shape are unchanged.
See docs/pi-go-eval-comparison.md for the reproducible Pi Go comparison procedure.`);
}

export function parseWorkerEvalArgs(argv: string[]): {
  out?: string;
  fixture?: string;
  runners?: string[];
  trials: number;
  harness?: string;
  piRoute?: string;
  timeoutMs?: number;
  budgetUsd?: number;
  spendFile?: string;
  help: boolean;
} {
  let out: string | undefined;
  let fixture: string | undefined;
  let runners: string[] | undefined;
  let trials = 1;
  let harness: string | undefined;
  let piRoute: string | undefined;
  let timeoutMs: number | undefined;
  let budgetUsd: number | undefined;
  let spendFile: string | undefined;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--out" && i + 1 < argv.length) out = argv[++i];
    else if (arg.startsWith("--out=")) out = arg.slice("--out=".length);
    else if (arg === "--fixture" && i + 1 < argv.length) fixture = argv[++i];
    else if (arg.startsWith("--fixture=")) fixture = arg.slice("--fixture=".length);
    else if (arg === "--runners" && i + 1 < argv.length) {
      runners = argv[++i]
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith("--runners=")) {
      runners = arg
        .slice("--runners=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--trials" && i + 1 < argv.length) {
      const parsed = Number.parseInt(argv[++i] ?? "", 10);
      if (Number.isFinite(parsed) && parsed > 0) trials = parsed;
    } else if (arg.startsWith("--trials=")) {
      const parsed = Number.parseInt(arg.slice("--trials=".length), 10);
      if (Number.isFinite(parsed) && parsed > 0) trials = parsed;
    } else if (arg === "--harness" && i + 1 < argv.length) harness = argv[++i];
    else if (arg.startsWith("--harness=")) harness = arg.slice("--harness=".length);
    else if (arg === "--pi-route" && i + 1 < argv.length) piRoute = argv[++i];
    else if (arg.startsWith("--pi-route=")) piRoute = arg.slice("--pi-route=".length);
    else if (arg === "--timeout-ms") {
      if (i + 1 >= argv.length) throw new Error("Missing --timeout-ms <n>");
      timeoutMs = parsePiEvalTimeoutMs(argv[++i]);
    } else if (arg.startsWith("--timeout-ms=")) timeoutMs = parsePiEvalTimeoutMs(arg.slice("--timeout-ms=".length));
    else if (arg === "--budget-usd") {
      if (i + 1 >= argv.length) throw new Error("Missing --budget-usd <n>");
      budgetUsd = parseEvalBudgetUsd(argv[++i]);
    } else if (arg.startsWith("--budget-usd=")) budgetUsd = parseEvalBudgetUsd(arg.slice("--budget-usd=".length));
    else if (arg === "--spend-file" && i + 1 < argv.length) spendFile = argv[++i];
    else if (arg.startsWith("--spend-file=")) spendFile = arg.slice("--spend-file=".length);
    else if (arg === "--") break;
  }
  return { out, fixture, runners, trials, harness, piRoute, timeoutMs, budgetUsd, spendFile, help };
}

function loadWorkerEvalCliRunners(runnerNames: string[] | undefined): NamedRunner[] {
  return loadEvalLegacyRunners(runnerNames);
}

async function main(): Promise<void> {
  const args = parseWorkerEvalArgs(process.argv.slice(2));
  if (args.help) {
    printWorkerEvalHelp();
    return;
  }
  if (!args.out) {
    printWorkerEvalHelp();
    throw new Error("Missing required --out");
  }
  const env = process.env as Record<string, string | undefined>;
  const harnesses = parseEvalHarness(args.harness);
  if (harnesses.includes("pi")) {
    const keyResolution = resolvePiGoApiKey();
    if (!keyResolution.key) {
      throw new Error(piGoMissingKeyMessage(keyResolution.filePath, keyResolution.fileError));
    }
  }
  const allNames = await listWorkerEvalFixtures();
  const names = args.fixture ? [args.fixture] : allNames;
  const fixtures: LoadedWorkerEvalFixture[] = [];
  for (const name of names) {
    fixtures.push(await loadWorkerEvalFixture(name));
  }
  const runners = loadWorkerEvalCliRunners(args.runners);
  const workdirRoot = join(env.WORKDIR ?? "/work", "jumi-worker-eval");
  const homeRoot = env.HOME?.trim() ? env.HOME : "/data";
  const tmpRoot = process.env.TMPDIR?.trim() ? process.env.TMPDIR : tmpdir();
  await ensureEvalRoots([workdirRoot, join(homeRoot, "jumi-worker-eval-homes"), join(tmpRoot, "jumi-worker-eval")]);
  const piTimeoutMs = harnesses.includes("pi")
    ? resolvePiEvalTimeoutMs({ flag: args.timeoutMs, env, defaultMs: WORKER_PI_EVAL_TIMEOUT_MS_DEFAULT })
    : undefined;
  // Rehearsal seam (jumi#1486): the key check and fixture loads above
  // and the route resolution here are the real pre-model steps; only
  // then are supplied records written instead of a Pi session.
  const rehearsalSpec = harnesses.includes("pi") ? evalRehearsalSpecFromEnv() : undefined;
  if (rehearsalSpec) {
    const deployment = loadEvalPiDeployment();
    const resolved = args.piRoute ? resolveEvalPiRouteNamed(args.piRoute, deployment) : resolveEvalPiRoute(deployment);
    const routeFields = rehearsalRouteFields(resolved, piTimeoutMs);
    const records: WorkerEvalRecord[] = [];
    for (const fixture of fixtures) {
      for (let trial = 1; trial <= args.trials; trial++) {
        const verdict = rehearsalVerdict(rehearsalSpec, `worker/${fixture.name}/single`, trial);
        records.push({
          fixture: fixture.name,
          harness: "pi",
          trial,
          verdict,
          failedAssertions: verdict === "pass" ? [] : ["rehearsal-case-failed"],
          jobStatus: "pr",
          closingKeyword: verdict === "pass" ? (fixture.expected?.closingKeyword ?? "fixes") : "none",
          remaining: [],
          prBody: "",
          hiddenCheck: verdict === "pass" ? "pass" : "fail",
          noSentinels: true,
          pushedSha: null,
          baseSha: "unknown",
          ...routeFields,
        });
      }
    }
    await writeEvalRehearsalResults({
      outDir: args.out,
      records: records as unknown as Array<Record<string, unknown>>,
      ...(args.spendFile ? { spendFile: args.spendFile } : {}),
    });
    console.log(`[worker-eval] rehearsal: wrote ${records.length} supplied records -> ${args.out}/results.jsonl`);
    return;
  }
  const records = await runWorkerEval({
    fixtures,
    runners,
    trials: args.trials,
    outDir: args.out,
    workdirRoot,
    homeRoot: join(homeRoot, "jumi-worker-eval-homes"),
    tmpRoot: join(tmpRoot, "jumi-worker-eval"),
    harnesses,
    ...(args.piRoute ? { piRouteName: args.piRoute } : {}),
    ...(piTimeoutMs !== undefined ? { piTimeoutMs } : {}),
    ...(args.budgetUsd !== undefined ? { budgetUsd: args.budgetUsd } : {}),
    ...(args.spendFile ? { spendFile: args.spendFile } : {}),
    logger: (message) => console.log(`[worker-eval] ${message}`),
  });
  const totalSpend = records.reduce((sum, r) => sum + (r.spendUsd ?? 0), 0);
  const budgetSuffix =
    args.budgetUsd !== undefined
      ? ` spend $${totalSpend.toFixed(6)} / budget $${args.budgetUsd}`
      : ` spend $${totalSpend.toFixed(6)}`;
  const summary = records.map((r) => `${r.fixture}/${r.harness}/${r.runner}#${r.trial}:${r.verdict}`).join(" ");
  console.log(`[worker-eval] done: ${records.length} records -> ${args.out}/results.jsonl${budgetSuffix} ${summary}`);
  if (records.some((r) => r.inconclusiveReason === EVAL_BUDGET_UNMEASURABLE_REASON)) {
    throw new Error("eval budget unmeasurable: a run reported neither an allowance figure nor stated usage");
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[worker-eval] ${errorMessage(err)}`);
    process.exit(1);
  });
}
