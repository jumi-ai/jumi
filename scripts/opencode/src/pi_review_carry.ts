/**
 * Pi green-review carry across a clean target-branch merge (jumi#1195).
 *
 * Publishes the prior green verdict without a model when the current head
 * is a clean two-parent merge of the recorded target tip into the reviewed
 * head, with disjoint paths, affirmative non-Jumi CI, and the effective
 * `review_carry` setting on. Any uncertainty falls back to ordinary Pi
 * handling (returns undefined, never throws for the carry gate itself).
 */

import type { Comment, InlineComment, PullFile, PullReview } from "./ports.ts";
import { fallbackPolicyDeployment, resolveRepoPolicy } from "./repo_policy.ts";
import { isReviewCarryEnabled } from "./repo_settings.ts";
import {
  buildCarriedMarkdown,
  checkCleanMerge,
  findPreviousReviewWithVerdict,
  hasOpenBlockers,
  shaMatches,
} from "./review_carry_common.ts";
import { type ReviewTrustCtx, resolveReviewFacts } from "./review_facts.ts";
import { defaultForgeIdentity } from "./review_meta.ts";
import { errorMessage } from "./util/error.ts";
import { type GitRunner, runGit } from "./workspace.ts";

export interface PiCarryCi {
  hasChecks: boolean;
  hasFailed: boolean;
  hasNoCiNote: boolean;
  hasEscalationBypass: boolean;
}

export interface PiCarryEvaluation {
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
export async function evaluatePiCarry(opts: {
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
    forgeIdentity: defaultForgeIdentity(opts.giteaUrl, opts.botUsername),
    owner: opts.owner,
    repo: opts.repo,
    prNumber: opts.prNumber,
    headSha: opts.headSha,
    log,
  };
  const withVerdict = findPreviousReviewWithVerdict({
    comments,
    reviews,
    inlines,
    botUsername: opts.botUsername,
    marker,
    trust,
  });
  if (!withVerdict) return undefined;
  if (withVerdict.state !== "success") {
    log(`pi carry refused: previous review not success`);
    return undefined;
  }
  const pendingPayload =
    withVerdict.resolved?.source === "text" && withVerdict.resolved.reason === "head-rule"
      ? withVerdict.resolved.payload
      : undefined;
  let findings = withVerdict.findings;
  let blockers = withVerdict.resolved?.facts.hasOpenBlockers ?? hasOpenBlockers(findings);
  if (blockers && !pendingPayload) {
    log(`pi carry refused: previous review has open findings`);
    return undefined;
  }
  // Redelivery of the same carried result: the head already names this
  // green verdict. Re-publish it without a model so a duplicate delivery
  // leaves one effective verdict.
  if (shaMatches(withVerdict.sha, opts.headSha)) {
    if (withVerdict.carriedFrom && !blockers) {
      return { markdown: withVerdict.body, previousSha: withVerdict.carriedFrom, findings };
    }
    return undefined;
  }
  const anchorSha = pendingPayload?.head ?? withVerdict.sha;
  const git = opts.git ?? runGit;
  const gitEnv: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    GIT_TERMINAL_PROMPT: "0",
  };
  const pullRenamed = opts.pullFiles.some(
    (file) => (file.status ?? "").toLowerCase() === "renamed" || (file.previous_filename ?? "").trim() !== ""
  );
  const clean = await checkCleanMerge({
    previousSha: anchorSha,
    pullFilenames: opts.pullFiles.map((file) => file.filename),
    pullRenamed,
    strictRenames: true,
    requirePullFiles: true,
    useNoRenames: true,
    targetTipSha: opts.targetTipSha,
    label: "pi carry",
    git,
    cwd: opts.workspace,
    env: gitEnv,
    log,
  });
  if (!clean.eligible) {
    log(
      `pi carry refused for ${opts.owner}/${opts.repo}#${opts.prNumber}@${opts.headSha}: ${clean.reason ?? "not eligible"}`
    );
    return undefined;
  }
  if (pendingPayload) {
    if (!clean.parent1 || !shaMatches(clean.parent1, pendingPayload.head)) {
      log(`pi carry refused: previous review has open findings`);
      return undefined;
    }
    const refreshed = resolveReviewFacts({
      body: withVerdict.body,
      inlines: withVerdict.inlineSubset,
      carryMarker: marker,
      trust: { ...trust, ancestorOk: true },
    });
    if (refreshed.source !== "typed") {
      log(`pi carry refused: previous review has open findings`);
      return undefined;
    }
    findings = [...new Set(refreshed.facts.carryLines)];
    blockers = refreshed.facts.hasOpenBlockers;
  }
  if (blockers) {
    log(`pi carry refused: previous review has open findings`);
    return undefined;
  }
  return {
    markdown: buildCarriedMarkdown({
      marker,
      headSha: opts.headSha,
      previousSha: withVerdict.sha,
      targetBranch: opts.targetBranch,
      findings,
    }),
    previousSha: withVerdict.sha,
    findings,
  };
}
