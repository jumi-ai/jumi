/**
 * One-shot shutdown contract for GitHub Pi reviews and ordinary follow-ups
 * (jumi#1386, #356).
 *
 * When SIGTERM/SIGINT interrupts an active Pi prompt before a result commits,
 * the parent aborts and waits for the attempt to stop, saves no abort result,
 * publishes no failure/verdict/partial work, and atomically releases the same
 * row back to the queue with one `shutdown_released` reclaim record. Only the
 * process shutdown signal qualifies: SDK abort text, an aborted turn, or a
 * shared abort signal that timed out, lost its lease, or was cancelled alone
 * never triggers this path. Legacy, Gitea, long-running processes, and other
 * job kinds keep their existing behavior.
 */

import { EngineFailedError } from "./engine.ts";
import { hasPersistedResult, type ReviewJobRecord, type ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

const PI_SHUTDOWN_INTERRUPTED = Symbol.for("jumi.piShutdownInterrupted");

/** Thrown to the tick after a qualifying process shutdown interrupted the prompt. */
class PiShutdownInterruptedError extends EngineFailedError {
  constructor(message = "pi job interrupted by process shutdown") {
    super(message, false);
    this.name = "PiShutdownInterruptedError";
    Object.defineProperty(this, PI_SHUTDOWN_INTERRUPTED, { value: true, configurable: true });
  }
}

export function isPiShutdownInterrupted(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  return (err as Record<symbol, unknown>)[PI_SHUTDOWN_INTERRUPTED] === true;
}

/**
 * True only for the scoped one-shot GitHub Pi job kinds when the dedicated
 * process shutdown signal is aborted. Never inferred from abort text or the
 * shared tick abort signal.
 */
export interface PiShutdownJobScope {
  processShutdownSignal?: AbortSignal | undefined;
  forgeKind?: string | undefined;
  kind: "review" | "follow-up" | "implement" | "conflict";
}

export function piShutdownInterruptsJob(input: PiShutdownJobScope): boolean {
  if (input.kind !== "review" && input.kind !== "follow-up") return false;
  if (input.forgeKind !== "github") return false;
  return input.processShutdownSignal?.aborted === true;
}

/** Throw the typed interruption before any side effect for a qualifying process shutdown. */
export function throwIfPiShutdownInterrupted(input: PiShutdownJobScope): void {
  if (piShutdownInterruptsJob(input)) throw new PiShutdownInterruptedError();
}

export type PiShutdownReleaseOutcome =
  "released" | "settled" | "committed" | "still-leased" | "ownership-lost" | "unreadable";

export interface PiShutdownReleaseOpts {
  store: ReviewJobStore;
  id: number;
  jobKey: string;
  leasedBy: string;
  logger: (message: string) => void;
  /** Publish a result that committed before the release instead of releasing over it. */
  recoverCommitted?: (row: ReviewJobRecord) => Promise<void>;
}

/**
 * Fenced same-row shutdown release. A single atomic `shutdownRelease` call
 * moves a current, uncancelled row leased to us with no saved result or
 * terminal error back to `queued` and records one `shutdown_released`.
 *
 * A refusal, throw, or uncertain answer never triggers a second release or
 * lease expiry: reread the row and report exactly what is durable. A row that
 * already moved is never released again; a committed result is recovered only
 * through publication; a row still leased to us without a result, or an
 * unreadable ledger, leaves recovery to normal lease reclaim.
 */
export async function releasePiShutdownLease(opts: PiShutdownReleaseOpts): Promise<PiShutdownReleaseOutcome> {
  const { store, id, jobKey, leasedBy, logger } = opts;
  let released = false;
  try {
    released = await store.shutdownRelease(id, leasedBy);
  } catch (err) {
    logger(`shutdown release failed ${jobKey}: ${errorMessage(err)}`);
  }
  if (released) {
    logger(`released ${jobKey} on shutdown`);
    return "released";
  }
  let current: ReviewJobRecord | undefined;
  try {
    current = await store.get(id);
  } catch (err) {
    logger(`shutdown release reread failed ${jobKey}: ${errorMessage(err)}`);
    return "unreadable";
  }
  if (!current) return "settled";
  if (current.state === "leased" && current.leasedBy === leasedBy) {
    if (hasPersistedResult(current)) {
      try {
        await opts.recoverCommitted?.(current);
      } catch (err) {
        logger(`shutdown committed result publish failed ${jobKey}: ${errorMessage(err)}`);
      }
      return "committed";
    }
    logger(`shutdown release refused ${jobKey}: row still leased${current.cancelRequested ? " (cancelled)" : ""}`);
    return "still-leased";
  }
  if (current.state === "leased") {
    logger(`shutdown release skipped ${jobKey}: lease held by another owner`);
    return "ownership-lost";
  }
  // Row already queued/cancelled/terminal: a committed release is never repeated.
  return "settled";
}

/** Throw when the strict release could not confirm a settled or releasable row. */
export function assertPiShutdownReleaseSettled(outcome: PiShutdownReleaseOutcome, jobKey: string): void {
  if (outcome === "still-leased") {
    throw new Error(`pi shutdown release not confirmed for ${jobKey}: row still leased`);
  }
  if (outcome === "unreadable") {
    throw new Error(`pi shutdown release not confirmed for ${jobKey}: ledger unreadable`);
  }
}

/**
 * Restore a consumed `pi-final-retry` marker from spent to pending for a
 * shutdown release, rereading after each attempt (jumi#1289, #1386). Retries
 * once while the row is still leased to us without a result and holds
 * `spentMarker`; returns true when pending is confirmed or the row moved / has
 * a result (the release fence decides), false when still spent/unreadable.
 */
export async function restoreFinalRetryMarkerForShutdown(opts: {
  store: ReviewJobStore;
  id: number;
  jobKey: string;
  leasedBy: string;
  spentMarker: string;
  pendingMarker: string;
  logger: (message: string) => void;
}): Promise<boolean> {
  const { store, id, jobKey, leasedBy, spentMarker, pendingMarker, logger } = opts;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const restored = await store.restoreFinalRetryMarker(id, leasedBy, spentMarker, pendingMarker);
      if (!restored) logger(`final-retry pending restore refused ${jobKey}`);
    } catch (restoreErr) {
      logger(`final-retry pending restore failed ${jobKey}: ${errorMessage(restoreErr)}`);
    }
    let reread: ReviewJobRecord | undefined;
    try {
      reread = await store.get(id);
    } catch (readErr) {
      logger(`final-retry pending restore reread failed ${jobKey}: ${errorMessage(readErr)}`);
      return false;
    }
    if (!reread || reread.state !== "leased" || reread.leasedBy !== leasedBy) return true;
    if (reread.resultMarkdown || reread.resultReason) return true;
    if (reread.error === pendingMarker) return true;
    if (reread.error !== spentMarker) return false;
  }
  logger(`final-retry pending restore unconfirmed ${jobKey}`);
  return false;
}
