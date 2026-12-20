import { extractWorkingIssueNumber } from "./gitea_issues.ts";
import type { Pull, ReviewApi } from "./ports.ts";
import { handoverWakesFromFacts, type ReviewTrustCtx, resolveReviewFacts } from "./review_facts.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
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
export async function hasNewerTerminalReview(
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
