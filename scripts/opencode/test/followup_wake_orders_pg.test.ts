import { afterAll, beforeAll, expect, test } from "bun:test";
import { MemoryReviewJobStore, PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import {
  compareFollowUpWakeOrderOutcomes,
  enumerateFollowUpWakeOrders,
  runFollowUpWakeOrder,
} from "./harness/followup_wake_orders.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

describePg("follow-up wake handling under every event order (postgres)", () => {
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

  test("MemoryReviewJobStore and PgReviewJobStore satisfy every rule and agree for all 630 orders", async () => {
    const orders = enumerateFollowUpWakeOrders();
    expect(orders).toHaveLength(630);
    for (const order of orders) {
      await sql.unsafe(
        `TRUNCATE review_jobs, follow_up_wake_causes, issue_skip_latches, router_sits, jumi_job_reclaims, issue_handoffs, closed_pulls RESTART IDENTITY`
      );
      const memoryOutcome = await runFollowUpWakeOrder(new MemoryReviewJobStore(), "MemoryReviewJobStore", order);
      const pgOutcome = await runFollowUpWakeOrder(store, "PgReviewJobStore", order);
      compareFollowUpWakeOrderOutcomes(order, "MemoryReviewJobStore", memoryOutcome, "PgReviewJobStore", pgOutcome);
    }
  }, 120_000);
});
