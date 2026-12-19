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
 * The default hold is the legacy fixed six-hour credit cooldown, not a
 * provider reset. Recording another rejection during an active hold is
 * idempotent and never slides its deadline. Jobs never migrate the schema;
 * the router's additive `migrate()` creates the table.
 */

import { EngineFailedError } from "./engine.ts";
import { payloadGenerationOf } from "./followup_wake_causes.ts";
import { RUNNER_CREDIT_COOLDOWN_DEFAULT_MS } from "./runner_cooldown.ts";
import { type SqlClient, wrapSqlError } from "./sql_client.ts";

export const PI_POOL_HOLDS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pi_pool_holds (
  pool_id TEXT PRIMARY KEY,
  held_until TIMESTAMPTZ NOT NULL,
  first_rejected_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

/** Legacy fixed credit cooldown default, reused as the pool hold duration. */
export const PI_CREDIT_POOL_HOLD_DEFAULT_MS = RUNNER_CREDIT_COOLDOWN_DEFAULT_MS;

export const PI_CREDIT_DEFER_PREFIX = "credit-defer:";
export const PI_CREDIT_HANDOFF_RETRY_PREFIX = "credit-handoff-retry:";
/** Every credit wait marker prefix (pool deferral and fresh-checkout retry). */
export const PI_CREDIT_WAIT_PREFIXES = [PI_CREDIT_DEFER_PREFIX, PI_CREDIT_HANDOFF_RETRY_PREFIX] as const;

export interface PiPoolHoldRecord {
  pool: string;
  untilMs: number;
  firstRejectedAtMs: number;
}

export interface PiPoolHoldStore {
  /** Record one confirmed rejection. Idempotent while active; never slides the deadline. */
  recordHold(pool: string, nowMs: number, holdMs?: number): Promise<PiPoolHoldRecord>;
  /** Active hold for one pool (filtered when `nowMs` is given), or undefined when absent. */
  getHold(pool: string, nowMs?: number): Promise<PiPoolHoldRecord | undefined>;
  /** All active holds. */
  listHolds(nowMs: number): Promise<PiPoolHoldRecord[]>;
}

function normalizePool(pool: string): string {
  const trimmed = String(pool ?? "").trim();
  if (!trimmed) throw new Error("pi pool hold requires a non-empty funding pool");
  return trimmed;
}

function normalizeHoldMs(holdMs: number | undefined): number {
  if (typeof holdMs === "number" && Number.isFinite(holdMs) && holdMs > 0) return Math.trunc(holdMs);
  return PI_CREDIT_POOL_HOLD_DEFAULT_MS;
}

function toMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export class MemoryPiPoolHoldStore implements PiPoolHoldStore {
  private readonly holds = new Map<string, PiPoolHoldRecord>();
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
      if (existing && existing.untilMs > nowMs) return { ...existing };
      const next: PiPoolHoldRecord = {
        pool: key,
        untilMs: nowMs + normalizeHoldMs(holdMs),
        firstRejectedAtMs: nowMs,
      };
      this.holds.set(key, next);
      return { ...next };
    });
  }

  async getHold(pool: string, nowMs?: number): Promise<PiPoolHoldRecord | undefined> {
    const existing = this.holds.get(normalizePool(pool));
    if (!existing) return undefined;
    if (nowMs !== undefined && existing.untilMs <= nowMs) return undefined;
    return { ...existing };
  }

  async listHolds(nowMs: number): Promise<PiPoolHoldRecord[]> {
    return [...this.holds.values()]
      .filter((hold) => hold.untilMs > nowMs)
      .sort((a, b) => (a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : 0))
      .map((hold) => ({ ...hold }));
  }
}

function asRows<T>(result: unknown): T[] {
  return Array.isArray(result) ? (result as T[]) : [];
}

export class PgPiPoolHoldStore implements PiPoolHoldStore {
  constructor(private readonly sql: SqlClient) {}

  async recordHold(pool: string, nowMs: number, holdMs?: number): Promise<PiPoolHoldRecord> {
    const key = normalizePool(pool);
    const nowIso = new Date(nowMs).toISOString();
    const untilIso = new Date(nowMs + normalizeHoldMs(holdMs)).toISOString();
    try {
      const rows = asRows<{ pool_id: unknown; held_until: unknown; first_rejected_at: unknown }>(
        await this.sql.unsafe(
          `INSERT INTO pi_pool_holds (pool_id, held_until, first_rejected_at, updated_at)
           VALUES ($1, $2::timestamptz, $3::timestamptz, $3::timestamptz)
           ON CONFLICT (pool_id) DO UPDATE
           SET held_until = CASE
                 WHEN pi_pool_holds.held_until <= $3::timestamptz THEN EXCLUDED.held_until
                 ELSE pi_pool_holds.held_until
               END,
               first_rejected_at = CASE
                 WHEN pi_pool_holds.held_until <= $3::timestamptz THEN EXCLUDED.first_rejected_at
                 ELSE pi_pool_holds.first_rejected_at
               END,
               updated_at = CASE
                 WHEN pi_pool_holds.held_until <= $3::timestamptz THEN EXCLUDED.updated_at
                 ELSE pi_pool_holds.updated_at
               END
           RETURNING pool_id, held_until, first_rejected_at`,
          [key, untilIso, nowIso]
        )
      );
      const row = rows[0];
      if (!row) throw new Error("pi pool hold write returned no row");
      return {
        pool: String(row.pool_id),
        untilMs: toMs(row.held_until),
        firstRejectedAtMs: toMs(row.first_rejected_at),
      };
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async getHold(pool: string, nowMs?: number): Promise<PiPoolHoldRecord | undefined> {
    const key = normalizePool(pool);
    try {
      const rows =
        nowMs === undefined
          ? asRows<{ pool_id: unknown; held_until: unknown; first_rejected_at: unknown }>(
              await this.sql.unsafe(
                `SELECT pool_id, held_until, first_rejected_at FROM pi_pool_holds WHERE pool_id = $1`,
                [key]
              )
            )
          : asRows<{ pool_id: unknown; held_until: unknown; first_rejected_at: unknown }>(
              await this.sql.unsafe(
                `SELECT pool_id, held_until, first_rejected_at FROM pi_pool_holds
                 WHERE pool_id = $1 AND held_until > $2::timestamptz`,
                [key, new Date(nowMs).toISOString()]
              )
            );
      const row = rows[0];
      if (!row) return undefined;
      return {
        pool: String(row.pool_id),
        untilMs: toMs(row.held_until),
        firstRejectedAtMs: toMs(row.first_rejected_at),
      };
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async listHolds(nowMs: number): Promise<PiPoolHoldRecord[]> {
    try {
      const rows = asRows<{ pool_id: unknown; held_until: unknown; first_rejected_at: unknown }>(
        await this.sql.unsafe(
          `SELECT pool_id, held_until, first_rejected_at FROM pi_pool_holds
           WHERE held_until > $1::timestamptz ORDER BY pool_id ASC`,
          [new Date(nowMs).toISOString()]
        )
      );
      return rows.map((row) => ({
        pool: String(row.pool_id),
        untilMs: toMs(row.held_until),
        firstRejectedAtMs: toMs(row.first_rejected_at),
      }));
    } catch (err) {
      wrapSqlError(err);
    }
  }
}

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
