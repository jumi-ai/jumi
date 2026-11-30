/**
 * Provenance review gating: which publication intents may block a review.
 *
 * Split from `provenance.ts` for the file-size ratchet. A pending intent can
 * only explain a head its job could have produced: the job must not have
 * started from the reviewed head (a job that started on H can't have
 * produced H). Terminal `skipped`/`cancelled` jobs definitively pushed
 * nothing and never block. Terminal `succeeded` may follow a landed push
 * whose ledger confirm failed, so it keeps blocking unless the job started
 * on the reviewed head or the ledger `result_reason` proves a no-push
 * exit (`up-to-date`/`stuck`). Failed intents and unknown job states keep
 * their fail-closed meaning.
 */
import type { IntentRecord, ProvenanceLookup } from "./provenance.ts";

/** Minimal job state for provenance gating: only no-push terminals never block. */
export interface ProvenanceJobState {
  state: string;
  headSha?: string;
  reason?: string | null;
}

export type ProvenanceJobLookup = (
  jobId: number
) => ProvenanceJobState | undefined | Promise<ProvenanceJobState | undefined>;

export function unknownLookup(input: {
  forge: string;
  owner: string;
  repo: string;
  prNumber: number;
  branch: string;
  headSha: string;
}): ProvenanceLookup {
  return {
    status: "unknown",
    forge: input.forge,
    owner: input.owner,
    repo: input.repo,
    prNumber: input.prNumber,
    branch: input.branch,
    headSha: input.headSha,
    contributors: [],
    publisher: null,
  };
}

function intentTargetsReview(
  intent: IntentRecord,
  owner: string,
  repo: string,
  prNumber: number,
  branch: string
): boolean {
  if (intent.owner !== owner || intent.repo !== repo) return false;
  if (intent.prNumber !== 0 && intent.prNumber === prNumber) return true;
  if (intent.branch && branch && intent.branch === branch) return true;
  return false;
}

// Earliest pending intent wins; otherwise the earliest failed intent.
// The choice is the lowest intent id, independent of scan order, with no row
// cap. Capping before the PR or branch match turns a real failure into unknown.
export function chooseIntentForReview(
  intents: Iterable<IntentRecord>,
  owner: string,
  repo: string,
  prNumber: number,
  branch: string
): IntentRecord | undefined {
  let pending: IntentRecord | undefined;
  let failed: IntentRecord | undefined;
  for (const intent of intents) {
    if (intent.status !== "pending" && intent.status !== "failed") continue;
    if (!intentTargetsReview(intent, owner, repo, prNumber, branch)) continue;
    if (intent.status === "pending") {
      if (!pending || intent.id < pending.id) pending = intent;
    } else if (!failed || intent.id < failed.id) {
      failed = intent;
    }
  }
  return pending ?? failed;
}

function isInFlightJobState(state: string | undefined): boolean {
  return state === "queued" || state === "leased";
}

/** Ledger `succeeded` reasons that prove the job published nothing. */
function isNoPushSucceededReason(reason: string | null | undefined): boolean {
  const normalized = (reason ?? "").trim().toLowerCase();
  return normalized === "up-to-date" || normalized === "stuck";
}

async function pendingIntentExplainsHead(
  intent: IntentRecord,
  reviewedHead: string,
  jobLookup: ProvenanceJobLookup | undefined
): Promise<boolean> {
  if (!jobLookup) return true;
  let job: ProvenanceJobState | undefined;
  try {
    job = await jobLookup(intent.jobId);
  } catch {
    return true;
  }
  // No ledger row: fail closed and keep the refusal (existing store-only
  // tests create intents without jobs).
  if (!job) return true;
  const started = (job.headSha ?? "").trim().toLowerCase();
  const reviewed = (reviewedHead ?? "").trim().toLowerCase();
  const startedOnReviewedHead = Boolean(started && reviewed && started === reviewed);
  if (isInFlightJobState(job.state)) {
    // A job that started on H can't have produced H.
    if (startedOnReviewedHead) return false;
    return true;
  }
  // No-push terminals healed: `skipped`/`cancelled` publish no commit, so a
  // still-`pending` intent from such a job (abandon write lost, or a row
  // stranded before the abandon settlement) can never explain any head.
  if (job.state === "skipped" || job.state === "cancelled") return false;
  if (job.state === "succeeded") {
    // `succeeded` covers both landed pushes (`pushed`/`pr`) and no-push
    // exits (`up-to-date`/`stuck`): every push path leaves the intent
    // `pending` when the ledger confirm write fails, and the worker then
    // publishes `succeeded`. A `succeeded` row carrying a no-push reason
    // (`up-to-date`/`stuck`, recorded as the ledger `result_reason`) proves
    // the job published nothing, so it never explains any head. Only a
    // job that started on the reviewed head provably produced nothing new;
    // any other `succeeded` row may have landed the reviewed head without
    // confirming, so it keeps blocking.
    if (isNoPushSucceededReason(job.reason)) return false;
    if (startedOnReviewedHead) return false;
    return true;
  }
  // `failed` and unknown states fail closed: the push may have landed.
  return true;
}

export async function choosePendingIntentForReview(
  candidates: IntentRecord[],
  owner: string,
  repo: string,
  prNumber: number,
  branch: string,
  reviewedHead: string,
  jobLookup: ProvenanceJobLookup | undefined
): Promise<IntentRecord | undefined> {
  const ordered = [...candidates].sort((a, b) => a.id - b.id);
  for (const intent of ordered) {
    if (intent.status !== "pending") continue;
    if (!intentTargetsReview(intent, owner, repo, prNumber, branch)) continue;
    if (!(await pendingIntentExplainsHead(intent, reviewedHead, jobLookup))) continue;
    return intent;
  }
  return undefined;
}

export function lookupFromIntent(
  intent: IntentRecord,
  status: "pending" | "failed",
  headSha: string,
  prNumber: number,
  branch: string
): ProvenanceLookup {
  return {
    status,
    forge: intent.forge,
    owner: intent.owner,
    repo: intent.repo,
    prNumber: intent.prNumber || prNumber,
    branch: intent.branch || branch,
    headSha,
    contributors: [...intent.contributors],
    publisher: intent.publisher,
    jobId: intent.jobId,
    jobKey: intent.jobKey,
    jobKind: intent.jobKind,
  };
}
