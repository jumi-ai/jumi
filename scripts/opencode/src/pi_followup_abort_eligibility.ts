/**
 * Live eligibility gate for one failed GitHub Pi follow-up abort recovery.
 *
 * Only fresh GitHub reads authorize a start: an open same-repository managed
 * PR on the saved head with the working issue open and labeled with the
 * effective GitHub pickup label (default `jumi`; assignment alone never
 * counts), and confirmed unhandled settled red CI on that exact head.
 * Green/handled CI, closure, merge, head movement and lost eligibility retire
 * the recovery. Pending/empty CI, competing work, missing fields after
 * fallbacks, malformed returned evidence and thrown lookups (including
 * ambiguous 404s) defer with zero starts.
 */
import { type CiGateResolverApi, type CiInspection, inspectCi, isJumiReviewContext, resolveCiGate } from "./ci.ts";
import { isNotFoundError as isForgeNotFound } from "./forge_errors.ts";
import { extractWorkingIssueNumber, isInScopeJumiPR, isWipOrDraft } from "./gitea_issues.ts";
import { pullAuthorCanPush } from "./permissions.ts";
import { piFollowupAbortRateLimitDelayMs } from "./pi_followup_abort_schedule.ts";
import { isAbortFailureText, isAbortRetryDelivery, listAbortRetrySiblingRows } from "./pi_followup_abort_store.ts";
import type { Check, Pull } from "./ports.ts";
import { effectiveCiGateWait, loadRepoSettings, type RepoSettingsLoad } from "./repo_settings.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

export type AbortRetryGate =
  | {
      action: "proceed";
      workingIssue?: number;
      liveHeadSha?: string;
      pr?: LivePr;
      defaultBranch?: string;
      pickupLabel?: string;
    }
  | { action: "settle"; reason: string; headSettled?: boolean }
  | { action: "defer"; reason: string; retryDelayMs?: number }
  | { action: "exhausted"; reason: string };

export interface AbortRetryGateApi {
  getPR(owner: string, repo: string, prNumber: number): Promise<unknown>;
  getIssue(owner: string, repo: string, issueNumber: number): Promise<unknown>;
  listCommitStatuses(owner: string, repo: string, sha: string): Promise<unknown>;
  listCheckRuns(owner: string, repo: string, sha: string): Promise<unknown>;
  listActionJobs(owner: string, repo: string, opts?: { headSha?: string; status?: string }): Promise<unknown>;
  getRepo?(owner: string, repo: string): Promise<unknown>;
  getRepoFile?(owner: string, repo: string, path: string, ref: string): Promise<unknown>;
  getCollaboratorPermission?(owner: string, repo: string, username: string): Promise<unknown>;
  getActionJobLogs?(owner: string, repo: string, jobId: number): Promise<string>;
  getBranch?(
    owner: string,
    repo: string,
    branch: string
  ): Promise<{ enableStatusCheck?: boolean; requiredContexts?: string[] }>;
}

export interface AbortRetryGateDeps {
  store: Pick<
    ReviewJobStore,
    "get" | "listRowsForNumber" | "listInflight" | "skipLatches" | "sits" | "isCancelRequested" | "readIssueSkipLatch"
  >;
  api: AbortRetryGateApi;
  row: ReviewJobRecord;
  policy: {
    botUsername: string;
    trustedSenderLogins?: readonly string[];
    followupIgnoreLogins?: readonly string[];
    home: string;
    pickupLabel?: string;
    isPickedUp?: (issue: { labels?: Array<string | { name?: string }> | null }) => boolean;
    defaultBranch?: string;
  };
  nowMs: number;
  logger?: (message: string) => void;
}

export interface LivePr {
  number?: unknown;
  state?: unknown;
  merged?: unknown;
  merged_at?: unknown;
  draft?: unknown;
  title?: unknown;
  body?: unknown;
  user?: { login?: unknown };
  head?: { sha?: unknown; ref?: unknown; repo?: { full_name?: unknown; clone_url?: unknown } | null };
  base?: { ref?: unknown; sha?: unknown };
  html_url?: unknown;
  labels?: Array<string | { name?: string }> | null;
}

const CHECK_STATES = new Set(["pending", "success", "error", "failure", "warning"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function sameSha(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** One matcher for every same-issue-or-PR gate in this file. */
export function isSameIssueOrPr(
  entry: { issueNumber: number | null; prNumber: number },
  issueNumber: number,
  prNumber: number
): boolean {
  return entry.issueNumber === issueNumber || entry.prNumber === prNumber;
}

type AbortSiblingScan =
  { action: "ok" } | { action: "retire"; reason: string; headSettled: boolean } | { action: "exhaust"; reason: string };

/**
 * One classifier for same-head sibling rows shared by the live gate and the
 * starting/pre-start revalidations. Any other failed abort follow-up on the
 * head is the second abort and exhausts; a cancellation, a superseding
 * ordinary follow-up or an existing recovery row retires; older ordinary
 * rows and clean conflict rows are history.
 */
export function classifyAbortSiblings(
  fresh: Pick<ReviewJobRecord, "id">,
  headSha: string,
  siblings: readonly ReviewJobRecord[]
): AbortSiblingScan {
  const sameHead = siblings.filter((sib) => sib.id !== fresh.id && sameSha(sib.headSha ?? "", headSha));
  // Scan the whole head for another failed abort follow-up before any
  // cancellation/recovery/supersession branch: siblings arrive newest-first,
  // so a started recovery row (newer than its failed source in production id
  // order) must not hide the older abort and silently retire instead of
  // recording visible exhaustion.
  for (const sib of sameHead) {
    if (sib.kind !== "follow-up") continue;
    if (sib.state === "failed" && isAbortFailureText(sib.error)) {
      return { action: "exhaust", reason: `aborted twice on ${headSha.slice(0, 8)}` };
    }
  }
  for (const sib of sameHead) {
    if (sib.cancelRequested) return { action: "retire", reason: `sibling row ${sib.id} cancelled`, headSettled: true };
    if (sib.kind === "conflict") continue;
    if (sib.kind !== "follow-up") continue;
    if (isAbortRetryDelivery(sib.delivery)) {
      if (
        sib.state === "queued" ||
        sib.state === "leased" ||
        sib.state === "succeeded" ||
        sib.state === "skipped" ||
        sib.state === "failed"
      ) {
        return { action: "retire", reason: `recovery row ${sib.id} already ${sib.state}`, headSettled: false };
      }
      continue;
    }
    if (sib.id < fresh.id) continue;
    if (sib.state === "queued" || sib.state === "leased" || sib.state === "succeeded" || sib.state === "skipped") {
      return { action: "retire", reason: `superseded by ordinary follow-up row ${sib.id}`, headSettled: false };
    }
    if (sib.state === "cancelled") {
      return { action: "retire", reason: `superseded by cancelled follow-up row ${sib.id}`, headSettled: true };
    }
    if (sib.state === "failed") {
      return { action: "retire", reason: `superseded by follow-up row ${sib.id}`, headSettled: true };
    }
  }
  return { action: "ok" };
}

function mergedAtPresent(value: unknown): boolean {
  return (typeof value === "string" && value.trim() !== "") || (typeof value === "number" && Number.isFinite(value));
}

function deferWithError(
  reason: string,
  err: unknown,
  nowMs: number
): { action: "defer"; reason: string; retryDelayMs?: number } {
  const retryDelayMs = piFollowupAbortRateLimitDelayMs(err, nowMs);
  return { action: "defer", reason, ...(retryDelayMs !== undefined ? { retryDelayMs } : {}) };
}

function validateCheckList(value: unknown, label: string): Check[] {
  if (!Array.isArray(value)) throw new Error(`${label} is not a list`);
  for (const item of value) {
    if (!isRecord(item)) throw new Error(`${label} entry is not an object`);
    if (!trimmed(item.context)) throw new Error(`${label} entry missing context`);
    const state = item.state ?? item.status;
    if (typeof state !== "string" || !CHECK_STATES.has(state.trim().toLowerCase())) {
      throw new Error(`${label} entry missing decisive state`);
    }
  }
  return value as Check[];
}

function validateActionJobList(value: unknown, expectedSha: string): unknown[] {
  if (!Array.isArray(value)) throw new Error("actions jobs is not a list");
  const needle = expectedSha.trim().toLowerCase();
  for (const item of value) {
    if (!isRecord(item)) throw new Error("actions jobs entry is not an object");
    const headSha = trimmed(item.head_sha);
    if (!headSha) throw new Error("actions job missing head_sha");
    if (headSha.toLowerCase() !== needle) continue;
    if (!trimmed(item.name)) throw new Error("actions job missing name");
    const status = trimmed(item.status);
    if (!status) throw new Error("actions job missing status");
    if (status.toLowerCase() === "completed" && !trimmed(item.conclusion)) {
      throw new Error("completed actions job missing conclusion");
    }
    if (item.conclusion !== undefined && item.conclusion !== null && typeof item.conclusion !== "string") {
      throw new Error("actions job invalid conclusion");
    }
  }
  return value;
}

function createEvidenceApi(
  api: AbortRetryGateApi,
  expectedSha: string
): {
  api: {
    listCommitStatuses(owner: string, repo: string, sha: string): Promise<Check[]>;
    listCheckRuns(owner: string, repo: string, sha: string): Promise<Check[]>;
    listActionJobs(owner: string, repo: string, opts?: { headSha?: string; status?: string }): Promise<unknown[]>;
    getActionJobLogs(owner: string, repo: string, jobId: number): Promise<string>;
  };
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
        return validate(() => validateCheckList(value, "commit statuses"));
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
          return record(err);
        }
        return validate(() => validateActionJobList(value, expectedSha));
      },
      getActionJobLogs: async (owner, repo, jobId) => {
        if (typeof api.getActionJobLogs !== "function") return "";
        try {
          return await api.getActionJobLogs(owner, repo, jobId);
        } catch (err) {
          return record(err);
        }
      },
    },
    failures: () => failure,
  };
}

function createGateApi(api: AbortRetryGateApi, onFailure: () => void): CiGateResolverApi {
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
        const info = await getRepo(owner, repo);
        if (!isRecord(info)) throw new Error("repository detail missing");
        return info as { default_branch?: string };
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
        const file = await getRepoFile(owner, repo, path, ref);
        if (!isRecord(file) || typeof file.found !== "boolean") throw new Error("repository file detail missing");
        return file as { found: boolean; content?: string };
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
        return (await getPR(owner, repo, index)) as Pull;
      } catch (err) {
        onFailure();
        throw err;
      }
    };
  }
  return gate as unknown as CiGateResolverApi;
}

function pickupFromLabels(
  labels: unknown,
  policy: {
    pickupLabel?: string;
    isPickedUp?: (issue: { labels?: Array<string | { name?: string }> | null }) => boolean;
  }
): "yes" | "no" | "unknown" | "partial" {
  if (!Array.isArray(labels)) return "unknown";
  for (const label of labels) {
    if (typeof label === "string") continue;
    if (!isRecord(label) || typeof label.name !== "string") return "partial";
  }
  if (typeof policy.isPickedUp === "function") {
    try {
      return policy.isPickedUp({ labels: labels as Array<string | { name?: string }> }) ? "yes" : "no";
    } catch {
      return "unknown";
    }
  }
  const needle = trimmed(policy.pickupLabel) || "jumi";
  const wanted = needle.toLowerCase();
  for (const label of labels) {
    const name = typeof label === "string" ? label : ((label as { name?: string }).name ?? "");
    if (name.trim().toLowerCase() === wanted) return "yes";
  }
  return "no";
}

async function resolvePickupPolicy(
  api: AbortRetryGateApi,
  owner: string,
  repo: string,
  pr: LivePr,
  policy: AbortRetryGateDeps["policy"],
  nowMs: number,
  log: (message: string) => void
): Promise<
  | { ok: true; pickupLabel: string; load?: RepoSettingsLoad; defaultBranch: string }
  | { ok: false; gate: { action: "defer"; reason: string; retryDelayMs?: number } }
> {
  const baseLabel = trimmed(policy.pickupLabel) || "jumi";
  const baseRef = isRecord(pr.base) ? trimmed(pr.base.ref) : "";
  if (typeof api.getRepoFile !== "function") {
    return {
      ok: true,
      pickupLabel: baseLabel,
      defaultBranch: trimmed(policy.defaultBranch) || baseRef,
    };
  }
  let branch = trimmed(policy.defaultBranch);
  let repoInfo: unknown;
  if (typeof api.getRepo === "function") {
    try {
      repoInfo = await api.getRepo(owner, repo);
    } catch (err) {
      log(`pi-abort-retry repo read failed: ${errorMessage(err)}`);
      return { ok: false, gate: deferWithError("pi-abort-retry repo lookup failed", err, nowMs) };
    }
    if (!isRecord(repoInfo)) {
      return { ok: false, gate: { action: "defer", reason: "pi-abort-retry repo detail missing" } };
    }
    if (!branch) branch = trimmed(repoInfo.default_branch);
  }
  if (!branch) branch = baseRef;
  if (!branch) {
    return { ok: true, pickupLabel: baseLabel, defaultBranch: baseRef };
  }
  let lookupFailure: unknown;
  const wrapped = {
    getRepoFile: async (o: string, r: string, path: string, ref: string) => {
      try {
        const value = await api.getRepoFile?.(o, r, path, ref);
        if (!isRecord(value) || typeof value.found !== "boolean") {
          throw new Error("repository file lookup malformed");
        }
        if (value.found && typeof value.content !== "string") {
          throw new Error("repository file content missing");
        }
        return value as { found: boolean; content?: string };
      } catch (err) {
        if (isForgeNotFound(err)) return { found: false };
        lookupFailure ??= err;
        throw err;
      }
    },
    getRepo:
      typeof api.getRepo === "function"
        ? async (o: string, r: string) => {
            try {
              const info = await api.getRepo?.(o, r);
              if (info == null) return {};
              if (!isRecord(info)) throw new Error("repository detail malformed");
              return info as { default_branch?: string };
            } catch (err) {
              if (isForgeNotFound(err)) return {};
              lookupFailure ??= err;
              throw err;
            }
          }
        : async () => ({ default_branch: branch }),
  };
  let load: RepoSettingsLoad;
  try {
    load = await loadRepoSettings(wrapped as never, owner, repo, branch);
  } catch (err) {
    log(`pi-abort-retry pickup settings read failed: ${errorMessage(err)}`);
    return { ok: false, gate: deferWithError("pi-abort-retry pickup settings lookup failed", err, nowMs) };
  }
  if (lookupFailure !== undefined) {
    log(`pi-abort-retry pickup settings lookup failed: ${errorMessage(lookupFailure)}`);
    return {
      ok: false,
      gate: deferWithError("pi-abort-retry pickup settings lookup failed", lookupFailure, nowMs),
    };
  }
  const pickupLabel = load.state === "valid" && load.pickupLabel ? load.pickupLabel : baseLabel;
  return { ok: true, pickupLabel, load, defaultBranch: branch };
}

export interface LiveAbortEligibilityInput {
  api: AbortRetryGateApi;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  rowIssueNumber: number;
  policy: AbortRetryGateDeps["policy"];
  nowMs: number;
  logger?: (message: string) => void;
  rowId?: number;
}

export type LiveAbortEligibility =
  | {
      action: "ok";
      pr: LivePr;
      workingIssue: number;
      liveHeadSha: string;
      defaultBranch: string;
      pickupLabel: string;
      load?: RepoSettingsLoad | undefined;
    }
  | { action: "settle"; reason: string; headSettled?: boolean }
  | { action: "defer"; reason: string; retryDelayMs?: number };

/**
 * Shared live GitHub PR/issue eligibility check: open same-repository managed
 * PR on the saved head with the working issue open and labeled with the
 * effective pickup label. Closure, merge, head change and lost pickup retire;
 * pending or partial/returned/thrown lookups defer.
 */
export async function checkLiveAbortEligibility(input: LiveAbortEligibilityInput): Promise<LiveAbortEligibility> {
  const { api, owner, repo, prNumber, headSha, rowIssueNumber, policy, nowMs } = input;
  const log = input.logger ?? (() => undefined);
  const rowId = input.rowId ?? 0;
  const defer = (reason: string): LiveAbortEligibility => ({ action: "defer", reason });
  const settle = (reason: string): LiveAbortEligibility => ({ action: "settle", reason, headSettled: true });
  if (!owner || !repo || !prNumber || !headSha) return defer("pi-abort-retry missing required values");
  // Live PR detail (GitHub): state/merged/draft/title/user/head/body.
  let rawPr: unknown;
  try {
    rawPr = await api.getPR(owner, repo, prNumber);
  } catch (err) {
    if (isForgeNotFound(err)) return defer("pi-abort-retry PR lookup ambiguous");
    log(`pi-abort-retry PR read failed row ${rowId}: ${errorMessage(err)}`);
    return deferWithError("pi-abort-retry PR lookup failed", err, nowMs);
  }
  if (!isRecord(rawPr)) return defer("pi-abort-retry PR detail missing");
  const pr = rawPr as LivePr;
  const state = trimmed(pr.state).toLowerCase();
  if (!state) return defer("pi-abort-retry PR state missing");
  if (state === "closed") return settle("PR is closed");
  if (state !== "open") return defer(`pi-abort-retry PR state unreadable (${state})`);
  if (pr.merged === true || mergedAtPresent(pr.merged_at)) return settle("PR is merged");
  const mergedKnown = typeof pr.merged === "boolean" || pr.merged_at === null || typeof pr.merged_at === "string";
  if (!mergedKnown) return defer("pi-abort-retry PR merged missing");
  if (pr.draft === true) return settle("PR is draft");
  if (typeof pr.title !== "string" || !pr.title.trim()) return defer("pi-abort-retry PR title missing");
  if (isWipOrDraft({ title: pr.title, draft: false })) return settle("PR is WIP");
  if (typeof pr.draft !== "boolean") return defer("pi-abort-retry PR draft missing");
  if (!isRecord(pr.head)) return defer("pi-abort-retry head missing");
  const liveHead = trimmed(pr.head.sha);
  if (!liveHead) return defer("pi-abort-retry head missing");
  if (!sameSha(liveHead, headSha)) return settle(`PR head changed from ${headSha}`);
  const headRepo = isRecord(pr.head.repo) ? pr.head.repo : undefined;
  const headRepoName = trimmed(headRepo?.full_name);
  if (!headRepoName) return defer("pi-abort-retry head repo missing");
  if (headRepoName.toLowerCase() !== `${owner.toLowerCase()}/${repo.toLowerCase()}`) {
    return settle("fork pull request");
  }
  if (!trimmed(pr.head.ref)) return defer("pi-abort-retry head ref missing");
  if (!Object.hasOwn(pr, "body") || (pr.body !== null && typeof pr.body !== "string")) {
    return defer("pi-abort-retry PR body missing");
  }
  if (!isRecord(pr.user) || typeof pr.user.login !== "string" || !pr.user.login.trim()) {
    return defer("pi-abort-retry PR author missing");
  }
  // Working-issue fallback: the PR branch/body names the closer, else the
  // row's issue. Missing after both fallbacks defers.
  let workingIssue = rowIssueNumber;
  try {
    const parsed = extractWorkingIssueNumber(pr as never);
    if (typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0) workingIssue = parsed;
  } catch {
    // Fallback keeps the row's issue; a thrown parse never settles.
  }
  if (!Number.isFinite(workingIssue) || workingIssue <= 0) return defer("pi-abort-retry working issue missing");
  const baseRef = isRecord(pr.base) ? trimmed(pr.base.ref) : "";
  const pickupPolicy = await resolvePickupPolicy(api, owner, repo, pr, policy, nowMs, log);
  if (!pickupPolicy.ok) return pickupPolicy.gate;
  // Issue detail: open and labeled with the effective GitHub pickup label.
  // Assignment alone never counts on GitHub.
  let rawIssue: unknown;
  try {
    rawIssue = await api.getIssue(owner, repo, workingIssue);
  } catch (err) {
    if (isForgeNotFound(err)) return defer("pi-abort-retry issue lookup ambiguous");
    log(`pi-abort-retry issue read failed row ${rowId}: ${errorMessage(err)}`);
    return deferWithError("pi-abort-retry issue lookup failed", err, nowMs);
  }
  if (!isRecord(rawIssue)) return defer("pi-abort-retry issue detail missing");
  const issueState = trimmed(rawIssue.state).toLowerCase();
  if (!issueState) return defer("pi-abort-retry issue state missing");
  if (issueState === "closed") return settle("issue is closed");
  if (issueState !== "open") return defer(`pi-abort-retry issue state unreadable (${issueState})`);
  const picked = pickupFromLabels(rawIssue.labels, {
    pickupLabel: pickupPolicy.pickupLabel,
    ...(policy.isPickedUp ? { isPickedUp: policy.isPickedUp } : {}),
  });
  if (picked === "unknown") return defer("pi-abort-retry issue pickup missing");
  if (picked === "partial") return defer("pi-abort-retry issue labels partial");
  if (picked === "no") return settle("not labeled pickup label");
  // Ordinary admission: the author can push and the PR is in scope. Lookup
  // failures defer; denials settle without a start.
  try {
    const canPush = await pullAuthorCanPush(api as never, owner, repo, pr as never);
    if (!canPush) return settle("pull author cannot push");
  } catch (err) {
    log(`pi-abort-retry permission read failed row ${rowId}: ${errorMessage(err)}`);
    return deferWithError("pi-abort-retry permission lookup failed", err, nowMs);
  }
  try {
    if (!isInScopeJumiPR(pr as never, owner, repo, policy.botUsername)) {
      return settle("not an in-scope jumi pull request");
    }
  } catch (err) {
    log(`pi-abort-retry scope read failed row ${rowId}: ${errorMessage(err)}`);
    return deferWithError("pi-abort-retry scope lookup failed", err, nowMs);
  }
  return {
    action: "ok",
    pr,
    workingIssue,
    liveHeadSha: liveHead,
    defaultBranch: pickupPolicy.defaultBranch || baseRef,
    pickupLabel: pickupPolicy.pickupLabel,
    ...(pickupPolicy.load ? { load: pickupPolicy.load } : {}),
  };
}

type AbortRetryCiGate =
  | { action: "proceed" }
  | { action: "settle"; reason: string; headSettled?: boolean }
  | { action: "defer"; reason: string; retryDelayMs?: number };

/**
 * Shared live CI gate for a fresh PR eligibility result: settled unhandled
 * non-Jumi CI on the exact live head proceeds; green or fully handled CI
 * settles; pending, empty, malformed, partial, returned or thrown evidence
 * (including ambiguous 404s) defers with zero starts.
 */
export async function checkAbortRetryCiGate(input: {
  store: Pick<ReviewJobStore, "skipLatches">;
  api: AbortRetryGateApi;
  owner: string;
  repo: string;
  prNumber: number;
  pr: LivePr;
  workingIssue: number;
  liveHeadSha: string;
  defaultBranch: string;
  load?: RepoSettingsLoad | undefined;
  policy: AbortRetryGateDeps["policy"];
  nowMs: number;
  logger?: (message: string) => void;
  rowId: number;
}): Promise<AbortRetryCiGate> {
  const {
    store,
    api,
    owner,
    repo,
    prNumber,
    pr,
    workingIssue,
    liveHeadSha: liveHead,
    defaultBranch,
    load,
    policy,
    nowMs,
  } = input;
  const log = input.logger ?? (() => undefined);
  const defer = (reason: string): AbortRetryCiGate => ({ action: "defer", reason });
  const settle = (reason: string, headSettled = true): AbortRetryCiGate => ({
    action: "settle",
    reason,
    ...(headSettled ? {} : { headSettled: false }),
  });
  try {
    let gateFailed = false;
    const gateApi = createGateApi(api, () => {
      gateFailed = true;
    });
    const baseRef = isRecord(pr.base) ? trimmed(pr.base.ref) : "";
    const gate = await resolveCiGate(gateApi, {
      owner,
      repo,
      prNumber,
      issueNumber: workingIssue,
      baseBranch: baseRef || defaultBranch || "unknown",
      ...(defaultBranch ? { defaultBranch } : {}),
      ...(load ? { policy: { load, ciGateWait: effectiveCiGateWait(load) } } : {}),
      log: () => undefined,
    });
    if (gateFailed) return defer("pi-abort-retry CI gate evidence incomplete");
    const evidence = createEvidenceApi(api, liveHead);
    let inspection: CiInspection;
    try {
      inspection = await inspectCi({
        api: evidence.api as never,
        owner,
        repo,
        sha: liveHead,
        home: policy.home,
        issueNumber: workingIssue,
        // Ledger-backed handled-check policy: never the process-memory fallback.
        skipLatches: store.skipLatches,
        ...(gate.requiredContexts ? { requiredContexts: gate.requiredContexts } : {}),
        ...(gate.wait ? { wait: gate.wait } : {}),
        log: () => undefined,
      });
    } catch (err) {
      if (isForgeNotFound(err)) return defer("pi-abort-retry CI lookup ambiguous");
      log(`pi-abort-retry CI read failed row ${input.rowId}: ${errorMessage(err)}`);
      return deferWithError("pi-abort-retry CI lookup failed", err, nowMs);
    }
    if (evidence.failures()) return defer("pi-abort-retry CI lookup failed");
    if (inspection.lookupFailed) return defer("pi-abort-retry CI lookup failed");
    if (inspection.empty) return defer("pi-abort-retry CI empty");
    if (
      inspection.pending ||
      inspection.pendingOptional.length > 0 ||
      (inspection.checks ?? []).some((check) => check.conclusion === "pending")
    ) {
      return defer("CI still pending");
    }
    const nonJumi = (inspection.checks ?? []).filter((check) => !isJumiReviewContext(check.name));
    if (inspection.failed.length === 0) {
      if (nonJumi.length === 0) return defer("pi-abort-retry CI empty");
      return settle("CI green");
    }
    if (inspection.unhandled.length === 0) return settle("CI handled");
    return { action: "proceed" };
  } catch (err) {
    if (isForgeNotFound(err)) return defer("pi-abort-retry CI lookup ambiguous");
    log(`pi-abort-retry CI read failed row ${input.rowId}: ${errorMessage(err)}`);
    return deferWithError("pi-abort-retry CI lookup failed", err, nowMs);
  }
}

/**
 * Gate one failed abort row before spending a worker slot. Only live GitHub
 * reads decide: closure/merge/head-change, lost eligibility, green or fully
 * handled CI settle without a start; pending CI, competing live work, missing
 * values after fallbacks, empty CI evidence and any partial/returned/thrown
 * lookup failure defer with zero starts.
 */
export async function checkPiFollowupAbortGates(deps: AbortRetryGateDeps): Promise<AbortRetryGate> {
  const { store, api, row, policy, nowMs } = deps;
  const log = deps.logger ?? (() => undefined);
  const defer = (reason: string): AbortRetryGate => ({ action: "defer", reason });
  const settle = (reason: string, headSettled = true): AbortRetryGate => ({
    action: "settle",
    reason,
    ...(headSettled ? {} : { headSettled: false }),
  });

  let fresh: ReviewJobRecord | undefined;
  try {
    fresh = await store.get(row.id);
  } catch (err) {
    log(`pi-abort-retry re-read failed row ${row.id}: ${errorMessage(err)}`);
    return deferWithError("pi-abort-retry re-read failed", err, nowMs);
  }
  if (!fresh) return settle(`source row ${row.id} missing`);
  if (fresh.state !== "failed") return settle(`source row ${row.id} is ${fresh.state}`);
  if (fresh.cancelRequested) return settle(`source row ${row.id} cancelled`);
  if (fresh.resultMarkdown) return settle(`source row ${row.id} has result`);
  if (!isAbortFailureText(fresh.error)) return settle(`source row ${row.id} no longer aborts`);
  try {
    if (await store.isCancelRequested(fresh.id)) return settle(`source row ${fresh.id} cancel requested`);
  } catch (err) {
    return deferWithError("pi-abort-retry cancel read failed", err, nowMs);
  }
  const owner = fresh.owner;
  const repo = fresh.repo;
  const prNumber = fresh.prNumber;
  const headSha = (fresh.headSha ?? "").trim();
  const rowIssueNumber = typeof fresh.issueNumber === "number" ? fresh.issueNumber : 0;
  if (!owner || !repo || !prNumber || !headSha) {
    return defer("pi-abort-retry missing required values");
  }
  // Generation reset retires the recovery: the latch moved past the failed
  // row's generation (a durable cancel/reset supersedes the abort). Only a
  // forward move retires; a missing latch or an older generation keeps the
  // recovery (test rows may carry a fixture generation ahead of the latch).
  try {
    const rawPayloadGen = (fresh.payload as { generation?: unknown } | null)?.generation;
    const payloadGen = typeof rawPayloadGen === "number" && Number.isFinite(rawPayloadGen) ? rawPayloadGen : 0;
    const latch = await store.readIssueSkipLatch(owner, repo, rowIssueNumber);
    const currentGen = (latch as { generation?: unknown } | undefined)?.generation;
    if (typeof currentGen === "number" && Number.isFinite(currentGen) && currentGen > payloadGen) {
      return settle(`generation reset for ${owner}/${repo}#${rowIssueNumber}`);
    }
  } catch (err) {
    return deferWithError("pi-abort-retry generation read failed", err, nowMs);
  }
  // Sibling scan: a durable cancellation, a superseding ordinary follow-up,
  // or an already-started recovery retires this tick; a second abort for the
  // same head means exhaustion. Older ordinary rows and later clean conflict
  // rows never supersede.
  let siblings: ReviewJobRecord[] = [];
  try {
    siblings = await listAbortRetrySiblingRows(store, owner, repo, prNumber, headSha);
  } catch (err) {
    log(`pi-abort-retry sibling read failed row ${fresh.id}: ${errorMessage(err)}`);
    return deferWithError("pi-abort-retry sibling lookup failed", err, nowMs);
  }
  if (isAbortRetryDelivery(fresh.delivery)) {
    // The recovery itself aborted; a lone recovery row (source pruned) still
    // exhausts and never starts a third attempt.
    return { action: "exhausted", reason: `recovery aborted on ${headSha.slice(0, 8)}` };
  }
  const siblingScan = classifyAbortSiblings(fresh, headSha, siblings);
  if (siblingScan.action === "exhaust") return { action: "exhausted", reason: siblingScan.reason };
  if (siblingScan.action === "retire") return settle(siblingScan.reason, siblingScan.headSettled);
  // Competing live work for the same issue defers: zero starts while another
  // worker row is queued or leased.
  try {
    const inflight = await store.listInflight(200);
    const competing = inflight.some(
      (entry) =>
        entry.id !== fresh.id &&
        entry.owner === owner &&
        entry.repo === repo &&
        isSameIssueOrPr(entry, rowIssueNumber || prNumber, prNumber) &&
        (entry.kind === "follow-up" || entry.kind === "implement" || entry.kind === "conflict") &&
        (entry.state === "queued" || entry.state === "leased")
    );
    if (competing) return defer("pi-abort-retry competing live work");
  } catch (err) {
    log(`pi-abort-retry inflight read failed row ${fresh.id}: ${errorMessage(err)}`);
    return deferWithError("pi-abort-retry inflight lookup failed", err, nowMs);
  }
  const live = await checkLiveAbortEligibility({
    api,
    owner,
    repo,
    prNumber,
    headSha,
    rowIssueNumber,
    policy,
    nowMs,
    logger: log,
    rowId: fresh.id,
  });
  if (live.action !== "ok") return live;
  const { pr, workingIssue, liveHeadSha: liveHead, defaultBranch, pickupLabel, load } = live;
  const ciGate = await checkAbortRetryCiGate({
    store,
    api,
    owner,
    repo,
    prNumber,
    pr,
    workingIssue,
    liveHeadSha: liveHead,
    defaultBranch,
    ...(load ? { load } : {}),
    policy,
    nowMs,
    logger: log,
    rowId: fresh.id,
  });
  if (ciGate.action !== "proceed") return ciGate;
  return {
    action: "proceed",
    workingIssue,
    liveHeadSha: liveHead,
    pr,
    defaultBranch,
    pickupLabel,
  };
}
