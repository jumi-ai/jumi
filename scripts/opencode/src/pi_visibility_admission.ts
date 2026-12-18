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

import { extractWorkingIssueNumber, isJumiPrIdentity, isWipOrDraft } from "./gitea_issues.ts";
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
import { hasWriteAccessFromPermission } from "./permissions.ts";
import { buildPiAttemptStamp, type PiAttemptRole, type PiAttemptStamp } from "./pi_attempt.ts";
import { checkPiHandoff, type PiDataScope, type PiResolvedRoute } from "./pi_profiles.ts";
import { type PiDeployment, piChainForJob, piEligibleRoutesForJob, piScopeForRepo } from "./pi_runtime.ts";
import type { Pull, Repo } from "./ports.ts";
import { type PersistReviewResult, PR_AUTHOR_CANNOT_PUSH } from "./review.ts";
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

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function sameSha(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function missingFailure(causeCode: string, causeLabel: string): GithubVisibilityFailure {
  return { kind: "unknown", causeCode, causeLabel };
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

interface PrDetail {
  raw: Record<string, unknown>;
  pr: Pull;
}

function validatePrDetail(
  raw: unknown,
  expectedHeadSha: string
): { ok: true; detail: PrDetail } | { stale: string } | { wait: GithubVisibilityFailure } {
  if (!isRecordLike(raw)) return { wait: missingFailure("pr-missing", "PR detail missing") };
  const state = trimmedString(raw.state);
  if (!state) return { wait: missingFailure("pr-state-missing", "PR state missing") };

  const mergedAt = raw.merged_at;
  const mergedAtPresent =
    (typeof mergedAt === "string" && mergedAt.trim() !== "") ||
    (typeof mergedAt === "number" && Number.isFinite(mergedAt));
  if (raw.merged === true || mergedAtPresent) return { stale: "PR is already merged" };
  if (state.toLowerCase() !== "open") return { stale: `PR is ${state}` };
  const hasMergedAtNull = Object.hasOwn(raw, "merged_at") && mergedAt === null;
  if (raw.merged !== false && !hasMergedAtNull) {
    if (raw.merged !== undefined) {
      return { wait: missingFailure("pr-merged-malformed", "PR merged state malformed") };
    }
    return { wait: missingFailure("pr-merged-missing", "PR merged state missing") };
  }

  const head = isRecordLike(raw.head) ? raw.head : undefined;
  if (!head) return { wait: missingFailure("pr-head-missing", "PR head missing") };
  const liveSha = trimmedString(head.sha);
  if (!liveSha) return { wait: missingFailure("pr-head-sha-missing", "PR head SHA missing") };
  const expected = trimmedString(expectedHeadSha);
  if (!expected) return { wait: missingFailure("stored-head-missing", "stored PR head SHA missing") };
  if (!sameSha(liveSha, expected)) return { stale: `PR head changed from ${expected} to ${liveSha}` };

  return { ok: true, detail: { raw, pr: raw as unknown as Pull } };
}

async function revalidateDueVisibilityReview(opts: {
  api: {
    getPR(owner: string, repo: string, prNumber: number): Promise<unknown>;
    getCollaboratorPermission?(
      owner: string,
      repo: string,
      username: string
    ): Promise<{ permission: string; role_name?: string } | undefined>;
  };
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  isCancelRequested?: (() => Promise<boolean>) | undefined;
}): Promise<VisibilityRevalidation> {
  const firstCancel = await checkVisibilityCancellation(opts.isCancelRequested);
  if (firstCancel.status === "cancelled") return { status: "cancelled" };
  if (firstCancel.status === "wait") return { status: "wait", failure: firstCancel.failure };

  let raw: unknown;
  try {
    raw = await opts.api.getPR(opts.owner, opts.repo, opts.prNumber);
  } catch (err) {
    return { status: "wait", failure: visibilityFailureFromError(err, "PR detail read failed") };
  }
  const validated = validatePrDetail(raw, opts.headSha);
  if ("stale" in validated) return { status: "stale", reason: validated.stale };
  if ("wait" in validated) return { status: "wait", failure: validated.wait };
  const { raw: detail, pr } = validated.detail;

  // Preserve existing fork review eligibility: a same-repository head needs
  // no permission lookup; a fork or missing head repo keeps the collaborator
  // write check, while a failed lookup waits under the visibility bounds.
  const head = isRecordLike(detail.head) ? detail.head : undefined;
  const headRepo = head && isRecordLike(head.repo) ? head.repo : undefined;
  const headRepoName = trimmedString(headRepo?.full_name);
  const sameRepo = headRepoName.toLowerCase() === `${opts.owner}/${opts.repo}`.toLowerCase();
  if (!sameRepo) {
    const user = isRecordLike(detail.user) ? detail.user : undefined;
    const login = trimmedString(user?.login);
    const getPermission = opts.api.getCollaboratorPermission;
    if (typeof getPermission !== "function" || !login) {
      return { status: "stale", reason: PR_AUTHOR_CANNOT_PUSH };
    }
    try {
      const permission = await getPermission.call(opts.api, opts.owner, opts.repo, login);
      if (!hasWriteAccessFromPermission(permission)) {
        return { status: "stale", reason: PR_AUTHOR_CANNOT_PUSH };
      }
    } catch (err) {
      return { status: "wait", failure: visibilityFailureFromError(err, "author permission read failed") };
    }
  }

  const lastCancel = await checkVisibilityCancellation(opts.isCancelRequested);
  if (lastCancel.status === "cancelled") return { status: "cancelled" };
  if (lastCancel.status === "wait") return { status: "wait", failure: lastCancel.failure };
  return { status: "eligible", pr };
}

function labelName(label: unknown): string {
  if (typeof label === "string") return label;
  if (isRecordLike(label) && typeof label.name === "string") return label.name;
  return "";
}

function labelsHavePickup(labels: readonly unknown[], pickupLabel: string): boolean {
  const wanted = pickupLabel.trim().toLowerCase() || "jumi";
  for (const label of labels) {
    if (labelName(label).trim().toLowerCase() === wanted) return true;
  }
  return false;
}

function workingIssueOf(
  raw: Record<string, unknown>,
  rowIssueNumber: number,
  prNumber: number,
  botUsername: string
): { number?: number; jumi: boolean; closingMismatch: boolean } {
  const pr = raw as unknown as Parameters<typeof isJumiPrIdentity>[0];
  const jumi = isJumiPrIdentity(pr, botUsername);
  let extracted: number | undefined;
  try {
    extracted = extractWorkingIssueNumber(raw as unknown as Parameters<typeof extractWorkingIssueNumber>[0]);
  } catch {
    extracted = undefined;
  }
  if (jumi && extracted !== undefined && Number.isFinite(rowIssueNumber) && rowIssueNumber > 0) {
    if (rowIssueNumber !== prNumber && rowIssueNumber !== extracted) {
      return { jumi, closingMismatch: true };
    }
  }
  if (extracted !== undefined) return { number: extracted, jumi, closingMismatch: false };
  if (jumi && Number.isFinite(rowIssueNumber) && rowIssueNumber > 0 && rowIssueNumber !== prNumber) {
    return { number: rowIssueNumber, jumi, closingMismatch: false };
  }
  return { jumi, closingMismatch: false };
}

async function revalidateDueVisibilityFollowUp(opts: {
  api: {
    getPR(owner: string, repo: string, prNumber: number): Promise<unknown>;
    getIssue?(owner: string, repo: string, issueNumber: number): Promise<unknown>;
  };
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
  if (firstCancel.status === "wait") return { status: "wait", failure: firstCancel.failure };

  let raw: unknown;
  try {
    raw = await opts.api.getPR(opts.owner, opts.repo, opts.prNumber);
  } catch (err) {
    return { status: "wait", failure: visibilityFailureFromError(err, "PR detail read failed") };
  }
  const validated = validatePrDetail(raw, opts.headSha);
  if ("stale" in validated) return { status: "stale", reason: validated.stale };
  if ("wait" in validated) return { status: "wait", failure: validated.wait };
  const { raw: detail, pr } = validated.detail;

  const head = isRecordLike(detail.head) ? detail.head : undefined;
  const headRepo = head && isRecordLike(head.repo) ? head.repo : undefined;
  const headRepoName = trimmedString(headRepo?.full_name);
  if (!headRepoName)
    return { status: "wait", failure: missingFailure("pr-head-repo-missing", "PR head repository missing") };
  if (headRepoName.toLowerCase() !== `${opts.owner}/${opts.repo}`.toLowerCase()) {
    return { status: "stale", reason: "fork pull request" };
  }
  if (detail.draft === true) return { status: "stale", reason: "draft or WIP pull request" };
  if (typeof detail.title === "string" && isWipOrDraft({ title: detail.title, draft: false })) {
    return { status: "stale", reason: "draft or WIP pull request" };
  }

  const pickupLabel = (opts.pickupLabel ?? "").trim() || "jumi";
  const labelsKnown = Array.isArray(detail.labels);
  let picked = labelsKnown && labelsHavePickup(detail.labels as readonly unknown[], pickupLabel);

  if (!picked) {
    const working = workingIssueOf(detail, opts.issueNumber ?? 0, opts.prNumber, opts.botUsername);
    if (working.closingMismatch) return { status: "stale", reason: "closing issue mismatch" };
    if (working.number !== undefined) {
      if (typeof opts.api.getIssue !== "function") {
        return { status: "wait", failure: missingFailure("issue-reader-missing", "issue reader unavailable") };
      }
      let rawIssue: unknown;
      try {
        rawIssue = await opts.api.getIssue(opts.owner, opts.repo, working.number);
      } catch (err) {
        return { status: "wait", failure: visibilityFailureFromError(err, "issue detail read failed") };
      }
      if (!isRecordLike(rawIssue))
        return { status: "wait", failure: missingFailure("issue-missing", "issue detail missing") };
      const issueState = trimmedString(rawIssue.state);
      if (!issueState) return { status: "wait", failure: missingFailure("issue-state-missing", "issue state missing") };
      if (issueState.toLowerCase() !== "open") return { status: "stale", reason: "issue not open" };
      if (!Array.isArray(rawIssue.labels)) {
        return { status: "wait", failure: missingFailure("issue-labels-missing", "issue labels missing") };
      }
      picked = labelsHavePickup(rawIssue.labels as readonly unknown[], pickupLabel);
      if (!picked) return { status: "stale", reason: `not labeled ${pickupLabel}` };
    } else if (!labelsKnown) {
      return { status: "wait", failure: missingFailure("pr-labels-missing", "PR labels missing") };
    } else {
      return { status: "stale", reason: working.jumi ? "working issue missing" : `not labeled ${pickupLabel}` };
    }
  }

  const lastCancel = await checkVisibilityCancellation(opts.isCancelRequested);
  if (lastCancel.status === "cancelled") return { status: "cancelled" };
  if (lastCancel.status === "wait") return { status: "wait", failure: lastCancel.failure };
  return { status: "eligible", pr };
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

export async function handlePiVisibilityTickError(deps: PiVisibilityTickOpts, err: unknown): Promise<boolean> {
  if (isPiVisibilityCancelledError(err)) {
    await recoverVisibilityLease(deps, { forceCancel: true });
    return true;
  }
  if (isPiVisibilityWaitError(err)) {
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
        err.backoffMs,
        err.marker,
        new Date(visibilityNowMs(deps)),
        null
      );
      if (!acknowledged) failure = "refused by ledger";
    } catch (writeErr) {
      failure = errorMessage(writeErr);
    }
    if (acknowledged) {
      const resetSuffix = err.resetAtMs != null ? ` reset=${new Date(err.resetAtMs).toISOString()}` : "";
      deps.logger(
        `visibility-wait ${deps.row.jobKey} backoff=${err.backoffMs} n=${err.count} cause=${err.causeCode}${resetSuffix}`
      );
      await deps.onRecovery?.();
      return true;
    }
    deps.logger(`${deps.role} visibility wait requeue failed ${deps.row.jobKey}: ${failure}`);
    const outcome = await recoverVisibilityLease(deps);
    if (outcome === "recovered" || outcome === "uncertain") await deps.onRecovery?.();
    return true;
  }
  if (isPiVisibilitySettleError(err)) {
    deps.logger(`${deps.role} visibility settlement failed ${deps.row.jobKey}: ${errorMessage(err.cause ?? err)}`);
    const outcome = await recoverVisibilityLease(deps);
    if (outcome === "recovered" || outcome === "uncertain") await deps.onRecovery?.();
    return true;
  }
  return false;
}
