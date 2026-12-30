/**
 * Pi adapter for fresh-issue work admission read failures (jumi#1542). Kept
 * separate from issue_work_admission so implement.ts and review_jobs.ts do
 * not form an import cycle through the fresh-PR lookup ladder.
 */

import { sanitizeDependencyReadReason } from "./dependency_read_errors.ts";
import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import { ensureIssueWorkAdmission } from "./issue_work_admission.ts";
import { IssueWorkReadError } from "./issue_work_limit.ts";
import { activeIssueWorkState } from "./model_run_recorder.ts";
import {
  decidePiFreshPrLookupRetry,
  PI_FRESH_PR_LOOKUP_MAX_ATTEMPTS,
  PiFreshPrLookupError,
} from "./pi_fresh_pr_admission.ts";
import { effectivePiRetryError } from "./pi_pool_hold.ts";
import { errorMessage } from "./util/error.ts";

export async function ensureIssueWorkAdmissionForPi(opts: {
  prevError?: string | null;
  nowMs: () => number;
  abortSignal?: AbortSignal;
  logger?: (message: string) => void;
  saveLookupFailure?: (reason: string) => Promise<void>;
  publishSecrets?: readonly (string | undefined)[];
}): Promise<void> {
  const state = activeIssueWorkState();
  if (!state || state.checked) return;
  const { owner, repo, issueNumber } = state;
  try {
    await ensureIssueWorkAdmission();
  } catch (err) {
    if (!(err instanceof IssueWorkReadError)) throw err;
    const cause = err.causeError;
    if (opts.abortSignal?.aborted) throw cause ?? err;
    if (isGithubRateLimitError(cause) || isGithubRateLimitWaitError(cause)) throw cause ?? err;
    const detail = errorMessage(cause ?? err).slice(0, 500);
    const decision = decidePiFreshPrLookupRetry(effectivePiRetryError(opts.prevError) ?? null, opts.nowMs());
    if (decision.action === "requeue") {
      const message = sanitizeDependencyReadReason(
        `failed to look up open PRs for ${owner}/${repo}#${issueNumber}: ${detail}; retry ${decision.count}/${PI_FRESH_PR_LOOKUP_MAX_ATTEMPTS} in ${decision.backoffMs}ms`,
        opts.publishSecrets ?? []
      );
      opts.logger?.(message);
      throw new PiFreshPrLookupError(message, decision);
    }
    const reason = sanitizeDependencyReadReason(
      `failed to look up open PRs for ${owner}/${repo}#${issueNumber} after ${decision.count} attempts: ${detail}`,
      opts.publishSecrets ?? []
    );
    opts.logger?.(reason);
    await opts.saveLookupFailure?.(reason);
    throw new Error(reason);
  }
}
