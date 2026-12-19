import { createHash } from "node:crypto";
import { type CiRefreshRecord, parseCiRefreshes } from "./ci_refresh.ts";
import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import type { ActionJob, BranchProtection, Check, CheckState, Forge, Pull } from "./ports.ts";
import { fallbackPolicyDeployment, resolveRepoPolicy } from "./repo_policy.ts";
import { type CiGateWait, DEFAULT_CI_GATE_WAIT, effectiveCiGateWait, type RepoSettingsLoad } from "./repo_settings.ts";
import { type SkipLatchKey, type SkipLatchStore, skipLatchesFor, skipLatchStoreFromPath } from "./skip_latches.ts";
import { errorMessage } from "./util/error.ts";

type CiApi = Pick<Forge, "listCommitStatuses" | "listCheckRuns" | "listActionJobs" | "getActionJobLogs">;

export const JUMI_REVIEW_CONTEXT = "jumi/opencode-review";
export const CI_LOG_FILE = "JUMI_CI.md";
const CI_LOG_MAX_BYTES = 64 * 1024;
const CI_LOG_MIN_BYTES = 32 * 1024;
const CI_LOG_CONTEXT_LINES = 80;

interface CiHandledCheck {
  sha: string;
  checkName: string;
  logHash: string;
}

interface RerunRecord {
  sha: string;
  checkName: string;
}

interface CiEscalationRecord {
  sha: string;
  check: string;
  reason: string;
}

export interface CiFollowUpState {
  prNumber: number;
  handled: CiHandledCheck[];
  /**
   * One automatic rerun per (head SHA, check name). Never includes logHash.
   * Legacy storage name is `flakeReruns`; it now tracks the generic
   * post-`no_changes` rerun, not a regex-classified flake.
   */
  flakeReruns?: RerunRecord[];
  /** One mechanical base refresh per (base SHA, check name). Never includes logHash. */
  ciRefreshes?: CiRefreshRecord[];
  /** Escalated red heads: no rerun or follow-up runs again on that head. */
  escalations?: CiEscalationRecord[];
  updatedAt: string;
}

export interface FailedCheck {
  name: string;
  state: Extract<CheckState, "failure" | "error">;
  description: string;
  targetUrl?: string;
  jobId?: number;
  runId?: number;
  capped: string;
  logHash: string;
  /** True when `capped` cut the full log (diagnostic cap or tail cut). */
  truncated?: boolean;
  /** `sha256(checkName + normalised failureLines)`, absent when no failure lines. */
  fingerprint?: string;
}

export interface CiCheckSummary {
  name: string;
  conclusion: string;
  duration?: string;
  url?: string;
}

export interface CiInspection {
  sha: string;
  pending: boolean;
  failed: FailedCheck[];
  unhandled: FailedCheck[];
  empty: boolean;
  /** A forge list call threw, so `empty` / `pending` / `failed` may be incomplete. */
  lookupFailed?: boolean;
  /** Deduped non-Jumi checks seen on the head (`latestStatuses` order, non-success first). */
  checks: CiCheckSummary[];
  /** Pending checks that are not required by branch protection. Only set when a required set was applied. */
  pendingOptional: string[];
  baseSha?: string;
  baseResults?: import("./ci_base.ts").BaseCheckResult[];
  baseLookupFailed?: boolean;
}

export const CI_PENDING_REASON = "CI still pending";
export const CI_FAILED_REASON = "CI failed";
export const CI_LOOKUP_FAILED_REASON = "CI lookup failed";
/** Lists succeeded and no sibling check exists yet. Waits on the lookup budget, then reviews. */
export const CI_ABSENT_REASON = "CI not started";
/** Posted and prompted once the lookup budget expires with still no checks. */
export const CI_ABSENT_NOTE = "This repository has no CI checks on this head.";
/** Growing waits before a review whose CI lookup keeps failing is given up. */
export const CI_LOOKUP_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;
export const CI_LOOKUP_MAX_ATTEMPTS = 8;
export const CI_LOOKUP_BUDGET_MS = 10 * 60 * 1000;
export const CI_LOOKUP_RETRY_PREFIX = "ci-lookup-retry:";

/**
 * Router-side waiting markers for review rows whose CI is not yet ready.
 * Stored in `review_jobs.error` with `leased_until` in the future so control's
 * `peekRunnable`/`lease` (which already filter on `leased_until`) skips them
 * without any forge access. The CI-completion wake promotes the same row to
 * dispatchable; the Job's own CI check stays as a race backstop.
 */
export const CI_PENDING_WAIT_PREFIX = "ci-wait-pending:";
export const CI_ABSENT_WAIT_PREFIX = "ci-wait-absent:";
/** Fallback so a missed wake does not hide a pending row forever. */
const CI_PENDING_WAIT_FALLBACK_MS = 24 * 60 * 60 * 1000;

function isCiPendingWaitMarker(error: string | null | undefined): boolean {
  return Boolean(error?.startsWith(CI_PENDING_WAIT_PREFIX));
}

function isCiAbsentWaitMarker(error: string | null | undefined): boolean {
  return Boolean(error?.startsWith(CI_ABSENT_WAIT_PREFIX));
}

/** Any router waiting marker (pending or absent). Distinct from `ci-lookup-retry`. */
export function isCiWaitMarker(error: string | null | undefined): boolean {
  return isCiPendingWaitMarker(error) || isCiAbsentWaitMarker(error);
}

export function encodeCiPendingWait(firstSeenMs: number): string {
  return `${CI_PENDING_WAIT_PREFIX}${firstSeenMs}`;
}

export function encodeCiAbsentWait(firstSeenMs: number): string {
  return `${CI_ABSENT_WAIT_PREFIX}${firstSeenMs}`;
}

function parseCiWaitMarker(
  error: string | null | undefined
): { kind: "pending" | "absent"; firstSeen: number } | undefined {
  if (!error) return undefined;
  let kind: "pending" | "absent" | undefined;
  let rest: string | undefined;
  if (error.startsWith(CI_PENDING_WAIT_PREFIX)) {
    kind = "pending";
    rest = error.slice(CI_PENDING_WAIT_PREFIX.length);
  } else if (error.startsWith(CI_ABSENT_WAIT_PREFIX)) {
    kind = "absent";
    rest = error.slice(CI_ABSENT_WAIT_PREFIX.length);
  } else {
    return undefined;
  }
  const firstSeen = Number(rest.split(":")[0]);
  if (!Number.isFinite(firstSeen)) return undefined;
  return { kind, firstSeen };
}

export interface CiWaitPlan {
  untilMs: number;
  marker: string;
}

/**
 * Decide whether a fresh `CiInspection` (same shape the review path uses)
 * should make the new review row wait instead of dispatchable.
 * - pending -> wait with long fallback (wake promotes early).
 * - empty / lookupFailed -> wait until the lookup budget expires (wake promotes early).
 * - failed / success -> no wait; existing failed handling applies.
 * - `wait=none` never waits: the router gate dispatches at once and the
 *   review job runs without the CI-absent budget.
 */
export function ciWaitForInspection(ci: CiInspection, nowMs: number, wait?: CiGateWait): CiWaitPlan | undefined {
  if (wait === "none") return undefined;
  if (ci.pending) {
    return { untilMs: nowMs + CI_PENDING_WAIT_FALLBACK_MS, marker: encodeCiPendingWait(nowMs) };
  }
  if (ci.failed.length > 0) return undefined;
  if (ci.empty || ci.lookupFailed) {
    return { untilMs: nowMs + CI_LOOKUP_BUDGET_MS, marker: encodeCiAbsentWait(nowMs) };
  }
  return undefined;
}

/** Non-terminal review skips that wait for a later sibling-check wake. */
export function isCiWaitSkipReason(reason: string | null | undefined): boolean {
  return (
    reason === CI_PENDING_REASON ||
    reason === CI_FAILED_REASON ||
    reason === CI_LOOKUP_FAILED_REASON ||
    reason === CI_ABSENT_REASON
  );
}

export function isCiLookupRetryMarker(error: string | null | undefined): boolean {
  return Boolean(error?.startsWith(CI_LOOKUP_RETRY_PREFIX));
}

function parseCiLookupMarker(error: string | null | undefined): { count: number; firstFailAt: number } | undefined {
  if (!isCiLookupRetryMarker(error) || !error) return undefined;
  const parts = error.slice(CI_LOOKUP_RETRY_PREFIX.length).split(":");
  const count = Number(parts[0]);
  const firstFailAt = Number(parts[1]);
  if (!Number.isFinite(count) || count < 1 || !Number.isFinite(firstFailAt)) return undefined;
  return { count, firstFailAt };
}

export function encodeCiLookupMarker(count: number, firstFailAt: number): string {
  return `${CI_LOOKUP_RETRY_PREFIX}${count}:${firstFailAt}`;
}

function ciLookupBackoffMs(count: number): number {
  const index = Math.min(Math.max(count, 1), CI_LOOKUP_BACKOFF_MS.length) - 1;
  return CI_LOOKUP_BACKOFF_MS[index] ?? 300_000;
}

export type CiLookupDecision =
  | { action: "requeue"; count: number; firstFailAt: number; backoffMs: number; marker: string }
  | { action: "exhaust"; reason: string };

export function decideCiLookupRetry(prevError: string | null | undefined, nowMs: number): CiLookupDecision {
  const prev = parseCiLookupMarker(prevError);
  if (prev) {
    const count = prev.count + 1;
    if (count >= CI_LOOKUP_MAX_ATTEMPTS || nowMs - prev.firstFailAt >= CI_LOOKUP_BUDGET_MS) {
      return { action: "exhaust", reason: CI_LOOKUP_FAILED_REASON };
    }
    return {
      action: "requeue",
      count,
      firstFailAt: prev.firstFailAt,
      backoffMs: ciLookupBackoffMs(count),
      marker: encodeCiLookupMarker(count, prev.firstFailAt),
    };
  }
  // A row promoted after a router-side absent/pending wait still carries the
  // wait marker. Anchor the retry ladder to the router's `firstSeen` instead
  // of restarting the budget from now.
  const wait = parseCiWaitMarker(prevError);
  if (wait) {
    if (nowMs - wait.firstSeen >= CI_LOOKUP_BUDGET_MS) {
      return { action: "exhaust", reason: CI_LOOKUP_FAILED_REASON };
    }
    return {
      action: "requeue",
      count: 1,
      firstFailAt: wait.firstSeen,
      backoffMs: ciLookupBackoffMs(1),
      marker: encodeCiLookupMarker(1, wait.firstSeen),
    };
  }
  if (CI_LOOKUP_MAX_ATTEMPTS <= 1) {
    return { action: "exhaust", reason: CI_LOOKUP_FAILED_REASON };
  }
  return {
    action: "requeue",
    count: 1,
    firstFailAt: nowMs,
    backoffMs: ciLookupBackoffMs(1),
    marker: encodeCiLookupMarker(1, nowMs),
  };
}

const PENDING_JOB_STATUS = new Set([
  "queued",
  "waiting",
  "in_progress",
  "running",
  "requested",
  "pending",
  "unknown",
  "blocked",
  "action_required",
]);
const FAILED_JOB_RESULT = new Set(["failure", "error", "timed_out", "startup_failure"]);

const UNPACK_NOISE =
  /^(Unpacking |Selecting previously unselected |Preparing to unpack |Setting up |Processing triggers for |Get:\d|Hit:\d|Ign:\d|Fetched \d|Reading package lists|Building dependency tree| {2}inflating:| {2}creating: |Extracting |Unzipping )/i;

function emptyInspection(sha: string): CiInspection {
  return { sha, pending: false, failed: [], unhandled: [], empty: true, checks: [], pendingOptional: [] };
}

export function actionJobCheckState(job: ActionJob): CheckState | undefined {
  const status = (job.status ?? "").trim().toLowerCase();
  const conclusion = (job.conclusion ?? "").trim().toLowerCase();
  if (PENDING_JOB_STATUS.has(status)) return "pending";
  if (status === "completed") {
    // A completed job without its conclusion is not evidence of success.
    if (!conclusion) return "pending";
    if (FAILED_JOB_RESULT.has(conclusion)) return conclusion === "error" ? "error" : "failure";
    if (PENDING_JOB_STATUS.has(conclusion)) return "pending";
    return "success";
  }
  const result = conclusion || status;
  if (!result) return undefined;
  if (FAILED_JOB_RESULT.has(result)) return result === "error" ? "error" : "failure";
  if (PENDING_JOB_STATUS.has(result)) return "pending";
  if (result === "completed") return "pending";
  return "success";
}

export function checksFromActionJobs(jobs: ActionJob[], sha: string): Check[] {
  const needle = sha.toLowerCase();
  const checks: Check[] = [];
  for (const job of jobs) {
    if ((job.head_sha ?? "").toLowerCase() !== needle) continue;
    const state = actionJobCheckState(job);
    if (!state) continue;
    checks.push({
      id: job.id,
      context: job.name || `job-${job.id}`,
      state,
      status: state,
      jobId: job.id,
      target_url: job.html_url,
    });
  }
  return checks;
}

/** Merge forge rows with live jobs; live wins, latest-by-jobId wins, Jumi contexts dropped. */
export function mergeForgeAndLiveChecks(fromForge: Check[], live: Check[], sha: string): Check[] {
  const matchedLive = new Set<Check>();
  const merged = fromForge.map((forge) => {
    const matches = live.filter((check) => {
      const job = { id: check.jobId ?? 0, name: check.context ?? "", head_sha: sha };
      return jobMatchesCheck(job, forge.context ?? "", sha);
    });
    if (matches.length === 0) return forge;
    for (const check of matches) matchedLive.add(check);
    const latest = matches.reduce((a, b) => ((b.jobId ?? 0) > (a.jobId ?? 0) ? b : a));
    const state = commitStatusState(latest);
    return { ...forge, state, status: state };
  });
  return latestStatuses([...merged, ...live.filter((check) => !matchedLive.has(check))]).filter(
    (status) => !isJumiReviewContext(status.context)
  );
}

export function reviewSkipReasonForCi(ci: CiInspection, wait?: CiGateWait): string | undefined {
  if (wait === "none") {
    // Red checks are unchanged in every mode; pending and absent never skip.
    if (ci.failed.length > 0) return CI_FAILED_REASON;
    if (ci.lookupFailed) return CI_LOOKUP_FAILED_REASON;
    return undefined;
  }
  if (ci.pending) return CI_PENDING_REASON;
  if (ci.failed.length > 0) return CI_FAILED_REASON;
  // A thrown list hides checks. Rows from the calls that worked are not a green bill, and not "no CI".
  if (ci.lookupFailed) return CI_LOOKUP_FAILED_REASON;
  if (ci.empty) return CI_ABSENT_REASON;
  return undefined;
}

function commitStatusState(status: Check): CheckState | undefined {
  return status.state ?? status.status;
}

export function isJumiReviewContext(context: string | undefined): boolean {
  return (context ?? "") === JUMI_REVIEW_CONTEXT;
}

/**
 * True when the base branch requires the `jumi/opencode-review` status
 * check. Shared by the automerge gate and the head settings `mode: off`
 * failure so the gate changes in one place.
 */
export function branchRequiresReviewCheck(
  branch: Pick<BranchProtection, "enableStatusCheck" | "requiredContexts">
): boolean {
  return branch.enableStatusCheck === true && (branch.requiredContexts ?? []).includes(JUMI_REVIEW_CONTEXT);
}

/** Required contexts that gate `pending`, with Jumi's own review check removed. */
function requiredCiContextsForPending(requiredContexts: readonly string[] | undefined): string[] {
  return (requiredContexts ?? []).filter(
    (context) => typeof context === "string" && context.length > 0 && !isJumiReviewContext(context)
  );
}

/**
 * True when a reported check covers a required context. Exact matches cover
 * the Gitea and GitHub shapes (the required name equals the forge context).
 * The suffix fallbacks cover a required bare job name against a forge
 * `workflow / job (event)` context (or the reverse) so a naming-shape
 * difference never reads a reported check as missing.
 * The event-suffix fallback treats `workflow / job (push)` and
 * `workflow / job (pull_request)` as the same check: base runs on `push`
 * while the head runs on `pull_request`, and the base-attribution gate must
 * not miss them. Only the trailing ` (<event>)` is ignored, and only when
 * the remaining prefix still matches by one of the rules above. Only known
 * forge workflow-trigger event names are stripped; anything else in parens
 * (matrix legs like `build (arm)` vs `build (x64)`) is part of the check
 * name and must not collapse.
 */
const CI_EVENT_NAMES = new Set([
  "push",
  "pull_request",
  "pull_request_target",
  "workflow_dispatch",
  "workflow_call",
  "schedule",
  "merge_group",
  "release",
]);
function stripCiEventSuffix(name: string): string {
  const match = /\s+\(([^/()]+)\)\s*$/.exec(name);
  if (!match) return name;
  if (!CI_EVENT_NAMES.has(match[1].trim().toLowerCase())) return name;
  return name.slice(0, match.index);
}

function requiredMatchesCheck(checkContext: string | undefined, required: string): boolean {
  if (!checkContext) return false;
  if (checkContext === required) return true;
  if (checkContext.endsWith(` / ${required}`)) return true;
  if (required.endsWith(` / ${checkContext}`)) return true;
  if (checkContext.includes(` / ${required} (`)) return true;
  if (required.includes(` / ${checkContext} (`)) return true;
  const strippedContext = stripCiEventSuffix(checkContext);
  const strippedRequired = stripCiEventSuffix(required);
  if (strippedContext !== checkContext || strippedRequired !== required) {
    if (strippedContext === strippedRequired) return true;
    if (strippedContext.endsWith(` / ${strippedRequired}`)) return true;
    if (strippedRequired.endsWith(` / ${strippedContext}`)) return true;
    if (strippedContext.includes(` / ${strippedRequired} (`)) return true;
    if (strippedRequired.includes(` / ${strippedContext} (`)) return true;
  }
  return false;
}

/**
 * Reported check covering a required context, preferring an exact context
 * match over alias matches regardless of input order. Alias matching stays
 * as a fallback where no exact check exists.
 */
function findRequiredCheck(checks: readonly Check[], required: string): Check | undefined {
  const exact = checks.find((status) => status.context === required);
  if (exact) return exact;
  return checks.find((status) => requiredMatchesCheck(status.context, required));
}

export interface RequiredCiResolver {
  getBranch?: (owner: string, repo: string, branch: string) => Promise<BranchProtection>;
  getPR?: (owner: string, repo: string, index: number) => Promise<Pull>;
}

/**
 * Single helper every `pending` gate uses to read the base branch's required
 * check set. Returns the required contexts (Jumi's own review check removed)
 * when branch protection enables status checks and names at least one other
 * context. Returns `undefined` for every fallback case — no base branch, no
 * `getBranch`, an unreadable branch, disabled checks, or no required contexts
 * besides Jumi's own — so callers keep today's any-check behaviour. Logs the
 * fallback once per call; never throws.
 */
export async function resolveRequiredCiContexts(
  api: RequiredCiResolver,
  opts: {
    owner: string;
    repo: string;
    prNumber?: number;
    issueNumber?: number;
    baseBranch?: string;
    log?: (message: string) => void;
  }
): Promise<string[] | undefined> {
  const ref = opts.prNumber ?? opts.issueNumber;
  const label = `${opts.owner}/${opts.repo}${ref !== undefined ? `#${ref}` : ""}`;
  let baseBranch = opts.baseBranch;
  if (!baseBranch && opts.prNumber !== undefined && typeof api.getPR === "function") {
    try {
      const pr = await api.getPR(opts.owner, opts.repo, opts.prNumber);
      baseBranch = pr?.base?.ref;
    } catch (err) {
      if (isGithubRateLimitWaitError(err) || isGithubRateLimitError(err)) throw err;
      opts.log?.(
        `CI required checks unreadable for ${label}: base branch unreadable (${errorMessage(err)}); falling back to any-check pending`
      );
      return undefined;
    }
  }
  if (!baseBranch) {
    opts.log?.(`CI required checks unreadable for ${label}: no base branch; falling back to any-check pending`);
    return undefined;
  }
  if (typeof api.getBranch !== "function") {
    opts.log?.(
      `CI required checks unreadable for ${label}: branch requirements are not readable; falling back to any-check pending`
    );
    return undefined;
  }
  let branch: BranchProtection;
  try {
    branch = await api.getBranch(opts.owner, opts.repo, baseBranch);
  } catch (err) {
    if (isGithubRateLimitWaitError(err) || isGithubRateLimitError(err)) throw err;
    opts.log?.(
      `CI required checks unreadable for ${label}: ${baseBranch} unreadable (${errorMessage(err)}); falling back to any-check pending`
    );
    return undefined;
  }
  if (branch.enableStatusCheck !== true) {
    opts.log?.(
      `CI required checks unreadable for ${label}: ${baseBranch} requires no status checks; falling back to any-check pending`
    );
    return undefined;
  }
  const required = requiredCiContextsForPending(branch.requiredContexts);
  if (required.length === 0) {
    opts.log?.(
      `CI required checks unreadable for ${label}: ${baseBranch} names no required checks; falling back to any-check pending`
    );
    return undefined;
  }
  return required;
}

export function checkDurationMs(check: Check): number | undefined {
  const start = Date.parse(check.created_at ?? "");
  const end = Date.parse(check.updated_at ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
  const ms = end - start;
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  return ms;
}

export function formatCheckDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h${minutes}m${seconds}s`;
  if (minutes > 0) return `${minutes}m${seconds}s`;
  return `${seconds}s`;
}

/**
 * Summaries for the `<ci_results>` review-prompt block. Input is the already
 * deduped non-Jumi check list `inspectCi` merged from statuses, check runs,
 * and live Action jobs, so no forge call happens here. Non-success
 * conclusions sort first so a cap keeps them.
 */
export function summarizeCiChecks(checks: Check[]): CiCheckSummary[] {
  const out: CiCheckSummary[] = [];
  for (const check of checks) {
    const name = check.context ?? "";
    if (!name || isJumiReviewContext(name)) continue;
    const summary: CiCheckSummary = { name, conclusion: commitStatusState(check) ?? "success" };
    const ms = checkDurationMs(check);
    if (ms !== undefined) summary.duration = formatCheckDuration(ms);
    const url = check.target_url ?? check.url;
    if (url) summary.url = url;
    out.push(summary);
  }
  out.sort((a, b) => {
    const aBad = a.conclusion === "success" ? 1 : 0;
    const bBad = b.conclusion === "success" ? 1 : 0;
    if (aBad !== bBad) return aBad - bBad;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return out;
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function latestStatuses(statuses: Check[]): Check[] {
  const byContext = new Map<string, Check>();
  for (const status of statuses) {
    const context = status.context ?? "";
    if (!context) continue;
    const prev = byContext.get(context);
    if (!prev) {
      byContext.set(context, status);
      continue;
    }
    const prevId = typeof prev.id === "number" ? prev.id : 0;
    const nextId = typeof status.id === "number" ? status.id : 0;
    if (nextId > prevId) {
      byContext.set(context, status);
      continue;
    }
    if (nextId === prevId) {
      const prevTs = Date.parse(prev.updated_at ?? prev.created_at ?? "") || 0;
      const nextTs = Date.parse(status.updated_at ?? status.created_at ?? "") || 0;
      if (nextTs >= prevTs) byContext.set(context, status);
    }
  }
  return [...byContext.values()];
}

export function dropUnpackNoise(log: string): string {
  return log
    .split(/\r?\n/)
    .filter((line) => !UNPACK_NOISE.test(line))
    .join("\n");
}

function trimToBytes(text: string, maxBytes: number, keepTail: boolean): string {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  const slice = keepTail ? bytes.subarray(bytes.byteLength - maxBytes) : bytes.subarray(0, maxBytes);
  return new TextDecoder().decode(slice);
}

export function capFailedJobLog(log: string): string {
  const cleaned = dropUnpackNoise(log);
  const lines = cleaned.split(/\r?\n/);
  let errorIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes("##[error]")) {
      errorIdx = i;
      break;
    }
  }
  const half = Math.floor(CI_LOG_CONTEXT_LINES / 2);
  let start: number;
  let end: number;
  if (errorIdx < 0) {
    start = Math.max(0, lines.length - CI_LOG_CONTEXT_LINES);
    end = lines.length;
  } else {
    start = Math.max(0, errorIdx - half);
    end = Math.min(lines.length, errorIdx + half + 1);
  }
  let window = lines.slice(start, end);
  let text = window.join("\n");
  if (new TextEncoder().encode(text).byteLength < CI_LOG_MIN_BYTES && (start > 0 || end < lines.length)) {
    const extra = Math.ceil((CI_LOG_MIN_BYTES - new TextEncoder().encode(text).byteLength) / 80);
    start = Math.max(0, start - extra);
    end = Math.min(lines.length, end + extra);
    window = lines.slice(start, end);
    text = window.join("\n");
  }
  return trimToBytes(text, CI_LOG_MAX_BYTES, true);
}

function stripGiteaLogTimestamp(line: string): string {
  return line.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+/, "").trimStart();
}

const FAIL_OR_ERROR_LINE =
  /^(?:\(fail\)|##\[error\]|::error(?:\s|::)|Error:|fatal:|dpkg:|Error response from daemon:|ERROR:|FAIL:|FAILED\b|helm:|Failed to connect\b|Could not resolve host\b|(?:tofu|terraform)\b|reading manifest\b)/;

function stripErrorCommand(line: string): string | undefined {
  if (!line.startsWith("::error")) return line;
  const rest = line.slice("::error".length);
  const sep = rest.indexOf("::");
  if (sep === -1) return undefined;
  const message = rest.slice(sep + 2).trimStart();
  if (!message) return undefined;
  return message;
}

function failOrErrorLines(capped: string): string[] {
  const out: string[] = [];
  for (const raw of capped.split(/\r?\n/)) {
    const line = stripGiteaLogTimestamp(raw);
    if (line.startsWith("(pass)")) continue;
    if (!FAIL_OR_ERROR_LINE.test(line)) continue;
    const stripped = stripErrorCommand(line);
    if (stripped === undefined) continue;
    out.push(stripped);
  }
  return out;
}

function isGenericCiFooter(line: string): boolean {
  return /process completed with exit code/i.test(line);
}

export function failureLines(capped: string): string[] {
  return failOrErrorLines(capped).filter((line) => !isGenericCiFooter(line));
}

/**
 * Normalise one failure line for cross-PR fingerprinting. Strips timestamps,
 * durations, and runner temp paths (Gitea `.../act/<hash>/hostexecutor/...`,
 * GitHub `/home/runner/work/<repo>/<repo>/...`). Keeps line numbers (`:12`)
 * which are stable on a given default branch.
 */
export function normalizeFailureLine(line: string): string {
  let value = line.trim();
  // Generic leading timestamps (Gitea already stripped above, keep others).
  value = value.replace(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\s+/, "");
  value = value.replace(/^\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+/, "");
  // Gitea act hostexecutor temp path (`.../act/<hash>/hostexecutor/...`,
  // including `gitea-act` variants).
  value = value.replace(/[^\s]*act[^/\s]*\/[^/\s]+\/hostexecutor[^\s]*/g, "<ACT_PATH>");
  // GitHub runner work prefix: keep the repo-relative suffix.
  value = value.replace(/\/home\/runner\/work\/[^/\s]+\/[^/\s]+/g, "<RUNNER_WORK>");
  // Embedded ISO timestamps.
  value = value.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, "<TS>");
  value = value.replace(/\b\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2}\b/g, "<TS>");
  // Durations (`12.3s`, `1500ms`, `5m30s`, `took 2 minutes`). Line numbers
  // (`file:12`, `:12:`) carry no unit and are kept.
  value = value.replace(/\b\d+(?:\.\d+)?\s*(?:ms|s(?:ec(?:ond)?s?)?|m(?:in(?:ute)?s?)?|h(?:ours?)?)\b/gi, "<DUR>");
  // Remaining bare clock times.
  value = value.replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<TS>");
  return value.replace(/\s+/g, " ").trim();
}

function normalizeFailureLines(lines: readonly string[]): string[] {
  return lines.map((line) => normalizeFailureLine(line)).filter((line) => line.length > 0);
}

/**
 * Cross-PR failure fingerprint: `sha256(checkName + normalised failureLines)`.
 * With no failure lines there is no fingerprint and today's behaviour applies.
 */
export function failureFingerprint(checkName: string, capped: string): string | undefined {
  const lines = normalizeFailureLines(failureLines(capped));
  if (lines.length === 0) return undefined;
  return hashText(`${checkName}\n${lines.join("\n")}`);
}

export function jobMatchesCheck(job: ActionJob, checkName: string, sha: string): boolean {
  if ((job.head_sha ?? "").toLowerCase() !== sha.toLowerCase()) return false;
  const name = job.name ?? "";
  if (!name) return false;
  if (checkName === name) return true;
  if (checkName.includes(` / ${name} (`)) return true;
  return checkName.endsWith(` / ${name}`);
}

function jobIdFromTargetUrl(targetUrl: string | undefined): number | undefined {
  if (!targetUrl) return undefined;
  const match =
    /\/actions\/(?:runs\/\d+\/)?jobs?\/(\d+)(?:\/|$)/.exec(targetUrl) ?? /\/checks\/(\d+)(?:\/|$)/.exec(targetUrl);
  if (!match) return undefined;
  const id = Number(match[1]);
  return Number.isFinite(id) ? id : undefined;
}

export function parseCiState(parsed: unknown): CiFollowUpState {
  if (!parsed || typeof parsed !== "object") return emptyCiState();
  const state = parsed as CiFollowUpState;
  const parsedEscalations = parseEscalations((state as { escalations?: unknown }).escalations);
  return {
    prNumber: typeof state.prNumber === "number" ? state.prNumber : 0,
    handled: parseHandled(state.handled),
    flakeReruns: parseReruns((state as { flakeReruns?: unknown }).flakeReruns),
    ciRefreshes: parseCiRefreshes((state as { ciRefreshes?: unknown }).ciRefreshes),
    ...(parsedEscalations.length > 0 ? { escalations: parsedEscalations } : {}),
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : "",
  };
}

export async function readCiLatch(store: SkipLatchStore, key: SkipLatchKey): Promise<CiFollowUpState> {
  return parseCiState((await store.get(key)).ci);
}

async function writeCiLatch(store: SkipLatchStore, key: SkipLatchKey, state: CiFollowUpState): Promise<void> {
  await store.put(key, { ci: state });
}

export async function readCiState(path: string): Promise<CiFollowUpState> {
  const latch = skipLatchStoreFromPath(path);
  if (!latch) return emptyCiState();
  return readCiLatch(latch.store, latch.key);
}

function emptyCiState(): CiFollowUpState {
  return { prNumber: 0, handled: [], flakeReruns: [], ciRefreshes: [], updatedAt: "" };
}

function parseReruns(value: unknown): RerunRecord[] {
  if (!Array.isArray(value)) return [];
  const out: RerunRecord[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as { sha?: unknown; checkName?: unknown };
    if (typeof rec.sha === "string" && rec.sha && typeof rec.checkName === "string" && rec.checkName) {
      out.push({ sha: rec.sha.toLowerCase(), checkName: rec.checkName });
    }
  }
  return out;
}

function parseHandled(value: unknown): CiHandledCheck[] {
  if (!Array.isArray(value)) return [];
  const out: CiHandledCheck[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as { sha?: unknown; checkName?: unknown; logHash?: unknown };
    if (typeof rec.sha === "string" && rec.sha && typeof rec.checkName === "string" && rec.checkName) {
      out.push({
        sha: rec.sha.toLowerCase(),
        checkName: rec.checkName,
        logHash: typeof rec.logHash === "string" ? rec.logHash : "",
      });
    }
  }
  return out;
}

function parseEscalations(value: unknown): CiEscalationRecord[] {
  if (!Array.isArray(value)) return [];
  const out: CiEscalationRecord[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as { sha?: unknown; check?: unknown; reason?: unknown };
    if (typeof rec.sha !== "string" || !rec.sha) continue;
    if (typeof rec.check !== "string" || !rec.check.trim()) continue;
    out.push({
      sha: rec.sha.toLowerCase(),
      check: rec.check.trim(),
      reason: typeof rec.reason === "string" ? rec.reason : "",
    });
  }
  return out;
}

function handledKey(sha: string, checkName: string): string {
  return `${sha.toLowerCase()}:${checkName}`;
}

export function isCheckHandled(state: CiFollowUpState, sha: string, checkName: string, logHash: string): boolean {
  return state.handled.some(
    (entry) =>
      entry.sha === sha.toLowerCase() && entry.checkName === checkName && entry.logHash === logHash && logHash !== ""
  );
}

export async function recordCiHandled(opts: {
  home: string;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  sha: string;
  checks: FailedCheck[];
  now?: () => Date;
  skipLatches?: SkipLatchStore;
}): Promise<void> {
  const store = skipLatchesFor(opts);
  const key = { owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber };
  const state = await readCiLatch(store, key);
  const byKey = new Map(state.handled.map((entry) => [handledKey(entry.sha, entry.checkName), entry]));
  for (const check of opts.checks) {
    byKey.set(handledKey(opts.sha, check.name), {
      sha: opts.sha.toLowerCase(),
      checkName: check.name,
      logHash: check.logHash,
    });
  }
  await writeCiLatch(store, key, {
    prNumber: opts.prNumber,
    handled: [...byKey.values()],
    flakeReruns: state.flakeReruns ?? [],
    ciRefreshes: state.ciRefreshes ?? [],
    ...(state.escalations && state.escalations.length > 0 ? { escalations: state.escalations } : {}),
    updatedAt: (opts.now?.() ?? new Date()).toISOString(),
  });
}

/** Budget: one automatic rerun per (head SHA, check name). Log hashes stay out. */
const RERUN_BUDGET_TOTAL = 1;

function rerunKey(sha: string, checkName: string): string {
  return `${sha.toLowerCase()}:${checkName}`;
}

export function isRerunSpent(state: CiFollowUpState, sha: string, checkName: string): boolean {
  return (state.flakeReruns ?? []).some((entry) => entry.sha === sha.toLowerCase() && entry.checkName === checkName);
}

export function splitRerunBudget(
  state: CiFollowUpState,
  sha: string,
  checks: FailedCheck[]
): { toRerun: FailedCheck[]; exhausted: FailedCheck[] } {
  const toRerun: FailedCheck[] = [];
  const exhausted: FailedCheck[] = [];
  for (const check of checks) {
    if (isRerunSpent(state, sha, check.name)) exhausted.push(check);
    else toRerun.push(check);
  }
  return { toRerun, exhausted };
}

export async function recordReruns(opts: {
  home: string;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  sha: string;
  checkNames: string[];
  now?: () => Date;
  skipLatches?: SkipLatchStore;
}): Promise<void> {
  const store = skipLatchesFor(opts);
  const key = { owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber };
  const state = await readCiLatch(store, key);
  const seen = new Set((state.flakeReruns ?? []).map((entry) => rerunKey(entry.sha, entry.checkName)));
  const next = [...(state.flakeReruns ?? [])];
  for (const checkName of opts.checkNames) {
    const k = rerunKey(opts.sha, checkName);
    if (seen.has(k)) continue;
    seen.add(k);
    next.push({ sha: opts.sha.toLowerCase(), checkName });
  }
  await writeCiLatch(store, key, {
    prNumber: opts.prNumber,
    handled: state.handled,
    flakeReruns: next,
    ciRefreshes: state.ciRefreshes ?? [],
    ...(state.escalations && state.escalations.length > 0 ? { escalations: state.escalations } : {}),
    updatedAt: (opts.now?.() ?? new Date()).toISOString(),
  });
}

/** Base conclusion for one head check: exact context first, then workflow/job alias shapes. */
export function baseConclusionForCheckName(
  results: ReadonlyArray<{ name: string; conclusion: string }>,
  checkName: string
): string | undefined {
  return results.find((result) => requiredMatchesCheck(result.name, checkName))?.conclusion;
}

export function buildCiMarkdown(opts: {
  sha: string;
  checks: FailedCheck[];
  base?: { sha: string; results: import("./ci_base.ts").BaseCheckResult[]; lookupFailed?: boolean };
}): string {
  const sections = [
    `# Failed CI`,
    ``,
    `Head SHA: ${opts.sha}`,
    ...(opts.base ? [`Base SHA: ${opts.base.sha}`, ``] : []),
    `Parent-injected Gitea Actions log tail. Do not call tea, the forge API, or fetch Actions yourself.`,
    ...(opts.checks.some((check) => check.truncated)
      ? [
          `Some logs below were truncated (diagnostic cap or tail cut): reproduce the full failing command locally instead of guessing from the excerpt.`,
        ]
      : []),
    ``,
  ];
  const encoder = new TextEncoder();
  let used = encoder.encode(sections.join("\n")).byteLength;
  for (const check of opts.checks) {
    const baseConclusion = opts.base ? baseConclusionForCheckName(opts.base.results, check.name) : undefined;
    const baseLine =
      baseConclusion !== undefined
        ? `\nBase (${opts.base?.sha.slice(0, 12)}): ${baseConclusion}${baseConclusion === "success" ? " — green on base, so this failure is attributable to the PR; a no-change disposition is not acceptable" : ""}`
        : "";
    const truncatedLine = check.truncated ? `\nLog truncated: true — reproduce the full failing command locally.` : "";
    const header = `## ${check.name}\n\nState: ${check.state}${baseLine}${truncatedLine}\n`;
    const remaining = CI_LOG_MAX_BYTES - used - encoder.encode(header).byteLength - 2;
    if (remaining <= 0) break;
    const body = trimToBytes(check.capped, remaining, true);
    sections.push(header + body, "");
    used = encoder.encode(sections.join("\n")).byteLength;
    if (used >= CI_LOG_MAX_BYTES) break;
  }
  return trimToBytes(sections.join("\n"), CI_LOG_MAX_BYTES, false);
}

export function rerunCommentFor(check: { name: string; targetUrl?: string }): string {
  const link = check.targetUrl ? ` — [job](${check.targetUrl})` : "";
  return `Reran \`${check.name}\`${link}. Automatic rerun ${RERUN_BUDGET_TOTAL}/${RERUN_BUDGET_TOTAL}.`;
}

export function rerunsCommentFor(checks: Array<{ name: string; targetUrl?: string }>): string {
  return checks.map((check) => rerunCommentFor(check)).join("\n");
}

export function rerunExhaustedComment(checks: FailedCheck[]): string {
  const names = checks.map((check) => `\`${check.name}\``).join(", ");
  return `Automatic rerun ${RERUN_BUDGET_TOTAL}/${RERUN_BUDGET_TOTAL} already happened for ${names} on this head; not rerunning again.`;
}

export function rerunFailedComment(checks: FailedCheck[], error: string): string {
  const names = checks.map((check) => `\`${check.name}\``).join(", ");
  return `Automatic rerun failed for ${names}: ${error}`;
}

async function logsForCheck(
  api: CiApi,
  owner: string,
  repo: string,
  sha: string,
  status: Check,
  jobs: ActionJob[]
): Promise<{ text: string; jobId?: number; runId?: number }> {
  const name = status.context ?? "";
  const matched =
    status.jobId !== undefined
      ? jobs.find((job) => job.id === status.jobId)
      : jobs.find((job) => jobMatchesCheck(job, name, sha));
  const jobId =
    status.jobId ?? jobIdFromTargetUrl(status.target_url) ?? jobs.find((job) => jobMatchesCheck(job, name, sha))?.id;
  const runId = matched?.run_id;
  if (jobId === undefined) {
    const fallback = [status.description, status.target_url].filter(Boolean).join("\n");
    return { text: fallback };
  }
  try {
    const text = await api.getActionJobLogs(owner, repo, jobId);
    return { text, jobId, ...(runId !== undefined ? { runId } : {}) };
  } catch (err) {
    if (isGithubRateLimitWaitError(err) || isGithubRateLimitError(err)) throw err;
    const fallback = [status.description, status.target_url].filter(Boolean).join("\n");
    return { text: fallback, jobId, ...(runId !== undefined ? { runId } : {}) };
  }
}

export async function inspectCi(opts: {
  api: CiApi;
  owner: string;
  repo: string;
  sha: string;
  home: string;
  issueNumber: number;
  skipLatches?: SkipLatchStore;
  log?: (message: string) => void;
  /**
   * Base branch required contexts (Jumi's own review check is ignored).
   * When non-empty, `pending` is true only when a required context is
   * pending or has not reported yet; other pending checks land in
   * `pendingOptional`. When unset or empty, every pending check counts.
   * `wait="all"` ignores the required set (every check counts);
   * `wait="none"` never reports `pending` — every pending check lands in
   * `pendingOptional` so the reviewer reads it as still running, never green.
   */
  requiredContexts?: readonly string[];
  /** CI gate wait mode. Absent means `required`. */
  wait?: CiGateWait;
}): Promise<CiInspection> {
  if (!opts.sha) return emptyInspection(opts.sha);
  let lookupFailed = false;
  const noteLookupFailure = (err: unknown) => {
    lookupFailed = true;
    const message = errorMessage(err);
    opts.log?.(`CI lookup failed for ${opts.owner}/${opts.repo}#${opts.issueNumber}: ${message}`);
  };
  let statuses: Check[] = [];
  try {
    statuses = await opts.api.listCommitStatuses(opts.owner, opts.repo, opts.sha);
  } catch (err) {
    if (isGithubRateLimitWaitError(err) || isGithubRateLimitError(err)) throw err;
    statuses = [];
    noteLookupFailure(err);
  }
  let checkRuns: Check[] = [];
  try {
    checkRuns = await opts.api.listCheckRuns(opts.owner, opts.repo, opts.sha);
  } catch (err) {
    if (isGithubRateLimitWaitError(err) || isGithubRateLimitError(err)) throw err;
    checkRuns = [];
    noteLookupFailure(err);
  }
  const fromForge = latestStatuses([...statuses, ...checkRuns]).filter(
    (status) => !isJumiReviewContext(status.context)
  );
  let live: Check[] = [];
  try {
    live = checksFromActionJobs(await opts.api.listActionJobs(opts.owner, opts.repo, { headSha: opts.sha }), opts.sha);
  } catch (err) {
    if (isGithubRateLimitWaitError(err) || isGithubRateLimitError(err)) throw err;
    live = [];
    noteLookupFailure(err);
  }
  const sawShaJobs = fromForge.length > 0 || live.length > 0;
  // Live Action jobs are fresher than forge rows (status / check-run lag), so a matching live job's state wins.
  const others = mergeForgeAndLiveChecks(fromForge, live, opts.sha);
  const required = requiredCiContextsForPending(opts.requiredContexts);
  let pending: boolean;
  let pendingOptional: string[] = [];
  if (opts.wait === "none") {
    pending = false;
    pendingOptional = [
      ...new Set(
        others
          .filter((status) => commitStatusState(status) === "pending")
          .map((status) => status.context ?? "")
          .filter((name) => name.length > 0)
      ),
    ].sort();
  } else if (opts.wait === "all" || required.length === 0) {
    pending = others.some((status) => commitStatusState(status) === "pending");
  } else {
    const selected = new Set(
      required.map((context) => findRequiredCheck(others, context)).filter((check) => check !== undefined)
    );
    pending = required.some((context) => {
      const match = findRequiredCheck(others, context);
      if (!match) return true;
      return commitStatusState(match) === "pending";
    });
    pendingOptional = [
      ...new Set(
        others
          .filter((status) => commitStatusState(status) === "pending" && !selected.has(status))
          .map((status) => status.context ?? "")
          .filter((name) => name.length > 0)
      ),
    ].sort();
  }
  const red = others.filter((status) => {
    const state = commitStatusState(status);
    return state === "failure" || state === "error";
  });
  if (red.length === 0) {
    return {
      sha: opts.sha,
      pending,
      failed: [],
      unhandled: [],
      empty: !sawShaJobs,
      lookupFailed,
      checks: summarizeCiChecks(others),
      pendingOptional,
    };
  }

  let jobs: ActionJob[] = [];
  try {
    jobs = await opts.api.listActionJobs(opts.owner, opts.repo, { status: "failure", headSha: opts.sha });
  } catch (err) {
    if (isGithubRateLimitWaitError(err) || isGithubRateLimitError(err)) throw err;
    jobs = [];
  }

  const ciState = await readCiLatch(skipLatchesFor(opts), {
    owner: opts.owner,
    repo: opts.repo,
    issueNumber: opts.issueNumber,
  });
  const failed: FailedCheck[] = [];
  for (const status of red) {
    const name = status.context ?? "unknown";
    const state = commitStatusState(status) === "error" ? "error" : "failure";
    const { text, jobId, runId } = await logsForCheck(opts.api, opts.owner, opts.repo, opts.sha, status, jobs);
    const capped = capFailedJobLog(text);
    const logHash = hashText(capped);
    const fingerprint = failureFingerprint(name, capped);
    // `capped` is a window of the de-noised log; a shorter byte length means
    // the diagnostic cap or the tail cut hid part of the failure output.
    const truncated =
      new TextEncoder().encode(dropUnpackNoise(text)).byteLength > new TextEncoder().encode(capped).byteLength;
    failed.push({
      name,
      state,
      description: status.description ?? "",
      targetUrl: status.target_url,
      jobId,
      ...(runId !== undefined ? { runId } : {}),
      capped,
      logHash,
      ...(fingerprint ? { fingerprint } : {}),
      ...(truncated ? { truncated: true as const } : {}),
    });
  }
  const unhandled = failed.filter((check) => !isCheckHandled(ciState, opts.sha, check.name, check.logHash));
  return {
    sha: opts.sha,
    pending,
    failed,
    unhandled,
    empty: false,
    lookupFailed,
    checks: summarizeCiChecks(others),
    pendingOptional,
  };
}

export type CiGateResolverApi = CiApi &
  Partial<RequiredCiResolver> & {
    getRepoFile?(owner: string, repo: string, path: string, ref: string): Promise<{ found: boolean; content?: string }>;
    /**
     * Owner-file branch lookup for `<owner>/jumi-config`. Required whenever the
     * settings file can be read: without it the read fails closed instead
     * of silently skipping owner inheritance.
     */
    getRepo(owner: string, repo: string): Promise<{ default_branch?: string }>;
  };

export interface CiGateResolution {
  wait: CiGateWait;
  requiredContexts?: string[];
}

/**
 * One decision point for the CI gate wait mode. Reads `.jumi.yml` `ci_gate.wait`
 * from the default branch like every other key (missing, unreadable, or
 * invalid means `required`; nothing ever falls back to `none`) and, unless the
 * mode is `all` or `none`, resolves the base branch's required check set for
 * `pending`. `all` and `none` never resolve the required set. Callers pass the
 * returned `wait` and `requiredContexts` to `inspectCi` so the router gate,
 * the CI wake, the review job, and the follow-up always agree.
 */
export async function resolveCiGate(
  api: CiGateResolverApi,
  opts: {
    owner: string;
    repo: string;
    prNumber?: number;
    issueNumber?: number;
    baseBranch?: string;
    defaultBranch?: string;
    log?: (message: string) => void;
    /** Already-resolved repository policy; avoids a second default-branch file read. */
    policy?: { load: RepoSettingsLoad; ciGateWait?: CiGateWait };
  }
): Promise<CiGateResolution> {
  let wait: CiGateWait = DEFAULT_CI_GATE_WAIT;
  if (opts.policy) {
    wait = opts.policy.ciGateWait ?? effectiveCiGateWait(opts.policy.load);
  } else {
    let settingsRef = (opts.defaultBranch ?? "").trim();
    if (!settingsRef && typeof api.getRepo === "function") {
      try {
        const info = await api.getRepo(opts.owner, opts.repo);
        const branch = info?.default_branch?.trim() ? (info.default_branch as string).trim() : "";
        if (branch) settingsRef = branch;
      } catch (err) {
        if (isGithubRateLimitWaitError(err) || isGithubRateLimitError(err)) throw err;
        opts.log?.(`ci gate settings unreadable for ${opts.owner}/${opts.repo}: ${errorMessage(err)}`);
      }
    }
    if (settingsRef && typeof api.getRepoFile === "function") {
      try {
        const policy = await resolveRepoPolicy(
          { api, owner: opts.owner, repo: opts.repo, ref: settingsRef },
          fallbackPolicyDeployment(),
          { onUnreadable: "throw" }
        );
        if (policy.status === "invalid") {
          opts.log?.(`ci gate settings invalid for ${opts.owner}/${opts.repo}@${settingsRef}: ${policy.error}`);
        } else {
          wait = policy.ciGateWait;
        }
      } catch (err) {
        if (isGithubRateLimitWaitError(err) || isGithubRateLimitError(err)) throw err;
        opts.log?.(`ci gate settings unreadable for ${opts.owner}/${opts.repo}@${settingsRef}: ${errorMessage(err)}`);
      }
    }
  }
  if (wait === "all" || wait === "none") return { wait };
  const requiredContexts = await resolveRequiredCiContexts(api, {
    owner: opts.owner,
    repo: opts.repo,
    ...(opts.prNumber !== undefined ? { prNumber: opts.prNumber } : {}),
    ...(opts.issueNumber !== undefined ? { issueNumber: opts.issueNumber } : {}),
    ...(opts.baseBranch ? { baseBranch: opts.baseBranch } : {}),
    ...(opts.log ? { log: opts.log } : {}),
  });
  if (!requiredContexts) return { wait };
  return { wait, requiredContexts };
}

export async function needsCiFollowUp(opts: {
  api: CiGateResolverApi;
  owner: string;
  repo: string;
  sha: string;
  home: string;
  issueNumber: number;
  skipLatches?: SkipLatchStore;
  requiredContexts?: readonly string[];
  wait?: CiGateWait;
  baseBranch?: string;
  defaultBranch?: string;
  log?: (message: string) => void;
}): Promise<boolean> {
  try {
    let wait = opts.wait;
    let requiredContexts = opts.requiredContexts;
    if (wait === undefined) {
      const gate = await resolveCiGate(opts.api, {
        owner: opts.owner,
        repo: opts.repo,
        issueNumber: opts.issueNumber,
        ...(opts.baseBranch ? { baseBranch: opts.baseBranch } : {}),
        ...(opts.defaultBranch ? { defaultBranch: opts.defaultBranch } : {}),
        ...(opts.log ? { log: opts.log } : {}),
      });
      wait = gate.wait;
      if (requiredContexts === undefined) requiredContexts = gate.requiredContexts;
    } else if (wait !== "all" && wait !== "none" && requiredContexts === undefined && opts.baseBranch) {
      requiredContexts = await resolveRequiredCiContexts(opts.api, {
        owner: opts.owner,
        repo: opts.repo,
        issueNumber: opts.issueNumber,
        baseBranch: opts.baseBranch,
        ...(opts.log ? { log: opts.log } : {}),
      });
    }
    const inspection = await inspectCi({
      ...opts,
      ...(requiredContexts ? { requiredContexts } : {}),
      ...(wait ? { wait } : {}),
    });
    const { classify } = await import("./pr_decision.ts");
    return classify({
      followupRound: 0,
      maxFollowupRounds: 0,
      hasUnhandledFeedback: false,
      maintainerOnlyPending: true,
      ciPending: inspection.pending,
      ciUnhandledCount: inspection.unhandled.length,
      prEligible: false,
      mergeable: true,
      hasJumiCommit: undefined,
      labeledOrAuthorListed: false,
      conflictRound: 0,
      maxConflictRounds: 0,
      conflictSameHeadBase: true,
    }).ci;
  } catch (err) {
    if (isGithubRateLimitWaitError(err) || isGithubRateLimitError(err)) throw err;
    return false;
  }
}
