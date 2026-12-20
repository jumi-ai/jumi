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

  function asRows<T>(result: unknown): T[] {
    return Array.isArray(result) ? (result as T[]) : [];
  }

  function numMs(value: unknown): number | null {
    return value == null ? null : Number(value);
  }

  async function rawHold(pool: string) {
    const rows = asRows<{
      held_ms: unknown;
      cleared_ms: unknown;
      pre_ms: unknown;
      recovery_claim_id: unknown;
    }>(
      await sql.unsafe(
        `SELECT round(EXTRACT(EPOCH FROM held_until) * 1000)::bigint AS held_ms,
                round(EXTRACT(EPOCH FROM hold_cleared_at) * 1000)::bigint AS cleared_ms,
                round(EXTRACT(EPOCH FROM pre_recovery_held_until) * 1000)::bigint AS pre_ms,
                recovery_claim_id
         FROM pi_pool_holds WHERE pool_id = $1`,
        [pool]
      )
    );
    return rows[0];
  }

  // The pre-#1413 `recordHold` write, verbatim: old job pods still running
  // during a rolling rollout issue exactly this SQL against the table the
  // new code migrates.
  async function oldImageRecordHold(pool: string, nowMs: number, holdMs: number): Promise<number> {
    const nowIso = new Date(nowMs).toISOString();
    const untilIso = new Date(nowMs + holdMs).toISOString();
    const rows = asRows<{ pool_id: unknown; held_until: unknown }>(
      await sql.unsafe(
        `INSERT INTO pi_pool_holds (pool_id, held_until, first_rejected_at, updated_at)
         VALUES ($1, $2::timestamptz, $3::timestamptz, $3::timestamptz)
         ON CONFLICT (pool_id) DO UPDATE
         SET held_until = CASE
               WHEN pi_pool_holds.held_until <= $3::timestamptz THEN EXCLUDED.held_until
               ELSE pi_pool_holds.held_until
             END,
             first_rejected_at = CASE
               WHEN pi_pool_holds.held_until <= $3::timestamptz THEN EXCLUDED.first_rejected_at
               ELSE pi_pool_holds.first_rejected_at
             END,
             updated_at = CASE
               WHEN pi_pool_holds.held_until <= $3::timestamptz THEN EXCLUDED.updated_at
               ELSE pi_pool_holds.updated_at
             END
         RETURNING pool_id, held_until`,
        [pool, untilIso, nowIso]
      )
    );
    const held = rows[0]?.held_until;
    return held instanceof Date ? held.getTime() : Date.parse(String(held));
  }

  beforeEach(async () => {
    if (!pgDatabaseUrl) return;
    await sql.unsafe(
      `TRUNCATE pi_pool_holds, review_jobs, follow_up_wake_causes, issue_skip_latches, jumi_run_usage RESTART IDENTITY`
    );
  });

  test("recordInitialHold is idempotent during a hold and refuses renewal after expiry pending recovery", async () => {
    const t0 = Date.UTC(2026, 6, 1);
    const first = await store.piPoolHolds.recordInitialHold("pool-a", t0, 0);
    expect(first).toEqual({
      pool: "pool-a",
      untilMs: t0 + PI_CREDIT_POOL_HOLD_DEFAULT_MS,
      firstRejectedAtMs: t0,
      failedRecoveries: 0,
      generation: 1,
    });

    const during = await store.piPoolHolds.recordInitialHold("pool-a", t0 + 60_000, 0);
    expect(during?.untilMs).toBe(first?.untilMs);
    expect(during?.firstRejectedAtMs).toBe(first?.firstRejectedAtMs);
    expect(await store.piPoolHolds.getHold("pool-a", first!.untilMs)).toBeUndefined();
    expect((await store.piPoolHolds.getHold("pool-a", t0))?.untilMs).toBe(first?.untilMs);

    // After expiry the pool is pending recovery: an ordinary first-outage
    // report cannot renew it, only the recovery claimant moves the pool.
    expect(await store.piPoolHolds.recordInitialHold("pool-a", first!.untilMs, first!.generation)).toBeUndefined();
    expect((await store.piPoolHolds.getPoolState("pool-a"))?.heldUntilMs).toBe(first?.untilMs);

    const other = await store.piPoolHolds.recordInitialHold("pool-b", t0 + 60_000);
    expect((await store.piPoolHolds.getHold("pool-a", t0 + 60_000))?.untilMs).toBe(first?.untilMs);
    expect((await store.piPoolHolds.getHold("pool-b", t0 + 60_000))?.untilMs).toBe(other?.untilMs);
    expect(other?.untilMs).toBe(t0 + 60_000 + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
  });

  test("concurrent worker and reviewer claims at expiry produce exactly one recovery owner", async () => {
    const t0 = Date.UTC(2026, 6, 1);
    const holds = store.piPoolHolds;
    const initial = await holds.recordInitialHold("pool-a", t0, 0);
    expect(initial?.untilMs).toBe(t0 + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
    const expiry = initial!.untilMs;
    // A claim cannot be taken while the hold is still active.
    expect((await holds.claimRecovery("pool-a", { token: "early", nowMs: t0, untilMs: t0 + 60_000 })).claimed).toBe(
      false
    );

    const [worker, reviewer] = await Promise.all([
      holds.claimRecovery("pool-a", {
        token: "worker-claim",
        nowMs: expiry,
        untilMs: expiry + 60_000,
        owner: "job:1:worker-1",
      }),
      holds.claimRecovery("pool-a", {
        token: "reviewer-claim",
        nowMs: expiry,
        untilMs: expiry + 60_000,
        owner: "job:2:engine-1",
      }),
    ]);
    expect([worker.claimed, reviewer.claimed].filter(Boolean)).toHaveLength(1);
    const winnerToken = worker.claimed ? "worker-claim" : "reviewer-claim";
    const loserToken = worker.claimed ? "reviewer-claim" : "worker-claim";
    expect(await holds.heartbeatRecovery("pool-a", loserToken, expiry, expiry + 120_000)).toBe(false);
    expect(await holds.heartbeatRecovery("pool-a", winnerToken, expiry, expiry + 120_000)).toBe(true);

    const failedAt = expiry + 5_000;
    const failed = await holds.settleRecoveryFailure("pool-a", winnerToken, initial!.generation, failedAt);
    expect(failed?.failedRecoveries).toBe(1);
    expect(failed?.untilMs).toBe(failedAt + 12 * 60 * 60 * 1000);
    // The loser's late result cannot clear or re-advance the settled pool.
    expect(await holds.settleRecoverySuccess("pool-a", loserToken, initial!.generation, failedAt)).toBeUndefined();
    const state = await holds.getPoolState("pool-a");
    expect(state?.failedRecoveries).toBe(1);
    expect(state?.heldUntilMs).toBe(failed?.untilMs);
    expect(state?.recoveryClaimId).toBeUndefined();
  });

  test("late heartbeat and result from a displaced claimant cannot resurrect it after reclaim", async () => {
    const t0 = Date.UTC(2026, 6, 1);
    const holds = store.piPoolHolds;
    const initial = await holds.recordInitialHold("pool-a", t0, 0);
    const expiry = initial!.untilMs;
    const first = await holds.claimRecovery("pool-a", { token: "first", nowMs: expiry, untilMs: expiry + 10_000 });
    expect(first.claimed).toBe(true);
    // The first claimant's pod vanishes; its reservation lapses.
    const secondAt = expiry + 11_000;
    const second = await holds.claimRecovery("pool-a", {
      token: "second",
      nowMs: secondAt,
      untilMs: secondAt + 60_000,
    });
    expect(second.claimed).toBe(true);

    expect(await holds.heartbeatRecovery("pool-a", "first", secondAt, secondAt + 60_000)).toBe(false);
    expect(await holds.heartbeatRecovery("pool-a", "second", secondAt, secondAt + 120_000)).toBe(true);
    expect(await holds.settleRecoveryFailure("pool-a", "first", initial!.generation, secondAt)).toBeUndefined();
    expect(await holds.settleRecoverySuccess("pool-a", "first", initial!.generation, secondAt)).toBeUndefined();
    let state = await holds.getPoolState("pool-a");
    expect(state?.failedRecoveries).toBe(0);
    expect(state?.heldUntilMs).toBe(expiry);
    expect(state?.recoveryClaimId).toBe("second");

    const cleared = await holds.settleRecoverySuccess("pool-a", "second", initial!.generation, secondAt + 1_000);
    expect(cleared?.heldUntilMs).toBeNull();
    expect(cleared?.failedRecoveries).toBe(0);
    expect(cleared?.generation).toBe(initial!.generation + 1);
    state = await holds.getPoolState("pool-a");
    expect(state?.recoveryClaimId).toBeUndefined();
    // No claim exists on a cleared pool, and the displaced result stays dead.
    expect(
      (await holds.claimRecovery("pool-a", { token: "third", nowMs: secondAt, untilMs: secondAt + 60_000 })).claimed
    ).toBe(false);
    expect(await holds.settleRecoveryFailure("pool-a", "first", initial!.generation, secondAt)).toBeUndefined();
  });

  test("overlapping initial reports settle once and a stale generation cannot reopen a recovered pool", async () => {
    const t0 = Date.UTC(2026, 6, 1);
    const holds = store.piPoolHolds;
    const [a, b] = await Promise.all([
      holds.recordInitialHold("pool-a", t0, 0),
      holds.recordInitialHold("pool-a", t0 + 1_000, 0),
    ]);
    // Either concurrent insert may commit first; both reports must settle
    // on that one deadline, whichever starter's clock set it.
    expect(a?.untilMs).toBeDefined();
    expect([t0 + PI_CREDIT_POOL_HOLD_DEFAULT_MS, t0 + 1_000 + PI_CREDIT_POOL_HOLD_DEFAULT_MS]).toContain(a!.untilMs);
    expect(b?.untilMs).toBe(a?.untilMs);
    expect(b?.generation).toBe(a?.generation);
    expect((await holds.getPoolState("pool-a"))?.generation).toBe(1);

    const expiry = a!.untilMs;
    const claim = await holds.claimRecovery("pool-a", { token: "recovery", nowMs: expiry, untilMs: expiry + 60_000 });
    expect(claim.claimed).toBe(true);
    const cleared = await holds.settleRecoverySuccess("pool-a", "recovery", claim.state!.generation, expiry);
    expect(cleared?.heldUntilMs).toBeNull();

    // A request that started before the outage reports its rejection now:
    // generation 0 is stale, so the recovered pool stays open.
    expect(await holds.recordInitialHold("pool-a", expiry + 1_000, 0)).toBeUndefined();
    expect((await holds.getPoolState("pool-a"))?.heldUntilMs).toBeNull();
    const reopened = await holds.recordInitialHold("pool-a", expiry + 2_000, cleared!.generation);
    expect(reopened?.untilMs).toBe(expiry + 2_000 + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
    expect(reopened?.failedRecoveries).toBe(0);
  });

  test("stored held_until stays meaningful to old-image pods across claims, release, and clear", async () => {
    const t0 = Date.UTC(2026, 6, 1);
    const holds = store.piPoolHolds;
    const initial = await holds.recordInitialHold("pool-a", t0, 0);
    const expiry = initial!.untilMs;

    const claim = await holds.claimRecovery("pool-a", {
      token: "claim-a",
      nowMs: expiry,
      untilMs: expiry + 60_000,
    });
    expect(claim.claimed).toBe(true);
    // While the claim is live the stored column mirrors its deadline (the
    // authoritative expired deadline is kept aside), so old readers that
    // only filter on `held_until > now` skip the pool.
    let raw = await rawHold("pool-a");
    expect(numMs(raw?.held_ms)).toBe(expiry + 60_000);
    expect(numMs(raw?.pre_ms)).toBe(expiry);
    expect(String(raw?.recovery_claim_id)).toBe("claim-a");
    // An old-image recordHold during the claim cannot overwrite it.
    expect(await oldImageRecordHold("pool-a", expiry + 1_000, PI_CREDIT_POOL_HOLD_DEFAULT_MS)).toBe(expiry + 60_000);
    raw = await rawHold("pool-a");
    expect(String(raw?.recovery_claim_id)).toBe("claim-a");
    // Heartbeat moves the mirrored deadline too.
    expect(await holds.heartbeatRecovery("pool-a", "claim-a", expiry + 1_000, expiry + 120_000)).toBe(true);
    expect(numMs((await rawHold("pool-a"))?.held_ms)).toBe(expiry + 120_000);

    // Ambiguous release restores the expired deadline in the stored column.
    expect(await holds.releaseRecovery("pool-a", "claim-a")).toBe(true);
    raw = await rawHold("pool-a");
    expect(numMs(raw?.held_ms)).toBe(expiry);
    expect(numMs(raw?.pre_ms)).toBeNull();
    expect(raw?.recovery_claim_id).toBeNull();
    expect((await holds.getPoolState("pool-a"))?.heldUntilMs).toBe(expiry);

    const reclaim = await holds.claimRecovery("pool-a", {
      token: "claim-b",
      nowMs: expiry + 2_000,
      untilMs: expiry + 62_000,
    });
    expect(reclaim.claimed).toBe(true);
    const cleared = await holds.settleRecoverySuccess("pool-a", "claim-b", reclaim.state!.generation, expiry + 2_000);
    expect(cleared?.heldUntilMs).toBeNull();
    expect(cleared?.cleared).toBe(true);
    // A cleared pool keeps a real (past) stored deadline plus the clear
    // marker instead of NULL, so the old recordHold CASE can refresh it.
    raw = await rawHold("pool-a");
    expect(numMs(raw?.held_ms)).toBe(expiry);
    expect(numMs(raw?.cleared_ms)).toBe(expiry + 2_000);
    const oldUntil = expiry + 3_000 + PI_CREDIT_POOL_HOLD_DEFAULT_MS;
    expect(await oldImageRecordHold("pool-a", expiry + 3_000, PI_CREDIT_POOL_HOLD_DEFAULT_MS)).toBe(oldUntil);
    // The old-image hold supersedes the clear for new readers too.
    const superseded = await holds.getPoolState("pool-a");
    expect(superseded?.heldUntilMs).toBe(oldUntil);
    expect(superseded?.cleared).toBeUndefined();
    expect((await holds.getHold("pool-a", expiry + 3_000))?.untilMs).toBe(oldUntil);
    expect(
      (await holds.claimRecovery("pool-a", { token: "early", nowMs: expiry + 3_000, untilMs: expiry + 63_000 })).claimed
    ).toBe(false);
    // Once that hold expires the pool is an ordinary expired hold again:
    // one claimant may recover it and a confirmed failure advances once.
    const lateClaim = await holds.claimRecovery("pool-a", {
      token: "claim-c",
      nowMs: oldUntil,
      untilMs: oldUntil + 60_000,
    });
    expect(lateClaim.claimed).toBe(true);
    const failed = await holds.settleRecoveryFailure("pool-a", "claim-c", lateClaim.state!.generation, oldUntil);
    expect(failed?.failedRecoveries).toBe(1);
    expect(failed?.untilMs).toBe(oldUntil + 12 * 60 * 60 * 1000);
  });

  test("migrate backfills a legacy nullable cleared row to a past held_until with a clear marker", async () => {
    const t0 = Date.UTC(2026, 6, 1);
    const expiry = t0 + PI_CREDIT_POOL_HOLD_DEFAULT_MS;
    await sql.unsafe(`ALTER TABLE pi_pool_holds ALTER COLUMN held_until DROP NOT NULL`);
    await sql.unsafe(
      `INSERT INTO pi_pool_holds (pool_id, held_until, first_rejected_at, failed_recoveries, generation, updated_at)
       VALUES ('pool-a', NULL, $1::timestamptz, 0, 2, $2::timestamptz)`,
      [new Date(t0).toISOString(), new Date(expiry + 1_000).toISOString()]
    );
    await store.migrate();
    const raw = await rawHold("pool-a");
    expect(numMs(raw?.held_ms)).toBe(t0);
    expect(numMs(raw?.cleared_ms)).toBe(expiry + 1_000);
    const state = await store.piPoolHolds.getPoolState("pool-a");
    expect(state?.heldUntilMs).toBeNull();
    expect(state?.cleared).toBe(true);
    expect(state?.generation).toBe(2);
    const reopened = await store.piPoolHolds.recordInitialHold("pool-a", expiry + 2_000, 2);
    expect(reopened?.untilMs).toBe(expiry + 2_000 + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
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

  test("migrate unwraps a legacy jsonb string-scalar payload so the generation fence sees it", async () => {
    const t0 = Date.UTC(2026, 6, 1);
    const backoffMs = 6 * 60 * 60 * 1000;
    const due = t0 + backoffMs;
    const legacyObject = JSON.stringify({
      issueNumber: 12,
      title: "Fix the thing",
      body: "Please implement this.",
      htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/12",
      issueUpdatedAt: "2026-05-23T00:00:00Z",
      defaultBranch: "main",
      cloneUrl: "https://gitea.kirmanak.stream/kirmanak/demo.git",
      action: "assigned",
      generation: 1,
    });
    // Pre-#1412 enqueue bound `JSON.stringify(payload)` to `::jsonb`, so Bun
    // stored a jsonb string scalar (`"{...}"`): `parsePayload` still reads
    // generation 1 in JS while SQL `payload->>'generation'` is NULL until
    // `migrate()` repairs it. The non-object scalars prove the cast guard
    // does not abort the migration transaction.
    await sql.unsafe(
      `INSERT INTO review_jobs (
         job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state, attempt
       ) VALUES
         ('implement:kirmanak/demo#12', 'implement', 'kirmanak', 'demo', 0, '', 12, to_jsonb($1::text), 'credit-legacy-object', 'queued', 0),
         ('follow-up:kirmanak/demo#12', 'follow-up', 'kirmanak', 'demo', 0, '', 12, to_jsonb($2::text), 'credit-legacy-text', 'queued', 0),
         ('conflict:kirmanak/demo#12', 'conflict', 'kirmanak', 'demo', 0, '', 12, '42'::jsonb, 'credit-legacy-number', 'queued', 0)`,
      [legacyObject, "not json at all"]
    );
    const payloadTypes = async () =>
      asRows<{ type: unknown; generation: unknown }>(
        await sql.unsafe(
          `SELECT jsonb_typeof(payload) AS type, payload->>'generation' AS generation FROM review_jobs ORDER BY id`
        )
      );
    expect((await payloadTypes()).map((row) => String(row.type))).toEqual(["string", "string", "number"]);

    await store.migrate();

    const repaired = await payloadTypes();
    expect(repaired.map((row) => String(row.type))).toEqual(["object", "string", "number"]);
    expect(String(repaired[0]?.generation)).toBe("1");

    const leased = await store.lease("worker-1", 60_000, new Date(t0), ["implement"]);
    expect(leased).toBeDefined();
    expect(leased!.payload?.generation).toBe(1);
    const marker = encodePiCreditDeferMarker({ untilMs: due, pool: "pool-a" });
    expect(
      await store.requeueInfra(leased!.id, "worker-1", backoffMs, marker, new Date(t0), null, undefined, {
        generation: 0,
      })
    ).toBe(false);
    expect(
      await store.requeueInfra(leased!.id, "worker-1", backoffMs, marker, new Date(t0), null, undefined, {
        generation: 1,
      })
    ).toBe(true);
    const queued = await store.get(leased!.id);
    expect(queued?.state).toBe("queued");
    expect(queued?.leasedUntil).toBe(due);
    expect(queued?.error).toBe(marker);
    expect(parsePiCreditDeferMarker(queued?.error)).toMatchObject({ pool: "pool-a", untilMs: due });
  });

  test("the generation fence reads a scalar payload written after migrate (old-image job pod)", async () => {
    const t0 = Date.UTC(2026, 6, 1);
    const backoffMs = 6 * 60 * 60 * 1000;
    const due = t0 + backoffMs;
    const oldImageScalar = JSON.stringify({
      issueNumber: 12,
      title: "Fix the thing",
      body: "Please implement this.",
      htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/12",
      issueUpdatedAt: "2026-05-23T00:00:00Z",
      defaultBranch: "main",
      cloneUrl: "https://gitea.kirmanak.stream/kirmanak/demo.git",
      action: "assigned",
      generation: 1,
    });
    // An old-image job pod can still write a jsonb string scalar after the
    // router's one-time migrate() unwrap already ran: no second migrate here.
    await sql.unsafe(
      `INSERT INTO review_jobs (
         job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state, attempt
       ) VALUES
         ('implement:kirmanak/demo#12', 'implement', 'kirmanak', 'demo', 0, '', 12, to_jsonb($1::text), 'credit-post-migrate-scalar', 'queued', 0)`,
      [oldImageScalar]
    );
    const leased = await store.lease("worker-1", 60_000, new Date(t0), ["implement"]);
    expect(leased).toBeDefined();
    expect(leased!.payload?.generation).toBe(1);
    const marker = encodePiCreditDeferMarker({ untilMs: due, pool: "pool-a" });
    expect(
      await store.requeueInfra(leased!.id, "worker-1", backoffMs, marker, new Date(t0), null, undefined, {
        generation: 0,
      })
    ).toBe(false);
    expect(
      await store.requeueInfra(leased!.id, "worker-1", backoffMs, marker, new Date(t0), null, undefined, {
        generation: 1,
      })
    ).toBe(true);
    const queued = await store.get(leased!.id);
    expect(queued?.state).toBe("queued");
    expect(queued?.leasedUntil).toBe(due);
    expect(queued?.error).toBe(marker);
    expect(parsePiCreditDeferMarker(queued?.error)).toMatchObject({ pool: "pool-a", untilMs: due });

    const excluded = await store.peekRunnable(["implement"], 10, new Date(due), [
      { id: leased!.id, attempt: queued!.attempt, generation: 1 },
    ]);
    expect(excluded.some((row) => row.id === leased!.id)).toBe(false);
    const included = await store.peekRunnable(["implement"], 10, new Date(due), [
      { id: leased!.id, attempt: queued!.attempt, generation: 0 },
    ]);
    expect(included.some((row) => row.id === leased!.id)).toBe(true);

    const reclaimed = await store.lease("worker-2", 60_000, new Date(due), ["implement"]);
    expect(reclaimed?.id).toBe(leased!.id);
    expect(reclaimed?.payload?.generation).toBe(1);
    expect(
      await store.forceExpireLease(
        leased!.id,
        { attempt: reclaimed!.attempt, leasedBy: "worker-2", generation: 0 },
        new Date(due)
      )
    ).toBe(false);
    expect(
      await store.forceExpireLease(
        leased!.id,
        { attempt: reclaimed!.attempt, leasedBy: "worker-2", generation: 1 },
        new Date(due)
      )
    ).toBe(true);

    await sql.unsafe(
      `INSERT INTO issue_skip_latches (owner, repo, issue_number, generation) VALUES ('kirmanak', 'demo', 99, 1)`
    );
    await sql.unsafe(
      `INSERT INTO review_jobs (
         job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state, attempt
       ) VALUES
         ('implement:kirmanak/demo#99', 'implement', 'kirmanak', 'demo', 0, '', 99, to_jsonb($1::text), 'credit-post-migrate-scalar-succeeded', 'succeeded', 0),
         ('implement:kirmanak/demo#99-old', 'implement', 'kirmanak', 'demo', 0, '', 99, to_jsonb($2::text), 'credit-post-migrate-scalar-old', 'succeeded', 0)`,
      [JSON.stringify({ issueNumber: 99, generation: 1 }), JSON.stringify({ issueNumber: 99, generation: 0 })]
    );
    expect(await store.countSucceeded("implement", "kirmanak", "demo", 99)).toBe(1);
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
