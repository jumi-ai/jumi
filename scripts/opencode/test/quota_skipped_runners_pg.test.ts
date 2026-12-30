import { afterAll, beforeAll } from "bun:test";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { describeQuotaSkippedRunnerScenarios } from "./harness/quota_skipped_runners.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

describePg("quota skipped-runner waits (postgres store)", () => {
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

  describeQuotaSkippedRunnerScenarios(
    "scenarios",
    async () => {
      if (pgDatabaseUrl) {
        await sql.unsafe(
          `TRUNCATE review_jobs, follow_up_wake_causes, issue_skip_latches, router_sits, role_gates,
             jumi_run_usage, runner_quota_readings, jumi_model_runs, jumi_quota_recovery_state,
             jumi_issue_work_places, jumi_issue_work_state, jumi_issue_work_deployment,
             runner_cooldowns, review_handover_pending, review_kicks, jumi_job_reclaims RESTART IDENTITY`
        );
      }
      return store;
    },
    {
      setCarriedError: async (_store, rowId, error) => {
        await sql.unsafe(`UPDATE review_jobs SET error = $2 WHERE id = $1`, [rowId, error]);
      },
    }
  );
});
