// Split from `review_jobs.ts` to keep the file-size ratchet green: durable
// finding-response types plus the strict attribution helpers (fingerprint
// wins, a location match only lands when it identifies exactly one row).

/** Options for recording a worker `finding_response` answer. */
export interface RecordFindingResponseOpts {
  owner: string;
  repo: string;
  prNumber: number;
  fingerprint?: string;
  path?: string;
  line?: number;
  status: string;
  reason: string;
  forge?: string;
}

/** Durable finding row for one PR (response attribution read surface). */
export interface ReviewFindingRow {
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

/** Normalize a forge filter to `github`/`gitea`, or null when absent. */
export function normalizeForgeParam(forge: string | null | undefined): string | null {
  if (typeof forge !== "string" || !forge.trim()) return null;
  return forge.trim().toLowerCase() === "github" ? "github" : "gitea";
}

/** True when a stored row forge satisfies the optional filter (empty counts as gitea). */
export function findingForgeMatches(stored: string | null | undefined, filter: string | null | undefined): boolean {
  if (typeof filter !== "string" || !filter.trim()) return true;
  const want = filter.trim().toLowerCase() === "github" ? "github" : "gitea";
  const got = (stored ?? "").trim();
  if (!got) return want === "gitea";
  return got.toLowerCase() === want;
}

/**
 * Strict attribution target: a fingerprint match wins on the newest row;
 * otherwise a location match only lands when it identifies exactly one row.
 * Returns null when there is no unambiguous target.
 */
export function selectStrictFindingTarget<T extends { fingerprint: string; path: string; line: number }>(
  scoped: readonly T[],
  fingerprint: string | null,
  path: string | null,
  line: number | null
): T | null {
  if (fingerprint != null) {
    const fingerprintMatches = scoped.filter((row) => row.fingerprint === fingerprint);
    if (fingerprintMatches.length > 0) return fingerprintMatches[fingerprintMatches.length - 1] ?? null;
  }
  if (path == null) return null;
  const locationMatches = scoped.filter((row) => row.path === path && (line == null || row.line === line));
  if (locationMatches.length !== 1) return null;
  return locationMatches[0] ?? null;
}

/** Map a stored memory finding row to the shared read surface. */
export function mapMemoryFindingRow(row: {
  forge: string;
  owner: string;
  repo: string;
  prNumber: number;
  fingerprint: string;
  path: string;
  line: number;
  workerStatus?: string;
  workerReason?: string;
}): ReviewFindingRow {
  return {
    forge: row.forge,
    owner: row.owner,
    repo: row.repo,
    prNumber: row.prNumber,
    fingerprint: row.fingerprint,
    path: row.path,
    line: row.line,
    ...(row.workerStatus ? { workerStatus: row.workerStatus } : {}),
    ...(row.workerReason ? { workerReason: row.workerReason } : {}),
  };
}

/** Map a Postgres finding row (unknown cells) to the shared read surface. */
export function mapPgFindingRow(
  row: {
    forge: unknown;
    owner: unknown;
    repo: unknown;
    pr_number: unknown;
    fingerprint: unknown;
    path: unknown;
    line: unknown;
    worker_status: unknown;
    worker_reason: unknown;
  },
  fallback: { owner: string; repo: string; prNumber: number }
): ReviewFindingRow {
  return {
    forge: typeof row.forge === "string" ? row.forge : "gitea",
    owner: typeof row.owner === "string" ? row.owner : fallback.owner,
    repo: typeof row.repo === "string" ? row.repo : fallback.repo,
    prNumber: typeof row.pr_number === "number" ? row.pr_number : fallback.prNumber,
    fingerprint: typeof row.fingerprint === "string" ? row.fingerprint : "",
    path: typeof row.path === "string" ? row.path : "",
    line: typeof row.line === "number" ? row.line : 0,
    ...(typeof row.worker_status === "string" && row.worker_status ? { workerStatus: row.worker_status } : {}),
    ...(typeof row.worker_reason === "string" && row.worker_reason ? { workerReason: row.worker_reason } : {}),
  };
}
