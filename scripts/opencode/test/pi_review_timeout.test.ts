import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { makeReviewApi } from "../src/forge_fake.ts";
import { encodePiFinalRetryMarker } from "../src/pi_final_retry.ts";
import { type PiJobSeams, piSessionToAdapterResult } from "../src/pi_jobs.ts";
import {
  formatPiReviewTimeoutReason,
  isPiReviewTimeoutReason,
  PI_HARNESS_AMBIENT_DESTINATION,
  PI_HARNESS_CODEMODE_ESCAPE,
} from "../src/pi_profiles.ts";
import { runPiReviewAttempt } from "../src/pi_review.ts";
import type { ReviewApi } from "../src/ports.ts";
import { publishReviewResult } from "../src/review.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { ReviewVerdictStore } from "../src/review_verdict_store.ts";
import { processEngineTick } from "../src/server.ts";
import { makeConfig, makeFile, makeJob, makePR } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";

async function timeoutLoopback(kind: "turn" | "blank" | "stall") {
  let calls = 0;
  const api = {
    streamSimple(
      model: never,
      _context: never,
      options?: { signal?: AbortSignal; onResponse?: (response: unknown, m: unknown) => unknown }
    ) {
      calls++;
      const stream = createAssistantMessageEventStream();
      const signal = options?.signal;
      const abort = () => {
        void options?.onResponse?.({ status: 200, headers: new Headers() }, model);
        const msg = {
          role: "assistant",
          content: [{ type: "text", text: kind === "turn" ? "Request was aborted" : "" }],
          api: (model as { api: string }).api,
          provider: (model as { provider: string }).provider,
          model: (model as { id: string }).id,
          usage: {
            input: 3,
            output: 2,
            cacheRead: 1,
            cacheWrite: 0,
            totalTokens: 6,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "aborted",
          ...(kind === "turn" ? { errorMessage: "Request was aborted" } : {}),
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: msg } as never);
        stream.push({ type: "done", reason: "aborted", message: msg } as never);
        stream.end(msg as never);
      };
      if (kind === "stall") {
        // Only reached when an abort was missed before the prompt started;
        // settle shortly so the regression fails instead of hanging.
        const fallback = setTimeout(abort, 100);
        signal?.addEventListener("abort", () => clearTimeout(fallback), { once: true });
      } else if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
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
    id: "jumi-timeout-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-timeout-loopback",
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
  const model = runtime.getModel("jumi-timeout-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model, calls: () => calls };
}

function changedStore() {
  return new ReviewVerdictStore({
    changedFiles: [{ filename: "src/a.ts", patch: "@@ -1,0 +1,1 @@\n+line\n" }],
  });
}

const GDP = {
  mode: "pi" as const,
  catalog: {
    "pi-go-spark": {
      provider: "opencode-go",
      model: "muse-spark-1.3-contributor",
      endpoint: "https://opencode.ai/zen/go/v1",
      fundingPool: "go-pool",
      payer: "go-subscription",
      credentialRef: "env:EXAMPLE_GO_KEY",
      scopes: ["public" as const],
      sku: "contributor",
    },
  },
  allowlist: ["pi-go-spark"],
};

async function timeoutTickFixture(
  opts: {
    store?: MemoryReviewJobStore;
    forge?: "gitea" | "github";
    prepareApi?: (api: ReturnType<typeof makeReviewApi>) => void;
  } = {}
) {
  const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-timeout-tick-"));
  const checkout = join(workdir, "checkout");
  await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
  const { runtime, model, calls } = await timeoutLoopback("turn");
  const store = opts.store ?? new MemoryReviewJobStore();
  if (!opts.store) await store.enqueue(makeJob());
  const api = makeReviewApi({
    getRepo: async () => ({
      name: "demo",
      full_name: "kirmanak/demo",
      html_url: "https://gitea.example/kirmanak/demo",
      clone_url: "https://gitea.example/kirmanak/demo.git",
      default_branch: "main",
      owner: { login: "kirmanak" },
      private: false,
    }),
    getPRFiles: async () => [makeFile()],
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
  });
  opts.prepareApi?.(api);
  const config = makeConfig({
    workdir,
    home: workdir,
    forge: opts.forge ?? "gitea",
    harnessMode: "pi",
    opencodeTimeoutMs: 30,
    opencodeTimeoutMaxMs: 30,
  });
  let sessions = 0;
  const logs: string[] = [];
  const piSeams: PiJobSeams = {
    sandboxAvailable: true,
    workdirForReview: checkout,
    sessionDepsFor: async () => {
      sessions++;
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
    },
  };
  const extras = { piDeployment: GDP, piSeams };
  return {
    workdir,
    store,
    api,
    config,
    extras,
    logs,
    calls,
    sessions: () => sessions,
    cleanup: () => rm(workdir, { recursive: true, force: true }),
  };
}

describe("pi review timeout", () => {
  test("timer expiry reports the effective limit for an aborted turn with HTTP 200 and usage", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-timeout-"));
    try {
      const { runtime, model, calls } = await timeoutLoopback("turn");
      const logs: string[] = [];
      const store = changedStore();
      const result = await runPiReviewAttempt({
        workdir,
        prompt: "review",
        store,
        modelRuntime: runtime,
        model,
        logger: (line) => logs.push(line),
        routeName: "pi-timeout-route",
        timeoutMs: 30,
      });
      expect(formatPiReviewTimeoutReason(7 * 60_000)).toBe(
        "Incomplete review: timed out after 7 min. Narrow or split the diff and push a new revision."
      );
      const expected = formatPiReviewTimeoutReason(30);
      expect(result.status).toBe("incomplete");
      expect(result.reason).toBe(expected);
      expect(result.timedOut).toBe(true);
      expect(result.timeoutMs).toBe(30);
      expect(result.provider.stopReason).toBe("aborted");
      expect(result.provider.status).toBe(200);
      expect(result.provider.usage?.inputTokens).toBe(3);
      expect(result.provider.errorMessage).toBe("Request was aborted");
      expect(result.reason).not.toContain("Request was aborted");
      expect(calls()).toBe(1);
      const diag = logs.find((line) => line.includes("[diag] pi review attempt"));
      expect(diag).toContain("route=pi-timeout-route");
      expect(diag).toContain("stop=aborted");
      expect(diag).toContain("providerStatus=200");
      expect(diag).toContain(`reason=${expected}`);

      const adapted = piSessionToAdapterResult(result.status, result.reason, "x", result.provider);
      expect(adapted.kind).toBe("provider-failure");
      if (adapted.kind !== "provider-failure") throw new Error("expected provider-failure");
      expect(adapted.message).toBe(expected);
      expect(adapted.retryable).toBe(false);
      expect(adapted.providerStatus).toBe(200);
      expect(adapted.usage).toEqual({ inputTokens: 3, outputTokens: 2, cachedInputTokens: 1, cacheWriteTokens: 0 });
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("blank aborted turn with no assistant error still reports timeout", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-timeout-"));
    try {
      const { runtime, model } = await timeoutLoopback("blank");
      const store = changedStore();
      const result = await runPiReviewAttempt({
        workdir,
        prompt: "review",
        store,
        modelRuntime: runtime,
        model,
        routeName: "pi-timeout-route",
        timeoutMs: 30,
      });
      expect(result.timedOut).toBe(true);
      expect(result.reason).toBe(formatPiReviewTimeoutReason(30));
      expect(isPiReviewTimeoutReason(result.reason)).toBe(true);
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("identical provider text without timer expiry stays a provider failure", () => {
    const expected = formatPiReviewTimeoutReason(30 * 60_000);
    const adapted = piSessionToAdapterResult(
      "incomplete",
      "Incomplete review: provider aborted: Request was aborted",
      "x",
      { stopReason: "aborted", errorMessage: "Request was aborted", status: 200 }
    );
    expect(adapted.kind).toBe("provider-failure");
    if (adapted.kind !== "provider-failure") throw new Error("expected provider-failure");
    expect(adapted.message).not.toBe(expected);
    expect(adapted.retryable).toBe(false);
  });

  test("caller cancellation and guard failures take precedence over timeout evidence", () => {
    const cancelled = piSessionToAdapterResult(
      "incomplete",
      "Incomplete review: aborted",
      "x",
      { stopReason: "aborted", errorMessage: "Request was aborted", status: 200, abortedByCaller: true },
      { timedOut: true, timeoutMs: 30 * 60_000 }
    );
    expect(cancelled.kind).toBe("cancelled");

    for (const guard of [PI_HARNESS_CODEMODE_ESCAPE, PI_HARNESS_AMBIENT_DESTINATION]) {
      const adapted = piSessionToAdapterResult(
        "incomplete",
        guard,
        "x",
        { stopReason: "aborted", errorMessage: "Request was aborted", status: 200 },
        { timedOut: true, timeoutMs: 30 * 60_000 }
      );
      expect(adapted.kind).toBe("provider-failure");
      if (adapted.kind !== "provider-failure") throw new Error("expected provider-failure");
      expect(adapted.message).toBe(guard);
    }
  });

  test("timeout tick persists the timeout reason and stamp, blocks the head, and publishes no verdict", async () => {
    const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    for (const forge of ["gitea", "github"] as const) {
      const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-timeout-tick-"));
      try {
        const checkout = join(workdir, "checkout");
        await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
        const { runtime, model, calls } = await timeoutLoopback("turn");
        const store = new MemoryReviewJobStore();
        await store.enqueue(makeJob());
        let sessions = 0;
        const api = makeReviewApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPRFiles: async () => [makeFile()],
          listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
        });
        const config = makeConfig({
          workdir,
          home: workdir,
          forge,
          harnessMode: "pi",
          opencodeTimeoutMs: 30,
          opencodeTimeoutMaxMs: 30,
        });
        const logs: string[] = [];
        const tick = await processEngineTick(
          store,
          config,
          api as unknown as ReviewApi,
          "engine-1",
          {
            piDeployment: {
              mode: "pi",
              catalog: {
                "pi-go-spark": {
                  provider: "opencode-go",
                  model: "muse-spark-1.3-contributor",
                  endpoint: "https://opencode.ai/zen/go/v1",
                  fundingPool: "go-pool",
                  payer: "go-subscription",
                  credentialRef: "env:EXAMPLE_GO_KEY",
                  scopes: ["public"],
                  sku: "contributor",
                },
              },
              allowlist: ["pi-go-spark"],
            },
            piSeams: {
              sandboxAvailable: true,
              workdirForReview: checkout,
              sessionDepsFor: async () => {
                sessions++;
                return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
              },
            },
          },
          (line) => logs.push(String(line))
        );
        expect(tick).toBe("processed");
        const reason = formatPiReviewTimeoutReason(30);
        const row = await store.get(1);
        expect(row?.state).toBe("failed");
        expect(row?.error).toBe(reason);
        expect(row?.resultReason).toBe(reason);
        expect(row?.harnessMode).toBe("pi");
        expect(row?.piOutcome).toBe("provider-failure");
        expect(row?.piProfile).toBe("pi-go-spark");
        expect(row?.piTokensInput).toBe(3);
        expect(row?.piTokensOutput).toBe(2);
        expect(row?.resultMarkdown).toBeNull();
        const statuses = api.callsTo("createCommitStatus");
        expect(statuses.length).toBeGreaterThan(0);
        expect(statuses.at(-1)?.args[3]).toMatchObject({ state: "failure", description: reason });
        expect(api.callsTo("createPullReview")).toHaveLength(0);
        expect(api.callsTo("createIssueComment")).toHaveLength(0);
        expect(sessions).toBe(1);
        expect(calls()).toBe(1);
        expect(logs.some((line) => line.includes(`reason=${reason}`))).toBe(true);
        expect(await processEngineTick(store, config, api as unknown as ReviewApi, "engine-1", {})).toBe("idle");
        expect(calls()).toBe(1);
      } finally {
        await rm(workdir, { recursive: true, force: true });
      }
    }
    restore();
  });

  test("timeout publication only reports against open, unmerged, matching head and otherwise recovers", async () => {
    const reason = formatPiReviewTimeoutReason(30 * 60_000);
    const baseApi = (pr: unknown) =>
      makeReviewApi({ getPR: async () => pr as never, listCommitStatuses: async () => [] });
    const publish = (api: ReturnType<typeof baseApi>) =>
      publishReviewResult({
        api,
        owner: "kirmanak",
        repo: "demo",
        prNumber: 7,
        expectedHeadSha: "headsha",
        botUsername: "jumi",
        error: reason,
        logger: () => undefined,
      });

    const open = baseApi(makePR());
    const published = await publish(open);
    expect(published).toEqual({ status: "skipped", reason });
    const failure = open
      .callsTo("createCommitStatus")
      .map((call) => call.args[3] as { state: string; description?: string })
      .find((status) => status.state === "failure");
    expect(failure?.description).toBe(reason);

    const closed = baseApi(makePR({ state: "closed" }));
    expect(await publish(closed)).toEqual({ status: "skipped", reason: "PR is closed" });
    expect(
      closed
        .callsTo("createCommitStatus")
        .some((call) => (call.args[3] as { description?: string }).description === reason)
    ).toBe(false);

    const merged = baseApi(makePR({ merged: true }));
    expect(await publish(merged)).toEqual({ status: "skipped", reason: "PR is already merged" });

    const changed = baseApi({ ...makePR(), head: { ...makePR().head, sha: "newsha" } });
    expect(await publish(changed)).toEqual({
      status: "skipped",
      reason: "PR head changed from headsha to newsha",
    });
    expect(
      changed
        .callsTo("createCommitStatus")
        .some((call) => (call.args[3] as { description?: string }).description === reason)
    ).toBe(false);

    const missingHead = baseApi({ ...makePR(), head: {} });
    await expect(publish(missingHead)).rejects.toThrow("PR head unreadable");
    expect(missingHead.callsTo("createCommitStatus")).toHaveLength(0);

    const missingPr = baseApi(undefined);
    await expect(publish(missingPr)).rejects.toThrow("PR unreadable");
    expect(missingPr.callsTo("createCommitStatus")).toHaveLength(0);

    const failedRead = makeReviewApi({
      getPR: async () => {
        throw new Error("forge down");
      },
    });
    await expect(publish(failedRead)).rejects.toThrow("forge down");
    expect(failedRead.callsTo("createCommitStatus")).toHaveLength(0);
  });

  test("committed timeout save with lost acknowledgement publishes once and never reruns inference", async () => {
    const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const fixture = await timeoutTickFixture();
    try {
      const original = fixture.store.saveResult.bind(fixture.store);
      let timeoutSaves = 0;
      fixture.store.saveResult = async (id, leasedBy, result) => {
        if (result.kind === "error" && isPiReviewTimeoutReason(result.error)) {
          await original(id, leasedBy, result);
          timeoutSaves++;
          throw new Error("ack lost");
        }
        return original(id, leasedBy, result);
      };
      const tick = await processEngineTick(
        fixture.store,
        fixture.config,
        fixture.api as unknown as ReviewApi,
        "engine-1",
        fixture.extras,
        (line) => fixture.logs.push(String(line))
      );
      expect(tick).toBe("processed");
      expect(timeoutSaves).toBe(1);
      const reason = formatPiReviewTimeoutReason(30);
      const row = await fixture.store.get(1);
      expect(row?.state).toBe("failed");
      expect(row?.error).toBe(reason);
      expect(row?.resultReason).toBe(reason);
      const statuses = fixture.api.callsTo("createCommitStatus");
      expect(statuses.at(-1)?.args[3]).toMatchObject({ state: "failure", description: reason });
      expect(fixture.sessions()).toBe(1);
      expect(fixture.calls()).toBe(1);
      expect(
        await processEngineTick(fixture.store, fixture.config, fixture.api as unknown as ReviewApi, "engine-2", {})
      ).toBe("idle");
      expect(fixture.calls()).toBe(1);
    } finally {
      await fixture.cleanup();
      restore();
    }
  });

  test("refused save leaves the lease path and failed publication recovers through reclaim without inference", async () => {
    const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const fixture = await timeoutTickFixture();
    try {
      const original = fixture.store.saveResult.bind(fixture.store);
      fixture.store.saveResult = async (id, leasedBy, result) => {
        if (result.kind === "error" && isPiReviewTimeoutReason(result.error)) {
          throw new Error("save refused");
        }
        return original(id, leasedBy, result);
      };
      await processEngineTick(
        fixture.store,
        fixture.config,
        fixture.api as unknown as ReviewApi,
        "engine-1",
        fixture.extras,
        () => undefined
      );
      const unsaved = await fixture.store.get(1);
      expect(unsaved?.error).toBeNull();
      expect(unsaved?.resultReason).toBeNull();
      expect(unsaved?.state).toBe("leased");
      expect(unsaved?.leasedUntil).toBeLessThan(Date.now());
      expect(fixture.api.callsTo("createCommitStatus")).toHaveLength(0);

      const refused = await fixture.store.reclaimExpired(2);
      expect(refused.requeued).toHaveLength(1);
      expect(refused.publish).toHaveLength(0);
      expect(fixture.calls()).toBe(1);
    } finally {
      await fixture.cleanup();
      restore();
    }

    const restore2 = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    let failPublication = false;
    const fixture2 = await timeoutTickFixture();
    try {
      const baseGetPR = fixture2.api.getPR;
      fixture2.api.getPR = async (owner, repo, number) => {
        if (failPublication) throw new Error("forge down");
        return baseGetPR(owner, repo, number);
      };
      const originalDeps = fixture2.extras.piSeams.sessionDepsFor!;
      fixture2.extras.piSeams.sessionDepsFor = async (route, sessionId) => {
        failPublication = true;
        return originalDeps(route, sessionId);
      };
      await processEngineTick(
        fixture2.store,
        fixture2.config,
        fixture2.api as unknown as ReviewApi,
        "engine-1",
        fixture2.extras,
        () => undefined
      );
      const reason = formatPiReviewTimeoutReason(30);
      const saved = await fixture2.store.get(1);
      expect(saved?.error).toBe(reason);
      expect(saved?.state).toBe("leased");
      expect(fixture2.api.callsTo("createCommitStatus")).toHaveLength(0);
      failPublication = false;
      const { reclaimExpiredJobs } = await import("../src/server.ts");
      await reclaimExpiredJobs(fixture2.store, fixture2.api as unknown as ReviewApi, fixture2.config, () => undefined);
      const settled = await fixture2.store.get(1);
      expect(settled?.state).toBe("failed");
      expect(settled?.error).toBe(reason);
      expect(settled?.resultReason).toBe(reason);
      expect(fixture2.api.callsTo("createCommitStatus").at(-1)?.args[3]).toMatchObject({
        state: "failure",
        description: reason,
      });
      expect(fixture2.sessions()).toBe(1);
      expect(fixture2.calls()).toBe(1);
    } finally {
      await fixture2.cleanup();
      restore2();
    }
  });

  test("caller abort during session creation is honored before the prompt starts", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-timeout-"));
    try {
      const { runtime, model, calls } = await timeoutLoopback("stall");
      const controller = new AbortController();
      let armed = true;
      const racingModel = new Proxy(model as object, {
        get(target, prop, receiver) {
          if (armed) {
            armed = false;
            controller.abort();
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const result = await runPiReviewAttempt({
        workdir,
        prompt: "review",
        store: changedStore(),
        modelRuntime: runtime,
        model: racingModel,
        abortSignal: controller.signal,
        routeName: "pi-timeout-route",
        timeoutMs: 20,
      });
      expect(result.status).toBe("incomplete");
      expect(result.reason).toBe("Incomplete review: aborted");
      expect(result.timedOut).toBeUndefined();
      expect(calls()).toBe(0);
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("delayed final retry timeout keeps its stamp and settles failed", async () => {
    const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const t0 = Date.now();
    const fixture = await timeoutTickFixture({ forge: "github" });
    try {
      const leased = await fixture.store.lease("seed", 30_000, new Date(t0 - 60_000), ["review"]);
      expect(leased).toBeDefined();
      const marker = encodePiFinalRetryMarker({
        phase: "pending",
        count: 8,
        firstFailAt: t0 - 5 * 60_000,
        dueAt: t0 - 1_000,
        latestAt: t0 + 60_000,
        status: 503,
        cause: "provider HTTP 503 Service Unavailable",
      });
      expect(await fixture.store.requeueInfra(leased!.id, "seed", 0, marker, new Date(t0 - 60_000), null)).toBe(true);
      const tick = await processEngineTick(
        fixture.store,
        fixture.config,
        fixture.api as unknown as ReviewApi,
        "engine-1",
        { ...fixture.extras, now: () => t0 },
        (line) => fixture.logs.push(String(line))
      );
      expect(tick).toBe("processed");
      const reason = formatPiReviewTimeoutReason(30);
      const row = await fixture.store.get(leased!.id);
      expect(row?.state).toBe("failed");
      expect(row?.error).toBe(reason);
      expect(row?.resultReason).toBe(reason);
      expect(row?.harnessMode).toBe("pi");
      expect(row?.piOutcome).toBe("provider-failure");
      expect(row?.piProfile).toBe("pi-go-spark");
      expect(row?.piTokensInput).toBe(3);
      expect(row?.piTokensOutput).toBe(2);
      expect(row?.resultMarkdown).toBeNull();
      const statuses = fixture.api.callsTo("createCommitStatus");
      expect(statuses.at(-1)?.args[3]).toMatchObject({ state: "failure", description: reason });
      expect(fixture.api.callsTo("createPullReview")).toHaveLength(0);
      expect(fixture.sessions()).toBe(1);
      expect(fixture.calls()).toBe(1);
    } finally {
      await fixture.cleanup();
      restore();
    }
  });

  test("delayed final retry timeout racing cancellation settles cancelled without status", async () => {
    const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const t0 = Date.now();
    const fixture = await timeoutTickFixture({ forge: "github" });
    try {
      const leased = await fixture.store.lease("seed", 30_000, new Date(t0 - 60_000), ["review"]);
      expect(leased).toBeDefined();
      const marker = encodePiFinalRetryMarker({
        phase: "pending",
        count: 8,
        firstFailAt: t0 - 5 * 60_000,
        dueAt: t0 - 1_000,
        latestAt: t0 + 60_000,
        status: 503,
        cause: "provider HTTP 503 Service Unavailable",
      });
      expect(await fixture.store.requeueInfra(leased!.id, "seed", 0, marker, new Date(t0 - 60_000), null)).toBe(true);
      const originalDeps = fixture.extras.piSeams.sessionDepsFor!;
      fixture.extras.piSeams.sessionDepsFor = async (route, sessionId) => {
        await fixture.store.cancelQueuedForPull("kirmanak", "demo", 7);
        return originalDeps(route, sessionId);
      };
      const tick = await processEngineTick(
        fixture.store,
        fixture.config,
        fixture.api as unknown as ReviewApi,
        "engine-1",
        { ...fixture.extras, now: () => t0 },
        (line) => fixture.logs.push(String(line))
      );
      expect(tick).toBe("processed");
      const row = await fixture.store.get(leased!.id);
      expect(row?.state).toBe("cancelled");
      expect(row?.resultReason).toBeNull();
      expect(fixture.api.callsTo("createCommitStatus")).toHaveLength(0);
      expect(fixture.sessions()).toBe(1);
      expect(fixture.calls()).toBe(1);
    } finally {
      await fixture.cleanup();
      restore();
    }
  });

  test("explicit caller cancellation before the timer takes precedence over expiry", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-timeout-"));
    try {
      const { runtime, model } = await timeoutLoopback("turn");
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 5);
      const result = await runPiReviewAttempt({
        workdir,
        prompt: "review",
        store: changedStore(),
        modelRuntime: runtime,
        model,
        abortSignal: controller.signal,
        routeName: "pi-timeout-route",
        timeoutMs: 30,
      });
      expect(result.status).toBe("incomplete");
      expect(result.reason).toBe("Incomplete review: aborted");
      expect(result.timedOut).toBeUndefined();
      const adapted = piSessionToAdapterResult(result.status, result.reason, "x", result.provider);
      expect(adapted.kind).toBe("cancelled");
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("retryable stream classification is unchanged without timer expiry", () => {
    const stream = piSessionToAdapterResult(
      "incomplete",
      "Incomplete review: provider aborted: stream interrupted",
      "x",
      {
        stopReason: "aborted",
        errorMessage: "stream interrupted",
        status: 200,
      }
    );
    expect(stream.kind).toBe("provider-failure");
    if (stream.kind !== "provider-failure") throw new Error("expected provider-failure");
    expect(stream.retryable).toBe(true);
  });
});
