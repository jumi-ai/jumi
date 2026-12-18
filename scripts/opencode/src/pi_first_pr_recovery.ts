/**
 * Resume GitHub Pi first-PR publication after a verified push (jumi#1395).
 *
 * The parent records a durable publication record before pushing (see
 * `pi_first_pr_store.ts`), then publishes from that record. A retry or lease
 * reclaim of the same job — or a later same-generation delivery — finds the
 * record and retries only publication: no model work, no commit, no push, no
 * ref deletion or overwrite. Before the single claimed create it revalidates
 * the owner policy, the unchanged open issue and pickup label, native
 * blockers, the intended default branch, the exact branch SHA and a complete
 * all-state pull history. Inconclusive reads retry within the existing
 * bounds (the GitHub rate-limit wait for recognized limits); definite
 * ineligibility stops visibly with the ref, SHA, phase and sanitized cause.
 * Once creation may have started, no later attempt ever POSTs again.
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
import { conventionsFromLoad, loadSettingsSnapshot } from "./repo_settings.ts";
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
  return (
    `pi first-pr publication phase=${record.phase} for ${ctx.owner}/${ctx.repo}#${ctx.issueNumber} ` +
    `ref=${record.branch} sha=${record.verifiedSha} base=${record.base}: ${cause}`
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
  try {
    return await ctx.firstPrPublications!.transition(keyOf(ctx), expected, next);
  } catch (err) {
    const fresh = await rereadRow(ctx, row.record!);
    const landed = fresh?.record;
    if (
      landed &&
      landed.phase === next.phase &&
      landed.jobId === next.jobId &&
      (next.prNumber === undefined || landed.prNumber === next.prNumber) &&
      (next.schedulingAttempted === false || landed.schedulingAttempted === next.schedulingAttempted)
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
 * Rebind an active record to a strictly newer generation's job (a latch
 * clear after `cancel`): the store CAS keeps the phase, verified SHA,
 * branch, base, PR inputs, closing policy, verification note and writers,
 * changing only jobId/generation/updatedAt. A refused, failed or lost
 * adoption rereads the durable ownership and outcome before any further
 * action: only this job's own landing may proceed to dispatch, anything
 * else is the bounded infra retry on the same job.
 */
async function adoptRecordForNewerGeneration(ctx: PiFirstPrContext, row: PiFirstPrRow): Promise<PiFirstPrRow> {
  await requireLease(ctx, row);
  const record = row.record!;
  const jobId = ctx.provenanceJob!.jobId;
  const generation = ctx.generation!;
  const updatedAt = ctx.nowMs();
  let adopted = false;
  let adoptError: unknown;
  try {
    adopted = await ctx.firstPrPublications!.adopt(
      keyOf(ctx),
      record.jobId,
      record.phase,
      jobId,
      generation,
      updatedAt
    );
  } catch (err) {
    adoptError = err;
  }
  if (!adopted || adoptError !== undefined) {
    const fresh = await rereadRow(ctx, record);
    const landed = fresh?.record;
    if (
      landed &&
      landed.jobId === jobId &&
      landed.generation === generation &&
      landed.phase === record.phase &&
      landed.verifiedSha === record.verifiedSha
    ) {
      return fresh;
    }
    throw infraError(
      ctx,
      record,
      `newer-generation adoption ${adoptError !== undefined ? `failed (${causeOf(ctx, adoptError)}); ` : "lost a race; "}` +
        `reread shows phase=${landed?.phase ?? "absent"}, generation=${landed?.generation ?? "absent"}, ` +
        `jobId=${landed?.jobId ?? "absent"}; retrying publication`
    );
  }
  return { ...row, jobId, record: { ...record, jobId, generation, updatedAt }, updatedAt };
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
      if (await ctx.firstPrPublications!.clear(keyOf(ctx), expected)) return undefined;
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

/** Terminal visible stop: durably mark the record stopped, then save the skip. */
async function stop(ctx: PiFirstPrContext, row: PiFirstPrRow, cause: string): Promise<ImplementResult> {
  const record = row.record!;
  await requireLease(ctx, row);
  const reason = detailReason(ctx, record, sanitize(ctx, cause));
  const stopped: PiFirstPrRecord = { ...record, phase: "stopped", stopReason: reason, updatedAt: ctx.nowMs() };
  const ok = await tryTransition(ctx, row, [record.phase], stopped);
  if (!ok) {
    const fresh = await rereadRow(ctx, record);
    if (!fresh?.record) {
      throw infraError(ctx, record, "record changed during stop and reread is unreadable");
    }
    if (fresh.record.phase === "created") return settleCreated(ctx, fresh);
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
    if (isNotFoundError(err)) return { present: false };
    throw err;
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

async function readPullHistory(ctx: PiFirstPrContext): Promise<PullHistoryEntry[]> {
  const listPulls = (ctx.api as { listPulls?: unknown }).listPulls;
  if (typeof listPulls !== "function") throw new Error("complete pull history read is unavailable");
  const raw = await (listPulls as (o: string, r: string, opts?: { state?: string }) => Promise<unknown>).call(
    ctx.api,
    ctx.owner,
    ctx.repo,
    { state: "all" }
  );
  return parsePullHistory(raw);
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
async function findKnownPullDetails(ctx: PiFirstPrContext, record: PiFirstPrRecord): Promise<string> {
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
          ctx.issueNumber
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

function verifyCreatedPull(ctx: PiFirstPrContext, record: PiFirstPrRecord, pr: Pull): string | undefined {
  if (!pr || typeof pr !== "object") return "response is not a pull object";
  if (typeof pr.number !== "number" || !Number.isInteger(pr.number) || pr.number <= 0)
    return "response has no pull number";
  if (typeof pr.html_url !== "string" || !pr.html_url) return "response has no pull url";
  if (pr.head?.ref !== record.branch) return "response head ref does not match";
  if (typeof pr.head?.sha !== "string" || pr.head.sha.toLowerCase() !== record.verifiedSha) {
    return "response head sha does not match the verified sha";
  }
  if (!sameRepoFullName(pr.head?.repo?.full_name ?? null, ctx)) return "response head repository does not match";
  if (pr.base?.ref !== record.base) return "response base does not match";
  if (!pullRequestWorkingOnIssue(pr, ctx.issueNumber)) return "response is not linked to the issue";
  return undefined;
}

async function confirmProvenanceForRecord(ctx: PiFirstPrContext, record: PiFirstPrRecord): Promise<void> {
  if (!ctx.provenance || !ctx.provenanceJob || record.prNumber === undefined) return;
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
      wonScheduling = await ctx.firstPrPublications!.transition(keyOf(ctx), ["created"], attempted);
    } catch (err) {
      claimError = err;
    }
    if (claimError !== undefined || !wonScheduling) {
      const fresh = await rereadRow(ctx, record);
      if (!fresh?.record?.schedulingAttempted) {
        throw infraError(
          ctx,
          record,
          `scheduling claim ${claimError !== undefined ? `failed (${causeOf(ctx, claimError)}); ` : "lost a race; "}` +
            `reread shows phase=${fresh?.record?.phase ?? "absent"}, retrying settlement`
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
  let pr: Pull;
  try {
    pr = await ctx.api.getPR(ctx.owner, ctx.repo, record.prNumber!);
  } catch (err) {
    return inconclusive(ctx, row, err);
  }
  const problems: string[] = [];
  if (!pr || pr.number !== record.prNumber) problems.push("pull number does not match the durable record");
  if (pr?.head?.ref !== record.branch) problems.push("head ref does not match");
  if (typeof pr?.head?.sha !== "string" || pr.head.sha.toLowerCase() !== record.verifiedSha) {
    problems.push("head sha does not match the verified sha");
  }
  if (!sameRepoFullName(pr?.head?.repo?.full_name ?? null, ctx)) problems.push("head repository does not match");
  if (pr?.base?.ref !== record.base) problems.push("base does not match");
  if (pr && !pullRequestWorkingOnIssue(pr, ctx.issueNumber)) problems.push("pull is not linked to the issue");
  if (problems.length > 0) {
    return stop(
      ctx,
      row,
      `created pull #${record.prNumber} (${record.prUrl}) failed revalidation: ${problems.join("; ")}`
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
    typeof (ctx.api as { listOpenPulls?: unknown }).listOpenPulls !== "function"
  ) {
    return inconclusive(ctx, row, new Error("native blocker read is unavailable"));
  }
  let blockers: Awaited<ReturnType<typeof checkIssueBlockers>>;
  try {
    blockers = await checkIssueBlockers(ctx.api, ctx.owner, ctx.repo, ctx.issueNumber);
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
  const competing = history.find((entry) => {
    if (entry.headRef === record.branch) return true;
    return pullRequestWorkingOnIssue(
      { title: entry.title, body: entry.body, head: { ref: entry.headRef } },
      ctx.issueNumber
    );
  });
  if (competing) {
    return stop(
      ctx,
      row,
      `prior pull #${competing.number} (${competing.htmlUrl}, state=${competing.state}) already exists for this source; refusing a competing publication`
    );
  }

  if (record.closingKeyword === undefined) {
    let keyword: string;
    try {
      const snapshot = await loadSettingsSnapshot(ctx.api, ctx.owner, ctx.repo, record.base, {
        rethrowRateLimit: true,
      });
      if (snapshot.state === "threw") throw snapshot.error;
      if (snapshot.state === "no-branch") throw new Error("closing-policy read is unavailable");
      keyword = conventionsFromLoad(snapshot.load).closingKeyword;
    } catch (err) {
      return inconclusive(ctx, row, err);
    }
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
  let pr: Pull;
  try {
    pr = await ctx.api.createPullRequest(ctx.owner, ctx.repo, {
      title: claimedRecord.title,
      body,
      head: claimedRecord.branch,
      base: claimedRecord.base,
    });
  } catch (err) {
    const details = await findKnownPullDetails(ctx, claimedRecord);
    return stop(ctx, claimedRow, `the single claimed create did not settle visibly${details}: ${causeOf(ctx, err)}`);
  }

  // The create awaited the forge: revalidate before recording the
  // created pull durably, so a lease lost mid-create writes nothing.
  // The record stays `create-claimed` and a later attempt stops visibly
  // with the known pull details instead of ever POSTing again.
  await requireLease(ctx, claimedRow);
  const problem = verifyCreatedPull(ctx, claimedRecord, pr);
  const knownPr = `pull #${typeof pr?.number === "number" ? pr.number : "?"} (${typeof pr?.html_url === "string" ? pr.html_url : "no url"})`;
  if (problem) {
    return stop(ctx, claimedRow, `created ${knownPr} failed verification: ${problem}`);
  }
  const createdRecord: PiFirstPrRecord = {
    ...claimedRecord,
    phase: "created",
    prNumber: pr.number,
    prUrl: pr.html_url,
    updatedAt: ctx.nowMs(),
  };
  const created = await tryTransition(ctx, claimedRow, ["create-claimed"], createdRecord);
  if (!created) {
    const fresh = await rereadRow(ctx, claimedRecord);
    if (fresh?.record?.phase === "created" && fresh.record.prNumber === pr.number) {
      return settleCreatedBody(ctx, fresh);
    }
    throw infraError(
      ctx,
      claimedRecord,
      `created ${knownPr} but the durable completion could not be claimed; a later attempt must reconcile visibly`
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
    (ctx.forgeKind !== "github" && ctx.provenanceJob.forge !== "github")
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
      `pi first-pr publication corrupt record for ${ctx.owner}/${ctx.repo}#${ctx.issueNumber}: ` +
      "the stored record does not parse, so it cannot authorize a push or publication; manual reconciliation required";
    await ctx.savePi({ kind: "skip", reason });
    return { status: "skipped", reason };
  }
  let record = row.record;
  let generationMatches = ctx.generation === undefined || ctx.generation === record.generation;
  const taskMatches =
    piFirstPrTaskFingerprint({
      owner: ctx.owner,
      repo: ctx.repo,
      issueNumber: ctx.issueNumber,
      title: ctx.title,
      body: ctx.body,
    }) === record.taskFingerprint;
  // Only a changed task lets a stopped row fall through to a fresh
  // implementation (a later delivery may then replace the stopped row).
  // A generation mismatch alone never abandons it: a newer generation
  // would rerun the model after a confirmed push and its competing-branch
  // `create` would overwrite the verified record, while a strictly older
  // generation must get the stale-publication skip below with the record
  // untouched. For a matching task the generation rules below decide.
  if (record.phase === "stopped" && !taskMatches) return undefined;
  // A strictly newer generation (the pickup label was removed and re-added:
  // `cancel` cleared the latch, bumping its generation, and the re-label
  // enqueued this job) must not abandon an active record. Once the push is
  // confirmed, returning undefined here would rerun model work and commit
  // a competing result, and a generation-aware `create` would then
  // overwrite the verified record with a `stopped` row. Instead, under
  // this job's current lease, rebind the record to this job and fall
  // through to the existing phase handling with every publication input
  // preserved. A changed task never adopts: the record stops visibly,
  // exactly like a same-generation task change.
  if (ctx.generation !== undefined && ctx.generation > record.generation) {
    await requireLease(ctx, row);
    if (!taskMatches) {
      return stop(ctx, row, "issue task changed since the verified push; refusing publication");
    }
    if (record.phase === "stopped") {
      // Terminal stop for the same task: `adopt` refuses stopped rows by
      // design, so honor the stop instead of abandoning the verified
      // record to a fresh model run. The record stays untouched.
      return stoppedResult(ctx, row);
    }
    row = await adoptRecordForNewerGeneration(ctx, row);
    record = row.record!;
    generationMatches = true;
  }
  if (!generationMatches) {
    // Strictly older generation: this stale job cannot write, but the
    // record stays intact for the newer-generation job that owns it.
    await requireLease(ctx, row);
    const reason = detailReason(
      ctx,
      record,
      `generation changed (record generation=${record.generation}, current=${ctx.generation}); refusing stale publication`
    );
    await ctx.savePi({ kind: "skip", reason, piAttempt: record.stamp });
    return { status: "skipped", reason };
  }
  if (!taskMatches) {
    // Same generation, changed task: durably stop the record so a later
    // delivery can replace the `stopped` row and implement afresh instead
    // of being wedged by this active record forever.
    return stop(ctx, row, "issue task changed since the verified push; refusing publication");
  }
  if (record.phase === "stopped") return stoppedResult(ctx, row);
  await requireLease(ctx, row);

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
    // The branch read awaited the forge: revalidate before recording the
    // confirmed push durably.
    await requireLease(ctx, row);
    const pushedRecord: PiFirstPrRecord = { ...record, phase: "pushed", updatedAt: ctx.nowMs() };
    const ok = await tryTransition(ctx, row, [record.phase], pushedRecord);
    if (!ok) {
      const fresh = await rereadRow(ctx, record);
      if (fresh?.record?.phase !== "pushed") {
        throw infraError(
          ctx,
          record,
          `push confirmation lost a race; reread shows phase=${fresh?.record?.phase ?? "absent"}`
        );
      }
      return publishPushed(ctx, fresh);
    }
    return publishPushed(ctx, { ...row, record: pushedRecord });
  }
  if (record.phase === "pushed") return publishPushed(ctx, row);
  if (record.phase === "create-claimed") {
    const details = await findKnownPullDetails(ctx, record);
    return stop(ctx, row, `create may already have started; refusing another create${details}`);
  }
  return settleCreated(ctx, row);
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
    pickupLabel: ctx.pickupLabel?.trim() || DEFAULT_PICKUP_LABEL,
    stamp: args.stamp,
    contributors: [...args.contributors],
    publisher: args.publisher ?? null,
    schedulingAttempted: false,
    updatedAt: ctx.nowMs(),
    ...extra,
  });

  // A pre-existing branch at a different sha is a competing result: never
  // adopt it by name and never overwrite it with a push. `create` replaces
  // only a `stopped` row, so an active record (of any generation — e.g. a
  // verified push from a job this generation superseded) makes the
  // `stopped` create refuse and the bounded retry below fire instead of
  // destroying that record; the retry resumes it via generation adoption.
  // Revalidate the
  // lease before the (non-abort-aware) branch read and again immediately
  // before every durable write below: a cancel or reclaim landing during
  // those calls must not let this stale worker write a record or a skip.
  // On loss throw the bounded infra error carrying the attempt stamp so
  // the tick releases or requeues without writing; a later attempt under
  // a current lease resumes (or clears) from whatever is durable.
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
      // Never save a skip the durable record did not land: a persisted
      // result would settle the row terminally and strand the competing
      // branch invisibly. Reread the durable row and throw the bounded
      // retry instead, carrying the create cause; the next attempt resumes
      // the active record or retries this write.
      const fresh = await rereadRow(ctx, stopped);
      throw infraError(
        ctx,
        stopped,
        `stopped record for the competing branch could not be written (reread shows phase=${fresh?.record?.phase ?? "absent"}); an active first-pr record may already exist for this issue${createError !== undefined ? `: ${causeOf(ctx, createError)}` : ""}`
      );
    }
    if (!(await leaseOk(ctx))) {
      throw infraError(ctx, stopped, "lease lost or cancelled; refusing further publication writes");
    }
    await ctx.savePi({ kind: "skip", reason, piAttempt: args.stamp }).catch(() => undefined);
    return { status: "skipped", reason };
  }

  const prepared = buildRecord("prepared");
  if (!(await leaseOk(ctx))) {
    throw infraError(ctx, prepared, "lease lost or cancelled; refusing further publication writes");
  }
  let created: boolean;
  try {
    created = await store.create(key, prepared);
  } catch (err) {
    throw infraError(ctx, prepared, `durable record write failed before push: ${causeOf(ctx, err)}`);
  }
  if (!created) {
    const fresh = await rereadRow(ctx, prepared).catch(() => undefined);
    throw infraError(
      ctx,
      prepared,
      `an active first-pr record already exists for this issue (phase=${fresh?.record?.phase ?? "unreadable"}); refusing a competing push`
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
