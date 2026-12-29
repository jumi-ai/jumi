import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CI_LOOKUP_BACKOFF_MS,
  CI_LOOKUP_BUDGET_MS,
  CI_LOOKUP_FAILED_REASON,
  encodeCiAbsentWait,
  encodeCiLookupMarker,
  encodeCiPendingWait,
} from "../src/ci.ts";
import { EngineFailedError } from "../src/engine.ts";
import { encodeInfraMarker } from "../src/infra.ts";
import {
  encodeLimitWaitMarker,
  MAX_API_KEY_USD_PER_MONTH_ENV,
  MODEL_RUN_WINDOW_MS,
  ModelRunLimitWaitError,
  parseLimitWaitMarker,
  shiftElapsedTimestamps,
} from "../src/model_run_limit.ts";
import { settleModelRunLimitWait } from "../src/model_run_wait.ts";
import { decideQuotaRetry, encodeQuotaWaitMarker, QUOTA_MESSAGE, QuotaWaitError } from "../src/quota.ts";
import type { ReviewApi } from "../src/review.ts";
import { encodeConflictWait } from "../src/review_conflict.ts";
import {
  assertLedgerSchema,
  isReclaimOwner,
  isRouterWaitMarker,
  isUniqueViolation,
  LIVE_WORKER_HOLDER_MAX_AGE_MS,
  MAX_ATTEMPTS_REASON,
  MarkCancelledRefusedError,
  MarkPublishedRefusedError,
  MemoryReviewJobStore,
  openPgReviewJobStoreForJob,
  PgReviewJobStore,
  QueueUnavailableError,
  RECLAIM_LEASED_BY,
  renderQueueMetrics,
  WORKER_JOB_KINDS,
  WORKER_MAX_ATTEMPTS_REASON,
} from "../src/review_jobs.ts";
import { processEngineTick, reclaimExpiredJobs } from "../src/server.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { encodeStrictRefreshWait } from "../src/strict_refresh.ts";
import type { IssueJob } from "../src/types.ts";
import { processWorkerTick } from "../src/worker.ts";
import { decodeWorkerJobIntent, InvalidJobIntentError, type WorkerJobIntentKind } from "../src/worker_intent.ts";
import { makeReviewApi as makeSharedReviewApi } from "./fakes/forge.ts";
import {
  makeComment,
  makeConfig,
  makeFile,
  makeIssue,
  makeIssueJob,
  makeJob,
  makePR,
  makeRepo,
  makeWorkerConfig,
} from "./fixtures.ts";
import { frozenGitRunner } from "./harness/git.ts";

// The ledger invariants below live in Postgres, not in TypeScript: partial unique
// indexes, `FOR UPDATE SKIP LOCKED`, `ON CONFLICT ... WHERE`, and the migration that
// requeues duplicate worker leases before the index that forbids them. A fake `unsafe()`
// that matches substrings cannot fail when one of those clauses is deleted, so this file
// runs the real `PgReviewJobStore` against a real database. It is skipped when
// JUMI_TEST_DATABASE_URL is unset so `bun test` stays green without Docker.
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

function failingLookupApi(pr = makePR()): {
  api: ReviewApi;
  lists: () => number;
  statuses: Array<{ state: string; description?: string }>;
} {
  const statuses: Array<{ state: string; description?: string }> = [];
  let lists = 0;
  const boom = async () => {
    lists++;
    throw new Error("rate limited");
  };
  const api: ReviewApi = makeSharedReviewApi({
    getPR: async () => pr,
    getIssue: async () => {
      throw new Error("unused");
    },
    createCommitStatus: async (_owner, _repo, _sha, status) => {
      statuses.push({ state: status.state, description: status.description });
      return status;
    },
    listCommitStatuses: boom,
    listCheckRuns: boom,
    listActionJobs: boom,
  });
  return { api, lists: () => lists, statuses };
}

describePg("PgReviewJobStore against real postgres", () => {
  let sql!: SqlClient;
  let store!: PgReviewJobStore;

  function asRows<T>(result: unknown): T[] {
    return Array.isArray(result) ? (result as T[]) : [];
  }

  async function countJobs(where: string, params: unknown[] = []): Promise<number> {
    const rows = asRows<{ n: unknown }>(
      await sql.unsafe(`SELECT COUNT(*)::int AS n FROM review_jobs WHERE ${where}`, params)
    );
    return Number(rows[0]?.n ?? 0);
  }

  async function indexExists(name: string): Promise<boolean> {
    const rows = asRows<{ n: unknown }>(
      await sql.unsafe(`SELECT COUNT(*)::int AS n FROM pg_indexes WHERE indexname = $1`, [name])
    );
    return Number(rows[0]?.n ?? 0) > 0;
  }

  async function waitForBlockedReviewJobsLock(timeoutMs = 5_000): Promise<void> {
    const probe = openTestSqlClient(pgDatabaseUrl);
    const deadline = Date.now() + timeoutMs;
    try {
      while (Date.now() < deadline) {
        const rows = asRows<{ n: unknown }>(
          await probe.unsafe(
            `SELECT COUNT(*)::int AS n FROM pg_stat_activity
             WHERE wait_event_type = 'Lock' AND query LIKE '%review_jobs%' AND pid <> pg_backend_pid()`
          )
        );
        if (Number(rows[0]?.n ?? 0) >= 1) return;
        await Bun.sleep(10);
      }
      throw new Error("timed out waiting for lease() to block on review_jobs_leased_worker_issue");
    } finally {
      await probe.close?.();
    }
  }

  async function waitForBlockedModelRunAdmits(expected: number, timeoutMs = 5_000): Promise<void> {
    const probe = openTestSqlClient(pgDatabaseUrl);
    const deadline = Date.now() + timeoutMs;
    try {
      while (Date.now() < deadline) {
        const rows = asRows<{ n: unknown }>(
          await probe.unsafe(
            `SELECT COUNT(*)::int AS n FROM pg_stat_activity
             WHERE wait_event_type = 'Lock' AND query LIKE '%pg_advisory_xact_lock%' AND pid <> pg_backend_pid()`
          )
        );
        if (Number(rows[0]?.n ?? 0) >= expected) return;
        await Bun.sleep(10);
      }
      throw new Error(`timed out waiting for ${expected} model-run admits to block on the advisory lock`);
    } finally {
      await probe.close?.();
    }
  }

  beforeAll(async () => {
    if (!pgDatabaseUrl) return;
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgReviewJobStore(sql);
    // Start from an empty database so `migrate()` is exercised from scratch, not against
    // whatever a previous run left behind.
    await sql.unsafe(
      `DROP TABLE IF EXISTS review_jobs, follow_up_wake_causes, issue_skip_latches, jumi_run_usage, jumi_model_runs, role_gates`
    );
    await store.migrate();
  });

  afterAll(async () => {
    await (sql as SqlClient | undefined)?.close?.();
  });

  beforeEach(async () => {
    if (!pgDatabaseUrl) return;
    await sql.unsafe(
      `TRUNCATE review_jobs, follow_up_wake_causes, issue_skip_latches, jumi_run_usage, jumi_model_runs RESTART IDENTITY`
    );
    await sql.unsafe(`TRUNCATE role_gates`);
    // Re-assert the schema: the migrate test drops an index on purpose.
    await store.migrate();
  });

  test("two workers racing for one issue end with exactly one lease", async () => {
    await store.enqueueIssue(makeIssueJob());
    await store.enqueueIssue(makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: "sha1", delivery: "d2" }));
    expect(await countJobs(`state = 'queued'`)).toBe(2);

    const leased = (
      await Promise.all([
        store.lease("worker-a", 60_000, new Date(), WORKER_JOB_KINDS),
        store.lease("worker-b", 60_000, new Date(), WORKER_JOB_KINDS),
      ])
    ).filter((row) => row != null);

    expect(leased).toHaveLength(1);
    expect(leased[0]?.issueNumber).toBe(12);
    expect(await countJobs(`state = 'leased'`)).toBe(1);
    expect(await countJobs(`state = 'queued'`)).toBe(1);
  });

  test("partial unique index rejects a second leased worker row for the same issue", async () => {
    await store.enqueueIssue(makeIssueJob());
    await store.enqueueIssue(makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: "sha1", delivery: "d2" }));
    const first = await store.lease("worker-a", 60_000, new Date(), WORKER_JOB_KINDS);
    // Worker priority (#1543): the follow-up leases before the older implement
    // for the same issue; the queued implement is the row the index must reject.
    expect(first?.kind).toBe("follow-up");

    const queued = asRows<{ id: unknown }>(await sql.unsafe(`SELECT id FROM review_jobs WHERE state = 'queued'`));
    expect(queued).toHaveLength(1);

    let err: unknown;
    try {
      await sql.unsafe(
        `UPDATE review_jobs
         SET state = 'leased', leased_by = 'worker-b', leased_until = NOW() + interval '1 minute'
         WHERE id = $1`,
        [Number(queued[0]?.id)]
      );
    } catch (caught) {
      err = caught;
    }
    // The index name is in the server message, so this assertion fails if the partial
    // unique index is dropped from the schema rather than merely renamed around it.
    expect(String(err)).toContain("review_jobs_leased_worker_issue");
    // `lease()` swallows exactly this error class to retry; a real driver error, not a fake.
    expect(isUniqueViolation(err)).toBe(true);
    expect(await countJobs(`state = 'leased'`)).toBe(1);
  });

  test("a lease that loses the index race retries and comes back empty", async () => {
    await store.enqueueIssue(makeIssueJob());
    await store.enqueueIssue(makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: "sha1", delivery: "d2" }));
    const ids = asRows<{ id: unknown }>(await sql.unsafe(`SELECT id FROM review_jobs ORDER BY id`));
    expect(ids).toHaveLength(2);

    // Hold an uncommitted lease on the first row. The second lease cannot see it yet, so it
    // runs the whole NOT EXISTS / SKIP LOCKED path and only collides at the unique index.
    let commit!: () => void;
    let holderReady!: () => void;
    const gate = new Promise<void>((resolve) => {
      commit = resolve;
    });
    const holderUpdated = new Promise<void>((resolve) => {
      holderReady = resolve;
    });
    const holder = sql.begin(async (tx) => {
      await tx.unsafe(
        `UPDATE review_jobs
         SET state = 'leased', leased_by = 'worker-holder', leased_until = NOW() + interval '1 hour'
         WHERE id = $1`,
        [Number(ids[0]?.id)]
      );
      holderReady();
      await gate;
    });

    await holderUpdated;
    const blocked = store.lease("worker-b", 60_000, new Date(), WORKER_JOB_KINDS);
    try {
      await waitForBlockedReviewJobsLock();
    } finally {
      commit();
      await holder;
    }

    // Not an error: 23505 here means "someone else got the issue", and the retry finds the
    // now-visible lease. A lease() that rethrew would read as a dead queue to the worker.
    expect(await blocked).toBeUndefined();
    expect(await countJobs(`state = 'leased'`)).toBe(1);
    expect(await countJobs(`state = 'queued'`)).toBe(1);
  });

  test("a blocked issue does not starve another issue, and unblocks when the lease ends", async () => {
    await store.enqueueIssue(makeIssueJob());
    await store.enqueueIssue(makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: "sha1", delivery: "d2" }));
    await store.enqueueIssue(
      makeIssueJob({
        issueNumber: 13,
        htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/13",
        delivery: "d3",
      })
    );

    const first = await store.lease("worker-a", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(first?.issueNumber).toBe(12);
    // Worker priority (#1543): the follow-up leases before the older implement.
    expect(first?.kind).toBe("follow-up");

    // Without the NOT EXISTS guard the next runnable row for issue 12 is its queued
    // implement sibling, whose UPDATE trips the unique index; the lease would come
    // back empty and issue 13 would wait behind a job it has nothing to do with.
    const second = await store.lease("worker-b", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(second?.issueNumber).toBe(13);

    await store.markPublished(first!.id, "worker-a", { state: "succeeded" });
    const third = await store.lease("worker-c", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(third?.issueNumber).toBe(12);
    expect(third?.kind).toBe("implement");
  });

  test("reclaim requeues an expired lease and publishes failure at the attempt cap", async () => {
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000);
    expect(leased?.attempt).toBe(0);

    const live = await store.reclaimExpired(2);
    expect(live.requeued).toHaveLength(0);
    expect(live.publish).toHaveLength(0);

    expect(await store.expireLease(leased!.id, "engine-1")).toBe(true);
    const first = await store.reclaimExpired(2);
    expect(first.publish).toHaveLength(0);
    expect(first.requeued).toHaveLength(1);
    expect(first.requeued[0]?.attempt).toBe(1);
    expect(first.requeued[0]?.state).toBe("queued");

    const retried = await store.lease("engine-2", 60_000);
    expect(retried?.id).toBe(leased!.id);
    expect(retried?.attempt).toBe(1);
    expect(await store.expireLease(retried!.id, "engine-2")).toBe(true);

    const second = await store.reclaimExpired(2);
    expect(second.requeued).toHaveLength(0);
    expect(second.publish).toHaveLength(1);
    expect(second.publish[0]?.attempt).toBe(2);
    expect(second.publish[0]?.state).toBe("leased");
    expect(isReclaimOwner(second.publish[0]?.leasedBy)).toBe(true);
    expect(second.publish[0]?.error).toBe(MAX_ATTEMPTS_REASON);
    expect(second.publish[0]?.resultReason).toBe(MAX_ATTEMPTS_REASON);

    const stored = await store.get(leased!.id);
    expect(stored?.state).toBe("leased");
    expect(isReclaimOwner(stored?.leasedBy)).toBe(true);
    expect(stored?.leasedUntil ?? 0).toBeGreaterThan(Date.now());
  });

  test("github pr-read marker survives reclaim so the fresh-detail check repeats", async () => {
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 1, new Date(1_000));
    const marker = encodeInfraMarker(2, 1_000, { githubPrReadRetry: true });
    await store.requeueInfra(leased!.id, "engine-1", 1, marker, new Date(1_000));
    await store.lease("engine-1", 1, new Date(2_000));
    const result = await store.reclaimExpired(5, new Date(5_000));
    expect(result.requeued[0]?.attempt).toBe(1);
    expect(result.requeued[0]?.error).toBe(marker);
    expect((await store.get(leased!.id))?.error).toBe(marker);
  });

  test("sequential reclaims supersede: first holder acknowledge rejected, second succeeds", async () => {
    await store.enqueue(makeJob());
    const leased = await store.lease("dead-engine", 1, new Date(1_000));
    await store.saveResult(leased!.id, "dead-engine", {
      kind: "markdown",
      markdown: "Persisted review\n<!-- jumi-check: success -->",
    });
    const first = await store.reclaimExpired(2, new Date(5_000));
    expect(first.publish).toHaveLength(1);
    const firstToken = first.publish[0]!.leasedBy!;
    expect(isReclaimOwner(firstToken)).toBe(true);
    const second = await store.reclaimExpired(2, new Date(5_000 + 30_000 + 1));
    expect(second.publish).toHaveLength(1);
    const secondToken = second.publish[0]!.leasedBy!;
    expect(isReclaimOwner(secondToken)).toBe(true);
    expect(secondToken).not.toBe(firstToken);
    await expect(store.markPublished(leased!.id, firstToken, { state: "succeeded" })).rejects.toThrow(
      "cannot mark published"
    );
    expect(await store.heartbeat(leased!.id, firstToken, 60_000, new Date(5_000 + 30_000 + 2))).toBe(false);
    expect(await store.expireLease(leased!.id, firstToken, new Date(5_000 + 30_000 + 2))).toBe(false);
    await store.markPublished(leased!.id, secondToken, { state: "succeeded" });
    expect((await store.get(leased!.id))?.state).toBe("succeeded");
  });

  test("fenced terminal writes throw typed refusals that commit nothing", async () => {
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000, new Date(1_000));
    await expect(store.markCancelled(leased!.id, "other-worker")).rejects.toBeInstanceOf(MarkCancelledRefusedError);
    await expect(store.markPublished(leased!.id, "other-worker", { state: "succeeded" })).rejects.toBeInstanceOf(
      MarkPublishedRefusedError
    );
    const held = await store.get(leased!.id);
    expect(held?.state).toBe("leased");
    expect(held?.leasedBy).toBe("engine-1");
    await store.markCancelled(leased!.id, "engine-1");
    expect((await store.get(leased!.id))?.state).toBe("cancelled");
  });

  test("concurrent reclaimExpired claims one row once with a single effective token", async () => {
    await store.enqueue(makeJob());
    const leased = await store.lease("dead-engine", 1, new Date(1_000));
    await store.saveResult(leased!.id, "dead-engine", {
      kind: "markdown",
      markdown: "Persisted review\n<!-- jumi-check: success -->",
    });
    await store.expireLease(leased!.id, "dead-engine", new Date(2_000));
    // Force the row back to expired with a persisted result so both racers see it.
    await sql.unsafe(
      `UPDATE review_jobs SET leased_by = 'dead-engine', leased_until = NOW() - interval '1 second' WHERE id = $1`,
      [leased!.id]
    );
    const results = await Promise.all([store.reclaimExpired(2), store.reclaimExpired(2)]);
    const claimed = results.flatMap((result) => result.publish);
    // Exactly one effective claim per row: either one racer wins or the loser
    // reclaims the winner's unexpired lease and supersedes it — never two live tokens.
    expect(claimed.length).toBeGreaterThanOrEqual(1);
    const stored = await store.get(leased!.id);
    expect(isReclaimOwner(stored?.leasedBy)).toBe(true);
    for (const row of claimed.slice(0, -1)) {
      await expect(store.markPublished(row.id, row.leasedBy!, { state: "succeeded" })).rejects.toThrow();
    }
    const live = claimed[claimed.length - 1]!;
    expect(live.leasedBy).toBe(stored?.leasedBy ?? null);
    await store.markPublished(live.id, live.leasedBy!, { state: "succeeded" });
    expect((await store.get(leased!.id))?.state).toBe("succeeded");
  });

  test("requeueInfra refuses a cancel-requested lease", async () => {
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000);
    expect(await store.cancelQueuedForPull("kirmanak", "demo", 7)).toBe(0);
    expect(await store.isCancelRequested(leased!.id)).toBe(true);
    const marker = "github-rate-limit-wait:1:1000:2000";
    expect(await store.requeueInfra(leased!.id, "engine-1", 60_000, marker, new Date())).toBe(false);
    const row = await store.get(leased!.id);
    expect(row?.state).toBe("leased");
    expect(row?.leasedBy).toBe("engine-1");
    expect(row?.error).not.toBe(marker);
  });

  test("same-key enqueue clears a queued ci-lookup backoff", async () => {
    const job = makeJob();
    await store.enqueue(job);
    const leased = await store.lease("engine-1", 60_000);
    const now = Date.now();
    expect(await store.requeueInfra(leased!.id, "engine-1", 60_000, encodeCiLookupMarker(1, now), new Date(now))).toBe(
      true
    );
    expect(await store.enqueue(job)).toEqual({ key: "kirmanak/demo#7:headsha", queued: false });
    const row = await store.get(leased!.id);
    expect(row?.state).toBe("queued");
    expect(row?.leasedUntil).toBeNull();
    expect(row?.error).toBe(encodeCiLookupMarker(1, now));
    expect(await store.lease("engine-1", 60_000, new Date(now))).toBeDefined();
  });

  test("concurrent enqueue of one job_key inserts exactly one in-flight row", async () => {
    const job = makeJob();
    const key = "kirmanak/demo#7:headsha";
    const results = await Promise.all([store.enqueue(job), store.enqueue(job)]);

    expect(results.map((result) => result.key)).toEqual([key, key]);
    expect(results.filter((result) => result.queued)).toHaveLength(1);
    expect(await countJobs(`job_key = $1`, [key])).toBe(1);
  });

  test("in-flight dedupe index is partial: a terminal row does not block the next attempt", async () => {
    const job = makeJob();
    const key = "kirmanak/demo#7:headsha";
    expect(await store.enqueue(job)).toEqual({ key, queued: true });
    const leased = await store.lease("engine-1", 60_000);
    await store.markPublished(leased!.id, "engine-1", { state: "failed", reason: "boom" });

    // A new delivery stays eligible; the same delivery would dedupe per effect
    // (see the retried-delivery test below).
    expect(await store.enqueue(makeJob({ delivery: "delivery-2" }))).toEqual({ key, queued: true });
    expect(await countJobs(`job_key = $1`, [key])).toBe(2);
    expect(await countJobs(`job_key = $1 AND state IN ('queued', 'leased')`, [key])).toBe(1);
  });

  test("migrate is idempotent and requeues extra leased worker rows before the unique index", async () => {
    expect(await indexExists("review_jobs_leased_worker_issue")).toBe(true);

    // Reproduce a pre-index ledger: two leased worker rows on one issue.
    await sql.unsafe(`DROP INDEX review_jobs_leased_worker_issue`);
    await sql.unsafe(
      `INSERT INTO review_jobs (
         job_key, kind, owner, repo, pr_number, head_sha, issue_number, delivery, state, attempt, leased_by, leased_until
       ) VALUES
         ($1, 'implement', 'kirmanak', 'demo', 0, '', 12, 'd1', 'leased', 0, 'worker-a', NOW() + interval '1 hour'),
         ($2, 'follow-up', 'kirmanak', 'demo', 7, 'sha1', 12, 'd2', 'leased', 0, 'worker-b', NOW() + interval '1 hour')`,
      ["implement:kirmanak/demo#12", "follow-up:kirmanak/demo#7:sha1"]
    );

    await store.migrate();
    const after = asRows<{ kind: unknown; state: unknown; leased_by: unknown }>(
      await sql.unsafe(`SELECT kind, state, leased_by FROM review_jobs ORDER BY id`)
    );
    expect(after.map((row) => String(row.state))).toEqual(["leased", "queued"]);
    expect(String(after[0]?.leased_by)).toBe("worker-a");
    expect(after[1]?.leased_by).toBeNull();
    expect(await indexExists("review_jobs_leased_worker_issue")).toBe(true);

    // Migrate again: every statement in the schema must survive a second run.
    await store.migrate();
    expect(await countJobs(`state = 'leased'`)).toBe(1);
    expect(await indexExists("review_jobs_leased_worker_issue")).toBe(true);
    expect(await indexExists("review_jobs_inflight_job_key")).toBe(true);
  });

  test("always-failing CI lookup becomes terminal after the budget and is not leasable", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "jumi-ci-lookup-"));
    const blocker = join(workspace, "not-a-dir");
    await writeFile(blocker, "x");
    try {
      await store.enqueue(makeJob());
      const { api, lists, statuses } = failingLookupApi();
      let now = Date.UTC(2026, 0, 1);
      const config = makeConfig({ workdir: blocker, home: workspace });
      const extras = {
        now: () => now,
        openCodeRunner: async () => {
          throw new Error("runner should not be called");
        },
      };
      await processEngineTick(store, config, api, "engine-1", extras);
      const ids = asRows<{ id: unknown }>(await sql.unsafe(`SELECT id FROM review_jobs ORDER BY id`));
      const id = Number(ids[0]?.id);
      const cooling = await store.get(id);
      expect(cooling?.state).toBe("queued");
      expect(cooling?.leasedUntil).toBe(now + CI_LOOKUP_BACKOFF_MS[0]);
      expect(statuses).toEqual([]);
      expect(await store.lease("engine-2", 60_000, new Date(now))).toBeUndefined();
      now += CI_LOOKUP_BUDGET_MS;
      await processEngineTick(store, config, api, "engine-1", extras);
      const done = await store.get(id);
      expect(done?.state).toBe("failed");
      expect(done?.resultReason).toBe(CI_LOOKUP_FAILED_REASON);
      expect(done?.publishedAt).not.toBeNull();
      expect(statuses).toEqual([{ state: "failure", description: CI_LOOKUP_FAILED_REASON }]);
      expect(lists()).toBe(12);
      expect(await store.lease("engine-2", 60_000, new Date(now))).toBeUndefined();
      expect(await processEngineTick(store, config, api, "engine-1", extras)).toBe("idle");
      expect(lists()).toBe(12);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("closed pull with failing CI lookups finishes in one lease", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "jumi-ci-closed-"));
    const blocker = join(workspace, "not-a-dir");
    await writeFile(blocker, "x");
    try {
      await store.enqueue(makeJob());
      const { api, lists } = failingLookupApi(makePR({ state: "closed" }));
      const config = makeConfig({ workdir: blocker, home: workspace });
      await processEngineTick(store, config, api, "engine-1", {
        openCodeRunner: async () => {
          throw new Error("runner should not be called");
        },
      });
      expect(lists()).toBe(0);
      const ids = asRows<{ id: unknown }>(await sql.unsafe(`SELECT id FROM review_jobs ORDER BY id`));
      const row = await store.get(Number(ids[0]?.id));
      expect(row?.state).toBe("skipped");
      expect(row?.resultReason).toBe("PR is closed");
      expect(await processEngineTick(store, config, api, "engine-1")).toBe("idle");
      expect(lists()).toBe(0);
      expect(await store.lease("engine-2", 60_000)).toBeUndefined();
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("run usage rows round-trip through postgres aggregates", async () => {
    await store.enqueue(makeJob());
    const leased = (await store.lease("engine-1", 60_000))!;
    await store.recordRunUsageRows([
      {
        jobId: leased.id,
        jobKey: leased.jobKey,
        kind: "review",
        runner: "opencode",
        model: "xai/grok-4.6",
        agentInstance: "jumi",
        tokensInput: 15,
        tokensCacheRead: 120,
        tokensOutput: 4,
        tokensCacheWrite: 1,
        tokensReasoning: 6,
        sessions: 2,
        exitClass: "ok",
        runnerOutcome: "ok",
        quotaResetAt: null,
        startedAt: new Date(1_000_000),
        endedAt: new Date(1_090_000),
        durationSeconds: 90,
      },
      {
        jobId: leased.id,
        jobKey: leased.jobKey,
        kind: "review",
        runner: "claude",
        model: "claude-opus-5",
        agentInstance: "jumi",
        tokensInput: 0,
        tokensCacheRead: 0,
        tokensOutput: 0,
        tokensCacheWrite: 0,
        tokensReasoning: 0,
        sessions: 0,
        exitClass: "auth",
        runnerOutcome: "auth",
        quotaResetAt: null,
        startedAt: new Date(2_000_000),
        endedAt: new Date(2_008_000),
        durationSeconds: 8,
      },
    ]);
    // Empty batches are a no-op, never an INSERT with zero tuples.
    await store.recordRunUsageRows([]);
    const tokens = await store.getRunUsageTokenTotals();
    expect(tokens).toContainEqual({
      agentInstance: "jumi",
      source: "opencode",
      model: "xai/grok-4.6",
      tokenType: "input",
      value: 15,
    });
    expect(tokens).toContainEqual({
      agentInstance: "jumi",
      source: "claude",
      model: "claude-opus-5",
      tokenType: "output",
      value: 0,
    });
    expect(await store.getRunUsageSessionTotals()).toContainEqual({
      agentInstance: "jumi",
      source: "opencode",
      model: "xai/grok-4.6",
      value: 2,
    });
    const exits = await store.getRunExitCounts();
    expect(exits).toContainEqual({ kind: "review", exitClass: "ok", count: 1 });
    expect(exits).toContainEqual({ kind: "review", exitClass: "auth", count: 1 });
    const durations = await store.getRunDurations();
    expect(durations).toContainEqual({ kind: "review", exitClass: "ok", durationSeconds: 90 });
    expect(await indexExists("jumi_run_usage_job_key")).toBe(true);
  });

  test("one multi-model attempt counts exit and duration once in postgres", async () => {
    await store.enqueue(makeJob());
    const leased = (await store.lease("engine-1", 60_000))!;
    const base = {
      jobId: leased.id,
      jobKey: leased.jobKey,
      kind: "review" as const,
      runner: "opencode",
      agentInstance: "jumi",
      tokensInput: 10,
      tokensCacheRead: 0,
      tokensOutput: 2,
      tokensCacheWrite: 0,
      tokensReasoning: 0,
      sessions: 1,
      exitClass: "ok" as const,
      runnerOutcome: "ok" as const,
      quotaResetAt: null,
      startedAt: new Date(1_000_000),
      endedAt: new Date(1_090_000),
      durationSeconds: 90,
    };
    await store.recordRunUsageRows([
      { ...base, model: "model-a", attemptId: "attempt-1" },
      { ...base, model: "model-b", attemptId: "attempt-1" },
      { ...base, model: "model-c", attemptId: "attempt-1" },
      // Legacy shape: no attempt identity, counts as its own attempt.
      { ...base, model: "model-legacy", attemptId: null },
    ]);
    expect(await store.getRunExitCounts()).toContainEqual({ kind: "review", exitClass: "ok", count: 2 });
    expect(await store.getRunRunnerExitCounts()).toContainEqual({
      kind: "review",
      runner: "opencode",
      outcome: "ok",
      count: 2,
    });
    const durations = await store.getRunDurations();
    expect(durations.filter((row) => row.kind === "review" && row.exitClass === "ok")).toHaveLength(2);
    const tokens = await store.getRunUsageTokenTotals();
    const input = tokens
      .filter((row) => row.tokenType === "input" && row.source === "opencode")
      .reduce((sum, row) => sum + row.value, 0);
    // Token sums stay per row: three attempt rows plus the legacy row.
    expect(input).toBe(40);
    const sessions = await store.getRunUsageSessionTotals();
    expect(sessions.filter((row) => row.source === "opencode").reduce((sum, row) => sum + row.value, 0)).toBe(4);
  });

  function pgReviewApi(): ReviewApi {
    return makeSharedReviewApi({
      getPRFiles: async () => [makeFile()],
      listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
    });
  }

  function secondStore(): { sql2: SqlClient; store2: PgReviewJobStore; close: () => Promise<void> } {
    const sql2 = openTestSqlClient(pgDatabaseUrl);
    const store2 = new PgReviewJobStore(sql2);
    return {
      sql2,
      store2,
      close: async () => {
        await sql2.close?.();
      },
    };
  }

  test("breaker tripped by one process blocks an engine lease in another", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "jumi-gate-breaker-"));
    const { store2, close } = secondStore();
    try {
      await store.enqueue(makeJob());
      // Trip the ledger breaker from the first process.
      await store.recordRoleInfra("engine");
      await store.recordRoleInfra("engine");
      await store.recordRoleInfra("engine");
      expect(await store.mayStartWork("engine")).toBe(false);
      expect((await store2.checkRoleGate("engine")).infraBlocked).toBe(true);
      expect(await store2.mayStartWork("engine")).toBe(false);

      const logs: string[] = [];
      const result = await processEngineTick(
        store2,
        makeConfig({ workdir: workspace, home: workspace }),
        pgReviewApi(),
        "engine-2",
        {
          gitRunner: frozenGitRunner(),
          workspacePreparer: async () => undefined,
          openCodeRunner: async () => {
            throw new Error("runner should not be called while the breaker is open");
          },
        },
        (message) => logs.push(message)
      );
      expect(result).toBe("idle");
      expect(logs.some((line) => line === "breaker open")).toBe(true);
      const row = await store2.get(1);
      expect(row?.state).toBe("queued");

      // A model success resets the ledger breaker for the other process.
      await store.recordRoleSuccess("engine");
      expect(await store2.mayStartWork("engine")).toBe(true);
    } finally {
      await close();
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("breaker tripped by one process blocks a worker lease in another", async () => {
    const { store2, close } = secondStore();
    try {
      await store.enqueueIssue(makeIssueJob());
      await store.recordRoleInfra("worker");
      await store.recordRoleInfra("worker");
      await store.recordRoleInfra("worker");
      expect(await store2.mayStartWork("worker")).toBe(false);

      const logs: string[] = [];
      let calls = 0;
      const result = await processWorkerTick(
        store2,
        makeWorkerConfig(),
        {
          getRepo: async () => makeRepo(),
          getCollaboratorPermission: async () => ({ permission: "write" }),
          getIssue: async () => makeIssue(),
        } as never,
        "worker-2",
        {
          implement: async () => {
            calls += 1;
            return { status: "pr" as const, prNumber: 3, htmlUrl: "https://example.test/pr/3" };
          },
        },
        (message) => logs.push(message)
      );
      expect(result).toBe("idle");
      expect(calls).toBe(0);
      expect(logs.some((line) => line === "breaker open")).toBe(true);
    } finally {
      await close();
    }
  });

  test("quota recorded by one process blocks an engine lease in another", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "jumi-gate-quota-engine-"));
    const { store2, close } = secondStore();
    try {
      await store.enqueue(makeJob());
      // First process hits quota through the real tick, recording to the ledger.
      await processEngineTick(
        store,
        makeConfig({ workdir: workspace, home: workspace }),
        pgReviewApi(),
        "engine-1",
        {
          gitRunner: frozenGitRunner(),
          workspacePreparer: async () => undefined,
          openCodeRunner: async () => ({ status: "stuck", message: QUOTA_MESSAGE, quota: "resetting" as const }),
        },
        () => undefined
      );
      const gate = await store2.checkRoleGate("engine", new Date());
      expect(gate.quotaBlocked).toBe(true);
      expect(await store2.mayStartWork("engine")).toBe(false);

      const logs: string[] = [];
      const result = await processEngineTick(
        store2,
        makeConfig({ workdir: workspace, home: workspace }),
        pgReviewApi(),
        "engine-2",
        {
          gitRunner: frozenGitRunner(),
          workspacePreparer: async () => undefined,
          openCodeRunner: async () => {
            throw new Error("runner should not be called while quota cools");
          },
        },
        (message) => logs.push(message)
      );
      expect(result).toBe("idle");
      expect(logs.some((line) => line === "quota cooldown")).toBe(true);
    } finally {
      await close();
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("quota recorded by one process blocks a worker lease in another", async () => {
    const { store2, close } = secondStore();
    try {
      await store.enqueueIssue(makeIssueJob());
      await processWorkerTick(
        store,
        makeWorkerConfig(),
        {
          getRepo: async () => makeRepo(),
          getCollaboratorPermission: async () => ({ permission: "write" }),
          getIssue: async () => makeIssue(),
        } as never,
        "worker-1",
        {
          implement: async () => {
            const decision = decideQuotaRetry(null, Date.now(), undefined, () => 0);
            if (decision.action !== "requeue") throw new Error("expected requeue");
            throw new QuotaWaitError(decision);
          },
        },
        () => undefined
      );
      expect((await store2.checkRoleGate("worker")).quotaBlocked).toBe(true);
      expect(await store2.mayStartWork("worker")).toBe(false);

      const logs: string[] = [];
      let calls = 0;
      const result = await processWorkerTick(
        store2,
        makeWorkerConfig(),
        {
          getRepo: async () => makeRepo(),
          getCollaboratorPermission: async () => ({ permission: "write" }),
          getIssue: async () => makeIssue(),
        } as never,
        "worker-2",
        {
          implement: async () => {
            calls += 1;
            return { status: "pr" as const, prNumber: 3, htmlUrl: "https://example.test/pr/3" };
          },
        },
        (message) => logs.push(message)
      );
      expect(result).toBe("idle");
      expect(calls).toBe(0);
      expect(logs.some((line) => line === "quota cooldown")).toBe(true);
    } finally {
      await close();
    }
  });

  test("concurrent writers cannot lose a failure count or shorten a longer cooldown", async () => {
    const { store2, close } = secondStore();
    try {
      await Promise.all([
        store.recordRoleInfra("engine"),
        store2.recordRoleInfra("engine"),
        store.recordRoleInfra("engine"),
        store2.recordRoleInfra("engine"),
      ]);
      const gate = await store.checkRoleGate("engine");
      expect(gate.infraConsecutive).toBe(4);
      expect(gate.infraBlocked).toBe(true);

      const now = Date.now();
      await Promise.all([
        store.recordRoleQuotaWait("worker", now + 60_000),
        store2.recordRoleQuotaWait("worker", now + 3_600_000),
        store.recordRoleQuotaWait("worker", now + 1_000),
      ]);
      const quotaGate = await store.checkRoleGate("worker", new Date(now));
      expect(quotaGate.quotaUntil).toBe(now + 3_600_000);
      expect(quotaGate.quotaBlocked).toBe(true);
      expect(await store2.mayStartWork("worker", new Date(now))).toBe(false);
    } finally {
      await close();
    }
  });

  test("failing engine infra ticks share the ledger breaker across processes", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "jumi-gate-infra-ticks-"));
    const { store2, close } = secondStore();
    try {
      await store.enqueue(makeJob());
      const extras = {
        gitRunner: frozenGitRunner(),
        workspacePreparer: async () => undefined,
        openCodeRunner: async () => {
          throw new EngineFailedError("EACCES: spawn /bin/sh", true);
        },
      };
      for (let i = 0; i < 3; i++) {
        await processEngineTick(
          store,
          makeConfig({ workdir: workspace, home: workspace }),
          pgReviewApi(),
          "engine-1",
          extras,
          () => undefined
        );
        // Clear the infra backoff so the next failure can lease again.
        await sql.unsafe(`UPDATE review_jobs SET leased_until = NULL WHERE state = 'queued'`);
      }
      expect((await store2.checkRoleGate("engine")).infraBlocked).toBe(true);
      expect(await store2.mayStartWork("engine")).toBe(false);
    } finally {
      await close();
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("router reclaim moves an expired worker lease and publishes max-attempts to the forge", async () => {
    // Ordinary worker failures call expireLease, leaving state='leased' with
    // leased_by=NULL. Only reclaim moves such a row on.
    await store.enqueueIssue(makeIssueJob());
    const leased = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(leased?.issueNumber).toBe(12);
    expect(await store.expireLease(leased!.id, "worker-1")).toBe(true);
    const stuck = await store.get(leased!.id);
    expect(stuck?.state).toBe("leased");
    expect(stuck?.leasedBy).toBeNull();

    // With no worker running this row blocks every job for the issue, dedupes
    // new enqueues as repo-mutex, and is not counted as queued.
    expect(await store.lease("worker-2", 60_000, new Date(), WORKER_JOB_KINDS)).toBeUndefined();
    expect(await store.enqueueIssue(makeIssueJob({ delivery: "d-retry" }))).toEqual({
      key: "implement:kirmanak/demo#12",
      queued: false,
    });
    expect(await countJobs(`state = 'queued'`)).toBe(0);

    const comments: string[] = [];
    const api = {
      getRepo: async () => makeRepo(),
      getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
      getIssue: async () => makeIssue(),
      getPR: async (_owner: string, _repo: string, index: number) => makePR({ number: index }),
      findStickyIssueComment: async () => undefined,
      createIssueComment: async (_owner: string, _repo: string, _index: number, body: string) => {
        comments.push(body);
        return makeComment({ body });
      },
      updateIssueComment: async (_owner: string, _repo: string, _id: number, body: string) => {
        comments.push(body);
        return makeComment({ body });
      },
    } as unknown as ReviewApi;

    // Only a router is running: its reclaim moves the failed worker row on.
    const first = await reclaimExpiredJobs(store, api, makeConfig(), () => undefined);
    expect(first.requeued).toBe(1);
    expect((await store.get(leased!.id))?.state).toBe("queued");

    // A pod can now start the row.
    const picked = await store.lease("worker-2", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(picked?.id).toBe(leased!.id);
    expect(await store.expireLease(picked!.id, "worker-2")).toBe(true);

    // At the attempt cap the router publishes the failure to the forge so the
    // sticky moves off "Jumi is implementing this issue".
    const second = await reclaimExpiredJobs(store, api, makeConfig(), () => undefined);
    expect(second.published).toBe(1);
    const done = await store.get(leased!.id);
    expect(done?.state).toBe("failed");
    expect(done?.error).toBe(WORKER_MAX_ATTEMPTS_REASON);
    expect(comments.some((body) => body.includes("max attempts exceeded"))).toBe(true);
  });

  test("reclaim resolves a cancel-requested lease as cancelled instead of requeueing", async () => {
    await store.enqueueIssue(makeIssueJob());
    await store.enqueueIssue(
      makeIssueJob({
        issueNumber: 13,
        htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/13",
        delivery: "d13",
      })
    );
    const flagged = await store.lease("worker-1", 1, new Date(1_000), WORKER_JOB_KINDS);
    const plain = await store.lease("worker-2", 1, new Date(1_000), WORKER_JOB_KINDS);
    expect(flagged?.issueNumber).toBe(12);
    expect(plain?.issueNumber).toBe(13);
    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12)).toBe(0);
    expect(await store.isCancelRequested(flagged!.id)).toBe(true);
    expect(await store.isCancelRequested(plain!.id)).toBe(false);

    const result = await store.reclaimExpired(5, new Date(5_000), 1_000, WORKER_JOB_KINDS);
    expect(result.requeued.map((row) => row.id)).toEqual([plain!.id]);
    expect(result.publish).toHaveLength(0);

    const settled = await store.get(flagged!.id);
    expect(settled?.state).toBe("cancelled");
    expect(settled?.cancelRequested).toBe(false);
    expect(settled?.leasedBy).toBeNull();
    expect(settled?.attempt).toBe(0);

    const requeued = await store.get(plain!.id);
    expect(requeued?.state).toBe("queued");
    expect(requeued?.attempt).toBe(1);

    // Cancelled work is never requeued.
    const again = await store.reclaimExpired(5, new Date(6_000), 1_000, WORKER_JOB_KINDS);
    expect(again.requeued).toHaveLength(0);
    expect(again.publish).toHaveLength(0);
    expect((await store.get(flagged!.id))?.state).toBe("cancelled");
  });

  test("cancel racing lease acquisition ends cancelled or flagged, never runnable", async () => {
    await store.enqueueIssue(makeIssueJob());
    const [leased, cancelled] = await Promise.all([
      store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS),
      store.cancelQueuedForIssue("kirmanak", "demo", 12),
    ]);
    const ids = asRows<{ id: unknown }>(await sql.unsafe(`SELECT id FROM review_jobs ORDER BY id`));
    expect(ids).toHaveLength(1);
    const final = await store.get(Number(ids[0]?.id));
    if (leased) {
      expect(cancelled).toBe(0);
      expect(final?.state).toBe("leased");
      expect(final?.cancelRequested).toBe(true);
    } else {
      expect(cancelled).toBe(1);
      expect(final?.state).toBe("cancelled");
      expect(final?.cancelRequested).toBe(false);
    }
    expect(final?.state).not.toBe("queued");
  });

  test("cancel racing reclaim back to queued ends cancelled", async () => {
    await store.enqueueIssue(makeIssueJob());
    const leased = await store.lease("worker-1", 1, new Date(1_000), WORKER_JOB_KINDS);
    expect(await store.expireLease(leased!.id, "worker-1", new Date(2_000))).toBe(true);

    // Cancel first, then reclaim: the flagged row settles to cancelled.
    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12)).toBe(0);
    const first = await store.reclaimExpired(5, new Date(5_000), 1_000, WORKER_JOB_KINDS);
    expect(first.requeued).toHaveLength(0);
    expect(first.publish).toHaveLength(0);
    expect((await store.get(leased!.id))?.state).toBe("cancelled");

    // Reclaim first, then cancel: the requeued row is cancelled by the late cancel.
    await sql.unsafe(`TRUNCATE review_jobs, follow_up_wake_causes RESTART IDENTITY`);
    await store.enqueueIssue(makeIssueJob({ delivery: "d-second" }));
    const relased = await store.lease("worker-1", 1, new Date(1_000), WORKER_JOB_KINDS);
    expect(await store.expireLease(relased!.id, "worker-1", new Date(2_000))).toBe(true);
    const reclaimed = await store.reclaimExpired(5, new Date(5_000), 1_000, WORKER_JOB_KINDS);
    expect(reclaimed.requeued).toHaveLength(1);
    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12)).toBe(1);
    const final = await store.get(relased!.id);
    expect(final?.state).toBe("cancelled");
    expect(final?.cancelRequested).toBe(false);

    // Fully concurrent: either order lands cancelled, never runnable.
    // If cancel holds the row lock first, reclaim's `FOR UPDATE SKIP LOCKED`
    // scan skips it and the row stays leased with the cancel flag set; the
    // next reclaim tick settles it to cancelled. Settle here so the test
    // asserts the converged state instead of the race winner.
    await sql.unsafe(`TRUNCATE review_jobs, follow_up_wake_causes RESTART IDENTITY`);
    await store.enqueueIssue(makeIssueJob({ delivery: "d-third" }));
    const raced = await store.lease("worker-1", 1, new Date(1_000), WORKER_JOB_KINDS);
    expect(await store.expireLease(raced!.id, "worker-1", new Date(2_000))).toBe(true);
    await Promise.all([
      store.reclaimExpired(5, new Date(5_000), 1_000, WORKER_JOB_KINDS),
      store.cancelQueuedForIssue("kirmanak", "demo", 12),
    ]);
    let ended = await store.get(raced!.id);
    expect(ended?.state).not.toBe("queued");
    if (ended?.state === "leased" && ended?.cancelRequested) {
      await store.reclaimExpired(5, new Date(5_000), 1_000, WORKER_JOB_KINDS);
      ended = await store.get(raced!.id);
    }
    expect(ended?.state).toBe("cancelled");
    expect(ended?.cancelRequested).toBe(false);
  });

  test("cancel for one issue leaves another issue's rows alone", async () => {
    await store.enqueueIssue(makeIssueJob());
    await store.enqueueIssue(
      makeIssueJob({
        issueNumber: 13,
        htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/13",
        delivery: "d13",
      })
    );
    const leased = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(leased?.issueNumber).toBe(12);
    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12)).toBe(0);
    expect((await store.get(leased!.id))?.cancelRequested).toBe(true);
    const other = asRows<{ state: unknown; cancel_requested: unknown }>(
      await sql.unsafe(`SELECT state, cancel_requested FROM review_jobs WHERE issue_number = 13`)
    );
    expect(other).toHaveLength(1);
    expect(String(other[0]?.state)).toBe("queued");
    expect(other[0]?.cancel_requested).toBe(false);
    const second = await store.lease("worker-2", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(second?.issueNumber).toBe(13);
  });

  test("concurrent migrators do not conflict and job-mode checks instead of migrating", async () => {
    await Promise.all([store.migrate(), store.migrate(), store.migrate(), store.migrate(), store.migrate()]);
    expect(await indexExists("review_jobs_leased_worker_issue")).toBe(true);
    expect(await indexExists("review_jobs_delivery_job_key")).toBe(true);

    // A migrated schema passes the job-mode check and opens without migrating.
    await assertLedgerSchema(sql);
    const jobStore = await openPgReviewJobStoreForJob(pgDatabaseUrl, { max: 2 });
    try {
      expect(await jobStore.enqueueIssue(makeIssueJob({ delivery: "d-job-open" }))).toEqual({
        key: "implement:kirmanak/demo#12",
        queued: true,
      });
    } finally {
      await jobStore.close();
    }

    // A schema older than the router fails clearly instead of migrating.
    await sql.unsafe(`ALTER TABLE review_jobs DROP COLUMN IF EXISTS rewake_requested`);
    await expect(assertLedgerSchema(sql)).rejects.toThrow("router must migrate");
    await expect(openPgReviewJobStoreForJob(pgDatabaseUrl, { max: 2 })).rejects.toThrow("router must migrate");

    // Restore the column for the next test; beforeEach re-migrates anyway.
    await store.migrate();
    await assertLedgerSchema(sql);
    // The DROP/ADD COLUMN above changes the row type of `SELECT *`, which
    // invalidates prepared statements cached on this pooled connection
    // ("cached plan must not change result type"). Reconnect so later tests
    // start with fresh plans.
    await sql.close?.();
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgReviewJobStore(sql);
  });

  test("forceExpireLease ignores a row that moved to a new attempt/owner", async () => {
    await store.enqueueIssue(makeIssueJob());
    const first = await store.leaseJobById(1, "pod-1", 60_000, new Date(1_000));
    expect(first.leased).toBe(true);
    const observed = await store.get(1);
    const stale = {
      generation: observed!.payload?.generation ?? 0,
      attempt: observed!.attempt,
      leasedBy: observed!.leasedBy,
    };
    // Replacement attempt acquires the row between observation and write.
    expect(await store.forceExpireLease(1, stale, new Date(2_000))).toBe(true);
    const reclaimed = await store.reclaimExpired(5, new Date(2_001), 1_000, WORKER_JOB_KINDS);
    expect(reclaimed.requeued).toHaveLength(1);
    const second = await store.leaseJobById(1, "pod-2", 60_000, new Date(3_000));
    expect(second.leased).toBe(true);
    // Stale write reports no update; the replacement lease is unchanged.
    expect(await store.forceExpireLease(1, stale, new Date(4_000))).toBe(false);
    const row = await store.get(1);
    expect(row?.state).toBe("leased");
    expect(row?.attempt).toBe(1);
    expect(row?.leasedBy).toBe("pod-2");
  });

  test("forceExpireLease expires an unchanged leased observation", async () => {
    await store.enqueueIssue(makeIssueJob());
    await store.leaseJobById(1, "pod-1", 60_000, new Date(1_000));
    const observed = await store.get(1);
    const expected = {
      generation: observed!.payload?.generation ?? 0,
      attempt: observed!.attempt,
      leasedBy: observed!.leasedBy,
    };
    expect(await store.forceExpireLease(1, expected, new Date(2_000))).toBe(true);
    const row = await store.get(1);
    expect(row?.state).toBe("leased");
    expect(row?.leasedBy).toBeNull();
    const reclaimed = await store.reclaimExpired(5, new Date(2_001), 1_000, WORKER_JOB_KINDS);
    expect(reclaimed.requeued).toHaveLength(1);
    expect(reclaimed.requeued[0].attempt).toBe(1);
  });

  test("forceExpireLease expires a queued row freshly leased by the dispatcher", async () => {
    await store.enqueueIssue(makeIssueJob());
    const leased = await store.leaseJobById(1, "dispatch-worker", 60_000, new Date(1_000));
    expect(leased.leased).toBe(true);
    const observed = leased.leased ? leased.row : (await store.get(1))!;
    const expected = {
      generation: observed.payload?.generation ?? 0,
      attempt: observed.attempt,
      leasedBy: observed.leasedBy,
    };
    expect(await store.forceExpireLease(1, expected, new Date(2_000))).toBe(true);
    expect((await store.get(1))?.leasedBy).toBeNull();
  });

  test("retried delivery repeats only effects that did not settle", async () => {
    const delivery = "ci-delivery-1";
    const jobA = makeIssueJob({
      delivery,
      mode: "follow-up",
      issueNumber: 81,
      prNumber: 102,
      headSha: "sha-a",
      trigger: { event: "workflow_job", sender: "bot", workflowJobId: 11 },
    });
    const jobB = makeIssueJob({
      delivery,
      mode: "follow-up",
      issueNumber: 82,
      prNumber: 103,
      headSha: "sha-b",
      trigger: { event: "workflow_job", sender: "bot", workflowJobId: 12 },
    });
    expect((await store.enqueueIssue(jobA)).queued).toBe(true);
    const leased = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(leased?.prNumber).toBe(102);
    await store.markPublished(leased!.id, leased!.leasedBy!, { state: "succeeded" });
    // Same delivery + same effect is settled even though the key is no longer
    // in flight; the sibling with the same delivery still enqueues.
    expect((await store.enqueueIssue(jobA)).queued).toBe(false);
    expect((await store.enqueueIssue(jobB)).queued).toBe(true);
    expect(await countJobs(`delivery = 'ci-delivery-1'`)).toBe(2);
    // A new delivery for the same PR stays eligible.
    expect((await store.enqueueIssue({ ...jobA, delivery: "ci-delivery-2" })).queued).toBe(true);
  });

  test("enqueueIssue pins producer key, payload and intent and rejects invalid intents without writing", async () => {
    type PinnedPayload = {
      issueNumber: number;
      title: string;
      body: string;
      htmlUrl: string;
      issueUpdatedAt: string;
      defaultBranch: string;
      cloneUrl: string;
      generation: number;
      action: string;
      mergeOnly?: boolean;
      strictRefresh?: boolean;
      strictBaseSha?: string;
    };
    const payloadFor = (
      issueNumber: number,
      extra: { action: string; mergeOnly?: boolean; strictRefresh?: boolean; strictBaseSha?: string } & {
        generation?: number;
      } = { action: "assigned" }
    ): PinnedPayload => ({
      issueNumber,
      title: "Fix the thing",
      body: "Please implement this.",
      htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/12",
      issueUpdatedAt: "2026-05-23T00:00:00Z",
      defaultBranch: "main",
      cloneUrl: "https://gitea.kirmanak.stream/kirmanak/demo.git",
      generation: 0,
      ...extra,
    });
    const shapes: Array<{
      name: string;
      job: IssueJob;
      key: string;
      intent: WorkerJobIntentKind;
      payload: PinnedPayload;
    }> = [
      {
        name: "implement",
        job: makeIssueJob({ delivery: "pg-implement", issueNumber: 200 }),
        key: "implement:kirmanak/demo#200",
        intent: "implement",
        payload: payloadFor(200, { action: "assigned" }),
      },
      {
        name: "comment follow-up with head",
        job: makeIssueJob({
          delivery: "pg-comment",
          issueNumber: 201,
          mode: "follow-up",
          prNumber: 301,
          headSha: "hs-a",
        }),
        key: "follow-up:kirmanak/demo#301:hs-a",
        intent: "follow-up",
        payload: payloadFor(201, { action: "assigned" }),
      },
      {
        name: "comment follow-up without head",
        job: makeIssueJob({
          delivery: "pg-nohead",
          issueNumber: 202,
          mode: "follow-up",
          prNumber: 302,
          headSha: undefined,
        }),
        key: "follow-up:kirmanak/demo#302:",
        intent: "follow-up",
        payload: payloadFor(202, { action: "assigned" }),
      },
      {
        name: "shared-failure waiter merge-only",
        job: makeIssueJob({
          delivery: "pg-waiter",
          issueNumber: 203,
          mode: "follow-up",
          prNumber: 303,
          headSha: "hs",
          action: "push",
          mergeOnly: true,
        }),
        key: "follow-up:kirmanak/demo#303:hs",
        intent: "follow-up-merge-only",
        payload: payloadFor(203, { action: "push", mergeOnly: true }),
      },
      {
        name: "strict refresh keeps flags and latched generation",
        job: makeIssueJob({
          delivery: "pg-strict",
          issueNumber: 204,
          mode: "follow-up",
          prNumber: 304,
          headSha: "hs",
          action: "push",
          mergeOnly: true,
          strictRefresh: true,
          strictBaseSha: "base",
        }),
        key: "follow-up:kirmanak/demo#304:hs:base",
        intent: "follow-up-strict-refresh",
        payload: payloadFor(204, {
          action: "push",
          mergeOnly: true,
          strictRefresh: true,
          strictBaseSha: "base",
          generation: 1,
        }),
      },
      {
        name: "pickup conflict",
        job: makeIssueJob({
          delivery: "pg-pickup",
          issueNumber: 205,
          mode: "conflict",
          prNumber: 305,
          headSha: "hs",
        }),
        key: "conflict:kirmanak/demo#305:hs",
        intent: "conflict",
        payload: payloadFor(205, { action: "assigned" }),
      },
      {
        name: "conflict keeps leaked parent flags in payload but not intent",
        job: makeIssueJob({
          delivery: "pg-spread",
          issueNumber: 206,
          mode: "conflict",
          prNumber: 306,
          headSha: "hs2",
          mergeOnly: true,
          strictRefresh: true,
        }),
        key: "conflict:kirmanak/demo#306:hs2",
        intent: "conflict",
        payload: payloadFor(206, { action: "assigned", mergeOnly: true, strictRefresh: true }),
      },
    ];
    // Bump the latch for the strict-refresh issue so the stored payload pins
    // the existing generation handling alongside the default (0) cases above.
    await store.clearIssueSkipLatch("kirmanak", "demo", 204);
    for (const shape of shapes) {
      const enqueued = await store.enqueueIssue(shape.job);
      expect(enqueued, shape.name).toEqual({ key: shape.key, queued: true });
    }
    expect(await countJobs(`state = 'queued'`)).toBe(shapes.length);
    const ids = asRows<{ id: unknown; job_key: unknown }>(
      await sql.unsafe(`SELECT id, job_key FROM review_jobs ORDER BY id`)
    );
    for (const shape of shapes) {
      const found = ids.find((row) => String(row.job_key) === shape.key);
      if (!found) throw new Error(`missing stored row for ${shape.key}`);
      const stored = await store.get(Number(found.id));
      if (!stored) throw new Error(`missing stored row ${String(found.id)}`);
      expect(stored.payload, shape.name).toEqual(shape.payload);
      expect(decodeWorkerJobIntent(stored), shape.name).toEqual({ kind: shape.intent });
    }

    const invalid: IssueJob[] = [
      makeIssueJob({ delivery: "pg-bad-0", issueNumber: 210, mode: "follow-up", prNumber: 0, headSha: "sha" }),
      makeIssueJob({ delivery: "pg-bad-1", issueNumber: 211, mode: "follow-up", headSha: "sha" }),
      makeIssueJob({ delivery: "pg-bad-2", issueNumber: 212, mode: "follow-up", prNumber: -1, headSha: "sha" }),
      makeIssueJob({ delivery: "pg-bad-3", issueNumber: 213, mode: "conflict", prNumber: 0, headSha: "sha" }),
      makeIssueJob({ delivery: "pg-bad-4", issueNumber: 214, mode: "conflict", headSha: "sha" }),
      makeIssueJob({
        delivery: "pg-bad-5",
        issueNumber: 215,
        mode: "follow-up",
        prNumber: 315,
        headSha: "sha",
        strictRefresh: true,
      }),
      makeIssueJob({
        delivery: "pg-bad-6",
        issueNumber: 216,
        mode: "follow-up",
        prNumber: 316,
        headSha: "sha",
        mergeOnly: false,
        strictRefresh: true,
      }),
    ];
    for (const job of invalid) {
      await expect(store.enqueueIssue(job)).rejects.toThrow(InvalidJobIntentError);
    }
    // Every rejection happens before the transaction, so the seven valid rows
    // above are still the only rows.
    expect(await countJobs(`1 = 1`)).toBe(shapes.length);
  });

  test("follow-up admission defers a distinct cause behind a leased row and dedupes replays", async () => {
    const wakeKey = "follow-up:kirmanak/demo#7:headsha";
    const followUpJob = (overrides: Partial<IssueJob> = {}): IssueJob =>
      makeIssueJob({
        mode: "follow-up",
        prNumber: 7,
        headSha: "headsha",
        trigger: { event: "issue_comment", sender: "alice", commentId: 1 },
        ...overrides,
      });
    const jobA = followUpJob({ delivery: "pg-wake-a" });
    expect(await store.enqueueIssue(jobA)).toEqual({ key: wakeKey, queued: true });
    const leased = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(leased?.state).toBe("leased");
    const jobB = followUpJob({
      delivery: "pg-wake-b",
      body: "Second wake",
      trigger: { event: "issue_comment", sender: "bob", commentId: 2 },
    });
    expect(await store.enqueueIssue(jobB)).toEqual({ key: wakeKey, queued: false, deferred: true });
    // The old row's payload is untouched: still A's delivery.
    const inflight = asRows<{ delivery: unknown; state: unknown }>(
      await sql.unsafe(`SELECT delivery, state FROM review_jobs WHERE job_key = $1`, [wakeKey])
    );
    expect(inflight).toHaveLength(1);
    expect(String(inflight[0]?.delivery)).toBe("pg-wake-a");
    expect(String(inflight[0]?.state)).toBe("leased");
    const pending = await store.wakeCauses.list(wakeKey, "pending");
    expect(pending).toHaveLength(1);
    expect(pending[0]?.payload).toMatchObject({
      trigger: { event: "issue_comment", sender: "bob", commentId: 2 },
      body: "Second wake",
    });
    // Replay of B with the same delivery creates no second cause.
    expect(await store.enqueueIssue(jobB)).toEqual({ key: wakeKey, queued: false });
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(1);
    // Replay of A's delivery creates none either: its cause is already promoted.
    expect(await store.enqueueIssue(jobA)).toEqual({ key: wakeKey, queued: false });
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(1);
    expect(await store.wakeCauses.list(wakeKey)).toHaveLength(2);
    // Settle A: B promotes, and a later replay of the now-promoted B still
    // creates nothing.
    const settled = await store.markPublished(leased!.id, leased!.leasedBy!, { state: "succeeded" });
    expect(settled).toMatchObject({ promoted: 1, parked: 0 });
    expect(await store.enqueueIssue(jobB)).toEqual({ key: wakeKey, queued: false });
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(0);
    expect(await countJobs(`state = 'queued'`)).toBe(1);
    // Consume the promoted row: replays of the consumed cause still create nothing.
    const leasedB = await store.lease("worker-2", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(leasedB?.delivery).toBe("pg-wake-b");
    await store.markPublished(leasedB!.id, leasedB!.leasedBy!, { state: "succeeded" });
    expect(await store.enqueueIssue(jobB)).toEqual({ key: wakeKey, queued: false });
    expect(await store.enqueueIssue(jobA)).toEqual({ key: wakeKey, queued: false });
    expect(await store.wakeCauses.list(wakeKey)).toHaveLength(2);
  });

  test("queued normal/merge-only interplay keeps each cause's intent on postgres", async () => {
    const wakeKey = "follow-up:kirmanak/demo#7:headsha";
    const followUpJob = (overrides: Partial<IssueJob> = {}): IssueJob =>
      makeIssueJob({
        mode: "follow-up",
        prNumber: 7,
        headSha: "headsha",
        trigger: { event: "issue_comment", sender: "alice", commentId: 1 },
        ...overrides,
      });
    await store.enqueueIssue(followUpJob({ delivery: "pg-normal-a" }));
    expect(
      await store.enqueueIssue(
        followUpJob({ delivery: "pg-merge-b", mergeOnly: true, trigger: { event: "push", sender: "alice" } })
      )
    ).toEqual({ key: wakeKey, queued: false, deferred: true });
    const pendingMerge = await store.wakeCauses.list(wakeKey, "pending");
    expect(pendingMerge).toHaveLength(1);
    expect(pendingMerge[0]?.payload).toMatchObject({ mergeOnly: true });
    const leasedNormal = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(leasedNormal?.payload).not.toMatchObject({ mergeOnly: true });
    const settledNormal = await store.markPublished(leasedNormal!.id, leasedNormal!.leasedBy!, {
      state: "succeeded",
    });
    expect(settledNormal).toMatchObject({ cancelled: false, promoted: 1, parked: 0 });
    const mergeRun = await store.lease("worker-2", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(mergeRun?.payload).toMatchObject({ mergeOnly: true });

    await sql.unsafe(`TRUNCATE review_jobs, follow_up_wake_causes RESTART IDENTITY`);
    await store.enqueueIssue(followUpJob({ delivery: "pg-merge-a", mergeOnly: true }));
    expect(await store.enqueueIssue(followUpJob({ delivery: "pg-normal-b" }))).toEqual({
      key: wakeKey,
      queued: false,
      deferred: true,
    });
    const pendingNormal = await store.wakeCauses.list(wakeKey, "pending");
    expect(pendingNormal).toHaveLength(1);
    expect((pendingNormal[0]?.payload as { mergeOnly?: boolean } | undefined)?.mergeOnly).toBeUndefined();
    const leasedMerge = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(leasedMerge?.payload).toMatchObject({ mergeOnly: true });
    const settledMerge = await store.markPublished(leasedMerge!.id, leasedMerge!.leasedBy!, {
      state: "succeeded",
    });
    expect(settledMerge).toMatchObject({ cancelled: false, promoted: 1, parked: 0 });
    const normalRun = await store.lease("worker-2", 60_000, new Date(), WORKER_JOB_KINDS);
    expect((normalRun?.payload as { mergeOnly?: boolean } | null)?.mergeOnly).toBeUndefined();
  });

  test("empty-delivery payloads dedupe canonically on postgres", async () => {
    const wakeKey = "follow-up:kirmanak/demo#7:headsha";
    const followUpJob = (overrides: Partial<IssueJob> = {}): IssueJob =>
      makeIssueJob({
        mode: "follow-up",
        prNumber: 7,
        headSha: "headsha",
        trigger: { event: "issue_comment", sender: "alice", commentId: 1 },
        ...overrides,
      });
    expect(await store.enqueueIssue(followUpJob({ delivery: "" }))).toEqual({ key: wakeKey, queued: true });
    expect(await store.enqueueIssue(followUpJob({ delivery: "" }))).toEqual({ key: wakeKey, queued: false });
    expect(await store.wakeCauses.list(wakeKey)).toHaveLength(1);
    const different = followUpJob({
      delivery: "",
      body: "A different wake",
      trigger: { event: "issue_comment", sender: "alice", commentId: 9 },
    });
    expect(await store.enqueueIssue(different)).toEqual({ key: wakeKey, queued: false, deferred: true });
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(1);
  });

  test("concurrent distinct enqueues both persist; identical concurrent persists once", async () => {
    const wakeKey = "follow-up:kirmanak/demo#7:headsha";
    const followUpJob = (overrides: Partial<IssueJob> = {}): IssueJob =>
      makeIssueJob({
        mode: "follow-up",
        prNumber: 7,
        headSha: "headsha",
        trigger: { event: "issue_comment", sender: "alice", commentId: 1 },
        ...overrides,
      });
    await store.enqueueIssue(followUpJob({ delivery: "pg-conc-a" }));
    const jobB = followUpJob({
      delivery: "pg-conc-b",
      trigger: { event: "issue_comment", sender: "b", commentId: 2 },
    });
    const jobC = followUpJob({
      delivery: "pg-conc-c",
      trigger: { event: "issue_comment", sender: "c", commentId: 3 },
    });
    const [resultB, resultC] = await Promise.all([store.enqueueIssue(jobB), store.enqueueIssue(jobC)]);
    expect(resultB).toEqual({ key: wakeKey, queued: false, deferred: true });
    expect(resultC).toEqual({ key: wakeKey, queued: false, deferred: true });
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(2);

    await sql.unsafe(`TRUNCATE review_jobs, follow_up_wake_causes RESTART IDENTITY`);
    await store.enqueueIssue(followUpJob({ delivery: "pg-dup-a" }));
    const jobD = followUpJob({ delivery: "pg-dup-d" });
    const [first, second] = await Promise.all([store.enqueueIssue(jobD), store.enqueueIssue({ ...jobD })]);
    expect([first, second]).toContainEqual({ key: wakeKey, queued: false, deferred: true });
    expect([first, second]).toContainEqual({ key: wakeKey, queued: false });
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(1);
  });

  test("a wake racing the settle is never stranded on postgres", async () => {
    const wakeKey = "follow-up:kirmanak/demo#7:headsha";
    const followUpJob = (overrides: Partial<IssueJob> = {}): IssueJob =>
      makeIssueJob({
        mode: "follow-up",
        prNumber: 7,
        headSha: "headsha",
        trigger: { event: "issue_comment", sender: "alice", commentId: 1 },
        ...overrides,
      });
    // True concurrent transactions: both sides take the same per-key
    // advisory lock, so the wake either records pending before the settle's
    // promote scan (then the settle promotes it) or inserts an ordinary row
    // after the settle. Either way exactly one queued row survives and no
    // pending cause is stranded.
    await store.enqueueIssue(followUpJob({ delivery: "pg-race-a" }));
    const leasedA = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    const jobB = followUpJob({ delivery: "pg-race-b" });
    const [enqueued, settled] = await Promise.all([
      store.enqueueIssue(jobB),
      store.markPublished(leasedA!.id, leasedA!.leasedBy!, { state: "succeeded" }),
    ]);
    expect(enqueued.key).toBe(wakeKey);
    expect(settled.cancelled).toBe(false);
    expect(await countJobs(`state = 'queued'`)).toBe(1);
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(0);
    expect(await store.wakeCauses.list(wakeKey)).toHaveLength(2);

    // Settle-first ordering inserts an ordinary row instead.
    await sql.unsafe(`TRUNCATE review_jobs, follow_up_wake_causes RESTART IDENTITY`);
    await store.enqueueIssue(followUpJob({ delivery: "pg-race2-a" }));
    const leasedFirst = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    await store.markPublished(leasedFirst!.id, leasedFirst!.leasedBy!, { state: "succeeded" });
    expect(await store.enqueueIssue(followUpJob({ delivery: "pg-race2-b" }))).toEqual({
      key: wakeKey,
      queued: true,
    });
    expect(await countJobs(`state = 'queued'`)).toBe(1);
  });

  test("generation reset between record and settle parks generation-reset on postgres", async () => {
    const wakeKey = "follow-up:kirmanak/demo#7:headsha";
    const followUpJob = (overrides: Partial<IssueJob> = {}): IssueJob =>
      makeIssueJob({
        mode: "follow-up",
        prNumber: 7,
        headSha: "headsha",
        trigger: { event: "issue_comment", sender: "alice", commentId: 1 },
        ...overrides,
      });
    await store.enqueueIssue(followUpJob({ delivery: "pg-gen-a" }));
    await store.enqueueIssue(followUpJob({ delivery: "pg-gen-b" }));
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(1);
    await store.clearIssueSkipLatch("kirmanak", "demo", 12);
    const leased = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    const settled = await store.markPublished(leased!.id, leased!.leasedBy!, { state: "succeeded" });
    expect(settled).toMatchObject({ cancelled: false, promoted: 0, parked: 1 });
    const parked = await store.wakeCauses.list(wakeKey, "parked");
    expect(parked).toHaveLength(1);
    expect(parked[0]?.parkReason).toBe("generation-reset");
    expect(await countJobs(`state = 'queued'`)).toBe(0);
    // A replay of the parked cause still creates nothing.
    expect(await store.enqueueIssue(followUpJob({ delivery: "pg-gen-b" }))).toEqual({
      key: wakeKey,
      queued: false,
    });
    expect(await store.wakeCauses.list(wakeKey)).toHaveLength(2);
  });

  test("follow-up persistence failure throws and leaves no trace on postgres", async () => {
    const wakeKey = "follow-up:kirmanak/demo#7:headsha";
    const followUpJob = (overrides: Partial<IssueJob> = {}): IssueJob =>
      makeIssueJob({
        mode: "follow-up",
        prNumber: 7,
        headSha: "headsha",
        trigger: { event: "issue_comment", sender: "alice", commentId: 1 },
        ...overrides,
      });
    await store.enqueueIssue(followUpJob({ delivery: "pg-fail-a" }));
    const jobB = followUpJob({ delivery: "pg-fail-b" });
    const record = store.wakeCauses.record.bind(store.wakeCauses);
    store.wakeCauses.record = async () => {
      throw new QueueUnavailableError("queue unavailable");
    };
    try {
      await expect(store.enqueueIssue(jobB)).rejects.toThrow("queue unavailable");
    } finally {
      store.wakeCauses.record = record;
    }
    expect(await countJobs(`job_key = $1`, [wakeKey])).toBe(1);
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(0);
    expect(await store.enqueueIssue(jobB)).toEqual({ key: wakeKey, queued: false, deferred: true });
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(1);
  });

  test("countCiWaiting counts router waits (CI, conflict, strict refresh) on postgres", async () => {
    const now = Date.now();
    const nowDate = new Date(now);
    expect(await store.countCiWaiting(nowDate)).toBe(0);
    const markers = [
      encodeCiPendingWait(now),
      encodeCiAbsentWait(now),
      encodeConflictWait(now),
      encodeStrictRefreshWait(now),
    ];
    for (const [i, marker] of markers.entries()) {
      await store.enqueue(makeJob({ prNumber: 900 + i, headSha: `pg-wait-sha-${i}`, delivery: `pg-wait-d${i}` }), {
        waitUntilMs: now + 60_000,
        waitMarker: marker,
        nowMs: now,
      });
      expect(isRouterWaitMarker(marker)).toBe(true);
    }
    expect(await store.countCiWaiting(nowDate)).toBe(4);

    // Expired waits are dispatchable again and not counted.
    for (const [i, marker] of markers.entries()) {
      await store.enqueue(
        makeJob({ prNumber: 910 + i, headSha: `pg-expired-sha-${i}`, delivery: `pg-expired-d${i}` }),
        {
          waitUntilMs: now - 60_000,
          waitMarker: marker,
          nowMs: now - 120_000,
        }
      );
    }
    expect(await store.countCiWaiting(nowDate)).toBe(4);

    // Backoff/retry markers stay parked but must not count toward the gauge.
    const excluded = [
      encodeQuotaWaitMarker(1, now),
      encodeInfraMarker(1, now),
      encodeCiLookupMarker(1, now),
      `conflict-lookup-retry:1:${now}`,
    ];
    for (const [i, marker] of excluded.entries()) {
      await store.enqueue(makeJob({ prNumber: 920 + i, headSha: `pg-retry-sha-${i}`, delivery: `pg-retry-d${i}` }), {
        waitUntilMs: now + 60_000,
        waitMarker: marker,
        nowMs: now,
      });
      expect(isRouterWaitMarker(marker)).toBe(false);
    }
    expect(await store.countCiWaiting(nowDate)).toBe(4);

    const text = await renderQueueMetrics(store, nowDate);
    expect(text).toContain(
      "# HELP jumi_review_ci_waiting_queued Reviews parked at a router wait (CI, merge conflict, strict refresh), not dispatchable"
    );
    expect(text).toContain("jumi_review_ci_waiting_queued 4");
  });

  // oldestQueuedAgeSeconds live-holder exclusion (#1512), Postgres twin of
  // the in-memory suite in review_jobs.test.ts. Timestamps are stamped
  // relative to a captured `nowMs` so ages are deterministic.
  const PG_CONFLICT_AGE_MS = 1_800_000;

  async function stampRow(id: number, createdAtMs: number, updatedAtMs: number, leasedUntilMs?: number) {
    await sql.unsafe(
      `UPDATE review_jobs SET created_at = $2::timestamptz, updated_at = $3::timestamptz,
         leased_until = COALESCE($4::timestamptz, leased_until) WHERE id = $1`,
      [
        id,
        new Date(createdAtMs).toISOString(),
        new Date(updatedAtMs).toISOString(),
        leasedUntilMs ? new Date(leasedUntilMs).toISOString() : null,
      ]
    );
  }

  async function singleRowId(where: string, params: unknown[] = []): Promise<number> {
    const rows = asRows<{ id: unknown }>(await sql.unsafe(`SELECT id FROM review_jobs WHERE ${where}`, params));
    expect(rows).toHaveLength(1);
    return Number(rows[0]!.id);
  }

  async function heldConflictPg() {
    const nowMs = Date.now();
    await store.enqueueIssue(
      makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: "pg-holder-sha", delivery: "pg-holder-d" })
    );
    await store.enqueueIssue(
      makeIssueJob({ mode: "conflict", prNumber: 7, headSha: "pg-conflict-sha", delivery: "pg-conflict-d" })
    );
    const holder = await store.lease("worker-1", 3_600_000, new Date(nowMs - 60_000), WORKER_JOB_KINDS);
    expect(holder?.kind).toBe("follow-up");
    const conflictId = await singleRowId(`state = 'queued'`);
    await stampRow(conflictId, nowMs - PG_CONFLICT_AGE_MS, nowMs - PG_CONFLICT_AGE_MS);
    await stampRow(holder!.id, nowMs - 3_600_000, nowMs - 60_000, nowMs + 3_540_000);
    return { nowMs, holderId: holder!.id, conflictId };
  }

  test("oldestQueuedAgeSeconds: a queued conflict held by a live follow-up reports age 0 on postgres", async () => {
    const { nowMs } = await heldConflictPg();
    const ages = await store.oldestQueuedAgeSeconds(new Date(nowMs));
    expect(ages.conflict).toBe(0);
    const text = await renderQueueMetrics(store, new Date(nowMs));
    expect(text).toContain('jumi_review_jobs_oldest_queued_age_seconds{kind="conflict"} 0');
    expect(text).toContain(
      "# HELP jumi_review_jobs_oldest_queued_age_seconds Age in seconds of the oldest queued job by kind; worker rows waiting for a live job on the same issue are excluded"
    );
  });

  test("oldestQueuedAgeSeconds: a stale holder heartbeat does not hide the queued conflict on postgres, even with leased_until in the future", async () => {
    const { nowMs, holderId } = await heldConflictPg();
    await stampRow(holderId, nowMs - 3_600_000, nowMs - LIVE_WORKER_HOLDER_MAX_AGE_MS - 60_000, nowMs + 3_540_000);
    const ages = await store.oldestQueuedAgeSeconds(new Date(nowMs));
    expect(Math.round(ages.conflict)).toBe(1_800);
  });

  test("oldestQueuedAgeSeconds: a held conflict plus a newer unheld conflict on another issue reports the unheld row's age on postgres", async () => {
    const { nowMs } = await heldConflictPg();
    await store.enqueueIssue(
      makeIssueJob({
        issueNumber: 13,
        htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/13",
        mode: "conflict",
        prNumber: 8,
        headSha: "pg-other-sha",
        delivery: "pg-other-d",
      })
    );
    const otherId = await singleRowId(`kind = 'conflict' AND issue_number = 13`);
    await stampRow(otherId, nowMs - 600_000, nowMs - 600_000);
    const ages = await store.oldestQueuedAgeSeconds(new Date(nowMs));
    expect(Math.round(ages.conflict)).toBe(600);
  });

  test("oldestQueuedAgeSeconds: a leased row for the same issue number in another repo does not hide the queued conflict on postgres", async () => {
    const nowMs = Date.now();
    await store.enqueueIssue(
      makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: "pg-holder-sha", delivery: "pg-holder-d" })
    );
    await store.enqueueIssue(
      makeIssueJob({
        repo: "other",
        htmlUrl: "https://gitea.kirmanak.stream/kirmanak/other/issues/12",
        mode: "conflict",
        prNumber: 7,
        headSha: "pg-conflict-sha",
        delivery: "pg-conflict-d",
      })
    );
    const holder = await store.lease("worker-1", 3_600_000, new Date(nowMs - 60_000), WORKER_JOB_KINDS);
    expect(holder?.kind).toBe("follow-up");
    const conflictId = await singleRowId(`kind = 'conflict'`);
    await stampRow(conflictId, nowMs - PG_CONFLICT_AGE_MS, nowMs - PG_CONFLICT_AGE_MS);
    await stampRow(holder!.id, nowMs - 3_600_000, nowMs - 60_000, nowMs + 3_540_000);
    const ages = await store.oldestQueuedAgeSeconds(new Date(nowMs));
    expect(Math.round(ages.conflict)).toBe(1_800);
  });

  test("oldestQueuedAgeSeconds: a leased review row does not hide a queued worker row and queued review ages are unchanged on postgres", async () => {
    const nowMs = Date.now();
    await store.enqueue(makeJob({ prNumber: 7, headSha: "pg-review-sha-1", delivery: "pg-review-d1" }));
    await store.enqueue(makeJob({ prNumber: 8, headSha: "pg-review-sha-2", delivery: "pg-review-d2" }));
    await store.enqueueIssue(
      makeIssueJob({ mode: "conflict", prNumber: 7, headSha: "pg-conflict-sha", delivery: "pg-conflict-d" })
    );
    const leasedReview = await store.lease("engine-1", 3_600_000, new Date(nowMs - 60_000));
    expect(leasedReview?.kind).toBe("review");
    // Give the review holder the worker issue number so only its kind can
    // keep it from hiding the queued conflict.
    await sql.unsafe(`UPDATE review_jobs SET issue_number = 12, updated_at = $2::timestamptz WHERE id = $1`, [
      leasedReview!.id,
      new Date(nowMs - 60_000).toISOString(),
    ]);
    const queuedReviewId = await singleRowId(`kind = 'review' AND state = 'queued'`);
    await stampRow(queuedReviewId, nowMs - 900_000, nowMs - 900_000);
    const conflictId = await singleRowId(`kind = 'conflict' AND state = 'queued'`);
    await stampRow(conflictId, nowMs - PG_CONFLICT_AGE_MS, nowMs - PG_CONFLICT_AGE_MS);
    const ages = await store.oldestQueuedAgeSeconds(new Date(nowMs));
    expect(Math.round(ages.conflict)).toBe(1_800);
    expect(Math.round(ages.review)).toBe(900);
  });

  test("oldestQueuedAgeSeconds: reclaim-owner holders (exact and prefixed) do not hide the queued conflict on postgres", async () => {
    const { nowMs, holderId } = await heldConflictPg();
    for (const owner of [RECLAIM_LEASED_BY, "reclaim:pg-test-token"]) {
      await sql.unsafe(`UPDATE review_jobs SET leased_by = $2, updated_at = $3::timestamptz WHERE id = $1`, [
        holderId,
        owner,
        new Date(nowMs - 60_000).toISOString(),
      ]);
      expect(isReclaimOwner(owner)).toBe(true);
      const ages = await store.oldestQueuedAgeSeconds(new Date(nowMs));
      expect(Math.round(ages.conflict)).toBe(1_800);
    }
  });

  test("oldestQueuedAgeSeconds: a holder left with leased_by NULL by expireLease does not hide the queued conflict on postgres", async () => {
    const { nowMs, holderId } = await heldConflictPg();
    expect(await store.expireLease(holderId, "worker-1", new Date(nowMs - 60_000))).toBe(true);
    const holder = await store.get(holderId);
    expect(holder?.state).toBe("leased");
    expect(holder?.leasedBy).toBeNull();
    await sql.unsafe(`UPDATE review_jobs SET updated_at = $2::timestamptz WHERE id = $1`, [
      holderId,
      new Date(nowMs - 60_000).toISOString(),
    ]);
    const ages = await store.oldestQueuedAgeSeconds(new Date(nowMs));
    expect(Math.round(ages.conflict)).toBe(1_800);
  });

  test("oldestQueuedAgeSeconds: a holder left with leased_by NULL by forceExpireLease does not hide the queued conflict on postgres", async () => {
    const { nowMs, holderId } = await heldConflictPg();
    const observed = await store.get(holderId);
    const expected = {
      generation: observed!.payload?.generation ?? 0,
      attempt: observed!.attempt,
      leasedBy: observed!.leasedBy,
    };
    expect(await store.forceExpireLease(holderId, expected, new Date(nowMs - 60_000))).toBe(true);
    const holder = await store.get(holderId);
    expect(holder?.state).toBe("leased");
    expect(holder?.leasedBy).toBeNull();
    await sql.unsafe(`UPDATE review_jobs SET updated_at = $2::timestamptz WHERE id = $1`, [
      holderId,
      new Date(nowMs - 60_000).toISOString(),
    ]);
    const ages = await store.oldestQueuedAgeSeconds(new Date(nowMs));
    expect(Math.round(ages.conflict)).toBe(1_800);
  });

  test("oldestQueuedAgeSeconds: a cancel-requested holder with a fresh heartbeat does not hide the queued conflict on postgres", async () => {
    const nowMs = Date.now();
    await store.enqueueIssue(
      makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: "pg-holder-sha", delivery: "pg-holder-d" })
    );
    const leased = await store.lease("worker-1", 3_600_000, new Date(nowMs - 60_000), WORKER_JOB_KINDS);
    expect(leased?.kind).toBe("follow-up");
    // No queued sibling yet: the cancel only flags the leased holder.
    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12)).toBe(0);
    expect(await store.isCancelRequested(leased!.id)).toBe(true);
    await store.enqueueIssue(
      makeIssueJob({ mode: "conflict", prNumber: 7, headSha: "pg-conflict-sha", delivery: "pg-conflict-d" })
    );
    const conflictId = await singleRowId(`kind = 'conflict' AND state = 'queued'`);
    await stampRow(conflictId, nowMs - PG_CONFLICT_AGE_MS, nowMs - PG_CONFLICT_AGE_MS);
    await sql.unsafe(`UPDATE review_jobs SET updated_at = $2::timestamptz WHERE id = $1`, [
      leased!.id,
      new Date(nowMs - 60_000).toISOString(),
    ]);
    const ages = await store.oldestQueuedAgeSeconds(new Date(nowMs));
    expect(Math.round(ages.conflict)).toBe(1_800);
  });

  test("oldestQueuedAgeSeconds: a queued quota-wait conflict reports its age with no holder on postgres", async () => {
    const nowMs = Date.now();
    await store.enqueueIssue(
      makeIssueJob({ mode: "conflict", prNumber: 7, headSha: "pg-conflict-sha", delivery: "pg-conflict-d" })
    );
    const conflictId = await singleRowId(`kind = 'conflict' AND state = 'queued'`);
    await stampRow(conflictId, nowMs - PG_CONFLICT_AGE_MS, nowMs - PG_CONFLICT_AGE_MS, nowMs + 60_000);
    await sql.unsafe(`UPDATE review_jobs SET error = $2 WHERE id = $1`, [
      conflictId,
      encodeQuotaWaitMarker(1, nowMs - PG_CONFLICT_AGE_MS),
    ]);
    const ages = await store.oldestQueuedAgeSeconds(new Date(nowMs));
    expect(Math.round(ages.conflict)).toBe(1_800);
  });

  test("oldestQueuedAgeSeconds: a queued quota-wait conflict reports its age even with a live holder on the same issue on postgres", async () => {
    const { nowMs, conflictId } = await heldConflictPg();
    await sql.unsafe(`UPDATE review_jobs SET error = $2, leased_until = $3::timestamptz WHERE id = $1`, [
      conflictId,
      encodeQuotaWaitMarker(1, nowMs - PG_CONFLICT_AGE_MS),
      new Date(nowMs + 60_000).toISOString(),
    ]);
    const ages = await store.oldestQueuedAgeSeconds(new Date(nowMs));
    expect(Math.round(ages.conflict)).toBe(1_800);
  });

  test("oldestQueuedAgeSeconds: once the holder settles, the queued conflict's age counts from its original created_at again on postgres", async () => {
    const { nowMs, holderId, conflictId } = await heldConflictPg();
    expect((await store.oldestQueuedAgeSeconds(new Date(nowMs))).conflict).toBe(0);
    await store.markPublished(holderId, "worker-1", { state: "succeeded" });
    const conflict = await store.get(conflictId);
    expect(conflict?.state).toBe("queued");
    const ages = await store.oldestQueuedAgeSeconds(new Date(nowMs));
    expect(Math.round(ages.conflict)).toBe(1_800);
  });

  // Worker priority (issue #1543), Postgres twins of the in-memory suite
  // in review_jobs.test.ts: peek and lease share one tier order.
  async function workerPriorityRowsPg() {
    await store.enqueueIssue(makeIssueJob({ delivery: "pg-wp-impl-d" }));
    await store.enqueueIssue(
      makeIssueJob({
        mode: "follow-up",
        prNumber: 7,
        headSha: "pg-wp-fu-sha",
        delivery: "pg-wp-fu-d",
        issueNumber: 21,
        htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/21",
      })
    );
    await store.enqueueIssue(
      makeIssueJob({
        mode: "conflict",
        prNumber: 8,
        headSha: "pg-wp-cf-sha",
        delivery: "pg-wp-cf-d",
        issueNumber: 22,
        htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/22",
      })
    );
    return {
      implementId: await singleRowId(`kind = 'implement'`),
      followUpId: await singleRowId(`kind = 'follow-up'`),
      conflictId: await singleRowId(`kind = 'conflict'`),
    };
  }

  test("worker priority: follow-up and conflict lease before an older implement on postgres, peek agreeing", async () => {
    const nowMs = Date.now();
    const ids = await workerPriorityRowsPg();
    await stampRow(ids.implementId, nowMs - 2 * 3_600_000, nowMs - 2 * 3_600_000);
    await stampRow(ids.followUpId, nowMs - 3_600_000, nowMs - 3_600_000);
    await stampRow(ids.conflictId, nowMs - 1_800_000, nowMs - 1_800_000);
    const peeked = await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs));
    expect(peeked.map((row) => row.kind)).toEqual(["follow-up", "conflict", "implement"]);
    expect((await store.lease("w1", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.id).toBe(peeked[0]?.id);
    expect((await store.lease("w2", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.kind).toBe("conflict");
    expect((await store.lease("w3", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.kind).toBe("implement");
  });

  test("worker priority: an implement due for more than 24 hours beats a newer follow-up on postgres", async () => {
    const nowMs = Date.now();
    const ids = await workerPriorityRowsPg();
    await stampRow(ids.implementId, nowMs - 30 * 3_600_000, nowMs - 30 * 3_600_000);
    await stampRow(ids.followUpId, nowMs - 3_600_000, nowMs - 3_600_000);
    await stampRow(ids.conflictId, nowMs - 1_800_000, nowMs - 1_800_000);
    const peeked = await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs));
    expect(peeked.map((row) => row.kind)).toEqual(["implement", "follow-up", "conflict"]);
    expect((await store.lease("w1", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.kind).toBe("implement");
  });

  test("worker priority: an implement due for exactly 24 hours already competes on postgres", async () => {
    const nowMs = Date.now();
    const ids = await workerPriorityRowsPg();
    await stampRow(ids.implementId, nowMs - 24 * 3_600_000, nowMs - 24 * 3_600_000);
    await stampRow(ids.followUpId, nowMs - 3_600_000, nowMs - 3_600_000);
    expect((await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs)))[0]?.kind).toBe("implement");
  });

  test("worker priority: an implement created three days ago but due a minute ago (timer) loses to a newer follow-up on postgres", async () => {
    const nowMs = Date.now();
    const ids = await workerPriorityRowsPg();
    await stampRow(ids.implementId, nowMs - 3 * 24 * 3_600_000, nowMs - 3 * 24 * 3_600_000);
    await stampRow(ids.followUpId, nowMs - 3_600_000, nowMs - 3_600_000);
    // The row sat on a timer (infra backoff) until a minute ago; the wait
    // does not count towards its due age.
    const leased = await store.leaseJobById(ids.implementId, "w1", 60_000, new Date(nowMs - 120_000));
    expect(leased.leased).toBe(true);
    expect(
      await store.requeueInfra(
        ids.implementId,
        "w1",
        60_000,
        encodeInfraMarker(1, nowMs - 120_000),
        new Date(nowMs - 120_000)
      )
    ).toBe(true);
    const peeked = await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs));
    expect(peeked.map((row) => row.kind)).toEqual(["follow-up", "conflict", "implement"]);
    expect((await store.lease("w2", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.kind).toBe("follow-up");
  });

  test("worker priority: time parked on the model-run limit does not count towards the 24 hours on postgres", async () => {
    const nowMs = Date.now();
    const ids = await workerPriorityRowsPg();
    const parkedAtMs = nowMs - 3 * 24 * 3_600_000;
    await stampRow(ids.implementId, parkedAtMs, parkedAtMs);
    await stampRow(ids.followUpId, nowMs - 3_600_000, nowMs - 3_600_000);
    const leased = await store.leaseJobById(ids.implementId, "w1", 60_000, new Date(parkedAtMs));
    expect(leased.leased).toBe(true);
    const marker = encodeLimitWaitMarker({ dueAtMs: nowMs - 60_000, parkedAtMs });
    expect(
      await store.parkModelRunWait(ids.implementId, "w1", marker, new Date(nowMs - 60_000), new Date(parkedAtMs))
    ).toBe(true);
    const peeked = await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs));
    expect(peeked.map((row) => row.kind)).toEqual(["follow-up", "conflict", "implement"]);
    expect((await store.lease("w2", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.kind).toBe("follow-up");
  });

  test("worker priority: an early quota-rest release counts as due from the release, not creation, on postgres", async () => {
    const nowMs = Date.now();
    const ids = await workerPriorityRowsPg();
    const parkedAtMs = nowMs - 3 * 24 * 3_600_000;
    await stampRow(ids.implementId, parkedAtMs, parkedAtMs, nowMs + 24 * 3_600_000);
    await stampRow(ids.followUpId, nowMs - 3_600_000, nowMs - 3_600_000);
    await stampRow(ids.conflictId, nowMs - 1_800_000, nowMs - 1_800_000);
    const marker = encodeLimitWaitMarker({
      limitName: "MAX_QUOTA_PERCENT_WEEKLY",
      dueAtMs: nowMs + 24 * 3_600_000,
      parkedAtMs,
    });
    await sql.unsafe(`UPDATE review_jobs SET error = $2 WHERE id = $1`, [ids.implementId, marker]);
    // Resting until tomorrow: only the follow-up and conflict are runnable.
    expect((await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs))).map((row) => row.kind)).toEqual([
      "follow-up",
      "conflict",
    ]);
    // A newer quota reading lifts the rest early; due age counts from now.
    expect(await store.wakeQuotaRestWaiters(["MAX_QUOTA_PERCENT_WEEKLY"], new Date(nowMs))).toBe(1);
    expect((await store.get(ids.implementId))?.leasedUntil).toBe(nowMs);
    expect((await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs))).map((row) => row.kind)).toEqual([
      "follow-up",
      "conflict",
      "implement",
    ]);
    // 24 hours after the release it competes oldest-first instead of deferring.
    expect(
      (await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs + 25 * 3_600_000))).map((row) => row.kind)
    ).toEqual(["implement", "follow-up", "conflict"]);
    expect((await store.lease("w1", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.kind).toBe("follow-up");
  });

  test("worker priority: a follow-up whose wait has not passed does not block a due implement on postgres", async () => {
    const nowMs = Date.now();
    const ids = await workerPriorityRowsPg();
    await stampRow(ids.implementId, nowMs - 2 * 3_600_000, nowMs - 2 * 3_600_000);
    await stampRow(ids.followUpId, nowMs - 3 * 3_600_000, nowMs - 3 * 3_600_000, nowMs + 60_000);
    await stampRow(ids.conflictId, nowMs - 3_600_000, nowMs - 3_600_000, nowMs + 120_000);
    const peeked = await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs));
    expect(peeked.map((row) => row.kind)).toEqual(["implement"]);
    expect((await store.lease("w1", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.kind).toBe("implement");
    expect(await store.lease("w2", 60_000, new Date(nowMs), WORKER_JOB_KINDS)).toBeUndefined();
  });

  test("reviews keep oldest-first order in their own queue on postgres", async () => {
    const nowMs = Date.now();
    await store.enqueue(makeJob({ prNumber: 7, headSha: "pg-wp-review-newer", delivery: "pg-wp-review-d1" }));
    await store.enqueue(makeJob({ prNumber: 8, headSha: "pg-wp-review-older", delivery: "pg-wp-review-d2" }));
    const newerId = await singleRowId(`pr_number = 7`);
    const olderId = await singleRowId(`pr_number = 8`);
    await stampRow(newerId, nowMs - 3_600_000, nowMs - 3_600_000);
    await stampRow(olderId, nowMs - 2 * 3_600_000, nowMs - 2 * 3_600_000);
    const peeked = await store.peekRunnable(["review"], 10, new Date(nowMs));
    expect(peeked.map((row) => row.prNumber)).toEqual([8, 7]);
    expect((await store.lease("e1", 60_000, new Date(nowMs)))?.prNumber).toBe(8);
  });

  test("finding responses update the newest matching row on postgres", async () => {
    if (!pgDatabaseUrl) return;
    await sql.unsafe(`TRUNCATE jumi_review_findings RESTART IDENTITY`);
    const owner = "kirmanak";
    const repo = "demo";
    const base = {
      forge: "gitea",
      owner,
      repo,
      severity: "bug" as const,
      reviewerRunner: "opencode",
      writerRunner: "",
      reviewRound: 1,
      outcome: "repeated" as const,
    };
    // By fingerprint: two rows share the fingerprint, the newest wins.
    await store.recordReviewFindings([
      { ...base, prNumber: 201, fingerprint: "fp-target", path: "src/a.ts", line: 10 },
      { ...base, prNumber: 201, fingerprint: "fp-target", path: "src/a.ts", line: 10 },
    ]);
    expect(
      await store.recordFindingResponse({
        owner,
        repo,
        prNumber: 201,
        fingerprint: "fp-target",
        status: "fixed",
        reason: "fixed it",
      })
    ).toBe(true);
    {
      const rows = asRows<{ id: unknown; worker_status: unknown; worker_reason: unknown }>(
        await sql.unsafe(
          `SELECT id, worker_status, worker_reason FROM jumi_review_findings WHERE owner = $1 AND repo = $2 AND pr_number = $3 ORDER BY id`,
          [owner, repo, 201]
        )
      );
      expect(rows).toHaveLength(2);
      expect(String(rows[0]?.worker_status ?? "")).toBe("");
      expect(String(rows[1]?.worker_status ?? "")).toBe("fixed");
      expect(String(rows[1]?.worker_reason ?? "")).toBe("fixed it");
    }
    // By path and line: a location shared by two findings is ambiguous and writes nothing.
    await store.recordReviewFindings([
      { ...base, prNumber: 202, fingerprint: "fp-b1", path: "src/b.ts", line: 20 },
      { ...base, prNumber: 202, fingerprint: "fp-b2", path: "src/b.ts", line: 20 },
    ]);
    expect(
      await store.recordFindingResponse({
        owner,
        repo,
        prNumber: 202,
        fingerprint: "does-not-match",
        path: "src/b.ts",
        line: 20,
        status: "unchanged",
        reason: "guarded",
      })
    ).toBe(false);
    {
      const rows = asRows<{ id: unknown; worker_status: unknown; worker_reason: unknown }>(
        await sql.unsafe(
          `SELECT id, worker_status, worker_reason FROM jumi_review_findings WHERE owner = $1 AND repo = $2 AND pr_number = $3 ORDER BY id`,
          [owner, repo, 202]
        )
      );
      expect(rows).toHaveLength(2);
      expect(String(rows[0]?.worker_status ?? "")).toBe("");
      expect(String(rows[1]?.worker_status ?? "")).toBe("");
    }
    // An unambiguous location still lands when the fingerprint misses.
    await store.recordReviewFindings([{ ...base, prNumber: 204, fingerprint: "fp-d1", path: "src/d.ts", line: 7 }]);
    expect(
      await store.recordFindingResponse({
        owner,
        repo,
        prNumber: 204,
        fingerprint: "does-not-match",
        path: "src/d.ts",
        line: 7,
        status: "unchanged",
        reason: "guarded",
      })
    ).toBe(true);
    {
      const rows = asRows<{ id: unknown; worker_status: unknown; worker_reason: unknown }>(
        await sql.unsafe(
          `SELECT id, worker_status, worker_reason FROM jumi_review_findings WHERE owner = $1 AND repo = $2 AND pr_number = $3 ORDER BY id`,
          [owner, repo, 204]
        )
      );
      expect(rows).toHaveLength(1);
      expect(String(rows[0]?.worker_status ?? "")).toBe("unchanged");
      expect(String(rows[0]?.worker_reason ?? "")).toBe("guarded");
    }
    // By path with no line: an ambiguous path writes nothing.
    await store.recordReviewFindings([
      { ...base, prNumber: 203, fingerprint: "fp-c1", path: "src/c.ts", line: 5 },
      { ...base, prNumber: 203, fingerprint: "fp-c2", path: "src/c.ts", line: 0 },
    ]);
    expect(
      await store.recordFindingResponse({
        owner,
        repo,
        prNumber: 203,
        path: "src/c.ts",
        status: "needs_maintainer",
        reason: "needs help",
      })
    ).toBe(false);
    {
      const rows = asRows<{ id: unknown; worker_status: unknown; worker_reason: unknown; line: unknown }>(
        await sql.unsafe(
          `SELECT id, worker_status, worker_reason, line FROM jumi_review_findings WHERE owner = $1 AND repo = $2 AND pr_number = $3 ORDER BY id`,
          [owner, repo, 203]
        )
      );
      expect(rows).toHaveLength(2);
      expect(String(rows[0]?.worker_status ?? "")).toBe("");
      expect(String(rows[1]?.worker_status ?? "")).toBe("");
    }
    // An unambiguous path-only write still lands on the single row.
    await store.recordReviewFindings([{ ...base, prNumber: 205, fingerprint: "fp-e1", path: "src/e.ts", line: 0 }]);
    expect(
      await store.recordFindingResponse({
        owner,
        repo,
        prNumber: 205,
        path: "src/e.ts",
        status: "needs_maintainer",
        reason: "needs help",
      })
    ).toBe(true);
    // A non-matching selector returns false without throwing.
    await expect(
      store.recordFindingResponse({
        owner,
        repo,
        prNumber: 203,
        fingerprint: "missing",
        path: "src/nowhere.ts",
        line: 1,
        status: "fixed",
        reason: "x",
      })
    ).resolves.toBe(false);
  });

  test("two model-run admits racing for the last window slot admit exactly one", async () => {
    if (!pgDatabaseUrl) return;
    const t0 = 1_700_000_000_000;
    const seeded = await store.admitModelRun({
      jobId: 1,
      jobKey: "review:o/r#1:seed",
      kind: "review",
      limit: 2,
      now: new Date(t0),
    });
    expect(seeded.admitted).toBe(true);

    // Hold the admission advisory lock in an open transaction so both racers
    // queue at the same check-then-insert boundary before either counts.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lockHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      lockHeld = resolve;
    });
    const holder = sql.begin(async (tx) => {
      await tx.unsafe(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ["jumi_model_run_limit"]);
      lockHeld();
      await gate;
    });
    const sqlA = openTestSqlClient(pgDatabaseUrl);
    const sqlB = openTestSqlClient(pgDatabaseUrl);
    try {
      const storeA = new PgReviewJobStore(sqlA);
      const storeB = new PgReviewJobStore(sqlB);
      await held;
      const admitAt = new Date(t0 + 1_000);
      const racing = [
        storeA.admitModelRun({ jobId: 2, jobKey: "review:o/r#2:a", kind: "review", limit: 2, now: admitAt }),
        storeB.admitModelRun({ jobId: 3, jobKey: "review:o/r#3:b", kind: "review", limit: 2, now: admitAt }),
      ];
      try {
        await waitForBlockedModelRunAdmits(2);
      } finally {
        release();
        await holder;
      }
      const results = await Promise.all(racing);
      expect(results.filter((r) => r.admitted)).toHaveLength(1);
      expect(results.filter((r) => !r.admitted)).toHaveLength(1);
      const refused = results.find((r) => !r.admitted);
      expect(refused?.limit).toBe(2);
      expect(refused?.dueAtMs).toBe(t0 + MODEL_RUN_WINDOW_MS);
      expect(await store.countModelRunsInWindow(admitAt)).toBe(2);
      // A later run in the same lease records without rechecking the cap.
      await store.recordModelRun({ jobId: 2, jobKey: "review:o/r#2:a", kind: "review", now: admitAt });
      expect(await store.countModelRunsInWindow(admitAt)).toBe(3);
    } finally {
      await sqlA.close?.();
      await sqlB.close?.();
    }
  });

  test("api-key monthly spend rows replace assumed costs once and wake a matching waiter", async () => {
    if (!pgDatabaseUrl) return;
    const t0 = Date.UTC(2026, 1, 15, 12, 0, 0);
    const nextMonth = Date.UTC(2026, 2, 1, 0, 0, 0);
    const cap = 15;
    const a = await store.admitModelRun({
      jobId: 1,
      jobKey: "api-a",
      kind: "implement",
      limit: null,
      apiKey: true,
      usdCap: cap,
      now: new Date(t0),
    });
    expect(a.admitted).toBe(true);
    expect(a.assumedUsd).toBe(10);
    await store.recordModelRunCost({
      runId: a.runId ?? 0,
      totalCostUsd: 0,
      sessionId: "sess-pg",
      now: new Date(t0 + 1_000),
    });
    expect((await store.getApiKeyMonthlySpend(new Date(t0))).spentUsd).toBe(10);
    const b = await store.admitModelRun({
      jobId: 2,
      jobKey: "api-b",
      kind: "review",
      limit: null,
      apiKey: true,
      usdCap: cap,
      now: new Date(t0 + 2_000),
    });
    expect(b.admitted).toBe(true);
    expect(b.assumedUsd).toBe(10);
    expect((await store.getApiKeyMonthlySpend(new Date(t0))).spentUsd).toBe(20);
    const c = await store.admitModelRun({
      jobId: 3,
      jobKey: "api-c",
      kind: "implement",
      limit: null,
      apiKey: true,
      usdCap: cap,
      now: new Date(t0 + 3_000),
    });
    expect(c.admitted).toBe(false);
    expect(c.limitName).toBe(MAX_API_KEY_USD_PER_MONTH_ENV);
    expect(c.dueAtMs).toBe(nextMonth);
    await store.enqueue(makeJob({ delivery: "pg-api-waiter", prNumber: 300 }), {
      waitUntilMs: nextMonth,
      waitMarker: encodeLimitWaitMarker({
        limitName: MAX_API_KEY_USD_PER_MONTH_ENV,
        dueAtMs: nextMonth,
        parkedAtMs: t0,
        carriedError: null,
      }),
    });
    const replaced = await store.recordModelRunCost({
      runId: b.runId ?? 0,
      totalCostUsd: 4,
      sessionId: "sess-pg",
      now: new Date(t0 + 4_000),
    });
    expect(replaced.monthSpendUsd).toBe(4);
    expect(await store.wakeQuotaRestWaiters([MAX_API_KEY_USD_PER_MONTH_ENV], new Date(t0 + 4_000))).toBe(1);
    const waiterRow = await store.get(1);
    expect(waiterRow?.leasedUntil).toBe(t0 + 4_000);
  });

  test("api-key assumed cost is released when the child never started", async () => {
    if (!pgDatabaseUrl) return;
    const t0 = Date.UTC(2026, 1, 15, 12, 0, 0);
    const cap = 10;
    const a = await store.admitModelRun({
      jobId: 1,
      jobKey: "api-release-a",
      kind: "implement",
      limit: null,
      apiKey: true,
      usdCap: cap,
      now: new Date(t0),
    });
    expect(a.admitted).toBe(true);
    expect(a.monthSpendUsd).toBe(10);
    const refused = await store.admitModelRun({
      jobId: 2,
      jobKey: "api-release-b",
      kind: "review",
      limit: null,
      apiKey: true,
      usdCap: cap,
      now: new Date(t0 + 1_000),
    });
    expect(refused.admitted).toBe(false);
    expect(refused.limitName).toBe(MAX_API_KEY_USD_PER_MONTH_ENV);
    const released = await store.releaseModelRun({ runId: a.runId ?? 0, now: new Date(t0 + 2_000) });
    expect(released.monthSpendUsd).toBe(0);
    const next = await store.admitModelRun({
      jobId: 3,
      jobKey: "api-release-c",
      kind: "implement",
      limit: null,
      apiKey: true,
      usdCap: cap,
      now: new Date(t0 + 3_000),
    });
    expect(next.admitted).toBe(true);
    expect(next.assumedUsd).toBe(10);
    const reported = await store.recordModelRunCost({
      runId: next.runId ?? 0,
      totalCostUsd: 1,
      sessionId: "sess-pg-release",
      now: new Date(t0 + 4_000),
    });
    expect(reported.monthSpendUsd).toBe(1);
    const afterReport = await store.releaseModelRun({ runId: next.runId ?? 0, now: new Date(t0 + 5_000) });
    expect(afterReport.monthSpendUsd).toBe(1);
  });

  test("api-key admission with no cap reports the same month spend on both stores", async () => {
    if (!pgDatabaseUrl) return;
    const t0 = Date.UTC(2026, 1, 15, 12, 0, 0);
    const admitTwice = async (target: MemoryReviewJobStore | PgReviewJobStore, prefix: string) => {
      const first = await target.admitModelRun({
        jobId: null,
        jobKey: `${prefix}-one`,
        kind: "review",
        limit: null,
        apiKey: true,
        usdCap: null,
        now: new Date(t0),
      });
      const second = await target.admitModelRun({
        jobId: null,
        jobKey: `${prefix}-two`,
        kind: "implement",
        limit: null,
        apiKey: true,
        usdCap: null,
        now: new Date(t0 + 1_000),
      });
      return [first.monthSpendUsd, second.monthSpendUsd];
    };
    const memorySpend = await admitTwice(new MemoryReviewJobStore(), "api-uncapped-memory");
    const pgSpend = await admitTwice(store, "api-uncapped-pg");
    expect(memorySpend).toEqual([10, 20]);
    expect(pgSpend).toEqual(memorySpend);
  });

  test("a limit-wait park restores its carried marker on lease, through reclaim, and a repeat enqueue keeps it", async () => {
    if (!pgDatabaseUrl) return;
    const t0 = 1_700_100_000_000;
    await store.enqueue(makeJob({ delivery: "park-1" }));
    const leased = (await store.lease("engine-1", 60_000, new Date(t0)))!;
    expect(leased.state).toBe("leased");
    const carried = encodeQuotaWaitMarker(2, t0);
    const dueAtMs = t0 + 100_000;
    const parked = await settleModelRunLimitWait({
      store,
      row: leased,
      leasedBy: "engine-1",
      err: new ModelRunLimitWaitError({ limit: 2, dueAtMs }),
      previousError: carried,
      nowMs: t0,
      logger: () => {},
    });
    expect(parked).toBe(true);
    const held = (await store.get(leased.id))!;
    expect(held.state).toBe("queued");
    expect(held.leasedUntil).toBe(dueAtMs);
    expect(parseLimitWaitMarker(held.error)?.limitName).toBe("MAX_MODEL_RUNS_PER_24H");
    expect(parseLimitWaitMarker(held.error)?.carriedError).toBe(carried);
    expect(await store.countModelRunWaiters("MAX_MODEL_RUNS_PER_24H")).toBe(1);
    expect(await store.countModelRunWaiters("OTHER_LIMIT")).toBe(0);

    // A repeated enqueue does not shorten the wait, with or without its own wait.
    await store.enqueue(makeJob({ delivery: "park-2" }));
    await store.enqueue(makeJob({ delivery: "park-3" }), {
      waitUntilMs: t0 + 1_000,
      waitMarker: encodeConflictWait(t0),
    });
    const afterRepeat = (await store.get(leased.id))!;
    expect(afterRepeat.state).toBe("queued");
    expect(afterRepeat.leasedUntil).toBe(dueAtMs);
    expect(afterRepeat.error).toBe(held.error);

    // The due-time lease restores the carried marker, pausing its elapsed budget by the wait.
    const resumed = await store.lease("engine-2", 60_000, new Date(dueAtMs));
    expect(resumed?.id).toBe(leased.id);
    const expected = shiftElapsedTimestamps(carried, dueAtMs - t0);
    expect(resumed?.error).toBe(expected);
    expect((await store.get(leased.id))?.error).toBe(expected);

    // A pod that dies mid-run is reclaimed and the next lease keeps the restored marker unchanged.
    expect(await store.expireLease(resumed!.id, "engine-2", new Date(dueAtMs + 1_000))).toBe(true);
    const reclaimed = await store.reclaimExpired(2, new Date(dueAtMs + 2_000));
    expect(reclaimed.requeued).toHaveLength(1);
    expect(reclaimed.requeued[0]?.error).toBe(expected);
    const again = await store.lease("engine-3", 60_000, new Date(dueAtMs + 3_000));
    expect(again?.error).toBe(expected);
  });

  test("job-mode schema check covers the review handover pending table", async () => {
    if (!pgDatabaseUrl) return;
    await sql.unsafe(`DROP TABLE IF EXISTS review_handover_pending`);
    await expect(assertLedgerSchema(sql)).rejects.toThrow("review_handover_pending");

    // The router migration recreates the table; the job-mode check passes.
    await store.migrate();
    await assertLedgerSchema(sql);
  });

  test("job-mode schema check covers the API-key spend columns on jumi_model_runs", async () => {
    if (!pgDatabaseUrl) return;
    await sql.unsafe(
      `ALTER TABLE jumi_model_runs
       DROP COLUMN IF EXISTS api_key,
       DROP COLUMN IF EXISTS cost_usd,
       DROP COLUMN IF EXISTS cost_reported,
       DROP COLUMN IF EXISTS session_id,
       DROP COLUMN IF EXISTS reported_total_usd`
    );
    await expect(assertLedgerSchema(sql)).rejects.toThrow(
      "jumi_model_runs missing columns: api_key, cost_usd, cost_reported, session_id, reported_total_usd"
    );

    // The router migration restores the columns and index; the job-mode check passes.
    await store.migrate();
    await assertLedgerSchema(sql);
  });
});
