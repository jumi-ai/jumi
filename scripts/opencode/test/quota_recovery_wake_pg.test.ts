import { afterAll, beforeAll, beforeEach } from "bun:test";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { describeQuotaRecoveryScenarios } from "./harness/quota_recovery.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

describePg("quota recovery wakes waiting jobs (postgres store)", () => {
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
      `TRUNCATE review_jobs, runner_quota_readings, jumi_model_runs, jumi_quota_recovery_state RESTART IDENTITY`
    );
  });

  describeQuotaRecoveryScenarios("scenarios", async () => store, {
    setCarriedError: async (_store, rowId, error) => {
      await sql.unsafe(`UPDATE review_jobs SET error = $2 WHERE id = $1`, [rowId, error]);
    },
  });
});
