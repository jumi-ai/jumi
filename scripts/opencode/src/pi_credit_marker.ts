/**
 * Pi credit-wait marker encoding and decoding (jumi#1412).
 *
 * Leaf module with no imports so `github_visibility.ts` and `review_jobs.ts`
 * can decode a visibility wait carried inside a credit deferral without
 * pulling the pool-hold store or job runtime into their import graph.
 */

export const PI_CREDIT_DEFER_PREFIX = "credit-defer:";
export const PI_CREDIT_HANDOFF_RETRY_PREFIX = "credit-handoff-retry:";
/** Every credit wait marker prefix (pool deferral and fresh-checkout retry). */
export const PI_CREDIT_WAIT_PREFIXES = [PI_CREDIT_DEFER_PREFIX, PI_CREDIT_HANDOFF_RETRY_PREFIX] as const;

export interface PiCreditDeferMarker {
  kind: "hold" | "fresh-checkout";
  untilMs?: number;
  pool: string;
  carriedMarker?: string;
}

export function toBase64Url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromBase64Url(value: string): string | undefined {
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

/** The previous retry marker carried across a credit wait, when any (recursively for nested waits). */
export function carriedPiRetryMarker(prevError: string | null | undefined): string | undefined {
  if (!prevError) return undefined;
  let current: string | undefined = prevError;
  for (let depth = 0; depth < 8 && current && isPiCreditWaitMarker(current); depth++) {
    current = parsePiCreditDeferMarker(current)?.carriedMarker;
  }
  return current;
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
