import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  reconcileLimitWaitComment,
  reconcileLimitWaitCommentForRow,
  reconcileLimitWaitCommentsOnTick,
} from "../src/limit_wait_comment.ts";
import { encodeLimitWaitMarker, ModelRunLimitWaitError } from "../src/model_run_limit.ts";
import { MAX_MODEL_RUNS_PER_24H_ENV } from "../src/model_run_types.ts";
import { settleModelRunLimitWait } from "../src/model_run_wait.ts";
import { PgReviewJobStore, WORKER_JOB_KINDS } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { MAX_QUOTA_PERCENT_WEEKLY_ENV } from "../src/subscription_quota.ts";
import { createWorkerFetchHandler } from "../src/worker_server.ts";
import {
  encodeJson,
  makeIssue,
  makeIssueJob,
  makeIssuePayload,
  makeRepo,
  makeUser,
  makeWorkerConfig,
  signBody,
} from "./fixtures.ts";
import { deferredGate, statefulLimitWaitComments, waitFor } from "./harness/limit_wait_comments.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const T0 = Date.UTC(2026, 0, 2, 9, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

function asRows<T>(result: unknown): T[] {
  return Array.isArray(result) ? (result as T[]) : [];
}

async function githubIssueClosedRequest(issueNumber: number, delivery: string): Promise<Request> {
  const raw = encodeJson(
    makeIssuePayload({
      action: "closed",
      issue: makeIssue({
        number: issueNumber,
        state: "closed",
        labels: [],
        assignee: null,
        assignees: [],
        html_url: `https://github.com/kirmanak/demo/issues/${issueNumber}`,
      }),
      repository: makeRepo({
        full_name: "kirmanak/demo",
        html_url: "https://github.com/kirmanak/demo",
        clone_url: "https://github.com/kirmanak/demo.git",
      }),
      sender: makeUser({ login: "alice", type: "User" }),
    })
  );
  const signature = await signBody(raw, "webhook-secret");
  return new Request("https://worker.test/webhooks/github", {
    method: "POST",
    body: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer,
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": `sha256=${signature}`,
      "x-github-event": "issues",
      "x-github-delivery": delivery,
    },
  });
}

describePg("Pg limit wait comments against real postgres", () => {
  let sql!: SqlClient;
  let store!: PgReviewJobStore;

  async function parkIssueWait(issueNumber: number, delivery: string, limitName: string, dueAtMs: number) {
    await store.enqueueIssue(makeIssueJob({ issueNumber, delivery }));
    const leased = await store.lease("worker-1", 60_000, new Date(T0), WORKER_JOB_KINDS);
    if (!leased) throw new Error("lease failed");
    const settled = await settleModelRunLimitWait({
      store,
      row: leased,
      leasedBy: "worker-1",
      err: new ModelRunLimitWaitError({ limitName, limit: 1, dueAtMs }),
      previousError: null,
      nowMs: T0,
      logger: () => {},
    });
    if (!settled) throw new Error("park failed");
    const row = await store.get(leased.id);
    if (!row) throw new Error("parked row missing");
    return row;
  }

  async function rowIdByDelivery(delivery: string): Promise<number> {
    const rows = asRows<{ id: unknown }>(
      await sql.unsafe(`SELECT id FROM review_jobs WHERE delivery = $1`, [delivery])
    );
    if (!rows[0]) throw new Error(`row ${delivery} missing`);
    return Number(rows[0].id);
  }

  async function setRowError(id: number, error: string): Promise<void> {
    await sql.unsafe(`UPDATE review_jobs SET error = $1 WHERE id = $2`, [error, id]);
  }

  beforeAll(async () => {
    if (!pgDatabaseUrl) return;
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgReviewJobStore(sql);
    await sql.unsafe(`DROP TABLE IF EXISTS jumi_limit_wait_notices`);
    await store.migrate();
  });

  afterAll(async () => {
    await (sql as SqlClient | undefined)?.close?.();
  });

  beforeEach(async () => {
    if (!pgDatabaseUrl) return;
    await sql.unsafe(
      `TRUNCATE review_jobs, jumi_limit_wait_notices, issue_skip_latches, follow_up_wake_causes, router_sits RESTART IDENTITY`
    );
  });

  test("a park and a router tick at the same moment leave exactly one comment", async () => {
    const forge = statefulLimitWaitComments();
    const row = await parkIssueWait(12, "d1", MAX_MODEL_RUNS_PER_24H_ENV, T0 + DAY);
    const gate = deferredGate();
    forge.state.findGate = gate.promise;
    const park = reconcileLimitWaitCommentForRow({
      store,
      api: forge.api,
      botUsername: "jumi",
      row,
      nowMs: T0,
    });
    await waitFor(() => forge.calls().find === 1, "the park to claim and search");

    await reconcileLimitWaitCommentsOnTick({ store, api: forge.api, botUsername: "jumi", nowMs: T0 });
    expect(forge.calls()).toEqual({ find: 1, create: 0, update: 0 });

    gate.release();
    forge.state.findGate = null;
    await park;
    expect(forge.comments.filter((c) => c.index === 12)).toHaveLength(1);
    expect(forge.stats()).toEqual({ creates: 1, edits: 0 });
    expect(forge.calls()).toEqual({ find: 1, create: 1, update: 0 });
    const notice = await store.limitWaitNotices.get("kirmanak", "demo", 12);
    expect(notice?.claimToken).toBeNull();
    expect(notice?.commentId).toBe(forge.comments[0]!.id);
  });

  test("20 ticks within a minute after a refused post make no forge requests; the comment appears after five minutes", async () => {
    const forge = statefulLimitWaitComments();
    forge.state.failCreate = true;
    const row = await parkIssueWait(12, "d1", MAX_MODEL_RUNS_PER_24H_ENV, T0 + DAY);
    await reconcileLimitWaitCommentForRow({
      store,
      api: forge.api,
      botUsername: "jumi",
      row,
      nowMs: T0,
    });
    expect(forge.comments).toHaveLength(0);
    const refused = forge.calls();
    expect(refused).toEqual({ find: 1, create: 1, update: 0 });

    for (let i = 0; i < 20; i++) {
      await reconcileLimitWaitCommentsOnTick({
        store,
        api: forge.api,
        botUsername: "jumi",
        nowMs: T0 + 1_000 + i * 2_000,
      });
    }
    expect(forge.calls()).toEqual(refused);

    forge.state.failCreate = false;
    await reconcileLimitWaitCommentsOnTick({
      store,
      api: forge.api,
      botUsername: "jumi",
      nowMs: T0 + 5 * 60_000 - 1,
    });
    expect(forge.comments).toHaveLength(0);
    await reconcileLimitWaitCommentsOnTick({
      store,
      api: forge.api,
      botUsername: "jumi",
      nowMs: T0 + 5 * 60_000,
    });
    expect(forge.comments.filter((c) => c.index === 12)).toHaveLength(1);
    expect(forge.comments[0]!.body).toContain("model starts per 24 hours");
    expect(forge.stats()).toEqual({ creates: 1, edits: 0 });
    expect(forge.calls()).toEqual({ find: 2, create: 2, update: 0 });
  });

  test("an older edit that finishes late does not stay visible after a newer wait appears", async () => {
    const forge = statefulLimitWaitComments();
    await store.enqueueIssue(
      makeIssueJob({ issueNumber: 12, prNumber: 50, mode: "follow-up", headSha: "headsha", delivery: "f1" })
    );
    const olderId = await rowIdByDelivery("f1");
    await setRowError(
      olderId,
      encodeLimitWaitMarker({
        limitName: MAX_MODEL_RUNS_PER_24H_ENV,
        limit: 1,
        dueAtMs: T0 + DAY,
        parkedAtMs: T0,
        carriedError: null,
      })
    );
    const target = { owner: "kirmanak", repo: "demo", number: 50 };
    await reconcileLimitWaitComment({ store, api: forge.api, botUsername: "jumi", target, nowMs: T0 });
    expect(forge.comments[0]!.body).toContain("follow-up task");

    await setRowError(
      olderId,
      encodeLimitWaitMarker({
        limitName: MAX_MODEL_RUNS_PER_24H_ENV,
        limit: 1,
        dueAtMs: T0 + 2 * DAY,
        parkedAtMs: T0,
        carriedError: null,
      })
    );
    const gate = deferredGate();
    forge.state.updateGate = gate.promise;
    const older = reconcileLimitWaitComment({
      store,
      api: forge.api,
      botUsername: "jumi",
      target,
      nowMs: T0 + 1_000,
    });
    await waitFor(() => forge.calls().update === 1, "the older edit to start");

    await store.enqueueIssue(
      makeIssueJob({ issueNumber: 13, prNumber: 50, mode: "conflict", headSha: "headsha2", delivery: "c1" })
    );
    const newerId = await rowIdByDelivery("c1");
    await setRowError(
      newerId,
      encodeLimitWaitMarker({
        limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
        limit: 80,
        dueAtMs: T0 + 4 * DAY,
        parkedAtMs: T0 + 2_000,
        carriedError: null,
      })
    );
    await reconcileLimitWaitComment({
      store,
      api: forge.api,
      botUsername: "jumi",
      target,
      nowMs: T0 + 2_000,
    });
    expect(forge.calls()).toEqual({ find: 2, create: 1, update: 1 });

    gate.release();
    forge.state.updateGate = null;
    await older;
    expect(forge.comments[0]!.body).toContain("follow-up task");
    expect(forge.comments[0]!.body).toContain("model starts per 24 hours");
    const afterOlder = await store.limitWaitNotices.get("kirmanak", "demo", 50);
    expect(afterOlder?.body).toBe(forge.comments[0]!.body);
    expect(afterOlder?.waitRowId).toBe(olderId);

    await reconcileLimitWaitComment({
      store,
      api: forge.api,
      botUsername: "jumi",
      target,
      nowMs: T0 + 3_000,
    });
    expect(forge.comments.filter((c) => c.index === 50)).toHaveLength(1);
    expect(forge.comments[0]!.body).toContain("conflict resolution task");
    expect(forge.comments[0]!.body).toContain("weekly subscription use");
    expect(forge.comments[0]!.body).not.toContain("model starts per 24 hours");
    expect(forge.stats()).toEqual({ creates: 1, edits: 2 });
    const notice = await store.limitWaitNotices.get("kirmanak", "demo", 50);
    expect(notice?.body).toBe(forge.comments[0]!.body);
    expect(notice?.waitRowId).toBe(newerId);
    expect(forge.calls()).toEqual({ find: 3, create: 1, update: 2 });
  });

  test("an expired claim's late older edit cannot overwrite the newer confirmed body and the next pass restores it", async () => {
    const forge = statefulLimitWaitComments();
    await store.enqueueIssue(
      makeIssueJob({ issueNumber: 12, prNumber: 50, mode: "follow-up", headSha: "headsha", delivery: "f1" })
    );
    const olderId = await rowIdByDelivery("f1");
    await setRowError(
      olderId,
      encodeLimitWaitMarker({
        limitName: MAX_MODEL_RUNS_PER_24H_ENV,
        limit: 1,
        dueAtMs: T0 + DAY,
        parkedAtMs: T0,
        carriedError: null,
      })
    );
    const target = { owner: "kirmanak", repo: "demo", number: 50 };
    await reconcileLimitWaitComment({ store, api: forge.api, botUsername: "jumi", target, nowMs: T0 });
    expect(forge.comments[0]!.body).toContain("follow-up task");

    await setRowError(
      olderId,
      encodeLimitWaitMarker({
        limitName: MAX_MODEL_RUNS_PER_24H_ENV,
        limit: 1,
        dueAtMs: T0 + 2 * DAY,
        parkedAtMs: T0,
        carriedError: null,
      })
    );
    const gate = deferredGate();
    forge.state.updateGates.push(gate.promise);
    const older = reconcileLimitWaitComment({
      store,
      api: forge.api,
      botUsername: "jumi",
      target,
      nowMs: T0 + 1_000,
    });
    await waitFor(() => forge.calls().update === 1, "the older edit to start");

    await store.enqueueIssue(
      makeIssueJob({ issueNumber: 13, prNumber: 50, mode: "conflict", headSha: "headsha2", delivery: "c1" })
    );
    const newerId = await rowIdByDelivery("c1");
    await setRowError(
      newerId,
      encodeLimitWaitMarker({
        limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
        limit: 80,
        dueAtMs: T0 + 4 * DAY,
        parkedAtMs: T0 + 2_000,
        carriedError: null,
      })
    );
    const newerNow = T0 + 1_000 + 2 * 60_000 + 1;
    await reconcileLimitWaitComment({ store, api: forge.api, botUsername: "jumi", target, nowMs: newerNow });
    expect(forge.comments[0]!.body).toContain("conflict resolution task");
    expect(forge.comments[0]!.body).toContain("weekly subscription use");
    const newerConfirmed = await store.limitWaitNotices.get("kirmanak", "demo", 50);
    expect(newerConfirmed?.body).toContain("weekly subscription use");
    expect(newerConfirmed?.waitRowId).toBe(newerId);

    gate.release();
    await older;
    expect(forge.comments[0]!.body).toContain("follow-up task");
    const afterLate = await store.limitWaitNotices.get("kirmanak", "demo", 50);
    expect(afterLate?.body).toContain("weekly subscription use");
    expect(afterLate?.body).not.toContain("follow-up task");
    expect(afterLate?.waitRowId).toBe(newerId);
    expect(afterLate?.needsCheck).toBe(true);

    await reconcileLimitWaitComment({
      store,
      api: forge.api,
      botUsername: "jumi",
      target,
      nowMs: newerNow + 1_000,
    });
    expect(forge.comments.filter((c) => c.index === 50)).toHaveLength(1);
    expect(forge.comments[0]!.body).toContain("conflict resolution task");
    expect(forge.comments[0]!.body).toContain("weekly subscription use");
    expect(forge.comments[0]!.body).not.toContain("follow-up task");
    const final = await store.limitWaitNotices.get("kirmanak", "demo", 50);
    expect(final?.body).toBe(forge.comments[0]!.body);
    expect(final?.waitRowId).toBe(newerId);
    expect(final?.needsCheck).toBe(false);
  });

  test("a park during an ended-notice delete keeps a pending record so the next tick posts it", async () => {
    const forge = statefulLimitWaitComments();
    const row = await parkIssueWait(12, "d1", MAX_MODEL_RUNS_PER_24H_ENV, T0 + DAY);
    await reconcileLimitWaitCommentForRow({ store, api: forge.api, botUsername: "jumi", row, nowMs: T0 });
    const original = forge.comments.find((comment) => comment.index === 12)!;
    expect(original.body).toContain("model starts per 24 hours");
    await store.drop(row.jobKey);

    const notices = store.limitWaitNotices;
    const originalDeleteClaimed = notices.deleteClaimed;
    notices.deleteClaimed = async (owner, repo, number, token) => {
      // A worker parks a new wait in the refresh-to-delete gap; its own claim
      // fails while this pass still holds the record.
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d2" }));
      const parkedId = await rowIdByDelivery("d2");
      await setRowError(
        parkedId,
        encodeLimitWaitMarker({
          limitName: MAX_MODEL_RUNS_PER_24H_ENV,
          limit: 1,
          dueAtMs: T0 + 2 * DAY,
          parkedAtMs: T0 + 10_000,
          carriedError: null,
        })
      );
      return originalDeleteClaimed.call(notices, owner, repo, number, token);
    };
    try {
      const endedAt = T0 + 10_000;
      await reconcileLimitWaitCommentForRow({
        store,
        api: forge.api,
        botUsername: "jumi",
        row,
        nowMs: endedAt,
      });
      expect(forge.comments.find((comment) => comment.index === 12)?.body).toContain("This wait has ended.");
      expect(await store.limitWaitNotices.get("kirmanak", "demo", 12)).toBeDefined();

      await reconcileLimitWaitCommentsOnTick({
        store,
        api: forge.api,
        botUsername: "jumi",
        nowMs: endedAt + 1_000,
      });
      const comments = forge.comments.filter((comment) => comment.index === 12);
      expect(comments).toHaveLength(1);
      expect(comments[0]!.id).toBe(original.id);
      expect(comments[0]!.body).toContain("model starts per 24 hours");
      expect(comments[0]!.body).toContain("2026-01-04 09:00 UTC or sooner");
    } finally {
      // The Pg store is shared across this file's tests: restore the ledger
      // method so later tests (and their ends) are not intercepted.
      notices.deleteClaimed = originalDeleteClaimed;
    }
  });

  test("closing an issue leaves a queued and a running implement job unchanged", async () => {
    const forge = statefulLimitWaitComments();
    await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
    await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d2", tracker: "jira", trackerId: "7" }));
    const leased = await store.lease("worker-1", 60_000, new Date(T0), WORKER_JOB_KINDS);
    expect(leased).toBeDefined();
    const before = await store.listRowsForNumber("kirmanak", "demo", 12, 50);
    expect(before.filter((row) => row.kind === "implement")).toHaveLength(2);
    expect(before.filter((row) => row.state === "queued")).toHaveLength(1);
    expect(before.filter((row) => row.state === "leased")).toHaveLength(1);

    const handler = createWorkerFetchHandler(
      makeWorkerConfig({ forge: "github", githubWebhookSecret: "webhook-secret", botUsername: "jumi" }),
      {
        queue: { enqueue: (job) => store.enqueueIssue(job) },
        holdStore: store,
        api: forge.api as never,
        logger: () => undefined,
      }
    );
    const response = await handler(await githubIssueClosedRequest(12, "github-close-leaves-implement-jobs"));
    expect(response.status).toBe(202);
    expect(await store.listRowsForNumber("kirmanak", "demo", 12, 50)).toEqual(before);
  });

  test("a failed end edit on issue close retries ended on the next tick with the implement job still queued", async () => {
    const forge = statefulLimitWaitComments();
    const row = await parkIssueWait(12, "d1", MAX_MODEL_RUNS_PER_24H_ENV, T0 + DAY);
    await reconcileLimitWaitCommentForRow({ store, api: forge.api, botUsername: "jumi", row, nowMs: T0 });
    expect(forge.comments.find((comment) => comment.index === 12)?.body).toContain("model starts per 24 hours");

    const handler = createWorkerFetchHandler(
      makeWorkerConfig({ forge: "github", githubWebhookSecret: "webhook-secret", botUsername: "jumi" }),
      {
        queue: { enqueue: (job) => store.enqueueIssue(job) },
        holdStore: store,
        api: forge.api as never,
        logger: () => undefined,
      }
    );
    forge.state.failUpdate = true;
    const response = await handler(await githubIssueClosedRequest(12, "github-close-limit-wait-failed-edit"));
    expect(response.status).toBe(202);
    expect(forge.comments.find((comment) => comment.index === 12)?.body).toContain("model starts per 24 hours");
    const closedAt = Date.now();
    expect((await store.limitWaitNotices.get("kirmanak", "demo", 12))?.endRequested).toBe(true);
    const afterClose = await store.get(row.id);
    expect(afterClose?.state).toBe("queued");
    expect(afterClose?.cancelRequested).toBe(false);

    forge.state.failUpdate = false;
    await reconcileLimitWaitCommentsOnTick({
      store,
      api: forge.api,
      botUsername: "jumi",
      nowMs: closedAt + 1_000,
    });
    expect(forge.comments.find((comment) => comment.index === 12)?.body).toContain("model starts per 24 hours");
    await reconcileLimitWaitCommentsOnTick({
      store,
      api: forge.api,
      botUsername: "jumi",
      nowMs: closedAt + 5 * 60_000 + 1_000,
    });
    expect(forge.comments.find((comment) => comment.index === 12)?.body).toContain("This wait has ended.");
    expect(forge.comments.filter((comment) => comment.index === 12)).toHaveLength(1);
    expect(await store.limitWaitNotices.get("kirmanak", "demo", 12)).toBeUndefined();
    const afterRetry = await store.get(row.id);
    expect(afterRetry?.state).toBe("queued");
    expect(afterRetry?.cancelRequested).toBe(false);
  });
});
