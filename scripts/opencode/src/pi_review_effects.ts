import type { Check, Comment, PullReview } from "./ports.ts";
import type { ReviewApi } from "./review.ts";
import { CHECK_CONTEXT as REVIEW_CHECK_CONTEXT } from "./review.ts";
import { isReviewLimitWaitDescription } from "./review_limit_wait.ts";
import { errorMessage } from "./util/error.ts";

/** Verdict status context shared with `review.ts` (`CHECK_CONTEXT`). */
const PI_RECOVERY_STATUS_CONTEXT = REVIEW_CHECK_CONTEXT;

/** Placeholder description for the running status; never acknowledges a final verdict. */
const RUNNING_STATUS_DESCRIPTION = "Jumi review is running";

export function markerFor(owner: string, repo: string, prNumber: number): string {
  return `<!-- jumi-review:${owner}/${repo}#${prNumber} -->`;
}

function loginEquals(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  return a.toLowerCase() === b.toLowerCase();
}

export const REVIEWED_COMMIT_RE = /Reviewed commit:\s*`([0-9a-fA-F]{7,40})`/;
export const ROW_MARKER_RE = /<!--\s*jumi-review-row:\s*([^\s>]+)\s*-->/;
const ROW_TARGET_RE = /#jumi-review-row-([^\s#&]+)\s*$/;
export const CHECK_STATE_RE = /<!--\s*jumi-check:\s*(success|failure)(?:\s*;\s*(?:(?!-->).)*?)?\s*-->/i;

function reviewedHeadOf(body: string): string | undefined {
  const match = REVIEWED_COMMIT_RE.exec(body);
  return match?.[1];
}

function checkStateOf(body: string): "success" | "failure" | undefined {
  const match = CHECK_STATE_RE.exec(body);
  if (!match) return undefined;
  return match[1]?.toLowerCase() === "success" ? "success" : "failure";
}

/** True for pending (unsubmitted) Gitea/GitHub reviews; never a top-level verdict. */
function isPendingReview(review: PullReview): boolean {
  const blob = `${review.state ?? ""} ${review.type ?? ""}`.toLowerCase();
  return blob.includes("pending");
}

function verdictBodyAttribution(opts: {
  body: string;
  marker: string;
  headSha: string;
  botUsername: string;
  login: string | undefined;
  runner: string | null | undefined;
  expectedState: "success" | "failure" | undefined;
  rowId: number | string;
}): "match" | "mismatch" | "none" {
  if (!opts.body.includes(opts.marker)) return "none";
  const rowMatch = ROW_MARKER_RE.exec(opts.body);
  if (!rowMatch || rowMatch[1] !== String(opts.rowId)) return "none";
  const head = reviewedHeadOf(opts.body);
  if (!head || head !== opts.headSha) return "none";
  if (!loginEquals(opts.login, opts.botUsername)) return "none";
  // Another author's artifact never acknowledges: the login check above
  // already rejects it; an empty body or a marker-only container also fails
  // the header/trailer checks below.
  if (!opts.body.includes("### Jumi review")) return "none";
  if (opts.runner) {
    if (!opts.body.includes(opts.runner)) return "none";
  } else {
    // Without runner attribution the artifact is ambiguous: historical rows
    // lacking the new evidence must not claim it. Require the runner stamp
    // line to be present in some form is too strict for old bodies, so
    // instead require an exact finding trail? Conservative: do not claim.
    return "none";
  }
  const state = checkStateOf(opts.body);
  if (opts.expectedState !== undefined) {
    if (state !== opts.expectedState) return "mismatch";
  } else if (state === undefined) {
    return "none";
  }
  return "match";
}

/**
 * Recognize the top-level verdict attributable to this exact logical review.
 * Reads both submitted pull reviews and fallback issue comments; either form
 * satisfies the verdict effect. Returns undefined when the effect is known
 * to be missing. Throws when the forge read is inconclusive so callers make
 * no blind POST.
 */
export async function findPiRecoveryVerdict(opts: {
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
  let mismatched = false;
  for (const review of reviews ?? []) {
    if (!review || review.dismissed) continue;
    if (isPendingReview(review)) continue;
    const body = typeof review.body === "string" ? review.body : (review.content ?? "");
    if (!body) continue;
    const verdict = verdictBodyAttribution({
      body,
      marker,
      headSha: opts.headSha,
      botUsername: opts.botUsername,
      login: review.user?.login,
      runner: opts.runner,
      expectedState: opts.expectedState,
      rowId: opts.rowId,
    });
    if (verdict === "match") return { kind: "review", id: review.id };
    if (verdict === "mismatch") mismatched = true;
  }
  for (const comment of comments ?? []) {
    const body = comment.body ?? "";
    if (!body) continue;
    const verdict = verdictBodyAttribution({
      body,
      marker,
      headSha: opts.headSha,
      botUsername: opts.botUsername,
      login: comment.user?.login,
      runner: opts.runner,
      expectedState: opts.expectedState,
      rowId: opts.rowId,
    });
    if (verdict === "match") return { kind: "comment", id: comment.id };
    if (verdict === "mismatch") mismatched = true;
  }
  if (mismatched && opts.expectedState !== undefined) {
    throw new Error(
      `pi recovery withholds writes for row ${opts.rowId}: attributable verdict state differs from ${opts.expectedState}`
    );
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
 * `expectedReason` may list several attributable descriptions (the
 * pending-hold forms policy drift can swap): a status matches when its
 * description is one of them, and a row-attributable status matching
 * none of them still withholds via the mismatch throw below.
 * Throws when the status read is inconclusive.
 */
export async function findPiRecoveryStatus(opts: {
  api: ReviewApi;
  owner: string;
  repo: string;
  headSha: string;
  expectedState: "success" | "failure" | "pending" | undefined;
  expectedReason: string | readonly string[] | undefined;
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
  const wantDescriptions =
    opts.expectedReason === undefined
      ? undefined
      : typeof opts.expectedReason === "string"
        ? [opts.expectedReason]
        : opts.expectedReason;
  let mismatched = false;
  for (const status of mine) {
    const state = (status.state ?? status.status ?? "") as string;
    if (!state) continue;
    // A pending CI/running status never acknowledges a verdict; a pending
    // merge-hold status does when it is the expected posted state for this
    // exact row (row-target attribution below still applies).
    if (state === "pending" && opts.expectedState !== "pending") continue;
    const description = (status.description ?? "").trim();
    if (description === RUNNING_STATUS_DESCRIPTION) continue;
    // A limit-wait pending is a queue notice, never a verdict or a hold:
    // recovery must not claim it, mismatch on it, or let it shadow the
    // row's committed hold/verdict status behind it.
    if (isReviewLimitWaitDescription(description)) continue;
    const target = (status.target_url ?? "").trim();
    const rowFragment = ROW_TARGET_RE.exec(target)?.[1];
    if (rowFragment !== wantRowId) continue;
    if (opts.expectedState !== undefined && state !== opts.expectedState) {
      mismatched = true;
      continue;
    }
    if (wantDescriptions === undefined) continue;
    if (!wantDescriptions.includes(description)) {
      mismatched = true;
      continue;
    }
    return status;
  }
  if (mismatched && opts.expectedState !== undefined && wantDescriptions !== undefined) {
    throw new Error(
      `pi recovery withholds writes for row ${opts.rowId}: attributable status differs from expected ${opts.expectedState}`
    );
  }
  return undefined;
}
