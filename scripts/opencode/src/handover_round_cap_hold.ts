import { type FollowUpState, readFollowUpLatch } from "./followup.ts";
import { extractWorkingIssueNumber } from "./gitea_issues.ts";
import type { Pull, ReviewApi } from "./ports.ts";
import { handoverWakesFromFacts, type ReviewTrustCtx, resolveReviewFacts } from "./review_facts.ts";
import type { IssueSkipLatch, ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import type { ReviewRecord } from "./review_verdict_store.ts";
import { roundCapCloserEligible } from "./round_cap_closer.ts";

/**
 * Round-cap handover holds for unreadable repository settings (#1420),
 * split out of `handover.ts` (file-size ratchet). Unreadable settings leave
 * the effective ceiling, blocking-author list and suggestion/risk switches
 * unknown, so a still-current GitHub Pi review that would wake a worker at
 * all (failure, leftover suggestions, advisory risks, blocking questions)
 * must neither latch nor enqueue nor retire its pending obligation on
 * fallback evidence: the caller throws and the next drain re-evaluates
 * with fresh evidence. Pickup is never decided here: under unreadable
 * settings the policy label is only the fallback `jumi`, so a custom
 * `pickup_label` repository would look unpicked and lose its obligation.
 * Only the issue's open state (definitive either way) is validated.
 * Definitive ineligibility (closed/draft/fork pull, no closer, closed
 * issue) keeps the ordinary skips untouched. The
 * fallback (deployment/owner-file) ceiling is never the gate here: a
 * repository file can lower it (even to 0), so any round could be at or
 * over the real ceiling while settings are unreadable.
 */

/** Terminal review states: a newer row in one of these supersedes an older handover. */
const TERMINAL_REVIEW_STATES = new Set(["succeeded", "skipped", "failed", "cancelled"]);

/**
 * True when a newer terminal review row for the same pull supersedes this
 * review, mirroring the settlement fence in `round_cap_settlement.ts` for
 * the below-cap enqueue path: a stale pending replay must not enqueue
 * once a newer review for the pull has already published. Lookup failures
 * propagate: neither enqueue nor latch on unreadable evidence, and the
 * pending obligation survives for the next drain.
 */
async function hasNewerTerminalReview(
  store: Pick<ReviewJobStore, "listRowsForNumber">,
  row: ReviewJobRecord
): Promise<boolean> {
  if (typeof store.listRowsForNumber !== "function") return false;
  const siblings = await store.listRowsForNumber(row.owner, row.repo, row.prNumber, 50);
  return siblings.some(
    (sib) =>
      sib.id > row.id &&
      sib.kind === "review" &&
      sib.owner === row.owner &&
      sib.repo === row.repo &&
      sib.prNumber === row.prNumber &&
      TERMINAL_REVIEW_STATES.has(sib.state)
  );
}

/**
 * True when a GitHub Pi review row was superseded by a newer terminal
 * review for the same pull. Ledger-only evidence: definitive even while
 * repo settings are unreadable, so the caller can retire the pending
 * obligation instead of holding it on fallback evidence. Lookup failures
 * propagate, keeping the obligation for the next drain.
 */
export async function isSupersededGitHubPiReview(
  store: Pick<ReviewJobStore, "listRowsForNumber">,
  row: ReviewJobRecord,
  forgeKind: string | undefined,
  usesGithubPickup: boolean
): Promise<boolean> {
  const kind = (forgeKind ?? "").trim().toLowerCase() || (usesGithubPickup ? "github" : "gitea");
  if (kind !== "github" || row.harnessMode !== "pi" || row.kind !== "review") return false;
  return hasNewerTerminalReview(store, row);
}

export interface RoundCapDecision {
  followUpLatch: FollowUpState;
  latchState: IssueSkipLatch | undefined;
  reportable: boolean;
  settleCandidate: boolean;
  settleEligible: boolean;
}

/**
 * Cap-decision reads in fence order (#1420): latch generation BEFORE the
 * follow-up round, so a reset landing after the generation read either
 * shows up in the round read (below cap) or fails the generation fence in
 * the settlement. Reading the generation after the round takes the two
 * from different snapshots and could re-latch a spent round a reset had
 * already cleared; the settlement also rechecks `followUpLatch.round`
 * against the stored cell via `expectedRound`.
 */
export async function readRoundCapDecision(input: {
  store: Pick<ReviewJobStore, "readIssueSkipLatch" | "skipLatches">;
  row: ReviewJobRecord;
  pr: Pull;
  closer: number | undefined;
  foreign: boolean;
  issueNumber: number;
  markdown: string | null | undefined;
  record?: ReviewRecord | null;
  trust?: ReviewTrustCtx;
  prAuthorLogin?: string | undefined | null;
  blockingAuthors?: readonly string[] | undefined | null;
  forgeKind?: string;
  usesGithubPickup: boolean;
  settingsInvalid: boolean;
  settingsUnreadable: boolean;
}): Promise<RoundCapDecision> {
  const { row, pr, closer } = input;
  const forgeKind = (input.forgeKind ?? "").trim().toLowerCase() || (input.usesGithubPickup ? "github" : "gitea");
  const facts = resolveReviewFacts({
    body: input.markdown,
    record: input.record,
    prAuthorLogin: input.prAuthorLogin,
    blockingAuthors: input.blockingAuthors,
    ...(input.trust ? { trust: input.trust } : {}),
  }).facts;
  const blockingReview =
    (!facts.viewIncomplete && facts.viewState === "failure") || facts.viewBlockingQuestionCount > 0;
  const reportable =
    forgeKind === "github" && row.harnessMode === "pi" && closer !== undefined && !input.foreign && blockingReview;
  const settleCandidate =
    reportable &&
    row.kind === "review" &&
    row.state !== "cancelled" &&
    row.state !== "queued" &&
    roundCapCloserEligible({ pull: pr, owner: row.owner, repo: row.repo, issueNumber: closer });
  const settleEligible = settleCandidate && !input.settingsInvalid && !input.settingsUnreadable;
  const latchState = settleEligible
    ? await input.store.readIssueSkipLatch(row.owner, row.repo, input.issueNumber)
    : undefined;
  const followUpLatch = await readFollowUpLatch(input.store.skipLatches, {
    owner: row.owner,
    repo: row.repo,
    issueNumber: input.issueNumber,
  });
  return { followUpLatch, latchState, reportable, settleCandidate, settleEligible };
}

export function persistInsertSkipReason(
  markdown: string | null | undefined,
  prAuthorLogin?: string | undefined | null,
  blockingAuthors?: readonly string[] | undefined | null,
  record?: ReviewRecord | null,
  trust?: ReviewTrustCtx
): string | undefined {
  if (!markdown && !record) return "incomplete";
  const facts = resolveReviewFacts({
    body: markdown,
    record,
    prAuthorLogin,
    blockingAuthors,
    ...(trust ? { trust } : {}),
  }).facts;
  if (facts.viewIncomplete) return "incomplete";
  if (facts.viewState === "failure") return undefined;
  if (facts.viewState === "success") {
    if (facts.viewSuggestionCount > 0) return undefined;
    if (facts.viewBlockingQuestionCount > 0) return undefined;
    // A success review that names non-blocking risks still needs the
    // follow-up decision in handover (which reads `followup_on_risks`); the
    // cheap gate must not skip it as a plain success trailer.
    if (!facts.incomplete && facts.trailerNonBlockingRiskCount > 0) {
      return undefined;
    }
    return "success trailer";
  }
  return "incomplete";
}

/**
 * Lower-bar wake signal for unreadable settings: the effective ceiling,
 * blocking-author list and follow-up switches are unknown, so anything
 * that could wake a worker once readable must hold instead of enqueueing
 * on fallback evidence — a failure trailer, leftover suggestions,
 * advisory risks, or any open ordinary question (which could be blocking
 * under the unreadable list). Maintainer-only questions never qualify
 * (they also returned earlier), and a plain green review wakes nothing
 * under any settings, so it keeps its ordinary skip.
 */
function isWakingReviewForUnreadableSettings(
  markdown: string | null | undefined,
  record?: ReviewRecord | null,
  trust?: ReviewTrustCtx
): boolean {
  const facts = resolveReviewFacts({ body: markdown, record, ...(trust ? { trust } : {}) }).facts;
  if (facts.viewIncomplete || facts.viewIsMaintainerOnly) return false;
  if (handoverWakesFromFacts(facts)) return true;
  return facts.nonMaintainerQuestionCount + facts.inlineNonMaintainerCount > 0;
}

/**
 * Working issue to hold the pending handover for, or undefined when the
 * review is not a still-current GitHub Pi cap candidate under unreadable
 * settings. Holds regardless of the stored round: with the effective
 * ceiling unknown, no round is provably below it. Forge read failures
 * propagate: unreadable evidence holds the obligation instead of retiring
 * it.
 */
export async function roundCapUnreadableHoldIssue(input: {
  api: Pick<ReviewApi, "getIssue">;
  row: ReviewJobRecord;
  pr: Pull;
  markdown: string | null | undefined;
  record?: ReviewRecord | null;
  trust?: ReviewTrustCtx;
  forgeKind?: string;
  usesGithubPickup: boolean;
}): Promise<number | undefined> {
  const { row, pr } = input;
  if (row.kind !== "review" || row.harnessMode !== "pi") return undefined;
  if (row.state === "cancelled" || row.state === "queued") return undefined;
  const forgeKind = (input.forgeKind ?? "").trim().toLowerCase() || (input.usesGithubPickup ? "github" : "gitea");
  if (forgeKind !== "github") return undefined;
  if (!roundCapCloserEligible({ pull: pr, owner: row.owner, repo: row.repo })) return undefined;
  if (!isWakingReviewForUnreadableSettings(input.markdown, input.record, input.trust)) return undefined;
  const closer = extractWorkingIssueNumber(pr);
  if (closer === undefined) return undefined;
  const issue = await input.api.getIssue(row.owner, row.repo, closer);
  // No pickupPolicy: under unreadable settings the label is the fallback
  // `jumi`, never evidence the issue was unpicked. The open check inside
  // the predicate is definitive and still applies.
  if (
    !roundCapCloserEligible({
      pull: pr,
      owner: row.owner,
      repo: row.repo,
      issueNumber: closer,
      issue,
    })
  ) {
    return undefined;
  }
  return closer;
}
