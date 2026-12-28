import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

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
    expect(later.retryMarker).toContain(":4:");
  });
});
