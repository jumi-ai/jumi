import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { encodeLimitWaitMarker, MODEL_RUN_WINDOW_MS } from "../src/model_run_limit.ts";
import { PgReviewJobStore, WORKER_JOB_KINDS } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { makeIssueJob } from "./fixtures.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const T0 = 70_000_000_000;

describePg("Pg issue-work limits against real postgres", () => {
  let sql!: SqlClient;
  let store!: PgReviewJobStore;

  function asRows<T>(result: unknown): T[] {
    return Array.isArray(result) ? (result as T[]) : [];
  }

  async function placeCount(owner = "kirmanak", repo = "demo"): Promise<number> {
    const rows = asRows<{ n: unknown }>(
      await sql.unsafe(`SELECT COUNT(*)::int AS n FROM jumi_issue_work_places WHERE owner = $1 AND repo = $2`, [
        owner,
        repo,
      ])
    );
    return Number(rows[0]?.n ?? 0);
  }

  async function waitForAdvisoryWaiter(probe: SqlClient, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rows = asRows<{ n: unknown }>(
        await probe.unsafe(
          `SELECT COUNT(*)::int AS n FROM pg_stat_activity
           WHERE wait_event_type = 'Lock' AND query LIKE '%pg_advisory_xact_lock%' AND pid <> pg_backend_pid()`
        )
      );
      if (Number(rows[0]?.n ?? 0) >= 1) return;
      await Bun.sleep(10);
    }
    throw new Error("timed out waiting for a transaction to block on the issue-work advisory lock");
  }

  async function leaseIssue(issueNumber: number, leasedBy: string, now = T0) {
    await store.enqueueIssue(makeIssueJob({ issueNumber, delivery: `d${issueNumber}` }));
    const row = await store.lease(leasedBy, 60_000, new Date(now), WORKER_JOB_KINDS);
    if (!row) throw new Error("lease failed");
    return row;
  }

  function limitWaitMarker(limitName: string, dueAtMs: number, parkedAtMs: number): string {
    return encodeLimitWaitMarker({ limitName, dueAtMs, parkedAtMs, carriedError: null });
  }

  beforeAll(async () => {
    if (!pgDatabaseUrl) return;
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgReviewJobStore(sql);
    await sql.unsafe(`DROP TABLE IF EXISTS jumi_issue_work_places, jumi_issue_work_state, jumi_issue_work_deployment`);
    await store.migrate();
  });

  afterAll(async () => {
    await (sql as SqlClient | undefined)?.close?.();
  });

  beforeEach(async () => {
    if (!pgDatabaseUrl) return;
    await sql.unsafe(
      `TRUNCATE review_jobs, jumi_model_runs, jumi_issue_work_places, jumi_issue_work_state, jumi_issue_work_deployment RESTART IDENTITY`
    );
  });

  test("admit waits at max_open_prs, takes one place, reuses it, and an existing-work issue takes none", async () => {
    const row = await leaseIssue(12, "worker-1");
    const base = {
      owner: "kirmanak",
      repo: "demo",
      limits: { maxOpenPrs: 2, maxNewIssuesPerDay: null },
      modelRunLimit: null,
    };
    const waiting = await store.admitIssueWork({
      ...base,
      jobId: row.id,
      jobKey: row.jobKey,
      issueNumber: 12,
      now: new Date(T0),
      readOpenPulls: async () => ({ openJumiPullCount: 2, existingIssueWork: false }),
    });
    expect(waiting).toMatchObject({
      status: "wait",
      limitName: "MAX_OPEN_PRS_PER_REPO",
      dueAtMs: T0 + MODEL_RUN_WINDOW_MS,
    });
    expect(await placeCount()).toBe(0);

    const admitted = await store.admitIssueWork({
      ...base,
      jobId: row.id,
      jobKey: row.jobKey,
      issueNumber: 12,
      now: new Date(T0 + 1),
      readOpenPulls: async () => ({ openJumiPullCount: 1, existingIssueWork: false }),
    });
    expect(admitted).toMatchObject({
      status: "admitted",
      reused: false,
      newPlace: true,
      countsAsNewIssue: true,
      openPrCount: 1,
    });
    expect(await placeCount()).toBe(1);

    const reused = await store.admitIssueWork({
      ...base,
      jobId: row.id,
      jobKey: row.jobKey,
      issueNumber: 12,
      now: new Date(T0 + 2),
      readOpenPulls: async () => {
        throw new Error("a held place reuses without reading pulls");
      },
    });
    expect(reused).toMatchObject({ status: "admitted", reused: true, newPlace: false, countsAsNewIssue: true });
    expect(await placeCount()).toBe(1);

    const row13 = await leaseIssue(13, "worker-2");
    const existing = await store.admitIssueWork({
      ...base,
      jobId: row13.id,
      jobKey: row13.jobKey,
      issueNumber: 13,
      now: new Date(T0 + 3),
      readOpenPulls: async () => ({ openJumiPullCount: 1, existingIssueWork: true }),
    });
    expect(existing).toMatchObject({ status: "existing-work", openPrCount: 1 });
    expect(await placeCount()).toBe(1);

    expect(await store.markIssueWorkPrOpened({ jobId: row.id, jobKey: row.jobKey })).toBe(true);
    expect(await store.markIssueWorkPrOpened({ jobId: row.id, jobKey: row.jobKey })).toBe(false);
    expect(await placeCount()).toBe(0);
  });

  test("tracked run records count new issue starts once per job and both insert paths write issue fields", async () => {
    const record = async (jobId: number, issueNumber: number, countsAsNewIssue: boolean, now: number) =>
      store.admitModelRun({
        jobId,
        jobKey: `implement:kirmanak/demo#${issueNumber}`,
        kind: "implement",
        limit: null,
        issueWork: { owner: "kirmanak", repo: "demo", issueNumber, countsAsNewIssue },
        now: new Date(now),
      });
    await record(21, 21, true, T0);
    await record(21, 21, true, T0 + 100);
    await record(22, 22, false, T0 + 200);
    await record(23, 23, true, T0 + 300);
    await record(24, 24, true, T0 + 400);
    const plainRows = asRows<{
      job_id: unknown;
      owner: unknown;
      repo: unknown;
      issue_number: unknown;
      new_issue_start: unknown;
    }>(
      await sql.unsafe(
        `SELECT job_id, owner, repo, issue_number, new_issue_start FROM jumi_model_runs WHERE api_key = FALSE ORDER BY id`
      )
    );
    expect(
      plainRows.map((r) => [Number(r.job_id), r.owner, r.repo, Number(r.issue_number), r.new_issue_start])
    ).toEqual([
      [21, "kirmanak", "demo", 21, true],
      [21, "kirmanak", "demo", 21, false],
      [22, "kirmanak", "demo", 22, false],
      [23, "kirmanak", "demo", 23, true],
      [24, "kirmanak", "demo", 24, true],
    ]);

    const row = await leaseIssue(12, "worker-1");
    const base = {
      jobId: row.id,
      jobKey: row.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      limits: { maxOpenPrs: null, maxNewIssuesPerDay: 3 },
      modelRunLimit: null,
    };
    const waiting = await store.admitIssueWork({
      ...base,
      now: new Date(T0 + 500),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(waiting).toMatchObject({
      status: "wait",
      limitName: "MAX_NEW_ISSUES_PER_DAY",
      dueAtMs: T0 + MODEL_RUN_WINDOW_MS,
      newIssueCount: 3,
    });
    expect(await placeCount()).toBe(0);

    const admitted = await store.admitIssueWork({
      ...base,
      now: new Date(T0 + MODEL_RUN_WINDOW_MS),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(admitted).toMatchObject({ status: "admitted", newPlace: true });
    expect(await placeCount()).toBe(1);

    await store.admitModelRun({
      jobId: 30,
      jobKey: "implement:kirmanak/demo#30",
      kind: "implement",
      limit: null,
      apiKey: true,
      issueWork: { owner: "kirmanak", repo: "demo", issueNumber: 30, countsAsNewIssue: true },
      now: new Date(T0 + 600),
    });
    await store.admitModelRun({
      jobId: 30,
      jobKey: "implement:kirmanak/demo#30",
      kind: "implement",
      limit: null,
      apiKey: true,
      issueWork: { owner: "kirmanak", repo: "demo", issueNumber: 30, countsAsNewIssue: true },
      now: new Date(T0 + 700),
    });
    const keyRows = asRows<{ owner: unknown; repo: unknown; issue_number: unknown; new_issue_start: unknown }>(
      await sql.unsafe(
        `SELECT owner, repo, issue_number, new_issue_start FROM jumi_model_runs WHERE job_id = 30 AND api_key = TRUE ORDER BY id`
      )
    );
    expect(keyRows.map((r) => [r.owner, r.repo, Number(r.issue_number), r.new_issue_start])).toEqual([
      ["kirmanak", "demo", 30, true],
      ["kirmanak", "demo", 30, false],
    ]);
  });

  test("untracked starts in a sibling repository with an underscore-like name do not count", async () => {
    await sql.unsafe(
      `INSERT INTO jumi_model_runs (job_id, job_key, kind, started_at, owner, repo, issue_number, new_issue_start)
       VALUES (NULL, $1, 'implement', $2::timestamptz, NULL, NULL, NULL, FALSE),
              (NULL, $3, 'implement', $4::timestamptz, NULL, NULL, NULL, FALSE)`,
      [
        "implement:kirmanak/foo_bar#1",
        new Date(T0).toISOString(),
        "implement:kirmanak/foo-bar#2",
        new Date(T0 + 100).toISOString(),
      ]
    );
    const leaseFor = async (repo: string, issueNumber: number, leasedBy: string) => {
      await store.enqueueIssue(makeIssueJob({ repo, issueNumber, delivery: `d-${repo}-${issueNumber}` }));
      const row = await store.lease(leasedBy, 60_000, new Date(T0 + 200), WORKER_JOB_KINDS);
      if (!row) throw new Error("lease failed");
      return row;
    };
    const underscoreRow = await leaseFor("foo_bar", 1, "worker-1");
    const underscore = await store.admitIssueWork({
      jobId: underscoreRow.id,
      jobKey: underscoreRow.jobKey,
      owner: "kirmanak",
      repo: "foo_bar",
      issueNumber: 1,
      limits: { maxOpenPrs: null, maxNewIssuesPerDay: 1 },
      modelRunLimit: null,
      now: new Date(T0 + 200),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(underscore).toMatchObject({
      status: "wait",
      limitName: "MAX_NEW_ISSUES_PER_DAY",
      newIssueCount: 1,
      dueAtMs: T0 + MODEL_RUN_WINDOW_MS,
    });

    const dashRow = await leaseFor("foo-bar", 2, "worker-2");
    const dash = await store.admitIssueWork({
      jobId: dashRow.id,
      jobKey: dashRow.jobKey,
      owner: "kirmanak",
      repo: "foo-bar",
      issueNumber: 2,
      limits: { maxOpenPrs: null, maxNewIssuesPerDay: 1 },
      modelRunLimit: null,
      now: new Date(T0 + 200),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(dash).toMatchObject({
      status: "wait",
      limitName: "MAX_NEW_ISSUES_PER_DAY",
      newIssueCount: 1,
      dueAtMs: T0 + 100 + MODEL_RUN_WINDOW_MS,
    });
    expect(await placeCount("kirmanak", "foo_bar")).toBe(0);
    expect(await placeCount("kirmanak", "foo-bar")).toBe(0);
  });

  test("two issues racing for the last place admit exactly one under controlled interleaving", async () => {
    const first = await leaseIssue(1, "worker-1");
    const second = await leaseIssue(2, "worker-2");
    let reads = 0;
    let releaseReads!: () => void;
    const readsGate = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    const readOpenPulls = async () => {
      reads++;
      if (reads === 2) releaseReads();
      await readsGate;
      return { openJumiPullCount: 0, existingIssueWork: false };
    };
    const args = (row: typeof first, issueNumber: number) => ({
      jobId: row.id,
      jobKey: row.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(T0),
      readOpenPulls,
    });
    const results = await Promise.all([store.admitIssueWork(args(first, 1)), store.admitIssueWork(args(second, 2))]);
    expect(results.filter((r) => r.status === "admitted")).toHaveLength(1);
    expect(results.filter((r) => r.status === "wait")).toHaveLength(1);
    expect(await placeCount()).toBe(1);
  });

  test("a PR opening between the forge read and taking the place retries the admission", async () => {
    const first = await leaseIssue(7, "worker-1");
    const admitted = await store.admitIssueWork({
      jobId: first.id,
      jobKey: first.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 7,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(T0),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(admitted.status).toBe("admitted");
    const second = await leaseIssue(8, "worker-2");
    let calls = 0;
    const result = await store.admitIssueWork({
      jobId: second.id,
      jobKey: second.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 8,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(T0 + 10),
      readOpenPulls: async () => {
        calls++;
        if (calls === 1) {
          await store.markIssueWorkPrOpened({ jobId: first.id, jobKey: first.jobKey });
          return { openJumiPullCount: 0, existingIssueWork: false };
        }
        return { openJumiPullCount: 1, existingIssueWork: false };
      },
    });
    expect(calls).toBe(2);
    expect(result.status).toBe("wait");
    expect(await placeCount()).toBe(0);
  });

  test("park takes the repo advisory lock so a wake bump committed while parking is not lost", async () => {
    const row = await leaseIssue(12, "worker-1");
    const refused = await store.admitIssueWork({
      jobId: row.id,
      jobKey: row.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(T0),
      readOpenPulls: async () => ({ openJumiPullCount: 1, existingIssueWork: false }),
    });
    expect(refused.status).toBe("wait");
    if (refused.status !== "wait" || !refused.wakeToken) return;

    const blocker = openTestSqlClient(pgDatabaseUrl);
    const helper = openTestSqlClient(pgDatabaseUrl);
    let releaseBlocker!: () => void;
    const blockerGate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });
    let signalBlocked!: () => void;
    const blocked = new Promise<void>((resolve) => {
      signalBlocked = resolve;
    });
    try {
      const blockerTx = blocker.begin(async (tx) => {
        await tx.unsafe(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ["jumi_issue_work:kirmanak/demo"]);
        signalBlocked();
        await blockerGate;
      });
      await blocked;
      let settled = false;
      const parked = store
        .parkModelRunWait(
          row.id,
          "worker-1",
          limitWaitMarker("MAX_OPEN_PRS_PER_REPO", T0 + MODEL_RUN_WINDOW_MS, T0),
          new Date(T0 + MODEL_RUN_WINDOW_MS),
          new Date(T0 + 1_000),
          { issueWorkWakeToken: refused.wakeToken }
        )
        .then((value) => {
          settled = true;
          return value;
        });
      await waitForAdvisoryWaiter(helper);
      expect(settled).toBe(false);
      await helper.unsafe(
        `INSERT INTO jumi_issue_work_state (owner, repo, revision) VALUES ($1, $2, 1)
         ON CONFLICT (owner, repo) DO UPDATE SET revision = jumi_issue_work_state.revision + 1`,
        ["kirmanak", "demo"]
      );
      releaseBlocker();
      await blockerTx;
      expect(await parked).toBe(true);
      const after = (await store.get(row.id))!;
      expect(after.state).toBe("queued");
      expect(after.leasedUntil).toBe(T0 + 1_000);
    } finally {
      releaseBlocker();
      await blocker.close?.();
      await helper.close?.();
    }
  });

  test("park takes the deployment advisory lock so a deployment limit change committed while parking wakes it", async () => {
    expect(
      await store.syncIssueWorkDeploymentLimits({ maxOpenPrsPerRepo: 1, maxNewIssuesPerDay: null }, () => new Date(T0))
    ).toEqual({ changed: false, woken: 0 });
    const row = await leaseIssue(12, "worker-1");
    const refused = await store.admitIssueWork({
      jobId: row.id,
      jobKey: row.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(T0),
      readOpenPulls: async () => ({ openJumiPullCount: 1, existingIssueWork: false }),
    });
    expect(refused.status).toBe("wait");
    if (refused.status !== "wait" || !refused.wakeToken) return;

    const blocker = openTestSqlClient(pgDatabaseUrl);
    const helper = openTestSqlClient(pgDatabaseUrl);
    let releaseBlocker!: () => void;
    const blockerGate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });
    let signalBlocked!: () => void;
    const blocked = new Promise<void>((resolve) => {
      signalBlocked = resolve;
    });
    try {
      const blockerTx = blocker.begin(async (tx) => {
        await tx.unsafe(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ["jumi_issue_work_deployment"]);
        signalBlocked();
        await blockerGate;
      });
      await blocked;
      let settled = false;
      const parked = store
        .parkModelRunWait(
          row.id,
          "worker-1",
          limitWaitMarker("MAX_OPEN_PRS_PER_REPO", T0 + MODEL_RUN_WINDOW_MS, T0),
          new Date(T0 + MODEL_RUN_WINDOW_MS),
          new Date(T0 + 1_500),
          { issueWorkWakeToken: refused.wakeToken }
        )
        .then((value) => {
          settled = true;
          return value;
        });
      await waitForAdvisoryWaiter(helper);
      expect(settled).toBe(false);
      await helper.unsafe(`UPDATE jumi_issue_work_deployment SET revision = revision + 1 WHERE id = 1`);
      releaseBlocker();
      await blockerTx;
      expect(await parked).toBe(true);
      const after = (await store.get(row.id))!;
      expect(after.state).toBe("queued");
      expect(after.leasedUntil).toBe(T0 + 1_500);
    } finally {
      releaseBlocker();
      await blocker.close?.();
      await helper.close?.();
    }
  });

  test("releaseIfNoModelStart releases only before a model start while release always frees the place and wakes waiters", async () => {
    const base = Date.now() - 1_000;
    const holder = await leaseIssue(12, "worker-1", base);
    const admitted = await store.admitIssueWork({
      jobId: holder.id,
      jobKey: holder.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(base),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(admitted.status).toBe("admitted");
    const waiter = await leaseIssue(13, "worker-2", base);
    const refused = await store.admitIssueWork({
      jobId: waiter.id,
      jobKey: waiter.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 13,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(base),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(refused.status).toBe("wait");
    if (refused.status !== "wait" || !refused.wakeToken) return;
    await store.parkModelRunWait(
      waiter.id,
      "worker-2",
      limitWaitMarker("MAX_OPEN_PRS_PER_REPO", refused.dueAtMs, base),
      new Date(refused.dueAtMs),
      new Date(base),
      { issueWorkWakeToken: refused.wakeToken }
    );
    expect((await store.get(waiter.id))?.leasedUntil).toBe(refused.dueAtMs);

    const firstRelease = await store.releaseIssueWorkPlaceIfNoModelStart({
      jobId: holder.id,
      jobKey: holder.jobKey,
      now: new Date(base + 1_000),
    });
    expect(firstRelease).toEqual({ released: true, woken: 1 });
    expect(await placeCount()).toBe(0);
    expect((await store.get(waiter.id))?.leasedUntil).toBe(base + 1_000);

    // Re-admit the still-leased holder, record a model start, then release:
    // releaseIfNoModelStart keeps the place and release gives it up.
    const readmitted = await store.admitIssueWork({
      jobId: holder.id,
      jobKey: holder.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(base + 2_000),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(readmitted.status).toBe("admitted");
    await store.admitModelRun({
      jobId: holder.id,
      jobKey: holder.jobKey,
      kind: "implement",
      limit: null,
      issueWork: { owner: "kirmanak", repo: "demo", issueNumber: 12, countsAsNewIssue: true },
      now: new Date(base + 2_100),
    });
    expect(
      await store.releaseIssueWorkPlaceIfNoModelStart({
        jobId: holder.id,
        jobKey: holder.jobKey,
        now: new Date(base + 2_200),
      })
    ).toEqual({ released: false, woken: 0 });
    expect(await placeCount()).toBe(1);
    expect(
      await store.releaseIssueWorkPlace({
        jobId: holder.id,
        jobKey: holder.jobKey,
        now: new Date(base + 2_300),
      })
    ).toEqual({ released: true, woken: 0 });
    expect(await placeCount()).toBe(0);
  });

  test("wakeIssueWorkWaiters wakes only held queued rows in that repository", async () => {
    const base = Date.now() - 1_000;
    const demo = await leaseIssue(12, "worker-1", base);
    const demoRefused = await store.admitIssueWork({
      jobId: demo.id,
      jobKey: demo.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      limits: { maxOpenPrs: 0, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(base),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(demoRefused.status).toBe("wait");
    if (demoRefused.status !== "wait" || !demoRefused.wakeToken) return;
    await store.parkModelRunWait(
      demo.id,
      "worker-1",
      limitWaitMarker("MAX_OPEN_PRS_PER_REPO", demoRefused.dueAtMs, base),
      new Date(demoRefused.dueAtMs),
      new Date(base),
      { issueWorkWakeToken: demoRefused.wakeToken }
    );
    await store.enqueueIssue(makeIssueJob({ repo: "other", issueNumber: 13, delivery: "d13" }));
    const other = (await store.lease("worker-2", 60_000, new Date(base), WORKER_JOB_KINDS))!;
    const otherRefused = await store.admitIssueWork({
      jobId: other.id,
      jobKey: other.jobKey,
      owner: "kirmanak",
      repo: "other",
      issueNumber: 13,
      limits: { maxOpenPrs: 0, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(base),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(otherRefused.status).toBe("wait");
    if (otherRefused.status !== "wait" || !otherRefused.wakeToken) return;
    await store.parkModelRunWait(
      other.id,
      "worker-2",
      limitWaitMarker("MAX_OPEN_PRS_PER_REPO", otherRefused.dueAtMs, base),
      new Date(otherRefused.dueAtMs),
      new Date(base),
      { issueWorkWakeToken: otherRefused.wakeToken }
    );

    expect(await store.wakeIssueWorkWaiters("kirmanak", "demo", new Date(base + 1_000))).toBe(1);
    expect((await store.get(demo.id))?.leasedUntil).toBe(base + 1_000);
    expect((await store.get(other.id))?.leasedUntil).toBe(otherRefused.dueAtMs);
  });

  test("syncIssueWorkDeploymentLimits records baseline, wakes all held rows on change, and is idempotent", async () => {
    expect(
      await store.syncIssueWorkDeploymentLimits({ maxOpenPrsPerRepo: 1, maxNewIssuesPerDay: null }, () => new Date(T0))
    ).toEqual({ changed: false, woken: 0 });
    const base = Date.now() - 1_000;
    const demo = await leaseIssue(12, "worker-1", base);
    const demoRefused = await store.admitIssueWork({
      jobId: demo.id,
      jobKey: demo.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      limits: { maxOpenPrs: 0, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(base),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(demoRefused.status).toBe("wait");
    if (demoRefused.status !== "wait" || !demoRefused.wakeToken) return;
    await store.parkModelRunWait(
      demo.id,
      "worker-1",
      limitWaitMarker("MAX_OPEN_PRS_PER_REPO", demoRefused.dueAtMs, base),
      new Date(demoRefused.dueAtMs),
      new Date(base),
      { issueWorkWakeToken: demoRefused.wakeToken }
    );
    await store.enqueueIssue(makeIssueJob({ repo: "other", issueNumber: 13, delivery: "d13" }));
    const other = (await store.lease("worker-2", 60_000, new Date(base), WORKER_JOB_KINDS))!;
    const otherRefused = await store.admitIssueWork({
      jobId: other.id,
      jobKey: other.jobKey,
      owner: "kirmanak",
      repo: "other",
      issueNumber: 13,
      limits: { maxOpenPrs: 0, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(base),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(otherRefused.status).toBe("wait");
    if (otherRefused.status !== "wait" || !otherRefused.wakeToken) return;
    await store.parkModelRunWait(
      other.id,
      "worker-2",
      limitWaitMarker("MAX_OPEN_PRS_PER_REPO", otherRefused.dueAtMs, base),
      new Date(otherRefused.dueAtMs),
      new Date(base),
      { issueWorkWakeToken: otherRefused.wakeToken }
    );

    expect(
      await store.syncIssueWorkDeploymentLimits(
        { maxOpenPrsPerRepo: 1, maxNewIssuesPerDay: null },
        () => new Date(base + 500)
      )
    ).toEqual({ changed: false, woken: 0 });
    expect((await store.get(demo.id))?.leasedUntil).toBe(demoRefused.dueAtMs);

    expect(
      await store.syncIssueWorkDeploymentLimits(
        { maxOpenPrsPerRepo: 2, maxNewIssuesPerDay: 5 },
        () => new Date(base + 1_000)
      )
    ).toEqual({ changed: true, woken: 2 });
    expect((await store.get(demo.id))?.leasedUntil).toBe(base + 1_000);
    expect((await store.get(other.id))?.leasedUntil).toBe(base + 1_000);
    const deployRows = asRows<{ revision: unknown; max_open_prs: unknown; max_new_issues_per_day: unknown }>(
      await sql.unsafe(
        `SELECT revision, max_open_prs, max_new_issues_per_day FROM jumi_issue_work_deployment WHERE id = 1`
      )
    );
    expect(Number(deployRows[0]?.revision)).toBe(1);
    expect(Number(deployRows[0]?.max_open_prs)).toBe(2);
    expect(Number(deployRows[0]?.max_new_issues_per_day)).toBe(5);

    expect(
      await store.syncIssueWorkDeploymentLimits(
        { maxOpenPrsPerRepo: 2, maxNewIssuesPerDay: 5 },
        () => new Date(base + 2_000)
      )
    ).toEqual({ changed: false, woken: 0 });
  });

  test("cancelling a queued place-holding implement releases its place and wakes waiters", async () => {
    const base = Date.now() - 1_000;
    const holder = await leaseIssue(12, "worker-1", base);
    const admitted = await store.admitIssueWork({
      jobId: holder.id,
      jobKey: holder.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(base),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(admitted.status).toBe("admitted");
    await store.parkModelRunWait(
      holder.id,
      "worker-1",
      limitWaitMarker("MAX_MODEL_RUNS_PER_24H", base + 60_000, base),
      new Date(base + 60_000),
      new Date(base)
    );
    expect(await placeCount()).toBe(1);

    const waiter = await leaseIssue(13, "worker-2", base);
    const refused = await store.admitIssueWork({
      jobId: waiter.id,
      jobKey: waiter.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 13,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(base),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(refused.status).toBe("wait");
    if (refused.status !== "wait" || !refused.wakeToken) return;
    await store.parkModelRunWait(
      waiter.id,
      "worker-2",
      limitWaitMarker("MAX_OPEN_PRS_PER_REPO", refused.dueAtMs, base),
      new Date(refused.dueAtMs),
      new Date(base),
      { issueWorkWakeToken: refused.wakeToken }
    );
    expect((await store.get(waiter.id))?.leasedUntil).toBeGreaterThan(Date.now());

    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12)).toBe(1);
    expect(await placeCount()).toBe(0);
    const cancelled = (await store.get(holder.id))!;
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.error).toBeNull();
    const woken = (await store.get(waiter.id))!;
    expect(woken.state).toBe("queued");
    expect(woken.leasedUntil).toBeLessThanOrEqual(Date.now());
  });

  test("a fresh place without a model run counts once toward max_new_issues_per_day", async () => {
    const first = await leaseIssue(1, "worker-1");
    const admitted = await store.admitIssueWork({
      jobId: first.id,
      jobKey: first.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 1,
      limits: { maxOpenPrs: null, maxNewIssuesPerDay: 1 },
      modelRunLimit: null,
      now: new Date(T0),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(admitted.status).toBe("admitted");
    const second = await leaseIssue(2, "worker-2");
    const refused = await store.admitIssueWork({
      jobId: second.id,
      jobKey: second.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 2,
      limits: { maxOpenPrs: null, maxNewIssuesPerDay: 1 },
      modelRunLimit: null,
      now: new Date(T0 + 1),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(refused).toMatchObject({
      status: "wait",
      limitName: "MAX_NEW_ISSUES_PER_DAY",
      newIssueCount: 1,
      dueAtMs: T0 + MODEL_RUN_WINDOW_MS,
    });
    expect(await placeCount()).toBe(1);
  });

  test("a later hop keeps issue metadata and does not extend the job's new-issue start", async () => {
    const first = await leaseIssue(1, "worker-1");
    await store.admitModelRun({
      jobId: first.id,
      jobKey: first.jobKey,
      kind: "implement",
      limit: null,
      issueWork: { owner: "kirmanak", repo: "demo", issueNumber: 1, countsAsNewIssue: true },
      now: new Date(T0),
    });
    await store.recordModelRun({
      jobId: first.id,
      jobKey: first.jobKey,
      kind: "implement",
      issueWork: { owner: "kirmanak", repo: "demo", issueNumber: 1 },
      now: new Date(T0 + 10 * 60 * 1000),
    });
    const rows = asRows<{ owner: unknown; repo: unknown; issue_number: unknown; new_issue_start: unknown }>(
      await sql.unsafe(
        `SELECT owner, repo, issue_number, new_issue_start FROM jumi_model_runs WHERE job_id = $1 ORDER BY id`,
        [first.id]
      )
    );
    expect(rows.map((r) => [r.owner, r.repo, Number(r.issue_number), r.new_issue_start])).toEqual([
      ["kirmanak", "demo", 1, true],
      ["kirmanak", "demo", 1, false],
    ]);
    const second = await leaseIssue(2, "worker-2");
    const limits = { maxOpenPrs: null, maxNewIssuesPerDay: 1 };
    const readOpenPulls = async () => ({ openJumiPullCount: 0, existingIssueWork: false });
    const refused = await store.admitIssueWork({
      jobId: second.id,
      jobKey: second.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 2,
      limits,
      modelRunLimit: null,
      now: new Date(T0 + MODEL_RUN_WINDOW_MS - 1),
      readOpenPulls,
    });
    expect(refused).toMatchObject({
      status: "wait",
      limitName: "MAX_NEW_ISSUES_PER_DAY",
      newIssueCount: 1,
      dueAtMs: T0 + MODEL_RUN_WINDOW_MS,
    });
    const admitted = await store.admitIssueWork({
      jobId: second.id,
      jobKey: second.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 2,
      limits,
      modelRunLimit: null,
      now: new Date(T0 + MODEL_RUN_WINDOW_MS),
      readOpenPulls,
    });
    expect(admitted).toMatchObject({ status: "admitted", newPlace: true });
  });

  test("markCancelled and reclaim cancel both release a place and wake waiters", async () => {
    const base = Date.now() - 1_000;
    const holder = await leaseIssue(12, "worker-1", base);
    const admitted = await store.admitIssueWork({
      jobId: holder.id,
      jobKey: holder.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(base),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(admitted.status).toBe("admitted");
    const waiter = await leaseIssue(13, "worker-2", base);
    const refused = await store.admitIssueWork({
      jobId: waiter.id,
      jobKey: waiter.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 13,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(base),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(refused.status).toBe("wait");
    if (refused.status !== "wait" || !refused.wakeToken) return;
    await store.parkModelRunWait(
      waiter.id,
      "worker-2",
      limitWaitMarker("MAX_OPEN_PRS_PER_REPO", base + MODEL_RUN_WINDOW_MS, base),
      new Date(base + MODEL_RUN_WINDOW_MS),
      new Date(base),
      { issueWorkWakeToken: refused.wakeToken }
    );
    const cancelledAt = base + 500;
    await store.markCancelled(holder.id, "worker-1", new Date(cancelledAt));
    expect(await placeCount()).toBe(0);
    expect((await store.get(waiter.id))?.leasedUntil).toBe(cancelledAt);

    const holder2 = await leaseIssue(14, "worker-3", T0);
    const admitted2 = await store.admitIssueWork({
      jobId: holder2.id,
      jobKey: holder2.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 14,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(T0),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(admitted2.status).toBe("admitted");
    const waiter2 = await leaseIssue(15, "worker-4", T0);
    const refused2 = await store.admitIssueWork({
      jobId: waiter2.id,
      jobKey: waiter2.jobKey,
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 15,
      limits: { maxOpenPrs: 1, maxNewIssuesPerDay: null },
      modelRunLimit: null,
      now: new Date(T0),
      readOpenPulls: async () => ({ openJumiPullCount: 0, existingIssueWork: false }),
    });
    expect(refused2.status).toBe("wait");
    if (refused2.status !== "wait" || !refused2.wakeToken) return;
    await store.parkModelRunWait(
      waiter2.id,
      "worker-4",
      limitWaitMarker("MAX_OPEN_PRS_PER_REPO", T0 + MODEL_RUN_WINDOW_MS, T0),
      new Date(T0 + MODEL_RUN_WINDOW_MS),
      new Date(T0),
      { issueWorkWakeToken: refused2.wakeToken }
    );
    const reapedAt = new Date(T0 + 120_000);
    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 14)).toBe(0);
    await store.reclaimExpired(2, reapedAt, 60_000, WORKER_JOB_KINDS);
    expect((await store.get(holder2.id))?.state).toBe("cancelled");
    expect(await placeCount()).toBe(0);
    expect((await store.get(waiter2.id))?.leasedUntil).toBe(reapedAt.getTime());
  });
});
