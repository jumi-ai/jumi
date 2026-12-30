import { describe, expect, test } from "bun:test";
import { MAX_API_KEY_USD_PER_MONTH_ENV } from "../src/api_key_spend.ts";
import { shouldEnqueueIssueCommentFollowUp } from "../src/followup_webhook.ts";
import {
  reconcileLimitWaitCommentForClosedTarget,
  reconcileLimitWaitCommentForRow,
  reconcileLimitWaitCommentsOnTick,
} from "../src/limit_wait_comment.ts";
import {
  beforeModelRun,
  bindActiveModelRunLease,
  encodeLimitWaitMarker,
  ModelRunLimitWaitError,
  runWithModelRunRecorder,
  setActiveModelAdmittedCallback,
} from "../src/model_run_limit.ts";
import { MAX_MODEL_RUNS_PER_24H_ENV } from "../src/model_run_types.ts";
import { encodeQuotaWaitMarker, QuotaWaitError } from "../src/quota.ts";
import { MemoryReviewJobStore, WORKER_JOB_KINDS } from "../src/review_jobs.ts";
import { MAX_QUOTA_PERCENT_5H_ENV, MAX_QUOTA_PERCENT_WEEKLY_ENV } from "../src/subscription_quota.ts";
import { processWorkerTick } from "../src/worker.ts";
import { settleReviewsForClosedPull } from "../src/worker_pr_close.ts";
import { createWorkerFetchHandler } from "../src/worker_server.ts";
import { cancelLedgerWorkerJobs } from "../src/worker_webhook.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import {
  encodeJson,
  makeComment,
  makeIssue,
  makeIssueJob,
  makeIssuePayload,
  makePayload,
  makePR,
  makeRepo,
  makeUser,
  makeWorkerConfig,
  signBody,
} from "./fixtures.ts";
import { deferredGate, statefulLimitWaitComments as statefulComments, waitFor } from "./harness/limit_wait_comments.ts";
import { withDirs } from "./harness/temp.ts";

const T0 = Date.UTC(2026, 0, 2, 9, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

async function tick(
  store: MemoryReviewJobStore,
  api: unknown,
  home: string,
  workdir: string,
  input: {
    now: number;
    leasedBy?: string;
    config?: Record<string, unknown>;
    extras?: Record<string, unknown>;
  }
): Promise<"idle" | "processed"> {
  return processWorkerTick(
    store,
    makeWorkerConfig({ home, workdir, ...(input.config ?? {}) }),
    api as never,
    input.leasedBy ?? "worker-1",
    { now: () => input.now, ...(input.extras ?? {}) } as never,
    () => {}
  );
}

function throwing(kind: "implement" | "followUp" | "conflict", err: unknown) {
  return {
    [kind]: async () => {
      throw err;
    },
  };
}

describe("limit wait comment on issues", () => {
  test("a repository daily limit leaves one issue comment with a check time and repeated checks do not edit", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      await store.enqueueIssue(makeIssueJob({ issueNumber: 1, delivery: "d1" }));
      await tick(store, forge.api, home, workdir, {
        now: T0,
        config: { maxNewIssuesPerDay: 1 },
        extras: {
          implement: async () => {
            await beforeModelRun();
            return { status: "skipped", reason: "done" };
          },
        },
      });
      expect(store.modelRuns.filter((run) => run.newIssueStart === true)).toHaveLength(1);

      await store.enqueueIssue(makeIssueJob({ issueNumber: 2, delivery: "d2" }));
      await tick(store, forge.api, home, workdir, {
        now: T0 + 1_000,
        config: { maxNewIssuesPerDay: 1 },
        extras: {
          implement: async () => {
            await beforeModelRun();
            return { status: "skipped", reason: "done" };
          },
        },
      });
      const first = forge.comments.filter((c) => c.index === 2);
      expect(first).toHaveLength(1);
      expect(first[0]!.body).toContain("new issues per day");
      expect(first[0]!.body).toContain("2026-01-03 09:00 UTC or sooner");
      expect(first[0]!.body).toContain("Jumi checks automatically and no action is needed.");
      expect(forge.stats()).toEqual({ creates: 1, edits: 0 });
      const held = store.rows.find((r) => r.delivery === "d2")!;
      expect(held.state).toBe("queued");
      expect(held.attempt).toBe(0);

      // An early check with the same displayed time changes nothing.
      held.leasedUntil = T0 + 2_000;
      await tick(store, forge.api, home, workdir, {
        now: T0 + 2_000,
        config: { maxNewIssuesPerDay: 1 },
        extras: {
          implement: async () => {
            await beforeModelRun();
            return { status: "skipped", reason: "done" };
          },
        },
      });
      expect(forge.stats()).toEqual({ creates: 1, edits: 0 });
      expect(forge.comments.find((c) => c.index === 2)?.body).toBe(first[0]!.body);
      expect(store.modelRuns.filter((run) => run.newIssueStart === true)).toHaveLength(1);
    });
  });

  test("a zero cap shows no check time and repeated checks cause no edits", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      await store.enqueueIssue(makeIssueJob({ issueNumber: 2, delivery: "d2" }));
      const implement = async () => {
        await beforeModelRun();
        return { status: "skipped" as const, reason: "done" };
      };
      await tick(store, forge.api, home, workdir, {
        now: T0,
        config: { maxNewIssuesPerDay: 0 },
        extras: { implement },
      });
      const comment = forge.comments.find((c) => c.index === 2);
      expect(comment?.body).toContain("new issues per day");
      expect(comment?.body).not.toContain("Next check");
      expect(comment?.body).not.toContain("or sooner");
      expect(comment?.body).toContain("Jumi checks automatically and no action is needed.");
      const row = store.rows[0]!;
      row.leasedUntil = T0 + 1_000;
      await tick(store, forge.api, home, workdir, {
        now: T0 + 1_000,
        config: { maxNewIssuesPerDay: 0 },
        extras: { implement },
      });
      expect(forge.stats()).toEqual({ creates: 1, edits: 0 });
      expect(forge.comments.filter((c) => c.index === 2)).toHaveLength(1);
      expect((await store.get(1))?.leasedUntil).toBeGreaterThan(T0 + 1_000);
      expect((await store.get(1))?.attempt).toBe(0);
    });
  });

  test("both repository caps zero shows only the open PR limit without a date; follow-up gets no such notice", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      await store.enqueueIssue(makeIssueJob({ issueNumber: 2, delivery: "d2" }));
      await tick(store, forge.api, home, workdir, {
        now: T0,
        config: { maxOpenPrsPerRepo: 0, maxNewIssuesPerDay: 0 },
        extras: {
          implement: async () => {
            await beforeModelRun();
            return { status: "skipped", reason: "done" };
          },
        },
      });
      const comment = forge.comments.find((c) => c.index === 2);
      expect(comment?.body).toContain("open Jumi PRs per repository");
      expect(comment?.body).not.toContain("new issues per day");
      expect(comment?.body).not.toContain("Next check");
      expect(comment?.body).not.toContain("or sooner");

      // An existing-PR follow-up runs without a repository cap wait notice.
      await store.enqueueIssue(
        makeIssueJob({ issueNumber: 12, prNumber: 50, mode: "follow-up", headSha: "headsha", delivery: "f1" })
      );
      await tick(store, forge.api, home, workdir, {
        now: T0 + 1_000,
        config: { maxOpenPrsPerRepo: 0, maxNewIssuesPerDay: 0 },
        extras: {
          followUp: async () => {
            await beforeModelRun();
            return { status: "skipped", reason: "done" };
          },
        },
      });
      expect(forge.comments.filter((c) => c.index === 50)).toHaveLength(0);
    });
  });
});

describe("limit wait comment on pull requests", () => {
  test("a follow-up weekly wait and a conflict job update the same PR comment without touching other comments", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      const question = forge.seed(50, "Jumi question: which option?");
      const failure = forge.seed(50, "Jumi failed: tests failed");
      await store.enqueueIssue(
        makeIssueJob({ issueNumber: 12, prNumber: 50, mode: "follow-up", headSha: "headsha", delivery: "f1" })
      );
      const weekly = new ModelRunLimitWaitError({
        limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
        limit: 80,
        dueAtMs: T0 + 4 * DAY,
      });
      await tick(store, forge.api, home, workdir, {
        now: T0,
        extras: throwing("followUp", weekly),
      });
      let waitComments = forge.comments.filter((c) => c.index === 50 && c.body.includes("jumi-limit-wait"));
      expect(waitComments).toHaveLength(1);
      expect(waitComments[0]!.body).toContain("follow-up task");
      expect(waitComments[0]!.body).toContain("weekly subscription use");
      const commentId = waitComments[0]!.id;

      await store.enqueueIssue(
        makeIssueJob({ issueNumber: 12, prNumber: 50, mode: "conflict", headSha: "headsha", delivery: "c1" })
      );
      const weeklyLater = new ModelRunLimitWaitError({
        limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
        limit: 80,
        dueAtMs: T0 + 4 * DAY,
      });
      await tick(store, forge.api, home, workdir, {
        now: T0 + 1_000,
        extras: throwing("conflict", weeklyLater),
      });
      waitComments = forge.comments.filter((c) => c.index === 50 && c.body.includes("jumi-limit-wait"));
      expect(waitComments).toHaveLength(1);
      expect(waitComments[0]!.id).toBe(commentId);
      expect(waitComments[0]!.body).toContain("conflict resolution task");
      expect(waitComments[0]!.body).toContain("weekly subscription use");
      expect(forge.stats()).toEqual({ creates: 1, edits: 1 });
      expect(forge.comments.find((c) => c.id === question.id)?.body).toBe(question.body);
      expect(forge.comments.find((c) => c.id === failure.id)?.body).toBe(failure.body);
    });
  });

  test("moving a five-hour check from 09:00 to 09:05 UTC causes one edit; an early wake with the same time causes no edit", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      await store.enqueueIssue(
        makeIssueJob({ issueNumber: 12, prNumber: 50, mode: "follow-up", headSha: "headsha", delivery: "f1" })
      );
      const due0900 = Date.UTC(2026, 0, 2, 9, 0, 0);
      const due0905 = Date.UTC(2026, 0, 2, 9, 5, 0);
      await tick(store, forge.api, home, workdir, {
        now: due0900 - 60_000,
        extras: throwing(
          "followUp",
          new ModelRunLimitWaitError({
            limitName: MAX_QUOTA_PERCENT_5H_ENV,
            limit: 80,
            dueAtMs: due0900,
          })
        ),
      });
      expect(forge.comments[0]!.body).toContain("09:00 UTC or sooner");
      const row = store.rows[0]!;
      row.leasedUntil = due0900 - 30_000;
      await tick(store, forge.api, home, workdir, {
        now: due0900 - 30_000,
        extras: throwing(
          "followUp",
          new ModelRunLimitWaitError({
            limitName: MAX_QUOTA_PERCENT_5H_ENV,
            limit: 80,
            dueAtMs: due0905,
          })
        ),
      });
      expect(forge.stats()).toEqual({ creates: 1, edits: 1 });
      expect(forge.comments[0]!.body).toContain("09:05 UTC or sooner");
      expect(forge.comments[0]!.body).not.toContain("09:00 UTC");
      expect(store.modelRuns).toHaveLength(0);

      // Early wake at the same displayed time: no edit and no progress post.
      row.leasedUntil = due0905 - 20_000;
      await tick(store, forge.api, home, workdir, {
        now: due0905 - 20_000,
        extras: throwing(
          "followUp",
          new ModelRunLimitWaitError({
            limitName: MAX_QUOTA_PERCENT_5H_ENV,
            limit: 80,
            dueAtMs: due0905,
          })
        ),
      });
      expect(forge.stats()).toEqual({ creates: 1, edits: 1 });
      expect(forge.comments).toHaveLength(1);
      expect(forge.comments[0]!.body).not.toContain("Jumi is addressing");
      expect((await store.get(1))?.attempt).toBe(0);
      expect((await store.get(1))?.leasedUntil).toBe(due0905);
    });
  });

  test("monthly API key wait names the limit without the cost; an unknown limit with private error says only a limit", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
      await tick(store, forge.api, home, workdir, {
        now: T0,
        extras: throwing(
          "implement",
          new ModelRunLimitWaitError({
            limitName: MAX_API_KEY_USD_PER_MONTH_ENV,
            limit: 12.5,
            dueAtMs: T0 + 3_600_000,
          })
        ),
      });
      const apiKeyBody = forge.comments[0]!.body;
      expect(apiKeyBody).toContain("monthly API key spending");
      expect(apiKeyBody).not.toContain("12.5");
      expect(apiKeyBody).not.toContain("$");
      expect(apiKeyBody).not.toContain("MAX_API_KEY");

      const store2 = new MemoryReviewJobStore();
      const forge2 = statefulComments();
      await store2.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
      store2.rows[0]!.error = "private-boom internal-host token=secret";
      await tick(store2, forge2.api, home, workdir, {
        now: T0,
        extras: throwing(
          "implement",
          new ModelRunLimitWaitError({
            limitName: "PRIVATE_LIMIT_NAME",
            limit: 1,
            dueAtMs: T0 + 3_600_000,
          })
        ),
      });
      const unknownBody = forge2.comments[0]!.body;
      expect(unknownBody).toContain("a limit");
      expect(unknownBody).toContain("Jumi checks automatically and no action is needed.");
      expect(unknownBody).not.toContain("PRIVATE_LIMIT_NAME");
      expect(unknownBody).not.toContain("private-boom");
      expect(unknownBody).not.toContain("internal-host");
      expect(unknownBody).not.toContain("token=secret");
    });
  });

  test("a fractional API key cap still shows the check time", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
      await tick(store, forge.api, home, workdir, {
        now: T0,
        extras: throwing(
          "implement",
          new ModelRunLimitWaitError({
            limitName: MAX_API_KEY_USD_PER_MONTH_ENV,
            limit: 0.5,
            dueAtMs: T0 + 3_600_000,
          })
        ),
      });
      const body = forge.comments[0]!.body;
      expect(body).toContain("monthly API key spending");
      expect(body).toContain("2026-01-02 10:00 UTC or sooner");
      expect(body).not.toContain("0.5");
    });
  });
});

describe("limit wait resume, reuse and cancellation", () => {
  test("a model start check ends the wait; a later block edits the original comment", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      await store.admitModelRun({
        jobId: 99,
        jobKey: "review:kirmanak/demo#9:sha",
        kind: "review",
        limit: 1,
        now: new Date(T0),
      });
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
      const implement = async () => {
        await beforeModelRun();
        return { status: "skipped" as const, reason: "done" };
      };
      await tick(store, forge.api, home, workdir, {
        now: T0 + 1_000,
        config: { maxModelRunsPer24h: 1 },
        extras: { implement },
      });
      const first = forge.comments.find((c) => c.index === 12);
      expect(first?.body).toContain("model starts per 24 hours");
      expect(first?.body).toContain("2026-01-03 09:00 UTC or sooner");
      const commentId = first!.id;

      // At the due time the first model start passes and the wait ends.
      await tick(store, forge.api, home, workdir, {
        now: T0 + DAY,
        config: { maxModelRunsPer24h: 1 },
        extras: { implement },
      });
      expect(forge.comments.find((c) => c.index === 12)?.body).toContain("This wait has ended.");
      expect(forge.comments.find((c) => c.index === 12)?.id).toBe(commentId);
      expect(forge.stats()).toEqual({ creates: 1, edits: 1 });

      // A later block on the same limit edits the original comment.
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d2" }));
      await tick(store, forge.api, home, workdir, {
        now: T0 + DAY + 1_000,
        config: { maxModelRunsPer24h: 1 },
        extras: { implement },
      });
      const reused = forge.comments.find((c) => c.index === 12);
      expect(reused?.id).toBe(commentId);
      expect(reused?.body).toContain("model starts per 24 hours");
      expect(forge.stats()).toEqual({ creates: 1, edits: 2 });
      expect(forge.comments.filter((c) => c.index === 12)).toHaveLength(1);
    });
  });

  test("a Pi admitAttempt model check ending a wait edits the comment in place", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statefulComments();
    await store.enqueueIssue(
      makeIssueJob({ issueNumber: 12, prNumber: 50, mode: "follow-up", headSha: "headsha", delivery: "f1" })
    );
    await tick(store, forge.api, process.cwd(), process.cwd(), {
      now: T0,
      extras: throwing(
        "followUp",
        new ModelRunLimitWaitError({
          limitName: MAX_MODEL_RUNS_PER_24H_ENV,
          limit: 1,
          dueAtMs: T0 + DAY,
        })
      ),
    });
    const original = forge.comments.find((c) => c.index === 50)!;
    expect(original.body).toContain("model starts per 24 hours");

    // The Pi hop calls beforeModelRun for its route attempt; admission ends the wait.
    const row = (await store.lease("worker-pi", 60_000, new Date(T0 + DAY), WORKER_JOB_KINDS))!;
    await store.admitModelRun({ jobId: 99, jobKey: "review:o/r#9:sha", kind: "review", limit: 2, now: new Date(T0) });
    let admitted = false;
    await runWithModelRunRecorder({ limit: 2, now: () => T0 + 1_000 }, async () => {
      bindActiveModelRunLease({ jobId: row.id, jobKey: row.jobKey, kind: row.kind, store });
      setActiveModelAdmittedCallback(async () => {
        const { reconcileResumedLimitWaitCommentForRow } = await import("../src/limit_wait_comment.ts");
        await reconcileResumedLimitWaitCommentForRow({
          store,
          api: forge.api,
          botUsername: "jumi",
          row,
        });
      });
      await beforeModelRun();
      admitted = true;
    });
    expect(admitted).toBe(true);
    expect(forge.comments.find((c) => c.index === 50)?.body).toContain("This wait has ended.");
    expect(forge.comments.find((c) => c.index === 50)?.id).toBe(original.id);
    expect(forge.stats()).toEqual({ creates: 1, edits: 1 });
  });

  test("replaying or editing Jumi's wait comment starts no work", () => {
    const body = [
      "<!-- jumi-limit-wait:kirmanak/demo#50 -->",
      "<!-- jumi-limit-wait-state:eyJ2IjoxLCJlbmRlZCI6dHJ1ZX0 -->",
      "This wait has ended.",
    ].join("\n");
    const payload = {
      action: "created",
      repository: makeRepo(),
      issue: { ...makeIssue({ number: 50 }), pull_request: { merged: false } },
      comment: makeComment({ body }),
      sender: makeUser({ login: "alice" }),
    };
    const policy = {
      giteaUrl: "https://gitea.kirmanak.stream",
      allowedOrgs: ["kirmanak"],
      allowedRepos: [] as string[],
      botUsername: "jumi",
    };
    expect(shouldEnqueueIssueCommentFollowUp(payload as never, policy, "issue_comment").type).toBe("skip");
    expect(
      shouldEnqueueIssueCommentFollowUp({ ...payload, action: "edited" } as never, policy, "issue_comment").type
    ).toBe("skip");
    expect(
      shouldEnqueueIssueCommentFollowUp(
        { ...payload, sender: makeUser({ login: "jumi" }) } as never,
        policy,
        "issue_comment"
      ).type
    ).toBe("skip");
  });

  test("cancelling the newest wait reveals the older one; late cleanup leaves a newer wait and a person copy untouched", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      await store.enqueueIssue(
        makeIssueJob({ issueNumber: 12, prNumber: 50, mode: "follow-up", headSha: "headsha", delivery: "f1" })
      );
      await tick(store, forge.api, home, workdir, {
        now: T0,
        extras: throwing(
          "followUp",
          new ModelRunLimitWaitError({
            limitName: MAX_QUOTA_PERCENT_5H_ENV,
            limit: 80,
            dueAtMs: T0 + 3_600_000,
          })
        ),
      });
      await store.enqueueIssue(
        makeIssueJob({ issueNumber: 13, prNumber: 50, mode: "conflict", headSha: "headsha", delivery: "c1" })
      );
      await tick(store, forge.api, home, workdir, {
        now: T0 + 1_000,
        extras: throwing(
          "conflict",
          new ModelRunLimitWaitError({
            limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
            limit: 80,
            dueAtMs: T0 + 4 * DAY,
          })
        ),
      });
      expect(forge.comments[0]!.body).toContain("conflict resolution task");
      const personCopy = forge.seed(50, forge.comments[0]!.body, "alice");

      const newer = store.rows.find((r) => r.delivery === "c1")!;
      await store.drop(newer.jobKey);
      await tick(store, forge.api, home, workdir, { now: T0 + 2_000 });
      expect(forge.comments[0]!.body).toContain("follow-up task");
      expect(forge.comments[0]!.body).toContain("five-hour subscription use");
      expect(forge.comments[0]!.body).not.toContain("weekly subscription use");
      expect(forge.comments.find((c) => c.id === personCopy.id)?.body).toBe(personCopy.body);
      expect(forge.stats().creates).toBe(1);

      // A newer wait arrives; a later cleanup pass leaves it and the copy alone.
      await store.enqueueIssue(
        makeIssueJob({ issueNumber: 14, prNumber: 50, mode: "conflict", headSha: "headsha2", delivery: "c2" })
      );
      await tick(store, forge.api, home, workdir, {
        now: T0 + 3_000,
        extras: throwing(
          "conflict",
          new ModelRunLimitWaitError({
            limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
            limit: 80,
            dueAtMs: T0 + 5 * DAY,
          })
        ),
      });
      const newestBody = forge.comments[0]!.body;
      expect(newestBody).toContain("weekly subscription use");
      const editsBefore = forge.stats().edits;
      await tick(store, forge.api, home, workdir, { now: T0 + 4_000 });
      expect(forge.comments[0]!.body).toBe(newestBody);
      expect(forge.stats().edits).toBe(editsBefore);
      expect(forge.comments.find((c) => c.id === personCopy.id)?.body).toBe(personCopy.body);
      expect(
        forge.comments.filter((c) => c.index === 50 && c.body.includes("jumi-limit-wait")).length
      ).toBeGreaterThanOrEqual(1);
    });
  });

  test("with Jumi off only an existing notice is finished and no new notice is created", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
      await tick(store, forge.api, home, workdir, {
        now: T0,
        extras: throwing(
          "implement",
          new ModelRunLimitWaitError({
            limitName: MAX_MODEL_RUNS_PER_24H_ENV,
            limit: 1,
            dueAtMs: T0 + DAY,
          })
        ),
      });
      const active = forge.comments.find((c) => c.index === 12)!;
      expect(active.body).toContain("model starts per 24 hours");
      const row = store.rows[0]!;
      row.leasedUntil = T0;
      const offApi = makeIssueApi({
        getRepo: async () => makeRepo(),
        getRepoFile: async () => ({ found: true as const, content: "mode: off\n" }),
        listOpenPulls: async () => [],
        findStickyIssueComment: async (_o, _r, index, bot, marker) => {
          const found = forge.comments.find(
            (c) => c.index === index && c.user.login.toLowerCase() === bot.toLowerCase() && c.body.includes(marker)
          );
          return found ? { id: found.id, body: found.body } : undefined;
        },
        createIssueComment: async (_o, _r, index, body) => {
          const comment = { index, id: 999, body, user: { login: "jumi" } };
          forge.comments.push(comment);
          return { id: 999, body, user: comment.user, created_at: "", updated_at: "" };
        },
        updateIssueComment: async (_o, _r, commentId, body) => {
          const found = forge.comments.find((c) => c.id === commentId);
          if (found) found.body = body;
          return { id: commentId, body, user: { login: "jumi" }, created_at: "", updated_at: "" };
        },
      });
      await tick(store, offApi, home, workdir, { now: T0 + 1_000 });
      expect(forge.comments.find((c) => c.id === active.id)?.body).toContain("This wait has ended.");
      expect(forge.comments.filter((c) => c.index === 12)).toHaveLength(1);
    });
  });

  test("mode off finishes two parked waits and a later tick does not recreate them", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      let settings: string | undefined;
      const forge = statefulComments({ settings: () => settings });
      await store.enqueueIssue(makeIssueJob({ issueNumber: 11, delivery: "d11" }));
      await tick(store, forge.api, home, workdir, {
        now: T0,
        extras: throwing(
          "implement",
          new ModelRunLimitWaitError({
            limitName: MAX_MODEL_RUNS_PER_24H_ENV,
            limit: 1,
            dueAtMs: T0 + DAY,
          })
        ),
      });
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d12" }));
      await tick(store, forge.api, home, workdir, {
        now: T0 + 1_000,
        extras: throwing(
          "implement",
          new ModelRunLimitWaitError({
            limitName: MAX_MODEL_RUNS_PER_24H_ENV,
            limit: 1,
            dueAtMs: T0 + 2 * DAY,
          })
        ),
      });
      const issue11 = forge.comments.find((c) => c.index === 11)!;
      const issue12 = forge.comments.find((c) => c.index === 12)!;
      expect(issue11.body).toContain("model starts per 24 hours");
      expect(issue12.body).toContain("model starts per 24 hours");

      settings = "mode: off\n";
      store.rows.find((row) => row.issueNumber === 11)!.leasedUntil = T0;
      await tick(store, forge.api, home, workdir, { now: T0 + 2_000 });
      expect(forge.comments.find((c) => c.id === issue11.id)?.body).toContain("This wait has ended.");
      expect(forge.comments.find((c) => c.id === issue12.id)?.body).toContain("This wait has ended.");
      expect(forge.comments.filter((c) => c.index === 11)).toHaveLength(1);
      expect(forge.comments.filter((c) => c.index === 12)).toHaveLength(1);
      expect(forge.stats().creates).toBe(2);

      await tick(store, forge.api, home, workdir, { now: T0 + 3_000 });
      expect(forge.comments.filter((c) => c.index === 11)).toHaveLength(1);
      expect(forge.comments.filter((c) => c.index === 12)).toHaveLength(1);
      expect(forge.stats().creates).toBe(2);
    });
  });

  test("an outage cancellation takes effect immediately and the stale message clears when access returns", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
      await tick(store, forge.api, home, workdir, {
        now: T0,
        config: { maxNewIssuesPerDay: 1 },
        extras: {
          implement: async () => {
            await beforeModelRun();
            return { status: "skipped", reason: "done" };
          },
        },
      });
      // Drive a real wait rather than a completed run.
      await store.enqueueIssue(makeIssueJob({ issueNumber: 13, delivery: "d2" }));
      await tick(store, forge.api, home, workdir, {
        now: T0 + 1_000,
        config: { maxNewIssuesPerDay: 1 },
        extras: {
          implement: async () => {
            await beforeModelRun();
            return { status: "skipped", reason: "done" };
          },
        },
      });
      const active = forge.comments.find((c) => c.index === 13)!;
      expect(active.body).toContain("new issues per day");

      forge.state.failFind = true;
      forge.state.failUpdate = true;
      const cancelAt = T0 + 1_000;
      await cancelLedgerWorkerJobs({
        store,
        api: forge.api as never,
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 13,
        botUsername: "jumi",
        nowMs: cancelAt,
      });
      expect((await store.get(2))?.state).toBe("cancelled");
      expect(forge.comments.find((c) => c.id === active.id)?.body).toContain("new issues per day");

      forge.state.failFind = false;
      forge.state.failUpdate = false;
      // The failed attempt sets a five-minute retry floor for this notice.
      await tick(store, forge.api, home, workdir, { now: cancelAt + 5 * 60_000 - 1 });
      expect(forge.comments.find((c) => c.id === active.id)?.body).toContain("new issues per day");
      await tick(store, forge.api, home, workdir, { now: cancelAt + 5 * 60_000 });
      expect(forge.comments.find((c) => c.id === active.id)?.body).toContain("This wait has ended.");
      expect(forge.comments.find((c) => c.id === active.id)?.id).toBe(active.id);
    });
  });

  test("a clean merge ends the wait without a model call; a timed quota retry creates no notice", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      await store.enqueueIssue(
        makeIssueJob({ issueNumber: 12, prNumber: 7, mode: "follow-up", headSha: "headsha", delivery: "f1" })
      );
      await tick(store, forge.api, home, workdir, {
        now: T0,
        extras: throwing(
          "followUp",
          new ModelRunLimitWaitError({
            limitName: MAX_MODEL_RUNS_PER_24H_ENV,
            limit: 1,
            dueAtMs: T0 + DAY,
          })
        ),
      });
      expect(forge.comments[0]!.body).toContain("model starts per 24 hours");
      const runsBefore = store.modelRuns.length;
      (forge.api as unknown as { getPR: () => Promise<unknown> }).getPR = async () =>
        makePR({ number: 7, state: "closed", merged: true });
      await settleReviewsForClosedPull(store.sits, store, "kirmanak", "demo", 7, () => {}, {
        api: forge.api,
        botUsername: "jumi",
      });
      expect(store.modelRuns.length).toBe(runsBefore);
      expect(forge.comments[0]!.body).toContain("This wait has ended.");
      expect(store.rows.find((r) => r.delivery === "f1")?.state).toBe("cancelled");

      const store2 = new MemoryReviewJobStore();
      const forge2 = statefulComments();
      await store2.enqueueIssue(makeIssueJob({ issueNumber: 13, delivery: "d13" }));
      const quota = new QuotaWaitError({
        action: "requeue",
        count: 1,
        firstHitAt: T0,
        backoffMs: 60_000,
        marker: encodeQuotaWaitMarker(1, T0),
        budgetRemainingMs: 30 * 3_600_000,
      });
      await tick(store2, forge2.api, home, workdir, {
        now: T0,
        extras: throwing("implement", quota),
      });
      expect((await store2.get(1))?.state).toBe("queued");
      expect(forge2.comments).toHaveLength(0);
      expect(store2.modelRuns).toHaveLength(0);
    });
  });
});

describe("limit wait comment ledger claims and retries", () => {
  test("a direct reconcile without the bot login edits and ends the recorded comment", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
      await tick(store, forge.api, home, workdir, {
        now: T0,
        extras: throwing(
          "implement",
          new ModelRunLimitWaitError({
            limitName: MAX_MODEL_RUNS_PER_24H_ENV,
            limit: 1,
            dueAtMs: T0 + DAY,
          })
        ),
      });
      const comment = forge.comments[0]!;
      expect(comment.body).toContain("2026-01-03 09:00 UTC");

      const row = store.rows[0]!;
      row.error = encodeLimitWaitMarker({
        limitName: MAX_MODEL_RUNS_PER_24H_ENV,
        limit: 1,
        dueAtMs: T0 + 2 * DAY,
        parkedAtMs: T0,
        carriedError: null,
      });
      await reconcileLimitWaitCommentForRow({
        store,
        api: forge.api,
        botUsername: "",
        row,
        nowMs: T0 + 1_000,
      });
      expect(forge.comments.find((c) => c.id === comment.id)!.body).toContain("2026-01-04 09:00 UTC");
      expect(forge.stats()).toEqual({ creates: 1, edits: 1 });

      await store.drop(row.jobKey);
      await reconcileLimitWaitCommentForRow({
        store,
        api: forge.api,
        botUsername: "",
        row,
        nowMs: T0 + 2_000,
      });
      expect(forge.comments.find((c) => c.id === comment.id)!.body).toContain("This wait has ended.");
      expect(await store.limitWaitNotices.get("kirmanak", "demo", 12)).toBeUndefined();
      expect(forge.stats()).toEqual({ creates: 1, edits: 2 });
    });
  });

  test("a park and a router tick at the same moment leave exactly one comment", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
      const gate = deferredGate();
      forge.state.findGate = gate.promise;
      const park = tick(store, forge.api, home, workdir, {
        now: T0,
        extras: throwing(
          "implement",
          new ModelRunLimitWaitError({
            limitName: MAX_MODEL_RUNS_PER_24H_ENV,
            limit: 1,
            dueAtMs: T0 + DAY,
          })
        ),
      });
      await waitFor(() => forge.calls().find === 1, "the park to claim and search");

      await reconcileLimitWaitCommentsOnTick({ store, api: forge.api, botUsername: "jumi", nowMs: T0 });
      expect(forge.calls()).toEqual({ find: 1, create: 0, update: 0 });

      gate.release();
      forge.state.findGate = null;
      await park;
      expect(forge.comments.filter((c) => c.index === 12)).toHaveLength(1);
      expect(forge.stats()).toEqual({ creates: 1, edits: 0 });
      expect(forge.calls()).toEqual({ find: 1, create: 1, update: 0 });
      const notice = await store.limitWaitNotices.get("kirmanak", "demo", 12);
      expect(notice?.claimToken).toBeNull();
      expect(notice?.commentId).toBe(forge.comments[0]!.id);
    });
  });

  test("a park that lands during an ended-branch search keeps the notice for the next tick", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      forge.state.failCreate = true;
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
      await tick(store, forge.api, home, workdir, {
        now: T0,
        extras: throwing(
          "implement",
          new ModelRunLimitWaitError({
            limitName: MAX_MODEL_RUNS_PER_24H_ENV,
            limit: 1,
            dueAtMs: T0 + DAY,
          })
        ),
      });
      expect(forge.comments).toHaveLength(0);
      const pending = await store.limitWaitNotices.get("kirmanak", "demo", 12);
      expect(pending?.commentId).toBeNull();
      const row = store.rows[0]!;
      await store.drop(row.jobKey);

      const endedAt = T0 + 5 * 60_000;
      const gate = deferredGate();
      forge.state.findGate = gate.promise;
      const ended = reconcileLimitWaitCommentForRow({
        store,
        api: forge.api,
        botUsername: "jumi",
        row,
        nowMs: endedAt,
      });
      await waitFor(() => forge.calls().find === 2, "the ended-branch search to start");

      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d2" }));
      await tick(store, forge.api, home, workdir, {
        now: endedAt + 1_000,
        extras: throwing(
          "implement",
          new ModelRunLimitWaitError({
            limitName: MAX_MODEL_RUNS_PER_24H_ENV,
            limit: 1,
            dueAtMs: T0 + 2 * DAY,
          })
        ),
      });
      expect(forge.calls()).toEqual({ find: 2, create: 1, update: 0 });

      forge.state.failCreate = false;
      forge.state.findGate = null;
      gate.release();
      await ended;
      expect(await store.limitWaitNotices.get("kirmanak", "demo", 12)).toBeDefined();

      await reconcileLimitWaitCommentsOnTick({
        store,
        api: forge.api,
        botUsername: "jumi",
        nowMs: endedAt + 2_000,
      });
      const comments = forge.comments.filter((c) => c.index === 12);
      expect(comments).toHaveLength(1);
      expect(comments[0]!.body).toContain("model starts per 24 hours");
      expect(comments[0]!.body).toContain("2026-01-04 09:00 UTC or sooner");
      expect((await store.limitWaitNotices.get("kirmanak", "demo", 12))?.commentId).toBe(comments[0]!.id);
    });
  });

  test("20 ticks within a minute after a refused post make no forge requests; the comment appears after five minutes", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      forge.state.failCreate = true;
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
      await tick(store, forge.api, home, workdir, {
        now: T0,
        extras: throwing(
          "implement",
          new ModelRunLimitWaitError({
            limitName: MAX_MODEL_RUNS_PER_24H_ENV,
            limit: 1,
            dueAtMs: T0 + DAY,
          })
        ),
      });
      expect(forge.comments).toHaveLength(0);
      const refused = forge.calls();
      expect(refused).toEqual({ find: 1, create: 1, update: 0 });

      for (let i = 0; i < 20; i++) {
        await reconcileLimitWaitCommentsOnTick({
          store,
          api: forge.api,
          botUsername: "jumi",
          nowMs: T0 + 1_000 + i * 2_000,
        });
      }
      expect(forge.calls()).toEqual(refused);

      forge.state.failCreate = false;
      await reconcileLimitWaitCommentsOnTick({
        store,
        api: forge.api,
        botUsername: "jumi",
        nowMs: T0 + 5 * 60_000 - 1,
      });
      expect(forge.comments).toHaveLength(0);
      await reconcileLimitWaitCommentsOnTick({
        store,
        api: forge.api,
        botUsername: "jumi",
        nowMs: T0 + 5 * 60_000,
      });
      expect(forge.comments.filter((c) => c.index === 12)).toHaveLength(1);
      expect(forge.comments[0]!.body).toContain("model starts per 24 hours");
      expect(forge.stats()).toEqual({ creates: 1, edits: 0 });
      expect(forge.calls()).toEqual({ find: 2, create: 2, update: 0 });
    });
  });

  test("an ownership-unclear comment is searched at most once per five minutes", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
      await tick(store, forge.api, home, workdir, {
        now: T0,
        extras: throwing(
          "implement",
          new ModelRunLimitWaitError({
            limitName: MAX_MODEL_RUNS_PER_24H_ENV,
            limit: 1,
            dueAtMs: T0 + DAY,
          })
        ),
      });
      forge.comments[0]!.body += "\nchanged by hand";
      const row = store.rows[0]!;
      row.error = encodeLimitWaitMarker({
        limitName: MAX_MODEL_RUNS_PER_24H_ENV,
        limit: 1,
        dueAtMs: T0 + 2 * DAY,
        parkedAtMs: T0,
        carriedError: null,
      });
      await reconcileLimitWaitCommentForRow({
        store,
        api: forge.api,
        botUsername: "jumi",
        row,
        nowMs: T0 + 1_000,
      });
      expect(forge.calls()).toEqual({ find: 2, create: 1, update: 0 });
      for (let i = 0; i < 20; i++) {
        await reconcileLimitWaitCommentsOnTick({
          store,
          api: forge.api,
          botUsername: "jumi",
          nowMs: T0 + 2_000 + i * 2_000,
        });
      }
      expect(forge.calls()).toEqual({ find: 2, create: 1, update: 0 });
      expect(forge.comments[0]!.body).toContain("changed by hand");
    });
  });

  test("an older edit that finishes late does not stay visible after a newer wait appears", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      await store.enqueueIssue(
        makeIssueJob({ issueNumber: 12, prNumber: 50, mode: "follow-up", headSha: "headsha", delivery: "f1" })
      );
      await tick(store, forge.api, home, workdir, {
        now: T0,
        extras: throwing(
          "followUp",
          new ModelRunLimitWaitError({
            limitName: MAX_MODEL_RUNS_PER_24H_ENV,
            limit: 1,
            dueAtMs: T0 + DAY,
          })
        ),
      });
      const olderRow = store.rows[0]!;
      olderRow.error = encodeLimitWaitMarker({
        limitName: MAX_MODEL_RUNS_PER_24H_ENV,
        limit: 1,
        dueAtMs: T0 + 2 * DAY,
        parkedAtMs: T0,
        carriedError: null,
      });
      const gate = deferredGate();
      forge.state.updateGate = gate.promise;
      const older = reconcileLimitWaitCommentForRow({
        store,
        api: forge.api,
        botUsername: "jumi",
        row: olderRow,
        nowMs: T0 + 1_000,
      });
      await waitFor(() => forge.calls().update === 1, "the older edit to start");

      await store.enqueueIssue(
        makeIssueJob({ issueNumber: 13, prNumber: 50, mode: "conflict", headSha: "headsha2", delivery: "c1" })
      );
      const newerRow = store.rows.find((r) => r.delivery === "c1")!;
      newerRow.error = encodeLimitWaitMarker({
        limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
        limit: 80,
        dueAtMs: T0 + 4 * DAY,
        parkedAtMs: T0 + 2_000,
        carriedError: null,
      });
      await reconcileLimitWaitCommentForRow({
        store,
        api: forge.api,
        botUsername: "jumi",
        row: newerRow,
        nowMs: T0 + 2_000,
      });
      expect(forge.calls()).toEqual({ find: 2, create: 1, update: 1 });

      gate.release();
      forge.state.updateGate = null;
      await older;
      expect(forge.comments[0]!.body).toContain("follow-up task");
      expect(forge.comments[0]!.body).toContain("model starts per 24 hours");
      const afterOlder = await store.limitWaitNotices.get("kirmanak", "demo", 50);
      expect(afterOlder?.body).toBe(forge.comments[0]!.body);
      expect(afterOlder?.waitRowId).toBe(olderRow.id);

      await reconcileLimitWaitCommentForRow({
        store,
        api: forge.api,
        botUsername: "jumi",
        row: newerRow,
        nowMs: T0 + 3_000,
      });
      expect(forge.comments.filter((c) => c.index === 50)).toHaveLength(1);
      expect(forge.comments[0]!.body).toContain("conflict resolution task");
      expect(forge.comments[0]!.body).toContain("weekly subscription use");
      expect(forge.comments[0]!.body).not.toContain("model starts per 24 hours");
      expect(forge.stats()).toEqual({ creates: 1, edits: 2 });
      const notice = await store.limitWaitNotices.get("kirmanak", "demo", 50);
      expect(notice?.body).toBe(forge.comments[0]!.body);
      expect(notice?.waitRowId).toBe(newerRow.id);
      expect(forge.calls()).toEqual({ find: 3, create: 1, update: 2 });
    });
  });

  test("an expired claim's late older edit cannot overwrite the newer confirmed body and the next pass restores it", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const forge = statefulComments();
      await store.enqueueIssue(
        makeIssueJob({ issueNumber: 12, prNumber: 50, mode: "follow-up", headSha: "headsha", delivery: "f1" })
      );
      await tick(store, forge.api, home, workdir, {
        now: T0,
        extras: throwing(
          "followUp",
          new ModelRunLimitWaitError({
            limitName: MAX_MODEL_RUNS_PER_24H_ENV,
            limit: 1,
            dueAtMs: T0 + DAY,
          })
        ),
      });
      const olderRow = store.rows.find((row) => row.delivery === "f1")!;
      olderRow.error = encodeLimitWaitMarker({
        limitName: MAX_MODEL_RUNS_PER_24H_ENV,
        limit: 1,
        dueAtMs: T0 + 2 * DAY,
        parkedAtMs: T0,
        carriedError: null,
      });
      const gate = deferredGate();
      forge.state.updateGates.push(gate.promise);
      const older = reconcileLimitWaitCommentForRow({
        store,
        api: forge.api,
        botUsername: "jumi",
        row: olderRow,
        nowMs: T0 + 1_000,
      });
      await waitFor(() => forge.calls().update === 1, "the older edit to start");

      await store.enqueueIssue(
        makeIssueJob({ issueNumber: 13, prNumber: 50, mode: "conflict", headSha: "headsha2", delivery: "c1" })
      );
      const newerRow = store.rows.find((row) => row.delivery === "c1")!;
      newerRow.error = encodeLimitWaitMarker({
        limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV,
        limit: 80,
        dueAtMs: T0 + 4 * DAY,
        parkedAtMs: T0 + 2_000,
        carriedError: null,
      });
      // The older claim expires while its edit is in flight; the newer wait claims and confirms.
      const newerNow = T0 + 1_000 + 2 * 60_000 + 1;
      await reconcileLimitWaitCommentForRow({
        store,
        api: forge.api,
        botUsername: "jumi",
        row: newerRow,
        nowMs: newerNow,
      });
      expect(forge.comments[0]!.body).toContain("conflict resolution task");
      expect(forge.comments[0]!.body).toContain("weekly subscription use");
      expect(forge.stats()).toEqual({ creates: 1, edits: 1 });
      const newerConfirmed = await store.limitWaitNotices.get("kirmanak", "demo", 50);
      expect(newerConfirmed?.body).toContain("weekly subscription use");
      expect(newerConfirmed?.waitRowId).toBe(newerRow.id);

      gate.release();
      await older;
      expect(forge.comments[0]!.body).toContain("follow-up task");
      const afterLate = await store.limitWaitNotices.get("kirmanak", "demo", 50);
      expect(afterLate?.body).toContain("weekly subscription use");
      expect(afterLate?.body).not.toContain("follow-up task");
      expect(afterLate?.waitRowId).toBe(newerRow.id);
      expect(afterLate?.needsCheck).toBe(true);

      // The next pass notices the late overwrite and shows the newest wait again.
      await reconcileLimitWaitCommentForRow({
        store,
        api: forge.api,
        botUsername: "jumi",
        row: newerRow,
        nowMs: newerNow + 1_000,
      });
      expect(forge.comments.filter((c) => c.index === 50)).toHaveLength(1);
      expect(forge.comments[0]!.body).toContain("conflict resolution task");
      expect(forge.comments[0]!.body).toContain("weekly subscription use");
      expect(forge.comments[0]!.body).not.toContain("follow-up task");
      const final = await store.limitWaitNotices.get("kirmanak", "demo", 50);
      expect(final?.body).toBe(forge.comments[0]!.body);
      expect(final?.waitRowId).toBe(newerRow.id);
      expect(final?.needsCheck).toBe(false);
    });
  });

  test("a later target on one tick still claims for a full TTL after an earlier target's slow search", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statefulComments();
    for (const number of [12, 13]) {
      await store.enqueueIssue(makeIssueJob({ issueNumber: number, delivery: `d${number}` }));
      const row = store.rows.find((candidate) => candidate.issueNumber === number)!;
      row.error = encodeLimitWaitMarker({
        limitName: MAX_MODEL_RUNS_PER_24H_ENV,
        limit: 1,
        dueAtMs: T0 + DAY,
        parkedAtMs: T0,
        carriedError: null,
      });
      await store.limitWaitNotices.put({
        owner: "kirmanak",
        repo: "demo",
        number,
        commentId: null,
        body: null,
        waitKey: null,
        waitRowId: null,
        updatedAt: T0,
        claimToken: null,
        claimExpiresAt: null,
        retryAfter: null,
        needsCheck: false,
        endRequested: false,
      });
    }
    const firstGate = deferredGate();
    const secondGate = deferredGate();
    forge.state.findGates.push(firstGate.promise, secondGate.promise);
    const clock = { now: T0 };
    const tick = reconcileLimitWaitCommentsOnTick({
      store,
      api: forge.api,
      botUsername: "jumi",
      nowMs: () => clock.now,
    });
    await waitFor(() => forge.calls().find === 1, "the first target to search");
    // The first target spends longer than a claim TTL in its forge search.
    clock.now = T0 + 2 * 60_000 + 10_000;
    firstGate.release();
    await waitFor(() => forge.calls().find === 2, "the second target to search");
    const row13 = store.rows.find((candidate) => candidate.issueNumber === 13)!;
    await reconcileLimitWaitCommentForRow({
      store,
      api: forge.api,
      botUsername: "jumi",
      row: row13,
      nowMs: clock.now,
    });
    expect(forge.calls()).toEqual({ find: 2, create: 1, update: 0 });
    secondGate.release();
    await tick;
    expect(forge.calls()).toEqual({ find: 2, create: 2, update: 0 });
    expect(forge.comments.filter((comment) => comment.index === 12)).toHaveLength(1);
    expect(forge.comments.filter((comment) => comment.index === 13)).toHaveLength(1);
    expect(forge.stats()).toEqual({ creates: 2, edits: 0 });
  });

  test("a park during an ended-notice delete keeps a pending record so the next tick posts it", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statefulComments();
    await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
    const first = store.rows[0]!;
    first.error = encodeLimitWaitMarker({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      limit: 1,
      dueAtMs: T0 + DAY,
      parkedAtMs: T0,
      carriedError: null,
    });
    await reconcileLimitWaitCommentForRow({
      store,
      api: forge.api,
      botUsername: "jumi",
      row: first,
      nowMs: T0,
    });
    const original = forge.comments.find((comment) => comment.index === 12)!;
    expect(original.body).toContain("model starts per 24 hours");
    await store.drop(first.jobKey);

    const notices = store.limitWaitNotices;
    const originalDeleteClaimed = notices.deleteClaimed;
    notices.deleteClaimed = async (owner, repo, number, token) => {
      // A worker parks a new wait in the refresh-to-delete gap; its own claim
      // fails while this pass still holds the record.
      await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d2" }));
      const parked = store.rows.find((candidate) => candidate.delivery === "d2")!;
      parked.error = encodeLimitWaitMarker({
        limitName: MAX_MODEL_RUNS_PER_24H_ENV,
        limit: 1,
        dueAtMs: T0 + 2 * DAY,
        parkedAtMs: T0 + 10_000,
        carriedError: null,
      });
      return originalDeleteClaimed.call(notices, owner, repo, number, token);
    };
    try {
      const endedAt = T0 + 10_000;
      await reconcileLimitWaitCommentForRow({
        store,
        api: forge.api,
        botUsername: "jumi",
        row: first,
        nowMs: endedAt,
      });
      expect(forge.comments.find((comment) => comment.index === 12)?.body).toContain("This wait has ended.");
      expect(await store.limitWaitNotices.get("kirmanak", "demo", 12)).toBeDefined();

      await reconcileLimitWaitCommentsOnTick({
        store,
        api: forge.api,
        botUsername: "jumi",
        nowMs: endedAt + 1_000,
      });
      const comments = forge.comments.filter((comment) => comment.index === 12);
      expect(comments).toHaveLength(1);
      expect(comments[0]!.id).toBe(original.id);
      expect(comments[0]!.body).toContain("model starts per 24 hours");
      expect(comments[0]!.body).toContain("2026-01-04 09:00 UTC or sooner");
    } finally {
      notices.deleteClaimed = originalDeleteClaimed;
    }
  });
});

describe("limit wait comment closed targets", () => {
  test("closing an issue leaves a queued and a running implement job unchanged", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statefulComments();
    await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
    await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d2", tracker: "jira", trackerId: "7" }));
    const leased = await store.lease("worker-1", 60_000, new Date(T0), WORKER_JOB_KINDS);
    expect(leased).toBeDefined();
    const before = store.rows.map((row) => ({ ...row }));
    expect(before.filter((row) => row.kind === "implement")).toHaveLength(2);
    expect(before.filter((row) => row.state === "queued")).toHaveLength(1);
    expect(before.filter((row) => row.state === "leased")).toHaveLength(1);

    const handler = createWorkerFetchHandler(
      makeWorkerConfig({
        forge: "github",
        githubWebhookSecret: "webhook-secret",
        botUsername: "jumi",
      }),
      {
        queue: { enqueue: (job) => store.enqueueIssue(job) },
        holdStore: store,
        api: forge.api as never,
        logger: () => undefined,
      }
    );
    const raw = encodeJson(
      makeIssuePayload({
        action: "closed",
        issue: makeIssue({
          number: 12,
          state: "closed",
          labels: [],
          assignee: null,
          assignees: [],
          html_url: "https://github.com/kirmanak/demo/issues/12",
        }),
        repository: makeRepo({
          full_name: "kirmanak/demo",
          html_url: "https://github.com/kirmanak/demo",
          clone_url: "https://github.com/kirmanak/demo.git",
        }),
        sender: makeUser({ login: "alice", type: "User" }),
      })
    );
    const signature = await signBody(raw, "webhook-secret");
    const response = await handler(
      new Request("https://worker.test/webhooks/github", {
        method: "POST",
        body: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer,
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": `sha256=${signature}`,
          "x-github-event": "issues",
          "x-github-delivery": "github-close-leaves-implement-jobs",
        },
      })
    );
    expect(response.status).toBe(202);
    expect(store.rows).toEqual(before);
  });

  test("a parked GitHub issue closed through the worker-server handler ends its wait comment", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statefulComments();
    await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
    const parked = store.rows[0]!;
    parked.error = encodeLimitWaitMarker({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      limit: 1,
      dueAtMs: T0 + DAY,
      parkedAtMs: T0,
      carriedError: null,
    });
    await reconcileLimitWaitCommentForRow({
      store,
      api: forge.api,
      botUsername: "jumi",
      row: parked,
      nowMs: T0,
    });
    expect(forge.comments.find((comment) => comment.index === 12)?.body).toContain("model starts per 24 hours");

    const handler = createWorkerFetchHandler(
      makeWorkerConfig({
        forge: "github",
        githubWebhookSecret: "webhook-secret",
        botUsername: "jumi",
      }),
      {
        queue: { enqueue: (job) => store.enqueueIssue(job) },
        holdStore: store,
        api: forge.api as never,
        logger: () => undefined,
      }
    );
    const raw = encodeJson(
      makeIssuePayload({
        action: "closed",
        issue: makeIssue({
          number: 12,
          state: "closed",
          labels: [],
          assignee: null,
          assignees: [],
          html_url: "https://github.com/kirmanak/demo/issues/12",
        }),
        repository: makeRepo({
          full_name: "kirmanak/demo",
          html_url: "https://github.com/kirmanak/demo",
          clone_url: "https://github.com/kirmanak/demo.git",
        }),
        sender: makeUser({ login: "alice", type: "User" }),
      })
    );
    const signature = await signBody(raw, "webhook-secret");
    const response = await handler(
      new Request("https://worker.test/webhooks/github", {
        method: "POST",
        body: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer,
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": `sha256=${signature}`,
          "x-github-event": "issues",
          "x-github-delivery": "github-close-limit-wait",
        },
      })
    );
    expect(response.status).toBe(202);
    expect(forge.comments.find((comment) => comment.index === 12)?.body).toContain("This wait has ended.");
    expect(await store.limitWaitNotices.get("kirmanak", "demo", 12)).toBeUndefined();
  });

  test("a failed end edit on GitHub issue close finishes on the next tick after access returns", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statefulComments();
    await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
    const parked = store.rows[0]!;
    parked.error = encodeLimitWaitMarker({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      limit: 1,
      dueAtMs: T0 + DAY,
      parkedAtMs: T0,
      carriedError: null,
    });
    await reconcileLimitWaitCommentForRow({
      store,
      api: forge.api,
      botUsername: "jumi",
      row: parked,
      nowMs: T0,
    });
    expect(forge.comments.find((comment) => comment.index === 12)?.body).toContain("model starts per 24 hours");
    await store.enqueueIssue(
      makeIssueJob({ issueNumber: 12, prNumber: 50, mode: "follow-up", headSha: "headsha", delivery: "f1" })
    );

    const handler = createWorkerFetchHandler(
      makeWorkerConfig({
        forge: "github",
        githubWebhookSecret: "webhook-secret",
        botUsername: "jumi",
      }),
      {
        queue: { enqueue: (job) => store.enqueueIssue(job) },
        holdStore: store,
        api: forge.api as never,
        logger: () => undefined,
      }
    );
    forge.state.failUpdate = true;
    const raw = encodeJson(
      makeIssuePayload({
        action: "closed",
        issue: makeIssue({
          number: 12,
          state: "closed",
          labels: [],
          assignee: null,
          assignees: [],
          html_url: "https://github.com/kirmanak/demo/issues/12",
        }),
        repository: makeRepo({
          full_name: "kirmanak/demo",
          html_url: "https://github.com/kirmanak/demo",
          clone_url: "https://github.com/kirmanak/demo.git",
        }),
        sender: makeUser({ login: "alice", type: "User" }),
      })
    );
    const signature = await signBody(raw, "webhook-secret");
    const response = await handler(
      new Request("https://worker.test/webhooks/github", {
        method: "POST",
        body: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer,
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": `sha256=${signature}`,
          "x-github-event": "issues",
          "x-github-delivery": "github-close-limit-wait-failed-edit",
        },
      })
    );
    expect(response.status).toBe(202);
    expect(forge.comments.find((comment) => comment.index === 12)?.body).toContain("model starts per 24 hours");
    expect(store.rows.find((row) => row.kind === "implement")?.state).toBe("queued");
    expect(store.rows.find((row) => row.kind === "implement")?.cancelRequested).toBe(false);
    expect(store.rows.find((row) => row.kind === "follow-up")?.state).toBe("queued");
    expect((await store.limitWaitNotices.get("kirmanak", "demo", 12))?.endRequested).toBe(true);

    forge.state.failUpdate = false;
    await reconcileLimitWaitCommentsOnTick({
      store,
      api: forge.api,
      botUsername: "jumi",
      nowMs: Date.now() + 1_000,
    });
    expect(forge.comments.find((comment) => comment.index === 12)?.body).toContain("model starts per 24 hours");
    await reconcileLimitWaitCommentsOnTick({
      store,
      api: forge.api,
      botUsername: "jumi",
      nowMs: Date.now() + 5 * 60_000 + 1_000,
    });
    expect(forge.comments.find((comment) => comment.index === 12)?.body).toContain("This wait has ended.");
    expect(forge.comments.filter((comment) => comment.index === 12)).toHaveLength(1);
    expect(await store.limitWaitNotices.get("kirmanak", "demo", 12)).toBeUndefined();

    await reconcileLimitWaitCommentForRow({
      store,
      api: forge.api,
      botUsername: "jumi",
      row: parked,
      nowMs: Date.now() + 10 * 60_000,
    });
    expect(forge.comments.find((comment) => comment.index === 12)?.body).toContain("model starts per 24 hours");
    expect(forge.comments.filter((comment) => comment.index === 12)).toHaveLength(1);
    expect((await store.limitWaitNotices.get("kirmanak", "demo", 12))?.endRequested).toBe(false);
  });

  test("a failed end edit on issue close still ends on the next tick while the job is leased", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statefulComments();
    await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
    const parked = store.rows[0]!;
    parked.error = encodeLimitWaitMarker({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      limit: 1,
      dueAtMs: T0 + DAY,
      parkedAtMs: T0,
      carriedError: null,
    });
    await reconcileLimitWaitCommentForRow({
      store,
      api: forge.api,
      botUsername: "jumi",
      row: parked,
      nowMs: T0,
    });
    forge.state.failUpdate = true;
    await reconcileLimitWaitCommentForClosedTarget({
      store,
      api: forge.api,
      botUsername: "jumi",
      target: { owner: "kirmanak", repo: "demo", number: 12 },
      logger: () => undefined,
    });
    expect((await store.limitWaitNotices.get("kirmanak", "demo", 12))?.endRequested).toBe(true);
    parked.state = "leased";
    parked.leasedBy = "worker-1";
    parked.leasedUntil = T0 + DAY;

    forge.state.failUpdate = false;
    await reconcileLimitWaitCommentsOnTick({
      store,
      api: forge.api,
      botUsername: "jumi",
      nowMs: Date.now() + 5 * 60_000 + 1_000,
    });
    expect(forge.comments.find((comment) => comment.index === 12)?.body).toContain("This wait has ended.");
    expect(await store.limitWaitNotices.get("kirmanak", "demo", 12)).toBeUndefined();
  });

  test("a parked Gitea issue closed through the worker-server handler ends its wait comment", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statefulComments();
    await store.enqueueIssue(makeIssueJob({ issueNumber: 12, delivery: "d1" }));
    const parked = store.rows[0]!;
    parked.error = encodeLimitWaitMarker({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      limit: 1,
      dueAtMs: T0 + DAY,
      parkedAtMs: T0,
      carriedError: null,
    });
    await reconcileLimitWaitCommentForRow({
      store,
      api: forge.api,
      botUsername: "jumi",
      row: parked,
      nowMs: T0,
    });
    expect(forge.comments.find((comment) => comment.index === 12)?.body).toContain("model starts per 24 hours");

    const handler = createWorkerFetchHandler(
      makeWorkerConfig({
        forge: "gitea",
        webhookSecret: "webhook-secret",
        botUsername: "jumi",
      }),
      {
        queue: { enqueue: (job) => store.enqueueIssue(job) },
        holdStore: store,
        api: forge.api as never,
        logger: () => undefined,
      }
    );
    const raw = encodeJson(
      makeIssuePayload({
        action: "closed",
        issue: makeIssue({ number: 12, state: "closed" }),
        repository: makeRepo(),
        sender: makeUser({ login: "alice", type: "User" }),
      })
    );
    const signature = await signBody(raw, "webhook-secret");
    const response = await handler(
      new Request("https://worker.test/webhooks/gitea", {
        method: "POST",
        body: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer,
        headers: {
          "content-type": "application/json",
          "x-gitea-signature": signature,
          "x-gitea-event": "issues",
          "x-gitea-delivery": "gitea-close-limit-wait-issue",
        },
      })
    );
    expect(response.status).toBe(202);
    expect(forge.comments.find((comment) => comment.index === 12)?.body).toContain("This wait has ended.");
    expect(await store.limitWaitNotices.get("kirmanak", "demo", 12)).toBeUndefined();
    expect(store.rows.find((row) => row.kind === "implement")?.state).toBe("queued");
    expect(store.rows.find((row) => row.kind === "implement")?.cancelRequested).toBe(false);
  });

  test("a parked GitHub pull request closed through the worker-server handler ends its wait comment", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statefulComments();
    (forge.api as unknown as { getPR: () => Promise<unknown> }).getPR = async () =>
      makePR({ number: 50, state: "closed", merged: true });
    await store.enqueueIssue(
      makeIssueJob({ issueNumber: 12, prNumber: 50, mode: "follow-up", headSha: "headsha", delivery: "f1" })
    );
    const parked = store.rows[0]!;
    parked.error = encodeLimitWaitMarker({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      limit: 1,
      dueAtMs: T0 + DAY,
      parkedAtMs: T0,
      carriedError: null,
    });
    await reconcileLimitWaitCommentForRow({
      store,
      api: forge.api,
      botUsername: "jumi",
      row: parked,
      nowMs: T0,
    });
    expect(forge.comments.find((comment) => comment.index === 50)?.body).toContain("model starts per 24 hours");

    const handler = createWorkerFetchHandler(
      makeWorkerConfig({
        forge: "github",
        githubWebhookSecret: "webhook-secret",
        botUsername: "jumi",
      }),
      {
        queue: { enqueue: (job) => store.enqueueIssue(job) },
        holdStore: store,
        api: forge.api as never,
        logger: () => undefined,
      }
    );
    const repo = makeRepo({
      full_name: "kirmanak/demo",
      html_url: "https://github.com/kirmanak/demo",
      clone_url: "https://github.com/kirmanak/demo.git",
    });
    const raw = encodeJson(
      makePayload({
        action: "closed",
        pull_request: makePR({
          number: 50,
          state: "closed",
          merged: true,
          html_url: "https://github.com/kirmanak/demo/pull/50",
          user: makeUser({ login: "alice", type: "User" }),
          head: {
            label: "kirmanak:feature",
            ref: "feature",
            sha: "headsha",
            repo,
            repo_id: repo.id,
          },
        }),
        repository: repo,
        sender: makeUser({ login: "alice", type: "User" }),
      })
    );
    const signature = await signBody(raw, "webhook-secret");
    const response = await handler(
      new Request("https://worker.test/webhooks/github", {
        method: "POST",
        body: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer,
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": `sha256=${signature}`,
          "x-github-event": "pull_request",
          "x-github-delivery": "github-close-limit-wait-pr",
        },
      })
    );
    expect(response.status).toBe(202);
    expect(forge.comments.find((comment) => comment.index === 50)?.body).toContain("This wait has ended.");
    expect(await store.limitWaitNotices.get("kirmanak", "demo", 50)).toBeUndefined();
  });

  test("a parked Gitea pull request closed through the worker-server handler ends its wait comment", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statefulComments();
    (forge.api as unknown as { getPR: () => Promise<unknown> }).getPR = async () =>
      makePR({ number: 50, state: "closed", merged: true });
    await store.enqueueIssue(
      makeIssueJob({ issueNumber: 12, prNumber: 50, mode: "follow-up", headSha: "headsha", delivery: "f1" })
    );
    const parked = store.rows[0]!;
    parked.error = encodeLimitWaitMarker({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      limit: 1,
      dueAtMs: T0 + DAY,
      parkedAtMs: T0,
      carriedError: null,
    });
    await reconcileLimitWaitCommentForRow({
      store,
      api: forge.api,
      botUsername: "jumi",
      row: parked,
      nowMs: T0,
    });
    expect(forge.comments.find((comment) => comment.index === 50)?.body).toContain("model starts per 24 hours");

    const handler = createWorkerFetchHandler(
      makeWorkerConfig({
        forge: "gitea",
        webhookSecret: "webhook-secret",
        botUsername: "jumi",
      }),
      {
        queue: { enqueue: (job) => store.enqueueIssue(job) },
        holdStore: store,
        api: forge.api as never,
        logger: () => undefined,
      }
    );
    const raw = encodeJson(
      makePayload({
        action: "closed",
        pull_request: makePR({ number: 50, state: "closed", merged: true }),
        repository: makeRepo(),
        sender: makeUser({ login: "alice", type: "User" }),
      })
    );
    const signature = await signBody(raw, "webhook-secret");
    const response = await handler(
      new Request("https://worker.test/webhooks/gitea", {
        method: "POST",
        body: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer,
        headers: {
          "content-type": "application/json",
          "x-gitea-signature": signature,
          "x-gitea-event": "pull_request",
          "x-gitea-delivery": "gitea-close-limit-wait-pr",
        },
      })
    );
    expect(response.status).toBe(202);
    expect(forge.comments.find((comment) => comment.index === 50)?.body).toContain("This wait has ended.");
    expect(await store.limitWaitNotices.get("kirmanak", "demo", 50)).toBeUndefined();
  });
});
