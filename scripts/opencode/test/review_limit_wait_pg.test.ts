import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { ModelRunLimitWaitError } from "../src/model_run_limit.ts";
import { settleModelRunLimitWait } from "../src/model_run_wait.ts";
import type { ReviewApi } from "../src/review.ts";
import { PgReviewJobStore, REVIEW_KIND } from "../src/review_jobs.ts";
import { reconcileReviewLimitWaitForRow, reconcileReviewLimitWaitOnTick } from "../src/review_limit_wait.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { MAX_QUOTA_PERCENT_WEEKLY_ENV } from "../src/subscription_quota.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { makeFile, makeJob, makePR, makeRepo } from "./fixtures.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const T0 = Date.UTC(2026, 11, 31, 6, 0, 0);
const NINE = Date.UTC(2026, 11, 31, 9, 0, 0);

describePg("Pg review limit wait status against real postgres", () => {
  let sql!: SqlClient;
  let store!: PgReviewJobStore;

  interface RecordedStatus {
    id: number;
    sha: string;
    context?: string;
    state: string;
    description?: string;
  }

  function statusForge() {
    const statuses: RecordedStatus[] = [];
    let nextId = 2;
    const api = makeReviewApi({
      getPR: async () => makePR(),
      getRepo: async () => ({ ...makeRepo(), private: false }),
      getPRFiles: async () => [makeFile()],
      createCommitStatus: async (
        _o: string,
        _r: string,
        sha: string,
        status: { state: string; context?: string; description?: string }
      ) => {
        statuses.push({
          id: nextId++,
          sha,
          context: status.context,
          state: status.state,
          description: status.description,
        });
        return status as never;
      },
      listCommitStatuses: async (_o: string, _r: string, sha: string) =>
        statuses
          .filter((status) => status.sha === sha)
          .map((status) => ({
            id: status.id,
            context: status.context,
            state: status.state,
            description: status.description,
          })) as never,
    }) as unknown as ReviewApi;
    return { api, statuses };
  }

  async function parkReviewWait(delivery: string) {
    await store.enqueue(makeJob({ delivery }));
    const leased = await store.lease("engine-1", 60_000, new Date(T0), [REVIEW_KIND]);
    if (!leased) throw new Error("lease failed");
    const settled = await settleModelRunLimitWait({
      store,
      row: leased,
      leasedBy: "engine-1",
      err: new ModelRunLimitWaitError({ limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV, limit: 80, dueAtMs: NINE }),
      previousError: null,
      nowMs: T0,
      logger: () => {},
    });
    if (!settled) throw new Error("park failed");
    const row = await store.get(leased.id);
    if (!row) throw new Error("parked row missing");
    return row;
  }

  beforeAll(async () => {
    if (!pgDatabaseUrl) return;
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgReviewJobStore(sql);
    await sql.unsafe(`DROP TABLE IF EXISTS jumi_review_limit_wait_notices`);
    await store.migrate();
  });

  afterAll(async () => {
    await (sql as SqlClient | undefined)?.close?.();
  });

  beforeEach(async () => {
    if (!pgDatabaseUrl) return;
    await sql.unsafe(`TRUNCATE review_jobs, jumi_review_limit_wait_notices RESTART IDENTITY CASCADE`);
  });

  test("a parked review posts one pending limit status; a repeat pass adds nothing; cancel finishes it skipped", async () => {
    const forge = statusForge();
    const row = await parkReviewWait("d1");
    expect(row.state).toBe("queued");
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 });
    expect(forge.statuses).toHaveLength(1);
    expect(forge.statuses[0]).toMatchObject({ state: "pending", description: expect.stringContaining("Weekly") });
    expect(forge.statuses[0]!.description).toContain("2026-12-31 09:00 UTC or sooner");

    const records = await store.reviewLimitWaitNotices!.list();
    expect(records).toHaveLength(1);
    expect(records[0]!.rowId).toBe(row.id);
    expect(records[0]!.description).toContain("Weekly subscription use");

    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 60_000 });
    expect(forge.statuses).toHaveLength(1);

    await store.cancelQueuedForPull("kirmanak", "demo", 7);
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 120_000 });
    expect(forge.statuses.at(-1)).toMatchObject({
      state: "warning",
      description: "Jumi review skipped: cancelled",
    });
    expect(await store.reviewLimitWaitNotices!.list()).toEqual([]);
  });

  test("claims are fenced and a failure retry floor holds in postgres", async () => {
    const key = { owner: "kirmanak", repo: "demo", prNumber: 7, headSha: "headsha" };
    const first = await store.reviewLimitWaitNotices!.claim(key, {
      token: "token-1",
      nowMs: T0,
      expiresAtMs: T0 + 60_000,
      initial: { rowId: 1, description: null, endReason: null, updatedAtMs: T0 },
    });
    expect(first?.claimToken).toBe("token-1");
    const second = await store.reviewLimitWaitNotices!.claim(key, {
      token: "token-2",
      nowMs: T0 + 1_000,
      expiresAtMs: T0 + 61_000,
      initial: { rowId: 1, description: null, endReason: null, updatedAtMs: T0 },
    });
    expect(second).toBeUndefined();
    expect(
      await store.reviewLimitWaitNotices!.confirm(key, "token-2", {
        rowId: 1,
        description: "x",
        endReason: null,
        updatedAtMs: T0 + 1_000,
      })
    ).toBe(false);
    await store.reviewLimitWaitNotices!.release(key, "token-1", T0 + 5 * 60_000);
    const tooEarly = await store.reviewLimitWaitNotices!.claim(key, {
      token: "token-3",
      nowMs: T0 + 60_000,
      expiresAtMs: T0 + 120_000,
    });
    expect(tooEarly).toBeUndefined();
    // An admission (resumed) claim bypasses the retry floor, but an
    // active claim still fences a second bypassed claim.
    const bypassed = await store.reviewLimitWaitNotices!.claim(key, {
      token: "token-bypass",
      nowMs: T0 + 60_000,
      expiresAtMs: T0 + 120_000,
      bypassRetryFloor: true,
    });
    expect(bypassed?.claimToken).toBe("token-bypass");
    const fenced = await store.reviewLimitWaitNotices!.claim(key, {
      token: "token-4",
      nowMs: T0 + 61_000,
      expiresAtMs: T0 + 121_000,
      bypassRetryFloor: true,
    });
    expect(fenced).toBeUndefined();
    await store.reviewLimitWaitNotices!.release(key, "token-bypass", T0 + 5 * 60_000);
    const afterFloor = await store.reviewLimitWaitNotices!.claim(key, {
      token: "token-3",
      nowMs: T0 + 5 * 60_000,
      expiresAtMs: T0 + 6 * 60_000,
    });
    expect(afterFloor?.claimToken).toBe("token-3");
    expect(
      await store.reviewLimitWaitNotices!.confirm(key, "token-3", {
        rowId: 2,
        description: "confirmed",
        endReason: null,
        updatedAtMs: T0 + 5 * 60_000,
      })
    ).toBe(true);
    expect(await store.reviewLimitWaitNotices!.deleteClaimed(key, "token-3")).toBe(true);
    expect(await store.reviewLimitWaitNotices!.get(key)).toBeUndefined();
  });

  test("pull- and repo-filtered lists return only their own records", async () => {
    const mine = { owner: "kirmanak", repo: "demo", prNumber: 7, headSha: "headsha" };
    const otherPull = { owner: "kirmanak", repo: "demo", prNumber: 8, headSha: "other-sha" };
    const otherRepo = { owner: "kirmanak", repo: "other", prNumber: 7, headSha: "headsha" };
    for (const [recordKey, token] of [
      [mine, "pull-mine"],
      [otherPull, "pull-other"],
      [otherRepo, "repo-other"],
    ] as const) {
      await store.reviewLimitWaitNotices!.claim(recordKey, {
        token,
        nowMs: T0,
        expiresAtMs: T0 + 60_000,
        initial: { rowId: 1, description: "x", endReason: null, updatedAtMs: T0 },
      });
    }
    expect(await store.reviewLimitWaitNotices!.listForPull("KIRMANAK", "Demo", 7)).toHaveLength(1);
    expect(await store.reviewLimitWaitNotices!.listForPull("kirmanak", "demo", 8)).toHaveLength(1);
    expect(await store.reviewLimitWaitNotices!.listForPull("kirmanak", "demo", 404)).toEqual([]);
    expect(await store.reviewLimitWaitNotices!.listForRepo("kirmanak", "demo")).toHaveLength(2);
    expect(await store.reviewLimitWaitNotices!.listForRepo("kirmanak", "other")).toHaveLength(1);
  });
});
