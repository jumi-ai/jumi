import { logDiagnostic } from "./diagnostics.ts";
import type { ReviewJobRecord } from "./review_jobs.ts";

export type HandoverPath = "direct" | "saved-result" | "pending-replay";

/**
 * Best-effort operator trace for a settled pre-enqueue GitHub Pi round-cap
 * refusal. Bounded, flat fields only: identity, decision path, and the round
 * and ceilings actually compared. Reporting failure never changes settlement
 * or retries.
 */
export function reportBlockingRoundCap(input: {
  logger?: (message: string) => void;
  row: ReviewJobRecord;
  issueNumber: number;
  prNumber: number;
  path: HandoverPath;
  round: number;
  deploymentCeiling: number;
  effectiveCeiling: number;
}): void {
  if (!input.logger) return;
  try {
    logDiagnostic(input.logger, "handover_round_cap", {
      owner: input.row.owner,
      repo: input.row.repo,
      issue: input.issueNumber,
      pr: input.prNumber,
      sha: input.row.headSha,
      review_job: input.row.id,
      path: input.path,
      round: input.round,
      deployment_ceiling: input.deploymentCeiling,
      effective_ceiling: input.effectiveCeiling,
    });
  } catch {
    // Best-effort operator reporting: settlement and retries stay unchanged.
  }
}
