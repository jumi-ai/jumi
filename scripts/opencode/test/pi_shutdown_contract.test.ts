import { expect, test } from "bun:test";
import { encodePiFinalRetryMarker, parsePiFinalRetryMarker } from "../src/pi_final_retry.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import { runPiPromptWithAbort } from "../src/pi_prompt_abort.ts";
import { piShutdownInterruptsJob, releasePiShutdownLease } from "../src/pi_shutdown_contract.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { makeIssueJob, makeJob } from "./fixtures.ts";
import { makeLoopback } from "./harness/loopback.ts";
import {
  failureStatusCalls,
  githubFollowUpApi,
  githubPiConfigs,
  githubReviewApi,
  makeAbortLoopback,
  runGithubPiFollowUp,
  runGithubPiReview,
  SHUTDOWN_HEAD,
  SHUTDOWN_OTHER_HEAD,
  withShutdownFollowUpWorkspace,
  withShutdownReviewWorkspace,
} from "./harness/pi_shutdown.ts";
import { withTempDirs } from "./harness/temp.ts";

test("shutdown release predicate only scopes GitHub one-shot process shutdown", () => {
  const signal = new AbortController();
  expect(piShutdownInterruptsJob({ processShutdownSignal: signal.signal, forgeKind: "github", kind: "review" })).toBe(
    false
  );
  signal.abort();
  expect(piShutdownInterruptsJob({ processShutdownSignal: signal.signal, forgeKind: "github", kind: "review" })).toBe(
    true
  );
  expect(
    piShutdownInterruptsJob({ processShutdownSignal: signal.signal, forgeKind: "github", kind: "follow-up" })
  ).toBe(true);
  expect(
    piShutdownInterruptsJob({ processShutdownSignal: signal.signal, forgeKind: "github", kind: "implement" })
  ).toBe(false);
  expect(piShutdownInterruptsJob({ processShutdownSignal: signal.signal, forgeKind: "gitea", kind: "review" })).toBe(
    false
  );
});

test("prompt rejection still waits for the abort to settle before returning", async () => {
  await withTempDirs(["jumi-pi-prompt-abort-"], async (scratch) => {
    const gate = Promise.withResolvers<void>();
    let abortSettled = false;
    const controller = new AbortController();
    const session = {
      prompt: async () => {
        await Promise.resolve();
        throw new Error("Request aborted");
      },
      abort: async () => {
        await gate.promise;
        abortSettled = true;
      },
    };
    const run = runPiPromptWithAbort({
      session,
      prompt: "hello",
      scratchDir: scratch,
      abortSignal: controller.signal,
      timeoutMs: 5_000,
    });
    controller.abort();
    let settled = false;
    void run.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await Bun.sleep(10);
    expect(settled).toBe(false);
    expect(abortSettled).toBe(false);
    gate.resolve();
    await expect(run).rejects.toThrow("Request aborted");
    expect(abortSettled).toBe(true);
  });
});

test("strict shutdown release rereads refusal/rollback and never duplicates a lost ack", async () => {
  const makeStore = async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: SHUTDOWN_HEAD, prNumber: 7 }));
    const leased = await store.lease("probe", 60_000);
    return { store, id: leased!.id };
  };
  const logs: string[] = [];
  {
    const { store, id } = await makeStore();
    let calls = 0;
    store.shutdownRelease = async () => {
      calls++;
      return false;
    };
    const readCalls: number[] = [];
    const originalGet = store.get.bind(store);
    store.get = async (jobId) => {
      readCalls.push(jobId);
      return originalGet(jobId);
    };
    const outcome = await releasePiShutdownLease({
      store,
      id,
      jobKey: "review:kirmanak/demo#7",
      leasedBy: "probe",
      logger: (m) => logs.push(m),
    });
    expect(outcome).toBe("still-leased");
    expect(calls).toBe(1);
    expect(readCalls).toEqual([id]);
    expect((await originalGet(id))?.state).toBe("leased");
  }
  {
    const { store, id } = await makeStore();
    let calls = 0;
    store.shutdownRelease = async () => {
      calls++;
      throw new Error("rollback");
    };
    const outcome = await releasePiShutdownLease({
      store,
      id,
      jobKey: "review:kirmanak/demo#7",
      leasedBy: "probe",
      logger: (m) => logs.push(m),
    });
    expect(outcome).toBe("still-leased");
    expect(calls).toBe(1);
    expect((await store.get(id))?.state).toBe("leased");
  }
  {
    const { store, id } = await makeStore();
    const original = store.shutdownRelease.bind(store);
    let calls = 0;
    store.shutdownRelease = async (jobId, leasedBy, now) => {
      calls++;
      await original(jobId, leasedBy, now);
      throw new Error("lost ack");
    };
    const outcome = await releasePiShutdownLease({
      store,
      id,
      jobKey: "review:kirmanak/demo#7",
      leasedBy: "probe",
      logger: (m) => logs.push(m),
    });
    expect(outcome).toBe("settled");
    expect(calls).toBe(1);
    expect((await store.get(id))?.state).toBe("queued");
    expect(await store.getJobReclaimTotals()).toContainEqual({
      kind: "review",
      reason: "shutdown_released",
      count: 1,
      leasedSeconds: expect.any(Number),
    });
  }
});

test("shutdownRelease refuses a cancelled row", async () => {
  const store = new MemoryReviewJobStore();
  await store.enqueue(makeJob());
  const leased = await store.lease("probe", 60_000);
  expect(await store.cancelQueuedForPull("kirmanak", "demo", 7)).toBe(0);
  expect(await store.isCancelRequested(leased!.id)).toBe(true);
  expect(await store.shutdownRelease(leased!.id, "probe")).toBe(false);
  const row = await store.get(leased!.id);
  expect(row?.state).toBe("leased");
  expect(row?.cancelRequested).toBe(true);
  expect(await store.getJobReclaimTotals()).toEqual([]);
});

test("pi github review SIGTERM mid-prompt holds the lease until the child stops, releases the same row, then redispatches once", async () => {
  await withShutdownReviewWorkspace(async (home, work, checkout) => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: SHUTDOWN_HEAD, prNumber: 7 }));
    const api = githubReviewApi();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    const seams: PiJobSeams = {
      sessionDepsFor: async () => {
        const { runtime, model } = await makeAbortLoopback(() => started.resolve(), {
          abortText: "Request was aborted",
          holdAbortUntil: hold.promise,
        });
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      workdirForReview: checkout,
      sandboxAvailable: true,
    };
    const run = runGithubPiReview({
      store,
      home,
      work,
      api,
      seams,
      abortSignal: controller.signal,
    });
    await started.promise;
    controller.abort();
    await Bun.sleep(10);
    // The child has not stopped yet: the lease must still be held.
    expect((await store.get(1))?.state).toBe("leased");
    expect((await store.get(1))?.leasedBy).toBe("probe");
    expect(await store.getJobReclaimTotals()).toEqual([]);
    hold.resolve();
    const result = await run;
    expect(result.exitCode).toBe(0);
    const row = await store.get(1);
    expect(row?.id).toBe(1);
    expect(row?.state).toBe("queued");
    expect(row?.attempt).toBe(0);
    expect(row?.error).toBeNull();
    expect(api.callsTo("createPullReview")).toEqual([]);
    expect(failureStatusCalls(api)).toEqual([]);
    expect(await store.getJobReclaimTotals()).toContainEqual({
      kind: "review",
      reason: "shutdown_released",
      count: 1,
      leasedSeconds: expect.any(Number),
    });

    // One redispatch on the same row completes cleanly.
    const redispatchSeams: PiJobSeams = {
      sessionDepsFor: async () => {
        const { runtime, model } = await makeLoopback("jumi-pi-shutdown-redispatch-review", [
          { tool: "jumi_set_verdict", args: { state: "success" } },
        ]);
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      workdirForReview: checkout,
      sandboxAvailable: true,
    };
    const second = await runGithubPiReview({ store, home, work, api, seams: redispatchSeams });
    expect(second.exitCode).toBe(0);
    expect((await store.get(1))?.state).toBe("succeeded");
    expect(api.callsTo("createPullReview")).toHaveLength(1);
    expect(failureStatusCalls(api)).toEqual([]);
  });
}, 30_000);

test("pi github green-CI feedback follow-up SIGTERM mid-prompt holds the lease, releases the same row, then redispatches once", async () => {
  await withShutdownFollowUpWorkspace(async (home, work, workerDir) => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: SHUTDOWN_HEAD, delivery: "d1" }));
    const api = githubFollowUpApi();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    const seams: PiJobSeams = {
      sessionDepsFor: async () => {
        const { runtime, model } = await makeAbortLoopback(() => started.resolve(), {
          abortText: "Request aborted",
          holdAbortUntil: hold.promise,
        });
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      workdirForWorker: workerDir,
      sandboxAvailable: true,
    };
    const run = runGithubPiFollowUp({ store, home, work, api, seams, abortSignal: controller.signal });
    await started.promise;
    controller.abort();
    await Bun.sleep(10);
    expect((await store.get(1))?.state).toBe("leased");
    expect((await store.get(1))?.leasedBy).toBe("probe");
    expect(await store.getJobReclaimTotals()).toEqual([]);
    hold.resolve();
    const result = await run;
    expect(result.exitCode).toBe(0);
    const row = await store.get(1);
    expect(row?.state).toBe("queued");
    expect(row?.attempt).toBe(0);
    expect(row?.error).toBeNull();
    expect(api.callsTo("updatePullRequestBody")).toEqual([]);
    expect(api.callsTo("createIssueComment")).toEqual([]);
    expect(failureStatusCalls(api)).toEqual([]);
    expect(await store.getJobReclaimTotals()).toContainEqual({
      kind: "follow-up",
      reason: "shutdown_released",
      count: 1,
      leasedSeconds: expect.any(Number),
    });

    const nextWorkerDir = `${work}/worker-redispatch`;
    await Bun.write(`${nextWorkerDir}/README.md`, "seed\n");
    const redispatchSeams: PiJobSeams = {
      sessionDepsFor: async () => {
        const { runtime, model } = await makeLoopback("jumi-pi-shutdown-redispatch-followup", [
          { tool: "jumi_no_changes", args: { reason: "Nothing to change. Tree is clean." } },
        ]);
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      workdirForWorker: nextWorkerDir,
      sandboxAvailable: true,
    };
    const second = await runGithubPiFollowUp({ store, home, work, api, seams: redispatchSeams });
    expect(second.exitCode).toBe(0);
    const after = await store.get(1);
    expect(after?.state).toBe("skipped");
    expect(failureStatusCalls(api)).toEqual([]);
  });
}, 30_000);

test("a result committed before release is recovered through publication, never released", async () => {
  await withShutdownReviewWorkspace(async (home, work, checkout) => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: SHUTDOWN_HEAD, prNumber: 7 }));
    const api = githubReviewApi();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    let committed = false;
    store.shutdownRelease = async () => {
      if (!committed) {
        committed = true;
        await store.saveResult(1, "probe", {
          kind: "markdown",
          markdown: `### Jumi review\n\nReviewed commit: \`${SHUTDOWN_HEAD}\`\n\nLooks good\n<!-- jumi-check: success -->`,
          runner: "pi:pi-go-spark",
        });
      }
      return false;
    };
    const seams: PiJobSeams = {
      sessionDepsFor: async () => {
        const { runtime, model } = await makeAbortLoopback(() => started.resolve(), { abortText: "Request aborted" });
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      workdirForReview: checkout,
      sandboxAvailable: true,
    };
    const run = runGithubPiReview({ store, home, work, api, seams, abortSignal: controller.signal });
    await started.promise;
    controller.abort();
    const result = await run;
    expect(result.exitCode).toBe(0);
    const row = await store.get(1);
    expect(row?.state).toBe("succeeded");
    expect(api.callsTo("createPullReview")).toHaveLength(1);
    expect(await store.getJobReclaimTotals()).toEqual([]);
  });
}, 30_000);

test("the same SDK abort error without process shutdown never releases", async () => {
  await withShutdownReviewWorkspace(async (home, work, checkout) => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: SHUTDOWN_HEAD, prNumber: 7 }));
    const api = githubReviewApi();
    const seams: PiJobSeams = {
      sessionDepsFor: async () => {
        const { runtime, model } = await makeAbortLoopback(() => undefined, {
          abortText: "Request was aborted",
          autoFinish: true,
        });
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      workdirForReview: checkout,
      sandboxAvailable: true,
    };
    const result = await runGithubPiReview({ store, home, work, api, seams });
    expect(result.exitCode).toBe(0);
    const row = await store.get(1);
    expect(row?.error ?? "").not.toBeNull();
    expect(row?.error ?? "").toMatch(/retry|aborted/i);
    expect(await store.getJobReclaimTotals()).toEqual([]);
  });
}, 30_000);

test("a stream error on abort still takes the shutdown release path", async () => {
  await withShutdownReviewWorkspace(async (home, work, checkout) => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: SHUTDOWN_HEAD, prNumber: 7 }));
    const api = githubReviewApi();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const seams: PiJobSeams = {
      sessionDepsFor: async () => {
        const { runtime, model } = await makeAbortLoopback(() => started.resolve(), {
          abortText: "Request aborted",
          abortMode: "error",
        });
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      workdirForReview: checkout,
      sandboxAvailable: true,
    };
    const run = runGithubPiReview({ store, home, work, api, seams, abortSignal: controller.signal });
    await started.promise;
    controller.abort();
    const result = await run;
    expect(result.exitCode).toBe(0);
    const row = await store.get(1);
    expect(row?.state).toBe("queued");
    expect(row?.error).toBeNull();
    expect(failureStatusCalls(api)).toEqual([]);
    expect(await store.getJobReclaimTotals()).toContainEqual({
      kind: "review",
      reason: "shutdown_released",
      count: 1,
      leasedSeconds: expect.any(Number),
    });
  });
}, 30_000);

test("a rejecting stream on abort still takes the shutdown release path", async () => {
  await withShutdownReviewWorkspace(async (home, work, checkout) => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: SHUTDOWN_HEAD, prNumber: 7 }));
    const api = githubReviewApi();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const seams: PiJobSeams = {
      sessionDepsFor: async () => {
        const { runtime, model } = await makeAbortLoopback(() => started.resolve(), {
          abortText: "Request aborted",
          rejectStreamOnAbort: true,
        });
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      workdirForReview: checkout,
      sandboxAvailable: true,
    };
    const run = runGithubPiReview({ store, home, work, api, seams, abortSignal: controller.signal });
    await started.promise;
    controller.abort();
    const result = await run;
    expect(result.exitCode).toBe(0);
    const row = await store.get(1);
    expect(row?.state).toBe("queued");
    expect(row?.error).toBeNull();
    expect(failureStatusCalls(api)).toEqual([]);
    expect(await store.getJobReclaimTotals()).toContainEqual({
      kind: "review",
      reason: "shutdown_released",
      count: 1,
      leasedSeconds: expect.any(Number),
    });
  });
}, 30_000);

test("final-retry review SIGTERM restores the pending marker and reruns without spending the final attempt", async () => {
  await withShutdownReviewWorkspace(async (home, work, checkout) => {
    const store = new MemoryReviewJobStore();
    const nowMs = Date.now();
    const pending = {
      phase: "pending" as const,
      count: 8,
      firstFailAt: nowMs - 10 * 60 * 1000,
      dueAt: nowMs - 1_000,
      latestAt: nowMs + 30 * 60 * 1000,
      status: 503,
      cause: "provider HTTP 503",
    };
    await store.enqueue(makeJob({ headSha: SHUTDOWN_HEAD, prNumber: 7, delivery: "final-retry-1" }));
    const seed = await store.lease("seed", 60_000, new Date(nowMs - 60_000));
    expect(seed?.id).toBe(1);
    expect(
      await store.requeueInfra(
        1,
        "seed",
        0,
        encodePiFinalRetryMarker(pending),
        new Date(nowMs - 1_000),
        null,
        undefined
      )
    ).toBe(true);
    const api = githubReviewApi();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    const seams: PiJobSeams = {
      sessionDepsFor: async () => {
        const { runtime, model } = await makeAbortLoopback(() => started.resolve(), {
          abortText: "Request was aborted",
          holdAbortUntil: hold.promise,
        });
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      workdirForReview: checkout,
      sandboxAvailable: true,
    };
    const run = runGithubPiReview({ store, home, work, api, seams, abortSignal: controller.signal });
    await started.promise;
    controller.abort();
    await Bun.sleep(10);
    expect((await store.get(1))?.state).toBe("leased");
    hold.resolve();
    const result = await run;
    expect(result.exitCode).toBe(0);
    const row = await store.get(1);
    expect(row?.state).toBe("queued");
    expect(row?.attempt).toBe(0);
    expect(row?.resultMarkdown).toBeNull();
    expect(row?.resultReason).toBeNull();
    const restored = parsePiFinalRetryMarker(row?.error);
    expect(restored).toEqual(pending);
    expect(api.callsTo("createPullReview")).toEqual([]);
    expect(failureStatusCalls(api)).toEqual([]);
    expect(await store.getJobReclaimTotals()).toContainEqual({
      kind: "review",
      reason: "shutdown_released",
      count: 1,
      leasedSeconds: expect.any(Number),
    });

    const successSeams: PiJobSeams = {
      sessionDepsFor: async () => {
        const { runtime, model } = await makeLoopback("jumi-pi-shutdown-redispatch-final", [
          { tool: "jumi_set_verdict", args: { state: "success" } },
        ]);
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      workdirForReview: checkout,
      sandboxAvailable: true,
    };
    const second = await runGithubPiReview({ store, home, work, api, seams: successSeams });
    expect(second.exitCode).toBe(0);
    expect((await store.get(1))?.state).toBe("succeeded");
    expect(api.callsTo("createPullReview")).toHaveLength(1);
    expect(failureStatusCalls(api)).toEqual([]);
  });
}, 30_000);

async function seedDueFinalRetryReview(store: MemoryReviewJobStore) {
  const nowMs = Date.now();
  const pending = {
    phase: "pending" as const,
    count: 8,
    firstFailAt: nowMs - 10 * 60 * 1000,
    dueAt: nowMs - 1_000,
    latestAt: nowMs + 30 * 60 * 1000,
    status: 503,
    cause: "provider HTTP 503",
  };
  await store.enqueue(makeJob({ headSha: SHUTDOWN_HEAD, prNumber: 7, delivery: "final-retry-1" }));
  const seed = await store.lease("seed", 60_000, new Date(nowMs - 60_000));
  expect(seed?.id).toBe(1);
  expect(
    await store.requeueInfra(1, "seed", 0, encodePiFinalRetryMarker(pending), new Date(nowMs - 1_000), null, undefined)
  ).toBe(true);
  return pending;
}

test("final-retry review SIGTERM retries once and releases pending after a transient restore failure", async () => {
  await withShutdownReviewWorkspace(async (home, work, checkout) => {
    const store = new MemoryReviewJobStore();
    const pending = await seedDueFinalRetryReview(store);
    const originalRestore = store.restoreFinalRetryMarker.bind(store);
    let restoreCalls = 0;
    store.restoreFinalRetryMarker = async (id, leasedBy, fromMarker, toMarker) => {
      restoreCalls++;
      if (restoreCalls === 1) throw new Error("transient pooler drop");
      return originalRestore(id, leasedBy, fromMarker, toMarker);
    };
    const api = githubReviewApi();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const seams: PiJobSeams = {
      sessionDepsFor: async () => {
        const { runtime, model } = await makeAbortLoopback(() => started.resolve(), {
          abortText: "Request was aborted",
        });
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      workdirForReview: checkout,
      sandboxAvailable: true,
    };
    const run = runGithubPiReview({ store, home, work, api, seams, abortSignal: controller.signal });
    await started.promise;
    controller.abort();
    const result = await run;
    expect(result.exitCode).toBe(0);
    expect(restoreCalls).toBe(2);
    const row = await store.get(1);
    expect(row?.state).toBe("queued");
    expect(row?.resultMarkdown).toBeNull();
    expect(row?.resultReason).toBeNull();
    expect(parsePiFinalRetryMarker(row?.error)).toEqual(pending);
    expect(parsePiFinalRetryMarker(row?.error)?.phase).toBe("pending");
    expect(api.callsTo("createPullReview")).toEqual([]);
    expect(failureStatusCalls(api)).toEqual([]);
    expect(await store.getJobReclaimTotals()).toContainEqual({
      kind: "review",
      reason: "shutdown_released",
      count: 1,
      leasedSeconds: expect.any(Number),
    });
  });
}, 30_000);

test("final-retry review SIGTERM exits nonzero without releasing when the pending restore stays unconfirmed", async () => {
  await withShutdownReviewWorkspace(async (home, work, checkout) => {
    const store = new MemoryReviewJobStore();
    await seedDueFinalRetryReview(store);
    let restoreCalls = 0;
    store.restoreFinalRetryMarker = async () => {
      restoreCalls++;
      throw new Error("postgres unavailable");
    };
    const api = githubReviewApi();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const seams: PiJobSeams = {
      sessionDepsFor: async () => {
        const { runtime, model } = await makeAbortLoopback(() => started.resolve(), {
          abortText: "Request was aborted",
        });
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      workdirForReview: checkout,
      sandboxAvailable: true,
    };
    const run = runGithubPiReview({ store, home, work, api, seams, abortSignal: controller.signal });
    await started.promise;
    controller.abort();
    const result = await run;
    expect(result.exitCode).toBe(1);
    expect(restoreCalls).toBe(2);
    const row = await store.get(1);
    expect(row?.state).toBe("leased");
    expect(row?.leasedBy).toBe("probe");
    expect(row?.resultMarkdown).toBeNull();
    expect(row?.resultReason).toBeNull();
    expect(parsePiFinalRetryMarker(row?.error)?.phase).toBe("spent");
    expect(api.callsTo("createPullReview")).toEqual([]);
    expect(failureStatusCalls(api)).toEqual([]);
    expect(await store.getJobReclaimTotals()).toEqual([]);
  });
}, 30_000);

test("cancellation requested mid-prompt refuses shutdown release and settles cancelled on reclaim", async () => {
  await withShutdownReviewWorkspace(async (home, work, checkout) => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: SHUTDOWN_HEAD, prNumber: 7 }));
    const api = githubReviewApi();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    const seams: PiJobSeams = {
      sessionDepsFor: async () => {
        const { runtime, model } = await makeAbortLoopback(() => started.resolve(), {
          abortText: "Request was aborted",
          holdAbortUntil: hold.promise,
        });
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      workdirForReview: checkout,
      sandboxAvailable: true,
    };
    const run = runGithubPiReview({ store, home, work, api, seams, abortSignal: controller.signal });
    await started.promise;
    await store.cancelQueuedForPull("kirmanak", "demo", 7);
    controller.abort();
    hold.resolve();
    const result = await run;
    expect(result.exitCode).toBe(1);
    const row = await store.get(1);
    expect(row?.state).toBe("leased");
    expect(row?.cancelRequested).toBe(true);
    expect(await store.getJobReclaimTotals()).toEqual([]);
    expect(api.callsTo("createPullReview")).toEqual([]);
    expect(failureStatusCalls(api)).toEqual([]);

    const reclaimed = await store.reclaimExpired(3, new Date((row?.leasedUntil ?? Date.now()) + 1_000), 1_000);
    expect(reclaimed.requeued).toEqual([]);
    expect(reclaimed.publish).toEqual([]);
    expect((await store.get(1))?.state).toBe("cancelled");
    expect(await store.getJobReclaimTotals()).toEqual([]);
    expect(api.callsTo("createPullReview")).toEqual([]);
    expect(failureStatusCalls(api)).toEqual([]);
  });
}, 30_000);

test("ownership loss mid-prompt skips shutdown release and honors the new owner", async () => {
  await withShutdownReviewWorkspace(async (home, work, checkout) => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: SHUTDOWN_HEAD, prNumber: 7 }));
    const api = githubReviewApi();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    const seams: PiJobSeams = {
      sessionDepsFor: async () => {
        const { runtime, model } = await makeAbortLoopback(() => started.resolve(), {
          abortText: "Request was aborted",
          holdAbortUntil: hold.promise,
        });
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      workdirForReview: checkout,
      sandboxAvailable: true,
    };
    const run = runGithubPiReview({ store, home, work, api, seams, abortSignal: controller.signal });
    await started.promise;
    expect(await store.expireLease(1, "probe", new Date(Date.now() - 60_000))).toBe(true);
    const reclaimed = await store.reclaimExpired(3, new Date(), 30_000);
    expect(reclaimed.requeued).toHaveLength(1);
    const taken = await store.lease("other-owner", 60_000);
    expect(taken?.leasedBy).toBe("other-owner");
    controller.abort();
    hold.resolve();
    const result = await run;
    expect(result.exitCode).toBe(0);
    const row = await store.get(1);
    expect(row?.state).toBe("leased");
    expect(row?.leasedBy).toBe("other-owner");
    expect(row?.resultMarkdown).toBeNull();
    expect(row?.resultReason).toBeNull();
    expect(await store.getJobReclaimTotals()).not.toContainEqual(
      expect.objectContaining({ reason: "shutdown_released" })
    );
    expect(api.callsTo("createPullReview")).toEqual([]);
    expect(failureStatusCalls(api)).toEqual([]);
  });
}, 30_000);

test("head change mid-prompt releases the same row and the next run settles skipped without failure", async () => {
  await withShutdownReviewWorkspace(async (home, work, checkout) => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: SHUTDOWN_HEAD, prNumber: 7 }));
    const state = { head: SHUTDOWN_HEAD };
    const api = githubReviewApi(state);
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    const seams: PiJobSeams = {
      sessionDepsFor: async () => {
        const { runtime, model } = await makeAbortLoopback(() => started.resolve(), {
          abortText: "Request was aborted",
          holdAbortUntil: hold.promise,
        });
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      workdirForReview: checkout,
      sandboxAvailable: true,
    };
    const run = runGithubPiReview({ store, home, work, api, seams, abortSignal: controller.signal });
    await started.promise;
    state.head = SHUTDOWN_OTHER_HEAD;
    controller.abort();
    hold.resolve();
    const result = await run;
    expect(result.exitCode).toBe(0);
    const row = await store.get(1);
    expect(row?.state).toBe("queued");
    expect(row?.error).toBeNull();
    expect(api.callsTo("createPullReview")).toEqual([]);
    expect(failureStatusCalls(api)).toEqual([]);
    expect(await store.getJobReclaimTotals()).toContainEqual({
      kind: "review",
      reason: "shutdown_released",
      count: 1,
      leasedSeconds: expect.any(Number),
    });

    const nextSeams: PiJobSeams = {
      sessionDepsFor: async () => {
        const { runtime, model } = await makeLoopback("jumi-pi-shutdown-head-change", [
          { tool: "jumi_set_verdict", args: { state: "success" } },
        ]);
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      workdirForReview: checkout,
      sandboxAvailable: true,
    };
    const next = await runGithubPiReview({ store, home, work, api, seams: nextSeams });
    expect(next.exitCode).toBe(0);
    const after = await store.get(1);
    expect(after?.state).toBe("skipped");
    expect(api.callsTo("createPullReview")).toEqual([]);
    expect(failureStatusCalls(api)).toEqual([]);
  });
}, 30_000);

test("the helper runner options stay wired to the GitHub Pi configs", () => {
  const { engineConfig, workerConfig } = githubPiConfigs("/home", "/work");
  expect(engineConfig.forge).toBe("github");
  expect(engineConfig.harnessMode).toBe("pi");
  expect(workerConfig.forge).toBe("github");
  expect(workerConfig.harnessMode).toBe("pi");
});
