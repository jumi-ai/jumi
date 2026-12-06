// Legacy red-CI escalation branch for a follow-up that left the tree clean.
// Extracted from `followup.ts` to keep the file-size ratchet green. A worker
// escalation naming a currently unhandled failing check skips the rerun and
// the `stuck:` latch, records the escalation, marks only that check handled,
// and queues one same-head `followup-body` review. An escalation naming no
// unhandled failure is ignored so the round falls through to today's
// rerun/stuck handling.

import { type FailedCheck, recordCiHandled } from "./ci.ts";
import {
  buildEscalationSticky,
  type EscalationReviewQueue,
  normalizeEscalationCheckName,
  queueEscalationReview,
  recordEscalation,
} from "./ci_escalation.ts";
import type { SkipLatchStore } from "./skip_latches.ts";

export interface FollowupEscalationInput {
  redChecks: readonly FailedCheck[];
  escalation: { check: string; reason: string } | null | undefined;
  isCleanBaseMergeOnly: boolean;
  home: string;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  headSha: string;
  sha: string;
  prUpdatedAt?: string;
  reviewQueue: EscalationReviewQueue | undefined;
  latches: SkipLatchStore;
  redact: (value: string) => string;
  log: (message: string) => void;
  sticky: (body: string, index: number) => Promise<unknown>;
  recordAttempt: (headSha: string) => Promise<unknown>;
  destroyWorkspace: () => Promise<unknown>;
  refreshBody: () => Promise<string | undefined>;
  refreshTitle: () => Promise<void>;
}

/** Unhandled red checks named by the escalation (empty when it names none). */
function escalatedRedChecksFor(redChecks: readonly FailedCheck[], escalationCheck: string): FailedCheck[] {
  return redChecks.filter(
    (check) => normalizeEscalationCheckName(check.name) === normalizeEscalationCheckName(escalationCheck)
  );
}

/**
 * Run the escalation branch. Returns true when the escalation was handled
 * (caller returns `no-changes`); false when there is no usable escalation
 * and the caller must continue with rerun/stuck handling.
 */
export async function tryHandleEscalatedRedCi(input: FollowupEscalationInput): Promise<boolean> {
  const { redChecks, escalation, isCleanBaseMergeOnly } = input;
  if (!escalation || redChecks.length === 0 || isCleanBaseMergeOnly) return false;
  const matched = escalatedRedChecksFor(redChecks, escalation.check);
  if (matched.length === 0) {
    input.log(
      `escalation check \`${escalation.check}\` names no unhandled failure on this head; ignoring the escalation`
    );
    return false;
  }
  input.log(`worker result: escalate from tool for ${escalation.check}`);
  const redactedEscalation = input.redact(escalation.reason);
  const refreshedUpdatedAt = await input.refreshBody();
  await input.refreshTitle();
  const prUpdatedAt = refreshedUpdatedAt ?? input.prUpdatedAt;
  await recordEscalation({
    home: input.home,
    owner: input.owner,
    repo: input.repo,
    issueNumber: input.issueNumber,
    prNumber: input.prNumber,
    sha: input.headSha,
    check: escalation.check,
    reason: redactedEscalation,
    skipLatches: input.latches,
  });
  await queueEscalationReview(
    input.reviewQueue,
    {
      owner: input.owner,
      repo: input.repo,
      prNumber: input.prNumber,
      headSha: input.headSha,
      ...(prUpdatedAt ? { prUpdatedAt } : {}),
    },
    input.log
  );
  try {
    await recordCiHandled({
      home: input.home,
      owner: input.owner,
      repo: input.repo,
      issueNumber: input.issueNumber,
      prNumber: input.prNumber,
      sha: input.headSha,
      checks: matched,
      skipLatches: input.latches,
    });
  } catch {
    /* Fail open: escalation still queues the review. */
  }
  await input.sticky(buildEscalationSticky(escalation.check, redactedEscalation), input.prNumber);
  await input.recordAttempt(input.sha);
  await input.destroyWorkspace();
  return true;
}
