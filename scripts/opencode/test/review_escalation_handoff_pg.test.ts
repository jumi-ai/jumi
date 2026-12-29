import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { PgReviewJobStore, WORKER_JOB_KINDS } from "../src/review_jobs.ts";
import { LatchFenceRejected } from "../src/skip_latches.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { makeIssueJob } from "./fixtures.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const ISSUE = 12;
const PR = 19;
const HEAD = "a".repeat(40);

function workerJob(delivery = "worker-1", headSha = HEAD) {
  return makeIssueJob({
    delivery,
    owner: OWNER,
    repo: REPO,
    issueNumber: ISSUE,
    prNumber: PR,
    headSha,
    mode: "follow-up",
  });
}

async function asCount(sql: SqlClient, table: string): Promise<number> {
  const rows = (await sql.unsafe(`SELECT COUNT(*)::int AS n FROM ${table}`)) as Array<{ n: unknown }>;
  return Number(rows[0]?.n ?? 0);
}

describePg("escalation claims against real postgres", () => {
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
      `TRUNCATE review_jobs, review_escalations, issue_skip_latches, follow_up_wake_causes RESTART IDENTITY`
    );
    await store.migrate();
  });

  test("live admission binds one review and one active claim under the worker fence", async () => {
    await store.enqueueIssue(workerJob());
    const worker = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    if (!worker) throw new Error("expected worker lease");
    const admitted = await store.escalations.admitEscalationReview({
      fence: { jobId: worker.id, leasedBy: "worker-1", generation: 0 },
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "upstream failure; pin or hold",
    });
    expect(admitted).toMatchObject({ status: "admitted", created: true });
    if (admitted.status !== "admitted") throw new Error("expected admission");
    expect(await asCount(sql, "review_escalations")).toBe(1);
    const coverage = await store.escalations.listCoverage({
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      headSha: HEAD,
    });
    expect(coverage).toHaveLength(1);
    expect(coverage[0]).toMatchObject({
      reviewJobId: admitted.reviewJobId,
      check: "build",
      state: "active",
    });
    const claimed = await store.escalations.findAdmittedClaim({
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      headSha: HEAD,
      reviewJobId: admitted.reviewJobId,
      failedNames: ["build"],
    });
    expect(claimed?.reviewJobId).toBe(admitted.reviewJobId);
    const row = await store.get(admitted.reviewJobId);
    expect(row?.kind).toBe("review");
    expect(row?.state).toBe("queued");
    expect(row?.delivery).toBe(`followup-body-${PR}-${HEAD}`);
  });

  test("refusal after reclaim: a stale lease cannot admit, and a fresh lease can", async () => {
    await store.enqueueIssue(workerJob());
    const old = await store.lease("worker-old", 60_000, new Date(), WORKER_JOB_KINDS);
    if (!old) throw new Error("expected old lease");
    expect(await store.expireLease(old.id, "worker-old", new Date())).toBe(true);
    const reclaimed = await store.reclaimExpired(5, new Date(Date.now() + 10_000), 1_000, WORKER_JOB_KINDS);
    expect(reclaimed.requeued).toHaveLength(1);
    await expect(
      store.escalations.admitEscalationReview({
        fence: { jobId: old.id, leasedBy: "worker-old", generation: 0 },
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        issueNumber: ISSUE,
        headSha: HEAD,
        check: "build",
        reason: "stale lease claim",
      })
    ).rejects.toBeInstanceOf(LatchFenceRejected);
    expect(await asCount(sql, "review_escalations")).toBe(0);
    const reviews = (await store.listInflight(10)).filter((row) => row.kind === "review");
    expect(reviews).toHaveLength(0);

    const fresh = await store.lease("worker-new", 60_000, new Date(), WORKER_JOB_KINDS);
    if (!fresh) throw new Error("expected fresh lease");
    const admitted = await store.escalations.admitEscalationReview({
      fence: { jobId: fresh.id, leasedBy: "worker-new", generation: 0 },
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "fresh lease claim",
    });
    expect(admitted).toMatchObject({ status: "admitted", created: true });
    expect(await asCount(sql, "review_escalations")).toBe(1);
  });

  test("refusal after working-issue generation change", async () => {
    await store.enqueueIssue(workerJob());
    const worker = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    if (!worker) throw new Error("expected lease");
    const reset = await store.clearIssueSkipLatch(OWNER, REPO, ISSUE);
    expect(reset.generation).toBe(1);
    await expect(
      store.escalations.admitEscalationReview({
        fence: { jobId: worker.id, leasedBy: "worker-1", generation: 0 },
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        issueNumber: ISSUE,
        headSha: HEAD,
        check: "build",
        reason: "generation changed",
      })
    ).rejects.toBeInstanceOf(LatchFenceRejected);
    expect(await asCount(sql, "review_escalations")).toBe(0);
    expect((await store.listInflight(10)).filter((row) => row.kind === "review")).toHaveLength(0);
  });

  test("a later reset invalidates admitted and held claims", async () => {
    await store.enqueueIssue(workerJob());
    const worker = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    if (!worker) throw new Error("expected lease");
    const admitted = await store.escalations.admitEscalationReview({
      fence: { jobId: worker.id, leasedBy: "worker-1", generation: 0 },
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "admitted before reset",
    });
    if (admitted.status !== "admitted") throw new Error("expected admission");
    const coverageInput = { owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD };
    expect(await store.escalations.listCoverage(coverageInput)).toHaveLength(1);
    await store.clearIssueSkipLatch(OWNER, REPO, ISSUE);
    expect(await store.escalations.listCoverage(coverageInput)).toEqual([]);
    expect(
      await store.escalations.findAdmittedClaim({
        ...coverageInput,
        reviewJobId: admitted.reviewJobId,
        failedNames: ["build"],
      })
    ).toBeUndefined();

    // Admit a fresh claim under the new generation, hold it, then reset again.
    await store.markPublished(worker.id, "worker-1", { state: "skipped", reason: "seeded" });
    await store.enqueueIssue(workerJob("worker-2"));
    const worker2 = await store.lease("worker-2", 60_000, new Date(), WORKER_JOB_KINDS);
    if (!worker2) throw new Error("expected second lease");
    const admitted2 = await store.escalations.admitEscalationReview({
      fence: { jobId: worker2.id, leasedBy: "worker-2", generation: 1 },
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "held before reset",
    });
    if (admitted2.status !== "admitted") throw new Error("expected second admission");
    await store.escalations.settleClaim({
      ...coverageInput,
      reviewJobId: admitted2.reviewJobId,
      outcome: "hold",
    });
    const held = await store.escalations.listCoverage(coverageInput);
    expect(held).toHaveLength(1);
    expect(held[0]?.state).toBe("held");
    await store.clearIssueSkipLatch(OWNER, REPO, ISSUE);
    expect(await store.escalations.listCoverage(coverageInput)).toEqual([]);
  });
});
