import { lastCheckTrailer, parseReviewedCommitSha } from "./followup.ts";
import type { Comment, InlineComment, PullReview } from "./ports.ts";
import { parseExactNameStatusList, parseExactPathList, usablePullFilenames } from "./review_carry_paths.ts";
import { type ResolvedReviewFacts, type ReviewTrustCtx, resolveReviewFacts } from "./review_facts.ts";
import { buildCheckTrailer, describeSuggestionsReason, isSuggestionFindingFirstLine } from "./verdict.ts";
import type { GitRunner } from "./workspace.ts";

const REVIEW_CARRY_MARKER = "Carried forward from";

const CARRY_FROM_RE = /Carried forward from\s+`([0-9a-fA-F]{7,40})`/i;

/** Parse the source SHA a carried review names, if any. */
function parseCarrySourceSha(body: string): string | undefined {
  const match = CARRY_FROM_RE.exec(body ?? "");
  return match?.[1];
}

/** Case-insensitive SHA match allowing abbreviated prefixes either way. */
export function shaMatches(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (!x || !y) return false;
  if (x === y) return true;
  return x.startsWith(y) || y.startsWith(x);
}

/** True when any finding still opens a 🔴, 🟡 or ❓. 💡 suggestions may stay open. */
export function hasOpenBlockers(findings: readonly string[]): boolean {
  return findings.some((line) => /🔴|🟡|❓/.test(line));
}

/** Full carry line(s) from the original markdown, so the source SHA survives publish filtering. */
function extractCarryNote(text: string): string | undefined {
  const lines = (text ?? "").split(/\r?\n/).filter((line) => line.includes(REVIEW_CARRY_MARKER));
  if (lines.length === 0) return undefined;
  return lines.map((line) => line.trim()).join("\n");
}

/**
 * Re-attach the full carry line(s) to the finding-only published comment, so
 * the sticky and status name the source like the excluded-file disclosure.
 */
export function attachCarryNote(baseComment: string, parsedComment: string): string {
  const carryNote = extractCarryNote(parsedComment);
  if (!carryNote || baseComment.includes(carryNote)) return baseComment;
  return baseComment ? `${carryNote}\n\n${baseComment}` : carryNote;
}

export interface PreviousReviewWithVerdict {
  sha: string;
  findings: string[];
  state: "success" | "failure";
  body: string;
  carriedFrom?: string;
  /** Inlines the facts were folded from (for the carry ancestor refresh). */
  inlineSubset: InlineComment[];
  /** Verified typed facts for this artifact (undefined when the block did not verify). */
  resolved?: ResolvedReviewFacts;
}

/**
 * Newest Jumi review with its trailer verdict, sharing `findPreviousReview`
 * selection (newest by instant, sticky or pull review). Unlike
 * `findPreviousReview`, a failed review with no findings still returns (the
 * carry gate needs its `failure` state to refuse); callers that want the old
 * "no previous" behaviour keep using `findPreviousReview`.
 *
 * When `trust` is provided, finding-derived facts come from the verified
 * signed block (`source: typed`). The head rule compares the signed head
 * against `trust.headSha`; carry finalizes a `head-rule` fallback back to
 * typed once its clean-merge check proves the signed head an ancestor.
 */
export function findPreviousReviewWithVerdict(opts: {
  comments: readonly Comment[];
  reviews: readonly PullReview[];
  inlines: readonly InlineComment[];
  botUsername: string;
  marker: string;
  trust?: ReviewTrustCtx;
}): PreviousReviewWithVerdict | undefined {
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
  const findings = [...facts.facts.carryLines];
  const deduped = [...new Set(findings)];
  const carriedFrom = parseCarrySourceSha(latest.body);
  return {
    sha: latest.sha,
    findings: deduped,
    state: trailer.state,
    body: latest.body,
    ...(carriedFrom ? { carriedFrom } : {}),
    inlineSubset,
    resolved: facts,
  };
}

/** Build the carried markdown: names the source SHA and the target branch. */
export function buildCarriedMarkdown(opts: {
  marker: string;
  headSha: string;
  previousSha: string;
  targetBranch: string;
  findings: readonly string[];
}): string {
  const findingsBlock = opts.findings.length > 0 ? `\n\n${opts.findings.map((line) => `- ${line}`).join("\n")}` : "";
  // A carried green review with suggestions must name them in the trailer:
  // the follow-up wake reads the trailer count, so a bare `success` would
  // hide the carried advice from the worker. Counts come from the carried
  // finding lines (already capped at publication) via the shared suggestion
  // marker.
  const suggestionCount = opts.findings.filter((line) => isSuggestionFindingFirstLine(line)).length;
  const trailer =
    suggestionCount > 0
      ? buildCheckTrailer("success", describeSuggestionsReason(suggestionCount))
      : "<!-- jumi-check: success -->";
  return (
    `${opts.marker}\n### Jumi review\n\nReviewed commit: \`${opts.headSha}\`\n\n` +
    `${REVIEW_CARRY_MARKER} \`${opts.previousSha}\`: this head is a clean merge of \`${opts.targetBranch}\` ` +
    `into the reviewed head, so no new model review ran.${findingsBlock}\n\n${trailer}`
  );
}

export interface CarryEligibility {
  eligible: boolean;
  reason?: string;
  parent1?: string;
  parent2?: string;
}

export interface CleanMergeOptions {
  previousSha: string;
  pullFilenames: readonly string[];
  git: GitRunner;
  cwd: string;
  env: Record<string, string | undefined>;
  log?: (message: string) => void;
  /**
   * Recorded target tip the second parent must equal or descend from. When
   * omitted, the legacy gate runs without the target-tip ancestor check.
   */
  targetTipSha?: string;
  /** True when any PR file is a rename (or names a previous filename): declines as ambiguous. */
  pullRenamed?: boolean;
  /** When true, a rename score in the merge diff declines as ambiguous. */
  strictRenames?: boolean;
  /** Retained for callers of the earlier Pi-only guard; PR files are now required on both paths. */
  requirePullFiles?: boolean;
  /** When true, the merge diff passes `--no-renames` (Pi path). */
  useNoRenames?: boolean;
  /** Log prefix for the git half of the gate (`carry`, `pi carry`). */
  label?: string;
}

/**
 * Check the git half of the carry gate: the head is a two-parent merge whose
 * first parent is the reviewed head, its tree equals the automatic merge of
 * the two parents, and the merge brings in no file the pull itself changes.
 * With `targetTipSha` set, the second parent must also equal or be an
 * ancestor of the recorded target tip. With `strictRenames`, ambiguous
 * renames decline. Both paths require a nonempty PR file list with usable
 * names, and Git path lists come from NUL-delimited lossless output; any
 * uncertainty returns ineligible and never throws.
 */
export async function checkCleanMerge(opts: CleanMergeOptions): Promise<CarryEligibility> {
  const tag = opts.label ?? "carry";
  const run = (args: string[], exactPaths = false) =>
    opts.git(args, { cwd: opts.cwd, env: opts.env, ...(exactPaths ? { exactPaths: true } : {}) });
  let parentsLine: string;
  try {
    parentsLine = await run(["rev-list", "--parents", "-n", "1", "HEAD"]);
  } catch (err) {
    opts.log?.(`${tag} parents unavailable: ${String(err)}`);
    return { eligible: false, reason: "parents unavailable" };
  }
  const parts = parentsLine.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 3) {
    return { eligible: false, reason: "not a two-parent merge" };
  }
  const [, p1, p2] = parts as [string, string, string];
  if (!shaMatches(p1, opts.previousSha)) {
    return { eligible: false, reason: "first parent not the reviewed head", parent1: p1, parent2: p2 };
  }
  if (opts.targetTipSha !== undefined) {
    const tip = opts.targetTipSha.trim();
    if (!tip) return { eligible: false, reason: "target tip unknown", parent1: p1, parent2: p2 };
    if (!shaMatches(p2, tip)) {
      try {
        await run(["merge-base", "--is-ancestor", p2, tip]);
      } catch (err) {
        opts.log?.(`${tag} second parent not target ancestor: ${String(err)}`);
        return { eligible: false, reason: "second parent not target ancestor", parent1: p1, parent2: p2 };
      }
    }
  }
  // Ambiguous renames decline: a renamed PR file or a renamed merge path
  // cannot prove disjointness, so fall back to ordinary handling.
  if (opts.pullRenamed) {
    return { eligible: false, reason: "ambiguous rename", parent1: p1, parent2: p2 };
  }
  let headTree = "";
  let autoOut = "";
  try {
    headTree = (await run(["rev-parse", "HEAD^{tree}"])).trim().toLowerCase();
    autoOut = await run(["merge-tree", "--write-tree", p1, p2]);
  } catch (err) {
    opts.log?.(`${tag} tree check unavailable: ${String(err)}`);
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
  const nameOnlyArgs =
    opts.useNoRenames === true
      ? ["diff", "--name-only", "-z", "--no-renames", p1, "HEAD"]
      : ["diff", "--name-only", "-z", p1, "HEAD"];
  let mergeNames = "";
  let mergeStatus = "";
  try {
    mergeNames = await run(nameOnlyArgs, true);
    if (opts.strictRenames === true) {
      mergeStatus = await run(["diff", "--name-status", "-z", p1, "HEAD"], true);
    }
  } catch (err) {
    opts.log?.(`${tag} diff unavailable: ${String(err)}`);
    return { eligible: false, reason: "diff unavailable", parent1: p1, parent2: p2 };
  }
  const mergePaths = parseExactPathList(mergeNames);
  if (!mergePaths) {
    opts.log?.(`${tag} merge diff unusable`);
    return { eligible: false, reason: "diff unavailable", parent1: p1, parent2: p2 };
  }
  if (opts.strictRenames === true) {
    const statuses = parseExactNameStatusList(mergeStatus);
    if (!statuses) {
      opts.log?.(`${tag} merge status unusable`);
      return { eligible: false, reason: "diff unavailable", parent1: p1, parent2: p2 };
    }
    if (statuses.some((record) => record.status.startsWith("R"))) {
      return { eligible: false, reason: "ambiguous rename", parent1: p1, parent2: p2 };
    }
  }
  const pullNames = usablePullFilenames(opts.pullFilenames);
  // A missing, empty or malformed PR file list is incomplete proof: decline.
  if (!pullNames) {
    return { eligible: false, reason: "pr files unavailable", parent1: p1, parent2: p2 };
  }
  const mergeSet = new Set(mergePaths);
  const overlap = pullNames.filter((name) => mergeSet.has(name));
  if (overlap.length > 0) {
    return { eligible: false, reason: "overlap with PR files", parent1: p1, parent2: p2 };
  }
  return { eligible: true, parent1: p1, parent2: p2 };
}
