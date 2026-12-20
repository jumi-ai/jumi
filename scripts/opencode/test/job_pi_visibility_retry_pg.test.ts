import { afterAll, beforeAll, beforeEach, test } from "bun:test";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import {
  ambiguousSettlementRecoversWithoutOverwrite,
  failedDeferralRecoversThroughLease,
  followUpDuplicateWakePreservesGeneration,
  followUpPreflightCancelLostAckRereadFailureRunsCleanupOnce,
  followUpPreflightCancelLostAckRunsCleanupOnce,
  followUpPreflightCancelRefusedAfterOtherWorkerSettlement,
  followUpPreflightCancelRunsWorkerCleanup,
  followUpPreflightCancelWinsOverExhaustion,
  followUpPreflightExhaustMarkPublishedLostAckRunsCleanupOnce,
  followUpPreflightExhaustMarkPublishedRefusedAfterOtherWorkerSettlement,
  followUpPreflightOtherWorkerCancelStopsWithoutCleanup,
  followUpRevalidationRequiresPickupAndSameRepo,
  followUpUnknownDefersAndPublicContinuation,
  reviewCancellationDuringRead,
  reviewDueCancellationStops,
  reviewNetworkFailureRetriesThenExhausts,
  reviewPlain403IsUnknownNotRateLimit,
  reviewPrimaryAndSecondaryLimitsUseRateLimitWait,
  reviewUnknownDefersThenPublicContinuation,
  visibilityExhaustPreservesPersistedReviewResult,
} from "./harness/pi_visibility_retry.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

describePg("github pi visibility waits against real postgres", () => {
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

  test("review unknown defers and public due continues once", async () => {
    await reviewUnknownDefersThenPublicContinuation(store);
  });

  test("review unknown ladder settles on the fourth failure", async () => {
    await reviewNetworkFailureRetriesThenExhausts(store);
  });

  test("plain 403 is an unknown visibility failure", async () => {
    await reviewPlain403IsUnknownNotRateLimit(store);
  });

  test("primary rate limit uses bounded wait accounting", async () => {
    await reviewPrimaryAndSecondaryLimitsUseRateLimitWait(store, "primary");
  });

  test("cancellation during the visibility read wins", async () => {
    await reviewCancellationDuringRead(store);
  });

  test("due lease cancellation stops before inference", async () => {
    await reviewDueCancellationStops(store);
  });

  test("follow-up unknown defers then continues when public", async () => {
    await followUpUnknownDefersAndPublicContinuation(store);
  });

  test("follow-up revalidation requires pickup", async () => {
    await followUpRevalidationRequiresPickupAndSameRepo(store, "not picked");
  });

  test("duplicate follow-up wake keeps the wait and generation", async () => {
    await followUpDuplicateWakePreservesGeneration(store);
  });

  test("failed deferral recovers through lease expiry", async () => {
    await failedDeferralRecoversThroughLease(store);
  });

  test("ambiguous settlement recovers without overwriting", async () => {
    await ambiguousSettlementRecoversWithoutOverwrite(store);
  });

  test("visibility exhaust preserves the persisted review result", async () => {
    await visibilityExhaustPreservesPersistedReviewResult(store);
  });

  test("preflight limit cancel on a due follow-up runs worker cleanup", async () => {
    await followUpPreflightCancelRunsWorkerCleanup(store, "primary");
  });

  test("preflight limit cancel wins over visibility exhaustion", async () => {
    await followUpPreflightCancelWinsOverExhaustion(store);
  });

  test("lost-ack cancel write on the preflight path runs cleanup once", async () => {
    await followUpPreflightCancelLostAckRunsCleanupOnce(store);
  });

  test("lost-ack cancel write with a failed settler reread runs cleanup once", async () => {
    await followUpPreflightCancelLostAckRereadFailureRunsCleanupOnce(store);
  });

  test("lost-ack exhaustion markPublished runs cleanup once", async () => {
    await followUpPreflightExhaustMarkPublishedLostAckRunsCleanupOnce(store);
  });

  test("other worker's preflight cancel settlement gets no cleanup from the stale worker", async () => {
    await followUpPreflightOtherWorkerCancelStopsWithoutCleanup(store);
  });

  test("refused cancel write after another actor's settlement runs no cleanup", async () => {
    await followUpPreflightCancelRefusedAfterOtherWorkerSettlement(store);
  });

  test("refused exhaustion publish after another actor's settlement runs no cleanup", async () => {
    await followUpPreflightExhaustMarkPublishedRefusedAfterOtherWorkerSettlement(store);
  });
});
