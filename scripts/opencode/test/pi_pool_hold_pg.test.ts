import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { encodeCiPendingWait } from "../src/ci.ts";
import {
  encodePiCreditDeferMarker,
  PI_CREDIT_POOL_HOLD_DEFAULT_MS,
  parsePiCreditDeferMarker,
} from "../src/pi_pool_hold.ts";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { makeIssueJob, makeJob } from "./fixtures.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

// Real-ledger parity for credit holds and the deferred-row queue paths:
// record-hold refresh, the generation/ownership fence on `requeueInfra`,
// and the enqueue guard that must not re-arm a queued `credit-defer:` row
// (jumi#1412). Skipped when JUMI_TEST_DATABASE_URL is unset so `bun test`
// stays green without Docker.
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
    await sql.unsafe(
      `TRUNCATE pi_pool_holds, review_jobs, follow_up_wake_causes, issue_skip_latches, jumi_run_usage RESTART IDENTITY`
    );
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

  test("requeueInfra fences credit deferrals by lease ownership and payload generation and writes the due time", async () => {
    const t0 = Date.UTC(2026, 6, 1);
    const backoffMs = 2 * 60 * 60 * 1000;
    const due = t0 + backoffMs;
    await sql.unsafe(
      `INSERT INTO issue_skip_latches (owner, repo, issue_number, generation) VALUES ('kirmanak', 'demo', 12, 1)`
    );
    expect((await store.enqueueIssue(makeIssueJob({ delivery: "credit-pg-1" }))).queued).toBe(true);
    const leased = await store.lease("worker-1", 60_000, new Date(t0), ["implement"]);
    expect(leased).toBeDefined();
    expect(leased!.payload?.generation).toBe(1);
    const marker = encodePiCreditDeferMarker({ untilMs: due, pool: "pool-a" });

    expect(
      await store.requeueInfra(leased!.id, "worker-other", backoffMs, marker, new Date(t0), null, undefined, {
        generation: 1,
      })
    ).toBe(false);
    expect(
      await store.requeueInfra(leased!.id, "worker-1", backoffMs, marker, new Date(t0), null, undefined, {
        generation: 0,
      })
    ).toBe(false);
    const untouched = await store.get(leased!.id);
    expect(untouched?.state).toBe("leased");
    expect(untouched?.leasedBy).toBe("worker-1");
    expect(untouched?.error).toBeNull();

    expect(
      await store.requeueInfra(leased!.id, "worker-1", backoffMs, marker, new Date(t0), null, undefined, {
        generation: 1,
      })
    ).toBe(true);
    const queued = await store.get(leased!.id);
    expect(queued?.state).toBe("queued");
    expect(queued?.leasedBy).toBeNull();
    expect(queued?.leasedUntil).toBe(due);
    expect(queued?.error).toBe(marker);
    expect(parsePiCreditDeferMarker(queued?.error)).toMatchObject({ pool: "pool-a", untilMs: due });

    // The queue does not hand the deferred row out before its due time.
    expect(await store.lease("worker-2", 60_000, new Date(due - 1), ["implement"])).toBeUndefined();
    const reclaimed = await store.lease("worker-2", 60_000, new Date(due), ["implement"]);
    expect(reclaimed?.id).toBe(leased!.id);
  });

  test("a duplicate enqueue after a credit deferral keeps the marker and due time", async () => {
    const t0 = Date.UTC(2026, 6, 1);
    const backoffMs = 6 * 60 * 60 * 1000;
    const due = t0 + backoffMs;
    expect((await store.enqueue(makeJob({ headSha: "credit-head", delivery: "credit-d1" }))).queued).toBe(true);
    const leased = await store.lease("engine-1", 60_000, new Date(t0), ["review"]);
    expect(leased).toBeDefined();
    const marker = encodePiCreditDeferMarker({ untilMs: due, pool: "pool-a" });
    expect(
      await store.requeueInfra(leased!.id, "engine-1", backoffMs, marker, new Date(t0), null, undefined, {
        generation: 0,
      })
    ).toBe(true);

    // A pending-CI wait refresh for the same key must not overwrite the
    // credit hold's marker or pull its due time forward.
    const refreshed = await store.enqueue(
      makeJob({ headSha: "credit-head", action: "synchronize", delivery: "credit-d2" }),
      { waitUntilMs: t0 + 60_000, waitMarker: encodeCiPendingWait(t0), nowMs: t0 + 1_000 }
    );
    expect(refreshed.queued).toBe(false);
    const afterWait = await store.get(leased!.id);
    expect(afterWait?.state).toBe("queued");
    expect(afterWait?.error).toBe(marker);
    expect(afterWait?.leasedUntil).toBe(due);

    // A plain duplicate wake likewise leaves the deferred row untouched.
    const woken = await store.enqueue(
      makeJob({ headSha: "credit-head", action: "synchronize", delivery: "credit-d3" }),
      {
        nowMs: t0 + 2_000,
      }
    );
    expect(woken.queued).toBe(false);
    const afterWake = await store.get(leased!.id);
    expect(afterWake?.state).toBe("queued");
    expect(afterWake?.error).toBe(marker);
    expect(afterWake?.leasedUntil).toBe(due);
  });
});
