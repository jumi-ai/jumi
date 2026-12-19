/**
 * Terminal hop results (jumi#1364). Split from `pi_hop.ts` for the
 * file-size ratchet.
 *
 * `hopTerminalResult` is the single map from a terminal adapter outcome to
 * the hop's status and machine reason (never provider content): a new hop
 * outcome or reason rename touches this file only.
 */

import type { PiAttemptStamp } from "./pi_attempt.ts";
import type { PiHopAttempt, PiHopResult } from "./pi_hop.ts";
import { PI_CREDIT_EXHAUSTED_REASON, type PiAdapterResult, type PiResolvedRoute } from "./pi_profiles.ts";

interface HopTerminalInput {
  route: PiResolvedRoute;
  result: PiAdapterResult;
  stamp: PiAttemptStamp;
  attempts: PiHopAttempt[];
  exhaustedPools: Iterable<string>;
  statedQuotaResetAtMs?: number | undefined;
}

/** Credit-hold deferral for an all-held chain; a non-credit failure in `continuing` wins. */
export function hopCreditDeferral(input: {
  admittedRoutes: readonly PiResolvedRoute[];
  creditHeldUntil: ReadonlyMap<string, number>;
  attempts: PiHopAttempt[];
  exhaustedPools: Iterable<string>;
  continuing?: { route: PiResolvedRoute; result: PiAdapterResult; stamp: PiAttemptStamp } | undefined;
  statedQuotaResetAtMs?: number | undefined;
}): PiHopResult | undefined {
  const { admittedRoutes, creditHeldUntil, continuing, attempts, exhaustedPools, statedQuotaResetAtMs } = input;
  if (admittedRoutes.length === 0) return undefined;
  if (!admittedRoutes.every((route) => creditHeldUntil.has(route.fundingPool))) return undefined;
  if (
    continuing &&
    !(continuing.result.kind === "quota" && continuing.result.quota?.reason === PI_CREDIT_EXHAUSTED_REASON)
  ) {
    return undefined;
  }
  const pools: string[] = [];
  let earliest = Number.POSITIVE_INFINITY;
  let earliestPool = "";
  for (const route of admittedRoutes) {
    if (!pools.includes(route.fundingPool)) pools.push(route.fundingPool);
    const until = creditHeldUntil.get(route.fundingPool);
    if (until !== undefined && until < earliest) {
      earliest = until;
      earliestPool = route.fundingPool;
    }
  }
  if (earliestPool && pools[0] !== earliestPool) pools.unshift(...pools.splice(pools.indexOf(earliestPool), 1));
  return {
    status: "deferred",
    ...(continuing ? { route: continuing.route, result: continuing.result, stamp: continuing.stamp } : {}),
    attempts,
    exhaustedPools: [...exhaustedPools],
    creditHeldPools: pools,
    holdUntilMs: Number.isFinite(earliest) ? earliest : Date.now(),
    ...(statedQuotaResetAtMs !== undefined ? { quotaResetAtMs: statedQuotaResetAtMs } : {}),
    reason: "deferred:credit-hold",
  };
}

export function isPiHopPropagatedError(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === "PiPoolHoldLedgerError" || name === "PiCreditFenceError" || name === "PiCreditDeferError";
}

export function hopTerminalResult(input: HopTerminalInput): PiHopResult {
  const { route, result, stamp, attempts, exhaustedPools, statedQuotaResetAtMs } = input;
  if (result.kind === "denied") {
    return {
      status: "refused",
      route,
      result,
      stamp,
      attempts,
      exhaustedPools: [...exhaustedPools],
      reason: "refused:denied",
    };
  }
  const reason =
    result.kind === "quota" ? "failed:quota" : result.kind === "policy" ? "failed:policy" : "failed:provider";
  return {
    status: "failed",
    route,
    result,
    stamp,
    attempts,
    exhaustedPools: [...exhaustedPools],
    ...(result.kind === "quota" && statedQuotaResetAtMs !== undefined ? { quotaResetAtMs: statedQuotaResetAtMs } : {}),
    reason,
  };
}
