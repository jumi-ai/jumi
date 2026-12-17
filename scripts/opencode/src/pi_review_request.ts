/**
 * Trusted `/review` comment-triggered Pi re-review (jumi#1240).
 *
 * A driver posts a new top-level issue comment whose first line is exactly
 * `/review` followed by their clarification. On an open, Jumi-managed,
 * same-repository GitHub PR this requests the same-commit Pi review that
 * the board offers as a requeue kick. Ordinary discussion keeps its existing
 * handling: only a `/review` body enters this path, and a `/review` body
 * never enqueues a worker job.
 *
 * Admission mirrors the board kick plus the extra comment gates:
 * - effective deployment / owner / default-branch repository steering and
 *   ignore rules (configured list admits only listed logins, effective empty
 *   denies all, unset requires verified repository write access; an
 *   authorized driver bot qualifies via the trusted list; Jumi itself,
 *   ignored senders and unverifiable/invalid policy never trigger);
 * - the signed event sender matches the live forge comment author and the
 *   live body still carries the same `/review` request;
 * - the request is created after the latest attributable, published Jumi
 *   failure on the live SHA;
 * - non-Jumi CI is positively green under the repository policy;
 * - ordinary review and hold gates are satisfied (open, same-repo, managed,
 *   draft, conflict, owner denial, author push);
 * - at most one comment-triggered review per PR and SHA (durable kick-log
 *   idempotency per SHA plus the ledger in-flight conflict check; a delayed
 *   request never transfers to another head or superseding verdict: the
 *   enqueue head is pinned to the head validated at decide time and
 *   refused with `head moved` on any drift, in addition to the kick
 *   `stale-kick`/`not-kickable` refusal).
 *
 * The reviewer receives the verified clarification through the existing
 * working-issue scope (`pi_jobs_scope.ts`, at most two newest trusted
 * clarifications) and publishes its verdict independently. The request
 * itself starts no worker, writes no branch or PR body, and grants no
 * status, hold or merge override: it only enqueues a review row.
 *
 * Scope is GitHub Pi only. Unset or non-Pi harness modes never enter this
 * path so ordinary follow-up keeps its behavior.
 */

import { disabledKickWhy, isKickableReviewRow, kickReasonOf } from "./kick.ts";
import { hasTrustedSenders, isListedLogin } from "./permissions.ts";
import { isOwnerFileUnreadableError } from "./repo_settings.ts";
import { parseRoleHarnessValue, resolveRoleHarnessSelection } from "./role_harness.ts";
import { errorMessage } from "./util/error.ts";
import { loginEquals } from "./util/login.ts";
import { isObjectLike } from "./util/object.ts";

const PI_REVIEW_COMMAND = "/review";

/** Idempotency key space for comment-triggered reviews: one slot per PR+SHA. */
export function piReviewRequestIdempotencyKey(owner: string, repo: string, prNumber: number, headSha: string): string {
  return `pi-review-request:${owner}/${repo}#${prNumber}:${headSha}`;
}

export interface PiReviewRequestParse {
  requested: boolean;
  clarification: string;
}

/**
 * Parse a comment body as a `/review` request. The first line must be
 * exactly `/review` (surrounding whitespace allowed); the remainder must be
 * non-empty clarification. Anything else is ordinary discussion.
 */
export function parsePiReviewRequestBody(body: string | null | undefined): PiReviewRequestParse {
  if (typeof body !== "string" || !body.trim()) return { requested: false, clarification: "" };
  const lines = body.split(/\r?\n/);
  const first = (lines[0] ?? "").trim();
  if (first !== PI_REVIEW_COMMAND) return { requested: false, clarification: "" };
  const clarification = lines.slice(1).join("\n").trim();
  if (!clarification) return { requested: false, clarification: "" };
  return { requested: true, clarification };
}

function markerFor(owner: string, repo: string, prNumber: number): string {
  return `<!-- jumi-review:${owner}/${repo}#${prNumber} -->`;
}

const REVIEWED_COMMIT_RE = /Reviewed commit:\s*`([0-9a-fA-F]{7,40})`/;
const CHECK_STATE_RE = /<!--\s*jumi-check:\s*(success|failure)(?:\s*;\s*(?:(?!-->).)*?)?\s*-->/i;

function reviewedHeadOf(body: string): string | undefined {
  const match = REVIEWED_COMMIT_RE.exec(body);
  return match?.[1];
}

function isFailureBody(body: string): boolean {
  const match = CHECK_STATE_RE.exec(body);
  if (!match) return false;
  return (match[1] ?? "").toLowerCase() === "failure";
}

function parseTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

type TrustApi = {
  getCollaboratorPermission?: (owner: string, repo: string, login: string) => Promise<unknown>;
};

async function hasWriteAccess(api: TrustApi | undefined, owner: string, repo: string, login: string): Promise<boolean> {
  if (!api || typeof api.getCollaboratorPermission !== "function") return false;
  try {
    const res = (await api.getCollaboratorPermission(owner, repo, login.trim())) as {
      permission?: string;
      role_name?: string;
    };
    const perm = (res?.permission ?? "").toLowerCase();
    if (perm === "write" || perm === "admin" || perm === "owner") return true;
    const role = (res?.role_name ?? "").toLowerCase();
    return role === "write" || role === "admin" || role === "owner" || role === "maintain" || role === "push";
  } catch {
    return false;
  }
}

export interface PiReviewRequestTrustInput {
  api: TrustApi | undefined;
  owner: string;
  repo: string;
  senderLogin: string | undefined;
  botUsername: string;
  effectiveTrusted: readonly string[] | undefined;
  effectiveIgnore: readonly string[] | undefined;
}

export async function checkPiReviewRequestTrust(
  input: PiReviewRequestTrustInput
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const sender = (input.senderLogin ?? "").trim();
  if (!sender) return { ok: false, reason: "sender not trusted" };
  if (loginEquals(sender, input.botUsername)) return { ok: false, reason: "sender is bot" };
  const ignore = input.effectiveIgnore ?? [];
  for (const entry of ignore) {
    if (loginEquals(sender, entry)) return { ok: false, reason: "sender ignored" };
  }
  const trusted = input.effectiveTrusted;
  if (trusted !== undefined) {
    if (hasTrustedSenders(trusted as readonly string[])) {
      if (isListedLogin(sender, trusted as readonly string[])) return { ok: true };
      return { ok: false, reason: "sender not trusted" };
    }
    return { ok: false, reason: "sender not trusted" };
  }
  if (await hasWriteAccess(input.api, input.owner, input.repo, sender)) return { ok: true };
  return { ok: false, reason: "sender lacks write access" };
}

export interface PiReviewRequestForgeApi extends TrustApi {
  getPR?: (owner: string, repo: string, index: number) => Promise<never>;
  getRepo?: (owner: string, repo: string) => Promise<{ default_branch?: string }>;
  getRepoFile?: (
    owner: string,
    repo: string,
    path: string,
    ref: string
  ) => Promise<{ found: boolean; content?: string }>;
  listIssueComments?: (
    owner: string,
    repo: string,
    index: number
  ) => Promise<
    Array<{
      id: number;
      body: string;
      user?: { login?: string } | null;
      created_at?: string;
    }>
  >;
  listPullReviews?: (
    owner: string,
    repo: string,
    index: number
  ) => Promise<
    Array<{
      id: number;
      body?: string | null;
      content?: string | null;
      user?: { login?: string } | null;
      commit_id?: string | null;
      submitted_at?: string | null;
      created_at?: string | null;
      updated_at?: string | null;
    }>
  >;
  listCommitStatuses?: (owner: string, repo: string, sha: string) => Promise<unknown[]>;
  listCheckRuns?: (owner: string, repo: string, sha: string) => Promise<unknown[]>;
  listActionJobs?: (owner: string, repo: string, opts?: { headSha?: string }) => Promise<unknown[]>;
  getActionJobLogs?: (owner: string, repo: string, jobId: number) => Promise<string>;
}

export interface PiReviewRequestStore {
  listTerminalReviews?: (limit?: number) => Promise<
    Array<{
      id: number;
      owner: string;
      repo: string;
      prNumber: number;
      headSha: string;
      state: string;
      resultMarkdown: string | null;
      resultJson?: unknown;
      resultReason: string | null;
      error: string | null;
    }>
  >;
  listInflight?: (limit?: number) => Promise<
    Array<{
      owner: string;
      repo: string;
      prNumber: number;
      headSha: string;
      state: string;
    }>
  >;
  getKickByIdempotencyKey?: (key: string) => Promise<{ result?: string } | undefined>;
  requeueKick?: (input: {
    owner: string;
    repo: string;
    prNumber: number;
    headSha: string;
    kick: string;
    actor: string;
    idempotencyKey: string;
    delivery: string;
    forge?: { state?: string; merged?: boolean; canonicalFullName?: string };
  }) => Promise<
    | { status: "ok"; deduped: boolean; job?: unknown }
    | { status: "rejected"; code: string; why: string; deduped?: boolean }
  >;
}

export interface PiReviewRequestPolicy {
  botUsername: string;
  trustedSenderLogins?: readonly string[];
  followupIgnoreLogins?: readonly string[];
  harnessMode?: string;
  isPickedUp?: (issue: { labels?: Array<string | { name?: string }> | null }) => boolean;
  pickupLabel?: string;
}

function isPickedUpPr(
  pr: { labels?: Array<string | { name?: string }> | null },
  policy: PiReviewRequestPolicy
): boolean {
  if (typeof policy.isPickedUp === "function") {
    try {
      return policy.isPickedUp(pr as never);
    } catch {
      return false;
    }
  }
  const needle = (policy.pickupLabel ?? "").trim() ? (policy.pickupLabel as string).trim().toLowerCase() : "jumi";
  for (const label of pr.labels ?? []) {
    const name = typeof label === "string" ? label : (label?.name ?? "");
    if (name.toLowerCase() === needle) return true;
  }
  return false;
}

async function findLatestFailureArtifact(opts: {
  api: PiReviewRequestForgeApi;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  botUsername: string;
  log?: (message: string) => void;
}): Promise<{ createdAtMs: number } | undefined> {
  const marker = markerFor(opts.owner, opts.repo, opts.prNumber);
  const wantHead = opts.headSha.trim().toLowerCase();
  let latest: number | undefined;
  try {
    const comments =
      typeof opts.api.listIssueComments === "function"
        ? await opts.api.listIssueComments(opts.owner, opts.repo, opts.prNumber)
        : [];
    for (const comment of comments ?? []) {
      const login = comment?.user?.login;
      if (!login || !loginEquals(login, opts.botUsername)) continue;
      const body = typeof comment?.body === "string" ? comment.body : "";
      if (!body.includes(marker)) continue;
      const head = reviewedHeadOf(body);
      if (!head || head.trim().toLowerCase() !== wantHead) continue;
      if (!isFailureBody(body)) continue;
      const ms = parseTime(comment?.created_at);
      if (ms === undefined) continue;
      if (latest === undefined || ms > latest) latest = ms;
    }
  } catch (err) {
    opts.log?.(`pi review request failure comments unreadable: ${errorMessage(err)}`);
    return undefined;
  }
  try {
    const reviews =
      typeof opts.api.listPullReviews === "function"
        ? await opts.api.listPullReviews(opts.owner, opts.repo, opts.prNumber)
        : [];
    for (const review of reviews ?? []) {
      const login = review?.user?.login;
      if (!login || !loginEquals(login, opts.botUsername)) continue;
      const body = (review?.body ?? review?.content ?? "") as string;
      if (typeof body !== "string" || !body.includes(marker)) continue;
      const head = reviewedHeadOf(body) ?? (review?.commit_id ? String(review.commit_id) : undefined);
      if (!head || head.trim().toLowerCase() !== wantHead) continue;
      if (!isFailureBody(body)) continue;
      const ms = parseTime(review?.submitted_at ?? review?.created_at ?? review?.updated_at ?? undefined);
      if (ms === undefined) continue;
      if (latest === undefined || ms > latest) latest = ms;
    }
  } catch (err) {
    opts.log?.(`pi review request failure reviews unreadable: ${errorMessage(err)}`);
    return undefined;
  }
  if (latest === undefined) return undefined;
  return { createdAtMs: latest };
}

export interface PiReviewRequestDecision {
  admitted: boolean;
  reason: string;
  /** Live head validated by `decidePiReviewRequest`; the caller must refuse when the enqueue head differs. */
  headSha?: string;
}

/**
 * Decide a `/review` request without side effects. Returns admitted only
 * when every gate passes; any uncertainty denies. The caller enqueues via
 * `requeueKick` so the board keeps the single-slot guarantee. An admitted
 * decision carries the validated `headSha` so the caller can pin the
 * enqueue to that head.
 */
export async function decidePiReviewRequest(opts: {
  api: PiReviewRequestForgeApi;
  store: PiReviewRequestStore | undefined;
  policy: PiReviewRequestPolicy;
  owner: string;
  repo: string;
  prNumber: number;
  commentId: number;
  commentBody: string;
  commentAuthor: string | undefined;
  commentCreatedAt: string | undefined;
  senderLogin: string | undefined;
  defaultBranch?: string;
  home?: string;
  /** Selected engine Job harness for this delivery (already resolved by the caller). */
  engineHarnessMode?: string | undefined;
  log?: (message: string) => void;
}): Promise<PiReviewRequestDecision> {
  const log = opts.log ?? (() => undefined);
  const parsed = parsePiReviewRequestBody(opts.commentBody);
  if (!parsed.requested) return { admitted: false, reason: "not a review request" };
  const engineHarness =
    opts.engineHarnessMode !== undefined
      ? parseRoleHarnessValue(opts.engineHarnessMode)
      : await resolveRoleHarnessSelection({ role: "engine", fallbackMode: opts.policy.harnessMode });
  if (engineHarness !== "pi") {
    return { admitted: false, reason: "not a pi review request" };
  }
  const trust = await checkPiReviewRequestTrust({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    senderLogin: opts.senderLogin,
    botUsername: opts.policy.botUsername,
    effectiveTrusted: opts.policy.trustedSenderLogins,
    effectiveIgnore: opts.policy.followupIgnoreLogins,
  });
  if (!trust.ok) return { admitted: false, reason: (trust as { reason: string }).reason };
  const sender = (opts.senderLogin ?? "").trim();
  const author = (opts.commentAuthor ?? "").trim();
  if (!author || !loginEquals(sender, author)) {
    return { admitted: false, reason: "unverifiable request identity" };
  }
  let pr: {
    number: number;
    state: string;
    merged?: boolean;
    draft?: boolean;
    title: string;
    user?: { login?: string } | null;
    head: { sha: string; ref: string; repo?: { full_name?: string } | null };
    base: { ref: string; sha: string };
    labels?: Array<string | { name?: string }> | null;
    html_url?: string;
    mergeable?: boolean | null;
  };
  try {
    const getPR = (opts.api as { getPR?: unknown }).getPR;
    if (typeof getPR !== "function") return { admitted: false, reason: "pr lookup failed" };
    pr = (await (getPR as (...args: unknown[]) => Promise<typeof pr>).call(
      opts.api,
      opts.owner,
      opts.repo,
      opts.prNumber
    )) as typeof pr;
  } catch (err) {
    log(`pi review request pr unreadable: ${errorMessage(err)}`);
    return { admitted: false, reason: "pr lookup failed" };
  }
  if (pr?.state !== "open" || pr.merged === true) {
    return { admitted: false, reason: "pull request not open" };
  }
  const headRepo = (pr.head as { repo?: { full_name?: string } | null } | undefined)?.repo?.full_name;
  if (typeof headRepo !== "string" || headRepo.trim().toLowerCase() !== `${opts.owner}/${opts.repo}`.toLowerCase()) {
    return { admitted: false, reason: "fork pull request" };
  }
  if (!isPickedUpPr(pr as never, opts.policy)) {
    return { admitted: false, reason: "not a jumi pull request" };
  }
  const liveHead = (pr.head?.sha ?? "").trim();
  if (!liveHead) return { admitted: false, reason: "pr lookup failed" };
  try {
    const { loadRepoSettings } = await import("./repo_settings.ts");
    const ref = (opts.defaultBranch ?? "").trim();
    if (ref) {
      const load = await loadRepoSettings(opts.api as never, opts.owner, opts.repo, ref);
      if (load.state === "invalid") return { admitted: false, reason: "repository policy invalid" };
    }
  } catch (err) {
    if (isOwnerFileUnreadableError(err)) return { admitted: false, reason: "repository policy unreadable" };
    log(`pi review request policy check failed: ${errorMessage(err)}`);
    return { admitted: false, reason: "repository policy unreadable" };
  }
  try {
    const comments =
      typeof opts.api.listIssueComments === "function"
        ? await opts.api.listIssueComments(opts.owner, opts.repo, opts.prNumber)
        : [];
    const live = (comments ?? []).find((c) => c?.id === opts.commentId);
    if (!live) return { admitted: false, reason: "unverifiable request identity" };
    const liveAuthor = typeof live?.user?.login === "string" ? live.user.login : "";
    if (!loginEquals(liveAuthor, sender)) return { admitted: false, reason: "unverifiable request identity" };
    const liveParse = parsePiReviewRequestBody(typeof live?.body === "string" ? live.body : "");
    if (!liveParse.requested) return { admitted: false, reason: "unverifiable request identity" };
  } catch (err) {
    log(`pi review request comment unreadable: ${errorMessage(err)}`);
    return { admitted: false, reason: "unverifiable request identity" };
  }
  if (pr.mergeable === false) {
    return { admitted: false, reason: "merge conflict" };
  }
  {
    const { skipReasonForPR } = await import("./review.ts");
    const skip = skipReasonForPR(pr as never);
    if (skip) return { admitted: false, reason: skip };
  }
  {
    let draftsEnabled = false;
    try {
      const { loadReviewDraftsEnabled } = await import("./repo_settings.ts");
      const ref = (opts.defaultBranch ?? "").trim() || pr.base?.ref?.trim() || "";
      if (ref && opts.api.getRepoFile && opts.api.getRepo) {
        draftsEnabled = await loadReviewDraftsEnabled(opts.api as never, opts.owner, opts.repo, ref, log);
      }
    } catch (err) {
      if (isOwnerFileUnreadableError(err)) return { admitted: false, reason: "repository policy unreadable" };
      draftsEnabled = false;
    }
    const { skipReasonForDraft } = await import("./review.ts");
    const draftSkip = skipReasonForDraft(pr as never, draftsEnabled);
    if (draftSkip) return { admitted: false, reason: draftSkip };
  }
  {
    const { resolveOwnerReviewDenial } = await import("./owner_denial.ts");
    try {
      const denied = await resolveOwnerReviewDenial(
        opts.api as never,
        opts.owner,
        opts.repo,
        opts.prNumber,
        liveHead,
        log,
        undefined,
        undefined
      );
      if (denied) return { admitted: false, reason: denied };
    } catch (err) {
      log(`pi review request owner check unreadable: ${errorMessage(err)}`);
      return { admitted: false, reason: "repository policy unreadable" };
    }
  }
  {
    const { pullAuthorCanPush } = await import("./permissions.ts");
    try {
      const canPush = await pullAuthorCanPush(opts.api as never, opts.owner, opts.repo, pr as never);
      if (!canPush) return { admitted: false, reason: "PR author cannot push to the base repository" };
    } catch {
      return { admitted: false, reason: "PR author cannot push to the base repository" };
    }
  }
  let terminal: { id: number; kick: string } | undefined;
  try {
    const terminals =
      typeof opts.store?.listTerminalReviews === "function" ? await opts.store.listTerminalReviews(200) : [];
    const candidates = (terminals ?? []).filter(
      (row) =>
        row.owner.toLowerCase() === opts.owner.toLowerCase() &&
        row.repo.toLowerCase() === opts.repo.toLowerCase() &&
        row.prNumber === opts.prNumber &&
        (row.headSha ?? "").trim().toLowerCase() === liveHead.toLowerCase()
    );
    if (candidates.length === 0) {
      log(`pi review request no terminal for ${opts.owner}/${opts.repo}#${opts.prNumber}@${liveHead}`);
      return { admitted: false, reason: "no attributable failure" };
    }
    candidates.sort((a, b) => a.id - b.id);
    const latestRow = candidates[candidates.length - 1]!;
    const kick = kickReasonOf({
      state: latestRow.state,
      resultMarkdown: latestRow.resultMarkdown,
      resultReason: latestRow.resultReason,
      error: latestRow.error,
      resultJson: (latestRow as { resultJson?: never }).resultJson ?? null,
    } as never);
    if (!kick) {
      log(`pi review request no kick for terminal ${latestRow.id}`);
      return { admitted: false, reason: "no attributable failure" };
    }
    if (
      !isKickableReviewRow({
        state: latestRow.state,
        resultMarkdown: latestRow.resultMarkdown,
        resultReason: latestRow.resultReason,
        error: latestRow.error,
        resultJson: (latestRow as { resultJson?: never }).resultJson ?? null,
      } as never)
    ) {
      log(`pi review request not kickable terminal ${latestRow.id} state=${latestRow.state}`);
      return { admitted: false, reason: "no attributable failure" };
    }
    const disabled = disabledKickWhy(kick);
    if (disabled) return { admitted: false, reason: disabled };
    terminal = { id: latestRow.id, kick };
  } catch (err) {
    log(`pi review request ledger unreadable: ${errorMessage(err)}`);
    return { admitted: false, reason: "ledger unreadable" };
  }
  let failureMs: number | undefined;
  try {
    const found = await findLatestFailureArtifact({
      api: opts.api,
      owner: opts.owner,
      repo: opts.repo,
      prNumber: opts.prNumber,
      headSha: liveHead,
      botUsername: opts.policy.botUsername,
      log,
    });
    if (!found) {
      log(`pi review request no failure artifact for ${opts.owner}/${opts.repo}#${opts.prNumber}@${liveHead}`);
      return { admitted: false, reason: "no attributable failure" };
    }
    failureMs = found.createdAtMs;
  } catch (err) {
    log(`pi review request failure lookup failed: ${errorMessage(err)}`);
    return { admitted: false, reason: "no attributable failure" };
  }
  const requestMs = parseTime(opts.commentCreatedAt);
  if (requestMs === undefined || failureMs === undefined || !(requestMs > failureMs)) {
    return { admitted: false, reason: "request not after failure" };
  }
  try {
    const { inspectOtherChecks } = await import("./review.ts");
    const { resolveCiGate } = await import("./ci.ts");
    let requiredContexts: readonly string[] | undefined;
    let wait: "required" | "none" | "all" | undefined;
    try {
      const gate = await resolveCiGate(opts.api as never, {
        owner: opts.owner,
        repo: opts.repo,
        prNumber: opts.prNumber,
        baseBranch: pr.base?.ref,
        log,
      });
      wait = gate.wait as typeof wait;
      requiredContexts = gate.requiredContexts;
    } catch {
      return { admitted: false, reason: "CI lookup failed" };
    }
    let ci: Awaited<ReturnType<typeof inspectOtherChecks>>;
    try {
      ci = await inspectOtherChecks(
        {
          api: opts.api as never,
          owner: opts.owner,
          repo: opts.repo,
          prNumber: opts.prNumber,
          home: opts.home ?? "/data",
          baseBranch: pr.base?.ref,
          ...(requiredContexts ? { requiredContexts } : {}),
          ...(wait && wait !== "required" ? { wait } : {}),
          relist: false,
        },
        liveHead,
        log
      );
    } catch (err) {
      log(`pi review request CI unreadable: ${errorMessage(err)}`);
      return { admitted: false, reason: "CI lookup failed" };
    }
    const { reviewSkipReasonForCi } = await import("./ci.ts");
    const ciSkip = reviewSkipReasonForCi(ci, wait ?? "required");
    if (ciSkip) return { admitted: false, reason: ciSkip };
    if (ci.lookupFailed || ci.empty || ci.pending || ci.failed.length > 0) {
      return { admitted: false, reason: ci.failed.length > 0 ? "CI failed" : "CI lookup failed" };
    }
  } catch (err) {
    log(`pi review request CI check failed: ${errorMessage(err)}`);
    return { admitted: false, reason: "CI lookup failed" };
  }
  try {
    if (opts.store?.listInflight) {
      const inflight = await opts.store.listInflight(200);
      const busy = (inflight ?? []).some(
        (row) =>
          row.owner.toLowerCase() === opts.owner.toLowerCase() &&
          row.repo.toLowerCase() === opts.repo.toLowerCase() &&
          row.prNumber === opts.prNumber &&
          (row.headSha ?? "").trim().toLowerCase() === liveHead.toLowerCase() &&
          (row.state === "queued" || row.state === "leased")
      );
      if (busy) return { admitted: false, reason: "review already queued" };
    }
  } catch (err) {
    log(`pi review request inflight unreadable: ${errorMessage(err)}`);
    return { admitted: false, reason: "ledger unreadable" };
  }
  try {
    if (opts.store?.getKickByIdempotencyKey) {
      const prior = await opts.store.getKickByIdempotencyKey(
        piReviewRequestIdempotencyKey(opts.owner, opts.repo, opts.prNumber, liveHead)
      );
      if (prior && (prior as { result?: string }).result === "ok") {
        return { admitted: false, reason: "already requested" };
      }
    }
  } catch (err) {
    log(`pi review request kick log unreadable: ${errorMessage(err)}`);
    return { admitted: false, reason: "ledger unreadable" };
  }
  if (!terminal) return { admitted: false, reason: "no attributable failure" };
  return { admitted: true, reason: terminal.kick, headSha: liveHead };
}

export interface PiReviewRequestHandleInput {
  api: PiReviewRequestForgeApi;
  store: PiReviewRequestStore | undefined;
  policy: PiReviewRequestPolicy;
  owner: string;
  repo: string;
  prNumber: number;
  commentId: number;
  commentBody: string;
  commentAuthor: string | undefined;
  commentCreatedAt: string | undefined;
  senderLogin: string | undefined;
  defaultBranch?: string;
  liveHeadSha?: string;
  delivery: string;
  home?: string;
  /** Selected engine Job harness for this delivery; unset resolves from config/env. */
  engineHarnessMode?: string | undefined;
  log?: (message: string) => void;
}

export type PiReviewRequestHandleResult =
  | { handled: false }
  | {
      handled: true;
      admitted: boolean;
      reason: string;
      outcome?: { status: string; deduped?: boolean };
      /** The write was failed or uncertain; the delivery stays retryable. */
      retryable?: boolean;
    };

/**
 * Enqueue one comment-triggered Pi review via the board requeue path.
 * Returns `handled:false` for ordinary discussion (caller falls through to
 * the normal follow-up path). A `/review` body never enqueues a worker.
 */
export async function handlePiReviewRequest(input: PiReviewRequestHandleInput): Promise<PiReviewRequestHandleResult> {
  const parsed = parsePiReviewRequestBody(input.commentBody);
  if (!parsed.requested) return { handled: false };
  const engineHarness =
    input.engineHarnessMode !== undefined
      ? parseRoleHarnessValue(input.engineHarnessMode)
      : await resolveRoleHarnessSelection({ role: "engine", fallbackMode: input.policy.harnessMode });
  if (engineHarness !== "pi") return { handled: false };
  const decision = await decidePiReviewRequest({
    api: input.api,
    store: input.store,
    policy: input.policy,
    owner: input.owner,
    repo: input.repo,
    prNumber: input.prNumber,
    commentId: input.commentId,
    commentBody: input.commentBody,
    commentAuthor: input.commentAuthor,
    commentCreatedAt: input.commentCreatedAt,
    senderLogin: input.senderLogin,
    ...(input.defaultBranch ? { defaultBranch: input.defaultBranch } : {}),
    ...(input.home ? { home: input.home } : {}),
    ...(input.log ? { log: input.log } : {}),
    engineHarnessMode: engineHarness,
  });
  if (!decision.admitted) return { handled: true, admitted: false, reason: decision.reason };
  const store = input.store;
  if (!store?.requeueKick) {
    return { handled: true, admitted: false, reason: "ledger unreadable", retryable: true };
  }
  let liveHead = (input.liveHeadSha ?? "").trim();
  if (!liveHead) {
    try {
      const getPR = (input.api as { getPR?: unknown }).getPR;
      if (typeof getPR !== "function") return { handled: true, admitted: false, reason: "pr lookup failed" };
      const pr = (await (getPR as (...args: unknown[]) => Promise<{ head: { sha: string } }>).call(
        input.api,
        input.owner,
        input.repo,
        input.prNumber
      )) as { head: { sha: string } };
      liveHead = (pr?.head?.sha ?? "").trim();
    } catch (err) {
      (input.log ?? (() => undefined))(`pi review request head unreadable: ${errorMessage(err)}`);
      return { handled: true, admitted: false, reason: "pr lookup failed" };
    }
  }
  if (!liveHead) return { handled: true, admitted: false, reason: "pr lookup failed" };
  let forgeState: { state?: string; merged?: boolean } = {};
  try {
    const getPR = (input.api as { getPR?: unknown }).getPR;
    if (typeof getPR === "function") {
      const pr = (await (getPR as (...args: unknown[]) => Promise<{ state: string; merged?: boolean }>).call(
        input.api,
        input.owner,
        input.repo,
        input.prNumber
      )) as { state: string; merged?: boolean };
      forgeState = { state: pr.state, merged: pr.merged };
      if (pr.state !== "open" || pr.merged === true) {
        return { handled: true, admitted: false, reason: "pull request not open" };
      }
      if ((pr as unknown as { head?: { sha?: string } }).head?.sha?.trim() !== liveHead) {
        return { handled: true, admitted: false, reason: "head moved" };
      }
    }
  } catch (err) {
    (input.log ?? (() => undefined))(`pi review request head check failed: ${errorMessage(err)}`);
    return { handled: true, admitted: false, reason: "pr lookup failed" };
  }
  // Pin the enqueue to the head validated by `decidePiReviewRequest`: a push
  // landing between `decide` and the enqueue must not transfer the old
  // head's gates (failure timing, green CI, clarification) to the new head.
  const decidedHead = (decision.headSha ?? "").trim();
  if (!decidedHead || decidedHead.toLowerCase() !== liveHead.trim().toLowerCase()) {
    return { handled: true, admitted: false, reason: "head moved" };
  }
  try {
    const outcome = await store.requeueKick({
      owner: input.owner,
      repo: input.repo,
      prNumber: input.prNumber,
      headSha: liveHead,
      kick: decision.reason,
      actor: (input.senderLogin ?? "").trim(),
      idempotencyKey: piReviewRequestIdempotencyKey(input.owner, input.repo, input.prNumber, liveHead),
      delivery: input.delivery,
      forge: forgeState,
    });
    if (outcome.status === "ok") {
      if ((outcome as { deduped?: boolean }).deduped) {
        return { handled: true, admitted: false, reason: "already requested", outcome };
      }
      return { handled: true, admitted: true, reason: decision.reason, outcome };
    }
    const why = (outcome as { why?: string }).why ?? "not kickable";
    if ((outcome as { code?: string }).code === "conflict") {
      return { handled: true, admitted: false, reason: "review already queued", outcome };
    }
    if ((outcome as { code?: string }).code === "stale-kick") {
      return { handled: true, admitted: false, reason: "superseded verdict", outcome };
    }
    return { handled: true, admitted: false, reason: why, outcome };
  } catch (err) {
    if (isObjectLike(err) && typeof (err as { message?: unknown }).message === "string") {
      const message = (err as { message: string }).message;
      if (message.includes("queue unavailable")) throw err;
    }
    (input.log ?? (() => undefined))(`pi review request enqueue failed: ${errorMessage(err)}`);
    return { handled: true, admitted: false, reason: "ledger unreadable", retryable: true };
  }
}
