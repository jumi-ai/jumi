import { describe, expect, test } from "bun:test";
import { CI_PENDING_REASON } from "../src/ci.ts";
import { decidePiFollowUpGate } from "../src/pi_followup_gate.ts";
import type { PrSnapshot } from "../src/pr_snapshot.ts";

const LIVE_HEAD = "b".repeat(40);
const BOT = "jumi-ai-jumi[bot]";

function makeSnapshot(opts: {
  comments?: Array<{ id: number; body: string }>;
  inlines?: Array<{ id: number; body: string }>;
  reviews?: Array<{ id: number; body: string }>;
  pending?: boolean;
  unhandledCount?: number;
  ciGateWait?: "all" | "required" | "none";
}): PrSnapshot {
  const comments = (opts.comments ?? []).map((comment) => ({
    id: comment.id,
    body: comment.body,
    user: { login: "writer" },
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  }));
  const inlines = (opts.inlines ?? []).map((inline) => ({
    id: inline.id,
    body: inline.body,
    user: { login: "writer" },
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  }));
  const reviews = (opts.reviews ?? []).map((review) => ({
    id: review.id,
    body: review.body,
    user: { login: "writer" },
    state: "commented",
    commit_id: LIVE_HEAD,
  }));
  return {
    latch: {
      followup: {
        prNumber: 1,
        round: 0,
        lastHeadSha: "",
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [],
        updatedAt: "",
      },
    },
    items: {
      comments,
      inlines,
      reviews,
      jumiStickies: [],
      jumiInlines: [],
      jumiReviews: [],
      jumiFindingReviews: [],
    },
    ci: {
      sha: LIVE_HEAD,
      pending: opts.pending ?? true,
      failed: [],
      unhandled: new Array(opts.unhandledCount ?? 0).fill({ name: "checks", conclusion: "failure" }),
      empty: false,
      checks: [],
      pendingOptional: [],
    },
    ciGateWait: opts.ciGateWait ?? "required",
  } as unknown as PrSnapshot;
}

function decide(snapshot: PrSnapshot) {
  return decidePiFollowUpGate(snapshot, {
    liveHeadSha: LIVE_HEAD,
    triggerEvent: "workflow_job",
    botUsername: BOT,
    forgeKind: "github",
    fallbackHasFeedback: false,
  });
}

describe("pi follow-up gate pending-alone wait", () => {
  test("pending CI with no feedback waits instead of completing as a no-op", () => {
    const gate = decide(makeSnapshot({}));
    expect(gate.skip).toBe(true);
    expect(gate.hasWork).toBe(false);
    expect(gate.reason).toBe(CI_PENDING_REASON);
  });

  test("pending CI with an unhandled writer comment still runs", () => {
    const gate = decide(makeSnapshot({ comments: [{ id: 11, body: "Please fix the typo in README" }] }));
    expect(gate.skip).toBe(false);
    expect(gate.hasWork).toBe(true);
    expect(gate.hasFeedbackWork).toBe(true);
  });

  test("pending CI with an unhandled writer inline still runs", () => {
    const gate = decide(makeSnapshot({ inlines: [{ id: 22, body: "Please rename this helper" }] }));
    expect(gate.skip).toBe(false);
    expect(gate.hasWork).toBe(true);
    expect(gate.hasFeedbackWork).toBe(true);
  });

  test("pending CI with an unhandled writer review still runs", () => {
    const gate = decide(makeSnapshot({ reviews: [{ id: 33, body: "Please address the naming above" }] }));
    expect(gate.skip).toBe(false);
    expect(gate.hasWork).toBe(true);
    expect(gate.hasFeedbackWork).toBe(true);
  });

  test("pending CI with no feedback and wait=none does not wait", () => {
    const gate = decide(makeSnapshot({ ciGateWait: "none" }));
    expect(gate.skip).toBe(true);
    expect(gate.reason).not.toBe(CI_PENDING_REASON);
  });
});

describe("pi follow-up gate gitea parity", () => {
  function decideGitea(snapshot: PrSnapshot, fallbackHasFeedback: boolean) {
    return decidePiFollowUpGate(snapshot, {
      liveHeadSha: LIVE_HEAD,
      triggerEvent: "issue_comment",
      botUsername: BOT,
      forgeKind: "gitea",
      fallbackHasFeedback,
    });
  }

  test("green-CI wake with no unhandled feedback skips like github instead of starting a no-op session", () => {
    const gate = decideGitea(makeSnapshot({ pending: false }), false);
    expect(gate.skip).toBe(true);
    expect(gate.hasWork).toBe(false);
    expect(gate.hasFeedbackWork).toBe(false);
    expect(gate.hasCiWork).toBe(false);
  });

  test("ignored-only wake skips: filtered snapshot feedback stays false", () => {
    const gate = decideGitea(makeSnapshot({ pending: false }), false);
    expect(gate.skip).toBe(true);
    expect(gate.hasWork).toBe(false);
  });

  test("red-CI wake with no feedback keeps its CI-work signal", () => {
    const gate = decideGitea(makeSnapshot({ pending: false, unhandledCount: 1 }), false);
    expect(gate.skip).toBe(false);
    expect(gate.hasWork).toBe(true);
    expect(gate.hasFeedbackWork).toBe(false);
    expect(gate.hasCiWork).toBe(true);
  });

  test("pending CI with no feedback waits for the sibling check wake", () => {
    const gate = decideGitea(makeSnapshot({ pending: true }), false);
    expect(gate.skip).toBe(true);
    expect(gate.reason).toBe(CI_PENDING_REASON);
  });

  test("unhandled writer feedback still runs on gitea", () => {
    const gate = decideGitea(
      makeSnapshot({ pending: false, comments: [{ id: 11, body: "Please fix the typo" }] }),
      true
    );
    expect(gate.skip).toBe(false);
    expect(gate.hasWork).toBe(true);
    expect(gate.hasFeedbackWork).toBe(true);
  });
});

describe("pi follow-up gate stale answer grant", () => {
  test("stale grant fails closed on github despite unhandled writer feedback", () => {
    const gate = decidePiFollowUpGate(makeSnapshot({ comments: [{ id: 11, body: "Please fix the typo in README" }] }), {
      liveHeadSha: LIVE_HEAD,
      triggerEvent: "issue_comment",
      botUsername: BOT,
      forgeKind: "github",
      fallbackHasFeedback: true,
      answerGrantStale: true,
    });
    expect(gate.skip).toBe(true);
    expect(gate.hasWork).toBe(false);
  });

  test("stale grant fails closed on gitea despite unhandled writer feedback", () => {
    const gate = decidePiFollowUpGate(makeSnapshot({ comments: [{ id: 11, body: "Please fix the typo in README" }] }), {
      liveHeadSha: LIVE_HEAD,
      triggerEvent: "issue_comment",
      botUsername: BOT,
      forgeKind: "gitea",
      fallbackHasFeedback: true,
      answerGrantStale: true,
    });
    expect(gate.skip).toBe(true);
    expect(gate.hasWork).toBe(false);
  });

  test("admitted grant still runs next to the stale suppression", () => {
    const gate = decidePiFollowUpGate(makeSnapshot({ comments: [{ id: 11, body: "Please fix the typo in README" }] }), {
      liveHeadSha: LIVE_HEAD,
      triggerEvent: "issue_comment",
      botUsername: BOT,
      forgeKind: "gitea",
      fallbackHasFeedback: true,
      answerGrantAdmitted: true,
    });
    expect(gate.skip).toBe(false);
    expect(gate.hasWork).toBe(true);
  });
});
