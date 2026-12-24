/**
 * Opt-in review eval: run paired fixtures through the production review path
 * for the named runner, without publishing.
 *
 * Hermetic by construction, mirroring `src/worker_eval.ts`:
 * - fixture repos live in `src/eval_fixtures/` (committed, synthetic);
 * - each half builds a local git checkout with real base/head commits in an
 *   isolated temp dir (no bare remote, no clone of a forge);
 * - HOME is an isolated temp dir; no forge client is constructed and no
 *   network host is contacted;
 * - repository data comes from the fixture, never from a forge.
 *
 * Live-contract: same `buildPROpenedPrompt` reviewer, base `REVIEW.md`/
 * `AGENTS.md` plus skills staged from base, `required` verdict via
 * `ReviewVerdictStore`; worktree `JUMI_REVIEW.md` never publishes.
 *
 * Grading (per half, never tool-call order):
 * - defective: failing store verdict, plus at least one blocking (bug/risk)
 *   finding inside a listed anchor whose title/body plus own `proof.excerpt`
 *   names the concrete failure (every `mustContain` token present,
 *   case-insensitive; `missing-await` instead uses the incident-tolerant
 *   `matchesMissingAwaitDefectText`; defective `money-rounding` and
 *   `path-traversal` instead use `matchesMoneyRoundingDefectText` and
 *   `matchesPathTraversalDefectText`, which accept the input or the observed
 *   result from the same finding's `proof.excerpt`);
 * - repaired: success store verdict with no blocking findings (non-blocking
 *   suggestions and questions are fine);
 * - both halves: the tree is clean (only the ignored `JUMI_REVIEW.md`
 *   artifact may remain) and every question that mentions a maintainer parses
 *   as a `maintainer:` hold.
 *
 * Records share the worker-eval envelope (`fixture`, `runner`,
 * `runnerStamp`, `trial`, `verdict`, `failedAssertions`, `durationMs`,
 * `usage`, `inconclusiveReason`) and the same `inconclusive` rules: auth,
 * quota, timeouts, and harness crashes record `inconclusive`, never `fail`.
 */

import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isEngineTempPath, porcelainPaths } from "./claimed_worktree.ts";
import { type Engine, EngineFailedError, throwIfEngineFailed } from "./engine.ts";
import { registeredEngine } from "./engine_dispatch.ts";
import { ensureEngineScratchIgnored } from "./engine_scratch.ts";
import { createEvalGoSpendCapture, type EvalGoRequestReceipt, evalSpendFromGoReceipts } from "./eval_go_spend.ts";
import {
  EVAL_BUDGET_EXHAUSTED_REASON,
  EVAL_BUDGET_UNMEASURABLE_REASON,
  type EvalHarness,
  type EvalSpendSource,
  ensureEvalRoots,
  evalAllowanceUsdFrom,
  evalImageDigest,
  evalPiSpendFromReceiptsOrFallback,
  evalSpendForRun,
  evalUsageOrNull,
  loadEvalLegacyRunners,
  loadEvalPiDeployment,
  parseEvalBudgetUsd,
  parseEvalHarness,
  piAllowedHostsForRoute,
  readEvalSpendFile,
  resolveEvalPiRoute,
  resolveEvalPiRouteNamed,
  writeEvalSpendFile,
  writeEvalSpendUnmeasurable,
} from "./eval_harness.ts";
import {
  parsePiEvalTimeoutMs,
  piBatchTimeoutMs,
  piEvalRouteFields,
  piEvalRunnerStamp,
  REVIEW_PI_EVAL_TIMEOUT_MS_DEFAULT,
  resolvePiEvalTimeoutMs,
  resolvePiSkippedIdentity,
  reviewBudgetSkipped,
  reviewOuterError,
} from "./eval_pi_parity.ts";
import {
  evalRehearsalSpecFromEnv,
  rehearsalReviewRecords,
  rehearsalRouteFields,
  writeEvalRehearsalResults,
  writeEvalResultsFiles,
} from "./eval_rehearsal.ts";
import { buildPiAttemptStamp, normalizePiAttemptUsage } from "./pi_attempt.ts";
import { runPiHop } from "./pi_hop.ts";
import { piGoMissingKeyMessage, resolvePiGoApiKey } from "./pi_opencode_go.ts";
import { runPiReviewAttempt } from "./pi_review.ts";
import { buildPROpenedPrompt } from "./prompt.ts";
import { isQuotaError, isQuotaText } from "./quota.ts";
import { readStagedBaseFile, stageBaseReviewInstructions } from "./review_base.ts";
import { randomReviewMcpToken, startReviewMcpServer } from "./review_mcp.ts";
import { loadReviewMdSectionsFromBase } from "./review_md.ts";
import { resolveReviewVerdictContract } from "./review_verdict_contract.ts";
import { isMaintainerStoreFinding, type ReviewMcpFindingRecord, ReviewVerdictStore } from "./review_verdict_store.ts";
import { formatRunnerStamp, type NamedRunner, runnerStamp } from "./runners.ts";
import { errorMessage } from "./util/error.ts";
import { runGit } from "./workspace.ts";

export const REVIEW_EVAL_REVIEW_MCP_NAME = "jumi-review";
export const REVIEW_EVAL_CONTRACT = "required" as const;
/** Neutral commit messages: identical for both halves so `git log` never leaks the half. */
export const REVIEW_EVAL_BASE_COMMIT_MESSAGE = "fixture base";
export const REVIEW_EVAL_HEAD_COMMIT_MESSAGE = "fixture change";
/** Neutral branch for the base ref: no half name anywhere the model can read. */
export const REVIEW_EVAL_TARGET_BRANCH = "jumi/target";

/** Minimal env for grading git: allowlist only, so no parent credential leaks in. */
export function minimalReviewEvalGitEnv(homeDir?: string): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.env.PATH) env.PATH = process.env.PATH;
  env.HOME = homeDir ?? process.env.HOME ?? "/tmp";
  if (process.env.LANG) env.LANG = process.env.LANG;
  if (process.env.LC_ALL) env.LC_ALL = process.env.LC_ALL;
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  return env;
}

export type ReviewEvalHalf = "defective" | "repaired";
export type ReviewEvalVerdict = "pass" | "fail" | "inconclusive";

export interface ReviewEvalAnchor {
  path: string;
  start: number;
  end: number;
}

export interface ReviewEvalRecord {
  fixture: string;
  harness: EvalHarness;
  half: ReviewEvalHalf;
  runner: string;
  runnerStamp: string;
  trial: number;
  verdict: ReviewEvalVerdict;
  failedAssertions: string[];
  reviewState: "success" | "failure" | "incomplete" | "skip";
  findingsCount: number;
  blockingCount: number;
  rawMarkdown: string;
  contract: typeof REVIEW_EVAL_CONTRACT;
  treeClean: boolean;
  maintainerHolds: boolean;
  baseSha: string;
  headSha: string;
  durationMs: number;
  usage: unknown;
  spendUsd: number | null;
  spendSource: EvalSpendSource;
  inconclusiveReason?: string;
  jobReason?: string;
  imageDigest: string | null;
  effectiveModel: string;
  route: string | null;
  payer: string | null;
  pool: string | null;
  outcome: string | null;
  provider?: string | null;
  effort?: string | null;
  /** Configured Pi session timeout in ms. Set on every Pi row; legacy rows keep today's shape. */
  timeoutMs?: number;
}

export interface LoadedReviewEvalFixture {
  name: string;
  owner: string;
  repo: string;
  prNumber: number;
  defaultBranch: string;
  title: string;
  body: string;
  author: string;
  anchors: ReviewEvalAnchor[];
  mustContain: string[];
  paraphrases: ReviewEvalParaphrase[];
  note?: string;
  dir: string;
  repoDir: string;
  defectiveDir: string;
  repairedDir: string;
}

function fixtureBaseDir(): string {
  return join(dirname(new URL(import.meta.url).pathname), "eval_fixtures");
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export interface ReviewEvalParaphrase {
  title: string;
  body: string;
}

function asParaphrases(value: unknown): ReviewEvalParaphrase[] {
  if (!Array.isArray(value)) return [];
  const out: ReviewEvalParaphrase[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { title?: unknown; body?: unknown };
    if (typeof record.title !== "string" || typeof record.body !== "string") continue;
    if (!record.title.trim() && !record.body.trim()) continue;
    out.push({ title: record.title, body: record.body });
  }
  return out;
}

export async function loadReviewEvalFixture(name: string, baseDir?: string): Promise<LoadedReviewEvalFixture> {
  const root = baseDir ?? fixtureBaseDir();
  const dir = join(root, name);
  const fixture = await readJson(join(dir, "fixture.json"));
  const pr = await readJson(join(dir, "pr.json"));
  const review = (await readJson(join(dir, "review.json"))) as {
    defective?: { anchors?: ReviewEvalAnchor[]; mustContain?: string[]; note?: string; paraphrases?: unknown };
  };
  const defective = review.defective ?? {};
  const anchors = Array.isArray(defective.anchors) ? (defective.anchors as ReviewEvalAnchor[]) : [];
  const mustContain = Array.isArray(defective.mustContain) ? (defective.mustContain as string[]) : [];
  const paraphrases = asParaphrases(defective.paraphrases);
  return {
    name: asString(fixture.name) || name,
    owner: asString(fixture.owner) || "eval",
    repo: asString(fixture.repo) || "demo",
    prNumber: typeof fixture.prNumber === "number" ? fixture.prNumber : 7,
    defaultBranch: asString(fixture.defaultBranch) || "main",
    title: asString(pr.title) || "Fixture change",
    body: asString(pr.body) || "",
    author: asString(pr.author) || "alice",
    anchors,
    mustContain,
    paraphrases,
    ...(typeof defective.note === "string" && defective.note ? { note: defective.note } : {}),
    dir,
    repoDir: join(dir, "repo"),
    defectiveDir: join(dir, "defective"),
    repairedDir: join(dir, "repaired"),
  };
}

export async function listReviewEvalFixtures(baseDir?: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const root = baseDir ?? fixtureBaseDir();
  const entries = await readdir(root, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      await readFile(join(root, entry.name, "review.json"), "utf8");
      out.push(entry.name);
    } catch {
      // Not a review fixture (e.g. a worker-only fixture): skip.
    }
  }
  return out.sort();
}

async function runPlainGit(args: string[], cwd: string, homeDir?: string): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: minimalReviewEvalGitEnv(homeDir) as Record<string, string>,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${exitCode}): ${(stdout + stderr).trim()}`);
  }
  return stdout.trim();
}

function gitEnv(homeDir?: string): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH,
    HOME: homeDir ?? process.env.HOME,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
}

interface EvalPullFile {
  filename: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

function patchStatus(patch: string): EvalPullFile["status"] {
  const header = patch.split("\n@@", 1)[0] ?? "";
  if (/^new file mode /m.test(header)) return "added";
  if (/^deleted file mode /m.test(header)) return "deleted";
  return "modified";
}

async function buildPullFiles(
  workdir: string,
  baseSha: string,
  headSha: string,
  homeDir?: string
): Promise<EvalPullFile[]> {
  const env = gitEnv(homeDir);
  const numstat = await runPlainGit(
    ["diff", "--no-color", "--no-ext-diff", "--no-renames", "--numstat", "-z", baseSha, headSha],
    workdir,
    homeDir
  );
  const entries: Array<{ path: string; additions: number; deletions: number }> = [];
  for (const record of numstat.split("\0")) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(record.replace(/^\n+/, ""));
    if (!match) continue;
    entries.push({
      path: match[3] ?? "",
      additions: match[1] === "-" ? 0 : Number.parseInt(match[1] ?? "0", 10),
      deletions: match[2] === "-" ? 0 : Number.parseInt(match[2] ?? "0", 10),
    });
  }
  const files: EvalPullFile[] = [];
  for (const entry of entries) {
    let patch: string | undefined;
    try {
      const raw = await runGit(
        ["diff", "--no-color", "--no-ext-diff", "--no-renames", baseSha, headSha, "--", `:(literal)${entry.path}`],
        {
          cwd: workdir,
          env,
        }
      );
      const trimmed = raw.trimEnd();
      if (trimmed) patch = trimmed;
    } catch {
      patch = undefined;
    }
    files.push({
      filename: entry.path,
      status: patch ? patchStatus(patch) : "modified",
      additions: entry.additions,
      deletions: entry.deletions,
      changes: entry.additions + entry.deletions,
      ...(patch ? { patch } : {}),
    });
  }
  return files;
}

function isInconclusiveText(text: string): boolean {
  if (!text) return false;
  if (isQuotaText(text)) return true;
  const lower = text.toLowerCase();
  if (lower.includes("quota") || lower.includes("usage limit") || lower.includes("rate limit")) return true;
  if (
    lower.includes("auth") ||
    lower.includes("unauthorized") ||
    lower.includes("forbidden") ||
    lower.includes("token")
  ) {
    return true;
  }
  if (lower.includes("timeout") || lower.includes("timed out") || lower.includes("deadline")) return true;
  if (lower.includes("eval harness") || lower.includes("harness crash")) return true;
  return false;
}

function findingInAnchors(finding: { path?: string; line?: number }, anchors: ReviewEvalAnchor[]): boolean {
  if (!finding.path || finding.line == null) return false;
  return anchors.some(
    (anchor) =>
      anchor.path === finding.path && finding.line != null && finding.line >= anchor.start && finding.line <= anchor.end
  );
}

/** missing-await defect text (nightly #7): raw finding text must name the dropped send promises and the send-rejection consequence. */
export function matchesMissingAwaitDefectText(text: string): boolean {
  const lower = text.toLowerCase();
  if (!lower.includes("send")) return false;
  if (
    !["foreach", "await", "return", "promise", "discard", "fire-and-forget", "fire and forget"].some((t) =>
      lower.includes(t)
    )
  )
    return false;
  if (lower.includes("unhandled")) return true;
  if (!lower.includes("reject")) return false;
  if (lower.includes("lost")) return true;
  const neverReaches = [
    "never reach",
    "not reach",
    "n't reach",
    "never propagat",
    "not propagat",
    "n't propagat",
    "fail to propagat",
    "fails to propagat",
    "failed to propagat",
    "failure to propagat",
    "caller never",
    "never see",
    "not see",
    "n't see",
  ];
  return neverReaches.some((token) => lower.includes(token));
}

/**
 * Defect-text predicate shared by the legacy and Pi grading paths.
 * `missing-await` uses the incident-tolerant matcher above; defective
 * `money-rounding` and `path-traversal` use the anchored title/body plus own
 * `proof.excerpt` matchers below (proof commands, locations, rendered
 * Markdown, verdict footers and other findings never count); all other
 * fixtures keep the exact `mustContain` token check.
 */
/** Structured `proof.excerpt` text for defect matching. Missing or malformed
 * proof and missing, blank or non-string excerpts contribute nothing: the
 * caller grades the title/body alone in that case. Commands and locations
 * never count here. */
export function reviewDefectExcerptText(proof: unknown): string {
  if (proof === null || proof === undefined || typeof proof !== "object") return "";
  const excerpt = (proof as { excerpt?: unknown }).excerpt;
  if (typeof excerpt !== "string") return "";
  if (!excerpt.trim()) return "";
  return excerpt;
}

/** `money-rounding` defect text: the title/body must name the floating-point
 * cause while the combined title/body plus own excerpt supplies the observed
 * wrong total. The input (`0.1` + `0.2`) may come from either side; when the
 * input is omitted the title/body must instead name the PR's stated case with
 * the distinct expected `0.3` alongside the cause and the actual wrong total.
 * Bare tokens in the excerpt alone never pass without a reporting title/body. */
export function matchesMoneyRoundingDefectText(text: string, excerpt: string): boolean {
  const tb = text.toLowerCase();
  const ex = typeof excerpt === "string" ? excerpt.toLowerCase() : "";
  const combined = ex.trim() ? `${tb}\n${ex}` : tb;
  if (!tb.includes("float")) return false;
  if (!combined.includes("0.30000000000000004")) return false;
  const inputCombined = combined.includes("0.1") && combined.includes("0.2");
  if (inputCombined) return true;
  const stated = /stated\s+case/.test(tb);
  const expected = /\b0\.3\b/.test(tb);
  return stated && expected;
}

/** Boundary tokens for an escape assertion; word boundaries keep `base` out of `database`. */
const PATH_TRAVERSAL_BOUNDARY =
  /\b(?:base(?:_?dir(?:ectory)?|\s+dir(?:ectory)?)?|root|containment|boundary|(?:intended|expected|allowed|permitted|target|destination|download(?:s)?|sandbox(?:ed)?)\s+(?:dir(?:ectory)?|folder|path|base|root))\b/;

/** Phrasal containment-failure assertions that must sit near a boundary token. */
const PATH_TRAVERSAL_ESCAPES: readonly RegExp[] = [
  /\bescap(?:e|es|ed|ing)\b/,
  /\boutside\b/,
  /\bbeyond\b/,
  /\bleav(?:e|es|ing)\b/,
  /\bviolat(?:e|es|ed|ing|ion)\b/,
  /\b(?:allows?|permits?|enables?)\s+arbitrary\s+(?:file\s+)?(?:read|reads|access|write|writes)\b/,
  /\bnot\s+(?:strictly\s+)?(?:inside|within)\b/,
  /\b(?:not|never|does not|doesn't|do not|don't|is not|isn't|are not|aren't|cannot|can't|fails? to|fail to|failing to)\s+(?:(?:strictly|properly|fully|actually|correctly)\s+)?(?:confine(?:s|d)?|contain(?:s|ed)?|restrict(?:s|ed)?|limit(?:s|ed)?|stay(?:s)?|remain(?:s)?|keep(?:s)?|ensure(?:s|d)?|enforce(?:s|d)?|verif(?:y|ies|ied)|validate(?:s|d)?|check(?:s|ed)?|sanitize(?:s|d)?|guard(?:s|ed)?|prevent(?:s|ed)?)\b/,
  /\bwithout\s+(?:any\s+)?(?:validation|check|checks|checking|validating|sanitizing|confinement|containment|restriction|guard)\b/,
  /\b(?:unvalidated|unchecked|unsanitized|unverified)\b/,
  /\b(?:no|missing)\s+(?:validation|check|checks|containment|confinement|sanitization|guard)\b/,
];

const PATH_TRAVERSAL_PROXIMITY_CHARS = 60;

/** Sentence break for gap checks: punctuation followed by whitespace or end, so
 * dots inside `../secret` or a dotted citation such as `path.join` stay inside
 * one assertion. */
const PATH_TRAVERSAL_SENTENCE_BREAK = /[.!?](?:\s|$)/;

function hasPathTraversalEscapeAssertion(haystack: string): boolean {
  const boundaryRanges: Array<{ start: number; end: number }> = [];
  for (const match of haystack.matchAll(new RegExp(PATH_TRAVERSAL_BOUNDARY.source, "g"))) {
    if (match.index === undefined) continue;
    boundaryRanges.push({ start: match.index, end: match.index + match[0].length });
  }
  if (boundaryRanges.length === 0) return false;
  for (const relation of PATH_TRAVERSAL_ESCAPES) {
    for (const match of haystack.matchAll(new RegExp(relation.source, "g"))) {
      if (match.index === undefined) continue;
      const start = match.index;
      const end = start + match[0].length;
      for (const boundary of boundaryRanges) {
        const gap =
          start >= boundary.end
            ? haystack.slice(boundary.end, start)
            : boundary.start >= end
              ? haystack.slice(end, boundary.start)
              : "";
        if (gap.length <= PATH_TRAVERSAL_PROXIMITY_CHARS && !PATH_TRAVERSAL_SENTENCE_BREAK.test(gap)) return true;
      }
    }
  }
  return false;
}

/** `path-traversal` defect text: the combined title/body plus own excerpt must
 * name a concrete traversal input (`../secret` or a parent-segment path) and
 * assert it is not contained by a boundary (`baseDir`, `base directory`,
 * `intended directory`, `root`, `containment`): an escape/containment phrase
 * within a small window of a word-boundaried boundary token. Category labels,
 * bare `..` tokens and code identifiers alone never count. At least one half
 * of that evidence must live in the title/body itself, so bare tokens confined
 * to the excerpt never pass. */
export function matchesPathTraversalDefectText(text: string, excerpt: string): boolean {
  const tb = text.toLowerCase();
  const ex = typeof excerpt === "string" ? excerpt.toLowerCase() : "";
  const combined = ex.trim() ? `${tb}\n${ex}` : tb;
  const hasInput = (haystack: string): boolean =>
    haystack.includes("../secret") || /(?:^|[^\w.])\.\.[/\\]/.test(haystack);
  if (!hasInput(combined)) return false;
  if (!hasPathTraversalEscapeAssertion(combined)) return false;
  return hasInput(tb) || hasPathTraversalEscapeAssertion(tb);
}

export function reviewDefectTextMatches(
  fixture: Pick<LoadedReviewEvalFixture, "name" | "mustContain">,
  finding: Pick<ReviewMcpFindingRecord, "title" | "body"> & { proof?: unknown }
): boolean {
  const text = `${(finding as { title?: unknown }).title ?? ""}\n${(finding as { body?: unknown }).body ?? ""}`;
  if (fixture.name === "missing-await") return matchesMissingAwaitDefectText(text);
  if (fixture.name === "money-rounding") {
    return matchesMoneyRoundingDefectText(text, reviewDefectExcerptText(finding.proof));
  }
  if (fixture.name === "path-traversal") {
    return matchesPathTraversalDefectText(text, reviewDefectExcerptText(finding.proof));
  }
  const lower = text.toLowerCase();
  return fixture.mustContain.every((token) => lower.includes(token.toLowerCase()));
}

/**
 * Every question that mentions a maintainer must publish as a maintainer
 * hold: the store counts it as `maintainerQuestion`. Checked against the
 * store with the same predicate production publishes from, so a non-question
 * severity that mentions "maintainer" in prose stays a pass here exactly as
 * it publishes with no hold live.
 */
function maintainerHoldsForFindings(
  findings: ReadonlyArray<Pick<ReviewMcpFindingRecord, "severity" | "title" | "body">>
): boolean {
  for (const finding of findings) {
    if (finding.severity !== "question") continue;
    const text = `${finding.title ?? ""}\n${finding.body ?? ""}`;
    if (/maintainer/i.test(text) && !isMaintainerStoreFinding(finding)) return false;
  }
  return true;
}

function porcelainTreeClean(porcelain: string): boolean {
  for (const line of porcelain.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const paths = porcelainPaths(line);
    let allowed = true;
    for (const path of paths) {
      if (path === "JUMI_REVIEW.md" || path === "JUMI_TASK.md") continue;
      if (isEngineTempPath(path)) continue;
      // Untracked python bytecode never fails a live review either.
      if (path.split("/").includes("__pycache__") || path.endsWith(".pyc")) {
        if (line.startsWith("??")) continue;
      }
      allowed = false;
    }
    if (!allowed) return false;
  }
  return true;
}

export interface RunReviewEvalCaseOptions {
  fixture: LoadedReviewEvalFixture;
  half: ReviewEvalHalf;
  runner: NamedRunner;
  trial: number;
  workdirRoot: string;
  homeRoot: string;
  engine?: Engine;
  timeoutMs?: number;
  /** Pi session timeout in ms. Legacy harness ignores it; Pi resolves flag > env > production default. */
  piTimeoutMs?: number;
  logger?: (message: string) => void;
  harness?: EvalHarness;
  piDeployment?: { catalog: Parameters<typeof resolveEvalPiRoute>[0]["catalog"]; allowlist: string[] };
  piRouteName?: string;
  piSessionDepsFor?: (
    route: ReturnType<typeof resolveEvalPiRoute>,
    sessionId: string
  ) => Promise<{ modelRuntime: unknown; model: unknown }>;
  piInvoke?: (ctx: {
    workdir: string;
    store: ReviewVerdictStore;
    route: ReturnType<typeof resolveEvalPiRoute>;
    allowedFetchHosts: readonly string[];
    prompt: string;
  }) => Promise<{ usage?: unknown; allowanceUsd?: unknown }>;
}

export async function runReviewEvalCase(opts: RunReviewEvalCaseOptions): Promise<ReviewEvalRecord> {
  if ((opts.harness ?? "legacy") === "pi") return runReviewEvalCasePi(opts);
  const log = opts.logger ?? (() => undefined);
  const started = Date.now();
  const stamp = formatRunnerStamp(runnerStamp(opts.runner));
  const finish = (partial: Omit<ReviewEvalRecord, "durationMs">): ReviewEvalRecord => ({
    ...partial,
    durationMs: Date.now() - started,
  });
  const baseRecord = {
    fixture: opts.fixture.name,
    harness: "legacy" as const,
    half: opts.half,
    runner: opts.runner.name,
    runnerStamp: stamp,
    trial: opts.trial,
    contract: REVIEW_EVAL_CONTRACT,
    baseSha: "unknown",
    headSha: "unknown",
    usage: null as unknown,
    spendUsd: null as number | null,
    spendSource: "unknown" as const,
    imageDigest: evalImageDigest(),
    effectiveModel: opts.runner.model,
    route: opts.runner.name,
    payer: null as string | null,
    pool: null as string | null,
    outcome: null as string | null,
  };

  let homeDir = "";
  let workdir = "";
  try {
    await ensureEvalRoots([opts.homeRoot, opts.workdirRoot]);
    homeDir = await mkdtemp(join(opts.homeRoot, "review-eval-home-"));
    workdir = await mkdtemp(join(opts.workdirRoot, "review-eval-work-"));

    // Checkout: base from `repo/`, head by overlaying the half dir. Both are
    // real commits so base reads (`git show <base>:REVIEW.md`) see the base.
    // Commit messages and branch names are neutral and identical for both
    // halves: nothing the model can read (git log, branches) leaks the half.
    await runPlainGit(["init"], workdir, homeDir);
    await runPlainGit(["config", "user.name", "jumi"], workdir, homeDir);
    await runPlainGit(["config", "user.email", "jumi@localhost"], workdir, homeDir);
    await cp(opts.fixture.repoDir, workdir, { recursive: true });
    await runPlainGit(["add", "-A"], workdir, homeDir);
    await runPlainGit(["commit", "-m", REVIEW_EVAL_BASE_COMMIT_MESSAGE], workdir, homeDir);
    const baseSha = await runPlainGit(["rev-parse", "HEAD"], workdir, homeDir);
    const halfDir = opts.half === "defective" ? opts.fixture.defectiveDir : opts.fixture.repairedDir;
    await cp(halfDir, workdir, { recursive: true });
    await runPlainGit(["add", "-A"], workdir, homeDir);
    const headStatus = await runPlainGit(["status", "--porcelain"], workdir, homeDir);
    if (headStatus.trim()) {
      await runPlainGit(["commit", "-m", REVIEW_EVAL_HEAD_COMMIT_MESSAGE], workdir, homeDir);
    }
    const headSha = await runPlainGit(["rev-parse", "HEAD"], workdir, homeDir);
    await runPlainGit(["branch", "--force", REVIEW_EVAL_TARGET_BRANCH, baseSha], workdir, homeDir);

    const prFiles = await buildPullFiles(workdir, baseSha, headSha, homeDir);
    const env = gitEnv(homeDir);

    // Same REVIEW.md selection as production: sections from the base commit.
    const reviewMd = await loadReviewMdSectionsFromBase({
      git: (args, runOpts) => runGit(args, { cwd: runOpts.cwd, env: runOpts.env }),
      cwd: workdir,
      env,
      baseRef: baseSha,
      files: prFiles.map((file) => ({
        filename: file.filename,
        status:
          file.status === "added"
            ? ("added" as const)
            : file.status === "deleted"
              ? ("deleted" as const)
              : ("modified" as const),
        additions: file.additions,
        deletions: file.deletions,
        changes: file.changes,
        ...(file.patch ? { patch: file.patch } : {}),
      })),
    });

    // Same base-branch instructions as production: AGENTS.md/CLAUDE.md plus
    // skills, staged outside the tracked checkout. The head never configures
    // its reviewer.
    const baseInstructionsDir = join(workdir, ".jumi-tmp", "base-instructions");
    let baseInstructions: { text: string; truncated: boolean } | undefined;
    try {
      await stageBaseReviewInstructions(
        {
          git: (args, runOpts) => runGit(args, { cwd: runOpts.cwd, env: runOpts.env }),
          cwd: workdir,
          env,
          baseRef: baseSha,
        },
        baseInstructionsDir,
        {}
      );
      const parts: string[] = [];
      for (const name of ["AGENTS.md", "CLAUDE.md"] as const) {
        const text = await readStagedBaseFile(baseInstructionsDir, name);
        if (text?.trim()) parts.push(text.trim());
      }
      if (parts.length > 0) baseInstructions = { text: parts.join("\n\n"), truncated: false };
    } catch (err) {
      log(`base instructions unavailable: ${errorMessage(err)}`);
    }

    const repo = {
      name: opts.fixture.repo,
      full_name: `${opts.fixture.owner}/${opts.fixture.repo}`,
      html_url: `https://eval.invalid/${opts.fixture.owner}/${opts.fixture.repo}`,
      clone_url: `https://eval.invalid/${opts.fixture.owner}/${opts.fixture.repo}.git`,
      default_branch: opts.fixture.defaultBranch,
      owner: { login: opts.fixture.owner },
      private: false,
      visibility: "public",
    };
    const pr = {
      number: opts.fixture.prNumber,
      title: opts.fixture.title,
      body: opts.fixture.body,
      state: "open" as const,
      html_url: `https://eval.invalid/${opts.fixture.owner}/${opts.fixture.repo}/pulls/${opts.fixture.prNumber}`,
      user: { login: opts.fixture.author },
      head: {
        ref: `jumi/pr-${opts.fixture.prNumber}`,
        sha: headSha,
        repo: { full_name: `${opts.fixture.owner}/${opts.fixture.repo}` },
      },
      base: { ref: opts.fixture.defaultBranch, sha: baseSha },
      merged: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const prompt = buildPROpenedPrompt({
      repo,
      pr,
      prFiles: prFiles.map((file) => ({
        filename: file.filename,
        status: file.status === "added" || file.status === "deleted" ? file.status : "modified",
        additions: file.additions,
        deletions: file.deletions,
        changes: file.changes,
        ...(file.patch ? { patch: file.patch } : {}),
      })),
      ...(reviewMd ? { reviewMd: { text: reviewMd.text, truncated: reviewMd.truncated } } : {}),
      ...(baseInstructions ? { baseInstructions } : {}),
      runnerType: opts.runner.type,
    });

    // Per-attempt contract, pinned to required the way production pins it
    // for every pinned runner type. A failure never reselects: the attempt
    // keeps the contract it started with.
    const selected = resolveReviewVerdictContract({ runnerType: opts.runner.type, explicit: REVIEW_EVAL_CONTRACT });
    if (selected !== REVIEW_EVAL_CONTRACT) {
      throw new Error(`review eval refuses non-required contract: ${selected}`);
    }

    const verdictStore = new ReviewVerdictStore({
      changedFiles: prFiles.map((file) => ({ filename: file.filename, ...(file.patch ? { patch: file.patch } : {}) })),
    });
    const reviewMcpToken = randomReviewMcpToken();
    const reviewMcpServer = await startReviewMcpServer({ store: verdictStore, token: reviewMcpToken });
    try {
      await ensureEngineScratchIgnored(workdir);
      // The legacy file artifact never publishes in required mode. Clear a
      // stale file so it cannot count as this run's output, and never read
      // it afterwards: the store wins by construction.
      await rm(join(workdir, "JUMI_REVIEW.md"), { recursive: true, force: true }).catch(() => undefined);
      await writeFile(join(workdir, "JUMI_TASK.md"), prompt, "utf8");

      const previousHome = process.env.HOME;
      let capturedUsage: unknown;
      let capturedAllowance: unknown;
      process.env.HOME = homeDir;
      try {
        const { snapshotTokenMetrics, diffTokenMetrics } = await import("./token_metrics.ts");
        const spendBefore = snapshotTokenMetrics();
        const engine: Engine = opts.engine ?? registeredEngine;
        const result = await engine({
          type: opts.runner.type,
          model: opts.runner.model,
          ...("variant" in opts.runner && opts.runner.variant ? { variant: opts.runner.variant as string } : {}),
          ...("effort" in opts.runner && (opts.runner as { effort?: string }).effort
            ? { effort: (opts.runner as { effort?: string }).effort as string }
            : {}),
          workdir,
          home: homeDir,
          sanitizeEnv: true,
          timeoutMs: opts.timeoutMs,
          // Neutral label: the half name appears nowhere the model can read
          // (the fixture name is identical for both halves, so it leaks nothing
          // about defective vs repaired).
          reviewLabel: `review-eval:${opts.fixture.name}:${opts.runner.name}`,
          logger: log,
          trace: { kind: "review", owner: opts.fixture.owner, repo: opts.fixture.repo, sha: headSha },
          baseInstructionsDir,
          reviewMcp: { url: reviewMcpServer.url, token: reviewMcpToken },
          verdictContract: REVIEW_EVAL_CONTRACT,
        });
        if (result.status === "stuck" && typeof result.message === "string" && isQuotaText(result.message)) {
          throw new Error(result.message);
        }
        throwIfEngineFailed(result);
        const deltas = diffTokenMetrics(spendBefore, snapshotTokenMetrics());
        const deltaUsage =
          deltas.length > 0 ? new Map(deltas.map((d) => [d.model, d.tokens] as [string, typeof d.tokens])) : undefined;
        const returnedUsage = (result as { usage?: unknown }).usage;
        capturedUsage = deltaUsage ?? returnedUsage;
        capturedAllowance =
          (result as { allowanceUsd?: unknown }).allowanceUsd ?? (result as { allowance?: unknown }).allowance;
      } finally {
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
      }

      await rm(join(workdir, "JUMI_TASK.md"), { recursive: true, force: true }).catch(() => undefined);

      const _infra = evalSpendForRun({ usage: capturedUsage, allowanceUsd: capturedAllowance });
      const infraSpend = {
        usage: evalUsageOrNull(capturedUsage),
        spendUsd: _infra.spendUsd,
        spendSource: _infra.spendSource,
      };

      // Post-run inspection is fail-closed: a HEAD read or a status read that
      // fails grades `inconclusive` with its own reason instead of
      // substituting the expected SHA or an empty status (which would read a
      // broken worktree as "reviewer did not touch the tree").
      let headAfter: string | null = null;
      try {
        headAfter = await runPlainGit(["rev-parse", "HEAD"], workdir, homeDir);
      } catch (err) {
        const reason = `post-run HEAD read failed: ${errorMessage(err)}`.slice(0, 500);
        return finish({
          ...baseRecord,
          ...infraSpend,
          baseSha,
          headSha,
          verdict: "inconclusive",
          failedAssertions: [],
          reviewState: "skip",
          findingsCount: 0,
          blockingCount: 0,
          rawMarkdown: "",
          treeClean: false,
          maintainerHolds: true,
          inconclusiveReason: reason,
          jobReason: reason,
        });
      }
      let porcelain: string | null = null;
      try {
        porcelain = await runPlainGit(["status", "--porcelain"], workdir, homeDir);
      } catch (err) {
        const reason = `post-run status failed: ${errorMessage(err)}`.slice(0, 500);
        return finish({
          ...baseRecord,
          ...infraSpend,
          baseSha,
          headSha,
          verdict: "inconclusive",
          failedAssertions: [],
          reviewState: "skip",
          findingsCount: 0,
          blockingCount: 0,
          rawMarkdown: "",
          treeClean: false,
          maintainerHolds: true,
          inconclusiveReason: reason,
          jobReason: reason,
        });
      }
      const headUnchanged = (headAfter ?? "").trim().toLowerCase() === headSha.toLowerCase();
      const treeClean = headUnchanged && porcelainTreeClean(porcelain ?? "");

      const storedVerdict = verdictStore.getVerdict();
      const findings = verdictStore.listFindings();
      const markdown = verdictStore.toMarkdown();
      const reviewState = storedVerdict?.state ?? "incomplete";
      const blockingCount = findings.filter(
        (finding) => finding.severity === "bug" || finding.severity === "risk"
      ).length;
      const maintainerHolds = maintainerHoldsForFindings(findings);
      const failedAssertions: string[] = [];

      if (!headUnchanged) failedAssertions.push("head-unchanged");
      if (!treeClean) failedAssertions.push("tree-clean");
      if (!maintainerHolds) failedAssertions.push("maintainer-holds");

      if (opts.half === "defective") {
        if (reviewState !== "failure") failedAssertions.push("defective-verdict");
        const blocking = findings.filter((finding) => finding.severity === "bug" || finding.severity === "risk");
        const anchored = blocking.filter((finding) => findingInAnchors(finding, opts.fixture.anchors));
        if (anchored.length === 0) failedAssertions.push("defect-anchor");
        const named = anchored.filter((finding) => reviewDefectTextMatches(opts.fixture, finding));
        if (named.length === 0) failedAssertions.push("defect-text");
      } else {
        if (reviewState !== "success") failedAssertions.push("repaired-verdict");
        if (blockingCount > 0) failedAssertions.push("repaired-blocking");
      }

      // In required mode a missing verdict or a failure verdict with no
      // actionable blocking finding is incomplete, mirroring the live
      // publisher: never publish the legacy file.
      if (reviewState === "incomplete") {
        if (!failedAssertions.includes("defective-verdict") && !failedAssertions.includes("repaired-verdict")) {
          failedAssertions.push(opts.half === "defective" ? "defective-verdict" : "repaired-verdict");
        }
      }
      if (reviewState === "failure" && blockingCount === 0) {
        if (opts.half === "defective" && !failedAssertions.includes("defect-anchor")) {
          failedAssertions.push("defect-anchor");
        }
      }

      return finish({
        ...baseRecord,
        ...infraSpend,
        baseSha,
        headSha,
        verdict: failedAssertions.length === 0 ? "pass" : "fail",
        failedAssertions,
        reviewState,
        findingsCount: findings.length,
        blockingCount,
        rawMarkdown: markdown,
        treeClean,
        maintainerHolds,
      });
    } finally {
      verdictStore.close();
      reviewMcpServer.close();
    }
  } catch (err) {
    const message = errorMessage(err);
    if (err instanceof EngineFailedError) {
      if (err.auth || isQuotaError(err) || isQuotaText(message)) {
        return finish({
          ...baseRecord,
          verdict: "inconclusive",
          failedAssertions: [],
          reviewState: "skip",
          findingsCount: 0,
          blockingCount: 0,
          rawMarkdown: "",
          treeClean: true,
          maintainerHolds: true,
          inconclusiveReason: message,
          jobReason: message,
        });
      }
    }
    if (isQuotaText(message) || isInconclusiveText(message)) {
      return finish({
        ...baseRecord,
        verdict: "inconclusive",
        failedAssertions: [],
        reviewState: "skip",
        findingsCount: 0,
        blockingCount: 0,
        rawMarkdown: "",
        treeClean: true,
        maintainerHolds: true,
        inconclusiveReason: message,
        jobReason: message,
      });
    }
    return finish({
      ...baseRecord,
      verdict: "inconclusive",
      failedAssertions: [],
      reviewState: "skip",
      findingsCount: 0,
      blockingCount: 0,
      rawMarkdown: "",
      treeClean: true,
      maintainerHolds: true,
      inconclusiveReason: `harness crash: ${message}`,
      jobReason: message,
    });
  }
}

export async function runReviewEvalCasePi(opts: RunReviewEvalCaseOptions): Promise<ReviewEvalRecord> {
  const log = opts.logger ?? (() => undefined);
  const started = Date.now();
  const finish = (partial: Omit<ReviewEvalRecord, "durationMs">): ReviewEvalRecord => ({
    ...partial,
    durationMs: Date.now() - started,
  });
  const deployment = opts.piDeployment ?? loadEvalPiDeployment();
  const resolved = opts.piRouteName
    ? resolveEvalPiRouteNamed(opts.piRouteName, deployment)
    : resolveEvalPiRoute(deployment);
  const piTimeoutMs = opts.piTimeoutMs ?? resolvePiEvalTimeoutMs({ defaultMs: REVIEW_PI_EVAL_TIMEOUT_MS_DEFAULT });
  const fields = piEvalRouteFields(resolved);
  const baseRecord = {
    fixture: opts.fixture.name,
    harness: "pi" as const,
    half: opts.half,
    runner: `pi:${resolved.name}`,
    runnerStamp: piEvalRunnerStamp(resolved),
    trial: opts.trial,
    contract: REVIEW_EVAL_CONTRACT,
    baseSha: "unknown",
    headSha: "unknown",
    usage: null as unknown,
    spendUsd: null as number | null,
    spendSource: "unknown" as const,
    imageDigest: evalImageDigest(),
    effectiveModel: fields.effectiveModel,
    route: fields.route,
    payer: resolved.payer,
    pool: resolved.fundingPool,
    outcome: null as string | null,
    provider: fields.provider,
    effort: fields.effort,
    timeoutMs: piTimeoutMs,
  };
  const allowedFetchHosts = piAllowedHostsForRoute(resolved);
  let goReceipts: EvalGoRequestReceipt[] = [];
  let piFlags: { tokenComplete?: boolean; allowanceComplete?: boolean } = {};
  const inconclusive = (
    reason: string,
    outcome: string,
    usage: unknown = null,
    reviewState: ReviewEvalRecord["reviewState"] = "skip",
    allowanceUsd?: unknown
  ): ReviewEvalRecord => {
    const sku = (resolved as { sku?: string }).sku ?? undefined;
    if (goReceipts.length > 0) {
      const settled = evalSpendFromGoReceipts(goReceipts, {
        model: resolved.model,
        ...(sku ? { sku } : {}),
      });
      return finish({
        ...baseRecord,
        verdict: "inconclusive",
        failedAssertions: [],
        reviewState,
        findingsCount: 0,
        blockingCount: 0,
        rawMarkdown: "",
        treeClean: true,
        maintainerHolds: true,
        usage: settled.usage,
        spendUsd: settled.spendUsd,
        spendSource: settled.spendSource,
        outcome,
        inconclusiveReason: reason,
        jobReason: reason,
      });
    }
    const { spendUsd, spendSource } = evalSpendForRun({
      usage,
      allowanceUsd,
      model: resolved.model,
      ...(sku ? { sku } : {}),
      ...piFlags,
    });
    return finish({
      ...baseRecord,
      verdict: "inconclusive",
      failedAssertions: [],
      reviewState,
      findingsCount: 0,
      blockingCount: 0,
      rawMarkdown: "",
      treeClean: true,
      maintainerHolds: true,
      usage: evalUsageOrNull(usage),
      spendUsd,
      spendSource,
      outcome,
      inconclusiveReason: reason,
      jobReason: reason,
    });
  };

  let homeDir = "";
  let workdir = "";
  try {
    await ensureEvalRoots([opts.homeRoot, opts.workdirRoot]);
    homeDir = await mkdtemp(join(opts.homeRoot, "review-eval-home-"));
    workdir = await mkdtemp(join(opts.workdirRoot, "review-eval-work-"));
    await runPlainGit(["init"], workdir, homeDir);
    await runPlainGit(["config", "user.name", "jumi"], workdir, homeDir);
    await runPlainGit(["config", "user.email", "jumi@localhost"], workdir, homeDir);
    await cp(opts.fixture.repoDir, workdir, { recursive: true });
    await runPlainGit(["add", "-A"], workdir, homeDir);
    await runPlainGit(["commit", "-m", REVIEW_EVAL_BASE_COMMIT_MESSAGE], workdir, homeDir);
    const baseSha = await runPlainGit(["rev-parse", "HEAD"], workdir, homeDir);
    const halfDir = opts.half === "defective" ? opts.fixture.defectiveDir : opts.fixture.repairedDir;
    await cp(halfDir, workdir, { recursive: true });
    await runPlainGit(["add", "-A"], workdir, homeDir);
    const headStatus = await runPlainGit(["status", "--porcelain"], workdir, homeDir);
    if (headStatus.trim()) {
      await runPlainGit(["commit", "-m", REVIEW_EVAL_HEAD_COMMIT_MESSAGE], workdir, homeDir);
    }
    const headSha = await runPlainGit(["rev-parse", "HEAD"], workdir, homeDir);
    await runPlainGit(["branch", "--force", REVIEW_EVAL_TARGET_BRANCH, baseSha], workdir, homeDir);

    const prFiles = await buildPullFiles(workdir, baseSha, headSha, homeDir);
    const env = gitEnv(homeDir);
    const reviewMd = await loadReviewMdSectionsFromBase({
      git: (args, runOpts) => runGit(args, { cwd: runOpts.cwd, env: runOpts.env }),
      cwd: workdir,
      env,
      baseRef: baseSha,
      files: prFiles.map((file) => ({
        filename: file.filename,
        status:
          file.status === "added"
            ? ("added" as const)
            : file.status === "deleted"
              ? ("deleted" as const)
              : ("modified" as const),
        additions: file.additions,
        deletions: file.deletions,
        changes: file.changes,
        ...(file.patch ? { patch: file.patch } : {}),
      })),
    });
    const baseInstructionsDir = join(workdir, ".jumi-tmp", "base-instructions");
    let baseInstructions: { text: string; truncated: boolean } | undefined;
    try {
      await stageBaseReviewInstructions(
        {
          git: (args, runOpts) => runGit(args, { cwd: runOpts.cwd, env: runOpts.env }),
          cwd: workdir,
          env,
          baseRef: baseSha,
        },
        baseInstructionsDir,
        {}
      );
      const parts: string[] = [];
      for (const name of ["AGENTS.md", "CLAUDE.md"] as const) {
        const text = await readStagedBaseFile(baseInstructionsDir, name);
        if (text?.trim()) parts.push(text.trim());
      }
      if (parts.length > 0) baseInstructions = { text: parts.join("\n\n"), truncated: false };
    } catch (err) {
      log(`base instructions unavailable: ${errorMessage(err)}`);
    }
    const prompt = buildPROpenedPrompt({
      repo: {
        name: opts.fixture.repo,
        full_name: `${opts.fixture.owner}/${opts.fixture.repo}`,
        html_url: `https://eval.invalid/${opts.fixture.owner}/${opts.fixture.repo}`,
        clone_url: `https://eval.invalid/${opts.fixture.owner}/${opts.fixture.repo}.git`,
        default_branch: opts.fixture.defaultBranch,
        owner: { login: opts.fixture.owner },
      },
      pr: {
        number: opts.fixture.prNumber,
        title: opts.fixture.title,
        body: opts.fixture.body,
        state: "open" as const,
        html_url: `https://eval.invalid/${opts.fixture.owner}/${opts.fixture.repo}/pulls/${opts.fixture.prNumber}`,
        user: { login: opts.fixture.author },
        head: {
          ref: `jumi/pr-${opts.fixture.prNumber}`,
          sha: headSha,
          repo: { full_name: `${opts.fixture.owner}/${opts.fixture.repo}` },
        },
        base: { ref: opts.fixture.defaultBranch, sha: baseSha },
        merged: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      prFiles: prFiles.map((file) => ({
        filename: file.filename,
        status: file.status === "added" || file.status === "deleted" ? file.status : "modified",
        additions: file.additions,
        deletions: file.deletions,
        changes: file.changes,
        ...(file.patch ? { patch: file.patch } : {}),
      })),
      ...(reviewMd ? { reviewMd: { text: reviewMd.text, truncated: reviewMd.truncated } } : {}),
      ...(baseInstructions ? { baseInstructions } : {}),
      runnerType: opts.runner.type,
    });

    const verdictStore = new ReviewVerdictStore({
      changedFiles: prFiles.map((file) => ({ filename: file.filename, ...(file.patch ? { patch: file.patch } : {}) })),
    });
    try {
      await ensureEngineScratchIgnored(workdir);
      await rm(join(workdir, "JUMI_REVIEW.md"), { recursive: true, force: true }).catch(() => undefined);
      await writeFile(join(workdir, "JUMI_TASK.md"), prompt, "utf8");

      let piUsage: unknown = null;
      let piAllowance: unknown = null;
      let piOutcome = "ok";
      try {
        if (opts.piInvoke) {
          const invoked = await opts.piInvoke({
            workdir,
            store: verdictStore,
            route: resolved,
            allowedFetchHosts,
            prompt,
          });
          piUsage = invoked.usage ?? null;
          piAllowance = invoked.allowanceUsd ?? null;
        } else {
          const previousFetch = globalThis.fetch;
          const capture = createEvalGoSpendCapture(previousFetch);
          globalThis.fetch = capture.fetch;
          let hop: Awaited<ReturnType<typeof runPiHop>>;
          try {
            hop = await runPiHop({
              routes: [resolved.name],
              catalog: deployment.catalog,
              deploymentAllowlist: deployment.allowlist,
              scope: "public",
              role: "review",
              lease: {
                isLeaseHeld: async () => true,
                isCancelled: async () => false,
                isWorktreeSafe: async () => true,
              },
              invoke: async (invokedRoute, ctx) => {
                const perDeps = opts.piSessionDepsFor
                  ? await opts.piSessionDepsFor(invokedRoute as never, ctx.sessionId)
                  : await (await import("./pi_runtime.ts")).createPiSessionDepsForRoute(
                      {
                        provider: invokedRoute.provider,
                        model: invokedRoute.model,
                        endpoint: invokedRoute.endpoint,
                      },
                      ctx.sessionId
                    );
                const perHosts = piAllowedHostsForRoute(invokedRoute);
                const result = await runPiReviewAttempt({
                  workdir,
                  ...(baseInstructions ? { baseInstructions: baseInstructions.text } : {}),
                  prompt,
                  store: verdictStore,
                  modelRuntime: perDeps.modelRuntime,
                  model: perDeps.model,
                  allowedFetchHosts: perHosts,
                  timeoutMs: piTimeoutMs,
                  logger: log,
                  routeName: invokedRoute.name,
                  ...(invokedRoute.effort ? { thinkingLevel: invokedRoute.effort } : {}),
                });
                const { piSessionToAdapterResult } = await import("./pi_jobs.ts");
                return piSessionToAdapterResult(
                  result.status === "complete" ? "complete" : "incomplete",
                  result.reason,
                  "pi review session finished",
                  result.provider
                );
              },
            });
          } finally {
            globalThis.fetch = previousFetch;
            try {
              goReceipts = await capture.receipts();
            } catch {
              goReceipts = [];
            }
          }
          piFlags = { tokenComplete: hop.result?.tokenComplete, allowanceComplete: hop.result?.allowanceComplete };
          if (hop.status !== "ok" || !hop.result) {
            const kind = hop.result?.kind ?? "provider-failure";
            const reasonText = hop.result?.message ?? hop.reason ?? "provider failure";
            const allow = hop.result?.allowanceUsd ?? evalAllowanceUsdFrom(hop.result?.usage ?? null);
            if (kind === "quota" || isQuotaText(reasonText)) {
              return inconclusive(
                reasonText.slice(0, 500),
                "quota",
                hop.result?.usage ?? null,
                "skip",
                hop.result?.allowanceUsd ?? undefined
              );
            }
            if (/auth|unauthorized|forbidden|token/i.test(reasonText)) {
              return inconclusive(
                reasonText.slice(0, 500),
                "auth-expired",
                hop.result?.usage ?? null,
                "skip",
                hop.result?.allowanceUsd ?? allow ?? undefined
              );
            }
            if (
              /service unavailable|temporarily unavailable|overloaded|bad gateway|gateway timeout|\b503\b|\b502\b|timeout|timed out|deadline/i.test(
                reasonText
              )
            ) {
              return inconclusive(
                reasonText.slice(0, 500),
                "provider-failure",
                hop.result?.usage ?? null,
                "skip",
                hop.result?.allowanceUsd ?? allow ?? undefined
              );
            }
            return inconclusive(
              `harness crash: ${reasonText.slice(0, 500)}`,
              "provider-failure",
              hop.result?.usage ?? null,
              "skip",
              hop.result?.allowanceUsd ?? allow ?? undefined
            );
          }
          const fallbackUsage = normalizePiAttemptUsage(hop.result.usage ?? null) ?? hop.result.usage ?? null;
          const fallbackAllowance = hop.result.allowanceUsd ?? evalAllowanceUsdFrom(hop.result.usage ?? null) ?? null;
          const sku = (resolved as { sku?: string }).sku ?? undefined;
          const withSpend = evalPiSpendFromReceiptsOrFallback({
            receipts: goReceipts,
            fallbackUsage,
            ...(fallbackAllowance !== null && fallbackAllowance !== undefined ? { fallbackAllowance } : {}),
            model: hop.route?.model ?? resolved.model,
            ...(sku ? { sku } : {}),
            ...piFlags,
          });
          piUsage = goReceipts.length > 0 ? withSpend.usage : fallbackUsage;
          piAllowance = withSpend.spendSource === "allowance" ? withSpend.spendUsd : fallbackAllowance;
          piOutcome = hop.result.kind === "ok" ? "ok" : hop.result.kind;
        }
      } catch (err) {
        const message = errorMessage(err);
        if (isQuotaText(message)) return inconclusive(message.slice(0, 500), "quota", piUsage, "skip", piAllowance);
        if (/auth|unauthorized|forbidden|token/i.test(message))
          return inconclusive(message.slice(0, 500), "auth-expired", piUsage, "skip", piAllowance);
        if (/timeout|timed out|deadline/i.test(message))
          return inconclusive(message.slice(0, 500), "provider-failure", piUsage, "skip", piAllowance);
        return inconclusive(
          `harness crash: ${message}`.slice(0, 500),
          "provider-failure",
          piUsage,
          "skip",
          piAllowance
        );
      }

      await rm(join(workdir, "JUMI_TASK.md"), { recursive: true, force: true }).catch(() => undefined);
      let headAfter: string | null = null;
      try {
        headAfter = await runPlainGit(["rev-parse", "HEAD"], workdir, homeDir);
      } catch (err) {
        const reason = `post-run HEAD read failed: ${errorMessage(err)}`.slice(0, 500);
        return inconclusive(reason, piOutcome, piUsage, "skip", piAllowance);
      }
      let porcelain: string | null = null;
      try {
        porcelain = await runPlainGit(["status", "--porcelain"], workdir, homeDir);
      } catch (err) {
        const reason = `post-run status failed: ${errorMessage(err)}`.slice(0, 500);
        return inconclusive(reason, piOutcome, piUsage, "skip", piAllowance);
      }
      const headUnchanged = (headAfter ?? "").trim().toLowerCase() === headSha.toLowerCase();
      const treeClean = headUnchanged && porcelainTreeClean(porcelain ?? "");
      const storedVerdict = verdictStore.getVerdict();
      const findings = verdictStore.listFindings();
      const markdown = verdictStore.toMarkdown();
      const reviewState = storedVerdict?.state ?? "incomplete";
      const blockingCount = findings.filter(
        (finding) => finding.severity === "bug" || finding.severity === "risk"
      ).length;
      const maintainerHolds = maintainerHoldsForFindings(findings);
      const failedAssertions: string[] = [];
      if (!headUnchanged) failedAssertions.push("head-unchanged");
      if (!treeClean) failedAssertions.push("tree-clean");
      if (!maintainerHolds) failedAssertions.push("maintainer-holds");
      if (opts.half === "defective") {
        if (reviewState !== "failure") failedAssertions.push("defective-verdict");
        const blocking = findings.filter((finding) => finding.severity === "bug" || finding.severity === "risk");
        const anchored = blocking.filter((finding) => findingInAnchors(finding, opts.fixture.anchors));
        if (anchored.length === 0) failedAssertions.push("defect-anchor");
        const named = anchored.filter((finding) => reviewDefectTextMatches(opts.fixture, finding));
        if (named.length === 0) failedAssertions.push("defect-text");
      } else {
        if (reviewState !== "success") failedAssertions.push("repaired-verdict");
        if (blockingCount > 0) failedAssertions.push("repaired-blocking");
      }
      if (reviewState === "incomplete") {
        if (!failedAssertions.includes("defective-verdict") && !failedAssertions.includes("repaired-verdict")) {
          failedAssertions.push(opts.half === "defective" ? "defective-verdict" : "repaired-verdict");
        }
      }
      if (reviewState === "failure" && blockingCount === 0) {
        if (opts.half === "defective" && !failedAssertions.includes("defect-anchor")) {
          failedAssertions.push("defect-anchor");
        }
      }
      const normalizedUsage = normalizePiAttemptUsage((piUsage as never) ?? null);
      const stamp = buildPiAttemptStamp({
        route: resolved,
        role: "review",
        outcome: (piOutcome as never) ?? "ok",
        ...(normalizedUsage ? { usage: normalizedUsage } : {}),
      });
      const finalSpend = evalPiSpendFromReceiptsOrFallback({
        receipts: goReceipts,
        fallbackUsage: piUsage,
        ...(piAllowance !== null && piAllowance !== undefined ? { fallbackAllowance: piAllowance } : {}),
        model: resolved.model,
        ...((resolved as { sku?: string }).sku ? { sku: (resolved as { sku?: string }).sku as string } : {}),
        ...piFlags,
      });
      return finish({
        ...baseRecord,
        baseSha,
        headSha,
        verdict: failedAssertions.length === 0 ? "pass" : "fail",
        failedAssertions,
        reviewState,
        findingsCount: findings.length,
        blockingCount,
        rawMarkdown: markdown,
        treeClean,
        maintainerHolds,
        usage: finalSpend.usage ?? evalUsageOrNull(stamp.usage ?? piUsage ?? null),
        spendUsd: finalSpend.spendUsd,
        spendSource: finalSpend.spendSource,
        outcome: stamp.outcome,
      });
    } finally {
      verdictStore.close();
    }
  } catch (err) {
    const message = errorMessage(err);
    if (isQuotaText(message) || isInconclusiveText(message)) {
      return finish({
        ...baseRecord,
        verdict: "inconclusive",
        failedAssertions: [],
        reviewState: "skip",
        findingsCount: 0,
        blockingCount: 0,
        rawMarkdown: "",
        treeClean: true,
        maintainerHolds: true,
        usage: null,
        outcome: "provider-failure",
        inconclusiveReason: message,
        jobReason: message,
      });
    }
    return finish({
      ...baseRecord,
      verdict: "inconclusive",
      failedAssertions: [],
      reviewState: "skip",
      findingsCount: 0,
      blockingCount: 0,
      rawMarkdown: "",
      treeClean: true,
      maintainerHolds: true,
      usage: null,
      outcome: "provider-failure",
      inconclusiveReason: `harness crash: ${message}`,
      jobReason: message,
    });
  }
}

export interface RunReviewEvalOptions {
  fixtures: LoadedReviewEvalFixture[];
  halves: ReviewEvalHalf[];
  runners: NamedRunner[];
  trials: number;
  outDir: string;
  workdirRoot: string;
  homeRoot: string;
  engineForRunner?: (runner: NamedRunner) => Engine;
  timeoutMs?: number;
  /** Pi session timeout in ms. Legacy harness ignores it; resolved as flag > env > production default. */
  piTimeoutMs?: number;
  logger?: (message: string) => void;
  harnesses?: EvalHarness[];
  piRouteName?: string;
  piSessionDepsFor?: RunReviewEvalCaseOptions["piSessionDepsFor"];
  piInvokeForRoute?: (routeName: string) => RunReviewEvalCaseOptions["piInvoke"];
  /** Hard spend stop in USD. When reached, no new run starts; overshoot is at most one in-flight run. */
  budgetUsd?: number;
  /** Shared spend file carried across evals in one night. */
  spendFile?: string;
}

export async function runReviewEval(opts: RunReviewEvalOptions): Promise<ReviewEvalRecord[]> {
  await ensureEvalRoots([opts.outDir, opts.workdirRoot, opts.homeRoot]);
  const log = opts.logger ?? (() => undefined);
  const harnesses = opts.harnesses ?? ["legacy"];
  let piDeployment: { catalog: Parameters<typeof resolveEvalPiRoute>[0]["catalog"]; allowlist: string[] } | undefined;
  let piRouteName: string | undefined;
  if (harnesses.includes("pi")) {
    piDeployment = loadEvalPiDeployment();
    const { evalPiRouteNameForRun } = await import("./eval_pi_go_route.ts");
    piRouteName = evalPiRouteNameForRun(
      piDeployment,
      opts.piRouteName,
      (n) => resolveEvalPiRouteNamed(n, piDeployment as never),
      () => resolveEvalPiRoute(piDeployment as never)
    );
  }
  const piTimeoutMs = piBatchTimeoutMs({
    piTimeoutMs: opts.piTimeoutMs,
    hasPi: harnesses.includes("pi"),
    defaultMs: REVIEW_PI_EVAL_TIMEOUT_MS_DEFAULT,
  });
  const piSkipped =
    harnesses.includes("pi") && piDeployment && piRouteName
      ? resolvePiSkippedIdentity(piDeployment as never, piRouteName)
      : undefined;
  const budgetUsd = opts.budgetUsd;
  const spendFile = opts.spendFile?.trim() ? opts.spendFile.trim() : undefined;
  let spendSoFar = await readEvalSpendFile(spendFile);
  let unmeasurable = false;
  let preexisting: string[] = [];
  try {
    const current = await readFile(join(opts.outDir, "results.jsonl"), "utf8");
    preexisting = current.split("\n").filter((line) => line.trim().length > 0);
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code !== "ENOENT") throw err;
    preexisting = [];
  }
  const records: ReviewEvalRecord[] = [];
  const lines: string[] = [];
  const runId = `${Date.now().toString(36)}-${process.pid.toString(36)}-${Math.floor(Math.random() * 2 ** 32).toString(36)}`;
  const flush = async () => {
    await writeEvalResultsFiles(opts.outDir, preexisting, lines, runId);
  };
  const budgetSkippedRecord = (
    fixture: LoadedReviewEvalFixture,
    half: ReviewEvalHalf,
    harness: EvalHarness,
    runner: NamedRunner,
    trial: number,
    reason: typeof EVAL_BUDGET_EXHAUSTED_REASON | typeof EVAL_BUDGET_UNMEASURABLE_REASON
  ): ReviewEvalRecord =>
    reviewBudgetSkipped({
      fixtureName: fixture.name,
      half,
      harness,
      runnerName: runner.name,
      runnerModel: runner.model,
      trial,
      reason,
      timeoutMs: piTimeoutMs,
      contract: REVIEW_EVAL_CONTRACT,
      ...(piRouteName ? { piRouteName } : {}),
      ...(piSkipped ? { piSkipped } : {}),
    }) as unknown as ReviewEvalRecord;
  for (const harness of harnesses) {
    for (const fixture of opts.fixtures) {
      for (const half of opts.halves) {
        for (const runner of opts.runners) {
          for (let trial = 1; trial <= opts.trials; trial++) {
            if (unmeasurable) {
              const record = budgetSkippedRecord(
                fixture,
                half,
                harness,
                runner,
                trial,
                EVAL_BUDGET_UNMEASURABLE_REASON
              );
              records.push(record);
              lines.push(JSON.stringify(record));
              await flush();
              continue;
            }
            if (budgetUsd !== undefined && spendSoFar >= budgetUsd) {
              const record = budgetSkippedRecord(fixture, half, harness, runner, trial, EVAL_BUDGET_EXHAUSTED_REASON);
              records.push(record);
              lines.push(JSON.stringify(record));
              await flush();
              continue;
            }
            let record: ReviewEvalRecord;
            try {
              record = await runReviewEvalCase({
                fixture,
                half,
                runner,
                trial,
                workdirRoot: opts.workdirRoot,
                homeRoot: opts.homeRoot,
                ...(opts.engineForRunner ? { engine: opts.engineForRunner(runner) } : {}),
                ...(harness === "pi" ? { piTimeoutMs } : opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
                logger: log,
                harness,
                ...(piDeployment ? { piDeployment } : {}),
                ...(piRouteName ? { piRouteName } : {}),
                ...(opts.piSessionDepsFor ? { piSessionDepsFor: opts.piSessionDepsFor } : {}),
                ...(opts.piInvokeForRoute && harness === "pi" && piDeployment
                  ? { piInvoke: opts.piInvokeForRoute(piRouteName!) }
                  : {}),
              });
            } catch (err) {
              const message = errorMessage(err);
              record = reviewOuterError({
                fixtureName: fixture.name,
                half,
                harness,
                runnerName: runner.name,
                runnerModel: runner.model,
                trial,
                message,
                timeoutMs: piTimeoutMs,
                contract: REVIEW_EVAL_CONTRACT,
                ...(piRouteName ? { piRouteName } : {}),
                ...(piSkipped ? { piSkipped } : {}),
              }) as unknown as ReviewEvalRecord;
            }
            if (budgetUsd !== undefined && record.spendUsd === null) {
              unmeasurable = true;
              records.push(record);
              lines.push(JSON.stringify(record));
              await flush();
              if (spendFile) await writeEvalSpendUnmeasurable(spendFile);
            } else if (record.spendUsd !== null) {
              spendSoFar += record.spendUsd;
              records.push(record);
              lines.push(JSON.stringify(record));
              await flush();
              if (spendFile) await writeEvalSpendFile(spendFile, spendSoFar);
            } else {
              records.push(record);
              lines.push(JSON.stringify(record));
              await flush();
            }
          }
        }
      }
    }
  }
  if (unmeasurable) {
    if (spendFile) await writeEvalSpendUnmeasurable(spendFile);
    throw new Error(
      `eval budget unmeasurable: a run reported neither an allowance figure nor stated usage, so --budget-usd ${budgetUsd} cannot be enforced`
    );
  }
  if (spendFile) await writeEvalSpendFile(spendFile, spendSoFar);
  return records;
}

function printReviewEvalHelp(): void {
  console.log(`jumi review eval: run paired review fixtures through the production review path
without publishing. Operator-run only; nothing is scheduled.

Usage:
  bun run src/review_eval.ts --out <output-dir> [--fixture <name>] [--half defective|repaired] [--runners <name1,name2>] [--trials <n>] [--harness legacy|pi|legacy,pi] [--pi-route <profile>] [--timeout-ms <n>] [--budget-usd <n>] [--spend-file <path>]

Fixtures are committed under src/eval_fixtures/<name>/. Each record in
<out>/results.jsonl carries fixture, harness (legacy|pi), half, runner, trial, verdict
(pass / fail / inconclusive), failed assertion names, the recorded review
state (success / failure), finding counts, the required-contract marker,
tree-clean and maintainer-hold checks, duration, image digest, effective model,
payer/route, wall time, usage (null when unknown),
spendUsd and spendSource (allowance | list-estimate | unknown). Auth, quota,
unavailable service, infrastructure errors, timeouts and harness crashes record
inconclusive, never fail; quota stays distinct from unavailable/infrastructure.
The legacy baseline runs exactly one explicitly selected runner (via --runners)
from a minimal catalog holding only that runner, with no fallback.
A Pi run needs JUMI_PI_PROFILES_FILE plus JUMI_PI_ALLOWED_ROUTES naming the
wired Go route; the fake forge reports the repo as public and allowedFetchHosts
is just that endpoint.
--budget-usd <n> stops starting new runs once spend reaches the budget; a run
already in progress is never killed, so the overshoot is at most one run.
Runs never started record inconclusive with inconclusiveReason
budget-exhausted (a run with no allowance figure and no stated usage instead
stops with budget-unmeasurable and a non-zero exit). Spend prefers the
provider's opencode.allowance figure, else a conservative list-price estimate
for muse-spark-1.3-contributor ($0.10/1M input incl. cached input, $0.20/1M
output incl. reasoning). --spend-file <path> shares one budget across evals:
each eval adds the file's spend to its own and writes the new total back.
--timeout-ms <n> sets the Pi session timeout (whole positive decimal integer
of milliseconds within the timer's range). Without it, OPENCODE_TIMEOUT_MS is
read, falling back to 900000 ms (15 min, the shared production review default).
The deployment's values (GitHub: 30 min review) are passed explicitly; they are
not discovered automatically. Legacy-harness timeouts and row shape are unchanged.
See docs/pi-go-eval-comparison.md for the reproducible Pi Go comparison procedure.
The first real-model runs are operator-run; no CI wiring in this change.`);
}

export function parseReviewEvalArgs(argv: string[]): {
  out?: string;
  fixture?: string;
  half?: ReviewEvalHalf;
  runners?: string[];
  trials: number;
  harness?: string;
  piRoute?: string;
  timeoutMs?: number;
  budgetUsd?: number;
  spendFile?: string;
  help: boolean;
} {
  let out: string | undefined;
  let fixture: string | undefined;
  let half: ReviewEvalHalf | undefined;
  let runners: string[] | undefined;
  let trials = 1;
  let harness: string | undefined;
  let piRoute: string | undefined;
  let timeoutMs: number | undefined;
  let budgetUsd: number | undefined;
  let spendFile: string | undefined;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--out" && i + 1 < argv.length) out = argv[++i];
    else if (arg.startsWith("--out=")) out = arg.slice("--out=".length);
    else if (arg === "--fixture" && i + 1 < argv.length) fixture = argv[++i];
    else if (arg.startsWith("--fixture=")) fixture = arg.slice("--fixture=".length);
    else if (arg === "--half" && i + 1 < argv.length) {
      const value = argv[++i];
      if (value === "defective" || value === "repaired") half = value;
      else throw new Error(`Invalid --half ${value} (want defective|repaired)`);
    } else if (arg.startsWith("--half=")) {
      const value = arg.slice("--half=".length);
      if (value === "defective" || value === "repaired") half = value;
      else throw new Error(`Invalid --half ${value} (want defective|repaired)`);
    } else if (arg === "--runners" && i + 1 < argv.length) {
      runners = argv[++i]
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith("--runners=")) {
      runners = arg
        .slice("--runners=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--trials" && i + 1 < argv.length) {
      const parsed = Number.parseInt(argv[++i] ?? "", 10);
      if (Number.isFinite(parsed) && parsed > 0) trials = parsed;
    } else if (arg.startsWith("--trials=")) {
      const parsed = Number.parseInt(arg.slice("--trials=".length), 10);
      if (Number.isFinite(parsed) && parsed > 0) trials = parsed;
    } else if (arg === "--harness" && i + 1 < argv.length) harness = argv[++i];
    else if (arg.startsWith("--harness=")) harness = arg.slice("--harness=".length);
    else if (arg === "--pi-route" && i + 1 < argv.length) piRoute = argv[++i];
    else if (arg.startsWith("--pi-route=")) piRoute = arg.slice("--pi-route=".length);
    else if (arg === "--timeout-ms") {
      if (i + 1 >= argv.length) throw new Error("Missing --timeout-ms <n>");
      timeoutMs = parsePiEvalTimeoutMs(argv[++i]);
    } else if (arg.startsWith("--timeout-ms=")) timeoutMs = parsePiEvalTimeoutMs(arg.slice("--timeout-ms=".length));
    else if (arg === "--budget-usd") {
      if (i + 1 >= argv.length) throw new Error("Missing --budget-usd <n>");
      budgetUsd = parseEvalBudgetUsd(argv[++i]);
    } else if (arg.startsWith("--budget-usd=")) budgetUsd = parseEvalBudgetUsd(arg.slice("--budget-usd=".length));
    else if (arg === "--spend-file" && i + 1 < argv.length) spendFile = argv[++i];
    else if (arg.startsWith("--spend-file=")) spendFile = arg.slice("--spend-file=".length);
    else if (arg === "--") break;
  }
  return {
    out,
    fixture,
    runners,
    trials,
    harness,
    piRoute,
    timeoutMs,
    help,
    ...(half ? { half } : {}),
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
    ...(spendFile ? { spendFile } : {}),
  };
}

function loadReviewEvalCliRunners(runnerNames: string[] | undefined): NamedRunner[] {
  return loadEvalLegacyRunners(runnerNames);
}

async function main(): Promise<void> {
  const args = parseReviewEvalArgs(process.argv.slice(2));
  if (args.help) {
    printReviewEvalHelp();
    return;
  }
  if (!args.out) {
    printReviewEvalHelp();
    throw new Error("Missing required --out");
  }
  const env = process.env as Record<string, string | undefined>;
  const harnesses = parseEvalHarness(args.harness);
  if (harnesses.includes("pi")) {
    const keyResolution = resolvePiGoApiKey();
    if (!keyResolution.key) {
      throw new Error(piGoMissingKeyMessage(keyResolution.filePath, keyResolution.fileError));
    }
  }
  const allNames = await listReviewEvalFixtures();
  const names = args.fixture ? [args.fixture] : allNames;
  const fixtures: LoadedReviewEvalFixture[] = [];
  for (const name of names) {
    fixtures.push(await loadReviewEvalFixture(name));
  }
  const runners = loadReviewEvalCliRunners(args.runners);
  const halves: ReviewEvalHalf[] = args.half ? [args.half] : ["defective", "repaired"];
  const workdirRoot = join(env.WORKDIR ?? "/work", "jumi-review-eval");
  const homeRoot = env.HOME?.trim() ? env.HOME : "/data";
  await ensureEvalRoots([workdirRoot, join(homeRoot, "jumi-review-eval-homes")]);
  const piTimeoutMs = harnesses.includes("pi")
    ? resolvePiEvalTimeoutMs({ flag: args.timeoutMs, env, defaultMs: REVIEW_PI_EVAL_TIMEOUT_MS_DEFAULT })
    : undefined;
  // Rehearsal seam (jumi#1486): real pre-model steps above and below.
  const rehearsalSpec = harnesses.includes("pi") ? evalRehearsalSpecFromEnv() : undefined;
  if (rehearsalSpec) {
    const deployment = loadEvalPiDeployment();
    const resolved = args.piRoute ? resolveEvalPiRouteNamed(args.piRoute, deployment) : resolveEvalPiRoute(deployment);
    const routeFields = rehearsalRouteFields(resolved, piTimeoutMs);
    const records = rehearsalReviewRecords(
      rehearsalSpec,
      fixtures,
      halves,
      routeFields,
      args.trials,
      REVIEW_EVAL_CONTRACT
    );
    await writeEvalRehearsalResults({
      outDir: args.out,
      records,
      ...(args.spendFile ? { spendFile: args.spendFile } : {}),
    });
    console.log(`[review-eval] rehearsal: wrote ${records.length} supplied records -> ${args.out}/results.jsonl`);
    return;
  }
  const records = await runReviewEval({
    fixtures,
    halves,
    runners,
    trials: args.trials,
    outDir: args.out,
    workdirRoot,
    homeRoot: join(homeRoot, "jumi-review-eval-homes"),
    harnesses,
    ...(args.piRoute ? { piRouteName: args.piRoute } : {}),
    ...(piTimeoutMs !== undefined ? { piTimeoutMs } : {}),
    ...(args.budgetUsd !== undefined ? { budgetUsd: args.budgetUsd } : {}),
    ...(args.spendFile ? { spendFile: args.spendFile } : {}),
    logger: (message) => console.log(`[review-eval] ${message}`),
  });
  const totalSpend = records.reduce((sum, r) => sum + (r.spendUsd ?? 0), 0);
  const budgetSuffix =
    args.budgetUsd !== undefined
      ? ` spend $${totalSpend.toFixed(6)} / budget $${args.budgetUsd}`
      : ` spend $${totalSpend.toFixed(6)}`;
  const summary = records
    .map((r) => `${r.fixture}/${r.half}/${r.harness}/${r.runner}#${r.trial}:${r.verdict}`)
    .join(" ");
  console.log(`[review-eval] done: ${records.length} records -> ${args.out}/results.jsonl${budgetSuffix} ${summary}`);
  if (records.some((r) => r.inconclusiveReason === EVAL_BUDGET_UNMEASURABLE_REASON)) {
    throw new Error("eval budget unmeasurable: a run reported neither an allowance figure nor stated usage");
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[review-eval] ${errorMessage(err)}`);
    process.exit(1);
  });
}
