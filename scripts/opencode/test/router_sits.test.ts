import { describe, expect, test } from "bun:test";
import { MemoryRouterSitStore, PgRouterSitStore, ROUTER_SIT_LIST_LIMIT } from "../src/router_sits.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { recordingSql } from "./harness/sql.ts";

describe("router sit list cap", () => {
  test("memory list and listClosedPulls keep the same 500-row prefix Postgres keeps", async () => {
    expect(ROUTER_SIT_LIST_LIMIT).toBe(500);
    const store = new MemoryRouterSitStore();
    // High numbers in an early repo, low numbers in a later repo. Number-only
    // order and insertion order both keep a different prefix than owner, repo, number.
    const kept: { owner: string; repo: string; number: number }[] = [];
    for (let number = 400; number <= 500; number++) kept.push({ owner: "acme", repo: "aaa", number });
    for (let number = 1; number <= 399; number++) kept.push({ owner: "acme", repo: "zzz", number });
    expect(kept).toHaveLength(ROUTER_SIT_LIST_LIMIT);

    await store.remember("zzz", "aaa", 1, "no-closer");
    await store.markPullClosed("zzz", "aaa", 1);
    for (let number = 450; number >= 1; number--) {
      await store.remember("acme", "zzz", number, "draft-wip");
      await store.markPullClosed("acme", "zzz", number);
    }
    for (let number = 500; number >= 400; number--) {
      await store.remember("acme", "aaa", number, "draft-wip");
      await store.markPullClosed("acme", "aaa", number);
    }

    const sits = await store.list();
    expect(sits.map(({ owner, repo, number }) => ({ owner, repo, number }))).toEqual(kept);
    expect(await store.listClosedPulls()).toEqual(kept);

    expect(await store.get("acme", "zzz", 450)).toMatchObject({ repo: "zzz", number: 450, reason: "draft-wip" });
    expect(await store.get("zzz", "aaa", 1)).toMatchObject({ owner: "zzz", reason: "no-closer" });
  });

  test("postgres list and listClosedPulls use the same LIMIT 500 and order", async () => {
    const { sql, queries } = recordingSql({ throwOnBegin: true });
    const store = new PgRouterSitStore(sql);
    expect(await store.list()).toEqual([]);
    expect(await store.listClosedPulls()).toEqual([]);
    expect(queries).toHaveLength(2);
    for (const query of queries) {
      expect(query).toContain("ORDER BY owner ASC, repo ASC, number ASC");
      expect(query).toContain(`LIMIT ${ROUTER_SIT_LIST_LIMIT}`);
    }
  });

  test("maintainer waits carry explicit PR identity with Memory/Postgres parity", async () => {
    const memory = new MemoryRouterSitStore();
    await memory.rememberMaintainerWait?.("acme", "demo", 892, "abc123");
    expect(await memory.getMaintainerWait?.("acme", "demo", 892)).toMatchObject({
      owner: "acme",
      repo: "demo",
      prNumber: 892,
      headSha: "abc123",
    });
    expect((await memory.listMaintainerWaits?.())?.map((r) => r.prNumber)).toEqual([892]);
    await memory.clearMaintainerWait?.("acme", "demo", 892);
    expect(await memory.getMaintainerWait?.("acme", "demo", 892)).toBeUndefined();

    const { sql, queries } = recordingSql({ throwOnBegin: true });
    const pg = new PgRouterSitStore(sql);
    await pg.rememberMaintainerWait?.("acme", "demo", 892, "abc123");
    await pg.getMaintainerWait?.("acme", "demo", 892);
    await pg.listMaintainerWaits?.();
    await pg.clearMaintainerWait?.("acme", "demo", 892);
    const joined = queries.join("\n");
    expect(joined).toContain("maintainer_waits");
    expect(joined).toContain("pr_number");
    const listQuery = queries.find((q) => q.includes("FROM maintainer_waits") && q.includes("ORDER BY"));
    expect(listQuery).toBeDefined();
    expect(listQuery).toContain("ORDER BY owner ASC, repo ASC, pr_number ASC");
    expect(listQuery).toContain(`LIMIT ${ROUTER_SIT_LIST_LIMIT}`);
  });

  test("maintainer waits match case-insensitively in Memory and Postgres", async () => {
    const memory = new MemoryRouterSitStore();
    await memory.rememberMaintainerWait?.("Acme", "Demo", 892, "abc123");
    expect((await memory.getMaintainerWait?.("acme", "demo", 892))?.headSha).toBe("abc123");
    expect((await memory.listMaintainerWaits?.())?.length).toBe(1);

    // Postgres shapes: point lookups fold case so a legacy `Acme/Demo` row
    // matches an `acme/demo` lookup without a schema change.
    const { sql, queries } = recordingSql({ throwOnBegin: true });
    const pg = new PgRouterSitStore(sql);
    await pg.rememberMaintainerWait?.("Acme", "Demo", 892, "abc123");
    await pg.getMaintainerWait?.("acme", "demo", 892);
    await pg.clearMaintainerWait?.("ACME", "DEMO", 892);
    const pointQueries = queries.filter((q) => q.includes("maintainer_waits") && q.includes("pr_number = $3"));
    expect(pointQueries.length).toBeGreaterThan(0);
    for (const q of pointQueries) {
      expect(q).toContain("LOWER(owner) = LOWER($1)");
      expect(q).toContain("LOWER(repo) = LOWER($2)");
    }

    // Functional parity through a minimal in-memory SQL double.
    const rows: { owner: string; repo: string; pr_number: number; head_sha: string; decided_at: Date }[] = [];
    const fake: SqlClient = {
      async unsafe(query: string, params?: unknown[]) {
        const [owner, repo, prNumber, sha] = (params ?? []) as [string, string, number, string];
        const same = (r: (typeof rows)[number]) =>
          r.owner.toLowerCase() === String(owner).toLowerCase() &&
          r.repo.toLowerCase() === String(repo).toLowerCase() &&
          r.pr_number === prNumber;
        if (query.startsWith("SELECT 1 AS one")) return rows.some(same) ? [{ one: 1 }] : [];
        if (query.startsWith("UPDATE maintainer_waits")) {
          for (const r of rows) if (same(r)) r.head_sha = String(sha ?? "");
          return [];
        }
        if (query.startsWith("INSERT INTO maintainer_waits")) {
          rows.push({ owner, repo, pr_number: prNumber, head_sha: String(sha ?? ""), decided_at: new Date() });
          return [];
        }
        if (query.includes("ORDER BY")) return [...rows];
        if (query.startsWith("SELECT owner, repo, pr_number")) return rows.filter(same);
        if (query.startsWith("DELETE FROM maintainer_waits")) {
          for (let i = rows.length - 1; i >= 0; i--) if (same(rows[i])) rows.splice(i, 1);
          return [];
        }
        throw new Error(`unexpected query: ${query}`);
      },
      async begin<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
        return fn(fake);
      },
    };
    const pgStore = new PgRouterSitStore(fake);
    await pgStore.rememberMaintainerWait?.("Acme", "Demo", 892, "abc123");
    expect((await pgStore.getMaintainerWait?.("acme", "demo", 892))?.headSha).toBe("abc123");
    // A mixed-case rewrite updates in place instead of duplicating the row.
    await pgStore.rememberMaintainerWait?.("acme", "demo", 892, "def456");
    expect((await pgStore.listMaintainerWaits?.())?.length).toBe(1);
    expect((await pgStore.getMaintainerWait?.("ACME", "DEMO", 892))?.headSha).toBe("def456");
    await pgStore.clearMaintainerWait?.("ACME", "demo", 892);
    expect(await pgStore.getMaintainerWait?.("acme", "demo", 892)).toBeUndefined();
  });
});
