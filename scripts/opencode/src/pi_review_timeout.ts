/**
 * Direct local prompt-timer expiry for one Pi review attempt (jumi#1368): the
 * injectable timer seam, the incomplete timeout result with the effective
 * limit, and its attempt diagnostic. Kept outside `pi_review.ts` for the
 * file-size ratchet.
 */
import { EngineFailedError } from "./engine.ts";
import type { PiAttemptStamp } from "./pi_attempt.ts";
import type { PiHopResult } from "./pi_hop.ts";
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
import { errorMessage } from "./util/error.ts";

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

/**
 * Timeout reason carried by a failed non-refused Pi hop. Refused hops keep
 * their refusal reason, and only the exact harness-owned timeout qualifies.
 */
export function piReviewTimeoutHopMessage(hop: Pick<PiHopResult, "status" | "result">): string | undefined {
  return hop.status !== "refused" && isPiReviewTimeoutReason(hop.result?.message) ? hop.result.message : undefined;
}

/**
 * Persist the timeout result with its Pi attempt stamp, then throw the
 * terminal engine failure. A failed save is logged and recovery stays with
 * ordinary publication/reclaim; inference is never rerun.
 */
export async function persistAndThrowPiReviewTimeout(input: {
  reason: string;
  stamp: PiAttemptStamp;
  persist: (result: { kind: "error"; error: string; piAttempt: PiAttemptStamp }) => Promise<void>;
  log: (message: string) => void;
}): Promise<never> {
  try {
    await input.persist({ kind: "error", error: input.reason, piAttempt: input.stamp });
  } catch (persistErr) {
    input.log(`pi timeout result save failed: ${errorMessage(persistErr)}`);
  }
  throw new EngineFailedError(input.reason, false);
}

/**
 * Timeout publication guard: only report a timeout against the owned
 * review's live open, unmerged PR with readable head evidence. Confirmed
 * closure/merge/head movement returns so ordinary stale settlement runs;
 * missing PR/state/head evidence throws so publication recovery rechecks
 * instead of posting a timeout or claiming success.
 */
export function assertPiReviewTimeoutPublication(error: string | null | undefined, pr: unknown): void {
  if (!isPiReviewTimeoutReason(error)) return;
  if (!pr || typeof pr !== "object") throw new Error("review timeout publication: PR unreadable");
  const state = (pr as { state?: unknown }).state;
  if (typeof state !== "string" || !state) throw new Error("review timeout publication: PR state unreadable");
  if (state === "open" && (pr as { merged?: unknown }).merged !== true) {
    const head = (pr as { head?: { sha?: unknown } }).head;
    if (!head || typeof head.sha !== "string" || !head.sha) {
      throw new Error("review timeout publication: PR head unreadable");
    }
  }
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
