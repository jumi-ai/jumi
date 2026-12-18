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

type TimeoutLoopbackKind = "turn" | "blank" | "stall" | "partial" | "reject" | "empty" | "ambient";

/** Deterministic prompt timer: the test fires the scheduled callback instead of real time. */
function fakePromptTimer() {
  const pending: Array<{ fire: () => void; ms: number; cancelled: boolean }> = [];
  return {
    timer: {
      set(fire: () => void, ms: number) {
        const entry = { fire, ms, cancelled: false };
        pending.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
    },
    delays: () => pending.map((entry) => entry.ms),
    outstanding: () => pending.filter((entry) => !entry.cancelled),
    fire() {
      const entry = pending.at(-1);
      if (!entry || entry.cancelled) throw new Error("no live prompt timer to fire");
      entry.fire();
    },
  };
}

async function timeoutLoopback(kind: TimeoutLoopbackKind, finding = { path: "src/a.ts", line: 1 }) {
  let calls = 0;
  let stallReached: () => void = () => undefined;
  // Resolves once the model call the timer must end is in flight, so fake
  // time fires at a deterministic point instead of racing real timers.
  const stalled = new Promise<void>((resolve) => {
    stallReached = resolve;
  });
  let releaseStub: () => void = () => undefined;
  const stubReleased = new Promise<void>((resolve) => {
    releaseStub = resolve;
  });
  const assistantMessage = (model: never, overrides: Record<string, unknown>) => ({
    role: "assistant",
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
    timestamp: Date.now(),
    ...overrides,
  });
  const api = {
    streamSimple(
      model: never,
      _context: never,
      options?: { signal?: AbortSignal; onResponse?: (response: unknown, m: unknown) => unknown }
    ) {
      calls++;
      if (kind === "ambient") {
        // Exercise the ambient-destination guard without real network I/O.
        void globalThis.fetch("data:text/plain,ambient").catch(() => undefined);
      }
      const stream = createAssistantMessageEventStream();
      const signal = options?.signal;
      const abort = () => {
        void options?.onResponse?.({ status: 200, headers: new Headers() }, model);
        const msg = assistantMessage(model, {
          content: [{ type: "text", text: kind === "turn" ? "Request was aborted" : "" }],
          stopReason: "aborted",
          ...(kind === "turn" ? { errorMessage: "Request was aborted" } : {}),
        });
        stream.push({ type: "start", partial: msg } as never);
        stream.push({ type: "done", reason: "aborted", message: msg } as never);
        stream.end(msg as never);
      };
      if (kind === "partial" && calls <= 2) {
        // Partial verdict before expiry: record one finding, then a failing
        // verdict, so the store holds publishable markdown when the timer fires
        // on the next model call.
        const toolCall =
          calls === 1
            ? {
                type: "toolCall",
                id: "call-partial-finding",
                name: "jumi_add_finding",
                arguments: {
                  path: finding.path,
                  line: finding.line,
                  severity: "risk",
                  title: "Partial finding",
                  body: "Recorded before the timeout",
                },
              }
            : {
                type: "toolCall",
                id: "call-partial-verdict",
                name: "jumi_set_verdict",
                arguments: { state: "failure", reason: "Partial verdict before timeout" },
              };
        const msg = assistantMessage(model, { content: [toolCall], stopReason: "toolUse" });
        stream.push({ type: "start", partial: msg } as never);
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: msg } as never);
        stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: msg } as never);
        stream.push({ type: "done", reason: "toolUse", message: msg } as never);
        stream.end(msg as never);
        return stream;
      }
      stallReached();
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
  type PromptSeam = (session: { prompt(text: string): Promise<void> }, prompt: string) => Promise<unknown>;
  const runPrompt: PromptSeam | undefined =
    kind === "reject"
      ? async (session, prompt) => {
          // Model the SDK rejecting its prompt while the timer's cancellation unwinds.
          await session.prompt(prompt);
          throw new Error("Request was aborted");
        }
      : kind === "empty"
        ? async () => {
            // No assistant turn ever lands in the branch: the session returns
            // only after the timer ends the attempt.
            stallReached();
            await stubReleased;
          }
        : undefined;
  return {
    runtime,
    model,
    calls: () => calls,
    stalled,
    ...(runPrompt ? { runPrompt } : {}),
    releasePrompt: () => releaseStub(),
  };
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
    kind?: TimeoutLoopbackKind;
    promptTimer?: { set: (fire: () => void, ms: number) => () => void };
    timeoutMs?: number;
  } = {}
) {
  const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-timeout-tick-"));
  const checkout = join(workdir, "checkout");
  await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
  const { runtime, model, calls, stalled } = await timeoutLoopback(opts.kind ?? "turn", {
    path: "src/demo.ts",
    line: 1,
  });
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
  const timeoutMs = opts.timeoutMs ?? 30;
  const config = makeConfig({
    workdir,
    home: workdir,
    forge: opts.forge ?? "gitea",
    harnessMode: "pi",
    opencodeTimeoutMs: timeoutMs,
    opencodeTimeoutMaxMs: timeoutMs,
  });
  let sessions = 0;
  const logs: string[] = [];
  const piSeams: PiJobSeams = {
    sandboxAvailable: true,
    workdirForReview: checkout,
    ...(opts.promptTimer ? { promptTimer: opts.promptTimer } : {}),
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
    stalled,
    timeoutMs,
    sessions: () => sessions,
    cleanup: () => rm(workdir, { recursive: true, force: true }),
  };
}

describe("pi review timeout", () => {
  test("timer expiry reports the effective limit for an aborted turn with HTTP 200 and usage", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-timeout-"));
    try {
      const { runtime, model, calls, stalled } = await timeoutLoopback("turn");
      const logs: string[] = [];
      const store = changedStore();
      const timer = fakePromptTimer();
      const pending = runPiReviewAttempt({
        workdir,
        prompt: "review",
        store,
        modelRuntime: runtime,
        model,
        logger: (line) => logs.push(line),
        routeName: "pi-timeout-route",
        timeoutMs: 7 * 60_000,
        promptTimer: timer.timer,
      });
      await stalled;
      // Non-default effective limit, driven by fake time.
      expect(timer.delays()).toEqual([7 * 60_000]);
      timer.fire();
      const result = await pending;
      const expected = formatPiReviewTimeoutReason(7 * 60_000);
      expect(expected).toBe(
        "Incomplete review: timed out after 7 min. Narrow or split the diff and push a new revision."
      );
      expect(result.status).toBe("incomplete");
      expect(result.reason).toBe(expected);
      expect(result.timedOut).toBe(true);
      expect(result.timeoutMs).toBe(7 * 60_000);
      expect(result.provider.stopReason).toBe("aborted");
      expect(result.provider.status).toBe(200);
      expect(result.provider.usage?.inputTokens).toBe(3);
      expect(result.provider.errorMessage).toBe("Request was aborted");
      expect(result.reason).not.toContain("Request was aborted");
      expect(calls()).toBe(1);
      expect(timer.outstanding()).toHaveLength(0);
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
      const { runtime, model, stalled } = await timeoutLoopback("blank");
      const store = changedStore();
      const timer = fakePromptTimer();
      const pending = runPiReviewAttempt({
        workdir,
        prompt: "review",
        store,
        modelRuntime: runtime,
        model,
        routeName: "pi-timeout-route",
        timeoutMs: 30,
        promptTimer: timer.timer,
      });
      await stalled;
      timer.fire();
      const result = await pending;
      expect(result.timedOut).toBe(true);
      expect(result.reason).toBe(formatPiReviewTimeoutReason(30));
      expect(isPiReviewTimeoutReason(result.reason)).toBe(true);
      expect(result.provider.stopReason).toBe("aborted");
      expect(result.provider.errorMessage).toBeUndefined();
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("rejected prompt during timer cancellation reports the timeout without raw exception text", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-timeout-"));
    try {
      const { runtime, model, calls, stalled, runPrompt } = await timeoutLoopback("reject");
      const logs: string[] = [];
      const timer = fakePromptTimer();
      const pending = runPiReviewAttempt({
        workdir,
        prompt: "review",
        store: changedStore(),
        modelRuntime: runtime,
        model,
        logger: (line) => logs.push(line),
        routeName: "pi-timeout-route",
        timeoutMs: 7 * 60_000,
        promptTimer: timer.timer,
        runPrompt,
      });
      await stalled;
      expect(timer.delays()).toEqual([7 * 60_000]);
      timer.fire();
      const result = await pending;
      const expected = formatPiReviewTimeoutReason(7 * 60_000);
      expect(result.status).toBe("incomplete");
      expect(result.reason).toBe(expected);
      expect(result.timedOut).toBe(true);
      expect(result.timeoutMs).toBe(7 * 60_000);
      expect(result.reason).not.toContain("Request was aborted");
      expect(result.provider.stopReason).toBe("aborted");
      expect(result.provider.status).toBe(200);
      expect(result.provider.usage?.inputTokens).toBe(3);
      expect(calls()).toBe(1);
      const diag = logs.find((line) => line.includes("[diag] pi review attempt"));
      expect(diag).toContain(`reason=${expected}`);
      expect(diag).not.toContain("Request was aborted");
      const adapted = piSessionToAdapterResult(
        result.status,
        result.reason,
        "x",
        result.provider,
        result.timedOut ? { timedOut: true, timeoutMs: result.timeoutMs } : undefined
      );
      expect(adapted.kind).toBe("provider-failure");
      if (adapted.kind !== "provider-failure") throw new Error("expected provider-failure");
      expect(adapted.message).toBe(expected);
      expect(adapted.retryable).toBe(false);
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("empty branch with no assistant turn still reports the timer timeout", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-timeout-"));
    try {
      const { runtime, model, calls, stalled, runPrompt, releasePrompt } = await timeoutLoopback("empty");
      const logs: string[] = [];
      const timer = fakePromptTimer();
      const pending = runPiReviewAttempt({
        workdir,
        prompt: "review",
        store: changedStore(),
        modelRuntime: runtime,
        model,
        logger: (line) => logs.push(line),
        routeName: "pi-timeout-route",
        timeoutMs: 7 * 60_000,
        promptTimer: timer.timer,
        runPrompt,
      });
      await stalled;
      timer.fire();
      releasePrompt();
      const result = await pending;
      const expected = formatPiReviewTimeoutReason(7 * 60_000);
      expect(result.status).toBe("incomplete");
      expect(result.reason).toBe(expected);
      expect(result.timedOut).toBe(true);
      expect(result.timeoutMs).toBe(7 * 60_000);
      // No turn landed: the outcome keeps direct timer evidence and usage stays unknown.
      expect(result.provider.stopReason).toBeUndefined();
      expect(result.provider.errorMessage).toBeUndefined();
      expect(result.provider.status).toBeUndefined();
      expect(result.provider.usage).toBeUndefined();
      expect(result.provider.abortedByCaller).toBe(true);
      expect(result.provider.timedOutByTimer).toBe(true);
      expect(result.provider.timeoutLimitMs).toBe(7 * 60_000);
      expect(calls()).toBe(0);
      const diag = logs.find((line) => line.includes("[diag] pi review attempt"));
      expect(diag).toContain("stop=none");
      expect(diag).toContain("providerStatus=none");
      expect(diag).toContain(`reason=${expected}`);
      const adapted = piSessionToAdapterResult(
        result.status,
        result.reason,
        "x",
        result.provider,
        result.timedOut ? { timedOut: true, timeoutMs: result.timeoutMs } : undefined
      );
      expect(adapted.kind).toBe("provider-failure");
      if (adapted.kind !== "provider-failure") throw new Error("expected provider-failure");
      expect(adapted.message).toBe(expected);
      expect(adapted.retryable).toBe(false);
      expect(adapted.providerStatus).toBeUndefined();
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("partial verdict recorded before expiry stays unpublished and reports the timeout", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-timeout-"));
    try {
      const { runtime, model, calls, stalled } = await timeoutLoopback("partial");
      const timer = fakePromptTimer();
      const pending = runPiReviewAttempt({
        workdir,
        prompt: "review",
        store: changedStore(),
        modelRuntime: runtime,
        model,
        routeName: "pi-timeout-route",
        timeoutMs: 7 * 60_000,
        promptTimer: timer.timer,
      });
      await stalled;
      timer.fire();
      const result = await pending;
      const expected = formatPiReviewTimeoutReason(7 * 60_000);
      // The store held a finding and a failing verdict before the timer fired.
      const toolResults = new Map(result.toolCalls.map((call) => [call.name, call]));
      expect(toolResults.get("jumi_add_finding")?.ok).toBe(true);
      expect(toolResults.get("jumi_set_verdict")?.ok).toBe(true);
      expect(result.markdown).toContain("Partial finding");
      expect(result.markdown).toContain("<!-- jumi-check: failure");
      // The attempt still ends as the timeout, never as that partial verdict.
      expect(result.status).toBe("incomplete");
      expect(result.reason).toBe(expected);
      expect(result.timedOut).toBe(true);
      expect(result.timeoutMs).toBe(7 * 60_000);
      expect(calls()).toBe(3);
      const adapted = piSessionToAdapterResult(
        result.status,
        result.reason,
        "x",
        result.provider,
        result.timedOut ? { timedOut: true, timeoutMs: result.timeoutMs } : undefined
      );
      expect(adapted.kind).toBe("provider-failure");
      if (adapted.kind !== "provider-failure") throw new Error("expected provider-failure");
      expect(adapted.message).toBe(expected);
      expect(adapted.retryable).toBe(false);
      expect(JSON.stringify(adapted)).not.toContain("Partial finding");
      expect(JSON.stringify(adapted)).not.toContain("Partial verdict");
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

  test("guard failure racing the timer keeps the guard cause instead of timeout or cancellation", () => {
    for (const guard of [PI_HARNESS_CODEMODE_ESCAPE, PI_HARNESS_AMBIENT_DESTINATION]) {
      const raced = piSessionToAdapterResult("incomplete", guard, "x", {
        stopReason: "aborted",
        errorMessage: "Request was aborted",
        status: 200,
        timedOutByTimer: true,
        usage: { inputTokens: 3, outputTokens: 2 },
      });
      expect(raced.kind).toBe("provider-failure");
      if (raced.kind !== "provider-failure") throw new Error("expected provider-failure");
      expect(raced.message).toBe(guard);
      expect(raced.retryable).toBe(false);
      expect(raced.providerStatus).toBe(200);
      expect(raced.usage).toEqual({ inputTokens: 3, outputTokens: 2 });

      const cancelled = piSessionToAdapterResult(
        "incomplete",
        guard,
        "x",
        {
          stopReason: "aborted",
          errorMessage: "Request was aborted",
          status: 200,
          abortedByCaller: true,
          timedOutByTimer: true,
        },
        { timedOut: true, timeoutMs: 30 * 60_000 }
      );
      expect(cancelled.kind).toBe("cancelled");
    }
  });

  test("guard failures keep non-timeout provider classifications and recovery", () => {
    for (const guard of [PI_HARNESS_CODEMODE_ESCAPE, PI_HARNESS_AMBIENT_DESTINATION]) {
      const quota = piSessionToAdapterResult("incomplete", guard, "x", {
        stopReason: "error",
        errorMessage: "FreeUsageLimitError: Free usage exceeded",
        status: 429,
      });
      expect(quota.kind).toBe("quota");

      const auth = piSessionToAdapterResult("incomplete", guard, "x", {
        stopReason: "error",
        errorMessage: "401 Unauthorized",
        status: 401,
      });
      expect(auth.kind).toBe("auth-expired");

      const bare429 = piSessionToAdapterResult("incomplete", guard, "x", {
        stopReason: "error",
        errorMessage: "Rate limit exceeded",
        status: 429,
      });
      expect(bare429.kind).toBe("provider-failure");
      if (bare429.kind !== "provider-failure") throw new Error("expected provider-failure");
      expect(bare429.retryable).toBe(true);
      expect(bare429.providerStatus).toBe(429);

      const retryable5xx = piSessionToAdapterResult("incomplete", guard, "x", {
        stopReason: "error",
        errorMessage: "Service unavailable",
        status: 503,
      });
      expect(retryable5xx.kind).toBe("provider-failure");
      if (retryable5xx.kind !== "provider-failure") throw new Error("expected provider-failure");
      expect(retryable5xx.retryable).toBe(true);
      expect(retryable5xx.providerStatus).toBe(503);

      const cancelled = piSessionToAdapterResult("incomplete", guard, "x", {
        stopReason: "aborted",
        errorMessage: "Request was aborted",
        status: 200,
        abortedByCaller: true,
      });
      expect(cancelled.kind).toBe("cancelled");

      // A real provider outcome still classifies from the provider even when
      // the timer raced the guard check.
      const quotaRaced = piSessionToAdapterResult("incomplete", guard, "x", {
        stopReason: "error",
        errorMessage: "FreeUsageLimitError: Free usage exceeded",
        status: 429,
        timedOutByTimer: true,
      });
      expect(quotaRaced.kind).toBe("quota");

      const benign = piSessionToAdapterResult("incomplete", guard, "x", {
        stopReason: "stop",
        status: 200,
        errorMessage: "",
      });
      expect(benign.kind).toBe("provider-failure");
      if (benign.kind !== "provider-failure") throw new Error("expected provider-failure");
      expect(benign.message).toBe(guard);
      expect(benign.retryable).toBe(false);
      expect(benign.providerStatus).toBe(200);

      const noSignal = piSessionToAdapterResult("incomplete", guard, "x");
      expect(noSignal.kind).toBe("provider-failure");
      if (noSignal.kind !== "provider-failure") throw new Error("expected provider-failure");
      expect(noSignal.message).toBe(guard);
      expect(noSignal.retryable).toBe(false);
    }
  });

  test("ambient guard failure racing the timer keeps the guard cause and not timeout", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-timeout-"));
    try {
      const { runtime, model, calls, stalled } = await timeoutLoopback("ambient");
      const logs: string[] = [];
      const timer = fakePromptTimer();
      const pending = runPiReviewAttempt({
        workdir,
        prompt: "review",
        store: changedStore(),
        modelRuntime: runtime,
        model,
        allowedFetchHosts: ["127.0.0.1"],
        logger: (line) => logs.push(line),
        routeName: "pi-timeout-route",
        timeoutMs: 7 * 60_000,
        promptTimer: timer.timer,
      });
      await stalled;
      timer.fire();
      const result = await pending;
      expect(result.status).toBe("incomplete");
      expect(result.reason).toBe(PI_HARNESS_AMBIENT_DESTINATION);
      expect(result.timedOut).toBeUndefined();
      expect(result.provider.timedOutByTimer).toBe(true);
      expect(result.provider.abortedByCaller).toBeUndefined();
      expect(result.provider.status).toBe(200);
      expect(result.provider.usage?.inputTokens).toBe(3);
      expect(calls()).toBe(1);
      const adapted = piSessionToAdapterResult(result.status, result.reason, "x", result.provider);
      expect(adapted.kind).toBe("provider-failure");
      if (adapted.kind !== "provider-failure") throw new Error("expected provider-failure");
      expect(adapted.message).toBe(PI_HARNESS_AMBIENT_DESTINATION);
      expect(adapted.retryable).toBe(false);
      expect(adapted.providerStatus).toBe(200);
      expect(adapted.usage).toEqual({ inputTokens: 3, outputTokens: 2, cachedInputTokens: 1, cacheWriteTokens: 0 });
      expect(result.reason).not.toContain("timed out");
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("timeout tick persists the timeout reason and stamp, blocks the head, and publishes no verdict", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      for (const forge of ["gitea", "github"] as const) {
        const timer = fakePromptTimer();
        const fixture = await timeoutTickFixture({ forge, promptTimer: timer.timer });
        try {
          const pending = processEngineTick(
            fixture.store,
            fixture.config,
            fixture.api as unknown as ReviewApi,
            "engine-1",
            fixture.extras,
            (line) => fixture.logs.push(String(line))
          );
          await fixture.stalled;
          expect(timer.delays()).toEqual([30]);
          timer.fire();
          expect(await pending).toBe("processed");
          const reason = formatPiReviewTimeoutReason(30);
          const row = await fixture.store.get(1);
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
          expect(statuses.length).toBeGreaterThan(0);
          expect(statuses.at(-1)?.args[3]).toMatchObject({ state: "failure", description: reason });
          expect(fixture.api.callsTo("createPullReview")).toHaveLength(0);
          expect(fixture.api.callsTo("createIssueComment")).toHaveLength(0);
          expect(fixture.sessions()).toBe(1);
          expect(fixture.calls()).toBe(1);
          expect(fixture.logs.some((line) => line.includes(`reason=${reason}`))).toBe(true);
          expect(
            await processEngineTick(fixture.store, fixture.config, fixture.api as unknown as ReviewApi, "engine-1", {})
          ).toBe("idle");
          expect(fixture.calls()).toBe(1);
        } finally {
          await fixture.cleanup();
        }
      }
    });
  });

  test("timeout tick with a partial verdict in the store blocks the head and publishes no review or feedback", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      for (const forge of ["gitea", "github"] as const) {
        const timer = fakePromptTimer();
        const fixture = await timeoutTickFixture({
          forge,
          kind: "partial",
          promptTimer: timer.timer,
          timeoutMs: 7 * 60_000,
        });
        try {
          const pending = processEngineTick(
            fixture.store,
            fixture.config,
            fixture.api as unknown as ReviewApi,
            "engine-1",
            fixture.extras,
            (line) => fixture.logs.push(String(line))
          );
          await fixture.stalled;
          expect(timer.delays()).toEqual([7 * 60_000]);
          timer.fire();
          expect(await pending).toBe("processed");
          const reason = formatPiReviewTimeoutReason(7 * 60_000);
          const row = await fixture.store.get(1);
          expect(row?.state).toBe("failed");
          expect(row?.error).toBe(reason);
          expect(row?.resultReason).toBe(reason);
          expect(row?.resultMarkdown).toBeNull();
          expect(row?.harnessMode).toBe("pi");
          expect(row?.piOutcome).toBe("provider-failure");
          const statuses = fixture.api.callsTo("createCommitStatus");
          expect(statuses.at(-1)?.args[3]).toMatchObject({ state: "failure", description: reason });
          expect(fixture.api.callsTo("createPullReview")).toHaveLength(0);
          expect(fixture.api.callsTo("createIssueComment")).toHaveLength(0);
          // The partial finding never reaches the forge in any write.
          expect(JSON.stringify(statuses[statuses.length - 1]?.args)).not.toContain("Partial finding");
          expect(fixture.sessions()).toBe(1);
          expect(fixture.calls()).toBe(3);
        } finally {
          await fixture.cleanup();
        }
      }
    });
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
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const timer = fakePromptTimer();
      const fixture = await timeoutTickFixture({ promptTimer: timer.timer });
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
        const pending = processEngineTick(
          fixture.store,
          fixture.config,
          fixture.api as unknown as ReviewApi,
          "engine-1",
          fixture.extras,
          (line) => fixture.logs.push(String(line))
        );
        await fixture.stalled;
        timer.fire();
        expect(await pending).toBe("processed");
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
      }
    });
  });

  test("timeout with lost ownership saves nothing and publishes nothing", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const timer = fakePromptTimer();
      const fixture = await timeoutTickFixture({ promptTimer: timer.timer });
      try {
        const originalDeps = fixture.extras.piSeams.sessionDepsFor!;
        fixture.extras.piSeams.sessionDepsFor = async (route, sessionId) => {
          // Another tick took the row before the timer fired.
          await fixture.store.expireLease(1, "engine-1", new Date(), null);
          return originalDeps(route, sessionId);
        };
        const pending = processEngineTick(
          fixture.store,
          fixture.config,
          fixture.api as unknown as ReviewApi,
          "engine-1",
          fixture.extras,
          (line) => fixture.logs.push(String(line))
        );
        await fixture.stalled;
        timer.fire();
        expect(await pending).toBe("processed");
        const row = await fixture.store.get(1);
        expect(row?.leasedBy).toBeNull();
        expect(row?.error).toBeNull();
        expect(row?.resultReason).toBeNull();
        expect(fixture.api.callsTo("createCommitStatus")).toHaveLength(0);
        expect(fixture.logs.some((line) => line.includes("pi timeout result save failed"))).toBe(true);
        expect(fixture.sessions()).toBe(1);
        expect(fixture.calls()).toBe(1);
      } finally {
        await fixture.cleanup();
      }
    });
  });

  test("refused save leaves the lease path and failed publication recovers through reclaim without inference", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const timer = fakePromptTimer();
      const fixture = await timeoutTickFixture({ promptTimer: timer.timer });
      try {
        const original = fixture.store.saveResult.bind(fixture.store);
        fixture.store.saveResult = async (id, leasedBy, result) => {
          if (result.kind === "error" && isPiReviewTimeoutReason(result.error)) {
            throw new Error("save refused");
          }
          return original(id, leasedBy, result);
        };
        const pending = processEngineTick(
          fixture.store,
          fixture.config,
          fixture.api as unknown as ReviewApi,
          "engine-1",
          fixture.extras,
          () => undefined
        );
        await fixture.stalled;
        timer.fire();
        await pending;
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
      }
    });

    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      let failPublication = false;
      const timer = fakePromptTimer();
      const fixture = await timeoutTickFixture({ promptTimer: timer.timer });
      try {
        const baseGetPR = fixture.api.getPR;
        fixture.api.getPR = async (owner, repo, number) => {
          if (failPublication) throw new Error("forge down");
          return baseGetPR(owner, repo, number);
        };
        const originalDeps = fixture.extras.piSeams.sessionDepsFor!;
        fixture.extras.piSeams.sessionDepsFor = async (route, sessionId) => {
          failPublication = true;
          return originalDeps(route, sessionId);
        };
        const pending = processEngineTick(
          fixture.store,
          fixture.config,
          fixture.api as unknown as ReviewApi,
          "engine-1",
          fixture.extras,
          () => undefined
        );
        await fixture.stalled;
        timer.fire();
        await pending;
        const reason = formatPiReviewTimeoutReason(30);
        const saved = await fixture.store.get(1);
        expect(saved?.error).toBe(reason);
        expect(saved?.state).toBe("leased");
        expect(fixture.api.callsTo("createCommitStatus")).toHaveLength(0);
        failPublication = false;
        const { reclaimExpiredJobs } = await import("../src/server.ts");
        await reclaimExpiredJobs(fixture.store, fixture.api as unknown as ReviewApi, fixture.config, () => undefined);
        const settled = await fixture.store.get(1);
        expect(settled?.state).toBe("failed");
        expect(settled?.error).toBe(reason);
        expect(settled?.resultReason).toBe(reason);
        expect(fixture.api.callsTo("createCommitStatus").at(-1)?.args[3]).toMatchObject({
          state: "failure",
          description: reason,
        });
        expect(fixture.sessions()).toBe(1);
        expect(fixture.calls()).toBe(1);
      } finally {
        await fixture.cleanup();
      }
    });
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
      const timer = fakePromptTimer();
      const result = await runPiReviewAttempt({
        workdir,
        prompt: "review",
        store: changedStore(),
        modelRuntime: runtime,
        model: racingModel,
        abortSignal: controller.signal,
        routeName: "pi-timeout-route",
        timeoutMs: 20,
        promptTimer: timer.timer,
      });
      expect(result.status).toBe("incomplete");
      expect(result.reason).toBe("Incomplete review: aborted");
      expect(result.timedOut).toBeUndefined();
      expect(calls()).toBe(0);
      expect(timer.outstanding()).toHaveLength(0);
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("delayed final retry timeout keeps its stamp and settles failed", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const t0 = Date.now();
      const timer = fakePromptTimer();
      const fixture = await timeoutTickFixture({ forge: "github", promptTimer: timer.timer });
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
        const pending = processEngineTick(
          fixture.store,
          fixture.config,
          fixture.api as unknown as ReviewApi,
          "engine-1",
          { ...fixture.extras, now: () => t0 },
          (line) => fixture.logs.push(String(line))
        );
        await fixture.stalled;
        timer.fire();
        expect(await pending).toBe("processed");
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
      }
    });
  });

  test("delayed final retry timeout racing cancellation settles cancelled without status", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const t0 = Date.now();
      const timer = fakePromptTimer();
      const fixture = await timeoutTickFixture({ forge: "github", promptTimer: timer.timer });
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
        const pending = processEngineTick(
          fixture.store,
          fixture.config,
          fixture.api as unknown as ReviewApi,
          "engine-1",
          { ...fixture.extras, now: () => t0 },
          (line) => fixture.logs.push(String(line))
        );
        await fixture.stalled;
        timer.fire();
        expect(await pending).toBe("processed");
        const row = await fixture.store.get(leased!.id);
        expect(row?.state).toBe("cancelled");
        expect(row?.resultReason).toBeNull();
        expect(fixture.api.callsTo("createCommitStatus")).toHaveLength(0);
        expect(fixture.sessions()).toBe(1);
        expect(fixture.calls()).toBe(1);
      } finally {
        await fixture.cleanup();
      }
    });
  });

  test("explicit caller cancellation before the timer takes precedence over expiry", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-timeout-"));
    try {
      const { runtime, model, stalled } = await timeoutLoopback("turn");
      const controller = new AbortController();
      const timer = fakePromptTimer();
      const pending = runPiReviewAttempt({
        workdir,
        prompt: "review",
        store: changedStore(),
        modelRuntime: runtime,
        model,
        abortSignal: controller.signal,
        routeName: "pi-timeout-route",
        timeoutMs: 30,
        promptTimer: timer.timer,
      });
      await stalled;
      controller.abort();
      const result = await pending;
      expect(result.status).toBe("incomplete");
      expect(result.reason).toBe("Incomplete review: aborted");
      expect(result.timedOut).toBeUndefined();
      expect(timer.outstanding()).toHaveLength(0);
      const adapted = piSessionToAdapterResult(result.status, result.reason, "x", result.provider);
      expect(adapted.kind).toBe("cancelled");
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("caller cancellation racing the timer keeps the cancellation classification", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-timeout-"));
    try {
      const { runtime, model, stalled } = await timeoutLoopback("turn");
      const controller = new AbortController();
      const timer = fakePromptTimer();
      const pending = runPiReviewAttempt({
        workdir,
        prompt: "review",
        store: changedStore(),
        modelRuntime: runtime,
        model,
        abortSignal: controller.signal,
        routeName: "pi-timeout-route",
        timeoutMs: 30,
        promptTimer: timer.timer,
      });
      await stalled;
      // The timer fires, then cancellation lands before the attempt resumes:
      // explicit cancellation wins over the timer evidence.
      timer.fire();
      controller.abort();
      const result = await pending;
      expect(result.status).toBe("incomplete");
      expect(result.reason).toBe("Incomplete review: aborted");
      expect(result.timedOut).toBeUndefined();
      const adapted = piSessionToAdapterResult(result.status, result.reason, "x", result.provider, {
        timedOut: true,
        timeoutMs: 30,
      });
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
