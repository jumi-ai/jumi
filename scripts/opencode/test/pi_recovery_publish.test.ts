import { describe, expect, test } from "bun:test";
import type { ServiceConfig } from "../src/config.ts";
import { publishPiPersistedReview } from "../src/pi_recovery_publish.ts";
import type { Check, CheckPayload, Comment, PullReview } from "../src/ports.ts";
import type { ReviewJobRecord, ReviewJobStore } from "../src/review_jobs.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { makeBranch, makeComment, makePR } from "./fixtures.ts";

/**
 * Suppression coverage for Pi persisted-outcome recovery (jumi#1218):
 * `publishPiPersistedReview` skips the top-level verdict POST when the
 * attributable verdict is already on the forge and skips the verdict
 * status when the attributable status is already there, while still
 * publishing whatever effect is missing.
 */

const OWNER = "kirmanak";
const REPO = "demo";
const PR_NUMBER = 7;
const HEAD = "d90b7289701097dae3ffa3dc0ccdc348be552697";
const BOT = "jumi";
const RUNNER = "_Jumi · pi · spark_";
const MARKDOWN = "Looks good\n<!-- jumi-check: success -->";
const MARKER = `<!-- jumi-review:${OWNER}/${REPO}#${PR_NUMBER} -->`;

function verdictBody(rowId: number | string = 1): string {
  return (
    `${MARKER}\n<!-- jumi-review-row: ${String(rowId)} -->\n### Jumi review\n\nReviewed commit: \`${HEAD}\`\n\n${RUNNER}\n\n` +
    `Looks good\n\n<!-- jumi-check: success -->`
  );
}

function verdictReview(): PullReview {
  return { id: 11, body: verdictBody(1), user: { login: BOT }, state: "APPROVED" };
}

function verdictStatus(): Check {
  return {
    id: 21,
    context: "jumi/opencode-review",
    state: "success",
    description: "No blocking issues",
    target_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/7#jumi-review-row-1",
  };
}

function config(): ServiceConfig {
  return {
    botUsername: BOT,
    blockingQuestionAuthors: [],
    automergeRepos: [],
    home: "/tmp/jumi-pi-recovery-publish-test",
    automergeEnabled: false,
    trustedSenderLogins: [],
    webhookSecret: "test-secret",
    giteaUrl: "https://gitea.example",
  } as unknown as ServiceConfig;
}

function row(): ReviewJobRecord {
  return {
    id: 1,
    jobKey: `${OWNER}/${REPO}#${PR_NUMBER}:${HEAD}`,
    kind: "review",
    owner: OWNER,
    repo: REPO,
    prNumber: PR_NUMBER,
    headSha: HEAD,
    issueNumber: null,
    payload: null,
    delivery: "test",
    state: "leased",
    attempt: 1,
    leasedBy: "worker-1",
    leasedUntil: null,
    resultMarkdown: MARKDOWN,
    resultRunner: RUNNER,
    resultReason: null,
    error: null,
    pendingStatusAt: null,
    publishedAt: null,
    prUpdatedAt: null,
  } as unknown as ReviewJobRecord;
}

function fakeForge(opts: {
  reviews: PullReview[];
  comments: Comment[];
  statuses: Check[];
  prState?: string;
  prMerged?: boolean;
}) {
  const writes = { reviews: 0, comments: 0, commentUpdates: 0, submits: 0, statuses: 0 };
  let postedStatus: CheckPayload | undefined;
  const api = makeReviewApi({
    getPR: async () =>
      makePR({
        number: PR_NUMBER,
        head: makeBranch({ sha: HEAD }),
        state: (opts.prState ?? "open") as "open",
        merged: opts.prMerged ?? false,
      }),
    listPullReviews: async () => opts.reviews,
    listIssueComments: async () => opts.comments,
    listCommitStatuses: async () => opts.statuses,
    createPullReview: async () => {
      writes.reviews += 1;
      return { id: 501 };
    },
    submitPullReview: async () => {
      writes.submits += 1;
      return { id: 501 };
    },
    createIssueComment: async (_owner, _repo, _index, body) => {
      writes.comments += 1;
      return makeComment({ body });
    },
    updateIssueComment: async (_owner, _repo, commentId, body) => {
      writes.commentUpdates += 1;
      return makeComment({ id: commentId, body });
    },
    createCommitStatus: async (_owner, _repo, _sha, status) => {
      writes.statuses += 1;
      postedStatus = { ...status };
      return status;
    },
  });
  return { api, writes, postedStatus: () => postedStatus };
}

function fakeStore(fresh: ReviewJobRecord): ReviewJobStore {
  return {
    get: async () => fresh,
    isCancelRequested: async () => false,
    skipLatches: {} as ReviewJobStore["skipLatches"],
  } as unknown as ReviewJobStore;
}

describe("publishPiPersistedReview suppression", () => {
  test("verdict and status present posts nothing", async () => {
    const { api, writes } = fakeForge({ reviews: [verdictReview()], comments: [], statuses: [verdictStatus()] });
    const result = await publishPiPersistedReview(api, config(), row(), () => undefined);
    expect(result).toEqual({ status: "posted" });
    expect(writes).toEqual({ reviews: 0, comments: 0, commentUpdates: 0, submits: 0, statuses: 0 });
  });

  test("verdict present only still posts the missing status", async () => {
    const { api, writes, postedStatus } = fakeForge({ reviews: [verdictReview()], comments: [], statuses: [] });
    const result = await publishPiPersistedReview(api, config(), row(), () => undefined);
    expect(result).toEqual({ status: "posted" });
    expect(writes.reviews).toBe(0);
    expect(writes.comments).toBe(0);
    expect(writes.commentUpdates).toBe(0);
    expect(writes.submits).toBe(0);
    expect(writes.statuses).toBe(1);
    expect(postedStatus()?.state).toBe("success");
  });

  test("status present only still posts the missing verdict", async () => {
    const { api, writes } = fakeForge({ reviews: [], comments: [], statuses: [verdictStatus()] });
    const result = await publishPiPersistedReview(api, config(), row(), () => undefined);
    expect(result).toEqual({ status: "posted" });
    expect(writes.reviews).toBe(1);
    expect(writes.comments).toBe(0);
    expect(writes.commentUpdates).toBe(0);
    expect(writes.statuses).toBe(0);
  });

  test("neither present posts both verdict and status", async () => {
    const { api, writes, postedStatus } = fakeForge({ reviews: [], comments: [], statuses: [] });
    const result = await publishPiPersistedReview(api, config(), row(), () => undefined);
    expect(result).toEqual({ status: "posted" });
    expect(writes.reviews).toBe(1);
    expect(writes.statuses).toBe(1);
    expect(postedStatus()?.state).toBe("success");
  });

  test("both effects present on a merged PR still reports posted with no writes", async () => {
    const { api, writes } = fakeForge({
      reviews: [verdictReview()],
      comments: [],
      statuses: [verdictStatus()],
      prState: "closed",
      prMerged: true,
    });
    const result = await publishPiPersistedReview(api, config(), row(), () => undefined);
    expect(result).toEqual({ status: "posted" });
    expect(writes).toEqual({ reviews: 0, comments: 0, commentUpdates: 0, submits: 0, statuses: 0 });
  });

  test("both effects present on a merged PR with a succeeded row reports posted with no writes", async () => {
    const { api, writes } = fakeForge({
      reviews: [verdictReview()],
      comments: [],
      statuses: [verdictStatus()],
      prState: "closed",
      prMerged: true,
    });
    const leased = row();
    const store = fakeStore({ ...leased, state: "succeeded" } as unknown as ReviewJobRecord);
    const result = await publishPiPersistedReview(api, config(), leased, () => undefined, store);
    expect(result).toEqual({ status: "posted" });
    expect(writes).toEqual({ reviews: 0, comments: 0, commentUpdates: 0, submits: 0, statuses: 0 });
  });

  test("verdict only on a merged PR withholds the missing status write", async () => {
    const { api, writes } = fakeForge({
      reviews: [verdictReview()],
      comments: [],
      statuses: [],
      prState: "closed",
      prMerged: true,
    });
    await expect(publishPiPersistedReview(api, config(), row(), () => undefined)).rejects.toThrow(/withholds writes/);
    expect(writes).toEqual({ reviews: 0, comments: 0, commentUpdates: 0, submits: 0, statuses: 0 });
  });

  test("verdict only on a merged PR with a succeeded row withholds the missing status write", async () => {
    const { api, writes } = fakeForge({
      reviews: [verdictReview()],
      comments: [],
      statuses: [],
      prState: "closed",
      prMerged: true,
    });
    const leased = row();
    const store = fakeStore({ ...leased, state: "succeeded" } as unknown as ReviewJobRecord);
    await expect(publishPiPersistedReview(api, config(), leased, () => undefined, store)).rejects.toThrow(
      /withholds writes/
    );
    expect(writes).toEqual({ reviews: 0, comments: 0, commentUpdates: 0, submits: 0, statuses: 0 });
  });
});
