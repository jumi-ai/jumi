import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beginClaimedWorktree } from "../../src/claimed_worktree.ts";
import type { ServiceConfig } from "../../src/config.ts";
import { implementIssue } from "../../src/implement.ts";
import { INDEPENDENT_REVIEW_FALLBACK_LINE } from "../../src/independent_review_fallback.ts";
import { isModelRunLimitError, parseLimitWaitMarker, shiftElapsedTimestamps } from "../../src/model_run_limit.ts";
import { MemoryProvenanceStore } from "../../src/provenance.ts";
import { QUOTA_MESSAGE } from "../../src/quota.ts";
import { prepareQuotaRuntime } from "../../src/quota_ledger.ts";
import type { ReviewJobStore } from "../../src/review_jobs.ts";
import { RunnerCooldownStore } from "../../src/runner_cooldown.ts";
import type { NamedRunner } from "../../src/runners.ts";
import { processEngineTick } from "../../src/server.ts";
import {
  ingestQuotaReadings,
  MAX_QUOTA_PERCENT_WEEKLY_ENV,
  type QuotaAccount,
  type QuotaReading,
} from "../../src/subscription_quota.ts";
import { processWorkerTick } from "../../src/worker.ts";
import type { WorkerConfig } from "../../src/worker_config.ts";
import { makeIssueApi, makeReviewApi } from "../fakes/forge.ts";
import {
  emptyCiMethods,
  makeBranch,
  makeComment,
  makeConfig,
  makeFile,
  makeIssue,
  makeIssueJob,
  makeJob,
  makePR,
  makeRepo,
  makeWorkerConfig,
} from "../fixtures.ts";
import { frozenGit } from "./git.ts";
import { withDirs } from "./temp.ts";

const T0 = Date.UTC(2026, 1, 15, 12, 0, 0);
const HOUR = 60 * 60 * 1000;
const FIVE_DAYS = 5 * 24 * HOUR;
const CLAUDE_RETURN = T0 + HOUR;
const CODEX_RETURN = T0 + FIVE_DAYS;

const claudeSub: NamedRunner = {
  name: "claude-sub",
  type: "claude",
  model: "claude-opus-5",
  effort: "high",
};
const claudeApi: NamedRunner = {
  name: "claude-api",
  type: "claude",
  model: "claude-opus-5",
  effort: "high",
  auth: "api-key",
  authEnv: "JUMI_TEST_CLAUDE_SKIP_KEY",
};
const codexSub: NamedRunner = {
  name: "codex-sub",
  type: "codex",
  model: "gpt-6-sol",
  effort: "high",
};

const CHAIN = [claudeSub, claudeApi, codexSub];
const RUNNER_SPECS: Record<string, RunnerConfigLike> = {
  "claude-sub": { type: "claude", model: "claude-opus-5", effort: "high" },
  "claude-api": {
    type: "claude",
    model: "claude-opus-5",
    effort: "high",
    auth: "api-key",
    authEnv: "JUMI_TEST_CLAUDE_SKIP_KEY",
  },
  "codex-sub": { type: "codex", model: "gpt-6-sol", effort: "high" },
};
const INDEPENDENT_POLICY = {
  enabled: true as const,
  groups: {
    claude: [{ type: "claude", model: "claude-opus-5" }],
    codex: [{ type: "codex", model: "gpt-6-sol" }],
  },
};

interface RunnerConfigLike {
  type: string;
  model: string;
  effort?: string;
  auth?: string;
  authEnv?: string;
}

function weeklyReading(account: QuotaAccount, percent: number, resetAtMs: number, observedAtMs: number): QuotaReading {
  return { account, window: "weekly", percent, resetAtMs, observedAtMs };
}

function quotaConfig(overrides: Record<string, unknown> = {}) {
  return {
    chain: ["claude-sub", "claude-api", "codex-sub"],
    runners: RUNNER_SPECS,
    maxQuotaPercentWeekly: 80,
    maxApiKeyUsdPerMonth: 100,
    ...overrides,
  };
}

function issueWorkerApi() {
  const comments: string[] = [];
  const pulls: Array<{ title: string; body: string }> = [];
  const fake = makeIssueApi({
    getIssue: async () => makeIssue(),
    getRepo: async () => makeRepo(),
    getRepoFile: async () => ({ found: false as const }),
    listOpenPulls: async () => [],
    listIssueComments: async () => [],
    findStickyIssueComment: async () => undefined,
    createIssueComment: async (_owner, _repo, _index, body) => {
      comments.push(body);
      return makeComment({ body });
    },
    updateIssueComment: async (_owner, _repo, id, body) => {
      comments.push(body);
      return makeComment({ id, body });
    },
    createPullRequest: async (_owner, _repo, pull) => {
      pulls.push(pull);
      return makePR({ number: 3, title: pull.title, body: pull.body });
    },
    updatePullRequestBody: async (_owner, _repo, number, body) => makePR({ number, body }),
    ...emptyCiMethods(),
  });
  return { api: fake as never, comments, pulls };
}

function reviewEngineApi() {
  const reviews: Array<{ body?: string }> = [];
  const statuses: Array<{ state: string; description?: string }> = [];
  const api = makeReviewApi({
    getPR: async () => makePR({ number: 7, head: makeBranch({ ref: "feature", sha: "headsha" }) }),
    getPRFiles: async () => [makeFile()],
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
    listIssueComments: async () => [],
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
    createPullReview: async (_owner, _repo, _index, review) => {
      reviews.push(review);
      return { id: reviews.length };
    },
    createCommitStatus: async (_owner, _repo, _sha, status) => {
      statuses.push({ state: status.state, ...(status.description ? { description: status.description } : {}) });
      return status;
    },
    createIssueComment: async (_owner, _repo, _index, body) => makeComment({ body }),
    updateIssueComment: async (_owner, _repo, id, body) => makeComment({ id, body }),
  });
  return { api: api as never, reviews, statuses };
}

async function claudeWrittenProvenance(): Promise<MemoryProvenanceStore> {
  const provenance = new MemoryProvenanceStore();
  await provenance.confirmPublication({
    forge: "gitea",
    owner: "kirmanak",
    repo: "demo",
    prNumber: 7,
    branch: "feature",
    headSha: "headsha",
    contributors: [{ type: "claude", model: "claude-opus-5", effort: "high" }],
    publisher: { type: "claude", model: "claude-opus-5", effort: "high" },
    jobId: 1,
    jobKey: "implement:kirmanak/demo#12",
    delivery: "delivery-1",
    jobKind: "implement",
  });
  return provenance;
}

function implementGitRunner() {
  return async (args: string[]) => {
    const gitArgs = [...args];
    while (gitArgs[0] === "-c") gitArgs.splice(0, 2);
    if (gitArgs[0] === "rev-parse") return "abc123";
    if (gitArgs[0] === "status") return " M src/demo.ts";
    return "";
  };
}

interface QuotaSkippedRunnerHooks {
  setCarriedError: (store: ReviewJobStore, rowId: number, error: string) => Promise<void>;
}

/**
 * Production-path acceptance cases for the noon example, parameterized over
 * the ledger store so the memory suite and the Postgres suite run the same
 * assertions (as `describeQuotaRecoveryScenarios` does for quota recovery).
 */
export function describeQuotaSkippedRunnerScenarios(
  name: string,
  makeStore: () => Promise<ReviewJobStore>,
  hooks: QuotaSkippedRunnerHooks
): void {
  describe(name, () => {
    test("beginClaimedWorktree parks on the skipped runner's 13:00 return, then starts Claude at the deadline", async () => {
      const store = await makeStore();
      await store.recordRunnerQuotaReading?.(weeklyReading("claude", 80, CLAUDE_RETURN, T0));
      const cooldowns = new RunnerCooldownStore();
      cooldowns.recordCredit("claude-api", { nowMs: T0 });
      let now = T0 + HOUR / 2;
      const runtimeFor = async () =>
        prepareQuotaRuntime({
          store,
          config: { maxQuotaPercentWeekly: 80, maxApiKeyUsdPerMonth: 100 },
          now: () => now,
          log: () => {},
        });
      const called: string[] = [];
      await withDirs(async (home, workdir) => {
        const runtime = await runtimeFor();
        const engine = async (runOpts: { runnerName?: string }) => {
          called.push(runOpts.runnerName ?? "");
          if (runOpts.runnerName === "codex-sub") {
            await ingestQuotaReadings(runtime, [weeklyReading("codex", 90, CODEX_RETURN, now)]);
            return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
          }
          return { status: "ok" as const, exitCode: 0 };
        };
        const first = await beginClaimedWorktree({
          job: { owner: "kirmanak", repo: "demo", issueNumber: 12, issueUpdatedAt: "2026-05-23T00:00:00Z" },
          home,
          workdir,
          fallbackEngine: engine,
          chain: CHAIN,
          runnerCooldowns: cooldowns,
          cooldownNowMs: () => now,
          quotaRuntime: runtime,
          useClaim: false,
        });
        if ("status" in first) throw new Error(`unexpected early result ${first.status}`);
        let thrown: unknown;
        try {
          await first.engine({ model: codexSub.model, type: "codex", workdir: first.worktree });
        } catch (err) {
          thrown = err;
        }
        expect(called).toEqual(["codex-sub"]);
        expect(isModelRunLimitError(thrown)).toBe(true);
        expect(thrown).toMatchObject({
          limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
          limit: 80,
          dueAtMs: CLAUDE_RETURN,
        });

        now = CLAUDE_RETURN;
        const retryRuntime = await runtimeFor();
        const second = await beginClaimedWorktree({
          job: { owner: "kirmanak", repo: "demo", issueNumber: 12, issueUpdatedAt: "2026-05-23T00:00:00Z" },
          home,
          workdir,
          fallbackEngine: async (runOpts) => {
            called.push(runOpts.runnerName ?? "");
            return { status: "ok" as const, exitCode: 0 };
          },
          chain: CHAIN,
          runnerCooldowns: cooldowns,
          cooldownNowMs: () => now,
          quotaRuntime: retryRuntime,
          useClaim: false,
        });
        if ("status" in second) throw new Error(`unexpected early result ${second.status}`);
        expect(second.effectiveChain?.map((runner) => runner.name)).toEqual(["claude-sub"]);
        expect((await second.engine({ model: claudeSub.model, type: "claude", workdir: second.worktree })).status).toBe(
          "ok"
        );
        expect(called).toEqual(["codex-sub", "claude-sub"]);
      });
    });

    test("worker implementation parks at 13:00 with attempt and carried marker, waits out the deadline, then runs Claude", async () => {
      const store = await makeStore();
      await store.recordRunnerQuotaReading?.(weeklyReading("claude", 80, CLAUDE_RETURN, T0));
      await store.enqueueIssue(makeIssueJob());
      const previousWait = `quota-wait:2:${T0 - 60_000}`;
      await hooks.setCarriedError(store, 1, previousWait);
      const cooldowns = new RunnerCooldownStore();
      cooldowns.recordCredit("claude-api", { nowMs: T0 });
      const { api, pulls } = issueWorkerApi();
      const called: string[] = [];
      const tick = async (at: number) => {
        await withDirs(async (home, workdir) => {
          await processWorkerTick(
            store,
            makeWorkerConfig({
              ...quotaConfig(),
              home,
              workdir,
            } as Partial<WorkerConfig> & Record<string, unknown>),
            api,
            `worker-${at}`,
            {
              now: () => at,
              runnerCooldowns: cooldowns,
              cooldownNowMs: () => at,
              implement: async (opts) =>
                implementIssue({
                  ...opts,
                  heartbeatIntervalMs: 0,
                  gitRunner: implementGitRunner(),
                  engine: async (runOpts) => {
                    called.push(runOpts.runnerName ?? "");
                    if (runOpts.runnerName === "codex-sub") {
                      await store.recordRunnerQuotaReading?.(weeklyReading("codex", 90, CODEX_RETURN, at));
                      return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
                    }
                    return { status: "ok" as const, exitCode: 0 };
                  },
                }),
            },
            () => {}
          );
        });
      };
      await tick(T0 + HOUR / 2);
      let row = (await store.get(1))!;
      expect(called).toEqual(["codex-sub"]);
      expect(row.state).toBe("queued");
      expect(row.attempt).toBe(0);
      expect(row.leasedUntil).toBe(CLAUDE_RETURN);
      expect(parseLimitWaitMarker(row.error)).toMatchObject({
        limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
        dueAtMs: CLAUDE_RETURN,
        carriedError: previousWait,
      });

      const beforeDeadline = await withDirs(async (home, workdir) => {
        return processWorkerTick(
          store,
          makeWorkerConfig({ ...quotaConfig(), home, workdir } as never),
          api,
          "worker-before",
          {
            now: () => CLAUDE_RETURN - 1,
            runnerCooldowns: cooldowns,
            cooldownNowMs: () => CLAUDE_RETURN - 1,
            implement: async () => {
              throw new Error("must not start before the deadline");
            },
          },
          () => {}
        );
      });
      expect(beforeDeadline).toBe("idle");
      expect(called).toEqual(["codex-sub"]);

      await tick(CLAUDE_RETURN);
      row = (await store.get(1))!;
      expect(called).toEqual(["codex-sub", "claude-sub"]);
      expect(row.state).toBe("succeeded");
      expect(row.attempt).toBe(0);
      expect(pulls).toHaveLength(1);
      expect(pulls[0]?.body).toContain("_Jumi · claude · claude-opus-5 (high)_");
    });

    test("worker implementation blocked before its first start waits for 13:00 without starting a model", async () => {
      const store = await makeStore();
      await store.recordRunnerQuotaReading?.(weeklyReading("claude", 80, CLAUDE_RETURN, T0));
      await store.recordRunnerQuotaReading?.(weeklyReading("codex", 90, CODEX_RETURN, T0));
      await store.enqueueIssue(makeIssueJob());
      const cooldowns = new RunnerCooldownStore();
      cooldowns.recordCredit("claude-api", { nowMs: T0 });
      const { api } = issueWorkerApi();
      const called: string[] = [];
      const tick = (at: number) =>
        withDirs(async (home, workdir) => {
          await processWorkerTick(
            store,
            makeWorkerConfig({ ...quotaConfig(), home, workdir } as never),
            api,
            `worker-${at}`,
            {
              now: () => at,
              runnerCooldowns: cooldowns,
              cooldownNowMs: () => at,
              implement: async (opts) =>
                implementIssue({
                  ...opts,
                  heartbeatIntervalMs: 0,
                  gitRunner: implementGitRunner(),
                  engine: async (runOpts) => {
                    called.push(runOpts.runnerName ?? "");
                    return { status: "ok" as const, exitCode: 0 };
                  },
                }),
            },
            () => {}
          );
        });
      await tick(T0 + HOUR / 2);
      let row = (await store.get(1))!;
      expect(called).toEqual([]);
      expect(row.state).toBe("queued");
      expect(row.attempt).toBe(0);
      expect(row.leasedUntil).toBe(CLAUDE_RETURN);
      expect(parseLimitWaitMarker(row.error)).toMatchObject({
        limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
        dueAtMs: CLAUDE_RETURN,
      });

      await tick(CLAUDE_RETURN);
      row = (await store.get(1))!;
      expect(called).toEqual(["claude-sub"]);
      expect(row.state).toBe("succeeded");
      expect(row.attempt).toBe(0);
    });

    test("worker implementation dispatches onto Claude at the next poll when Claude returns before Codex fails", async () => {
      const store = await makeStore();
      await store.recordRunnerQuotaReading?.(weeklyReading("claude", 80, CLAUDE_RETURN, T0));
      await store.enqueueIssue(makeIssueJob());
      const previousWait = `quota-wait:2:${T0 - 60_000}`;
      await hooks.setCarriedError(store, 1, previousWait);
      const cooldowns = new RunnerCooldownStore();
      cooldowns.recordCredit("claude-api", { nowMs: T0 });
      const { api } = issueWorkerApi();
      const called: string[] = [];
      const tick = (at: number) =>
        withDirs(async (home, workdir) =>
          processWorkerTick(
            store,
            makeWorkerConfig({ ...quotaConfig(), home, workdir } as never),
            api,
            `worker-${at}`,
            {
              now: () => at,
              runnerCooldowns: cooldowns,
              cooldownNowMs: () => at,
              implement: async (opts) =>
                implementIssue({
                  ...opts,
                  heartbeatIntervalMs: 0,
                  gitRunner: implementGitRunner(),
                  engine: async (runOpts) => {
                    called.push(runOpts.runnerName ?? "");
                    if (runOpts.runnerName === "codex-sub") {
                      await store.recordRunnerQuotaReading?.(weeklyReading("claude", 70, CLAUDE_RETURN, at));
                      await store.recordRunnerQuotaReading?.(weeklyReading("codex", 90, CODEX_RETURN, at));
                      return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
                    }
                    return { status: "ok" as const, exitCode: 0 };
                  },
                }),
            },
            () => {}
          )
        );
      await tick(T0 + HOUR / 2);
      let row = (await store.get(1))!;
      expect(called).toEqual(["codex-sub"]);
      expect(row.state).toBe("queued");
      expect(row.attempt).toBe(0);
      expect(row.leasedUntil).toBe(T0 + HOUR / 2 + 1);
      expect(parseLimitWaitMarker(row.error)).toMatchObject({
        dueAtMs: T0 + HOUR / 2 + 1,
        carriedError: previousWait,
      });

      expect(await tick(T0 + HOUR / 2)).toBe("idle");
      expect(called).toEqual(["codex-sub"]);

      await tick(T0 + HOUR / 2 + 1);
      row = (await store.get(1))!;
      expect(called).toEqual(["codex-sub", "claude-sub"]);
      expect(row.state).toBe("succeeded");
      expect(row.attempt).toBe(0);
    });

    test("worker implementation rechecks an extended API-key cooldown and stays parked until the next deadline", async () => {
      const store = await makeStore();
      await store.recordRunnerQuotaReading?.(weeklyReading("claude", 80, CLAUDE_RETURN, T0));
      await store.recordRunnerQuotaReading?.(weeklyReading("codex", 90, CODEX_RETURN, T0));
      await store.enqueueIssue(makeIssueJob());
      const previousWait = `quota-wait:2:${T0 - 60_000}`;
      await hooks.setCarriedError(store, 1, previousWait);
      const cooldowns = new RunnerCooldownStore();
      cooldowns.recordQuota("claude-api", { retryAfterMs: 15 * 60 * 1000, nowMs: T0 + HOUR / 2 });
      const { api } = issueWorkerApi();
      const called: string[] = [];
      const tick = (at: number) =>
        withDirs(async (home, workdir) => {
          await processWorkerTick(
            store,
            makeWorkerConfig({ ...quotaConfig(), home, workdir } as never),
            api,
            `worker-${at}`,
            {
              now: () => at,
              runnerCooldowns: cooldowns,
              cooldownNowMs: () => at,
              implement: async (opts) =>
                implementIssue({
                  ...opts,
                  heartbeatIntervalMs: 0,
                  gitRunner: implementGitRunner(),
                  engine: async (runOpts) => {
                    called.push(runOpts.runnerName ?? "");
                    return { status: "ok" as const, exitCode: 0 };
                  },
                }),
            },
            () => {}
          );
        });
      await tick(T0 + HOUR / 2);
      let row = (await store.get(1))!;
      expect(called).toEqual([]);
      expect(row.state).toBe("queued");
      expect(row.attempt).toBe(0);
      expect(row.leasedUntil).toBe(T0 + 45 * 60 * 1000);
      expect(parseLimitWaitMarker(row.error)).toMatchObject({
        dueAtMs: T0 + 45 * 60 * 1000,
        carriedError: previousWait,
      });

      cooldowns.recordQuota("claude-api", { retryAfterMs: 25 * 60 * 1000, nowMs: T0 + HOUR / 2 });
      await tick(T0 + 45 * 60 * 1000);
      row = (await store.get(1))!;
      expect(called).toEqual([]);
      expect(row.state).toBe("queued");
      expect(row.attempt).toBe(0);
      expect(row.leasedUntil).toBe(T0 + 55 * 60 * 1000);
      expect(parseLimitWaitMarker(row.error)).toMatchObject({
        dueAtMs: T0 + 55 * 60 * 1000,
        carriedError: shiftElapsedTimestamps(previousWait, 15 * 60 * 1000),
      });

      await tick(T0 + 55 * 60 * 1000);
      row = (await store.get(1))!;
      expect(called).toEqual(["claude-api"]);
      expect(row.state).toBe("succeeded");
      expect(row.attempt).toBe(0);
    });

    test("review parks at 13:00 with attempt and carried marker, waits out the deadline, then falls back to Claude with the disclosure", async () => {
      const store = await makeStore();
      await store.recordRunnerQuotaReading?.(weeklyReading("claude", 80, CLAUDE_RETURN, T0));
      await store.enqueue(makeJob());
      const previousWait = `quota-wait:2:${T0 - 60_000}`;
      await hooks.setCarriedError(store, 1, previousWait);
      const cooldowns = new RunnerCooldownStore();
      cooldowns.recordCredit("claude-api", { nowMs: T0 });
      const provenance = await claudeWrittenProvenance();
      const { api, reviews } = reviewEngineApi();
      const called: string[] = [];
      const tick = (at: number) =>
        withDirs(async (home, workdir) => {
          await processEngineTick(
            store,
            makeConfig({
              ...quotaConfig({ independentReview: INDEPENDENT_POLICY }),
              home,
              workdir,
              opencodeWellKnownUrl: "disabled",
            } as Partial<ServiceConfig> & Record<string, unknown>),
            api,
            `engine-${at}`,
            {
              now: () => at,
              cooldownNowMs: () => at,
              runnerCooldowns: cooldowns,
              provenance,
              gitRunner: frozenGit("headsha"),
              workspacePreparer: async () => undefined,
              verdictContract: "legacy" as const,
              openCodeRunner: async (runOpts) => {
                called.push(runOpts.runnerName ?? "");
                if (runOpts.runnerName === "codex-sub") {
                  await store.recordRunnerQuotaReading?.(weeklyReading("codex", 90, CODEX_RETURN, at));
                  return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
                }
                await writeFile(join(runOpts.workdir, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
                return { status: "ok" as const, exitCode: 0 };
              },
            },
            () => {}
          );
        });
      await tick(T0 + HOUR / 2);
      let row = (await store.get(1))!;
      expect(called).toEqual(["codex-sub"]);
      expect(row.state).toBe("queued");
      expect(row.attempt).toBe(0);
      expect(row.leasedUntil).toBe(CLAUDE_RETURN);
      expect(parseLimitWaitMarker(row.error)).toMatchObject({
        limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
        dueAtMs: CLAUDE_RETURN,
        carriedError: previousWait,
      });

      const beforeDeadline = await withDirs(async (home, workdir) => {
        return processEngineTick(
          store,
          makeConfig({
            ...quotaConfig({ independentReview: INDEPENDENT_POLICY }),
            home,
            workdir,
            opencodeWellKnownUrl: "disabled",
          } as never),
          api,
          "engine-before",
          {
            now: () => CLAUDE_RETURN - 1,
            cooldownNowMs: () => CLAUDE_RETURN - 1,
            runnerCooldowns: cooldowns,
            provenance,
            gitRunner: frozenGit("headsha"),
            workspacePreparer: async () => undefined,
            verdictContract: "legacy" as const,
            openCodeRunner: async () => {
              throw new Error("must not start before the deadline");
            },
          },
          () => {}
        );
      });
      expect(beforeDeadline).toBe("idle");
      expect(called).toEqual(["codex-sub"]);

      await tick(CLAUDE_RETURN);
      row = (await store.get(1))!;
      expect(called).toEqual(["codex-sub", "claude-sub"]);
      expect(row.state).toBe("succeeded");
      expect(row.attempt).toBe(0);
      const published = reviews.map((review) => review.body ?? "").join("\n");
      expect(published).toContain(INDEPENDENT_REVIEW_FALLBACK_LINE);
    });
  });
}
