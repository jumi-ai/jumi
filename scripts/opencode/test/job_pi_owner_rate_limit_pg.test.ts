import { afterAll, beforeAll, beforeEach, test } from "bun:test";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import {
  cancellationRacingRequeueStillWins,
  cancellationWinsOnRateLimit,
  exhaustionSavesTerminalRateLimitError,
  failedDeferLeavesLeaseRecovery,
  finalRetryOwnerLimitKeepsSafeSkip,
  plain403StillDenies,
  primaryRepoLimitDefersAndDueReviewRuns,
  requiredOwnerMissingStillDenies,
  secondaryContentsLimitDefersWithHealthyAlias,
} from "./harness/pi_owner_rate_limit.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

describePg("github pi owner rate-limit waits against real postgres", () => {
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

  test("primary 403 at owner repo detail defers, preserves the wait and runs when due", async () => {
    await primaryRepoLimitDefersAndDueReviewRuns(store);
  });

  test("secondary 429 at owner Contents stops before the healthy alias and defers", async () => {
    await secondaryContentsLimitDefersWithHealthyAlias(store);
  });

  test("cancellation during a rate-limited owner read wins over defer", async () => {
    await cancellationWinsOnRateLimit(store);
  });

  test("a cancel landing before requeue still wins over the rate-limit defer", async () => {
    await cancellationRacingRequeueStillWins(store);
  });

  test("a final-retry owner rate limit keeps the safe owner-denial skip", async () => {
    await finalRetryOwnerLimitKeepsSafeSkip(store);
  });

  test("exhaustion saves the terminal rate-limit error on the same row", async () => {
    await exhaustionSavesTerminalRateLimitError(store);
  });

  test("a refused defer leaves the row for normal lease recovery", async () => {
    await failedDeferLeavesLeaseRecovery(store);
  });

  test("a plain 403 owner denial still skips with a failure status", async () => {
    await plain403StillDenies(store);
  });

  test("a missing required owner still skips with a failure status", async () => {
    await requiredOwnerMissingStillDenies(store);
  });
});
