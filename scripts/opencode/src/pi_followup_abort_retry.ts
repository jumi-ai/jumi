/**
 * One automatic retry for an aborted GitHub Pi ordinary follow-up on the same
 * red head (jumi#1313, finished by jumi#1357).
 *
 * The implementation is split under the file-size ratchet:
 * - `pi_followup_abort_store.ts` owns the durable recovery state and ledger
 *   identity helpers;
 * - `pi_followup_abort_schedule.ts` owns the persisted deferral ladder,
 *   pacing and GitHub limit delays;
 * - `pi_followup_abort_eligibility.ts` owns the live GitHub/CI gate;
 * - `pi_followup_abort_effects.ts` owns durable write-reread transitions,
 *   pending effect retries and exhaustion sit repair;
 * - `pi_followup_abort_recovery.ts` owns the router tick and candidate
 *   selection.
 *
 * Existing importers keep importing this module's exported surface.
 */

export {
  type AbortRetryGate,
  type AbortRetryGateApi,
  type AbortRetryGateDeps,
  checkPiFollowupAbortGates,
  type LivePr,
} from "./pi_followup_abort_eligibility.ts";
export {
  type AbortRetryTickDeps,
  type AbortRetryTickResult,
  recoverPiFollowupAbortsOnTick,
} from "./pi_followup_abort_recovery.ts";
export {
  type AbortRetryCandidateFilter,
  abortRetryDeliveryFor,
  abortRetrySourceIdFor,
  isAbortFailureText,
  isAbortRetryCandidateRow,
  isAbortRetryDelivery,
} from "./pi_followup_abort_store.ts";
