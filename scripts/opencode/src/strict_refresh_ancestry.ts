import { JUMI_REVIEW_CONTEXT } from "./ci.ts";
import type { IssueApi } from "./gitea_issues.ts";
import type { Check, Pull } from "./ports.ts";
import type { StrictRefreshSlotStore } from "./strict_refresh_queue.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Live target ancestry for GitHub strict refresh (issue #1226). Stale PR
 * `base.sha` values and `clean`, missing or computing merge-state strings
 * never decide freshness: for compare `live-target-SHA...head-SHA`,
 * `behind_by > 0` means behind and zero means current.
 */
type GithubLiveBehind = { behind: boolean; liveTip: string } | { unknown: true; reason: string };

type GithubLiveBehindApi = Partial<{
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
export function extractLiveBehindCount(value: {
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
  const getTip = api?.getBranchHeadSha;
  if (typeof getTip !== "function" || !baseBranch.trim() || !headSha.trim()) {
    return { unknown: true, reason: "branch tip unreadable (missing entrypoint)" };
  }
  let liveTip: string;
  try {
    const tip = await (getTip as NonNullable<GithubLiveBehindApi["getBranchHeadSha"]>).call(
      api,
      owner,
      repo,
      baseBranch
    );
    if (typeof tip !== "string" || !tip.trim()) {
      log?.(`strict refresh review-green branch tip unreadable for ${owner}/${repo}@${baseBranch}: empty tip`);
      return { unknown: true, reason: "branch tip unreadable (empty tip)" };
    }
    liveTip = tip.trim();
  } catch (err) {
    log?.(`strict refresh review-green branch tip unreadable for ${owner}/${repo}@${baseBranch}: ${errorMessage(err)}`);
    return { unknown: true, reason: `branch tip unreadable (${errorMessage(err)})` };
  }
  const compare = api?.compareCommits;
  if (typeof compare !== "function") {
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
    result = (await (compare as NonNullable<GithubLiveBehindApi["compareCommits"]>).call(
      api,
      owner,
      repo,
      `${liveTip}...${headSha.trim()}`
    )) as typeof result;
  } catch (err) {
    log?.(
      `strict refresh review-green compare unreadable for ${owner}/${repo}@${headSha.trim()}: ${errorMessage(err)}`
    );
    return { unknown: true, reason: `compare unreadable (${errorMessage(err)})` };
  }
  const behind = extractLiveBehindCount(result);
  if (behind === undefined) {
    log?.(
      `strict refresh review-green compare incomplete for ${owner}/${repo}@${headSha.trim()}: behind count unreadable`
    );
    return { unknown: true, reason: "compare incomplete (behind count unreadable)" };
  }
  return { behind: behind > 0, liveTip };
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
  const tipReader = (api as { getBranchHeadSha?: (o: string, r: string, b: string) => Promise<string> })
    .getBranchHeadSha;
  const compareFn = (
    api as {
      compareCommits?: (
        o: string,
        r: string,
        b: string
      ) => Promise<{ totalCommits?: unknown; behindBy?: unknown; behind_by?: unknown; total_commits?: unknown }>;
    }
  ).compareCommits;
  if (typeof tipReader !== "function" || typeof compareFn !== "function") {
    log?.(`strict refresh push ancestry unreadable for ${owner}/${repo}@${branch}: missing tip/compare entrypoint`);
    return { ready: [], unknown: true };
  }
  let liveTip: string | undefined;
  try {
    const tip = await tipReader.call(api, owner, repo, branch);
    if (typeof tip === "string" && tip.trim()) liveTip = tip.trim();
    else log?.(`strict refresh push branch tip unreadable for ${owner}/${repo}@${branch}: empty tip`);
  } catch (err) {
    log?.(`strict refresh push branch tip unreadable for ${owner}/${repo}@${branch}: ${errorMessage(err)}`);
  }
  if (!liveTip) return { ready: [], unknown: true };
  let unknown = false;
  const filtered: Pull[] = [];
  for (const pr of opts.ready) {
    try {
      const res = (await compareFn.call(api, owner, repo, `${liveTip}...${pr.head.sha}`)) as {
        totalCommits?: unknown;
        behindBy?: unknown;
        behind_by?: unknown;
        total_commits?: unknown;
      };
      const behind = extractLiveBehindCount(res);
      if (behind === undefined) {
        unknown = true;
        log?.(`strict refresh push compare incomplete for ${owner}/${repo}#${pr.number}: behind count unreadable`);
        continue;
      }
      if (behind > 0) filtered.push(pr);
      else log?.(`strict refresh #${pr.number} already current; skipping push wake`);
    } catch (err) {
      unknown = true;
      log?.(`strict refresh push compare unreadable for ${owner}/${repo}#${pr.number}: ${errorMessage(err)}`);
    }
  }
  return { ready: filtered, unknown };
}

/**
 * Review-green behind precondition for GitHub (issue #1226). `behind`
 * carries the live tip; `current` is terminal; `unknown` fails closed
 * through the durable obligation; `fallback` preserves today's gate
 * when the forge exposes no tip+compare.
 */
export async function requireGithubBehindForReviewGreen(opts: {
  api: unknown;
  owner: string;
  repo: string;
  baseBranch: string;
  headSha: string;
  prNumber: number;
  gitea: boolean;
  log?: (message: string) => void;
}): Promise<
  { kind: "behind"; liveTip: string } | { kind: "current" } | { kind: "unknown"; reason: string } | { kind: "fallback" }
> {
  if (opts.gitea) return { kind: "fallback" };
  if (!hasGithubLiveBehindCapability(opts.api)) return { kind: "fallback" };
  const live = await readGithubLiveBehind({
    api: opts.api as GithubLiveBehindApi,
    owner: opts.owner,
    repo: opts.repo,
    baseBranch: opts.baseBranch,
    headSha: opts.headSha,
    ...(opts.log ? { log: opts.log } : {}),
  });
  if ("unknown" in live) {
    opts.log?.(
      `strict refresh review-green ancestry unreadable for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${live.reason}`
    );
    return { kind: "unknown", reason: live.reason };
  }
  if (!live.behind) {
    opts.log?.(`strict refresh #${opts.prNumber} already current; skipping review-green wake`);
    return { kind: "current" };
  }
  return { kind: "behind", liveTip: live.liveTip };
}

/**
 * Apply live ancestry to the candidate that actually gets the turn
 * (issue #1226): the triggering head proved behind, but the slot may have
 * admitted an older ready PR. A current admitted head never earns a write
 * and an unreadable compare fails closed through the durable obligation.
 * A changed tip is written back onto the job and the held slot.
 */
export async function settleAdmittedLiveTip<Job extends { prNumber?: number; headSha?: string }>(opts: {
  api: unknown;
  owner: string;
  repo: string;
  baseBranch: string;
  liveBaseSha: string;
  admittedPrNumber: number;
  admittedHeadSha: string;
  job: Job;
  slots?: Pick<StrictRefreshSlotStore, "releaseIfHolder" | "touch">;
  nowMs: number;
  log?: (message: string) => void;
}): Promise<{ job: (Job & { strictBaseSha?: string }) | null; deferred: boolean }> {
  const admitted = await readGithubLiveBehind({
    api: opts.api as GithubLiveBehindApi,
    owner: opts.owner,
    repo: opts.repo,
    baseBranch: opts.baseBranch,
    headSha: opts.admittedHeadSha,
    ...(opts.log ? { log: opts.log } : {}),
  });
  if ("unknown" in admitted) {
    opts.log?.(
      `strict refresh review-green admitted ancestry unreadable for ${opts.owner}/${opts.repo}#${opts.job.prNumber}: ${admitted.reason}`
    );
    try {
      if (opts.slots && opts.job.prNumber && opts.job.headSha) {
        await opts.slots.releaseIfHolder(opts.owner, opts.repo, opts.baseBranch, opts.job.prNumber, opts.job.headSha, {
          nowMs: opts.nowMs,
        });
      }
    } catch {
      // Best-effort: the defer below still preserves the wake when free.
    }
    return { job: null, deferred: true };
  }
  if (!admitted.behind) {
    opts.log?.(`strict refresh #${opts.job.prNumber} already current; skipping review-green wake`);
    try {
      if (opts.slots && opts.job.prNumber && opts.job.headSha) {
        await opts.slots.releaseIfHolder(opts.owner, opts.repo, opts.baseBranch, opts.job.prNumber, opts.job.headSha, {
          nowMs: opts.nowMs,
        });
      }
    } catch {
      // Best-effort.
    }
    return { job: null, deferred: false };
  }
  if (admitted.liveTip !== opts.liveBaseSha) {
    const job = { ...opts.job, strictBaseSha: admitted.liveTip };
    try {
      await opts.slots?.touch(
        opts.owner,
        opts.repo,
        opts.baseBranch,
        opts.admittedPrNumber,
        opts.admittedHeadSha,
        admitted.liveTip,
        opts.nowMs,
        null
      );
    } catch {
      // Best-effort: the job already carries the fresh tip.
    }
    return { job, deferred: false };
  }
  return { job: opts.job, deferred: false };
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
