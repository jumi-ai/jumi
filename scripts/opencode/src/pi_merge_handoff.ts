/**
 * Pi merge handoff: after a non-closing GitHub Pi implement merge, leave a
 * source-issue comment so a maintainer reading the open issue discovers the
 * deferred work without opening the PR.
 *
 * GitHub-only by construction: only `github_webhook.ts` calls this, on a
 * signed `pull_request.closed` delivery, after the existing review/automerge
 * and PR-close settlement. The comment is the only new durable record (no
 * backfill, polling, or retry storage).
 */
import { canonicalRepoFullName, isSameRepoHead } from "./gitea_admission.ts";
import { closesIssuePattern, refsIssuePattern, visibleClosingText } from "./gitea_issues.ts";
import { jumiPrBodyRegion } from "./implement.ts";
import type { Comment, Pull, Task } from "./ports.ts";
import { POST_MERGE_HEADING } from "./pr_closing.ts";
import { errorMessage } from "./util/error.ts";
import { loginEquals } from "./util/login.ts";

const JUMI_ISSUE_BRANCH = /^jumi\/issue-(\d+)-/;
const RUNNER_FOOTER_RE = /_Jumi\s*·\s*pi\s*·/;
const REMAINING_RE = /Remaining:\s*\n((?:\s*-\s*.*\n?)*)/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function postMergeRe(): RegExp {
  return piPostMergeSectionRe();
}

/** Production post-merge section matcher behind the handoff post-merge parser (reused by the worker eval via the section parsers). */
function piPostMergeSectionRe(): RegExp {
  return new RegExp(`${escapeRegExp(POST_MERGE_HEADING)}\\s*\\n((?:\\s*-\\s*.*\\n?)*)`);
}

function piMergeHandoffMarker(owner: string, repo: string, prNumber: number): string {
  return `<!-- jumi-pi-merge-handoff:${owner}/${repo}#${prNumber} -->`;
}

function branchIssueNumber(ref: unknown): number | undefined {
  if (typeof ref !== "string") return undefined;
  const match = ref.match(JUMI_ISSUE_BRANCH);
  if (!match) return undefined;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function bulletItems(section: string | undefined): string[] {
  if (!section) return [];
  return section
    .split("\n")
    .map((line) => line.replace(/^\s*-\s*/, "").trim())
    .map((line) => line.replaceAll("\0", "").trim())
    .filter(Boolean);
}

export function parseHandoffRemaining(region: string): string[] {
  const match = REMAINING_RE.exec(region);
  if (!match) return [];
  return bulletItems(match[1]);
}

export function parseHandoffPostMerge(region: string): string[] {
  const match = postMergeRe().exec(region);
  if (!match) return [];
  return bulletItems(match[1]);
}

function scrubClosingRef(item: string, issueNumber: number): string {
  const pattern = new RegExp(String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*#${issueNumber}\b`, "gi");
  return item.replace(pattern, `Refs #${issueNumber}`).trim();
}

function buildPiMergeHandoffBody(opts: {
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  prUrl: string;
  remaining: readonly string[];
  postMerge: readonly string[];
}): string {
  const marker = piMergeHandoffMarker(opts.owner, opts.repo, opts.prNumber);
  const lines: string[] = [
    marker,
    `Merged PR [#${opts.prNumber}](${opts.prUrl}) kept #${opts.issueNumber} open (\`Refs #${opts.issueNumber}\`).`,
    "",
  ];
  const work = opts.remaining.map((item) => scrubClosingRef(item, opts.issueNumber)).filter(Boolean);
  const post = opts.postMerge.map((item) => scrubClosingRef(item, opts.issueNumber)).filter(Boolean);
  if (work.length > 0) {
    lines.push("Remaining work:");
    for (const item of work) lines.push(`- ${item}`);
    lines.push("");
  }
  if (post.length > 0) {
    lines.push(`${POST_MERGE_HEADING}`);
    for (const item of post) lines.push(`- ${item}`);
    lines.push("");
  }
  lines.push(`Can #${opts.issueNumber} close, or does it need a follow-up?`);
  return `${lines.join("\n").trim()}\n`;
}

function labelHas(labels: Task["labels"], needle: string): boolean {
  const want = needle.toLowerCase();
  for (const label of labels ?? []) {
    const name = typeof label === "string" ? label : (label?.name ?? "");
    if (name.toLowerCase() === want) return true;
  }
  return false;
}

type PiMergeHandoffApi = {
  getPR(owner: string, repo: string, prNumber: number): Promise<Pull>;
  getIssue(owner: string, repo: string, index: number): Promise<Task>;
  listIssueComments(owner: string, repo: string, index: number): Promise<Comment[]>;
  createIssueComment(owner: string, repo: string, index: number, body: string): Promise<Comment>;
};

type PiMergeHandoffOutcome =
  | { outcome: "posted"; reason: string }
  | { outcome: "skipped"; reason: string }
  | { outcome: "retry"; reason: string };

function isNotFoundMessage(err: unknown): boolean {
  return err instanceof Error && /→ 404\b/.test(err.message);
}

async function settlePiMergeHandoff(opts: {
  api: PiMergeHandoffApi;
  owner: string;
  repo: string;
  prNumber: number;
  botUsername: string;
  pickupLabel: string;
  logger?: (message: string) => void;
}): Promise<PiMergeHandoffOutcome> {
  const log = opts.logger ?? (() => undefined);
  const pickupLabel = opts.pickupLabel.trim() ? opts.pickupLabel.trim() : "jumi";
  const where = `${opts.owner}/${opts.repo}#${opts.prNumber}`;

  let pr: Pull;
  try {
    pr = await opts.api.getPR(opts.owner, opts.repo, opts.prNumber);
  } catch (err) {
    if (isNotFoundMessage(err)) return { outcome: "skipped", reason: "pr not found" };
    log(`pi merge handoff ${where} pr lookup failed: ${errorMessage(err)}`);
    return { outcome: "retry", reason: "pr lookup failed" };
  }
  if (!pr || typeof pr !== "object") return { outcome: "skipped", reason: "pr not found" };

  // GitHub mapped merged flag (`merged === true`; `merged_at` maps there).
  const merged = (pr as Pull).merged === true;
  if (!merged) return { outcome: "skipped", reason: "not merged" };

  const authorLogin = (pr as Pull).user?.login;
  if (!authorLogin || !loginEquals(authorLogin, opts.botUsername)) {
    return { outcome: "skipped", reason: "not bot author" };
  }

  const headRef = (pr as Pull).head?.ref;
  const issueNumber = branchIssueNumber(headRef);
  if (issueNumber === undefined) return { outcome: "skipped", reason: "not a jumi issue branch" };

  const headFullName = (pr as Pull).head?.repo?.full_name;
  const baseFullName = `${opts.owner}/${opts.repo}`;
  // Confirmed ambiguous identity settles without a comment; only a failed
  // read retries.
  if (canonicalRepoFullName(headFullName) === undefined || canonicalRepoFullName(baseFullName) === undefined) {
    return { outcome: "skipped", reason: "missing repository identity" };
  }
  if (!isSameRepoHead(headFullName, opts.owner, opts.repo)) {
    return { outcome: "skipped", reason: "fork head" };
  }

  // A null or omitted body is empty.
  const rawBody: unknown = (pr as unknown as { body?: unknown }).body;
  const bodyText = typeof rawBody === "string" ? rawBody : "";
  if (!bodyText) return { outcome: "skipped", reason: "missing pr body" };
  const region = jumiPrBodyRegion(bodyText);
  if (!region) return { outcome: "skipped", reason: "no jumi region" };
  if (!RUNNER_FOOTER_RE.test(region)) return { outcome: "skipped", reason: "no pi runner footer" };

  const visible = visibleClosingText(region);
  // A visible closer for N takes precedence over refs/remaining.
  if (closesIssuePattern(issueNumber).test(visible)) {
    return { outcome: "skipped", reason: "closing keyword takes precedence" };
  }
  const hasRefs = refsIssuePattern(issueNumber).test(visible);
  const remaining = parseHandoffRemaining(region);
  const postMerge = parseHandoffPostMerge(region);
  if (!hasRefs && remaining.length === 0 && postMerge.length === 0) {
    return { outcome: "skipped", reason: "no refs or remaining" };
  }

  let issue: Task;
  try {
    issue = await opts.api.getIssue(opts.owner, opts.repo, issueNumber);
  } catch (err) {
    if (isNotFoundMessage(err)) return { outcome: "skipped", reason: "issue not found" };
    log(`pi merge handoff ${where} issue lookup failed: ${errorMessage(err)}`);
    return { outcome: "retry", reason: "issue lookup failed" };
  }
  if (!issue || typeof issue !== "object") return { outcome: "skipped", reason: "issue not found" };
  if (issue.state !== "open") return { outcome: "skipped", reason: "issue not open" };
  if (issue.pull_request != null || (issue as Task).is_pull === true) {
    return { outcome: "skipped", reason: "issue is pull" };
  }
  if (typeof issue.number !== "number" || typeof issue.html_url !== "string" || !issue.html_url) {
    return { outcome: "skipped", reason: "issue missing fields" };
  }
  if (!labelHas(issue.labels, pickupLabel)) {
    return { outcome: "skipped", reason: `missing pickup label ${pickupLabel}` };
  }

  let comments: Comment[];
  try {
    comments = await opts.api.listIssueComments(opts.owner, opts.repo, issueNumber);
  } catch (err) {
    log(`pi merge handoff ${where} comment lookup failed: ${errorMessage(err)}`);
    return { outcome: "retry", reason: "comment lookup failed" };
  }
  if (!Array.isArray(comments)) {
    log(`pi merge handoff ${where} comment lookup failed: unreadable list`);
    return { outcome: "retry", reason: "comment lookup failed" };
  }
  const marker = piMergeHandoffMarker(opts.owner, opts.repo, opts.prNumber);
  const already = comments.some((comment) => {
    if (!comment || typeof comment.body !== "string") return false;
    if (!comment.body.includes(marker)) return false;
    const login = (comment as Comment).user?.login;
    return typeof login === "string" && loginEquals(login, opts.botUsername);
  });
  if (already) return { outcome: "skipped", reason: "already posted" };

  const prUrl =
    typeof pr.html_url === "string" && pr.html_url
      ? pr.html_url
      : `https://github.com/${opts.owner}/${opts.repo}/pull/${opts.prNumber}`;
  const commentBody = buildPiMergeHandoffBody({
    owner: opts.owner,
    repo: opts.repo,
    issueNumber,
    prNumber: opts.prNumber,
    prUrl,
    remaining,
    postMerge,
  });

  let created: Comment | undefined;
  try {
    created = await opts.api.createIssueComment(opts.owner, opts.repo, issueNumber, commentBody);
  } catch (err) {
    log(`pi merge handoff ${where} comment write failed: ${errorMessage(err)}`);
    return { outcome: "retry", reason: "comment write failed" };
  }
  if (
    !created ||
    typeof created !== "object" ||
    typeof (created as Comment).body !== "string" ||
    !(created as Comment).body.includes(marker)
  ) {
    log(`pi merge handoff ${where} comment write uncertain`);
    return { outcome: "retry", reason: "comment write uncertain" };
  }
  return { outcome: "posted", reason: "posted" };
}

function handoffDeferred(message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * GitHub `pull_request.closed` post-settlement handoff. Returns a 503
 * response when the notice is retryable, or undefined when the caller
 * should return its settlement response (posted or definitively
 * ineligible). Keeps `github_webhook.ts` near its baseline: all
 * eligibility, parsing, and comment logic lives here.
 */
export async function piMergeHandoffAfterGithubClose(opts: {
  rawBody: Uint8Array;
  action: string | undefined;
  settledStatus: number;
  botUsername: string;
  pickupLabel?: string;
  api: unknown;
  logger: (message: string) => void;
}): Promise<Response | undefined> {
  if (opts.action !== "closed" || opts.settledStatus === 503) return undefined;
  try {
    const api = opts.api as
      | {
          getPR?: unknown;
          getIssue?: unknown;
          listIssueComments?: unknown;
          createIssueComment?: unknown;
        }
      | undefined;
    if (
      !api ||
      typeof api.getPR !== "function" ||
      typeof api.getIssue !== "function" ||
      typeof api.listIssueComments !== "function" ||
      typeof api.createIssueComment !== "function"
    ) {
      return undefined;
    }
    const { parsePullRequestPayload } = await import("./webhook.ts");
    let owner = "";
    let repo = "";
    let prNumber = 0;
    try {
      const payload = parsePullRequestPayload(opts.rawBody);
      [owner, repo] = payload.repository.full_name.split("/");
      prNumber = payload.pull_request.number;
    } catch {
      return undefined;
    }
    if (!owner || !repo || !Number.isSafeInteger(prNumber) || prNumber <= 0) return undefined;
    const handoff = await settlePiMergeHandoff({
      api: api as never,
      owner,
      repo,
      prNumber,
      botUsername: opts.botUsername,
      pickupLabel: opts.pickupLabel ?? "jumi",
      logger: opts.logger,
    });
    if (handoff.outcome === "retry") {
      opts.logger(`pi merge handoff retryable ${owner}/${repo}#${prNumber}: ${handoff.reason}`);
      return handoffDeferred("pi merge handoff deferred");
    }
    return undefined;
  } catch (err) {
    opts.logger(`pi merge handoff failed: ${errorMessage(err)}`);
    return handoffDeferred("pi merge handoff deferred");
  }
}
