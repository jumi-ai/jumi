/**
 * Engine terminal settlement for an exhausted GitHub visibility wait
 * (jumi#1356, #1442). Saves the visibility error, settles the same row as a
 * visible skip (no review handover), records the board sit best-effort, and
 * reconciles every refused, failed or ambiguous write against durable state
 * before retrying or leaving the lease to ordinary recovery.
 */
import { recordJobCompleted } from "./control_metrics.ts";
import { payloadGenerationOf } from "./followup_wake_causes.ts";
import { hasPersistedResult, type ReviewJobRecord, type ReviewJobStore } from "./review_jobs.ts";
import { rememberSitBestEffort } from "./router_sits.ts";
import { errorMessage } from "./util/error.ts";

type EngineVisibilityStore = Pick<ReviewJobStore, "get" | "saveResult" | "markPublishedWithHandover" | "expireLease">;

type FreshRead = { ok: true; row: ReviewJobRecord | undefined } | { ok: false };

async function readRow(
  store: EngineVisibilityStore,
  id: number,
  logger: (message: string) => void,
  label: string,
  jobKey: string
): Promise<FreshRead> {
  try {
    return { ok: true, row: await store.get(id) };
  } catch (err) {
    logger(`engine ${label} failed ${jobKey}: ${errorMessage(err)}`);
    return { ok: false };
  }
}

async function expireEngineLease(
  store: EngineVisibilityStore,
  row: ReviewJobRecord,
  leasedBy: string,
  logger: (message: string) => void
): Promise<void> {
  try {
    await store.expireLease(row.id, leasedBy, new Date());
  } catch (err) {
    logger(`engine visibility expire failed ${row.jobKey}: ${errorMessage(err)}`);
  }
}

function isOwnResult(row: ReviewJobRecord, reason: string): boolean {
  return row.error === reason || row.resultReason === reason;
}

async function settleEffects(
  row: ReviewJobRecord,
  reason: string,
  logger: (message: string) => void,
  store: Pick<ReviewJobStore, "sits">
): Promise<void> {
  recordJobCompleted(row.kind, "skipped");
  await rememberSitBestEffort(store.sits, row.owner, row.repo, row.prNumber, reason, logger);
  logger(`visibility-exhausted ${row.jobKey}: ${reason}`);
}

export async function settleEngineVisibilityExhausted(opts: {
  store: EngineVisibilityStore & Pick<ReviewJobStore, "sits">;
  row: ReviewJobRecord;
  leasedBy: string;
  logger: (message: string) => void;
  reason: string;
  harnessMode?: string | undefined;
}): Promise<boolean> {
  const { store, row, leasedBy, logger, reason } = opts;
  const harnessMode = opts.harnessMode ?? "legacy";
  let saved = false;

  const before = await readRow(store, row.id, logger, "visibility pre-read", row.jobKey);
  if (!before.ok) return false;
  if (!before.row) {
    logger(`engine visibility pre-read found no row ${row.jobKey}`);
    return false;
  }
  const base = before.row;
  if (base.cancelRequested === true || base.state === "cancelled") return false;
  if (base.state !== "leased" || base.leasedBy !== leasedBy) {
    if (
      base.state === "skipped" &&
      isOwnResult(base, reason) &&
      payloadGenerationOf(base.payload) === payloadGenerationOf(row.payload)
    ) {
      logger(`engine visibility exhaust kept settled row ${row.jobKey}`);
      return true;
    }
    logger(`engine visibility exhaust stopped ${row.jobKey}: lease not owned`);
    return true;
  }
  if (payloadGenerationOf(base.payload) !== payloadGenerationOf(row.payload)) {
    logger(`engine visibility exhaust stopped ${row.jobKey}: generation changed`);
    return false;
  }
  if (hasPersistedResult(base)) {
    if (!isOwnResult(base, reason)) {
      logger(`engine visibility exhaust kept persisted result ${row.jobKey}`);
      await expireEngineLease(store, base, leasedBy, logger);
      return true;
    }
    saved = true;
  }

  if (!saved) {
    try {
      const ack = (await store.saveResult(row.id, leasedBy, {
        kind: "error",
        error: reason,
        harnessMode,
      })) as unknown;
      if (ack === false) throw new Error("refused by ledger");
      saved = true;
    } catch (saveErr) {
      logger(`engine visibility exhaust failed ${row.jobKey}: ${errorMessage(saveErr)}`);
      const after = await readRow(store, row.id, logger, "visibility reconcile read", row.jobKey);
      if (!after.ok || !after.row) return false;
      const current = after.row;
      if (current.cancelRequested === true || current.state === "cancelled") return false;
      if (current.state !== "leased" || current.leasedBy !== leasedBy) {
        if (
          current.state === "skipped" &&
          isOwnResult(current, reason) &&
          payloadGenerationOf(current.payload) === payloadGenerationOf(row.payload)
        ) {
          logger(`engine visibility exhaust kept settled row ${row.jobKey}`);
          return true;
        }
        logger(`engine visibility exhaust stopped ${row.jobKey}: lease not owned`);
        return true;
      }
      if (payloadGenerationOf(current.payload) !== payloadGenerationOf(row.payload)) {
        logger(`engine visibility exhaust stopped ${row.jobKey}: generation changed`);
        return false;
      }
      if (!hasPersistedResult(current)) return false;
      if (!isOwnResult(current, reason)) {
        logger(`engine visibility exhaust kept persisted result ${row.jobKey}`);
        return false;
      }
      saved = true;
    }
  }
  if (!saved) return false;

  let outcome: Awaited<ReturnType<ReviewJobStore["markPublishedWithHandover"]>> | undefined;
  try {
    outcome = await store.markPublishedWithHandover(row.id, leasedBy, { state: "skipped", reason }, "skipped");
  } catch (markErr) {
    logger(`engine visibility exhaust failed ${row.jobKey}: ${errorMessage(markErr)}`);
  }
  if (!outcome || typeof (outcome as { cancelled?: unknown }).cancelled !== "boolean") {
    const after = await readRow(store, row.id, logger, "visibility reconcile read", row.jobKey);
    if (after.ok && after.row) {
      const current = after.row;
      if (
        current.state === "skipped" &&
        isOwnResult(current, reason) &&
        payloadGenerationOf(current.payload) === payloadGenerationOf(row.payload)
      ) {
        await settleEffects(current, reason, logger, store);
        return true;
      }
      if (current.state === "cancelled") return true;
      if (current.cancelRequested === true) return false;
    }
    return false;
  }
  if (!outcome.cancelled) {
    recordJobCompleted(row.kind, "skipped");
    await rememberSitBestEffort(store.sits, row.owner, row.repo, row.prNumber, reason, logger);
  }
  logger(`visibility-exhausted ${row.jobKey}: ${reason}`);
  return true;
}
