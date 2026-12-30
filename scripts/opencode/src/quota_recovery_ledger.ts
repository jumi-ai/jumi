/**
 * Durable quota recovery revision (jumi#1602).
 *
 * One singleton counter advances on every recovery wake and on quota-state
 * writes that may end a rest (an accepted newer reading, a spend decrease).
 * A job refused on a quota limit captures the revision before its rest
 * decision; parking rechecks it under the singleton row lock, so a recovery
 * landing between refusal and park parks due instead of being lost.
 */

import { type SqlClient, wrapSqlError } from "./sql_client.ts";

export const QUOTA_RECOVERY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS jumi_quota_recovery_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

/** Advance the recovery revision inside `tx`. */
export async function pgBumpQuotaRecoveryRevision(tx: SqlClient): Promise<void> {
  await tx.unsafe(
    `INSERT INTO jumi_quota_recovery_state (id, revision, updated_at) VALUES (1, 1, NOW())
     ON CONFLICT (id) DO UPDATE SET revision = jumi_quota_recovery_state.revision + 1, updated_at = NOW()`
  );
}

function quotaRevisionString(raw: unknown): string {
  const value =
    typeof raw === "bigint" || typeof raw === "number" || typeof raw === "string" ? Number(raw) : Number.NaN;
  return Number.isFinite(value) ? String(Math.trunc(value)) : "0";
}

/** Current recovery revision without locking; a missing singleton row reads as revision 0. */
export async function pgGetQuotaRecoveryRevision(sql: SqlClient): Promise<string> {
  try {
    const rows = (await sql.unsafe(`SELECT revision FROM jumi_quota_recovery_state WHERE id = 1`)) as Array<{
      revision: unknown;
    }>;
    return quotaRevisionString(rows[0]?.revision);
  } catch (err) {
    wrapSqlError(err);
  }
}

/** Lock the singleton revision row and return its value, serializing park-time rechecks against recovery wakes. */
export async function pgLockQuotaRecoveryRevision(tx: SqlClient): Promise<string> {
  await tx.unsafe(`INSERT INTO jumi_quota_recovery_state (id, revision) VALUES (1, 0) ON CONFLICT (id) DO NOTHING`);
  const rows = (await tx.unsafe(`SELECT revision FROM jumi_quota_recovery_state WHERE id = 1 FOR UPDATE`)) as Array<{
    revision: unknown;
  }>;
  return quotaRevisionString(rows[0]?.revision);
}
