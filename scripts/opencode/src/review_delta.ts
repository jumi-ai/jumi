import { isJumiPullReviewWriteup, isJumiReviewSticky, lastCheckTrailer, parseReviewedCommitSha } from "./followup.ts";
import type { Comment, InlineComment, PullFile, PullReview } from "./ports.ts";
import { buildReviewFacts } from "./review_facts.ts";
import { loginEquals } from "./util/login.ts";
import type { GitRunner } from "./workspace.ts";

const REVIEW_MARKER = "<!-- jumi-review:";
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const MAX_DELTA_COMMITS = 200;

/** The latest Jumi review on this pull: the SHA it covered and its finding lines. */
export interface PreviousReview {
  sha: string;
  findings: string[];
}

/** A later review: previous findings plus what changed since the reviewed SHA. */
export interface ReviewDelta {
  previousSha: string;
  findings: string[];
  commits: string[];
  files: PullFile[];
}

/**
 * True when Jumi closed the thread itself, which it does once a finding is
 * gone. A thread someone else resolved still counts: resolving it does not fix
 * the code. GitHub's GraphQL types `resolvedBy` as a User, so a thread an App
 * resolved may come back with no resolver; a resolved thread with no named
 * resolver is therefore taken as Jumi's. Where GraphQL does name the App, it
 * has no REST `[bot]` suffix, so compare without it.
 */
export function isResolvedByBot(inline: InlineComment, botUsername: string): boolean {
  const slug = (login: string) => login.toLowerCase().replace(/\[bot\]$/, "");
  const resolver = inline.resolver?.login;
  if (!resolver) return inline.resolved === true;
  return slug(resolver) === slug(botUsername);
}

/** Forge timestamps can carry a UTC offset, so compare instants, not strings. */
function timeOf(at: string): number {
  const time = Date.parse(at);
  return Number.isNaN(time) ? 0 : time;
}

function dedupe(lines: string[]): string[] {
  return [...new Set(lines)];
}

/** Bot-authored issue comments that carry a Jumi review (the sticky essay). */
export function isJumiReviewComment(comment: { body?: string | null; user?: { login?: string } }, botUsername: string) {
  return loginEquals(comment.user?.login, botUsername) && (comment.body ?? "").includes(REVIEW_MARKER);
}

/** One eligible Jumi review artifact (sticky comment or pull review). */
export interface EligibleReviewCandidate {
  kind: "review" | "comment";
  id?: number;
  at: string;
  index: number;
  sha: string;
  body: string;
  pull: boolean;
  review?: PullReview;
  comment?: Comment;
}

/**
 * The eligible Jumi review history for a pull, in `findPreviousReview` order
 * (comments first, then reviews, each in forge list order): bot sticky
 * comments and non-dismissed bot pull-review writeups carrying this pull's
 * marker and a reviewed SHA (from the body or, for reviews, `commit_id`).
 * The single eligibility selector shared by `findPreviousReview` and strict
 * recovery reconstruction, so the two cannot drift apart.
 */
export function selectEligibleReviewCandidates(opts: {
  comments: readonly Comment[];
  reviews: readonly PullReview[];
  botUsername: string;
  marker: string;
}): EligibleReviewCandidate[] {
  const candidates: EligibleReviewCandidate[] = [];
  opts.comments.forEach((comment, index) => {
    const body = comment.body ?? "";
    if (!body.includes(opts.marker) || !isJumiReviewSticky(comment, opts.botUsername)) return;
    const sha = parseReviewedCommitSha(body);
    if (!sha) return;
    candidates.push({
      kind: "comment",
      id: comment.id,
      at: comment.updated_at || comment.created_at || "",
      index,
      sha,
      body,
      pull: false,
      comment,
    });
  });
  opts.reviews.forEach((review, index) => {
    const body = review.body ?? review.content ?? "";
    if (review.dismissed || !body.includes(opts.marker)) return;
    if (!isJumiPullReviewWriteup(review, opts.botUsername)) return;
    const sha = parseReviewedCommitSha(body) ?? review.commit_id;
    if (!sha) return;
    candidates.push({
      kind: "review",
      id: review.id,
      at: review.submitted_at ?? review.updated_at ?? review.created_at ?? "",
      index,
      sha,
      body,
      pull: true,
      review,
    });
  });
  return candidates;
}

/**
 * Pick the newest Jumi review on this pull. A sticky carries its findings in the
 * body. A pull review posts them as inline comments, and later reviews only add
 * new ones, so the Jumi inlines that Jumi has not resolved are the current
 * findings.
 */
export function findPreviousReview(opts: {
  comments: readonly Comment[];
  reviews: readonly PullReview[];
  inlines: readonly InlineComment[];
  botUsername: string;
  marker: string;
}): PreviousReview | undefined {
  const candidates = selectEligibleReviewCandidates(opts);
  const latest = candidates.sort((a, b) => timeOf(a.at) - timeOf(b.at)).at(-1);
  if (!latest) return undefined;

  const inlineSubset: InlineComment[] = [];
  if (latest.pull) {
    for (const inline of opts.inlines) {
      if (!loginEquals(inline.user?.login, opts.botUsername)) continue;
      if (isResolvedByBot(inline, opts.botUsername)) continue;
      inlineSubset.push(inline);
    }
  }
  const findings = [
    ...buildReviewFacts({ body: latest.body, inlines: inlineSubset, carryMarker: opts.marker }).carryLines,
  ];
  // A failed review with no finding lines (unfinished) has nothing to carry
  // forward, so the next run is a first review.
  if (findings.length === 0 && lastCheckTrailer(latest.body)?.state === "failure") return undefined;
  return { sha: latest.sha, findings: dedupe(findings) };
}

export interface NumstatEntry {
  path: string;
  binary: boolean;
  additions: number;
  deletions: number;
}

export function parseNumstat(output: string): NumstatEntry[] {
  const out: NumstatEntry[] = [];
  for (const record of output.split("\0")) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(record.replace(/^\n+/, ""));
    if (!match) continue;
    out.push({
      path: match[3]!,
      binary: match[1] === "-" || match[2] === "-",
      additions: match[1] === "-" ? 0 : Number.parseInt(match[1]!, 10),
      deletions: match[2] === "-" ? 0 : Number.parseInt(match[2]!, 10),
    });
  }
  return out;
}

function statusFromPatch(patch: string): PullFile["status"] {
  const header = patch.split("\n@@", 1)[0];
  if (/^new file mode /m.test(header)) return "added";
  if (/^deleted file mode /m.test(header)) return "deleted";
  return "modified";
}

/**
 * Build the delta for a later review, or undefined for a first review: the
 * previous SHA is missing, malformed, equal to the head, or not an ancestor.
 * Only files the pull still changes are kept, so a base merge does not pull in
 * unrelated patches. Files past `maxFiles` are listed without a patch, since
 * the caller drops them anyway.
 */
export async function loadReviewDelta(opts: {
  previous: PreviousReview;
  headSha: string;
  pullFiles: readonly PullFile[];
  maxFiles?: number;
  git: GitRunner;
  cwd: string;
  env: Record<string, string | undefined>;
  log?: (message: string) => void;
}): Promise<ReviewDelta | undefined> {
  const sha = opts.previous.sha.trim();
  if (!SHA_RE.test(sha)) return undefined;
  const head = opts.headSha.toLowerCase();
  if (head === sha.toLowerCase() || head.startsWith(sha.toLowerCase())) return undefined;
  const run = (args: string[]) => opts.git(args, { cwd: opts.cwd, env: opts.env });
  try {
    await run(["merge-base", "--is-ancestor", sha, "HEAD"]);
  } catch (err) {
    opts.log?.(`previous reviewed commit ${sha} is not an ancestor of HEAD; full review: ${String(err)}`);
    return undefined;
  }

  try {
    const commits = (await run(["log", "--no-color", "--no-decorate", "--format=%h %s", `${sha}..HEAD`]))
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const pullNames = new Set(opts.pullFiles.map((file) => file.filename));
    const touched = parseNumstat(
      await run(["diff", "--no-color", "--no-ext-diff", "--no-renames", "--numstat", "-z", sha, "HEAD"])
    ).filter((entry) => pullNames.has(entry.path));
    const files: PullFile[] = [];
    const maxFiles = opts.maxFiles ?? touched.length;
    for (const [index, entry] of touched.entries()) {
      const patch =
        index < maxFiles
          ? await run([
              "diff",
              "--no-color",
              "--no-ext-diff",
              "--no-renames",
              sha,
              "HEAD",
              "--",
              `:(literal)${entry.path}`,
            ])
          : "";
      files.push({
        filename: entry.path,
        status: statusFromPatch(patch),
        additions: entry.additions,
        deletions: entry.deletions,
        changes: entry.additions + entry.deletions,
        ...(patch.trim() ? { patch: patch.trimEnd() } : {}),
      });
    }
    return {
      previousSha: sha,
      findings: opts.previous.findings,
      commits:
        commits.length > MAX_DELTA_COMMITS
          ? [...commits.slice(0, MAX_DELTA_COMMITS), `... ${commits.length - MAX_DELTA_COMMITS} more commits`]
          : commits,
      files,
    };
  } catch (err) {
    opts.log?.(`delta since ${sha} unavailable; full review: ${String(err)}`);
    return undefined;
  }
}
