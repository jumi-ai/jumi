import { describe, expect, test } from "bun:test";
import { pickupPolicyForForge } from "../src/github_webhook.ts";
import { enqueueFollowUpFromReview } from "../src/handover.ts";
import type { ReviewApi } from "../src/review.ts";
import {
  clearPendingHandover,
  recordPendingHandover,
  resumePendingHandoffs,
  savedEffectiveBlockingQuestionAuthors,
} from "../src/review_handover_pending.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { makeConfig, makeIssue, makeJob, makePR, makeUser } from "./fixtures.ts";

function handoverApi(overrides: Parameters<typeof makeReviewApi>[0] = {}): ReviewApi & { reviews: number } {
  let reviews = 0;
  const fake = makeReviewApi({
    getPR: async () =>
      makePR({
        body: "Fixes #12",
        user: makeUser({ login: "jumi" }),
        head: { ...makePR().head, ref: "jumi/issue-12-fix", sha: "headsha" },
      }),
    createPullReview: async () => {
      reviews += 1;
      return { id: reviews };
    },
    ...overrides,
  });
  return Object.assign(fake, {
    get reviews() {
      return reviews;
    },
  });
}

async function seedTerminalReview(
  store: MemoryReviewJobStore,
  markdown: string,
  publishedStatus: "posted" | "updated" = "posted"
): Promise<number> {
  await store.enqueue(makeJob());
  const leased = await store.lease("engine-1", 60_000);
  if (!leased) throw new Error("lease failed");
  await store.saveResult(leased.id, "engine-1", { kind: "markdown", markdown });
  await recordPendingHandover(store, leased.id, publishedStatus);
  await store.markPublished(leased.id, "engine-1", { state: "succeeded", reason: undefined });
  return leased.id;
}

describe("review handover pending (memory)", () => {
  test("interrupt after verdict posts resumes exactly once with no extra review posts", async () => {
    const store = new MemoryReviewJobStore();
    const api = handoverApi();
    const config = makeConfig();
    const logs: string[] = [];
    const logger = (message: string) => logs.push(message);

    const reviewId = await seedTerminalReview(store, "blocking\n<!-- jumi-check: failure -->");
    expect(store.rows.find((row) => row.id === reviewId)?.state).toBe("succeeded");

    const beforeReviews = api.reviews;
    const first = await resumePendingHandoffs(store, api, config, logger);
    expect(first.completed).toBe(1);
    expect(first.failed).toBe(0);
    const followUps = store.rows.filter((row) => row.kind === "follow-up");
    expect(followUps).toHaveLength(1);
    expect(followUps[0]?.state).toBe("queued");
    expect(api.reviews).toBe(beforeReviews);

    const second = await resumePendingHandoffs(store, api, config, logger);
    expect(second.completed).toBe(0);
    expect(store.rows.filter((row) => row.kind === "follow-up")).toHaveLength(1);
    expect(api.reviews).toBe(beforeReviews);
  });

  test("a follow-up insert that fails once then succeeds yields one follow-up", async () => {
    const store = new MemoryReviewJobStore();
    const api = handoverApi();
    const config = makeConfig();
    const logger = () => undefined;

    await seedTerminalReview(store, "blocking\n<!-- jumi-check: failure -->");

    const realEnqueue = store.enqueueIssue.bind(store);
    let calls = 0;
    store.enqueueIssue = (async (job) => {
      calls += 1;
      if (calls === 1) throw new Error("ledger down");
      return realEnqueue(job);
    }) as typeof store.enqueueIssue;

    const failed = await resumePendingHandoffs(store, api, config, logger);
    expect(failed.failed).toBe(1);
    expect(store.rows.filter((row) => row.kind === "follow-up")).toHaveLength(0);

    store.enqueueIssue = realEnqueue;
    const ok = await resumePendingHandoffs(store, api, config, logger);
    expect(ok.completed).toBe(1);
    expect(store.rows.filter((row) => row.kind === "follow-up")).toHaveLength(1);

    const again = await resumePendingHandoffs(store, api, config, logger);
    expect(again.completed).toBe(0);
    expect(store.rows.filter((row) => row.kind === "follow-up")).toHaveLength(1);
  });

  test("no-follow-up cases produce none and clear the pending", async () => {
    const store = new MemoryReviewJobStore();
    const api = handoverApi();
    const config = makeConfig();
    const logger = () => undefined;

    await seedTerminalReview(store, "ok\n<!-- jumi-check: success -->");
    const first = await resumePendingHandoffs(store, api, config, logger);
    expect(first.completed).toBe(1);
    expect(store.rows.some((row) => row.kind === "follow-up")).toBe(false);
    const second = await resumePendingHandoffs(store, api, config, logger);
    expect(second.completed).toBe(0);
  });

  test("resumed pending handover uses the saved outcome's blocking authors under changed defaults", async () => {
    const store = new MemoryReviewJobStore();
    const api = handoverApi({
      getPR: async () =>
        makePR({
          body: "Fixes #12",
          user: makeUser({ login: "alice" }),
          head: { ...makePR().head, ref: "jumi/issue-12-fix", sha: "headsha" },
        }),
    });
    // Router restarted with changed deployment defaults: the author list
    // that produced the published failure is only in the saved outcome.
    const config = makeConfig({ blockingQuestionAuthors: [] });
    const logger = () => undefined;
    const markdown = "src/foo.ts:12: ❓ q: is the timeout intentional?\n<!-- jumi-check: success -->";

    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000);
    if (!leased) throw new Error("lease failed");
    await store.saveResult(leased.id, "engine-1", {
      kind: "markdown",
      markdown,
      recoveryOutcome: {
        version: 1,
        state: "failure",
        reason: "1 open question",
        statusDescription: "1 open question",
        comment: markdown,
        blockingQuestionAuthors: ["alice"],
        blockingQuestions: 1,
      },
    });
    await recordPendingHandover(store, leased.id, "posted");
    await store.markPublished(leased.id, "engine-1", { state: "succeeded", reason: "1 open question" });

    const resumed = await resumePendingHandoffs(store, api, config, logger);
    expect(resumed).toEqual({ completed: 1, failed: 0 });
    expect(store.rows.filter((row) => row.kind === "follow-up")).toHaveLength(1);

    const again = await resumePendingHandoffs(store, api, config, logger);
    expect(again.completed).toBe(0);
    expect(store.rows.filter((row) => row.kind === "follow-up")).toHaveLength(1);
  });

  test("resumed handover does not union live repo authors into a saved outcome's effective list", async () => {
    const store = new MemoryReviewJobStore();
    const api = handoverApi({
      getPR: async () =>
        makePR({
          body: "Fixes #12",
          user: makeUser({ login: "alice" }),
          head: { ...makePR().head, ref: "jumi/issue-12-fix", sha: "headsha" },
        }),
      // The repository file now names alice, but the saved outcome that
      // produced this question-only success had an empty effective list.
      getRepoFile: async (_owner: string, repo: string) =>
        repo === "demo"
          ? { found: true as const, content: "blocking_question_authors:\n  - alice\n" }
          : { found: false as const },
    });
    const config = makeConfig({ blockingQuestionAuthors: [] });
    const logger = () => undefined;
    const markdown = "src/foo.ts:12: ❓ q: is the timeout intentional?\n<!-- jumi-check: success -->";

    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000);
    if (!leased) throw new Error("lease failed");
    await store.saveResult(leased.id, "engine-1", {
      kind: "markdown",
      markdown,
      recoveryOutcome: {
        version: 1,
        state: "success",
        reason: "No blocking issues",
        statusDescription: "No blocking issues",
        comment: markdown,
        blockingQuestionAuthors: [],
        blockingQuestions: 0,
      },
    });
    await recordPendingHandover(store, leased.id, "posted");
    await store.markPublished(leased.id, "engine-1", { state: "succeeded", reason: "No blocking issues" });

    const resumed = await resumePendingHandoffs(store, api, config, logger);
    expect(resumed).toEqual({ completed: 1, failed: 0 });
    expect(store.rows.filter((row) => row.kind === "follow-up")).toHaveLength(0);

    const again = await resumePendingHandoffs(store, api, config, logger);
    expect(again.completed).toBe(0);
    expect(store.rows.filter((row) => row.kind === "follow-up")).toHaveLength(0);
  });

  test("saved authors are authoritative only on non-GitHub forges", () => {
    const row = {
      recoveryOutcome: {
        version: 1 as const,
        state: "failure" as const,
        reason: "1 open question",
        statusDescription: "1 open question",
        comment: "src/foo.ts:12: ❓ q: why?",
        blockingQuestionAuthors: ["alice"],
        blockingQuestions: 1,
      },
    };
    expect(savedEffectiveBlockingQuestionAuthors(row, [], "gitea")).toEqual({
      blockingQuestionAuthors: ["alice"],
      authoritative: true,
    });
    expect(savedEffectiveBlockingQuestionAuthors(row, ["bob"], "github")).toEqual({
      blockingQuestionAuthors: ["bob"],
      authoritative: false,
    });
    expect(savedEffectiveBlockingQuestionAuthors(row, ["bob"], " GitHub ")).toEqual({
      blockingQuestionAuthors: ["bob"],
      authoritative: false,
    });
  });

  test("GitHub resumed handover keeps the live union instead of a saved outcome's list", async () => {
    const store = new MemoryReviewJobStore();
    const api = handoverApi({
      getPR: async () =>
        makePR({
          body: "Fixes #12",
          user: makeUser({ login: "alice" }),
          head: { ...makePR().head, ref: "jumi/issue-12-fix", sha: "headsha" },
        }),
      getIssue: async () => makeIssue({ labels: [{ name: "jumi" }] }),
      // Live repository policy names alice; the saved outcome (which GitHub
      // handover must ignore) had an empty effective list.
      getRepoFile: async (_owner: string, repo: string) =>
        repo === "demo"
          ? { found: true as const, content: "blocking_question_authors:\n  - alice\n" }
          : { found: false as const },
    });
    const config = makeConfig({ forge: "github", blockingQuestionAuthors: [] });
    const logger = () => undefined;
    const markdown = "src/foo.ts:12: ❓ q: is the timeout intentional?\n<!-- jumi-check: success -->";

    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000);
    if (!leased) throw new Error("lease failed");
    await store.saveResult(leased.id, "engine-1", {
      kind: "markdown",
      markdown,
      recoveryOutcome: {
        version: 1,
        state: "success",
        reason: "No blocking issues",
        statusDescription: "No blocking issues",
        comment: markdown,
        blockingQuestionAuthors: [],
        blockingQuestions: 0,
      },
    });
    await recordPendingHandover(store, leased.id, "posted");
    await store.markPublished(leased.id, "engine-1", { state: "succeeded", reason: "No blocking issues" });

    const resumed = await resumePendingHandoffs(store, api, config, logger);
    expect(resumed).toEqual({ completed: 1, failed: 0 });
    expect(store.rows.filter((row) => row.kind === "follow-up")).toHaveLength(1);
  });

  test("maintainer-only reviews keep the hold pending and sit waiting", async () => {
    const store = new MemoryReviewJobStore();
    const statuses: Array<{ state: string }> = [];
    const api = handoverApi({
      createCommitStatus: (async (_owner, _repo, _sha, status) => {
        statuses.push(status);
        return status;
      }) as ReviewApi["createCommitStatus"],
    });
    const config = makeConfig();
    const logger = () => undefined;
    const markdown = "src/foo.ts:12: ❓ maintainer: please file a follow-up issue?\n<!-- jumi-check: success -->";

    await seedTerminalReview(store, markdown);
    const resumed = await resumePendingHandoffs(store, api, config, logger);
    expect(resumed.completed).toBe(1);
    expect(store.rows.some((row) => row.kind === "follow-up")).toBe(false);
    expect((await store.sits.get("kirmanak", "demo", 7))?.reason).toBe("waiting-maintainer");
    expect(statuses).toHaveLength(0);
  });

  test("immediate handover clears the pending so resume is a no-op", async () => {
    const store = new MemoryReviewJobStore();
    const api = handoverApi();
    const config = makeConfig();
    const logger = () => undefined;

    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000);
    if (!leased) throw new Error("lease failed");
    await store.saveResult(leased.id, "engine-1", {
      kind: "markdown",
      markdown: "blocking\n<!-- jumi-check: failure -->",
    });
    await recordPendingHandover(store, leased.id, "posted");
    await store.markPublished(leased.id, "engine-1", { state: "succeeded" });

    const current = await store.get(leased.id);
    const result = await enqueueFollowUpFromReview({
      store,
      api,
      row: current ?? leased,
      ...pickupPolicyForForge(config.forge, config.botUsername),
      published: { status: "posted" },
      markdown: "blocking\n<!-- jumi-check: failure -->",
      maxFollowupRounds: config.maxFollowupRounds,
      blockingQuestionAuthors: config.blockingQuestionAuthors,
      logger,
    });
    expect(result?.queued).toBe(true);
    await clearPendingHandover(store, leased.id);

    const resumed = await resumePendingHandoffs(store, api, config, logger);
    expect(resumed.completed).toBe(0);
    expect(store.rows.filter((row) => row.kind === "follow-up")).toHaveLength(1);
  });

  test("skipped verdicts never record a pending handover", async () => {
    const store = new MemoryReviewJobStore();
    const api = handoverApi();
    const config = makeConfig();
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000);
    if (!leased) throw new Error("lease failed");
    await recordPendingHandover(store, leased.id, "skipped");
    await store.markPublished(leased.id, "engine-1", { state: "skipped", reason: "draft" });
    const resumed = await resumePendingHandoffs(store, api, config, () => undefined);
    expect(resumed.completed).toBe(0);
    expect(store.rows.some((row) => row.kind === "follow-up")).toBe(false);
  });

  test("cancelled rows drop the orphan pending without a follow-up", async () => {
    const store = new MemoryReviewJobStore();
    const api = handoverApi();
    const config = makeConfig();
    const logger = () => undefined;

    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000);
    if (!leased) throw new Error("lease failed");
    await store.saveResult(leased.id, "engine-1", {
      kind: "markdown",
      markdown: "blocking\n<!-- jumi-check: failure -->",
    });
    await store.markCancelled(leased.id, "engine-1");
    expect(store.rows.find((row) => row.id === leased.id)?.state).toBe("cancelled");
    // A cancel that landed after the verdict posted but before the terminal
    // transition left this obligation behind.
    await recordPendingHandover(store, leased.id, "posted");

    const beforeReviews = api.reviews;
    const resumed = await resumePendingHandoffs(store, api, config, logger);
    expect(resumed.completed).toBe(1);
    expect(resumed.failed).toBe(0);
    expect(store.rows.some((row) => row.kind === "follow-up")).toBe(false);
    expect(api.reviews).toBe(beforeReviews);

    const again = await resumePendingHandoffs(store, api, config, logger);
    expect(again.completed).toBe(0);
  });
});
