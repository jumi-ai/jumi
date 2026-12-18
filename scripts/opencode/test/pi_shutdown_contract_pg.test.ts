import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { encodePiFinalRetryMarker } from "../src/pi_final_retry.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { makeIssueJob, makeJob } from "./fixtures.ts";
import { makeLoopback } from "./harness/loopback.ts";
import {
  failureStatusCalls,
  githubFollowUpApi,
  githubReviewApi,
  makeAbortLoopback,
  runGithubPiFollowUp,
  runGithubPiReview,
  SHUTDOWN_HEAD,
  withShutdownFollowUpWorkspace,
  withShutdownReviewWorkspace,
} from "./harness/pi_shutdown.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

describePg("pi shutdown contract against real postgres", () => {
  let sql!: SqlClient;
  let store!: PgReviewJobStore;

  beforeAll(async () => {
    if (!pgDatabaseUrl) return;
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgReviewJobStore(sql);
    await store.migrate();
  });

  afterAll(async () => {
    await (sql as SqlClient | undefined)?.close?.();
  });

  beforeEach(async () => {
    if (!pgDatabaseUrl) return;
    await sql.unsafe(
      `TRUNCATE review_jobs, jumi_job_reclaims, issue_skip_latches, router_sits, review_handover_pending,
        pr_writer_provenance, pr_publication_intents, jumi_run_usage, jumi_review_suggestions,
        jumi_review_findings, role_gates, runner_cooldowns, follow_up_wake_causes RESTART IDENTITY`
    );
  });

  test("shutdownRelease refuses a cancelled row and records no reclaim", async () => {
    await store.enqueue(makeJob({ headSha: SHUTDOWN_HEAD, prNumber: 7 }));
    const leased = await store.lease("probe", 60_000);
    expect(leased?.id).toBe(1);
    expect(await store.cancelQueuedForPull("kirmanak", "demo", 7)).toBe(0);
    expect(await store.isCancelRequested(leased!.id)).toBe(true);
    expect(await store.shutdownRelease(leased!.id, "probe")).toBe(false);
    const row = await store.get(leased!.id);
    expect(row?.state).toBe("leased");
    expect(row?.cancelRequested).toBe(true);
    expect(await store.getJobReclaimTotals()).toEqual([]);
  });

  test("restoreFinalRetryMarker restores the pending marker only under the lease fence", async () => {
    const t = Date.now() - 1_000;
    const spent = encodePiFinalRetryMarker({
      phase: "spent",
      count: 8,
      firstFailAt: t - 60_000,
      dueAt: t,
      latestAt: t + 30 * 60_000,
      status: 503,
      cause: "provider HTTP 503",
    });
    const pending = encodePiFinalRetryMarker({
      phase: "pending",
      count: 8,
      firstFailAt: t - 60_000,
      dueAt: t,
      latestAt: t + 30 * 60_000,
      status: 503,
      cause: "provider HTTP 503",
    });
    await store.enqueue(makeJob({ headSha: SHUTDOWN_HEAD, prNumber: 7 }));
    const seed = await store.lease("seed", 60_000, new Date(t - 1_000));
    expect(seed?.id).toBe(1);
    expect(await store.requeueInfra(seed!.id, "seed", 0, spent, new Date(t), null, undefined)).toBe(true);
    const leased = await store.lease("probe", 60_000, new Date(t + 1));
    expect(leased?.id).toBe(1);
    expect(await store.restoreFinalRetryMarker(leased!.id, "other", spent, pending)).toBe(false);
    expect(await store.restoreFinalRetryMarker(leased!.id, "probe", pending, spent)).toBe(false);
    expect(await store.restoreFinalRetryMarker(leased!.id, "probe", spent, pending)).toBe(true);
    const leasedAgain = await store.get(leased!.id);
    expect(leasedAgain?.state).toBe("leased");
    expect(leasedAgain?.error).toBe(pending);
    expect(await store.shutdownRelease(leased!.id, "probe")).toBe(true);
    const queued = await store.get(leased!.id);
    expect(queued?.state).toBe("queued");
    expect(queued?.error).toBe(pending);
    expect(await store.getJobReclaimTotals()).toContainEqual({
      kind: "review",
      reason: "shutdown_released",
      count: 1,
      leasedSeconds: expect.any(Number),
    });
  });

  test("pi github review SIGTERM mid-prompt releases the same row with one durable reclaim", async () => {
    await withShutdownReviewWorkspace(async (home, work, checkout) => {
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
      controller.abort();
      await Bun.sleep(10);
      expect((await store.get(1))?.state).toBe("leased");
      expect((await store.get(1))?.leasedBy).toBe("probe");
      hold.resolve();
      const result = await run;
      expect(result.exitCode).toBe(0);
      const row = await store.get(1);
      expect(row?.state).toBe("queued");
      expect(row?.attempt).toBe(0);
      expect(row?.error).toBeNull();
      expect(api.callsTo("createPullReview")).toEqual([]);
      expect(failureStatusCalls(api)).toEqual([]);
      const reopened = new PgReviewJobStore(sql);
      expect(await reopened.getJobReclaimTotals()).toContainEqual({
        kind: "review",
        reason: "shutdown_released",
        count: 1,
        leasedSeconds: expect.any(Number),
      });

      const redispatchSeams: PiJobSeams = {
        sessionDepsFor: async () => {
          const { runtime, model } = await makeLoopback("jumi-pi-shutdown-pg-review", [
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

  test("pi github green-CI feedback follow-up SIGTERM mid-prompt releases the same row with one durable reclaim", async () => {
    await withShutdownFollowUpWorkspace(async (home, work, workerDir) => {
      await store.enqueueIssue(
        makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: SHUTDOWN_HEAD, delivery: "d1" })
      );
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
      const reopened = new PgReviewJobStore(sql);
      expect(await reopened.getJobReclaimTotals()).toContainEqual({
        kind: "follow-up",
        reason: "shutdown_released",
        count: 1,
        leasedSeconds: expect.any(Number),
      });

      const nextWorkerDir = `${work}/worker-redispatch`;
      await Bun.write(`${nextWorkerDir}/README.md`, "seed\n");
      const redispatchSeams: PiJobSeams = {
        sessionDepsFor: async () => {
          const { runtime, model } = await makeLoopback("jumi-pi-shutdown-pg-followup", [
            { tool: "jumi_no_changes", args: { reason: "Nothing to change. Tree is clean." } },
          ]);
          return { modelRuntime: runtime, model, allowedFetchHosts: [] };
        },
        workdirForWorker: nextWorkerDir,
        sandboxAvailable: true,
      };
      const second = await runGithubPiFollowUp({ store, home, work, api, seams: redispatchSeams });
      expect(second.exitCode).toBe(0);
      expect((await store.get(1))?.state).toBe("skipped");
      expect(failureStatusCalls(api)).toEqual([]);
    });
  }, 30_000);
});
