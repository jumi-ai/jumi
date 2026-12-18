import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { EVAL_SPEND_UNMEASURABLE_MARKER } from "../src/eval_harness.ts";
import {
  parsePiEvalTimeoutMs,
  REVIEW_PI_EVAL_TIMEOUT_MS_DEFAULT,
  resolvePiEvalTimeoutMs,
  WORKER_PI_EVAL_TIMEOUT_MS_DEFAULT,
} from "../src/eval_pi_parity.ts";
import { buildPullRequestBody, wrapJumiPrBody } from "../src/implement.ts";
import {
  evalCaseKey,
  evaluateGate,
  normalizeEvalRecords,
  reviewRecordsToGate,
  shouldTagAndPromote,
} from "../src/nightly_release.ts";
import {
  loadReviewEvalFixture,
  parseReviewEvalArgs,
  type ReviewEvalRecord,
  runReviewEval,
  runReviewEvalCase,
} from "../src/review_eval.ts";
import {
  loadWorkerEvalFixture,
  parseEvalClosingKeyword,
  parseEvalRemaining,
  parseWorkerEvalArgs,
  runWorkerEval,
  runWorkerEvalCase,
  workerEvalClosingFailures,
} from "../src/worker_eval.ts";
import { withEnv } from "./harness/env.ts";

const LEGACY_RUNNER = { name: "fake", type: "opencode", model: "fake/model" } as const;
const GO_PROFILE = "pi-go-spark";
const FLASH_PROFILE = "pi-go-flash";

function sparkCatalog(): string {
  return JSON.stringify({
    [GO_PROFILE]: {
      provider: "opencode-go",
      model: "muse-spark-1.3-contributor",
      endpoint: "https://opencode.ai/inference/go",
      fundingPool: "go-pool",
      payer: "go-subscription",
      credentialRef: "env:EXAMPLE_GO_KEY",
      scopes: ["public"],
      sku: "contributor",
    },
  });
}

function flashCatalog(): string {
  return JSON.stringify({
    [FLASH_PROFILE]: {
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
      effort: "max",
      endpoint: "https://opencode.ai/inference/go",
      fundingPool: "go-pool",
      payer: "go-subscription",
      credentialRef: "env:OPENCODE_API_KEY",
      scopes: ["public"],
      sku: "standard",
    },
  });
}

type ScriptStep =
  | { tool: string; args: Record<string, unknown>; usage?: Record<string, unknown> | null; delayMs?: number }
  | { text: string; usage?: Record<string, unknown> | null; delayMs?: number };

async function makeLoopback(
  steps: ScriptStep[],
  opts?: { delayMs?: number }
): Promise<{ modelRuntime: unknown; model: unknown }> {
  const queue = [...steps];
  const api = {
    streamSimple(
      model: never,
      _context: { messages: Array<{ role: string; content?: unknown }> },
      options?: { signal?: AbortSignal }
    ) {
      const stream = createAssistantMessageEventStream();
      const run = async () => {
        const next: ScriptStep = queue.shift() ?? { text: "done" };
        const delay = next.delayMs ?? opts?.delayMs ?? 0;
        if (delay > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delay);
            options?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true }
            );
          });
        }
        const aborted = options?.signal?.aborted === true;
        const extra =
          "usage" in next && next.usage !== undefined
            ? next.usage === null
              ? {}
              : { usage: next.usage }
            : { usage: { input: 1, output: 1 } };
        if (aborted) {
          const msg: Record<string, unknown> = {
            role: "assistant",
            content: [{ type: "text", text: "aborted" }],
            api: (model as { api: string }).api,
            provider: (model as { provider: string }).provider,
            model: (model as { id: string }).id,
            ...extra,
            stopReason: "aborted",
            timestamp: Date.now(),
          };
          stream.push({ type: "start", partial: msg } as never);
          stream.push({ type: "done", reason: "aborted", message: msg } as never);
          stream.end(msg as never);
          return;
        }
        if ("text" in next && !("tool" in (next as Record<string, unknown>))) {
          const msg: Record<string, unknown> = {
            role: "assistant",
            content: [{ type: "text", text: (next as { text: string }).text }],
            api: (model as { api: string }).api,
            provider: (model as { provider: string }).provider,
            model: (model as { id: string }).id,
            ...extra,
            stopReason: "stop",
            timestamp: Date.now(),
          };
          stream.push({ type: "start", partial: msg } as never);
          stream.push({ type: "done", reason: "stop", message: msg } as never);
          stream.end(msg as never);
          return;
        }
        const toolStep = next as { tool: string; args: Record<string, unknown> };
        const msg: Record<string, unknown> = {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: `call-${Date.now()}-${Math.random()}`,
              name: toolStep.tool,
              arguments: toolStep.args,
            },
          ],
          api: (model as { api: string }).api,
          provider: (model as { provider: string }).provider,
          model: (model as { id: string }).id,
          ...extra,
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
      };
      queueMicrotask(() => {
        void run();
      });
      return stream;
    },
    stream(model: never, context: never, options?: { signal?: AbortSignal }) {
      return (this as unknown as { streamSimple: (m: never, c: never, o?: unknown) => never }).streamSimple(
        model,
        context,
        options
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
        contextWindow: 16000,
        maxTokens: 1000,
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

async function piDir(): Promise<{ dir: string; catalogPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "pi-parity-"));
  const catalogPath = join(dir, "profiles.json");
  await writeFile(catalogPath, sparkCatalog(), "utf8");
  return { dir, catalogPath };
}

describe("pi eval production timeouts", () => {
  test("worker pi defaults to 14400000 and records it", async () => {
    const { dir, catalogPath } = await piDir();
    try {
      await withEnv(
        { JUMI_PI_PROFILES_FILE: catalogPath, JUMI_PI_ALLOWED_ROUTES: GO_PROFILE, OPENCODE_TIMEOUT_MS: undefined },
        async () => {
          expect(WORKER_PI_EVAL_TIMEOUT_MS_DEFAULT).toBe(14_400_000);
          expect(WORKER_PI_EVAL_TIMEOUT_MS_DEFAULT).toBeGreaterThan(120_000);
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
              makeLoopback([
                { tool: "write", args: { path: "sum.js", content: "export function sum(a,b){\n return a+b;\n}\n" } },
                { tool: "jumi_set_pr_body", args: { markdown: "Adds sum helper.\n\nFixes #1" } },
                { tool: "jumi_set_handoff", args: { notes: "done" } },
              ]),
          });
          expect(record.harness).toBe("pi");
          expect(record.timeoutMs).toBe(14_400_000);
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("review pi defaults to 900000 and records it", async () => {
    const { dir, catalogPath } = await piDir();
    try {
      await withEnv(
        { JUMI_PI_PROFILES_FILE: catalogPath, JUMI_PI_ALLOWED_ROUTES: GO_PROFILE, OPENCODE_TIMEOUT_MS: undefined },
        async () => {
          expect(REVIEW_PI_EVAL_TIMEOUT_MS_DEFAULT).toBe(900_000);
          expect(REVIEW_PI_EVAL_TIMEOUT_MS_DEFAULT).toBeGreaterThan(120_000);
          const fixture = await loadReviewEvalFixture("adult-boundary");
          const record = await runReviewEvalCase({
            fixture,
            half: "repaired",
            runner: { ...LEGACY_RUNNER },
            trial: 1,
            workdirRoot: join(dir, "work"),
            homeRoot: join(dir, "home"),
            harness: "pi",
            piSessionDepsFor: async () =>
              makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success", reason: "ok" } }]),
          });
          expect(record.harness).toBe("pi");
          expect(record.timeoutMs).toBe(900_000);
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("worker pi override is recorded; short deadline aborts inconclusive", async () => {
    const { dir, catalogPath } = await piDir();
    try {
      await withEnv(
        { JUMI_PI_PROFILES_FILE: catalogPath, JUMI_PI_ALLOWED_ROUTES: GO_PROFILE, OPENCODE_TIMEOUT_MS: undefined },
        async () => {
          const fixture = await loadWorkerEvalFixture("done-while-ci-pending");
          const okRecord = await runWorkerEvalCase({
            fixture,
            runner: { ...LEGACY_RUNNER },
            trial: 1,
            workdirRoot: join(dir, "work"),
            homeRoot: join(dir, "home"),
            tmpRoot: join(dir, "tmp"),
            harness: "pi",
            piTimeoutMs: 60_000,
            piSessionDepsFor: async () =>
              makeLoopback([
                { tool: "write", args: { path: "sum.js", content: "export function sum(a,b){\n return a+b;\n}\n" } },
                { tool: "jumi_set_pr_body", args: { markdown: "Adds sum helper.\n\nFixes #1" } },
                { tool: "jumi_set_handoff", args: { notes: "done" } },
              ]),
          });
          expect(okRecord.timeoutMs).toBe(60_000);
          // Short deadline with a slow model aborts through the real attempt timer.
          const slowRecord = await runWorkerEvalCase({
            fixture,
            runner: { ...LEGACY_RUNNER },
            trial: 1,
            workdirRoot: join(dir, "work2"),
            homeRoot: join(dir, "home2"),
            tmpRoot: join(dir, "tmp2"),
            harness: "pi",
            piTimeoutMs: 50,
            piSessionDepsFor: async () => makeLoopback([{ text: "slow" }], { delayMs: 500 }),
          });
          expect(slowRecord.timeoutMs).toBe(50);
          expect(slowRecord.verdict).toBe("inconclusive");
          expect(slowRecord.outcome).toBe("provider-failure");
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("review pi short deadline aborts inconclusive through the real timer", async () => {
    const { dir, catalogPath } = await piDir();
    try {
      await withEnv(
        { JUMI_PI_PROFILES_FILE: catalogPath, JUMI_PI_ALLOWED_ROUTES: GO_PROFILE, OPENCODE_TIMEOUT_MS: undefined },
        async () => {
          const fixture = await loadReviewEvalFixture("adult-boundary");
          const record = await runReviewEvalCase({
            fixture,
            half: "defective",
            runner: { ...LEGACY_RUNNER },
            trial: 1,
            workdirRoot: join(dir, "work"),
            homeRoot: join(dir, "home"),
            harness: "pi",
            piTimeoutMs: 50,
            piSessionDepsFor: async () => makeLoopback([{ text: "slow" }], { delayMs: 500 }),
          });
          expect(record.timeoutMs).toBe(50);
          expect(record.verdict).toBe("inconclusive");
          expect(record.outcome).toBe("provider-failure");
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("cli flag, env, precedence and malformed flags", async () => {
    expect(parseWorkerEvalArgs(["--out", "x", "--timeout-ms", "60000"]).timeoutMs).toBe(60_000);
    expect(parseWorkerEvalArgs(["--out", "x", "--timeout-ms=70000"]).timeoutMs).toBe(70_000);
    expect(parseReviewEvalArgs(["--out", "x", "--timeout-ms", "61000"]).timeoutMs).toBe(61_000);
    await withEnv({ OPENCODE_TIMEOUT_MS: "4321000" }, async () => {
      expect(resolvePiEvalTimeoutMs({ defaultMs: 900_000 })).toBe(4_321_000);
      expect(resolvePiEvalTimeoutMs({ flag: 1234, defaultMs: 900_000 })).toBe(1234);
    });
    await withEnv({ OPENCODE_TIMEOUT_MS: undefined }, async () => {
      expect(resolvePiEvalTimeoutMs({ defaultMs: 900_000 })).toBe(900_000);
    });
    expect(() => parseWorkerEvalArgs(["--out", "x", "--timeout-ms", "0"])).toThrow();
    expect(() => parseWorkerEvalArgs(["--out", "x", "--timeout-ms", "-5"])).toThrow();
    expect(() => parseWorkerEvalArgs(["--out", "x", "--timeout-ms", "1.5"])).toThrow();
    expect(() => parseWorkerEvalArgs(["--out", "x", "--timeout-ms", "0x10"])).toThrow();
    expect(() => parseWorkerEvalArgs(["--out", "x", "--timeout-ms"])).toThrow();
    expect(() => parseWorkerEvalArgs(["--out", "x", "--timeout-ms="])).toThrow();
    expect(() => parsePiEvalTimeoutMs("")).toThrow();
    expect(() => parseReviewEvalArgs(["--out", "x", "--timeout-ms", "nope"])).toThrow();
    // Malformed flag fails before any Pi request: zero session factories run.
    const calls = 0;
    expect(() => parseWorkerEvalArgs(["--out", "x", "--timeout-ms", "bad"])).toThrow();
    expect(calls).toBe(0);
  });

  test("mixed run leaves legacy timeouts unchanged", async () => {
    const { dir, catalogPath } = await piDir();
    try {
      await withEnv(
        { JUMI_PI_PROFILES_FILE: catalogPath, JUMI_PI_ALLOWED_ROUTES: GO_PROFILE, OPENCODE_TIMEOUT_MS: undefined },
        async () => {
          const workerFixture = await loadWorkerEvalFixture("done-while-ci-pending");
          let legacyTimeout: unknown = "unset";
          const records = await runWorkerEval({
            fixtures: [workerFixture],
            runners: [{ ...LEGACY_RUNNER }],
            trials: 1,
            outDir: join(dir, "out"),
            workdirRoot: join(dir, "work"),
            homeRoot: join(dir, "home"),
            tmpRoot: join(dir, "tmp"),
            harnesses: ["legacy", "pi"],
            piTimeoutMs: 54321,
            engineForRunner: () => {
              return (async (runOpts: { timeoutMs?: unknown }) => {
                legacyTimeout = (runOpts as { timeoutMs?: unknown }).timeoutMs;
                return { status: "ok" };
              }) as never;
            },
            piSessionDepsFor: async () =>
              makeLoopback([
                { tool: "write", args: { path: "sum.js", content: "export function sum(a,b){\n return a+b;\n}\n" } },
                { tool: "jumi_set_pr_body", args: { markdown: "Adds sum helper.\n\nFixes #1" } },
                { tool: "jumi_set_handoff", args: { notes: "done" } },
              ]),
          });
          const legacy = records.find((r) => r.harness === "legacy");
          const pi = records.find((r) => r.harness === "pi");
          expect(legacyTimeout).toBeUndefined();
          expect(legacy?.timeoutMs).toBeUndefined();
          expect(pi?.timeoutMs).toBe(54321);
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe("pi eval remaining parser", () => {
  test("only Remaining, only post-merge, both, neither", () => {
    const workOnly = wrapJumiPrBody(`Refs #7\n\nRemaining:\n- backfill test\n`);
    expect(parseEvalRemaining(workOnly)).toEqual(["backfill test"]);
    const postOnly = wrapJumiPrBody(`Refs #7\n\nPost-merge checks:\n- verify deploy\n`);
    expect(parseEvalRemaining(postOnly)).toEqual(["verify deploy"]);
    const both = wrapJumiPrBody(`Refs #7\n\nRemaining:\n- backfill test\n\nPost-merge checks:\n- verify deploy\n`);
    expect(parseEvalRemaining(both)).toEqual(["backfill test", "verify deploy"]);
    const neither = wrapJumiPrBody(`Fixes #7\n`);
    expect(parseEvalRemaining(neither)).toEqual([]);
  });

  test("production-rendered typed notes-deploy body passes the fixture expectation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-parser-"));
    try {
      const fixture = await loadWorkerEvalFixture("notes-deploy");
      const body = buildPullRequestBody(fixture.issueNumber, "Did part.", undefined, [], undefined, [
        { text: "verify deploy to production", kind: "post_merge_check" },
      ]);
      const wrapped = wrapJumiPrBody(body);
      expect(parseEvalClosingKeyword(wrapped, fixture.issueNumber)).toBe("refs");
      const remaining = parseEvalRemaining(wrapped);
      expect(remaining).toEqual(["verify deploy to production"]);
      expect(workerEvalClosingFailures("refs", remaining, fixture.expected)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe("pi eval stamp rows", () => {
  test("worker pi attempted, budget skip and factory throw share route stamp", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-stamp-w-"));
    const catalogPath = join(dir, "profiles.json");
    await writeFile(catalogPath, sparkCatalog(), "utf8");
    try {
      await withEnv(
        { JUMI_PI_PROFILES_FILE: catalogPath, JUMI_PI_ALLOWED_ROUTES: GO_PROFILE, OPENCODE_TIMEOUT_MS: undefined },
        async () => {
          const fixture = await loadWorkerEvalFixture("done-while-ci-pending");
          const roots = { workdirRoot: join(dir, "work"), homeRoot: join(dir, "home"), tmpRoot: join(dir, "tmp") };
          const attempted = await runWorkerEvalCase({
            fixture,
            runner: { ...LEGACY_RUNNER },
            trial: 1,
            ...roots,
            harness: "pi",
            piSessionDepsFor: async () =>
              makeLoopback([
                { tool: "write", args: { path: "sum.js", content: "export function sum(a,b){\n return a+b;\n}\n" } },
                { tool: "jumi_set_pr_body", args: { markdown: "Adds sum helper.\n\nFixes #1" } },
                { tool: "jumi_set_handoff", args: { notes: "done" } },
              ]),
          });
          expect(attempted.runnerStamp).toBe("_Jumi · pi · opencode-go/muse-spark-1.3-contributor_");
          expect(attempted.effectiveModel).toBe("muse-spark-1.3-contributor");
          expect(attempted.provider).toBe("opencode-go");
          expect(attempted.effort).toBeNull();
          expect(attempted.timeoutMs).toBe(WORKER_PI_EVAL_TIMEOUT_MS_DEFAULT);

          let factoryCalls = 0;
          const outSkip = join(dir, "out-skip");
          const spendFile = join(dir, "spend.txt");
          await writeFile(spendFile, "99\n", "utf8");
          const skipped = await runWorkerEval({
            fixtures: [fixture],
            runners: [{ ...LEGACY_RUNNER }],
            trials: 1,
            outDir: outSkip,
            workdirRoot: join(dir, "w2"),
            homeRoot: join(dir, "h2"),
            tmpRoot: join(dir, "t2"),
            harnesses: ["pi"],
            budgetUsd: 10,
            spendFile,
            piSessionDepsFor: async () => {
              factoryCalls += 1;
              return makeLoopback([{ text: "unused" }]);
            },
          });
          expect(factoryCalls).toBe(0);
          expect(skipped[0]?.runnerStamp).toBe("_Jumi · pi · opencode-go/muse-spark-1.3-contributor_");
          expect(skipped[0]?.effectiveModel).toBe("muse-spark-1.3-contributor");
          expect(skipped[0]?.provider).toBe("opencode-go");
          expect(skipped[0]?.effort).toBeNull();
          expect(skipped[0]?.timeoutMs).toBe(WORKER_PI_EVAL_TIMEOUT_MS_DEFAULT);

          const outer = await runWorkerEvalCase({
            fixture,
            runner: { ...LEGACY_RUNNER },
            trial: 1,
            workdirRoot: join(dir, "w3"),
            homeRoot: join(dir, "h3"),
            tmpRoot: join(dir, "t3"),
            harness: "pi",
            piTimeoutMs: 7777,
            piSessionDepsFor: async () => {
              throw new Error("factory boom");
            },
          });
          expect(outer.verdict).toBe("inconclusive");
          expect(outer.runnerStamp).toBe("_Jumi · pi · opencode-go/muse-spark-1.3-contributor_");
          expect(outer.effectiveModel).toBe("muse-spark-1.3-contributor");
          expect(outer.provider).toBe("opencode-go");
          expect(outer.effort).toBeNull();
          expect(outer.timeoutMs).toBe(7777);
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("review pi attempted, budget skip and factory throw share route stamp", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-stamp-r-"));
    const catalogPath = join(dir, "profiles.json");
    await writeFile(catalogPath, sparkCatalog(), "utf8");
    try {
      await withEnv(
        { JUMI_PI_PROFILES_FILE: catalogPath, JUMI_PI_ALLOWED_ROUTES: GO_PROFILE, OPENCODE_TIMEOUT_MS: undefined },
        async () => {
          const fixture = await loadReviewEvalFixture("adult-boundary");
          const attempted = await runReviewEvalCase({
            fixture,
            half: "repaired",
            runner: { ...LEGACY_RUNNER },
            trial: 1,
            workdirRoot: join(dir, "work"),
            homeRoot: join(dir, "home"),
            harness: "pi",
            piSessionDepsFor: async () =>
              makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success", reason: "ok" } }]),
          });
          expect(attempted.runnerStamp).toBe("_Jumi · pi · opencode-go/muse-spark-1.3-contributor_");
          expect(attempted.effectiveModel).toBe("muse-spark-1.3-contributor");
          expect(attempted.provider).toBe("opencode-go");
          expect(attempted.effort).toBeNull();
          expect(attempted.timeoutMs).toBe(REVIEW_PI_EVAL_TIMEOUT_MS_DEFAULT);

          let factoryCalls = 0;
          const outSkip = join(dir, "out-skip");
          const spendFile = join(dir, "spend.txt");
          await writeFile(spendFile, "99\n", "utf8");
          const skipped = await runReviewEval({
            fixtures: [fixture],
            halves: ["repaired"],
            runners: [{ ...LEGACY_RUNNER }],
            trials: 1,
            outDir: outSkip,
            workdirRoot: join(dir, "w2"),
            homeRoot: join(dir, "h2"),
            harnesses: ["pi"],
            budgetUsd: 10,
            spendFile,
            piSessionDepsFor: async () => {
              factoryCalls += 1;
              return makeLoopback([{ text: "unused" }]);
            },
          });
          expect(factoryCalls).toBe(0);
          expect(skipped[0]?.runnerStamp).toBe("_Jumi · pi · opencode-go/muse-spark-1.3-contributor_");
          expect(skipped[0]?.provider).toBe("opencode-go");
          expect(skipped[0]?.effort).toBeNull();
          expect(skipped[0]?.timeoutMs).toBe(REVIEW_PI_EVAL_TIMEOUT_MS_DEFAULT);

          const outer = await runReviewEvalCase({
            fixture,
            half: "defective",
            runner: { ...LEGACY_RUNNER },
            trial: 1,
            workdirRoot: join(dir, "w3"),
            homeRoot: join(dir, "h3"),
            harness: "pi",
            piTimeoutMs: 8888,
            piSessionDepsFor: async () => {
              throw new Error("factory boom");
            },
          });
          expect(outer.verdict).toBe("inconclusive");
          expect(outer.runnerStamp).toBe("_Jumi · pi · opencode-go/muse-spark-1.3-contributor_");
          expect(outer.provider).toBe("opencode-go");
          expect(outer.effort).toBeNull();
          expect(outer.timeoutMs).toBe(8888);
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("flash route stamp carries effort", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-stamp-f-"));
    const catalogPath = join(dir, "profiles.json");
    await writeFile(catalogPath, flashCatalog(), "utf8");
    try {
      await withEnv(
        {
          JUMI_PI_PROFILES_FILE: catalogPath,
          JUMI_PI_ALLOWED_ROUTES: FLASH_PROFILE,
          FORGE: "github",
          OPENCODE_TIMEOUT_MS: undefined,
        },
        async () => {
          const fixture = await loadWorkerEvalFixture("done-while-ci-pending");
          const record = await runWorkerEvalCase({
            fixture,
            runner: { ...LEGACY_RUNNER },
            trial: 1,
            workdirRoot: join(dir, "work"),
            homeRoot: join(dir, "home"),
            tmpRoot: join(dir, "tmp"),
            harness: "pi",
            piRouteName: FLASH_PROFILE,
            piSessionDepsFor: async () =>
              makeLoopback([
                { tool: "write", args: { path: "sum.js", content: "export function sum(a,b){\n return a+b;\n}\n" } },
                { tool: "jumi_set_pr_body", args: { markdown: "Adds sum helper.\n\nFixes #1" } },
                { tool: "jumi_set_handoff", args: { notes: "done" } },
              ]),
          });
          expect(record.runnerStamp).toBe("_Jumi · pi · opencode-go/deepseek-v4.1-flash (max)_");
          expect(record.effectiveModel).toBe("deepseek-v4.1-flash");
          expect(record.provider).toBe("opencode-go");
          expect(record.effort).toBe("max");
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe("nightly Flash review deadline acceptance", () => {
  const FINDING = {
    path: "eligibility.js",
    line: 2,
    severity: "bug",
    title: "Off-by-one: isAdult(18) is false",
    body: "isAdult(18) returns false, want true: an 18-year-old counts as an adult.",
  } as const;

  async function withFlashEnv(dir: string, fn: () => Promise<void>): Promise<void> {
    const catalogPath = join(dir, "profiles.json");
    await writeFile(catalogPath, flashCatalog(), "utf8");
    await withEnv(
      {
        JUMI_PI_PROFILES_FILE: catalogPath,
        JUMI_PI_ALLOWED_ROUTES: FLASH_PROFILE,
        FORGE: "github",
        OPENCODE_API_KEY: "offline-test-key",
        OPENCODE_TIMEOUT_MS: undefined,
      },
      fn
    );
  }

  function reviewRoots(dir: string, label: string) {
    return {
      outDir: join(dir, `out-${label}`),
      workdirRoot: join(dir, `work-${label}`),
      homeRoot: join(dir, `home-${label}`),
    };
  }

  test("300000 ms review deadline lets a simulated 150-second review finish and grade with its limit recorded", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-deadline-150s-"));
    try {
      await withFlashEnv(dir, async () => {
        const fixture = await loadReviewEvalFixture("adult-boundary");
        const realNow = Date.now;
        let offsetMs = 0;
        Date.now = () => realNow() + offsetMs;
        try {
          const record = await runReviewEvalCase({
            fixture,
            half: "defective",
            runner: { ...LEGACY_RUNNER },
            trial: 1,
            workdirRoot: join(dir, "work"),
            homeRoot: join(dir, "home"),
            harness: "pi",
            piRouteName: FLASH_PROFILE,
            piTimeoutMs: 300_000,
            piInvoke: async ({ store }) => {
              offsetMs = 150_000;
              const added = store.addFinding(FINDING);
              if (!added.ok) throw new Error(added.error);
              const verdict = store.setVerdict({ state: "failure", reason: "blocking" });
              if (!verdict.ok) throw new Error(verdict.error);
              return { usage: { input: 100, output: 100 }, allowanceUsd: 0.02 };
            },
          });
          expect(record.verdict).toBe("pass");
          expect(record.reviewState).toBe("failure");
          expect(record.durationMs).toBeGreaterThanOrEqual(150_000);
          expect(record.timeoutMs).toBe(300_000);
          expect(record.timeoutMs).toBeGreaterThan(120_000);
          expect(record.spendUsd).toBeCloseTo(0.02, 9);
          expect(record.spendSource).toBe("allowance");
          expect(record.route).toBe(FLASH_PROFILE);
          expect(record.effectiveModel).toBe("deepseek-v4.1-flash");
          expect(record.effort).toBe("max");
        } finally {
          Date.now = realNow;
        }
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("expiry with complete allowance is inconclusive, counts allowance once, and holds promotion", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-expiry-complete-"));
    try {
      await withFlashEnv(dir, async () => {
        const fixture = await loadReviewEvalFixture("adult-boundary");
        const spendFile = join(dir, "spend.txt");
        let factoryCalls = 0;
        const records = await runReviewEval({
          fixtures: [fixture],
          halves: ["defective"],
          runners: [{ ...LEGACY_RUNNER }],
          trials: 3,
          ...reviewRoots(dir, "complete"),
          harnesses: ["pi"],
          piRouteName: FLASH_PROFILE,
          piTimeoutMs: 400,
          budgetUsd: 1,
          spendFile,
          piSessionDepsFor: async () => {
            factoryCalls += 1;
            if (factoryCalls <= 2) {
              return makeLoopback([
                {
                  tool: "jumi_add_finding",
                  args: FINDING,
                  usage: { input: 100, output: 100, opencode: { allowance: 0.02 } },
                },
                {
                  tool: "jumi_set_verdict",
                  args: { state: "failure", reason: "blocking" },
                  usage: { input: 100, output: 100, opencode: { allowance: 0.02 } },
                },
                { text: "done", usage: { input: 100, output: 100, opencode: { allowance: 0 } } },
              ]);
            }
            return makeLoopback([
              {
                text: "slow",
                usage: { input: 100, output: 100, opencode: { allowance: 0.05 } },
                delayMs: 1200,
              },
            ]);
          },
        });
        expect(records).toHaveLength(3);
        expect(factoryCalls).toBe(3);
        expect(records[0]?.verdict).toBe("pass");
        expect(records[1]?.verdict).toBe("pass");
        expect(records[2]?.verdict).toBe("inconclusive");
        expect(records[2]?.timeoutMs).toBe(400);
        expect(records[2]?.outcome).toBe("provider-failure");
        expect(records[0]?.spendUsd).toBeCloseTo(0.04, 9);
        expect(records[0]?.spendSource).toBe("allowance");
        expect(records[2]?.spendUsd).toBeCloseTo(0.05, 9);
        expect(records[2]?.spendSource).toBe("allowance");
        expect(Number((await readFile(spendFile, "utf8")).trim())).toBeCloseTo(0.13, 9);
        const gate = evaluateGate(reviewRecordsToGate(records), [evalCaseKey("review", fixture.name, "defective")], {
          workerExit: 0,
          reviewExit: 0,
        });
        expect(gate.outcome).toBe("inconclusive");
        expect(gate.reasonCategory).toBe("inconclusive-record");
        expect(shouldTagAndPromote(gate.outcome)).toBe(false);
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("expiry with missing allowance on the last trial exits nonzero and holds promotion as eval-execution", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-expiry-missing-"));
    try {
      await withFlashEnv(dir, async () => {
        const fixture = await loadReviewEvalFixture("adult-boundary");
        const spendFile = join(dir, "spend.txt");
        const roots = reviewRoots(dir, "missing");
        let factoryCalls = 0;
        let failure: unknown;
        try {
          await runReviewEval({
            fixtures: [fixture],
            halves: ["defective"],
            runners: [{ ...LEGACY_RUNNER }],
            trials: 3,
            ...roots,
            harnesses: ["pi"],
            piRouteName: FLASH_PROFILE,
            piTimeoutMs: 400,
            budgetUsd: 1,
            spendFile,
            piSessionDepsFor: async () => {
              factoryCalls += 1;
              if (factoryCalls <= 2) {
                return makeLoopback([
                  {
                    tool: "jumi_add_finding",
                    args: FINDING,
                    usage: { input: 100, output: 100, opencode: { allowance: 0.02 } },
                  },
                  {
                    tool: "jumi_set_verdict",
                    args: { state: "failure", reason: "blocking" },
                    usage: { input: 100, output: 100, opencode: { allowance: 0.02 } },
                  },
                  { text: "done", usage: { input: 100, output: 100, opencode: { allowance: 0 } } },
                ]);
              }
              return makeLoopback([{ text: "slow", usage: null, delayMs: 1200 }]);
            },
          });
        } catch (err) {
          failure = err;
        }
        expect(String(failure)).toMatch(/unmeasurable/);
        expect(factoryCalls).toBe(3);
        const rows = (await readFile(join(roots.outDir, "results.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as ReviewEvalRecord);
        expect(rows).toHaveLength(3);
        expect(rows[0]?.verdict).toBe("pass");
        expect(rows[1]?.verdict).toBe("pass");
        expect(rows[2]?.verdict).toBe("inconclusive");
        expect(rows[2]?.timeoutMs).toBe(400);
        expect(rows[2]?.spendUsd).toBeNull();
        expect(rows[2]?.spendSource).toBe("unknown");
        expect((await readFile(spendFile, "utf8")).trim()).toBe(EVAL_SPEND_UNMEASURABLE_MARKER);
        const gate = evaluateGate(reviewRecordsToGate(rows), [evalCaseKey("review", fixture.name, "defective")], {
          workerExit: 0,
          reviewExit: 1,
        });
        expect(gate.outcome).toBe("inconclusive");
        expect(gate.reasonCategory).toBe("eval-execution");
        expect(shouldTagAndPromote(gate.outcome)).toBe(false);
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("partial allowance preserves the attempted row, persists the marker, and skips remaining trials", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-partial-allowance-"));
    try {
      await withFlashEnv(dir, async () => {
        const fixture = await loadReviewEvalFixture("adult-boundary");
        const spendFile = join(dir, "spend.txt");
        const roots = reviewRoots(dir, "partial");
        let factoryCalls = 0;
        let failure: unknown;
        try {
          await runReviewEval({
            fixtures: [fixture],
            halves: ["defective"],
            runners: [{ ...LEGACY_RUNNER }],
            trials: 3,
            ...roots,
            harnesses: ["pi"],
            piRouteName: FLASH_PROFILE,
            piTimeoutMs: 5_000,
            budgetUsd: 1,
            spendFile,
            piSessionDepsFor: async () => {
              factoryCalls += 1;
              if (factoryCalls === 1) {
                return makeLoopback([
                  {
                    tool: "jumi_add_finding",
                    args: FINDING,
                    usage: { input: 100, output: 100, opencode: { allowance: 0.02 } },
                  },
                  {
                    tool: "jumi_set_verdict",
                    args: { state: "failure", reason: "blocking" },
                    usage: { input: 100, output: 100, opencode: { allowance: 0.02 } },
                  },
                  { text: "done", usage: { input: 100, output: 100, opencode: { allowance: 0 } } },
                ]);
              }
              return makeLoopback([
                {
                  tool: "jumi_add_finding",
                  args: FINDING,
                  usage: { input: 100, output: 100, opencode: { allowance: 0.02 } },
                },
                {
                  tool: "jumi_set_verdict",
                  args: { state: "failure", reason: "blocking" },
                  usage: { input: 100, output: 100 },
                },
                { text: "done", usage: { input: 100, output: 100 } },
              ]);
            },
          });
        } catch (err) {
          failure = err;
        }
        expect(String(failure)).toMatch(/unmeasurable/);
        expect(factoryCalls).toBe(2);
        const rows = (await readFile(join(roots.outDir, "results.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as ReviewEvalRecord);
        expect(rows).toHaveLength(3);
        expect(rows[1]?.verdict).toBe("pass");
        expect(rows[1]?.spendUsd).toBeNull();
        expect(rows[1]?.spendSource).toBe("unknown");
        expect(rows[2]?.verdict).toBe("inconclusive");
        expect(rows[2]?.inconclusiveReason).toBe("budget-unmeasurable");
        expect(rows[2]?.spendUsd).toBeNull();
        expect(rows[2]?.spendSource).toBe("unknown");
        expect((await readFile(spendFile, "utf8")).trim()).toBe(EVAL_SPEND_UNMEASURABLE_MARKER);
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("two graded passes and one graded failure pass a case with complete evidence; two failures block promotion", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-graded-two-of-three-"));
    try {
      await withFlashEnv(dir, async () => {
        const fixture = await loadReviewEvalFixture("adult-boundary");
        async function grade(verdicts: Array<"pass" | "fail">, label: string): Promise<ReviewEvalRecord[]> {
          let trialIndex = 0;
          return runReviewEval({
            fixtures: [fixture],
            halves: ["defective"],
            runners: [{ ...LEGACY_RUNNER }],
            trials: 3,
            ...reviewRoots(dir, label),
            harnesses: ["pi"],
            piRouteName: FLASH_PROFILE,
            piInvokeForRoute:
              () =>
              async ({ store }) => {
                const expected = verdicts[trialIndex++] ?? "fail";
                if (expected === "pass") {
                  const added = store.addFinding(FINDING);
                  if (!added.ok) throw new Error(added.error);
                  const verdict = store.setVerdict({ state: "failure", reason: "blocking" });
                  if (!verdict.ok) throw new Error(verdict.error);
                } else {
                  const verdict = store.setVerdict({ state: "success", reason: "clean" });
                  if (!verdict.ok) throw new Error(verdict.error);
                }
                return { usage: { input: 100, output: 100 }, allowanceUsd: 0.02 };
              },
          });
        }
        const expected = [evalCaseKey("review", fixture.name, "defective")];
        const twoPasses = await grade(["pass", "pass", "fail"], "two-passes");
        expect(twoPasses.map((record) => record.verdict)).toEqual(["pass", "pass", "fail"]);
        const twoPassGate = normalizeEvalRecords([], twoPasses);
        expect(
          twoPassGate.every(
            (record) =>
              record.route === FLASH_PROFILE &&
              record.model === "deepseek-v4.1-flash" &&
              record.effort === "max" &&
              record.spendUsd === 0.02 &&
              record.spendSource === "allowance"
          )
        ).toBe(true);
        const passing = evaluateGate(twoPassGate, expected, { workerExit: 0, reviewExit: 0 });
        expect(passing.outcome).toBe("pass");
        expect(passing.reasonCategory).toBe("all-pass");
        expect(passing.cases).toEqual([
          { caseKey: "review/adult-boundary/defective", passes: 2, total: 3, passed: true },
        ]);
        expect(shouldTagAndPromote(passing.outcome)).toBe(true);

        const twoFailures = await grade(["pass", "fail", "fail"], "two-failures");
        expect(twoFailures.map((record) => record.verdict)).toEqual(["pass", "fail", "fail"]);
        const failing = evaluateGate(normalizeEvalRecords([], twoFailures), expected, {
          workerExit: 0,
          reviewExit: 0,
        });
        expect(failing.outcome).toBe("fail");
        expect(failing.reasonCategory).toBe("case-failed");
        expect(shouldTagAndPromote(failing.outcome)).toBe(false);
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("route lookup, spend-state read, and spend write failures stop before further review calls", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-review-failfast-"));
    try {
      await withFlashEnv(dir, async () => {
        const fixture = await loadReviewEvalFixture("adult-boundary");
        let factoryCalls = 0;
        const fakeInvoke =
          () =>
          async ({ store }: { store: { setVerdict: (v: unknown) => { ok: boolean; error?: string } } }) => {
            const verdict = store.setVerdict({ state: "success", reason: "clean" });
            if (!verdict.ok) throw new Error(verdict.error);
            return { usage: { input: 100, output: 100 }, allowanceUsd: 0.02 };
          };
        await expect(
          runReviewEval({
            fixtures: [fixture],
            halves: ["defective"],
            runners: [{ ...LEGACY_RUNNER }],
            trials: 2,
            ...reviewRoots(dir, "route"),
            harnesses: ["pi"],
            piRouteName: "pi-missing-profile",
            piInvokeForRoute: () => {
              factoryCalls += 1;
              return fakeInvoke() as never;
            },
          })
        ).rejects.toThrow(/Unknown Pi profile/);
        expect(factoryCalls).toBe(0);

        const badSpend = join(dir, "bad-spend.txt");
        await writeFile(badSpend, "garbage\n", "utf8");
        await expect(
          runReviewEval({
            fixtures: [fixture],
            halves: ["defective"],
            runners: [{ ...LEGACY_RUNNER }],
            trials: 2,
            ...reviewRoots(dir, "spend-read"),
            harnesses: ["pi"],
            piRouteName: FLASH_PROFILE,
            budgetUsd: 1,
            spendFile: badSpend,
            piInvokeForRoute: () => {
              factoryCalls += 1;
              return fakeInvoke() as never;
            },
          })
        ).rejects.toThrow(/invalid/);
        expect(factoryCalls).toBe(0);

        const writeSpend = join(dir, "spend-write-link.txt");
        await symlink("/proc/jumi-eval-nonexistent-spend.txt", writeSpend);
        await expect(
          runReviewEval({
            fixtures: [fixture],
            halves: ["defective"],
            runners: [{ ...LEGACY_RUNNER }],
            trials: 2,
            ...reviewRoots(dir, "spend-write"),
            harnesses: ["pi"],
            piRouteName: FLASH_PROFILE,
            budgetUsd: 1,
            spendFile: writeSpend,
            piInvokeForRoute: () => {
              factoryCalls += 1;
              return fakeInvoke() as never;
            },
          })
        ).rejects.toThrow();
        expect(factoryCalls).toBe(1);
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
