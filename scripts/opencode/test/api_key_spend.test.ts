import { describe, expect, test } from "bun:test";
import {
  DEFAULT_API_KEY_RUN_ASSUMED_USD,
  MAX_API_KEY_USD_PER_MONTH_ENV,
  resolveApiKeyUsdCap,
  utcMonthBounds,
} from "../src/api_key_spend.ts";
import { collectBoardRunnerState, sanitizeBoardRunnerState } from "../src/board_runner_state.ts";
import { runClaude } from "../src/claude.ts";
import { ClaudeStreamParser } from "../src/claude_usage.ts";
import { loadConfig } from "../src/config.ts";
import { withEngineChain } from "../src/fallback.ts";
import {
  bindActiveModelRunLease,
  isModelRunLimitWaitError,
  type ModelRunLimitWaitError,
  parseLimitWaitMarker,
  runWithModelRunRecorder,
} from "../src/model_run_limit.ts";
import { prepareQuotaRuntime } from "../src/quota_ledger.ts";
import { type JobKind, MemoryReviewJobStore, renderQueueMetrics } from "../src/review_jobs.ts";
import type { NamedRunner } from "../src/runners.ts";
import { processWorkerTick } from "../src/worker.ts";
import { loadWorkerConfig } from "../src/worker_config.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeIssueJob, makeJob, makeWorkerConfig } from "./fixtures.ts";
import { withFakeClaude } from "./harness/bins.ts";
import { withEnv } from "./harness/env.ts";
import { withWorkspace } from "./harness/temp.ts";

const REQUIRED_CONFIG = {
  GITEA_URL: "https://gitea.kirmanak.stream/",
  GITEA_BOT_TOKEN: "bot-token",
  GITEA_WEBHOOK_SECRET: "secret",
  JUMI_ROLE: "router",
  DATABASE_URL: "postgres://jumi",
};
const REQUIRED_WORKER = {
  GITEA_URL: "https://gitea.kirmanak.stream/",
  GITEA_BOT_TOKEN: "bot-token",
  GITEA_WEBHOOK_SECRET: "secret",
};

const T0 = Date.UTC(2026, 1, 15, 12, 0, 0);
const NEXT_MONTH = Date.UTC(2026, 2, 1, 0, 0, 0);

async function waitForPath(path: string): Promise<void> {
  for (let attempt = 0; attempt < 2_000; attempt++) {
    if (await Bun.file(path).exists()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${path}`);
}

const claudeApi: NamedRunner = {
  name: "claude-api",
  type: "claude",
  model: "claude-opus-5",
  effort: "high",
  auth: "api-key",
  authEnv: "MY_KEY",
};
const claudeSub: NamedRunner = { name: "claude-sub", type: "claude", model: "claude-opus-5", effort: "high" };

function workerApi() {
  return makeIssueApi({
    getRepo: async () => ({
      id: 10,
      name: "demo",
      full_name: "kirmanak/demo",
      html_url: "https://gitea.kirmanak.stream/kirmanak/demo",
      clone_url: "https://gitea.kirmanak.stream/kirmanak/demo.git",
      default_branch: "main",
      owner: { login: "kirmanak" },
      private: true,
    }),
    getRepoFile: async () => ({ found: false as const }),
  });
}

describe("MAX_API_KEY_USD_PER_MONTH config", () => {
  test("positive decimals parse; unset is no cap; invalid fails process start on both loaders", () => {
    expect(loadConfig(REQUIRED_CONFIG).maxApiKeyUsdPerMonth).toBeUndefined();
    expect(
      loadConfig({ ...REQUIRED_CONFIG, [MAX_API_KEY_USD_PER_MONTH_ENV]: "" }).maxApiKeyUsdPerMonth
    ).toBeUndefined();
    expect(loadConfig({ ...REQUIRED_CONFIG, [MAX_API_KEY_USD_PER_MONTH_ENV]: "12.5" }).maxApiKeyUsdPerMonth).toBe(12.5);
    expect(loadConfig({ ...REQUIRED_CONFIG, [MAX_API_KEY_USD_PER_MONTH_ENV]: "0.5" }).maxApiKeyUsdPerMonth).toBe(0.5);
    for (const bad of ["0", "-1", "abc", "1.2.3", "NaN", "Infinity"]) {
      expect(() => loadConfig({ ...REQUIRED_CONFIG, [MAX_API_KEY_USD_PER_MONTH_ENV]: bad })).toThrow(
        "Invalid positive number"
      );
    }
    expect(loadWorkerConfig(REQUIRED_WORKER).maxApiKeyUsdPerMonth).toBeUndefined();
    expect(loadWorkerConfig({ ...REQUIRED_WORKER, [MAX_API_KEY_USD_PER_MONTH_ENV]: "7.25" }).maxApiKeyUsdPerMonth).toBe(
      7.25
    );
    expect(() => loadWorkerConfig({ ...REQUIRED_WORKER, [MAX_API_KEY_USD_PER_MONTH_ENV]: "0" })).toThrow(
      "Invalid positive number"
    );
    expect(resolveApiKeyUsdCap({ maxApiKeyUsdPerMonth: 4.5 }, {})).toBe(4.5);
    expect(resolveApiKeyUsdCap({}, { [MAX_API_KEY_USD_PER_MONTH_ENV]: "3.25" })).toBe(3.25);
    expect(resolveApiKeyUsdCap({}, {})).toBeNull();
  });
});

describe("Claude result cost parsing", () => {
  test("reads total_cost_usd and session_id from a stream", () => {
    const parser = new ClaudeStreamParser();
    parser.push(
      new TextEncoder().encode(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "sess-1" })}\n${JSON.stringify({
          type: "result",
          subtype: "success",
          result: "done",
          total_cost_usd: 1.25,
          modelUsage: {},
        })}\n`
      )
    );
    parser.end();
    expect(parser.costUsd()).toBe(1.25);
    expect(parser.sessionId()).toBe("sess-1");
  });

  test("a zeroed result keeps zero (treated as missing by accounting)", () => {
    const parser = new ClaudeStreamParser();
    parser.push(new TextEncoder().encode(`${JSON.stringify({ type: "result", result: "done", total_cost_usd: 0 })}\n`));
    parser.end();
    expect(parser.costUsd()).toBe(0);
  });
});

describe("API-key monthly spend ledger", () => {
  test("assumes the highest reported single-run cost, defaults to $10, and keeps assumed on zero/missing", async () => {
    const store = new MemoryReviewJobStore();
    const cap = 100;
    const a = await store.admitModelRun({
      jobId: 1,
      jobKey: "a",
      kind: "review",
      limit: null,
      apiKey: true,
      usdCap: cap,
      now: new Date(T0),
    });
    expect(a.admitted).toBe(true);
    expect(a.assumedUsd).toBe(DEFAULT_API_KEY_RUN_ASSUMED_USD);
    expect(a.monthSpendUsd).toBe(10);
    const b = await store.admitModelRun({
      jobId: 2,
      jobKey: "b",
      kind: "implement",
      limit: null,
      apiKey: true,
      usdCap: cap,
      now: new Date(T0 + 1_000),
    });
    expect(b.assumedUsd).toBe(10);
    expect(b.monthSpendUsd).toBe(20);

    const reported = await store.recordModelRunCost({
      runId: a.runId ?? 0,
      totalCostUsd: 3.5,
      sessionId: "s-one",
      now: new Date(T0 + 2_000),
    });
    expect(reported.monthSpendUsd).toBe(13.5);
    const c = await store.admitModelRun({
      jobId: 3,
      jobKey: "c",
      kind: "review",
      limit: null,
      apiKey: true,
      usdCap: cap,
      now: new Date(T0 + 3_000),
    });
    expect(c.assumedUsd).toBe(3.5);
    expect(c.monthSpendUsd).toBe(17);

    // A zeroed crash result adds nothing and does not replace the assumption.
    const zero = await store.recordModelRunCost({
      runId: c.runId ?? 0,
      totalCostUsd: 0,
      sessionId: "s-crash",
      now: new Date(T0 + 4_000),
    });
    expect(zero.monthSpendUsd).toBe(17);
  });

  test("review and worker jobs add to the same month total and the next API-key run is refused at the cap", async () => {
    const store = new MemoryReviewJobStore();
    const cap = 15;
    await store.enqueue(makeJob({ delivery: "review-delivery" }));
    await store.enqueueIssue(makeIssueJob({ issueNumber: 31, delivery: "issue-delivery" }));
    const reviewRow = (await store.lease("engine-1", 60_000, new Date(T0)))!;
    const workerRow = (await store.lease("worker-1", 60_000, new Date(T0), ["implement", "follow-up", "conflict"]))!;

    const run = (row: { id: number; jobKey: string; kind: JobKind }, costUsd: number, sessionId: string) =>
      runWithModelRunRecorder({ usdCap: cap, now: () => T0 }, async () => {
        bindActiveModelRunLease({ jobId: row.id, jobKey: row.jobKey, kind: row.kind, store });
        const chain = withEngineChain(async () => ({ status: "ok" as const, exitCode: 0, costUsd, sessionId }), {
          chain: [claudeApi],
          selection: "ordered",
        });
        return chain({ model: claudeApi.model, type: "claude", workdir: "/w" });
      });

    expect((await run(reviewRow, 10, "review-session")).status).toBe("ok");
    expect((await run(workerRow, 5, "worker-session")).status).toBe("ok");
    expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(15);

    const referee = await store.admitModelRun({
      jobId: 3,
      jobKey: "referee",
      kind: "review",
      limit: null,
      apiKey: true,
      usdCap: cap,
      now: new Date(T0 + 5_000),
    });
    expect(referee.admitted).toBe(false);
    expect(referee.limitName).toBe(MAX_API_KEY_USD_PER_MONTH_ENV);
    expect(referee.dueAtMs).toBe(NEXT_MONTH);
  });

  test("two jobs racing for the last dollars: the second sees the first assumed cost", async () => {
    const store = new MemoryReviewJobStore();
    const cap = 10;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstAdmitted!: () => void;
    const firstAdmittedGate = new Promise<void>((resolve) => {
      firstAdmitted = resolve;
    });
    const start = (jobKey: string, gate?: Promise<void>, onStarted?: () => void) =>
      runWithModelRunRecorder({ usdCap: cap, now: () => T0 }, async () => {
        bindActiveModelRunLease({ jobId: null, jobKey, kind: "implement", store });
        const chain = withEngineChain(
          async () => {
            onStarted?.();
            if (gate) await gate;
            return { status: "ok" as const, exitCode: 0 };
          },
          { chain: [claudeApi], selection: "ordered" }
        );
        return chain({ model: claudeApi.model, type: "claude", workdir: "/w" });
      });
    const first = start("first", firstGate, firstAdmitted);
    await firstAdmittedGate;
    let secondError: unknown;
    try {
      await start("second");
    } catch (err) {
      secondError = err;
    }
    expect(isModelRunLimitWaitError(secondError)).toBe(true);
    expect((secondError as ModelRunLimitWaitError).limitName).toBe(MAX_API_KEY_USD_PER_MONTH_ENV);
    releaseFirst();
    expect((await first).status).toBe("ok");
    expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(10);
  });

  test("a killed run counts, a resumed cumulative report replaces assumed costs once, and wakes a waiter", async () => {
    const store = new MemoryReviewJobStore();
    const cap = 15;
    const runResult = (jobKey: string, result: { status: "ok" | "timeout"; costUsd?: number; sessionId: string }) =>
      runWithModelRunRecorder({ usdCap: cap, now: () => T0 }, async () => {
        bindActiveModelRunLease({ jobId: null, jobKey, kind: "implement", store });
        const chain = withEngineChain(async () => ({ exitCode: 0, ...result }), {
          chain: [claudeApi],
          selection: "ordered",
        });
        return chain({ model: claudeApi.model, type: "claude", workdir: "/w" });
      });
    // Run A is killed before reporting a cost: its $10 assumption counts.
    const killed = await runResult("killed", { status: "timeout", sessionId: "sess-family" });
    expect(killed.status).toBe("timeout");
    expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(10);

    // Run B resumes the same session in the same month; its assumed cost reaches the cap.
    let releaseB!: () => void;
    const bGate = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    let bStarted!: () => void;
    const bStartedGate = new Promise<void>((resolve) => {
      bStarted = resolve;
    });
    const bPromise = runWithModelRunRecorder({ usdCap: cap, now: () => T0 }, async () => {
      bindActiveModelRunLease({ jobId: null, jobKey: "resumed", kind: "implement", store });
      const chain = withEngineChain(
        async () => {
          bStarted();
          await bGate;
          return { status: "ok" as const, exitCode: 0, costUsd: 4, sessionId: "sess-family" };
        },
        { chain: [claudeApi], selection: "ordered" }
      );
      return chain({ model: claudeApi.model, type: "claude", workdir: "/w" });
    });
    await bStartedGate;
    expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(20);

    // A waiting job parks at the cap while B is still running.
    await store.enqueueIssue(makeIssueJob({ issueNumber: 44, delivery: "waiter" }));
    await withWorkspace(async (home) => {
      await processWorkerTick(
        store,
        makeWorkerConfig({ home, maxApiKeyUsdPerMonth: cap }),
        workerApi(),
        "worker-wait",
        {
          now: () => T0 + 1_000,
          implement: async (opts) => {
            const chain = withEngineChain(async () => ({ status: "ok" as const, exitCode: 0 }), {
              chain: [claudeApi],
              selection: "ordered",
              ...(opts.quotaRuntime ? { quotaRuntime: opts.quotaRuntime } : {}),
            });
            await chain({ model: claudeApi.model, type: "claude", workdir: home });
            return { status: "skipped" as const, reason: "done" };
          },
        },
        () => {}
      );
    });
    const waiting = (await store.get(1))!;
    expect(waiting.state).toBe("queued");
    expect(waiting.attempt).toBe(0);
    expect(waiting.leasedUntil).toBe(NEXT_MONTH);
    expect(parseLimitWaitMarker(waiting.error)?.limitName).toBe(MAX_API_KEY_USD_PER_MONTH_ENV);

    releaseB();
    expect((await bPromise).status).toBe("ok");
    // Cumulative 4 replaces both assumed costs (killed A and resumed B) exactly once.
    expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(4);
    const woken = (await store.get(1))!;
    expect(woken.leasedUntil).toBeNull();
    expect(woken.state).toBe("queued");
  });

  test("a session resumed twice across a month boundary counts each increase once", async () => {
    const store = new MemoryReviewJobStore();
    const cap = 100;
    const jan31 = Date.UTC(2026, 0, 31, 23, 0, 0);
    const feb1 = Date.UTC(2026, 1, 1, 1, 0, 0);
    const feb2 = Date.UTC(2026, 1, 2, 1, 0, 0);
    const run = async (key: string, startedAt: number, totalCostUsd: number) => {
      const admitted = await store.admitModelRun({
        jobId: null,
        jobKey: key,
        kind: "implement",
        limit: null,
        apiKey: true,
        usdCap: cap,
        now: new Date(startedAt),
      });
      expect(admitted.admitted).toBe(true);
      await store.recordModelRunCost({
        runId: admitted.runId ?? 0,
        totalCostUsd,
        sessionId: "sess-across-months",
        now: new Date(startedAt + 1_000),
      });
    };
    await run("a", jan31, 1);
    await run("b", feb1, 1.5);
    await run("c", feb2, 2);
    expect((await store.getApiKeyMonthlySpend(new Date(jan31))).spentUsd).toBe(1);
    expect((await store.getApiKeyMonthlySpend(new Date(feb1))).spentUsd).toBe(1);
    expect((await store.getApiKeyMonthlySpend(new Date(feb2))).spentUsd).toBe(1);
  });

  test("at the cap even a resume in the same job skips the API-key runner", async () => {
    const store = new MemoryReviewJobStore();
    const cap = 5;
    const runtime = await prepareQuotaRuntime({
      store,
      config: { maxApiKeyUsdPerMonth: cap },
      now: () => T0,
      log: () => {},
    });
    const called: string[] = [];
    const chain = withEngineChain(
      async (opts) => {
        called.push(opts.runnerName ?? "");
        return { status: "ok" as const, exitCode: 0, costUsd: 5, sessionId: "sess-job" };
      },
      { chain: [claudeApi, claudeSub], selection: "ordered", quotaRuntime: runtime }
    );
    await runWithModelRunRecorder({ usdCap: cap, now: () => T0 }, async () => {
      bindActiveModelRunLease({ jobId: null, jobKey: "same-job", kind: "implement", store });
      await chain({ model: claudeApi.model, type: "claude", workdir: "/w" });
      await chain({ model: claudeApi.model, type: "claude", workdir: "/w", continueSession: true });
    });
    expect(called).toEqual(["claude-api", "claude-sub"]);
    expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(5);

    // With only the API-key runner left, a resume in the same job waits instead of spawning.
    let resumedCalls = 0;
    const onlyApiKey = withEngineChain(
      async () => {
        resumedCalls++;
        return { status: "ok" as const, exitCode: 0 };
      },
      { chain: [claudeApi], selection: "ordered", quotaRuntime: runtime }
    );
    let error: unknown;
    try {
      await runWithModelRunRecorder({ usdCap: cap, now: () => T0 }, async () => {
        bindActiveModelRunLease({ jobId: null, jobKey: "same-job-2", kind: "implement", store });
        await onlyApiKey({ model: claudeApi.model, type: "claude", workdir: "/w", continueSession: true });
      });
    } catch (err) {
      error = err;
    }
    expect(resumedCalls).toBe(0);
    expect(isModelRunLimitWaitError(error)).toBe(true);
    expect((error as ModelRunLimitWaitError).limitName).toBe(MAX_API_KEY_USD_PER_MONTH_ENV);
  });
});

describe("API-key monthly cap through real Claude output", () => {
  const initEvent = JSON.stringify({ type: "system", subtype: "init", session_id: "sess-real" });
  const resultEvent = JSON.stringify({
    type: "result",
    subtype: "success",
    result: "done",
    total_cost_usd: 2.5,
    modelUsage: {},
  });

  test("a legacy API-key run reports total_cost_usd with its run record", async () => {
    const store = new MemoryReviewJobStore();
    const cap = 5;
    const runtime = await prepareQuotaRuntime({
      store,
      config: { maxApiKeyUsdPerMonth: cap },
      now: () => T0,
      log: () => {},
    });
    await withEnv({ MY_KEY: "api-key-value", [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined }, async () => {
      await withFakeClaude(
        `#!/bin/sh
printf '%s\\n' '${initEvent}'
printf '%s\\n' '${resultEvent}'
`,
        async (workdir) => {
          await runWithModelRunRecorder({ usdCap: cap, now: () => T0 }, async () => {
            bindActiveModelRunLease({ jobId: null, jobKey: "real-api-key", kind: "review", store });
            const chain = withEngineChain(async (opts) => runClaude({ ...opts, prompt: "prompt" }), {
              chain: [claudeApi],
              selection: "ordered",
              quotaRuntime: runtime,
            });
            const result = await chain({
              model: claudeApi.model,
              type: "claude",
              workdir,
              home: "/data",
              sanitizeEnv: true,
            });
            expect(result.status).toBe("ok");
            expect(result.costUsd).toBe(2.5);
            expect(result.sessionId).toBe("sess-real");
          });
        }
      );
    });
    expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(2.5);
    const row = store.modelRuns.find((candidate) => candidate.apiKey === true);
    expect(row?.costReported).toBe(true);
    expect(row?.costUsd).toBe(2.5);
    expect(row?.sessionId).toBe("sess-real");
  });

  test("a subscription run that reports total_cost_usd adds nothing", async () => {
    const store = new MemoryReviewJobStore();
    const cap = 5;
    const runtime = await prepareQuotaRuntime({
      store,
      config: { maxApiKeyUsdPerMonth: cap },
      now: () => T0,
      log: () => {},
    });
    await withEnv({ [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined }, async () => {
      await withFakeClaude(
        `#!/bin/sh
printf '%s\\n' '${initEvent}'
printf '%s\\n' '${resultEvent}'
`,
        async (workdir) => {
          await runWithModelRunRecorder({ usdCap: cap, now: () => T0 }, async () => {
            bindActiveModelRunLease({ jobId: null, jobKey: "real-sub", kind: "review", store });
            const chain = withEngineChain(async (opts) => runClaude({ ...opts, prompt: "prompt" }), {
              chain: [claudeSub],
              selection: "ordered",
              quotaRuntime: runtime,
            });
            const result = await chain({
              model: claudeSub.model,
              type: "claude",
              workdir,
              home: "/data",
              sanitizeEnv: true,
            });
            expect(result.status).toBe("ok");
          });
        }
      );
    });
    expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(0);
    expect(store.modelRuns.every((row) => row.apiKey !== true)).toBe(true);
  });
});

describe("API-key monthly cap failed and aborted Claude runs", () => {
  const hopInitEvent = JSON.stringify({ type: "system", subtype: "init", session_id: "sess-hop" });
  const hopResultEvent = JSON.stringify({
    type: "result",
    subtype: "success",
    result: "done",
    total_cost_usd: 1,
    modelUsage: {},
  });
  const abortInitEvent = JSON.stringify({ type: "system", subtype: "init", session_id: "sess-abort" });
  const abortResultEvent = JSON.stringify({
    type: "result",
    subtype: "success",
    result: "done",
    total_cost_usd: 2.5,
    modelUsage: {},
  });
  const resumedResultEvent = JSON.stringify({
    type: "result",
    subtype: "success",
    result: "done",
    total_cost_usd: 4,
    modelUsage: {},
  });

  test("a runner whose child never started releases its assumed cost so the next API-key runner runs", async () => {
    const missingKey: NamedRunner = { ...claudeApi, name: "claude-missing", authEnv: "MISSING_KEY" };
    const workingKey: NamedRunner = { ...claudeApi, name: "claude-working", authEnv: "WORKING_KEY" };
    await withEnv(
      { WORKING_KEY: "api-key-value", MISSING_KEY: undefined, [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined },
      async () => {
        for (const cap of [10, 100] as const) {
          const store = new MemoryReviewJobStore();
          const runtime = await prepareQuotaRuntime({
            store,
            config: { maxApiKeyUsdPerMonth: cap },
            now: () => T0,
            log: () => {},
          });
          await withFakeClaude(
            `#!/bin/sh
printf '%s\\n' '${hopInitEvent}'
printf '%s\\n' '${hopResultEvent}'
`,
            async (workdir) => {
              await runWithModelRunRecorder({ usdCap: cap, now: () => T0 }, async () => {
                bindActiveModelRunLease({ jobId: null, jobKey: `missing-key-hop-${cap}`, kind: "review", store });
                const chain = withEngineChain(async (opts) => runClaude({ ...opts, prompt: "prompt" }), {
                  chain: [missingKey, workingKey],
                  selection: "ordered",
                  quotaRuntime: runtime,
                });
                const result = await chain({
                  model: missingKey.model,
                  type: "claude",
                  workdir,
                  home: "/data",
                  sanitizeEnv: true,
                });
                expect(result.status).toBe("ok");
                expect(result.costUsd).toBe(1);
                expect(result.sessionId).toBe("sess-hop");
              });
            }
          );
          expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(1);
          const rows = store.modelRuns.filter((row) => row.apiKey === true);
          expect(rows).toHaveLength(2);
          expect(rows[0]?.costUsd).toBe(0);
          expect(rows[1]?.costUsd).toBe(1);
        }
      }
    );
  });

  test("an aborted run stores the reported cost and session, and a resumed report replaces them once", async () => {
    const store = new MemoryReviewJobStore();
    const cap = 100;
    const runtime = await prepareQuotaRuntime({
      store,
      config: { maxApiKeyUsdPerMonth: cap },
      now: () => T0,
      log: () => {},
    });
    const runChain = (workdir: string, extra: { abortSignal?: AbortSignal; continueSession?: boolean } = {}) => {
      const chain = withEngineChain(async (opts) => runClaude({ ...opts, prompt: "prompt" }), {
        chain: [claudeApi],
        selection: "ordered",
        quotaRuntime: runtime,
      });
      return chain({
        model: claudeApi.model,
        type: "claude",
        workdir,
        home: "/data",
        sanitizeEnv: true,
        ...extra,
      });
    };
    await withEnv({ MY_KEY: "api-key-value", [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined }, async () => {
      await withFakeClaude(
        `#!/bin/sh
printf '%s\\n' '${abortInitEvent}'
printf '%s\\n' '${abortResultEvent}'
: > "$PWD/printed.marker"
exec sleep 10
`,
        async (workdir) => {
          const controller = new AbortController();
          await runWithModelRunRecorder({ usdCap: cap, now: () => T0 }, async () => {
            bindActiveModelRunLease({ jobId: null, jobKey: "aborted-api-key", kind: "review", store });
            const pending = runChain(workdir, { abortSignal: controller.signal });
            await waitForPath(`${workdir}/printed.marker`);
            controller.abort();
            await expect(pending).rejects.toMatchObject({ name: "AbortError" });
          });
        }
      );
      expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(2.5);
      const abortedRow = store.modelRuns.find((candidate) => candidate.apiKey === true);
      expect(abortedRow?.costUsd).toBe(2.5);
      expect(abortedRow?.costReported).toBe(true);
      expect(abortedRow?.sessionId).toBe("sess-abort");

      await withFakeClaude(
        `#!/bin/sh
printf '%s\\n' '${abortInitEvent}'
printf '%s\\n' '${resumedResultEvent}'
`,
        async (workdir) => {
          await runWithModelRunRecorder({ usdCap: cap, now: () => T0 }, async () => {
            bindActiveModelRunLease({ jobId: null, jobKey: "resumed-api-key", kind: "review", store });
            const result = await runChain(workdir, { continueSession: true });
            expect(result.status).toBe("ok");
            expect(result.costUsd).toBe(4);
          });
        }
      );
    });
    expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(4);
  });

  test("a started child that reported nothing keeps the assumed cost after an abort", async () => {
    const store = new MemoryReviewJobStore();
    const cap = 20;
    const runtime = await prepareQuotaRuntime({
      store,
      config: { maxApiKeyUsdPerMonth: cap },
      now: () => T0,
      log: () => {},
    });
    await withEnv({ MY_KEY: "api-key-value", [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined }, async () => {
      await withFakeClaude(
        `#!/bin/sh
: > "$PWD/started.marker"
exec sleep 10
`,
        async (workdir) => {
          const controller = new AbortController();
          await runWithModelRunRecorder({ usdCap: cap, now: () => T0 }, async () => {
            bindActiveModelRunLease({ jobId: null, jobKey: "silent-abort", kind: "review", store });
            const chain = withEngineChain(async (opts) => runClaude({ ...opts, prompt: "prompt" }), {
              chain: [claudeApi],
              selection: "ordered",
              quotaRuntime: runtime,
            });
            const pending = chain({
              model: claudeApi.model,
              type: "claude",
              workdir,
              home: "/data",
              sanitizeEnv: true,
              abortSignal: controller.signal,
            });
            await waitForPath(`${workdir}/started.marker`);
            controller.abort();
            await expect(pending).rejects.toMatchObject({ name: "AbortError" });
          });
        }
      );
    });
    expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(DEFAULT_API_KEY_RUN_ASSUMED_USD);
    const row = store.modelRuns.find((candidate) => candidate.apiKey === true);
    expect(row?.costUsd).toBe(DEFAULT_API_KEY_RUN_ASSUMED_USD);
    expect(row?.costReported).toBe(false);
  });
});

describe("API-key monthly cap runner state and metrics", () => {
  test("runner state and metrics show this month's spend, cap, and resting", async () => {
    const store = new MemoryReviewJobStore();
    await store.admitModelRun({
      jobId: 1,
      jobKey: "seed",
      kind: "review",
      limit: null,
      apiKey: true,
      usdCap: 10,
      now: new Date(T0),
    });
    const state = await collectBoardRunnerState({ store, nowMs: T0, apiKeyUsdCap: 10 });
    expect(state.apiKeySpend).toEqual({
      monthStartMs: utcMonthBounds(T0).monthStartMs,
      monthStart: new Date(utcMonthBounds(T0).monthStartMs).toISOString(),
      monthSpendUsd: 10,
      capUsd: 10,
      resting: true,
    });
    const sanitized = sanitizeBoardRunnerState(
      {
        known: true,
        available: true,
        status: "known",
        cooldowns: [],
        quotaResets: [],
        quotaAccounts: [],
        apiKeySpend: state.apiKeySpend,
        githubRateLimitWaits: {
          count: 0,
          bounded: true,
          exhaustive: false,
          snapshotLimit: 500,
          snapshotRows: 0,
          resetAtMs: null,
          resetAt: null,
          latestResetAtMs: null,
          latestResetAt: null,
          resetUnknown: true,
          unknownReset: true,
          unknownResetCount: 0,
        },
        githubAppWarnings: [],
        githubAppSubscriptions: { status: "clean", warnings: [] },
      },
      T0
    );
    expect(sanitized.apiKeySpend).toEqual(state.apiKeySpend);

    const metrics = await renderQueueMetrics(store, new Date(T0), { apiKeyUsdCap: 10 });
    expect(metrics).toContain("jumi_api_key_spend_usd 10");
    expect(metrics).toContain("jumi_api_key_spend_cap_usd 10");
    expect(metrics).toContain("jumi_api_key_resting 1");
  });

  test("unset cap shows zero cap and not resting", async () => {
    const store = new MemoryReviewJobStore();
    const state = await collectBoardRunnerState({ store, nowMs: T0, apiKeyUsdCap: null });
    expect(state.apiKeySpend?.capUsd).toBeNull();
    expect(state.apiKeySpend?.resting).toBe(false);
    const metrics = await renderQueueMetrics(store, new Date(T0), { apiKeyUsdCap: null });
    expect(metrics).toContain("jumi_api_key_spend_cap_usd 0");
    expect(metrics).toContain("jumi_api_key_resting 0");
  });
});
