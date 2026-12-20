import { describe, expect, test } from "bun:test";
import type { ServiceConfig } from "../src/config.ts";
import { publishPiPersistedReview } from "../src/pi_recovery_publish.ts";
import type { Check, CheckPayload, Comment, PullReview } from "../src/ports.ts";
import type { ReviewJobRecord, ReviewJobStore } from "../src/review_jobs.ts";
import { publishPersistedJob } from "../src/server.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { makeBranch, makeComment, makeFile, makePR } from "./fixtures.ts";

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
const DISCLOSURE_LINE = "Reviewer family also wrote this PR: no other family available";
const DISCLOSED_MARKDOWN = `Looks good\n\n${DISCLOSURE_LINE}\n<!-- jumi-check: success -->`;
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

function row(markdown = MARKDOWN): ReviewJobRecord {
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
    resultMarkdown: markdown,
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
  headSettingsInvalid?: boolean;
}) {
  const writes = { reviews: 0, comments: 0, commentUpdates: 0, submits: 0, statuses: 0 };
  const postedReviews: Array<{ body?: string }> = [];
  const postedComments: string[] = [];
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
    createPullReview: async (_owner, _repo, _index, review) => {
      writes.reviews += 1;
      postedReviews.push(review as { body?: string });
      return { id: 501 };
    },
    submitPullReview: async () => {
      writes.submits += 1;
      return { id: 501 };
    },
    createIssueComment: async (_owner, _repo, _index, body) => {
      writes.comments += 1;
      postedComments.push(body);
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
    ...(opts.headSettingsInvalid
      ? {
          getPRFiles: async () => [makeFile({ filename: ".jumi.yml" })],
          getRepoFile: async (_owner: string, repo: string) =>
            repo === REPO ? { found: true as const, content: "automerge: 1\n" } : { found: false as const },
        }
      : {}),
  });
  return { api, writes, postedStatus: () => postedStatus, postedReviews, postedComments };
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

  test("saved success replay still fails an invalid head settings file instead of publishing green", async () => {
    const { api, writes, postedStatus, postedReviews } = fakeForge({
      reviews: [],
      comments: [],
      statuses: [],
      headSettingsInvalid: true,
    });
    const saved = row();
    saved.recoveryOutcome = {
      version: 1,
      state: "success",
      reason: "No blocking issues",
      statusDescription: "No blocking issues",
      comment: "Looks good",
      runner: RUNNER,
    };
    const result = await publishPiPersistedReview(api, config(), saved, () => undefined);
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain(".jumi.yml is invalid");
    expect(writes.reviews).toBe(0);
    expect(writes.comments).toBe(0);
    expect(postedReviews).toHaveLength(0);
    expect(writes.statuses).toBe(1);
    expect(postedStatus()?.state).toBe("failure");
    expect(postedStatus()?.description).toContain(".jumi.yml is invalid");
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

  test("replays the saved disclosure decision on the recovered Gitea verdict once", async () => {
    const { api, writes, postedReviews } = fakeForge({ reviews: [], comments: [], statuses: [] });
    const result = await publishPiPersistedReview(api, config(), row(DISCLOSED_MARKDOWN), () => undefined);
    expect(result).toEqual({ status: "posted" });
    expect(writes.reviews).toBe(1);
    expect(writes.statuses).toBe(1);
    const body = postedReviews[0]?.body ?? "";
    expect(body.split(DISCLOSURE_LINE)).toHaveLength(2);
    expect(body.indexOf(DISCLOSURE_LINE)).toBeLessThan(body.indexOf("<!-- jumi-check: success"));
  });

  test("omits the line on recovered Gitea verdict when the saved outcome has none", async () => {
    const { api, postedReviews } = fakeForge({ reviews: [], comments: [], statuses: [] });
    const result = await publishPiPersistedReview(api, config(), row(), () => undefined);
    expect(result).toEqual({ status: "posted" });
    expect(postedReviews[0]?.body ?? "").not.toContain(DISCLOSURE_LINE);
  });

  test("leaves an attributable Gitea verdict alone even when its body carries the line", async () => {
    const disclosedBody = verdictBody(1).replace("Looks good", `Looks good\n\n${DISCLOSURE_LINE}`);
    const { api, writes } = fakeForge({
      reviews: [{ ...verdictReview(), body: disclosedBody }],
      comments: [],
      statuses: [verdictStatus()],
    });
    const result = await publishPiPersistedReview(api, config(), row(DISCLOSED_MARKDOWN), () => undefined);
    expect(result).toEqual({ status: "posted" });
    expect(writes).toEqual({ reviews: 0, comments: 0, commentUpdates: 0, submits: 0, statuses: 0 });
  });

  test("missing or changed Gitea PR head authorizes no recovered verdict write", async () => {
    for (const head of ["", "otherhead"] as const) {
      const api = makeReviewApi({
        getPR: async () =>
          makePR({
            number: PR_NUMBER,
            head: makeBranch({ sha: head }),
          }),
        listPullReviews: async () => [],
        listIssueComments: async () => [],
        listCommitStatuses: async () => [],
      });
      await expect(publishPiPersistedReview(api, config(), row(DISCLOSED_MARKDOWN), () => undefined)).rejects.toThrow();
      expect(api.callsTo("createPullReview")).toHaveLength(0);
      expect(api.callsTo("createIssueComment")).toHaveLength(0);
      expect(api.callsTo("updateIssueComment")).toHaveLength(0);
      expect(api.callsTo("createCommitStatus")).toHaveLength(0);
    }
  });
});

describe("saved verdict publication on GitHub", () => {
  function githubConfig(): ServiceConfig {
    return { ...config(), forge: "github" } as ServiceConfig;
  }

  test("Pi recovery keeps the saved disclosure line once before the trailer", async () => {
    const reviews: string[] = [];
    const comments: string[] = [];
    const api = makeReviewApi({
      getPR: async () => makePR({ number: PR_NUMBER, head: makeBranch({ sha: HEAD }) }),
      listIssueComments: async () => [],
      listPullReviews: async () => [],
      listPullReviewComments: async () => [],
      listCommitStatuses: async () => [],
      createPullReview: async (_owner, _repo, _index, review) => {
        reviews.push((review as { body?: string }).body ?? "");
        return { id: 501 };
      },
      createIssueComment: async (_owner, _repo, _index, body) => {
        comments.push(body);
        return makeComment({ body });
      },
    });
    const result = await publishPersistedJob(
      api,
      githubConfig(),
      { ...row(DISCLOSED_MARKDOWN), harnessMode: "pi" } as ReviewJobRecord,
      () => undefined
    );
    expect(result.status).toBe("posted");
    expect(comments).toHaveLength(0);
    expect(reviews).toHaveLength(1);
    const body = reviews[0] ?? "";
    expect(body.split(DISCLOSURE_LINE)).toHaveLength(2);
    expect(body.indexOf(DISCLOSURE_LINE)).toBeLessThan(body.indexOf("<!-- jumi-check: success"));
  });

  test("missing or changed GitHub PR head authorizes no saved verdict write", async () => {
    for (const head of ["", "otherhead"] as const) {
      const api = makeReviewApi({
        getPR: async () => makePR({ number: PR_NUMBER, head: makeBranch({ sha: head }) }),
        listIssueComments: async () => [],
        listPullReviews: async () => [],
        listPullReviewComments: async () => [],
        listCommitStatuses: async () => [],
      });
      await expect(
        publishPersistedJob(
          api,
          githubConfig(),
          { ...row(DISCLOSED_MARKDOWN), harnessMode: "pi" } as ReviewJobRecord,
          () => undefined
        )
      ).rejects.toThrow(/head moved|withholds writes|missing head|head unreadable/);
      expect(api.callsTo("createPullReview")).toHaveLength(0);
      expect(api.callsTo("createIssueComment")).toHaveLength(0);
      expect(api.callsTo("updateIssueComment")).toHaveLength(0);
      expect(api.callsTo("createCommitStatus")).toHaveLength(0);
    }
  });
});
