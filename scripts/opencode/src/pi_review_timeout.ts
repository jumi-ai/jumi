/**
 * Direct local prompt-timer expiry for one Pi review attempt (jumi#1368): the
 * injectable timer seam, the incomplete timeout result with the effective
 * limit, and its attempt diagnostic. Kept outside `pi_review.ts` for the
 * file-size ratchet.
 */
import {
  buildPiProviderOutcome,
  formatPiAttemptDiag,
  formatPiReviewTimeoutReason,
  type PiCapturedModelResponse,
} from "./pi_profiles.ts";
import type { PiReviewAttemptResult, PiToolCallRecord } from "./pi_review.ts";

/** Test seam: replaces `setTimeout` for the review prompt limit; `set` returns the cancel function. */
export interface PiReviewPromptTimer {
  set: (fire: () => void, ms: number) => () => void;
}

/** Test seam: replaces the SDK session's prompt call (rejected prompt, empty branch). */
export type PiReviewPromptRun = (session: { prompt(text: string): Promise<void> }, prompt: string) => Promise<unknown>;

/** Schedule the review prompt limit with the seam's timer, or `setTimeout` in production. */
export function schedulePiReviewPromptTimer(
  timer: PiReviewPromptTimer | undefined,
  fire: () => void,
  ms: number
): () => void {
  if (timer) return timer.set(fire, ms);
  const handle = setTimeout(fire, ms);
  return () => clearTimeout(handle);
}

/** Incomplete timeout result carrying direct timer evidence and the actual effective limit. */
export function buildPiReviewTimeoutResult(input: {
  branch: readonly unknown[];
  lastResponse: PiCapturedModelResponse;
  timeoutMs: number;
  store: { toMarkdown(): string };
  destinations: string[];
  toolCalls: PiToolCallRecord[];
  routeName?: string;
  log: (message: string) => void;
}): PiReviewAttemptResult {
  const reason = formatPiReviewTimeoutReason(input.timeoutMs);
  const provider = buildPiProviderOutcome(input.branch, input.lastResponse, true, {
    timedOut: true,
    timeoutMs: input.timeoutMs,
  });
  input.log(formatPiAttemptDiag({ role: "review", route: input.routeName, status: "incomplete", provider, reason }));
  return {
    status: "incomplete",
    markdown: input.store.toMarkdown(),
    reason,
    destinations: input.destinations,
    toolCalls: input.toolCalls,
    provider,
    timedOut: true,
    timeoutMs: input.timeoutMs,
  };
}
