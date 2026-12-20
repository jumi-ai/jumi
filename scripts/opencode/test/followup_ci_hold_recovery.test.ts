import { describe, expect, test } from "bun:test";
import {
  deleteFollowUpCiHold,
  findFollowUpCiHold,
  followUpHoldKey,
  insertFollowUpCiHoldIfMissing,
  listFollowUpCiHolds,
  rearmFollowUpCiHold,
  setFollowUpCiHoldDelivery,
} from "../src/followup_ci_hold.ts";
import {
  FOLLOWUP_CI_HOLD_RETIRE_MARKER,
  releaseHoldDurably,
  retireHoldDurably,
} from "../src/followup_ci_hold_release.ts";
import { enqueueWorkflowFollowUpsWithHold, recoverFollowUpCiHolds } from "../src/followup_ci_hold_router.ts";
import { FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS } from "../src/followup_ci_hold_schedule.ts";
import { attachGithubRateLimitInfo, githubRateLimitInfoFromParts } from "../src/github_rate_limit.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { MemoryRouterSitStore } from "../src/router_sits.ts";
import type { IssueJob } from "../src/types.ts";

const HEAD = "a".repeat(40);
const NOW = 1_700_000_000_000;

type CiState = "pending" | "success" | "failure" | "empty";

function openPr(overrides: Record<string, unknown> = {}) {
  return {
    number: 100,
    state: "open",
    merged: false,
    merged_at: null,
    draft: false,
    title: "Fix the thing",
    body: "Fixes #12",
    user: { login: "jumi[bot]" },
    labels: [],
    head: { sha: HEAD, ref: "feature", repo: { full_name: "o/r" } },
    base: { ref: "main", sha: "c".repeat(40) },
    ...overrides,
  };
}

function makeApi(opts: { ci?: CiState; feedback?: boolean; pr?: Record<string, unknown>; issue?: unknown } = {}) {
  const calls = {
    getPR: 0,
    getIssue: 0,
    listCommitStatuses: 0,
    listCheckRuns: 0,
    listActionJobs: 0,
  };
  const ci = opts.ci ?? "pending";
  const api = {
    getPR: async (_owner: string, _repo: string, prNumber: number) => {
      calls.getPR++;
      return openPr({ number: prNumber, ...opts.pr });
    },
    getIssue: async () => {
      calls.getIssue++;
      return opts.issue ?? { state: "open", labels: [{ name: "jumi" }] };
    },
    getRepo: async () => ({ default_branch: "main" }),
    getRepoFile: async () => ({ found: false }),
    listIssueComments: async () =>
      opts.feedback
        ? [
            {
              id: 11,
              body: "Please fix the typo in README",
              user: { login: "writer" },
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
            },
          ]
        : [],
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
    getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
    listCommitStatuses: async () => {
      calls.listCommitStatuses++;
      if (ci === "success") return [{ id: 1, context: "build", state: "success", conclusion: "success" }];
      if (ci === "failure") return [{ id: 1, context: "build", state: "failure" }];
      if (ci === "pending") return [{ id: 1, context: "build", state: "pending" }];
      return [];
    },
    listCheckRuns: async () => {
      calls.listCheckRuns++;
      if (ci === "empty") return [];
      if (ci === "failure") return [{ id: 2, context: "test", state: "failure", conclusion: "failure" }];
      if (ci === "pending") return [{ id: 2, context: "test", state: "pending" }];
      return [{ id: 2, context: "test", state: "success", conclusion: "success" }];
    },
    listActionJobs: async () => {
      calls.listActionJobs++;
      return [];
    },
    getBranch: async () => ({ protected: false }),
    listPullCommits: async () => [],
    getPRFiles: async () => [],
  };
  return { api, calls };
}

function seedHold(
  store: object,
  overrides: Partial<{
    jobKey: string;
    owner: string;
    repo: string;
    prNumber: number;
    issueNumber: number;
    headSha: string;
    delivery: string;
    generation: number;
    firstSeenMs: number;
    waitUntilMs: number;
  }> = {}
) {
  return insertFollowUpCiHoldIfMissing(store, {
    jobKey: followUpHoldKey("o", "r", 100, HEAD),
    owner: "o",
    repo: "r",
    prNumber: 100,
    issueNumber: 12,
    headSha: HEAD,
    delivery: "followup-1",
    generation: 0,
    firstSeenMs: NOW,
    waitUntilMs: NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS,
    ...overrides,
  });
}

function partialJob(): Omit<IssueJob, "delivery" | "receivedAt"> {
  return {
    owner: "o",
    repo: "r",
    issueNumber: 12,
    action: "completed",
    title: "Fix the thing",
    body: "Fixes #12",
    htmlUrl: "https://github.com/o/r/pull/100",
    issueUpdatedAt: new Date(NOW).toISOString(),
    defaultBranch: "main",
    cloneUrl: "https://github.com/o/r.git",
    mode: "follow-up",
    prNumber: 100,
    headSha: HEAD,
    trigger: { event: "workflow_job", sender: "workflow_job" },
  };
}

function webhookReleaseOpts(
  store: object,
  api: unknown,
  workerQueue: { enqueue: (job: IssueJob) => unknown },
  delivery: string,
  extra: Record<string, unknown> = {}
) {
  return {
    holdStore: store,
    workerQueue: workerQueue as never,
    api: api as never,
    jobs: [partialJob()],
    payloadHeadSha: HEAD,
    payloadHeadBranch: "feature",
    policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
    logger: () => undefined,
    home: "/tmp/jumi-hold-recovery-test",
    forgeKind: "github",
    defaultBranch: "main",
    delivery: `delivery-${delivery}`,
    followupDelivery: delivery,
    receivedAt: new Date(NOW).toISOString(),
    nowMs: NOW,
    decideHold: async () => ({ hold: false as const, reason: "settled CI" }),
    ...extra,
  };
}

function recoverOpts(
  store: object,
  api: unknown,
  workerQueue: { enqueue: (job: IssueJob) => unknown },
  nowMs: number,
  extra: Record<string, unknown> = {}
) {
  return {
    holdStore: store,
    workerQueue: workerQueue as never,
    api: api as never,
    logger: () => undefined,
    home: "/tmp/jumi-hold-recovery-test",
    botUsername: "jumi[bot]",
    forgeKind: "github",
    harnessMode: "pi",
    defaultBranch: "main",
    nowMs,
    ...extra,
  };
}

/** Memory wake/sit store with a fault-injectable SQL hold table. */
function holdTableStore(hook?: (query: string) => "pass" | "throw") {
  const rows = new Map<string, Record<string, unknown>>();
  const store = new MemoryReviewJobStore();
  const unsafe = async (query: string, params: unknown[] = []) => {
    const q = query.trim();
    if (hook?.(q) === "throw") throw new Error("hold storage failed");
    if (/^CREATE TABLE IF NOT EXISTS followup_ci_holds/i.test(q)) return [];
    if (/^INSERT INTO followup_ci_holds/i.test(q)) {
      const key = String(params[0]);
      if (rows.has(key) && /DO NOTHING/i.test(q)) return [];
      rows.set(key, {
        job_key: key,
        owner: String(params[1]),
        repo: String(params[2]),
        pr_number: Number(params[3]),
        issue_number: Number(params[4]),
        head_sha: String(params[5]),
        delivery: String(params[6]),
        generation: Number(params[7]),
        first_seen_ms: Number(params[8]),
        wait_until_ms: Number(params[9]),
      });
      return [{ job_key: key }];
    }
    if (
      /^SELECT job_key, owner, repo, pr_number, issue_number, head_sha, delivery, generation, first_seen_ms, wait_until_ms FROM followup_ci_holds WHERE job_key = \$1 LIMIT 1/i.test(
        q
      )
    ) {
      const row = rows.get(String(params[0]));
      return row ? [row] : [];
    }
    const matchesObserved = (row: Record<string, unknown> | undefined, params: unknown[]) =>
      Boolean(
        row &&
          String(row.job_key) === String(params[0]) &&
          Number(row.generation) === Number(params[1]) &&
          String(row.delivery) === String(params[2]) &&
          Number(row.issue_number) === Number(params[3]) &&
          Number(row.first_seen_ms) === Number(params[4]) &&
          Number(row.wait_until_ms) === Number(params[5])
      );
    if (/^DELETE FROM followup_ci_holds WHERE job_key = \$1 AND generation = \$2/i.test(q)) {
      const key = String(params[0]);
      if (!matchesObserved(rows.get(key), params)) return [];
      rows.delete(key);
      return [{ job_key: key }];
    }
    if (/^UPDATE followup_ci_holds SET wait_until_ms = \$7 WHERE job_key = \$1 AND generation = \$2/i.test(q)) {
      const key = String(params[0]);
      const row = rows.get(key);
      if (!matchesObserved(row, params)) return [];
      row!.wait_until_ms = Number(params[6]);
      return [{ job_key: key }];
    }
    if (/^UPDATE followup_ci_holds SET delivery = \$7 WHERE job_key = \$1 AND generation = \$2/i.test(q)) {
      const key = String(params[0]);
      const row = rows.get(key);
      if (!matchesObserved(row, params)) return [];
      row!.delivery = String(params[6]);
      return [{ job_key: key }];
    }
    if (/FROM followup_ci_holds WHERE wait_until_ms <= \$1::bigint/i.test(q)) {
      const due = Number(params[0]);
      const limit = Number(params[1]);
      return [...rows.values()]
        .filter((row) => Number(row.wait_until_ms) <= due)
        .sort(
          (a, b) =>
            Number(a.wait_until_ms) - Number(b.wait_until_ms) ||
            Number(a.first_seen_ms) - Number(b.first_seen_ms) ||
            String(a.job_key).localeCompare(String(b.job_key))
        )
        .slice(0, limit);
    }
    if (/FROM followup_ci_holds ORDER BY first_seen_ms ASC, job_key ASC LIMIT \$1/i.test(q)) {
      const limit = Number(params[0]);
      return [...rows.values()]
        .sort(
          (a, b) =>
            Number(a.first_seen_ms) - Number(b.first_seen_ms) || String(a.job_key).localeCompare(String(b.job_key))
        )
        .slice(0, limit);
    }
    throw new Error(`unexpected hold SQL in test: ${q}`);
  };
  (store as unknown as { sql: { unsafe: typeof unsafe } }).sql = { unsafe };
  return store;
}

describe("follow-up CI hold recovery pacing", () => {
  test("selects due holds behind 200 future holds, paces checks, and starts no worker job while pending", async () => {
    const store = new MemoryReviewJobStore();
    const holdKey = followUpHoldKey("o", "r", 100, HEAD);
    await seedHold(store);
    for (let i = 0; i < 200; i++) {
      await insertFollowUpCiHoldIfMissing(store, {
        jobKey: followUpHoldKey("o", "r", 200 + i, HEAD),
        owner: "o",
        repo: "r",
        prNumber: 200 + i,
        issueNumber: 12,
        headSha: HEAD,
        delivery: `future-${i}`,
        generation: 0,
        firstSeenMs: NOW,
        waitUntilMs: NOW + 30 * 60_000,
      });
    }
    const { api, calls } = makeApi({ ci: "pending" });
    const enqueued: IssueJob[] = [];
    const workerQueue = {
      enqueue: (job: IssueJob) => {
        enqueued.push(job);
        return { key: "k", queued: true };
      },
    };

    const early = await recoverFollowUpCiHolds(
      recoverOpts(store, api, workerQueue, NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS - 1)
    );
    expect(early).toEqual({ checked: 0, released: 0, rearmed: 0, dropped: 0 });
    expect(calls.getPR).toBe(0);

    const firstDue = await recoverFollowUpCiHolds(
      recoverOpts(store, api, workerQueue, NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS)
    );
    expect(firstDue).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
    expect(calls.getPR).toBe(1);
    expect(enqueued).toHaveLength(0);
    const retained = await findFollowUpCiHold(store, holdKey);
    expect(retained?.waitUntilMs).toBe(NOW + 15 * 60_000);

    const duplicate = await Promise.all([
      recoverFollowUpCiHolds(recoverOpts(store, api, workerQueue, NOW + 6 * 60_000)),
      recoverFollowUpCiHolds(recoverOpts(store, api, workerQueue, NOW + 6 * 60_000)),
    ]);
    expect(duplicate).toEqual([
      { checked: 0, released: 0, rearmed: 0, dropped: 0 },
      { checked: 0, released: 0, rearmed: 0, dropped: 0 },
    ]);
    expect(calls.getPR).toBe(1);

    const secondDue = await recoverFollowUpCiHolds(recoverOpts(store, api, workerQueue, NOW + 15 * 60_000));
    expect(secondDue).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
    expect(calls.getPR).toBe(2);
    expect(enqueued).toHaveLength(0);
    expect(await listFollowUpCiHolds(store)).toHaveLength(200);
    expect(await findFollowUpCiHold(store, holdKey)).toBeDefined();
  }, 15000);

  test("sequential duplicate tick at the same timestamp keeps one-minute pacing", async () => {
    const store = new MemoryReviewJobStore();
    const firstKey = followUpHoldKey("o", "r", 100, HEAD);
    const secondKey = followUpHoldKey("o", "r", 101, HEAD);
    await seedHold(store, {
      jobKey: firstKey,
      prNumber: 100,
      firstSeenMs: NOW - FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS,
      waitUntilMs: NOW,
    });
    await seedHold(store, {
      jobKey: secondKey,
      prNumber: 101,
      delivery: "followup-2",
      firstSeenMs: NOW - FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS,
      waitUntilMs: NOW,
    });
    const { api, calls } = makeApi({ ci: "pending" });
    const queue = { enqueue: () => ({ key: "k", queued: true }) };
    const opts = (nowMs: number) => recoverOpts(store, api, queue, nowMs, { limit: 1 });

    expect(await recoverFollowUpCiHolds(opts(NOW))).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
    expect(calls.getPR).toBe(1);

    // Same timestamp after the first pass finished: the second due hold waits.
    expect(await recoverFollowUpCiHolds(opts(NOW))).toEqual({ checked: 0, released: 0, rearmed: 0, dropped: 0 });
    expect(await recoverFollowUpCiHolds(opts(NOW + 59_999))).toEqual({
      checked: 0,
      released: 0,
      rearmed: 0,
      dropped: 0,
    });
    expect(calls.getPR).toBe(1);

    expect(await recoverFollowUpCiHolds(opts(NOW + 60_000))).toEqual({
      checked: 1,
      released: 0,
      rearmed: 1,
      dropped: 0,
    });
    expect(calls.getPR).toBe(2);
  }, 15000);

  test("unknown worker selection and missing fields retain without early forge reads", async () => {
    const store = new MemoryReviewJobStore();
    await seedHold(store);
    const { api, calls } = makeApi();
    const workerQueue = { enqueue: () => ({ key: "k", queued: true }) };
    const unknownSelection = await recoverFollowUpCiHolds(
      recoverOpts(store, api, workerQueue, NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS, { harnessMode: "unknown" })
    );
    expect(unknownSelection).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
    expect(calls.getPR).toBe(0);

    const missingStore = new MemoryReviewJobStore();
    await seedHold(missingStore, { jobKey: "follow-up:o/r#100:missing", waitUntilMs: NOW });
    const missingApi = makeApi({ pr: { draft: undefined } });
    const missing = await recoverFollowUpCiHolds(recoverOpts(missingStore, missingApi.api, workerQueue, NOW));
    expect(missing).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
    expect(missingApi.calls.getPR).toBe(1);
    expect(await findFollowUpCiHold(missingStore, "follow-up:o/r#100:missing")).toBeDefined();
  }, 15000);
});

describe("follow-up CI hold recovery decisions", () => {
  test("red, green, empty-success and feedback release one ordinary evaluation", async () => {
    for (const state of [
      { name: "red", ci: "failure" as CiState, feedback: false },
      { name: "green", ci: "success" as CiState, feedback: false },
      { name: "empty", ci: "empty" as CiState, feedback: false },
      { name: "feedback", ci: "pending" as CiState, feedback: true },
    ]) {
      const store = new MemoryReviewJobStore();
      const key = `follow-up:o/r#100:${HEAD}`;
      await seedHold(store, { jobKey: key, waitUntilMs: NOW });
      const { api } = makeApi({ ci: state.ci, feedback: state.feedback });
      const summary = await recoverFollowUpCiHolds(
        recoverOpts(store, api, { enqueue: (job: IssueJob) => store.enqueueIssue(job) }, NOW)
      );
      expect(summary).toEqual({ checked: 1, released: 1, rearmed: 0, dropped: 0 });
      expect(await store.listInflight(10)).toHaveLength(1);
      expect(await findFollowUpCiHold(store, key)).toBeUndefined();
    }
  }, 20000);

  test("changed head and lost pickup retire silently without a worker job", async () => {
    for (const state of [
      { name: "head", pr: { head: { sha: "d".repeat(40), ref: "feature", repo: { full_name: "o/r" } } } },
      { name: "draft-deleted-fork", pr: { draft: true, head: { sha: HEAD, ref: "feature", repo: null } } },
      { name: "issue-closed", issue: { state: "closed", labels: [{ name: "jumi" }] } },
      { name: "label-removed", issue: { state: "open", labels: [] } },
    ]) {
      const store = new MemoryReviewJobStore();
      const key = "follow-up:o/r#100:retire";
      await seedHold(store, { jobKey: key, waitUntilMs: NOW });
      const { api } = makeApi({ ci: "pending", ...state });
      const enqueued: IssueJob[] = [];
      const summary = await recoverFollowUpCiHolds(
        recoverOpts(
          store,
          api,
          {
            enqueue: (job: IssueJob) => {
              enqueued.push(job);
              return { key: "k", queued: true };
            },
          },
          NOW
        )
      );
      expect(summary).toEqual({ checked: 1, released: 0, rearmed: 0, dropped: 1 });
      expect(enqueued).toHaveLength(0);
      expect(await findFollowUpCiHold(store, key)).toBeUndefined();
    }
  }, 20000);

  test("unknown reads retain; recognized 403/429 stops the pass and honors Retry-After", async () => {
    const store = new MemoryReviewJobStore();
    const key = "follow-up:o/r#100:unknown";
    await seedHold(store, { jobKey: key, waitUntilMs: NOW });
    const base = makeApi({ ci: "success" });
    const unknownApi = {
      ...base.api,
      getPR: async () => {
        throw new Error("GitHub API GET /pulls/100 → 404: Not Found");
      },
    };
    const retained = await recoverFollowUpCiHolds(
      recoverOpts(store, unknownApi, { enqueue: () => ({ key: "k", queued: true }) }, NOW)
    );
    expect(retained).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
    expect(await findFollowUpCiHold(store, key)).toBeDefined();

    const limitedStore = new MemoryReviewJobStore();
    const firstKey = "follow-up:o/r#100:limited-1";
    const secondKey = "follow-up:o/r#101:limited-2";
    await seedHold(limitedStore, { jobKey: firstKey, prNumber: 100, waitUntilMs: NOW });
    await seedHold(limitedStore, {
      jobKey: secondKey,
      prNumber: 101,
      issueNumber: 13,
      delivery: "followup-2",
      waitUntilMs: NOW + 1,
    });
    let firstReads = 0;
    let secondReads = 0;
    const resetAt = NOW + 10 * 60_000;
    const limitedApi = {
      ...makeApi({ ci: "success" }).api,
      getPR: async (_owner: string, _repo: string, prNumber: number) => {
        if (prNumber === 100) {
          firstReads++;
          const err = attachGithubRateLimitInfo(
            new Error("GitHub API GET /pulls/100 → 429: rate limit exceeded"),
            githubRateLimitInfoFromParts({
              status: 429,
              headers: { reset: String(Math.floor(resetAt / 1000)), remaining: "0" },
              body: "rate limit exceeded",
              nowMs: NOW,
            })
          );
          throw err;
        }
        secondReads++;
        return openPr({ number: 101 });
      },
    };
    const stopped = await recoverFollowUpCiHolds(
      recoverOpts(limitedStore, limitedApi, { enqueue: () => ({ key: "k", queued: true }) }, NOW)
    );
    expect(stopped).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
    expect(firstReads).toBe(1);
    expect(secondReads).toBe(0);
    expect((await findFollowUpCiHold(limitedStore, firstKey))?.waitUntilMs).toBe(resetAt);

    const beforeReset = await recoverFollowUpCiHolds(
      recoverOpts(limitedStore, limitedApi, { enqueue: () => ({ key: "k", queued: true }) }, resetAt - 1000)
    );
    expect(beforeReset).toEqual({ checked: 0, released: 0, rearmed: 0, dropped: 0 });
    expect(firstReads).toBe(1);
    expect(secondReads).toBe(0);
  }, 20000);

  test("ambiguous committed release and failed release keep one durable outcome", async () => {
    const store = new MemoryReviewJobStore();
    const key = followUpHoldKey("o", "r", 100, HEAD);
    await seedHold(store, { jobKey: key, waitUntilMs: NOW });
    const { api } = makeApi({ ci: "success" });
    const committedThenThrew = {
      enqueue: async (job: IssueJob) => {
        await store.enqueueIssue(job);
        throw new Error("connection reset after commit");
      },
    };
    const ambiguous = await recoverFollowUpCiHolds(recoverOpts(store, api, committedThenThrew, NOW));
    expect(ambiguous).toEqual({ checked: 1, released: 1, rearmed: 0, dropped: 0 });
    expect(await store.listInflight(10)).toHaveLength(1);
    expect(await findFollowUpCiHold(store, key)).toBeUndefined();

    const failStore = new MemoryReviewJobStore();
    const failKey = followUpHoldKey("o", "r", 100, HEAD);
    await seedHold(failStore, { jobKey: failKey, waitUntilMs: NOW });
    let attempts = 0;
    const flaky = {
      enqueue: async (job: IssueJob) => {
        attempts++;
        if (attempts === 1) throw new Error("ledger blip");
        return failStore.enqueueIssue(job);
      },
    };
    const failed = await recoverFollowUpCiHolds(recoverOpts(failStore, api, flaky, NOW));
    expect(failed).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
    expect(await failStore.listInflight(10)).toHaveLength(0);
    const retained = await findFollowUpCiHold(failStore, failKey);
    expect(retained).toBeDefined();
    const retried = await recoverFollowUpCiHolds(recoverOpts(failStore, api, flaky, retained!.waitUntilMs));
    expect(retried).toEqual({ checked: 1, released: 1, rearmed: 0, dropped: 0 });
    expect(await failStore.listInflight(10)).toHaveLength(1);
  }, 20000);

  test("webhook release consumes the hold only after the wake is durable, and a racing delivery shares one job", async () => {
    const store = new MemoryReviewJobStore();
    const key = followUpHoldKey("o", "r", 100, HEAD);
    await seedHold(store, { jobKey: key, waitUntilMs: NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS });
    const { api } = makeApi({ ci: "success" });

    const failedQueue = {
      enqueue: async () => {
        throw new Error("ledger blip");
      },
    };
    const failed = await enqueueWorkflowFollowUpsWithHold(
      webhookReleaseOpts(store, api, failedQueue, "feedback-failed") as never
    );
    expect(failed.status).toBe(202);
    expect(await failed.json()).toMatchObject({ queued: false, waiting: true, key });
    const retained = await findFollowUpCiHold(store, key);
    expect(retained?.waitUntilMs).toBeGreaterThan(NOW);
    expect(await store.listInflight(10)).toHaveLength(0);

    const racedStore = new MemoryReviewJobStore();
    await seedHold(racedStore, { jobKey: key, waitUntilMs: NOW });
    const queue = { enqueue: (job: IssueJob) => racedStore.enqueueIssue(job) };
    const [recoveryResult, webhookResponse] = await Promise.all([
      recoverFollowUpCiHolds(recoverOpts(racedStore, api, queue, NOW)),
      enqueueWorkflowFollowUpsWithHold(webhookReleaseOpts(racedStore, api, queue, "feedback-race") as never),
    ]);
    expect(recoveryResult.released + (webhookResponse.status === 202 ? 1 : 0)).toBeGreaterThanOrEqual(1);
    expect(await racedStore.listInflight(10)).toHaveLength(1);
    const pendingCauses = (await racedStore.wakeCauses.list(key)).filter((cause) => cause.state === "pending");
    expect(pendingCauses.length).toBeLessThanOrEqual(1);
    expect(await findFollowUpCiHold(racedStore, key)).toBeUndefined();
  }, 20000);

  test("recovery-released jobs carry the same-repo clone URL or its GitHub fallback", async () => {
    const cases = [
      {
        harnessMode: "legacy",
        pr: {
          head: {
            sha: HEAD,
            ref: "feature",
            repo: { full_name: "o/r", clone_url: "https://github.com/o/r.git" },
          },
        },
      },
      {
        harnessMode: "pi",
        pr: { head: { sha: HEAD, ref: "feature", repo: { full_name: "o/r" } } },
      },
    ];
    for (const state of cases) {
      const store = new MemoryReviewJobStore();
      const key = followUpHoldKey("o", "r", 100, HEAD);
      await seedHold(store, { jobKey: key, waitUntilMs: NOW });
      const { api } = makeApi({ ci: "success", pr: state.pr });
      const jobs: IssueJob[] = [];
      const summary = await recoverFollowUpCiHolds(
        recoverOpts(
          store,
          api,
          {
            enqueue: (job: IssueJob) => {
              jobs.push(job);
              return store.enqueueIssue(job);
            },
          },
          NOW,
          { harnessMode: state.harnessMode }
        )
      );
      expect(summary).toEqual({ checked: 1, released: 1, rearmed: 0, dropped: 0 });
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.cloneUrl).toBe("https://github.com/o/r.git");
    }
  }, 20000);

  test("ambiguous enqueue with unreadable wake state keeps the attempted delivery", async () => {
    const store = new MemoryReviewJobStore();
    const key = followUpHoldKey("o", "r", 100, HEAD);
    await seedHold(store, {
      jobKey: key,
      delivery: "followup-old",
      waitUntilMs: NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS,
    });
    const { api } = makeApi({ ci: "success" });
    const originalList = store.listRowsForNumber.bind(store);
    let reads = 0;
    store.listRowsForNumber = async (owner: string, repo: string, number: number, limit?: number) => {
      reads++;
      if (reads === 2) throw new Error("ledger read failed");
      return originalList(owner, repo, number, limit);
    };
    const jobs: IssueJob[] = [];
    const queue = {
      enqueue: async (job: IssueJob) => {
        jobs.push(job);
        await store.enqueueIssue(job);
        throw new Error("connection reset after commit");
      },
    };
    const response = await enqueueWorkflowFollowUpsWithHold(
      webhookReleaseOpts(store, api, queue, "followup-new") as never
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ queued: false, waiting: true, key });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.delivery).toBe("followup-new");
    const retained = await findFollowUpCiHold(store, key);
    expect(retained?.delivery).toBe("followup-new");
    expect(await store.listInflight(10)).toHaveLength(1);

    const recovered = await recoverFollowUpCiHolds(
      recoverOpts(store, api, { enqueue: (job: IssueJob) => store.enqueueIssue(job) }, retained!.waitUntilMs)
    );
    expect(recovered).toEqual({ checked: 1, released: 0, rearmed: 0, dropped: 0 });
    expect(await store.listInflight(10)).toHaveLength(1);
    expect((await store.wakeCauses.list(key)).filter((cause) => cause.state === "pending")).toHaveLength(0);
    expect(await findFollowUpCiHold(store, key)).toBeUndefined();
  }, 20000);

  test("rate-limited settings reads during recovery stop the pass and honor the reset", async () => {
    const resetAt = NOW + 10 * 60_000;
    const rateLimitError = () =>
      attachGithubRateLimitInfo(
        new Error("GitHub API GET /repos/o/r/contents/.jumi.yml → 429: rate limit exceeded"),
        githubRateLimitInfoFromParts({
          status: 429,
          headers: { reset: String(Math.floor(resetAt / 1000)), remaining: "0" },
          body: "rate limit exceeded",
          nowMs: NOW,
        })
      );

    const modeStore = new MemoryReviewJobStore();
    const firstKey = "follow-up:o/r#100:mode-limit";
    const secondKey = "follow-up:o/r#101:mode-limit-2";
    await seedHold(modeStore, { jobKey: firstKey, prNumber: 100, waitUntilMs: NOW });
    await seedHold(modeStore, {
      jobKey: secondKey,
      prNumber: 101,
      issueNumber: 13,
      delivery: "followup-2",
      waitUntilMs: NOW + 1,
    });
    const modeBase = makeApi({ ci: "success" });
    let modeFileReads = 0;
    const modeApi = {
      ...modeBase.api,
      getRepoFile: async () => {
        modeFileReads++;
        throw rateLimitError();
      },
    };
    const modeStopped = await recoverFollowUpCiHolds(
      recoverOpts(modeStore, modeApi, { enqueue: () => ({ key: "k", queued: true }) }, NOW)
    );
    expect(modeStopped).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
    expect(modeFileReads).toBe(1);
    expect(modeBase.calls.getPR).toBe(1);
    expect((await findFollowUpCiHold(modeStore, firstKey))?.waitUntilMs).toBe(resetAt);
    expect((await findFollowUpCiHold(modeStore, secondKey))?.waitUntilMs).toBe(NOW + 1);
    const modeBeforeReset = await recoverFollowUpCiHolds(
      recoverOpts(modeStore, modeApi, { enqueue: () => ({ key: "k", queued: true }) }, resetAt - 1000)
    );
    expect(modeBeforeReset).toEqual({ checked: 0, released: 0, rearmed: 0, dropped: 0 });
    expect(modeBase.calls.getPR).toBe(1);

    const snapshotStore = new MemoryReviewJobStore();
    const snapshotKey = "follow-up:o/r#100:snapshot-limit";
    await seedHold(snapshotStore, { jobKey: snapshotKey, waitUntilMs: NOW });
    const snapshotBase = makeApi({ ci: "success" });
    let snapshotFileReads = 0;
    const snapshotApi = {
      ...snapshotBase.api,
      getRepoFile: async () => {
        snapshotFileReads++;
        if (snapshotFileReads > 2) throw rateLimitError();
        return { found: false };
      },
    };
    const snapshotStopped = await recoverFollowUpCiHolds(
      recoverOpts(snapshotStore, snapshotApi, { enqueue: () => ({ key: "k", queued: true }) }, NOW)
    );
    expect(snapshotStopped).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
    expect(snapshotFileReads).toBe(3);
    expect(snapshotBase.calls.getPR).toBe(1);
    expect((await findFollowUpCiHold(snapshotStore, snapshotKey))?.waitUntilMs).toBe(resetAt);
    const snapshotBeforeReset = await recoverFollowUpCiHolds(
      recoverOpts(snapshotStore, snapshotApi, { enqueue: () => ({ key: "k", queued: true }) }, resetAt - 1000)
    );
    expect(snapshotBeforeReset).toEqual({ checked: 0, released: 0, rearmed: 0, dropped: 0 });
    expect(snapshotBase.calls.getPR).toBe(1);
  }, 20000);

  test("recovery resolves the repository default branch once per pass for settings and release", async () => {
    const store = new MemoryReviewJobStore();
    const firstKey = followUpHoldKey("o", "r", 100, HEAD);
    const secondKey = followUpHoldKey("o", "r", 101, HEAD);
    await seedHold(store, { jobKey: firstKey, prNumber: 100, waitUntilMs: NOW });
    await seedHold(store, {
      jobKey: secondKey,
      prNumber: 101,
      delivery: "followup-2",
      waitUntilMs: NOW,
    });
    const base = makeApi({ ci: "success", pr: { base: { ref: "release", sha: "c".repeat(40) } } });
    let repoReads = 0;
    const fileRefs: string[] = [];
    const api = {
      ...base.api,
      getRepo: async (owner: string, repo: string) => {
        if (owner === "o" && repo === "r") repoReads++;
        return { default_branch: "main" };
      },
      getRepoFile: async (_owner: string, _repo: string, _path: string, ref: string) => {
        fileRefs.push(ref);
        return { found: false };
      },
    };
    const jobs: IssueJob[] = [];
    const summary = await recoverFollowUpCiHolds(
      recoverOpts(
        store,
        api,
        {
          enqueue: (job: IssueJob) => {
            jobs.push(job);
            return store.enqueueIssue(job);
          },
        },
        NOW,
        { defaultBranch: undefined }
      )
    );
    expect(summary).toEqual({ checked: 2, released: 2, rearmed: 0, dropped: 0 });
    expect(repoReads).toBe(1);
    expect(jobs.map((job) => job.defaultBranch)).toEqual(["main", "main"]);
    expect(new Set(fileRefs)).toEqual(new Set(["main"]));
  }, 20000);

  test("recognized 403 limits in recovery side reads stop the pass and honor Retry-After", async () => {
    const retryAfterMs = 120_000;
    const resetAt = NOW + retryAfterMs;
    const limited = () =>
      attachGithubRateLimitInfo(
        new Error("GitHub API GET /repos/o/r → 403: secondary rate limit"),
        githubRateLimitInfoFromParts({
          status: 403,
          headers: { retryAfter: String(retryAfterMs / 1000), remaining: "0" },
          body: "secondary rate limit",
          nowMs: NOW,
        })
      );
    let caseIndex = 0;
    async function expectStopped(configure: (api: Record<string, unknown>) => void): Promise<void> {
      const store = new MemoryReviewJobStore();
      const key = `follow-up:o/r#100:side-limit-${caseIndex++}`;
      await seedHold(store, { jobKey: key, waitUntilMs: NOW });
      const base = makeApi({ ci: "success" });
      const api: Record<string, unknown> = { ...base.api };
      configure(api);
      const summary = await recoverFollowUpCiHolds(
        recoverOpts(store, api, { enqueue: () => ({ key: "k", queued: true }) }, NOW, { defaultBranch: undefined })
      );
      expect(summary).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
      expect((await findFollowUpCiHold(store, key))?.waitUntilMs).toBe(resetAt);
      expect(await store.listInflight(10)).toHaveLength(0);
    }

    let fileReads = 0;
    await expectStopped((api) => {
      api.getPRFiles = async () => {
        fileReads++;
        throw limited();
      };
    });
    expect(fileReads).toBe(1);

    let ownerReads = 0;
    await expectStopped((api) => {
      api.getRepoFile = async (_owner: string, repo: string) => {
        if (repo !== ".jumi") return { found: false };
        ownerReads++;
        throw limited();
      };
    });
    expect(ownerReads).toBe(1);

    let permissionReads = 0;
    await expectStopped((api) => {
      api.listIssueComments = async () => [
        {
          id: 11,
          body: "Please fix the typo in README",
          user: { login: "writer" },
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ];
      api.getCollaboratorPermission = async () => {
        permissionReads++;
        throw limited();
      };
    });
    expect(permissionReads).toBe(1);

    const baseSha = "c".repeat(40);
    let baseReads = 0;
    await expectStopped((api) => {
      api.listCommitStatuses = async (_owner: string, _repo: string, sha: string) => {
        if (sha === baseSha) {
          baseReads++;
          throw limited();
        }
        return [{ id: 1, context: "build", state: "failure" }];
      };
      api.listCheckRuns = async (_owner: string, _repo: string, sha: string) => {
        if (sha === baseSha) return [];
        return [{ id: 2, context: "test", state: "failure", conclusion: "failure" }];
      };
    });
    expect(baseReads).toBe(1);

    let targetRepoReads = 0;
    await expectStopped((api) => {
      api.getRepo = async (owner: string, repo: string) => {
        if (owner === "o" && repo === "r") {
          targetRepoReads++;
          throw limited();
        }
        return { default_branch: "main" };
      };
    });
    expect(targetRepoReads).toBe(1);
  }, 20000);

  test("retired, marker and durable-consumed holds clear their repo-mutex sit", async () => {
    const retireStore = new MemoryReviewJobStore();
    const retireSits = new MemoryRouterSitStore();
    await retireSits.remember("o", "r", 12, "repo-mutex");
    await seedHold(retireStore, { waitUntilMs: NOW });
    const changed = makeApi({
      ci: "pending",
      pr: { head: { sha: "d".repeat(40), ref: "feature", repo: { full_name: "o/r" } } },
    });
    const retired = await recoverFollowUpCiHolds(
      recoverOpts(retireStore, changed.api, { enqueue: () => ({ key: "k", queued: true }) }, NOW, { sits: retireSits })
    );
    expect(retired).toEqual({ checked: 1, released: 0, rearmed: 0, dropped: 1 });
    expect(await retireSits.get("o", "r", 12)).toBeUndefined();

    const markerStore = new MemoryReviewJobStore();
    const markerSits = new MemoryRouterSitStore();
    await markerSits.remember("o", "r", 12, "repo-mutex");
    await seedHold(markerStore, { waitUntilMs: NOW, delivery: FOLLOWUP_CI_HOLD_RETIRE_MARKER });
    const marked = await recoverFollowUpCiHolds(
      recoverOpts(markerStore, makeApi({ ci: "success" }).api, { enqueue: () => ({ key: "k", queued: true }) }, NOW, {
        sits: markerSits,
      })
    );
    expect(marked).toEqual({ checked: 1, released: 0, rearmed: 0, dropped: 1 });
    expect(await markerSits.get("o", "r", 12)).toBeUndefined();

    const consumeStore = new MemoryReviewJobStore();
    const consumeSits = new MemoryRouterSitStore();
    await consumeSits.remember("o", "r", 12, "repo-mutex");
    const key = followUpHoldKey("o", "r", 100, HEAD);
    await seedHold(consumeStore, { jobKey: key, waitUntilMs: NOW, delivery: "followup-durable" });
    await consumeStore.enqueueIssue({
      ...partialJob(),
      delivery: "followup-durable",
      receivedAt: new Date(NOW).toISOString(),
    });
    const consumed = await recoverFollowUpCiHolds(
      recoverOpts(consumeStore, makeApi({ ci: "success" }).api, { enqueue: () => ({ key: "k", queued: true }) }, NOW, {
        sits: consumeSits,
      })
    );
    expect(consumed).toEqual({ checked: 1, released: 0, rearmed: 0, dropped: 0 });
    expect(await consumeSits.get("o", "r", 12)).toBeUndefined();
    expect(await findFollowUpCiHold(consumeStore, key)).toBeUndefined();
  }, 20000);

  test("legacy recovery retains when the default branch cannot be read", async () => {
    const store = new MemoryReviewJobStore();
    await seedHold(store, { waitUntilMs: NOW });
    const base = makeApi({ ci: "success", pr: { base: { ref: "release", sha: "c".repeat(40) } } });
    const api = {
      ...base.api,
      getRepo: async () => {
        throw new Error("GitHub API GET /repos/o/r → 500: server error");
      },
    };
    const jobs: IssueJob[] = [];
    const summary = await recoverFollowUpCiHolds(
      recoverOpts(
        store,
        api,
        {
          enqueue: (job: IssueJob) => {
            jobs.push(job);
            return { key: "k", queued: true };
          },
        },
        NOW,
        { harnessMode: "legacy", defaultBranch: undefined }
      )
    );
    expect(summary).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
    expect(jobs).toHaveLength(0);
    expect((await findFollowUpCiHold(store, followUpHoldKey("o", "r", 100, HEAD)))?.waitUntilMs).toBe(
      NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS
    );
  }, 20000);

  test("ambiguous hold refresh with a stale row returns a replayable 503", async () => {
    let failRefresh = true;
    const store = holdTableStore((q) => (failRefresh && /^INSERT INTO followup_ci_holds/i.test(q) ? "throw" : "pass"));
    const key = followUpHoldKey("o", "r", 100, HEAD);
    failRefresh = false;
    await insertFollowUpCiHoldIfMissing(store, {
      jobKey: key,
      owner: "o",
      repo: "r",
      prNumber: 100,
      issueNumber: 12,
      headSha: HEAD,
      delivery: "stale-delivery",
      generation: 0,
      firstSeenMs: NOW - 60_000,
      waitUntilMs: NOW - 1_000,
    });
    failRefresh = true;
    (store as unknown as { readIssueSkipLatch: () => Promise<{ generation: number }> }).readIssueSkipLatch =
      async () => ({ generation: 1 });
    const api = makeApi({ ci: "pending" }).api;
    const jobs: IssueJob[] = [];
    const opts = (delivery: string) => ({
      holdStore: store,
      workerQueue: {
        enqueue: (job: IssueJob) => {
          jobs.push(job);
          return { key: "k", queued: true };
        },
      },
      api: api as never,
      jobs: [partialJob()],
      payloadHeadSha: HEAD,
      payloadHeadBranch: "feature",
      policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
      logger: () => undefined,
      home: "/tmp/jumi-hold-recovery-test",
      forgeKind: "github",
      defaultBranch: "main",
      delivery: `delivery-${delivery}`,
      followupDelivery: delivery,
      receivedAt: new Date(NOW).toISOString(),
      nowMs: NOW,
      decideHold: async () => ({
        hold: true as const,
        holdKey: key,
        waitUntilMs: NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS,
        waitMarker: "followup-ci-wait-pending:1",
        firstSeenMs: NOW,
      }),
      sleep: async () => {},
    });
    const first = await enqueueWorkflowFollowUpsWithHold(opts("followup-fresh") as never);
    expect(first.status).toBe(503);
    expect(jobs).toHaveLength(0);
    expect(await findFollowUpCiHold(store, key)).toMatchObject({ delivery: "stale-delivery", generation: 0 });

    failRefresh = false;
    const retried = await enqueueWorkflowFollowUpsWithHold(opts("followup-fresh") as never);
    expect(retried.status).toBe(202);
    expect(await retried.json()).toMatchObject({ queued: false, waiting: true, key });
    expect(await findFollowUpCiHold(store, key)).toMatchObject({
      delivery: "followup-fresh",
      generation: 1,
      waitUntilMs: NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS,
    });
  }, 20000);

  test("gone hold delivery only releases when a durable wake exists", async () => {
    const key = followUpHoldKey("o", "r", 100, HEAD);
    const hold = {
      jobKey: key,
      owner: "o",
      repo: "r",
      prNumber: 100,
      issueNumber: 12,
      headSha: HEAD,
      delivery: "followup-old",
      generation: 0,
      firstSeenMs: NOW,
      waitUntilMs: NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS,
    };
    const job: IssueJob = {
      ...partialJob(),
      delivery: "followup-new",
      receivedAt: new Date(NOW).toISOString(),
    };
    const makeStore = (durable: boolean) => {
      const store = holdTableStore((q) => (/UPDATE followup_ci_holds SET delivery/.test(q) ? "throw" : "pass"));
      if (durable) {
        (store as unknown as { listRowsForNumber: () => Promise<unknown[]> }).listRowsForNumber = async () => [
          { jobKey: key, delivery: "followup-new" },
        ];
      }
      return store;
    };
    const attempts: IssueJob[] = [];
    const workerQueue = {
      enqueue: (queuedJob: IssueJob) => {
        attempts.push(queuedJob);
        return { key: "k", queued: true };
      },
    };
    const noWake = await releaseHoldDurably({
      store: makeStore(false),
      workerQueue,
      hold,
      job,
      logger: () => undefined,
      nowMs: NOW,
    });
    expect(noWake.status).toBe("error");
    expect(noWake.holdDeleted).toBe(false);
    expect(attempts).toHaveLength(0);

    const durableWake = await releaseHoldDurably({
      store: makeStore(true),
      workerQueue,
      hold,
      job,
      logger: () => undefined,
      nowMs: NOW,
    });
    expect(durableWake).toMatchObject({ status: "released", queued: false, holdDeleted: true });
    expect(attempts).toHaveLength(0);
  }, 20000);

  test("uncertain delete that rereads gone counts as deleted and clears the repo-mutex sit", async () => {
    const key = followUpHoldKey("o", "r", 100, HEAD);
    const hold = {
      jobKey: key,
      owner: "o",
      repo: "r",
      prNumber: 100,
      issueNumber: 12,
      headSha: HEAD,
      delivery: "followup-1",
      generation: 0,
      firstSeenMs: NOW,
      waitUntilMs: NOW,
    };
    const makeStore = () => {
      let deleteSeen = false;
      let readsAfterDelete = 0;
      return holdTableStore((q) => {
        if (/^DELETE FROM followup_ci_holds/i.test(q)) {
          deleteSeen = true;
          return "pass";
        }
        if (deleteSeen && /FROM followup_ci_holds WHERE job_key = \$1/i.test(q)) {
          readsAfterDelete++;
          if (readsAfterDelete === 1) return "throw";
        }
        return "pass";
      });
    };

    const retireStore = makeStore();
    await insertFollowUpCiHoldIfMissing(retireStore, hold);
    expect(await retireHoldDurably(retireStore, hold, NOW, () => undefined)).toBe("deleted");

    const releaseStore = makeStore();
    await insertFollowUpCiHoldIfMissing(releaseStore, hold);
    (releaseStore as unknown as { listRowsForNumber: () => Promise<unknown[]> }).listRowsForNumber = async () => [
      { jobKey: key, delivery: "followup-1" },
    ];
    const sitStore = new MemoryRouterSitStore();
    await sitStore.remember("o", "r", 12, "repo-mutex");
    const response = await enqueueWorkflowFollowUpsWithHold(
      webhookReleaseOpts(
        releaseStore,
        makeApi({ ci: "success" }).api,
        { enqueue: (job: IssueJob) => releaseStore.enqueueIssue(job) },
        "followup-1",
        { sits: sitStore }
      ) as never
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ queued: false, key });
    expect(await findFollowUpCiHold(releaseStore, key)).toBeUndefined();
    expect(await sitStore.get("o", "r", 12)).toBeUndefined();
  }, 20000);

  function pausingHoldStore(
    store: ReturnType<typeof holdTableStore>,
    pauseOn: (query: string) => boolean
  ): { selected: Promise<void>; resume: () => void } {
    const sql = (store as unknown as { sql: { unsafe: (query: string, params?: unknown[]) => Promise<unknown> } }).sql;
    const original = sql.unsafe;
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let markSelected: () => void = () => {};
    const selected = new Promise<void>((resolve) => {
      markSelected = resolve;
    });
    let paused = false;
    sql.unsafe = async (query: string, params?: unknown[]) => {
      const result = await original(query, params);
      if (!paused && pauseOn(query.trim())) {
        paused = true;
        markSelected();
        await gate;
      }
      return result;
    };
    return { selected, resume: () => releaseGate() };
  }

  function recordingQueue(store: MemoryReviewJobStore) {
    const calls: IssueJob[] = [];
    return {
      calls,
      queue: {
        enqueue: (job: IssueJob) => {
          calls.push(job);
          return store.enqueueIssue(job);
        },
      },
    };
  }

  function holdRefreshOpts(
    store: object,
    api: unknown,
    workerQueue: { enqueue: (job: IssueJob) => unknown },
    followupDelivery: string,
    nowMs: number,
    waitUntilMs: number,
    firstSeenMs: number
  ) {
    const holdKey = followUpHoldKey("o", "r", 100, HEAD);
    return {
      holdStore: store,
      workerQueue: workerQueue as never,
      api: api as never,
      jobs: [partialJob()],
      payloadHeadSha: HEAD,
      payloadHeadBranch: "feature",
      policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
      logger: () => undefined,
      home: "/tmp/jumi-hold-recovery-test",
      forgeKind: "github",
      defaultBranch: "main",
      delivery: `delivery-${followupDelivery}`,
      followupDelivery,
      receivedAt: new Date(nowMs).toISOString(),
      nowMs,
      decideHold: async () => ({
        hold: true as const,
        holdKey,
        waitUntilMs,
        waitMarker: `followup-ci-wait-pending:${firstSeenMs}`,
        firstSeenMs,
      }),
      sleep: async () => {},
    };
  }

  test("same-generation refresh survives stale recovery rescheduling and release cleanup", async () => {
    const key = followUpHoldKey("o", "r", 100, HEAD);
    const refreshedAt = NOW + 1000;
    const refreshedWait = refreshedAt + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS;
    const listQuery = (q: string) => /FROM followup_ci_holds WHERE wait_until_ms <= \$1::bigint/i.test(q);

    const pendingStore = holdTableStore();
    await seedHold(pendingStore, { jobKey: key, waitUntilMs: NOW });
    const pendingApi = makeApi({ ci: "pending" }).api;
    const pending = recordingQueue(pendingStore);
    const pendingPause = pausingHoldStore(pendingStore, listQuery);
    const pendingRecovery = recoverFollowUpCiHolds(recoverOpts(pendingStore, pendingApi, pending.queue, NOW));
    await pendingPause.selected;
    const pendingRefresh = await enqueueWorkflowFollowUpsWithHold(
      holdRefreshOpts(
        pendingStore,
        pendingApi,
        pending.queue,
        "followup-pending-refresh",
        refreshedAt,
        refreshedWait,
        refreshedAt
      ) as never
    );
    expect(pendingRefresh.status).toBe(202);
    expect(await pendingRefresh.json()).toMatchObject({ waiting: true, key });
    pendingPause.resume();
    expect(await pendingRecovery).toEqual({ checked: 1, released: 0, rearmed: 0, dropped: 0 });
    expect(await findFollowUpCiHold(pendingStore, key)).toMatchObject({
      generation: 0,
      delivery: "followup-pending-refresh",
      firstSeenMs: refreshedAt,
      waitUntilMs: refreshedWait,
    });
    expect(pending.calls).toHaveLength(0);
    expect(await pendingStore.listInflight(10)).toHaveLength(0);
    expect(await pendingStore.wakeCauses.list(key)).toHaveLength(0);

    const settledStore = holdTableStore();
    await seedHold(settledStore, { jobKey: key, waitUntilMs: NOW });
    const settledSits = new MemoryRouterSitStore();
    await settledSits.remember("o", "r", 12, "repo-mutex");
    const settledApi = makeApi({ ci: "success" }).api;
    const settled = recordingQueue(settledStore);
    const settledPause = pausingHoldStore(settledStore, listQuery);
    const settledRecovery = recoverFollowUpCiHolds(
      recoverOpts(settledStore, settledApi, settled.queue, NOW, { sits: settledSits })
    );
    await settledPause.selected;
    const settledRefresh = await enqueueWorkflowFollowUpsWithHold(
      holdRefreshOpts(
        settledStore,
        settledApi,
        settled.queue,
        "followup-settled-refresh",
        refreshedAt,
        refreshedWait,
        refreshedAt
      ) as never
    );
    expect(settledRefresh.status).toBe(202);
    settledPause.resume();
    expect(await settledRecovery).toEqual({ checked: 1, released: 0, rearmed: 0, dropped: 0 });
    expect(await findFollowUpCiHold(settledStore, key)).toMatchObject({
      generation: 0,
      delivery: "followup-settled-refresh",
      firstSeenMs: refreshedAt,
      waitUntilMs: refreshedWait,
    });
    expect(settled.calls).toHaveLength(0);
    expect(await settledStore.listInflight(10)).toHaveLength(0);
    expect(await settledStore.wakeCauses.list(key)).toHaveLength(0);
    expect(await settledSits.get("o", "r", 12)).toBeDefined();

    // Adjacent owned-hold release through the same queue enqueues exactly one job.
    const ownedRelease = await recoverFollowUpCiHolds(
      recoverOpts(settledStore, settledApi, settled.queue, refreshedWait, { sits: settledSits })
    );
    expect(ownedRelease).toEqual({ checked: 1, released: 1, rearmed: 0, dropped: 0 });
    expect(settled.calls).toHaveLength(1);
    expect(await findFollowUpCiHold(settledStore, key)).toBeUndefined();
    expect(await settledStore.listInflight(10)).toHaveLength(1);
    expect(await settledSits.get("o", "r", 12)).toBeUndefined();
  }, 20000);

  test("same-generation refresh during release wake checks skips the stale enqueue", async () => {
    const key = followUpHoldKey("o", "r", 100, HEAD);
    const refreshedAt = NOW + 1000;
    const refreshedWait = refreshedAt + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS;
    const store = holdTableStore();
    await seedHold(store, { jobKey: key, waitUntilMs: NOW });
    const api = makeApi({ ci: "success" }).api;
    const originalList = store.listRowsForNumber.bind(store);
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let markPaused: () => void = () => {};
    const paused = new Promise<void>((resolve) => {
      markPaused = resolve;
    });
    let reads = 0;
    store.listRowsForNumber = async (owner: string, repo: string, number: number, limit?: number) => {
      const rows = await originalList(owner, repo, number, limit);
      reads++;
      if (reads === 2) {
        markPaused();
        await gate;
      }
      return rows;
    };
    const { calls, queue } = recordingQueue(store);
    const recovery = recoverFollowUpCiHolds(recoverOpts(store, api, queue, NOW));
    await paused;
    const refresh = await enqueueWorkflowFollowUpsWithHold(
      holdRefreshOpts(store, api, queue, "followup-enqueue-refresh", refreshedAt, refreshedWait, refreshedAt) as never
    );
    expect(refresh.status).toBe(202);
    expect(await refresh.json()).toMatchObject({ queued: false, waiting: true, key });
    releaseGate();
    expect(await recovery).toEqual({ checked: 1, released: 0, rearmed: 0, dropped: 0 });
    expect(await findFollowUpCiHold(store, key)).toMatchObject({
      generation: 0,
      delivery: "followup-enqueue-refresh",
      firstSeenMs: refreshedAt,
      waitUntilMs: refreshedWait,
    });
    expect(calls).toHaveLength(0);
    expect(await store.listInflight(10)).toHaveLength(0);
    expect(await store.wakeCauses.list(key)).toHaveLength(0);

    // Adjacent owned-hold release through the same queue enqueues exactly one job.
    const ownedRelease = await recoverFollowUpCiHolds(recoverOpts(store, api, queue, refreshedWait));
    expect(ownedRelease).toEqual({ checked: 1, released: 1, rearmed: 0, dropped: 0 });
    expect(calls).toHaveLength(1);
    expect(await findFollowUpCiHold(store, key)).toBeUndefined();
    expect(await store.listInflight(10)).toHaveLength(1);
  }, 20000);

  test("conditional hold mutations reject a stale observed row without touching the refresh", async () => {
    const store = new MemoryReviewJobStore();
    const key = followUpHoldKey("o", "r", 100, HEAD);
    const observed = {
      jobKey: key,
      owner: "o",
      repo: "r",
      prNumber: 100,
      issueNumber: 12,
      headSha: HEAD,
      delivery: "followup-old",
      generation: 0,
      firstSeenMs: NOW,
      waitUntilMs: NOW,
    };
    const refreshed = {
      ...observed,
      delivery: "followup-refreshed",
      firstSeenMs: NOW + 1000,
      waitUntilMs: NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS,
    };
    expect(await insertFollowUpCiHoldIfMissing(store, observed)).toBe(true);
    expect(await insertFollowUpCiHoldIfMissing(store, refreshed, true)).toBe(false);
    expect(await deleteFollowUpCiHold(store, observed)).toBe("stale");
    expect(await rearmFollowUpCiHold(store, observed, NOW + 60_000)).toBe("stale");
    expect(await setFollowUpCiHoldDelivery(store, observed, FOLLOWUP_CI_HOLD_RETIRE_MARKER)).toBe("stale");
    expect(await findFollowUpCiHold(store, key)).toMatchObject(refreshed);
    expect(await deleteFollowUpCiHold(store, refreshed)).toBe("matched");
    expect(await findFollowUpCiHold(store, key)).toBeUndefined();
  });
});
