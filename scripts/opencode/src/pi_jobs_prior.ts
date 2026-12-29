import { buildPiReviewRecentSummary } from "./pi_review_recent.ts";
import type { ReviewApi } from "./ports.ts";
import type {
  AttributablePrior,
  AttributedPriorResponse,
  FindingResponseRow,
  ModelPublicationCandidate,
} from "./review_findings.ts";
import type { KeyedPriorInfo } from "./review_verdict_store.ts";

// Split from `pi_jobs.ts` to keep the file-size ratchet green: the Pi
// re-review prior context loader (latest eligible findings, round count
// and attributed worker answers) lives here.

function piMarkerFor(owner: string, repo: string, prNumber: number): string {
  return `<!-- jumi-review:${owner}/${repo}#${prNumber} -->`;
}

/**
 * Load the previous Jumi review context for a Pi re-review: the latest
 * eligible findings (verified keys where the signed block verifies, else
 * free-text), the distinct completed model round count, the recorded
 * worker answers attributed to one eligible prior each, and the optional
 * bounded recent-changes summary built from local git history.
 *
 * All reads are fail-open: an unreadable forge list, an unverifiable block,
 * or an unavailable ledger read yields a review without that context, never
 * a failure. A response by itself grants no disposition and never changes
 * the publication outcome.
 */
export async function loadPiReviewPriorContext(opts: {
  api: ReviewApi;
  owner: string;
  repo: string;
  prNumber: number;
  botUsername: string;
  currentHeadSha: string;
  prFilenames: readonly string[];
  git: (args: string[], runOpts: { cwd: string; env: Record<string, string | undefined> }) => Promise<string>;
  cwd: string;
  env: Record<string, string | undefined>;
  webhookSecret?: string;
  forgeIdentity?: string;
  giteaUrl?: string;
  findingLedger?: Pick<import("./review_jobs.ts").ReviewJobStore, "listReviewFindings">;
  forgeKind?: string;
  log?: (message: string) => void;
}): Promise<{
  keyedPriors: KeyedPriorInfo[];
  previousFindings: string[];
  previousSha?: string;
  verified: boolean;
  reviewRound: number;
  previousReviewBody?: string;
  recentChangesSummary?: string;
  prComments: import("./ports.ts").Comment[];
}> {
  const log = opts.log ?? (() => undefined);
  const marker = piMarkerFor(opts.owner, opts.repo, opts.prNumber);
  let comments: import("./ports.ts").Comment[] = [];
  let commentsRead = false;
  let reviews: import("./ports.ts").PullReview[] | undefined;
  let inlines: import("./ports.ts").InlineComment[] = [];
  try {
    comments = await opts.api.listIssueComments(opts.owner, opts.repo, opts.prNumber);
    commentsRead = true;
  } catch (err) {
    log(`pi priors unavailable (comments): ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    reviews = await opts.api.listPullReviews(opts.owner, opts.repo, opts.prNumber);
  } catch (err) {
    log(`pi priors unavailable (reviews): ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    inlines = await opts.api.listPullReviewComments(opts.owner, opts.repo, opts.prNumber, reviews);
  } catch (err) {
    log(`pi priors unavailable (inlines): ${err instanceof Error ? err.message : String(err)}`);
  }
  const { findPreviousReview } = await import("./review_delta.ts");
  const { buildKeyedPriors } = await import("./review_prior.ts");
  const { defaultForgeIdentity } = await import("./review_meta.ts");
  const { countDistinctModelRounds } = await import("./review_findings.ts");
  const previous = findPreviousReview({
    comments,
    reviews: reviews ?? [],
    inlines,
    botUsername: opts.botUsername,
    marker,
  });
  const candidates: ModelPublicationCandidate[] = [];
  const seenBodies = new Set<string>();
  const pushCandidate = (body: string, sha?: string) => {
    if (!body?.includes(marker)) return;
    const resolvedSha = sha ?? /Reviewed commit:\s*`([0-9a-fA-F]{7,40})`/.exec(body)?.[1] ?? "";
    if (!resolvedSha) return;
    candidates.push({ body, sha: resolvedSha });
    void seenBodies;
  };
  for (const comment of comments) pushCandidate(comment.body ?? "", undefined);
  for (const review of reviews ?? []) {
    if ((review as { dismissed?: boolean }).dismissed) continue;
    pushCandidate((review as { body?: string }).body ?? "", (review as { commit_id?: string }).commit_id);
  }
  const reviewRound = countDistinctModelRounds(candidates) + 1;
  let keyedPriors: KeyedPriorInfo[] = [];
  let previousFindings: string[] = [];
  let previousSha: string | undefined;
  let verified = false;
  try {
    const built = await buildKeyedPriors({
      comments,
      reviews: reviews ?? [],
      inlines,
      botUsername: opts.botUsername,
      marker,
      trust: {
        ...(opts.webhookSecret ? { webhookSecret: opts.webhookSecret } : {}),
        forgeIdentity: opts.forgeIdentity ?? defaultForgeIdentity(opts.giteaUrl ?? "gitea", opts.botUsername),
        owner: opts.owner,
        repo: opts.repo,
        prNumber: opts.prNumber,
      },
      currentHeadSha: opts.currentHeadSha,
      prFilenames: new Set(opts.prFilenames),
      excludedFilenames: new Set<string>(),
      git: opts.git,
      cwd: opts.cwd,
      env: opts.env,
      log,
    });
    keyedPriors = [...built.keyed];
    previousFindings = [...built.unkeyed];
    previousSha = built.previousSha ?? previous?.sha;
    verified = built.verified;
    if (!built.verified && previous) previousFindings = [...(previous.findings ?? [])];
    else if (!built.verified && !previous) previousFindings = [];
  } catch (err) {
    log(`pi keyed priors unavailable, falling back to text: ${err instanceof Error ? err.message : String(err)}`);
    if (previous) {
      previousFindings = [...(previous.findings ?? [])];
      previousSha = previous.sha;
    }
  }
  // Attach recorded worker answers where exactly one eligible prior claims the row.
  if (opts.findingLedger && keyedPriors.length > 0) {
    try {
      const rows = await opts.findingLedger.listReviewFindings(opts.owner, opts.repo, opts.prNumber);
      const { attributePriorResponses, normalizeFindingForge } = await import("./review_findings.ts");
      void normalizeFindingForge;
      const attributable: AttributablePrior[] = keyedPriors.map((prior) => ({
        key: prior.key,
        text: prior.text,
        ...(prior.path !== undefined ? { path: prior.path } : {}),
        ...(prior.line !== undefined ? { line: prior.line } : {}),
        ...(prior.autoWithdrawn ? { autoWithdrawn: true as const } : {}),
      }));
      const responseRows: FindingResponseRow[] = rows.map((row) => ({
        forge: row.forge,
        owner: row.owner,
        repo: row.repo,
        prNumber: row.prNumber,
        fingerprint: row.fingerprint,
        path: row.path,
        line: row.line,
        ...(row.workerStatus !== undefined ? { workerStatus: row.workerStatus } : {}),
        ...(row.workerReason !== undefined ? { workerReason: row.workerReason } : {}),
      }));
      const attributed: Map<string, AttributedPriorResponse> = attributePriorResponses(attributable, responseRows, {
        forge: opts.forgeKind ?? "gitea",
        owner: opts.owner,
        repo: opts.repo,
        prNumber: opts.prNumber,
      });
      if (attributed.size > 0) {
        keyedPriors = keyedPriors.map((prior) => {
          const response = attributed.get(prior.key);
          return response ? { ...prior, response } : prior;
        });
      }
    } catch {
      // Unavailable response read: review without that context.
    }
  }
  let recentChangesSummary: string | undefined;
  if (commentsRead && reviews !== undefined) {
    try {
      recentChangesSummary = await buildPiReviewRecentSummary({
        comments,
        reviews,
        botUsername: opts.botUsername,
        marker,
        prFilenames: opts.prFilenames,
        git: opts.git,
        cwd: opts.cwd,
        env: opts.env,
        log,
      });
    } catch (err) {
      log(`pi recent changes summary unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return {
    keyedPriors,
    previousFindings,
    ...(previousSha ? { previousSha } : {}),
    verified,
    reviewRound,
    ...(recentChangesSummary ? { recentChangesSummary } : {}),
    prComments: comments,
  };
}
