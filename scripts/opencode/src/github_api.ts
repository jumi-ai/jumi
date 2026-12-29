import { type AttachmentDownloadOptions, fetchAttachment } from "./attachment_download.ts";
import { readBoundedAttachmentBytes, readBoundedErrorText } from "./attachment_transfer.ts";
import { FORGE_CAPABILITIES, type ForgeCapabilities } from "./forge_capabilities.ts";
import { forgeRequestError, isForbiddenError, isNotFoundError } from "./forge_errors.ts";
import {
  GITHUB_API_URL,
  GITHUB_GIT_USERNAME,
  type GithubInstallationTokenInfo,
  type GithubTokenTarget,
} from "./github_auth.ts";
import { GithubConditionalStore } from "./github_conditional_store.ts";
import { type GithubComponent, githubRouteTemplate, recordGithubResponse } from "./github_metrics.ts";
import {
  attachGithubPrReadEvidence,
  GITHUB_PR_DETAIL_TIMEOUT_MS,
  githubPrReadRetryAfterMs,
  isGithubPrDetailGet,
  isTypedOrCodedTimeout,
} from "./github_pr_read.ts";
import {
  attachGithubRateLimitInfo,
  githubRateLimitInfoFromParts,
  isRateLimitBodyText,
  normalizeGithubRateLimitHeaders,
} from "./github_rate_limit.ts";
import type {
  ActionJob,
  BranchProtection,
  Check,
  CheckPayload,
  CheckState,
  CollaboratorPermission,
  Comment,
  CreatePullReviewComment,
  CreatePullReviewOptions,
  InlineComment,
  IssueTimelineEvent,
  LinkedIssue,
  Pull,
  PullCommit,
  PullFile,
  PullReview,
  Repo,
  Task,
} from "./ports.ts";
import {
  GITHUB_STATUS_DESCRIPTION_MAX_CHARS,
  omitOpenCodeStderr,
  truncateStatusDescription,
} from "./status_description.ts";
import { loginEqualsNonEmpty } from "./util/login.ts";

export type GithubAuth = {
  getInstallationToken(target?: GithubTokenTarget, signal?: AbortSignal): Promise<string>;
  refreshInstallationToken?(target?: GithubTokenTarget, signal?: AbortSignal): Promise<string>;
  getInstallationTokenInfo?(target?: GithubTokenTarget, signal?: AbortSignal): Promise<GithubInstallationTokenInfo>;
  refreshInstallationTokenInfo?(target?: GithubTokenTarget, signal?: AbortSignal): Promise<GithubInstallationTokenInfo>;
  rememberInstallation?(installationId: string, owner?: string, repo?: string): void;
};

export type GithubGitCredentials = {
  username: string;
  token: string;
  embedTokenInUrl: true;
  authorName: string;
  authorEmail: string;
  /** Installation token expiry (ms) when the auth source reports one. */
  expiresAt?: number;
};

export type GithubAPIOptions = {
  token?: string;
  auth?: GithubAuth;
  apiUrl?: string;
  component?: GithubComponent;
  /**
   * Bounded timeout in ms for the GET PR-detail request only (default
   * `GITHUB_PR_DETAIL_TIMEOUT_MS`); invalid values fall back to the
   * default. Other endpoints keep their previous unbounded fetch.
   */
  prDetailTimeoutMs?: number;
};

type GithubUser = { login?: string; type?: string };

type GithubRepo = {
  name: string;
  full_name: string;
  html_url: string;
  clone_url: string;
  default_branch: string;
  owner?: GithubUser;
  private?: boolean;
  visibility?: string;
  allow_auto_merge?: boolean;
  allow_merge_commit?: boolean;
  allow_squash_merge?: boolean;
  allow_rebase_merge?: boolean;
};

type GithubIssue = {
  id?: number;
  number: number;
  title: string;
  body?: string | null;
  state: "open" | "closed";
  html_url: string;
  repository_url?: string;
  user?: GithubUser;
  assignee?: GithubUser;
  assignees?: GithubUser[] | null;
  updated_at: string;
  created_at?: string;
  pull_request?: unknown;
  labels?: Array<{ name?: string } | string> | null;
  repository?: {
    full_name?: string;
    name?: string;
    owner?: GithubUser | string;
  };
};

type GithubPR = {
  number: number;
  title: string;
  body?: string | null;
  state: "open" | "closed";
  html_url: string;
  user?: GithubUser;
  node_id?: string;
  auto_merge?: { merge_method?: string; enabled_by?: { login?: string; type?: string } | null } | null;
  head: {
    ref: string;
    sha: string;
    repo?: { full_name: string; clone_url?: string } | null;
  };
  base: { ref: string; sha: string };
  merged?: boolean;
  merged_at?: string | null;
  draft?: boolean;
  mergeable?: boolean | null;
  mergeable_state?: string | null;
  assignee?: GithubUser;
  assignees?: GithubUser[] | null;
  labels?: Array<{ name?: string } | string> | null;
  created_at: string;
  updated_at: string;
};

type GithubComment = {
  id: number;
  body?: string | null;
  user?: GithubUser;
  created_at?: string;
  updated_at?: string;
};

type GithubReviewComment = GithubComment & {
  path?: string;
  commit_id?: string;
  line?: number | null;
  original_line?: number | null;
  position?: number | null;
  pull_request_review_id?: number;
  html_url?: string;
  pull_request_url?: string;
};

type GithubReview = {
  id: number;
  body?: string | null;
  user?: GithubUser;
  state?: string;
  commit_id?: string;
  submitted_at?: string;
  html_url?: string;
};

type GithubFile = {
  filename: string;
  /** Rename source path when the forge reports one; adapters keep only a nonblank string. */
  previous_filename?: string;
  status?: string;
  additions?: number;
  deletions?: number;
  changes?: number;
  patch?: string;
};

type GithubStatus = {
  id?: number;
  context?: string;
  state?: CheckState;
  description?: string;
  target_url?: string;
  created_at?: string;
  updated_at?: string;
  url?: string;
};

type GithubJob = {
  id: number;
  name: string;
  status?: string;
  conclusion?: string;
  head_sha?: string;
  html_url?: string;
  run_id?: number;
};

type GithubCheckRun = {
  id: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
  html_url?: string;
  details_url?: string;
  started_at?: string;
  completed_at?: string;
  output?: { title?: string | null; summary?: string | null };
};

type GithubWorkflowRun = {
  id: number;
  head_branch?: string;
  head_sha?: string;
};

type ReviewThreadNode = {
  id?: string;
  isResolved?: boolean;
  resolvedBy?: { login?: string } | null;
  comments?: { nodes?: { databaseId?: number }[] };
};

type ReviewThreadConn = { nodes?: ReviewThreadNode[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string } };

type GraphqlError = { message?: string };

const PAGE_SIZE = 50;
const JOB_PAGE_SIZE = 100;
const MAX_PAGES = 40;
// `listPulls` completeness reads (first-PR recovery absence proof) must not
// reuse the shared 40-page list cap: they page at 100 rows until a short
// page ends the history, however many pulls the repository has accumulated.
const PULL_HISTORY_PAGE_SIZE = 100;
/** PRs per `closingIssuesReferences` batch request (one GraphQL alias each). */
const CLOSING_BATCH_SIZE = 50;
const LOG_MAX_BYTES = 1_048_576;

/** Issue numbers from a `closingIssuesReferences` node list, deduped in order. */
function closingIssueNumbers(nodes: Array<{ number?: unknown }> | undefined): number[] | undefined {
  if (!Array.isArray(nodes)) return undefined;
  const seen = new Set<number>();
  const result: number[] = [];
  for (const node of nodes) {
    const value = typeof node?.number === "number" ? node.number : Number(node?.number);
    if (!Number.isFinite(value) || value <= 0 || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function actor(user: GithubUser | null | undefined): { login: string } {
  return { login: user?.login ?? "" };
}

function isActionsDisabledError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (/rate limit/i.test(err.message)) return false;
  return /→ (403|404)\b/.test(err.message);
}

/** Normalize a timeline scheduler identity, keeping an explicit forge `type` when present. */
function timelineIdentity(value: unknown): IssueTimelineEvent["user"] {
  if (!value || typeof value !== "object") return undefined;
  const record = value as { login?: unknown; type?: unknown };
  const login = typeof record.login === "string" ? record.login : undefined;
  const rawType = typeof record.type === "string" ? record.type.trim() : "";
  if (login === undefined && !rawType) return value as IssueTimelineEvent["user"];
  if (rawType) return { ...(login !== undefined ? { login } : {}), type: record.type as string };
  return login !== undefined ? { login } : undefined;
}

/** Normalize a timeline `actor` (object or bare login string), keeping an explicit forge `type`. */
function timelineActor(value: unknown): IssueTimelineEvent["actor"] {
  if (typeof value === "string") return value;
  return timelineIdentity(value) as IssueTimelineEvent["actor"];
}

function incompleteListError(label: string, seen: number, totalCount: number | undefined): Error {
  const total = typeof totalCount === "number" ? String(totalCount) : "unknown";
  return new Error(`${label} list is incomplete: fetched ${seen} of ${total}`);
}

// A short page ends the list. A full page at the cap, or a total_count past the rows fetched, does not.
function finishForgePage(
  label: string,
  seen: number,
  totalCount: number | undefined,
  full: boolean,
  atCap: boolean
): "done" | "next" {
  const proven = typeof totalCount === "number" && seen >= totalCount;
  if (proven || !full) {
    if (typeof totalCount === "number" && seen < totalCount) throw incompleteListError(label, seen, totalCount);
    return "done";
  }
  if (atCap) throw incompleteListError(label, seen, totalCount);
  return "next";
}

function ownerRepoFromUrl(url: string | undefined): { owner: string; repo: string } | undefined {
  if (typeof url !== "string") return undefined;
  const repos = url.match(/\/repos\/([^/?#]+)\/([^/?#]+)/);
  if (repos?.[1] && repos[2]) return { owner: repos[1], repo: repos[2] };
  const html = url.match(/\/([^/?#]+)\/([^/?#]+)\/(?:issues|pull)\//);
  if (html?.[1] && html[2]) return { owner: html[1], repo: html[2] };
  return undefined;
}

function ownerRepoOf(issue: GithubIssue, fallbackOwner: string, fallbackRepo: string): { owner: string; repo: string } {
  const meta = issue.repository;
  if (meta && typeof meta.full_name === "string") {
    const [owner, repo] = meta.full_name.split("/");
    if (owner && repo) return { owner, repo };
  }
  const name = meta && typeof meta.name === "string" ? meta.name : undefined;
  const ownerField = meta?.owner;
  const ownerLogin =
    typeof ownerField === "string"
      ? ownerField
      : ownerField && typeof ownerField === "object" && typeof ownerField.login === "string"
        ? ownerField.login
        : undefined;
  if (ownerLogin && name) return { owner: ownerLogin, repo: name };
  return (
    ownerRepoFromUrl(issue.repository_url) ??
    ownerRepoFromUrl(issue.html_url) ?? { owner: fallbackOwner, repo: fallbackRepo }
  );
}

function toRepo(repo: GithubRepo): Repo {
  return {
    name: repo.name,
    full_name: repo.full_name,
    html_url: repo.html_url,
    clone_url: repo.clone_url,
    default_branch: repo.default_branch,
    owner: actor(repo.owner),
    ...(typeof repo.private === "boolean" ? { private: repo.private } : {}),
    ...(typeof repo.visibility === "string" && repo.visibility ? { visibility: repo.visibility } : {}),
    ...(repo.allow_auto_merge !== undefined ? { allowAutoMerge: repo.allow_auto_merge } : {}),
    ...(repo.allow_merge_commit !== undefined ? { allowMergeCommit: repo.allow_merge_commit } : {}),
    ...(repo.allow_squash_merge !== undefined ? { allowSquashMerge: repo.allow_squash_merge } : {}),
    ...(repo.allow_rebase_merge !== undefined ? { allowRebaseMerge: repo.allow_rebase_merge } : {}),
  };
}

export function toTask(issue: GithubIssue): Task {
  return {
    trackerRef: String(issue.number),
    number: issue.number,
    title: issue.title,
    body: issue.body ?? null,
    state: issue.state,
    html_url: issue.html_url,
    user: actor(issue.user),
    assignee: issue.assignee ? actor(issue.assignee) : (issue.assignee ?? null),
    assignees: issue.assignees == null ? issue.assignees : issue.assignees.map(actor),
    updated_at: issue.updated_at,
    created_at: issue.created_at ?? issue.updated_at,
    pull_request: issue.pull_request,
    is_pull: issue.pull_request != null,
    labels: issue.labels,
  };
}

export function toLinkedIssue(issue: GithubIssue, fallbackOwner: string, fallbackRepo: string): LinkedIssue {
  const { owner, repo } = ownerRepoOf(issue, fallbackOwner, fallbackRepo);
  return {
    owner,
    repo,
    number: issue.number,
    title: issue.title,
    state: issue.state,
    html_url: issue.html_url,
    body: issue.body ?? null,
    assignee: issue.assignee ? actor(issue.assignee) : (issue.assignee ?? null),
    assignees: issue.assignees == null ? issue.assignees : issue.assignees.map(actor),
    updated_at: issue.updated_at,
    pull_request: issue.pull_request,
    is_pull: issue.pull_request != null,
  };
}

function toPull(pr: GithubPR): Pull {
  return {
    forgeRef: String(pr.number),
    number: pr.number,
    title: pr.title,
    body: pr.body ?? "",
    state: pr.state,
    html_url: pr.html_url,
    user: actor(pr.user),
    head: {
      ref: pr.head.ref,
      sha: pr.head.sha,
      repo: pr.head.repo ? { full_name: pr.head.repo.full_name, clone_url: pr.head.repo.clone_url } : null,
    },
    base: { ref: pr.base.ref, sha: pr.base.sha },
    merged: pr.merged === true || Boolean(pr.merged_at),
    draft: pr.draft,
    mergeable: pr.mergeable,
    ...(typeof pr.mergeable_state === "string" && pr.mergeable_state ? { mergeableState: pr.mergeable_state } : {}),
    assignee: pr.assignee ? actor(pr.assignee) : (pr.assignee ?? null),
    assignees: pr.assignees == null ? pr.assignees : pr.assignees.map(actor),
    labels: pr.labels,
    created_at: pr.created_at,
    updated_at: pr.updated_at,
    ...(typeof pr.node_id === "string" && pr.node_id ? { nodeId: pr.node_id } : {}),
    ...(pr.auto_merge != null ? { autoMergeEnabled: true } : {}),
    ...(typeof pr.auto_merge?.enabled_by?.login === "string" && pr.auto_merge.enabled_by.login.trim()
      ? {
          autoMergeEnabledBy: {
            login: pr.auto_merge.enabled_by.login.trim(),
            ...(typeof pr.auto_merge.enabled_by.type === "string" && pr.auto_merge.enabled_by.type.trim()
              ? { type: pr.auto_merge.enabled_by.type.trim() }
              : {}),
          },
        }
      : {}),
  };
}

function toComment(comment: GithubComment): Comment {
  return {
    id: comment.id,
    body: comment.body ?? "",
    user: actor(comment.user),
    created_at: comment.created_at ?? "",
    updated_at: comment.updated_at ?? "",
  };
}

function fileStatus(status: string | undefined): PullFile["status"] {
  if (status === "removed") return "deleted";
  if (
    status === "added" ||
    status === "modified" ||
    status === "changed" ||
    status === "deleted" ||
    status === "renamed"
  ) {
    return status;
  }
  return "modified";
}

export function toPullFile(file: GithubFile): PullFile {
  const previous =
    typeof file.previous_filename === "string" && file.previous_filename.trim() !== ""
      ? file.previous_filename
      : undefined;
  return {
    filename: file.filename,
    ...(previous !== undefined ? { previous_filename: previous } : {}),
    status: fileStatus(file.status),
    additions: file.additions ?? 0,
    deletions: file.deletions ?? 0,
    changes: file.changes ?? 0,
    patch: file.patch,
  };
}

function toCommitPerson(value: unknown): { name?: string; email?: string; login?: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const person = value as { name?: unknown; email?: unknown; login?: unknown };
  const name = typeof person.name === "string" ? person.name : undefined;
  const email = typeof person.email === "string" ? person.email : undefined;
  const login = typeof person.login === "string" ? person.login : undefined;
  if (!name && !email && !login) return undefined;
  return { ...(name ? { name } : {}), ...(email ? { email } : {}), ...(login ? { login } : {}) };
}

function toGithubPullCommit(value: unknown): PullCommit {
  if (!value || typeof value !== "object") return {};
  const commit = value as {
    sha?: unknown;
    created?: unknown;
    commit?: { author?: unknown; committer?: unknown };
    author?: unknown;
    committer?: unknown;
  };
  const sha = typeof commit.sha === "string" ? commit.sha : undefined;
  const author = toCommitPerson(commit.author) ?? toCommitPerson(commit.commit?.author);
  const committer = toCommitPerson(commit.committer) ?? toCommitPerson(commit.commit?.committer);
  const created = githubPullCommitDate(commit);
  return {
    ...(sha ? { sha } : {}),
    ...(author ? { author } : {}),
    ...(committer ? { committer } : {}),
    ...(created ? { created } : {}),
  };
}

function githubPullCommitDate(commit: {
  created?: unknown;
  commit?: { author?: unknown; committer?: unknown };
}): string | undefined {
  const candidates: unknown[] = [commit.created];
  const nested = commit.commit as { author?: unknown; committer?: unknown } | undefined;
  for (const person of [nested?.author, nested?.committer]) {
    if (person && typeof person === "object") {
      candidates.push((person as { date?: unknown }).date);
    }
  }
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate && !Number.isNaN(Date.parse(candidate))) return candidate;
  }
  return undefined;
}

export function checkRunState(status?: string, conclusion?: string | null): CheckState {
  const runStatus = (status ?? "").trim().toLowerCase();
  if (runStatus !== "completed") return "pending";
  const state = (conclusion ?? "").trim().toLowerCase();
  // A completed run without its conclusion is not evidence of success.
  if (!state) return "pending";
  switch (state) {
    case "failure":
    case "timed_out":
    case "startup_failure":
      return "failure";
    case "action_required":
      return "pending";
    default:
      return "success";
  }
}

function toCheck(status: GithubStatus): Check {
  return {
    id: status.id,
    context: status.context,
    state: status.state,
    status: status.state,
    description: status.description,
    target_url: status.target_url,
    created_at: status.created_at,
    updated_at: status.updated_at,
    url: status.url,
  };
}

export function toCheckFromCheckRun(run: GithubCheckRun): Check {
  const state = checkRunState(run.status, run.conclusion);
  return {
    id: run.id,
    context: run.name,
    state,
    status: state,
    description: run.output?.title ?? run.output?.summary ?? run.conclusion ?? "",
    target_url: run.html_url ?? run.details_url,
    created_at: run.started_at,
    updated_at: run.completed_at ?? run.started_at,
    url: run.html_url,
    jobId: run.id,
  };
}

function toCheckFromActionJob(job: GithubJob): Check {
  const state = checkRunState(job.status, job.conclusion);
  return {
    id: job.id,
    context: job.name,
    state,
    status: state,
    description: job.conclusion ?? job.status ?? "",
    target_url: job.html_url,
    jobId: job.id,
  };
}

function toCheckPayload(status: GithubStatus | CheckPayload): CheckPayload {
  return {
    state: status.state as CheckState,
    context: status.context,
    description: status.description,
    target_url: status.target_url,
  };
}

export function toGiteaReviewState(state: string | undefined): string | undefined {
  switch (state?.toUpperCase()) {
    case "CHANGES_REQUESTED":
      return "REQUEST_CHANGES";
    case "COMMENTED":
      return "COMMENT";
    default:
      return state;
  }
}

export function toPullReview(review: GithubReview): PullReview {
  const state = toGiteaReviewState(review.state);
  return {
    id: review.id,
    body: review.body,
    user: review.user ? actor(review.user) : undefined,
    state,
    dismissed: review.state?.toUpperCase() === "DISMISSED",
    commit_id: review.commit_id,
    submitted_at: review.submitted_at,
  };
}

export function toInlineComment(comment: GithubReviewComment, resolved = false, resolver?: string): InlineComment {
  return {
    ...toComment(comment),
    path: comment.path,
    commit_id: comment.commit_id,
    new_position: comment.line ?? comment.original_line ?? comment.position ?? undefined,
    pull_request_review_id: comment.pull_request_review_id,
    html_url: comment.html_url,
    resolved,
    ...(resolved && resolver ? { resolver: { login: resolver } } : {}),
  };
}

function toActionJob(job: GithubJob, headBranch?: string): ActionJob {
  return {
    id: job.id,
    name: job.name,
    status: job.status,
    conclusion: job.conclusion,
    head_sha: job.head_sha,
    head_branch: headBranch,
    html_url: job.html_url,
    run_id: job.run_id,
  };
}

export function toGithubReviewEvent(event: string | undefined): string | undefined {
  if (event === "APPROVED") return "APPROVE";
  return event;
}

function toGithubReviewComments(comments: CreatePullReviewComment[] | undefined): unknown[] | undefined {
  if (!comments) return undefined;
  return comments.map((comment) => {
    const line = comment.new_position ?? comment.old_position;
    return {
      path: comment.path,
      body: comment.body,
      ...(line != null
        ? { line, ...(comment.new_position == null && comment.old_position != null ? { side: "LEFT" } : {}) }
        : {}),
    };
  });
}

function decodeTail(buf: Uint8Array, maxBytes: number): string {
  const slice = buf.byteLength > maxBytes ? buf.subarray(buf.byteLength - maxBytes) : buf;
  return new TextDecoder().decode(slice);
}

function repoTargetFromPath(path: string): GithubTokenTarget | undefined {
  const match = path.match(/^\/repos\/([^/?#]+)\/([^/?#]+)/);
  if (!match?.[1] || !match[2]) return undefined;
  return { owner: decodeURIComponent(match[1]), repo: decodeURIComponent(match[2]) };
}

function tokenTargetFromGraphql(variables?: Record<string, unknown>): GithubTokenTarget | undefined {
  const owner = typeof variables?.owner === "string" ? variables.owner : undefined;
  const repo =
    typeof variables?.name === "string"
      ? variables.name
      : typeof variables?.repo === "string"
        ? variables.repo
        : undefined;
  if (!owner || !repo) return undefined;
  return { owner, repo };
}

function pullNumberFromUrl(url: string | undefined): number | undefined {
  if (!url) return undefined;
  const match = url.match(/\/pulls\/(\d+)(?:\?|$)/);
  if (!match) return undefined;
  const n = Number.parseInt(match[1], 10);
  return Number.isFinite(n) ? n : undefined;
}

function needsSelfReviewGuard(event: string | undefined): boolean {
  const mapped = toGithubReviewEvent(event);
  return mapped === "APPROVE" || mapped === "REQUEST_CHANGES";
}

export class GithubAPI {
  readonly capabilities: ForgeCapabilities = FORGE_CAPABILITIES.github;
  private readonly staticToken: string | undefined;
  private readonly auth: GithubAuth | undefined;
  private readonly base: string;
  private readonly component: GithubComponent;
  private readonly prDetailTimeoutMs: number;
  private readonly conditionalStore = new GithubConditionalStore();
  private viewerLogin: string | undefined;
  private viewerDatabaseId: number | undefined;

  constructor(opts: GithubAPIOptions) {
    const token = opts.token?.trim();
    if (!opts.auth && !token) throw new Error("Missing GitHub token");
    this.staticToken = token;
    this.auth = opts.auth;
    this.base = (opts.apiUrl ?? GITHUB_API_URL).replace(/\/+$/, "");
    this.component = opts.component ?? "unknown";
    this.prDetailTimeoutMs =
      opts.prDetailTimeoutMs !== undefined && Number.isFinite(opts.prDetailTimeoutMs) && opts.prDetailTimeoutMs > 0
        ? opts.prDetailTimeoutMs
        : GITHUB_PR_DETAIL_TIMEOUT_MS;
  }

  private async fetchGithub(
    pathOrUrl: string,
    url: string,
    init: RequestInit,
    target?: GithubTokenTarget
  ): Promise<Response> {
    const res = await fetch(url, init);
    const owner = target?.owner?.trim().toLowerCase();
    recordGithubResponse({
      component: this.component,
      route: githubRouteTemplate(pathOrUrl),
      method: init.method ?? "GET",
      status: res.status,
      headers: res.headers,
      installation: owner || "unknown",
    });
    return res;
  }

  rememberInstallation(installationId: string, owner?: string, repo?: string): void {
    this.auth?.rememberInstallation?.(installationId, owner, repo);
  }

  async gitAccessToken(opts?: { refresh?: boolean; signal?: AbortSignal } & GithubTokenTarget): Promise<string> {
    if (this.auth) {
      const target: GithubTokenTarget = {
        ...(opts?.owner ? { owner: opts.owner } : {}),
        ...(opts?.repo ? { repo: opts.repo } : {}),
        ...(opts?.installationId ? { installationId: opts.installationId } : {}),
      };
      const signal = opts?.signal;
      if (opts?.refresh && this.auth.refreshInstallationToken) {
        return signal ? this.auth.refreshInstallationToken(target, signal) : this.auth.refreshInstallationToken(target);
      }
      return signal ? this.auth.getInstallationToken(target, signal) : this.auth.getInstallationToken(target);
    }
    return this.staticToken as string;
  }

  private async accessToken(target?: GithubTokenTarget, signal?: AbortSignal): Promise<string> {
    return this.gitAccessToken(signal ? { ...(target ?? {}), signal } : target);
  }

  private headerRecord(token: string): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "jumi",
    };
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    target?: GithubTokenTarget,
    signal?: AbortSignal
  ): Promise<T> {
    return (await this.requestFull<T>(method, path, body, target, signal)).body;
  }

  private async requestFull<T>(
    method: string,
    path: string,
    body?: unknown,
    target?: GithubTokenTarget,
    signal?: AbortSignal,
    conditional = false
  ): Promise<{ body: T; headers: Headers }> {
    const url = `${this.base}${path}`;
    const resolvedTarget = target ?? repoTargetFromPath(path);
    const token = await this.accessToken(resolvedTarget, signal);
    const remembered = conditional ? this.conditionalStore.lookup(url, token) : undefined;
    const headers = this.headerRecord(token);
    if (remembered) headers["If-None-Match"] = remembered.etag;
    let res: Response;
    try {
      res = await this.fetchGithub(
        path,
        url,
        {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          // The PR-detail GET carries the bounded timeout signal; a caller may
          // pass its own signal instead (bounded issue lookups). A stall then
          // surfaces from this request (fetch and body read alike) as a
          // timeout/abort error the caller recognises. Other endpoints carry
          // no signal unless the caller supplies one.
          ...(signal
            ? { signal }
            : isGithubPrDetailGet(method, path)
              ? { signal: AbortSignal.timeout(this.prDetailTimeoutMs) }
              : {}),
        },
        resolvedTarget
      );
    } catch (err) {
      // Only a typed/coded transport timeout from this request carries
      // retryable evidence; token failures (above, outside this try) and
      // aborts keep their current handling with no attachment.
      if (isTypedOrCodedTimeout(err)) attachGithubPrReadEvidence(err, { method, timeout: true });
      throw err;
    }
    // Only a 304 answer to an If-None-Match we actually sent replays the
    // remembered body; a 304 to an unconditional request stays an error below.
    if (conditional && res.status === 304 && remembered) {
      return { body: remembered.body as T, headers: res.headers };
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const info = githubRateLimitInfoFromParts({
        status: res.status,
        headers: normalizeGithubRateLimitHeaders(res.headers),
        body: text,
      });
      const err = forgeRequestError({
        service: "GitHub API",
        method,
        url,
        status: res.status,
        body: text,
        secrets: [token, this.staticToken],
      });
      const retryAfterMs = githubPrReadRetryAfterMs(res.headers);
      throw attachGithubPrReadEvidence(attachGithubRateLimitInfo(err, info), {
        method,
        status: res.status,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    }
    if (res.status === 204) return { body: undefined as T, headers: res.headers };
    try {
      const parsed = (await res.json()) as T;
      if (conditional && res.status === 200) {
        const etag = res.headers.get("etag")?.trim();
        if (etag) this.conditionalStore.remember(url, token, etag, parsed);
        else this.conditionalStore.forget(url, token);
      }
      return { body: parsed, headers: res.headers };
    } catch (err) {
      // A typed/coded timeout while reading the response body (the
      // PR-detail timeout signal firing during `res.json()` surfaces
      // `TimeoutError` here too) is still a timeout from this request,
      // so it carries the same attached evidence as a fetch timeout
      // above. Other body errors keep their current handling.
      if (isTypedOrCodedTimeout(err)) attachGithubPrReadEvidence(err, { method, timeout: true });
      throw err;
    }
  }

  private async requestText(path: string, maxBytes = LOG_MAX_BYTES): Promise<string> {
    const url = `${this.base}${path}`;
    const target = repoTargetFromPath(path);
    const token = await this.accessToken(target);
    const res = await this.fetchGithub(
      path,
      url,
      {
        method: "GET",
        headers: this.headerRecord(token),
        redirect: "manual",
      },
      target
    );
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("Location");
      if (!location) {
        throw forgeRequestError({
          service: "GitHub API",
          method: "GET",
          url,
          status: res.status,
          body: "missing Location",
          secrets: [token, this.staticToken],
        });
      }
      // The signed Location is a storage download, not a second GitHub REST
      // response, so fetch it directly without counting it against the route.
      const signed = await fetch(new URL(location, url).toString(), { method: "GET" });
      if (!signed.ok) {
        const text = await signed.text().catch(() => "");
        const signedInfo = githubRateLimitInfoFromParts({
          status: signed.status,
          headers: normalizeGithubRateLimitHeaders(signed.headers),
          body: text,
        });
        const signedErr = forgeRequestError({
          service: "GitHub API",
          method: "GET",
          url,
          status: signed.status,
          body: text,
          secrets: [token, this.staticToken, location.includes("=") ? location : undefined],
        });
        throw attachGithubRateLimitInfo(signedErr, signedInfo);
      }
      return decodeTail(new Uint8Array(await signed.arrayBuffer()), maxBytes);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const info = githubRateLimitInfoFromParts({
        status: res.status,
        headers: normalizeGithubRateLimitHeaders(res.headers),
        body: text,
      });
      const err = forgeRequestError({
        service: "GitHub API",
        method: "GET",
        url,
        status: res.status,
        body: text,
        secrets: [token, this.staticToken],
      });
      throw attachGithubRateLimitInfo(err, info);
    }
    return decodeTail(new Uint8Array(await res.arrayBuffer()), maxBytes);
  }

  private get<T>(path: string, target?: GithubTokenTarget, signal?: AbortSignal) {
    return this.request<T>("GET", path, undefined, target, signal);
  }
  private async conditionalGet<T>(path: string, target?: GithubTokenTarget, signal?: AbortSignal): Promise<T> {
    const result = await this.requestFull<T>("GET", path, undefined, target, signal, true);
    return result.body;
  }
  private post<T>(path: string, body: unknown, target?: GithubTokenTarget) {
    return this.request<T>("POST", path, body, target);
  }
  private patch<T>(path: string, body: unknown, target?: GithubTokenTarget) {
    return this.request<T>("PATCH", path, body, target);
  }
  private put<T>(path: string, body: unknown, target?: GithubTokenTarget) {
    return this.request<T>("PUT", path, body, target);
  }
  private del<T>(path: string, target?: GithubTokenTarget) {
    return this.request<T>("DELETE", path, undefined, target);
  }

  private repoPath(owner: string, repo: string): string {
    return `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  }

  private async getPages<T>(path: string): Promise<T[]> {
    const results: T[] = [];
    let page = 1;
    while (page <= MAX_PAGES) {
      const sep = path.includes("?") ? "&" : "?";
      const batch = await this.get<T[]>(`${path}${sep}per_page=${PAGE_SIZE}&page=${page}`);
      results.push(...batch);
      if (batch.length !== PAGE_SIZE) break;
      page += 1;
    }
    return results;
  }

  private async graphql<T>(query: string, variables?: Record<string, unknown>, target?: GithubTokenTarget): Promise<T> {
    const payload = await this.post<{ data?: T; errors?: GraphqlError[] }>(
      "/graphql",
      {
        query,
        ...(variables ? { variables } : {}),
      },
      target ?? tokenTargetFromGraphql(variables)
    );
    if (payload.errors?.length) {
      const message = payload.errors[0]?.message ?? "error";
      const err = new Error(`GitHub GraphQL → ${message}`);
      if (isRateLimitBodyText(message)) {
        attachGithubRateLimitInfo(err, { status: 429, isRateLimit: true });
      }
      throw err;
    }
    if (payload.data == null) throw new Error("GitHub GraphQL → empty data");
    return payload.data;
  }

  private async loadViewer(target?: GithubTokenTarget): Promise<{ login?: string; databaseId?: number }> {
    if (this.viewerLogin && this.viewerDatabaseId != null) {
      return { login: this.viewerLogin, databaseId: this.viewerDatabaseId };
    }
    const data = await this.graphql<{ viewer?: { login?: string; databaseId?: number } }>(
      "query { viewer { login databaseId } }",
      undefined,
      target
    );
    const login = data.viewer?.login;
    const databaseId = data.viewer?.databaseId;
    if (login) this.viewerLogin = login;
    if (typeof databaseId === "number") this.viewerDatabaseId = databaseId;
    return { login: this.viewerLogin, databaseId: this.viewerDatabaseId };
  }

  private async getViewerLogin(target?: GithubTokenTarget): Promise<string | undefined> {
    if (this.viewerLogin) return this.viewerLogin;
    return (await this.loadViewer(target)).login;
  }

  async gitIdentity(target?: GithubTokenTarget): Promise<{ name: string; email: string }> {
    const viewer = await this.loadViewer(target);
    if (!viewer.login || viewer.databaseId == null) throw new Error("GitHub viewer identity is missing");
    return {
      name: viewer.login,
      email: `${viewer.databaseId}+${viewer.login}@users.noreply.github.com`,
    };
  }

  /** True when Git credentials come from a refreshable installation auth source. */
  usesInstallationTokenAuth(): boolean {
    return this.auth !== undefined;
  }

  async resolveGitCredentials(target?: GithubTokenTarget, signal?: AbortSignal): Promise<GithubGitCredentials> {
    let token: string;
    let expiresAt: number | undefined;
    const refreshInfo = this.auth?.refreshInstallationTokenInfo;
    if (refreshInfo) {
      const info = signal
        ? await refreshInfo.call(this.auth, target, signal)
        : await refreshInfo.call(this.auth, target);
      token = info.token;
      expiresAt = info.expiresAt;
    } else {
      token = await this.gitAccessToken({
        refresh: true,
        ...(target ?? {}),
        ...(signal ? { signal } : {}),
      });
    }
    const identity = await this.gitIdentity(target);
    return {
      username: GITHUB_GIT_USERNAME,
      token,
      embedTokenInUrl: true,
      authorName: identity.name,
      authorEmail: identity.email,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
  }

  async getRepo(owner: string, repo: string): Promise<Repo> {
    return toRepo(await this.conditionalGet<GithubRepo>(`/repos/${this.repoPath(owner, repo)}`));
  }

  /**
   * Raw file read for the repository settings file (`.jumi.yml`), which the
   * parent reads from the default branch (scheduling) or a head SHA
   * (review). Missing paths resolve `{found:false}`; directories and
   * non-file entries count as missing. Other failures throw.
   */
  async getRepoFile(
    owner: string,
    repo: string,
    path: string,
    ref: string
  ): Promise<{ found: boolean; content?: string }> {
    const encodedPath = path
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    try {
      const body = await this.conditionalGet<unknown>(
        `/repos/${this.repoPath(owner, repo)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`
      );
      if (Array.isArray(body) || !body || typeof body !== "object") return { found: false };
      const entry = body as { type?: unknown; content?: unknown; encoding?: unknown };
      if (entry.type !== undefined && entry.type !== "file") return { found: false };
      if (typeof entry.content !== "string") return { found: false };
      const encoding = typeof entry.encoding === "string" ? entry.encoding.toLowerCase() : "base64";
      const text =
        encoding === "base64" ? Buffer.from(entry.content, "base64").toString("utf8") : String(entry.content);
      return { found: true, content: text };
    } catch (err) {
      if (isNotFoundError(err)) return { found: false };
      throw err;
    }
  }

  async getCollaboratorPermission(owner: string, repo: string, username: string): Promise<CollaboratorPermission> {
    const info = await this.get<{ permission: string; role_name?: string }>(
      `/repos/${this.repoPath(owner, repo)}/collaborators/${encodeURIComponent(username)}/permission`
    );
    return { permission: info.permission, role_name: info.role_name };
  }

  /** Head commit SHA of a branch (`commit.sha`). Throws on 404 or a missing SHA. */
  async getBranchHeadSha(owner: string, repo: string, branch: string): Promise<string> {
    const raw = await this.get<{ commit?: { sha?: unknown } }>(
      `/repos/${this.repoPath(owner, repo)}/branches/${encodeURIComponent(branch)}`
    );
    const sha = raw?.commit?.sha;
    if (typeof sha !== "string" || !sha.trim())
      throw new Error(`branch ${owner}/${repo}@${branch} has no head commit sha`);
    return sha.trim();
  }

  /**
   * Live target ancestry for GitHub strict refresh (issue #1226): compare
   * the live target tip against the exact reviewed head
   * (`live-target-SHA...head-SHA`). `behind_by > 0` means behind and zero
   * means current. An unreadable compare throws so callers fail closed
   * through the durable obligation instead of guessing from merge-state.
   */
  async compareCommits(
    owner: string,
    repo: string,
    basehead: string
  ): Promise<{ totalCommits?: number; behindBy?: number; aheadBy?: number }> {
    const encoded = basehead.includes("...")
      ? basehead
          .split("...")
          .map((part) => encodeURIComponent(part))
          .join("...")
      : encodeURIComponent(basehead);
    const body = await this.get<{
      total_commits?: unknown;
      totalCommits?: unknown;
      behind_by?: unknown;
      behindBy?: unknown;
      ahead_by?: unknown;
      aheadBy?: unknown;
    }>(`/repos/${this.repoPath(owner, repo)}/compare/${encoded}`);
    const raw =
      typeof body?.total_commits === "number"
        ? body.total_commits
        : typeof body?.totalCommits === "number"
          ? body.totalCommits
          : undefined;
    const behind =
      typeof body?.behind_by === "number"
        ? body.behind_by
        : typeof body?.behindBy === "number"
          ? body.behindBy
          : undefined;
    const ahead =
      typeof body?.ahead_by === "number" ? body.ahead_by : typeof body?.aheadBy === "number" ? body.aheadBy : undefined;
    const out: { totalCommits?: number; behindBy?: number; aheadBy?: number } = {};
    if (typeof raw === "number") out.totalCommits = raw;
    if (typeof behind === "number") out.behindBy = behind;
    if (typeof ahead === "number") out.aheadBy = ahead;
    return out;
  }

  /**
   * Required status checks the App can read for the fail-closed auto-merge
   * gate. Reads classic protection first; classic 404s on ruleset-managed
   * branches (and 403s when the App lacks the Administration permission
   * those branches require), so fall back to the active branch rules
   * (`GET /repos/{owner}/{repo}/rules/branches/{branch}`) and collect the
   * `required_status_checks` contexts there. Readable rules without a
   * required-checks rule report `enableStatusCheck: false`. Throws when
   * neither source is readable, which the caller treats as "gate not
   * established".
   */
  async getBranch(owner: string, repo: string, branch: string): Promise<BranchProtection> {
    try {
      const policy = await this.get<{
        strict?: unknown;
        contexts?: string[];
        checks?: Array<{ context?: string }>;
      }>(
        `/repos/${this.repoPath(owner, repo)}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`
      );
      const requiredContexts = [
        ...(Array.isArray(policy.contexts) ? policy.contexts : []),
        ...(Array.isArray(policy.checks) ? policy.checks : [])
          .map((check) => check.context)
          .filter((context): context is string => typeof context === "string" && context.length > 0),
      ];
      return {
        protected: true,
        enableStatusCheck: true,
        requiredContexts,
        strict: policy.strict === true,
      };
    } catch (err) {
      if (!isNotFoundError(err) && !isForbiddenError(err)) throw err;
      return this.getBranchFromRules(owner, repo, branch, err);
    }
  }

  private async getBranchFromRules(
    owner: string,
    repo: string,
    branch: string,
    classicError: unknown
  ): Promise<BranchProtection> {
    let rules: unknown;
    try {
      rules = await this.get(`/repos/${this.repoPath(owner, repo)}/rules/branches/${encodeURIComponent(branch)}`);
    } catch {
      throw classicError;
    }
    if (!Array.isArray(rules)) throw classicError;
    const requiredContexts: string[] = [];
    let strict = false;
    for (const rule of rules) {
      if (!rule || typeof rule !== "object") continue;
      const typed = rule as {
        type?: unknown;
        parameters?: {
          required_status_checks?: Array<{ context?: unknown }>;
          strict_required_status_checks_policy?: unknown;
        };
      };
      if (typed.type !== "required_status_checks") continue;
      const checks = typed.parameters?.required_status_checks;
      if (!Array.isArray(checks)) continue;
      for (const check of checks) {
        if (check && typeof check.context === "string" && check.context.length > 0) {
          requiredContexts.push(check.context);
        }
      }
      // `GET /rules/branches/{branch}` returns only active rules (including
      // inherited levels), so a strict rule here is the effective GitHub rule
      // for the branch. Strict takes effect only with at least one check.
      if (typed.parameters?.strict_required_status_checks_policy === true && checks.length > 0) {
        strict = true;
      }
    }
    // Readable rules without a required-checks rule mean the branch genuinely
    // requires nothing: fail closed with `enableStatusCheck: false` (the "does
    // not require" note) rather than the "could not be read" note.
    return {
      protected: true,
      enableStatusCheck: requiredContexts.length > 0,
      requiredContexts,
      strict,
    };
  }

  /**
   * Forge-native auto-merge via GraphQL `enablePullRequestAutoMerge`.
   * Resolves when enabled (or already enabled); throws when the repository
   * disallows auto-merge, no rule holds the merge back, or the call fails.
   */
  async scheduleAutoMerge(owner: string, repo: string, index: number, opts?: { mergeMethod?: string }): Promise<void> {
    const pr = await this.getPR(owner, repo, index);
    const nodeId = (pr as Pull).nodeId;
    if (!nodeId) throw new Error("GitHub pull request is missing node id");
    const method = (opts?.mergeMethod ?? "MERGE").toUpperCase();
    if (method !== "MERGE" && method !== "SQUASH" && method !== "REBASE") {
      throw new Error(`Unsupported GitHub merge method: ${opts?.mergeMethod}`);
    }
    try {
      await this.graphql<{ enablePullRequestAutoMerge?: { pullRequest?: { id?: string } } }>(
        `mutation ($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod) {
          enablePullRequestAutoMerge(input: {pullRequestId: $pullRequestId, mergeMethod: $mergeMethod}) {
            pullRequest { id }
          }
        }`,
        { pullRequestId: nodeId, mergeMethod: method },
        { owner, repo }
      );
    } catch (err) {
      // Public workflow convention checks `message.includes("already enabled")`:
      // GitHub reports an existing schedule with the schedule first
      // ("Auto-merge already enabled") as well as already-first wordings, so
      // match both orders instead of only `already … auto-merge`.
      if (err instanceof Error && /(already.*auto-?merge|auto-?merge.*already|already enabled)/i.test(err.message))
        return;
      throw err;
    }
  }

  /**
   * Cancel a scheduled auto-merge via `disablePullRequestAutoMerge`. Resolves
   * `true` when the mutation disabled a schedule and `false` when the pull
   * had no schedule (the steady state after a push dropped it). Throws when
   * the pull cannot be read or the mutation is refused; the caller treats
   * cancel as best-effort.
   */
  async cancelAutoMerge(owner: string, repo: string, index: number): Promise<boolean> {
    const pr = await this.getPR(owner, repo, index);
    const nodeId = (pr as Pull).nodeId;
    if (!nodeId) throw new Error("GitHub pull request is missing node id");
    try {
      await this.graphql<{ disablePullRequestAutoMerge?: { pullRequest?: { id?: string } } }>(
        `mutation ($pullRequestId: ID!) {
          disablePullRequestAutoMerge(input: {pullRequestId: $pullRequestId}) {
            pullRequest { id }
          }
        }`,
        { pullRequestId: nodeId },
        { owner, repo }
      );
      return true;
    } catch (err) {
      // Disabling a schedule that is already gone is the steady state after
      // a push dropped it: resolve `false` instead of failing the job.
      if (
        err instanceof Error &&
        /(not enabled|no .*auto-?merge|already (disabled|cancelled)|could not find.*auto-?merge)/i.test(err.message)
      )
        return false;
      throw err;
    }
  }

  async getAppPermissions(slug: string): Promise<Record<string, string> | undefined> {
    const app = await this.get<{ permissions?: Record<string, string> }>(`/apps/${encodeURIComponent(slug)}`);
    return app.permissions;
  }

  async getPR(owner: string, repo: string, index: number): Promise<Pull> {
    return toPull(await this.get<GithubPR>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}`));
  }

  async listOpenPulls(owner: string, repo: string): Promise<Pull[]> {
    // Complete open list: `getPages` silently truncates at 2,000 rows, which
    // would make a cap count wrong instead of failing closed. Keep the 50-row
    // page size and follow the same short-page/link end rule as listPulls.
    const results: GithubPR[] = [];
    for (let page = 1; ; page += 1) {
      const { body: batch, headers } = await this.requestFull<GithubPR[]>(
        "GET",
        `/repos/${this.repoPath(owner, repo)}/pulls?state=open&per_page=${PAGE_SIZE}&page=${page}`
      );
      if (!Array.isArray(batch)) throw new Error("GitHub API listOpenPulls → incomplete: page is not a list");
      results.push(...batch);
      if (batch.length < PAGE_SIZE && !/\brel="next"/i.test(headers.get("link") ?? "")) break;
    }
    return results.map(toPull);
  }

  /**
   * Complete pull history in one state, fully paged (jumi#1395). Pages at
   * `per_page=100` until a short page without reusing the shared list page
   * cap: an exactly-full final page is followed by one more page, which
   * comes back short (empty at the exact end), so repositories past any
   * fixed page count still resolve completely instead of wedging on an
   * incomplete error. A non-list page throws incomplete and a thrown read
   * (including a rate limit, which the caller waits on) propagates
   * untouched, so callers never treat a partial history as proof of
   * absence.
   */
  async listPulls(owner: string, repo: string, opts?: { state?: "open" | "closed" | "all" }): Promise<Pull[]> {
    const state = opts?.state ?? "all";
    if (state !== "open" && state !== "closed" && state !== "all") {
      throw new Error(`GitHub API listPulls → invalid state ${String(state)}`);
    }
    const results: GithubPR[] = [];
    for (let page = 1; ; page += 1) {
      const { body: batch, headers } = await this.requestFull<GithubPR[]>(
        "GET",
        `/repos/${this.repoPath(owner, repo)}/pulls?state=${state}&per_page=${PULL_HISTORY_PAGE_SIZE}&page=${page}`
      );
      if (!Array.isArray(batch)) throw new Error("GitHub API listPulls → incomplete: page is not a list");
      results.push(...batch);
      // A short page with a `rel="next"` Link header is partial, never the end.
      if (batch.length < PULL_HISTORY_PAGE_SIZE && !/\brel="next"/i.test(headers.get("link") ?? "")) break;
    }
    return results.map(toPull);
  }

  /**
   * Forge-authoritative closing list for the review context: GitHub's
   * `closingIssuesReferences` for the pull. Numbers only; callers fall back
   * to the shared parser when this throws.
   */
  async listClosingIssues(owner: string, repo: string, index: number): Promise<number[]> {
    const data = await this.graphql<{
      repository?: { pullRequest?: { closingIssuesReferences?: { nodes?: Array<{ number?: unknown }> } } };
    }>(
      `query ($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            closingIssuesReferences(first: 100) {
              nodes { number }
            }
          }
        }
      }`,
      { owner, name: repo, number: index },
      { owner, repo }
    );
    return closingIssueNumbers(data.repository?.pullRequest?.closingIssuesReferences?.nodes) ?? [];
  }

  /**
   * Batched `closingIssuesReferences` for many PRs: one GraphQL request
   * per `CLOSING_BATCH_SIZE` PRs, one alias per PR. A PR the forge does
   * not answer (missing pull request, absent node list) gets no entry, so
   * fail-closed callers can tell "answered, closes nothing" from unknown.
   */
  async listClosingIssuesForPulls(
    owner: string,
    repo: string,
    numbers: readonly number[]
  ): Promise<Map<number, readonly number[]>> {
    const wanted = [...new Set(numbers.filter((n) => Number.isInteger(n) && n > 0))];
    const result = new Map<number, readonly number[]>();
    for (let start = 0; start < wanted.length; start += CLOSING_BATCH_SIZE) {
      const chunk = wanted.slice(start, start + CLOSING_BATCH_SIZE);
      const variables: Record<string, unknown> = { owner, name: repo };
      const fields = chunk
        .map((number, i) => {
          variables[`n${i}`] = number;
          return `p${i}: pullRequest(number: $n${i}) { closingIssuesReferences(first: 100) { nodes { number } } }`;
        })
        .join("\n");
      const declarations = chunk.map((_, i) => `$n${i}: Int!`).join(", ");
      const data = await this.graphql<{
        repository?: Record<string, { closingIssuesReferences?: { nodes?: Array<{ number?: unknown }> } } | null>;
      }>(
        `query ($owner: String!, $name: String!, ${declarations}) {
          repository(owner: $owner, name: $name) {
            ${fields}
          }
        }`,
        variables,
        { owner, repo }
      );
      chunk.forEach((number, i) => {
        const issues = closingIssueNumbers(data.repository?.[`p${i}`]?.closingIssuesReferences?.nodes);
        if (issues !== undefined) result.set(number, issues);
      });
    }
    return result;
  }

  async createPullRequest(
    owner: string,
    repo: string,
    pull: { title: string; body: string; head: string; base: string }
  ): Promise<Pull> {
    return toPull(await this.post<GithubPR>(`/repos/${this.repoPath(owner, repo)}/pulls`, pull));
  }

  async closePullRequest(owner: string, repo: string, index: number): Promise<Pull> {
    return toPull(
      await this.patch<GithubPR>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}`, { state: "closed" })
    );
  }

  async reopenPullRequest(owner: string, repo: string, index: number): Promise<Pull> {
    return toPull(await this.patch<GithubPR>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}`, { state: "open" }));
  }

  async updatePullRequestBody(owner: string, repo: string, index: number, body: string): Promise<Pull> {
    return toPull(await this.patch<GithubPR>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}`, { body }));
  }

  async updatePullRequestTitle(owner: string, repo: string, index: number, title: string): Promise<Pull> {
    return toPull(await this.patch<GithubPR>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}`, { title }));
  }

  /**
   * Best-effort delete of a git ref (checkpoint hidden refs). GitHub takes
   * the ref without the `refs/` prefix (`DELETE
   * /repos/{owner}/{repo}/git/refs/{ref}`). A missing ref (404/422) is not an
   * error so close/merge cleanup stays idempotent.
   */
  async deleteGitRef(owner: string, repo: string, ref: string): Promise<void> {
    const short = ref.startsWith("refs/") ? ref.slice("refs/".length) : ref;
    if (!short) return;
    try {
      await this.del<unknown>(`/repos/${this.repoPath(owner, repo)}/git/refs/${short}`);
    } catch (err) {
      if (isNotFoundError(err)) return;
      if (err instanceof Error && /→ 422\b/.test(err.message)) return;
      throw err;
    }
  }

  async getIssue(owner: string, repo: string, index: number, signal?: AbortSignal): Promise<Task> {
    return toTask(
      await this.get<GithubIssue>(`/repos/${this.repoPath(owner, repo)}/issues/${index}`, undefined, signal)
    );
  }

  /**
   * GitHub has no issue-asset list API: attachments only appear as
   * `user-attachments` URLs in the issue/PR body. The parent extracts those
   * URLs from the body (see `attachments.ts`) instead of listing here, and
   * these empty listings never grant a listed-asset decision.
   */
  async listIssueAttachments(): Promise<never[]> {
    return [];
  }

  async listIssueCommentAttachments(): Promise<never[]> {
    return [];
  }

  /**
   * Parent-side anonymous download of a `user-attachments` URL.
   *
   * GitHub has no attachment listing (its listing methods return empty), so
   * no listed-asset decision can ever authorize a download. The downloader
   * never sends Authorization, never mints or looks up an installation
   * token, and keeps the configured static token scrubbed from errors. Any
   * `listed` option is ignored.
   */
  async downloadAttachmentBytes(
    url: string,
    maxBytes?: number,
    _options?: AttachmentDownloadOptions
  ): Promise<Uint8Array> {
    const res = await fetchAttachment(url, {
      headers: { Accept: "application/octet-stream", "User-Agent": "jumi" },
      fetch: (hopUrl, init) => this.fetchGithub(hopUrl, hopUrl, init),
    });
    if (!res.ok) {
      const text = await readBoundedErrorText(res).catch(() => "");
      const attachmentInfo = githubRateLimitInfoFromParts({
        status: res.status,
        headers: normalizeGithubRateLimitHeaders(res.headers),
        body: text,
      });
      const attachmentErr = forgeRequestError({
        service: "GitHub attachment",
        method: "GET",
        url,
        status: res.status,
        body: text,
        secrets: [this.staticToken],
      });
      throw attachGithubRateLimitInfo(attachmentErr, attachmentInfo);
    }
    return readBoundedAttachmentBytes(res, maxBytes);
  }

  async addIssueLabel(owner: string, repo: string, index: number, label: string): Promise<unknown> {
    return this.post(`/repos/${this.repoPath(owner, repo)}/issues/${index}/labels`, { labels: [label] });
  }

  /**
   * Label history for one issue or pull number. Uses the issue events API
   * (`labeled` / `unlabeled` with `label` and `actor`); entries pass through
   * as `IssueTimelineEvent`. The scheduler identity keeps an explicit `type`
   * when the forge reports one (`actor.type`); a missing or blank `type`
   * stays missing so preserve gates fail closed.
   */
  async listIssueTimeline(owner: string, repo: string, index: number): Promise<IssueTimelineEvent[]> {
    const events = await this.getPages<Record<string, unknown>>(
      `/repos/${this.repoPath(owner, repo)}/issues/${index}/events`
    );
    return events.map((entry) => ({
      type: typeof entry["event"] === "string" ? (entry["event"] as string) : undefined,
      event: typeof entry["event"] === "string" ? (entry["event"] as string) : undefined,
      label: (entry["label"] as IssueTimelineEvent["label"]) ?? undefined,
      user: timelineIdentity(entry["actor"]),
      actor: timelineActor(entry["actor"]),
    }));
  }

  async addIssueAssignees(owner: string, repo: string, index: number, assignees: string[]): Promise<unknown> {
    return this.post(`/repos/${this.repoPath(owner, repo)}/issues/${index}/assignees`, { assignees });
  }

  async listIssueDependencies(owner: string, repo: string, index: number): Promise<LinkedIssue[]> {
    // A 403 or 404 leaves the dependency result unknown: surface it so the
    // first-run gate, close/reopen wakes and board kicks fail closed instead
    // of reading an empty graph. A successful empty page still allows pickup.
    const issues = await this.getPages<GithubIssue>(
      `/repos/${this.repoPath(owner, repo)}/issues/${index}/dependencies/blocked_by`
    );
    return issues.map((issue) => toLinkedIssue(issue, owner, repo));
  }

  async listIssueBlocks(owner: string, repo: string, index: number): Promise<LinkedIssue[]> {
    // Same unknown treatment as `listIssueDependencies`: a missing or
    // forbidden reverse lookup must fail the wake instead of waking nothing.
    const issues = await this.getPages<GithubIssue>(
      `/repos/${this.repoPath(owner, repo)}/issues/${index}/dependencies/blocking`
    );
    return issues.map((issue) => toLinkedIssue(issue, owner, repo));
  }

  async listRepoIssues(
    owner: string,
    repo: string,
    opts?: { state?: "open" | "closed" | "all"; type?: "issues" | "pulls"; assignedBy?: string }
  ): Promise<LinkedIssue[]> {
    const params = new URLSearchParams();
    if (opts?.state) params.set("state", opts.state);
    if (opts?.assignedBy) params.set("assignee", opts.assignedBy);
    params.set("per_page", String(PAGE_SIZE));
    const matched: GithubIssue[] = [];
    let page = 1;
    while (page <= MAX_PAGES && matched.length < PAGE_SIZE) {
      params.set("page", String(page));
      const issues = await this.get<GithubIssue[]>(`/repos/${this.repoPath(owner, repo)}/issues?${params.toString()}`);
      for (const issue of issues) {
        const isPull = issue.pull_request != null;
        if (opts?.type === "issues" && isPull) continue;
        if (opts?.type === "pulls" && !isPull) continue;
        matched.push(issue);
        if (matched.length >= PAGE_SIZE) break;
      }
      if (issues.length !== PAGE_SIZE) break;
      page += 1;
    }
    return matched.map((issue) => toLinkedIssue(issue, owner, repo));
  }

  async createIssueDependency(
    owner: string,
    repo: string,
    index: number,
    dependency: { owner: string; repo: string; number: number }
  ): Promise<void> {
    const target = await this.get<GithubIssue>(
      `/repos/${this.repoPath(dependency.owner, dependency.repo)}/issues/${dependency.number}`
    );
    if (typeof target.id !== "number") {
      throw new Error("GitHub issue is missing global id");
    }
    await this.post(`/repos/${this.repoPath(owner, repo)}/issues/${index}/dependencies/blocked_by`, {
      issue_id: target.id,
    });
  }

  async getPRFiles(owner: string, repo: string, index: number): Promise<PullFile[]> {
    const files = await this.getPages<GithubFile>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}/files`);
    return files.map(toPullFile);
  }

  async listPullCommits(owner: string, repo: string, index: number): Promise<PullCommit[]> {
    const commits = await this.getPages<unknown>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}/commits`);
    return commits.map(toGithubPullCommit);
  }

  async createIssueComment(owner: string, repo: string, index: number, body: string): Promise<Comment> {
    return toComment(
      await this.post<GithubComment>(`/repos/${this.repoPath(owner, repo)}/issues/${index}/comments`, { body })
    );
  }

  async findStickyIssueComment(
    owner: string,
    repo: string,
    index: number,
    botUsername: string,
    marker: string
  ): Promise<{ id: number; body?: string } | undefined> {
    const path = `/repos/${this.repoPath(owner, repo)}/issues/${index}/comments`;
    let page = 1;
    while (page <= MAX_PAGES) {
      const batch = await this.get<GithubComment[]>(`${path}?per_page=${PAGE_SIZE}&page=${page}`);
      for (const comment of batch) {
        if (
          loginEqualsNonEmpty(comment.user?.login, botUsername) &&
          typeof comment.body === "string" &&
          comment.body.includes(marker)
        ) {
          return { id: comment.id, body: comment.body ?? "" };
        }
      }
      if (batch.length !== PAGE_SIZE) break;
      page += 1;
    }
    return undefined;
  }

  async updateIssueComment(owner: string, repo: string, commentId: number, body: string): Promise<Comment> {
    return toComment(
      await this.patch<GithubComment>(`/repos/${this.repoPath(owner, repo)}/issues/comments/${commentId}`, { body })
    );
  }

  async listIssueComments(owner: string, repo: string, index: number): Promise<Comment[]> {
    const comments = await this.getPages<GithubComment>(
      `/repos/${this.repoPath(owner, repo)}/issues/${index}/comments`
    );
    return comments.map(toComment);
  }

  async listPullReviewComments(
    owner: string,
    repo: string,
    index: number,
    _preFetchedReviews?: PullReview[]
  ): Promise<InlineComment[]> {
    const comments = await this.getPages<GithubReviewComment>(
      `/repos/${this.repoPath(owner, repo)}/pulls/${index}/comments`
    );
    if (comments.length === 0) return [];
    // Resolved comment id → who resolved the thread ("" when GitHub does not say).
    const resolvedBy = new Map<number, string>();
    for (const thread of await this.listReviewThreads(owner, repo, index)) {
      if (thread.isResolved !== true) continue;
      for (const node of thread.comments?.nodes ?? []) {
        if (typeof node.databaseId === "number") resolvedBy.set(node.databaseId, thread.resolvedBy?.login ?? "");
      }
    }
    return comments.map((comment) => toInlineComment(comment, resolvedBy.has(comment.id), resolvedBy.get(comment.id)));
  }

  async listPullReviews(owner: string, repo: string, index: number): Promise<PullReview[]> {
    const reviews = await this.getPages<GithubReview>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}/reviews`);
    return reviews.map(toPullReview);
  }

  async createPullReview(
    owner: string,
    repo: string,
    index: number,
    review: CreatePullReviewOptions
  ): Promise<PullReview> {
    let event = toGithubReviewEvent(review.event);
    let body = review.body;
    if (needsSelfReviewGuard(event)) {
      const [pr, me] = await Promise.all([this.getPR(owner, repo, index), this.getViewerLogin({ owner, repo })]);
      if (!me || loginEqualsNonEmpty(pr.user?.login, me)) {
        event = "COMMENT";
      }
    }
    if (event === "COMMENT" || event === "REQUEST_CHANGES") {
      body = body ?? "";
    }
    return toPullReview(
      await this.post<GithubReview>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}/reviews`, {
        commit_id: review.commit_id,
        ...(body != null ? { body } : {}),
        ...(event != null ? { event } : {}),
        ...(review.comments?.length ? { comments: toGithubReviewComments(review.comments) } : {}),
      })
    );
  }

  async submitPullReview(
    owner: string,
    repo: string,
    index: number,
    reviewId: number,
    body?: string
  ): Promise<PullReview> {
    return toPullReview(
      await this.post<GithubReview>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}/reviews/${reviewId}/events`, {
        ...(body != null ? { body } : {}),
        event: "COMMENT",
      })
    );
  }

  async resolvePullComment(owner: string, repo: string, commentId: number): Promise<void> {
    const threadId = await this.reviewThreadId(owner, repo, commentId);
    await this.graphql(
      "mutation ($id: ID!) { resolveReviewThread(input: {threadId: $id}) { clientMutationId } }",
      {
        id: threadId,
      },
      { owner, repo }
    );
  }

  async unresolvePullComment(owner: string, repo: string, commentId: number): Promise<void> {
    const threadId = await this.reviewThreadId(owner, repo, commentId);
    await this.graphql(
      "mutation ($id: ID!) { unresolveReviewThread(input: {threadId: $id}) { clientMutationId } }",
      {
        id: threadId,
      },
      { owner, repo }
    );
  }

  async dismissPullReview(
    owner: string,
    repo: string,
    index: number,
    reviewId: number,
    opts?: { message?: string; priors?: boolean }
  ): Promise<PullReview> {
    return toPullReview(
      await this.put<GithubReview>(
        `/repos/${this.repoPath(owner, repo)}/pulls/${index}/reviews/${reviewId}/dismissals`,
        {
          message: opts?.message ?? "superseded",
        }
      )
    );
  }

  async createCommitStatus(owner: string, repo: string, sha: string, status: CheckPayload): Promise<CheckPayload> {
    const description =
      typeof status.description === "string"
        ? truncateStatusDescription(omitOpenCodeStderr(status.description), {
            maxChars: GITHUB_STATUS_DESCRIPTION_MAX_CHARS,
          })
        : status.description;
    return toCheckPayload(
      await this.post<GithubStatus>(`/repos/${this.repoPath(owner, repo)}/statuses/${encodeURIComponent(sha)}`, {
        ...status,
        description,
        // GitHub statuses have no "warning". Only skipped reviews (no parsed verdict) use it; posting
        // "success" would let a skip satisfy a required check, and "pending" can wedge the PR forever.
        state: status.state === "warning" ? "failure" : status.state,
      })
    );
  }

  async listCommitStatuses(owner: string, repo: string, sha: string): Promise<Check[]> {
    const statuses = await this.getPages<GithubStatus>(
      `/repos/${this.repoPath(owner, repo)}/commits/${encodeURIComponent(sha)}/statuses`
    );
    return statuses.map(toCheck);
  }

  async listCheckRuns(owner: string, repo: string, sha: string): Promise<Check[]> {
    try {
      return await this.listGithubCheckRuns(owner, repo, sha);
    } catch (err) {
      // Checks can be forbidden when Actions is the only CI signal. A 500, a rate limit, or a
      // truncated check-run page must not be replaced by a partial Actions list.
      if (!isActionsDisabledError(err)) throw err;
      return this.checkRunsFromActionJobs(owner, repo, sha);
    }
  }

  private async listGithubCheckRuns(owner: string, repo: string, sha: string): Promise<Check[]> {
    const results: Check[] = [];
    let page = 1;
    let seen = 0;
    let totalCount: number | undefined;
    while (page <= MAX_PAGES) {
      const body = await this.get<{ check_runs?: GithubCheckRun[]; total_count?: number }>(
        `/repos/${this.repoPath(owner, repo)}/commits/${encodeURIComponent(sha)}/check-runs?filter=latest&per_page=${PAGE_SIZE}&page=${page}`
      );
      if (typeof body?.total_count === "number") totalCount = body.total_count;
      const batch = Array.isArray(body?.check_runs) ? body.check_runs : [];
      results.push(...batch.map(toCheckFromCheckRun));
      seen += batch.length;
      const outcome = finishForgePage(
        "GitHub check runs",
        seen,
        totalCount,
        batch.length === PAGE_SIZE,
        page === MAX_PAGES
      );
      if (outcome === "done") return results;
      page += 1;
    }
    return results;
  }

  private async checkRunsFromActionJobs(owner: string, repo: string, sha: string): Promise<Check[]> {
    const runs = await this.workflowRuns(owner, repo, `head_sha=${encodeURIComponent(sha)}`, false);
    const checks: Check[] = [];
    for (const run of runs) {
      const batch = await this.jobsForRun(owner, repo, run.id);
      for (const job of batch) checks.push(toCheckFromActionJob(job));
    }
    return checks;
  }

  async listActionJobs(
    owner: string,
    repo: string,
    opts?: { status?: string; headSha?: string }
  ): Promise<ActionJob[]> {
    const parts: string[] = [];
    if (opts?.status) parts.push(`status=${encodeURIComponent(opts.status)}`);
    if (opts?.headSha) parts.push(`head_sha=${encodeURIComponent(opts.headSha)}`);
    const runs = await this.workflowRuns(owner, repo, parts.join("&"), true);
    const jobs: ActionJob[] = [];
    for (const run of runs) {
      const batch = await this.jobsForRun(owner, repo, run.id);
      for (const job of batch) {
        if (opts?.status && job.status !== opts.status && job.conclusion !== opts.status) continue;
        jobs.push(toActionJob(job, run.head_branch));
      }
    }
    return jobs;
  }

  private async workflowRuns(
    owner: string,
    repo: string,
    extra: string,
    emptyOnDisabled: boolean
  ): Promise<GithubWorkflowRun[]> {
    // Paginates like check runs (MAX_PAGES x PAGE_SIZE = 2,000 runs) with the same
    // completeness rules: total_count when present, otherwise a short page ends the list.
    const suffix = extra.replace(/^&+/, "");
    const runs: GithubWorkflowRun[] = [];
    let totalCount: number | undefined;
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const query = `per_page=${PAGE_SIZE}&page=${page}${suffix ? `&${suffix}` : ""}`;
      let body: { workflow_runs?: GithubWorkflowRun[]; total_count?: number };
      try {
        body = await this.get<{ workflow_runs?: GithubWorkflowRun[]; total_count?: number }>(
          `/repos/${this.repoPath(owner, repo)}/actions/runs?${query}`
        );
      } catch (err) {
        if (emptyOnDisabled && runs.length === 0 && isActionsDisabledError(err)) return [];
        throw err;
      }
      if (typeof body?.total_count === "number") totalCount = body.total_count;
      const batch = Array.isArray(body?.workflow_runs) ? body.workflow_runs : [];
      runs.push(...batch);
      const outcome = finishForgePage(
        "GitHub workflow runs",
        runs.length,
        totalCount,
        batch.length === PAGE_SIZE,
        page === MAX_PAGES
      );
      if (outcome === "done") break;
    }
    return runs;
  }

  private async jobsForRun(owner: string, repo: string, runId: number): Promise<GithubJob[]> {
    // Same page cap as check runs (MAX_PAGES x JOB_PAGE_SIZE = 4,000 jobs per run).
    const jobs: GithubJob[] = [];
    let totalCount: number | undefined;
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const body = await this.get<{ jobs?: GithubJob[]; total_count?: number }>(
        `/repos/${this.repoPath(owner, repo)}/actions/runs/${runId}/jobs?per_page=${JOB_PAGE_SIZE}&page=${page}`
      );
      if (typeof body?.total_count === "number") totalCount = body.total_count;
      const batch = Array.isArray(body?.jobs) ? body.jobs : [];
      jobs.push(...batch);
      const outcome = finishForgePage(
        "GitHub workflow jobs",
        jobs.length,
        totalCount,
        batch.length === JOB_PAGE_SIZE,
        page === MAX_PAGES
      );
      if (outcome === "done") break;
    }
    return jobs;
  }

  async getActionJobLogs(owner: string, repo: string, jobId: number): Promise<string> {
    return this.requestText(`/repos/${this.repoPath(owner, repo)}/actions/jobs/${jobId}/logs`);
  }

  async rerunActionJob(owner: string, repo: string, jobId: number): Promise<void> {
    await this.post(`/repos/${this.repoPath(owner, repo)}/actions/jobs/${jobId}/rerun`, {});
  }

  private async listReviewThreads(owner: string, repo: string, number: number): Promise<ReviewThreadNode[]> {
    const threads: ReviewThreadNode[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await this.graphql<{
        repository?: { pullRequest?: { reviewThreads?: ReviewThreadConn } };
      }>(
        `query ($owner: String!, $name: String!, $number: Int!, $after: String) {
          repository(owner: $owner, name: $name) {
            pullRequest(number: $number) {
              reviewThreads(first: 100, after: $after) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  id
                  isResolved
                  resolvedBy { login }
                  comments(first: 100) { nodes { databaseId } }
                }
              }
            }
          }
        }`,
        { owner, name: repo, number, after: cursor ?? null }
      );
      const conn = data.repository?.pullRequest?.reviewThreads;
      threads.push(...(conn?.nodes ?? []));
      if (!conn?.pageInfo?.hasNextPage || !conn.pageInfo.endCursor) break;
      cursor = conn.pageInfo.endCursor;
    }
    return threads;
  }

  private async reviewThreadId(owner: string, repo: string, commentId: number): Promise<string> {
    const comment = await this.get<GithubReviewComment>(
      `/repos/${this.repoPath(owner, repo)}/pulls/comments/${commentId}`
    );
    const number = pullNumberFromUrl(comment.pull_request_url);
    if (number == null) throw new Error(`GitHub pull comment ${commentId} is missing pull_request_url`);
    for (const thread of await this.listReviewThreads(owner, repo, number)) {
      if (thread.comments?.nodes?.some((node) => node.databaseId === commentId) && thread.id) {
        return thread.id;
      }
    }
    throw new Error(`GitHub review thread not found for comment ${commentId}`);
  }
}
