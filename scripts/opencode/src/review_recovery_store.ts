import type { PublishedReviewOutcome } from "./review_effective.ts";
import type { SqlClient } from "./sql_client.ts";
import { asRows } from "./worker_pr_close.ts";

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
