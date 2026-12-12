import { isSameSuggestion, runnerLabelForStamp } from "./review_suggestions.ts";
import { findingFingerprint, hasFindingProof, parseReviewFindings, type ReviewFinding } from "./verdict.ts";

/**
 * Per-blocking-finding outcome ledger (issue #902).
 *
 * Jumi already records 💡 outcomes (`jumi_review_suggestions`); 🔴/🟡
 * findings that fail the status cost a round but were never recorded. This
 * module is the parent-side classifier plus the worker pushback validator.
 * The durable rows live in `jumi_review_findings` (see `review_jobs.ts`):
 * one row per blocking finding of the previous review, written when the
 * next review's verdict is stored and settled to `open_at_merge` when the
 * PR merges or closes.
 */

export const BLOCKING_FINDING_SEVERITIES = ["bug", "risk"] as const;
export type BlockingFindingSeverity = (typeof BLOCKING_FINDING_SEVERITIES)[number];

export const BLOCKING_FINDING_OUTCOMES = ["fixed", "dismissed", "repeated", "open_at_merge", "unmatched"] as const;
export type BlockingFindingOutcome = (typeof BLOCKING_FINDING_OUTCOMES)[number];

export function isBlockingFindingOutcome(value: unknown): value is BlockingFindingOutcome {
  return (
    value === "fixed" ||
    value === "dismissed" ||
    value === "repeated" ||
    value === "open_at_merge" ||
    value === "unmatched"
  );
}

export interface BlockingFinding extends ReviewFinding {
  severity: BlockingFindingSeverity;
}

const BUG_BODY_RE = /^(?:[`*_\s]*)(?:🔴\s*(?:bug\s*:)?|bug\s*:|🔴)/iu;
const RISK_BODY_RE = /^(?:[`*_\s]*)(?:🟡\s*(?:risk\s*:)?|risk\s*:|🟡)/iu;

/** Severity of a parsed finding body, or null when it is not blocking. */
export function blockingSeverityOf(body: string): BlockingFindingSeverity | null {
  const text = body.trim().replace(/^(?:[-*]|\d+\.)\s+/, "");
  if (BUG_BODY_RE.test(text)) return "bug";
  if (RISK_BODY_RE.test(text)) return "risk";
  return null;
}

/** Keep only the 🔴/🟡 findings from parsed findings, with their severity. */
export function filterBlockingFindings(findings: readonly ReviewFinding[]): BlockingFinding[] {
  const out: BlockingFinding[] = [];
  for (const finding of findings) {
    const severity = blockingSeverityOf(finding.body);
    if (severity) out.push({ ...finding, severity });
  }
  return out;
}

/** Parse a review body (or joined finding lines) down to its blocking findings. */
export function parseBlockingFindings(text: string, opts?: { singleFilePath?: string }): BlockingFinding[] {
  return filterBlockingFindings(parseReviewFindings(text, opts));
}

/** Same-file similar-text match, reusing the 💡 matcher across heads. */
export function isSameBlockingFinding(
  prev: Pick<ReviewFinding, "path" | "body">,
  curr: Pick<ReviewFinding, "path" | "body">
): boolean {
  return isSameSuggestion(prev, curr);
}

export interface TouchedBetween {
  /** Files touched by at least one commit between the two reviews. */
  paths: Set<string>;
  /** Optional per-file touched lines (new-file lines). Absent means file-level only. */
  lines?: Map<string, Set<number>>;
}

/** Build a file-level touched set from the current PR file list. */
export function touchedFromFilenames(filenames: readonly string[]): TouchedBetween {
  return touchedFromFiles(filenames.map((filename) => ({ filename })));
}

const TOUCH_HUNK_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

/** New-file lines covered by a unified patch hunk set (added + context lines). */
function touchedLinesForPatch(patch: string): Set<number> {
  const lines = new Set<number>();
  const raw = patch.split(/\r?\n/);
  let next = 0;
  let inHunk = false;
  for (const row of raw) {
    const hunk = TOUCH_HUNK_RE.exec(row);
    if (hunk) {
      next = Number.parseInt(hunk[1], 10);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (row.startsWith("+++") || row.startsWith("---")) continue;
    if (row.startsWith("+")) {
      if (Number.isSafeInteger(next) && next >= 1) lines.add(next);
      next += 1;
    } else if (row.startsWith("-")) {
      // Removed line: not a line in the new file.
    } else if (row.startsWith("\\")) {
      // "\ No newline at end of file": no line advance.
    } else {
      if (Number.isSafeInteger(next) && next >= 1) lines.add(next);
      next += 1;
    }
  }
  return lines;
}

/** Build a touched set from files with optional patches; patch hunks populate per-file lines. */
export function touchedFromFiles(files: readonly { filename: string; patch?: string }[]): TouchedBetween {
  const paths = new Set<string>();
  const lines = new Map<string, Set<number>>();
  for (const file of files) {
    const clean = file.filename.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!clean) continue;
    paths.add(clean);
    if (typeof file.patch === "string" && file.patch.trim()) {
      lines.set(clean, touchedLinesForPatch(file.patch));
    }
  }
  return lines.size > 0 ? { paths, lines } : { paths };
}

/** True when the commit range touched the finding's file and line. */
export function isFindingTouched(finding: Pick<ReviewFinding, "path" | "line">, touched: TouchedBetween): boolean {
  if (!touched.paths.has(finding.path)) return false;
  const perFile = touched.lines?.get(finding.path);
  if (!perFile) return true;
  if (perFile.size === 0) return true;
  return perFile.has(finding.line);
}

export interface ClassifiedBlockingFinding {
  prev: BlockingFinding;
  outcome: Exclude<BlockingFindingOutcome, "open_at_merge">;
  /** The current-review finding it repeated, when any. */
  matched?: BlockingFinding;
  fingerprint: string;
}

/**
 * Classify each previous blocking finding against the next review:
 * - `repeated`: still reported (same file, similar text);
 * - `fixed`: gone and the range touched its file and line;
 * - `dismissed`: gone and untouched;
 * - `unmatched`: no location, so touching cannot be decided.
 */
export function classifyBlockingFindings(
  prev: readonly BlockingFinding[],
  curr: readonly BlockingFinding[],
  touched: TouchedBetween
): ClassifiedBlockingFinding[] {
  return prev.map((before) => {
    const fingerprint = findingFingerprint(before.path, before.body);
    const matched = curr.find((after) => isSameBlockingFinding(before, after));
    if (matched) return { prev: before, outcome: "repeated" as const, matched, fingerprint };
    if (!before.path) return { prev: before, outcome: "unmatched" as const, fingerprint };
    return {
      prev: before,
      outcome: (isFindingTouched(before, touched) ? "fixed" : "dismissed") as "fixed" | "dismissed",
      fingerprint,
    };
  });
}

/**
 * Split the current review's 🟡 risks into blocking vs advisory for the
 * third-review rule. A risk still blocks when it carries structural proof
 * (`hasFindingProof`) or repeats an earlier finding the follow-up didn't
 * address (same-file similar-text match against any previous blocking
 * finding). A new risk without proof is advisory: still published, never a
 * status failure. Callers apply this only when `reviewRound >=
 * THIRD_REVIEW_ADVISORY_ROUND`; 🔴 findings never pass through here.
 */
export function partitionRisksForAdvisoryRule(
  currentRisks: readonly BlockingFinding[],
  previousBlocking: readonly BlockingFinding[]
): { blocking: BlockingFinding[]; advisory: BlockingFinding[] } {
  const blocking: BlockingFinding[] = [];
  const advisory: BlockingFinding[] = [];
  for (const curr of currentRisks) {
    if (hasFindingProof(curr.body)) {
      blocking.push(curr);
      continue;
    }
    const repeated = previousBlocking.some((prev) => isSameBlockingFinding(prev, curr));
    if (repeated) blocking.push(curr);
    else advisory.push(curr);
  }
  return { blocking, advisory };
}

/** One ledger row per previous-review blocking finding. */
export interface NewReviewFindingRow {
  forge: string;
  owner: string;
  repo: string;
  prNumber: number;
  severity: BlockingFindingSeverity;
  reviewerRunner: string;
  writerRunner: string;
  reviewRound: number;
  outcome: BlockingFindingOutcome;
  fingerprint: string;
  path: string;
  line: number;
  workerStatus?: string;
  workerReason?: string;
}

export interface ReviewFindingTotalsRow {
  runner: string;
  forge: string;
  severity: string;
  outcome: string;
  count: number;
}

export function normalizeFindingRunner(value: string | null | undefined): string {
  if (!value?.trim()) return "unknown";
  const stamped = runnerLabelForStamp(value);
  if (stamped !== "unknown") return stamped;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "opencode" || trimmed === "claude" || trimmed === "agy" || trimmed === "codex") return trimmed;
  return "unknown";
}

export function normalizeFindingForge(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase() === "github" ? "github" : "gitea";
}

export function normalizeFindingSeverity(value: string | null | undefined): string {
  const v = (value ?? "").trim().toLowerCase();
  return v === "bug" || v === "risk" ? v : "unknown";
}

export function normalizeFindingOutcome(value: string | null | undefined): string {
  return isBlockingFindingOutcome(value) ? value : "unmatched";
}

// ── Structured worker pushback ─────────────────────────────────────────────

export const FINDING_RESPONSE_STATUSES = ["fixed", "unchanged", "needs_maintainer"] as const;
export type FindingResponseStatus = (typeof FINDING_RESPONSE_STATUSES)[number];

export interface FindingResponseInput {
  finding?: unknown;
  fingerprint?: unknown;
  status?: unknown;
  reason?: unknown;
}

export const MAX_FINDING_RESPONSE_REASON_CHARS = 2000;

export interface FindingResponseSelector {
  fingerprint: string;
  path?: string;
  line?: number;
}

/** Split a worker `finding` answer into a ledger selector (path:line prefix, else bare fingerprint). */
export function parseFindingResponseSelector(finding: string): FindingResponseSelector {
  const raw = finding.trim();
  const match = /^\s*([^:\s][^:]*?)\s*:\s*(\d+)\s*:/.exec(raw);
  if (!match) return { fingerprint: raw };
  const path = match[1]?.trim() ?? "";
  const line = Number.parseInt(match[2] ?? "", 10);
  if (!path || !Number.isFinite(line)) return { fingerprint: raw };
  return { fingerprint: raw, path, line };
}

/** Ledger surface for persisting worker pushback (the full store satisfies this). */
export type FindingResponseLedger = Pick<import("./review_jobs.ts").ReviewJobStore, "recordFindingResponse">;

/** Forge-aware target for persisting worker pushback. `forge` is forwarded when known. */
export interface FindingResponseTarget {
  forge?: string;
  owner: string;
  repo: string;
  prNumber: number;
}

/** Persist buffered worker `finding_response` answers (fail-open per answer); returns the number recorded. */
export async function persistFindingResponses(
  responses: readonly { finding: string; status: string; reason: string }[],
  target: FindingResponseTarget,
  ledger: FindingResponseLedger | undefined,
  log?: (message: string) => void
): Promise<number> {
  if (!ledger || responses.length === 0) return 0;
  let recorded = 0;
  for (const response of responses) {
    const selector = parseFindingResponseSelector(response.finding);
    try {
      const ok = await ledger.recordFindingResponse({
        ...target,
        fingerprint: selector.fingerprint,
        ...(selector.path !== undefined ? { path: selector.path } : {}),
        ...(selector.line !== undefined ? { line: selector.line } : {}),
        status: response.status,
        reason: response.reason,
      });
      if (ok) recorded++;
      else log?.(`finding response unmatched: ${response.finding.slice(0, 120)}`);
    } catch (err) {
      log?.(`finding response unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return recorded;
}

export function validateFindingResponse(
  input: FindingResponseInput
): { ok: true; finding: string; status: FindingResponseStatus; reason: string } | { ok: false; error: string } {
  const rawFinding =
    typeof input.finding === "string" && input.finding.trim()
      ? input.finding.trim()
      : typeof input.fingerprint === "string"
        ? input.fingerprint.trim()
        : "";
  if (!rawFinding) return { ok: false, error: "finding (or fingerprint) is required" };
  if (input.status !== "fixed" && input.status !== "unchanged" && input.status !== "needs_maintainer") {
    return { ok: false, error: "status must be fixed, unchanged, or needs_maintainer" };
  }
  const reason = typeof input.reason === "string" ? input.reason.replaceAll("\0", "").trim() : "";
  if (reason.length > MAX_FINDING_RESPONSE_REASON_CHARS) {
    return { ok: false, error: `reason is too long (max ${MAX_FINDING_RESPONSE_REASON_CHARS} chars)` };
  }
  if ((input.status === "unchanged" || input.status === "needs_maintainer") && !reason) {
    return { ok: false, error: "reason is required when nothing changed" };
  }
  return { ok: true, finding: rawFinding, status: input.status, reason };
}

// ── Prior response attribution (Pi re-review reviewer context) ─────────────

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

/**
 * Attach a recorded worker answer to each eligible prior only when it can be
 * attributed to exactly one prior on the same forge, repository and PR.
 *
 * Rules (all fail-open to no response):
 * - coordinates must match (forge via {@link normalizeFindingForge}, owner,
 *   repo, PR number);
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
  const wantForge = normalizeFindingForge(coords.forge);
  const eligible = priors.filter((prior) => !prior.autoWithdrawn);
  const priorFingerprints = new Map<string, string>();
  for (const prior of eligible) {
    priorFingerprints.set(prior.key, findingFingerprint(prior.path ?? "", prior.text));
  }
  // Rows that could support a prior: same coordinates, recorded answer.
  const usable = rows.filter((row) => {
    if (normalizeFindingForge(row.forge) !== wantForge) return false;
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
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    rounds++;
  }
  return rounds;
}
