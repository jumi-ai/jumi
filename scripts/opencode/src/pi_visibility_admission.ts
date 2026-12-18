/**
 * Due-lease revalidation and tick settlement for GitHub repository visibility
 * waits (jumi#1356).
 *
 * While repository visibility is unknown a Pi review or ordinary GitHub PR
 * follow-up returns the same leased row to the queue with a visibility wait
 * marker; no provider request and no terminal denial happen. A due lease
 * rechecks cancellation, ordinary admission, fresh PR detail (open, unmerged,
 * matching head SHA), fork review eligibility / same-repo follow-ups using
 * `head.repo.full_name`, and GitHub pickup labels or an open working issue
 * with the configured pickup label (default `jumi`). Missing or failed
 * revalidation waits under the same bounds; confirmed stale or ineligible work
 * settles without inference. Every refused/failed/uncertain deferral or
 * settlement write stops, rereads ownership, and leaves still-owned work to
 * normal lease recovery without overwriting another owner's result.
 */

import { classifyDuePullEligibility } from "./due_pull_eligibility.ts";
import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import {
  decideVisibilityWait,
  formatVisibilityExhaustedReason,
  type GithubVisibilityFailure,
  isPiVisibilityCancelledError,
  isPiVisibilitySettleError,
  isPiVisibilityWaitError,
  isVisibilityWaitMarker,
  PiVisibilityCancelledError,
  PiVisibilitySettleError,
  PiVisibilityWaitError,
  readGithubVisibilityScope,
  visibilityFailureFromError,
} from "./github_visibility.ts";
import { buildPiAttemptStamp, type PiAttemptRole, type PiAttemptStamp } from "./pi_attempt.ts";
import { checkPiHandoff, type PiDataScope, type PiResolvedRoute } from "./pi_profiles.ts";
import { type PiDeployment, piChainForJob, piEligibleRoutesForJob, piScopeForRepo } from "./pi_runtime.ts";
import type { Pull, Repo } from "./ports.ts";
import type { PersistReviewResult } from "./review.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

/** True when at least one route in the hop chain admits the private scope. */
export function piChainAdmitsPrivateScope(
  routeNames: readonly string[],
  catalog: Parameters<typeof checkPiHandoff>[1],
  deploymentAllowlist: readonly string[],
  repoAllowed?: readonly string[]
): boolean {
  for (const name of routeNames) {
    try {
      checkPiHandoff(name, catalog, deploymentAllowlist, {
        ...(repoAllowed !== undefined ? { repoAllowed } : {}),
        scope: "private",
      });
      return true;
    } catch {}
  }
  return false;
}

/** Scope refusal reason (known private or legacy unreadable private fallback). */
export function piScopeRefusalReason(owner: string, repo: string, visibilityFailed: boolean): string {
  return visibilityFailed
    ? `pi refused: repository visibility for ${owner}/${repo} is unreadable, treating it as private; ` +
        `Contributor routes serve public scope only`
    : `pi refused: ${owner}/${repo} is private; Contributor routes serve public scope only`;
}

function logOf(logger: ((message: string) => void) | undefined): (message: string) => void {
  return logger ?? (() => undefined);
}

function nowMsOf(seams: { nowMs?: () => number } | undefined): number {
  try {
    return seams?.nowMs?.() ?? Date.now();
  } catch {
    return Date.now();
  }
}

export interface VisibilityJobLike {
  api: {
    getPR(owner: string, repo: string, prNumber: number): Promise<Pull>;
    getRepo(owner: string, repo: string): Promise<Repo>;
    getCollaboratorPermission?(
      owner: string,
      repo: string,
      username: string
    ): Promise<{ permission: string; role_name?: string } | undefined>;
    getIssue?(owner: string, repo: string, issueNumber: number): Promise<unknown>;
  };
  owner: string;
  repo: string;
  prNumber?: number | undefined;
  headSha?: string | undefined;
  issueNumber?: number | undefined;
  config?: { botUsername: string } | undefined;
  pickupLabel?: string | undefined;
  prevError?: string | null | undefined;
  logger?: ((message: string) => void) | undefined;
  seams?: { nowMs?: () => number } | undefined;
  isCancelRequested?: (() => Promise<boolean>) | undefined;
  deployment: PiDeployment;
  repoAllowed?: readonly string[] | undefined;
  forgeKind?: string | undefined;
  deferGithubVisibility?: boolean | undefined;
}

function routeNamesForJob(job: VisibilityJobLike): string[] {
  return job.deployment.writerReviewRouting === true
    ? piEligibleRoutesForJob(job.deployment, job.repoAllowed)
    : piChainForJob(job.deployment, job.repoAllowed);
}

type VisibilityRevalidation =
  | { status: "eligible"; pr: Pull }
  | { status: "cancelled" }
  | { status: "stale"; reason: string }
  | { status: "wait"; failure: GithubVisibilityFailure };

type VisibilityCancelCheck =
  { status: "active" } | { status: "cancelled" } | { status: "wait"; failure: GithubVisibilityFailure };

async function checkVisibilityCancellation(
  isCancelRequested: (() => Promise<boolean>) | undefined
): Promise<VisibilityCancelCheck> {
  if (typeof isCancelRequested !== "function") return { status: "active" };
  try {
    return (await isCancelRequested()) ? { status: "cancelled" } : { status: "active" };
  } catch (err) {
    return { status: "wait", failure: visibilityFailureFromError(err, "cancellation recheck read failed") };
  }
}

function classificationWait(failure: GithubVisibilityFailure): VisibilityRevalidation {
  return { status: "wait", failure };
}

async function revalidateDueVisibilityReview(opts: {
  api: VisibilityJobLike["api"];
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  isCancelRequested?: (() => Promise<boolean>) | undefined;
}): Promise<VisibilityRevalidation> {
  const firstCancel = await checkVisibilityCancellation(opts.isCancelRequested);
  if (firstCancel.status === "cancelled") return { status: "cancelled" };
  if (firstCancel.status === "wait") return classificationWait(firstCancel.failure);

  let result: Awaited<ReturnType<typeof classifyDuePullEligibility>>;
  try {
    result = await classifyDuePullEligibility({
      api: opts.api,
      owner: opts.owner,
      repo: opts.repo,
      prNumber: opts.prNumber,
      headSha: opts.headSha,
      mode: "review",
      policy: { botUsername: "" },
    });
  } catch (err) {
    return classificationWait(visibilityFailureFromError(err, "PR revalidation read failed"));
  }
  if (result.status === "retain") {
    return classificationWait({ kind: "unknown", causeCode: "revalidation", causeLabel: result.reason });
  }
  if (result.status === "retire") return { status: "stale", reason: result.reason };

  const lastCancel = await checkVisibilityCancellation(opts.isCancelRequested);
  if (lastCancel.status === "cancelled") return { status: "cancelled" };
  if (lastCancel.status === "wait") return classificationWait(lastCancel.failure);
  return { status: "eligible", pr: result.pr as unknown as Pull };
}

async function revalidateDueVisibilityFollowUp(opts: {
  api: VisibilityJobLike["api"];
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  issueNumber?: number | undefined;
  botUsername: string;
  pickupLabel?: string | undefined;
  isCancelRequested?: (() => Promise<boolean>) | undefined;
}): Promise<VisibilityRevalidation> {
  const firstCancel = await checkVisibilityCancellation(opts.isCancelRequested);
  if (firstCancel.status === "cancelled") return { status: "cancelled" };
  if (firstCancel.status === "wait") return classificationWait(firstCancel.failure);

  let result: Awaited<ReturnType<typeof classifyDuePullEligibility>>;
  try {
    result = await classifyDuePullEligibility({
      api: opts.api,
      owner: opts.owner,
      repo: opts.repo,
      prNumber: opts.prNumber,
      headSha: opts.headSha,
      issueNumber: opts.issueNumber,
      mode: "follow-up",
      policy: {
        botUsername: opts.botUsername,
        ...(opts.pickupLabel !== undefined ? { pickupLabel: opts.pickupLabel } : {}),
      },
    });
  } catch (err) {
    return classificationWait(visibilityFailureFromError(err, "PR revalidation read failed"));
  }
  if (result.status === "retain") {
    return classificationWait({ kind: "unknown", causeCode: "revalidation", causeLabel: result.reason });
  }
  if (result.status === "retire") return { status: "stale", reason: result.reason };

  const lastCancel = await checkVisibilityCancellation(opts.isCancelRequested);
  if (lastCancel.status === "cancelled") return { status: "cancelled" };
  if (lastCancel.status === "wait") return classificationWait(lastCancel.failure);
  return { status: "eligible", pr: result.pr as unknown as Pull };
}

async function deferOrExhaustVisibility(opts: {
  prevError: string | null | undefined;
  nowMs: number;
  failure: GithubVisibilityFailure;
  owner: string;
  repo: string;
  log: (message: string) => void;
  random?: (() => number) | undefined;
  settleExhausted: (reason: string) => Promise<void>;
}): Promise<{ status: "skipped"; reason: string }> {
  const decision = decideVisibilityWait(opts.prevError, opts.nowMs, opts.failure, opts.random);
  if (decision.action === "requeue") {
    opts.log(
      `visibility-wait ${opts.owner}/${opts.repo} backoff=${decision.backoffMs} n=${decision.count} cause=${decision.causeCode}`
    );
    throw new PiVisibilityWaitError(decision);
  }
  const reason = formatVisibilityExhaustedReason(opts.owner, opts.repo, decision);
  opts.log(reason);
  try {
    await opts.settleExhausted(reason);
  } catch (err) {
    throw new PiVisibilitySettleError(reason, err);
  }
  return { status: "skipped", reason };
}

async function settleVisibilitySkip(persistSkip: (reason: string) => Promise<void>, reason: string): Promise<void> {
  try {
    await persistSkip(reason);
  } catch (err) {
    throw new PiVisibilitySettleError(reason, err);
  }
}

function visibilityDeniedStamp(
  routeName: string | undefined,
  opts: {
    catalog: Parameters<typeof checkPiHandoff>[1];
    allowlist: readonly string[];
    repoAllowed?: readonly string[] | undefined;
    role: PiAttemptRole;
  }
): PiAttemptStamp | undefined {
  if (!routeName) return undefined;
  try {
    return buildPiAttemptStamp({
      route: checkPiHandoff(routeName, opts.catalog, opts.allowlist, {
        ...(opts.repoAllowed !== undefined ? { repoAllowed: opts.repoAllowed } : {}),
      }),
      role: opts.role,
      outcome: "denied",
    });
  } catch {
    return undefined;
  }
}

export type VisibilityEarlyOutcome = { status: "continue"; pr: Pull } | { status: "skipped"; reason: string };

export type VisibilityPrEarlyOutcome = { status: "continue"; pr?: Pull } | { status: "skipped"; reason: string };

async function settleDueRevalidation(
  revalidation: VisibilityRevalidation,
  opts: {
    prevError: string | null | undefined;
    nowMs: number;
    owner: string;
    repo: string;
    prNumber: number;
    log: (message: string) => void;
    persistSkip: (reason: string) => Promise<void>;
    persistExhausted: (reason: string) => Promise<void>;
  }
): Promise<VisibilityEarlyOutcome> {
  if (revalidation.status === "cancelled") throw new PiVisibilityCancelledError();
  if (revalidation.status === "stale") {
    opts.log(`${opts.owner}/${opts.repo}#${opts.prNumber} skipped: ${revalidation.reason}`);
    await settleVisibilitySkip(opts.persistSkip, revalidation.reason);
    return { status: "skipped", reason: revalidation.reason };
  }
  if (revalidation.status === "wait") {
    return await deferOrExhaustVisibility({
      prevError: opts.prevError,
      nowMs: opts.nowMs,
      failure: revalidation.failure,
      owner: opts.owner,
      repo: opts.repo,
      log: opts.log,
      settleExhausted: opts.persistExhausted,
    });
  }
  return { status: "continue", pr: revalidation.pr };
}

async function persistVisibilityResult(
  persist: (result: PersistReviewResult) => Promise<void>,
  result: PersistReviewResult
): Promise<void> {
  const outcome = (await persist(result)) as unknown;
  if (outcome === false) throw new Error("visibility settlement refused");
}

function persistDeniedWithRoute(
  persist: (result: PersistReviewResult) => Promise<void>,
  reason: string,
  routeName: string | undefined,
  job: VisibilityJobLike,
  role: PiAttemptRole
): Promise<void> {
  const stamp = visibilityDeniedStamp(routeName, {
    catalog: job.deployment.catalog,
    allowlist: job.deployment.allowlist,
    ...(job.repoAllowed !== undefined ? { repoAllowed: job.repoAllowed } : {}),
    role,
  });
  return persistVisibilityResult(persist, {
    kind: "error",
    error: reason,
    ...(stamp ? { piAttempt: stamp } : {}),
  });
}

export async function prepareReviewPrVisibility(
  job: VisibilityJobLike,
  persist: (result: PersistReviewResult) => Promise<void>
): Promise<VisibilityEarlyOutcome> {
  const log = logOf(job.logger);
  const applies = job.forgeKind === "github" && job.deferGithubVisibility !== false;
  if (!applies || !isVisibilityWaitMarker(job.prevError)) {
    return { status: "continue", pr: await job.api.getPR(job.owner, job.repo, job.prNumber as number) };
  }
  const names = routeNamesForJob(job);
  const revalidation = await revalidateDueVisibilityReview({
    api: job.api,
    owner: job.owner,
    repo: job.repo,
    prNumber: job.prNumber as number,
    headSha: job.headSha ?? "",
    isCancelRequested: job.isCancelRequested,
  });
  return settleDueRevalidation(revalidation, {
    prevError: job.prevError,
    nowMs: nowMsOf(job.seams),
    owner: job.owner,
    repo: job.repo,
    prNumber: job.prNumber as number,
    log,
    persistSkip: (reason) => persistVisibilityResult(persist, { kind: "skip", reason }),
    persistExhausted: (reason) => persistDeniedWithRoute(persist, reason, names[0], job, "review"),
  });
}

export async function prepareFollowUpPrVisibility(
  job: VisibilityJobLike,
  persist: (result: PersistReviewResult) => Promise<void>,
  firstRoute: PiResolvedRoute,
  role: PiAttemptRole
): Promise<VisibilityPrEarlyOutcome> {
  const log = logOf(job.logger);
  const applies = role === "follow-up" && job.forgeKind === "github" && typeof job.prNumber === "number";
  if (!applies || !isVisibilityWaitMarker(job.prevError)) return { status: "continue" };
  const revalidation = await revalidateDueVisibilityFollowUp({
    api: job.api,
    owner: job.owner,
    repo: job.repo,
    prNumber: job.prNumber as number,
    headSha: job.headSha ?? "",
    issueNumber: job.issueNumber,
    botUsername: job.config?.botUsername ?? "",
    pickupLabel: job.pickupLabel,
    isCancelRequested: job.isCancelRequested,
  });
  const outcome = await settleDueRevalidation(revalidation, {
    prevError: job.prevError,
    nowMs: nowMsOf(job.seams),
    owner: job.owner,
    repo: job.repo,
    prNumber: job.prNumber as number,
    log,
    persistSkip: (reason) => persistVisibilityResult(persist, { kind: "skip", reason }),
    persistExhausted: (reason) =>
      persistVisibilityResult(persist, {
        kind: "error",
        error: reason,
        piAttempt: buildPiAttemptStamp({ route: firstRoute, role, outcome: "denied" }),
      }),
  });
  return outcome.status === "continue" ? { status: "continue", pr: outcome.pr } : outcome;
}

export async function gatePiVisibility(
  job: VisibilityJobLike,
  routes: readonly string[],
  firstRoute: PiResolvedRoute,
  role: PiAttemptRole,
  persist: (result: PersistReviewResult) => Promise<void>
): Promise<{ status: "continue"; scope: PiDataScope } | { status: "skipped"; reason: string }> {
  const log = logOf(job.logger);
  const applies =
    job.forgeKind === "github" &&
    job.deferGithubVisibility !== false &&
    (role === "review" || (role === "follow-up" && typeof job.prNumber === "number"));
  let scope: PiDataScope;
  let visibilityFailed = false;
  if (applies) {
    const gate = await admitGithubVisibilityScope({
      api: job.api,
      owner: job.owner,
      repo: job.repo,
      prevError: job.prevError ?? null,
      nowMs: nowMsOf(job.seams),
      log,
      isCancelRequested: job.isCancelRequested,
      persistExhausted: (reason) =>
        persistVisibilityResult(persist, {
          kind: "error",
          error: reason,
          piAttempt: buildPiAttemptStamp({ route: firstRoute, role, outcome: "denied" }),
        }),
    });
    if (gate.status === "skipped") return { status: "skipped", reason: gate.reason };
    scope = gate.scope;
  } else {
    ({ scope, visibilityFailed } = await piScopeForRepo(
      (owner, repo) => job.api.getRepo(owner, repo),
      job.owner,
      job.repo
    ));
  }
  if (
    scope === "private" &&
    !piChainAdmitsPrivateScope(routes, job.deployment.catalog, job.deployment.allowlist, job.repoAllowed)
  ) {
    const reason = piScopeRefusalReason(job.owner, job.repo, visibilityFailed);
    log(reason);
    await persist({
      kind: "error",
      error: reason,
      piAttempt: buildPiAttemptStamp({ route: firstRoute, role, outcome: "denied" }),
    });
    return { status: "skipped", reason };
  }
  return { status: "continue", scope };
}

async function admitGithubVisibilityScope(opts: {
  api: { getRepo(owner: string, repo: string): Promise<unknown> };
  owner: string;
  repo: string;
  prevError: string | null | undefined;
  nowMs: number;
  log: (message: string) => void;
  isCancelRequested?: (() => Promise<boolean>) | undefined;
  persistExhausted: (reason: string) => Promise<void>;
}): Promise<{ status: "continue"; scope: "public" | "private" } | { status: "skipped"; reason: string }> {
  const recheck = isVisibilityWaitMarker(opts.prevError);
  const check = async (): Promise<
    { status: "cancelled" } | { status: "wait"; failure: GithubVisibilityFailure } | { status: "ok" }
  > => {
    if (!recheck) return { status: "ok" };
    const cancelled = await checkVisibilityCancellation(opts.isCancelRequested);
    if (cancelled.status === "active") return { status: "ok" };
    if (cancelled.status === "cancelled") return { status: "cancelled" };
    return cancelled;
  };
  const before = await check();
  if (before.status === "cancelled") throw new PiVisibilityCancelledError();
  if (before.status === "wait") {
    return await deferOrExhaustVisibility({
      prevError: opts.prevError,
      nowMs: opts.nowMs,
      failure: before.failure,
      owner: opts.owner,
      repo: opts.repo,
      log: opts.log,
      settleExhausted: opts.persistExhausted,
    });
  }
  const scope = await readGithubVisibilityScope((owner, repo) => opts.api.getRepo(owner, repo), opts.owner, opts.repo);
  if (scope.state === "unknown") {
    return await deferOrExhaustVisibility({
      prevError: opts.prevError,
      nowMs: opts.nowMs,
      failure: scope.failure,
      owner: opts.owner,
      repo: opts.repo,
      log: opts.log,
      settleExhausted: opts.persistExhausted,
    });
  }
  const after = await check();
  if (after.status === "cancelled") throw new PiVisibilityCancelledError();
  if (after.status === "wait") {
    return await deferOrExhaustVisibility({
      prevError: opts.prevError,
      nowMs: opts.nowMs,
      failure: after.failure,
      owner: opts.owner,
      repo: opts.repo,
      log: opts.log,
      settleExhausted: opts.persistExhausted,
    });
  }
  return { status: "continue", scope: scope.state };
}

export interface PiVisibilityTickOpts {
  store: Pick<ReviewJobStore, "get" | "requeueInfra" | "expireLease" | "isCancelRequested" | "markCancelled">;
  row: ReviewJobRecord;
  leasedBy: string;
  nowMs: number | (() => number);
  role: "engine" | "worker";
  logger: (message: string) => void;
  /** Full cancellation settlement (worker cleanup / engine mark); true when settled. */
  onCancel?: (() => Promise<boolean>) | undefined;
  /** Re-pend worker provenance after a retry/recovery; no-op for engine. */
  onRecovery?: (() => Promise<void> | void) | undefined;
  /** Settle a visibility exhaustion surfaced as a tick error; false leaves recovery to the lease. */
  onExhausted?: ((reason: string, nowMs: number) => Promise<boolean>) | undefined;
}

function visibilityNowMs(deps: PiVisibilityTickOpts): number {
  return typeof deps.nowMs === "function" ? deps.nowMs() : deps.nowMs;
}

async function expireVisibilityLease(deps: PiVisibilityTickOpts): Promise<void> {
  try {
    await deps.store.expireLease(deps.row.id, deps.leasedBy, new Date(visibilityNowMs(deps)), null);
  } catch (err) {
    deps.logger(`${deps.role} visibility expire failed ${deps.row.jobKey}: ${errorMessage(err)}`);
  }
}

async function recoverVisibilityLease(
  deps: PiVisibilityTickOpts,
  opts?: { forceCancel?: boolean }
): Promise<"cancelled" | "recovered" | "stopped" | "uncertain"> {
  let current: ReviewJobRecord | undefined;
  try {
    current = await deps.store.get(deps.row.id);
  } catch (err) {
    deps.logger(`${deps.role} visibility reread failed ${deps.row.jobKey}: ${errorMessage(err)}`);
    await expireVisibilityLease(deps);
    return "uncertain";
  }
  if (!current) {
    deps.logger(`${deps.role} visibility reread found no row ${deps.row.jobKey}`);
    await expireVisibilityLease(deps);
    return "uncertain";
  }
  if (current.state === "cancelled") return "cancelled";
  if (current.state !== "leased" || current.leasedBy !== deps.leasedBy) return "stopped";

  let cancel = opts?.forceCancel === true || current.cancelRequested;
  if (!cancel) {
    try {
      cancel = await deps.store.isCancelRequested(current.id);
    } catch (err) {
      deps.logger(`${deps.role} visibility cancel check failed ${deps.row.jobKey}: ${errorMessage(err)}`);
      await expireVisibilityLease(deps);
      return "uncertain";
    }
  }
  if (cancel) {
    if (deps.onCancel) {
      try {
        if (await deps.onCancel()) return "cancelled";
      } catch (err) {
        deps.logger(`${deps.role} visibility cancel settle failed ${deps.row.jobKey}: ${errorMessage(err)}`);
      }
    }
    try {
      await deps.store.markCancelled(current.id, deps.leasedBy);
      deps.logger(`${deps.role} job ${deps.row.jobKey} cancelled`);
      return "cancelled";
    } catch (err) {
      deps.logger(`${deps.role} visibility cancel settle failed ${deps.row.jobKey}: ${errorMessage(err)}`);
      await expireVisibilityLease(deps);
      return "uncertain";
    }
  }
  await expireVisibilityLease(deps);
  return "recovered";
}

type VisibilityWaitRequeue = {
  backoffMs: number;
  marker: string;
  count: number;
  resetAtMs?: number | undefined;
  causeCode: string;
};

async function handleVisibilityWaitRequeue(deps: PiVisibilityTickOpts, wait: VisibilityWaitRequeue): Promise<boolean> {
  let cancelRequested: boolean;
  try {
    cancelRequested = await deps.store.isCancelRequested(deps.row.id);
  } catch (readErr) {
    deps.logger(`${deps.role} visibility cancel check failed ${deps.row.jobKey}: ${errorMessage(readErr)}`);
    const outcome = await recoverVisibilityLease(deps);
    if (outcome === "recovered" || outcome === "uncertain") await deps.onRecovery?.();
    return true;
  }
  if (cancelRequested) {
    await recoverVisibilityLease(deps, { forceCancel: true });
    return true;
  }
  let acknowledged = false;
  let failure = "";
  try {
    acknowledged = await deps.store.requeueInfra(
      deps.row.id,
      deps.leasedBy,
      wait.backoffMs,
      wait.marker,
      new Date(visibilityNowMs(deps)),
      null
    );
    if (!acknowledged) failure = "refused by ledger";
  } catch (writeErr) {
    failure = errorMessage(writeErr);
  }
  if (acknowledged) {
    const resetSuffix = wait.resetAtMs != null ? ` reset=${new Date(wait.resetAtMs).toISOString()}` : "";
    deps.logger(
      `visibility-wait ${deps.row.jobKey} backoff=${wait.backoffMs} n=${wait.count} cause=${wait.causeCode}${resetSuffix}`
    );
    await deps.onRecovery?.();
    return true;
  }
  deps.logger(`${deps.role} visibility wait requeue failed ${deps.row.jobKey}: ${failure}`);
  const outcome = await recoverVisibilityLease(deps);
  if (outcome === "recovered" || outcome === "uncertain") await deps.onRecovery?.();
  return true;
}

async function handleVisibilityExhaust(deps: PiVisibilityTickOpts, reason: string, nowMs: number): Promise<boolean> {
  let cancelRequested: boolean;
  try {
    cancelRequested = await deps.store.isCancelRequested(deps.row.id);
  } catch (readErr) {
    deps.logger(`${deps.role} visibility cancel check failed ${deps.row.jobKey}: ${errorMessage(readErr)}`);
    const outcome = await recoverVisibilityLease(deps);
    if (outcome === "recovered" || outcome === "uncertain") await deps.onRecovery?.();
    return true;
  }
  if (cancelRequested) {
    await recoverVisibilityLease(deps, { forceCancel: true });
    return true;
  }
  let settled = false;
  if (deps.onExhausted) {
    try {
      settled = await deps.onExhausted(reason, nowMs);
    } catch (settleErr) {
      deps.logger(`${deps.role} visibility exhaust settle failed ${deps.row.jobKey}: ${errorMessage(settleErr)}`);
    }
  }
  if (!settled) {
    const outcome = await recoverVisibilityLease(deps);
    if (outcome === "recovered" || outcome === "uncertain") await deps.onRecovery?.();
  }
  return true;
}

export async function handlePiVisibilityTickError(deps: PiVisibilityTickOpts, err: unknown): Promise<boolean> {
  if (isPiVisibilityCancelledError(err)) {
    await recoverVisibilityLease(deps, { forceCancel: true });
    return true;
  }
  if (isPiVisibilityWaitError(err)) {
    return await handleVisibilityWaitRequeue(deps, err);
  }
  if (isVisibilityWaitMarker(deps.row.error) && (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err))) {
    const nowMs = visibilityNowMs(deps);
    const failure = visibilityFailureFromError(err, "GitHub rate limit wait");
    const decision = decideVisibilityWait(deps.row.error, nowMs, failure);
    if (decision.action === "requeue") return await handleVisibilityWaitRequeue(deps, decision);
    const reason = formatVisibilityExhaustedReason(deps.row.owner, deps.row.repo, decision);
    deps.logger(`${deps.role} visibility exhausted ${deps.row.jobKey}: ${reason}`);
    return await handleVisibilityExhaust(deps, reason, nowMs);
  }
  if (isPiVisibilitySettleError(err)) {
    deps.logger(`${deps.role} visibility settlement failed ${deps.row.jobKey}: ${errorMessage(err.cause ?? err)}`);
    const outcome = await recoverVisibilityLease(deps);
    if (outcome === "recovered" || outcome === "uncertain") await deps.onRecovery?.();
    return true;
  }
  return false;
}
