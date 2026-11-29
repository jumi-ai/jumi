import type { ReviewJobStore } from "./review_jobs.ts";

/** Best-effort abandon: terminal no-push exits settle the intent. No-op for confirmed/failed. */
export async function abandonWorkerProvenance(
  store: Pick<ReviewJobStore, "provenance">,
  jobId: number,
  reason: string
): Promise<void> {
  try {
    await store.provenance.abandonIntent(jobId, reason);
  } catch {
    // Never fail the job on provenance settlement.
  }
}

/** Best-effort re-pend: a requeued/released job may still push, so heal an abandoned intent. */
export async function rependWorkerProvenance(
  store: Pick<ReviewJobStore, "provenance">,
  jobId: number
): Promise<void> {
  try {
    await store.provenance.rependIntentForRetry(jobId);
  } catch {
    // Never fail the job on provenance settlement.
  }
}

/**
 * Every non-push success-path exit settles its publication intent as
 * abandoned: a no-change, skip, stuck, up-to-date, or cancelled round must
 * not leave a pending intent that blocks later reviews. Pushed rounds
 * already confirmed; abandon is a no-op for confirmed/failed intents.
 */
export async function settleWorkerProvenanceForResult(
  store: Pick<ReviewJobStore, "provenance">,
  jobId: number,
  result: { status?: string; reason?: unknown }
): Promise<void> {
  const status = result.status;
  if (status === "pushed" || status === "pr") return;
  const reason =
    status === "skipped" && typeof result.reason === "string" ? (result.reason ?? status) : (status ?? "no-push");
  await abandonWorkerProvenance(store, jobId, reason.slice(0, 2000));
}
