import { AUTH_DEATH_REASON, looksLikeProviderAuthDeath } from "./auth.ts";
import { isCiWaitSkipReason } from "./ci.ts";
import { isGithubPrReadExhaustedReason } from "./github_pr_read.ts";
import { parseSkipWhy } from "./pr_decision.ts";
import { isHeadSettingsFailureReason } from "./repo_settings.ts";
import type { ReviewRecord } from "./review_verdict_store.ts";
import { reviewVerdictView } from "./verdict.ts";

/**
 * Requeue-a-review kick ("replace the empty commit").
 *
 * A failed or skipped review of one commit can be queued again without a
 * push and without rerunning CI. The kick runs on the board listener, never
 * pushes, never touches CI, and never creates an empty commit.
 */

const KICK_PATHS = new Set(["/api/board/kick", "/board/kick"]);

/**
 * Reopen-a-pull kick ("wake without a push").
 *
 * A foreign branch, or a reuse branch that must not be pushed, is woken by
 * close-then-reopen. An empty commit on that branch is the bug: this kick
 * never pushes and never inserts a job. The existing reopen webhook wake is
 * the enqueue; the board waits for that row.
 */
const REOPEN_KICK_ID = "reopen";

export function isReopenKickId(kick: string | null | undefined): boolean {
  return typeof kick === "string" && kick.trim() === REOPEN_KICK_ID;
}

/**
 * Implement retry kick ("queue again without a second pull").
 *
 * A no-changes implement stays terminal until the issue body changes: a
 * label remove/re-add with the same body does nothing. This kick bypasses
 * that latch, clears it, and queues the work again. It never opens a pull
 * request itself; the worker owns PR creation and already skips when a
 * closer exists. The label change alone is never the wake.
 */
const IMPLEMENT_KICK_ID = "implement";

export function isImplementKickId(kick: string | null | undefined): boolean {
  return typeof kick === "string" && kick.trim() === IMPLEMENT_KICK_ID;
}

/**
 * Stuck-latch kick ("clear the latch, queue follow-up or conflict resolution on the open closer").
 *
 * A stuck latch on an issue with an already
 * open closer is woken by clearing the issue skip latch and inserting a
 * worker job for that closer in one transaction. A conflict-capped latch
 * (or a currently unmergeable pull) queues conflict resolution; any other
 * stuck latch queues follow-up. It never opens a pull
 * request, never unassigns, and never adds a pickup label; the inserted job
 * is the wake. Distinct from the implement retry, which only retries a
 * no-changes implement and refuses a succeeded implement.
 */

/** Accepted aliases for the stuck-latch kick. The board sends STUCK_KICK_ID. */
export const STUCK_KICK_ALIASES: ReadonlySet<string> = new Set(["stuck", "follow-up", "followup", "stuck-latch"]);

export function isStuckKickId(kick: string | null | undefined): boolean {
  return typeof kick === "string" && STUCK_KICK_ALIASES.has(kick.trim());
}

export function isKickPath(pathname: string): boolean {
  const normalized = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return KICK_PATHS.has(normalized);
}

interface KickItem {
  owner: string;
  repo: string;
  /** PR number (review jobs only). */
  number: number;
  /** Same commit as the terminal row. */
  commit: string;
}

export interface KickRequest extends KickItem {
  /** Must equal the terminal row's current reason, or the call is rejected. */
  kick: string;
  /** Idempotency key from header or body. Empty means no dedupe. */
  idempotencyKey: string;
}

const STATUS_DESCRIPTION_RE =
  /status description|description[\s\S]{0,80}(reject|422|validat|too long|too large|exceed|invalid)|422[\s\S]{0,80}description|validat[\s\S]{0,80}description/i;

function isStatusDescriptionRejection(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return STATUS_DESCRIPTION_RE.test(reason);
}

function isAuthFailureReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return looksLikeProviderAuthDeath(reason) || reason.includes(AUTH_DEATH_REASON);
}

const WIP_REASONS = new Set(["draft or WIP pull request", "PR title disables review"]);

function isBlockedDependencyReason(reason: string): boolean {
  const text = reason.trim();
  if (text.startsWith("blocked on ")) return true;
  const parsed = parseSkipWhy(reason);
  if (parsed.why === "dependency-cycle" || parsed.why === "blocked-by-rejected") return true;
  return false;
}

function isRepoMutexReason(reason: string): boolean {
  return reason === "claim is live" || reason === "repo-mutex";
}

function isStalledOrKilledReason(reason: string): boolean {
  const text = reason.toLowerCase();
  if (text.includes("stalled")) return true;
  if (text.includes("killed")) return true;
  if (text.includes("max attempts exceeded")) return true;
  if (/(^|[^0-9])143([^0-9]|$)/.test(text) && text.includes("exit")) return true;
  if (text.includes("sigterm") || text.includes("sigkill")) return true;
  return false;
}

function isHeadChangedReason(reason: string): boolean {
  return reason.trim().startsWith("PR head changed from ");
}

function isPullClosedReason(reason: string): boolean {
  return reason.trim().startsWith("PR is ");
}

function isHeadMovedIncompleteReason(reason: string): boolean {
  return reason.trim() === "Incomplete review: HEAD moved";
}

/**
 * Terminal review failures that must stay status lines. Returns the `why`
 * for the 422, or undefined when the reason may be kicked. With
 * `allowStalledOrKilled` the stalled/killed refusal is skipped: a failed
 * follow-up is never reclaimed by the lease loop once settled, so its
 * stalled/killed reason is exactly what makes it kickable again.
 */
function disabledKickWhyMode(reason: string, allowStalledOrKilled: boolean): string | undefined {
  if (isAuthFailureReason(reason)) {
    return (
      "No kick: provider auth is dead for this commit. " +
      "Requeueing the same commit would fail the same way; fix credentials and push a new commit."
    );
  }
  if (isStatusDescriptionRejection(reason)) {
    return (
      "No kick: the forge rejected the review status description for this commit. " +
      "Requeueing the same commit would post the same description and fail the same way; push a new commit."
    );
  }
  if (isCiWaitSkipReason(reason)) {
    return "No kick: waiting for CI stays a status line until the sibling check finishes.";
  }
  if (isRepoMutexReason(reason)) {
    return "No kick: an in-flight job for this pull request stays a status line until it finishes.";
  }
  if (WIP_REASONS.has(reason.trim())) {
    return "No kick: a WIP title stays a status line until the pull request is marked ready.";
  }
  if (isBlockedDependencyReason(reason)) {
    return "No kick: a blocked dependency stays a status line until the blocker clears.";
  }
  if (!allowStalledOrKilled && isStalledOrKilledReason(reason)) {
    return "No kick: a stalled or killed job is reclaimed by the lease loop, never auto-retried by this endpoint.";
  }
  if (isHeadChangedReason(reason)) {
    return (
      "No kick: the pull request head moved; requeueing this stale commit would review an old SHA. " +
      "Push or sync the pull to review the current head."
    );
  }
  if (isPullClosedReason(reason)) {
    return "No kick: the pull request is closed or merged; requeueing cannot reopen it. Reopen the pull to review again.";
  }
  if (isHeadMovedIncompleteReason(reason)) {
    return (
      "No kick: the review stopped because the head moved mid-run; " +
      "requeueing this stale commit would review an old SHA."
    );
  }
  if (isHeadSettingsFailureReason(reason)) {
    return (
      "No kick: the pull's `.jumi.yml` is invalid on this head; " +
      "requeueing the same commit would fail the same way. Push a fix to the pull."
    );
  }
  return undefined;
}

export function disabledKickWhy(reason: string): string | undefined {
  return disabledKickWhyMode(reason, false);
}

/**
 * `why` a failed follow-up row must stay a status line, or undefined when
 * its reason may be kicked. Only a stalled or killed reason qualifies
 * (`max attempts exceeded` included): the row already spent its automatic
 * attempts, so nothing reclaims it and an operator kick is the only way
 * back. The exact GitHub PR-read exhaustion reason (jumi#1445) qualifies
 * the same way: its row already spent the shared infra budget. Every
 * other disabled reason still refuses, generic `infra/spawn` included.
 */
export function followUpKickWhy(reason: string): string | undefined {
  if (!isStalledOrKilledReason(reason) && !isGithubPrReadExhaustedReason(reason)) {
    return "No kick: only a failed follow-up with a stalled or killed reason or the exact GitHub PR read retries exhausted reason can be queued again.";
  }
  return disabledKickWhyMode(reason, true);
}

/**
 * True for a terminal reason produced by the review fingerprint latch
 * (`stuck: repeated action`, `stuck: repeated error`, `stuck: ping-pong`,
 * and the same-finding latch with or without its display suffix).
 *
 * A same-commit requeue kick on such a row clears the PR's review stuck
 * state so the requeued row runs a real review. Quota latches keep their TTL
 * behaviour and never clear here; every other `stuck:` text is not a review
 * fingerprint latch and never clears either.
 */
export function isReviewStuckLatchReason(reason: string | null | undefined): boolean {
  const parsed = parseSkipWhy(reason);
  return parsed.why === "stuck" || parsed.why === "same-finding";
}

/** Terminal states eligible for a same-commit requeue. Succeeded/cancelled never are. */
function isKickableTerminalState(state: string): boolean {
  return state === "failed" || state === "skipped";
}

function strField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numField(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return undefined;
}

/** Parse a kick body. The actor is never read here: it always comes from the edge identity. */
export function parseKickBody(body: unknown, headerIdempotencyKey: string): KickRequest | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "expected a JSON object" };
  }
  const rec = body as Record<string, unknown>;
  const owner = strField(rec.owner).trim();
  const repo = strField(rec.repo).trim();
  const number = numField(rec.number) ?? numField(rec.prNumber) ?? numField(rec.pr_number) ?? numField(rec.issueNumber);
  const commit = (strField(rec.commit) || strField(rec.headSha) || strField(rec.head_sha) || strField(rec.sha)).trim();
  const kick = (
    strField(rec.kick) ||
    strField(rec.kickId) ||
    strField(rec.kick_id) ||
    strField(rec.id) ||
    strField(rec.reason)
  ).trim();
  const idempotencyKey = (
    headerIdempotencyKey ||
    strField(rec.idempotencyKey) ||
    strField(rec.idempotency_key) ||
    strField(rec["idempotency-key"])
  ).trim();

  if (!owner) return { error: "missing owner" };
  if (!repo) return { error: "missing repo" };
  if (number == null || !Number.isFinite(number) || number <= 0) return { error: "missing number" };
  if (!commit) return { error: "missing commit" };
  if (!kick) return { error: "missing kick" };
  return { owner, repo, number, commit, kick, idempotencyKey };
}

/** Current reason of a terminal row: the publish reason, else the error text. */
function terminalReasonOf(row: { resultReason: string | null; error: string | null }): string {
  return (row.resultReason ?? row.error ?? "").trim();
}

/**
 * Failing-verdict reason for a succeeded review row. A review that ran fine
 * but published a failure trailer (`<!-- jumi-check: failure; ... -->`) is a
 * successful job, so `terminalReasonOf` is empty; the kick id is the verdict
 * description instead. Returns undefined for success trailers, incomplete
 * reviews, and empty markdown. With the row's record the view derives the
 * same description from the record; without one the text parses unchanged.
 */
export function failingVerdictReasonFromMarkdown(
  markdown: string | null | undefined,
  record?: ReviewRecord | null
): string | undefined {
  if (!markdown && !record) return undefined;
  const view = reviewVerdictView({ markdown, record });
  if (view.incomplete) return undefined;
  if (view.state !== "failure") return undefined;
  const reason = view.description.trim();
  return reason !== "" ? reason : undefined;
}

/** True for a succeeded review row whose published verdict failed. */
export function isFailingVerdictRow(row: {
  state: string;
  resultMarkdown: string | null;
  resultJson?: ReviewRecord | null;
}): boolean {
  return (
    row.state === "succeeded" &&
    failingVerdictReasonFromMarkdown(row.resultMarkdown, row.resultJson ?? undefined) !== undefined
  );
}

/**
 * Kick id for a terminal review row: the failing-verdict description for a
 * succeeded failure-verdict row, else the publish reason / error text.
 */
export function kickReasonOf(row: {
  state: string;
  resultReason: string | null;
  error: string | null;
  resultMarkdown: string | null;
  resultJson?: ReviewRecord | null;
}): string {
  if (row.state === "succeeded") {
    return failingVerdictReasonFromMarkdown(row.resultMarkdown, row.resultJson ?? undefined) ?? "";
  }
  return terminalReasonOf(row);
}

/** Terminal rows eligible for a same-commit requeue, including failing verdicts. */
export function isKickableReviewRow(row: {
  state: string;
  resultMarkdown: string | null;
  resultJson?: ReviewRecord | null;
}): boolean {
  return isKickableTerminalState(row.state) || isFailingVerdictRow(row);
}

export interface ReopenKickRequest {
  owner: string;
  repo: string;
  number: number;
  kick: string;
  /** Idempotency key from header or body. Empty means no dedupe. */
  idempotencyKey: string;
}

/** Raw kick id without requiring a commit: used to route to the reopen path. */
export function rawKickIdOf(body: unknown): string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "";
  const rec = body as Record<string, unknown>;
  return (
    strField(rec.kick) ||
    strField(rec.kickId) ||
    strField(rec.kick_id) ||
    strField(rec.id) ||
    strField(rec.reason)
  ).trim();
}

/**
 * Parse a reopen kick body. The actor is never read here: it always comes
 * from the edge identity. Commit is ignored: the reopen wake never inserts
 * a job, so there is no commit to match.
 */
export function parseReopenKickBody(
  body: unknown,
  headerIdempotencyKey: string
): ReopenKickRequest | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "expected a JSON object" };
  }
  const rec = body as Record<string, unknown>;
  const owner = strField(rec.owner).trim();
  const repo = strField(rec.repo).trim();
  const number = numField(rec.number) ?? numField(rec.prNumber) ?? numField(rec.pr_number) ?? numField(rec.issueNumber);
  const kick = rawKickIdOf(rec);
  const idempotencyKey = (
    headerIdempotencyKey ||
    strField(rec.idempotencyKey) ||
    strField(rec.idempotency_key) ||
    strField(rec["idempotency-key"])
  ).trim();

  if (!owner) return { error: "missing owner" };
  if (!repo) return { error: "missing repo" };
  if (number == null || !Number.isFinite(number) || number <= 0) return { error: "missing number" };
  if (!kick) return { error: "missing kick" };
  if (!isReopenKickId(kick)) return { error: "not a reopen kick" };
  return { owner, repo, number, kick, idempotencyKey };
}

export interface ImplementKickRequest {
  owner: string;
  repo: string;
  number: number;
  kick: string;
  /** Idempotency key from header or body. Empty means no dedupe. */
  idempotencyKey: string;
}

/**
 * Parse an implement kick body. The actor is never read here: it always
 * comes from the edge identity. Commit is ignored: the implement wake
 * requeues by issue identity and never opens a pull request.
 */
export function parseImplementKickBody(
  body: unknown,
  headerIdempotencyKey: string
): ImplementKickRequest | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "expected a JSON object" };
  }
  const rec = body as Record<string, unknown>;
  const owner = strField(rec.owner).trim();
  const repo = strField(rec.repo).trim();
  const number = numField(rec.number) ?? numField(rec.prNumber) ?? numField(rec.pr_number) ?? numField(rec.issueNumber);
  const kick = rawKickIdOf(rec);
  const idempotencyKey = (
    headerIdempotencyKey ||
    strField(rec.idempotencyKey) ||
    strField(rec.idempotency_key) ||
    strField(rec["idempotency-key"])
  ).trim();

  if (!owner) return { error: "missing owner" };
  if (!repo) return { error: "missing repo" };
  if (number == null || !Number.isFinite(number) || number <= 0) return { error: "missing number" };
  if (!kick) return { error: "missing kick" };
  if (!isImplementKickId(kick)) return { error: "not an implement kick" };
  return { owner, repo, number, kick, idempotencyKey };
}

export interface StuckKickRequest {
  owner: string;
  repo: string;
  number: number;
  kick: string;
  /** Idempotency key from header or body. Empty means no dedupe. */
  idempotencyKey: string;
  /** Skip-latch reason the board item showed at confirmation time, when sent. */
  expectedSkipReason?: string;
  /** Skip-latch generation the board item showed at confirmation time, when sent. */
  expectedGeneration?: number;
}

/**
 * Parse a stuck-latch kick body. The actor is never read here: it always
 * comes from the edge identity. Commit is ignored: the wake requeues a
 * follow-up by issue identity against the open closer and never opens a
 * second pull request.
 */
export function parseStuckKickBody(body: unknown, headerIdempotencyKey: string): StuckKickRequest | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "expected a JSON object" };
  }
  const rec = body as Record<string, unknown>;
  const owner = strField(rec.owner).trim();
  const repo = strField(rec.repo).trim();
  const number = numField(rec.number) ?? numField(rec.prNumber) ?? numField(rec.pr_number) ?? numField(rec.issueNumber);
  const kick = rawKickIdOf(rec);
  const idempotencyKey = (
    headerIdempotencyKey ||
    strField(rec.idempotencyKey) ||
    strField(rec.idempotency_key) ||
    strField(rec["idempotency-key"])
  ).trim();

  if (!owner) return { error: "missing owner" };
  if (!repo) return { error: "missing repo" };
  if (number == null || !Number.isFinite(number) || number <= 0) return { error: "missing number" };
  if (!kick) return { error: "missing kick" };
  if (!isStuckKickId(kick)) return { error: "not a stuck kick" };
  const expectedSkipReason = strField(rec.expectedSkipReason).trim() || strField(rec.expected_skip_reason).trim();
  const expectedGenerationRaw = numField(rec.expectedGeneration) ?? numField(rec.expected_generation);
  return {
    owner,
    repo,
    number,
    kick,
    idempotencyKey,
    ...(expectedSkipReason !== "" ? { expectedSkipReason } : {}),
    ...(expectedGenerationRaw !== undefined && expectedGenerationRaw >= 0
      ? { expectedGeneration: expectedGenerationRaw }
      : {}),
  };
}
