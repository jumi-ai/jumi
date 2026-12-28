import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

function epochMs(value: unknown): number | null {
  if (value == null) return null;
  if (value instanceof Date) return value.getTime();
  const parsed = typeof value === "string" ? Date.parse(value) : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function pushRowState(sql: SqlClient, prNumber: number) {
  const rows = (await sql.unsafe(
    `SELECT generation, expected_sha, retry_marker, lease_token, leased_until, next_attempt_at
     FROM push_confirm WHERE owner = 'o' AND repo = 'r' AND pr_number = $1`,
    [prNumber]
  )) as Array<Record<string, unknown>>;
  const row = rows[0]!;
  return {
    generation: Number(row.generation),
    expectedSha: String(row.expected_sha),
    retryMarker: row.retry_marker == null ? null : String(row.retry_marker),
    leaseToken: row.lease_token == null ? null : String(row.lease_token),
    leasedUntilMs: epochMs(row.leased_until),
    nextAttemptAtMs: epochMs(row.next_attempt_at),
  };
}

describePg("PgPushConfirmStore against real postgres", () => {
  let sql!: SqlClient;
  let store!: PgReviewJobStore;

  beforeAll(async () => {
    if (!pgDatabaseUrl) return;
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgReviewJobStore(sql);
    await sql.unsafe(`DROP TABLE IF EXISTS push_confirm_cause`);
    await sql.unsafe(`DROP TABLE IF EXISTS push_confirm`);
    await sql.unsafe(`DROP SEQUENCE IF EXISTS push_confirm_generation_seq`);
    await store.migrate();
  });

  afterAll(async () => {
    await (sql as SqlClient | undefined)?.close?.();
  });

  beforeEach(async () => {
    if (!pgDatabaseUrl) return;
    await sql.unsafe(`TRUNCATE push_confirm, push_confirm_cause`);
    await store.migrate();
  });

  test("migrate is idempotent and the schema check lists both tables", async () => {
    await store.migrate();
    await store.migrate();
    await store.assertSchema();
    const listed = (await sql.unsafe(
      `SELECT tablename AS name FROM pg_tables WHERE tablename LIKE 'push_confirm%'`
    )) as Array<{ name: unknown }>;
    expect(listed.map((row) => String(row.name)).sort()).toEqual(["push_confirm", "push_confirm_cause"]);
  });

  test("confirm deletes on matching head; mismatch keeps the row", async () => {
    const sub = store.pushConfirm;
    const a = await sub.request("o", "r", 7, "sha-a", "branch", "sha-a", 1_000);
    expect(a.status).toBe("created");
    expect(await sub.confirm("o", "r", 7, "sha-other")).toBe("mismatch");
    expect(await sub.confirm("o", "r", 7, "sha-a")).toBe("confirmed");
    expect(await sub.confirm("o", "r", 7, "sha-a")).toBe("unknown");
  });

  test("mismatch exhausts after the small budget and lists", async () => {
    const sub = store.pushConfirm;
    await sub.request("o", "r", 7, "sha-a", "branch", "sha-a", 1_000);
    let now = 1_000 + 180_000;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const claimed = await sub.claimDue(`tok-${attempt}`, 60_000, 10, now);
      expect(claimed.length).toBe(1);
      const status = await sub.fail("o", "r", 7, `tok-${attempt}`, claimed[0]!.generation, "mismatch", now);
      if (attempt < 4) expect(status).toBe("retry");
      else expect(status).toBe("exhausted");
      now += 2_000_000;
    }
    const exhausted = await sub.listExhausted(10);
    expect(exhausted.length).toBe(1);
    expect(exhausted[0]?.expectedSha).toBe("sha-a");
  });

  test("defer retries without spending the mismatch budget and a stated delay floors the retry past the cap", async () => {
    const sub = store.pushConfirm;
    await sub.request("o", "r", 7, "sha-a", "branch", "sha-a", 1_000);
    let now = 1_000 + 180_000;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const claimed = await sub.claimDue(`defer-${attempt}`, 60_000, 10, now);
      expect(claimed.length).toBe(1);
      expect(await sub.defer("o", "r", 7, `defer-${attempt}`, claimed[0]!.generation, "read failed", now)).toBe(
        "retry"
      );
      now += 2_000_000;
    }
    expect(await sub.listExhausted(10)).toEqual([]);
    // Six inconclusive failures in, the standard backoff is at its
    // 30-minute cap, so a stated 20-minute delay floors the retry without
    // shortening it: still not due at +20m, due at the cap.
    const claimed = (await sub.claimDue("tok-delay", 60_000, 10, now))[0]!;
    expect(await sub.defer("o", "r", 7, "tok-delay", claimed.generation, "limited", now, 20 * 60_000)).toBe("retry");
    expect(await sub.claimDue("peek", 60_000, 10, now + 20 * 60_000)).toEqual([]);
    expect(await sub.claimDue("peek-cap", 60_000, 10, now + 29 * 60_000)).toEqual([]);
    const cappedAt = now + 30 * 60_000;
    const capped = (await sub.claimDue("tok-cap", 60_000, 10, cappedAt))[0]!;
    // A stated delay beyond the cap (a rate-limit reset) is honoured past
    // it instead of being clamped to the cap.
    expect(await sub.defer("o", "r", 7, "tok-cap", capped.generation, "limited past cap", cappedAt, 40 * 60_000)).toBe(
      "retry"
    );
    expect(await sub.claimDue("peek-past", 60_000, 10, cappedAt + 39 * 60_000)).toEqual([]);
    expect((await sub.claimDue("tok-late", 60_000, 10, cappedAt + 40 * 60_000)).length).toBe(1);
  });

  test("new push bumps generation and resets budget; stale fail/defer/complete rearm the new row", async () => {
    const sub = store.pushConfirm;
    // One PR per stale operation: a rearmed holder's lease is cleared, so
    // the same stale token cannot rearm twice in one scenario.
    let pr = 17;
    for (const op of ["fail", "defer", "complete"] as const) {
      const a = await sub.request("o", "r", pr, "sha-a", "branch", `cause-a-${pr}`, 1_000);
      expect(a.status).toBe("created");
      const dueA = 1_000 + 180_000;
      const first = (await sub.claimDue(`tok-first-${pr}`, 60_000, 10, dueA)).find((row) => row.prNumber === pr)!;
      // Spend one mismatch so the bump below must prove the marker reset.
      expect(await sub.fail("o", "r", pr, `tok-first-${pr}`, first.generation, "mismatch", dueA)).toBe("retry");
      const heldAt = dueA + 60_000;
      const held = (await sub.claimDue(`tok-old-${pr}`, 120_000, 10, heldAt)).find((row) => row.prNumber === pr)!;
      expect(held.generation).toBe(a.generation);
      expect(held.retryMarker).not.toBeNull();
      const bumpedAt = heldAt + 10_000;
      const b = await sub.request("o", "r", pr, "sha-b", "branch", `cause-b-${pr}`, bumpedAt);
      expect(b.status).toBe("bumped");
      expect(b.generation).toBeGreaterThan(a.generation);
      const afterBump = await pushRowState(sql, pr);
      expect(afterBump.generation).toBe(b.generation);
      expect(afterBump.expectedSha).toBe("sha-b");
      expect(afterBump.retryMarker).toBeNull();
      expect(afterBump.nextAttemptAtMs).toBe(bumpedAt + 180_000);
      // The pre-bump holder is now stale: its terminal/reschedule calls
      // must rearm (clear lease, make sha-b due now), never settle,
      // exhaust, or reschedule the newer generation.
      const staleAt = bumpedAt + 10_000;
      const stale =
        op === "fail"
          ? await sub.fail("o", "r", pr, `tok-old-${pr}`, a.generation, "stale mismatch", staleAt)
          : op === "defer"
            ? await sub.defer("o", "r", pr, `tok-old-${pr}`, a.generation, "stale read failed", staleAt)
            : await sub.complete("o", "r", pr, `tok-old-${pr}`, a.generation, staleAt);
      expect(stale).toBe("rearmed");
      const rearmed = await pushRowState(sql, pr);
      expect(rearmed.generation).toBe(b.generation);
      expect(rearmed.expectedSha).toBe("sha-b");
      expect(rearmed.retryMarker).toBeNull();
      expect(rearmed.leaseToken).toBeNull();
      expect(rearmed.leasedUntilMs).toBeNull();
      expect(rearmed.nextAttemptAtMs).toBe(staleAt);
      expect(await sub.listExhausted(10)).toEqual([]);
      const reclaimed = (await sub.claimDue(`tok-new-${pr}`, 60_000, 10, staleAt)).find((row) => row.prNumber === pr)!;
      expect(reclaimed.generation).toBe(b.generation);
      expect(reclaimed.expectedSha).toBe("sha-b");
      expect(reclaimed.retryMarker).toBeNull();
      pr++;
    }
  });

  test("legacy two-field retry markers stay compatible and spend no mismatch budget", async () => {
    const sub = store.pushConfirm;
    await sub.request("o", "r", 7, "sha-a", "branch", "sha-a", 1_000);
    // A pre-#1545 row: one conflated counter at 3 (legacy read failures).
    await sql.unsafe(`UPDATE push_confirm SET retry_marker = 'push-confirm:3:1000'`);
    const due = 1_000 + 180_000;
    const claimed = (await sub.claimDue("tok-legacy", 60_000, 10, due))[0]!;
    expect(claimed.retryMarker).toBe("push-confirm:3:1000");
    // One real mismatch must not exhaust: the legacy count is retry timing
    // only, so the mismatch budget starts fresh.
    expect(await sub.fail("o", "r", 7, "tok-legacy", claimed.generation, "mismatch", due)).toBe("retry");
    expect(await sub.listExhausted(10)).toEqual([]);
    expect(await sub.claimDue("peek", 60_000, 10, due + 60_000)).toEqual([]);
    const later = (await sub.claimDue("tok-later", 60_000, 10, due + 500_000))[0]!;
    expect(later.retryMarker).toBe("push-confirm:1:4:1000");
  });
});
