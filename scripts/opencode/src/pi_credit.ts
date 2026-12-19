/**
 * Pi job-boundary credit-exhaustion observations (jumi#1411).
 *
 * Split from `pi_jobs.ts` for the file-size ratchet. Reporting is
 * observation-only: it collects the typed signal at the invoke boundary
 * where its route is known, emits it to the job seam, and logs names
 * only. It never changes quota, alias, or fallback settlement and never
 * fails the job.
 */

import type { PiAttemptRole } from "./pi_attempt.ts";
import {
  PI_CREDIT_EXHAUSTED_REASON,
  type PiAdapterResult,
  type PiCreditExhaustedObservation,
  type PiQuotaReason,
  type PiResolvedRoute,
} from "./pi_profiles.ts";

/** Credit-exhaustion observation at a Pi job boundary: the route-owned signal plus the job role and funding pool that produced it. */
export interface PiJobCreditExhaustedObservation extends PiCreditExhaustedObservation {
  role: PiAttemptRole;
  fundingPool: string;
}

/**
 * Fixed settlement reason for a same-session Pi verify repair that ended in
 * confirmed credit exhaustion (jumi#1417). Never derived from the provider
 * error text (up to 500 chars of which previously became the skip reason and
 * could be republished on reclaim): the returned reason, the saved
 * `result_reason`, and the abandoned intent error all carry exactly this
 * string, so settlement logs, board reads, and recovery comments stay free
 * of provider text. Ordinary quota without the typed credit reason keeps its
 * existing reason.
 */
export const PI_VERIFY_REPAIR_CREDIT_SKIP_REASON =
  "Pi verify repair skipped because provider credit is exhausted" as const;

/** Typed credit reason on one adapter result, or `undefined` (quota subtype only). */
export function piCreditReasonOf(result: PiAdapterResult): PiQuotaReason | undefined {
  return result.kind === "quota" && result.quota?.reason === PI_CREDIT_EXHAUSTED_REASON
    ? PI_CREDIT_EXHAUSTED_REASON
    : undefined;
}

/**
 * Record one attempt's confirmed credit exhaustion when `reason` is set:
 * collect it for the quota-wait error, emit it to the job seam, and log
 * names only (never provider content). No-op otherwise.
 */
export function notePiCreditExhausted(
  collector: PiJobCreditExhaustedObservation[],
  seams: { onPiCreditExhausted?: (observation: PiJobCreditExhaustedObservation) => void } | undefined,
  log: (message: string) => void,
  role: PiAttemptRole,
  route: PiResolvedRoute,
  reason: PiQuotaReason | undefined
): void {
  if (!reason) return;
  const observation: PiJobCreditExhaustedObservation = {
    reason,
    role,
    route: route.name,
    fundingPool: route.fundingPool,
  };
  collector.push(observation);
  try {
    seams?.onPiCreditExhausted?.(observation);
  } catch {
    // Observation only; never fail the job.
  }
  log(`[diag] pi credit-exhausted role=${role} route=${route.name} pool=${route.fundingPool}`);
}
