import { expect, test } from "bun:test";
import { buildBoardGroups } from "../src/board.ts";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const REASON = "Jumi failed: max attempts exceeded";
const PAYLOAD = JSON.stringify({
  issueNumber: 12,
  title: "Fix the thing",
  body: "Please implement this.",
  htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/12",
  issueUpdatedAt: "2026-05-23T00:00:00Z",
  defaultBranch: "main",
  cloneUrl: "https://gitea.kirmanak.stream/kirmanak/demo.git",
  action: "assigned",
});

describePg("failed follow-up board kick on postgres (#1425)", () => {
  test("latest failed follow-up lists and its kick queues a follow-up on the same head", async () => {
    const sql = openTestSqlClient(pgDatabaseUrl);
    try {
      const store = new PgReviewJobStore(sql);
      await store.migrate();
      await sql.unsafe(
        `TRUNCATE review_jobs, follow_up_wake_causes, issue_skip_latches, review_kicks, router_sits RESTART IDENTITY`
      );
      await sql.unsafe(
        `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state, result_reason)
         VALUES ('follow-up:kirmanak/demo#7:${HEAD_SHA}', 'follow-up', 'kirmanak', 'demo', 7, '${HEAD_SHA}', 12, '${PAYLOAD}'::jsonb, 'd-fu', 'failed', '${REASON}')`
      );
      await sql.unsafe(
        `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state)
         VALUES ('conflict:kirmanak/demo#7:${HEAD_SHA}', 'conflict', 'kirmanak', 'demo', 7, '${HEAD_SHA}', 12, '${PAYLOAD}'::jsonb, 'd-cf', 'succeeded')`
      );
      // The board card covers sits at both the pull and closing-issue keys.
      await store.sits.remember("kirmanak", "demo", 12, "terminal-result");
      await store.sits.remember("kirmanak", "demo", 7, "terminal-result");

      const listed = await store.listTerminalFollowUps?.();
      expect(listed).toBeDefined();
      expect(listed!.filter((r) => r.prNumber === 7)).toHaveLength(1);
      expect(listed!.find((r) => r.prNumber === 7)?.state).toBe("failed");

      const groups = await buildBoardGroups(store);
      const followUps = groups.needs_kick.filter((item) => item.kind === "follow-up");
      expect(followUps).toHaveLength(1);
      expect(followUps[0]).toMatchObject({
        number: 7,
        commit: HEAD_SHA,
        kick: { kick: REASON },
      });

      const outcome = await store.requeueKick({
        owner: "kirmanak",
        repo: "demo",
        prNumber: 7,
        headSha: HEAD_SHA,
        kick: REASON,
        actor: "operator",
        idempotencyKey: "pg-fu-kick-1",
        delivery: "board-kick:pg-test",
      });
      expect(outcome.status).toBe("ok");
      if (outcome.status !== "ok") throw new Error("expected ok kick");
      expect(outcome.job.kind).toBe("follow-up");
      expect(outcome.job.state).toBe("queued");
      expect(outcome.job.headSha).toBe(HEAD_SHA);
      expect(outcome.job.prNumber).toBe(7);
      expect(outcome.job.issueNumber).toBe(12);
      expect(outcome.job.jobKey).toBe(`follow-up:kirmanak/demo#7:${HEAD_SHA}`);

      const replay = await store.requeueKick({
        owner: "kirmanak",
        repo: "demo",
        prNumber: 7,
        headSha: HEAD_SHA,
        kick: REASON,
        actor: "operator",
        idempotencyKey: "pg-fu-kick-1",
        delivery: "board-kick:pg-test",
      });
      expect(replay.status).toBe("ok");
      if (replay.status !== "ok") throw new Error("expected ok replay");
      expect(replay.deduped).toBe(true);
      expect(replay.job.id).toBe(outcome.job.id);

      const after = await buildBoardGroups(store);
      expect(after.needs_kick.filter((item) => item.kind === "follow-up")).toHaveLength(0);
      // The kick cleared both covered sits; neither resurfaces in `sitting`
      // next to the queued follow-up.
      expect((await store.sits.list()).filter((sit) => sit.reason === "terminal-result")).toHaveLength(0);
      expect(after.sitting.filter((item) => item.reason === "terminal-result")).toHaveLength(0);
    } finally {
      await sql.close?.();
    }
  });

  test("succeeded follow-up after the failed row blocks a stale failed-follow-up kick", async () => {
    const sql = openTestSqlClient(pgDatabaseUrl);
    try {
      const store = new PgReviewJobStore(sql);
      await store.migrate();
      await sql.unsafe(
        `TRUNCATE review_jobs, follow_up_wake_causes, issue_skip_latches, review_kicks, router_sits RESTART IDENTITY`
      );
      await sql.unsafe(
        `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state, result_reason)
         VALUES ('follow-up:kirmanak/demo#7:${HEAD_SHA}', 'follow-up', 'kirmanak', 'demo', 7, '${HEAD_SHA}', 12, '${PAYLOAD}'::jsonb, 'd-fu', 'failed', '${REASON}')`
      );
      await sql.unsafe(
        `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state)
         VALUES ('follow-up:kirmanak/demo#7:${HEAD_SHA}', 'follow-up', 'kirmanak', 'demo', 7, '${HEAD_SHA}', 12, '${PAYLOAD}'::jsonb, 'd-fu-ok', 'succeeded')`
      );

      const listed = await store.listTerminalFollowUps?.();
      expect(listed!.find((r) => r.prNumber === 7)?.state).toBe("succeeded");
      const groups = await buildBoardGroups(store);
      expect(groups.needs_kick.filter((item) => item.kind === "follow-up")).toHaveLength(0);

      const outcome = await store.requeueKick({
        owner: "kirmanak",
        repo: "demo",
        prNumber: 7,
        headSha: HEAD_SHA,
        kick: REASON,
        actor: "operator",
        idempotencyKey: "pg-fu-stale-after-success",
        delivery: "board-kick:pg-test",
      });
      expect(outcome.status).toBe("rejected");
      if (outcome.status !== "rejected") throw new Error("expected rejected kick");
      expect(outcome.code).toBe("not-found");
      expect((await store.listInflight(200)).filter((r) => r.kind === "follow-up")).toHaveLength(0);
    } finally {
      await sql.close?.();
    }
  });
});
