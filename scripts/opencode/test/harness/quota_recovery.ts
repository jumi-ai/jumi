import { describe, expect, test } from "bun:test";
import { MAX_API_KEY_USD_PER_MONTH_ENV } from "../../src/api_key_spend.ts";
import { withEngineChain } from "../../src/fallback.ts";
import {
  bindActiveModelRunLease,
  MAX_MODEL_RUNS_PER_24H_ENV,
  parseLimitWaitMarker,
  runWithModelRunRecorder,
} from "../../src/model_run_limit.ts";
import { prepareQuotaRuntime } from "../../src/quota_ledger.ts";
import type { ReviewJobStore } from "../../src/review_jobs.ts";
import type { NamedRunner } from "../../src/runners.ts";
import {
  ingestQuotaReadings,
  MAX_QUOTA_PERCENT_WEEKLY_ENV,
  type QuotaAccount,
  type QuotaReading,
} from "../../src/subscription_quota.ts";
import { processWorkerTick } from "../../src/worker.ts";
import { makeIssueApi } from "../fakes/forge.ts";
import { makeIssueJob, makeWorkerConfig } from "../fixtures.ts";
import { withWorkspace } from "./temp.ts";

const T0 = Date.UTC(2026, 1, 15, 12, 0, 0);
const NEXT_MONTH = Date.UTC(2026, 2, 1, 0, 0, 0);
const SUB_RESET_BEFORE_MONTH = Date.UTC(2026, 1, 20, 12, 0, 0);
const SUB_RESET_AFTER_MONTH = Date.UTC(2026, 2, 10, 12, 0, 0);
const CAP = 100;

const claudeSub: NamedRunner = { name: "claude-sub", type: "claude", model: "claude-opus-5", effort: "high" };
const codexSub: NamedRunner = { name: "codex-sub", type: "codex", model: "gpt-6-sol", effort: "high" };
const claudeApi: NamedRunner = {
  name: "claude-api",
  type: "claude",
  model: "claude-opus-5",
  effort: "high",
  auth: "api-key",
  authEnv: "MY_KEY",
};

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

function weeklyReading(account: QuotaAccount, percent: number, resetAtMs: number, observedAtMs: number): QuotaReading {
  return { account, window: "weekly", percent, resetAtMs, observedAtMs };
}

async function seedSubscriptionsResting(store: ReviewJobStore, resetAtMs: number): Promise<void> {
  await store.recordRunnerQuotaReading?.(weeklyReading("claude", 80, resetAtMs, T0));
  await store.recordRunnerQuotaReading?.(weeklyReading("codex", 80, resetAtMs, T0));
}

/** Reported spend in $10 runs, so the next API-key run's assumed cost is $10. */
async function seedReportedSpend(store: ReviewJobStore, runs: number): Promise<void> {
  for (let i = 0; i < runs; i++) {
    const admitted = await store.admitModelRun({
      jobId: null,
      jobKey: `seed-${i}`,
      kind: "implement",
      limit: null,
      apiKey: true,
      usdCap: CAP,
      now: new Date(T0 + i * 1_000),
    });
    expect(admitted.admitted).toBe(true);
    await store.recordModelRunCost({
      runId: admitted.runId ?? 0,
      totalCostUsd: 10,
      sessionId: `seed-session-${i}`,
      now: new Date(T0 + i * 1_000 + 100),
    });
  }
}

/** One in-flight API-key run (assumed $10) that reports `costUsd` when released. */
function gatedApiRun(store: ReviewJobStore, costUsd: number, sessionId: string) {
  let started!: () => void;
  let release!: () => void;
  const startedGate = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const promise = runWithModelRunRecorder({ usdCap: CAP, now: () => T0 }, async () => {
    bindActiveModelRunLease({ jobId: null, jobKey: "gated-cost", kind: "implement", store });
    const chain = withEngineChain(
      async () => {
        started();
        await gate;
        return { status: "ok" as const, exitCode: 0, costUsd, sessionId };
      },
      { chain: [claudeApi], selection: "ordered" }
    );
    return chain({ model: claudeApi.model, type: "claude", workdir: "/w" });
  });
  return { startedGate, release: () => release(), promise };
}

/** One in-flight API-key run whose child never starts, so its assumed cost is released on failure. */
function releasedApiRun(store: ReviewJobStore) {
  let started!: () => void;
  let release!: () => void;
  const startedGate = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const promise = runWithModelRunRecorder({ usdCap: CAP, now: () => T0 }, async () => {
    bindActiveModelRunLease({ jobId: null, jobKey: "released-cost", kind: "implement", store });
    const chain = withEngineChain(
      async () => {
        started();
        await gate;
        throw new Error("child never started");
      },
      { chain: [claudeApi], selection: "ordered" }
    );
    await chain({ model: claudeApi.model, type: "claude", workdir: "/w" }).catch(() => undefined);
  });
  return { startedGate, release: () => release(), promise };
}

interface TickCapture {
  calls: string[];
  onRefused?: (err: unknown) => Promise<void>;
}

let tickCounter = 0;

async function tickWaiter(
  store: ReviewJobStore,
  home: string,
  nowMs: number,
  chain: NamedRunner[],
  capture: TickCapture,
  configOverrides: Record<string, unknown> = {}
): Promise<string> {
  tickCounter++;
  return processWorkerTick(
    store,
    makeWorkerConfig({
      home,
      maxApiKeyUsdPerMonth: CAP,
      maxQuotaPercentWeekly: 80,
      ...configOverrides,
    } as Parameters<typeof makeWorkerConfig>[0]),
    workerApi(),
    `worker-${tickCounter}`,
    {
      now: () => nowMs,
      implement: async (opts) => {
        const engine = withEngineChain(
          async (runOpts) => {
            capture.calls.push(runOpts.runnerName ?? "");
            return { status: "ok" as const, exitCode: 0 };
          },
          {
            chain,
            selection: "ordered",
            ...(opts.runnerCooldowns ? { runnerCooldowns: opts.runnerCooldowns } : {}),
            ...(opts.quotaRuntime ? { quotaRuntime: opts.quotaRuntime } : {}),
          }
        );
        try {
          await engine({ model: chain[0]?.model ?? "claude-opus-5", type: chain[0]?.type ?? "claude", workdir: home });
        } catch (err) {
          if (capture.onRefused) await capture.onRefused(err);
          throw err;
        }
        return { status: "skipped" as const, reason: "done" };
      },
    },
    () => {}
  );
}

async function ingestEndingReading(store: ReviewJobStore, account: QuotaAccount, resetAtMs: number, nowMs: number) {
  const runtime = await prepareQuotaRuntime({
    store,
    config: { maxQuotaPercentWeekly: 80, maxApiKeyUsdPerMonth: CAP },
    now: () => nowMs,
    log: () => {},
  });
  await ingestQuotaReadings(runtime, [weeklyReading(account, 70, resetAtMs, nowMs)]);
}

export interface QuotaRecoveryStoreHooks {
  setCarriedError?: (store: ReviewJobStore, rowId: number, error: string) => Promise<void>;
}

export function describeQuotaRecoveryScenarios(
  name: string,
  makeStore: () => Promise<ReviewJobStore>,
  hooks: QuotaRecoveryStoreHooks = {}
): void {
  describe(name, () => {
    test("spend recovery after parking wakes a subscription-parked job onto the API key", async () => {
      await withWorkspace(async (home) => {
        const store = await makeStore();
        await seedSubscriptionsResting(store, SUB_RESET_BEFORE_MONTH);
        await seedReportedSpend(store, 9);
        const gated = gatedApiRun(store, 4, "gated-session");
        await gated.startedGate;
        expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(100);
        await store.enqueueIssue(makeIssueJob());
        const capture: TickCapture = { calls: [] };
        await tickWaiter(store, home, T0 + 1_000, [claudeSub, codexSub, claudeApi], capture);
        const parked = (await store.get(1))!;
        expect(capture.calls).toEqual([]);
        expect(parked.state).toBe("queued");
        expect(parked.attempt).toBe(0);
        expect(parked.leasedUntil).toBe(SUB_RESET_BEFORE_MONTH);
        expect(parseLimitWaitMarker(parked.error)?.limitName).toBe(MAX_QUOTA_PERCENT_WEEKLY_ENV);

        gated.release();
        expect((await gated.promise).status).toBe("ok");
        expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(94);
        expect((await store.get(1))?.leasedUntil).toBe(T0);

        await tickWaiter(store, home, T0 + 2_000, [claudeSub, codexSub, claudeApi], capture);
        expect(capture.calls).toEqual(["claude-api"]);
        const done = (await store.get(1))!;
        expect(done.state).toBe("skipped");
        expect(done.attempt).toBe(0);
      });
    });

    test("a released estimate that brings spend under the cap wakes a subscription-parked job", async () => {
      await withWorkspace(async (home) => {
        const store = await makeStore();
        await seedSubscriptionsResting(store, SUB_RESET_BEFORE_MONTH);
        await seedReportedSpend(store, 9);
        const released = releasedApiRun(store);
        await released.startedGate;
        expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(100);
        await store.enqueueIssue(makeIssueJob());
        const capture: TickCapture = { calls: [] };
        await tickWaiter(store, home, T0 + 1_000, [claudeSub, codexSub, claudeApi], capture);
        expect((await store.get(1))?.leasedUntil).toBe(SUB_RESET_BEFORE_MONTH);

        released.release();
        await released.promise;
        expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(90);
        expect((await store.get(1))?.leasedUntil).toBe(T0);

        await tickWaiter(store, home, T0 + 2_000, [claudeSub, codexSub, claudeApi], capture);
        expect(capture.calls).toEqual(["claude-api"]);
        expect((await store.get(1))?.state).toBe("skipped");
        expect((await store.get(1))?.attempt).toBe(0);
      });
    });

    test("spend recovery between refusal and parking still parks due (full chain and API-key only)", async () => {
      for (const chain of [[claudeSub, codexSub, claudeApi], [claudeApi]] as const) {
        await withWorkspace(async (home) => {
          const store = await makeStore();
          if (chain.length > 1) await seedSubscriptionsResting(store, SUB_RESET_BEFORE_MONTH);
          await seedReportedSpend(store, 9);
          const gated = gatedApiRun(store, 4, "gated-session");
          await gated.startedGate;
          await store.enqueueIssue(makeIssueJob());
          const capture: TickCapture = {
            calls: [],
            onRefused: async () => {
              gated.release();
              await gated.promise;
            },
          };
          await tickWaiter(store, home, T0 + 1_000, [...chain], capture);
          const parked = (await store.get(1))!;
          expect(capture.calls).toEqual([]);
          expect(parked.state).toBe("queued");
          expect(parked.attempt).toBe(0);
          // The recovery landed while this job was being parked: due now, not
          // at the subscription reset or the next month.
          expect(parked.leasedUntil).toBe(T0 + 1_000);

          await tickWaiter(store, home, T0 + 2_000, [...chain], capture);
          expect(capture.calls).toEqual(["claude-api"]);
          expect((await store.get(1))?.state).toBe("skipped");
          expect((await store.get(1))?.attempt).toBe(0);
        });
      }
    });

    test("subscription recovery wakes a spend-parked job, just after and just before parking", async () => {
      for (const timing of ["after", "before"] as const) {
        await withWorkspace(async (home) => {
          const store = await makeStore();
          await seedSubscriptionsResting(store, SUB_RESET_AFTER_MONTH);
          await seedReportedSpend(store, 9);
          const admitted = await store.admitModelRun({
            jobId: null,
            jobKey: "at-cap",
            kind: "implement",
            limit: null,
            apiKey: true,
            usdCap: CAP,
            now: new Date(T0 + 500),
          });
          expect(admitted.admitted).toBe(true);
          expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(100);
          await store.enqueueIssue(makeIssueJob());
          const capture: TickCapture = { calls: [] };
          if (timing === "before") {
            capture.onRefused = async () => {
              await ingestEndingReading(store, "claude", SUB_RESET_AFTER_MONTH, T0 + 5_000);
            };
          }
          await tickWaiter(store, home, T0 + 1_000, [claudeSub, codexSub, claudeApi], capture);
          const parked = (await store.get(1))!;
          expect(capture.calls).toEqual([]);
          expect(parked.state).toBe("queued");
          expect(parked.attempt).toBe(0);
          expect(parseLimitWaitMarker(parked.error)?.limitName).toBe(MAX_API_KEY_USD_PER_MONTH_ENV);
          if (timing === "after") {
            expect(parked.leasedUntil).toBe(NEXT_MONTH);
            await ingestEndingReading(store, "claude", SUB_RESET_AFTER_MONTH, T0 + 5_000);
            expect((await store.get(1))?.leasedUntil).toBe(T0 + 5_000);
          } else {
            expect(parked.leasedUntil).toBe(T0 + 1_000);
          }

          await tickWaiter(store, home, T0 + 6_000, [claudeSub, codexSub, claudeApi], capture);
          expect(capture.calls).toEqual(["claude-sub"]);
          expect((await store.get(1))?.state).toBe("skipped");
          expect((await store.get(1))?.attempt).toBe(0);
        });
      }
    });

    test("a report that stays at the cap wakes nothing before the deadline and runs at it", async () => {
      await withWorkspace(async (home) => {
        const store = await makeStore();
        await seedSubscriptionsResting(store, SUB_RESET_BEFORE_MONTH);
        await seedReportedSpend(store, 9);
        const gated = gatedApiRun(store, 10, "gated-session");
        await gated.startedGate;
        await store.enqueueIssue(makeIssueJob());
        const capture: TickCapture = { calls: [] };
        await tickWaiter(store, home, T0 + 1_000, [claudeSub, codexSub, claudeApi], capture);
        expect((await store.get(1))?.leasedUntil).toBe(SUB_RESET_BEFORE_MONTH);

        gated.release();
        expect((await gated.promise).status).toBe("ok");
        expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(100);
        expect((await store.get(1))?.leasedUntil).toBe(SUB_RESET_BEFORE_MONTH);

        expect(
          await tickWaiter(store, home, SUB_RESET_BEFORE_MONTH - 1, [claudeSub, codexSub, claudeApi], capture)
        ).toBe("idle");
        expect(capture.calls).toEqual([]);
        await tickWaiter(store, home, SUB_RESET_BEFORE_MONTH, [claudeSub, codexSub, claudeApi], capture);
        expect(capture.calls).toEqual(["claude-sub"]);
        expect((await store.get(1))?.state).toBe("skipped");
      });
    });

    test("a woken job with no usable runner re-parks once, keeping attempt and carried error, and stays parked", async () => {
      await withWorkspace(async (home) => {
        const store = await makeStore();
        await seedSubscriptionsResting(store, SUB_RESET_BEFORE_MONTH);
        await seedReportedSpend(store, 5);
        await store.enqueueIssue(makeIssueJob());
        await hooks.setCarriedError?.(store, 1, "previous-boom");
        const capture: TickCapture = { calls: [] };
        await tickWaiter(store, home, T0 + 1_000, [codexSub], capture);
        let row = (await store.get(1))!;
        expect(row.leasedUntil).toBe(SUB_RESET_BEFORE_MONTH);
        expect(parseLimitWaitMarker(row.error)?.carriedError).toBe("previous-boom");
        expect(row.attempt).toBe(0);

        // Claude recovers; this job's chain is Codex-only, so the wake finds
        // no usable runner and the job parks again without spending anything.
        await ingestEndingReading(store, "claude", SUB_RESET_BEFORE_MONTH, T0 + 5_000);
        expect((await store.get(1))?.leasedUntil).toBe(T0 + 5_000);
        await tickWaiter(store, home, T0 + 6_000, [codexSub], capture);
        row = (await store.get(1))!;
        expect(capture.calls).toEqual([]);
        expect(row.state).toBe("queued");
        expect(row.attempt).toBe(0);
        expect(row.leasedUntil).toBe(SUB_RESET_BEFORE_MONTH);
        expect(parseLimitWaitMarker(row.error)?.carriedError).toBe("previous-boom");

        // Further polls do not restart it...
        expect(await tickWaiter(store, home, T0 + 7_000, [codexSub], capture)).toBe("idle");

        // ...and neither does a further cost that stays under the cap.
        await runWithModelRunRecorder({ usdCap: CAP, now: () => T0 + 8_000 }, async () => {
          bindActiveModelRunLease({ jobId: null, jobKey: "later-cost", kind: "implement", store });
          const chain = withEngineChain(
            async () => ({ status: "ok" as const, exitCode: 0, costUsd: 5, sessionId: "later-session" }),
            { chain: [claudeApi], selection: "ordered" }
          );
          await chain({ model: claudeApi.model, type: "claude", workdir: "/w" });
        });
        expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBeLessThan(CAP);
        expect((await store.get(1))?.leasedUntil).toBe(SUB_RESET_BEFORE_MONTH);
        expect(await tickWaiter(store, home, T0 + 9_000, [codexSub], capture)).toBe("idle");
        expect(capture.calls).toEqual([]);
        expect((await store.get(1))?.attempt).toBe(0);
      });
    });

    test("a 24-hour model-run wait keeps its deadline through both kinds of recovery", async () => {
      await withWorkspace(async (home) => {
        const store = await makeStore();
        await seedReportedSpend(store, 9);
        const gated = gatedApiRun(store, 4, "gated-session");
        await gated.startedGate;
        await store.enqueueIssue(makeIssueJob());
        const capture: TickCapture = { calls: [] };
        // Nine seed runs plus the gated run fill a limit of ten in the window.
        await tickWaiter(store, home, T0 + 1_000, [claudeSub], capture, { maxModelRunsPer24h: 10 });
        let row = (await store.get(1))!;
        const dueAtMs = T0 + 24 * 60 * 60 * 1000;
        expect(capture.calls).toEqual([]);
        expect(row.attempt).toBe(0);
        expect(row.leasedUntil).toBe(dueAtMs);
        expect(parseLimitWaitMarker(row.error)?.limitName).toBe(MAX_MODEL_RUNS_PER_24H_ENV);

        // Spend recovery...
        gated.release();
        await gated.promise;
        expect((await store.get(1))?.leasedUntil).toBe(dueAtMs);

        // ...and a subscription rest ending both keep the 24-hour deadline.
        await store.recordRunnerQuotaReading?.(weeklyReading("claude", 80, SUB_RESET_AFTER_MONTH, T0 + 2_000));
        await ingestEndingReading(store, "claude", SUB_RESET_AFTER_MONTH, T0 + 6_000);
        row = (await store.get(1))!;
        expect(row.leasedUntil).toBe(dueAtMs);
        expect(row.attempt).toBe(0);

        expect(await tickWaiter(store, home, dueAtMs - 1, [claudeSub], capture, { maxModelRunsPer24h: 10 })).toBe(
          "idle"
        );
        expect(capture.calls).toEqual([]);
        await tickWaiter(store, home, dueAtMs, [claudeSub], capture, { maxModelRunsPer24h: 10 });
        expect(capture.calls).toEqual(["claude-sub"]);
        expect((await store.get(1))?.state).toBe("skipped");
      });
    });
  });
}
