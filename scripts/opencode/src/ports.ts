import type { AttachmentDownloadOptions } from "./attachment_download.ts";

export type CheckState = "pending" | "success" | "error" | "failure" | "warning" | "skipped";

interface Actor {
  login: string;
}

export interface Repo {
  name: string;
  full_name: string;
  html_url: string;
  clone_url: string;
  default_branch: string;
  owner: Actor;
  /** Forge-reported visibility. Absent on older payloads; read fail-closed. */
  private?: boolean;
  /** Forge-reported visibility label (for example GitHub `public`/`private`/`internal`). */
  visibility?: string;
  /** Gitea: repository default merge style (`merge`, `rebase`, `rebase-merge`, `squash`, `fast-forward-only`). */
  defaultMergeStyle?: string;
  /** GitHub: repository allows auto-merge. */
  allowAutoMerge?: boolean;
  allowMergeCommit?: boolean;
  allowSquashMerge?: boolean;
  allowRebaseMerge?: boolean;
  /** Gitea: repository allows merge commits (style `merge`). GitHub maps differently. */
  allowMergeCommits?: boolean;
  /** Gitea: repository allows plain rebases (style `rebase`). */
  allowRebase?: boolean;
  /** Gitea: repository allows rebase-merges (style `rebase-merge`). */
  allowRebaseExplicit?: boolean;
  /** Gitea: repository allows fast-forward-only merges (style `fast-forward-only`). */
  allowFastForwardOnlyMerge?: boolean;
}

export interface Task {
  trackerRef?: string;
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  html_url: string;
  user: Actor;
  assignee?: Actor | null;
  assignees?: Actor[] | null;
  updated_at: string;
  created_at: string;
  pull_request?: unknown;
  is_pull?: boolean;
  labels?: Array<string | { name?: string }> | null;
}

/** Gitea issue dependency / blocks row, possibly in another repo. */
export interface LinkedIssue {
  owner: string;
  repo: string;
  number: number;
  title: string;
  state: "open" | "closed";
  html_url: string;
  body: string | null;
  assignee?: Actor | null;
  assignees?: Actor[] | null;
  updated_at: string;
  pull_request?: unknown;
  is_pull?: boolean;
}

interface PullHead {
  ref: string;
  sha: string;
  repo: { full_name: string; clone_url?: string } | null;
}

export interface Pull {
  forgeRef?: string;
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  html_url: string;
  user: Actor;
  head: PullHead;
  base: { ref: string; sha: string };
  merged: boolean;
  draft?: boolean;
  mergeable?: boolean | null;
  /**
   * GitHub `mergeable_state` lowercased (`behind` when the head is out of
   * date under strict checks, `clean`/`blocked`/`dirty`/`unstable`/etc.).
   * Absent on forges without an equivalent and while GitHub computes it.
   * Callers treat absent/`unknown` as unknown, never as permission.
   */
  mergeableState?: string;
  assignee?: Actor | null;
  assignees?: Actor[] | null;
  labels?: Array<string | { name?: string }> | null;
  created_at: string;
  updated_at: string;
  /** GitHub node id (GraphQL `pullRequestId` for auto-merge). Absent on Gitea. */
  nodeId?: string;
  /** True when the forge reports a pending auto-merge request. Absent when the forge exposes none. */
  autoMergeEnabled?: boolean;
  /**
   * GitHub `auto_merge.enabled_by`: who armed the pending request.
   * Present only when the forge reports a schedule with enabler detail
   * (GitHub REST `auto_merge.enabled_by`). Absent otherwise.
   */
  autoMergeEnabledBy?: { login: string; type?: string };
}

/** Branch protection as a write-level caller can read it (no admin branch-protection endpoints). */
export interface BranchProtection {
  protected?: boolean;
  enableStatusCheck?: boolean;
  requiredContexts?: string[];
  userCanMerge?: boolean;
  /**
   * GitHub "require branches to be up to date" for the branch. `true` when
   * classic protection (`strict`) or an active ruleset
   * (`strict_required_status_checks_policy` with at least one check)
   * requires it, `false` when the policy is readable and does not, and
   * `undefined` when the policy is unreadable or the forge exposes none
   * (Gitea, older fakes). Callers treat `undefined` as unknown and never as
   * permission to update.
   */
  strict?: boolean;
}

export interface PullFile {
  filename: string;
  /**
   * Previous path for renames, preserved verbatim from a nonblank string
   * `previous_filename` and absent otherwise. Both forges report the
   * destination in `filename` and, when available, the source in
   * `previous_filename` with `status: "renamed"`.
   */
  previous_filename?: string;
  status: "added" | "modified" | "changed" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

interface PullCommitIdentity {
  name?: string;
  email?: string;
  login?: string;
}

export interface PullCommit {
  sha?: string;
  author?: PullCommitIdentity;
  committer?: PullCommitIdentity;
  /** Latest commit date when the forge exposes it (Gitea `created`, GitHub nested `commit.author.date`). */
  created?: string;
}

export interface Comment {
  id: number;
  body: string;
  user: Actor;
  created_at: string;
  updated_at: string;
}

export interface PullReview {
  id: number;
  body?: string | null;
  content?: string;
  user?: Actor;
  state?: string;
  type?: string;
  dismissed?: boolean;
  commit_id?: string;
  submitted_at?: string;
  updated_at?: string;
  created_at?: string;
}

export interface CreatePullReviewComment {
  body: string;
  path: string;
  new_position?: number;
  old_position?: number;
}

export interface CreatePullReviewOptions {
  body?: string;
  commit_id: string;
  comments?: CreatePullReviewComment[];
  event?: string;
}

export interface InlineComment extends Comment {
  path?: string;
  commit_id?: string;
  new_position?: number;
  pull_request_review_id?: number;
  html_url?: string;
  resolved?: boolean;
  resolver?: Actor;
}

export interface Check {
  id?: number;
  context?: string;
  state?: CheckState;
  status?: CheckState;
  description?: string;
  target_url?: string;
  created_at?: string;
  updated_at?: string;
  url?: string;
  jobId?: number;
}

export interface CheckPayload {
  state: CheckState;
  context?: string;
  description?: string;
  target_url?: string;
}

export interface ActionJob {
  id: number;
  name: string;
  status?: string;
  conclusion?: string;
  head_sha?: string;
  head_branch?: string;
  html_url?: string;
  run_id?: number;
}

/** Sticky comment identity plus its full body (including the marker line). */
interface StickyCommentRef {
  id: number;
  /** Full comment body. Absent only from older fakes that predate body reads. */
  body?: string;
}

/** Tracker: brief + pickup + outcome (issue/task identity). */
export interface Tracker extends AttachmentSupport {
  getIssue(owner: string, repo: string, index: number): Promise<Task>;
  listIssueComments(owner: string, repo: string, index: number): Promise<Comment[]>;
  findStickyIssueComment(
    owner: string,
    repo: string,
    index: number,
    botUsername: string,
    marker: string
  ): Promise<StickyCommentRef | undefined>;
  createIssueComment(owner: string, repo: string, index: number, body: string): Promise<Comment>;
  updateIssueComment(owner: string, repo: string, commentId: number, body: string): Promise<Comment>;
  listIssueDependencies(owner: string, repo: string, index: number): Promise<LinkedIssue[]>;
  listIssueBlocks(owner: string, repo: string, index: number): Promise<LinkedIssue[]>;
  listRepoIssues(
    owner: string,
    repo: string,
    opts?: { state?: "open" | "closed" | "all"; type?: "issues" | "pulls"; assignedBy?: string }
  ): Promise<LinkedIssue[]>;
  createIssueDependency(
    owner: string,
    repo: string,
    index: number,
    dependency: { owner: string; repo: string; number: number }
  ): Promise<void>;
}

export interface CollaboratorPermission {
  permission: string;
  role_name?: string;
}

/** Forge attachment metadata (Gitea issue assets; GitHub listings are always empty). */
export interface AttachmentMeta {
  id?: number;
  uuid?: string;
  name: string;
  size: number;
  browser_download_url: string;
}

/**
 * Parent-side attachment reads. Optional so existing fakes keep working.
 *
 * Downloads default anonymous: a URL found only in task or PR text never
 * gets authorization, even on the forge origin. On Gitea the adapter sends
 * its token only for the exact `browser_download_url` of a successful issue
 * or comment attachment listing for the staged work, and only when the fetch
 * URL matches the configured origin (scheme, host and effective port);
 * same-origin redirects may retain it, while a cross-origin redirect makes
 * that hop and every later request in the chain anonymous. GitHub lists no
 * attachments and downloads anonymously without installation credential
 * lookup. A private body-only link that is not listed therefore stays
 * `NOT STAGED: download failed` when it is not publicly readable.
 */
interface AttachmentSupport {
  listIssueAttachments?(owner: string, repo: string, index: number): Promise<AttachmentMeta[]>;
  listIssueCommentAttachments?(owner: string, repo: string, commentId: number): Promise<AttachmentMeta[]>;
  downloadAttachmentBytes?(url: string, maxBytes?: number, options?: AttachmentDownloadOptions): Promise<Uint8Array>;
}

/** One label history entry from the forge timeline/events API (Gitea or GitHub shape). */ export interface IssueTimelineEvent {
  /** Gitea `type` or GitHub `event`, e.g. `label`, `labeled`, `unlabeled`. */
  type?: string;
  event?: string;
  /** Label name, either a string or `{name}`. */
  label?: string | { name?: string } | null;
  /** Who performed the event: Gitea `user.login` (`user.type` when the forge reports one), GitHub `actor.login` (`actor.type`). A missing login is unattributed; a missing or blank `type` stays missing and each preserve gate decides it (Gitea preserves a qualifying login, GitHub settings fail closed). */
  user?: { login?: string; type?: string } | null;
  actor?: { login?: string; type?: string } | string | null;
}

/** Forge: clone + PR + sticky + status (git host identity). */
import type { ForgeCapabilities } from "./forge_capabilities.ts";
export interface Forge extends AttachmentSupport {
  /** Declared forge capabilities (merge strategy, markers, schedule semantics). */
  readonly capabilities: ForgeCapabilities;
  getRepo(owner: string, repo: string): Promise<Repo>;
  getPR(owner: string, repo: string, index: number): Promise<Pull>;
  listOpenPulls(owner: string, repo: string): Promise<Pull[]>;
  /**
   * Pull requests in one state (`open`/`closed`/`all`), fully paged.
   * Optional: only forges that can prove a complete history implement it;
   * callers that need absence proof must treat a missing method or a thrown
   * (incomplete) read as unknown, never as empty. GitHub implements it;
   * Gitea callers do not use it yet.
   */
  listPulls?(owner: string, repo: string, opts?: { state?: "open" | "closed" | "all" }): Promise<Pull[]>;
  /** Best-effort pickup marker for takeovers (Gitea assignee). Missing is not an error for callers. */
  addIssueAssignees?(owner: string, repo: string, index: number, assignees: string[]): Promise<unknown>;
  addIssueLabel?(owner: string, repo: string, index: number, label: string): Promise<unknown>;
  /** Branch protection readable with a write-level token (gate for auto-merge). Throws when unreadable. */
  getBranch?(owner: string, repo: string, branch: string): Promise<BranchProtection>;
  /**
   * Current head commit SHA of a branch (`GET /repos/{o}/{r}/branches/{b}`).
   * Separate from `getBranch`, which is the protection reader and carries no
   * SHA. Throws on 404 or an empty SHA.
   */
  getBranchHeadSha?(owner: string, repo: string, branch: string): Promise<string>;
  /**
   * Compare a head SHA against a base ref (`head...base`). Resolves the
   * number of base commits not reachable from the head (`total_commits`).
   * Gitea only; absent on forges without an equivalent. Throws when unreadable.
   * GitHub compare also exposes `behind_by`/`ahead_by` (live target ancestry
   * for strict refresh); callers prefer `behindBy` when present and fall
   * back to `totalCommits` for older fakes.
   */
  compareCommits?(
    owner: string,
    repo: string,
    basehead: string
  ): Promise<{ totalCommits?: number; behindBy?: number; aheadBy?: number }>;
  /**
   * Raw file read at a ref (branch name, tag, or SHA); the repository
   * settings file is the only parent-read consumer. Missing paths resolve
   * `{found:false}` and never throw; other failures throw.
   */
  getRepoFile?(owner: string, repo: string, path: string, ref: string): Promise<{ found: boolean; content?: string }>;
  /**
   * Best-effort cancel of a forge-native auto-merge schedule. A missing
   * schedule is not an error. Resolves `true` when a schedule was removed
   * and `false` when there was nothing to remove.
   */
  cancelAutoMerge?(owner: string, repo: string, index: number): Promise<boolean>;
  /**
   * Forge-native "merge when the required checks succeed" scheduling.
   * Never merges directly, never forces, never bypasses branch protection.
   * Resolves when scheduled (or already scheduled); throws when refused or failed.
   */
  scheduleAutoMerge?(owner: string, repo: string, index: number, opts?: { mergeMethod?: string }): Promise<void>;
  getCollaboratorPermission(owner: string, repo: string, username: string): Promise<CollaboratorPermission>;
  /** GitHub only: permissions an App's installations hold, e.g. `{ contents: "write" }`. */
  getAppPermissions?(slug: string): Promise<Record<string, string> | undefined>;
  /**
   * Label history for one issue or pull number (both forges number them together).
   * Gitea reads `/issues/{index}/timeline`; GitHub reads `/issues/{index}/events`.
   * Missing entrypoint means the labeller cannot be read (fail closed where labels decide).
   */
  listIssueTimeline?(owner: string, repo: string, index: number): Promise<IssueTimelineEvent[]>;
  /** Best-effort delete of a git ref (e.g. a checkpoint hidden ref). Missing refs are not an error. */
  deleteGitRef?(owner: string, repo: string, ref: string): Promise<void>;
  createPullRequest(
    owner: string,
    repo: string,
    pull: { title: string; body: string; head: string; base: string }
  ): Promise<Pull>;
  closePullRequest(owner: string, repo: string, index: number): Promise<Pull>;
  reopenPullRequest(owner: string, repo: string, index: number): Promise<Pull>;
  updatePullRequestBody(owner: string, repo: string, index: number, body: string): Promise<Pull>;
  updatePullRequestTitle?(owner: string, repo: string, index: number, title: string): Promise<Pull>;
  getPRFiles(owner: string, repo: string, index: number): Promise<PullFile[]>;
  listIssueComments(owner: string, repo: string, index: number): Promise<Comment[]>;
  findStickyIssueComment(
    owner: string,
    repo: string,
    index: number,
    botUsername: string,
    marker: string
  ): Promise<StickyCommentRef | undefined>;
  createIssueComment(owner: string, repo: string, index: number, body: string): Promise<Comment>;
  updateIssueComment(owner: string, repo: string, commentId: number, body: string): Promise<Comment>;
  listPullReviewComments(owner: string, repo: string, index: number, reviews?: PullReview[]): Promise<InlineComment[]>;
  listPullReviews(owner: string, repo: string, index: number): Promise<PullReview[]>;
  createPullReview(owner: string, repo: string, index: number, review: CreatePullReviewOptions): Promise<PullReview>;
  submitPullReview(owner: string, repo: string, index: number, reviewId: number, body?: string): Promise<PullReview>;
  resolvePullComment(owner: string, repo: string, commentId: number): Promise<void>;
  unresolvePullComment(owner: string, repo: string, commentId: number): Promise<void>;
  dismissPullReview(
    owner: string,
    repo: string,
    index: number,
    reviewId: number,
    opts?: { message?: string; priors?: boolean }
  ): Promise<PullReview>;
  createCommitStatus(owner: string, repo: string, sha: string, status: CheckPayload): Promise<CheckPayload>;
  listCommitStatuses(owner: string, repo: string, sha: string): Promise<Check[]>;
  listCheckRuns(owner: string, repo: string, sha: string): Promise<Check[]>;
  listActionJobs(owner: string, repo: string, opts?: { status?: string; headSha?: string }): Promise<ActionJob[]>;
  getActionJobLogs(owner: string, repo: string, jobId: number): Promise<string>;
  /**
   * Rerun one failed Actions job (failed jobs only, never the whole run).
   * Gitea needs the run id (`POST .../actions/runs/{run}/jobs/{job}/rerun`);
   * GitHub ignores it (`POST .../actions/jobs/{job}/rerun`). Throws when the
   * forge refuses (permission, 404, run too old) so callers fall back to a
   * human-rerun note. Optional so existing fakes keep working.
   */
  rerunActionJob?(owner: string, repo: string, jobId: number, runId?: number): Promise<void>;
  /** Commits unique to the pull head (not on the base). Empty when the forge has none. */
  listPullCommits?(owner: string, repo: string, index: number): Promise<PullCommit[]>;
  /**
   * Forge-authoritative issues this PR will close on merge. GitHub exposes
   * them on the pull request (`closingIssuesReferences`); forges without an
   * equivalent leave this undefined and callers fall back to the shared
   * closing-keyword parser. Never throws for "unsupported": missing means
   * "use the parser".
   */
  listClosingIssues?(owner: string, repo: string, index: number): Promise<number[]>;
  /**
   * Batched form of `listClosingIssues` for many PRs at once, so a scan of
   * every open PR does not spend one request per PR. The returned map has
   * an entry per answered PR number; a missing entry means the forge did
   * not answer for that PR (callers that must fail closed treat it as
   * unknown). Forges without an equivalent leave this undefined and
   * callers use the per-PR form.
   */
  listClosingIssuesForPulls?(
    owner: string,
    repo: string,
    numbers: readonly number[]
  ): Promise<Map<number, readonly number[]>>;
}

export type ReviewApi = Pick<
  Forge,
  | "getRepo"
  | "getPR"
  | "getPRFiles"
  | "getRepoFile"
  | "listClosingIssues"
  | "listIssueComments"
  | "findStickyIssueComment"
  | "createIssueComment"
  | "updateIssueComment"
  | "listPullReviewComments"
  | "listPullReviews"
  | "createPullReview"
  | "submitPullReview"
  | "resolvePullComment"
  | "unresolvePullComment"
  | "dismissPullReview"
  | "createCommitStatus"
  | "listCommitStatuses"
  | "listCheckRuns"
  | "listActionJobs"
  | "getActionJobLogs"
  | "rerunActionJob"
  | "getCollaboratorPermission"
  | "listIssueTimeline"
  | "getAppPermissions"
> &
  Pick<Tracker, "getIssue">;

export type IssueApi = Tracker &
  Pick<
    Forge,
    | "getRepo"
    | "getPR"
    | "listOpenPulls"
    | "getBranch"
    | "getBranchHeadSha"
    | "scheduleAutoMerge"
    | "cancelAutoMerge"
    | "getRepoFile"
    | "addIssueAssignees"
    | "addIssueLabel"
    | "createPullRequest"
    | "closePullRequest"
    | "updatePullRequestBody"
    | "updatePullRequestTitle"
    | "listPullReviewComments"
    | "listPullReviews"
    | "listCommitStatuses"
    | "listCheckRuns"
    | "listActionJobs"
    | "getActionJobLogs"
    | "rerunActionJob"
    | "getCollaboratorPermission"
    | "getAppPermissions"
    | "listPullCommits"
    | "deleteGitRef"
  >;

export function trackerRefOf(task: { trackerRef?: string; number: number }): string {
  return task.trackerRef ?? String(task.number);
}

export function forgeRefOf(pull: { forgeRef?: string; number: number }): string {
  return pull.forgeRef ?? String(pull.number);
}
