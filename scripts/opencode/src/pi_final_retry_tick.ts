/**
 * Engine-tick integration for one delayed final attempt after provider 5xx
 * exhaustion (jumi#1289). Lives outside `server.ts` for the file-size
 * ratchet: `server.ts` only calls the two entrypoints below.
 */

import type { ServiceConfig } from "./config.ts";
import { recordJobCompleted } from "./control_metrics.ts";
import { publishedJobResult, publishedState, settleFailedEngineRow } from "./engine_settle.ts";
import { payloadGenerationOf } from "./followup_wake_causes.ts";
import { piSeamsWithClock } from "./infra_reconcile.ts";
import { ownerPolicyField } from "./owner_required_gate.ts";
import type { PiAttemptStamp } from "./pi_attempt.ts";
import {
  checkPiFinalRetryGates,
  encodePiFinalRetryMarker,
  PI_FINAL_RETRY_DEFER_MS,
  parsePiFinalRetryMarker,
  tryParkFinalRetryRow,
} from "./pi_final_retry.ts";
import { handleFinalRetryCreditFailure, settleFinalRetrySpentFailure } from "./pi_final_retry_credit.ts";
import { isPiPoolHoldLedgerError } from "./pi_pool_hold.ts";
import { isPiReviewTimeoutReason } from "./pi_profiles.ts";
import { isPiShutdownInterrupted, restoreFinalRetryMarkerForShutdown } from "./pi_shutdown_contract.ts";
import type { ReviewApi } from "./ports.ts";
import type { ReviewResult } from "./review.ts";
import { clearPendingHandover } from "./review_handover_pending.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { clearSitBestEffort, rememberSitBestEffort } from "./router_sits.ts";
import type { RunReviewJobExtras } from "./server.ts";
import type { ReviewJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";

async function publishAndComplete(
  store: ReviewJobStore,
  api: ReviewApi,
  config: ServiceConfig,
  row: ReviewJobRecord,
  logger: (message: string) => void
): Promise<ReviewResult> {
  const { publishPersistedJob } = await import("./server.ts");
  return publishPersistedJob(api, config, row, logger, store);
}

/** Park branch for `PiFinalRetryParkError`. Returns true when handled. */
export async function handleFinalRetryParkError(opts: {
  store: ReviewJobStore;
  api: ReviewApi;
  config: ServiceConfig;
  row: ReviewJobRecord;
  leasedBy: string;
  err: unknown;
  extras: RunReviewJobExtras;
  failedRunner: string | null;
  nowMs: number;
  logger: (message: string) => void;
}): Promise<boolean> {
  const { store, api, config, row, leasedBy, err, extras, failedRunner, nowMs, logger } = opts;
  const { PiFinalRetryParkError } = await import("./pi_jobs.ts");
  if (!(err instanceof PiFinalRetryParkError)) return false;
  if (extras.breaker) extras.breaker.recordInfra();
  else await store.recordRoleInfra("engine").catch(() => undefined);
  const parked = await tryParkFinalRetryRow({
    store,
    row,
    leasedBy,
    reason: errorMessage(err),
    piAttempt: (err as { piAttempt?: import("./pi_attempt.ts").PiAttemptStamp | null }).piAttempt ?? null,
    providerStatus: (err as { providerStatus?: number | null }).providerStatus ?? null,
    retryable: (err as { retryable?: boolean }).retryable ?? true,
    forgeKind: config.forge,
    harnessMode: config.harnessMode ?? "legacy",
    failedRunner,
    nowMs,
    logger,
  }).catch(() => false);
  if (parked) return true;
  try {
    await store.saveResult(row.id, leasedBy, {
      kind: "error",
      error: errorMessage(err),
      harnessMode: config.harnessMode ?? "legacy",
    });
  } catch (saveErr) {
    logger(`engine final-retry exhaust failed ${row.jobKey}: ${errorMessage(saveErr)}`);
    try {
      await store.expireLease(row.id, leasedBy, new Date(), failedRunner);
    } catch (expireErr) {
      logger(`engine expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
    }
    return true;
  }
  try {
    const current = await store.get(row.id);
    if (current) {
      const published = await publishAndComplete(store, api, config, current, logger);
      recordJobCompleted(current.kind, publishedJobResult(current, published));
    }
    logger(`infra-published ${row.jobKey} failed: ${errorMessage(err)}`);
  } catch (publishErr) {
    logger(`engine final-retry publish failed ${row.jobKey}: ${errorMessage(publishErr)}`);
    try {
      await store.expireLease(row.id, leasedBy, new Date(), failedRunner);
    } catch {
      // best-effort
    }
  }
  return true;
}

export interface DueFinalRetryDeps {
  store: ReviewJobStore;
  api: ReviewApi;
  config: ServiceConfig;
  effectiveConfig: ServiceConfig;
  row: ReviewJobRecord;
  leasedBy: string;
  extras: RunReviewJobExtras;
  job: ReviewJob;
  runExtras: RunReviewJobExtras;
  abort: AbortController;
  logger: (message: string) => void;
  stopHeartbeat: () => void;
  effectiveLease: number;
  nowMs: number;
}

/** Due-row branch. Returns true when handled (caller returns `processed`). */
export async function handleDueFinalRetryRow(deps: DueFinalRetryDeps): Promise<boolean> {
  const { store, api, effectiveConfig, row, leasedBy, extras, job, runExtras, abort, logger, stopHeartbeat } = deps;
  void job;
  const dueNowMs = deps.nowMs;
  const parsedFinal = parsePiFinalRetryMarker(row.error);
  if (!parsedFinal) return false;
  const finishHeartbeat = () => {
    try {
      stopHeartbeat();
    } catch {
      // best-effort
    }
  };
  const settleExpired = async (piAttempt?: PiAttemptStamp) => {
    await settleFinalRetrySpentFailure({
      store,
      row,
      leasedBy,
      cause: parsedFinal.cause,
      harnessMode: effectiveConfig.harnessMode ?? "legacy",
      ...(piAttempt ? { piAttempt } : {}),
      logger,
      finishHeartbeat,
      publishSaved: async (current) => {
        const published = await publishAndComplete(store, api, effectiveConfig, current, logger);
        recordJobCompleted(current.kind, publishedJobResult(current, published));
      },
    });
  };
  if (parsedFinal.phase === "spent") {
    await settleExpired();
    return true;
  }
  // Expiry is gated, never blind: `checkPiFinalRetryGates` verifies the live
  // PR/head first and reports `expired` only for a verified open and current
  // head, settling (no stale publication) when the head cannot be verified.
  let gate: Awaited<ReturnType<typeof checkPiFinalRetryGates>>;
  try {
    gate = await checkPiFinalRetryGates({ store, api, row, leasedBy, marker: parsedFinal, nowMs: dueNowMs, logger });
  } catch (gateErr) {
    finishHeartbeat();
    logger(`engine final-retry gate failed ${row.jobKey}: ${errorMessage(gateErr)}`);
    try {
      await store.expireLease(row.id, leasedBy, new Date(), null);
    } catch {
      // best-effort
    }
    return true;
  }
  if (gate.action === "lease-lost") {
    finishHeartbeat();
    logger(`engine job ${row.jobKey} cancelled`);
    return true;
  }
  if (gate.action === "expired") {
    try {
      await store.saveResult(row.id, leasedBy, {
        kind: "error",
        error: parsedFinal.cause,
        harnessMode: effectiveConfig.harnessMode ?? "legacy",
      });
    } catch {
      finishHeartbeat();
      try {
        await store.expireLease(row.id, leasedBy, new Date(), null);
      } catch {
        // best-effort
      }
      return true;
    }
    const currentExp2 = await store.get(row.id).catch(() => undefined);
    finishHeartbeat();
    if (currentExp2) {
      const published = await publishAndComplete(store, api, effectiveConfig, currentExp2, logger);
      recordJobCompleted(currentExp2.kind, publishedJobResult(currentExp2, published));
    }
    logger(`final-retry expired ${row.jobKey} failed: ${parsedFinal.cause}`);
    return true;
  }
  if (gate.action === "settle") {
    try {
      finishHeartbeat();
      await store.markPublished(row.id, leasedBy, { state: "skipped", reason: gate.reason });
      recordJobCompleted(row.kind, "skipped");
      logger(`${row.jobKey} skipped: ${gate.reason}`);
    } catch (settleErr) {
      logger(`engine final-retry settle failed ${row.jobKey}: ${errorMessage(settleErr)}`);
      try {
        await store.expireLease(row.id, leasedBy, new Date(), null);
      } catch {
        // best-effort
      }
    }
    return true;
  }
  if (gate.action === "defer") {
    const nextDue = Math.min(dueNowMs + PI_FINAL_RETRY_DEFER_MS, parsedFinal.latestAt);
    const backoffMs = Math.max(0, nextDue - dueNowMs);
    const deferredMarker = encodePiFinalRetryMarker({
      phase: "pending",
      count: parsedFinal.count,
      firstFailAt: parsedFinal.firstFailAt,
      dueAt: nextDue,
      latestAt: parsedFinal.latestAt,
      status: parsedFinal.status,
      cause: parsedFinal.cause,
    });
    try {
      const ok = await store.requeueInfra(
        row.id,
        leasedBy,
        backoffMs,
        deferredMarker,
        new Date(dueNowMs),
        null,
        undefined
      );
      finishHeartbeat();
      if (!ok) logger(`final-retry defer requeue failed ${row.jobKey}: lease lost or result persisted`);
      else logger(`final-retry deferred ${row.jobKey} backoff=${backoffMs} reason=${gate.reason}`);
    } catch (deferErr) {
      finishHeartbeat();
      logger(`engine final-retry defer failed ${row.jobKey}: ${errorMessage(deferErr)}`);
      try {
        await store.expireLease(row.id, leasedBy, new Date(), null);
      } catch {
        // best-effort
      }
    }
    return true;
  }
  const spentMarker = encodePiFinalRetryMarker({
    phase: "spent",
    count: parsedFinal.count,
    firstFailAt: parsedFinal.firstFailAt,
    dueAt: dueNowMs,
    latestAt: parsedFinal.latestAt,
    status: parsedFinal.status,
    cause: parsedFinal.cause,
  });
  let consumed = false;
  try {
    const requeuedSpent = await store.requeueInfra(
      row.id,
      leasedBy,
      0,
      spentMarker,
      new Date(dueNowMs),
      null,
      undefined
    );
    if (requeuedSpent) {
      const resealed = await store.leaseJobById(row.id, leasedBy, deps.effectiveLease, new Date(dueNowMs));
      consumed = resealed.leased;
      if (!consumed)
        logger(
          `final-retry consume race lost ${row.jobKey}: ${(resealed as { reason?: string }).reason ?? "not leased"}`
        );
    }
  } catch {
    consumed = false;
  }
  if (!consumed) {
    finishHeartbeat();
    logger(`engine job ${row.jobKey} cancelled`);
    return true;
  }
  try {
    const pi = await import("./pi_jobs.ts");
    let finalResult: Awaited<ReturnType<typeof pi.runPiReviewJob>>;
    try {
      finalResult = await pi.runPiReviewJob({
        owner: row.owner,
        repo: row.repo,
        prNumber: row.prNumber,
        headSha: row.headSha,
        config: {
          workdir: effectiveConfig.workdir,
          home: effectiveConfig.home,
          giteaUrl: effectiveConfig.giteaUrl,
          giteaToken: effectiveConfig.giteaToken,
          botUsername: effectiveConfig.botUsername,
          blockingQuestionAuthors: effectiveConfig.blockingQuestionAuthors,
          automergeRepos: effectiveConfig.automergeRepos,
          trustedSenderLogins: effectiveConfig.trustedSenderLogins,
          opencodeTimeoutMs: effectiveConfig.opencodeTimeoutMs,
          configRequiredOwners: (effectiveConfig as { configRequiredOwners?: readonly string[] }).configRequiredOwners,
          ...ownerPolicyField(effectiveConfig),
        },
        api,
        logger,
        deployment: extras.piDeployment ?? pi.loadPiDeployment(),
        prevError: row.error ?? extras.previousError ?? null,
        ...(extras.processShutdownSignal ? { processShutdownSignal: extras.processShutdownSignal } : {}),
        persist: runExtras.persistResult,
        abortSignal: abort.signal,
        provenance: runExtras.provenance,
        forgeKind: effectiveConfig.forge,
        // Provider final retries keep the safe owner-denial skip, never the
        // ordinary review's GitHub rate-limit deferral.
        deferOwnerGithubRateLimit: false,
        recordFindings: runExtras.recordFindings,
        findingLedger: store,
        credit: {
          poolHolds: store.piPoolHolds,
          ledger: store,
          fence: { jobId: row.id, leasedBy, generation: payloadGenerationOf(row.payload) },
        },
        webhookSecret: effectiveConfig.webhookSecret,
        ...(effectiveConfig.forgeIdentity ? { forgeIdentity: effectiveConfig.forgeIdentity } : {}),
        jobId: String(row.id),
        ...(runExtras.skipLatches ? { skipLatches: runExtras.skipLatches } : {}),
        ...(typeof effectiveConfig.automergeEnabled === "boolean"
          ? { automergeEnabled: effectiveConfig.automergeEnabled }
          : {}),
        ...(extras.ciRelistDelayMs !== undefined ? { ciRelistDelayMs: extras.ciRelistDelayMs } : {}),
        ...(extras.piSeams ? { seams: piSeamsWithClock(extras.piSeams, extras.now) } : {}),
      });
    } catch (runErr) {
      const handledCredit = await handleFinalRetryCreditFailure({
        store,
        row,
        leasedBy,
        err: runErr,
        marker: parsedFinal,
        nowMs: dueNowMs,
        logger,
        finishHeartbeat,
        settleExpired,
      });
      if (handledCredit) return true;
      throw runErr;
    }
    const skippedNoSpend =
      finalResult.status === "skipped" &&
      (finalResult.reason === "CI still pending" ||
        finalResult.reason === "CI failed" ||
        finalResult.reason === "CI lookup failed" ||
        finalResult.reason === "CI not started" ||
        (typeof finalResult.reason === "string" && finalResult.reason.startsWith("final-retry CI")));
    if (skippedNoSpend) {
      const revertDue = Math.min(dueNowMs + PI_FINAL_RETRY_DEFER_MS, parsedFinal.latestAt);
      const revertMarker = encodePiFinalRetryMarker({
        phase: "pending",
        count: parsedFinal.count,
        firstFailAt: parsedFinal.firstFailAt,
        dueAt: revertDue,
        latestAt: parsedFinal.latestAt,
        status: parsedFinal.status,
        cause: parsedFinal.cause,
      });
      try {
        const okRevert = await store.requeueInfra(
          row.id,
          leasedBy,
          Math.max(0, revertDue - dueNowMs),
          revertMarker,
          new Date(dueNowMs),
          null,
          undefined
        );
        finishHeartbeat();
        if (!okRevert) logger(`final-retry revert failed ${row.jobKey}: lease lost or result persisted`);
        else logger(`final-retry reverted ${row.jobKey} reason=${finalResult.reason}`);
      } catch (revertErr) {
        finishHeartbeat();
        logger(`engine final-retry revert failed ${row.jobKey}: ${errorMessage(revertErr)}`);
        try {
          await store.expireLease(row.id, leasedBy, new Date(), null);
        } catch {
          // best-effort
        }
      }
      return true;
    }
    const currentFinal = await store.get(row.id);
    if (!currentFinal || currentFinal.state !== "leased" || currentFinal.leasedBy !== leasedBy) {
      finishHeartbeat();
      logger(`engine job ${row.jobKey} cancelled`);
      return true;
    }
    finishHeartbeat();
    const stateFinal = publishedState(finalResult);
    const outcomeFinal = await store.markPublishedWithHandover(
      row.id,
      leasedBy,
      { state: stateFinal, reason: finalResult.reason },
      finalResult.status
    );
    recordJobCompleted(row.kind, stateFinal);
    if (finalResult.status === "skipped" && finalResult.reason) {
      await rememberSitBestEffort(store.sits, row.owner, row.repo, row.prNumber, finalResult.reason, logger);
    } else {
      await clearSitBestEffort(store.sits, row.owner, row.repo, row.prNumber, logger);
    }
    if (outcomeFinal.cancelled) {
      await clearPendingHandover(store, row.id).catch(() => undefined);
    }
    return true;
  } catch (finalErr) {
    const finalCause = errorMessage(finalErr) || parsedFinal.cause;
    if (isPiPoolHoldLedgerError(finalErr)) {
      finishHeartbeat();
      logger(`final-retry hold ledger error ${row.jobKey}: ${finalCause.slice(0, 200)}`);
      try {
        await store.expireLease(row.id, leasedBy, new Date(), null);
      } catch {
        // best-effort bounded lease recovery
      }
      return true;
    }
    if (isPiShutdownInterrupted(finalErr)) {
      let latestRow: Awaited<ReturnType<typeof store.get>>;
      try {
        latestRow = await store.get(row.id);
      } catch {
        latestRow = undefined;
      }
      finishHeartbeat();
      if (!latestRow || latestRow.state !== "leased" || latestRow.leasedBy !== leasedBy) {
        try {
          const reread = await store.get(row.id).catch(() => undefined);
          if (reread && (reread.resultMarkdown || reread.resultReason)) {
            const published = await publishAndComplete(store, api, effectiveConfig, reread, logger);
            recordJobCompleted(reread.kind, publishedJobResult(reread, published));
          }
        } catch {
          // best-effort
        }
        logger(`engine job ${row.jobKey} cancelled`);
        return true;
      }
      // The pending marker was consumed to spent before inference: restore it
      // and confirm the reread so the shutdown release queues a row that
      // reruns the final attempt instead of releasing a spent row.
      if (!latestRow.resultMarkdown && !latestRow.resultReason) {
        const pendingMarker = encodePiFinalRetryMarker({ ...parsedFinal, phase: "pending" });
        const restoreConfirmed = await restoreFinalRetryMarkerForShutdown({
          store,
          id: row.id,
          jobKey: row.jobKey,
          leasedBy,
          spentMarker,
          pendingMarker,
          logger,
        });
        if (!restoreConfirmed) return true;
      }
      // Rethrow to the tick's one-shot shutdown contract: no abort result, no
      // failure publication, one fenced release (or nonzero for reclaim).
      throw finalErr;
    }
    finishHeartbeat();
    const settlement = await settleFailedEngineRow({
      store,
      api,
      config: effectiveConfig,
      rowId: row.id,
      leasedBy,
      jobKey: row.jobKey,
      logPrefix: "engine final-retry",
      logger,
    });
    if (settlement === "stopped" || settlement === "cancelled") {
      logger(`engine job ${row.jobKey} cancelled`);
      return true;
    }
    if (settlement === "published") {
      logger(`final-retry failed ${row.jobKey}: ${finalCause.slice(0, 200)}`);
      return true;
    }
    if (settlement === "unsettled") {
      try {
        await store.expireLease(row.id, leasedBy, new Date(), null);
      } catch {
        // best-effort
      }
      return true;
    }
    if (isPiReviewTimeoutReason(errorMessage(finalErr))) {
      logger(`final-retry timeout unconfirmed ${row.jobKey}`);
      try {
        await store.expireLease(row.id, leasedBy, new Date(), null);
      } catch {
        // best-effort
      }
      return true;
    }
    try {
      await store.saveResult(row.id, leasedBy, {
        kind: "error",
        error: finalCause.slice(0, 500),
        harnessMode: effectiveConfig.harnessMode ?? "legacy",
      });
    } catch (saveErr) {
      logger(`engine final-retry save failed ${row.jobKey}: ${errorMessage(saveErr)}`);
      try {
        const reread2 = await store.get(row.id).catch(() => undefined);
        if (
          reread2 &&
          reread2.leasedBy === leasedBy &&
          reread2.state === "leased" &&
          !reread2.resultMarkdown &&
          !reread2.resultReason
        ) {
          await store
            .saveResult(row.id, leasedBy, {
              kind: "error",
              error: parsedFinal.cause,
              harnessMode: effectiveConfig.harnessMode ?? "legacy",
            })
            .catch(() => undefined);
        }
      } catch {
        // best-effort
      }
      try {
        await store.expireLease(row.id, leasedBy, new Date(), null);
      } catch {
        // best-effort
      }
      return true;
    }
    const currentFail = await store.get(row.id).catch(() => undefined);
    if (currentFail) {
      try {
        const published = await publishAndComplete(store, api, effectiveConfig, currentFail, logger);
        recordJobCompleted(currentFail.kind, publishedJobResult(currentFail, published));
      } catch (pubErr) {
        logger(`engine final-retry publish failed ${row.jobKey}: ${errorMessage(pubErr)}`);
        try {
          const reread3 = await store.get(row.id).catch(() => undefined);
          if (reread3 && reread3.leasedBy === leasedBy) {
            const published2 = await publishAndComplete(store, api, effectiveConfig, reread3, logger);
            recordJobCompleted(reread3.kind, publishedJobResult(reread3, published2));
          }
        } catch {
          // best-effort bounded recovery
        }
      }
    }
    logger(`final-retry failed ${row.jobKey}: ${finalCause.slice(0, 200)}`);
    return true;
  }
}
