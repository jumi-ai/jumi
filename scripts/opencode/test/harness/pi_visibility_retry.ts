import { join } from "node:path";
import { claimFilePath, readClaim, writeClaim } from "../../src/claim.ts";
import { FORGE_CAPABILITIES } from "../../src/forge_capabilities.ts";
import { forgeRequestError } from "../../src/forge_errors.ts";
import { makeForgeApi } from "../../src/forge_fake.ts";
import { attachGithubPrReadEvidence, GITHUB_PR_READ_EXHAUSTED_REASON } from "../../src/github_pr_read.ts";
import {
  attachGithubRateLimitInfo,
  encodeGithubRateLimitMarker,
  githubRateLimitInfoFromParts,
  isGithubRateLimitWaitMarker,
} from "../../src/github_rate_limit.ts";
import { isVisibilityWaitMarker } from "../../src/github_visibility.ts";
import { isGithubPrReadInfraMarker, isInfraRetryMarker, parseInfraMarker } from "../../src/infra.ts";
import { runOneShotJob } from "../../src/job.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../../src/pi_opencode_go.ts";
import type { PiProfileCatalog } from "../../src/pi_profiles.ts";
import type { PiDeployment } from "../../src/pi_runtime.ts";
import type { CheckPayload } from "../../src/ports.ts";
import {
  MarkCancelledRefusedError,
  MarkPublishedRefusedError,
  type ReviewJobRecord,
  type ReviewJobStore,
} from "../../src/review_jobs.ts";
import { reclaimExpiredJobs } from "../../src/server.ts";
import { markSuggestionHoldConsumed } from "../../src/suggestion_hold.ts";
import { makeConfig, makeFile, makeIssueJob, makeJob, makeWorkerConfig } from "../fixtures.ts";
import { withEnv } from "./env.ts";
import { type LoopbackStep, makeLoopback } from "./loopback.ts";
import { withTempDirs } from "./temp.ts";

const GO_ENDPOINT = "https://opencode.ai/zen/go/v1";
const OWNER = "kirmanak";
const REPO = "demo";
const PR = 7;
const ISSUE = 12;
const HEAD = "headsha";
const BOT = "jumi";

function goCatalog(): PiProfileCatalog {
  return {
    "pi-go-spark": {
      provider: PI_GO_PROVIDER_ID,
      model: PI_GO_MODEL_ID,
      effort: "high",
      endpoint: GO_ENDPOINT,
      fundingPool: "go-pool",
      payer: "go-subscription",
      credentialRef: "env:EXAMPLE_GO_KEY",
      scopes: ["public"],
      sku: "contributor",
    },
  };
}

function piDeployment(): PiDeployment {
  return { mode: "pi", catalog: goCatalog(), allowlist: ["pi-go-spark"] };
}

function privateCapableDeployment(): PiDeployment {
  return {
    mode: "pi",
    catalog: {
      ...goCatalog(),
      "pi-sol-private": {
        provider: "openai",
        model: "gpt-6.2-sol",
        effort: "high",
        endpoint: "https://api.openai.com/v1",
        fundingPool: "chatgpt-plan-pool",
        payer: "chatgpt-plan",
        credentialRef: "env:EXAMPLE_CHATGPT_OSS_CREDENTIAL",
        scopes: ["public", "private"],
      },
    },
    allowlist: ["pi-sol-private"],
  };
}

let loopbackSeq = 0;

function forgeError(status: number, body: string, url = `https://api.github.com/repos/${OWNER}/${REPO}`): Error {
  return forgeRequestError({ service: "GitHub API", method: "GET", url, status, body, secrets: [] });
}

function plain403(): Error {
  const body = "Resource not accessible by integration";
  return attachGithubRateLimitInfo(
    forgeError(403, body),
    githubRateLimitInfoFromParts({ status: 403, headers: {}, body })
  );
}

function primary403(nowMs: number, resetAtMs: number): Error {
  const headers = { remaining: "0", reset: String(Math.floor(resetAtMs / 1000)) };
  return attachGithubRateLimitInfo(
    forgeError(403, "API rate limit exceeded"),
    githubRateLimitInfoFromParts({ status: 403, headers, body: "API rate limit exceeded", nowMs })
  );
}

function secondary429(nowMs: number, retryAfterSec: number): Error {
  const headers = { retryAfter: String(retryAfterSec) };
  return attachGithubRateLimitInfo(
    forgeError(429, "secondary rate limit", `https://api.github.com/repos/${OWNER}/${REPO}/pulls/${PR}`),
    githubRateLimitInfoFromParts({ status: 429, headers, body: "", nowMs })
  );
}

type RepoResult = { kind: "value"; value: unknown } | { kind: "throw"; error: unknown };

function publicRepo() {
  return {
    name: REPO,
    full_name: `${OWNER}/${REPO}`,
    html_url: `https://github.com/${OWNER}/${REPO}`,
    clone_url: `https://github.com/${OWNER}/${REPO}.git`,
    default_branch: "main",
    owner: { login: OWNER },
    private: false,
    visibility: "public",
  };
}

function privateRepo() {
  return { ...publicRepo(), private: true, visibility: "private" };
}

function internalRepo() {
  return { ...publicRepo(), private: false, visibility: "internal" };
}

function openPr(overrides: Record<string, unknown> = {}) {
  return {
    number: PR,
    title: "Fix the thing",
    body: `Fixes #${ISSUE}`,
    state: "open",
    html_url: `https://github.com/${OWNER}/${REPO}/pull/${PR}`,
    user: { login: BOT },
    head: {
      ref: `jumi/issue-${ISSUE}-fix`,
      sha: HEAD,
      repo: { full_name: `${OWNER}/${REPO}`, clone_url: `https://github.com/${OWNER}/${REPO}.git` },
    },
    base: { ref: "main", sha: "basesha" },
    merged: false,
    merged_at: null,
    draft: false,
    labels: [{ name: "jumi" }],
    created_at: "2026-05-23T00:00:00Z",
    updated_at: "2026-05-23T00:00:00Z",
    ...overrides,
  };
}

interface FakeState {
  repoResults: RepoResult[];
  repoReads: number;
  repoSawUnreadable: boolean;
  readsAfterUnknown: number;
  unknownSeen: boolean;
  pr: ReturnType<typeof openPr>;
  issue: { state: string; labels: Array<{ name: string }> };
  getIssueError: unknown;
  comments: Array<{ id: number; body: string; user: { login: string }; created_at: string; updated_at: string }>;
  statuses: Array<{ state: string; description?: string }>;
  reviews: unknown[];
  nowMs: () => number;
  onRepoRead?: () => Promise<void> | void;
  onPrRead?: () => Promise<void> | void;
  onIssueRead?: () => Promise<void> | void;
  /** Fires on the owner-settings read that is about to hit the limit. */
  onOwnerRepoLimitRead?: () => Promise<void> | void;
  ownerRepoError?: unknown;
  ownerRepoErrorAtRead?: number;
  ownerRepoReads: number;
  ownerRepoErrorThrows: number;
  onOwnerRepoRead?: (repo: string) => void;
  commentsError?: unknown;
  createIssueCommentError?: unknown;
  commitStatuses?: Array<{
    id: number;
    context: string;
    status: "pending" | "success" | "failure";
    description?: string;
  }>;
  commitStatusesError?: unknown;
  createCommitStatusError?: unknown;
  pruneComments?: boolean;
  prError?: unknown;
  prReads: number;
}

function defaultState(nowMs: () => number): FakeState {
  return {
    repoResults: [{ kind: "value", value: publicRepo() }],
    repoReads: 0,
    ownerRepoReads: 0,
    ownerRepoErrorThrows: 0,
    repoSawUnreadable: false,
    readsAfterUnknown: 0,
    unknownSeen: false,
    pr: openPr(),
    issue: { state: "open", labels: [{ name: "jumi" }] },
    getIssueError: undefined,
    comments: [
      {
        id: 101,
        body: "please fix the typo in app.txt",
        user: { login: "alice" },
        created_at: "",
        updated_at: "",
      },
    ],
    statuses: [],
    reviews: [],
    nowMs,
    prError: undefined,
    prReads: 0,
  };
}

function nextRepoResult(state: FakeState): RepoResult {
  const next = state.repoResults.length > 1 ? state.repoResults.shift()! : state.repoResults[0]!;
  return next;
}

type HarnessForge = "github" | "gitea";

function makeGitHubFake(state: FakeState, forge: HarnessForge = "github") {
  return makeForgeApi({
    capabilities: FORGE_CAPABILITIES[forge],
    getPRFiles: async () => [makeFile({ filename: "src/demo.ts" })],
    listCommitStatuses: async () => {
      if (state.commitStatusesError !== undefined) throw state.commitStatusesError;
      return state.commitStatuses ?? [{ id: 1, context: "build", status: "success" as const }];
    },
    createIssueComment: async (...args: unknown[]) => {
      if (state.createIssueCommentError !== undefined) throw state.createIssueCommentError;
      return { id: 999, body: String(args[3] ?? ""), user: { login: BOT }, created_at: "", updated_at: "" };
    },
    listCheckRuns: async () => [],
    listActionJobs: async () => [],
    listIssueComments: async () => {
      if (state.commentsError !== undefined) throw state.commentsError;
      return state.comments;
    },
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
    listOpenPulls: async () => [],
    findStickyIssueComment: async () => undefined,
    getIssue: async () => {
      await state.onIssueRead?.();
      if (state.getIssueError !== undefined) throw state.getIssueError;
      return { number: ISSUE, title: "Fix the thing", body: "", state: state.issue.state, labels: state.issue.labels };
    },
    getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
    getRepo: async (owner: string, repo: string) => {
      if (repo !== REPO) {
        state.ownerRepoReads++;
        state.onOwnerRepoRead?.(repo);
        if (
          state.ownerRepoError !== undefined &&
          (state.ownerRepoErrorAtRead === undefined || state.ownerRepoReads >= state.ownerRepoErrorAtRead)
        ) {
          state.ownerRepoErrorThrows++;
          await state.onOwnerRepoLimitRead?.();
          throw state.ownerRepoError;
        }
        return {
          name: repo,
          full_name: `${owner}/${repo}`,
          html_url: `https://github.com/${owner}/${repo}`,
          clone_url: `https://github.com/${owner}/${repo}.git`,
          default_branch: "main",
          owner: { login: owner },
          private: false,
          visibility: "public",
        };
      }
      state.repoReads++;
      if (state.repoSawUnreadable) state.readsAfterUnknown++;
      await state.onRepoRead?.();
      const next = nextRepoResult(state);
      if (next.kind === "throw") {
        state.repoSawUnreadable = true;
        throw next.error;
      }
      if (next.value === undefined || next.value === null) state.repoSawUnreadable = true;
      else {
        const rec = next.value as { private?: unknown; visibility?: unknown };
        if (rec.private !== false || (rec.visibility !== undefined && rec.visibility !== "public")) {
          state.repoSawUnreadable = true;
        }
      }
      return next.value as never;
    },
    getRepoFile: async () => ({ found: false }),
    getPR: async () => {
      state.prReads++;
      await state.onPrRead?.();
      if (state.prError !== undefined) throw state.prError;
      return state.pr as never;
    },
    createCommitStatus: async (_o: string, _r: string, _sha: string, payload: CheckPayload) => {
      if (state.createCommitStatusError !== undefined) throw state.createCommitStatusError;
      state.statuses.push({ state: payload.state, description: payload.description });
      return payload;
    },
    createPullReview: async (_o: string, _r: string, _n: number, review: unknown) => {
      state.reviews.push(review);
      return { id: 1 };
    },
  } as never);
}

interface RunContext {
  store: ReviewJobStore;
  api: ReturnType<typeof makeGitHubFake>;
  state: FakeState;
  jobId: number;
  checkout: string;
  workdir: string;
  now: { ms: number };
  sessions: { count: number };
  kind: "review" | "follow-up";
  forge: HarnessForge;
  deployment: PiDeployment;
}

async function seed(store: ReviewJobStore, kind: "review" | "follow-up"): Promise<number> {
  if (kind === "review") {
    await store.enqueue(
      makeJob({ owner: OWNER, repo: REPO, headSha: HEAD, prNumber: PR, delivery: "visibility-review" })
    );
  } else {
    await store.enqueueIssue(
      makeIssueJob({
        delivery: "visibility-followup",
        owner: OWNER,
        repo: REPO,
        issueNumber: ISSUE,
        mode: "follow-up",
        prNumber: PR,
        headSha: HEAD,
        title: "Fix the thing",
        body: "Fixes #12",
      } as never)
    );
  }
  const rows = await store.listInflight(20);
  const row = rows.find((item) => item.owner === OWNER && item.repo === REPO && item.kind === kind);
  if (!row) throw new Error("seeded row missing");
  return row.id;
}

async function makeContext(
  store: ReviewJobStore,
  opts: {
    kind: "review" | "follow-up";
    baseNow: number;
    repoResults?: RepoResult[];
    onRepoRead?: () => Promise<void> | void;
    onPrRead?: () => Promise<void> | void;
    onIssueRead?: () => Promise<void> | void;
    forge?: HarnessForge;
    deployment?: PiDeployment;
    prError?: unknown;
  }
): Promise<RunContext> {
  const jobId = await seed(store, opts.kind);
  const now = { ms: opts.baseNow };
  const state = defaultState(() => now.ms);
  if (opts.repoResults) state.repoResults = opts.repoResults;
  if (opts.onRepoRead) state.onRepoRead = opts.onRepoRead;
  if (opts.onPrRead) state.onPrRead = opts.onPrRead;
  if (opts.onIssueRead) state.onIssueRead = opts.onIssueRead;
  if (opts.prError !== undefined) state.prError = opts.prError;
  const forge = opts.forge ?? "github";
  const api = makeGitHubFake(state, forge);
  return {
    store,
    api,
    state,
    jobId,
    checkout: "",
    workdir: "",
    now,
    sessions: { count: 0 },
    kind: opts.kind,
    forge,
    deployment: opts.deployment ?? piDeployment(),
  };
}

async function runJob(ctx: RunContext, store: ReviewJobStore = ctx.store, jobId: number = ctx.jobId) {
  const sessionDepsFor = async () => {
    ctx.sessions.count++;
    const steps: LoopbackStep[] =
      ctx.kind === "review"
        ? [{ tool: "jumi_set_verdict", args: { state: "success" } }]
        : [{ tool: "jumi_no_changes", args: { reason: "done" } }];
    const { runtime, model } = await makeLoopback(`jumi-pi-visibility-loopback-${++loopbackSeq}`, steps);
    return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
  };
  return runOneShotJob({
    store,
    jobId,
    engineConfig: makeConfig({
      workdir: ctx.workdir,
      home: ctx.workdir,
      forge: ctx.forge,
      harnessMode: "pi",
      opencodeWellKnownUrl: "disabled",
    }),
    workerConfig: makeWorkerConfig({
      workdir: ctx.workdir,
      home: ctx.workdir,
      forge: ctx.forge,
      harnessMode: "pi",
      opencodeWellKnownUrl: "disabled",
    }),
    api: ctx.api as never,
    engineExtras: {
      now: () => ctx.now.ms,
      piDeployment: ctx.deployment,
      piSeams: {
        sandboxAvailable: true,
        workdirForReview: ctx.checkout,
        sessionDepsFor,
      },
    },
    workerExtras: {
      now: () => ctx.now.ms,
      piDeployment: ctx.deployment,
      piSeams: {
        sandboxAvailable: true,
        workdirForWorker: ctx.workdir,
        skipPush: true,
        sessionDepsFor,
      },
    },
  });
}

async function withRunDirs<T>(ctx: Omit<RunContext, "checkout" | "workdir">, run: (ctx: RunContext) => Promise<T>) {
  return withTempDirs(["jumi-pi-visibility-"], async (workdir) => {
    const checkout = join(workdir, "checkout");
    await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
    return run({ ...ctx, workdir, checkout });
  });
}

function assertWaiting(row: ReviewJobRecord | undefined, expectedMs: number, nowMs: number) {
  if (!row) throw new Error("row missing");
  if (row.state !== "queued") throw new Error(`expected queued, got ${row.state}`);
  if (!isVisibilityWaitMarker(row.error)) throw new Error(`expected visibility marker, got ${row.error}`);
  if (row.leasedUntil == null) throw new Error("expected a due time");
  const wait = row.leasedUntil - nowMs;
  if (Math.abs(wait - expectedMs) > 5_000) {
    throw new Error(`expected wait ~${expectedMs}ms, got ${wait}ms (${row.error})`);
  }
  if (row.attempt !== 0) throw new Error(`expected attempt 0, got ${row.attempt}`);
  if (row.resultMarkdown != null || row.resultReason != null) throw new Error("unexpected saved result");
}

async function advanceToDue(ctx: RunContext) {
  const row = await ctx.store.get(ctx.jobId);
  if (row?.leasedUntil == null) throw new Error("no due time to advance to");
  ctx.now.ms = row.leasedUntil;
}

function sessionCount(ctx: RunContext): number {
  return ctx.sessions.count;
}

export async function reviewUnknownDefersThenPublicContinuation(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      repoResults: [{ kind: "value", value: { private: false, visibility: "bogus" } }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`unexpected exit ${first.exitCode}: ${first.reason}`);
      const queued = await store.get(runCtx.jobId);
      assertWaiting(queued, 60_000, baseNow);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran while visibility unknown");
      if (runCtx.state.statuses.length !== 0) throw new Error("status posted while visibility unknown");
      if (runCtx.api.callsTo("createPullReview").length !== 0) throw new Error("review posted while unknown");
      const readsAfterFirst = runCtx.state.repoReads;

      const early = await runJob(runCtx);
      if (early.exitCode !== 0) throw new Error(`early exit ${early.exitCode}`);
      if (runCtx.state.repoReads !== readsAfterFirst) throw new Error("repo read happened inside wait window");
      if ((await store.get(runCtx.jobId))?.state !== "queued") throw new Error("row left queued inside wait");

      // Same-head pending CI + CI completion wakes must not shorten or reset the wait.
      const pending = await store.enqueue(
        makeJob({ owner: OWNER, repo: REPO, headSha: HEAD, prNumber: PR, delivery: "ci-pending" }),
        { waitUntilMs: baseNow + 24 * 60 * 60 * 1000, waitMarker: "ci-wait-pending:1", nowMs: baseNow }
      );
      if (pending.queued) throw new Error("pending enqueue created a row");
      const completed = await store.enqueue(
        makeJob({ owner: OWNER, repo: REPO, headSha: HEAD, prNumber: PR, delivery: "ci-complete" })
      );
      if (completed.queued) throw new Error("CI completion created a row");
      const afterWake = await store.get(runCtx.jobId);
      if (afterWake?.error !== queued?.error || afterWake?.leasedUntil !== queued?.leasedUntil) {
        throw new Error("same-head wakes changed the visibility wait");
      }

      await advanceToDue(runCtx);
      runCtx.state.repoResults = [{ kind: "value", value: publicRepo() }];
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`due exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "succeeded") throw new Error(`expected succeeded, got ${row?.state} ${row?.error ?? ""}`);
      if (row?.attempt !== 0) throw new Error(`attempt changed: ${row?.attempt}`);
      if (sessionCount(runCtx) !== 1) throw new Error(`expected one continuation, got ${sessionCount(runCtx)}`);
      if (runCtx.api.callsTo("createPullReview").length === 0) throw new Error("review was not posted");
    });
  });
}

export async function reviewNetworkFailureRetriesThenExhausts(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      repoResults: [{ kind: "throw", error: new Error("network down") }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const waits = [60_000, 120_000, 300_000];
      for (const expected of waits) {
        const result = await runJob(runCtx);
        if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}: ${result.reason}`);
        const row = await store.get(runCtx.jobId);
        assertWaiting(row, expected, runCtx.now.ms);
        await advanceToDue(runCtx);
      }
      const fourth = await runJob(runCtx);
      if (fourth.exitCode !== 0) throw new Error(`exhaust exit ${fourth.exitCode}: ${fourth.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "skipped") throw new Error(`expected skipped on exhaustion, got ${row?.state}`);
      const reason = row?.error ?? row?.resultReason ?? "";
      if (!reason.includes("unreadable") || !reason.includes("4 failed reads")) {
        throw new Error(`unexpected exhaustion reason: ${reason}`);
      }
      if (row?.piOutcome !== "denied") throw new Error(`expected denied stamp, got ${row?.piOutcome}`);
      if (row?.attempt !== 0) throw new Error(`attempt changed: ${row?.attempt}`);
      if (isVisibilityWaitMarker(row?.error)) throw new Error("exhausted row kept a wait marker");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on exhaustion");
    });
  });
}

export async function reviewPlain403IsUnknownNotRateLimit(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      repoResults: [{ kind: "throw", error: plain403() }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`exit ${first.exitCode}: ${first.reason}`);
      const row = await store.get(runCtx.jobId);
      assertWaiting(row, 60_000, baseNow);
      if (!String(row?.error).startsWith("visibility-wait:")) {
        throw new Error(`plain 403 used rate-limit accounting: ${row?.error}`);
      }
      if (String(row?.error).includes("rate-limit")) throw new Error("plain 403 marked as rate limit");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran while unknown");
    });
  });
}

export async function reviewPrimaryAndSecondaryLimitsUseRateLimitWait(
  store: ReviewJobStore,
  variant: "primary" | "secondary"
): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const resetAt = baseNow + 120_000;
    const error = variant === "primary" ? primary403(baseNow, resetAt) : secondary429(baseNow, 90);
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      repoResults: [{ kind: "throw", error }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`${variant} exit ${first.exitCode}: ${first.reason}`);
      const row = await store.get(runCtx.jobId);
      if (!row || !isGithubRateLimitWaitMarker(row.error) || !isVisibilityWaitMarker(row.error)) {
        throw new Error(`${variant} did not use the rate-limit marker: ${row?.error}`);
      }
      const expected = (variant === "primary" ? 120_000 : 90_000) - 2_000;
      if (row.leasedUntil == null || row.leasedUntil - baseNow < expected) {
        throw new Error(`${variant} ignored Retry-After/reset: ${row.leasedUntil}`);
      }
      if (row.attempt !== 0) throw new Error(`${variant} changed attempt`);
      if (sessionCount(runCtx) !== 0) throw new Error(`${variant} ran inference`);
      await advanceToDue(runCtx);
      runCtx.state.repoResults = [{ kind: "value", value: publicRepo() }];
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`${variant} due exit ${due.exitCode}`);
      const after = await store.get(runCtx.jobId);
      if (after?.state !== "succeeded") throw new Error(`${variant} due did not continue: ${after?.state}`);
      if (sessionCount(runCtx) !== 1) throw new Error(`${variant} expected one continuation`);
    });
  });
}

export async function visibilityExhaustPreservesPersistedReviewResult(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      repoResults: [{ kind: "throw", error: primary403(baseNow, baseNow + 120_000) }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      for (let attempt = 0; attempt < 23; attempt++) {
        runCtx.state.repoResults = [{ kind: "throw", error: primary403(runCtx.now.ms, runCtx.now.ms + 120_000) }];
        const result = await runJob(runCtx);
        if (result.exitCode !== 0) throw new Error(`wait ${attempt + 1} exit ${result.exitCode}: ${result.reason}`);
        const row = await store.get(runCtx.jobId);
        if (row?.state !== "queued" || !isGithubRateLimitWaitMarker(row.error)) {
          throw new Error(`wait ${attempt + 1} did not use the rate-limit marker: ${row?.state} ${row?.error ?? ""}`);
        }
        if (row.attempt !== 0) throw new Error("attempt changed during visibility rate-limit waits");
        await advanceToDue(runCtx);
      }
      runCtx.state.repoResults = [{ kind: "value", value: publicRepo() }];
      runCtx.state.createCommitStatusError = primary403(runCtx.now.ms, runCtx.now.ms + 60_000);
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`publish-limit exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      if (!row) throw new Error("row missing after persisted-result visibility limit");
      if (row.resultMarkdown == null || row.resultMarkdown.trim() === "") {
        throw new Error(`persisted review result was overwritten: markdown=${row.resultMarkdown} error=${row.error}`);
      }
      if (row.error != null) throw new Error(`persisted result row kept an error: ${row.error}`);
      if (row.state !== "leased") throw new Error(`expected lease recovery, got ${row.state}`);
      if (row.leasedBy != null) throw new Error("expired lease kept its owner");
      if (row.leasedUntil == null || row.leasedUntil >= runCtx.now.ms) {
        throw new Error("persisted result lease was not expired for normal reclaim");
      }
      if (row.attempt !== 0) throw new Error(`attempt changed on publish limit: ${row.attempt}`);
      if (sessionCount(runCtx) !== 1) throw new Error(`expected one inference, got ${sessionCount(runCtx)}`);
      const reclaimed = await store.reclaimExpired(1, new Date(runCtx.now.ms + 1_000), 1_000, ["review"] as never);
      if (!reclaimed.publish.some((item) => item.id === runCtx.jobId)) {
        throw new Error("normal reclaim did not select the persisted review for publication");
      }
    });
  });
}

export async function reviewRateLimitsExhaustAt24(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      repoResults: [{ kind: "throw", error: primary403(baseNow, baseNow + 120_000) }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      for (let attempt = 0; attempt < 24; attempt++) {
        const result = await runJob(runCtx);
        if (result.exitCode !== 0) throw new Error(`attempt ${attempt + 1} exit ${result.exitCode}`);
        const row = await store.get(runCtx.jobId);
        if (attempt < 23) {
          if (row?.state !== "queued" || !isGithubRateLimitWaitMarker(row.error)) {
            throw new Error(`attempt ${attempt + 1} did not wait: ${row?.state} ${row?.error ?? ""}`);
          }
          if (row.attempt !== 0) throw new Error("attempt counter changed during rate-limit waits");
          await advanceToDue(runCtx);
        } else {
          if (row?.state !== "skipped") throw new Error(`expected skipped on cap, got ${row?.state}`);
          const reason = row?.error ?? row?.resultReason ?? "";
          if (!reason.includes("unreadable") || !reason.includes("GitHub rate limit wait exhausted")) {
            throw new Error(`unexpected combined cap reason: ${reason}`);
          }
          if (row?.attempt !== 0) throw new Error("attempt counter changed on cap");
          if (row?.piOutcome !== "denied") throw new Error("missing denied stamp on cap");
        }
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran during rate-limit waits");
    });
  });
}

export async function reviewPrivateAndInternalKeepPrivatePolicy(
  store: ReviewJobStore,
  variant: "private" | "internal"
): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      repoResults: [{ kind: "value", value: variant === "private" ? privateRepo() : internalRepo() }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx);
      if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "skipped") throw new Error(`expected skipped private refusal, got ${row?.state}`);
      if (!(row?.error ?? "").includes("private")) throw new Error(`unexpected private refusal: ${row?.error}`);
      if (isVisibilityWaitMarker(row?.error)) throw new Error("private repo deferred");
      if (row?.attempt !== 0) throw new Error("private refusal changed attempt");
      if (sessionCount(runCtx) !== 0) throw new Error("private refusal ran inference");
    });
  });
}

export async function reviewStaleAndClosedSettleWithoutInference(
  store: ReviewJobStore,
  caseName: "closed" | "merged" | "merged_at" | "head"
): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const pr =
      caseName === "closed"
        ? openPr({ state: "closed" })
        : caseName === "merged"
          ? openPr({ merged: true })
          : caseName === "merged_at"
            ? openPr({ merged_at: "2026-06-01T00:00:00Z" })
            : openPr({ head: { ...openPr().head, sha: "othersha" } });
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      repoResults: [{ kind: "value", value: { private: false, visibility: "bogus" } }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`${caseName} first exit ${first.exitCode}`);
      await advanceToDue(runCtx);
      runCtx.state.pr = pr;
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`${caseName} due exit ${due.exitCode}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "skipped") throw new Error(`${caseName}: expected skipped, got ${row?.state}`);
      if (isVisibilityWaitMarker(row?.error)) throw new Error(`${caseName}: terminal row kept a wait marker`);
      if (sessionCount(runCtx) !== 0) throw new Error(`${caseName}: inference ran`);
      if (runCtx.state.statuses.length !== 0) throw new Error(`${caseName}: status posted`);
    });
  });
}

export async function reviewCancellationDuringRead(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    let cancelFirst = true;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      repoResults: [{ kind: "throw", error: new Error("network down") }],
      onRepoRead: async () => {
        if (!cancelFirst) return;
        cancelFirst = false;
        await store.cancelQueuedForPull(OWNER, REPO, PR);
      },
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`exit ${first.exitCode}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "cancelled") throw new Error(`expected cancelled, got ${row?.state}`);
      if (row?.cancelRequested) throw new Error("cancel flag stayed set");
      if (isVisibilityWaitMarker(row?.error)) throw new Error("cancelled row kept wait marker");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran");
    });
  });
}

export async function reviewDueCancellationStops(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      repoResults: [{ kind: "value", value: { private: false, visibility: "bogus" } }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}`);
      await advanceToDue(runCtx);
      runCtx.state.repoResults = [{ kind: "value", value: publicRepo() }];
      let once = false;
      runCtx.state.onPrRead = async () => {
        if (once) return;
        once = true;
        await store.cancelQueuedForPull(OWNER, REPO, PR);
      };
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`due exit ${due.exitCode}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "cancelled") throw new Error(`expected cancelled on due, got ${row?.state}`);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on cancelled due");
    });
  });
}

export async function followUpInternalKeepsPrivatePolicy(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "follow-up",
      baseNow,
      repoResults: [{ kind: "value", value: internalRepo() }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const refused = await runJob(runCtx);
      if (refused.exitCode !== 0) throw new Error(`refused exit ${refused.exitCode}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "skipped") throw new Error(`expected skipped internal refusal, got ${row?.state}`);
      if (!(row?.error ?? "").includes("private")) throw new Error(`unexpected internal reason: ${row?.error}`);
      if (sessionCount(runCtx) !== 0) throw new Error("internal refusal ran inference");
    });
  });
}

export async function giteaUnreadableRepoKeepsPrivateFallback(
  store: ReviewJobStore,
  kind: "review" | "follow-up"
): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind,
      baseNow,
      forge: "gitea",
      repoResults: [{ kind: "throw", error: new Error("forge down") }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx);
      if (result.exitCode !== 0) throw new Error(`gitea ${kind} exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "skipped") throw new Error(`gitea ${kind} expected terminal refusal, got ${row?.state}`);
      const reason = row.error ?? row.resultReason ?? "";
      if (!reason.includes("unreadable") || !reason.includes("private")) {
        throw new Error(`gitea ${kind} unexpected refusal reason: ${reason}`);
      }
      if (isVisibilityWaitMarker(row.error)) throw new Error(`gitea ${kind} wrote a visibility wait marker`);
      if (isGithubRateLimitWaitMarker(row.error)) throw new Error(`gitea ${kind} wrote a rate-limit marker`);
      if (sessionCount(runCtx) !== 0) throw new Error(`gitea ${kind} ran inference`);
    });
  });
}

export async function githubAbsentVisibilityFieldAdmitsPublic(
  store: ReviewJobStore,
  kind: "review" | "follow-up"
): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind,
      baseNow,
      repoResults: [{ kind: "value", value: { private: false } }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx);
      if (result.exitCode !== 0) {
        throw new Error(`${kind} absent visibility exit ${result.exitCode}: ${result.reason}`);
      }
      const row = await store.get(runCtx.jobId);
      if (!row) throw new Error(`${kind} absent visibility row missing`);
      const continued =
        kind === "review" ? row.state === "succeeded" : row.state === "skipped" && row.resultReason === "no-changes";
      if (!continued) {
        throw new Error(
          `${kind} absent visibility expected ordinary continuation, got ${row.state} ${row.resultReason ?? ""} ${row.error ?? ""}`
        );
      }
      if (isVisibilityWaitMarker(row.error)) throw new Error(`${kind} absent visibility wrote a wait marker`);
      if (row.attempt !== 0) throw new Error(`${kind} absent visibility changed attempt: ${row.attempt}`);
      if (sessionCount(runCtx) !== 1) {
        throw new Error(`${kind} absent visibility expected one continuation, got ${sessionCount(runCtx)}`);
      }
    });
  });
}

export async function githubNotFoundIsUnknownVisibilityWait(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      repoResults: [{ kind: "throw", error: forgeError(404, "Not Found") }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`404 first exit ${first.exitCode}: ${first.reason}`);
      const queued = await store.get(runCtx.jobId);
      assertWaiting(queued, 60_000, baseNow);
      const marker = String(queued?.error ?? "");
      if (!marker.startsWith("visibility-wait:1:0:") || !marker.endsWith(":read-404")) {
        throw new Error(`404 did not count as the first unknown read: ${marker}`);
      }
      if (isGithubRateLimitWaitMarker(queued?.error)) throw new Error("404 used rate-limit accounting");
      if (sessionCount(runCtx) !== 0) throw new Error("404 ran inference while unknown");
      await advanceToDue(runCtx);
      const second = await runJob(runCtx);
      if (second.exitCode !== 0) throw new Error(`404 second exit ${second.exitCode}: ${second.reason}`);
      const again = await store.get(runCtx.jobId);
      assertWaiting(again, 120_000, runCtx.now.ms);
      const nextMarker = String(again?.error ?? "");
      if (!nextMarker.startsWith("visibility-wait:2:0:") || !nextMarker.endsWith(":read-404")) {
        throw new Error(`404 did not count as the second unknown read: ${nextMarker}`);
      }
      if (sessionCount(runCtx) !== 0) throw new Error("404 second read ran inference");
    });
  });
}

export async function privateCapableRouteStillDefersUnknown(
  store: ReviewJobStore,
  kind: "review" | "follow-up"
): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind,
      baseNow,
      deployment: privateCapableDeployment(),
      repoResults: [{ kind: "throw", error: new Error("network down") }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`${kind} private route first exit ${first.exitCode}: ${first.reason}`);
      const queued = await store.get(runCtx.jobId);
      assertWaiting(queued, 60_000, baseNow);
      if (sessionCount(runCtx) !== 0) {
        throw new Error(`${kind} private route ran inference while visibility was unknown`);
      }
      await advanceToDue(runCtx);
      runCtx.state.repoResults = [{ kind: "value", value: privateRepo() }];
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`${kind} private route due exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      if (!row) throw new Error(`${kind} private route row missing`);
      const continued =
        kind === "review" ? row.state === "succeeded" : row.state === "skipped" && row.resultReason === "no-changes";
      if (!continued) {
        throw new Error(
          `${kind} private route expected ordinary continuation, got ${row.state} ${row.resultReason ?? ""} ${row.error ?? ""}`
        );
      }
      if (row.piProfile !== "pi-sol-private") {
        throw new Error(`${kind} private route not used: ${row.piProfile}`);
      }
      if (row.attempt !== 0) throw new Error(`${kind} private route changed attempt: ${row.attempt}`);
      if (sessionCount(runCtx) !== 1) {
        throw new Error(`${kind} private route expected one continuation, got ${sessionCount(runCtx)}`);
      }
    });
  });
}

export async function followUpUnknownDefersAndPublicContinuation(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "follow-up",
      baseNow,
      repoResults: [{ kind: "throw", error: new Error("network down") }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}: ${first.reason}`);
      const queued = await store.get(runCtx.jobId);
      assertWaiting(queued, 60_000, baseNow);
      if (sessionCount(runCtx) !== 0) throw new Error("follow-up ran inference while unknown");
      await advanceToDue(runCtx);
      runCtx.state.repoResults = [{ kind: "value", value: publicRepo() }];
      runCtx.state.pr = openPr({ labels: [] });
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`due exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state === "queued" || row?.state === "leased") {
        throw new Error(`follow-up stayed pending after public due: ${row?.state} ${row?.error ?? ""}`);
      }
      if (row?.attempt !== 0) throw new Error(`attempt changed: ${row?.attempt}`);
      if (sessionCount(runCtx) !== 1) throw new Error(`expected one continuation, got ${sessionCount(runCtx)}`);
    });
  });
}

export async function followUpRevalidationRequiresPickupAndSameRepo(
  store: ReviewJobStore,
  caseName:
    | "draft missing head repo"
    | "wip missing head repo"
    | "fork"
    | "head"
    | "closed"
    | "not picked"
    | "issue closed"
    | "jumi label closed issue"
    | "foreign body issue"
    | "bot-authored unpicked"
): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const item =
      caseName === "draft missing head repo"
        ? { pr: openPr({ draft: true, head: { ...openPr().head, repo: null } }) }
        : caseName === "wip missing head repo"
          ? { pr: openPr({ title: "WIP: fix", draft: false, head: { ...openPr().head, repo: null } }) }
          : caseName === "fork"
            ? { pr: openPr({ head: { ...openPr().head, repo: { full_name: "other/fork" } } }) }
            : caseName === "head"
              ? { pr: openPr({ head: { ...openPr().head, sha: "othersha" } }) }
              : caseName === "closed"
                ? { pr: openPr({ state: "closed" }) }
                : caseName === "not picked"
                  ? { pr: openPr({ labels: [] }), issue: { state: "open", labels: [] as Array<{ name: string }> } }
                  : caseName === "jumi label closed issue"
                    ? { pr: openPr(), issue: { state: "closed", labels: [{ name: "jumi" }] } }
                    : caseName === "foreign body issue"
                      ? {
                          pr: openPr({
                            labels: [],
                            user: { login: "alice" },
                            head: { ...openPr().head, ref: "feature" },
                          }),
                          issue: { state: "open", labels: [{ name: "jumi" }] },
                        }
                      : caseName === "bot-authored unpicked"
                        ? {
                            pr: openPr({
                              labels: [],
                              user: { login: BOT },
                              head: { ...openPr().head, ref: "feature" },
                              body: "No issue reference",
                            }),
                          }
                        : { pr: openPr({ labels: [] }), issue: { state: "closed", labels: [{ name: "jumi" }] } };
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "follow-up",
      baseNow,
      repoResults: [{ kind: "throw", error: new Error("network down") }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`${caseName} first exit ${first.exitCode}`);
      await advanceToDue(runCtx);
      runCtx.state.pr = item.pr;
      if (item.issue) runCtx.state.issue = item.issue;
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`${caseName} due exit ${due.exitCode}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "skipped") throw new Error(`${caseName}: expected skipped, got ${row?.state}`);
      if (isVisibilityWaitMarker(row?.error)) throw new Error(`${caseName}: terminal row kept a wait marker`);
      if (sessionCount(runCtx) !== 0) throw new Error(`${caseName}: inference ran`);
    });
  });
}

export async function followUpRevalidationMissingWaits(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "follow-up",
      baseNow,
      repoResults: [{ kind: "throw", error: new Error("network down") }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}`);
      await advanceToDue(runCtx);
      runCtx.state.pr = openPr({ labels: [] });
      runCtx.state.issue = { state: "open", labels: [] };
      runCtx.state.getIssueError = new Error("issue network down");
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`due exit ${due.exitCode}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "queued") throw new Error(`expected wait on missing issue, got ${row?.state}`);
      if (!isVisibilityWaitMarker(row?.error)) throw new Error(`expected visibility marker, got ${row?.error}`);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on missing revalidation");
    });
  });
}

export async function failedDeferralRecoversThroughLease(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const refusing = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "requeueInfra") return async () => false;
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ReviewJobStore;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      repoResults: [{ kind: "throw", error: new Error("network down") }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx, refusing);
      if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "leased") throw new Error(`expected leased recovery, got ${row?.state}`);
      if (row?.leasedBy != null) throw new Error("refused defer kept lease owner");
      if (row?.leasedUntil == null || row.leasedUntil >= baseNow) throw new Error("lease was not expired");
      if (isVisibilityWaitMarker(row?.error)) throw new Error("refused defer wrote a marker");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran after refused defer");
      const reclaimed = await store.reclaimExpired(2, new Date(baseNow + 1_000), 1_000, ["review"] as never);
      if (reclaimed.requeued.length !== 1) throw new Error("normal recovery did not requeue");
    });
  });
}

export async function ambiguousSettlementRecoversWithoutOverwrite(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    let ambiguousArmed = false;
    const ambiguous = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "saveResult" && ambiguousArmed) {
          return async (id: number, leasedBy: string, result: never) => {
            await target.saveResult(id, leasedBy, result);
            ambiguousArmed = false;
            throw new Error("write acknowledged after commit");
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ReviewJobStore;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      repoResults: [{ kind: "throw", error: new Error("network down") }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      for (let i = 0; i < 3; i++) {
        const r = await runJob(runCtx, ambiguous);
        if (r.exitCode !== 0) throw new Error(`pre-exhaust exit ${r.exitCode}`);
        await advanceToDue(runCtx);
      }
      ambiguousArmed = true;
      const exhaust = await runJob(runCtx, ambiguous);
      if (exhaust.exitCode !== 0) throw new Error(`exhaust exit ${exhaust.exitCode}: ${exhaust.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "leased") throw new Error(`ambiguous row expected leased for recovery, got ${row?.state}`);
      if (row?.leasedBy != null) throw new Error("ambiguous settlement kept lease owner");
      if (row?.leasedUntil == null || row.leasedUntil >= runCtx.now.ms) {
        throw new Error("ambiguous settlement did not expire lease");
      }
      if (row?.error == null || isVisibilityWaitMarker(row?.error)) {
        throw new Error(`ambiguous committed result was not kept: ${row?.error}`);
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on exhaustion");
    });
  });
}

export async function followUpDuplicateWakePreservesGeneration(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "follow-up",
      baseNow,
      repoResults: [{ kind: "throw", error: new Error("network down") }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}`);
      const queued = await store.get(runCtx.jobId);
      assertWaiting(queued, 60_000, baseNow);
      const beforePayload = queued?.payload ? JSON.stringify(queued.payload) : "";
      const dup = await store.enqueueIssue(
        makeIssueJob({
          delivery: "visibility-followup-dup",
          owner: OWNER,
          repo: REPO,
          issueNumber: ISSUE,
          mode: "follow-up",
          prNumber: PR,
          headSha: HEAD,
          title: "Fix the thing",
          body: "Fixes #12",
        } as never)
      );
      if (dup.queued) throw new Error("duplicate wake created another row");
      const after = await store.get(runCtx.jobId);
      if (after?.error !== queued?.error || after?.leasedUntil !== queued?.leasedUntil) {
        throw new Error("duplicate wake changed visibility wait");
      }
      if ((after?.payload ? JSON.stringify(after.payload) : "") !== beforePayload) {
        throw new Error("duplicate wake changed payload generation");
      }
    });
  });
}

export async function reviewOwnerRateLimitPreservesUnknownBudget(
  store: ReviewJobStore,
  variant: "primary" | "secondary"
): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      repoResults: [{ kind: "value", value: { private: false, visibility: "bogus" } }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`${variant} first exit ${first.exitCode}: ${first.reason}`);
      assertWaiting(await store.get(runCtx.jobId), 60_000, baseNow);
      await advanceToDue(runCtx);
      const dueNow = runCtx.now.ms;
      const resetAt = dueNow + 90_000;
      runCtx.state.repoResults = [{ kind: "value", value: publicRepo() }];
      runCtx.state.ownerRepoError = variant === "primary" ? primary403(dueNow, resetAt) : secondary429(dueNow, 75);
      runCtx.state.ownerRepoErrorAtRead = runCtx.state.ownerRepoReads + 3;
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`${variant} due exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      if (!row || !isGithubRateLimitWaitMarker(row.error) || !isVisibilityWaitMarker(row.error)) {
        throw new Error(`${variant} downgraded visibility marker: ${row?.error}`);
      }
      if (row.attempt !== 0) throw new Error(`${variant} attempt changed`);
      if (sessionCount(runCtx) !== 0) throw new Error(`${variant} ran inference`);
      const wait = (row.leasedUntil ?? 0) - runCtx.now.ms;
      if (wait < (variant === "primary" ? 88_000 : 73_000)) {
        throw new Error(`${variant} lost stated wait: ${wait}`);
      }
      await advanceToDue(runCtx);
      runCtx.state.ownerRepoError = undefined;
      runCtx.state.ownerRepoErrorAtRead = undefined;
      runCtx.state.repoResults = [{ kind: "throw", error: new Error("network down") }];
      const next = await runJob(runCtx);
      if (next.exitCode !== 0) throw new Error(`${variant} next exit ${next.exitCode}: ${next.reason}`);
      const after = await store.get(runCtx.jobId);
      if (!after || !String(after.error ?? "").startsWith("visibility-wait:")) {
        throw new Error(`${variant} expected unknown marker, got ${after?.error}`);
      }
      assertWaiting(after, 120_000, runCtx.now.ms);
      if (sessionCount(runCtx) !== 0) throw new Error(`${variant} ran inference on unknown`);
    });
  });
}

export async function reviewOwnerRateLimitExhaustsVisibly(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      repoResults: [{ kind: "value", value: { private: false, visibility: "bogus" } }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}: ${first.reason}`);
      await advanceToDue(runCtx);
      runCtx.state.repoResults = [{ kind: "value", value: publicRepo() }];
      let terminal: ReviewJobRecord | undefined;
      for (let attempt = 0; attempt < 30; attempt++) {
        const now = runCtx.now.ms;
        runCtx.state.ownerRepoError = primary403(now, now + 60_000);
        runCtx.state.ownerRepoErrorAtRead = runCtx.state.ownerRepoReads + 3;
        const result = await runJob(runCtx);
        if (result.exitCode !== 0) throw new Error(`owner limit ${attempt + 1} exit ${result.exitCode}`);
        const row = await store.get(runCtx.jobId);
        if (row?.state !== "queued") {
          terminal = row;
          break;
        }
        if (row.attempt !== 0) throw new Error("attempt changed during owner limit waits");
        await advanceToDue(runCtx);
      }
      if (!terminal) throw new Error("owner rate limit never exhausted");
      if (terminal.state !== "skipped") throw new Error(`expected skipped exhaustion, got ${terminal.state}`);
      const reason = terminal.error ?? terminal.resultReason ?? "";
      if (!reason.includes("unreadable") || !reason.includes("GitHub rate limit wait exhausted")) {
        throw new Error(`unexpected owner exhaustion reason: ${reason}`);
      }
      if (terminal.attempt !== 0) throw new Error("attempt changed on owner exhaustion");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on owner exhaustion");
    });
  });
}

export async function followUpOwnerRateLimitPreservesUnknownBudget(
  store: ReviewJobStore,
  variant: "primary" | "secondary"
): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "follow-up",
      baseNow,
      repoResults: [{ kind: "throw", error: new Error("network down") }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`${variant} first exit ${first.exitCode}: ${first.reason}`);
      assertWaiting(await store.get(runCtx.jobId), 60_000, baseNow);
      await advanceToDue(runCtx);
      const dueNow = runCtx.now.ms;
      const resetAt = dueNow + 90_000;
      runCtx.state.repoResults = [{ kind: "value", value: publicRepo() }];
      runCtx.state.ownerRepoError = variant === "primary" ? primary403(dueNow, resetAt) : secondary429(dueNow, 75);
      runCtx.state.ownerRepoErrorAtRead = runCtx.state.ownerRepoReads + 3;
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`${variant} due exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      if (!row || !isGithubRateLimitWaitMarker(row.error) || !isVisibilityWaitMarker(row.error)) {
        throw new Error(`${variant} preflight limit downgraded visibility marker: ${row?.error}`);
      }
      if (row.attempt !== 0) throw new Error(`${variant} preflight limit changed attempt`);
      if (sessionCount(runCtx) !== 0) throw new Error(`${variant} preflight limit ran inference`);
      const wait = (row.leasedUntil ?? 0) - runCtx.now.ms;
      if (wait < (variant === "primary" ? 88_000 : 73_000)) {
        throw new Error(`${variant} preflight limit lost stated wait: ${wait}`);
      }
      await advanceToDue(runCtx);
      runCtx.state.ownerRepoError = undefined;
      runCtx.state.ownerRepoErrorAtRead = undefined;
      runCtx.state.repoResults = [{ kind: "throw", error: new Error("network down") }];
      const next = await runJob(runCtx);
      if (next.exitCode !== 0) throw new Error(`${variant} next exit ${next.exitCode}: ${next.reason}`);
      const after = await store.get(runCtx.jobId);
      if (!after || !String(after.error ?? "").startsWith("visibility-wait:2:1:")) {
        throw new Error(`${variant} expected visibility unknown count 2, got ${after?.error}`);
      }
      assertWaiting(after, 120_000, runCtx.now.ms);
      if (sessionCount(runCtx) !== 0) throw new Error(`${variant} ran inference on next unknown`);
      await advanceToDue(runCtx);
      runCtx.state.repoResults = [{ kind: "value", value: publicRepo() }];
      runCtx.state.issue = { state: "open", labels: [] };
      const stale = await runJob(runCtx);
      if (stale.exitCode !== 0) throw new Error(`${variant} stale exit ${stale.exitCode}: ${stale.reason}`);
      const settled = await store.get(runCtx.jobId);
      if (settled?.state !== "skipped") throw new Error(`${variant} expected stale skip, got ${settled?.state}`);
      if (isVisibilityWaitMarker(settled?.error)) throw new Error(`${variant} stale kept a wait marker`);
      if (sessionCount(runCtx) !== 0) throw new Error(`${variant} stale ran inference`);
    });
  });
}

export async function followUpBotAuthoredWithoutIssueAdmitsViaPickupLabel(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "follow-up",
      baseNow,
      repoResults: [{ kind: "throw", error: new Error("network down") }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}: ${first.reason}`);
      assertWaiting(await store.get(runCtx.jobId), 60_000, baseNow);
      await advanceToDue(runCtx);
      runCtx.state.repoResults = [{ kind: "value", value: publicRepo() }];
      runCtx.state.pr = openPr({
        user: { login: BOT },
        head: { ...openPr().head, ref: "feature-branch" },
        body: "No issue reference",
        labels: [{ name: "jumi" }],
      });
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`due exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state === "queued" || row?.state === "leased") {
        throw new Error(`bot-authored picked PR stayed pending: ${row?.state} ${row?.error ?? ""}`);
      }
      if (row?.attempt !== 0) throw new Error(`attempt changed: ${row?.attempt}`);
      if (sessionCount(runCtx) !== 1) throw new Error(`expected one continuation, got ${sessionCount(runCtx)}`);
    });
  });
}

export async function visibilityExhaustCancelRunsWorkerCleanup(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    let cancelArmed = false;
    const flipping = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "saveResult" && cancelArmed) {
          return async (id: number, leasedBy: string, result: never) => {
            cancelArmed = false;
            await target.cancelQueuedForIssue(OWNER, REPO, ISSUE);
            return target.saveResult(id, leasedBy, result);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ReviewJobStore;
    const ctx = await makeContext(store, {
      kind: "follow-up",
      baseNow,
      repoResults: [{ kind: "throw", error: new Error("network down") }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      for (let i = 0; i < 3; i++) {
        const wait = await runJob(runCtx, flipping);
        if (wait.exitCode !== 0) throw new Error(`wait ${i + 1} exit ${wait.exitCode}: ${wait.reason}`);
        const row = await store.get(runCtx.jobId);
        if (row?.state !== "queued" || !isVisibilityWaitMarker(row.error)) {
          throw new Error(`wait ${i + 1} did not wait: ${row?.state} ${row?.error ?? ""}`);
        }
        await advanceToDue(runCtx);
      }
      await markSuggestionHoldConsumed(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: ISSUE }, HEAD, 2);
      cancelArmed = true;
      const exhaust = await runJob(runCtx, flipping);
      if (exhaust.exitCode !== 0) throw new Error(`exhaust exit ${exhaust.exitCode}: ${exhaust.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "cancelled") throw new Error(`expected cancelled, got ${row?.state} ${row?.error ?? ""}`);
      if (row?.cancelRequested) throw new Error("cancel flag stayed set");
      if (row?.leasedBy != null) throw new Error("cancelled row kept its lease");
      if (await store.sits.get(OWNER, REPO, ISSUE)) throw new Error("cancelled exhaustion recorded a sit");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran for cancelled exhaustion");
      const comments = [...runCtx.api.callsTo("createIssueComment"), ...runCtx.api.callsTo("updateIssueComment")];
      if (!comments.some((call) => String(call.args[3] ?? "").includes("stopped"))) {
        throw new Error("cancelled exhaustion did not post stopped");
      }
      if (
        !runCtx.api
          .callsTo("createCommitStatus")
          .some((call) =>
            String((call.args[3] as { description?: string } | undefined)?.description ?? "").includes("job cancelled")
          )
      ) {
        throw new Error("cancelled exhaustion did not resolve the held status");
      }
    });
  });
}

export async function followUpRateLimitAfterVisibilityPreservesUnknownBudget(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "follow-up",
      baseNow,
      repoResults: [{ kind: "throw", error: new Error("network down") }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}: ${first.reason}`);
      assertWaiting(await store.get(runCtx.jobId), 60_000, baseNow);
      await advanceToDue(runCtx);
      const dueNow = runCtx.now.ms;
      runCtx.state.repoResults = [{ kind: "value", value: publicRepo() }];
      runCtx.state.commentsError = primary403(dueNow, dueNow + 90_000);
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`due exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      if (!row || !isGithubRateLimitWaitMarker(row.error) || !isVisibilityWaitMarker(row.error)) {
        throw new Error(`follow-up downgraded visibility marker: ${row?.error}`);
      }
      if (row.attempt !== 0) throw new Error("follow-up attempt changed");
      if (sessionCount(runCtx) !== 0) throw new Error("follow-up ran inference");
      await advanceToDue(runCtx);
      runCtx.state.commentsError = undefined;
      runCtx.state.repoResults = [{ kind: "throw", error: new Error("network down") }];
      const next = await runJob(runCtx);
      if (next.exitCode !== 0) throw new Error(`next exit ${next.exitCode}: ${next.reason}`);
      const after = await store.get(runCtx.jobId);
      if (!after || !String(after.error ?? "").startsWith("visibility-wait:")) {
        throw new Error(`follow-up expected unknown marker, got ${after?.error}`);
      }
      assertWaiting(after, 120_000, runCtx.now.ms);
      if (sessionCount(runCtx) !== 0) throw new Error("follow-up ran inference on unknown");
    });
  });
}

// --- GitHub PR-read deferral scenarios (jumi#1445) ---

function prReadError(status: number, retryAfterMs?: number): Error {
  const err = forgeError(status, `status ${status}`, `https://api.github.com/repos/${OWNER}/${REPO}/pulls/${PR}`);
  return attachGithubPrReadEvidence(err, {
    method: "GET",
    status,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
}

function assertPrReadWaiting(row: ReviewJobRecord | undefined, expectedMs: number, nowMs: number, count: number) {
  if (!row) throw new Error("row missing");
  if (row.state !== "queued") throw new Error(`expected queued, got ${row.state} (${row.error ?? ""})`);
  if (!isInfraRetryMarker(row.error)) throw new Error(`expected infra marker, got ${row.error}`);
  const marker = parseInfraMarker(row.error);
  if (marker?.count !== count) throw new Error(`expected infra count ${count}, got ${row.error}`);
  if (row.leasedUntil == null) throw new Error("expected a due time");
  const wait = row.leasedUntil - nowMs;
  if (Math.abs(wait - expectedMs) > 5_000) throw new Error(`expected wait ~${expectedMs}ms, got ${wait}ms`);
  if (row.attempt !== 0) throw new Error(`expected attempt 0, got ${row.attempt}`);
  if (row.resultMarkdown != null || row.resultReason != null) throw new Error("unexpected saved result");
}

async function assertEngineBreakerUntouched(store: ReviewJobStore, nowMs: number) {
  const gate = await store.checkRoleGate("engine", new Date(nowMs));
  if (gate.infraConsecutive !== 0 || gate.infraBlocked) {
    throw new Error(`engine breaker changed: consecutive=${gate.infraConsecutive} blocked=${gate.infraBlocked}`);
  }
}

export async function reviewPrRead503DefersThenRecovers(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "review", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const before = await store.get(runCtx.jobId);
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}: ${first.reason}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 2_000, baseNow, 1);
      const queued = await store.get(runCtx.jobId);
      if (JSON.stringify(queued?.payload ?? null) !== JSON.stringify(before?.payload ?? null)) {
        throw new Error("pr-read defer changed the queued payload/generation");
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran while pr-read waiting");
      if (runCtx.state.reviews.length !== 0) throw new Error("verdict posted while pr-read waiting");
      await assertEngineBreakerUntouched(store, baseNow);
      const readsAfterFirst = runCtx.state.prReads;
      const early = await runJob(runCtx);
      if (early.exitCode !== 0) throw new Error(`early exit ${early.exitCode}`);
      if (runCtx.state.prReads !== readsAfterFirst) throw new Error("pr read happened inside the wait window");
      await advanceToDue(runCtx);
      const second = await runJob(runCtx);
      if (second.exitCode !== 0) throw new Error(`second exit ${second.exitCode}: ${second.reason}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 5_000, runCtx.now.ms, 2);
      await advanceToDue(runCtx);
      const third = await runJob(runCtx);
      if (third.exitCode !== 0) throw new Error(`third exit ${third.exitCode}: ${third.reason}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 15_000, runCtx.now.ms, 3);
      await assertEngineBreakerUntouched(store, runCtx.now.ms);
      // Unrelated work stays runnable after three pr-read failures.
      runCtx.state.prError = undefined;
      await store.enqueue(
        makeJob({ owner: OWNER, repo: REPO, headSha: HEAD, prNumber: 9, delivery: "pr-read-unrelated" })
      );
      const unrelated = (await store.listInflight(20)).find((row) => row.prNumber === 9);
      if (!unrelated) throw new Error("unrelated job missing");
      const unrelatedRun = await runJob(runCtx, store, unrelated.id);
      if (unrelatedRun.exitCode !== 0)
        throw new Error(`unrelated exit ${unrelatedRun.exitCode}: ${unrelatedRun.reason}`);
      if ((await store.get(unrelated.id))?.state !== "succeeded") throw new Error("unrelated job did not succeed");
      if (sessionCount(runCtx) !== 1) throw new Error(`expected one unrelated session, got ${sessionCount(runCtx)}`);
      runCtx.state.prError = prReadError(503);
      await advanceToDue(runCtx);
      const fourth = await runJob(runCtx);
      if (fourth.exitCode !== 0) throw new Error(`fourth exit ${fourth.exitCode}: ${fourth.reason}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 30_000, runCtx.now.ms, 4);
      runCtx.state.prError = undefined;
      await advanceToDue(runCtx);
      const recovered = await runJob(runCtx);
      if (recovered.exitCode !== 0) throw new Error(`recovery exit ${recovered.exitCode}: ${recovered.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "succeeded") throw new Error(`expected succeeded after recovery, got ${row?.state}`);
      if (row?.attempt !== 0) throw new Error(`attempt changed: ${row?.attempt}`);
      if (sessionCount(runCtx) !== 2)
        throw new Error(`expected unrelated plus recovery sessions, got ${sessionCount(runCtx)}`);
    });
  });
}

export async function reviewPrReadRetryAfterRaisesFloor(
  store: ReviewJobStore,
  retryAfterMs: number,
  expectedMs: number
): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "review", baseNow, prError: prReadError(503, retryAfterMs) });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}: ${first.reason}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), expectedMs, baseNow, 1);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran while pr-read waiting");
    });
  });
}

export async function reviewPrReadExhaustsAtCountEight(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "review", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const waits = [2_000, 5_000, 15_000, 30_000, 60_000, 60_000, 60_000];
      for (const [index, expected] of waits.entries()) {
        const result = await runJob(runCtx);
        if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}: ${result.reason}`);
        assertPrReadWaiting(await store.get(runCtx.jobId), expected, runCtx.now.ms, index + 1);
        await advanceToDue(runCtx);
      }
      const eighth = await runJob(runCtx);
      if (eighth.exitCode !== 0) throw new Error(`exhaust exit ${eighth.exitCode}: ${eighth.reason}`);
      // Publication cannot land while GitHub is still 503ing: the exact
      // reason is saved and the lease expires for publication recovery.
      const saved = await store.get(runCtx.jobId);
      if (saved?.resultReason !== GITHUB_PR_READ_EXHAUSTED_REASON) {
        throw new Error(`exhaustion did not save the exact reason: ${saved?.resultReason ?? saved?.error}`);
      }
      if (saved.leasedBy != null) throw new Error("failed publication kept the lease owner");
      if (saved.attempt !== 0) throw new Error(`attempt changed: ${saved.attempt}`);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on exhaustion");
      await assertEngineBreakerUntouched(store, runCtx.now.ms);
      runCtx.state.prError = undefined;
      await reclaimExpiredJobs(
        store,
        runCtx.api as never,
        makeConfig({
          workdir: runCtx.workdir,
          home: runCtx.workdir,
          forge: "github",
          harnessMode: "pi",
          maxJobAttempts: 5,
        }),
        () => undefined
      );
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "failed") throw new Error(`expected failed after recovery, got ${row?.state}`);
      if ((row?.error ?? row?.resultReason) !== GITHUB_PR_READ_EXHAUSTED_REASON) {
        throw new Error(`unexpected exhaustion reason: ${row?.error ?? row?.resultReason}`);
      }
      if (isInfraRetryMarker(row?.error)) throw new Error("exhausted row kept an infra marker");
    });
  });
}

export async function reviewPrReadExhaustsAtTwentyMinutes(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "review", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}: ${first.reason}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 2_000, baseNow, 1);
      runCtx.now.ms = baseNow + 20 * 60 * 1000;
      const second = await runJob(runCtx);
      if (second.exitCode !== 0) throw new Error(`exhaust exit ${second.exitCode}: ${second.reason}`);
      const saved = await store.get(runCtx.jobId);
      if (saved?.resultReason !== GITHUB_PR_READ_EXHAUSTED_REASON) {
        throw new Error(`twenty-minute exhaustion did not save the exact reason: ${saved?.resultReason}`);
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on exhaustion");
      runCtx.state.prError = undefined;
      await reclaimExpiredJobs(
        store,
        runCtx.api as never,
        makeConfig({
          workdir: runCtx.workdir,
          home: runCtx.workdir,
          forge: "github",
          harnessMode: "pi",
          maxJobAttempts: 5,
        }),
        () => undefined
      );
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "failed") throw new Error(`expected failed at 20 minutes, got ${row?.state}`);
      if ((row?.error ?? row?.resultReason) !== GITHUB_PR_READ_EXHAUSTED_REASON) {
        throw new Error(`unexpected reason: ${row?.error ?? row?.resultReason}`);
      }
    });
  });
}

export async function followUpPrReadSeed503DefersThenRecovers(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "follow-up", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}: ${first.reason}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 2_000, baseNow, 1);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran while seed pr-read waiting");
      const queued = await store.get(runCtx.jobId);
      const dup = await store.enqueueIssue(
        makeIssueJob({
          delivery: "pr-read-followup-dup",
          owner: OWNER,
          repo: REPO,
          issueNumber: ISSUE,
          mode: "follow-up",
          prNumber: PR,
          headSha: HEAD,
          title: "Fix the thing",
          body: "Fixes #12",
        } as never)
      );
      if (dup.queued) throw new Error("duplicate wake created a row");
      const afterDup = await store.get(runCtx.jobId);
      if (afterDup?.error !== queued?.error || afterDup?.leasedUntil !== queued?.leasedUntil) {
        throw new Error("duplicate wake changed the pr-read wait");
      }
      if (JSON.stringify(afterDup?.payload ?? null) !== JSON.stringify(queued?.payload ?? null)) {
        throw new Error("duplicate wake changed the payload generation");
      }
      const workerGate = await store.checkRoleGate("worker", new Date(baseNow));
      if (workerGate.infraConsecutive !== 0 || workerGate.infraBlocked) throw new Error("worker breaker changed");
      await advanceToDue(runCtx);
      runCtx.state.prError = undefined;
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`due exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state === "queued" || row?.state === "leased") {
        throw new Error(`follow-up stayed pending after recovery: ${row?.state} ${row?.error ?? ""}`);
      }
      if (row?.attempt !== 0) throw new Error(`attempt changed: ${row?.attempt}`);
      if (sessionCount(runCtx) !== 1) throw new Error(`expected one continuation, got ${sessionCount(runCtx)}`);
    });
  });
}

export async function followUpPrReadExhaustsByTime(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "follow-up", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}: ${first.reason}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 2_000, baseNow, 1);
      runCtx.now.ms = baseNow + 20 * 60 * 1000;
      const second = await runJob(runCtx);
      if (second.exitCode !== 0) throw new Error(`exhaust exit ${second.exitCode}: ${second.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "failed") throw new Error(`expected failed follow-up, got ${row?.state} ${row?.error ?? ""}`);
      const reason = row?.error ?? row?.resultReason ?? "";
      if (reason !== GITHUB_PR_READ_EXHAUSTED_REASON) throw new Error(`unexpected follow-up reason: ${reason}`);
      if (row?.attempt !== 0) throw new Error(`attempt changed: ${row?.attempt}`);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on follow-up exhaustion");
    });
  });
}

export async function reviewPrReadNonQualifyingNoWait(
  store: ReviewJobStore,
  variant: "404" | "403" | "429" | "plain-text-503"
): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const prError =
      variant === "plain-text-503"
        ? forgeError(503, "Service Unavailable", `https://api.github.com/repos/${OWNER}/${REPO}/pulls/${PR}`)
        : prReadError(Number(variant));
    const ctx = await makeContext(store, { kind: "review", baseNow, prError });
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx);
      if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (isInfraRetryMarker(row?.error)) throw new Error(`${variant} took a pr-read wait: ${row?.error}`);
      if (row?.state === "queued" && row.leasedUntil != null && row.leasedUntil > runCtx.now.ms) {
        throw new Error(`${variant} parked the row in the future`);
      }
      if (row?.resultReason === GITHUB_PR_READ_EXHAUSTED_REASON) throw new Error(`${variant} exhausted as pr-read`);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran");
    });
  });
}

export async function reviewPrReadCancellationWins(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    let cancelFirst = true;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      prError: prReadError(503),
      onPrRead: async () => {
        if (!cancelFirst) return;
        cancelFirst = false;
        await store.cancelQueuedForPull(OWNER, REPO, PR);
      },
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`exit ${first.exitCode}: ${first.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "cancelled") throw new Error(`expected cancelled, got ${row?.state} ${row?.error ?? ""}`);
      if (isInfraRetryMarker(row?.error)) throw new Error("cancelled row kept an infra marker");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran");
    });
  });
}

export async function reviewPrReadDueClosedSkipsWithoutInference(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "review", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 2_000, baseNow, 1);
      await advanceToDue(runCtx);
      runCtx.state.prError = undefined;
      runCtx.state.pr = openPr({ state: "closed" });
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`due exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "skipped") throw new Error(`expected skipped closed due row, got ${row?.state}`);
      if ((row?.resultReason ?? row?.error) !== "PR is closed") {
        throw new Error(`unexpected skip reason: ${row?.resultReason ?? row?.error}`);
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on closed due row");
    });
  });
}

export async function followUpPrReadDueMovedHeadSkips(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "follow-up", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 2_000, baseNow, 1);
      await advanceToDue(runCtx);
      runCtx.state.prError = undefined;
      runCtx.state.pr = openPr({ head: { ...openPr().head, sha: "movedsha" } });
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`due exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "skipped")
        throw new Error(`expected skipped moved due row, got ${row?.state} ${row?.error ?? ""}`);
      const reason = row?.resultReason ?? row?.error ?? "";
      if (reason !== `PR head changed from ${HEAD} to movedsha`) throw new Error(`unexpected reason: ${reason}`);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on moved due row");
    });
  });
}

export async function followUpPrReadReclaimedMalformedThenMovedSkips(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "follow-up", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 2_000, baseNow, 1);
      await advanceToDue(runCtx);
      runCtx.state.prError = undefined;
      // Malformed detail on the due lease fails ordinarily (no skip), then
      // lease recovery reclaims the row charged one attempt.
      runCtx.state.pr = openPr({ head: { ref: "feature", repo: { full_name: `${OWNER}/${REPO}` } } });
      const malformed = await runJob(runCtx);
      if (malformed.exitCode !== 0) throw new Error(`malformed exit ${malformed.exitCode}: ${malformed.reason}`);
      const malformedRow = await store.get(runCtx.jobId);
      if (malformedRow?.state === "skipped" || malformedRow?.state === "succeeded") {
        throw new Error(`malformed detail settled as ${malformedRow?.state}: ${malformedRow?.error ?? ""}`);
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on malformed due follow-up");
      const reclaimed = await store.reclaimExpired(5, new Date(runCtx.now.ms + 1_000), 1_000, ["follow-up"] as never);
      if (reclaimed.requeued.length !== 1) throw new Error("reclaim did not requeue the ordinary failure");
      const after = await store.get(runCtx.jobId);
      if (!isGithubPrReadInfraMarker(after?.error)) {
        throw new Error(`reclaim dropped the pr-read marker: ${after?.error}`);
      }
      // A moved head after reclaim still takes the obsolete skip instead of
      // checking out the live branch and running on the new head.
      runCtx.state.pr = openPr({ head: { ...openPr().head, sha: "movedsha" } });
      const moved = await runJob(runCtx);
      if (moved.exitCode !== 0) throw new Error(`moved exit ${moved.exitCode}: ${moved.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "skipped")
        throw new Error(`expected skipped moved reclaimed row, got ${row?.state} ${row?.error ?? ""}`);
      const reason = row?.resultReason ?? row?.error ?? "";
      if (reason !== `PR head changed from ${HEAD} to movedsha`) throw new Error(`unexpected reason: ${reason}`);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on moved reclaimed row");
    });
  });
}

export async function reviewPrReadDueMissingHeadFailsOrdinarily(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "review", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 2_000, baseNow, 1);
      await advanceToDue(runCtx);
      runCtx.state.prError = undefined;
      runCtx.state.pr = openPr({ head: { ref: "feature", repo: { full_name: `${OWNER}/${REPO}` } } });
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`due exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      // Ordinary failure: the ladder did not advance and no future wait was
      // scheduled; lease recovery requeues the row with a fresh check.
      if (parseInfraMarker(row?.error)?.count !== 1) throw new Error(`missing head advanced the ladder: ${row?.error}`);
      if (row?.state === "queued" && row.leasedUntil != null && row.leasedUntil > runCtx.now.ms) {
        throw new Error("missing head parked the row");
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on missing head");
      const reclaimed = await store.reclaimExpired(5, new Date(runCtx.now.ms + 1_000), 1_000, ["review"] as never);
      if (reclaimed.requeued.length !== 1) throw new Error("reclaim did not requeue the ordinary failure");
      const after = await store.get(runCtx.jobId);
      // The PR-read marker survives reclaim (jumi#1445 follow-up): the
      // reclaimed row is still a PR-read retry, so its next lease repeats
      // the fresh-detail check instead of skipping on malformed detail.
      if (after?.state !== "queued" || !isGithubPrReadInfraMarker(after?.error)) {
        throw new Error(`reclaim dropped the pr-read marker: ${after?.error}`);
      }
      if (parseInfraMarker(after?.error)?.count !== 1) throw new Error(`reclaim reset the ladder: ${after?.error}`);
      const rerun = await runJob(runCtx);
      if (rerun.exitCode !== 0) throw new Error(`reclaimed exit ${rerun.exitCode}: ${rerun.reason}`);
      const rerunRow = await store.get(runCtx.jobId);
      if (rerunRow?.state === "skipped" || rerunRow?.state === "succeeded") {
        throw new Error(`reclaimed malformed detail settled as ${rerunRow?.state}: ${rerunRow?.error ?? ""}`);
      }
      if (parseInfraMarker(rerunRow?.error)?.count !== 1) {
        throw new Error(`reclaimed malformed detail advanced the ladder: ${rerunRow?.error}`);
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on reclaimed missing head");
      const reclaimedAgain = await store.reclaimExpired(5, new Date(runCtx.now.ms + 2_000), 1_000, ["review"] as never);
      if (reclaimedAgain.requeued.length !== 1) throw new Error("second reclaim did not requeue");
      runCtx.state.pr = openPr();
      const recovered = await runJob(runCtx);
      if (recovered.exitCode !== 0) throw new Error(`recovered exit ${recovered.exitCode}: ${recovered.reason}`);
      if (sessionCount(runCtx) !== 1) throw new Error("valid detail after reclaim did not reach inference");
    });
  });
}

export async function githubPrReadRefusedRequeueRecoversThroughLease(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const refusing = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "requeueInfra") return async () => false;
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ReviewJobStore;
    const ctx = await makeContext(store, { kind: "review", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx, refusing);
      if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.leasedBy != null) throw new Error("refused defer kept lease owner");
      if (row?.leasedUntil == null || row.leasedUntil >= baseNow) throw new Error("lease was not expired");
      if (isInfraRetryMarker(row?.error)) throw new Error("refused defer wrote a marker");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran after refused defer");
      const reclaimed = await store.reclaimExpired(2, new Date(baseNow + 1_000), 1_000, ["review"] as never);
      if (reclaimed.requeued.length !== 1) throw new Error("normal recovery did not requeue");
    });
  });
}

export async function githubPrReadLostAckReconcilesQueued(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    let lostAckArmed = true;
    const lostAck = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "requeueInfra" && lostAckArmed) {
          return async (...args: Parameters<ReviewJobStore["requeueInfra"]>) => {
            lostAckArmed = false;
            await (target.requeueInfra as (...a: unknown[]) => Promise<boolean>)(...args);
            throw new Error("write acknowledged after commit");
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ReviewJobStore;
    const ctx = await makeContext(store, { kind: "review", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx, lostAck);
      if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "queued") throw new Error(`expected reconciled queued row, got ${row?.state}`);
      assertPrReadWaiting(row, 2_000, baseNow, 1);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran");
    });
  });
}

export async function githubPrReadUnreadableReconcileStops(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    let unreadableArmed = false;
    const unreadable = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "get" && unreadableArmed) {
          return async () => {
            unreadableArmed = false;
            throw new Error("ledger unreadable");
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ReviewJobStore;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      prError: prReadError(503),
      onPrRead: () => {
        unreadableArmed = true;
      },
    });
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx, unreadable);
      if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.leasedBy != null) throw new Error("unreadable reconcile kept lease owner");
      if (isInfraRetryMarker(row?.error)) throw new Error("unreadable reconcile wrote a marker");
      if (row?.resultReason != null || row?.resultMarkdown != null)
        throw new Error("unreadable reconcile saved a result");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran");
    });
  });
}

export async function followUpSecondOwnerLimitKeepsCarriedWait(
  store: ReviewJobStore,
  variant: "primary" | "secondary",
  carried: "rate" | "unknown"
): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "follow-up", baseNow });
    await withRunDirs(ctx, async (runCtx) => {
      // The previous lease deferred before the second owner check: either a raw
      // preflight GitHub limit (#1041 marker) or one unknown visibility read.
      const seedLease = "visibility-seed";
      const leased = await store.leaseJobById(runCtx.jobId, seedLease, 60_000, new Date(baseNow - 120_000));
      if (!leased.leased) throw new Error(`seeded row could not be leased: ${leased.reason}`);
      const seeded = await store.requeueInfra(
        runCtx.jobId,
        seedLease,
        0,
        carried === "rate"
          ? encodeGithubRateLimitMarker(1, baseNow, baseNow + 90_000)
          : "visibility-wait:1:0:0:-:read-error",
        new Date(baseNow - 1)
      );
      if (!seeded) throw new Error("seeded row could not be requeued with the carried wait");
      runCtx.now.ms = baseNow;
      let jumiOwnerReads = 0;
      let readsAtLimit = 0;
      runCtx.state.onOwnerRepoRead = (repo) => {
        if (repo !== ".jumi") return;
        jumiOwnerReads++;
        if (jumiOwnerReads !== 2) return;
        readsAtLimit = runCtx.state.ownerRepoReads;
        runCtx.state.ownerRepoError =
          variant === "primary" ? primary403(baseNow, baseNow + 90_000) : secondary429(baseNow, 75);
      };
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`${variant}/${carried} due exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "queued") {
        throw new Error(`${variant}/${carried} expected queued wait, got ${row?.state}: ${row?.error}`);
      }
      if (!row.error || !isGithubRateLimitWaitMarker(row.error) || !isVisibilityWaitMarker(row.error)) {
        throw new Error(`${variant}/${carried} second owner limit downgraded marker: ${row.error}`);
      }
      const expectedRateCount = carried === "rate" ? 2 : 1;
      const expectedUnknownCount = carried === "rate" ? 0 : 1;
      if (
        !row.error.startsWith(`github-rate-limit-wait:${expectedRateCount}:`) ||
        !row.error.includes(`:vis:${expectedUnknownCount}:`)
      ) {
        throw new Error(`${variant}/${carried} unexpected carried counts: ${row.error}`);
      }
      if (jumiOwnerReads !== 2) {
        throw new Error(`${variant}/${carried} second owner limit read ${jumiOwnerReads} settings repositories`);
      }
      if (runCtx.state.ownerRepoReads !== readsAtLimit) {
        throw new Error(
          `${variant}/${carried} read owner settings after the limit (${runCtx.state.ownerRepoReads} > ${readsAtLimit})`
        );
      }
      if (runCtx.state.ownerRepoErrorThrows !== 1) {
        throw new Error(
          `${variant}/${carried} expected one limited owner call, got ${runCtx.state.ownerRepoErrorThrows}`
        );
      }
      if (row.attempt !== 0) throw new Error(`${variant}/${carried} second owner limit changed attempt`);
      if (sessionCount(runCtx) !== 0) throw new Error(`${variant}/${carried} second owner limit ran inference`);
      const wait = (row.leasedUntil ?? 0) - runCtx.now.ms;
      if (wait < (variant === "primary" ? 88_000 : 73_000)) {
        throw new Error(`${variant}/${carried} second owner limit lost stated wait: ${wait}`);
      }
      await advanceToDue(runCtx);
      runCtx.state.ownerRepoError = undefined;
      runCtx.state.ownerRepoErrorAtRead = undefined;
      runCtx.state.onOwnerRepoRead = undefined;
      runCtx.state.repoResults = [{ kind: "throw", error: new Error("network down") }];
      const next = await runJob(runCtx);
      if (next.exitCode !== 0) throw new Error(`${variant}/${carried} next exit ${next.exitCode}: ${next.reason}`);
      const after = await store.get(runCtx.jobId);
      const nextUnknown = carried === "rate" ? 1 : 2;
      const nextRate = carried === "rate" ? 2 : 1;
      if (!after || !String(after.error ?? "").startsWith(`visibility-wait:${nextUnknown}:${nextRate}:`)) {
        throw new Error(`${variant}/${carried} expected unknown count ${nextUnknown}, got ${after?.error}`);
      }
      assertWaiting(after, nextUnknown === 1 ? 60_000 : 120_000, runCtx.now.ms);
      if (sessionCount(runCtx) !== 0) throw new Error(`${variant}/${carried} ran inference on next unknown`);
    });
  });
}

async function seedPreflightCancelFixtures(runCtx: RunContext): Promise<void> {
  const row = await runCtx.store.get(runCtx.jobId);
  if (!row) throw new Error("preflight cancel seed row missing");
  const recorded = await runCtx.store.wakeCauses.record({
    jobKey: row.jobKey,
    owner: OWNER,
    repo: REPO,
    issueNumber: ISSUE,
    prNumber: PR,
    headSha: HEAD,
    delivery: "visibility-wake-2",
    payload: row.payload,
  });
  if (recorded !== "recorded") throw new Error(`pending wake seed not recorded: ${recorded}`);
  await runCtx.store.provenance.ensureIntent({
    forge: "github",
    owner: OWNER,
    repo: REPO,
    issueNumber: ISSUE,
    prNumber: PR,
    branch: `jumi/issue-${ISSUE}-fix`,
    jobId: runCtx.jobId,
    jobKey: row.jobKey,
    jobKind: "follow-up",
    delivery: "visibility-followup",
  });
  const stamp = new Date(runCtx.now.ms).toISOString();
  await writeClaim(claimFilePath(runCtx.workdir, OWNER, REPO, ISSUE), {
    pid: 999_999,
    startedAt: stamp,
    heartbeatAt: stamp,
    worktree: "",
    branch: "",
    issueUpdatedAt: "",
    headShaAtStart: HEAD,
  });
  await markSuggestionHoldConsumed(runCtx.store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: ISSUE }, HEAD, 2);
}

function heldStatusCalls(runCtx: RunContext) {
  return runCtx.api
    .callsTo("createCommitStatus")
    .filter((call) =>
      String((call.args[3] as { description?: string } | undefined)?.description ?? "").includes("job cancelled")
    );
}

function stoppedCalls(runCtx: RunContext) {
  return [...runCtx.api.callsTo("createIssueComment"), ...runCtx.api.callsTo("updateIssueComment")].filter((call) =>
    String(call.args[3] ?? "").includes("stopped")
  );
}

async function assertPreflightCancelledCleanup(
  runCtx: RunContext,
  opts: { expectStatus: boolean; errorMayStay?: boolean }
): Promise<void> {
  const row = await runCtx.store.get(runCtx.jobId);
  if (!row) throw new Error("cancelled row missing");
  if (row.state !== "cancelled") throw new Error(`expected cancelled, got ${row.state} ${row.error ?? ""}`);
  if (row.leasedBy != null) throw new Error("cancelled row kept its lease");
  if (row.cancelRequested) throw new Error("cancel flag stayed set");
  // The `markPublished` cancel path keeps the exhaustion reason saved just
  // before it; only the `markCancelled` path clears the spent wait marker.
  if (!opts.errorMayStay && row.error != null) throw new Error(`spent wait marker stayed: ${row.error}`);
  if (row.attempt !== 0) throw new Error(`attempt changed: ${row.attempt}`);
  if (await runCtx.store.sits.get(OWNER, REPO, ISSUE)) throw new Error("cancelled row recorded a sit");
  if (sessionCount(runCtx) !== 0) throw new Error("inference ran for cancelled preflight");
  if (runCtx.api.callsTo("createPullReview").length !== 0) throw new Error("cancelled preflight published a review");
  const stopped = stoppedCalls(runCtx).length;
  // Exactly one notice attempt: posted, or thrown by an injected comment
  // failure while the sibling cleanup below still lands.
  if (stopped !== 1) throw new Error(`stopped notice attempts ${stopped}, expected 1`);
  if (await readClaim(claimFilePath(runCtx.workdir, OWNER, REPO, ISSUE))) throw new Error("claim was not cleared");
  const checkpointDeletes = runCtx.api
    .callsTo("deleteGitRef")
    .filter((call) => call.args[2] === `refs/jumi/wip/${ISSUE}`).length;
  if (checkpointDeletes !== 1) throw new Error(`checkpoint deletes ${checkpointDeletes}, expected 1`);
  const intent = await runCtx.store.provenance.getIntent(runCtx.jobId);
  if (intent?.status !== "abandoned") throw new Error(`intent not abandoned: ${intent?.status}`);
  const held = heldStatusCalls(runCtx);
  if (held.length !== (opts.expectStatus ? 1 : 0)) throw new Error(`held statuses ${held.length}`);
  if (opts.expectStatus) {
    const payload = held[0]?.args[3] as { state?: string } | undefined;
    if (payload?.state !== "success") throw new Error(`held status state ${payload?.state}`);
  }
  const causes = await runCtx.store.wakeCauses.list(row.jobKey);
  const wake = causes.find((cause) => cause.delivery === "visibility-wake-2");
  if (!wake || wake.state !== "parked") throw new Error(`pending wake not parked: ${wake?.state}`);
  if ((await runCtx.store.wakeCauses.countPending(row.jobKey)) !== 0) throw new Error("wake stayed pending");
}

async function assertNoPreflightCleanup(runCtx: RunContext): Promise<void> {
  if (stoppedCalls(runCtx).length !== 0) throw new Error("stopped posted without a proven settlement");
  if (heldStatusCalls(runCtx).length !== 0) throw new Error("held status posted without a proven settlement");
  const intent = await runCtx.store.provenance.getIntent(runCtx.jobId);
  if (intent?.status !== "pending") throw new Error(`intent changed without settlement: ${intent?.status}`);
  if (!(await readClaim(claimFilePath(runCtx.workdir, OWNER, REPO, ISSUE))))
    throw new Error("claim cleared without settlement");
  if (runCtx.api.callsTo("deleteGitRef").length !== 0) throw new Error("checkpoint deleted without settlement");
}

async function withPreflightCancelRun(
  store: ReviewJobStore,
  opts: {
    variant: "primary" | "secondary";
    exhaustSeed?: boolean;
    runStore?: ReviewJobStore;
    setup?: (runCtx: RunContext) => Promise<void> | void;
    onLimit?: (runCtx: RunContext) => Promise<void> | void;
  },
  check: (runCtx: RunContext) => Promise<void>
): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      kind: "follow-up",
      baseNow,
      repoResults: [{ kind: "throw", error: new Error("network down") }],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}: ${first.reason}`);
      assertWaiting(await store.get(runCtx.jobId), 60_000, baseNow);
      await seedPreflightCancelFixtures(runCtx);
      await opts.setup?.(runCtx);
      await advanceToDue(runCtx);
      if (opts.exhaustSeed) {
        const leased = await store.lease("exhaust-seed", 60_000, new Date(runCtx.now.ms), ["follow-up"]);
        if (leased?.id !== runCtx.jobId) throw new Error("exhaust seed lease failed");
        const marker = `visibility-wait:0:23:${runCtx.now.ms - 60_000}:-:rate-limit`;
        const requeued = await store.requeueInfra(runCtx.jobId, "exhaust-seed", 0, marker, new Date(runCtx.now.ms));
        if (!requeued) throw new Error("exhaust seed requeue refused");
      }
      const dueNow = runCtx.now.ms;
      const resetAt = dueNow + 90_000;
      runCtx.state.repoResults = [{ kind: "value", value: publicRepo() }];
      runCtx.state.ownerRepoError = opts.variant === "primary" ? primary403(dueNow, resetAt) : secondary429(dueNow, 75);
      runCtx.state.ownerRepoErrorAtRead = runCtx.state.ownerRepoReads + 3;
      let fired = false;
      runCtx.state.onOwnerRepoLimitRead = async () => {
        if (fired) return;
        fired = true;
        if (opts.onLimit) await opts.onLimit(runCtx);
        else await store.cancelQueuedForIssue(OWNER, REPO, ISSUE);
      };
      const due = await runJob(runCtx, opts.runStore ?? store);
      if (due.exitCode !== 0) throw new Error(`due exit ${due.exitCode}: ${due.reason}`);
      if (String(due.reason ?? "").includes("before initialization"))
        throw new Error(`pre-initialization error: ${due.reason}`);
      await check(runCtx);
    });
  });
}

export async function followUpPreflightCancelRunsWorkerCleanup(
  store: ReviewJobStore,
  variant: "primary" | "secondary"
): Promise<void> {
  await withPreflightCancelRun(
    store,
    {
      variant,
      setup: (runCtx) => {
        // Empty status history: the recorded-hold fallback still resolves.
        runCtx.state.commitStatuses = [];
      },
    },
    async (runCtx) => {
      await assertPreflightCancelledCleanup(runCtx, { expectStatus: true });
      const dup = await store.enqueueIssue(
        makeIssueJob({
          delivery: "visibility-followup",
          owner: OWNER,
          repo: REPO,
          issueNumber: ISSUE,
          mode: "follow-up",
          prNumber: PR,
          headSha: HEAD,
          title: "Fix the thing",
          body: "Fixes #12",
        } as never)
      );
      if (dup.queued) throw new Error("duplicate wake reopened cancelled work");
      const rows = await store.listRowsForNumber(OWNER, REPO, ISSUE, 10);
      if (rows.length !== 1 || rows[0]?.state !== "cancelled")
        throw new Error("duplicate wake changed the cancelled row");
      if (stoppedCalls(runCtx).length !== 1) throw new Error("duplicate wake replayed the stopped notice");
    }
  );
}

export async function followUpPreflightCancelWinsOverExhaustion(store: ReviewJobStore): Promise<void> {
  await withPreflightCancelRun(store, { variant: "primary", exhaustSeed: true }, async (runCtx) => {
    await assertPreflightCancelledCleanup(runCtx, { expectStatus: true });
  });
}

export async function followUpPreflightCancelLostAckRunsCleanupOnce(store: ReviewJobStore): Promise<void> {
  let armed = false;
  const lostAck = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "markCancelled" && armed) {
        return async (id: number, leasedBy: string) => {
          armed = false;
          await target.markCancelled(id, leasedBy);
          throw new Error("cancel acknowledgement lost");
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ReviewJobStore;
  await withPreflightCancelRun(
    store,
    {
      variant: "primary",
      runStore: lostAck,
      onLimit: async () => {
        await store.cancelQueuedForIssue(OWNER, REPO, ISSUE);
        armed = true;
      },
    },
    async (runCtx) => {
      await assertPreflightCancelledCleanup(runCtx, { expectStatus: true });
    }
  );
}

export async function followUpPreflightCancelRefusedLeavesRecovery(store: ReviewJobStore): Promise<void> {
  let armed = false;
  const refusing = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "markCancelled" && armed) {
        return async (id: number) => {
          armed = false;
          throw new MarkCancelledRefusedError(id);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ReviewJobStore;
  await withPreflightCancelRun(
    store,
    {
      variant: "secondary",
      runStore: refusing,
      onLimit: async () => {
        await store.cancelQueuedForIssue(OWNER, REPO, ISSUE);
        armed = true;
      },
    },
    async (runCtx) => {
      const row = await store.get(runCtx.jobId);
      if (!row || row.state !== "leased") throw new Error(`refused cancel expected leased recovery, got ${row?.state}`);
      if (row.leasedBy != null) throw new Error("refused cancel kept the lease owner");
      if (row.leasedUntil == null || row.leasedUntil >= runCtx.now.ms)
        throw new Error("refused cancel did not expire the lease");
      if (!row.cancelRequested) throw new Error("refused cancel lost the cancel mark");
      if (isVisibilityWaitMarker(row.error) !== true) throw new Error(`refused cancel changed the wait: ${row.error}`);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran after refused cancel");
      await assertNoPreflightCleanup(runCtx);
      const reclaimed = await store.reclaimExpired(10, new Date(runCtx.now.ms + 1_000), 1_000, ["follow-up"] as never);
      void reclaimed;
      const settled = await store.get(runCtx.jobId);
      if (settled?.state !== "cancelled") throw new Error(`recovery did not settle cancelled: ${settled?.state}`);
      if (settled.cancelRequested) throw new Error("recovery kept the cancel flag");
    }
  );
}

export async function followUpPreflightLeaseLossStopsWithoutCleanup(store: ReviewJobStore): Promise<void> {
  await withPreflightCancelRun(
    store,
    {
      variant: "primary",
      onLimit: async (runCtx) => {
        const current = await store.get(runCtx.jobId);
        if (!current?.leasedBy) throw new Error("lease-loss seed found no owner");
        await store.expireLease(runCtx.jobId, current.leasedBy, new Date(runCtx.now.ms));
        await store.reclaimExpired(10, new Date(runCtx.now.ms + 1_000), 1_000, ["follow-up"] as never);
        const other = await store.lease("other-owner", 60_000, new Date(runCtx.now.ms + 1_000), ["follow-up"]);
        if (other?.leasedBy !== "other-owner") throw new Error("lease-loss seed did not lease to the other owner");
      },
    },
    async (runCtx) => {
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "leased" || row.leasedBy !== "other-owner") {
        throw new Error(`lease loss changed hands: ${row?.state} ${row?.leasedBy}`);
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran after lease loss");
      await assertNoPreflightCleanup(runCtx);
    }
  );
}

async function settlePreflightCancelAsOtherWorker(runCtx: RunContext): Promise<void> {
  await runCtx.store.cancelQueuedForIssue(OWNER, REPO, ISSUE);
  const current = await runCtx.store.get(runCtx.jobId);
  if (!current?.leasedBy) throw new Error("other-worker seed found no owner");
  await runCtx.store.expireLease(runCtx.jobId, current.leasedBy, new Date(runCtx.now.ms));
  await runCtx.store.reclaimExpired(10, new Date(runCtx.now.ms + 1_000), 1_000, ["follow-up"] as never);
  const settled = await runCtx.store.get(runCtx.jobId);
  if (settled?.state !== "cancelled") throw new Error(`other-worker seed did not settle cancelled: ${settled?.state}`);
  // A successor job for the same issue now owns the claim path (and, in
  // production, the checkpoint ref): the stale worker's issue-keyed
  // cleanup must leave both alone.
  const stamp = new Date(runCtx.now.ms).toISOString();
  await writeClaim(claimFilePath(runCtx.workdir, OWNER, REPO, ISSUE), {
    pid: 999_999,
    startedAt: stamp,
    heartbeatAt: stamp,
    worktree: "",
    branch: "",
    issueUpdatedAt: "",
    headShaAtStart: HEAD,
  });
}

async function assertOtherWorkerCancelStaleRun(runCtx: RunContext): Promise<void> {
  const row = await runCtx.store.get(runCtx.jobId);
  if (row?.state !== "cancelled" || row.leasedBy != null) {
    throw new Error(`stale worker changed the other owner's settlement: ${row?.state} ${row?.leasedBy}`);
  }
  if (sessionCount(runCtx) !== 0) throw new Error("inference ran for a stale worker after lease loss");
  await assertNoPreflightCleanup(runCtx);
}

export async function followUpPreflightOtherWorkerCancelStopsWithoutCleanup(store: ReviewJobStore): Promise<void> {
  await withPreflightCancelRun(
    store,
    {
      variant: "primary",
      onLimit: async (runCtx) => {
        await settlePreflightCancelAsOtherWorker(runCtx);
      },
    },
    async (runCtx) => {
      await assertOtherWorkerCancelStaleRun(runCtx);
    }
  );
}

export async function followUpPreflightOtherWorkerCancelOnExhaustionStopsWithoutCleanup(
  store: ReviewJobStore
): Promise<void> {
  await withPreflightCancelRun(
    store,
    {
      variant: "primary",
      exhaustSeed: true,
      onLimit: async (runCtx) => {
        await settlePreflightCancelAsOtherWorker(runCtx);
      },
    },
    async (runCtx) => {
      await assertOtherWorkerCancelStaleRun(runCtx);
    }
  );
}

export async function followUpPreflightCancelRefusedAfterOtherWorkerSettlement(store: ReviewJobStore): Promise<void> {
  let armed = false;
  let armedCtx: RunContext | undefined;
  const refusing = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "markCancelled" && armed) {
        return async (id: number) => {
          armed = false;
          if (!armedCtx) throw new Error("refused-cancel seed ctx missing");
          // Another actor settles between this worker's ownership reread and
          // its fenced update (reclaim of the expired lease), so the update
          // refuses: this worker committed nothing and must not clean up
          // either in its own reread or on the tick's retry reread.
          await settlePreflightCancelAsOtherWorker(armedCtx);
          throw new MarkCancelledRefusedError(id);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ReviewJobStore;
  await withPreflightCancelRun(
    store,
    {
      variant: "primary",
      runStore: refusing,
      onLimit: async (runCtx) => {
        await store.cancelQueuedForIssue(OWNER, REPO, ISSUE);
        armedCtx = runCtx;
        armed = true;
      },
    },
    async (runCtx) => {
      await assertOtherWorkerCancelStaleRun(runCtx);
    }
  );
}

export async function followUpPreflightExhaustMarkPublishedRefusedAfterOtherWorkerSettlement(
  store: ReviewJobStore
): Promise<void> {
  let armed = false;
  let armedCtx: RunContext | undefined;
  const refusing = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "markPublished" && armed) {
        return async (id: number) => {
          armed = false;
          if (!armedCtx) throw new Error("refused-publish seed ctx missing");
          // Same race on the exhaustion write: another actor settles after
          // this tick noted its terminal-write attempt, so the fenced
          // publish refuses and the noted attempt must prove nothing.
          await settlePreflightCancelAsOtherWorker(armedCtx);
          throw new MarkPublishedRefusedError(id);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ReviewJobStore;
  await withPreflightCancelRun(
    store,
    {
      variant: "primary",
      exhaustSeed: true,
      runStore: refusing,
      onLimit: async (runCtx) => {
        armedCtx = runCtx;
        armed = true;
      },
    },
    async (runCtx) => {
      await assertOtherWorkerCancelStaleRun(runCtx);
    }
  );
}

export async function followUpPreflightCancelLostAckRereadFailureRunsCleanupOnce(store: ReviewJobStore): Promise<void> {
  let armed = false;
  let failNextGet = false;
  const lostAck = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "markCancelled" && armed) {
        return async (id: number, leasedBy: string) => {
          armed = false;
          await target.markCancelled(id, leasedBy);
          failNextGet = true;
          throw new Error("cancel acknowledgement lost");
        };
      }
      if (prop === "get") {
        return async (id: number) => {
          if (failNextGet) {
            failNextGet = false;
            throw new Error("settle reread failed");
          }
          return target.get(id);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ReviewJobStore;
  await withPreflightCancelRun(
    store,
    {
      variant: "primary",
      runStore: lostAck,
      onLimit: async () => {
        await store.cancelQueuedForIssue(OWNER, REPO, ISSUE);
        armed = true;
      },
    },
    async (runCtx) => {
      await assertPreflightCancelledCleanup(runCtx, { expectStatus: true });
    }
  );
}

export async function followUpPreflightExhaustMarkPublishedLostAckRunsCleanupOnce(
  store: ReviewJobStore
): Promise<void> {
  let armed = false;
  const lostAck = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "markPublished" && armed) {
        return async (id: number, leasedBy: string, outcome: never) => {
          armed = false;
          await target.cancelQueuedForIssue(OWNER, REPO, ISSUE);
          const published = await target.markPublished(id, leasedBy, outcome);
          if (!published.cancelled) throw new Error("lost-ack seed: markPublished did not settle cancelled");
          throw new Error("markPublished acknowledgement lost");
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ReviewJobStore;
  await withPreflightCancelRun(
    store,
    {
      variant: "primary",
      exhaustSeed: true,
      runStore: lostAck,
      onLimit: async () => {
        armed = true;
      },
    },
    async (runCtx) => {
      await assertPreflightCancelledCleanup(runCtx, { expectStatus: true, errorMayStay: true });
    }
  );
}

export async function followUpPreflightCancelReadFailureLeavesRecovery(
  store: ReviewJobStore,
  failure: "throw" | "missing" = "throw"
): Promise<void> {
  let armed = false;
  let readsAfterArm = 0;
  const failing = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "get") {
        return async (id: number) => {
          if (armed) {
            readsAfterArm++;
            if (readsAfterArm === 2) {
              armed = false;
              if (failure === "missing") return undefined;
              throw new Error("ownership read failed");
            }
          }
          return target.get(id);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ReviewJobStore;
  await withPreflightCancelRun(
    store,
    {
      variant: "primary",
      runStore: failing,
      onLimit: async () => {
        await store.cancelQueuedForIssue(OWNER, REPO, ISSUE);
        armed = true;
      },
    },
    async (runCtx) => {
      const row = await store.get(runCtx.jobId);
      if (!row || row.state !== "leased") throw new Error(`read failure expected leased recovery, got ${row?.state}`);
      if (row.leasedBy != null) throw new Error("read failure kept the lease owner");
      if (row.leasedUntil == null || row.leasedUntil >= runCtx.now.ms)
        throw new Error("read failure did not expire the lease");
      if (!row.cancelRequested) throw new Error("read failure lost the cancel mark");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran after read failure");
      await assertNoPreflightCleanup(runCtx);
    }
  );
}

export async function followUpPreflightCancelNoticeFailureStillCleansUp(store: ReviewJobStore): Promise<void> {
  await withPreflightCancelRun(
    store,
    {
      variant: "secondary",
      setup: (runCtx) => {
        runCtx.state.createIssueCommentError = new Error("comment post failed");
      },
    },
    async (runCtx) => {
      await assertPreflightCancelledCleanup(runCtx, { expectStatus: true });
    }
  );
}

export type PreflightHoldVariant =
  "pending-suggestion" | "already-resolved" | "maintainer" | "superseded" | "status-throw";

export async function followUpPreflightCancelHoldVariants(
  store: ReviewJobStore,
  variant: PreflightHoldVariant
): Promise<void> {
  const ctxStatus = "jumi/opencode-review";
  await withPreflightCancelRun(
    store,
    {
      variant: "primary",
      setup: async (runCtx) => {
        if (variant === "maintainer") {
          runCtx.state.commitStatuses = [
            { id: 1, context: ctxStatus, status: "pending", description: "waiting on maintainer input" },
          ];
        } else if (variant === "already-resolved") {
          runCtx.state.commitStatuses = [
            { id: 1, context: ctxStatus, status: "success", description: "2 suggestions (follow-up completed)" },
          ];
        } else if (variant === "pending-suggestion") {
          runCtx.state.commitStatuses = [
            { id: 1, context: ctxStatus, status: "pending", description: "2 suggestions waiting for follow-up" },
          ];
        } else if (variant === "status-throw") {
          runCtx.state.commitStatusesError = new Error("status history read failed");
        } else {
          await markSuggestionHoldConsumed(
            runCtx.store.skipLatches,
            { owner: OWNER, repo: REPO, issueNumber: ISSUE },
            "olderhead",
            2
          );
        }
      },
    },
    async (runCtx) => {
      await assertPreflightCancelledCleanup(runCtx, { expectStatus: variant === "pending-suggestion" });
    }
  );
}
