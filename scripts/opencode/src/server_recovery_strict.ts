import type { InlineComment, PullReview } from "./ports.ts";
import type { ReviewApi } from "./review.ts";
import type { ModelPublicationCandidate } from "./review_findings.ts";
import type { ReviewJobRecord } from "./review_jobs.ts";
import { loginEquals } from "./util/login.ts";

// Strict advisory-history reconstruction for Pi recovery with no usable
// saved outcome (jumi#1443), split from `server_recovery.ts` for the
// file-size ratchet. The recovering row's own verdict/inlines are excluded
// by row/container attribution, separate same-head reviews are preserved,
// and material attribution that cannot be established throws.

const REVIEWED_COMMIT_RE = /Reviewed commit:\s*`([0-9a-fA-F]{7,40})`/;
const ROW_MARKER_RE = /<!--\s*jumi-review-row:\s*([^\s>]+)\s*-->/;
const CHECK_TRAILER_RE = /<!--\s*jumi-check:\s*(?:success|failure)(?:\s*;\s*(?:(?!-->).)*?)?\s*-->/i;

function markerFor(owner: string, repo: string, prNumber: number): string {
  return `<!-- jumi-review:${owner}/${repo}#${prNumber} -->`;
}

function timeOf(at: string): number {
  const parsed = Date.parse(at);
  return Number.isFinite(parsed) ? parsed : 0;
}

function atMsOf(at: string): number | null {
  const parsed = Date.parse(at);
  return Number.isFinite(parsed) ? parsed : null;
}

/** One top-level forge artifact (review or comment) in list/timestamp order. */
interface TopItem {
  kind: "review" | "comment";
  id?: number;
  at: string;
  atMs: number | null;
  index: number;
}

function reviewAt(review: PullReview): string {
  return review.submitted_at ?? review.updated_at ?? review.created_at ?? "";
}

function isPendingReview(review: PullReview): boolean {
  const blob = `${review.state ?? ""} ${review.type ?? ""}`.toLowerCase();
  return blob.includes("pending");
}

/** Mirrors `review_delta.isResolvedByBot`: a thread Jumi closed itself. */
function isResolvedByBot(inline: InlineComment, botUsername: string): boolean {
  const slug = (login: string) => login.toLowerCase().replace(/\[bot\]$/, "");
  const resolver = inline.resolver?.login;
  if (!resolver) return inline.resolved === true;
  return slug(resolver) === slug(botUsername);
}

/**
 * Order two top-level artifacts. Distinct timestamps win; otherwise the
 * position inside its own forge list decides (reviews compare with
 * reviews, comments with comments). Cross-kind pairs with equal or absent
 * timestamps are incomparable (null) here; the caller decides whether the
 * surrounding evidence still establishes the order.
 */
function compareTopItems(a: TopItem, b: TopItem): number | null {
  if (a.atMs !== null && b.atMs !== null && a.atMs !== b.atMs) return Math.sign(a.atMs - b.atMs);
  if (a.kind === b.kind) return Math.sign(a.index - b.index) || 0;
  return null;
}

export async function resolveStrictAdvisoryInputs(
  api: ReviewApi,
  row: ReviewJobRecord,
  botUsername: string
): Promise<{ previousFindings?: string[]; reviewRound?: number }> {
  const marker = markerFor(row.owner, row.repo, row.prNumber);
  // Earliest instant this row could have published anything: its creation.
  // A separate empty-body inline container created before it belongs to an
  // earlier round (whose verdict may have failed or been dismissed, leaving
  // no eligible review of its own), never to this row (jumi#1443).
  const rowCreatedAtMs =
    typeof row.createdAt === "number" && Number.isFinite(row.createdAt) && row.createdAt > 0 ? row.createdAt : null;
  const comments = await api.listIssueComments(row.owner, row.repo, row.prNumber);
  const reviews = await api.listPullReviews(row.owner, row.repo, row.prNumber);
  const inlines = await api.listPullReviewComments(row.owner, row.repo, row.prNumber, reviews);
  if (!Array.isArray(comments) || !Array.isArray(reviews) || !Array.isArray(inlines)) {
    throw new Error("forge history list unavailable");
  }
  const { findPreviousReview } = await import("./review_delta.ts");
  const { countDistinctModelRounds } = await import("./review_findings.ts");
  const { isJumiPullReviewWriteup, isJumiReviewSticky, parseReviewedCommitSha } = await import("./followup.ts");
  const { needsSingleFilePath, prepareReviewComment, singleFilePathFromFiles } = await import("./review_effective.ts");
  const { findingFingerprint, parseReviewFindings } = await import("./verdict.ts");

  // The recovering row's own top-level effect, identified exactly like the
  // verdict recognition in `pi_review_effects.ts`: bot author, repository
  // marker, this row's marker, the full reviewed SHA, the runner stamp and
  // the review header. A copied marker on another author's artifact never
  // establishes ownership; a distinct same-head review carries a different
  // row marker (or none) and stays in the history.
  const isOwnTop = (body: string, login: string | undefined): boolean => {
    if (!loginEquals(login, botUsername)) return false;
    if (!body.includes(marker)) return false;
    if (ROW_MARKER_RE.exec(body)?.[1] !== String(row.id)) return false;
    const head = REVIEWED_COMMIT_RE.exec(body)?.[1];
    if (!head || head.toLowerCase() !== row.headSha.toLowerCase()) return false;
    if (!body.includes("### Jumi review")) return false;
    const runner = row.resultRunner;
    if (runner && !body.includes(runner)) return false;
    return true;
  };

  const ownTopReviewIds = new Set<number>();
  const ownItems: TopItem[] = [];
  reviews.forEach((review, index) => {
    const body = review.body ?? review.content ?? "";
    if (isOwnTop(body, review.user?.login)) {
      if (typeof review.id === "number") ownTopReviewIds.add(review.id);
      ownItems.push({ kind: "review", id: review.id, at: reviewAt(review), atMs: atMsOf(reviewAt(review)), index });
    }
  });
  comments.forEach((comment, index) => {
    const body = comment.body ?? "";
    if (isOwnTop(body, comment.user?.login)) {
      const at = comment.updated_at || comment.created_at || "";
      ownItems.push({ kind: "comment", id: comment.id, at, atMs: atMsOf(at), index });
    }
  });
  const filteredComments = comments.filter((comment) => !isOwnTop(comment.body ?? "", comment.user?.login));
  const filteredReviews = reviews.filter(
    (review) => !isOwnTop(review.body ?? review.content ?? "", review.user?.login)
  );

  // The immediately preceding eligible review, mirrored from
  // `findPreviousReview` (comments first, then reviews, stable time sort)
  // over the history with this row's own top-level effect removed.
  const eligible: TopItem[] = [];
  const eligibleReviewIds = new Set<number>();
  filteredComments.forEach((comment) => {
    const body = comment.body ?? "";
    if (!isJumiReviewSticky(comment, botUsername)) return;
    if (!parseReviewedCommitSha(body)) return;
    const at = comment.updated_at || comment.created_at || "";
    eligible.push({ kind: "comment", id: comment.id, at, atMs: atMsOf(at), index: comments.indexOf(comment) });
  });
  filteredReviews.forEach((review) => {
    if (review.dismissed) return;
    if (!isJumiPullReviewWriteup(review, botUsername)) return;
    const body = review.body ?? review.content ?? "";
    if (!parseReviewedCommitSha(body) && !review.commit_id) return;
    const at = reviewAt(review);
    eligible.push({
      kind: "review",
      id: review.id,
      at,
      atMs: atMsOf(at),
      index: reviews.indexOf(review),
    });
    if (typeof review.id === "number") eligibleReviewIds.add(review.id);
  });
  const preceding = [...eligible].sort((a, b) => timeOf(a.at) - timeOf(b.at)).at(-1);
  // `findPreviousReview` folds the open bot inlines into the previous
  // findings only when that preceding review is a pull review; inline
  // attribution is material only in that case.
  const inlineAttributionMaterial = preceding?.kind === "review";

  // Located findings this row publishes: an inline first published by this
  // row carries one of these fingerprints. A reused earlier inline carries
  // the same fingerprint too, which is why the container evidence below,
  // not the fingerprint, decides exclusion.
  const prepared = prepareReviewComment(row.resultMarkdown ?? "");
  let singleFilePath: string | undefined;
  if (needsSingleFilePath(prepared.cleanComment)) {
    const files = await api.getPRFiles(row.owner, row.repo, row.prNumber);
    singleFilePath = singleFilePathFromFiles(row.resultMarkdown ?? "", files);
  }
  const currentFingerprints = new Set(
    parseReviewFindings(prepared.cleanComment, { singleFilePath }).map((finding) =>
      findingFingerprint(finding.path, finding.body)
    )
  );
  const inlineFingerprint = (inline: InlineComment): string | undefined => {
    if (!inline.path || !(inline.body ?? "").includes(marker)) return undefined;
    return findingFingerprint(inline.path, inline.body ?? "");
  };
  const inlinesByReviewId = new Map<number, InlineComment[]>();
  for (const inline of inlines) {
    const reviewId = inline.pull_request_review_id;
    if (typeof reviewId !== "number") continue;
    const group = inlinesByReviewId.get(reviewId) ?? [];
    group.push(inline);
    inlinesByReviewId.set(reviewId, group);
  }
  const reviewsById = new Map(reviews.map((review, index) => [review.id, { review, index }]));
  const ownTopItem =
    ownItems.find((item) => item.kind === "review") ?? ownItems.find((item) => item.kind === "comment");

  const ownInlineIds = new Set<number>();
  for (const inline of inlines) {
    if (!loginEquals(inline.user?.login, botUsername)) continue;
    if (isResolvedByBot(inline, botUsername)) continue;
    const fingerprint = inlineFingerprint(inline);
    if (fingerprint === undefined || !currentFingerprints.has(fingerprint)) continue;
    // A bot inline carrying a current finding that is not folded into the
    // previous findings (no preceding pull review) cannot change the
    // derivation, so its attribution is immaterial. When it is material,
    // only container evidence can prove this row first published it.
    const withhold = (why: string): never => {
      throw new Error(`inline ${inline.id} attribution ambiguous (${why}) for row ${row.id}`);
    };
    const reviewId = inline.pull_request_review_id;
    if (typeof reviewId !== "number" || !Number.isFinite(reviewId)) {
      if (inlineAttributionMaterial) withhold("no review container");
      continue;
    }
    if (ownTopReviewIds.has(reviewId)) {
      ownInlineIds.add(inline.id);
      continue;
    }
    if (eligibleReviewIds.has(reviewId)) continue;
    const container = reviewsById.get(reviewId);
    if (!container) {
      if (inlineAttributionMaterial) withhold("review container missing from the review list");
      continue;
    }
    const containerReview = container.review;
    if (containerReview.dismissed || isPendingReview(containerReview)) {
      if (inlineAttributionMaterial) withhold("review container is dismissed or pending");
      continue;
    }
    if (!loginEquals(containerReview.user?.login, botUsername)) continue;
    const containerBody = containerReview.body ?? containerReview.content ?? "";
    if (containerBody.trim() !== "") {
      if (inlineAttributionMaterial) withhold("review container is neither this row nor an eligible prior");
      continue;
    }
    // Separate empty-body container (the publisher's inline batch): it is
    // this row's only when every open inline in it is a current finding
    // (a mixed batch belongs to an unidentifiable round), it sits after
    // the immediately preceding eligible review, and its creation falls
    // inside this row's own window (at or after the row was created).
    // Ordering after the preceding review alone does not prove ownership:
    // an earlier round that posted its inline batch and then left no
    // eligible verdict (the verdict POST failed, or it was later dismissed)
    // leaves exactly such a pure container after the preceding review, and
    // excluding it would drop a repeated finding from the previous
    // findings, wrongly downgrading round three to advisory success.
    let impure = false;
    for (const sibling of inlinesByReviewId.get(reviewId) ?? []) {
      if (!loginEquals(sibling.user?.login, botUsername)) continue;
      if (isResolvedByBot(sibling, botUsername)) continue;
      if (!(sibling.body ?? "").includes(marker)) continue;
      const siblingFingerprint = inlineFingerprint(sibling);
      if (siblingFingerprint === undefined || !currentFingerprints.has(siblingFingerprint)) impure = true;
    }
    if (impure) {
      if (inlineAttributionMaterial) withhold("empty review container mixes findings this row does not publish");
      continue;
    }
    const containerItem: TopItem = {
      kind: "review",
      id: reviewId,
      at: reviewAt(containerReview),
      atMs: atMsOf(reviewAt(containerReview)),
      index: container.index,
    };
    const afterPreceding = preceding === undefined ? 1 : compareTopItems(containerItem, preceding);
    if (afterPreceding !== null && afterPreceding < 0) continue;
    if (afterPreceding === null && inlineAttributionMaterial) {
      withhold("empty review container cannot be ordered against the preceding review");
    }
    // Positive window evidence: predating this row conclusively makes the
    // container an earlier round's, so it stays in the history under
    // ordinary eligibility; a missing container time or row creation time
    // cannot establish ownership when the attribution is material.
    if (containerItem.atMs === null || rowCreatedAtMs === null) {
      if (inlineAttributionMaterial) {
        withhold("empty review container creation cannot be placed inside this row's window");
      }
      continue;
    }
    if (containerItem.atMs < rowCreatedAtMs) continue;
    if (ownTopItem !== undefined) {
      const beforeOwn = compareTopItems(containerItem, ownTopItem);
      if (beforeOwn !== null && beforeOwn > 0) continue;
      // A cross-kind pair (fallback comment verdict) with equal or absent
      // timestamps cannot be ordered directly; purity, position after the
      // preceding review and the creation window still establish ownership
      // here, because the next eligible verdict is this row's and a later
      // distinct round reuses these fingerprints instead of reposting them.
    }
    ownInlineIds.add(inline.id);
  }
  const filteredInlines = inlines.filter((inline) => !ownInlineIds.has(inline.id));

  const previous = findPreviousReview({
    comments: filteredComments,
    reviews: filteredReviews,
    inlines: filteredInlines,
    botUsername,
    marker,
  });

  // Distinct completed rounds, excluding this row: identity is the row
  // marker when present (a retry/reclaim of one row collapses, separate
  // same-head reviews with identical text stay distinct), else the forge
  // artifact id. Empty containers, carries and comments without a
  // completed trailer add no round (enforced by `countDistinctModelRounds`).
  const candidates: ModelPublicationCandidate[] = [];
  const identityOf = (body: string, fallback: string): string | undefined => {
    const rowValue = ROW_MARKER_RE.exec(body)?.[1];
    return rowValue !== undefined ? `row:${rowValue}` : fallback || undefined;
  };
  for (const comment of filteredComments) {
    const body = comment.body ?? "";
    if (!body.includes(marker) || !loginEquals(comment.user?.login, botUsername)) continue;
    const sha = parseReviewedCommitSha(body);
    if (!sha) {
      if (CHECK_TRAILER_RE.test(body)) {
        throw new Error(`completed bot comment ${comment.id} has no reviewed SHA for row ${row.id}`);
      }
      continue;
    }
    candidates.push({
      body,
      sha,
      identity: identityOf(body, typeof comment.id === "number" ? `comment:${comment.id}` : ""),
    });
  }
  for (const review of filteredReviews) {
    if (review.dismissed || isPendingReview(review)) continue;
    const body = review.body ?? review.content ?? "";
    if (!body.includes(marker) || !loginEquals(review.user?.login, botUsername)) continue;
    const sha = parseReviewedCommitSha(body) ?? review.commit_id;
    if (!sha) {
      if (CHECK_TRAILER_RE.test(body)) {
        throw new Error(`completed bot review ${review.id} has no reviewed SHA for row ${row.id}`);
      }
      continue;
    }
    candidates.push({
      body,
      sha,
      identity: identityOf(body, typeof review.id === "number" ? `review:${review.id}` : ""),
    });
  }

  return {
    ...(previous ? { previousFindings: [...(previous.findings ?? [])] } : {}),
    reviewRound: countDistinctModelRounds(candidates) + 1,
  };
}
