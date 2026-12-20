import { afterAll, beforeAll, beforeEach, test } from "bun:test";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import {
  followUpPrReadDueMovedHeadSkips,
  followUpPrReadExhaustsByTime,
  followUpPrReadReclaimedMalformedThenMovedSkips,
  followUpPrReadSeed503DefersThenRecovers,
  githubPrReadLostAckReconcilesQueued,
  githubPrReadRefusedRequeueRecoversThroughLease,
  githubPrReadUnreadableReconcileStops,
  reviewPrRead503DefersThenRecovers,
  reviewPrReadCancellationWins,
  reviewPrReadDueClosedSkipsWithoutInference,
  reviewPrReadDueMissingHeadFailsOrdinarily,
  reviewPrReadExhaustsAtCountEight,
  reviewPrReadExhaustsAtTwentyMinutes,
  reviewPrReadNonQualifyingNoWait,
  reviewPrReadRetryAfterRaisesFloor,
} from "./harness/pi_visibility_retry.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

describePg("github pi PR-read waits against real postgres", () => {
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
      `TRUNCATE review_jobs, follow_up_wake_causes, issue_skip_latches, jumi_run_usage, router_sits RESTART IDENTITY`
    );
    await sql.unsafe(`TRUNCATE role_gates`);
    await store.migrate();
  });

  test("review 503 defers on the infra ladder and recovers without a webhook", async () => {
    await reviewPrRead503DefersThenRecovers(store);
  });

  test("valid Retry-After raises the floor", async () => {
    await reviewPrReadRetryAfterRaisesFloor(store, 30_000, 30_000);
  });

  test("oversized Retry-After caps at 60 seconds", async () => {
    await reviewPrReadRetryAfterRaisesFloor(store, 600_000, 60_000);
  });

  test("review exhausts at count eight with the exact reason", async () => {
    await reviewPrReadExhaustsAtCountEight(store);
  });

  test("review exhausts at twenty minutes", async () => {
    await reviewPrReadExhaustsAtTwentyMinutes(store);
  });

  test("follow-up seed 503 defers, preserves pending wakes, then recovers", async () => {
    await followUpPrReadSeed503DefersThenRecovers(store);
  });

  test("follow-up exhausts by time into the exact failed reason", async () => {
    await followUpPrReadExhaustsByTime(store);
  });

  for (const variant of ["404", "403", "429", "plain-text-503"] as const) {
    test(`non-qualifying ${variant} takes no pr-read wait`, async () => {
      await reviewPrReadNonQualifyingNoWait(store, variant);
    });
  }

  test("cancellation wins over a qualifying failure", async () => {
    await reviewPrReadCancellationWins(store);
  });

  test("due closed review skips without inference", async () => {
    await reviewPrReadDueClosedSkipsWithoutInference(store);
  });

  test("due moved follow-up skips without inference", async () => {
    await followUpPrReadDueMovedHeadSkips(store);
  });

  test("reclaimed follow-up repeats fresh checks: malformed fails, moved skips", async () => {
    await followUpPrReadReclaimedMalformedThenMovedSkips(store);
  });

  test("due missing head fails ordinarily without a wait", async () => {
    await reviewPrReadDueMissingHeadFailsOrdinarily(store);
  });

  test("refused requeue recovers through lease expiry", async () => {
    await githubPrReadRefusedRequeueRecoversThroughLease(store);
  });

  test("lost acknowledgement reconciles the queued write once", async () => {
    await githubPrReadLostAckReconcilesQueued(store);
  });

  test("unreadable reconciliation stops without claiming an outcome", async () => {
    await githubPrReadUnreadableReconcileStops(store);
  });
});
