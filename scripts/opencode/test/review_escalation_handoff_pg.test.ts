import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { PgReviewJobStore, WORKER_JOB_KINDS } from "../src/review_jobs.ts";
import { LatchFenceRejected } from "../src/skip_latches.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { makeIssueJob, makeJob } from "./fixtures.ts";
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

function epochOf(value: unknown): number | null {
  if (value == null) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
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

  async function rawReviewRow(id: number): Promise<{
    id: number;
    state: string;
    error: string | null;
    leasedUntil: number | null;
    delivery: string;
  }> {
    const rows = (await sql.unsafe(`SELECT id, state, error, leased_until, delivery FROM review_jobs WHERE id = $1`, [
      id,
    ])) as Array<{
      id: unknown;
      state: unknown;
      error: unknown;
      leased_until: unknown;
      delivery: unknown;
    }>;
    const row = rows[0];
    if (!row) throw new Error(`review_jobs row ${id} missing`);
    return {
      id: Number(row.id),
      state: String(row.state),
      error: row.error == null ? null : String(row.error),
      leasedUntil: epochOf(row.leased_until),
      delivery: String(row.delivery),
    };
  }

  async function reviewRowIds(): Promise<number[]> {
    const rows = (await sql.unsafe(`SELECT id FROM review_jobs WHERE kind = 'review' ORDER BY id`)) as Array<{
      id: unknown;
    }>;
    return rows.map((row) => Number(row.id));
  }

  async function seedWaitingReview(now: number): Promise<number> {
    const delivery = `followup-body-${PR}-${HEAD}`;
    const result = await store.enqueue(
      makeJob({
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        headSha: HEAD,
        delivery,
        action: "followup-body",
      }),
      { waitUntilMs: now + 60_000, waitMarker: "ci-wait-pending:123", nowMs: now }
    );
    if (!result.queued) throw new Error("expected waiting review row");
    const ids = await reviewRowIds();
    if (ids.length !== 1) throw new Error("expected one review row");
    return ids[0] as number;
  }

  async function leaseClaimWorker(): Promise<{ jobId: number; leasedBy: string; generation: number }> {
    await store.enqueueIssue(workerJob());
    const worker = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    if (!worker) throw new Error("expected worker lease");
    return { jobId: worker.id, leasedBy: "worker-1", generation: 0 };
  }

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

  test("waiting-row bind promotes the row and changed evidence is refused with the first claim intact", async () => {
    const now = Date.now();
    const waitingId = await seedWaitingReview(now);
    const fence = await leaseClaimWorker();
    const first = await store.escalations.admitEscalationReview({
      fence,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "first evidence",
    });
    expect(first).toMatchObject({ status: "admitted", reviewJobId: waitingId, created: false, idempotent: false });
    const promoted = await rawReviewRow(waitingId);
    expect(promoted.state).toBe("queued");
    expect(promoted.error).toBeNull();
    expect(promoted.leasedUntil).toBeNull();
    expect(await asCount(sql, "review_escalations")).toBe(1);

    // Re-park the bound row as waiting, then try changed evidence on it.
    await sql.unsafe(
      `UPDATE review_jobs SET leased_until = NOW() + INTERVAL '1 minute', error = 'ci-wait-pending:123', updated_at = NOW() WHERE id = $1`,
      [waitingId]
    );
    const changed = await store.escalations.admitEscalationReview({
      fence,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "changed evidence",
    });
    expect(changed).toMatchObject({ status: "refused", why: "conflict" });
    const parked = await rawReviewRow(waitingId);
    expect(parked.state).toBe("queued");
    expect(parked.error).toBe("ci-wait-pending:123");
    expect(parked.leasedUntil).not.toBeNull();
    expect(await asCount(sql, "review_escalations")).toBe(1);
    const coverage = await store.escalations.listCoverage({
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      headSha: HEAD,
    });
    expect(coverage).toHaveLength(1);
    expect(coverage[0]).toMatchObject({ reviewJobId: waitingId, reason: "first evidence", state: "active" });
    expect(await reviewRowIds()).toEqual([waitingId]);

    const same = await store.escalations.admitEscalationReview({
      fence,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "first evidence",
    });
    expect(same).toMatchObject({ status: "admitted", reviewJobId: waitingId, created: false, idempotent: true });

    // Release the bound claim, then re-admit over the existing claim row with
    // the row still parked at a wait marker: the claim UPDATE plus promotion
    // must rebind the row and clear the wait marker again.
    await store.escalations.settleClaim({
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      headSha: HEAD,
      reviewJobId: waitingId,
      outcome: "release",
    });
    const rebound = await store.escalations.admitEscalationReview({
      fence,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "rebound evidence",
    });
    expect(rebound).toMatchObject({ status: "admitted", reviewJobId: waitingId, created: false, idempotent: false });
    const reboundRow = await rawReviewRow(waitingId);
    expect(reboundRow.state).toBe("queued");
    expect(reboundRow.error).toBeNull();
    expect(reboundRow.leasedUntil).toBeNull();
    expect(await asCount(sql, "review_escalations")).toBe(1);
    const reboundCoverage = await store.escalations.listCoverage({
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      headSha: HEAD,
    });
    expect(reboundCoverage).toHaveLength(1);
    expect(reboundCoverage[0]).toMatchObject({ reviewJobId: waitingId, reason: "rebound evidence", state: "active" });
    expect(await reviewRowIds()).toEqual([waitingId]);
  });

  test("a queued ordinary review refuses admission without disturbing the slot", async () => {
    await store.enqueue(
      makeJob({
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        headSha: HEAD,
        delivery: "sync-ordinary",
        action: "synchronize",
      })
    );
    const ids = await reviewRowIds();
    if (ids.length !== 1) throw new Error("expected one ordinary review row");
    const ordinaryId = ids[0] as number;
    const fence = await leaseClaimWorker();
    const admission = await store.escalations.admitEscalationReview({
      fence,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "ordinary slot refusal",
    });
    expect(admission).toMatchObject({ status: "refused", why: "ordinary" });
    expect(await asCount(sql, "review_escalations")).toBe(0);
    const row = await rawReviewRow(ordinaryId);
    expect(row.state).toBe("queued");
    expect(row.delivery).toBe("sync-ordinary");
    expect(await reviewRowIds()).toEqual([ordinaryId]);
  });

  test("a running review refuses admission unless the same claim is idempotent", async () => {
    await store.enqueue(
      makeJob({
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        headSha: HEAD,
        delivery: `followup-body-${PR}-${HEAD}`,
        action: "followup-body",
      })
    );
    const ids = await reviewRowIds();
    if (ids.length !== 1) throw new Error("expected one review row");
    const reviewId = ids[0] as number;
    const fence = await leaseClaimWorker();
    const admitted = await store.escalations.admitEscalationReview({
      fence,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "running evidence",
    });
    expect(admitted).toMatchObject({ status: "admitted", reviewJobId: reviewId, created: false });
    const leasedReview = await store.lease("engine-1", 60_000, new Date(), ["review"]);
    if (!leasedReview) throw new Error("expected review lease");
    expect(leasedReview.id).toBe(reviewId);
    const same = await store.escalations.admitEscalationReview({
      fence,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "running evidence",
    });
    expect(same).toMatchObject({ status: "admitted", reviewJobId: reviewId, idempotent: true });
    const changed = await store.escalations.admitEscalationReview({
      fence,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "changed while running",
    });
    expect(changed).toMatchObject({ status: "refused", why: "running" });
    expect(await asCount(sql, "review_escalations")).toBe(1);
    const coverage = await store.escalations.listCoverage({
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      headSha: HEAD,
    });
    expect(coverage).toHaveLength(1);
    expect(coverage[0]?.reason).toBe("running evidence");
  });

  test("a held claim on a cancelled row does not block a fresh admission", async () => {
    const fence = await leaseClaimWorker();
    const coverageInput = { owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD };
    const admitted = await store.escalations.admitEscalationReview({
      fence,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "held then cancelled",
    });
    if (admitted.status !== "admitted") throw new Error("expected admission");
    await store.escalations.settleClaim({
      ...coverageInput,
      reviewJobId: admitted.reviewJobId,
      outcome: "hold",
    });
    expect((await store.escalations.listCoverage(coverageInput))[0]?.state).toBe("held");
    expect(await store.cancelQueuedForPull(OWNER, REPO, PR)).toBe(1);
    expect((await rawReviewRow(admitted.reviewJobId)).state).toBe("cancelled");
    expect(await store.escalations.listCoverage(coverageInput)).toEqual([]);

    const fresh = await store.escalations.admitEscalationReview({
      fence,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "fresh after cancelled held claim",
    });
    expect(fresh).toMatchObject({ status: "admitted", created: true });
    if (fresh.status !== "admitted") throw new Error("expected fresh admission");
    expect(fresh.reviewJobId).not.toBe(admitted.reviewJobId);
    const coverage = await store.escalations.listCoverage(coverageInput);
    expect(coverage).toHaveLength(1);
    expect(coverage[0]).toMatchObject({
      reviewJobId: fresh.reviewJobId,
      reason: "fresh after cancelled held claim",
      state: "active",
    });
  });

  test("issue-head coverage reads effective sibling claims across pulls and drops on release or reset", async () => {
    await store.enqueueIssue(workerJob());
    const worker1 = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    if (!worker1) throw new Error("expected first lease");
    const first = await store.escalations.admitEscalationReview({
      fence: { jobId: worker1.id, leasedBy: "worker-1", generation: 0 },
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "pull 19 coverage",
    });
    if (first.status !== "admitted") throw new Error("expected first admission");
    await store.markPublished(worker1.id, "worker-1", { state: "skipped", reason: "seeded" });

    await store.enqueueIssue({
      ...workerJob("worker-2"),
      delivery: "worker-2",
      prNumber: PR + 1,
    });
    const worker2 = await store.lease("worker-2", 60_000, new Date(), WORKER_JOB_KINDS);
    if (!worker2) throw new Error("expected second lease");
    const sibling = await store.escalations.admitEscalationReview({
      fence: { jobId: worker2.id, leasedBy: "worker-2", generation: 0 },
      owner: OWNER,
      repo: REPO,
      prNumber: PR + 1,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "sibling pull coverage",
    });
    if (sibling.status !== "admitted") throw new Error("expected sibling admission");

    const input = { owner: OWNER, repo: REPO, issueNumber: ISSUE, headSha: HEAD };
    const acrossPulls = await store.escalations.listIssueHeadCoverage(input);
    expect(acrossPulls.map((claim) => [claim.prNumber, claim.reviewJobId])).toEqual([
      [PR, first.reviewJobId],
      [PR + 1, sibling.reviewJobId],
    ]);
    expect(await store.escalations.listIssueHeadCoverage({ ...input, issueNumber: ISSUE + 1 })).toEqual([]);
    expect(await store.escalations.listIssueHeadCoverage({ ...input, headSha: "c".repeat(40) })).toEqual([]);

    await store.escalations.settleClaim({
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      headSha: HEAD,
      reviewJobId: first.reviewJobId,
      outcome: "release",
    });
    const remaining = await store.escalations.listIssueHeadCoverage(input);
    expect(remaining.map((claim) => claim.reviewJobId)).toEqual([sibling.reviewJobId]);

    await store.clearIssueSkipLatch(OWNER, REPO, ISSUE);
    expect(await store.escalations.listIssueHeadCoverage(input)).toEqual([]);
  });
});
