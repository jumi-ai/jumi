import { isIssuePickedUp, type PickupPolicy } from "./assignee.ts";
import { readFollowUpLatch } from "./followup.ts";
import { isSameRepoHead } from "./gitea_admission.ts";
import { extractWorkingIssueNumber } from "./gitea_issues.ts";
import type { Pull, ReviewApi } from "./ports.ts";
import { type ReviewTrustCtx, resolveReviewFacts } from "./review_facts.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import type { ReviewRecord } from "./review_verdict_store.ts";

/**
 * Round-cap handover holds for unreadable repository settings (#1420),
 * split out of `handover.ts` (file-size ratchet). Unreadable settings leave
 * the effective ceiling and blocking-author list unknown, so a still-current
 * GitHub Pi review that could be blocking at the cap must neither latch nor
 * retire its pending obligation on fallback evidence: the caller throws and
 * the next drain re-evaluates with fresh evidence. Definitive ineligibility
 * (closed/draft/fork pull, no closer, unpicked issue, below the fallback
 * ceiling) keeps the ordinary skips untouched.
 */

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
 * Lower-bar blocking signal for unreadable settings: the effective
 * blocking-author list is unknown, so a failure trailer or any open ordinary
 * question could be the blocking work the cap would latch on.
 * Maintainer-only questions never qualify (they also returned earlier).
 */
function isPotentiallyBlockingForUnreadableSettings(
  markdown: string | null | undefined,
  record?: ReviewRecord | null,
  trust?: ReviewTrustCtx
): boolean {
  const facts = resolveReviewFacts({ body: markdown, record, ...(trust ? { trust } : {}) }).facts;
  if (facts.viewIncomplete) return false;
  if (facts.viewState === "failure") return true;
  return facts.nonMaintainerQuestionCount + facts.inlineNonMaintainerCount > 0;
}

/**
 * Working issue to hold the pending handover for, or undefined when the
 * review is not a still-current GitHub Pi cap candidate under unreadable
 * settings. Forge and latch read failures propagate: unreadable evidence
 * holds the obligation instead of retiring it.
 */
export async function roundCapUnreadableHoldIssue(input: {
  store: ReviewJobStore;
  api: Pick<ReviewApi, "getIssue">;
  row: ReviewJobRecord;
  pr: Pull;
  markdown: string | null | undefined;
  record?: ReviewRecord | null;
  trust?: ReviewTrustCtx;
  botUsername: string;
  pickupPolicy: PickupPolicy;
  forgeKind?: string;
  usesGithubPickup: boolean;
  ceiling: number;
}): Promise<number | undefined> {
  const { row, pr } = input;
  if (row.kind !== "review" || row.harnessMode !== "pi") return undefined;
  if (row.state === "cancelled" || row.state === "queued") return undefined;
  const forgeKind = (input.forgeKind ?? "").trim().toLowerCase() || (input.usesGithubPickup ? "github" : "gitea");
  if (forgeKind !== "github") return undefined;
  if (pr.state !== "open" || pr.merged || pr.draft === true) return undefined;
  if (!isSameRepoHead(pr.head?.repo?.full_name, row.owner, row.repo)) return undefined;
  if (!isPotentiallyBlockingForUnreadableSettings(input.markdown, input.record, input.trust)) return undefined;
  const closer = extractWorkingIssueNumber(pr);
  if (closer === undefined) return undefined;
  const issue = await input.api.getIssue(row.owner, row.repo, closer);
  if (issue.state !== "open" || !isIssuePickedUp(issue, input.pickupPolicy)) return undefined;
  const latch = await readFollowUpLatch(input.store.skipLatches, {
    owner: row.owner,
    repo: row.repo,
    issueNumber: closer,
  });
  return latch.round >= input.ceiling ? closer : undefined;
}
