import type { ServiceConfig } from "./config.ts";
import { canonicalRepoFullName } from "./gitea_admission.ts";
import type { ReviewApi } from "./ports.ts";
import {
  classifyPrLifecycle,
  isRecord,
  normalizedPrFields,
  probeEligibilitySkipReason,
  repositoryListsRejected,
  resolveProbeRepoPolicy,
} from "./pr_probe.ts";

/**
 * Normalized PR classification for the push-confirmation drain (#1545).
 * Field defaults and eligibility policy come from the shared probe in
 * `pr_probe.ts` (also used by `ci_wait_recovery.ts`): absent `draft` is
 * false; missing decisive identity is inconclusive, never a mismatch.
 * This caller keeps its own ordering — current allow/deny lists and the
 * recorded repository/branch identity are checked before the SHA
 * comparison, so a definitively ineligible or foreign-head PR retires or
 * stays pending instead of spending mismatch budget.
 */

export interface PushConfirmPrRow {
  owner: string;
  repo: string;
  prNumber: number;
  expectedSha: string;
  branch: string;
}

export type PushPrOutcome =
  | { kind: "retire"; reason: string }
  | { kind: "pending"; reason: string; err?: unknown }
  | { kind: "mismatch"; actualSha: string }
  | { kind: "matched"; prUpdatedAt?: string };

export async function classifyPushPr(
  config: ServiceConfig,
  api: ReviewApi,
  row: PushConfirmPrRow,
  rawPr: unknown
): Promise<PushPrOutcome> {
  const pending = (reason: string, err?: unknown): PushPrOutcome => ({ kind: "pending", reason, err });
  if (!isRecord(rawPr)) return pending("PR detail missing");
  const fields = normalizedPrFields(rawPr);
  const lifecycle = classifyPrLifecycle(fields);
  if (lifecycle.kind === "incomplete") return pending(lifecycle.reason);
  if (lifecycle.kind === "closed") {
    return { kind: "retire", reason: lifecycle.merged ? "PR is already merged" : "PR is closed" };
  }
  if (lifecycle.kind === "merged") return { kind: "retire", reason: "PR is already merged" };

  if (!fields.headSha) return pending("PR head identity missing");
  if (!fields.headRepoFullName) return pending("PR head repository identity missing");
  if (!fields.headRef) return pending("PR head branch identity missing");
  if (typeof fields.title !== "string" || !fields.title.trim()) return pending("PR title missing");
  const title = fields.title;
  if (fields.draft !== undefined && fields.draft !== null && typeof fields.draft !== "boolean") {
    return pending("PR draft field invalid");
  }
  const draft = fields.draft === true;

  if (repositoryListsRejected(config, row.owner, row.repo)) {
    return { kind: "retire", reason: "repository not allowed" };
  }
  // The head must be the recorded push's own repository and branch. A
  // different repository or branch is inconclusive for this obligation:
  // it neither admits the recorded SHA nor spends mismatch budget.
  if (canonicalRepoFullName(fields.headRepoFullName) !== canonicalRepoFullName(`${row.owner}/${row.repo}`)) {
    return pending("PR head repository does not match the recorded push");
  }
  if (fields.headRef !== row.branch) return pending("PR head branch does not match the recorded push");
  // Definitive ineligibility retires quietly before the SHA comparison,
  // and unreadable eligibility evidence stays pending: only an eligible
  // PR on the recorded repository/branch may spend mismatch budget.
  const policyOutcome = await resolveProbeRepoPolicy(api, row.owner, row.repo, fields.baseRef);
  if (policyOutcome.kind === "pending") return policyOutcome;
  const skip = probeEligibilitySkipReason(title, draft, policyOutcome.policy);
  if (skip) return { kind: "retire", reason: skip };
  if (fields.headSha.toLowerCase() !== row.expectedSha.toLowerCase()) {
    return { kind: "mismatch", actualSha: fields.headSha };
  }
  const prUpdatedAt = fields.updatedAt;
  return { kind: "matched", ...(prUpdatedAt ? { prUpdatedAt } : {}) };
}
