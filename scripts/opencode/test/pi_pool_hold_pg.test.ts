import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { PI_CREDIT_POOL_HOLD_DEFAULT_MS } from "../src/pi_pool_hold.ts";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

// Record-hold refresh parity against the real ledger: the expired-row
// refresh must return the newly written effective row (jumi#1412). Skipped
// when JUMI_TEST_DATABASE_URL is unset so `bun test` stays green without
// Docker.
describePg("pi pool holds against real postgres", () => {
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
    await sql.unsafe(`TRUNCATE pi_pool_holds`);
  });

  test("recordHold is idempotent during a hold and returns the fresh row after expiry", async () => {
    const t0 = Date.UTC(2026, 6, 1);
    const first = await store.piPoolHolds.recordHold("pool-a", t0);
    expect(first).toEqual({
      pool: "pool-a",
      untilMs: t0 + PI_CREDIT_POOL_HOLD_DEFAULT_MS,
      firstRejectedAtMs: t0,
    });

    const during = await store.piPoolHolds.recordHold("pool-a", t0 + 60_000);
    expect(during.untilMs).toBe(first.untilMs);
    expect(during.firstRejectedAtMs).toBe(first.firstRejectedAtMs);
    expect(await store.piPoolHolds.getHold("pool-a", first.untilMs)).toBeUndefined();
    expect((await store.piPoolHolds.getHold("pool-a", t0))?.untilMs).toBe(first.untilMs);

    const refreshed = await store.piPoolHolds.recordHold("pool-a", first.untilMs);
    expect(refreshed.untilMs).toBe(first.untilMs + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
    expect(refreshed.firstRejectedAtMs).toBe(first.untilMs);
    expect((await store.piPoolHolds.getHold("pool-a", first.untilMs))?.untilMs).toBe(refreshed.untilMs);

    const other = await store.piPoolHolds.recordHold("pool-b", t0 + 60_000);
    expect((await store.piPoolHolds.listHolds(t0 + 60_000)).map((hold) => hold.pool)).toEqual(["pool-a", "pool-b"]);
    expect(other.untilMs).toBe(t0 + 60_000 + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
  });
});
