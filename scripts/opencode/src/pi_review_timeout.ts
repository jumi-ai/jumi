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
  isPiReviewTimeoutReason,
  PI_HARNESS_AMBIENT_DESTINATION,
  PI_HARNESS_CODEMODE_ESCAPE,
  type PiAdapterResult,
  type PiCapturedModelResponse,
  type PiProviderOutcome,
  sanitizePiHarnessIncompleteReason,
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

/** Provider outcome for a guard failure: explicit cancellation stays caller-side; timer expiry is local timer evidence. */
export function buildPiReviewGuardProviderOutcome(
  branch: readonly unknown[],
  lastResponse: PiCapturedModelResponse,
  cancelled: boolean,
  timerFired: boolean,
  timeoutMs: number
): PiProviderOutcome {
  return buildPiProviderOutcome(
    branch,
    lastResponse,
    cancelled,
    timerFired ? { timedOut: true, timeoutMs } : undefined
  );
}

type AdapterTelemetry = Pick<PiAdapterResult, "usage" | "allowanceUsd" | "tokenComplete" | "allowanceComplete">;

function isGuardFailure(reason: string | undefined): boolean {
  return reason === PI_HARNESS_CODEMODE_ESCAPE || reason === PI_HARNESS_AMBIENT_DESTINATION;
}

function hasTimerEvidence(
  reason: string | undefined,
  provider: PiProviderOutcome | null | undefined,
  timeout: { timedOut?: boolean; timeoutMs?: number } | boolean | undefined
): boolean {
  const explicitTimedOut = typeof timeout === "boolean" ? timeout : timeout?.timedOut === true;
  return explicitTimedOut || provider?.timedOutByTimer === true || isPiReviewTimeoutReason(reason);
}

/** Terminal timeout adapter result for direct timer evidence; precedence stays with cancellation and guard failures. */
export function piReviewTimeoutAdapterResult(
  reason: string | undefined,
  provider: PiProviderOutcome | null | undefined,
  timeout: { timedOut?: boolean; timeoutMs?: number } | boolean | undefined,
  telemetry: AdapterTelemetry
): PiAdapterResult | undefined {
  if (reason === "Incomplete review: aborted" || isGuardFailure(reason)) return undefined;
  if (!hasTimerEvidence(reason, provider, timeout)) return undefined;
  const limitMs = typeof timeout === "object" && timeout !== null ? timeout.timeoutMs : undefined;
  const timeoutReason = isPiReviewTimeoutReason(reason)
    ? reason
    : formatPiReviewTimeoutReason(limitMs ?? provider?.timeoutLimitMs ?? 0);
  const extra = provider?.status !== undefined ? { providerStatus: provider.status } : {};
  return { kind: "provider-failure", message: timeoutReason, retryable: false, ...extra, ...telemetry };
}

/** Guard failure racing the timer keeps the guard cause over a timer-induced abort outcome. */
export function piReviewGuardRaceResult(input: {
  reason: string | undefined;
  message: string;
  provider: PiProviderOutcome | null | undefined;
  timeout: { timedOut?: boolean; timeoutMs?: number } | boolean | undefined;
  classified: PiAdapterResult;
  telemetry: AdapterTelemetry;
}): PiAdapterResult | undefined {
  const { reason, provider, classified } = input;
  if (!provider || !isGuardFailure(reason)) return undefined;
  if (!hasTimerEvidence(reason, provider, input.timeout)) return undefined;
  if (provider.abortedByCaller === true || classified.kind !== "provider-failure") return undefined;
  if (provider.stopReason === "error") return undefined;
  if (provider.status !== undefined && !(provider.status >= 200 && provider.status <= 299)) return undefined;
  const extra = provider.status !== undefined ? { providerStatus: provider.status } : {};
  return {
    kind: "provider-failure",
    message: sanitizePiHarnessIncompleteReason(reason, input.message),
    retryable: false,
    ...extra,
    ...input.telemetry,
  };
}
