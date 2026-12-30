import { hostname } from "node:os";
import { resolveApiKeyUsdCap } from "./api_key_spend.ts";
import { drainAutomergeReconcile } from "./automerge_reconcile_drain.ts";
import { BOARD_PORT, type BoardPullForge, createBoardFetchHandler } from "./board.ts";
import { boardSignInAnchors } from "./board_runner_state.ts";
import {
  CI_ABSENT_NOTE,
  CI_ABSENT_REASON,
  CI_LOOKUP_FAILED_REASON,
  CI_PENDING_REASON,
  type CiCheckSummary,
  decideCiLookupRetry,
  resolveCiGate,
  reviewSkipReasonForCi,
} from "./ci.ts";
import { bypassCiFailedForReviewIfEscalated } from "./ci_escalation.ts";
import type { ServiceConfig } from "./config.ts";
import { loadConfig, scrubSecretEnv } from "./config.ts";
import { meterWebhook, recordJobCompleted, renderEphemeralMetrics, renderWebhookMetrics } from "./control_metrics.ts";
import {
  chainHasCodex,
  chainHasOpenCodeXai,
  createOrdinalDeviceLoginServer,
  deviceLoginResultLogger,
  ORDINAL_DEVICE_LOGIN_PORT,
} from "./device_login.ts";
import { formatBytes, logDiagnostic, sampleMemory } from "./diagnostics.ts";
import type { Engine } from "./engine.ts";
import { thrownRunner } from "./engine.ts";
import { settleEngineRateLimitGiveUp, settleEngineVisibilityExhausted } from "./engine_rate_limit_settle.ts";
import { publishedJobResult, publishedState, settleFailedEngineRow } from "./engine_settle.ts";
import { payloadGenerationOf, webhookWakeDeliveryFallback } from "./followup_wake_causes.ts";
import { createForge, type Forge, type Tracker } from "./forge.ts";
import { forgeCapabilities } from "./forge_capabilities.ts";
import {
  decideServerPayloadAdmission,
  decideServerPreAdmission,
  isSameRepoOnlyPolicy,
  mapServerAdmission,
  webhookPolicyFor,
} from "./gitea_admission.ts";
import { renderGithubMetrics } from "./github_metrics.ts";
import { GITHUB_PR_READ_EXHAUSTED_REASON } from "./github_pr_read.ts";
import { handleGithubPrReadTickError } from "./github_pr_read_tick.ts";
import {
  decideGithubRateLimitRetry,
  githubRateLimitResetAtMs,
  githubRateLimitRetryAfterMs,
  isGithubRateLimitError,
  isGithubRateLimitWaitError,
} from "./github_rate_limit.ts";
import { handleGithubWebhook, pickupPolicyForForge } from "./github_webhook.ts";
import { enqueueFollowUpFromReview } from "./handover.ts";
import type { HandoverPath } from "./handover_round_cap_report.ts";
import { harnessModeMatches, normalizeHarnessMode, throwIfPiHarness } from "./harness_mode.ts";
import { type InfraCircuitBreaker, isInfraFailure } from "./infra.ts";
import { piSeamsWithClock, type SettleInfraFailureOpts, settleInfraFailure } from "./infra_reconcile.ts";
import { syncIssueWorkDeploymentForTick } from "./issue_work_admission.ts";
import {
  bindActiveModelRunLease,
  isModelRunLimitWaitError,
  resolveModelRunLimit,
  runWithModelRunRecorder,
} from "./model_run_limit.ts";
import { settleModelRunLimitWait } from "./model_run_wait.ts";
import { ensureOpenCodeWellKnownAuth } from "./opencode_auth.ts";
import { adoptOpenCodeDbCredentials } from "./opencode_credentials.ts";
import { ownerPolicyField } from "./owner_required_gate.ts";
import { pullAuthorCanPush } from "./permissions.ts";
import { settlePiCreditFailure } from "./pi_credit_flow.ts";
import { isPiFinalRetryMarker } from "./pi_final_retry.ts";
import { effectivePiRetryError } from "./pi_pool_hold.ts";
import { isPiReviewTimeoutReason } from "./pi_profiles.ts";
import {
  assertPiShutdownReleaseSettled,
  isPiShutdownInterrupted,
  releasePiShutdownLease,
} from "./pi_shutdown_contract.ts";
import { dueLeaseCurrent, handlePiVisibilityTickError } from "./pi_visibility_tick.ts";
import { settlePushObligationForAdmittedJob } from "./push_confirm.ts";
import type { EnqueueResult } from "./queue.ts";
import { isQuotaWaitError, type QuotaCooldown } from "./quota.ts";
import { prepareQuotaRuntime } from "./quota_ledger.ts";
import { handleReclaimPublishFailure } from "./reclaim_publish.ts";
import {
  effectiveLeaseMs,
  effectiveReviewBudget,
  effectiveTimeoutMsForKind,
  isOwnerFileUnreadableError,
  isReviewDraftsEnabled,
  loadDefaultBranchSettings,
  loadReviewDraftsEnabled,
  REPO_MODE_OFF_REASON,
  resolveRepoMode,
  resolveRepoModeStrict,
} from "./repo_settings.ts";
import type { PersistReviewResult, ReviewApi, ReviewResult, WorkspacePreparer } from "./review.ts";
import {
  CI_RELIST_DELAY_MS,
  inspectOtherChecks,
  PR_AUTHOR_CANNOT_PUSH,
  publishReviewResult,
  reviewJobKey,
  reviewPullRequest,
  skipReasonForHeadChange,
  skipReasonForPR,
} from "./review.ts";
import { enqueueReviewWithCiGate } from "./review_gate.ts";
import {
  clearPendingHandover,
  resumePendingHandoffs,
  savedEffectiveBlockingQuestionAuthors,
} from "./review_handover_pending.ts";
import {
  createPgReviewJobStore,
  HEARTBEAT_MS,
  hasPersistedResult,
  isJobMode,
  isQueueUnavailable,
  QUEUE_POLL_MS,
  REVIEW_KIND,
  type ReviewJobRecord,
  type ReviewJobStore,
  renderQueueMetrics,
  WORKER_JOB_KINDS,
} from "./review_jobs.ts";
import {
  armReviewLimitWaitResume,
  finishReviewLimitWaitsForRepo,
  reconcileReviewLimitWaitAfterPark,
  reconcileReviewLimitWaitForRow,
  reconcileReviewLimitWaitOnTick,
} from "./review_limit_wait.ts";
import { defaultForgeIdentity } from "./review_meta.ts";
import type { RoleHarnessResolver } from "./role_harness.ts";
import { clearSitBestEffort, rememberSitBestEffort } from "./router_sits.ts";
import { renderLedgerMetrics, setActiveRunUsageRecording } from "./run_usage.ts";
import { runnerAuthFingerprints } from "./runner_cooldown.ts";
import { orderedRunners, runnerNameForStamp } from "./runners.ts";
import { workerMailboxApi } from "./server_mailbox.ts";
import { installProcessShutdown, releaseLeaseOnShutdown } from "./shutdown.ts";
import { describeTriedRunnersSuffix } from "./sticky_failure.ts";
import { resolveQuotaLimits, runWithQuotaRuntime } from "./subscription_quota.ts";
import type { ReviewJob } from "./types.ts";
import { errorMessage, isAbortError } from "./util/error.ts";
import {
  isReviewWebhookAction,
  parsePullRequestPayload,
  peekWebhookAction,
  validateWebhookPayload,
  verifyGiteaSignature,
} from "./webhook.ts";
import { createDeliveryDedupe, type DeliveryDedupe } from "./webhook_delivery.ts";
import { publishWorkerFailureRow } from "./worker_failure_publish.ts";
import type { WorkerHarnessResolver } from "./worker_harness.ts";
import {
  cancelLedgerWorkerJobs,
  type HandleWorkerWebhookDeps,
  handleWorkerWebhookEvent,
  settleReviewsForClosedPull,
} from "./worker_webhook.ts";
import type { GitRunner } from "./workspace.ts";
import { createReviewWorkspace, gitAuthResolverFor, removeReviewWorkspace } from "./workspace.ts";
import { adoptOrphanXaiSibling } from "./xai_auth.ts";

// Re-exported so existing `server.ts` import sites (tests) keep working.
export { workerMailboxApi };

function log(message: string) {
  console.log(`[server] ${message}`);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function authMatches(actual: string | null, expected?: string): boolean {
  if (!expected) return true;
  return actual === expected || actual === `Bearer ${expected}`;
}

export function shouldSeedOpenCodeAuth(role: ServiceConfig["role"]): boolean {
  return role !== "router";
}

export interface ReviewQueueLike {
  enqueue(job: ReviewJob, opts?: import("./review_jobs.ts").EnqueueReviewOpts): EnqueueResult | Promise<EnqueueResult>;
}

export interface FetchHandlerDeps {
  queue: ReviewQueueLike;
  logger?: (message: string) => void;
  renderMetrics?: () => string | Promise<string>;
  webhookEnabled?: boolean;
  getPR?: ReviewApi["getPR"];
  worker?: HandleWorkerWebhookDeps;
  /** Full forge for router-side CI gating (pending -> waiting, not dispatchable). */
  ciApi?: Pick<ReviewApi, "listCommitStatuses" | "listCheckRuns" | "listActionJobs" | "getActionJobLogs" | "getRepo">;
  /** HOME for CI latch reads (defaults to config.home). */
  ciHome?: string;
  /** Replay guard for delivery IDs. Defaults to a handler-local LRU. */
  deliveryDedupe?: DeliveryDedupe;
  /**
   * Selected worker Job harness override for follow-up CI holds. When
   * absent the worker template is read when configured. Re-evaluated on
   * every delivery.
   */
  workerHarnessMode?: string | undefined;
  /** Injected worker-harness resolver (tests). */
  resolveWorkerHarness?: WorkerHarnessResolver | undefined;
  /** Selected engine Job harness override for trusted review requests. */
  engineHarnessMode?: string | undefined;
  /** Injected engine-harness resolver (tests). */
  resolveEngineHarness?: RoleHarnessResolver | undefined;
}

export interface RunReviewJobExtras {
  persistResult?: (result: PersistReviewResult) => Promise<void>;
  /** Fail-open recorder for per-review 💡 counts. ProcessEngineTick wires it to the ledger. */
  recordSuggestions?: (counts: import("./review_suggestions.ts").ReviewSuggestionCounts) => Promise<void>;
  /** Fail-open recorder for per-finding 🔴/🟡 outcomes. Wired to the ledger like suggestions. */
  recordFindings?: (rows: import("./review_findings.ts").NewReviewFindingRow[]) => Promise<void>;
  /** Review round for recorded finding rows (1-based ledger attempt). Defaults to 1. */
  reviewRound?: number;
  /** Writer runner stamp for recorded finding rows. Resolved via provenance when unset. */
  writerRunner?: string | null;
  engine?: Engine;
  openCodeRunner?: Engine;
  workspacePreparer?: WorkspacePreparer;
  gitRunner?: GitRunner;
  abortSignal?: AbortSignal;
  /** One-shot process SIGTERM/SIGINT only (never the shared/lease-loss signal). */
  processShutdownSignal?: AbortSignal;
  heartbeatMs?: number;
  jobId?: string;
  breaker?: InfraCircuitBreaker;
  quotaCooldown?: QuotaCooldown;
  runnerCooldowns?: import("./runner_cooldown.ts").RunnerCooldownStore;
  runnerCooldownConfig?: import("./runner_cooldown.ts").RunnerCooldownConfig;
  cooldownNowMs?: () => number;
  /** Current credential fingerprints by runner name; clears auth cooldowns on rotation. */
  authFingerprints?: Record<string, string | undefined>;
  /** Shared subscription quota readings and limits for rest enforcement. */
  quotaRuntime?: import("./subscription_quota.ts").QuotaRuntime;
  ciRelistDelayMs?: number;
  /** Lookup budget expired with no checks. Review, and say the repository has no CI. */
  assumeNoCi?: boolean;
  remainingLeaseMs?: () => number | Promise<number>;
  extendLease?: () => Promise<boolean>;
  now?: () => number;
  /** Previous job error (quota-wait marker) for the wait-budget decision. */
  previousError?: string | null;
  /** This lease resumed a limit-wait park (captured before leasing consumed the marker). */
  resumedLimitWait?: boolean;
  /** Runner name that failed the previous attempt; retry starts on the next runner under random-start. */
  failedRunner?: string | null;
  /**
   * Explicitly selected verdict contract for this job's attempts. When absent
   * the parent derives it per attempt from that attempt's runner capability.
   */
  verdictContract?: import("./review_verdict_contract.ts").ReviewVerdictContract;
  /** Durable writer provenance. ProcessEngineTick wires `store.provenance`; unset fails closed only when the policy is enabled. */
  provenance?: import("./provenance.ts").ProvenanceStore;
  /** Postgres ledger for review stuck state. ProcessEngineTick wires `store.skipLatches`; without it review falls back to the HOME file. */
  skipLatches?: import("./skip_latches.ts").SkipLatchStore;
  /** Durable escalation claims and review job identity; ProcessEngineTick wires both. */
  escalationClaims?: import("./review_escalations.ts").EscalationClaimStore;
  reviewJobId?: number;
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
}

export async function runReviewJob(
  config: ServiceConfig,
  job: ReviewJob,
  api: ReviewApi,
  logger: (message: string) => void = log,
  extras: RunReviewJobExtras = {}
): Promise<ReviewResult> {
  // Deployment-only harness gate: legacy follows the existing dispatch;
  // explicit pi fails here before any runner spawns (no Pi import on this path).
  throwIfPiHarness(config.harnessMode ?? "legacy");
  const pr = await api.getPR(job.owner, job.repo, job.prNumber);
  const early = skipReasonForPR(pr) ?? skipReasonForHeadChange(pr, job.headSha);
  if (early) {
    logger(`${job.owner}/${job.repo}#${job.prNumber} skipped: ${early}`);
    return { status: "skipped", reason: early };
  }
  // Draft / WIP review gate and size budget come from the default branch.
  // Fail-open to today's behaviour (skip drafts, deployment budget) so an
  // unreadable file never reviews a draft by accident.
  let effectiveBudget = { maxFiles: config.maxFiles, maxPatchBytes: config.maxPatchBytes };
  try {
    const { load: budgetLoad } = await loadDefaultBranchSettings(api, job.owner, job.repo, undefined, logger);
    const draftsEnabled = budgetLoad.state === "valid" ? isReviewDraftsEnabled(budgetLoad) : false;
    const { skipReasonForDraft } = await import("./review.ts");
    const draftSkip = skipReasonForDraft(pr, draftsEnabled);
    if (draftSkip) {
      logger(`${job.owner}/${job.repo}#${job.prNumber} skipped: ${draftSkip}`);
      return { status: "skipped", reason: draftSkip };
    }
    effectiveBudget = effectiveReviewBudget(budgetLoad, {
      maxFiles: config.maxFiles,
      maxFilesMax: config.maxFilesMax,
      maxPatchBytes: config.maxPatchBytes,
      maxPatchBytesMax: config.maxPatchBytesMax,
    });
  } catch {
    const { isWipOrDraft } = await import("./gitea_issues.ts");
    if (isWipOrDraft(pr)) {
      logger(`${job.owner}/${job.repo}#${job.prNumber} skipped: draft or WIP pull request`);
      return { status: "skipped", reason: "draft or WIP pull request" };
    }
  }
  if (!(await pullAuthorCanPush(api, job.owner, job.repo, pr))) {
    logger(`${job.owner}/${job.repo}#${job.prNumber} skipped: ${PR_AUTHOR_CANNOT_PUSH}`);
    return { status: "skipped", reason: PR_AUTHOR_CANNOT_PUSH };
  }
  const conflict = (await import("./review_conflict.ts")).conflictReason(pr);
  if (conflict) {
    logger(`${job.owner}/${job.repo}#${job.prNumber} skipped: ${conflict}`);
    return { status: "skipped", reason: conflict };
  }
  let noCiNote: string | undefined;
  let escalationBypassCheck: string | undefined;
  let ciChecks: CiCheckSummary[] | undefined;
  let ciPendingOptional: readonly string[] | undefined;
  let headFailedCheckNames: string[] = [];
  let ciGateWait: import("./repo_settings.ts").CiGateWait = "required";
  let ciGateRequiredContexts: readonly string[] | undefined;
  try {
    const gate = await resolveCiGate(api, {
      owner: job.owner,
      repo: job.repo,
      prNumber: job.prNumber,
      baseBranch: pr.base.ref,
      log: logger,
    });
    ciGateWait = gate.wait;
    ciGateRequiredContexts = gate.requiredContexts;
  } catch {
    ciGateWait = "required";
  }
  const inspectHeadCi = async (relist?: boolean): Promise<string | undefined> => {
    try {
      const ci = await inspectOtherChecks(
        {
          api,
          owner: job.owner,
          repo: job.repo,
          prNumber: job.prNumber,
          home: config.home,
          abortSignal: extras.abortSignal,
          ciRelistDelayMs: extras.ciRelistDelayMs,
          baseBranch: pr.base.ref,
          ...(ciGateRequiredContexts ? { requiredContexts: ciGateRequiredContexts } : {}),
          ...(ciGateWait !== "required" ? { wait: ciGateWait } : {}),
          ...(relist === false ? { relist: false as const } : {}),
        },
        job.headSha,
        logger
      );
      if (ci.checks.length > 0) ciChecks = ci.checks;
      if (ci.pendingOptional.length > 0) ciPendingOptional = ci.pendingOptional;
      headFailedCheckNames = ci.failed.map((check) => check.name);
      return reviewSkipReasonForCi(ci, ciGateWait);
    } catch (err) {
      if (isAbortError(err) || extras.abortSignal?.aborted) throw err;
      logger(`CI inspect failed for ${job.owner}/${job.repo}#${job.prNumber}: ${errorMessage(err)}`);
      return CI_LOOKUP_FAILED_REASON;
    }
  };
  if (!extras.assumeNoCi) {
    const ciSkip = await inspectHeadCi();
    if (ciSkip) {
      // Fail closed: only this review row's own admitted claim, matched by
      // repository, pull, head and check while that check fails live, may
      // bypass. A coverage read error retries without consuming the row.
      let bypass: Awaited<ReturnType<typeof bypassCiFailedForReviewIfEscalated>>;
      try {
        bypass = await bypassCiFailedForReviewIfEscalated({
          escalationClaims: extras.escalationClaims,
          reviewJobId: extras.reviewJobId,
          owner: job.owner,
          repo: job.repo,
          prNumber: job.prNumber,
          headSha: job.headSha,
          failedNames: headFailedCheckNames,
          action: job.action,
          skipReason: ciSkip,
        });
      } catch (err) {
        logger(`escalation coverage read failed for ${job.owner}/${job.repo}#${job.prNumber}: ${errorMessage(err)}`);
        return { status: "skipped", reason: CI_LOOKUP_FAILED_REASON };
      }
      if (bypass) {
        noCiNote = bypass.note;
        escalationBypassCheck = bypass.check;
        logger(`${job.owner}/${job.repo}#${job.prNumber} body-only review runs despite: ${ciSkip}`);
      } else {
        logger(`${job.owner}/${job.repo}#${job.prNumber} skipped: ${ciSkip}`);
        return { status: "skipped", reason: ciSkip };
      }
    }
  } else {
    const ciSkip = await inspectHeadCi(false);
    if (ciSkip && ciSkip !== CI_ABSENT_REASON) {
      logger(`${job.owner}/${job.repo}#${job.prNumber} skipped: ${ciSkip}`);
      return { status: "skipped", reason: ciSkip };
    }
    if (ciSkip === CI_ABSENT_REASON) noCiNote = CI_ABSENT_NOTE;
  }
  const workspace = await createReviewWorkspace(config.workdir, job);
  try {
    const result = await reviewPullRequest({
      api,
      tracker: api,
      forge: api,
      owner: job.owner,
      repo: job.repo,
      prNumber: job.prNumber,
      expectedHeadSha: job.headSha,
      model: config.model,
      variant: config.variant,
      fallbackModel: config.fallbackModel,
      fallbackVariant: config.fallbackVariant,
      chain: orderedRunners(config),
      independentReview: config.independentReview,
      runnerSelection: config.runnerSelection,
      provenance: extras.provenance,
      forgeKind: config.forge,
      remainingLeaseMs: extras.remainingLeaseMs,
      extendLease: extras.extendLease,
      workspace,
      giteaUrl: config.giteaUrl,
      giteaToken: config.giteaToken,
      meta: {
        webhookSecret: config.webhookSecret,
        giteaUrl: config.giteaUrl,
        ...(config.forgeIdentity ? { forgeIdentity: config.forgeIdentity } : {}),
        jobId: extras.jobId ?? job.delivery,
      },
      gitAuthResolver: gitAuthResolverFor(config, api, { owner: job.owner, repo: job.repo }),
      botUsername: config.botUsername,
      blockingQuestionAuthors: config.blockingQuestionAuthors,
      automergeRepos: config.automergeRepos,
      automergeEnabled: config.automergeEnabled,
      trustedSenderLogins: config.trustedSenderLogins,
      configRequiredOwners: config.configRequiredOwners,
      ...ownerPolicyField(config),
      home: config.home,
      ...(extras.skipLatches ? { skipLatches: extras.skipLatches } : {}),
      ...(extras.escalationClaims ? { escalationClaims: extras.escalationClaims } : {}),
      ...(extras.reviewJobId != null ? { reviewJobId: extras.reviewJobId } : {}),
      sanitizeOpenCodeEnv: true,
      timeoutMs: config.opencodeTimeoutMs,
      setupTimeoutMaxMs: config.setupTimeoutMaxMs,
      maxFiles: effectiveBudget.maxFiles,
      maxPatchBytes: effectiveBudget.maxPatchBytes,
      maxFilesMax: config.maxFilesMax,
      maxPatchBytesMax: config.maxPatchBytesMax,
      maxOutputBytes: config.maxOutputBytes,
      maxIncompleteRetries: config.maxIncompleteRetries,
      logger: (message) => logger(message),
      persistResult: extras.persistResult,
      recordSuggestions: extras.recordSuggestions,
      ...(extras.recordFindings ? { recordFindings: extras.recordFindings } : {}),
      ...(extras.reviewRound !== undefined ? { reviewRound: extras.reviewRound } : {}),
      ...(extras.writerRunner ? { writerRunner: extras.writerRunner } : {}),
      engine: extras.engine ?? extras.openCodeRunner,
      workspacePreparer: extras.workspacePreparer,
      gitRunner: extras.gitRunner,
      abortSignal: extras.abortSignal,
      jobId: extras.jobId ?? job.delivery,
      ciRelistDelayMs: extras.ciRelistDelayMs,
      inspectOtherChecks: false,
      reviewAction: job.action,
      ...(ciChecks ? { ciChecks, ciHeadSha: job.headSha } : {}),
      ...(ciPendingOptional && ciPendingOptional.length > 0 ? { ciPendingOptional } : {}),
      noCiNote,
      ...(escalationBypassCheck ? { escalationBypassCheck } : {}),
      previousError: extras.previousError,
      resumedLimitWait: extras.resumedLimitWait,
      failedRunner: extras.failedRunner,
      ...(extras.verdictContract ? { verdictContract: extras.verdictContract } : {}),
      ...(extras.runnerCooldowns ? { runnerCooldowns: extras.runnerCooldowns } : {}),
      ...((extras.runnerCooldownConfig ?? (config as { runnerCooldown?: unknown }).runnerCooldown)
        ? {
            runnerCooldownConfig:
              extras.runnerCooldownConfig ??
              (config as { runnerCooldown: import("./runner_cooldown.ts").RunnerCooldownConfig }).runnerCooldown,
          }
        : {}),
      ...(extras.cooldownNowMs ? { cooldownNowMs: extras.cooldownNowMs } : {}),
      ...(extras.authFingerprints ? { authFingerprints: extras.authFingerprints } : {}),
      ...(extras.quotaRuntime ? { quotaRuntime: extras.quotaRuntime } : {}),
    });
    logger(`${job.owner}/${job.repo}#${job.prNumber} ${result.status}${result.reason ? `: ${result.reason}` : ""}`);
    return result;
  } finally {
    const before = await sampleMemory(process.pid);
    logDiagnostic(logger, "workspace_remove_start", {
      review: `${job.owner}/${job.repo}#${job.prNumber}`,
      workspace,
      parent_rss_bytes: before.rssBytes,
      parent_rss_h: formatBytes(before.rssBytes),
      cgroup_bytes: before.cgroupBytes,
      cgroup_h: formatBytes(before.cgroupBytes),
    });
    await removeReviewWorkspace(workspace);
    const after = await sampleMemory(process.pid);
    logDiagnostic(logger, "workspace_remove_end", {
      review: `${job.owner}/${job.repo}#${job.prNumber}`,
      workspace,
      parent_rss_bytes: after.rssBytes,
      parent_rss_h: formatBytes(after.rssBytes),
      cgroup_bytes: after.cgroupBytes,
      cgroup_h: formatBytes(after.cgroupBytes),
    });
  }
}

function bindAbort(signal: AbortSignal | undefined, fn: () => void): void {
  if (!signal) return;
  if (signal.aborted) {
    fn();
    return;
  }
  signal.addEventListener("abort", fn, { once: true });
}

export function createFetchHandler(config: ServiceConfig, deps: FetchHandlerDeps) {
  const logger = deps.logger ?? log;
  const webhookEnabled = deps.webhookEnabled ?? true;
  const deliveryDedupe = deps.deliveryDedupe ?? createDeliveryDedupe();
  return async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") return json(200, { ok: true });
    if (url.pathname === "/metrics") {
      if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "method not allowed" });
      // Health gauges only by default: durable totals come from the router's
      // ledger export, and re-exporting the same names here would double them.
      const body = await (deps.renderMetrics ?? renderEphemeralMetrics)();
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" },
      });
    }
    if (url.pathname === "/webhooks/github") {
      if (!webhookEnabled) return json(404, { error: "not found" });
      // No delivery check here: handleGithubWebhook verifies the HMAC first
      // and owns the replay guard, so unauthenticated probes get 401.
      return meterWebhook(
        request.headers.get("x-github-event"),
        handleGithubWebhook(request, config, {
          review: deps.queue,
          worker: deps.worker,
          getPR: deps.getPR,
          logger,
          ciApi: deps.ciApi,
          ciHome: deps.ciHome ?? config.home,
          deliveryDedupe,
          ...(deps.workerHarnessMode !== undefined ? { workerHarnessMode: deps.workerHarnessMode } : {}),
          ...(deps.resolveWorkerHarness ? { resolveWorkerHarness: deps.resolveWorkerHarness } : {}),
          ...(deps.engineHarnessMode !== undefined ? { engineHarnessMode: deps.engineHarnessMode } : {}),
          ...(deps.resolveEngineHarness ? { resolveEngineHarness: deps.resolveEngineHarness } : {}),
        })
      );
    }
    if (url.pathname !== "/webhooks/gitea") return json(404, { error: "not found" });
    if (!webhookEnabled) return json(404, { error: "not found" });
    const event = request.headers.get("x-gitea-event");
    const eventType = request.headers.get("x-gitea-event-type");
    return meterWebhook(event || eventType || "unknown", handleGiteaWebhook());

    async function handleGiteaWebhook(): Promise<Response> {
      if (request.method !== "POST") return json(405, { error: "method not allowed" });
      if (!request.headers.get("content-type")?.includes("application/json")) {
        return json(415, { error: "expected application/json" });
      }
      if (!authMatches(request.headers.get("authorization"), config.webhookAuthToken)) {
        return json(401, { error: "invalid authorization header" });
      }

      const rawBody = new Uint8Array(await request.arrayBuffer());
      if (rawBody.byteLength > config.maxWebhookBytes) {
        return json(413, { error: "webhook payload too large" });
      }
      const signatureOk = await verifyGiteaSignature(
        rawBody,
        config.webhookSecret,
        request.headers.get("x-gitea-signature")
      );
      if (!signatureOk) return json(401, { error: "invalid signature" });

      if (event === "ping" || eventType === "ping") return json(200, { ok: true });

      const deliveryHeader = request.headers.get("x-gitea-delivery");
      const delivery = deliveryHeader ?? crypto.randomUUID();
      if (deliveryHeader && deliveryDedupe.has(delivery)) {
        logger(`deduped replay delivery=${delivery}`);
        return json(202, { queued: false, deduped: true });
      }
      // Mark only durable outcomes: a 400/503 leaves the delivery unmarked so
      // the forge retry is processed instead of answered as a replay.
      const markDurable = (response: Response): Response => {
        if (deliveryHeader && (response.status === 200 || response.status === 202)) {
          deliveryDedupe.mark(delivery);
        }
        return response;
      };
      {
        const admission = await decideServerPreAdmission(
          rawBody,
          config.deniedRepos ?? [],
          isSameRepoOnlyPolicy(config),
          deps.worker?.api,
          isQueueUnavailable
        );
        const response = mapServerAdmission(admission, { logger, json, markDurable });
        if (response) return response;
      }
      const reviewAction = event === "pull_request" ? peekWebhookAction(rawBody) : undefined;
      if (event === "pull_request" && (!deps.worker || isReviewWebhookAction(reviewAction))) {
        try {
          const payload = parsePullRequestPayload(rawBody);
          {
            const admission = await decideServerPayloadAdmission(
              payload.repository.full_name,
              payload.pull_request.head?.repo?.full_name,
              payload.pull_request.number,
              config.deniedRepos ?? [],
              isSameRepoOnlyPolicy(config),
              deps.worker?.api,
              isQueueUnavailable
            );
            const response = mapServerAdmission(admission, { logger, json, markDurable });
            if (response) return response;
          }
          if (payload.action === "closed" || payload.action === "merged") {
            // Review-only mode has no worker handler to record the close:
            // mark it here so the board hides the requeue row, and settle
            // the pull's review rows (queued -> cancelled, leased ->
            // cancel_requested). Forge-free, best-effort.
            try {
              const [owner, repo] = payload.repository.full_name.split("/");
              const queueStore = deps.queue as unknown as {
                sits?: {
                  markPullClosed?: (o: string, r: string, n: number) => Promise<void>;
                  clearPullClosed?: (o: string, r: string, n: number) => Promise<void>;
                };
                cancelQueuedForPull?: (o: string, r: string, n: number) => Promise<number>;
                cancelWorkerJobsForPull?: (o: string, r: string, n: number) => Promise<number>;
              };
              const sits = queueStore?.sits;
              if (owner && repo) {
                const settled = await settleReviewsForClosedPull(
                  sits,
                  queueStore,
                  owner,
                  repo,
                  payload.pull_request.number,
                  logger,
                  {
                    api: deps.worker?.api,
                  }
                );
                if (settled.deferred) {
                  return json(503, { error: "close deferred: forge unavailable" });
                }
              }
            } catch (err) {
              if (isQueueUnavailable(err)) {
                logger(`queue unavailable: ${errorMessage(err)}`);
                return json(503, { error: "queue unavailable" });
              }
              // Best-effort marker only; the skip below owns the response.
            }
          }
          let reviewDrafts = false;
          try {
            const [draftOwner, draftRepo] = payload.repository.full_name.split("/");
            const defaultBranch =
              typeof payload.repository.default_branch === "string" ? payload.repository.default_branch : "";
            const draftsApi = deps.worker?.api as
              | {
                  getRepoFile?: (
                    o: string,
                    r: string,
                    p: string,
                    ref: string
                  ) => Promise<{ found: boolean; content?: string }>;
                  /**
                   * Owner-file branch lookup: required for `<owner>/.jumi`
                   * inheritance. Without it the read fails closed instead of
                   * silently skipping owner inheritance.
                   */
                  getRepo(o: string, r: string): Promise<{ default_branch?: string }>;
                }
              | undefined;
            if (draftOwner && draftRepo && draftsApi && typeof draftsApi.getRepoFile === "function") {
              reviewDrafts = await loadReviewDraftsEnabled(draftsApi, draftOwner, draftRepo, defaultBranch, logger);
            }
          } catch (err) {
            // An owner-file lookup error fails closed instead of silently
            // treating drafts as skippable with deployment-only values.
            if (isOwnerFileUnreadableError(err)) throw err;
            reviewDrafts = false;
          }
          const validation = validateWebhookPayload(payload, webhookPolicyFor(config), { reviewDrafts });
          if ("skip" in validation) {
            logger(`skipped ${validation.skip}`);
            return markDurable(json(202, { skipped: validation.skip }));
          }

          const job = { ...validation, delivery };
          // A matching payload alone never settles a push-confirmation
          // obligation (#1545): it settles only after a durable review row
          // for this head is admitted below. A gate/enqueue failure before
          // storage leaves the obligation pending for the drain.
          if (deps.getPR) {
            try {
              const pr = await deps.getPR(job.owner, job.repo, job.prNumber);
              if (job.headSha !== pr.head.sha) {
                const key = reviewJobKey(job);
                logger(`stale head ${key} current=${pr.head.sha}`);
                return markDurable(json(202, { key, queued: false }));
              }
            } catch (err) {
              logger(`pr head lookup failed: ${errorMessage(err)}`);
            }
          }
          // Strict refresh reconcile on Gitea PR activity: a PR already behind
          // when the rule or the schedule appears needs no further base push.
          // When the effective rule (admin) or the `.jumi.yml` opt-in says
          // strict, the timeline shows a schedule, and the compare shows the
          // head behind, enqueue the merge-only refresh and park this
          // stale-head review without taking a reviewer slot; the new head
          // re-enters through the normal CI and review flow. Otherwise fall
          // through to the normal CI-gated review.
          if (deps.worker?.api && deps.worker?.queue) {
            try {
              const {
                shouldEnqueueStrictRefreshForPR,
                strictPendingFollowUpChecker,
                encodeStrictRefreshWait,
                STRICT_REFRESH_WAIT_FALLBACK_MS,
              } = await import("./strict_refresh.ts");
              const [strictOwner, strictRepo] = payload.repository.full_name.split("/");
              if (strictOwner && strictRepo) {
                let fullPr: import("./ports.ts").Pull | undefined;
                try {
                  const getPR = deps.worker.api.getPR;
                  if (typeof getPR === "function") {
                    fullPr = await getPR.call(deps.worker.api, strictOwner, strictRepo, payload.pull_request.number);
                  }
                } catch (err) {
                  logger(`strict refresh pr lookup failed: ${errorMessage(err)}`);
                }
                if (fullPr) {
                  const { strictSlotsFor } = await import("./strict_refresh_queue.ts");
                  const strictSlots = strictSlotsFor({ worker: deps.worker, queue: deps.queue });
                  const strictPending = strictPendingFollowUpChecker(
                    strictOwner,
                    strictRepo,
                    deps.queue,
                    deps.worker?.review
                  );
                  const strictJob = await shouldEnqueueStrictRefreshForPR({
                    pr: fullPr,
                    owner: strictOwner,
                    repo: strictRepo,
                    defaultBranch: payload.repository.default_branch,
                    cloneUrl: payload.repository.clone_url,
                    policy: {
                      giteaUrl: config.giteaUrl,
                      allowedOrgs: config.allowedOrgs,
                      allowedRepos: config.allowedRepos,
                      deniedRepos: config.deniedRepos ?? [],
                      sameRepoOnly: (config as unknown as { sameRepoOnly?: boolean }).sameRepoOnly ?? false,
                      botUsername: config.botUsername,
                      ignoreConflictsLabel: config.ignoreConflictsLabel,
                      forgeKind: config.forge,
                    } as never,
                    api: deps.worker.api as never,
                    sender: payload.sender?.login ?? "pull_request",
                    log: logger,
                    ...(strictSlots ? { slots: strictSlots } : {}),
                    ...(strictPending ? { hasPendingFollowUp: strictPending } : {}),
                    // Review-last opt-in (issue #1100): legacy omission
                    // resolves inside `shouldEnqueueStrictRefreshForPR`
                    // from the default-branch `.jumi.yml`; see
                    // `resolveReviewLastEnabled`.
                    reviewLast: await (async () => {
                      try {
                        const { resolveReviewLastEnabled } = await import("./strict_refresh_review_last.ts");
                        return await resolveReviewLastEnabled({
                          api: deps.worker?.api as never,
                          owner: strictOwner,
                          repo: strictRepo,
                          defaultBranch: payload.repository.default_branch,
                          log: logger,
                        });
                      } catch {
                        return false;
                      }
                    })(),
                  });
                  if (strictJob) {
                    const receivedAt = new Date().toISOString();
                    const followupDelivery = deliveryHeader ?? webhookWakeDeliveryFallback("pull_request", rawBody);
                    const workerJob = { ...strictJob, delivery: followupDelivery, receivedAt };
                    const workerResult = await deps.worker.queue.enqueue(workerJob);
                    if (strictSlots && strictJob.prNumber && strictJob.headSha) {
                      const baseBranch = fullPr.base?.ref?.trim() ? fullPr.base.ref.trim() : "";
                      if (baseBranch)
                        await strictSlots
                          .clearPending(strictOwner, strictRepo, baseBranch, strictJob.prNumber, strictJob.headSha)
                          .catch(() => undefined);
                    }
                    logger(
                      `${workerResult.queued ? "queued" : "deduped"} ${workerResult.key} delivery=${delivery} strict-refresh`
                    );
                    const nowMs = Date.now();
                    const parked = await deps.queue.enqueue(job, {
                      waitUntilMs: nowMs + STRICT_REFRESH_WAIT_FALLBACK_MS,
                      waitMarker: encodeStrictRefreshWait(nowMs),
                      nowMs,
                    });
                    logger(
                      `${parked.queued ? "queued" : "deduped"} ${parked.key} delivery=${delivery} strict-refresh-wait`
                    );
                    await settlePushObligationForAdmittedJob(deps.queue as never, job, logger, parked.queued);
                    if (payload.action === "opened" && deps.worker) {
                      try {
                        const { enqueueTakeoverForOpenedPull } = await import("./takeover.ts");
                        const [o, r] = payload.repository.full_name.split("/");
                        if (o && r) {
                          await enqueueTakeoverForOpenedPull({
                            api: deps.worker.api,
                            forgeKind: config.forge,
                            owner: o,
                            repo: r,
                            prNumber: payload.pull_request.number,
                            prTitle: payload.pull_request.title,
                            prDraft: payload.pull_request.draft,
                            prState: payload.pull_request.state,
                            prMerged: payload.pull_request.merged,
                            prAuthorLogin: payload.pull_request.user?.login,
                            prHeadRef: payload.pull_request.head?.ref ?? "",
                            prHeadSha: payload.pull_request.head?.sha ?? job.headSha,
                            prHeadRepoFullName: payload.pull_request.head?.repo?.full_name,
                            defaultBranch: payload.repository.default_branch,
                            cloneUrl: payload.repository.clone_url,
                            htmlUrl: payload.pull_request.html_url,
                            updatedAt: payload.pull_request.updated_at,
                            prBody: payload.pull_request.body,
                            botUsername: config.botUsername,
                            trustedSenderLogins: config.trustedSenderLogins,
                            action: payload.action,
                            delivery: `takeover-${deliveryHeader ?? webhookWakeDeliveryFallback("pull_request", rawBody)}`,
                            queue: deps.worker.queue,
                            log: (message) => logger(message),
                          });
                        }
                      } catch (err) {
                        logger(`takeover failed: ${errorMessage(err)}`);
                      }
                    }
                    return markDurable(json(202, parked));
                  }
                }
              }
            } catch (err) {
              logger(`strict refresh reconcile failed: ${errorMessage(err)}`);
            }
          }
          const result = await enqueueReviewWithCiGate(deps.queue, job, {
            ciApi: deps.ciApi as never,
            conflictApi: deps.worker?.api as never,
            home: deps.ciHome ?? config.home,
            logger,
            ...(typeof payload.pull_request.base?.ref === "string" && payload.pull_request.base.ref
              ? { baseBranch: payload.pull_request.base.ref }
              : {}),
            ...(typeof payload.repository?.default_branch === "string" && payload.repository.default_branch
              ? { defaultBranch: payload.repository.default_branch }
              : {}),
          });
          logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${delivery}`);
          await settlePushObligationForAdmittedJob(deps.queue as never, job, logger, result.queued);
          if (payload.action === "opened" && deps.worker?.api) {
            // The review above already enqueued (or deduped on retry). A
            // transient takeover failure stays retryable without marking the
            // delivery; skips stay 202. Shared with the GitHub path.
            try {
              const { enqueueTakeoverForOpenedPull } = await import("./takeover.ts");
              const [o, r] = payload.repository.full_name.split("/");
              if (o && r) {
                const outcome = await enqueueTakeoverForOpenedPull({
                  api: deps.worker.api,
                  forgeKind: config.forge,
                  owner: o,
                  repo: r,
                  prNumber: payload.pull_request.number,
                  prTitle: payload.pull_request.title,
                  prDraft: payload.pull_request.draft,
                  prState: payload.pull_request.state,
                  prMerged: payload.pull_request.merged,
                  prAuthorLogin: payload.pull_request.user?.login,
                  prHeadRef: payload.pull_request.head?.ref ?? "",
                  prHeadSha: payload.pull_request.head?.sha ?? job.headSha,
                  prHeadRepoFullName: payload.pull_request.head?.repo?.full_name,
                  defaultBranch: payload.repository.default_branch,
                  cloneUrl: payload.repository.clone_url,
                  htmlUrl: payload.pull_request.html_url,
                  updatedAt: payload.pull_request.updated_at,
                  prBody: payload.pull_request.body,
                  botUsername: config.botUsername,
                  trustedSenderLogins: config.trustedSenderLogins,
                  action: payload.action,
                  delivery: `takeover-${deliveryHeader ?? webhookWakeDeliveryFallback("pull_request", rawBody)}`,
                  queue: deps.worker.queue,
                  log: (message) => logger(message),
                });
                if (outcome.type === "skipped")
                  logger(`takeover skipped ${o}/${r}#${payload.pull_request.number}: ${outcome.reason}`);
              }
            } catch (err) {
              if (isQueueUnavailable(err)) {
                logger(`takeover queue unavailable: ${errorMessage(err)}`);
                return json(503, { error: "queue unavailable" });
              }
              logger(`takeover failed: ${errorMessage(err)}`);
              return json(500, { error: "takeover failed" });
            }
          }
          return markDurable(json(202, result));
        } catch (err) {
          if (isQueueUnavailable(err)) {
            logger(`queue unavailable: ${err.message}`);
            return json(503, { error: "queue unavailable" });
          }
          if (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err)) {
            // The gate failed before durable admission: 503 invites a forge
            // redelivery, and the push obligation stays pending for the drain.
            logger(`forge rate limited: ${errorMessage(err)}`);
            return json(503, { error: "queue unavailable" });
          }
          if (isOwnerFileUnreadableError(err)) {
            logger(`owner settings unreadable: ${errorMessage(err)}`);
            return json(500, { error: "owner settings unreadable" });
          }
          logger(`invalid webhook payload: ${errorMessage(err)}`);
          return json(400, { error: "invalid webhook payload" });
        }
      }

      if (event === "pull_request" && reviewAction === "edited" && deps.worker?.api) {
        const { editedWakeFromBody } = await import("./review_conflict.ts");
        const w = await editedWakeFromBody({
          api: deps.worker.api as never,
          review: deps.queue as never,
          ciHome: deps.ciHome ?? config.home,
          logger,
          rawBody,
          delivery: `conflict-edited-${delivery}`,
        });
        if (w) return markDurable(json(202, w));
      }
      if (deps.worker && (reviewAction === "closed" || reviewAction === "merged")) {
        const { settleClosedFromBody } = await import("./review_conflict.ts");
        // Thread the same forge api the authoritative worker-router settle
        // uses below, so the live-PR probe (defer on unreadable, skip on
        // open-again) guards this pre-settle too.
        await settleClosedFromBody((deps.queue as { sits?: unknown })?.sits, deps.queue, rawBody, logger, {
          api: (deps.worker as { api?: unknown })?.api,
        });
      }
      if (deps.worker) {
        return markDurable(
          await handleWorkerWebhookEvent(
            rawBody,
            event,
            eventType,
            delivery,
            {
              giteaUrl: config.giteaUrl,
              allowedOrgs: config.allowedOrgs,
              allowedRepos: config.allowedRepos,
              deniedRepos: config.deniedRepos ?? [],
              sameRepoOnly: (config as unknown as { sameRepoOnly?: boolean }).sameRepoOnly ?? false,
              botUsername: config.botUsername,
              followupIgnoreLogins: config.followupIgnoreLogins,
              trustedSenderLogins: config.trustedSenderLogins,
              ignoreConflictsLabel: config.ignoreConflictsLabel,
              automergeRepos: config.automergeRepos,
              automergeEnabled: config.automergeEnabled,
              forgeKind: config.forge,
            },
            { ...deps.worker, logger: deps.worker.logger ?? logger },
            { forgeDeliveryId: deliveryHeader }
          )
        );
      }

      const skipReason = `unsupported event ${event ?? "unknown"}`;
      logger(`skipped ${skipReason}`);
      return markDurable(json(202, { skipped: skipReason }));
    }
  };
}

function failedRunnerNameForRetry(config: ServiceConfig, err: unknown): string | null {
  try {
    const stamp = thrownRunner(err);
    if (!stamp) return null;
    return runnerNameForStamp(orderedRunners(config), stamp) ?? null;
  } catch {
    return null;
  }
}

export async function publishPersistedJob(
  api: ReviewApi,
  config: ServiceConfig,
  row: ReviewJobRecord,
  logger: (message: string) => void = log,
  store?: ReviewJobStore
): Promise<ReviewResult> {
  // Pi idempotent recovery on both forges (jumi#1218, jumi#1384): reuse
  // the durable outcome and publish only the effects still missing, so a
  // consumed suggestion hold or a maintainer hold survives a lost
  // response, restart or reclaim. Legacy rows keep the existing
  // blind-republish path untouched.
  try {
    const { isPiRecoveryRow } = await import("./pi_review_recovery.ts");
    if (isPiRecoveryRow(row)) {
      const { publishPiPersistedReview } = await import("./pi_recovery_publish.ts");
      return await publishPiPersistedReview(api, config, row, logger, store);
    }
  } catch (err) {
    // The recovery gate itself must never bypass the durable path: when the
    // Pi recovery module cannot even load, fall through to the existing
    // blind path only for non-Pi rows. Pi rows withhold writes instead.
    const isPiRow = (row as { harnessMode?: unknown }).harnessMode === "pi";
    if (isPiRow && row.resultMarkdown) throw err;
  }
  // Saved-outcome recovery lives in `server_recovery.ts` (ratchet).
  const { resolveSavedOutcomeAdvisoryInputs } = await import("./server_recovery.ts");
  const advisory = await resolveSavedOutcomeAdvisoryInputs(api, row, config.botUsername);
  const previousFindings = advisory.previousFindings;
  const reviewRound = advisory.reviewRound;
  const result = await publishReviewResult({
    api,
    owner: row.owner,
    repo: row.repo,
    prNumber: row.prNumber,
    expectedHeadSha: row.headSha,
    botUsername: config.botUsername,
    blockingQuestionAuthors: config.blockingQuestionAuthors,
    automergeRepos: config.automergeRepos,
    ...(store ? { skipLatches: store.skipLatches } : {}),
    ...(store ? { escalationClaims: store.escalations } : {}),
    reviewJobId: row.id,
    home: config.home,
    automergeEnabled: config.automergeEnabled,
    trustedSenderLogins: config.trustedSenderLogins,
    resultMarkdown: row.resultMarkdown,
    resultRunner: row.resultRunner,
    resultReason: row.resultReason,
    error: row.error,
    logger,
    ...(previousFindings ? { previousFindings } : {}),
    ...(reviewRound !== undefined ? { reviewRound } : {}),
    meta: {
      webhookSecret: config.webhookSecret,
      giteaUrl: config.giteaUrl,
      ...(config.forgeIdentity ? { forgeIdentity: config.forgeIdentity } : {}),
      jobId: `row-${row.id}`,
      ...((row as { resultJson?: unknown }).resultJson
        ? {
            record: (row as { resultJson?: import("./review_verdict_store.ts").ReviewRecord })
              .resultJson as import("./review_verdict_store.ts").ReviewRecord,
            exactText: true as const,
          }
        : { exactText: false as const }),
    },
  });
  return result;
}

export async function reclaimExpiredJobs(
  store: ReviewJobStore,
  api: ReviewApi,
  config: ServiceConfig,
  logger: (message: string) => void = log,
  opts?: { nowMs?: number; now?: () => number; routerKey?: object } | number
): Promise<ReclaimResultSummary> {
  await resumePendingHandoffs(store, api, config, logger).catch(() => undefined);
  await drainAutomergeReconcile(store, api, config, logger).catch(() => undefined);
  const { drainPushConfirm } = await import("./push_confirm_drain.ts");
  await drainPushConfirm(store, api, config, logger).catch(() => undefined);
  const { requeued, publish } = await store.reclaimExpired(config.maxJobAttempts, undefined, HEARTBEAT_MS, [
    REVIEW_KIND,
  ]);
  for (const row of requeued) {
    logger(`requeued ${row.jobKey} attempt=${row.attempt}`);
  }
  for (const row of publish) {
    try {
      const result = await publishAndCompleteJob(store, api, config, row, logger);
      logger(`reclaim-published ${row.jobKey} ${result.status}${result.reason ? `: ${result.reason}` : ""}`);
    } catch (err) {
      await handleReclaimPublishFailure(store, api, row, err, logger, "review");
    }
  }
  // With no worker running, an expired worker lease blocks every job for the
  // issue, dedupes new enqueues as `repo-mutex`, and is not counted as queued.
  // The router reclaims worker rows too so nothing needs a worker pod to move
  // on. `SKIP LOCKED` in `reclaimExpired` keeps this safe alongside the
  // long-running worker's own reclaim call.
  const worker = await store.reclaimExpired(config.maxJobAttempts, undefined, HEARTBEAT_MS, WORKER_JOB_KINDS);
  for (const row of worker.requeued) {
    logger(`requeued ${row.jobKey} attempt=${row.attempt}`);
  }
  for (const row of worker.publish) {
    try {
      await publishWorkerFailureRow(store, api, config, row, logger);
      logger(`reclaim-published ${row.jobKey} failed${row.error ? `: ${row.error}` : ""}`);
    } catch (err) {
      await handleReclaimPublishFailure(store, api, row, err, logger, "worker");
    }
  }
  // Engine-tick expiry for strict-refresh slots (#875): with no webhook
  // traffic nothing else releases a timed-out slot, so the tick reaps it and
  // admits the next ready PR. No expired slot means no forge calls.
  try {
    const { expireStrictRefreshSlotsOnTick } = await import("./strict_refresh_terminal.ts");
    await expireStrictRefreshSlotsOnTick({
      slots: store.strictSlots,
      api: api as never,
      policy: {
        giteaUrl: config.giteaUrl,
        allowedOrgs: config.allowedOrgs,
        allowedRepos: config.allowedRepos,
        deniedRepos: config.deniedRepos ?? [],
        sameRepoOnly: (config as unknown as { sameRepoOnly?: boolean }).sameRepoOnly ?? false,
        botUsername: config.botUsername,
        ignoreConflictsLabel: config.ignoreConflictsLabel,
        forgeKind: config.forge,
      } as never,
      enqueueIssue: (job) => store.enqueueIssue(job),
      log: logger,
      hasPendingFollowUp: async (owner, repo, prNumber, headSha) => {
        // The tick drains obligations for any branch: match the full
        // coordinates so another repo's same-numbered PR never blocks.
        const rows = await store.listInflight(500);
        const want = (headSha ?? "").toLowerCase();
        return rows.some(
          (row) =>
            row?.kind === "follow-up" &&
            row?.owner === owner &&
            row?.repo === repo &&
            row?.prNumber === prNumber &&
            (row?.headSha ?? "").toLowerCase() === want &&
            (row?.state === "queued" || row?.state === "leased")
        );
      },
    });
  } catch (err) {
    logger(`strict refresh tick expire failed: ${errorMessage(err)}`);
  }
  // Pending-CI review probe (jumi#1355, jumi#1429): recover GitHub and Gitea
  // rows parked on a missed CI completion before any harness selection.
  // Ledger-only scan; at most one due probe per minute per router, oldest first.
  try {
    const { recoverCiWaitPendingReviewsOnTick } = await import("./ci_wait_recovery.ts");
    const nowMs = typeof opts === "number" ? opts : typeof opts?.now === "function" ? opts.now() : opts?.nowMs;
    await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: config.home,
      logger,
      probeKey: config,
      forgeKind: config.forge,
      ...(nowMs !== undefined ? { nowMs } : {}),
      repositoryPolicy: {
        allowedOrgs: config.allowedOrgs,
        allowedRepos: config.allowedRepos,
        deniedRepos: config.deniedRepos ?? [],
      },
    });
  } catch (err) {
    logger(`ci-wait review recovery failed: ${errorMessage(err)}`);
  }
  try {
    const { recoverFollowUpCiHolds } = await import("./followup_ci_hold_router.ts");
    const { resolveHoldWorkerHarness } = await import("./worker_harness.ts");
    const workerHarness = await resolveHoldWorkerHarness((config as { harnessMode?: string }).harnessMode);
    await recoverFollowUpCiHolds({
      holdStore: store as never,
      workerQueue: { enqueue: (job) => store.enqueueIssue(job) },
      sits: store.sits,
      api: api as never,
      logger,
      home: config.home,
      botUsername: config.botUsername,
      forgeKind: config.forge,
      harnessMode: workerHarness,
    });
  } catch (err) {
    logger(`followup-ci-hold recovery failed: ${errorMessage(err)}`);
  }
  // Aborted Pi follow-up retry (jumi#1313): the router tick replays an
  // already-failed abort row without a webhook, push, CI rerun or click.
  try {
    if ((config.forge ?? "gitea").toLowerCase() === "github") {
      const { recoverPiFollowupAbortsOnTick } = await import("./pi_followup_abort_retry.ts");
      const tickOpts = typeof opts === "number" ? { nowMs: opts } : opts;
      const nowMs =
        typeof tickOpts?.now === "function"
          ? tickOpts.now()
          : typeof tickOpts?.nowMs === "number"
            ? tickOpts.nowMs
            : undefined;
      await recoverPiFollowupAbortsOnTick({
        store: store as never,
        api: api as never,
        policy: {
          botUsername: config.botUsername,
          home: config.home,
          forgeKind: config.forge,
          harnessMode: (config as { harnessMode?: string }).harnessMode,
          ...(typeof (config as { pickupLabel?: unknown }).pickupLabel === "string"
            ? { pickupLabel: (config as { pickupLabel?: string }).pickupLabel }
            : {}),
        },
        ...(nowMs !== undefined ? { nowMs } : {}),
        ...(tickOpts?.routerKey ? { routerKey: tickOpts.routerKey } : {}),
        logger,
      });
    }
  } catch (err) {
    logger(`pi-abort-retry recovery failed: ${errorMessage(err)}`);
  }
  const tickOpts = opts && typeof opts === "object" ? opts : undefined;
  const tickNow =
    typeof opts === "number"
      ? opts
      : tickOpts && typeof tickOpts.now === "function"
        ? () => tickOpts.now!()
        : tickOpts?.nowMs;
  try {
    const { reconcileLimitWaitCommentsOnTick } = await import("./limit_wait_comment.ts");
    await reconcileLimitWaitCommentsOnTick({
      store,
      api,
      botUsername: config.botUsername,
      logger,
      ...(tickNow !== undefined ? { nowMs: tickNow } : {}),
    });
  } catch (err) {
    logger(`limit wait comment tick failed: ${errorMessage(err)}`);
  }
  await reconcileReviewLimitWaitOnTick({
    store,
    api,
    logger,
    resolveRepoMode: (owner, repo) => resolveRepoModeStrict(api, owner, repo, logger),
    ...(tickNow !== undefined ? { nowMs: tickNow } : {}),
  }).catch((err) => logger(`review limit wait tick failed: ${errorMessage(err)}`));
  return {
    requeued: requeued.length + worker.requeued.length,
    published: publish.length + worker.publish.length,
  };
}

export interface ReclaimResultSummary {
  requeued: number;
  published: number;
}

async function handoverFollowUp(
  store: ReviewJobStore,
  api: ReviewApi,
  config: ServiceConfig,
  row: ReviewJobRecord,
  published: ReviewResult,
  logger: (message: string) => void,
  handoverPath: HandoverPath
): Promise<void> {
  try {
    const current = await store.get(row.id);
    const savedAuthors = savedEffectiveBlockingQuestionAuthors(current ?? row, config.blockingQuestionAuthors);
    const result = await enqueueFollowUpFromReview({
      store,
      api,
      row: current ?? row,
      ...pickupPolicyForForge(config.forge, config.botUsername),
      published,
      markdown: current?.resultMarkdown ?? row.resultMarkdown,
      maxFollowupRounds: config.maxFollowupRounds,
      blockingQuestionAuthors: savedAuthors.blockingQuestionAuthors,
      blockingQuestionAuthorsEffective: savedAuthors.authoritative,
      handoverPath,
      forgeKind: config.forge,
      logger,
      trust: {
        ...(config.webhookSecret ? { webhookSecret: config.webhookSecret } : {}),
        forgeIdentity: config.forgeIdentity ?? defaultForgeIdentity(config.giteaUrl, config.botUsername),
      },
    });
    if (result?.queued) logger(`handover follow-up ${result.key}`);
    await clearPendingHandover(store, row.id);
  } catch (err) {
    logger(`handover failed ${row.jobKey}: ${errorMessage(err)}`);
  }
}

export async function publishAndCompleteJob(
  store: ReviewJobStore,
  api: ReviewApi,
  config: ServiceConfig,
  row: ReviewJobRecord,
  logger: (message: string) => void
): Promise<ReviewResult & { cancelled?: boolean }> {
  const result = await publishPersistedJob(api, config, row, logger, store);
  if (row.leasedBy == null) throw new Error(`cannot mark published for job ${row.id}`);
  const failed = Boolean(row.error) && !row.resultMarkdown;
  const outcome = await store.markPublishedWithHandover(
    row.id,
    row.leasedBy,
    {
      state: failed ? "failed" : publishedState(result),
      reason: result.reason,
    },
    result.status
  );
  if (outcome.cancelled) {
    await clearPendingHandover(store, row.id).catch(() => undefined);
    return { ...result, cancelled: true };
  }
  await handoverFollowUp(store, api, config, row, result, logger, "saved-result");
  return result;
}

async function settleEngineRateLimitCancel(
  store: ReviewJobStore,
  row: ReviewJobRecord,
  leasedBy: string,
  logger: (message: string) => void,
  nowMs: number
): Promise<boolean> {
  let cancelled: boolean;
  try {
    cancelled = await store.isCancelRequested(row.id);
  } catch {
    return false;
  }
  if (!cancelled) return false;
  try {
    await store.markCancelled(row.id, leasedBy);
    logger(`engine job ${row.jobKey} cancelled`);
  } catch (err) {
    logger(`engine rate-limit cancel failed ${row.jobKey}: ${errorMessage(err)}`);
    try {
      await store.expireLease(row.id, leasedBy, new Date(nowMs));
    } catch (expireErr) {
      logger(`engine expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
    }
  }
  return true;
}

async function settleCiLookupFailure(
  store: ReviewJobStore,
  api: ReviewApi,
  config: ServiceConfig,
  row: ReviewJobRecord,
  leasedBy: string,
  nowMs: number,
  logger: (message: string) => void
): Promise<void> {
  if (row.rewakeRequested) {
    await store.markPublished(row.id, leasedBy, { state: "skipped", reason: CI_LOOKUP_FAILED_REASON });
    logger(`ci-lookup-rewake ${row.jobKey}`);
    return;
  }
  const decision = decideCiLookupRetry(effectivePiRetryError(row.error), nowMs);
  if (decision.action === "requeue") {
    const ok = await store.requeueInfra(row.id, leasedBy, decision.backoffMs, decision.marker, new Date(nowMs), null);
    if (!ok) {
      logger(`ci-lookup requeue failed ${row.jobKey}`);
      return;
    }
    logger(`ci-lookup-retry ${row.jobKey} backoff=${decision.backoffMs} n=${decision.count}`);
    return;
  }
  await store.saveResult(row.id, leasedBy, {
    kind: "error",
    error: decision.reason,
    harnessMode: config.harnessMode ?? "legacy",
  });
  const saved = await store.get(row.id);
  if (!saved || saved.leasedBy !== leasedBy) {
    logger(`ci-lookup exhaust lost lease ${row.jobKey}`);
    return;
  }
  const published = await publishAndCompleteJob(store, api, config, saved, logger);
  recordJobCompleted(row.kind, publishedJobResult(saved, published));
  logger(`ci-lookup-exhausted ${row.jobKey}: ${decision.reason}`);
}

async function settleCiAbsent(
  store: ReviewJobStore,
  config: ServiceConfig,
  api: ReviewApi,
  row: ReviewJobRecord,
  job: ReviewJob,
  leasedBy: string,
  nowMs: number,
  extras: RunReviewJobExtras,
  logger: (message: string) => void
): Promise<ReviewResult | undefined> {
  if (row.rewakeRequested) {
    await store.markPublished(row.id, leasedBy, { state: "skipped", reason: CI_ABSENT_REASON });
    logger(`ci-absent-rewake ${row.jobKey}`);
    return undefined;
  }
  const decision = decideCiLookupRetry(effectivePiRetryError(row.error), nowMs);
  if (decision.action === "requeue") {
    const ok = await store.requeueInfra(row.id, leasedBy, decision.backoffMs, decision.marker, new Date(nowMs), null);
    if (!ok) {
      logger(`ci-absent requeue failed ${row.jobKey}`);
      return undefined;
    }
    logger(`ci-absent-retry ${row.jobKey} backoff=${decision.backoffMs} n=${decision.count}`);
    return undefined;
  }
  logger(`ci-absent-exhausted ${row.jobKey}: reviewing with no CI`);
  if ((config.harnessMode ?? "legacy") === "pi") {
    // Same no-CI review through the Pi session; never a legacy runner.
    const pi = await import("./pi_jobs.ts");
    return pi.runPiReviewJob({
      owner: row.owner,
      repo: row.repo,
      prNumber: row.prNumber,
      headSha: row.headSha,
      config: {
        workdir: config.workdir,
        home: config.home,
        giteaUrl: config.giteaUrl,
        giteaToken: config.giteaToken,
        botUsername: config.botUsername,
        blockingQuestionAuthors: config.blockingQuestionAuthors,
        automergeRepos: config.automergeRepos,
        trustedSenderLogins: config.trustedSenderLogins,
        opencodeTimeoutMs: config.opencodeTimeoutMs,
        configRequiredOwners: (config as { configRequiredOwners?: readonly string[] }).configRequiredOwners,
        ...ownerPolicyField(config),
      },
      api,
      logger,
      deployment: extras.piDeployment ?? pi.loadPiDeployment(),
      prevError: row.error ?? extras.previousError ?? null,
      isCancelRequested: () => store.isCancelRequested(row.id),
      isDueLeaseCurrent: () => dueLeaseCurrent(store, row.id, leasedBy, row.payload),
      provenance: extras.provenance ?? store.provenance,
      forgeKind: config.forge,
      recordFindings:
        extras.recordFindings ??
        (async (rows) => {
          try {
            await store.recordReviewFindings(rows);
          } catch {
            /* fail-open */
          }
        }),
      findingLedger: store,
      webhookSecret: (config as { webhookSecret?: string }).webhookSecret,
      ...((config as { forgeIdentity?: string }).forgeIdentity
        ? { forgeIdentity: (config as { forgeIdentity?: string }).forgeIdentity as string }
        : {}),
      jobId: String(row.id),
      ...(extras.skipLatches ? { skipLatches: extras.skipLatches } : {}),
      ...(typeof config.automergeEnabled === "boolean" ? { automergeEnabled: config.automergeEnabled } : {}),
      credit: {
        poolHolds: store.piPoolHolds,
        ledger: store,
        fence: { jobId: row.id, leasedBy, generation: payloadGenerationOf(row.payload) },
        leaseMs: config.leaseMs,
      },
      ...(extras.persistResult ? { persist: extras.persistResult } : {}),
      ...(extras.abortSignal ? { abortSignal: extras.abortSignal } : {}),
      ...(extras.processShutdownSignal ? { processShutdownSignal: extras.processShutdownSignal } : {}),
      ...(extras.ciRelistDelayMs !== undefined ? { ciRelistDelayMs: extras.ciRelistDelayMs } : {}),
      ...(extras.piSeams ? { seams: piSeamsWithClock(extras.piSeams, extras.now) } : {}),
      assumeNoCi: true,
    });
  }
  return runReviewJob(config, job, api, logger, { ...extras, assumeNoCi: true });
}

export function processEngineTick(
  store: ReviewJobStore,
  config: ServiceConfig,
  api: ReviewApi,
  leasedBy: string,
  extras: RunReviewJobExtras = {},
  logger: (message: string) => void = log
): Promise<"idle" | "processed"> {
  return runWithModelRunRecorder(
    {
      limit: resolveModelRunLimit(config),
      usdCap: resolveApiKeyUsdCap(config),
      now: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
      log: logger,
    },
    async () => {
      await syncIssueWorkDeploymentForTick(
        store,
        config,
        () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
        logger
      );
      const quotaRuntime = await prepareQuotaRuntime({
        store,
        config,
        ...(extras.quotaRuntime ? { prior: extras.quotaRuntime } : {}),
        now: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
        log: logger,
      });
      return runWithQuotaRuntime(quotaRuntime, () =>
        processEngineTickLeased(store, config, api, leasedBy, { ...extras, quotaRuntime }, logger)
      );
    }
  );
}

async function processEngineTickLeased(
  store: ReviewJobStore,
  config: ServiceConfig,
  api: ReviewApi,
  leasedBy: string,
  extras: RunReviewJobExtras = {},
  logger: (message: string) => void = log
): Promise<"idle" | "processed"> {
  if (extras.abortSignal?.aborted) return "idle";
  // Pi mode dispatches to the Pi executors below; legacy follows the existing
  // dispatch. `runReviewJob` itself stays legacy-only (it throws on pi).
  const isPi = (config.harnessMode ?? "legacy") === "pi";
  const nowMs = extras.now?.() ?? Date.now();
  // Hydrate process-local runner cooldowns from the persisted copy so a
  // restart does not resurrect a dead runner. Expired entries are pruned
  // best-effort; failures never block the queue. Keep the max: a longer
  // process-local entry is never shortened by an older persisted row, and a
  // longer persisted row restores verbatim (reason, source, fingerprint).
  if (extras.runnerCooldowns && typeof store.listRunnerCooldowns === "function") {
    try {
      const persisted = await store.listRunnerCooldowns("engine");
      for (const entry of persisted) {
        if (entry.untilMs <= nowMs) {
          await store.clearRunnerCooldown?.("engine", entry.runner).catch(() => undefined);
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
      // Fail-open: process-local cooldowns still skip the dead runner.
    }
  }
  // Current credential fingerprints for auth cooldowns: a rotated credential
  // (published Codex file, API-key env, Claude OAuth token) clears the auth
  // cooldown on next check. Best-effort; unreadable files yield undefined and
  // those runners stay time-only.
  const authFingerprints =
    extras.authFingerprints ?? runnerAuthFingerprints(orderedRunners(config), { home: config.home });
  // Injected gates are test seams: when present they own the check, otherwise
  // the ledger gate owns it so fresh processes share the same breaker/cooldown.
  const needsLedger = !extras.breaker || !extras.quotaCooldown;
  const gate = needsLedger ? await store.checkRoleGate("engine", new Date(nowMs)) : undefined;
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
  await resumePendingHandoffs(store, api, config, logger).catch(() => undefined);
  const row = await store.lease(leasedBy, config.leaseMs, new Date(nowMs), [REVIEW_KIND]);
  if (!row) return "idle";
  bindActiveModelRunLease({ jobId: row.id, jobKey: row.jobKey, kind: row.kind, store });
  const resumedLimitWait = await armReviewLimitWaitResume({
    store,
    api,
    row,
    logger,
    nowMs: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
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
  // Forge-free closed-pull backstop for a missed close webhook: a leased
  // row whose pull is in `closed_pulls` settles as skipped without any
  // runner, CI look, or status call, rather than dispatching a review.
  // The forge check in `runReviewJob` below stays as the authoritative
  // close/merge gate when the marker is absent.
  try {
    if (typeof store.sits?.isPullClosed === "function" && row.prNumber > 0) {
      const closed = await store.sits.isPullClosed(row.owner, row.repo, row.prNumber);
      if (closed) {
        await store.markPublished(row.id, leasedBy, { state: "skipped", reason: "PR is closed" });
        recordJobCompleted(row.kind, "skipped");
        logger(`${row.jobKey} skipped: PR is closed`);
        // Finish only this row's own pending limit-wait status, if one is
        // recorded; an untouched review gets no status here.
        await reconcileReviewLimitWaitForRow({ store, api, row, logger, reason: "PR closed" }).catch(() => undefined);
        if (extras.breaker) extras.breaker.recordModelReached();
        else await store.recordRoleSuccess("engine");
        return "processed";
      }
    }
  } catch {
    // Fail-open to the forge-authoritative check below.
  }
  if (
    await (await import("./review_conflict.ts")).requeueIfConflicted(
      store as never,
      api as never,
      row as never,
      leasedBy,
      extras.now?.() ?? Date.now(),
      logger
    )
  )
    return "processed";
  // Repository mode is read when the job starts so a change on the default
  // branch applies to the next job without a restart; a running job finishes.
  // Off mode starts no job of any kind and posts no new status: settle the row as
  // skipped before any runner, CI look, or status call. The lookup fails open
  // to review, except an owner-file lookup error which denies (`off`); settle
  // failures below propagate to the tick error handling instead of silently
  // running the gated job.
  let mode: string = "full";
  try {
    mode = await resolveRepoMode(api, row.owner, row.repo, logger);
  } catch (modeErr) {
    // Fail-open: an unexpected mode-gate failure still reviews — except an
    // owner-file lookup error, which denies (`off`) so a 500/429 on
    // `<owner>/jumi-config` never widens access by dropping owner narrowing.
    const { isOwnerFileUnreadableError } = await import("./repo_settings.ts");
    if (isOwnerFileUnreadableError(modeErr)) mode = "off";
    else mode = "full";
  }
  if (mode === "off") {
    await store.markPublished(row.id, leasedBy, { state: "skipped", reason: REPO_MODE_OFF_REASON });
    recordJobCompleted(row.kind, "skipped");
    logger(`${row.jobKey} skipped: ${REPO_MODE_OFF_REASON}`);
    // Off mode starts no status of its own; it only finishes existing
    // pending limit-wait statuses in this repository as skipped (parked
    // rows cannot lease until their reset; untouched rows stay untouched).
    await finishReviewLimitWaitsForRepo({
      store,
      api,
      owner: row.owner,
      repo: row.repo,
      row,
      logger,
      reason: REPO_MODE_OFF_REASON,
      nowMs: () => extras.now?.() ?? nowMs,
    }).catch(() => undefined);
    await clearSitBestEffort(store.sits, row.owner, row.repo, row.prNumber, logger);
    if (extras.breaker) extras.breaker.recordModelReached();
    else await store.recordRoleSuccess("engine");
    return "processed";
  }
  // Repository timeout for this job, read once from the default branch at
  // job start. A change does not affect an already running job. The lease
  // follows the effective value so a longer run is not reclaimed halfway,
  // and the credential-refresh budget at job start uses the same value.
  const { load: settingsLoad } = await loadDefaultBranchSettings(api, row.owner, row.repo, undefined, logger);
  const effectiveTimeoutMs = effectiveTimeoutMsForKind(
    settingsLoad,
    "review",
    config.opencodeTimeoutMs,
    config.opencodeTimeoutMaxMs
  );
  const effectiveLease = effectiveLeaseMs(config.leaseMs, effectiveTimeoutMs);
  const effectiveConfig =
    effectiveTimeoutMs === config.opencodeTimeoutMs && effectiveLease === config.leaseMs
      ? config
      : { ...config, opencodeTimeoutMs: effectiveTimeoutMs, leaseMs: effectiveLease };
  if (effectiveLease !== config.leaseMs) {
    await store.heartbeat(row.id, leasedBy, effectiveLease).catch(() => undefined);
  }
  // Ambient ledger recorder for this tick: engine spawns record per-run usage
  // (tokens, exit class, start/end) against this row before the tick ends, so
  // the router keeps serving totals after this pod is gone. Single-flight: the
  // tick loop awaits each job before leasing the next.
  setActiveRunUsageRecording({
    context: { jobId: row.id, jobKey: row.jobKey, kind: row.kind },
    recordRunUsageRows: (rows) => store.recordRunUsageRows(rows),
  });

  const abort = new AbortController();
  bindAbort(extras.abortSignal, () => abort.abort());

  let heartbeatStopped = false;
  const loseLease = () => {
    if (heartbeatStopped) return;
    abort.abort();
  };
  const heartbeat = setInterval(() => {
    if (heartbeatStopped) return;
    void store.heartbeat(row.id, leasedBy, effectiveLease).then(
      (ok) => {
        if (!ok) loseLease();
      },
      () => undefined
    );
  }, extras.heartbeatMs ?? HEARTBEAT_MS);
  const stopHeartbeat = () => {
    heartbeatStopped = true;
    clearInterval(heartbeat);
  };

  try {
    const { BODY_ONLY_REVIEW_ACTION } = await import("./review.ts");
    const isBodyOnlyRow = typeof row.delivery === "string" && row.delivery.startsWith(`followup-body-`);
    const job: ReviewJob = {
      delivery: row.delivery,
      owner: row.owner,
      repo: row.repo,
      prNumber: row.prNumber,
      action: isBodyOnlyRow ? BODY_ONLY_REVIEW_ACTION : "synchronize",
      headSha: row.headSha,
      receivedAt: new Date(row.createdAt).toISOString(),
    };
    const runExtras: RunReviewJobExtras = {
      ...extras,
      abortSignal: abort.signal,
      jobId: String(row.id),
      reviewJobId: row.id,
      escalationClaims: extras.escalationClaims ?? store.escalations,
      previousError: row.error ?? extras.previousError ?? null,
      resumedLimitWait,
      failedRunner: row.resultRunner ?? extras.failedRunner ?? null,
      // Ledger attempt is 0-based; recorded review rounds are 1-based.
      reviewRound: extras.reviewRound ?? Math.max(1, (row.attempt ?? 0) + 1),
      provenance: extras.provenance ?? store.provenance,
      skipLatches: extras.skipLatches ?? store.skipLatches,
      runnerCooldownConfig:
        extras.runnerCooldownConfig ??
        (effectiveConfig as { runnerCooldown?: RunReviewJobExtras["runnerCooldownConfig"] }).runnerCooldown,
      cooldownNowMs: extras.cooldownNowMs ?? extras.now,
      authFingerprints,
      remainingLeaseMs: async () => {
        const current = await store.get(row.id);
        if (current?.leasedUntil == null) return 0;
        return Math.max(0, current.leasedUntil - Date.now());
      },
      extendLease: () => store.heartbeat(row.id, leasedBy, effectiveLease),
      persistResult: async (persisted) => {
        if (persisted.kind === "error" && isPiReviewTimeoutReason(persisted.error)) {
          // A timeout is retained only for a still-owned, uncancelled leased
          // review without an already saved result. A refused/thrown reread
          // leaves settlement unconfirmed; an existing result is never
          // overwritten so ordinary publication/reclaim can recover it.
          let fresh: ReviewJobRecord | undefined;
          try {
            fresh = await store.get(row.id);
          } catch (readErr) {
            throw new Error(`pi timeout reread failed for job ${row.id}: ${errorMessage(readErr)}`);
          }
          if (!fresh || fresh.state !== "leased" || fresh.leasedBy !== leasedBy) {
            throw new Error(`cannot save result for job ${row.id}`);
          }
          if (fresh.cancelRequested || hasPersistedResult(fresh)) return;
        }
        const ack = (await store.saveResult(row.id, leasedBy, {
          ...persisted,
          harnessMode: effectiveConfig.harnessMode ?? "legacy",
        })) as unknown;
        if (ack === false) throw new Error(`cannot save result for job ${row.id}`);
      },
      recordSuggestions:
        extras.recordSuggestions ??
        (async (counts) => {
          try {
            await store.recordReviewSuggestions(counts);
          } catch {
            // Fail-open: a metric write must never fail the review.
          }
        }),
      recordFindings:
        extras.recordFindings ??
        (async (rows) => {
          try {
            await store.recordReviewFindings(rows);
          } catch {
            // Fail-open: a metric write must never fail the review.
          }
        }),
    };
    // One delayed final attempt after provider 5xx exhaustion (jumi#1289).
    // Due-row handling lives in pi_final_retry_tick.ts for the file-size ratchet.
    if (isPi && isPiFinalRetryMarker(row.error)) {
      const { handleDueFinalRetryRow } = await import("./pi_final_retry_tick.ts");
      const handledDue = await handleDueFinalRetryRow({
        store,
        api,
        config,
        effectiveConfig,
        row,
        leasedBy,
        extras,
        job,
        runExtras,
        abort,
        logger,
        stopHeartbeat,
        effectiveLease,
        nowMs,
      });
      if (handledDue) return "processed";
    }
    let result = isPi
      ? await (async () => {
          // Pi path: the same lease, role policy, verdict contract, retries,
          // quota holds, and publication as legacy; only the coding loop is
          // Pi. The modules load dynamically so legacy never imports Pi.
          const pi = await import("./pi_jobs.ts");
          return pi.runPiReviewJob({
            owner: row.owner,
            repo: row.repo,
            prNumber: row.prNumber,
            headSha: row.headSha,
            ...(isBodyOnlyRow ? { action: BODY_ONLY_REVIEW_ACTION } : {}),
            escalationClaims: runExtras.escalationClaims ?? store.escalations,
            reviewJobId: row.id,
            config: {
              workdir: effectiveConfig.workdir,
              home: effectiveConfig.home,
              giteaUrl: effectiveConfig.giteaUrl,
              giteaToken: effectiveConfig.giteaToken,
              botUsername: effectiveConfig.botUsername,
              blockingQuestionAuthors: effectiveConfig.blockingQuestionAuthors,
              automergeRepos: effectiveConfig.automergeRepos,
              trustedSenderLogins: effectiveConfig.trustedSenderLogins,
              opencodeTimeoutMs: effectiveConfig.opencodeTimeoutMs,
              configRequiredOwners: (effectiveConfig as { configRequiredOwners?: readonly string[] })
                .configRequiredOwners,
              ...ownerPolicyField(effectiveConfig),
            },
            api,
            logger,
            deployment: extras.piDeployment ?? pi.loadPiDeployment(),
            prevError: row.error ?? extras.previousError ?? null,
            resumedLimitWait,
            isCancelRequested: () => store.isCancelRequested(row.id),
            isDueLeaseCurrent: () => dueLeaseCurrent(store, row.id, leasedBy, row.payload),
            persist: runExtras.persistResult,
            abortSignal: abort.signal,
            ...(extras.processShutdownSignal ? { processShutdownSignal: extras.processShutdownSignal } : {}),
            provenance: runExtras.provenance,
            forgeKind: effectiveConfig.forge,
            recordFindings: runExtras.recordFindings,
            findingLedger: store,
            webhookSecret: effectiveConfig.webhookSecret,
            ...(effectiveConfig.forgeIdentity ? { forgeIdentity: effectiveConfig.forgeIdentity } : {}),
            jobId: String(row.id),
            ...(runExtras.skipLatches ? { skipLatches: runExtras.skipLatches } : {}),
            ...(typeof effectiveConfig.automergeEnabled === "boolean"
              ? { automergeEnabled: effectiveConfig.automergeEnabled }
              : {}),
            credit: {
              poolHolds: store.piPoolHolds,
              ledger: store,
              fence: { jobId: row.id, leasedBy, generation: payloadGenerationOf(row.payload) },
              leaseMs: effectiveLease,
            },
            ...(extras.ciRelistDelayMs !== undefined ? { ciRelistDelayMs: extras.ciRelistDelayMs } : {}),
            ...(extras.piSeams ? { seams: piSeamsWithClock(extras.piSeams, extras.now) } : {}),
          });
        })()
      : await runReviewJob(effectiveConfig, job, api, logger, runExtras);
    const current = await store.get(row.id);
    if (current?.state !== "leased" || current.leasedBy !== leasedBy) {
      stopHeartbeat();
      logger(`engine job ${row.jobKey} cancelled`);
      return "processed";
    }
    if (result.status === "skipped" && result.reason === CI_LOOKUP_FAILED_REASON) {
      stopHeartbeat();
      await settleCiLookupFailure(store, api, effectiveConfig, current, leasedBy, nowMs, logger);
      return "processed";
    }
    if (result.status === "skipped" && result.reason === CI_ABSENT_REASON) {
      const reviewed = await settleCiAbsent(
        store,
        effectiveConfig,
        api,
        current,
        job,
        leasedBy,
        nowMs,
        runExtras,
        logger
      );
      if (!reviewed) {
        stopHeartbeat();
        return "processed";
      }
      const after = await store.get(row.id);
      if (after?.state !== "leased" || after.leasedBy !== leasedBy) {
        stopHeartbeat();
        logger(`engine job ${row.jobKey} cancelled`);
        return "processed";
      }
      result = reviewed;
      if (result.status === "skipped" && result.reason === CI_LOOKUP_FAILED_REASON) {
        stopHeartbeat();
        await settleCiLookupFailure(store, api, effectiveConfig, after, leasedBy, nowMs, logger);
        return "processed";
      }
    }
    stopHeartbeat();
    const state = publishedState(result);
    const outcome = await store.markPublishedWithHandover(
      row.id,
      leasedBy,
      { state, reason: result.reason },
      result.status
    );
    recordJobCompleted(row.kind, state);
    if (result.status === "skipped" && result.reason === CI_PENDING_REASON) {
      // Backstop race: the router gate should have held this row until CI
      // completed. Counts via the ledger (`jumi_review_ci_pending_skips_total`)
      // so an operator sees it stay near zero; this diag is the per-Job trail.
      logDiagnostic(logger, "ci_pending_skip", {
        review: row.jobKey,
        row_id: row.id,
        job_mode: isJobMode() ? 1 : 0,
      });
    }
    if (result.status === "skipped" && result.reason) {
      await rememberSitBestEffort(store.sits, row.owner, row.repo, row.prNumber, result.reason, logger);
    } else {
      await clearSitBestEffort(store.sits, row.owner, row.repo, row.prNumber, logger);
    }
    if (outcome.cancelled) {
      // A cancel that landed during the run wins over the verdict: drop the
      // pending handover and skip the follow-up, mirroring publishAndCompleteJob.
      await clearPendingHandover(store, row.id).catch(() => undefined);
    } else {
      await handoverFollowUp(store, api, config, row, result, logger, "direct");
    }
    if (extras.breaker) extras.breaker.recordModelReached();
    else await store.recordRoleSuccess("engine");
    if (current?.resultRunner && extras.runnerCooldowns) {
      extras.runnerCooldowns.clear(current.resultRunner);
      if (typeof store.clearRunnerCooldown === "function") {
        await store.clearRunnerCooldown("engine", current.resultRunner).catch(() => undefined);
      }
    }
    return "processed";
  } catch (err) {
    const shutdown = Boolean(extras.abortSignal?.aborted) || isPiShutdownInterrupted(err);
    if (!shutdown && !abort.signal.aborted && isModelRunLimitWaitError(err)) {
      stopHeartbeat();
      await settleModelRunLimitWait({
        store,
        row,
        leasedBy,
        err,
        previousError: row.error,
        nowMs: extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
        logger,
      });
      await reconcileReviewLimitWaitAfterPark({
        store,
        api,
        row,
        logger,
        nowMs: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
      });
      return "processed";
    }
    const triedSuffix = describeTriedRunnersSuffix(err);
    const baseMessage = errorMessage(err);
    logger(
      shutdown
        ? `engine job ${row.jobKey} interrupted`
        : abort.signal.aborted || isAbortError(err)
          ? `engine job ${row.jobKey} cancelled`
          : `engine job ${row.jobKey} failed: ${baseMessage}${triedSuffix ? ` ${triedSuffix}` : ""}`
    );
    stopHeartbeat();
    // Shared engine infra settlement wiring for the PR-read deferral below and
    // the generic infra failure further down; only the per-call fields differ.
    const settleEngineInfraFailure = (
      o: Omit<SettleInfraFailureOpts, "store" | "leasedBy" | "role" | "logger" | "publish" | "onCancelled">
    ) =>
      settleInfraFailure({
        store,
        leasedBy,
        role: "engine",
        logger,
        ...o,
        publish: async (saved) => {
          const published = await publishAndCompleteJob(store, api, config, saved, logger);
          recordJobCompleted(saved.kind, publishedJobResult(saved, published));
          if (published.cancelled) logger(`${row.jobKey} cancelled`);
          else logger(`infra-published ${row.jobKey} failed: ${saved.error ?? saved.resultReason ?? "saved failure"}`);
        },
        onCancelled: (current, settled) => {
          if (settled) logger(`engine job ${current.jobKey} cancelled`);
        },
      });
    if (
      !shutdown &&
      !abort.signal.aborted &&
      (await handlePiVisibilityTickError(
        {
          store,
          row,
          leasedBy,
          nowMs: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
          role: "engine",
          logger,
          onCancel: () =>
            settleEngineRateLimitCancel(
              store,
              row,
              leasedBy,
              logger,
              extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now()
            ),
          onExhausted: (reason) =>
            settleEngineVisibilityExhausted({
              store,
              row,
              leasedBy,
              logger,
              reason,
              harnessMode: config.harnessMode,
            }),
        },
        err
      ))
    ) {
      return "processed";
    }
    // GitHub PR-read deferral (jumi#1445): no model ran, so neither the
    // infra breaker nor a success is recorded; the shared infra ladder
    // requeues or exhausts with the PR-read reason.
    if (
      !shutdown &&
      !abort.signal.aborted &&
      (await handleGithubPrReadTickError(
        {
          store,
          row,
          leasedBy,
          nowMs: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
          role: "engine",
          logger,
          settle: async (current, prReadErr) =>
            settleEngineInfraFailure({
              row: current,
              err: prReadErr,
              failedRunner: null,
              nowMs: extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
              harnessMode: "pi",
              exhaustReason: GITHUB_PR_READ_EXHAUSTED_REASON,
              expectedGeneration: payloadGenerationOf(row.payload),
              retryAfterMs: prReadErr.retryAfterMs,
            }),
        },
        err
      ))
    ) {
      return "processed";
    }
    if (!shutdown && !abort.signal.aborted) {
      const credit = await settlePiCreditFailure({
        store,
        row,
        leasedBy,
        err,
        nowMs: () => extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now(),
        logger,
        role: "engine",
      });
      if (credit === "handled") return "processed";
      if (credit === "cancelled") {
        await settleEngineRateLimitCancel(store, row, leasedBy, logger, extras.now?.() ?? Date.now());
        return "processed";
      }
    }
    if (!shutdown && !abort.signal.aborted && isQuotaWaitError(err)) {
      const failedRunner = failedRunnerNameForRetry(config, err);
      // Persist the per-runner cooldown so a restart does not resurrect the
      // dead runner. The process-local store was already updated in the chain.
      if (extras.runnerCooldowns && failedRunner && typeof store.recordRunnerCooldown === "function") {
        const until = extras.runnerCooldowns.cooldownUntil(failedRunner);
        const entry = extras.runnerCooldowns.entry(failedRunner);
        if (until > Date.now()) {
          await store
            .recordRunnerCooldown("engine", failedRunner, until, entry?.reason, entry?.source, entry?.fingerprint)
            .catch(() => undefined);
        }
      }
      // QuotaWaitError already encodes the job's effective-chain decision in
      // throwIfQuotaWait: it only throws when every entry is cooled, with the
      // earliest cooldown end as the backoff. Rechecking the full configured
      // chain here (which can include runners excluded from this job) would
      // defeat that decision with an immediate retry that loops every tick.
      try {
        // A Pi quota hold carries its attempt stamp through the requeue (the
        // tick path never calls `saveResult`, which would block the requeue).
        // Legacy quota errors carry no stamp and keep the existing behavior.
        const piAttempt = (err as { piAttempt?: import("./pi_attempt.ts").PiAttemptStamp }).piAttempt;
        const ok = await store.requeueInfra(
          row.id,
          leasedBy,
          err.backoffMs,
          err.marker,
          undefined,
          failedRunner,
          piAttempt ? { harnessMode: "pi", piAttempt } : undefined
        );
        const quotaUntil = Date.now() + err.backoffMs;
        if (extras.quotaCooldown) extras.quotaCooldown.recordWaitUntil(quotaUntil);
        else await store.recordRoleQuotaWait("engine", quotaUntil);
        if (!ok) {
          logger(`engine quota requeue failed ${row.jobKey}: lease lost or result persisted`);
          try {
            await store.expireLease(row.id, leasedBy, new Date(), failedRunner);
          } catch (expireErr) {
            logger(`engine expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
          }
        } else {
          logDiagnostic(logger, "opencode_quota_wait", {
            count: err.count,
            next_at: new Date(Date.now() + err.backoffMs).toISOString(),
            budget_remaining_ms: err.budgetRemainingMs,
          });
          logger(`quota-wait ${row.jobKey} backoff=${err.backoffMs} n=${err.count}`);
        }
      } catch (quotaErr) {
        logger(`engine quota requeue failed ${row.jobKey}: ${errorMessage(quotaErr)}`);
        try {
          await store.expireLease(row.id, leasedBy, new Date(), failedRunner);
        } catch (expireErr) {
          logger(`engine expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
        }
      }
      return "processed";
    }
    if (!shutdown && !abort.signal.aborted && isGithubRateLimitWaitError(err)) {
      const nowMs = extras.now?.() ?? Date.now();
      if (await settleEngineRateLimitCancel(store, row, leasedBy, logger, nowMs)) return "processed";
      try {
        const ok = await store.requeueInfra(row.id, leasedBy, err.backoffMs, err.marker, new Date(nowMs), null);
        if (!ok) {
          logger(`engine rate-limit requeue failed ${row.jobKey}: lease lost or result persisted`);
          if (await settleEngineRateLimitCancel(store, row, leasedBy, logger, nowMs)) return "processed";
          try {
            await store.expireLease(row.id, leasedBy, new Date(nowMs), failedRunnerNameForRetry(config, err));
          } catch (expireErr) {
            logger(`engine expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
          }
        } else {
          const resetSuffix = err.resetAtMs != null ? ` reset=${new Date(err.resetAtMs).toISOString()}` : "";
          logger(`github-rate-limit-wait ${row.jobKey} backoff=${err.backoffMs} n=${err.count}${resetSuffix}`);
        }
      } catch (rateErr) {
        logger(`engine rate-limit requeue failed ${row.jobKey}: ${errorMessage(rateErr)}`);
        try {
          await store.expireLease(row.id, leasedBy, new Date(nowMs), failedRunnerNameForRetry(config, err));
        } catch (expireErr) {
          logger(`engine expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
        }
      }
      return "processed";
    }
    if (!shutdown && !abort.signal.aborted && isGithubRateLimitError(err)) {
      const nowMs = extras.now?.() ?? Date.now();
      if (await settleEngineRateLimitCancel(store, row, leasedBy, logger, nowMs)) return "processed";
      const waitMs = githubRateLimitRetryAfterMs(err, nowMs);
      const resetAtMs = githubRateLimitResetAtMs(err);
      const decision = decideGithubRateLimitRetry(effectivePiRetryError(row.error), nowMs, waitMs, resetAtMs);
      if (decision.action === "requeue") {
        try {
          const ok = await store.requeueInfra(
            row.id,
            leasedBy,
            decision.backoffMs,
            decision.marker,
            new Date(nowMs),
            null
          );
          if (!ok) {
            logger(`engine rate-limit requeue failed ${row.jobKey}: lease lost or result persisted`);
            if (await settleEngineRateLimitCancel(store, row, leasedBy, logger, nowMs)) return "processed";
            try {
              await store.expireLease(row.id, leasedBy, new Date(nowMs), failedRunnerNameForRetry(config, err));
            } catch (expireErr) {
              logger(`engine expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
            }
          } else {
            const resetSuffix =
              decision.resetAtMs != null ? ` reset=${new Date(decision.resetAtMs).toISOString()}` : "";
            logger(
              `github-rate-limit-wait ${row.jobKey} backoff=${decision.backoffMs} n=${decision.count}${resetSuffix}`
            );
          }
        } catch (rateErr) {
          logger(`engine rate-limit requeue failed ${row.jobKey}: ${errorMessage(rateErr)}`);
          try {
            await store.expireLease(row.id, leasedBy, new Date(nowMs), failedRunnerNameForRetry(config, err));
          } catch (expireErr) {
            logger(`engine expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
          }
        }
        return "processed";
      }
      // Rate-limit give-up settles best-effort: GitHub writes run while the
      // limit is still active, so they must never fail the settle or cost an
      // attempt. The ledger reason stays the rate-limit reason for requeue.
      const settled = await settleEngineRateLimitGiveUp({
        store,
        api,
        config,
        row,
        leasedBy,
        logger,
        reason: decision.reason,
        settleCancel: () => settleEngineRateLimitCancel(store, row, leasedBy, logger, nowMs),
      });
      if (!settled) {
        try {
          await store.expireLease(row.id, leasedBy, new Date(nowMs), failedRunnerNameForRetry(config, err));
        } catch (expireErr) {
          logger(`engine expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
        }
      }
      return "processed";
    }
    // One delayed final attempt after provider 5xx exhaustion (jumi#1289).
    // Park handling lives in pi_final_retry_tick.ts for the file-size ratchet.
    {
      const { handleFinalRetryParkError } = await import("./pi_final_retry_tick.ts");
      const failedRunnerForPark = failedRunnerNameForRetry(config, err);
      const parkNowMs = extras.now?.() ?? Date.now();
      const handledPark = await handleFinalRetryParkError({
        store,
        api,
        config,
        row,
        leasedBy,
        err,
        extras,
        failedRunner: failedRunnerForPark,
        nowMs: parkNowMs,
        logger,
      }).catch(() => false);
      if (handledPark) return "processed";
    }
    if (!shutdown && !abort.signal.aborted && isInfraFailure(err)) {
      const failedRunner = failedRunnerNameForRetry(config, err);
      if (extras.breaker) extras.breaker.recordInfra();
      else await store.recordRoleInfra("engine");
      const decisionNowMs = extras.now?.() ?? extras.piSeams?.nowMs?.() ?? Date.now();
      if (await settleEngineRateLimitCancel(store, row, leasedBy, logger, decisionNowMs)) return "processed";
      await settleEngineInfraFailure({
        row,
        err,
        failedRunner,
        nowMs: decisionNowMs,
        harnessMode: config.harnessMode ?? "legacy",
      });
      return "processed";
    }
    if (!shutdown && !abort.signal.aborted) {
      if (extras.breaker) extras.breaker.recordModelReached();
      else await store.recordRoleSuccess("engine");
    }
    if (isPiShutdownInterrupted(err)) {
      // One-shot process shutdown: no settlement/cancel write, no failure
      // publication; one fenced same-row release (or nonzero for reclaim).
      const outcome = await releasePiShutdownLease({
        store,
        id: row.id,
        jobKey: row.jobKey,
        leasedBy,
        logger,
        recoverCommitted: async (current) => {
          const publishedResult = await publishAndCompleteJob(store, api, config, current, logger);
          recordJobCompleted(current.kind, publishedJobResult(current, publishedResult));
        },
      });
      assertPiShutdownReleaseSettled(outcome, row.jobKey);
      return "processed";
    }
    // settleFailedEngineRow owns the cancellation/ownership precedence and
    // the single publication attempt for a saved result; capture its runner
    // (jumi#1382) so a failed publication expires the lease under the
    // runner that actually saved the result, not the thrown error's.
    let persistedRunner: string | null | undefined;
    const settlement = await settleFailedEngineRow({
      store,
      api,
      config,
      rowId: row.id,
      leasedBy,
      jobKey: row.jobKey,
      logger,
      onPersistedResult: (current) => {
        persistedRunner = current.resultRunner ?? null;
      },
    });
    const published = settlement === "stopped" || settlement === "cancelled" || settlement === "published";
    if (!published) {
      if (shutdown) {
        await releaseLeaseOnShutdown(store, row.id, row.jobKey, leasedBy, logger, "engine expire failed");
      } else if (!abort.signal.aborted) {
        try {
          await store.expireLease(
            row.id,
            leasedBy,
            new Date(),
            persistedRunner !== undefined ? persistedRunner : failedRunnerNameForRetry(config, err)
          );
        } catch (expireErr) {
          logger(`engine expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
        }
      }
    }
    return "processed";
  } finally {
    setActiveRunUsageRecording(undefined);
    stopHeartbeat();
  }
}

function engineId(): string {
  return `engine-${hostname()}-${process.pid}-${crypto.randomUUID()}`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? new Error("aborted"));
      },
      { once: true }
    );
  });
}

export interface StartReviewerDeps {
  api?: ReviewApi;
  store?: ReviewJobStore;
  ensureAuth?: typeof ensureOpenCodeWellKnownAuth;
  logger?: (message: string) => void;
  extras?: RunReviewJobExtras;
  signal?: AbortSignal;
  listen?: boolean;
}

export interface StartedReviewer {
  role: ServiceConfig["role"];
  server?: ReturnType<typeof Bun.serve>;
  boardServer?: ReturnType<typeof Bun.serve>;
  deviceLoginServer?: ReturnType<typeof Bun.serve>;
  store?: ReviewJobStore;
  stop: () => void;
}

async function serveAndWait(
  config: ServiceConfig,
  fetch: (request: Request) => Promise<Response>,
  logger: (message: string) => void,
  deps: StartReviewerDeps
): Promise<StartedReviewer> {
  if (deps.listen === false) {
    return { role: config.role, store: deps.store, stop: () => undefined };
  }
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    fetch,
  });
  logger(`listening on ${server.hostname}:${server.port} role=${config.role}`);
  return {
    role: config.role,
    server,
    store: deps.store,
    stop: () => server.stop(true),
  };
}

export async function startReviewer(config: ServiceConfig, deps: StartReviewerDeps = {}): Promise<StartedReviewer> {
  const logger = deps.logger ?? log;
  const { automergeDeprecationWarning } = await import("./config.ts");
  const automergeWarning = automergeDeprecationWarning(process.env);
  if (automergeWarning) logger(automergeWarning);
  const api = deps.api ?? createForge({ ...config, component: config.role === "router" ? "router" : "engine" });
  // The board's close-then-reopen kick needs the full forge client. deps.api
  // is a narrower ReviewApi test seam without close/reopenPullRequest, so it
  // is never cast to the board forge: with the real client this binding keeps
  // the Forge-typed source, so a future drop/rename of the pull methods
  // breaks the assignment below at compile time instead of failing at kick
  // time. An injected seam leaves the board without a forge (503).
  const boardForge: BoardPullForge | undefined = deps.api === undefined ? (api as Tracker & Forge) : undefined;

  if (shouldSeedOpenCodeAuth(config.role)) {
    await adoptOrphanXaiSibling(config.home, logger).catch((err) =>
      logger(`xAI sibling adoption failed: ${errorMessage(err)}`)
    );
    await adoptOpenCodeDbCredentials(config.home, logger).catch((err) =>
      logger(`OpenCode credential adoption failed: ${errorMessage(err)}`)
    );
    await (deps.ensureAuth ?? ensureOpenCodeWellKnownAuth)({
      home: config.home,
      url: config.opencodeWellKnownUrl,
      key: config.opencodeWellKnownKey,
      token: config.opencodeWellKnownToken,
      logger,
    });
  }

  const store = deps.store ?? (await createPgReviewJobStore(config.databaseUrl ?? "", { migrate: !isJobMode() }));
  deps = { ...deps, store };

  if (config.role === "router") {
    // Record changed deployment limits once after the startup migration so
    // held issues wake even when workers run as one-shot Jobs (no tick runs
    // for a held row until it becomes runnable).
    await syncIssueWorkDeploymentForTick(store, config, () => Date.now(), logger);
    // GitHub App subscription check: once at router start, fail-open. Reads
    // the App's own subscribed events (`GET /app` with the App JWT) and logs
    // one line per missing required event. Never blocks startup or any job:
    // the check itself is time-bounded (GITHUB_APP_SUBSCRIPTIONS_TIMEOUT_MS)
    // and a stall logs the same one-line `unreadable` warning as a failure.
    let githubAppWarnings: string[] = [];
    if (config.forge === "github" && config.githubAppId && config.githubAppPrivateKey) {
      try {
        const { checkGithubAppSubscriptions, GITHUB_APP_SUBSCRIPTIONS_TIMEOUT_MS } = await import(
          "./github_app_events.ts"
        );
        const status = await checkGithubAppSubscriptions({
          appId: config.githubAppId,
          privateKey: config.githubAppPrivateKey,
          timeoutMs: GITHUB_APP_SUBSCRIPTIONS_TIMEOUT_MS,
          log: logger,
          component: "router",
        });
        githubAppWarnings = status.warnings;
      } catch (err) {
        const line = `github app subscriptions unreadable: ${(err as Error).message}`;
        logger(line);
        githubAppWarnings = [line];
      }
    }
    const started = await serveAndWait(
      config,
      createFetchHandler(config, {
        queue: store,
        logger,
        renderMetrics: async () =>
          `${await renderQueueMetrics(store, new Date(), { ...(config.maxModelRunsPer24h !== undefined ? { limit: config.maxModelRunsPer24h } : {}), quotaLimits: resolveQuotaLimits(config), apiKeyUsdCap: resolveApiKeyUsdCap(config) })}${renderWebhookMetrics()}${renderGithubMetrics()}${await renderLedgerMetrics(store)}`,
        getPR: (owner, repo, index) => api.getPR(owner, repo, index),
        ciApi: api,
        ciHome: config.home,
        worker: {
          queue: { enqueue: (job) => store.enqueueIssue(job) },
          review: store,
          api: workerMailboxApi(api),
          ciApi: api,
          ciHome: config.home,
          cancel: (owner, repo, issueNumber) =>
            cancelLedgerWorkerJobs({
              store,
              api,
              owner,
              repo,
              issueNumber,
              botUsername: config.botUsername,
              logger,
              deploymentTrusted: config.trustedSenderLogins,
              deploymentIgnore: config.followupIgnoreLogins,
              deploymentBlocking: config.blockingQuestionAuthors,
              configRequiredOwners: (config as { configRequiredOwners?: readonly string[] }).configRequiredOwners,
              ...ownerPolicyField(config),
              reviewTrust: {
                ...(config.webhookSecret ? { webhookSecret: config.webhookSecret } : {}),
                forgeIdentity: config.forgeIdentity ?? defaultForgeIdentity(config.giteaUrl, config.botUsername),
                giteaUrl: config.giteaUrl,
              },
            }),
          logger,
          sits: store.sits,
          strictSlots: store.strictSlots,
          automergeReconcile: store.automergeReconcile,
          reviewTrust: {
            ...(config.webhookSecret ? { webhookSecret: config.webhookSecret } : {}),
            forgeIdentity: config.forgeIdentity ?? defaultForgeIdentity(config.giteaUrl, config.botUsername),
            giteaUrl: config.giteaUrl,
          },
        },
      }),
      logger,
      deps
    );
    if (deps.listen !== false) {
      // Operator board on its own port. Same process (no sidecar, no new
      // Deployment), same ledger, single replica with no leader election.
      // Polling GET only; the webhook host never serves the board paths.
      // Homelab fans out to the peer board (one-way, bearer-only); the peer
      // never calls back, so the GitHub factory cannot reach the homelab forge.
      let boardServer: ReturnType<typeof Bun.serve>;
      try {
        boardServer = Bun.serve({
          hostname: config.host,
          port: BOARD_PORT,
          fetch: createBoardFetchHandler({
            store,
            logger,
            forge: config.forge,
            forgeUrl: config.giteaUrl,
            peerUrl: config.boardPeerUrl,
            peerToken: config.boardPeerToken,
            mcpToken: config.boardMcpToken,
            mcpKickToken: config.boardMcpKickToken,
            mcpSecrets: [
              config.giteaToken,
              config.webhookSecret,
              config.githubWebhookSecret,
              config.boardPeerToken,
              config.boardMcpToken,
              config.boardMcpKickToken,
            ],
            forgeApi: boardForge,
            maxFollowupRounds: config.maxFollowupRounds,
            blockingQuestionAuthors: config.blockingQuestionAuthors,
            quotaLimits: resolveQuotaLimits(config),
            apiKeyUsdCap: resolveApiKeyUsdCap(config),
            home: config.home,
            githubAppWarnings,
            signInAnchors: boardSignInAnchors({
              ...(config.forge !== undefined ? { forge: config.forge } : {}),
              runners: config.runners,
              chain: config.chain,
            }),
            scope: { allowedOrgs: config.allowedOrgs, allowedRepos: config.allowedRepos },
          }),
        });
      } catch (err) {
        try {
          started.stop();
        } catch {
          // Best-effort: the webhook listener must not leak on board bind failure.
        }
        throw err;
      }
      logger(`board listening on ${boardServer.hostname}:${boardServer.port} role=${config.role}`);
      started.boardServer = boardServer;
      const reclaim = new AbortController();
      const run = async () => {
        while (!reclaim.signal.aborted) {
          try {
            await reclaimExpiredJobs(store, api, config, logger);
          } catch (err) {
            if (reclaim.signal.aborted) return;
            logger(`reclaim failed: ${errorMessage(err)}`);
          }
          await sleep(QUEUE_POLL_MS, reclaim.signal).catch(() => undefined);
        }
      };
      void run();
      const stop = started.stop;
      started.stop = () => {
        reclaim.abort();
        try {
          boardServer.stop(true);
        } catch {
          // Best-effort: webhook stop below still runs.
        }
        stop();
      };
      bindAbort(deps.signal, () => started.stop());
    }
    return started;
  }

  const leasedBy = engineId();
  const shutdown = new AbortController();
  const stopEngine = () => {
    if (!shutdown.signal.aborted) shutdown.abort();
  };
  bindAbort(deps.signal, stopEngine);
  const started = await serveAndWait(
    config,
    createFetchHandler(config, {
      queue: {
        enqueue: () => {
          throw new Error("engine does not accept webhooks");
        },
      },
      logger,
      webhookEnabled: false,
      // Health gauges only: durable totals come from the router's ledger
      // export, and re-exporting the same names here would double them.
      renderMetrics: renderEphemeralMetrics,
    }),
    logger,
    deps
  );
  if (deps.listen !== false) {
    // Ordinal-local device login on the constant 3010, engine only (Grok and
    // Codex). The router is diskless and never binds this port. HOME is the
    // same durable root the review child and the Codex runner child use, so
    // the CLI writes the retained auth file as the container uid. A refused
    // connection until the chart allows router->ordinal:3010 is fine.
    try {
      const ordinal = hostname();
      const { server: deviceLoginServer } = createOrdinalDeviceLoginServer({
        ordinal,
        role: "engine",
        home: config.home,
        // The isolated GitHub factory never shows the controls: its Grok hop
        // is skip-if-unauthed.
        hasXaiRunner: forgeCapabilities(config.forge).runnerChainsAvailable && chainHasOpenCodeXai(config),
        hasCodexRunner: forgeCapabilities(config.forge).runnerChainsAvailable && chainHasCodex(config),
        codexTimeoutMs: config.opencodeTimeoutMs,
        isLeased: async () => {
          try {
            const rows = await store.listInflight(50);
            return rows.some((row) => row.state === "leased" && row.leasedBy === leasedBy);
          } catch {
            return false;
          }
        },
        logger,
        onResult: deviceLoginResultLogger(logger),
      });
      logger(
        `device login listening on ${deviceLoginServer.hostname}:${ORDINAL_DEVICE_LOGIN_PORT} role=${config.role} ordinal=${ordinal}`
      );
      started.deviceLoginServer = deviceLoginServer;
      const priorStop = started.stop;
      started.stop = () => {
        try {
          deviceLoginServer.stop(true);
        } catch {
          // Best-effort.
        }
        priorStop();
      };
    } catch (err) {
      logger(`device login unavailable: ${errorMessage(err)}`);
    }
    const run = async () => {
      while (!shutdown.signal.aborted) {
        try {
          const result = await processEngineTick(
            store,
            config,
            api,
            leasedBy,
            { ciRelistDelayMs: CI_RELIST_DELAY_MS, ...deps.extras, abortSignal: shutdown.signal },
            logger
          );
          if (result === "idle") await sleep(QUEUE_POLL_MS, shutdown.signal);
        } catch (err) {
          if (shutdown.signal.aborted) return;
          logger(`engine tick failed: ${errorMessage(err)}`);
          await sleep(QUEUE_POLL_MS, shutdown.signal).catch(() => undefined);
        }
      }
    };
    void run();
  }
  const httpStop = started.stop;
  started.stop = () => {
    stopEngine();
    httpStop();
  };
  return started;
}

async function main() {
  const config = loadConfig();
  scrubSecretEnv();
  const shutdown = new AbortController();
  installProcessShutdown(shutdown, log);
  await startReviewer(config, { signal: shutdown.signal });
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[server] Fatal error:", err);
    process.exit(1);
  });
}
