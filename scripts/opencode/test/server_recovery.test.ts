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

function otherInline(id: number, reviewId: number): InlineComment {
  return {
    ...raceInline(id, reviewId),
    body: `🟡 risk: stale lock in queue\n\n${MARKER}`,
    path: "src/queue.ts",
    new_position: 4,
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
    // and 302 (identical marker-less text: one republished round, keyed by
    // normalized body), row 92. Carry + empty container add none. Current
    // row is round four.
    expect(result.reviewRound).toBe(4);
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

  test("pre-preceding same-head container with an unpublished sibling stays in previous findings", async () => {
    // A same-head re-review row repeats finding A from the previous
    // same-head round but not sibling B. That round's inline batch (A+B,
    // same HEAD stamp) was posted at T(2), before its verdict at T(3) --
    // the immediately preceding eligible review -- and inside this row's
    // creation window. The ordering conclusively makes it an earlier
    // round's container, so the mixed batch must stay in the history
    // instead of withholding as ambiguous attribution.
    const reviews = [
      review(201, topBody(91, "prior one"), T(1)),
      review(203, "", T(2)),
      review(202, topBody(92, "prior two"), T(3)),
      review(204, topBody(ROW_ID, "see inline"), T(5)),
    ];
    const result = await resolveSavedOutcomeAdvisoryInputs(
      historyApi({ reviews, inlines: [raceInline(9001, 203), otherInline(9002, 203)] }),
      row(),
      BOT,
      { strict: true }
    );
    expect(result.reviewRound).toBe(3);
    expect(result.previousFindings ?? []).toContain(RACE_LINE);
    expect(result.previousFindings ?? []).toContain("src/queue.ts:4: 🟡 risk: stale lock in queue");
  });

  test("predating same-head container with an unpublished sibling stays in previous findings", async () => {
    // Same mixed A+B batch, but posted after the preceding eligible
    // review at T(2) and before this row was created at T(4): the
    // creation window conclusively makes it an earlier round's.
    const reviews = [
      review(201, topBody(91, "prior one"), T(1)),
      review(202, topBody(92, "prior two"), T(2)),
      review(203, "", T(3)),
      review(204, topBody(ROW_ID, "see inline"), T(5)),
    ];
    const result = await resolveSavedOutcomeAdvisoryInputs(
      historyApi({ reviews, inlines: [raceInline(9001, 203), otherInline(9002, 203)] }),
      row(Date.parse(T(4))),
      BOT,
      { strict: true }
    );
    expect(result.reviewRound).toBe(3);
    expect(result.previousFindings ?? []).toContain(RACE_LINE);
    expect(result.previousFindings ?? []).toContain("src/queue.ts:4: 🟡 risk: stale lock in queue");
  });

  test("pre-preceding dismissed or non-empty containers stay in previous findings", async () => {
    // The same ordering evidence must win over the dismissed/pending and
    // non-empty-body withholding branches, not only over the purity
    // branch: an earlier round's container that precedes the preceding
    // eligible review is conclusively not this row's.
    for (const container of [
      { ...review(203, "", T(2)), dismissed: true },
      review(203, "earlier inline batch note", T(2)),
    ]) {
      const reviews = [
        review(201, topBody(91, "prior one"), T(1)),
        container,
        review(202, topBody(92, "prior two"), T(3)),
        review(204, topBody(ROW_ID, "see inline"), T(5)),
      ];
      const result = await resolveSavedOutcomeAdvisoryInputs(
        historyApi({ reviews, inlines: [raceInline(9001, 203)] }),
        row(),
        BOT,
        { strict: true }
      );
      expect(result.reviewRound).toBe(3);
      expect(result.previousFindings ?? []).toContain(RACE_LINE);
    }
  });

  test("own inline container before a later verdict published without the row marker is not a previous finding", async () => {
    // This row's own batch (container T3, HEAD stamp) sits before its
    // own verdict at T4, which was published without the per-row marker
    // and is therefore the latest eligible review. Ordering before that
    // verdict must not classify the batch as an earlier round: the
    // preceding review carries no distinct row marker, so the container
    // falls through to window/head/shape attribution and is excluded.
    const reviews = [
      review(201, topBody(91, "prior one"), T(1)),
      review(202, topBody(92, "prior two"), T(2)),
      review(203, "", T(3)),
      review(204, topBody(0, "see inline", { rowMarker: false }), T(4)),
    ];
    const result = await resolveSavedOutcomeAdvisoryInputs(
      historyApi({ reviews, inlines: [raceInline(9001, 203)] }),
      row(),
      BOT,
      { strict: true }
    );
    expect(result.previousFindings ?? []).not.toContain(RACE_LINE);
  });

  test("own inline container before a later older-head verdict is not a previous finding", async () => {
    // A stale verdict for an older head lands after this row's inline
    // batch and is the latest eligible review. It is a distinct row,
    // but its reviewed SHA is not the container's head, so ordering
    // before it proves nothing about the batch: the HEAD-stamped pure
    // container inside this row's window is this row's own.
    const OLD_HEAD = "a".repeat(40);
    const staleBody =
      `${MARKER}\n<!-- jumi-review-row: 77 -->\n### Jumi review\n\nReviewed commit: \`${OLD_HEAD}\`\n\n${RUNNER}\n\nstale prior\n\n` +
      `<!-- jumi-check: success -->`;
    const reviews = [
      review(201, topBody(91, "prior one"), T(1)),
      review(202, topBody(92, "prior two"), T(2)),
      review(203, "", T(3)),
      { ...review(204, staleBody, T(4)), commit_id: OLD_HEAD },
    ];
    const result = await resolveSavedOutcomeAdvisoryInputs(
      historyApi({ reviews, inlines: [raceInline(9001, 203)] }),
      row(),
      BOT,
      { strict: true }
    );
    expect(result.previousFindings ?? []).not.toContain(RACE_LINE);
  });

  test("earlier-head orphan container inside this row's window stays in previous findings", async () => {
    // A row leased for an older head keeps running after this row is
    // enqueued for HEAD and posts its separate inline batch (commit_id =
    // the older head) after this row's creation. Its verdict POST is then
    // lost, leaving a pure orphan container after the preceding eligible
    // review and inside this row's window. The creation window alone must
    // not attribute it to this row: the head stamps prove an earlier
    // round, so the repeated risk stays a previous finding.
    const OLD_HEAD = "a".repeat(40);
    const reviews = [
      review(201, topBody(91, "prior one"), T(1)),
      review(202, topBody(92, "prior two"), T(2)),
      { ...review(203, "", T(3)), commit_id: OLD_HEAD },
      review(204, topBody(ROW_ID, "see inline"), T(4)),
    ];
    const result = await resolveSavedOutcomeAdvisoryInputs(
      historyApi({ reviews, inlines: [{ ...raceInline(9001, 203), commit_id: OLD_HEAD }] }),
      row(),
      BOT,
      { strict: true }
    );
    expect(result.reviewRound).toBe(3);
    expect(result.previousFindings ?? []).toContain(RACE_LINE);
  });

  test("separate container with no head stamp on container or inlines withholds when material", async () => {
    const reviews = [
      review(201, topBody(91, "prior one"), T(1)),
      review(202, topBody(92, "prior two"), T(2)),
      { ...review(203, "", T(3)), commit_id: undefined },
      review(204, topBody(ROW_ID, "see inline"), T(4)),
    ];
    // raceInline carries no commit_id either, so nothing positively stamps
    // the container with this row's head.
    await expect(
      resolveSavedOutcomeAdvisoryInputs(historyApi({ reviews, inlines: [raceInline(9001, 203)] }), row(), BOT, {
        strict: true,
      })
    ).rejects.toThrow(/history unreadable|attribution ambiguous/);
  });

  test("separate container attributed by sibling inline head stamps alone", async () => {
    const reviews = [
      review(201, topBody(91, "prior one"), T(1)),
      review(202, topBody(92, "prior two"), T(2)),
      { ...review(203, "", T(3)), commit_id: undefined },
    ];
    const result = await resolveSavedOutcomeAdvisoryInputs(
      historyApi({ reviews, inlines: [{ ...raceInline(9001, 203), commit_id: HEAD }] }),
      row(),
      BOT,
      { strict: true }
    );
    expect(result.reviewRound).toBe(3);
    expect(result.previousFindings ?? []).not.toContain(RACE_LINE);
  });

  test("identical marker-less legacy republishes collapse; distinct marker-less bodies count separately", async () => {
    // One legacy round republished on reclaim (same body, per-publish meta
    // block stripped by normalization) is one round, not two; a distinct
    // marker-less body is a second round. The recovering row is round
    // three, never inflated by the republish.
    const legacyOne = topBody(0, "legacy one", { rowMarker: false });
    const reviews = [
      review(301, legacyOne, T(1)),
      review(302, `${legacyOne}\n<!-- jumi-review:meta {"signed":2} -->`, T(2)),
      review(303, topBody(0, "legacy two", { rowMarker: false }), T(3)),
      review(304, topBody(ROW_ID, "current"), T(4)),
    ];
    const result = await resolveSavedOutcomeAdvisoryInputs(historyApi({ reviews }), row(), BOT, { strict: true });
    expect(result.reviewRound).toBe(3);
  });

  test("inline alone (no own top-level verdict yet) is excluded from previous findings", async () => {
    // The container at T(3) falls inside this row's window (the row was
    // created at T(0) by the `row()` default) and its container carries
    // this row's head stamp, which is the positive evidence that this
    // row first published the inline.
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
