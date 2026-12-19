/**
 * Ledger stores for Pi funding-pool credit holds (jumi#1412, recovery
 * fencing jumi#1413).
 *
 * Split from `pi_pool_hold.ts` for the file-size ratchet. The memory and
 * Postgres stores share one contract: idempotent holds while active,
 * generation-fenced initial records, and single-claimant recovery claims
 * whose heartbeat, release, success, and failure settlements all match on
 * the claim token (and generation where the pool state moves).
 */

import {
  normalizeHoldMs,
  normalizePool,
  type PiPoolHoldRecord,
  type PiPoolHoldState,
  type PiPoolHoldStore,
  piCreditHoldMsForFailedRecoveries,
  toMs,
} from "./pi_pool_hold.ts";
import { type SqlClient, wrapSqlError } from "./sql_client.ts";

function copyState(state: PiPoolHoldState): PiPoolHoldState {
  const out: PiPoolHoldState = {
    pool: state.pool,
    heldUntilMs: state.heldUntilMs,
    firstRejectedAtMs: state.firstRejectedAtMs,
    failedRecoveries: state.failedRecoveries,
    generation: state.generation,
  };
  if (state.cleared !== undefined) out.cleared = state.cleared;
  if (state.recoveryClaimId !== undefined) out.recoveryClaimId = state.recoveryClaimId;
  if (state.recoveryClaimUntilMs !== undefined) out.recoveryClaimUntilMs = state.recoveryClaimUntilMs;
  if (state.recoveryClaimedAtMs !== undefined) out.recoveryClaimedAtMs = state.recoveryClaimedAtMs;
  if (state.recoveryClaimOwner !== undefined) out.recoveryClaimOwner = state.recoveryClaimOwner;
  return out;
}

function clearClaimFields(state: PiPoolHoldState): void {
  delete state.recoveryClaimId;
  delete state.recoveryClaimUntilMs;
  delete state.recoveryClaimedAtMs;
  delete state.recoveryClaimOwner;
}

/**
 * The one state→record mapping every reader shares: the pool-hold stores
 * and the credit-hold job flow both project durable pool state onto the
 * legacy record shape through here, so a new record field is added once.
 */
export function piPoolHoldRecordFromState(state: PiPoolHoldState, untilMs?: number): PiPoolHoldRecord {
  const record: PiPoolHoldRecord = {
    pool: state.pool,
    untilMs: untilMs ?? state.heldUntilMs ?? 0,
    firstRejectedAtMs: state.firstRejectedAtMs,
    failedRecoveries: state.failedRecoveries,
    generation: state.generation,
  };
  if (state.recoveryClaimId !== undefined) record.recoveryClaimId = state.recoveryClaimId;
  if (state.recoveryClaimUntilMs !== undefined) record.recoveryClaimUntilMs = state.recoveryClaimUntilMs;
  return record;
}

function isActiveHold(state: PiPoolHoldState | undefined, nowMs: number): boolean {
  return state !== undefined && state.heldUntilMs !== null && state.heldUntilMs > nowMs;
}

function hasLiveClaim(state: PiPoolHoldState | undefined, nowMs: number): boolean {
  return (
    state?.recoveryClaimId !== undefined &&
    state.recoveryClaimUntilMs !== undefined &&
    state.recoveryClaimUntilMs > nowMs
  );
}

/**
 * The one pool-availability rule every reader shares: the deadline at
 * which a pool next becomes available, when it is unavailable at `nowMs`.
 * A live recovery claim owns the pool, so its deadline governs (in every
 * reachable state the hold it was claimed from has already expired);
 * otherwise an active hold deadline governs. Cleared, absent, and expired
 * pools are available.
 */
export function piPoolUnavailableUntil(state: PiPoolHoldState | undefined, nowMs: number): number | undefined {
  if (!state) return undefined;
  if (hasLiveClaim(state, nowMs)) return state.recoveryClaimUntilMs;
  return state.heldUntilMs !== null && state.heldUntilMs > nowMs ? state.heldUntilMs : undefined;
}

/**
 * Deadline a legacy `recordHold`/`getHold` caller must respect: the one
 * shared availability rule (`piPoolUnavailableUntil`), falling back to
 * the raw hold deadline so an expired hold still reports its past
 * deadline to callers that filter on `> nowMs` themselves.
 */
function effectiveRecordUntilMs(state: PiPoolHoldState, nowMs: number): number {
  return piPoolUnavailableUntil(state, nowMs) ?? state.heldUntilMs ?? 0;
}

export class MemoryPiPoolHoldStore implements PiPoolHoldStore {
  private readonly holds = new Map<string, PiPoolHoldState>();
  private chain = Promise.resolve();

  private locked<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  recordHold(pool: string, nowMs: number, holdMs?: number): Promise<PiPoolHoldRecord> {
    const key = normalizePool(pool);
    return this.locked(() => {
      const existing = this.holds.get(key);
      // A live recovery claim owns the pool: idempotent at its deadline
      // (mirroring the Postgres `held_until` projection old pods read),
      // never a fresh hold that would erase the claim.
      if (hasLiveClaim(existing, nowMs))
        return piPoolHoldRecordFromState(existing!, effectiveRecordUntilMs(existing!, nowMs));
      if (isActiveHold(existing, nowMs)) return piPoolHoldRecordFromState(existing!);
      const next: PiPoolHoldState = {
        pool: key,
        heldUntilMs: nowMs + normalizeHoldMs(holdMs),
        firstRejectedAtMs: nowMs,
        // An expired hold keeps its failed-recovery streak; a cleared or
        // new pool starts a fresh outage at zero.
        failedRecoveries: existing?.heldUntilMs != null ? existing.failedRecoveries : 0,
        generation: (existing?.generation ?? 0) + 1,
      };
      this.holds.set(key, next);
      return piPoolHoldRecordFromState(next);
    });
  }

  recordInitialHold(pool: string, nowMs: number, expectedGeneration?: number): Promise<PiPoolHoldRecord | undefined> {
    const key = normalizePool(pool);
    return this.locked(() => {
      const existing = this.holds.get(key);
      if (isActiveHold(existing, nowMs)) return piPoolHoldRecordFromState(existing!);
      // Expired but not yet recovered: only a recovery claimant may move
      // the pool from here, never an ordinary first-outage report.
      if (existing?.heldUntilMs != null) return undefined;
      if (existing && expectedGeneration !== undefined && existing.generation !== expectedGeneration) return undefined;
      const next: PiPoolHoldState = {
        pool: key,
        heldUntilMs: nowMs + piCreditHoldMsForFailedRecoveries(0),
        firstRejectedAtMs: nowMs,
        failedRecoveries: 0,
        generation: (existing?.generation ?? 0) + 1,
      };
      this.holds.set(key, next);
      return piPoolHoldRecordFromState(next);
    });
  }

  async getHold(pool: string, nowMs?: number): Promise<PiPoolHoldRecord | undefined> {
    const existing = this.holds.get(normalizePool(pool));
    if (!existing || existing.heldUntilMs === null) return undefined;
    if (nowMs !== undefined) {
      const untilMs = effectiveRecordUntilMs(existing, nowMs);
      return untilMs > nowMs ? piPoolHoldRecordFromState(existing, untilMs) : undefined;
    }
    return piPoolHoldRecordFromState(existing);
  }

  async getPoolState(pool: string): Promise<PiPoolHoldState | undefined> {
    const existing = this.holds.get(normalizePool(pool));
    return existing ? copyState(existing) : undefined;
  }

  claimRecovery(
    pool: string,
    input: { token: string; nowMs: number; untilMs: number; owner?: string }
  ): Promise<{ claimed: boolean; state?: PiPoolHoldState }> {
    const key = normalizePool(pool);
    const token = String(input.token ?? "").trim();
    if (!token) throw new Error("pi pool recovery claim requires a fencing token");
    return this.locked(() => {
      const existing = this.holds.get(key);
      if (
        !existing ||
        existing.heldUntilMs === null ||
        existing.heldUntilMs > input.nowMs ||
        hasLiveClaim(existing, input.nowMs)
      ) {
        return { claimed: false, ...(existing ? { state: copyState(existing) } : {}) };
      }
      existing.recoveryClaimId = token;
      existing.recoveryClaimUntilMs = input.untilMs;
      existing.recoveryClaimedAtMs = input.nowMs;
      if (input.owner) existing.recoveryClaimOwner = input.owner;
      else delete existing.recoveryClaimOwner;
      return { claimed: true, state: copyState(existing) };
    });
  }

  heartbeatRecovery(pool: string, token: string, nowMs: number, untilMs: number): Promise<boolean> {
    const key = normalizePool(pool);
    return this.locked(() => {
      const existing = this.holds.get(key);
      if (!existing || existing.recoveryClaimId !== token || !hasLiveClaim(existing, nowMs)) return false;
      existing.recoveryClaimUntilMs = untilMs;
      return true;
    });
  }

  releaseRecovery(pool: string, token: string): Promise<boolean> {
    const key = normalizePool(pool);
    return this.locked(() => {
      const existing = this.holds.get(key);
      if (!existing || existing.recoveryClaimId !== token) return false;
      clearClaimFields(existing);
      return true;
    });
  }

  settleRecoverySuccess(
    pool: string,
    token: string,
    expectedGeneration: number,
    nowMs: number
  ): Promise<PiPoolHoldState | undefined> {
    const key = normalizePool(pool);
    return this.locked(() => {
      const existing = this.holds.get(key);
      if (
        !existing ||
        existing.recoveryClaimId !== token ||
        existing.generation !== expectedGeneration ||
        !hasLiveClaim(existing, nowMs)
      ) {
        return undefined;
      }
      existing.heldUntilMs = null;
      existing.cleared = true;
      existing.failedRecoveries = 0;
      existing.generation += 1;
      clearClaimFields(existing);
      return copyState(existing);
    });
  }

  settleRecoveryFailure(
    pool: string,
    token: string,
    expectedGeneration: number,
    nowMs: number
  ): Promise<PiPoolHoldRecord | undefined> {
    const key = normalizePool(pool);
    return this.locked(() => {
      const existing = this.holds.get(key);
      if (
        !existing ||
        existing.recoveryClaimId !== token ||
        existing.generation !== expectedGeneration ||
        !hasLiveClaim(existing, nowMs)
      ) {
        return undefined;
      }
      existing.failedRecoveries += 1;
      delete existing.cleared;
      existing.heldUntilMs = nowMs + piCreditHoldMsForFailedRecoveries(existing.failedRecoveries);
      existing.firstRejectedAtMs = nowMs;
      existing.generation += 1;
      clearClaimFields(existing);
      return piPoolHoldRecordFromState(existing);
    });
  }
}

function asRows<T>(result: unknown): T[] {
  return Array.isArray(result) ? (result as T[]) : [];
}

const POOL_HOLD_COLUMNS =
  "pool_id, held_until, first_rejected_at, failed_recoveries, generation, recovery_claim_id, recovery_claim_until, recovery_claimed_at, recovery_claim_owner, hold_cleared_at, pre_recovery_held_until";

interface PgPoolHoldRow {
  pool_id: unknown;
  held_until: unknown;
  first_rejected_at: unknown;
  failed_recoveries: unknown;
  generation: unknown;
  recovery_claim_id: unknown;
  recovery_claim_until: unknown;
  recovery_claimed_at: unknown;
  recovery_claim_owner: unknown;
  hold_cleared_at: unknown;
  pre_recovery_held_until: unknown;
}

function pgRowToState(row: PgPoolHoldRow): PiPoolHoldState {
  const storedHeldMs = row.held_until == null ? null : toMs(row.held_until);
  const claimUntilMs = row.recovery_claim_until != null ? toMs(row.recovery_claim_until) : undefined;
  const preRecoveryMs = row.pre_recovery_held_until != null ? toMs(row.pre_recovery_held_until) : undefined;
  const clearedAtMs = row.hold_cleared_at != null ? toMs(row.hold_cleared_at) : undefined;
  const hasClaim = typeof row.recovery_claim_id === "string" && row.recovery_claim_id !== "";
  // The stored `held_until` is the old-image-visible projection: the claim
  // deadline while a claim is live, the expired deadline once cleared. The
  // authoritative deadline for new readers is `pre_recovery_held_until`
  // during a claim and null once effectively cleared. A clear is only
  // effective while `hold_cleared_at` has not been overtaken by a later
  // `held_until`: an old-image `recordHold` after the clear moves
  // `held_until` into the future past `hold_cleared_at`, which supersedes
  // the clear. Likewise an old-image write after a claim lapsed moves
  // `held_until` off the (mirrored) claim deadline; that stored deadline
  // then governs until it expires.
  let heldUntilMs: number | null;
  let cleared = false;
  if (hasClaim && storedHeldMs !== null && claimUntilMs !== undefined && storedHeldMs === claimUntilMs) {
    heldUntilMs = preRecoveryMs ?? storedHeldMs;
  } else if (hasClaim) {
    heldUntilMs = storedHeldMs;
  } else if (storedHeldMs === null || (clearedAtMs !== undefined && clearedAtMs >= storedHeldMs)) {
    heldUntilMs = null;
    cleared = true;
  } else {
    heldUntilMs = storedHeldMs;
  }
  const state: PiPoolHoldState = {
    pool: String(row.pool_id),
    heldUntilMs,
    firstRejectedAtMs: toMs(row.first_rejected_at),
    failedRecoveries: Number(row.failed_recoveries) || 0,
    generation: Number(row.generation) || 0,
  };
  if (cleared) state.cleared = true;
  if (typeof row.recovery_claim_id === "string" && row.recovery_claim_id !== "") {
    state.recoveryClaimId = row.recovery_claim_id;
  }
  if (row.recovery_claim_until != null) state.recoveryClaimUntilMs = toMs(row.recovery_claim_until);
  if (row.recovery_claimed_at != null) state.recoveryClaimedAtMs = toMs(row.recovery_claimed_at);
  if (typeof row.recovery_claim_owner === "string" && row.recovery_claim_owner !== "") {
    state.recoveryClaimOwner = row.recovery_claim_owner;
  }
  return state;
}

export class PgPiPoolHoldStore implements PiPoolHoldStore {
  constructor(private readonly sql: SqlClient) {}

  private async readStateRow(key: string): Promise<PiPoolHoldState | undefined> {
    const rows = asRows<PgPoolHoldRow>(
      await this.sql.unsafe(`SELECT ${POOL_HOLD_COLUMNS} FROM pi_pool_holds WHERE pool_id = $1`, [key])
    );
    const row = rows[0];
    return row ? pgRowToState(row) : undefined;
  }

  async recordHold(pool: string, nowMs: number, holdMs?: number): Promise<PiPoolHoldRecord> {
    const key = normalizePool(pool);
    const nowIso = new Date(nowMs).toISOString();
    const untilIso = new Date(nowMs + normalizeHoldMs(holdMs)).toISOString();
    try {
      const rows = asRows<PgPoolHoldRow>(
        await this.sql.unsafe(
          `INSERT INTO pi_pool_holds (pool_id, held_until, first_rejected_at, failed_recoveries, generation, hold_cleared_at, pre_recovery_held_until, updated_at)
           VALUES ($1, $2::timestamptz, $3::timestamptz, 0, 1, NULL, NULL, $3::timestamptz)
           ON CONFLICT (pool_id) DO UPDATE
           SET held_until = CASE
                 WHEN pi_pool_holds.held_until > $3::timestamptz THEN pi_pool_holds.held_until
                 ELSE EXCLUDED.held_until
               END,
               first_rejected_at = CASE
                 WHEN pi_pool_holds.held_until > $3::timestamptz THEN pi_pool_holds.first_rejected_at
                 ELSE EXCLUDED.first_rejected_at
               END,
               failed_recoveries = CASE
                 WHEN pi_pool_holds.held_until > $3::timestamptz THEN pi_pool_holds.failed_recoveries
                 WHEN pi_pool_holds.hold_cleared_at IS NOT NULL AND pi_pool_holds.hold_cleared_at >= pi_pool_holds.held_until THEN 0
                 ELSE pi_pool_holds.failed_recoveries
               END,
               generation = CASE
                 WHEN pi_pool_holds.held_until > $3::timestamptz THEN pi_pool_holds.generation
                 ELSE pi_pool_holds.generation + 1
               END,
               recovery_claim_id = CASE
                 WHEN pi_pool_holds.held_until > $3::timestamptz THEN pi_pool_holds.recovery_claim_id
                 ELSE NULL
               END,
               recovery_claim_until = CASE
                 WHEN pi_pool_holds.held_until > $3::timestamptz THEN pi_pool_holds.recovery_claim_until
                 ELSE NULL
               END,
               recovery_claimed_at = CASE
                 WHEN pi_pool_holds.held_until > $3::timestamptz THEN pi_pool_holds.recovery_claimed_at
                 ELSE NULL
               END,
               recovery_claim_owner = CASE
                 WHEN pi_pool_holds.held_until > $3::timestamptz THEN pi_pool_holds.recovery_claim_owner
                 ELSE NULL
               END,
               hold_cleared_at = CASE
                 WHEN pi_pool_holds.held_until > $3::timestamptz THEN pi_pool_holds.hold_cleared_at
                 ELSE NULL
               END,
               pre_recovery_held_until = CASE
                 WHEN pi_pool_holds.held_until > $3::timestamptz THEN pi_pool_holds.pre_recovery_held_until
                 ELSE NULL
               END,
               updated_at = CASE
                 WHEN pi_pool_holds.held_until > $3::timestamptz THEN pi_pool_holds.updated_at
                 ELSE EXCLUDED.updated_at
               END
           RETURNING ${POOL_HOLD_COLUMNS}`,
          [key, untilIso, nowIso]
        )
      );
      const row = rows[0];
      if (!row) throw new Error("pi pool hold write returned no row");
      const state = pgRowToState(row);
      return piPoolHoldRecordFromState(state, effectiveRecordUntilMs(state, nowMs));
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async recordInitialHold(
    pool: string,
    nowMs: number,
    expectedGeneration?: number
  ): Promise<PiPoolHoldRecord | undefined> {
    const key = normalizePool(pool);
    const nowIso = new Date(nowMs).toISOString();
    const untilIso = new Date(nowMs + piCreditHoldMsForFailedRecoveries(0)).toISOString();
    try {
      const rows = asRows<PgPoolHoldRow>(
        await this.sql.unsafe(
          `INSERT INTO pi_pool_holds (pool_id, held_until, first_rejected_at, failed_recoveries, generation, hold_cleared_at, pre_recovery_held_until, updated_at)
           VALUES ($1, $2::timestamptz, $3::timestamptz, 0, 1, NULL, NULL, $3::timestamptz)
           ON CONFLICT (pool_id) DO UPDATE
           SET held_until = EXCLUDED.held_until,
               first_rejected_at = EXCLUDED.first_rejected_at,
               failed_recoveries = 0,
               generation = pi_pool_holds.generation + 1,
               recovery_claim_id = NULL,
               recovery_claim_until = NULL,
               recovery_claimed_at = NULL,
               recovery_claim_owner = NULL,
               hold_cleared_at = NULL,
               pre_recovery_held_until = NULL,
               updated_at = EXCLUDED.updated_at
           WHERE pi_pool_holds.hold_cleared_at IS NOT NULL
             AND pi_pool_holds.hold_cleared_at >= pi_pool_holds.held_until
             AND ($4::bigint IS NULL OR pi_pool_holds.generation = $4::bigint)
           RETURNING ${POOL_HOLD_COLUMNS}`,
          [key, untilIso, nowIso, expectedGeneration === undefined ? null : Math.trunc(expectedGeneration)]
        )
      );
      const row = rows[0];
      if (row) return piPoolHoldRecordFromState(pgRowToState(row));
      const current = await this.readStateRow(key);
      if (current && isActiveHold(current, nowMs)) return piPoolHoldRecordFromState(current);
      return undefined;
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async getHold(pool: string, nowMs?: number): Promise<PiPoolHoldRecord | undefined> {
    const key = normalizePool(pool);
    try {
      const state = await this.readStateRow(key);
      if (!state || state.heldUntilMs === null) return undefined;
      if (nowMs !== undefined) {
        const untilMs = effectiveRecordUntilMs(state, nowMs);
        return untilMs > nowMs ? piPoolHoldRecordFromState(state, untilMs) : undefined;
      }
      return piPoolHoldRecordFromState(state);
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async getPoolState(pool: string): Promise<PiPoolHoldState | undefined> {
    const key = normalizePool(pool);
    try {
      return await this.readStateRow(key);
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async claimRecovery(
    pool: string,
    input: { token: string; nowMs: number; untilMs: number; owner?: string }
  ): Promise<{ claimed: boolean; state?: PiPoolHoldState }> {
    const key = normalizePool(pool);
    const token = String(input.token ?? "").trim();
    if (!token) throw new Error("pi pool recovery claim requires a fencing token");
    const nowIso = new Date(input.nowMs).toISOString();
    try {
      const rows = asRows<PgPoolHoldRow>(
        await this.sql.unsafe(
          `UPDATE pi_pool_holds
           SET recovery_claim_id = $2,
               recovery_claim_until = $3::timestamptz,
               recovery_claimed_at = $4::timestamptz,
               recovery_claim_owner = $5,
               held_until = $3::timestamptz,
               pre_recovery_held_until = COALESCE(pre_recovery_held_until, held_until),
               hold_cleared_at = NULL,
               updated_at = $4::timestamptz
           WHERE pool_id = $1
             AND NOT (hold_cleared_at IS NOT NULL AND hold_cleared_at >= held_until)
             AND held_until <= $4::timestamptz
             AND (recovery_claim_id IS NULL OR recovery_claim_until IS NULL OR recovery_claim_until <= $4::timestamptz)
           RETURNING ${POOL_HOLD_COLUMNS}`,
          [key, token, new Date(input.untilMs).toISOString(), nowIso, input.owner ?? null]
        )
      );
      const row = rows[0];
      if (row) return { claimed: true, state: pgRowToState(row) };
      const current = await this.readStateRow(key);
      return { claimed: false, ...(current ? { state: current } : {}) };
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async heartbeatRecovery(pool: string, token: string, nowMs: number, untilMs: number): Promise<boolean> {
    const key = normalizePool(pool);
    try {
      const rows = asRows<{ pool_id: unknown }>(
        await this.sql.unsafe(
          `UPDATE pi_pool_holds SET recovery_claim_until = $4::timestamptz, held_until = $4::timestamptz, updated_at = $3::timestamptz
           WHERE pool_id = $1 AND recovery_claim_id = $2 AND recovery_claim_until > $3::timestamptz
           RETURNING pool_id`,
          [key, token, new Date(nowMs).toISOString(), new Date(untilMs).toISOString()]
        )
      );
      return rows.length > 0;
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async releaseRecovery(pool: string, token: string): Promise<boolean> {
    const key = normalizePool(pool);
    try {
      const rows = asRows<{ pool_id: unknown }>(
        await this.sql.unsafe(
          `UPDATE pi_pool_holds
           SET held_until = CASE
                 WHEN recovery_claim_until IS NOT NULL AND held_until = recovery_claim_until
                 THEN COALESCE(pre_recovery_held_until, recovery_claimed_at, held_until)
                 ELSE held_until
               END,
               pre_recovery_held_until = NULL,
               recovery_claim_id = NULL, recovery_claim_until = NULL,
               recovery_claimed_at = NULL, recovery_claim_owner = NULL, updated_at = NOW()
           WHERE pool_id = $1 AND recovery_claim_id = $2
           RETURNING pool_id`,
          [key, token]
        )
      );
      return rows.length > 0;
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async settleRecoverySuccess(
    pool: string,
    token: string,
    expectedGeneration: number,
    nowMs: number
  ): Promise<PiPoolHoldState | undefined> {
    const key = normalizePool(pool);
    try {
      const rows = asRows<PgPoolHoldRow>(
        await this.sql.unsafe(
          `UPDATE pi_pool_holds
           SET held_until = COALESCE(pre_recovery_held_until, recovery_claimed_at, held_until),
               hold_cleared_at = $4::timestamptz,
               pre_recovery_held_until = NULL,
               failed_recoveries = 0, generation = generation + 1,
               recovery_claim_id = NULL, recovery_claim_until = NULL,
               recovery_claimed_at = NULL, recovery_claim_owner = NULL,
               updated_at = $4::timestamptz
           WHERE pool_id = $1 AND recovery_claim_id = $2 AND generation = $3::bigint
             AND recovery_claim_until > $4::timestamptz
           RETURNING ${POOL_HOLD_COLUMNS}`,
          [key, token, Math.trunc(expectedGeneration), new Date(nowMs).toISOString()]
        )
      );
      const row = rows[0];
      return row ? pgRowToState(row) : undefined;
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async settleRecoveryFailure(
    pool: string,
    token: string,
    expectedGeneration: number,
    nowMs: number
  ): Promise<PiPoolHoldRecord | undefined> {
    const key = normalizePool(pool);
    try {
      // One schedule lives in `piCreditHoldMsForFailedRecoveries`: fence-read
      // the streak under the token/generation/live-claim guard, compute the
      // next hold here, and let the UPDATE's guard (including the streak it
      // was computed from) reject any takeover or change since the read.
      // Only this claim's token holder can advance the streak, so a valid
      // read cannot go stale while the guard still matches.
      const current = await this.readStateRow(key);
      if (
        !current ||
        current.recoveryClaimId !== token ||
        current.generation !== Math.trunc(expectedGeneration) ||
        !hasLiveClaim(current, nowMs)
      ) {
        return undefined;
      }
      const nowIso = new Date(nowMs).toISOString();
      const untilIso = new Date(nowMs + piCreditHoldMsForFailedRecoveries(current.failedRecoveries + 1)).toISOString();
      const rows = asRows<PgPoolHoldRow>(
        await this.sql.unsafe(
          `UPDATE pi_pool_holds
           SET held_until = $5::timestamptz,
               first_rejected_at = $4::timestamptz,
               hold_cleared_at = NULL,
               pre_recovery_held_until = NULL,
               failed_recoveries = $6 + 1,
               generation = generation + 1,
               recovery_claim_id = NULL, recovery_claim_until = NULL,
               recovery_claimed_at = NULL, recovery_claim_owner = NULL,
               updated_at = $4::timestamptz
           WHERE pool_id = $1 AND recovery_claim_id = $2 AND generation = $3::bigint
             AND failed_recoveries = $6
             AND recovery_claim_until > $4::timestamptz
           RETURNING ${POOL_HOLD_COLUMNS}`,
          [key, token, Math.trunc(expectedGeneration), nowIso, untilIso, current.failedRecoveries]
        )
      );
      const row = rows[0];
      return row ? piPoolHoldRecordFromState(pgRowToState(row)) : undefined;
    } catch (err) {
      wrapSqlError(err);
    }
  }
}
