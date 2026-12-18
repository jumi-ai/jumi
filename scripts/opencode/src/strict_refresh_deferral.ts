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

function strictRefreshPendingFromJob(job: StrictRefreshDrainJob): StrictRefreshPendingJob {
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
 * Preserve a failed tick deferral: keep a bounded retry on the holder when a
 * job was admitted (so a later tick re-runs the scan and records the sibling
 * deferral without another webhook), or record the durable obligation when
 * no job was admitted or the holder disappeared. Returns true only when the
 * durable retry or obligation write actually landed.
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
}): Promise<boolean> {
  const record = () => recordStrictDeferral(opts.slots, opts.owner, opts.repo, opts.baseBranch, opts.nowMs, opts.log);
  if (!opts.job) {
    const recorded = await record();
    if (recorded === "failed") {
      opts.log?.(`strict refresh tick deferral retry failed for ${opts.owner}/${opts.repo}#${opts.baseBranch}`);
      return false;
    }
    return true;
  }
  let held: StrictRefreshSlot | undefined;
  try {
    held = await opts.slots.getSlot(opts.owner, opts.repo, opts.baseBranch);
  } catch (err) {
    opts.log?.(`strict refresh deferral retry lookup failed: ${errorMessage(err)}`);
  }
  if (!held) {
    // The holder slot disappeared between enqueue and here (concurrent
    // release/settle): fall back to the free-target obligation so the
    // sibling is still reconsidered without another webhook.
    const recorded = await record();
    if (recorded === "failed") {
      opts.log?.(
        `strict refresh deferral retry lost for ${opts.owner}/${opts.repo}#${opts.baseBranch}: no held slot and obligation not recorded`
      );
      return false;
    }
    return true;
  }
  const scheduled = await scheduleStrictRetry(opts.slots, held, {
    generation: held.generation ?? 1,
    pendingJob: strictRefreshPendingFromJob(opts.job),
    reason: opts.reason,
    nowMs: opts.nowMs,
    ...(opts.log ? { log: opts.log } : {}),
  });
  if (scheduled) return true;
  // The retry write raced a handoff/release or failed transiently: fall back
  // to the deferred flag/obligation so the sibling is not dropped.
  const recorded = await record();
  if (recorded === "failed") {
    opts.log?.(
      `strict refresh deferral retry lost for ${opts.owner}/${opts.repo}#${opts.baseBranch}: retry and obligation not recorded`
    );
    return false;
  }
  return true;
}

/**
 * Apply a failed sibling deferral after a tick drain's enqueue loop: keep a
 * bounded holder retry with the admitted (or attempted) intent, or write the
 * free-target obligation when no holder remains. Shared by every tick drain
 * so an admitted job never drops the sibling's deferral, including when
 * enqueueing failed. Returns true only when the failed deferral was durably
 * preserved; callers keep the pending intent or existing obligation when it
 * returns false.
 */
export async function preserveStrictTickDrainDeferral(opts: {
  slots: StrictRefreshSlotStore;
  owner: string;
  repo: string;
  baseBranch: string;
  result: StrictRefreshTickDrainResult;
  queued?: StrictRefreshDrainJob;
  nowMs: number;
  log?: (message: string) => void;
}): Promise<boolean> {
  if (!opts.result.deferFailure) return false;
  const job = opts.queued ?? opts.result.jobs[0];
  return preserveStrictTickDeferral({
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
