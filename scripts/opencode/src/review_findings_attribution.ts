import { findingFingerprint } from "./verdict.ts";

// Split from `review_findings.ts` to keep the file-size ratchet green: prior
// response attribution plus distinct model round counting for the
// third-review advisory rule live here; `review_findings.ts` re-exports them.

/** Durable finding row carrying a recorded worker answer (ledger read surface). */
export interface FindingResponseRow {
  forge: string;
  owner: string;
  repo: string;
  prNumber: number;
  fingerprint: string;
  path: string;
  line: number;
  workerStatus?: string;
  workerReason?: string;
}

/** Eligible prior identity for attribution (subset of `KeyedPriorInfo`). */
export interface AttributablePrior {
  key: string;
  text: string;
  path?: string;
  line?: number;
  autoWithdrawn?: boolean;
}

export interface AttributedPriorResponse {
  status: string;
  reason: string;
}

function sameCoordString(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function attributionForge(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase() === "github" ? "github" : "gitea";
}

/**
 * Attach a recorded worker answer to each eligible prior only when it can be
 * attributed to exactly one prior on the same forge, repository and PR.
 *
 * Rules (all fail-open to no response):
 * - coordinates must match (forge, owner, repo, PR number);
 * - the ledger row must carry a non-empty `workerStatus`;
 * - for a located prior the row must agree on fingerprint **and**
 *   path/line; for an unlocated prior the row must agree on fingerprint and
 *   carry no location; a fingerprint match with a conflicting location, or a
 *   location match with a conflicting fingerprint, contributes no response;
 * - when two priors share a location (or otherwise claim the same row) the
 *   row is ambiguous and contributes no response to either;
 * - a row whose historical association cannot be verified (no fingerprint
 *   match) contributes no response.
 *
 * The fingerprint is the parent-minted `findingFingerprint(path, text)`
 * identity, so a worker answer recorded against a different PR, or a stale
 * row from an unrelated finding, never surfaces beside the wrong key.
 */
export function attributePriorResponses(
  priors: readonly AttributablePrior[],
  rows: readonly FindingResponseRow[],
  coords: { forge: string; owner: string; repo: string; prNumber: number }
): Map<string, AttributedPriorResponse> {
  const out = new Map<string, AttributedPriorResponse>();
  const wantForge = attributionForge(coords.forge);
  const eligible = priors.filter((prior) => !prior.autoWithdrawn);
  const priorFingerprints = new Map<string, string>();
  for (const prior of eligible) {
    priorFingerprints.set(prior.key, findingFingerprint(prior.path ?? "", prior.text));
  }
  // Rows that could support a prior: same coordinates, recorded answer.
  const usable = rows.filter((row) => {
    if (attributionForge(row.forge) !== wantForge) return false;
    if (!sameCoordString(row.owner, coords.owner)) return false;
    if (!sameCoordString(row.repo, coords.repo)) return false;
    if (row.prNumber !== coords.prNumber) return false;
    if (!row.workerStatus?.trim()) return false;
    return true;
  });
  // For each prior, collect rows that agree on fingerprint and location.
  const claims = new Map<string, FindingResponseRow[]>();
  for (const prior of eligible) {
    const wantFingerprint = priorFingerprints.get(prior.key) ?? "";
    const wantPath = (prior.path ?? "").trim();
    const wantLine = prior.line ?? 0;
    const matched: FindingResponseRow[] = [];
    for (const row of usable) {
      if (row.fingerprint !== wantFingerprint) continue;
      const rowPath = (row.path ?? "").trim();
      const rowLine = Number.isFinite(row.line) ? Math.max(0, Math.floor(row.line)) : 0;
      if (wantPath) {
        if (rowPath !== wantPath) continue;
        if (wantLine > 0 && rowLine !== wantLine) continue;
        if (wantLine <= 0 && rowLine !== 0 && rowLine !== wantLine) continue;
      } else if (rowPath) {
        continue;
      }
      matched.push(row);
    }
    if (matched.length > 0) claims.set(prior.key, matched);
  }
  // A row claimed by two priors is ambiguous: drop it for both.
  const rowClaimCount = new Map<FindingResponseRow, number>();
  for (const matched of claims.values()) {
    for (const row of matched) rowClaimCount.set(row, (rowClaimCount.get(row) ?? 0) + 1);
  }
  for (const [key, matched] of claims) {
    const unambiguous = matched.filter((row) => (rowClaimCount.get(row) ?? 0) === 1);
    if (unambiguous.length === 0) continue;
    // Latest recorded answer wins when one prior has several rows.
    const latest = unambiguous[unambiguous.length - 1]!;
    out.set(key, { status: latest.workerStatus!.trim(), reason: (latest.workerReason ?? "").trim() });
  }
  return out;
}

// ── Model review round counting (third-review advisory rule) ─────────────────

/** One completed Jumi model publication candidate for round counting. */
export interface ModelPublicationCandidate {
  body: string;
  sha: string;
  /**
   * Stable logical-review identity when the caller can establish one (a
   * per-row marker). Candidates sharing an identity are one round however
   * often reposted; candidates without one fall back to body identity, so
   * identical marker-less republishes collapse into one round. Strict
   * recovery supplies this so separate same-head reviews with identical
   * text stay distinct while retries of one row collapse (jumi#1443).
   */
  identity?: string;
}

function isCarryPublication(body: string): boolean {
  return /Carried forward from\s+`[0-9a-fA-F]{7,40}`/i.test(body ?? "");
}

function hasCheckTrailer(body: string): boolean {
  return /<!--\s*jumi-check:\s*(?:success|failure)(?:\s*;\s*(?:(?!-->).)*?)?\s*-->/i.test(body ?? "");
}

function stripPublicationMeta(body: string): string {
  return (body ?? "").replace(/<!--[\s]*jumi-review:meta[\s\S]*?-->/g, "");
}

function normalizePublicationBody(body: string): string {
  return stripPublicationMeta(body).replace(/\s+/g, " ").trim();
}

/**
 * Count distinct earlier completed Jumi model publications for the
 * third-review advisory rule.
 *
 * Counts publications across heads, including a separate model re-review on
 * the same head. A carry, a retry or reclaim of the same review (identical
 * body), an empty body, or a body without a completed `jumi-check` trailer
 * supplies no additional round. The first model review has ordinal one, so
 * callers add one for the review being published. When `excludeBody` is set
 * (saved-outcome recovery that already published), an identical already
 * published body is not counted as a previous round.
 */
export function countDistinctModelRounds(
  candidates: readonly ModelPublicationCandidate[],
  opts?: { excludeBody?: string }
): number {
  const excluded = opts?.excludeBody !== undefined ? normalizePublicationBody(opts.excludeBody) : undefined;
  const seen = new Set<string>();
  let rounds = 0;
  for (const candidate of candidates) {
    const body = candidate.body ?? "";
    if (!body.trim()) continue;
    if (!hasCheckTrailer(body)) continue;
    if (isCarryPublication(body)) continue;
    const normalized = normalizePublicationBody(body);
    if (!normalized) continue;
    if (excluded !== undefined && normalized === excluded) continue;
    const key = candidate.identity ? `identity:${candidate.identity}` : normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    rounds++;
  }
  return rounds;
}
