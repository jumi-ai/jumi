/**
 * Durable Pi funding-pool credit holds and credit-deferral markers
 * (jumi#1412).
 *
 * A confirmed credit rejection (jumi#1411) records one hold per trusted
 * deployment-configured `fundingPool` in the shared ledger. The hold is the
 * billing identity inside one factory ledger: aliases intentionally sharing
 * a pool share the hold across worker and review jobs, while different pools
 * stay independent even with the same provider and model. Deployments that
 * share one ledger must not reuse a pool ID for different payers or
 * accounts. Pool IDs come only from the deployment profile catalog, never
 * from repository input or secret-derived values.
 *
 * The default schedule (jumi#1413) is six hours for the first confirmed
 * rejection, twelve hours after one confirmed failed recovery, then
 * twenty-four hours after each subsequent confirmed failed recovery (cap),
 * each measured from that rejection. These are policy defaults in code,
 * not provider resets and not repository knobs. Recording another rejection
 * during an active hold is idempotent and never slides its deadline.
 * After expiry the first ordinary eligible job atomically claims the
 * recovery attempt for its pool; the claim carries a distinct fencing
 * token plus the pool generation it was taken from, so a displaced
 * claimant or a request started in an earlier pool generation cannot clear,
 * extend, or advance the current hold. Jobs never migrate the schema; the
 * router's additive `migrate()` creates and extends the table.
 *
 * Rollout compatibility: `held_until` stays NOT NULL and meaningful to
 * pre-#1413 job pods that can run for hours after a rollout. A cleared
 * pool keeps its expired `held_until` in the past and sets
 * `hold_cleared_at` (a later old-image writer that moves
 * `held_until` past that instant supersedes the clear), and a live
 * recovery claim mirrors its deadline into `held_until` while the expired
 * deadline is kept in `pre_recovery_held_until` and restored on release,
 * so old readers skip a claimed pool and old writers refresh a real hold
 * after a clear instead of writing into a NULL.
 */

import { EngineFailedError } from "./engine.ts";
import { payloadGenerationOf } from "./followup_wake_causes.ts";
import { type LivePrDetailValidation, validateLivePrDetailForRetry } from "./github_pr_read.ts";
import { parseInfraMarker } from "./infra.ts";
import { RUNNER_CREDIT_COOLDOWN_DEFAULT_MS } from "./runner_cooldown.ts";

export const PI_POOL_HOLDS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pi_pool_holds (
  pool_id TEXT PRIMARY KEY,
  held_until TIMESTAMPTZ NOT NULL,
  first_rejected_at TIMESTAMPTZ NOT NULL,
  failed_recoveries INTEGER NOT NULL DEFAULT 0,
  generation BIGINT NOT NULL DEFAULT 0,
  recovery_claim_id TEXT,
  recovery_claim_until TIMESTAMPTZ,
  recovery_claimed_at TIMESTAMPTZ,
  recovery_claim_owner TEXT,
  hold_cleared_at TIMESTAMPTZ,
  pre_recovery_held_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE pi_pool_holds ADD COLUMN IF NOT EXISTS failed_recoveries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pi_pool_holds ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 0;
ALTER TABLE pi_pool_holds ADD COLUMN IF NOT EXISTS recovery_claim_id TEXT;
ALTER TABLE pi_pool_holds ADD COLUMN IF NOT EXISTS recovery_claim_until TIMESTAMPTZ;
ALTER TABLE pi_pool_holds ADD COLUMN IF NOT EXISTS recovery_claimed_at TIMESTAMPTZ;
ALTER TABLE pi_pool_holds ADD COLUMN IF NOT EXISTS recovery_claim_owner TEXT;
ALTER TABLE pi_pool_holds ADD COLUMN IF NOT EXISTS hold_cleared_at TIMESTAMPTZ;
ALTER TABLE pi_pool_holds ADD COLUMN IF NOT EXISTS pre_recovery_held_until TIMESTAMPTZ;
UPDATE pi_pool_holds
SET held_until = COALESCE(first_rejected_at, updated_at, NOW()),
    hold_cleared_at = COALESCE(hold_cleared_at, updated_at, NOW())
WHERE held_until IS NULL;
UPDATE pi_pool_holds SET pre_recovery_held_until = held_until
WHERE pre_recovery_held_until IS NULL AND recovery_claim_id IS NOT NULL;
ALTER TABLE pi_pool_holds ALTER COLUMN held_until SET NOT NULL;
`;

/** One `pi_pool_holds` column list: the Postgres store's select list and the ledger schema check both derive from it. */
export const PI_POOL_HOLD_COLUMNS = [
  "pool_id",
  "held_until",
  "first_rejected_at",
  "failed_recoveries",
  "generation",
  "recovery_claim_id",
  "recovery_claim_until",
  "recovery_claimed_at",
  "recovery_claim_owner",
  "hold_cleared_at",
  "pre_recovery_held_until",
  "updated_at",
] as const;

/** Legacy fixed credit cooldown default, reused as the initial pool hold duration. */
export const PI_CREDIT_POOL_HOLD_DEFAULT_MS = RUNNER_CREDIT_COOLDOWN_DEFAULT_MS;

/** Cap for later failed recoveries: twenty-four hours from the failed recovery. */
const PI_CREDIT_RECOVERY_HOLD_CAP_MS = 4 * PI_CREDIT_POOL_HOLD_DEFAULT_MS;

/**
 * One schedule in code (jumi#1413): six hours before any failed recovery,
 * twelve after the first confirmed failed recovery, then the twenty-four
 * hour cap after each subsequent one. Not a provider reset.
 */
export function piCreditHoldMsForFailedRecoveries(failedRecoveries: number): number {
  const n = Number.isFinite(failedRecoveries) ? Math.max(0, Math.trunc(failedRecoveries)) : 0;
  return Math.min(PI_CREDIT_POOL_HOLD_DEFAULT_MS * 2 ** n, PI_CREDIT_RECOVERY_HOLD_CAP_MS);
}

/**
 * Default recovery reservation window when a job runtime does not pass its
 * job lease duration. The claimant's heartbeat extends it while its job
 * lease lives, so this bounds only a claimant that vanishes silently.
 */
export const PI_CREDIT_RECOVERY_CLAIM_DEFAULT_MS = 30 * 60 * 1000;

export const PI_CREDIT_DEFER_PREFIX = "credit-defer:";
export const PI_CREDIT_HANDOFF_RETRY_PREFIX = "credit-handoff-retry:";
/** Every credit wait marker prefix (pool deferral and fresh-checkout retry). */
export const PI_CREDIT_WAIT_PREFIXES = [PI_CREDIT_DEFER_PREFIX, PI_CREDIT_HANDOFF_RETRY_PREFIX] as const;

export interface PiPoolHoldRecord {
  pool: string;
  untilMs: number;
  firstRejectedAtMs: number;
  /** Consecutive confirmed failed recoveries (0 before the first one). */
  failedRecoveries: number;
  /** Fencing generation; advances on every hold create/clear/advance. */
  generation: number;
  recoveryClaimId?: string;
  recoveryClaimUntilMs?: number;
}

/** Full durable pool state, including an expired hold awaiting recovery. */
export interface PiPoolHoldState {
  pool: string;
  /**
   * Authoritative active or expired hold deadline; null when the pool was
   * confirmed recovered (`cleared`). While a recovery claim is live this
   * stays the expired deadline the claim was taken from; the Postgres
   * `held_until` column instead mirrors the claim deadline for old-image
   * readers (see the schema note above).
   */
  heldUntilMs: number | null;
  /** True only for a confirmed-recovered pool with no hold in force. */
  cleared?: boolean;
  firstRejectedAtMs: number;
  failedRecoveries: number;
  generation: number;
  recoveryClaimId?: string;
  recoveryClaimUntilMs?: number;
  recoveryClaimedAtMs?: number;
  recoveryClaimOwner?: string;
}

export interface PiPoolHoldStore {
  /**
   * Record the first rejection of an ordinary attempt, fenced on the pool
   * generation captured when that attempt reached the route. Returns the
   * existing active hold when one already covers the pool; undefined when
   * the captured generation is stale or recovery is already pending, so a
   * rejection from a request started before an outage (or before a
   * confirmed recovery) cannot reopen or advance the pool.
   */
  recordInitialHold(pool: string, nowMs: number, expectedGeneration?: number): Promise<PiPoolHoldRecord | undefined>;
  /** Active hold for one pool (filtered when `nowMs` is given), or undefined when absent. */
  getHold(pool: string, nowMs?: number): Promise<PiPoolHoldRecord | undefined>;
  /** Full pool state regardless of expiry, or undefined when the pool was never held. */
  getPoolState(pool: string): Promise<PiPoolHoldState | undefined>;
  /**
   * Atomically claim the single recovery attempt for an expired hold.
   * Succeeds only when no live claim exists; an expired claim may be taken
   * over by a fresh claimant with a new token.
   */
  claimRecovery(
    pool: string,
    input: { token: string; nowMs: number; untilMs: number; owner?: string }
  ): Promise<{ claimed: boolean; state?: PiPoolHoldState }>;
  /** Extend a live claim. False for a displaced or already-expired claimant. */
  heartbeatRecovery(pool: string, token: string, nowMs: number, untilMs: number): Promise<boolean>;
  /** Release a claim without clearing or advancing the streak (ambiguous outcome). */
  releaseRecovery(pool: string, token: string): Promise<boolean>;
  /** Clear the streak for the live claimant only; displaced results are ignored. */
  settleRecoverySuccess(
    pool: string,
    token: string,
    expectedGeneration: number,
    nowMs: number
  ): Promise<PiPoolHoldState | undefined>;
  /** Advance the streak and hold again for the live claimant only. */
  settleRecoveryFailure(
    pool: string,
    token: string,
    expectedGeneration: number,
    nowMs: number
  ): Promise<PiPoolHoldRecord | undefined>;
}

export function normalizePool(pool: string): string {
  const trimmed = String(pool ?? "").trim();
  if (!trimmed) throw new Error("pi pool hold requires a non-empty funding pool");
  return trimmed;
}

export function toMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export {
  MemoryPiPoolHoldStore,
  PgPiPoolHoldStore,
  piPoolHoldRecordFromState,
  piPoolUnavailableUntil,
} from "./pi_pool_hold_store.ts";

// --- Markers and errors ---

export interface PiCreditDeferMarker {
  kind: "hold" | "fresh-checkout";
  untilMs?: number;
  pool: string;
  carriedMarker?: string;
}

function toBase64Url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value: string): string | undefined {
  try {
    let b64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4;
    if (pad === 2) b64 += "==";
    else if (pad === 3) b64 += "=";
    return Buffer.from(b64, "base64").toString("utf8");
  } catch {
    return undefined;
  }
}

function encodeCarried(carried?: string): string {
  return carried ? toBase64Url(carried) : "-";
}

function decodeCarried(value: string | undefined): string | undefined {
  if (!value || value === "-") return undefined;
  const decoded = fromBase64Url(value);
  return decoded && decoded.trim() !== "" ? decoded : undefined;
}

function encodePool(pool: string): string {
  return encodeURIComponent(pool);
}

function decodePool(raw: string): string | undefined {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded || undefined;
  } catch {
    return undefined;
  }
}

export function encodePiCreditDeferMarker(input: { untilMs: number; pool: string; carriedMarker?: string }): string {
  return `${PI_CREDIT_DEFER_PREFIX}${Math.trunc(input.untilMs)}:${encodePool(input.pool)}:${encodeCarried(input.carriedMarker)}`;
}

export function encodePiCreditHandoffRetryMarker(input: { pool: string; carriedMarker?: string }): string {
  return `${PI_CREDIT_HANDOFF_RETRY_PREFIX}${encodePool(input.pool)}:${encodeCarried(input.carriedMarker)}`;
}

export function isPiCreditDeferMarker(error: string | null | undefined): boolean {
  return Boolean(error?.startsWith(PI_CREDIT_DEFER_PREFIX));
}

export function isPiCreditHandoffRetryMarker(error: string | null | undefined): boolean {
  return Boolean(error?.startsWith(PI_CREDIT_HANDOFF_RETRY_PREFIX));
}

/** Any queued wait marker produced by a Pi credit hold or fresh-checkout retry. */
export function isPiCreditWaitMarker(error: string | null | undefined): boolean {
  return typeof error === "string" && PI_CREDIT_WAIT_PREFIXES.some((prefix) => error.startsWith(prefix));
}

export function parsePiCreditDeferMarker(error: string | null | undefined): PiCreditDeferMarker | undefined {
  if (!error) return undefined;
  if (isPiCreditDeferMarker(error)) {
    const parts = error.slice(PI_CREDIT_DEFER_PREFIX.length).split(":");
    if (parts.length !== 3) return undefined;
    const [untilRaw, poolRaw, carriedRaw] = parts as [string, string, string];
    const untilMs = Number(untilRaw);
    if (!Number.isFinite(untilMs) || untilMs < 0) return undefined;
    const pool = decodePool(poolRaw ?? "");
    if (!pool) return undefined;
    const carriedMarker = decodeCarried(carriedRaw);
    return {
      kind: "hold",
      untilMs: Math.trunc(untilMs),
      pool,
      ...(carriedMarker ? { carriedMarker } : {}),
    };
  }
  if (isPiCreditHandoffRetryMarker(error)) {
    const parts = error.slice(PI_CREDIT_HANDOFF_RETRY_PREFIX.length).split(":");
    if (parts.length !== 2) return undefined;
    const [poolRaw, carriedRaw] = parts as [string, string];
    const pool = decodePool(poolRaw ?? "");
    if (!pool) return undefined;
    const carriedMarker = decodeCarried(carriedRaw);
    return { kind: "fresh-checkout", pool, ...(carriedMarker ? { carriedMarker } : {}) };
  }
  return undefined;
}

/** The previous quota/infra retry marker carried across a credit wait, when any. */
export function carriedPiRetryMarker(prevError: string | null | undefined): string | undefined {
  if (!prevError) return undefined;
  if (isPiCreditWaitMarker(prevError)) return parsePiCreditDeferMarker(prevError)?.carriedMarker;
  return prevError;
}

/** Unwrap a credit wait marker so existing quota/infra retry budgets continue. */
export function effectivePiRetryError(prevError: string | null | undefined): string | null | undefined {
  if (!prevError) return prevError;
  return carriedPiRetryMarker(prevError);
}

/**
 * Parse the shared infra ladder marker after unwrapping any credit wait
 * marker, so a credit hold deferring a due infra-retry lease cannot hide
 * the carried marker from due-retry gates (jumi#1445). Undefined when the
 * effective previous error carries no infra marker.
 */
export function parseEffectiveInfraMarker(
  prevError: string | null | undefined
): { count: number; firstFailAt: number } | undefined {
  return parseInfraMarker(effectivePiRetryError(prevError));
}

/** True when the effective previous error carries an infra ladder marker. */
export function isDueInfraRetryMarker(prevError: string | null | undefined): boolean {
  return parseEffectiveInfraMarker(prevError) !== undefined;
}

/**
 * Fresh-detail validation for a due infra-retry lease, shared by the three
 * GitHub pre-model PR reads (jumi#1445): undefined when the effective
 * previous error carries no infra marker, otherwise the live-detail
 * validation. PR-read deferral markers survive lease reclaim in the job
 * store, so a reclaimed row repeats this check with fresh detail instead
 * of falling through to the ordinary admission/skip paths.
 */
export function dueGithubPrReadRetryValidation(
  prevError: string | null | undefined,
  pr: unknown,
  storedHeadSha: string,
  prNumber?: number | undefined
): LivePrDetailValidation | undefined {
  if (!isDueInfraRetryMarker(prevError)) return undefined;
  return validateLivePrDetailForRetry(pr, storedHeadSha, prNumber);
}

export function describePiCreditDeferWait(marker: string | null | undefined, nowMs = Date.now()): string {
  const parsed = parsePiCreditDeferMarker(marker);
  if (!parsed) return "waiting on a funding pool credit hold";
  if (parsed.kind === "fresh-checkout") {
    return `retrying on a fresh checkout after credit exhaustion on funding pool ${parsed.pool}`;
  }
  const until = parsed.untilMs ?? nowMs;
  if (until > nowMs) {
    return `deferred on a credit hold for funding pool ${parsed.pool} (next eligible at ${new Date(until).toISOString()})`;
  }
  return `deferred on a credit hold for funding pool ${parsed.pool} (next eligible was ${new Date(until).toISOString()})`;
}

export type PiCreditDeferKind = "hold" | "fresh-checkout";

/** Job-level request to defer the same row without a role gate or result save. */
export class PiCreditDeferError extends Error {
  readonly kind: PiCreditDeferKind;
  readonly untilMs?: number;
  readonly pool: string;
  readonly pools: readonly string[];
  readonly marker: string;
  readonly attempted: boolean;
  readonly piAttempt?: import("./pi_attempt.ts").PiAttemptStamp;
  readonly generation?: number;

  constructor(input: {
    kind: PiCreditDeferKind;
    untilMs?: number;
    pool: string;
    pools?: readonly string[];
    marker: string;
    attempted?: boolean;
    piAttempt?: import("./pi_attempt.ts").PiAttemptStamp;
    generation?: number;
  }) {
    super(
      input.kind === "fresh-checkout"
        ? `pi credit fresh-checkout retry: funding pool ${input.pool}`
        : `pi credit hold defer: funding pool ${input.pool}`
    );
    this.name = "PiCreditDeferError";
    this.kind = input.kind;
    if (input.untilMs !== undefined) this.untilMs = input.untilMs;
    this.pool = input.pool;
    this.pools = input.pools ? [...input.pools] : [input.pool];
    this.marker = input.marker;
    this.attempted = input.attempted === true;
    if (input.piAttempt) this.piAttempt = input.piAttempt;
    if (input.generation !== undefined) this.generation = input.generation;
  }
}

export function isPiCreditDeferError(err: unknown): err is PiCreditDeferError {
  return err instanceof PiCreditDeferError || (err as { name?: unknown } | null)?.name === "PiCreditDeferError";
}

/** Fence failed: stale ownership/generation/cancelled; do not write. */
export class PiCreditFenceError extends Error {
  readonly status: "stale" | "cancelled";
  constructor(status: "stale" | "cancelled") {
    super(`pi credit fence ${status}`);
    this.name = "PiCreditFenceError";
    this.status = status;
  }
}

export function isPiCreditFenceError(err: unknown): err is PiCreditFenceError {
  return err instanceof PiCreditFenceError || (err as { name?: unknown } | null)?.name === "PiCreditFenceError";
}

/** Ledger failure on a hold lookup/write: existing bounded infra recovery, never fail-open inference. */
export class PiPoolHoldLedgerError extends EngineFailedError {
  constructor(message: string) {
    super(message, true);
    this.name = "PiPoolHoldLedgerError";
  }
}

export function isPiPoolHoldLedgerError(err: unknown): boolean {
  return err instanceof PiPoolHoldLedgerError || (err as { name?: unknown } | null)?.name === "PiPoolHoldLedgerError";
}

export interface PiCreditFence {
  jobId: number;
  leasedBy: string;
  generation: number;
}

export type PiCreditFenceStatus = "ok" | "stale" | "cancelled";

/** Fence a hold write or deferral against current ownership, generation, cancellation, and result. */
export async function inspectPiCreditFence(
  ledger: { get(id: number): Promise<unknown> } | undefined,
  fence: PiCreditFence | undefined
): Promise<PiCreditFenceStatus> {
  if (!ledger || !fence) return "ok";
  let row: Record<string, unknown> | undefined;
  try {
    row = (await ledger.get(fence.jobId)) as Record<string, unknown> | undefined;
  } catch {
    throw new PiPoolHoldLedgerError(`pi credit fence read failed for job ${fence.jobId}`);
  }
  if (!row) return "stale";
  if (row.cancelRequested === true || row.state === "cancelled") return "cancelled";
  if (row.state !== "leased" || row.leasedBy !== fence.leasedBy) return "stale";
  if (payloadGenerationOf(row.payload) !== fence.generation) return "stale";
  if (row.resultMarkdown || row.resultReason) return "stale";
  return "ok";
}
