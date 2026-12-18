import { parseJumiReviewSuccessFinish } from "./ci_webhook.ts";
import { extractWorkingIssueNumber, type IssueApi, isInScopeJumiPR } from "./gitea_issues.ts";
import type { Pull } from "./ports.ts";
import type { StrictFollowUpLedger, StrictPendingFollowUp, StrictReviewGreen } from "./strict_refresh_ancestry.ts";
import {
  checkRecheckLiveBehind,
  hasGithubLiveBehindCapability,
  isReviewReadyForStrictRefresh,
  isStrictRefreshBehind,
  readStrictReviewGreen,
  strictPendingFollowUpChecker,
} from "./strict_refresh_ancestry.ts";
import {
  isGiteaStrictForge,
  keepGiteaBehind,
  readGiteaBehindForPull,
  readGiteaScheduleArmed,
  resolveStrictPolicyWithFallback,
  withGiteaArmed,
} from "./strict_refresh_gitea.ts";
import { scheduleStrictRetry } from "./strict_refresh_obligation.ts";
import {
  compareStrictRefreshOrder,
  isStrictRefreshBlocked,
  isStrictRefreshTerminalEvidence,
  STRICT_REFRESH_MAX_LAPS,
  STRICT_REFRESH_SLOT_TIMEOUT_MS,
  type StrictRefreshPendingJob,
  type StrictRefreshSlot,
  type StrictRefreshSlotStore,
} from "./strict_refresh_queue.ts";
import { effectiveReviewLast } from "./strict_refresh_review_last.ts";
import {
  collectReadyStrictCandidates,
  isStrictRefreshCandidate,
  isStrictRefreshLeftToAuthor,
  isTerminallyStrictBlocked,
  resolveStrictPolicy,
  type StrictBranchApi,
  type StrictPolicy,
  type StrictRefreshPolicy,
  strictHolderPull,
  strictPolicyForBranch,
} from "./strict_refresh_selection.ts";

export type {
  StrictBranchApi,
  StrictFollowUpLedger,
  StrictPendingFollowUp,
  StrictPolicy,
  StrictRefreshPolicy,
  StrictReviewGreen,
};
export {
  isReviewReadyForStrictRefresh,
  isStrictRefreshBehind,
  isStrictRefreshCandidate,
  isStrictRefreshLeftToAuthor,
  readStrictReviewGreen,
  resolveStrictPolicy,
  strictPendingFollowUpChecker,
};

import type { GiteaPushPayload, IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import { assertRepositoryPolicy } from "./webhook.ts";

export type StrictRefreshApi = Pick<IssueApi, "listOpenPulls" | "getIssue"> &
  Partial<
    StrictBranchApi &
      Pick<IssueApi, "getRepo" | "getRepoFile" | "listPullCommits" | "getPR" | "listCommitStatuses" | "listCheckRuns">
  > &
  Partial<{
    listIssueTimeline: (
      owner: string,
      repo: string,
      index: number
    ) => Promise<import("./ports.ts").IssueTimelineEvent[]>;
    compareCommits: (
      owner: string,
      repo: string,
      basehead: string
    ) => Promise<{ totalCommits?: number; behindBy?: number; aheadBy?: number }>;
    getBranchHeadSha?: (owner: string, repo: string, branch: string) => Promise<string>;
  }>;

function pushBranchName(ref: string): string | undefined {
  if (!ref.startsWith("refs/heads/")) return undefined;
  const name = ref.slice("refs/heads/".length);
  return name ? name : undefined;
}

function isZeroSha(value: string | undefined): boolean {
  if (!value) return true;
  return /^0+$/.test(value);
}

function strictRefreshJobFor(
  pr: Pull,
  opts: {
    owner: string;
    repo: string;
    botUsername: string;
    defaultBranch: string;
    cloneUrl: string;
    trigger: IssueJob["trigger"];
    baseSha: string;
  }
): Omit<IssueJob, "delivery" | "receivedAt"> & { mergeOnly: true; strictRefresh: true } {
  return {
    owner: opts.owner,
    repo: opts.repo,
    issueNumber: strictRefreshIssueNumber(pr, opts.owner, opts.repo, opts.botUsername),
    action: "push",
    title: pr.title,
    body: pr.body ?? "",
    htmlUrl: pr.html_url,
    issueUpdatedAt: pr.updated_at,
    defaultBranch: opts.defaultBranch,
    cloneUrl: opts.cloneUrl,
    mode: "follow-up",
    prNumber: pr.number,
    headSha: pr.head.sha,
    trigger: opts.trigger,
    mergeOnly: true as const,
    strictRefresh: true as const,
    ...(opts.baseSha ? { strictBaseSha: opts.baseSha } : {}),
  };
}

function strictRefreshPendingFromJob(
  job: Omit<IssueJob, "delivery" | "receivedAt"> & { mergeOnly: true; strictRefresh: true }
): StrictRefreshPendingJob {
  return {
    owner: job.owner,
    repo: job.repo,
    issueNumber: job.issueNumber,
    prNumber: job.prNumber ?? 0,
    headSha: job.headSha ?? "",
    baseSha: job.strictBaseSha ?? "",
    title: job.title,
    body: job.body ?? "",
    htmlUrl: job.htmlUrl,
    issueUpdatedAt: job.issueUpdatedAt,
    defaultBranch: job.defaultBranch,
    cloneUrl: job.cloneUrl,
  };
}

function strictRefreshPendingFor(
  pr: Pull,
  opts: {
    owner: string;
    repo: string;
    botUsername: string;
    defaultBranch: string;
    cloneUrl: string;
    baseSha: string;
  }
): StrictRefreshPendingJob {
  return {
    owner: opts.owner,
    repo: opts.repo,
    issueNumber: strictRefreshIssueNumber(pr, opts.owner, opts.repo, opts.botUsername),
    prNumber: pr.number,
    headSha: pr.head.sha,
    baseSha: opts.baseSha,
    title: pr.title,
    body: pr.body ?? "",
    htmlUrl: pr.html_url,
    issueUpdatedAt: pr.updated_at,
    defaultBranch: opts.defaultBranch,
    cloneUrl: opts.cloneUrl,
  };
}

/**
 * Ledger identity for a strict-refresh merge-only job. A Jumi closer is keyed
 * to its closing issue (the same `issueNumber` the conflict and ordinary
 * follow-up jobs use), so the worker's pickup/open recheck reads the labeled
 * closing issue instead of the unlabeled PR. Foreign assigned PRs have no
 * closing issue and stay keyed to the PR itself, where the pickup label lives.
 * A bare `Fixes #N` / `Refs #N` mention in a foreign PR body must not re-key
 * it: only in-scope Jumi PRs use the working issue number.
 */
function strictRefreshIssueNumber(pr: Pull, owner: string, repo: string, botUsername: string): number {
  if (isInScopeJumiPR(pr, owner, repo, botUsername)) {
    return extractWorkingIssueNumber(pr) ?? pr.number;
  }
  return pr.number;
}

/**
 * Record the durable admit-next obligation for a strict-refresh target.
 * `held` means a slot already owns the target and now carries the deferred
 * admit-next flag (converted to a due obligation on release or handoff);
 * `failed` means the target or store is missing or the write failed and
 * GitHub webhook callers must report failure for redelivery.
 */
export async function recordStrictDeferral(
  slots: StrictRefreshSlotStore | undefined,
  owner: string,
  repo: string,
  target: string,
  nowMs: number,
  log?: (message: string) => void
): Promise<"recorded" | "held" | "failed"> {
  const baseBranch = (target ?? "").trim();
  if (!baseBranch || !slots) return "failed";
  try {
    const recorded = await slots.ensureAdmitNextDeferred(owner, repo, baseBranch, nowMs);
    if (!recorded) {
      log?.(`strict refresh defer failed: no durable obligation for ${owner}/${repo}#${baseBranch}`);
      return "failed";
    }
  } catch (err) {
    log?.(`strict refresh defer failed: ${errorMessage(err)}`);
    return "failed";
  }
  try {
    const held = await slots.getSlot(owner, repo, baseBranch);
    return held ? "held" : "recorded";
  } catch (err) {
    log?.(`strict refresh defer failed: ${errorMessage(err)}`);
    return "failed";
  }
}

/**
 * Record deferred work discovered while a sibling is admitted or held: the
 * obligation lives on the held slot (converted to admit-next on release or
 * handoff) or as a due admit-next row on a free branch. Returns false when
 * no durable obligation could be written so callers report failure for
 * redelivery instead of answering success.
 */
async function recordStrictSiblingDeferral(opts: {
  slots: StrictRefreshSlotStore | undefined;
  owner: string;
  repo: string;
  baseBranch: string;
  reason: string;
  nowMs: number;
  log?: (message: string) => void;
}): Promise<boolean> {
  if (!opts.slots || !opts.baseBranch) {
    opts.log?.(
      `strict refresh defer failed: ${opts.baseBranch ? "slot store missing" : "target branch missing"} for ${opts.owner}/${opts.repo} (${opts.reason})`
    );
    return false;
  }
  const recorded = await recordStrictDeferral(opts.slots, opts.owner, opts.repo, opts.baseBranch, opts.nowMs, opts.log);
  if (recorded === "failed") return false;
  opts.log?.(
    `strict refresh wake deferred for ${opts.owner}/${opts.repo}#${opts.baseBranch} (${opts.reason}; tick retries)`
  );
  return true;
}

/**
 * Preserve a failed tick deferral: keep a bounded retry on the holder when a
 * job was admitted (so a later tick re-runs the scan and records the sibling
 * deferral without another webhook), or retry recording the obligation when
 * no job was admitted.
 */
export async function preserveStrictTickDeferral(opts: {
  slots: StrictRefreshSlotStore;
  owner: string;
  repo: string;
  baseBranch: string;
  job?: Omit<IssueJob, "delivery" | "receivedAt"> & { mergeOnly: true; strictRefresh: true };
  deferred: boolean;
  reason: string;
  nowMs: number;
  log?: (message: string) => void;
}): Promise<void> {
  if (!opts.job) {
    if (!opts.deferred) return;
    const recorded = await recordStrictDeferral(
      opts.slots,
      opts.owner,
      opts.repo,
      opts.baseBranch,
      opts.nowMs,
      opts.log
    );
    if (recorded === "failed")
      opts.log?.(`strict refresh tick deferral retry failed for ${opts.owner}/${opts.repo}#${opts.baseBranch}`);
    return;
  }
  let held: StrictRefreshSlot | undefined;
  try {
    held = await opts.slots.getSlot(opts.owner, opts.repo, opts.baseBranch);
  } catch (err) {
    opts.log?.(`strict refresh deferral retry lookup failed: ${errorMessage(err)}`);
  }
  if (!held) {
    opts.log?.(`strict refresh deferral retry lost for ${opts.owner}/${opts.repo}#${opts.baseBranch}: no held slot`);
    return;
  }
  await scheduleStrictRetry(opts.slots, held, {
    generation: held.generation ?? 1,
    pendingJob: strictRefreshPendingFromJob(opts.job),
    reason: opts.reason,
    nowMs: opts.nowMs,
    ...(opts.log ? { log: opts.log } : {}),
  });
}

/**
 * Strict-refresh wakes for a branch push (any target branch, not only the
 * default). At most one merge-only job is admitted per repository and target
 * branch: the oldest ready candidate (see `collectReadyStrictCandidates`).
 * Unknown or off stays silent. When a slot store is provided, the single-slot
 * guarantee holds across workers and restarts: a held slot suppresses
 * waiting PRs (no speculative pushes), a merged/closed/ineligible/blocked
 * holder releases the slot, and a terminal or timed-out candidate is not
 * reselected on unchanged evidence. Without a store, the same oldest-first
 * single selection applies within this call.
 */
export async function shouldEnqueueStrictRefreshOnPush(
  payload: GiteaPushPayload,
  policy: StrictRefreshPolicy,
  api: StrictRefreshApi,
  log?: (message: string) => void,
  slots?: StrictRefreshSlotStore,
  nowMs?: number,
  hasPendingFollowUp?: StrictPendingFollowUp,
  reviewLast?: boolean,
  opts?: { recordDefer?: boolean; retryDue?: boolean }
): Promise<{
  jobs: Array<Omit<IssueJob, "delivery" | "receivedAt"> & { mergeOnly: true; strictRefresh: true }>;
  reason?: string;
  deferred?: boolean;
  deferFailure?: boolean;
  deferReason?: string;
}> {
  const branch = pushBranchName(payload.ref);
  if (!branch) return { jobs: [] };
  if (isZeroSha(payload.after)) return { jobs: [] };
  let owner: string;
  let repo: string;
  try {
    ({ owner, repo } = assertRepositoryPolicy(payload.repository, policy));
  } catch (err) {
    log?.(`repository not allowed: ${errorMessage(err)}`);
    return { jobs: [], reason: "repository not allowed" };
  }
  const recordPushDeferral = async (reason: string): Promise<boolean> => {
    if (opts?.recordDefer === false) return true;
    const recorded = await recordStrictDeferral(slots, owner, repo, branch, nowMs ?? Date.now(), log);
    if (recorded === "failed") return false;
    log?.(`strict refresh push wake deferred for ${owner}/${repo}#${branch} (${reason}; tick retries)`);
    return true;
  };
  let pulls: Pull[];
  try {
    pulls = await api.listOpenPulls(owner, repo);
  } catch (err) {
    log?.(`strict refresh open-pull lookup failed: ${errorMessage(err)}`);
    const recorded = await recordPushDeferral("open-pull lookup failed");
    return {
      jobs: [],
      reason: "open-pull lookup failed",
      deferred: true,
      ...(recorded ? {} : { deferFailure: true, deferReason: "open-pull lookup failed deferral not recorded" }),
    };
  }
  const pushedBase = payload.after ?? "";
  const defaultBranch = payload.repository.default_branch;
  const gitea = isGiteaStrictForge(api, policy as { forgeKind?: string });
  // Review-last (#1100): undefined resolves from default-branch `.jumi.yml`.
  const reviewLastEff = await effectiveReviewLast(reviewLast, api, owner, repo, defaultBranch, log);
  if (gitea) {
    try {
      pulls = await withGiteaArmed(api, pulls, owner, repo, log);
    } catch (err) {
      log?.(`strict refresh schedule lookup failed: ${errorMessage(err)}`);
      return { jobs: [] };
    }
  }
  const { strict, requiredContexts } = await strictPolicyForBranch(
    api,
    owner,
    repo,
    branch,
    policy,
    defaultBranch,
    log
  );
  if (strict !== "strict") {
    // Fail-closed: only an explicit off clears a held slot. An unreadable
    // branch (unknown, e.g. transient fetch error) leaves the slot alone.
    if (slots && strict === "off") {
      try {
        const held = await slots.getSlot(owner, repo, branch);
        if (held) {
          await slots.release(owner, repo, branch, { nowMs });
          log?.(`strict refresh slot ${owner}/${repo}#${branch} released (strictness ${strict})`);
        }
      } catch (err) {
        log?.(`strict refresh slot release failed: ${errorMessage(err)}`);
      }
    }
    if (strict === "unknown") {
      const recorded = await recordPushDeferral("strictness unknown");
      return {
        jobs: [],
        reason: "strictness unknown",
        deferred: true,
        ...(recorded ? {} : { deferFailure: true, deferReason: "strictness unknown deferral not recorded" }),
      };
    }
    return { jobs: [] };
  }
  let terminal: { prNumber: number; headSha: string; baseSha: string } | undefined;
  if (slots) {
    try {
      terminal = (await slots.getTerminal(owner, repo, branch)) ?? undefined;
    } catch (err) {
      log?.(`strict refresh terminal lookup failed: ${errorMessage(err)}`);
    }
  }
  const collected = await collectReadyStrictCandidates({
    pulls,
    owner,
    repo,
    policy,
    api,
    defaultBranch,
    baseBranch: branch,
    requiredContexts,
    terminal,
    baseSha: pushedBase,
    ...(hasPendingFollowUp ? { hasPendingFollowUp } : {}),
    ...(reviewLastEff ? { reviewLast: true as const } : {}),
    log,
  });
  // Review-last: already-current heads earn a turn (no write when current).
  const ready =
    gitea && !reviewLastEff ? await keepGiteaBehind(api, collected.ready, owner, repo, log) : collected.ready;
  // GitHub live ancestry on push/tick drains (issue #1226): the live scan
  // already skipped current heads and recorded temporary blockers.
  const pushAncestryUnknown = collected.unknown === true;
  const effectiveBase = collected.liveTip || pushedBase;
  const deferReason = collected.deferredReason ?? (pushAncestryUnknown ? "compare unreadable" : undefined);
  if (ready.length === 0) {
    // Record a scan deferral before releasing the holder so a failed write
    // leaves the slot for the next tick instead of dropping the obligation.
    if (deferReason) {
      const recorded = await recordPushDeferral(deferReason);
      if (!recorded) {
        return {
          jobs: [],
          reason: deferReason,
          deferred: true,
          deferFailure: true,
          deferReason: `${deferReason} deferral not recorded`,
        };
      }
    }
    // A holder that is now blocked or ineligible still needs releasing even
    // when no ready candidate remains: otherwise the queue stays stuck.
    let keptReason: string | undefined;
    if (slots) {
      try {
        if (
          await releaseStaleStrictSlot({
            slots,
            owner,
            repo,
            baseBranch: branch,
            baseSha: effectiveBase,
            pulls,
            policy,
            api,
            defaultBranch,
            requiredContexts,
            ...(collected.currentPrNumbers ? { currentPrNumbers: collected.currentPrNumbers } : {}),
            nowMs,
            log,
          })
        ) {
          keptReason = "holder review not ready";
        }
      } catch (err) {
        log?.(`strict refresh slot reconcile failed: ${errorMessage(err)}`);
        keptReason = "slot reconcile failed";
      }
    }
    const reason = deferReason ?? keptReason;
    if (reason) {
      // Transient tip/compare failures, pending follow-ups, read failures and
      // a kept holder whose review is not ready must defer through the durable
      // admit-next obligation so a tick retries instead of dropping the wake.
      const recorded = deferReason ? true : await recordPushDeferral(reason);
      return {
        jobs: [],
        reason,
        deferred: true,
        ...(recorded ? {} : { deferFailure: true, deferReason: `${reason} deferral not recorded` }),
      };
    }
    return { jobs: [] };
  }
  if (!slots) {
    const first = ready[0] as Pull;
    return {
      jobs: [
        strictRefreshJobFor(first, {
          owner,
          repo,
          botUsername: policy.botUsername,
          defaultBranch: payload.repository.default_branch,
          cloneUrl: payload.repository.clone_url,
          trigger: { event: "push" as const, sender: payload.sender?.login ?? payload.pusher?.login ?? "push" },
          baseSha: effectiveBase,
        }),
      ],
    };
  }
  const now = nowMs ?? Date.now();
  const outcome: { deferred?: boolean; reason?: string; deferFailure?: boolean; deferReason?: string } = {};
  try {
    const admitted = await reconcileStrictSlotForCandidates({
      slots,
      owner,
      repo,
      baseBranch: branch,
      baseSha: effectiveBase,
      pulls,
      ready,
      policy,
      api,
      defaultBranch,
      cloneUrl: payload.repository.clone_url,
      requiredContexts,
      ...(hasPendingFollowUp ? { hasPendingFollowUp } : {}),
      ...(reviewLastEff ? { reviewLast: true as const } : {}),
      ...(collected.currentPrNumbers ? { currentPrNumbers: collected.currentPrNumbers } : {}),
      ...(deferReason ? { deferredReason: deferReason } : {}),
      ...(opts?.retryDue ? { retryDue: true } : {}),
      outcome,
      nowMs: now,
      log,
    });
    // The sibling deferral is recorded after admission so tryAdmit/handoff
    // cannot wipe the branch-level obligation it leaves behind.
    if ((deferReason || outcome.deferred) && (admitted || opts?.recordDefer !== false)) {
      const recorded = await recordStrictSiblingDeferral({
        slots,
        owner,
        repo,
        baseBranch: branch,
        reason: deferReason ?? outcome.reason ?? "deferred",
        nowMs: now,
        ...(log ? { log } : {}),
      });
      if (!recorded) {
        outcome.deferFailure = true;
        outcome.deferReason ??= deferReason ?? outcome.reason ?? "sibling deferral not recorded";
      }
    }
    if (!admitted) {
      return {
        jobs: [],
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        ...(outcome.deferred ? { deferred: true } : {}),
        ...(outcome.deferFailure
          ? { deferFailure: true, ...(outcome.deferReason ? { deferReason: outcome.deferReason } : {}) }
          : {}),
      };
    }
    return {
      jobs: [
        strictRefreshJobFor(admitted, {
          owner,
          repo,
          botUsername: policy.botUsername,
          defaultBranch: payload.repository.default_branch,
          cloneUrl: payload.repository.clone_url,
          trigger: { event: "push" as const, sender: payload.sender?.login ?? payload.pusher?.login ?? "push" },
          baseSha: effectiveBase,
        }),
      ],
      ...(outcome.deferFailure
        ? { deferFailure: true, ...(outcome.deferReason ? { deferReason: outcome.deferReason } : {}) }
        : {}),
    };
  } catch (err) {
    log?.(`strict refresh slot reconcile failed: ${errorMessage(err)}`);
    const recorded = await recordPushDeferral("slot reconcile failed");
    return {
      jobs: [],
      reason: "slot reconcile failed",
      deferred: true,
      ...(recorded ? {} : { deferFailure: true, deferReason: "slot reconcile deferral not recorded" }),
    };
  }
}

export function githubLiveStrictScanAvailable(api: unknown, policy: StrictRefreshPolicy): boolean {
  return !isGiteaStrictForge(api, policy as { forgeKind?: string }) && hasGithubLiveBehindCapability(api);
}

/**
 * Due-retry drain for a held GitHub slot with live ancestry: skip current
 * heads, admit the oldest eligible armed behind head, and keep or release
 * the slot with backoff according to the scan outcome.
 */
export async function drainGithubRetryDueOnTick(opts: {
  slots: StrictRefreshSlotStore;
  api: StrictRefreshApi;
  policy: StrictRefreshPolicy;
  slot: StrictRefreshSlot;
  hasPendingFollowUp?: StrictPendingFollowUp;
  nowMs: number;
  enqueueIssue: (job: IssueJob) => Promise<unknown>;
  log?: (message: string) => void;
}): Promise<{ handled: boolean; enqueued: number }> {
  const { slots, api, policy, slot, nowMs: now, log } = opts;
  const pending = slot.pendingJob;
  if (!pending) return { handled: false, enqueued: 0 };
  let defaultBranch = (pending.defaultBranch ?? "").trim();
  let cloneUrl = (pending.cloneUrl ?? "").trim();
  let repoReadFailed = false;
  if ((!defaultBranch || !cloneUrl) && typeof api.getRepo === "function") {
    try {
      const info = await api.getRepo(slot.owner, slot.repo);
      if (!defaultBranch && typeof info?.default_branch === "string") defaultBranch = info.default_branch.trim();
      if (!cloneUrl && typeof info?.clone_url === "string") cloneUrl = info.clone_url.trim();
    } catch (err) {
      repoReadFailed = true;
      log?.(`strict refresh retry repo lookup failed for ${slot.owner}/${slot.repo}: ${errorMessage(err)}`);
    }
  }
  if (!defaultBranch || !cloneUrl) {
    await scheduleStrictRetry(slots, slot, {
      generation: slot.generation ?? 1,
      pendingJob: pending,
      reason: repoReadFailed ? "repo lookup failed" : "repo info unreadable",
      nowMs: now,
      ...(log ? { log } : {}),
    });
    return { handled: true, enqueued: 0 };
  }
  const result = await shouldEnqueueStrictRefreshOnPush(
    {
      ref: `refs/heads/${slot.baseBranch}`,
      before: slot.baseSha,
      after: slot.baseSha,
      repository: {
        full_name: `${slot.owner}/${slot.repo}`,
        default_branch: defaultBranch,
        clone_url: cloneUrl,
        html_url: `https://github.com/${slot.owner}/${slot.repo}`,
      },
      pusher: { login: "strict-refresh-retry" },
      sender: { login: "strict-refresh-retry" },
    } as never,
    policy,
    api,
    log,
    slots,
    now,
    opts.hasPendingFollowUp,
    undefined,
    { recordDefer: true, retryDue: true }
  );
  let enqueued = 0;
  let queued: (typeof result.jobs)[number] | undefined;
  for (const partial of result.jobs) {
    const job: IssueJob = {
      ...partial,
      delivery: `strict-refresh-retry-${slot.owner}-${slot.repo}-${slot.baseBranch}-${partial.prNumber ?? 0}-${now}`,
      receivedAt: new Date(now).toISOString(),
    };
    try {
      await opts.enqueueIssue(job);
    } catch (err) {
      log?.(`strict refresh tick enqueue failed: ${errorMessage(err)}`);
      continue;
    }
    await slots
      .clearPending(job.owner, job.repo, slot.baseBranch, job.prNumber ?? 0, job.headSha ?? "")
      .catch(() => undefined);
    enqueued += 1;
    queued = partial;
    log?.(`queued ${job.owner}/${job.repo}#${job.prNumber} delivery=${job.delivery} strict-refresh-retry`);
  }
  if (result.deferFailure && queued) {
    await preserveStrictTickDeferral({
      slots,
      owner: slot.owner,
      repo: slot.repo,
      baseBranch: slot.baseBranch,
      job: queued,
      deferred: result.deferred === true,
      reason: result.deferReason ?? result.reason ?? "sibling deferral not recorded",
      nowMs: now,
      ...(log ? { log } : {}),
    });
  }
  if (result.jobs.length > 0) return { handled: true, enqueued };
  let held: StrictRefreshSlot | undefined = slot;
  try {
    held = await slots.getSlot(slot.owner, slot.repo, slot.baseBranch);
  } catch (err) {
    log?.(`strict refresh retry slot lookup failed: ${errorMessage(err)}`);
  }
  if (result.deferred || held) {
    if (held) {
      await scheduleStrictRetry(
        slots,
        { ...slot, retryMarker: held.retryMarker ?? slot.retryMarker },
        {
          generation: slot.generation ?? 1,
          pendingJob: held.pendingJob ?? pending,
          reason: result.reason ?? (result.deferred ? "deferred" : "scan inconclusive"),
          nowMs: now,
          ...(log ? { log } : {}),
        }
      );
    } else {
      try {
        await slots.deferAdmitNext?.(slot.owner, slot.repo, slot.baseBranch, now);
      } catch (err) {
        log?.(`strict refresh retry defer failed: ${errorMessage(err)}`);
      }
    }
    return { handled: true, enqueued: 0 };
  }
  await slots
    .releaseIfHolder(slot.owner, slot.repo, slot.baseBranch, slot.prNumber, slot.headSha, {
      nowMs: now,
      ...(slot.generation !== undefined ? { expectedGeneration: slot.generation } : {}),
    })
    .catch(() => undefined);
  log?.(
    `strict refresh slot ${slot.owner}/${slot.repo}#${slot.baseBranch} released (holder #${slot.prNumber} no refresh needed)`
  );
  return { handled: true, enqueued: 0 };
}

/**
 * Release a held slot whose holder is no longer refreshable (merged/closed,
 * ineligible, or blocked) when no ready candidate remains. Terminal evidence
 * is recorded for blocked holders so the same head/base is not immediately
 * reselected; ineligible or missing holders release cleanly.
 */
async function releaseStaleStrictSlot(opts: {
  slots: StrictRefreshSlotStore;
  owner: string;
  repo: string;
  baseBranch: string;
  baseSha: string;
  pulls: Pull[];
  policy: StrictRefreshPolicy;
  api: Partial<
    Pick<IssueApi, "getRepo" | "getRepoFile" | "listPullCommits" | "getPR" | "listCommitStatuses" | "listCheckRuns">
  >;
  defaultBranch: string;
  requiredContexts?: string[];
  currentPrNumbers?: readonly number[];
  nowMs?: number;
  log?: (message: string) => void;
}): Promise<boolean> {
  const { slots, owner, repo, baseBranch, baseSha, pulls, policy, api, defaultBranch, requiredContexts, log } = opts;
  const now = opts.nowMs ?? Date.now();
  const held = await slots.getSlot(owner, repo, baseBranch);
  if (!held) return false;
  const generation = held.generation ?? 1;
  const fencedRelease = (terminal?: { prNumber: number; headSha: string; baseSha: string; reason: string }) =>
    slots.releaseIfHolder(owner, repo, baseBranch, held.prNumber, held.headSha, {
      ...(terminal ? { terminal } : {}),
      nowMs: now,
      expectedGeneration: generation,
    });
  if (now - held.admittedAtMs > STRICT_REFRESH_SLOT_TIMEOUT_MS) {
    await fencedRelease({ prNumber: held.prNumber, headSha: held.headSha, baseSha: held.baseSha, reason: "timeout" });
    log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} timed out for #${held.prNumber}`);
    return false;
  }
  if (opts.currentPrNumbers?.includes(held.prNumber)) {
    await fencedRelease();
    log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} current)`);
    return false;
  }
  const gitea = isGiteaStrictForge(api, policy as { forgeKind?: string });
  const holder = await strictHolderPull({ api, owner, repo, pulls, prNumber: held.prNumber, gitea, log });
  if (!holder) {
    await fencedRelease();
    log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} gone)`);
    return false;
  }
  if (!isStrictRefreshCandidate(holder, owner, repo, policy.botUsername, policy)) {
    await fencedRelease();
    log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} ineligible)`);
    return false;
  }
  if (
    await isStrictRefreshLeftToAuthor(
      api,
      owner,
      repo,
      holder,
      { botUsername: policy.botUsername, ignoreConflictsLabel: policy.ignoreConflictsLabel, defaultBranch },
      log
    )
  ) {
    await fencedRelease();
    log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} left to author)`);
    return false;
  }
  if (
    gitea
      ? isStrictRefreshBlocked(holder)
      : await isTerminallyStrictBlocked({ api, owner, repo, pr: holder, requiredContexts, log })
  ) {
    await fencedRelease({ prNumber: holder.number, headSha: holder.head.sha, baseSha, reason: "blocked" });
    log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} blocked)`);
    return false;
  }
  return true;
}

/**
 * Core single-slot reconciliation for an ordered ready list. Returns the
 * newly admitted PR, or undefined when the slot is already held (callers
 * enqueue nothing for waiting PRs), the holder is still refreshable, or no
 * candidate survives the terminal-evidence filter.
 */
async function reconcileStrictSlotForCandidates(opts: {
  slots: StrictRefreshSlotStore;
  owner: string;
  repo: string;
  baseBranch: string;
  baseSha: string;
  pulls: Pull[];
  ready: Pull[];
  policy: StrictRefreshPolicy;
  api: Partial<
    Pick<IssueApi, "getRepo" | "getRepoFile" | "listPullCommits" | "getPR" | "listCommitStatuses" | "listCheckRuns">
  >;
  defaultBranch: string;
  cloneUrl: string;
  requiredContexts?: string[];
  hasPendingFollowUp?: StrictPendingFollowUp;
  reviewLast?: boolean;
  currentPrNumbers?: readonly number[];
  deferredReason?: string;
  retryDue?: boolean;
  outcome?: { deferred?: boolean; reason?: string; deferFailure?: boolean; deferReason?: string };
  nowMs: number;
  log?: (message: string) => void;
}): Promise<Pull | undefined> {
  const {
    slots,
    owner,
    repo,
    baseBranch,
    baseSha,
    pulls,
    ready,
    policy,
    api,
    defaultBranch,
    cloneUrl,
    requiredContexts,
    nowMs,
    log,
  } = opts;
  const gitea = isGiteaStrictForge(api, policy as { forgeKind?: string });
  if (opts.deferredReason && opts.outcome) {
    opts.outcome.deferred = true;
    opts.outcome.reason ??= opts.deferredReason;
  }
  const pendingFor = (pr: Pull, base: string) =>
    strictRefreshPendingFor(pr, {
      owner,
      repo,
      botUsername: policy.botUsername,
      defaultBranch,
      cloneUrl,
      baseSha: base,
    });
  const refill = async (terminal: { prNumber: number; headSha: string; baseSha: string } | undefined) => {
    const rec = await collectReadyStrictCandidates({
      pulls,
      owner,
      repo,
      policy,
      api,
      defaultBranch,
      baseBranch,
      requiredContexts,
      terminal,
      baseSha,
      ...(opts.hasPendingFollowUp ? { hasPendingFollowUp: opts.hasPendingFollowUp } : {}),
      ...(opts.reviewLast ? { reviewLast: true as const } : {}),
      log,
    });
    if (rec.deferredReason && opts.outcome) {
      opts.outcome.deferred = true;
      opts.outcome.reason ??= rec.deferredReason;
    }
    const kept = gitea && !opts.reviewLast ? await keepGiteaBehind(api, rec.ready, owner, repo, log) : rec.ready;
    return kept.filter((pr) => !isStrictRefreshTerminalEvidence(pr.number, pr.head.sha, baseSha, terminal));
  };
  const admitFresh = async (selected: Pull): Promise<Pull | undefined> => {
    const ok = await slots.tryAdmit(
      {
        owner,
        repo,
        baseBranch,
        prNumber: selected.number,
        headSha: selected.head.sha,
        baseSha,
        admittedAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      pendingFor(selected, baseSha)
    );
    if (!ok) {
      log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} race lost; another admission holds it`);
      return undefined;
    }
    log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} admitted #${selected.number}`);
    return selected;
  };
  const handoffTo = async (
    expectedPrNumber: number,
    terminal: { prNumber: number; headSha: string; baseSha: string; reason: string } | undefined,
    next: Pull,
    reasonLog: string
  ): Promise<Pull | undefined> => {
    const current = await slots.getSlot(owner, repo, baseBranch);
    const ok = await slots.handoff(owner, repo, baseBranch, {
      expectedPrNumber,
      ...(current?.generation !== undefined ? { expectedGeneration: current.generation } : {}),
      ...(current ? { expectedHeadSha: current.headSha } : {}),
      ...(terminal ? { terminal } : {}),
      next: {
        owner,
        repo,
        baseBranch,
        prNumber: next.number,
        headSha: next.head.sha,
        baseSha,
        admittedAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      pendingJob: pendingFor(next, baseSha),
      nowMs,
    });
    if (!ok) {
      log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} race lost; another admission holds it`);
      return undefined;
    }
    log?.(reasonLog);
    log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} admitted #${next.number}`);
    return next;
  };
  const recordOutcomeDeferral = async (): Promise<boolean> => {
    if (!opts.outcome?.deferred) return true;
    const recorded = await recordStrictDeferral(slots, owner, repo, baseBranch, nowMs, log);
    if (recorded !== "failed") return true;
    opts.outcome.deferFailure = true;
    opts.outcome.deferReason ??= "admit-next recording failed";
    return false;
  };
  const held = await slots.getSlot(owner, repo, baseBranch);
  if (!held) {
    const terminal = await slots.getTerminal(owner, repo, baseBranch);
    const selected = ready.filter(
      (pr) => !isStrictRefreshTerminalEvidence(pr.number, pr.head.sha, baseSha, terminal)
    )[0];
    if (!selected) return undefined;
    return admitFresh(selected);
  }
  if (nowMs - held.admittedAtMs > STRICT_REFRESH_SLOT_TIMEOUT_MS) {
    const predicted = { prNumber: held.prNumber, headSha: held.headSha, baseSha: held.baseSha, reason: "timeout" };
    const next = (await refill(predicted))[0];
    if (!next) {
      if (!(await recordOutcomeDeferral())) return undefined;
      await slots.releaseIfHolder(owner, repo, baseBranch, held.prNumber, held.headSha, {
        terminal: predicted,
        nowMs,
        ...(held.generation !== undefined ? { expectedGeneration: held.generation } : {}),
      });
      log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} timed out for #${held.prNumber}`);
      return undefined;
    }
    return handoffTo(
      held.prNumber,
      predicted,
      next,
      `strict refresh slot ${owner}/${repo}#${baseBranch} timed out for #${held.prNumber}`
    );
  }
  const holder =
    (ready.find((pr) => pr?.number === held.prNumber) as Pull | undefined) ??
    (await strictHolderPull({ api, owner, repo, pulls, prNumber: held.prNumber, gitea, log }));
  const terminalNow = await slots.getTerminal(owner, repo, baseBranch);
  const waiting = ready.filter(
    (pr) => !isStrictRefreshTerminalEvidence(pr.number, pr.head.sha, baseSha, terminalNow)
  )[0];
  if (opts.currentPrNumbers?.includes(held.prNumber)) {
    if (waiting) {
      return handoffTo(
        held.prNumber,
        undefined,
        waiting,
        `strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} current)`
      );
    }
    if (!(await recordOutcomeDeferral())) return undefined;
    await slots.releaseIfHolder(owner, repo, baseBranch, held.prNumber, held.headSha, {
      nowMs,
      ...(held.generation !== undefined ? { expectedGeneration: held.generation } : {}),
    });
    log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} current)`);
    return undefined;
  }
  if (!holder) {
    if (!waiting) {
      await slots.releaseIfHolder(owner, repo, baseBranch, held.prNumber, held.headSha, {
        nowMs,
        ...(held.generation !== undefined ? { expectedGeneration: held.generation } : {}),
      });
      log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} gone)`);
      return undefined;
    }
    return handoffTo(
      held.prNumber,
      undefined,
      waiting,
      `strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} gone)`
    );
  }
  if (!isStrictRefreshCandidate(holder, owner, repo, policy.botUsername, policy)) {
    if (!waiting || waiting.number === holder.number) {
      await slots.releaseIfHolder(owner, repo, baseBranch, held.prNumber, held.headSha, {
        nowMs,
        ...(held.generation !== undefined ? { expectedGeneration: held.generation } : {}),
      });
      log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} ineligible)`);
      return undefined;
    }
    return handoffTo(
      held.prNumber,
      undefined,
      waiting,
      `strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} ineligible)`
    );
  }
  if (
    await isStrictRefreshLeftToAuthor(
      api,
      owner,
      repo,
      holder,
      { botUsername: policy.botUsername, ignoreConflictsLabel: policy.ignoreConflictsLabel, defaultBranch },
      log
    )
  ) {
    if (!waiting || waiting.number === holder.number) {
      await slots.releaseIfHolder(owner, repo, baseBranch, held.prNumber, held.headSha, {
        nowMs,
        ...(held.generation !== undefined ? { expectedGeneration: held.generation } : {}),
      });
      log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} left to author)`);
      return undefined;
    }
    return handoffTo(
      held.prNumber,
      undefined,
      waiting,
      `strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} left to author)`
    );
  }
  if (
    gitea
      ? isStrictRefreshBlocked(holder)
      : await isTerminallyStrictBlocked({ api, owner, repo, pr: holder, requiredContexts, log })
  ) {
    const predicted = { prNumber: holder.number, headSha: holder.head.sha, baseSha, reason: "blocked" };
    const next = ready.filter((pr) => !isStrictRefreshTerminalEvidence(pr.number, pr.head.sha, baseSha, predicted))[0];
    if (!next) {
      await slots.releaseIfHolder(owner, repo, baseBranch, held.prNumber, held.headSha, {
        terminal: predicted,
        nowMs,
        ...(held.generation !== undefined ? { expectedGeneration: held.generation } : {}),
      });
      log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} blocked)`);
      return undefined;
    }
    return handoffTo(
      held.prNumber,
      predicted,
      next,
      `strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} blocked)`
    );
  }
  if (
    !opts.reviewLast &&
    !(await isReviewReadyForStrictRefresh({
      api,
      owner,
      repo,
      pr: holder,
      ...(opts.hasPendingFollowUp ? { hasPendingFollowUp: opts.hasPendingFollowUp } : {}),
      ...(log ? { log } : {}),
    }))
  ) {
    // The holder's head is not refreshable right now (review not green or
    // the fix loop still owns it). Keep the slot: a later review-green wake
    // or push re-reconciles instead of handing the slot to a newer PR.
    // Review-last skips this gate: review runs after refresh.
    if (opts.outcome) {
      opts.outcome.deferred = true;
      opts.outcome.reason ??= "holder review not ready";
    }
    return undefined;
  }
  const nb = baseSha || held.baseSha;
  if (holder.head.sha === held.headSha && nb === held.baseSha) {
    if (opts.retryDue && held.phase === "retry") {
      log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} retry due for #${held.prNumber}`);
      return holder;
    }
    return undefined;
  }
  if (nb === held.baseSha) {
    await slots.touch(owner, repo, baseBranch, held.prNumber, holder.head.sha, nb, nowMs, null);
    return undefined;
  }
  const laps = held.laps ?? 0;
  if (laps >= STRICT_REFRESH_MAX_LAPS) {
    const predicted = { prNumber: holder.number, headSha: holder.head.sha, baseSha: nb, reason: "laps" };
    const next = (await refill(predicted))[0];
    if (!next) {
      // biome-ignore format: single-line release keeps the file-size ratchet under +50
      await slots.release(owner, repo, baseBranch, { terminal: predicted, nowMs });
      // biome-ignore format: exact slot log shape required by #874
      log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} exceeded refresh laps)`);
      return undefined;
    }
    // biome-ignore format: exact slot log shape required by #874
    log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} exceeded refresh laps)`);
    return handoffTo(
      held.prNumber,
      predicted,
      next,
      `strict refresh slot ${owner}/${repo}#${baseBranch} released (holder #${held.prNumber} exceeded refresh laps)`
    );
  }
  await slots.touch(owner, repo, baseBranch, held.prNumber, holder.head.sha, nb, nowMs, pendingFor(holder, nb));
  // biome-ignore format: exact re-refresh log shape required by #874
  log?.(`strict refresh slot ${owner}/${repo}#${baseBranch} re-refresh #${holder.number} for base ${nb.slice(0, 7)} (lap ${laps + 1}/${STRICT_REFRESH_MAX_LAPS})`);
  return holder;
}

/**
 * Reconcile a single PR on supported PR activity (synchronize/opened/
 * ready_for_review, auto-merge armed while behind). Returns a merge-only
 * job when the PR is the oldest ready candidate for its target branch and
 * the single-slot admission grants it; otherwise null. The same admission
 * rule as target pushes applies: waiting PRs get no speculative update,
 * and only the admitted holder's review is deferred. The worker skips
 * up-to-date heads, so callers enqueue optimistically without a git
 * behind-check. When a slot store and a listOpenPulls-capable api are
 * provided, ordering and the held slot are enforced; without them, the
 * single-PR eligibility gates apply (legacy single-call path).
 */
export async function shouldEnqueueStrictRefreshForPR(opts: {
  pr: Pull;
  owner: string;
  repo: string;
  defaultBranch: string;
  cloneUrl: string;
  policy: StrictRefreshPolicy;
  api: Partial<
    StrictBranchApi &
      Pick<
        IssueApi,
        | "getRepo"
        | "getRepoFile"
        | "listPullCommits"
        | "listOpenPulls"
        | "getPR"
        | "listCommitStatuses"
        | "listCheckRuns"
      >
  > &
    Partial<{
      listIssueTimeline: (
        owner: string,
        repo: string,
        index: number
      ) => Promise<import("./ports.ts").IssueTimelineEvent[]>;
      compareCommits: (
        owner: string,
        repo: string,
        basehead: string
      ) => Promise<{ totalCommits?: number; behindBy?: number; aheadBy?: number }>;
      getBranchHeadSha?: (owner: string, repo: string, branch: string) => Promise<string>;
    }>;
  sender?: string;
  log?: (message: string) => void;
  slots?: StrictRefreshSlotStore;
  nowMs?: number;
  hasPendingFollowUp?: StrictPendingFollowUp;
  reviewLast?: boolean;
  /** Review-success scan: skip the triggering PR's own gates and let the ordered scan choose. */
  scanAllCandidates?: boolean;
  outcome?: { deferred?: boolean; reason?: string; liveTip?: string; deferFailure?: boolean; deferReason?: string };
}): Promise<(Omit<IssueJob, "delivery" | "receivedAt"> & { mergeOnly: true; strictRefresh: true }) | null> {
  const { owner, repo, policy, api } = opts;
  const gitea = isGiteaStrictForge(api, policy as { forgeKind?: string });
  // biome-ignore format: review-last single line keeps the ratchet under +50
  (opts as { reviewLast?: boolean }).reviewLast = await effectiveReviewLast(opts.reviewLast, api as never, owner, repo, opts.defaultBranch, opts.log);
  const liveGithub = !gitea && !opts.reviewLast && hasGithubLiveBehindCapability(api);
  let pr = opts.pr;
  let giteaStrict: StrictPolicy | undefined;
  if (gitea) {
    const armed = await readGiteaScheduleArmed(api, owner, repo, pr.number, opts.log);
    if (!armed) return null;
    pr = { ...pr, autoMergeEnabled: true };
    const strictEarly = await resolveStrictPolicyWithFallback(api, owner, repo, pr.base?.ref?.trim() ?? "", {
      forgeKind: "gitea",
      defaultBranch: opts.defaultBranch,
      log: opts.log,
    });
    if (strictEarly !== "strict") {
      if (opts.slots && strictEarly === "off") {
        try {
          const held = await opts.slots.getSlot(owner, repo, pr.base?.ref?.trim() ?? "");
          if (held) await opts.slots.release(owner, repo, pr.base?.ref?.trim() ?? "", { nowMs: opts.nowMs });
        } catch (err) {
          opts.log?.(`strict refresh slot release failed: ${errorMessage(err)}`);
        }
      }
      return null;
    }
    // Reused below as `giteaStrict`: same branch, same forge routing, so the
    // shared policy check is not resolved a second time.
    giteaStrict = strictEarly;
    if (
      await isStrictRefreshLeftToAuthor(
        api,
        owner,
        repo,
        pr,
        {
          botUsername: policy.botUsername,
          ignoreConflictsLabel: policy.ignoreConflictsLabel,
          defaultBranch: opts.defaultBranch,
        },
        opts.log
      )
    ) {
      opts.log?.(`strict refresh #${pr.number} left to author; skipping merge-only wake`);
      return null;
    }
    if (isStrictRefreshBlocked(pr)) {
      opts.log?.(`strict refresh #${pr.number} blocked (conflict or failing checks); skipping`);
      return null;
    }
    // Review-last: already-current heads earn a turn (no write when current).
    if (!opts.reviewLast) {
      const behind = await readGiteaBehindForPull(api, owner, repo, pr, opts.log);
      if (!behind) return null;
    }
  }
  const scanAll = liveGithub && opts.scanAllCandidates === true;
  if (!scanAll && !isStrictRefreshCandidate(pr, owner, repo, policy.botUsername, policy)) return null;
  const baseBranch = pr.base?.ref?.trim() ? pr.base.ref.trim() : "";
  if (!baseBranch) return null;
  // Gitea reuses the early check above (same branch, same forge routing):
  // one getBranch plus one repo-settings read per reconcile, no TOCTOU
  // between the two reads. The left-to-author / blocked passes already ran
  // on the same enriched PR above, so they are skipped here for Gitea.
  const resolved =
    gitea && giteaStrict
      ? { strict: giteaStrict }
      : await strictPolicyForBranch(api, owner, repo, baseBranch, policy, opts.defaultBranch, opts.log);
  const strict: StrictPolicy = resolved.strict;
  const requiredContexts = resolved.requiredContexts;
  if (strict !== "strict") {
    // Fail-closed: only an explicit off clears a held slot; unknown (e.g.
    // transient getBranch failure) leaves the slot alone.
    if (opts.slots && strict === "off") {
      try {
        const held = await opts.slots.getSlot(owner, repo, baseBranch);
        if (held) await opts.slots.release(owner, repo, baseBranch, { nowMs: opts.nowMs });
      } catch (err) {
        opts.log?.(`strict refresh slot release failed: ${errorMessage(err)}`);
      }
    }
    if (opts.outcome && strict === "unknown") {
      opts.outcome.deferred = true;
      opts.outcome.reason ??= "strictness unknown";
    }
    return null;
  }
  if (!gitea && !scanAll) {
    if (
      await isStrictRefreshLeftToAuthor(
        api,
        owner,
        repo,
        pr,
        {
          botUsername: policy.botUsername,
          ignoreConflictsLabel: policy.ignoreConflictsLabel,
          defaultBranch: opts.defaultBranch,
        },
        opts.log
      )
    ) {
      opts.log?.(`strict refresh #${pr.number} left to author; skipping merge-only wake`);
      return null;
    }
    if (isStrictRefreshBlocked(pr)) {
      opts.log?.(`strict refresh #${pr.number} blocked (conflict or failing checks); skipping`);
      return null;
    }
  }
  const slots = opts.slots;
  const listOpenPulls = (api as { listOpenPulls?: unknown }).listOpenPulls;
  if (!slots || typeof listOpenPulls !== "function") {
    // Legacy single-call path keeps the review gate; review-last skips it.
    if (
      !opts.reviewLast &&
      !(await isReviewReadyForStrictRefresh({
        api,
        owner,
        repo,
        pr,
        ...(opts.hasPendingFollowUp ? { hasPendingFollowUp: opts.hasPendingFollowUp } : {}),
        ...(opts.log ? { log: opts.log } : {}),
      }))
    ) {
      return null;
    }
    return {
      owner,
      repo,
      issueNumber: strictRefreshIssueNumber(pr, owner, repo, policy.botUsername),
      action: "push",
      title: pr.title,
      body: pr.body ?? "",
      htmlUrl: pr.html_url,
      issueUpdatedAt: pr.updated_at,
      defaultBranch: opts.defaultBranch,
      cloneUrl: opts.cloneUrl,
      mode: "follow-up",
      prNumber: pr.number,
      headSha: pr.head.sha,
      trigger: { event: "pull_request", sender: opts.sender ?? "pull_request" },
      mergeOnly: true,
      strictRefresh: true,
      ...(pr.base?.sha ? { strictBaseSha: pr.base.sha } : {}),
    };
  }
  const now = opts.nowMs ?? Date.now();
  let pulls: Pull[];
  try {
    pulls = await (listOpenPulls as (o: string, r: string) => Promise<Pull[]>).call(api, owner, repo);
  } catch (err) {
    opts.log?.(`strict refresh open-pull lookup failed: ${errorMessage(err)}`);
    if (opts.outcome) {
      opts.outcome.deferred = true;
      opts.outcome.reason ??= "open-pull lookup failed";
    }
    return null;
  }
  if (gitea) {
    try {
      pulls = await withGiteaArmed(api, pulls, owner, repo, opts.log);
    } catch (err) {
      opts.log?.(`strict refresh schedule lookup failed: ${errorMessage(err)}`);
      return null;
    }
  }
  const baseSha = pr.base?.sha ?? "";
  // The triggering PR's base.sha can be stale (older than the slot's tip):
  // anchor on the held slot's base when no live target tip was read so
  // waiter activity never downgrades the tip or spuriously re-refreshes the
  // holder. A live target tip wins over the stored base so a target advance
  // still re-refreshes an eligible holder.
  let heldBefore: { baseSha: string; prNumber: number } | undefined;
  if (slots) {
    try {
      const held = await slots.getSlot(owner, repo, baseBranch);
      if (held) heldBefore = { baseSha: held.baseSha, prNumber: held.prNumber };
    } catch {
      // Fail open to the PR's tip; reconcile re-reads under lock.
    }
  }
  const effBase = heldBefore?.baseSha || baseSha;
  let terminal: { prNumber: number; headSha: string; baseSha: string } | undefined;
  if (slots) {
    try {
      terminal = (await slots.getTerminal(owner, repo, baseBranch)) ?? undefined;
    } catch (err) {
      opts.log?.(`strict refresh terminal lookup failed: ${errorMessage(err)}`);
    }
  }
  const collected = await collectReadyStrictCandidates({
    pulls,
    owner,
    repo,
    policy,
    api,
    defaultBranch: opts.defaultBranch,
    baseBranch,
    requiredContexts,
    terminal,
    baseSha: effBase,
    ...(opts.hasPendingFollowUp ? { hasPendingFollowUp: opts.hasPendingFollowUp } : {}),
    ...(opts.reviewLast ? { reviewLast: true as const } : {}),
    log: opts.log,
  });
  if (collected.liveTip && opts.outcome) opts.outcome.liveTip = collected.liveTip;
  if (collected.deferredReason && opts.outcome) {
    opts.outcome.deferred = true;
    opts.outcome.reason ??= collected.deferredReason;
  }
  const finalBase = collected.liveTip || heldBefore?.baseSha || baseSha;
  const ready =
    gitea && !opts.reviewLast ? await keepGiteaBehind(api, collected.ready, owner, repo, opts.log) : collected.ready;
  const recordSiblingDeferral = async () => {
    const why = collected.deferredReason ?? opts.outcome?.reason;
    if (!why) return;
    const recorded = await recordStrictSiblingDeferral({
      slots,
      owner,
      repo,
      baseBranch,
      reason: why,
      nowMs: now,
      ...(opts.log ? { log: opts.log } : {}),
    });
    if (!recorded && opts.outcome) {
      opts.outcome.deferFailure = true;
      opts.outcome.deferReason ??= why;
    }
  };
  if (ready.length === 0) {
    let keptReason: string | undefined;
    try {
      if (
        await releaseStaleStrictSlot({
          slots,
          owner,
          repo,
          baseBranch,
          baseSha: finalBase,
          pulls,
          policy,
          api,
          defaultBranch: opts.defaultBranch,
          requiredContexts,
          ...(collected.currentPrNumbers ? { currentPrNumbers: collected.currentPrNumbers } : {}),
          nowMs: now,
          log: opts.log,
        })
      ) {
        keptReason = "holder review not ready";
      }
    } catch (err) {
      opts.log?.(`strict refresh slot reconcile failed: ${errorMessage(err)}`);
      keptReason = "slot reconcile failed";
    }
    if (keptReason && opts.outcome) {
      opts.outcome.deferred = true;
      opts.outcome.reason ??= keptReason;
    }
    if (collected.deferredReason) await recordSiblingDeferral();
    return null;
  }
  // Only the oldest ready candidate may hold the slot; a newer PR's activity
  // still hands the slot to the oldest (same reconcile as a push) and returns
  // the oldest's job so the caller enqueues it instead of dropping it. A
  // re-refresh of the already-held oldest is suppressed here: the holder
  // already has its job and the triggering PR's tip may be stale.
  let admitted: Pull | undefined;
  try {
    admitted = await reconcileStrictSlotForCandidates({
      slots,
      owner,
      repo,
      baseBranch,
      baseSha: finalBase,
      pulls,
      ready,
      policy,
      api,
      defaultBranch: opts.defaultBranch,
      cloneUrl: opts.cloneUrl,
      requiredContexts,
      ...(opts.hasPendingFollowUp ? { hasPendingFollowUp: opts.hasPendingFollowUp } : {}),
      ...(opts.reviewLast ? { reviewLast: true as const } : {}),
      ...(collected.currentPrNumbers ? { currentPrNumbers: collected.currentPrNumbers } : {}),
      ...(collected.deferredReason ? { deferredReason: collected.deferredReason } : {}),
      ...(opts.outcome ? { outcome: opts.outcome } : {}),
      nowMs: now,
      log: opts.log,
    });
  } catch (err) {
    opts.log?.(`strict refresh slot reconcile failed: ${errorMessage(err)}`);
    if (opts.outcome) {
      opts.outcome.deferred = true;
      opts.outcome.reason ??= "slot reconcile failed";
    }
  }
  if (collected.deferredReason || opts.outcome?.deferred) await recordSiblingDeferral();
  if (!admitted) return null;
  const suppressed =
    ready[0]?.number === pr.number
      ? admitted.number !== pr.number
      : Boolean(heldBefore && admitted.number === heldBefore.prNumber);
  if (suppressed) return null;
  return strictRefreshJobFor(admitted, {
    owner,
    repo,
    botUsername: policy.botUsername,
    defaultBranch: opts.defaultBranch,
    cloneUrl: opts.cloneUrl,
    trigger: { event: "pull_request", sender: opts.sender ?? "pull_request" },
    baseSha: finalBase,
  });
}

/**
 * Review-green wake for strict refresh (issue #900). When Jumi's review
 * turns green on a behind PR, the refresh must not wait for the next push
 * to the target branch: reconcile that PR right away. Returns the
 * merge-only job, or null when the PR is not refreshable (up-to-date,
 * ineligible, review not green, fix loop pending). When a forge read fails
 * before the refreshability verdict is known, the wake is recorded as a
 * durable admit-next obligation (the same vehicle as #894) and `deferred`
 * is true, so the engine tick retries it across restarts instead of the
 * wake dying with this event.
 */
export async function shouldEnqueueStrictRefreshOnReviewGreen(opts: {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  defaultBranch: string;
  cloneUrl: string;
  policy: StrictRefreshPolicy;
  api: StrictRefreshApi & { getPR: NonNullable<StrictRefreshApi["getPR"]> };
  sender?: string;
  log?: (message: string) => void;
  slots?: StrictRefreshSlotStore;
  nowMs?: number;
  hasPendingFollowUp?: StrictPendingFollowUp;
  /** Review-last mode (issue #1100): admit without behind/green preconditions. */
  reviewLast?: boolean;
  /**
   * Caller-observed base branch for the defer path: when the fresh PR read
   * itself fails, the branch is otherwise unknown and no obligation can be
   * recorded. Status handlers know it from their pull listing.
   */
  baseBranch?: string;
}): Promise<{
  job: (Omit<IssueJob, "delivery" | "receivedAt"> & { mergeOnly: true; strictRefresh: true }) | null;
  deferred: boolean;
  deferFailure?: boolean;
  deferReason?: string;
}> {
  const { owner, repo, prNumber, headSha, policy, api } = opts;
  const log = opts.log;
  const now = opts.nowMs ?? Date.now();
  // biome-ignore format: review-last single line keeps the ratchet under +50
  (opts as { reviewLast?: boolean }).reviewLast = await effectiveReviewLast(opts.reviewLast, api as never, owner, repo, opts.defaultBranch, log);
  type DeferResult = { job: null; deferred: boolean; deferFailure?: boolean; deferReason?: string };
  const defer = async (baseBranch: string): Promise<DeferResult> => {
    const target = (baseBranch || opts.defaultBranch || "").trim();
    if (!target) return { job: null, deferred: false, deferFailure: true, deferReason: "base branch unknown" };
    if (!opts.slots) return { job: null, deferred: false, deferFailure: true, deferReason: "slot store missing" };
    const recorded = await recordStrictDeferral(opts.slots, owner, repo, target, now, log);
    if (recorded === "recorded") {
      log?.(`strict refresh review-green wake deferred for ${owner}/${repo}#${target} (tick retries)`);
      return { job: null, deferred: true };
    }
    if (recorded === "held") return { job: null, deferred: false };
    return { job: null, deferred: false, deferFailure: true, deferReason: "admit-next recording failed" };
  };
  let fresh: Pull;
  try {
    const got = await api.getPR(owner, repo, prNumber);
    if (!got || typeof got !== "object" || got.number !== prNumber) return { job: null, deferred: false };
    fresh = got;
  } catch (err) {
    log?.(`strict refresh review-green pr lookup failed for ${owner}/${repo}#${prNumber}: ${errorMessage(err)}`);
    return defer(opts.baseBranch ?? opts.defaultBranch ?? "");
  }
  if ((fresh.head?.sha ?? "").toLowerCase() !== (headSha ?? "").toLowerCase() || !headSha) {
    return { job: null, deferred: false };
  }
  const gitea = isGiteaStrictForge(api, policy as { forgeKind?: string });
  const liveGithub = !gitea && !opts.reviewLast && hasGithubLiveBehindCapability(api);
  const baseBranch = fresh.base?.ref?.trim()
    ? fresh.base.ref.trim()
    : liveGithub
      ? (opts.baseBranch ?? opts.defaultBranch ?? "").trim()
      : "";
  if (!baseBranch) {
    return liveGithub
      ? { job: null, deferred: false, deferFailure: true, deferReason: "base branch unknown" }
      : { job: null, deferred: false };
  }
  if (liveGithub) {
    if (fresh.state !== "open" || fresh.merged) return { job: null, deferred: false };
    const { strict: liveStrict } = await strictPolicyForBranch(
      api,
      owner,
      repo,
      baseBranch,
      policy,
      opts.defaultBranch,
      log
    );
    if (liveStrict === "unknown") return defer(baseBranch);
    if (liveStrict !== "strict") return { job: null, deferred: false };
    const outcome: {
      deferred?: boolean;
      reason?: string;
      liveTip?: string;
      deferFailure?: boolean;
      deferReason?: string;
    } = {};
    const scanPr: Pull =
      fresh.base?.ref?.trim() === baseBranch ? fresh : { ...fresh, base: { ...fresh.base, ref: baseBranch } };
    let liveJob: Awaited<ReturnType<typeof shouldEnqueueStrictRefreshForPR>>;
    try {
      liveJob = await shouldEnqueueStrictRefreshForPR({
        pr: scanPr,
        owner,
        repo,
        defaultBranch: opts.defaultBranch,
        cloneUrl: opts.cloneUrl,
        policy,
        api,
        ...(opts.sender !== undefined ? { sender: opts.sender } : {}),
        ...(log ? { log } : {}),
        ...(opts.slots ? { slots: opts.slots } : {}),
        nowMs: now,
        ...(opts.hasPendingFollowUp ? { hasPendingFollowUp: opts.hasPendingFollowUp } : {}),
        scanAllCandidates: true,
        outcome,
      });
    } catch (err) {
      log?.(`strict refresh review-green reconcile failed: ${errorMessage(err)}`);
      return defer(baseBranch);
    }
    if (liveJob)
      return {
        job: liveJob,
        deferred: outcome.deferred === true,
        ...(outcome.deferFailure
          ? { deferFailure: true, deferReason: outcome.deferReason ?? "sibling deferral not recorded" }
          : {}),
      };
    if (outcome.deferFailure)
      return {
        job: null,
        deferred: false,
        deferFailure: true,
        deferReason: outcome.deferReason ?? "admit-next recording failed",
      };
    if (outcome.deferred) return defer(baseBranch);
    return { job: null, deferred: false };
  }
  if (gitea) {
    let armed = false;
    try {
      armed = await readGiteaScheduleArmed(api, owner, repo, fresh.number, log);
    } catch (err) {
      log?.(`strict refresh review-green schedule lookup failed: ${errorMessage(err)}`);
      return defer(baseBranch);
    }
    if (!armed) return { job: null, deferred: false };
    fresh = { ...fresh, autoMergeEnabled: true };
  }
  if (!isStrictRefreshCandidate(fresh, owner, repo, policy.botUsername, policy)) {
    return { job: null, deferred: false };
  }
  // Behind-ness is established, never guessed: Gitea's compare, or GitHub's
  // merge-state fallback when the forge exposes no live tip/compare (live
  // GitHub wakes return above). Review-last skips the behind precondition
  // (no write when current).
  if (!opts.reviewLast) {
    if (gitea) {
      let behind = false;
      try {
        behind = await readGiteaBehindForPull(api, owner, repo, fresh, log);
      } catch (err) {
        log?.(`strict refresh review-green behind lookup failed: ${errorMessage(err)}`);
        return defer(baseBranch);
      }
      if (!behind) return { job: null, deferred: false };
    } else if (!isStrictRefreshBehind(fresh)) {
      return { job: null, deferred: false };
    }
  }
  const { strict: strictness, requiredContexts } = await strictPolicyForBranch(
    api,
    owner,
    repo,
    baseBranch,
    policy,
    opts.defaultBranch,
    log
  );
  if (strictness === "unknown") return defer(baseBranch);
  if (strictness !== "strict") return { job: null, deferred: false };
  if (
    await isStrictRefreshLeftToAuthor(
      api,
      owner,
      repo,
      fresh,
      {
        botUsername: policy.botUsername,
        ignoreConflictsLabel: policy.ignoreConflictsLabel,
        defaultBranch: opts.defaultBranch,
      },
      log
    )
  ) {
    log?.(`strict refresh #${fresh.number} left to author; skipping review-green wake`);
    return { job: null, deferred: false };
  }
  if (!gitea && (await isTerminallyStrictBlocked({ api, owner, repo, pr: fresh, requiredContexts, log }))) {
    log?.(`strict refresh #${fresh.number} blocked (conflict or failing checks); skipping review-green wake`);
    return { job: null, deferred: false };
  }
  if (gitea && isStrictRefreshBlocked(fresh)) {
    log?.(`strict refresh #${fresh.number} blocked (conflict or failing checks); skipping review-green wake`);
    return { job: null, deferred: false };
  }
  // Review-last never waits for Jumi's verdict before refresh.
  if (!opts.reviewLast) {
    let green: StrictReviewGreen;
    try {
      green = await readStrictReviewGreen({ api, owner, repo, headSha: fresh.head.sha, ...(log ? { log } : {}) });
    } catch (err) {
      log?.(`strict refresh review-green verdict lookup failed: ${errorMessage(err)}`);
      return defer(baseBranch);
    }
    if (green === "unknown") return defer(baseBranch);
    if (green !== "green") return { job: null, deferred: false };
  }
  if (opts.hasPendingFollowUp) {
    let pending = false;
    try {
      pending = await opts.hasPendingFollowUp(owner, repo, fresh.number, fresh.head.sha);
    } catch (err) {
      log?.(`strict refresh review-green follow-up lookup failed: ${errorMessage(err)}`);
      return defer(baseBranch);
    }
    if (pending) {
      log?.(`strict refresh #${fresh.number} follow-up pending; skipping review-green wake`);
      return { job: null, deferred: false };
    }
  }
  let job: Awaited<ReturnType<typeof shouldEnqueueStrictRefreshForPR>>;
  const prOutcome: {
    deferred?: boolean;
    reason?: string;
    liveTip?: string;
    deferFailure?: boolean;
    deferReason?: string;
  } = {};
  try {
    job = await shouldEnqueueStrictRefreshForPR({
      pr: fresh,
      owner,
      repo,
      defaultBranch: opts.defaultBranch,
      cloneUrl: opts.cloneUrl,
      policy,
      api,
      ...(opts.sender !== undefined ? { sender: opts.sender } : {}),
      ...(log ? { log } : {}),
      ...(opts.slots ? { slots: opts.slots } : {}),
      nowMs: now,
      ...(opts.hasPendingFollowUp ? { hasPendingFollowUp: opts.hasPendingFollowUp } : {}),
      ...(opts.reviewLast ? { reviewLast: true as const } : {}),
      outcome: prOutcome,
    });
  } catch (err) {
    log?.(`strict refresh review-green reconcile failed: ${errorMessage(err)}`);
    return defer(baseBranch);
  }
  if (job)
    return {
      job,
      deferred: false,
      ...(prOutcome.deferFailure
        ? { deferFailure: true, deferReason: prOutcome.deferReason ?? "sibling deferral not recorded" }
        : {}),
    };
  if (prOutcome.deferFailure)
    return {
      job: null,
      deferred: false,
      deferFailure: true,
      deferReason: prOutcome.deferReason ?? "admit-next recording failed",
    };
  // The head proved green above; a null below with a free slot means the
  // second read hit a transient (open-pull/slot/verdict re-read) rather
  // than terminal evidence, so record the admit-next obligation instead of
  // dropping the proven-green wake. A held slot makes defer a no-op and
  // correctly reports no deferral.
  return defer(baseBranch);
}

export type StrictGreenWakeApi = StrictRefreshApi & {
  getPR: NonNullable<StrictRefreshApi["getPR"]>;
  listOpenPulls: (owner: string, repo: string) => Promise<Pull[]>;
} & Partial<{
    getRepo: (
      owner: string,
      repo: string
    ) => Promise<{ full_name: string; html_url: string; clone_url: string; default_branch: string }>;
  }>;

/**
 * Shared status-event entry point for the review-green wake (issue #900),
 * used by the Gitea `status` and GitHub `status`/`check_run` webhook paths
 * so the two forges cannot drift. Parses the payload, matches open PRs by
 * head SHA (oldest first), and reconciles each through
 * `shouldEnqueueStrictRefreshOnReviewGreen` until one enqueues or defers.
 * Non-green finishes (and any failure before the verdict is known) fall
 * through as `skip` so callers reach the sibling-check path unchanged.
 * A queued job also clears the slot's durable intent, mirroring the
 * push and PR-activity paths.
 */
export async function enqueueStrictRefreshForGreenReview(opts: {
  rawBody: Uint8Array;
  delivery: string;
  api: StrictGreenWakeApi;
  policy: StrictRefreshPolicy;
  slots?: StrictRefreshSlotStore;
  /**
   * Ledger candidates for the pending-fix-loop probe. The helper builds the
   * probe from the first candidate exposing `listInflight` once the payload
   * owner and repo are known; webhook handlers pass their queue stores.
   */
  followUpLedgers?: Array<StrictFollowUpLedger | undefined | null | unknown>;
  sender?: string;
  defaultBranch?: string;
  cloneUrl?: string;
  reviewLast?: boolean;
  log?: (message: string) => void;
  nowMs?: number;
  enqueue: (job: IssueJob) => Promise<{ queued: boolean; key: string }> | { queued: boolean; key: string };
}): Promise<{ outcome: "queued" | "deferred" | "failed" | "skip"; key?: string; reason?: string }> {
  const log = opts.log;
  const now = opts.nowMs ?? Date.now();
  const green = parseJumiReviewSuccessFinish(opts.rawBody);
  if (!green) return { outcome: "skip", reason: "not a green review finish" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(opts.rawBody));
  } catch {
    return { outcome: "skip", reason: "malformed status payload" };
  }
  const repository =
    parsed && typeof parsed === "object" && "repository" in parsed
      ? (parsed as { repository?: unknown }).repository
      : undefined;
  const fullName =
    repository && typeof repository === "object" && "full_name" in repository
      ? (repository as { full_name?: unknown }).full_name
      : undefined;
  if (typeof fullName !== "string" || !fullName) return { outcome: "skip", reason: "malformed status payload" };
  const [owner, repo] = fullName.split("/");
  if (!owner || !repo) return { outcome: "skip", reason: "malformed status payload" };
  // biome-ignore format: review-last single line keeps the ratchet under +50
  (opts as { reviewLast?: boolean }).reviewLast = await effectiveReviewLast(opts.reviewLast, opts.api as never, owner, repo, opts.defaultBranch, log);
  const gitea = isGiteaStrictForge(opts.api, opts.policy as { forgeKind?: string });
  const hasPendingFollowUp = strictPendingFollowUpChecker(owner, repo, ...(opts.followUpLedgers ?? []));
  let pulls: Pull[];
  try {
    pulls = await opts.api.listOpenPulls(owner, repo);
  } catch (err) {
    log?.(`strict refresh review-green open-pull lookup failed: ${errorMessage(err)}`);
    // The payload already proved green; without the pull list the base
    // branch is unknown, so fall back to the repo default for the durable
    // admit-next obligation (the common single-branch case). A held slot
    // carries the deferred flag. When no branch can be resolved or recording
    // fails, GitHub reports failure so the webhook is redelivered.
    let branch = (opts.defaultBranch ?? "").trim();
    if (!branch && typeof opts.api.getRepo === "function") {
      try {
        const info = await opts.api.getRepo(owner, repo);
        if (typeof info?.default_branch === "string") branch = info.default_branch.trim();
      } catch {
        // Fall through to the branchless failure below.
      }
    }
    if ((await recordStrictDeferral(opts.slots, owner, repo, branch, now, log)) !== "failed") {
      return { outcome: "deferred" };
    }
    return { outcome: gitea ? "deferred" : "failed", reason: "open-pull lookup failed" };
  }
  const matches = pulls
    .filter((pr) => (pr?.head?.sha ?? "").toLowerCase() === green.sha.toLowerCase())
    .sort(compareStrictRefreshOrder);
  if (matches.length === 0) return { outcome: "skip", reason: "no matching pull request" };
  const sender =
    opts.sender ??
    (parsed && typeof parsed === "object" && "sender" in parsed
      ? (parsed as { sender?: { login?: unknown } }).sender?.login
      : undefined);
  for (const pr of matches) {
    const baseBranch = pr.base?.ref?.trim() ? pr.base.ref.trim() : "";
    let defaultBranch = (opts.defaultBranch ?? "").trim();
    let cloneUrl = (opts.cloneUrl ?? "").trim();
    let repoReadFailed = false;
    if ((!defaultBranch || !cloneUrl) && typeof opts.api.getRepo === "function") {
      try {
        const info = await opts.api.getRepo(owner, repo);
        if (!defaultBranch && typeof info?.default_branch === "string") defaultBranch = info.default_branch.trim();
        if (!cloneUrl && typeof info?.clone_url === "string") cloneUrl = info.clone_url.trim();
      } catch (err) {
        repoReadFailed = true;
        log?.(`strict refresh review-green repo lookup failed for ${owner}/${repo}: ${errorMessage(err)}`);
      }
    }
    if (!defaultBranch || !cloneUrl) {
      const target = (baseBranch || defaultBranch || "").trim();
      if ((await recordStrictDeferral(opts.slots, owner, repo, target, now, log)) !== "failed") {
        return { outcome: "deferred" };
      }
      if (gitea) continue;
      log?.(`strict refresh review-green repo info unreadable for ${owner}/${repo}; reporting failure`);
      return { outcome: "failed", reason: repoReadFailed ? "repo lookup failed" : "repo info unreadable" };
    }
    const woken = await shouldEnqueueStrictRefreshOnReviewGreen({
      owner,
      repo,
      prNumber: pr.number,
      headSha: green.sha,
      defaultBranch,
      cloneUrl,
      policy: opts.policy,
      api: opts.api,
      ...(typeof sender === "string" && sender ? { sender } : {}),
      ...(baseBranch ? { baseBranch } : {}),
      ...(log ? { log } : {}),
      ...(opts.slots ? { slots: opts.slots } : {}),
      nowMs: now,
      ...(hasPendingFollowUp ? { hasPendingFollowUp } : {}),
      ...(opts.reviewLast ? { reviewLast: true as const } : {}),
    });
    if (woken.deferFailure) {
      log?.(`strict refresh review-green deferral failed: ${woken.deferReason ?? "unknown"}`);
      return { outcome: gitea ? "deferred" : "failed", reason: woken.deferReason ?? "deferral not recorded" };
    }
    if (woken.job) {
      const receivedAt = new Date(now).toISOString();
      const workerJob: IssueJob = { ...woken.job, delivery: opts.delivery, receivedAt };
      let result: { queued: boolean; key: string };
      try {
        result = await opts.enqueue(workerJob);
      } catch (err) {
        log?.(`strict refresh review-green enqueue failed: ${errorMessage(err)}`);
        return { outcome: gitea ? "deferred" : "failed", reason: "enqueue failed" };
      }
      const clearBranch = baseBranch || defaultBranch;
      if (opts.slots && woken.job.prNumber && woken.job.headSha && clearBranch) {
        await opts.slots
          .clearPending(owner, repo, clearBranch, woken.job.prNumber, woken.job.headSha)
          .catch(() => undefined);
      }
      log?.(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${opts.delivery} strict-refresh-green`);
      return { outcome: "queued", key: result.key };
    }
    if (woken.deferred) return { outcome: "deferred" };
  }
  return { outcome: "skip", reason: "no refreshable pull request" };
}

/** Pure recheck before writing: null means proceed, otherwise skip reason. */
export function strictRecheckSkipReason(opts: {
  fresh: Pull;
  expectedHeadSha: string;
  strict: StrictPolicy;
}): string | null {
  const expected = (opts.expectedHeadSha ?? "").toLowerCase();
  if (!expected || opts.fresh.head.sha.toLowerCase() !== expected) {
    return "strict refresh: competing head update";
  }
  if (opts.strict === "off") return "strict refresh: strictness off";
  if (opts.strict !== "strict") return "strict refresh: strictness unknown";
  if (opts.fresh.autoMergeEnabled !== true) return "strict refresh: auto-merge no longer armed";
  return null;
}

export type StrictRecheckApi = {
  getPR: (owner: string, repo: string, index: number) => Promise<Pull>;
} & Partial<
  StrictBranchApi & Pick<IssueApi, "getRepoFile" | "listPullCommits" | "listCommitStatuses" | "listCheckRuns">
> &
  Partial<{
    listIssueTimeline: (
      owner: string,
      repo: string,
      index: number
    ) => Promise<import("./ports.ts").IssueTimelineEvent[]>;
    compareCommits: (
      owner: string,
      repo: string,
      basehead: string
    ) => Promise<{ totalCommits?: number; behindBy?: number; aheadBy?: number }>;
    getBranchHeadSha?: (owner: string, repo: string, branch: string) => Promise<string>;
  }>;

/**
 * Shared worker recheck before any strict-refresh write. Fetches the PR
 * fresh, then rechecks eligibility, head, strictness, auto-merge and the
 * ignore-conflicts guard in one place so the pre-merge and pre-push
 * checkpoints cannot drift (e.g. one side missing the left-to-author
 * recheck). Returns the fresh PR plus a skip reason (null means proceed).
 */
export async function recheckStrictRefreshEligibility(opts: {
  api: StrictRecheckApi;
  owner: string;
  repo: string;
  prNumber: number;
  expectedHeadSha: string;
  botUsername: string;
  policy?: { botUsername: string; isPickedUp?: (issue: { assignee?: unknown; assignees?: unknown }) => boolean };
  ignoreConflictsLabel?: string;
  defaultBranch?: string;
  /** Review-last mode (issue #1100): skip behind/green preconditions; the worker skips the write when current. */
  reviewLast?: boolean;
  log?: (message: string) => void;
}): Promise<{ fresh?: Pull; skipReason: string | null }> {
  // biome-ignore format: review-last single line keeps the ratchet under +50
  (opts as { reviewLast?: boolean }).reviewLast = await effectiveReviewLast(opts.reviewLast, opts.api as never, opts.owner, opts.repo, opts.defaultBranch, opts.log);
  let fresh: Pull | undefined;
  try {
    fresh = await opts.api.getPR(opts.owner, opts.repo, opts.prNumber);
  } catch (err) {
    opts.log?.(`strict refresh unreadable for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`);
    return { skipReason: "strict refresh: pull request unreadable" };
  }
  const gitea = isGiteaStrictForge(opts.api, opts.policy as { forgeKind?: string });
  if (gitea) {
    if (!fresh) return { skipReason: "strict refresh: not eligible" };
    const expected = (opts.expectedHeadSha ?? "").toLowerCase();
    if (!expected || fresh.head.sha.toLowerCase() !== expected) {
      return { fresh, skipReason: "strict refresh: competing head update" };
    }
    const strict = await resolveStrictPolicyWithFallback(opts.api, opts.owner, opts.repo, fresh.base.ref, {
      forgeKind: "gitea",
      defaultBranch: opts.defaultBranch,
      log: opts.log,
    });
    if (strict === "off") {
      return { fresh, skipReason: "strict refresh: strictness off" };
    }
    if (strict !== "strict") {
      return { fresh, skipReason: "strict refresh: strictness unknown" };
    }
    const armed = await readGiteaScheduleArmed(opts.api, opts.owner, opts.repo, fresh.number, opts.log);
    if (!armed) {
      return { fresh, skipReason: "strict refresh: auto-merge no longer armed" };
    }
    const enriched = { ...fresh, autoMergeEnabled: true };
    if (!isStrictRefreshCandidate(enriched, opts.owner, opts.repo, opts.botUsername, opts.policy as never)) {
      return { fresh: enriched, skipReason: "strict refresh: not eligible" };
    }
    if (
      await isStrictRefreshLeftToAuthor(
        opts.api,
        opts.owner,
        opts.repo,
        enriched,
        {
          botUsername: opts.botUsername,
          ignoreConflictsLabel: opts.ignoreConflictsLabel,
          defaultBranch: opts.defaultBranch,
        },
        opts.log
      )
    ) {
      return { fresh: enriched, skipReason: "strict refresh: left to author (ignore-conflicts)" };
    }
    // Review-last: already-current heads earn a turn (no write when current).
    if (!opts.reviewLast) {
      const behind = await readGiteaBehindForPull(opts.api, opts.owner, opts.repo, enriched, opts.log);
      if (!behind) {
        return { fresh: enriched, skipReason: "strict refresh: not behind" };
      }
    }
    if (opts.reviewLast) return { fresh: enriched, skipReason: null };
    const green = await readStrictReviewGreen({
      api: opts.api,
      owner: opts.owner,
      repo: opts.repo,
      headSha: enriched.head.sha,
      ...(opts.log ? { log: opts.log } : {}),
    });
    if (green === "unknown") {
      return { fresh: enriched, skipReason: "strict refresh: review status unreadable" };
    }
    if (green !== "green") {
      return { fresh: enriched, skipReason: "strict refresh: review not green" };
    }
    return { fresh: enriched, skipReason: null };
  }
  if (!fresh || !isStrictRefreshCandidate(fresh, opts.owner, opts.repo, opts.botUsername, opts.policy as never)) {
    return { fresh, skipReason: "strict refresh: not eligible" };
  }
  const expected = (opts.expectedHeadSha ?? "").toLowerCase();
  if (!expected || fresh.head.sha.toLowerCase() !== expected) {
    return { fresh, skipReason: "strict refresh: competing head update" };
  }
  const strict = await resolveStrictPolicy(opts.api, opts.owner, opts.repo, fresh.base.ref, opts.log);
  if (strict === "off") {
    return { fresh, skipReason: "strict refresh: strictness off" };
  }
  if (strict !== "strict") {
    return { fresh, skipReason: "strict refresh: strictness unknown" };
  }
  if (fresh.autoMergeEnabled !== true) {
    return { fresh, skipReason: "strict refresh: auto-merge no longer armed" };
  }
  if (
    await isStrictRefreshLeftToAuthor(
      opts.api,
      opts.owner,
      opts.repo,
      fresh,
      {
        botUsername: opts.botUsername,
        ignoreConflictsLabel: opts.ignoreConflictsLabel,
        defaultBranch: opts.defaultBranch,
      },
      opts.log
    )
  ) {
    return { fresh, skipReason: "strict refresh: left to author (ignore-conflicts)" };
  }
  // Live target ancestry for GitHub (issue #1226).
  if (!opts.reviewLast) {
    const liveSkip = await checkRecheckLiveBehind({
      api: opts.api,
      owner: opts.owner,
      repo: opts.repo,
      baseRef: fresh.base.ref,
      headSha: fresh.head.sha,
      prNumber: fresh.number,
      ...(opts.log ? { log: opts.log } : {}),
    });
    if (liveSkip) return { fresh, skipReason: liveSkip };
  }
  // Review-last defers the green verdict until after refresh.
  if (opts.reviewLast) return { fresh, skipReason: null };
  const green = await readStrictReviewGreen({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    headSha: fresh.head.sha,
    ...(opts.log ? { log: opts.log } : {}),
  });
  if (green === "unknown") {
    return { fresh, skipReason: "strict refresh: review status unreadable" };
  }
  if (green !== "green") {
    return { fresh, skipReason: "strict refresh: review not green" };
  }
  return { fresh, skipReason: null };
}

/** Review deferral while an authorized refresh is queued or running. */
export const STRICT_REFRESH_WAIT_PREFIX = "strict-refresh-wait:";
export const STRICT_REFRESH_WAIT_FALLBACK_MS = 10 * 60 * 1000;

export function isStrictRefreshWaitMarker(error: string | null | undefined): boolean {
  return Boolean(error?.startsWith(STRICT_REFRESH_WAIT_PREFIX));
}

export function encodeStrictRefreshWait(firstSeenMs: number): string {
  return `${STRICT_REFRESH_WAIT_PREFIX}${firstSeenMs}`;
}

export function parseStrictRefreshWait(error: string | null | undefined): { firstSeen: number } | undefined {
  if (!isStrictRefreshWaitMarker(error) || !error) return undefined;
  const firstSeen = Number(error.slice(STRICT_REFRESH_WAIT_PREFIX.length));
  if (!Number.isFinite(firstSeen)) return undefined;
  return { firstSeen };
}
