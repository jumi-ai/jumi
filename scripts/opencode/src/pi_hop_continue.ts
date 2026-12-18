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
import type { PiAdapterResult, PiResolvedRoute } from "./pi_profiles.ts";

interface HopTerminalInput {
  route: PiResolvedRoute;
  result: PiAdapterResult;
  stamp: PiAttemptStamp;
  attempts: PiHopAttempt[];
  exhaustedPools: Iterable<string>;
  statedQuotaResetAtMs?: number | undefined;
}

/**
 * Terminal `PiHopResult` for the route that ended the hop: a denial is
 * refused, quota/policy/other failures fail, and only a quota outcome
 * carries the provider-stated reset.
 */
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
