/**
 * Per-repository limits for fresh issue implementations (jumi#1542).
 *
 * `max_open_prs` / `max_new_issues_per_day` in `.jumi.yml` and the deployment
 * ceilings `MAX_OPEN_PRS_PER_REPO` / `MAX_NEW_ISSUES_PER_DAY` cap new
 * implementations per repository. Existing pull-request work (reviews,
 * follow-ups, conflicts and closer work) is never limited.
 */

import { extractWorkingIssueNumber, pullRequestClosesIssue, pullRequestWorkingOnIssue } from "./gitea_issues.ts";
import type { Pull } from "./ports.ts";
import type { RepoSettingsLoad } from "./repo_settings.ts";
import { parseNonNegativeIntValue } from "./util/env.ts";
import { loginEquals } from "./util/login.ts";

const MAX_OPEN_PRS_PER_REPO_ENV = "MAX_OPEN_PRS_PER_REPO";
const MAX_NEW_ISSUES_PER_DAY_ENV = "MAX_NEW_ISSUES_PER_DAY";
export const ISSUE_WORK_OPEN_PR_LIMIT_NAME = MAX_OPEN_PRS_PER_REPO_ENV;
export const ISSUE_WORK_NEW_ISSUE_LIMIT_NAME = MAX_NEW_ISSUES_PER_DAY_ENV;
export const ISSUE_WORK_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Open-PR holds have no known release time; this due time wakes a fresh admission check without a forge timer. */
export const ISSUE_WORK_OPEN_PR_FALLBACK_MS = ISSUE_WORK_WINDOW_MS;
const REPO_SETTINGS_FILE_PATH = ".jumi.yml";

export interface IssueWorkLimitConfig {
  maxOpenPrsPerRepo?: number | null;
  maxNewIssuesPerDay?: number | null;
}

export interface IssueWorkLimits {
  maxOpenPrs: number | null;
  maxNewIssuesPerDay: number | null;
}

function normalizeLimit(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function combineCeiling(deployment: number | null, file: number | null): number | null {
  if (deployment == null) return file;
  if (file == null) return deployment;
  return Math.min(deployment, file);
}

/** The deployment value is a ceiling; a lower repository value applies, and unset on both means no limit. */
export function effectiveIssueWorkLimits(deployment: IssueWorkLimitConfig, load: RepoSettingsLoad): IssueWorkLimits {
  const depOpen = normalizeLimit(deployment.maxOpenPrsPerRepo);
  const depNew = normalizeLimit(deployment.maxNewIssuesPerDay);
  const fileOpen = load.state === "valid" ? normalizeLimit(load.maxOpenPrs) : null;
  const fileNew = load.state === "valid" ? normalizeLimit(load.maxNewIssuesPerDay) : null;
  return {
    maxOpenPrs: combineCeiling(depOpen, fileOpen),
    maxNewIssuesPerDay: combineCeiling(depNew, fileNew),
  };
}

export function resolveIssueWorkDeploymentLimits(
  config: IssueWorkLimitConfig,
  env: Record<string, string | undefined> = process.env
): IssueWorkLimitConfig {
  const configOpen = normalizeLimit(config.maxOpenPrsPerRepo);
  const configNew = normalizeLimit(config.maxNewIssuesPerDay);
  let envOpen: number | null = null;
  let envNew: number | null = null;
  try {
    const rawOpen = env[MAX_OPEN_PRS_PER_REPO_ENV];
    if (rawOpen !== undefined && rawOpen.trim() !== "")
      envOpen = parseNonNegativeIntValue(MAX_OPEN_PRS_PER_REPO_ENV, rawOpen);
  } catch {
    envOpen = null;
  }
  try {
    const rawNew = env[MAX_NEW_ISSUES_PER_DAY_ENV];
    if (rawNew !== undefined && rawNew.trim() !== "")
      envNew = parseNonNegativeIntValue(MAX_NEW_ISSUES_PER_DAY_ENV, rawNew);
  } catch {
    envNew = null;
  }
  return {
    maxOpenPrsPerRepo: configOpen ?? envOpen,
    maxNewIssuesPerDay: configNew ?? envNew,
  };
}

export class IssueWorkReadError extends Error {
  readonly causeError: unknown;
  constructor(message: string, causeError?: unknown) {
    super(message);
    this.name = "IssueWorkReadError";
    this.causeError = causeError;
  }
}

export function isIssueWorkReadError(err: unknown): err is IssueWorkReadError {
  return err instanceof IssueWorkReadError || (err as { name?: unknown } | null)?.name === "IssueWorkReadError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function incomplete(detail: string): IssueWorkReadError {
  return new IssueWorkReadError(`open pull request count is incomplete: ${detail}`);
}

/**
 * Read every open pull request from the forge. GitHub's complete `listPulls`
 * throws on a partial page instead of returning a truncated list; `listOpenPulls`
 * is the fallback for fakes and Gitea (which has no `listPulls`).
 */
export async function readCompleteOpenPulls(
  api: { listOpenPulls?: (owner: string, repo: string) => Promise<Pull[]>; listPulls?: unknown },
  owner: string,
  repo: string
): Promise<unknown[]> {
  const listPulls = api.listPulls as
    | ((o: string, r: string, opts?: { state?: string }) => Promise<unknown>)
    | undefined;
  const readComplete = async (label: string): Promise<unknown[]> => {
    if (typeof listPulls !== "function") throw incomplete(`${label} reader is unavailable`);
    const pulls = await listPulls.call(api, owner, repo, { state: "open" });
    if (!Array.isArray(pulls)) throw incomplete("complete pull list is not a list");
    return pulls;
  };
  if (typeof api.listOpenPulls !== "function") return readComplete("complete pull list");
  const pulls = await api.listOpenPulls(owner, repo);
  if (!Array.isArray(pulls)) throw incomplete("open pull list is not a list");
  if (pulls.length > 0) return pulls;
  // An empty primary read may come from a fake whose complete reader is the
  // only one wired; a non-empty primary list is authoritative and unchanged.
  if (typeof listPulls === "function") return readComplete("complete pull list");
  return pulls;
}

export interface OpenPullSummaryInput {
  botUsername: string;
  issueNumber: number | null;
  branchPrefix?: string;
}

export interface OpenPullSummary {
  openJumiPullCount: number;
  existingIssueWork: boolean;
  openJumiPullIssues?: number[];
}

/** Count open PRs opened by Jumi's account (drafts included) and detect an open Jumi PR already on this issue. */
export function summarizeOpenPulls(pulls: readonly unknown[], input: OpenPullSummaryInput): OpenPullSummary {
  let openJumiPullCount = 0;
  let existingIssueWork = false;
  const openJumiPullIssues = new Set<number>();
  for (const raw of pulls) {
    if (!isRecord(raw)) throw incomplete("open PR entry is not an object");
    if (typeof raw.state !== "string") throw incomplete("open PR entry missing state");
    if (raw.state === "closed") continue;
    if (raw.state !== "open") throw incomplete(`open PR entry has unknown state ${raw.state}`);
    if (raw.merged === true) continue;
    const user = isRecord(raw.user) ? raw.user : undefined;
    if (typeof user?.login !== "string" || !user.login.trim()) throw incomplete("open PR entry missing user.login");
    if (!loginEquals(user.login, input.botUsername)) continue;
    openJumiPullCount++;
    const title = typeof raw.title === "string" ? raw.title : "";
    const body = typeof raw.body === "string" || raw.body === null || raw.body === undefined ? raw.body : "";
    const head = isRecord(raw.head) && typeof raw.head.ref === "string" ? { ref: raw.head.ref } : undefined;
    const pr = { title, body, state: "open" as const, ...(head ? { head } : {}) };
    if (title) {
      const workingIssue = input.branchPrefix
        ? extractWorkingIssueNumber({ title, body, ...(head ? { head } : {}) }, input.branchPrefix)
        : extractWorkingIssueNumber({ title, body, ...(head ? { head } : {}) });
      if (workingIssue !== undefined) openJumiPullIssues.add(workingIssue);
      if (input.issueNumber != null && input.issueNumber > 0 && !existingIssueWork) {
        if (
          pullRequestClosesIssue(pr, input.issueNumber) ||
          pullRequestWorkingOnIssue(pr, input.issueNumber, input.branchPrefix)
        ) {
          existingIssueWork = true;
        }
      }
    }
  }
  return {
    openJumiPullCount,
    existingIssueWork,
    openJumiPullIssues: [...openJumiPullIssues],
  };
}

export interface PushPayloadLike {
  ref?: unknown;
  before?: unknown;
  after?: unknown;
  repository?: { full_name?: unknown; default_branch?: unknown } | null;
  commits?: unknown;
  head_commit?: unknown;
}

function isZeroRef(value: string | undefined): boolean {
  return !value || /^0+$/.test(value);
}

/** Whether a push targets the repository default branch and has not deleted it. */
export function isDefaultBranchPush(payload: PushPayloadLike): { owner: string; repo: string } | undefined {
  if (typeof payload.ref !== "string" || typeof payload.repository?.full_name !== "string") return undefined;
  const defaultBranch = typeof payload.repository.default_branch === "string" ? payload.repository.default_branch : "";
  if (!defaultBranch || payload.ref !== `refs/heads/${defaultBranch}`) return undefined;
  if (typeof payload.after === "string" && isZeroRef(payload.after)) return undefined;
  const [owner, repo] = payload.repository.full_name.split("/");
  if (!owner || !repo) return undefined;
  return { owner, repo };
}

function commitTouchesSettings(commit: unknown): boolean | "unknown" {
  if (!isRecord(commit)) return "unknown";
  let sawList = false;
  for (const field of ["added", "modified", "removed"] as const) {
    const list = commit[field];
    if (!Array.isArray(list)) continue;
    sawList = true;
    if (list.some((path) => path === REPO_SETTINGS_FILE_PATH)) return true;
  }
  return sawList ? false : "unknown";
}

/** Explicit commit file lists prove a `.jumi.yml` change yes or no; undefined when the payload carries no file lists. */
function pushCommitListsChangeRepoSettings(payload: PushPayloadLike): boolean | undefined {
  let inspected = false;
  let sawList = false;
  const commits = Array.isArray(payload.commits) ? payload.commits : [];
  for (const commit of [...commits, payload.head_commit]) {
    if (commit === undefined) continue;
    inspected = true;
    const verdict = commitTouchesSettings(commit);
    if (verdict === true) return true;
    if (verdict === false) sawList = true;
  }
  if (!inspected) return undefined;
  return sawList ? false : undefined;
}

/**
 * Whether a default-branch push changed `.jumi.yml`. Uses push commit file
 * lists when present, otherwise compares the settings file at `before` and
 * `after` when a file reader is available.
 */
export async function pushChangesRepoSettings(
  payload: PushPayloadLike,
  readFileAtRef?: (
    owner: string,
    repo: string,
    path: string,
    ref: string
  ) => Promise<{ found: boolean; content?: string }>
): Promise<boolean> {
  const target = isDefaultBranchPush(payload);
  if (!target) return false;
  const fromCommits = pushCommitListsChangeRepoSettings(payload);
  if (fromCommits !== undefined) return fromCommits;
  if (!readFileAtRef) return false;
  const before = typeof payload.before === "string" && !isZeroRef(payload.before) ? payload.before : undefined;
  const after = typeof payload.after === "string" && !isZeroRef(payload.after) ? payload.after : undefined;
  if (before === after) return false;
  const read = async (ref: string | undefined) => {
    if (!ref) return { found: false, content: undefined };
    try {
      return await readFileAtRef(target.owner, target.repo, REPO_SETTINGS_FILE_PATH, ref);
    } catch {
      return { found: false, content: undefined };
    }
  };
  const [oldFile, newFile] = await Promise.all([read(before), read(after)]);
  if (oldFile.found !== newFile.found) return true;
  if (!oldFile.found) return false;
  return (oldFile.content ?? "") !== (newFile.content ?? "");
}
