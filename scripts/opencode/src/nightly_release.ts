/**
 * Nightly release gate (jumi#1006).
 *
 * Push workflows build, probe, and push `sha-<SHA>` candidates but never
 * promote. This module holds the testable half of the nightly workflow; the
 * YAML in `.github/workflows/jumi-nightly-release.yml` just calls it:
 *
 * - HEAD already released → no-op.
 * - Both candidates must exist with a non-empty digest, build identifier, and
 *   revision for the target SHA (the baked identifier is describe-style and
 *   is never compared to the release version). Otherwise `inconclusive`.
 * - Before paid evals, `allocate-version` reconciles the semver plan
 *   against canonical GitHub/GHCR state and binds the tuple in step
 *   outputs; uncertainty stops before spend, but an absent GHCR
 *   version ref no longer holds — it goes to eval with its per-image
 *   admission state recorded. A half-finished release (a tag newer
 *   than the newest published Release, or a tuple tag with no Release)
 *   holds before anything else and writes nothing.
 * - Real-model Pi evals (`worker_eval.ts`, then `review_eval.ts`) run inside
 *   the tested candidate images with `--harness pi --pi-route pi-go-flash
 *   --trials 3` on public Go Flash at `max` with `FORGE=github`, over all
 *   shipped fixtures and both review halves.
 * - A fixture × half case passes when at least 2 of its 3 trials pass. The
 *   night passes only when every case passes, both eval commands exited 0,
 *   every record proves the nightly route/model/effort, every record carries
 *   complete provider allowance (explicit zero counts), and no record is
 *   inconclusive (that includes `budget-exhausted` / `budget-unmeasurable`).
 * - Pass → publication in order: recheck, reserve the annotated tag
 *   with its tuple, create/verify the GHCR version refs, create and
 *   read back the Release, then move `latest` (highest version only).
 *   Fail or inconclusive → no tag, no promotion, job fails.
 * - A manual `workflow_dispatch` with `skip_evals: true` skips the evals and
 *   releases HEAD's probed candidates like a passing night, when the actor is
 *   allowlisted (`RELEASE_OVERRIDE_ACTORS`, default `kirmanak`, bots never)
 *   and a reason is given. The release notes lead with the skip line and the
 *   rolling issue is commented on, never closed.
 * - A rolling `release-blocked` issue carries only structured fields (never
 *   model output, transcripts, or record free text).
 */

import { readFileSync, writeFileSync } from "node:fs";
import {
  gateEvidenceFromRow,
  NIGHTLY_PI_PROFILE,
  NIGHTLY_PI_ROUTE_NAME,
  type NightlyEvalEvidenceRow,
  type NightlyEvidenceFailure,
  type NightlyGateEvidence,
  nightlyEvidenceFailure,
} from "./nightly_gate_evidence.ts";

export {
  NIGHTLY_PI_CREDENTIAL_REF,
  NIGHTLY_PI_EFFORT,
  NIGHTLY_PI_ENDPOINT,
  NIGHTLY_PI_MODEL,
  NIGHTLY_PI_PAYER,
  NIGHTLY_PI_POOL,
  NIGHTLY_PI_PROFILE,
  NIGHTLY_PI_PROVIDER,
  NIGHTLY_PI_ROUTE_NAME,
  NIGHTLY_PI_SKU,
} from "./nightly_gate_evidence.ts";

import { getGhcrManifestState } from "./ghcr_manifest.ts";
import { checkPartialRelease } from "./partial_release.ts";
import { allocateForImages, allocationEvidence } from "./release_allocation_check.ts";
import { PROMOTE_DIGEST_RE, validateGatePublicationBinding } from "./release_publication.ts";

export { PROMOTE_DIGEST_RE, validateGatePublicationBinding };

/** Default budget (USD) when the `EVAL_BUDGET_USD` repo variable is unset. */
export const NIGHTLY_EVAL_BUDGET_DEFAULT = 1;

/** Catalog file content the nightly workflow writes for `JUMI_PI_PROFILES_FILE`. */
export function defaultNightlyPiCatalog(): Record<string, typeof NIGHTLY_PI_PROFILE> {
  return { [NIGHTLY_PI_ROUTE_NAME]: NIGHTLY_PI_PROFILE };
}

/** Budget for `--budget-usd` from the `EVAL_BUDGET_USD` repo variable (default 1). */
export function nightlyBudgetFromEnv(env: Record<string, string | undefined> = process.env): number {
  const raw = env.EVAL_BUDGET_USD?.trim() ?? "";
  if (!raw) return NIGHTLY_EVAL_BUDGET_DEFAULT;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid EVAL_BUDGET_USD ${JSON.stringify(raw)} (want a number > 0)`);
  }
  return value;
}

export type NightlyOutcome = "pass" | "fail" | "inconclusive";

export type NightlyReasonCategory =
  | "all-pass"
  | "head-released"
  | "missing-candidate"
  | "version-mismatch"
  | "case-failed"
  | "inconclusive-record"
  | "missing-case"
  | "budget-exhausted"
  | "budget-unmeasurable"
  | NightlyEvidenceFailure
  | "eval-execution";

export interface NightlyCandidate {
  digest: string;
  version: string;
  revision: string;
}

/** Minimal trial shape shared by worker and review eval records. */
export interface GateRecord extends NightlyGateEvidence {
  caseKey: string;
  trial: number;
  verdict: "pass" | "fail" | "inconclusive";
  inconclusiveReason?: string;
}

export interface CaseResult {
  caseKey: string;
  passes: number;
  total: number;
  passed: boolean;
}

export interface GateEvaluation {
  outcome: NightlyOutcome;
  reasonCategory: NightlyReasonCategory;
  cases: CaseResult[];
}

/** Case key for one fixture × half: `worker/<fixture>/single`, `review/<fixture>/<half>`. */
export function evalCaseKey(evalKind: "worker" | "review", fixture: string, half?: string): string {
  const kind = evalKind === "worker" ? "worker" : "review";
  const name = fixture.trim();
  const part = kind === "worker" ? "single" : (half ?? "").trim() || "unknown";
  return `${kind}/${name}/${part}`;
}

/** Normalize worker eval rows (no halves) into gate records. */
export function workerRecordsToGate(
  rows: Array<
    {
      fixture: string;
      trial: number;
      verdict: GateRecord["verdict"];
      inconclusiveReason?: string;
    } & NightlyEvalEvidenceRow
  >
): GateRecord[] {
  return rows.map((row) => ({
    caseKey: evalCaseKey("worker", row.fixture),
    trial: row.trial,
    verdict: row.verdict,
    ...(row.inconclusiveReason ? { inconclusiveReason: row.inconclusiveReason } : {}),
    ...gateEvidenceFromRow(row),
  }));
}

/** Normalize review eval rows (defective + repaired halves) into gate records. */
export function reviewRecordsToGate(
  rows: Array<
    {
      fixture: string;
      half: string;
      trial: number;
      verdict: GateRecord["verdict"];
      inconclusiveReason?: string;
    } & NightlyEvalEvidenceRow
  >
): GateRecord[] {
  return rows.map((row) => ({
    caseKey: evalCaseKey("review", row.fixture, row.half),
    trial: row.trial,
    verdict: row.verdict,
    ...(row.inconclusiveReason ? { inconclusiveReason: row.inconclusiveReason } : {}),
    ...gateEvidenceFromRow(row),
  }));
}

/** HEAD is already released when the latest tag peels to the same commit. */
export function isHeadReleased(headSha: string, latestTagSha: string | null): boolean {
  if (!latestTagSha) return false;
  return headSha.trim().toLowerCase() === latestTagSha.trim().toLowerCase();
}

/** Map one inconclusive reason to its budget category (or a generic eval reason). */
export function categorizeInconclusive(reason: string | undefined): NightlyReasonCategory {
  const text = (reason ?? "").toLowerCase();
  if (text.includes("budget-exhausted")) return "budget-exhausted";
  if (text.includes("budget-unmeasurable")) return "budget-unmeasurable";
  return "inconclusive-record";
}

export function checkCandidates(opts: {
  headSha: string;
  expectedVersion?: string;
  reviewer: NightlyCandidate | null;
  worker: NightlyCandidate | null;
}): { ok: true } | { ok: false; reason: NightlyReasonCategory; detail: string } {
  const head = opts.headSha.trim().toLowerCase();
  for (const [name, candidate] of [
    ["reviewer", opts.reviewer],
    ["worker", opts.worker],
  ] as const) {
    if (!candidate || !candidate.digest.trim() || !candidate.version.trim() || !candidate.revision.trim()) {
      return { ok: false, reason: "missing-candidate", detail: `missing ${name} candidate for ${head}` };
    }
    // Candidates carry a describe-style build identifier, not the release
    // version: only the revision must match the target SHA. The tested
    // digests are promoted unchanged (no rebuild, no relabel).
    if (candidate.revision.trim().toLowerCase() !== head) {
      return {
        ok: false,
        reason: "version-mismatch",
        detail: `${name} candidate revision ${candidate.revision.trim()} != HEAD ${head}`,
      };
    }
  }
  return { ok: true };
}

/** Group trials by case key, sorted by trial for determinism. */
export function groupGateRecords(records: GateRecord[]): Map<string, GateRecord[]> {
  const groups = new Map<string, GateRecord[]>();
  for (const record of records) {
    const list = groups.get(record.caseKey) ?? [];
    list.push(record);
    groups.set(record.caseKey, list);
  }
  for (const list of groups.values()) list.sort((a, b) => a.trial - b.trial);
  return groups;
}

/** One case passes when at least 2 of exactly 3 trials pass. */
export function casePasses(trials: GateRecord[]): { passes: number; total: number; passed: boolean } {
  const passes = trials.filter((trial) => trial.verdict === "pass").length;
  return { passes, total: trials.length, passed: trials.length === 3 && passes >= 2 };
}

/**
 * Gate over normalized eval records. Any `inconclusive` verdict, failed eval
 * invocation, missing/mismatched route evidence, or unknown spend holds the
 * release (budget-exhausted and budget-unmeasurable included). When
 * `expectedCases` is given, a missing case is inconclusive, never a pass.
 */
export function evaluateGate(
  records: GateRecord[],
  expectedCases?: readonly string[],
  opts?: { workerExit?: number; reviewExit?: number }
): GateEvaluation {
  const groups = groupGateRecords(records);
  const cases: CaseResult[] = [...groups.entries()].map(([caseKey, trials]) => {
    const { passes, total, passed } = casePasses(trials);
    return { caseKey, passes, total, passed };
  });
  const missing = (expectedCases ?? []).filter((key) => !groups.has(key));
  for (const key of missing) cases.push({ caseKey: key, passes: 0, total: 0, passed: false });
  cases.sort((a, b) => (a.caseKey < b.caseKey ? -1 : 1));
  if ((opts?.workerExit ?? 0) !== 0 || (opts?.reviewExit ?? 0) !== 0) {
    return { outcome: "inconclusive", reasonCategory: "eval-execution", cases };
  }
  if (missing.length > 0) return { outcome: "inconclusive", reasonCategory: "missing-case", cases };
  const inconclusive = records.find((record) => record.verdict === "inconclusive");
  if (inconclusive) {
    return { outcome: "inconclusive", reasonCategory: categorizeInconclusive(inconclusive.inconclusiveReason), cases };
  }
  if (cases.length === 0) return { outcome: "inconclusive", reasonCategory: "missing-case", cases };
  const evidenceFailure = nightlyEvidenceFailure(records);
  if (evidenceFailure) return { outcome: "inconclusive", reasonCategory: evidenceFailure, cases };
  if (cases.some((entry) => !entry.passed)) return { outcome: "fail", reasonCategory: "case-failed", cases };
  return { outcome: "pass", reasonCategory: "all-pass", cases };
}

/** Fail and inconclusive leave tags untouched; only a pass tags and promotes. */
export function shouldTagAndPromote(outcome: NightlyOutcome): boolean {
  return outcome === "pass";
}

export interface FailingCase {
  caseKey: string;
  passes: number;
  total: number;
}

/**
 * Structured issue body only: outcome, reason, version, commit range, tested
 * digests, per-case pass counts, and the run link. Never carries model
 * output, transcripts, or record free text (no assertions, markdown, spend,
 * usage, or reasons beyond the category).
 */
export function buildReleaseBlockedBody(opts: {
  outcome: Exclude<NightlyOutcome, "pass">;
  reasonCategory: NightlyReasonCategory;
  version: string;
  headSha: string;
  baseTag: string | null;
  reviewerDigest: string;
  workerDigest: string;
  failingCases: FailingCase[];
  runUrl: string;
}): string {
  const lines = [
    `outcome: ${opts.outcome}`,
    `reason: ${opts.reasonCategory}`,
    `version: ${opts.version}`,
    `head: ${opts.headSha.trim().toLowerCase()}`,
    `range: ${opts.baseTag ?? "(none)"}..${opts.headSha.trim().toLowerCase()}`,
    `reviewer-digest: ${opts.reviewerDigest.trim()}`,
    `worker-digest: ${opts.workerDigest.trim()}`,
    `run: ${opts.runUrl.trim()}`,
    "cases:",
  ];
  const sorted = [...opts.failingCases].sort((a, b) => (a.caseKey < b.caseKey ? -1 : 1));
  if (sorted.length === 0) lines.push("- none");
  for (const entry of sorted) lines.push(`- ${entry.caseKey}: ${entry.passes}/${entry.total} passed`);
  return `${lines.join("\n")}\n`;
}

/** Parse the structured body back (round-trip check; free text never appears). */
export function parseReleaseBlockedBody(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of body.split("\n")) {
    const match = /^(outcome|reason|version|head|range|reviewer-digest|worker-digest|run):\s*(.*)$/.exec(line.trim());
    if (match) out[match[1]] = match[2].trim();
  }
  return out;
}

/**
 * Compose the rolling-issue body from a finished evaluation: outcome and
 * reason come from the gate, failing cases from the cases that did not pass.
 * Structured fields only, never record free text.
 */
export function issueBodyFromEvaluation(opts: {
  evaluated: GateEvaluation;
  version: string;
  headSha: string;
  baseTag: string | null;
  reviewerDigest: string;
  workerDigest: string;
  runUrl: string;
}): string {
  if (opts.evaluated.outcome === "pass") throw new Error("issue-body needs a failing evaluation");
  return buildReleaseBlockedBody({
    outcome: opts.evaluated.outcome,
    reasonCategory: opts.evaluated.reasonCategory,
    version: opts.version,
    headSha: opts.headSha,
    baseTag: opts.baseTag,
    reviewerDigest: opts.reviewerDigest,
    workerDigest: opts.workerDigest,
    failingCases: opts.evaluated.cases
      .filter((entry) => !entry.passed)
      .map((entry) => ({ caseKey: entry.caseKey, passes: entry.passes, total: entry.total })),
    runUrl: opts.runUrl,
  });
}

/** Labels per outcome: fail is picked up by Jumi (`jumi` + `no-automerge`); inconclusive is maintainer-only. */
export function labelsForOutcome(outcome: NightlyOutcome): string[] {
  if (outcome === "fail") return ["release-blocked", "jumi", "no-automerge"];
  if (outcome === "inconclusive") return ["release-blocked"];
  return [];
}

/** Rolling-issue action: one open `release-blocked` issue at a time. */
export function decideIssueAction(opts: {
  outcome: NightlyOutcome;
  existingOpen: boolean;
}): "open" | "comment" | "close" | "none" {
  if (opts.outcome === "pass") return opts.existingOpen ? "close" : "none";
  return opts.existingOpen ? "comment" : "open";
}

/** Default allowlist for the manual eval-skip override (`RELEASE_OVERRIDE_ACTORS` repo variable). */
export const OVERRIDE_ACTORS_DEFAULT = "kirmanak";

/** Parse the `RELEASE_OVERRIDE_ACTORS` repo variable (comma-separated logins). */
export function parseOverrideActors(raw: string | undefined | null): string[] {
  return (raw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** Allowlist in force: the variable, or the default when it is unset or empty. */
export function overrideActors(raw: string | undefined | null): string[] {
  const parsed = parseOverrideActors(raw);
  return parsed.length > 0 ? parsed : [OVERRIDE_ACTORS_DEFAULT];
}

/** Bots can never skip evals, whatever the allowlist says. */
export function isBotActor(actor: string, actorType?: string): boolean {
  if ((actorType ?? "").trim().toLowerCase() === "bot") return true;
  return /\[bot\]$/i.test(actor.trim());
}

/** Case-insensitive allowlist check; bots are refused before it is consulted. */
export function isOverrideActorAllowed(
  actor: string,
  allowlistRaw: string | undefined | null,
  actorType?: string
): boolean {
  const login = actor.trim();
  if (!login || isBotActor(login, actorType)) return false;
  const allowed = new Set(overrideActors(allowlistRaw).map((entry) => entry.toLowerCase()));
  return allowed.has(login.toLowerCase());
}

export type EvalSkipValidation =
  { ok: true; skipped: boolean; actor?: string; reason?: string } | { ok: false; message: string };

/**
 * Gate the manual eval skip: without `skip` the night runs as usual; with it
 * the actor must be allowlisted (never a bot) and the reason non-empty.
 * The workflow runs this before anything is tagged.
 */
export function validateEvalSkipOverride(opts: {
  skip: boolean;
  actor: string;
  actorType?: string;
  allowlistRaw?: string | null;
  reason?: string;
}): EvalSkipValidation {
  if (!opts.skip) return { ok: true, skipped: false };
  const actor = opts.actor.trim();
  const reason = opts.reason ?? "";
  if (!actor) return { ok: false, message: "eval skip refused: no actor" };
  if (isBotActor(actor, opts.actorType)) return { ok: false, message: `eval skip refused for bot actor ${actor}` };
  if (!reason.trim()) return { ok: false, message: "eval skip needs a non-empty reason" };
  if (!isOverrideActorAllowed(actor, opts.allowlistRaw, opts.actorType)) {
    return { ok: false, message: `eval skip refused for actor ${actor}: not in RELEASE_OVERRIDE_ACTORS` };
  }
  return { ok: true, skipped: true, actor, reason };
}

/** First line of an override release's notes: who skipped the evals and why, verbatim. */
export function buildOverrideReleasePrefix(actor: string, reason: string): string {
  return `Evals skipped by @${actor.trim()}: ${reason}`;
}

/** Override release notes: the skip line first, then the usual contract body. */
export function withOverrideNote(body: string, actor: string, reason: string): string {
  return `${buildOverrideReleasePrefix(actor, reason)}\n\n${body}`;
}

/** Override comment on the rolling issue: links the release, and the issue stays open. */
export function buildOverrideIssueComment(opts: {
  version: string;
  headSha: string;
  actor: string;
  reason: string;
  runUrl: string;
}): string {
  return (
    `Override release: ${opts.version} for ${opts.headSha.trim().toLowerCase()} ` +
    `by @${opts.actor.trim()}: ${opts.reason}\nrun: ${opts.runUrl.trim()}\n`
  );
}

/** An override never opens or closes the rolling issue: comment when one is open. */
export function decideOverrideIssueAction(existingOpen: boolean): "comment" | "none" {
  return existingOpen ? "comment" : "none";
}

/** Commit-status contexts the push image workflows post once every probe passes. */
export const CANDIDATE_STATUS_CONTEXTS = {
  reviewer: "jumi/candidate-reviewer",
  worker: "jumi/candidate-worker",
} as const;

export interface CandidateImage {
  digest: string;
  version: string;
}

/**
 * Resolve both probed candidates from the commit statuses attached to HEAD.
 * Each push workflow posts its own context (`digest=<d> version=<v>`) after
 * every probe passes; anything else (missing, non-success, unparsable) means
 * the night is inconclusive, never a pass. The statuses are already bound to
 * the queried SHA, so no separate revision check is needed.
 */
export function resolveCandidatesFromStatuses(
  statuses: Array<{ context: string; state: string; description: string }>
): { ok: true; reviewer: CandidateImage; worker: CandidateImage } | { ok: false; detail: string } {
  const images: Record<"reviewer" | "worker", CandidateImage | null> = { reviewer: null, worker: null };
  for (const name of ["reviewer", "worker"] as const) {
    const status = statuses.find((entry) => entry.context === CANDIDATE_STATUS_CONTEXTS[name]);
    if (!status) return { ok: false, detail: `missing ${CANDIDATE_STATUS_CONTEXTS[name]} status` };
    if (status.state !== "success") {
      return { ok: false, detail: `${CANDIDATE_STATUS_CONTEXTS[name]} state is ${status.state || "(empty)"}` };
    }
    const digest = /digest=(\S+)/.exec(status.description)?.[1] ?? "";
    const version = /version=(\S+)/.exec(status.description)?.[1] ?? "";
    if (!digest || !version) {
      return { ok: false, detail: `${CANDIDATE_STATUS_CONTEXTS[name]} description is not "digest=<d> version=<v>"` };
    }
    images[name] = { digest, version };
  }
  return { ok: true, reviewer: images.reviewer as CandidateImage, worker: images.worker as CandidateImage };
}

export interface PromoteImageRefs {
  image: string;
  digest: string;
  source: string;
  versionTag: string;
  latestTag: string;
}

/** Build registry refs from the gate's digests without bash string slicing. */
export function buildPromoteRefs(opts: {
  reviewerImage: string;
  reviewerDigest: string;
  workerImage: string;
  workerDigest: string;
  version: string;
}): { reviewer: PromoteImageRefs; worker: PromoteImageRefs } {
  const version = opts.version.trim();
  if (!version) throw new Error("version-refs needs a non-empty version");
  const make = (name: string, image: string, digest: string): PromoteImageRefs => {
    const trimmedImage = image.trim();
    const trimmedDigest = digest.trim();
    if (!trimmedImage) throw new Error(`version-refs needs a non-empty ${name} image`);
    if (!PROMOTE_DIGEST_RE.test(trimmedDigest)) {
      throw new Error(`invalid ${name} digest ${JSON.stringify(digest)} (want sha256:<64 hex>)`);
    }
    return {
      image: trimmedImage,
      digest: trimmedDigest,
      source: `${trimmedImage}@${trimmedDigest}`,
      versionTag: `${trimmedImage}:${version}`,
      latestTag: `${trimmedImage}:latest`,
    };
  };
  return {
    reviewer: make("reviewer", opts.reviewerImage, opts.reviewerDigest),
    worker: make("worker", opts.workerImage, opts.workerDigest),
  };
}

/**
 * Expected gate cases for a full night: every shipped worker fixture plus
 * every shipped review fixture in both halves.
 */
export function expectedCaseKeys(workerFixtures: readonly string[], reviewFixtures: readonly string[]): string[] {
  const keys = workerFixtures.map((fixture) => evalCaseKey("worker", fixture));
  for (const fixture of reviewFixtures) {
    keys.push(evalCaseKey("review", fixture, "defective"), evalCaseKey("review", fixture, "repaired"));
  }
  return keys.sort();
}

/** Normalize raw worker + review eval JSONL rows into gate records. */
export function normalizeEvalRecords(
  workerRows: Array<
    {
      fixture: string;
      trial: number;
      verdict: GateRecord["verdict"];
      inconclusiveReason?: string;
    } & NightlyEvalEvidenceRow
  >,
  reviewRows: Array<
    {
      fixture: string;
      half: string;
      trial: number;
      verdict: GateRecord["verdict"];
      inconclusiveReason?: string;
    } & NightlyEvalEvidenceRow
  >
): GateRecord[] {
  return [...workerRecordsToGate(workerRows), ...reviewRecordsToGate(reviewRows)];
}

/** Which workflow files reference the `release` environment (nightly only). */
export function workflowsReferencingReleaseEnv(files: Record<string, string>): string[] {
  const names: string[] = [];
  for (const [name, text] of Object.entries(files)) {
    if (/environment\s*:\s*['"]?release['"]?/.test(text)) names.push(name);
  }
  return names.sort();
}

/**
 * The `schedule` event drops queued jobs under top-of-hour load, so the nightly
 * release must not run on minute `0` (or every minute via `*`).
 */
export function isSafeNightlyCron(cron: string): boolean {
  const minute = cron.trim().split(/\s+/)[0] ?? "";
  return minute !== "" && minute !== "0" && minute !== "*";
}

type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

function githubHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "jumi",
  };
}

export interface GitHubIssueRef {
  number: number;
  state: string;
}

/** Open `release-blocked` issues for this repo (rolling issue: at most one). */
export async function findOpenReleaseBlockedIssues(opts: {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  fetchImpl?: FetchImpl;
}): Promise<GitHubIssueRef[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = opts.apiUrl.replace(/\/+$/, "");
  const url =
    `${base}/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}` +
    `/issues?state=open&labels=release-blocked&per_page=100`;
  const res = await fetchImpl(url, { headers: githubHeaders(opts.token) });
  const text = await res.text().catch(() => "");
  if (res.status !== 200) throw new Error(`GitHub API GET issues → ${res.status}: ${text.slice(0, 200)}`);
  const parsed = JSON.parse(text) as Array<{ number?: number; state?: string }>;
  return parsed
    .filter((issue) => typeof issue.number === "number")
    .map((issue) => ({ number: issue.number as number, state: issue.state ?? "open" }));
}

/** Latest GitHub release tag name (null when no release exists yet). */
export async function getLatestReleaseTag(opts: {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  fetchImpl?: FetchImpl;
}): Promise<string | null> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = opts.apiUrl.replace(/\/+$/, "");
  const url = `${base}/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}` + `/releases/latest`;
  const res = await fetchImpl(url, { headers: githubHeaders(opts.token) });
  if (res.status === 404) return null;
  const text = await res.text().catch(() => "");
  if (res.status !== 200) throw new Error(`GitHub API GET releases/latest → ${res.status} (${text.length} bytes)`);
  const parsed = JSON.parse(text) as { tag_name?: string };
  return typeof parsed.tag_name === "string" && parsed.tag_name ? parsed.tag_name : null;
}

/** Combined commit status states for one SHA, keyed by context. */
export async function getCommitStatusStates(opts: {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  sha: string;
  fetchImpl?: FetchImpl;
}): Promise<Array<{ context: string; state: string; description: string }>> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = opts.apiUrl.replace(/\/+$/, "");
  const url =
    `${base}/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}` +
    `/commits/${encodeURIComponent(opts.sha)}/status`;
  const res = await fetchImpl(url, { headers: githubHeaders(opts.token) });
  const text = await res.text().catch(() => "");
  if (res.status !== 200) throw new Error(`GitHub API GET commit status → ${res.status}: ${text.slice(0, 200)}`);
  const parsed = JSON.parse(text) as { statuses?: Array<{ context?: string; state?: string; description?: string }> };
  return (parsed.statuses ?? []).map((status) => ({
    context: status.context ?? "",
    state: status.state ?? "",
    description: status.description ?? "",
  }));
}

/** Open the rolling `release-blocked` issue with structured fields only. */
export async function createReleaseBlockedIssue(opts: {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  title: string;
  body: string;
  labels: string[];
  fetchImpl?: FetchImpl;
}): Promise<{ number: number }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = opts.apiUrl.replace(/\/+$/, "");
  const url = `${base}/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}/issues`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: githubHeaders(opts.token),
    body: JSON.stringify({ title: opts.title, body: opts.body, labels: opts.labels }),
  });
  const text = await res.text().catch(() => "");
  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`GitHub API POST issues → ${res.status}: ${text.slice(0, 200)}`);
  }
  const parsed = JSON.parse(text) as { number?: number };
  if (typeof parsed.number !== "number") throw new Error("GitHub API POST issues did not return a number");
  return { number: parsed.number };
}

/** Comment on the open rolling issue (later failing nights comment instead of opening). */
export async function commentReleaseBlockedIssue(opts: {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  issueNumber: number;
  body: string;
  fetchImpl?: FetchImpl;
}): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = opts.apiUrl.replace(/\/+$/, "");
  const url =
    `${base}/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}` +
    `/issues/${opts.issueNumber}/comments`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: githubHeaders(opts.token),
    body: JSON.stringify({ body: opts.body }),
  });
  const text = await res.text().catch(() => "");
  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`GitHub API POST issue comment → ${res.status}: ${text.slice(0, 200)}`);
  }
}

/** Close the rolling issue when the next passing night ships the release. */
export async function closeReleaseBlockedIssue(opts: {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  issueNumber: number;
  body: string;
  fetchImpl?: FetchImpl;
}): Promise<void> {
  await commentReleaseBlockedIssue(opts);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = opts.apiUrl.replace(/\/+$/, "");
  const url =
    `${base}/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}` + `/issues/${opts.issueNumber}`;
  const res = await fetchImpl(url, {
    method: "PATCH",
    headers: githubHeaders(opts.token),
    body: JSON.stringify({ state: "closed" }),
  });
  const text = await res.text().catch(() => "");
  if (res.status !== 200) throw new Error(`GitHub API PATCH issue → ${res.status}: ${text.slice(0, 200)}`);
}

function readApiEnv(): { apiUrl: string; token: string; owner: string; repo: string } {
  const apiUrl = process.env.GITHUB_API_URL || "https://api.github.com";
  const token = process.env.GITHUB_TOKEN ?? "";
  const repository = process.env.GITHUB_REPOSITORY ?? "";
  if (!token) throw new Error("issue API needs GITHUB_TOKEN");
  const [owner, repo] = repository.split("/");
  if (!owner || !repo) throw new Error("issue API needs GITHUB_REPOSITORY as owner/repo");
  return { apiUrl, token, owner, repo };
}

function readBodyFile(flag: string, args: string[]): string {
  const idx = args.indexOf(flag);
  if (idx < 0 || idx + 1 >= args.length) throw new Error(`${flag} <path> is required`);
  return readFileSync(args[idx + 1], "utf8");
}

async function main(args: string[]): Promise<void> {
  const command = args[0] ?? "help";
  if (command === "budget") {
    process.stdout.write(`${nightlyBudgetFromEnv()}\n`);
    return;
  }
  if (command === "pi-catalog") {
    process.stdout.write(`${JSON.stringify(defaultNightlyPiCatalog(), null, 2)}\n`);
    return;
  }
  if (command === "is-head-released") {
    const head = args[1] ?? process.env.GITHUB_SHA ?? "";
    const tag = args[2] ?? process.env.LATEST_TAG_SHA ?? "";
    if (!head) throw new Error("is-head-released needs <head-sha> (or GITHUB_SHA)");
    process.stdout.write(`${isHeadReleased(head, tag || null) ? "yes" : "no"}\n`);
    return;
  }
  if (command === "check-candidates") {
    const get = (flag: string): string => {
      const idx = args.indexOf(flag);
      if (idx < 0 || idx + 1 >= args.length) throw new Error(`check-candidates needs ${flag} <value>`);
      return args[idx + 1];
    };
    const checked = checkCandidates({
      headSha: get("--head-sha"),
      expectedVersion: get("--expected-version"),
      reviewer: {
        digest: get("--reviewer-digest"),
        version: get("--reviewer-version"),
        revision: get("--reviewer-revision"),
      },
      worker: {
        digest: get("--worker-digest"),
        version: get("--worker-version"),
        revision: get("--worker-revision"),
      },
    });
    if (!checked.ok) {
      process.stderr.write(`${checked.reason}: ${checked.detail}\n`);
      process.exit(2);
    }
    process.stdout.write("ok\n");
    return;
  }
  if (command === "check-publication-binding") {
    const get = (flag: string): string => {
      const idx = args.indexOf(flag);
      if (idx < 0 || idx + 1 >= args.length) throw new Error(`check-publication-binding needs ${flag} <value>`);
      return args[idx + 1];
    };
    const checked = validateGatePublicationBinding({
      targetSha: get("--target-sha"),
      version: get("--version"),
      reviewerDigest: get("--reviewer-digest"),
      workerDigest: get("--worker-digest"),
      reviewerCandidateDigest: get("--candidate-reviewer-digest"),
      workerCandidateDigest: get("--candidate-worker-digest"),
    });
    if (!checked.ok) {
      process.stderr.write(`${checked.reason}: ${checked.detail}\n`);
      process.exit(2);
    }
    process.stdout.write("ok\n");
    return;
  }
  if (command === "evaluate") {
    const idx = args.indexOf("--results");
    if (idx < 0 || idx + 1 >= args.length) throw new Error("evaluate needs --results <jsonl> [--expected <csv>]");
    const text = readFileSync(args[idx + 1], "utf8");
    const records: GateRecord[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = JSON.parse(trimmed) as {
        caseKey?: string;
        verdict?: string;
        trial?: number;
        inconclusiveReason?: string;
      } & NightlyEvalEvidenceRow;
      if (
        !parsed.caseKey ||
        (parsed.verdict !== "pass" && parsed.verdict !== "fail" && parsed.verdict !== "inconclusive")
      ) {
        throw new Error("evaluate results need {caseKey, verdict: pass|fail|inconclusive, trial}");
      }
      records.push({
        caseKey: parsed.caseKey,
        trial: typeof parsed.trial === "number" ? parsed.trial : 0,
        verdict: parsed.verdict,
        ...(parsed.inconclusiveReason ? { inconclusiveReason: parsed.inconclusiveReason } : {}),
        ...gateEvidenceFromRow(parsed),
      });
    }
    const expectedIdx = args.indexOf("--expected");
    const expected =
      expectedIdx >= 0 && expectedIdx + 1 < args.length
        ? args[expectedIdx + 1]
            .split(",")
            .map((part) => part.trim())
            .filter(Boolean)
        : undefined;
    const exitCode = (flag: string): number | undefined => {
      const at = args.indexOf(flag);
      if (at < 0) return undefined;
      const raw = args[at + 1];
      if (raw === undefined || raw.trim() === "" || !Number.isInteger(Number(raw))) {
        throw new Error(`evaluate needs ${flag} <integer>`);
      }
      return Number(raw);
    };
    const workerExit = exitCode("--worker-exit");
    const reviewExit = exitCode("--review-exit");
    const result = evaluateGate(records, expected, {
      ...(workerExit !== undefined ? { workerExit } : {}),
      ...(reviewExit !== undefined ? { reviewExit } : {}),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(result.outcome === "pass" ? 0 : 1);
    return;
  }
  if (command === "labels") {
    const outcome = args[1] as NightlyOutcome;
    if (outcome !== "pass" && outcome !== "fail" && outcome !== "inconclusive") {
      throw new Error("labels needs <pass|fail|inconclusive>");
    }
    for (const label of labelsForOutcome(outcome)) process.stdout.write(`${label}\n`);
    return;
  }
  if (command === "issue-action") {
    const outcome = args[1] as NightlyOutcome;
    const existing = args[2] === "open";
    if (outcome !== "pass" && outcome !== "fail" && outcome !== "inconclusive") {
      throw new Error("issue-action needs <pass|fail|inconclusive> <open|absent>");
    }
    process.stdout.write(`${decideIssueAction({ outcome, existingOpen: existing })}\n`);
    return;
  }
  if (command === "check-override") {
    const get = (flag: string): string | undefined => {
      const idx = args.indexOf(flag);
      return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
    };
    const skipRaw = (get("--skip") ?? "true").trim().toLowerCase();
    const skip = skipRaw !== "false" && skipRaw !== "0" && skipRaw !== "";
    const validated = validateEvalSkipOverride({
      skip,
      actor: get("--actor") ?? "",
      actorType: get("--actor-type"),
      allowlistRaw: get("--allowlist"),
      reason: get("--reason") ?? "",
    });
    if (!validated.ok) {
      process.stderr.write(`${validated.message}\n`);
      process.exit(2);
    }
    process.stdout.write("ok\n");
    return;
  }
  if (command === "override-comment") {
    const get = (flag: string): string => {
      const idx = args.indexOf(flag);
      if (idx < 0 || idx + 1 >= args.length) throw new Error(`override-comment needs ${flag} <value>`);
      return args[idx + 1];
    };
    writeFileSync(
      get("--out"),
      buildOverrideIssueComment({
        version: get("--version"),
        headSha: get("--head-sha"),
        actor: get("--actor"),
        reason: get("--reason"),
        runUrl: get("--run-url"),
      })
    );
    return;
  }
  if (command === "override-issue-action") {
    const existing = args[1];
    if (existing !== "open" && existing !== "absent") {
      throw new Error("override-issue-action needs <open|absent>");
    }
    process.stdout.write(`${decideOverrideIssueAction(existing === "open")}\n`);
    return;
  }
  if (command === "normalize") {
    const get = (flag: string): string => {
      const idx = args.indexOf(flag);
      if (idx < 0 || idx + 1 >= args.length) throw new Error(`normalize needs ${flag} <path>`);
      return args[idx + 1];
    };
    const parseRows = (path: string): Array<Record<string, unknown>> => {
      const rows: Array<Record<string, unknown>> = [];
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch {
        // An eval that crashed before writing any record leaves no file;
        // that is zero rows, so `evaluate --expected` reports missing-case
        // (inconclusive), never a pass.
        return rows;
      }
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        rows.push(JSON.parse(trimmed) as Record<string, unknown>);
      }
      return rows;
    };
    const workerRows = parseRows(get("--worker")).map((row) => ({
      fixture: String(row.fixture ?? ""),
      trial: typeof row.trial === "number" ? row.trial : 0,
      verdict: row.verdict as GateRecord["verdict"],
      ...(typeof row.inconclusiveReason === "string" ? { inconclusiveReason: row.inconclusiveReason } : {}),
      ...gateEvidenceFromRow(row),
    }));
    const reviewRows = parseRows(get("--review")).map((row) => ({
      fixture: String(row.fixture ?? ""),
      half: String(row.half ?? ""),
      trial: typeof row.trial === "number" ? row.trial : 0,
      verdict: row.verdict as GateRecord["verdict"],
      ...(typeof row.inconclusiveReason === "string" ? { inconclusiveReason: row.inconclusiveReason } : {}),
      ...gateEvidenceFromRow(row),
    }));
    const records = normalizeEvalRecords(workerRows, reviewRows);
    const lines = records.map((record) => JSON.stringify(record));
    writeFileSync(get("--out"), `${lines.join("\n")}\n`);
    return;
  }
  if (command === "expected") {
    const { listWorkerEvalFixtures } = await import("./worker_eval.ts");
    const { listReviewEvalFixtures } = await import("./review_eval.ts");
    process.stdout.write(
      `${expectedCaseKeys(await listWorkerEvalFixtures(), await listReviewEvalFixtures()).join(",")}\n`
    );
    return;
  }
  if (command === "version-refs") {
    const get = (flag: string): string => {
      const idx = args.indexOf(flag);
      if (idx < 0 || idx + 1 >= args.length) throw new Error(`version-refs needs ${flag} <value>`);
      return args[idx + 1];
    };
    const refs = buildPromoteRefs({
      reviewerImage: get("--reviewer-image"),
      reviewerDigest: get("--reviewer-digest"),
      workerImage: get("--worker-image"),
      workerDigest: get("--worker-digest"),
      version: get("--version"),
    });
    process.stdout.write(`${JSON.stringify(refs, null, 2)}\n`);
    return;
  }
  if (command === "partial-release-check") {
    const get = (flag: string): string => {
      const idx = args.indexOf(flag);
      if (idx < 0 || idx + 1 >= args.length) throw new Error(`partial-release-check needs ${flag} <value>`);
      return args[idx + 1];
    };
    const env = readApiEnv();
    const outcome = await checkPartialRelease({
      reviewerImage: get("--reviewer-image"),
      workerImage: get("--worker-image"),
      ...env,
      ghcrBaseUrl: process.env.GHCR_API_URL || undefined,
      ghcrActor: process.env.GITHUB_ACTOR || undefined,
    });
    if (outcome.kind === "unknown") {
      process.stderr.write(`partial-release-check unknown: ${outcome.detail}\n`);
      process.exit(2);
    }
    process.stdout.write(`${JSON.stringify(outcome)}\n`);
    return;
  }
  if (command === "allocate-version") {
    const get = (flag: string): string => {
      const idx = args.indexOf(flag);
      if (idx < 0 || idx + 1 >= args.length) throw new Error(`allocate-version needs ${flag} <value>`);
      return args[idx + 1];
    };
    const env = readApiEnv();
    const targetSha = get("--target-sha");
    const reviewerDigest = get("--reviewer-digest");
    const workerDigest = get("--worker-digest");
    const outcome = await allocateForImages({
      startVersion: get("--version"),
      targetSha,
      reviewerDigest,
      workerDigest,
      reviewerImage: get("--reviewer-image"),
      workerImage: get("--worker-image"),
      ...env,
      ghcrBaseUrl: process.env.GHCR_API_URL || undefined,
      ghcrActor: process.env.GITHUB_ACTOR || undefined,
    });
    process.stdout.write(`${JSON.stringify({ ...outcome, evidence: allocationEvidence(outcome.diagnostics) })}\n`);
    return;
  }
  if (command === "verify-image-ref") {
    const get = (flag: string): string => {
      const idx = args.indexOf(flag);
      if (idx < 0 || idx + 1 >= args.length) throw new Error(`verify-image-ref needs ${flag} <value>`);
      return args[idx + 1];
    };
    const env = readApiEnv();
    const image = get("--image");
    const ref = get("--ref");
    const expectedDigest = get("--expected-digest");
    const state = await getGhcrManifestState({
      image,
      ref,
      expectedDigest,
      token: env.token,
      actor: process.env.GITHUB_ACTOR || undefined,
      baseUrl: process.env.GHCR_API_URL || undefined,
    });
    if (state.kind !== "exact") {
      const pointedAt = state.kind === "conflict" && state.digests.length > 0 ? ` at ${state.digests.join(", ")}` : "";
      process.stderr.write(
        `image ref ${image}:${ref} is ${state.kind}${pointedAt}, expected exact ${expectedDigest}: ${state.detail}\n`
      );
      process.exit(2);
    }
    process.stdout.write(`ok ${image}:${ref} exact ${expectedDigest}\n`);
    return;
  }
  if (command === "latest-tag") {
    process.stdout.write(`${(await getLatestReleaseTag(readApiEnv())) ?? ""}\n`);
    return;
  }
  if (command === "open-issues") {
    process.stdout.write(`${JSON.stringify(await findOpenReleaseBlockedIssues(readApiEnv()))}\n`);
    return;
  }
  if (command === "candidate-status") {
    const idx = args.indexOf("--sha");
    if (idx < 0 || idx + 1 >= args.length) throw new Error("candidate-status needs --sha <head-sha>");
    const env = readApiEnv();
    const resolved = resolveCandidatesFromStatuses(await getCommitStatusStates({ ...env, sha: args[idx + 1] }));
    if (!resolved.ok) {
      process.stderr.write(`inconclusive: ${resolved.detail}\n`);
      process.exit(2);
    }
    process.stdout.write(`${JSON.stringify(resolved)}\n`);
    return;
  }
  if (command === "issue-body") {
    const get = (flag: string): string => {
      const idx = args.indexOf(flag);
      if (idx < 0 || idx + 1 >= args.length) throw new Error(`issue-body needs ${flag} <value>`);
      return args[idx + 1];
    };
    const evaluated = JSON.parse(readBodyFile("--evaluate-file", args)) as {
      outcome: NightlyOutcome;
      reasonCategory: NightlyReasonCategory;
      cases: CaseResult[];
    };
    const baseTag = get("--base-tag").trim();
    writeFileSync(
      get("--out"),
      issueBodyFromEvaluation({
        evaluated,
        version: get("--version"),
        headSha: get("--head-sha"),
        baseTag: baseTag ? baseTag : null,
        reviewerDigest: get("--reviewer-digest"),
        workerDigest: get("--worker-digest"),
        runUrl: get("--run-url"),
      })
    );
    return;
  }
  if (command === "issue-open") {
    const get = (flag: string): string => {
      const idx = args.indexOf(flag);
      if (idx < 0 || idx + 1 >= args.length) throw new Error(`issue-open needs ${flag} <value>`);
      return args[idx + 1];
    };
    const labels = get("--labels")
      .split(",")
      .map((label) => label.trim())
      .filter(Boolean);
    const opened = await createReleaseBlockedIssue({
      ...readApiEnv(),
      title: get("--title"),
      body: readBodyFile("--body-file", args),
      labels,
    });
    process.stdout.write(`${opened.number}\n`);
    return;
  }
  if (command === "issue-comment") {
    const get = (flag: string): string => {
      const idx = args.indexOf(flag);
      if (idx < 0 || idx + 1 >= args.length) throw new Error(`issue-comment needs ${flag} <value>`);
      return args[idx + 1];
    };
    await commentReleaseBlockedIssue({
      ...readApiEnv(),
      issueNumber: Number(get("--number")),
      body: readBodyFile("--body-file", args),
    });
    return;
  }
  if (command === "issue-close") {
    const get = (flag: string): string => {
      const idx = args.indexOf(flag);
      if (idx < 0 || idx + 1 >= args.length) throw new Error(`issue-close needs ${flag} <value>`);
      return args[idx + 1];
    };
    await closeReleaseBlockedIssue({
      ...readApiEnv(),
      issueNumber: Number(get("--number")),
      body: readBodyFile("--body-file", args),
    });
    return;
  }
  process.stdout.write(
    `"usage: nightly_release.ts <budget|pi-catalog|is-head-released|check-candidates|check-publication-binding|evaluate|normalize|expected|` +
      `latest-tag|open-issues|candidate-status|version-refs|partial-release-check|allocate-version|verify-image-ref|labels|issue-action|issue-body|issue-open|issue-comment|issue-close|` +
      `check-override|override-comment|override-issue-action>\\n"`
  );
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
