/**
 * Router-side recovery probe for GitHub and Gitea `ci-wait-pending` reviews and,
 * on Gitea, queued `conflict-wait` reviews.
 *
 * Scans one bounded ledger batch, probes due rows under the persisted
 * 5m -> 10m -> 20m -> 30m cap schedule (oldest due first, at most one probe
 * start per minute per router), and changes only that still-queued row:
 * - green, settled red or confirmed `wait=none`: clear the wait for ordinary
 *   Job handling;
 * - pending or missing required CI: keep or enter the pending-CI wait with
 *   the same schedule and deadline;
 * - complete absence without pending requirements: enter the shorter
 *   `ci-wait-absent` wait, capped by the original fallback;
 * - confirmed `mergeable:false`: keep or enter the visible conflict deferral
 *   with another probe (no CI inspection or promotion);
 * - confirmed closure, merge, head change or ineligibility: settle without
 *   dispatch or publication.
 *
 * Missing decisive fields, returned failures and thrown reads authorize no
 * promotion or retirement; the next probe is scheduled respecting GitHub
 * rate-limit delays on GitHub only. Every write is a compare-and-swap on the
 * exact queued marker, so a webhook, cancellation or another tick that
 * advanced the row is never recreated, reparked or settled. Failed or
 * uncertain writes are reread and retried with backoff. At the original
 * fallback the router stops probing and leaves the Job's fresh gate
 * authoritative.
 */
import {
  CI_LOOKUP_BUDGET_MS,
  type CiGateResolverApi,
  type CiInspection,
  encodeCiAbsentWait,
  inspectCi,
  resolveCiGate,
} from "./ci.ts";
import {
  applyQueuedCiWaitChangeMemory,
  listQueuedCiWaitPendingMemory,
  type QueuedCiWaitChange,
  type QueuedCiWaitPendingRow,
  type QueuedCiWaitScanOptions,
} from "./ci_wait_row_store.ts";
import { isDeniedRepoFullName } from "./gitea_admission.ts";
import {
  githubRateLimitResetAtMs,
  githubRateLimitRetryAfterMs,
  isGithubRateLimitError,
  isGithubRateLimitWaitError,
} from "./github_rate_limit.ts";
import type { ActionJob, Check, Pull } from "./ports.ts";
import { deriveRepoPolicy, fallbackPolicyDeployment, type RepoPolicy, resolveRepoPolicy } from "./repo_policy.ts";
import { isRepoUnreadableMergedLoad, loadRepoSettings, REPO_MODE_OFF_REASON } from "./repo_settings.ts";
import { skipReasonForDraft, skipReasonForPR } from "./review.ts";
import { CONFLICT_WAIT_PREFIX } from "./review_conflict.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import type { SkipLatchStore } from "./skip_latches.ts";
import { errorMessage } from "./util/error.ts";

const PENDING_PREFIX = "ci-wait-pending:";
const CI_WAIT_FIRST_PROBE_MS = 5 * 60 * 1000;
const CI_WAIT_MAX_PROBE_INTERVAL_MS = 30 * 60 * 1000;
const CI_WAIT_PROBE_MINUTE_MS = 60 * 1000;
const CONFLICT_WAIT_FALLBACK_MS = 24 * 60 * 60 * 1000;
const WRITE_RETRY_BASE_MS = 15 * 1000;
const WRITE_RETRY_MAX_MS = 30 * 60 * 1000;

export interface CiPendingWaitTiming {
  firstSeenMs: number;
  probesDone: number;
  nextProbeAtMs: number;
}

type CiProbeWaitKind = "pending" | "conflict";

interface ParkedWaitMarker {
  kind: CiProbeWaitKind;
  timing: CiPendingWaitTiming;
}

/** Encode persisted probe timing after the first seen timestamp (keeps legacy parsers anchored). */
export function encodeCiPendingProbeWait(firstSeenMs: number, probesDone: number, nextProbeAtMs: number): string {
  return `${PENDING_PREFIX}${Math.trunc(firstSeenMs)}:${Math.max(0, Math.trunc(probesDone))}:${Math.trunc(nextProbeAtMs)}`;
}

/** Encode Gitea conflict-wait probe timing in the same legacy-anchored shape. */
export function encodeConflictProbeWait(firstSeenMs: number, probesDone: number, nextProbeAtMs: number): string {
  return `${CONFLICT_WAIT_PREFIX}${Math.trunc(firstSeenMs)}:${Math.max(0, Math.trunc(probesDone))}:${Math.trunc(nextProbeAtMs)}`;
}

function parseProbeTiming(rest: string): CiPendingWaitTiming | undefined {
  const parts = rest.split(":");
  const firstSeenMs = Number(parts[0]);
  if (!Number.isFinite(firstSeenMs) || firstSeenMs < 0) return undefined;
  if (parts.length === 1) {
    return { firstSeenMs, probesDone: 0, nextProbeAtMs: firstSeenMs + CI_WAIT_FIRST_PROBE_MS };
  }
  if (parts.length < 3) return undefined;
  const probesDone = Number(parts[1]);
  const nextProbeAtMs = Number(parts[2]);
  if (!Number.isInteger(probesDone) || probesDone < 0 || !Number.isFinite(nextProbeAtMs)) return undefined;
  return { firstSeenMs, probesDone, nextProbeAtMs };
}

function parseParkedWaitMarker(marker: string | null | undefined): ParkedWaitMarker | undefined {
  if (typeof marker !== "string") return undefined;
  if (marker.startsWith(PENDING_PREFIX)) {
    const timing = parseProbeTiming(marker.slice(PENDING_PREFIX.length));
    return timing ? { kind: "pending", timing } : undefined;
  }
  if (marker.startsWith(CONFLICT_WAIT_PREFIX)) {
    const timing = parseProbeTiming(marker.slice(CONFLICT_WAIT_PREFIX.length));
    return timing ? { kind: "conflict", timing } : undefined;
  }
  return undefined;
}

/** Parse persisted probe timing from a pending or conflict marker (legacy markers included). */
export function parseCiPendingWaitTiming(marker: string | null | undefined): CiPendingWaitTiming | undefined {
  return parseParkedWaitMarker(marker)?.timing;
}

/** Interval after the Nth completed probe: 10m, 20m, then the 30m cap. */
export function ciWaitProbeIntervalAfter(probesDone: number): number {
  const exponent = Math.max(0, Math.min(Math.trunc(probesDone), 10));
  return Math.min(CI_WAIT_FIRST_PROBE_MS * 2 ** exponent, CI_WAIT_MAX_PROBE_INTERVAL_MS);
}

interface PendingWriteRetry {
  rowId: number;
  expectedMarker: string;
  change: QueuedCiWaitChange;
  attempts: number;
  nextAtMs: number;
}

interface CiWaitProbeState {
  lastProbeStartMs?: number;
  pendingWrites: Map<number, PendingWriteRetry>;
}

const probeStates = new WeakMap<object, CiWaitProbeState>();

function ciWaitProbeStateFor(store: object): CiWaitProbeState {
  let state = probeStates.get(store);
  if (!state) {
    state = { pendingWrites: new Map() };
    probeStates.set(store, state);
  }
  return state;
}

type CiWaitRecoveryApi = {
  getPR(owner: string, repo: string, index: number): Promise<unknown>;
  getRepo?(owner: string, repo: string): Promise<unknown>;
  getRepoFile?(owner: string, repo: string, path: string, ref: string): Promise<{ found: boolean; content?: string }>;
  getBranch?(
    owner: string,
    repo: string,
    branch: string
  ): Promise<{ enableStatusCheck?: boolean; requiredContexts?: string[] }>;
  listCommitStatuses(owner: string, repo: string, sha: string): Promise<unknown>;
  listCheckRuns(owner: string, repo: string, sha: string): Promise<unknown>;
  listActionJobs(owner: string, repo: string, opts?: { headSha?: string; status?: string }): Promise<unknown>;
  getActionJobLogs?(owner: string, repo: string, jobId: number): Promise<string>;
};

interface CiWaitRepositoryPolicy {
  allowedOrgs?: readonly string[];
  allowedRepos?: readonly string[];
  deniedRepos?: readonly string[];
  forgeKind?: string;
}

export interface CiWaitRecoveryDeps {
  store: Pick<ReviewJobStore, "get" | "skipLatches"> & {
    listQueuedCiWaitPending?: (limit?: number, options?: QueuedCiWaitScanOptions) => Promise<QueuedCiWaitPendingRow[]>;
    applyQueuedCiWaitChange?: (id: number, expectedMarker: string, change: QueuedCiWaitChange) => Promise<boolean>;
  };
  api: CiWaitRecoveryApi;
  home?: string;
  logger?: (message: string) => void;
  nowMs?: number;
  limit?: number;
  repositoryPolicy?: CiWaitRepositoryPolicy;
  /** Alias carrying the router policy shape used by other recovery ticks. */
  policy?: CiWaitRepositoryPolicy;
  forgeKind?: string;
  probeState?: CiWaitProbeState;
  /** Identity of the router instance for the per-minute limiter; defaults to the store. */
  probeKey?: object;
}

export interface CiWaitRecoveryResult {
  scanned: number;
  probed: number;
  promoted: number;
  absent: number;
  settled: number;
  deferred: number;
  conflicts: number;
  writeRetries: number;
}

type FreshPr = {
  state?: unknown;
  merged?: unknown;
  merged_at?: unknown;
  draft?: unknown;
  title?: unknown;
  mergeable?: unknown;
  head?: { sha?: unknown; repo?: { full_name?: unknown } | null } | null;
  base?: { ref?: unknown } | null;
};

type ProbeOutcome =
  | { action: "promote"; log: string }
  | { action: "absent"; log: string }
  | { action: "conflict"; log: string }
  | { action: "settle"; state: "cancelled" | "skipped"; reason: string; log: string }
  | { action: "reschedule"; log: string; delayMs?: number; waitKind?: CiProbeWaitKind };

const CHECK_STATES = new Set<string>(["pending", "success", "error", "failure", "warning"]);
// Gitea v28.5.0 commit statuses may be `skipped`; check runs keep the older set.
const COMMIT_STATUS_STATES = new Set<string>([...CHECK_STATES, "skipped"]);

class InvalidCiEvidenceError extends Error {
  constructor(message: string) {
    super(`invalid CI evidence: ${message}`);
    this.name = "InvalidCiEvidenceError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isMergedAt(value: unknown): boolean {
  if (typeof value === "string") return value.trim() !== "";
  return typeof value === "number" && Number.isFinite(value);
}

/** Delay a stated GitHub rate limit asks for (reset/Retry-After), if any. */
export function githubLimitDelayMs(err: unknown, nowMs: number): number | undefined {
  if (isGithubRateLimitWaitError(err)) {
    const resetDelay = err.resetAtMs != null ? Math.max(0, err.resetAtMs - nowMs) : 0;
    const wait = Math.max(Number.isFinite(err.backoffMs) ? err.backoffMs : 0, resetDelay);
    return wait > 0 ? wait : undefined;
  }
  if (!isGithubRateLimitError(err)) return undefined;
  const retry = githubRateLimitRetryAfterMs(err, nowMs);
  if (retry !== undefined && retry > 0) return retry;
  const reset = githubRateLimitResetAtMs(err);
  if (reset !== undefined) {
    const delay = Math.max(0, reset - nowMs);
    return delay > 0 ? delay : undefined;
  }
  // Secondary limits without headers: upstream asks for at least one minute.
  return 60_000;
}

function validateCheckList(value: unknown, label: string, allowedStates: Set<string> = CHECK_STATES): Check[] {
  if (!Array.isArray(value)) throw new InvalidCiEvidenceError(`${label} is not a list`);
  for (const item of value) {
    if (!isRecord(item)) throw new InvalidCiEvidenceError(`${label} entry is not an object`);
    if (!trimmedString(item.context)) throw new InvalidCiEvidenceError(`${label} entry missing context`);
    const state = item.state ?? item.status;
    if (typeof state !== "string" || !allowedStates.has(state)) {
      throw new InvalidCiEvidenceError(`${label} entry missing decisive state`);
    }
  }
  return value as Check[];
}

function validateActionJobList(value: unknown, expectedSha: string): ActionJob[] {
  if (!Array.isArray(value)) throw new InvalidCiEvidenceError("actions jobs is not a list");
  const needle = expectedSha.trim().toLowerCase();
  for (const item of value) {
    if (!isRecord(item)) throw new InvalidCiEvidenceError("actions jobs entry is not an object");
    const headSha = trimmedString(item.head_sha);
    if (!headSha) throw new InvalidCiEvidenceError("actions job missing head_sha");
    if (headSha.toLowerCase() !== needle) continue;
    if (!trimmedString(item.name)) throw new InvalidCiEvidenceError("actions job missing name");
    const status = trimmedString(item.status);
    if (!status) throw new InvalidCiEvidenceError("actions job missing status");
    if (status.toLowerCase() === "completed" && !trimmedString(item.conclusion)) {
      throw new InvalidCiEvidenceError("completed actions job missing conclusion");
    }
  }
  return value as ActionJob[];
}

function createEvidenceApi(
  api: CiWaitRecoveryApi,
  expectedSha: string
): {
  api: Pick<CiWaitRecoveryApi, "listCommitStatuses" | "listCheckRuns" | "listActionJobs" | "getActionJobLogs">;
  failures: () => string | undefined;
} {
  let failure: string | undefined;
  const record = (err: unknown): never => {
    failure = failure ?? errorMessage(err);
    throw err;
  };
  const validate = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      return record(err);
    }
  };
  return {
    api: {
      listCommitStatuses: async (owner, repo, sha) => {
        let value: unknown;
        try {
          value = await api.listCommitStatuses(owner, repo, sha);
        } catch (err) {
          return record(err);
        }
        return validate(() => validateCheckList(value, "commit statuses", COMMIT_STATUS_STATES));
      },
      listCheckRuns: async (owner, repo, sha) => {
        let value: unknown;
        try {
          value = await api.listCheckRuns(owner, repo, sha);
        } catch (err) {
          return record(err);
        }
        return validate(() => validateCheckList(value, "check runs"));
      },
      listActionJobs: async (owner, repo, opts) => {
        let value: unknown;
        try {
          value = await api.listActionJobs(owner, repo, opts);
        } catch (err) {
          // The status-filtered job read only feeds failure-log matching and
          // `inspectCi` treats its failure as non-decisive; never record it.
          if (opts?.status) throw err;
          return record(err);
        }
        // Non-decisive failure-detail data must not block a settled-red promotion.
        if (opts?.status) return validateActionJobList(value, expectedSha);
        return validate(() => validateActionJobList(value, expectedSha));
      },
      getActionJobLogs: async (owner, repo, jobId) => {
        if (typeof api.getActionJobLogs !== "function") return "";
        // Log downloads are non-decisive: `logsForCheck` falls back to the check
        // description for other errors and rethrows rate limits itself.
        return api.getActionJobLogs(owner, repo, jobId);
      },
    },
    failures: () => failure,
  };
}

function createGateApi(api: CiWaitRecoveryApi, onFailure: () => void): CiGateResolverApi {
  const gate: Record<string, unknown> = {};
  if (typeof api.getBranch === "function") {
    const getBranch = api.getBranch.bind(api);
    gate.getBranch = async (owner: string, repo: string, branch: string) => {
      try {
        return await getBranch(owner, repo, branch);
      } catch (err) {
        onFailure();
        throw err;
      }
    };
  }
  if (typeof api.getRepo === "function") {
    const getRepo = api.getRepo.bind(api);
    gate.getRepo = async (owner: string, repo: string) => {
      try {
        return await getRepo(owner, repo);
      } catch (err) {
        onFailure();
        throw err;
      }
    };
  }
  if (typeof api.getRepoFile === "function") {
    const getRepoFile = api.getRepoFile.bind(api);
    gate.getRepoFile = async (owner: string, repo: string, path: string, ref: string) => {
      try {
        return await getRepoFile(owner, repo, path, ref);
      } catch (err) {
        onFailure();
        throw err;
      }
    };
  }
  if (typeof api.getPR === "function") {
    const getPR = api.getPR.bind(api);
    gate.getPR = async (owner: string, repo: string, index: number) => {
      try {
        return await getPR(owner, repo, index);
      } catch (err) {
        onFailure();
        throw err;
      }
    };
  }
  return gate as unknown as CiGateResolverApi;
}

function ciWaitForgeKind(deps: CiWaitRecoveryDeps): string {
  return (deps.forgeKind ?? deps.policy?.forgeKind ?? deps.repositoryPolicy?.forgeKind ?? "").trim().toLowerCase();
}

function githubRateLimitBackoffFor(deps: CiWaitRecoveryDeps): boolean {
  const forgeKind = ciWaitForgeKind(deps);
  return forgeKind === "" || forgeKind === "github";
}

function deferOutcome(reason: string, err?: unknown, nowMs?: number, githubRateLimitBackoff = true): ProbeOutcome {
  const delayMs =
    githubRateLimitBackoff && err !== undefined && nowMs !== undefined ? githubLimitDelayMs(err, nowMs) : undefined;
  return { action: "reschedule", log: reason, ...(delayMs !== undefined ? { delayMs } : {}) };
}

function rejectRepositoryPolicy(
  policy: CiWaitRepositoryPolicy | undefined,
  owner: string,
  repo: string
): string | undefined {
  if (!policy) return undefined;
  const full = `${owner}/${repo}`;
  if (isDeniedRepoFullName(full, policy.deniedRepos)) return "repository not allowed";
  const orgs = policy.allowedOrgs ?? [];
  if (orgs.length > 0 && !orgs.includes("*") && !orgs.includes(owner)) return "repository not allowed";
  const repos = policy.allowedRepos ?? [];
  if (repos.length > 0 && !repos.includes(full)) return "repository not allowed";
  return undefined;
}

function probePolicyApi(api: CiWaitRecoveryApi): {
  getRepoFile?: (
    owner: string,
    repo: string,
    path: string,
    ref: string
  ) => Promise<{ found: boolean; content?: string }>;
  getRepo?: (owner: string, repo: string) => Promise<{ default_branch?: string }>;
} {
  const out: {
    getRepoFile?: (
      owner: string,
      repo: string,
      path: string,
      ref: string
    ) => Promise<{ found: boolean; content?: string }>;
    getRepo?: (owner: string, repo: string) => Promise<{ default_branch?: string }>;
  } = {};
  if (typeof api.getRepoFile === "function") out.getRepoFile = api.getRepoFile.bind(api);
  if (typeof api.getRepo === "function") {
    const getRepo = api.getRepo.bind(api);
    out.getRepo = async (owner: string, repo: string) => {
      const info = await getRepo(owner, repo);
      if (!isRecord(info)) return {};
      return { ...(typeof info.default_branch === "string" ? { default_branch: info.default_branch } : {}) };
    };
  }
  return out;
}

function fallbackProbePolicy(): Pick<RepoPolicy, "load" | "status" | "mode" | "reviewDrafts" | "ciGateWait"> {
  return { load: { state: "missing" }, status: "missing", mode: "full", reviewDrafts: false, ciGateWait: "required" };
}

async function probeWaitingRow(
  row: QueuedCiWaitPendingRow,
  deps: CiWaitRecoveryDeps,
  log: (message: string) => void,
  nowMs: number
): Promise<ProbeOutcome> {
  const api = deps.api;
  const githubRateLimitBackoff = githubRateLimitBackoffFor(deps);
  const defer = (reason: string, err?: unknown) => deferOutcome(reason, err, nowMs, githubRateLimitBackoff);
  if (typeof api.getPR !== "function") return defer("PR read unavailable");
  let rawPr: unknown;
  try {
    rawPr = await api.getPR(row.owner, row.repo, row.prNumber);
  } catch (err) {
    return defer(`PR discovery failed: ${errorMessage(err)}`, err);
  }
  if (!isRecord(rawPr)) return defer("PR detail missing");
  const pr = rawPr as FreshPr;
  const state = trimmedString(pr.state).toLowerCase();
  if (!state) return defer("PR state missing");
  if (state === "closed") {
    const merged = pr.merged === true || isMergedAt(pr.merged_at);
    return {
      action: "settle",
      state: "cancelled",
      reason: merged ? "PR is already merged" : "PR is closed",
      log: merged ? "PR merged" : "PR closed",
    };
  }
  if (state !== "open") return defer(`PR state uncertain: ${state}`);
  if (pr.merged === true || isMergedAt(pr.merged_at)) {
    return { action: "settle", state: "cancelled", reason: "PR is already merged", log: "PR merged" };
  }
  if (pr.merged !== false) return defer("PR merged state missing");

  const head = isRecord(pr.head) ? pr.head : undefined;
  const liveSha = trimmedString(head?.sha);
  const storedSha = trimmedString(row.headSha);
  if (!liveSha || !storedSha) return defer("PR head identity missing");
  if (liveSha.toLowerCase() !== storedSha.toLowerCase()) {
    return {
      action: "settle",
      state: "cancelled",
      reason: `PR head changed from ${storedSha} to ${liveSha}`,
      log: "PR head changed",
    };
  }
  const headRepo = isRecord(head?.repo) ? head.repo : undefined;
  const headRepoFullName = trimmedString(headRepo?.full_name);
  if (!headRepoFullName) return defer("PR head repository identity missing");
  const base = isRecord(pr.base) ? pr.base : undefined;
  const baseRef = trimmedString(base?.ref);
  if (!baseRef) return defer("PR base ref missing");
  if (typeof pr.title !== "string") return defer("PR title missing");
  const title = pr.title;
  if (!title.trim()) return defer("PR title missing");
  if (pr.draft !== undefined && pr.draft !== null && typeof pr.draft !== "boolean") {
    return defer("PR draft field invalid");
  }
  if (pr.mergeable !== undefined && pr.mergeable !== null && typeof pr.mergeable !== "boolean") {
    return defer("PR mergeable field invalid");
  }
  const draft = pr.draft === true;

  const configPolicy = deps.repositoryPolicy ?? deps.policy;
  const repoRejection = rejectRepositoryPolicy(configPolicy, row.owner, row.repo);
  if (repoRejection) {
    return { action: "settle", state: "skipped", reason: repoRejection, log: repoRejection };
  }

  let defaultBranch = "";
  if (typeof api.getRepo === "function") {
    let repoInfo: unknown;
    try {
      repoInfo = await api.getRepo(row.owner, row.repo);
    } catch (err) {
      return defer(`repository policy repo read failed: ${errorMessage(err)}`, err);
    }
    if (!isRecord(repoInfo)) return defer("repository policy repo detail missing");
    defaultBranch = trimmedString(repoInfo.default_branch);
  }
  const policyRef = defaultBranch || baseRef;
  let repoPolicy: Pick<RepoPolicy, "load" | "status" | "mode" | "reviewDrafts" | "ciGateWait">;
  try {
    if (typeof api.getRepo === "function") {
      repoPolicy =
        typeof api.getRepoFile === "function" || defaultBranch
          ? await resolveRepoPolicy(
              { api: probePolicyApi(api) as never, owner: row.owner, repo: row.repo, ref: policyRef },
              fallbackPolicyDeployment(),
              { onUnreadable: "throw", rethrowRateLimit: true }
            )
          : fallbackProbePolicy();
    } else if (typeof api.getRepoFile === "function" && policyRef) {
      // Minimal forges without getRepo cannot resolve owner baselines; read
      // the repository file at the fresh PR's base ref directly. The stub
      // getRepo returns no owner default branch so owner files stay `missing`.
      const load = await loadRepoSettings(
        { getRepoFile: api.getRepoFile.bind(api), getRepo: async () => ({}) },
        row.owner,
        row.repo,
        policyRef,
        { rethrowRateLimit: true }
      );
      repoPolicy = {
        load,
        status: load.state === "valid" ? "ok" : load.state,
        ...deriveRepoPolicy(load, fallbackPolicyDeployment()),
      };
    } else {
      repoPolicy = fallbackProbePolicy();
    }
  } catch (err) {
    return defer(`repository policy unreadable: ${errorMessage(err)}`, err);
  }
  // Partial settings (an unreadable repository file falling back to owner or
  // deployment defaults) must authorize neither promotion nor retirement.
  if (repoPolicy.status === "unreadable" || isRepoUnreadableMergedLoad(repoPolicy.load)) {
    return defer("repository policy unreadable; settings incomplete");
  }
  if (repoPolicy.mode === "off") {
    return { action: "settle", state: "skipped", reason: REPO_MODE_OFF_REASON, log: REPO_MODE_OFF_REASON };
  }
  const draftSkip = skipReasonForDraft({ title, draft }, repoPolicy.reviewDrafts);
  if (draftSkip) return { action: "settle", state: "skipped", reason: draftSkip, log: draftSkip };
  const titleSkip = skipReasonForPR({ state: "open", merged: false, title } as Pull);
  if (titleSkip) return { action: "settle", state: "skipped", reason: titleSkip, log: titleSkip };
  if (pr.mergeable === false) {
    return { action: "conflict", log: "PR merge conflict deferral" };
  }
  if (parseParkedWaitMarker(row.error)?.kind === "conflict" && pr.mergeable !== true) {
    return { action: "reschedule", log: "PR mergeability unknown" };
  }

  let gateFailed = false;
  const gateApi = createGateApi(api, () => {
    gateFailed = true;
  });
  let gate: Awaited<ReturnType<typeof resolveCiGate>>;
  try {
    gate = await resolveCiGate(gateApi, {
      owner: row.owner,
      repo: row.repo,
      prNumber: row.prNumber,
      baseBranch: baseRef,
      log,
      policy: repoPolicy,
    });
  } catch (err) {
    return defer(`CI gate read failed: ${errorMessage(err)}`, err);
  }
  if (gateFailed) return defer("CI gate evidence incomplete");

  const evidence = createEvidenceApi(api, storedSha);
  let ci: CiInspection;
  try {
    ci = await inspectCi({
      api: evidence.api as never,
      owner: row.owner,
      repo: row.repo,
      sha: storedSha,
      home: deps.home ?? "",
      issueNumber: row.prNumber,
      log,
      ...(deps.store.skipLatches ? { skipLatches: deps.store.skipLatches as SkipLatchStore } : {}),
      ...(gate.requiredContexts ? { requiredContexts: gate.requiredContexts } : {}),
      ...(gate.wait !== "required" ? { wait: gate.wait } : {}),
    });
  } catch (err) {
    return defer(`CI inspection failed: ${errorMessage(err)}`, err);
  }
  const evidenceFailure = evidence.failures();
  if (evidenceFailure) return defer(`CI evidence failed: ${evidenceFailure}`);
  if (ci.lookupFailed) return defer("CI inspection returned failures");
  if (gate.wait === "none") return { action: "promote", log: "confirmed wait=none" };
  if (ci.pending) return { action: "reschedule", log: "CI pending", waitKind: "pending" };
  if (ci.failed.length > 0) return { action: "promote", log: "CI settled red" };
  if (ci.empty) return { action: "absent", log: "CI absent" };
  return { action: "promote", log: "CI green" };
}

function nextProbeMarker(kind: CiProbeWaitKind, timing: CiPendingWaitTiming, nowMs: number, delayMs?: number): string {
  const probesDone = timing.probesDone + 1;
  const interval = ciWaitProbeIntervalAfter(probesDone);
  const delay = delayMs !== undefined && delayMs > 0 ? Math.max(delayMs, CI_WAIT_PROBE_MINUTE_MS) : interval;
  const nextAt = nowMs + delay;
  return kind === "conflict"
    ? encodeConflictProbeWait(timing.firstSeenMs, probesDone, nextAt)
    : encodeCiPendingProbeWait(timing.firstSeenMs, probesDone, nextAt);
}

function changeForOutcome(
  outcome: ProbeOutcome,
  timing: CiPendingWaitTiming,
  row: QueuedCiWaitPendingRow,
  nowMs: number
): QueuedCiWaitChange {
  const currentKind = parseParkedWaitMarker(row.error)?.kind ?? "pending";
  switch (outcome.action) {
    case "promote":
      return { action: "promote", nowMs };
    case "absent": {
      const fallback = row.leasedUntil ?? nowMs + CI_LOOKUP_BUDGET_MS;
      const untilMs = Math.min(nowMs + CI_LOOKUP_BUDGET_MS, fallback);
      return { action: "absent", marker: encodeCiAbsentWait(nowMs), untilMs, nowMs };
    }
    case "conflict": {
      const untilMs = row.leasedUntil ?? nowMs + CONFLICT_WAIT_FALLBACK_MS;
      return { action: "conflict", marker: nextProbeMarker("conflict", timing, nowMs), untilMs, nowMs };
    }
    case "settle":
      return { action: "settle", state: outcome.state, reason: outcome.reason, nowMs };
    case "reschedule": {
      const kind = outcome.waitKind ?? currentKind;
      return { action: "reschedule", marker: nextProbeMarker(kind, timing, nowMs, outcome.delayMs), nowMs };
    }
  }
}

function writeBackoffMs(attempts: number): number {
  const exponent = Math.max(0, Math.min(attempts - 1, 10));
  return Math.min(WRITE_RETRY_BASE_MS * 2 ** exponent, WRITE_RETRY_MAX_MS);
}

async function queueWriteRetry(opts: {
  store: CiWaitRecoveryDeps["store"];
  state: CiWaitProbeState;
  row: QueuedCiWaitPendingRow;
  change: QueuedCiWaitChange;
  nowMs: number;
  attempts: number;
  log: (message: string) => void;
  cause?: unknown;
}): Promise<void> {
  const { store, state, row, change, nowMs, log } = opts;
  let fresh: ReviewJobRecord | undefined;
  let rereadFailed = false;
  try {
    fresh = await store.get(row.id);
  } catch (err) {
    rereadFailed = true;
    log(`ci-wait probe write reread failed row ${row.id}: ${errorMessage(err)}`);
  }
  if (!rereadFailed) {
    if (
      fresh === undefined ||
      fresh.state !== "queued" ||
      (fresh.kind ?? "review") !== "review" ||
      fresh.error !== row.error
    ) {
      state.pendingWrites.delete(row.id);
      log(`ci-wait probe write dropped row ${row.id}: another wake advanced it`);
      return;
    }
    if (fresh.leasedUntil != null && nowMs >= fresh.leasedUntil) {
      state.pendingWrites.delete(row.id);
      log(`ci-wait probe write dropped row ${row.id}: original fallback reached`);
      return;
    }
  }
  const attempts = opts.attempts;
  const nextAtMs = nowMs + writeBackoffMs(attempts);
  state.pendingWrites.set(row.id, {
    rowId: row.id,
    expectedMarker: row.error,
    change,
    attempts,
    nextAtMs,
  });
  log(
    `ci-wait probe write retry scheduled row ${row.id} attempt=${attempts} at=${new Date(nextAtMs).toISOString()}${opts.cause ? `: ${errorMessage(opts.cause)}` : ""}`
  );
}

async function retryPendingWrites(opts: {
  store: CiWaitRecoveryDeps["store"];
  state: CiWaitProbeState;
  nowMs: number;
  log: (message: string) => void;
  result: CiWaitRecoveryResult;
}): Promise<void> {
  const { store, state, nowMs, log, result } = opts;
  if (!state.pendingWrites.size) return;
  const due = [...state.pendingWrites.values()]
    .filter((entry) => nowMs >= entry.nextAtMs)
    .sort((a, b) => a.nextAtMs - b.nextAtMs || a.rowId - b.rowId);
  for (const pending of due) {
    const rowId = pending.rowId;
    const change = pending.change;
    let fresh: ReviewJobRecord | undefined;
    try {
      fresh = await store.get(rowId);
    } catch (err) {
      state.pendingWrites.set(rowId, {
        ...pending,
        attempts: pending.attempts + 1,
        nextAtMs: nowMs + writeBackoffMs(pending.attempts + 1),
      });
      log(`ci-wait probe write retry reread failed row ${rowId}: ${errorMessage(err)}`);
      continue;
    }
    if (fresh?.state !== "queued" || (fresh.kind ?? "review") !== "review" || fresh.error !== pending.expectedMarker) {
      state.pendingWrites.delete(rowId);
      log(`ci-wait probe write retry dropped row ${rowId}: another wake advanced it`);
      continue;
    }
    if (fresh.leasedUntil != null && nowMs >= fresh.leasedUntil) {
      state.pendingWrites.delete(rowId);
      log(`ci-wait probe write retry dropped row ${rowId}: original fallback reached`);
      continue;
    }
    if (typeof store.applyQueuedCiWaitChange !== "function") {
      state.pendingWrites.delete(rowId);
      continue;
    }
    result.writeRetries += 1;
    try {
      const applied = await store.applyQueuedCiWaitChange(rowId, pending.expectedMarker, change);
      if (applied) {
        state.pendingWrites.delete(rowId);
        log(`ci-wait probe write retry applied row ${rowId} (${change.action})`);
        continue;
      }
      let again: ReviewJobRecord | undefined;
      try {
        again = await store.get(rowId);
      } catch (err) {
        state.pendingWrites.set(rowId, {
          ...pending,
          attempts: pending.attempts + 1,
          nextAtMs: nowMs + writeBackoffMs(pending.attempts + 1),
        });
        log(`ci-wait probe write retry uncertain reread failed row ${rowId}: ${errorMessage(err)}`);
        continue;
      }
      if (again?.state !== "queued" || again.error !== pending.expectedMarker) {
        state.pendingWrites.delete(rowId);
        log(`ci-wait probe write retry lost row ${rowId}: another wake advanced it`);
        continue;
      }
      state.pendingWrites.set(rowId, {
        ...pending,
        attempts: pending.attempts + 1,
        nextAtMs: nowMs + writeBackoffMs(pending.attempts + 1),
      });
      log(`ci-wait probe write retry uncertain row ${rowId}`);
    } catch (err) {
      state.pendingWrites.set(rowId, {
        ...pending,
        attempts: pending.attempts + 1,
        nextAtMs: nowMs + writeBackoffMs(pending.attempts + 1),
      });
      log(`ci-wait probe write retry failed row ${rowId}: ${errorMessage(err)}`);
    }
  }
}

function pendingRowsFor(
  store: CiWaitRecoveryDeps["store"],
  limit: number | undefined,
  includeConflictWait: boolean
): Promise<QueuedCiWaitPendingRow[]> {
  if (typeof store.listQueuedCiWaitPending === "function") {
    return store.listQueuedCiWaitPending(limit, { includeConflictWait });
  }
  const rows = (store as unknown as { rows?: ReviewJobRecord[] }).rows;
  if (Array.isArray(rows)) {
    return Promise.resolve(listQueuedCiWaitPendingMemory(rows, limit, { includeConflictWait }));
  }
  return Promise.resolve([]);
}

function applyChangeFor(
  store: CiWaitRecoveryDeps["store"],
  id: number,
  expectedMarker: string,
  change: QueuedCiWaitChange
): Promise<boolean> {
  if (typeof store.applyQueuedCiWaitChange === "function") {
    return store.applyQueuedCiWaitChange(id, expectedMarker, change);
  }
  const rows = (store as unknown as { rows?: ReviewJobRecord[] }).rows;
  if (Array.isArray(rows)) {
    return Promise.resolve(applyQueuedCiWaitChangeMemory(rows, id, expectedMarker, change));
  }
  return Promise.resolve(false);
}

/**
 * Router recovery tick for queued GitHub and Gitea `ci-wait-pending` review rows.
 * Bounded ledger scan; at most one probe start per minute per router, oldest
 * due first. Never throws to the caller.
 */
export async function recoverCiWaitPendingReviewsOnTick(deps: CiWaitRecoveryDeps): Promise<CiWaitRecoveryResult> {
  const log = deps.logger ?? (() => undefined);
  const nowMs = deps.nowMs ?? Date.now();
  const state = deps.probeState ?? ciWaitProbeStateFor(deps.probeKey ?? (deps.store as object));
  const result: CiWaitRecoveryResult = {
    scanned: 0,
    probed: 0,
    promoted: 0,
    absent: 0,
    settled: 0,
    deferred: 0,
    conflicts: 0,
    writeRetries: 0,
  };
  const forgeKind = ciWaitForgeKind(deps);
  if (forgeKind && forgeKind !== "github" && forgeKind !== "gitea") return result;
  const includeConflictWait = forgeKind === "gitea";
  await retryPendingWrites({ store: deps.store, state, nowMs, log, result });
  if (state.lastProbeStartMs !== undefined && nowMs >= state.lastProbeStartMs) {
    if (nowMs - state.lastProbeStartMs < CI_WAIT_PROBE_MINUTE_MS) return result;
  }
  let rows: QueuedCiWaitPendingRow[];
  try {
    rows = await pendingRowsFor(deps.store, deps.limit, includeConflictWait);
  } catch (err) {
    log(`ci-wait probe scan failed: ${errorMessage(err)}`);
    return result;
  }
  result.scanned = rows.length;
  const due: Array<{ row: QueuedCiWaitPendingRow; timing: CiPendingWaitTiming }> = [];
  for (const row of rows) {
    if (!row || typeof row.id !== "number" || !Number.isFinite(row.id)) continue;
    if (state.pendingWrites.has(row.id)) continue;
    const parsed = parseParkedWaitMarker(row.error);
    if (!parsed) continue;
    if (parsed.kind === "conflict" && !includeConflictWait) continue;
    const timing = parsed.timing;
    if (nowMs < timing.nextProbeAtMs) continue;
    if (row.leasedUntil == null || nowMs >= row.leasedUntil) continue;
    due.push({ row, timing });
  }
  if (due.length === 0) return result;
  due.sort(
    (a, b) => a.timing.firstSeenMs - b.timing.firstSeenMs || a.row.createdAt - b.row.createdAt || a.row.id - b.row.id
  );
  const chosen = due[0]!;
  state.lastProbeStartMs = nowMs;
  result.probed = 1;
  const outcome = await probeWaitingRow(chosen.row, deps, log, nowMs).catch((err) => {
    log(`ci-wait probe failed row ${chosen.row.id}: ${errorMessage(err)}`);
    return { action: "reschedule", log: "probe threw" } as ProbeOutcome;
  });
  const change = changeForOutcome(outcome, chosen.timing, chosen.row, nowMs);
  try {
    const applied = await applyChangeFor(deps.store, chosen.row.id, chosen.row.error, change);
    if (applied) {
      state.pendingWrites.delete(chosen.row.id);
      if (change.action === "promote") result.promoted += 1;
      else if (change.action === "absent") result.absent += 1;
      else if (change.action === "conflict") result.conflicts += 1;
      else if (change.action === "settle") result.settled += 1;
      else result.deferred += 1;
      log(`ci-wait probe row ${chosen.row.id} ${outcome.log} -> ${change.action}`);
      return result;
    }
    await queueWriteRetry({
      store: deps.store,
      state,
      row: chosen.row,
      change,
      nowMs,
      attempts: 1,
      log,
    });
  } catch (err) {
    await queueWriteRetry({
      store: deps.store,
      state,
      row: chosen.row,
      change,
      nowMs,
      attempts: 1,
      log,
      cause: err,
    });
  }
  result.deferred += 1;
  return result;
}
