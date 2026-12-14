import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { loadReviewEvalFixture, runReviewEval, runReviewEvalCase } from "../src/review_eval.ts";
import { loadWorkerEvalFixture, runWorkerEval, runWorkerEvalCase } from "../src/worker_eval.ts";

const LEGACY_RUNNER = { name: "fake", type: "opencode", model: "fake/model" } as const;
const GO_PROFILE = "pi-go-spark";

function goCatalog(endpoint = "https://opencode.ai/inference/go"): string {
  return JSON.stringify({
    [GO_PROFILE]: {
      provider: "opencode-go",
      model: "muse-spark-1.3-contributor",
      endpoint,
      fundingPool: "go-pool",
      payer: "go-subscription",
      credentialRef: "env:EXAMPLE_GO_KEY",
      scopes: ["public"],
      sku: "contributor",
    },
  });
}

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const prev: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(vars)) {
    prev[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

type ScriptStep =
  | { tool: string; args: Record<string, unknown>; usage?: Record<string, unknown> | null }
  | { text: string; usage?: Record<string, unknown> | null };

function usageMsgExtra(usage: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (usage === undefined) {
    return {
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
    };
  }
  if (usage === null) return {};
  return { usage };
}

async function makeUsageLoopback(steps: ScriptStep[]): Promise<{ modelRuntime: unknown; model: unknown }> {
  const queue = [...steps];
  const api = {
    streamSimple(model: never, _context: { messages: Array<{ role: string; content?: unknown }> }) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const next: ScriptStep | { text: string } = queue.shift() ?? { text: "done" };
        if ("text" in next) {
          const msg: Record<string, unknown> = {
            role: "assistant",
            content: [{ type: "text", text: (next as { text: string }).text }],
            api: (model as { api: string }).api,
            provider: (model as { provider: string }).provider,
            model: (model as { id: string }).id,
            ...usageMsgExtra((next as { usage?: Record<string, unknown> | null }).usage),
            stopReason: "stop",
            timestamp: Date.now(),
          };
          stream.push({ type: "start", partial: msg } as never);
          stream.push({ type: "done", reason: "stop", message: msg } as never);
          stream.end(msg as never);
          return;
        }
        if (!("tool" in next)) {
          const msg: Record<string, unknown> = {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            api: (model as { api: string }).api,
            provider: (model as { provider: string }).provider,
            model: (model as { id: string }).id,
            ...usageMsgExtra(undefined),
            stopReason: "stop",
            timestamp: Date.now(),
          };
          stream.push({ type: "start", partial: msg } as never);
          stream.push({ type: "done", reason: "stop", message: msg } as never);
          stream.end(msg as never);
          return;
        }
        const toolName = (next as { tool: string }).tool;
        const toolArgs = (next as { args: Record<string, unknown> }).args;
        const msg: Record<string, unknown> = {
          role: "assistant",
          content: [
            { type: "toolCall", id: `call-${Date.now()}-${Math.random()}`, name: toolName, arguments: toolArgs },
          ],
          api: (model as { api: string }).api,
          provider: (model as { provider: string }).provider,
          model: (model as { id: string }).id,
          ...usageMsgExtra((next as { usage?: Record<string, unknown> | null }).usage),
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
    api: api as never,
  } as never);
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false } as never);
  (runtime as unknown as { registerNativeProvider: (p: unknown) => void }).registerNativeProvider(provider);
  const model = runtime.getModel("jumi-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { modelRuntime: runtime, model };
}

describe("pi eval budget telemetry (production adapter path)", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "eval-budget-pi-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  async function piEnv(fn: () => Promise<void>): Promise<void> {
    const catalogPath = join(dir, "profiles.json");
    await writeFile(catalogPath, goCatalog());
    await withEnv({ JUMI_PI_PROFILES_FILE: catalogPath, JUMI_PI_ALLOWED_ROUTES: GO_PROFILE }, fn);
  }

  test("worker pi carries token usage to spend without a piInvoke fake", async () => {
    await piEnv(async () => {
      const fixture = await loadWorkerEvalFixture("done-while-ci-pending");
      const record = await runWorkerEvalCase({
        fixture,
        runner: { ...LEGACY_RUNNER },
        trial: 1,
        workdirRoot: join(dir, "work"),
        homeRoot: join(dir, "home"),
        tmpRoot: join(dir, "tmp"),
        harness: "pi",
        piSessionDepsFor: async () =>
          makeUsageLoopback([
            {
              tool: "write",
              args: { path: "sum.js", content: "export function sum(a, b) {\n  return a + b;\n}\n" },
              usage: { input: 1_000_000, output: 0 },
            },
            {
              tool: "jumi_set_pr_body",
              args: { markdown: "Adds sum helper.\n\nFixes #1" },
              usage: { input: 1_000_000, output: 0 },
            },
            {
              tool: "jumi_set_handoff",
              args: { notes: "wrote sum.js" },
              usage: { input: 1_000_000, output: 0 },
            },
          ]),
      });
      // Three model requests at 1M input each: counted once per request.
      expect(record.harness).toBe("pi");
      expect(record.spendSource).toBe("list-estimate");
      expect(record.spendUsd).not.toBeNull();
      // Plus the trailing text turn (1 input + 1 output) the loopback emits
      // after the scripted tool calls: still once per request, never doubled.
      expect(record.spendUsd).toBeCloseTo(0.3, 5);
      expect(record.usage).toBeDefined();
    });
  });

  test("worker pi prefers stated allowance over tokens", async () => {
    await piEnv(async () => {
      const fixture = await loadWorkerEvalFixture("done-while-ci-pending");
      const record = await runWorkerEvalCase({
        fixture,
        runner: { ...LEGACY_RUNNER },
        trial: 1,
        workdirRoot: join(dir, "work"),
        homeRoot: join(dir, "home"),
        tmpRoot: join(dir, "tmp"),
        harness: "pi",
        piSessionDepsFor: async () =>
          makeUsageLoopback([
            {
              tool: "write",
              args: { path: "sum.js", content: "export function sum(a, b) {\n  return a + b;\n}\n" },
              usage: { input: 100_000_000, output: 100_000_000, opencode: { allowance: 0.04 } },
            },
            {
              tool: "jumi_set_pr_body",
              args: { markdown: "Adds sum helper.\n\nFixes #1" },
              usage: { input: 100_000_000, output: 100_000_000, opencode: { allowance: 0.03 } },
            },
            {
              tool: "jumi_set_handoff",
              args: { notes: "wrote sum.js" },
              usage: { input: 1, output: 1, opencode: { allowance: 0 } },
            },
            { text: "done", usage: { input: 1, output: 1, opencode: { allowance: 0 } } },
          ]),
      });
      // Allowance sums across every request (0.04 + 0.03 + 0 + 0) and wins over the token estimate.
      expect(record.spendSource).toBe("allowance");
      expect(record.spendUsd).toBeCloseTo(0.07, 9);
    });
  });

  test("review pi carries multi-turn token usage without a piInvoke fake", async () => {
    await piEnv(async () => {
      const fixture = await loadReviewEvalFixture("adult-boundary");
      const record = await runReviewEvalCase({
        fixture,
        half: "defective",
        runner: { ...LEGACY_RUNNER },
        trial: 1,
        workdirRoot: join(dir, "work"),
        homeRoot: join(dir, "home"),
        harness: "pi",
        piSessionDepsFor: async () =>
          makeUsageLoopback([
            {
              tool: "jumi_add_finding",
              args: {
                path: "eligibility.js",
                line: 2,
                severity: "bug",
                title: "Off-by-one: isAdult(18) is false",
                body: "isAdult(18) returns false, want true: an 18-year-old counts as an adult.",
              },
              usage: { input: 500_000, output: 500_000 },
            },
            {
              tool: "jumi_set_verdict",
              args: { state: "failure", reason: "blocking" },
              usage: { input: 500_000, output: 500_000 },
            },
          ]),
      });
      expect(record.harness).toBe("pi");
      expect(record.spendSource).toBe("list-estimate");
      // 1M input at $0.10/M + 1M output at $0.20/M = $0.30 (plus the
      // trailing 1/1 text turn, still once per request).
      expect(record.spendUsd).toBeCloseTo(0.3, 5);
    });
  });

  test("worker spend carries into the reviewer shared cap; missing telemetry stays unmeasurable", async () => {
    await piEnv(async () => {
      const workerFixture = await loadWorkerEvalFixture("done-while-ci-pending");
      const reviewFixture = await loadReviewEvalFixture("adult-boundary");
      const outWorker = join(dir, "wout");
      const outReview = join(dir, "rout");
      const spendFile = join(dir, "spend.txt");
      const workerUsage = { input: 1_000_000, output: 0 };
      await runWorkerEval({
        fixtures: [workerFixture],
        runners: [{ ...LEGACY_RUNNER }],
        trials: 1,
        outDir: outWorker,
        workdirRoot: join(dir, "wwork"),
        homeRoot: join(dir, "whome"),
        tmpRoot: join(dir, "wtmp"),
        harnesses: ["pi"],
        budgetUsd: 10,
        spendFile,
        piSessionDepsFor: async () =>
          makeUsageLoopback([
            {
              tool: "write",
              args: { path: "sum.js", content: "export function sum(a, b) {\n  return a + b;\n}\n" },
              usage: workerUsage,
            },
            {
              tool: "jumi_set_pr_body",
              args: { markdown: "Adds sum helper.\n\nFixes #1" },
              usage: workerUsage,
            },
            { tool: "jumi_set_handoff", args: { notes: "done" }, usage: workerUsage },
          ]),
      });
      // 3M input = $0.30 carried into the shared file (plus the trailing
      // 1/1 text turn, still once per request).
      const carried = Number((await readFile(spendFile, "utf8")).trim().split(/\s+/)[0]);
      expect(carried).toBeCloseTo(0.3, 5);
      // The reviewer shares the cap: its first run costs $0.10, pushing the
      // total over a $0.35 budget so the second half is budget-exhausted
      // (spend 0), which is distinguishable from unmeasurable (spend null).
      const records = await runReviewEval({
        fixtures: [reviewFixture],
        halves: ["defective", "repaired"],
        runners: [{ ...LEGACY_RUNNER }],
        trials: 1,
        outDir: outReview,
        workdirRoot: join(dir, "rwork"),
        homeRoot: join(dir, "rhome"),
        harnesses: ["pi"],
        budgetUsd: 0.35,
        spendFile,
        piSessionDepsFor: async () =>
          makeUsageLoopback([
            {
              tool: "jumi_add_finding",
              args: {
                path: "eligibility.js",
                line: 2,
                severity: "bug",
                title: "Off-by-one: isAdult(18) is false",
                body: "isAdult(18) returns false, want true: an 18-year-old counts as an adult.",
              },
              usage: { input: 1_000_000, output: 0 },
            },
            {
              tool: "jumi_set_verdict",
              args: { state: "failure", reason: "blocking" },
              usage: { input: 1, output: 1 },
            },
          ]),
      });
      expect(records).toHaveLength(2);
      expect(records[0]?.spendSource).toBe("list-estimate");
      expect(records[0]?.spendUsd).toBeCloseTo(0.1, 5);
      expect(records[1]?.inconclusiveReason).toBe("budget-exhausted");
      expect(records[1]?.spendUsd).toBe(0);
      // A trial with no telemetry still refuses the next trial as
      // budget-unmeasurable (spend null), never as exhausted and never free.
      const outMissing = join(dir, "mout");
      let threw = false;
      try {
        await runWorkerEval({
          fixtures: [workerFixture],
          runners: [{ ...LEGACY_RUNNER }],
          trials: 2,
          outDir: outMissing,
          workdirRoot: join(dir, "mwork"),
          homeRoot: join(dir, "mhome"),
          tmpRoot: join(dir, "mtmp"),
          harnesses: ["pi"],
          budgetUsd: 10,
          piSessionDepsFor: async () =>
            makeUsageLoopback([
              { tool: "jumi_set_pr_body", args: { markdown: "x" }, usage: null },
              { tool: "jumi_set_handoff", args: { notes: "x" }, usage: null },
              { text: "done", usage: null },
            ]),
        });
      } catch (err) {
        threw = true;
        expect(String(err)).toMatch(/unmeasurable/);
      }
      expect(threw).toBe(true);
      const jsonl = await readFile(join(outMissing, "results.jsonl"), "utf8");
      const rows = jsonl
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { inconclusiveReason?: string; spendUsd?: number | null });
      expect(rows[1]?.inconclusiveReason).toBe("budget-unmeasurable");
      expect(rows[1]?.spendUsd).toBeNull();
    });
  });
});
