/**
 * Same-row wait for a confirmed Claude subscription limit (jumi#1618).
 *
 * The job parks through the shared `limit-wait:` machinery so the existing
 * model-run limit parking preserves attempts and retry budgets, shows the
 * wait in the review status and worker wait comment, and never role-locks
 * unrelated work. Only a confirmed subscription limit result takes this
 * path; other quota providers keep their existing role quota wait.
 */

import { ModelRunLimitWaitError } from "./model_run_types.ts";
import type { PiAttemptStamp } from "./pi_attempt.ts";
import { CLAUDE_SUBSCRIPTION_LIMIT_NAME } from "./pi_claude_constants.ts";
import { CLAUDE_SUBSCRIPTION_DEFAULT_WAIT_MS } from "./pi_claude_usage_limit.ts";
import type { PiAdapterResult } from "./pi_profiles.ts";

export class ClaudeSubscriptionLimitWaitError extends ModelRunLimitWaitError {
  readonly piAttempt?: PiAttemptStamp;
  constructor(input: { dueAtMs: number; piAttempt?: PiAttemptStamp }) {
    super({ limitName: CLAUDE_SUBSCRIPTION_LIMIT_NAME, dueAtMs: input.dueAtMs });
    if (input.piAttempt) this.piAttempt = input.piAttempt;
  }
}

export function isClaudeSubscriptionLimitResult(result: PiAdapterResult | undefined): boolean {
  return result?.claudeSubscriptionLimit !== undefined;
}

export function claudeSubscriptionLimitWaitError(input: {
  result: PiAdapterResult | undefined;
  hopResetAtMs?: number;
  nowMs: number;
  piAttempt?: PiAttemptStamp;
}): ClaudeSubscriptionLimitWaitError {
  const absoluteReset =
    input.result?.claudeSubscriptionLimit?.resetAtMs ?? input.hopResetAtMs ?? input.result?.quota?.resetAtMs;
  const relativeReset = input.result?.quota?.retryAfterMs;
  const candidate =
    typeof absoluteReset === "number" && Number.isFinite(absoluteReset)
      ? absoluteReset
      : typeof relativeReset === "number" && Number.isFinite(relativeReset)
        ? input.nowMs + relativeReset
        : undefined;
  const dueAtMs =
    candidate !== undefined && candidate > input.nowMs ? candidate : input.nowMs + CLAUDE_SUBSCRIPTION_DEFAULT_WAIT_MS;
  return new ClaudeSubscriptionLimitWaitError({
    dueAtMs,
    ...(input.piAttempt ? { piAttempt: input.piAttempt } : {}),
  });
}
