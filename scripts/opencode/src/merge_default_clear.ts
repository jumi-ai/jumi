import { payloadGenerationOf } from "./followup_wake_causes.ts";
import type { SqlClient } from "./sql_client.ts";
import { asRows, num, str } from "./worker_pr_close.ts";

export interface MergeDefaultClearOpts {
  owner: string;
  repo: string;
  issueNumber: number;
  jobId: number;
  leasedBy: string;
  observedGeneration: number;
  observedReason: string;
  marker: { prNumber: number; headSha: string; baseSha: string };
}

interface MemoryClearRow {
  id: number;
  state: string;
  leasedBy: string | null;
  owner: string;
  repo: string;
  issueNumber: number | null;
  cancelRequested: boolean;
  payload: unknown;
}

interface MemoryClearLatch {
  generation: number;
  skipReason: string | null;
}

/** Pure check for the memory fenced clear; the caller applies the mutation. */
export function memoryMergeDefaultClearShouldClear(opts: {
  row: MemoryClearRow | undefined;
  latch: MemoryClearLatch | undefined;
  conflictValue: unknown;
  clear: MergeDefaultClearOpts;
}): boolean {
  const { row, latch, conflictValue, clear } = opts;
  if (!row || row.state !== "leased" || row.leasedBy !== clear.leasedBy) return false;
  if (row.owner !== clear.owner || row.repo !== clear.repo || row.issueNumber !== clear.issueNumber) return false;
  if (row.cancelRequested) return false;
  if (payloadGenerationOf(row.payload) !== clear.observedGeneration) return false;
  if (!latch) return false;
  if (latch.generation !== clear.observedGeneration) return false;
  if (latch.skipReason !== clear.observedReason) return false;
  let marker: { prNumber?: unknown; headSha?: unknown; baseSha?: unknown } | undefined;
  if (conflictValue && typeof conflictValue === "object") {
    const maybe = (conflictValue as { mergeDefaultFailed?: unknown }).mergeDefaultFailed;
    if (maybe && typeof maybe === "object") marker = maybe as typeof marker;
  }
  if (!marker) return false;
  if (Number(marker.prNumber) !== clear.marker.prNumber) return false;
  if (typeof marker.headSha !== "string" || typeof marker.baseSha !== "string") return false;
  if (marker.headSha.toLowerCase() !== clear.marker.headSha.toLowerCase()) return false;
  if (marker.baseSha.toLowerCase() !== clear.marker.baseSha.toLowerCase()) return false;
  return true;
}

function strOrNullLocal(value: unknown): string | null {
  if (value == null) return null;
  return String(value);
}

/** Postgres fenced clear: single transaction, only `skip_reason` cleared. */
export async function pgMergeDefaultClearTx(tx: SqlClient, clear: MergeDefaultClearOpts): Promise<boolean> {
  const jobRows = asRows<{
    state: unknown;
    leased_by: unknown;
    owner: unknown;
    repo: unknown;
    issue_number: unknown;
    cancel_requested: unknown;
    payload: unknown;
  }>(
    await tx.unsafe(
      `SELECT state, leased_by, owner, repo, issue_number, cancel_requested, payload
       FROM review_jobs WHERE id = $1 FOR UPDATE`,
      [clear.jobId]
    )
  );
  const job = jobRows[0];
  if (!job) return false;
  if (str(job.state) !== "leased") return false;
  if ((job.leased_by as string) !== clear.leasedBy) return false;
  if (str(job.owner) !== clear.owner || str(job.repo) !== clear.repo) return false;
  if (num(job.issue_number) !== clear.issueNumber) return false;
  if (job.cancel_requested === true || job.cancel_requested === "t") return false;
  if (payloadGenerationOf(job.payload) !== clear.observedGeneration) return false;
  const latchRows = asRows<{ generation: unknown; skip_reason: unknown; conflict: unknown }>(
    await tx.unsafe(
      `SELECT generation, skip_reason, conflict FROM issue_skip_latches
       WHERE owner = $1 AND repo = $2 AND issue_number = $3 FOR UPDATE`,
      [clear.owner, clear.repo, clear.issueNumber]
    )
  );
  const latch = latchRows[0];
  if (!latch) return false;
  if (num(latch.generation) !== clear.observedGeneration) return false;
  if (strOrNullLocal(latch.skip_reason) !== clear.observedReason) return false;
  let conflictValue: unknown = latch.conflict;
  if (typeof conflictValue === "string") {
    try {
      conflictValue = JSON.parse(conflictValue);
    } catch {
      return false;
    }
  }
  let stored: { prNumber?: unknown; headSha?: unknown; baseSha?: unknown } | undefined;
  if (conflictValue && typeof conflictValue === "object") {
    const maybe = (conflictValue as { mergeDefaultFailed?: unknown }).mergeDefaultFailed;
    if (maybe && typeof maybe === "object") stored = maybe as typeof stored;
  }
  if (!stored) return false;
  if (Number(stored.prNumber) !== clear.marker.prNumber) return false;
  if (typeof stored.headSha !== "string" || typeof stored.baseSha !== "string") return false;
  if (stored.headSha.toLowerCase() !== clear.marker.headSha.toLowerCase()) return false;
  if (stored.baseSha.toLowerCase() !== clear.marker.baseSha.toLowerCase()) return false;
  const updated = asRows<{ generation: unknown }>(
    await tx.unsafe(
      `UPDATE issue_skip_latches SET skip_reason = NULL, updated_at = NOW()
       WHERE owner = $1 AND repo = $2 AND issue_number = $3
         AND generation = $4 AND skip_reason = $5
         AND (conflict->'mergeDefaultFailed'->>'prNumber')::int = $6
         AND LOWER(conflict->'mergeDefaultFailed'->>'headSha') = LOWER($7)
         AND LOWER(conflict->'mergeDefaultFailed'->>'baseSha') = LOWER($8)
       RETURNING generation`,
      [
        clear.owner,
        clear.repo,
        clear.issueNumber,
        clear.observedGeneration,
        clear.observedReason,
        clear.marker.prNumber,
        clear.marker.headSha,
        clear.marker.baseSha,
      ]
    )
  );
  return updated.length === 1;
}
