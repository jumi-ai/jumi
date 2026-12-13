import { JUMI_REVIEW_CONTEXT, latestStatuses } from "./ci.ts";
import { commitMatchesHead, isJumiPullReviewWriteup, parseReviewedCommitSha } from "./followup.ts";
import { isForbiddenError, isNotFoundError } from "./forge_errors.ts";
import { isSameRepoHead } from "./gitea_admission.ts";
import type { InlineComment, Pull, ReviewApi } from "./ports.ts";
import {
  classifyInlineText,
  type ResolvedReviewFacts,
  type ReviewTrustCtx,
  resolveReviewFacts,
} from "./review_facts.ts";
import { inlinesForReviewGroup } from "./review_groups.ts";
import type { ReviewRecord } from "./review_verdict_store.ts";
import { errorMessage } from "./util/error.ts";
import { loginEquals } from "./util/login.ts";

const REVIEW_MARKER = "<!-- jumi-review:";

function isUnresolvedInline(inline: InlineComment): boolean {
  return inline.resolved !== true && inline.resolver == null;
}

function isJumiOwnedOpenInline(inline: InlineComment, botUsername?: string): boolean {
  const body = inline.body ?? "";
  if (!body.includes(REVIEW_MARKER)) return false;
  if (typeof botUsername === "string" && botUsername) {
    if (!loginEquals(inline.user?.login, botUsername)) return false;
  }
  return isUnresolvedInline(inline);
}

/**
 * Whether an inline is safe for the round-cap release to resolve: Jumi's own
 * open thread carrying a `💡` suggestion, and never a `🔴`/`🟡` finding or a
 * `❓` question. Threads a person or another bot started never match.
 */
function isCapSuggestionInline(inline: InlineComment, botUsername?: string, resolved?: ResolvedReviewFacts): boolean {
  if (!isJumiOwnedOpenInline(inline, botUsername)) return false;
  const typed =
    resolved && resolved.source === "typed"
      ? resolved.facts.findings.find((finding) => finding.inlineId === inline.id)
      : undefined;
  if (typed) return typed.severity === "suggestion";
  const cls = classifyInlineText(inline.path, inline.body);
  if (cls.bugLike || cls.riskLike) return false;
  if (cls.maintainerQuestion || cls.anyQuestion) return false;
  return cls.suggestionLike;
}

function isMissingResolveMethod(err: unknown): boolean {
  return err instanceof TypeError || /not a function|undefined/i.test(errorMessage(err));
}

function isResolvePermissionError(err: unknown): boolean {
  if (isForbiddenError(err)) return true;
  if (!(err instanceof Error)) return false;
  if (/→ 401\b/.test(err.message)) return true;
  return /GitHub GraphQL →.*(forbidden|not accessible|requires?.*permission|permission.*denied|unauthorized)/i.test(
    err.message
  );
}

async function noteResolvePermissionOnce(
  api: {
    findStickyIssueComment?: (
      owner: string,
      repo: string,
      index: number,
      botUsername: string,
      marker: string
    ) => Promise<{ id: number; body?: string } | undefined>;
    createIssueComment?: (owner: string, repo: string, index: number, body: string) => Promise<unknown>;
  },
  owner: string,
  repo: string,
  prNumber: number,
  botUsername: string,
  log: (message: string) => void
): Promise<void> {
  try {
    if (typeof api.findStickyIssueComment !== "function" || typeof api.createIssueComment !== "function") return;
    const marker = `<!-- jumi-hold-resolve:${owner}/${repo}#${prNumber} -->`;
    const existing = await api.findStickyIssueComment(owner, repo, prNumber, botUsername, marker);
    if (existing) return;
    await api.createIssueComment(
      owner,
      repo,
      prNumber,
      `${marker}\nJumi released the hold but could not resolve its answered review threads (the forge refused with a permission error). A maintainer with write access can resolve the answered threads.`
    );
  } catch (err) {
    if (!isMissingResolveMethod(err) && !isNotFoundError(err)) {
      log(`hold resolve note failed for ${owner}/${repo}#${prNumber}: ${errorMessage(err)}`);
    }
  }
}

/**
 * Whether the final review is a suggestion-only success: a complete success
 * trailer with at least one `💡` suggestion and no bugs, risks, questions,
 * or non-blocking risks. Typed verdict wins when present.
 */
function isSuggestionOnlySuccess(
  markdown: string | null | undefined,
  record: ReviewRecord | null | undefined,
  trust: ReviewTrustCtx | undefined,
  prAuthorLogin: string | undefined | null,
  blockingAuthors: readonly string[] | undefined | null
): boolean {
  try {
    const facts = resolveReviewFacts({
      body: markdown,
      record: record ?? undefined,
      prAuthorLogin: prAuthorLogin ?? undefined,
      blockingAuthors: blockingAuthors ?? undefined,
      ...(trust ? { trust } : {}),
    }).facts;
    if (facts.viewIncomplete || facts.viewState !== "success") return false;
    if (facts.viewSuggestionCount <= 0) return false;
    if (facts.viewBlockingQuestionCount > 0) return false;
    if (facts.viewMaintainerQuestionCount > 0) return false;
    if (facts.openBugs > 0 || facts.openRisks > 0) return false;
    if (facts.openBlockingQuestions > 0 || facts.openMaintainers > 0) return false;
    if (facts.trailerNonBlockingRiskCount > 0) return false;
    return true;
  } catch {
    return false;
  }
}

function isGithubCapApi(api: unknown): boolean {
  const kind = (api as { capabilities?: { kind?: unknown } } | null | undefined)?.capabilities?.kind;
  return typeof kind === "string" && kind.toLowerCase() === "github";
}

export type CapSuggestionsApi = Pick<
  ReviewApi,
  | "listCommitStatuses"
  | "listPullReviews"
  | "listPullReviewComments"
  | "resolvePullComment"
  | "findStickyIssueComment"
  | "createIssueComment"
>;

/**
 * Best-effort round-cap release for #1246: on a Jumi-managed same-repo
 * GitHub PR whose live `jumi/opencode-review` status is already `success`
 * and whose final review holds only `💡` suggestions, resolve Jumi's own
 * open suggestion threads from that final review group. Resolving keeps the
 * original text, line links and replies readable; it only flips the resolved
 * flag so conversation resolution stops blocking native auto-merge. Applies
 * by default, including when the check went straight to success. While an
 * eligible follow-up round remains the caller still enqueues and never calls
 * here, so those threads stay open for the worker. Never throws.
 */
export async function maybeResolveCapSuggestions(opts: {
  api: CapSuggestionsApi;
  owner: string;
  repo: string;
  pr: Pull;
  markdown: string | null | undefined;
  record: ReviewRecord | null | undefined;
  trust: ReviewTrustCtx | undefined;
  botUsername: string;
  blockingAuthors: readonly string[] | undefined;
  logger?: (message: string) => void;
}): Promise<void> {
  try {
    const log = opts.logger ?? (() => undefined);
    if (!isSameRepoHead(opts.pr.head?.repo?.full_name, opts.owner, opts.repo)) return;
    if (!isGithubCapApi(opts.api)) return;
    if (!isSuggestionOnlySuccess(opts.markdown, opts.record, opts.trust, opts.pr.user?.login, opts.blockingAuthors)) {
      return;
    }
    if (typeof opts.api.listCommitStatuses !== "function") return;
    const liveSha = (opts.pr.head?.sha ?? "").trim();
    if (!liveSha) return;
    let statuses: Awaited<ReturnType<ReviewApi["listCommitStatuses"]>>;
    try {
      statuses = await opts.api.listCommitStatuses(opts.owner, opts.repo, liveSha);
    } catch {
      return;
    }
    const ours = (Array.isArray(statuses) ? statuses : []).filter(
      (status) => (status.context ?? "") === JUMI_REVIEW_CONTEXT
    );
    if (ours.length === 0) return;
    const newest = latestStatuses(ours)[0] ?? ours[0]!;
    if (String(newest.state ?? newest.status ?? "").toLowerCase() !== "success") return;
    if (
      typeof opts.api.listPullReviews !== "function" ||
      typeof opts.api.listPullReviewComments !== "function" ||
      typeof opts.api.resolvePullComment !== "function"
    ) {
      return;
    }
    let rawReviews: Awaited<ReturnType<ReviewApi["listPullReviews"]>>;
    try {
      rawReviews = await opts.api.listPullReviews(opts.owner, opts.repo, opts.pr.number);
    } catch {
      return;
    }
    let rawInlines: Awaited<ReturnType<ReviewApi["listPullReviewComments"]>>;
    try {
      rawInlines = await opts.api.listPullReviewComments(opts.owner, opts.repo, opts.pr.number, rawReviews);
    } catch {
      return;
    }
    const onHead = (rawReviews ?? []).filter((review) => {
      if (!isJumiPullReviewWriteup(review, opts.botUsername)) return false;
      const sha = parseReviewedCommitSha(review.body ?? review.content ?? "") ?? (review.commit_id || undefined);
      return Boolean(sha && commitMatchesHead(sha, liveSha));
    });
    if (onHead.length === 0) return;
    onHead.sort((a, b) => {
      const atA = a.submitted_at ?? a.updated_at ?? a.created_at ?? "";
      const atB = b.submitted_at ?? b.updated_at ?? b.created_at ?? "";
      if (atA !== atB) return atA.localeCompare(atB);
      return (a.id ?? 0) - (b.id ?? 0);
    });
    const summary = onHead[onHead.length - 1]!;
    const summaryBody = summary.body ?? summary.content ?? "";
    const group = inlinesForReviewGroup(summary, rawReviews ?? [], rawInlines ?? [], opts.botUsername);
    if (group.length === 0) return;
    let resolvedFacts: ResolvedReviewFacts | undefined;
    if (summaryBody || opts.markdown) {
      try {
        resolvedFacts = resolveReviewFacts({
          body: summaryBody || opts.markdown,
          inlines: group,
          botUsername: opts.botUsername,
          ...(opts.trust ? { trust: opts.trust } : {}),
        });
      } catch {
        resolvedFacts = undefined;
      }
    }
    const targets = group.filter((inline) => isCapSuggestionInline(inline, opts.botUsername, resolvedFacts));
    if (targets.length === 0) return;
    let resolved = 0;
    for (const inline of targets) {
      try {
        await opts.api.resolvePullComment(opts.owner, opts.repo, inline.id);
        resolved++;
      } catch (err) {
        log(
          `cap resolve failed for ${opts.owner}/${opts.repo}#${opts.pr.number} thread ${inline.id}: ${errorMessage(err)}`
        );
        if (isResolvePermissionError(err)) {
          await noteResolvePermissionOnce(opts.api, opts.owner, opts.repo, opts.pr.number, opts.botUsername, log);
          return;
        }
      }
    }
    if (resolved > 0) log(`round cap resolved ${resolved} suggestion thread${resolved === 1 ? "" : "s"}`);
  } catch {
    // Best-effort: never fail handover on a thread resolve.
  }
}
