import { type StrictRefreshApi, type StrictRefreshPolicy, shouldEnqueueStrictRefreshOnPush } from "./strict_refresh.ts";
import {
  deferKeptAdmitNext,
  finishStrictTickDrainJobs,
  type StrictRefreshTickDrainPreservation,
  type StrictRefreshTickDrainResult,
} from "./strict_refresh_deferral.ts";
import { isGiteaStrictForge, isGithubStrictForge } from "./strict_refresh_gitea.ts";
import type { StrictRefreshSlotStore } from "./strict_refresh_queue.ts";
import {
  collectStrictFreeTargetEvidence,
  finishStrictFreeRetirement,
  type StrictRefreshRepoInfo,
} from "./strict_refresh_retirement.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";

export type StrictAdmitNextTickApi = StrictRefreshApi & {
  getRepo(owner: string, repo: string): Promise<StrictRefreshRepoInfo>;
};

/**
 * Engine-tick drain for due admit-next obligations (#894, #1376, #1475).
 * A free obligation is retired with one recorded reason when the branch is
 * absent or a complete open-PR listing has no targeting PR (when readable).
 * Otherwise the existing bounded backoff and scan admit eligible work.
 */
export async function drainDueStrictAdmitNextOnTick(opts: {
  slots: StrictRefreshSlotStore;
  api: StrictAdmitNextTickApi;
  policy: StrictRefreshPolicy;
  enqueueIssue: (job: IssueJob) => Promise<unknown>;
  log?: (message: string) => void;
  nowMs: number;
  hasPendingFollowUp?: import("./strict_refresh.ts").StrictPendingFollowUp;
}): Promise<number> {
  const { slots, api, policy, log } = opts;
  const now = opts.nowMs;
  let enqueued = 0;
  try {
    const dueAdmit: Array<{ owner: string; repo: string; baseBranch: string; generation?: number }> =
      typeof slots.listAdmitNextDueFenced === "function"
        ? await slots.listAdmitNextDueFenced(now)
        : typeof slots.listAdmitNextDue === "function"
          ? await slots.listAdmitNextDue(now)
          : [];
    for (const target of dueAdmit) {
      let keepReason: string | null = null;
      let scanDeferred = false;
      let preservation: StrictRefreshTickDrainPreservation = "none";
      try {
        const evidence = await collectStrictFreeTargetEvidence({
          api,
          owner: target.owner,
          repo: target.repo,
          baseBranch: target.baseBranch,
          gitea: isGiteaStrictForge(api, policy),
          github: isGithubStrictForge(api, policy),
          ...(log ? { log } : {}),
        });
        if (evidence.kind === "retire") {
          await finishStrictFreeRetirement({
            slots,
            owner: target.owner,
            repo: target.repo,
            baseBranch: target.baseBranch,
            ...(target.generation !== undefined ? { generation: target.generation } : {}),
            reason: evidence.reason,
            ...(log ? { log } : {}),
          });
          continue;
        }
        let drainResult: StrictRefreshTickDrainResult = { jobs: [] };
        if (evidence.kind === "scan") {
          let tickReviewLast = false;
          try {
            const { resolveReviewLastEnabled } = await import("./strict_refresh_review_last.ts");
            tickReviewLast = await resolveReviewLastEnabled({
              api: api as never,
              owner: target.owner,
              repo: target.repo,
              defaultBranch: evidence.repo.default_branch,
              ...(log ? { log } : {}),
            });
          } catch {
            tickReviewLast = false;
          }
          drainResult = await shouldEnqueueStrictRefreshOnPush(
            {
              ref: `refs/heads/${target.baseBranch}`,
              before: evidence.tip,
              after: evidence.tip,
              repository: {
                full_name: evidence.repo.full_name,
                default_branch: evidence.repo.default_branch,
                clone_url: evidence.repo.clone_url,
                html_url: evidence.repo.html_url,
              },
              pusher: { login: "strict-refresh-admit-next" },
              sender: { login: "strict-refresh-admit-next" },
            } as never,
            policy,
            api,
            log,
            slots,
            now,
            opts.hasPendingFollowUp,
            tickReviewLast,
            { recordDefer: false, preloadedPulls: evidence.pulls, branchPresent: true }
          );
        } else {
          keepReason = evidence.reason;
        }
        const { jobs, reason: drainReason, deferred: drainDeferred } = drainResult;
        scanDeferred =
          drainDeferred === true ||
          drainResult.deferFailure === true ||
          (jobs.length === 0 && typeof drainReason === "string" && drainReason.includes("compare"));
        // Live ancestry unknown on the drain (issue #1226) fails closed
        // without consuming: the wake survives to its due retry with bounded
        // backoff, still fails closed while unreadable, and admits after
        // recovery. A conclusively current drain consumes normally.
        if (
          !keepReason &&
          jobs.length === 0 &&
          (drainDeferred === true || (typeof drainReason === "string" && drainReason.includes("compare")))
        ) {
          keepReason = drainReason ?? "deferred";
          log?.(
            `strict refresh admit-next ancestry unreadable for ${target.owner}/${target.repo}#${target.baseBranch}: ${drainReason}`
          );
        }
        let queued: (typeof jobs)[number] | undefined;
        for (const partial of jobs) {
          const job: IssueJob = {
            ...partial,
            delivery: `strict-refresh-admit-next-${target.owner}-${target.repo}-${target.baseBranch}-${now}`,
            receivedAt: new Date(now).toISOString(),
          };
          try {
            await opts.enqueueIssue(job);
          } catch (err) {
            log?.(`strict refresh tick enqueue failed: ${errorMessage(err)}`);
            keepReason = `enqueue failed: ${errorMessage(err)}`;
            continue;
          }
          enqueued += 1;
          queued = partial;
          log?.(`queued ${job.owner}/${job.repo}#${job.prNumber} delivery=${job.delivery} strict-refresh-admit-next`);
        }
        preservation = await finishStrictTickDrainJobs({
          slots,
          owner: target.owner,
          repo: target.repo,
          baseBranch: target.baseBranch,
          result: drainResult,
          ...(queued ? { queued } : {}),
          nowMs: now,
          ...(log ? { log } : {}),
        });
        if (preservation === "failed") {
          log?.(
            `strict refresh admit-next sibling deferral not preserved for ${target.owner}/${target.repo}#${target.baseBranch}: ${drainResult.deferReason ?? drainReason ?? "unknown"}`
          );
        }
        if (drainResult.deferFailure && !keepReason) {
          keepReason = drainResult.deferReason ?? drainReason ?? "sibling deferral not recorded";
        }
      } catch (err) {
        log?.(`strict refresh admit-next failed: ${errorMessage(err)}`);
        keepReason = `drain failed: ${errorMessage(err)}`;
      }
      if (keepReason) {
        // Keep the obligation but push its due time out (bounded backoff) so
        // the next ticks make no forge calls for this branch until it is due.
        // A deferred scan whose free row was consumed mid-scan leaves nothing
        // to back off, so re-record the obligation unless a holder retry
        // already preserves it.
        const nextDue = await deferKeptAdmitNext(
          slots,
          target.owner,
          target.repo,
          target.baseBranch,
          now,
          scanDeferred && preservation !== "retry",
          log
        );
        log?.(
          `strict refresh admit-next kept for ${target.owner}/${target.repo}#${target.baseBranch} (${keepReason}; next due ${nextDue === null ? "unchanged (retries next tick)" : new Date(nextDue).toISOString()})`
        );
        continue;
      }
      // One bounded drain per obligation: consume it whether or not a
      // candidate was ready, so an empty drain (e.g. closed PR, deleted
      // branch) does not poll the forge every tick. A later push or stop
      // re-creates it. Consuming a just-admitted holder is a no-op (Memory
      // already deleted it; Pg only clears phase 'admit-next' rows in place
      // so terminal evidence survives, and a fresh admission is 'held').
      try {
        await slots.consumeAdmitNext(target.owner, target.repo, target.baseBranch, target.generation);
      } catch (err) {
        log?.(`strict refresh admit-next consume failed: ${errorMessage(err)}`);
      }
    }
  } catch (err) {
    log?.(`strict refresh admit-next drain failed: ${errorMessage(err)}`);
  }
  return enqueued;
}
