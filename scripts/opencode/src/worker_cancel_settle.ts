/**
 * Owned worker cancellation settlement for the GitHub visibility tick
 * (jumi#1441).
 *
 * The tick's owner-list preflight runs before the worker tick has built its
 * heartbeat/abort state, so its cancellation settlement cannot go through
 * that state: this settler is deliberately free of it and re-reads the
 * durable row instead. One settler instance serves one worker tick, and it
 * carries the proof cleanup requires: `attemptedWrite` is set only when
 * this tick actually attempts a fenced terminal write (`markCancelled`
 * here, or the exhaustion `markPublished` the caller notes through
 * `noteTerminalWriteAttempt`). Cleanup runs exactly once, and only on that
 * proof — the cancelled ack, a `markPublished` result that settled
 * cancelled, or a post-attempt reread (this settler's, or the tick's retry
 * after its own reread) still showing `cancelled` for the same work and
 * generation. `markCancelled` clears `leased_by`, so a `cancelled` row on
 * its own never proves this worker settled it: an entry reread that finds
 * `cancelled` without an attempted write is another owner's settlement and
 * gets no cleanup, because the issue-keyed claim/checkpoint/stopped writes
 * could otherwise hit a successor job for the same issue. A proven fence
 * refusal (`MarkCancelledRefusedError`, or `noteTerminalWriteRefused` for
 * the exhaustion `markPublished`) clears `attemptedWrite` for the same
 * reason: that write committed nothing, so even a later `cancelled`
 * reread — this settler's or the tick's retry — must not attribute another
 * actor's settlement (e.g. reclaim of the expired lease) to this worker.
 * Only an unknown outcome (a throw that may follow a commit) keeps the
 * attempted-write proof for the reread/retry — and only while no later
 * reread has disproved it: a definite post-attempt reread (a row in any
 * other state, or no row) proves the attempt committed nothing and clears
 * the proof, leaving only a reread that itself failed unknown. Every
 * other outcome — a
 * missing row, a changed lease owner, a superseded generation, an
 * empty/failed/throwing read, or a still-unsettled lease — returns `false`
 * with no cleanup, leaving the lease to ordinary recovery, which checks
 * cancellation again.
 */

import { payloadGenerationOf } from "./followup_wake_causes.ts";
import type { IssueApi } from "./ports.ts";
import { isMarkCancelledRefusedError, type ReviewJobRecord, type ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";
import { finishCancelledWorkerCleanup } from "./worker_infra_settle.ts";

export interface OwnedWorkerCancelSettler {
  /** Settle a durably requested cancellation on this worker's current lease. */
  settle: () => Promise<boolean>;
  /** Record that this tick is about to attempt a fenced terminal write. */
  noteTerminalWriteAttempt: () => void;
  /** Clear a noted attempt the ledger proved refused (nothing committed). */
  noteTerminalWriteRefused: () => void;
  /** Run cleanup once for a cancellation this tick's terminal write proved. */
  cleanupAfterProvenCancel: () => Promise<void>;
}

function sameWork(current: ReviewJobRecord, row: ReviewJobRecord): boolean {
  return (
    current.id === row.id &&
    current.owner === row.owner &&
    current.repo === row.repo &&
    current.issueNumber === row.issueNumber &&
    current.prNumber === row.prNumber &&
    payloadGenerationOf(current.payload) === payloadGenerationOf(row.payload)
  );
}

/**
 * Create the per-tick owned-cancellation settler. `settle` returns true
 * only when this tick's settlement is proven (and its cleanup has run);
 * false means no authority or no proof — no cleanup ran.
 */
export function createOwnedWorkerCancelSettler(opts: {
  store: ReviewJobStore;
  api: IssueApi;
  config: { botUsername: string; home: string };
  row: ReviewJobRecord;
  leasedBy: string;
  logger: (message: string) => void;
}): OwnedWorkerCancelSettler {
  const { store, row, leasedBy, logger } = opts;
  let attemptedWrite = false;
  let cleanupRan = false;

  const cleanupOnce = async (cancelledRow: ReviewJobRecord): Promise<void> => {
    if (cleanupRan) return;
    cleanupRan = true;
    attemptedWrite = false;
    await finishCancelledWorkerCleanup({
      api: opts.api,
      store: opts.store,
      config: opts.config,
      row: cancelledRow,
      logger: opts.logger,
    });
  };

  // A null reread is a failed read (unknown); undefined is a definite
  // missing row. Callers that need proof distinguish the two.
  const reread = async (label: string): Promise<ReviewJobRecord | undefined | null> => {
    try {
      const current = await store.get(row.id);
      if (!current) logger(`worker cancel ${label} found no row ${row.jobKey}`);
      return current;
    } catch (readErr) {
      logger(`worker cancel ${label} failed ${row.jobKey}: ${errorMessage(readErr)}`);
      return null;
    }
  };

  return {
    noteTerminalWriteAttempt: () => {
      if (!cleanupRan) attemptedWrite = true;
    },
    noteTerminalWriteRefused: () => {
      if (!cleanupRan) attemptedWrite = false;
    },
    cleanupAfterProvenCancel: async () => {
      await cleanupOnce(row);
    },
    settle: async (): Promise<boolean> => {
      const current = await reread("ownership reread");
      if (!current) return false;
      if (!sameWork(current, row)) {
        logger(`worker cancel stale ${row.jobKey}: row work or generation changed`);
        return false;
      }
      if (current.state === "cancelled") {
        // `markCancelled` cleared `leased_by`, so this state alone proves
        // nothing about who settled it. Cleanup is owed only when this
        // tick attempted the terminal write (a lost-ack `markCancelled`
        // above, or the exhaustion `markPublished`); an unattributed
        // cancellation belongs to another lease and must not rerun the
        // issue-keyed cleanup against a possible successor job.
        if (!attemptedWrite || cleanupRan) {
          logger(`worker cancel stale ${row.jobKey}: cancelled without this worker's terminal write`);
          return false;
        }
        await cleanupOnce(current);
        return true;
      }
      if (current.state !== "leased" || current.leasedBy !== leasedBy) {
        logger(`worker cancel stale ${row.jobKey}: lease no longer owned`);
        return false;
      }
      if (current.cancelRequested !== true) {
        let requested: boolean;
        try {
          const value: unknown = await store.isCancelRequested(row.id);
          if (typeof value !== "boolean") {
            logger(`worker cancel check returned no answer ${row.jobKey}`);
            return false;
          }
          requested = value;
        } catch (readErr) {
          logger(`worker cancel check failed ${row.jobKey}: ${errorMessage(readErr)}`);
          return false;
        }
        if (!requested) return false;
      }
      attemptedWrite = true;
      try {
        await store.markCancelled(row.id, leasedBy);
      } catch (settleErr) {
        if (isMarkCancelledRefusedError(settleErr)) {
          // Proven fence refusal: this worker committed nothing, so the
          // attempt is no proof — clear it before any reread/retry can
          // attribute another actor's intervening cancellation to us.
          attemptedWrite = false;
          logger(`worker cancel settle refused ${row.jobKey}: ${errorMessage(settleErr)}`);
          return false;
        }
        logger(`worker cancel settle failed ${row.jobKey}: ${errorMessage(settleErr)}`);
        // Unknown outcome only (refusals returned above): post-attempt
        // reread honors a proven commit (lost ack) once here. A definite
        // reread that is not this work cancelled proves the attempt
        // committed nothing (the row is still leased, queued, or gone), so
        // it clears the attempted-write proof: a cancellation another
        // actor settles before the tick's retry reread is theirs, not
        // ours. Only a reread that itself failed (null) keeps the proof
        // for that retry — still gated on the same-work cancelled reread,
        // never on state alone.
        const after = await reread("settle reread");
        if (after !== null && !(after && sameWork(after, row) && after.state === "cancelled")) {
          attemptedWrite = false;
        }
        if (!after || !sameWork(after, row) || after.state !== "cancelled") return false;
        await cleanupOnce(after);
        return true;
      }
      await cleanupOnce(current);
      return true;
    },
  };
}
