import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { piSessionToAdapterResult } from "../src/pi_jobs.ts";
import {
  formatPiAttemptDiag,
  isPiBenignNormalStop,
  PI_HARNESS_AMBIENT_DESTINATION,
  PI_HARNESS_CODEMODE_ESCAPE,
  PI_HARNESS_NO_VERDICT,
} from "../src/pi_profiles.ts";
import { runPiReviewAttempt } from "../src/pi_review.ts";
import { ReviewVerdictStore } from "../src/review_verdict_store.ts";

/** Sentinel marker that must never leak into persisted errors, statuses, or logs. */
const SENTINEL = "SENTINEL_PATH_XYZ9";

async function makeTextLoopback() {
  const provider = createProvider({
    id: "jumi-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-loopback",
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
    api: {
      streamSimple(model: never, _context: never) {
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const msg = {
            role: "assistant",
            content: [{ type: "text", text: "all good, no tool calls" }],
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
        });
        return stream;
      },
      stream(model: never, context: never, _opts?: never) {
        return (this as unknown as { streamSimple: (model: never, context: never) => never }).streamSimple(
          model,
          context
        );
      },
    } as never,
  } as never);
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false } as never);
  (runtime as unknown as { registerNativeProvider: (provider: unknown) => void }).registerNativeProvider(provider);
  const model = runtime.getModel("jumi-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

describe("pi harness incomplete after a normal model stop (#1274 tuple)", () => {
  test("missing verdict ends terminal with the harness cause and keeps HTTP 200", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-harness-"));
    try {
      const { runtime, model } = await makeTextLoopback();
      const logs: string[] = [];
      const store = new ReviewVerdictStore({
        changedFiles: [{ filename: "src/a.ts", patch: "@@ -1,0 +1,1 @@\n+line\n" }],
      });
      const result = await runPiReviewAttempt({
        workdir,
        prompt: "no verdict",
        store,
        modelRuntime: runtime,
        model,
        logger: (message) => logs.push(message),
        routeName: "pi-test",
        timeoutMs: 15_000,
      });
      // The harness owns the cause: sanitized, no dynamic suffix, no sentinel.
      expect(result.status).toBe("incomplete");
      expect(result.reason).toBe(PI_HARNESS_NO_VERDICT);
      expect(result.reason).not.toContain(SENTINEL);
      // Nothing publishes: the store holds no verdict.
      expect(store.hasVerdict()).toBe(false);

      // The #1274 tuple: assistant `stop=stop`, captured 2xx, blank provider
      // error, no caller cancellation.
      const tuple = { ...result.provider, stopReason: "stop", status: 200, errorMessage: "" };
      expect(tuple.stopReason).toBe("stop");
      expect(isPiBenignNormalStop(tuple)).toBe(true);

      // Row error and forge failure status both carry the harness cause.
      const adapted = piSessionToAdapterResult("incomplete", result.reason, "pi review session finished", tuple);
      expect(adapted.kind).toBe("provider-failure");
      if (adapted.kind !== "provider-failure") throw new Error("expected provider-failure");
      expect(adapted.message).toBe(PI_HARNESS_NO_VERDICT);
      expect(adapted.message).not.toContain("provider HTTP 200");
      expect(adapted.retryable).toBe(false);
      expect(adapted.providerStatus).toBe(200);
      // Provider completed normally (jumi#1413 recovery flag); job result stays a failure.
      expect(adapted.providerCompleted).toBe(true);

      // The attempt log carries the same cause with route, stop, and HTTP 200.
      const diag = formatPiAttemptDiag({
        role: "review",
        route: "pi-test",
        status: "incomplete",
        provider: tuple,
        reason: result.reason,
      });
      expect(diag).toContain("route=pi-test");
      expect(diag).toContain("stop=stop");
      expect(diag).toContain("providerStatus=200");
      expect(diag).toContain(`reason=${PI_HARNESS_NO_VERDICT}`);
      expect(diag).not.toContain(SENTINEL);
      expect(logs.some((line) => line.includes(`reason=${PI_HARNESS_NO_VERDICT}`))).toBe(true);
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("guard refusal with a sentinel path maps to a distinct safe cause", () => {
    const tuple = { stopReason: "stop", status: 200, errorMessage: "" };
    expect(isPiBenignNormalStop(tuple)).toBe(true);
    const legacyCodemode = `Incomplete review: codemode file write escaped scratch: /tmp/${SENTINEL}/evil.ts`;
    const legacyAmbient = `Incomplete review: ambient network destinations observed: https://${SENTINEL.toLowerCase()}.example/x`;

    const codemode = piSessionToAdapterResult("incomplete", legacyCodemode, "pi review session finished", tuple);
    const ambient = piSessionToAdapterResult("incomplete", legacyAmbient, "pi review session finished", tuple);
    expect(codemode.kind).toBe("provider-failure");
    expect(ambient.kind).toBe("provider-failure");
    if (codemode.kind !== "provider-failure" || ambient.kind !== "provider-failure") {
      throw new Error("expected provider-failure");
    }
    // Distinct safe causes: no verdict vs codemode escape vs ambient.
    expect(codemode.message).toBe(PI_HARNESS_CODEMODE_ESCAPE);
    expect(ambient.message).toBe(PI_HARNESS_AMBIENT_DESTINATION);
    expect(codemode.message).not.toBe(ambient.message);
    expect(codemode.message).not.toBe(PI_HARNESS_NO_VERDICT);
    expect(ambient.message).not.toBe(PI_HARNESS_NO_VERDICT);
    for (const adapted of [codemode, ambient]) {
      if (adapted.kind !== "provider-failure") throw new Error("expected provider-failure");
      expect(adapted.retryable).toBe(false);
      expect(adapted.providerStatus).toBe(200);
      expect(adapted.message).not.toContain(SENTINEL);
      expect(adapted.message).not.toContain(SENTINEL.toLowerCase());
      const diag = formatPiAttemptDiag({
        role: "review",
        route: "pi-test",
        status: "incomplete",
        provider: tuple,
        reason: adapted.message,
      });
      expect(diag).toContain("providerStatus=200");
      expect(diag).toContain(`reason=${adapted.message}`);
      expect(diag).not.toContain(SENTINEL);
      expect(diag).not.toContain(SENTINEL.toLowerCase());
    }
  });

  test("unknown harness cause stays terminal without dynamic suffixes", () => {
    const tuple = { stopReason: "stop", status: 200, errorMessage: "" };
    const adapted = piSessionToAdapterResult("incomplete", "something unexpected happened", "x", tuple);
    expect(adapted.kind).toBe("provider-failure");
    if (adapted.kind !== "provider-failure") throw new Error("expected provider-failure");
    expect(adapted.message).toBe("Incomplete review: reason unavailable");
    expect(adapted.retryable).toBe(false);
    expect(adapted.providerStatus).toBe(200);
  });

  test("same normal stop with a valid verdict still publishes", () => {
    const tuple = { stopReason: "stop", status: 200, errorMessage: "" };
    expect(isPiBenignNormalStop(tuple)).toBe(true);
    const adapted = piSessionToAdapterResult("complete", undefined, "pi review session finished", tuple);
    expect(adapted.kind).toBe("ok");
    expect(adapted.providerCompleted).toBe(true);
  });

  test("blank-error 2xx assistant error or provider abort still takes the bounded retry path", () => {
    for (const stopReason of ["error", "aborted"]) {
      const provider = { stopReason, status: 200, errorMessage: "" };
      expect(isPiBenignNormalStop(provider)).toBe(false);
      const adapted = piSessionToAdapterResult("incomplete", "Incomplete review: provider error", "x", provider);
      expect(adapted.kind).toBe("provider-failure");
      if (adapted.kind !== "provider-failure") throw new Error("expected provider-failure");
      expect(adapted.retryable).toBe(true);
      expect(adapted.providerStatus).toBe(200);
      expect(adapted.providerCompleted).toBeUndefined();
    }
    // No model call at all is not a completed response either.
    expect(piSessionToAdapterResult("incomplete", PI_HARNESS_NO_VERDICT, "x").providerCompleted).toBeUndefined();
  });
});
