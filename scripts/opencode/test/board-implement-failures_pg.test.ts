import { expect, test } from "bun:test";
import { buildBoardGroups } from "../src/board.ts";
import { IMPLEMENT_FAILURE_REASON } from "../src/board_implement_failures.ts";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const T0 = 1_700_000_000_000;
const TRACKER_PAYLOAD = JSON.stringify({
  issueNumber: 12,
  title: "Fix the thing",
  body: "Please implement this.",
  htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/12",
  issueUpdatedAt: "2026-05-23T00:00:00Z",
  defaultBranch: "main",
  cloneUrl: "https://gitea.kirmanak.stream/kirmanak/demo.git",
  action: "assigned",
  tracker: "linear",
  trackerId: "ABC-1",
});

async function clearTables(sql: ReturnType<typeof openTestSqlClient>): Promise<void> {
  await sql.unsafe(
    `TRUNCATE review_jobs, follow_up_wake_causes, issue_skip_latches, review_kicks, router_sits, closed_pulls, recovery_suppressions, recovery_reopens RESTART IDENTITY`
  );
}

describePg("board recent implement failures on postgres (#1558)", () => {
  test("latest implement row across all states is selected case-insensitively; success supersedes failure and external/PR rows cannot replace it", async () => {
    const sql = openTestSqlClient(pgDatabaseUrl);
    try {
      const store = new PgReviewJobStore(sql);
      await store.migrate();
      await clearTables(sql);
      const at = (ms: number) => `to_timestamp(${ms} / 1000.0)`;
      await sql.unsafe(
        `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state, result_reason, created_at, updated_at)
         VALUES ('implement:kirmanak/demo#12', 'implement', 'KIRMANAK', 'Demo', 0, '', 12, NULL, 'd-fail-1', 'failed', 'first failure', ${at(T0)}, ${at(T0 + 1_000)})`
      );
      const first = await buildBoardGroups(store, "gitea", null, { nowMs: T0 + 2_000 });
      expect(first.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(1);

      // A newer success under differently-cased coordinates supersedes the failure.
      await sql.unsafe(
        `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state, result_reason, created_at, updated_at)
         VALUES ('implement:kirmanak/demo#12', 'implement', 'kirmanak', 'DEMO', 0, '', 12, NULL, 'd-ok-2', 'succeeded', NULL, ${at(T0 + 2_000)}, ${at(T0 + 2_000)})`
      );
      const listed = await store.listTerminalImplements?.();
      expect(listed?.filter((row) => row.issueNumber === 12)).toHaveLength(1);
      expect(listed?.find((row) => row.issueNumber === 12)?.state).toBe("succeeded");
      const superseded = await buildBoardGroups(store, "gitea", null, { nowMs: T0 + 3_000 });
      expect(superseded.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(0);

      // A newer failure reappears; an external tracker or PR-only row with a higher id cannot replace it.
      await sql.unsafe(
        `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state, result_reason, created_at, updated_at)
         VALUES ('implement:kirmanak/demo#12', 'implement', 'kirmanak', 'demo', 0, '', 12, NULL, 'd-fail-3', 'failed', 'second failure', ${at(T0 + 3_000)}, ${at(T0 + 3_000)})`
      );
      await sql.unsafe(
        `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state, created_at, updated_at)
         VALUES ('implement:linear:ABC-1', 'implement', 'kirmanak', 'demo', 0, '', 12, '${TRACKER_PAYLOAD}'::jsonb, 'd-tracker', 'succeeded', ${at(T0 + 4_000)}, ${at(T0 + 4_000)})`
      );
      await sql.unsafe(
        `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state, created_at, updated_at)
         VALUES ('implement:kirmanak/demo:pr', 'implement', 'kirmanak', 'demo', 12, '', NULL, NULL, 'd-pr-only', 'succeeded', ${at(T0 + 5_000)}, ${at(T0 + 5_000)})`
      );
      const restored = await buildBoardGroups(store, "gitea", null, { nowMs: T0 + 6_000 });
      const failures = restored.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ owner: "kirmanak", repo: "demo", number: 12, message: "second failure" });
    } finally {
      await sql.close?.();
    }
  });

  test("queued implement replacement beyond the 500-row inflight limit hides the failure and its mutex sit", async () => {
    const sql = openTestSqlClient(pgDatabaseUrl);
    try {
      const store = new PgReviewJobStore(sql);
      await store.migrate();
      await clearTables(sql);
      const at = (ms: number) => `to_timestamp(${ms} / 1000.0)`;
      await sql.unsafe(
        `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, delivery, state, created_at, updated_at)
         SELECT 'review:other/repo#' || g, 'review', 'other', 'repo', g, 'sha', 'd' || g, 'queued', ${at(T0)}, ${at(T0)}
         FROM generate_series(1, 500) g`
      );
      await sql.unsafe(
        `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, issue_number, delivery, state, result_reason, created_at, updated_at)
         VALUES ('implement:kirmanak/demo#12', 'implement', 'kirmanak', 'demo', 0, '', 12, 'd-failed', 'failed', 'boom', ${at(T0)}, ${at(T0 + 1_000)})`
      );
      await store.sits.remember("kirmanak", "demo", 12, "repo-mutex");
      await sql.unsafe(
        `UPDATE router_sits SET decided_at = ${at(T0 + 500)}, updated_at = ${at(T0 + 500)} WHERE lower(owner) = 'kirmanak' AND lower(repo) = 'demo' AND number = 12`
      );
      const before = await buildBoardGroups(store, "gitea", null, { nowMs: T0 + 2_000 });
      expect(before.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(1);
      expect(before.sitting.filter((item) => item.reason === "repo-mutex")).toHaveLength(0);

      // Enqueuing the replacement clears the sit (mirrored here with a direct insert).
      await store.sits.clear("kirmanak", "demo", 12);
      await sql.unsafe(
        `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, issue_number, delivery, state, created_at, updated_at)
         VALUES ('implement:kirmanak/demo#12', 'implement', 'kirmanak', 'demo', 0, '', 12, 'd-queued', 'queued', ${at(T0 + 1_500)}, ${at(T0 + 1_500)})`
      );
      const inflight = await store.listInflight(500);
      expect(inflight).toHaveLength(500);
      expect(inflight.some((row) => row.kind === "implement")).toBe(false);
      const after = await buildBoardGroups(store, "gitea", null, { nowMs: T0 + 3_000 });
      expect(after.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(0);
      expect(after.sitting.filter((item) => item.reason === "repo-mutex")).toHaveLength(0);
    } finally {
      await sql.close?.();
    }
  });
});
