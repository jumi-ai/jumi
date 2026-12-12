import { automergeAdmissionFor, isAutomergeAdmissionError } from "./automerge_admission.ts";
import { clearRecoveryReopen, isRecoveryPullReopen, maybeMarkIssueClosed } from "./board_recovery_closure.ts";
import { deleteCheckpointForIssueViaForge } from "./checkpoint.ts";
import {
  parseWorkflowJobPayload,
  shouldEnqueueSiblingCheckReview,
  shouldEnqueueWorkflowJobFollowUp,
  shouldEnqueueWorkflowJobReview,
} from "./ci_webhook.ts";
import { webhookWakeDeliveryFallback } from "./followup_wake_causes.ts";
import {
  parseIssueCommentPayload,
  parsePullRejectedPayload,
  requireSenderPush,
  shouldEnqueueIssueCommentFollowUpWithTrust,
  shouldEnqueuePullAssign,
  shouldEnqueuePullRejectedFollowUpWithTrust,
} from "./followup_webhook.ts";
import { extractClosingIssueNumbers, type IssueApi, upsertWorkerComment } from "./gitea_issues.ts";
import { settleHeldCancelThroughGate } from "./hold_cancel.ts";
import {
  blockedIssueJobsToEnqueue,
  isDependencyWakeAction,
  isPullWaitClearAction,
  parseIssuesPayload,
  pullWaitClearJobsToEnqueue,
  shouldEnqueueIssue,
} from "./issue_webhook.ts";
import { isReleaseCandidateSkipReason, tryReleaseMaintainerHold } from "./maintainer_hold_release.ts";
import { normalizeBlankTrustedSenders, withIssueAuthorPermission } from "./permissions.ts";
import { parsePushPayload, shouldEnqueuePushConflicts } from "./push_webhook.ts";
import type { EnqueueResult } from "./queue.ts";
import { resolveRepoPolicy } from "./repo_policy.ts";
import { isRepoUnreadableMergedLoad } from "./repo_settings.ts";
import { enqueueCiWakeWithGate } from "./review_gate.ts";
import { isQueueUnavailable, type ReviewJobStore } from "./review_jobs.ts";
import { isKickableSitReason, normalizeSitReason, type RouterSitStore } from "./router_sits.ts";
import type { HoldStatusApi } from "./suggestion_hold.ts";
import type { IssueJob, ReviewJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import { isObjectLike } from "./util/object.ts";
import {
  assertRepositoryPolicy,
  canonicalRepoFullName,
  isDeniedRepoFullName,
  isSameRepoHead,
  isSameRepoOnlyPolicy,
  parsePullRequestPayload,
  peekWebhookAction,
  type WebhookPolicy,
} from "./webhook.ts";
import { settleReviewsForClosedPull } from "./worker_pr_close.ts";

export { settleReviewsForClosedPull };

function deniedReposFor(policy: WebhookPolicy): readonly string[] {
  const anyPolicy = policy as WebhookPolicy & {
    deniedRepos?: readonly string[];
    giteaDeniedRepos?: readonly string[];
    denied?: readonly string[];
  };
  return anyPolicy.deniedRepos ?? anyPolicy.giteaDeniedRepos ?? anyPolicy.denied ?? [];
}

/** Gitea admission before any event-specific forge read, ledger op, or follow-up.
 * Denied or malformed event repository never touches forge/store. Valid
 * out-of-scope is a successful skip; malformed identity is a 400. */
function giteaAdmissionResponse(
  rawBody: Uint8Array,
  policy: WebhookPolicy,
  logger: (message: string) => void
): Response | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    return undefined;
  }
  if (!isObjectLike(parsed)) return undefined;
  const repository = (parsed as { repository?: unknown }).repository;
  if (repository === undefined) return undefined;
  if (!isObjectLike(repository)) {
    logger("invalid webhook payload: missing repository");
    return json(400, { error: "invalid webhook payload" });
  }
  const fullName = (repository as { full_name?: unknown }).full_name;
  if (typeof fullName !== "string" || !fullName) return undefined;
  if (!canonicalRepoFullName(fullName)) {
    logger(`invalid webhook payload: missing repository.full_name`);
    return json(400, { error: "invalid webhook payload" });
  }
  if (isDeniedRepoFullName(fullName, deniedReposFor(policy))) {
    logger(`repository not allowed: ${fullName}`);
    return skipped("repository not allowed", logger);
  }
  return undefined;
}

/** Resolve the authoritative head identity when the payload omits it (opt-in policy).
 * Returns the head full_name when known, undefined when still missing, and throws
 * the forge error so callers map retryable failures to 503. */
async function resolveAuthoritativeHeadFullName(
  api: unknown,
  owner: string,
  repo: string,
  prNumber: number | undefined
): Promise<string | undefined> {
  if (prNumber === undefined || !Number.isFinite(prNumber)) return undefined;
  const getPR = (api as { getPR?: (o: string, r: string, n: number) => Promise<unknown> } | undefined)?.getPR;
  if (typeof getPR !== "function") return undefined;
  const pr = (await (getPR as (o: string, r: string, n: number) => Promise<unknown>).call(
    api,
    owner,
    repo,
    prNumber
  )) as
    | {
        head?: { repo?: { full_name?: unknown } | null } | null;
      }
    | null
    | undefined;
  const fullName = pr?.head?.repo?.full_name;
  return typeof fullName === "string" && fullName ? fullName : undefined;
}

/** Opt-in same-repo-only gate for the direct event repository PR (before work/checkout).
 * Foreign heads skip; missing heads resolve via the authoritative PR when available. */
async function sameRepoOnlyDirectResponse(
  rawBody: Uint8Array,
  policy: WebhookPolicy,
  api: unknown,
  logger: (message: string) => void
): Promise<Response | undefined> {
  if (!isSameRepoOnlyPolicy(policy)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    return undefined;
  }
  if (!isObjectLike(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const repository = record.repository;
  const pull = (record.pull_request ?? record.issue) as
    | { number?: unknown; head?: { repo?: { full_name?: unknown } | null } | null }
    | undefined;
  if (!isObjectLike(repository) || pull === undefined || pull === null || !isObjectLike(pull)) return undefined;
  const baseFullName = (repository as { full_name?: unknown }).full_name;
  if (typeof baseFullName !== "string" || !canonicalRepoFullName(baseFullName)) return undefined;
  const [owner, repo] = baseFullName.trim().split("/");
  if (!owner || !repo) return undefined;
  const head = (pull as { head?: unknown }).head;
  const headFullName =
    head !== null && typeof head === "object" && head !== undefined
      ? ((head as { repo?: { full_name?: unknown } | null }).repo?.full_name as unknown)
      : undefined;
  if (typeof headFullName === "string" && headFullName) {
    if (!isSameRepoHead(headFullName, owner.trim(), repo.trim())) {
      logger("skipped fork pull request");
      return skipped("fork pull request", logger);
    }
    return undefined;
  }
  // Missing head identity: resolve from the authoritative PR when available.
  const prNumber =
    typeof (pull as { number?: unknown }).number === "number"
      ? ((pull as { number: number }).number as number)
      : undefined;
  // Ordinary issue implementation begins from the admitted repo default branch: no head needed.
  if (prNumber === undefined) return undefined;
  try {
    const resolved = await resolveAuthoritativeHeadFullName(api, owner.trim(), repo.trim(), prNumber);
    if (resolved === undefined) {
      logger("skipped fork pull request");
      return skipped("fork pull request", logger);
    }
    if (!isSameRepoHead(resolved, owner.trim(), repo.trim())) {
      logger("skipped fork pull request");
      return skipped("fork pull request", logger);
    }
  } catch (err) {
    if (isQueueUnavailable(err)) throw err;
    logger("skipped fork pull request");
    return skipped("fork pull request", logger);
  }
  return undefined;
}

export type WorkerWebhookPolicy = WebhookPolicy & {
  botUsername: string;
  followupIgnoreLogins?: readonly string[];
  trustedSenderLogins?: readonly string[];
  ignoreConflictsLabel?: string;
  pickupLabel?: string;
  automergeRepos?: readonly string[];
  automergeEnabled?: boolean;
  forgeKind?: string;
};

function sameTrustedList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

/**
 * Resolve the effective per-repository worker policy from one
 * default-branch settings read. Missing, invalid, or unreadable files fall
 * back to the deployment policy. Never throws. Gitea ignores `pickup_label`.
 */
export async function effectiveWorkerPolicyForRepo(
  api:
    | {
        getRepoFile?: (
          owner: string,
          repo: string,
          path: string,
          ref: string
        ) => Promise<{ found: boolean; content?: string }>;
        /**
         * Owner-file branch lookup: required for `<owner>/.jumi` inheritance
         * in the settings read. Without it the read fails closed instead of
         * silently skipping owner inheritance.
         */
        getRepo(owner: string, repo: string): Promise<{ default_branch?: string }>;
      }
    | undefined,
  owner: string,
  repo: string,
  defaultBranch: string | undefined | null,
  basePolicy: WorkerWebhookPolicy,
  log?: (message: string) => void
): Promise<WorkerWebhookPolicy> {
  const branch = typeof defaultBranch === "string" && defaultBranch.trim() ? defaultBranch.trim() : "";
  const fallbackTrusted = normalizeBlankTrustedSenders(basePolicy.trustedSenderLogins);
  const fallback =
    fallbackTrusted === basePolicy.trustedSenderLogins
      ? basePolicy
      : { ...basePolicy, trustedSenderLogins: fallbackTrusted };
  if (!api || typeof api.getRepoFile !== "function" || !branch) {
    try {
      const { loadOwnerTrustedSenders, effectiveTrustedSenderLoginsWithOwner } = await import("./owner_trust.ts");
      const ownerTrusted = await loadOwnerTrustedSenders(api as never, owner, log);
      if (ownerTrusted === undefined) return fallback;
      const trustedSenderLogins = effectiveTrustedSenderLoginsWithOwner(
        fallback.trustedSenderLogins,
        { state: "missing" },
        ownerTrusted
      );
      if (sameTrustedList(trustedSenderLogins, fallback.trustedSenderLogins)) return fallback;
      return { ...fallback, trustedSenderLogins };
    } catch (ownerErr) {
      const { isOwnerFileUnreadableError: isOwnerErr } = await import("./repo_settings.ts");
      if (isOwnerErr(ownerErr)) return { ...fallback, trustedSenderLogins: [] };
      return fallback;
    }
  }
  const policy = await resolveRepoPolicy(
    { api, owner, repo, ref: branch },
    {
      trustedSenderLogins: basePolicy.trustedSenderLogins,
      followupIgnoreLogins: basePolicy.followupIgnoreLogins,
      ignoreConflictsLabel: basePolicy.ignoreConflictsLabel,
      blockingQuestionAuthors: undefined,
      maxFollowupRounds: 0,
      maxConflictRounds: 0,
    },
    { onUnreadable: "fallback" }
  );
  if (policy.status === "invalid") {
    log?.(`repo settings invalid for ${owner}/${repo}@${branch}: ${policy.error}`);
    if (sameTrustedList(policy.trustedSenderLogins, fallback.trustedSenderLogins)) return fallback;
    return { ...fallback, trustedSenderLogins: policy.trustedSenderLogins };
  }
  if (policy.status === "unreadable") {
    log?.(`repo settings unreadable for ${owner}/${repo}@${branch}: ${policy.error}`);
    if (sameTrustedList(policy.trustedSenderLogins, fallback.trustedSenderLogins)) return fallback;
    return { ...fallback, trustedSenderLogins: policy.trustedSenderLogins };
  }
  if (policy.status !== "ok") {
    if (sameTrustedList(policy.trustedSenderLogins, fallback.trustedSenderLogins)) return fallback;
    return { ...fallback, trustedSenderLogins: policy.trustedSenderLogins };
  }
  if (isRepoUnreadableMergedLoad(policy.load)) {
    log?.(
      `repo settings unreadable for ${owner}/${repo}@${branch}: repository file unreadable, owner defaults apply with safeguards`
    );
  }
  return {
    ...basePolicy,
    trustedSenderLogins: policy.trustedSenderLogins,
    followupIgnoreLogins: policy.followupIgnoreLogins,
    ignoreConflictsLabel: policy.ignoreConflictsLabel,
  };
}

interface WorkerWebhookQueue {
  enqueue(job: IssueJob): EnqueueResult | Promise<EnqueueResult>;
}

type WorkerWebhookApi = Pick<IssueApi, "listOpenPulls" | "getIssue" | "getRepo"> &
  Partial<
    Pick<
      IssueApi,
      | "listIssueBlocks"
      | "listRepoIssues"
      | "getPR"
      | "getCollaboratorPermission"
      | "getAppPermissions"
      | "listPullCommits"
      | "listCommitStatuses"
      | "listCheckRuns"
      | "deleteGitRef"
      | "getRepoFile"
      | "addIssueAssignees"
      | "addIssueLabel"
      | "findStickyIssueComment"
      | "createIssueComment"
      | "updateIssueComment"
      | "listIssueComments"
      | "listPullReviews"
      | "listPullReviewComments"
      | "getBranch"
      | "scheduleAutoMerge"
      | "cancelAutoMerge"
    >
  > &
  Partial<
    Pick<import("./ports.ts").Forge, "getPRFiles" | "listIssueTimeline" | "createCommitStatus" | "compareCommits">
  > & {
    rememberInstallation?: (installationId: string, owner?: string, repo?: string) => void;
  };

interface WorkerReviewQueue {
  enqueue(job: ReviewJob, opts?: import("./review_jobs.ts").EnqueueReviewOpts): EnqueueResult | Promise<EnqueueResult>;
}

export interface HandleWorkerWebhookDeps {
  queue: WorkerWebhookQueue;
  review?: WorkerReviewQueue;
  /** Single-slot strict-refresh store; preferred over the cast on `review`. */
  strictSlots?: import("./strict_refresh_queue.ts").StrictRefreshSlotStore;
  /**
   * Durable automerge-cancel verification store (issue #839). Optional like
   * `strictSlots`; absent preserves today's inline webhook behavior exactly.
   */
  automergeReconcile?: import("./automerge_reconcile.ts").AutomergeReconcileStore;
  api?: WorkerWebhookApi;
  cancel?: (owner: string, repo: string, issueNumber: number) => Promise<{ key: string; cancelled: true }>;
  logger?: (message: string) => void;
  sits?: RouterSitStore;
  /** Previous-round handoff notes; deleted when an issue closes. Best-effort. */
  handoffs?: Pick<import("./handoff.ts").HandoffStore, "deleteForIssue">;
  /** Full forge for router-side CI gating (pending -> waiting). */
  ciApi?: Pick<
    import("./review.ts").ReviewApi,
    "listCommitStatuses" | "listCheckRuns" | "listActionJobs" | "getActionJobLogs" | "getRepo"
  >;
  ciHome?: string;
  /**
   * Signed review-block verification material: the webhook secret the
   * review publisher signs with plus the expected forge identity. Absent
   * verifies nothing and consumers fall back to the legacy text classifier.
   */
  reviewTrust?: {
    webhookSecret?: string;
    forgeIdentity?: string;
    giteaUrl?: string;
  };
}

/** Gitea HookEventType.Event() maps issues/issue_assign/issue_label/issue_milestone → "issues". */
export function isIssuesWebhookEvent(event: string | null, eventType: string | null): boolean {
  return event === "issues" || event === "issue_assign" || eventType === "issues" || eventType === "issue_assign";
}

const FOLLOWUP_EVENTS = new Set([
  "issue_comment",
  "pull_request_comment",
  "pull_request_rejected",
  "pull_request_review_comment",
  "pull_request_review_rejected",
]);

export function isFollowUpWebhookEvent(event: string | null, eventType: string | null): boolean {
  if (event === "pull_request") return false;
  return FOLLOWUP_EVENTS.has(event ?? "") || FOLLOWUP_EVENTS.has(eventType ?? "");
}

export function isPushWebhookEvent(event: string | null, eventType: string | null): boolean {
  return event === "push" || eventType === "push";
}

export function isWorkflowJobWebhookEvent(event: string | null, eventType: string | null): boolean {
  return event === "workflow_job" || eventType === "workflow_job";
}

function isCommitStatusWebhookEvent(event: string | null, eventType: string | null): boolean {
  return event === "status" || eventType === "status";
}

export function isPullAssignWebhookEvent(event: string | null, eventType: string | null): boolean {
  return event === "pull_request" || event === "pull_request_assign" || eventType === "pull_request_assign";
}

export function isWorkerWebhookEvent(event: string | null, eventType: string | null): boolean {
  return (
    isIssuesWebhookEvent(event, eventType) ||
    isFollowUpWebhookEvent(event, eventType) ||
    isPushWebhookEvent(event, eventType) ||
    isWorkflowJobWebhookEvent(event, eventType) ||
    isPullAssignWebhookEvent(event, eventType)
  );
}

function isPullRejectedEvent(event: string | null, eventType: string | null): boolean {
  return (
    event === "pull_request_rejected" ||
    eventType === "pull_request_rejected" ||
    eventType === "pull_request_review_rejected"
  );
}

function isPullRequestPayloadFollowUp(event: string | null, eventType: string | null): boolean {
  if (event === "pull_request" || event === "issue_comment") return false;
  return (
    isPullRejectedEvent(event, eventType) ||
    event === "pull_request_comment" ||
    eventType === "pull_request_review_comment"
  );
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function skipped(reason: string, logger: (message: string) => void): Response {
  logger(`skipped ${reason}`);
  return json(202, { skipped: reason });
}

async function rememberSkipSit(
  sits: RouterSitStore | undefined,
  owner: string | undefined,
  repo: string | undefined,
  number: number | undefined,
  reason: string,
  logger: (message: string) => void
): Promise<Response | undefined> {
  if (!sits || !owner || !repo || number == null || !Number.isFinite(number)) return undefined;
  // Push is out of scope and never touches sits. Unknown reasons never grow a kick button.
  const code = normalizeSitReason(reason);
  if (!code || !isKickableSitReason(code)) return undefined;
  try {
    await sits.remember(owner, repo, number, code);
  } catch (err) {
    if (isQueueUnavailable(err)) {
      logger(`queue unavailable: ${(err as Error).message}`);
      return json(503, { error: "queue unavailable" });
    }
    logger(`sit remember failed: ${errorMessage(err)}`);
    return json(503, { error: "queue unavailable" });
  }
  return undefined;
}

async function clearSitForEnqueue(
  sits: RouterSitStore | undefined,
  owner: string,
  repo: string,
  number: number,
  logger: (message: string) => void
): Promise<Response | undefined> {
  if (!sits) return undefined;
  try {
    await sits.clear(owner, repo, number);
    // A close/merge retires the PR-backed wait even when the answer never
    // arrived. Best-effort: missing detail on old images is a no-op.
    await sits.clearMaintainerWait?.(owner, repo, number);
  } catch (err) {
    if (isQueueUnavailable(err)) {
      logger(`queue unavailable: ${(err as Error).message}`);
      return json(503, { error: "queue unavailable" });
    }
    logger(`sit clear failed: ${errorMessage(err)}`);
    return json(503, { error: "queue unavailable" });
  }
  return undefined;
}

/** Best-effort checkpoint cleanup when a PR closes: the PR's own ref plus any
 * issue it closes (jumi closer bodies say `Fixes #N`). Deleting a missing ref
 * is not an error; failures are logged once and never fail the webhook. */
async function deleteCheckpointsForPrCloseBestEffort(
  api: WorkerWebhookApi | undefined,
  owner: string,
  repo: string,
  prNumber: number,
  body: string | null | undefined,
  logger: (message: string) => void
): Promise<void> {
  if (!api?.deleteGitRef) return;
  const targets = new Set<number>([prNumber, ...extractClosingIssueNumbers({ number: prNumber, body } as never)]);
  for (const issueNumber of targets) {
    await deleteCheckpointForIssueViaForge(api, owner, repo, issueNumber, { log: logger });
  }
}

async function deleteCheckpointForCancelBestEffort(
  api: WorkerWebhookApi | undefined,
  owner: string,
  repo: string,
  issueNumber: number,
  logger: (message: string) => void
): Promise<void> {
  if (!api?.deleteGitRef) return;
  await deleteCheckpointForIssueViaForge(api, owner, repo, issueNumber, { log: logger });
}

function wakeFailedResponse(err: unknown, logger: (message: string) => void): Response {
  if (isQueueUnavailable(err)) {
    logger(`queue unavailable: ${err.message}`);
    return json(503, { error: "queue unavailable" });
  }
  logger(`failed to wake waiting issues: ${errorMessage(err)}`);
  return json(503, { error: "failed to wake waiting issues" });
}

function cancelKey(owner: string, repo: string, issueNumber: number): string {
  return `${owner}/${repo}#${issueNumber}`;
}

/** Stable follow-up delivery: the original forge header when present, else a raw-body digest. */
function stableFollowUpDelivery(
  delivery: string,
  rawBody: Uint8Array,
  eventFamily: string,
  opts?: { forgeDeliveryId?: string | null }
): string {
  const header = opts ? (opts.forgeDeliveryId ?? null) : delivery;
  if (header) return header;
  return webhookWakeDeliveryFallback(eventFamily, rawBody);
}

function isFollowUpJob(job: Pick<IssueJob, "mode">): boolean {
  return (job as { mode?: string }).mode === "follow-up";
}

function enqueueLogLine(result: EnqueueResult, key: string, delivery: string): string {
  const verb = result.queued ? "queued" : result.deferred ? "deferred" : "deduped";
  return `${verb} ${result.deferred ? `${key} deferred` : key} delivery=${delivery}`;
}

async function enqueueJobList(
  jobs: IssueJob[],
  queue: WorkerWebhookQueue,
  _delivery: string,
  logger: (message: string) => void,
  sits?: RouterSitStore
): Promise<Response> {
  if (jobs.length === 1) {
    const job = jobs[0];
    if (!job) return skipped("no waiting issues to wake", logger);
    const result: EnqueueResult = await queue.enqueue(job);
    logger(enqueueLogLine(result, result.key, job.delivery));
    if (result.queued && sits) {
      const cleared = await clearSitForEnqueue(sits, job.owner, job.repo, job.issueNumber, logger);
      if (cleared) return cleared;
    }
    return json(202, result);
  }
  const keys: string[] = [];
  for (const job of jobs) {
    const result: EnqueueResult = await queue.enqueue(job);
    keys.push(result.key);
    logger(enqueueLogLine(result, result.key, job.delivery));
    if (result.queued && sits) {
      const cleared = await clearSitForEnqueue(sits, job.owner, job.repo, job.issueNumber, logger);
      if (cleared) return cleared;
    }
  }
  return json(202, { queued: true, keys });
}

async function wakeJobsFromPull(
  payload: ReturnType<typeof parsePullRequestPayload>,
  delivery: string,
  policy: WorkerWebhookPolicy,
  deps: HandleWorkerWebhookDeps,
  logger?: (message: string) => void
): Promise<IssueJob[]> {
  if (!deps.api) return [];
  const partials = await pullWaitClearJobsToEnqueue(payload, policy, deps.api, logger);
  const receivedAt = new Date().toISOString();
  const jobs: IssueJob[] = [];
  for (const partial of partials) {
    jobs.push({ ...(await withIssueAuthorPermission(partial, deps.api)), delivery, receivedAt });
  }
  return jobs;
}

export async function cancelLedgerWorkerJobs(opts: {
  store: Pick<ReviewJobStore, "cancelQueuedForIssue" | "clearIssueSkipLatch" | "skipLatches">;
  api: Pick<IssueApi, "findStickyIssueComment" | "createIssueComment" | "updateIssueComment"> &
    Partial<HoldStatusApi> &
    // biome-ignore lint/suspicious/noExplicitAny: fresh-evidence reads need the full forge; fakes vary.
    Record<string, any>;
  owner: string;
  repo: string;
  issueNumber: number;
  botUsername: string;
  logger?: (message: string) => void;
  defaultBranch?: string;
  deploymentTrusted?: readonly string[];
  deploymentIgnore?: readonly string[];
  deploymentBlocking?: readonly string[];
  configRequiredOwners?: readonly string[] | Set<string> | Record<string, string | undefined> | undefined | null;
  /** Explicit required-owner flag for the owner denial; wins over `configRequiredOwners` (allowlist never decides). */
  ownerRequired?: boolean;
  /** Legacy deployment allowlist field; ignored for the required-owner decision. */
  ownerPolicy?: import("./owner_settings.ts").OwnerPolicy;
  reviewTrust?: HandleWorkerWebhookDeps["reviewTrust"];
}): Promise<{ key: string; cancelled: true }> {
  const key = cancelKey(opts.owner, opts.repo, opts.issueNumber);
  // A held suggestion `pending` must resolve before the latch wipe below destroys the only record of it.
  // Routes through the shared hold-settlement gate with fresh evidence: an unanswered maintainer hold stays
  // pending and unknown evidence never becomes success. Best-effort, never throws.
  await settleHeldCancelThroughGate({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    issueNumber: opts.issueNumber,
    latches: opts.store.skipLatches,
    latchKey: { owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber },
    botUsername: opts.botUsername,
    defaultBranch: opts.defaultBranch,
    deploymentTrusted: opts.deploymentTrusted,
    deploymentIgnore: opts.deploymentIgnore,
    deploymentBlocking: opts.deploymentBlocking,
    configRequiredOwners: opts.configRequiredOwners,
    ...(opts.ownerRequired !== undefined ? { ownerRequired: opts.ownerRequired } : {}),
    ...(opts.ownerPolicy ? { ownerPolicy: opts.ownerPolicy } : {}),
    log: (message) => opts.logger?.(message),
    reason: "unassigned",
    ...(opts.reviewTrust
      ? {
          trust: {
            ...opts.reviewTrust,
            owner: opts.owner,
            repo: opts.repo,
            log: (message: string) => opts.logger?.(message),
          },
        }
      : {}),
  });
  await opts.store.clearIssueSkipLatch(opts.owner, opts.repo, opts.issueNumber);
  const cancelled = await opts.store.cancelQueuedForIssue(opts.owner, opts.repo, opts.issueNumber);
  // Queued rows settle here, so the router posts `stopped` for them. Leased
  // rows are only marked cancel_requested (not counted above): the running
  // one-shot job posts `stopped` itself when it observes the mark and
  // settles via markCancelled.
  if (cancelled > 0) {
    try {
      await upsertWorkerComment(opts.api, opts.owner, opts.repo, opts.issueNumber, opts.botUsername, "stopped");
    } catch (err) {
      opts.logger?.(`stopped comment failed ${key}: ${errorMessage(err)}`);
    }
  }
  return { key, cancelled: true };
}

export async function handleWorkerWebhookEvent(
  rawBody: Uint8Array,
  event: string | null,
  eventType: string | null,
  delivery: string,
  policy: WorkerWebhookPolicy,
  deps: HandleWorkerWebhookDeps,
  opts?: { forgeDeliveryId?: string | null }
): Promise<Response> {
  const logger = deps.logger ?? ((message: string) => console.log(message));
  const followupDelivery = stableFollowUpDelivery(delivery, rawBody, event ?? eventType ?? "webhook", opts);
  if (event === "ping" || eventType === "ping") return json(200, { ok: true });
  // Gitea admission before any event-specific forge read, ledger op, or follow-up.
  {
    const admission = giteaAdmissionResponse(rawBody, policy, logger);
    if (admission) return admission;
  }
  try {
    const sameRepo = await sameRepoOnlyDirectResponse(rawBody, policy, deps.api, logger);
    if (sameRepo) return sameRepo;
  } catch (err) {
    if (isQueueUnavailable(err)) {
      logger(`queue unavailable: ${errorMessage(err)}`);
      return json(503, { error: "queue unavailable" });
    }
    logger(`skipped fork pull request`);
    return skipped("fork pull request", logger);
  }
  // Per-PR auto-merge override labels on a Jumi PR schedule or cancel without
  // enqueueing worker work. GitHub sends labeled/unlabeled; Gitea sends
  // pull_request_label/issue_label with label_updated/label_cleared. The bot's
  // own copy event is ignored. Falls through when the event is not an
  // automerge label on a Jumi PR.
  {
    const action = peekWebhookAction(rawBody);
    if (action === "labeled" || action === "unlabeled" || action === "label_updated" || action === "label_cleared") {
      const forgeKind = (policy as { forgeKind?: string }).forgeKind ?? "gitea";
      const admission = automergeAdmissionFor(deps, rawBody, forgeKind, delivery, opts);
      try {
        const { tryHandleAutomergeLabelEvent } = await import("./automerge_webhook.ts");
        const handled = await tryHandleAutomergeLabelEvent({
          rawBody,
          policy: { ...policy, forgeKind },
          api: deps.api,
          log: logger,
          ...(admission ? { ...admission } : {}),
          strictRefreshSlots: deps.strictSlots,
        });
        if (handled.handled) return json(202, { queued: false, reason: handled.reason });
      } catch (err) {
        // A failed admission write bypasses the fall-through: the 503 keeps
        // the delivery unmarked so the forge retry is processed, not deduped.
        if (isAutomergeAdmissionError(err)) {
          logger(`automerge admission failed: ${errorMessage(err)}`);
          return json(503, { error: "queue unavailable" });
        }
        logger(`automerge label webhook failed: ${errorMessage(err)}`);
      }
    }
  }
  // Gitea 1.27: PR assignment is pull_request_assign; X-Gitea-Event is still pull_request.
  // Handle only assigned/unassigned. Any other pull_request action skips 202, never 400.
  if (isPullAssignWebhookEvent(event, eventType)) {
    const action = peekWebhookAction(rawBody);
    // Reopen means open again: drop the closed marker (worker-only deploys).
    // A synchronize push is not reopen evidence on its own: pushes to the
    // head branch also arrive for closed pulls, so only an open-state
    // synchronize clears.
    if (
      action === "opened" ||
      action === "reopened" ||
      action === "ready_for_review" ||
      action === "synchronize" ||
      action === "synchronized"
    ) {
      // Parse failures stay best-effort; a failed clear answers 503 so the
      // forge retries instead of acking 202 behind a stale suppression.
      let payload: ReturnType<typeof parsePullRequestPayload> | undefined;
      try {
        payload = parsePullRequestPayload(rawBody);
      } catch {
        payload = undefined;
      }
      if (payload && isRecoveryPullReopen(payload.action, payload.pull_request.state)) {
        try {
          await clearRecoveryReopen(deps.sits, payload.repository.full_name, payload.pull_request.number);
        } catch (err) {
          logger(`queue unavailable: ${(err as Error).message}`);
          return json(503, { error: "queue unavailable" });
        }
      }
    }
    if (action === "opened") {
      try {
        const payload = parsePullRequestPayload(rawBody);
        const { shouldEnqueueTakeoverForOpenedPull } = await import("./takeover.ts");
        const [owner, repo] = payload.repository.full_name.split("/");
        if (!owner || !repo) return skipped("invalid webhook payload", logger);
        try {
          assertRepositoryPolicy(payload.repository, policy);
        } catch (err) {
          logger(`repository not allowed: ${errorMessage(err)}`);
          return skipped("repository not allowed", logger);
        }
        const decision = await shouldEnqueueTakeoverForOpenedPull({
          // No forge reads happen without `getRepoFile`; the empty fallback keeps
          // the file-API-less path missing instead of failing the webhook.
          api: deps.api ?? ({} as never),
          forgeKind: (policy as { forgeKind?: string }).forgeKind ?? "gitea",
          owner,
          repo,
          prNumber: payload.pull_request.number,
          prTitle: payload.pull_request.title,
          prDraft: payload.pull_request.draft,
          prState: payload.pull_request.state,
          prMerged: payload.pull_request.merged,
          prAuthorLogin: payload.pull_request.user?.login,
          prHeadRef: payload.pull_request.head?.ref ?? "",
          prHeadSha: payload.pull_request.head?.sha ?? "",
          prHeadRepoFullName: payload.pull_request.head?.repo?.full_name,
          defaultBranch: payload.repository.default_branch,
          cloneUrl: payload.repository.clone_url,
          htmlUrl: payload.pull_request.html_url,
          updatedAt: payload.pull_request.updated_at,
          prBody: payload.pull_request.body,
          botUsername: policy.botUsername,
          trustedSenderLogins: policy.trustedSenderLogins,
          action,
          log: (message) => logger(message),
        });
        if (decision.type === "skip") return skipped(decision.reason, logger);
        const jobDelivery = isFollowUpJob(decision.job) ? followupDelivery : delivery;
        const job = { ...decision.job, delivery: jobDelivery, receivedAt: new Date().toISOString() };
        const result = await deps.queue.enqueue(job);
        logger(enqueueLogLine(result, result.key, job.delivery));
        if (result.queued && deps.sits) {
          const cleared = await clearSitForEnqueue(deps.sits, job.owner, job.repo, job.issueNumber, logger);
          if (cleared) return cleared;
        }
        return json(202, result);
      } catch (err) {
        if (isQueueUnavailable(err)) {
          logger(`queue unavailable: ${(err as Error).message}`);
          return json(503, { error: "queue unavailable" });
        }
        logger(`invalid webhook payload: ${errorMessage(err)}`);
        return json(400, { error: "invalid webhook payload" });
      }
    }
    if (action !== "assigned" && action !== "unassigned" && !isPullWaitClearAction(action)) {
      return skipped(
        action ? `unsupported action ${action}` : `unsupported event ${event ?? eventType ?? "pull_request"}`,
        logger
      );
    }
    try {
      const payload = parsePullRequestPayload(rawBody);
      if (action === "closed" || action === "merged") {
        assertRepositoryPolicy(payload.repository, policy);
        {
          const [owner, repo] = payload.repository.full_name.split("/");
          if (owner && repo) {
            await deleteCheckpointsForPrCloseBestEffort(
              deps.api,
              owner,
              repo,
              payload.pull_request.number,
              payload.pull_request.body,
              logger
            );
          }
        }
        // Handoffs are keyed by issue number, not PR number: a PR close must
        // not delete an unrelated issue's note that shares the number.
        // Issue close cleans the right key on the issues closed path.
        try {
          const jobs = await wakeJobsFromPull(payload, delivery, policy, deps, logger);
          if (jobs.length === 0) {
            // Close or merge that needs no kick removes the record. A
            // deferred close settled nothing (transient forge read): return
            // 503 so the forge retries instead of acking 202 and stranding
            // the close. The sit clear waits for the retry's durable settle.
            if (deps.sits) {
              const [owner, repo] = payload.repository.full_name.split("/");
              const prNumber = payload.pull_request.number;
              if (owner && repo) {
                const settled = await settleReviewsForClosedPull(
                  deps.sits,
                  deps.review,
                  owner,
                  repo,
                  prNumber,
                  logger,
                  {
                    api: deps.api,
                  }
                );
                if (settled.deferred) {
                  return json(503, { error: "close deferred: forge unavailable" });
                }
                const cleared = await clearSitForEnqueue(deps.sits, owner, repo, prNumber, logger);
                if (cleared) return cleared;
              }
            } else {
              const [owner, repo] = payload.repository.full_name.split("/");
              const prNumber = payload.pull_request.number;
              if (owner && repo) {
                const settled = await settleReviewsForClosedPull(
                  undefined,
                  deps.review,
                  owner,
                  repo,
                  prNumber,
                  logger,
                  {
                    api: deps.api,
                  }
                );
                if (settled.deferred) {
                  return json(503, { error: "close deferred: forge unavailable" });
                }
              }
            }
            return skipped(action ? `unsupported action ${action}` : "no waiting issues to wake", logger);
          }
          // The pull itself is closed even when blocked issues wake: mark it
          // so the board hides its requeue row. The woken issue rows are separate.
          // A deferred close settled nothing (transient forge read): return
          // 503 so the forge retries instead of acking 202 and stranding
          // the close. The woken jobs wait for the retry's durable settle.
          try {
            const [owner, repo] = payload.repository.full_name.split("/");
            const prNumber = payload.pull_request.number;
            if (owner && repo) {
              const settled = await settleReviewsForClosedPull(deps.sits, deps.review, owner, repo, prNumber, logger, {
                api: deps.api,
              });
              if (settled.deferred) {
                return json(503, { error: "close deferred: forge unavailable" });
              }
            }
          } catch (settleErr) {
            if (isQueueUnavailable(settleErr)) {
              logger(`queue unavailable: ${errorMessage(settleErr)}`);
              return json(503, { error: "queue unavailable" });
            }
            // Best-effort marker only; the enqueue below owns the response.
          }
          return await enqueueJobList(jobs, deps.queue, delivery, logger, deps.sits);
        } catch (err) {
          // Dependency-wake lookup failures must not skip the close settle:
          // the pull is still closed, so cancel review/worker rows first.
          try {
            const [owner, repo] = payload.repository.full_name.split("/");
            const prNumber = payload.pull_request.number;
            if (owner && repo) {
              const settled = await settleReviewsForClosedPull(deps.sits, deps.review, owner, repo, prNumber, logger, {
                api: deps.api,
              });
              if (settled.deferred) {
                return json(503, { error: "close deferred: forge unavailable" });
              }
            }
          } catch (settleErr) {
            if (isQueueUnavailable(settleErr)) {
              logger(`queue unavailable: ${errorMessage(settleErr)}`);
              return json(503, { error: "queue unavailable" });
            }
            // Best-effort settle only; the wake failure owns the response.
          }
          return wakeFailedResponse(err, logger);
        }
      }
      const [paOwner, paRepo] = payload.repository.full_name.split("/");
      const effectivePaPolicy =
        paOwner && paRepo
          ? await effectiveWorkerPolicyForRepo(
              deps.api,
              paOwner,
              paRepo,
              payload.repository.default_branch,
              policy,
              logger
            )
          : policy;
      const decision = await requireSenderPush(
        await shouldEnqueuePullAssign(payload, effectivePaPolicy, deps.api, logger),
        deps.api,
        payload.sender?.login,
        effectivePaPolicy.trustedSenderLogins
      );
      if (decision.type === "skip") {
        const [owner, repo] = payload.repository.full_name.split("/");
        if (owner && repo) {
          const remembered = await rememberSkipSit(
            deps.sits,
            owner,
            repo,
            payload.pull_request.number,
            decision.reason,
            logger
          );
          if (remembered) return remembered;
        }
        return skipped(decision.reason, logger);
      }
      if (decision.type === "cancel") {
        const result = deps.cancel
          ? await deps.cancel(decision.owner, decision.repo, decision.issueNumber)
          : { key: cancelKey(decision.owner, decision.repo, decision.issueNumber), cancelled: true as const };
        await deleteCheckpointForCancelBestEffort(
          deps.api,
          decision.owner,
          decision.repo,
          decision.issueNumber,
          logger
        );
        logger(`cancelled ${result.key}`);
        if (deps.sits) {
          const cleared = await clearSitForEnqueue(
            deps.sits,
            decision.owner,
            decision.repo,
            decision.issueNumber,
            logger
          );
          if (cleared) return cleared;
        }
        try {
          const jobs = await wakeJobsFromPull(payload, delivery, policy, deps, logger);
          if (jobs.length > 0) return await enqueueJobList(jobs, deps.queue, delivery, logger, deps.sits);
        } catch (err) {
          return wakeFailedResponse(err, logger);
        }
        return json(202, result);
      }
      const job: IssueJob = {
        ...decision.job,
        delivery: isFollowUpJob(decision.job) ? followupDelivery : delivery,
        receivedAt: new Date().toISOString(),
      };
      const result: EnqueueResult = await deps.queue.enqueue(job);
      logger(enqueueLogLine(result, result.key, job.delivery));
      if (result.queued && deps.sits) {
        const cleared = await clearSitForEnqueue(deps.sits, job.owner, job.repo, job.issueNumber, logger);
        if (cleared) return cleared;
      }
      return json(202, result);
    } catch (err) {
      if (isQueueUnavailable(err)) {
        logger(`queue unavailable: ${err.message}`);
        return json(503, { error: "queue unavailable" });
      }
      logger(`invalid webhook payload: ${errorMessage(err)}`);
      return json(400, { error: "invalid webhook payload" });
    }
  }
  // Gitea 1.27: assignment uses X-Gitea-Event=issues and X-Gitea-Event-Type=issue_assign.
  // Accept either header so a proxy that copies Event-Type into Event still works.
  if (isCommitStatusWebhookEvent(event, eventType)) {
    if (!deps.review || !deps.api) return skipped(`unsupported event ${event ?? eventType ?? "status"}`, logger);
    try {
      // Jumi's own review turning green on a behind PR wakes the refresh
      // without waiting for the next target-branch push (issue #900). Any
      // other finish falls through to the sibling-check path, which skips
      // the review's own status. The wake is durable before the 202: a forge
      // error mid-wake records an admit-next obligation the tick retries.
      const { enqueueStrictRefreshForGreenReview } = await import("./strict_refresh.ts");
      const { strictSlotsFor } = await import("./strict_refresh_queue.ts");
      const strictSlots = strictSlotsFor(deps);
      const greenWake = await enqueueStrictRefreshForGreenReview({
        rawBody,
        delivery,
        api: deps.api as never,
        policy: policy as never,
        ...(strictSlots ? { slots: strictSlots } : {}),
        followUpLedgers: [deps.review, deps.queue],
        log: logger,
        enqueue: (job) => deps.queue.enqueue(job),
      });
      if (greenWake.outcome === "queued" || greenWake.outcome === "deferred") {
        return json(202, { queued: greenWake.outcome === "queued", ...(greenWake.key ? { key: greenWake.key } : {}) });
      }
      const decision = await shouldEnqueueSiblingCheckReview(rawBody, "status", policy, deps.api, logger);
      if (decision.type === "skip") return skipped(decision.reason, logger);
      const receivedAt = new Date().toISOString();
      const reviewResults: EnqueueResult[] = [];
      const ciHome = deps.ciHome ?? "/data";
      for (const partial of decision.jobs) {
        const gated = await enqueueCiWakeWithGate(
          deps.review,
          { ...partial, delivery, receivedAt },
          { ciApi: deps.ciApi as never, conflictApi: deps.api as never, home: ciHome, logger }
        );
        if ("waiting" in gated) {
          logger(`waiting ${gated.key} delivery=${delivery}`);
          continue;
        }
        const result = gated;
        reviewResults.push(result);
        logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${delivery}`);
        if (result.queued && deps.sits) {
          const cleared = await clearSitForEnqueue(deps.sits, partial.owner, partial.repo, partial.prNumber, logger);
          if (cleared) return cleared;
        }
      }
      if (reviewResults.length === 1 && reviewResults[0]) return json(202, reviewResults[0]);
      if (reviewResults.length > 0) return json(202, { queued: true, keys: reviewResults.map((item) => item.key) });
      return skipped("CI still pending", logger);
    } catch (err) {
      if (isQueueUnavailable(err)) {
        logger(`queue unavailable: ${err.message}`);
        return json(503, { error: "queue unavailable" });
      }
      logger(`status webhook failed: ${errorMessage(err)}`);
      return json(500, { error: "internal error" });
    }
  }
  if (!isWorkerWebhookEvent(event, eventType)) {
    return skipped(`unsupported event ${event ?? eventType ?? "unknown"}`, logger);
  }

  if (isWorkflowJobWebhookEvent(event, eventType)) {
    if (!deps.api) return skipped("not an in-scope jumi pull request", logger);
    let payload: ReturnType<typeof parseWorkflowJobPayload>;
    try {
      payload = parseWorkflowJobPayload(rawBody);
    } catch {
      return skipped("malformed workflow_job payload", logger);
    }
    try {
      const receivedAt = new Date().toISOString();
      const decision = await shouldEnqueueWorkflowJobFollowUp(payload, policy, deps.api, logger);
      const keys: string[] = [];
      if (decision.type === "enqueue") {
        for (const partial of decision.jobs) {
          const job: IssueJob = {
            ...partial,
            delivery: isFollowUpJob(partial) ? followupDelivery : delivery,
            receivedAt,
          };
          const result: EnqueueResult = await deps.queue.enqueue(job);
          keys.push(result.key);
          logger(enqueueLogLine(result, result.key, job.delivery));
          if (result.queued && deps.sits) {
            const cleared = await clearSitForEnqueue(deps.sits, job.owner, job.repo, job.issueNumber, logger);
            if (cleared) return cleared;
          }
        }
      }
      const reviewResults: EnqueueResult[] = [];
      if (deps.review) {
        const reviewDecision = await shouldEnqueueWorkflowJobReview(payload, policy, deps.api, logger);
        if (reviewDecision.type === "enqueue") {
          const ciHome = deps.ciHome ?? "/data";
          for (const partial of reviewDecision.jobs) {
            const gated = await enqueueCiWakeWithGate(
              deps.review,
              { ...partial, delivery, receivedAt },
              { ciApi: deps.ciApi as never, conflictApi: deps.api as never, home: ciHome, logger }
            );
            if ("waiting" in gated) {
              logger(`waiting ${gated.key} delivery=${delivery}`);
              continue;
            }
            const result: EnqueueResult = gated;
            reviewResults.push(result);
            logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${delivery}`);
            if (result.queued && deps.sits) {
              const cleared = await clearSitForEnqueue(
                deps.sits,
                partial.owner,
                partial.repo,
                partial.prNumber,
                logger
              );
              if (cleared) return cleared;
            }
          }
        }
      }
      if (keys.length > 0) return json(202, { queued: true, keys });
      if (reviewResults.length === 1 && reviewResults[0]) return json(202, reviewResults[0]);
      if (reviewResults.length > 1) return json(202, { queued: true, keys: reviewResults.map((item) => item.key) });
      if (reviewResults.length === 0 && deps.review) {
        // All review wakes are still waiting for CI: no Job yet, not a skip.
        const waitingSkip = decision.type === "skip" ? decision.reason : "CI still pending";
        // Keep the follow-up keys response when follow-ups were queued; otherwise
        // report the CI wait so the delivery is visible but not counted as done.
        if (keys.length === 0) return skipped(waitingSkip, logger);
      }
      return skipped(decision.type === "skip" ? decision.reason : "no matching pull request", logger);
    } catch (err) {
      if (isQueueUnavailable(err)) {
        logger(`queue unavailable: ${err.message}`);
        return json(503, { error: "queue unavailable" });
      }
      logger(`workflow job webhook failed: ${errorMessage(err)}`);
      return json(500, { error: "internal error" });
    }
  }

  if (isPushWebhookEvent(event, eventType)) {
    if (!deps.api) return skipped("no managed jumi PRs", logger);
    let payload: ReturnType<typeof parsePushPayload>;
    try {
      payload = parsePushPayload(rawBody);
    } catch {
      return skipped("malformed push payload", logger);
    }
    try {
      const decision = await shouldEnqueuePushConflicts(payload, policy, deps.api, logger);
      const receivedAt = new Date().toISOString();
      const keys: string[] = [];
      if (decision.type === "enqueue") {
        for (const partial of decision.jobs) {
          const job: IssueJob = {
            ...partial,
            delivery: isFollowUpJob(partial) ? followupDelivery : delivery,
            receivedAt,
          };
          const result: EnqueueResult = await deps.queue.enqueue(job);
          keys.push(result.key);
          logger(enqueueLogLine(result, result.key, job.delivery));
        }
      }
      // Wake shared-failure waiters whose first just merged: merge-only jobs
      // that bring the branch up to date, push, and stop.
      try {
        const { shouldEnqueueSharedWaiterMerges } = await import("./push_webhook.ts");
        const ledger = deps.review as unknown as import("./review_jobs.ts").ReviewJobStore | undefined;
        const waiterJobs = await shouldEnqueueSharedWaiterMerges(
          payload,
          policy,
          deps.api,
          ledger?.listSharedFailures ? ledger : undefined,
          logger
        );
        for (const partial of waiterJobs) {
          const job: IssueJob = {
            ...partial,
            delivery: isFollowUpJob(partial) ? followupDelivery : delivery,
            receivedAt,
          };
          const result: EnqueueResult = await deps.queue.enqueue(job);
          keys.push(result.key);
          logger(`${enqueueLogLine(result, result.key, job.delivery)} merge-only`);
        }
      } catch (err) {
        logger(`shared waiter merge wake failed: ${errorMessage(err)}`);
      }
      // Strict refresh for up-to-date branches (no-op when strict is off or
      // unknown). Same merge-only worker path, no model. GitHub uses the
      // effective rule and `mergeable_state`; Gitea uses the admin rule or
      // the `.jumi.yml` opt-in plus timeline schedule and compare behind.
      // Single-slot per repo and target branch (see github_webhook).
      try {
        const { shouldEnqueueStrictRefreshOnPush, strictPendingFollowUpChecker } = await import("./strict_refresh.ts");
        const { strictSlotsFor } = await import("./strict_refresh_queue.ts");
        const strictSlots = strictSlotsFor(deps);
        const [pushOwner, pushRepo] = (payload.repository?.full_name ?? "").split("/");
        const strictPending =
          pushOwner && pushRepo ? strictPendingFollowUpChecker(pushOwner, pushRepo, deps.review) : undefined;
        // Review-last opt-in (issue #1100): resolve the default-branch
        // `.jumi.yml` here and thread it to admission.
        let strictReviewLast = false;
        try {
          const { resolveReviewLastEnabled } = await import("./strict_refresh_review_last.ts");
          if (pushOwner && pushRepo) {
            strictReviewLast = await resolveReviewLastEnabled({
              api: deps.api as never,
              owner: pushOwner,
              repo: pushRepo,
              defaultBranch: payload.repository?.default_branch ?? "",
              log: logger,
            });
          }
        } catch {
          strictReviewLast = false;
        }
        const strict = await shouldEnqueueStrictRefreshOnPush(
          payload,
          policy as never,
          deps.api,
          logger,
          strictSlots,
          undefined,
          strictPending,
          strictReviewLast
        );
        for (const partial of strict.jobs) {
          const job: IssueJob = {
            ...partial,
            delivery: isFollowUpJob(partial) ? followupDelivery : delivery,
            receivedAt,
          };
          const result: EnqueueResult = await deps.queue.enqueue(job);
          if (strictSlots && job.prNumber && job.headSha) {
            const branch =
              typeof payload.ref === "string" && payload.ref.startsWith("refs/heads/")
                ? payload.ref.slice("refs/heads/".length)
                : "";
            if (branch)
              await strictSlots
                .clearPending(job.owner, job.repo, branch, job.prNumber, job.headSha)
                .catch(() => undefined);
          }
          keys.push(result.key);
          logger(`${enqueueLogLine(result, result.key, job.delivery)} strict-refresh`);
        }
      } catch (err) {
        logger(`strict refresh wake failed: ${errorMessage(err)}`);
      }
      // Merge-conflict target-push reconcile (jumi#1099): a push to the PR's
      // actual target (including a non-default target) can clear a real
      // conflict without a new head SHA. Re-enqueue parked conflict waits
      // through the ordinary CI gate; same-SHA dedupe promotes, not swallows.
      // Production wake path for Gitea target pushes is this `push` handler
      // (`handleWorkerWebhookEvent` via the worker router).
      try {
        if (deps.review && deps.api) {
          const { wakeConflictWaitsForPush } = await import("./review_conflict.ts");
          const [pushOwner, pushRepo] = (payload.repository?.full_name ?? "").split("/");
          if (pushOwner && pushRepo) {
            const reconciled = await wakeConflictWaitsForPush({
              pushRef: payload.ref,
              owner: pushOwner,
              repo: pushRepo,
              api: deps.api as never,
              review: deps.review as never,
              ciHome: deps.ciHome ?? "/data",
              logger,
            });
            if (reconciled.woken > 0 || reconciled.kept > 0) {
              logger(
                `conflict push reconcile ${pushOwner}/${pushRepo}@${payload.ref} woken=${reconciled.woken} kept=${reconciled.kept}`
              );
              if (keys.length === 0) return json(202, { queued: reconciled.woken > 0 });
            }
          }
        }
      } catch (err) {
        logger(`conflict push reconcile failed: ${errorMessage(err)}`);
      }
      if (keys.length > 0) return json(202, { queued: true, keys });
      if (decision.type === "skip") return skipped(decision.reason, logger);
      return skipped("no managed jumi PRs", logger);
    } catch (err) {
      if (isQueueUnavailable(err)) {
        logger(`queue unavailable: ${err.message}`);
        return json(503, { error: "queue unavailable" });
      }
      logger(`push webhook failed: ${errorMessage(err)}`);
      return json(500, { error: "internal error" });
    }
  }

  try {
    if (isFollowUpWebhookEvent(event, eventType)) {
      const eventName = event ?? eventType ?? "issue_comment";
      let rawPayload:
        | {
            repository?: { full_name?: string; default_branch?: string };
            issue?: { number?: number };
            pull_request?: { number?: number };
          }
        | undefined;
      try {
        rawPayload = JSON.parse(new TextDecoder().decode(rawBody)) as {
          repository?: { full_name?: string; default_branch?: string };
          issue?: { number?: number };
          pull_request?: { number?: number };
        };
      } catch {
        rawPayload = undefined;
      }
      let effectiveFollowupPolicy = policy;
      try {
        const fullName = rawPayload?.repository?.full_name;
        const [fuOwner, fuRepo] = (fullName ?? "").split("/");
        if (fuOwner && fuRepo) {
          effectiveFollowupPolicy = await effectiveWorkerPolicyForRepo(
            deps.api,
            fuOwner,
            fuRepo,
            rawPayload?.repository?.default_branch,
            policy,
            logger
          );
        }
      } catch {
        // Fall back to the deployment policy.
      }
      const decision = isPullRequestPayloadFollowUp(event, eventType)
        ? await shouldEnqueuePullRejectedFollowUpWithTrust(
            parsePullRejectedPayload(rawBody),
            effectiveFollowupPolicy,
            eventName,
            undefined,
            deps.api
          )
        : await shouldEnqueueIssueCommentFollowUpWithTrust(
            parseIssueCommentPayload(rawBody),
            effectiveFollowupPolicy,
            eventName,
            undefined,
            deps.api
          );
      if (decision.type === "skip") {
        const fullName = rawPayload?.repository?.full_name;
        const [owner, repo] = (fullName ?? "").split("/");
        const prNumber = rawPayload?.pull_request?.number ?? rawPayload?.issue?.number;
        if (owner && repo && typeof prNumber === "number" && isReleaseCandidateSkipReason(decision.reason)) {
          try {
            const parsed = JSON.parse(new TextDecoder().decode(rawBody)) as {
              sender?: { login?: string };
              repository?: { default_branch?: string };
            };
            const release = await tryReleaseMaintainerHold({
              api: deps.api as never,
              owner,
              repo,
              prNumber,
              senderLogin: parsed.sender?.login,
              botUsername: effectiveFollowupPolicy.botUsername,
              trustedSenderLogins: effectiveFollowupPolicy.trustedSenderLogins,
              followupIgnoreLogins: effectiveFollowupPolicy.followupIgnoreLogins,
              defaultBranch: parsed.repository?.default_branch ?? rawPayload?.repository?.default_branch,
              logger,
              ...(deps.reviewTrust
                ? {
                    trust: {
                      ...deps.reviewTrust,
                      owner,
                      repo,
                      prNumber,
                      log: logger,
                    },
                  }
                : {}),
            });
            if (release.outcome === "released") {
              if (deps.sits) {
                try {
                  await deps.sits.clear(owner, repo, prNumber);
                } catch (err) {
                  logger(`sit clear failed: ${errorMessage(err)}`);
                }
                try {
                  await deps.sits.clearMaintainerWait?.(owner, repo, prNumber);
                } catch (err) {
                  logger(`maintainer wait clear failed: ${errorMessage(err)}`);
                }
              }
              return json(202, { released: true, key: `${owner}/${repo}#${prNumber}` });
            }
            if (release.reason !== decision.reason) {
              const remembered = await rememberSkipSit(deps.sits, owner, repo, prNumber, release.reason, logger);
              if (remembered) return remembered;
              return skipped(release.reason, logger);
            }
          } catch {
            // Fall through to the original skip below.
          }
        }
        if (owner && repo && typeof prNumber === "number") {
          const remembered = await rememberSkipSit(deps.sits, owner, repo, prNumber, decision.reason, logger);
          if (remembered) return remembered;
        }
        return skipped(decision.reason, logger);
      }
      const job: IssueJob = {
        ...decision.job,
        delivery: isFollowUpJob(decision.job) ? followupDelivery : delivery,
        receivedAt: new Date().toISOString(),
      };
      const result: EnqueueResult = await deps.queue.enqueue(job);
      logger(enqueueLogLine(result, result.key, job.delivery));
      if (result.queued && deps.sits) {
        const cleared = await clearSitForEnqueue(deps.sits, job.owner, job.repo, job.issueNumber, logger);
        if (cleared) return cleared;
      }
      return json(202, result);
    }

    const payload = parseIssuesPayload(rawBody);
    if (payload.action === "reopened") {
      // A failed clear answers 503 so the forge retries instead of acking
      // 202 behind a stale suppression.
      try {
        await clearRecoveryReopen(deps.sits, payload.repository.full_name, payload.issue.number);
      } catch (err) {
        logger(`queue unavailable: ${(err as Error).message}`);
        return json(503, { error: "queue unavailable" });
      }
    }
    if (payload.action === "closed" || payload.action === "merged") {
      try {
        const owner = payload.repository.full_name.split("/")[0] ?? "";
        const repo = payload.repository.full_name.split("/")[1] ?? "";
        if (owner && repo) {
          if (deps.handoffs) await deps.handoffs.deleteForIssue(owner, repo, payload.issue.number);
          await deleteCheckpointForIssueViaForge(deps.api ?? {}, owner, repo, payload.issue.number, { log: logger });
        }
      } catch {
        // Best-effort handoff/checkpoint cleanup only.
      }
    }
    const [issueOwner, issueRepo] = payload.repository.full_name.split("/");
    const effectiveIssuePolicy =
      issueOwner && issueRepo
        ? await effectiveWorkerPolicyForRepo(
            deps.api,
            issueOwner,
            issueRepo,
            payload.repository.default_branch,
            policy,
            logger
          )
        : policy;
    // Dependency wakes below only re-check work a pusher already picked up; the gate is this event's own trigger.
    const decision = await requireSenderPush(
      shouldEnqueueIssue(payload, effectiveIssuePolicy),
      deps.api,
      payload.sender?.login,
      effectiveIssuePolicy.trustedSenderLogins
    );

    if (decision.type === "cancel") {
      const result = deps.cancel
        ? await deps.cancel(decision.owner, decision.repo, decision.issueNumber)
        : { key: cancelKey(decision.owner, decision.repo, decision.issueNumber), cancelled: true as const };
      await deleteCheckpointForCancelBestEffort(deps.api, decision.owner, decision.repo, decision.issueNumber, logger);
      logger(`cancelled ${result.key}`);
      if (deps.sits) {
        const cleared = await clearSitForEnqueue(
          deps.sits,
          decision.owner,
          decision.repo,
          decision.issueNumber,
          logger
        );
        if (cleared) return cleared;
      }
      return json(202, result);
    }

    const receivedAt = new Date().toISOString();
    const jobs: IssueJob[] = [];
    const seen = new Set<string>();
    const addJob = (partial: Omit<IssueJob, "delivery" | "receivedAt">) => {
      const key = `${partial.owner}/${partial.repo}#${partial.issueNumber}`;
      if (seen.has(key)) return;
      seen.add(key);
      jobs.push({ ...partial, delivery, receivedAt });
    };

    if (decision.type === "enqueue") addJob(await withIssueAuthorPermission(decision.job, deps.api));

    if (isDependencyWakeAction(payload.action) && deps.api?.listIssueBlocks) {
      try {
        const woken = await blockedIssueJobsToEnqueue(payload, effectiveIssuePolicy, {
          listIssueBlocks: deps.api.listIssueBlocks,
          getIssue: deps.api.getIssue,
          getRepo: deps.api.getRepo,
        });
        for (const partial of woken) addJob(await withIssueAuthorPermission(partial, deps.api));
      } catch (err) {
        return wakeFailedResponse(err, logger);
      }
    }

    if (jobs.length === 0) {
      if (decision.type === "skip") {
        // A close that needs no kick removes the record instead of sitting.
        if (payload.action === "closed" || payload.action === "merged") {
          try {
            const { owner, repo } = {
              owner: payload.repository.full_name.split("/")[0] ?? "",
              repo: payload.repository.full_name.split("/")[1] ?? "",
            };
            if (owner && repo && deps.sits) {
              try {
                await maybeMarkIssueClosed(deps.sits, deps.api, owner, repo, payload.issue.number, logger);
              } catch (err) {
                if (isQueueUnavailable(err)) throw err;
                // Best-effort marker only.
              }
              const cleared = await clearSitForEnqueue(deps.sits, owner, repo, payload.issue.number, logger);
              if (cleared) return cleared;
            }
          } catch (err) {
            if (isQueueUnavailable(err)) throw err;
            // Repository policy failures already return 400; never sit here.
          }
          try {
            const owner = payload.repository.full_name.split("/")[0] ?? "";
            const repo = payload.repository.full_name.split("/")[1] ?? "";
            if (owner && repo) {
              if (deps.handoffs) await deps.handoffs.deleteForIssue(owner, repo, payload.issue.number);
              await deleteCheckpointForIssueViaForge(deps.api ?? {}, owner, repo, payload.issue.number, {
                log: logger,
              });
            }
          } catch {
            // Best-effort handoff/checkpoint cleanup only.
          }
          return skipped(decision.reason, logger);
        }
        try {
          const { owner, repo } = {
            owner: payload.repository.full_name.split("/")[0] ?? "",
            repo: payload.repository.full_name.split("/")[1] ?? "",
          };
          if (owner && repo) {
            const remembered = await rememberSkipSit(
              deps.sits,
              owner,
              repo,
              payload.issue.number,
              decision.reason,
              logger
            );
            if (remembered) return remembered;
          }
        } catch {
          // Never sit on repository policy failures.
        }
        return skipped(decision.reason, logger);
      }
      return skipped("no blocked issues to wake", logger);
    }

    // The closed issue itself leaves the recovery board whether or not a
    // dependent wakes; the woken dependent continues under wake rules.
    if (payload.action === "closed" || payload.action === "merged") {
      try {
        const [cOwner, cRepo] = payload.repository.full_name.split("/");
        if (cOwner && cRepo) {
          try {
            await maybeMarkIssueClosed(deps.sits, deps.api, cOwner, cRepo, payload.issue.number, logger);
          } catch (err) {
            if (isQueueUnavailable(err)) throw err;
            // Best-effort marker only; the enqueue below owns the response.
          }
        }
      } catch (err) {
        if (isQueueUnavailable(err)) throw err;
        // Best-effort marker only; the enqueue below owns the response.
      }
    }

    if (jobs.length === 1) {
      const job = jobs[0];
      if (!job) return skipped("no blocked issues to wake", logger);
      const result: EnqueueResult = await deps.queue.enqueue(job);
      logger(enqueueLogLine(result, result.key, job.delivery));
      if (result.queued && deps.sits) {
        const cleared = await clearSitForEnqueue(deps.sits, job.owner, job.repo, job.issueNumber, logger);
        if (cleared) return cleared;
      }
      return json(202, result);
    }

    const keys: string[] = [];
    for (const job of jobs) {
      const result: EnqueueResult = await deps.queue.enqueue(job);
      keys.push(result.key);
      logger(enqueueLogLine(result, result.key, job.delivery));
      if (result.queued && deps.sits) {
        const cleared = await clearSitForEnqueue(deps.sits, job.owner, job.repo, job.issueNumber, logger);
        if (cleared) return cleared;
      }
    }
    return json(202, { queued: true, keys });
  } catch (err) {
    if (isQueueUnavailable(err)) {
      logger(`queue unavailable: ${err.message}`);
      return json(503, { error: "queue unavailable" });
    }
    logger(`invalid webhook payload: ${errorMessage(err)}`);
    return json(400, { error: "invalid webhook payload" });
  }
}
