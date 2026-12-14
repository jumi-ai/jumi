import { recordJobCompleted } from "./control_metrics.ts";
import type { IssueApi } from "./gitea_issues.ts";
import { cancelIssueWork, issueJobKey } from "./implement.ts";
import { parseSkipWhy } from "./pr_decision.ts";
import type { IssueSkipLatch, ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { rememberSitBestEffort } from "./router_sits.ts";
import { MERGE_DEFAULT_STUCK_TEXT } from "./skip_why_texts.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import type { RunWorkerJobExtras } from "./worker.ts";
import type { WorkerConfig } from "./worker_config.ts";
import {
  fencedSkipLatchesForWorkerJob,
  settleWorkerLatchFenceFailure,
  type WorkerLatchFenceFailure,
} from "./worker_latch_fence.ts";
import { abandonWorkerProvenance } from "./worker_provenance.ts";

interface WorkerLatchSkipEffectiveConfig {
  home: string;
  giteaUrl: string;
  giteaToken: string;
  botUsername: string;
  trustedSenderLogins: readonly string[] | undefined;
  followupIgnoreLogins: readonly string[];
  forge: WorkerConfig["forge"];
  maxFollowupRounds: number;
  maxConflictRounds: number;
}

export interface WorkerLatchSkipGateOpts {
  store: ReviewJobStore;
  api: IssueApi;
  config: Pick<WorkerConfig, "harnessMode" | "botUsername" | "home">;
  effectiveConfig: WorkerLatchSkipEffectiveConfig;
  extras: RunWorkerJobExtras;
  row: ReviewJobRecord;
  rowId: number;
  leasedBy: string;
  job: IssueJob;
  latch: IssueSkipLatch;
  abort: AbortController;
  logger: (message: string) => void;
  stopHeartbeat: () => void;
  settleObservedCancel: (owner: string, repo: string, issueNumber: number, jobKey: string) => Promise<boolean>;
  recordModelReached: () => void | Promise<void>;
}

/**
 * Settle the durable issue-skip latch gate before any model work.
 *
 * Returns `"processed"` when the tick settles here (skip, cancel, or fence
 * settlement) and `"continue"` when the job should keep running (no latch, a
 * conflict-job exception, an admitted answer round, or merge-default
 * recovery). Extracted from `worker.ts` so the worker entry stays under the
 * file-size ratchet; behaviour is unchanged.
 */
export async function handleWorkerSkipLatchGate(opts: WorkerLatchSkipGateOpts): Promise<"processed" | "continue"> {
  const {
    store,
    api,
    config,
    effectiveConfig,
    extras,
    row,
    rowId,
    leasedBy,
    job,
    latch,
    abort,
    logger,
    stopHeartbeat,
    settleObservedCancel,
    recordModelReached,
  } = opts;
  const latched = parseSkipWhy(latch.skipReason);
  if (!latched.latches || (job.mode === "conflict" && latched.why === "round-cap")) return "continue";

  let latchFenceFailure: WorkerLatchFenceFailure | undefined;
  const { payloadGenerationOf: payloadGen } = await import("./followup_wake_causes.ts");
  const fencedForLatch = fencedSkipLatchesForWorkerJob({
    skipLatches: store.skipLatches,
    jobId: rowId,
    leasedBy,
    generation: payloadGen(row.payload),
    abort,
    record: (failure) => {
      if (!latchFenceFailure) latchFenceFailure = failure;
    },
  });

  async function settleRecordedFence(): Promise<"processed" | undefined> {
    if (!latchFenceFailure) return undefined;
    const fenced = await settleWorkerLatchFenceFailure({
      failure: latchFenceFailure,
      store,
      api,
      config,
      rowId,
      leasedBy,
      target: {
        owner: job.owner,
        repo: job.repo,
        issueNumber: job.issueNumber,
        headSha: job.headSha ?? "",
        ...(job.prNumber !== undefined ? { prNumber: job.prNumber } : {}),
        ...(job.mode !== undefined ? { mode: job.mode } : {}),
        jobKey: issueJobKey(job),
        jobKind: row.kind,
      },
      logger,
      recordModelReached,
    });
    return fenced ?? undefined;
  }

  let recoveredFollowUp = false;
  if (latch.skipReason === MERGE_DEFAULT_STUCK_TEXT) {
    const { handleMergeDefaultLatchGate } = await import("./merge_default_recovery.ts");
    const action = await handleMergeDefaultLatchGate({
      store,
      api: api as never,
      job,
      row,
      rowId,
      leasedBy,
      latch,
      config: {
        home: effectiveConfig.home,
        giteaUrl: effectiveConfig.giteaUrl,
        giteaToken: effectiveConfig.giteaToken,
        botUsername: effectiveConfig.botUsername,
        trustedSenderLogins: effectiveConfig.trustedSenderLogins,
        followupIgnoreLogins: effectiveConfig.followupIgnoreLogins,
        forge: effectiveConfig.forge,
      },
      effectiveForge: effectiveConfig.forge,
      logger,
      abortSignal: abort.signal,
      ...(extras.mergeDefaultRecoveryProbe ? { probe: extras.mergeDefaultRecoveryProbe } : {}),
      stopHeartbeat,
      settleObservedCancel,
      issueJobKey,
    });
    if (action === "settled") return "processed";
    if (action === "recovered-followup") recoveredFollowUp = true;
  }
  let admitted = false;
  let silentHandled = false;
  const harnessMode = config.harnessMode ?? "legacy";
  if (
    !recoveredFollowUp &&
    latched.why === "round-cap" &&
    (harnessMode === "legacy" || harnessMode === "pi") &&
    job.mode === "follow-up" &&
    row.kind === "follow-up"
  ) {
    try {
      const { tryAnswerRoundUnderLatch } = await import("./answer_round_gate.ts");
      const gate = await tryAnswerRoundUnderLatch({
        api: api as never,
        job,
        rowKind: row.kind,
        rowId,
        store,
        skipLatches: store.skipLatches,
        fencedLatches: fencedForLatch,
        latchReason: latch.skipReason ?? "",
        botUsername: effectiveConfig.botUsername,
        trustedSenderLogins: effectiveConfig.trustedSenderLogins,
        followupIgnoreLogins: effectiveConfig.followupIgnoreLogins,
        maxFollowupRounds: effectiveConfig.maxFollowupRounds,
        maxConflictRounds: effectiveConfig.maxConflictRounds,
        defaultBranch: job.defaultBranch ?? "",
        home: effectiveConfig.home,
        isPi: harnessMode === "pi",
        logger,
      });
      if (gate.decision === "admit") {
        logger(`${issueJobKey(job)} answer round admitted past round-cap latch`);
        admitted = true;
      } else if (gate.decision === "refused" || gate.decision === "silent") {
        silentHandled = true;
      }
    } catch (err) {
      logger(`answer gate failed for ${issueJobKey(job)}: ${errorMessage(err)}`);
    }
  }
  // The recorded fence flag (not the gate return) is authoritative: a
  // generation-bump/stale-lease rejection recorded during the gate must
  // settle through `settleWorkerLatchFenceFailure`, not as a silent
  // latch skip below.
  const gateFenced = await settleRecordedFence();
  if (gateFenced) return gateFenced;
  if (!admitted && !recoveredFollowUp) {
    if (!silentHandled) {
      try {
        const { maybePostLatchedSkipNotice } = await import("./latched_skip_notice.ts");
        await maybePostLatchedSkipNotice({
          api: api as never,
          job,
          latchReason: latch.skipReason ?? "",
          skipLatches: fencedForLatch,
          botUsername: effectiveConfig.botUsername,
          trustedSenderLogins: effectiveConfig.trustedSenderLogins,
          followupIgnoreLogins: effectiveConfig.followupIgnoreLogins,
          forgeKind: effectiveConfig.forge,
          log: logger,
        });
      } catch (err) {
        logger(`latched skip notice failed for ${issueJobKey(job)}: ${errorMessage(err)}`);
      }
    }
    // A notice-path fenced write may also record a fence failure: it
    // still settles authoritatively instead of the silent skip below.
    const noticeFenced = await settleRecordedFence();
    if (noticeFenced) return noticeFenced;
    const published = await store.markPublished(row.id, leasedBy, {
      state: "skipped",
      reason: latch.skipReason ?? undefined,
    });
    if (published.cancelled) {
      try {
        await cancelIssueWork({
          api,
          owner: job.owner,
          repo: job.repo,
          issueNumber: job.issueNumber,
          botUsername: config.botUsername,
          home: config.home,
          killPid: () => undefined,
        });
      } catch (err) {
        logger(`cancel cleanup failed ${issueJobKey(job)}: ${errorMessage(err)}`);
      }
      logger(`${issueJobKey(job)} cancelled`);
      await abandonWorkerProvenance(store, row.id, "skip latch cancelled without push");
      return "processed";
    }
    recordJobCompleted(row.kind, "skipped");
    logger(`${issueJobKey(job)} skipped: ${latch.skipReason}`);
    await rememberSitBestEffort(store.sits, job.owner, job.repo, job.issueNumber, latch.skipReason, logger);
    await abandonWorkerProvenance(store, row.id, latch.skipReason ?? "skip latch without push");
    return "processed";
  }
  return "continue";
}
