import { describe, expect, test } from "bun:test";
import {
  findFollowUpCiHold,
  followUpHoldKey,
  insertFollowUpCiHoldIfMissing,
  listFollowUpCiHolds,
} from "../src/followup_ci_hold.ts";
import { enqueueWorkflowFollowUpsWithHold } from "../src/followup_ci_hold_router.ts";
import type { IssueJob } from "../src/types.ts";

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
    head: { sha: HEAD, ref: "feature", repo: { full_name: `${owner}/${repo}` } },
    base: { ref: "main" },
  };
}

describe("ordinary follow-up CI hold", () => {
  test("pending sibling holds with no worker enqueue while settled sibling releases one evaluation", async () => {
    const holdStore: Record<string, unknown> = {};
    const enqueued: IssueJob[] = [];
    const logs: string[] = [];
    const logger = (message: string) => {
      logs.push(message);
    };
    const api = {
      getPR: async (owner: string, repo: string, prNumber: number) => openPr(owner, repo, prNumber),
      listCheckRuns: async () => ({}),
      getIssue: async () => ({ state: "open" }),
    };
    const workerQueue = {
      enqueue: (job: IssueJob) => {
        enqueued.push(job);
        return { key: `ledger:${job.owner}/${job.repo}#${job.issueNumber}:${job.headSha}`, queued: true };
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
        unsafe: async () => {
          throw new Error("connection reset");
        },
      },
    };
    const api = {
      getPR: async (owner: string, repo: string, prNumber: number) => openPr(owner, repo, prNumber),
      listCheckRuns: async () => ({}),
      getIssue: async () => ({ state: "open" }),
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
