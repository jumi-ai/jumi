import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { PgReviewJobStore, WORKER_JOB_KINDS, workerJobKey } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { PgStrictRefreshSlotStore } from "../src/strict_refresh_queue.ts";
import { expireStrictRefreshSlotsOnTick } from "../src/strict_refresh_terminal.ts";
import type { IssueJob } from "../src/types.ts";
import { makeIssueJob } from "./fixtures.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const ISSUE = 12;
const PR = 7;
const HEAD = "d21fdcb";
const BASE = "base-tip";

function ordinaryJob(overrides: Partial<IssueJob> = {}): IssueJob {
  return makeIssueJob({
    owner: OWNER,
    repo: REPO,
    issueNumber: ISSUE,
    mode: "follow-up",
    prNumber: PR,
    headSha: HEAD,
    trigger: { event: "issue_comment", sender: "alice", commentId: 1 },
    ...overrides,
  });
}

function strictJob(overrides: Partial<IssueJob> = {}): IssueJob {
  return makeIssueJob({
    owner: OWNER,
    repo: REPO,
    issueNumber: ISSUE,
    mode: "follow-up",
    prNumber: PR,
    headSha: HEAD,
    action: "push",
    mergeOnly: true,
    strictRefresh: true,
    strictBaseSha: BASE,
    trigger: { event: "push", sender: "jumi" },
    delivery: "strict-1",
    ...overrides,
  });
}

function pendingStrictJob(): NonNullable<Awaited<ReturnType<PgStrictRefreshSlotStore["getSlot"]>>>["pendingJob"] {
  return {
    owner: OWNER,
    repo: REPO,
    issueNumber: ISSUE,
    prNumber: PR,
    headSha: HEAD,
    baseSha: BASE,
    title: "Fix the thing",
    body: "Please implement this.",
    htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/12",
    issueUpdatedAt: "2026-05-23T00:00:00Z",
    defaultBranch: "main",
    cloneUrl: "https://gitea.kirmanak.stream/kirmanak/demo.git",
  };
}

async function admitPendingStrictSlot(slots: PgStrictRefreshSlotStore, nowMs = 1_000): Promise<void> {
  const admitted = await slots.tryAdmit(
    {
      owner: OWNER,
      repo: REPO,
      baseBranch: "main",
      prNumber: PR,
      headSha: HEAD,
      baseSha: BASE,
      admittedAtMs: nowMs,
      updatedAtMs: nowMs,
    },
    pendingStrictJob()
  );
  expect(admitted).toBe(true);
}

function failingSql(sql: SqlClient, matches: (query: string) => boolean): SqlClient {
  const wrap = (client: SqlClient): SqlClient => ({
    async unsafe(query, params) {
      if (matches(query)) throw new Error("boom before commit");
      return client.unsafe(query, params);
    },
    async begin<U>(fn: (tx: SqlClient) => Promise<U>): Promise<U> {
      return client.begin((tx) => fn(wrap(tx)));
    },
  });
  return wrap(sql);
}

describePg("strict refresh keeps queued ordinary follow-ups on postgres (#1370)", () => {
  let sql!: SqlClient;
  let store!: PgReviewJobStore;
  let slots!: PgStrictRefreshSlotStore;

  function asRows<T>(result: unknown): T[] {
    return Array.isArray(result) ? (result as T[]) : [];
  }

  async function jobRows(): Promise<
    Array<{
      id: number;
      jobKey: string;
      state: string;
      delivery: string;
      issueNumber: number | null;
      headSha: string;
      payload: Record<string, unknown> | null;
    }>
  > {
    const rows = asRows<{
      id: unknown;
      job_key: unknown;
      state: unknown;
      delivery: unknown;
      issue_number: unknown;
      head_sha: unknown;
      payload: unknown;
    }>(
      await sql.unsafe(
        `SELECT id, job_key, state, delivery, issue_number, head_sha, payload FROM review_jobs ORDER BY id ASC`
      )
    );
    return rows.map((row) => ({
      id: Number(row.id),
      jobKey: String(row.job_key),
      state: String(row.state),
      delivery: String(row.delivery),
      issueNumber: row.issue_number == null ? null : Number(row.issue_number),
      headSha: String(row.head_sha ?? ""),
      payload:
        row.payload == null
          ? null
          : typeof row.payload === "string"
            ? JSON.parse(row.payload)
            : (row.payload as Record<string, unknown>),
    }));
  }

  beforeAll(async () => {
    if (!pgDatabaseUrl) return;
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgReviewJobStore(sql);
    slots = store.strictSlots as PgStrictRefreshSlotStore;
    await store.migrate();
  });

  afterAll(async () => {
    await (sql as SqlClient | undefined)?.close?.();
  });

  beforeEach(async () => {
    if (!pgDatabaseUrl) return;
    await sql.unsafe(
      `TRUNCATE review_jobs, follow_up_wake_causes, issue_skip_latches, strict_refresh_slots RESTART IDENTITY`
    );
    await store.migrate();
  });

  test("strict merge-only keeps the queued ordinary row, payload and pending cause", async () => {
    const ordinaryKey = workerJobKey(
      ordinaryJob({ trigger: { event: "issue_comment", sender: "alice", commentId: 1 } })
    );
    expect(await store.enqueueIssue(ordinaryJob({ delivery: "ordinary-a" }))).toEqual({
      key: ordinaryKey,
      queued: true,
    });
    const before = (await jobRows()).find((row) => row.jobKey === ordinaryKey);
    expect(before?.state).toBe("queued");

    const later = ordinaryJob({
      delivery: "ordinary-b",
      body: "later feedback",
      trigger: { event: "issue_comment", sender: "bob", commentId: 2 },
    });
    expect(await store.enqueueIssue(later)).toEqual({ key: ordinaryKey, queued: false, deferred: true });
    expect(await store.wakeCauses.countPending(ordinaryKey)).toBe(1);

    const strict = await store.enqueueIssue(strictJob({ headSha: HEAD.toUpperCase() }));
    expect(strict.queued).toBe(true);

    const after = (await jobRows()).find((row) => row.id === before?.id);
    expect(after?.state).toBe("queued");
    expect(after?.delivery).toBe("ordinary-a");
    expect(after?.payload).toEqual(before?.payload);
    expect(await store.wakeCauses.countPending(ordinaryKey)).toBe(1);
    expect((await jobRows()).find((row) => row.jobKey === strict.key)?.state).toBe("queued");

    const leasedOrdinary = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(leasedOrdinary?.jobKey).toBe(ordinaryKey);
    expect(await store.lease("worker-2", 60_000, new Date(), WORKER_JOB_KINDS)).toBeUndefined();
    const settled = await store.markPublished(leasedOrdinary!.id, leasedOrdinary!.leasedBy!, {
      state: "succeeded",
    });
    expect(settled).toMatchObject({ cancelled: false, promoted: 1, parked: 0 });
    const promoted = (await jobRows()).find((row) => row.jobKey === ordinaryKey && row.delivery === "ordinary-b");
    expect(promoted?.state).toBe("queued");
    expect(promoted?.payload).toMatchObject({ body: "later feedback" });

    const leasedStrict = await store.lease("worker-2", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(leasedStrict?.jobKey).toBe(strict.key);
  });

  test("different head supersedes old queued work; newer strict base replaces an older strict row", async () => {
    const ordinaryKey = workerJobKey(ordinaryJob());
    await store.enqueueIssue(ordinaryJob({ delivery: "ordinary-a" }));
    await store.enqueueIssue(ordinaryJob({ delivery: "ordinary-b" }));
    expect(await store.wakeCauses.countPending(ordinaryKey)).toBe(1);

    const otherHead = await store.enqueueIssue(strictJob({ headSha: "other-head", delivery: "strict-other" }));
    expect(otherHead.queued).toBe(true);
    expect((await jobRows()).find((row) => row.jobKey === ordinaryKey)?.state).toBe("cancelled");
    expect(await store.wakeCauses.countPending(ordinaryKey)).toBe(0);
    const parked = await store.wakeCauses.list(ordinaryKey, "parked");
    expect(parked).toHaveLength(1);
    expect(parked[0]?.parkReason).toBe("obsolete-head");

    await sql.unsafe(`TRUNCATE review_jobs, follow_up_wake_causes RESTART IDENTITY`);
    const oldStrictKey = `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}:base-old`;
    const newStrictKey = `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}:${BASE}`;
    await store.enqueueIssue(strictJob({ strictBaseSha: "base-old", delivery: "strict-old" }));
    await store.enqueueIssue(strictJob({ delivery: "strict-new" }));
    const rows = await jobRows();
    expect(rows.find((row) => row.jobKey === oldStrictKey)?.state).toBe("cancelled");
    expect(rows.find((row) => row.jobKey === newStrictKey)?.state).toBe("queued");
  });

  test("preserved ordinary rows do not count as superseded for strict slot transfer", async () => {
    await slots.tryAdmit({
      owner: OWNER,
      repo: REPO,
      baseBranch: "main",
      prNumber: PR,
      headSha: "slot-head",
      baseSha: "slot-base",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    await store.enqueueIssue(ordinaryJob({ delivery: "ordinary-a" }));
    await store.enqueueIssue(strictJob());
    const held = await slots.getSlot(OWNER, REPO, "main");
    expect(held?.headSha).toBe("slot-head");
    expect(held?.baseSha).toBe("slot-base");

    await sql.unsafe(`TRUNCATE review_jobs, follow_up_wake_causes, strict_refresh_slots RESTART IDENTITY`);
    await slots.tryAdmit({
      owner: OWNER,
      repo: REPO,
      baseBranch: "main",
      prNumber: PR,
      headSha: "slot-head",
      baseSha: "slot-base",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    await store.enqueueIssue(ordinaryJob({ delivery: "ordinary-a" }));
    await store.enqueueIssue(strictJob({ strictBaseSha: "base-old", delivery: "strict-old" }));
    await store.enqueueIssue(strictJob());
    const transferred = await slots.getSlot(OWNER, REPO, "main");
    expect(transferred?.headSha).toBe(HEAD);
    expect(transferred?.baseSha).toBe(BASE);
  });

  test("replay #1348: first four ordinary rows cancel, last ordinary and drained strict are both runnable", async () => {
    const bareKey = workerJobKey(ordinaryJob());
    await store.enqueueIssue(ordinaryJob({ delivery: "hold-release" }));
    for (const id of [1, 2, 3]) {
      const result = await store.enqueueIssue(
        ordinaryJob({
          delivery: `actions-${id}`,
          trigger: { event: "workflow_job", sender: "github", workflowJobId: id },
        })
      );
      expect(result.queued).toBe(true);
    }
    await store.enqueueIssue(
      ordinaryJob({ delivery: "bare-completion", trigger: { event: "issue_comment", sender: "bob", commentId: 9 } })
    );
    const beforeDrain = await jobRows();
    expect(beforeDrain.filter((row) => row.state === "cancelled").map((row) => row.delivery)).toEqual([
      "hold-release",
      "actions-1",
      "actions-2",
      "actions-3",
    ]);
    expect(beforeDrain.find((row) => row.delivery === "bare-completion")?.state).toBe("queued");

    await admitPendingStrictSlot(slots, 1_000);
    const logs: string[] = [];
    const summary = await expireStrictRefreshSlotsOnTick({
      slots,
      api: {} as never,
      policy: { botUsername: "jumi" } as never,
      enqueueIssue: (job) => store.enqueueIssue(job),
      log: (message) => logs.push(message),
      nowMs: 2_000,
    });
    expect(summary).toEqual({ expired: 0, enqueued: 1 });
    expect(logs.some((message) => message.includes(`queued ${OWNER}/${REPO}#${PR}`))).toBe(true);

    const rows = await jobRows();
    expect(rows.find((row) => row.delivery === "bare-completion")?.state).toBe("queued");
    expect(rows.find((row) => row.delivery === "hold-release")?.state).toBe("cancelled");
    const strictRow = rows.find((row) => row.jobKey === `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}:${BASE}`);
    expect(strictRow?.state).toBe("queued");
    expect(strictRow?.payload).toMatchObject({ strictRefresh: true, mergeOnly: true, strictBaseSha: BASE });

    const leasedOrdinary = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(leasedOrdinary?.jobKey).toBe(bareKey);
    expect(await store.lease("worker-2", 60_000, new Date(), WORKER_JOB_KINDS)).toBeUndefined();
    await store.markPublished(leasedOrdinary!.id, leasedOrdinary!.leasedBy!, { state: "succeeded" });
    const leasedStrict = await store.lease("worker-2", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(leasedStrict?.jobKey).toBe(strictRow?.jobKey);
  });

  test("strict enqueue transaction read/write failure rolls back and next tick admits without displacing ordinary", async () => {
    const ordinaryKey = workerJobKey(ordinaryJob());
    await store.enqueueIssue(ordinaryJob({ delivery: "ordinary-a" }));
    await store.enqueueIssue(ordinaryJob({ delivery: "ordinary-b" }));
    expect(await store.wakeCauses.countPending(ordinaryKey)).toBe(1);
    await store.enqueueIssue(strictJob({ strictBaseSha: "base-old", delivery: "strict-old" }));
    const before = await jobRows();
    await admitPendingStrictSlot(slots, 1_000);

    const logs: string[] = [];
    const readFailing = new PgReviewJobStore(
      failingSql(sql, (query) =>
        query.includes("SELECT id, job_key, owner, repo, pr_number, issue_number, head_sha, payload")
      )
    );
    const readFailure = await expireStrictRefreshSlotsOnTick({
      slots,
      api: {} as never,
      policy: { botUsername: "jumi" } as never,
      enqueueIssue: (job) => readFailing.enqueueIssue(job),
      log: (message) => logs.push(message),
      nowMs: 2_000,
    });
    expect(readFailure).toEqual({ expired: 0, enqueued: 0 });
    expect(logs.some((message) => message.includes("strict refresh pending drain failed: boom before commit"))).toBe(
      true
    );
    expect(await jobRows()).toEqual(before);
    expect(await store.wakeCauses.countPending(ordinaryKey)).toBe(1);
    expect((await slots.getSlot(OWNER, REPO, "main"))?.pendingJob).toBeDefined();

    const writeFailing = new PgReviewJobStore(
      failingSql(sql, (query) => query.includes("UPDATE review_jobs") && query.includes("SET state = 'cancelled'"))
    );
    const writeFailure = await expireStrictRefreshSlotsOnTick({
      slots,
      api: {} as never,
      policy: { botUsername: "jumi" } as never,
      enqueueIssue: (job) => writeFailing.enqueueIssue(job),
      log: (message) => logs.push(message),
      nowMs: 3_000,
    });
    expect(writeFailure).toEqual({ expired: 0, enqueued: 0 });
    expect(await jobRows()).toEqual(before);
    expect(await store.wakeCauses.countPending(ordinaryKey)).toBe(1);
    expect((await slots.getSlot(OWNER, REPO, "main"))?.pendingJob).toBeDefined();

    const recovered = await expireStrictRefreshSlotsOnTick({
      slots,
      api: {} as never,
      policy: { botUsername: "jumi" } as never,
      enqueueIssue: (job) => store.enqueueIssue(job),
      log: (message) => logs.push(message),
      nowMs: 4_000,
    });
    expect(recovered).toEqual({ expired: 0, enqueued: 1 });
    expect((await slots.getSlot(OWNER, REPO, "main"))?.pendingJob).toBeUndefined();
    const rows = await jobRows();
    expect(rows.find((row) => row.jobKey === ordinaryKey)?.state).toBe("queued");
    expect(rows.find((row) => row.jobKey === ordinaryKey)?.delivery).toBe("ordinary-a");
    expect(await store.wakeCauses.countPending(ordinaryKey)).toBe(1);
    expect(rows.find((row) => row.jobKey === `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}:${BASE}`)?.state).toBe("queued");
    expect(rows.find((row) => row.jobKey === `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}:base-old`)?.state).toBe(
      "cancelled"
    );
  });
});
