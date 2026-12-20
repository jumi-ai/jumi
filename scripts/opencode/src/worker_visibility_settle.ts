/**
 * Worker settlement for GitHub Pi visibility waits and exhausted retries
 * (jumi#1442). Cancellation settles the owned row before running the shared
 * worker cleanup and provenance abandonment; exhaustion saves the visibility
 * error, settles a visible skip with normal wake and best-effort sit handling,
 * and reconciles every uncertain write without replacing a saved result.
 */
import { recordJobCompleted } from "./control_metrics.ts";
import { payloadGenerationOf } from "./followup_wake_causes.ts";
import type { IssueApi } from "./ports.ts";
import { hasPersistedResult, type ReviewJobRecord, type ReviewJobStore } from "./review_jobs.ts";
import { rememberSitBestEffort } from "./router_sits.ts";
import { errorMessage } from "./util/error.ts";
import { runWorkerCancelCleanup } from "./worker_infra_settle.ts";
import { abandonWorkerProvenance } from "./worker_provenance.ts";

type WorkerVisibilityConfig = { botUsername: string; home: string };

async function cancelCleanupBestEffort(opts: {
  api: IssueApi;
  store: ReviewJobStore;
  config: WorkerVisibilityConfig;
  row: ReviewJobRecord;
  logger: (message: string) => void;
}): Promise<void> {
  try {
    await runWorkerCancelCleanup({
      api: opts.api,
      store: opts.store,
      config: opts.config,
      row: opts.row,
      logger: opts.logger,
    });
  } catch (err) {
    opts.logger(`worker visibility cancel cleanup failed ${opts.row.jobKey}: ${errorMessage(err)}`);
  }
}

async function readWorkerRow(
  store: Pick<ReviewJobStore, "get">,
  id: number,
  logger: (message: string) => void,
  label: string,
  jobKey: string
): Promise<{ ok: true; row: ReviewJobRecord | undefined } | { ok: false }> {
  try {
    return { ok: true, row: await store.get(id) };
  } catch (err) {
    logger(`worker ${label} failed ${jobKey}: ${errorMessage(err)}`);
    return { ok: false };
  }
}

async function expireWorkerVisibilityLease(
  store: Pick<ReviewJobStore, "expireLease">,
  row: ReviewJobRecord,
  leasedBy: string,
  logger: (message: string) => void
): Promise<void> {
  try {
    await store.expireLease(row.id, leasedBy, new Date());
  } catch (err) {
    logger(`worker visibility expire failed ${row.jobKey}: ${errorMessage(err)}`);
  }
}

export async function settleWorkerVisibilityCancel(opts: {
  store: ReviewJobStore;
  api: IssueApi;
  config: WorkerVisibilityConfig;
  row: ReviewJobRecord;
  leasedBy: string;
  logger: (message: string) => void;
  abortAndKill?: (() => void) | undefined;
}): Promise<boolean> {
  const { store, api, config, row, leasedBy, logger } = opts;
  opts.abortAndKill?.();
  let settled = false;
  try {
    const ack = (await store.markCancelled(row.id, leasedBy)) as unknown;
    if (ack === false) throw new Error("refused by ledger");
    settled = true;
  } catch (err) {
    logger(`worker visibility cancel settle failed ${row.jobKey}: ${errorMessage(err)}`);
    const read = await readWorkerRow(store, row.id, logger, "visibility cancel reread", row.jobKey);
    if (!read.ok || !read.row) return true;
    const current = read.row;
    if (current.state === "cancelled") settled = true;
    else if (current.state === "leased" && current.leasedBy === leasedBy) {
      await expireWorkerVisibilityLease(store, current, leasedBy, logger);
      await abandonWorkerProvenance(store, row.id, "job cancelled");
      return true;
    } else {
      logger(`worker visibility cancel stopped ${row.jobKey}: lease not owned`);
      return true;
    }
  }
  if (!settled) return false;
  await cancelCleanupBestEffort({ api, store, config, row, logger });
  logger(`${row.jobKey} cancelled`);
  await abandonWorkerProvenance(store, row.id, "job cancelled");
  return true;
}

async function workerVisibilitySkipEffects(opts: {
  store: ReviewJobStore;
  row: ReviewJobRecord;
  reason: string;
  logger: (message: string) => void;
}): Promise<void> {
  const { store, row, reason, logger } = opts;
  await rememberSitBestEffort(store.sits, row.owner, row.repo, row.issueNumber ?? 0, reason, logger);
  recordJobCompleted(row.kind, "skipped");
  logger(`visibility-exhausted ${row.jobKey}: ${reason}`);
  await abandonWorkerProvenance(store, row.id, "github rate-limit exhausted without push");
}

function isOwnResult(row: ReviewJobRecord, reason: string): boolean {
  return row.error === reason || row.resultReason === reason;
}

export async function settleWorkerVisibilityExhausted(opts: {
  store: ReviewJobStore;
  api: IssueApi;
  config: WorkerVisibilityConfig;
  row: ReviewJobRecord;
  leasedBy: string;
  reason: string;
  logger: (message: string) => void;
}): Promise<boolean> {
  const { store, row, leasedBy, logger, reason } = opts;
  let saved = false;

  const before = await readWorkerRow(store, row.id, logger, "visibility pre-read", row.jobKey);
  if (!before.ok || !before.row) return false;
  const base = before.row;
  if (base.cancelRequested === true || base.state === "cancelled") return false;
  if (base.state !== "leased" || base.leasedBy !== leasedBy) {
    if (
      base.state === "skipped" &&
      isOwnResult(base, reason) &&
      payloadGenerationOf(base.payload) === payloadGenerationOf(row.payload)
    ) {
      logger(`worker visibility exhaust kept settled row ${row.jobKey}`);
      return true;
    }
    logger(`worker visibility exhaust stopped ${row.jobKey}: lease not owned`);
    return true;
  }
  if (payloadGenerationOf(base.payload) !== payloadGenerationOf(row.payload)) {
    logger(`worker visibility exhaust stopped ${row.jobKey}: generation changed`);
    return false;
  }
  if (hasPersistedResult(base)) {
    if (!isOwnResult(base, reason)) {
      logger(`worker visibility exhaust kept persisted result ${row.jobKey}`);
      return false;
    }
    saved = true;
  }

  if (!saved) {
    try {
      const ack = (await store.saveResult(row.id, leasedBy, {
        kind: "error",
        error: reason,
        harnessMode: "pi",
      })) as unknown;
      if (ack === false) throw new Error("refused by ledger");
      saved = true;
    } catch (saveErr) {
      logger(`worker visibility exhaust failed ${row.jobKey}: ${errorMessage(saveErr)}`);
      const read = await readWorkerRow(store, row.id, logger, "visibility reconcile read", row.jobKey);
      if (!read.ok || !read.row) return false;
      const current = read.row;
      if (current.cancelRequested === true || current.state === "cancelled") return false;
      if (current.state !== "leased" || current.leasedBy !== leasedBy) {
        if (
          current.state === "skipped" &&
          isOwnResult(current, reason) &&
          payloadGenerationOf(current.payload) === payloadGenerationOf(row.payload)
        ) {
          logger(`worker visibility exhaust kept settled row ${row.jobKey}`);
          return true;
        }
        logger(`worker visibility exhaust stopped ${row.jobKey}: lease not owned`);
        return true;
      }
      if (payloadGenerationOf(current.payload) !== payloadGenerationOf(row.payload)) {
        logger(`worker visibility exhaust stopped ${row.jobKey}: generation changed`);
        return false;
      }
      if (!hasPersistedResult(current)) return false;
      if (!isOwnResult(current, reason)) {
        logger(`worker visibility exhaust kept persisted result ${row.jobKey}`);
        return false;
      }
      saved = true;
    }
  }
  if (!saved) return false;

  let published: Awaited<ReturnType<ReviewJobStore["markPublished"]>> | undefined;
  try {
    const ack = (await store.markPublished(row.id, leasedBy, { state: "skipped", reason })) as unknown;
    if (!ack || typeof (ack as { cancelled?: unknown }).cancelled !== "boolean") {
      throw new Error("refused by ledger");
    }
    published = ack as Awaited<ReturnType<ReviewJobStore["markPublished"]>>;
  } catch (markErr) {
    logger(`worker visibility exhaust failed ${row.jobKey}: ${errorMessage(markErr)}`);
    const read = await readWorkerRow(store, row.id, logger, "visibility reconcile read", row.jobKey);
    if (read.ok && read.row) {
      const current = read.row;
      if (
        current.state === "skipped" &&
        isOwnResult(current, reason) &&
        payloadGenerationOf(current.payload) === payloadGenerationOf(row.payload)
      ) {
        await workerVisibilitySkipEffects({ store, row: current, reason, logger });
        return true;
      }
      if (current.state === "cancelled") {
        await cancelCleanupBestEffort({ api: opts.api, store, config: opts.config, row, logger });
        logger(`${row.jobKey} cancelled`);
        await abandonWorkerProvenance(store, row.id, "job cancelled");
        return true;
      }
    }
    return false;
  }
  if (published.cancelled) {
    await cancelCleanupBestEffort({ api: opts.api, store, config: opts.config, row, logger });
    logger(`${row.jobKey} cancelled`);
    await abandonWorkerProvenance(store, row.id, "job cancelled");
    return true;
  }
  await workerVisibilitySkipEffects({ store, row, reason, logger });
  return true;
}
