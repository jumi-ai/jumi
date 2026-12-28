import {
  backoffForRetryCount,
  encodePushMarker,
  nextPushMarker,
  PUSH_CONFIRM_DELAY_MS,
  PUSH_CONFIRM_MAX_ATTEMPTS,
  PUSH_CONFIRM_SCHEMA_SQL,
  type PushConfirmBlockResult,
  type PushConfirmClaimedRow,
  type PushConfirmCompleteResult,
  type PushConfirmConfirmResult,
  type PushConfirmDeferResult,
  type PushConfirmExhaustedRow,
  type PushConfirmFailResult,
  type PushConfirmRequestResult,
  type PushConfirmSettleResult,
  type PushConfirmStore,
  parsePushMarker,
} from "./push_confirm.ts";
import type { SqlClient } from "./sql_client.ts";

/**
 * Postgres push-confirmation store (#895): the same contract as
 * `MemoryPushConfirmStore` in `push_confirm.ts`, persisted in the
 * `push_confirm` / `push_confirm_cause` tables under a per-PR advisory lock.
 */

function asRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

function num(value: unknown): number {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return value;
  return Number(value);
}

function strOrNull(value: unknown): string | null {
  if (value == null) return null;
  return String(value);
}

function epochOrNull(value: unknown): number | null {
  if (value == null) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function pushLockKey(owner: string, repo: string, prNumber: number): string {
  return `push-confirm:${owner}/${repo}#${prNumber}`;
}

export class PgPushConfirmStore implements PushConfirmStore {
  constructor(private readonly sql: SqlClient) {}

  async migrate(): Promise<void> {
    await this.sql.unsafe(PUSH_CONFIRM_SCHEMA_SQL);
  }

  async request(
    owner: string,
    repo: string,
    prNumber: number,
    expectedSha: string,
    branch: string,
    causeId: string,
    nowMs: number
  ): Promise<PushConfirmRequestResult> {
    const nowIso = new Date(nowMs).toISOString();
    const dueIso = new Date(nowMs + PUSH_CONFIRM_DELAY_MS).toISOString();
    return this.sql.begin(async (tx) => {
      await tx.unsafe(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [pushLockKey(owner, repo, prNumber)]);
      const seen = asRows<{ admitted_generation: unknown }>(
        await tx.unsafe(
          `SELECT admitted_generation FROM push_confirm_cause
           WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND cause_id = $4`,
          [owner, repo, prNumber, causeId]
        )
      );
      if (seen[0] != null) return { status: "duplicate", generation: num(seen[0].admitted_generation) };
      const allocated = asRows<{ generation: unknown }>(
        await tx.unsafe(`SELECT nextval('push_confirm_generation_seq') AS generation`)
      );
      const generation = num(allocated[0]?.generation);
      await tx.unsafe(
        `INSERT INTO push_confirm_cause (owner, repo, pr_number, cause_id, admitted_generation, seen_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
         ON CONFLICT (owner, repo, pr_number, cause_id) DO NOTHING`,
        [owner, repo, prNumber, causeId, generation, nowIso]
      );
      const raced = asRows<{ admitted_generation: unknown }>(
        await tx.unsafe(
          `SELECT admitted_generation FROM push_confirm_cause
           WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND cause_id = $4`,
          [owner, repo, prNumber, causeId]
        )
      );
      if (raced[0] != null && num(raced[0].admitted_generation) !== generation) {
        return { status: "duplicate", generation: num(raced[0].admitted_generation) };
      }
      const existing = asRows<{ generation: unknown; state: unknown }>(
        await tx.unsafe(
          `SELECT generation, state FROM push_confirm WHERE owner = $1 AND repo = $2 AND pr_number = $3 FOR UPDATE`,
          [owner, repo, prNumber]
        )
      );
      const row = existing[0];
      if (!row) {
        await tx.unsafe(
          `INSERT INTO push_confirm
             (owner, repo, pr_number, generation, expected_sha, branch, state, retry_marker, next_attempt_at,
              lease_token, leased_until, last_error, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'pending', NULL, $7::timestamptz, NULL, NULL, NULL, $8::timestamptz, $8::timestamptz)`,
          [owner, repo, prNumber, generation, expectedSha, branch, dueIso, nowIso]
        );
        return { status: "created", generation };
      }
      if (String(row.state) === "exhausted") {
        await tx.unsafe(
          `UPDATE push_confirm
           SET generation = $4, expected_sha = $5, branch = $6, state = 'pending', retry_marker = NULL,
               next_attempt_at = $7::timestamptz, lease_token = NULL, leased_until = NULL, last_error = NULL,
               updated_at = $8::timestamptz
           WHERE owner = $1 AND repo = $2 AND pr_number = $3`,
          [owner, repo, prNumber, generation, expectedSha, branch, dueIso, nowIso]
        );
        await tx.unsafe(
          `DELETE FROM push_confirm_cause WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND admitted_generation = $4`,
          [owner, repo, prNumber, num(row.generation)]
        );
        return { status: "revived", generation };
      }
      await tx.unsafe(
        `UPDATE push_confirm
         SET generation = $4, expected_sha = $5, branch = $6, retry_marker = NULL,
             next_attempt_at = $7::timestamptz, updated_at = $8::timestamptz
         WHERE owner = $1 AND repo = $2 AND pr_number = $3`,
        [owner, repo, prNumber, generation, expectedSha, branch, dueIso, nowIso]
      );
      await tx.unsafe(
        `DELETE FROM push_confirm_cause WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND admitted_generation = $4`,
        [owner, repo, prNumber, num(row.generation)]
      );
      return { status: "bumped", generation };
    });
  }

  async confirm(owner: string, repo: string, prNumber: number, headSha: string): Promise<PushConfirmConfirmResult> {
    const deleted = asRows<{ expected_sha: unknown; generation: unknown }>(
      await this.sql.unsafe(
        `DELETE FROM push_confirm
         WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND state = 'pending' AND expected_sha = $4
         RETURNING expected_sha, generation`,
        [owner, repo, prNumber, headSha]
      )
    );
    if (deleted.length > 0) {
      const generation = num((deleted[0] as { generation: unknown }).generation);
      await this.sql.unsafe(
        `DELETE FROM push_confirm_cause WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND admitted_generation = $4`,
        [owner, repo, prNumber, generation]
      );
      return "confirmed";
    }
    const existing = asRows<{ one: unknown }>(
      await this.sql.unsafe(
        `SELECT 1 AS one FROM push_confirm WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND state = 'pending' LIMIT 1`,
        [owner, repo, prNumber]
      )
    );
    return existing.length > 0 ? "mismatch" : "unknown";
  }

  async settle(owner: string, repo: string, prNumber: number, generation: number): Promise<PushConfirmSettleResult> {
    const deleted = asRows<{ generation: unknown }>(
      await this.sql.unsafe(
        `DELETE FROM push_confirm WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND generation = $4 RETURNING generation`,
        [owner, repo, prNumber, generation]
      )
    );
    if (deleted.length === 0) return "stale";
    await this.sql.unsafe(
      `DELETE FROM push_confirm_cause WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND admitted_generation = $4`,
      [owner, repo, prNumber, generation]
    );
    return "deleted";
  }

  async claimDue(token: string, leaseMs: number, limit: number, nowMs: number): Promise<PushConfirmClaimedRow[]> {
    const nowIso = new Date(nowMs).toISOString();
    const untilIso = new Date(nowMs + leaseMs).toISOString();
    const rows = asRows<{
      owner: unknown;
      repo: unknown;
      pr_number: unknown;
      generation: unknown;
      expected_sha: unknown;
      branch: unknown;
      retry_marker: unknown;
      next_attempt_at: unknown;
    }>(
      await this.sql.unsafe(
        `UPDATE push_confirm
         SET lease_token = $1, leased_until = $2::timestamptz, updated_at = $3::timestamptz
         WHERE (owner, repo, pr_number) IN (
           SELECT owner, repo, pr_number FROM push_confirm
           WHERE state = 'pending'
             AND (next_attempt_at IS NULL OR next_attempt_at <= $3::timestamptz)
             AND (lease_token IS NULL OR leased_until IS NULL OR leased_until <= $3::timestamptz)
           ORDER BY next_attempt_at NULLS FIRST, owner ASC, repo ASC, pr_number ASC
           LIMIT $4
           FOR UPDATE SKIP LOCKED
         )
         RETURNING owner, repo, pr_number, generation, expected_sha, branch, retry_marker, next_attempt_at`,
        [token, untilIso, nowIso, Math.max(0, limit)]
      )
    );
    return rows.map((row) => ({
      owner: String(row.owner),
      repo: String(row.repo),
      prNumber: num(row.pr_number),
      generation: num(row.generation),
      expectedSha: String(row.expected_sha),
      branch: String(row.branch),
      retryMarker: strOrNull(row.retry_marker),
      nextAttemptAtMs: epochOrNull(row.next_attempt_at),
    }));
  }

  async renew(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    leaseMs: number,
    nowMs: number
  ): Promise<boolean> {
    const nowIso = new Date(nowMs).toISOString();
    const untilIso = new Date(nowMs + leaseMs).toISOString();
    const rows = asRows<{ generation: unknown }>(
      await this.sql.unsafe(
        `UPDATE push_confirm
         SET leased_until = $5::timestamptz, updated_at = $6::timestamptz
         WHERE owner = $1 AND repo = $2 AND pr_number = $3
           AND lease_token = $4 AND generation = $7 AND leased_until > $6::timestamptz
         RETURNING generation`,
        [owner, repo, prNumber, token, untilIso, nowIso, generation]
      )
    );
    return rows.length > 0;
  }

  private async withPrLock<T>(
    owner: string,
    repo: string,
    prNumber: number,
    fn: (tx: SqlClient) => Promise<T>
  ): Promise<T> {
    return this.sql.begin(async (tx) => {
      await tx.unsafe(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [pushLockKey(owner, repo, prNumber)]);
      return fn(tx);
    });
  }

  async complete(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    nowMs: number
  ): Promise<PushConfirmCompleteResult> {
    const nowIso = new Date(nowMs).toISOString();
    return this.withPrLock(owner, repo, prNumber, async (tx) => {
      const rows = asRows<{ generation: unknown; lease_token: unknown; leased_until: unknown }>(
        await tx.unsafe(
          `SELECT generation, lease_token, leased_until FROM push_confirm WHERE owner = $1 AND repo = $2 AND pr_number = $3 FOR UPDATE`,
          [owner, repo, prNumber]
        )
      );
      const row = rows[0];
      if (!row || strOrNull(row.lease_token) !== token) return "lost";
      const leasedUntil = epochOrNull(row.leased_until);
      if (leasedUntil == null || leasedUntil <= nowMs) return "lost";
      if (num(row.generation) !== generation) {
        await tx.unsafe(
          `UPDATE push_confirm SET lease_token = NULL, leased_until = NULL, next_attempt_at = $4::timestamptz, updated_at = $4::timestamptz
           WHERE owner = $1 AND repo = $2 AND pr_number = $3`,
          [owner, repo, prNumber, nowIso]
        );
        return "rearmed";
      }
      await tx.unsafe(`DELETE FROM push_confirm WHERE owner = $1 AND repo = $2 AND pr_number = $3`, [
        owner,
        repo,
        prNumber,
      ]);
      await tx.unsafe(
        `DELETE FROM push_confirm_cause WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND admitted_generation = $4`,
        [owner, repo, prNumber, generation]
      );
      return "deleted";
    });
  }

  private decideSchedule(
    retryMarker: string | null,
    nowMs: number,
    kind: "mismatch" | "inconclusive",
    delayMs?: number
  ): { retry: boolean; marker: string; backoffMs: number } {
    const marker = nextPushMarker(parsePushMarker(retryMarker), kind, nowMs);
    if (kind === "mismatch" && marker.mismatchCount >= PUSH_CONFIRM_MAX_ATTEMPTS) {
      return { retry: false, marker: retryMarker ?? "", backoffMs: 0 };
    }
    return {
      retry: true,
      marker: encodePushMarker(marker),
      backoffMs: Math.max(backoffForRetryCount(marker.retryCount), delayMs != null && delayMs > 0 ? delayMs : 0),
    };
  }

  private async schedulePg(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    error: string,
    nowMs: number,
    kind: "mismatch" | "inconclusive",
    delayMs?: number
  ): Promise<PushConfirmFailResult | PushConfirmDeferResult> {
    const nowIso = new Date(nowMs).toISOString();
    return this.withPrLock(owner, repo, prNumber, async (tx) => {
      const rows = asRows<{ generation: unknown; lease_token: unknown; leased_until: unknown; retry_marker: unknown }>(
        await tx.unsafe(
          `SELECT generation, lease_token, leased_until, retry_marker FROM push_confirm WHERE owner = $1 AND repo = $2 AND pr_number = $3 FOR UPDATE`,
          [owner, repo, prNumber]
        )
      );
      const row = rows[0];
      if (!row || strOrNull(row.lease_token) !== token) return "lost";
      const leasedUntil = epochOrNull(row.leased_until);
      if (leasedUntil == null || leasedUntil <= nowMs) return "lost";
      if (num(row.generation) !== generation) {
        await tx.unsafe(
          `UPDATE push_confirm SET lease_token = NULL, leased_until = NULL, next_attempt_at = $4::timestamptz, updated_at = $4::timestamptz
           WHERE owner = $1 AND repo = $2 AND pr_number = $3`,
          [owner, repo, prNumber, nowIso]
        );
        return "rearmed";
      }
      const decision = this.decideSchedule(strOrNull(row.retry_marker), nowMs, kind, delayMs);
      if (decision.retry) {
        const nextIso = new Date(nowMs + decision.backoffMs).toISOString();
        await tx.unsafe(
          `UPDATE push_confirm SET retry_marker = $4, next_attempt_at = $5::timestamptz, lease_token = NULL, leased_until = NULL, last_error = $6, updated_at = $7::timestamptz
           WHERE owner = $1 AND repo = $2 AND pr_number = $3`,
          [owner, repo, prNumber, decision.marker, nextIso, error, nowIso]
        );
        return "retry";
      }
      await tx.unsafe(
        `UPDATE push_confirm SET state = 'exhausted', last_error = $4, lease_token = NULL, leased_until = NULL, updated_at = $5::timestamptz
         WHERE owner = $1 AND repo = $2 AND pr_number = $3`,
        [owner, repo, prNumber, error, nowIso]
      );
      return "exhausted";
    });
  }

  async fail(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    error: string,
    nowMs: number
  ): Promise<PushConfirmFailResult> {
    return this.schedulePg(
      owner,
      repo,
      prNumber,
      token,
      generation,
      error,
      nowMs,
      "mismatch"
    ) as Promise<PushConfirmFailResult>;
  }

  async defer(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    error: string,
    nowMs: number,
    delayMs?: number
  ): Promise<PushConfirmDeferResult> {
    return this.schedulePg(
      owner,
      repo,
      prNumber,
      token,
      generation,
      error,
      nowMs,
      "inconclusive",
      delayMs
    ) as Promise<PushConfirmDeferResult>;
  }

  async block(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    diagnostic: string,
    nowMs: number
  ): Promise<PushConfirmBlockResult> {
    const nowIso = new Date(nowMs).toISOString();
    return this.withPrLock(owner, repo, prNumber, async (tx) => {
      const rows = asRows<{ generation: unknown; lease_token: unknown; leased_until: unknown }>(
        await tx.unsafe(
          `SELECT generation, lease_token, leased_until FROM push_confirm WHERE owner = $1 AND repo = $2 AND pr_number = $3 FOR UPDATE`,
          [owner, repo, prNumber]
        )
      );
      const row = rows[0];
      if (!row || strOrNull(row.lease_token) !== token) return "lost";
      const leasedUntil = epochOrNull(row.leased_until);
      if (leasedUntil == null || leasedUntil <= nowMs) return "lost";
      if (num(row.generation) !== generation) {
        await tx.unsafe(
          `UPDATE push_confirm SET lease_token = NULL, leased_until = NULL, next_attempt_at = $4::timestamptz, updated_at = $4::timestamptz
           WHERE owner = $1 AND repo = $2 AND pr_number = $3`,
          [owner, repo, prNumber, nowIso]
        );
        return "rearmed";
      }
      await tx.unsafe(
        `UPDATE push_confirm SET state = 'exhausted', last_error = $4, lease_token = NULL, leased_until = NULL, updated_at = $5::timestamptz
         WHERE owner = $1 AND repo = $2 AND pr_number = $3`,
        [owner, repo, prNumber, diagnostic, nowIso]
      );
      return "exhausted";
    });
  }

  async listExhausted(limit: number): Promise<PushConfirmExhaustedRow[]> {
    const rows = asRows<{
      owner: unknown;
      repo: unknown;
      pr_number: unknown;
      generation: unknown;
      expected_sha: unknown;
      branch: unknown;
      retry_marker: unknown;
      last_error: unknown;
      updated_at: unknown;
    }>(
      await this.sql.unsafe(
        `SELECT owner, repo, pr_number, generation, expected_sha, branch, retry_marker, last_error, updated_at
         FROM push_confirm WHERE state = 'exhausted' ORDER BY updated_at ASC LIMIT $1`,
        [Math.max(0, limit)]
      )
    );
    return rows.map((row) => ({
      owner: String(row.owner),
      repo: String(row.repo),
      prNumber: num(row.pr_number),
      generation: num(row.generation),
      expectedSha: String(row.expected_sha),
      branch: String(row.branch),
      retryMarker: strOrNull(row.retry_marker),
      lastError: strOrNull(row.last_error),
      updatedAtMs: epochOrNull(row.updated_at) ?? Date.now(),
    }));
  }

  async dismiss(owner: string, repo: string, prNumber: number): Promise<boolean> {
    const deleted = asRows<{ pr_number: unknown; generation: unknown }>(
      await this.sql.unsafe(
        `DELETE FROM push_confirm WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND state = 'exhausted' RETURNING pr_number, generation`,
        [owner, repo, prNumber]
      )
    );
    if (deleted.length === 0) return false;
    const generation = num((deleted[0] as { generation: unknown }).generation);
    await this.sql.unsafe(
      `DELETE FROM push_confirm_cause WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND admitted_generation = $4`,
      [owner, repo, prNumber, generation]
    );
    return true;
  }
}
