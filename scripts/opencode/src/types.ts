// Gitea webhook payload types and API response types

// ── Shared primitives ────────────────────────────────────────────────────────

export interface GiteaUser {
  id: number;
  login: string;
  full_name: string;
  email: string;
  avatar_url: string;
  type?: string;
}

export interface GiteaRepo {
  id: number;
  name: string;
  full_name: string; // "owner/repo"
  private: boolean;
  owner: GiteaUser;
  html_url: string;
  clone_url: string;
  default_branch: string;
  default_merge_style?: string;
  allow_merge_commits?: boolean;
  allow_squash_merge?: boolean;
  allow_rebase?: boolean;
  allow_rebase_explicit?: boolean;
  allow_fast_forward_only_merge?: boolean;
}

// ── Issue / Comment ──────────────────────────────────────────────────────────

export interface GiteaComment {
  id: number;
  body: string;
  user: GiteaUser;
  created_at: string;
  updated_at: string;
}

// ── Pull Request ─────────────────────────────────────────────────────────────

export interface GiteaPRBranch {
  label: string;
  ref: string;
  sha: string;
  /** null when the source repo (e.g. fork) has been deleted */
  repo: GiteaRepo | null;
  repo_id: number;
}

export interface GiteaPR {
  id: number;
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  user: GiteaUser;
  head: GiteaPRBranch;
  base: GiteaPRBranch;
  merged: boolean;
  created_at: string;
  updated_at: string;
  html_url: string;
  draft?: boolean;
  mergeable?: boolean | null;
  assignee?: GiteaUser | null;
  assignees?: GiteaUser[] | null;
  labels?: Array<string | { name?: string }> | null;
}

export interface GiteaPRFile {
  filename: string;
  /** Rename source path when the forge reports one; adapters keep only a nonblank string. */
  previous_filename?: string;
  status: "added" | "modified" | "changed" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

// ── Webhook payloads ─────────────────────────────────────────────────────────

export interface GiteaPullReview {
  id: number;
  body?: string | null;
  content?: string;
  user?: GiteaUser;
  state?: string;
  type?: string;
  dismissed?: boolean;
  commit_id?: string;
  submitted_at?: string;
  updated_at?: string;
  created_at?: string;
}

export interface GiteaPullReviewComment extends GiteaComment {
  path?: string;
  commit_id?: string;
  new_position?: number;
  position?: number;
  line?: number;
  pull_request_review_id?: number;
  html_url?: string;
  resolved?: boolean;
  resolver?: GiteaUser | null;
}

interface GiteaPRReviewRef {
  id?: number;
  body?: string | null;
  content?: string;
  type?: string;
}

export interface GiteaPRPayload {
  action: string;
  number: number;
  pull_request: GiteaPR;
  repository: GiteaRepo;
  sender: GiteaUser;
  review?: GiteaPRReviewRef;
  assignee?: GiteaUser | null;
  label?: { name?: string } | string | null;
}

export interface GiteaIssueCommentPayload {
  action: string;
  comment: GiteaComment;
  issue: GiteaIssue;
  pull_request?: GiteaPR;
  repository: GiteaRepo;
  sender: GiteaUser;
}

export interface ReviewJob {
  delivery: string;
  owner: string;
  repo: string;
  prNumber: number;
  action: string;
  headSha: string;
  receivedAt: string;
  prUpdatedAt?: string;
}

export interface GiteaIssue {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  html_url: string;
  user: GiteaUser;
  assignee: GiteaUser | null;
  assignees: GiteaUser[] | null;
  pull_request?: {
    url?: string;
    merged?: boolean;
    merged_at?: string | null;
    draft?: boolean;
    html_url?: string;
  } | null;
  is_pull?: boolean;
  labels?: Array<string | { name?: string }> | null;
  updated_at: string;
  created_at: string;
  /** Webhook payloads embed a full repo; REST issue search only sends RepositoryMeta. */
  repository?: GiteaRepo | GiteaRepositoryMeta;
}

interface GiteaRepositoryMeta {
  id?: number;
  name?: string;
  owner?: string | GiteaUser;
  full_name: string;
  html_url?: string;
  clone_url?: string;
  default_branch?: string;
}

export interface GiteaIssuePayload {
  action: string;
  number: number;
  issue: GiteaIssue;
  label?: { name?: string } | null;
  repository: GiteaRepo;
  sender: GiteaUser;
}

export interface IssueJobTrigger {
  event: string;
  commentId?: number;
  reviewId?: number;
  sender: string;
  body?: string;
  workflowJobId?: number;
}

export interface IssueJob {
  delivery: string;
  owner: string;
  repo: string;
  issueNumber: number;
  action: string;
  title: string;
  body: string;
  htmlUrl: string;
  issueUpdatedAt: string;
  defaultBranch: string;
  cloneUrl: string;
  receivedAt: string;
  mode?: "implement" | "follow-up" | "conflict";
  prNumber?: number;
  headSha?: string;
  trigger?: IssueJobTrigger;
  /**
   * Merge-only follow-up for a shared-failure waiter after its first merged.
   * Only brings the branch up to date with the default branch, pushes, and
   * stops. Never calls the engine unless the merge conflicts.
   */
  mergeOnly?: boolean;
  /**
   * Strict-refresh merge-only: the PR target branch requires branches to be
   * up to date before merging (GitHub strict). Same merge-only path as the
   * shared waiter, plus strict rechecks before writing. `strictBaseSha` is
   * the base tip seen at enqueue time; the worker always merges the latest
   * tip it fetches, so repeated pushes coalesce.
   */
  strictRefresh?: boolean;
  /** Base tip seen when a strict-refresh job was enqueued (dedupe/debug). */
  strictBaseSha?: string;
  /**
   * Clean-only merge: merge the default branch only when it applies
   * cleanly (CI refresh and shared-waiter wake for `ignore-conflicts` PRs
   * Jumi has not committed to). A conflicting merge pushes nothing and
   * records the left-to-author skip instead of running the engine.
   */
  cleanOnly?: boolean;
  /** Login that authored the issue text, when the forge payload carried it. */
  issueAuthor?: string;
  /** Raw forge permission of the issue author at pickup time, lowercased. */
  issueAuthorPermission?: string;
  /** Tracker reference: which tracker owns the brief. Unset keeps the historical meaning (git-host issue). */
  tracker?: string;
  /** Stable id owned by `tracker`. Never a forge issue number for external trackers. */
  trackerId?: string;
  /** URL a human can open for the brief. */
  trackerUrl?: string;
}

export interface GiteaPushPayload {
  ref: string;
  before?: string;
  after?: string;
  repository: GiteaRepo;
  pusher?: GiteaUser;
  sender?: GiteaUser;
  commits?: unknown[];
}

type GiteaCommitStatusState = "pending" | "success" | "error" | "failure" | "warning" | "skipped";

export interface GiteaCommitStatusPayload {
  state: GiteaCommitStatusState;
  target_url?: string;
  description?: string;
  context?: string;
}

export interface GiteaCommitStatus {
  id?: number;
  context?: string;
  /** Create-status field. List API uses `status`. */
  state?: GiteaCommitStatusState;
  status?: GiteaCommitStatusState;
  description?: string;
  target_url?: string;
  created_at?: string;
  updated_at?: string;
  url?: string;
}

export interface GiteaActionJob {
  id: number;
  name: string;
  status?: string;
  conclusion?: string;
  head_sha?: string;
  head_branch?: string;
  html_url?: string;
  run_id?: number;
}

export interface GiteaActionRun {
  id: number;
}

interface GiteaWorkflowJob {
  id?: number;
  name?: string;
  status?: string;
  conclusion?: string;
  head_sha?: string;
  head_branch?: string;
  html_url?: string;
  run_id?: number;
}

export interface GiteaWorkflowJobPayload {
  action?: string;
  workflow_job?: GiteaWorkflowJob;
  repository: GiteaRepo;
  sender?: GiteaUser;
}
