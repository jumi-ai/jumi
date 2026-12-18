import type { ReviewApi } from "./review.ts";
import type { ModelPublicationCandidate } from "./review_findings.ts";
import type { ReviewJobRecord } from "./review_jobs.ts";

// Split from `server.ts` to keep the file-size ratchet green: saved-outcome
// recovery recomputes the advisory inputs from forge history (excluding the
// already-published body) so a recovery that sees its own result does not
// count it as a previous model round.

/**
 * Fail-open advisory inputs for a saved-outcome recovery: the previous
 * findings and the distinct completed model round count. An unreadable
 * forge list never fails; callers fall back to direct publication.
 */
export async function resolveSavedOutcomeAdvisoryInputs(
  api: ReviewApi,
  row: ReviewJobRecord,
  botUsername: string,
  opts?: { strict?: boolean }
): Promise<{ previousFindings?: string[]; reviewRound?: number }> {
  let previousFindings: string[] | undefined;
  let reviewRound: number | undefined;
  const strict = opts?.strict === true;
  try {
    const marker = `<!-- jumi-review:${row.owner}/${row.repo}#${row.prNumber} -->`;
    const comments = strict
      ? await api.listIssueComments(row.owner, row.repo, row.prNumber)
      : await api.listIssueComments(row.owner, row.repo, row.prNumber).catch(() => []);
    const reviews = strict
      ? await api.listPullReviews(row.owner, row.repo, row.prNumber)
      : await api.listPullReviews(row.owner, row.repo, row.prNumber).catch(() => []);
    const inlines = strict
      ? await api.listPullReviewComments(row.owner, row.repo, row.prNumber, reviews)
      : await api.listPullReviewComments(row.owner, row.repo, row.prNumber, reviews).catch(() => []);
    const { findPreviousReview } = await import("./review_delta.ts");
    const { countDistinctModelRounds } = await import("./review_findings.ts");
    const savedBody = row.resultMarkdown ?? "";
    const stripMeta = (body: string): string => body.replace(/<!--[\s]*jumi-review:meta[\s\S]*?-->/g, "");
    const savedStripped = stripMeta(savedBody).replace(/\s+/g, " ").trim();
    const filteredComments = comments.filter((comment) => {
      const body = (comment as { body?: string }).body ?? "";
      if (!body.includes(marker)) return true;
      return stripMeta(body).replace(/\s+/g, " ").trim() !== savedStripped;
    });
    const filteredReviews = (reviews ?? []).filter((review) => {
      const body = (review as { body?: string }).body ?? "";
      if (!body.includes(marker)) return true;
      return stripMeta(body).replace(/\s+/g, " ").trim() !== savedStripped;
    });
    const previous = findPreviousReview({
      comments: filteredComments,
      reviews: filteredReviews,
      inlines,
      botUsername,
      marker,
    });
    if (previous) previousFindings = [...(previous.findings ?? [])];
    const candidates: ModelPublicationCandidate[] = [];
    for (const comment of filteredComments) {
      const body = (comment as { body?: string }).body ?? "";
      if (!body.includes(marker)) continue;
      const sha = /Reviewed commit:\s*`([0-9a-fA-F]{7,40})`/.exec(body)?.[1] ?? row.headSha;
      candidates.push({ body, sha });
    }
    for (const review of filteredReviews) {
      if ((review as { dismissed?: boolean }).dismissed) continue;
      const body = (review as { body?: string }).body ?? "";
      if (!body.includes(marker)) continue;
      const sha =
        /Reviewed commit:\s*`([0-9a-fA-F]{7,40})`/.exec(body)?.[1] ??
        (review as { commit_id?: string }).commit_id ??
        row.headSha;
      candidates.push({ body, sha });
    }
    reviewRound = countDistinctModelRounds(candidates) + 1;
  } catch (err) {
    if (strict) {
      throw new Error(`pi recovery history unreadable for row ${row.id}: ${(err as Error)?.message ?? String(err)}`);
    }
    previousFindings = undefined;
    reviewRound = undefined;
  }
  return {
    ...(previousFindings ? { previousFindings } : {}),
    ...(reviewRound !== undefined ? { reviewRound } : {}),
  };
}
