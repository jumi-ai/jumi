/**
 * Fresh GitHub App Git credentials for long-running Pi parent work (jumi#1555).
 *
 * The Pi checkout mints one credential before clone and the parent keeps it
 * in the release env. Installation tokens expire after one hour, so a model
 * run can outlive the checkout credential while API reads keep renewing
 * independently. After model work the next GitHub Git transport (conflict
 * replay, base fetch, remote head check or push) must use a freshly renewed
 * credential for the job repository; adjacent commands share that credential
 * until another model run or its expiry. A failed, missing, blank, malformed
 * or expired renewal stops before the Git operation and never falls back to
 * the checkout credential.
 */

import { EngineFailedError } from "./engine.ts";
import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import { errorMessage, isAbortError } from "./util/error.ts";

/** GitHub App installation tokens expire after one hour. */
const PI_GIT_CREDENTIAL_LIFETIME_MS = 60 * 60 * 1000;

class PiGitCredentialRefreshError extends EngineFailedError {
  constructor(message: string) {
    super(message, true);
    this.name = "PiGitCredentialRefreshError";
  }
}

/**
 * True for a failed Pi credential renewal, including recognized GitHub rate
 * limits (which keep their existing wait decision). Callers that normally
 * swallow a failed fetch must rethrow these instead of blocking or skipping.
 */
export function isPiGitCredentialFailure(err: unknown): boolean {
  return err instanceof PiGitCredentialRefreshError || isGithubRateLimitError(err) || isGithubRateLimitWaitError(err);
}

export interface PiParentGitCredentials {
  /** Mark model work finished: the next GitHub Git transport needs a renewal. */
  markModelRun(): void;
  /** Ensure the release env carries a valid credential before a Git transport. */
  ensureFresh(signal?: AbortSignal, targetEnv?: Record<string, string | undefined>): Promise<void>;
}

export interface CreatePiParentGitCredentialsOptions {
  /** Parent-owned release env mutated in place with the renewed credential. */
  env: Record<string, string | undefined>;
  /** Resolve a fresh credential for the job repository. */
  resolve: (signal?: AbortSignal) => Promise<unknown>;
  /** Injectable clock (tests drive expiry deterministically). */
  nowMs?: () => number;
  /** Expiry of the checkout credential when its resolver reported one. */
  initialExpiresAt?: number;
  /** Observation hook; never receives the token. */
  log?: (message: string) => void;
}

type CachedCredential = {
  username: string;
  token: string;
  expiresAt: number;
};

function readClock(nowMs: (() => number) | undefined): number {
  try {
    return nowMs?.() ?? Date.now();
  } catch {
    return Date.now();
  }
}

function validExpiry(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function parseExpiry(value: unknown): number | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    // Accept both millisecond timestamps and whole-second timestamps.
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function hasMalformedCredentialChars(value: string): boolean {
  if (/\s/.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function credentialText(value: unknown, part: "token" | "username"): string {
  if (value === undefined || value === null) {
    throw new PiGitCredentialRefreshError(`pi git credential refresh returned a missing credential ${part}`);
  }
  if (typeof value !== "string") {
    throw new PiGitCredentialRefreshError(`pi git credential refresh returned a malformed credential ${part}`);
  }
  if (!value.trim()) {
    throw new PiGitCredentialRefreshError(`pi git credential refresh returned a blank credential ${part}`);
  }
  if (value !== value.trim() || hasMalformedCredentialChars(value)) {
    throw new PiGitCredentialRefreshError(`pi git credential refresh returned a malformed credential ${part}`);
  }
  return value;
}

function readCredentialExpiry(record: Record<string, unknown>): number | undefined {
  let earliest: number | undefined;
  for (const key of ["expiresAt", "expiresAtMs", "expires_at"]) {
    const raw = record[key];
    if (raw === undefined || raw === null) continue;
    const parsed = parseExpiry(raw);
    if (parsed === undefined) {
      throw new PiGitCredentialRefreshError(`pi git credential refresh returned a malformed ${key}`);
    }
    if (earliest === undefined || parsed < earliest) earliest = parsed;
  }
  return earliest;
}

function credentialRefreshFailure(err: unknown, prefix: string): unknown {
  if (err instanceof PiGitCredentialRefreshError) return err;
  if (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err) || isAbortError(err)) return err;
  const text = errorMessage(err).replace(/\s+/g, " ").trim();
  const detail = text.length > 300 ? `${text.slice(0, 300)}…` : text || "unknown error";
  return new PiGitCredentialRefreshError(`${prefix}: ${detail}`);
}

function validateRenewedCredential(
  raw: unknown,
  nowMs: number,
  fallbackUsername: string,
  previous: CachedCredential | undefined
): { username: string; token: string; expiresAt?: number } {
  if (raw instanceof Error) throw credentialRefreshFailure(raw, "pi git credential refresh returned an error");
  if (raw === undefined || raw === null) {
    throw new PiGitCredentialRefreshError("pi git credential refresh returned no credential");
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new PiGitCredentialRefreshError("pi git credential refresh returned a malformed credential");
  }
  const record = raw as Record<string, unknown>;
  if (record.error !== undefined && record.error !== null && record.error !== false) {
    throw credentialRefreshFailure(record.error, "pi git credential refresh returned an error");
  }
  if (record.expired === true) {
    throw new PiGitCredentialRefreshError("pi git credential refresh returned an expired credential");
  }
  const token = credentialText(record.token, "token");
  const username =
    record.username === undefined || record.username === null
      ? fallbackUsername
      : credentialText(record.username, "username");
  if (!username) {
    throw new PiGitCredentialRefreshError("pi git credential refresh returned a missing credential username");
  }
  const expiresAt = readCredentialExpiry(record);
  if (expiresAt !== undefined) {
    if (expiresAt <= nowMs) {
      throw new PiGitCredentialRefreshError("pi git credential refresh returned an expired credential");
    }
  } else if (previous && previous.token === token && previous.expiresAt <= nowMs) {
    // The renewal handed back the credential we already know has expired.
    throw new PiGitCredentialRefreshError("pi git credential refresh returned an expired credential");
  }
  return { username, token, ...(expiresAt !== undefined ? { expiresAt } : {}) };
}

export function createPiParentGitCredentials(opts: CreatePiParentGitCredentialsOptions): PiParentGitCredentials {
  const clock = () => readClock(opts.nowMs);
  const initialToken =
    typeof opts.env.GIT_AUTH_TOKEN === "string" && opts.env.GIT_AUTH_TOKEN ? opts.env.GIT_AUTH_TOKEN : undefined;
  const initialUsername = typeof opts.env.GIT_AUTH_USERNAME === "string" ? opts.env.GIT_AUTH_USERNAME : "";
  const initialExpiresAt = initialToken
    ? (validExpiry(opts.initialExpiresAt) ?? clock() + PI_GIT_CREDENTIAL_LIFETIME_MS)
    : undefined;
  let previous: CachedCredential | undefined = initialToken
    ? {
        username: initialUsername,
        token: initialToken,
        expiresAt: initialExpiresAt ?? clock() + PI_GIT_CREDENTIAL_LIFETIME_MS,
      }
    : undefined;
  let cached: CachedCredential | undefined = previous;
  let stale = false;
  let inflight: Promise<void> | undefined;

  const isFresh = (nowMs: number): boolean => !stale && cached !== undefined && cached.expiresAt > nowMs;

  const renew = async (signal?: AbortSignal): Promise<void> => {
    const resolvedAt = clock();
    // Clear the old credential before renewal: a failed or invalid renewal
    // must never leave the checkout token available as a fallback.
    opts.env.GIT_AUTH_TOKEN = "";
    // Thrown errors (including recognized GitHub rate limits) propagate
    // unchanged so the caller's existing wait decision stays intact; other
    // resolver failures become a stop-open credential error.
    let raw: unknown;
    try {
      raw = await opts.resolve(signal);
    } catch (err) {
      throw credentialRefreshFailure(err, "pi git credential refresh failed");
    }
    const validated = validateRenewedCredential(raw, resolvedAt, initialUsername, previous);
    const expiresAt = validated.expiresAt ?? resolvedAt + PI_GIT_CREDENTIAL_LIFETIME_MS;
    opts.env.GIT_AUTH_USERNAME = validated.username;
    opts.env.GIT_AUTH_TOKEN = validated.token;
    cached = { username: validated.username, token: validated.token, expiresAt };
    previous = cached;
    stale = false;
    opts.log?.("pi git credential refreshed");
  };

  const applyTo = (targetEnv?: Record<string, string | undefined>): void => {
    if (!targetEnv || targetEnv === opts.env || !cached) return;
    targetEnv.GIT_AUTH_USERNAME = cached.username;
    targetEnv.GIT_AUTH_TOKEN = cached.token;
  };

  const ensureFresh = (signal?: AbortSignal, targetEnv?: Record<string, string | undefined>): Promise<void> => {
    if (isFresh(clock())) {
      applyTo(targetEnv);
      return Promise.resolve();
    }
    if (inflight) {
      return inflight.then(() => {
        applyTo(targetEnv);
      });
    }
    const pending = renew(signal)
      .then(() => {
        applyTo(targetEnv);
      })
      .finally(() => {
        if (inflight === pending) inflight = undefined;
      });
    inflight = pending;
    return pending;
  };

  const markModelRun = (): void => {
    stale = true;
    cached = undefined;
    // Never leave the checkout token in the release env: a missed refresh
    // path must fail instead of falling back to the expired credential.
    opts.env.GIT_AUTH_TOKEN = "";
  };

  return { markModelRun, ensureFresh };
}
