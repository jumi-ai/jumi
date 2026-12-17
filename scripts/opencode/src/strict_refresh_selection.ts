import { type IssueApi, isAssignedForeignPR, isEligibleWorkerPR, isInScopeJumiPR } from "./gitea_issues.ts";
import type { BranchProtection, Check, Pull } from "./ports.ts";
import {
  extractLiveBehindCount,
  hasGithubLiveBehindCapability,
  isReviewReadyForStrictRefresh,
  readStrictReviewReadiness,
  type StrictPendingFollowUp,
} from "./strict_refresh_ancestry.ts";
import { isGiteaStrictForge, resolveStrictPolicyWithFallback } from "./strict_refresh_gitea.ts";
import { compareStrictRefreshOrder, isStrictRefreshBlocked } from "./strict_refresh_queue.ts";
import { errorMessage } from "./util/error.ts";
import type { WebhookPolicy } from "./webhook.ts";

export type StrictPolicy = "strict" | "off" | "unknown";

export type StrictBranchApi = Pick<IssueApi, "getBranch">;

export type StrictRefreshPolicy = WebhookPolicy & {
  botUsername: string;
  ignoreConflictsLabel?: string;
};

export type StrictMergeApi = Partial<Pick<IssueApi, "getPR" | "getBranch" | "listCommitStatuses" | "listCheckRuns">>;

export async function resolveStrictPolicy(
  api: Partial<StrictBranchApi> | undefined,
  owner: string,
  repo: string,
  branch: string,
  log?: (message: string) => void
): Promise<StrictPolicy> {
  const getBranch = (api as StrictBranchApi | undefined)?.getBranch;
  if (typeof getBranch !== "function" || !branch.trim()) return "unknown";
  let fetched: BranchProtection;
  try {
    fetched = await (getBranch as (o: string, r: string, b: string) => Promise<BranchProtection>).call(
      api,
      owner,
      repo,
      branch
    );
  } catch (err) {
    log?.(`strict policy unreadable for ${owner}/${repo}@${branch}: ${errorMessage(err)}`);
    return "unknown";
  }
  if (fetched?.strict === true) return "strict";
  if (fetched?.strict === false) return "off";
  return "unknown";
}

export function isStrictRefreshCandidate(
  pr: Pull,
  owner: string,
  repo: string,
  botUsername: string,
  policy?: { botUsername: string; isPickedUp?: (issue: { assignee?: unknown; assignees?: unknown }) => boolean }
): boolean {
  if (!pr || typeof pr !== "object") return false;
  if (pr.state !== "open" || pr.merged) return false;
  if (pr.draft === true) return false;
  if (!pr.head?.repo || pr.head.repo.full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) return false;
  if (pr.autoMergeEnabled !== true) return false;
  if (!isEligibleWorkerPR(pr, owner, repo)) return false;
  if (isInScopeJumiPR(pr, owner, repo, botUsername)) return true;
  try {
    if (isAssignedForeignPR(pr, owner, repo, botUsername, policy as never)) return true;
  } catch {
    return false;
  }
  return false;
}

/** Suffix-tolerant required-context match (mirrors the CI gate's matcher). */
function strictRequiredMatches(checkContext: string | undefined, required: string): boolean {
  if (!checkContext) return false;
  if (checkContext === required) return true;
  if (checkContext.endsWith(` / ${required}`)) return true;
  if (required.endsWith(` / ${checkContext}`)) return true;
  if (checkContext.includes(` / ${required} (`)) return true;
  if (required.includes(` / ${checkContext} (`)) return true;
  return false;
}

/**
 * Terminal blocker for admission: a conflict (`mergeable === false` or
 * `dirty`) or a `blocked` head with a failed/errored required check. A
 * `blocked` head whose required checks are pending, missing, or unreadable
 * is not terminal: the holder keeps the slot and a pending candidate waits.
 * Callers pass the base branch's requiredContexts read for the strict gate,
 * so this adds no getBranch call.
 */
export async function isTerminallyStrictBlocked(opts: {
  api: StrictMergeApi;
  owner: string;
  repo: string;
  pr: Pull;
  requiredContexts?: string[];
  log?: (message: string) => void;
}): Promise<boolean> {
  const pr = opts.pr;
  if (!pr || typeof pr !== "object") return false;
  if (pr.mergeable === false) return true;
  const state = typeof pr.mergeableState === "string" ? pr.mergeableState.toLowerCase() : "";
  if (state === "dirty") return true;
  if (state !== "blocked") return false;
  const contexts = (opts.requiredContexts ?? []).filter((c) => typeof c === "string" && c.length > 0);
  if (contexts.length === 0) return false;
  const checks: Check[] = [];
  const listStatuses = opts.api?.listCommitStatuses;
  if (typeof listStatuses === "function") {
    try {
      checks.push(...(await listStatuses.call(opts.api, opts.owner, opts.repo, pr.head.sha)));
    } catch (err) {
      opts.log?.(`strict refresh status lookup failed for #${pr.number}: ${errorMessage(err)}`);
    }
  }
  const listRuns = opts.api?.listCheckRuns;
  if (typeof listRuns === "function") {
    try {
      checks.push(...(await listRuns.call(opts.api, opts.owner, opts.repo, pr.head.sha)));
    } catch (err) {
      opts.log?.(`strict refresh check lookup failed for #${pr.number}: ${errorMessage(err)}`);
    }
  }
  for (const required of contexts) {
    const match =
      checks.find((check) => check?.context === required) ??
      checks.find((check) => strictRequiredMatches(check?.context, required));
    const matchState = String(match?.state ?? match?.status ?? "").toLowerCase();
    if (matchState === "failure" || matchState === "error") return true;
  }
  return false;
}

/**
 * Fresh holder read for admission. GitHub's open-pull list carries no merge
 * state, so the holder is re-read with getPR (Gitea's list already maps
 * mergeable and skips the extra call). Unreadable falls back to the listed
 * pull, which keeps the slot.
 */
export async function strictHolderPull(opts: {
  api: StrictMergeApi;
  owner: string;
  repo: string;
  pulls: Pull[];
  prNumber: number;
  gitea: boolean;
  log?: (message: string) => void;
}): Promise<Pull | undefined> {
  const listed = opts.pulls.find((pr) => pr?.number === opts.prNumber);
  if (!listed) return undefined;
  const getPR = opts.api?.getPR;
  if (opts.gitea || typeof getPR !== "function") return listed;
  try {
    const got = await getPR.call(opts.api, opts.owner, opts.repo, opts.prNumber);
    if (got && typeof got === "object" && got.number === opts.prNumber) return got;
    return listed;
  } catch (err) {
    opts.log?.(`strict refresh holder #${opts.prNumber} unreadable; keeping listed state: ${errorMessage(err)}`);
    return listed;
  }
}

async function strictIgnoreLabel(
  // `getRepo` stays optional here; a settings read without it throws inside
  // `resolveRepoPolicy` and falls back to the deployment label below.
  api: Partial<Pick<IssueApi, "getRepo" | "getRepoFile">>,
  owner: string,
  repo: string,
  defaultBranch: string,
  deploymentLabel: string | undefined,
  _log?: (message: string) => void
): Promise<string> {
  const { normalizeIgnoreConflictsLabel } = await import("./ignore_conflicts.ts");
  let label = normalizeIgnoreConflictsLabel(deploymentLabel);
  try {
    const { fallbackPolicyDeployment, resolveRepoPolicy } = await import("./repo_policy.ts");
    const { isOwnerFileUnreadableError } = await import("./repo_settings.ts");
    if (typeof (api as { getRepoFile?: unknown }).getRepoFile === "function" && defaultBranch.trim()) {
      const repoPolicy = await resolveRepoPolicy(
        // A read without `getRepo` throws inside and falls back to the
        // deployment label via the catch below.
        { api: api as never, owner, repo, ref: defaultBranch },
        fallbackPolicyDeployment({ ignoreConflictsLabel: deploymentLabel }),
        { onUnreadable: "fallback" }
      ).catch((err: unknown) => {
        // Owner-file lookup error (forge error resolving/reading
        // `<owner>/jumi-config`, not a 404) fails closed: rethrow so the
        // caller treats the PR as left to the author instead of proceeding
        // with the deployment label that drops owner narrowing.
        if (isOwnerFileUnreadableError(err)) throw err;
        return undefined;
      });
      if (repoPolicy !== undefined) {
        // A deny load (owner-named invalid, status unreadable) also fails
        // closed: the deployment label would drop a custom owner label.
        if (
          repoPolicy.status === "unreadable" &&
          repoPolicy.load.state === "invalid" &&
          repoPolicy.load.error.includes("owner file")
        ) {
          const { ownerUnreadableError } = await import("./repo_settings.ts");
          throw ownerUnreadableError(repoPolicy.load.error);
        }
        label = repoPolicy.ignoreConflictsLabel;
      }
    }
  } catch (err) {
    const { isOwnerFileUnreadableError } = await import("./repo_settings.ts");
    // Owner-file lookup error fails closed upstream (left to author);
    // any other read error fails open to the deployment value.
    if (isOwnerFileUnreadableError(err)) throw err;
    // Fail-open to the deployment value.
  }
  return label;
}

/**
 * Ignore-conflicts guard for strict refresh. A labeled (or author-listed)
 * PR that Jumi has not committed to stays left to the author: no
 * default-branch merge from this path. Mirrors the conflict and
 * shared-waiter paths. Settings-unreadable fails closed (treated as left).
 */
export async function isStrictRefreshLeftToAuthor(
  // `getRepo` stays optional here because refresh callers thread broad forge
  // slices; a settings read without it still fails closed at runtime
  // (`loadRepoSettings` throws, and a throw resolves to left-to-author).
  api: Partial<Pick<IssueApi, "getRepo" | "listPullCommits" | "getRepoFile">> | undefined,
  owner: string,
  repo: string,
  pr: Pull,
  opts: { botUsername: string; ignoreConflictsLabel?: string; defaultBranch?: string },
  log?: (message: string) => void
): Promise<boolean> {
  const { hasIgnoreConflictsLabel, isIgnoreConflictsAuthor, isLeftToAuthor, loadIgnoreConflictsAuthors } = await import(
    "./ignore_conflicts.ts"
  );
  const defaultBranch = typeof opts.defaultBranch === "string" ? opts.defaultBranch : "";
  const authors = await loadIgnoreConflictsAuthors(api as never, owner, repo, defaultBranch || undefined, log).catch(
    () => undefined
  );
  if (authors === undefined) return true;
  let label: string;
  try {
    label = await strictIgnoreLabel(api ?? {}, owner, repo, defaultBranch, opts.ignoreConflictsLabel, log);
  } catch {
    // Owner-file lookup error fails closed (treated as left) so a 500/429
    // on `<owner>/jumi-config` never refreshes past an owner-narrowed label.
    return true;
  }
  const labeled = hasIgnoreConflictsLabel(pr, label);
  const viaAuthor = !labeled && isIgnoreConflictsAuthor(pr.user?.login, authors);
  if (!labeled && !viaAuthor) return false;
  return isLeftToAuthor(
    api as never,
    owner,
    repo,
    pr,
    {
      botUsername: opts.botUsername,
      ignoreConflictsLabel: label,
      ignoreConflictsAuthors: authors,
      prAuthor: pr.user?.login,
      defaultBranch: defaultBranch || undefined,
    },
    log
  );
}

export async function strictPolicyForBranch(
  api: unknown,
  owner: string,
  repo: string,
  branch: string,
  policy: StrictRefreshPolicy,
  defaultBranch: string,
  log?: (message: string) => void
): Promise<{ strict: StrictPolicy; requiredContexts?: string[] }> {
  if (isGiteaStrictForge(api, policy)) {
    return {
      strict: await resolveStrictPolicyWithFallback(api, owner, repo, branch, {
        forgeKind: "gitea",
        defaultBranch,
        log,
      }),
    };
  }
  // One branch read feeds both the strict gate and the blocked-vs-pending
  // check below (requiredContexts), so admission adds no extra getBranch.
  const getBranch = (api as Partial<StrictBranchApi> | undefined)?.getBranch;
  if (typeof getBranch !== "function" || !branch.trim()) return { strict: "unknown" };
  try {
    const fetched = await (getBranch as (o: string, r: string, b: string) => Promise<BranchProtection>).call(
      api,
      owner,
      repo,
      branch
    );
    const strict: StrictPolicy = fetched?.strict === true ? "strict" : fetched?.strict === false ? "off" : "unknown";
    return {
      strict,
      ...(Array.isArray(fetched?.requiredContexts) ? { requiredContexts: [...fetched.requiredContexts] } : {}),
    };
  } catch (err) {
    log?.(`strict policy unreadable for ${owner}/${repo}@${branch}: ${errorMessage(err)}`);
    return { strict: "unknown" };
  }
}

type LiveCompareApi = Partial<{
  getBranchHeadSha: (owner: string, repo: string, branch: string) => Promise<string>;
  compareCommits: (
    owner: string,
    repo: string,
    basehead: string
  ) => Promise<{
    totalCommits?: unknown;
    behindBy?: unknown;
    aheadBy?: unknown;
    behind_by?: unknown;
    ahead_by?: unknown;
    total_commits?: unknown;
  }>;
}>;

interface LiveTipState {
  tip?: string;
  unknownReason?: string;
}

async function readLiveTipOnce(opts: {
  api: LiveCompareApi;
  owner: string;
  repo: string;
  baseBranch: string;
  state: LiveTipState;
  log?: (message: string) => void;
}): Promise<LiveTipState> {
  if (opts.state.tip || opts.state.unknownReason) return opts.state;
  const getTip = opts.api.getBranchHeadSha;
  if (typeof getTip !== "function") {
    opts.state.unknownReason = "branch tip unreadable (missing entrypoint)";
    return opts.state;
  }
  try {
    const tip = await getTip.call(opts.api, opts.owner, opts.repo, opts.baseBranch);
    if (typeof tip === "string" && tip.trim()) {
      opts.state.tip = tip.trim();
      return opts.state;
    }
    opts.log?.(
      `strict refresh live branch tip unreadable for ${opts.owner}/${opts.repo}@${opts.baseBranch}: empty tip`
    );
    opts.state.unknownReason = "branch tip unreadable (empty tip)";
  } catch (err) {
    opts.log?.(
      `strict refresh live branch tip unreadable for ${opts.owner}/${opts.repo}@${opts.baseBranch}: ${errorMessage(err)}`
    );
    opts.state.unknownReason = `branch tip unreadable (${errorMessage(err)})`;
  }
  return opts.state;
}

export interface StrictReadyCollection {
  ready: Pull[];
  deferredReason?: string;
  unknown?: boolean;
  liveHandled?: boolean;
  liveTip?: string;
  currentPrNumbers?: number[];
}

/**
 * Collect PRs that are otherwise ready apart from branch freshness: the
 * existing strict-policy, same-repo, non-draft, Jumi-managed and
 * armed-auto-merge gates, plus the ignore-conflicts left-to-author guard.
 * Known terminal blockers (conflict or failing required checks) are filtered
 * here so an older blocked PR never holds the queue ahead of an
 * otherwise-ready one. Returned oldest first (created_at, PR number
 * tie-break).
 *
 * Merge state comes from the list on Gitea (its list endpoint already maps
 * mergeable) but GitHub's list carries none, so GitHub hydrates each
 * inspected candidate with getPR in order. With live target ancestry
 * available, a current GitHub head is skipped and the scan continues to the
 * oldest eligible armed head with `behind_by > 0`; temporary blockers and
 * read failures are reported as `deferredReason` instead of being treated as
 * a conclusive empty scan.
 */
export async function collectReadyStrictCandidates(opts: {
  pulls: Pull[];
  owner: string;
  repo: string;
  policy: StrictRefreshPolicy;
  api: Partial<
    Pick<IssueApi, "getRepo" | "getRepoFile" | "listPullCommits" | "getPR" | "listCommitStatuses" | "listCheckRuns">
  > &
    LiveCompareApi;
  defaultBranch: string;
  baseBranch: string;
  requiredContexts?: string[];
  terminal?: { prNumber: number; headSha: string; baseSha: string };
  baseSha: string;
  hasPendingFollowUp?: StrictPendingFollowUp;
  /** Review-last mode (issue #1100): admit without Jumi's green verdict. Off preserves today's order. */
  reviewLast?: boolean;
  log?: (message: string) => void;
}): Promise<StrictReadyCollection> {
  const { pulls, owner, repo, policy, api, defaultBranch, baseBranch, requiredContexts, terminal, baseSha, log } = opts;
  const gitea = isGiteaStrictForge(api, policy as { forgeKind?: string });
  const seen = new Set<number>();
  const prelim: Pull[] = [];
  for (const pr of pulls) {
    if (!pr || pr?.base?.ref !== baseBranch) continue;
    if (seen.has(pr.number)) continue;
    seen.add(pr.number);
    if (!isStrictRefreshCandidate(pr, owner, repo, policy.botUsername, policy)) continue;
    if (
      await isStrictRefreshLeftToAuthor(
        api,
        owner,
        repo,
        pr,
        { botUsername: policy.botUsername, ignoreConflictsLabel: policy.ignoreConflictsLabel, defaultBranch },
        log
      )
    ) {
      log?.(`strict refresh #${pr.number} left to author; skipping merge-only wake`);
      continue;
    }
    prelim.push(pr);
  }
  prelim.sort(compareStrictRefreshOrder);
  if (gitea || typeof (api as StrictMergeApi)?.getPR !== "function") {
    const ready: Pull[] = [];
    for (const pr of prelim) {
      if (isStrictRefreshBlocked(pr)) {
        log?.(`strict refresh #${pr.number} blocked (conflict or failing checks); skipping`);
        continue;
      }
      if (
        !opts.reviewLast &&
        !(await isReviewReadyForStrictRefresh({
          api,
          owner,
          repo,
          pr,
          ...(opts.hasPendingFollowUp ? { hasPendingFollowUp: opts.hasPendingFollowUp } : {}),
          ...(log ? { log } : {}),
        }))
      ) {
        continue;
      }
      ready.push(pr);
    }
    return { ready };
  }
  const liveGithub = !opts.reviewLast && hasGithubLiveBehindCapability(api);
  const getPR = (api as StrictMergeApi).getPR as NonNullable<StrictMergeApi["getPR"]>;
  const ready: Pull[] = [];
  if (liveGithub) {
    const currentPrNumbers: number[] = [];
    const tipState: LiveTipState = {};
    let deferredReason: string | undefined;
    let unknown = false;
    const defer = (reason: string, unknownFailure: boolean) => {
      if (!deferredReason) deferredReason = reason;
      if (unknownFailure) unknown = true;
    };
    for (const pr of prelim) {
      let fresh: Pull | undefined;
      try {
        const got = await getPR.call(api, owner, repo, pr.number);
        if (got && typeof got === "object" && got.number === pr.number) fresh = got;
      } catch (err) {
        log?.(`strict refresh #${pr.number} unreadable; skipping merge-only wake: ${errorMessage(err)}`);
      }
      const candidate = fresh ?? pr;
      if (fresh && !isStrictRefreshCandidate(fresh, owner, repo, policy.botUsername, policy)) continue;
      if (fresh) {
        if (await isTerminallyStrictBlocked({ api, owner, repo, pr: fresh, requiredContexts, log })) {
          log?.(`strict refresh #${pr.number} blocked (conflict or failing checks); skipping`);
          continue;
        }
      } else if (isStrictRefreshBlocked(pr)) {
        log?.(`strict refresh #${pr.number} blocked (conflict or failing checks); skipping`);
        continue;
      }
      const readiness = await readStrictReviewReadiness({
        api,
        owner,
        repo,
        pr: candidate,
        ...(opts.hasPendingFollowUp ? { hasPendingFollowUp: opts.hasPendingFollowUp } : {}),
        ...(log ? { log } : {}),
      });
      if (readiness === "followup-pending") {
        log?.(`strict refresh #${candidate.number} follow-up pending; deferring merge-only wake`);
        defer("follow-up pending", false);
        continue;
      }
      if (readiness !== "ready") {
        if (readiness === "unknown" || readiness === "followup-unknown") {
          defer(readiness === "unknown" ? "review status unreadable" : "follow-up lookup failed", true);
          break;
        }
        continue;
      }
      const tipReady = await readLiveTipOnce({
        api,
        owner,
        repo,
        baseBranch,
        state: tipState,
        ...(log ? { log } : {}),
      });
      if (!tipReady.tip) {
        defer(tipReady.unknownReason ?? "branch tip unreadable", true);
        break;
      }
      if (
        terminal &&
        terminal.prNumber === candidate.number &&
        (terminal.headSha ?? "").toLowerCase() === (candidate.head.sha ?? "").toLowerCase() &&
        (terminal.baseSha ?? "").toLowerCase() === tipReady.tip.toLowerCase()
      ) {
        continue;
      }
      let behind: number | undefined;
      try {
        const res = await api.compareCommits?.call(api, owner, repo, `${tipReady.tip}...${candidate.head.sha}`);
        behind = extractLiveBehindCount(res ?? {});
      } catch (err) {
        log?.(`strict refresh live compare unreadable for ${owner}/${repo}#${candidate.number}: ${errorMessage(err)}`);
        defer(`compare unreadable (${errorMessage(err)})`, true);
        break;
      }
      if (behind === undefined) {
        log?.(
          `strict refresh live compare incomplete for ${owner}/${repo}#${candidate.number}: behind count unreadable`
        );
        defer("compare incomplete (behind count unreadable)", true);
        break;
      }
      if (behind <= 0) {
        currentPrNumbers.push(candidate.number);
        log?.(`strict refresh #${candidate.number} already current; skipping merge-only wake`);
        continue;
      }
      ready.push(candidate);
      break;
    }
    return {
      ready,
      liveHandled: true,
      ...(deferredReason ? { deferredReason } : {}),
      ...(unknown ? { unknown: true } : {}),
      ...(tipState.tip ? { liveTip: tipState.tip } : {}),
      ...(currentPrNumbers.length > 0 ? { currentPrNumbers } : {}),
    };
  }
  for (const pr of prelim) {
    let fresh: Pull | undefined;
    try {
      const got = await getPR.call(api, owner, repo, pr.number);
      if (got && typeof got === "object" && got.number === pr.number) fresh = got;
    } catch (err) {
      log?.(`strict refresh #${pr.number} unreadable; skipping merge-only wake: ${errorMessage(err)}`);
    }
    if (!fresh) {
      // A mismatched or unreadable read falls back to the listed state
      // instead of dropping the PR: the pre-hydration behavior.
      if (isStrictRefreshBlocked(pr)) {
        log?.(`strict refresh #${pr.number} blocked (conflict or failing checks); skipping`);
        continue;
      }
      if (
        !opts.reviewLast &&
        !(await isReviewReadyForStrictRefresh({
          api,
          owner,
          repo,
          pr,
          ...(opts.hasPendingFollowUp ? { hasPendingFollowUp: opts.hasPendingFollowUp } : {}),
          ...(log ? { log } : {}),
        }))
      ) {
        continue;
      }
      ready.push(pr);
      break;
    }
    if (await isTerminallyStrictBlocked({ api, owner, repo, pr: fresh, requiredContexts, log })) {
      log?.(`strict refresh #${pr.number} blocked (conflict or failing checks); skipping`);
      continue;
    }
    if (
      !opts.reviewLast &&
      !(await isReviewReadyForStrictRefresh({
        api,
        owner,
        repo,
        pr: fresh,
        ...(opts.hasPendingFollowUp ? { hasPendingFollowUp: opts.hasPendingFollowUp } : {}),
        ...(log ? { log } : {}),
      }))
    ) {
      continue;
    }
    if (
      terminal &&
      terminal.prNumber === fresh.number &&
      (terminal.headSha ?? "").toLowerCase() === (fresh.head.sha ?? "").toLowerCase() &&
      (terminal.baseSha ?? "").toLowerCase() === (baseSha ?? "").toLowerCase()
    ) {
      continue;
    }
    ready.push(fresh);
    break;
  }
  return { ready };
}
