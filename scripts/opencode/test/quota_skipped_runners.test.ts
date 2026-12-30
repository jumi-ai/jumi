import { describe, expect, test } from "bun:test";
import { buildApiKeySpendSnapshot, MAX_API_KEY_USD_PER_MONTH_ENV } from "../src/api_key_spend.ts";
import { beginClaimedWorktree, isClaimedEarlyResult } from "../src/claimed_worktree.ts";
import { implementConflict } from "../src/conflict.ts";
import { withEngineChain } from "../src/fallback.ts";
import { implementFollowUp } from "../src/followup.ts";
import { ModelRunLimitWaitError, parseLimitWaitMarker } from "../src/model_run_limit.ts";
import { MemoryProvenanceStore } from "../src/provenance.ts";
import {
  CREDIT_QUOTA_MESSAGE,
  encodeQuotaWaitMarker,
  isQuotaWaitError,
  QUOTA_MESSAGE,
  QUOTA_WAIT_BUDGET_MS,
} from "../src/quota.ts";
import { assertQuotaAllowsSpawn } from "../src/quota_rest.ts";
import { reviewPullRequest } from "../src/review.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { RunnerCooldownStore } from "../src/runner_cooldown.ts";
import type { NamedRunner } from "../src/runners.ts";
import { buildActiveWorkerEngine } from "../src/sticky_worker.ts";
import { MAX_QUOTA_PERCENT_WEEKLY_ENV, SubscriptionQuotaStore } from "../src/subscription_quota.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeIssueApi, makeReviewApi } from "./fakes/forge.ts";
import {
  emptyCiMethods,
  makeBranch,
  makeComment,
  makeFile,
  makeIssue,
  makeIssueJob,
  makePR,
  makeRepo,
  makeUser,
  makeWorkerConfig,
  stripGitConfigArgs,
} from "./fixtures.ts";
import { frozenGit } from "./harness/git.ts";
import { describeQuotaSkippedRunnerScenarios } from "./harness/quota_skipped_runners.ts";
import { withTempDirs, withWorkspace } from "./harness/temp.ts";

const T0 = Date.UTC(2026, 1, 15, 12, 0, 0);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const claudeSub: NamedRunner = { name: "claude-sub", type: "claude", model: "claude-opus-5", effort: "high" };
const claudeApi: NamedRunner = {
  name: "claude-api",
  type: "claude",
  model: "claude-opus-5",
  effort: "high",
  auth: "api-key",
  authEnv: "K",
};
const codexSub: NamedRunner = { name: "codex-sub", type: "codex", model: "gpt-6-sol", effort: "high" };

function weekly(account: "claude" | "codex", percent: number, resetAtMs: number, observedAtMs: number) {
  return { account, window: "weekly" as const, percent, resetAtMs, observedAtMs };
}

describe("quota wait includes skipped runners", () => {
  test("fallback after the last healthy runner fails waits for the earliest skipped runner", async () => {
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 80, T0 + HOUR, T0), T0 + HOUR / 2);
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordQuota("claude-api", { retryAfterMs: 6 * HOUR, nowMs: T0 + HOUR / 2 });
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => T0 + HOUR / 2,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: T0 + HOUR / 2, spentUsd: 0, capUsd: 100 }),
    };
    const called: string[] = [];
    const chain = withEngineChain(
      async (opts) => {
        called.push(opts.runnerName ?? "");
        if (opts.runnerName === "codex-sub") {
          store.ingest(weekly("codex", 90, T0 + 5 * DAY, T0 + HOUR / 2), T0 + HOUR / 2);
          return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
        }
        return { status: "ok" as const, exitCode: 0 };
      },
      {
        chain: [codexSub],
        activeChain: [claudeSub, claudeApi, codexSub],
        selection: "ordered",
        runnerCooldowns: cooldowns,
        quotaRuntime: runtime as never,
        cooldownNowMs: () => T0 + HOUR / 2,
      }
    );
    let thrown: unknown;
    try {
      await chain({ model: codexSub.model, type: "codex", workdir: "/w" });
    } catch (err) {
      thrown = err;
    }
    expect(called).toEqual(["codex-sub"]);
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    expect(thrown).toMatchObject({
      limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
      limit: 80,
      dueAtMs: T0 + HOUR,
    });
  });

  test("a skipped runner already back makes the job due for the next poll", async () => {
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 80, T0 + HOUR, T0), T0 + HOUR / 2);
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordQuota("claude-api", { retryAfterMs: 6 * HOUR, nowMs: T0 + HOUR / 2 });
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => T0 + HOUR / 2,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: T0 + HOUR / 2, spentUsd: 0, capUsd: 100 }),
    };
    const chain = withEngineChain(
      async () => {
        // Claude returns below its limit before Codex fails.
        store.ingest(weekly("claude", 70, T0 + 2 * HOUR, T0 + HOUR / 2), T0 + HOUR / 2);
        store.ingest(weekly("codex", 90, T0 + 5 * DAY, T0 + HOUR / 2), T0 + HOUR / 2);
        return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
      },
      {
        chain: [codexSub],
        activeChain: [claudeSub, claudeApi, codexSub],
        selection: "ordered",
        runnerCooldowns: cooldowns,
        quotaRuntime: runtime as never,
        cooldownNowMs: () => T0 + HOUR / 2,
      }
    );
    let thrown: unknown;
    try {
      await chain({ model: codexSub.model, type: "codex", workdir: "/w" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    expect((thrown as ModelRunLimitWaitError).dueAtMs).toBe(T0 + HOUR / 2 + 1);
  });

  test("each runner returns at its latest blocker and the earliest wins", async () => {
    const now = T0 + 35 * 60 * 1000;
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 80, T0 + HOUR, T0), now);
    store.ingest(weekly("codex", 80, T0 + 40 * 60 * 1000, T0), now);
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordQuota("claude-api", { retryAfterMs: 6 * HOUR, nowMs: now });
    cooldowns.recordQuota("codex-sub", { retryAfterMs: 10 * 60 * 1000, nowMs: now });
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => now,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: now, spentUsd: 0, capUsd: 100 }),
    };
    const called: string[] = [];
    const chain = withEngineChain(
      async (opts) => {
        called.push(opts.runnerName ?? "");
        return { status: "ok" as const, exitCode: 0 };
      },
      {
        chain: [codexSub],
        activeChain: [claudeSub, claudeApi, codexSub],
        selection: "ordered",
        runnerCooldowns: cooldowns,
        quotaRuntime: runtime as never,
        cooldownNowMs: () => now,
      }
    );
    let thrown: unknown;
    try {
      await chain({ model: codexSub.model, type: "codex", workdir: "/w" });
    } catch (err) {
      thrown = err;
    }
    expect(called).toEqual([]);
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    // Codex rest resets at 12:40 but its cooldown ends at 12:45; Claude ends at 13:00.
    expect((thrown as ModelRunLimitWaitError).dueAtMs).toBe(now + 10 * 60 * 1000);
  });

  test("a capped API key returns at the UTC month rollover", async () => {
    const now = Date.UTC(2026, 1, 28, 23, 0, 0);
    const monthStart = Date.UTC(2026, 2, 1, 0, 0, 0);
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 80, monthStart + DAY, now), now);
    store.ingest(weekly("codex", 80, monthStart + 2 * DAY, now), now);
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => now,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: now, spentUsd: 100, capUsd: 100 }),
    };
    let thrown: unknown;
    const chain = withEngineChain(async () => ({ status: "ok" as const, exitCode: 0 }), {
      chain: [claudeApi],
      activeChain: [claudeSub, claudeApi, codexSub],
      selection: "ordered",
      quotaRuntime: runtime as never,
      cooldownNowMs: () => now,
    });
    try {
      await chain({ model: claudeApi.model, type: "claude", workdir: "/w" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    expect(thrown).toMatchObject({ limitName: MAX_API_KEY_USD_PER_MONTH_ENV, dueAtMs: monthStart });
  });

  test("dormant and disallowed runners never count", async () => {
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 80, T0 + HOUR, T0), T0);
    store.ingest(weekly("codex", 90, T0 + 5 * DAY, T0 + HOUR / 2), T0);
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => T0 + HOUR / 2,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: T0 + HOUR / 2, spentUsd: 0, capUsd: 100 }),
    };
    const chain = withEngineChain(
      async () => {
        store.ingest(weekly("codex", 90, T0 + 5 * DAY, T0 + HOUR / 2), T0 + HOUR / 2);
        return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
      },
      {
        chain: [codexSub],
        activeChain: [codexSub],
        selection: "ordered",
        quotaRuntime: runtime as never,
        cooldownNowMs: () => T0 + HOUR / 2,
      }
    );
    let thrown: unknown;
    try {
      await chain({ model: codexSub.model, type: "codex", workdir: "/w" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    expect((thrown as ModelRunLimitWaitError).dueAtMs).toBe(T0 + 5 * DAY);
  });

  test("a runner blocked at spawn waits for the earliest skipped runner without starting a model", async () => {
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 80, T0 + HOUR, T0), T0 + HOUR / 2);
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordQuota("claude-api", { retryAfterMs: 6 * HOUR, nowMs: T0 + HOUR / 2 });
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => T0 + HOUR / 2,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: T0 + HOUR / 2, spentUsd: 0, capUsd: 100 }),
    };
    const called: string[] = [];
    const chain = withEngineChain(
      async (opts) => {
        called.push(opts.runnerName ?? "");
        store.ingest(weekly("codex", 90, T0 + 5 * DAY, T0 + HOUR / 2), T0 + HOUR / 2);
        await assertQuotaAllowsSpawn(runtime as never, { ...opts, type: "codex" });
        return { status: "ok" as const, exitCode: 0 };
      },
      {
        chain: [codexSub],
        activeChain: [claudeSub, claudeApi, codexSub],
        selection: "ordered",
        runnerCooldowns: cooldowns,
        quotaRuntime: runtime as never,
        cooldownNowMs: () => T0 + HOUR / 2,
      }
    );
    let thrown: unknown;
    try {
      await chain({ model: codexSub.model, type: "codex", workdir: "/w" });
    } catch (err) {
      thrown = err;
    }
    expect(called).toEqual(["codex-sub"]);
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    expect((thrown as ModelRunLimitWaitError).dueAtMs).toBe(T0 + HOUR);
  });

  test("both subscriptions resting and the key out of credit still parks instead of skipping", async () => {
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 90, T0 + 2 * HOUR, T0), T0 + HOUR / 2);
    const cooldowns = new RunnerCooldownStore();
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => T0 + HOUR / 2,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: T0 + HOUR / 2, spentUsd: 0, capUsd: 100 }),
    };
    const chain = withEngineChain(
      async () => {
        store.ingest(weekly("codex", 90, T0 + 5 * DAY, T0 + HOUR / 2), T0 + HOUR / 2);
        return { status: "stuck" as const, message: CREDIT_QUOTA_MESSAGE, quota: "hard" as const };
      },
      {
        chain: [claudeApi],
        activeChain: [claudeSub, claudeApi, codexSub],
        selection: "ordered",
        runnerCooldowns: cooldowns,
        quotaRuntime: runtime as never,
        cooldownNowMs: () => T0 + HOUR / 2,
      }
    );
    let thrown: unknown;
    try {
      await chain({ model: claudeApi.model, type: "claude", workdir: "/w" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    expect((thrown as ModelRunLimitWaitError).dueAtMs).toBe(T0 + 2 * HOUR);
  });

  test("an already tried skipped runner does not make the job due immediately", async () => {
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("codex", 80, T0 + HOUR, T0), T0 + HOUR / 2);
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => T0 + HOUR / 2,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: T0 + HOUR / 2, spentUsd: 0, capUsd: 100 }),
    };
    const called: string[] = [];
    const chain = withEngineChain(
      async (opts) => {
        called.push(opts.runnerName ?? "");
        return { status: "ok" as const, exitCode: 0 };
      },
      {
        chain: [codexSub],
        activeChain: [claudeSub, codexSub],
        failedRunner: "claude-sub",
        selection: "ordered",
        quotaRuntime: runtime as never,
        cooldownNowMs: () => T0 + HOUR / 2,
      }
    );
    let thrown: unknown;
    try {
      await chain({ model: codexSub.model, type: "codex", workdir: "/w" });
    } catch (err) {
      thrown = err;
    }
    expect(called).toEqual([]);
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    expect((thrown as ModelRunLimitWaitError).dueAtMs).toBe(T0 + HOUR);
  });

  test("hopFromIncomplete park counts a skipped runner that returns earlier", async () => {
    const opencode: NamedRunner = { name: "opencode", type: "opencode", model: "xai/grok-4.6", variant: "high" };
    const now = T0 + HOUR / 2;
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 80, T0 + HOUR, T0), now);
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => now,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: now, spentUsd: 0, capUsd: 100 }),
    };
    const called: string[] = [];
    const chain = withEngineChain(
      async (opts) => {
        called.push(opts.runnerName ?? "");
        return { status: "ok" as const, exitCode: 0 };
      },
      {
        chain: [opencode, codexSub],
        activeChain: [claudeSub, opencode, codexSub],
        selection: "ordered",
        quotaRuntime: runtime as never,
        cooldownNowMs: () => now,
      }
    );
    expect((await chain({ model: opencode.model, type: "opencode", workdir: "/w" })).status).toBe("ok");
    expect(called).toEqual(["opencode"]);
    // Another job rests Codex after this job's chain order was cached.
    store.ingest(weekly("codex", 90, T0 + 5 * DAY, now), now);
    let thrown: unknown;
    try {
      await chain({ model: opencode.model, type: "opencode", workdir: "/w", hopFromIncomplete: true });
    } catch (err) {
      thrown = err;
    }
    expect(called).toEqual(["opencode"]);
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    // Claude (skipped at selection) is back at 13:00, earlier than Codex's five days.
    expect((thrown as ModelRunLimitWaitError).dueAtMs).toBe(T0 + HOUR);
  });

  test("hopFromIncomplete makes the job due next poll when a skipped runner is already back", async () => {
    const opencode: NamedRunner = { name: "opencode", type: "opencode", model: "xai/grok-4.6", variant: "high" };
    let now = T0 + 10 * 60 * 1000;
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 80, T0 + 20 * 60 * 1000, T0), now);
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => now,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: now, spentUsd: 0, capUsd: 100 }),
    };
    const called: string[] = [];
    const chain = withEngineChain(
      async (opts) => {
        called.push(opts.runnerName ?? "");
        return { status: "ok" as const, exitCode: 0 };
      },
      {
        chain: [opencode, codexSub],
        activeChain: [claudeSub, opencode, codexSub],
        selection: "ordered",
        quotaRuntime: runtime as never,
        cooldownNowMs: () => now,
      }
    );
    expect((await chain({ model: opencode.model, type: "opencode", workdir: "/w" })).status).toBe("ok");
    expect(called).toEqual(["opencode"]);
    store.ingest(weekly("codex", 90, T0 + 5 * DAY, now), now);
    now = T0 + 30 * 60 * 1000;
    let thrown: unknown;
    try {
      await chain({ model: opencode.model, type: "opencode", workdir: "/w", hopFromIncomplete: true });
    } catch (err) {
      thrown = err;
    }
    expect(called).toEqual(["opencode"]);
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    expect((thrown as ModelRunLimitWaitError).dueAtMs).toBe(now + 1);
  });

  test("removed-current park counts a skipped runner past a usable earlier runner", async () => {
    await withTempDirs(["jumi-quota-removed-weak-"], async (workdir) => {
      const opencode: NamedRunner = { name: "opencode", type: "opencode", model: "xai/grok-4.6", variant: "high" };
      const now = T0 + HOUR / 2;
      const store = new SubscriptionQuotaStore();
      store.ingest(weekly("claude", 80, T0 + HOUR, T0), now);
      const runtime = {
        store,
        limits: { weekly: 80 },
        now: () => now,
        apiKeySpend: buildApiKeySpendSnapshot({ nowMs: now, spentUsd: 0, capUsd: 100 }),
      };
      const called: string[] = [];
      const chain = withEngineChain(
        async (opts) => {
          called.push(opts.runnerName ?? "");
          if (opts.runnerName === "opencode") {
            return { status: "exit" as const, exitCode: 1, message: "auth", auth: true };
          }
          return { status: "ok" as const, exitCode: 0 };
        },
        {
          chain: [opencode, codexSub],
          activeChain: [claudeSub, opencode, codexSub],
          selection: "ordered",
          quotaRuntime: runtime as never,
          cooldownNowMs: () => now,
        }
      );
      expect((await chain({ model: opencode.model, type: "opencode", workdir })).status).toBe("ok");
      expect(called).toEqual(["opencode", "codex-sub"]);
      store.ingest(weekly("codex", 90, T0 + 5 * DAY, now), now);
      let thrown: unknown;
      try {
        await chain({ model: opencode.model, type: "opencode", workdir });
      } catch (err) {
        thrown = err;
      }
      expect(called).toEqual(["opencode", "codex-sub"]);
      expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
      expect((thrown as ModelRunLimitWaitError).dueAtMs).toBe(T0 + HOUR);
    });
  });

  test("a provider-down hop to a quota-stuck runner parks until the skipped runner returns", async () => {
    const opencode: NamedRunner = { name: "opencode", type: "opencode", model: "xai/grok-4.6", variant: "high" };
    const now = T0 + HOUR / 2;
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 80, T0 + HOUR, T0), now);
    const cooldowns = new RunnerCooldownStore();
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => now,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: now, spentUsd: 0, capUsd: 100 }),
    };
    const called: string[] = [];
    const chain = withEngineChain(
      async (opts) => {
        called.push(opts.runnerName ?? "");
        if (opts.runnerName === "opencode") {
          return { status: "exit" as const, exitCode: 1, message: "503 service unavailable" };
        }
        store.ingest(weekly("codex", 90, T0 + 5 * DAY, now), now);
        return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
      },
      {
        chain: [opencode, codexSub],
        activeChain: [claudeSub, opencode, codexSub],
        selection: "ordered",
        runnerCooldowns: cooldowns,
        quotaRuntime: runtime as never,
        cooldownNowMs: () => now,
      }
    );
    let thrown: unknown;
    try {
      await chain({ model: opencode.model, type: "opencode", workdir: "/w" });
    } catch (err) {
      thrown = err;
    }
    expect(called).toEqual(["opencode", "codex-sub"]);
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    expect(thrown).toMatchObject({
      limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
      limit: 80,
      dueAtMs: T0 + HOUR,
    });
  });

  test("a resumed runner blocked at spawn ignores an earlier tried runner and parks on the skipped one", async () => {
    const opencode: NamedRunner = { name: "opencode", type: "opencode", model: "xai/grok-4.6", variant: "high" };
    const now = T0 + 10 * 60 * 1000;
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 80, T0 + HOUR, T0), now);
    const cooldowns = new RunnerCooldownStore();
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => now,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: now, spentUsd: 0, capUsd: 100 }),
    };
    const called: string[] = [];
    const chain = withEngineChain(
      async (opts) => {
        called.push(opts.runnerName ?? "");
        if (opts.runnerName === "opencode") {
          return { status: "exit" as const, exitCode: 1, message: "503 service unavailable" };
        }
        return { status: "ok" as const, exitCode: 0 };
      },
      {
        chain: [claudeSub, opencode, codexSub, claudeApi],
        selection: "ordered",
        runnerCooldowns: cooldowns,
        quotaRuntime: runtime as never,
        cooldownNowMs: () => now,
      }
    );
    expect((await chain({ model: opencode.model, type: "opencode", workdir: "/w" })).status).toBe("ok");
    expect(called).toEqual(["opencode", "codex-sub"]);
    store.ingest(weekly("codex", 90, T0 + 5 * DAY, now), now);
    cooldowns.recordQuota("claude-api", { retryAfterMs: 2 * HOUR, nowMs: now });
    let thrown: unknown;
    try {
      await chain({ model: opencode.model, type: "opencode", workdir: "/w" });
    } catch (err) {
      thrown = err;
    }
    expect(called).toEqual(["opencode", "codex-sub"]);
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    expect(thrown).toMatchObject({
      limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
      limit: 80,
      dueAtMs: T0 + HOUR,
    });
  });

  test("a preferred writer-family worker chain still waits for its skipped family runner", async () => {
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 80, T0 + HOUR, T0), T0 + HOUR / 2);
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordQuota("claude-api", { retryAfterMs: 6 * HOUR, nowMs: T0 + HOUR / 2 });
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => T0 + HOUR / 2,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: T0 + HOUR / 2, spentUsd: 0, capUsd: 100 }),
    };
    const provenance = new MemoryProvenanceStore();
    await provenance.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      branch: "jumi/issue-12",
      headSha: "headsha",
      contributors: [{ type: "claude", model: "claude-opus-5", effort: "high" }],
      publisher: { type: "claude", model: "claude-opus-5", effort: "high" },
      jobId: 1,
      jobKey: "k1",
      delivery: "d1",
      jobKind: "implement",
    });
    const active = await buildActiveWorkerEngine({
      baseEngine: async () => {
        store.ingest(weekly("codex", 90, T0 + 5 * DAY, T0 + HOUR / 2), T0 + HOUR / 2);
        return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
      },
      baseChain: [claudeSub, claudeApi, codexSub],
      effectiveChain: [claudeSub, claudeApi, codexSub],
      independentReview: {
        enabled: true,
        groups: {
          claude: [{ type: "claude", model: "claude-opus-5" }],
          codex: [{ type: "codex", model: "gpt-6-sol" }],
        },
      },
      provenance,
      provenanceJob: { forge: "gitea" },
      runnerCooldowns: cooldowns,
      cooldownNowMs: () => T0 + HOUR / 2,
      quotaRuntime: runtime as never,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      headSha: "headsha",
      loop: {} as never,
      log: () => {},
    });
    expect(active.chain?.map((runner) => runner.name)).toEqual(["codex-sub"]);
    let thrown: unknown;
    try {
      await active.engine({ model: codexSub.model, type: "codex", workdir: "/w" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    expect((thrown as ModelRunLimitWaitError).dueAtMs).toBe(T0 + HOUR);
  });

  test("a worker job parks on the earliest skipped runner without spending an attempt", async () => {
    await withWorkspace(async (home) => {
      const store = new MemoryReviewJobStore();
      await store.recordRunnerQuotaReading?.(weekly("claude", 80, T0 + HOUR, T0));
      await store.enqueueIssue(makeIssueJob());
      const row = store.rows.find((candidate) => candidate.id === 1)!;
      const previousWait = `quota-wait:2:${T0 - 60_000}`;
      row.error = previousWait;
      row.resultRunner = "claude-sub";
      const now = T0 + 30 * 60 * 1000;
      const cooldowns = new RunnerCooldownStore();
      cooldowns.recordQuota("claude-api", { retryAfterMs: 6 * HOUR, nowMs: now });
      const api = makeIssueApi({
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
      const called: string[] = [];
      let seenFailedRunner: string | null | undefined;
      await processWorkerTick(
        store,
        makeWorkerConfig({ home, maxQuotaPercentWeekly: 80, maxApiKeyUsdPerMonth: 100 }),
        api,
        "worker-1",
        {
          now: () => now,
          runnerCooldowns: cooldowns,
          implement: async (opts) => {
            seenFailedRunner = opts.failedRunner;
            const engine = withEngineChain(
              async (runOpts) => {
                called.push(runOpts.runnerName ?? "");
                if (runOpts.runnerName === "claude-sub") return { status: "ok" as const, exitCode: 0 };
                await store.recordRunnerQuotaReading?.(weekly("codex", 90, T0 + 5 * DAY, now));
                return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
              },
              {
                chain: [claudeSub, claudeApi, codexSub],
                selection: "ordered",
                ...(opts.runnerCooldowns ? { runnerCooldowns: opts.runnerCooldowns } : {}),
                ...(opts.quotaRuntime ? { quotaRuntime: opts.quotaRuntime } : {}),
                ...(opts.cooldownNowMs ? { cooldownNowMs: opts.cooldownNowMs } : {}),
              }
            );
            await engine({ model: codexSub.model, type: "codex", workdir: home });
            return { status: "skipped" as const, reason: "done" };
          },
        },
        () => {}
      );
      const parked = (await store.get(1))!;
      expect(called).toEqual(["codex-sub"]);
      expect(seenFailedRunner).toBe("claude-sub");
      expect(parked.state).toBe("queued");
      expect(parked.attempt).toBe(0);
      expect(parked.resultRunner).toBe("claude-sub");
      expect(parked.leasedUntil).toBe(T0 + HOUR);
      expect(parseLimitWaitMarker(parked.error)).toMatchObject({
        limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
        dueAtMs: T0 + HOUR,
        carriedError: previousWait,
      });
      const tickAt = (at: number) =>
        processWorkerTick(
          store,
          makeWorkerConfig({ home, maxQuotaPercentWeekly: 80, maxApiKeyUsdPerMonth: 100 }),
          api,
          `worker-${at}`,
          {
            now: () => at,
            runnerCooldowns: cooldowns,
            implement: async (opts) => {
              const engine = withEngineChain(
                async (runOpts) => {
                  called.push(runOpts.runnerName ?? "");
                  if (runOpts.runnerName === "claude-sub") return { status: "ok" as const, exitCode: 0 };
                  await store.recordRunnerQuotaReading?.(weekly("codex", 90, T0 + 5 * DAY, at));
                  return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
                },
                {
                  chain: [claudeSub, claudeApi, codexSub],
                  selection: "ordered",
                  ...(opts.runnerCooldowns ? { runnerCooldowns: opts.runnerCooldowns } : {}),
                  ...(opts.quotaRuntime ? { quotaRuntime: opts.quotaRuntime } : {}),
                  ...(opts.cooldownNowMs ? { cooldownNowMs: opts.cooldownNowMs } : {}),
                }
              );
              await engine({ model: "claude-opus-5", type: "claude", workdir: home });
              return { status: "skipped" as const, reason: "done" };
            },
          },
          () => {}
        );
      expect(await tickAt(T0 + HOUR - 1)).toBe("idle");
      expect(called).toEqual(["codex-sub"]);
      expect(await tickAt(T0 + HOUR)).toBe("processed");
      expect(called).toEqual(["codex-sub", "claude-sub"]);
      const done = (await store.get(1))!;
      expect(done.state).toBe("skipped");
      expect(done.attempt).toBe(0);
    });
  });
});

const PATH_NOW = 1_700_000_000_000;
const FLOW_CHAIN: NamedRunner[] = [codexSub, claudeApi, claudeSub];
const FLOW_POLICY = {
  enabled: true as const,
  groups: {
    claude: [{ type: "claude", model: "claude-opus-5" }],
    codex: [{ type: "codex", model: "gpt-6-sol" }],
  },
};

function flowPr() {
  const repo = makeRepo();
  return makePR({
    number: 127,
    title: "Fix the thing",
    body: "Fixes #12",
    user: makeUser({ login: "jumi" }),
    html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/127",
    head: {
      label: "kirmanak:jumi/issue-12-fix-the-thing",
      ref: "jumi/issue-12-fix-the-thing",
      sha: "headsha",
      repo,
      repo_id: repo.id,
    },
    base: {
      label: "kirmanak:main",
      ref: "main",
      sha: "basesha",
      repo,
      repo_id: repo.id,
    },
  });
}

async function flowProvenance(): Promise<MemoryProvenanceStore> {
  const store = new MemoryProvenanceStore();
  await store.confirmPublication({
    forge: "gitea",
    owner: "kirmanak",
    repo: "demo",
    prNumber: 127,
    branch: "jumi/issue-12-fix-the-thing",
    headSha: "headsha",
    contributors: [{ type: "claude", model: "claude-opus-5", effort: "high" }],
    publisher: { type: "claude", model: "claude-opus-5", effort: "high" },
    jobId: 1,
    jobKey: "k1",
    delivery: "d1",
    jobKind: "implement",
  });
  return store;
}

function flowFollowupApi() {
  const comments: string[] = [];
  const fake = makeIssueApi({
    getIssue: async () => makeIssue(),
    listOpenPulls: async () => [flowPr()],
    createIssueComment: async (_owner, _repo, _index, body) => {
      comments.push(body);
      return makeComment({ body });
    },
    updateIssueComment: async (_owner, _repo, _id, body) => {
      comments.push(body);
      return makeComment({ body });
    },
    listIssueComments: async () => [
      makeComment({ id: 55, body: "please fix the tests", user: makeUser({ login: "alice" }) }),
    ],
    ...emptyCiMethods(),
  });
  return Object.assign(fake, { comments });
}

function flowConflictApi() {
  const comments: string[] = [];
  const fake = makeIssueApi({
    listOpenPulls: async () => [flowPr()],
    createIssueComment: async (_owner, _repo, _index, body) => {
      comments.push(body);
      return makeComment({ body });
    },
    updateIssueComment: async (_owner, _repo, _id, body) => {
      comments.push(body);
      return makeComment({ body });
    },
    ...emptyCiMethods(),
  });
  return Object.assign(fake, { comments });
}

const flowFollowUpGit = (async (args: string[]) => {
  const gitArgs = stripGitConfigArgs(args);
  if (gitArgs[0] === "rev-parse") return "abc123";
  if (gitArgs[0] === "status") return " M src/demo.ts";
  if (gitArgs[0] === "rev-list") return "0";
  return "";
}) as never;

function flowConflictGit() {
  let openCodeRan = false;
  const git = async (args: string[]) => {
    const gitArgs = stripGitConfigArgs(args);
    if (gitArgs[0] === "merge-base" && gitArgs.includes("--is-ancestor") && gitArgs.includes("HEAD")) {
      throw new Error("git merge-base --is-ancestor failed with exit code 1");
    }
    if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/main")) return "basesha";
    if (gitArgs[0] === "rev-parse") return "headsha";
    if (gitArgs[0] === "merge") throw new Error("git merge failed with exit code 1");
    if (gitArgs[0] === "diff" && gitArgs.includes("--diff-filter=U")) return "src/demo.ts";
    if (gitArgs[0] === "grep") return openCodeRan ? "" : "src/demo.ts";
    if (gitArgs[0] === "add" && gitArgs.includes("-A")) openCodeRan = true;
    return "";
  };
  return git as never;
}

describe("quota wait production paths", () => {
  test("beginClaimedWorktree keeps a previously failed skipped runner out of recovery", async () => {
    const now = T0 + HOUR / 2;
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 80, T0 + HOUR, T0), now);
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => now,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: now, spentUsd: 0, capUsd: 100 }),
    };
    const called: string[] = [];
    await withTempDirs(["jumi-quota-claim-home-", "jumi-quota-claim-work-"], async (home, workdir) => {
      const claimed = await beginClaimedWorktree({
        job: { owner: "kirmanak", repo: "demo", issueNumber: 12, issueUpdatedAt: "2026-05-23T00:00:00Z" },
        home,
        workdir,
        fallbackEngine: async (opts) => {
          called.push(opts.runnerName ?? "");
          store.ingest(weekly("claude", 70, T0 + 2 * HOUR, now), now);
          store.ingest(weekly("codex", 90, T0 + 5 * DAY, now), now);
          return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
        },
        chain: [claudeSub, codexSub],
        failedRunner: "claude-sub",
        cooldownNowMs: () => now,
        quotaRuntime: runtime as never,
        useClaim: false,
      });
      if (isClaimedEarlyResult(claimed)) throw new Error(`unexpected early result ${claimed.status}`);
      let thrown: unknown;
      try {
        await claimed.engine({ model: codexSub.model, type: "codex", workdir: claimed.worktree });
      } catch (err) {
        thrown = err;
      }
      expect(called).toEqual(["codex-sub"]);
      expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
      expect((thrown as ModelRunLimitWaitError).dueAtMs).toBe(T0 + 5 * DAY);
    });
  });

  test("buildActiveWorkerEngine keeps a previously failed skipped runner out of recovery", async () => {
    const now = T0 + HOUR / 2;
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 80, T0 + HOUR, T0), now);
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => now,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: now, spentUsd: 0, capUsd: 100 }),
    };
    const called: string[] = [];
    const active = await buildActiveWorkerEngine({
      baseEngine: async (opts) => {
        called.push(opts.runnerName ?? "");
        store.ingest(weekly("claude", 70, T0 + 2 * HOUR, now), now);
        store.ingest(weekly("codex", 90, T0 + 5 * DAY, now), now);
        return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
      },
      baseChain: [claudeSub, codexSub],
      effectiveChain: [claudeSub, codexSub],
      runnerSelection: "ordered",
      independentReview: FLOW_POLICY,
      provenance: await flowProvenance(),
      provenanceJob: { forge: "gitea" },
      failedRunner: "claude-sub",
      cooldownNowMs: () => now,
      quotaRuntime: runtime as never,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      headSha: "headsha",
      loop: {} as never,
      log: () => {},
    });
    expect(active.chain?.map((runner) => runner.name)).toEqual(["codex-sub"]);
    let thrown: unknown;
    try {
      await active.engine({ model: codexSub.model, type: "codex", workdir: "/w" });
    } catch (err) {
      thrown = err;
    }
    expect(called).toEqual(["codex-sub"]);
    expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
    expect((thrown as ModelRunLimitWaitError).dueAtMs).toBe(T0 + 5 * DAY);
  });

  test("reviewPullRequest keeps a previously failed skipped runner out of recovery", async () => {
    const now = T0 + HOUR / 2;
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 80, T0 + HOUR, T0), now);
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => now,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: now, spentUsd: 0, capUsd: 100 }),
    };
    const called: string[] = [];
    await withWorkspace(async (workspace) => {
      let thrown: unknown;
      try {
        await reviewPullRequest({
          api: makeReviewApi({
            getPR: async () => makePR({ number: 7, head: makeBranch({ ref: "feature", sha: "headsha" }) }),
            getPRFiles: async () => [makeFile()],
            listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
          }) as never,
          owner: "kirmanak",
          repo: "demo",
          prNumber: 7,
          model: "claude-opus-5",
          workspace,
          giteaUrl: "https://gitea.example",
          giteaToken: "t",
          botUsername: "jumi",
          workspacePreparer: async () => undefined,
          gitRunner: frozenGit("headsha"),
          logger: () => undefined,
          chain: [claudeSub, codexSub],
          failedRunner: "claude-sub",
          runnerSelection: "ordered",
          quotaRuntime: runtime as never,
          cooldownNowMs: () => now,
          verdictContract: "legacy",
          engine: async (opts) => {
            called.push(opts.runnerName ?? "");
            store.ingest(weekly("claude", 70, T0 + 2 * HOUR, now), now);
            store.ingest(weekly("codex", 90, T0 + 5 * DAY, now), now);
            return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
          },
        });
      } catch (err) {
        thrown = err;
      }
      expect(called).toEqual(["codex-sub"]);
      expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
      expect((thrown as ModelRunLimitWaitError).dueAtMs).toBe(T0 + 5 * DAY);
    });
  });

  test("beginClaimedWorktree waits for the UTC month rollover when the capped API key returns first", async () => {
    const now = Date.UTC(2026, 1, 28, 23, 0, 0);
    const monthStart = Date.UTC(2026, 2, 1, 0, 0, 0);
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 80, monthStart + DAY, now), now);
    store.ingest(weekly("codex", 80, monthStart + 2 * DAY, now), now);
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => now,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: now, spentUsd: 100, capUsd: 100 }),
    };
    let ran = 0;
    await withTempDirs(["jumi-quota-cap-home-", "jumi-quota-cap-work-"], async (home, workdir) => {
      let thrown: unknown;
      try {
        const claimed = await beginClaimedWorktree({
          job: { owner: "kirmanak", repo: "demo", issueNumber: 12, issueUpdatedAt: "2026-05-23T00:00:00Z" },
          home,
          workdir,
          fallbackEngine: async () => {
            ran++;
            return { status: "ok" as const, exitCode: 0 };
          },
          chain: [claudeSub, claudeApi, codexSub],
          cooldownNowMs: () => now,
          quotaRuntime: runtime as never,
          useClaim: false,
        });
        if ("status" in claimed) throw new Error(`unexpected early result ${claimed.status}`);
        await claimed.engine({ model: claudeApi.model, type: "claude", workdir: claimed.worktree });
      } catch (err) {
        thrown = err;
      }
      expect(ran).toBe(0);
      expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
      expect(thrown).toMatchObject({ limitName: MAX_API_KEY_USD_PER_MONTH_ENV, dueAtMs: monthStart });
    });
  });

  test("beginClaimedWorktree keeps a repository narrowed to Codex on its five-day deadline", async () => {
    const now = T0 + HOUR / 2;
    const store = new SubscriptionQuotaStore();
    store.ingest(weekly("claude", 80, T0 + HOUR, T0), now);
    store.ingest(weekly("codex", 90, T0 + 5 * DAY, now), now);
    const runtime = {
      store,
      limits: { weekly: 80 },
      now: () => now,
      apiKeySpend: buildApiKeySpendSnapshot({ nowMs: now, spentUsd: 0, capUsd: 100 }),
    };
    let ran = 0;
    await withTempDirs(["jumi-quota-repo-home-", "jumi-quota-repo-work-"], async (home, workdir) => {
      let thrown: unknown;
      try {
        const claimed = await beginClaimedWorktree({
          job: { owner: "kirmanak", repo: "demo", issueNumber: 12, issueUpdatedAt: "2026-05-23T00:00:00Z" },
          home,
          workdir,
          fallbackEngine: async () => {
            ran++;
            return { status: "ok" as const, exitCode: 0 };
          },
          chain: [codexSub],
          cooldownNowMs: () => now,
          quotaRuntime: runtime as never,
          useClaim: false,
        });
        if ("status" in claimed) throw new Error(`unexpected early result ${claimed.status}`);
        await claimed.engine({ model: codexSub.model, type: "codex", workdir: claimed.worktree });
      } catch (err) {
        thrown = err;
      }
      expect(ran).toBe(0);
      expect(thrown).toBeInstanceOf(ModelRunLimitWaitError);
      expect((thrown as ModelRunLimitWaitError).dueAtMs).toBe(T0 + 5 * DAY);
    });
  });

  test("follow-up random-start retry rotates past the failed preferred-family runner and keeps its quota budget", async () => {
    await withTempDirs(["jumi-quota-followup-home-", "jumi-quota-followup-work-"], async (home, workdir) => {
      const firstHit = PATH_NOW - 120_000;
      const previousError = encodeQuotaWaitMarker(1, firstHit);
      const seen: string[] = [];
      let caught: unknown;
      try {
        await implementFollowUp({
          api: flowFollowupApi(),
          job: makeIssueJob({
            mode: "follow-up",
            prNumber: 127,
            trigger: { event: "issue_comment", commentId: 55, sender: "alice" },
          }),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "opencode/primary",
          chain: FLOW_CHAIN,
          runnerSelection: "random-start",
          runnerRandom: () => 0.99,
          independentReview: FLOW_POLICY,
          provenance: await flowProvenance(),
          failedRunner: "claude-api",
          previousError,
          cooldownNowMs: () => PATH_NOW,
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner: flowFollowUpGit,
          openCodeRunner: async (opts) => {
            seen.push(opts.runnerName ?? opts.model);
            return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
          },
          logger: () => undefined,
        });
      } catch (err) {
        caught = err;
      }
      expect(seen).toEqual(["claude-sub", "codex-sub", "claude-api"]);
      expect(isQuotaWaitError(caught)).toBe(true);
      expect(caught).toMatchObject({
        marker: encodeQuotaWaitMarker(2, firstHit),
        count: 2,
        firstHitAt: firstHit,
      });
      expect((caught as { budgetRemainingMs: number }).budgetRemainingMs).toBe(
        QUOTA_WAIT_BUDGET_MS - (PATH_NOW - firstHit)
      );
    });
  });

  test("conflict random-start retry rotates past the failed preferred-family runner and keeps its quota budget", async () => {
    await withTempDirs(["jumi-quota-conflict-home-", "jumi-quota-conflict-work-"], async (home, workdir) => {
      const firstHit = PATH_NOW - 120_000;
      const previousError = encodeQuotaWaitMarker(1, firstHit);
      const seen: string[] = [];
      let caught: unknown;
      try {
        await implementConflict({
          api: flowConflictApi(),
          job: makeIssueJob({
            mode: "conflict",
            prNumber: 127,
            action: "push",
            trigger: { event: "push", sender: "alice" },
          }),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "opencode/primary",
          chain: FLOW_CHAIN,
          runnerSelection: "random-start",
          runnerRandom: () => 0.99,
          independentReview: FLOW_POLICY,
          provenance: await flowProvenance(),
          failedRunner: "claude-api",
          previousError,
          cooldownNowMs: () => PATH_NOW,
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner: flowConflictGit(),
          openCodeRunner: async (opts) => {
            seen.push(opts.runnerName ?? opts.model);
            return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
          },
          logger: () => undefined,
        });
      } catch (err) {
        caught = err;
      }
      expect(seen).toEqual(["claude-sub", "codex-sub", "claude-api"]);
      expect(isQuotaWaitError(caught)).toBe(true);
      expect(caught).toMatchObject({
        marker: encodeQuotaWaitMarker(2, firstHit),
        count: 2,
        firstHitAt: firstHit,
      });
      expect((caught as { budgetRemainingMs: number }).budgetRemainingMs).toBe(
        QUOTA_WAIT_BUDGET_MS - (PATH_NOW - firstHit)
      );
    });
  });
});

describeQuotaSkippedRunnerScenarios(
  "quota skipped-runner waits (memory store)",
  async () => {
    const store = new MemoryReviewJobStore();
    return store;
  },
  {
    setCarriedError: async (store, rowId, error) => {
      const row = (store as MemoryReviewJobStore).rows.find((candidate) => candidate.id === rowId);
      if (row) row.error = error;
    },
  }
);
