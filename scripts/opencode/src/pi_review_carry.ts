/**
 * Pi green-review carry across a clean target-branch merge (jumi#1195).
 *
 * Publishes the prior green verdict without a model when the current head
 * is a clean two-parent merge of the recorded target tip into the reviewed
 * head, with disjoint paths, affirmative non-Jumi CI, and the effective
 * `review_carry` setting on. Any uncertainty falls back to ordinary Pi
 * handling (returns undefined, never throws for the carry gate itself).
 */

import type { CiCheckSummary } from "./ci.ts";
import type { Comment, InlineComment, PullFile, PullReview, ReviewApi } from "./ports.ts";
import { fallbackPolicyDeployment, resolveRepoPolicy } from "./repo_policy.ts";
import { isReviewCarryEnabled } from "./repo_settings.ts";
import type { ReviewResult } from "./review.ts";
import { evaluateCarry } from "./review_carry.ts";
import type { ReviewTrustCtx } from "./review_facts.ts";
import { defaultForgeIdentity } from "./review_meta.ts";
import type { SkipLatchStore } from "./skip_latches.ts";
import { errorMessage } from "./util/error.ts";
import { type GitRunner, runGit } from "./workspace.ts";

export interface PiCarryCi {
  hasChecks: boolean;
  hasFailed: boolean;
  hasNoCiNote: boolean;
  hasEscalationBypass: boolean;
}

interface PiCarryEvaluation {
  markdown: string;
  previousSha: string;
  findings: string[];
}

/**
 * Evaluate a Pi carry without side effects. Returns the carried markdown
 * when the head qualifies, else undefined for ordinary Pi handling. Never
 * throws for the carry gate itself: incomplete history or uncertain git
 * evidence declines to ordinary Pi handling.
 */
async function evaluatePiCarry(opts: {
  api: {
    getRepo(owner: string, repo: string): Promise<{ default_branch?: string }>;
    getRepoFile?(owner: string, repo: string, path: string, ref: string): Promise<{ found: boolean; content?: string }>;
    listIssueComments(owner: string, repo: string, index: number): Promise<Comment[]>;
    listPullReviews(owner: string, repo: string, index: number): Promise<PullReview[]>;
    listPullReviewComments(
      owner: string,
      repo: string,
      index: number,
      reviews?: PullReview[]
    ): Promise<InlineComment[]>;
  };
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  targetBranch: string;
  targetTipSha: string;
  pullFiles: readonly PullFile[];
  workspace: string;
  ci: PiCarryCi;
  botUsername: string;
  giteaUrl: string;
  webhookSecret?: string;
  forgeIdentity?: string;
  git?: GitRunner;
  log?: (message: string) => void;
}): Promise<PiCarryEvaluation | undefined> {
  const log = opts.log ?? (() => undefined);
  // Effective default-branch `review_carry` with owner/repository
  // precedence. Effective false opts out; omitted, missing, invalid or
  // unreadable defaults on.
  try {
    const repoInfo = await opts.api.getRepo(opts.owner, opts.repo);
    const defaultBranch = repoInfo?.default_branch?.trim() ? String(repoInfo.default_branch).trim() : "";
    if (defaultBranch) {
      try {
        const policy = await resolveRepoPolicy(
          {
            api: opts.api as unknown as Parameters<typeof resolveRepoPolicy>[0]["api"],
            owner: opts.owner,
            repo: opts.repo,
            ref: defaultBranch,
          },
          fallbackPolicyDeployment(),
          { onUnreadable: "throw" }
        );
        if (!isReviewCarryEnabled(policy.load)) {
          log(`pi carry disabled for ${opts.owner}/${opts.repo}#${opts.prNumber}`);
          return undefined;
        }
      } catch (err) {
        // Missing, invalid or unreadable effective load defaults on; an
        // owner-file lookup error is unreadable here too (owner denial
        // itself already ran before this gate).
        log(`pi carry settings unreadable, defaulting on: ${errorMessage(err)}`);
      }
    }
  } catch (err) {
    log(`pi carry settings lookup failed, defaulting on: ${errorMessage(err)}`);
  }
  // Affirmative non-Jumi CI: checks present, none failing, no no-CI
  // fallback and no red-CI bypass. Pending required or red checks never
  // reach here (the CI gate skips first); a pending optional is allowed.
  if (opts.ci.hasNoCiNote || opts.ci.hasEscalationBypass || opts.ci.hasFailed || !opts.ci.hasChecks) {
    log(`pi carry refused: CI not green for ${opts.owner}/${opts.repo}#${opts.prNumber}`);
    return undefined;
  }
  let comments: readonly Comment[];
  let reviews: readonly PullReview[];
  let inlines: readonly InlineComment[];
  try {
    comments = await opts.api.listIssueComments(opts.owner, opts.repo, opts.prNumber);
    reviews = await opts.api.listPullReviews(opts.owner, opts.repo, opts.prNumber);
    inlines = await opts.api.listPullReviewComments(opts.owner, opts.repo, opts.prNumber, [...reviews]);
  } catch (err) {
    log(`pi carry history unavailable: ${errorMessage(err)}`);
    return undefined;
  }
  const marker = `<!-- jumi-review:${opts.owner}/${opts.repo}#${opts.prNumber} -->`;
  const trust: ReviewTrustCtx = {
    ...(opts.webhookSecret ? { webhookSecret: opts.webhookSecret } : {}),
    forgeIdentity: opts.forgeIdentity ?? defaultForgeIdentity(opts.giteaUrl, opts.botUsername),
    owner: opts.owner,
    repo: opts.repo,
    prNumber: opts.prNumber,
    headSha: opts.headSha,
    log,
  };
  // Shared carry gate (`review_carry.ts`): find previous, check the green
  // verdict, prove the clean merge, refresh a verified ancestor. Pi-only
  // guards (target tip, rename handling, redelivery) ride as options so the
  // head rule lives in one place.
  const git = opts.git ?? runGit;
  const gitEnv: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    GIT_TERMINAL_PROMPT: "0",
  };
  const pullFiles: readonly PullFile[] = Array.isArray(opts.pullFiles) ? opts.pullFiles : [];
  const pullRenamed = pullFiles.some((file) => {
    if (!file || typeof file !== "object") return false;
    const status = typeof file.status === "string" ? file.status.toLowerCase() : "";
    const previous = typeof file.previous_filename === "string" ? file.previous_filename : "";
    return status === "renamed" || previous.trim() !== "";
  });
  const pullFilenames = Array.isArray(opts.pullFiles)
    ? opts.pullFiles.map((file) =>
        file && typeof file === "object" ? (file as { filename?: unknown }).filename : undefined
      )
    : undefined;
  const evaluated = await evaluateCarry({
    comments,
    reviews,
    inlines,
    botUsername: opts.botUsername,
    marker,
    headSha: opts.headSha,
    targetBranch: opts.targetBranch,
    pullFilenames: pullFilenames as readonly string[],
    git,
    cwd: opts.workspace,
    env: gitEnv,
    log,
    trust,
    targetTipSha: opts.targetTipSha,
    pullRenamed,
    strictRenames: true,
    requirePullFiles: true,
    useNoRenames: true,
    label: "pi carry",
    redeliverCarried: true,
  });
  if (evaluated.kind !== "carried") {
    if (evaluated.kind === "refused") {
      log(`pi carry refused for ${opts.owner}/${opts.repo}#${opts.prNumber}@${opts.headSha}: ${evaluated.reason}`);
    }
    return undefined;
  }
  return {
    markdown: evaluated.markdown,
    previousSha: evaluated.previousSha,
    findings: evaluated.findings,
  };
}

/**
 * Evaluate the Pi carry and publish the carried verdict when the head
 * qualifies. Returns the published `ReviewResult`, else undefined for
 * ordinary Pi handling. Lives here (not in `pi_jobs.ts`) so the review
 * job stays within the file-size ratchet. Never throws for the carry
 * gate itself: incomplete proof declines to ordinary Pi handling.
 */
export async function tryPublishPiCarry(opts: {
  api: ReviewApi;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  targetBranch: string;
  targetTipSha: string;
  pullFiles: readonly PullFile[];
  workspace: string;
  ci: PiCarryCi;
  botUsername: string;
  giteaUrl: string;
  webhookSecret?: string;
  forgeIdentity?: string;
  blockingQuestionAuthors?: readonly string[];
  automergeRepos?: readonly string[];
  automergeEnabled?: boolean;
  trustedSenderLogins?: readonly string[];
  skipLatches?: SkipLatchStore;
  escalationClaims?: import("./review_escalations.ts").EscalationClaimStore;
  reviewJobId?: number;
  ciChecks?: CiCheckSummary[];
  ciPendingOptional?: readonly string[];
  forgeKind?: string;
  home: string;
  persistMarkdown: (markdown: string) => Promise<void>;
  log?: (message: string) => void;
  git?: GitRunner;
}): Promise<ReviewResult | undefined> {
  const log = opts.log ?? (() => undefined);
  const carry = await evaluatePiCarry({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    prNumber: opts.prNumber,
    headSha: opts.headSha,
    targetBranch: opts.targetBranch,
    targetTipSha: opts.targetTipSha,
    pullFiles: opts.pullFiles,
    workspace: opts.workspace,
    ci: opts.ci,
    botUsername: opts.botUsername,
    giteaUrl: opts.giteaUrl,
    ...(opts.webhookSecret ? { webhookSecret: opts.webhookSecret } : {}),
    ...(opts.forgeIdentity ? { forgeIdentity: opts.forgeIdentity } : {}),
    ...(opts.git ? { git: opts.git } : {}),
    log,
  }).catch((err) => {
    log(`pi carry unavailable: ${errorMessage(err)}`);
    return undefined;
  });
  if (!carry) return undefined;
  await opts.persistMarkdown(carry.markdown);
  const { publishReviewResult } = await import("./review.ts");
  const { skipLatchesFor } = await import("./skip_latches.ts");
  return publishReviewResult({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    prNumber: opts.prNumber,
    expectedHeadSha: opts.headSha,
    botUsername: opts.botUsername,
    ...(opts.blockingQuestionAuthors ? { blockingQuestionAuthors: opts.blockingQuestionAuthors } : {}),
    ...(opts.automergeRepos ? { automergeRepos: opts.automergeRepos } : {}),
    ...(opts.automergeEnabled !== undefined ? { automergeEnabled: opts.automergeEnabled } : {}),
    ...(opts.trustedSenderLogins ? { trustedSenderLogins: opts.trustedSenderLogins } : {}),
    resultMarkdown: carry.markdown,
    ...(opts.ciChecks ? { ciChecks: opts.ciChecks, ciHeadSha: opts.headSha } : {}),
    ...(opts.ciPendingOptional && opts.ciPendingOptional.length > 0
      ? { ciPendingOptional: opts.ciPendingOptional }
      : {}),
    previousFindings: carry.findings,
    changedFiles: opts.pullFiles,
    skipLatches: opts.skipLatches ?? skipLatchesFor({ home: opts.home }),
    ...(opts.escalationClaims ? { escalationClaims: opts.escalationClaims } : {}),
    ...(opts.reviewJobId != null ? { reviewJobId: opts.reviewJobId } : {}),
    home: opts.home,
    logger: log,
    ...(opts.forgeKind ? { forgeKind: opts.forgeKind } : {}),
  });
}
