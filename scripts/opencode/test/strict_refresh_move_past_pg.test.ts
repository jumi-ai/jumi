import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Check, Pull } from "../src/ports.ts";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { enqueueStrictRefreshForGreenReview } from "../src/strict_refresh.ts";
import {
  admitNextBackoffMs,
  MemoryStrictRefreshSlotStore,
  PgStrictRefreshSlotStore,
} from "../src/strict_refresh_queue.ts";
import { expireStrictRefreshSlotsOnTick, releaseStrictSlotForTerminalJob } from "../src/strict_refresh_terminal.ts";
import type { IssueJob } from "../src/types.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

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
    base: { ref: "main", sha: "base-old" },
    merged: false,
    draft: false,
    autoMergeEnabled: true,
    created_at: new Date(Date.UTC(2026, 4, 23, 0, 0, number - 1300)).toISOString(),
    updated_at: new Date(Date.UTC(2026, 4, 23, 0, 0, number - 1300)).toISOString(),
    ...overrides,
  };
}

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

function reviewCheck(state: string): Check {
  return { context: "jumi/opencode-review", state: state as Check["state"], status: state as Check["state"] };
}

function statusPayload(sha: string): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      sha,
      state: "success",
      context: "jumi/opencode-review",
      repository: { full_name: "o/r" },
      sender: { login: "alice" },
    })
  );
}

function liveGithub(opts: {
  pulls: Pull[];
  behind: (head: string) => number;
  compare?: (owner: string, repo: string, basehead: string) => Promise<{ behind_by: number }>;
  statuses?: (headSha: string) => Check[];
  list?: () => Promise<Pull[]>;
  repo?: () => Promise<typeof repoInfo>;
}) {
  const api = {
    listOpenPulls: async () => (opts.list ? opts.list() : opts.pulls),
    getPR: async (_o: string, _r: string, number: number) => {
      const found = opts.pulls.find((pr) => pr.number === number);
      if (!found) throw new Error(`GitHub GET /repos/o/r/pulls/${number} → 404`);
      return found;
    },
    getBranch: async () => ({ protected: true, strict: true, requiredContexts: ["ci"] }),
    getBranchHeadSha: async () => "base-tip",
    compareCommits: async (owner: string, repo: string, basehead: string) => {
      if (opts.compare) return opts.compare(owner, repo, basehead);
      return { behind_by: opts.behind(basehead.split("...")[1] ?? "") };
    },
    listCommitStatuses: async (_o: string, _r: string, headSha: string) =>
      opts.statuses ? opts.statuses(headSha) : [reviewCheck("success")],
    listCheckRuns: async () => [],
    getRepoFile: async () => ({ found: false }),
    getRepo: async () => (opts.repo ? opts.repo() : repoInfo),
  } as never;
  return { api };
}

function replayPulls(): Pull[] {
  return [pull(1363), pull(1371)];
}

const replayBehind = (head: string) => (head === "head-1371" ? 2 : 0);

describePg("GitHub strict refresh moves past current heads on postgres (#1375)", () => {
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

  test("review success on the older current PR skips it and admits the behind head", async () => {
    const { api } = liveGithub({ pulls: replayPulls(), behind: replayBehind });
    const queued: IssueJob[] = [];
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1363"),
      delivery: "d1",
      api: api as never,
      policy,
      slots,
      log: () => undefined,
      nowMs: 1_000,
      enqueue: async (job) => {
        queued.push(job);
        return { queued: true, key: `strict:${job.prNumber}` };
      },
    });
    expect(outcome.outcome).toBe("queued");
    expect(queued).toHaveLength(1);
    expect(queued[0]?.prNumber).toBe(1371);
    expect(queued[0]?.strictBaseSha).toBe("base-tip");
    expect((await slots.getSlot("o", "r", "main"))?.prNumber).toBe(1371);
  });

  test("a failed ancestry lookup records admit-next; restart and tick wait for a same-head follow-up, then admit once", async () => {
    let failCompare = true;
    const { api } = liveGithub({
      pulls: replayPulls(),
      behind: replayBehind,
      compare: async (_o, _r, basehead) => {
        const head = basehead.split("...")[1] ?? "";
        if (failCompare && head === "head-1371") {
          throw new Error("GitHub GET /repos/o/r/compare/base-tip...head-1371 → 503");
        }
        return { behind_by: replayBehind(head) };
      },
    });
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1371"),
      delivery: "d1",
      api: api as never,
      policy,
      slots,
      log: () => undefined,
      nowMs: 1_000,
      enqueue: async () => ({ queued: true, key: "k" }),
    });
    expect(outcome.outcome).toBe("deferred");
    expect(await slots.listAdmitNextDue(1_000)).toHaveLength(1);

    // Restart: a fresh store over the same database sees the obligation.
    failCompare = false;
    const restarted = new PgStrictRefreshSlotStore(sql);
    let followUpActive = true;
    const hasPendingFollowUp = async (_o: string, _r: string, prNumber: number, headSha: string) =>
      followUpActive && prNumber === 1371 && headSha === "head-1371";
    const enqueued: IssueJob[] = [];
    const tick = (store: PgStrictRefreshSlotStore, nowMs: number) =>
      expireStrictRefreshSlotsOnTick({
        slots: store,
        api: api as never,
        policy,
        enqueueIssue: async (job) => {
          enqueued.push(job);
          return { queued: true, key: `k-${job.prNumber}` };
        },
        hasPendingFollowUp,
        log: () => undefined,
        nowMs,
      });

    await tick(restarted, 2_000);
    expect(enqueued).toHaveLength(0);
    const due = 2_000 + admitNextBackoffMs(0);
    expect(await restarted.listAdmitNextDue(due - 1)).toHaveLength(0);
    expect(await restarted.listAdmitNextDue(due)).toHaveLength(1);
    await tick(restarted, 3_000);
    expect(enqueued).toHaveLength(0);

    // Follow-up ends without pushing: one refresh without another webhook.
    followUpActive = false;
    await tick(new PgStrictRefreshSlotStore(sql), due);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(1371);
    expect(enqueued[0]?.strictBaseSha).toBe("base-tip");
    expect(await restarted.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);
  });

  test("a later failed status lookup survives admitting a ready sibling and holder release", async () => {
    let failStatus = true;
    const pulls = [...replayPulls(), pull(1380)];
    const { api } = liveGithub({
      pulls,
      behind: (head) => (head === "head-1371" || head === "head-1380" ? 2 : 0),
      statuses: (head) => {
        if (failStatus && head === "head-1380") {
          throw new Error("GitHub GET /repos/o/r/commits/head-1380/status → 503");
        }
        return [reviewCheck("success")];
      },
    });
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1371"),
      delivery: "d1",
      api: api as never,
      policy,
      slots,
      log: () => undefined,
      nowMs: 1_000,
      enqueue: async (job) => ({ queued: true, key: `strict:${job.prNumber}` }),
    });
    expect(outcome.outcome).toBe("queued");
    const held = await slots.getSlot("o", "r", "main");
    expect(held?.prNumber).toBe(1371);
    expect(held?.admitNextDeferred).toBe(true);

    expect(
      await releaseStrictSlotForTerminalJob({
        slots,
        owner: "o",
        repo: "r",
        prNumber: 1371,
        headSha: "head-1371",
        baseSha: "base-tip",
        reason: "no-changes",
        nowMs: 4_000,
      })
    ).toBe(true);
    expect(await slots.listAdmitNextDue(4_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);

    failStatus = false;
    const enqueued: IssueJob[] = [];
    await expireStrictRefreshSlotsOnTick({
      slots: new PgStrictRefreshSlotStore(sql),
      api: api as never,
      policy,
      enqueueIssue: async (job) => {
        enqueued.push(job);
        return { queued: true, key: `k-${job.prNumber}` };
      },
      log: () => undefined,
      nowMs: 5_000,
    });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(1380);
  });

  test("a held slot and failed repository lookup set admit_next_deferred and release creates the obligation", async () => {
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 1363,
      headSha: "head-1363",
      baseSha: "base-old",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    const { api } = liveGithub({
      pulls: replayPulls(),
      behind: replayBehind,
      repo: async () => {
        throw new Error("GitHub GET /repos/o/r → 503");
      },
    });
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1371"),
      delivery: "d1",
      api: api as never,
      policy,
      slots,
      log: () => undefined,
      nowMs: 2_000,
      enqueue: async () => ({ queued: true, key: "k" }),
    });
    expect(outcome.outcome).toBe("deferred");
    const held = await slots.getSlot("o", "r", "main");
    expect(held?.prNumber).toBe(1363);
    expect(held?.admitNextDeferred).toBe(true);
    expect(await slots.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);
    await slots.releaseIfHolder("o", "r", "main", 1363, "head-1363", { nowMs: 3_000 });
    expect(await slots.listAdmitNextDue(3_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);
  });

  test("a disarmed behind PR earns no refresh and the obligation is consumed", async () => {
    const pulls = replayPulls();
    const disarmed = pull(1371, { autoMergeEnabled: false });
    pulls[1] = disarmed;
    const { api } = liveGithub({ pulls, behind: replayBehind });
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    const enqueued: IssueJob[] = [];
    await expireStrictRefreshSlotsOnTick({
      slots: new PgStrictRefreshSlotStore(sql),
      api: api as never,
      policy,
      enqueueIssue: async (job) => {
        enqueued.push(job);
        return { queued: true, key: "k" };
      },
      log: () => undefined,
      nowMs: 2_000,
    });
    expect(enqueued).toHaveLength(0);
    expect(await slots.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);
  });

  test("an enqueue failure keeps the admitted intent for the next tick after restart", async () => {
    const { api } = liveGithub({ pulls: replayPulls(), behind: replayBehind });
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    await expireStrictRefreshSlotsOnTick({
      slots,
      api: api as never,
      policy,
      enqueueIssue: async () => {
        throw new Error("queue down");
      },
      log: () => undefined,
      nowMs: 2_000,
    });
    const held = await slots.getSlot("o", "r", "main");
    expect(held?.prNumber).toBe(1371);
    expect(held?.pendingJob?.prNumber).toBe(1371);

    const enqueued: IssueJob[] = [];
    await expireStrictRefreshSlotsOnTick({
      slots: new PgStrictRefreshSlotStore(sql),
      api: api as never,
      policy,
      enqueueIssue: async (job) => {
        enqueued.push(job);
        return { queued: true, key: `k-${job.prNumber}` };
      },
      log: () => undefined,
      nowMs: 3_000,
    });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(1371);
    expect((await slots.getSlot("o", "r", "main"))?.pendingJob).toBeUndefined();
  });

  test("an admit-next drain consumed mid-scan re-records the deferred sibling obligation", async () => {
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    let failCompare = true;
    let admittedMidScan = false;
    const { api } = liveGithub({
      pulls: replayPulls(),
      behind: replayBehind,
      compare: async (_o, _r, basehead) => {
        const head = basehead.split("...")[1] ?? "";
        if (failCompare && head === "head-1371") {
          throw new Error("GitHub GET /repos/o/r/compare/base-tip...head-1371 → 503");
        }
        return { behind_by: replayBehind(head) };
      },
      repo: async () => {
        if (!admittedMidScan) {
          admittedMidScan = true;
          const holder = pull(1363);
          expect(
            await slots.tryAdmit(
              {
                owner: "o",
                repo: "r",
                baseBranch: "main",
                prNumber: 1363,
                headSha: "head-1363",
                baseSha: "base-tip",
                admittedAtMs: 2_000,
                updatedAtMs: 2_000,
              },
              {
                owner: "o",
                repo: "r",
                issueNumber: 2363,
                prNumber: 1363,
                headSha: "head-1363",
                baseSha: "base-old",
                title: holder.title,
                body: holder.body ?? "",
                htmlUrl: holder.html_url,
                issueUpdatedAt: holder.updated_at,
                defaultBranch: "main",
                cloneUrl: "https://github.com/o/r.git",
              }
            )
          ).toBe(true);
          await slots.clearPending("o", "r", "main", 1363, "head-1363");
        }
        return repoInfo;
      },
    });
    const enqueued: IssueJob[] = [];
    const tick = (store: PgStrictRefreshSlotStore, nowMs: number) =>
      expireStrictRefreshSlotsOnTick({
        slots: store,
        api: api as never,
        policy,
        enqueueIssue: async (job) => {
          enqueued.push(job);
          return { queued: true, key: `k-${job.prNumber}` };
        },
        log: () => undefined,
        nowMs,
      });

    await tick(slots, 2_000);
    expect(enqueued).toHaveLength(0);
    expect(await slots.getSlot("o", "r", "main")).toBeUndefined();
    const due = 2_000 + admitNextBackoffMs(0);
    expect(await slots.listAdmitNextDue(due - 1)).toHaveLength(0);
    expect(await slots.listAdmitNextDue(due)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);

    failCompare = false;
    await tick(new PgStrictRefreshSlotStore(sql), due);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(1371);
    expect(enqueued[0]?.strictBaseSha).toBe("base-tip");
    expect(await new PgStrictRefreshSlotStore(sql).listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);
  });

  test("getSlot, listHeldSlots and listNeedsKick keep admit_next_deferred parity with Memory", async () => {
    const memory = new MemoryStrictRefreshSlotStore();
    const slot = {
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 1363,
      headSha: "head-1363",
      baseSha: "base-old",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    };
    expect(await slots.tryAdmit({ ...slot })).toBe(true);
    expect(await memory.tryAdmit({ ...slot })).toBe(true);

    for (const store of [slots, memory]) {
      expect((await store.getSlot("o", "r", "main"))?.admitNextDeferred).toBeUndefined();
      expect((await store.listHeldSlots())[0]?.admitNextDeferred).toBeUndefined();
      expect(await store.ensureAdmitNextDeferred("o", "r", "main", 2_000)).toBe(true);
    }
    for (const store of [slots, memory]) {
      expect((await store.getSlot("o", "r", "main"))?.admitNextDeferred).toBe(true);
      expect((await store.listHeldSlots())[0]?.admitNextDeferred).toBe(true);
      const generation = (await store.getSlot("o", "r", "main"))?.generation ?? 1;
      expect(await store.markNeedsKick("o", "r", "main", generation, "boom", 3_000)).toBe(true);
      expect((await store.listNeedsKick())[0]?.admitNextDeferred).toBe(true);
    }
  });

  test("production PgReviewJobStore.migrate adds admit_next_deferred to a pre-existing slot table", async () => {
    await sql.unsafe(`DROP TABLE IF EXISTS strict_refresh_slots`);
    await sql.unsafe(
      `CREATE TABLE strict_refresh_slots (
        owner TEXT NOT NULL,
        repo TEXT NOT NULL,
        base_branch TEXT NOT NULL,
        pr_number INTEGER,
        head_sha TEXT,
        base_sha TEXT,
        admitted_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ,
        last_terminal_pr INTEGER,
        last_terminal_head TEXT,
        last_terminal_base TEXT,
        last_terminal_reason TEXT,
        last_terminal_at TIMESTAMPTZ,
        laps INTEGER NOT NULL DEFAULT 0,
        pending_job JSONB,
        generation BIGINT NOT NULL DEFAULT 1,
        phase TEXT NOT NULL DEFAULT 'held',
        due_at TIMESTAMPTZ,
        retry_marker TEXT,
        last_error TEXT,
        PRIMARY KEY (owner, repo, base_branch)
      )`
    );
    await sql.unsafe(
      `INSERT INTO strict_refresh_slots (owner, repo, base_branch, pr_number, head_sha, base_sha, admitted_at, updated_at)
       VALUES ('o', 'r', 'main', 1363, 'head-1363', 'base-old', to_timestamp(1), to_timestamp(1))`
    );
    const store = new PgReviewJobStore(sql);
    await store.migrate();
    const migrated = await store.strictSlots.getSlot("o", "r", "main");
    expect(migrated?.prNumber).toBe(1363);
    expect(migrated?.admitNextDeferred).toBeUndefined();

    await store.strictSlots.ensureAdmitNextDeferred("o", "r", "main", 2_000);
    expect((await store.strictSlots.getSlot("o", "r", "main"))?.admitNextDeferred).toBe(true);
    await store.strictSlots.releaseIfHolder("o", "r", "main", 1363, "head-1363", { nowMs: 3_000 });
    expect(await store.strictSlots.listAdmitNextDue(3_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);
  });
});
