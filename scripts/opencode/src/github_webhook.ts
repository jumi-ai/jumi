import { hasLabel, type IssueAssignees, type PickupPolicy } from "./assignee.ts";
import { automergeAdmissionFor, isAutomergeAdmissionError } from "./automerge_admission.ts";
import { clearRecoveryReopen, isRecoveryPullReopen, markRecoveryIssueClosed } from "./board_recovery_closure.ts";
import { deleteCheckpointForIssueViaForge } from "./checkpoint.ts";
import {
  parseWorkflowJobPayload,
  shouldEnqueueSiblingCheckReview,
  shouldEnqueueWorkflowJobFollowUp,
  shouldEnqueueWorkflowJobReview,
} from "./ci_webhook.ts";
import { enqueueWorkflowFollowUpsWithHold } from "./followup_ci_hold_router.ts";
import { webhookWakeDeliveryFallback } from "./followup_wake_causes.ts";
import {
  parseIssueCommentPayload,
  parsePullRejectedPayload,
  requireSenderPush,
  shouldEnqueueIssueCommentFollowUpWithTrust,
  shouldEnqueuePullLabel,
  shouldEnqueuePullRejectedFollowUpWithTrust,
} from "./followup_webhook.ts";
import type { ForgeKind } from "./forge.ts";
import { forgeCapabilities } from "./forge_capabilities.ts";
import { isWipOrDraft } from "./gitea_issues.ts";
import { githubInstallationFromPayload } from "./github_auth.ts";
import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import {
  blockedIssueJobsToEnqueue,
  enqueueEligibleBlockedIssue,
  type IssueWebhookDecision,
  isDependencyRemoveAction,
  isDependencyWakeAction,
  issueJobFrom,
  parseIssueDependenciesPayload,
  parseIssuesPayload,
} from "./issue_webhook.ts";
import { wakeIssueWorkForPush } from "./issue_work_wake.ts";
import { isReleaseCandidateSkipReason, tryReleaseMaintainerHold } from "./maintainer_hold_release.ts";
import { normalizeBlankTrustedSenders, withIssueAuthorPermission } from "./permissions.ts";
import { settlePushObligationForAdmittedJob } from "./push_confirm.ts";
import { isPiCleanSkipEnabled } from "./push_conflict_clean_skip.ts";
import { parsePushPayload, shouldEnqueuePushConflicts } from "./push_webhook.ts";
import type { EnqueueResult } from "./queue.ts";
import { resolveRepoPolicy } from "./repo_policy.ts";
import { isOwnerFileUnreadableError, isRepoUnreadableMergedLoad, loadReviewDraftsEnabled } from "./repo_settings.ts";
import { enqueueCiWakeWithGate, enqueueReviewWithCiGate } from "./review_gate.ts";
import { isQueueUnavailable } from "./review_jobs.ts";
import { type RoleHarnessResolver, resolveRoleHarnessSelection } from "./role_harness.ts";
import { normalizeSitReason, type RouterSitStore } from "./router_sits.ts";
import type { GiteaIssuePayload, IssueJob, ReviewJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import { isObjectLike } from "./util/object.ts";
import {
  assertRepositoryPolicy,
  parsePullRequestPayload,
  peekWebhookAction,
  verifyGiteaSignature,
  type WebhookPolicy,
} from "./webhook.ts";
import type { DeliveryDedupe } from "./webhook_delivery.ts";
import type { WorkerHarnessResolver } from "./worker_harness.ts";
import {
  type HandleWorkerWebhookDeps,
  handleWorkerWebhookEvent,
  settleReviewsForClosedPull,
  type WorkerWebhookPolicy,
} from "./worker_webhook.ts";

function sameTrustedList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

const JUMI_LABEL = "jumi";
const GITHUB_ORIGIN = "https://github.com";
const GITHUB_REVIEW_ACTIONS = new Set(["opened", "reopened", "synchronize", "ready_for_review"]);
const GITHUB_FOLLOWUP_EVENTS = new Set(["issue_comment", "pull_request_review", "pull_request_review_comment"]);
const GITHUB_FOLLOWUP_CREATED = new Set(["created", "submitted"]);
const GITHUB_CI_EVENTS = new Set(["workflow_job", "workflow_run"]);
const DEFAULT_GITHUB_FOLLOWUP_IGNORES = ["github-actions[bot]", "dependabot[bot]"];

export type GithubMailboxConfig = {
  forge?: ForgeKind;
  webhookSecret: string;
  githubWebhookSecret?: string;
  maxWebhookBytes: number;
  allowedOrgs: readonly string[];
  allowedRepos: readonly string[];
  botUsername: string;
  followupIgnoreLogins?: readonly string[];
  trustedSenderLogins?: readonly string[];
  ignoreConflictsLabel?: string;
  pickupLabel?: string;
  automergeRepos?: readonly string[];
  automergeEnabled?: boolean;
  /**
   * Router harness fallback for follow-up CI holds. The hold selects the
   * worker Job harness (worker template when configured, otherwise this
   * router mode so single-process deployments keep today's behavior).
   */
  harnessMode?: string;
};

type GithubReviewQueue = {
  enqueue(job: ReviewJob, opts?: import("./review_jobs.ts").EnqueueReviewOpts): EnqueueResult | Promise<EnqueueResult>;
};

export type GithubWebhookDeps = {
  review?: GithubReviewQueue;
  /** Durable ledger store for follow-up CI holds when no review queue carries one. */
  holdStore?: object;
  worker?: HandleWorkerWebhookDeps;
  getPR?: (owner: string, repo: string, index: number) => Promise<{ head: { sha: string } }>;
  logger?: (message: string) => void;
  rememberInstallation?: (installationId: string, owner?: string, repo?: string) => void;
  ciApi?: import("./worker_webhook.ts").HandleWorkerWebhookDeps["ciApi"];
  ciHome?: string;
  /**
   * Selected worker Job harness override for follow-up CI holds (`pi`
   * holds while sibling CI is pending). When absent the worker template is
   * read when configured. Re-evaluated on every delivery; legacy/unknown
   * (including a failed lookup) takes ordinary admission.
   */
  workerHarnessMode?: string | undefined;
  /** Injected worker-harness resolver (tests); a throw admits this wake. */
  resolveWorkerHarness?: WorkerHarnessResolver | undefined;
  /** Selected engine Job harness override for trusted review requests. */
  engineHarnessMode?: string | undefined;
  /** Injected engine-harness resolver (tests); a throw denies the request this wake. */
  resolveEngineHarness?: RoleHarnessResolver | undefined;
  /**
   * Replay guard. Checked only after the HMAC passes, and marked only when
   * the event resolves to a durable 200/202 outcome — a 401, 400, or 503
   * never occupies a slot, so a failed delivery stays retryable.
   */
  deliveryDedupe?: DeliveryDedupe;
};

export type GithubWebhookPolicy = WorkerWebhookPolicy & {
  isPickedUp?: (issue: IssueAssignees) => boolean;
};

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

function reviewSitsFor(deps: GithubWebhookDeps): RouterSitStore | undefined {
  const fromWorker = deps.worker?.sits;
  if (fromWorker) return fromWorker;
  const review = deps.review as { sits?: RouterSitStore } | undefined;
  return review?.sits;
}

async function rememberGithubSkip(
  sits: RouterSitStore | undefined,
  owner: string,
  repo: string,
  number: number,
  reason: string,
  logger: (message: string) => void
): Promise<Response | undefined> {
  const code = normalizeSitReason(reason);
  if (!code) return undefined;
  try {
    await sits?.remember(owner, repo, number, code);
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

async function clearGithubSit(
  sits: RouterSitStore | undefined,
  owner: string,
  repo: string,
  number: number,
  logger: (message: string) => void
): Promise<Response | undefined> {
  if (!sits) return undefined;
  try {
    await sits.clear(owner, repo, number);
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

function cancelKey(owner: string, repo: string, issueNumber: number): string {
  return `${owner}/${repo}#${issueNumber}`;
}

/**
 * Shared `opened` takeover for the GitHub PR-review path. Both the
 * strict-refresh branch and the normal path use it so the two copies cannot
 * drift. Throws on failure; callers decide whether to swallow (strict
 * branch) or return 503/500 (normal path).
 */
async function enqueueGithubTakeoverForOpened(opts: {
  payload: ReturnType<typeof parsePullRequestPayload>;
  jobHeadSha: string;
  action: string;
  policy: GithubWebhookPolicy;
  deps: GithubWebhookDeps;
  delivery: string;
  logger: (message: string) => void;
}): Promise<void> {
  const { enqueueTakeoverForOpenedPull } = await import("./takeover.ts");
  const [o, r] = opts.payload.repository.full_name.split("/");
  if (!o || !r || !opts.deps.worker) return;
  const outcome = await enqueueTakeoverForOpenedPull({
    // No forge reads happen without `getRepoFile`; the empty fallback keeps
    // the file-API-less path missing instead of failing the webhook.
    api: opts.deps.worker.api ?? ({} as never),
    forgeKind: "github",
    owner: o,
    repo: r,
    prNumber: opts.payload.pull_request.number,
    prTitle: opts.payload.pull_request.title,
    prDraft: opts.payload.pull_request.draft,
    prState: opts.payload.pull_request.state,
    prMerged: opts.payload.pull_request.merged,
    prAuthorLogin: opts.payload.pull_request.user?.login,
    prHeadRef: opts.payload.pull_request.head?.ref ?? "",
    prHeadSha: opts.payload.pull_request.head?.sha ?? opts.jobHeadSha,
    prHeadRepoFullName: opts.payload.pull_request.head?.repo?.full_name,
    defaultBranch: opts.payload.repository.default_branch,
    cloneUrl: opts.payload.repository.clone_url,
    htmlUrl: opts.payload.pull_request.html_url,
    updatedAt: opts.payload.pull_request.updated_at,
    prBody: opts.payload.pull_request.body,
    botUsername: opts.policy.botUsername,
    trustedSenderLogins: opts.policy.trustedSenderLogins,
    action: opts.action,
    delivery: `takeover-${opts.delivery}`,
    queue: opts.deps.worker.queue,
    log: (message) => opts.logger(message),
  });
  if (outcome.type === "skipped")
    opts.logger(`takeover skipped ${o}/${r}#${opts.payload.pull_request.number}: ${outcome.reason}`);
}

function githubMailboxSecret(config: GithubMailboxConfig): string {
  if (config.githubWebhookSecret) return config.githubWebhookSecret;
  if (config.forge === "github") return config.webhookSecret;
  return "";
}

export function pickupPolicyForForge(
  forge: ForgeKind | undefined,
  botUsername: string,
  pickupLabel?: string
): PickupPolicy {
  if (!forgeCapabilities(forge).pickupLabelApplies) return { botUsername };
  const label = (pickupLabel ?? "").trim() ? (pickupLabel as string).trim() : JUMI_LABEL;
  if (label.toLowerCase() === JUMI_LABEL) return { botUsername, isPickedUp: hasJumiLabel };
  return { botUsername, isPickedUp: (issue) => hasLabel(issue, label) };
}

export function githubWebhookPolicy(config: GithubMailboxConfig): GithubWebhookPolicy {
  const ignore = new Set([
    ...(config.followupIgnoreLogins ?? []).map((login) => login.toLowerCase()),
    ...DEFAULT_GITHUB_FOLLOWUP_IGNORES.map((login) => login.toLowerCase()),
  ]);
  const pickupLabel = (config.pickupLabel ?? "").trim() ? (config.pickupLabel as string).trim() : JUMI_LABEL;
  const isPickedUp = (issue: IssueAssignees) => hasLabel(issue, pickupLabel);
  return {
    giteaUrl: GITHUB_ORIGIN,
    allowedOrgs: config.allowedOrgs,
    allowedRepos: config.allowedRepos,
    botUsername: config.botUsername,
    followupIgnoreLogins: [...ignore],
    trustedSenderLogins: config.trustedSenderLogins,
    ignoreConflictsLabel: config.ignoreConflictsLabel,
    automergeRepos: config.automergeRepos,
    automergeEnabled: config.automergeEnabled,
    forgeKind: "github",
    pickupLabel,
    isPickedUp,
    // Single-process fallback for the worker-harness hold selection:
    // without a worker template the router keeps its own mode.
    ...(config.harnessMode !== undefined ? { harnessMode: config.harnessMode } : {}),
  };
}

export function hasJumiLabel(issue: IssueAssignees): boolean {
  return hasLabel(issue, JUMI_LABEL);
}

function pickupLabelForPolicy(policy: { pickupLabel?: string } | undefined): string {
  const raw = policy?.pickupLabel;
  return typeof raw === "string" && raw.trim() ? raw.trim() : JUMI_LABEL;
}

function isJumiLabel(label: { name?: string } | string | null | undefined, pickupLabel?: string): boolean {
  const name = typeof label === "string" ? label : (label?.name ?? "");
  const needle = (pickupLabel ?? "").trim() ? (pickupLabel as string).trim() : JUMI_LABEL;
  return name.toLowerCase() === needle.toLowerCase();
}

export function isGithubBotSender(sender: { login?: string; type?: string } | undefined): boolean {
  if (!sender) return false;
  if (sender.type && sender.type.toLowerCase() === "bot") return true;
  return /\[bot\]$/i.test(sender.login ?? "");
}

/**
 * Resolve the effective per-repository webhook policy from one
 * default-branch settings read. Missing, invalid, or unreadable files fall
 * back to the deployment policy (`jumi` pickup, deployer trust/ignore
 * lists). Never throws. Gitea callers ignore the pickup label.
 */
export async function effectiveGithubPolicyForRepo(
  api:
    | {
        getRepoFile?: (
          owner: string,
          repo: string,
          path: string,
          ref: string
        ) => Promise<{ found: boolean; content?: string }>;
        /**
         * Owner-file branch lookup: required for `<owner>/jumi-config` inheritance
         * in the settings read. Without it the read fails closed instead of
         * silently skipping owner inheritance.
         */
        getRepo(owner: string, repo: string): Promise<{ default_branch?: string }>;
      }
    | undefined,
  owner: string,
  repo: string,
  defaultBranch: string | undefined | null,
  basePolicy: GithubWebhookPolicy,
  log?: (message: string) => void
): Promise<GithubWebhookPolicy> {
  const branch = typeof defaultBranch === "string" && defaultBranch.trim() ? defaultBranch.trim() : "";
  const fallbackTrusted = normalizeBlankTrustedSenders(basePolicy.trustedSenderLogins);
  const fallback =
    fallbackTrusted === basePolicy.trustedSenderLogins
      ? basePolicy
      : { ...basePolicy, trustedSenderLogins: fallbackTrusted };
  if (!api || typeof api.getRepoFile !== "function" || !branch) {
    // No repository read possible: the owner default still applies when set.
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
  if (isRepoUnreadableMergedLoad(policy.load)) {
    log?.(
      `repo settings unreadable for ${owner}/${repo}@${branch}: repository file unreadable, owner defaults apply with safeguards`
    );
  }
  // Missing still sets the pickup label (`jumi`) and `isPickedUp`, unlike
  // the worker webhook which returns `basePolicy` unchanged.
  const pickupLabel = policy.pickupLabel;
  const trustedSenderLogins = policy.trustedSenderLogins;
  // `basePolicy.followupIgnoreLogins` already merges the deployer list with
  // the GitHub defaults; the repository list unions on top.
  const followupIgnoreLogins = policy.followupIgnoreLogins;
  const ignoreConflictsLabel = policy.ignoreConflictsLabel;
  return {
    ...basePolicy,
    trustedSenderLogins,
    followupIgnoreLogins,
    ignoreConflictsLabel,
    pickupLabel,
    isPickedUp: (issue) => hasLabel(issue, pickupLabel),
  };
}

function isFactoryBotSender(sender: { login?: string } | undefined, botUsername: string): boolean {
  if (!sender?.login) return false;
  return sender.login.toLowerCase() === botUsername.toLowerCase();
}

function isIgnoredFollowupSender(
  sender: { login?: string } | undefined,
  followupIgnoreLogins: readonly string[] | undefined
): boolean {
  if (!sender?.login) return false;
  const needle = sender.login.toLowerCase();
  for (const login of followupIgnoreLogins ?? []) {
    if (login.toLowerCase() === needle) return true;
  }
  return false;
}

export async function verifyGithubSignature(
  rawBody: Uint8Array,
  secret: string,
  signatureHeader: string | null
): Promise<boolean> {
  if (!secret || !signatureHeader) return false;
  if (!/^sha256=/i.test(signatureHeader.trim())) return false;
  return verifyGiteaSignature(rawBody, secret, signatureHeader);
}

export function shouldEnqueueGithubIssue(
  payload: GiteaIssuePayload,
  policy: WebhookPolicy & { botUsername: string; pickupLabel?: string }
): IssueWebhookDecision {
  const { owner, repo } = assertRepositoryPolicy(payload.repository, policy);
  const pickupLabel = pickupLabelForPolicy(policy);

  if (payload.issue.pull_request != null) {
    return { type: "skip", reason: "pull request issue" };
  }

  if (payload.action === "unlabeled") {
    if (!isJumiLabel(payload.label, pickupLabel)) return { type: "skip", reason: "unlabeled other label" };
    return { type: "cancel", owner, repo, issueNumber: payload.issue.number };
  }

  if (payload.action === "labeled") {
    if (isFactoryBotSender(payload.sender, policy.botUsername)) return { type: "skip", reason: "sender is bot" };
    if (!isJumiLabel(payload.label, pickupLabel)) return { type: "skip", reason: "labeled other label" };
    if (payload.issue.state && payload.issue.state !== "open") {
      return { type: "skip", reason: "issue not open" };
    }
    return {
      type: "enqueue",
      job: issueJobFrom(owner, repo, payload.issue, payload.repository, payload.action),
    };
  }

  return { type: "skip", reason: `unsupported action ${payload.action}` };
}

/**
 * Routine GitHub issue pickup skip: a non-PR issue `labeled` with a label
 * other than the configured pickup label. The bot-sender check in
 * `shouldEnqueueGithubIssue` runs first, so that skip keeps precedence.
 * This final decision leaves the issue's board sit untouched instead of
 * recording a `not-labeled` card. PR label skips keep recording theirs.
 */
function isRoutineLabeledOtherIssueSkip(payload: GiteaIssuePayload, decision: IssueWebhookDecision): boolean {
  return (
    decision.type === "skip" &&
    decision.reason === "labeled other label" &&
    payload.action === "labeled" &&
    payload.issue.pull_request == null
  );
}

function validateGithubReview(
  payload: ReturnType<typeof parsePullRequestPayload>,
  policy: WebhookPolicy,
  opts?: { reviewDrafts?: boolean }
): ReviewJob | { skip: string } {
  if (!GITHUB_REVIEW_ACTIONS.has(payload.action)) {
    return { skip: `unsupported action ${payload.action}` };
  }
  if (!opts?.reviewDrafts && isWipOrDraft(payload.pull_request)) return { skip: "draft or WIP pull request" };
  const { owner, repo } = assertRepositoryPolicy(payload.repository, policy);
  if (!payload.pull_request.head?.sha) throw new Error("Invalid webhook payload: missing pull_request.head.sha");
  if (!payload.pull_request.updated_at) throw new Error("Invalid webhook payload: missing pull_request.updated_at");
  return {
    delivery: "",
    owner,
    repo,
    prNumber: payload.pull_request.number,
    action: payload.action,
    headSha: payload.pull_request.head.sha,
    receivedAt: new Date().toISOString(),
    prUpdatedAt: payload.pull_request.updated_at,
  };
}

function rememberWebhookInstallation(rawBody: Uint8Array, deps: GithubWebhookDeps): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    return;
  }
  const info = githubInstallationFromPayload(parsed);
  if (!info.installationId) return;
  deps.rememberInstallation?.(info.installationId, info.owner, info.repo);
  deps.worker?.api?.rememberInstallation?.(info.installationId, info.owner, info.repo);
}

function encodeJson(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function workflowJobBody(rawBody: Uint8Array): Uint8Array {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(rawBody));
  if (!isObjectLike(parsed)) return rawBody;
  if (parsed.workflow_job != null) return rawBody;
  const run = parsed.workflow_run;
  if (!isObjectLike(run)) return rawBody;
  return encodeJson({
    ...parsed,
    workflow_job: {
      head_sha: run.head_sha,
      head_branch: run.head_branch,
    },
  });
}

function issueCommentBody(rawBody: Uint8Array): Uint8Array {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(rawBody));
  if (!isObjectLike(parsed) || parsed.issue != null) return rawBody;
  const pr = parsed.pull_request;
  if (!isObjectLike(pr)) return rawBody;
  return encodeJson({
    ...parsed,
    issue: {
      ...pr,
      pull_request: {
        url: pr.html_url,
        merged: pr.merged,
        draft: pr.draft,
        html_url: pr.html_url,
      },
    },
  });
}

async function issueCommentPullRequestBody(
  rawBody: Uint8Array,
  parsed: Record<string, unknown>,
  deps: GithubWebhookDeps,
  logger: (message: string) => void
): Promise<Uint8Array | null> {
  const existing = parsed.pull_request;
  if (
    isObjectLike(existing) &&
    isObjectLike(existing.head) &&
    typeof existing.head.ref === "string" &&
    existing.head.ref
  ) {
    return rawBody;
  }
  const issue = parsed.issue;
  if (!isObjectLike(issue) || issue.pull_request == null) return rawBody;
  const repository = parsed.repository;
  if (!isObjectLike(repository) || typeof repository.full_name !== "string") return rawBody;
  const [owner, repo] = repository.full_name.split("/");
  if (!owner || !repo || typeof issue.number !== "number") return rawBody;
  const getPR = deps.getPR ?? deps.worker?.api?.getPR;
  if (!getPR) return rawBody;
  try {
    const pr = await getPR(owner, repo, issue.number);
    return encodeJson({ ...parsed, pull_request: pr });
  } catch (err) {
    logger(`pr lookup failed: ${errorMessage(err)}`);
    return null;
  }
}

function enqueueLogLine(result: EnqueueResult, key: string, delivery: string): string {
  const verb = result.queued ? "queued" : result.deferred ? "deferred" : "deduped";
  return `${verb} ${result.deferred ? `${key} deferred` : key} delivery=${delivery}`;
}

function isFollowUpJob(job: Pick<IssueJob, "mode">): boolean {
  return (job as { mode?: string }).mode === "follow-up";
}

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

async function enqueueJobs(
  jobs: IssueJob[],
  queue: HandleWorkerWebhookDeps["queue"],
  _delivery: string,
  logger: (message: string) => void,
  sits?: RouterSitStore
): Promise<Response> {
  if (jobs.length === 1) {
    const job = jobs[0];
    if (!job) return skipped("no blocked issues to wake", logger);
    const result: EnqueueResult = await queue.enqueue(job);
    logger(enqueueLogLine(result, result.key, job.delivery));
    if (result.queued && sits) {
      const cleared = await clearGithubSit(sits, job.owner, job.repo, job.issueNumber, logger);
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
      const cleared = await clearGithubSit(sits, job.owner, job.repo, job.issueNumber, logger);
      if (cleared) return cleared;
    }
  }
  return json(202, { queued: true, keys });
}

export async function handleGithubWebhookEvent(
  rawBody: Uint8Array,
  event: string | null,
  delivery: string,
  policy: GithubWebhookPolicy,
  deps: GithubWebhookDeps,
  opts?: { forgeDeliveryId?: string | null }
): Promise<Response> {
  const logger = deps.logger ?? ((message: string) => console.log(message));
  const followupDelivery = stableFollowUpDelivery(delivery, rawBody, event ?? "webhook", opts);
  rememberWebhookInstallation(rawBody, deps);
  if (event === "ping") return json(200, { ok: true });
  if (event === "status" || event === "check_run") {
    if (!deps.review || !deps.worker?.api) return skipped(`unsupported event ${event}`, logger);
    try {
      // Jumi's own review turning green on a behind PR wakes the refresh
      // without waiting for the next target-branch push (issue #900). Any
      // other finish falls through to the sibling-check path, which skips
      // the review's own status. The wake is durable before the 202.
      const { enqueueStrictRefreshForGreenReview } = await import("./strict_refresh.ts");
      const { strictSlotsFor } = await import("./strict_refresh_queue.ts");
      const strictSlots = strictSlotsFor(deps);
      const greenWake = await enqueueStrictRefreshForGreenReview({
        rawBody,
        delivery,
        api: deps.worker.api as never,
        policy: policy as never,
        ...(strictSlots ? { slots: strictSlots } : {}),
        followUpLedgers: [deps.worker.review, deps.review, deps.worker.queue],
        log: logger,
        enqueue: async (job) => {
          const result = await deps.worker!.queue.enqueue(job);
          return { queued: result.queued, key: result.key };
        },
      });
      if (greenWake.outcome === "queued" || greenWake.outcome === "deferred") {
        return json(202, { queued: greenWake.outcome === "queued", ...(greenWake.key ? { key: greenWake.key } : {}) });
      }
      if (greenWake.outcome === "failed") {
        logger(`strict refresh deferral failed: ${greenWake.reason ?? "unknown"}`);
        return json(503, { error: "strict refresh deferral failed" });
      }
      const decision = await shouldEnqueueSiblingCheckReview(rawBody, event, policy, deps.worker.api, logger);
      if (decision.type === "skip") return skipped(decision.reason, logger);
      const receivedAt = new Date().toISOString();
      const reviewResults: EnqueueResult[] = [];
      const ciApi = (deps.ciApi ?? deps.worker?.ciApi) as never;
      const ciHome = deps.ciHome ?? deps.worker?.ciHome ?? "/data";
      for (const partial of decision.jobs) {
        const gated = await enqueueCiWakeWithGate(
          deps.review,
          { ...partial, delivery, receivedAt },
          {
            ciApi,
            conflictApi: (deps.worker?.api as never) ?? (deps.getPR ? ({ getPR: deps.getPR } as never) : undefined),
            home: ciHome,
            logger,
          }
        );
        if ("waiting" in gated) {
          logger(`waiting ${gated.key} delivery=${delivery}`);
          await settlePushObligationForAdmittedJob(deps.review as never, partial, logger, gated.queued);
          continue;
        }
        const result = gated;
        reviewResults.push(result);
        logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${delivery}`);
        await settlePushObligationForAdmittedJob(deps.review as never, partial, logger, result.queued);
        if (result.queued) {
          const cleared = await clearGithubSit(
            reviewSitsFor(deps),
            partial.owner,
            partial.repo,
            partial.prNumber,
            logger
          );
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

  if (event === "pull_request") {
    const action = peekWebhookAction(rawBody);
    // Reopen clears the closed marker for worker-only deploys. Parse
    // failures stay best-effort; a failed clear answers 503 so the forge
    // retries instead of acking 202 behind a stale suppression.
    if (action && GITHUB_REVIEW_ACTIONS.has(action) && deps.worker?.sits) {
      let payload: ReturnType<typeof parsePullRequestPayload> | undefined;
      try {
        payload = parsePullRequestPayload(rawBody);
      } catch {
        payload = undefined;
        // Best-effort marker clear only.
      }
      if (payload && isRecoveryPullReopen(payload.action, payload.pull_request.state)) {
        try {
          await clearRecoveryReopen(deps.worker.sits, payload.repository.full_name, payload.pull_request.number);
        } catch (err) {
          logger(`queue unavailable: ${(err as Error).message}`);
          return json(503, { error: "queue unavailable" });
        }
      }
    }
    if (action && GITHUB_REVIEW_ACTIONS.has(action) && deps.review) {
      try {
        const payload = parsePullRequestPayload(rawBody);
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
                 * Owner-file branch lookup: required for `<owner>/jumi-config`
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
        const validation = validateGithubReview(payload, policy, { reviewDrafts });
        if ("skip" in validation) {
          const [owner, repo] = payload.repository.full_name.split("/");
          if (owner && repo) {
            const remembered = await rememberGithubSkip(
              reviewSitsFor(deps),
              owner,
              repo,
              payload.pull_request.number,
              validation.skip,
              logger
            );
            if (remembered) return remembered;
          }
          return skipped(validation.skip, logger);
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
              logger(`stale head ${job.owner}/${job.repo}#${job.prNumber} current=${pr.head.sha}`);
              return json(202, { key: `${job.owner}/${job.repo}#${job.prNumber}:${job.headSha}`, queued: false });
            }
          } catch (err) {
            logger(`pr head lookup failed: ${errorMessage(err)}`);
          }
        }
        // Strict refresh reconcile on PR activity: a PR already behind when
        // strict checks and auto-merge are armed need not wait for another
        // base push. When GitHub reports the head behind, enqueue the
        // merge-only refresh and park this stale-head review without taking
        // a reviewer slot; the new head re-enters through the normal CI and
        // review flow. When behind-ness is not established (already current,
        // unknown while GitHub computes, or a conflict), enqueue the worker
        // wake optimistically but fall through to the normal CI-gated review
        // so the review is neither delayed to the fallback nor bypasses CI.
        if (deps.worker?.api && deps.worker?.queue) {
          try {
            const {
              shouldEnqueueStrictRefreshForPR,
              strictPendingFollowUpChecker,
              isStrictRefreshBehind,
              encodeStrictRefreshWait,
              STRICT_REFRESH_WAIT_FALLBACK_MS,
              recordStrictDeferral,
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
                const strictSlots = strictSlotsFor(deps);
                const strictPending = strictPendingFollowUpChecker(
                  strictOwner,
                  strictRepo,
                  deps.worker?.review,
                  deps.review
                );
                // Review-last opt-in (issue #1100): thread the
                // default-branch `.jumi.yml` flag so admission skips the
                // green verdict in this mode.
                let strictReviewLast = false;
                try {
                  const { resolveReviewLastEnabled } = await import("./strict_refresh_review_last.ts");
                  strictReviewLast = await resolveReviewLastEnabled({
                    api: deps.worker.api as never,
                    owner: strictOwner,
                    repo: strictRepo,
                    defaultBranch: payload.repository.default_branch,
                    log: logger,
                  });
                } catch {
                  strictReviewLast = false;
                }
                const strictOutcome: {
                  deferred?: boolean;
                  reason?: string;
                  liveTip?: string;
                  deferFailure?: boolean;
                  deferReason?: string;
                } = {};
                const strictJob = await shouldEnqueueStrictRefreshForPR({
                  pr: fullPr,
                  owner: strictOwner,
                  repo: strictRepo,
                  defaultBranch: payload.repository.default_branch,
                  cloneUrl: payload.repository.clone_url,
                  policy,
                  api: deps.worker.api,
                  sender: payload.sender?.login ?? "pull_request",
                  log: logger,
                  ...(strictSlots ? { slots: strictSlots } : {}),
                  ...(strictPending ? { hasPendingFollowUp: strictPending } : {}),
                  reviewLast: strictReviewLast,
                  outcome: strictOutcome,
                });
                if (strictOutcome.deferFailure) {
                  logger(
                    `strict refresh defer failed for ${strictOwner}/${strictRepo}#${payload.pull_request.number} (${strictOutcome.deferReason ?? strictOutcome.reason ?? "unknown"})`
                  );
                  return json(503, { error: "strict refresh deferral failed" });
                }
                if (!strictJob && strictOutcome.deferred) {
                  const target = fullPr.base?.ref?.trim() || (payload.repository.default_branch ?? "").trim();
                  const recorded = await recordStrictDeferral(
                    strictSlots,
                    strictOwner,
                    strictRepo,
                    target,
                    Date.now(),
                    logger
                  );
                  if (recorded === "failed") {
                    logger(
                      `strict refresh defer unrecorded for ${strictOwner}/${strictRepo}#${payload.pull_request.number} (${strictOutcome.reason ?? "unknown"})`
                    );
                    return json(503, { error: "strict refresh deferral failed" });
                  }
                }
                if (strictJob) {
                  const receivedAt = new Date().toISOString();
                  const workerJob: import("./types.ts").IssueJob = {
                    ...strictJob,
                    delivery: isFollowUpJob(strictJob) ? followupDelivery : delivery,
                    receivedAt,
                  };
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
                  if (!isStrictRefreshBehind(fullPr)) {
                    logger(
                      `strict refresh not behind ${strictOwner}/${strictRepo}#${payload.pull_request.number}: falling through to normal review`
                    );
                  } else {
                    const nowMs = Date.now();
                    const parked = await deps.review.enqueue(job, {
                      waitUntilMs: nowMs + STRICT_REFRESH_WAIT_FALLBACK_MS,
                      waitMarker: encodeStrictRefreshWait(nowMs),
                      nowMs,
                    });
                    logger(
                      `${parked.queued ? "queued" : "deduped"} ${parked.key} delivery=${delivery} strict-refresh-wait`
                    );
                    await settlePushObligationForAdmittedJob(deps.review as never, job, logger, parked.queued);
                    if (parked.queued) {
                      const cleared = await clearGithubSit(
                        reviewSitsFor(deps),
                        job.owner,
                        job.repo,
                        job.prNumber,
                        logger
                      );
                      if (cleared) return cleared;
                    }
                    if (action === "opened" && deps.worker) {
                      try {
                        await enqueueGithubTakeoverForOpened({
                          payload,
                          jobHeadSha: job.headSha,
                          action,
                          policy,
                          deps,
                          delivery: followupDelivery,
                          logger,
                        });
                      } catch (err) {
                        logger(`takeover failed: ${errorMessage(err)}`);
                      }
                    }
                    return json(202, parked);
                  }
                }
              }
            }
          } catch (err) {
            logger(`strict refresh reconcile failed: ${errorMessage(err)}`);
          }
        }
        const result = await enqueueReviewWithCiGate(deps.review, job, {
          ciApi: (deps.ciApi ?? deps.worker?.ciApi) as never,
          conflictApi: (deps.worker?.api as never) ?? (deps.getPR ? ({ getPR: deps.getPR } as never) : undefined),
          home: deps.ciHome ?? deps.worker?.ciHome ?? "/data",
          logger,
          ...(typeof payload.pull_request.base?.ref === "string" && payload.pull_request.base.ref
            ? { baseBranch: payload.pull_request.base.ref }
            : {}),
          ...(typeof payload.repository?.default_branch === "string" && payload.repository.default_branch
            ? { defaultBranch: payload.repository.default_branch }
            : {}),
        });
        logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${delivery}`);
        await settlePushObligationForAdmittedJob(deps.review as never, job, logger, result.queued);
        if (result.queued) {
          const cleared = await clearGithubSit(reviewSitsFor(deps), job.owner, job.repo, job.prNumber, logger);
          if (cleared) return cleared;
        }
        if (action === "opened" && deps.worker) {
          // Same contract as the Gitea PR-open path: the review above already
          // enqueued (or deduped on retry). Shared helper keeps both forges identical.
          try {
            await enqueueGithubTakeoverForOpened({
              payload,
              jobHeadSha: job.headSha,
              action,
              policy,
              deps,
              delivery: followupDelivery,
              logger,
            });
          } catch (err) {
            if (isQueueUnavailable(err)) {
              logger(`takeover queue unavailable: ${(err as Error).message}`);
              return json(503, { error: "queue unavailable" });
            }
            logger(`takeover failed: ${errorMessage(err)}`);
            return json(500, { error: "takeover failed" });
          }
        }
        return json(202, result);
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
    if (deps.worker && action === "opened") {
      try {
        const payload = parsePullRequestPayload(rawBody);
        const { shouldEnqueueTakeoverForOpenedPull } = await import("./takeover.ts");
        const [takeoverOwner, takeoverRepo] = payload.repository.full_name.split("/");
        if (!takeoverOwner || !takeoverRepo) return skipped("invalid webhook payload", logger);
        const decision = await shouldEnqueueTakeoverForOpenedPull({
          // No forge reads happen without `getRepoFile`; the empty fallback keeps
          // the file-API-less path missing instead of failing the webhook.
          api: deps.worker.api ?? ({} as never),
          forgeKind: "github",
          owner: takeoverOwner,
          repo: takeoverRepo,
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
        const job: IssueJob = {
          ...decision.job,
          delivery: isFollowUpJob(decision.job) ? followupDelivery : delivery,
          receivedAt: new Date().toISOString(),
        };
        const result: EnqueueResult = await deps.worker.queue.enqueue(job);
        logger(enqueueLogLine(result, result.key, job.delivery));
        return json(202, result);
      } catch (err) {
        logger(`takeover failed: ${errorMessage(err)}`);
        return skipped("takeover failed", logger);
      }
    }
    if (deps.worker && (action === "labeled" || action === "unlabeled")) {
      const admission = automergeAdmissionFor(deps.worker, rawBody, "github", delivery, opts);
      let labelSlots: import("./strict_refresh_queue.ts").StrictRefreshSlotStore | undefined;
      try {
        const { strictSlotsFor } = await import("./strict_refresh_queue.ts");
        labelSlots = strictSlotsFor(deps);
      } catch {
        labelSlots = undefined;
      }
      try {
        const { tryHandleAutomergeLabelEvent } = await import("./automerge_webhook.ts");
        const automergeHandled = await tryHandleAutomergeLabelEvent({
          rawBody,
          policy: {
            ...policy,
            forgeKind: "github",
            automergeRepos: (policy as { automergeRepos?: readonly string[] }).automergeRepos,
            automergeEnabled: (policy as { automergeEnabled?: boolean }).automergeEnabled,
          },
          api: deps.worker.api,
          log: logger,
          ...(admission ? { ...admission } : {}),
          strictRefreshSlots: labelSlots,
        });
        if (automergeHandled.handled) return json(202, { queued: false, reason: automergeHandled.reason });
      } catch (err) {
        // A failed admission write bypasses the fall-through: the 503 keeps
        // the delivery unmarked so the forge retry is processed, not deduped.
        if (isAutomergeAdmissionError(err)) {
          logger(`automerge admission failed: ${errorMessage(err)}`);
          return json(503, { error: "queue unavailable" });
        }
        logger(`automerge label webhook failed: ${errorMessage(err)}`);
      }
      try {
        const payload = parsePullRequestPayload(rawBody);
        const [effOwner, effRepo] = payload.repository.full_name.split("/");
        const effectivePolicy =
          effOwner && effRepo
            ? await effectiveGithubPolicyForRepo(
                deps.worker.api,
                effOwner,
                effRepo,
                payload.repository.default_branch,
                policy,
                logger
              )
            : policy;
        const decision = await requireSenderPush(
          await shouldEnqueuePullLabel(payload, effectivePolicy, deps.worker.api, logger),
          deps.worker.api,
          payload.sender?.login,
          effectivePolicy.trustedSenderLogins
        );
        if (decision.type === "skip") {
          const [owner, repo] = payload.repository.full_name.split("/");
          if (owner && repo) {
            const remembered = await rememberGithubSkip(
              deps.worker.sits,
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
          const result = deps.worker.cancel
            ? await deps.worker.cancel(decision.owner, decision.repo, decision.issueNumber)
            : { key: cancelKey(decision.owner, decision.repo, decision.issueNumber), cancelled: true as const };
          await deleteCheckpointForIssueViaForge(
            deps.worker.api ?? {},
            decision.owner,
            decision.repo,
            decision.issueNumber,
            {
              log: logger,
            }
          );
          logger(`cancelled ${result.key}`);
          const cleared = await clearGithubSit(
            deps.worker.sits,
            decision.owner,
            decision.repo,
            decision.issueNumber,
            logger
          );
          if (cleared) return cleared;
          return json(202, result);
        }
        const job: IssueJob = {
          ...decision.job,
          delivery: isFollowUpJob(decision.job) ? followupDelivery : delivery,
          receivedAt: new Date().toISOString(),
        };
        const result: EnqueueResult = await deps.worker.queue.enqueue(job);
        logger(enqueueLogLine(result, result.key, job.delivery));
        if (result.queued) {
          const cleared = await clearGithubSit(deps.worker.sits, job.owner, job.repo, job.issueNumber, logger);
          if (cleared) return cleared;
        }
        return json(202, result);
      } catch (err) {
        if (isQueueUnavailable(err)) {
          logger(`queue unavailable: ${err.message}`);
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
    if (deps.worker && (action === "closed" || action === "merged")) {
      const { settleClosedFromBody } = await import("./review_conflict.ts");
      // Thread the same forge api the authoritative worker-router settle
      // uses below, so the live-PR probe (defer on unreadable, skip on
      // open-again) guards this pre-settle too.
      await settleClosedFromBody(reviewSitsFor(deps), deps.review, rawBody, logger, {
        api: (deps.worker as { api?: unknown })?.api,
      });
      const settled = await handleWorkerWebhookEvent(
        rawBody,
        event,
        event,
        delivery,
        policy,
        {
          ...deps.worker,
          ...((deps.worker.issueWorkStore ?? deps.worker.review ?? deps.review ?? deps.worker.queue)
            ? {
                issueWorkStore: (deps.worker.issueWorkStore ??
                  deps.worker.review ??
                  deps.review ??
                  deps.worker.queue) as import("./issue_work_wake.ts").IssueWorkWakeStore,
              }
            : {}),
          logger: deps.worker.logger ?? logger,
        },
        opts
      );
      // GitHub-only Pi merge handoff: this branch is the GitHub mailbox, so
      // no forge gate is needed. Runs after settlement and never changes it.
      const { piMergeHandoffAfterGithubClose } = await import("./pi_merge_handoff.ts");
      const handoffResponse = await piMergeHandoffAfterGithubClose({
        rawBody,
        action,
        settledStatus: settled.status,
        botUsername: policy.botUsername,
        pickupLabel: policy.pickupLabel,
        api: deps.worker.api,
        logger,
      });
      if (handoffResponse) return handoffResponse;
      return settled;
    }
    if ((action === "closed" || action === "merged") && event === "pull_request") {
      // Review-only close: shared 1098 settle without the worker path (forge-free).
      try {
        const payload = parsePullRequestPayload(rawBody);
        const [owner, repo] = payload.repository.full_name.split("/");
        const sits = reviewSitsFor(deps);
        if (owner && repo) {
          const settled = await settleReviewsForClosedPull(
            sits,
            deps.review,
            owner,
            repo,
            payload.pull_request.number,
            logger,
            { api: deps.worker?.api, botUsername: policy.botUsername }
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
    if (action === "edited" && event === "pull_request" && deps.review && deps.worker?.api) {
      const { editedWakeFromBody } = await import("./review_conflict.ts");
      const w = await editedWakeFromBody({
        api: deps.worker.api as never,
        review: deps.review as never,
        ciHome: deps.ciHome ?? deps.worker?.ciHome ?? "/data",
        logger,
        rawBody,
        delivery: `conflict-edited-${delivery}`,
      });
      if (w) return json(202, w);
    }
    return skipped(action ? `unsupported action ${action}` : `unsupported event ${event ?? "pull_request"}`, logger);
  }

  if (!deps.worker) return skipped(`unsupported event ${event ?? "unknown"}`, logger);

  try {
    if (event === "issue_dependencies") {
      const action = peekWebhookAction(rawBody);
      if (!action || !isDependencyRemoveAction(action)) {
        return skipped(action ? `unsupported action ${action}` : "unsupported action unknown", logger);
      }
      if (!deps.worker.api?.getIssue) return skipped("no blocked issues to wake", logger);
      try {
        const dep = parseIssueDependenciesPayload(rawBody);
        const branch = dep.blockedDefaultBranch ?? dep.triggerRepository.default_branch;
        let effectivePolicy: GithubWebhookPolicy = policy;
        try {
          if (dep.blockedOwner && dep.blockedRepo) {
            effectivePolicy = await effectiveGithubPolicyForRepo(
              deps.worker.api,
              dep.blockedOwner,
              dep.blockedRepo,
              branch,
              policy,
              logger
            );
          }
        } catch {
          effectivePolicy = policy;
        }
        try {
          assertRepositoryPolicy(dep.triggerRepository, policy);
        } catch {
          return skipped("repository not allowed", logger);
        }
        const partial = await enqueueEligibleBlockedIssue(
          { owner: dep.blockedOwner, repo: dep.blockedRepo, number: dep.blockedNumber },
          {
            owner: dep.triggerOwner,
            repo: dep.triggerRepo,
            repository: dep.triggerRepository,
            action: dep.action,
            policy: effectivePolicy,
            api: { getIssue: deps.worker.api.getIssue, getRepo: deps.worker.api.getRepo },
          }
        );
        if (!partial) return skipped("no blocked issues to wake", logger);
        const job: IssueJob = {
          ...(await withIssueAuthorPermission(partial, deps.worker.api)),
          delivery,
          receivedAt: new Date().toISOString(),
        };
        const result: EnqueueResult = await deps.worker.queue.enqueue(job);
        logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${delivery}`);
        if (result.queued) {
          const cleared = await clearGithubSit(deps.worker.sits, job.owner, job.repo, job.issueNumber, logger);
          if (cleared) return cleared;
        }
        return json(202, result);
      } catch (err) {
        if (isQueueUnavailable(err)) {
          logger(`queue unavailable: ${(err as Error).message}`);
          return json(503, { error: "queue unavailable" });
        }
        return skipped("malformed issue_dependencies payload", logger);
      }
    }

    if (GITHUB_CI_EVENTS.has(event ?? "")) {
      const action = peekWebhookAction(rawBody);
      if (action && action !== "completed") return skipped(`unsupported action ${action}`, logger);
      if (!deps.worker.api) return skipped("not an in-scope jumi pull request", logger);
      let payload: ReturnType<typeof parseWorkflowJobPayload>;
      try {
        payload = parseWorkflowJobPayload(workflowJobBody(rawBody));
      } catch {
        return skipped("malformed workflow_job payload", logger);
      }
      const receivedAt = new Date().toISOString();
      const decision = await shouldEnqueueWorkflowJobFollowUp(payload, policy, deps.worker.api, logger);
      const reviewResults: EnqueueResult[] = [];
      if (deps.review) {
        const reviewDecision = await shouldEnqueueWorkflowJobReview(payload, policy, deps.worker.api, logger);
        if (reviewDecision.type === "enqueue") {
          const ciApi = (deps.ciApi ?? deps.worker?.ciApi) as never;
          const ciHome = deps.ciHome ?? deps.worker?.ciHome ?? "/data";
          for (const partial of reviewDecision.jobs) {
            const gated = await enqueueCiWakeWithGate(
              deps.review,
              { ...partial, delivery, receivedAt },
              {
                ciApi,
                conflictApi: (deps.worker?.api as never) ?? (deps.getPR ? ({ getPR: deps.getPR } as never) : undefined),
                home: ciHome,
                logger,
              }
            );
            if ("waiting" in gated) {
              logger(`waiting ${gated.key} delivery=${delivery}`);
              await settlePushObligationForAdmittedJob(deps.review as never, partial, logger, gated.queued);
              continue;
            }
            const result = gated;
            reviewResults.push(result);
            logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${delivery}`);
            await settlePushObligationForAdmittedJob(deps.review as never, partial, logger, result.queued);
            if (result.queued) {
              const cleared = await clearGithubSit(
                reviewSitsFor(deps),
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
      if (decision.type === "enqueue") {
        return await enqueueWorkflowFollowUpsWithHold({
          holdStore: (deps.holdStore ?? deps.review ?? deps.worker.review ?? deps.worker.queue) as object,
          workerQueue: deps.worker.queue,
          sits: deps.worker.sits,
          api: deps.worker.api as never,
          jobs: decision.jobs,
          payloadHeadSha: payload.workflow_job?.head_sha,
          payloadHeadBranch: payload.workflow_job?.head_branch,
          policy: policy as never,
          logger,
          home: deps.ciHome ?? deps.worker?.ciHome ?? "/data",
          forgeKind: "github",
          defaultBranch: payload.repository.default_branch,
          delivery,
          followupDelivery,
          receivedAt,
          ...(deps.workerHarnessMode !== undefined ? { workerHarnessMode: deps.workerHarnessMode } : {}),
          ...(deps.resolveWorkerHarness ? { resolveWorkerHarness: deps.resolveWorkerHarness } : {}),
        });
      }
      if (reviewResults.length === 1 && reviewResults[0]) return json(202, reviewResults[0]);
      if (reviewResults.length > 1) return json(202, { queued: true, keys: reviewResults.map((item) => item.key) });
      if (reviewResults.length === 0 && deps.review) {
        return skipped("CI still pending", logger);
      }
      return skipped(decision.reason, logger);
    }

    if (event === "push") {
      let payload: ReturnType<typeof parsePushPayload>;
      try {
        payload = parsePushPayload(rawBody);
      } catch {
        return skipped("malformed push payload", logger);
      }
      try {
        await wakeIssueWorkForPush({
          store: (deps.worker.issueWorkStore ?? deps.worker.review ?? deps.review ?? deps.worker.queue) as
            | import("./issue_work_wake.ts").IssueWorkWakeStore
            | undefined,
          api: deps.worker.api as
            | {
                getRepoFile?: (
                  o: string,
                  r: string,
                  path: string,
                  ref: string
                ) => Promise<{ found: boolean; content?: string }>;
              }
            | undefined,
          payload,
          logger,
        });
      } catch (err) {
        logger(`failed to wake waiting issues: ${errorMessage(err)}`);
        return json(503, { error: "failed to wake waiting issues" });
      }
      if (!deps.worker.api) return skipped("no managed jumi PRs", logger);
      const conflictApi = ((): typeof deps.worker.api => {
        const base = deps.worker.api as typeof deps.worker.api & {
          getPR?: (owner: string, repo: string, index: number) => Promise<never>;
        };
        if (typeof base.getPR === "function" || !deps.getPR) return deps.worker.api;
        return { ...base, getPR: deps.getPR as never };
      })();
      const workerHarness = await resolveRoleHarnessSelection({
        role: "worker",
        ...(deps.workerHarnessMode !== undefined ? { override: deps.workerHarnessMode } : {}),
        ...(deps.resolveWorkerHarness ? { resolver: deps.resolveWorkerHarness } : {}),
        fallbackMode: (policy as { harnessMode?: string }).harnessMode,
      });
      const decision = await shouldEnqueuePushConflicts(payload, policy, conflictApi, logger, {
        delivery,
        workerHarnessMode: workerHarness,
      });
      const receivedAt = new Date().toISOString();
      const jobs: IssueJob[] = [];
      // Pi clean-skip already performed its single detail read (which doubles
      // as the head refresh on fallback); skip the legacy second read so
      // each candidate costs one lookup per delivery.
      const piPushFiltered = isPiCleanSkipEnabled(workerHarness);
      if (decision.type === "enqueue") {
        for (const partial of decision.jobs) {
          const job: IssueJob = {
            ...partial,
            delivery: isFollowUpJob(partial) ? followupDelivery : delivery,
            receivedAt,
          };
          if (!piPushFiltered) {
            const prNumber = job.prNumber;
            const getPR = deps.getPR ?? deps.worker.api.getPR;
            if (prNumber != null && getPR) {
              try {
                const pr = await getPR(job.owner, job.repo, prNumber);
                if (pr.head?.sha) job.headSha = pr.head.sha;
              } catch (err) {
                logger(`mergeable lookup failed: ${errorMessage(err)}`);
              }
            }
          }
          jobs.push(job);
        }
      }
      // Wake shared-failure waiters whose first just merged: merge-only jobs.
      try {
        const { shouldEnqueueSharedWaiterMerges } = await import("./push_webhook.ts");
        const ledger = deps.review as unknown as import("./review_jobs.ts").ReviewJobStore | undefined;
        const waiterJobs = await shouldEnqueueSharedWaiterMerges(
          payload,
          policy,
          deps.worker.api,
          ledger?.listSharedFailures ? ledger : undefined,
          logger
        );
        for (const partial of waiterJobs) {
          const job: IssueJob = {
            ...partial,
            delivery: isFollowUpJob(partial) ? followupDelivery : delivery,
            receivedAt,
          };
          jobs.push(job);
          logger(`shared waiter merge-only ${job.owner}/${job.repo}#${job.prNumber} delivery=${job.delivery}`);
        }
      } catch (err) {
        logger(`shared waiter merge wake failed: ${errorMessage(err)}`);
      }
      // Strict refresh: GitHub branches that require up-to-date heads. Clean
      // merges land via the merge-only worker path without a model call;
      // conflicts stay for the conflict workflow. Unknown/off stays silent.
      // Single-slot per repo and target branch: the oldest ready PR holds the
      // slot across CI/review/merge; waiting PRs get no speculative push.
      let strictSlots: import("./strict_refresh_queue.ts").StrictRefreshSlotStore | undefined;
      try {
        const { shouldEnqueueStrictRefreshOnPush, strictPendingFollowUpChecker } = await import("./strict_refresh.ts");
        const { strictSlotsFor } = await import("./strict_refresh_queue.ts");
        strictSlots = strictSlotsFor(deps);
        const [pushOwner, pushRepo] = (payload.repository?.full_name ?? "").split("/");
        const strictPending =
          pushOwner && pushRepo
            ? strictPendingFollowUpChecker(pushOwner, pushRepo, deps.worker?.review, deps.review)
            : undefined;
        // Review-last opt-in (issue #1100): resolve the default-branch
        // `.jumi.yml` here and thread it to admission so an eligible behind
        // PR without a green old-head review still earns its turn.
        let strictReviewLast = false;
        try {
          const { resolveReviewLastEnabled } = await import("./strict_refresh_review_last.ts");
          if (pushOwner && pushRepo) {
            strictReviewLast = await resolveReviewLastEnabled({
              api: deps.worker.api as never,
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
          policy,
          deps.worker.api,
          logger,
          strictSlots,
          undefined,
          strictPending,
          strictReviewLast
        );
        if (strict.deferFailure) {
          logger(
            `strict refresh defer failed for ${pushOwner ?? ""}/${pushRepo ?? ""} (${strict.deferReason ?? strict.reason ?? "unknown"})`
          );
          return json(503, { error: "strict refresh deferral failed" });
        }
        for (const partial of strict.jobs) {
          const job: IssueJob = {
            ...partial,
            delivery: isFollowUpJob(partial) ? followupDelivery : delivery,
            receivedAt,
          };
          jobs.push(job);
          logger(`strict refresh merge-only ${job.owner}/${job.repo}#${job.prNumber} delivery=${job.delivery}`);
        }
      } catch (err) {
        logger(`strict refresh wake failed: ${errorMessage(err)}`);
      }
      if (deps.review && deps.worker?.api) {
        const { pushWakeFromBody } = await import("./review_conflict.ts");
        const rc = await pushWakeFromBody({
          pushRef: payload.ref,
          fullName: payload.repository?.full_name,
          api: deps.worker.api as never,
          review: deps.review as never,
          ciHome: deps.ciHome ?? deps.worker?.ciHome ?? "/data",
          logger,
        });
        if ((rc.woken > 0 || rc.kept > 0) && jobs.length === 0) return json(202, { queued: rc.woken > 0 });
      }
      if (jobs.length === 0) {
        if (decision.type === "skip") return skipped(decision.reason, logger);
        return skipped("no managed jumi PRs", logger);
      }
      // Push is out of scope for sits: enqueue without remembering or clearing.
      let enqueued: Response;
      try {
        enqueued = await enqueueJobs(jobs, deps.worker.queue, delivery, logger);
      } catch (err) {
        if (isQueueUnavailable(err)) {
          logger(`queue unavailable: ${err.message}`);
          return json(503, { error: "queue unavailable" });
        }
        logger(`push enqueue failed: ${errorMessage(err)}`);
        return json(500, { error: "enqueue failed" });
      }
      // Best effort: clear the durable intent now that the job is queued. A
      // throw above skips this and the tick drains the intent instead.
      if (strictSlots) {
        const branch = payload.ref.startsWith("refs/heads/") ? payload.ref.slice("refs/heads/".length) : "";
        if (branch) {
          const [o, r] = payload.repository.full_name.split("/");
          if (o && r)
            for (const job of jobs) {
              if (job.prNumber && job.headSha && (job as { strictRefresh?: boolean }).strictRefresh)
                await strictSlots.clearPending(o, r, branch, job.prNumber, job.headSha).catch(() => undefined);
            }
        }
      }
      return enqueued;
    }

    if (GITHUB_FOLLOWUP_EVENTS.has(event ?? "")) {
      const action = peekWebhookAction(rawBody);
      if (action && !GITHUB_FOLLOWUP_CREATED.has(action)) {
        return skipped(`unsupported action ${action}`, logger);
      }
      const parsed: unknown = JSON.parse(new TextDecoder().decode(rawBody));
      // Union the repository's `followup_ignore_logins` and intersect its
      // `trusted_senders` before the bot/ignore skips: an unreadable or
      // invalid file falls back to the deployment policy.
      let effectiveFollowupPolicy = policy;
      try {
        if (
          isObjectLike(parsed) &&
          isObjectLike(parsed.repository) &&
          typeof parsed.repository.full_name === "string"
        ) {
          const [fuOwner, fuRepo] = (parsed.repository.full_name as string).split("/");
          const fuBranch =
            typeof parsed.repository.default_branch === "string" ? parsed.repository.default_branch : undefined;
          if (fuOwner && fuRepo) {
            effectiveFollowupPolicy = await effectiveGithubPolicyForRepo(
              deps.worker.api,
              fuOwner,
              fuRepo,
              fuBranch,
              policy,
              logger
            );
          }
        }
      } catch {
        // Fall back to the deployment policy.
      }
      const sender = isObjectLike(parsed) && isObjectLike(parsed.sender) ? parsed.sender : undefined;
      const githubSender = sender as { login?: string; type?: string } | undefined;
      if (isFactoryBotSender(githubSender, effectiveFollowupPolicy.botUsername)) {
        return skipped("sender is bot", logger);
      }
      if (isIgnoredFollowupSender(githubSender, effectiveFollowupPolicy.followupIgnoreLogins)) {
        return skipped("sender ignored", logger);
      }
      const eventName = event ?? "issue_comment";
      if (event === "issue_comment" && isObjectLike(parsed)) {
        try {
          const { handlePiReviewRequest, parsePiReviewRequestBody } = await import("./pi_review_request.ts");
          const rawComment = (parsed as { comment?: { body?: unknown } }).comment;
          const rawBodyText = typeof rawComment?.body === "string" ? rawComment.body : "";
          if (parsePiReviewRequestBody(rawBodyText).requested) {
            const repoFull = (parsed as { repository?: { full_name?: unknown; default_branch?: unknown } }).repository;
            const issueObj = (parsed as { issue?: { number?: unknown } }).issue;
            const commentObj = (
              parsed as { comment?: { id?: unknown; user?: { login?: unknown }; created_at?: unknown } }
            ).comment;
            const senderObj = (parsed as { sender?: { login?: unknown } }).sender;
            const [piOwner, piRepo] = String(repoFull?.full_name ?? "").split("/");
            const piPr = typeof issueObj?.number === "number" ? issueObj.number : undefined;
            const piCommentId = typeof commentObj?.id === "number" ? commentObj.id : undefined;
            if (piOwner && piRepo && piPr !== undefined && piCommentId !== undefined) {
              const engineHarness = await resolveRoleHarnessSelection({
                role: "engine",
                ...(deps.engineHarnessMode !== undefined ? { override: deps.engineHarnessMode } : {}),
                ...(deps.resolveEngineHarness ? { resolver: deps.resolveEngineHarness } : {}),
                fallbackMode: effectiveFollowupPolicy.harnessMode,
              });
              const piHandled = await handlePiReviewRequest({
                api: deps.worker?.api as never,
                store: deps.review as never,
                policy: effectiveFollowupPolicy as never,
                owner: piOwner,
                repo: piRepo,
                prNumber: piPr,
                commentId: piCommentId,
                commentBody: rawBodyText,
                commentAuthor:
                  typeof commentObj?.user?.login === "string" ? (commentObj.user.login as string) : undefined,
                commentCreatedAt:
                  typeof commentObj?.created_at === "string" ? (commentObj.created_at as string) : undefined,
                senderLogin: typeof senderObj?.login === "string" ? (senderObj.login as string) : undefined,
                ...(typeof repoFull?.default_branch === "string"
                  ? { defaultBranch: repoFull.default_branch as string }
                  : {}),
                delivery,
                home: deps.ciHome ?? deps.worker?.ciHome ?? "/data",
                engineHarnessMode: engineHarness,
                log: logger,
              });
              if (piHandled.handled) {
                if (!piHandled.admitted) {
                  if ((piHandled as { retryable?: boolean }).retryable) {
                    return json(503, { error: "ledger unavailable" });
                  }
                  return skipped(`pi review request denied: ${piHandled.reason}`, logger);
                }
                logger(`pi review request admitted ${piOwner}/${piRepo}#${piPr} delivery=${delivery}`);
                return json(202, { queued: true, key: `${piOwner}/${piRepo}#${piPr}` });
              }
            }
          }
        } catch (err) {
          if (isQueueUnavailable(err)) return json(503, { error: "queue unavailable" });
        }
      }
      let commentBody = rawBody;
      if (event === "pull_request_review_comment") commentBody = issueCommentBody(rawBody);
      else if (event === "issue_comment" && isObjectLike(parsed)) {
        const resolved = await issueCommentPullRequestBody(rawBody, parsed, deps, logger);
        if (resolved == null) return json(503, { error: "pr lookup failed" });
        commentBody = resolved;
      }
      const decision =
        event === "pull_request_review"
          ? await shouldEnqueuePullRejectedFollowUpWithTrust(
              parsePullRejectedPayload(rawBody),
              effectiveFollowupPolicy,
              eventName,
              undefined,
              deps.worker.api
            )
          : await shouldEnqueueIssueCommentFollowUpWithTrust(
              parseIssueCommentPayload(commentBody),
              effectiveFollowupPolicy,
              eventName,
              undefined,
              deps.worker.api
            );
      if (decision.type === "skip") {
        const fullName =
          isObjectLike(parsed) && isObjectLike(parsed.repository) && typeof parsed.repository.full_name === "string"
            ? (parsed.repository.full_name as string)
            : undefined;
        const prNumber =
          isObjectLike(parsed) && isObjectLike(parsed.pull_request) && typeof parsed.pull_request.number === "number"
            ? (parsed.pull_request.number as number)
            : isObjectLike(parsed) && isObjectLike(parsed.issue) && typeof parsed.issue.number === "number"
              ? (parsed.issue.number as number)
              : undefined;
        if (fullName) {
          const [owner, repo] = fullName.split("/");
          if (owner && repo && typeof prNumber === "number" && isReleaseCandidateSkipReason(decision.reason)) {
            try {
              const senderLogin =
                isObjectLike(parsed) && isObjectLike(parsed.sender) && typeof parsed.sender.login === "string"
                  ? (parsed.sender.login as string)
                  : undefined;
              const defaultBranch =
                isObjectLike(parsed) &&
                isObjectLike(parsed.repository) &&
                typeof parsed.repository.default_branch === "string"
                  ? (parsed.repository.default_branch as string)
                  : undefined;
              const release = await tryReleaseMaintainerHold({
                api: deps.worker.api as never,
                owner,
                repo,
                prNumber,
                senderLogin,
                botUsername: effectiveFollowupPolicy.botUsername,
                trustedSenderLogins: effectiveFollowupPolicy.trustedSenderLogins,
                followupIgnoreLogins: effectiveFollowupPolicy.followupIgnoreLogins,
                defaultBranch,
                logger,
                ...(deps.worker?.reviewTrust
                  ? {
                      trust: {
                        ...deps.worker.reviewTrust,
                        owner,
                        repo,
                        prNumber,
                        log: logger,
                      },
                    }
                  : {}),
              });
              if (release.outcome === "released") {
                const cleared = await clearGithubSit(deps.worker.sits, owner, repo, prNumber, logger);
                if (cleared) return cleared;
                return json(202, { released: true, key: `${owner}/${repo}#${prNumber}` });
              }
              if (release.reason !== decision.reason) {
                const remembered = await rememberGithubSkip(
                  deps.worker.sits,
                  owner,
                  repo,
                  prNumber,
                  release.reason,
                  logger
                );
                if (remembered) return remembered;
                return skipped(release.reason, logger);
              }
            } catch {
              // Fall through to the original skip below.
            }
            const remembered = await rememberGithubSkip(
              deps.worker.sits,
              owner,
              repo,
              prNumber,
              decision.reason,
              logger
            );
            if (remembered) return remembered;
          }
        }
        return skipped(decision.reason, logger);
      }
      const job: IssueJob = {
        ...decision.job,
        delivery: isFollowUpJob(decision.job) ? followupDelivery : delivery,
        receivedAt: new Date().toISOString(),
      };
      const result: EnqueueResult = await deps.worker.queue.enqueue(job);
      logger(enqueueLogLine(result, result.key, job.delivery));
      if (result.queued) {
        const cleared = await clearGithubSit(deps.worker.sits, job.owner, job.repo, job.issueNumber, logger);
        if (cleared) return cleared;
      }
      return json(202, result);
    }

    if (event !== "issues") return skipped(`unsupported event ${event ?? "unknown"}`, logger);

    const payload = parseIssuesPayload(rawBody);
    // Reopen evidence for issues is `reopened` only. A ledger outage
    // propagates to the outer catch below so ingress answers 503 and the
    // forge retries instead of acking 202 behind a stale closed marker.
    if (payload.action === "reopened")
      await clearRecoveryReopen(deps.worker.sits, payload.repository.full_name, payload.issue.number);
    if (payload.action === "closed" || payload.action === "merged") {
      try {
        const owner = payload.repository.full_name.split("/")[0] ?? "";
        const repo = payload.repository.full_name.split("/")[1] ?? "";
        if (owner && repo) {
          if (deps.worker.handoffs) await deps.worker.handoffs.deleteForIssue(owner, repo, payload.issue.number);
          await deleteCheckpointForIssueViaForge(deps.worker.api ?? {}, owner, repo, payload.issue.number, {
            log: logger,
          });
          const store = (deps.worker.issueWorkStore ??
            deps.worker.review ??
            deps.review ??
            deps.worker.queue) as unknown as import("./review_jobs.ts").ReviewJobStore | undefined;
          if (store && deps.worker.api) {
            const { reconcileLimitWaitCommentForClosedTarget } = await import("./limit_wait_comment.ts");
            await reconcileLimitWaitCommentForClosedTarget({
              store,
              api: deps.worker.api,
              botUsername: policy.botUsername,
              target: { owner, repo, number: payload.issue.number },
              logger,
            });
          }
        }
      } catch {
        // Best-effort handoff/checkpoint cleanup only.
      }
    }
    // The label webhook reads the repository's default-branch settings for
    // its name: missing, unreadable, or invalid falls back to `jumi`. The
    // same read supplies the effective trusted list (intersection, never
    // widening on invalid).
    const [issueOwner, issueRepo] = payload.repository.full_name.split("/");
    const effectiveIssuePolicy =
      issueOwner && issueRepo
        ? await effectiveGithubPolicyForRepo(
            deps.worker.api,
            issueOwner,
            issueRepo,
            payload.repository.default_branch,
            policy,
            logger
          )
        : policy;
    // Dependency wakes below only re-check work a pusher already picked up; the gate is this event's own trigger.
    const decision = await requireSenderPush(
      shouldEnqueueGithubIssue(payload, effectiveIssuePolicy),
      deps.worker.api,
      payload.sender?.login,
      effectiveIssuePolicy.trustedSenderLogins
    );

    if (decision.type === "cancel") {
      const result = deps.worker.cancel
        ? await deps.worker.cancel(decision.owner, decision.repo, decision.issueNumber)
        : { key: cancelKey(decision.owner, decision.repo, decision.issueNumber), cancelled: true as const };
      await deleteCheckpointForIssueViaForge(
        deps.worker.api ?? {},
        decision.owner,
        decision.repo,
        decision.issueNumber,
        {
          log: logger,
        }
      );
      logger(`cancelled ${result.key}`);
      const cleared = await clearGithubSit(
        deps.worker.sits,
        decision.owner,
        decision.repo,
        decision.issueNumber,
        logger
      );
      if (cleared) return cleared;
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

    if (decision.type === "enqueue") addJob(await withIssueAuthorPermission(decision.job, deps.worker.api));

    if (isDependencyWakeAction(payload.action) && deps.worker.api?.listIssueBlocks) {
      try {
        const woken = await blockedIssueJobsToEnqueue(payload, effectiveIssuePolicy, {
          listIssueBlocks: deps.worker.api.listIssueBlocks,
          getIssue: deps.worker.api.getIssue,
          getRepo: deps.worker.api.getRepo,
        });
        for (const partial of woken) addJob(await withIssueAuthorPermission(partial, deps.worker.api));
      } catch (err) {
        if (isQueueUnavailable(err)) {
          logger(`queue unavailable: ${err.message}`);
          return json(503, { error: "queue unavailable" });
        }
        logger(`failed to wake waiting issues: ${errorMessage(err)}`);
        return json(503, { error: "failed to wake waiting issues" });
      }
    }

    if (jobs.length === 0) {
      if (decision.type === "skip") {
        if (payload.action === "closed" || payload.action === "merged") {
          try {
            const owner = payload.repository.full_name.split("/")[0] ?? "";
            const repo = payload.repository.full_name.split("/")[1] ?? "";
            if (owner && repo) {
              if (deps.worker.handoffs) await deps.worker.handoffs.deleteForIssue(owner, repo, payload.issue.number);
              await deleteCheckpointForIssueViaForge(deps.worker.api ?? {}, owner, repo, payload.issue.number, {
                log: logger,
              });
            }
          } catch {
            // Best-effort handoff/checkpoint cleanup only.
          }
          await markRecoveryIssueClosed(
            deps.worker.sits,
            deps.worker.api,
            payload.repository.full_name,
            payload.issue.number,
            logger
          );
          const cleared = await clearGithubSit(
            deps.worker.sits,
            payload.repository.full_name.split("/")[0] ?? "",
            payload.repository.full_name.split("/")[1] ?? "",
            payload.issue.number,
            logger
          );
          if (cleared) return cleared;
          return skipped(decision.reason, logger);
        }
        // Routine other-label issue pickup: leave any existing sit untouched
        // (no insert, overwrite, refresh, or clear) and create no card.
        if (isRoutineLabeledOtherIssueSkip(payload, decision)) return skipped(decision.reason, logger);
        const [owner, repo] = payload.repository.full_name.split("/");
        if (owner && repo) {
          const remembered = await rememberGithubSkip(
            deps.worker.sits,
            owner,
            repo,
            payload.issue.number,
            decision.reason,
            logger
          );
          if (remembered) return remembered;
        }
        return skipped(decision.reason, logger);
      }
      return skipped("no blocked issues to wake", logger);
    }

    if (payload.action === "closed" || payload.action === "merged") {
      await markRecoveryIssueClosed(
        deps.worker.sits,
        deps.worker.api,
        payload.repository.full_name,
        payload.issue.number,
        logger
      );
      const cleared = await clearGithubSit(
        deps.worker.sits,
        payload.repository.full_name.split("/")[0] ?? "",
        payload.repository.full_name.split("/")[1] ?? "",
        payload.issue.number,
        logger
      );
      if (cleared) return cleared;
    }

    return await enqueueJobs(jobs, deps.worker.queue, delivery, logger, deps.worker.sits);
  } catch (err) {
    if (isQueueUnavailable(err)) {
      logger(`queue unavailable: ${err.message}`);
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

export async function handleGithubWebhook(
  request: Request,
  config: GithubMailboxConfig,
  deps: GithubWebhookDeps
): Promise<Response> {
  if (request.method !== "POST") return json(405, { error: "method not allowed" });
  if (!request.headers.get("content-type")?.includes("application/json")) {
    return json(415, { error: "expected application/json" });
  }

  const rawBody = new Uint8Array(await request.arrayBuffer());
  if (rawBody.byteLength > config.maxWebhookBytes) {
    return json(413, { error: "webhook payload too large" });
  }

  const secret = githubMailboxSecret(config);
  const signatureOk = await verifyGithubSignature(rawBody, secret, request.headers.get("x-hub-signature-256"));
  if (!signatureOk) return json(401, { error: "invalid signature" });

  // The replay check runs after verification on purpose: an unauthenticated
  // request must get 401, never a 202 probe answer, and must not occupy an
  // LRU slot that could evict real deliveries.
  const deliveryHeader = request.headers.get("x-github-delivery");
  const delivery = deliveryHeader ?? crypto.randomUUID();
  if (deliveryHeader && deps.deliveryDedupe?.has(delivery)) {
    deps.logger?.(`deduped replay delivery=${delivery}`);
    return json(202, { queued: false, deduped: true });
  }

  const response = await handleGithubWebhookEvent(
    rawBody,
    request.headers.get("x-github-event"),
    delivery,
    githubWebhookPolicy(config),
    deps,
    { forgeDeliveryId: deliveryHeader }
  );
  // Durable outcomes only: a 400/500/503 leaves the delivery unmarked so the
  // forge retry is processed, not answered as a replay.
  if (deliveryHeader && (response.status === 200 || response.status === 202)) {
    deps.deliveryDedupe?.mark(delivery);
  }
  return response;
}
