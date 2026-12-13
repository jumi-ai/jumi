import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import { MERGE_DEFAULT_STUCK_TEXT } from "../src/skip_why_texts.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeComment, makeIssueJob, makePR, makeWorkerConfig } from "./fixtures.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const FAILED_HEAD = "a".repeat(40);
const FAILED_BASE = "b".repeat(40);
const OBSERVED_HEAD = "c".repeat(40);
const OBSERVED_BASE = "d".repeat(40);

function prWith(headSha: string, baseSha: string) {
  return {
    ...makePR({ number: 19 }),
    state: "open" as const,
    merged: false,
    mergeable: true,
    head: {
      label: "kirmanak:feature",
      ref: "feature",
      sha: headSha,
      repo: { full_name: "kirmanak/demo", clone_url: "https://gitea.kirmanak.stream/kirmanak/demo.git" },
    },
    base: { label: "kirmanak:main", ref: "main", sha: baseSha },
  } as never;
}

function workerApi() {
  const comments: { body: string }[] = [];
  const fake = makeIssueApi({
    listOpenPulls: async () => [prWith(OBSERVED_HEAD, OBSERVED_BASE)] as never,
    getRepo: async () => ({ default_branch: "main" }) as never,
    getCollaboratorPermission: async () => ({ permission: "write" }) as never,
    createIssueComment: async (_o: string, _r: string, _i: number, body: string) => {
      comments.push({ body });
      return makeComment({ body });
    },
    updateIssueComment: async (_o: string, _r: string, id: number, body: string) => makeComment({ id, body }),
    findStickyIssueComment: async () => undefined,
  });
  return Object.assign(fake, { comments });
}

describePg("merge-default recovery against real postgres", () => {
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
      `TRUNCATE review_jobs, follow_up_wake_causes, issue_skip_latches, jumi_run_usage RESTART IDENTITY`
    );
    await sql.unsafe(`TRUNCATE role_gates`);
    await store.migrate();
  });

  test("marked candidate + clean proof clears on postgres", async () => {
    if (!pgDatabaseUrl) return;
    await store.setIssueSkipReason("kirmanak", "demo", 12, MERGE_DEFAULT_STUCK_TEXT);
    await store.skipLatches.put(
      { owner: "kirmanak", repo: "demo", issueNumber: 12 },
      {
        conflict: {
          prNumber: 19,
          round: 1,
          lastHeadSha: FAILED_HEAD,
          lastBaseSha: FAILED_BASE,
          updatedAt: new Date().toISOString(),
          mergeDefaultFailed: { prNumber: 19, headSha: FAILED_HEAD, baseSha: FAILED_BASE },
        },
      }
    );
    await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: OBSERVED_HEAD }));
    const logs: string[] = [];
    let conflict = 0;
    await processWorkerTick(
      store,
      makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
      workerApi() as never,
      "worker-1",
      {
        conflict: async () => {
          conflict++;
          return { status: "stuck" as const, reason: MERGE_DEFAULT_STUCK_TEXT };
        },
        mergeDefaultRecoveryProbe: async () => ({ clean: true, via: "contained" }),
      } as never,
      (m) => logs.push(m)
    );
    expect(conflict).toBe(0);
    expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBeNull();
    expect(logs.some((l) => l.includes("merge-default recovery cleared"))).toBe(true);
  });

  test("fenced clear rejects a re-leased token on postgres", async () => {
    if (!pgDatabaseUrl) return;
    await store.setIssueSkipReason("kirmanak", "demo", 12, MERGE_DEFAULT_STUCK_TEXT);
    await store.skipLatches.put(
      { owner: "kirmanak", repo: "demo", issueNumber: 12 },
      {
        conflict: {
          prNumber: 19,
          round: 1,
          lastHeadSha: FAILED_HEAD,
          lastBaseSha: FAILED_BASE,
          updatedAt: new Date().toISOString(),
          mergeDefaultFailed: { prNumber: 19, headSha: FAILED_HEAD, baseSha: FAILED_BASE },
        },
      }
    );
    await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: OBSERVED_HEAD }));
    const leased = await store.lease("worker-1", 60_000, new Date(), ["conflict"]);
    expect(leased).toBeDefined();
    expect(
      await store.clearMergeDefaultStuckLatchIfUnchanged({
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 12,
        jobId: leased!.id,
        leasedBy: "worker-2",
        observedGeneration: 0,
        observedReason: MERGE_DEFAULT_STUCK_TEXT,
        marker: { prNumber: 19, headSha: FAILED_HEAD, baseSha: FAILED_BASE },
      })
    ).toBe(false);
    expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(MERGE_DEFAULT_STUCK_TEXT);
  });
});
