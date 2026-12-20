/**
 * GitHub repository visibility admission for Pi reviews and follow-ups.
 *
 * Public scope is admitted only from fresh repository detail whose
 * `private:false` agrees with `visibility:"public"` or an absent optional
 * visibility field. Explicit private/internal evidence (including
 * `private:true`) always wins and keeps private-safe routing or refusal.
 * Every other result — missing/malformed detail, a plain 403, an ambiguous
 * 404, a network failure — is unknown: no provider request and no terminal
 * denial is written. Unknown waits are deferred on the same row with a
 * bounded schedule (1, 2, 5 minutes for ordinary unknowns, stopping on the
 * fourth; recognized GitHub limits reuse #1041's bounded rate-limit wait
 * accounting for Retry-After and exhausted-quota reset; the combined
 * sequence is capped at 24 failed reads).
 */

import { isForbiddenError, isNotFoundError } from "./forge_errors.ts";
import {
  decideGithubRateLimitRetryFromState,
  encodeGithubRateLimitMarker,
  GITHUB_RATE_LIMIT_EXHAUSTED_REASON,
  GITHUB_RATE_LIMIT_WAIT_PREFIX,
  githubRateLimitResetAtMs,
  githubRateLimitRetryAfterMs,
  isGithubRateLimitError,
  isGithubRateLimitWaitError,
} from "./github_rate_limit.ts";
import { carriedPiRetryMarker } from "./pi_credit_marker.ts";

export const VISIBILITY_WAIT_PREFIX = "visibility-wait:";

const UNKNOWN_BACKOFF_LADDER_MS = [60_000, 120_000, 300_000] as const;
const UNKNOWN_MAX_FAILURES = 4;
const COMBINED_MAX_FAILED_READS = 24;
const VISIBILITY_RATE_MARKER_TAG = "vis";

export interface GithubVisibilityFailure {
  kind: "rate-limit" | "unknown";
  causeCode: string;
  causeLabel: string;
  error?: unknown;
}

export type GithubVisibilityScope =
  | { state: "public"; visibilityFailed: false }
  | { state: "private"; visibilityFailed: false; evidence: "private" | "internal" | "explicit-private" }
  | { state: "unknown"; visibilityFailed: true; failure: GithubVisibilityFailure };

interface GithubVisibilityWaitState {
  unknownCount: number;
  rateCount: number;
  rateFirstHitAt: number;
  resetAtMs?: number | undefined;
  causeCode: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unknownFailure(causeCode: string, causeLabel: string, error?: unknown): GithubVisibilityFailure {
  return { kind: "unknown", causeCode, causeLabel, ...(error !== undefined ? { error } : {}) };
}

export function visibilityFailureFromError(err: unknown, label: string): GithubVisibilityFailure {
  if (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err)) {
    return {
      kind: "rate-limit",
      causeCode: "rate-limit",
      causeLabel: GITHUB_RATE_LIMIT_EXHAUSTED_REASON,
      error: err,
    };
  }
  const suffix = isNotFoundError(err) ? " (ambiguous 404)" : isForbiddenError(err) ? " (403)" : "";
  const causeCode = isNotFoundError(err) ? "read-404" : isForbiddenError(err) ? "read-403" : "read-error";
  return unknownFailure(causeCode, `${label}${suffix}`, err);
}

function classifyGithubRepoDetail(repo: unknown): GithubVisibilityScope {
  if (!isRecord(repo)) {
    return {
      state: "unknown",
      visibilityFailed: true,
      failure: unknownFailure("missing", "repository detail missing"),
    };
  }
  const rawVisibility = repo.visibility;
  const visibility = typeof rawVisibility === "string" ? rawVisibility.trim().toLowerCase() : undefined;

  // Explicit private/internal evidence always takes precedence over other
  // fields (including a contradictory or malformed visibility value).
  if (repo.private === true) {
    return { state: "private", visibilityFailed: false, evidence: "explicit-private" };
  }
  if (visibility === "private" || visibility === "internal") {
    return { state: "private", visibilityFailed: false, evidence: visibility };
  }

  if (typeof repo.private !== "boolean") {
    const causeCode = repo.private === undefined ? "missing-private" : "malformed-private";
    const causeLabel =
      repo.private === undefined
        ? "repository detail private flag missing"
        : "repository detail private flag malformed";
    return { state: "unknown", visibilityFailed: true, failure: unknownFailure(causeCode, causeLabel) };
  }
  if (repo.private !== false) {
    // `true` was handled above; a non-false boolean cannot occur here.
    return {
      state: "unknown",
      visibilityFailed: true,
      failure: unknownFailure("malformed", "repository detail malformed"),
    };
  }

  // Optional visibility field absent agrees with `private:false`; an
  // explicit "public" must also agree. Other present values are unusable.
  if (rawVisibility === undefined) {
    return { state: "public", visibilityFailed: false };
  }
  if (typeof rawVisibility !== "string") {
    return {
      state: "unknown",
      visibilityFailed: true,
      failure: unknownFailure("malformed-visibility", "repository detail visibility malformed"),
    };
  }
  if (visibility === "public") {
    return { state: "public", visibilityFailed: false };
  }
  return {
    state: "unknown",
    visibilityFailed: true,
    failure: unknownFailure("malformed-visibility", "repository detail visibility malformed"),
  };
}

export async function readGithubVisibilityScope(
  getRepo: (owner: string, repo: string) => Promise<unknown>,
  owner: string,
  repo: string
): Promise<GithubVisibilityScope> {
  try {
    const detail = await getRepo(owner, repo);
    return classifyGithubRepoDetail(detail);
  } catch (err) {
    return {
      state: "unknown",
      visibilityFailed: true,
      failure: visibilityFailureFromError(err, "repository detail read failed"),
    };
  }
}

function parseNonNegativeInt(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^[0-9]+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

function parseReset(raw: string | undefined): { ok: true; value?: number } | { ok: false } {
  if (raw === undefined || raw === "-" || raw === "") return { ok: true };
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return { ok: false };
  return { ok: true, value: n };
}

function validState(state: GithubVisibilityWaitState): boolean {
  if (!Number.isSafeInteger(state.unknownCount) || state.unknownCount < 0) return false;
  if (!Number.isSafeInteger(state.rateCount) || state.rateCount < 0) return false;
  if (!Number.isFinite(state.rateFirstHitAt) || state.rateFirstHitAt < 0) return false;
  if (state.rateCount > 0 && state.rateFirstHitAt <= 0) return false;
  if (state.resetAtMs !== undefined && (!Number.isFinite(state.resetAtMs) || state.resetAtMs <= 0)) return false;
  return state.unknownCount + state.rateCount > 0;
}

function parseVisibilityWaitState(error: string | null | undefined): GithubVisibilityWaitState | undefined {
  if (typeof error !== "string" || !error) return undefined;
  if (error.startsWith(VISIBILITY_WAIT_PREFIX)) {
    const parts = error.slice(VISIBILITY_WAIT_PREFIX.length).split(":");
    if (parts.length < 4) return undefined;
    const unknownCount = parseNonNegativeInt(parts[0]);
    const rateCount = parseNonNegativeInt(parts[1]);
    const rateFirstHitAt = parseNonNegativeInt(parts[2]);
    const reset = parseReset(parts[3]);
    if (unknownCount === undefined || rateCount === undefined || rateFirstHitAt === undefined || !reset.ok) {
      return undefined;
    }
    const state: GithubVisibilityWaitState = {
      unknownCount,
      rateCount,
      rateFirstHitAt,
      ...(reset.value !== undefined ? { resetAtMs: reset.value } : {}),
      causeCode: parts[4] || "unknown",
    };
    return validState(state) ? state : undefined;
  }
  if (error.startsWith(GITHUB_RATE_LIMIT_WAIT_PREFIX)) {
    const parts = error.slice(GITHUB_RATE_LIMIT_WAIT_PREFIX.length).split(":");
    if (parts.length < 6 || parts[3] !== VISIBILITY_RATE_MARKER_TAG) return undefined;
    const rateCount = parseNonNegativeInt(parts[0]);
    const rateFirstHitAt = parseNonNegativeInt(parts[1]);
    const reset = parseReset(parts[2]);
    const unknownCount = parseNonNegativeInt(parts[4]);
    if (rateCount === undefined || rateFirstHitAt === undefined || unknownCount === undefined || !reset.ok) {
      return undefined;
    }
    const state: GithubVisibilityWaitState = {
      unknownCount,
      rateCount,
      rateFirstHitAt,
      ...(reset.value !== undefined ? { resetAtMs: reset.value } : {}),
      causeCode: parts[5] || "rate-limit",
    };
    return validState(state) ? state : undefined;
  }
  return undefined;
}

function visibilityMarkerSource(error: string | null | undefined): string | undefined {
  return carriedPiRetryMarker(error);
}

function parsePriorVisibilityWaitState(error: string | null | undefined): GithubVisibilityWaitState | undefined {
  const source = visibilityMarkerSource(error);
  if (!source) return undefined;
  const visibility = parseVisibilityWaitState(source);
  if (visibility) return visibility;
  if (!source.startsWith(GITHUB_RATE_LIMIT_WAIT_PREFIX)) return undefined;
  // A row previously deferred by the ordinary #1041 rate-limit wait still
  // carries its count/first-hit/reset for a following visibility read.
  const parts = source.slice(GITHUB_RATE_LIMIT_WAIT_PREFIX.length).split(":");
  if (parts.length < 3) return undefined;
  const rateCount = parseNonNegativeInt(parts[0]);
  const rateFirstHitAt = parseNonNegativeInt(parts[1]);
  const reset = parseReset(parts[2]);
  if (rateCount === undefined || rateFirstHitAt === undefined || !reset.ok || rateCount < 1) return undefined;
  const state: GithubVisibilityWaitState = {
    unknownCount: 0,
    rateCount,
    rateFirstHitAt,
    ...(reset.value !== undefined ? { resetAtMs: reset.value } : {}),
    causeCode: "rate-limit",
  };
  return validState(state) ? state : undefined;
}

export function isVisibilityWaitMarker(error: string | null | undefined): boolean {
  const source = visibilityMarkerSource(error);
  return source !== undefined && parseVisibilityWaitState(source) !== undefined;
}

function encodeVisibilityWaitMarker(state: GithubVisibilityWaitState): string {
  const reset = state.resetAtMs !== undefined ? Math.trunc(state.resetAtMs) : "-";
  return `${VISIBILITY_WAIT_PREFIX}${state.unknownCount}:${state.rateCount}:${state.rateFirstHitAt}:${reset}:${state.causeCode}`;
}

function encodeVisibilityRateWaitMarker(state: GithubVisibilityWaitState): string {
  const base = encodeGithubRateLimitMarker(state.rateCount, state.rateFirstHitAt, state.resetAtMs);
  return `${base}:${VISIBILITY_RATE_MARKER_TAG}:${state.unknownCount}:${state.causeCode}`;
}

export type VisibilityWaitDecision =
  | {
      action: "requeue";
      marker: string;
      backoffMs: number;
      count: number;
      unknownCount: number;
      rateCount: number;
      resetAtMs?: number | undefined;
      causeCode: string;
      causeLabel: string;
    }
  | {
      action: "exhaust";
      reasonKind: "unknown" | "rate-limit" | "combined";
      total: number;
      unknownCount: number;
      rateCount: number;
      causeCode: string;
      causeLabel: string;
      rateLimitCause: boolean;
    };

export function decideVisibilityWait(
  prevError: string | null | undefined,
  nowMs: number,
  failure: GithubVisibilityFailure,
  random: () => number = Math.random
): VisibilityWaitDecision {
  const prev = parsePriorVisibilityWaitState(prevError);
  if (failure.kind === "rate-limit") {
    const unknownCount = prev?.unknownCount ?? 0;
    const prevRate =
      prev && prev.rateCount > 0
        ? {
            count: prev.rateCount,
            firstHitAt: prev.rateFirstHitAt,
            ...(prev.resetAtMs !== undefined ? { resetAtMs: prev.resetAtMs } : {}),
          }
        : undefined;
    const waitMs = failure.error !== undefined ? githubRateLimitRetryAfterMs(failure.error, nowMs) : undefined;
    const resetAtMs = failure.error !== undefined ? githubRateLimitResetAtMs(failure.error) : undefined;
    const decision = decideGithubRateLimitRetryFromState(prevRate, nowMs, waitMs, resetAtMs, random);
    const attemptedRateCount = (prevRate?.count ?? 0) + 1;
    if (decision.action === "exhaust") {
      return {
        action: "exhaust",
        reasonKind: "rate-limit",
        total: unknownCount + attemptedRateCount,
        unknownCount,
        rateCount: attemptedRateCount,
        causeCode: failure.causeCode,
        causeLabel: decision.reason,
        rateLimitCause: true,
      };
    }
    const total = unknownCount + decision.count;
    if (total >= COMBINED_MAX_FAILED_READS) {
      return {
        action: "exhaust",
        reasonKind: "combined",
        total,
        unknownCount,
        rateCount: decision.count,
        causeCode: failure.causeCode,
        causeLabel: failure.causeLabel,
        rateLimitCause: true,
      };
    }
    const state: GithubVisibilityWaitState = {
      unknownCount,
      rateCount: decision.count,
      rateFirstHitAt: decision.firstHitAt,
      ...(decision.resetAtMs !== undefined ? { resetAtMs: decision.resetAtMs } : {}),
      causeCode: failure.causeCode,
    };
    return {
      action: "requeue",
      marker: encodeVisibilityRateWaitMarker(state),
      backoffMs: decision.backoffMs,
      count: total,
      unknownCount,
      rateCount: decision.count,
      ...(decision.resetAtMs !== undefined ? { resetAtMs: decision.resetAtMs } : {}),
      causeCode: failure.causeCode,
      causeLabel: failure.causeLabel,
    };
  }

  const unknownCount = (prev?.unknownCount ?? 0) + 1;
  const rateCount = prev?.rateCount ?? 0;
  const total = unknownCount + rateCount;
  if (unknownCount >= UNKNOWN_MAX_FAILURES) {
    return {
      action: "exhaust",
      reasonKind: "unknown",
      total,
      unknownCount,
      rateCount,
      causeCode: failure.causeCode,
      causeLabel: failure.causeLabel,
      rateLimitCause: rateCount > 0,
    };
  }
  if (total >= COMBINED_MAX_FAILED_READS) {
    return {
      action: "exhaust",
      reasonKind: "combined",
      total,
      unknownCount,
      rateCount,
      causeCode: failure.causeCode,
      causeLabel: failure.causeLabel,
      rateLimitCause: rateCount > 0,
    };
  }
  const backoffMs = UNKNOWN_BACKOFF_LADDER_MS[unknownCount - 1] ?? 300_000;
  const state: GithubVisibilityWaitState = {
    unknownCount,
    rateCount,
    rateFirstHitAt: prev?.rateFirstHitAt ?? 0,
    ...(prev?.resetAtMs !== undefined ? { resetAtMs: prev.resetAtMs } : {}),
    causeCode: failure.causeCode,
  };
  return {
    action: "requeue",
    marker: encodeVisibilityWaitMarker(state),
    backoffMs,
    count: total,
    unknownCount,
    rateCount,
    ...(prev?.resetAtMs !== undefined ? { resetAtMs: prev.resetAtMs } : {}),
    causeCode: failure.causeCode,
    causeLabel: failure.causeLabel,
  };
}

export function formatVisibilityExhaustedReason(
  owner: string,
  repo: string,
  decision: Extract<VisibilityWaitDecision, { action: "exhaust" }>
): string {
  const base = `pi refused: repository visibility for ${owner}/${repo} is unreadable after ${decision.total} failed reads`;
  const details: string[] = [];
  if (decision.rateLimitCause) details.push(GITHUB_RATE_LIMIT_EXHAUSTED_REASON);
  if (decision.reasonKind !== "rate-limit") details.push(decision.causeLabel);
  const unique = [...new Set(details.filter((part) => part.trim() !== ""))];
  return unique.length > 0 ? `${base}: ${unique.join("; ")}` : base;
}

export class PiVisibilityWaitError extends Error {
  readonly decision: Extract<VisibilityWaitDecision, { action: "requeue" }>;

  constructor(decision: Extract<VisibilityWaitDecision, { action: "requeue" }>) {
    super("repository visibility wait");
    this.name = "PiVisibilityWaitError";
    this.decision = decision;
  }

  get backoffMs(): number {
    return this.decision.backoffMs;
  }

  get marker(): string {
    return this.decision.marker;
  }

  get count(): number {
    return this.decision.count;
  }

  get causeCode(): string {
    return this.decision.causeCode;
  }

  get resetAtMs(): number | undefined {
    return this.decision.resetAtMs;
  }
}

export class PiVisibilitySettleError extends Error {
  readonly reason: string;
  readonly cause: unknown;

  constructor(reason: string, cause: unknown) {
    super("repository visibility settlement failed");
    this.name = "PiVisibilitySettleError";
    this.reason = reason;
    this.cause = cause;
  }
}

export class PiVisibilityCancelledError extends Error {
  constructor() {
    super("repository visibility deferred work cancelled");
    this.name = "PiVisibilityCancelledError";
  }
}

export class PiVisibilityStoppedError extends Error {
  constructor() {
    super("repository visibility deferred lease lost");
    this.name = "PiVisibilityStoppedError";
  }
}

export function isPiVisibilityWaitError(err: unknown): err is PiVisibilityWaitError {
  return err instanceof PiVisibilityWaitError;
}

export function isPiVisibilitySettleError(err: unknown): err is PiVisibilitySettleError {
  return err instanceof PiVisibilitySettleError;
}

export function isPiVisibilityCancelledError(err: unknown): err is PiVisibilityCancelledError {
  return err instanceof PiVisibilityCancelledError;
}

export function isPiVisibilityStoppedError(err: unknown): err is PiVisibilityStoppedError {
  return err instanceof PiVisibilityStoppedError;
}
