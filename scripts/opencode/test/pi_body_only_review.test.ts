import { describe, expect, test } from "bun:test";
import { PR_BODY_FENCE_END, PR_BODY_FENCE_START } from "../src/implement.ts";
import { maybeQueuePiBodyOnlyReview } from "../src/pi_body_only_review.ts";
import { refreshPiWorkerPrBody } from "../src/pi_pr_body.ts";
import type { IssueApi } from "../src/ports.ts";
import { BODY_ONLY_REVIEW_ACTION } from "../src/review.ts";
import type { ReviewJob } from "../src/types.ts";
import { makeBranch, makeComment, makePR, makeRepo, makeUser } from "./fixtures.ts";

const HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_HEAD = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function failingSticky(headSha: string) {
  return makeComment({
    id: 38022,
    body: [
      "<!-- jumi-review:kirmanak/demo#127 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${headSha}\``,
      "",
      "src/a.ts:10: 🔴 bug: null deref.",
      "<!-- jumi-check: failure -->",
    ].join("\n"),
    user: makeUser({ login: "jumi" }),
    created_at: "2026-09-11T00:00:00Z",
  });
}

function successSticky(headSha: string) {
  return makeComment({
    id: 38023,
    body: [
      "<!-- jumi-review:kirmanak/demo#127 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${headSha}\``,
      "",
      "No blocking issues.",
      "<!-- jumi-check: success -->",
    ].join("\n"),
    user: makeUser({ login: "jumi" }),
    created_at: "2026-09-12T00:00:00Z",
  });
}

function reviewApi(stickies: ReturnType<typeof makeComment>[]): IssueApi {
  return {
    listIssueComments: async () => [
      makeComment({ id: 55, body: "please fix the tests", user: makeUser({ login: "alice" }) }),
      ...stickies,
    ],
    listPullReviews: async () => [],
  } as unknown as IssueApi;
}

describe("pi same-head followup-body re-review", () => {
  test("follow-up no-changes with a body change on a failed head queues exactly one followup-body job", async () => {
    const queued: ReviewJob[] = [];
    const logs: string[] = [];
    await maybeQueuePiBodyOnlyReview({
      api: reviewApi([failingSticky(HEAD)]),
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      result: { status: "no-changes" },
      kind: "follow-up",
      refreshed: { changed: true, headSha: HEAD, prUpdatedAt: "2026-09-11T00:00:00Z" },
      fallbackHeadSha: HEAD,
      botUsername: "jumi",
      reviewQueue: {
        enqueue: (job: ReviewJob) => {
          queued.push(job);
          return { key: `${job.action}-${job.prNumber}`, queued: true };
        },
      },
      log: (message: string) => logs.push(message),
    });
    expect(queued).toHaveLength(1);
    expect(queued[0]?.action).toBe(BODY_ONLY_REVIEW_ACTION);
    expect(queued[0]?.prNumber).toBe(127);
    expect(queued[0]?.headSha).toBe(HEAD);
    expect(queued[0]?.delivery).toBe(`followup-body-127-${HEAD}`);
    expect(queued[0]?.prUpdatedAt).toBe("2026-09-11T00:00:00Z");
    expect(logs).toHaveLength(0);
  });

  test("a pushed fix queues no body-only review", async () => {
    const queued: ReviewJob[] = [];
    await maybeQueuePiBodyOnlyReview({
      api: reviewApi([failingSticky(HEAD)]),
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      result: { status: "pushed", prNumber: 127, htmlUrl: "https://example.test/pulls/127" },
      kind: "follow-up",
      refreshed: { changed: true, headSha: OTHER_HEAD },
      fallbackHeadSha: HEAD,
      botUsername: "jumi",
      reviewQueue: {
        enqueue: (job: ReviewJob) => {
          queued.push(job);
          return { key: `${job.action}-${job.prNumber}`, queued: true };
        },
      },
      log: () => undefined,
    });
    expect(queued).toHaveLength(0);
  });

  test("a body change on a passing head queues nothing", async () => {
    const queued: ReviewJob[] = [];
    await maybeQueuePiBodyOnlyReview({
      api: reviewApi([successSticky(HEAD)]),
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      result: { status: "no-changes" },
      kind: "follow-up",
      refreshed: { changed: true, headSha: HEAD },
      botUsername: "jumi",
      reviewQueue: {
        enqueue: (job: ReviewJob) => {
          queued.push(job);
          return { key: `${job.action}-${job.prNumber}`, queued: true };
        },
      },
      log: () => undefined,
    });
    expect(queued).toHaveLength(0);
  });

  test("a stuck outcome queues nothing even with a body change on a failed head", async () => {
    const queued: ReviewJob[] = [];
    await maybeQueuePiBodyOnlyReview({
      api: reviewApi([failingSticky(HEAD)]),
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      result: { status: "stuck" },
      kind: "follow-up",
      refreshed: { changed: true, headSha: HEAD },
      botUsername: "jumi",
      reviewQueue: {
        enqueue: (job: ReviewJob) => {
          queued.push(job);
          return { key: `${job.action}-${job.prNumber}`, queued: true };
        },
      },
      log: () => undefined,
    });
    expect(queued).toHaveLength(0);
  });

  test("an unchanged body or a non-follow-up kind queues nothing", async () => {
    for (const opts of [
      { kind: "follow-up" as const, refreshed: { changed: false, headSha: HEAD } },
      { kind: "conflict" as const, refreshed: { changed: true, headSha: HEAD } },
      { kind: "implement" as const, refreshed: { changed: true, headSha: HEAD } },
    ]) {
      const queued: ReviewJob[] = [];
      await maybeQueuePiBodyOnlyReview({
        api: reviewApi([failingSticky(HEAD)]),
        owner: "kirmanak",
        repo: "demo",
        prNumber: 127,
        result: { status: "no-changes" },
        kind: opts.kind,
        refreshed: opts.refreshed,
        botUsername: "jumi",
        reviewQueue: {
          enqueue: (job: ReviewJob) => {
            queued.push(job);
            return { key: `${job.action}-${job.prNumber}`, queued: true };
          },
        },
        log: () => undefined,
      });
      expect(queued).toHaveLength(0);
    }
  });

  test("a forge or enqueue failure is fail-open", async () => {
    const logs: string[] = [];
    await maybeQueuePiBodyOnlyReview({
      api: reviewApi([failingSticky(HEAD)]),
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      result: { status: "no-changes" },
      kind: "follow-up",
      refreshed: { changed: true, headSha: HEAD },
      botUsername: "jumi",
      reviewQueue: {
        enqueue: () => {
          throw new Error("ledger down");
        },
      },
      log: (message: string) => logs.push(message),
    });
    expect(logs).toHaveLength(1);
  });
});

describe("pi worker pr body refresh reporting", () => {
  const fenced = (text: string) => `${PR_BODY_FENCE_START}\n${text}\n${PR_BODY_FENCE_END}`;
  const posted = `Human note.\n\n${fenced("Old writeup.\n\nFixes #12\n\n_Jumi · opencode · openai/gpt-5.5_")}`;

  function bodyApi(initialBody: string) {
    const pr = makePR({ number: 127, body: initialBody });
    const live = {
      ...pr,
      head: makeBranch({ sha: HEAD, repo: makeRepo() }),
      updated_at: "2026-09-11T01:02:03Z",
    };
    let body = initialBody;
    const updated: string[] = [];
    const api = {
      getPR: async () => ({ ...live, body }),
      updatePullRequestBody: async (_o: string, _r: string, _n: number, next: string) => {
        body = next;
        updated.push(next);
        return { ...live, body };
      },
    } as unknown as IssueApi;
    return { api, updated };
  }

  test("a changed body reports changed with the live head", async () => {
    const { api, updated } = bodyApi(posted);
    const logs: string[] = [];
    const refreshed = await refreshPiWorkerPrBody({
      api,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      issueNumber: 12,
      description: "Only fix narrows scope: hold for a maintainer call.\n\nRefs #12",
      remaining: ["maintainer decision on scope"],
      runner: { type: "pi", model: "test-model" },
      secrets: [],
      log: (message: string) => logs.push(message),
    });
    expect(updated).toHaveLength(1);
    expect(refreshed.changed).toBe(true);
    expect(refreshed.headSha).toBe(HEAD);
    expect(refreshed.prUpdatedAt).toBe("2026-09-11T01:02:03Z");
  });

  test("an identical body reports unchanged with the live head", async () => {
    const { api } = bodyApi(posted);
    const first = await refreshPiWorkerPrBody({
      api,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      issueNumber: 12,
      description: "Only fix narrows scope: hold for a maintainer call.\n\nRefs #12",
      remaining: ["maintainer decision on scope"],
      runner: { type: "pi", model: "test-model" },
      secrets: [],
      log: () => undefined,
    });
    expect(first.changed).toBe(true);
    const second = await refreshPiWorkerPrBody({
      api,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      issueNumber: 12,
      description: "Only fix narrows scope: hold for a maintainer call.\n\nRefs #12",
      remaining: ["maintainer decision on scope"],
      runner: { type: "pi", model: "test-model" },
      secrets: [],
      log: () => undefined,
    });
    expect(second).toEqual({ changed: false, headSha: HEAD, prUpdatedAt: "2026-09-11T01:02:03Z" });
  });
});
