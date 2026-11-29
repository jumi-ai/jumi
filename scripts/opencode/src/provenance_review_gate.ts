/**
 * Provenance review gating: which publication intents may block a review.
 *
 * Split from `provenance.ts` for the file-size ratchet. A pending intent can
 * only explain a head its job could have produced: the job must still be in
 * flight and must not have started from the reviewed head. Terminal jobs
 * never block; a job that started on H can't have produced H. Failed intents
 * keep their fail-closed meaning.
 */
import type { IntentRecord, ProvenanceLookup } from "./provenance.ts";

/** Minimal job state for provenance gating: terminal jobs never block a review. */
export interface ProvenanceJobState {
  state: string;
  headSha?: string;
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
  // tests create intents without jobs). Terminal rows never block.
  if (!job) return true;
  if (!isInFlightJobState(job.state)) return false;
  const started = (job.headSha ?? "").trim().toLowerCase();
  const reviewed = (reviewedHead ?? "").trim().toLowerCase();
  if (started && reviewed && started === reviewed) return false;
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
  };
}
