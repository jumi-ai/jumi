import { type AttachmentDownloadOptions, attachmentOrigin, fetchAttachment } from "./attachment_download.ts";
import { readBoundedAttachmentBytes, readBoundedErrorText } from "./attachment_transfer.ts";
import { FORGE_CAPABILITIES, type ForgeCapabilities } from "./forge_capabilities.ts";
import { forgeRequestError, isForbiddenError, isNotFoundError } from "./forge_errors.ts";
import type {
  ActionJob,
  BranchProtection,
  Check,
  CheckPayload,
  CollaboratorPermission,
  Comment,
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
import type {
  GiteaActionJob,
  GiteaActionRun,
  GiteaComment,
  GiteaCommitStatus,
  GiteaCommitStatusPayload,
  GiteaIssue,
  GiteaPR,
  GiteaPRFile,
  GiteaPullReview,
  GiteaPullReviewComment,
  GiteaRepo,
  GiteaUser,
} from "./types.ts";
import { loginEquals } from "./util/login.ts";

function actor(user: GiteaUser | { login?: string } | null | undefined): { login: string } {
  return { login: user?.login ?? "" };
}

function toRepo(repo: GiteaRepo): Repo {
  return {
    name: repo.name,
    full_name: repo.full_name,
    html_url: repo.html_url,
    clone_url: repo.clone_url,
    default_branch: repo.default_branch,
    owner: actor(repo.owner),
    ...(typeof repo.private === "boolean" ? { private: repo.private } : {}),
    ...(repo.default_merge_style ? { defaultMergeStyle: repo.default_merge_style } : {}),
    ...(repo.allow_merge_commits !== undefined ? { allowMergeCommits: repo.allow_merge_commits } : {}),
    ...(repo.allow_squash_merge !== undefined ? { allowSquashMerge: repo.allow_squash_merge } : {}),
    ...(repo.allow_rebase !== undefined ? { allowRebase: repo.allow_rebase } : {}),
    ...(repo.allow_rebase_explicit !== undefined ? { allowRebaseExplicit: repo.allow_rebase_explicit } : {}),
    ...(repo.allow_fast_forward_only_merge !== undefined
      ? { allowFastForwardOnlyMerge: repo.allow_fast_forward_only_merge }
      : {}),
  };
}

export function toTask(issue: GiteaIssue): Task {
  return {
    trackerRef: String(issue.number),
    number: issue.number,
    title: issue.title,
    body: issue.body,
    state: issue.state,
    html_url: issue.html_url,
    user: actor(issue.user),
    assignee: issue.assignee ? actor(issue.assignee) : issue.assignee,
    assignees: issue.assignees?.map(actor) ?? issue.assignees,
    updated_at: issue.updated_at,
    created_at: issue.created_at,
    pull_request: issue.pull_request,
    is_pull: issue.is_pull,
    labels: issue.labels,
  };
}

function ownerRepoOf(issue: GiteaIssue, fallbackOwner: string, fallbackRepo: string): { owner: string; repo: string } {
  const meta = issue.repository;
  if (meta && typeof meta.full_name === "string") {
    const [owner, repo] = meta.full_name.split("/");
    if (owner && repo) return { owner, repo };
  }
  const name = meta && "name" in meta && typeof meta.name === "string" ? meta.name : undefined;
  const ownerField = meta && "owner" in meta ? meta.owner : undefined;
  const ownerLogin =
    typeof ownerField === "string"
      ? ownerField
      : ownerField && typeof ownerField === "object" && typeof ownerField.login === "string"
        ? ownerField.login
        : undefined;
  if (ownerLogin && name) return { owner: ownerLogin, repo: name };
  return { owner: fallbackOwner, repo: fallbackRepo };
}

function toLinkedIssue(issue: GiteaIssue, fallbackOwner: string, fallbackRepo: string): LinkedIssue {
  const { owner, repo } = ownerRepoOf(issue, fallbackOwner, fallbackRepo);
  return {
    owner,
    repo,
    number: issue.number,
    title: issue.title,
    state: issue.state,
    html_url: issue.html_url,
    body: issue.body,
    assignee: issue.assignee ? actor(issue.assignee) : issue.assignee,
    assignees: issue.assignees?.map(actor) ?? issue.assignees,
    updated_at: issue.updated_at,
    pull_request: issue.pull_request,
    is_pull: issue.is_pull,
  };
}

export function toPull(pr: GiteaPR): Pull {
  return {
    forgeRef: String(pr.number),
    number: pr.number,
    title: pr.title,
    body: pr.body,
    state: pr.state,
    html_url: pr.html_url,
    user: actor(pr.user),
    head: {
      ref: pr.head.ref,
      sha: pr.head.sha,
      repo: pr.head.repo ? { full_name: pr.head.repo.full_name, clone_url: pr.head.repo.clone_url } : pr.head.repo,
    },
    base: { ref: pr.base.ref, sha: pr.base.sha },
    merged: pr.merged,
    draft: pr.draft,
    mergeable: pr.mergeable,
    assignee: pr.assignee ? actor(pr.assignee) : pr.assignee,
    assignees: pr.assignees?.map(actor) ?? pr.assignees,
    labels: pr.labels,
    created_at: pr.created_at,
    updated_at: pr.updated_at,
  };
}

function toComment(comment: GiteaComment): Comment {
  return {
    id: comment.id,
    body: comment.body,
    user: actor(comment.user),
    created_at: comment.created_at,
    updated_at: comment.updated_at,
  };
}

function toPullFile(file: GiteaPRFile): PullFile {
  const previous =
    typeof file.previous_filename === "string" && file.previous_filename.trim() !== ""
      ? file.previous_filename
      : undefined;
  return {
    filename: file.filename,
    ...(previous !== undefined ? { previous_filename: previous } : {}),
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    changes: file.changes,
    patch: file.patch,
  };
}

function commitPerson(value: unknown): { name?: string; email?: string; login?: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const person = value as { name?: unknown; email?: unknown; login?: unknown; username?: unknown };
  const name = typeof person.name === "string" ? person.name : undefined;
  const email = typeof person.email === "string" ? person.email : undefined;
  const login =
    typeof person.login === "string" ? person.login : typeof person.username === "string" ? person.username : undefined;
  if (!name && !email && !login) return undefined;
  return { ...(name ? { name } : {}), ...(email ? { email } : {}), ...(login ? { login } : {}) };
}

function toPullCommit(value: unknown): PullCommit {
  if (!value || typeof value !== "object") return {};
  const commit = value as {
    sha?: unknown;
    created?: unknown;
    date?: unknown;
    commit?: { author?: unknown; committer?: unknown; created?: unknown };
    author?: unknown;
    committer?: unknown;
  };
  const sha = typeof commit.sha === "string" ? commit.sha : undefined;
  const author = commitPerson(commit.author) ?? commitPerson(commit.commit?.author);
  const committer = commitPerson(commit.committer) ?? commitPerson(commit.commit?.committer);
  const created = pullCommitDate(commit);
  return {
    ...(sha ? { sha } : {}),
    ...(author ? { author } : {}),
    ...(committer ? { committer } : {}),
    ...(created ? { created } : {}),
  };
}

/** Commit date from either forge shape; Gitea `created`, GitHub nested `commit.author.date`. */
function pullCommitDate(commit: {
  created?: unknown;
  date?: unknown;
  commit?: { author?: unknown; committer?: unknown; created?: unknown };
}): string | undefined {
  const candidates: unknown[] = [
    commit.created,
    commit.date,
    (commit.commit as { created?: unknown } | undefined)?.created,
  ];
  const nested = commit.commit as { author?: unknown; committer?: unknown } | undefined;
  for (const person of [nested?.author, nested?.committer]) {
    if (person && typeof person === "object") {
      candidates.push((person as { date?: unknown }).date, (person as { created?: unknown }).created);
    }
  }
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate && !Number.isNaN(Date.parse(candidate))) return candidate;
  }
  return undefined;
}

function toCheck(status: GiteaCommitStatus): Check {
  return {
    id: status.id,
    context: status.context,
    state: status.state,
    status: status.status,
    description: status.description,
    target_url: status.target_url,
    created_at: status.created_at,
    updated_at: status.updated_at,
    url: status.url,
  };
}

function toCheckPayload(status: GiteaCommitStatusPayload): CheckPayload {
  return {
    state: status.state,
    context: status.context,
    description: status.description,
    target_url: status.target_url,
  };
}

export function toPullReview(review: GiteaPullReview): PullReview {
  return {
    id: review.id,
    body: review.body,
    content: review.content,
    user: review.user ? actor(review.user) : review.user,
    state: review.state,
    type: review.type,
    dismissed: review.dismissed === true,
    commit_id: review.commit_id,
    submitted_at: review.submitted_at,
    updated_at: review.updated_at,
    created_at: review.created_at,
  };
}

export function toInlineComment(comment: GiteaPullReviewComment): InlineComment {
  return {
    ...toComment(comment),
    path: comment.path,
    commit_id: comment.commit_id,
    new_position: comment.new_position ?? comment.line ?? comment.position,
    pull_request_review_id: comment.pull_request_review_id,
    html_url: comment.html_url,
    resolved: comment.resolved === true || comment.resolver != null,
    resolver: comment.resolver ? actor(comment.resolver) : undefined,
  };
}

function toActionJob(job: GiteaActionJob): ActionJob {
  return {
    id: job.id,
    name: job.name,
    status: job.status,
    conclusion: job.conclusion,
    head_sha: job.head_sha,
    head_branch: job.head_branch,
    html_url: job.html_url,
    run_id: job.run_id,
  };
}

interface GiteaBranch {
  name?: string;
  protected?: boolean;
  enable_status_check?: boolean;
  status_check_contexts?: string[];
  user_can_push?: boolean;
  user_can_merge?: boolean;
  effective_branch_protection_name?: string;
  effectiveBranchProtectionName?: string;
}

interface GiteaBranchProtection {
  block_on_outdated_branch?: boolean;
  blockOnOutdatedBranch?: boolean;
}

function toBranchProtection(branch: GiteaBranch): BranchProtection {
  return {
    ...(branch.protected !== undefined ? { protected: branch.protected } : {}),
    ...(branch.enable_status_check !== undefined ? { enableStatusCheck: branch.enable_status_check } : {}),
    ...(Array.isArray(branch.status_check_contexts) ? { requiredContexts: [...branch.status_check_contexts] } : {}),
    ...(branch.user_can_merge !== undefined ? { userCanMerge: branch.user_can_merge } : {}),
  };
}

export interface GiteaAttachment {
  id: number;
  uuid: string;
  name: string;
  size: number;
  browser_download_url: string;
  created_at: string;
  download_count: number;
}

function isUnsupportedRefDeleteError(err: unknown): boolean {
  return err instanceof Error && /→ (405|501)\b/.test(err.message);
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

const ACTION_PAGE_SIZE = 50;
const ACTION_MAX_PAGES = 40;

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

/**
 * Minimal Gitea REST API client.
 * All methods throw on non-2xx responses.
 */
export class GiteaAPI {
  readonly capabilities: ForgeCapabilities = FORGE_CAPABILITIES.gitea;
  private readonly base: string;
  private readonly token: string;
  private readonly origin: string | undefined;

  constructor(serverUrl: string, token: string) {
    // Ensure no trailing slash
    this.base = `${serverUrl.replace(/\/$/, "")}/api/v1`;
    this.token = token;
    this.origin = attachmentOrigin(serverUrl);
  }

  // ── HTTP helpers ────────────────────────────────────────────────────────────

  private headers(): Record<string, string> {
    return {
      Authorization: `token ${this.token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    };
  }

  private async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const url = `${this.base}${path}`;
    const res = await fetch(url, {
      method,
      headers: this.headers(),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw forgeRequestError({
        service: "Gitea API",
        method,
        url,
        status: res.status,
        body: text,
        secrets: [this.token],
      });
    }
    // 204 No Content
    if (res.status === 204) return undefined as T;
    return res.json() as Promise<T>;
  }

  private async requestText(path: string, maxBytes = 1_048_576): Promise<string> {
    const url = `${this.base}${path}`;
    const res = await fetch(url, {
      method: "GET",
      headers: { ...this.headers(), Accept: "text/plain, */*" },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw forgeRequestError({
        service: "Gitea API",
        method: "GET",
        url,
        status: res.status,
        body: text,
        secrets: [this.token],
      });
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    const slice = buf.byteLength > maxBytes ? buf.subarray(buf.byteLength - maxBytes) : buf;
    return new TextDecoder().decode(slice);
  }

  private get<T>(path: string, signal?: AbortSignal) {
    return this.request<T>("GET", path, undefined, signal);
  }
  private post<T>(path: string, body: unknown) {
    return this.request<T>("POST", path, body);
  }
  private patch<T>(path: string, body: unknown) {
    return this.request<T>("PATCH", path, body);
  }
  private del<T>(path: string) {
    return this.request<T>("DELETE", path);
  }

  private repoPath(owner: string, repo: string): string {
    return `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  }

  // Paginated GET — collects all pages (page size 50)
  private async getAll<T>(path: string): Promise<T[]> {
    const results: T[] = [];
    let page = 1;
    while (true) {
      const sep = path.includes("?") ? "&" : "?";
      const batch = await this.get<T[]>(`${path}${sep}limit=50&page=${page}`);
      results.push(...batch);
      if (batch.length < 50) break;
      page++;
    }
    return results;
  }

  private async getPages<T>(path: string): Promise<T[]> {
    const results: T[] = [];
    let page = 1;
    while (page <= 40) {
      const sep = path.includes("?") ? "&" : "?";
      const batch = await this.get<T[]>(`${path}${sep}limit=50&page=${page}`);
      results.push(...batch);
      if (batch.length !== 50) break;
      page += 1;
    }
    return results;
  }

  // ── Repositories ───────────────────────────────────────────────────────────

  async getRepo(owner: string, repo: string): Promise<Repo> {
    return toRepo(await this.get<GiteaRepo>(`/repos/${this.repoPath(owner, repo)}`));
  }

  async getCollaboratorPermission(owner: string, repo: string, username: string): Promise<CollaboratorPermission> {
    const info = await this.get<{ permission: string; role_name?: string }>(
      `/repos/${this.repoPath(owner, repo)}/collaborators/${encodeURIComponent(username)}/permission`
    );
    return { permission: info.permission, role_name: info.role_name };
  }

  /** Head commit SHA of a branch (`commit.id` on Gitea). Throws on 404 or a missing SHA. */
  async getBranchHeadSha(owner: string, repo: string, branch: string): Promise<string> {
    const raw = await this.get<{ commit?: { id?: unknown } }>(
      `/repos/${this.repoPath(owner, repo)}/branches/${encodeURIComponent(branch)}`
    );
    const id = raw?.commit?.id;
    if (typeof id !== "string" || !id.trim())
      throw new Error(`branch ${owner}/${repo}@${branch} has no head commit id`);
    return id.trim();
  }

  /**
   * Branch protection as a write-level token can read it. Used as the
   * fail-closed auto-merge gate: only schedule when the base branch requires
   * status checks and lists the review status among the required contexts.
   * When the token is a repo admin, the effective branch-protection rule is
   * also resolved: `effective_branch_protection_name` points at the matching
   * `branch_protections/{name}` rule, whose `block_on_outdated_branch` maps
   * to `strict`. A write-level token sees an empty effective name, so
   * `strict` stays undefined (unknown) and callers fall back to the
   * `.jumi.yml` opt-in. A 403/404 on the admin rule is not an error here.
   */
  async getBranch(owner: string, repo: string, branch: string): Promise<BranchProtection> {
    const raw = await this.get<GiteaBranch>(
      `/repos/${this.repoPath(owner, repo)}/branches/${encodeURIComponent(branch)}`
    );
    const base = toBranchProtection(raw);
    const effective =
      typeof raw.effective_branch_protection_name === "string" && raw.effective_branch_protection_name.trim()
        ? raw.effective_branch_protection_name.trim()
        : typeof raw.effectiveBranchProtectionName === "string" && raw.effectiveBranchProtectionName.trim()
          ? raw.effectiveBranchProtectionName.trim()
          : "";
    if (!effective) return base;
    try {
      const rule = await this.get<GiteaBranchProtection>(
        `/repos/${this.repoPath(owner, repo)}/branch_protections/${encodeURIComponent(effective)}`
      );
      const blocked =
        typeof rule.block_on_outdated_branch === "boolean"
          ? rule.block_on_outdated_branch
          : typeof rule.blockOnOutdatedBranch === "boolean"
            ? rule.blockOnOutdatedBranch
            : undefined;
      if (blocked === undefined) return base;
      return { ...base, strict: blocked };
    } catch (err) {
      if (isNotFoundError(err) || isForbiddenError(err)) return base;
      throw err;
    }
  }

  /**
   * Compare a head SHA against a base ref (`head...base`). Returns the number
   * of base commits not reachable from the head (`total_commits`). Used for
   * Gitea strict-refresh behind detection; an unreadable compare throws so
   * callers treat behind-ness as not established.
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
    }>(`/repos/${this.repoPath(owner, repo)}/compare/${encoded}?files=false&verification=false`);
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
      const body = (await this.get<unknown>(
        `/repos/${this.repoPath(owner, repo)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`
      )) as { type?: unknown; content?: unknown; encoding?: unknown } | unknown[];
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

  /**
   * Forge-native "merge when checks succeed". Resolves when the merge is
   * scheduled (201, empty body) or already scheduled (409 already scheduled).
   * A 200 means the forge merged at once; the caller gated on required
   * checks, so that path only happens when everything already passes.
   */
  async scheduleAutoMerge(owner: string, repo: string, index: number, opts?: { mergeMethod?: string }): Promise<void> {
    const url = `${this.base}/repos/${this.repoPath(owner, repo)}/pulls/${index}/merge`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ Do: opts?.mergeMethod || "merge", merge_when_checks_succeed: true }),
    });
    if (res.ok) {
      await res.text().catch(() => "");
      return;
    }
    const text = await res.text().catch(() => "");
    if (res.status === 409 && /already scheduled to auto[ -]?merge/i.test(text)) return;
    throw forgeRequestError({
      service: "Gitea API",
      method: "POST",
      url,
      status: res.status,
      body: text,
      secrets: [this.token],
    });
  }

  /**
   * Cancel a scheduled auto-merge. Resolves `true` when a schedule was
   * removed (2xx) and `false` when there was nothing to remove (404: no
   * pull, no schedule).
   */
  async cancelAutoMerge(owner: string, repo: string, index: number): Promise<boolean> {
    const url = `${this.base}/repos/${this.repoPath(owner, repo)}/pulls/${index}/merge`;
    const res = await fetch(url, { method: "DELETE", headers: this.headers() });
    if (res.status === 404) {
      await res.text().catch(() => "");
      return false;
    }
    if (res.ok) {
      await res.text().catch(() => "");
      return true;
    }
    const text = await res.text().catch(() => "");
    throw forgeRequestError({
      service: "Gitea API",
      method: "DELETE",
      url,
      status: res.status,
      body: text,
      secrets: [this.token],
    });
  }

  // ── Pull Requests ─────────────────────────────────────────────────────────────

  async getPR(owner: string, repo: string, index: number): Promise<Pull> {
    return toPull(await this.get<GiteaPR>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}`));
  }

  async listOpenPulls(owner: string, repo: string): Promise<Pull[]> {
    // Gitea answers 404 on the pulls list for repos that exist but cannot
    // have pull requests (pull mirrors, archived or empty repos, or repos
    // with the pull-request unit disabled) while `GET /repos/{owner}/{repo}`
    // still returns 200. A page-1 404 with a readable repo is an empty list,
    // not a lookup failure; anything else (non-404, later-page 404, or an
    // unreadable repo) stays an error so callers keep failing closed.
    const base = `/repos/${this.repoPath(owner, repo)}/pulls?state=open`;
    const results: GiteaPR[] = [];
    let page = 1;
    while (true) {
      const sep = base.includes("?") ? "&" : "?";
      let batch: GiteaPR[];
      try {
        batch = await this.get<GiteaPR[]>(`${base}${sep}limit=50&page=${page}`);
      } catch (err) {
        if (page !== 1 || !isNotFoundError(err)) throw err;
        try {
          await this.getRepo(owner, repo);
        } catch {
          throw err;
        }
        return [];
      }
      results.push(...batch);
      if (batch.length < 50) break;
      page += 1;
    }
    return results.map(toPull);
  }

  async createPullRequest(
    owner: string,
    repo: string,
    pull: { title: string; body: string; head: string; base: string }
  ): Promise<Pull> {
    return toPull(await this.post<GiteaPR>(`/repos/${this.repoPath(owner, repo)}/pulls`, pull));
  }

  async closePullRequest(owner: string, repo: string, index: number): Promise<Pull> {
    return toPull(
      await this.patch<GiteaPR>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}`, { state: "closed" })
    );
  }

  async reopenPullRequest(owner: string, repo: string, index: number): Promise<Pull> {
    return toPull(await this.patch<GiteaPR>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}`, { state: "open" }));
  }

  async updatePullRequestBody(owner: string, repo: string, index: number, body: string): Promise<Pull> {
    return toPull(await this.patch<GiteaPR>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}`, { body }));
  }

  async updatePullRequestTitle(owner: string, repo: string, index: number, title: string): Promise<Pull> {
    return toPull(await this.patch<GiteaPR>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}`, { title }));
  }

  /**
   * Best-effort delete of a git ref (checkpoint hidden refs). GitHub accepts
   * `DELETE /repos/{owner}/{repo}/git/refs/{ref}` with the `refs/` prefix
   * stripped. Gitea has no DELETE endpoint for arbitrary git refs (its API
   * only offers `GET` on `/git/refs` and `/git/refs/{ref}`), so a Gitea
   * delete surfaces as 405/501 and is swallowed like a missing ref. A
   * missing ref (404, GitHub 422) is not an error so close/merge cleanup
   * stays idempotent.
   */
  async deleteGitRef(owner: string, repo: string, ref: string): Promise<void> {
    const short = ref.startsWith("refs/") ? ref.slice("refs/".length) : ref;
    if (!short) return;
    try {
      await this.del<unknown>(`/repos/${this.repoPath(owner, repo)}/git/refs/${short}`);
    } catch (err) {
      if (isNotFoundError(err) || isUnsupportedRefDeleteError(err)) return;
      throw err;
    }
  }

  async getIssue(owner: string, repo: string, index: number, signal?: AbortSignal): Promise<Task> {
    return toTask(await this.get<GiteaIssue>(`/repos/${this.repoPath(owner, repo)}/issues/${index}`, signal));
  }

  /**
   * Parent-side issue attachment reads.
   * Listing goes through the authenticated forge API
   * (`GET /repos/{owner}/{repo}/issues/{index}/assets`); each returned
   * asset's `browser_download_url` is the listed fetch URL for a later
   * download. A successful listing (including an empty one) is the `listed`
   * evidence; a missing, empty or failed list grants no download authority.
   * The child never sees the forge.
   */
  async listIssueAttachments(owner: string, repo: string, index: number): Promise<GiteaAttachment[]> {
    try {
      return await this.get<GiteaAttachment[]>(`/repos/${this.repoPath(owner, repo)}/issues/${index}/assets`);
    } catch (err) {
      if (isNotFoundError(err)) return [];
      throw err;
    }
  }

  async listIssueCommentAttachments(owner: string, repo: string, commentId: number): Promise<GiteaAttachment[]> {
    try {
      return await this.get<GiteaAttachment[]>(
        `/repos/${this.repoPath(owner, repo)}/issues/comments/${commentId}/assets`
      );
    } catch (err) {
      if (isNotFoundError(err)) return [];
      throw err;
    }
  }

  /**
   * Parent-side attachment download. Anonymous by default, even on the
   * configured forge origin: body-extracted URLs are untrusted input.
   *
   * The parent token is sent only with the explicit `listed` decision from a
   * successful issue or comment attachment listing for the work being
   * staged, and only when this fetch URL matches the configured origin
   * (scheme, host and effective port). Same-origin redirects may retain the
   * header only when that original listed source qualified; a cross-origin
   * redirect makes that hop and every later request in the chain anonymous,
   * even if a later redirect returns to the configured origin.
   */
  async downloadAttachmentBytes(
    url: string,
    maxBytes?: number,
    options?: AttachmentDownloadOptions
  ): Promise<Uint8Array> {
    const listed = options?.listed === true;
    const res = await fetchAttachment(
      url,
      listed ? { listed: true, authorization: `token ${this.token}`, origin: this.origin } : { listed: false }
    );
    if (!res.ok) {
      const text = await readBoundedErrorText(res).catch(() => "");
      throw forgeRequestError({
        service: "Gitea attachment",
        method: "GET",
        url,
        status: res.status,
        body: text,
        // The token is still scrubbed when the body or URL echoes it, even
        // when the download stayed anonymous.
        secrets: [this.token],
      });
    }
    return readBoundedAttachmentBytes(res, maxBytes);
  }

  async addIssueLabel(owner: string, repo: string, index: number, label: string): Promise<unknown> {
    return this.post(`/repos/${this.repoPath(owner, repo)}/issues/${index}/labels`, { labels: [label] });
  }

  /**
   * Label history for one issue or pull number. Gitea exposes comments and
   * label events together at `/issues/{index}/timeline`. Entries pass through
   * as `IssueTimelineEvent` (`type`, `label`, `user`). The scheduler identity
   * keeps an explicit `type` when the forge reports one (`user.type`);
   * a missing or blank `type` stays missing; the Gitea preserve gate treats
   * that login-only shape as person-qualifying and only an explicit non-`User`
   * type stays on the cancel path.
   */
  async listIssueTimeline(owner: string, repo: string, index: number): Promise<IssueTimelineEvent[]> {
    const events = await this.getAll<Record<string, unknown>>(
      `/repos/${this.repoPath(owner, repo)}/issues/${index}/timeline`
    );
    return events.map((entry) => ({
      type: typeof entry.type === "string" ? (entry.type as string) : undefined,
      event: typeof entry.event === "string" ? (entry.event as string) : undefined,
      label: (entry.label as IssueTimelineEvent["label"]) ?? undefined,
      user: timelineIdentity(entry.user),
      actor: timelineActor(entry.actor),
    }));
  }

  async addIssueAssignees(owner: string, repo: string, index: number, assignees: string[]): Promise<unknown> {
    return this.post(`/repos/${this.repoPath(owner, repo)}/issues/${index}/assignees`, { assignees });
  }

  async listIssueDependencies(owner: string, repo: string, index: number): Promise<LinkedIssue[]> {
    // A 403 or 404 leaves the dependency result unknown: surface it so the
    // first-run gate fails closed instead of reading an empty graph (jumi#1206).
    // A successful empty page still allows pickup. Matches `GithubAPI`.
    const issues = await this.getAll<GiteaIssue>(`/repos/${this.repoPath(owner, repo)}/issues/${index}/dependencies`);
    return issues.map((issue) => toLinkedIssue(issue, owner, repo));
  }

  async listIssueBlocks(owner: string, repo: string, index: number): Promise<LinkedIssue[]> {
    // Same unknown treatment as `listIssueDependencies`.
    const issues = await this.getAll<GiteaIssue>(`/repos/${this.repoPath(owner, repo)}/issues/${index}/blocks`);
    return issues.map((issue) => toLinkedIssue(issue, owner, repo));
  }

  async listRepoIssues(
    owner: string,
    repo: string,
    opts?: { state?: "open" | "closed" | "all"; type?: "issues" | "pulls"; assignedBy?: string }
  ): Promise<LinkedIssue[]> {
    const params = new URLSearchParams();
    if (opts?.state) params.set("state", opts.state);
    if (opts?.type) params.set("type", opts.type);
    if (opts?.assignedBy) params.set("assigned_by", opts.assignedBy);
    params.set("limit", "50");
    params.set("page", "1");
    const issues = await this.get<GiteaIssue[]>(`/repos/${this.repoPath(owner, repo)}/issues?${params.toString()}`);
    return issues.map((issue) => toLinkedIssue(issue, owner, repo));
  }

  async createIssueDependency(
    owner: string,
    repo: string,
    index: number,
    dependency: { owner: string; repo: string; number: number }
  ): Promise<void> {
    await this.post(`/repos/${this.repoPath(owner, repo)}/issues/${index}/dependencies`, {
      index: dependency.number,
      owner: dependency.owner,
      repo: dependency.repo,
    });
  }

  async getPRFiles(owner: string, repo: string, index: number): Promise<PullFile[]> {
    const files = await this.getAll<GiteaPRFile>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}/files`);
    return files.map(toPullFile);
  }

  async listPullCommits(owner: string, repo: string, index: number): Promise<PullCommit[]> {
    const commits = await this.getAll<unknown>(
      `/repos/${this.repoPath(owner, repo)}/pulls/${index}/commits?verification=false&files=false`
    );
    return commits.map(toPullCommit);
  }

  // ── Issues / Comments ─────────────────────────────────────────────────────────

  async createIssueComment(owner: string, repo: string, index: number, body: string): Promise<Comment> {
    return toComment(
      await this.post<GiteaComment>(`/repos/${this.repoPath(owner, repo)}/issues/${index}/comments`, { body })
    );
  }

  /**
   * Find the sticky review comment without retaining the full issue timeline.
   * Gitea may ignore page size and return the whole thread in one response; we
   * still scan once, keep only a minimal match (id), and drop the rest so
   * multi‑MB Tapio/PR-summary histories are not held for the rest of the job.
   */
  async findStickyIssueComment(
    owner: string,
    repo: string,
    index: number,
    botUsername: string,
    marker: string
  ): Promise<{ id: number; body?: string } | undefined> {
    const path = `/repos/${this.repoPath(owner, repo)}/issues/${index}/comments`;
    let page = 1;
    while (page <= 40) {
      const batch = await this.get<GiteaComment[]>(`${path}?limit=50&page=${page}`);
      for (const comment of batch) {
        if (
          loginEquals(comment.user?.login, botUsername) &&
          typeof comment.body === "string" &&
          comment.body.includes(marker)
        ) {
          return { id: comment.id, body: comment.body };
        }
      }
      // Gitea may ignore limit and return the full thread (length !== 50).
      // Only advance pages when we got a full page of exactly 50.
      if (batch.length !== 50) break;
      page += 1;
    }
    return undefined;
  }

  async updateIssueComment(owner: string, repo: string, commentId: number, body: string): Promise<Comment> {
    return toComment(
      await this.patch<GiteaComment>(`/repos/${this.repoPath(owner, repo)}/issues/comments/${commentId}`, { body })
    );
  }

  async listIssueComments(owner: string, repo: string, index: number): Promise<Comment[]> {
    const comments = await this.getPages<GiteaComment>(`/repos/${this.repoPath(owner, repo)}/issues/${index}/comments`);
    return comments.map(toComment);
  }

  async listPullReviewCommentsByReview(
    owner: string,
    repo: string,
    index: number,
    reviewId: number
  ): Promise<InlineComment[]> {
    const comments = await this.getPages<GiteaPullReviewComment>(
      `/repos/${this.repoPath(owner, repo)}/pulls/${index}/reviews/${reviewId}/comments`
    );
    return comments.map(toInlineComment);
  }

  async listPullReviewComments(
    owner: string,
    repo: string,
    index: number,
    preFetchedReviews?: PullReview[]
  ): Promise<InlineComment[]> {
    const reviews = preFetchedReviews ?? (await this.listPullReviews(owner, repo, index));
    const comments: InlineComment[] = [];
    for (const review of reviews) {
      if (typeof review.id !== "number" || !Number.isFinite(review.id)) continue;
      try {
        comments.push(
          ...(await this.listPullReviewCommentsByReview(owner, repo, index, review.id)).map((comment) => ({
            ...comment,
            pull_request_review_id: comment.pull_request_review_id ?? review.id,
          }))
        );
      } catch (err) {
        if (isNotFoundError(err)) continue;
        throw err;
      }
    }
    return comments;
  }

  async listPullReviews(owner: string, repo: string, index: number): Promise<PullReview[]> {
    const reviews = await this.getPages<GiteaPullReview>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}/reviews`);
    return reviews.map(toPullReview);
  }

  async createPullReview(
    owner: string,
    repo: string,
    index: number,
    review: CreatePullReviewOptions
  ): Promise<PullReview> {
    return toPullReview(
      await this.post<GiteaPullReview>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}/reviews`, review)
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
      await this.post<GiteaPullReview>(`/repos/${this.repoPath(owner, repo)}/pulls/${index}/reviews/${reviewId}`, {
        ...(body != null ? { body } : {}),
        event: "COMMENT",
      })
    );
  }

  async resolvePullComment(owner: string, repo: string, commentId: number): Promise<void> {
    await this.post(`/repos/${this.repoPath(owner, repo)}/pulls/comments/${commentId}/resolve`, {});
  }

  async unresolvePullComment(owner: string, repo: string, commentId: number): Promise<void> {
    await this.post(`/repos/${this.repoPath(owner, repo)}/pulls/comments/${commentId}/unresolve`, {});
  }

  async dismissPullReview(
    owner: string,
    repo: string,
    index: number,
    reviewId: number,
    opts?: { message?: string; priors?: boolean }
  ): Promise<PullReview> {
    return toPullReview(
      await this.post<GiteaPullReview>(
        `/repos/${this.repoPath(owner, repo)}/pulls/${index}/reviews/${reviewId}/dismissals`,
        { message: opts?.message ?? "superseded", priors: opts?.priors ?? false }
      )
    );
  }

  // ── Commit statuses ───────────────────────────────────────────────────────────

  async createCommitStatus(owner: string, repo: string, sha: string, status: CheckPayload): Promise<CheckPayload> {
    return toCheckPayload(
      await this.post<GiteaCommitStatusPayload>(
        `/repos/${this.repoPath(owner, repo)}/statuses/${encodeURIComponent(sha)}`,
        status
      )
    );
  }

  async listCommitStatuses(owner: string, repo: string, sha: string): Promise<Check[]> {
    const statuses = await this.getAll<GiteaCommitStatus>(
      `/repos/${this.repoPath(owner, repo)}/commits/${encodeURIComponent(sha)}/statuses`
    );
    return statuses.map(toCheck);
  }

  async listCheckRuns(_owner: string, _repo: string, _sha: string): Promise<Check[]> {
    return [];
  }

  async listActionJobs(
    owner: string,
    repo: string,
    opts?: { status?: string; headSha?: string }
  ): Promise<ActionJob[]> {
    // /actions/jobs ignores order and head_sha, and is oldest-first, so a busy repo's new jobs sit past any page cap.
    // Gitea matches head_sha case-sensitively. A run still in progress can already hold a failed job, so `status`
    // filters the jobs and never the runs.
    const needle = opts?.headSha?.toLowerCase();
    const repoPath = this.repoPath(owner, repo);
    const shaQ = needle ? `&head_sha=${encodeURIComponent(needle)}` : "";
    const statusQ = opts?.status ? `&status=${encodeURIComponent(opts.status)}` : "";
    const runs = await this.actionPages<GiteaActionRun>(
      "Gitea actions runs",
      "workflow_runs",
      (page) => `/repos/${repoPath}/actions/runs?limit=${ACTION_PAGE_SIZE}&page=${page}${shaQ}`,
      true
    );
    const results: ActionJob[] = [];
    for (const run of runs) {
      const jobs = await this.actionPages<GiteaActionJob>(
        "Gitea actions jobs",
        "jobs",
        (page) => `/repos/${repoPath}/actions/runs/${run.id}/jobs?limit=${ACTION_PAGE_SIZE}&page=${page}${statusQ}`,
        false
      );
      for (const job of jobs) {
        if (needle && (job.head_sha ?? "").toLowerCase() !== needle) continue;
        results.push(toActionJob(job));
      }
    }
    return results;
  }

  private async actionPages<T>(
    label: string,
    key: "jobs" | "workflow_runs",
    path: (page: number) => string,
    emptyOnDisabled: boolean
  ): Promise<T[]> {
    const results: T[] = [];
    let totalCount: number | undefined;
    for (let page = 1; page <= ACTION_MAX_PAGES; page += 1) {
      let body: { jobs?: T[]; workflow_runs?: T[]; total_count?: number };
      try {
        body = await this.get<{ jobs?: T[]; workflow_runs?: T[]; total_count?: number }>(path(page));
      } catch (err) {
        if (emptyOnDisabled && results.length === 0 && isActionsDisabledError(err)) return [];
        throw err;
      }
      if (typeof body?.total_count === "number") totalCount = body.total_count;
      const rows = body?.[key];
      const batch = Array.isArray(rows) ? rows : [];
      results.push(...batch);
      const full = batch.length === ACTION_PAGE_SIZE;
      if (finishForgePage(label, results.length, totalCount, full, page === ACTION_MAX_PAGES) === "done") break;
    }
    return results;
  }

  async getActionJobLogs(owner: string, repo: string, jobId: number): Promise<string> {
    return this.requestText(`/repos/${this.repoPath(owner, repo)}/actions/jobs/${jobId}/logs`);
  }

  async rerunActionJob(owner: string, repo: string, jobId: number, runId?: number): Promise<void> {
    if (runId === undefined || !Number.isFinite(runId)) {
      throw new Error(`Gitea rerun needs a run id for job ${jobId}`);
    }
    await this.post(`/repos/${this.repoPath(owner, repo)}/actions/runs/${runId}/jobs/${jobId}/rerun`, {});
  }
}
