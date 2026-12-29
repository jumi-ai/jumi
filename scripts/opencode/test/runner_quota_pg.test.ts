import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { encodeLimitWaitMarker, MAX_MODEL_RUNS_PER_24H_ENV } from "../src/model_run_limit.ts";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import {
  MAX_QUOTA_PERCENT_5H_ENV,
  MAX_QUOTA_PERCENT_WEEKLY_ENV,
  type QuotaReading,
  quotaLimitNames,
} from "../src/subscription_quota.ts";
import { makeJob } from "./fixtures.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const DAY = 24 * 60 * 60 * 1000;
const T0 = 1_800_000_000_000;

// Skipped without JUMI_TEST_DATABASE_URL so `bun test` stays green.
describePg("runner subscription quota ledger against real postgres", () => {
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
    await sql.unsafe(`TRUNCATE review_jobs, runner_quota_readings RESTART IDENTITY`);
  });

  async function jobIdForKey(key: string): Promise<number> {
    const rows = (await sql.unsafe(`SELECT id FROM review_jobs WHERE job_key = $1`, [key])) as Array<{
      id: unknown;
    }>;
    const id = Number(rows[0]?.id);
    if (!Number.isFinite(id) || id <= 0) throw new Error(`no review_jobs row for ${key}`);
    return id;
  }

  async function parkWait(input: {
    delivery: string;
    prNumber: number;
    marker: string;
    dueAtMs: number;
  }): Promise<number> {
    const result = await store.enqueue(makeJob({ delivery: input.delivery, prNumber: input.prNumber }), {
      waitUntilMs: input.dueAtMs,
      waitMarker: input.marker,
    });
    expect(result.queued).toBe(true);
    return jobIdForKey(result.key);
  }

  test("newest reading wins and wake ends only the matching limit waits", async () => {
    const newer: QuotaReading = {
      account: "claude",
      window: "weekly",
      percent: 70,
      resetAtMs: T0 + 4 * DAY,
      observedAtMs: T0 + 5_000,
    };
    await store.recordRunnerQuotaReading(newer);
    expect(await store.listRunnerQuotaReadings()).toEqual([newer]);

    // An older observation, even at a higher percentage, never replaces the newer one.
    await store.recordRunnerQuotaReading({ ...newer, percent: 95, observedAtMs: T0 });
    expect(await store.listRunnerQuotaReadings()).toEqual([newer]);

    // A newer observation replaces it.
    const latest: QuotaReading = { ...newer, percent: 60, observedAtMs: T0 + 10_000 };
    await store.recordRunnerQuotaReading(latest);
    expect(await store.listRunnerQuotaReadings()).toEqual([latest]);

    // Another quota window is a separate row.
    const fiveHour: QuotaReading = {
      account: "claude",
      window: "5h",
      percent: 40,
      resetAtMs: T0 + 5 * 60 * 60 * 1000,
      observedAtMs: T0 + 10_000,
    };
    await store.recordRunnerQuotaReading(fiveHour);
    expect(await store.listRunnerQuotaReadings()).toEqual([fiveHour, latest]);

    const dueAtMs = T0 + 4 * DAY;
    const weeklyMarker = encodeLimitWaitMarker({
      limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
      dueAtMs,
      parkedAtMs: T0,
      carriedError: null,
    });
    const fiveHourMarker = encodeLimitWaitMarker({
      limitName: MAX_QUOTA_PERCENT_5H_ENV,
      dueAtMs: dueAtMs + 1_000,
      parkedAtMs: T0,
      carriedError: null,
    });
    const modelMarker = encodeLimitWaitMarker({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      dueAtMs: dueAtMs + 2_000,
      parkedAtMs: T0,
      carriedError: null,
    });
    const weeklyId = await parkWait({ delivery: "quota-wake-weekly", prNumber: 71, marker: weeklyMarker, dueAtMs });
    const fiveHourId = await parkWait({
      delivery: "quota-wake-5h",
      prNumber: 72,
      marker: fiveHourMarker,
      dueAtMs: dueAtMs + 1_000,
    });
    const modelId = await parkWait({
      delivery: "quota-wake-model",
      prNumber: 73,
      marker: modelMarker,
      dueAtMs: dueAtMs + 2_000,
    });

    // Waking the weekly limit frees only the weekly row; the 5h and model-run
    // limit waiters stay parked.
    const wakeAt = new Date(T0 + 5_000);
    expect(await store.wakeQuotaRestWaiters([MAX_QUOTA_PERCENT_WEEKLY_ENV], wakeAt)).toBe(1);
    // The release is stamped, not cleared, so due age counts from the wake (#1543).
    expect((await store.get(weeklyId))?.leasedUntil).toBe(wakeAt.getTime());
    expect((await store.get(fiveHourId))?.leasedUntil).toBe(dueAtMs + 1_000);
    expect((await store.get(modelId))?.leasedUntil).toBe(dueAtMs + 2_000);

    // Both quota limit parameters bind in the production clause: waking both
    // quota limits frees both quota waiters and still leaves the model-run
    // waiter alone.
    await sql.unsafe(`UPDATE review_jobs SET leased_until = $2::timestamptz WHERE id = $1`, [
      weeklyId,
      new Date(dueAtMs).toISOString(),
    ]);
    expect(await store.wakeQuotaRestWaiters(quotaLimitNames(), wakeAt)).toBe(2);
    expect((await store.get(weeklyId))?.leasedUntil).toBe(wakeAt.getTime());
    expect((await store.get(fiveHourId))?.leasedUntil).toBe(wakeAt.getTime());
    expect((await store.get(modelId))?.leasedUntil).toBe(dueAtMs + 2_000);
  });
});
