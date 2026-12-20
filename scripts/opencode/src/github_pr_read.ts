/**
 * GitHub PR-detail read failures that qualify for a same-row infra retry
 * (jumi#1445), plus the fresh-detail validation a due retry must pass.
 *
 * Only structured evidence qualifies: an HTTP 500-599 attached by the
 * GitHub REST client to its GET failure, or a typed/coded transport timeout
 * the client attached to that GET request. Message text alone (a provider 503, a hand-written
 * `→ 503` string) never qualifies, and aborts never qualify. The evidence
 * rides on the thrown error so it survives seed preparation unchanged.
 *
 * Leaf module: the GitHub client, the three pre-model Pi read sites, the
 * tick handlers, the kick gate, and reclaim publication all depend on it
 * without a cycle. It owns no ladder math: `infra.ts` decides the shared
 * count/backoff/budget, and the tick settlement requeues or exhausts.
 */

import { parseGithubRetryAfterMs } from "./github_rate_limit.ts";
import { isAbortError } from "./util/error.ts";

/** Terminal reason saved when the shared infra budget runs out on PR reads. */
export const GITHUB_PR_READ_EXHAUSTED_REASON = "Jumi failed: GitHub PR read retries exhausted";

/** True only for the exact saved exhaustion reason (trimmed). */
export function isGithubPrReadExhaustedReason(reason: string | null | undefined): boolean {
  return typeof reason === "string" && reason.trim() === GITHUB_PR_READ_EXHAUSTED_REASON;
}

/**
 * Bounded timeout for the GET PR-detail request (jumi#1445 follow-up):
 * the GitHub client bounds that request with `AbortSignal.timeout`
 * using this default, so a stall surfaces as a `TimeoutError` the
 * deferral can recognise instead of hanging the lease. Every other
 * endpoint keeps its previous unbounded fetch. 30s is generous for
 * this small JSON read while still bounding a stall well inside the
 * shared infra budget.
 */
export const GITHUB_PR_DETAIL_TIMEOUT_MS = 30_000;

/**
 * True only for the exact route `GithubAPI.getPR` sends: a GET of
 * `/repos/{owner}/{repo}/pulls/{number}` with no subroute or query.
 * PATCHes of the same path and list/file/review subroutes never match.
 */
export function isGithubPrDetailGet(method: string, path: string): boolean {
  return method.toUpperCase() === "GET" && /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(path);
}

/** Structured evidence the GitHub REST client attaches to a failed request. */
export interface GithubPrReadEvidence {
  /** Request method as sent (`GET` for PR detail). */
  method?: string | undefined;
  /** HTTP status for response failures. */
  status?: number | undefined;
  /** True for a client-attached typed/coded transport timeout on this request. */
  timeout?: boolean | undefined;
  /** Valid `Retry-After` header delay in ms; reset headers never set this. */
  retryAfterMs?: number | undefined;
}

const EVIDENCE_KEY = "githubPrReadEvidence";

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function sanitizedEvidence(raw: unknown): GithubPrReadEvidence | undefined {
  if (!isRecordValue(raw)) return undefined;
  const method = typeof raw.method === "string" && raw.method.trim() !== "" ? raw.method : undefined;
  const status = typeof raw.status === "number" && Number.isInteger(raw.status) ? raw.status : undefined;
  const timeout = raw.timeout === true ? true : undefined;
  if (status === undefined && timeout === undefined) return undefined;
  const retryAfterMs =
    typeof raw.retryAfterMs === "number" && Number.isFinite(raw.retryAfterMs) && raw.retryAfterMs > 0
      ? raw.retryAfterMs
      : undefined;
  return {
    ...(method !== undefined ? { method } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

/** Attach request evidence to a thrown client error (same object, unchanged text). */
export function attachGithubPrReadEvidence<T>(err: T, evidence: GithubPrReadEvidence): T {
  const clean = sanitizedEvidence(evidence);
  if (clean && isRecordValue(err)) {
    (err as Record<string, unknown>)[EVIDENCE_KEY] = clean;
  }
  return err;
}

/** The structured evidence attached by the GitHub client, when present and valid. */
export function githubPrReadEvidenceOf(err: unknown): GithubPrReadEvidence | undefined {
  if (!isRecordValue(err)) return undefined;
  return sanitizedEvidence((err as Record<string, unknown>)[EVIDENCE_KEY]);
}

/** Header delay from a response's raw `Retry-After` header only (never a reset). */
export function githubPrReadRetryAfterMs(
  headers: Headers | Record<string, string | string[] | undefined | null> | undefined,
  nowMs?: number
): number | undefined {
  if (!headers) return undefined;
  let raw: string | undefined;
  if (typeof (headers as Headers).get === "function") {
    raw = (headers as Headers).get("retry-after") ?? undefined;
  } else {
    const rec = headers as Record<string, string | string[] | undefined | null>;
    for (const key of Object.keys(rec)) {
      if (key.toLowerCase() === "retry-after") {
        const value = rec[key];
        raw = Array.isArray(value) ? value[0] : (value ?? undefined);
        break;
      }
    }
  }
  return parseGithubRetryAfterMs(raw, nowMs);
}

// The production timeout shape is the `TimeoutError` DOMException
// from the bounded signal the GitHub client passes on the PR-detail GET
// (Bun's fetch rejects both the fetch and a stalled `res.json()` body
// read with it). `ETIMEDOUT` is kept only as a generic coded shape a
// transport may surface on the error or its cause; Node-undici
// `UND_ERR_*` codes never occur on Bun's native fetch and are not
// recognised.
const TIMEOUT_CODES = new Set(["ETIMEDOUT"]);

function errorNameOf(value: unknown): string | undefined {
  return isRecordValue(value) && typeof (value as { name?: unknown }).name === "string"
    ? ((value as { name: string }).name as string)
    : undefined;
}

function errorCodeOf(value: unknown): string | undefined {
  return isRecordValue(value) && typeof (value as { code?: unknown }).code === "string"
    ? ((value as { code: string }).code as string)
    : undefined;
}

/**
 * True for a typed or coded transport timeout: a `TimeoutError` (the
 * `AbortSignal.timeout` DOMException the GitHub client bounds the
 * PR-detail GET with) or an `ETIMEDOUT` code, on the error itself or
 * its direct cause. Message text never counts.
 * This only recognises the error shape; qualification additionally
 * requires the GitHub client to have attached GET evidence for the
 * request that produced it (see `qualifyingGithubPrReadFailure`), so a
 * token-fetch timeout with no attachment never qualifies.
 */
export function isTypedOrCodedTimeout(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 3 && current != null; depth += 1) {
    if (errorNameOf(current) === "TimeoutError") return true;
    const code = errorCodeOf(current);
    if (code !== undefined && TIMEOUT_CODES.has(code)) return true;
    current = isRecordValue(current) ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

function isAbortLike(err: unknown): boolean {
  if (isAbortError(err)) return true;
  return errorNameOf(err) === "AbortError";
}

type RateLimitAttachment = { status?: unknown; retryAfterMs?: unknown } | undefined;

function rateLimitStatusOf(err: unknown): number | undefined {
  if (!isRecordValue(err)) return undefined;
  const shaped = err as { githubRateLimit?: RateLimitAttachment; githubRateStatus?: unknown };
  const fromInfo = shaped.githubRateLimit?.status;
  if (typeof fromInfo === "number" && Number.isInteger(fromInfo)) return fromInfo;
  return typeof shaped.githubRateStatus === "number" && Number.isInteger(shaped.githubRateStatus)
    ? shaped.githubRateStatus
    : undefined;
}

function isServerErrorStatus(status: number | undefined): status is number {
  return status !== undefined && status >= 500 && status <= 599;
}

/**
 * The qualifying failure behind a thrown pre-model PR read, or undefined.
 * Structured HTTP evidence must be a GET with status 500-599; the
 * client-attached rate-limit status (set on every GitHub error response)
 * counts as structured HTTP evidence without a method, because the only
 * callers are the named PR-detail GET sites. A typed/coded timeout counts
 * only as client-attached GET timeout evidence: an unattached timeout
 * (for example a GitHub App installation-token fetch, which runs before
 * the request) never qualifies. Aborts and every 4xx never qualify.
 */
export function qualifyingGithubPrReadFailure(err: unknown): GithubPrReadEvidence | undefined {
  if (isAbortLike(err)) return undefined;
  const evidence = githubPrReadEvidenceOf(err);
  if (evidence) {
    if (evidence.method !== undefined && evidence.method.toUpperCase() !== "GET") return undefined;
    if (evidence.timeout === true) {
      // Attached timeouts qualify only as GET evidence from the request
      // itself (`GithubAPI` attaches `{ method, timeout: true }`).
      return evidence.method?.toUpperCase() === "GET" ? evidence : undefined;
    }
    if (isServerErrorStatus(evidence.status)) {
      if (evidence.method !== undefined && evidence.method.toUpperCase() !== "GET") return undefined;
      return evidence;
    }
    return undefined;
  }
  const status = rateLimitStatusOf(err);
  if (isServerErrorStatus(status)) return { status };
  return undefined;
}

/**
 * Deferred same-row retry signal for a qualifying PR-read failure. Carries
 * the evidence (and its `Retry-After` floor) to the tick, which owns the
 * shared infra ladder decision; the error itself saves no result and
 * spends no attempt.
 */
export class GithubPrReadWaitError extends Error {
  readonly evidence: GithubPrReadEvidence;
  readonly cause: unknown;

  constructor(evidence: GithubPrReadEvidence, cause: unknown) {
    super(
      evidence.timeout === true
        ? "GitHub PR read timed out; deferring same-row retry"
        : `GitHub PR read failed with HTTP ${evidence.status}; deferring same-row retry`
    );
    this.name = "GithubPrReadWaitError";
    this.evidence = evidence;
    this.cause = cause;
  }

  /** Valid `Retry-After` delay carried by the failed response, when stated. */
  get retryAfterMs(): number | undefined {
    return this.evidence.retryAfterMs;
  }
}

export function isGithubPrReadWaitError(err: unknown): err is GithubPrReadWaitError {
  return err instanceof GithubPrReadWaitError;
}

/** A wait error for a qualifying failure at an eligible site, else undefined. */
export function githubPrReadWaitErrorFrom(err: unknown, eligible: boolean): GithubPrReadWaitError | undefined {
  if (!eligible) return undefined;
  const evidence = qualifyingGithubPrReadFailure(err);
  return evidence ? new GithubPrReadWaitError(evidence, err) : undefined;
}

/**
 * Ordinary follow-up eligibility for PR-read deferral: a GitHub follow-up
 * that is neither a strict-refresh nor a merge-only job. Review and
 * conflict kinds are decided by their callers (ordinary review admission
 * only; conflicts never defer here).
 */
export function isOrdinaryGithubFollowUpPrRead(opts: {
  kind?: string | undefined;
  forgeKind?: string | undefined;
  strictRefresh?: boolean | undefined;
  mergeOnly?: boolean | undefined;
}): boolean {
  return (
    opts.kind === "follow-up" && opts.forgeKind === "github" && opts.strictRefresh !== true && opts.mergeOnly !== true
  );
}

export type LivePrDetailValidation =
  { status: "ok" } | { status: "obsolete"; reason: string } | { status: "malformed"; reason: string };

const PR_CLOSED_REASON = "PR is closed";
const PR_MERGED_REASON = "PR is already merged";

function isDetailRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameSha(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Shared live PR-detail gate for due GitHub work (jumi#1445): the live PR
 * must be the queued PR, open and unmerged (per the Pull mapping, where
 * both merge fields absent or null read as unmerged) with a nonempty
 * `head.sha` matching the stored head (case-insensitively, as a SHA).
 * Callers map the result onto their own settlement: due-pull eligibility
 * (visibility revalidation, the follow-up CI hold) retires on obsolete
 * and retains on malformed, while the PR-read infra retry skips on
 * obsolete and stops work as an ordinary failure on malformed.
 */
export function validateLivePrDetail(
  pr: unknown,
  storedHeadSha: string,
  expectedPrNumber?: number | undefined
): LivePrDetailValidation {
  const malformed = (reason: string): LivePrDetailValidation => ({ status: "malformed", reason });
  if (!isDetailRecord(pr)) return malformed("PR detail missing");
  if (expectedPrNumber !== undefined) {
    if (pr.number !== expectedPrNumber) {
      return malformed("PR detail number does not match the queued pull request");
    }
  } else if (typeof pr.number !== "number" || !Number.isFinite(pr.number) || pr.number <= 0) {
    return malformed("PR number missing");
  }
  const state = typeof pr.state === "string" ? pr.state.trim().toLowerCase() : "";
  if (state === "") return malformed("PR state missing");
  if (state === "closed") return { status: "obsolete", reason: PR_CLOSED_REASON };
  if (state !== "open") return malformed(`PR state unreadable (${state})`);

  const mergedAt = pr.merged_at;
  const mergedAtPresent =
    (typeof mergedAt === "string" && mergedAt.trim() !== "") ||
    (typeof mergedAt === "number" && Number.isFinite(mergedAt));
  if (pr.merged === true || mergedAtPresent) return { status: "obsolete", reason: PR_MERGED_REASON };
  const mergedAbsent = pr.merged == null && mergedAt == null;
  if (pr.merged !== false && !mergedAbsent) return malformed("PR merged state malformed");

  const head = isDetailRecord(pr.head) ? pr.head : undefined;
  if (!head) return malformed("PR head missing");
  const liveSha = typeof head.sha === "string" ? head.sha.trim() : "";
  if (liveSha === "") return malformed("PR head SHA missing");
  const stored = (storedHeadSha ?? "").trim();
  if (stored === "") return malformed("stored PR head SHA missing");
  if (!sameSha(liveSha, stored)) {
    return { status: "obsolete", reason: `PR head changed from ${stored} to ${liveSha}` };
  }
  return { status: "ok" };
}

/** Fresh-detail gate for a due infra-retry lease; see `validateLivePrDetail`. */
export function validateLivePrDetailForRetry(
  pr: unknown,
  storedHeadSha: string,
  expectedPrNumber?: number | undefined
): LivePrDetailValidation {
  return validateLivePrDetail(pr, storedHeadSha, expectedPrNumber);
}

/**
 * Ordinary failure for malformed detail on a due retry, worded once for
 * every pre-model read site so the failure/reclaim path cannot drift.
 */
export function malformedGithubPrDetailError(owner: string, repo: string, prNumber: number, reason: string): Error {
  return new Error(`github PR detail malformed for ${owner}/${repo}#${prNumber}: ${reason}`);
}
