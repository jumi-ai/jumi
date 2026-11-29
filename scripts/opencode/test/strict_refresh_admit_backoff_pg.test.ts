import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { SqlClient } from "../src/sql_client.ts";
import { admitNextBackoffMs, PgStrictRefreshSlotStore } from "../src/strict_refresh_queue.ts";
import { expireStrictRefreshSlotsOnTick } from "../src/strict_refresh_terminal.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const policy = {
  giteaUrl: "https://github.com",
  allowedOrgs: ["o"],
  allowedRepos: [],
  botUsername: "jumi",
} as never;

describePg("strict admit-next backoff against real postgres (#1035)", () => {
  let sql!: SqlClient;
  let slots!: PgStrictRefreshSlotStore;

  beforeAll(async () => {
    if (!pgDatabaseUrl) return;
    sql = openTestSqlClient(pgDatabaseUrl);
    slots = new PgStrictRefreshSlotStore(sql);
    await slots.migrate();
  });

  afterAll(async () => {
    await (sql as SqlClient | undefined)?.close?.();
  });

  beforeEach(async () => {
    if (!pgDatabaseUrl) return;
    await sql.unsafe(`TRUNCATE strict_refresh_slots`);
  });

  test("deferAdmitNext moves due_at out with a growing, capped backoff and keeps the obligation", async () => {
    expect(await slots.deferAdmitNext("o", "r", "main", 1_000)).toBeNull();
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    let now = 1_000;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const due = await slots.deferAdmitNext("o", "r", "main", now);
      expect(due).toBe(now + admitNextBackoffMs(attempt));
      expect(await slots.listAdmitNextDue((due ?? 0) - 1)).toHaveLength(0);
      expect(await slots.listAdmitNextDue(due ?? 0)).toHaveLength(1);
      now = due ?? now;
    }
    // A fresh obligation resets the attempt counter.
    await slots.ensureAdmitNextDue("o", "r", "main", 9_000);
    expect(await slots.deferAdmitNext("o", "r", "main", 9_000)).toBe(9_000 + admitNextBackoffMs(0));
    // Only a completed drain consumes it.
    expect(await slots.consumeAdmitNext("o", "r", "main")).toBe(true);
    expect(await slots.deferAdmitNext("o", "r", "main", 9_000)).toBeNull();
  });

  test("a held slot is never touched by deferAdmitNext", async () => {
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 100,
      headSha: "head-100",
      baseSha: "base-1",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    expect(await slots.deferAdmitNext("o", "r", "main", 2_000)).toBeNull();
    expect((await slots.getSlot("o", "r", "main"))?.prNumber).toBe(100);
  });

  test("a getRepo rate-limit failure keeps the obligation; ticks before the due time make zero forge calls", async () => {
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    let forgeCalls = 0;
    const api = {
      getRepo: async () => {
        forgeCalls += 1;
        throw new Error("GitHub GET /repos/o/r → 403: API rate limit exceeded for installation ID 1");
      },
      getBranchHeadSha: async () => {
        forgeCalls += 1;
        return "base-2";
      },
      listOpenPulls: async () => {
        forgeCalls += 1;
        return [];
      },
    } as never;
    const logs: string[] = [];
    const run = (nowMs: number) =>
      expireStrictRefreshSlotsOnTick({
        slots,
        api,
        policy,
        enqueueIssue: async () => ({ queued: true, key: "k" }),
        log: (m) => logs.push(m),
        nowMs,
      });

    await run(2_000);
    expect(forgeCalls).toBe(1);
    const due = 2_000 + admitNextBackoffMs(0);
    expect(await slots.listAdmitNextDue(due - 1)).toHaveLength(0);
    await run(3_000);
    await run(due - 1);
    expect(forgeCalls).toBe(1);
    await run(due);
    expect(forgeCalls).toBe(2);
    expect(logs.filter((m) => m.includes("admit-next kept"))).toHaveLength(2);
    expect(await slots.listAdmitNextDue(due + admitNextBackoffMs(1))).toHaveLength(1);
    expect(await slots.listAdmitNextDue(due + admitNextBackoffMs(1) - 1)).toHaveLength(0);
  });
});
