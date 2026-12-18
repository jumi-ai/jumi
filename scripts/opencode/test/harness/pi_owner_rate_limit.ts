import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { encodeCiPendingWait } from "../../src/ci.ts";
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
import { encodePiFinalRetryMarker } from "../../src/pi_final_retry.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../../src/pi_opencode_go.ts";
import type { PiProfileCatalog } from "../../src/pi_profiles.ts";
import type { PiDeployment } from "../../src/pi_runtime.ts";
import type { CheckPayload } from "../../src/ports.ts";
import type { ReviewJobRecord, ReviewJobStore } from "../../src/review_jobs.ts";
import { makeConfig, makeFile, makeJob, makeRepo, makeWorkerConfig } from "../fixtures.ts";
import { withEnv } from "./env.ts";
import { withTempDirs } from "./temp.ts";

const GO_ENDPOINT = "https://opencode.ai/zen/go/v1";
const OWNER = "kirmanak";
const REPO = "demo";
const HEAD = "headsha";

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
      scopes: ["public", "private"],
      sku: "contributor",
    },
  };
}

function piDeployment(): PiDeployment {
  return { mode: "pi", catalog: goCatalog(), allowlist: ["pi-go-spark"] };
}

type ScriptStep = { tool: string; args: Record<string, unknown> } | { text: string };

async function makeLoopback(steps: ScriptStep[]) {
  const queue = [...steps];
  const api = {
    streamSimple(model: never, _context: never) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const next = queue.shift() ?? { text: "done" };
        if ("text" in next) {
          const msg = {
            role: "assistant",
            content: [{ type: "text", text: next.text }],
            api: (model as { api: string }).api,
            provider: (model as { provider: string }).provider,
            model: (model as { id: string }).id,
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: Date.now(),
          };
          stream.push({ type: "start", partial: msg } as never);
          stream.push({ type: "done", reason: "stop", message: msg } as never);
          stream.end(msg as never);
          return;
        }
        const msg = {
          role: "assistant",
          content: [
            { type: "toolCall", id: `call-${Date.now()}-${Math.random()}`, name: next.tool, arguments: next.args },
          ],
          api: (model as { api: string }).api,
          provider: (model as { provider: string }).provider,
          model: (model as { id: string }).id,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "toolUse",
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: msg } as never);
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: msg } as never);
        stream.push({
          type: "toolcall_end",
          contentIndex: 0,
          toolCall: (msg.content as Array<never>)[0],
          partial: msg,
        } as never);
        stream.push({ type: "done", reason: "toolUse", message: msg } as never);
        stream.end(msg as never);
      });
      return stream;
    },
    stream(model: never, context: never) {
      return (this as unknown as { streamSimple: (model: never, context: never) => never }).streamSimple(
        model,
        context
      );
    },
  };
  const provider = createProvider({
    id: "jumi-pi-owner-rate-limit-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-owner-rate-limit-loopback",
        baseUrl: "http://127.0.0.1/loopback",
        input: [],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 16_000,
        maxTokens: 1_000,
      },
    ],
    auth: {
      apiKey: {
        name: "loopback",
        resolve: async () => ({ auth: { type: "apiKey", key: "loopback-key" }, source: "test" }),
      },
    },
    api: api as never,
  } as never);
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false } as never);
  (runtime as unknown as { registerNativeProvider: (p: unknown) => void }).registerNativeProvider(provider);
  const model = runtime.getModel("jumi-pi-owner-rate-limit-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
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

type LimitMode = "healthy" | "repo-limit" | "contents-limit" | "plain-403";

interface FakeState {
  mode: LimitMode;
  limitedCalls: number;
  ownerReads: string[];
  ownerReadsAfterLimit: string[];
  statuses: Array<{ state: string; description?: string }>;
  reviews: unknown[];
  writesThrowLimit: boolean;
  aliasMissing: boolean;
  nowMs: () => number;
  onRepoLimit?: () => Promise<void> | void;
  shouldLimitRepo?: () => boolean;
  jumiRepoCalls: number;
}

function recordOwnerRead(state: FakeState, read: string): void {
  state.ownerReads.push(read);
  if (state.limitedCalls > 0) state.ownerReadsAfterLimit.push(read);
}

function makeGitHubFake(state: FakeState) {
  return makeForgeApi({
    capabilities: FORGE_CAPABILITIES.github,
    getPRFiles: async () => [makeFile({ filename: "src/demo.ts" })],
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" as const }],
    listCheckRuns: async () => [],
    listActionJobs: async () => [],
    getRepo: async (owner: string, repo: string) => {
      recordOwnerRead(state, `getRepo:${repo}`);
      if (repo === ".jumi") {
        state.jumiRepoCalls++;
        const limitNow =
          state.mode === "repo-limit" && (state.shouldLimitRepo ? state.shouldLimitRepo() : state.jumiRepoCalls === 1);
        if (limitNow) {
          state.limitedCalls++;
          await state.onRepoLimit?.();
          throw primary403(state.nowMs(), state.nowMs() + 120_000);
        }
        if (state.mode === "plain-403") throw plain403();
        if (state.mode === "contents-limit") {
          return makeRepo({ private: false, name: ".jumi", full_name: `${owner}/.jumi`, default_branch: "main" });
        }
        throw notFound(".jumi");
      }
      if (repo === "jumi-config") {
        if (state.aliasMissing) throw notFound("jumi-config");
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
      recordOwnerRead(state, `getRepoFile:${repo}`);
      if (repo === ".jumi") {
        if (state.mode === "contents-limit") {
          state.limitedCalls++;
          throw secondary429(state.nowMs(), 90);
        }
        throw notFound(".jumi");
      }
      if (repo === "jumi-config") {
        if (state.aliasMissing) throw notFound("jumi-config");
        return { found: true, content: "automerge: true\n" };
      }
      return { found: false };
    },
    createCommitStatus: async (_o: string, _r: string, _sha: string, payload: CheckPayload) => {
      state.statuses.push({ state: payload.state, description: payload.description });
      if (state.writesThrowLimit) {
        state.limitedCalls++;
        throw primary403(state.nowMs(), state.nowMs() + 120_000);
      }
      return payload;
    },
    createPullReview: async (_o: string, _r: string, _n: number, review: unknown) => {
      if (state.writesThrowLimit) {
        state.limitedCalls++;
        throw primary403(state.nowMs(), state.nowMs() + 120_000);
      }
      state.reviews.push(review);
      return { id: 1 };
    },
  });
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
  requiredOwners?: string[];
}

function sessionCount(ctx: RunContext): number {
  return ctx.sessions.count;
}

async function seed(store: ReviewJobStore): Promise<number> {
  await store.enqueue(makeJob({ owner: OWNER, repo: REPO, headSha: HEAD, prNumber: 7, delivery: "owner-limit" }));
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
    writesThrowLimit?: boolean;
    aliasMissing?: boolean;
    requiredOwners?: string[];
    onRepoLimit?: () => Promise<void> | void;
    shouldLimitRepo?: () => boolean;
  }
): Promise<RunContext> {
  const jobId = await seed(store);
  const now = { ms: opts.baseNow };
  const state: FakeState = {
    mode: opts.mode,
    limitedCalls: 0,
    ownerReads: [],
    ownerReadsAfterLimit: [],
    statuses: [],
    reviews: [],
    writesThrowLimit: opts.writesThrowLimit === true,
    aliasMissing: opts.aliasMissing === true,
    nowMs: () => now.ms,
    ...(opts.onRepoLimit ? { onRepoLimit: opts.onRepoLimit } : {}),
    ...(opts.shouldLimitRepo ? { shouldLimitRepo: opts.shouldLimitRepo } : {}),
    jumiRepoCalls: 0,
  };
  const api = makeGitHubFake(state);
  const ctx = {
    store,
    api,
    state,
    jobId,
    checkout: "",
    workdir: "",
    now,
    sessions: { count: 0 },
    ...(opts.requiredOwners ? { requiredOwners: opts.requiredOwners } : {}),
  };
  return ctx;
}

async function runJob(ctx: RunContext, store: ReviewJobStore = ctx.store) {
  return runOneShotJob({
    store,
    jobId: ctx.jobId,
    engineConfig: makeConfig({
      workdir: ctx.workdir,
      home: ctx.workdir,
      forge: "github",
      harnessMode: "pi",
      opencodeWellKnownUrl: "disabled",
      ...(ctx.requiredOwners ? { configRequiredOwners: ctx.requiredOwners } : {}),
    }),
    workerConfig: makeWorkerConfig({
      workdir: ctx.workdir,
      home: ctx.workdir,
      forge: "github",
      harnessMode: "pi",
      opencodeWellKnownUrl: "disabled",
    }),
    api: ctx.api as never,
    engineExtras: {
      now: () => ctx.now.ms,
      piDeployment: piDeployment(),
      piSeams: {
        sandboxAvailable: true,
        workdirForReview: ctx.checkout,
        sessionDepsFor: async () => {
          ctx.sessions.count++;
          const { runtime, model } = await makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success" } }]);
          return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
        },
      },
    },
  });
}

async function withRunDirs<T>(ctx: Omit<RunContext, "checkout" | "workdir">, run: (ctx: RunContext) => Promise<T>) {
  return withTempDirs(["jumi-pi-owner-"], async (workdir) => {
    const checkout = join(workdir, "checkout");
    await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
    return run({ ...ctx, workdir, checkout });
  });
}

function assertWaitingRow(row: ReviewJobRecord | undefined, expectedCount: number, nowMs: number) {
  if (!row) throw new Error("row missing");
  if (row.state !== "queued") throw new Error(`expected queued, got ${row.state}`);
  if (!isGithubRateLimitWaitMarker(row.error)) throw new Error(`expected rate-limit wait marker, got ${row.error}`);
  if (!row.error?.startsWith(`github-rate-limit-wait:${expectedCount}:`)) {
    throw new Error(`expected count ${expectedCount}, got ${row.error}`);
  }
  if (row.leasedUntil == null || row.leasedUntil <= nowMs) throw new Error("expected a future due time");
  if (row.attempt !== 0) throw new Error(`expected attempt 0, got ${row.attempt}`);
  if (row.resultMarkdown != null || row.resultReason != null) throw new Error("unexpected saved result");
}

export async function primaryRepoLimitDefersAndDueReviewRuns(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { mode: "repo-limit", baseNow });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`unexpected exit ${first.exitCode}: ${first.reason}`);
      const row = await store.get(runCtx.jobId);
      assertWaitingRow(row, 1, baseNow);
      if (runCtx.state.limitedCalls !== 1) throw new Error(`expected 1 limited call, got ${runCtx.state.limitedCalls}`);
      if (runCtx.state.ownerReads.at(-1) !== "getRepo:.jumi") {
        throw new Error(`unexpected owner reads: ${runCtx.state.ownerReads.join(",")}`);
      }
      if (runCtx.state.ownerReadsAfterLimit.length !== 0) {
        throw new Error(`reads after limit: ${runCtx.state.ownerReadsAfterLimit.join(",")}`);
      }
      if (runCtx.state.statuses.length !== 0) throw new Error("failure status posted while waiting");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran while waiting");
      if (runCtx.api.callsTo("createPullReview").length !== 0) throw new Error("review published while waiting");
      const dueBefore = row?.leasedUntil ?? baseNow;

      // No early lease inside the wait window.
      const readsBeforeEarly = runCtx.state.ownerReads.length;
      const early = await runJob(runCtx);
      if (early.exitCode !== 0) throw new Error(`early run exit ${early.exitCode}`);
      if (runCtx.state.ownerReads.length !== readsBeforeEarly)
        throw new Error("owner read happened inside wait window");
      if ((await store.get(runCtx.jobId))?.state !== "queued") throw new Error("row left queued inside wait");

      // Same-head pending-CI enqueue then CI completion must leave the wait intact.
      const enqueued = await store.enqueue(
        makeJob({ owner: OWNER, repo: REPO, headSha: HEAD, prNumber: 7, delivery: "ci-pending" }),
        {
          waitUntilMs: baseNow + 24 * 60 * 60 * 1000,
          waitMarker: encodeCiPendingWait(baseNow),
          nowMs: baseNow,
        }
      );
      if (enqueued.queued) throw new Error("same-head pending enqueue created a row");
      const afterPending = await store.get(runCtx.jobId);
      if (afterPending?.error !== row?.error || afterPending?.leasedUntil !== row?.leasedUntil) {
        throw new Error("pending-CI enqueue changed the rate-limit wait");
      }
      const completed = await store.enqueue(
        makeJob({ owner: OWNER, repo: REPO, headSha: HEAD, prNumber: 7, delivery: "ci-complete" })
      );
      if (completed.queued) throw new Error("same-head CI completion enqueue created a row");
      const afterComplete = await store.get(runCtx.jobId);
      if (afterComplete?.error !== row?.error || afterComplete?.leasedUntil !== row?.leasedUntil) {
        throw new Error("CI completion enqueue changed the rate-limit wait");
      }

      // When due and healthy, the same row runs one ordinary review.
      runCtx.state.mode = "healthy";
      runCtx.now.ms = dueBefore + 1_000;
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`due run exit ${due.exitCode}: ${due.reason}`);
      const finalRow = await store.get(runCtx.jobId);
      if (finalRow?.state !== "succeeded") throw new Error(`expected succeeded, got ${finalRow?.state}`);
      if (finalRow?.id !== runCtx.jobId) throw new Error("row replaced");
      if (sessionCount(runCtx) !== 1) throw new Error(`expected one Pi session, got ${sessionCount(runCtx)}`);
      const rows = await store.listInflight(10);
      if (rows.length !== 0) throw new Error("row still in flight after due review");
      const all = await store.listRowsForNumber(OWNER, REPO, 7, 10);
      if (all.length !== 1) throw new Error(`expected one row, got ${all.length}`);
    });
  });
}

export async function secondaryContentsLimitDefersWithHealthyAlias(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { mode: "contents-limit", baseNow });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`unexpected exit ${first.exitCode}: ${first.reason}`);
      const row = await store.get(runCtx.jobId);
      assertWaitingRow(row, 1, baseNow);
      if (runCtx.state.limitedCalls !== 1) throw new Error(`expected 1 limited call, got ${runCtx.state.limitedCalls}`);
      if (runCtx.state.ownerReads.at(-1) !== "getRepoFile:.jumi") {
        throw new Error(`unexpected owner reads: ${runCtx.state.ownerReads.join(",")}`);
      }
      if (runCtx.state.ownerReadsAfterLimit.length !== 0) {
        throw new Error(`reads after limit: ${runCtx.state.ownerReadsAfterLimit.join(",")}`);
      }
      if (runCtx.state.statuses.length !== 0) throw new Error("failure status posted while waiting");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran while waiting");
      if (runCtx.api.callsTo("createPullReview").length !== 0) throw new Error("review published while waiting");
      if (runCtx.state.ownerReadsAfterLimit.some((read) => read.endsWith(":jumi-config"))) {
        throw new Error("alias was read after the limit");
      }
    });
  });
}

export async function cancellationWinsOnRateLimit(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    let cancelDuringLimit = false;
    const ctx = await makeContext(store, {
      mode: "repo-limit",
      baseNow,
      onRepoLimit: async () => {
        if (!cancelDuringLimit) return;
        await store.cancelQueuedForPull(OWNER, REPO, 7);
      },
    });
    cancelDuringLimit = true;
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx);
      if (result.exitCode !== 0) throw new Error(`unexpected exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "cancelled") throw new Error(`expected cancelled, got ${row?.state}`);
      if (row?.cancelRequested) throw new Error("cancel flag stayed set");
      if (row?.leasedBy != null) throw new Error("lease stayed held");
      if (isGithubRateLimitWaitMarker(row?.error)) throw new Error("cancelled row kept a wait marker");
      if (runCtx.state.statuses.length !== 0) throw new Error("failure status posted for cancelled row");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran for cancelled row");
    });
  });
}

export async function cancellationRacingRequeueStillWins(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      mode: "repo-limit",
      baseNow,
      onRepoLimit: async () => {
        await store.cancelQueuedForPull(OWNER, REPO, 7);
      },
    });
    // Simulate the cancel landing after the tick's pre-requeue check: the
    // first isCancelRequested read sees false, so requeueInfra must refuse
    // the cancel-requested lease and the retry of the check cancels the row.
    let cancelChecks = 0;
    const racing = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "isCancelRequested") {
          return async (id: number) => {
            cancelChecks++;
            if (cancelChecks === 1) return false;
            return target.isCancelRequested(id);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ReviewJobStore;
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx, racing);
      if (result.exitCode !== 0) throw new Error(`unexpected exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (cancelChecks < 2) throw new Error(`expected the cancel check to retry, got ${cancelChecks} checks`);
      if (row?.state !== "cancelled") throw new Error(`expected cancelled, got ${row?.state}`);
      if (row?.cancelRequested) throw new Error("cancel flag stayed set");
      if (row?.leasedBy != null) throw new Error("lease stayed held");
      if (isGithubRateLimitWaitMarker(row?.error)) throw new Error("cancelled row kept a wait marker");
      if (runCtx.state.statuses.length !== 0) throw new Error("failure status posted for cancelled row");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran for cancelled row");
    });
  });
}

export async function finalRetryOwnerLimitKeepsSafeSkip(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    let limitArmed = false;
    const ctx = await makeContext(store, {
      mode: "repo-limit",
      baseNow,
      shouldLimitRepo: () => limitArmed,
    });
    // Arm the limit when the final-retry handler consumes its spent marker,
    // so the gate's owner check and earlier owner reads stay healthy and the
    // rate limit hits the ordinary review's own owner check.
    const armed = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "requeueInfra") {
          return async (id: number, leasedBy: string, backoffMs: number, marker: string, ...rest: unknown[]) => {
            if (marker.startsWith("pi-final-retry:spent:")) limitArmed = true;
            return (
              target.requeueInfra as (
                id: number,
                leasedBy: string,
                backoffMs: number,
                marker: string,
                ...rest: unknown[]
              ) => Promise<boolean>
            )(id, leasedBy, backoffMs, marker, ...rest);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ReviewJobStore;
    await withRunDirs(ctx, async (runCtx) => {
      const leased = await store.lease("final-setup", 60_000, new Date(baseNow - 10_000), ["review"] as never);
      if (!leased || leased.id !== runCtx.jobId) throw new Error("setup lease failed");
      const marker = encodePiFinalRetryMarker({
        phase: "pending",
        count: 8,
        firstFailAt: baseNow - 60_000,
        dueAt: baseNow,
        latestAt: baseNow + 10 * 60_000,
        status: 503,
        cause: "provider HTTP 503",
      });
      const requeued = await store.requeueInfra(runCtx.jobId, "final-setup", 0, marker, new Date(baseNow - 1_000));
      if (!requeued) throw new Error("setup requeue failed");
      const result = await runJob(runCtx, armed);
      if (result.exitCode !== 0) throw new Error(`unexpected exit ${result.exitCode}: ${result.reason}`);
      if (runCtx.state.limitedCalls === 0) throw new Error("expected a limited owner read");
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "skipped") throw new Error(`expected skipped, got ${row?.state}`);
      const reason = row?.resultReason ?? "";
      if (!reason.includes("kirmanak/.jumi/.jumi.yml could not be read")) {
        throw new Error(`unexpected final-retry denial reason: ${reason}`);
      }
      if (reason.includes("GitHub API") || reason.includes("api.github.com") || reason.includes("403")) {
        throw new Error(`raw forge error leaked into result reason: ${reason}`);
      }
      if (isGithubRateLimitWaitMarker(row?.error)) {
        throw new Error("final-retry row wrote an ordinary review wait marker");
      }
      if (runCtx.state.statuses.length !== 1 || runCtx.state.statuses[0]?.state !== "failure") {
        throw new Error(`expected one failure status, got ${JSON.stringify(runCtx.state.statuses)}`);
      }
      const description = runCtx.state.statuses[0]?.description ?? "";
      if (!description.includes("kirmanak/.jumi/.jumi.yml could not be read")) {
        throw new Error(`unexpected status description: ${description}`);
      }
      if (description.includes("GitHub API") || description.includes("api.github.com") || description.includes("403")) {
        throw new Error(`raw forge error leaked into status description: ${description}`);
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on final-retry owner denial");
    });
  });
}

export async function exhaustionSavesTerminalRateLimitError(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { mode: "repo-limit", baseNow, writesThrowLimit: true });
    await withRunDirs(ctx, async (runCtx) => {
      // 23 prior hits: this hit is the 24th and exhausts the wait budget.
      const leased = await store.lease("exhaust-setup", 60_000, new Date(baseNow - 10_000), ["review"] as never);
      if (!leased || leased.id !== runCtx.jobId) throw new Error("setup lease failed");
      const prev = encodeGithubRateLimitMarker(23, baseNow - 60_000, baseNow - 30_000);
      const requeued = await store.requeueInfra(runCtx.jobId, "exhaust-setup", 0, prev, new Date(baseNow - 1_000));
      if (!requeued) throw new Error("setup requeue failed");

      const result = await runJob(runCtx);
      if (result.exitCode !== 0) throw new Error(`unexpected exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "failed") throw new Error(`expected failed, got ${row?.state}`);
      if (row?.error !== GITHUB_RATE_LIMIT_EXHAUSTED_REASON) throw new Error(`unexpected error: ${row?.error}`);
      if (row?.resultReason !== GITHUB_RATE_LIMIT_EXHAUSTED_REASON) {
        throw new Error(`unexpected resultReason: ${row?.resultReason}`);
      }
      if (row?.attempt !== 0) throw new Error(`attempt changed: ${row?.attempt}`);
      if (isGithubRateLimitWaitMarker(row?.error)) throw new Error("exhausted row kept a wait marker");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on exhaustion");
      const all = await store.listRowsForNumber(OWNER, REPO, 7, 10);
      if (all.length !== 1) throw new Error(`replacement row created: ${all.length}`);
    });
  });
}

export async function failedDeferLeavesLeaseRecovery(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { mode: "repo-limit", baseNow });
    const failing = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "requeueInfra") {
          return async () => false;
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ReviewJobStore;
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx, failing);
      if (result.exitCode !== 0) throw new Error(`unexpected exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "leased") throw new Error(`expected leased for recovery, got ${row?.state}`);
      if (row?.leasedBy != null) throw new Error("refused defer kept the lease owner");
      if (row?.leasedUntil == null || row.leasedUntil >= baseNow) throw new Error("lease was not expired");
      if (isGithubRateLimitWaitMarker(row?.error)) throw new Error("refused defer wrote a wait marker");
      if (runCtx.state.statuses.length !== 0) throw new Error("failure status posted after refused defer");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran after refused defer");
      const all = await store.listRowsForNumber(OWNER, REPO, 7, 10);
      if (all.length !== 1) throw new Error(`replacement row created: ${all.length}`);
      const reclaimed = await store.reclaimExpired(2, new Date(baseNow + 1_000), 1_000, ["review"] as never);
      if (reclaimed.requeued.length !== 1) throw new Error("normal lease recovery did not requeue the row");
    });
  });
}

export async function requiredOwnerMissingStillDenies(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, {
      mode: "healthy",
      baseNow,
      aliasMissing: true,
      requiredOwners: [OWNER],
    });
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx);
      if (result.exitCode !== 0) throw new Error(`unexpected exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "skipped") throw new Error(`expected skipped, got ${row?.state}`);
      if (!(row?.resultReason ?? "").includes("could not be read: missing file")) {
        throw new Error(`unexpected required-owner reason: ${row?.resultReason}`);
      }
      if (isGithubRateLimitWaitMarker(row?.error)) throw new Error("required-owner denial wrote a wait marker");
      if (runCtx.state.statuses.length !== 1 || runCtx.state.statuses[0]?.state !== "failure") {
        throw new Error(`expected one failure status, got ${JSON.stringify(runCtx.state.statuses)}`);
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on required-owner denial");
    });
  });
}

export async function plain403StillDenies(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { mode: "plain-403", baseNow });
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx);
      if (result.exitCode !== 0) throw new Error(`unexpected exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "skipped") throw new Error(`expected skipped, got ${row?.state}`);
      if (!(row?.resultReason ?? "").includes("kirmanak/.jumi/.jumi.yml could not be read")) {
        throw new Error(`unexpected denial reason: ${row?.resultReason}`);
      }
      if (isGithubRateLimitWaitMarker(row?.error)) throw new Error("plain 403 wrote a wait marker");
      if (runCtx.state.statuses.length !== 1 || runCtx.state.statuses[0]?.state !== "failure") {
        throw new Error(`expected one failure status, got ${JSON.stringify(runCtx.state.statuses)}`);
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on plain 403 denial");
    });
  });
}
