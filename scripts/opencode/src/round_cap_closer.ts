import { type IssueAssignees, isIssuePickedUp, type PickupPolicy } from "./assignee.ts";
import { isSameRepoHead } from "./gitea_admission.ts";
import { extractWorkingIssueNumber } from "./gitea_issues.ts";

/**
 * Shared closer eligibility for the GitHub Pi round-cap reset (#1420): the
 * settlement candidate (`handover.ts`), the unreadable-settings hold
 * (`handover_round_cap_hold.ts`), and the board kick recheck
 * (`board_round_cap.ts`) must agree on what an eligible closer is, so the
 * predicate lives in one place. A pull qualifies when it is open, unmerged
 * and not a draft, its head is in the same repository, and it works on the
 * named issue. The issue itself is checked only when the caller supplies
 * it (open and picked up under the caller's policy); callers that already
 * verified the issue inline pass `issue: null` or omit it.
 */

/** Structural pull view the closer predicate reads (typed `Pull` or a forge record). */
export interface RoundCapCloserPull {
  state?: unknown;
  merged?: unknown;
  draft?: unknown;
  head?: { repo?: { full_name?: unknown } | null } | null;
}

/** Structural issue view: assignees for pickup plus the open-state check. */
export type RoundCapCloserIssue = IssueAssignees & { state?: unknown };

export function roundCapCloserEligible(input: {
  pull: RoundCapCloserPull;
  owner: string;
  repo: string;
  /** When set, the pull must work on exactly this issue. */
  issueNumber?: number;
  /** When set, must be open and picked up under `pickupPolicy`. */
  issue?: RoundCapCloserIssue | null;
  pickupPolicy?: PickupPolicy;
}): boolean {
  const { pull } = input;
  if (typeof pull.state !== "string" || pull.state.toLowerCase() !== "open") return false;
  if (pull.merged === true || pull.draft === true) return false;
  if (!isSameRepoHead(pull.head?.repo?.full_name, input.owner, input.repo)) return false;
  if (
    input.issueNumber !== undefined &&
    extractWorkingIssueNumber(pull as { title: string; body?: string | null; head?: { ref?: string } }) !==
      input.issueNumber
  ) {
    return false;
  }
  if (input.issue) {
    if (typeof input.issue.state !== "string" || input.issue.state.toLowerCase() !== "open") return false;
    if (input.pickupPolicy && !isIssuePickedUp(input.issue, input.pickupPolicy)) return false;
  }
  return true;
}
