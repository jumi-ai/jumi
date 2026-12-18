/**
 * Follow-up feedback-round bookkeeping for terminal Pi failures (jumi#1364).
 * The error carries the compact gate facts so a tick-settled terminal failure
 * (budget crossing or ack-lost save) can count the failed round exactly once,
 * using the job's ledger-backed latch store. Kept out of pi_jobs.ts and
 * worker_infra_settle.ts for the file-size ratchet and so the legacy worker
 * never imports Pi modules at startup.
 */

import type { PiAttemptStamp } from "./pi_attempt.ts";
import type { SkipLatchStore } from "./skip_latches.ts";
import { errorMessage } from "./util/error.ts";

const ADVANCE_KEY = Symbol.for("jumi.piFollowUpFailureAdvance");

export interface PiFollowUpFailureAdvance {
  hasFeedbackWork: boolean;
  prNumber: number;
  liveHeadSha: string;
  jobId?: number;
  piAttempt?: PiAttemptStamp;
}

/** Attach the gate facts to a thrown error (or a message-only wrapper if frozen). */
function attachPiFollowUpFailureAdvance(err: unknown, advance: PiFollowUpFailureAdvance | undefined): unknown {
  if (!advance) return err;
  if (err !== null && typeof err === "object") {
    try {
      Object.defineProperty(err, ADVANCE_KEY, { value: advance, configurable: true });
      return err;
    } catch {}
  }
  const wrapped = new Error(errorMessage(err));
  if (err instanceof Error && err.stack) wrapped.stack = err.stack;
  Object.defineProperty(wrapped, ADVANCE_KEY, { value: advance, configurable: true });
  return wrapped;
}

/** Read compact gate facts carried by a Pi terminal-failure error, when present. */
export function piFollowUpFailureAdvanceOf(err: unknown): PiFollowUpFailureAdvance | undefined {
  if (err === null || typeof err !== "object") return undefined;
  const direct = (err as { followUpFailureAdvance?: unknown }).followUpFailureAdvance;
  const value = direct ?? (err as Record<symbol, unknown>)[ADVANCE_KEY];
  if (value === null || typeof value !== "object") return undefined;
  const rec = value as Partial<PiFollowUpFailureAdvance>;
  if (rec.hasFeedbackWork !== true || typeof rec.prNumber !== "number" || typeof rec.liveHeadSha !== "string") {
    return undefined;
  }
  const jobId = typeof rec.jobId === "number" && Number.isSafeInteger(rec.jobId) ? rec.jobId : undefined;
  const piAttempt = parsePiAttempt(rec.piAttempt);
  return {
    hasFeedbackWork: true,
    prNumber: rec.prNumber,
    liveHeadSha: rec.liveHeadSha,
    ...(jobId !== undefined ? { jobId } : {}),
    ...(piAttempt ? { piAttempt } : {}),
  };
}

function parsePiAttempt(value: unknown): PiAttemptStamp | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const rec = value as Partial<PiAttemptStamp>;
  if (
    typeof rec.profile !== "string" ||
    typeof rec.role !== "string" ||
    typeof rec.model !== "string" ||
    typeof rec.outcome !== "string"
  ) {
    return undefined;
  }
  return rec as PiAttemptStamp;
}

/** Save one terminal Pi error and advance its feedback round once; failures retain the facts for reconcile. */
export async function savePiFailureAndAdvance(opts: {
  save: () => Promise<void>;
  advance: PiFollowUpFailureAdvance | undefined;
  home: string;
  owner: string;
  repo: string;
  issueNumber: number;
  skipLatches?: SkipLatchStore | undefined;
}): Promise<void> {
  try {
    await opts.save();
  } catch (err) {
    throw attachPiFollowUpFailureAdvance(err, opts.advance);
  }
  if (!opts.advance) return;
  try {
    await advancePiFollowUpFailureRound({
      advance: opts.advance,
      home: opts.home,
      owner: opts.owner,
      repo: opts.repo,
      issueNumber: opts.issueNumber,
      ...(opts.skipLatches ? { skipLatches: opts.skipLatches } : {}),
    });
  } catch (err) {
    throw attachPiFollowUpFailureAdvance(err, opts.advance);
  }
}

/** Advance the follow-up latch round for a terminal Pi failure carrying feedback work. */
export async function advancePiFollowUpFailureRound(opts: {
  advance: PiFollowUpFailureAdvance;
  home: string;
  owner: string;
  repo: string;
  issueNumber: number;
  skipLatches?: SkipLatchStore | undefined;
}): Promise<void> {
  if (!opts.advance.hasFeedbackWork) return;
  const { advancePiFollowUpRoundForFailure } = await import("./pi_followup_cap.ts");
  const stamp = opts.advance.piAttempt;
  const failureIdentity = stamp
    ? {
        ...(opts.advance.jobId !== undefined ? { jobId: opts.advance.jobId } : {}),
        marker: `${stamp.profile}:${stamp.role}:${stamp.model}:${stamp.outcome}`,
      }
    : undefined;
  await advancePiFollowUpRoundForFailure({
    home: opts.home,
    owner: opts.owner,
    repo: opts.repo,
    issueNumber: opts.issueNumber,
    prNumber: opts.advance.prNumber,
    liveHeadSha: opts.advance.liveHeadSha,
    ...(failureIdentity ? { failureIdentity } : {}),
    ...(opts.skipLatches ? { skipLatches: opts.skipLatches } : {}),
  });
}
