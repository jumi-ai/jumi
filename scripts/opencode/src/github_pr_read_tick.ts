/**
 * Tick settlement for GitHub PR-read deferrals (jumi#1445).
 *
 * SDK-free on purpose, like the visibility tick handler: `server.ts` and
 * `worker.ts` statically import this module, so legacy processes never
 * evaluate Pi code through it. A qualifying pre-model PR-read failure
 * arrives as `GithubPrReadWaitError`; this handler rechecks ownership and
 * payload generation from the ledger, then delegates to the role's shared
 * infra settlement (same-row requeue on the infra ladder below the limit,
 * saved `GitHub PR read retries exhausted` failure at it). It never
 * records a role-breaker outcome: no model ran, so neither infra nor
 * success is charged. Lost ownership, a stale generation, or an unreadable
 * reread stops without a retry or failure write; the lease is expired for
 * ordinary recovery, which rechecks unsettled work fresh.
 */

import { payloadGenerationOf } from "./followup_wake_causes.ts";
import { type GithubPrReadWaitError, isGithubPrReadWaitError } from "./github_pr_read.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

export interface GithubPrReadTickOpts {
  store: Pick<ReviewJobStore, "get" | "expireLease">;
  row: ReviewJobRecord;
  leasedBy: string;
  nowMs: number | (() => number);
  role: "engine" | "worker";
  logger: (message: string) => void;
  /** Shared infra settlement for the still-owned, same-generation row. */
  settle: (current: ReviewJobRecord, err: GithubPrReadWaitError) => Promise<void>;
  /** Re-pend worker provenance after a retry/recovery; no-op for engine. */
  onRecovery?: (() => Promise<void> | void) | undefined;
}

function prReadNowMs(deps: GithubPrReadTickOpts): number {
  return typeof deps.nowMs === "function" ? deps.nowMs() : deps.nowMs;
}

async function expirePrReadLease(deps: GithubPrReadTickOpts): Promise<void> {
  try {
    await deps.store.expireLease(deps.row.id, deps.leasedBy, new Date(prReadNowMs(deps)), null);
  } catch (err) {
    deps.logger(`${deps.role} github-pr-read expire failed ${deps.row.jobKey}: ${errorMessage(err)}`);
  }
}

/**
 * Handle a `GithubPrReadWaitError` from a leased ordinary GitHub Pi job.
 * Returns false for every other error so the tick's existing policies keep
 * ownership. Settlement itself (cancel precedence, refused/thrown/lost-ack
 * reconciliation, saved-result publication recovery) lives in the shared
 * infra state machine the role glue supplies as `settle`.
 */
export async function handleGithubPrReadTickError(deps: GithubPrReadTickOpts, err: unknown): Promise<boolean> {
  if (!isGithubPrReadWaitError(err)) return false;
  let current: ReviewJobRecord | undefined;
  try {
    current = await deps.store.get(deps.row.id);
  } catch (readErr) {
    deps.logger(`${deps.role} github-pr-read reread failed ${deps.row.jobKey}: ${errorMessage(readErr)}`);
    await expirePrReadLease(deps);
    await deps.onRecovery?.();
    return true;
  }
  if (!current) {
    deps.logger(`${deps.role} github-pr-read reread found no row ${deps.row.jobKey}`);
    await expirePrReadLease(deps);
    await deps.onRecovery?.();
    return true;
  }
  if (current.state !== "leased" || current.leasedBy !== deps.leasedBy) {
    deps.logger(`${deps.role} github-pr-read stopped ${deps.row.jobKey}: lease not owned`);
    return true;
  }
  const expectedGeneration = payloadGenerationOf(deps.row.payload);
  if (payloadGenerationOf(current.payload) !== expectedGeneration) {
    deps.logger(`${deps.role} github-pr-read stopped ${deps.row.jobKey}: stale generation`);
    await expirePrReadLease(deps);
    await deps.onRecovery?.();
    return true;
  }
  await deps.settle(current, err);
  return true;
}
