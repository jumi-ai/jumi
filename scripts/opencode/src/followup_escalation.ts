// Legacy red-CI escalation branch for a follow-up that left the tree clean.
// Extracted from `followup.ts` to keep the file-size ratchet green. A worker
// escalation naming a currently unhandled failing check skips the rerun and
// the `stuck:` latch for that check only, admits one durable claim bound to
// one same-head `followup-body` review in the shared job ledger, and marks
// only that check covered. Any other unhandled red check on the same head
// still goes through today's rerun/stuck handling in the same round. An
// escalation naming no unhandled failure is ignored so the round falls
// through to today's rerun/stuck handling, and a refused admission adds no
// coverage or announcement and leaves every red check on that normal path.

import { type FailedCheck, recordCiHandled } from "./ci.ts";
import {
  buildEscalationSticky,
  type EscalationReviewQueue,
  normalizeEscalationCheckName,
  queueEscalationReview,
  recordEscalation,
  removeEscalation,
} from "./ci_escalation.ts";
import { admitEscalationWithRetry, type WorkerEscalationFence } from "./review_escalations.ts";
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
  fence?: WorkerEscalationFence | undefined;
  excludedHandledChecks?: Set<string> | undefined;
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

export interface EscalatedRedCiOutcome {
  /** True when a usable escalation was recorded (review queued). */
  escalated: boolean;
  /** Red checks still needing today's rerun/stuck handling (excludes matched). */
  remaining: FailedCheck[];
  /** Escalation sticky to prepend when `remaining` is non-empty. */
  escalationSticky?: string;
}

/**
 * Run the escalation branch. Admits the durable claim and the same-head
 * review together under the worker fence, then reports the checks still
 * needing rerun/stuck handling. When the escalation covers every red check
 * the sticky/teardown run here and the caller returns `no-changes`; when
 * other red checks remain, the caller continues with rerun/stuck handling for
 * `remaining` and prepends `escalationSticky` to its own sticky.
 */
export async function tryHandleEscalatedRedCi(input: FollowupEscalationInput): Promise<EscalatedRedCiOutcome> {
  const { redChecks, escalation, isCleanBaseMergeOnly } = input;
  if (!escalation || redChecks.length === 0 || isCleanBaseMergeOnly)
    return { escalated: false, remaining: [...redChecks] };
  const matched = escalatedRedChecksFor(redChecks, escalation.check);
  if (matched.length === 0) {
    input.log(
      `escalation check \`${escalation.check}\` names no unhandled failure on this head; ignoring the escalation`
    );
    return { escalated: false, remaining: [...redChecks] };
  }
  input.log(`worker result: escalate from tool for ${escalation.check}`);
  const redactedEscalation = input.redact(escalation.reason);
  const claimStore = input.reviewQueue?.escalations;
  if (claimStore) {
    if (!input.fence) throw new Error("escalation admission requires the current worker lease fence");
    const admission = await admitEscalationWithRetry(
      claimStore,
      {
        fence: input.fence,
        owner: input.owner,
        repo: input.repo,
        prNumber: input.prNumber,
        issueNumber: input.issueNumber,
        headSha: input.headSha,
        check: escalation.check,
        reason: redactedEscalation,
        ...(input.prUpdatedAt ? { prUpdatedAt: input.prUpdatedAt } : {}),
      },
      input.log
    );
    if (admission.status === "refused") {
      input.log(
        `escalation for \`${escalation.check}\` refused (${admission.why}): ${admission.message}; using normal red-CI handling`
      );
      return { escalated: false, remaining: [...redChecks] };
    }
    input.excludedHandledChecks?.add(admission.check.trim());
    await input.refreshBody();
    await input.refreshTitle();
    const escalationSticky = buildEscalationSticky(admission.check, admission.reason);
    const remaining = redChecks.filter((check) => !matched.includes(check));
    if (remaining.length > 0) {
      const rest = remaining.map((check) => `\`${check.name}\``).join(", ");
      input.log(
        `escalation covers \`${admission.check}\`; ${remaining.length} other red check(s) (${rest}) still need rerun/stuck handling`
      );
      return { escalated: true, remaining, escalationSticky };
    }
    await input.sticky(escalationSticky, input.prNumber);
    await input.recordAttempt(input.sha);
    await input.destroyWorkspace();
    return { escalated: true, remaining: [] as FailedCheck[], escalationSticky };
  }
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
  try {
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
  } catch (err) {
    try {
      await removeEscalation({
        home: input.home,
        owner: input.owner,
        repo: input.repo,
        issueNumber: input.issueNumber,
        prNumber: input.prNumber,
        sha: input.headSha,
        check: escalation.check,
        skipLatches: input.latches,
      });
    } catch {
      /* Best effort: the enqueue error below is what the caller sees. */
    }
    throw err;
  }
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
  const escalationSticky = buildEscalationSticky(escalation.check, redactedEscalation);
  const remaining = redChecks.filter((check) => !matched.includes(check));
  if (remaining.length > 0) {
    const rest = remaining.map((check) => `\`${check.name}\``).join(", ");
    input.log(
      `escalation covers \`${escalation.check}\`; ${remaining.length} other red check(s) (${rest}) still need rerun/stuck handling`
    );
    return { escalated: true, remaining, escalationSticky };
  }
  await input.sticky(escalationSticky, input.prNumber);
  await input.recordAttempt(input.sha);
  await input.destroyWorkspace();
  return { escalated: true, remaining: [] as FailedCheck[], escalationSticky };
}
