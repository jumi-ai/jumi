import { scheduleStrictRetry } from "./strict_refresh_obligation.ts";
import type { StrictRefreshPendingJob, StrictRefreshSlot, StrictRefreshSlotStore } from "./strict_refresh_queue.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";

export type StrictRefreshDrainJob = Omit<IssueJob, "delivery" | "receivedAt"> & {
  mergeOnly: true;
  strictRefresh: true;
};

export type StrictRefreshTickDrainResult = {
  jobs: StrictRefreshDrainJob[];
  reason?: string;
  deferred?: boolean;
  deferFailure?: boolean;
  deferReason?: string;
};

export type StrictRefreshTickDrainPreservation = "none" | "retry" | "deferred" | "failed";

/**
 * Build the durable enqueue intent for a strict-refresh job. `slot` supplies
 * the holder's head/base fallbacks when the job carries only row identity;
 * `nowMs` fills a missing `issueUpdatedAt`. Single builder for every path
 * that turns a job into a `StrictRefreshPendingJob`.
 */
export function strictRefreshPendingFromJob(
  job: {
    owner: string;
    repo: string;
    issueNumber?: number;
    prNumber?: number;
    headSha?: string;
    strictBaseSha?: string;
    title?: string;
    body?: string;
    htmlUrl?: string;
    issueUpdatedAt?: string;
    defaultBranch?: string;
    cloneUrl?: string;
  },
  opts?: { slot?: Pick<StrictRefreshSlot, "headSha" | "baseSha">; nowMs?: number }
): StrictRefreshPendingJob {
  return {
    owner: job.owner,
    repo: job.repo,
    issueNumber: job.issueNumber ?? job.prNumber ?? 0,
    prNumber: job.prNumber ?? 0,
    headSha: job.headSha ?? opts?.slot?.headSha ?? "",
    baseSha: job.strictBaseSha ?? opts?.slot?.baseSha ?? "",
    title: job.title ?? "",
    body: job.body ?? "",
    htmlUrl: job.htmlUrl ?? "",
    issueUpdatedAt: job.issueUpdatedAt ?? new Date(opts?.nowMs ?? Date.now()).toISOString(),
    defaultBranch: job.defaultBranch ?? "",
    cloneUrl: job.cloneUrl ?? "",
  };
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
 * Push an admit-next obligation's due time out with bounded backoff. A
 * concurrent admission can consume the free row while a drain awaits forge
 * reads; when `reRecord` is set and the row is gone, re-record the obligation
 * (flags a held slot or recreates the free row) and back it off again. Only
 * the null path records, so a surviving row keeps its existing attempts.
 */
export async function deferKeptAdmitNext(
  slots: StrictRefreshSlotStore,
  owner: string,
  repo: string,
  baseBranch: string,
  nowMs: number,
  reRecord: boolean,
  log?: (message: string) => void
): Promise<number | null> {
  let nextDue: number | null = null;
  try {
    nextDue = (await slots.deferAdmitNext?.(owner, repo, baseBranch, nowMs)) ?? null;
  } catch (err) {
    log?.(`strict refresh admit-next defer failed: ${errorMessage(err)}`);
    return null;
  }
  if (nextDue !== null || !reRecord) return nextDue;
  const recorded = await recordStrictDeferral(slots, owner, repo, baseBranch, nowMs, log);
  if (recorded === "failed") return null;
  try {
    return (await slots.deferAdmitNext?.(owner, repo, baseBranch, nowMs)) ?? null;
  } catch (err) {
    log?.(`strict refresh admit-next defer failed: ${errorMessage(err)}`);
    return null;
  }
}

/**
 * Preserve a failed tick deferral: keep a bounded retry on the holder when a
 * job was admitted (so a later tick re-runs the scan and records the sibling
 * deferral without another webhook), or record the durable obligation when
 * no job was admitted or the holder disappeared. Reports which durable
 * state landed (or that both writes failed).
 */
async function preserveStrictTickDeferral(opts: {
  slots: StrictRefreshSlotStore;
  owner: string;
  repo: string;
  baseBranch: string;
  job?: StrictRefreshDrainJob;
  reason: string;
  nowMs: number;
  log?: (message: string) => void;
}): Promise<Exclude<StrictRefreshTickDrainPreservation, "none">> {
  const record = async (): Promise<"deferred" | "failed"> => {
    const recorded = await recordStrictDeferral(
      opts.slots,
      opts.owner,
      opts.repo,
      opts.baseBranch,
      opts.nowMs,
      opts.log
    );
    return recorded === "failed" ? "failed" : "deferred";
  };
  if (!opts.job) {
    const recorded = await record();
    if (recorded === "failed") {
      opts.log?.(`strict refresh tick deferral retry failed for ${opts.owner}/${opts.repo}#${opts.baseBranch}`);
    }
    return recorded;
  }
  let held: StrictRefreshSlot | undefined;
  try {
    held = await opts.slots.getSlot(opts.owner, opts.repo, opts.baseBranch);
  } catch (err) {
    opts.log?.(`strict refresh deferral retry lookup failed: ${errorMessage(err)}`);
  }
  // Only schedule the retry on the slot still holding the admitted job. A
  // concurrent handoff or release must not have its new holder overwritten
  // with this job's retry state; a different or missing holder falls through
  // to the branch-level obligation, which flags the current holder for the
  // sibling instead.
  const sameHolder =
    held !== undefined &&
    held.prNumber === opts.job.prNumber &&
    (held.headSha ?? "").toLowerCase() === (opts.job.headSha ?? "").toLowerCase() &&
    (held.baseSha ?? "").toLowerCase() === (opts.job.strictBaseSha ?? "").toLowerCase();
  if (!held || !sameHolder) {
    // The holder slot disappeared or moved to another job between enqueue and
    // here (concurrent release/settle/handoff): fall back to the free-target
    // obligation so the sibling is still reconsidered without another webhook.
    const recorded = await record();
    if (recorded === "failed") {
      opts.log?.(
        `strict refresh deferral retry lost for ${opts.owner}/${opts.repo}#${opts.baseBranch}: ${
          held ? "holder changed" : "no held slot"
        } and obligation not recorded`
      );
    }
    return recorded;
  }
  const scheduled = await scheduleStrictRetry(opts.slots, held, {
    generation: held.generation ?? 1,
    pendingJob: strictRefreshPendingFromJob(opts.job),
    reason: opts.reason,
    nowMs: opts.nowMs,
    ...(opts.log ? { log: opts.log } : {}),
  });
  if (scheduled) return "retry";
  // The retry write raced a handoff/release or failed transiently: fall back
  // to the deferred flag/obligation so the sibling is not dropped.
  const recorded = await record();
  if (recorded === "failed") {
    opts.log?.(
      `strict refresh deferral retry lost for ${opts.owner}/${opts.repo}#${opts.baseBranch}: retry and obligation not recorded`
    );
  }
  return recorded;
}

/**
 * Enqueue a held slot's stored pending intent. A `convertPendingObligation`
 * drain (`pendingFresh` outside `retry`) converts the intent's implied sibling
 * deferral (`releaseIfHolder` turns `pendingJob` into an admit-next
 * obligation) into the durable `admitNextDeferred` flag before clearing it.
 * When that write fails, keep `pendingJob` untouched and skip the slot this
 * tick so a later release still reconsiders the sibling without another
 * webhook. Returns whether the queue accepted the job (`queued !== false`).
 */
export async function enqueueStoredStrictPendingJob(opts: {
  slots: StrictRefreshSlotStore;
  slot: StrictRefreshSlot;
  deliveryPrefix: string;
  convertPendingObligation: boolean;
  enqueueIssue: (job: IssueJob) => Promise<unknown>;
  nowMs: number;
  log?: (message: string) => void;
}): Promise<boolean> {
  const slot = opts.slot;
  const p = slot.pendingJob;
  if (!p) return false;
  const now = opts.nowMs;
  const job: IssueJob = {
    owner: p.owner,
    repo: p.repo,
    issueNumber: p.issueNumber,
    action: "push",
    title: p.title,
    body: p.body,
    htmlUrl: p.htmlUrl,
    issueUpdatedAt: p.issueUpdatedAt,
    defaultBranch: p.defaultBranch,
    cloneUrl: p.cloneUrl,
    mode: "follow-up",
    prNumber: p.prNumber,
    headSha: p.headSha,
    trigger: { event: "push", sender: opts.deliveryPrefix },
    mergeOnly: true,
    strictRefresh: true,
    strictBaseSha: p.baseSha,
    delivery: `strict-refresh-${opts.deliveryPrefix}-${p.owner}-${p.repo}-${slot.baseBranch}-${p.prNumber}-${now}`,
    receivedAt: new Date(now).toISOString(),
  };
  const res = (await opts.enqueueIssue(job)) as { queued?: boolean } | undefined;
  const queued = res?.queued !== false;
  opts.log?.(
    `queued ${job.owner}/${job.repo}#${job.prNumber} delivery=${job.delivery} strict-refresh-${opts.deliveryPrefix}`
  );
  if (opts.convertPendingObligation) {
    const recorded = await recordStrictDeferral(opts.slots, slot.owner, slot.repo, slot.baseBranch, now, opts.log);
    if (recorded === "failed") {
      opts.log?.(
        `strict refresh pending drain deferral not recorded for ${slot.owner}/${slot.repo}#${slot.baseBranch}; keeping admitted intent`
      );
      return queued;
    }
  }
  await opts.slots
    .clearPending(slot.owner, slot.repo, slot.baseBranch, slot.prNumber, slot.headSha)
    .catch(() => undefined);
  return queued;
}

/**
 * Finish a tick drain's enqueue loop: preserve a failed sibling deferral and
 * clear the queued enqueue intent only once the durable state no longer
 * needs it. A holder retry keeps the pendingJob written by `setRetry`, and a
 * failed preservation keeps the admitted pending intent so `releaseIfHolder`
 * or the next tick still reconsiders the sibling without another webhook.
 * Shared by every tick drain so an admitted job never drops the sibling's
 * deferral, including when enqueueing failed.
 */
export async function finishStrictTickDrainJobs(opts: {
  slots: StrictRefreshSlotStore;
  owner: string;
  repo: string;
  baseBranch: string;
  result: StrictRefreshTickDrainResult;
  queued?: StrictRefreshDrainJob;
  nowMs: number;
  log?: (message: string) => void;
}): Promise<StrictRefreshTickDrainPreservation> {
  let preservation: StrictRefreshTickDrainPreservation = "none";
  if (opts.result.deferFailure) {
    const job = opts.queued ?? opts.result.jobs[0];
    preservation = await preserveStrictTickDeferral({
      slots: opts.slots,
      owner: opts.owner,
      repo: opts.repo,
      baseBranch: opts.baseBranch,
      ...(job ? { job } : {}),
      reason: opts.result.deferReason ?? opts.result.reason ?? "sibling deferral not recorded",
      nowMs: opts.nowMs,
      ...(opts.log ? { log: opts.log } : {}),
    });
  }
  if (opts.queued && preservation !== "retry" && preservation !== "failed") {
    const job = opts.queued;
    await opts.slots
      .clearPending(opts.owner, opts.repo, opts.baseBranch, job.prNumber ?? 0, job.headSha ?? "")
      .catch(() => undefined);
  }
  return preservation;
}
