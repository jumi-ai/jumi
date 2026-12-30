import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { buildBoardGroups } from "../src/board.ts";
import { loadConfig } from "../src/config.ts";
import { withEngineChain } from "../src/fallback.ts";
import { maybeRunCiRefreshBeforeWorker } from "../src/followup_ci_refresh.ts";
import {
  beforeModelRun,
  bindActiveModelRunLease,
  encodeLimitWaitMarker,
  isModelRunLimitRecordError,
  MAX_MODEL_RUNS_PER_24H_ENV,
  MODEL_RUN_WINDOW_MS,
  ModelRunLimitWaitError,
  parseLimitWaitMarker,
  renderModelRunMetrics,
  resolveModelRunLimit,
  resumeLimitWaitError,
  runWithModelRunRecorder,
  setActiveModelAdmittedCallback,
  shiftElapsedTimestamps,
  withModelRunAdmission,
} from "../src/model_run_limit.ts";
import { bindActiveIssueWork } from "../src/model_run_recorder.ts";
import { settleModelRunLimitWait } from "../src/model_run_wait.ts";
import { runPiHop } from "../src/pi_hop.ts";
import { type PiProfileCatalog, piAdapterQuota } from "../src/pi_profiles.ts";
import { decideQuotaRetry, encodeQuotaWaitMarker, QUOTA_WAIT_BUDGET_MS } from "../src/quota.ts";
import { isBackoffMarker, MemoryReviewJobStore } from "../src/review_jobs.ts";
import { standingPodRuntime } from "../src/runtime.ts";
import { memorySkipLatchesFor } from "../src/skip_latches.ts";
import { processWorkerTick } from "../src/worker.ts";
import { loadWorkerConfig } from "../src/worker_config.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeIssue, makeIssueJob, makeJob, makePR, makeRepo, makeUser, makeWorkerConfig } from "./fixtures.ts";
import { withDirs, withWorkspace } from "./harness/temp.ts";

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

describe("MAX_MODEL_RUNS_PER_24H config", () => {
  test("unset or empty means no limit; a positive integer parses; invalid fails process start", () => {
    expect(loadConfig(REQUIRED_CONFIG).maxModelRunsPer24h).toBeUndefined();
    expect(loadConfig({ ...REQUIRED_CONFIG, MAX_MODEL_RUNS_PER_24H: "" }).maxModelRunsPer24h).toBeUndefined();
    expect(loadConfig({ ...REQUIRED_CONFIG, [MAX_MODEL_RUNS_PER_24H_ENV]: "2" }).maxModelRunsPer24h).toBe(2);
    for (const bad of ["0", "-1", "abc", "1.5"]) {
      expect(() => loadConfig({ ...REQUIRED_CONFIG, MAX_MODEL_RUNS_PER_24H: bad })).toThrow("Invalid positive integer");
    }
    expect(loadWorkerConfig(REQUIRED_WORKER).maxModelRunsPer24h).toBeUndefined();
    expect(loadWorkerConfig({ ...REQUIRED_WORKER, MAX_MODEL_RUNS_PER_24H: "5" }).maxModelRunsPer24h).toBe(5);
    expect(() => loadWorkerConfig({ ...REQUIRED_WORKER, MAX_MODEL_RUNS_PER_24H: "0" })).toThrow(
      "Invalid positive integer"
    );
  });
});

describe("model run ledger admission", () => {
  test("limit 2 with two runs in the window holds a third until the oldest leaves the window", async () => {
    const store = new MemoryReviewJobStore();
    const t0 = 1_000_000_000;
    expect(
      (
        await store.admitModelRun({
          jobId: 1,
          jobKey: "review:o/r#1:sha1",
          kind: "review",
          limit: 2,
          now: new Date(t0),
        })
      ).admitted
    ).toBe(true);
    expect(
      (
        await store.admitModelRun({
          jobId: 2,
          jobKey: "review:o/r#2:sha2",
          kind: "review",
          limit: 2,
          now: new Date(t0 + 10_000),
        })
      ).admitted
    ).toBe(true);
    const refused = await store.admitModelRun({
      jobId: 3,
      jobKey: "review:o/r#3:sha3",
      kind: "review",
      limit: 2,
      now: new Date(t0 + 20_000),
    });
    expect(refused.admitted).toBe(false);
    expect(refused.dueAtMs).toBe(t0 + MODEL_RUN_WINDOW_MS);
    expect(await store.countModelRunsInWindow(new Date(t0 + 20_000))).toBe(2);

    // One millisecond before the oldest run leaves the window it is still held.
    expect(
      (
        await store.admitModelRun({
          jobId: 3,
          jobKey: "review:o/r#3:sha3",
          kind: "review",
          limit: 2,
          now: new Date(t0 + MODEL_RUN_WINDOW_MS - 1),
        })
      ).admitted
    ).toBe(false);
    expect(
      (
        await store.admitModelRun({
          jobId: 3,
          jobKey: "review:o/r#3:sha3",
          kind: "review",
          limit: 2,
          now: new Date(t0 + MODEL_RUN_WINDOW_MS),
        })
      ).admitted
    ).toBe(true);
  });

  test("two jobs racing for the last place: exactly one is admitted", async () => {
    const store = new MemoryReviewJobStore();
    const now = new Date(2_000_000_000);
    await store.admitModelRun({ jobId: 1, jobKey: "review:o/r#1:a", kind: "review", limit: 2, now });
    const results = await Promise.all([
      store.admitModelRun({
        jobId: 2,
        jobKey: "review:o/r#2:b",
        kind: "review",
        limit: 2,
        now,
      }),
      store.admitModelRun({
        jobId: 3,
        jobKey: "review:o/r#3:c",
        kind: "review",
        limit: 2,
        now,
      }),
    ]);
    expect(results.filter((r) => r.admitted)).toHaveLength(1);
    expect(results.filter((r) => !r.admitted)).toHaveLength(1);
    expect(await store.countModelRunsInWindow(now)).toBe(2);
  });

  test("a limit of 1 accepts records from later runs in the same lease without rechecking", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const row = (await store.lease("engine-1", 60_000))!;
    const now = 3_000_000_000;
    let ran = 0;
    const engine = withEngineChain(
      async () => {
        ran++;
        return { status: "ok" as const, exitCode: 0 };
      },
      { chain: [{ name: "primary", type: "opencode", model: "openai/gpt-5.5" }] }
    );
    await runWithModelRunRecorder({ limit: 1, now: () => now }, async () => {
      bindActiveModelRunLease({ jobId: row.id, jobKey: row.jobKey, kind: row.kind, store });
      await engine({ model: "openai/gpt-5.5", workdir: "/work/x" });
      await engine({ model: "openai/gpt-5.5", workdir: "/work/x" });
    });
    expect(ran).toBe(2);
    expect(await store.countModelRunsInWindow(new Date(now))).toBe(2);
  });

  test("a failed run still counts, and the first run of a later lease is capped", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const row = (await store.lease("engine-1", 60_000))!;
    const now = 4_000_000_000;
    const failing = withModelRunAdmission(async () => {
      throw new Error("provider failed");
    });
    await runWithModelRunRecorder({ limit: 1, now: () => now }, async () => {
      bindActiveModelRunLease({ jobId: row.id, jobKey: row.jobKey, kind: row.kind, store });
      await expect(failing({ model: "openai/gpt-5.5", workdir: "/work/x" })).rejects.toThrow("provider failed");
    });
    expect(await store.countModelRunsInWindow(new Date(now))).toBe(1);
    await store.enqueue(makeJob({ prNumber: 8, headSha: "other-head", delivery: "other-delivery" }));
    const second = (await store.lease("engine-2", 60_000))!;
    await runWithModelRunRecorder({ limit: 1, now: () => now + 1_000 }, async () => {
      bindActiveModelRunLease({ jobId: second.id, jobKey: second.jobKey, kind: second.kind, store });
      await expect(failing({ model: "openai/gpt-5.5", workdir: "/work/x" })).rejects.toMatchObject({
        name: "ModelRunLimitWaitError",
      });
    });
    expect(await store.countModelRunsInWindow(new Date(now + 1_000))).toBe(1);
  });

  test("with no limit set a failed record never blocks a run", async () => {
    let ran = 0;
    const failingStore = new Proxy(new MemoryReviewJobStore(), {
      get(target, prop, receiver) {
        if (prop === "admitModelRun")
          return async () => {
            throw new Error("ledger down");
          };
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const store = failingStore as unknown as MemoryReviewJobStore;
    const engine = withModelRunAdmission(async () => {
      ran++;
      return { status: "ok" as const };
    });
    await runWithModelRunRecorder({ limit: null, now: () => 5_000 }, async () => {
      bindActiveModelRunLease({ jobId: 1, jobKey: "review:o/r#1:sha", kind: "review", store });
      await engine({ model: "openai/gpt-5.5", workdir: "/work/x" });
    });
    expect(ran).toBe(1);
  });

  test("with a limit set a failed record blocks the run and surfaces an infra error", async () => {
    let ran = 0;
    const failingStore = new Proxy(new MemoryReviewJobStore(), {
      get(target, prop, receiver) {
        if (prop === "admitModelRun")
          return async () => {
            throw new Error("ledger down");
          };
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const store = failingStore as unknown as MemoryReviewJobStore;
    const engine = withModelRunAdmission(async () => {
      ran++;
      return { status: "ok" as const };
    });
    await runWithModelRunRecorder({ limit: 2, now: () => 5_000 }, async () => {
      bindActiveModelRunLease({ jobId: 1, jobKey: "review:o/r#1:sha", kind: "review", store });
      let caught: unknown;
      try {
        await engine({ model: "openai/gpt-5.5", workdir: "/work/x" });
      } catch (err) {
        caught = err;
      }
      expect(isModelRunLimitRecordError(caught)).toBe(true);
      expect(caught).toMatchObject({ name: "ModelRunLimitRecordError", infra: true });
    });
    expect(ran).toBe(0);
  });

  test("with an issue-work limit and no model-run limit a failed first-run record blocks the run", async () => {
    let ran = 0;
    const failingStore = new Proxy(new MemoryReviewJobStore(), {
      get(target, prop, receiver) {
        if (prop === "admitModelRun")
          return async () => {
            throw new Error("ledger down");
          };
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const store = failingStore as unknown as MemoryReviewJobStore;
    const engine = withModelRunAdmission(async () => {
      ran++;
      return { status: "ok" as const };
    });
    await runWithModelRunRecorder({ limit: null, now: () => 5_000 }, async () => {
      bindActiveModelRunLease({ jobId: 1, jobKey: "implement:o/r#1", kind: "implement", store });
      bindActiveIssueWork({
        owner: "o",
        repo: "r",
        issueNumber: 1,
        useInjectedClock: true,
        ensure: async () => ({ countsAsNewIssue: true }),
      });
      let caught: unknown;
      try {
        await engine({ model: "openai/gpt-5.5", workdir: "/work/x" });
      } catch (err) {
        caught = err;
      }
      expect(isModelRunLimitRecordError(caught)).toBe(true);
      expect(caught).toMatchObject({ name: "ModelRunLimitRecordError", infra: true });
    });
    expect(ran).toBe(0);
  });

  test("with an issue-work limit and no model-run limit a failed later-run record blocks the run", async () => {
    let ran = 0;
    const failingStore = new Proxy(new MemoryReviewJobStore(), {
      get(target, prop, receiver) {
        if (prop === "recordModelRun")
          return async () => {
            throw new Error("ledger down");
          };
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const store = failingStore as unknown as MemoryReviewJobStore;
    const engine = withModelRunAdmission(async () => {
      ran++;
      return { status: "ok" as const };
    });
    await runWithModelRunRecorder({ limit: null, now: () => 5_000 }, async () => {
      bindActiveModelRunLease({ jobId: 1, jobKey: "implement:o/r#1", kind: "implement", store });
      bindActiveIssueWork({
        owner: "o",
        repo: "r",
        issueNumber: 1,
        useInjectedClock: true,
        ensure: async () => ({ countsAsNewIssue: true }),
      });
      await engine({ model: "openai/gpt-5.5", workdir: "/work/x" });
      let caught: unknown;
      try {
        await engine({ model: "openai/gpt-5.5", workdir: "/work/x" });
      } catch (err) {
        caught = err;
      }
      expect(isModelRunLimitRecordError(caught)).toBe(true);
      expect(caught).toMatchObject({ name: "ModelRunLimitRecordError", infra: true });
    });
    expect(ran).toBe(1);
  });

  test("a throwing onModelAdmitted progress post logs and still spawns", async () => {
    let ran = 0;
    const logs: string[] = [];
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const row = (await store.lease("engine-1", 60_000))!;
    const engine = withModelRunAdmission(async () => {
      ran++;
      return { status: "ok" as const };
    });
    await runWithModelRunRecorder({ limit: 1, now: () => 5_000 }, async () => {
      bindActiveModelRunLease({ jobId: row.id, jobKey: row.jobKey, kind: row.kind, store });
      const result = await engine({
        model: "openai/gpt-5.5",
        workdir: "/work/x",
        logger: (message) => logs.push(message),
        onModelAdmitted: async () => {
          throw new Error("forge unavailable");
        },
      });
      expect(result.status).toBe("ok");
    });
    expect(ran).toBe(1);
    expect(logs.some((line) => line.includes("forge unavailable"))).toBe(true);
  });

  test("a refused model run never fires onModelAdmitted and never spawns", async () => {
    let ran = 0;
    let progressPosts = 0;
    let resumedWait = 0;
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const row = (await store.lease("engine-1", 60_000))!;
    const now = 6_000_000_000;
    await store.admitModelRun({
      jobId: 99,
      jobKey: "review:o/r#99:sha",
      kind: "review",
      limit: 1,
      now: new Date(now),
    });
    const engine = withModelRunAdmission(async () => {
      ran++;
      return { status: "ok" as const };
    });
    await runWithModelRunRecorder({ limit: 1, now: () => now + 1_000 }, async () => {
      bindActiveModelRunLease({ jobId: row.id, jobKey: row.jobKey, kind: row.kind, store });
      setActiveModelAdmittedCallback(() => {
        resumedWait++;
      });
      await expect(
        engine({
          model: "openai/gpt-5.5",
          workdir: "/work/x",
          onModelAdmitted: () => {
            progressPosts++;
          },
        })
      ).rejects.toMatchObject({ name: "ModelRunLimitWaitError" });
    });
    expect(ran).toBe(0);
    expect(progressPosts).toBe(0);
    expect(resumedWait).toBe(0);
  });
});

describe("limit wait marker and parked row", () => {
  test("a fractional cap round-trips without truncating to zero", () => {
    const marker = encodeLimitWaitMarker({
      limitName: "MAX_API_KEY_USD_PER_MONTH",
      dueAtMs: 50_000,
      parkedAtMs: 10_000,
      limit: 0.5,
    });
    expect(parseLimitWaitMarker(marker)?.limit).toBe(0.5);
  });

  test("a held row returns to queued with fields and retry budgets intact, and pause shifts elapsed budgets", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = (await store.lease("engine-1", 60_000))!;
    const stored = store.rows.find((r) => r.id === leased.id)!;
    stored.attempt = 3;
    stored.resultRunner = "chosen-runner";
    stored.harnessMode = "pi";
    stored.cancelRequested = false;
    const t0 = 10_000_000_000;
    const quota = encodeQuotaWaitMarker(2, t0);
    stored.state = "queued";
    stored.leasedBy = null;
    stored.leasedUntil = t0 + 50_000;
    stored.error = quota;
    const again = (await store.lease("engine-2", 60_000, new Date(t0 + 100_000)))!;
    const waitErr = {
      name: "ModelRunLimitWaitError",
      limitName: "MAX_MODEL_RUNS_PER_24H",
      limit: 1,
      dueAtMs: t0 + 500_000,
    } as unknown as ModelRunLimitWaitError;
    await settleModelRunLimitWait({
      store,
      row: again,
      leasedBy: "engine-2",
      err: waitErr,
      previousError: again.error,
      nowMs: t0 + 100_000,
      logger: () => {},
    });
    const held = (await store.get(leased.id))!;
    expect(held.state).toBe("queued");
    expect(held.attempt).toBe(3);
    expect(held.resultRunner).toBe("chosen-runner");
    expect(held.harnessMode).toBe("pi");
    expect(held.leasedUntil).toBe(t0 + 500_000);
    expect(isBackoffMarker(held.error)).toBe(true);
    expect(parseLimitWaitMarker(held.error)?.limitName).toBe("MAX_MODEL_RUNS_PER_24H");

    // Held a second time without running: still preserved and due recalculated.
    const stillHeld = (await store.get(leased.id))!;
    expect(await store.lease("engine-3", 60_000, new Date(t0 + 499_999))).toBeUndefined();
    const second = await store.lease("engine-3", 60_000, new Date(t0 + 500_000));
    expect(second?.state).toBe("leased");
    // The carried quota marker resumes shifted only for the wait already served (300s).
    const preWait = t0 + 100_000;
    const resumedAt = t0 + 500_000;
    expect(second?.error).toBe(shiftElapsedTimestamps(quota, resumedAt - preWait));
    const decision = decideQuotaRetry(second?.error, resumedAt);
    expect(decision.action).toBe("requeue");
    if (decision.action === "requeue") expect(decision.budgetRemainingMs).toBe(QUOTA_WAIT_BUDGET_MS - 100_000);
    expect(parseLimitWaitMarker(stillHeld.error)?.carriedError).toBe(quota);
  });

  test("resume clears a limit wait that carried no previous error", () => {
    const marker = encodeLimitWaitMarker({
      limitName: "MAX_MODEL_RUNS_PER_24H",
      dueAtMs: 50_000,
      parkedAtMs: 10_000,
      carriedError: null,
    });
    expect(resumeLimitWaitError(marker, 60_000)).toBeNull();
    const wrapped = encodeLimitWaitMarker({
      limitName: "MAX_MODEL_RUNS_PER_24H",
      dueAtMs: 100_000,
      parkedAtMs: 20_000,
      carriedError: encodeQuotaWaitMarker(1, 5_000),
    });
    expect(resumeLimitWaitError(wrapped, 60_000)).toBe(encodeQuotaWaitMarker(1, 45_000));
  });

  test("metrics show runs in the window, the limit, and waiting jobs", async () => {
    const store = new MemoryReviewJobStore();
    const now = new Date(7_000_000_000);
    await store.admitModelRun({ jobId: 1, jobKey: "k1", kind: "review", limit: 2, now });
    await store.admitModelRun({ jobId: 2, jobKey: "k2", kind: "implement", limit: 2, now });
    const row = store.rows[0];
    if (row) {
      row.state = "queued";
      row.error = encodeLimitWaitMarker({
        limitName: "MAX_MODEL_RUNS_PER_24H",
        dueAtMs: now.getTime() + 1000,
        parkedAtMs: now.getTime(),
        carriedError: null,
      });
    } else {
      store.rows.push({
        id: 99,
        jobKey: "k99",
        kind: "review",
        owner: "o",
        repo: "r",
        prNumber: 1,
        headSha: "s",
        issueNumber: null,
        payload: null,
        delivery: "d",
        state: "queued",
        attempt: 0,
        leasedBy: null,
        leasedUntil: now.getTime() + 1000,
        resultMarkdown: null,
        resultReason: null,
        error: encodeLimitWaitMarker({
          limitName: "MAX_MODEL_RUNS_PER_24H",
          dueAtMs: now.getTime() + 1000,
          parkedAtMs: now.getTime(),
          carriedError: null,
        }),
        pendingStatusAt: null,
        publishedAt: null,
        prUpdatedAt: null,
        cancelRequested: false,
        createdAt: now.getTime(),
        updatedAt: now.getTime(),
      });
    }
    const text = await renderModelRunMetrics(store, now, { limit: 2 });
    expect(text).toContain("jumi_model_runs_window 2");
    expect(text).toContain("jumi_model_runs_limit 2");
    expect(text).toContain("jumi_model_runs_limit_waiting 1");
  });

  test("resolveModelRunLimit falls back to env when config omits it", () => {
    expect(resolveModelRunLimit({ maxModelRunsPer24h: 3 }, {})).toBe(3);
    expect(resolveModelRunLimit({}, { MAX_MODEL_RUNS_PER_24H: "4" })).toBe(4);
    expect(resolveModelRunLimit({}, {})).toBeNull();
  });
});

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

describe("worker tick holds and never holds model-free work", () => {
  test("a job held at the limit parks queued and starts at the due time", async () => {
    await withWorkspace(async (home) => {
      const t0 = 20_000_000_000;
      const store = new MemoryReviewJobStore();
      await store.admitModelRun({ jobId: 9, jobKey: "review:o/r#9:sha", kind: "review", limit: 1, now: new Date(t0) });
      await store.enqueueIssue(makeIssueJob());
      let attempts = 0;
      const run = async (nowMs: number, leasedBy: string) =>
        processWorkerTick(
          store,
          makeWorkerConfig({ home, maxModelRunsPer24h: 1 }),
          workerApi(),
          leasedBy,
          {
            now: () => nowMs,
            implement: (async () => {
              attempts++;
              await beforeModelRun();
              return { status: "skipped", reason: "done" };
            }) as never,
          },
          () => {}
        );
      await run(t0 + 1_000, "worker-1");
      const held = (await store.get(1))!;
      expect(attempts).toBe(1);
      expect(held.state).toBe("queued");
      expect(held.attempt).toBe(0);
      expect(parseLimitWaitMarker(held.error)?.limitName).toBe("MAX_MODEL_RUNS_PER_24H");
      expect(held.leasedUntil).toBe(t0 + MODEL_RUN_WINDOW_MS);

      // Nothing leases the held row before it is due.
      await run(t0 + MODEL_RUN_WINDOW_MS - 1, "worker-2");
      expect(attempts).toBe(1);
      expect((await store.get(1))?.state).toBe("queued");

      // At the due time enough runs left the window and the job starts itself.
      await run(t0 + MODEL_RUN_WINDOW_MS, "worker-3");
      expect(attempts).toBe(2);
      expect((await store.get(1))?.state).toBe("skipped");
      expect(await store.countModelRunsInWindow(new Date(t0 + MODEL_RUN_WINDOW_MS))).toBe(1);
    });
  });

  test("a job that skips without a model completes while the limit is full", async () => {
    await withWorkspace(async (home) => {
      const t0 = 30_000_000_000;
      const store = new MemoryReviewJobStore();
      await store.admitModelRun({ jobId: 9, jobKey: "review:o/r#9:sha", kind: "review", limit: 1, now: new Date(t0) });
      await store.enqueueIssue(makeIssueJob());
      await processWorkerTick(
        store,
        makeWorkerConfig({ home, maxModelRunsPer24h: 1 }),
        workerApi(),
        "worker-1",
        {
          now: () => t0 + 1_000,
          implement: (async () => ({ status: "skipped", reason: "nothing to do" })) as never,
        },
        () => {}
      );
      const row = (await store.get(1))!;
      expect(row.state).toBe("skipped");
      expect(row.resultReason).toBe("nothing to do");
      expect(await store.countModelRunsInWindow(new Date(t0 + 1_000))).toBe(1);
    });
  });
});

describe("held job cancel, supersede and repeated webhook", () => {
  test("a repeated review webhook keeps the wait; a new head supersedes it", async () => {
    const store = new MemoryReviewJobStore();
    const t0 = 40_000_000_000;
    await store.enqueue(makeJob());
    const row = store.rows[0]!;
    row.state = "queued";
    row.error = encodeLimitWaitMarker({
      limitName: "MAX_MODEL_RUNS_PER_24H",
      dueAtMs: t0 + 100_000,
      parkedAtMs: t0,
      carriedError: null,
    });
    row.leasedUntil = t0 + 100_000;
    await store.enqueue(makeJob({ delivery: "again" }));
    expect(row.state).toBe("queued");
    expect(row.leasedUntil).toBe(t0 + 100_000);
    expect(parseLimitWaitMarker(row.error)?.dueAtMs).toBe(t0 + 100_000);

    await store.enqueue(makeJob({ headSha: "new-head", delivery: "new-head-delivery" }));
    expect(row.state as string).toBe("cancelled");
    expect(store.rows.some((r) => r.state === "queued" && r.headSha === "new-head")).toBe(true);
  });

  test("cancelling a held queued row settles it cancelled and clears the wait marker", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob());
    const row = store.rows[0]!;
    row.error = encodeLimitWaitMarker({
      limitName: "MAX_MODEL_RUNS_PER_24H",
      dueAtMs: 41_000,
      parkedAtMs: 40_000,
      carriedError: null,
    });
    row.leasedUntil = 41_000;
    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12)).toBe(1);
    const cancelled = (await store.get(row.id))!;
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.error).toBeNull();
  });

  test("the board shows the limit wait and its reason, not a needs_kick item", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const row = store.rows[0]!;
    row.error = encodeLimitWaitMarker({
      limitName: "MAX_MODEL_RUNS_PER_24H",
      dueAtMs: 42_000,
      parkedAtMs: 40_000,
      carriedError: null,
    });
    row.leasedUntil = 42_000;
    const groups = await buildBoardGroups(store);
    expect(groups.needs_kick).toHaveLength(0);
    const item = groups.in_progress.find((entry) => entry.number === 7);
    expect(item?.message).toContain("waiting on a limit");
    expect(item?.message).toContain("MAX_MODEL_RUNS_PER_24H");
  });
});

describe("Pi route attempt admission", () => {
  function catalog(): PiProfileCatalog {
    return {
      "route-a": {
        provider: "alpha",
        model: "m1",
        endpoint: "https://opencode.ai/zen/v1",
        fundingPool: "pool-a",
        payer: "payer-a",
        credentialRef: "env:A",
        scopes: ["public", "private"],
      },
      "route-b": {
        provider: "beta",
        model: "m1",
        endpoint: "https://opencode.ai/zen/v1",
        fundingPool: "pool-b",
        payer: "payer-b",
        credentialRef: "env:B",
        scopes: ["public", "private"],
      },
    };
  }
  const lease = { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true };

  test("one admission check per route attempt; a refusal propagates without an attempt", async () => {
    const admitted: number[] = [];
    let invoked = 0;
    await expect(
      runPiHop({
        routes: ["route-a"],
        catalog: catalog(),
        deploymentAllowlist: ["route-a"],
        scope: "public",
        role: "review",
        lease,
        admitAttempt: () => {
          admitted.push(1);
          throw Object.assign(new Error("waiting on a limit"), { name: "ModelRunLimitWaitError" });
        },
        invoke: () => {
          invoked++;
          return { kind: "ok" };
        },
      })
    ).rejects.toMatchObject({ name: "ModelRunLimitWaitError" });
    expect(admitted).toEqual([1]);
    expect(invoked).toBe(0);

    const attempts: number[] = [];
    const result = await runPiHop({
      routes: ["route-a", "route-b"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a", "route-b"],
      scope: "public",
      role: "review",
      lease,
      admitAttempt: (_route, ctx) => {
        attempts.push(ctx.attemptIndex);
      },
      invoke: (route) =>
        route.name === "route-a"
          ? piAdapterQuota("Free limit reached", { resetting: true, retryAfterMs: 60_000 })
          : { kind: "ok" },
    });
    expect(result.status).toBe("ok");
    expect(attempts).toEqual([0, 1]);
  });
});

describe("merge-only conflict path admission", () => {
  function stripGitConfigArgs(args: string[]): string[] {
    const result = [...args];
    while (result[0] === "-c") result.splice(0, 2);
    return result;
  }

  test("a conflicted merge-only job at the limit parks queued instead of running or skipping", async () => {
    await withDirs(async (home, workdir) => {
      const t0 = 50_000_000_000;
      const store = new MemoryReviewJobStore();
      await store.admitModelRun({ jobId: 9, jobKey: "review:o/r#9:sha", kind: "review", limit: 1, now: new Date(t0) });
      const pr = makePR({
        number: 50,
        title: "chore(deps)",
        body: "",
        user: makeUser({ login: "renovate" }),
        html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/50",
        head: {
          label: "kirmanak:feature",
          ref: "feature",
          sha: "headsha",
          repo: makeRepo(),
          repo_id: 10,
        },
        base: { label: "kirmanak:main", ref: "main", sha: "basesha", repo: makeRepo(), repo_id: 10 },
      });
      const api = makeIssueApi({
        getIssue: async () => makeIssue({ number: 12, title: "Fix the thing", body: "Please implement this." }),
        listOpenPulls: async () => [pr],
        getPR: async () => pr,
        listPullCommits: async () => [],
        listIssueComments: async () => [],
        listCommitStatuses: async () => [],
        listCheckRuns: async () => [],
      });
      let engineCalls = 0;
      let engineResolved = false;
      const git = async (args: string[]) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "fetch") return "";
        if (gitArgs[0] === "rev-list") return "1";
        if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/main")) return "basesha";
        if (gitArgs[0] === "rev-parse") return "headsha";
        if (gitArgs[0] === "merge-base") throw new Error("not ancestor");
        if (gitArgs[0] === "merge" && gitArgs.includes("--abort")) return "";
        if (gitArgs[0] === "merge") throw new Error("git merge failed with exit code 1");
        if (gitArgs[0] === "diff") return engineResolved ? "" : "src/a.ts";
        if (gitArgs[0] === "grep") return engineResolved ? "" : "src/a.ts";
        if (gitArgs[0] === "push") return "";
        if (gitArgs[0] === "ls-tree") return "";
        return "";
      };
      const runtime = {
        ...standingPodRuntime,
        ensureBareCache: async () => undefined,
        attachPrWorktree: async (loop: { worktree: string }) => {
          await mkdir(loop.worktree, { recursive: true });
          return {};
        },
        destroyRuntimeWorkspace: async () => undefined,
      };
      const { implementFollowUp } = await import("../src/followup.ts");
      await store.enqueueIssue(
        makeIssueJob({
          mode: "follow-up",
          issueNumber: 12,
          prNumber: 50,
          title: "chore(deps)",
          body: "",
          htmlUrl: pr.html_url,
          headSha: "headsha",
          mergeOnly: true,
        })
      );
      const run = async (nowMs: number, leasedBy: string) =>
        processWorkerTick(
          store,
          makeWorkerConfig({ home, workdir, maxModelRunsPer24h: 1 }),
          api,
          leasedBy,
          {
            now: () => nowMs,
            runtime: runtime as never,
            followUp: (async (opts: Record<string, unknown>) =>
              implementFollowUp({
                ...(opts as Record<string, unknown>),
                gitRunner: git as never,
                openCodeRunner: (async () => {
                  engineCalls++;
                  engineResolved = true;
                  return { status: "ok" as const };
                }) as never,
              } as never)) as never,
          },
          () => {}
        );

      await run(t0 + 1_000, "worker-1");
      const held = (await store.get(1))!;
      expect(engineCalls).toBe(0);
      expect(held.state).toBe("queued");
      expect(held.attempt).toBe(0);
      expect(parseLimitWaitMarker(held.error)?.limitName).toBe("MAX_MODEL_RUNS_PER_24H");
      expect(held.leasedUntil).toBe(t0 + MODEL_RUN_WINDOW_MS);

      // At the due time the oldest run left the window: the conflict resolves and the run is counted.
      await run(t0 + MODEL_RUN_WINDOW_MS, "worker-2");
      expect(engineCalls).toBe(1);
      expect((await store.get(1))?.state).toBe("succeeded");
      expect(await store.countModelRunsInWindow(new Date(t0 + MODEL_RUN_WINDOW_MS))).toBe(1);
    });
  });
});

describe("CI-refresh merge-only conflict admission", () => {
  test("a limit wait from the CI-refresh merge-only run propagates instead of falling back", async () => {
    await withDirs(async (home) => {
      const t0 = 60_000_000_000;
      const logs: string[] = [];
      let mergeOnlyCalls = 0;
      const deps = {
        opts: {},
        pr: makePR({
          number: 50,
          base: { label: "kirmanak:main", ref: "main", sha: "basesha", repo: makeRepo(), repo_id: 10 },
        }),
        ci: { unhandled: [{ name: "build" }] },
        ciWake: true,
        snapshotMergeable: null,
        leftToAuthor: false,
        latches: memorySkipLatchesFor(home),
        latchKey: { owner: "kirmanak", repo: "demo", prNumber: 50, kind: "followup" },
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 50,
        home,
        log: (message: string) => logs.push(message),
        now: () => new Date(t0),
        forgetClaim: async () => undefined,
        effectiveTrustedUpFront: undefined,
        claimed: {},
        sticky: async () => undefined,
        preRunIsRun: true,
        preRunHasFeedback: false,
        isMergeOnlyJob: false,
        isStrictRefreshJob: false,
        runMergeOnly: async () => {
          mergeOnlyCalls++;
          throw new ModelRunLimitWaitError({ limit: 1, dueAtMs: t0 + 5_000 });
        },
      };
      await expect(maybeRunCiRefreshBeforeWorker(deps as never)).rejects.toMatchObject({
        name: "ModelRunLimitWaitError",
      });
      expect(mergeOnlyCalls).toBe(1);
      expect(logs.some((line) => line.includes("ci refresh failed"))).toBe(false);
    });
  });
});
