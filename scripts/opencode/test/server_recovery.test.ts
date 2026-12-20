import { describe, expect, test } from "bun:test";
import type { Comment, InlineComment, PullReview, ReviewApi } from "../src/ports.ts";
import { MemoryReviewJobStore, type ReviewJobRecord } from "../src/review_jobs.ts";
import { reclaimExpiredJobs } from "../src/server.ts";
import { resolveSavedOutcomeAdvisoryInputs } from "../src/server_recovery.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { makeBranch, makeConfig, makeFile, makeJob, makePR, makeUser } from "./fixtures.ts";

/**
 * Strict advisory-history reconstruction (jumi#1443): with no usable saved
 * outcome, the recovering row's own verdict/inlines are excluded by
 * row/container attribution while earlier and reused inlines and separate
 * same-head reviews stay in the history.
 */

const OWNER = "kirmanak";
const REPO = "demo";
const PR = 7;
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const BOT = "jumi";
const RUNNER = "pi:route-a";
const ROW_ID = 42;
const MARKER = `<!-- jumi-review:${OWNER}/${REPO}#${PR} -->`;
const MARKDOWN = "src/demo.ts:1: 🟡 risk: race in cache\n<!-- jumi-check: failure -->";
const RACE_LINE = "src/demo.ts:1: 🟡 risk: race in cache";

function topBody(rowValue: number, text: string, opts: { rowMarker?: boolean; trailer?: string } = {}): string {
  const rowLine = opts.rowMarker === false ? "" : `<!-- jumi-review-row: ${rowValue} -->\n`;
  return (
    `${MARKER}\n${rowLine}### Jumi review\n\nReviewed commit: \`${HEAD}\`\n\n${RUNNER}\n\n${text}\n\n` +
    `<!-- jumi-check: ${opts.trailer ?? "success"} -->`
  );
}

function review(id: number, body: string, at: string, login = BOT): PullReview {
  return {
    id,
    body,
    user: makeUser({ login }),
    state: "APPROVED",
    commit_id: HEAD,
    submitted_at: at,
  } as PullReview;
}

function raceInline(id: number, reviewId: number | undefined): InlineComment {
  return {
    id,
    body: `🟡 risk: race in cache\n\n${MARKER}`,
    path: "src/demo.ts",
    new_position: 1,
    pull_request_review_id: reviewId,
    user: makeUser({ login: BOT }),
    created_at: "2026-01-01T00:00:03Z",
    updated_at: "2026-01-01T00:00:03Z",
    html_url: `https://gitea.example/${OWNER}/${REPO}/pulls/${PR}#issuecomment-${id}`,
  } as InlineComment;
}

const ROW_CREATED_AT = Date.parse("2026-01-01T00:00:00Z");

function row(createdAt: number = ROW_CREATED_AT): ReviewJobRecord {
  return {
    id: ROW_ID,
    owner: OWNER,
    repo: REPO,
    prNumber: PR,
    headSha: HEAD,
    resultMarkdown: MARKDOWN,
    resultRunner: RUNNER,
    createdAt,
  } as unknown as ReviewJobRecord;
}

function historyApi(opts: { reviews?: PullReview[]; comments?: Comment[]; inlines?: InlineComment[] }): ReviewApi {
  return makeReviewApi({
    listPullReviews: async () => opts.reviews ?? [],
    listIssueComments: async () => opts.comments ?? [],
    listPullReviewComments: async () => opts.inlines ?? [],
    getPRFiles: async () => [makeFile({ filename: "src/demo.ts" })],
  });
}

const T = (n: number) => `2026-01-01T00:00:${String(n).padStart(2, "0")}Z`;

describe("strict advisory history reconstruction (jumi#1443)", () => {
  test("excludes the recovering row's own verdict and separate-container inline", async () => {
    const reviews = [
      review(201, topBody(91, "prior one"), T(1)),
      review(202, topBody(92, "prior two"), T(2)),
      review(203, "", T(3)),
      review(204, topBody(ROW_ID, "see inline"), T(4)),
    ];
    const result = await resolveSavedOutcomeAdvisoryInputs(
      historyApi({ reviews, inlines: [raceInline(9001, 203)] }),
      row(),
      BOT,
      { strict: true }
    );
    expect(result.reviewRound).toBe(3);
    expect(result.previousFindings ?? []).not.toContain(RACE_LINE);
  });

  test("preserves an earlier inline reused by the current review (repeated risk)", async () => {
    const reviews = [
      review(201, topBody(91, "prior one"), T(1)),
      review(210, "", T(2)),
      review(211, topBody(92, "prior two"), T(3)),
      review(212, topBody(ROW_ID, "see inline"), T(4)),
    ];
    const result = await resolveSavedOutcomeAdvisoryInputs(
      historyApi({ reviews, inlines: [raceInline(9001, 210)] }),
      row(),
      BOT,
      { strict: true }
    );
    expect(result.reviewRound).toBe(3);
    expect(result.previousFindings ?? []).toContain(RACE_LINE);
  });

  test("distinct same-text rounds count separately; retries, carries and empty containers do not", async () => {
    const shared = "shared prior text";
    const carryBody =
      `${MARKER}\n<!-- jumi-review-row: 93 -->\n### Jumi review\n\nReviewed commit: \`${HEAD}\`\n\n${RUNNER}\n\n` +
      `Carried forward from \`${HEAD}\`\n\n<!-- jumi-check: success -->`;
    const reviews = [
      review(201, topBody(91, shared), T(1)),
      review(202, topBody(91, shared), T(2)),
      review(203, carryBody, T(3)),
      review(210, "", T(4)),
      review(301, topBody(0, shared, { rowMarker: false }), T(5)),
      review(302, topBody(0, shared, { rowMarker: false }), T(6)),
      review(303, topBody(92, shared), T(7)),
      review(304, topBody(ROW_ID, "current"), T(8)),
    ];
    const result = await resolveSavedOutcomeAdvisoryInputs(historyApi({ reviews }), row(), BOT, { strict: true });
    // Prior logical rounds: row 91 (retry collapsed), legacy artifacts 301
    // and 302 (identical text, distinct reviews), row 92. Carry + empty
    // container add none. Current row is round five.
    expect(result.reviewRound).toBe(5);
  });

  test("earlier round's orphan inline container predating this row stays in previous findings", async () => {
    // An earlier round posted its inline batch at T(3) and then left no
    // eligible verdict (its verdict POST failed or was dismissed), so the
    // pure container sits after the preceding eligible review at T(2).
    // It predates this row (created at T(4)), so ordering alone must not
    // attribute it to this row: it stays in the history and the repeated
    // risk is a previous finding, not a new round-three advisory.
    const reviews = [
      review(201, topBody(91, "prior one"), T(1)),
      review(202, topBody(92, "prior two"), T(2)),
      review(203, "", T(3)),
      review(204, topBody(ROW_ID, "see inline"), T(5)),
    ];
    const result = await resolveSavedOutcomeAdvisoryInputs(
      historyApi({ reviews, inlines: [raceInline(9001, 203)] }),
      row(Date.parse(T(4))),
      BOT,
      { strict: true }
    );
    expect(result.reviewRound).toBe(3);
    expect(result.previousFindings ?? []).toContain(RACE_LINE);
  });

  test("inline alone (no own top-level verdict yet) is excluded from previous findings", async () => {
    // The container at T(3) falls inside this row's window (the row was
    // created at T(0) by the `row()` default), which is the positive
    // evidence that this row first published the inline.
    const reviews = [
      review(201, topBody(91, "prior one"), T(1)),
      review(202, topBody(92, "prior two"), T(2)),
      review(203, "", T(3)),
    ];
    const result = await resolveSavedOutcomeAdvisoryInputs(
      historyApi({ reviews, inlines: [raceInline(9001, 203)] }),
      row(),
      BOT,
      { strict: true }
    );
    expect(result.reviewRound).toBe(3);
    expect(result.previousFindings ?? []).not.toContain(RACE_LINE);
  });

  test("ambiguous inline attribution (no container) withholds the history", async () => {
    const reviews = [
      review(201, topBody(91, "prior one"), T(1)),
      review(202, topBody(92, "prior two"), T(2)),
      review(204, topBody(ROW_ID, "see inline"), T(4)),
    ];
    await expect(
      resolveSavedOutcomeAdvisoryInputs(historyApi({ reviews, inlines: [raceInline(9001, undefined)] }), row(), BOT, {
        strict: true,
      })
    ).rejects.toThrow(/history unreadable|attribution ambiguous/);
  });

  test("copied markers on another author's comment establish neither ownership nor a round", async () => {
    const reviews = [review(201, topBody(91, "prior one"), T(1)), review(204, topBody(ROW_ID, "current"), T(3))];
    const copied = {
      id: 555,
      body: topBody(ROW_ID, "copied current text"),
      user: makeUser({ login: "alice" }),
      created_at: T(2),
      updated_at: T(2),
    } as Comment;
    const result = await resolveSavedOutcomeAdvisoryInputs(historyApi({ reviews, comments: [copied] }), row(), BOT, {
      strict: true,
    });
    expect(result.reviewRound).toBe(2);
  });

  test("complete empty history means round one with no previous findings", async () => {
    const result = await resolveSavedOutcomeAdvisoryInputs(historyApi({}), row(), BOT, { strict: true });
    expect(result).toEqual({ reviewRound: 1 });
  });

  test("router reclaim settles an older-writer row (markdown+runner, no outcome) once across two reclaims", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD, delivery: "older-writer" }));
    const leased = await store.lease("engine-1", 60_000);
    if (!leased) throw new Error("lease failed");
    await store.saveResult(leased.id, "engine-1", {
      kind: "markdown",
      markdown: MARKDOWN,
      runner: RUNNER,
      harnessMode: "pi",
    });
    // Forge times relative to the leased row's real creation time: the
    // priors predate it, its own inline container and verdict follow it.
    const at = (offsetMs: number) => new Date(leased.createdAt + offsetMs).toISOString();
    const reviews = [
      review(201, topBody(91, "prior one"), at(-2_000)),
      review(202, topBody(92, "prior two"), at(-1_000)),
      review(203, "", at(1_000)),
      review(204, topBody(leased.id, "see inline"), at(2_000)),
    ];
    const api = makeReviewApi({
      listPullReviews: async () => reviews,
      listIssueComments: async () => [],
      listPullReviewComments: async () => [raceInline(9001, 203)],
      listCommitStatuses: async () => [],
      getPR: async () =>
        makePR({
          number: PR,
          head: makeBranch({ sha: HEAD }),
          user: makeUser({ login: "alice" }),
          state: "open",
          merged: false,
        }),
      getRepo: async () => ({ default_branch: "main", private: false, visibility: "public" }) as never,
      getRepoFile: async () => ({ found: false }),
      getPRFiles: async () => [makeFile({ filename: "src/demo.ts" })],
    });
    await store.expireLease(leased.id, "engine-1", new Date(), RUNNER);
    const config = makeConfig({
      forge: "gitea",
      harnessMode: "pi",
      botUsername: BOT,
      blockingQuestionAuthors: [],
      automergeEnabled: false,
      maxJobAttempts: 5,
    });
    await reclaimExpiredJobs(store, api, config, () => undefined);
    const settled = await store.get(leased.id);
    expect(settled?.state).toBe("succeeded");
    expect(settled?.recoveryOutcome?.state).toBe("success");
    expect(settled?.recoveryOutcome?.statusDescription).toBe("1 non-blocking risk");
    expect(api.callsTo("createPullReview")).toHaveLength(0);
    expect(api.callsTo("createCommitStatus")).toHaveLength(1);
    expect(JSON.stringify(api.callsTo("createCommitStatus"))).toContain("1 non-blocking risk");
    await reclaimExpiredJobs(store, api, config, () => undefined);
    expect((await store.get(leased.id))?.state).toBe("succeeded");
    expect(api.callsTo("createPullReview")).toHaveLength(0);
    expect(api.callsTo("createCommitStatus")).toHaveLength(1);
  });

  test("non-strict fail-open path stays unreadable-tolerant", async () => {
    const api = makeReviewApi({
      listPullReviews: async () => {
        throw new Error("down");
      },
      listIssueComments: async () => {
        throw new Error("down");
      },
      listPullReviewComments: async () => {
        throw new Error("down");
      },
    });
    await expect(resolveSavedOutcomeAdvisoryInputs(api, row(), BOT)).resolves.toEqual({ reviewRound: 1 });
  });
});
