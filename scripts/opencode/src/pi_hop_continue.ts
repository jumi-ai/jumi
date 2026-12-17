/**
 * Continuation terminal results for a bounded Pi hop whose last usable route
 * ended before an unconfirmable later route (jumi#1364). Split from
 * `pi_hop.ts` for the file-size ratchet.
 */

import type { PiAttemptStamp } from "./pi_attempt.ts";
import type { PiHopAttempt, PiHopResult } from "./pi_hop.ts";
import type { PiAdapterResult, PiResolvedRoute } from "./pi_profiles.ts";

export function continuingHopResult(
  continuing: { route: PiResolvedRoute; result: PiAdapterResult; stamp: PiAttemptStamp },
  attempts: PiHopAttempt[],
  exhaustedPools: Iterable<string>,
  statedQuotaResetAtMs: number | undefined
): PiHopResult {
  const { route, result, stamp } = continuing;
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
    ...(statedQuotaResetAtMs !== undefined ? { quotaResetAtMs: statedQuotaResetAtMs } : {}),
    reason,
  };
}
