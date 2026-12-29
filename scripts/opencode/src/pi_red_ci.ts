/**
 * Red-CI no-changes outcomes for a Pi follow-up that produced no push.
 *
 * Split from `pi_jobs.ts` to keep the file-size ratchet green. Reuses the
 * legacy helpers: one automatic rerun per (head SHA, check name) after a
 * `no_changes`, then the visible `stuck:` when the same check is green on
 * the base and the worker still reports nothing. Red on base (or an
 * unreadable base) keeps today's no-changes handling. A red-CI Pi follow-up
 * never ends as a silent `no-changes` sit. An `escalation` (a failing check
 * the worker recorded as not fixable in this repo) skips the rerun and the
 * latch, records the escalation, and queues one same-head followup-body
 * review for a maintainer decision.
 */

import {
  type CiInspection,
  readCiLatch,
  recordCiHandled,
  recordReruns,
  rerunExhaustedComment,
  rerunFailedComment,
  rerunsCommentFor,
  splitRerunBudget,
} from "./ci.ts";
import { attributableToPr, baseForMarkdown } from "./ci_base.ts";
import {
  buildEscalationSticky,
  normalizeEscalationCheckName,
  queueEscalationReview,
  recordEscalation,
  removeEscalation,
} from "./ci_escalation.ts";
import type { FollowUpResult } from "./followup.ts";
import { upsertWorkerComment } from "./gitea_issues.ts";
import type { IssueApi } from "./ports.ts";
import {
  admitEscalationWithRetry,
  type EscalationClaimStore,
  type WorkerEscalationFence,
} from "./review_escalations.ts";
import { appendRunnerStamp } from "./runners.ts";
import { skipLatchesFor } from "./skip_latches.ts";
import { errorMessage } from "./util/error.ts";
import { buildNoChangesSticky, buildStuckSticky } from "./worker_mcp.ts";
import { redactGitSecrets } from "./workspace.ts";

/**
 * Legacy red-CI no-changes outcomes for a Pi follow-up that produced no
 * push. Reuses the legacy helpers: one automatic rerun per (head SHA,
 * check name) after a `no_changes`, then the visible `stuck:` when the
 * same check is green on the base and the worker still reports nothing.
 * Red on base (or an unreadable base) keeps today's no-changes handling.
 * A red-CI Pi follow-up never ends as a silent `no-changes` sit.
 */
export async function handlePiRedCiNoChanges(opts: {
  api: IssueApi;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  headSha: string;
  home: string;
  botUsername: string;
  ci: CiInspection;
  autoRerunEnabled: boolean;
  noChangesReason: string | undefined;
  escalation?: { check: string; reason: string } | undefined;
  reviewQueue?:
    | {
        enqueue: (job: import("./types.ts").ReviewJob) => Promise<unknown> | unknown;
        escalations?: EscalationClaimStore;
      }
    | undefined;
  fence?: WorkerEscalationFence | undefined;
  prUpdatedAt?: string | undefined;
  excludedHandledChecks?: Set<string> | undefined;
  onEscalationAdmitted?: ((check: string, reason: string) => void) | undefined;
  runnerLabel: string | undefined;
  /** Values withheld from the child-written reason (forge token, etc.), exactly like legacy. */
  publishSecrets: readonly (string | undefined)[];
  baseRef?: string | undefined;
  baseShaFallback?: string | undefined;
  log: (message: string) => void;
}): Promise<FollowUpResult> {
  const sticky = (body: string) =>
    upsertWorkerComment(
      opts.api,
      opts.owner,
      opts.repo,
      opts.issueNumber,
      opts.botUsername,
      opts.runnerLabel ? appendRunnerStamp(body, `_Jumi \u00b7 pi \u00b7 ${opts.runnerLabel}_`) : body,
      { index: opts.prNumber }
    );
  const redactedReason =
    opts.noChangesReason !== undefined ? redactGitSecrets(opts.noChangesReason, opts.publishSecrets) : undefined;
  const noChangesSticky = buildNoChangesSticky(redactedReason);
  const redChecks = opts.ci.unhandled;
  const latchKey = { owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber };
  const latches = skipLatchesFor({ home: opts.home });
  const escalatedRedChecks =
    opts.escalation && redChecks.length > 0
      ? redChecks.filter(
          (check) =>
            normalizeEscalationCheckName(check.name) === normalizeEscalationCheckName(opts.escalation?.check ?? "")
        )
      : [];
  // An escalation covers only its named check; any other unhandled red check
  // still goes through today's rerun/stuck handling in the same round.
  let escalationStickyPart: string | undefined;
  let effectiveRedChecks = redChecks;
  if (opts.escalation && escalatedRedChecks.length > 0) {
    const redactedEsc = redactGitSecrets(opts.escalation.reason, opts.publishSecrets);
    opts.log(`worker result: escalate from tool for ${opts.escalation.check}`);
    const claimStore = opts.reviewQueue?.escalations;
    let admitted: { check: string; reason: string } | undefined;
    if (claimStore) {
      if (!opts.fence) throw new Error("escalation admission requires the current worker lease fence");
      const admission = await admitEscalationWithRetry(
        claimStore,
        {
          fence: opts.fence,
          owner: opts.owner,
          repo: opts.repo,
          prNumber: opts.prNumber,
          issueNumber: opts.issueNumber,
          headSha: opts.headSha,
          check: opts.escalation.check,
          reason: redactedEsc,
          ...(opts.prUpdatedAt ? { prUpdatedAt: opts.prUpdatedAt } : {}),
        },
        opts.log
      );
      if (admission.status === "admitted") {
        admitted = { check: admission.check, reason: admission.reason };
      } else {
        opts.log(
          `escalation for \`${opts.escalation.check}\` refused (${admission.why}): ${admission.message}; using normal red-CI handling`
        );
      }
    } else {
      await recordEscalation({
        home: opts.home,
        owner: opts.owner,
        repo: opts.repo,
        issueNumber: opts.issueNumber,
        prNumber: opts.prNumber,
        sha: opts.headSha,
        check: opts.escalation.check,
        reason: redactedEsc,
        skipLatches: latches,
      });
      // Fail closed: the stored escalation alone suppresses future CI wakes
      // for this check (snapshot filters unhandled by stored escalations), so
      // a lost queue write must not leave it behind. Remove it best-effort
      // before surfacing the enqueue failure so the next round retries.
      try {
        await queueEscalationReview(
          opts.reviewQueue,
          { owner: opts.owner, repo: opts.repo, prNumber: opts.prNumber, headSha: opts.headSha },
          opts.log
        );
      } catch (err) {
        try {
          await removeEscalation({
            home: opts.home,
            owner: opts.owner,
            repo: opts.repo,
            issueNumber: opts.issueNumber,
            prNumber: opts.prNumber,
            sha: opts.headSha,
            check: opts.escalation.check,
            skipLatches: latches,
          });
        } catch {
          /* Best effort: the enqueue error below is what the caller sees. */
        }
        throw err;
      }
      try {
        await recordCiHandled({
          home: opts.home,
          owner: opts.owner,
          repo: opts.repo,
          issueNumber: opts.issueNumber,
          prNumber: opts.prNumber,
          sha: opts.headSha,
          checks: escalatedRedChecks,
          skipLatches: latches,
        });
      } catch {
        /* Fail open: escalation still queues the review. */
      }
      admitted = { check: opts.escalation.check, reason: redactedEsc };
    }
    if (admitted) {
      opts.excludedHandledChecks?.add(admitted.check.trim());
      opts.onEscalationAdmitted?.(admitted.check, admitted.reason);
      escalationStickyPart = buildEscalationSticky(admitted.check, admitted.reason);
      effectiveRedChecks = redChecks.filter((check) => !escalatedRedChecks.includes(check));
      if (effectiveRedChecks.length === 0) {
        await sticky(escalationStickyPart);
        return { status: "no-changes" };
      }
      const rest = effectiveRedChecks.map((check) => `\`${check.name}\``).join(", ");
      opts.log(
        `escalation covers \`${admitted.check}\`; ${effectiveRedChecks.length} other red check(s) (${rest}) still need rerun/stuck handling`
      );
    }
  }
  const withEscalationNote = (body: string): string =>
    escalationStickyPart ? `${escalationStickyPart}\n\n${body}` : body;
  if (opts.escalation && redChecks.length > 0 && escalatedRedChecks.length === 0) {
    opts.log(
      `escalation check \`${opts.escalation.check}\` names no unhandled failure on this head; ignoring the escalation`
    );
  }
  // Post-`no_changes` automatic rerun: the first `no_changes` reruns even
  // when the check is green on the base; once the budget is spent today's
  // green-on-base guard applies. A failed rerun API call spends no budget.
  if (opts.autoRerunEnabled && effectiveRedChecks.length > 0) {
    let budget: { toRerun: typeof effectiveRedChecks; exhausted: typeof effectiveRedChecks } | undefined;
    try {
      const ciState = await readCiLatch(latches, latchKey);
      budget = splitRerunBudget(ciState, opts.headSha, effectiveRedChecks);
    } catch {
      budget = undefined;
    }
    if (budget && budget.toRerun.length > 0) {
      const rerunFn = (
        opts.api as unknown as {
          rerunActionJob?: (owner: string, repo: string, jobId: number, runId?: number) => Promise<void>;
        }
      ).rerunActionJob;
      const successes: typeof budget.toRerun = [];
      const failures: Array<{ check: (typeof budget.toRerun)[number]; error: string }> = [];
      for (const check of budget.toRerun) {
        if (typeof rerunFn !== "function") {
          const why = "rerun not supported by forge client";
          failures.push({ check, error: why });
          opts.log(`rerun skipped for ${check.name}: ${why}`);
          continue;
        }
        if (check.jobId === undefined) {
          const why = `missing job id for \`${check.name}\``;
          failures.push({ check, error: why });
          opts.log(`rerun skipped for ${check.name}: ${why}`);
          continue;
        }
        try {
          await rerunFn.call(opts.api, opts.owner, opts.repo, check.jobId, check.runId);
          successes.push(check);
          opts.log(`rerun started for ${check.name} job ${check.jobId}`);
        } catch (err) {
          const message = errorMessage(err);
          failures.push({ check, error: message });
          opts.log(`rerun failed for ${check.name}: ${message}`);
        }
      }
      if (successes.length > 0) {
        try {
          await recordReruns({
            home: opts.home,
            owner: opts.owner,
            repo: opts.repo,
            issueNumber: opts.issueNumber,
            prNumber: opts.prNumber,
            sha: opts.headSha,
            checkNames: successes.map((check) => check.name),
            skipLatches: latches,
          });
        } catch {
          // Fail open: a latch-write error never fails the round.
        }
      }
      const parts: string[] = [noChangesSticky];
      if (successes.length > 0) parts.push(rerunsCommentFor(successes));
      if (budget.exhausted.length > 0) parts.push(rerunExhaustedComment(budget.exhausted));
      for (const failure of failures) parts.push(rerunFailedComment([failure.check], failure.error));
      await sticky(withEscalationNote(parts.join("\n\n")));
      return { status: "no-changes" };
    }
    if (budget && budget.toRerun.length === 0 && budget.exhausted.length > 0) {
      const prAttributed = attributableToPr(effectiveRedChecks, baseForMarkdown(opts.ci));
      if (prAttributed.length > 0) {
        const baseRef = opts.baseRef ?? "base";
        const baseSha = (opts.ci.baseSha ?? opts.baseShaFallback ?? "").slice(0, 12);
        const listed = prAttributed.map((name) => `\`${name}\``).join(", ");
        const reason =
          `stuck: CI ${listed} failed on this head but passed on the base ` +
          `(${baseRef}@${baseSha}): the failure is attributable to ` +
          `this PR, not pre-existing. Fix the failure instead of reporting no changes.`;
        opts.log(`blocked no-changes: ${listed} green on base`);
        await sticky(
          withEscalationNote(
            `${buildStuckSticky(reason, redactedReason)}\n\n${rerunExhaustedComment(budget.exhausted)}`
          )
        );
        return { status: "skipped", reason };
      }
      await sticky(withEscalationNote(`${noChangesSticky}\n\n${rerunExhaustedComment(budget.exhausted)}`));
      return { status: "no-changes" };
    }
  }
  const prAttributed = attributableToPr(effectiveRedChecks, baseForMarkdown(opts.ci));
  if (prAttributed.length > 0) {
    const baseRef = opts.baseRef ?? "base";
    const baseSha = (opts.ci.baseSha ?? opts.baseShaFallback ?? "").slice(0, 12);
    const listed = prAttributed.map((name) => `\`${name}\``).join(", ");
    const reason =
      `stuck: CI ${listed} failed on this head but passed on the base ` +
      `(${baseRef}@${baseSha}): the failure is attributable to ` +
      `this PR, not pre-existing. Fix the failure instead of reporting no changes.`;
    opts.log(`blocked no-changes: ${listed} green on base`);
    await sticky(withEscalationNote(buildStuckSticky(reason, redactedReason)));
    return { status: "skipped", reason };
  }
  await sticky(withEscalationNote(noChangesSticky));
  return { status: "no-changes" };
}
