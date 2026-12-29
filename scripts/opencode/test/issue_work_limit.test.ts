import { describe, expect, test } from "bun:test";
import { buildBoardGroups } from "../src/board.ts";
import { loadConfig } from "../src/config.ts";
import { handleGithubWebhookEvent } from "../src/github_webhook.ts";
import {
  effectiveIssueWorkLimits,
  isIssueWorkReadError,
  resolveIssueWorkDeploymentLimits,
  summarizeOpenPulls,
} from "../src/issue_work_limit.ts";
import {
  beforeModelRun,
  encodeLimitWaitMarker,
  MODEL_RUN_WINDOW_MS,
  ModelRunLimitWaitError,
  parseLimitWaitMarker,
} from "../src/model_run_limit.ts";
import { settleModelRunLimitWait } from "../src/model_run_wait.ts";
import { MemoryReviewJobStore, WORKER_JOB_KINDS } from "../src/review_jobs.ts";
import { processWorkerTick } from "../src/worker.ts";
import { loadWorkerConfig } from "../src/worker_config.ts";
import { handleWorkerWebhookEvent } from "../src/worker_webhook.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeIssueJob, makePR, makePushPayload, makeRepo, makeUser, makeWorkerConfig } from "./fixtures.ts";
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

const T0 = 70_000_000_000;

function jumiPr(number: number, overrides: Parameters<typeof makePR>[0] = {}) {
  return makePR({
    number,
    user: makeUser({ login: "jumi" }),
    ...overrides,
  });
}

function workerApi(opts: { pulls: () => Promise<unknown[]>; settings?: string }) {
  return makeIssueApi({
    getRepo: async () => makeRepo(),
    getRepoFile: async (_owner, repo) => {
      if (opts.settings !== undefined && repo === "demo") return { found: true as const, content: opts.settings };
      return { found: false as const };
    },
    listOpenPulls: async () => (await opts.pulls()) as never,
  });
}

function makeTicker(
  store: MemoryReviewJobStore,
  api: ReturnType<typeof workerApi>,
  home: string,
  overrides: Partial<Parameters<typeof makeWorkerConfig>[0]> = {},
  implement: (opts: Record<string, unknown>) => Promise<unknown> = async () => {
    await beforeModelRun();
    return { status: "skipped", reason: "done" };
  }
) {
  return async (nowMs: number, leasedBy = "worker-1") => {
    const result = await processWorkerTick(
      store,
      makeWorkerConfig({ home, ...overrides }),
      api,
      leasedBy,
      { now: () => nowMs, implement: implement as never },
      () => {}
    );
    return result;
  };
}

describe("issue work limit settings and env", () => {
  test("non-negative deployment env parses, 0 is valid, invalid fails start", () => {
    expect(loadConfig(REQUIRED_CONFIG).maxOpenPrsPerRepo).toBeUndefined();
    expect(loadConfig({ ...REQUIRED_CONFIG, MAX_OPEN_PRS_PER_REPO: "0" }).maxOpenPrsPerRepo).toBe(0);
    expect(loadConfig({ ...REQUIRED_CONFIG, MAX_NEW_ISSUES_PER_DAY: "3" }).maxNewIssuesPerDay).toBe(3);
    for (const bad of ["-1", "abc", "1.5"]) {
      expect(() => loadConfig({ ...REQUIRED_CONFIG, MAX_OPEN_PRS_PER_REPO: bad })).toThrow(
        "Invalid non-negative integer"
      );
      expect(() => loadConfig({ ...REQUIRED_CONFIG, MAX_NEW_ISSUES_PER_DAY: bad })).toThrow(
        "Invalid non-negative integer"
      );
    }
    expect(loadWorkerConfig({ ...REQUIRED_WORKER, MAX_OPEN_PRS_PER_REPO: "0" }).maxOpenPrsPerRepo).toBe(0);
    expect(loadWorkerConfig({ ...REQUIRED_WORKER, MAX_NEW_ISSUES_PER_DAY: "4" }).maxNewIssuesPerDay).toBe(4);
    expect(() => loadWorkerConfig({ ...REQUIRED_WORKER, MAX_NEW_ISSUES_PER_DAY: "-2" })).toThrow(
      "Invalid non-negative integer"
    );
  });

  test("deployment is a ceiling and the lower value applies; unset on both means no limit", () => {
    const valid = (overrides: Record<string, number>) =>
      ({
        state: "valid",
        ...overrides,
      }) as never;
    expect(effectiveIssueWorkLimits({ maxOpenPrsPerRepo: 5, maxNewIssuesPerDay: 2 }, valid({ maxOpenPrs: 3 }))).toEqual(
      { maxOpenPrs: 3, maxNewIssuesPerDay: 2 }
    );
    expect(
      effectiveIssueWorkLimits(
        { maxOpenPrsPerRepo: 2, maxNewIssuesPerDay: 1 },
        valid({ maxOpenPrs: 9, maxNewIssuesPerDay: 5 })
      )
    ).toEqual({ maxOpenPrs: 2, maxNewIssuesPerDay: 1 });
    expect(effectiveIssueWorkLimits({}, valid({ maxOpenPrs: 0, maxNewIssuesPerDay: 0 }))).toEqual({
      maxOpenPrs: 0,
      maxNewIssuesPerDay: 0,
    });
    expect(effectiveIssueWorkLimits({}, { state: "missing" } as never)).toEqual({
      maxOpenPrs: null,
      maxNewIssuesPerDay: null,
    });
    expect(resolveIssueWorkDeploymentLimits({}, { MAX_OPEN_PRS_PER_REPO: "2", MAX_NEW_ISSUES_PER_DAY: "7" })).toEqual({
      maxOpenPrsPerRepo: 2,
      maxNewIssuesPerDay: 7,
    });
  });
});

describe("open pull request limit", () => {
  test("with max_open_prs 2 and two open Jumi PRs the issue waits; closing one starts it", async () => {
    await withWorkspace(async (home) => {
      const store = new MemoryReviewJobStore();
      let pulls = [jumiPr(1), jumiPr(2)];
      const api = workerApi({ pulls: async () => pulls });
      let starts = 0;
      const tick = makeTicker(store, api, home, { maxOpenPrsPerRepo: 2 }, async () => {
        await beforeModelRun();
        starts++;
        return { status: "skipped", reason: "done" };
      });
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d12" }));
      await tick(T0);
      const held = (await store.get(1))!;
      expect(starts).toBe(0);
      expect(held.state).toBe("queued");
      expect(held.attempt).toBe(0);
      expect(parseLimitWaitMarker(held.error)?.limitName).toBe("MAX_OPEN_PRS_PER_REPO");
      expect(await store.countModelRunsInWindow(new Date(T0))).toBe(0);
      expect(store.issueWorkPlaces).toHaveLength(0);

      // Close one Jumi PR: an unrelated close does not change the Jumi count.
      pulls = [jumiPr(2)];
      await store.wakeIssueWorkWaiters("kirmanak", "demo", new Date(T0 + 1_000));
      const woken = (await store.get(1))!;
      expect(woken.leasedUntil).toBeLessThanOrEqual(T0 + 1_000);
      await tick(T0 + 1_000);
      expect(starts).toBe(1);
      expect((await store.get(1))?.state).toBe("skipped");
    });
  });

  test("legacy implement decides the limit after its existing checks and before any model run", async () => {
    await withWorkspace(async (home) => {
      const store = new MemoryReviewJobStore();
      const api = workerApi({ pulls: async () => [jumiPr(1)] });
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d12" }));
      await processWorkerTick(
        store,
        makeWorkerConfig({
          home,
          maxOpenPrsPerRepo: 1,
          chain: ["primary"],
          runners: { primary: { type: "opencode", model: "openai/gpt-5.5" } },
        }),
        api,
        "worker-1",
        { now: () => T0 },
        () => {}
      );
      const held = (await store.get(1))!;
      expect(held.state).toBe("queued");
      expect(parseLimitWaitMarker(held.error)?.limitName).toBe("MAX_OPEN_PRS_PER_REPO");
      expect(store.modelRuns).toHaveLength(0);
    });
  });

  test("a follow-up on an open PR runs while the repository is at its open PR limit", async () => {
    await withWorkspace(async (home) => {
      const store = new MemoryReviewJobStore();
      const api = workerApi({ pulls: async () => [jumiPr(1), jumiPr(2)] });
      let followUps = 0;
      await store.enqueueIssue(
        makeIssueJob({ issueNumber: 12, delivery: "fu", mode: "follow-up", prNumber: 1, headSha: "headsha" })
      );
      await processWorkerTick(
        store,
        makeWorkerConfig({ home, maxOpenPrsPerRepo: 2 }),
        api,
        "worker-1",
        {
          now: () => T0,
          followUp: (async () => {
            followUps++;
            await beforeModelRun();
            return { status: "skipped", reason: "done" };
          }) as never,
        },
        () => {}
      );
      expect(followUps).toBe(1);
      expect((await store.get(1))?.state).toBe("skipped");
    });
  });

  test("an issue that already has an open Jumi PR takes no place and is not counted as a new start", async () => {
    await withWorkspace(async (home) => {
      const store = new MemoryReviewJobStore();
      const existing = jumiPr(5, {
        title: "Fix",
        body: "Fixes #12",
        head: {
          label: "kirmanak:jumi/issue-12-fix",
          ref: "jumi/issue-12-fix",
          sha: "headsha",
          repo: makeRepo(),
          repo_id: 10,
        },
      });
      const api = workerApi({ pulls: async () => [existing] });
      const tick = makeTicker(store, api, home, { maxOpenPrsPerRepo: 1 });
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "existing" }));
      await tick(T0);
      expect(store.issueWorkPlaces).toHaveLength(0);
      const runs = store.modelRuns.filter((row) => row.jobId === 1);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.newIssueStart).toBe(false);
    });
  });

  test("one repository at its limit does not hold another", async () => {
    const store = new MemoryReviewJobStore();
    await store.releaseIssueWorkPlace({ jobId: 99, jobKey: "x", now: new Date(T0) });
    const base = {
      jobKey: "implement:kirmanak/a#1",
      issueNumber: 1,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(T0),
      readOpenPulls: async () => ({ openJumiPullCount: 1, existingIssueWork: false }),
    };
    const heldOther = await store.admitIssueWork({
      ...base,
      jobId: 1,
      jobKey: "implement:kirmanak/a#1",
      owner: "kirmanak",
      repo: "a",
    });
    expect(heldOther.status).toBe("wait");
    const admittedOtherRepo = await store.admitIssueWork({
      ...base,
      jobId: 2,
      jobKey: "implement:kirmanak/b#1",
      owner: "kirmanak",
      repo: "b",
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(admittedOtherRepo.status).toBe("admitted");
  });

  test("two issues racing for the last place: exactly one is admitted under controlled interleaving", async () => {
    const store = new MemoryReviewJobStore();
    let readCount = 0;
    let releaseReads: () => void = () => {};
    const readsReady = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    const read = async () => {
      readCount++;
      if (readCount <= 2) await readsReady;
      return { openJumiPullCount: 0, existingIssueWork: false };
    };
    const base = {
      owner: "kirmanak",
      repo: "demo",
      issueNumber: null,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(T0),
      readOpenPulls: read,
    };
    const p1 = store.admitIssueWork({ ...base, jobId: 1, jobKey: "implement:kirmanak/demo#1" });
    const p2 = store.admitIssueWork({ ...base, jobId: 2, jobKey: "implement:kirmanak/demo#2" });
    releaseReads();
    const results = await Promise.all([p1, p2]);
    expect(results.filter((r) => r.status === "admitted")).toHaveLength(1);
    expect(results.filter((r) => r.status === "wait")).toHaveLength(1);
    expect(store.issueWorkPlaces).toHaveLength(1);
  });

  test("a PR opening between the forge read and taking the place does not fall out of both counts", async () => {
    const store = new MemoryReviewJobStore();
    const first = await store.admitIssueWork({
      jobId: 7,
      jobKey: "implement:kirmanak/demo#7",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 7,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(T0),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(first.status).toBe("admitted");
    let calls = 0;
    const second = await store.admitIssueWork({
      jobId: 8,
      jobKey: "implement:kirmanak/demo#8",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 8,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(T0 + 10),
      readOpenPulls: async () => {
        calls++;
        if (calls === 1) {
          await store.markIssueWorkPrOpened({ jobId: 7, jobKey: "implement:kirmanak/demo#7" });
          return { openJumiPullCount: 0, existingIssueWork: false };
        }
        return { openJumiPullCount: 1, existingIssueWork: false };
      },
    });
    expect(calls).toBe(2);
    expect(second.status).toBe("wait");
    expect(store.issueWorkPlaces).toHaveLength(0);
  });

  test("a higher .jumi.yml value than the deployment ceiling has no effect", async () => {
    await withWorkspace(async (home) => {
      const store = new MemoryReviewJobStore();
      let starts = 0;
      const api = workerApi({ pulls: async () => [jumiPr(1)], settings: "max_open_prs: 99\n" });
      const tick = makeTicker(store, api, home, { maxOpenPrsPerRepo: 1 }, async () => {
        await beforeModelRun();
        starts++;
        return { status: "skipped", reason: "done" };
      });
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d12" }));
      await tick(T0);
      expect(starts).toBe(0);
      expect(parseLimitWaitMarker((await store.get(1))?.error)?.limitName).toBe("MAX_OPEN_PRS_PER_REPO");
    });
  });
});

describe("new issue limit", () => {
  test("three starts including a restart hold a fourth until the first is 24 hours old", async () => {
    await withWorkspace(async (home) => {
      const store = new MemoryReviewJobStore();
      const api = workerApi({ pulls: async () => [] });
      const tick = makeTicker(store, api, home, { maxNewIssuesPerDay: 3 });
      const enqueue = async (issueNumber: number, delivery: string) => {
        await store.enqueueIssue(makeIssueJob({ issueNumber, delivery }));
        return (
          (await store.listInflight(10)).find(
            (row) => row.issueNumber === issueNumber && row.state === "queued" && row.delivery === delivery
          )?.id ?? store.rows[store.rows.length - 1]!.id
        );
      };
      const id1 = await enqueue(1, "d1");
      await tick(T0);
      expect((await store.get(id1))?.state).toBe("skipped");
      // Restarting the same issue creates a new job row and counts again.
      const id2 = await enqueue(1, "d1-restart");
      await tick(T0 + 1_000);
      const id3 = await enqueue(2, "d2");
      await tick(T0 + 2_000);
      expect(store.modelRuns.filter((r) => r.newIssueStart === true)).toHaveLength(3);

      const id4 = await enqueue(3, "d3");
      await tick(T0 + 3_000);
      const held = (await store.get(id4))!;
      expect(held.state).toBe("queued");
      expect(held.attempt).toBe(0);
      expect(parseLimitWaitMarker(held.error)?.limitName).toBe("MAX_NEW_ISSUES_PER_DAY");
      expect(held.leasedUntil).toBe(T0 + MODEL_RUN_WINDOW_MS);

      await tick(T0 + MODEL_RUN_WINDOW_MS - 1);
      expect((await store.get(id4))?.state).toBe("queued");
      await tick(T0 + MODEL_RUN_WINDOW_MS);
      expect((await store.get(id4))?.state).toBe("skipped");
      expect(store.modelRuns.filter((r) => r.newIssueStart === true)).toHaveLength(4);
      expect(id2).toBeGreaterThan(id1);
      expect(id3).toBeGreaterThan(id2);
    });
  });
});

describe("new issue count from #1554 run records", () => {
  test("untracked implement run records count once per job; hops and retries do not add starts", async () => {
    const store = new MemoryReviewJobStore();
    store.modelRuns.push(
      { id: 1, jobId: 1, jobKey: "implement:kirmanak/demo#1", kind: "implement", startedAt: T0 },
      { id: 2, jobId: 1, jobKey: "implement:kirmanak/demo#1", kind: "implement", startedAt: T0 + 100 },
      { id: 3, jobId: 2, jobKey: "implement:kirmanak/demo#2", kind: "implement", startedAt: T0 + 200 },
      { id: 4, jobId: 3, jobKey: "implement:kirmanak/demo#3", kind: "implement", startedAt: T0 + 300 }
    );
    const result = await store.admitIssueWork({
      jobId: 4,
      jobKey: "implement:kirmanak/demo#4",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 4,
      limits: { maxOpenPrs: null, maxNewIssuesPerDay: 3 },
      modelRunLimit: null,
      now: new Date(T0 + 400),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(result).toMatchObject({
      status: "wait",
      limitName: "MAX_NEW_ISSUES_PER_DAY",
      dueAtMs: T0 + MODEL_RUN_WINDOW_MS,
      newIssueCount: 3,
    });
    expect(store.issueWorkPlaces).toHaveLength(0);
  });
});

describe("wake races, failure release and catch-up", () => {
  test("a close event arriving while the issue is being put on hold still wakes it", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d12" }));
    const row = store.rows[0]!;
    const leased = (await store.lease("worker-1", 60_000, new Date(T0), WORKER_JOB_KINDS))!;
    const refused = await store.admitIssueWork({
      jobId: leased.id,
      jobKey: leased.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(T0),
      readOpenPulls: async () => ({ openJumiPullCount: 1, existingIssueWork: false }),
    });
    expect(refused.status).toBe("wait");
    if (refused.status !== "wait") return;
    await store.wakeIssueWorkWaiters("kirmanak", "demo", new Date(T0 + 500));
    const { ModelRunLimitWaitError } = await import("../src/model_run_limit.ts");
    const err = new ModelRunLimitWaitError({
      limitName: refused.limitName,
      limit: refused.limit,
      dueAtMs: refused.dueAtMs,
      ...(refused.wakeToken ? { issueWorkWakeToken: refused.wakeToken } : {}),
    });
    const { settleModelRunLimitWait } = await import("../src/model_run_wait.ts");
    await settleModelRunLimitWait({
      store,
      row: leased,
      leasedBy: "worker-1",
      err,
      previousError: row.error,
      nowMs: T0 + 1_000,
      logger: () => {},
    });
    const parked = (await store.get(row.id))!;
    expect(parked.state).toBe("queued");
    expect(parked.leasedUntil).toBe(T0 + 1_000);
    expect(parked.leasedUntil).toBeLessThan(refused.dueAtMs);
  });

  test("a failed implementation frees its place, wakes waiters and the oldest queued issue starts first", async () => {
    await withWorkspace(async (home) => {
      const store = new MemoryReviewJobStore();
      const api = workerApi({ pulls: async () => [] });
      const started: number[] = [];
      let releaseA: () => void = () => {};
      const gateA = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      const tickWith = async (
        nowMs: number,
        implement: (opts: { job: { issueNumber: number } }) => Promise<unknown>,
        leasedBy = "worker-1"
      ) => {
        await processWorkerTick(
          store,
          makeWorkerConfig({ home, maxOpenPrsPerRepo: 1 }),
          api,
          leasedBy,
          { now: () => nowMs, implement: implement as never },
          () => {}
        );
      };
      await store.enqueueIssue(makeIssueJob({ issueNumber: 1, delivery: "d1" }));
      const runA = tickWith(
        T0,
        async () => {
          await beforeModelRun();
          startsIfA();
          await gateA;
          return { status: "skipped", reason: "failed without PR" };
        },
        "worker-a"
      );
      let startedA = false;
      function startsIfA() {
        startedA = true;
        started.push(1);
      }
      // Wait until A started its model and holds a place.
      while (!startedA) await new Promise((r) => setTimeout(r, 1));
      expect(store.issueWorkPlaces).toHaveLength(1);

      // Two later issues are held while A holds the only place.
      await store.enqueueIssue(makeIssueJob({ issueNumber: 2, delivery: "d2" }));
      await tickWith(
        T0 + 100,
        async () => {
          await beforeModelRun();
          throw new Error("should not start while A holds the place");
        },
        "worker-b"
      );
      await store.enqueueIssue(makeIssueJob({ issueNumber: 3, delivery: "d3" }));
      await tickWith(
        T0 + 200,
        async () => {
          await beforeModelRun();
          throw new Error("should not start while A holds the place");
        },
        "worker-c"
      );
      const held2 = store.rows.find((r) => r.issueNumber === 2)!;
      const held3 = store.rows.find((r) => r.issueNumber === 3)!;
      expect(held2.state).toBe("queued");
      expect(held3.state).toBe("queued");
      expect(parseLimitWaitMarker(held2.error)?.limitName).toBe("MAX_OPEN_PRS_PER_REPO");
      const groups = await buildBoardGroups(store);
      expect(groups.needs_kick).toHaveLength(0);
      expect(groups.in_progress.some((item) => item.message?.includes("waiting on a limit"))).toBe(true);

      releaseA();
      await runA;
      expect((await store.get(1))?.state).toBe("skipped");
      expect(store.issueWorkPlaces).toHaveLength(0);

      // Both waiters were woken; one worker starts the oldest queued issue first.
      const startedAfter: number[] = [];
      const startStub = async (opts: { job: { issueNumber: number } }) => {
        await beforeModelRun();
        startedAfter.push(opts.job.issueNumber);
        return { status: "skipped", reason: "done" };
      };
      await processWorkerTick(
        store,
        makeWorkerConfig({ home, maxOpenPrsPerRepo: 1 }),
        api,
        "worker-2",
        { now: () => T0 + 500, implement: startStub as never },
        () => {}
      );
      await processWorkerTick(
        store,
        makeWorkerConfig({ home, maxOpenPrsPerRepo: 1 }),
        api,
        "worker-3",
        { now: () => T0 + 600, implement: startStub as never },
        () => {}
      );
      expect(startedAfter).toEqual([2, 3]);
      expect(started).toEqual([1]);
    });
  });

  test("cancelling a queued place-holding job releases its place and wakes a held waiter to start", async () => {
    await withWorkspace(async (home) => {
      const base = Date.now() - 1_000;
      const store = new MemoryReviewJobStore();
      const api = workerApi({ pulls: async () => [] });
      await store.enqueueIssue(makeIssueJob({ issueNumber: 1, delivery: "d1" }));
      const first = (await store.lease("worker-1", 60_000, new Date(base), WORKER_JOB_KINDS))!;
      const admitted = await store.admitIssueWork({
        jobId: first.id,
        jobKey: first.jobKey,
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 1,
        limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
        modelRunLimit: null,
        now: new Date(base),
        readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
      });
      expect(admitted.status).toBe("admitted");
      expect(store.issueWorkPlaces).toHaveLength(1);
      const marker = encodeLimitWaitMarker({
        limitName: "MAX_MODEL_RUNS_PER_24H",
        dueAtMs: base + 60_000,
        parkedAtMs: base,
        carriedError: null,
      });
      await store.parkModelRunWait(first.id, "worker-1", marker, new Date(base + 60_000), new Date(base));
      expect((await store.get(first.id))?.state).toBe("queued");

      await store.enqueueIssue(makeIssueJob({ issueNumber: 2, delivery: "d2" }));
      const waiter = (await store.lease("worker-2", 60_000, new Date(base), WORKER_JOB_KINDS))!;
      const refused = await store.admitIssueWork({
        jobId: waiter.id,
        jobKey: waiter.jobKey,
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 2,
        limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
        modelRunLimit: null,
        now: new Date(base),
        readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
      });
      expect(refused.status).toBe("wait");
      if (refused.status !== "wait") return;
      await settleModelRunLimitWait({
        store,
        row: waiter,
        leasedBy: "worker-2",
        err: new ModelRunLimitWaitError({
          limitName: refused.limitName,
          limit: refused.limit,
          dueAtMs: refused.dueAtMs,
          ...(refused.wakeToken ? { issueWorkWakeToken: refused.wakeToken } : {}),
        }),
        previousError: waiter.error,
        nowMs: base,
        logger: () => {},
      });
      const parkedWaiter = (await store.get(waiter.id))!;
      expect(parkedWaiter.state).toBe("queued");
      expect(parkedWaiter.leasedUntil).toBeGreaterThan(Date.now());

      expect(await store.cancelQueuedForIssue("kirmanak", "demo", 1)).toBe(1);
      expect(store.issueWorkPlaces).toHaveLength(0);
      const woken = (await store.get(waiter.id))!;
      expect(woken.leasedUntil).toBeLessThanOrEqual(Date.now());

      let startedIssue: number | undefined;
      await processWorkerTick(
        store,
        makeWorkerConfig({ home, maxOpenPrsPerRepo: 1 }),
        api,
        "worker-3",
        {
          now: () => Date.now() + 1_000,
          implement: (async (opts: { job: { issueNumber: number } }) => {
            await beforeModelRun();
            startedIssue = opts.job.issueNumber;
            return { status: "skipped", reason: "done" };
          }) as never,
        },
        () => {}
      );
      expect(startedIssue).toBe(2);
    });
  });

  test("a held queued issue still cancels when its label or assignee is removed", async () => {
    await withWorkspace(async (home) => {
      const store = new MemoryReviewJobStore();
      const api = workerApi({ pulls: async () => [jumiPr(1)] });
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d12" }));
      await processWorkerTick(
        store,
        makeWorkerConfig({ home, maxOpenPrsPerRepo: 1 }),
        api,
        "worker-1",
        {
          now: () => T0,
          implement: (async () => {
            await beforeModelRun();
            return { status: "skipped", reason: "done" };
          }) as never,
        },
        () => {}
      );
      expect((await store.get(1))?.state).toBe("queued");
      expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12)).toBe(1);
      const cancelled = (await store.get(1))!;
      expect(cancelled.state).toBe("cancelled");
      expect(cancelled.error).toBeNull();
    });
  });

  test("a push changing .jumi.yml wakes held issues", async () => {
    await withWorkspace(async (home) => {
      const base = Date.now() - 5_000;
      const store = new MemoryReviewJobStore();
      const api = workerApi({ pulls: async () => [jumiPr(1)] });
      let starts = 0;
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d12" }));
      await processWorkerTick(
        store,
        makeWorkerConfig({ home, maxOpenPrsPerRepo: 1 }),
        api,
        "worker-1",
        {
          now: () => base,
          implement: (async () => {
            await beforeModelRun();
            starts++;
            return { status: "skipped", reason: "done" };
          }) as never,
        },
        () => {}
      );
      expect(starts).toBe(0);
      const before = (await store.get(1))!;
      expect(before.leasedUntil).toBeGreaterThan(Date.now());

      await handleWorkerWebhookEvent(
        new TextEncoder().encode(JSON.stringify(makePushPayload({ commits: [{ modified: [".jumi.yml"] }] }))),
        "push",
        "push",
        "d-push-settings",
        {
          giteaUrl: "https://gitea.kirmanak.stream",
          allowedOrgs: ["kirmanak"],
          allowedRepos: [],
          botUsername: "jumi",
        },
        {
          queue: { enqueue: () => ({ key: "k", queued: false }) },
          review: store,
          api: api as never,
          logger: () => {},
        } as never
      );
      const after = (await store.get(1))!;
      expect(after.leasedUntil).toBeLessThanOrEqual(Date.now());
      expect(after.state).toBe("queued");
    });
  });

  test("a GitHub push changing .jumi.yml also wakes held issues", async () => {
    await withWorkspace(async (home) => {
      const base = Date.now() - 5_000;
      const store = new MemoryReviewJobStore();
      const api = workerApi({ pulls: async () => [jumiPr(1)] });
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d12" }));
      await processWorkerTick(
        store,
        makeWorkerConfig({ home, maxOpenPrsPerRepo: 1 }),
        api,
        "worker-1",
        {
          now: () => base,
          implement: (async () => {
            await beforeModelRun();
            return { status: "skipped", reason: "done" };
          }) as never,
        },
        () => {}
      );
      expect((await store.get(1))?.leasedUntil).toBeGreaterThan(Date.now());
      const response = await handleGithubWebhookEvent(
        new TextEncoder().encode(
          JSON.stringify(
            makePushPayload({
              commits: [{ modified: [".jumi.yml"] }],
              repository: makeRepo({
                html_url: "https://github.com/kirmanak/demo",
                clone_url: "https://github.com/kirmanak/demo.git",
              }),
            })
          )
        ),
        "push",
        "d-gh-push-settings",
        { giteaUrl: "https://github.com", allowedOrgs: ["kirmanak"], allowedRepos: [], botUsername: "jumi" },
        {
          review: store,
          worker: { queue: { enqueue: () => ({ key: "k", queued: false }) }, api: api as never },
          logger: () => {},
        } as never
      );
      expect(response.status).toBe(202);
      expect((await store.get(1))?.leasedUntil).toBeLessThanOrEqual(Date.now());
    });
  });

  test("a restart with a new deployment value wakes held issues", async () => {
    await withWorkspace(async (home) => {
      const store = new MemoryReviewJobStore();
      const api = workerApi({ pulls: async () => [jumiPr(1)] });
      let starts = 0;
      const run = async (nowMs: number, maxOpenPrsPerRepo: number) => {
        await processWorkerTick(
          store,
          makeWorkerConfig({ home, maxOpenPrsPerRepo }),
          api,
          `worker-${nowMs}`,
          {
            now: () => nowMs,
            implement: (async () => {
              await beforeModelRun();
              starts++;
              return { status: "skipped", reason: "done" };
            }) as never,
          },
          () => {}
        );
      };
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d12" }));
      await run(T0, 1);
      expect(starts).toBe(0);
      expect((await store.get(1))?.leasedUntil).toBe(T0 + MODEL_RUN_WINDOW_MS);
      await run(T0 + 10, 2);
      expect(starts).toBe(1);
      expect((await store.get(1))?.state).toBe("skipped");
    });
  });

  test("a close event through the webhook wakes a held issue", async () => {
    await withWorkspace(async (home) => {
      const base = Date.now() - 5_000;
      const store = new MemoryReviewJobStore();
      let pulls = [jumiPr(1)];
      const api = workerApi({ pulls: async () => pulls });
      let starts = 0;
      const tick = (nowMs: number) =>
        processWorkerTick(
          store,
          makeWorkerConfig({ home, maxOpenPrsPerRepo: 1 }),
          api,
          `worker-${nowMs}`,
          {
            now: () => nowMs,
            implement: (async () => {
              await beforeModelRun();
              starts++;
              return { status: "skipped", reason: "done" };
            }) as never,
          },
          () => {}
        );
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d12" }));
      await tick(base);
      expect(starts).toBe(0);
      expect((await store.get(1))?.leasedUntil).toBe(base + MODEL_RUN_WINDOW_MS);
      pulls = [];
      const closed = makePR({ number: 1, state: "closed", merged: true, user: makeUser({ login: "jumi" }) });
      const res = await handleWorkerWebhookEvent(
        new TextEncoder().encode(
          JSON.stringify({
            action: "merged",
            number: 1,
            pull_request: closed,
            repository: makeRepo(),
            sender: makeUser({ login: "alice" }),
          })
        ),
        "pull_request",
        "pull_request",
        "d-close-jumi",
        {
          giteaUrl: "https://gitea.kirmanak.stream",
          allowedOrgs: ["kirmanak"],
          allowedRepos: [],
          botUsername: "jumi",
        },
        {
          queue: { enqueue: () => ({ key: "k", queued: false }) },
          review: store,
          api: api as never,
          logger: () => {},
        } as never
      );
      expect(res.status).toBe(202);
      expect((await store.get(1))?.leasedUntil).toBeLessThanOrEqual(Date.now());
      await tick(Date.now() + 1_000);
      expect(starts).toBe(1);
      expect((await store.get(1))?.state).toBe("skipped");
    });
  });

  test("an incomplete open PR read follows the failure path and never counts as zero", async () => {
    let caught: unknown;
    try {
      summarizeOpenPulls([{ state: "open", user: {} }], { botUsername: "jumi", issueNumber: 12 });
    } catch (err) {
      caught = err;
    }
    expect(isIssueWorkReadError(caught)).toBe(true);
    const store = new MemoryReviewJobStore();
    await expect(
      store.admitIssueWork({
        jobId: 1,
        jobKey: "implement:kirmanak/demo#1",
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 1,
        limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
        modelRunLimit: null,
        now: new Date(T0),
        readOpenPulls: async () =>
          summarizeOpenPulls([{ state: "open", user: {} }], { botUsername: "jumi", issueNumber: 1 }),
      })
    ).rejects.toThrow("incomplete");
    expect(store.issueWorkPlaces).toHaveLength(0);
  });

  test("another limit blocking the first model start takes no place; a later run keeps its place", async () => {
    await withWorkspace(async (home) => {
      const store = new MemoryReviewJobStore();
      const api = workerApi({ pulls: async () => [] });
      await store.admitModelRun({
        jobId: 99,
        jobKey: "review:kirmanak/demo#1:sha",
        kind: "review",
        limit: 1,
        now: new Date(T0),
      });
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d12" }));
      await processWorkerTick(
        store,
        makeWorkerConfig({ home, maxOpenPrsPerRepo: 1, maxModelRunsPer24h: 1 }),
        api,
        "worker-1",
        {
          now: () => T0,
          implement: (async () => {
            await beforeModelRun();
            return { status: "skipped", reason: "done" };
          }) as never,
        },
        () => {}
      );
      const first = (await store.get(1))!;
      expect(first.state).toBe("queued");
      expect(parseLimitWaitMarker(first.error)?.limitName).toBe("MAX_MODEL_RUNS_PER_24H");
      expect(store.issueWorkPlaces).toHaveLength(0);
      expect(await store.countModelRunsInWindow(new Date(T0))).toBe(1);

      // A job that already started a model keeps its place when a later run is blocked.
      const store2 = new MemoryReviewJobStore();
      await store2.enqueueIssue(makeIssueJob({ issueNumber: 13, delivery: "d13" }));
      const api2 = workerApi({ pulls: async () => [] });
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const run = processWorkerTick(
        store2,
        makeWorkerConfig({ home, maxOpenPrsPerRepo: 1, maxModelRunsPer24h: 1 }),
        api2,
        "worker-2",
        {
          now: () => T0,
          implement: (async () => {
            await beforeModelRun();
            await gate;
            throw new Error("transfer to retry");
          }) as never,
        },
        () => {}
      );
      while (store2.modelRuns.length === 0) await new Promise((r) => setTimeout(r, 1));
      release();
      await run;
      expect(store2.issueWorkPlaces).toHaveLength(1);
      const row = store2.rows[0]!;
      row.state = "queued";
      row.leasedBy = null;
      row.leasedUntil = null;
      await processWorkerTick(
        store2,
        makeWorkerConfig({ home, maxOpenPrsPerRepo: 1, maxModelRunsPer24h: 1 }),
        api2,
        "worker-3",
        {
          now: () => T0 + 100,
          implement: (async () => {
            await beforeModelRun();
            return { status: "skipped", reason: "done" };
          }) as never,
        },
        () => {}
      );
      const kept = (await store2.get(1))!;
      expect(kept.state).toBe("queued");
      expect(parseLimitWaitMarker(kept.error)?.limitName).toBe("MAX_MODEL_RUNS_PER_24H");
      expect(store2.issueWorkPlaces).toHaveLength(1);
    });
  });

  test("with one close webhook lost, the next event starts as many issues as there is room for", async () => {
    await withWorkspace(async (home) => {
      const store = new MemoryReviewJobStore();
      let pulls = [jumiPr(1), jumiPr(2)];
      const api = workerApi({ pulls: async () => pulls });
      const implemented: number[] = [];
      const tick = async (nowMs: number, issueNumber: number) => {
        await processWorkerTick(
          store,
          makeWorkerConfig({ home, maxOpenPrsPerRepo: 2 }),
          api,
          `worker-${issueNumber}`,
          {
            now: () => nowMs,
            implement: (async (opts: { job: { issueNumber: number } }) => {
              await beforeModelRun();
              implemented.push(opts.job.issueNumber);
              return { status: "skipped", reason: "done" };
            }) as never,
          },
          () => {}
        );
      };
      await store.enqueueIssue(makeIssueJob({ issueNumber: 11, delivery: "d11" }));
      await tick(T0, 11);
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d12" }));
      await tick(T0 + 100, 12);
      expect(implemented).toEqual([]);
      const row11 = store.rows.find((r) => r.issueNumber === 11)!;
      const row12 = store.rows.find((r) => r.issueNumber === 12)!;
      expect(row11.state).toBe("queued");
      expect(row12.state).toBe("queued");

      // Both Jumi PRs are gone, but only one close event arrives.
      pulls = [];
      await store.wakeIssueWorkWaiters("kirmanak", "demo", new Date(T0 + 1_000));
      await tick(T0 + 1_000, 0);
      await tick(T0 + 1_100, 0);
      expect(implemented).toEqual([11, 12]);
    });
  });
});
