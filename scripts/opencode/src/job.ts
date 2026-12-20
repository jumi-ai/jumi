import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { loadConfig, overlaySecretsFromFile, SECRETS_FILE_ENV, type ServiceConfig, scrubSecretEnv } from "./config.ts";
import { createForge } from "./forge.ts";
import type { IssueApi } from "./gitea_issues.ts";
import { logGithubRequests } from "./github_metrics.ts";
import { JOB_ID_ENV } from "./job_env.ts";
import { openJobLedgerWithRetry } from "./job_ledger_retry.ts";
import { refuseAgyJobMode, refuseXaiOAuth } from "./job_requirements.ts";
import { ensureOpenCodeWellKnownAuth } from "./opencode_auth.ts";
import type { ReviewApi } from "./review.ts";
import {
  type JobKind,
  openPgReviewJobStoreForJob,
  type ReviewJobRecord,
  type ReviewJobStore,
  type RoleGateRole,
} from "./review_jobs.ts";
import { patchActiveRunUsageTiming } from "./run_usage.ts";
import { RunnerCooldownStore } from "./runner_cooldown.ts";
import { orderedRunners } from "./runners.ts";
import { processEngineTick, type RunReviewJobExtras } from "./server.ts";
import { installProcessShutdown } from "./shutdown.ts";
import { errorMessage } from "./util/error.ts";
import { processWorkerTick, type RunWorkerJobExtras } from "./worker.ts";
import type { WorkerConfig } from "./worker_config.ts";
import { loadWorkerConfig } from "./worker_config.ts";
import type { checkoutPullRequestWorkspace } from "./workspace.ts";

export {
  JOB_LEDGER_OPEN_INITIAL_DELAY_MS,
  JOB_LEDGER_OPEN_MAX_DELAY_MS,
  JOB_LEDGER_OPEN_TIMEOUT_MS,
  openJobLedgerWithRetry,
} from "./job_ledger_retry.ts";
export { JOB_ID_ENV };

export function parseJobId(value: string | undefined): number {
  const raw = (value ?? "").trim();
  if (!raw) throw new Error(`Missing required environment variable: ${JOB_ID_ENV}`);
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new Error(`Invalid ${JOB_ID_ENV}: ${raw}`);
  return id;
}

async function persistOneShotCooldowns(
  store: ReviewJobStore,
  role: RoleGateRole,
  cooldowns: RunnerCooldownStore
): Promise<void> {
  const nowMs = Date.now();
  let active: ReturnType<RunnerCooldownStore["activeEntries"]>;
  try {
    active = cooldowns.activeEntries(nowMs);
  } catch {
    return;
  }
  for (const e of active) {
    try {
      if (typeof store.recordRunnerCooldown !== "function") return;
      await store.recordRunnerCooldown(role, e.runner, e.untilMs, e.reason, e.source, e.fingerprint ?? null);
    } catch {
      // Fail-open: never fail the Job on persistence.
    }
  }
}

function roleForKind(kind: JobKind): RoleGateRole {
  return kind === "review" ? "engine" : "worker";
}

function oneShotLeasedBy(role: RoleGateRole): string {
  return `job-${role}-${process.pid}-${crypto.randomUUID()}`;
}

function proxyStoreForOneShot(
  real: ReviewJobStore,
  jobId: number,
  kind: JobKind,
  lastReason: { reason?: string }
): ReviewJobStore {
  const customLease = async (
    leasedBy: string,
    leaseMs: number,
    now = new Date(),
    kinds?: readonly JobKind[]
  ): Promise<ReviewJobRecord | undefined> => {
    if (kinds && kinds.length > 0 && !kinds.includes(kind)) {
      lastReason.reason = `row ${jobId} kind ${kind} not in requested kinds`;
      return undefined;
    }
    const res = await real.leaseJobById(jobId, leasedBy, leaseMs, now);
    if (res.leased) return res.row;
    lastReason.reason = res.reason;
    return undefined;
  };
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === "lease") return customLease;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ReviewJobStore;
}

export interface OneShotRunOptions {
  store: ReviewJobStore;
  jobId: number;
  engineConfig: ServiceConfig;
  workerConfig: WorkerConfig;
  api: ReviewApi & IssueApi;
  logger?: (message: string) => void;
  abortSignal?: AbortSignal;
  leasedBy?: string;
  engineExtras?: RunReviewJobExtras;
  workerExtras?: RunWorkerJobExtras;
  fetchImpl?: typeof fetch;
}

export interface OneShotResult {
  exitCode: 0 | 1 | 2;
  reason: string;
}

function logDefault(message: string) {
  console.log(`[job] ${message}`);
}

/**
 * A tick that returns `"processed"` swallowed its ledger errors into that
 * status, so a dead ledger after the lease would still look like success and
 * the Job would exit 0 while the row never reached a ledger-understood state.
 * Re-read the row: exit non-zero when the ledger is unreachable now, or when
 * the row is still leased to us (nothing was published, requeued, or
 * released). A requeue (`queued`) or terminal state exits 0.
 */
async function verifyRowSettled(
  store: ReviewJobStore,
  jobId: number,
  leasedBy: string,
  log: (message: string) => void
): Promise<OneShotResult> {
  let current: ReviewJobRecord | undefined;
  try {
    current = await store.get(jobId);
  } catch (err) {
    const message = errorMessage(err);
    log(`ledger unreachable verifying row ${jobId}: ${message}`);
    return { exitCode: 1, reason: "ledger unreachable" };
  }
  if (current && current.state === "leased" && current.leasedBy === leasedBy) {
    log(`row ${jobId} still leased after run, ledger state unclear, exiting 1`);
    return { exitCode: 1, reason: "ledger state unclear" };
  }
  return { exitCode: 0, reason: "processed" };
}

/**
 * Full-clone checkout for one-shot reviews: no `_review-mirrors` cache, no
 * `--reference`. Every job pod starts empty, so the clone is the full history.
 * Times the clone for the per-run ledger data.
 */
export async function oneShotWorkspacePreparer(
  opts: {
    workdir: string;
    repo: { owner: { login: string }; name: string; full_name: string; clone_url: string };
    pr: { number: number; head: { sha: string; ref: string }; base: { sha: string; ref: string } };
    giteaUrl: string;
    username: string;
    token: string;
    logger?: (message: string) => void;
    abortSignal?: AbortSignal;
  },
  timing: { cloneSeconds?: number }
): Promise<void> {
  const start = Date.now();
  const workspace = await import("./workspace.ts");
  const configArgs = workspace.gitConfigArgs();
  const auth = { giteaUrl: opts.giteaUrl, username: opts.username, token: opts.token };
  const env = workspace.gitEnv(auth);
  const signal = opts.abortSignal;
  const runConfiguredGit = (args: string[], runOpts: { cwd: string; env: Record<string, string | undefined> }) =>
    signal
      ? workspace.runGit([...configArgs, ...args], { ...runOpts, signal })
      : workspace.runGit([...configArgs, ...args], runOpts);
  const cloneUrl = workspace.validateCloneUrl(opts.repo.clone_url, opts.giteaUrl);
  const parent = dirname(opts.workdir);
  await mkdir(parent, { recursive: true });
  await rm(opts.workdir, { recursive: true, force: true });
  opts.logger?.(`Cloning ${opts.repo.full_name} (one-shot full clone)`);
  await runConfiguredGit(["clone", workspace.gitRemoteUrl(cloneUrl, auth), opts.workdir], { cwd: parent, env });
  await runConfiguredGit(
    ["fetch", "origin", `+refs/heads/${opts.pr.base.ref}:refs/remotes/origin/${opts.pr.base.ref}`],
    {
      cwd: opts.workdir,
      env,
    }
  );
  await runConfiguredGit(["branch", "--force", "jumi/target", opts.pr.base.sha], { cwd: opts.workdir, env });
  try {
    await runConfiguredGit(
      ["fetch", "origin", `+refs/pull/${opts.pr.number}/head:refs/remotes/origin/pr/${opts.pr.number}/head`],
      {
        cwd: opts.workdir,
        env,
      }
    );
  } catch {
    await runConfiguredGit(
      ["fetch", "origin", `+refs/heads/${opts.pr.head.ref}:refs/remotes/origin/${opts.pr.head.ref}`],
      {
        cwd: opts.workdir,
        env,
      }
    );
  }
  await runConfiguredGit(["checkout", "--force", "-B", `jumi/pr-${opts.pr.number}`, opts.pr.head.sha], {
    cwd: opts.workdir,
    env,
  });
  timing.cloneSeconds = (Date.now() - start) / 1000;
  patchActiveRunUsageTiming({ cloneSeconds: timing.cloneSeconds });
  opts.logger?.(`one-shot clone took ${timing.cloneSeconds.toFixed(2)}s`);
}

export async function runOneShotJob(options: OneShotRunOptions): Promise<OneShotResult> {
  const log = options.logger ?? logDefault;
  let row: ReviewJobRecord | undefined;
  try {
    row = await options.store.get(options.jobId);
  } catch (err) {
    log(`ledger unreachable getting row ${options.jobId}: ${errorMessage(err)}`);
    return { exitCode: 1, reason: "ledger unreachable" };
  }
  if (!row) {
    log(`row ${options.jobId} not found, exiting 0`);
    return { exitCode: 0, reason: "row not found" };
  }
  const kind = row.kind;
  const role = roleForKind(kind);
  const config = kind === "review" ? options.engineConfig : options.workerConfig;
  // Pi mode dispatches inside the ticks (same lease, same settle); a Pi
  // failure there never starts a legacy process.
  const chain = orderedRunners(config);
  const opencodeConfigPath = (config as { opencodeConfig?: string }).opencodeConfig;
  const wellKnownUrl = (config as { opencodeWellKnownUrl?: string }).opencodeWellKnownUrl;
  const agyRefusal = refuseAgyJobMode({
    chain,
    independentReview: (config as { independentReview?: import("./runners.ts").IndependentReviewConfig })
      .independentReview,
  });
  if (agyRefusal.refused) {
    log(agyRefusal.reason ?? "Antigravity refused in one-shot jobs");
    return { exitCode: 2, reason: agyRefusal.reason ?? "Antigravity refused in one-shot jobs" };
  }
  const refusal = await refuseXaiOAuth({
    chain,
    independentReview: (config as { independentReview?: import("./runners.ts").IndependentReviewConfig })
      .independentReview,
    opencodeConfigPath,
    wellKnownUrl,
    fetchImpl: options.fetchImpl,
    logger: log,
  });
  if (refusal.refused) {
    log(refusal.reason ?? "xAI OAuth refused");
    return { exitCode: 2, reason: refusal.reason ?? "xAI OAuth refused" };
  }

  const leasedBy = options.leasedBy ?? oneShotLeasedBy(role);
  const lastReason: { reason?: string } = {};
  const proxy = proxyStoreForOneShot(options.store, options.jobId, kind, lastReason);

  if (kind === "review") {
    const timing: { cloneSeconds?: number } = {};
    const wrappedPreparer = async (preparerOpts: Parameters<typeof checkoutPullRequestWorkspace>[0]) => {
      if (options.engineExtras?.workspacePreparer) {
        const start = Date.now();
        await options.engineExtras.workspacePreparer(preparerOpts);
        timing.cloneSeconds = (Date.now() - start) / 1000;
        patchActiveRunUsageTiming({ cloneSeconds: timing.cloneSeconds });
        return;
      }
      await oneShotWorkspacePreparer(
        {
          workdir: preparerOpts.workdir,
          repo: preparerOpts.repo,
          pr: preparerOpts.pr,
          giteaUrl: preparerOpts.giteaUrl,
          username: preparerOpts.username,
          token: preparerOpts.token,
          logger: preparerOpts.logger,
          abortSignal: preparerOpts.abortSignal ?? options.abortSignal ?? options.engineExtras?.abortSignal,
        },
        timing
      );
    };
    const runnerCooldowns = options.engineExtras?.runnerCooldowns ?? new RunnerCooldownStore();
    try {
      const result = await processEngineTick(
        proxy,
        options.engineConfig,
        options.api,
        leasedBy,
        {
          ...options.engineExtras,
          runnerCooldowns,
          abortSignal: options.abortSignal ?? options.engineExtras?.abortSignal,
          processShutdownSignal:
            options.abortSignal ?? options.engineExtras?.processShutdownSignal ?? options.engineExtras?.abortSignal,
          workspacePreparer: wrappedPreparer,
        },
        log
      );
      if (result === "idle") {
        log(lastReason.reason ?? "row could not be leased, exiting 0");
        return { exitCode: 0, reason: lastReason.reason ?? "idle" };
      }
      await persistOneShotCooldowns(proxy, "engine", runnerCooldowns);
      return verifyRowSettled(options.store, options.jobId, leasedBy, log);
    } catch (err) {
      await persistOneShotCooldowns(proxy, "engine", runnerCooldowns);
      const message = errorMessage(err);
      log(`one-shot review failed: ${message}`);
      return { exitCode: 1, reason: message };
    }
  }

  const workerCooldowns = options.workerExtras?.runnerCooldowns ?? new RunnerCooldownStore();
  try {
    const { standingPodRuntime } = await import("./runtime.ts");
    const realRuntime = options.workerExtras?.runtime ?? standingPodRuntime;
    const wrappedRuntime = {
      ...realRuntime,
      ensureBareCache: async (loop: never, ensureOpts: never) => {
        // One-shot pods start empty: no shared bare cache is added. The local
        // cache (if any) lives in this pod's emptyDir only. Time it for the
        // per-run data even though it starts empty.
        const start = Date.now();
        await (realRuntime.ensureBareCache as (l: never, o: never) => Promise<void>)(loop, ensureOpts);
        patchActiveRunUsageTiming({ cloneSeconds: (Date.now() - start) / 1000 });
      },
      attachIssueWorktree: async (loop: never, attachOpts: never) => {
        const start = Date.now();
        try {
          return await (realRuntime.attachIssueWorktree as unknown as (l: never, o: never) => Promise<never>)(
            loop,
            attachOpts
          );
        } finally {
          patchActiveRunUsageTiming({ cloneSeconds: (Date.now() - start) / 1000 });
        }
      },
    };
    const result = await processWorkerTick(
      proxy,
      options.workerConfig,
      options.api,
      leasedBy,
      {
        ...options.workerExtras,
        runnerCooldowns: workerCooldowns,
        abortSignal: options.abortSignal ?? options.workerExtras?.abortSignal,
        processShutdownSignal:
          options.abortSignal ?? options.workerExtras?.processShutdownSignal ?? options.workerExtras?.abortSignal,
        runtime: wrappedRuntime as never,
      },
      log
    );
    if (result === "idle") {
      log(lastReason.reason ?? "row could not be leased, exiting 0");
      return { exitCode: 0, reason: lastReason.reason ?? "idle" };
    }
    await persistOneShotCooldowns(proxy, "worker", workerCooldowns);
    return verifyRowSettled(options.store, options.jobId, leasedBy, log);
  } catch (err) {
    await persistOneShotCooldowns(proxy, "worker", workerCooldowns);
    const message = errorMessage(err);
    log(`one-shot worker failed: ${message}`);
    return { exitCode: 1, reason: message };
  }
}

type JobEnv = Record<string, string | undefined>;

/**
 * Load the engine and worker configs from a single secrets-file read.
 *
 * `entrypoint.sh` writes forge secrets to `$JUMI_SECRETS_FILE` and execs the
 * job. The shared overlay unlinks the file on read, so calling `loadConfig`
 * then `loadWorkerConfig` against `process.env` would delete the file on the
 * first call and fail the second with ENOENT. Resolve once here and hand the
 * resolved env (without `JUMI_SECRETS_FILE`) to both loaders.
 */
export function loadJobConfigs(env: JobEnv = process.env): {
  engineConfig: ServiceConfig;
  workerConfig: WorkerConfig;
} {
  const resolved = overlaySecretsFromFile(env);
  delete process.env[SECRETS_FILE_ENV];
  const engineConfig = loadConfig({ ...resolved, JUMI_ROLE: "engine" });
  const workerConfig = loadWorkerConfig(resolved, { requireWebhookSecret: false });
  return { engineConfig, workerConfig };
}

async function main(): Promise<void> {
  const logger = (message: string) => console.log(`[job] ${message}`);
  let jobId: number;
  let databaseUrl: string;
  try {
    jobId = parseJobId(process.env[JOB_ID_ENV]);
    databaseUrl = process.env.DATABASE_URL ?? "";
    if (!databaseUrl) throw new Error("Missing required environment variable: DATABASE_URL");
  } catch (err) {
    console.error(`[job] ${errorMessage(err)}`);
    process.exit(1);
  }
  // No HTTP, no probes, no reclaim, no migration (job-mode opener below never
  // migrates). No xAI grant adoption or file sibling cleanup: HOME is empty.
  // No Antigravity grant either: one-shot jobs refuse type:agy runners, whose
  // login is one interactive grant per ordinal, so the chain must lead with a
  // runner that has a static or published credential.
  // Long-running mode stays as it is.
  // Load configs before opening the ledger so a bad config fails fast and the
  // single secrets-file read happens before anything else can reopen it.
  // Scrub only after loading, like server/worker/control: the configs hold
  // copies and process.env must still carry the secrets (or the file path)
  // while they load.
  let engineConfig: ServiceConfig;
  let workerConfig: WorkerConfig;
  try {
    ({ engineConfig, workerConfig } = loadJobConfigs(process.env));
  } catch (err) {
    console.error(`[job] bad config: ${errorMessage(err)}`);
    process.exit(1);
  }
  scrubSecretEnv();

  const shutdown = new AbortController();
  installProcessShutdown(shutdown, logger);

  let store: ReviewJobStore;
  try {
    store = await openJobLedgerWithRetry(() => openPgReviewJobStoreForJob(databaseUrl!), {
      logger: (message) => console.error(`[job] ${message}`),
      signal: shutdown.signal,
    });
  } catch (err) {
    if (shutdown.signal.aborted) {
      // SIGTERM/SIGINT during the startup wait is the pre-lease idle case:
      // no row was leased, so exit 0 (the README shutdown contract) and let
      // dispatch delete a succeeded Job, leaving the row queued with no
      // attempt spent. Exiting 1 here would make dispatch force-expire the
      // still-queued row and burn an attempt on work that never ran.
      console.log(
        `[job] shutdown during ledger startup: ${errorMessage(err)}; exiting 0 with the row still queued and unleased`
      );
      process.exit(0);
    }
    console.error(`[job] ledger unreachable: ${errorMessage(err)}`);
    process.exit(1);
  }

  try {
    await ensureOpenCodeWellKnownAuth({
      home: engineConfig.home,
      url: engineConfig.opencodeWellKnownUrl,
      key: engineConfig.opencodeWellKnownKey,
      token: engineConfig.opencodeWellKnownToken,
      logger,
    });
  } catch (err) {
    console.error(`[job] well-known auth failed: ${errorMessage(err)}`);
    process.exit(1);
  }

  const api = createForge({ ...engineConfig, component: "job" });
  const abort = new AbortController();
  const onShutdownAbort = () => abort.abort();
  if (shutdown.signal.aborted) onShutdownAbort();
  else shutdown.signal.addEventListener("abort", onShutdownAbort, { once: true });

  // Ordered shutdown for the one-shot pod: abort, wait for the child to stop,
  // then release the lease (the tick owns the release after its await), then
  // exit 0 so the Job does not look dead. The shared `installProcessShutdown`
  // above only aborts; the wait+release happen inside the tick.
  let result: OneShotResult;
  try {
    result = await runOneShotJob({
      store,
      jobId: jobId!,
      engineConfig,
      workerConfig,
      api,
      logger,
      abortSignal: abort.signal,
    });
  } catch (err) {
    console.error(`[job] failed: ${errorMessage(err)}`);
    logGithubRequests(logger, "job");
    process.exit(1);
  }

  if (result.exitCode === 0) {
    logger(`${result.reason}`);
    logGithubRequests(logger, "job");
    process.exit(0);
  }
  console.error(`[job] ${result.reason}`);
  logGithubRequests(logger, "job");
  process.exit(result.exitCode);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[job] Fatal error:", err);
    process.exit(1);
  });
}
