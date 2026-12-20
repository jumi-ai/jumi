import { type PublishedReviewOutcome, parsePublishedReviewOutcome } from "./review_effective.ts";
import type { SqlClient } from "./sql_client.ts";
import { asRows } from "./worker_pr_close.ts";

/** Additive mapped field: old rows predate the column and read as absent. */
export function recoveryOutcomeField(value: unknown): { recoveryOutcome?: PublishedReviewOutcome | null } {
  return value == null ? {} : { recoveryOutcome: parsePublishedReviewOutcome(value) ?? null };
}

/** In-memory fenced snapshot write for a still-leased row. */
export function applyMemoryRecoveryOutcome(
  rows: readonly {
    id: number;
    state: string;
    leasedBy: string | null;
    recoveryOutcome?: PublishedReviewOutcome | null;
    updatedAt: number;
  }[],
  id: number,
  leasedBy: string,
  outcome: PublishedReviewOutcome
): void {
  const row = rows.find((item) => item.id === id);
  if (row?.state !== "leased" || row.leasedBy !== leasedBy) {
    throw new Error(`cannot save recovery outcome for job ${id}`);
  }
  row.recoveryOutcome = outcome;
  row.updatedAt = Date.now();
}

/** Fenced persistence of the Pi recovery outcome snapshot for Postgres. */
export async function savePgRecoveryOutcome(
  sql: SqlClient,
  id: number,
  leasedBy: string,
  outcome: PublishedReviewOutcome
): Promise<void> {
  let outcomeJson: string;
  try {
    outcomeJson = JSON.stringify(outcome);
  } catch {
    throw new Error(`cannot serialize recovery outcome for job ${id}`);
  }
  const rows = asRows<{ id: unknown }>(
    await sql.unsafe(
      `UPDATE review_jobs
       SET recovery_outcome = $3::jsonb, updated_at = NOW()
       WHERE id = $1 AND leased_by = $2 AND state = 'leased'
       RETURNING id`,
      [id, leasedBy, outcomeJson]
    )
  );
  if (rows.length === 0) throw new Error(`cannot save recovery outcome for job ${id}`);
}
