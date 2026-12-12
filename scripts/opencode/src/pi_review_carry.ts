/**
 * Pi green-review carry across a clean target-branch merge (jumi#1195).
 *
 * Publishes the prior green verdict without a model when the current head
 * is a clean two-parent merge of the recorded target tip into the reviewed
 * head, with disjoint paths, affirmative non-Jumi CI, and the effective
 * `review_carry` setting on. Any uncertainty falls back to ordinary Pi
 * handling (returns undefined, never throws for the carry gate itself).
 */

import { lastCheckTrailer, parseReviewedCommitSha } from "./followup.ts";
import type { Comment, InlineComment, PullFile, PullReview } from "./ports.ts";
import { fallbackPolicyDeployment, resolveRepoPolicy } from "./repo_policy.ts";
import { isReviewCarryEnabled } from "./repo_settings.ts";
import { type ResolvedReviewFacts, type ReviewTrustCtx, resolveReviewFacts } from "./review_facts.ts";
import { defaultForgeIdentity } from "./review_meta.ts";
import { errorMessage } from "./util/error.ts";
import { type GitRunner, runGit } from "./workspace.ts";

const REVIEW_CARRY_MARKER = "Carried forward from";
const CARRY_FROM_RE = /Carried forward from\s+`([0-9a-fA-F]{7,40})`/i;

function parseCarrySourceSha(body: string): string | undefined {
  const match = CARRY_FROM_RE.exec(body ?? "");
  return match?.[1];
}

function shaMatches(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (!x || !y) return false;
  if (x === y) return true;
  return x.startsWith(y) || y.startsWith(x);
}

function hasOpenBlockers(findings: readonly string[]): boolean {
  return findings.some((line) => /🔴|🟡|❓/.test(line));
}

interface PreviousWithVerdict {
  sha: string;
  findings: string[];
  state: "success" | "failure";
  body: string;
  carriedFrom?: string;
  inlineSubset: InlineComment[];
  resolved?: ResolvedReviewFacts;
}

function findPrevious(opts: {
  comments: readonly Comment[];
  reviews: readonly PullReview[];
  inlines: readonly InlineComment[];
  botUsername: string;
  marker: string;
  trust?: ReviewTrustCtx;
}): PreviousWithVerdict | undefined {
  type Candidate = { sha: string; at: string; body: string; pull: boolean };
  const candidates: Candidate[] = [];
  const isSticky = (comment: { body?: string | null; user?: { login?: string } }) => {
    const body = comment.body ?? "";
    if (!body.trim()) return false;
    if (!body.includes(opts.marker)) return false;
    if (!lastCheckTrailer(body)) return false;
    if (typeof opts.botUsername === "string" && opts.botUsername) {
      const login = comment.user?.login ?? "";
      if (login.toLowerCase() !== opts.botUsername.toLowerCase()) return false;
    }
    return Boolean(parseReviewedCommitSha(body));
  };
  const isWriteup = (review: PullReview) => {
    const login = review.user?.login ?? "";
    if (login.toLowerCase() !== opts.botUsername.toLowerCase()) return false;
    const body = review.body ?? review.content ?? "";
    if (!body.trim()) return false;
    return lastCheckTrailer(body) !== undefined;
  };
  for (const comment of opts.comments) {
    const body = comment.body ?? "";
    if (!body.includes(opts.marker) || !isSticky(comment)) continue;
    const sha = parseReviewedCommitSha(body);
    if (sha) candidates.push({ sha, at: comment.updated_at || comment.created_at || "", body, pull: false });
  }
  for (const review of opts.reviews) {
    const body = review.body ?? review.content ?? "";
    if (review.dismissed || !body.includes(opts.marker)) continue;
    if (!isWriteup(review)) continue;
    const sha = parseReviewedCommitSha(body) ?? review.commit_id;
    if (!sha) continue;
    candidates.push({ sha, at: review.submitted_at ?? review.updated_at ?? review.created_at ?? "", body, pull: true });
  }
  const latest = candidates.sort((a, b) => Date.parse(a.at || "") - Date.parse(b.at || "")).at(-1);
  if (!latest) return undefined;
  const trailer = lastCheckTrailer(latest.body);
  if (!trailer) return undefined;
  const inlineSubset: InlineComment[] = [];
  if (latest.pull) {
    const slug = (login: string) => login.toLowerCase().replace(/\[bot\]$/, "");
    const botSlug = slug(opts.botUsername);
    for (const inline of opts.inlines) {
      const login = inline.user?.login ?? "";
      if (slug(login) !== botSlug) continue;
      const resolver = inline.resolver?.login;
      const resolvedByBot = resolver ? slug(resolver) === botSlug : inline.resolved === true;
      if (resolvedByBot) continue;
      inlineSubset.push(inline);
    }
  }
  const facts = resolveReviewFacts({
    body: latest.body,
    inlines: inlineSubset,
    carryMarker: opts.marker,
    ...(opts.trust ? { trust: opts.trust } : {}),
  });
  const findings = [...new Set([...facts.facts.carryLines])];
  const carriedFrom = parseCarrySourceSha(latest.body);
  return {
    sha: latest.sha,
    findings,
    state: trailer.state,
    body: latest.body,
    ...(carriedFrom ? { carriedFrom } : {}),
    inlineSubset,
    resolved: facts,
  };
}

function buildCarriedMarkdown(opts: {
  marker: string;
  headSha: string;
  previousSha: string;
  targetBranch: string;
  findings: readonly string[];
}): string {
  const findingsBlock = opts.findings.length > 0 ? `\n\n${opts.findings.map((line) => `- ${line}`).join("\n")}` : "";
  return (
    `${opts.marker}\n### Jumi review\n\nReviewed commit: \`${opts.headSha}\`\n\n` +
    `${REVIEW_CARRY_MARKER} \`${opts.previousSha}\`: this head is a clean merge of \`${opts.targetBranch}\` ` +
    `into the reviewed head, so no new model review ran.${findingsBlock}\n\n<!-- jumi-check: success -->`
  );
}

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

async function checkPiCleanMerge(opts: {
  previousSha: string;
  targetTipSha: string;
  pullFiles: readonly PullFile[];
  git: GitRunner;
  cwd: string;
  env: Record<string, string | undefined>;
  log?: (message: string) => void;
}): Promise<{ eligible: boolean; reason?: string; parent1?: string; parent2?: string }> {
  const run = (args: string[]) => opts.git(args, { cwd: opts.cwd, env: opts.env });
  let parentsLine: string;
  try {
    parentsLine = await run(["rev-list", "--parents", "-n", "1", "HEAD"]);
  } catch (err) {
    opts.log?.(`pi carry parents unavailable: ${String(err)}`);
    return { eligible: false, reason: "parents unavailable" };
  }
  const parts = parentsLine.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 3) return { eligible: false, reason: "not a two-parent merge" };
  const [, p1, p2] = parts as [string, string, string];
  if (!shaMatches(p1, opts.previousSha)) {
    return { eligible: false, reason: "first parent not the reviewed head", parent1: p1, parent2: p2 };
  }
  // Second parent must equal or be an ancestor of the recorded target tip.
  const tip = opts.targetTipSha.trim();
  if (!tip) return { eligible: false, reason: "target tip unknown", parent1: p1, parent2: p2 };
  if (!shaMatches(p2, tip)) {
    try {
      await run(["merge-base", "--is-ancestor", p2, tip]);
    } catch (err) {
      opts.log?.(`pi carry second parent not target ancestor: ${String(err)}`);
      return { eligible: false, reason: "second parent not target ancestor", parent1: p1, parent2: p2 };
    }
  }
  let headTree = "";
  let autoOut = "";
  try {
    headTree = (await run(["rev-parse", "HEAD^{tree}"])).trim().toLowerCase();
    autoOut = await run(["merge-tree", "--write-tree", p1, p2]);
  } catch (err) {
    opts.log?.(`pi carry tree check unavailable: ${String(err)}`);
    return { eligible: false, reason: "tree check unavailable", parent1: p1, parent2: p2 };
  }
  const autoLines = autoOut
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const autoTree = autoLines[0]?.toLowerCase() ?? "";
  const singleTree = autoLines.length === 1 && /^[0-9a-f]{40}$/i.test(autoLines[0] ?? "");
  if (!singleTree || autoTree !== headTree) {
    return { eligible: false, reason: "hand-edited merge tree", parent1: p1, parent2: p2 };
  }
  // Ambiguous renames decline: a renamed PR file or a renamed merge path
  // cannot prove disjointness, so fall back to ordinary Pi handling.
  for (const file of opts.pullFiles) {
    if ((file.status ?? "").toLowerCase() === "renamed" || (file.previous_filename ?? "").trim() !== "") {
      return { eligible: false, reason: "ambiguous rename", parent1: p1, parent2: p2 };
    }
  }
  let mergeNames = "";
  let mergeStatus = "";
  try {
    mergeNames = await run(["diff", "--name-only", "--no-renames", p1, "HEAD"]);
    mergeStatus = await run(["diff", "--name-status", p1, "HEAD"]);
  } catch (err) {
    opts.log?.(`pi carry diff unavailable: ${String(err)}`);
    return { eligible: false, reason: "diff unavailable", parent1: p1, parent2: p2 };
  }
  for (const line of mergeStatus.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // `git diff --name-status` rename scores look like `R100\told\tnew`.
    if (/^R\d*\s/i.test(trimmed)) {
      return { eligible: false, reason: "ambiguous rename", parent1: p1, parent2: p2 };
    }
  }
  const mergeSet = new Set(
    mergeNames
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
  );
  const pullNames = opts.pullFiles.map((file) => file.filename.trim()).filter(Boolean);
  // An empty PR file list is incomplete proof: decline instead of carrying.
  if (pullNames.length === 0) return { eligible: false, reason: "pr files unavailable", parent1: p1, parent2: p2 };
  const overlap = pullNames.filter((name) => mergeSet.has(name));
  if (overlap.length > 0) {
    return { eligible: false, reason: "overlap with PR files", parent1: p1, parent2: p2 };
  }
  return { eligible: true, parent1: p1, parent2: p2 };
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
  const withVerdict = findPrevious({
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
  const clean = await checkPiCleanMerge({
    previousSha: anchorSha,
    targetTipSha: opts.targetTipSha,
    pullFiles: opts.pullFiles,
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
