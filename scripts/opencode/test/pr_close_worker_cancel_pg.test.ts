import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { makeForgeApi } from "../src/forge_fake.ts";
import { MemoryReviewJobStore, PgReviewJobStore, WORKER_JOB_KINDS } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { PR_CLOSED_OBSOLETE_REASON } from "../src/worker_pr_close.ts";
import { handleWorkerWebhookEvent } from "../src/worker_webhook.ts";
import { makeIssueJob, makePayload, makePR } from "./fixtures.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const POLICY = {
  giteaUrl: "https://gitea.kirmanak.stream",
  allowedOrgs: ["kirmanak"],
  allowedRepos: [] as string[],
  botUsername: "jumi",
};

function closedPayload(action: "closed" | "merged", prNumber = 7) {
  return new TextEncoder().encode(
    JSON.stringify(
      makePayload({
        action,
        pull_request: makePR({ number: prNumber, state: "closed", merged: action === "merged" }),
      })
    )
  );
}

function followUpJob(delivery: string, overrides: Record<string, unknown> = {}) {
  return makeIssueJob({
    delivery,
    owner: "kirmanak",
    repo: "demo",
    issueNumber: 12,
    action: "opened",
    title: "t",
    body: "",
    htmlUrl: "https://example/issues/12",
    issueUpdatedAt: new Date().toISOString(),
    defaultBranch: "main",
    cloneUrl: "https://example.git",
    receivedAt: new Date().toISOString(),
    mode: "follow-up",
    prNumber: 7,
    headSha: "headsha",
    ...overrides,
  });
}

describePg("postgres close stops stale conflict/follow-up work", () => {
  let sql!: SqlClient;
  let store!: PgReviewJobStore;

  beforeAll(async () => {
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgReviewJobStore(sql);
    await store.migrate();
  });

  beforeEach(async () => {
    await sql.unsafe(`DELETE FROM review_jobs`);
    await sql.unsafe(`DELETE FROM follow_up_wake_causes`);
    await sql.unsafe(`DELETE FROM closed_pulls`);
    await sql.unsafe(`DELETE FROM router_sits`);
  });

  afterAll(async () => {
    await sql?.close?.();
  });

  test("queued and leased rows stop by exact PR number; implement and other PRs keep running", async () => {
    await store.enqueueIssue(followUpJob("pg-conflict", { mode: "conflict" }));
    const leased = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(leased?.kind).toBe("conflict");
    await store.enqueueIssue(followUpJob("pg-fu7"));
    await store.enqueueIssue(followUpJob("pg-impl", { mode: "implement", prNumber: 0, headSha: "" }));
    await store.enqueueIssue(followUpJob("pg-fu8", { prNumber: 8, headSha: "other" }));
    const cancelled = await store.cancelWorkerJobsForPull("kirmanak", "demo", 7);
    expect(cancelled).toBe(1);
    const rows = await store.listInflight(50);
    expect(rows.find((r) => r.delivery === "pg-fu7")).toBeUndefined();
    const flagged = await store.get(leased!.id);
    expect(flagged?.state).toBe("leased");
    expect(await store.isCancelRequested(leased!.id)).toBe(true);
    expect(rows.find((r) => r.delivery === "pg-impl")?.state).toBe("queued");
    expect(rows.find((r) => r.delivery === "pg-fu8")?.state).toBe("queued");
    const gone = await store.listRowsForNumber("kirmanak", "demo", 7, 50);
    expect(gone.find((r) => r.delivery === "pg-fu7")?.state).toBe("cancelled");
  });

  test("close, duplicate delivery, and same-SHA reopen", async () => {
    await store.enqueueIssue(followUpJob("pg-fu"));
    const mergedApi = makeForgeApi({
      getPR: (async () => ({ ...makePR({ number: 7 }), state: "closed", merged: true })) as never,
    });
    const res = await handleWorkerWebhookEvent(
      new Uint8Array(closedPayload("merged")),
      "pull_request",
      "pull_request",
      "pg-close-1",
      POLICY,
      {
        queue: { enqueue: () => ({ key: "k", queued: false }) },
        review: store,
        sits: store.sits,
        api: mergedApi,
      } as never
    );
    expect(res.status).toBe(202);
    const gone = await store.listRowsForNumber("kirmanak", "demo", 7, 50);
    expect(gone.find((r) => r.delivery === "pg-fu")?.state).toBe("cancelled");
    // Same-SHA reopen admits fresh work.
    await store.sits.clearPullClosed?.("kirmanak", "demo", 7);
    const reopened = await store.enqueueIssue(followUpJob("pg-reopen"));
    expect(reopened.queued).toBe(true);
    // Duplicate/late close while the pull is open cancels nothing.
    const openApi = makeForgeApi({
      getPR: (async () => ({ ...makePR({ number: 7 }), state: "open", merged: false })) as never,
    });
    await handleWorkerWebhookEvent(
      new Uint8Array(closedPayload("closed")),
      "pull_request",
      "pull_request",
      "pg-close-dup",
      POLICY,
      {
        queue: { enqueue: () => ({ key: "k", queued: false }) },
        review: store,
        sits: store.sits,
        api: openApi,
      } as never
    );
    const live = await store.listInflight(50);
    expect(live.find((r) => r.delivery === "pg-reopen")?.state).toBe("queued");
  });

  test("reclaiming and leased rows settle obsolete without stale promotion", async () => {
    await store.enqueueIssue(followUpJob("pg-a"));
    // Distinct cause behind the same key parks as pending.
    await store.enqueueIssue(followUpJob("pg-b"));
    await store.sits.markPullClosed?.("kirmanak", "demo", 7);
    await store.cancelWorkerJobsForPull("kirmanak", "demo", 7);
    const rows = await store.listRowsForNumber("kirmanak", "demo", 7, 50);
    expect(rows.find((r) => r.delivery === "pg-a")?.state).toBe("cancelled");
    // No successor promoted for the stale key.
    const inflight = await store.listInflight(50);
    expect(inflight.filter((r) => r.jobKey === rows.find((x) => x.delivery === "pg-a")?.jobKey)).toHaveLength(0);

    // Leased row flagged by close settles to cancelled on reclaim without promotion.
    await sql.unsafe(`DELETE FROM review_jobs`);
    await sql.unsafe(`DELETE FROM follow_up_wake_causes`);
    await store.enqueueIssue(followUpJob("pg-leased"));
    const row = await store.lease("worker-1", 1, new Date(1_000), WORKER_JOB_KINDS);
    expect(row).not.toBeNull();
    await store.cancelWorkerJobsForPull("kirmanak", "demo", 7);
    expect(await store.isCancelRequested(row!.id)).toBe(true);
    const reclaimed = await store.reclaimExpired(5, new Date(60_000), 1_000, WORKER_JOB_KINDS);
    expect(reclaimed.requeued).toHaveLength(0);
    expect(reclaimed.publish).toHaveLength(0);
    const settled = await store.get(row!.id);
    expect(settled?.state).toBe("cancelled");

    // Obsolete ledger settle parks stale without promoting.
    await sql.unsafe(`DELETE FROM review_jobs`);
    await sql.unsafe(`DELETE FROM follow_up_wake_causes`);
    await store.enqueueIssue(followUpJob("pg-obs"));
    const obs = await store.lease("worker-9", 60_000, new Date(), WORKER_JOB_KINDS);
    const outcome = await store.markPublished(obs!.id, "worker-9", {
      state: "skipped",
      reason: PR_CLOSED_OBSOLETE_REASON,
    });
    expect(outcome.promoted).toBe(0);
    expect(outcome.parked).toBeGreaterThanOrEqual(0);
  });

  test("memory store stays in parity with postgres close behavior", async () => {
    const memory = new MemoryReviewJobStore();
    await memory.enqueueIssue(followUpJob("m-fu"));
    await memory.enqueueIssue(followUpJob("m-impl", { mode: "implement", prNumber: 0, headSha: "" }));
    await store.enqueueIssue(followUpJob("m-fu"));
    await store.enqueueIssue(followUpJob("m-impl", { mode: "implement", prNumber: 0, headSha: "" }));
    const memoryCancelled = await memory.cancelWorkerJobsForPull("kirmanak", "demo", 7);
    const pgCancelled = await store.cancelWorkerJobsForPull("kirmanak", "demo", 7);
    expect(pgCancelled).toBe(memoryCancelled);
    expect(memory.rows.find((r) => r.delivery === "m-fu")?.state).toBe("cancelled");
    expect(memory.rows.find((r) => r.delivery === "m-impl")?.state).toBe("queued");
    const pgRows = await store.listRowsForNumber("kirmanak", "demo", 7, 50);
    expect(pgRows.find((r) => r.delivery === "m-fu")?.state).toBe("cancelled");
  });
});
