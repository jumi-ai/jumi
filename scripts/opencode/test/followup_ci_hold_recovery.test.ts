import { describe, expect, test } from "bun:test";
import {
  findFollowUpCiHold,
  followUpHoldKey,
  insertFollowUpCiHoldIfMissing,
  listFollowUpCiHolds,
} from "../src/followup_ci_hold.ts";
import { enqueueWorkflowFollowUpsWithHold, recoverFollowUpCiHolds } from "../src/followup_ci_hold_router.ts";
import { FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS, FOLLOWUP_CI_HOLD_MAX_DELAY_MS } from "../src/followup_ci_hold_schedule.ts";
import { attachGithubRateLimitInfo, githubRateLimitInfoFromParts } from "../src/github_rate_limit.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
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
    getPR: async () => {
      calls.getPR++;
      return openPr(opts.pr);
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

/** SQL-backed hold simulation with injectable write failures and a memory ledger. */
function makeSqlHoldStore(
  holds: Map<string, Record<string, unknown>>,
  fail: (query: string, params: unknown[]) => boolean = () => false
) {
  const memory = new MemoryReviewJobStore();
  const sql = {
    unsafe: async (query: string, params: unknown[] = []) => {
      const q = query.trim();
      if (fail(q, params)) throw new Error("hold storage failed");
      if (/^INSERT INTO followup_ci_holds/i.test(q)) {
        const jobKey = String(params[0]);
        if (!holds.has(jobKey)) {
          holds.set(jobKey, {
            job_key: jobKey,
            owner: params[1],
            repo: params[2],
            pr_number: params[3],
            issue_number: params[4],
            head_sha: params[5],
            delivery: params[6],
            generation: params[7],
            first_seen_ms: params[8],
            wait_until_ms: params[9],
          });
        }
        return [];
      }
      if (/SELECT .* FROM followup_ci_holds WHERE job_key = \$1/i.test(q)) {
        const row = holds.get(String(params[0]));
        return row ? [{ ...row }] : [];
      }
      if (/SELECT .* FROM followup_ci_holds WHERE wait_until_ms <= \$1/i.test(q)) {
        return [...holds.values()]
          .filter((row) => Number(row.wait_until_ms) <= Number(params[0]))
          .sort(
            (a, b) =>
              Number(a.wait_until_ms) - Number(b.wait_until_ms) ||
              Number(a.first_seen_ms) - Number(b.first_seen_ms) ||
              String(a.job_key).localeCompare(String(b.job_key))
          )
          .slice(0, Number(params[1]))
          .map((row) => ({ ...row }));
      }
      if (/UPDATE followup_ci_holds SET wait_until_ms = \$2/i.test(q)) {
        const row = holds.get(String(params[0]));
        if (row) row.wait_until_ms = params[1];
      }
      if (/UPDATE followup_ci_holds SET delivery = \$2/i.test(q)) {
        const row = holds.get(String(params[0]));
        if (row) row.delivery = params[1];
      }
      if (/^DELETE FROM followup_ci_holds/i.test(q)) {
        holds.delete(String(params[0]));
      }
      return [];
    },
  };
  return {
    memory,
    holdStore: {
      sql,
      wakeCauses: memory.wakeCauses,
      listRowsForNumber: memory.listRowsForNumber.bind(memory),
      listInflight: memory.listInflight.bind(memory),
      readIssueSkipLatch: memory.readIssueSkipLatch.bind(memory),
    },
  };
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
    expect((await racedStore.wakeCauses.list(key)).filter((cause) => cause.state === "pending")).toHaveLength(1);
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

  test("uncertain delivery or delete write stays one release after restart", async () => {
    const key = followUpHoldKey("o", "r", 100, HEAD);
    const { api } = makeApi({ ci: "success" });

    // Delivery write fails and rereads old delivery: no enqueue, hold retained.
    const holds1 = new Map<string, Record<string, unknown>>();
    let failDelivery = true;
    const first = makeSqlHoldStore(
      holds1,
      (q) => failDelivery && /UPDATE followup_ci_holds SET delivery = \$2/i.test(q)
    );
    await seedHold(first.holdStore, {
      jobKey: key,
      delivery: "followup-old",
      waitUntilMs: NOW + FOLLOWUP_CI_HOLD_MAX_DELAY_MS,
    });
    const jobs: IssueJob[] = [];
    const queue = {
      enqueue: (job: IssueJob) => {
        jobs.push(job);
        return first.memory.enqueueIssue(job);
      },
    };
    const firstResponse = await enqueueWorkflowFollowUpsWithHold(
      webhookReleaseOpts(first.holdStore, api, queue, "followup-new") as never
    );
    expect(firstResponse.status).toBe(202);
    expect(await firstResponse.json()).toMatchObject({ queued: false, waiting: true, key });
    expect(jobs).toHaveLength(0);
    const held = await findFollowUpCiHold(first.holdStore, key);
    expect(held?.delivery).toBe("followup-old");
    expect(held?.waitUntilMs).toBe(NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS);

    failDelivery = false;
    const retried = await enqueueWorkflowFollowUpsWithHold(
      webhookReleaseOpts(first.holdStore, api, queue, "followup-new") as never
    );
    expect(await retried.json()).toMatchObject({ queued: true });
    expect(jobs).toHaveLength(1);
    expect(await findFollowUpCiHold(first.holdStore, key)).toBeUndefined();
    expect(await first.memory.listInflight(10)).toHaveLength(1);

    // Durable wake with a failed hold delete: a restarted router consumes the
    // persisted release delivery instead of enqueueing a second wake.
    const holds2 = new Map<string, Record<string, unknown>>();
    let failDelete = true;
    const second = makeSqlHoldStore(holds2, (q) => failDelete && /^DELETE FROM followup_ci_holds/i.test(q));
    await seedHold(second.holdStore, {
      jobKey: key,
      delivery: "followup-old",
      waitUntilMs: NOW + FOLLOWUP_CI_HOLD_MAX_DELAY_MS,
    });
    const jobs2: IssueJob[] = [];
    const queue2 = {
      enqueue: (job: IssueJob) => {
        jobs2.push(job);
        return second.memory.enqueueIssue(job);
      },
    };
    const released = await enqueueWorkflowFollowUpsWithHold(
      webhookReleaseOpts(second.holdStore, api, queue2, "followup-new") as never
    );
    expect(released.status).toBe(202);
    expect(await released.json()).toMatchObject({ queued: true });
    expect(jobs2).toHaveLength(1);
    const leftover = await findFollowUpCiHold(second.holdStore, key);
    expect(leftover?.delivery).toBe("followup-new");
    failDelete = false;
    const recovered = await recoverFollowUpCiHolds(recoverOpts(second.holdStore, api, queue2, leftover!.waitUntilMs));
    expect(recovered).toEqual({ checked: 1, released: 0, rearmed: 0, dropped: 0 });
    expect(jobs2).toHaveLength(1);
    expect(await second.memory.listInflight(10)).toHaveLength(1);
    expect(await findFollowUpCiHold(second.holdStore, key)).toBeUndefined();
  }, 20000);

  test("failed release/defer writes back off instead of retrying every tick", async () => {
    const holds = new Map<string, Record<string, unknown>>();
    let failWrites = true;
    const { holdStore } = makeSqlHoldStore(
      holds,
      (q) => failWrites && /followup_ci_holds/i.test(q) && /(WHERE job_key = \$1|SET wait_until_ms)/i.test(q)
    );
    const key = followUpHoldKey("o", "r", 100, HEAD);
    await insertFollowUpCiHoldIfMissing(holdStore, {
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
    });
    const { api, calls } = makeApi({ ci: "success" });
    const queue = { enqueue: async () => ({ key: "k", queued: true }) };
    const first = await recoverFollowUpCiHolds(recoverOpts(holdStore, api, queue, NOW));
    expect(first).toEqual({ checked: 1, released: 0, rearmed: 0, dropped: 0 });
    expect(calls.getPR).toBe(1);

    const duplicate = await recoverFollowUpCiHolds(recoverOpts(holdStore, api, queue, NOW));
    expect(duplicate).toEqual({ checked: 0, released: 0, rearmed: 0, dropped: 0 });
    expect(calls.getPR).toBe(1);

    const backedOff = await recoverFollowUpCiHolds(recoverOpts(holdStore, api, queue, NOW + 60_000));
    expect(backedOff).toEqual({ checked: 0, released: 0, rearmed: 0, dropped: 0 });
    expect(calls.getPR).toBe(1);

    const retried = await recoverFollowUpCiHolds(
      recoverOpts(holdStore, api, queue, NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS)
    );
    expect(retried).toEqual({ checked: 1, released: 0, rearmed: 0, dropped: 0 });
    expect(calls.getPR).toBe(2);
    failWrites = false;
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
});
