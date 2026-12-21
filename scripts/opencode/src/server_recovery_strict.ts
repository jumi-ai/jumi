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
  const { findPreviousReview, isResolvedByBot, selectEligibleReviewCandidates } = await import("./review_delta.ts");
  const { countDistinctModelRounds } = await import("./review_findings.ts");
  const { commitMatchesHead, parseReviewedCommitSha } = await import("./followup.ts");
  const { CHECK_STATE_RE, REVIEWED_COMMIT_RE, ROW_MARKER_RE, markerFor } = await import("./pi_review_effects.ts");
  const { needsSingleFilePath, prepareReviewComment, singleFilePathFromFiles } = await import("./review_effective.ts");
  const { findingFingerprint, parseReviewFindings } = await import("./verdict.ts");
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

  // The immediately preceding eligible review, from the shared
  // `findPreviousReview` selector over the history with this row's own
  // top-level effect removed. TopItem indices stay in the unfiltered
  // lists (own review/comment items above use those too) so
  // `compareTopItems` tie-breaks compare like with like.
  const eligibleCandidates = selectEligibleReviewCandidates({
    comments: filteredComments,
    reviews: filteredReviews,
    botUsername,
    marker,
  });
  const eligibleReviewIds = new Set<number>();
  for (const candidate of eligibleCandidates) {
    if (candidate.kind === "review" && typeof candidate.id === "number") eligibleReviewIds.add(candidate.id);
  }
  const precedingCandidate = [...eligibleCandidates].sort((a, b) => timeOf(a.at) - timeOf(b.at)).at(-1);
  const preceding: TopItem | undefined = precedingCandidate
    ? {
        kind: precedingCandidate.kind,
        id: precedingCandidate.id,
        at: precedingCandidate.at,
        atMs: atMsOf(precedingCandidate.at),
        index:
          precedingCandidate.review !== undefined
            ? reviews.indexOf(precedingCandidate.review)
            : precedingCandidate.comment !== undefined
              ? comments.indexOf(precedingCandidate.comment)
              : precedingCandidate.index,
      }
    : undefined;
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
    // Conclusive earlier-round evidence is decided before any
    // ambiguous-attribution withholding below. A same-head re-review row
    // (a new row for the same head after a failed row) may repeat one
    // finding from the previous same-head round's inline batch but not
    // another; that batch was posted before the previous round's verdict
    // (the preceding eligible review) and predates this row on the same
    // head. Ordering/window/head evidence therefore conclusively keeps
    // such a container in the history however mixed, dismissed or
    // non-empty it is, instead of withholding as ambiguous. Only
    // containers that remain plausibly this row's reach the withholding
    // branches below.
    const containerItem: TopItem = {
      kind: "review",
      id: reviewId,
      at: reviewAt(containerReview),
      atMs: atMsOf(reviewAt(containerReview)),
      index: container.index,
    };
    const afterPreceding = preceding === undefined ? 1 : compareTopItems(containerItem, preceding);
    const relevantSiblings = (inlinesByReviewId.get(reviewId) ?? []).filter(
      (sibling) =>
        loginEquals(sibling.user?.login, botUsername) &&
        !isResolvedByBot(sibling, botUsername) &&
        (sibling.body ?? "").includes(marker)
    );
    const headValues = [containerReview.commit_id, ...relevantSiblings.map((sibling) => sibling.commit_id)].filter(
      (value): value is string => typeof value === "string" && value.trim() !== ""
    );
    const matchingHead = headValues.some((value) => commitMatchesHead(value, row.headSha));
    const mismatchingHead = headValues.some((value) => !commitMatchesHead(value, row.headSha));
    // Head evidence present and unanimously for another head conclusively
    // makes this an earlier round's container, whatever the window says:
    // it stays in the history under ordinary eligibility.
    if (mismatchingHead && !matchingHead) continue;
    // Ordering before `preceding` alone never proves an earlier round:
    // `preceding` is merely the latest eligible review across the whole
    // pull, so this row's own inline batch also sits before a later
    // verdict of its own published without the per-row marker, or before
    // a stale older-head verdict that landed after the batch. The keep
    // therefore also requires positive evidence that `preceding` is a
    // distinct round the container can belong to: a different row marker
    // (never this row's, never an unmarked verdict this row may have
    // published itself) and a reviewed SHA matching the container head.
    // Without both, the container falls through to the window/head/shape
    // attribution below instead of becoming a previous finding a later
    // round-three derivation would treat as a repeat.
    const precedingRowValue = precedingCandidate ? ROW_MARKER_RE.exec(precedingCandidate.body)?.[1] : undefined;
    const precedingIsDistinctRound = precedingRowValue !== undefined && precedingRowValue !== String(row.id);
    const precedingMatchesContainerHead =
      precedingCandidate !== undefined &&
      headValues.some(
        (value) => commitMatchesHead(value, precedingCandidate.sha) || commitMatchesHead(precedingCandidate.sha, value)
      );
    if (afterPreceding !== null && afterPreceding < 0 && precedingIsDistinctRound && precedingMatchesContainerHead) {
      continue;
    }
    // Positive window evidence: predating this row conclusively makes the
    // container an earlier round's, so it stays in the history under
    // ordinary eligibility.
    if (containerItem.atMs !== null && rowCreatedAtMs !== null && containerItem.atMs < rowCreatedAtMs) continue;
    if (ownTopItem !== undefined) {
      const beforeOwn = compareTopItems(containerItem, ownTopItem);
      if (beforeOwn !== null && beforeOwn > 0) continue;
    }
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
    // the immediately preceding eligible review, its creation falls
    // inside this row's own window (at or after the row was created), and
    // it carries positive head ownership: the container's `commit_id` or
    // every sibling inline's `commit_id` is this row's head, stamped by
    // `postPullReview` at publication. The window alone cannot prove
    // ownership: a row leased for an older head keeps running after a
    // push enqueues this row for a newer head and may post its inline
    // batch inside this row's window, and ordering after the preceding
    // review alone cannot either: an earlier round that posted its
    // inline batch and then left no eligible verdict (the verdict POST
    // failed, or it was later dismissed) leaves exactly such a pure
    // container after the preceding review. Excluding either would drop
    // a repeated finding from the previous findings, wrongly
    // downgrading round three to advisory success.
    let impure = false;
    for (const sibling of relevantSiblings) {
      const siblingFingerprint = inlineFingerprint(sibling);
      if (siblingFingerprint === undefined || !currentFingerprints.has(siblingFingerprint)) impure = true;
    }
    if (impure) {
      if (inlineAttributionMaterial) withhold("empty review container mixes findings this row does not publish");
      continue;
    }
    if (afterPreceding === null && inlineAttributionMaterial) {
      withhold("empty review container cannot be ordered against the preceding review");
    }
    // A missing container time or row creation time cannot establish
    // ownership when the attribution is material.
    if (containerItem.atMs === null || rowCreatedAtMs === null) {
      if (inlineAttributionMaterial) {
        withhold("empty review container creation cannot be placed inside this row's window");
      }
      continue;
    }
    // A cross-kind pair (fallback comment verdict) with equal or absent
    // timestamps cannot be ordered against `ownTopItem` directly; purity,
    // position after the preceding review and the creation window still
    // establish ownership here, because the next eligible verdict is this
    // row's and a later distinct round reuses these fingerprints instead
    // of reposting them.
    // No positive head ownership (every `commit_id` missing) or
    // contradictory head evidence (some `commit_id` for this head, some
    // for another) cannot establish that this row first published the
    // container when the attribution is material.
    if (!matchingHead || mismatchingHead) {
      if (inlineAttributionMaterial) {
        withhold("empty review container has no positive ownership of this row's head");
      }
      continue;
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
  // same-head reviews with identical text stay distinct). A candidate
  // without a row marker (a legacy republication) carries no identity, so
  // `countDistinctModelRounds` keys it by its normalized body: identical
  // marker-less republishes are retries of one round and collapse, as on
  // the fresh path, instead of inflating the third-review round. Empty
  // containers, carries and comments without a completed trailer add no
  // round (enforced by `countDistinctModelRounds`).
  const candidates: ModelPublicationCandidate[] = [];
  const identityOf = (body: string): string | undefined => {
    const rowValue = ROW_MARKER_RE.exec(body)?.[1];
    return rowValue !== undefined ? `row:${rowValue}` : undefined;
  };
  for (const comment of filteredComments) {
    const body = comment.body ?? "";
    if (!body.includes(marker) || !loginEquals(comment.user?.login, botUsername)) continue;
    const sha = parseReviewedCommitSha(body);
    if (!sha) {
      if (CHECK_STATE_RE.test(body)) {
        throw new Error(`completed bot comment ${comment.id} has no reviewed SHA for row ${row.id}`);
      }
      continue;
    }
    candidates.push({
      body,
      sha,
      identity: identityOf(body),
    });
  }
  for (const review of filteredReviews) {
    if (review.dismissed || isPendingReview(review)) continue;
    const body = review.body ?? review.content ?? "";
    if (!body.includes(marker) || !loginEquals(review.user?.login, botUsername)) continue;
    const sha = parseReviewedCommitSha(body) ?? review.commit_id;
    if (!sha) {
      if (CHECK_STATE_RE.test(body)) {
        throw new Error(`completed bot review ${review.id} has no reviewed SHA for row ${row.id}`);
      }
      continue;
    }
    candidates.push({
      body,
      sha,
      identity: identityOf(body),
    });
  }

  return {
    ...(previous ? { previousFindings: [...(previous.findings ?? [])] } : {}),
    reviewRound: countDistinctModelRounds(candidates) + 1,
  };
}
