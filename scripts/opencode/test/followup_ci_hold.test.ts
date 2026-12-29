import { describe, expect, test } from "bun:test";
import {
  decideFollowUpCiHold,
  FOLLOWUP_CI_HOLD_FALLBACK_MS,
  findFollowUpCiHold,
  followUpHoldKey,
  insertFollowUpCiHoldIfMissing,
  listFollowUpCiHolds,
  setFollowUpCiHoldDelivery,
} from "../src/followup_ci_hold.ts";
import { FOLLOWUP_CI_HOLD_RETIRE_MARKER } from "../src/followup_ci_hold_release.ts";
import { enqueueWorkflowFollowUpsWithHold, recoverFollowUpCiHolds } from "../src/followup_ci_hold_router.ts";
import { FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS, FOLLOWUP_CI_HOLD_MAX_DELAY_MS } from "../src/followup_ci_hold_schedule.ts";
import { MemoryReviewJobStore, WORKER_JOB_KINDS } from "../src/review_jobs.ts";
import { workerMailboxApi } from "../src/server_mailbox.ts";
import { MemorySkipLatchStore } from "../src/skip_latches.ts";
import type { IssueJob } from "../src/types.ts";
import { createWorkerFetchHandler } from "../src/worker_server.ts";
import {
  encodeJson,
  makeIssueJob,
  makeRepo,
  makeUser,
  makeWorkerConfig,
  makeWorkflowJobPayload,
  signBody,
} from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";

const HEAD = "a".repeat(40);
const NOW = 1_700_000_000_000;

type PartialFollowUp = Omit<IssueJob, "delivery" | "receivedAt">;

function partial(overrides: Partial<PartialFollowUp> = {}): PartialFollowUp {
  return {
    owner: "o",
    repo: "r",
    issueNumber: 12,
    action: "completed",
    title: "",
    body: "",
    htmlUrl: "",
    issueUpdatedAt: new Date(NOW).toISOString(),
    defaultBranch: "main",
    cloneUrl: "",
    mode: "follow-up",
    prNumber: 100,
    headSha: HEAD,
    trigger: { event: "workflow_job", sender: "workflow_job" },
    ...overrides,
  };
}

function openPr(owner: string, repo: string, prNumber: number) {
  return {
    number: prNumber,
    state: "open",
    merged: false,
    draft: false,
    title: "Fix the thing",
    body: "Fixes #12",
    user: { login: "jumi[bot]" },
    labels: [],
    head: { sha: HEAD, ref: "feature", repo: { full_name: `${owner}/${repo}` } },
    base: { ref: "main", sha: "c".repeat(40) },
  };
}

describe("ordinary follow-up CI hold", () => {
  test("pending sibling holds with no worker enqueue while settled sibling releases one evaluation", async () => {
    const holdStore = new MemoryReviewJobStore();
    const enqueued: IssueJob[] = [];
    const logs: string[] = [];
    const logger = (message: string) => {
      logs.push(message);
    };
    const api = {
      getPR: async (owner: string, repo: string, prNumber: number) => openPr(owner, repo, prNumber),
      listCheckRuns: async () => ({}),
      getIssue: async () => ({ state: "open", labels: [{ name: "jumi" }] }),
    };
    const workerQueue = {
      enqueue: (job: IssueJob) => {
        enqueued.push(job);
        return holdStore.enqueueIssue(job);
      },
    };
    const holdKey = followUpHoldKey("o", "r", 100, HEAD);
    let calls = 0;
    const decideHold = async () => {
      calls++;
      if (calls === 1) {
        return {
          hold: true as const,
          holdKey,
          waitUntilMs: NOW + 60_000,
          waitMarker: "followup-ci-wait-pending:1",
          firstSeenMs: NOW,
        };
      }
      return { hold: false as const, reason: "settled CI with unhandled failure keeps today's behavior" };
    };

    const base = {
      holdStore: holdStore as object,
      workerQueue,
      api: api as never,
      payloadHeadSha: HEAD,
      payloadHeadBranch: "feature",
      policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
      logger,
      home: "/tmp",
      forgeKind: "github",
      defaultBranch: "main",
      receivedAt: new Date(NOW).toISOString(),
      nowMs: NOW,
      decideHold: decideHold as never,
      sleep: async () => {},
    };

    // First sibling: pending CI, no feedback -> durable wait, no worker slot.
    const held = await enqueueWorkflowFollowUpsWithHold({
      ...base,
      jobs: [partial()],
      delivery: "delivery-1",
      followupDelivery: "followup-1",
    });
    expect(held.status).toBe(202);
    const heldBody = (await held.json()) as { queued: boolean; waiting?: boolean; key?: string };
    expect(heldBody).toEqual({ queued: false, waiting: true, key: holdKey });
    expect(enqueued.length).toBe(0);
    expect(await findFollowUpCiHold(holdStore as object, holdKey)).toMatchObject({ headSha: HEAD });
    expect(logs.some((line) => line.includes(`followup-ci-hold wait ${holdKey}`))).toBe(true);

    // Second sibling on the same head: settled CI -> releases one evaluation.
    const released = await enqueueWorkflowFollowUpsWithHold({
      ...base,
      jobs: [partial()],
      delivery: "delivery-2",
      followupDelivery: "followup-2",
      nowMs: NOW + 1000,
    });
    expect(released.status).toBe(202);
    const releasedBody = (await released.json()) as { queued: boolean; waiting?: boolean; key?: string };
    expect(releasedBody.queued).toBe(true);
    expect(releasedBody.waiting).toBeUndefined();
    expect(enqueued.length).toBe(1);
    expect(enqueued[0]?.headSha).toBe(HEAD);
    expect(enqueued[0]?.mode).toBe("follow-up");
    expect(await findFollowUpCiHold(holdStore as object, holdKey)).toBeUndefined();
    expect(logs.some((line) => line.includes(`followup-ci-hold release ${holdKey}`))).toBe(true);
  });

  test("a Postgres write failure fails open instead of claiming a memory-backed wait", async () => {
    const enqueued: IssueJob[] = [];
    const logs: string[] = [];
    const holdStore = {
      sql: {
        unsafe: async (query: string) => {
          if (/SELECT generation FROM issue_skip_latches/i.test(query)) return [];
          if (/SELECT .* FROM followup_ci_holds/i.test(query)) return [];
          if (/CREATE TABLE IF NOT EXISTS followup_ci_holds/i.test(query)) return [];
          throw new Error("connection reset");
        },
      },
    };
    const api = {
      getPR: async (owner: string, repo: string, prNumber: number) => openPr(owner, repo, prNumber),
      listCheckRuns: async () => ({}),
      getIssue: async () => ({ state: "open", labels: [{ name: "jumi" }] }),
    };
    const res = await enqueueWorkflowFollowUpsWithHold({
      holdStore: holdStore as unknown as object,
      workerQueue: {
        enqueue: (job: IssueJob) => {
          enqueued.push(job);
          return { key: `ledger:${job.owner}/${job.repo}#${job.issueNumber}`, queued: true };
        },
      },
      api: api as never,
      jobs: [partial()],
      payloadHeadSha: HEAD,
      payloadHeadBranch: "feature",
      policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
      logger: (message: string) => {
        logs.push(message);
      },
      home: "/tmp",
      forgeKind: "github",
      defaultBranch: "main",
      delivery: "delivery-sql-fail",
      followupDelivery: "followup-sql-fail",
      receivedAt: new Date(NOW).toISOString(),
      nowMs: NOW,
      decideHold: (async () => ({
        hold: true as const,
        holdKey: followUpHoldKey("o", "r", 100, HEAD),
        waitUntilMs: NOW + 60_000,
        waitMarker: "followup-ci-wait-pending:1",
        firstSeenMs: NOW,
      })) as never,
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { queued: boolean; waiting?: boolean };
    expect(body.queued).toBe(true);
    expect(body.waiting).toBeUndefined();
    expect(enqueued.length).toBe(1);
    expect(logs.some((line) => line.includes("hold write failed keeps today's behavior"))).toBe(true);
  });

  test("a failed latch read falls back to ordinary admission instead of writing generation 0", async () => {
    const enqueued: IssueJob[] = [];
    const logs: string[] = [];
    const holdStore = {
      wakeCauses: { get: async () => undefined },
      listInflight: async () => [],
      readIssueSkipLatch: async () => {
        throw new Error("latch read failed");
      },
    };
    const api = {
      getPR: async (owner: string, repo: string, prNumber: number) => openPr(owner, repo, prNumber),
      listCheckRuns: async () => ({}),
      getIssue: async () => ({ state: "open", labels: [{ name: "jumi" }] }),
    };
    const res = await enqueueWorkflowFollowUpsWithHold({
      holdStore: holdStore as unknown as object,
      workerQueue: {
        enqueue: (job: IssueJob) => {
          enqueued.push(job);
          return { key: `ledger:${job.owner}/${job.repo}#${job.issueNumber}`, queued: true };
        },
      },
      api: api as never,
      jobs: [partial()],
      payloadHeadSha: HEAD,
      payloadHeadBranch: "feature",
      policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
      logger: (message: string) => {
        logs.push(message);
      },
      home: "/tmp",
      forgeKind: "github",
      defaultBranch: "main",
      delivery: "delivery-latch-fail",
      followupDelivery: "followup-latch-fail",
      receivedAt: new Date(NOW).toISOString(),
      nowMs: NOW,
      decideHold: (async () => ({
        hold: true as const,
        holdKey: followUpHoldKey("o", "r", 100, HEAD),
        waitUntilMs: NOW + 60_000,
        waitMarker: "followup-ci-wait-pending:1",
        firstSeenMs: NOW,
      })) as never,
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ queued: true });
    expect(enqueued).toHaveLength(1);
    expect(
      await findFollowUpCiHold(holdStore as unknown as object, followUpHoldKey("o", "r", 100, HEAD))
    ).toBeUndefined();
    expect(logs.some((line) => line.includes("latch read failed keeps today's behavior"))).toBe(true);
  });

  test("a hold store without durable wake readers admits ordinary instead of holding", async () => {
    const enqueued: IssueJob[] = [];
    const holdStore: Record<string, unknown> = {};
    const api = {
      getPR: async (owner: string, repo: string, prNumber: number) => openPr(owner, repo, prNumber),
      listCheckRuns: async () => ({}),
      getIssue: async () => ({ state: "open", labels: [{ name: "jumi" }] }),
    };
    const res = await enqueueWorkflowFollowUpsWithHold({
      holdStore: holdStore as object,
      workerQueue: {
        enqueue: (job: IssueJob) => {
          enqueued.push(job);
          return { key: "ledger", queued: true };
        },
      },
      api: api as never,
      jobs: [partial()],
      payloadHeadSha: HEAD,
      payloadHeadBranch: "feature",
      policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
      logger: () => undefined,
      home: "/tmp/jumi-hold-no-reader",
      forgeKind: "github",
      defaultBranch: "main",
      delivery: "delivery-no-reader",
      followupDelivery: "followup-no-reader",
      receivedAt: new Date(NOW).toISOString(),
      nowMs: NOW,
      decideHold: (async () => ({
        hold: true as const,
        holdKey: followUpHoldKey("o", "r", 100, HEAD),
        waitUntilMs: NOW + 60_000,
        waitMarker: "followup-ci-wait-pending:1",
        firstSeenMs: NOW,
      })) as never,
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ queued: true });
    expect(enqueued).toHaveLength(1);
    expect(await findFollowUpCiHold(holdStore as object, followUpHoldKey("o", "r", 100, HEAD))).toBeUndefined();
  });

  test("SQL errors propagate instead of falling back to the in-process memory map", async () => {
    const failing = {
      sql: {
        unsafe: async () => {
          throw new Error("statement timeout");
        },
      },
    };
    const hold = {
      jobKey: followUpHoldKey("o", "r", 100, HEAD),
      owner: "o",
      repo: "r",
      prNumber: 100,
      issueNumber: 12,
      headSha: HEAD,
      delivery: "d",
      generation: 0,
      firstSeenMs: NOW,
      waitUntilMs: NOW + 60_000,
    };
    await expect(insertFollowUpCiHoldIfMissing(failing as unknown as object, hold)).rejects.toThrow();
    await expect(findFollowUpCiHold(failing as unknown as object, hold.jobKey)).rejects.toThrow();
    await expect(listFollowUpCiHolds(failing as unknown as object)).rejects.toThrow();

    // The memory map stays reserved for the no-`sql` (test) store.
    const memory: Record<string, unknown> = {};
    expect(await insertFollowUpCiHoldIfMissing(memory as object, hold)).toBe(true);
    expect(await insertFollowUpCiHoldIfMissing(memory as object, hold)).toBe(false);
    expect(await findFollowUpCiHold(memory as object, hold.jobKey)).toMatchObject({ headSha: HEAD });
  });
});

describe("ordinary follow-up CI hold live predicate", () => {
  function liveApi(state: { ci: "pending" | "success" | "failure"; feedback: boolean }) {
    return {
      getPR: async (owner: string, repo: string, prNumber: number) => openPr(owner, repo, prNumber),
      getIssue: async () => ({ state: "open", labels: [{ name: "jumi" }] }),
      getRepo: async (_owner: string, _repo: string) => ({ default_branch: "main" }),
      getRepoFile: async () => ({ found: false }),
      listIssueComments: async () =>
        state.feedback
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
      listCommitStatuses: async () => [],
      listCheckRuns: async () =>
        state.ci === "pending"
          ? [{ id: 1, context: "build", state: "pending" }]
          : state.ci === "failure"
            ? [{ id: 1, context: "build", state: "failure", conclusion: "failure" }]
            : [{ id: 1, context: "build", state: "success", conclusion: "success" }],
      listActionJobs: async () => [],
      getBranch: async () => ({ protected: false }),
      listPullCommits: async () => [],
      getPRFiles: async () => [],
    };
  }

  function decideArgs(
    api: ReturnType<typeof liveApi>,
    home: string,
    nowMs = NOW
  ): Parameters<typeof decideFollowUpCiHold>[0] {
    return {
      api: api as never,
      owner: "o",
      repo: "r",
      prNumber: 100,
      issueNumber: 12,
      pr: {
        number: 100,
        head: { sha: HEAD, ref: "feature", repo: { full_name: "o/r" } },
        base: { ref: "main" },
      } as never,
      jobHeadSha: HEAD,
      jobHeadBranch: "feature",
      defaultBranch: "main",
      botUsername: "jumi[bot]",
      forgeKind: "github",
      harnessMode: "pi",
      home,
      skipLatches: new MemorySkipLatchStore() as never,
      log: () => undefined,
      nowMs,
      sleep: async () => {},
    };
  }

  async function seedActiveEscalationClaim(store: MemoryReviewJobStore): Promise<void> {
    await store.enqueueIssue(
      makeIssueJob({
        delivery: "seed-covered-worker",
        owner: "o",
        repo: "r",
        issueNumber: 12,
        prNumber: 100,
        headSha: HEAD,
        mode: "follow-up",
      })
    );
    const worker = await store.lease("seed-worker", 60_000, new Date(NOW), WORKER_JOB_KINDS);
    if (!worker) throw new Error("expected seed worker lease");
    const admitted = await store.escalations.admitEscalationReview({
      fence: { jobId: worker.id, leasedBy: "seed-worker", generation: 0 },
      owner: "o",
      repo: "r",
      prNumber: 100,
      issueNumber: 12,
      headSha: HEAD,
      check: "build",
      reason: "covered upstream",
    });
    if (admitted.status !== "admitted") throw new Error("expected active escalation claim");
    await store.markPublished(worker.id, "seed-worker", { state: "skipped", reason: "seeded" });
  }

  test("settled covered-only failure with an active claim reports settled and does not admit", async () => {
    const store = new MemoryReviewJobStore();
    await seedActiveEscalationClaim(store);
    const decision = await decideFollowUpCiHold({
      ...decideArgs(liveApi({ ci: "failure", feedback: false }), "/tmp/jumi-hold-predicate-covered"),
      detailed: true,
      escalationClaims: store.escalations,
    });
    expect(decision).toMatchObject({ hold: false, outcome: "settled" });
  });

  test("real predicate holds pending-no-feedback but admits settled and feedback-during-pending", async () => {
    const pending = await decideFollowUpCiHold(
      decideArgs(liveApi({ ci: "pending", feedback: false }), "/tmp/jumi-hold-predicate-pending")
    );
    expect(pending.hold).toBe(true);
    if (pending.hold) {
      expect(pending.holdKey).toBe(followUpHoldKey("o", "r", 100, HEAD));
      expect(pending.waitUntilMs).toBe(NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS);
    }
    expect(FOLLOWUP_CI_HOLD_FALLBACK_MS).toBe(FOLLOWUP_CI_HOLD_MAX_DELAY_MS);

    const settled = await decideFollowUpCiHold(
      decideArgs(liveApi({ ci: "success", feedback: false }), "/tmp/jumi-hold-predicate-settled")
    );
    expect(settled).toEqual({
      hold: false,
      reason:
        "no unhandled work (pi follow-up: no unhandled feedback or CI failure on live head) keeps today's behavior",
    });

    const feedback = await decideFollowUpCiHold(
      decideArgs(liveApi({ ci: "pending", feedback: true }), "/tmp/jumi-hold-predicate-feedback")
    );
    expect(feedback.hold).toBe(false);
  }, 15000);

  test("review-only and off repo modes keep ordinary admission instead of holding", async () => {
    for (const mode of ["review-only", "off"]) {
      const holdStore: Record<string, unknown> = {};
      const enqueued: IssueJob[] = [];
      const base = liveApi({ ci: "pending", feedback: false });
      const api = {
        ...base,
        getRepoFile: async (_owner: string, repo: string) =>
          repo === "r" ? { found: true, content: `mode: ${mode}\n` } : { found: false },
      };
      const res = await enqueueWorkflowFollowUpsWithHold({
        holdStore: holdStore as object,
        workerQueue: {
          enqueue: (job: IssueJob) => {
            enqueued.push(job);
            return { key: "ledger", queued: true };
          },
        },
        api: api as never,
        payloadHeadSha: HEAD,
        payloadHeadBranch: "feature",
        jobs: [partial()],
        policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
        logger: () => undefined,
        home: "/tmp/jumi-hold-mode",
        forgeKind: "github",
        defaultBranch: "main",
        delivery: `delivery-mode-${mode}`,
        followupDelivery: `followup-mode-${mode}`,
        receivedAt: new Date(NOW).toISOString(),
        nowMs: NOW,
      });
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({ queued: true });
      expect(enqueued).toHaveLength(1);
      expect(await findFollowUpCiHold(holdStore as object, followUpHoldKey("o", "r", 100, HEAD))).toBeUndefined();
    }
  }, 15000);

  test("router with the live predicate holds one wake with zero enqueues then releases on settlement", async () => {
    const holdStore = new MemoryReviewJobStore();
    const enqueued: IssueJob[] = [];
    const logs: string[] = [];
    const state: { ci: "pending" | "success"; feedback: boolean } = { ci: "pending", feedback: false };
    const api = liveApi(state);
    const workerQueue = {
      enqueue: (job: IssueJob) => {
        enqueued.push(job);
        return holdStore.enqueueIssue(job);
      },
    };
    const base = {
      holdStore: holdStore as object,
      workerQueue,
      api: api as never,
      payloadHeadSha: HEAD,
      payloadHeadBranch: "feature",
      policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
      logger: (message: string) => {
        logs.push(message);
      },
      home: "/tmp/jumi-hold-router-live",
      forgeKind: "github",
      defaultBranch: "main",
      receivedAt: new Date(NOW).toISOString(),
      sleep: async () => {},
    };
    const holdKey = followUpHoldKey("o", "r", 100, HEAD);

    const held = await enqueueWorkflowFollowUpsWithHold({
      ...base,
      jobs: [partial()],
      delivery: "delivery-live-1",
      followupDelivery: "followup-live-1",
      nowMs: NOW,
    });
    expect(held.status).toBe(202);
    expect(await held.json()).toEqual({ queued: false, waiting: true, key: holdKey });
    expect(enqueued.length).toBe(0);
    expect(await findFollowUpCiHold(holdStore as object, holdKey)).toMatchObject({ headSha: HEAD });

    state.ci = "success";
    const released = await enqueueWorkflowFollowUpsWithHold({
      ...base,
      jobs: [partial()],
      delivery: "delivery-live-2",
      followupDelivery: "followup-live-2",
      nowMs: NOW + 1000,
    });
    expect(released.status).toBe(202);
    const releasedBody = (await released.json()) as { queued: boolean; waiting?: boolean };
    expect(releasedBody.queued).toBe(true);
    expect(releasedBody.waiting).toBeUndefined();
    expect(enqueued.length).toBe(1);
    expect(enqueued[0]?.headSha).toBe(HEAD);
    expect(enqueued[0]?.mode).toBe("follow-up");
    expect(await findFollowUpCiHold(holdStore as object, holdKey)).toBeUndefined();
    expect(logs.some((line) => line.includes(`followup-ci-hold release ${holdKey}`))).toBe(true);
  }, 15000);

  test("recovery tick releases a held head on settlement without a new delivery", async () => {
    const holdStore = new MemoryReviewJobStore();
    const holdKey = followUpHoldKey("o", "r", 100, HEAD);
    await insertFollowUpCiHoldIfMissing(holdStore, {
      jobKey: holdKey,
      owner: "o",
      repo: "r",
      prNumber: 100,
      issueNumber: 12,
      headSha: HEAD,
      delivery: "followup-live-1",
      generation: 0,
      firstSeenMs: NOW - FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS,
      waitUntilMs: NOW - 1000,
    });
    const enqueued: IssueJob[] = [];
    const logs: string[] = [];
    const summary = await recoverFollowUpCiHolds({
      holdStore,
      workerQueue: {
        enqueue: (job: IssueJob) => {
          enqueued.push(job);
          return holdStore.enqueueIssue(job);
        },
      },
      api: liveApi({ ci: "success", feedback: false }) as never,
      logger: (message: string) => {
        logs.push(message);
      },
      home: "/tmp/jumi-hold-recover-release",
      botUsername: "jumi[bot]",
      forgeKind: "github",
      harnessMode: "pi",
      defaultBranch: "main",
      nowMs: NOW,
    });
    expect(summary).toEqual({ checked: 1, released: 1, rearmed: 0, dropped: 0 });
    expect(enqueued.length).toBe(1);
    expect(enqueued[0]?.headSha).toBe(HEAD);
    expect(enqueued[0]?.mode).toBe("follow-up");
    expect(await findFollowUpCiHold(holdStore as object, holdKey)).toBeUndefined();
    expect(logs.some((line) => line.includes(`followup-ci-hold release ${holdKey}`))).toBe(true);
  });

  test("recovery tick rearms a still-pending hold instead of releasing it", async () => {
    const holdStore: Record<string, unknown> = {};
    const holdKey = followUpHoldKey("o", "r", 100, HEAD);
    await insertFollowUpCiHoldIfMissing(holdStore as object, {
      jobKey: holdKey,
      owner: "o",
      repo: "r",
      prNumber: 100,
      issueNumber: 12,
      headSha: HEAD,
      delivery: "followup-live-1",
      generation: 0,
      firstSeenMs: NOW - 60_000,
      waitUntilMs: NOW - 1000,
    });
    const enqueued: IssueJob[] = [];
    const logs: string[] = [];
    const summary = await recoverFollowUpCiHolds({
      holdStore: holdStore as object,
      workerQueue: {
        enqueue: (job: IssueJob) => {
          enqueued.push(job);
          return { key: `ledger:${job.owner}/${job.repo}#${job.issueNumber}:${job.headSha}`, queued: true };
        },
      },
      api: liveApi({ ci: "pending", feedback: false }) as never,
      logger: (message: string) => {
        logs.push(message);
      },
      home: "/tmp/jumi-hold-recover-rearm",
      botUsername: "jumi[bot]",
      forgeKind: "github",
      harnessMode: "pi",
      defaultBranch: "main",
      nowMs: NOW,
    });
    expect(summary).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
    expect(enqueued.length).toBe(0);
    const retained = await findFollowUpCiHold(holdStore as object, holdKey);
    expect(retained?.waitUntilMs).toBe(NOW - 60_000 + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS);
    expect(logs.some((line) => line.includes(`followup-ci-hold retain ${holdKey}`))).toBe(true);
  }, 15000);

  test("router pending admission retries the 2-second CI re-inspect before holding", async () => {
    const holdStore: Record<string, unknown> = {};
    const enqueued: IssueJob[] = [];
    const sleeps: number[] = [];
    const state = { ci: "pending" as "pending" | "success" };
    const api = liveApi({ ci: "pending", feedback: false });
    api.listCheckRuns = async () => {
      if (state.ci === "pending") return [{ id: 1, context: "build", state: "pending" }];
      return [{ id: 1, context: "build", state: "success", conclusion: "success" }];
    };
    const res = await enqueueWorkflowFollowUpsWithHold({
      holdStore: holdStore as object,
      workerQueue: {
        enqueue: (job: IssueJob) => {
          enqueued.push(job);
          return { key: "ledger", queued: true };
        },
      },
      api: api as never,
      payloadHeadSha: HEAD,
      payloadHeadBranch: "feature",
      jobs: [partial()],
      policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
      logger: () => undefined,
      home: "/tmp/jumi-hold-live-retry",
      forgeKind: "github",
      defaultBranch: "main",
      delivery: "delivery-live-retry",
      followupDelivery: "followup-live-retry",
      receivedAt: new Date(NOW).toISOString(),
      nowMs: NOW,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        state.ci = "success";
      },
    });
    expect(sleeps).toEqual([2000]);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ queued: true });
    expect(enqueued).toHaveLength(1);
    expect(await findFollowUpCiHold(holdStore as object, followUpHoldKey("o", "r", 100, HEAD))).toBeUndefined();
  }, 15000);

  test("fresh admission refreshes a stale hold generation and retire marker", async () => {
    const holdStore: Record<string, unknown> = {
      wakeCauses: { get: async () => undefined },
      listInflight: async () => [],
    };
    const holdKey = followUpHoldKey("o", "r", 100, HEAD);
    let generation = 0;
    holdStore.readIssueSkipLatch = async () => ({ generation });
    await insertFollowUpCiHoldIfMissing(holdStore as object, {
      jobKey: holdKey,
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
    generation = 1;
    const api = liveApi({ ci: "pending", feedback: false });
    const opts = (delivery: string, nowMs: number) => ({
      holdStore: holdStore as object,
      workerQueue: { enqueue: () => ({ key: "k", queued: true }) },
      api: api as never,
      payloadHeadSha: HEAD,
      payloadHeadBranch: "feature",
      jobs: [partial()],
      policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
      logger: () => undefined,
      home: "/tmp/jumi-hold-refresh",
      forgeKind: "github",
      defaultBranch: "main",
      delivery: `delivery-${delivery}`,
      followupDelivery: delivery,
      receivedAt: new Date(nowMs).toISOString(),
      nowMs,
      sleep: async () => {},
    });
    const res = await enqueueWorkflowFollowUpsWithHold(opts("followup-refresh", NOW) as never);
    expect(res.status).toBe(202);
    expect(await findFollowUpCiHold(holdStore as object, holdKey)).toMatchObject({
      generation: 1,
      delivery: "followup-refresh",
      waitUntilMs: NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS,
    });

    const refreshedHold = await findFollowUpCiHold(holdStore as object, holdKey);
    expect(refreshedHold).toBeDefined();
    expect(await setFollowUpCiHoldDelivery(holdStore as object, refreshedHold!, FOLLOWUP_CI_HOLD_RETIRE_MARKER)).toBe(
      "matched"
    );
    generation = 2;
    const second = await enqueueWorkflowFollowUpsWithHold(opts("followup-refresh-2", NOW + 1000) as never);
    expect(second.status).toBe(202);
    expect(await findFollowUpCiHold(holdStore as object, holdKey)).toMatchObject({
      generation: 2,
      delivery: "followup-refresh-2",
    });
    const recovered = await recoverFollowUpCiHolds({
      holdStore: holdStore as object,
      workerQueue: { enqueue: () => ({ key: "k", queued: true }) },
      api: api as never,
      logger: () => undefined,
      home: "/tmp/jumi-hold-refresh",
      botUsername: "jumi[bot]",
      forgeKind: "github",
      harnessMode: "pi",
      defaultBranch: "main",
      nowMs: NOW + 1000 + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS,
    });
    expect(recovered).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
    expect(await findFollowUpCiHold(holdStore as object, holdKey)).toBeDefined();
  }, 15000);

  test("worker mailbox forwards live Action jobs and job logs into hold admission", async () => {
    let actionJobReads = 0;
    let actionLogReads = 0;
    let failing = false;
    let checkRuns: Array<Record<string, unknown>> = [{ id: 1, context: "build", state: "pending" }];
    const api = {
      getPR: async (owner: string, repo: string, prNumber: number) => openPr(owner, repo, prNumber),
      getIssue: async () => ({ state: "open", labels: [{ name: "jumi" }] }),
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async () => ({ found: false }),
      listIssueComments: async () => [],
      listPullReviews: async () => [],
      listPullReviewComments: async () => [],
      getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
      listCommitStatuses: async () => [],
      listCheckRuns: async () => checkRuns,
      listActionJobs: async () => {
        actionJobReads++;
        return [
          {
            id: 9,
            name: "build",
            status: "completed",
            conclusion: failing ? "failure" : "success",
            head_sha: HEAD,
          },
        ];
      },
      getActionJobLogs: async () => {
        actionLogReads++;
        return "##[error]boom\n";
      },
      getBranch: async () => ({ protected: false }),
      listPullCommits: async () => [],
      getPRFiles: async () => [],
    };
    const mailbox = workerMailboxApi(api as never);
    expect(typeof mailbox?.listActionJobs).toBe("function");
    expect(typeof mailbox?.getActionJobLogs).toBe("function");
    const baseOpts = {
      api: mailbox as never,
      jobs: [partial()],
      payloadHeadSha: HEAD,
      payloadHeadBranch: "feature",
      policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
      logger: () => undefined,
      home: "/tmp/jumi-mailbox-actions",
      forgeKind: "github",
      defaultBranch: "main",
      delivery: "delivery-mailbox",
      followupDelivery: "followup-mailbox",
      receivedAt: new Date(NOW).toISOString(),
      nowMs: NOW,
      sleep: async () => {},
    };
    const holdStore = new MemoryReviewJobStore();
    const holdKey = followUpHoldKey("o", "r", 100, HEAD);
    await insertFollowUpCiHoldIfMissing(holdStore, {
      jobKey: holdKey,
      owner: "o",
      repo: "r",
      prNumber: 100,
      issueNumber: 12,
      headSha: HEAD,
      delivery: "followup-old",
      generation: 0,
      firstSeenMs: NOW - 1000,
      waitUntilMs: NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS,
    });
    const released = await enqueueWorkflowFollowUpsWithHold({
      ...baseOpts,
      holdStore,
      workerQueue: { enqueue: (job: IssueJob) => holdStore.enqueueIssue(job) },
    } as never);
    expect(released.status).toBe(202);
    expect(await released.json()).toMatchObject({ queued: true });
    expect(actionJobReads).toBeGreaterThan(0);
    expect(await findFollowUpCiHold(holdStore, holdKey)).toBeUndefined();

    failing = true;
    checkRuns = [{ id: 1, context: "build", state: "failure", conclusion: "failure" }];
    const redStore = new MemoryReviewJobStore();
    const admitted = await enqueueWorkflowFollowUpsWithHold({
      ...baseOpts,
      holdStore: redStore,
      workerQueue: { enqueue: () => ({ key: "ledger", queued: true }) },
      delivery: "delivery-mailbox-red",
      followupDelivery: "followup-mailbox-red",
    } as never);
    expect(admitted.status).toBe(202);
    expect(await admitted.json()).toMatchObject({ queued: true });
    expect(actionLogReads).toBe(1);
    expect(actionJobReads).toBeGreaterThan(1);
  }, 15000);

  test("createWorkerFetchHandler GitHub Pi hold releases on settlement through the ledger store", async () => {
    await withEnv(
      { CONTROL_ENGINE_JOB_TEMPLATE_FILE: undefined, CONTROL_WORKER_JOB_TEMPLATE_FILE: undefined },
      async () => {
        const store = new MemoryReviewJobStore();
        const state: { ci: "pending" | "success"; feedback: boolean } = { ci: "pending", feedback: false };
        const baseApi = liveApi(state);
        const webhookPr = {
          ...openPr("o", "r", 100),
          html_url: "https://github.com/o/r/pull/100",
          updated_at: "2026-01-01T00:00:00Z",
        };
        const api = {
          ...baseApi,
          listOpenPulls: async () => [webhookPr],
          getIssue: async () => ({
            state: "open",
            labels: [{ name: "jumi" }],
            title: "Fix the thing",
            body: "Fixes #12",
            html_url: "https://github.com/o/r/issues/12",
            updated_at: "2026-01-01T00:00:00Z",
          }),
        };
        const config = makeWorkerConfig({
          forge: "github",
          webhookSecret: "webhook-secret",
          githubWebhookSecret: "webhook-secret",
          harnessMode: "pi",
          botUsername: "jumi[bot]",
          allowedOrgs: ["o"],
          home: "/tmp/jumi-hold-worker",
        });
        const handler = createWorkerFetchHandler(config, {
          queue: { enqueue: (job: IssueJob) => store.enqueueIssue(job) },
          holdStore: store,
          api: api as never,
          sits: store.sits,
          logger: () => undefined,
        });
        const request = async (id: number, delivery: string) => {
          const raw = encodeJson(
            makeWorkflowJobPayload({
              repository: makeRepo({
                name: "r",
                owner: makeUser({ login: "o" }),
                html_url: "https://github.com/o/r",
                clone_url: "https://github.com/o/r.git",
              }),
              workflow_job: {
                id,
                name: "build",
                status: "completed",
                conclusion: "success",
                head_sha: HEAD,
                head_branch: "feature",
                html_url: `https://github.com/o/r/actions/runs/1/jobs/${id}`,
                run_id: 1,
              },
            })
          );
          const signature = await signBody(raw, "webhook-secret");
          return handler(
            new Request("https://worker.test/webhooks/github", {
              method: "POST",
              body: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer,
              headers: {
                "content-type": "application/json",
                "x-hub-signature-256": `sha256=${signature}`,
                "x-github-event": "workflow_job",
                "x-github-delivery": delivery,
              },
            })
          );
        };
        const holdKey = followUpHoldKey("o", "r", 100, HEAD);
        const held = await request(101, "worker-delivery-1");
        expect(held.status).toBe(202);
        expect(await held.json()).toEqual({ queued: false, waiting: true, key: holdKey });
        expect(store.rows).toHaveLength(0);
        expect(await findFollowUpCiHold(store, holdKey)).toBeDefined();

        state.ci = "success";
        const released = await request(102, "worker-delivery-2");
        expect(released.status).toBe(202);
        expect(await released.json()).toMatchObject({ queued: true });
        expect(store.rows).toHaveLength(1);
        expect(store.rows[0]?.kind).toBe("follow-up");
        expect(await findFollowUpCiHold(store, holdKey)).toBeUndefined();
      }
    );
  }, 15000);
});
