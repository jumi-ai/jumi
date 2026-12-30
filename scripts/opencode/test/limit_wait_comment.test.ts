import { describe, expect, test } from "bun:test";
import { MAX_API_KEY_USD_PER_MONTH_ENV } from "../src/api_key_spend.ts";
import { shouldEnqueueIssueCommentFollowUp } from "../src/followup_webhook.ts";
import {
  beforeModelRun,
  bindActiveModelRunLease,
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
import { cancelLedgerWorkerJobs } from "../src/worker_webhook.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeComment, makeIssue, makeIssueJob, makePR, makeRepo, makeUser, makeWorkerConfig } from "./fixtures.ts";
import { withDirs } from "./harness/temp.ts";

const T0 = Date.UTC(2026, 0, 2, 9, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

interface FakeComment {
  index: number;
  id: number;
  body: string;
  user: { login: string };
}

function statefulComments(
  opts: { pulls?: () => Promise<unknown[]>; settings?: string | (() => string | undefined) } = {}
) {
  const comments: FakeComment[] = [];
  const state = { failFind: false, failCreate: false, failUpdate: false };
  let nextId = 1;
  let creates = 0;
  let edits = 0;
  const api = makeIssueApi({
    getRepo: async () => makeRepo(),
    getRepoFile: async () => {
      const content = typeof opts.settings === "function" ? opts.settings() : opts.settings;
      return content !== undefined ? { found: true as const, content } : { found: false as const };
    },
    listOpenPulls: async () => (opts.pulls ? await opts.pulls() : []) as never,
    findStickyIssueComment: async (_owner, _repo, index, botUsername, marker) => {
      if (state.failFind) throw new Error("forge unavailable");
      const found = comments.find(
        (c) => c.index === index && c.user.login.toLowerCase() === botUsername.toLowerCase() && c.body.includes(marker)
      );
      return found ? { id: found.id, body: found.body } : undefined;
    },
    createIssueComment: async (_owner, _repo, index, body) => {
      if (state.failCreate) throw new Error("forge unavailable");
      creates++;
      const comment: FakeComment = { index, id: nextId++, body, user: { login: "jumi" } };
      comments.push(comment);
      return { id: comment.id, body, user: comment.user, created_at: "", updated_at: "" };
    },
    updateIssueComment: async (_owner, _repo, commentId, body) => {
      if (state.failUpdate) throw new Error("forge unavailable");
      edits++;
      const found = comments.find((c) => c.id === commentId);
      if (found) found.body = body;
      return { id: commentId, body, user: { login: "jumi" }, created_at: "", updated_at: "" };
    },
  });
  const seed = (index: number, body: string, login = "jumi") => {
    const comment: FakeComment = { index, id: nextId++, body, user: { login } };
    comments.push(comment);
    return comment;
  };
  return { api, comments, state, seed, stats: () => ({ creates, edits }) };
}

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
      await cancelLedgerWorkerJobs({
        store,
        api: forge.api as never,
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 13,
        botUsername: "jumi",
      });
      expect((await store.get(2))?.state).toBe("cancelled");
      expect(forge.comments.find((c) => c.id === active.id)?.body).toContain("new issues per day");

      forge.state.failFind = false;
      forge.state.failUpdate = false;
      await tick(store, forge.api, home, workdir, { now: T0 + 2_000 });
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
