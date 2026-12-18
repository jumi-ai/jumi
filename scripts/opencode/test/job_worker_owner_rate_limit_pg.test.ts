import { afterAll, beforeAll, beforeEach, test } from "bun:test";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import {
  ambiguousDeferRereadConfirmsWait,
  cancellationWinsOnRateLimit,
  cleanMissingAliasFallbackRuns,
  exhaustionCancelRunsWorkerCleanup,
  exhaustionSettlesTerminalOnSameRow,
  lostLeaseWinsOnRateLimit,
  plain403KeepsCurrentBehavior,
  primaryRepoLimitDefersAndDueWorkerRuns,
  refusedDeferLeavesLeaseForRecovery,
  secondaryContentsLimitDefersWithHealthyAlias,
  uncertainCancelSettleExpiresLeaseForRecovery,
} from "./harness/worker_owner_rate_limit.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

describePg("github worker owner rate-limit waits against real postgres", () => {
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
      `TRUNCATE review_jobs, follow_up_wake_causes, router_sits, issue_skip_latches, role_gates, jumi_run_usage, strict_refresh_slots RESTART IDENTITY`
    );
    await store.migrate();
  });

  test("primary 403 at the owner repo detail defers the leased worker and runs when due", async () => {
    await primaryRepoLimitDefersAndDueWorkerRuns(store);
  });

  test("secondary 429 at Contents defers before the healthy alias", async () => {
    await secondaryContentsLimitDefersWithHealthyAlias(store);
  });

  test("a plain 403 owner lookup keeps today's non-defer behavior", async () => {
    await plain403KeepsCurrentBehavior(store);
  });

  test("cancellation during a rate-limited owner lookup wins over defer", async () => {
    await cancellationWinsOnRateLimit(store);
  });

  test("an uncertain cancel settle expires the lease for ordinary recovery", async () => {
    await uncertainCancelSettleExpiresLeaseForRecovery(store);
  });

  test("a lease lost during a rate-limited owner lookup wins over defer", async () => {
    await lostLeaseWinsOnRateLimit(store);
  });

  test("a refused defer leaves the lease for ordinary recovery", async () => {
    await refusedDeferLeavesLeaseForRecovery(store);
  });

  test("an ambiguous defer is decided by re-reading the landed wait", async () => {
    await ambiguousDeferRereadConfirmsWait(store);
  });

  test("repeated limits exhaust to the terminal rate-limit reason on the same row", async () => {
    await exhaustionSettlesTerminalOnSameRow(store);
  });

  test("cancellation on the exhaustion path runs the worker cancel cleanup", async () => {
    await exhaustionCancelRunsWorkerCleanup(store);
  });

  test("a clean 404 falls back to the alias owner repo and runs", async () => {
    await cleanMissingAliasFallbackRuns(store);
  });
});
