/**
 * Resume GitHub Pi first-PR publication after a verified push (jumi#1428).
 *
 * The parent records a durable publication record before pushing (see
 * `pi_first_pr_store.ts`), then publishes from that record. A retry, lease
 * reclaim or same-generation redelivery finds the record and retries only
 * publication: no model work, no commit, no push, no ref deletion or
 * overwrite. Cancel/relabel (a different generation) cannot adopt, replace or
 * publish; the original record is preserved for manual reconciliation.
 * Before the single claimed create it revalidates the owner policy, the
 * unchanged open issue and pickup label, native blockers, the intended
 * default branch, the exact branch SHA and a complete all-state pull history.
 * Inconclusive reads retry within the existing bounds (preserving reset or
 * Retry-After, attempt and budget); definite ineligibility stops visibly with
 * the ref, SHA, base, phase and sanitized cause. Once creation may have
 * started, no later attempt ever POSTs again and `create-claimed`/`created`
 * are never erased or demoted.
 */

import { createHash } from "node:crypto";
import { scheduleAutomergeForNewPr } from "./automerge.ts";
import { blockedOnComment, checkIssueBlockers } from "./dependencies.ts";
import { EngineFailedError } from "./engine.ts";
import type { ForgeKind } from "./forge.ts";
import { isNotFoundError } from "./forge_errors.ts";
import { pullRequestWorkingOnIssue } from "./gitea_issues.ts";
import {
  decideGithubRateLimitRetry,
  GithubRateLimitWaitError,
  githubRateLimitResetAtMs,
  githubRateLimitRetryAfterMs,
  isGithubRateLimitError,
  isGithubRateLimitWaitError,
} from "./github_rate_limit.ts";
import { confirmProvenancePublication, type ImplementResult, workerPublishSecrets } from "./implement.ts";
import { markIssueWorkPrOpenedForActiveLease } from "./issue_work_admission.ts";
import { loadOwnerState, ownerDenialReason } from "./owner_denial.ts";
import type { PiAttemptStamp } from "./pi_attempt.ts";
import type {
  PiFirstPrKey,
  PiFirstPrPhase,
  PiFirstPrPublicationStore,
  PiFirstPrRecord,
  PiFirstPrRow,
} from "./pi_first_pr_store.ts";
import { buildPiFirstPrBody } from "./pi_pr_body.ts";
import { abandonPiWorkerNoPushIntent, preparePiWorkerProvenance } from "./pi_provenance.ts";
import type { IssueApi, Pull } from "./ports.ts";
import type { RemainingItem } from "./pr_closing.ts";
import { ProvenanceCollector, type ProvenanceStore } from "./provenance.ts";
import {
  conventionsFromLoad,
  effectivePickupLabel,
  isRepoUnreadableMergedLoad,
  loadSettingsSnapshot,
  type RepoConventions,
} from "./repo_settings.ts";
import { DEFAULT_PICKUP_LABEL } from "./repo_settings_shared.ts";
import type { PersistReviewResult } from "./review.ts";
import type { RunnerStamp } from "./runners.ts";
import { errorMessage } from "./util/error.ts";
import { redactGitSecrets } from "./workspace.ts";

export interface PiFirstPrContext {
  api: IssueApi;
  owner: string;
  repo: string;
  issueNumber: number;
  botUsername: string;
  giteaToken?: string;
  defaultBranch?: string;
  configRequiredOwners?: readonly string[] | Set<string> | Record<string, string | undefined> | undefined | null;
  ownerConfig?: unknown;
  forgeKind?: string;
  automergeRepos?: readonly string[];
  automergeEnabled?: boolean;
  trustedSenderLogins?: readonly string[];
  log: (message: string) => void;
  savePi: (result: PersistReviewResult) => Promise<void>;
  provenance?: ProvenanceStore;
  provenanceJob?: { jobId: number; jobKey: string; delivery: string; kind: string; forge: string; issueNumber: number };
  firstPrPublications?: PiFirstPrPublicationStore;
  generation?: number;
  pickupLabel?: string;
  /** Validated pickup label from the same settings snapshot as `closingKeyword`; wins over the tick-policy `pickupLabel`. */
  resolvedPickupLabel?: string;
  title?: string;
  body?: string;
  revalidateLease?: () => Promise<boolean>;
  abortSignal?: AbortSignal;
  prevError?: string | null;
  nowMs: () => number;
  random?: () => number;
}

/** Recovery applies only to new GitHub Pi implement jobs with a durable ledger. */
export function isPiFirstPrRecoveryApplicable(args: {
  kind: string;
  forgeKind?: string;
  provenance?: unknown;
  provenanceJob?: { forge?: string } | undefined;
  firstPrPublications?: unknown;
}): boolean {
  if (args.kind !== "implement") return false;
  if (args.forgeKind !== "github" && args.provenanceJob?.forge !== "github") return false;
  return Boolean(args.provenance && args.provenanceJob && args.firstPrPublications);
}

export function piFirstPrTaskFingerprint(task: {
  owner: string;
  repo: string;
  issueNumber: number;
  title?: string;
  body?: string | null;
}): string {
  const payload = JSON.stringify([task.owner, task.repo, task.issueNumber, task.title ?? "", task.body ?? ""]);
  return createHash("sha256").update(payload).digest("hex");
}

/**
 * Resolve the repository conventions (branch prefix, closing keyword and
 * effective pickup label) the first-PR record and its publication rechecks
 * depend on. Invalid or unreadable settings (including a merged load behind
 * a valid owner file whose repository file could not be read) throw instead
 * of silently binding defaults, and recognized GitHub limits rethrow so the
 * caller's existing wait/retry decision preserves reset, Retry-After,
 * attempt and budget.
 */
async function resolvePiFirstPrConventions(
  ctx: Pick<PiFirstPrContext, "api" | "owner" | "repo">,
  base: string
): Promise<RepoConventions & { pickupLabel: string }> {
  const snapshot = await loadSettingsSnapshot(ctx.api, ctx.owner, ctx.repo, base, {
    rethrowRateLimit: true,
  });
  if (snapshot.state === "threw") throw snapshot.error;
  if (snapshot.state === "no-branch") throw new Error("repository conventions read is unavailable");
  if (snapshot.load.state === "invalid") {
    throw new Error(`repository settings invalid for ${ctx.owner}/${ctx.repo}@${base}: ${snapshot.load.error}`);
  }
  if (isRepoUnreadableMergedLoad(snapshot.load)) {
    throw new Error(
      `repository settings unreadable for ${ctx.owner}/${ctx.repo}@${base}: repository settings file could not be read`
    );
  }
  return { ...conventionsFromLoad(snapshot.load), pickupLabel: effectivePickupLabel(snapshot.load) };
}

/**
 * Repository conventions for a pre-claim recheck: an unreadable settings
 * file is an inconclusive recheck (recognized GitHub limits keep their
 * existing wait), never a silent default that could miss a blocker or
 * false-stop a custom-prefix linked pull. Returns the settled result
 * directly when the read is inconclusive.
 */
async function resumeConventions(
  ctx: PiFirstPrContext,
  row: PiFirstPrRow,
  base: string
): Promise<RepoConventions | ImplementResult> {
  try {
    return await resolvePiFirstPrConventions(ctx, base);
  } catch (err) {
    return inconclusive(ctx, row, err);
  }
}

/**
 * Branch prefix for a read-only details lookup that only names known pulls
 * in a stop reason: an unreadable settings file falls back to the default
 * prefix (the stop itself never depends on the lookup).
 */
async function bestEffortPiFirstPrBranchPrefix(
  ctx: Pick<PiFirstPrContext, "api" | "owner" | "repo">,
  base: string
): Promise<string | undefined> {
  try {
    return (await resolvePiFirstPrConventions(ctx, base)).branchPrefix;
  } catch {
    return undefined;
  }
}

/**
 * Pre-model closing-policy and pickup-label resolution for a first-PR
 * implement job: a failed read aborts before checkout/model as a bounded
 * retry (rate limits propagate to the tick's existing wait), so a retry
 * never reruns an implementation that already landed. Non-applicable jobs
 * return undefined.
 */
export async function resolvePiFirstPrClosingKeywordBeforeModel(args: {
  api: IssueApi;
  owner: string;
  repo: string;
  defaultBranch?: string;
  seams?: { skipPush?: boolean };
  applicable: boolean;
}): Promise<{ closingKeyword: string; pickupLabel: string } | undefined> {
  if (!args.applicable || args.seams?.skipPush === true) return undefined;
  if (typeof (args.api as { getRepoFile?: unknown }).getRepoFile !== "function") return undefined;
  let base = args.defaultBranch?.trim() || undefined;
  if (!base) {
    try {
      const info = await args.api.getRepo(args.owner, args.repo);
      base =
        typeof info?.default_branch === "string" && info.default_branch.trim() ? info.default_branch.trim() : undefined;
    } catch (err) {
      if (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err)) throw err;
      throw new EngineFailedError(
        `pi first-pr base branch cannot be resolved for ${args.owner}/${args.repo}: ${errorMessage(err)}`,
        true
      );
    }
  }
  if (!base) {
    throw new EngineFailedError(`pi first-pr base branch cannot be resolved for ${args.owner}/${args.repo}`, true);
  }
  try {
    const conventions = await resolvePiFirstPrConventions(args, base);
    return { closingKeyword: conventions.closingKeyword, pickupLabel: conventions.pickupLabel };
  } catch (err) {
    if (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err)) throw err;
    throw new EngineFailedError(
      `pi first-pr closing policy unreadable for ${args.owner}/${args.repo}@${base}: ${errorMessage(err)}`,
      true
    );
  }
}

function keyOf(ctx: PiFirstPrContext): PiFirstPrKey {
  return { forge: "github", owner: ctx.owner, repo: ctx.repo, issueNumber: ctx.issueNumber };
}

function secretsOf(ctx: PiFirstPrContext): (string | undefined)[] {
  return workerPublishSecrets(ctx.giteaToken, []);
}

function sanitize(ctx: PiFirstPrContext, text: string): string {
  return redactGitSecrets(text, secretsOf(ctx)).replace(/\s+/g, " ").trim().slice(0, 400);
}

function causeOf(ctx: PiFirstPrContext, err: unknown): string {
  return sanitize(ctx, errorMessage(err)) || "unknown error";
}

function detailReason(ctx: PiFirstPrContext, record: PiFirstPrRecord, cause: string): string {
  const pr = record.prNumber !== undefined ? ` pr=#${record.prNumber}${record.prUrl ? ` (${record.prUrl})` : ""}` : "";
  return (
    `pi first-pr publication phase=${record.phase} for ${ctx.owner}/${ctx.repo}#${ctx.issueNumber} ` +
    `ref=${record.branch} sha=${record.verifiedSha} base=${record.base}${pr}: ${cause}`
  );
}

async function leaseOk(ctx: PiFirstPrContext): Promise<boolean> {
  if (ctx.abortSignal?.aborted) return false;
  if (!ctx.revalidateLease) return true;
  try {
    return (await ctx.revalidateLease()) === true;
  } catch {
    return false;
  }
}

function infraError(ctx: PiFirstPrContext, record: PiFirstPrRecord, cause: string): EngineFailedError {
  const err = new EngineFailedError(detailReason(ctx, record, sanitize(ctx, cause)), true);
  (err as EngineFailedError & { piAttempt?: PiAttemptStamp }).piAttempt = record.stamp;
  return err;
}

async function rereadRow(ctx: PiFirstPrContext, fallback: PiFirstPrRecord): Promise<PiFirstPrRow | undefined> {
  try {
    return await ctx.firstPrPublications!.get(keyOf(ctx));
  } catch (err) {
    throw infraError(ctx, fallback, `durable record reread failed: ${causeOf(ctx, err)}`);
  }
}

/**
 * CAS transition with the required reread on failure: a thrown ledger write
 * is never guessed at — the durable phase is re-read, and only an exact
 * landing of this transition counts as success.
 */
async function tryTransition(
  ctx: PiFirstPrContext,
  row: PiFirstPrRow,
  expected: readonly PiFirstPrPhase[],
  next: PiFirstPrRecord
): Promise<boolean> {
  if (row.jobId !== next.jobId || row.record?.generation !== next.generation) {
    throw infraError(ctx, row.record ?? next, "durable mutation owner or generation does not match the read row");
  }
  try {
    return await ctx.firstPrPublications!.transition(keyOf(ctx), { expected, record: next });
  } catch (err) {
    const fresh = await rereadRow(ctx, row.record!);
    const landed = fresh?.record;
    if (
      landed &&
      landed.phase === next.phase &&
      landed.jobId === next.jobId &&
      landed.generation === next.generation &&
      (next.prNumber === undefined || landed.prNumber === next.prNumber) &&
      (next.prUrl === undefined || landed.prUrl === next.prUrl) &&
      (next.closingKeyword === undefined || landed.closingKeyword === next.closingKeyword) &&
      (next.schedulingAttempted === false || landed.schedulingAttempted === next.schedulingAttempted) &&
      (next.stopReason === undefined || landed.stopReason === next.stopReason)
    ) {
      return true;
    }
    throw infraError(
      ctx,
      row.record!,
      `durable transition to ${next.phase} failed and reread shows phase=${landed?.phase ?? "absent"}: ${causeOf(ctx, err)}`
    );
  }
}

/**
 * Lease lost/cancelled: never write a result. Throwing the bounded infra
 * error lets the tick's abort/cancel/lost-lease handling release or
 * requeue the job without spending this attempt on a terminal skip; a
 * later attempt under a current lease resumes from the durable record.
 */
function leaseLostError(ctx: PiFirstPrContext, row: PiFirstPrRow): EngineFailedError {
  return infraError(ctx, row.record!, "lease lost or cancelled; refusing further publication writes");
}

async function requireLease(ctx: PiFirstPrContext, row: PiFirstPrRow): Promise<void> {
  if (!(await leaseOk(ctx))) throw leaseLostError(ctx, row);
}

/**
 * Clear a proven pre-push record, rereading the durable row after any
 * failed or refused clear and retrying once before giving up. Returns
 * undefined when the row is gone; otherwise returns the reread row so the
 * caller can throw a bounded retry instead of guessing the outcome.
 */
async function tryClearPhases(
  ctx: PiFirstPrContext,
  fallback: PiFirstPrRecord,
  expected: readonly PiFirstPrPhase[]
): Promise<PiFirstPrRow | undefined> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // Revalidate on every pass: the previous clear/reread awaited the
    // ledger, and a cancelled or reclaimed job must not write another
    // clear. A lease loss here throws instead of clearing.
    await requireLease(ctx, {
      key: keyOf(ctx),
      jobId: fallback.jobId,
      record: fallback,
      corrupt: false,
      updatedAt: fallback.updatedAt,
    });
    try {
      if (
        await ctx.firstPrPublications!.clear(keyOf(ctx), {
          expected,
          expectedJobId: fallback.jobId,
          expectedGeneration: fallback.generation,
        })
      ) {
        return undefined;
      }
    } catch {
      // Fall through to the reread: a thrown clear may or may not have landed.
    }
    const fresh = await rereadRow(ctx, fallback);
    if (!fresh) return undefined;
    if (!fresh.record || !expected.includes(fresh.record.phase)) return fresh;
  }
  return rereadRow(ctx, fallback);
}

async function stoppedResult(ctx: PiFirstPrContext, row: PiFirstPrRow): Promise<ImplementResult> {
  const record = row.record!;
  await requireLease(ctx, row);
  const reason = record.stopReason ?? detailReason(ctx, record, "publication stopped");
  await ctx.savePi({ kind: "skip", reason, piAttempt: record.stamp });
  return { status: "skipped", reason };
}

/**
 * Save a visible skipped result without ever erasing or demoting the durable
 * `create-claimed` or `created` phase. Later edits, lost responses and
 * reconciliation reads keep the recorded phase as evidence.
 */
async function preservedStop(ctx: PiFirstPrContext, row: PiFirstPrRow, cause: string): Promise<ImplementResult> {
  const record = row.record!;
  await requireLease(ctx, row);
  const reason = detailReason(ctx, record, sanitize(ctx, cause));
  await ctx.savePi({ kind: "skip", reason, piAttempt: record.stamp });
  return { status: "skipped", reason };
}

/** Terminal visible stop: durably mark pre-creation records stopped, then save the skip. */
async function stop(ctx: PiFirstPrContext, row: PiFirstPrRow, cause: string): Promise<ImplementResult> {
  const record = row.record!;
  await requireLease(ctx, row);
  if (record.phase === "create-claimed" || record.phase === "created") {
    // Creation is durably claimed/recorded: never erase or demote either
    // phase; keep the evidence and report the stop visibly.
    return preservedStop(ctx, row, cause);
  }
  const reason = detailReason(ctx, record, sanitize(ctx, cause));
  const stopped: PiFirstPrRecord = { ...record, phase: "stopped", stopReason: reason, updatedAt: ctx.nowMs() };
  const ok = await tryTransition(ctx, row, [record.phase], stopped);
  if (!ok) {
    const fresh = await rereadRow(ctx, record);
    if (!fresh?.record) {
      throw infraError(ctx, record, "record changed during stop and reread is unreadable");
    }
    if (fresh.record.phase === "created") return settleCreated(ctx, fresh);
    if (fresh.record.phase === "create-claimed") {
      return preservedStop(ctx, fresh, cause);
    }
    if (fresh.record.phase !== "stopped") {
      throw infraError(
        ctx,
        record,
        `record changed during stop; reread shows phase=${fresh.record.phase}, retrying publication`
      );
    }
    return stoppedResult(ctx, fresh);
  }
  await requireLease(ctx, row);
  await ctx.savePi({ kind: "skip", reason, piAttempt: record.stamp });
  return { status: "skipped", reason };
}

/**
 * Inconclusive read: recognized GitHub limits become the existing rate-limit
 * wait (preserving count, reset and budget via the row marker); exhaustion
 * stops visibly naming ref/SHA/phase/cause. Anything else is a bounded infra
 * retry on the same job. Never establishes absence, never writes forge state.
 */
async function inconclusive(ctx: PiFirstPrContext, row: PiFirstPrRow, err: unknown): Promise<ImplementResult> {
  const record = row.record!;
  if (isGithubRateLimitWaitError(err)) throw err;
  if (isGithubRateLimitError(err)) {
    const now = ctx.nowMs();
    const decision = decideGithubRateLimitRetry(
      ctx.prevError ?? null,
      now,
      githubRateLimitRetryAfterMs(err, now),
      githubRateLimitResetAtMs(err),
      ctx.random ?? Math.random
    );
    if (decision.action === "requeue") throw new GithubRateLimitWaitError(decision);
    return stop(ctx, row, `GitHub rate-limit wait exhausted: ${causeOf(ctx, err)}`);
  }
  throw infraError(ctx, record, `recheck inconclusive: ${causeOf(ctx, err)}`);
}

type BranchHeadRead = { present: true; sha: string } | { present: false };

async function readBranchHead(ctx: PiFirstPrContext, branch: string): Promise<BranchHeadRead> {
  const getSha = (ctx.api as { getBranchHeadSha?: unknown }).getBranchHeadSha;
  if (typeof getSha !== "function") throw new Error("branch head read is unavailable");
  let sha: unknown;
  try {
    sha = await (getSha as (o: string, r: string, b: string) => Promise<unknown>).call(
      ctx.api,
      ctx.owner,
      ctx.repo,
      branch
    );
  } catch (err) {
    if (!isNotFoundError(err)) throw err;
    // A bare 404 is ambiguous (repository visibility/route) until the
    // repository itself reads back; only then does it prove the ref absent.
    const repo = await ctx.api.getRepo(ctx.owner, ctx.repo);
    if (!repo || typeof repo.default_branch !== "string" || !repo.default_branch.trim()) {
      throw new Error(`branch head read returned 404 for ${branch} and the repository could not be confirmed`);
    }
    return { present: false };
  }
  if (typeof sha !== "string" || !sha.trim()) throw new Error("branch head read returned no sha");
  return { present: true, sha: sha.trim().toLowerCase() };
}

function buildBody(ctx: PiFirstPrContext, record: PiFirstPrRecord): string {
  return buildPiFirstPrBody({
    issueNumber: ctx.issueNumber,
    description: record.description,
    remaining: record.remaining,
    runner: { type: "pi", model: record.stamp.profile },
    secrets: secretsOf(ctx),
    ...(record.closingKeyword !== undefined ? { closingKeyword: record.closingKeyword } : {}),
    ...(record.verifyNote !== undefined ? { verifyNote: record.verifyNote } : {}),
  });
}

interface PullHistoryEntry {
  number: number;
  state: string;
  title: string;
  body: string;
  headRef: string;
  headSha: string;
  headRepo: string | null;
  baseRef: string;
  htmlUrl: string;
}

function parsePullHistory(value: unknown): PullHistoryEntry[] {
  if (!Array.isArray(value)) throw new Error("pull history is not a list");
  return value.map((entry) => {
    if (!entry || typeof entry !== "object") throw new Error("pull history entry is not an object");
    const pr = entry as Pull;
    const number = pr.number;
    const headRef = pr.head?.ref;
    const headSha = pr.head?.sha;
    const baseRef = pr.base?.ref;
    if (
      typeof number !== "number" ||
      !Number.isInteger(number) ||
      number <= 0 ||
      typeof pr.state !== "string" ||
      !pr.state ||
      typeof pr.title !== "string" ||
      typeof headRef !== "string" ||
      !headRef ||
      typeof headSha !== "string" ||
      !headSha ||
      typeof baseRef !== "string" ||
      !baseRef ||
      typeof pr.html_url !== "string" ||
      !pr.html_url
    ) {
      throw new Error(`pull history entry #${String(number)} has missing fields`);
    }
    const headRepoRaw = pr.head.repo;
    let headRepo: string | null;
    if (headRepoRaw === null) headRepo = null;
    else if (typeof headRepoRaw === "object" && typeof headRepoRaw.full_name === "string" && headRepoRaw.full_name) {
      headRepo = headRepoRaw.full_name;
    } else {
      throw new Error(`pull history entry #${number} has missing head repository`);
    }
    return {
      number,
      state: pr.state,
      title: pr.title,
      body: typeof pr.body === "string" ? pr.body : "",
      headRef,
      headSha: headSha.toLowerCase(),
      headRepo,
      baseRef,
      htmlUrl: pr.html_url,
    };
  });
}

async function readCompletePulls(
  ctx: PiFirstPrContext,
  owner: string,
  repo: string,
  state: "open" | "all"
): Promise<unknown> {
  const listPulls = (ctx.api as { listPulls?: unknown }).listPulls;
  if (typeof listPulls !== "function") throw new Error("complete pull list read is unavailable");
  return (listPulls as (o: string, r: string, opts?: { state?: string }) => Promise<unknown>).call(
    ctx.api,
    owner,
    repo,
    { state }
  );
}

async function readPullHistory(ctx: PiFirstPrContext): Promise<PullHistoryEntry[]> {
  return parsePullHistory(await readCompletePulls(ctx, ctx.owner, ctx.repo, "all"));
}

function sameRepoFullName(fullName: string | null, ctx: PiFirstPrContext): boolean {
  return fullName !== null && fullName.toLowerCase() === `${ctx.owner}/${ctx.repo}`.toLowerCase();
}

/**
 * Read-only lookup used only to name known details in a stop reason. An
 * exact match is reported as matching; otherwise a pull for this source
 * (same ref in the same repository, preferably the intended base) is
 * still named even when its head moved after a lost create response, as
 * is a same-repository pull linked to this issue. Naming a known pull
 * never authorizes another create.
 */
async function findKnownPullDetails(
  ctx: PiFirstPrContext,
  record: PiFirstPrRecord,
  branchPrefix?: string
): Promise<string> {
  try {
    const history = await readPullHistory(ctx);
    const exact = history.find(
      (entry) =>
        entry.headRef === record.branch &&
        entry.headSha === record.verifiedSha &&
        entry.baseRef === record.base &&
        sameRepoFullName(entry.headRepo, ctx)
    );
    if (exact) {
      return `; a matching pull #${exact.number} (${exact.htmlUrl}) exists on the forge for manual reconciliation`;
    }
    const sourceMatches = history.filter(
      (entry) => entry.headRef === record.branch && sameRepoFullName(entry.headRepo, ctx)
    );
    const source = sourceMatches.find((entry) => entry.baseRef === record.base) ?? sourceMatches[0];
    if (source) {
      const baseNote = source.baseRef === record.base ? "" : `, base ${source.baseRef} instead of ${record.base}`;
      return (
        `; found pull #${source.number} (${source.htmlUrl}) at head ${source.headSha} ` +
        `(differs from verified ${record.verifiedSha}${baseNote}) for manual reconciliation`
      );
    }
    const linked = history.find(
      (entry) =>
        sameRepoFullName(entry.headRepo, ctx) &&
        pullRequestWorkingOnIssue(
          { title: entry.title, body: entry.body, head: { ref: entry.headRef } },
          ctx.issueNumber,
          branchPrefix
        )
    );
    if (linked) {
      return (
        `; found pull #${linked.number} (${linked.htmlUrl}) at head ${linked.headSha} on ref ${linked.headRef} ` +
        `(differs from verified ${record.verifiedSha} on ${record.branch}) for manual reconciliation`
      );
    }
    return "; no matching pull was found by lookup (an empty lookup never authorizes another create)";
  } catch (err) {
    return `; pull lookup failed (${causeOf(ctx, err)}), which never authorizes another create`;
  }
}

type CreatedPullInspection =
  { kind: "ok" } | { kind: "missing"; problem: string } | { kind: "mismatch"; problem: string };

/**
 * Strictly inspect a pull returned by create or read. Missing fields never
 * prove a mismatch (and prove nothing about the forge state), so they stay
 * distinct from a definite value conflict.
 */
function inspectCreatedPull(
  ctx: PiFirstPrContext,
  record: PiFirstPrRecord,
  value: unknown,
  branchPrefix?: string
): CreatedPullInspection {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { kind: "missing", problem: "response is not a pull object" };
  }
  const pr = value as Pull;
  if (typeof pr.number !== "number" || !Number.isInteger(pr.number) || pr.number <= 0) {
    return { kind: "missing", problem: "response has no pull number" };
  }
  if (typeof pr.html_url !== "string" || !pr.html_url) {
    return { kind: "missing", problem: "response has no pull url" };
  }
  const head = pr.head as unknown;
  if (!head || typeof head !== "object" || Array.isArray(head)) {
    return { kind: "missing", problem: "response has no head" };
  }
  const headRec = head as { ref?: unknown; sha?: unknown; repo?: unknown };
  if (typeof headRec.ref !== "string" || !headRec.ref) {
    return { kind: "missing", problem: "response has no head ref" };
  }
  if (typeof headRec.sha !== "string" || !headRec.sha) {
    return { kind: "missing", problem: "response has no head sha" };
  }
  if (headRec.repo === undefined) {
    return { kind: "missing", problem: "response has no head repository" };
  }
  let headRepo: string | null = null;
  if (headRec.repo !== null) {
    if (typeof headRec.repo !== "object" || Array.isArray(headRec.repo)) {
      return { kind: "missing", problem: "response head repository is malformed" };
    }
    const fullName = (headRec.repo as { full_name?: unknown }).full_name;
    if (typeof fullName !== "string" || !fullName) {
      return { kind: "missing", problem: "response head repository has no full name" };
    }
    headRepo = fullName;
  }
  const base = pr.base as unknown;
  if (!base || typeof base !== "object" || Array.isArray(base)) {
    return { kind: "missing", problem: "response has no base" };
  }
  const baseRec = base as { ref?: unknown };
  if (typeof baseRec.ref !== "string" || !baseRec.ref) {
    return { kind: "missing", problem: "response has no base ref" };
  }
  if (typeof pr.title !== "string") {
    return { kind: "missing", problem: "response has no title" };
  }
  if (pr.body !== undefined && pr.body !== null && typeof pr.body !== "string") {
    return { kind: "missing", problem: "response has a malformed body" };
  }
  const problems: string[] = [];
  if (headRec.ref !== record.branch) problems.push("head ref does not match");
  if (headRec.sha.toLowerCase() !== record.verifiedSha) problems.push("head sha does not match the verified sha");
  if (!sameRepoFullName(headRepo, ctx)) problems.push("head repository does not match");
  if (baseRec.ref !== record.base) problems.push("base does not match");
  if (!pullRequestWorkingOnIssue(pr, ctx.issueNumber, branchPrefix)) problems.push("pull is not linked to the issue");
  if (problems.length > 0) return { kind: "mismatch", problem: problems.join("; ") };
  return { kind: "ok" };
}

function runnerStampCovered(have: readonly RunnerStamp[], want: RunnerStamp): boolean {
  return have.some(
    (entry) =>
      entry.type === want.type &&
      entry.model === want.model &&
      (entry.effort ?? entry.variant ?? "") === (want.effort ?? want.variant ?? "") &&
      (entry.auth ?? "") === (want.auth ?? "")
  );
}

function provenanceRecordAlreadyCovered(
  existing: Awaited<ReturnType<ProvenanceStore["lookupByHead"]>>,
  record: PiFirstPrRecord
): boolean {
  if (existing.status !== "known" || existing.prNumber !== record.prNumber || existing.branch !== record.branch) {
    return false;
  }
  if (existing.headSha.toLowerCase() !== record.verifiedSha) return false;
  if (!record.contributors.every((entry) => runnerStampCovered(existing.contributors, entry))) return false;
  if (record.publisher && (!existing.publisher || !runnerStampCovered([existing.publisher], record.publisher))) {
    return false;
  }
  return true;
}

async function confirmProvenanceForRecord(ctx: PiFirstPrContext, record: PiFirstPrRecord): Promise<void> {
  if (!ctx.provenance || !ctx.provenanceJob || record.prNumber === undefined) return;
  // Never replay an attribution/confirmation already known for this exact
  // PR head; only outstanding (missing or partial) attribution is finished.
  try {
    const existing = await ctx.provenance.lookupByHead(
      ctx.provenanceJob.forge,
      ctx.owner,
      ctx.repo,
      record.verifiedSha
    );
    if (provenanceRecordAlreadyCovered(existing, record)) return;
  } catch {
    // A read failure falls through to the existing idempotent confirm path.
  }
  const opts = await preparePiWorkerProvenance({
    provenance: ctx.provenance,
    provenanceJob: ctx.provenanceJob,
    owner: ctx.owner,
    repo: ctx.repo,
    prNumber: 0,
    branch: record.branch,
    logger: ctx.log,
  });
  if (!opts) return;
  const collector = new ProvenanceCollector();
  collector.noteContributors(record.contributors, record.publisher);
  if (collector.isEmpty()) {
    await abandonPiWorkerNoPushIntent(opts, "published pr without attributable Pi writers", ctx.log);
    return;
  }
  await confirmProvenancePublication(
    {
      provenance: opts.provenance,
      provenanceJob: opts.provenanceJob,
      job: opts.job,
      logger: ctx.log,
    } as Parameters<typeof confirmProvenancePublication>[0],
    { prNumber: record.prNumber, branch: record.branch, headSha: record.verifiedSha, collector },
    ctx.log
  );
  // Attribution is part of owned success: an unreadable or still-unconfirmed
  // record keeps settling on the same job instead of publishing a success
  // that would never finish attribution.
  let confirmed: Awaited<ReturnType<ProvenanceStore["lookupByHead"]>>;
  try {
    confirmed = await ctx.provenance.lookupByHead(ctx.provenanceJob.forge, ctx.owner, ctx.repo, record.verifiedSha);
  } catch (err) {
    throw infraError(ctx, record, `attribution confirmation unreadable: ${causeOf(ctx, err)}`);
  }
  if (!provenanceRecordAlreadyCovered(confirmed, record)) {
    throw infraError(ctx, record, "attribution confirmation did not land; retrying settlement");
  }
}

/** Settlement for a durably created pull: schedule at most once, confirm, save owned success. */
async function settleCreatedBody(ctx: PiFirstPrContext, row: PiFirstPrRow): Promise<ImplementResult> {
  let record = row.record!;
  if (!record.schedulingAttempted) {
    await requireLease(ctx, row);
    const attempted: PiFirstPrRecord = { ...record, schedulingAttempted: true, updatedAt: ctx.nowMs() };
    // Call the store directly (not tryTransition's throw/reread-as-won)
    // so scheduling runs only on this invocation's unambiguous claim win.
    // A lost or ambiguous claim whose reread shows the claim landed is
    // settled without scheduling: the one-shot claim must never replay.
    let wonScheduling = false;
    let claimError: unknown;
    try {
      wonScheduling = await ctx.firstPrPublications!.transition(keyOf(ctx), {
        expected: ["created"],
        record: attempted,
      });
    } catch (err) {
      claimError = err;
    }
    if (claimError !== undefined || !wonScheduling) {
      const fresh = await rereadRow(ctx, record);
      if (!fresh?.record) {
        throw infraError(
          ctx,
          record,
          `scheduling claim ${claimError !== undefined ? `failed (${causeOf(ctx, claimError)}); ` : "lost a race; "}` +
            "reread is unreadable; retrying settlement"
        );
      }
      if (fresh.jobId !== row.jobId || fresh.record.generation !== record.generation) {
        return preservedStop(
          ctx,
          fresh,
          `publication ownership moved during scheduling claim${claimError !== undefined ? `: ${causeOf(ctx, claimError)}` : ""}`
        );
      }
      if (!fresh.record.schedulingAttempted) {
        throw infraError(
          ctx,
          record,
          `scheduling claim ${claimError !== undefined ? `failed (${causeOf(ctx, claimError)}); ` : "lost a race; "}` +
            `reread shows phase=${fresh.record.phase}, retrying settlement`
        );
      }
      record = fresh.record;
      row = fresh;
    } else {
      record = attempted;
      row = { ...row, record };
    }
    if (wonScheduling) {
      // The scheduling claim awaited the ledger: revalidate before the
      // forge write so a cancelled or reclaimed job arms nothing. The
      // landed claim still prevents any later replay of scheduling.
      await requireLease(ctx, row);
      try {
        await scheduleAutomergeForNewPr({
          api: ctx.api as unknown as Parameters<typeof scheduleAutomergeForNewPr>[0]["api"],
          forgeKind: (ctx.forgeKind === "github" || ctx.provenanceJob?.forge === "github"
            ? "github"
            : "gitea") as ForgeKind,
          owner: ctx.owner,
          repo: ctx.repo,
          prNumber: record.prNumber!,
          baseBranch: record.base,
          automergeRepos: ctx.automergeRepos,
          botUsername: ctx.botUsername,
          automergeEnabled: ctx.automergeEnabled,
          trustedSenderLogins: ctx.trustedSenderLogins,
          issueNumber: ctx.issueNumber,
          log: ctx.log,
        });
      } catch (err) {
        // A scheduling refusal leaves the created pull valid; it is never replayed.
        ctx.log(
          `pi first-pr automerge scheduling refused for ${ctx.owner}/${ctx.repo}#${record.prNumber}: ${causeOf(ctx, err)}`
        );
      }
    }
  }
  await requireLease(ctx, row);
  await confirmProvenanceForRecord(ctx, record);
  await requireLease(ctx, row);
  const body = buildBody(ctx, record);
  await ctx.savePi({ kind: "markdown", markdown: body, runner: `pi:${record.stamp.profile}`, piAttempt: record.stamp });
  ctx.log(`pi implement opened ${record.prUrl}`);
  return { status: "pr", htmlUrl: record.prUrl!, prNumber: record.prNumber! };
}

/** Resume settlement after the create response was durably recorded. */
async function settleCreated(ctx: PiFirstPrContext, row: PiFirstPrRow): Promise<ImplementResult> {
  const record = row.record!;
  await requireLease(ctx, row);
  let pr: unknown;
  try {
    pr = await ctx.api.getPR(ctx.owner, ctx.repo, record.prNumber!);
  } catch (err) {
    return inconclusive(ctx, row, err);
  }
  // Reverify linkage with the repository branch prefix: a created pull
  // whose only linkage is its custom-prefix branch must not false-stop.
  const conventions = await resumeConventions(ctx, row, record.base);
  if ("status" in conventions) return conventions;
  const inspection = inspectCreatedPull(ctx, record, pr, conventions.branchPrefix);
  if (inspection.kind === "missing") {
    return inconclusive(ctx, row, new Error(`pull #${record.prNumber} details missing: ${inspection.problem}`));
  }
  if (inspection.kind === "mismatch") {
    return stop(
      ctx,
      row,
      `created pull #${record.prNumber} (${record.prUrl}) failed revalidation: ${inspection.problem}`
    );
  }
  const actual = pr as Pull;
  if (actual.number !== record.prNumber) {
    return stop(
      ctx,
      row,
      `created pull #${record.prNumber} (${record.prUrl}) failed revalidation: pull number does not match the durable record`
    );
  }
  return settleCreatedBody(ctx, row);
}

function issueLabelsOrThrow(labels: unknown): string[] {
  if (!Array.isArray(labels)) throw new Error("issue labels are missing");
  return labels.map((label) => {
    if (typeof label === "string" && label) return label.toLowerCase();
    if (label && typeof label === "object" && typeof (label as { name?: unknown }).name === "string") {
      return ((label as { name: string }).name as string).toLowerCase();
    }
    throw new Error("issue label entry is malformed");
  });
}

/**
 * Validate the native blocker graph before trusting any decision from it.
 * Missing fields, malformed lists and thrown errors prove nothing and are
 * handed to the caller's inconclusive retry path.
 */
function checkedBlockerApi(ctx: PiFirstPrContext): {
  listIssueDependencies(
    owner: string,
    repo: string,
    index: number
  ): Promise<Awaited<ReturnType<IssueApi["listIssueDependencies"]>>>;
  listOpenPulls(owner: string, repo: string): Promise<Pull[]>;
} {
  return {
    listIssueDependencies: async (owner, repo, index) => {
      const deps = await ctx.api.listIssueDependencies!(owner, repo, index);
      if (!Array.isArray(deps)) throw new Error("native blocker list is not a list");
      for (const dep of deps) {
        if (!dep || typeof dep !== "object" || Array.isArray(dep)) {
          throw new Error("native blocker entry is not an object");
        }
        const entry = dep as {
          owner?: unknown;
          repo?: unknown;
          number?: unknown;
          state?: unknown;
          title?: unknown;
        };
        if (typeof entry.owner !== "string" || !entry.owner.trim()) {
          throw new Error("native blocker entry owner is missing");
        }
        if (typeof entry.repo !== "string" || !entry.repo.trim()) {
          throw new Error("native blocker entry repo is missing");
        }
        if (typeof entry.number !== "number" || !Number.isInteger(entry.number) || entry.number <= 0) {
          throw new Error("native blocker entry number is missing");
        }
        if (entry.state !== "open" && entry.state !== "closed") {
          throw new Error("native blocker entry state is missing");
        }
        if (entry.title !== undefined && typeof entry.title !== "string") {
          throw new Error("native blocker entry title is malformed");
        }
      }
      return deps;
    },
    listOpenPulls: async (owner, repo) => {
      // The shared `listOpenPulls` is capped at MAX_PAGES (2,000 pulls) and
      // silently truncates, so a large repository's blocker lookup could miss
      // an open working PR. Read the complete open list instead, the same way
      // the pull-history absence proof does.
      const pulls = await readCompletePulls(ctx, owner, repo, "open");
      if (!Array.isArray(pulls)) throw new Error("native blocker pull list is not a list");
      for (const pr of pulls) {
        if (!pr || typeof pr !== "object" || Array.isArray(pr)) {
          throw new Error("native blocker pull entry is not an object");
        }
        const entry = pr as { title?: unknown; body?: unknown; state?: unknown; head?: { ref?: unknown } };
        if (typeof entry.title !== "string") throw new Error("native blocker pull title is missing");
        if (entry.body !== undefined && entry.body !== null && typeof entry.body !== "string") {
          throw new Error("native blocker pull body is malformed");
        }
        if (typeof entry.head?.ref !== "string") throw new Error("native blocker pull head ref is missing");
        if (typeof entry.state !== "string" || !entry.state) {
          throw new Error("native blocker pull state is missing");
        }
      }
      return pulls;
    },
  };
}

/**
 * Publication from a confirmed push: revalidate everything, claim the single
 * create, verify the response, then settle. Shared by the first attempt
 * (just pushed) and by resume (pushed in an earlier attempt).
 */
async function publishPushed(ctx: PiFirstPrContext, row: PiFirstPrRow): Promise<ImplementResult> {
  let record = row.record!;
  await requireLease(ctx, row);

  // Owner policy revalidation: a recognized GitHub limit defers to the
  // existing rate-limit wait and an unreadable read rechecks within the
  // bounded retry — neither is a definite denial. Invalid or
  // missing-required owner policy stops visibly.
  let ownerState: Awaited<ReturnType<typeof loadOwnerState>>;
  try {
    ownerState = await loadOwnerState(
      ctx.api as never,
      ctx.owner,
      ctx.log,
      ctx.configRequiredOwners,
      ctx.ownerConfig as Parameters<typeof loadOwnerState>[4],
      { deferGithubRateLimit: true }
    );
  } catch (err) {
    return inconclusive(ctx, row, err);
  }
  if (ownerState.state === "unreadable") {
    return inconclusive(ctx, row, new Error(ownerDenialReason(ctx.owner, ownerState)));
  }
  if (ownerState.state === "invalid" || ownerState.state === "missing-required") {
    return stop(ctx, row, `owner policy denied: ${ownerDenialReason(ctx.owner, ownerState)}`);
  }

  let issue: Awaited<ReturnType<IssueApi["getIssue"]>>;
  try {
    issue = await ctx.api.getIssue(ctx.owner, ctx.repo, ctx.issueNumber);
  } catch (err) {
    return inconclusive(ctx, row, err);
  }
  try {
    if (!issue || typeof issue.state !== "string" || !issue.state) throw new Error("issue state is missing");
    if (issue.state !== "open") {
      if (issue.state === "closed") return stop(ctx, row, "issue is closed");
      throw new Error(`issue state is unknown: ${String(issue.state)}`);
    }
    const labels = issueLabelsOrThrow(issue.labels);
    if (!labels.includes((record.pickupLabel || DEFAULT_PICKUP_LABEL).toLowerCase())) {
      return stop(ctx, row, `issue no longer carries pickup label ${record.pickupLabel}`);
    }
    if (typeof issue.title !== "string") throw new Error("issue title is missing");
    if (issue.body !== null && issue.body !== undefined && typeof issue.body !== "string") {
      throw new Error("issue body is malformed");
    }
    if (issue.body === undefined) throw new Error("issue body is missing");
    const liveFingerprint = piFirstPrTaskFingerprint({
      owner: ctx.owner,
      repo: ctx.repo,
      issueNumber: ctx.issueNumber,
      title: issue.title,
      body: issue.body ?? "",
    });
    if (liveFingerprint !== record.taskFingerprint) {
      return stop(ctx, row, "issue task changed since the verified push");
    }
  } catch (err) {
    if (err instanceof EngineFailedError) throw err;
    return inconclusive(ctx, row, err);
  }

  if (
    typeof (ctx.api as { listIssueDependencies?: unknown }).listIssueDependencies !== "function" ||
    typeof (ctx.api as { listPulls?: unknown }).listPulls !== "function"
  ) {
    return inconclusive(ctx, row, new Error("native blocker read is unavailable"));
  }
  // The blocker and competing-pull linkage rechecks resolve issue branches
  // with the repository's branch prefix (`runPiFirstRunBlockerGate` loads
  // the same prefix fail-closed), so a closed blocker's open working PR on
  // a custom-prefix branch still blocks the create. An unreadable settings
  // file is an inconclusive recheck, never a silent default prefix.
  const conventions = await resumeConventions(ctx, row, record.base);
  if ("status" in conventions) return conventions;
  let blockers: Awaited<ReturnType<typeof checkIssueBlockers>>;
  try {
    blockers = await checkIssueBlockers(checkedBlockerApi(ctx), ctx.owner, ctx.repo, ctx.issueNumber, {
      branchPrefix: conventions.branchPrefix,
    });
  } catch (err) {
    return inconclusive(ctx, row, err);
  }
  if (blockers.status === "blocked") {
    return stop(ctx, row, blockedOnComment(blockers.blockers, ctx.owner, ctx.repo));
  }
  if (blockers.status === "stuck") return stop(ctx, row, blockers.reason);

  let repoInfo: Awaited<ReturnType<IssueApi["getRepo"]>>;
  try {
    repoInfo = await ctx.api.getRepo(ctx.owner, ctx.repo);
  } catch (err) {
    return inconclusive(ctx, row, err);
  }
  if (typeof repoInfo?.default_branch !== "string" || !repoInfo.default_branch) {
    return inconclusive(ctx, row, new Error("repository default branch is missing"));
  }
  if (repoInfo.default_branch !== record.base) {
    return stop(ctx, row, `default branch changed from ${record.base} to ${repoInfo.default_branch}`);
  }

  let head: BranchHeadRead;
  try {
    head = await readBranchHead(ctx, record.branch);
  } catch (err) {
    return inconclusive(ctx, row, err);
  }
  if (!head.present) return stop(ctx, row, "branch is missing after the confirmed push");
  if (head.sha !== record.verifiedSha) {
    return stop(ctx, row, `branch head moved after the confirmed push: observed ${head.sha}`);
  }

  let history: PullHistoryEntry[];
  try {
    history = await readPullHistory(ctx);
  } catch (err) {
    return inconclusive(ctx, row, err);
  }
  const sameSourceBranch = (entry: PullHistoryEntry): boolean =>
    entry.headRef === record.branch && sameRepoFullName(entry.headRepo, ctx);
  const sameSourceHead = (entry: PullHistoryEntry): boolean =>
    entry.headSha === record.verifiedSha && sameRepoFullName(entry.headRepo, ctx);
  const worksOnIssue = (entry: PullHistoryEntry): boolean => {
    const sameRepo = sameRepoFullName(entry.headRepo, ctx);
    // A fork branch name alone never identifies the issue; only a same-repo
    // branch or visible closing/Refs text is a competing publication.
    return pullRequestWorkingOnIssue(
      { title: entry.title, body: entry.body, ...(sameRepo ? { head: { ref: entry.headRef } } : {}) },
      ctx.issueNumber,
      conventions.branchPrefix
    );
  };
  const competing = history.find((entry) => sameSourceBranch(entry) || sameSourceHead(entry) || worksOnIssue(entry));
  if (competing) {
    return stop(
      ctx,
      row,
      `prior pull #${competing.number} (${competing.htmlUrl}, state=${competing.state}) already exists for this issue or source; refusing a competing publication`
    );
  }

  if (record.closingKeyword === undefined) {
    const keyword = conventions.closingKeyword;
    await requireLease(ctx, row);
    const landed = await tryTransition(ctx, row, ["pushed"], {
      ...record,
      closingKeyword: keyword,
      updatedAt: ctx.nowMs(),
    });
    if (!landed) {
      const fresh = await rereadRow(ctx, record);
      if (fresh?.record?.phase === "pushed" && fresh.record.closingKeyword !== undefined) {
        record = fresh.record;
        row = fresh;
      } else {
        throw infraError(ctx, record, "closing keyword transition lost a race; retrying publication");
      }
    } else {
      record = { ...record, closingKeyword: keyword, updatedAt: ctx.nowMs() };
      row = { ...row, record };
    }
  }

  await requireLease(ctx, row);
  const claimedRecord: PiFirstPrRecord = { ...record, phase: "create-claimed", updatedAt: ctx.nowMs() };
  const claimed = await tryTransition(ctx, row, ["pushed"], claimedRecord);
  if (!claimed) {
    const fresh = await rereadRow(ctx, record);
    if (!fresh?.record) throw infraError(ctx, record, "create claim lost and reread is unreadable");
    if (fresh.record.phase === "created") return settleCreated(ctx, fresh);
    if (fresh.record.phase === "stopped") return stoppedResult(ctx, fresh);
    throw infraError(ctx, record, `create claim lost to phase=${fresh.record.phase}; retrying publication`);
  }
  const claimedRow: PiFirstPrRow = { ...row, record: claimedRecord };

  if (!(await leaseOk(ctx))) {
    throw infraError(
      ctx,
      claimedRecord,
      "lease lost before the claimed create; a later attempt will reconcile visibly"
    );
  }
  const body = buildBody(ctx, claimedRecord);
  let pr: unknown;
  try {
    pr = await ctx.api.createPullRequest(ctx.owner, ctx.repo, {
      title: claimedRecord.title,
      body,
      head: claimedRecord.branch,
      base: claimedRecord.base,
    });
    await markIssueWorkPrOpenedForActiveLease(ctx.log);
  } catch (err) {
    // A lost response or duplicate error may be a durable completion from a
    // concurrent attempt. Honor a recorded `created` row; otherwise look up
    // details and stop visibly without ever erasing `create-claimed`.
    let fresh: PiFirstPrRow | undefined;
    try {
      fresh = await ctx.firstPrPublications!.get(keyOf(ctx));
    } catch {
      fresh = undefined;
    }
    if (
      fresh?.record?.phase === "created" &&
      fresh.record.prNumber !== undefined &&
      fresh.record.branch === claimedRecord.branch &&
      fresh.record.verifiedSha === claimedRecord.verifiedSha &&
      fresh.record.generation === claimedRecord.generation
    ) {
      return settleCreated(ctx, fresh);
    }
    if (fresh?.record?.phase === "stopped") return stoppedResult(ctx, fresh);
    if (fresh?.record && fresh.record.phase === "create-claimed" && fresh.jobId !== claimedRow.jobId) {
      const details = await findKnownPullDetails(ctx, fresh.record, conventions.branchPrefix);
      return preservedStop(
        ctx,
        fresh,
        `create ownership moved during an uncertain create${details}: ${causeOf(ctx, err)}`
      );
    }
    const details = await findKnownPullDetails(ctx, claimedRecord, conventions.branchPrefix);
    return preservedStop(
      ctx,
      claimedRow,
      `the single claimed create did not settle visibly${details}: ${causeOf(ctx, err)}`
    );
  }

  // The create awaited the forge: revalidate before recording the
  // created pull durably, so a lease lost mid-create writes nothing.
  // The record stays `create-claimed` and a later attempt stops visibly
  // with the known pull details instead of ever POSTing again.
  await requireLease(ctx, claimedRow);
  const inspection = inspectCreatedPull(ctx, claimedRecord, pr, conventions.branchPrefix);
  const createdPull = pr as Partial<Pull> | undefined;
  const knownPr = `pull #${typeof createdPull?.number === "number" ? createdPull.number : "?"} (${typeof createdPull?.html_url === "string" ? createdPull.html_url : "no url"})`;
  if (inspection.kind === "missing") {
    const details = await findKnownPullDetails(ctx, claimedRecord, conventions.branchPrefix);
    return preservedStop(
      ctx,
      claimedRow,
      `created response was incomplete (${inspection.problem}) for ${knownPr}${details}`
    );
  }
  if (inspection.kind === "mismatch") {
    return preservedStop(ctx, claimedRow, `created ${knownPr} failed verification: ${inspection.problem}`);
  }
  const createdPullOk = createdPull as Pull;
  const createdRecord: PiFirstPrRecord = {
    ...claimedRecord,
    phase: "created",
    prNumber: createdPullOk.number,
    prUrl: createdPullOk.html_url,
    updatedAt: ctx.nowMs(),
  };
  const created = await tryTransition(ctx, claimedRow, ["create-claimed"], createdRecord);
  if (!created) {
    const fresh = await rereadRow(ctx, claimedRecord);
    if (!fresh?.record) {
      return preservedStop(
        ctx,
        claimedRow,
        `created ${knownPr} but the durable completion is unreadable${await findKnownPullDetails(ctx, claimedRecord, conventions.branchPrefix)}`
      );
    }
    if (
      fresh.record.phase === "created" &&
      fresh.record.prNumber === createdPullOk.number &&
      fresh.record.branch === claimedRecord.branch &&
      fresh.record.verifiedSha === claimedRecord.verifiedSha
    ) {
      return settleCreatedBody(ctx, fresh);
    }
    if (fresh.record.phase === "stopped") return stoppedResult(ctx, fresh);
    const details = await findKnownPullDetails(ctx, fresh.record, conventions.branchPrefix);
    return preservedStop(
      ctx,
      fresh,
      `created ${knownPr} but the durable completion could not be claimed (durable phase=${fresh.record.phase})${details}`
    );
  }
  return settleCreatedBody(ctx, { ...claimedRow, record: createdRecord });
}

/**
 * Resume entry for a fresh worker attempt. Returns undefined when no active
 * record binds this issue (normal flow), a settled/skipped result when the
 * record decides the outcome, and throws the bounded retry errors otherwise.
 */
export async function resumePiFirstPrPublication(ctx: PiFirstPrContext): Promise<ImplementResult | undefined> {
  if (
    !ctx.firstPrPublications ||
    !ctx.provenance ||
    !ctx.provenanceJob ||
    (ctx.forgeKind !== "github" && ctx.provenanceJob.forge !== "github") ||
    (ctx.provenanceJob.kind && ctx.provenanceJob.kind !== "implement")
  ) {
    return undefined;
  }
  let row: PiFirstPrRow | undefined;
  try {
    row = await ctx.firstPrPublications.get(keyOf(ctx));
  } catch (err) {
    throw new EngineFailedError(
      `pi first-pr publication record unreadable for ${ctx.owner}/${ctx.repo}#${ctx.issueNumber}: ${causeOf(ctx, err)}`,
      true
    );
  }
  if (!row) return undefined;
  if (row.corrupt || !row.record) {
    if (!(await leaseOk(ctx))) {
      throw new EngineFailedError(
        `pi first-pr publication lease lost or cancelled for ${ctx.owner}/${ctx.repo}#${ctx.issueNumber}: refusing further publication writes`,
        true
      );
    }
    const reason =
      `pi first-pr publication phase=corrupt corrupt record for ${ctx.owner}/${ctx.repo}#${ctx.issueNumber}: ` +
      "the stored record does not parse, so it cannot authorize a push or publication; manual reconciliation required";
    await ctx.savePi({ kind: "skip", reason });
    return { status: "skipped", reason };
  }
  let record = row.record;
  await requireLease(ctx, row);
  const currentGeneration = ctx.generation ?? 0;
  if (record.phase === "stopped") {
    if (currentGeneration < record.generation) {
      return preservedStop(
        ctx,
        row,
        `generation changed (record generation=${record.generation}, current=${currentGeneration}); refusing stale publication`
      );
    }
    return stoppedResult(ctx, row);
  }
  const creationPhase = record.phase === "create-claimed" || record.phase === "created";
  const taskMatches =
    piFirstPrTaskFingerprint({
      owner: ctx.owner,
      repo: ctx.repo,
      issueNumber: ctx.issueNumber,
      title: ctx.title,
      body: ctx.body,
    }) === record.taskFingerprint;
  if (currentGeneration !== record.generation) {
    // Cancel/relabel bumps the issue generation: never adopt, replace or
    // publish from the original record under a different generation. The
    // record stays intact as evidence for manual reconciliation.
    const taskNote = !creationPhase && !taskMatches ? "; issue task changed since the verified push" : "";
    return preservedStop(
      ctx,
      row,
      `generation changed (record generation=${record.generation}, current=${currentGeneration}); refusing cross-generation adoption or publication${taskNote}`
    );
  }
  if (!creationPhase && !taskMatches) {
    // New delivery changed the original title/body before the create
    // claim: stop without taking ownership of the original job's record.
    return stop(ctx, row, "issue task changed since the verified push; refusing publication");
  }
  // Same-generation redelivery/reclaim may transfer record ownership to
  // this job row; the CAS names expected owner, generation and phase.
  if (ctx.provenanceJob.jobId !== row.jobId) {
    const transferred = await transferRecordOwnership(ctx, row, record);
    if (transferred.kind === "result") return transferred.result;
    row = transferred.row;
    record = row.record!;
  }
  if (record.phase === "prepared" || record.phase === "push-attempted") {
    let head: BranchHeadRead;
    try {
      head = await readBranchHead(ctx, record.branch);
    } catch (err) {
      return inconclusive(ctx, row, err);
    }
    if (!head.present && record.phase === "prepared") {
      // `prepared` is durable before the push-attempted CAS and before any
      // push runs, so an absent branch proves a pre-push failure: clear
      // the record and let normal implementation retry run.
      await requireLease(ctx, row);
      const remaining = await tryClearPhases(ctx, record, ["prepared"]);
      if (!remaining) return undefined;
      throw infraError(
        ctx,
        record,
        `proven pre-push record could not be cleared; reread shows phase=${remaining.record?.phase ?? "corrupt"}, retrying preparation`
      );
    }
    if (!head.present) {
      return stop(ctx, row, "branch is missing; the uncertain push cannot be proved to have landed");
    }
    if (head.sha !== record.verifiedSha) {
      return stop(ctx, row, `branch head is ${head.sha}, not the verified sha; the uncertain push cannot be proved`);
    }
    // A `prepared` row was stored before the `push-attempted` CAS; step
    // through that phase before confirming the pushed head so the store's
    // phase guards accept the transition exactly as the first attempt does.
    let currentRow = row;
    let currentRecord = record;
    if (currentRecord.phase === "prepared") {
      await requireLease(ctx, currentRow);
      const attemptedRecord: PiFirstPrRecord = { ...currentRecord, phase: "push-attempted", updatedAt: ctx.nowMs() };
      const stepped = await tryTransition(ctx, currentRow, ["prepared"], attemptedRecord);
      if (!stepped) {
        const fresh = await rereadRow(ctx, currentRecord);
        if (!fresh?.record) {
          throw infraError(ctx, currentRecord, "push-attempted transition lost a race; reread shows no record");
        }
        if (fresh.record.phase === "pushed") return publishPushed(ctx, fresh);
        if (fresh.record.phase !== "push-attempted") {
          throw infraError(
            ctx,
            currentRecord,
            `push-attempted transition lost a race; reread shows phase=${fresh.record.phase}`
          );
        }
        currentRow = fresh;
        currentRecord = fresh.record;
      } else {
        currentRow = { ...currentRow, record: attemptedRecord, updatedAt: attemptedRecord.updatedAt };
        currentRecord = attemptedRecord;
      }
    }
    // The branch read and phase transition awaited the ledger: revalidate
    // before recording the confirmed push durably.
    await requireLease(ctx, currentRow);
    const pushedRecord: PiFirstPrRecord = { ...currentRecord, phase: "pushed", updatedAt: ctx.nowMs() };
    const ok = await tryTransition(ctx, currentRow, [currentRecord.phase], pushedRecord);
    if (!ok) {
      const fresh = await rereadRow(ctx, currentRecord);
      if (fresh?.record?.phase !== "pushed") {
        throw infraError(
          ctx,
          currentRecord,
          `push confirmation lost a race; reread shows phase=${fresh?.record?.phase ?? "absent"}`
        );
      }
      return publishPushed(ctx, fresh);
    }
    return publishPushed(ctx, { ...currentRow, record: pushedRecord });
  }
  if (record.phase === "pushed") return publishPushed(ctx, row);
  if (record.phase === "create-claimed") {
    const branchPrefix = await bestEffortPiFirstPrBranchPrefix(ctx, record.base);
    const details = await findKnownPullDetails(ctx, record, branchPrefix);
    return preservedStop(ctx, row, `create may already have started; refusing another create${details}`);
  }
  return settleCreated(ctx, row);
}

async function transferRecordOwnership(
  ctx: PiFirstPrContext,
  row: PiFirstPrRow,
  record: PiFirstPrRecord
): Promise<{ kind: "row"; row: PiFirstPrRow } | { kind: "result"; result: ImplementResult }> {
  const targetJobId = ctx.provenanceJob!.jobId;
  await requireLease(ctx, row);
  const updatedAt = ctx.nowMs();
  let moved = false;
  let transferError: unknown;
  try {
    moved = await ctx.firstPrPublications!.transfer(keyOf(ctx), {
      expectedJobId: record.jobId,
      expectedGeneration: record.generation,
      expectedPhase: record.phase,
      jobId: targetJobId,
      updatedAt,
    });
  } catch (err) {
    transferError = err;
  }
  if (moved) {
    const updated: PiFirstPrRecord = { ...record, jobId: targetJobId, updatedAt };
    return {
      kind: "row",
      row: { ...row, jobId: targetJobId, record: updated, updatedAt: updated.updatedAt },
    };
  }
  let fresh: PiFirstPrRow | undefined;
  try {
    fresh = await ctx.firstPrPublications!.get(keyOf(ctx));
  } catch (err) {
    throw infraError(
      ctx,
      record,
      `ownership transfer failed and reread failed (${causeOf(ctx, err)}); retrying publication`
    );
  }
  if (!fresh?.record) {
    throw infraError(ctx, record, "ownership transfer did not land and reread is unreadable; retrying publication");
  }
  if (fresh.jobId === targetJobId && fresh.record.generation === record.generation) {
    return { kind: "row", row: fresh };
  }
  if (fresh.jobId !== record.jobId) {
    return {
      kind: "result",
      result: await preservedStop(
        ctx,
        fresh,
        `publication ownership is held by job ${fresh.jobId}; refusing stale publication${
          transferError !== undefined ? `: ${causeOf(ctx, transferError)}` : ""
        }`
      ),
    };
  }
  throw infraError(
    ctx,
    record,
    `ownership transfer to job ${targetJobId} failed${
      transferError !== undefined ? ` (${causeOf(ctx, transferError)})` : ""
    }; reread shows jobId=${fresh.jobId}, phase=${fresh.record.phase}, retrying publication`
  );
}

function isDefinitePushRejection(err: unknown): boolean {
  return /\[rejected\]|non-fast-forward|remote rejected/i.test(errorMessage(err));
}

export interface PiFirstPrAfterCommitArgs extends PiFirstPrContext {
  runGit: (args: string[], cwd: string) => Promise<string>;
  workdir: string;
  branch: string;
  description: string;
  remaining: readonly RemainingItem[] | null | undefined;
  verifyNote?: string;
  stamp: PiAttemptStamp;
  contributors: RunnerStamp[];
  publisher?: RunnerStamp | null;
  /** Parent-resolved closing keyword; absent resolves from settings before the push. */
  closingKeyword?: string;
  /** Renew the release Git credential before the durable pre-push record. */
  preparePush?: () => Promise<void>;
}

/**
 * First attempt, after the parent committed the verified worktree: record
 * durably, push, confirm, then publish from the record. Any failure before
 * the record lands is a proven pre-push failure and keeps normal retry; a
 * definite push rejection likewise clears the record and rethrows. An
 * uncertain push stays `push-attempted` for proof on the next attempt.
 */
export async function publishPiFirstPrAfterCommit(args: PiFirstPrAfterCommitArgs): Promise<ImplementResult> {
  const ctx: PiFirstPrContext = args;
  const store = ctx.firstPrPublications!;
  const key = keyOf(ctx);
  const headShaRaw = (await args.runGit(["rev-parse", "HEAD"], args.workdir)).trim().toLowerCase();
  if (!/^[0-9a-f]{40,64}$/.test(headShaRaw)) {
    throw new EngineFailedError(
      `pi first-pr after-commit needs a verified head sha, got ${headShaRaw || "empty"}`,
      true
    );
  }
  const verifiedSha = headShaRaw;
  let base = ctx.defaultBranch?.trim() ? ctx.defaultBranch : undefined;
  if (!base) {
    const repoInfo = await ctx.api.getRepo(ctx.owner, ctx.repo);
    base =
      typeof repoInfo?.default_branch === "string" && repoInfo.default_branch ? repoInfo.default_branch : undefined;
    if (!base)
      throw new EngineFailedError(`pi first-pr base branch cannot be resolved for ${ctx.owner}/${ctx.repo}`, true);
  }
  const secrets = secretsOf(ctx);
  let closingKeyword: string | undefined = args.closingKeyword?.trim() || undefined;
  let resolvedPickupLabel: string | undefined = args.resolvedPickupLabel?.trim() || undefined;
  const buildRecord = (phase: PiFirstPrPhase, extra?: Partial<PiFirstPrRecord>): PiFirstPrRecord => ({
    version: 1,
    phase,
    jobId: ctx.provenanceJob!.jobId,
    delivery: ctx.provenanceJob!.delivery,
    generation: ctx.generation ?? 0,
    taskFingerprint: piFirstPrTaskFingerprint({
      owner: ctx.owner,
      repo: ctx.repo,
      issueNumber: ctx.issueNumber,
      title: ctx.title,
      body: ctx.body,
    }),
    branch: args.branch,
    verifiedSha,
    base: base!,
    title: redactGitSecrets(args.title?.trim() || `jumi pi implement #${ctx.issueNumber}`, secrets),
    description: redactGitSecrets(args.description ?? "", secrets),
    remaining: args.remaining
      ? args.remaining.map((item) =>
          typeof item === "string"
            ? redactGitSecrets(item, secrets)
            : { ...item, text: redactGitSecrets(item.text, secrets) }
        )
      : null,
    ...(args.verifyNote ? { verifyNote: redactGitSecrets(args.verifyNote, secrets) } : {}),
    ...(closingKeyword !== undefined ? { closingKeyword } : {}),
    pickupLabel: resolvedPickupLabel || ctx.pickupLabel?.trim() || DEFAULT_PICKUP_LABEL,
    stamp: args.stamp,
    contributors: [...args.contributors],
    publisher: args.publisher ?? null,
    schedulingAttempted: false,
    updatedAt: ctx.nowMs(),
    ...extra,
  });

  // A pre-existing branch at a different sha is a competing result: never
  // adopt it by name and never overwrite it with a push. `create` never
  // replaces any existing row, so an active record from another job or
  // generation makes the `stopped` create refuse and the bounded retry
  // below fire with every earlier byte preserved.
  // Revalidate the lease before the (non-abort-aware) branch read and again
  // immediately before every durable write below: a cancel or reclaim
  // landing during those calls must not let this stale worker write a
  // record or a skip. On loss throw the bounded infra error carrying the
  // attempt stamp so the tick releases or requeues without writing; a later
  // attempt under a current lease resumes (or clears) whatever is durable.
  if (!(await leaseOk(ctx))) {
    throw infraError(ctx, buildRecord("prepared"), "lease lost or cancelled; refusing further publication writes");
  }
  const pre = await readBranchHead(ctx, args.branch);
  if (pre.present && pre.sha !== verifiedSha) {
    const preparedForReason = buildRecord("prepared");
    const stoppedReason = detailReason(
      ctx,
      preparedForReason,
      `branch already exists at ${pre.sha}; refusing to adopt or overwrite it`
    );
    const stopped = buildRecord("stopped", { stopReason: stoppedReason });
    if (!(await leaseOk(ctx))) {
      throw infraError(ctx, stopped, "lease lost or cancelled; refusing further publication writes");
    }
    let created = false;
    let createError: unknown;
    try {
      created = await store.create(key, stopped);
    } catch (err) {
      created = false;
      createError = err;
    }
    const reason = stopped.stopReason!;
    if (!created) {
      // Reread ownership, phase and outcome after a refused/failed write.
      // Only a landed row carrying this exact stopped outcome may report
      // it; anything else is a bounded retry that preserves the evidence.
      const fresh = await rereadRow(ctx, stopped).catch(() => undefined);
      if (
        fresh?.record?.phase === "stopped" &&
        fresh.record.stopReason === stoppedReason &&
        fresh.record.jobId === stopped.jobId &&
        fresh.record.generation === stopped.generation
      ) {
        if (!(await leaseOk(ctx))) {
          throw infraError(ctx, stopped, "lease lost or cancelled; refusing further publication writes");
        }
        await ctx.savePi({ kind: "skip", reason, piAttempt: args.stamp }).catch(() => undefined);
        return { status: "skipped", reason };
      }
      throw infraError(
        ctx,
        stopped,
        `stopped record for the competing branch could not be written (reread shows phase=${fresh?.record?.phase ?? "absent"}, jobId=${fresh?.jobId ?? "absent"}); an active first-pr record may already exist for this issue${createError !== undefined ? `: ${causeOf(ctx, createError)}` : ""}`
      );
    }
    if (!(await leaseOk(ctx))) {
      throw infraError(ctx, stopped, "lease lost or cancelled; refusing further publication writes");
    }
    await ctx.savePi({ kind: "skip", reason, piAttempt: args.stamp }).catch(() => undefined);
    return { status: "skipped", reason };
  }

  // Bind the closing policy and pickup label before the push: a later
  // convention change (or unreadable settings) must not alter the created
  // PR's closing semantics or the pickup label bound as publication evidence
  // for an already-pushed result. Rate-limit waits keep the existing reset/
  // Retry-After, attempt and budget decision; any other read failure aborts
  // pre-push as a bounded retry without writing a record or pushing.
  if (closingKeyword === undefined || resolvedPickupLabel === undefined) {
    try {
      const conventions = await resolvePiFirstPrConventions(ctx, base!);
      if (closingKeyword === undefined) closingKeyword = conventions.closingKeyword;
      if (resolvedPickupLabel === undefined) resolvedPickupLabel = conventions.pickupLabel;
    } catch (err) {
      if (isGithubRateLimitWaitError(err)) throw err;
      if (isGithubRateLimitError(err)) {
        const now = ctx.nowMs();
        const decision = decideGithubRateLimitRetry(
          ctx.prevError ?? null,
          now,
          githubRateLimitRetryAfterMs(err, now),
          githubRateLimitResetAtMs(err),
          ctx.random ?? Math.random
        );
        if (decision.action === "requeue") throw new GithubRateLimitWaitError(decision);
        const provisional = buildRecord("prepared");
        const reason = detailReason(ctx, provisional, `GitHub rate-limit wait exhausted: ${causeOf(ctx, err)}`);
        await requireLease(ctx, {
          key,
          jobId: provisional.jobId,
          record: provisional,
          corrupt: false,
          updatedAt: provisional.updatedAt,
        });
        await ctx.savePi({ kind: "skip", reason, piAttempt: args.stamp });
        return { status: "skipped", reason };
      }
      throw infraError(ctx, buildRecord("prepared"), `conventions read failed before push: ${causeOf(ctx, err)}`);
    }
  }

  const prepared = buildRecord("prepared");
  if (!(await leaseOk(ctx))) {
    throw infraError(ctx, prepared, "lease lost or cancelled; refusing further publication writes");
  }
  if (!(pre.present && pre.sha === verifiedSha) && args.preparePush) {
    try {
      await args.preparePush();
    } catch (err) {
      if (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err)) throw err;
      throw infraError(ctx, prepared, `git credential refresh failed before push: ${causeOf(ctx, err)}`);
    }
    // The credential mint awaited the forge API: revalidate the lease before
    // the durable pre-push write so a reclaim during the mint cannot let this
    // stale worker create the record.
    if (!(await leaseOk(ctx))) {
      throw infraError(ctx, prepared, "lease lost or cancelled; refusing further publication writes");
    }
  }
  let created: boolean;
  try {
    created = await store.create(key, prepared);
  } catch (err) {
    let fresh: PiFirstPrRow | undefined;
    try {
      fresh = await store.get(key);
    } catch (readErr) {
      throw infraError(
        ctx,
        prepared,
        `durable record write failed before push (${causeOf(ctx, err)}) and reread failed (${causeOf(ctx, readErr)}); refusing to push`
      );
    }
    if (
      fresh?.record &&
      fresh.jobId === prepared.jobId &&
      fresh.record.jobId === prepared.jobId &&
      fresh.record.generation === prepared.generation &&
      fresh.record.phase === prepared.phase &&
      fresh.record.verifiedSha === prepared.verifiedSha &&
      fresh.record.branch === prepared.branch
    ) {
      created = true;
    } else if (fresh) {
      throw infraError(
        ctx,
        prepared,
        `durable record write failed before push (${causeOf(ctx, err)}); reread shows jobId=${fresh.jobId}, phase=${fresh.record?.phase ?? "corrupt"}; refusing to push`
      );
    } else {
      throw infraError(
        ctx,
        prepared,
        `durable record write failed before push (${causeOf(ctx, err)}) and reread shows no record; refusing to push`
      );
    }
  }
  if (!created) {
    const fresh = await rereadRow(ctx, prepared).catch(() => undefined);
    throw infraError(
      ctx,
      prepared,
      `an active first-pr record already exists for this issue (phase=${fresh?.record?.phase ?? "unreadable"}, jobId=${fresh?.jobId ?? "absent"}); refusing a competing push`
    );
  }
  const preparedRow: PiFirstPrRow = {
    key,
    jobId: prepared.jobId,
    record: prepared,
    corrupt: false,
    updatedAt: prepared.updatedAt,
  };
  if (!(await leaseOk(ctx))) {
    throw infraError(ctx, prepared, "lease lost before push; refusing to push without a current lease");
  }
  const attempted = buildRecord("push-attempted");
  const claimed = await tryTransition(ctx, preparedRow, ["prepared"], attempted);
  if (!claimed) {
    throw infraError(ctx, prepared, "push-attempted transition lost a race before push");
  }
  const attemptedRow: PiFirstPrRow = { ...preparedRow, record: attempted };

  if (!(pre.present && pre.sha === verifiedSha)) {
    // The push-attempted transition awaited the ledger: revalidate
    // immediately before the forge write.
    await requireLease(ctx, attemptedRow);
    try {
      await args.runGit(["push", "origin", args.branch], args.workdir);
    } catch (pushErr) {
      // Proven pre-push rejection: clear the record and keep normal retry.
      // A failed clear is reread and retried once; if the record still
      // stands, throw the bounded infra error instead of swallowing it and
      // stranding a permanent stop on the next try. Evaluated independently
      // of the branch proof read below (and when that read fails): a
      // definite rejection proves this attempt did not land, so a failed
      // or rate-limited proof read must not leave a `push-attempted` row
      // that the next attempt would stop for a missing branch. When the
      // proof read succeeds and shows this exact SHA, the push is proved
      // despite the error and publication continues below.
      const clearDefiniteRejection = async (): Promise<never> => {
        const remaining = await tryClearPhases(ctx, attempted, ["push-attempted"]);
        if (!remaining) throw pushErr;
        throw infraError(
          ctx,
          attempted,
          `definite push rejection but the durable record could not be cleared; reread shows phase=${remaining.record?.phase ?? "corrupt"}, retrying publication`
        );
      };
      let proof: BranchHeadRead;
      try {
        proof = await readBranchHead(ctx, args.branch);
      } catch (proofErr) {
        if (isDefinitePushRejection(pushErr)) await clearDefiniteRejection();
        return inconclusive(ctx, attemptedRow, proofErr);
      }
      if (!(proof.present && proof.sha === verifiedSha)) {
        if (isDefinitePushRejection(pushErr)) await clearDefiniteRejection();
        throw infraError(
          ctx,
          attempted,
          `push outcome is uncertain and the branch does not prove this exact result: ${causeOf(ctx, pushErr)}`
        );
      }
    }
  }

  // The push (or its proof read) awaited git/the forge: revalidate before
  // recording the confirmed push. On loss the record stays
  // `push-attempted` and a later attempt under a current lease proves
  // the exact branch head before continuing.
  await requireLease(ctx, attemptedRow);
  const pushed = buildRecord("pushed");
  const confirmed = await tryTransition(ctx, attemptedRow, ["push-attempted"], pushed);
  if (!confirmed) {
    const fresh = await rereadRow(ctx, attempted);
    if (fresh?.record?.phase === "pushed") return publishPushed(ctx, fresh);
    throw infraError(
      ctx,
      attempted,
      `push landed but the durable confirmation lost a race; reread shows phase=${fresh?.record?.phase ?? "absent"}`
    );
  }
  return publishPushed(ctx, { ...attemptedRow, record: pushed });
}
