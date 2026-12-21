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

import { classifyDuePullEligibility, type DuePullPolicy } from "./due_pull_eligibility.ts";
import { githubPrReadWaitErrorFrom, malformedGithubPrDetailError } from "./github_pr_read.ts";
import {
  decideVisibilityWait,
  formatVisibilityExhaustedReason,
  type GithubVisibilityFailure,
  isVisibilityWaitMarker,
  PiVisibilityCancelledError,
  PiVisibilitySettleError,
  PiVisibilityStoppedError,
  PiVisibilityWaitError,
  readGithubVisibilityScope,
  visibilityFailureFromError,
} from "./github_visibility.ts";
import { buildPiAttemptStamp, type PiAttemptRole, type PiAttemptStamp } from "./pi_attempt.ts";
import { dueGithubPrReadRetryValidation } from "./pi_pool_hold.ts";
import { checkPiHandoff, type PiDataScope, type PiResolvedRoute } from "./pi_profiles.ts";
import { type PiDeployment, piChainForJob, piEligibleRoutesForJob, piScopeForRepo } from "./pi_runtime.ts";
import type { Pull, Repo } from "./ports.ts";
import type { PersistReviewResult } from "./review.ts";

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
  isDueLeaseCurrent?: (() => Promise<boolean>) | undefined;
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

/** GitHub visibility deferral applies to reviews and follow-ups that carry a PR. */
function visibilityGateApplies(job: VisibilityJobLike, role: PiAttemptRole): boolean {
  if (job.forgeKind !== "github" || job.deferGithubVisibility === false) return false;
  return role === "review" || (role === "follow-up" && typeof job.prNumber === "number");
}

type VisibilityRevalidation =
  | { status: "eligible"; pr: Pull }
  | { status: "cancelled" }
  | { status: "stale"; reason: string }
  | { status: "wait"; failure: GithubVisibilityFailure };

type VisibilityCancelCheck =
  | { status: "active" }
  | { status: "cancelled" }
  | { status: "stopped" }
  | { status: "wait"; failure: GithubVisibilityFailure };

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

async function checkVisibilityAccess(
  isCancelRequested: (() => Promise<boolean>) | undefined,
  isDueLeaseCurrent: (() => Promise<boolean>) | undefined
): Promise<VisibilityCancelCheck> {
  const cancelled = await checkVisibilityCancellation(isCancelRequested);
  if (cancelled.status !== "active" || typeof isDueLeaseCurrent !== "function") return cancelled;
  try {
    return (await isDueLeaseCurrent()) ? { status: "active" } : { status: "stopped" };
  } catch (err) {
    return { status: "wait", failure: visibilityFailureFromError(err, "lease revalidation read failed") };
  }
}

function classificationWait(failure: GithubVisibilityFailure): VisibilityRevalidation {
  return { status: "wait", failure };
}

async function revalidateDueVisibility(opts: {
  api: VisibilityJobLike["api"];
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  mode: "review" | "follow-up";
  policy: DuePullPolicy;
  issueNumber?: number | undefined;
  isCancelRequested?: (() => Promise<boolean>) | undefined;
  isDueLeaseCurrent?: (() => Promise<boolean>) | undefined;
}): Promise<VisibilityRevalidation> {
  const firstCancel = await checkVisibilityAccess(opts.isCancelRequested, opts.isDueLeaseCurrent);
  if (firstCancel.status === "cancelled") return { status: "cancelled" };
  if (firstCancel.status === "stopped") throw new PiVisibilityStoppedError();
  if (firstCancel.status === "wait") return classificationWait(firstCancel.failure);

  let result: Awaited<ReturnType<typeof classifyDuePullEligibility>> | undefined;
  let classifyFailure: GithubVisibilityFailure | undefined;
  try {
    result = await classifyDuePullEligibility({
      api: opts.api,
      owner: opts.owner,
      repo: opts.repo,
      prNumber: opts.prNumber,
      headSha: opts.headSha,
      ...(opts.issueNumber !== undefined ? { issueNumber: opts.issueNumber } : {}),
      mode: opts.mode,
      policy: opts.policy,
    });
  } catch (err) {
    classifyFailure = visibilityFailureFromError(err, "PR revalidation read failed");
  }
  const lastCancel = await checkVisibilityAccess(opts.isCancelRequested, opts.isDueLeaseCurrent);
  if (lastCancel.status === "cancelled") return { status: "cancelled" };
  if (lastCancel.status === "stopped") throw new PiVisibilityStoppedError();
  if (classifyFailure) return classificationWait(classifyFailure);
  if (lastCancel.status === "wait") return classificationWait(lastCancel.failure);
  if (!result)
    return classificationWait({
      kind: "unknown",
      causeCode: "revalidation",
      causeLabel: "PR revalidation unavailable",
    });
  if (result.status === "retain") {
    return classificationWait({ kind: "unknown", causeCode: "revalidation", causeLabel: result.reason });
  }
  if (result.status === "retire") return { status: "stale", reason: result.reason };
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

export type VisibilityEarlyOutcome =
  { status: "continue"; pr: Pull; revalidated?: boolean } | { status: "skipped"; reason: string };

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
  if (!visibilityGateApplies(job, "review") || !isVisibilityWaitMarker(job.prevError)) {
    let pr: Pull;
    try {
      pr = await job.api.getPR(job.owner, job.repo, job.prNumber as number);
    } catch (err) {
      // Ordinary review admission (jumi#1445): a qualifying GitHub PR-detail
      // 5xx/timeout defers this leased row on the shared infra ladder
      // instead of spending a review attempt. Visibility-deferred due
      // leases never reach here and keep their revalidation waits.
      const wait = githubPrReadWaitErrorFrom(err, visibilityGateApplies(job, "review"));
      if (wait) throw wait;
      throw err;
    }
    // Due infra-retry lease: fresh detail must be present and well-formed
    // before inference; closed/merged/moved detail keeps the caller's
    // existing skip path, malformed detail fails ordinarily.
    const validation = dueGithubPrReadRetryValidation(job.prevError, pr, job.headSha ?? "", job.prNumber);
    if (validation?.status === "malformed") {
      throw malformedGithubPrDetailError(job.owner, job.repo, job.prNumber as number, validation.reason);
    }
    return { status: "continue", pr };
  }
  const names = routeNamesForJob(job);
  const revalidation = await revalidateDueVisibility({
    api: job.api,
    owner: job.owner,
    repo: job.repo,
    prNumber: job.prNumber as number,
    headSha: job.headSha ?? "",
    mode: "review",
    policy: { botUsername: "" },
    isCancelRequested: job.isCancelRequested,
    isDueLeaseCurrent: job.isDueLeaseCurrent,
  });
  const outcome = await settleDueRevalidation(revalidation, {
    prevError: job.prevError,
    nowMs: nowMsOf(job.seams),
    owner: job.owner,
    repo: job.repo,
    prNumber: job.prNumber as number,
    log,
    persistSkip: (reason) => persistVisibilityResult(persist, { kind: "skip", reason }),
    persistExhausted: (reason) => persistDeniedWithRoute(persist, reason, names[0], job, "review"),
  });
  return outcome.status === "continue" ? { ...outcome, revalidated: true } : outcome;
}

export async function prepareFollowUpPrVisibility(
  job: VisibilityJobLike,
  persist: (result: PersistReviewResult) => Promise<void>,
  firstRoute: PiResolvedRoute,
  role: PiAttemptRole
): Promise<VisibilityPrEarlyOutcome> {
  const log = logOf(job.logger);
  if (!visibilityGateApplies(job, role) || !isVisibilityWaitMarker(job.prevError)) return { status: "continue" };
  const revalidation = await revalidateDueVisibility({
    api: job.api,
    owner: job.owner,
    repo: job.repo,
    prNumber: job.prNumber as number,
    headSha: job.headSha ?? "",
    issueNumber: job.issueNumber,
    mode: "follow-up",
    policy: {
      botUsername: job.config?.botUsername ?? "",
      ...(job.pickupLabel !== undefined ? { pickupLabel: job.pickupLabel } : {}),
    },
    isCancelRequested: job.isCancelRequested,
    isDueLeaseCurrent: job.isDueLeaseCurrent,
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
  let scope: PiDataScope;
  let visibilityFailed = false;
  if (visibilityGateApplies(job, role)) {
    const gate = await admitGithubVisibilityScope({
      api: job.api,
      owner: job.owner,
      repo: job.repo,
      prevError: job.prevError ?? null,
      nowMs: nowMsOf(job.seams),
      log,
      isCancelRequested: job.isCancelRequested,
      isDueLeaseCurrent: job.isDueLeaseCurrent,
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
    try {
      await persist({
        kind: "error",
        error: reason,
        piAttempt: buildPiAttemptStamp({ route: firstRoute, role, outcome: "denied" }),
      });
    } catch (err) {
      throw new PiVisibilitySettleError(reason, err);
    }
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
  isDueLeaseCurrent?: (() => Promise<boolean>) | undefined;
  persistExhausted: (reason: string) => Promise<void>;
}): Promise<{ status: "continue"; scope: "public" | "private" } | { status: "skipped"; reason: string }> {
  const recheck = isVisibilityWaitMarker(opts.prevError);
  const check = async (): Promise<
    | { status: "ok" }
    | { status: "cancelled" }
    | { status: "stopped" }
    | { status: "wait"; failure: GithubVisibilityFailure }
  > => {
    if (!recheck) return { status: "ok" };
    const access = await checkVisibilityAccess(opts.isCancelRequested, opts.isDueLeaseCurrent);
    if (access.status === "active") return { status: "ok" };
    return access;
  };
  const before = await check();
  if (before.status === "cancelled") throw new PiVisibilityCancelledError();
  if (before.status === "stopped") throw new PiVisibilityStoppedError();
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
  const after = await check();
  if (after.status === "cancelled") throw new PiVisibilityCancelledError();
  if (after.status === "stopped") throw new PiVisibilityStoppedError();
  if (after.status === "wait") {
    return await deferOrExhaustVisibility({
      prevError: opts.prevError,
      nowMs: opts.nowMs,
      failure: scope.state === "unknown" ? scope.failure : after.failure,
      owner: opts.owner,
      repo: opts.repo,
      log: opts.log,
      settleExhausted: opts.persistExhausted,
    });
  }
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
  return { status: "continue", scope: scope.state };
}
