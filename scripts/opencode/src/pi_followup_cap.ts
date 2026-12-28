/**
 * Ordinary Pi follow-up admission under the shared `decide()` table.
 *
 * Lives here so neither `pi_jobs.ts` nor `pi_followup_gate.ts` grows past
 * the file-size ratchet. Reuses the shared decision order and skip reasons
 * instead of forking the table: the Pi live-head/no-work gate supplies the
 * `hasFeedback` input, `decide()` supplies the veto order (including the
 * conflict-cap-before-round-cap precedence), and the caller applies the
 * shared effects (sticky, CI-handled, hold) so the cap-hit wake stores the
 * canonical round-cap latch through the worker's `skipped` settlement.
 */
import { recordCiHandled } from "./ci.ts";
import { assessAnswerRoundReview, type FollowUpFailureAdvanceIdentity, type FollowUpItems } from "./followup.ts";
import { loginInList } from "./followup_webhook.ts";
import { senderCanSteer } from "./permissions.ts";
import { decidePiFollowUpGate } from "./pi_followup_gate.ts";
import { applyEffects, decide, type PrDecisionSnapshot } from "./pr_decision.ts";
import type { PrSnapshot } from "./pr_snapshot.ts";
import { quotaStuckReasonForText } from "./quota.ts";
import { fingerprintCiChecks, isQuotaStuck } from "./stuck.ts";
import { errorMessage } from "./util/error.ts";
import { loginEquals } from "./util/login.ts";

export interface PiCapGateOpts {
  liveHeadSha: string;
  triggerEvent?: string | undefined;
  triggerCommentId?: number | undefined;
  triggerReviewId?: number | undefined;
  triggerSender?: string | undefined;
  botUsername: string;
  forgeKind?: string | undefined;
  fallbackHasFeedback: boolean;
  answerGrantAdmitted?: boolean | undefined;
  answerGrantStale?: boolean | undefined;
  defaultBranch: string;
  owner: string;
  repo: string;
  prNumber: number;
  api: unknown;
  log?: ((message: string) => void) | undefined;
}

export type PiCapOutcome =
  | {
      kind: "skip";
      reason: string;
      why: string;
      effectsApplied: boolean;
      hasFeedbackWork: boolean;
      hasCiWork: boolean;
    }
  | {
      kind: "run";
      hasFeedbackWork: boolean;
      hasCiWork: boolean;
      answerRoundPastCap: boolean;
    };

function isHumanWake(commentId: number | undefined, reviewId: number | undefined): boolean {
  return (commentId !== undefined) !== (reviewId !== undefined);
}

async function isPreCapAnswerEligible(snapshot: PrSnapshot, opts: PiCapGateOpts, liveHead: string): Promise<boolean> {
  try {
    if (snapshot.lists.ignoreAuthors === undefined) return false;
    if (snapshot.pr.mergeable === false) {
      let conflictedLeft = false;
      try {
        conflictedLeft = (await snapshot.getLeftToAuthor()).conflictedLeftToAuthor;
      } catch {
        return false;
      }
      if (!conflictedLeft && snapshot.latch.conflict.round >= snapshot.policy.maxConflictRounds) return false;
    }
    const sender = (opts.triggerSender ?? "").trim();
    if (!sender) return false;
    if (loginEquals(sender, opts.botUsername)) return false;
    if (loginInList(sender, snapshot.lists.followupIgnore)) return false;
    let trusted = false;
    try {
      trusted = await senderCanSteer(opts.api as never, opts.owner, opts.repo, sender, snapshot.lists.trusted);
    } catch {
      return false;
    }
    if (!trusted) return false;
    const assessment = assessAnswerRoundReview(snapshot.items as FollowUpItems, liveHead, opts.botUsername);
    if (!assessment.foundOnHead || assessment.incomplete || assessment.openCount === 0) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Evaluate the ordinary Pi follow-up through the shared `decide()` table
 * while preserving Pi's live-head/no-work gate.
 *
 * - `hasFeedback` fed to `decide()` is Pi's live-head-aware feedback flag.
 * - A lookup-failed CI counts as a CI wake so a transient list failure
 *   retries with degraded evidence instead of reading as settled-green.
 * - Before a latch exists, an eligible trusted answer at the cap sets
 *   `answerRoundPastCap` (the #928 exception) using the shared assessment.
 * - Skip effects (sticky, CI-handled, hold) are applied here through the
 *   shared `applyEffects`; the worker-written issue latch follows from the
 *   returned `skipped` reason via the worker's settlement.
 */
export async function evaluatePiFollowUpCap(
  snapshot: PrSnapshot,
  opts: PiCapGateOpts,
  deps: {
    api: unknown;
    owner: string;
    repo: string;
    issueNumber: number;
    prNumber: number;
    home: string;
    skipLatches?: import("./skip_latches.ts").SkipLatchStore | undefined;
    log?: ((message: string) => void) | undefined;
  }
): Promise<PiCapOutcome> {
  const log = opts.log ?? deps.log ?? (() => undefined);
  if (opts.answerGrantStale === true) {
    return {
      kind: "skip",
      reason: "pi stale answer grant",
      why: "stale-grant",
      effectsApplied: false,
      hasFeedbackWork: false,
      hasCiWork: false,
    };
  }
  if (opts.answerGrantAdmitted === true) {
    return { kind: "run", hasFeedbackWork: true, hasCiWork: false, answerRoundPastCap: false };
  }
  // Non-GitHub forges use the filtered snapshot feedback flag plus live
  // CI from the snapshot, so the shared `decide()` table below vetoes
  // capped feedback on every forge and the counter still advances through
  // the forge-neutral handled write.
  const piWork = decidePiFollowUpGate(snapshot, {
    liveHeadSha: opts.liveHeadSha,
    ...(opts.triggerEvent ? { triggerEvent: opts.triggerEvent } : {}),
    botUsername: opts.botUsername,
    ...(opts.forgeKind ? { forgeKind: opts.forgeKind } : {}),
    fallbackHasFeedback: opts.fallbackHasFeedback,
  });
  const liveHead = (opts.liveHeadSha ?? "").trim() || snapshot.pr.headSha;
  const ciLookupFailed = Boolean(snapshot.ci.lookupFailed);
  const ciWakeForDecide = snapshot.ciWake || ciLookupFailed;
  const triggerHandled =
    (opts.triggerCommentId !== undefined &&
      snapshot.latch.followup.handledCommentIds.includes(opts.triggerCommentId)) ||
    (opts.triggerReviewId !== undefined && snapshot.latch.followup.handledReviewIds.includes(opts.triggerReviewId));

  let answerRoundPastCap = false;
  const roundCapped = snapshot.latch.followup.round >= snapshot.policy.maxFollowupRounds;
  if (
    roundCapped &&
    isHumanWake(opts.triggerCommentId, opts.triggerReviewId) &&
    !ciWakeForDecide &&
    !triggerHandled &&
    piWork.hasFeedbackWork
  ) {
    if (await isPreCapAnswerEligible(snapshot, opts, liveHead)) {
      answerRoundPastCap = true;
      log(`pi answer round past cap for ${opts.owner}/${opts.repo}#${opts.prNumber}`);
    }
  }

  let leftResolved:
    | { value: { leftToAuthor: boolean; leftReason: string; conflictedLeftToAuthor: boolean } }
    | undefined;
  let diffResolved: { value: string | undefined } | undefined;
  let final: ReturnType<typeof decide> | undefined;
  for (let i = 0; i < 3; i++) {
    const input: PrDecisionSnapshot = {
      branchIsDefault: (snapshot.pr.headRef ?? "").trim() !== "" && snapshot.pr.headRef === opts.defaultBranch,
      ...(opts.triggerCommentId !== undefined ? { triggerCommentId: opts.triggerCommentId } : {}),
      ...(opts.triggerReviewId !== undefined ? { triggerReviewId: opts.triggerReviewId } : {}),
      handledCommentIds: snapshot.latch.followup.handledCommentIds,
      handledReviewIds: snapshot.latch.followup.handledReviewIds,
      ciWake: ciWakeForDecide,
      ignoreAuthors: snapshot.lists.ignoreAuthors,
      mergeable: snapshot.pr.mergeable,
      conflictRound: snapshot.latch.conflict.round,
      maxConflictRounds: snapshot.policy.maxConflictRounds,
      ...(leftResolved ? { leftToAuthor: leftResolved } : {}),
      hasFeedback: piWork.hasFeedbackWork,
      stateRound: snapshot.latch.followup.round,
      maxFollowupRounds: snapshot.policy.maxFollowupRounds,
      ...(answerRoundPastCap ? { answerRoundPastCap: true as const } : {}),
      ciPending: snapshot.ci.pending,
      ciUnhandled: snapshot.ci.unhandled,
      ...(snapshot.currentFingerprint ? { preCapFingerprint: snapshot.currentFingerprint } : {}),
      ...(snapshot.findingIdentityHash ? { findingIdentityHash: snapshot.findingIdentityHash } : {}),
      ...(diffResolved ? { diffHash: diffResolved } : {}),
      stuckFingerprints: snapshot.latch.stuck.fingerprints,
      quotaStuck: isQuotaStuck(snapshot.latch.stuck),
      quotaReason: quotaStuckReasonForText(snapshot.latch.stuck.quota?.reason),
      owner: opts.owner,
      repo: opts.repo,
      prNumber: opts.prNumber,
    };
    if (!piWork.hasFeedbackWork) {
      const ciHash = fingerprintCiChecks(snapshot.ci.unhandled);
      if (ciHash) (input as { ciHash?: string }).ciHash = ciHash;
    }
    const out = decide(input);
    if (out.kind !== "need") {
      final = out;
      break;
    }
    if (out.field === "leftToAuthor") {
      try {
        const resolved = await snapshot.getLeftToAuthor();
        leftResolved = {
          value: {
            leftToAuthor: resolved.leftToAuthor,
            leftReason: resolved.leftReason,
            conflictedLeftToAuthor: resolved.conflictedLeftToAuthor,
          },
        };
      } catch (err) {
        log(`pi left-to-author unavailable: ${errorMessage(err)}`);
        return {
          kind: "skip",
          reason: "pi follow-up: left-to-author lookup failed",
          why: "left-to-author-unreadable",
          effectsApplied: false,
          hasFeedbackWork: false,
          hasCiWork: false,
        };
      }
    } else {
      try {
        diffResolved = { value: await snapshot.getPrDiffHash() };
      } catch (err) {
        log(`pi diff unavailable: ${errorMessage(err)}`);
        diffResolved = { value: undefined };
      }
    }
  }
  if (!final) {
    return {
      kind: "skip",
      reason: "pi follow-up: decision unavailable",
      why: "unavailable",
      effectsApplied: false,
      hasFeedbackWork: false,
      hasCiWork: false,
    };
  }
  if (final.kind === "skip") {
    // Vetoes (settings-unreadable, conflict-cap, round-cap, ...) win over
    // the Pi gate. The steady-state `ci-pending` / `no-unhandled-feedback`
    // branches keep Pi's own gate text so the sibling-check wait and the
    // no-work hold settlement stay as today.
    if (final.why === "ci-pending" || final.why === "no-unhandled-feedback") {
      if (!piWork.hasWork || (!piWork.hasFeedbackWork && !piWork.hasCiWork))
        return {
          kind: "skip",
          reason: piWork.reason,
          why: final.why,
          effectsApplied: false,
          hasFeedbackWork: piWork.hasFeedbackWork,
          hasCiWork: piWork.hasCiWork,
        };
      // Pi sees work the shared table cannot see (for example settled
      // CI work on a non-GitHub forge, or a lookup-failed divergence with
      // unhandled CI): keep Pi admitted. A no-work Pi gate (both work
      // flags false) skips like GitHub above so an ignored/untrusted-only
      // wake never starts a no-op model session. Cap vetoes live outside
      // this branch, so capped feedback is still refused on every forge.
      return {
        kind: "run",
        hasFeedbackWork: piWork.hasFeedbackWork,
        hasCiWork: piWork.hasCiWork,
        answerRoundPastCap,
      };
    }
    const { upsertWorkerComment } = await import("./gitea_issues.ts");
    const { skipLatchesFor } = await import("./skip_latches.ts");
    const store = deps.skipLatches ?? skipLatchesFor({ home: deps.home });
    const decisionDeps = {
      log,
      sticky: (text: string) =>
        upsertWorkerComment(deps.api as never, deps.owner, deps.repo, deps.issueNumber, opts.botUsername, text, {
          index: deps.prNumber,
        }),
      recordCiHandled: (checks: import("./pr_decision.ts").CiCheckRef[]) =>
        recordCiHandled({
          home: deps.home,
          owner: deps.owner,
          repo: deps.repo,
          issueNumber: deps.issueNumber,
          prNumber: deps.prNumber,
          sha: liveHead,
          checks: checks as never,
          skipLatches: store,
        }),
      resolveHeld: async (holdKind: "completed" | "skipped", reason?: string) => {
        const { settlePiHold } = await import("./pi_followup_hold_shared.ts");
        await settlePiHold({
          api: deps.api,
          owner: deps.owner,
          repo: deps.repo,
          prNumber: deps.prNumber,
          issueNumber: deps.issueNumber,
          intent:
            holdKind === "completed" ? { kind: "completed" } : { kind: "skipped", reason: reason ?? final.reason },
          trigger:
            opts.triggerEvent || opts.triggerCommentId !== undefined || opts.triggerReviewId !== undefined
              ? {
                  ...(opts.triggerEvent ? { event: opts.triggerEvent } : {}),
                  ...(opts.triggerCommentId !== undefined ? { commentId: opts.triggerCommentId } : {}),
                  ...(opts.triggerReviewId !== undefined ? { reviewId: opts.triggerReviewId } : {}),
                }
              : undefined,
          botUsername: opts.botUsername,
          defaultBranch: opts.defaultBranch,
          ...(holdKind === "completed" ? { expectedHeadSha: liveHead } : {}),
          skipLatches: store,
          home: deps.home,
          log,
        });
      },
      forgetClaim: async () => undefined,
    };
    try {
      await applyEffects(final.effects, decisionDeps);
    } catch (err) {
      log(`pi cap effects failed: ${errorMessage(err)}`);
      throw err;
    }
    return {
      kind: "skip",
      reason: final.reason,
      why: final.why,
      effectsApplied: true,
      hasFeedbackWork: piWork.hasFeedbackWork,
      hasCiWork: piWork.hasCiWork,
    };
  }
  if (final.kind !== "run") {
    return {
      kind: "skip",
      reason: "pi follow-up: decision unavailable",
      why: "unavailable",
      effectsApplied: false,
      hasFeedbackWork: piWork.hasFeedbackWork,
      hasCiWork: piWork.hasCiWork,
    };
  }
  // Shared run: with settled unhandled red CI at the cap the decision
  // suppresses capped feedback (`hasFeedback: false`) so Pi runs CI work
  // only without processing or consuming capped feedback.
  if (!final.hasFeedback && piWork.hasFeedbackWork) {
    return { kind: "run", hasFeedbackWork: false, hasCiWork: piWork.hasCiWork || ciWakeForDecide, answerRoundPastCap };
  }
  if (!piWork.hasWork)
    return {
      kind: "skip",
      reason: piWork.reason,
      why: "no-unhandled-feedback",
      effectsApplied: false,
      hasFeedbackWork: piWork.hasFeedbackWork,
      hasCiWork: piWork.hasCiWork,
    };
  return {
    kind: "run",
    hasFeedbackWork: piWork.hasFeedbackWork,
    hasCiWork: piWork.hasCiWork,
    answerRoundPastCap,
  };
}

/**
 * Compact gate view for `pi_jobs.ts`: maps the cap outcome to the legacy
 * gate shape without growing the worker file. Veto skips already applied
 * their shared effects; the worker settlement stores the latch.
 */
export function piCapGateView(cap: PiCapOutcome): {
  skip: boolean;
  hasWork: boolean;
  hasFeedbackWork: boolean;
  hasCiWork: boolean;
  reason: string;
} {
  if (cap.kind === "run")
    return {
      skip: false,
      hasWork: true,
      hasFeedbackWork: cap.hasFeedbackWork,
      hasCiWork: cap.hasCiWork,
      reason: "pi follow-up: admitted",
    };
  return {
    skip: true,
    hasWork: false,
    hasFeedbackWork: cap.hasFeedbackWork,
    hasCiWork: cap.hasCiWork,
    reason: cap.reason,
  };
}

/**
 * Advance the issue-generation follow-up counter after a failed feedback
 * attempt without marking new feedback handled (legacy `recordAttempt`
 * failure shape). Fail-closed: a read or write failure throws so the tick
 * surfaces instead of silently permitting unlimited rounds. CI-only work
 * never calls this.
 */
export async function advancePiFollowUpRoundForFailure(opts: {
  home: string;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  liveHeadSha: string;
  snapshot?: PrSnapshot;
  failureIdentity?: FollowUpFailureAdvanceIdentity;
  skipLatches?: import("./skip_latches.ts").SkipLatchStore | undefined;
}): Promise<void> {
  const { readFollowUpLatch } = await import("./followup.ts");
  const { skipLatchesFor } = await import("./skip_latches.ts");
  const { buildAttemptLatchPayload } = await import("./followup_latch.ts");
  const store = opts.skipLatches ?? skipLatchesFor({ home: opts.home });
  const key = { owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber };
  const current = await readFollowUpLatch(store, key);
  const identity = opts.failureIdentity;
  if (
    identity &&
    current.failureAdvance?.marker === identity.marker &&
    current.failureAdvance.jobId === identity.jobId
  ) {
    return;
  }
  await store.put(key, {
    followup: {
      ...buildAttemptLatchPayload(current, {
        prNumber: opts.prNumber,
        headSha: opts.liveHeadSha,
        handledCommentIds: [...current.handledCommentIds],
        handledReviewIds: [...current.handledReviewIds],
        handledReviewFindings: [...current.handledReviewFindings],
        hasFeedback: true,
        updatedAt: new Date().toISOString(),
        prClosing: current.prClosing,
      }),
      ...(identity ? { failureAdvance: identity } : {}),
    },
  });
}
