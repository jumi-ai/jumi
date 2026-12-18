import { describe, expect, test } from "bun:test";
import { QUOTA_STUCK_TEXT } from "../src/quota.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { CREDIT_STUCK_TEXT, MERGE_DEFAULT_STUCK_TEXT } from "../src/skip_why_texts.ts";
import { processWorkerTick as realProcessWorkerTick } from "../src/worker.ts";
import { traced } from "./golden/trace.ts";

const processWorkerTick = traced("processWorkerTick", realProcessWorkerTick);

import { makeIssueApi } from "./fakes/forge.ts";
import { makeComment, makeIssueJob, makePR, makeWorkerConfig } from "./fixtures.ts";
import { withWorkspace } from "./harness/temp.ts";

function workerApi(overrides: Record<string, unknown> = {}): ReturnType<typeof makeIssueApi> & {
  comments: { owner: string; repo: string; index: number; body: string }[];
} {
  const comments: { owner: string; repo: string; index: number; body: string }[] = [];
  const fake = makeIssueApi({
    listOpenPulls: async () => [
      {
        ...makePR({ number: 19 }),
        state: "open" as const,
        merged: false,
        head: {
          label: "kirmanak:jumi/issue-12-fix",
          ref: "jumi/issue-12-fix",
          sha: "headsha",
          repo: { full_name: "kirmanak/demo", clone_url: "https://gitea.kirmanak.stream/kirmanak/demo.git" },
        },
      } as never,
    ],
    createIssueComment: async (owner: string, repo: string, index: number, body: string) => {
      comments.push({ owner, repo, index, body });
      return makeComment({ body });
    },
    updateIssueComment: async (_o: string, _r: string, id: number, body: string) => makeComment({ id, body }),
    findStickyIssueComment: async () => undefined,
    ...(overrides as Record<string, unknown>),
  });
  return Object.assign(fake, { comments });
}

function followUpTriggerJob(
  trigger: NonNullable<import("../src/types.ts").IssueJob["trigger"]>,
  extra: Record<string, unknown> = {}
) {
  return makeIssueJob({
    mode: "follow-up",
    prNumber: 19,
    headSha: "headsha",
    trigger,
    ...extra,
  });
}

async function tickWithLatch(opts: {
  latchReason: string;
  trigger: NonNullable<import("../src/types.ts").IssueJob["trigger"]>;
  apiOverrides?: Record<string, unknown>;
  configOverrides?: Record<string, unknown>;
  mode?: "follow-up" | "conflict";
  extraJob?: Record<string, unknown>;
}) {
  const api = workerApi(opts.apiOverrides ?? {});
  const store = new MemoryReviewJobStore();
  await store.setIssueSkipReason("kirmanak", "demo", 12, opts.latchReason);
  const baseConfig = { trustedSenderLogins: ["alice"], ...(opts.configOverrides ?? {}) };
  await store.enqueueIssue(
    followUpTriggerJob(opts.trigger, {
      ...(opts.mode ? { mode: opts.mode } : {}),
      ...(opts.extraJob ?? {}),
    })
  );
  const logs: string[] = [];
  let followUp = 0;
  let conflict = 0;
  await processWorkerTick(
    store,
    makeWorkerConfig(baseConfig as never),
    api as never,
    "worker-1",
    {
      followUp: async () => {
        followUp++;
        return { status: "skipped" as const, reason: "unreachable" };
      },
      conflict: async () => {
        conflict++;
        return { status: "skipped" as const, reason: "unreachable" };
      },
    },
    (m) => logs.push(m)
  );
  return { api, store, logs, followUp, conflict };
}

describe("latched skip notice", () => {
  test("repeated-error latch + trusted comment → one notice, no model work", async () => {
    await withWorkspace(async () => {
      const { api, store, followUp } = await tickWithLatch({
        latchReason: "stuck: repeated error",
        trigger: { event: "issue_comment", commentId: 101, sender: "alice" },
      });
      expect(followUp).toBe(0);
      expect(store.rows[0]?.state).toBe("skipped");
      expect(store.rows[0]?.resultReason).toBe("stuck: repeated error");
      const notices = api.comments.filter((c) => c.body.includes("did not act on your comment"));
      expect(notices.length).toBe(1);
      expect(notices[0]!.body).toContain("stuck: repeated error");
      expect(notices[0]!.body).toContain("board stuck kick");
      expect(notices[0]!.body).toContain("unassign/re-assign");
      expect(notices[0]!.index).toBe(19);
    });
  });

  test("trusted review id gets a notice naming the review", async () => {
    await withWorkspace(async () => {
      const { api } = await tickWithLatch({
        latchReason: MERGE_DEFAULT_STUCK_TEXT,
        trigger: { event: "pull_request_review", reviewId: 202, sender: "alice" },
      });
      const notices = api.comments.filter((c) => c.body.includes("did not act on your review"));
      expect(notices.length).toBe(1);
      expect(notices[0]!.body).toContain(MERGE_DEFAULT_STUCK_TEXT);
    });
  });

  test("quota and round-cap latches also notify", async () => {
    await withWorkspace(async () => {
      for (const reason of [QUOTA_STUCK_TEXT, CREDIT_STUCK_TEXT, "stuck: too many follow-up rounds"]) {
        const { api } = await tickWithLatch({
          latchReason: reason,
          trigger: { event: "issue_comment", commentId: 300 + reason.length, sender: "alice" },
        });
        const notices = api.comments.filter((c) => c.body.includes("did not act on"));
        expect(notices.length).toBe(1);
        expect(notices[0]!.body).toContain(reason);
      }
    });
  });

  test("same trigger redelivered → no second comment", async () => {
    await withWorkspace(async () => {
      const api = workerApi();
      const store = new MemoryReviewJobStore();
      await store.setIssueSkipReason("kirmanak", "demo", 12, "stuck: repeated error");
      const trigger = { event: "issue_comment", commentId: 101, sender: "alice" };
      await store.enqueueIssue(followUpTriggerJob(trigger));
      const run = async (delivery: string) => {
        // Simulate a redelivery under a different delivery id: requeue a new row for the same trigger.
        await store.enqueueIssue(followUpTriggerJob({ ...trigger }, { delivery }));
        await processWorkerTick(
          store,
          makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
          api as never,
          "worker-1",
          {
            followUp: async () => ({ status: "skipped" as const, reason: "unreachable" }),
            conflict: async () => ({ status: "skipped" as const, reason: "unreachable" }),
          },
          () => undefined
        );
      };
      await processWorkerTick(
        store,
        makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
        api as never,
        "worker-1",
        {
          followUp: async () => ({ status: "skipped" as const, reason: "unreachable" }),
          conflict: async () => ({ status: "skipped" as const, reason: "unreachable" }),
        },
        () => undefined
      );
      await run("delivery-2");
      const notices = api.comments.filter((c) => c.body.includes("did not act on"));
      expect(notices.length).toBe(1);
    });
  });

  test("untrusted / ignored / bot senders get log line only", async () => {
    await withWorkspace(async () => {
      const untrusted = await tickWithLatch({
        latchReason: "stuck: repeated error",
        trigger: { event: "issue_comment", commentId: 401, sender: "mallory" },
        apiOverrides: {
          getCollaboratorPermission: async () => ({ permission: "read", role_name: "read" }),
        },
      });
      expect(untrusted.api.comments.filter((c) => c.body.includes("did not act on")).length).toBe(0);
      expect(untrusted.logs.some((l) => l.includes("untrusted"))).toBe(true);

      const ignored = await tickWithLatch({
        latchReason: "stuck: repeated error",
        trigger: { event: "issue_comment", commentId: 402, sender: "ignored-bot" },
        configOverrides: { followupIgnoreLogins: ["ignored-bot"] },
      });
      expect(ignored.api.comments.filter((c) => c.body.includes("did not act on")).length).toBe(0);

      const bot = await tickWithLatch({
        latchReason: "stuck: repeated error",
        trigger: { event: "issue_comment", commentId: 403, sender: "jumi" },
      });
      expect(bot.api.comments.filter((c) => c.body.includes("did not act on")).length).toBe(0);
    });
  });

  test("CI, push and conflict wakes get no comment", async () => {
    await withWorkspace(async () => {
      const ci = await tickWithLatch({
        latchReason: "stuck: repeated error",
        trigger: { event: "workflow_job", sender: "alice", workflowJobId: 9 },
      });
      expect(ci.api.comments.filter((c) => c.body.includes("did not act on")).length).toBe(0);

      const push = await tickWithLatch({
        latchReason: "stuck: repeated error",
        trigger: { event: "push", sender: "alice" },
      });
      expect(push.api.comments.filter((c) => c.body.includes("did not act on")).length).toBe(0);

      const api = workerApi();
      const store = new MemoryReviewJobStore();
      await store.setIssueSkipReason("kirmanak", "demo", 12, "stuck: repeated error");
      await store.enqueueIssue(
        makeIssueJob({
          mode: "conflict",
          prNumber: 19,
          headSha: "headsha",
          trigger: { event: "push", sender: "alice" },
        })
      );
      await processWorkerTick(
        store,
        makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
        api as never,
        "worker-1",
        {
          followUp: async () => ({ status: "skipped" as const, reason: "unreachable" }),
          conflict: async () => ({ status: "skipped" as const, reason: "unreachable" }),
        }
      );
      expect(api.comments.filter((c) => c.body.includes("did not act on")).length).toBe(0);
    });
  });

  test("closed PR, ineligible PR, or forge read failure → no comment", async () => {
    await withWorkspace(async () => {
      const closed = await tickWithLatch({
        latchReason: "stuck: repeated error",
        trigger: { event: "issue_comment", commentId: 501, sender: "alice" },
        apiOverrides: {
          listOpenPulls: async () => [
            {
              ...makePR({ number: 19 }),
              state: "closed" as const,
              merged: false,
              head: {
                label: "kirmanak:jumi/issue-12-fix",
                ref: "jumi/issue-12-fix",
                sha: "headsha",
                repo: { full_name: "kirmanak/demo", clone_url: "https://gitea.kirmanak.stream/kirmanak/demo.git" },
              },
            } as never,
          ],
        },
      });
      expect(closed.api.comments.filter((c) => c.body.includes("did not act on")).length).toBe(0);

      const failed = await tickWithLatch({
        latchReason: "stuck: repeated error",
        trigger: { event: "issue_comment", commentId: 502, sender: "alice" },
        apiOverrides: {
          listOpenPulls: async () => {
            throw new Error("forge down");
          },
        },
      });
      expect(failed.api.comments.filter((c) => c.body.includes("did not act on")).length).toBe(0);
    });
  });

  test("github forge names re-label, gitea names unassign/re-assign", async () => {
    await withWorkspace(async () => {
      const gitea = await tickWithLatch({
        latchReason: "stuck: repeated error",
        trigger: { event: "issue_comment", commentId: 601, sender: "alice" },
        configOverrides: { forge: "gitea" },
      });
      expect(gitea.api.comments[0]!.body).toContain("unassign/re-assign");

      const github = await tickWithLatch({
        latchReason: "stuck: repeated error",
        trigger: { event: "issue_comment", commentId: 602, sender: "alice" },
        configOverrides: { forge: "github" },
      });
      expect(github.api.comments[0]!.body).toContain("re-label");
    });
  });

  test("stale generation at write time posts nothing", async () => {
    await withWorkspace(async () => {
      const api = workerApi();
      const store = new MemoryReviewJobStore();
      await store.setIssueSkipReason("kirmanak", "demo", 12, "stuck: repeated error");
      await store.enqueueIssue(followUpTriggerJob({ event: "issue_comment", commentId: 701, sender: "alice" }));
      // Bump the latch generation after the row was enqueued so the fenced
      // handled-claim write is stale.
      await store.clearIssueSkipLatch("kirmanak", "demo", 12);
      await store.setIssueSkipReason("kirmanak", "demo", 12, "stuck: repeated error");
      const logs: string[] = [];
      await processWorkerTick(
        store,
        makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
        api as never,
        "worker-1",
        {
          followUp: async () => ({ status: "skipped" as const, reason: "unreachable" }),
          conflict: async () => ({ status: "skipped" as const, reason: "unreachable" }),
        },
        (m) => logs.push(m)
      );
      expect(api.comments.filter((c) => c.body.includes("did not act on")).length).toBe(0);
    });
  });
});

describe("conflict stuck latch reasons via worker tick", () => {
  async function tickConflictStuck(result: { status: "stuck"; reason?: string }) {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: "headsha" }));
    await processWorkerTick(
      store,
      makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
      workerApi() as never,
      "worker-1",
      {
        conflict: async () => result,
      }
    );
    return store;
  }
  test("counted cap, quota and repeated-error store their own reasons", async () => {
    await withWorkspace(async () => {
      const cap = await tickConflictStuck({
        status: "stuck",
        reason: "stuck: cannot resolve conflicts (3/3 conflict rounds)",
      });
      expect((await cap.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(
        "stuck: cannot resolve conflicts (3/3 conflict rounds)"
      );
      const quota = await tickConflictStuck({ status: "stuck", reason: QUOTA_STUCK_TEXT });
      expect((await quota.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(QUOTA_STUCK_TEXT);
      const repeated = await tickConflictStuck({ status: "stuck", reason: "stuck: repeated error" });
      expect((await repeated.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe("stuck: repeated error");
      const pingpong = await tickConflictStuck({ status: "stuck", reason: "stuck: ping-pong" });
      expect((await pingpong.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe("stuck: ping-pong");
      const credit = await tickConflictStuck({ status: "stuck", reason: CREDIT_STUCK_TEXT });
      expect((await credit.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(CREDIT_STUCK_TEXT);
    });
  });
  test("bare stuck still falls back to merge-default text", async () => {
    await withWorkspace(async () => {
      const store = await tickConflictStuck({ status: "stuck" });
      expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(MERGE_DEFAULT_STUCK_TEXT);
    });
  });
  test("genuine merge-default failure stores merge-default text", async () => {
    await withWorkspace(async () => {
      const store = await tickConflictStuck({ status: "stuck", reason: MERGE_DEFAULT_STUCK_TEXT });
      expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(MERGE_DEFAULT_STUCK_TEXT);
    });
  });
});

describe("board kick on corrected repeated-error latch", () => {
  async function seedRepeatedError(store: MemoryReviewJobStore): Promise<number> {
    await store.enqueueIssue(makeIssueJob({ delivery: "d-rep", mode: "follow-up", prNumber: 7, headSha: "abc123" }));
    const leased = await store.lease("worker", 60_000, new Date(), ["follow-up"]);
    if (!leased) throw new Error("expected lease");
    await store.saveResult(leased.id, "worker", { kind: "skip", reason: "stuck: repeated error" });
    await store.markPublished(leased.id, "worker", { state: "skipped", reason: "stuck: repeated error" });
    await store.setIssueSkipReason("kirmanak", "demo", 12, "stuck: repeated error");
    await store.sits.remember("kirmanak", "demo", 12, "implement-latch");
    return leased.id;
  }
  test("mergeable → follow-up, unmergeable → conflict", async () => {
    const mergeable = new MemoryReviewJobStore();
    const terminalId = await seedRepeatedError(mergeable);
    const ok = await mergeable.stuckKick({
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      kick: "stuck",
      actor: "operator",
      idempotencyKey: "rep-mergeable",
      delivery: "board-kick:rep:1",
    });
    expect(ok.status).toBe("ok");
    if (ok.status !== "ok") throw new Error("expected ok");
    expect(ok.terminalId).toBe(terminalId);
    expect(ok.job.kind).toBe("follow-up");

    const unmergeable = new MemoryReviewJobStore();
    const terminal2 = await seedRepeatedError(unmergeable);
    const conflict = await unmergeable.stuckKick({
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      kick: "stuck",
      actor: "operator",
      idempotencyKey: "rep-unmergeable",
      delivery: "board-kick:rep:2",
      mergeable: false,
    });
    expect(conflict.status).toBe("ok");
    if (conflict.status !== "ok") throw new Error("expected ok");
    expect(conflict.terminalId).toBe(terminal2);
    expect(conflict.job.kind).toBe("conflict");
  });
});

describe("harness parity", () => {
  test("pi harness posts the same notice", async () => {
    await withWorkspace(async () => {
      const api = workerApi();
      const store = new MemoryReviewJobStore();
      await store.setIssueSkipReason("kirmanak", "demo", 12, "stuck: repeated error");
      await store.enqueueIssue(
        makeIssueJob({
          mode: "follow-up",
          prNumber: 19,
          headSha: "headsha",
          trigger: { event: "issue_comment", commentId: 901, sender: "alice" },
        })
      );
      await processWorkerTick(
        store,
        makeWorkerConfig({ trustedSenderLogins: ["alice"], harnessMode: "pi" } as never),
        api as never,
        "worker-1",
        {
          followUp: async () => ({ status: "skipped" as const, reason: "unreachable" }),
          conflict: async () => ({ status: "skipped" as const, reason: "unreachable" }),
        }
      );
      expect(api.comments.filter((c) => c.body.includes("did not act on your comment")).length).toBe(1);
    });
  });
});

describe("latched skip notice latch rewrite", () => {
  test("preserves answerGrant and failureAdvance alongside handled trigger id", async () => {
    await withWorkspace(async () => {
      const { readFollowUpLatch } = await import("../src/followup.ts");
      const api = workerApi();
      const store = new MemoryReviewJobStore();
      const key = { owner: "kirmanak", repo: "demo", issueNumber: 12 };
      await store.setIssueSkipReason("kirmanak", "demo", 12, "stuck: repeated error");
      await store.skipLatches.put(key, {
        followup: {
          prNumber: 19,
          round: 2,
          lastHeadSha: "headsha",
          handledCommentIds: [],
          handledReviewIds: [],
          handledReviewFindings: [],
          updatedAt: "2025-01-01T00:00:00.000Z",
          answerGrant: { kind: "comment", id: 77, jobId: 5 },
          failureAdvance: { jobId: 5, marker: "attempt-marker" },
        },
      });
      await store.enqueueIssue(followUpTriggerJob({ event: "issue_comment", commentId: 951, sender: "alice" }));
      await processWorkerTick(
        store,
        makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
        api as never,
        "worker-1",
        {
          followUp: async () => ({ status: "skipped" as const, reason: "unreachable" }),
          conflict: async () => ({ status: "skipped" as const, reason: "unreachable" }),
        }
      );
      const stored = await readFollowUpLatch(store.skipLatches, key);
      expect(stored.handledCommentIds).toEqual([951]);
      expect(stored.answerGrant).toEqual({ kind: "comment", id: 77, jobId: 5 });
      expect(stored.failureAdvance).toEqual({ jobId: 5, marker: "attempt-marker" });
      expect(api.comments.filter((c) => c.body.includes("did not act on your comment")).length).toBe(1);
    });
  });
});
