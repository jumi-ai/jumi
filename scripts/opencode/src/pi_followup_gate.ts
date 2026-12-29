import { CI_PENDING_REASON, recordCiHandled } from "./ci.ts";
import {
  commitMatchesHead,
  type FollowUpItems,
  onlyMaintainerQuestionsPending,
  parseReviewedCommitSha,
  readFollowUpLatch,
} from "./followup.ts";
import type { PrSnapshot } from "./pr_snapshot.ts";
import { type EscalationClaimStore, issueHeadCoverageChecks } from "./review_escalations.ts";
import { type SkipLatchStore, skipLatchesFor } from "./skip_latches.ts";

const JUMI_REVIEW_MARKER = "<!-- jumi-review:";

function findingFromComment(comment: { id: number; body?: string | null }): { id: number; sha: string } | undefined {
  const body = comment.body ?? "";
  if (!body.includes(JUMI_REVIEW_MARKER)) return undefined;
  const sha = parseReviewedCommitSha(body);
  if (!sha) return undefined;
  return { id: comment.id, sha };
}

function shaForReview(review: {
  body?: string | null;
  content?: string | null;
  commit_id?: string | null;
}): string | undefined {
  const body = (review.body ?? review.content ?? "") as string;
  return parseReviewedCommitSha(body) ?? review.commit_id ?? undefined;
}

function findingKey(id: number, sha: string): string {
  return `${id}:${sha.toLowerCase()}`;
}

/** Settled CI authorizes work only with an unhandled failure, or when a
 * thrown forge list hides the checks (never read as settled-green). */
function piCiWorkForSnapshot(snapshot: PrSnapshot): boolean {
  return (!snapshot.ci.pending && snapshot.ci.unhandled.length > 0) || Boolean(snapshot.ci.lookupFailed);
}

/** Workflow completion wakes: GitHub `workflow_job`/`workflow_run` and the sibling check wakes. */
function isPiFollowUpWorkflowWake(event?: string | null): boolean {
  if (!event) return false;
  const normalized = event.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized.includes("workflow")) return true;
  return normalized === "check_run" || normalized === "status" || normalized === "check";
}

export interface PiFollowUpWork {
  hasWork: boolean;
  hasFeedbackWork: boolean;
  hasCiWork: boolean;
  reason: string;
}

/**
 * Documented no-op gate for ordinary GitHub Pi follow-ups.
 *
 * Uses the live PR head, outstanding feedback (existing sender permissions,
 * ignore lists and finding policy already applied by the snapshot) and live
 * CI. Writer text stays eligible across head changes until handled; on a
 * workflow wake a Jumi finding must apply to the live head. Earlier reviews
 * and open threads are context only. An explicit `review-failure` handover
 * keeps its continuation. CI alone authorizes only when settled with an
 * unhandled non-Jumi failure on the live head.
 */
function piFollowUpWorkForSnapshot(
  snapshot: PrSnapshot,
  opts: { liveHeadSha: string; triggerEvent?: string | undefined; botUsername: string }
): PiFollowUpWork {
  const liveHead = (opts.liveHeadSha ?? "").trim();
  const triggerEvent = (opts.triggerEvent ?? "").trim();
  const isWorkflowWake = isPiFollowUpWorkflowWake(triggerEvent);
  const isHandover = triggerEvent === "review-failure";

  const latch = snapshot.latch.followup;
  const items = snapshot.items as FollowUpItems;
  const handledComments = new Set(latch.handledCommentIds);
  const handledReviews = new Set(latch.handledReviewIds);
  const handledFindings = new Set(latch.handledReviewFindings.map((finding) => findingKey(finding.id, finding.sha)));

  let writerUnhandled = false;
  for (const comment of items.comments) {
    if (findingFromComment(comment)) continue;
    if (!handledComments.has(comment.id)) {
      writerUnhandled = true;
      break;
    }
  }
  if (!writerUnhandled) {
    for (const inline of items.inlines) {
      if (!handledComments.has(inline.id)) {
        writerUnhandled = true;
        break;
      }
    }
  }
  if (!writerUnhandled) {
    for (const review of items.reviews) {
      if (!handledReviews.has(review.id)) {
        writerUnhandled = true;
        break;
      }
    }
  }

  let jumiUnhandled = false;
  const liveApplies = (sha: string): boolean => {
    if (!liveHead) return false;
    if (isHandover) return true;
    if (isWorkflowWake) return commitMatchesHead(sha, liveHead);
    return true;
  };
  for (const comment of items.comments) {
    const finding = findingFromComment(comment);
    if (!finding) continue;
    if (handledFindings.has(findingKey(finding.id, finding.sha))) continue;
    if (!liveApplies(finding.sha)) continue;
    jumiUnhandled = true;
    break;
  }
  if (!jumiUnhandled) {
    const findingReviews = (items.jumiFindingReviews ?? []) as Array<{
      id: number;
      body?: string | null;
      content?: string | null;
      commit_id?: string | null;
    }>;
    for (const review of findingReviews) {
      const sha = shaForReview(review);
      if (!sha) continue;
      if (handledFindings.has(findingKey(review.id, sha))) continue;
      if (!liveApplies(sha)) continue;
      jumiUnhandled = true;
      break;
    }
  }

  const headSettingsWork = Boolean(snapshot.headSettingsFailure?.trim());

  let feedbackWork = writerUnhandled || jumiUnhandled || headSettingsWork;
  if (feedbackWork && !headSettingsWork) {
    try {
      if (onlyMaintainerQuestionsPending(items, latch, opts.botUsername)) feedbackWork = false;
    } catch {
      // Fail-open: keep the computed work.
    }
  }

  // Pending CI is not settled-green: with no feedback work the follow-up
  // waits for the sibling check wake instead of completing as a no-op.
  // Mirrors the legacy `decide` `ci-pending` branch (`hold: skipped`) and
  // `reviewSkipReasonForCi`, so the skip reason stays `isCiWaitSkipReason`
  // and the workflow wake is preserved. Feedback work still runs while CI
  // is pending. `wait=none` never waits, matching the review path.
  if (!feedbackWork && snapshot.ci.pending && snapshot.ciGateWait !== "none") {
    return {
      hasWork: false,
      hasFeedbackWork: feedbackWork,
      hasCiWork: false,
      reason: CI_PENDING_REASON,
    };
  }
  // A thrown forge list hides checks: rows from the calls that worked are
  // not a green bill. Keep the lookup error distinct from an empty list so
  // a transient list failure never reads as settled-green and silently
  // drops the follow-up; the tick runs/retries with degraded CI evidence.
  const ciWork = piCiWorkForSnapshot(snapshot);
  const hasWork = feedbackWork || ciWork;
  return {
    hasWork,
    hasFeedbackWork: feedbackWork,
    hasCiWork: ciWork,
    reason: hasWork
      ? "pi follow-up: unhandled work on live head"
      : "pi follow-up: no unhandled feedback or CI failure on live head",
  };
}

/**
 * Compact gate entry for the worker: keeps `pi_jobs.ts` under the file-size
 * ratchet by evaluating the documented no-op in one call. Non-GitHub forges
 * use the filtered snapshot feedback flag (`fallbackHasFeedback`, already
 * policy-filtered) plus live CI from the snapshot, so a green-CI wake with
 * no unhandled feedback skips like GitHub instead of starting a no-op
 * session; the shared `decide()` table in `pi_followup_cap.ts` still vetoes
 * capped feedback on every forge, and the handled-marker write below is
 * forge-neutral so the counter advances on both forges.
 *
 * A stored round-cap answer grant counts as feedback work on either forge:
 * when `answerGrantAdmitted` is set the gate reports work and never skips,
 * so the admitted round is not dropped as a no-op. A stale grant
 * (`answerGrantStale`) fails closed to a no-work skip on both forges; ordinary Pi follow-ups are unchanged.
 */
export function decidePiFollowUpGate(
  snapshot: PrSnapshot,
  opts: {
    liveHeadSha: string;
    triggerEvent?: string | undefined;
    botUsername: string;
    forgeKind?: string | undefined;
    fallbackHasFeedback: boolean;
    answerGrantAdmitted?: boolean | undefined;
    answerGrantStale?: boolean | undefined;
  }
): PiFollowUpWork & { skip: boolean } {
  if (opts.answerGrantStale === true) {
    return { hasWork: false, hasFeedbackWork: false, hasCiWork: false, reason: "pi stale answer grant", skip: true };
  }
  if (opts.answerGrantAdmitted === true) {
    return {
      hasWork: true,
      hasFeedbackWork: true,
      hasCiWork: false,
      reason: "pi follow-up: answer round past cap",
      skip: false,
    };
  }
  if (opts.forgeKind !== "github") {
    const feedbackWork = opts.fallbackHasFeedback === true;
    // Forge parity with the GitHub gate above: pending CI is not
    // settled-green, so with no feedback work the follow-up waits for the
    // sibling check wake instead of completing as a no-op. CI alone
    // authorizes only when settled with an unhandled failure (or a lookup
    // failure that hides the checks), so a green-CI wake with no unhandled
    // feedback skips and a red-CI wake keeps its CI-work signal.
    if (!feedbackWork && snapshot.ci.pending && snapshot.ciGateWait !== "none") {
      return {
        hasWork: false,
        hasFeedbackWork: feedbackWork,
        hasCiWork: false,
        reason: CI_PENDING_REASON,
        skip: true,
      };
    }
    const ciWork = piCiWorkForSnapshot(snapshot);
    const hasWork = feedbackWork || ciWork;
    return {
      hasWork,
      hasFeedbackWork: feedbackWork,
      hasCiWork: ciWork,
      reason: hasWork
        ? "pi follow-up: unhandled work on live head"
        : "pi follow-up: no unhandled feedback or CI failure on live head",
      skip: !hasWork,
    };
  }
  const gate = piFollowUpWorkForSnapshot(snapshot, {
    liveHeadSha: opts.liveHeadSha,
    ...(opts.triggerEvent ? { triggerEvent: opts.triggerEvent } : {}),
    botUsername: opts.botUsername,
  });
  return { ...gate, skip: !gate.hasWork };
}

/**
 * Compact gate state carried by the worker so `pi_jobs.ts` stays under the
 * file-size ratchet. Built once when follow-up feedback loads, consumed once
 * when the run settles.
 */
export interface PiFollowUpGateState {
  snapshot: PrSnapshot;
  feedbackCommentIds: number[];
  feedbackReviewIds: number[];
  hasFeedbackWork: boolean;
  liveHeadSha: string;
  /** Durable latch store the snapshot was built from; unset keeps the per-HOME fallback. */
  skipLatches?: SkipLatchStore | undefined;
  /** Answer-round grant for this trigger; when set the completion write is
   * forge-neutral, preserves the grant, and fails closed like legacy. */
  answerGrant?: { kind: "comment" | "review"; id: number } | undefined;
}

/**
 * Handled-marker write guarded in one call so the worker stays
 * small. No-ops unless a follow-up produced a non-skipped result. Forge-neutral
 * and fail-closed like the legacy completion write: a counter read or write
 * failure surfaces through failure handling instead of silently permitting
 * unlimited rounds.
 */
async function recordPiFollowUpHandledIfNeeded(opts: {
  home: string;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber?: number | undefined;
  kind?: string | undefined;
  forgeKind?: string | undefined;
  status?: string | undefined;
  liveHeadSha: string;
  snapshot?: PrSnapshot | undefined;
  feedbackCommentIds: readonly number[];
  feedbackReviewIds: readonly number[];
  hasFeedbackWork: boolean;
  skipLatches?: SkipLatchStore | undefined;
  answerGrant?: { kind: "comment" | "review"; id: number } | undefined;
  excludeCiChecks?: readonly string[] | undefined;
  escalationClaims?: EscalationClaimStore | undefined;
}): Promise<void> {
  if (opts.kind !== "follow-up" || opts.prNumber === undefined) return;
  if (!opts.snapshot || opts.status === "skipped") return;
  await recordPiFollowUpHandled({
    home: opts.home,
    owner: opts.owner,
    repo: opts.repo,
    issueNumber: opts.issueNumber,
    prNumber: opts.prNumber,
    liveHeadSha: opts.liveHeadSha || opts.snapshot.pr.headSha,
    snapshot: opts.snapshot,
    feedbackCommentIds: opts.feedbackCommentIds,
    feedbackReviewIds: opts.feedbackReviewIds,
    hasFeedbackWork: opts.hasFeedbackWork,
    ...(opts.skipLatches ? { skipLatches: opts.skipLatches } : {}),
    ...(opts.answerGrant ? { answerGrant: opts.answerGrant, failClosed: true as const } : {}),
    ...(opts.excludeCiChecks ? { excludeCiChecks: opts.excludeCiChecks } : {}),
    ...(opts.escalationClaims ? { escalationClaims: opts.escalationClaims } : {}),
  });
}

/**
 * State-based wrapper so `pi_jobs.ts` passes one object (and one line) at
 * the settle site instead of re-listing every handled-marker field.
 */
export async function recordPiFollowUpGateStateIfNeeded(
  base: {
    home: string;
    owner: string;
    repo: string;
    issueNumber: number;
    prNumber?: number | undefined;
    kind?: string | undefined;
    forgeKind?: string | undefined;
    status?: string | undefined;
    skipLatches?: SkipLatchStore | undefined;
    excludeCiChecks?: readonly string[] | undefined;
    escalationClaims?: EscalationClaimStore | undefined;
  },
  state: PiFollowUpGateState | undefined
): Promise<void> {
  if (!state) return;
  await recordPiFollowUpHandledIfNeeded({
    ...base,
    liveHeadSha: state.liveHeadSha,
    snapshot: state.snapshot,
    feedbackCommentIds: state.feedbackCommentIds,
    feedbackReviewIds: state.feedbackReviewIds,
    hasFeedbackWork: state.hasFeedbackWork,
    skipLatches: state.skipLatches ?? base.skipLatches,
    ...(state.answerGrant ? { answerGrant: state.answerGrant } : {}),
    ...(base.excludeCiChecks ? { excludeCiChecks: base.excludeCiChecks } : {}),
    ...(base.escalationClaims ? { escalationClaims: base.escalationClaims } : {}),
  });
}

function uniqueFindings(findings: Array<{ id: number; sha: string }>): Array<{ id: number; sha: string }> {
  const seen = new Set<string>();
  const out: Array<{ id: number; sha: string }> = [];
  for (const finding of findings) {
    const key = findingKey(finding.id, finding.sha);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: finding.id, sha: finding.sha.toLowerCase() });
  }
  return out;
}

/**
 * Persist the inputs a Pi follow-up actually handled so a later worker (even
 * after a restart) recognizes them. Mirrors the legacy latch: feedback ids
 * that reached the prompt move to handled (Jumi finding comments become
 * handled findings), the feedback round is consumed when feedback work ran,
 * and every failed check on the handled head is recorded by head, check name
 * and log fingerprint. Failed/cancelled attempts never call this, and inputs
 * omitted from the prompt stay eligible.
 */
async function recordPiFollowUpHandled(opts: {
  home: string;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  liveHeadSha: string;
  snapshot: PrSnapshot;
  feedbackCommentIds: readonly number[];
  feedbackReviewIds: readonly number[];
  hasFeedbackWork: boolean;
  skipLatches?: SkipLatchStore | undefined;
  answerGrant?: { kind: "comment" | "review"; id: number } | undefined;
  failClosed?: true | undefined;
  excludeCiChecks?: readonly string[] | undefined;
  escalationClaims?: EscalationClaimStore | undefined;
}): Promise<void> {
  const store = opts.skipLatches ?? skipLatchesFor({ home: opts.home });
  const key = { owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber };
  const current: Awaited<ReturnType<typeof readFollowUpLatch>> = await readFollowUpLatch(store, key);
  const items = opts.snapshot.items as FollowUpItems & {
    jumiStickies?: Array<{ id: number; body?: string | null }>;
    jumiReviews?: Array<{ id: number; body?: string | null; content?: string | null; commit_id?: string | null }>;
    jumiFindingReviews?: Array<{
      id: number;
      body?: string | null;
      content?: string | null;
      commit_id?: string | null;
    }>;
  };
  const findingById = new Map<number, { id: number; sha: string }>();
  for (const comment of [
    ...(items.comments ?? []),
    ...((items as { jumiStickies?: typeof items.comments }).jumiStickies ?? []),
  ]) {
    const finding = findingFromComment(comment as { id: number; body?: string | null });
    if (finding) findingById.set(finding.id, finding);
  }
  for (const review of [
    ...(items.jumiFindingReviews ?? []),
    ...((items as { jumiReviews?: typeof items.jumiFindingReviews }).jumiReviews ?? []),
  ]) {
    const sha = shaForReview(review as { body?: string | null; content?: string | null; commit_id?: string | null });
    if (sha) findingById.set((review as { id: number }).id, { id: (review as { id: number }).id, sha });
  }
  const pendingLast = (opts.snapshot as { pendingLastReview?: { id: number; body?: string | null } }).pendingLastReview;
  if (pendingLast) {
    const finding = findingFromComment(pendingLast);
    if (finding) findingById.set(finding.id, finding);
  }

  let handledCommentIds = [...current.handledCommentIds, ...opts.feedbackCommentIds];
  const handledReviewIds = [...current.handledReviewIds, ...opts.feedbackReviewIds];
  // An answer-round grant durably records its trigger even when the bounded
  // brief omitted it from the feedback id lists: the trigger id advances
  // with the feedback round below, and a redelivered trigger then hits
  // `comment-already-handled` instead of a second grant or notice.
  if (opts.answerGrant?.kind === "comment" && !handledCommentIds.includes(opts.answerGrant.id)) {
    handledCommentIds.push(opts.answerGrant.id);
  }
  if (opts.answerGrant?.kind === "review" && !handledReviewIds.includes(opts.answerGrant.id)) {
    handledReviewIds.push(opts.answerGrant.id);
  }
  const handledReviewFindings = [...current.handledReviewFindings];
  handledCommentIds = handledCommentIds.filter((id) => {
    const finding = findingById.get(id);
    if (!finding) return true;
    handledReviewFindings.push(finding);
    return false;
  });

  const uniqueComments = [...new Set(handledCommentIds)];
  const uniqueReviews = [...new Set(handledReviewIds)];
  const { preservedFollowUpExtras } = await import("./followup_latch.ts");
  await store.put(key, {
    followup: {
      prNumber: opts.prNumber,
      round: opts.hasFeedbackWork ? current.round + 1 : current.round,
      lastHeadSha: opts.liveHeadSha,
      handledCommentIds: uniqueComments,
      handledReviewIds: uniqueReviews,
      handledReviewFindings: uniqueFindings(handledReviewFindings),
      updatedAt: new Date().toISOString(),
      ...preservedFollowUpExtras(current),
    },
  });
  if (opts.snapshot.ci.failed.length === 0) return;
  // The shared issue CI latch keys handled entries by head and check only, so
  // another pull's active claim on the same issue head must stay unmarked too.
  const issueCovered = await issueHeadCoverageChecks(opts.escalationClaims, {
    owner: opts.owner,
    repo: opts.repo,
    issueNumber: opts.issueNumber,
    headSha: opts.liveHeadSha,
  });
  if (issueCovered === undefined) return;
  const excludedChecks = new Set(
    [...(opts.snapshot.ciCoveredCheckNames ?? []), ...(opts.excludeCiChecks ?? []), ...issueCovered]
      .map((name) => name.trim())
      .filter((name) => name.length > 0)
  );
  const failed = opts.snapshot.ci.failed.filter((check) => !excludedChecks.has(check.name.trim()));
  if (failed.length > 0) {
    await recordCiHandled({
      home: opts.home,
      owner: opts.owner,
      repo: opts.repo,
      issueNumber: opts.issueNumber,
      prNumber: opts.prNumber,
      sha: opts.liveHeadSha,
      checks: failed as never,
      skipLatches: store,
    });
  }
}
