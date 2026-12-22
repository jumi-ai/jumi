import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Pull } from "../src/ports.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { PgStrictRefreshSlotStore } from "../src/strict_refresh_queue.ts";
import { expireStrictRefreshSlotsOnTick } from "../src/strict_refresh_terminal.ts";
import type { IssueJob } from "../src/types.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

// listAdmitNextDue serializes nowMs as an ISO timestamp on Postgres, so the
// "far future" sentinel has to be a representable Date (MAX_SAFE_INTEGER is not).
const FAR_FUTURE_MS = Date.UTC(2100, 0, 1);

const policy = {
  giteaUrl: "https://github.com",
  allowedOrgs: ["o"],
  allowedRepos: [],
  botUsername: "jumi",
} as never;

const repoInfo = {
  full_name: "o/r",
  html_url: "https://github.com/o/r",
  clone_url: "https://github.com/o/r.git",
  default_branch: "main",
};

function pull(number: number, overrides: Partial<Pull> = {}): Pull {
  const issue = 1000 + number;
  return {
    number,
    title: `Fix ${number}`,
    body: `Fixes #${issue}`,
    state: "open",
    html_url: `https://github.com/o/r/pull/${number}`,
    user: { login: "jumi" },
    head: {
      ref: `jumi/issue-${issue}-fix`,
      sha: `head-${number}`,
      repo: { full_name: "o/r", clone_url: "https://github.com/o/r.git" },
    },
    base: { ref: "feature", sha: "base-1" },
    merged: false,
    draft: false,
    autoMergeEnabled: true,
    created_at: new Date(Date.UTC(2026, 4, 23, 0, 0, number)).toISOString(),
    updated_at: new Date(Date.UTC(2026, 4, 23, 0, 0, number)).toISOString(),
    ...overrides,
  };
}

function tick(slots: PgStrictRefreshSlotStore, api: never, nowMs: number, logs: string[], enqueued: IssueJob[]) {
  return expireStrictRefreshSlotsOnTick({
    slots,
    api,
    policy,
    enqueueIssue: async (job) => {
      enqueued.push(job);
      return { queued: true, key: `k-${job.prNumber}` };
    },
    log: (m) => logs.push(m),
    nowMs,
  });
}

function targetForge(pulls: Pull[]) {
  const list = async () => pulls;
  return {
    listOpenPulls: list,
    listPulls: list,
    getRepo: async () => repoInfo,
    getBranchHeadSha: async () => "base-2",
    getBranch: async () => ({ protected: true, strict: true }),
    listCommitStatuses: async () => [{ context: "jumi/opencode-review", state: "success" }],
    listCheckRuns: async () => [],
  } as never;
}

describePg("strict refresh retirement races against real postgres (#1475)", () => {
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

  test("a fresh same-key deferral survives a stale retirement and drains on the next tick", async () => {
    await slots.ensureAdmitNextDue("o", "r", "feature", 1_000);
    const selected = await slots.listAdmitNextDueFenced(1_000);
    expect(selected).toHaveLength(1);
    const staleGeneration = selected[0]?.generation ?? 0;
    expect(staleGeneration).toBeGreaterThan(0);

    const targeting = pull(100, { base: { ref: "feature", sha: "base-1" } });
    let fresh = false;
    const list = async () => [targeting];
    const api = {
      listOpenPulls: list,
      listPulls: list,
      getRepo: async () => {
        if (!fresh) {
          fresh = true;
          expect(await slots.ensureAdmitNextDue("o", "r", "feature", 2_000)).toBe(true);
        }
        return repoInfo;
      },
      getBranchHeadSha: async () => {
        throw new Error("GitHub GET /repos/o/r/branches/feature → 404: Not Found");
      },
      getBranch: async () => ({ protected: true, strict: true }),
      listCommitStatuses: async () => [{ context: "jumi/opencode-review", state: "success" }],
      listCheckRuns: async () => [],
    } as never;

    const logs: string[] = [];
    const enqueued: IssueJob[] = [];
    await tick(slots, api, 2_500, logs, enqueued);
    expect(logs.some((m) => m.includes("admit-next retired"))).toBe(false);
    expect(await slots.consumeAdmitNext("o", "r", "feature", staleGeneration)).toBe(false);
    const remaining = await slots.listAdmitNextDueFenced(2_500);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.generation).not.toBe(staleGeneration);

    await tick(slots, targetForge([targeting]), 2_500, logs, enqueued);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(100);
    expect(await slots.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);
  });

  test("a holder released to a new admit-next survives a stale retirement and drains on the next tick", async () => {
    await slots.ensureAdmitNextDue("o", "r", "feature", 1_000);
    const selected = await slots.listAdmitNextDueFenced(1_000);
    expect(selected).toHaveLength(1);
    const staleGeneration = selected[0]?.generation ?? 0;
    expect(staleGeneration).toBeGreaterThan(0);

    const targeting = pull(100, { base: { ref: "feature", sha: "base-1" } });
    let intervened = false;
    const list = async () => [targeting];
    const api = {
      listOpenPulls: list,
      listPulls: list,
      getRepo: async () => {
        if (!intervened) {
          intervened = true;
          expect(
            await slots.tryAdmit(
              {
                owner: "o",
                repo: "r",
                baseBranch: "feature",
                prNumber: 99,
                headSha: "head-99",
                baseSha: "base-1",
                admittedAtMs: 1_500,
                updatedAtMs: 1_500,
              },
              null
            )
          ).toBe(true);
          const held = await slots.getSlot("o", "r", "feature");
          expect(await slots.releaseToAdmitNext("o", "r", "feature", held?.generation ?? 1, 2_000)).toBe(true);
        }
        return repoInfo;
      },
      getBranchHeadSha: async () => {
        throw new Error("GitHub GET /repos/o/r/branches/feature → 404: Not Found");
      },
      getBranch: async () => ({ protected: true, strict: true }),
      listCommitStatuses: async () => [{ context: "jumi/opencode-review", state: "success" }],
      listCheckRuns: async () => [],
    } as never;

    const logs: string[] = [];
    const enqueued: IssueJob[] = [];
    await tick(slots, api, 2_500, logs, enqueued);
    expect(logs.some((m) => m.includes("admit-next retired"))).toBe(false);
    expect(await slots.consumeAdmitNext("o", "r", "feature", staleGeneration)).toBe(false);
    const remaining = await slots.listAdmitNextDueFenced(2_500);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.generation).not.toBe(staleGeneration);

    await tick(slots, targetForge([targeting]), 2_500, logs, enqueued);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(100);
    expect(await slots.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);
  });

  test("a held holder keeps its slot and pending intent against a stale retirement and the next tick services it", async () => {
    await slots.ensureAdmitNextDue("o", "r", "feature", 1_000);
    const selected = await slots.listAdmitNextDueFenced(1_000);
    expect(selected).toHaveLength(1);
    const staleGeneration = selected[0]?.generation ?? 0;
    expect(staleGeneration).toBeGreaterThan(0);

    const targeting = pull(100, { base: { ref: "feature", sha: "base-1" } });
    const pending = {
      owner: "o",
      repo: "r",
      issueNumber: 1099,
      prNumber: 99,
      headSha: "head-99",
      baseSha: "base-1",
      title: "Fix 99",
      body: "Fixes #1099",
      htmlUrl: "https://github.com/o/r/pull/99",
      issueUpdatedAt: "2026-05-23T00:00:00Z",
      defaultBranch: "main",
      cloneUrl: "https://github.com/o/r.git",
    };
    let intervened = false;
    const list = async () => [targeting];
    const api = {
      listOpenPulls: list,
      listPulls: list,
      getRepo: async () => {
        if (!intervened) {
          intervened = true;
          expect(
            await slots.tryAdmit(
              {
                owner: "o",
                repo: "r",
                baseBranch: "feature",
                prNumber: 99,
                headSha: "head-99",
                baseSha: "base-1",
                admittedAtMs: 1_500,
                updatedAtMs: 1_500,
              },
              pending
            )
          ).toBe(true);
        }
        return repoInfo;
      },
      getBranchHeadSha: async () => {
        throw new Error("GitHub GET /repos/o/r/branches/feature → 404: Not Found");
      },
      getBranch: async () => ({ protected: true, strict: true }),
      listCommitStatuses: async () => [{ context: "jumi/opencode-review", state: "success" }],
      listCheckRuns: async () => [],
    } as never;

    const logs: string[] = [];
    const enqueued: IssueJob[] = [];
    await tick(slots, api, 2_500, logs, enqueued);
    expect(enqueued).toHaveLength(0);
    expect(logs.some((m) => m.includes("admit-next retired"))).toBe(false);
    expect(await slots.consumeAdmitNext("o", "r", "feature", staleGeneration)).toBe(false);
    const held = await slots.getSlot("o", "r", "feature");
    expect(held?.prNumber).toBe(99);
    expect(held?.pendingJob?.prNumber).toBe(99);
    expect(await slots.listAdmitNextDueFenced(2_500)).toHaveLength(0);

    await tick(slots, api, 2_500, logs, enqueued);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(99);
    expect(enqueued[0]?.headSha).toBe("head-99");
    expect((await slots.getSlot("o", "r", "feature"))?.pendingJob).toBeUndefined();
  });

  test("a Pg retirement consumes the selected generation and preserves terminal evidence", async () => {
    await slots.ensureAdmitNextDue("o", "r", "feature", 1_000);
    await slots.release("o", "r", "feature", {
      terminal: { prNumber: 90, headSha: "head-90", baseSha: "base-90", reason: "merged" },
      nowMs: 1_000,
    });
    await slots.ensureAdmitNextDue("o", "r", "feature", 1_000);
    const selected = await slots.listAdmitNextDueFenced(1_000);
    expect(selected).toHaveLength(1);

    const api = {
      listOpenPulls: async () => [],
      listPulls: async () => [],
      getRepo: async () => repoInfo,
      getBranchHeadSha: async () => {
        throw new Error("GitHub GET /repos/o/r/branches/feature → 404: Not Found");
      },
      getBranch: async () => ({ protected: true, strict: true }),
      listCommitStatuses: async () => [],
      listCheckRuns: async () => [],
    } as never;
    const logs: string[] = [];
    const enqueued: IssueJob[] = [];
    await tick(slots, api, 2_000, logs, enqueued);
    expect(logs.filter((m) => m.includes("admit-next retired"))).toHaveLength(1);
    expect(await slots.listAdmitNextDueFenced(FAR_FUTURE_MS)).toHaveLength(0);
    expect(await slots.getTerminal("o", "r", "feature")).toMatchObject({
      prNumber: 90,
      headSha: "head-90",
      baseSha: "base-90",
      reason: "merged",
    });
  });
});
