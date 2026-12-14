/**
 * Idempotent top-level verdict + status recovery for Gitea Pi model reviews
 * (jumi#1218).
 *
 * A completed Pi review can reach the forge before Jumi holds a durable
 * result: a lost POST response or an interrupted settlement leaves a visible
 * verdict while the row retries publication or inference. This module makes
 * the accepted outcome durable first (callers persist before any forge
 * write) and lets a later recovery reuse that outcome, publishing only the
 * effects that are still missing.
 *
 * Scope is deliberately narrow:
 * - Gitea Pi model reviews only (`harnessMode === "pi"`, non-GitHub forge).
 *   Legacy and GitHub behavior is untouched.
 * - Top-level verdict (submitted pull review or fallback issue comment) and
 *   its verdict status (`jumi/opencode-review` commit status) only. Inline
 *   handling, carry, worker publication and follow-up decisions are
 *   preserved as-is.
 * - Attribution is strict: marker + exact head SHA + bot author + runner
 *   stamp + matching `jumi-check` state. A pending CI status, an empty
 *   inline container, another author's artifact, or another review's green
 *   status never acknowledges this review. Historical rows without the new
 *   durable evidence stay readable but their ambiguous artifacts are never
 *   claimed.
 * - An unknown forge response alone never authorizes a fallback comment or
 *   another POST: only a confirmed review rejection (self-review) may use
 *   the existing fallback path. When ownership, head, or prior effects
 *   cannot be established, recovery withholds all verdict writes and
 *   handoff, reports the reason, and throws so the existing bounded
 *   reclaim path (expire / bounded retry) applies. Cancellation or a
 *   superseded owner starts no further writes. Already accepted effects
 *   stay on the forge.
 */

import { piRecoveryEffectiveDescription, piRecoveryTruncatedDescription } from "./pi_recovery_expected.ts";
import type { Check, Comment, PullReview } from "./ports.ts";
import type { ReviewApi } from "./review.ts";
import { CHECK_CONTEXT as REVIEW_CHECK_CONTEXT } from "./review.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

/** Verdict status context shared with `review.ts` (`CHECK_CONTEXT`). */
const PI_RECOVERY_STATUS_CONTEXT = REVIEW_CHECK_CONTEXT;

/** Placeholder description for the running status; never acknowledges a final verdict. */
const RUNNING_STATUS_DESCRIPTION = "Jumi review is running";

function markerFor(owner: string, repo: string, prNumber: number): string {
  return `<!-- jumi-review:${owner}/${repo}#${prNumber} -->`;
}

function loginEquals(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  return a.toLowerCase() === b.toLowerCase();
}

const REVIEWED_COMMIT_RE = /Reviewed commit:\s*`([0-9a-fA-F]{7,40})`/;
const ROW_MARKER_RE = /<!--\s*jumi-review-row:\s*([^\s>]+)\s*-->/;
const ROW_TARGET_RE = /#jumi-review-row-([^\s#&]+)\s*$/;
const CHECK_STATE_RE = /<!--\s*jumi-check:\s*(success|failure)(?:\s*;\s*(?:(?!-->).)*?)?\s*-->/i;

function reviewedHeadOf(body: string): string | undefined {
  const match = REVIEWED_COMMIT_RE.exec(body);
  return match?.[1];
}

function checkStateOf(body: string): "success" | "failure" | undefined {
  const match = CHECK_STATE_RE.exec(body);
  if (!match) return undefined;
  return match[1]?.toLowerCase() === "success" ? "success" : "failure";
}

function _checkReasonOf(body: string): string | undefined {
  const match = /<!--\s*jumi-check:\s*(?:success|failure)\s*;\s*((?:(?!-->).)*?)\s*-->/i.exec(body);
  if (!match) return undefined;
  return (match[1] ?? "").trim() || undefined;
}

/** True for pending (unsubmitted) Gitea/GitHub reviews; never a top-level verdict. */
function isPendingReview(review: PullReview): boolean {
  const blob = `${review.state ?? ""} ${review.type ?? ""}`.toLowerCase();
  return blob.includes("pending");
}

/**
 * True when this row is eligible for Pi Gitea verdict/status recovery:
 * a Pi-harness review row with a durable markdown outcome on a non-GitHub
 * forge. Callers pass the effective forge kind (`config.forge`, default
 * gitea). Legacy rows, GitHub rows, and rows without a durable outcome
 * keep the existing paths untouched.
 */
export function isPiGiteaRecoveryRow(
  row: Pick<ReviewJobRecord, "harnessMode" | "resultMarkdown">,
  forgeKind?: string | null
): boolean {
  if ((row.harnessMode ?? "legacy") !== "pi") return false;
  if ((forgeKind ?? "gitea").trim().toLowerCase() === "github") return false;
  if (!row.resultMarkdown) return false;
  return true;
}

export interface PiRecoveryAttribution {
  verdict?: { kind: "review" | "comment"; id: number };
  status?: { id?: number; state: string; description?: string };
}

/**
 * Verify the recovery still owns the row and the row is still leased to the
 * expected publisher. Throws when ownership cannot be established, the
 * lease moved, or a cancel arrived: callers must withhold all verdict
 * writes, report the reason, and use the existing bounded recovery.
 */
export async function assertPiRecoveryOwnership(
  store: ReviewJobStore,
  row: Pick<ReviewJobRecord, "id" | "leasedBy">
): Promise<ReviewJobRecord> {
  let fresh: ReviewJobRecord | undefined;
  try {
    fresh = await store.get(row.id);
  } catch (err) {
    throw new Error(`pi recovery ownership unreadable for row ${row.id}: ${errorMessage(err)}`);
  }
  if (!fresh) throw new Error(`pi recovery ownership unknown for row ${row.id}: row missing`);
  if (fresh.state !== "leased")
    throw new Error(`pi recovery withholds writes for row ${row.id}: row is ${fresh.state}`);
  if (row.leasedBy != null && fresh.leasedBy !== row.leasedBy) {
    throw new Error(`pi recovery withholds writes for row ${row.id}: superseded owner`);
  }
  if (!fresh.leasedBy) throw new Error(`pi recovery withholds writes for row ${row.id}: lease not held`);
  let cancelled = false;
  try {
    cancelled = await store.isCancelRequested(row.id).catch(() => fresh?.cancelRequested ?? false);
  } catch {
    cancelled = fresh.cancelRequested ?? false;
  }
  if (cancelled || fresh.cancelRequested) {
    throw new Error(`pi recovery withholds writes for row ${row.id}: cancel requested`);
  }
  return fresh;
}

/**
 * Verify the PR head still names this review's exact head. Throws when the
 * head moved or the read is inconclusive: the stale publisher must not
 * write. By default also throws when the PR is closed/merged (a pending
 * write needs an open PR). Pass `{ requireOpen: false }` when no write is
 * needed: a merged/closed PR still counts as done when the exact head
 * matches, so both-present recovery reports `posted` after automerge/user
 * merge instead of throwing. Already accepted effects stay on the forge;
 * callers use the existing bounded recovery.
 */
export async function assertPiRecoveryHead(
  api: ReviewApi,
  row: Pick<ReviewJobRecord, "owner" | "repo" | "prNumber" | "headSha" | "id">,
  options?: { requireOpen?: boolean }
): Promise<void> {
  let pr: { head: { sha: string }; state: string; merged?: boolean };
  try {
    pr = await api.getPR(row.owner, row.repo, row.prNumber);
  } catch (err) {
    throw new Error(`pi recovery head unreadable for row ${row.id}: ${errorMessage(err)}`);
  }
  const current = pr.head?.sha;
  if (typeof current !== "string" || !current) {
    throw new Error(`pi recovery head unreadable for row ${row.id}: missing head`);
  }
  if (current !== row.headSha) {
    throw new Error(`pi recovery withholds writes for row ${row.id}: head moved ${row.headSha} -> ${current}`);
  }
  if (options?.requireOpen === false) return;
  const state = (pr as { state?: string }).state;
  const merged = (pr as { merged?: boolean }).merged;
  if (merged === true || (typeof state === "string" && state !== "open")) {
    throw new Error(`pi recovery withholds writes for row ${row.id}: PR is ${merged === true ? "merged" : state}`);
  }
}

function verdictBodyMatches(opts: {
  body: string;
  marker: string;
  headSha: string;
  botUsername: string;
  login: string | undefined;
  runner: string | null | undefined;
  expectedState: "success" | "failure" | undefined;
  rowId: number | string;
}): boolean {
  if (!opts.body.includes(opts.marker)) return false;
  const rowMatch = ROW_MARKER_RE.exec(opts.body);
  if (!rowMatch || rowMatch[1] !== String(opts.rowId)) return false;
  const head = reviewedHeadOf(opts.body);
  if (!head || head !== opts.headSha) return false;
  if (!loginEquals(opts.login, opts.botUsername)) return false;
  // Another author's artifact never acknowledges: the login check above
  // already rejects it; an empty body or a marker-only container also fails
  // the header/trailer checks below.
  if (!opts.body.includes("### Jumi review")) return false;
  const state = checkStateOf(opts.body);
  if (opts.expectedState !== undefined) {
    if (state !== opts.expectedState) return false;
  } else if (state === undefined) {
    return false;
  }
  if (opts.runner) {
    if (!opts.body.includes(opts.runner)) return false;
  } else {
    // Without runner attribution the artifact is ambiguous: historical rows
    // lacking the new evidence must not claim it. Require the runner stamp
    // line to be present in some form is too strict for old bodies, so
    // instead require an exact finding trail? Conservative: do not claim.
    return false;
  }
  return true;
}

/**
 * Recognize the top-level verdict attributable to this exact logical review.
 * Reads both submitted pull reviews and fallback issue comments; either form
 * satisfies the verdict effect. Returns undefined when the effect is known
 * to be missing. Throws when the forge read is inconclusive so callers make
 * no blind POST.
 */
async function findPiRecoveryVerdict(opts: {
  api: ReviewApi;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  botUsername: string;
  runner: string | null | undefined;
  expectedState: "success" | "failure" | undefined;
  rowId: number | string;
}): Promise<{ kind: "review" | "comment"; id: number } | undefined> {
  const marker = markerFor(opts.owner, opts.repo, opts.prNumber);
  let reviews: PullReview[] | undefined;
  try {
    reviews = await opts.api.listPullReviews(opts.owner, opts.repo, opts.prNumber);
  } catch (err) {
    throw new Error(`pi recovery verdict unreadable: ${errorMessage(err)}`);
  }
  let comments: Comment[] | undefined;
  try {
    comments = await opts.api.listIssueComments(opts.owner, opts.repo, opts.prNumber);
  } catch (err) {
    throw new Error(`pi recovery verdict unreadable: ${errorMessage(err)}`);
  }
  for (const review of reviews ?? []) {
    if (!review || review.dismissed) continue;
    if (isPendingReview(review)) continue;
    const body = typeof review.body === "string" ? review.body : (review.content ?? "");
    if (!body) continue;
    if (
      verdictBodyMatches({
        body,
        marker,
        headSha: opts.headSha,
        botUsername: opts.botUsername,
        login: review.user?.login,
        runner: opts.runner,
        expectedState: opts.expectedState,
        rowId: opts.rowId,
      })
    ) {
      return { kind: "review", id: review.id };
    }
  }
  for (const comment of comments ?? []) {
    const body = comment.body ?? "";
    if (!body) continue;
    if (
      verdictBodyMatches({
        body,
        marker,
        headSha: opts.headSha,
        botUsername: opts.botUsername,
        login: comment.user?.login,
        runner: opts.runner,
        expectedState: opts.expectedState,
        rowId: opts.rowId,
      })
    ) {
      return { kind: "comment", id: comment.id };
    }
  }
  return undefined;
}

/**
 * Recognize the verdict status attributable to this exact logical review.
 * Only a `jumi/opencode-review` status on this head with the expected
 * terminal state acknowledges the review. A pending CI status (other
 * context or the running placeholder), another author's artifact (statuses
 * carry no author, so the verdict-body attribution above owns identity),
 * or another review's green status (state/reason mismatch) never matches.
 * Throws when the status read is inconclusive.
 */
async function findPiRecoveryStatus(opts: {
  api: ReviewApi;
  owner: string;
  repo: string;
  headSha: string;
  expectedState: "success" | "failure" | undefined;
  expectedReason: string | undefined;
  rowId: number | string;
}): Promise<Check | undefined> {
  let statuses: Check[] | undefined;
  try {
    statuses = await opts.api.listCommitStatuses(opts.owner, opts.repo, opts.headSha);
  } catch (err) {
    throw new Error(`pi recovery status unreadable: ${errorMessage(err)}`);
  }
  const mine = (statuses ?? []).filter((status) => (status.context ?? "") === PI_RECOVERY_STATUS_CONTEXT);
  if (mine.length === 0) return undefined;
  const wantRowId = String(opts.rowId);
  const wantDescription = opts.expectedReason;
  for (const status of mine) {
    const state = (status.state ?? status.status ?? "") as string;
    if (!state) continue;
    if (opts.expectedState !== undefined && state !== opts.expectedState) continue;
    if (state === "pending") continue;
    const description = (status.description ?? "").trim();
    if (description === RUNNING_STATUS_DESCRIPTION) continue;
    const target = (status.target_url ?? "").trim();
    const rowFragment = ROW_TARGET_RE.exec(target)?.[1];
    if (rowFragment !== wantRowId) continue;
    if (wantDescription === undefined) continue;
    if (description !== wantDescription) continue;
    return status;
  }
  return undefined;
}

/** Single-file path for `L<n>:` findings; undefined keeps today's counting exactly. */
async function singleFilePathForRecovery(
  api: ReviewApi,
  owner: string,
  repo: string,
  prNumber: number,
  markdown: string
): Promise<string | undefined> {
  let needs = false;
  for (const original of markdown.split(/\r?\n/)) {
    const line = original.trim().replace(/^(?:[-*]|\d+\.)\s+/, "");
    if (/^L\d+:\s+\S/.test(line)) {
      needs = true;
      break;
    }
  }
  if (!needs) return undefined;
  try {
    const files = await api.getPRFiles(owner, repo, prNumber);
    const names = [...new Set(files.map((file) => file.filename).filter((name) => typeof name === "string" && name))];
    if (names.length === 1) return names[0];
  } catch {
    /* fail-open: count without the path */
  }
  return undefined;
}

/**
 * Full attribution read for one logical Pi review on one exact head.
 * Throws on any inconclusive read so callers withhold blind POSTs.
 */
export async function readPiRecoveryAttribution(opts: {
  api: ReviewApi;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  botUsername: string;
  runner: string | null | undefined;
  markdown: string;
  rowId: number | string;
  previousFindings?: readonly string[];
  reviewRound?: number;
}): Promise<PiRecoveryAttribution> {
  const singleFilePath = await singleFilePathForRecovery(opts.api, opts.owner, opts.repo, opts.prNumber, opts.markdown);
  const effective = piRecoveryEffectiveDescription({
    markdown: opts.markdown,
    ...(opts.previousFindings ? { previousFindings: opts.previousFindings } : {}),
    ...(opts.reviewRound !== undefined ? { reviewRound: opts.reviewRound } : {}),
    ...(singleFilePath ? { singleFilePath } : {}),
  });
  const expectedTruncated = piRecoveryTruncatedDescription(effective.reason);
  const verdict = await findPiRecoveryVerdict({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    prNumber: opts.prNumber,
    headSha: opts.headSha,
    botUsername: opts.botUsername,
    runner: opts.runner,
    expectedState: effective.state,
    rowId: opts.rowId,
  });
  const status = await findPiRecoveryStatus({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    headSha: opts.headSha,
    expectedState: effective.state,
    expectedReason: expectedTruncated,
    rowId: opts.rowId,
  });
  const out: PiRecoveryAttribution = {};
  if (verdict) out.verdict = verdict;
  if (status)
    out.status = {
      ...(status.id !== undefined ? { id: status.id } : {}),
      state: String(status.state ?? status.status ?? ""),
      ...(status.description !== undefined ? { description: status.description } : {}),
    };
  return out;
}
