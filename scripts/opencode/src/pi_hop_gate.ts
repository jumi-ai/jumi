/**
 * Hop-level recovery gate and attempt-outcome settlement (jumi#1413).
 *
 * Split from `pi_hop.ts` for the file-size ratchet. The gate either claims
 * the single recovery attempt for an expired pool hold or reports the pool
 * held until a deadline; settlement rides the invoke's provider outcome
 * exactly once per gated attempt.
 */

import type { PiAdapterKind, PiAdapterResult, PiResolvedRoute } from "./pi_profiles.ts";

/** Route gate decision: proceed to invoke, or the pool is held until `untilMs`. */
export type PiHopGateResult = { kind: "proceed" } | { kind: "held"; untilMs: number };

/** Provider outcome of one invoke attempt, for recovery settlement. */
export interface PiHopAttemptOutcome {
  kind: PiAdapterKind;
  /** Confirmed credit exhaustion observed on any turn of this attempt. */
  creditExhausted?: boolean;
  /** Last provider turn completed normally (benign normal stop) even if a harness check after it failed the job (jumi#1413). */
  providerCompleted?: boolean;
}

export type PiHopGateFn = (route: PiResolvedRoute) => PiHopGateResult | Promise<PiHopGateResult>;
export type PiHopHoldFn = (route: PiResolvedRoute) => number | undefined | Promise<number | undefined>;
export type PiHopOutcomeFn = (
  route: PiResolvedRoute,
  outcome: PiHopAttemptOutcome
) => number | undefined | Promise<number | undefined>;
export type PiHopCreditRejectedFn = (
  route: PiResolvedRoute,
  result: PiAdapterResult
) => number | undefined | Promise<number | undefined>;

/** Fresh session id per attempt, from the caller's factory when usable. */
export function piHopSessionId(factory?: () => string): string {
  try {
    const custom = factory?.();
    if (typeof custom === "string" && custom.trim()) return custom.trim();
  } catch {}
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (typeof uuid === "string" && uuid) return uuid;
  } catch {}
  return `pi-hop-${Date.now().toString(36)}-${Math.floor(Math.random() * 2 ** 32).toString(36)}`;
}

/** Resolve `retryAfterMs` against `nowMs`. Returns undefined when unstated. */
export function resolvePiHopResetAtMs(result: PiAdapterResult, nowMs: number = Date.now()): number | undefined {
  if (result.kind !== "quota") return undefined;
  const quota = result.quota;
  if (!quota) return undefined;
  if (typeof quota.resetAtMs === "number" && Number.isFinite(quota.resetAtMs)) return quota.resetAtMs;
  if (typeof quota.retryAfterMs === "number" && Number.isFinite(quota.retryAfterMs)) {
    return nowMs + quota.retryAfterMs;
  }
  return undefined;
}

/** Recovery gate when wired, otherwise the legacy hold-until check. */
export async function piHopGateForRoute(input: {
  gateRoute?: PiHopGateFn;
  holdUntilMs?: PiHopHoldFn;
  route: PiResolvedRoute;
  nowMs: () => number;
}): Promise<PiHopGateResult> {
  if (input.gateRoute) return input.gateRoute(input.route);
  const heldUntil = await input.holdUntilMs?.(input.route);
  return heldUntil !== undefined && heldUntil > input.nowMs()
    ? { kind: "held", untilMs: heldUntil }
    : { kind: "proceed" };
}

/**
 * Settle exactly one gated attempt. Normal outcomes propagate settlement
 * ledger errors fail-closed; abandoned invokes (throws, refused clean
 * handoffs) swallow them so the original result stands and the claim
 * simply expires under its reservation deadline.
 */
export async function piHopSettleOutcome(
  input: {
    onAttemptOutcome?: PiHopOutcomeFn;
    onCreditRejected?: PiHopCreditRejectedFn;
    creditHeldUntil: Map<string, number>;
    nowMs: () => number;
  },
  route: PiResolvedRoute,
  result: PiAdapterResult | undefined,
  kind: PiAdapterKind,
  creditExhausted: boolean,
  opts?: { swallow?: boolean }
): Promise<void> {
  try {
    let heldUntil: number | undefined;
    if (input.onAttemptOutcome) {
      heldUntil = await input.onAttemptOutcome(route, {
        kind,
        ...(creditExhausted ? { creditExhausted: true } : {}),
        ...(result?.providerCompleted ? { providerCompleted: true } : {}),
      });
    } else if (creditExhausted && result && input.onCreditRejected) {
      heldUntil = await input.onCreditRejected(route, result);
    }
    if (heldUntil !== undefined && heldUntil > input.nowMs()) input.creditHeldUntil.set(route.fundingPool, heldUntil);
  } catch (err) {
    if (opts?.swallow) return;
    throw err;
  }
}
