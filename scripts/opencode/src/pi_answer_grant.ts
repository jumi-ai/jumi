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

/**
 * Revalidate a stored round-cap answer grant against live snapshot evidence.
 * A grant counts as feedback work only when it matches the wake trigger,
 * stays unhandled, and the live head, trigger body and trigger id still
 * line up; anything else stays stale so the caller keeps today's no-work
 * gate and starts no model. Lives here so neither `pi_jobs.ts` nor
 * `pi_followup_gate.ts` grows past the file-size ratchet.
 */
export function resolvePiAnswerGrantForSnapshot(
  snapshot: PrSnapshot,
  opts: {
    liveHeadSha: string;
    pendingTriggerBody?: string | undefined;
    triggerCommentId?: number | undefined;
    triggerReviewId?: number | undefined;
  }
): PiAnswerGrantResolution {
  const latchGrant = snapshot.latch.followup.answerGrant as PiAnswerGrant | undefined;
  if (latchGrant === undefined) return { admitted: false };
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
  const bodyOk = (opts.pendingTriggerBody ?? snapshot.pendingTriggerBody ?? "").trim().length > 0;
  const items = snapshot.items as {
    comments: { id: number }[];
    inlines: { id: number }[];
    reviews: { id: number }[];
  };
  const liveOk =
    latchGrant.kind === "comment"
      ? [...items.comments, ...items.inlines].some((c) => c.id === latchGrant.id)
      : items.reviews.some((r) => r.id === latchGrant.id);
  if (!handled && headOk && bodyOk && liveOk) {
    return { admitted: true, grant: { kind: latchGrant.kind, id: latchGrant.id } };
  }
  return { admitted: false, stale: { kind: latchGrant.kind, id: latchGrant.id } };
}
