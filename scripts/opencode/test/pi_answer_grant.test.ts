import { describe, expect, test } from "bun:test";
import { resolvePiAnswerGrantForSnapshot } from "../src/pi_answer_grant.ts";
import type { PrSnapshot } from "../src/pr_snapshot.ts";

const LIVE_HEAD = "c".repeat(40);
const BOT = "jumi";

function stickyBody(): string {
  return [
    "<!-- jumi-review:owner/repo#1 -->",
    "### Jumi review",
    "",
    `Reviewed commit: \`${LIVE_HEAD}\``,
    "",
    "src/foo.ts:12: ❓ maintainer: please clarify the leftover scope?",
    "<!-- jumi-check: failure -->",
  ].join("\n");
}

function grantSnapshot(opts: {
  kind?: "comment" | "review";
  id?: number;
  round?: number;
  cap?: number;
  handledCommentIds?: number[];
  handledReviewIds?: number[];
  commentAuthor?: string;
  sticky?: boolean;
  followupIgnore?: string[];
  trusted?: readonly string[] | undefined;
}): PrSnapshot {
  const kind = opts.kind ?? "comment";
  const id = opts.id ?? 101;
  return {
    pr: { headSha: LIVE_HEAD },
    policy: { maxFollowupRounds: opts.cap ?? 3, maxConflictRounds: 3 },
    lists: {
      blockingAuthors: [],
      followupIgnore: opts.followupIgnore ?? [],
      trusted: opts.trusted,
      ignoreLabel: "",
      ignoreAuthors: [],
    },
    latch: {
      followup: {
        prNumber: 1,
        round: opts.round ?? 3,
        lastHeadSha: LIVE_HEAD,
        handledCommentIds: opts.handledCommentIds ?? [],
        handledReviewIds: opts.handledReviewIds ?? [],
        handledReviewFindings: [],
        updatedAt: "",
        answerGrant: { kind, id },
      },
      conflict: { round: 0 },
      stuck: {},
    },
    items: {
      comments:
        kind === "comment" ? [{ id, body: "here is the answer", user: { login: opts.commentAuthor ?? "alice" } }] : [],
      inlines: [],
      reviews: [],
      jumiStickies:
        opts.sticky === false
          ? []
          : [{ id: 900, body: stickyBody(), user: { login: BOT }, created_at: "2026-01-01T00:00:00Z" }],
      jumiInlines: [],
      jumiReviews: [],
      jumiFindingReviews: [],
    },
  } as unknown as PrSnapshot;
}

function baseOpts(overrides: Record<string, unknown> = {}) {
  return {
    liveHeadSha: LIVE_HEAD,
    botUsername: BOT,
    triggerEvent: "issue_comment",
    triggerCommentId: 101,
    triggerBody: "here is the answer",
    triggerSender: "alice",
    ...overrides,
  };
}

describe("pi answer grant revalidation", () => {
  test("admits a live matching grant at the cap", () => {
    const resolution = resolvePiAnswerGrantForSnapshot(grantSnapshot({}), baseOpts());
    expect(resolution.admitted).toBe(true);
    expect(resolution.grant).toMatchObject({ kind: "comment", id: 101 });
  });

  test("redelivered pickup pairing the granted id with a different sender stays stale", () => {
    const resolution = resolvePiAnswerGrantForSnapshot(grantSnapshot({}), baseOpts({ triggerSender: "mallory" }));
    expect(resolution.admitted).toBe(false);
    expect(resolution.stale).toMatchObject({ kind: "comment", id: 101 });
  });

  test("missing sender stays stale", () => {
    const { triggerSender, ...rest } = baseOpts();
    void triggerSender;
    const resolution = resolvePiAnswerGrantForSnapshot(grantSnapshot({}), rest);
    expect(resolution.admitted).toBe(false);
    expect(resolution.stale).toMatchObject({ kind: "comment", id: 101 });
  });

  test("bot sender stays stale", () => {
    const resolution = resolvePiAnswerGrantForSnapshot(
      grantSnapshot({ commentAuthor: BOT }),
      baseOpts({ triggerSender: BOT, triggerBody: "here is the answer" })
    );
    expect(resolution.admitted).toBe(false);
    expect(resolution.stale).toMatchObject({ kind: "comment", id: 101 });
  });

  test("ignored sender stays stale", () => {
    const resolution = resolvePiAnswerGrantForSnapshot(grantSnapshot({ followupIgnore: ["alice"] }), baseOpts());
    expect(resolution.admitted).toBe(false);
    expect(resolution.stale).toMatchObject({ kind: "comment", id: 101 });
  });

  test("sender dropped from the trusted list stays stale", () => {
    const resolution = resolvePiAnswerGrantForSnapshot(grantSnapshot({ trusted: ["carol"] }), baseOpts());
    expect(resolution.admitted).toBe(false);
    expect(resolution.stale).toMatchObject({ kind: "comment", id: 101 });
  });

  test("round below the cap declines without stale so the ordinary gate decides", () => {
    const resolution = resolvePiAnswerGrantForSnapshot(grantSnapshot({ round: 1 }), baseOpts());
    expect(resolution.admitted).toBe(false);
    expect(resolution.stale).toBeUndefined();
    expect(resolution.grant).toBeUndefined();
  });

  test("trigger id mismatch stays stale with the grant identity", () => {
    const resolution = resolvePiAnswerGrantForSnapshot(grantSnapshot({}), baseOpts({ triggerCommentId: 102 }));
    expect(resolution.admitted).toBe(false);
    expect(resolution.stale).toMatchObject({ kind: "comment", id: 101 });
  });

  test("below-cap mismatched event and id still decline bare so the ordinary gate decides", () => {
    const eventMismatch = resolvePiAnswerGrantForSnapshot(
      grantSnapshot({ round: 1 }),
      baseOpts({ triggerEvent: "pull_request_review" })
    );
    expect(eventMismatch.admitted).toBe(false);
    expect(eventMismatch.stale).toBeUndefined();
    expect(eventMismatch.grant).toBeUndefined();
    const idMismatch = resolvePiAnswerGrantForSnapshot(
      grantSnapshot({ round: 1 }),
      baseOpts({ triggerCommentId: 102 })
    );
    expect(idMismatch.admitted).toBe(false);
    expect(idMismatch.stale).toBeUndefined();
    expect(idMismatch.grant).toBeUndefined();
  });

  test("already-handled trigger stays stale", () => {
    const resolution = resolvePiAnswerGrantForSnapshot(grantSnapshot({ handledCommentIds: [101] }), baseOpts());
    expect(resolution.admitted).toBe(false);
    expect(resolution.stale).toMatchObject({ kind: "comment", id: 101 });
  });
});
