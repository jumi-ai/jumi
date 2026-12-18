import { expect, test } from "bun:test";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { runOneShotJob } from "../src/job.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../src/pi_opencode_go.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { piShutdownInterruptsJob, releasePiShutdownLease } from "../src/pi_shutdown_contract.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { makeIssueApi, makeReviewApi } from "./fakes/forge.ts";
import { makeConfig, makeFile, makeIssueJob, makeJob, makeWorkerConfig } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs } from "./harness/temp.ts";

const GO_ENDPOINT = "https://opencode.ai/zen/go/v1";
const HEAD = "a".repeat(40);

function piDeployment() {
  const catalog: PiProfileCatalog = {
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
  return { mode: "pi" as const, catalog, allowlist: ["pi-go-spark"] };
}

async function makeAbortLoopback(onPrompt: () => void, opts: { abortText?: string; autoFinish?: boolean } = {}) {
  const api = {
    streamSimple(model: never, _context: never, streamOptions?: { signal?: AbortSignal }) {
      const stream = createAssistantMessageEventStream();
      onPrompt();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        const msg = {
          role: "assistant",
          content: [{ type: "text", text: opts.abortText ?? "Request was aborted" }],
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
          stopReason: "aborted",
          errorMessage: opts.abortText ?? "Request was aborted",
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: msg } as never);
        stream.push({ type: "done", reason: "aborted", message: msg } as never);
        stream.end(msg as never);
      };
      if (opts.autoFinish) setTimeout(finish, 5);
      else if (streamOptions?.signal?.aborted) finish();
      else streamOptions?.signal?.addEventListener("abort", finish, { once: true });
      return stream;
    },
    stream(model: never, context: never, options?: never) {
      return (this as unknown as { streamSimple: (m: never, c: never, o?: never) => never }).streamSimple(
        model,
        context,
        options
      );
    },
  };
  const provider = createProvider({
    id: "jumi-pi-shutdown-contract-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-shutdown-contract-loopback",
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
  const model = runtime.getModel("jumi-pi-shutdown-contract-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

function githubRepo() {
  return {
    name: "demo",
    full_name: "kirmanak/demo",
    html_url: "https://github.example/kirmanak/demo",
    clone_url: "https://github.example/kirmanak/demo.git",
    default_branch: "main",
    owner: { login: "kirmanak" },
    private: false,
  };
}

function githubPull() {
  return {
    number: 7,
    title: "Add feature",
    body: "PR body",
    state: "open" as const,
    html_url: "https://github.example/kirmanak/demo/pull/7",
    user: { login: "alice" },
    head: { ref: "feature", sha: HEAD, repo: { full_name: "kirmanak/demo", clone_url: githubRepo().clone_url } },
    base: { ref: "main", sha: "b".repeat(40) },
    merged: false,
    created_at: "",
    updated_at: "",
  };
}

function githubReviewApi() {
  return makeReviewApi({
    getRepo: async () => githubRepo() as never,
    getPR: async () => githubPull() as never,
    getPRFiles: async () => [makeFile({ filename: "src/demo.ts" })],
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }] as never,
  });
}

test("shutdown release predicate only scopes GitHub one-shot process shutdown", () => {
  const signal = new AbortController();
  expect(piShutdownInterruptsJob({ processShutdownSignal: signal.signal, forgeKind: "github", kind: "review" })).toBe(
    false
  );
  signal.abort();
  expect(piShutdownInterruptsJob({ processShutdownSignal: signal.signal, forgeKind: "github", kind: "review" })).toBe(
    true
  );
  expect(
    piShutdownInterruptsJob({ processShutdownSignal: signal.signal, forgeKind: "github", kind: "follow-up" })
  ).toBe(true);
  expect(
    piShutdownInterruptsJob({ processShutdownSignal: signal.signal, forgeKind: "github", kind: "implement" })
  ).toBe(false);
  expect(piShutdownInterruptsJob({ processShutdownSignal: signal.signal, forgeKind: "gitea", kind: "review" })).toBe(
    false
  );
});

test("strict shutdown release rereads refusal/rollback and never duplicates a lost ack", async () => {
  const makeStore = async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: HEAD, prNumber: 7 }));
    const leased = await store.lease("probe", 60_000);
    return { store, id: leased!.id };
  };
  const logs: string[] = [];
  {
    const { store, id } = await makeStore();
    let calls = 0;
    store.shutdownRelease = async () => {
      calls++;
      return false;
    };
    const readCalls: number[] = [];
    const originalGet = store.get.bind(store);
    store.get = async (jobId) => {
      readCalls.push(jobId);
      return originalGet(jobId);
    };
    const outcome = await releasePiShutdownLease({
      store,
      id,
      jobKey: "review:kirmanak/demo#7",
      leasedBy: "probe",
      logger: (m) => logs.push(m),
    });
    expect(outcome).toBe("still-leased");
    expect(calls).toBe(1);
    expect(readCalls).toEqual([id]);
    expect((await originalGet(id))?.state).toBe("leased");
  }
  {
    const { store, id } = await makeStore();
    let calls = 0;
    store.shutdownRelease = async () => {
      calls++;
      throw new Error("rollback");
    };
    const outcome = await releasePiShutdownLease({
      store,
      id,
      jobKey: "review:kirmanak/demo#7",
      leasedBy: "probe",
      logger: (m) => logs.push(m),
    });
    expect(outcome).toBe("still-leased");
    expect(calls).toBe(1);
    expect((await store.get(id))?.state).toBe("leased");
  }
  {
    const { store, id } = await makeStore();
    const original = store.shutdownRelease.bind(store);
    let calls = 0;
    store.shutdownRelease = async (jobId, leasedBy, now) => {
      calls++;
      await original(jobId, leasedBy, now);
      throw new Error("lost ack");
    };
    const outcome = await releasePiShutdownLease({
      store,
      id,
      jobKey: "review:kirmanak/demo#7",
      leasedBy: "probe",
      logger: (m) => logs.push(m),
    });
    expect(outcome).toBe("settled");
    expect(calls).toBe(1);
    expect((await store.get(id))?.state).toBe("queued");
    expect(await store.getJobReclaimTotals()).toContainEqual({
      kind: "review",
      reason: "shutdown_released",
      count: 1,
      leasedSeconds: expect.any(Number),
    });
  }
});

test("shutdownRelease refuses a cancelled row", async () => {
  const store = new MemoryReviewJobStore();
  await store.enqueue(makeJob());
  const leased = await store.lease("probe", 60_000);
  expect(await store.cancelQueuedForPull("kirmanak", "demo", 7)).toBe(0);
  expect(await store.isCancelRequested(leased!.id)).toBe(true);
  expect(await store.shutdownRelease(leased!.id, "probe")).toBe(false);
  const row = await store.get(leased!.id);
  expect(row?.state).toBe("leased");
  expect(row?.cancelRequested).toBe(true);
  expect(await store.getJobReclaimTotals()).toEqual([]);
});

test("pi github review SIGTERM mid-prompt releases the same row with one reclaim", async () => {
  const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
  try {
    await withTempDirs(["jumi-pi-shut-home-", "jumi-pi-shut-work-"], async (home, work) => {
      const checkout = `${work}/checkout`;
      await Bun.write(`${checkout}/src/demo.ts`, "old\n");
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob({ headSha: HEAD, prNumber: 7 }));
      const api = githubReviewApi();
      const controller = new AbortController();
      const started = Promise.withResolvers<void>();
      const seams: PiJobSeams = {
        sessionDepsFor: async () => {
          const { runtime, model } = await makeAbortLoopback(() => started.resolve(), {
            abortText: "Request was aborted",
          });
          return { modelRuntime: runtime, model, allowedFetchHosts: [] };
        },
        workdirForReview: checkout,
        sandboxAvailable: true,
      };
      const run = runOneShotJob({
        store,
        jobId: 1,
        engineConfig: makeConfig({
          workdir: work,
          home,
          harnessMode: "pi",
          forge: "github",
          giteaUrl: "https://github.example",
          opencodeWellKnownUrl: "disabled",
        }),
        workerConfig: makeWorkerConfig({
          workdir: work,
          home,
          harnessMode: "pi",
          forge: "github",
          opencodeWellKnownUrl: "disabled",
        }),
        api: api as never,
        logger: () => undefined,
        abortSignal: controller.signal,
        leasedBy: "probe",
        engineExtras: { piDeployment: piDeployment(), piSeams: seams },
      });
      await started.promise;
      controller.abort();
      const result = await run;
      expect(result.exitCode).toBe(0);
      const row = await store.get(1);
      expect(row?.id).toBe(1);
      expect(row?.state).toBe("queued");
      expect(row?.attempt).toBe(0);
      expect(row?.error).toBeNull();
      expect(api.callsTo("createPullReview")).toEqual([]);
      expect(
        api.callsTo("createCommitStatus").filter((c) => (c.args[3] as { state?: string })?.state === "failure")
      ).toEqual([]);
      expect(await store.getJobReclaimTotals()).toContainEqual({
        kind: "review",
        reason: "shutdown_released",
        count: 1,
        leasedSeconds: expect.any(Number),
      });
    });
  } finally {
    restore();
  }
}, 30_000);

test("pi github green-CI feedback follow-up SIGTERM mid-prompt releases the same row", async () => {
  const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
  try {
    await withTempDirs(["jumi-pi-shutw-home-", "jumi-pi-shutw-work-"], async (home, work) => {
      const workerDir = `${work}/worker`;
      await Bun.write(`${workerDir}/README.md`, "seed\n");
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: HEAD, delivery: "d1" }));
      const api = makeIssueApi({
        getRepo: async () => githubRepo() as never,
        getPR: async () => githubPull() as never,
        listIssueComments: async () =>
          [
            {
              id: 38022,
              body: [
                "<!-- jumi-review:kirmanak/demo#7 -->",
                "### Jumi review",
                "",
                `Reviewed commit: \`${HEAD}\``,
                "",
                "src/demo.ts:1: blocking: fix the null deref",
                "<!-- jumi-check: failure -->",
              ].join("\n"),
              user: { login: "jumi" },
              created_at: "",
              updated_at: "",
            },
          ] as never,
        listPullReviews: async () => [],
        listPullReviewComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }] as never,
        getRepoFile: async (_o: string, r: string) =>
          r === "jumi-config" ? ({ found: true, content: "automerge: true\n" } as never) : ({ found: false } as never),
      });
      const controller = new AbortController();
      const started = Promise.withResolvers<void>();
      const seams: PiJobSeams = {
        sessionDepsFor: async () => {
          const { runtime, model } = await makeAbortLoopback(() => started.resolve(), { abortText: "Request aborted" });
          return { modelRuntime: runtime, model, allowedFetchHosts: [] };
        },
        workdirForWorker: workerDir,
        sandboxAvailable: true,
      };
      const run = runOneShotJob({
        store,
        jobId: 1,
        engineConfig: makeConfig({
          workdir: work,
          home,
          harnessMode: "pi",
          forge: "github",
          giteaUrl: "https://github.example",
          opencodeWellKnownUrl: "disabled",
        }),
        workerConfig: makeWorkerConfig({
          workdir: work,
          home,
          harnessMode: "pi",
          forge: "github",
          opencodeWellKnownUrl: "disabled",
        }),
        api: api as never,
        logger: () => undefined,
        abortSignal: controller.signal,
        leasedBy: "probe",
        workerExtras: { piDeployment: piDeployment(), piSeams: seams },
      });
      await started.promise;
      controller.abort();
      const result = await run;
      expect(result.exitCode).toBe(0);
      const row = await store.get(1);
      expect(row?.state).toBe("queued");
      expect(row?.attempt).toBe(0);
      expect(row?.error).toBeNull();
      expect(api.callsTo("updatePullRequestBody")).toEqual([]);
      expect(api.callsTo("createIssueComment")).toEqual([]);
      expect(await store.getJobReclaimTotals()).toContainEqual({
        kind: "follow-up",
        reason: "shutdown_released",
        count: 1,
        leasedSeconds: expect.any(Number),
      });
    });
  } finally {
    restore();
  }
}, 30_000);

test("a result committed before release is recovered through publication, never released", async () => {
  const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
  try {
    await withTempDirs(["jumi-pi-shutc-home-", "jumi-pi-shutc-work-"], async (home, work) => {
      const checkout = `${work}/checkout`;
      await Bun.write(`${checkout}/src/demo.ts`, "old\n");
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob({ headSha: HEAD, prNumber: 7 }));
      const api = githubReviewApi();
      const controller = new AbortController();
      const started = Promise.withResolvers<void>();
      let committed = false;
      store.shutdownRelease = async () => {
        if (!committed) {
          committed = true;
          await store.saveResult(1, "probe", {
            kind: "markdown",
            markdown: `### Jumi review\n\nReviewed commit: \`${HEAD}\`\n\nLooks good\n<!-- jumi-check: success -->`,
            runner: "pi:pi-go-spark",
          });
        }
        return false;
      };
      const seams: PiJobSeams = {
        sessionDepsFor: async () => {
          const { runtime, model } = await makeAbortLoopback(() => started.resolve(), { abortText: "Request aborted" });
          return { modelRuntime: runtime, model, allowedFetchHosts: [] };
        },
        workdirForReview: checkout,
        sandboxAvailable: true,
      };
      const run = runOneShotJob({
        store,
        jobId: 1,
        engineConfig: makeConfig({
          workdir: work,
          home,
          harnessMode: "pi",
          forge: "github",
          giteaUrl: "https://github.example",
          opencodeWellKnownUrl: "disabled",
        }),
        workerConfig: makeWorkerConfig({
          workdir: work,
          home,
          harnessMode: "pi",
          forge: "github",
          opencodeWellKnownUrl: "disabled",
        }),
        api: api as never,
        logger: () => undefined,
        abortSignal: controller.signal,
        leasedBy: "probe",
        engineExtras: { piDeployment: piDeployment(), piSeams: seams },
      });
      await started.promise;
      controller.abort();
      const result = await run;
      expect(result.exitCode).toBe(0);
      const row = await store.get(1);
      expect(row?.state).toBe("succeeded");
      expect(api.callsTo("createPullReview")).toHaveLength(1);
      expect(await store.getJobReclaimTotals()).toEqual([]);
    });
  } finally {
    restore();
  }
}, 30_000);

test("the same SDK abort error without process shutdown never releases", async () => {
  const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
  try {
    await withTempDirs(["jumi-pi-shutn-home-", "jumi-pi-shutn-work-"], async (home, work) => {
      const checkout = `${work}/checkout`;
      await Bun.write(`${checkout}/src/demo.ts`, "old\n");
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob({ headSha: HEAD, prNumber: 7 }));
      const api = githubReviewApi();
      const seams: PiJobSeams = {
        sessionDepsFor: async () => {
          const { runtime, model } = await makeAbortLoopback(() => undefined, {
            abortText: "Request was aborted",
            autoFinish: true,
          });
          return { modelRuntime: runtime, model, allowedFetchHosts: [] };
        },
        workdirForReview: checkout,
        sandboxAvailable: true,
      };
      const result = await runOneShotJob({
        store,
        jobId: 1,
        engineConfig: makeConfig({
          workdir: work,
          home,
          harnessMode: "pi",
          forge: "github",
          giteaUrl: "https://github.example",
          opencodeWellKnownUrl: "disabled",
        }),
        workerConfig: makeWorkerConfig({
          workdir: work,
          home,
          harnessMode: "pi",
          forge: "github",
          opencodeWellKnownUrl: "disabled",
        }),
        api: api as never,
        logger: () => undefined,
        leasedBy: "probe",
        engineExtras: { piDeployment: piDeployment(), piSeams: seams },
      });
      expect(result.exitCode).toBe(0);
      const row = await store.get(1);
      expect(row?.error ?? "").not.toBeNull();
      expect(row?.error ?? "").toMatch(/retry|aborted/i);
      expect(await store.getJobReclaimTotals()).toEqual([]);
    });
  } finally {
    restore();
  }
}, 30_000);
