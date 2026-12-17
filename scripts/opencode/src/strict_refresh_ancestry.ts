import { JUMI_REVIEW_CONTEXT } from "./ci.ts";
import type { IssueApi } from "./gitea_issues.ts";
import type { Check, Pull } from "./ports.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Live target ancestry for GitHub strict refresh (issue #1226). Stale PR
 * `base.sha` values and `clean`, missing or computing merge-state strings
 * never decide freshness: for compare `live-target-SHA...head-SHA`,
 * `behind_by > 0` means behind and zero means current.
 */
type GithubLiveBehind = { behind: boolean; liveTip: string } | { unknown: true; reason: string };

export type GithubLiveBehindApi = Partial<{
  getBranchHeadSha: (owner: string, repo: string, branch: string) => Promise<string>;
  compareCommits: (
    owner: string,
    repo: string,
    basehead: string
  ) => Promise<{
    totalCommits?: number;
    behindBy?: number;
    aheadBy?: number;
    behind_by?: number;
    ahead_by?: number;
    total_commits?: number;
  }>;
}>;

export function hasGithubLiveBehindCapability(api: unknown): boolean {
  const candidate = api as GithubLiveBehindApi | undefined;
  return typeof candidate?.getBranchHeadSha === "function" && typeof candidate?.compareCommits === "function";
}

/**
 * True only when GitHub reports the head out of date under strict checks
 * (`mergeable_state: behind`). Absent or any other value (including
 * `unknown` while GitHub computes) means behind-ness is not established:
 * callers fall through to the normal review path instead of parking.
 */
export function isStrictRefreshBehind(pr: Pull): boolean {
  return typeof pr?.mergeableState === "string" && pr.mergeableState.toLowerCase() === "behind";
}

/** Shared behind-count read: `behind_by`/`behindBy` win, `total_commits` fakes fall back. */
function extractLiveBehindCount(value: {
  totalCommits?: unknown;
  behindBy?: unknown;
  aheadBy?: unknown;
  behind_by?: unknown;
  ahead_by?: unknown;
  total_commits?: unknown;
}): number | undefined {
  const behind =
    typeof value?.behind_by === "number"
      ? value.behind_by
      : typeof value?.behindBy === "number"
        ? value.behindBy
        : typeof value?.total_commits === "number"
          ? value.total_commits
          : typeof value?.totalCommits === "number"
            ? value.totalCommits
            : undefined;
  return typeof behind === "number" && Number.isFinite(behind) ? behind : undefined;
}

/**
 * Read the live target branch tip for GitHub live ancestry (issue #1226).
 * Missing entrypoints, empty tips and read failures are unknown (fail
 * closed) with the same reason text everywhere so callers can defer.
 */
export async function readLiveTip(opts: {
  api: unknown;
  owner: string;
  repo: string;
  baseBranch: string;
  label?: string;
  log?: (message: string) => void;
}): Promise<{ tip: string } | { unknown: true; reason: string }> {
  const { api, owner, repo, baseBranch, log } = opts;
  const label = opts.label ?? "live";
  const getTip = (api as GithubLiveBehindApi | undefined)?.getBranchHeadSha;
  if (typeof getTip !== "function" || !baseBranch.trim()) {
    return { unknown: true, reason: "branch tip unreadable (missing entrypoint)" };
  }
  try {
    const tip = await getTip.call(api as GithubLiveBehindApi, owner, repo, baseBranch);
    if (typeof tip === "string" && tip.trim()) return { tip: tip.trim() };
    log?.(`strict refresh ${label} branch tip unreadable for ${owner}/${repo}@${baseBranch}: empty tip`);
    return { unknown: true, reason: "branch tip unreadable (empty tip)" };
  } catch (err) {
    log?.(`strict refresh ${label} branch tip unreadable for ${owner}/${repo}@${baseBranch}: ${errorMessage(err)}`);
    return { unknown: true, reason: `branch tip unreadable (${errorMessage(err)})` };
  }
}

/**
 * Compare the live target tip against one head (issue #1226). Returns the
 * raw `behind_by` count; unreadable or incomplete compares are unknown
 * (fail closed). `behind > 0` means behind, zero means current.
 */
export async function compareLiveBehind(opts: {
  api: unknown;
  owner: string;
  repo: string;
  liveTip: string;
  headSha: string;
  label?: string;
  log?: (message: string) => void;
}): Promise<{ behind: number } | { unknown: true; reason: string }> {
  const { api, owner, repo, log } = opts;
  const label = opts.label ?? "live";
  const headSha = opts.headSha.trim();
  const compare = (api as GithubLiveBehindApi | undefined)?.compareCommits;
  if (typeof compare !== "function" || !headSha) {
    return { unknown: true, reason: "compare unreadable (missing entrypoint)" };
  }
  let result: {
    totalCommits?: unknown;
    behindBy?: unknown;
    aheadBy?: unknown;
    behind_by?: unknown;
    ahead_by?: unknown;
    total_commits?: unknown;
  };
  try {
    result = (await compare.call(
      api as GithubLiveBehindApi,
      owner,
      repo,
      `${opts.liveTip}...${headSha}`
    )) as typeof result;
  } catch (err) {
    log?.(`strict refresh ${label} compare unreadable for ${owner}/${repo}@${headSha}: ${errorMessage(err)}`);
    return { unknown: true, reason: `compare unreadable (${errorMessage(err)})` };
  }
  const behind = extractLiveBehindCount(result);
  if (behind === undefined) {
    log?.(`strict refresh ${label} compare incomplete for ${owner}/${repo}@${headSha}: behind count unreadable`);
    return { unknown: true, reason: "compare incomplete (behind count unreadable)" };
  }
  return { behind };
}

/**
 * Establish whether the live target tip is reachable from the exact reviewed
 * head (issue #1226). Failures, incomplete counts and missing entrypoints are
 * unknown (fail closed): callers log the reason and defer through the
 * durable obligation instead of enqueuing.
 */
async function readGithubLiveBehind(opts: {
  api: GithubLiveBehindApi | undefined;
  owner: string;
  repo: string;
  baseBranch: string;
  headSha: string;
  log?: (message: string) => void;
}): Promise<GithubLiveBehind> {
  const { api, owner, repo, baseBranch, headSha, log } = opts;
  if (!headSha.trim()) return { unknown: true, reason: "branch tip unreadable (missing entrypoint)" };
  const tip = await readLiveTip({
    api,
    owner,
    repo,
    baseBranch,
    label: "review-green",
    ...(log ? { log } : {}),
  });
  if ("unknown" in tip) return tip;
  const compared = await compareLiveBehind({
    api,
    owner,
    repo,
    liveTip: tip.tip,
    headSha,
    label: "review-green",
    ...(log ? { log } : {}),
  });
  if ("unknown" in compared) return compared;
  return { behind: compared.behind > 0, liveTip: tip.tip };
}

/**
 * GitHub live ancestry for push/tick drains (issue #1226): when the forge
 * exposes tip+compare, only behind heads stay ready; stale merge-state
 * never decides. Unknown ancestry fails closed (no job); the tick keeps
 * the admit-next obligation via `unknown`. Without the capability the
 * ready list passes through unchanged (today's push behavior).
 */
export async function filterPushReadyByLiveAncestry(opts: {
  api: unknown;
  owner: string;
  repo: string;
  branch: string;
  ready: Pull[];
  gitea: boolean;
  reviewLast: boolean;
  log?: (message: string) => void;
}): Promise<{ ready: Pull[]; unknown: boolean }> {
  const { api, owner, repo, branch, gitea, reviewLast, log } = opts;
  if (gitea || reviewLast || !hasGithubLiveBehindCapability(api) || opts.ready.length === 0) {
    return { ready: opts.ready, unknown: false };
  }
  const tip = await readLiveTip({
    api,
    owner,
    repo,
    baseBranch: branch,
    label: "push",
    ...(log ? { log } : {}),
  });
  if ("unknown" in tip) return { ready: [], unknown: true };
  let unknown = false;
  const filtered: Pull[] = [];
  for (const pr of opts.ready) {
    const compared = await compareLiveBehind({
      api,
      owner,
      repo,
      liveTip: tip.tip,
      headSha: pr.head.sha,
      label: "push",
      ...(log ? { log } : {}),
    });
    if ("unknown" in compared) {
      unknown = true;
      continue;
    }
    if (compared.behind > 0) filtered.push(pr);
    else log?.(`strict refresh #${pr.number} already current; skipping push wake`);
  }
  return { ready: filtered, unknown };
}

/**
 * Worker recheck live ancestry for GitHub (issue #1226): stale base.sha
 * and merge-state strings never decide. Returns a skip reason, or null
 * to proceed. Without the capability, returns null (today's gate).
 */
export async function checkRecheckLiveBehind(opts: {
  api: unknown;
  owner: string;
  repo: string;
  baseRef: string;
  headSha: string;
  prNumber: number;
  log?: (message: string) => void;
}): Promise<string | null> {
  if (!hasGithubLiveBehindCapability(opts.api)) return null;
  const live = await readGithubLiveBehind({
    api: opts.api as GithubLiveBehindApi,
    owner: opts.owner,
    repo: opts.repo,
    baseBranch: opts.baseRef,
    headSha: opts.headSha,
    ...(opts.log ? { log: opts.log } : {}),
  });
  if ("unknown" in live) {
    opts.log?.(`strict refresh ancestry unreadable for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${live.reason}`);
    return `strict refresh: compare unreadable (${live.reason})`;
  }
  if (!live.behind) return "strict refresh: not behind";
  return null;
}

/**
 * Pending-fix-loop probe for strict admission (issue #900). Returns true
 * when a follow-up job for the PR's head is queued or leased, meaning the
 * fix loop still owns the head even though its review may read green.
 * Ledger errors are the caller's to interpret; admission fails closed.
 */
export type StrictPendingFollowUp = (
  owner: string,
  repo: string,
  prNumber: number,
  headSha: string
) => boolean | Promise<boolean>;

/** Minimal ledger surface for the pending-fix-loop probe. */
export interface StrictFollowUpLedger {
  listInflight(limit?: number): Promise<
    ReadonlyArray<{
      kind: string;
      owner: string;
      repo: string;
      prNumber: number;
      headSha: string;
      state: string;
    }>
  >;
}

/**
 * Build the pending-fix-loop probe from the first ledger that exposes
 * `listInflight`. Webhook handlers pass their queue stores (which carry
 * more than their enqueue-only types declare); unit tests pass a stub.
 * Returns undefined when no ledger is available: callers then skip only
 * the fix-loop half of the gate.
 */
export function strictPendingFollowUpChecker(
  owner: string,
  repo: string,
  ...ledgers: Array<StrictFollowUpLedger | undefined | null | unknown>
): StrictPendingFollowUp | undefined {
  const ledger = ledgers.find(
    (candidate): candidate is StrictFollowUpLedger =>
      typeof (candidate as StrictFollowUpLedger | undefined)?.listInflight === "function"
  );
  if (!ledger) return undefined;
  return async (checkOwner: string, checkRepo: string, prNumber: number, headSha: string): Promise<boolean> => {
    if (checkOwner !== owner || checkRepo !== repo) return false;
    const rows = await ledger.listInflight(500);
    const want = (headSha ?? "").toLowerCase();
    return rows.some(
      (row) =>
        row?.kind === "follow-up" &&
        row?.owner === owner &&
        row?.repo === repo &&
        row?.prNumber === prNumber &&
        (row?.headSha ?? "").toLowerCase() === want &&
        (row?.state === "queued" || row?.state === "leased")
    );
  };
}

/** Jumi review verdict for one head, read from the forge's commit statuses. */
export type StrictReviewGreen = "green" | "not-green" | "unknown";

/**
 * Whether Jumi's own review (`jumi/opencode-review` commit status) is
 * successful on the head. `not-green` covers pending, missing, failure,
 * and warning verdicts; `unknown` covers unreadable checks (fail closed:
 * admission skips, the worker retries). Reads both statuses and check runs
 * because the verdict is posted as a status but fakes may stub either.
 */
export async function readStrictReviewGreen(opts: {
  api: Partial<Pick<IssueApi, "listCommitStatuses" | "listCheckRuns">>;
  owner: string;
  repo: string;
  headSha: string;
  log?: (message: string) => void;
}): Promise<StrictReviewGreen> {
  const listStatuses = opts.api?.listCommitStatuses;
  const listRuns = opts.api?.listCheckRuns;
  if (typeof listStatuses !== "function" && typeof listRuns !== "function") return "unknown";
  const checks: Check[] = [];
  let sawError = false;
  if (typeof listStatuses === "function") {
    try {
      checks.push(...(await listStatuses.call(opts.api, opts.owner, opts.repo, opts.headSha)));
    } catch (err) {
      sawError = true;
      opts.log?.(`strict refresh review status lookup failed: ${errorMessage(err)}`);
    }
  }
  if (typeof listRuns === "function") {
    try {
      checks.push(...(await listRuns.call(opts.api, opts.owner, opts.repo, opts.headSha)));
    } catch (err) {
      sawError = true;
      opts.log?.(`strict refresh review check lookup failed: ${errorMessage(err)}`);
    }
  }
  const verdicts = checks.filter((check) => check?.context === JUMI_REVIEW_CONTEXT);
  if (verdicts.some((check) => String(check?.state ?? check?.status ?? "").toLowerCase() === "success")) {
    return "green";
  }
  if (verdicts.length > 0) return "not-green";
  return sawError ? "unknown" : "not-green";
}

export type StrictReviewReadiness = "ready" | "not-green" | "unknown" | "followup-pending" | "followup-unknown";

/** Detailed review gate result used by live GitHub candidate scanning. */
export async function readStrictReviewReadiness(opts: {
  api: Partial<Pick<IssueApi, "listCommitStatuses" | "listCheckRuns">>;
  owner: string;
  repo: string;
  pr: Pull;
  hasPendingFollowUp?: StrictPendingFollowUp;
  log?: (message: string) => void;
}): Promise<StrictReviewReadiness> {
  const green = await readStrictReviewGreen({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    headSha: opts.pr.head.sha,
    ...(opts.log ? { log: opts.log } : {}),
  });
  if (green !== "green") {
    opts.log?.(`strict refresh #${opts.pr.number} review not green (${green}); skipping merge-only wake`);
    return green;
  }
  if (opts.hasPendingFollowUp) {
    try {
      if (await opts.hasPendingFollowUp(opts.owner, opts.repo, opts.pr.number, opts.pr.head.sha)) {
        return "followup-pending";
      }
    } catch (err) {
      opts.log?.(`strict refresh #${opts.pr.number} follow-up lookup failed: ${errorMessage(err)}`);
      return "followup-unknown";
    }
  }
  return "ready";
}

/**
 * Review half of the admission gate (issue #900): the head is only
 * refreshable when Jumi's review is green on it and no follow-up for the
 * head is queued or leased. A lookup error fails closed (not ready, no
 * terminal evidence): the next event or tick retries.
 */
export async function isReviewReadyForStrictRefresh(opts: {
  api: Partial<Pick<IssueApi, "listCommitStatuses" | "listCheckRuns">>;
  owner: string;
  repo: string;
  pr: Pull;
  hasPendingFollowUp?: StrictPendingFollowUp;
  log?: (message: string) => void;
}): Promise<boolean> {
  const readiness = await readStrictReviewReadiness(opts);
  if (readiness === "followup-pending") {
    opts.log?.(`strict refresh #${opts.pr.number} follow-up pending; skipping merge-only wake`);
  }
  return readiness === "ready";
}
