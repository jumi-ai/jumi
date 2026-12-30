import { describe, expect, test } from "bun:test";
import { makeIssueApi } from "../src/forge_fake.ts";
import { encodeLimitWaitMarker, parseLimitWaitMarker } from "../src/model_run_limit.ts";
import { settlePiCreditFailure } from "../src/pi_credit_flow.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../src/pi_opencode_go.ts";
import { encodePiCreditDeferMarker, PiCreditDeferError } from "../src/pi_pool_hold.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { MemoryReviewJobStore, PI_FRESH_PR_LOOKUP_PREFIX, WORKER_JOB_KINDS } from "../src/review_jobs.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeIssueJob, makePR, makeRepo, makeUser, makeWorkerConfig } from "./fixtures.ts";
import { withDirs } from "./harness/temp.ts";

const T0 = 70_000_000_000;

function piCatalog(): PiProfileCatalog {
  return {
    "pi-go-spark": {
      provider: PI_GO_PROVIDER_ID,
      model: PI_GO_MODEL_ID,
      effort: "high",
      endpoint: "https://opencode.ai/zen/go/v1",
      fundingPool: "go-pool",
      payer: "go-subscription",
      credentialRef: "env:EXAMPLE_GO_KEY",
      scopes: ["public"],
      sku: "contributor",
    },
  };
}

function piDeployment() {
  return { mode: "pi" as const, catalog: piCatalog(), allowlist: ["pi-go-spark"] };
}

function jumiPr(number: number, overrides: Parameters<typeof makePR>[0] = {}) {
  return makePR({
    number,
    user: makeUser({ login: "jumi" }),
    ...overrides,
  });
}

function piApi(opts: { pulls: () => Promise<unknown[]> }) {
  return makeIssueApi({
    getRepo: async () => makeRepo({ private: false }),
    getRepoFile: async () => ({ found: false }),
    listOpenPulls: async () => (await opts.pulls()) as never,
  });
}

function sentinelSeams(counters: { sessions: number; checkouts: number }, nowMs?: () => number): PiJobSeams {
  return {
    sandboxAvailable: true,
    ...(nowMs ? { nowMs } : {}),
    sessionDepsFor: async () => {
      counters.sessions++;
      throw new Error("pi session sentinel");
    },
    prepareCheckout: async () => {
      counters.checkouts++;
      throw new Error("pi checkout sentinel");
    },
  };
}

describe("Pi issue-work admission at repository limits", () => {
  test("a fresh Pi implement held at max_open_prs parks queued with the limit marker and starts no session", async () => {
    await withDirs(async (home, work) => {
      const store = new MemoryReviewJobStore();
      const api = piApi({ pulls: async () => [jumiPr(1)] });
      const counters = { sessions: 0, checkouts: 0 };
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d12" }));
      const result = await processWorkerTick(
        store,
        makeWorkerConfig({ home, workdir: work, harnessMode: "pi", maxOpenPrsPerRepo: 1 }),
        api as never,
        "worker-1",
        {
          now: () => T0,
          piDeployment: piDeployment(),
          piSeams: sentinelSeams(counters),
        },
        () => {}
      );
      expect(result).toBe("processed");
      const held = (await store.get(1))!;
      expect(held.state).toBe("queued");
      expect(held.attempt).toBe(0);
      expect(parseLimitWaitMarker(held.error)?.limitName).toBe("MAX_OPEN_PRS_PER_REPO");
      expect(counters).toEqual({ sessions: 0, checkouts: 0 });
      expect(store.modelRuns).toHaveLength(0);
      expect(store.issueWorkPlaces).toHaveLength(0);
    });
  });

  test("an existing-PR Pi implement takes no place and records no new-issue start", async () => {
    await withDirs(async (home, work) => {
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
      const api = piApi({ pulls: async () => [existing] });
      const counters = { sessions: 0, checkouts: 0 };
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "existing" }));
      const result = await processWorkerTick(
        store,
        makeWorkerConfig({ home, workdir: work, harnessMode: "pi", maxOpenPrsPerRepo: 1 }),
        api as never,
        "worker-1",
        {
          now: () => T0,
          piDeployment: piDeployment(),
          piSeams: { ...sentinelSeams(counters), workdirForWorker: work },
        },
        () => {}
      );
      expect(result).toBe("processed");
      expect(counters.sessions).toBe(1);
      expect(store.issueWorkPlaces).toHaveLength(0);
      const runs = store.modelRuns.filter((row) => row.jobId === 1);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.newIssueStart).toBe(false);
      expect(runs[0]?.owner).toBe("kirmanak");
      expect(runs[0]?.repo).toBe("demo");
      expect(runs[0]?.issueNumber).toBe(12);
    });
  });

  test("a Pi open PR lookup failure follows the existing lookup retry path instead of counting zero", async () => {
    await withDirs(async (home, work) => {
      const base = Date.now() - 5_000;
      const store = new MemoryReviewJobStore();
      const api = piApi({
        pulls: async () => {
          throw new Error("open PR lookup failed");
        },
      });
      const counters = { sessions: 0, checkouts: 0 };
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d12" }));
      const result = await processWorkerTick(
        store,
        makeWorkerConfig({ home, workdir: work, harnessMode: "pi", maxOpenPrsPerRepo: 1 }),
        api as never,
        "worker-1",
        {
          now: () => base,
          piDeployment: piDeployment(),
          piSeams: sentinelSeams(counters, () => base),
        },
        () => {}
      );
      expect(result).toBe("processed");
      const row = (await store.get(1))!;
      expect(row.state).toBe("queued");
      expect(row.error?.startsWith(PI_FRESH_PR_LOOKUP_PREFIX)).toBe(true);
      expect(counters).toEqual({ sessions: 0, checkouts: 0 });
      expect(store.issueWorkPlaces).toHaveLength(0);
    });
  });

  test("a Pi credit deferral before the first model run releases the fresh place and wakes a waiter", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob({ issueNumber: 1, delivery: "d1" }));
    const holder = (await store.lease("worker-1", 60_000, new Date(T0), WORKER_JOB_KINDS))!;
    const admitted = await store.admitIssueWork({
      jobId: holder.id,
      jobKey: holder.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 1,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(T0),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(admitted.status).toBe("admitted");
    await store.enqueueIssue(makeIssueJob({ issueNumber: 2, delivery: "d2" }));
    const waiter = (await store.lease("worker-2", 60_000, new Date(T0), WORKER_JOB_KINDS))!;
    const refused = await store.admitIssueWork({
      jobId: waiter.id,
      jobKey: waiter.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 2,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(T0),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(refused.status).toBe("wait");
    if (refused.status !== "wait") return;
    const waitMarker = encodeLimitWaitMarker({
      limitName: "MAX_OPEN_PRS_PER_REPO",
      dueAtMs: T0 + 24 * 60 * 60 * 1000,
      parkedAtMs: T0,
      carriedError: null,
    });
    await store.parkModelRunWait(waiter.id, "worker-2", waitMarker, new Date(T0 + 24 * 60 * 60 * 1000), new Date(T0), {
      ...(refused.wakeToken ? { issueWorkWakeToken: refused.wakeToken } : {}),
    });
    const untilMs = T0 + 10_000;
    const err = new PiCreditDeferError({
      kind: "hold",
      untilMs,
      pool: "go-pool",
      marker: encodePiCreditDeferMarker({ untilMs, pool: "go-pool" }),
      attempted: false,
      generation: 0,
    });
    const outcome = await settlePiCreditFailure({
      store: store as never,
      row: holder,
      leasedBy: "worker-1",
      err,
      nowMs: T0,
      logger: () => {},
      role: "worker",
    });
    expect(outcome).toBe("handled");
    expect((await store.get(holder.id))?.state).toBe("queued");
    expect(store.issueWorkPlaces).toHaveLength(0);
    expect((await store.get(waiter.id))?.leasedUntil).toBeLessThanOrEqual(T0);
  });
});
