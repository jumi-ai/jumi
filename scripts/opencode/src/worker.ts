import { resolveApiKeyUsdCap } from "./api_key_spend.ts";
import { deleteCheckpointForIssueViaForge } from "./checkpoint.ts";
import {
  ciStatePath,
  claimFilePath,
  conflictStatePath,
  deleteClaim,
  followUpStatePath,
  isPidAlive,
  readClaim,
  stuckStatePath,
  syncHomeSkipLatch,
} from "./claim.ts";
import { implementConflict } from "./conflict.ts";
import { recordJobCompleted } from "./control_metrics.ts";
import { logDiagnostic } from "./diagnostics.ts";
import { thrownRunner } from "./engine.ts";
import { resolveWorkerHeld } from "./exhausted_hold.ts";
import { implementFollowUp, parsePrHeadChangedReason } from "./followup.ts";
import { payloadGenerationOf } from "./followup_wake_causes.ts";
import { createForge } from "./forge.ts";
import { forgeCapabilities } from "./forge_capabilities.ts";
import { type IssueApi, upsertWorkerComment } from "./gitea_issues.ts";
import { GITHUB_PR_READ_EXHAUSTED_REASON } from "./github_pr_read.ts";
import { handleGithubPrReadTickError } from "./github_pr_read_tick.ts";
import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import { pickupPolicyForForge } from "./github_webhook.ts";
import { type HandoffStore, handoffsFor } from "./handoff.ts";
import { harnessModeMatches, normalizeHarnessMode } from "./harness_mode.ts";
import { settleHeldCancelThroughGate } from "./hold_cancel.ts";
import { abandonProvenanceIntent, cancelIssueWork, implementIssue, issueJobKey } from "./implement.ts";
import { type InfraCircuitBreaker, isInfraFailure } from "./infra.ts";
import { piSeamsWithClock } from "./infra_reconcile.ts";
import {
  bindIssueWorkAdmissionForWorker,
  releaseIssueWorkOnLimitWait,
  settleIssueWorkTerminal,
  syncIssueWorkDeploymentForTick,
} from "./issue_work_admission.ts";
import {
  finishLimitWaitCommentsForRepo,
  reconcileLimitWaitCommentForRow,
  reconcileLimitWaitCommentsOnTick,
  reconcileResumedLimitWaitCommentForRow,
} from "./limit_wait_comment.ts";
import {
  bindActiveModelRunLease,
  isModelRunLimitWaitError,
  resolveModelRunLimit,
  runWithModelRunRecorder,
  setActiveModelAdmittedCallback,
} from "./model_run_limit.ts";
import { settleModelRunLimitWait } from "./model_run_wait.ts";
import { loadOwnerLoginLists } from "./owner_login_lists.ts";
import { ownerPolicyField } from "./owner_required_gate.ts";
import { isPiConflictBaseMovedError } from "./pi_conflict_retry.ts";
import { settlePiCreditFailure } from "./pi_credit_flow.ts";
import {
  admitFreshGithubPiIssueJob,
  isPiFreshPrLookupError,
  settlePiFreshPrLookupRetry,
} from "./pi_fresh_pr_admission.ts";
import {
  assertPiShutdownReleaseSettled,
  isPiShutdownInterrupted,
  releasePiShutdownLease,
} from "./pi_shutdown_contract.ts";
import { dueLeaseCurrent, handlePiVisibilityTickError } from "./pi_visibility_tick.ts";
import { conflictJobIfUnmergeable, pushedPrNumber } from "./pickup.ts";
import { parseSkipWhy } from "./pr_decision.ts";
import { ReviewQueue } from "./queue.ts";
import { isQuotaWaitError, type QuotaCooldown } from "./quota.ts";
import { prepareQuotaRuntime } from "./quota_ledger.ts";
import { deriveRepoPolicy } from "./repo_policy.ts";
import {
  effectiveLeaseMs,
  effectiveTimeoutMsForKind,
  loadDefaultBranchSettings,
  REPO_MODE_DISABLED_NOTE,
  REPO_MODE_OFF_REASON,
  REPO_MODE_REVIEW_ONLY_REASON,
  type RepoMode,
  type RepoSettingsFileApi,
  type RepoSettingsLoad,
  resolveRepoMode,
} from "./repo_settings.ts";
import {
  HEARTBEAT_MS,
  isMarkCancelledRefusedError,
  issueJobFromRecord,
  type ReviewJobRecord,
  type ReviewJobStore,
  WORKER_JOB_KINDS,
  workerJobKey,
} from "./review_jobs.ts";
import { finishReviewLimitWaitsForRepo, reconcileReviewLimitWaitOnTick } from "./review_limit_wait.ts";
import { defaultForgeIdentity } from "./review_meta.ts";
import { clearSitBestEffort, normalizeSitReason, rememberSitBestEffort } from "./router_sits.ts";
import { setActiveRunUsageRecording } from "./run_usage.ts";
import { runnerAuthFingerprints } from "./runner_cooldown.ts";
import { orderedRunners, runnerNameForStamp } from "./runners.ts";
import { type StandingPodRuntime, standingPodRuntime } from "./runtime.ts";
import { releaseLeaseOnShutdown } from "./shutdown.ts";
import { type SkipLatchStore, skipLatchesFor } from "./skip_latches.ts";
import { MERGE_DEFAULT_STUCK_TEXT } from "./skip_why_texts.ts";
import { describeTriedRunnersSuffix } from "./sticky_failure.ts";
import { runWithQuotaRuntime } from "./subscription_quota.ts";
import type { HoldStatusPort } from "./suggestion_hold.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import { createOwnedWorkerCancelSettler, type OwnedWorkerCancelSettler, sameWork } from "./worker_cancel_settle.ts";
import type { WorkerConfig } from "./worker_config.ts";
import { createDispatchFence } from "./worker_dispatch_fence.ts";
import { publishWorkerFailureRow } from "./worker_failure_publish.ts";
import {
  finishCancelledWorkerCleanup,
  settleWorkerGenericFailure,
  settleWorkerInfraFailure,
  type WorkerInfraSettleOpts,
} from "./worker_infra_settle.ts";
import { decodeWorkerJobIntent, settleInvalidWorkerJobIntent } from "./worker_intent.ts";
import {
  fencedSkipLatchesForWorkerJob,
  settleWorkerLatchFenceFailure,
  type WorkerLatchFenceFailure,
} from "./worker_latch_fence.ts";
import {
  abandonWorkerProvenance,
  rependWorkerProvenance,
  settleWorkerProvenanceForResult,
} from "./worker_provenance.ts";
import { settleWorkerGithubRateLimit } from "./worker_rate_limit.ts";
import { settleWorkerVisibilityExhausted } from "./worker_visibility_settle.ts";
import { gitAuthResolverFor } from "./workspace.ts";

export { issueJobKey };

export function isStrictMergeOnlyFollowUpJob(job: {
  mode?: string;
  mergeOnly?: boolean;
  strictRefresh?: boolean;
}): boolean {
  return job.mode === "follow-up" && job.mergeOnly === true && job.strictRefresh === true;
}

export interface WorkerQueueLike {
  enqueue(job: IssueJob): { key: string; queued: boolean } | Promise<{ key: string; queued: boolean }>;
}

export interface RunWorkerJobExtras {
  implement?: typeof implementIssue;
  followUp?: typeof implementFollowUp;
  conflict?: typeof implementConflict;
  heartbeatMs?: number;
  abortSignal?: AbortSignal;
  /** One-shot process SIGTERM/SIGINT only (never the shared/lease-loss signal). */
  processShutdownSignal?: AbortSignal;
  breaker?: InfraCircuitBreaker;
  quotaCooldown?: QuotaCooldown;
  runnerCooldowns?: import("./runner_cooldown.ts").RunnerCooldownStore;
  runnerCooldownConfig?: import("./runner_cooldown.ts").RunnerCooldownConfig;
  cooldownNowMs?: () => number;
  /** Current credential fingerprints by runner name; clears auth cooldowns on rotation. */
  authFingerprints?: Record<string, string | undefined>;
  /** Shared subscription quota readings and limits for rest enforcement. */
  quotaRuntime?: import("./subscription_quota.ts").QuotaRuntime;
  now?: () => number;
  /** One-shot jobs inject a full-clone runtime (no shared cache). Long-running keeps the standing pod. */
  runtime?: StandingPodRuntime;
  /**
   * Pi session seams (loopback doubles in tests). Production passes none and
   * builds the real Go session. Type-only: the Pi modules load dynamically
   * on the pi path, never on legacy.
   */
  piSeams?: import("./pi_jobs.ts").PiJobSeams;
  /**
   * Pi deployment override (tests). Production resolves it from the process
   * environment inside the pi branch.
   */
  piDeployment?: import("./pi_jobs.ts").PiDeployment;
  /** Injected merge-default recovery probe (tests). Production runs the real git probe. */
  mergeDefaultRecoveryProbe?: import("./merge_default_recovery.ts").MergeDefaultProbe;
}

function log(message: string) {
  console.log(`[worker] ${message}`);
}

/**
 * Mint a fresh owner token for one persistent-worker tick (`<workerId>:<uuid>`).
 * The `:` suffix keeps the legacy exact-id `isLeased` check working while a
 * stale holder can never match the new holder. Never begins with the reclaim
 * prefix; heartbeat/completion/release/expiry keep the persisted token.
 */
export function mintWorkerTickToken(workerId: string): string {
  try {
    return `${workerId}:${crypto.randomUUID()}`;
  } catch {
    return `${workerId}:${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
  }
}

/** Device-login `isLeased` match: exact legacy id or any `<workerId>:<uuid>` token. */
export function isWorkerTickOwner(leasedBy: string | null | undefined, workerId: string): boolean {
  if (!leasedBy) return false;
  return leasedBy === workerId || leasedBy.startsWith(`${workerId}:`);
}

export interface PersistentWorkerTickDeps {
  store: ReviewJobStore;
  config: WorkerConfig;
  api: IssueApi;
  workerId: string;
  extras?: RunWorkerJobExtras;
  logger?: (message: string) => void;
  aborts?: Map<string, AbortController>;
  pids?: Map<string, number>;
}

/**
 * One persistent-worker loop iteration: reclaim, then lease with a fresh
 * per-tick token. The run loop (not the test) owns minting; callers pass the
 * stable `workerId` and get the minted token back.
 */
export async function runPersistentWorkerTick(
  deps: PersistentWorkerTickDeps
): Promise<{ leasedBy: string; result: "idle" | "processed" }> {
  const logger = deps.logger ?? log;
  await reclaimExpiredWorkerJobs(deps.store, deps.config.maxJobAttempts, logger, {
    api: deps.api,
    botUsername: deps.config.botUsername,
  });
  const leasedBy = mintWorkerTickToken(deps.workerId);
  const result = await processWorkerTick(
    deps.store,
    deps.config,
    deps.api,
    leasedBy,
    deps.extras ?? {},
    logger,
    deps.aborts,
    deps.pids
  );
  return { leasedBy, result };
}

/**
 * Repository timeouts for one worker job, read once from the default branch
 * at job start. A change does not affect an already running job. Fail-open to
 * deployment defaults when the file is missing, invalid, or unreadable.
 */
export async function resolveWorkerTimeouts(
  api: RepoSettingsFileApi,
  config: Pick<
    WorkerConfig,
    | "opencodeTimeoutMs"
    | "opencodeTimeoutMaxMs"
    | "followupTimeoutMs"
    | "followupTimeoutMaxMs"
    | "conflictTimeoutMs"
    | "conflictTimeoutMaxMs"
  >,
  owner: string,
  repo: string,
  defaultBranch: string | undefined,
  logger: (message: string) => void = log
): Promise<{ load: RepoSettingsLoad; implementMs: number; followupMs: number; conflictMs: number }> {
  const { load } = await loadDefaultBranchSettings(api, owner, repo, defaultBranch, logger);
  return {
    load,
    implementMs: effectiveTimeoutMsForKind(load, "implement", config.opencodeTimeoutMs, config.opencodeTimeoutMaxMs),
    followupMs: effectiveTimeoutMsForKind(load, "follow-up", config.followupTimeoutMs, config.followupTimeoutMaxMs),
    conflictMs: effectiveTimeoutMsForKind(load, "conflict", config.conflictTimeoutMs, config.conflictTimeoutMaxMs),
  };
}

/**
 * Resolve the repository mode and post the one-time worker-disabled note for
 * `review-only`. Returns the mode; callers keep only their settle shape
 * (queue early-return vs. ledger-tick settle-and-publish). The `try` covers
 * the lookup alone so settle failures propagate instead of silently running
 * the gated job. Fail-open to `full` on lookup failure.
 */
async function checkWorkerMode(
  api: IssueApi,
  owner: string,
  repo: string,
  issueNumber: number | undefined | null,
  botUsername: string,
  noteKey: string,
  logger: (message: string) => void
): Promise<RepoMode> {
  let mode: RepoMode = "full";
  try {
    mode = await resolveRepoMode(api, owner, repo, logger);
  } catch (modeErr) {
    const { isOwnerFileUnreadableError } = await import("./repo_settings.ts");
    // Fail-open to `full` on lookup failure — except an owner-file lookup
    // error, which denies (`off`) so a 500/429 on `<owner>/jumi-config`
    // never widens access by dropping owner narrowing.
    mode = isOwnerFileUnreadableError(modeErr) ? "off" : "full";
  }
  if (mode === "review-only" && issueNumber != null) {
    try {
      await upsertWorkerComment(api, owner, repo, issueNumber, botUsername, REPO_MODE_DISABLED_NOTE);
    } catch (err) {
      logger(`mode note failed ${noteKey}: ${errorMessage(err)}`);
    }
  }
  return mode;
}

export function createIssueQueue(
  config: WorkerConfig,
  api: IssueApi = createForge(config),
  logger: (message: string) => void = log,
  skipLatches?: SkipLatchStore,
  handoffs?: HandoffStore
): ReviewQueue<IssueJob> {
  const aborts = new Map<string, AbortController>();

  const queue = new ReviewQueue<IssueJob>(
    async (job: IssueJob) => {
      const key = issueJobKey(job);
      const abort = new AbortController();
      aborts.set(key, abort);
      try {
        // Repository mode is read when the job starts. Restricted repos cost
        // no model time. Fail-open to full on lookup failure.
        const mode = await checkWorkerMode(api, job.owner, job.repo, job.issueNumber, config.botUsername, key, logger);
        if (mode === "off") {
          logger(`${key} skipped: ${REPO_MODE_OFF_REASON}`);
          return;
        }
        if (mode === "review-only") {
          logger(`${key} skipped: ${REPO_MODE_REVIEW_ONLY_REASON}`);
          return;
        }
        // Local/dev path also reads the default-branch timeouts once at job
        // start so it behaves like the ledger tick. Fail-open to deployment
        // defaults when the file is missing, invalid, or unreadable.
        const {
          load: localSettingsLoad,
          implementMs: localImplementMs,
          followupMs: localFollowupMs,
          conflictMs: localConflictMs,
        } = await resolveWorkerTimeouts(api, config, job.owner, job.repo, job.defaultBranch, logger);
        const localOwnerLists = await loadOwnerLoginLists(api, job.owner, logger);
        const localPolicy = deriveRepoPolicy(
          localSettingsLoad,
          {
            trustedSenderLogins: config.trustedSenderLogins,
            followupIgnoreLogins: config.followupIgnoreLogins,
            ignoreConflictsLabel: config.ignoreConflictsLabel,
            blockingQuestionAuthors: config.blockingQuestionAuthors,
            maxFollowupRounds: config.maxFollowupRounds,
            maxConflictRounds: config.maxConflictRounds,
          },
          localOwnerLists
        );
        const shared = {
          api,
          tracker: api,
          forge: api,
          job,
          // Core asks the runtime for the computer. Both live factories keep
          // using the standing pod: same pickup, same pods, same cgroup. No
          // Kubernetes API, no Jobs, no Actions. Docker is test-only and never
          // selected here.
          runtime: standingPodRuntime,
          giteaUrl: config.giteaUrl,
          giteaToken: config.giteaToken,
          gitAuthResolver: gitAuthResolverFor(config, api, { owner: job.owner, repo: job.repo }),
          ...pickupPolicyForForge(
            config.forge,
            config.botUsername,
            forgeCapabilities(config.forge).pickupLabelApplies ? localPolicy.pickupLabel : undefined
          ),
          followupIgnoreLogins: localPolicy.followupIgnoreLogins,
          trustedSenderLogins: localPolicy.trustedSenderLogins,
          blockingQuestionAuthors: config.blockingQuestionAuthors,
          configRequiredOwners: config.configRequiredOwners,
          ...ownerPolicyField(config),
          ignoreConflictsLabel: localPolicy.ignoreConflictsLabel,
          automergeRepos: config.automergeRepos,
          automergeEnabled: config.automergeEnabled,
          forgeKind: config.forge,
          model: config.model,
          variant: config.variant,
          fallbackModel: config.fallbackModel,
          fallbackVariant: config.fallbackVariant,
          chain: orderedRunners(config),
          runnerSelection: config.runnerSelection,
          independentReview: config.independentReview,
          home: config.home,
          skipLatches,
          handoffs: handoffs ?? handoffsFor({ home: config.home }),
          reviewTrust: {
            ...(config.webhookSecret ? { webhookSecret: config.webhookSecret } : {}),
            ...(config.forgeIdentity
              ? { forgeIdentity: config.forgeIdentity }
              : { forgeIdentity: defaultForgeIdentity(config.giteaUrl, config.botUsername) }),
            giteaUrl: config.giteaUrl,
          },
          workdir: config.workdir,
          maxOutputBytes: config.maxOutputBytes,
          setupTimeoutMaxMs: config.setupTimeoutMaxMs,
          verifyEnabled: config.verifyEnabled,
          verifyTimeoutMaxMs: config.verifyTimeoutMaxMs,
          verifyAttemptsMax: config.verifyAttemptsMax,
          checkpointEnabled: config.checkpointEnabled,
          checkpointIntervalMs: config.checkpointIntervalMs,
          checkpointMaxAgeMs: config.checkpointMaxAgeMs,
          sanitizeOpenCodeEnv: true,
          abortSignal: abort.signal,
          logger: (message: string) => logger(message),
          jobId: job.delivery,
        };
        const result =
          job.mode === "conflict"
            ? await implementConflict({
                ...shared,
                timeoutMs: localConflictMs,
                maxConflictRounds: config.maxConflictRounds,
              })
            : job.mode === "follow-up"
              ? await implementFollowUp({
                  ...shared,
                  timeoutMs: localFollowupMs,
                  conflictTimeoutMs: localConflictMs,
                  maxFollowupRounds: config.maxFollowupRounds,
                  maxConflictRounds: config.maxConflictRounds,
                })
              : await implementIssue({
                  ...shared,
                  timeoutMs: localImplementMs,
                  followupTimeoutMs: localFollowupMs,
                  conflictTimeoutMs: localConflictMs,
                  maxFollowupRounds: config.maxFollowupRounds,
                  maxConflictRounds: config.maxConflictRounds,
                });
        logger(`${key} ${result.status}${result.status === "skipped" ? `: ${result.reason}` : ""}`);
      } finally {
        aborts.delete(key);
      }
    },
    config.queueConcurrency,
    logger,
    issueJobKey
  );

  (queue as ReviewQueue<IssueJob> & { aborts: Map<string, AbortController> }).aborts = aborts;
  return queue;
}

export function abortIssueJob(queue: ReviewQueue<IssueJob>, key: string): void {
  const withAborts = queue as ReviewQueue<IssueJob> & { aborts?: Map<string, AbortController> };
  withAborts.aborts?.get(key)?.abort();
}

export function abortIssueQueue(queue: ReviewQueue<IssueJob>): void {
  const withAborts = queue as ReviewQueue<IssueJob> & { aborts?: Map<string, AbortController> };
  for (const abort of withAborts.aborts?.values() ?? []) abort.abort();
}

function bindAbort(signal: AbortSignal | undefined, fn: () => void): () => void {
  if (!signal) return () => undefined;
  if (signal.aborted) {
    fn();
    return () => undefined;
  }
  signal.addEventListener("abort", fn, { once: true });
  return () => signal.removeEventListener("abort", fn);
}

function abortLocalJob(
  aborts: Map<string, AbortController> | undefined,
  pids: Map<string, number> | undefined,
  key: string
): void {
  aborts?.get(key)?.abort();
  const pid = pids?.get(key);
  if (pid && pid !== process.pid && isPidAlive(pid)) {
    try {
      process.kill(pid);
    } catch {
      // Child may have already exited.
    }
  }
}

export async function handleIssueCancel(
  config: WorkerConfig,
  api: IssueApi,
  owner: string,
  repo: string,
  issueNumber: number,
  queue?: ReviewQueue<IssueJob>,
  store?: ReviewJobStore,
  aborts?: Map<string, AbortController>,
  pids?: Map<string, number>,
  skipLatches?: SkipLatchStore,
  handoffs?: HandoffStore
): Promise<{ key: string; cancelled: true }> {
  const key = issueJobKey({ owner, repo, issueNumber });
  if (queue) {
    queue.drop(key);
    abortIssueJob(queue, key);
  }
  const latches = skipLatches ?? store?.skipLatches ?? skipLatchesFor(config);
  const handoffStore = handoffs ?? store?.handoffs ?? handoffsFor({ home: config.home });
  // A held suggestion `pending` must resolve before the latch wipe below
  // destroys the only record of it: no follow-up job survives the cancel to
  // clear it, so the merge would wait forever. Routes through the shared
  // hold-settlement gate with fresh evidence, so an unanswered maintainer
  // hold stays pending and unknown evidence never becomes success.
  // Best-effort, never throws.
  await settleHeldCancelThroughGate({
    api,
    owner,
    repo,
    issueNumber,
    latches,
    latchKey: { owner, repo, issueNumber },
    botUsername: config.botUsername,
    deploymentTrusted: config.trustedSenderLogins,
    deploymentIgnore: config.followupIgnoreLogins,
    deploymentBlocking: config.blockingQuestionAuthors,
    configRequiredOwners: (config as { configRequiredOwners?: readonly string[] }).configRequiredOwners,
    ...ownerPolicyField(config),
    log: (message) => log(message),
    reason: "unassigned",
    trust: {
      ...(config.webhookSecret ? { webhookSecret: config.webhookSecret } : {}),
      forgeIdentity: config.forgeIdentity ?? defaultForgeIdentity(config.giteaUrl, config.botUsername),
      owner,
      repo,
      log: (message) => log(message),
    },
  });
  const latch = store ? await store.clearIssueSkipLatch(owner, repo, issueNumber) : undefined;
  if (!store || latches !== store.skipLatches) {
    // Worker cancel clears only worker cells; review stuck lives in
    // review_stuck on the same row and must survive.
    await latches.put({ owner, repo, issueNumber }, { followup: {}, conflict: {}, ci: {}, stuck: {} });
  }
  if (!store || handoffStore !== store.handoffs) {
    await handoffStore.deleteForIssue(owner, repo, issueNumber);
  }
  await deleteCheckpointForIssueViaForge(api, owner, repo, issueNumber, {
    log: (message) => log(message),
  });
  const cancelledQueued = store ? await store.cancelQueuedForIssue(owner, repo, issueNumber) : 0;
  // The ledger mark lands before the in-process abort below: a tick woken by
  // the abort always observes the mark in its settle check instead of racing
  // it and publishing a normal result.
  abortLocalJob(aborts, pids, key);
  if (store) {
    // Ledger/job mode: no HOME claim files exist (ledger ticks run with
    // useClaim:false), so there is no claim pid to kill and no terminal
    // claim to honor. The in-process abort above stops a long-running child
    // in this pod; a one-shot child in another pod observes the
    // cancel_requested mark on its next heartbeat and runs the same
    // cancelIssueWork cleanup itself. Post `stopped` here only for rows
    // that were still queued (the job posts it for leased rows when it
    // settles, so posting here would double-post).
    if (latch) {
      await syncHomeSkipLatch(config.home, owner, repo, issueNumber, latch.generation);
    }
    if (cancelledQueued > 0) {
      await cancelIssueWork({
        api,
        owner,
        repo,
        issueNumber,
        botUsername: config.botUsername,
        home: config.home,
        killPid: () => undefined,
      });
    }
    return { key, cancelled: true };
  }
  const claimPath = claimFilePath(config.home, owner, repo, issueNumber);
  const claim = await readClaim(claimPath);
  await deleteClaim(followUpStatePath(config.home, owner, repo, issueNumber));
  await deleteClaim(conflictStatePath(config.home, owner, repo, issueNumber));
  await deleteClaim(ciStatePath(config.home, owner, repo, issueNumber));
  await deleteClaim(stuckStatePath(config.home, owner, repo, issueNumber));
  if (claim?.terminal) {
    await deleteClaim(claimPath);
    return { key, cancelled: true };
  }
  if (!claim) {
    if (cancelledQueued > 0) {
      await cancelIssueWork({
        api,
        owner,
        repo,
        issueNumber,
        botUsername: config.botUsername,
        home: config.home,
      });
    }
    return { key, cancelled: true };
  }
  await cancelIssueWork({
    api,
    owner,
    repo,
    issueNumber,
    botUsername: config.botUsername,
    home: config.home,
  });
  return { key, cancelled: true };
}

function workerPublishedState(status: string): "succeeded" | "skipped" | "failed" {
  if (status === "skipped" || status === "cancelled" || status === "no-changes") return "skipped";
  if (status === "failed") return "failed";
  return "succeeded";
}

function failedRunnerNameForWorkerRetry(config: WorkerConfig, err: unknown): string | null {
  try {
    const stamp = thrownRunner(err);
    if (!stamp) return null;
    return runnerNameForStamp(orderedRunners(config), stamp) ?? null;
  } catch {
    return null;
  }
}

function skipLatchReasonFromResult(result: { status: string; reason?: string }): string | undefined {
  if (result.status === "skipped" && parseSkipWhy(result.reason).latches) return result.reason;
  if (result.status === "stuck") return result.reason ?? MERGE_DEFAULT_STUCK_TEXT;
  return undefined;
}

export async function reclaimExpiredWorkerJobs(
  store: ReviewJobStore,
  maxAttempts: number,
  logger: (message: string) => void = log,
  opts?: {
    api?: Pick<IssueApi, "findStickyIssueComment" | "createIssueComment" | "updateIssueComment"> &
      HoldStatusPort & {
        getPR?: (owner: string, repo: string, index: number) => Promise<{ html_url?: string }>;
      };
    botUsername?: string;
  }
): Promise<{ requeued: number; published: number }> {
  const { requeued, publish } = await store.reclaimExpired(maxAttempts, undefined, HEARTBEAT_MS, WORKER_JOB_KINDS);
  for (const row of requeued) {
    logger(`requeued ${row.jobKey} attempt=${row.attempt}`);
  }
  for (const row of publish) {
    try {
      const result = await publishWorkerFailureRow(
        store,
        opts?.api,
        { botUsername: opts?.botUsername ?? "jumi" },
        row,
        logger
      );
      if (result.cancelled) logger(`reclaim-cancelled ${row.jobKey}`);
      else if (result.skipped) logger(`reclaim-published ${row.jobKey} skipped: ${result.reason}`);
      else logger(`reclaim-published ${row.jobKey} failed${row.error ? `: ${row.error}` : ""}`);
      await abandonWorkerProvenance(store, row.id, "reclaim max attempts without push");
    } catch (err) {
      logger(`reclaim-publish failed ${row.jobKey}: ${errorMessage(err)}`);
      try {
        if (row.leasedBy == null) throw new Error(`cannot expire lease for job ${row.id}`);
        await store.expireLease(row.id, row.leasedBy);
      } catch (expireErr) {
        logger(`reclaim expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
      }
    }
  }
  return { requeued: requeued.length, published: publish.length };
}

export function processWorkerTick(
  store: ReviewJobStore,
  config: WorkerConfig,
  api: IssueApi,
  leasedBy: string,
  extras: RunWorkerJobExtras = {},
  logger: (message: string) => void = log,
  aborts?: Map<string, AbortController>,
  pids?: Map<string, number>
): Promise<"idle" | "processed"> {
  const tickNow = () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now();
  return runWithModelRunRecorder(
    {
      limit: resolveModelRunLimit(config),
      usdCap: resolveApiKeyUsdCap(config),
      now: tickNow,
      log: logger,
    },
    async () => {
      const quotaRuntime = await prepareQuotaRuntime({
        store,
        config,
        ...(extras.quotaRuntime ? { prior: extras.quotaRuntime } : {}),
        now: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
        log: logger,
      });
      const result = await runWithQuotaRuntime(quotaRuntime, () =>
        processWorkerTickLeased(store, config, api, leasedBy, { ...extras, quotaRuntime }, logger, aborts, pids)
      );
      await reconcileLimitWaitCommentsOnTick({
        store,
        api,
        botUsername: config.botUsername,
        logger,
        nowMs: tickNow,
      });
      // Same parked-only off finish as the router reclaim tick: a worker
      // tick that leases nothing in an off repository still finishes its
      // recorded review limit waits (mode throttled per repository).
      await reconcileReviewLimitWaitOnTick({
        store,
        api: api as never,
        logger,
        resolveRepoMode: (owner, repo) => resolveRepoMode(api as never, owner, repo, logger),
        nowMs: tickNow,
      }).catch((err) => logger(`review limit wait tick failed: ${errorMessage(err)}`));
      return result;
    }
  );
}

async function processWorkerTickLeased(
  store: ReviewJobStore,
  config: WorkerConfig,
  api: IssueApi,
  leasedBy: string,
  extras: RunWorkerJobExtras = {},
  logger: (message: string) => void = log,
  aborts?: Map<string, AbortController>,
  pids?: Map<string, number>
): Promise<"idle" | "processed"> {
  if (extras.abortSignal?.aborted) return "idle";
  // Pi mode dispatches to the Pi executors below; legacy follows the existing
  // dispatch.
  const isPi = (config.harnessMode ?? "legacy") === "pi";
  const nowMs = extras.now?.() ?? Date.now();
  if (extras.runnerCooldowns && typeof store.listRunnerCooldowns === "function") {
    try {
      const persisted = await store.listRunnerCooldowns("worker");
      for (const entry of persisted) {
        if (entry.untilMs <= nowMs) {
          await store.clearRunnerCooldown?.("worker", entry.runner).catch(() => undefined);
          continue;
        }
        if (extras.runnerCooldowns.cooldownUntil(entry.runner) < entry.untilMs) {
          extras.runnerCooldowns.restore(entry.runner, {
            untilMs: entry.untilMs,
            reason: (entry.reason as "quota" | "credit" | "auth") ?? "quota",
            source: (entry.source as "parsed" | "default" | "credential") ?? "default",
            ...(entry.fingerprint != null ? { fingerprint: entry.fingerprint } : {}),
          });
        }
      }
    } catch {
      // Fail-open.
    }
  }
  const needsLedger = !extras.breaker || !extras.quotaCooldown;
  const gate = needsLedger ? await store.checkRoleGate("worker", new Date(nowMs)) : undefined;
  if (extras.breaker) {
    if (!extras.breaker.canLease()) {
      logger("breaker open");
      return "idle";
    }
  } else if (gate?.infraBlocked) {
    logger("breaker open");
    return "idle";
  }
  if (extras.quotaCooldown) {
    if (!extras.quotaCooldown.canLease()) {
      if (extras.quotaCooldown.takeLog()) logger("quota cooldown");
      return "idle";
    }
  } else if (gate?.quotaBlocked) {
    logger("quota cooldown");
    return "idle";
  }
  await syncIssueWorkDeploymentForTick(
    store,
    config,
    () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
    logger
  );
  const row = await store.lease(leasedBy, config.leaseMs, new Date(nowMs), WORKER_JOB_KINDS);
  if (!row) return "idle";
  bindActiveModelRunLease({ jobId: row.id, jobKey: row.jobKey, kind: row.kind, store });
  setActiveModelAdmittedCallback(async () => {
    await reconcileResumedLimitWaitCommentForRow({
      store,
      api,
      botUsername: config.botUsername,
      row,
      logger,
      nowMs: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
    });
  });
  // Fenced attempt: a session recorded under one harness mode is never
  // resumed under the other. Old rows (no stamp) read as legacy for
  // compatibility and run fresh in either mode. On a mismatch the row runs a
  // fresh attempt in the current mode and the new save overwrites the other
  // mode's reference; the lease is kept so the tick never loops.
  if (!harnessModeMatches((row as { harnessMode?: unknown }).harnessMode, config.harnessMode ?? "legacy")) {
    logger(
      `Harness mode changed (recorded ${normalizeHarnessMode((row as { harnessMode?: unknown }).harnessMode)} vs current ${config.harnessMode ?? "legacy"}): fresh fenced attempt, never resuming the other mode's session`
    );
  }
  if (extras.abortSignal?.aborted) {
    await store.releaseLease(row.id, leasedBy);
    return "idle";
  }
  // Repository mode is read when the job starts so a change on the default
  // branch applies to the next job without a restart; a running job finishes.
  // Restricted repos cost no model time. Off settles silently, review-only
  // leaves one worker-disabled note via the sticky (upsert says it once).
  // The lookup fail-opens to full; settle failures below propagate to the
  // tick error handling instead of silently running the gated job.
  const mode = await checkWorkerMode(api, row.owner, row.repo, row.issueNumber, config.botUsername, row.jobKey, logger);
  if (mode === "off" || mode === "review-only") {
    const reason = mode === "off" ? REPO_MODE_OFF_REASON : REPO_MODE_REVIEW_ONLY_REASON;
    await store.markPublished(
      row.id,
      leasedBy,
      { state: "skipped", reason },
      new Date(extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now())
    );
    if (row.kind === "follow-up" && row.issueNumber != null) {
      await resolveWorkerHeld(
        api,
        store,
        row.owner,
        row.repo,
        row.issueNumber,
        row.headSha,
        "skipped",
        "mode restricted",
        row.prNumber
      );
    }
    recordJobCompleted(row.kind, "skipped");
    logger(`${row.jobKey} skipped: ${reason}`);
    await clearSitBestEffort(store.sits, row.owner, row.repo, row.issueNumber ?? 0, logger);
    await finishLimitWaitCommentsForRepo({
      store,
      api,
      botUsername: config.botUsername,
      owner: row.owner,
      repo: row.repo,
      logger,
      nowMs: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
    });
    // Off mode is the off exception for review statuses too: a worker
    // tick that observes it finishes every recorded pending review
    // limit wait in the repository (parked review rows may not lease
    // for days), while review-only keeps reviews running as today.
    if (mode === "off") {
      await finishReviewLimitWaitsForRepo({
        store,
        api: api as never,
        owner: row.owner,
        repo: row.repo,
        logger,
        reason: REPO_MODE_OFF_REASON,
        nowMs: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
      }).catch(() => undefined);
    }
    if (extras.breaker) extras.breaker.recordModelReached();
    else await store.recordRoleSuccess("worker");
    return "processed";
  }
  // Repository timeouts for this job, read once from the default branch at
  // job start. A change does not affect an already running job. The lease
  // follows the effective value for this kind so a longer run is not
  // reclaimed halfway, and the credential-refresh budget at job start uses
  // the same effective value.
  const defaultBranchHint =
    row.payload && typeof row.payload === "object" && "defaultBranch" in row.payload
      ? (row.payload as { defaultBranch?: unknown }).defaultBranch
      : undefined;
  const {
    load: tickSettingsLoad,
    implementMs: effectiveImplementMs,
    followupMs: effectiveFollowupMs,
    conflictMs: effectiveConflictMs,
  } = await resolveWorkerTimeouts(
    api,
    config,
    row.owner,
    row.repo,
    typeof defaultBranchHint === "string" && defaultBranchHint ? defaultBranchHint : undefined,
    logger
  );
  const effectiveTimeoutForLease =
    row.kind === "conflict"
      ? effectiveConflictMs
      : row.kind === "follow-up"
        ? effectiveFollowupMs
        : effectiveImplementMs;
  const effectiveLease = effectiveLeaseMs(config.leaseMs, effectiveTimeoutForLease);
  // One visibility tick handler shared by the preflight owner-list lookup
  // and the dispatch catch below, so a visibility-deferred row keeps its
  // wait marker and budgets when the owner read is rate-limited before
  // dispatch instead of restarting an ordinary rate-limit wait.
  // One settler per tick: it remembers whether this tick attempted a
  // fenced terminal write, which is the only proof that authorizes the
  // issue-keyed cancel cleanup (jumi#1441).
  const cancelSettler: OwnedWorkerCancelSettler = createOwnedWorkerCancelSettler({
    store,
    api,
    config,
    row,
    leasedBy,
    logger,
  });
  const handleWorkerVisibilityTickError = (err: unknown): Promise<boolean> =>
    handlePiVisibilityTickError(
      {
        store,
        row,
        leasedBy,
        nowMs: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
        role: "worker",
        logger,
        // The preflight owner-list catch reaches this before the tick's
        // heartbeat/abort/`settleObservedCancel` state exists, so the tick
        // settles through the reread-fenced settler instead: only a proven
        // owned settlement runs the worker cleanup (jumi#1441).
        onCancel: () => cancelSettler.settle(),
        onRecovery: () => rependWorkerProvenance(store, row.id),
        onExhausted: (reason) =>
          settleWorkerVisibilityExhausted({
            store,
            api,
            config,
            row,
            leasedBy,
            reason,
            logger,
            cancelSettler,
          }),
      },
      err
    );
  // Repository `trusted_senders` (intersection, never widening),
  // `followup_ignore_logins` (union), `ignore_conflicts_label` (override), and
  // `pickup_label` (GitHub only) all come from the same default-branch read
  // that supplied the timeouts. Missing, invalid, or unreadable falls back to
  // the deployment values.
  // The owner login-list lookup runs before the dispatch catch below, so a
  // recognized GitHub rate limit here must defer on that same row instead of
  // escaping the tick with the lease held. Only that lookup is covered:
  // plain 403 and other errors keep today's propagation, and no model,
  // publish, or replacement row happens while waiting.
  let tickOwnerLists: Awaited<ReturnType<typeof loadOwnerLoginLists>>;
  try {
    tickOwnerLists = await loadOwnerLoginLists(api, row.owner, logger, { rethrowRateLimit: true });
  } catch (err) {
    if (!isGithubRateLimitError(err) && !isGithubRateLimitWaitError(err)) throw err;
    if (extras.abortSignal?.aborted) {
      logger(`worker job ${row.jobKey} interrupted`);
      await releaseLeaseOnShutdown(store, row.id, row.jobKey, leasedBy, logger, "worker expire failed");
      await rependWorkerProvenance(store, row.id);
      return "processed";
    }
    if (await handleWorkerVisibilityTickError(err)) return "processed";
    await settleWorkerGithubRateLimit({
      store,
      api,
      config,
      row,
      leasedBy,
      err,
      nowMs: extras.now?.() ?? Date.now(),
      logger,
    });
    return "processed";
  }
  const tickPolicy = deriveRepoPolicy(
    tickSettingsLoad,
    {
      trustedSenderLogins: config.trustedSenderLogins,
      followupIgnoreLogins: config.followupIgnoreLogins,
      ignoreConflictsLabel: config.ignoreConflictsLabel,
      blockingQuestionAuthors: config.blockingQuestionAuthors,
      maxFollowupRounds: config.maxFollowupRounds,
      maxConflictRounds: config.maxConflictRounds,
    },
    tickOwnerLists
  );
  const repoTrusted = tickPolicy.trustedSenderLogins;
  const repoFollowupIgnore = tickPolicy.followupIgnoreLogins;
  const repoIgnoreLabel = tickPolicy.ignoreConflictsLabel;
  const repoPickup = forgeCapabilities(config.forge).pickupLabelApplies ? tickPolicy.pickupLabel : undefined;
  const effectiveConfig =
    effectiveImplementMs === config.opencodeTimeoutMs &&
    effectiveFollowupMs === config.followupTimeoutMs &&
    effectiveConflictMs === config.conflictTimeoutMs &&
    effectiveLease === config.leaseMs &&
    repoTrusted === config.trustedSenderLogins &&
    repoFollowupIgnore === config.followupIgnoreLogins &&
    repoIgnoreLabel === config.ignoreConflictsLabel &&
    (!forgeCapabilities(config.forge).pickupLabelApplies || repoPickup === undefined || repoPickup === "jumi")
      ? config
      : {
          ...config,
          opencodeTimeoutMs: effectiveImplementMs,
          followupTimeoutMs: effectiveFollowupMs,
          conflictTimeoutMs: effectiveConflictMs,
          leaseMs: effectiveLease,
          trustedSenderLogins: repoTrusted ?? [],
          followupIgnoreLogins: repoFollowupIgnore,
          ignoreConflictsLabel: repoIgnoreLabel,
        };
  if (effectiveLease !== config.leaseMs) {
    await store.heartbeat(row.id, leasedBy, effectiveLease).catch(() => undefined);
  }
  if (row.kind === "implement") {
    bindIssueWorkAdmissionForWorker(
      store,
      api,
      row,
      effectiveConfig,
      tickSettingsLoad,
      () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now()
    );
  }
  // Same ambient ledger recorder as the engine tick: runner spawns record
  // per-run usage against this row before the tick ends. A failed metric
  // write never fails the job (the wrapper swallows it).
  setActiveRunUsageRecording({
    context: { jobId: row.id, jobKey: row.jobKey, kind: row.kind },
    recordRunUsageRows: (rows) => store.recordRunUsageRows(rows),
  });
  const rowId = row.id;

  const key = issueJobKey({
    owner: row.owner,
    repo: row.repo,
    issueNumber: row.issueNumber ?? 0,
    tracker: row.payload?.tracker,
    trackerId: row.payload?.trackerId,
    mode: row.kind,
  });
  const abort = new AbortController();
  aborts?.set(key, abort);
  // One-shot jobs have no shared `pids` map (aborts/pids are long-running
  // only), so the runner pid would be lost and `abortLocalJob` could not
  // kill it. Track the latest runner pid locally and kill it alongside the
  // abort: a runner that misses the AbortSignal (listener attached after
  // abort, or ignoring the signal) still stops, so the `sleep 30` cancel
  // path cannot strand the child and miss the 10s settle budget.
  let runningPid: number | undefined;
  const killRunningPid = () => {
    const pid = runningPid;
    if (pid !== undefined && pid !== process.pid && isPidAlive(pid)) {
      try {
        process.kill(pid);
      } catch {
        // Already exited.
      }
    }
  };
  const abortAndKill = () => {
    abort.abort();
    abortLocalJob(aborts, pids, key);
    killRunningPid();
  };
  const unbindAbort = bindAbort(extras.abortSignal, () => {
    abortAndKill();
  });

  let heartbeatStopped = false;
  const loseLease = () => {
    if (heartbeatStopped) return;
    abortAndKill();
  };
  // Unassign while a one-shot job runs: the router marks the leased row
  // cancel_requested (it cannot reach the pod's AbortController). Observe
  // the mark on every heartbeat, abort the child, and let the await below
  // wait for the child to stop before the tick settles the row as
  // cancelled. Long-running mode keeps its in-process abort above; this
  // poll is the backstop that also settles the ledger either way.
  let cancelObserved = false;
  const observeCancel = () => {
    if (cancelObserved || heartbeatStopped) return;
    cancelObserved = true;
    abortAndKill();
  };
  const checkCancelMark = async () => {
    if (cancelObserved || heartbeatStopped) return;
    try {
      if (await store.isCancelRequested(rowId)) observeCancel();
    } catch {
      // Ledger blip: the next heartbeat retries; never fail the job on a read.
    }
  };
  const heartbeat = setInterval(() => {
    if (heartbeatStopped) return;
    void store.heartbeat(rowId, leasedBy, effectiveLease).then(
      (ok) => {
        if (!ok) loseLease();
        else void checkCancelMark();
      },
      () => undefined
    );
  }, extras.heartbeatMs ?? HEARTBEAT_MS);
  const stopHeartbeat = () => {
    heartbeatStopped = true;
    clearInterval(heartbeat);
  };

  async function settleObservedCancel(
    owner: string,
    repo: string,
    issueNumber: number,
    jobKey: string
  ): Promise<boolean> {
    if (!cancelObserved) {
      try {
        if (!(await store.isCancelRequested(rowId))) return false;
        cancelObserved = true;
      } catch {
        return false;
      }
    }
    // The child already stopped: the heartbeat aborted it and the run await
    // waited for it (or it never started). Abort again defensively, settle
    // the cancellation, then run the shared cancel cleanup only once the
    // settle is durably confirmed; an unsettled write runs no cleanup and
    // leaves the lease to ordinary recovery.
    abortAndKill();
    if (!row) return true;
    let cleanupRow: ReviewJobRecord | undefined;
    try {
      const ack = (await store.markCancelled(
        rowId,
        leasedBy,
        new Date(extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now())
      )) as unknown;
      if (ack === false) {
        // Proven fence refusal: this worker committed nothing, so a later
        // cancelled reread belongs to another actor and gets no cleanup.
        logger(`cancel settle refused ${jobKey}: refused by ledger`);
        return true;
      }
      cleanupRow = { ...row, owner, repo, issueNumber };
    } catch (err) {
      if (isMarkCancelledRefusedError(err)) {
        // Proven fence refusal: this worker committed nothing, so a later
        // cancelled reread belongs to another actor and gets no cleanup.
        logger(`cancel settle refused ${jobKey}: ${errorMessage(err)}`);
        return true;
      }
      logger(`cancel settle failed ${jobKey}: ${errorMessage(err)}`);
      try {
        const fresh = await store.get(rowId);
        if (fresh?.state === "cancelled" && sameWork(fresh, row)) cleanupRow = fresh;
        else {
          if (fresh?.state === "leased" && fresh.leasedBy === leasedBy) {
            try {
              await store.expireLease(rowId, leasedBy, new Date());
            } catch (expireErr) {
              logger(`cancel settle expire failed ${jobKey}: ${errorMessage(expireErr)}`);
            }
          }
          return true;
        }
      } catch (readErr) {
        logger(`cancel settle reread failed ${jobKey}: ${errorMessage(readErr)}`);
        return true;
      }
    }
    if (!cleanupRow) return true;
    await finishCancelledWorkerCleanup({ api, store, config, row: cleanupRow, logger });
    return true;
  }

  // Runner-local latch fence: the wrapper records the first rejection and
  // aborts the job; the flag (not the runner return/throw) is authoritative.
  // Already-issued forge calls are not rolled back.
  let latchFenceFailure: WorkerLatchFenceFailure | undefined;
  const recordModelReached = (): void | Promise<void> => {
    if (extras.breaker) extras.breaker.recordModelReached();
    else return store.recordRoleSuccess("worker");
  };
  const workerSkipLatches = fencedSkipLatchesForWorkerJob({
    skipLatches: store.skipLatches,
    jobId: rowId,
    leasedBy,
    generation: payloadGenerationOf(row.payload),
    abort,
    record: (failure) => {
      if (!latchFenceFailure) latchFenceFailure = failure;
    },
  });
  const escalationFence: import("./review_escalations.ts").WorkerEscalationFence = {
    jobId: rowId,
    leasedBy,
    generation: payloadGenerationOf(row.payload),
    recordFenceFailure: (failure) => {
      if (!latchFenceFailure) latchFenceFailure = failure;
    },
  };

  try {
    let job: IssueJob;
    try {
      decodeWorkerJobIntent(row);
      job = issueJobFromRecord(row);
    } catch (err) {
      return await settleInvalidWorkerJobIntent({ store, api, row, leasedBy, error: err, stopHeartbeat, logger });
    }
    const latch = await store.readIssueSkipLatch(job.owner, job.repo, job.issueNumber);
    await syncHomeSkipLatch(config.home, job.owner, job.repo, job.issueNumber, latch.generation);
    // A follow-up round-cap latch must not refuse a later conflict wake: the
    // conflict job still dispatches to `implementConflict`, which enforces
    // its own round cap. Every other `stuck:` latch still skips every kind,
    // unless opportunistic merge-default recovery proves the failed merge is
    // no longer needed (genuine marker + clean git proof + fenced clear).
    // A stored round-cap latch stays a hard stop unless the #928 answer
    // decision explicitly grants one answer round (legacy and Pi harnesses).
    // The recorded fence flag (not the gate return) is authoritative: the
    // gate settles generation-bump/stale-lease rejections through
    // `settleWorkerLatchFenceFailure`, never as a silent latch skip.
    {
      const { handleWorkerSkipLatchGate } = await import("./worker_latch_skip.ts");
      const gated = await handleWorkerSkipLatchGate({
        store,
        api,
        config,
        effectiveConfig,
        extras,
        row,
        rowId,
        leasedBy,
        job,
        latch,
        abort,
        logger,
        stopHeartbeat,
        settleObservedCancel,
        recordModelReached,
      });
      if (gated === "processed") return "processed";
    }
    const fence = createDispatchFence({ store, row, job, leasedBy, logger, stopHeartbeat, settleObservedCancel });
    // Cancel that landed between the lease and the first heartbeat: settle
    // without starting a child at all.
    if (await fence.cancelBeforeDispatch(cancelObserved)) return "processed";
    const shared = {
      api,
      tracker: api,
      forge: api,
      job,
      runtime: extras.runtime ?? standingPodRuntime,
      giteaUrl: effectiveConfig.giteaUrl,
      giteaToken: effectiveConfig.giteaToken,
      gitAuthResolver: gitAuthResolverFor(effectiveConfig, api, { owner: job.owner, repo: job.repo }),
      ...pickupPolicyForForge(effectiveConfig.forge, effectiveConfig.botUsername, repoPickup),
      followupIgnoreLogins: effectiveConfig.followupIgnoreLogins,
      trustedSenderLogins: effectiveConfig.trustedSenderLogins,
      blockingQuestionAuthors: effectiveConfig.blockingQuestionAuthors,
      configRequiredOwners: effectiveConfig.configRequiredOwners,
      ...ownerPolicyField(effectiveConfig),
      ignoreConflictsLabel: effectiveConfig.ignoreConflictsLabel,
      automergeRepos: effectiveConfig.automergeRepos,
      automergeEnabled: effectiveConfig.automergeEnabled,
      forgeKind: effectiveConfig.forge,
      model: effectiveConfig.model,
      variant: effectiveConfig.variant,
      fallbackModel: effectiveConfig.fallbackModel,
      fallbackVariant: effectiveConfig.fallbackVariant,
      chain: orderedRunners(effectiveConfig),
      runnerSelection: effectiveConfig.runnerSelection,
      independentReview: effectiveConfig.independentReview,
      ...(extras.runnerCooldowns ? { runnerCooldowns: extras.runnerCooldowns } : {}),
      runnerCooldownConfig:
        extras.runnerCooldownConfig ??
        (effectiveConfig as { runnerCooldown?: RunWorkerJobExtras["runnerCooldownConfig"] }).runnerCooldown,
      ...((extras.cooldownNowMs ?? extras.now) ? { cooldownNowMs: extras.cooldownNowMs ?? extras.now } : {}),
      ...(extras.quotaRuntime ? { quotaRuntime: extras.quotaRuntime } : {}),
      authFingerprints:
        extras.authFingerprints ??
        runnerAuthFingerprints(orderedRunners(effectiveConfig), { home: effectiveConfig.home }),
      remainingLeaseMs: async () => {
        const current = await store.get(row.id);
        if (current?.leasedUntil == null) return 0;
        return Math.max(0, current.leasedUntil - Date.now());
      },
      extendLease: () => store.heartbeat(row.id, leasedBy, effectiveLease),
      home: effectiveConfig.home,
      // Runner-local: runners see the fenced wrapper; operator kick/cancel
      // and settleObservedCancel keep the original unfenced store.
      skipLatches: workerSkipLatches,
      escalationClaims: store.escalations,
      escalationFence,
      ledger: store,
      handoffs: store.handoffs,
      sits: store.sits,
      workdir: effectiveConfig.workdir,
      maxOutputBytes: effectiveConfig.maxOutputBytes,
      setupTimeoutMaxMs: effectiveConfig.setupTimeoutMaxMs,
      verifyEnabled: effectiveConfig.verifyEnabled,
      verifyTimeoutMaxMs: effectiveConfig.verifyTimeoutMaxMs,
      verifyAttemptsMax: effectiveConfig.verifyAttemptsMax,
      checkpointEnabled: effectiveConfig.checkpointEnabled,
      checkpointIntervalMs: effectiveConfig.checkpointIntervalMs,
      checkpointMaxAgeMs: effectiveConfig.checkpointMaxAgeMs,
      sanitizeOpenCodeEnv: true,
      useClaim: false,
      abortSignal: abort.signal,
      onPid: (pid: number) => {
        runningPid = pid;
        pids?.set(key, pid);
      },
      logger: (message: string) => logger(message),
      jobId: String(row.id),
      previousError: row.error,
      failedRunner: row.resultRunner,
      provenance: store.provenance,
      provenanceJob: {
        jobId: row.id,
        jobKey: row.jobKey,
        delivery: row.delivery,
        kind: row.kind,
        forge: effectiveConfig.forge,
        issueNumber: job.issueNumber,
      },
      reviewQueue: store,
      strictRefreshSlots: store.strictSlots,
    };
    const runImplement = extras.implement ?? implementIssue;
    const runFollowUp = extras.followUp ?? implementFollowUp;
    const runConflict = extras.conflict ?? implementConflict;
    // Strict merge-only refresh never starts a Pi (or OpenCode) session for a
    // clean merge: reuse the guarded merge-only path. A real conflict still
    // flows through the normal conflict handling inside the follow-up.
    const strictMergeOnly = isStrictMergeOnlyFollowUpJob(
      job as { mode?: string; mergeOnly?: boolean; strictRefresh?: boolean }
    );
    if (strictMergeOnly) {
      logger(`strict refresh merge-only for ${issueJobKey(job)} runs guarded merge without a model`);
    }
    // Fence settlement against stale jobs: remember the slot generation
    // observed when this tick started. The ledger payload `generation` is
    // the wake-cause generation (a different domain, often 0), never the
    // slot generation, so it must not fence slot settlement.
    let strictSlotGenerationAtStart: number | undefined;
    if (strictMergeOnly) {
      try {
        const held = await store.strictSlots.listHeldSlots().catch(() => []);
        const slot = held.find(
          (s) =>
            s.owner === job.owner &&
            s.repo === job.repo &&
            s.prNumber === job.prNumber &&
            (s.headSha ?? "").toLowerCase() === (job.headSha ?? "").toLowerCase()
        );
        if (slot && typeof slot.generation === "number" && Number.isFinite(slot.generation)) {
          strictSlotGenerationAtStart = Math.trunc(slot.generation);
        }
      } catch {
        // Fail-open: settlement below still checks (PR, head).
      }
    }
    // Fresh GitHub Pi issue admission (jumi#1409), before checkout/setup/
    // inference; scope guard and recorded-publication priority live in
    // the gate module. Unknown lookups throw to the retry branch below.
    const freshAdmission = await admitFreshGithubPiIssueJob({
      api,
      store,
      row,
      leasedBy,
      job,
      kind: row.kind,
      forge: effectiveConfig.forge,
      isPi,
      strictMergeOnly,
      botUsername: effectiveConfig.botUsername,
      // The Pi owner gate keeps priority over fresh admission: thread the
      // same required-owners/gate context `runPiWorkerJob` receives so a
      // denied owner file settles there instead of as a lookup failure
      // or a matching-PR skip here.
      configRequiredOwners: effectiveConfig.configRequiredOwners,
      ownerGate: ownerPolicyField(effectiveConfig),
      giteaToken: effectiveConfig.giteaToken,
      abortSignal: abort.signal,
      nowMs: () => extras.now?.() ?? Date.now(),
      logger,
    });
    // Admission may have cleared a stale pi-fresh-pr-lookup marker from
    // the leased row; keep the admitted run's prevError in step so the
    // consumed backoff marker does not leak into it.
    if (freshAdmission.admitted) shared.previousError = row.error;
    // Admission awaited store/forge reads after the pre-dispatch fence:
    // recheck lease ownership and the cancel mark before dispatching.
    if (freshAdmission.admitted && (await fence.afterAdmission(cancelObserved))) return "processed";
    const result = !freshAdmission.admitted
      ? { status: "skipped" as const, reason: freshAdmission.reason }
      : strictMergeOnly
        ? await runFollowUp({
            ...shared,
            timeoutMs: effectiveConfig.followupTimeoutMs,
            conflictTimeoutMs: effectiveConfig.conflictTimeoutMs,
            maxFollowupRounds: effectiveConfig.maxFollowupRounds,
            maxConflictRounds: effectiveConfig.maxConflictRounds,
          })
        : isPi
          ? await (async () => {
              // Pi path: the same lease, role policy, retries, quota holds, and
              // publication as legacy; only the coding loop is Pi. The modules
              // load dynamically so legacy never imports Pi.
              const pi = await import("./pi_jobs.ts");
              const piKind =
                row.kind === "conflict" ? "conflict" : row.kind === "follow-up" ? "follow-up" : "implement";
              return pi.runPiWorkerJob({
                kind: piKind,
                owner: row.owner,
                repo: row.repo,
                issueNumber: job.issueNumber,
                ...(job.prNumber !== undefined ? { prNumber: job.prNumber } : {}),
                ...(job.headSha ? { headSha: job.headSha } : {}),
                title: job.title,
                body: job.body,
                ...(job.defaultBranch ? { defaultBranch: job.defaultBranch } : {}),
                ...(job.cloneUrl ? { cloneUrl: job.cloneUrl } : {}),
                ...(job.trigger ? { trigger: job.trigger } : {}),
                config: {
                  workdir: effectiveConfig.workdir,
                  home: effectiveConfig.home,
                  giteaUrl: effectiveConfig.giteaUrl,
                  giteaToken: effectiveConfig.giteaToken,
                  botUsername: effectiveConfig.botUsername,
                  opencodeTimeoutMs: effectiveConfig.opencodeTimeoutMs,
                  configRequiredOwners: effectiveConfig.configRequiredOwners,
                  ...ownerPolicyField(effectiveConfig),
                },
                api,
                logger,
                automergeRepos: effectiveConfig.automergeRepos,
                automergeEnabled: effectiveConfig.automergeEnabled,
                trustedSenderLogins: effectiveConfig.trustedSenderLogins,
                maxFollowupRounds: effectiveConfig.maxFollowupRounds,
                maxConflictRounds: effectiveConfig.maxConflictRounds,
                followupIgnoreLogins: effectiveConfig.followupIgnoreLogins,
                blockingQuestionAuthors: effectiveConfig.blockingQuestionAuthors,
                ignoreConflictsLabel: effectiveConfig.ignoreConflictsLabel,
                forgeKind: effectiveConfig.forge,
                strictRefresh: job.strictRefresh === true,
                mergeOnly: job.mergeOnly === true,
                verifyEnabled: effectiveConfig.verifyEnabled,
                verifyTimeoutMaxMs: effectiveConfig.verifyTimeoutMaxMs,
                verifyAttemptsMax: effectiveConfig.verifyAttemptsMax,
                setupTimeoutMaxMs: effectiveConfig.setupTimeoutMaxMs,
                deployment: extras.piDeployment ?? pi.loadPiDeployment(),
                prevError: row.error,
                isCancelRequested: () => store.isCancelRequested(rowId),
                isDueLeaseCurrent: () => dueLeaseCurrent(store, rowId, leasedBy, row.payload),
                ...(repoPickup !== undefined ? { pickupLabel: repoPickup } : {}),
                save: async (persisted) => {
                  const ack = (await store.saveResult(rowId, leasedBy, persisted)) as unknown;
                  if (ack === false) throw new Error("save refused by ledger");
                },
                abortSignal: abort.signal,
                ...(extras.processShutdownSignal ? { processShutdownSignal: extras.processShutdownSignal } : {}),
                provenance: store.provenance,
                provenanceJob: {
                  jobId: row.id,
                  jobKey: row.jobKey,
                  delivery: row.delivery,
                  kind: row.kind,
                  forge: effectiveConfig.forge,
                  issueNumber: job.issueNumber,
                },
                ledger: store,
                credit: {
                  poolHolds: store.piPoolHolds,
                  ledger: store,
                  fence: { jobId: row.id, leasedBy, generation: payloadGenerationOf(row.payload) },
                  leaseMs: effectiveLease,
                },
                skipLatches: shared.skipLatches,
                escalationClaims: store.escalations,
                escalationFence,
                sits: store.sits,
                firstPrPublications: store.firstPrPublications,
                generation: payloadGenerationOf(row.payload),
                pickupLabel: repoPickup,
                revalidateLease: async () => {
                  try {
                    const fresh = await store.get(row.id);
                    if (
                      fresh?.state !== "leased" ||
                      fresh.leasedBy !== leasedBy ||
                      fresh.cancelRequested === true ||
                      payloadGenerationOf(fresh.payload) !== payloadGenerationOf(row.payload)
                    ) {
                      return false;
                    }
                    if (row.issueNumber != null) {
                      const latch = await store.readIssueSkipLatch(row.owner, row.repo, row.issueNumber);
                      if (latch.generation !== payloadGenerationOf(row.payload)) return false;
                    }
                    return true;
                  } catch {
                    return false;
                  }
                },
                ...(extras.piSeams ? { seams: piSeamsWithClock(extras.piSeams, extras.now) } : {}),
                reviewQueue: store,
              });
            })()
          : job.mode === "conflict"
            ? await runConflict({
                ...shared,
                timeoutMs: effectiveConfig.conflictTimeoutMs,
                maxConflictRounds: effectiveConfig.maxConflictRounds,
              })
            : job.mode === "follow-up"
              ? await runFollowUp({
                  ...shared,
                  timeoutMs: effectiveConfig.followupTimeoutMs,
                  conflictTimeoutMs: effectiveConfig.conflictTimeoutMs,
                  maxFollowupRounds: effectiveConfig.maxFollowupRounds,
                  maxConflictRounds: effectiveConfig.maxConflictRounds,
                })
              : await runImplement({
                  ...shared,
                  timeoutMs: effectiveConfig.opencodeTimeoutMs,
                  followupTimeoutMs: effectiveConfig.followupTimeoutMs,
                  conflictTimeoutMs: effectiveConfig.conflictTimeoutMs,
                  maxFollowupRounds: effectiveConfig.maxFollowupRounds,
                  maxConflictRounds: effectiveConfig.maxConflictRounds,
                });
    stopHeartbeat();
    await settleWorkerProvenanceForResult(store, row.id, result as { status?: string; reason?: unknown });
    if (await settleObservedCancel(job.owner, job.repo, job.issueNumber, issueJobKey(job))) {
      // The shared cancel cleanup (including follow-up hold resolution)
      // already ran inside settleObservedCancel once the settle landed.
      return "processed";
    }
    const current = await store.get(row.id);
    if (current?.state !== "leased" || current.leasedBy !== leasedBy) {
      if (job.mode === "follow-up") {
        await resolveWorkerHeld(
          api,
          store,
          job.owner,
          job.repo,
          job.issueNumber,
          job.headSha ?? "",
          "skipped",
          "job cancelled",
          job.prNumber
        );
      }
      logger(`${issueJobKey(job)} cancelled`);
      await rependWorkerProvenance(store, row.id);
      return "processed";
    }
    if (result.status === "cancelled" && extras.abortSignal?.aborted) {
      if (job.mode === "follow-up") {
        await resolveWorkerHeld(
          api,
          store,
          job.owner,
          job.repo,
          job.issueNumber,
          job.headSha ?? "",
          "skipped",
          "job cancelled",
          job.prNumber
        );
      }
      await releaseLeaseOnShutdown(store, row.id, row.jobKey, leasedBy, logger, "worker expire failed");
      await rependWorkerProvenance(store, row.id);
      return "processed";
    }
    // Cancel, lost-owner, and external-shutdown above win. A recorded fence
    // failure overrides any runner return before ordinary settlement.
    if (latchFenceFailure) {
      const fenced = await settleWorkerLatchFenceFailure({
        failure: latchFenceFailure,
        store,
        api,
        config,
        rowId,
        leasedBy,
        target: {
          owner: job.owner,
          repo: job.repo,
          issueNumber: job.issueNumber,
          headSha: job.headSha ?? "",
          ...(job.prNumber !== undefined ? { prNumber: job.prNumber } : {}),
          ...(job.mode !== undefined ? { mode: job.mode } : {}),
          jobKey: issueJobKey(job),
          jobKind: row.kind,
        },
        logger,
        recordModelReached,
      });
      if (fenced) return fenced;
    }
    // `up-to-date`/`stuck` settle the ledger as `succeeded` (the run itself
    // succeeded) but published nothing: record the outcome as the ledger
    // reason so stranded-pending healing can tell them apart from real
    // pushes, which settle as `succeeded` with no reason. `no-changes`
    // already settles as `skipped` with its own reason.
    const reason =
      result.status === "no-changes"
        ? "no-changes"
        : result.status === "skipped"
          ? result.reason
          : result.status === "up-to-date" || result.status === "stuck"
            ? result.status
            : undefined;
    const latchReason = skipLatchReasonFromResult(result);
    if (latchReason) {
      await store.setIssueSkipReason(job.owner, job.repo, job.issueNumber, latchReason);
    }
    // A head-moved skip parks (never promotes) pending wakes: the pass ran
    // on a head that no longer exists. Set where the existing re-enqueue
    // condition holds, and passed to `markPublished` below.
    let parkWakesReason: string | undefined;
    if (result.status === "skipped" && job.mode === "follow-up" && reason) {
      const moved = parsePrHeadChangedReason(reason);
      if (moved?.to && moved.to !== job.headSha) {
        const enqueued = await store.enqueueIssue({
          ...job,
          headSha: moved.to,
          delivery: `head-changed-${row.id}-${moved.to}`,
          receivedAt: new Date().toISOString(),
        });
        logger(`${enqueued.queued ? "queued" : "deduped"} ${enqueued.key} after PR head changed`);
        // A cause accepted on the old head must not promote afterwards: a
        // pass on a head that moved would run stale. Park it instead; the
        // new-head row above is the wake. The re-enqueue is unchanged.
        parkWakesReason = "head-changed";
      }
    }
    const state = workerPublishedState(result.status);
    // Terminal no-push outcomes settle their publication intent as
    // `abandoned` so later reviews do not fail closed on a stale pending
    // intent. Pushed (`pr`/`pushed`) and thrown failures keep their
    // `confirmed`/`failed` path; only known no-publication terminals abandon.
    if (
      result.status === "no-changes" ||
      result.status === "skipped" ||
      result.status === "cancelled" ||
      result.status === "up-to-date" ||
      result.status === "stuck"
    ) {
      await abandonProvenanceIntent(
        {
          provenance: store.provenance,
          provenanceJob: {
            jobId: row.id,
            jobKey: row.jobKey,
            delivery: row.delivery,
            kind: row.kind,
            forge: effectiveConfig.forge,
            issueNumber: job.issueNumber,
          },
        },
        result.status === "skipped" && reason ? reason.slice(0, 2000) : result.status,
        logger
      );
    }
    const published = await store.markPublished(
      row.id,
      leasedBy,
      parkWakesReason ? { state, reason, parkWakesReason } : { state, reason },
      new Date(extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now())
    );
    if (published.promoted > 0) {
      logger(`promoted ${published.promoted} pending wake(s) for ${issueJobKey(job)}`);
    }
    if (published.parked > 0) {
      const parkReason = parkWakesReason ?? (published.cancelled ? "cancelled" : "generation-reset");
      logger(`parked ${published.parked} pending wake(s) for ${issueJobKey(job)}: ${parkReason}`);
    }
    if (result.status === "skipped") {
      const { settleStrictSlotForWorkerOutcome } = await import("./strict_refresh_terminal.ts");
      await settleStrictSlotForWorkerOutcome({
        slots: store.strictSlots,
        job,
        status: result.status,
        ...(reason !== undefined ? { reason } : {}),
        log: logger,
        ...(strictSlotGenerationAtStart !== undefined ? { expectedGeneration: strictSlotGenerationAtStart } : {}),
      });
    }
    if (published.cancelled) {
      await finishCancelledWorkerCleanup({ api, store, config, row, logger });
      if (
        (job as { strictRefresh?: boolean; mergeOnly?: boolean }).strictRefresh === true &&
        (job as { mergeOnly?: boolean }).mergeOnly === true &&
        typeof job.prNumber === "number"
      ) {
        try {
          const { selectStrictRefreshSuccessor, settleStrictSlotForCancelledJob } = await import(
            "./strict_refresh_terminal.ts"
          );
          const held = await store.strictSlots.listHeldSlots().catch(() => []);
          const slot = held.find((s) => s.owner === job.owner && s.repo === job.repo && s.prNumber === job.prNumber);
          if (slot && (slot.headSha ?? "").toLowerCase() === (job.headSha ?? "").toLowerCase()) {
            const inflight = await store.listInflight(500).catch(() => []);
            const successor = selectStrictRefreshSuccessor(inflight, {
              owner: job.owner,
              repo: job.repo,
              prNumber: job.prNumber,
              excludeJobKey: workerJobKey(job),
              fallbackHeadSha: slot.headSha,
              fallbackBaseSha: slot.baseSha,
            });
            await settleStrictSlotForCancelledJob({
              slots: store.strictSlots,
              owner: slot.owner,
              repo: slot.repo,
              baseBranch: slot.baseBranch,
              prNumber: slot.prNumber,
              headSha: slot.headSha,
              hasSuccessor: successor !== undefined,
              ...(successor ? { successor } : {}),
              log: logger,
              ...(strictSlotGenerationAtStart !== undefined ? { expectedGeneration: strictSlotGenerationAtStart } : {}),
            });
          }
        } catch {
          // Best-effort.
        }
      }
      return "processed";
    }
    recordJobCompleted(row.kind, state);
    logger(`${issueJobKey(job)} ${result.status}${reason ? `: ${reason}` : ""}`);
    if (published.promoted > 0) {
      // The promoted row is the live board state now: clear the finished
      // pass's reason instead of remembering it next to a queued successor.
      // `enqueueIssue` only clears on insert, and promotion inserts directly.
      await clearSitBestEffort(store.sits, job.owner, job.repo, job.issueNumber, logger);
    } else if (result.status === "no-changes" || (result.status === "skipped" && reason)) {
      // Generic worker bookkeeping never creates a maintainer wait: the
      // handover records it with explicit PR identity. A delayed outcome
      // must not recreate a settled wait, even on the same head SHA.
      const code = normalizeSitReason(reason ?? null);
      if (code !== "waiting-maintainer") {
        await rememberSitBestEffort(store.sits, job.owner, job.repo, job.issueNumber, reason, logger);
      }
    } else if (result.status === "pr" || result.status === "pushed" || state === "succeeded") {
      // Generic success never clears a maintainer wait: only the
      // hold-settlement gate clears after a successful status write or
      // positive evidence this exact hold settled. A delayed older
      // completion must not clear a newer review's wait.
      try {
        const existing = await store.sits.get(job.owner, job.repo, job.issueNumber);
        if (!existing || existing.reason !== "waiting-maintainer") {
          await clearSitBestEffort(store.sits, job.owner, job.repo, job.issueNumber, logger);
        }
      } catch {
        await clearSitBestEffort(store.sits, job.owner, job.repo, job.issueNumber, logger);
      }
    }
    // A freshly latched object gets its board row now, not on some later run:
    // latchReason is already computed above, and still flows through normalizeSitReason.
    // Placed after the clear branch because stuck publishes as succeeded.
    if (latchReason) {
      await rememberSitBestEffort(store.sits, job.owner, job.repo, job.issueNumber, latchReason, logger);
    }
    if (extras.breaker) extras.breaker.recordModelReached();
    else await store.recordRoleSuccess("worker");
    const prNumber = pushedPrNumber(result);
    if (prNumber !== undefined) {
      try {
        const conflictJob = await conflictJobIfUnmergeable(api, job, prNumber, logger, {
          botUsername: config.botUsername,
          ignoreConflictsLabel: repoIgnoreLabel,
        });
        if (conflictJob) {
          const enqueued = await store.enqueueIssue(conflictJob);
          logger(`${enqueued.queued ? "queued" : "deduped"} ${enqueued.key} after-push mergeable=false`);
        }
      } catch (enqueueErr) {
        logger(`after-push conflict enqueue failed: ${errorMessage(enqueueErr)}`);
      }
    }
    return "processed";
  } catch (err) {
    stopHeartbeat();
    // Shared worker infra settlement wiring for the PR-read deferral below
    // and the generic infra failure further down; only row/err/runner and
    // the optional PR-read fields differ per call.
    const settleWorkerInfra = (
      o: Omit<WorkerInfraSettleOpts, "store" | "api" | "config" | "leasedBy" | "nowMs" | "logger" | "skipLatches">
    ) =>
      settleWorkerInfraFailure({
        store,
        api,
        config,
        leasedBy,
        logger,
        skipLatches: workerSkipLatches,
        nowMs: extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
        ...o,
      });
    // Terminal-aware provenance: requeues keep `pending` (fail-closed for retry); terminal exits abandon.
    if (await settleObservedCancel(row.owner, row.repo, row.issueNumber ?? 0, row.jobKey).catch(() => false)) {
      await abandonWorkerProvenance(store, row.id, "job cancelled");
      return "processed";
    }
    if (!extras.abortSignal?.aborted && isModelRunLimitWaitError(err)) {
      await releaseIssueWorkOnLimitWait({
        store,
        row,
        nowMs: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
        logger,
      });
      await settleModelRunLimitWait({
        store,
        row,
        leasedBy,
        err,
        previousError: row.error,
        nowMs: extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
        logger,
      });
      await reconcileLimitWaitCommentForRow({
        store,
        api,
        botUsername: config.botUsername,
        row,
        logger,
        nowMs: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
      });
      await rependWorkerProvenance(store, row.id);
      return "processed";
    }
    if (extras.abortSignal?.aborted || isPiShutdownInterrupted(err)) {
      logger(`worker job ${row.jobKey} interrupted`);
      if (isPiShutdownInterrupted(err)) {
        const outcome = await releasePiShutdownLease({
          store,
          id: row.id,
          jobKey: row.jobKey,
          leasedBy,
          logger,
          recoverCommitted: async (current) => {
            if (current.resultMarkdown || current.resultReason) {
              const state = current.resultMarkdown ? "succeeded" : "skipped";
              const reason = current.resultMarkdown ? undefined : (current.resultReason ?? undefined);
              const published = await store.markPublished(
                current.id,
                leasedBy,
                {
                  state,
                  ...(reason ? { reason } : {}),
                },
                new Date(extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now())
              );
              if (!published.cancelled) recordJobCompleted(current.kind, state);
            } else {
              const published = await publishWorkerFailureRow(store, api, config, current, logger);
              if (!published.cancelled) recordJobCompleted(current.kind, published.skipped ? "skipped" : "failed");
            }
          },
        });
        assertPiShutdownReleaseSettled(outcome, row.jobKey);
      } else {
        await releaseLeaseOnShutdown(store, row.id, row.jobKey, leasedBy, logger, "worker expire failed");
      }
      await rependWorkerProvenance(store, row.id);
      return "processed";
    }
    // Fence settle publishes a terminal result, so the intent is abandoned with it.
    if (latchFenceFailure) {
      const fenced = await settleWorkerLatchFenceFailure({
        failure: latchFenceFailure,
        store,
        api,
        config,
        rowId,
        leasedBy,
        target: {
          owner: row.owner,
          repo: row.repo,
          issueNumber: row.issueNumber ?? 0,
          headSha: row.headSha ?? "",
          ...(row.prNumber != null ? { prNumber: row.prNumber } : {}),
          mode: row.kind,
          jobKey: row.jobKey,
          jobKind: row.kind,
        },
        logger,
        recordModelReached,
      });
      if (fenced) {
        await abandonWorkerProvenance(store, row.id, "worker latch fence settled");
        return fenced;
      }
    }
    if (abort.signal.aborted) {
      logger(`${row.jobKey} cancelled`);
      await rependWorkerProvenance(store, row.id);
      return "processed";
    }
    if (await handleWorkerVisibilityTickError(err)) return "processed";
    // GitHub PR-read deferral (jumi#1445): no model ran, so neither the
    // infra breaker nor a success is recorded; the shared infra ladder
    // requeues or exhausts with the PR-read reason.
    if (
      await handleGithubPrReadTickError(
        {
          store,
          row,
          leasedBy,
          nowMs: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
          role: "worker",
          logger,
          onRecovery: () => rependWorkerProvenance(store, row.id),
          settle: async (current, prReadErr) =>
            settleWorkerInfra({
              row: current,
              err: prReadErr,
              failedRunner: null,
              exhaustReason: GITHUB_PR_READ_EXHAUSTED_REASON,
              expectedGeneration: payloadGenerationOf(row.payload),
              retryAfterMs: prReadErr.retryAfterMs,
            }),
        },
        err
      )
    ) {
      return "processed";
    }
    {
      const baseMessage = errorMessage(err);
      const triedSuffix = describeTriedRunnersSuffix(err);
      logger(`worker job ${row.jobKey} failed: ${baseMessage}${triedSuffix ? ` ${triedSuffix}` : ""}`);
    }
    {
      const credit = await settlePiCreditFailure({
        store,
        row,
        leasedBy,
        err,
        nowMs: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
        logger,
        role: "worker",
      });
      if (credit === "cancelled") {
        await settleObservedCancel(row.owner, row.repo, row.issueNumber ?? 0, row.jobKey).catch((cancelErr) => {
          logger(`worker cancel settle failed ${row.jobKey}: ${errorMessage(cancelErr)}`);
        });
        await abandonWorkerProvenance(store, row.id, "job cancelled");
        return "processed";
      }
      if (credit === "handled") {
        await rependWorkerProvenance(store, row.id);
        return "processed";
      }
    }
    if (isQuotaWaitError(err)) {
      const failedRunner = failedRunnerNameForWorkerRetry(config, err);
      if (extras.runnerCooldowns && failedRunner && typeof store.recordRunnerCooldown === "function") {
        const until = extras.runnerCooldowns.cooldownUntil(failedRunner);
        const entry = extras.runnerCooldowns.entry(failedRunner);
        if (until > Date.now()) {
          await store
            .recordRunnerCooldown("worker", failedRunner, until, entry?.reason, entry?.source, entry?.fingerprint)
            .catch(() => undefined);
        }
      }
      // QuotaWaitError already encodes the job's effective-chain decision in
      // throwIfQuotaWait: it only throws when every entry is cooled, with the
      // earliest cooldown end as the backoff. Rechecking the full configured
      // chain here (which can include runners excluded from this job) would
      // defeat that decision with an immediate retry that loops every tick.
      try {
        const now = Date.now();
        // A Pi quota hold carries its attempt stamp through the requeue (the
        // tick path never calls `saveResult`, which would block the requeue).
        // Legacy quota errors carry no stamp and keep the existing behavior.
        const piAttempt = (err as { piAttempt?: import("./pi_attempt.ts").PiAttemptStamp }).piAttempt;
        const requeued = await store.requeueInfra(
          row.id,
          leasedBy,
          err.backoffMs,
          err.marker,
          undefined,
          failedRunner,
          piAttempt ? { harnessMode: "pi", piAttempt } : undefined
        );
        if (requeued) await releaseIssueWorkOnLimitWait({ store, row, nowMs, logger });
        if (extras.quotaCooldown) extras.quotaCooldown.recordWaitUntil(now + err.backoffMs);
        else await store.recordRoleQuotaWait("worker", now + err.backoffMs);
        logDiagnostic(logger, "opencode_quota_wait", {
          count: err.count,
          next_at: new Date(now + err.backoffMs).toISOString(),
          budget_remaining_ms: err.budgetRemainingMs,
        });
        logger(`quota-wait ${row.jobKey} backoff=${err.backoffMs} n=${err.count}`);
        await rependWorkerProvenance(store, row.id);
      } catch (quotaErr) {
        logger(`worker quota requeue failed ${row.jobKey}: ${errorMessage(quotaErr)}`);
        try {
          await store.expireLease(row.id, leasedBy, new Date(), failedRunner);
        } catch (expireErr) {
          logger(`worker expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
        }
        await rependWorkerProvenance(store, row.id);
      }
      return "processed";
    }
    if (isGithubRateLimitWaitError(err) || isGithubRateLimitError(err)) {
      await settleWorkerGithubRateLimit({
        store,
        api,
        config,
        row,
        leasedBy,
        err,
        nowMs: extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
        logger,
        failedRunner: failedRunnerNameForWorkerRetry(config, err),
      });
      return "processed";
    }
    if (isPiFreshPrLookupError(err)) {
      // Unknown fresh-admission PR lookup (jumi#1409): same-row bounded
      // retry with a fresh read next attempt; exhaustion already saved
      // the lookup reason and settles failed through the generic path.
      await settlePiFreshPrLookupRetry({
        store,
        api,
        config,
        row,
        leasedBy,
        err,
        nowMs: extras.now?.() ?? Date.now(),
        logger,
      });
      return "processed";
    }
    if (isPiConflictBaseMovedError(err)) {
      // Validated Pi conflict resolution whose target moved (jumi#1096):
      // durable bounded retry on the same row (survives restarts, coalesces
      // wakes). No `saveResult` before the requeue so the retry is never
      // blocked; exhaustion is settled terminally in `pi_jobs` with the
      // distinct reason and operator action for the board.
      try {
        const failedRunner = failedRunnerNameForWorkerRetry(config, err);
        await store.requeueInfra(
          row.id,
          leasedBy,
          err.backoffMs,
          err.marker,
          undefined,
          failedRunner,
          err.piAttempt ? { harnessMode: "pi", piAttempt: err.piAttempt } : undefined
        );
        logger(`pi-conflict-base-moved ${row.jobKey} backoff=${err.backoffMs} n=${err.count}`);
        await rependWorkerProvenance(store, row.id);
      } catch (baseMovedErr) {
        logger(`worker base-moved requeue failed ${row.jobKey}: ${errorMessage(baseMovedErr)}`);
        try {
          await store.expireLease(row.id, leasedBy, new Date(), failedRunnerNameForWorkerRetry(config, err));
        } catch (expireErr) {
          logger(`worker expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
        }
        await rependWorkerProvenance(store, row.id);
      }
      return "processed";
    }
    if (isInfraFailure(err)) {
      const failedRunner = failedRunnerNameForWorkerRetry(config, err);
      if (extras.breaker) extras.breaker.recordInfra();
      else await store.recordRoleInfra("worker");
      await settleWorkerInfra({ row, err, failedRunner });
      return "processed";
    }
    if (extras.breaker) extras.breaker.recordModelReached();
    else await store.recordRoleSuccess("worker");
    await settleWorkerGenericFailure({
      store,
      api,
      config,
      row,
      leasedBy,
      err,
      failedRunner: failedRunnerNameForWorkerRetry(config, err),
      nowMs: extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
      logger,
      skipLatches: workerSkipLatches,
    });
    return "processed";
  } finally {
    setActiveRunUsageRecording(undefined);
    unbindAbort();
    runningPid = undefined;
    aborts?.delete(key);
    pids?.delete(key);
    stopHeartbeat();
    await settleIssueWorkTerminal({
      store,
      row,
      nowMs: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
      logger,
    });
  }
}
