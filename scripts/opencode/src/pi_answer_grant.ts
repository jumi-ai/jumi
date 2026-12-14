import type { FollowUpItems } from "./followup.ts";
import { assessAnswerRoundReview, FEEDBACK_MAX_BYTES } from "./followup.ts";
import { isJumiWorkerBody, loginInList } from "./followup_webhook.ts";
import type { PrSnapshot } from "./pr_snapshot.ts";
import { loginEquals } from "./util/login.ts";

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
 * Mirrors the synchronous checks of the shared admission in
 * `answer_round_gate.ts` (`isAnswerEligibleJob` plus the live trigger-body
 * and sender validation): the live round must still sit at or above the
 * effective cap, the wake event must pair with the granted ID kind
 * (comment events carry a comment ID, review events a review ID), the
 * trigger IDs must match the grant, the live trigger body must be present, non-Jumi
 * and bounded, the live author must still match the wake sender (so a
 * redelivered pickup record pairing the granted ID with a different sender
 * stays stale), the sender must not be the bot or an ignored login, and an
 * explicit trusted list must still contain the sender. A webhook body that
 * disagrees with the live body stays stale, and the held Jumi write-up must
 * still carry an open question on the live head. A live round below the
 * effective cap returns a bare decline (no stale identity) so the ordinary
 * gate decides, mirroring the legacy admission. Anything else stays stale
 * so the caller keeps the fail-closed no-work skip and starts no model.
 * Async-only checks (collaborator trust when no explicit list is set,
 * conflict left-to-author, settings readability, quota/stuck and `decide()`
 * state) were evaluated by `tryAnswerRoundUnderLatch` at the worker latch
 * gate earlier in the same tick; any drift between the two reads fails
 * closed through the stale gate below. Lives here so neither `pi_jobs.ts`
 * nor `pi_followup_gate.ts` grows past the file-size ratchet.
 */
export function resolvePiAnswerGrantForSnapshot(
  snapshot: PrSnapshot,
  opts: {
    liveHeadSha: string;
    triggerCommentId?: number | undefined;
    triggerReviewId?: number | undefined;
    triggerEvent?: string | undefined;
    triggerBody?: string | undefined;
    triggerSender?: string | undefined;
    botUsername?: string | undefined;
  }
): PiAnswerGrantResolution {
  const latchGrant = snapshot.latch.followup.answerGrant as PiAnswerGrant | undefined;
  if (latchGrant === undefined) return { admitted: false };
  // The live round must still sit at or above the effective cap, mirroring
  // the legacy admission. Below the cap there is no round-cap latch to
  // answer past, so return a bare decline (no stale identity) and let the
  // ordinary gate decide instead of failing closed. This check sits above
  // the event/ID pairing so a below-cap wake with a mismatched event or ID
  // (for example after an admin cap raise leaves a stored grant behind)
  // still declines bare rather than reporting stale.
  if (snapshot.latch.followup.round < snapshot.policy.maxFollowupRounds) return { admitted: false };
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
  if (!commentMatches && !reviewMatches) return { ...stale };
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
  let liveAuthor: string | undefined;
  let liveFound = false;
  if (latchGrant.kind === "comment") {
    const found =
      items.comments.find((c) => c.id === latchGrant.id) ?? items.inlines.find((c) => c.id === latchGrant.id);
    if (found !== undefined) {
      liveBody = (found.body ?? "") as string;
      liveAuthor = (found as { user?: { login?: string } }).user?.login;
      liveFound = true;
    }
  } else {
    const found = items.reviews.find((r) => r.id === latchGrant.id);
    if (found !== undefined) {
      liveBody = (found.body ?? found.content ?? "") as string;
      liveAuthor = (found as { user?: { login?: string } }).user?.login;
      liveFound = true;
    }
  }
  if (!liveFound) return { ...stale };
  // Admission sender check, mirroring the legacy live-author validation: the
  // wake sender must still match the live trigger author, so a redelivered
  // pickup record pairing the granted ID with a different sender stays
  // stale. The sender must not be the bot or an ignored login, and an
  // explicit trusted list must still contain the sender. Collaborator trust
  // when no explicit list is set was checked at the worker latch gate.
  const sender = (opts.triggerSender ?? "").trim();
  if (!sender) return { ...stale };
  if (!liveAuthor || !loginEquals(liveAuthor, sender)) return { ...stale };
  const botUsername = (opts.botUsername ?? "").trim();
  if (!botUsername) return { ...stale };
  if (loginEquals(sender, botUsername)) return { ...stale };
  if (loginInList(sender, snapshot.lists.followupIgnore)) return { ...stale };
  if (snapshot.lists.trusted !== undefined && !loginInList(sender, snapshot.lists.trusted)) return { ...stale };
  // Admission body check: non-empty, non-Jumi, bounded. A user edit that
  // removes the answer but leaves the comment non-empty is caught by the
  // open-question check below; a Jumi body or oversized payload never admits.
  if (!liveBody.trim()) return { ...stale };
  if (isJumiWorkerBody(liveBody)) return { ...stale };
  if (liveBodyBytes(liveBody) > FEEDBACK_MAX_BYTES) return { ...stale };
  const webhookBody = (opts.triggerBody ?? "").trim();
  if (webhookBody && webhookBody !== liveBody.trim()) return { ...stale };
  // The held Jumi write-up must still carry an open question on the live
  // head, mirroring the admission assessment.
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
