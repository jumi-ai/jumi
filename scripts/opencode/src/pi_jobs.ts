/**
 * Pi production executors for reviews and the three worker intents (jumi#981).
 *
 * With `JUMI_HARNESS_MODE=pi`, reviews and implement / follow-up / conflict
 * jobs run through the existing Pi sessions (`runPiReviewAttempt`,
 * `runPiWorkerAttempt`) on the OpenCode Go route. Everything around the
 * session stays exactly as in legacy: the ticks own leases, role policy, the
 * `required` verdict contract and its validation, retries, quota holds, push
 * and publication. Only the coding loop is Pi, and a Pi failure never starts
 * a legacy process.
 *
 * - The route chain is the deployment allowlist order capped at
 *   `PI_HOP_MAX_ROUTES` and driven by `runPiHop`; a repository may narrow it,
 *   never add to it.
 * - Data scope comes from the forge's repository visibility read at job time:
 *   `private: true`, any explicit visibility other than `public`, or a failed
 *   read means `private` (GitHub Pi reviews and ordinary PR follow-ups defer
 *   unreadable visibility on the same row under the bounded retry budget and
 *   refuse visibly only on exhaustion). A private job proceeds only when at
 *   least one route in the chain the hop receives admits the private scope
 *   through the existing handoff check; otherwise it is refused with a clear
 *   reason before any request is sent to the provider, and no legacy runner
 *   spawns. Inside the hop the scope is passed to every handoff check, so a
 *   Contributor route is skipped without a request and the next
 *   private-capable route runs.
 * - The Go key arrives fresh via `resolvePiGoApiKey`; the model never holds
 *   the forge token. Session env scrubbing, write scopes, and
 *   `allowedFetchHosts` stay in force.
 * - Every attempt, including refused and failed ones, persists the attempt
 *   stamp (`harness_mode` plus the `PiAttemptStamp`); unknown usage stays
 *   NULL. Quota, auth, and transient provider failures are classified from
 *   the provider outcome (`classifyPiProviderOutcome`) into the quota-hold,
 *   auth, and infra-ladder handling: a transient 429 is never a role hold,
 *   including at infra-ladder exhaustion.
 */

import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { formatClaudeRefusalLog } from "./claude_refusal.ts";
import { EngineFailedError } from "./engine.ts";
import {
  attachmentsTrackedReason,
  engineScratchTrackedReason,
  tipTracksAttachments,
  tipTracksEngineScratch,
} from "./engine_scratch.ts";
import { isGithubRateLimitWaitMarker } from "./github_rate_limit.ts";
import { isVisibilityWaitMarker } from "./github_visibility.ts";
import { decideInfraRetry } from "./infra.ts";
import { markIssueWorkPrOpenedForActiveLease } from "./issue_work_admission.ts";
import { ensureIssueWorkAdmissionForPi } from "./issue_work_pi_admission.ts";
import { beforeModelRun, parseLimitWaitMarker } from "./model_run_limit.ts";
import { buildPiAttemptStamp, type PiAttemptRole, type PiAttemptStamp } from "./pi_attempt.ts";
import { maybeQueuePiBodyOnlyReview } from "./pi_body_only_review.ts";
import { checkAndCatchUpPiConflict, checkPiConflictNoChanges } from "./pi_conflict_catchup.ts";
import {
  checkPiConflictPreCommit,
  piAbortMerge,
  piCommitAll,
  piResolveConflictDefaultBranch,
  startPiConflictMerge,
} from "./pi_conflict_merge.ts";
import { notePiCreditExhausted, type PiJobCreditExhaustedObservation, piCreditReasonOf } from "./pi_credit.ts";
import {
  type PiCreditJobHooks,
  piCreditHopCallbacks,
  piCreditRuntimeForJob,
  precheckPiCreditRoutes,
} from "./pi_credit_flow.ts";
import { runPiFirstRunBlockerGate } from "./pi_first_run_gate.ts";
import { type PiFollowUpFailureAdvance, savePiFailureAndAdvance } from "./pi_followup_failure.ts";
import { runPiHop } from "./pi_hop.ts";
import { piConflictCleanHopReplay } from "./pi_hop_clean.ts";
import {
  abandonPiWorkerNoPushIntent,
  abandonPiWorkerTerminalProvenance,
  capturePiHopBaseline,
  collectPiWorkerProvenance,
  confirmPiWorkerHeadProvenance,
  isStreamInterruptedHopResult,
  type PiProvenanceOpts,
  resetPiHopWorktreeForCleanHop,
  snapshotPiHopWorktree,
  startPiWorkerProvenanceSession,
} from "./pi_jobs_provenance.ts";
import { PI_PARENT_GIT_EXPECTED_ORIGIN_ENV, piParentGitEnsureOriginPin, runPiParentGit } from "./pi_parent_git.ts";
import { effectivePiRetryError, isPiCreditWaitMarker } from "./pi_pool_hold.ts";
import { guardAndPushPiWorkerBranch, settlePiClosedPrCheckoutSkip } from "./pi_pr_close.ts";
import {
  checkPiHandoff,
  classifyPiProviderOutcome,
  isPiBenignNormalStop,
  PI_HARNESS_NO_VERDICT,
  type PiAdapterResult,
  type PiProviderOutcome,
  type PiResolvedRoute,
  sanitizePiHarnessIncompleteReason,
} from "./pi_profiles.ts";
import {
  gatePiVisibility,
  piChainAdmitsPrivateScope,
  piScopeRefusalReason,
  prepareFollowUpPrVisibility,
  prepareReviewPrVisibility,
} from "./pi_visibility_admission.ts";
import { pushConfirmForJobOpts } from "./push_confirm.ts";

export { piChainAdmitsPrivateScope, piScopeRefusalReason };

import type { PiParentGitCredentials } from "./pi_git_credentials.ts";
import type { PiDeployment } from "./pi_runtime.ts";
import { createPiSessionDepsForRoute, piChainForJob, piEligibleRoutesForJob } from "./pi_runtime.ts";
import { stagePiWorkerTaskFile } from "./pi_task_brief.ts";
import { type PiWorkerCheckout, preparePiWorkerCheckout } from "./pi_worker_checkout.ts";
import {
  disclosePiReviewVerdict,
  orderPiWorkerRoutesForJob,
  piReviewDisclosureDecision,
  resolvePiReviewRoutesForJob,
} from "./pi_writer_review.ts";
import {
  checkoutPullRequestWorkspace,
  createReviewWorkspace,
  gitAuthResolverFor,
  redactGitSecrets,
  removeReviewWorkspace,
} from "./workspace.ts";

export { loadPiDeployment } from "./pi_runtime.ts";
export type { PiDeployment };

import { cancelAutomergeAfterPiPush, scheduleAutomergeForNewPr } from "./automerge.ts";
import {
  buildCiMarkdown,
  CI_ABSENT_NOTE,
  CI_ABSENT_REASON,
  CI_LOG_FILE,
  CI_LOOKUP_FAILED_REASON,
  type CiCheckSummary,
  type CiInspection,
  resolveCiGate,
  reviewSkipReasonForCi,
} from "./ci.ts";
import { baseForMarkdown } from "./ci_base.ts";
import { bypassCiFailedForReviewIfEscalated } from "./ci_escalation.ts";
import { stripSentinels } from "./claimed_worktree.ts";
import type { ConflictResult } from "./conflict.ts";
import { escalationCheckGuardFromCi } from "./escalation_checks.ts";
import type { FollowUpResult } from "./followup.ts";
import type { ForgeKind } from "./forge.ts";
import { upsertWorkerComment } from "./gitea_issues.ts";
import { isOrdinaryGithubFollowUpPrRead } from "./github_pr_read.ts";
import type { ImplementResult } from "./implement.ts";
import { PR_DESCRIPTION_FILE, type RemainingItem, resolveWorkerPrBody, workerPublishSecrets } from "./implement.ts";
import { pullAuthorCanPush } from "./permissions.ts";
import { claudeSubscriptionLimitWaitError, isClaudeSubscriptionLimitResult } from "./pi_claude_wait.ts";
import {
  isPiFirstPrRecoveryApplicable,
  type PiFirstPrContext,
  publishPiFirstPrAfterCommit,
  resolvePiFirstPrClosingKeywordBeforeModel,
  resumePiFirstPrPublication,
} from "./pi_first_pr_recovery.ts";
import type { PiFirstPrPublicationStore } from "./pi_first_pr_store.ts";
import { loadPiReviewPriorContext } from "./pi_jobs_prior.ts";
import { piReviewPrompt, piWorkerPrompt } from "./pi_jobs_prompts.ts";
import { loadPiReviewScope } from "./pi_jobs_scope.ts";
import {
  buildPiFirstPrBody,
  loadPiImplementClosingKeyword,
  preparePiWorkerPrSeed,
  refreshPiWorkerPrBody,
} from "./pi_pr_body.ts";
import { handlePiRedCiNoChanges } from "./pi_red_ci.ts";
import { piRouteStatusDescription, resolvePiRepoRoutes } from "./pi_repo_routes.ts";
import { runPiReviewAttempt } from "./pi_review.ts";
import { tryPublishPiCarry } from "./pi_review_carry.ts";
import { loadPiReviewBaseInstructions } from "./pi_review_instructions.ts";
import { buildPiReviewPublication } from "./pi_review_publication.ts";
import {
  type PiReviewPromptTimer,
  persistAndThrowPiReviewTimeout,
  piReviewGuardRaceResult,
  piReviewTimeoutAdapterResult,
  piReviewTimeoutHopMessage,
} from "./pi_review_timeout.ts";
import { throwIfPiShutdownInterrupted } from "./pi_shutdown_contract.ts";
import { piSkillPackGate } from "./pi_skill_pack_gate.ts";
import { buildPiWorkerPromptWithVerify, invokePiWorkerWithVerify, loadPiVerifyForJob } from "./pi_verify_job.ts";
import type { PiWorkerIntent } from "./pi_worker.ts";
import { loadPiWorkerReviewRulesForJob } from "./pi_worker_review_rules.ts";
import type { IssueApi, Pull, ReviewApi } from "./ports.ts";
import { ciResultsForPrompt } from "./prompt.ts";
import type { ProvenanceCollector, ProvenanceStore } from "./provenance.ts";
import { decideQuotaRetry, type QuotaWaitDecision, QuotaWaitError } from "./quota.ts";
import type { CiGateWait } from "./repo_settings.ts";
import { failOpenLoadFromSnapshot, isAutoRerunFlakesEnabled, isReviewDraftsEnabled } from "./repo_settings.ts";
import {
  inspectOtherChecks,
  type PersistReviewResult,
  PR_AUTHOR_CANNOT_PUSH,
  publishReviewResult,
  type ReviewResult,
  skipReasonForDraft,
  skipReasonForHeadChange,
  skipReasonForPR,
} from "./review.ts";
import { escalationClaimsFrom } from "./review_escalations.ts";
import { fillMissingVerdictPatches } from "./review_hunks.ts";
import { postReviewRunningAfterLimitWait } from "./review_limit_wait.ts";
import { checkReviewSandbox } from "./review_sandbox.ts";

export { piReviewPrompt };

import { ReviewVerdictStore } from "./review_verdict_store.ts";
import { JUMI_SENTINEL_FILES } from "./sentinels.ts";
import { skipLatchesFor } from "./skip_latches.ts";
import type { ReviewJob } from "./types.ts";
import { errorMessage, isAbortError } from "./util/error.ts";
import { WorkerResultStore } from "./worker_mcp.ts";

/** Injectable seams. Production passes none; tests inject loopback doubles. */
export interface PiJobSeams {
  /** Session deps per route. Production builds the real Go session. */
  sessionDepsFor?: (
    route: PiResolvedRoute,
    sessionId: string
  ) => Promise<{ modelRuntime: unknown; model: unknown; allowedFetchHosts: readonly string[] }>;
  /** Observe the worker prompt the Pi session receives (tests capture feedback). */
  onWorkerPrompt?: (prompt: string) => void;
  /** Observe one confirmed credit-exhaustion attempt (jumi#1411) when its route's invoke returns; observation only, never changes settlement. */
  onPiCreditExhausted?: (observation: PiJobCreditExhaustedObservation) => void;
  /** Override the shell-sandbox probe (production probes Landlock for real). */
  sandboxAvailable?: boolean;
  /** Override the review checkout (production prepares a real checkout). */
  workdirForReview?: string;
  /**
   * Use this workdir as-is for a worker session: no clone, no commit, no
   * push, no forge publication. The caller observes the diff itself. Tests
   * only; production always clones.
   */
  workdirForWorker?: string;
  /**
   * Override the worker checkout (clone plus branch checkout). Production
   * clones from the configured forge; tests point it at a file:// fixture.
   * Only used when `workdirForWorker` is unset.
   */
  prepareCheckout?: (workdir: string) => Promise<PiWorkerCheckout>;
  /** Skip the real git push (tests assert the commit without a remote). */
  skipPush?: boolean;
  /** Injectable verify script runner (tests stub the shell). */
  verifyRunScript?: import("./repo_verify.ts").RepoVerifyRunScript;
  /** Injectable setup script runner (tests stub the shell; receives the credential-free Pi env). */
  setupRunScript?: import("./repo_setup.ts").RepoSetupRunScript;
  /** Injectable setup parent Git runner (tests record/fail status/reset/clean). */
  setupGit?: import("./workspace.ts").GitRunner;
  /** Injectable clock. */
  nowMs?: () => number;
  /** Injectable review prompt timer (tests drive expiry with fake time). */
  promptTimer?: PiReviewPromptTimer;
  /** Injectable randomness for writer/reviewer routing (tests control the draw). */
  random?: () => number;
}

export type { PiJobCreditExhaustedObservation } from "./pi_credit.ts";

type PiPersist = (result: PersistReviewResult) => Promise<void>;

type PiSave = (result: PersistReviewResult) => Promise<void>;

function nowMsOf(seams?: PiJobSeams): number {
  try {
    return seams?.nowMs?.() ?? Date.now();
  } catch {
    return Date.now();
  }
}

function sandboxProbeOf(seams?: PiJobSeams): { available: boolean; reason?: string } {
  if (seams?.sandboxAvailable !== undefined) return { available: seams.sandboxAvailable };
  const probe = checkReviewSandbox();
  return { available: probe.available, ...(probe.reason ? { reason: probe.reason } : {}) };
}

async function depsForRoute(
  route: PiResolvedRoute,
  sessionId: string,
  seams?: PiJobSeams
): Promise<{ modelRuntime: unknown; model: unknown; allowedFetchHosts: readonly string[] }> {
  if (seams?.sessionDepsFor) return seams.sessionDepsFor(route, sessionId);
  return createPiSessionDepsForRoute(route, sessionId);
}

function logPiClaudeRefusal(log: (message: string) => void, route: PiResolvedRoute, result: PiAdapterResult): void {
  if (result.kind !== "policy" || !result.claudeRefusal) return;
  log(formatClaudeRefusalLog(result.claudeRefusal, route.name));
}

/**
 * Map one finished Pi session to the shared adapter result. Classification
 * comes from the provider outcome only (last assistant `stopReason` /
 * `errorMessage` plus the final captured model response): never from
 * Jumi's reason strings, never from process-wide status sniffing, and
 * never from bare numbers in text. A clean session is `ok`. Usage-limit
 * markers (or pi's `Server requested Ns retry delay` overflow at quota
 * scale, Ns >= 1h) are `quota`; auth expiry stays `auth-expired`; a 429 without limit markers
 * (like bare `Rate limit exceeded` / `too many requests` / 5xx / 529 /
 * network timeouts, or the incident's bare `429`) is a transient
 * `provider-failure` (`retryable: true`) for the infra ladder — never a
 * role-wide quota hold and never a legacy fallback.
 */
export function piSessionToAdapterResult(
  status: "complete" | "incomplete",
  reason: string | undefined,
  message: string,
  provider?: PiProviderOutcome | null,
  timeout?: { timedOut?: boolean; timeoutMs?: number } | boolean,
  nowMs?: number | (() => number)
): PiAdapterResult {
  const providerNow = provider?.piClaudeTurn?.usageLimit
    ? typeof nowMs === "function"
      ? nowMs()
      : (nowMs ?? Date.now())
    : Date.now();
  const telemetry: {
    usage?: PiProviderOutcome["usage"];
    allowanceUsd?: number;
    tokenComplete?: boolean;
    allowanceComplete?: boolean;
  } = {};
  if (provider?.usage !== undefined) telemetry.usage = provider.usage;
  if (provider?.allowanceUsd !== undefined) telemetry.allowanceUsd = provider.allowanceUsd;
  if (provider?.tokenComplete !== undefined) telemetry.tokenComplete = provider.tokenComplete;
  if (provider?.allowanceComplete !== undefined) telemetry.allowanceComplete = provider.allowanceComplete;
  if (status === "incomplete") {
    const timeoutResult = piReviewTimeoutAdapterResult(reason, provider, timeout, telemetry);
    if (timeoutResult) return timeoutResult;
  }
  if (status === "complete") {
    if (
      provider?.claudeRefusal ||
      provider?.piClaudeTurn !== undefined ||
      provider?.stopReason === "error" ||
      provider?.stopReason === "aborted"
    ) {
      return classifyPiProviderOutcome(provider ?? null, providerNow);
    }
    return {
      kind: "ok",
      message,
      ...(isPiBenignNormalStop(provider) ? { providerCompleted: true as const } : {}),
      ...telemetry,
    };
  }
  // Harness-owned incomplete after a normal model stop: assistant
  // `stop=stop`, a captured 2xx, and no provider error or caller
  // cancellation. Keep the harness cause (sanitized, no dynamic suffixes)
  // as a terminal failure: no hop, no requeue, no retry.
  if (isPiBenignNormalStop(provider)) {
    const safe = sanitizePiHarnessIncompleteReason(reason, message);
    const extra: { providerStatus?: number } = {};
    if (provider?.status !== undefined) extra.providerStatus = provider.status;
    // The provider completed normally; only the harness check after it
    // failed (no verdict / no changes / guard cause). Flag the completion
    // for credit-recovery settlement (jumi#1413) while keeping this
    // terminal provider-failure result for the job itself unchanged.
    return {
      kind: "provider-failure",
      message: safe,
      retryable: false,
      providerCompleted: true,
      ...extra,
      ...telemetry,
    };
  }
  const classified = classifyPiProviderOutcome(provider ?? null, providerNow);
  if (
    provider &&
    (provider.stopReason !== undefined ||
      provider.errorMessage !== undefined ||
      provider.status !== undefined ||
      provider.usage !== undefined ||
      provider.allowanceUsd !== undefined ||
      provider.tokenComplete !== undefined ||
      provider.allowanceComplete !== undefined ||
      provider.claudeRefusal !== undefined ||
      provider.piClaudeTurn !== undefined)
  ) {
    const guardRace = piReviewGuardRaceResult({ reason, message, provider, timeout, classified, telemetry });
    return guardRace ?? classified;
  }
  // No provider signal (harness-side incomplete: no verdict, ambient
  // destinations, timeout with no turn): keep the terminal failure with a
  // sanitized harness cause (no dynamic suffixes).
  if (classified.kind === "cancelled") return classified;
  const text = sanitizePiHarnessIncompleteReason(reason, message);
  return { kind: "provider-failure", message: text, retryable: false, ...telemetry };
}

/**
 * Quota-wait error carrying the Pi attempt stamp. The tick's quota-hold
 * path requeues without a `saveResult`, so the stamp rides on the error and
 * the tick passes it to `requeueInfra`; every Pi attempt still writes its
 * stamp.
 */
export class PiQuotaWaitError extends QuotaWaitError {
  readonly piAttempt?: PiAttemptStamp;
  /** Confirmed credit-exhaustion observations from attempts on this job (jumi#1411), when any ran. */
  readonly creditExhausted?: PiJobCreditExhaustedObservation[];
  constructor(
    decision: Extract<QuotaWaitDecision, { action: "requeue" }>,
    piAttempt?: PiAttemptStamp,
    creditExhausted?: readonly PiJobCreditExhaustedObservation[]
  ) {
    super(decision);
    this.piAttempt = piAttempt;
    if (creditExhausted && creditExhausted.length > 0) this.creditExhausted = [...creditExhausted];
  }
}

/**
 * Throw the existing quota-wait error for a Pi quota outcome so the tick's
 * quota-hold path (requeue plus role hold) runs unchanged. Exhaustion
 * returns the stuck reason instead of throwing. The stamp is never
 * persisted here: the tick carries it into `requeueInfra`, because a
 * `saveResult` would block the requeue.
 */
export function piQuotaDecision(
  prevError: string | null | undefined,
  nowMs: number,
  quotaResetAtMs?: number,
  piAttempt?: PiAttemptStamp,
  creditExhausted?: readonly PiJobCreditExhaustedObservation[]
): { action: "throw"; error: PiQuotaWaitError } | { action: "exhaust"; reason: string } {
  const retryAfterMs =
    typeof quotaResetAtMs === "number" && Number.isFinite(quotaResetAtMs)
      ? Math.max(0, quotaResetAtMs - nowMs)
      : undefined;
  const decision = decideQuotaRetry(effectivePiRetryError(prevError), nowMs, retryAfterMs);
  if (decision.action === "exhaust") return { action: "exhaust", reason: decision.reason };
  return { action: "throw", error: new PiQuotaWaitError(decision, piAttempt, creditExhausted) };
}

export type PiTransientDecision = { action: "infra-throw"; error: PiInfraRetryError } | { action: "terminal" };

/**
 * Infra-ladder error carrying the Pi attempt stamp. The tick's infra path
 * requeues without a `saveResult`, so the stamp rides on the error and the
 * tick passes it to `requeueInfra`; every Pi attempt still writes its
 * stamp. Never a role quota hold.
 */
export class PiInfraRetryError extends EngineFailedError {
  readonly piAttempt?: PiAttemptStamp;
  readonly providerStatus?: number;
  readonly retryable?: boolean;
  readonly followUpFailureAdvance?: PiFollowUpFailureAdvance;
  constructor(
    message: string,
    retryAfterMs?: number,
    piAttempt?: PiAttemptStamp,
    extra?: {
      providerStatus?: number;
      retryable?: boolean;
      followUpFailureAdvance?: PiFollowUpFailureAdvance;
    }
  ) {
    super(message, true, retryAfterMs !== undefined ? { retryAfterMs } : undefined);
    if (piAttempt) this.piAttempt = piAttempt;
    if (extra?.providerStatus !== undefined) this.providerStatus = extra.providerStatus;
    if (extra?.retryable !== undefined) this.retryable = extra.retryable;
    if (extra?.followUpFailureAdvance) this.followUpFailureAdvance = extra.followUpFailureAdvance;
  }
}

/** Park request for one delayed final attempt after 5xx exhaustion (jumi#1289). */
export class PiFinalRetryParkError extends EngineFailedError {
  readonly piAttempt?: PiAttemptStamp;
  readonly providerStatus?: number;
  readonly retryable?: boolean;
  constructor(message: string, opts?: { piAttempt?: PiAttemptStamp; providerStatus?: number; retryable?: boolean }) {
    super(message, false);
    if (opts?.piAttempt) this.piAttempt = opts.piAttempt;
    if (opts?.providerStatus !== undefined) this.providerStatus = opts.providerStatus;
    if (opts?.retryable !== undefined) this.retryable = opts.retryable;
  }
}

/**
 * Route a transient provider failure (a 429 without limit markers, 5xx/529,
 * network/timeout, or a sub-quota-scale retry delay). No role hold and no
 * terminal failure: the same job retries on the existing infra ladder
 * (`infra-retry:`, 2s→60s, `INFRA_MAX_RETRIES`, `INFRA_BUDGET_MS`) with a
 * stated `Retry-After` (up to 60s) as the next-attempt floor. Ladder
 * exhaustion is `terminal` and fails as today: an exhausted bare 429 never
 * becomes a role-wide quota hold without quota markers or a quota-scale
 * stated reset.
 */
export function decidePiTransientRetry(
  prevError: string | null | undefined,
  nowMs: number,
  result: PiAdapterResult,
  reason: string,
  piAttempt?: PiAttemptStamp,
  followUpFailureAdvance?: PiFollowUpFailureAdvance
): PiTransientDecision {
  const peek = decideInfraRetry(effectivePiRetryError(prevError), nowMs);
  if (peek.action === "exhaust") {
    return { action: "terminal" };
  }
  const retryAfterMs = result.retryAfterMs;
  const providerStatus = (result as { providerStatus?: number }).providerStatus;
  const retryable = (result as { retryable?: boolean }).retryable;
  return {
    action: "infra-throw",
    error: new PiInfraRetryError(reason, retryAfterMs, piAttempt, {
      ...(providerStatus !== undefined ? { providerStatus } : {}),
      ...(retryable !== undefined ? { retryable } : {}),
      ...(followUpFailureAdvance ? { followUpFailureAdvance } : {}),
    }),
  };
}

// --- Reviews ---

export interface PiReviewJobOptions {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  /** Review action: followup-body reviews run despite red CI. */
  action?: string;
  /** Durable escalation claim store and review job identity for the admitted bypass. */
  escalationClaims?: import("./review_escalations.ts").EscalationClaimStore;
  reviewJobId?: number;
  config: {
    workdir: string;
    home: string;
    giteaUrl: string;
    giteaToken: string;
    botUsername: string;
    blockingQuestionAuthors?: readonly string[];
    automergeRepos?: readonly string[];
    trustedSenderLogins?: readonly string[];
    opencodeTimeoutMs?: number;
    configRequiredOwners?: readonly string[] | Set<string> | Record<string, string | undefined> | undefined | null;
    /** Explicit required-owner flag for the owner denial; wins over `configRequiredOwners` (allowlist never decides). */
    ownerRequired?: boolean;
    /** Legacy deployment allowlist field; ignored for the required-owner decision. */
    ownerPolicy?: import("./owner_settings.ts").OwnerPolicy;
  };
  api: ReviewApi;
  logger?: (message: string) => void;
  deployment: PiDeployment;
  repoAllowed?: readonly string[];
  baseInstructions?: string;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  /** One-shot process SIGTERM/SIGINT only (never the shared abort signal). */
  processShutdownSignal?: AbortSignal;
  prevError?: string | null;
  /** This attempt resumed a limit-wait park; restore "running" once a model starts. */
  resumedLimitWait?: boolean;
  persist?: PiPersist;
  seams?: PiJobSeams;
  /** Shared-ledger funding-pool holds and ownership fence (jumi#1412). */
  credit?: PiCreditJobHooks;
  ciRelistDelayMs?: number;
  /** Skip the CI gate and review with a no-CI note (the tick sets this after the absent retry budget). */
  assumeNoCi?: boolean;
  /** Durable writer provenance for reviewer routing (unset keeps the ledger-free path). */
  provenance?: ProvenanceStore;
  /** Forge kind for provenance lookups (unset defaults to gitea). */
  forgeKind?: ForgeKind;
  /** Fail-open recorder for per-finding outcomes (wired to the ledger by the tick). */
  recordFindings?: (rows: import("./review_findings.ts").NewReviewFindingRow[]) => Promise<void>;
  /** Durable finding ledger for response attribution (read) and outcome rows (write). */
  findingLedger?: Pick<import("./review_jobs.ts").ReviewJobStore, "listReviewFindings">;
  /** Webhook secret for verifying the previous signed block (absent keeps the text fallback). */
  webhookSecret?: string;
  /** Expected forge identity for the signed block (defaults from giteaUrl/botUsername). */
  forgeIdentity?: string;
  /** Explicit review round override (ticks omit it; Pi counts distinct model publications). */
  reviewRound?: number;
  /** Job id for the signed block (defaults to the head SHA row). */
  jobId?: string;
  /** Durable latch store for the one-round suggestion hold. Unset keeps the per-HOME fallback. */
  skipLatches?: import("./skip_latches.ts").SkipLatchStore;
  /** Deployment auto-merge switch. Unset defaults to on. Drives the suggestion hold. */
  automergeEnabled?: boolean;
  /**
   * Defer on a recognized GitHub limit while reading the owner settings
   * (default on for GitHub); provider final retries opt out to keep the
   * safe owner-denial skip.
   */
  deferOwnerGithubRateLimit?: boolean;
  /** Ledger cancellation check for a visibility-deferred due review. */
  isCancelRequested?: () => Promise<boolean>;
  /** Due-lease ownership/generation/no-result recheck around visibility reads. */
  isDueLeaseCurrent?: () => Promise<boolean>;
  /** Provider final retries keep today's visibility refusal (not deferred). */
  deferGithubVisibility?: boolean;
}

/**
 * Run one review through the Pi session on the Go route and publish the
 * verdict through the parent store. Throws `QuotaWaitError` / auth /
 * provider errors for the tick's existing handling; returns a terminal
 * `ReviewResult` for skips, scope refusals, and denied routes.
 */
export async function runPiReviewJob(opts: PiReviewJobOptions): Promise<ReviewResult> {
  const log = opts.logger ?? (() => undefined);
  const escalationClaims = escalationClaimsFrom(opts.escalationClaims, opts.findingLedger, opts.credit?.ledger);
  const parsedJobId = /^(?:row-)?(\d+)$/.exec(String(opts.jobId ?? "").trim());
  const reviewJobId = opts.reviewJobId ?? (parsedJobId?.[1] ? Number(parsedJobId[1]) : undefined);
  const persist = opts.persist ?? (async () => undefined);
  const persistPi = async (result: PersistReviewResult): Promise<void> => {
    await persist({ ...result, harnessMode: "pi" });
  };
  const preparedPr = await prepareReviewPrVisibility(opts, persistPi);
  if (preparedPr.status === "skipped") return { status: "skipped", reason: preparedPr.reason };
  const pr = preparedPr.pr;
  const early = skipReasonForPR(pr) ?? skipReasonForHeadChange(pr, opts.headSha);
  if (early) {
    log(`${opts.owner}/${opts.repo}#${opts.prNumber} skipped: ${early}`);
    await persistPi({ kind: "skip", reason: early });
    return { status: "skipped", reason: early };
  }
  if (preparedPr.revalidated !== true && !(await pullAuthorCanPush(opts.api, opts.owner, opts.repo, pr))) {
    log(`${opts.owner}/${opts.repo}#${opts.prNumber} skipped: ${PR_AUTHOR_CANNOT_PUSH}`);
    await persistPi({ kind: "skip", reason: PR_AUTHOR_CANNOT_PUSH });
    return { status: "skipped", reason: PR_AUTHOR_CANNOT_PUSH };
  }
  // Owner file denies before any runner starts (absent/empty chain too).
  // Head candidate first, then the default-branch state; never the head as
  // policy. Failure status names the owner file, no runner runs, and no
  // earlier green verdict is carried.
  {
    const { resolveOwnerReviewDenial } = await import("./owner_denial.ts");
    const ownerDenied = await resolveOwnerReviewDenial(
      opts.api,
      opts.owner,
      opts.repo,
      opts.prNumber,
      opts.headSha,
      log,
      opts.config.configRequiredOwners,
      opts.config,
      opts.forgeKind === "github" && opts.deferOwnerGithubRateLimit !== false
        ? { deferGithubRateLimit: true }
        : undefined
    );
    if (ownerDenied) {
      await persistPi({ kind: "skip", reason: ownerDenied });
      try {
        await opts.api.createCommitStatus(opts.owner, opts.repo, opts.headSha, {
          state: "failure",
          context: "jumi/opencode-review",
          description: ownerDenied.slice(0, 140),
          target_url: (pr as unknown as { html_url?: string }).html_url,
        });
      } catch (err) {
        log(`owner status publish failed for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`);
      }
      return { status: "skipped", reason: ownerDenied };
    }
  }
  // Merge-conflict deferral (jumi#1099): a confirmed conflict skips the Pi
  // session even when CI is green or the no-CI fallback would otherwise run.
  if (pr.mergeable === false) {
    const { MERGE_CONFLICT_WAIT_REASON } = await import("./review_conflict.ts");
    log(`${opts.owner}/${opts.repo}#${opts.prNumber} skipped: ${MERGE_CONFLICT_WAIT_REASON}`);
    await persistPi({ kind: "skip", reason: MERGE_CONFLICT_WAIT_REASON });
    return { status: "skipped", reason: MERGE_CONFLICT_WAIT_REASON };
  }
  // Route chain and data scope gate before any CI wait or session: known
  // private/non-public visibility proceeds only when a route in the chain the
  // hop receives admits private scope; unreadable GitHub visibility defers the
  // same row (no provider request, no terminal denial) until its bounded read
  // sequence resolves or exhausts.
  // Order-first routing (jumi#1331): with the toggle on, ordering sees the
  // whole eligible allowlist, then the ordered result is capped at
  // `PI_HOP_MAX_ROUTES`. Routing off keeps the pre-capped chain directly.
  // Repository allowed_runners narrows every attempt, retry and hop from the
  // merged default branch only (never the PR head); invalid/empty fails closed.
  const repoRoutes = await resolvePiRepoRoutes({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    deploymentAllowlist: opts.deployment.allowlist,
    ...(opts.repoAllowed !== undefined ? { repoAllowed: opts.repoAllowed } : {}),
    diagBase: { review: `${opts.owner}/${opts.repo}#${opts.prNumber}`, head: opts.headSha },
    log,
    // No catch around the status: the skip is already persisted, so a
    // publish failure propagates and the tick retries the notice instead
    // of settling skipped with no failure status on the PR.
    publish: async (reason) => {
      await persistPi({ kind: "skip", reason });
      await opts.api.createCommitStatus(opts.owner, opts.repo, opts.headSha, {
        state: "failure",
        context: "jumi/opencode-review",
        description: piRouteStatusDescription(reason),
        target_url: (pr as unknown as { html_url?: string }).html_url,
      });
    },
  });
  if (repoRoutes.failedClosed) return { status: "skipped", reason: repoRoutes.reason };
  const repoAllowed = repoRoutes.repoAllowed;
  const piReviewRoutingEnabled = opts.deployment.writerReviewRouting === true;
  const names = piReviewRoutingEnabled
    ? piEligibleRoutesForJob(opts.deployment, repoAllowed)
    : piChainForJob(opts.deployment, repoAllowed);
  if (names.length === 0) {
    const reason = "pi refused: no Pi route is allowlisted for this job";
    await persistPi({ kind: "error", error: reason });
    return { status: "skipped", reason };
  }
  const piReviewSelection = await resolvePiReviewRoutesForJob({
    enabled: piReviewRoutingEnabled,
    names,
    catalog: opts.deployment.catalog,
    provenance: opts.provenance,
    forge: opts.forgeKind ?? "gitea",
    owner: opts.owner,
    repo: opts.repo,
    prNumber: opts.prNumber,
    headSha: opts.headSha,
    branch: pr.head.ref,
    log,
  });
  const piReviewRoutes = piReviewSelection.routes;
  const piReviewWriters = piReviewSelection.writerFamilies;
  const firstRoute = checkPiHandoff(
    (piReviewRoutes[0] ?? names[0])!,
    opts.deployment.catalog,
    opts.deployment.allowlist,
    {
      ...(repoAllowed !== undefined ? { repoAllowed } : {}),
    }
  );
  const visibilityGate = await gatePiVisibility(
    { ...opts, repoAllowed },
    piReviewRoutes,
    firstRoute,
    "review",
    persistPi
  );
  if (visibilityGate.status === "skipped") return { status: "skipped", reason: visibilityGate.reason };
  const { scope } = visibilityGate;
  // Draft / WIP gate mirrors the legacy review dispatch: a draft reviews
  // only when the default branch opts in via `review_drafts`. Fail-open to
  // today's skip so an unreadable file never reviews a draft by accident.
  const draftsEnabled = repoRoutes.load.state === "valid" ? isReviewDraftsEnabled(repoRoutes.load) : false;
  const draftSkip = skipReasonForDraft(pr, draftsEnabled);
  if (draftSkip) {
    log(`${opts.owner}/${opts.repo}#${opts.prNumber} skipped: ${draftSkip}`);
    await persistPi({ kind: "skip", reason: draftSkip });
    return { status: "skipped", reason: draftSkip };
  }

  // CI gate mirrors the legacy review dispatch: failing or pending CI skips
  // before any session runs. The lookup-failed and absent markers flow back
  // to the tick, whose settle paths never spawn a legacy runner.
  let noCiNote: string | undefined;
  let escalationBypassCheck: string | undefined;
  let ciChecks: CiCheckSummary[] | undefined;
  let ciPendingOptional: readonly string[] | undefined;
  let headFailedCheckNames: string[] = [];
  {
    let ciGateWait: CiGateWait = "required";
    let ciGateRequiredContexts: readonly string[] | undefined;
    try {
      const gate = await resolveCiGate(opts.api, {
        owner: opts.owner,
        repo: opts.repo,
        prNumber: opts.prNumber,
        baseBranch: pr.base.ref,
        log,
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
            api: opts.api,
            owner: opts.owner,
            repo: opts.repo,
            prNumber: opts.prNumber,
            home: opts.config.home,
            ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
            ...(opts.ciRelistDelayMs !== undefined ? { ciRelistDelayMs: opts.ciRelistDelayMs } : {}),
            baseBranch: pr.base.ref,
            ...(ciGateRequiredContexts ? { requiredContexts: ciGateRequiredContexts } : {}),
            ...(ciGateWait !== "required" ? { wait: ciGateWait } : {}),
            ...(relist === false ? { relist: false as const } : {}),
          },
          opts.headSha,
          log
        );
        if (ci.checks.length > 0) ciChecks = ci.checks;
        if (ci.pendingOptional.length > 0) ciPendingOptional = ci.pendingOptional;
        headFailedCheckNames = ci.failed.map((check) => check.name);
        return reviewSkipReasonForCi(ci, ciGateWait);
      } catch (err) {
        if (isAbortError(err) || opts.abortSignal?.aborted) throw err;
        log(`CI inspect failed for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`);
        return CI_LOOKUP_FAILED_REASON;
      }
    };
    if (!opts.assumeNoCi) {
      const ciSkip = await inspectHeadCi();
      if (ciSkip) {
        // Fail closed: only this review row's own admitted claim, matched by
        // repository, pull, head and check while that check fails live, may
        // bypass. A coverage read error retries without consuming the row.
        let bypass: Awaited<ReturnType<typeof bypassCiFailedForReviewIfEscalated>>;
        try {
          bypass = await bypassCiFailedForReviewIfEscalated({
            escalationClaims,
            reviewJobId,
            owner: opts.owner,
            repo: opts.repo,
            prNumber: opts.prNumber,
            headSha: opts.headSha,
            failedNames: headFailedCheckNames,
            action: opts.action,
            skipReason: ciSkip,
          });
        } catch (err) {
          log(`escalation coverage read failed for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`);
          return { status: "skipped", reason: CI_LOOKUP_FAILED_REASON };
        }
        if (bypass) {
          noCiNote = bypass.note;
          escalationBypassCheck = bypass.check;
          log(`${opts.owner}/${opts.repo}#${opts.prNumber} body-only review runs despite: ${ciSkip}`);
        } else {
          if (ciSkip !== CI_ABSENT_REASON && ciSkip !== CI_LOOKUP_FAILED_REASON) {
            log(`${opts.owner}/${opts.repo}#${opts.prNumber} skipped: ${ciSkip}`);
            await persistPi({ kind: "skip", reason: ciSkip });
          }
          return { status: "skipped", reason: ciSkip };
        }
      }
    } else {
      const ciSkip = await inspectHeadCi(false);
      if (ciSkip && ciSkip !== CI_ABSENT_REASON) {
        if (ciSkip !== CI_LOOKUP_FAILED_REASON) {
          log(`${opts.owner}/${opts.repo}#${opts.prNumber} skipped: ${ciSkip}`);
          await persistPi({ kind: "skip", reason: ciSkip });
        }
        return { status: "skipped", reason: ciSkip };
      }
      if (ciSkip === CI_ABSENT_REASON) noCiNote = CI_ABSENT_NOTE;
    }
  }

  const piCredit = piCreditRuntimeForJob(opts.credit, "review", log, () => nowMsOf(opts.seams), opts.prevError);
  await precheckPiCreditRoutes(piCredit, piReviewRoutes, opts.deployment, repoAllowed, scope);
  const ownWorkspace = opts.seams?.workdirForReview === undefined;
  const workspace =
    opts.seams?.workdirForReview ??
    (await createReviewWorkspace(opts.config.workdir, {
      delivery: "",
      owner: opts.owner,
      repo: opts.repo,
      prNumber: opts.prNumber,
      action: "synchronize",
      headSha: opts.headSha,
      receivedAt: new Date().toISOString(),
    }));
  try {
    if (ownWorkspace) {
      const auth = await gitAuthResolverFor(
        { giteaUrl: opts.config.giteaUrl, giteaToken: opts.config.giteaToken, botUsername: opts.config.botUsername },
        opts.api,
        { owner: opts.owner, repo: opts.repo }
      )();
      const repoInfo = await opts.api.getRepo(opts.owner, opts.repo);
      await checkoutPullRequestWorkspace({
        workdir: workspace,
        repo: repoInfo,
        pr,
        giteaUrl: opts.config.giteaUrl,
        username: auth.username,
        token: auth.token,
        logger: log,
        ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
      });
    }
    const files = await opts.api.getPRFiles(opts.owner, opts.repo, opts.prNumber);
    const publishedCarry = await tryPublishPiCarry({
      api: opts.api,
      owner: opts.owner,
      repo: opts.repo,
      prNumber: opts.prNumber,
      headSha: opts.headSha,
      targetBranch: pr.base.ref,
      targetTipSha: pr.base.sha,
      pullFiles: files,
      workspace,
      ci: {
        hasChecks: (ciChecks?.length ?? 0) > 0,
        hasFailed: headFailedCheckNames.length > 0,
        hasNoCiNote: noCiNote !== undefined,
        hasEscalationBypass: escalationBypassCheck !== undefined,
      },
      botUsername: opts.config.botUsername,
      giteaUrl: opts.config.giteaUrl,
      ...(opts.webhookSecret ? { webhookSecret: opts.webhookSecret } : {}),
      ...(opts.forgeIdentity ? { forgeIdentity: opts.forgeIdentity } : {}),
      ...(opts.config.blockingQuestionAuthors ? { blockingQuestionAuthors: opts.config.blockingQuestionAuthors } : {}),
      ...(opts.config.automergeRepos ? { automergeRepos: opts.config.automergeRepos } : {}),
      ...(opts.automergeEnabled !== undefined ? { automergeEnabled: opts.automergeEnabled } : {}),
      ...(opts.config.trustedSenderLogins ? { trustedSenderLogins: opts.config.trustedSenderLogins } : {}),
      ...(opts.skipLatches ? { skipLatches: opts.skipLatches } : {}),
      ...(escalationClaims ? { escalationClaims } : {}),
      ...(escalationClaims && reviewJobId != null ? { reviewJobId } : {}),
      ...(ciChecks ? { ciChecks } : {}),
      ...(ciPendingOptional && ciPendingOptional.length > 0 ? { ciPendingOptional } : {}),
      ...(opts.forgeKind ? { forgeKind: opts.forgeKind } : {}),
      home: opts.config.home,
      persistMarkdown: (markdown) => persistPi({ kind: "markdown", markdown }),
      log,
    });
    if (publishedCarry) return publishedCarry;
    const { runGit } = await import("./workspace.ts");
    const piGitEnv: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LANG: process.env.LANG,
      LC_ALL: process.env.LC_ALL,
      GIT_TERMINAL_PROMPT: "0",
    };
    const priorContext = await loadPiReviewPriorContext({
      api: opts.api,
      owner: opts.owner,
      repo: opts.repo,
      prNumber: opts.prNumber,
      botUsername: opts.config.botUsername,
      currentHeadSha: opts.headSha,
      prFilenames: files.map((file) => file.filename),
      git: runGit,
      cwd: workspace,
      env: piGitEnv,
      ...(opts.webhookSecret ? { webhookSecret: opts.webhookSecret } : {}),
      ...(opts.forgeIdentity ? { forgeIdentity: opts.forgeIdentity } : {}),
      giteaUrl: opts.config.giteaUrl,
      ...(opts.findingLedger ? { findingLedger: opts.findingLedger } : {}),
      forgeKind: opts.forgeKind ?? "gitea",
      log,
    });
    const piReviewRound = opts.reviewRound ?? priorContext.reviewRound;
    // Hunk evidence for the verdict stores (jumi#1346): Gitea's files API
    // has no `patch` field and GitHub's is optional, so a listed eligible
    // file without a usable forge patch gets bounded parent-side hunks from
    // the pinned PR comparison. This feeds finding validation only: the
    // prompt, carry, `changedFiles`/`touchedFiles` publication inputs and
    // the forge's changed-file list stay unchanged. Missing evidence for one
    // file (empty diff, comparison failure, exception) leaves only that
    // file without inferred locations; no retry and no saved state.
    const verdictFiles = await fillMissingVerdictPatches({
      git: runGit,
      cwd: workspace,
      env: piGitEnv,
      changedFiles: files,
      log,
    });
    // Route isolation (jumi#1219): each review route starts from the same
    // parent-supplied context (changed files plus eligible prior evidence:
    // verified keys, worker answers, automatic dispositions) and owns the
    // findings, edits, reviewer dispositions and verdict it produces.
    // A single shared store would let a successor inherit an abandoned
    // route's findings/dispositions/verdict and publish them under its own
    // name, so every hop attempt gets a fresh store and only the terminal
    // successful route's store publishes.
    const piReviewStoreOpts = {
      changedFiles: verdictFiles.map((file) => ({
        filename: file.filename,
        ...(file.patch ? { patch: file.patch } : {}),
      })),
      ...(priorContext.previousFindings.length > 0 ? { previousFindings: priorContext.previousFindings } : {}),
      ...(priorContext.keyedPriors.length > 0 ? { keyedPriors: priorContext.keyedPriors } : {}),
    };
    const piRouteStores = new Map<string, ReviewVerdictStore>();
    const makePiRouteStore = (): ReviewVerdictStore => new ReviewVerdictStore({ ...piReviewStoreOpts });
    let baseInstructions = opts.baseInstructions;
    if (baseInstructions === undefined) {
      try {
        baseInstructions = await loadPiReviewBaseInstructions({
          cwd: workspace,
          baseSha: pr.base.sha,
          files,
          api: opts.api,
          owner: opts.owner,
          repo: opts.repo,
        });
      } catch (err) {
        log(`pi base instructions unreadable for ${opts.owner}/${opts.repo}: ${errorMessage(err)}`);
      }
    }
    const lease = {
      isLeaseHeld: async () => true,
      isCancelled: async () => opts.abortSignal?.aborted ?? false,
      isWorktreeSafe: async () => true,
    };
    // Parent-built working-issue scope (jumi#1233): once per job after
    // skip/carry, before the route loop. Reuses the PR comment list already
    // read for priors, fetches at most one issue body, and reuses the
    // identical input on route handoff.
    let piScopeAddition = "";
    try {
      const scopeResult = await loadPiReviewScope({
        api: opts.api,
        owner: opts.owner,
        repo: opts.repo,
        prNumber: opts.prNumber,
        pr,
        forgeKind: opts.forgeKind ?? "gitea",
        botUsername: opts.config.botUsername,
        ...(opts.config.trustedSenderLogins ? { deployerTrusted: opts.config.trustedSenderLogins } : {}),
        prComments: priorContext.prComments ?? [],
        log,
      });
      piScopeAddition = scopeResult.addition;
    } catch (err) {
      log(`pi scope unavailable for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`);
      piScopeAddition = "";
    }
    // Every route the hop tries receives this one prompt, so the inspected
    // checks (already read above for the CI gate) ride the first attempt
    // and any fallback attempt alike, with no extra forge read or log text.
    const piReviewUserPrompt = `${piReviewPrompt(
      pr,
      opts.headSha,
      files,
      noCiNote,
      ciResultsForPrompt(opts.headSha, ciChecks, ciPendingOptional),
      priorContext.recentChangesSummary
    )}${piScopeAddition}`;
    const role: PiAttemptRole = "review";
    const creditObservations: PiJobCreditExhaustedObservation[] = [];
    // Skill packs load once, lazily, at the first eligible route's admission
    // (after skips and carry, before the model-run check records a start),
    // and the verified snapshot rides every route handoff in this attempt.
    const skillPackGate = piSkillPackGate({
      file: opts.deployment.skillPacksFile,
      owner: opts.owner,
      repo: opts.repo,
      role: "review",
      forbiddenRoots: [workspace, opts.config.workdir, opts.config.home, process.env.HOME ?? ""],
      save: persistPi,
      log,
    });
    let piLimitWaitRunningPosted = false;
    const hop = await runPiHop({
      routes: piReviewRoutes.length === 1 ? [piReviewRoutes[0]!] : [piReviewRoutes[0]!, piReviewRoutes[1]!],
      catalog: opts.deployment.catalog,
      deploymentAllowlist: opts.deployment.allowlist,
      ...(repoAllowed !== undefined ? { repoAllowed } : {}),
      scope,
      role,
      lease,
      admitAttempt: async () => {
        await skillPackGate.ensure();
        await beforeModelRun();
        // A review resumed from a limit wait has no running status yet:
        // restore ordinary pending now that a model actually starts. A
        // refused admission throws above and never reaches this. An
        // arm-backed resume is posted solely by the armed callback
        // inside beforeModelRun (confirm-before-post); an independent
        // post here could strand a later cancel. Direct marker-only
        // calls keep this forge-only restore.
        if (
          piLimitWaitRunningPosted !== true &&
          opts.resumedLimitWait !== true &&
          parseLimitWaitMarker(opts.prevError)
        ) {
          piLimitWaitRunningPosted = true;
          await postReviewRunningAfterLimitWait({
            api: opts.api,
            owner: opts.owner,
            repo: opts.repo,
            headSha: opts.headSha,
            targetUrl: (pr as unknown as { html_url?: string }).html_url,
            logger: log,
          });
        }
      },
      ...piCreditHopCallbacks(piCredit),
      invoke: async (route, ctx) => {
        const deps = await depsForRoute(route, ctx.sessionId, opts.seams);
        // Fresh verdict store per route attempt: the abandoned route's
        // findings, dispositions and verdict never carry into the successor.
        const routeStore = makePiRouteStore();
        piRouteStores.set(ctx.sessionId, routeStore);
        // The attempt carries the provider outcome (last assistant
        // stop/error plus the final captured model response); no
        // process-wide fetch sniffing. The attempt's own destinations spy
        // stays in force inside for the ambient-destination check.
        const result = await runPiReviewAttempt({
          workdir: workspace,
          ...(baseInstructions ? { baseInstructions } : {}),
          prompt: piReviewUserPrompt,
          store: routeStore,
          modelRuntime: deps.modelRuntime,
          model: deps.model,
          allowedFetchHosts: deps.allowedFetchHosts,
          sandboxProbe: sandboxProbeOf(opts.seams),
          ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
          timeoutMs: opts.timeoutMs ?? opts.config.opencodeTimeoutMs ?? 15 * 60 * 1000,
          logger: log,
          routeName: route.name,
          ...(opts.seams?.promptTimer ? { promptTimer: opts.seams.promptTimer } : {}),
          ...(route.effort ? { thinkingLevel: route.effort } : {}),
          ...(skillPackGate.packs().length > 0 ? { skillPacks: skillPackGate.packs() } : {}),
        });
        const adapterResult = piSessionToAdapterResult(
          result.status,
          result.reason,
          "pi review session finished",
          result.provider,
          result.timedOut ? { timedOut: true, timeoutMs: result.timeoutMs } : undefined,
          () => nowMsOf(opts.seams)
        );
        logPiClaudeRefusal(log, route, adapterResult);
        notePiCreditExhausted(creditObservations, opts.seams, log, role, route, piCreditReasonOf(adapterResult));
        return adapterResult;
      },
    }).catch((err) => skillPackGate.fail(err));

    throwIfPiShutdownInterrupted({ ...opts, kind: "review" });
    if (hop.status === "deferred") throw piCredit.deferredErrorFromHop(hop);

    if (hop.status === "ok" && hop.route && hop.stamp) {
      // Only the terminal successful route's own complete verdict may
      // publish. Abandoned routes' stores are never consulted, so their
      // findings, dispositions and verdicts cannot leak into the saved or
      // published review.
      const terminalAttempt =
        [...hop.attempts].reverse().find((attempt) => attempt.route === hop.route!.name) ?? hop.attempts.at(-1);
      const terminalStore =
        (terminalAttempt ? piRouteStores.get(terminalAttempt.sessionId) : undefined) ?? makePiRouteStore();
      if (!terminalStore.hasVerdict()) {
        const reason = PI_HARNESS_NO_VERDICT;
        await persistPi({ kind: "error", error: reason, piAttempt: hop.stamp });
        throw new EngineFailedError(`pi review ${reason.toLowerCase()}`, false);
      }
      const record = terminalStore.toRecord();
      const piSameFamilyDisclosure = piReviewDisclosureDecision({
        enabled: opts.deployment.writerReviewRouting === true,
        routeName: hop.route.name,
        catalog: opts.deployment.catalog,
        writerFamilies: piReviewWriters,
      });
      const piMarkdown = disclosePiReviewVerdict({
        enabled: opts.deployment.writerReviewRouting === true,
        markdown: terminalStore.toMarkdown(),
        routeName: hop.route.name,
        catalog: opts.deployment.catalog,
        writerFamilies: piReviewWriters,
        log,
      });
      // The parent-prepended escalation note travels inside the published
      // and persisted markdown (like the legacy `gated` markdown) so a
      // reclaimed Pi review stays under the same bypass enforcement via
      // the markdown fallback when the explicit flag is gone.
      const piMarkdownWithNote =
        noCiNote && !piMarkdown.includes(noCiNote) ? `${noCiNote}\n\n${piMarkdown}` : piMarkdown;
      const { resolvePublishMeta } = await import("./review_meta.ts");
      const { resolveFindingWriterRunner } = await import("./review_findings_publish.ts");
      // Exact-text record only when the published markdown is byte-identical
      // to the store output (same rule as legacy): any parent note or
      // disclosure suppresses the signed typed block rather than signing
      // text the store did not produce.
      const piExactRecord = piMarkdownWithNote === terminalStore.toMarkdown() ? record : undefined;
      const piWriterRunner = await resolveFindingWriterRunner(
        {
          provenance: opts.provenance,
          forgeKind: opts.forgeKind ?? "gitea",
          owner: opts.owner,
          repo: opts.repo,
          prNumber: opts.prNumber,
        },
        opts.headSha,
        pr.head.ref
      ).catch(() => null);
      const piRunner = `pi:${hop.route.name}`;
      // The saved-outcome snapshot covers Pi recovery on both forges
      // (jumi#1382, jumi#1384): the posted-status decision — including a
      // one-round suggestion hold or a maintainer-question hold — is
      // persisted before the first forge write, so a lost response,
      // restart or reclaim replays that exact decision instead of
      // re-deriving it from a latch the first attempt already consumed.
      let piPublication: Awaited<ReturnType<typeof buildPiReviewPublication>> | undefined;
      piPublication = await buildPiReviewPublication({
        api: opts.api,
        owner: opts.owner,
        repo: opts.repo,
        prNumber: opts.prNumber,
        botUsername: opts.config.botUsername,
        pullRequest: pr,
        automergeEnabled: opts.automergeEnabled,
        skipLatches: opts.skipLatches,
        ...(pr.user?.login !== undefined ? { prAuthor: pr.user.login } : {}),
        markdown: piMarkdownWithNote,
        runner: piRunner,
        files,
        sameFamilyDisclosure: piSameFamilyDisclosure,
        previousFindings: priorContext.previousFindings,
        reviewRound: piReviewRound,
        ...(escalationBypassCheck ? { escalationBypassCheck } : {}),
        ...(opts.config.blockingQuestionAuthors
          ? { blockingQuestionAuthors: opts.config.blockingQuestionAuthors }
          : {}),
        ...(opts.config.trustedSenderLogins ? { trustedSenderLogins: opts.config.trustedSenderLogins } : {}),
        log,
      }).catch((err) => {
        log(`pi review outcome unavailable: ${errorMessage(err)}`);
        return undefined;
      });
      throwIfPiShutdownInterrupted({ ...opts, kind: "review" });
      // Durable accepted outcome under current ownership before any verdict
      // write: recovery reuses this exact markdown/runner/record instead of
      // re-running inference. The persist must precede publication so an
      // interrupted POST still leaves a recoverable row.
      await persistPi({
        kind: "markdown",
        markdown: piMarkdownWithNote,
        runner: piRunner,
        ...(piExactRecord ? { record: piExactRecord } : { record }),
        piAttempt: hop.stamp,
        ...(piPublication?.outcome ? { recoveryOutcome: piPublication.outcome } : {}),
      });
      const piReviewRowId = (() => {
        const raw = opts.jobId != null ? String(opts.jobId) : "";
        const match = /^(?:row-)?(\d+)$/.exec(raw.trim());
        return match?.[1] ? match[1] : undefined;
      })();
      const published = await publishReviewResult({
        api: opts.api,
        owner: opts.owner,
        repo: opts.repo,
        prNumber: opts.prNumber,
        expectedHeadSha: opts.headSha,
        botUsername: opts.config.botUsername,
        ...(opts.config.blockingQuestionAuthors
          ? { blockingQuestionAuthors: opts.config.blockingQuestionAuthors }
          : {}),
        ...(opts.config.automergeRepos ? { automergeRepos: opts.config.automergeRepos } : {}),
        ...(opts.automergeEnabled !== undefined ? { automergeEnabled: opts.automergeEnabled } : {}),
        ...(opts.config.trustedSenderLogins ? { trustedSenderLogins: opts.config.trustedSenderLogins } : {}),
        resultMarkdown: piMarkdownWithNote,
        resultRunner: piRunner,
        ...(piPublication ? { publishPolicy: piPublication.policy } : {}),
        // Publish the snapshot just persisted above, not a live re-read: the
        // posted status must be the saved outcome recovery will expect.
        ...(piPublication?.outcome ? { savedOutcome: piPublication.outcome } : {}),
        ...(piPublication?.singleFilePath !== undefined ? { singleFilePath: piPublication.singleFilePath } : {}),
        sameFamilyDisclosure: piSameFamilyDisclosure,
        previousFindings: priorContext.previousFindings,
        reviewRound: piReviewRound,
        ...(opts.recordFindings ? { recordFindings: opts.recordFindings } : {}),
        changedFiles: files.map((file) => ({ filename: file.filename })),
        touchedFiles: files.map((file) => ({ filename: file.filename, ...(file.patch ? { patch: file.patch } : {}) })),
        ...(piWriterRunner ? { writerRunner: piWriterRunner } : {}),
        meta: resolvePublishMeta({
          meta: {
            ...(opts.webhookSecret ? { webhookSecret: opts.webhookSecret } : {}),
            giteaUrl: opts.config.giteaUrl,
            ...(opts.forgeIdentity ? { forgeIdentity: opts.forgeIdentity } : {}),
            jobId: opts.jobId ?? `pi-${opts.owner}/${opts.repo}#${opts.prNumber}-${opts.headSha.slice(0, 8)}`,
          },
          ...(opts.config.giteaUrl ? { giteaUrl: opts.config.giteaUrl } : {}),
          ...(piExactRecord ? { record: piExactRecord, exactText: true as const } : { exactText: false as const }),
        }),
        ...(ciChecks ? { ciChecks, ciHeadSha: opts.headSha } : {}),
        ...(ciPendingOptional && ciPendingOptional.length > 0 ? { ciPendingOptional } : {}),
        ...(escalationBypassCheck ? { escalationBypassCheck } : {}),
        escalationRevokeLatches: skipLatchesFor({ home: opts.config.home }),
        ...(opts.skipLatches ? { skipLatches: opts.skipLatches } : {}),
        ...(escalationClaims ? { escalationClaims } : {}),
        ...(escalationClaims && reviewJobId != null ? { reviewJobId } : {}),
        home: opts.config.home,
        // Pi Gitea idempotency: an ambiguous review POST must not fall back
        // to a sticky comment; recovery finishes only missing effects.
        strictReviewFallback: true,
        ...(piReviewRowId != null ? { reviewRowId: piReviewRowId } : {}),
        logger: log,
      });
      return published;
    }

    const stamp =
      hop.stamp ??
      buildPiAttemptStamp({
        route: firstRoute,
        role,
        outcome: hop.status === "refused" ? "denied" : "provider-failure",
      });
    const timeoutMessage = piReviewTimeoutHopMessage(hop);
    const reason =
      hop.status === "refused"
        ? `pi refused: ${hop.reason ?? "route denied"}`
        : (timeoutMessage ?? `pi review failed: ${hop.result?.message ?? hop.reason ?? "provider failure"}`);
    if (hop.status === "refused") {
      log(reason);
      await persistPi({ kind: "error", error: reason, piAttempt: stamp });
      return { status: "skipped", reason };
    }
    if (timeoutMessage !== undefined) {
      // Direct local timer expiry is terminal: no hop, quota hold, retry, or
      // partial verdict publication.
      return persistAndThrowPiReviewTimeout({ reason: timeoutMessage, stamp, persist: persistPi, log });
    }
    const failedKind = hop.result?.kind ?? "provider-failure";
    if (failedKind === "quota") {
      if (isClaudeSubscriptionLimitResult(hop.result)) {
        throw claudeSubscriptionLimitWaitError({
          result: hop.result,
          ...(hop.quotaResetAtMs !== undefined ? { hopResetAtMs: hop.quotaResetAtMs } : {}),
          nowMs: nowMsOf(opts.seams),
          piAttempt: stamp,
        });
      }
      // No saveResult: the tick carries the stamp into `requeueInfra`, and a
      // persisted result would block the requeue.
      const decision = piQuotaDecision(
        opts.prevError ?? null,
        nowMsOf(opts.seams),
        hop.quotaResetAtMs,
        stamp,
        creditObservations
      );
      if (decision.action === "exhaust") {
        await persistPi({ kind: "error", error: reason, piAttempt: stamp });
        return { status: "skipped", reason: decision.reason };
      }
      throw decision.error;
    }
    if (failedKind === "provider-failure" && hop.result?.retryable) {
      // Transient provider failure: same job on the infra ladder, no role
      // hold, including at ladder exhaustion (terminal there).
      // No saveResult before the throw: the tick carries the stamp into
      // `requeueInfra`, and a persisted result would block the requeue.
      const transient = decidePiTransientRetry(opts.prevError ?? null, nowMsOf(opts.seams), hop.result, reason, stamp);
      if (transient.action === "infra-throw") throw transient.error;
      // Ordinary ladder exhausted. Qualifying GitHub Pi Go/Spark 5xx parks
      // one delayed final attempt; other classes keep the terminal failure.
      {
        const providerStatus = (hop.result as { providerStatus?: number } | undefined)?.providerStatus;
        const { shouldParkFinalRetry } = await import("./pi_final_retry.ts");
        if (
          shouldParkFinalRetry({
            forgeKind: opts.forgeKind ?? "gitea",
            harnessMode: "pi",
            kind: "review",
            hasResultMarkdown: false,
            providerStatus: providerStatus ?? null,
            retryable: hop.result?.retryable ?? false,
            stamp,
          })
        ) {
          throw new PiFinalRetryParkError(reason, {
            piAttempt: stamp,
            ...(providerStatus !== undefined ? { providerStatus } : {}),
            retryable: true,
          });
        }
      }
      log(`pi review retry exhausted ${opts.owner}/${opts.repo}#${opts.prNumber}@${opts.headSha}: ${reason}`);
    }
    await persistPi({ kind: "error", error: reason, piAttempt: stamp });
    throw new EngineFailedError(reason, false);
  } finally {
    if (ownWorkspace) await removeReviewWorkspace(workspace).catch(() => undefined);
  }
}

// --- Workers ---

type PiWorkerJobKind = "implement" | "follow-up" | "conflict";

export interface PiWorkerJobOptions {
  kind: PiWorkerJobKind;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber?: number;
  headSha?: string;
  title?: string;
  body?: string;
  defaultBranch?: string;
  cloneUrl?: string;
  /** Follow-up wake cause; feeds the trigger section of the feedback markdown. */
  trigger?: {
    event?: string;
    commentId?: number;
    reviewId?: number;
    sender?: string;
    body?: string;
  };
  config: {
    workdir: string;
    home: string;
    giteaUrl: string;
    giteaToken: string;
    botUsername: string;
    opencodeTimeoutMs?: number;
    /** Owners that must have a readable `<owner>/jumi-config` `.jumi.yml`. Unset means none. */
    configRequiredOwners?: readonly string[] | Set<string> | Record<string, string | undefined> | undefined | null;
    /** Explicit required-owner flag for the owner denial; wins over `configRequiredOwners` (allowlist never decides). */
    ownerRequired?: boolean;
    /** Legacy deployment allowlist field; ignored for the required-owner decision. */
    ownerPolicy?: import("./owner_settings.ts").OwnerPolicy;
  };
  api: IssueApi;
  logger?: (message: string) => void;
  deployment: PiDeployment;
  repoAllowed?: readonly string[];
  baseInstructions?: string;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  /** One-shot process SIGTERM/SIGINT only (never the shared abort signal). */
  processShutdownSignal?: AbortSignal;
  prevError?: string | null;
  save?: PiSave;
  seams?: PiJobSeams;
  /** Deployment allowlist for forge-native auto-merge (mirrors legacy implement). Unset allows every repo. */
  automergeRepos?: readonly string[];
  /** Global auto-merge kill switch (default on). Off never schedules. */
  automergeEnabled?: boolean;
  /** Deployment trusted senders for the per-PR `automerge` label verdict. */
  trustedSenderLogins?: readonly string[];
  /** Effective follow-up/ignore/blocking policy for the answer-round brief.
   * The worker passes its effective (deployment + owner + repository) values
   * so Pi's feedback snapshot uses the same policy as legacy; unset keeps
   * today's Pi behavior for ordinary follow-ups. */
  maxFollowupRounds?: number | undefined;
  maxConflictRounds?: number | undefined;
  followupIgnoreLogins?: readonly string[] | undefined;
  blockingQuestionAuthors?: readonly string[] | undefined;
  ignoreConflictsLabel?: string | undefined;
  /** Forge kind for auto-merge (Gitea merge style vs GitHub auto-merge). Unset defaults to `gitea`. */
  forgeKind?: ForgeKind;
  /** Strict-refresh follow-up: excluded from ordinary follow-up PR-read deferral (jumi#1445). */
  strictRefresh?: boolean;
  /** Merge-only follow-up: excluded from ordinary follow-up PR-read deferral (jumi#1445). */
  mergeOnly?: boolean;
  /** Global verify kill switch (mirrors legacy implement/follow-up). Unset defaults on. */
  verifyEnabled?: boolean;
  /** Deployer maximum for repository `verify` runs. Unset defaults to 10 minutes. */
  verifyTimeoutMaxMs?: number;
  /** Deployer ceiling for repository `verify.attempts`. Unset defaults to 2 resumes. */
  verifyAttemptsMax?: number;
  /** Deployer maximum for repository `setup` runs. Unset defaults to the env maximum. */
  setupTimeoutMaxMs?: number;
  /** Durable writer provenance (unset keeps the ledger-free path). */
  provenance?: ProvenanceStore;
  /** Ledger identity for the provenance intent; required when `provenance` is set. */
  provenanceJob?: PiProvenanceOpts["provenanceJob"];
  /** Finding-response ledger for follow-up pushback (unset keeps the ledger-free path). */
  ledger?: Pick<import("./review_jobs.ts").ReviewJobStore, "recordFindingResponse">;
  /** Shared-ledger funding-pool holds and ownership fence (jumi#1412). */
  credit?: PiCreditJobHooks;
  /**
   * Queue for the same-head followup-body review (escalation plus body-only re-review).
   * Unset keeps the no-op path (tests, local/dev without a ledger). Accepts
   * sync or async enqueue doubles; the return value is ignored.
   */
  reviewQueue?: {
    enqueue(job: ReviewJob): Promise<unknown> | unknown;
  };
  /**
   * Durable latch store for the ordinary GitHub follow-up gate and its
   * handled-marker writes. The worker passes its fenced ledger wrapper so
   * reads see shared Postgres state and writes honor the lease/generation
   * fence. Unset keeps the per-HOME memory fallback (tests, local/dev).
   */
  skipLatches?: import("./skip_latches.ts").SkipLatchStore;
  /** Shared-ledger escalation claims and the current worker lease/generation fence. */
  escalationClaims?: import("./review_escalations.ts").EscalationClaimStore;
  escalationFence?: import("./review_escalations.ts").WorkerEscalationFence;
  /** Router sits for the guarded maintainer-wait clear on hold release. */
  sits?: import("./router_sits.ts").RouterSitStore;
  /** Ledger cancellation check for a visibility-deferred due follow-up. */
  isCancelRequested?: () => Promise<boolean>;
  /** Due-lease ownership/generation/no-result recheck around visibility reads. */
  isDueLeaseCurrent?: () => Promise<boolean>;
  /** Effective GitHub pickup label (`jumi` when unset). */
  pickupLabel?: string;
  /** Durable GitHub first-PR store + lease/generation/pickup binding (jumi#1395); production wires the ledger. */
  firstPrPublications?: PiFirstPrPublicationStore;
  generation?: number;
  /** Validated pickup label from the pre-model settings snapshot; wins over the tick-policy `pickupLabel`. */
  resolvedPickupLabel?: string;
  revalidateLease?: () => Promise<boolean>;
}

/** Pi follow-up feedback with the legacy CI evidence attached. */
interface PiFollowUpFeedback {
  /** Combined prompt markdown: review feedback plus failing-CI section when red. */
  markdown: string;
  /** Raw CI inspection for the red-CI no-changes outcomes below. */
  ci: CiInspection;
  /** Failing-CI markdown staged in JUMI_CI.md (undefined when CI is not red). */
  ciMarkdown: string | undefined;
  /** Whether the legacy auto-rerun gate is on for this head. */
  autoRerunEnabled: boolean;
  snapshot: import("./pr_snapshot.ts").PrSnapshot;
  feedbackCommentIds: number[];
  feedbackReviewIds: number[];
}

/**
 * Build the follow-up feedback markdown with the same snapshot/feedback
 * builders the legacy path stages (buildFollowUpSnapshot +
 * buildFeedbackMarkdown) plus the same failing-CI markdown the legacy path
 * stages in JUMI_CI.md (buildCiMarkdown + baseForMarkdown, same size
 * limits). Fail-closed like legacy: a snapshot failure rethrows so the tick
 * retries instead of running the session blind with no CI evidence (which
 * would sit as a silent `no-changes` on a red head). Pending or green CI
 * leaves today's behaviour unchanged: no CI section is added.
 */
async function loadPiFollowUpFeedback(
  opts: PiWorkerJobOptions,
  pr: Pull,
  log: (message: string) => void
): Promise<PiFollowUpFeedback> {
  try {
    const defaultBranch = opts.defaultBranch ?? pr.base.ref;
    const trigger =
      opts.trigger &&
      (opts.trigger.event ||
        opts.trigger.sender ||
        opts.trigger.body ||
        opts.trigger.commentId !== undefined ||
        opts.trigger.reviewId !== undefined)
        ? {
            event: opts.trigger.event ?? "comment",
            sender: opts.trigger.sender ?? "",
            ...(opts.trigger.commentId !== undefined ? { commentId: opts.trigger.commentId } : {}),
            ...(opts.trigger.reviewId !== undefined ? { reviewId: opts.trigger.reviewId } : {}),
            ...(opts.trigger.body !== undefined ? { body: opts.trigger.body } : {}),
          }
        : undefined;
    const job = {
      delivery: `pi-follow-up-${opts.owner}/${opts.repo}#${opts.issueNumber}`,
      owner: opts.owner,
      repo: opts.repo,
      issueNumber: opts.issueNumber,
      action: "follow-up",
      title: opts.title ?? "",
      body: opts.body ?? "",
      htmlUrl: pr.html_url,
      issueUpdatedAt: new Date().toISOString(),
      defaultBranch,
      cloneUrl: opts.cloneUrl ?? "",
      receivedAt: new Date().toISOString(),
      mode: "follow-up" as const,
      ...(opts.prNumber !== undefined ? { prNumber: opts.prNumber } : {}),
      headSha: opts.headSha ?? pr.head.sha,
      ...(trigger ? { trigger } : {}),
    };
    const { skipLatchesFor } = await import("./skip_latches.ts");
    const skipLatches = opts.skipLatches ?? skipLatchesFor({ home: opts.config.home });
    const escalationClaims = escalationClaimsFrom(opts.escalationClaims, opts.reviewQueue, opts.ledger);
    const { buildFollowUpSnapshot } = await import("./pr_snapshot.ts");
    const snapshot = await buildFollowUpSnapshot(
      {
        owner: opts.owner,
        repo: opts.repo,
        issueNumber: opts.issueNumber,
        pr,
        job: job as unknown as import("./types.ts").IssueJob,
        botUsername: opts.config.botUsername,
        home: opts.config.home,
        defaultBranch,
        deployment: {
          maxFollowupRounds: opts.maxFollowupRounds ?? 3,
          maxConflictRounds: opts.maxConflictRounds ?? 3,
          configRequiredOwners: opts.config.configRequiredOwners,
          ...(opts.trustedSenderLogins !== undefined ? { trustedSenderLogins: opts.trustedSenderLogins } : {}),
          ...(opts.followupIgnoreLogins !== undefined ? { followupIgnoreLogins: opts.followupIgnoreLogins } : {}),
          ...(opts.blockingQuestionAuthors !== undefined
            ? { blockingQuestionAuthors: opts.blockingQuestionAuthors }
            : {}),
          ...(opts.ignoreConflictsLabel !== undefined ? { ignoreConflictsLabel: opts.ignoreConflictsLabel } : {}),
        },
        skipLatches,
        ...(escalationClaims ? { escalationClaims } : {}),
      },
      { api: opts.api as unknown as never, log }
    );
    const { buildFeedbackMarkdown, briefInlines, unresolvedJumiInlines } = await import("./followup.ts");
    const feedback = buildFeedbackMarkdown({
      pr,
      ...(trigger ? { trigger: trigger as unknown as import("./types.ts").IssueJob["trigger"] } : {}),
      triggerBody: snapshot.pendingTriggerBody,
      comments: snapshot.items.comments,
      inlines: briefInlines(snapshot.items),
      reviews: snapshot.items.reviews,
      ...(snapshot.pendingLastReview ? { lastReview: snapshot.pendingLastReview } : {}),
      currentInlines: unresolvedJumiInlines(snapshot.items),
    });
    const feedbackCommentIds = [...feedback.commentIds];
    const feedbackReviewIds = [...feedback.reviewIds];
    let feedbackMarkdown = feedback.markdown;
    const headFailure = (snapshot as { headSettingsFailure?: string }).headSettingsFailure;
    if (headFailure?.trim()) {
      const { headSettingsFollowUpFeedback } = await import("./repo_settings.ts");
      feedbackMarkdown = `${feedback.markdown.trimEnd()}\n\n## Invalid head settings\n\n${headSettingsFollowUpFeedback(headFailure)}\n`;
    }
    // Same CI evidence the legacy follow-up stages in JUMI_CI.md: failing
    // checks plus log tail with the same size limits. Pending or green CI
    // leaves today's behaviour unchanged. Log-fetch failures already
    // degrade inside `inspectCi` to names/links, so the worker still sees
    // which checks failed and the job never skips on a log error.
    let ciMarkdown: string | undefined;
    if (!snapshot.ci.pending && snapshot.ci.failed.length > 0) {
      ciMarkdown = buildCiMarkdown({
        sha: pr.head.sha,
        checks: snapshot.ci.failed,
        base: baseForMarkdown(snapshot.ci),
      });
    }
    const markdown = ciMarkdown !== undefined ? `${feedbackMarkdown.trimEnd()}\n\n${ciMarkdown}\n` : feedbackMarkdown;
    return {
      markdown,
      ci: snapshot.ci,
      ciMarkdown,
      autoRerunEnabled: isAutoRerunFlakesEnabled(failOpenLoadFromSnapshot(snapshot.settings)),
      snapshot,
      feedbackCommentIds,
      feedbackReviewIds,
    };
  } catch (err) {
    log(
      `pi follow-up feedback unavailable for ${opts.owner}/${opts.repo}#${opts.issueNumber}: ${(err as Error)?.message ?? String(err)}`
    );
    throw err;
  }
}

/**
 * Run one worker intent through the Pi session on the Go route with the
 * parent doing the push and publication. Returns the legacy result shape so
 * the tick settles exactly as in legacy; persists the attempt stamp through
 * `save` before returning or throwing.
 */
export async function runPiWorkerJob(
  opts: PiWorkerJobOptions
): Promise<ImplementResult | FollowUpResult | ConflictResult> {
  const log = opts.logger ?? (() => undefined);
  const save = opts.save ?? (async () => undefined);
  const savePi = async (result: PersistReviewResult): Promise<void> => {
    await save({ ...result, harnessMode: "pi" });
  };
  // A worker note lands where the job started: follow-up and conflict jobs run
  // on their PR, so it belongs there; implement jobs have no PR.
  // Best-effort by default (the pre-existing setup-failure note); a
  // settings denial passes `rethrow` so a failed note propagates and the
  // tick retries it instead of settling skipped with no explanation.
  const publishWorkerNote = async (reason: string, noteOpts?: { rethrow?: boolean }): Promise<void> => {
    const index =
      (opts.kind === "follow-up" || opts.kind === "conflict") && opts.prNumber !== undefined
        ? opts.prNumber
        : undefined;
    const posted = upsertWorkerComment(
      opts.api,
      opts.owner,
      opts.repo,
      opts.issueNumber,
      opts.config.botUsername,
      reason,
      index !== undefined ? { index } : undefined
    );
    if (noteOpts?.rethrow) {
      await posted;
    } else {
      await posted.catch(() => undefined);
    }
  };
  const intent: PiWorkerIntent =
    opts.kind === "implement" ? "implement" : opts.kind === "follow-up" ? "follow-up" : "conflict";
  const role: PiAttemptRole = intent;
  // GitHub first-PR resume (jumi#1395): a durable pushed record retries only
  // publication — before owner-denial comments, gates, checkout or any model
  // work — so a worker loss after the push never reruns implementation.
  if (opts.kind === "implement") {
    const resumed = await resumePiFirstPrPublication(piFirstPrContextOf(opts, savePi, log));
    if (resumed) return resumed;
  }
  // Owner denial precedes the route chain so an absent/empty chain still denies.
  {
    const { resolveOwnerWorkerDenial } = await import("./owner_denial.ts");
    const denied = await resolveOwnerWorkerDenial(
      opts.api as never,
      opts.owner,
      log,
      opts.config.configRequiredOwners,
      opts.config,
      opts.forgeKind === "github" &&
        opts.kind === "follow-up" &&
        opts.prNumber !== undefined &&
        (isVisibilityWaitMarker(opts.prevError) ||
          isGithubRateLimitWaitMarker(opts.prevError) ||
          isPiCreditWaitMarker(opts.prevError))
        ? { deferGithubRateLimit: true }
        : undefined
    );
    if (denied) {
      await upsertWorkerComment(
        opts.api,
        opts.owner,
        opts.repo,
        opts.issueNumber,
        opts.config.botUsername,
        denied
      ).catch(() => undefined);
      await savePi({ kind: "skip", reason: denied });
      return { status: "skipped", reason: denied };
    }
  }

  // First-run native blocker gate (jumi#1206): helper lives in
  // `pi_first_run_gate.ts` for the file-size ratchet.
  if (opts.kind === "implement") {
    const gate = await runPiFirstRunBlockerGate({
      owner: opts.owner,
      repo: opts.repo,
      issueNumber: opts.issueNumber,
      ...(opts.defaultBranch !== undefined ? { defaultBranch: opts.defaultBranch } : {}),
      api: opts.api as IssueApi,
      botUsername: opts.config.botUsername,
      publishSecrets: workerPublishSecrets(opts.config.giteaToken, []),
      log,
      saveSkip: async (reason) => {
        await savePi({ kind: "skip", reason });
      },
    });
    if (gate) return gate;
    await ensureIssueWorkAdmissionForPi({
      prevError: opts.prevError,
      nowMs: () => nowMsOf(opts.seams),
      ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
      logger: log,
      publishSecrets: workerPublishSecrets(opts.config.giteaToken, []),
      saveLookupFailure: async (reason) => {
        await savePi({ kind: "error", error: reason });
      },
    });
  }

  // Bind the first-PR closing policy and pickup label before any model work: a rate-limited or unreadable settings GET waits/retries before implementation instead of leaving an implementation already run without a durable pre-push record.
  // biome-ignore format: compact pre-model closing policy for the file-size ratchet.
  const piFirstPrPolicy = opts.kind === "implement" ? await resolvePiFirstPrClosingKeywordBeforeModel({ ...opts, applicable: isPiFirstPrRecoveryApplicable(opts) }) : undefined;
  let piClosingKeyword = piFirstPrPolicy?.closingKeyword;
  const piResolvedPickupLabel = piFirstPrPolicy?.pickupLabel;

  // Repository allowed_runners narrows every attempt, retry and hop from the
  // merged default branch only (never the PR head); invalid/empty fails closed.
  const repoRoutes = await resolvePiRepoRoutes({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    ...(opts.defaultBranch !== undefined ? { defaultBranch: opts.defaultBranch } : {}),
    deploymentAllowlist: opts.deployment.allowlist,
    ...(opts.repoAllowed !== undefined ? { repoAllowed: opts.repoAllowed } : {}),
    diagBase: { job: `${opts.owner}/${opts.repo}#${opts.issueNumber}` },
    log,
    publish: (reason) => publishWorkerNote(reason, { rethrow: true }),
  });
  if (repoRoutes.failedClosed) {
    await savePi({ kind: "skip", reason: repoRoutes.reason });
    return { status: "skipped", reason: repoRoutes.reason };
  }
  const repoAllowed = repoRoutes.repoAllowed;
  const piWorkerRoutingEnabled = opts.deployment.writerReviewRouting === true;
  const names = piWorkerRoutingEnabled
    ? piEligibleRoutesForJob(opts.deployment, repoAllowed)
    : piChainForJob(opts.deployment, repoAllowed);
  if (names.length === 0) {
    const reason = "pi refused: no Pi route is allowlisted for this job";
    await savePi({ kind: "error", error: reason });
    return { status: "skipped", reason };
  }
  const piWorkerRoutes = await orderPiWorkerRoutesForJob({
    enabled: piWorkerRoutingEnabled,
    names,
    catalog: opts.deployment.catalog,
    kind: opts.kind,
    random: opts.seams?.random,
    prevError: opts.prevError,
    stableKey: `${opts.owner}/${opts.repo}#${opts.issueNumber}:${opts.kind}`,
    provenance: opts.provenance,
    provenanceForge: opts.provenanceJob?.forge ?? opts.forgeKind ?? "gitea",
    owner: opts.owner,
    repo: opts.repo,
    headSha: opts.headSha ?? "",
    log,
  });
  const firstRoute = checkPiHandoff(
    (piWorkerRoutes[0] ?? names[0])!,
    opts.deployment.catalog,
    opts.deployment.allowlist,
    {
      ...(repoAllowed !== undefined ? { repoAllowed } : {}),
    }
  );
  const visibilityPr = await prepareFollowUpPrVisibility(opts, savePi, firstRoute, role);
  if (visibilityPr.status === "skipped") return { status: "skipped", reason: visibilityPr.reason };
  const visibilityValidatedPr = visibilityPr.pr;
  const visibilityGate = await gatePiVisibility({ ...opts, repoAllowed }, piWorkerRoutes, firstRoute, role, savePi);
  if (visibilityGate.status === "skipped") return { status: "skipped", reason: visibilityGate.reason };
  const { scope } = visibilityGate;

  const piCredit = piCreditRuntimeForJob(opts.credit, role, log, () => nowMsOf(opts.seams), opts.prevError);
  // biome-ignore format: compact admission for the file-size ratchet.
  if (opts.kind === "conflict" && opts.prNumber !== undefined) { const { admitPiConflictOrSkip } = await import("./pi_conflict_cap.ts"); const early = await admitPiConflictOrSkip(opts, { api: opts.api, log, firstRoute, role, savePi }); if (early) return early; }
  // Scoped clean-hop worker store: only after the 2xx stream stop does the
  // terminal route get a fresh store, so the interrupted route's partial
  // structured result never leaks into the successful release. Other hops
  // share this store (quota handoff builds on retained work), and a fresh
  // checkout retry starts with a fresh store.
  const lease = {
    isLeaseHeld: async () => true,
    isCancelled: async () => opts.abortSignal?.aborted ?? false,
    isWorktreeSafe: async () => true,
  };
  // One worktree for the session and the parent-owned release: the session
  // edits here, the parent commits and pushes from here. A caller-provided
  // worktree (tests) is used as-is and never cleaned up; otherwise the
  // executor clones the job branch and removes the checkout afterwards.
  const seamWorkdir = opts.seams?.workdirForWorker;
  const workdir = seamWorkdir ?? join(opts.config.workdir, `jumi-pi-${opts.owner}-${opts.repo}-${opts.issueNumber}`);
  let release: PiWorkerCheckout | undefined;
  // Pinned attempt pair for conflict jobs (jumi#1096): the PR head and
  // target/base SHA observed when the parent started the merge. The
  // resolution is validated against this pin, not against a refetched
  // tracking ref, so a base advance alone never invalidates it.
  let conflictPinned: { headSha: string; baseSha: string } | undefined;
  let conflictDefaultBranch: string | undefined;
  let piInPublish = false;
  if (seamWorkdir === undefined) {
    try {
      release = opts.seams?.prepareCheckout
        ? await opts.seams.prepareCheckout(workdir)
        : await preparePiWorkerCheckout(opts, workdir, log);
      // Custom test seams clone a loopback remote without the parent-owned
      // pin: capture the pristine `origin` URL before the session can
      // rewrite it, so `origin` transports stay pinned (jumi#1143).
      if (release && !release.env[PI_PARENT_GIT_EXPECTED_ORIGIN_ENV]) {
        await piParentGitEnsureOriginPin(workdir, release.env);
      }
    } catch (err) {
      const skipped = await settlePiClosedPrCheckoutSkip({ err, saveSkip: savePi, route: firstRoute, role });
      if (skipped) return skipped;
      throw err;
    }
  }
  const piGitCredentials = release?.gitCredentials;
  // Follow-up carries the same snapshot/feedback markdown the legacy path
  // stages: the parent builds it here, writes JUMI_FEEDBACK.md into the Pi
  // worktree, and inlines it (bounded) in the session prompt.
  // JUMI_PR.md is a read-only seed like legacy: the pre-session posted
  // region is written before the session runs, so an untouched file counts
  // as no result at `resolveWorkerPrBody` time. `prSeed` stays undefined
  // when the seed read fails, preserving the old unguarded fallback.
  // Helpers live in `pi_pr_body.ts` for the file-size ratchet.
  let followUpFeedback: string | undefined;
  let followUpCi: CiInspection | undefined;
  let followUpAutoRerun = true;
  let followUpBaseRef: string | undefined;
  let followUpBaseSha: string | undefined;
  let followUpPrUpdatedAt: string | undefined;
  let followUpGateState: import("./pi_followup_gate.ts").PiFollowUpGateState | undefined;
  const excludedCiHandling = new Set<string>();
  const escalationClaims = escalationClaimsFrom(opts.escalationClaims, opts.reviewQueue, opts.ledger);
  let prSeed: string | null | undefined;
  if (opts.kind === "follow-up" && opts.prNumber !== undefined) {
    let prepared: Awaited<ReturnType<typeof preparePiWorkerPrSeed>>;
    try {
      prepared = await preparePiWorkerPrSeed({
        api: opts.api,
        owner: opts.owner,
        repo: opts.repo,
        prNumber: opts.prNumber,
        ...(opts.defaultBranch !== undefined ? { defaultBranch: opts.defaultBranch } : {}),
        ...(visibilityValidatedPr ? { pr: visibilityValidatedPr } : {}),
        // Ordinary GitHub follow-up seed read (jumi#1445): qualifying
        // PR-detail failures defer on the shared infra ladder with their
        // evidence intact; a due-retry obsolete detail skips below.
        prReadRetry: {
          eligible: isOrdinaryGithubFollowUpPrRead(opts),
          prevError: opts.prevError ?? null,
          headSha: opts.headSha ?? "",
        },
        workdir,
        log,
      });
    } catch (err) {
      const skipped = await settlePiClosedPrCheckoutSkip({ err, saveSkip: savePi, route: firstRoute, role });
      if (skipped) {
        await release?.cleanup().catch(() => undefined);
        return skipped;
      }
      throw err;
    }
    if (seamWorkdir !== undefined) {
      // Test seam: the caller observes the workdir diff, so drop the
      // parent-staged seed file again instead of leaking it into the
      // observed tree. The prompt still carries the feedback snapshot.
      await rm(join(workdir, PR_DESCRIPTION_FILE), { recursive: true, force: true }).catch(() => undefined);
      prSeed = undefined;
      piClosingKeyword = undefined;
    } else {
      prSeed = prepared.prSeed;
      piClosingKeyword = prepared.closingKeyword;
    }
    if (prepared.pr === undefined) {
      // Fail-closed like legacy: without the pull there is no feedback and
      // no CI evidence, so running the session blind could sit as a silent
      // `no-changes` on a red head. Throw so the tick retries instead.
      throw new EngineFailedError(
        `pi follow-up feedback unavailable for ${opts.owner}/${opts.repo}#${opts.issueNumber}: pull request unreadable`,
        false
      );
    }
    // Fail-closed like legacy: a snapshot throw propagates (after the log
    // in `loadPiFollowUpFeedback`) so the tick retries instead of running
    // the session blind with no CI evidence on a possibly red head.
    const loaded = await loadPiFollowUpFeedback(opts, prepared.pr, log);
    followUpFeedback = loaded.markdown;
    followUpCi = loaded.ci;
    followUpAutoRerun = loaded.autoRerunEnabled;
    for (const name of loaded.snapshot.ciCoveredCheckNames ?? []) excludedCiHandling.add(name.trim());
    followUpBaseRef = prepared.pr.base.ref || opts.defaultBranch;
    followUpBaseSha = prepared.pr.base.sha;
    followUpPrUpdatedAt =
      typeof prepared.pr.updated_at === "string" && prepared.pr.updated_at ? prepared.pr.updated_at : undefined;
    // A stored round-cap answer grant counts as feedback work on either
    // forge. Revalidate the grant against live evidence so a stale
    // checkout, head or trigger never forces model work through the
    // no-work gate below; a stale grant keeps today's no-work behavior.
    const resolvedGrant = (await import("./pi_answer_grant.ts")).resolvePiAnswerGrantForSnapshot(loaded.snapshot, {
      liveHeadSha: prepared.pr.head.sha,
      botUsername: opts.config.botUsername,
      ...(opts.trigger?.commentId !== undefined ? { triggerCommentId: opts.trigger.commentId } : {}),
      ...(opts.trigger?.reviewId !== undefined ? { triggerReviewId: opts.trigger.reviewId } : {}),
      ...(opts.trigger?.event !== undefined ? { triggerEvent: opts.trigger.event } : {}),
      ...(opts.trigger?.body !== undefined ? { triggerBody: opts.trigger.body } : {}),
      ...(opts.trigger?.sender !== undefined ? { triggerSender: opts.trigger.sender } : {}),
    });
    const answerGrantAdmitted = resolvedGrant.admitted;
    // Fail closed while the cap still applies; below the cap the resolver
    // declines without stale so the ordinary gate decides.
    const answerGrantStale = resolvedGrant.stale !== undefined;
    const answerGrantForState = resolvedGrant.grant;
    if (answerGrantForState !== undefined) {
      log(
        `pi answer round past cap for ${opts.owner}/${opts.repo}#${prepared.pr.number} (${answerGrantForState.kind} ${answerGrantForState.id})`
      );
    } else if (answerGrantStale) {
      log(`pi answer grant stale for ${opts.owner}/${opts.repo}#${prepared.pr.number}, keeping no-work gate`);
    }
    // Ordinary follow-up admission under the shared `decide()` table.
    const capMod = await import("./pi_followup_cap.ts");
    const cap = await capMod.evaluatePiFollowUpCap(
      loaded.snapshot,
      {
        liveHeadSha: prepared.pr.head.sha,
        ...(opts.trigger?.event ? { triggerEvent: opts.trigger.event } : {}),
        ...(opts.trigger?.commentId !== undefined ? { triggerCommentId: opts.trigger.commentId } : {}),
        ...(opts.trigger?.reviewId !== undefined ? { triggerReviewId: opts.trigger.reviewId } : {}),
        ...(opts.trigger?.sender ? { triggerSender: opts.trigger.sender } : {}),
        botUsername: opts.config.botUsername,
        ...(opts.forgeKind ? { forgeKind: opts.forgeKind } : {}),
        fallbackHasFeedback: loaded.snapshot.hasFeedback,
        ...(answerGrantAdmitted ? { answerGrantAdmitted: true as const } : {}),
        ...(answerGrantStale ? { answerGrantStale: true as const } : {}),
        defaultBranch: prepared.pr.base.ref || opts.defaultBranch || "main",
        owner: opts.owner,
        repo: opts.repo,
        prNumber: prepared.pr.number,
        api: opts.api,
        log,
      },
      {
        api: opts.api,
        owner: opts.owner,
        repo: opts.repo,
        issueNumber: opts.issueNumber,
        prNumber: prepared.pr.number,
        home: opts.config.home,
        ...(opts.skipLatches ? { skipLatches: opts.skipLatches } : {}),
        log,
      }
    );
    const gate = capMod.piCapGateView(cap);
    if (cap.kind === "run" && !cap.hasFeedbackWork && cap.hasCiWork) {
      loaded.feedbackCommentIds.length = 0;
      loaded.feedbackReviewIds.length = 0;
      followUpFeedback = loaded.ciMarkdown ?? "CI failure on live head.";
    }
    followUpGateState = {
      snapshot: loaded.snapshot,
      feedbackCommentIds: loaded.feedbackCommentIds,
      feedbackReviewIds: loaded.feedbackReviewIds,
      hasFeedbackWork: cap.kind === "run" ? cap.hasFeedbackWork : gate.hasFeedbackWork,
      liveHeadSha: prepared.pr.head.sha,
      ...(opts.skipLatches ? { skipLatches: opts.skipLatches } : {}),
      ...(answerGrantForState ? { answerGrant: answerGrantForState } : {}),
    };
    if (gate.skip) {
      log(gate.reason);
      // Terminal no-work settles a consumed suggestion hold to `success`
      // with the existing skipped-follow-up description; a sibling-CI wait
      // leaves it pending and never starts a model. Best-effort, never
      // adds feedback rounds, pushes or model calls.
      try {
        const { settlePiFollowUpNoWorkHoldIfNeeded } = await import("./pi_followup_hold_settle.ts");
        await settlePiFollowUpNoWorkHoldIfNeeded({
          api: opts.api,
          owner: opts.owner,
          repo: opts.repo,
          prNumber: prepared.pr.number,
          issueNumber: opts.issueNumber,
          liveHeadSha: prepared.pr.head.sha,
          ...(prepared.pr.html_url ? { targetUrl: prepared.pr.html_url } : {}),
          botUsername: opts.config.botUsername,
          defaultBranch: prepared.pr.base.ref || opts.defaultBranch || "main",
          ...(opts.trustedSenderLogins ? { deploymentTrusted: opts.trustedSenderLogins } : {}),
          ...(opts.trigger
            ? {
                trigger: {
                  ...(opts.trigger.event ? { event: opts.trigger.event } : {}),
                  ...(opts.trigger.commentId !== undefined ? { commentId: opts.trigger.commentId } : {}),
                  ...(opts.trigger.reviewId !== undefined ? { reviewId: opts.trigger.reviewId } : {}),
                  ...(opts.trigger.sender ? { sender: opts.trigger.sender } : {}),
                },
              }
            : {}),
          ...(opts.skipLatches ? { skipLatches: opts.skipLatches } : {}),
          home: opts.config.home,
          ...(opts.forgeKind ? { forgeKind: opts.forgeKind } : {}),
          reason: gate.reason,
          log,
        });
      } catch {
        // Best-effort: settlement never fails the no-work skip.
      }
      await release?.cleanup().catch(() => undefined);
      await savePi({
        kind: "skip",
        reason: gate.reason,
        piAttempt: buildPiAttemptStamp({ route: firstRoute, role, outcome: "ok" }),
      });
      return { status: "skipped", reason: gate.reason };
    }
    try {
      await writeFile(join(workdir, "JUMI_FEEDBACK.md"), followUpFeedback, "utf8");
    } catch (err) {
      log(`pi follow-up feedback write failed: ${(err as Error)?.message ?? String(err)}`);
    }
    if (loaded.ciMarkdown) {
      try {
        await writeFile(join(workdir, CI_LOG_FILE), loaded.ciMarkdown, "utf8");
      } catch (err) {
        log(`pi follow-up CI write failed: ${(err as Error)?.message ?? String(err)}`);
      }
    }
  }
  const escalationGuard = escalationCheckGuardFromCi(opts.kind === "follow-up" ? followUpCi : undefined, {
    pendingBlocks: true,
  });
  let store = new WorkerResultStore(escalationGuard);
  if (opts.kind === "conflict" && opts.prNumber !== undefined && seamWorkdir === undefined) {
    const prepared = await preparePiWorkerPrSeed({
      api: opts.api,
      owner: opts.owner,
      repo: opts.repo,
      prNumber: opts.prNumber,
      ...(opts.defaultBranch !== undefined ? { defaultBranch: opts.defaultBranch } : {}),
      workdir,
      log,
    });
    prSeed = prepared.prSeed;
    piClosingKeyword = prepared.closingKeyword;
  }
  // Repo setup once per admitted implement/follow-up/conflict before the first session (jumi#1235).
  let piRepoSetupBlock: string | undefined;
  if (seamWorkdir === undefined) {
    const { runPiRepoSetupForWorker } = await import("./pi_repo_setup.ts");
    const setup = await runPiRepoSetupForWorker({
      api: opts.api,
      owner: opts.owner,
      repo: opts.repo,
      kind: opts.kind,
      workdir,
      ...(opts.defaultBranch !== undefined ? { defaultBranch: opts.defaultBranch } : {}),
      giteaUrl: opts.config.giteaUrl,
      botUsername: opts.config.botUsername,
      log,
      gitEnv: release?.env ?? (process.env as Record<string, string | undefined>),
      ...(opts.setupTimeoutMaxMs !== undefined ? { timeoutMaxMs: opts.setupTimeoutMaxMs } : {}),
      sandboxProbe: sandboxProbeOf(opts.seams),
      ...(opts.seams?.setupRunScript ? { runScript: opts.seams.setupRunScript } : {}),
      ...(opts.seams?.setupGit ? { git: opts.seams.setupGit } : {}),
    });
    if (setup.ran) {
      piRepoSetupBlock = setup.promptBlock;
      if (setup.failureReason) {
        await publishWorkerNote(setup.failureReason);
        await release?.cleanup().catch(() => undefined);
        await savePi({
          kind: "skip",
          reason: setup.failureReason,
          piAttempt: buildPiAttemptStamp({ route: firstRoute, role, outcome: "ok" }),
        });
        return { status: "skipped", reason: setup.failureReason };
      }
    }
  }
  // Complete task snapshot (jumi#1064): the session must be able to read the
  // full title/body from the job snapshot, not a silent inline prefix. Stage
  // the file before the prompt; a staging failure throws an
  // input-delivery failure instead of running on a silent prefix.
  const taskFile = await stagePiWorkerTaskFile(workdir, opts.kind, opts, log);
  const loadedVerify = await loadPiVerifyForJob({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    defaultBranch: opts.defaultBranch,
    kind: opts.kind,
    verifyEnabled: opts.verifyEnabled,
    verifyTimeoutMaxMs: opts.verifyTimeoutMaxMs,
    verifyAttemptsMax: opts.verifyAttemptsMax,
    seamWorkdir,
    log,
  });
  // Worker review rules (jumi#1252): the legacy base-branch REVIEW.md block
  // for admitted implement and ordinary model-driven follow-up, in the
  // existing first session alongside the task, feedback, setup and verify
  // inputs. Conflict jobs and skipped jobs never reach a session, and the
  // load itself never calls a model.
  const piWorkerReviewRules = await loadPiWorkerReviewRulesForJob({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    kind: opts.kind,
    ...(opts.defaultBranch !== undefined ? { defaultBranch: opts.defaultBranch } : {}),
    ...(opts.kind === "follow-up" && opts.prNumber !== undefined ? { prNumber: opts.prNumber } : {}),
    ...(followUpBaseRef ? { baseRef: followUpBaseRef } : {}),
    ...(followUpGateState?.snapshot ? { snapshotSettings: followUpGateState.snapshot.settings } : {}),
    log,
  });
  // Task check (jumi#1466): the existing live-head decision already
  // settled whether this admitted follow-up carries feedback work
  // (`followUpGateState`); CI-only runs (including cap-suppressed
  // feedback) and merge-only refresh get none of the new instructions.
  // Implement jobs take the common check inside `piWorkerPrompt` itself.
  const hasFeedbackTaskCheck = followUpGateState?.hasFeedbackWork === true && opts.mergeOnly !== true;
  const workerPromptBase = piRepoSetupBlock
    ? `${piWorkerPrompt(opts.kind, opts, ...(opts.kind === "follow-up" ? [followUpFeedback] : [undefined]), taskFile, { hasFeedbackWork: hasFeedbackTaskCheck })}\n${piRepoSetupBlock}\n`
    : piWorkerPrompt(opts.kind, opts, ...(opts.kind === "follow-up" ? [followUpFeedback] : [undefined]), taskFile, {
        hasFeedbackWork: hasFeedbackTaskCheck,
      });
  const workerPrompt = buildPiWorkerPromptWithVerify(
    piWorkerReviewRules ? `${workerPromptBase}\n${piWorkerReviewRules}\n` : workerPromptBase,
    loadedVerify
  );
  let piVerifyNote: string | undefined;
  let piVerifyQuotaSkip: { status: "skipped"; reason: string } | undefined;
  const creditObservations: PiJobCreditExhaustedObservation[] = [];
  try {
    opts.seams?.onWorkerPrompt?.(workerPrompt);
  } catch {
    // Observation only; never fail the job.
  }
  try {
    await precheckPiCreditRoutes(piCredit, piWorkerRoutes, opts.deployment, repoAllowed, scope);
    const piHopBaseline = await capturePiHopBaseline(workdir);
    if (opts.kind === "conflict" && release) {
      const defaultBranch = await piResolveConflictDefaultBranch({
        defaultBranch: opts.defaultBranch,
        owner: opts.owner,
        repo: opts.repo,
        api: opts.api,
      });
      conflictDefaultBranch = defaultBranch;
      let started: Awaited<ReturnType<typeof startPiConflictMerge>>;
      try {
        started = await startPiConflictMerge({
          workdir,
          env: release.env,
          defaultBranch,
          log,
          ...(piGitCredentials ? { credentials: piGitCredentials } : {}),
          ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
        });
      } catch (err) {
        const { pinPiConflictPairBestEffort } = await import("./pi_conflict_cap.ts");
        const pinned = await pinPiConflictPairBestEffort(workdir, release.env, defaultBranch);
        if (pinned) conflictPinned = pinned;
        throw err;
      }
      if (started.status === "up-to-date") {
        const { clearPiConflictThrowForJob } = await import("./pi_conflict_cap.ts");
        await clearPiConflictThrowForJob(opts).catch(() => undefined);
        await savePi({
          kind: "skip",
          reason: "pi worker: no changes",
          piAttempt: buildPiAttemptStamp({ route: firstRoute, role, outcome: "ok" }),
        });
        return { status: "up-to-date" };
      }
      conflictPinned = { headSha: started.headSha, baseSha: started.baseSha };
      // biome-ignore format: compact same-pair suppression for the file-size ratchet.
      if (opts.prNumber !== undefined) { const { suppressPiConflictSamePair } = await import("./pi_conflict_cap.ts"); const suppressed = await suppressPiConflictSamePair(opts, conflictPinned, { workdir, releaseEnv: release.env, firstRoute, role, savePi, log }); if (suppressed) return suppressed; }
    }
    const piProvenance = await startPiWorkerProvenanceSession(opts, release, log);
    const piProvenanceOpts = piProvenance.opts;
    const piHopSnapshots = piProvenance.snapshots;
    const workerRouteStores = new Map<string, WorkerResultStore>();
    let cleanAttemptPending = false;
    // Skill packs load once, lazily, at the first eligible route's admission
    // (after model-free skips, setup, and publication recovery, before the
    // model-run check records a start), and the verified snapshot rides every
    // route handoff and verify repair turn in this attempt.
    const workerSkillPackGate = piSkillPackGate({
      file: opts.deployment.skillPacksFile,
      owner: opts.owner,
      repo: opts.repo,
      role: "worker",
      forbiddenRoots: [workdir, opts.config.workdir, opts.config.home, process.env.HOME ?? ""],
      save: savePi,
      log,
      // A pre-inference pack failure is not a conflict merge throw.
      beforeFail: () => {
        conflictPinned = undefined;
      },
    });
    const hop = await runPiHop({
      routes: piWorkerRoutes.length === 1 ? [piWorkerRoutes[0]!] : [piWorkerRoutes[0]!, piWorkerRoutes[1]!],
      catalog: opts.deployment.catalog,
      deploymentAllowlist: opts.deployment.allowlist,
      ...(repoAllowed !== undefined ? { repoAllowed } : {}),
      scope,
      role,
      lease,
      admitAttempt: async () => {
        await workerSkillPackGate.ensure();
        if (opts.kind === "conflict" && conflictPinned) {
          const { clearStalePiConflictThrowForJob } = await import("./pi_conflict_cap.ts");
          await clearStalePiConflictThrowForJob(opts, conflictPinned);
        }
        await beforeModelRun();
      },
      ...piCreditHopCallbacks(piCredit),
      beforeRetry: async ({ previous }) => {
        // A credit rejection also needs a verified clean checkout + fresh store;
        // other hops retain the checkout.
        if (!isStreamInterruptedHopResult(previous.result) && !piCreditReasonOf(previous.result)) return true;
        const clean = await resetPiHopWorktreeForCleanHop(
          piHopSnapshots,
          workdir,
          {
            ...process.env,
            ...(release?.env ?? {}),
          } as Record<string, string>,
          seamWorkdir,
          piHopBaseline,
          opts.kind === "conflict" && release && conflictDefaultBranch
            ? piConflictCleanHopReplay({
                workdir,
                env: release.env,
                defaultBranch: conflictDefaultBranch,
                log,
                ...(piGitCredentials ? { credentials: piGitCredentials } : {}),
                ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
                setPinned: (pinned) => {
                  conflictPinned = pinned;
                },
              })
            : undefined
        );
        if (!clean) {
          log(`pi worker clean handoff unavailable after ${previous.route.name}; retrying on a fresh checkout`);
          return false;
        }
        cleanAttemptPending = true;
        return true;
      },
      invoke: async (route, ctx) => {
        const needsCleanHop = cleanAttemptPending && ctx.attemptIndex > 0;
        cleanAttemptPending = false;
        // Fresh store only after the clean handoff; other hops share the parent store.
        const routeStore = needsCleanHop ? new WorkerResultStore(escalationGuard) : store;
        if (needsCleanHop) workerRouteStores.set(ctx.sessionId, routeStore);
        const piBefore = await snapshotPiHopWorktree(workdir, seamWorkdir);
        let piResult: PiAdapterResult;
        try {
          const deps = await depsForRoute(route, ctx.sessionId, opts.seams);
          const invoked = await invokePiWorkerWithVerify({
            workdir,
            store: routeStore,
            intent,
            kind: opts.kind,
            workerPrompt,
            deps,
            sandboxProbe: sandboxProbeOf(opts.seams),
            ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
            timeoutMs: opts.timeoutMs ?? opts.config.opencodeTimeoutMs ?? 60 * 60 * 1000,
            logger: log,
            routeName: route.name,
            ...(route.effort ? { thinkingLevel: route.effort } : {}),
            ...(workerSkillPackGate.packs().length > 0 ? { skillPacks: workerSkillPackGate.packs() } : {}),
            activeVerify: loadedVerify?.verify,
            verifyTimeoutMs: loadedVerify?.timeoutMs ?? 0,
            verifyAttempts: loadedVerify?.attempts ?? 0,
            seamWorkdir,
            verifyRunScript: opts.seams?.verifyRunScript,
            nowMs: () => nowMsOf(opts.seams),
            log,
          });
          if (invoked.verifyNote !== undefined) piVerifyNote = invoked.verifyNote;
          if (invoked.quotaSkip !== undefined) piVerifyQuotaSkip = invoked.quotaSkip;
          notePiCreditExhausted(
            creditObservations,
            opts.seams,
            log,
            role,
            route,
            invoked.creditExhausted?.reason ?? piCreditReasonOf(invoked.adapterResult)
          );
          if (invoked.creditExhausted) await piCredit.recordCredit(route);
          piResult = invoked.adapterResult;
          logPiClaudeRefusal(log, route, piResult);
          return piResult;
        } finally {
          piGitCredentials?.markModelRun();
          const piAfter = await snapshotPiHopWorktree(workdir, seamWorkdir);
          piHopSnapshots.push({ route, before: piBefore, after: piAfter });
        }
      },
    }).catch((err) => workerSkillPackGate.fail(err));

    throwIfPiShutdownInterrupted(opts);
    if (hop.status === "deferred") {
      if (opts.kind === "conflict" && release && conflictPinned) {
        await piAbortMerge(workdir, release.env, opts.abortSignal).catch(() => undefined);
      }
      throw piCredit.deferredErrorFromHop(hop);
    }

    const stamp =
      hop.stamp ??
      buildPiAttemptStamp({
        route: firstRoute,
        role,
        outcome: hop.status === "refused" ? "denied" : "provider-failure",
      });
    // Only a clean hop's terminal route supplies the release: the
    // interrupted route's store never leaks into the successful publish.
    // Other hops share the parent store, so nothing swaps here.
    if (hop.status === "ok" && hop.route && workerRouteStores.size > 0) {
      const terminalAttempt =
        [...hop.attempts].reverse().find((attempt) => attempt.route === hop.route!.name) ?? hop.attempts.at(-1);
      const terminalStore = terminalAttempt ? workerRouteStores.get(terminalAttempt.sessionId) : undefined;
      if (terminalStore) store = terminalStore;
    }
    if (hop.status !== "ok" || !hop.route) {
      const reason =
        hop.status === "refused"
          ? `pi refused: ${hop.reason ?? "route denied"}`
          : `pi worker failed: ${hop.result?.message ?? hop.reason ?? "provider failure"}`;
      if (hop.status === "refused" || hop.result?.kind === "denied") {
        log(reason);
        await savePi({ kind: "error", error: reason, piAttempt: stamp });
        return { status: "skipped", reason };
      }
      if (hop.reason === "failed:credit-clean-handoff") {
        throw piCredit.freshCheckoutError({
          pool: hop.exhaustedPools[0] ?? "unknown",
          ...(hop.stamp ? { piAttempt: hop.stamp } : {}),
        });
      }
      if (hop.result?.kind === "quota") {
        if (isClaudeSubscriptionLimitResult(hop.result)) {
          throw claudeSubscriptionLimitWaitError({
            result: hop.result,
            ...(hop.quotaResetAtMs !== undefined ? { hopResetAtMs: hop.quotaResetAtMs } : {}),
            nowMs: nowMsOf(opts.seams),
            piAttempt: stamp,
          });
        }
        // No saveResult: the tick carries the stamp into `requeueInfra`.
        const decision = piQuotaDecision(
          opts.prevError ?? null,
          nowMsOf(opts.seams),
          hop.quotaResetAtMs,
          stamp,
          creditObservations
        );
        if (decision.action === "exhaust") {
          await savePi({ kind: "error", error: reason, piAttempt: stamp });
          return { status: "skipped", reason: decision.reason };
        }
        throw decision.error;
      }
      const followUpFailureAdvance =
        opts.kind === "follow-up" && followUpGateState?.hasFeedbackWork === true
          ? {
              hasFeedbackWork: true,
              prNumber: opts.prNumber ?? followUpGateState.snapshot.pr.number,
              liveHeadSha: followUpGateState.liveHeadSha,
              jobId: opts.provenanceJob?.jobId,
              piAttempt: stamp,
            }
          : undefined;
      if (hop.result?.kind === "provider-failure" && hop.result?.retryable) {
        // Transient provider failure: same job on the infra ladder, no role
        // hold, including at ladder exhaustion (terminal there).
        // No saveResult before the throw: the tick carries the stamp into
        // `requeueInfra`, and a persisted result would block the requeue.
        const transient = decidePiTransientRetry(
          opts.prevError ?? null,
          nowMsOf(opts.seams),
          hop.result,
          reason,
          stamp,
          followUpFailureAdvance
        );
        if (transient.action === "infra-throw") throw transient.error;
        log(
          `pi ${opts.kind} retry exhausted ${opts.owner}/${opts.repo}#${opts.issueNumber}` +
            `${opts.prNumber !== undefined ? `#${opts.prNumber}` : ""}` +
            `${opts.headSha ? `@${opts.headSha}` : ""}: ${reason}`
        );
      }
      await savePiFailureAndAdvance({
        save: () => savePi({ kind: "error", error: reason, piAttempt: stamp }),
        advance: followUpFailureAdvance,
        home: opts.config.home,
        owner: opts.owner,
        repo: opts.repo,
        issueNumber: opts.issueNumber,
        ...(opts.skipLatches ? { skipLatches: opts.skipLatches } : {}),
      });
      throw new EngineFailedError(reason, false);
    }

    if (opts.abortSignal?.aborted || isAbortError(hop.result)) {
      throw new EngineFailedError("pi worker cancelled", false);
    }
    // Structured finding answers leave the spawn-local store here: without
    // this the worker is told its pushback was recorded while the ledger
    // never sees it. Fail-open per answer, like the legacy follow-up path.
    if (opts.kind === "follow-up" && opts.prNumber !== undefined) {
      const { persistFindingResponses } = await import("./review_findings.ts");
      const recordedResponses = await persistFindingResponses(
        store.getFindingResponses(),
        { forge: opts.forgeKind ?? "gitea", owner: opts.owner, repo: opts.repo, prNumber: opts.prNumber },
        opts.ledger,
        log
      ).catch(() => 0);
      if (recordedResponses > 0) log(`worker result: ${recordedResponses} finding_response(s) recorded`);
    }
    const piCollector = hop.route ? await collectPiWorkerProvenance(piProvenance, hop.route, log) : undefined;
    // Verify resume hit quota: same quota-skip path as legacy, no push and
    // no hop. A verify failure never counts as a runner failure.
    if (piVerifyQuotaSkip !== undefined) {
      // `invokePiWorkerWithVerify` already fixes the reason (jumi#1417): the
      // fixed string for typed credit exhaustion, the existing reason for
      // ordinary quota. Use it unchanged at every surface: the returned
      // reason, the saved `result_reason`, and the abandoned intent error.
      // The abort check above already took precedence; a failed save throws
      // before any return claims the skip, and the best-effort intent abandon
      // never blocks settlement.
      const reason = piVerifyQuotaSkip.reason;
      await savePi({ kind: "skip", reason, piAttempt: stamp });
      await abandonPiWorkerNoPushIntent(piProvenanceOpts, reason, log);
      return { status: "skipped", reason };
    }

    // Parent-owned release: the session never commits, pushes, or opens a
    // pull. Skip/blocked and no-change reports settle without touching git.
    // The PR-body refresh below is the single post-settlement call site for
    // both the no-changes path and the pushed path, so the two outcomes
    // cannot drift.
    // Tolerant implement no-op: jumi_no_changes is accepted as an alias for jumi_skip (see pi_worker). Only the clean-tree path reaches here as no-changes; dirty work still flows to publication below.
    const skipReason = store.getSkipReason() ?? store.getNoChangesReason();
    const escalation = store.getEscalation();
    const blocked = store.getBlockedOn();
    if (blocked) {
      const reason = `pi blocked on ${blocked.ref}: ${blocked.reason}`;
      await savePi({ kind: "skip", reason, piAttempt: stamp });
      await abandonPiWorkerNoPushIntent(piProvenanceOpts, reason, log);
      return { status: "skipped", reason };
    }

    const redCi =
      opts.kind === "follow-up" && followUpCi && !followUpCi.pending && followUpCi.unhandled.length > 0
        ? followUpCi
        : undefined;
    // A red-CI escalation naming an unhandled failing check hands the round
    // to a queued review; that handoff never releases the maintainer hold,
    // and only a confirmed admission counts as the handoff/announcement.
    let escalationHandoff = false;
    let admittedEscalation: { check: string; reason: string } | undefined;
    const redCiEscalationOpts = {
      ...(escalation ? { escalation } : {}),
      ...(opts.reviewQueue ? { reviewQueue: opts.reviewQueue } : {}),
      ...(escalationClaims ? { escalationClaims } : {}),
      ...(opts.escalationFence ? { fence: opts.escalationFence } : {}),
      ...(followUpPrUpdatedAt ? { prUpdatedAt: followUpPrUpdatedAt } : {}),
      excludedHandledChecks: excludedCiHandling,
      onEscalationAdmitted: (check: string, reason: string) => {
        escalationHandoff = true;
        admittedEscalation = { check, reason };
      },
    };
    const settleCompletedHold = async (status: string): Promise<void> => {
      if (opts.kind !== "follow-up" || status !== "no-changes" || escalationHandoff) return;
      try {
        const { settlePiFollowUpCompletedHold } = await import("./pi_followup_completed_hold.ts");
        await settlePiFollowUpCompletedHold({
          api: opts.api,
          job: opts,
          liveHeadSha: followUpGateState?.liveHeadSha ?? opts.headSha ?? "",
          log,
        });
      } catch (err) {
        log(`hold settlement kept for ${opts.owner}/${opts.repo}#${opts.prNumber}: unknown (${errorMessage(err)})`);
      }
    };
    if (seamWorkdir !== undefined && (skipReason || escalation)) {
      // Test seam with no work to release: record the stamp and report the
      // session outcome without touching git; a completed follow-up still
      // settles its held maintainer check through the shared gate above.
      if (redCi !== undefined && opts.kind === "follow-up" && opts.prNumber !== undefined) {
        const publishSecrets = workerPublishSecrets(opts.config.giteaToken, []);
        const redactedSkipReason = skipReason ? redactGitSecrets(skipReason, publishSecrets) : undefined;
        const redResult = await handlePiRedCiNoChanges({
          api: opts.api as unknown as IssueApi,
          owner: opts.owner,
          repo: opts.repo,
          issueNumber: opts.issueNumber,
          prNumber: opts.prNumber,
          headSha: redCi.sha,
          home: opts.config.home,
          botUsername: opts.config.botUsername,
          ci: redCi,
          autoRerunEnabled: followUpAutoRerun,
          noChangesReason: redactedSkipReason,
          ...redCiEscalationOpts,
          runnerLabel: hop.route.name,
          publishSecrets,
          ...(followUpBaseRef !== undefined ? { baseRef: followUpBaseRef } : {}),
          ...(followUpBaseSha !== undefined ? { baseShaFallback: followUpBaseSha } : {}),
          log,
        });
        const fallbackSave =
          redactedSkipReason ??
          (admittedEscalation
            ? `escalated ${admittedEscalation.check}: ${admittedEscalation.reason}`
            : "pi worker: no changes");
        const saveReason = redResult.status === "skipped" ? redResult.reason : fallbackSave;
        await savePi({ kind: "skip", reason: saveReason, piAttempt: stamp });
        await abandonPiWorkerNoPushIntent(piProvenanceOpts, saveReason, log);
        await settleCompletedHold(redResult.status);
        return redResult;
      }
      const seamSkipReason =
        skipReason ?? (escalation ? `escalated ${escalation.check}: ${escalation.reason}` : "pi worker: no changes");
      await savePi({ kind: "skip", reason: seamSkipReason, piAttempt: stamp });
      await abandonPiWorkerNoPushIntent(piProvenanceOpts, seamSkipReason, log);
      await settleCompletedHold(opts.kind === "follow-up" ? "no-changes" : "skipped");
      if (opts.kind === "implement") return { status: "no-changes" };
      if (opts.kind === "follow-up") return { status: "no-changes" };
      return { status: "skipped", reason: seamSkipReason };
    }

    if (seamWorkdir !== undefined) {
      // Test seam: the caller observes the diff itself. Record the stamp and
      // report the session outcome without touching git; a completed
      // follow-up still settles its held maintainer check (see above).
      const prBody = store.getPrBody() ?? "";
      await savePi({
        kind: "markdown",
        markdown: prBody || `${opts.kind} complete`,
        runner: `pi:${hop.route.name}`,
        piAttempt: stamp,
      });
      if (opts.kind === "implement") {
        const draft = prBody
          ? ({ status: "skipped", reason: `pi implement draft: ${prBody.slice(0, 160)}` } as const)
          : ({ status: "no-changes" } as const);
        await abandonPiWorkerNoPushIntent(
          piProvenanceOpts,
          draft.status === "skipped" ? draft.reason : "pi worker: no changes",
          log
        );
        return draft;
      }
      if (opts.kind === "follow-up") {
        await abandonPiWorkerNoPushIntent(piProvenanceOpts, "pi worker: no changes", log);
        await settleCompletedHold("no-changes");
        return { status: "no-changes" };
      }
      await abandonPiWorkerNoPushIntent(piProvenanceOpts, "pi worker: up-to-date", log);
      return { status: "up-to-date" };
    }

    let result: ImplementResult | FollowUpResult | ConflictResult;
    const redForNoChanges =
      redCi !== undefined && opts.kind === "follow-up" && opts.prNumber !== undefined ? redCi : undefined;
    if (skipReason || escalation) {
      if (redForNoChanges !== undefined) {
        const publishSecrets = workerPublishSecrets(opts.config.giteaToken, []);
        const redactedSkipReason = skipReason ? redactGitSecrets(skipReason, publishSecrets) : undefined;
        const redResult = await handlePiRedCiNoChanges({
          api: opts.api as unknown as IssueApi,
          owner: opts.owner,
          repo: opts.repo,
          issueNumber: opts.issueNumber,
          prNumber: opts.prNumber!,
          headSha: redForNoChanges.sha,
          home: opts.config.home,
          botUsername: opts.config.botUsername,
          ci: redForNoChanges,
          autoRerunEnabled: followUpAutoRerun,
          noChangesReason: redactedSkipReason,
          ...redCiEscalationOpts,
          runnerLabel: hop.route.name,
          publishSecrets,
          ...(followUpBaseRef !== undefined ? { baseRef: followUpBaseRef } : {}),
          ...(followUpBaseSha !== undefined ? { baseShaFallback: followUpBaseSha } : {}),
          log,
        });
        const fallbackSave =
          redactedSkipReason ??
          (admittedEscalation
            ? `escalated ${admittedEscalation.check}: ${admittedEscalation.reason}`
            : "pi worker: no changes");
        const saveReason = redResult.status === "skipped" ? redResult.reason : fallbackSave;
        await savePi({ kind: "skip", reason: saveReason, piAttempt: stamp });
        result = redResult;
      } else {
        const fallbackSkip =
          skipReason ??
          (admittedEscalation
            ? `escalated ${admittedEscalation.check}: ${admittedEscalation.reason}`
            : "pi worker: no changes");
        await savePi({ kind: "skip", reason: fallbackSkip, piAttempt: stamp });
        result =
          intent === "follow-up" || opts.kind === "implement"
            ? { status: "no-changes" }
            : { status: "skipped", reason: fallbackSkip };
      }
    } else {
      // Production release from the same worktree; pre-push verify already ran in-hop.
      const prBody = store.getPrBody() ?? store.getHandoff() ?? `Pi ${opts.kind} for #${opts.issueNumber}.`;
      piInPublish = true;
      result = await publishPiWorkerRelease(
        {
          ...opts,
          savePi,
          stamp,
          hopRoute: hop.route,
          log,
          prBody,
          prRemaining: store.getPrRemaining(),
          ...(piClosingKeyword !== undefined ? { closingKeyword: piClosingKeyword } : {}),
          ...(piResolvedPickupLabel !== undefined ? { resolvedPickupLabel: piResolvedPickupLabel } : {}),
          ...(piVerifyNote !== undefined ? { verifyNote: piVerifyNote } : {}),
          ...(piCollector ? { provenanceCollector: piCollector } : {}),
          ...(conflictPinned !== undefined ? { conflictPinned } : {}),
          ...(piGitCredentials ? { gitCredentials: piGitCredentials } : {}),
        },
        release!,
        workdir
      );
      // First-PR recovery already confirmed attribution from the durable record;
      // do not replay confirmation through the disposable checkout.
      // biome-ignore format: compact gate for the file-size ratchet.
      if (!(opts.kind === "implement" && isPiFirstPrRecoveryApplicable(opts) && opts.seams?.skipPush !== true)) await confirmPiWorkerHeadProvenance(piProvenanceOpts, piCollector, release!, workdir, opts, result, log);
      if (redForNoChanges !== undefined && result.status === "no-changes") {
        const publishSecrets = workerPublishSecrets(opts.config.giteaToken, []);
        const rawNoChangesReason = store.getNoChangesReason() ?? undefined;
        const redactedNoChangesReason =
          rawNoChangesReason !== undefined ? redactGitSecrets(rawNoChangesReason, publishSecrets) : undefined;
        const redResult = await handlePiRedCiNoChanges({
          api: opts.api as unknown as IssueApi,
          owner: opts.owner,
          repo: opts.repo,
          issueNumber: opts.issueNumber,
          prNumber: opts.prNumber!,
          headSha: redForNoChanges.sha,
          home: opts.config.home,
          botUsername: opts.config.botUsername,
          ci: redForNoChanges,
          autoRerunEnabled: followUpAutoRerun,
          noChangesReason: redactedNoChangesReason,
          ...redCiEscalationOpts,
          runnerLabel: hop.route.name,
          publishSecrets,
          ...(followUpBaseRef !== undefined ? { baseRef: followUpBaseRef } : {}),
          ...(followUpBaseSha !== undefined ? { baseShaFallback: followUpBaseSha } : {}),
          log,
        });
        const saveReason =
          redResult.status === "skipped" ? redResult.reason : (redactedNoChangesReason ?? "pi worker: no changes");
        await savePi({ kind: "skip", reason: saveReason, piAttempt: stamp });
        result = redResult;
      }
    }
    try {
      await (await import("./pi_followup_gate.ts")).recordPiFollowUpGateStateIfNeeded(
        {
          home: opts.config.home,
          owner: opts.owner,
          repo: opts.repo,
          issueNumber: opts.issueNumber,
          prNumber: opts.prNumber,
          kind: opts.kind,
          forgeKind: opts.forgeKind,
          status: result.status,
          ...(opts.skipLatches ? { skipLatches: opts.skipLatches } : {}),
          ...(excludedCiHandling.size > 0 ? { excludeCiChecks: [...excludedCiHandling] } : {}),
          ...(escalationClaims ? { escalationClaims } : {}),
        },
        followUpGateState
      );
    } catch (err) {
      const { LatchFenceRejected, LatchFenceUnsupported } = await import("./skip_latches.ts");
      if (err instanceof LatchFenceRejected || err instanceof LatchFenceUnsupported) throw err;
      // An answer-round completion write fails closed like legacy so the
      // tick surfaces instead of silently dropping the handling; the grant
      // itself is preserved by the latch write, so no second grant follows.
      if (followUpGateState?.answerGrant !== undefined) throw err;
      // Fail-open: handled markers are best-effort.
    }
    await abandonPiWorkerTerminalProvenance(piProvenanceOpts, result, log);
    if ((opts.kind === "follow-up" || opts.kind === "conflict") && opts.prNumber !== undefined) {
      const rawDescription = await resolveWorkerPrBody(store, workdir, log, prSeed);
      const refreshed = await refreshPiWorkerPrBody({
        api: opts.api,
        owner: opts.owner,
        repo: opts.repo,
        prNumber: opts.prNumber,
        issueNumber: opts.issueNumber,
        description: rawDescription,
        remaining: store.getPrRemaining(),
        runner: { type: "pi", model: hop.route.name },
        secrets: workerPublishSecrets(opts.config.giteaToken, []),
        ...(piClosingKeyword !== undefined ? { closingKeyword: piClosingKeyword } : {}),
        ...(opts.headSha ? { fallbackHeadSha: opts.headSha } : {}),
        ...(piVerifyNote !== undefined ? { verifyNote: piVerifyNote } : {}),
        log,
      });
      await maybeQueuePiBodyOnlyReview({
        api: opts.api,
        owner: opts.owner,
        repo: opts.repo,
        prNumber: opts.prNumber,
        result,
        kind: opts.kind,
        refreshed,
        fallbackHeadSha: opts.headSha,
        botUsername: opts.config.botUsername,
        reviewQueue: opts.reviewQueue,
        log,
      });
    }
    await settleCompletedHold(result.status);
    return result;
  } catch (err) {
    const { handlePiConflictThrowForJob } = await import("./pi_conflict_cap.ts");
    await handlePiConflictThrowForJob(opts, conflictPinned, piInPublish, err);
    throw err;
  } finally {
    await release?.cleanup().catch(() => undefined);
  }
}

// biome-ignore format: compact first-PR context for the file-size ratchet.
function piFirstPrContextOf(opts: PiWorkerJobOptions, savePi: PiPersist, log: (m: string) => void): PiFirstPrContext { return { api: opts.api, owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber, botUsername: opts.config.botUsername, giteaToken: opts.config.giteaToken, defaultBranch: opts.defaultBranch, configRequiredOwners: opts.config.configRequiredOwners, ownerConfig: opts.config, forgeKind: opts.forgeKind, automergeRepos: opts.automergeRepos, automergeEnabled: opts.automergeEnabled, trustedSenderLogins: opts.trustedSenderLogins, log, savePi, provenance: opts.provenance, provenanceJob: opts.provenanceJob, firstPrPublications: opts.firstPrPublications, generation: opts.generation, pickupLabel: opts.pickupLabel, resolvedPickupLabel: opts.resolvedPickupLabel, title: opts.title, body: opts.body, revalidateLease: opts.revalidateLease, abortSignal: opts.abortSignal, prevError: opts.prevError, nowMs: () => nowMsOf(opts.seams), random: opts.seams?.random }; }

async function publishPiWorkerRelease(
  opts: PiWorkerJobOptions & {
    savePi: PiPersist;
    stamp: PiAttemptStamp;
    hopRoute: PiResolvedRoute;
    log: (message: string) => void;
    prBody: string;
    prRemaining?: readonly RemainingItem[] | null | undefined;
    closingKeyword?: string;
    verifyNote?: string;
    provenanceCollector?: ProvenanceCollector;
    conflictPinned?: { headSha: string; baseSha: string };
    gitCredentials?: PiParentGitCredentials;
  },
  release: PiWorkerCheckout,
  workdir: string
): Promise<ImplementResult | FollowUpResult | ConflictResult> {
  const gitName = process.env.JUMI_GIT_NAME?.trim() || "jumi";
  const gitEmail = process.env.JUMI_GIT_EMAIL?.trim() || "jumi@localhost";
  // Parent-written JUMI_FEEDBACK.md (and any other sentinel the session may
  // have touched) must never be committed or pushed: strip the shared
  // sentinel list exactly as the legacy follow-up/implement/conflict paths do
  // before checking porcelain. Otherwise the feedback file alone makes
  // piCommitAll dirty and produces a feedback-only commit.
  await stripSentinels(workdir, [...JUMI_SENTINEL_FILES]);
  if (opts.kind === "conflict") {
    const defaultBranch = await piResolveConflictDefaultBranch({
      defaultBranch: opts.defaultBranch,
      owner: opts.owner,
      repo: opts.repo,
      api: opts.api,
    });
    const checked = await checkPiConflictPreCommit({
      workdir,
      env: release.env,
      defaultBranch,
      ...(opts.gitCredentials ? { credentials: opts.gitCredentials } : {}),
      ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    });
    if (!checked.ok) {
      await piAbortMerge(workdir, release.env, opts.abortSignal);
      await opts.savePi({ kind: "error", error: checked.reason, piAttempt: opts.stamp });
      if (opts.conflictPinned) {
        const { settlePiConflictSkipForJob } = await import("./pi_conflict_cap.ts");
        return settlePiConflictSkipForJob(opts, opts.conflictPinned, { status: "skipped", reason: checked.reason });
      }
      return { status: "skipped", reason: checked.reason };
    }
  }
  const dirty = await piCommitAll(
    workdir,
    release.env,
    opts.title?.trim() ? opts.title.trim() : `jumi pi ${opts.kind} ${opts.owner}/${opts.repo}#${opts.issueNumber}`,
    { name: gitName, email: gitEmail },
    opts.abortSignal,
    opts.gitCredentials
  );
  if (!dirty) {
    if (opts.kind === "conflict") {
      const defaultBranch = await piResolveConflictDefaultBranch({
        defaultBranch: opts.defaultBranch,
        owner: opts.owner,
        repo: opts.repo,
        api: opts.api,
      });
      const noChanges = await checkPiConflictNoChanges(
        {
          workdir,
          env: release.env,
          defaultBranch,
          ...(opts.conflictPinned?.baseSha ? { pinnedBaseSha: opts.conflictPinned.baseSha } : {}),
          ...(opts.gitCredentials ? { credentials: opts.gitCredentials } : {}),
          ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
          settlement: {
            savePi: opts.savePi,
            stamp: opts.stamp,
            log: opts.log,
            prevError: opts.prevError ?? null,
            nowMs: () => nowMsOf(opts.seams),
          },
        },
        async (reason) => {
          await opts.savePi({ kind: "error", error: reason, piAttempt: opts.stamp });
        }
      );
      if (noChanges) {
        const { settlePiConflictSkipForJob } = await import("./pi_conflict_cap.ts");
        return settlePiConflictSkipForJob(opts, opts.conflictPinned, noChanges);
      }
    }
    await opts.savePi({ kind: "skip", reason: "pi worker: no changes", piAttempt: opts.stamp });
    if (opts.kind === "conflict") {
      const { clearPiConflictThrowForJob } = await import("./pi_conflict_cap.ts");
      await clearPiConflictThrowForJob(opts).catch(() => undefined);
      return { status: "up-to-date" };
    }
    return { status: "no-changes" };
  }
  if (opts.kind === "conflict") {
    const defaultBranch = await piResolveConflictDefaultBranch({
      defaultBranch: opts.defaultBranch,
      owner: opts.owner,
      repo: opts.repo,
      api: opts.api,
    });
    const caughtUp = await checkAndCatchUpPiConflict(
      {
        workdir,
        env: release.env,
        defaultBranch,
        ...(opts.conflictPinned?.baseSha ? { pinnedBaseSha: opts.conflictPinned.baseSha } : {}),
        ...(opts.gitCredentials ? { credentials: opts.gitCredentials } : {}),
        ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
        settlement: {
          savePi: opts.savePi,
          stamp: opts.stamp,
          log: opts.log,
          prevError: opts.prevError ?? null,
          nowMs: () => nowMsOf(opts.seams),
        },
        commitMessage: opts.title?.trim() ?? `jumi pi ${opts.kind} ${opts.owner}/${opts.repo}#${opts.issueNumber}`,
        author: { name: gitName, email: gitEmail },
      },
      async (reason) => {
        await opts.savePi({ kind: "error", error: reason, piAttempt: opts.stamp });
      }
    );
    if (caughtUp) {
      const { settlePiConflictSkipForJob } = await import("./pi_conflict_cap.ts");
      return settlePiConflictSkipForJob(opts, opts.conflictPinned, caughtUp);
    }
  }
  // Release over the session-written checkout: the release env keeps the
  // push credential, and the shared wrapper disables repository-configured
  // command execution (jumi#1143).
  const run = (args: string[], cwd: string) =>
    opts.abortSignal
      ? runPiParentGit(args, { cwd, env: release.env, credentials: opts.gitCredentials, signal: opts.abortSignal })
      : runPiParentGit(args, { cwd, env: release.env, credentials: opts.gitCredentials });
  // Legacy refuses to push when the tip tracks scratch or staged inputs
  // (fixes for #333 and #421): the same refusal applies here so a tracked
  // `.jumi-tmp` or `.jumi-attachments` path can never be published, even when
  // the session's own edit is legitimate.
  const configuredGit = (
    args: string[],
    gitOpts: { cwd: string; env: Record<string, string | undefined> }
  ): Promise<string> => run(args, gitOpts.cwd);
  if (await tipTracksEngineScratch(configuredGit, { cwd: workdir, env: release.env })) {
    const reason = engineScratchTrackedReason(release.branch);
    await opts.savePi({ kind: "skip", reason, piAttempt: opts.stamp });
    return { status: "skipped", reason };
  }
  if (await tipTracksAttachments(configuredGit, { cwd: workdir, env: release.env })) {
    const reason = attachmentsTrackedReason(release.branch);
    await opts.savePi({ kind: "skip", reason, piAttempt: opts.stamp });
    return { status: "skipped", reason };
  }
  if (opts.kind !== "implement") {
    let livePr: { autoMergeEnabled?: boolean } | undefined;
    const published = await guardAndPushPiWorkerBranch({
      getPR: (
        opts.api as unknown as { getPR: (o: string, r: string, n: number) => Promise<import("./ports.ts").Pull> }
      ).getPR.bind(opts.api),
      owner: opts.owner,
      repo: opts.repo,
      ...(opts.prNumber !== undefined ? { prNumber: opts.prNumber } : {}),
      kind: opts.kind,
      ...(opts.headSha !== undefined ? { jobHeadSha: opts.headSha } : {}),
      ...(release.headSha !== undefined ? { checkoutHeadSha: release.headSha } : {}),
      onLivePr: (pr) => {
        livePr = pr;
      },
      log: opts.log,
      run,
      workdir,
      branch: release.branch,
      skipPush: opts.seams?.skipPush === true,
      pushConfirm: pushConfirmForJobOpts(opts as never),
    });
    if (published.status === "skipped") {
      await opts.savePi({ kind: "skip", reason: published.reason, piAttempt: opts.stamp });
      return { status: "skipped", reason: published.reason };
    }
    // Cancellation-only post-push auto-merge file check (jumi#1596): after
    // the guarded Git publication landed, before later bookkeeping. Skipped
    // publications, failed pushes and `skipPush` never reach this recheck.
    if (opts.seams?.skipPush !== true && opts.prNumber !== undefined) {
      await cancelAutomergeAfterPiPush({
        api: opts.api as never,
        forgeKind: opts.forgeKind ?? "gitea",
        owner: opts.owner,
        repo: opts.repo,
        prNumber: opts.prNumber,
        automergeRepos: opts.automergeRepos,
        ...(opts.automergeEnabled !== undefined ? { automergeEnabled: opts.automergeEnabled } : {}),
        ...(opts.trustedSenderLogins !== undefined ? { trustedSenderLogins: opts.trustedSenderLogins } : {}),
        ...(opts.config.ownerRequired !== undefined ? { ownerRequired: opts.config.ownerRequired } : {}),
        ...(opts.config.ownerPolicy !== undefined ? { ownerPolicy: opts.config.ownerPolicy } : {}),
        ...(livePr !== undefined ? { livePr } : {}),
        botUsername: opts.config.botUsername,
        log: opts.log,
      }).catch((err) => {
        opts.log(
          `pi ${opts.kind} automerge check failed for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`
        );
      });
    }
  } else if (!opts.seams?.skipPush) {
    if (isPiFirstPrRecoveryApplicable(opts)) {
      // biome-ignore format: compact first-PR handoff for the file-size ratchet.
      return publishPiFirstPrAfterCommit({ ...piFirstPrContextOf(opts, opts.savePi, opts.log), runGit: (a, c) => run(a, c), workdir, branch: release.branch, description: opts.prBody, remaining: opts.prRemaining, ...(opts.closingKeyword !== undefined ? { closingKeyword: opts.closingKeyword } : {}), ...(opts.gitCredentials ? { preparePush: () => opts.gitCredentials!.ensureFresh(opts.abortSignal) } : {}), verifyNote: opts.verifyNote, stamp: opts.stamp, contributors: opts.provenanceCollector?.getContributors() ?? [], publisher: opts.provenanceCollector?.getPublisher() ?? null });
    }
    await run(["push", "origin", release.branch], workdir);
  }
  let firstClosingKeyword = opts.closingKeyword;
  let firstDefaultBranch = opts.defaultBranch;
  if (opts.kind === "implement") {
    if (firstDefaultBranch === undefined) {
      try {
        firstDefaultBranch = (await (opts.api as IssueApi).getRepo(opts.owner, opts.repo)).default_branch;
      } catch {
        firstDefaultBranch = undefined;
      }
    }
    if (firstClosingKeyword === undefined && firstDefaultBranch !== undefined) {
      firstClosingKeyword = await loadPiImplementClosingKeyword({
        api: opts.api,
        owner: opts.owner,
        repo: opts.repo,
        defaultBranch: firstDefaultBranch,
        log: opts.log,
      });
    }
  }
  const body =
    opts.kind === "implement"
      ? buildPiFirstPrBody({
          issueNumber: opts.issueNumber,
          description: opts.prBody,
          remaining: opts.prRemaining,
          runner: { type: "pi", model: opts.hopRoute.name },
          secrets: workerPublishSecrets(opts.config.giteaToken, []),
          ...(firstClosingKeyword !== undefined ? { closingKeyword: firstClosingKeyword } : {}),
          ...(opts.verifyNote !== undefined ? { verifyNote: opts.verifyNote } : {}),
        })
      : opts.prBody;
  // Verify outcome is trusted parent text (jumi#904/#1110): the review prompt
  // already includes the PR body as `<body>`, so the owned receipt inside the
  // fenced region is the review context too.
  if (opts.kind === "implement") {
    const base = firstDefaultBranch ?? (await (opts.api as IssueApi).getRepo(opts.owner, opts.repo)).default_branch;
    const pr = await (opts.api as IssueApi).createPullRequest(opts.owner, opts.repo, {
      title: opts.title?.trim() || `jumi pi implement #${opts.issueNumber}`,
      body,
      head: release.branch,
      base,
    });
    await markIssueWorkPrOpenedForActiveLease(opts.log);
    // Same new-PR auto-merge policy as the legacy implement path: ask the
    // forge to arm eligible PRs. A refusal stays visible through the
    // scheduler's own sticky note and never fails the published PR.
    try {
      await scheduleAutomergeForNewPr({
        api: opts.api as unknown as Parameters<typeof scheduleAutomergeForNewPr>[0]["api"],
        forgeKind: opts.forgeKind ?? "gitea",
        owner: opts.owner,
        repo: opts.repo,
        prNumber: pr.number,
        baseBranch: base,
        automergeRepos: opts.automergeRepos,
        botUsername: opts.config.botUsername,
        ...(opts.automergeEnabled !== undefined ? { automergeEnabled: opts.automergeEnabled } : {}),
        ...(opts.trustedSenderLogins !== undefined ? { trustedSenderLogins: opts.trustedSenderLogins } : {}),
        issueNumber: opts.issueNumber,
        log: opts.log,
      });
    } catch (err) {
      opts.log(
        `pi implement automerge scheduling failed for ${opts.owner}/${opts.repo}#${pr.number}: ${errorMessage(err)}`
      );
    }
    await opts.savePi({
      kind: "markdown",
      markdown: body,
      runner: `pi:${opts.hopRoute.name}`,
      piAttempt: opts.stamp,
    });
    opts.log(`pi implement opened ${pr.html_url}`);
    return { status: "pr", htmlUrl: pr.html_url, prNumber: pr.number };
  }
  const prNumber = opts.prNumber!;
  const pr = await (opts.api as unknown as { getPR: (o: string, r: string, n: number) => Promise<Pull> }).getPR(
    opts.owner,
    opts.repo,
    prNumber
  );
  if (opts.kind === "conflict" && opts.conflictPinned) {
    const { recordPiConflictPushForJob } = await import("./pi_conflict_cap.ts");
    await recordPiConflictPushForJob(opts, opts.conflictPinned);
  }
  await opts.savePi({
    kind: "markdown",
    markdown: `Pi ${opts.kind} pushed to ${release.branch}.`,
    runner: `pi:${opts.hopRoute.name}`,
    piAttempt: opts.stamp,
  });
  return { status: "pushed", prNumber, htmlUrl: pr.html_url };
}
