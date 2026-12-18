import { FORGE_CAPABILITIES } from "../../src/forge_capabilities.ts";
import { forgeRequestError } from "../../src/forge_errors.ts";
import { makeForgeApi } from "../../src/forge_fake.ts";
import {
  attachGithubRateLimitInfo,
  encodeGithubRateLimitMarker,
  GITHUB_RATE_LIMIT_EXHAUSTED_REASON,
  githubRateLimitInfoFromParts,
  isGithubRateLimitWaitMarker,
} from "../../src/github_rate_limit.ts";
import { runOneShotJob } from "../../src/job.ts";
import { type ReviewJobRecord, type ReviewJobStore, WORKER_JOB_KINDS, workerJobKey } from "../../src/review_jobs.ts";
import { markSuggestionHoldConsumed } from "../../src/suggestion_hold.ts";
import type { IssueJob } from "../../src/types.ts";
import { makeConfig, makeIssueJob, makeRepo, makeWorkerConfig } from "../fixtures.ts";
import { withDirs } from "./temp.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const ISSUE = 12;
const PR = 127;
const HEAD = "headsha";
const ALIAS_CONTENT = "blocking_question_authors:\n  - owner-bot\nfollowup_ignore_logins:\n  - owner-ignore\n";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function notFound(repo: string): Error {
  return forgeRequestError({
    service: "GitHub API",
    method: "GET",
    url: `https://api.github.com/repos/${OWNER}/${repo}`,
    status: 404,
    body: "Not Found",
    secrets: [],
  });
}

function plain403(): Error {
  const body = "Resource not accessible by integration";
  const err = forgeRequestError({
    service: "GitHub API",
    method: "GET",
    url: `https://api.github.com/repos/${OWNER}/.jumi`,
    status: 403,
    body,
    secrets: [],
  });
  return attachGithubRateLimitInfo(err, githubRateLimitInfoFromParts({ status: 403, headers: {}, body }));
}

function primary403(nowMs: number, resetAtMs: number): Error {
  const headers = { remaining: "0", reset: String(Math.floor(resetAtMs / 1000)) };
  const err = forgeRequestError({
    service: "GitHub API",
    method: "GET",
    url: `https://api.github.com/repos/${OWNER}/.jumi`,
    status: 403,
    body: "",
    secrets: [],
  });
  return attachGithubRateLimitInfo(err, githubRateLimitInfoFromParts({ status: 403, headers, body: "", nowMs }));
}

function secondary429(nowMs: number, retryAfterSec: number): Error {
  const headers = { retryAfter: String(retryAfterSec) };
  const err = forgeRequestError({
    service: "GitHub API",
    method: "GET",
    url: `https://api.github.com/repos/${OWNER}/.jumi/contents/.jumi.yml?ref=main`,
    status: 429,
    body: "",
    secrets: [],
  });
  return attachGithubRateLimitInfo(err, githubRateLimitInfoFromParts({ status: 429, headers, body: "", nowMs }));
}

type LimitMode = "healthy" | "repo-limit" | "contents-limit" | "plain-403" | "alias-fallback";

interface FakeState {
  mode: LimitMode;
  limitedCalls: number;
  ownerReads: string[];
  ownerReadsAfterLimit: string[];
  aliasContent: boolean;
  nowMs: () => number;
  onLimit?: () => Promise<void> | void;
}

function recordOwnerRead(state: FakeState, read: string): void {
  state.ownerReads.push(read);
  if (state.limitedCalls > 0) state.ownerReadsAfterLimit.push(read);
}

function makeGitHubFake(state: FakeState) {
  return makeForgeApi({
    capabilities: FORGE_CAPABILITIES.github,
    getRepo: async (owner: string, repo: string) => {
      if (repo === ".jumi" || repo === "jumi-config") recordOwnerRead(state, `getRepo:${repo}`);
      if (repo === ".jumi") {
        if (state.mode === "repo-limit") {
          state.limitedCalls++;
          await state.onLimit?.();
          throw primary403(state.nowMs(), state.nowMs() + 120_000);
        }
        if (state.mode === "plain-403") throw plain403();
        if (state.mode === "alias-fallback") throw notFound(".jumi");
        return makeRepo({ private: false, name: ".jumi", full_name: `${owner}/.jumi`, default_branch: "main" });
      }
      if (repo === "jumi-config") {
        return makeRepo({
          private: false,
          name: "jumi-config",
          full_name: `${owner}/jumi-config`,
          default_branch: "main",
        });
      }
      return makeRepo({ private: false, name: repo, full_name: `${owner}/${repo}`, default_branch: "main" });
    },
    getRepoFile: async (_owner: string, repo: string, _path: string, _ref: string) => {
      if (repo === ".jumi" || repo === "jumi-config") recordOwnerRead(state, `getRepoFile:${repo}`);
      if (repo === ".jumi") {
        if (state.mode === "contents-limit") {
          state.limitedCalls++;
          await state.onLimit?.();
          throw secondary429(state.nowMs(), 90);
        }
        return { found: false };
      }
      if (repo === "jumi-config") {
        return state.aliasContent ? { found: true, content: ALIAS_CONTENT } : { found: false };
      }
      return { found: false };
    },
  });
}

function followUpJob(delivery: string): IssueJob {
  return makeIssueJob({
    delivery,
    mode: "follow-up",
    issueNumber: ISSUE,
    prNumber: PR,
    headSha: HEAD,
  } as Partial<IssueJob>);
}

interface RunContext {
  store: ReviewJobStore;
  api: ReturnType<typeof makeGitHubFake>;
  state: FakeState;
  jobId: number;
  jobKey: string;
  home: string;
  workdir: string;
  now: { ms: number };
  followUpCalls: number;
  implementCalls: number;
  blockingAtDispatch: readonly string[] | undefined;
  followupIgnoreAtDispatch: readonly string[] | undefined;
  lines: string[];
}

async function seed(store: ReviewJobStore): Promise<number> {
  const job = followUpJob("delivery-owner-limit");
  await store.enqueueIssue(job);
  const rows = await store.listInflight(10);
  const id = rows[0]?.id;
  if (id == null) throw new Error("seeded row missing");
  return id;
}

async function makeContext(
  store: ReviewJobStore,
  opts: {
    mode: LimitMode;
    baseNow: number;
    aliasContent?: boolean;
    onLimit?: () => Promise<void> | void;
  }
): Promise<RunContext> {
  const jobId = await seed(store);
  const now = { ms: opts.baseNow };
  const state: FakeState = {
    mode: opts.mode,
    limitedCalls: 0,
    ownerReads: [],
    ownerReadsAfterLimit: [],
    aliasContent: opts.aliasContent === true,
    nowMs: () => now.ms,
    ...(opts.onLimit ? { onLimit: opts.onLimit } : {}),
  };
  return {
    store,
    api: makeGitHubFake(state),
    state,
    jobId,
    jobKey: workerJobKey(followUpJob("delivery-owner-limit")),
    home: "",
    workdir: "",
    now,
    followUpCalls: 0,
    implementCalls: 0,
    blockingAtDispatch: undefined,
    followupIgnoreAtDispatch: undefined,
    lines: [],
  };
}

async function runJob(ctx: RunContext, store: ReviewJobStore = ctx.store) {
  return runOneShotJob({
    store,
    jobId: ctx.jobId,
    engineConfig: makeConfig({
      workdir: ctx.workdir,
      home: ctx.home,
      forge: "github",
      harnessMode: "legacy",
      opencodeWellKnownUrl: "disabled",
    }),
    workerConfig: makeWorkerConfig({
      workdir: ctx.workdir,
      home: ctx.home,
      forge: "github",
      harnessMode: "legacy",
      opencodeWellKnownUrl: "disabled",
    }),
    api: ctx.api as never,
    logger: (message) => {
      ctx.lines.push(message);
    },
    workerExtras: {
      now: () => ctx.now.ms,
      followUp: async (opts) => {
        ctx.followUpCalls++;
        ctx.blockingAtDispatch = opts.blockingQuestionAuthors;
        ctx.followupIgnoreAtDispatch = opts.followupIgnoreLogins;
        return { status: "no-changes" as const };
      },
      implement: async () => {
        ctx.implementCalls++;
        return { status: "no-changes" as const };
      },
    },
  });
}

async function withRunDirs<T>(ctx: RunContext, run: (ctx: RunContext) => Promise<T>): Promise<T> {
  return withDirs(async (home, workdir) => {
    ctx.home = home;
    ctx.workdir = workdir;
    return run(ctx);
  });
}

function generationOf(row: ReviewJobRecord | undefined): number {
  const generation = (row?.payload as { generation?: unknown } | undefined)?.generation;
  return typeof generation === "number" ? generation : 0;
}

function assertNoPublish(ctx: RunContext): void {
  check(ctx.api.callsTo("createIssueComment").length === 0, "comment published while waiting");
  check(ctx.api.callsTo("updateIssueComment").length === 0, "comment updated while waiting");
  check(ctx.api.callsTo("createCommitStatus").length === 0, "status published while waiting");
  check(ctx.api.callsTo("createPullReview").length === 0, "review published while waiting");
}

function assertStoppedPosted(ctx: RunContext): void {
  const comments = [...ctx.api.callsTo("createIssueComment"), ...ctx.api.callsTo("updateIssueComment")];
  check(
    comments.some((call) => String(call.args[3] ?? "").includes("stopped")),
    "cancel cleanup did not post stopped"
  );
}

function assertHeldResolved(ctx: RunContext): void {
  check(
    ctx.api
      .callsTo("createCommitStatus")
      .some((call) =>
        String((call.args[3] as { description?: string } | undefined)?.description ?? "").includes("job cancelled")
      ),
    "cancel cleanup did not resolve the held status"
  );
}

function assertWaitingRow(row: ReviewJobRecord | undefined, expectedCount: number, nowMs: number): void {
  if (!row) throw new Error("row missing");
  check(row.state === "queued", `expected queued, got ${row.state}`);
  check(isGithubRateLimitWaitMarker(row.error), `expected rate-limit wait marker, got ${row.error}`);
  check(
    row.error?.startsWith(`github-rate-limit-wait:${expectedCount}:`) === true,
    `expected count ${expectedCount}, got ${row.error}`
  );
  check(row.leasedUntil == null || row.leasedUntil > nowMs, "expected a future due time");
  check(row.attempt === 0, `expected attempt 0, got ${row.attempt}`);
  check(row.resultMarkdown == null && row.resultReason == null, "unexpected saved result");
}

export async function primaryRepoLimitDefersAndDueWorkerRuns(store: ReviewJobStore): Promise<void> {
  const baseNow = Date.now() + 60_000;
  const ctx = await makeContext(store, { mode: "repo-limit", baseNow });
  await withRunDirs(ctx, async (runCtx) => {
    const generation = generationOf(await store.get(runCtx.jobId));
    // Earlier preflight calls (target repo mode/timeouts) succeed; the limit
    // lands only on the owner settings repo detail in the login-list lookup.
    const first = await runJob(runCtx);
    check(first.exitCode === 0, `unexpected exit ${first.exitCode}: ${first.reason}`);
    const row = await store.get(runCtx.jobId);
    assertWaitingRow(row, 1, baseNow);
    check(generationOf(row) === generation, "generation changed while waiting");
    check(runCtx.state.limitedCalls === 1, `expected 1 limited call, got ${runCtx.state.limitedCalls}`);
    check(
      runCtx.state.ownerReads.at(-1) === "getRepo:.jumi",
      `unexpected owner reads: ${runCtx.state.ownerReads.join(",")}`
    );
    check(runCtx.state.ownerReadsAfterLimit.length === 0, "owner read after the limit");
    check(runCtx.followUpCalls === 0 && runCtx.implementCalls === 0, "model ran while waiting");
    assertNoPublish(runCtx);

    // A distinct wake for the same job queues as a pending wake and leaves
    // the wait marker, due time, attempt, and generation untouched.
    const pending = await store.enqueueIssue(followUpJob("delivery-pending-wake"));
    check(!pending.queued, "pending wake created a replacement row");
    check((await store.wakeCauses.countPending(runCtx.jobKey)) === 1, "pending wake not recorded");
    const afterPending = await store.get(runCtx.jobId);
    check(afterPending?.error === row?.error, "pending wake changed the wait marker");
    check(afterPending?.leasedUntil === row?.leasedUntil, "pending wake changed the due time");

    // Other eligible same-issue work is not blocked by the waiting row.
    const other = await store.enqueueIssue(makeIssueJob({ delivery: "delivery-other" }));
    check(other.queued, "other same-issue job did not queue");
    const otherRow = (await store.listInflight(10)).find((item) => item.delivery === "delivery-other");
    const runnable = await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(baseNow));
    check(
      runnable.some((item) => item.id === otherRow?.id),
      "other same-issue work blocked by the waiting row"
    );
    check(!runnable.some((item) => item.id === runCtx.jobId), "waiting row runnable inside its wait");

    // No early dispatch inside the wait window.
    const readsBeforeEarly = runCtx.state.ownerReads.length;
    const early = await runJob(runCtx);
    check(early.exitCode === 0, `early run exit ${early.exitCode}`);
    check(runCtx.state.ownerReads.length === readsBeforeEarly, "owner read happened inside wait window");
    check((await store.get(runCtx.jobId))?.state === "queued", "row left queued inside wait");
    check(runCtx.followUpCalls === 0, "model ran inside wait window");

    // When due and healthy, the same row runs one ordinary pass and the
    // pending wake behind it is promoted, not lost.
    runCtx.state.mode = "healthy";
    runCtx.now.ms = (row?.leasedUntil ?? baseNow) + 1_000;
    const due = await runJob(runCtx);
    check(due.exitCode === 0, `due run exit ${due.exitCode}: ${due.reason}`);
    check(runCtx.followUpCalls === 1, `expected one follow-up pass, got ${runCtx.followUpCalls}`);
    const finalRow = await store.get(runCtx.jobId);
    check(finalRow?.state === "skipped", `expected skipped (no-changes), got ${finalRow?.state}`);
    check(finalRow?.resultReason === "no-changes", `unexpected reason ${finalRow?.resultReason}`);
    check(finalRow?.attempt === 0, `attempt changed: ${finalRow?.attempt}`);
    check((await store.wakeCauses.countPending(runCtx.jobKey)) === 0, "pending wake not settled when due");
    const all = await store.listRowsForNumber(OWNER, REPO, ISSUE, 10);
    check(
      all.some((item) => item.delivery === "delivery-pending-wake" && item.state === "queued"),
      "pending wake was not promoted after the due pass"
    );
    assertNoPublish(runCtx);
  });
}

export async function secondaryContentsLimitDefersWithHealthyAlias(store: ReviewJobStore): Promise<void> {
  const baseNow = Date.now() + 60_000;
  const ctx = await makeContext(store, { mode: "contents-limit", baseNow, aliasContent: true });
  await withRunDirs(ctx, async (runCtx) => {
    const first = await runJob(runCtx);
    check(first.exitCode === 0, `unexpected exit ${first.exitCode}: ${first.reason}`);
    const row = await store.get(runCtx.jobId);
    assertWaitingRow(row, 1, baseNow);
    check(runCtx.state.limitedCalls === 1, `expected 1 limited call, got ${runCtx.state.limitedCalls}`);
    check(
      runCtx.state.ownerReads.at(-1) === "getRepoFile:.jumi",
      `unexpected owner reads: ${runCtx.state.ownerReads.join(",")}`
    );
    check(runCtx.state.ownerReadsAfterLimit.length === 0, "owner read after the limit (alias fallback?)");
    check(runCtx.followUpCalls === 0 && runCtx.implementCalls === 0, "model ran while waiting");
    assertNoPublish(runCtx);
  });
}

export async function plain403KeepsCurrentBehavior(store: ReviewJobStore): Promise<void> {
  const baseNow = Date.now() + 60_000;
  const ctx = await makeContext(store, { mode: "plain-403", baseNow });
  await withRunDirs(ctx, async (runCtx) => {
    const result = await runJob(runCtx);
    check(result.exitCode === 1, `expected exit 1, got ${result.exitCode}: ${result.reason}`);
    const row = await store.get(runCtx.jobId);
    check(row?.state === "leased", `expected leased (unchanged), got ${row?.state}`);
    check(row?.leasedBy != null, "plain 403 released the lease");
    check(!isGithubRateLimitWaitMarker(row?.error), "plain 403 wrote a wait marker");
    check(runCtx.followUpCalls === 0 && runCtx.implementCalls === 0, "model ran on plain 403");
    assertNoPublish(runCtx);
  });
}

export async function cancellationWinsOnRateLimit(store: ReviewJobStore): Promise<void> {
  const baseNow = Date.now() + 60_000;
  const ctx = await makeContext(store, {
    mode: "repo-limit",
    baseNow,
    onLimit: async () => {
      await store.cancelQueuedForIssue(OWNER, REPO, ISSUE);
    },
  });
  await withRunDirs(ctx, async (runCtx) => {
    // A consumed suggestion hold is pending on this follow-up: settling the
    // cancellation must resolve it, like every other worker cancel path.
    await markSuggestionHoldConsumed(
      runCtx.store.skipLatches,
      { owner: OWNER, repo: REPO, issueNumber: ISSUE },
      HEAD,
      2
    );
    const result = await runJob(runCtx);
    check(result.exitCode === 0, `unexpected exit ${result.exitCode}: ${result.reason}`);
    const row = await store.get(runCtx.jobId);
    check(row?.state === "cancelled", `expected cancelled, got ${row?.state}`);
    check(row?.cancelRequested === false, "cancel flag stayed set");
    check(row?.leasedBy == null, "lease stayed held");
    check(!isGithubRateLimitWaitMarker(row?.error), "cancelled row kept a wait marker");
    check(runCtx.followUpCalls === 0 && runCtx.implementCalls === 0, "model ran for cancelled row");
    // The router only flags leased rows, so the settling job posts
    // `stopped` itself and resolves the held status; nothing else publishes.
    assertStoppedPosted(runCtx);
    assertHeldResolved(runCtx);
    check(runCtx.api.callsTo("createPullReview").length === 0, "review published for cancelled row");
  });
}

export async function uncertainCancelSettleExpiresLeaseForRecovery(store: ReviewJobStore): Promise<void> {
  const baseNow = Date.now() + 60_000;
  const ctx = await makeContext(store, {
    mode: "repo-limit",
    baseNow,
    onLimit: async () => {
      await store.cancelQueuedForIssue(OWNER, REPO, ISSUE);
    },
  });
  // The cancel write fails (ledger/connection error): the row stays leased
  // and cancel-requested, but the lease must expire for ordinary recovery
  // instead of blocking same-issue work until the full lease timeout.
  const failingCancel = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "markCancelled")
        return async () => {
          throw new Error("ledger down");
        };
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ReviewJobStore;
  await withRunDirs(ctx, async (runCtx) => {
    const result = await runJob(runCtx, failingCancel);
    check(result.exitCode === 0, `unexpected exit ${result.exitCode}: ${result.reason}`);
    const row = await store.get(runCtx.jobId);
    check(row?.state === "leased", `expected leased for recovery, got ${row?.state}`);
    check(row?.leasedBy == null, "uncertain cancel settle kept the lease owner");
    check(row?.leasedUntil != null && row.leasedUntil < baseNow, "lease was not expired for recovery");
    check(row?.cancelRequested === true, "cancel request was lost");
    check(!isGithubRateLimitWaitMarker(row?.error), "uncertain cancel wrote a wait marker");
    check(
      !runCtx.lines.some((line) => line.includes("github-rate-limit-wait")),
      "uncertain cancel reported as a successful wait"
    );
    check(runCtx.followUpCalls === 0 && runCtx.implementCalls === 0, "model ran after uncertain cancel");
    // No cancel cleanup runs for an unsettled cancellation.
    assertNoPublish(runCtx);
    // Ordinary recovery now settles the still-requested cancellation.
    await store.reclaimExpired(2, new Date(baseNow + 1_000), 1_000, ["follow-up"]);
    check(
      (await store.get(runCtx.jobId))?.state === "cancelled",
      "expired cancel-requested row did not settle on reclaim"
    );
  });
}

export async function lostLeaseWinsOnRateLimit(store: ReviewJobStore): Promise<void> {
  const baseNow = Date.now() + 60_000;
  let jobId = 0;
  const ctx = await makeContext(store, {
    mode: "repo-limit",
    baseNow,
    onLimit: async () => {
      const current = await store.get(jobId);
      if (current?.leasedBy) await store.expireLease(jobId, current.leasedBy, new Date(baseNow - 1_000));
    },
  });
  jobId = ctx.jobId;
  await withRunDirs(ctx, async (runCtx) => {
    const result = await runJob(runCtx);
    check(result.exitCode === 0, `unexpected exit ${result.exitCode}: ${result.reason}`);
    const row = await store.get(runCtx.jobId);
    check(row?.state === "leased" && row?.leasedBy == null, "lost lease was re-acquired or marked");
    check(!isGithubRateLimitWaitMarker(row?.error), "lost-lease row kept a wait marker");
    check(
      !runCtx.lines.some((line) => line.includes("github-rate-limit-wait")),
      "lost lease reported as a successful wait"
    );
    check(runCtx.followUpCalls === 0 && runCtx.implementCalls === 0, "model ran after lease loss");
    assertNoPublish(runCtx);
  });
}

export async function refusedDeferLeavesLeaseForRecovery(store: ReviewJobStore): Promise<void> {
  const baseNow = Date.now() + 60_000;
  const ctx = await makeContext(store, { mode: "repo-limit", baseNow });
  const refusing = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "requeueInfra") return async () => false;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ReviewJobStore;
  await withRunDirs(ctx, async (runCtx) => {
    const result = await runJob(runCtx, refusing);
    check(result.exitCode === 0, `unexpected exit ${result.exitCode}: ${result.reason}`);
    const row = await store.get(runCtx.jobId);
    check(row?.state === "leased", `expected leased for recovery, got ${row?.state}`);
    check(row?.leasedBy == null, "refused defer kept the lease owner");
    check(row?.leasedUntil != null && row.leasedUntil < baseNow, "lease was not expired for recovery");
    check(!isGithubRateLimitWaitMarker(row?.error), "refused defer wrote a wait marker");
    check(
      !runCtx.lines.some((line) => line.includes("github-rate-limit-wait")),
      "refused defer reported as a successful wait"
    );
    check(runCtx.followUpCalls === 0 && runCtx.implementCalls === 0, "model ran after refused defer");
    assertNoPublish(runCtx);
    const all = await store.listRowsForNumber(OWNER, REPO, ISSUE, 10);
    check(all.length === 1, `replacement row created: ${all.length}`);
    const reclaimed = await store.reclaimExpired(2, new Date(baseNow + 1_000), 1_000, ["follow-up"]);
    check(reclaimed.requeued.length === 1, "normal lease recovery did not requeue the row");
  });
}

export async function ambiguousDeferRereadConfirmsWait(store: ReviewJobStore): Promise<void> {
  const baseNow = Date.now() + 60_000;
  const ctx = await makeContext(store, { mode: "repo-limit", baseNow });
  const lostAck = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "requeueInfra") {
        const real = target.requeueInfra.bind(target) as (
          ...args: Parameters<ReviewJobStore["requeueInfra"]>
        ) => Promise<boolean>;
        return async (...args: Parameters<ReviewJobStore["requeueInfra"]>) => {
          await real(...args);
          throw new Error("ack lost");
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ReviewJobStore;
  await withRunDirs(ctx, async (runCtx) => {
    const result = await runJob(runCtx, lostAck);
    check(result.exitCode === 0, `unexpected exit ${result.exitCode}: ${result.reason}`);
    const row = await store.get(runCtx.jobId);
    assertWaitingRow(row, 1, baseNow);
    check(
      runCtx.lines.some((line) => line.includes("github-rate-limit-wait")),
      "ambiguous defer did not confirm the landed wait on re-read"
    );
    check(runCtx.followUpCalls === 0 && runCtx.implementCalls === 0, "model ran while waiting");
    assertNoPublish(runCtx);
  });
}

export async function exhaustionSettlesTerminalOnSameRow(store: ReviewJobStore): Promise<void> {
  const baseNow = Date.now() + 60_000;
  const ctx = await makeContext(store, { mode: "repo-limit", baseNow });
  await withRunDirs(ctx, async (runCtx) => {
    const leased = await store.lease("exhaust-setup", 60_000, new Date(baseNow - 10_000), ["follow-up"]);
    check(leased?.id === runCtx.jobId, "setup lease failed");
    const prev = encodeGithubRateLimitMarker(23, baseNow - 60_000, baseNow - 30_000);
    const requeued = await store.requeueInfra(runCtx.jobId, "exhaust-setup", 0, prev, new Date(baseNow - 1_000));
    check(requeued, "setup requeue failed");

    const result = await runJob(runCtx);
    check(result.exitCode === 0, `unexpected exit ${result.exitCode}: ${result.reason}`);
    const row = await store.get(runCtx.jobId);
    check(row?.state === "skipped", `expected skipped, got ${row?.state}`);
    check(row?.resultReason === GITHUB_RATE_LIMIT_EXHAUSTED_REASON, `unexpected reason: ${row?.resultReason}`);
    check(row?.attempt === 0, `attempt changed: ${row?.attempt}`);
    check(row?.leasedBy == null, "exhausted row kept its lease");
    check(runCtx.followUpCalls === 0 && runCtx.implementCalls === 0, "model ran on exhaustion");
    assertNoPublish(runCtx);
    const all = await store.listRowsForNumber(OWNER, REPO, ISSUE, 10);
    check(all.length === 1, `replacement row created: ${all.length}`);
    const sit = await store.sits.get(OWNER, REPO, ISSUE);
    check(sit != null, "exhaustion left no sit for the board");
  });
}

export async function exhaustionCancelRunsWorkerCleanup(store: ReviewJobStore): Promise<void> {
  const baseNow = Date.now() + 60_000;
  const ctx = await makeContext(store, {
    mode: "repo-limit",
    baseNow,
    onLimit: async () => {
      await store.cancelQueuedForIssue(OWNER, REPO, ISSUE);
    },
  });
  await withRunDirs(ctx, async (runCtx) => {
    const leased = await store.lease("exhaust-cancel-setup", 60_000, new Date(baseNow - 10_000), ["follow-up"]);
    check(leased?.id === runCtx.jobId, "setup lease failed");
    const prev = encodeGithubRateLimitMarker(23, baseNow - 60_000, baseNow - 30_000);
    const requeued = await store.requeueInfra(runCtx.jobId, "exhaust-cancel-setup", 0, prev, new Date(baseNow - 1_000));
    check(requeued, "setup requeue failed");

    await markSuggestionHoldConsumed(
      runCtx.store.skipLatches,
      { owner: OWNER, repo: REPO, issueNumber: ISSUE },
      HEAD,
      2
    );
    const result = await runJob(runCtx);
    check(result.exitCode === 0, `unexpected exit ${result.exitCode}: ${result.reason}`);
    const row = await store.get(runCtx.jobId);
    check(row?.state === "cancelled", `expected cancelled, got ${row?.state}`);
    check(row?.leasedBy == null, "cancelled row kept its lease");
    check(runCtx.followUpCalls === 0 && runCtx.implementCalls === 0, "model ran for cancelled row");
    // The exhaustion-path cancellation owes the same cleanup as the
    // requeue-path one: `stopped` posted and the held status resolved.
    assertStoppedPosted(runCtx);
    assertHeldResolved(runCtx);
    check(runCtx.api.callsTo("createPullReview").length === 0, "review published for cancelled row");
  });
}

export async function cleanMissingAliasFallbackRuns(store: ReviewJobStore): Promise<void> {
  const baseNow = Date.now() + 60_000;
  const ctx = await makeContext(store, { mode: "alias-fallback", baseNow, aliasContent: true });
  await withRunDirs(ctx, async (runCtx) => {
    const result = await runJob(runCtx);
    check(result.exitCode === 0, `unexpected exit ${result.exitCode}: ${result.reason}`);
    check(runCtx.followUpCalls === 1, `expected one follow-up pass, got ${runCtx.followUpCalls}`);
    check(
      (runCtx.followupIgnoreAtDispatch ?? []).includes("owner-ignore"),
      `alias owner list did not reach dispatch: ${JSON.stringify(runCtx.followupIgnoreAtDispatch)}`
    );
    check(runCtx.state.limitedCalls === 0, "clean fallback hit a rate limit");
    check(
      runCtx.state.ownerReads.includes("getRepo:.jumi") && runCtx.state.ownerReads.includes("getRepo:jumi-config"),
      `alias was not consulted: ${runCtx.state.ownerReads.join(",")}`
    );
    const row = await store.get(runCtx.jobId);
    check(row?.state === "skipped" && row?.resultReason === "no-changes", `unexpected row ${row?.state}`);
    check(!isGithubRateLimitWaitMarker(row?.error), "clean fallback wrote a wait marker");
  });
}
