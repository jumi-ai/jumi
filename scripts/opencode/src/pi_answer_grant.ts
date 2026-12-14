import type { FollowUpItems } from "./followup.ts";
import { assessAnswerRoundReview, FEEDBACK_MAX_BYTES } from "./followup.ts";
import { isJumiWorkerBody } from "./followup_webhook.ts";
import type { PrSnapshot } from "./pr_snapshot.ts";

interface PiAnswerGrant {
  kind: "comment" | "review";
  id: number;
}

export interface PiAnswerGrantResolution {
  admitted: boolean;
  grant?: PiAnswerGrant | undefined;
  stale?: PiAnswerGrant | undefined;
}

const ANSWER_COMMENT_EVENTS = new Set(["issue_comment", "pull_request_comment", "pull_request_review_comment"]);

const ANSWER_REVIEW_EVENTS = new Set(["pull_request_review", "pull_request_rejected", "pull_request_review_rejected"]);

function liveBodyBytes(body: string): number {
  return new TextEncoder().encode(body).byteLength;
}

/**
 * Revalidate a stored round-cap answer grant against live snapshot evidence.
 * Mirrors the shared admission in `answer_round_gate.ts` (`isAnswerEligibleJob`
 * plus the live trigger-body validation): the wake event must pair with the
 * granted ID kind (comment events carry a comment ID, review events a review
 * ID), the live trigger body must be present, non-Jumi and bounded, a webhook
 * body that disagrees with the live body stays stale, and the held Jumi
 * write-up must still carry an open question on the live head. Anything else
 * stays stale so the caller keeps today's no-work gate and starts no model.
 * Lives here so neither `pi_jobs.ts` nor `pi_followup_gate.ts` grows past the
 * file-size ratchet.
 */
export function resolvePiAnswerGrantForSnapshot(
  snapshot: PrSnapshot,
  opts: {
    liveHeadSha: string;
    pendingTriggerBody?: string | undefined;
    triggerCommentId?: number | undefined;
    triggerReviewId?: number | undefined;
    triggerEvent?: string | undefined;
    triggerBody?: string | undefined;
    botUsername?: string | undefined;
  }
): PiAnswerGrantResolution {
  const latchGrant = snapshot.latch.followup.answerGrant as PiAnswerGrant | undefined;
  if (latchGrant === undefined) return { admitted: false };
  const stale = { admitted: false, stale: { kind: latchGrant.kind, id: latchGrant.id } } as const;
  // Event↔ID pairing first, mirroring `isAnswerEligibleJob`: a stale webhook
  // body or redelivered pickup record can pair one event with the other
  // kind's ID. A missing or unrecognised event never admits.
  const event = opts.triggerEvent ?? "";
  const eventOk =
    (latchGrant.kind === "comment" && ANSWER_COMMENT_EVENTS.has(event)) ||
    (latchGrant.kind === "review" && ANSWER_REVIEW_EVENTS.has(event));
  if (!eventOk) return { ...stale };
  const commentMatches =
    latchGrant.kind === "comment" && opts.triggerCommentId !== undefined && latchGrant.id === opts.triggerCommentId;
  const reviewMatches =
    latchGrant.kind === "review" && opts.triggerReviewId !== undefined && latchGrant.id === opts.triggerReviewId;
  if (!commentMatches && !reviewMatches) return { admitted: false };
  const handled =
    latchGrant.kind === "comment"
      ? snapshot.latch.followup.handledCommentIds.includes(latchGrant.id)
      : snapshot.latch.followup.handledReviewIds.includes(latchGrant.id);
  const liveHead = (opts.liveHeadSha ?? "").trim();
  const snapshotHead = (snapshot.pr.headSha ?? "").trim();
  const headOk = liveHead.length > 0 && liveHead.toLowerCase() === snapshotHead.toLowerCase();
  const items = snapshot.items as FollowUpItems & {
    comments: { id: number; body?: string | null }[];
    inlines: { id: number; body?: string | null }[];
    reviews: { id: number; body?: string | null; content?: string | null }[];
  };
  let liveBody = "";
  let liveFound = false;
  if (latchGrant.kind === "comment") {
    const found =
      items.comments.find((c) => c.id === latchGrant.id) ?? items.inlines.find((c) => c.id === latchGrant.id);
    if (found !== undefined) {
      liveBody = (found.body ?? "") as string;
      liveFound = true;
    }
  } else {
    const found = items.reviews.find((r) => r.id === latchGrant.id);
    if (found !== undefined) {
      liveBody = (found.body ?? found.content ?? "") as string;
      liveFound = true;
    }
  }
  const liveIdsOk = liveFound
    ? true
    : latchGrant.kind === "comment"
      ? [...items.comments, ...items.inlines].some((c) => c.id === latchGrant.id)
      : items.reviews.some((r) => r.id === latchGrant.id);
  if (!liveIdsOk || !liveFound) return { ...stale };
  // Admission body check: non-empty, non-Jumi, bounded. A user edit that
  // removes the answer but leaves the comment non-empty is caught by the
  // open-question check below; a Jumi body or oversized payload never admits.
  if (!liveBody.trim()) return { ...stale };
  if (isJumiWorkerBody(liveBody)) return { ...stale };
  if (liveBodyBytes(liveBody) > FEEDBACK_MAX_BYTES) return { ...stale };
  const webhookBody = (opts.triggerBody ?? "").trim();
  if (webhookBody && webhookBody !== liveBody.trim()) return { ...stale };
  // The held Jumi write-up must still carry an open question on the live
  // head, mirroring the admission assessment. Without a bot name the question
  // cannot be verified, so fail closed to stale.
  const botUsername = (opts.botUsername ?? "").trim();
  if (!botUsername) return { ...stale };
  try {
    const assessment = assessAnswerRoundReview(snapshot.items as FollowUpItems, liveHead, botUsername);
    if (!assessment.foundOnHead || assessment.incomplete || assessment.openCount === 0) return { ...stale };
  } catch {
    return { ...stale };
  }
  if (!handled && headOk) {
    return { admitted: true, grant: { kind: latchGrant.kind, id: latchGrant.id } };
  }
  return { ...stale };
}
