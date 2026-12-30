import { afterAll, beforeAll } from "bun:test";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { describeApiKeyCreditRefusalScenarios } from "./harness/api_key_credit_refusal.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

describePg("API-key credit refusal release (postgres store)", () => {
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

  describeApiKeyCreditRefusalScenarios(
    "scenarios",
    async () => {
      if (pgDatabaseUrl) {
        await sql.unsafe(
          `TRUNCATE review_jobs, runner_quota_readings, jumi_model_runs, jumi_quota_recovery_state RESTART IDENTITY`
        );
      }
      return store;
    },
    {
      listApiKeyRows: async () => {
        const rows = (await sql.unsafe(
          `SELECT cost_usd, cost_reported, session_id FROM jumi_model_runs
           WHERE api_key = TRUE ORDER BY id ASC`
        )) as Array<{ cost_usd: unknown; cost_reported: unknown; session_id: unknown }>;
        return rows.map((row) => ({
          costUsd: typeof row.cost_usd === "number" ? row.cost_usd : row.cost_usd == null ? null : Number(row.cost_usd),
          costReported: row.cost_reported === true,
          sessionId: typeof row.session_id === "string" ? row.session_id : null,
        }));
      },
    }
  );
});
