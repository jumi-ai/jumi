import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { collectBoardRunnerState } from "../src/board_runner_state.ts";
import { ClaudeStreamParser } from "../src/claude_usage.ts";
import { loadConfig } from "../src/config.ts";
import { withEngineChain } from "../src/fallback.ts";
import { encodeLimitWaitMarker, ModelRunLimitWaitError, parseLimitWaitMarker } from "../src/model_run_limit.ts";
import { prepareQuotaRuntime } from "../src/quota_ledger.ts";
import { isQuotaRestWaitError } from "../src/quota_rest.ts";
import {
  findCodexSessionFile,
  parseClaudeRateLimitEvent,
  parseCodexSessionLines,
  readCodexSessionQuota,
} from "../src/quota_samples.ts";
import { MemoryReviewJobStore, renderQueueMetrics } from "../src/review_jobs.ts";
import type { NamedRunner } from "../src/runners.ts";
import {
  ingestQuotaReadings,
  MAX_QUOTA_PERCENT_5H_ENV,
  MAX_QUOTA_PERCENT_WEEKLY_ENV,
  parseQuotaPercentLimits,
  type QuotaReading,
  type QuotaRuntime,
  quotaAccountStatus,
  quotaRecoveryLimitNames,
  resolveQuotaLimits,
  SubscriptionQuotaStore,
} from "../src/subscription_quota.ts";
import { processWorkerTick } from "../src/worker.ts";
import { loadWorkerConfig } from "../src/worker_config.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeIssueJob, makeJob, makeWorkerConfig } from "./fixtures.ts";
import { type FakeEnv, fakeBin, withFakeBins, withFakeClaude } from "./harness/bins.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs, withWorkspace } from "./harness/temp.ts";

const DAY = 24 * 60 * 60 * 1000;
const T0 = 1_800_000_000_000;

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

const claude: NamedRunner = { name: "claude", type: "claude", model: "claude-opus-5", effort: "high" };
const claudeApi: NamedRunner = {
  name: "claude-api",
  type: "claude",
  model: "claude-opus-5",
  auth: "api-key",
  authEnv: "ANTHROPIC_API_KEY_TEST",
};
const codex: NamedRunner = { name: "codex", type: "codex", model: "gpt-6-sol", effort: "high" };

function runtimeWith(
  store: SubscriptionQuotaStore,
  limits: Parameters<typeof quotaAccountStatus>[2],
  now: () => number,
  extra: Partial<QuotaRuntime> = {}
): QuotaRuntime {
  return { store, limits, now, ...extra };
}

function reading(overrides: Partial<QuotaReading> = {}): QuotaReading {
  return {
    account: "claude",
    window: "weekly",
    percent: 80,
    resetAtMs: T0 + 4 * DAY,
    observedAtMs: T0,
    ...overrides,
  };
}

describe("MAX_QUOTA_PERCENT config", () => {
  test("unset means no limit; 1..100 parses; invalid fails process start on both loaders", async () => {
    await withEnv({ [MAX_QUOTA_PERCENT_5H_ENV]: undefined, [MAX_QUOTA_PERCENT_WEEKLY_ENV]: undefined }, () => {
      expect(loadConfig(REQUIRED_CONFIG).maxQuotaPercent5h).toBeUndefined();
      expect(loadConfig({ ...REQUIRED_CONFIG, [MAX_QUOTA_PERCENT_5H_ENV]: "1" }).maxQuotaPercent5h).toBe(1);
      expect(loadConfig({ ...REQUIRED_CONFIG, [MAX_QUOTA_PERCENT_WEEKLY_ENV]: "100" }).maxQuotaPercentWeekly).toBe(100);
      for (const bad of ["0", "101", "-1", "abc", "1.5"]) {
        expect(() => loadConfig({ ...REQUIRED_CONFIG, [MAX_QUOTA_PERCENT_5H_ENV]: bad })).toThrow(
          MAX_QUOTA_PERCENT_5H_ENV
        );
        expect(() => loadConfig({ ...REQUIRED_CONFIG, [MAX_QUOTA_PERCENT_WEEKLY_ENV]: bad })).toThrow(
          MAX_QUOTA_PERCENT_WEEKLY_ENV
        );
      }
      expect(loadWorkerConfig(REQUIRED_WORKER).maxQuotaPercentWeekly).toBeUndefined();
      expect(loadWorkerConfig({ ...REQUIRED_WORKER, [MAX_QUOTA_PERCENT_WEEKLY_ENV]: "80" }).maxQuotaPercentWeekly).toBe(
        80
      );
      expect(() => loadWorkerConfig({ ...REQUIRED_WORKER, [MAX_QUOTA_PERCENT_5H_ENV]: "0" })).toThrow(
        MAX_QUOTA_PERCENT_5H_ENV
      );
    });
    expect(parseQuotaPercentLimits({ fiveHour: "", weekly: "79" })).toEqual({ weekly: 79 });
    expect(resolveQuotaLimits({ maxQuotaPercent5h: 50, maxQuotaPercentWeekly: 80 })).toEqual({
      fiveHour: 50,
      weekly: 80,
    });
  });
});

describe("Claude rate_limit_event fixture", () => {
  const unified = {
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed_warning",
      rateLimitType: "seven_day",
      resetsAt: 1798297200,
      utilization: 0.91,
      unifiedWindows: {
        five_hour: { utilization: 0.79, resetsAt: 1798186800 },
        seven_day: { utilization: 0.91, resetsAt: 1798297200 },
      },
    },
  };

  test("goes through the real stream parser with both windows", () => {
    const observed = 1_798_000_000_000;
    const parser = new ClaudeStreamParser({ now: () => observed });
    parser.push(new TextEncoder().encode(`${JSON.stringify(unified)}\n`));
    parser.end();
    const readings = parser.takeQuotaReadings();
    expect(readings).toEqual([
      { account: "claude", window: "5h", percent: 79, resetAtMs: 1798186800_000, observedAtMs: observed },
      { account: "claude", window: "weekly", percent: 91, resetAtMs: 1798297200_000, observedAtMs: observed },
    ]);
    expect(parser.quotaSampleState()).toEqual({ seen: true, ignored: false });
  });

  test("top-level window works without unifiedWindows and malformed or expired events are ignored", () => {
    const observed = 1_798_000_000_000;
    expect(
      parseClaudeRateLimitEvent(
        {
          type: "rate_limit_event",
          rate_limit_info: { rateLimitType: "seven_day", utilization: 0.8, resetsAt: 1_798_100_000 },
        },
        observed
      ).readings
    ).toEqual([
      { account: "claude", window: "weekly", percent: 80, resetAtMs: 1_798_100_000_000, observedAtMs: observed },
    ]);
    expect(
      parseClaudeRateLimitEvent(
        { type: "rate_limit_event", rate_limit_info: { rateLimitType: "seven_day", utilization: "bad" } },
        observed
      )
    ).toEqual({ readings: [], ignored: true });
    expect(
      parseClaudeRateLimitEvent(
        {
          type: "rate_limit_event",
          rate_limit_info: { rateLimitType: "five_hour", utilization: 0.5, resetsAt: observed / 1000 - 1 },
        },
        observed
      )
    ).toEqual({ readings: [], ignored: true });
  });

  test("a malformed event leaves a still-valid reading untouched and the run still succeeds", async () => {
    const store = new SubscriptionQuotaStore();
    const runtime = runtimeWith(store, { weekly: 80 }, () => T0);
    const logs: string[] = [];
    await withFakeClaude(
      `#!/bin/sh
printf '%s\\n' '{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"seven_day":{"utilization":"bad"}}}}'
printf '%s\\n' '{"type":"result","result":"ok","modelUsage":{}}'
`,
      async (workdir) => {
        const result = await runClaudeFixture(workdir, runtime, logs);
        expect(result.status).toBe("ok");
      }
    );
    expect(store.list()).toEqual([]);
    expect(logs.filter((line) => line.includes("quota sample ignored")).length).toBe(1);
  });
});

async function runClaudeFixture(workdir: string, runtime: QuotaRuntime, logs: string[]) {
  const { runClaude } = await import("../src/claude.ts");
  return runClaude({
    type: "claude",
    prompt: "p",
    model: "opus",
    workdir,
    sanitizeEnv: true,
    quotaRuntime: runtime,
    logger: (line) => logs.push(line),
  });
}

describe("Codex token_count fixture and session-file lookup", () => {
  function tokenCount(options: { primary?: unknown; secondary?: unknown; timestamp?: string }): string {
    return JSON.stringify({
      ...(options.timestamp ? { timestamp: options.timestamp } : {}),
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: { primary: options.primary ?? null, secondary: options.secondary ?? null },
      },
    });
  }

  test("weekly window in primary is measured by window_minutes and found in review and worker homes", async () => {
    const reset5h = Math.floor((T0 + 3_600_000) / 1000);
    const resetWeek = Math.floor((T0 + 4 * DAY) / 1000);
    const lines = [
      JSON.stringify({ timestamp: new Date(T0).toISOString(), type: "session_meta", payload: {} }),
      tokenCount({
        timestamp: new Date(T0 + 1_000).toISOString(),
        primary: { used_percent: 6.0, window_minutes: 10080, resets_at: resetWeek },
        secondary: null,
      }),
      tokenCount({
        timestamp: new Date(T0 + 2_000).toISOString(),
        primary: null,
        secondary: { used_percent: 42.5, window_minutes: 300, resets_at: reset5h },
      }),
      "{not json",
    ];
    const parsed = parseCodexSessionLines(lines, { mtimeMs: T0, nowMs: T0 + 10_000 });
    expect(parsed.readings).toEqual([
      {
        account: "codex",
        window: "weekly",
        percent: 6,
        resetAtMs: resetWeek * 1000,
        observedAtMs: T0 + 1_000,
      },
      {
        account: "codex",
        window: "5h",
        percent: 42.5,
        resetAtMs: reset5h * 1000,
        observedAtMs: T0 + 2_000,
      },
    ]);
    expect(parsed.ignored).toBe(true);

    await withTempDirs(["jumi-quota-review-", "jumi-quota-worker-"], async (reviewHome, workerHome) => {
      for (const [home, thread] of [
        [reviewHome, "thread-review"],
        [workerHome, "thread-worker"],
      ] as const) {
        await mkdir(join(home, "sessions", "2026", "12", "28"), { recursive: true });
        await writeFile(join(home, "sessions", "2026", "12", "28", `rollout-${thread}.jsonl`), `${lines.join("\n")}\n`);
      }
      const reviewFile = await findCodexSessionFile(reviewHome, "thread-review");
      expect(reviewFile?.path).toContain("rollout-thread-review.jsonl");
      const reviewLookup = await readCodexSessionQuota({
        home: reviewHome,
        threadId: "thread-review",
        nowMs: T0 + 10_000,
      });
      expect(reviewLookup.readings.map((r) => `${r.window}:${r.percent}`)).toEqual(["weekly:6", "5h:42.5"]);
      const workerLookup = await readCodexSessionQuota({
        home: workerHome,
        threadId: "thread-worker",
        nowMs: T0 + 10_000,
      });
      expect(workerLookup.readings.map((r) => `${r.window}:${r.percent}`)).toEqual(["weekly:6", "5h:42.5"]);
      const missing = await readCodexSessionQuota({ home: reviewHome, threadId: "no-such", nowMs: T0 });
      expect(missing).toMatchObject({ readings: [], ignored: true });
    });
  });

  test("runCodex reads the real session file after a worker spawn; a missing file changes nothing", async () => {
    const store = new SubscriptionQuotaStore();
    const runtime = runtimeWith(store, { weekly: 80 }, () => T0 + 10_000);
    const logs: string[] = [];
    const tokenLine = tokenCount({
      timestamp: new Date(T0 + 1_000).toISOString(),
      primary: { used_percent: 80, window_minutes: 10080, resets_at: Math.floor((T0 + 4 * DAY) / 1000) },
      secondary: null,
    });
    const thread = JSON.stringify({ type: "thread.started", thread_id: "thread-run" });
    const agent = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } });
    await withFakeBins(
      {
        codex: fakeBin(
          "codex",
          `mkdir -p "$HOME/.codex/sessions/2026/12/28"
printf '%s\\n' '${tokenLine}' > "$HOME/.codex/sessions/2026/12/28/rollout-thread-run.jsonl"
printf '%s\\n' '${thread}'
printf '%s\\n' '${agent}'`
        ),
      },
      async ({ workdir, home }: FakeEnv) => {
        const { runCodex } = await import("../src/codex.ts");
        const result = await runCodex({
          type: "codex",
          prompt: "p",
          model: "gpt-6-sol",
          workdir,
          home,
          sanitizeEnv: true,
          trace: { kind: "implement", owner: "o", repo: "r" },
          quotaRuntime: runtime,
          logger: (line) => logs.push(line),
        });
        expect(result.status).toBe("ok");
      }
    );
    expect(store.get("codex", "weekly")?.percent).toBe(80);
    expect(store.get("codex", "weekly")?.resetAtMs).toBe(T0 + 4 * DAY);
    expect(logs.filter((line) => line.includes("quota sample ignored")).length).toBe(0);

    const beforeStore = new SubscriptionQuotaStore();
    beforeStore.ingest(reading({ account: "codex", percent: 40, observedAtMs: T0 }), T0);
    const beforeRuntime = runtimeWith(beforeStore, { weekly: 80 }, () => T0 + 10_000);
    const before = beforeStore.get("codex", "weekly");
    await withFakeBins(
      {
        codex: fakeBin("codex", `printf '%s\\n' '${thread}'\nprintf '%s\\n' '${agent}'`),
      },
      async ({ workdir, home }: FakeEnv) => {
        const { runCodex } = await import("../src/codex.ts");
        const result = await runCodex({
          type: "codex",
          prompt: "p",
          model: "gpt-6-sol",
          workdir,
          home,
          sanitizeEnv: true,
          trace: { kind: "implement", owner: "o", repo: "r" },
          quotaRuntime: beforeRuntime,
          logger: (line) => logs.push(line),
        });
        expect(result.status).toBe("ok");
      }
    );
    expect(beforeStore.get("codex", "weekly")).toEqual(before);
    expect(logs.filter((line) => line.includes("quota sample ignored")).length).toBe(1);
  });
});

describe("subscription quota readings and rest", () => {
  test("80 at limit rests until reset, 79 does not, and an older reading cannot end it", () => {
    const store = new SubscriptionQuotaStore();
    store.ingest(reading({ percent: 80 }), T0);
    const status = quotaAccountStatus(store, "claude", { weekly: 80 }, T0 + 1_000);
    expect(status.resting).toBe(true);
    expect(status.restUntilMs).toBe(T0 + 4 * DAY);
    expect(status.windows.weekly.overLimit).toBe(true);

    const lowerStore = new SubscriptionQuotaStore();
    lowerStore.ingest(reading({ percent: 79 }), T0);
    expect(quotaAccountStatus(lowerStore, "claude", { weekly: 80 }, T0 + 1_000).resting).toBe(false);

    expect(store.ingest(reading({ percent: 10, observedAtMs: T0 - 1 }), T0 + 2_000)).toBeUndefined();
    expect(store.get("claude", "weekly")?.percent).toBe(80);
    expect(quotaAccountStatus(store, "claude", { weekly: 80 }, T0 + 2_000).resting).toBe(true);
  });

  test("expired sample is ignored without clearing a still-valid reading", () => {
    const store = new SubscriptionQuotaStore();
    store.ingest(reading({ resetAtMs: T0 + DAY }), T0);
    const expired = { ...reading({ observedAtMs: T0 + 5 }), resetAtMs: T0 + 10 };
    expect(store.ingest(expired, T0 + 20)).toBeUndefined();
    expect(store.get("claude", "weekly")?.resetAtMs).toBe(T0 + DAY);
  });

  test("memory store bumps the quota recovery revision only for an accepted reading", async () => {
    const store = new MemoryReviewJobStore();
    expect(await store.getQuotaRecoveryRevision?.()).toBe("0");
    await store.recordRunnerQuotaReading?.(reading({ percent: 80, observedAtMs: T0 }));
    expect(await store.getQuotaRecoveryRevision?.()).toBe("1");
    // An older reading and an invalid one are rejected by restore/normalize.
    await store.recordRunnerQuotaReading?.(reading({ percent: 10, observedAtMs: T0 - 1 }));
    await store.recordRunnerQuotaReading?.(reading({ percent: 101, observedAtMs: T0 + 1 }));
    expect(await store.getQuotaRecoveryRevision?.()).toBe("1");
    await store.recordRunnerQuotaReading?.(reading({ percent: 10, observedAtMs: T0 + 1 }));
    expect(await store.getQuotaRecoveryRevision?.()).toBe("2");
  });

  test("every quota-recovery limit is a quota rest wait; the 24-hour run limit is not", () => {
    for (const limitName of quotaRecoveryLimitNames()) {
      expect(isQuotaRestWaitError(new ModelRunLimitWaitError({ limitName, limit: 1, dueAtMs: T0 }))).toBe(true);
    }
    expect(isQuotaRestWaitError(new ModelRunLimitWaitError({ limit: 1, dueAtMs: T0 }))).toBe(false);
    expect(isQuotaRestWaitError(new Error("nope"))).toBe(false);
  });

  test("a newer reading below the limit wakes parked limit waiters", async () => {
    const store = new MemoryReviewJobStore();
    await store.recordRunnerQuotaReading?.(reading({ percent: 80 }));
    await store.enqueue(makeJob());
    const row = store.rows[0]!;
    row.error = encodeLimitWaitMarker({
      limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
      dueAtMs: T0 + 4 * DAY,
      parkedAtMs: T0,
      carriedError: null,
    });
    row.leasedUntil = T0 + 4 * DAY;
    const quotaStore = new SubscriptionQuotaStore();
    quotaStore.restore(reading({ percent: 80 }));
    const runtime = runtimeWith(quotaStore, { weekly: 80 }, () => T0 + 5_000, {
      persist: (r) => store.recordRunnerQuotaReading?.(r) ?? Promise.resolve(),
      wakeWaiters: async ({ limitNames }) => {
        await store.wakeQuotaRestWaiters?.(limitNames, new Date(T0 + 5_000));
      },
    });
    expect(quotaAccountStatus(quotaStore, "claude", { weekly: 80 }, T0 + 5_000).resting).toBe(true);
    await ingestQuotaReadings(runtime, [reading({ percent: 70, observedAtMs: T0 + 5_000 })]);
    expect(quotaAccountStatus(quotaStore, "claude", { weekly: 80 }, T0 + 5_000).resting).toBe(false);
    // Stamped with the release time, not cleared, so due age counts from the wake (#1543).
    expect(row.leasedUntil).toBe(T0 + 5_000);
    expect(parseLimitWaitMarker(row.error)?.limitName).toBe(MAX_QUOTA_PERCENT_WEEKLY_ENV);
  });

  test("a failed wake logs instead of silently leaving waiters parked", async () => {
    const store = new SubscriptionQuotaStore();
    store.ingest(reading({ percent: 80 }), T0);
    const logs: string[] = [];
    const runtime = runtimeWith(store, { weekly: 80 }, () => T0 + 5_000, {
      persist: () => undefined,
      wakeWaiters: async () => {
        throw new Error("wake query failed");
      },
      log: (line) => logs.push(line),
    });
    await ingestQuotaReadings(runtime, [reading({ percent: 70, observedAtMs: T0 + 5_000 })]);
    expect(quotaAccountStatus(store, "claude", { weekly: 80 }, T0 + 5_000).resting).toBe(false);
    expect(
      logs.some((line) => line.includes("quota rest waiter wake failed") && line.includes("wake query failed"))
    ).toBe(true);
  });
});

describe("engine chain rest enforcement", () => {
  function seededRuntime(store: SubscriptionQuotaStore, now: number, limits = { weekly: 80 }): QuotaRuntime {
    return runtimeWith(store, limits, () => now);
  }

  test("a resting Claude account is skipped for the next allowed Codex runner", async () => {
    const store = new SubscriptionQuotaStore();
    store.ingest(reading({ percent: 80 }), T0);
    const called: string[] = [];
    const chain = withEngineChain(
      async (opts) => {
        called.push(opts.runnerName ?? opts.type ?? "");
        return { status: "ok", exitCode: 0 };
      },
      { chain: [claude, codex], selection: "ordered", quotaRuntime: seededRuntime(store, T0 + 1_000) }
    );
    const result = await chain({ model: "claude-opus-5", type: "claude", workdir: "/w" });
    expect(result.status).toBe("ok");
    expect(called).toEqual(["codex"]);
  });

  test("memory ledger keeps the newest reading per account and window in Postgres order", async () => {
    const store = new MemoryReviewJobStore();
    const weekly = reading({ percent: 80, observedAtMs: T0 + 10 });
    const fiveHour = reading({
      window: "5h",
      percent: 40,
      resetAtMs: T0 + 5 * 60 * 60 * 1000,
      observedAtMs: T0 + 10,
    });
    const codexWeekly = reading({ account: "codex", percent: 30, observedAtMs: T0 + 10 });
    await store.recordRunnerQuotaReading?.(weekly);
    await store.recordRunnerQuotaReading?.(codexWeekly);
    await store.recordRunnerQuotaReading?.(fiveHour);
    await store.recordRunnerQuotaReading?.(reading({ percent: 20, observedAtMs: T0 }));
    expect(await store.listRunnerQuotaReadings?.()).toEqual([fiveHour, weekly, codexWeekly]);
  });

  test("the chainIndex stamped on a result and thrown error stays anchored after resting runners are filtered", async () => {
    await withTempDirs(["jumi-quota-stamp-"], async (workdir) => {
      const third: NamedRunner = { name: "opencode", type: "opencode", model: "xai/grok-4.6", variant: "high" };
      const store = new SubscriptionQuotaStore();
      const runtime = seededRuntime(store, T0 + 1_000);
      let failThird = false;
      const chain = withEngineChain(
        async (opts) => {
          const name = opts.runnerName ?? opts.type ?? "";
          if (name === "claude" || name === "codex") {
            return { status: "exit", exitCode: 1, message: "host: provider auth death", auth: true };
          }
          if (failThird) throw new Error("opencode down");
          return { status: "ok", exitCode: 0 };
        },
        { chain: [claude, codex, third], selection: "ordered", quotaRuntime: runtime }
      );
      expect((await chain({ model: "claude-opus-5", type: "claude", workdir })).status).toBe("ok");
      // Both earlier subscription accounts rest when the next call resumes on runner 2.
      store.ingest(reading({ account: "claude", percent: 80, observedAtMs: T0 }), T0 + 1_000);
      store.ingest(reading({ account: "codex", percent: 80, observedAtMs: T0 }), T0 + 1_000);
      const result = await chain({ model: "claude-opus-5", type: "claude", workdir });
      expect(result.status).toBe("ok");
      expect(result.runner?.type).toBe("opencode");
      expect(result.chainIndex).toBe(2);

      failThird = true;
      let thrown: unknown;
      try {
        await chain({ model: "claude-opus-5", type: "claude", workdir });
      } catch (err) {
        thrown = err;
      }
      expect((thrown as { chainIndex?: number } | undefined)?.chainIndex).toBe(2);
    });
  });

  test("hopFromIncomplete parks on a resting next runner instead of declining", async () => {
    await withTempDirs(["jumi-quota-hop-rest-"], async (workdir) => {
      const store = new SubscriptionQuotaStore();
      const runtime = seededRuntime(store, T0 + 1_000);
      const codexReset = T0 + 4 * DAY;
      let calls = 0;
      const chain = withEngineChain(
        async () => {
          calls++;
          return { status: "ok", exitCode: 0 };
        },
        { chain: [claude, codex], selection: "ordered", quotaRuntime: runtime }
      );
      expect((await chain({ model: "claude-opus-5", type: "claude", workdir })).status).toBe("ok");
      expect(calls).toBe(1);
      // Another job rests Codex after this job's chain order was cached.
      store.ingest(reading({ account: "codex", percent: 80, resetAtMs: codexReset, observedAtMs: T0 }), T0 + 1_000);
      let thrown: unknown;
      try {
        await chain({ model: "claude-opus-5", type: "claude", workdir, hopFromIncomplete: true });
      } catch (err) {
        thrown = err;
      }
      expect(calls).toBe(1);
      expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
      expect(thrown).toMatchObject({
        limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
        limit: 80,
        dueAtMs: codexReset,
      });
    });
  });

  test("hopFromIncomplete still declines when the hop lease is refused for a resting next runner", async () => {
    await withTempDirs(["jumi-quota-hop-rest-lease-"], async (workdir) => {
      const store = new SubscriptionQuotaStore();
      const runtime = seededRuntime(store, T0 + 1_000);
      let calls = 0;
      const chain = withEngineChain(
        async () => {
          calls++;
          return { status: "ok", exitCode: 0 };
        },
        {
          chain: [claude, codex],
          selection: "ordered",
          quotaRuntime: runtime,
          extendLease: async () => false,
        }
      );
      expect((await chain({ model: "claude-opus-5", type: "claude", workdir })).status).toBe("ok");
      store.ingest(reading({ account: "codex", percent: 80, observedAtMs: T0 }), T0 + 1_000);
      const hopped = await chain({ model: "claude-opus-5", type: "claude", workdir, hopFromIncomplete: true });
      expect(hopped).toEqual({ status: "ok", hopDeclined: true });
      expect(calls).toBe(1);
    });
  });

  test("hopFromIncomplete after a resting Claude run hops to free Codex and spawns it", async () => {
    await withTempDirs(["jumi-quota-hop-"], async (workdir) => {
      const store = new SubscriptionQuotaStore();
      const runtime = seededRuntime(store, T0 + 1_000);
      const called: string[] = [];
      const chain = withEngineChain(
        async (opts) => {
          const name = opts.runnerName ?? opts.type ?? "";
          called.push(name);
          if (name === "claude") {
            await ingestQuotaReadings(runtime, [reading({ percent: 80, observedAtMs: T0 })]);
          }
          return { status: "ok", exitCode: 0 };
        },
        { chain: [claude, codex], selection: "ordered", quotaRuntime: runtime }
      );
      await chain({ model: "claude-opus-5", type: "claude", workdir });
      const hopped = await chain({
        model: "claude-opus-5",
        type: "claude",
        workdir,
        hopFromIncomplete: true,
      });
      expect(hopped.status).toBe("ok");
      expect(called).toEqual(["claude", "codex"]);
    });
  });

  test("hopFromIncomplete with a free runner after a resting one spawns the next runner, not a later one", async () => {
    await withTempDirs(["jumi-quota-hop3-"], async (workdir) => {
      const third: NamedRunner = { name: "opencode", type: "opencode", model: "xai/grok-4.6", variant: "high" };
      const store = new SubscriptionQuotaStore();
      const runtime = seededRuntime(store, T0 + 1_000);
      const called: string[] = [];
      const chain = withEngineChain(
        async (opts) => {
          const name = opts.runnerName ?? opts.type ?? "";
          called.push(name);
          if (name === "claude") {
            await ingestQuotaReadings(runtime, [reading({ percent: 80, observedAtMs: T0 })]);
          }
          return { status: "ok", exitCode: 0 };
        },
        { chain: [claude, codex, third], selection: "ordered", quotaRuntime: runtime }
      );
      await chain({ model: "claude-opus-5", type: "claude", workdir });
      await chain({ model: "claude-opus-5", type: "claude", workdir, hopFromIncomplete: true });
      expect(called).toEqual(["claude", "codex"]);
    });
  });

  test("a later call after a resting hop continues the third runner instead of respawning an earlier one", async () => {
    await withTempDirs(["jumi-quota-hop4-"], async (workdir) => {
      const third: NamedRunner = { name: "opencode", type: "opencode", model: "xai/grok-4.6", variant: "high" };
      const store = new SubscriptionQuotaStore();
      const runtime = seededRuntime(store, T0 + 1_000);
      const called: string[] = [];
      const chain = withEngineChain(
        async (opts) => {
          const name = opts.runnerName ?? opts.type ?? "";
          called.push(name);
          if (name === "claude") {
            await ingestQuotaReadings(runtime, [reading({ percent: 80, observedAtMs: T0 })]);
            return { status: "exit", exitCode: 1, message: "host: provider auth death", auth: true };
          }
          return { status: "ok", exitCode: 0 };
        },
        {
          chain: [claude, codex, third],
          selection: "ordered",
          quotaRuntime: runtime,
          worktreeDirty: async () => undefined,
        }
      );
      expect((await chain({ model: "claude-opus-5", type: "claude", workdir })).status).toBe("ok");
      expect(called).toEqual(["claude", "codex"]);

      const hopped = await chain({ model: "claude-opus-5", type: "claude", workdir, hopFromIncomplete: true });
      expect(hopped.status).toBe("ok");
      expect(called).toEqual(["claude", "codex", "opencode"]);

      // A later artifact-recovery round continues the third runner, not the second.
      const recovered = await chain({ model: "claude-opus-5", type: "claude", workdir });
      expect(recovered.status).toBe("ok");
      expect(called).toEqual(["claude", "codex", "opencode", "opencode"]);

      // The last runner has no next target: decline instead of respawning the third.
      const declined = await chain({ model: "claude-opus-5", type: "claude", workdir, hopFromIncomplete: true });
      expect(declined).toMatchObject({ status: "ok", hopDeclined: true });
      expect(called).toEqual(["claude", "codex", "opencode", "opencode"]);
    });
  });

  test("a quota rest landing at spawn hops to the next free runner", async () => {
    await withTempDirs(["jumi-quota-spawn-rest-"], async (workdir) => {
      const store = new SubscriptionQuotaStore();
      let refreshes = 0;
      const runtime = runtimeWith(store, { weekly: 80 }, () => T0 + 1_000, {
        refresh: async () => {
          refreshes++;
          // The entry refresh passes; the spawn-time assert sees the rest.
          if (refreshes === 2) store.ingest(reading({ percent: 80, observedAtMs: T0 }), T0 + 1_000);
        },
      });
      const called: string[] = [];
      const chain = withEngineChain(
        async (opts) => {
          called.push(opts.runnerName ?? opts.type ?? "");
          return { status: "ok", exitCode: 0 };
        },
        {
          chain: [claude, codex],
          selection: "ordered",
          quotaRuntime: runtime,
          worktreeDirty: async () => undefined,
        }
      );
      const result = await chain({ model: "claude-opus-5", type: "claude", workdir });
      expect(result.status).toBe("ok");
      expect(called).toEqual(["codex"]);
      expect(result.runner?.type).toBe("codex");
    });
  });

  test("a quota rest landing at spawn on a later runner hops to the next free runner", async () => {
    await withTempDirs(["jumi-quota-spawn-rest2-"], async (workdir) => {
      const third: NamedRunner = { name: "opencode", type: "opencode", model: "xai/grok-4.6", variant: "high" };
      const store = new SubscriptionQuotaStore();
      let refreshes = 0;
      const runtime = runtimeWith(store, { weekly: 80 }, () => T0 + 1_000, {
        refresh: async () => {
          refreshes++;
          // The second call's entry refresh passes; its spawn-time assert sees Codex resting.
          if (refreshes === 6) {
            store.ingest(reading({ account: "codex", percent: 80, observedAtMs: T0 }), T0 + 1_000);
          }
        },
      });
      const called: string[] = [];
      const chain = withEngineChain(
        async (opts) => {
          const name = opts.runnerName ?? opts.type ?? "";
          called.push(name);
          if (name === "claude") {
            return { status: "exit", exitCode: 1, message: "host: provider auth death", auth: true };
          }
          return { status: "ok", exitCode: 0 };
        },
        {
          chain: [claude, codex, third],
          selection: "ordered",
          quotaRuntime: runtime,
          worktreeDirty: async () => undefined,
        }
      );
      expect((await chain({ model: "claude-opus-5", type: "claude", workdir })).status).toBe("ok");
      expect(called).toEqual(["claude", "codex"]);
      const second = await chain({ model: "claude-opus-5", type: "claude", workdir });
      expect(second.status).toBe("ok");
      expect(called).toEqual(["claude", "codex", "opencode"]);
      expect(second.runner?.type).toBe("opencode");
    });
  });

  test("a quota rest landing at spawn with no later runner still waits on the limit", async () => {
    const store = new SubscriptionQuotaStore();
    let refreshes = 0;
    const runtime = runtimeWith(store, { weekly: 80 }, () => T0 + 1_000, {
      refresh: async () => {
        refreshes++;
        if (refreshes === 2) store.ingest(reading({ percent: 80, observedAtMs: T0 }), T0 + 1_000);
      },
    });
    const called: string[] = [];
    const chain = withEngineChain(
      async (opts) => {
        called.push(opts.runnerName ?? opts.type ?? "");
        return { status: "ok", exitCode: 0 };
      },
      { chain: [claude], selection: "ordered", quotaRuntime: runtime }
    );
    let thrown: unknown;
    try {
      await chain({ model: "claude-opus-5", type: "claude", workdir: "/w" });
    } catch (err) {
      thrown = err;
    }
    expect(called).toEqual([]);
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    expect(thrown).toMatchObject({ limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV, limit: 80 });
  });

  test("a resting current runner after an earlier hop parks instead of indexing past the chain", async () => {
    await withTempDirs(["jumi-quota-end-"], async (workdir) => {
      const store = new SubscriptionQuotaStore();
      const runtime = seededRuntime(store, T0 + 1_000);
      const called: string[] = [];
      const chain = withEngineChain(
        async (opts) => {
          const name = opts.runnerName ?? opts.type ?? "";
          called.push(name);
          if (name === "claude") {
            return { status: "exit", exitCode: 1, message: "host: provider auth death", auth: true };
          }
          await ingestQuotaReadings(runtime, [reading({ account: "codex", percent: 80, observedAtMs: T0 })]);
          return { status: "ok", exitCode: 0 };
        },
        { chain: [claude, codex], selection: "ordered", quotaRuntime: runtime }
      );
      expect((await chain({ model: "claude-opus-5", type: "claude", workdir })).status).toBe("ok");
      expect(called).toEqual(["claude", "codex"]);
      let thrown: unknown;
      try {
        await chain({ model: "claude-opus-5", type: "claude", workdir });
      } catch (err) {
        thrown = err;
      }
      expect(called).toEqual(["claude", "codex"]);
      expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    });
  });

  test("prune after a long spawn sees a next runner whose rest reset mid-spawn as free", async () => {
    const store = new SubscriptionQuotaStore();
    const resetAt = T0 + 20 * 60 * 1000;
    let now = T0;
    const runtime = runtimeWith(store, { weekly: 80 }, () => now);
    const called: string[] = [];
    const chain = withEngineChain(
      async (opts) => {
        const name = opts.runnerName ?? opts.type ?? "";
        called.push(name);
        if (name === "claude") {
          // Another pod rests Codex while this spawn is running, then the
          // spawn outlasts that short reset before returning a hop-worthy failure.
          await ingestQuotaReadings(runtime, [
            reading({ account: "codex", percent: 80, resetAtMs: resetAt, observedAtMs: T0 + 1_000 }),
          ]);
          now = resetAt + 1_000;
          return { status: "exit", exitCode: 1, auth: true };
        }
        return { status: "ok", exitCode: 0 };
      },
      {
        chain: [claude, codex],
        selection: "ordered",
        quotaRuntime: runtime,
        quotaNowMs: () => now,
      }
    );
    const result = await chain({ model: "claude-opus-5", type: "claude", workdir: "/w" });
    expect(result.status).toBe("ok");
    expect(called).toEqual(["claude", "codex"]);
  });

  test("a continuation that falls back to another runner while Codex rests is a fresh spawn", async () => {
    await withTempDirs(["jumi-quota-cont-"], async (workdir) => {
      const store = new SubscriptionQuotaStore();
      store.ingest(reading({ account: "codex", percent: 80 }), T0);
      const runtime = seededRuntime(store, T0 + 1_000);
      const calls: Array<{ runner?: string; continueSession?: boolean; hop?: boolean }> = [];
      const chain = withEngineChain(
        async (opts) => {
          calls.push({
            runner: opts.runnerName,
            continueSession: opts.continueSession,
            hop: opts.hop,
          });
          return { status: "ok", exitCode: 0 };
        },
        { chain: [codex, claude], selection: "ordered", quotaRuntime: runtime }
      );
      expect((await chain({ model: codex.model, type: "codex", workdir, continueSession: true })).status).toBe("ok");
      expect(calls).toEqual([{ runner: "claude", continueSession: false, hop: undefined }]);
    });
  });

  test("a rest recorded by another pod after hydration blocks the next spawn", async () => {
    const ledger = new MemoryReviewJobStore();
    const runtime = await prepareQuotaRuntime({
      store: ledger,
      config: { maxQuotaPercentWeekly: 80 },
      now: () => T0 + 1_000,
      log: () => {},
    });
    await ledger.recordRunnerQuotaReading?.(reading({ percent: 80, observedAtMs: T0 }));
    expect(quotaAccountStatus(runtime.store, "claude", { weekly: 80 }, T0 + 1_000).resting).toBe(false);
    const called: string[] = [];
    const chain = withEngineChain(
      async (opts) => {
        called.push(opts.runnerName ?? "");
        return { status: "ok", exitCode: 0 };
      },
      { chain: [claude], selection: "ordered", quotaRuntime: runtime }
    );
    let thrown: unknown;
    try {
      await chain({ model: "claude-opus-5", type: "claude", workdir: "/w" });
    } catch (err) {
      thrown = err;
    }
    expect(called).toEqual([]);
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
  });

  test("a quota refresh failure at spawn fails closed and logs", async () => {
    const store = new SubscriptionQuotaStore();
    const logs: string[] = [];
    const runtime = runtimeWith(store, { weekly: 80 }, () => T0, {
      refresh: async () => {
        throw new Error("ledger down");
      },
      log: (line) => logs.push(line),
    });
    let spawns = 0;
    const chain = withEngineChain(
      async () => {
        spawns++;
        return { status: "ok", exitCode: 0 };
      },
      { chain: [claude], selection: "ordered", quotaRuntime: runtime }
    );
    await expect(chain({ model: "claude-opus-5", type: "claude", workdir: "/w" })).rejects.toThrow("ledger down");
    expect(spawns).toBe(0);
    expect(logs.some((line) => line.includes("quota reading refresh failed"))).toBe(true);
  });

  test("a newer reading below the limit wakes parked waiters even when this runtime missed the rest", async () => {
    const ledger = new MemoryReviewJobStore();
    const runtime = await prepareQuotaRuntime({
      store: ledger,
      config: { maxQuotaPercentWeekly: 80 },
      now: () => T0 + 5_000,
      log: () => {},
    });
    await ledger.recordRunnerQuotaReading?.(reading({ percent: 80, observedAtMs: T0 }));
    expect(quotaAccountStatus(runtime.store, "claude", { weekly: 80 }, T0 + 5_000).resting).toBe(false);
    await ledger.enqueue(makeJob());
    const row = ledger.rows[0]!;
    row.error = encodeLimitWaitMarker({
      limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
      dueAtMs: T0 + 4 * DAY,
      parkedAtMs: T0,
      carriedError: null,
    });
    row.leasedUntil = T0 + 4 * DAY;
    const latest = reading({ percent: 70, observedAtMs: T0 + 5_000 });
    await ingestQuotaReadings(runtime, [latest]);
    expect(quotaAccountStatus(runtime.store, "claude", { weekly: 80 }, T0 + 5_000).resting).toBe(false);
    expect(row.leasedUntil).toBe(T0 + 5_000);
    expect(await ledger.listRunnerQuotaReadings?.()).toEqual([latest]);
  });

  test("79 percent does not rest; all resting waits with the shared reason and no spawn", async () => {
    const store = new SubscriptionQuotaStore();
    store.ingest(reading({ percent: 79 }), T0);
    const calls: string[] = [];
    const allowing = withEngineChain(
      async (opts) => {
        calls.push(opts.runnerName ?? "");
        return { status: "ok", exitCode: 0 };
      },
      { chain: [claude], selection: "ordered", quotaRuntime: seededRuntime(store, T0 + 1_000) }
    );
    expect((await allowing({ model: "claude-opus-5", type: "claude", workdir: "/w" })).status).toBe("ok");
    expect(calls).toEqual(["claude"]);

    store.ingest(reading({ percent: 80, observedAtMs: T0 + 2_000 }), T0 + 2_000);
    const blocked: string[] = [];
    let thrown: unknown;
    const waiting = withEngineChain(
      async (opts) => {
        blocked.push(opts.runnerName ?? "");
        return { status: "ok", exitCode: 0 };
      },
      { chain: [claude], selection: "ordered", quotaRuntime: seededRuntime(store, T0 + 3_000) }
    );
    try {
      await waiting({ model: "claude-opus-5", type: "claude", workdir: "/w" });
    } catch (err) {
      thrown = err;
    }
    expect(blocked).toEqual([]);
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    expect(thrown).toMatchObject({
      limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
      limit: 80,
      dueAtMs: T0 + 4 * DAY,
    });
    expect((thrown as Error).message).toContain("waiting on a limit");
  });

  test("API-key Claude keeps working while the subscription rests", async () => {
    const store = new SubscriptionQuotaStore();
    store.ingest(reading({ percent: 80 }), T0);
    const called: string[] = [];
    const chain = withEngineChain(
      async (opts) => {
        called.push(opts.runnerName ?? "");
        return { status: "ok", exitCode: 0 };
      },
      { chain: [claude, claudeApi], selection: "ordered", quotaRuntime: seededRuntime(store, T0 + 1_000) }
    );
    expect((await chain({ model: "claude-opus-5", type: "claude", workdir: "/w" })).status).toBe("ok");
    expect(called).toEqual(["claude-api"]);
  });

  test("a real continuation runs on the resting account; a fresh Codex fallback waits", async () => {
    const store = new SubscriptionQuotaStore();
    store.ingest(reading({ percent: 80 }), T0);
    const runtime = seededRuntime(store, T0 + 1_000);
    const calls: string[] = [];
    const claudeChain = withEngineChain(
      async (opts) => {
        calls.push(opts.runnerName ?? "");
        return { status: "ok", exitCode: 0 };
      },
      { chain: [claude], selection: "ordered", quotaRuntime: runtime }
    );
    expect(
      (await claudeChain({ model: "claude-opus-5", type: "claude", workdir: "/w", continueSession: true })).status
    ).toBe("ok");
    expect(calls).toEqual(["claude"]);

    const codexStore = new SubscriptionQuotaStore();
    codexStore.ingest(reading({ account: "codex", percent: 80 }), T0);
    await withTempDirs(["jumi-codex-cont-"], async (workdir) => {
      const codexCalls: string[] = [];
      const codexChain = withEngineChain(
        async () => {
          codexCalls.push("codex");
          return { status: "ok", exitCode: 0 };
        },
        { chain: [codex], selection: "ordered", quotaRuntime: seededRuntime(codexStore, T0 + 1_000) }
      );
      let thrown: unknown;
      try {
        await codexChain({
          model: "gpt-6-sol",
          type: "codex",
          workdir,
          continueSession: true,
        });
      } catch (err) {
        thrown = err;
      }
      expect(codexCalls).toEqual([]);
      expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    });
  });

  test("all runners unavailable with a resting one never starts it and waits for the earliest back", async () => {
    const { RunnerCooldownStore } = await import("../src/runner_cooldown.ts");
    const store = new SubscriptionQuotaStore();
    store.ingest(reading({ percent: 80, resetAtMs: T0 + 4 * DAY }), T0);
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordQuota("codex", { retryAfterMs: 60 * 60 * 1000, nowMs: T0 });
    const called: string[] = [];
    const chain = withEngineChain(
      async (opts) => {
        called.push(opts.runnerName ?? "");
        return { status: "ok", exitCode: 0 };
      },
      {
        chain: [claude, codex],
        selection: "ordered",
        runnerCooldowns: cooldowns,
        quotaRuntime: seededRuntime(store, T0 + 1_000),
      }
    );
    let thrown: unknown;
    try {
      await chain({ model: "claude-opus-5", type: "claude", workdir: "/w" });
    } catch (err) {
      thrown = err;
    }
    expect(called).toEqual([]);
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    expect((thrown as ModelRunLimitWaitError).dueAtMs).toBe(T0 + 60 * 60 * 1000);
  });

  test("The run that reached the limit succeeds and the account still rests", async () => {
    const store = new SubscriptionQuotaStore();
    const runtime = runtimeWith(store, { weekly: 80 }, () => T0);
    const chain = withEngineChain(
      async () => {
        await ingestQuotaReadings(runtime, [reading({ percent: 80, observedAtMs: T0 })]);
        return { status: "ok", exitCode: 0 };
      },
      { chain: [claude], selection: "ordered", quotaRuntime: runtime }
    );
    expect((await chain({ model: "claude-opus-5", type: "claude", workdir: "/w" })).status).toBe("ok");
    expect(quotaAccountStatus(store, "claude", { weekly: 80 }, T0 + 500).resting).toBe(true);
  });
});

describe("job wait and board/metrics visibility", () => {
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

  test("a weekly reset four days away holds the job for four days without an attempt and then runs", async () => {
    await withWorkspace(async (home) => {
      const store = new MemoryReviewJobStore();
      const resetAt = T0 + 4 * DAY;
      await store.recordRunnerQuotaReading?.(reading({ percent: 80, resetAtMs: resetAt, observedAtMs: T0 }));
      await store.enqueueIssue(makeIssueJob());
      let engineCalls = 0;
      const run = (nowMs: number, leasedBy: string) =>
        processWorkerTick(
          store,
          makeWorkerConfig({ home, maxQuotaPercentWeekly: 80 }),
          workerApi(),
          leasedBy,
          {
            now: () => nowMs,
            implement: async (opts) => {
              const chain = withEngineChain(
                async () => {
                  engineCalls++;
                  return { status: "ok" as const, exitCode: 0 };
                },
                {
                  chain: [claude],
                  selection: "ordered",
                  ...(opts.runnerCooldowns ? { runnerCooldowns: opts.runnerCooldowns } : {}),
                  ...(opts.quotaRuntime ? { quotaRuntime: opts.quotaRuntime } : {}),
                }
              );
              await chain({ model: "claude-opus-5", type: "claude", workdir: home });
              return { status: "skipped" as const, reason: "done" };
            },
          },
          () => {}
        );
      await run(T0 + 1_000, "worker-1");
      const held = (await store.get(1))!;
      expect(engineCalls).toBe(0);
      expect(held.state).toBe("queued");
      expect(held.attempt).toBe(0);
      expect(held.leasedUntil).toBe(resetAt);
      expect(parseLimitWaitMarker(held.error)?.limitName).toBe(MAX_QUOTA_PERCENT_WEEKLY_ENV);

      await run(resetAt - 1, "worker-2");
      expect(engineCalls).toBe(0);
      expect((await store.get(1))?.state).toBe("queued");

      await run(resetAt, "worker-3");
      expect(engineCalls).toBe(1);
      const done = (await store.get(1))!;
      expect(done.state).toBe("skipped");
      expect(done.attempt).toBe(0);
    });
  });

  test("a rest landing after tick hydration blocks the spawn and parks without an attempt", async () => {
    await withWorkspace(async (home) => {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(makeIssueJob());
      const resetAt = T0 + 4 * DAY;
      let engineCalls = 0;
      await processWorkerTick(
        store,
        makeWorkerConfig({ home, maxQuotaPercentWeekly: 80 }),
        workerApi(),
        "worker-concurrent",
        {
          now: () => T0 + 1_000,
          implement: async (opts) => {
            await store.recordRunnerQuotaReading?.(reading({ percent: 80, resetAtMs: resetAt, observedAtMs: T0 }));
            const chain = withEngineChain(
              async () => {
                engineCalls++;
                return { status: "ok" as const, exitCode: 0 };
              },
              {
                chain: [claude],
                selection: "ordered",
                ...(opts.runnerCooldowns ? { runnerCooldowns: opts.runnerCooldowns } : {}),
                ...(opts.quotaRuntime ? { quotaRuntime: opts.quotaRuntime } : {}),
              }
            );
            await chain({ model: "claude-opus-5", type: "claude", workdir: home });
            return { status: "skipped" as const, reason: "done" };
          },
        },
        () => {}
      );
      const row = (await store.get(1))!;
      expect(engineCalls).toBe(0);
      expect(row.state).toBe("queued");
      expect(row.attempt).toBe(0);
      expect(row.leasedUntil).toBe(resetAt);
      expect(parseLimitWaitMarker(row.error)?.limitName).toBe(MAX_QUOTA_PERCENT_WEEKLY_ENV);
    });
  });

  test("a quota hydration failure fails the tick before leasing or spawning", async () => {
    await withWorkspace(async (home) => {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(makeIssueJob());
      store.listRunnerQuotaReadings = async () => {
        throw new Error("quota ledger down");
      };
      const logs: string[] = [];
      let spawned = 0;
      let thrown: unknown;
      try {
        await processWorkerTick(
          store,
          makeWorkerConfig({ home, maxQuotaPercentWeekly: 80 }),
          workerApi(),
          "worker-hydrate",
          {
            now: () => T0,
            implement: async () => {
              spawned++;
              return { status: "skipped" as const, reason: "done" };
            },
          },
          (line) => logs.push(line)
        );
      } catch (err) {
        thrown = err;
      }
      expect(spawned).toBe(0);
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain("quota ledger down");
      expect(logs.some((line) => line.includes("quota reading hydration failed"))).toBe(true);
      expect((await store.get(1))?.state).toBe("queued");
      expect((await store.get(1))?.attempt).toBe(0);
    });
  });

  test("board runner state and metrics show percentage, reset and resting per account", async () => {
    const store = new MemoryReviewJobStore();
    const resetAt = T0 + 4 * DAY;
    await store.recordRunnerQuotaReading?.(reading({ percent: 80, resetAtMs: resetAt, observedAtMs: T0 }));
    const state = await collectBoardRunnerState({
      store,
      nowMs: T0 + 1_000,
      quotaLimits: { weekly: 80 },
    });
    const claudeAccount = state.quotaAccounts?.find((row) => row.account === "claude");
    expect(claudeAccount?.resting).toBe(true);
    expect(claudeAccount?.restUntilMs).toBe(resetAt);
    expect(claudeAccount?.windows.find((w) => w.window === "weekly")).toMatchObject({
      percent: 80,
      resetAtMs: resetAt,
      limitPercent: 80,
      overLimit: true,
    });
    expect(state.quotaAccounts?.find((row) => row.account === "codex")?.resting).toBe(false);

    const metrics = await renderQueueMetrics(store, new Date(T0 + 1_000), {
      quotaLimits: { weekly: 80 },
    });
    expect(metrics).toContain('jumi_runner_quota_used_percent{account="claude",window="weekly"} 80');
    expect(metrics).toContain('jumi_runner_quota_limit_percent{account="claude",window="weekly"} 80');
    expect(metrics).toContain(
      `jumi_runner_quota_reset_seconds{account="claude",window="weekly"} ${Math.floor(resetAt / 1000)}`
    );
    expect(metrics).toContain('jumi_runner_quota_resting{account="claude"} 1');
    expect(metrics).toContain('jumi_runner_quota_resting{account="codex"} 0');
  });

  test("metrics fail closed when the quota readings lookup fails", async () => {
    const store = new MemoryReviewJobStore();
    store.listRunnerQuotaReadings = async () => {
      throw new Error("quota readings down");
    };
    await expect(renderQueueMetrics(store, new Date(T0))).rejects.toThrow("quota readings down");
  });
});
