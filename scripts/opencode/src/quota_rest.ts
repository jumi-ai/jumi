/**
 * Subscription quota rest enforcement for legacy engine spawns (jumi#1540).
 *
 * Rest is evaluated from shared per-account readings, never from the
 * per-runner cooldown store: a successful run must not end a rest and a
 * multi-day reset is not capped at the 24-hour cooldown ceiling. A fresh
 * spawn on a resting account is refused with the shared "waiting on a limit"
 * error so the job parks without spending an attempt or quota-retry budget.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { apiKeySpendRestUntilMs, isApiKeyClaudeRunner } from "./api_key_spend.ts";
import { resolveCodexResumeThreadId } from "./codex_home.ts";
import { logDiagnostic } from "./diagnostics.ts";
import type { EngineRunOptions } from "./engine.ts";
import { isModelRunLimitWaitError, ModelRunLimitWaitError } from "./model_run_limit.ts";
import { readCodexSessionQuota } from "./quota_samples.ts";
import { type QuotaRunnerLike, quotaChainWaitError, quotaRunnerKey } from "./quota_wait_chain.ts";
import {
  ingestQuotaReadings,
  type QuotaAccount,
  type QuotaRuntime,
  quotaAccountStatus,
  quotaRecoveryLimitNames,
  refreshQuotaRuntime,
  resolveQuotaRuntime,
  restingLimitForStatus,
  runnerIsRestingInRuntime,
  runnerQuotaAccount,
} from "./subscription_quota.ts";

export type { QuotaRunnerLike } from "./quota_wait_chain.ts";

type QuotaDecisionRuntime = Pick<
  QuotaRuntime,
  "store" | "limits" | "refresh" | "log" | "apiKeySpend" | "getQuotaRecoveryRevision"
>;

/** Capture the recovery revision before a rest decision reads fresh quota state. */
async function captureQuotaRecoveryRevision(runtime: QuotaDecisionRuntime): Promise<string | undefined> {
  if (!runtime.getQuotaRecoveryRevision) return undefined;
  try {
    return await runtime.getQuotaRecoveryRevision();
  } catch (err) {
    runtime.log?.(`quota recovery revision lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

function logSkippedResting(runner: QuotaRunnerLike, log?: (message: string) => void): void {
  if (!log) return;
  logDiagnostic(log, "runner_skipped_quota_rest", {
    runner: runner.name ?? null,
    account: runnerQuotaAccount(runner) ?? null,
  });
}

/** Filter resting runners for a fresh spawn while preserving continuation on the current runner. */
async function filterRestingForSpawn<T extends QuotaRunnerLike>(input: {
  runtime: QuotaDecisionRuntime;
  runners: readonly T[];
  index: number;
  opts: EngineRunOptions;
  nowMs: number;
  log?: (message: string) => void;
}): Promise<{
  runners: T[];
  index: number;
  removed: number;
  continuationKept: boolean;
  removedResting: T[];
  removedRestingAfter: T[];
  currentRemoved: boolean;
}> {
  const hopFromIncomplete = input.opts.hopFromIncomplete === true;
  const kept: T[] = [];
  const removedResting: T[] = [];
  const removedRestingAfter: T[] = [];
  let beforeCount = 0;
  let removed = 0;
  let continuationKept = false;
  let currentRemoved = false;
  for (let i = 0; i < input.runners.length; i++) {
    const runner = input.runners[i]!;
    // A hopFromIncomplete call never spawns the runner at `index`; it is the
    // hop source the edge block names, and the state after it just ran may be
    // exactly what made that account resting. Keep it and filter forward only.
    if (i === input.index && hopFromIncomplete) {
      kept.push(runner);
      continue;
    }
    if (runnerResting(runner, input.runtime, input.nowMs)) {
      // At the monthly cap even a resume in the same job skips the API-key runner.
      const apiKeyRest =
        isApiKeyClaudeRunner(runner) && apiKeySpendRestUntilMs(input.runtime, input.nowMs) !== undefined;
      const continuation =
        !apiKeyRest &&
        i === input.index &&
        input.opts.continueSession === true &&
        (await isRealContinuationForSpawn(runner, input.opts));
      if (!continuation) {
        removed++;
        removedResting.push(runner);
        if (i > input.index) removedRestingAfter.push(runner);
        if (i === input.index) currentRemoved = true;
        logSkippedResting(runner, input.log);
        continue;
      }
      continuationKept = true;
    }
    if (i < input.index) beforeCount++;
    kept.push(runner);
  }
  return {
    runners: kept,
    index: Math.min(beforeCount, kept.length),
    removed,
    continuationKept,
    removedResting,
    removedRestingAfter,
    currentRemoved,
  };
}

export async function prepareQuotaRunnersForSpawn<T extends QuotaRunnerLike>(input: {
  runtime: QuotaDecisionRuntime;
  runners: readonly T[];
  index: number;
  opts: EngineRunOptions;
  nowMs: number;
  cooledUntil: (runner: QuotaRunnerLike) => number | undefined;
  /** Whole active chain allowed by the repository, including runners skipped at selection. */
  activeRunners?: readonly QuotaRunnerLike[];
  /** Runners already tried by this job; bare availability does not count as a recovery. */
  triedRunners?: ReadonlySet<unknown>;
  log?: (message: string) => void;
}): Promise<{
  runners: T[];
  index: number;
  wait?: ModelRunLimitWaitError;
  /** A hopFromIncomplete wait to throw only after the hop passes the lease check. */
  hopWait?: ModelRunLimitWaitError;
  /** The runner at the requested index was skipped, so the shifted runner is a fresh spawn. */
  replacedCurrent?: boolean;
}> {
  const quotaRecoveryRevision = await captureQuotaRecoveryRevision(input.runtime);
  await refreshQuotaRuntime(input.runtime);
  const filtered = await filterRestingForSpawn(input);
  if (filtered.removed <= 0 || filtered.continuationKept) return { runners: filtered.runners, index: filtered.index };
  const replaced = filtered.currentRemoved ? { replacedCurrent: true as const } : {};
  const hopFromIncomplete = input.opts.hopFromIncomplete === true;
  const activeRunners = input.activeRunners?.length ? input.activeRunners : input.runners;
  const tried = new Set<unknown>(input.triedRunners ?? []);
  if (hopFromIncomplete) {
    const source = input.runners[input.index];
    if (source) tried.add(quotaRunnerKey(source));
  }
  // For a fresh or continued spawn the runner at `index` and the hop targets
  // after it can still spawn; entries before it were already tried. The
  // incomplete-hop path keeps the whole ordered list because its wait is
  // deferred until the hop lease is checked. Entries skipped at selection
  // only make the job due next poll.
  const attempt = new Set<unknown>();
  const attemptStart = hopFromIncomplete ? 0 : input.index;
  for (let i = attemptStart; i < input.runners.length; i++) {
    const runner = input.runners[i];
    if (runner) attempt.add(quotaRunnerKey(runner));
  }
  if (!hopFromIncomplete) {
    for (let i = 0; i < input.index && i < input.runners.length; i++) {
      const runner = input.runners[i];
      if (runner) tried.add(quotaRunnerKey(runner));
    }
  }
  const wait = quotaChainWaitError({
    runtime: input.runtime,
    runners: activeRunners,
    attempt,
    tried,
    nowMs: input.nowMs,
    cooledUntil: input.cooledUntil,
    quotaRecoveryRevision,
  });
  if (wait) return { runners: filtered.runners, index: filtered.index, wait, ...replaced };
  // Secondary waits below also count the whole active chain. Nothing in the
  // current attempt can spawn there: the removed hop targets rest, and kept
  // runners before the index are behind us (the hop source is in `tried`).
  const secondaryTried = new Set<unknown>(tried);
  for (const runner of filtered.runners.slice(0, filtered.index)) secondaryTried.add(quotaRunnerKey(runner));
  const noSpawnAttempt = new Set<unknown>();
  if (filtered.index >= filtered.runners.length) {
    // The current runner was filtered out and no later runner remains: park
    // until a rested target returns instead of dereferencing past the end.
    const removedWait = quotaChainWaitError({
      runtime: input.runtime,
      runners: activeRunners,
      attempt: noSpawnAttempt,
      tried: secondaryTried,
      nowMs: input.nowMs,
      cooledUntil: input.cooledUntil,
      quotaRecoveryRevision,
    });
    if (removedWait) return { runners: filtered.runners, index: filtered.index, wait: removedWait, ...replaced };
  }
  const hopRefusal = input.opts.continueSession === true || input.opts.abortSignal?.aborted === true;
  const noKeptRunnerAfter = filtered.index >= filtered.runners.length - 1;
  if (hopFromIncomplete && !hopRefusal && noKeptRunnerAfter && filtered.removedRestingAfter.length > 0) {
    // The incomplete hop's next allowed runner(s) rest: park on the shared
    // limit marker instead of declining into a terminal skip. Defer the throw
    // so the caller's existing lease refusal still returns hopDeclined.
    const hopWait = quotaChainWaitError({
      runtime: input.runtime,
      runners: activeRunners,
      attempt: noSpawnAttempt,
      tried: secondaryTried,
      nowMs: input.nowMs,
      cooledUntil: input.cooledUntil,
      quotaRecoveryRevision,
    });
    if (hopWait) return { runners: filtered.runners, index: filtered.index, hopWait, ...replaced };
  }
  return { runners: filtered.runners, index: filtered.index, ...replaced };
}

/** Remove resting targets after the current attempt; returned list keeps `index` stable. */
async function removeRestingAfter<T extends QuotaRunnerLike>(input: {
  runtime: QuotaDecisionRuntime;
  runners: readonly T[];
  index: number;
  nowMs: number;
  log?: (message: string) => void;
}): Promise<{ runners: T[]; removed: number }> {
  const kept: T[] = [];
  let removed = 0;
  for (let i = 0; i < input.runners.length; i++) {
    const runner = input.runners[i]!;
    if (i > input.index && runnerResting(runner, input.runtime, input.nowMs)) {
      removed++;
      logSkippedResting(runner, input.log);
      continue;
    }
    kept.push(runner);
  }
  return { runners: kept, removed };
}

export async function pruneRestingWithWait<T extends QuotaRunnerLike>(input: {
  runtime: QuotaDecisionRuntime;
  runners: readonly T[];
  originalRunners: readonly T[];
  index: number;
  nowMs: number;
  cooledUntil: (runner: QuotaRunnerLike) => number | undefined;
  /** Whole active chain allowed by the repository, including runners skipped at selection. */
  activeRunners?: readonly QuotaRunnerLike[];
  /** Runners already tried by this job; bare availability does not count as a recovery. */
  triedRunners?: ReadonlySet<unknown>;
  log?: (message: string) => void;
}): Promise<{ runners: T[]; wait?: ModelRunLimitWaitError }> {
  const quotaRecoveryRevision = await captureQuotaRecoveryRevision(input.runtime);
  await refreshQuotaRuntime(input.runtime);
  const pruned = await removeRestingAfter(input);
  const activeRunners = input.activeRunners?.length ? input.activeRunners : input.originalRunners;
  const tried = new Set<unknown>(input.triedRunners ?? []);
  // Runners before the failed one were already tried and cannot spawn again in
  // this attempt, so their bare availability must not suppress the whole-chain
  // wait. The failed runner itself stays in `attempt`: a non-blocking failure
  // (plain crash) keeps its own error instead of turning into a quota park.
  const attempt = new Set<unknown>();
  for (let i = input.index; i < input.runners.length; i++) {
    const runner = input.runners[i];
    if (runner) attempt.add(quotaRunnerKey(runner));
  }
  for (let i = 0; i <= input.index && i < input.runners.length; i++) {
    const runner = input.runners[i];
    if (runner) tried.add(quotaRunnerKey(runner));
  }
  const wait = quotaChainWaitError({
    runtime: input.runtime,
    runners: activeRunners,
    attempt,
    tried,
    nowMs: input.nowMs,
    cooledUntil: input.cooledUntil,
    quotaRecoveryRevision,
  });
  return { runners: pruned.runners, ...(wait ? { wait } : {}) };
}

/** True for the wait error a subscription quota rest or API-key spend cap refused a spawn with. */
export function isQuotaRestWaitError(err: unknown): err is ModelRunLimitWaitError {
  return isModelRunLimitWaitError(err) && quotaRecoveryLimitNames().includes(err.limitName);
}

/** Translate a local filtered position back to the cached effective chain array. */
export function chainAnchorIndex<T>(
  effective: readonly T[],
  runners: readonly T[],
  index: number,
  previous: number
): number {
  const current = runners[index];
  if (!current) return previous;
  const at = effective.indexOf(current);
  return at >= 0 ? at : previous;
}

function quotaWaitErrorForAccount(
  account: QuotaAccount,
  runtime: Pick<QuotaRuntime, "store" | "limits">,
  nowMs: number,
  quotaRecoveryRevision?: string
): ModelRunLimitWaitError | undefined {
  const status = quotaAccountStatus(runtime.store, account, runtime.limits, nowMs);
  if (!status.resting) return undefined;
  const limitInfo = restingLimitForStatus(status);
  if (!limitInfo) return undefined;
  return new ModelRunLimitWaitError({
    limitName: limitInfo.limitName,
    limit: limitInfo.limit,
    dueAtMs: Math.max(status.restUntilMs ?? nowMs + 1, nowMs + 1),
    ...(quotaRecoveryRevision !== undefined ? { quotaRecoveryRevision } : {}),
  });
}

function runnerResting(
  runner: QuotaRunnerLike,
  runtime: Pick<QuotaRuntime, "store" | "limits" | "apiKeySpend">,
  nowMs: number
): boolean {
  return runnerIsRestingInRuntime(runtime, runner, nowMs);
}

/** Real continuation of the same session, as opposed to a fresh fallback spawn. */
async function isRealContinuationForSpawn(runner: QuotaRunnerLike, opts: EngineRunOptions): Promise<boolean> {
  if (opts.continueSession !== true) return false;
  if (runner.type !== "codex") return true;
  let requested: string | undefined;
  try {
    requested = (await readFile(join(opts.workdir, ".jumi-tmp", "codex-thread-id"), "utf8")).trim() || undefined;
  } catch {
    requested = undefined;
  }
  if (!requested) return false;
  const isReview = opts.trace?.kind === "review";
  const hasWorkerMcp = !!opts.workerMcp && !isReview;
  const kind = isReview ? "review" : hasWorkerMcp ? "worker" : undefined;
  return Boolean(await resolveCodexResumeThreadId(opts.workdir, kind, requested));
}

/** Refuse a fresh spawn on a resting subscription account; a real continuation is allowed. */
export async function assertQuotaAllowsSpawn(runtime: QuotaRuntime, opts: EngineRunOptions): Promise<void> {
  const profile = { type: opts.type, auth: opts.auth };
  const account = runnerQuotaAccount(profile);
  if (!account) return;
  if (await isRealContinuationForSpawn(profile, opts)) return;
  const quotaRecoveryRevision = await captureQuotaRecoveryRevision(runtime);
  await refreshQuotaRuntime(runtime);
  const wait = quotaWaitErrorForAccount(account, runtime, runtime.now(), quotaRecoveryRevision);
  if (wait) throw wait;
}

export async function recordCodexQuotaForSpawn(input: {
  runtime?: QuotaRuntime;
  opts: Pick<EngineRunOptions, "auth">;
  home: string;
  threadId?: string;
  startedAtMs: number;
  log: (message: string) => void;
}): Promise<void> {
  if (input.opts.auth === "api-key") return;
  const runtime = input.runtime ?? resolveQuotaRuntime();
  const lookup = await readCodexSessionQuota({
    home: input.home,
    ...(input.threadId ? { threadId: input.threadId } : {}),
    sinceMs: input.startedAtMs,
    nowMs: runtime.now(),
  });
  if (lookup.readings.length > 0) await ingestQuotaReadings(runtime, lookup.readings);
  if (lookup.ignored) {
    input.log(`codex subscription quota sample ignored (${lookup.reason ?? "unreadable"}); continuing`);
  }
}

export function logClaudeQuotaSampleOnce(
  log: (message: string) => void,
  input: { runner: string; ignored: boolean; seen: boolean }
): void {
  if (!input.ignored && input.seen) return;
  const reason = input.ignored ? "malformed or expired" : "missing";
  log(`claude subscription quota sample ignored for ${input.runner} (${reason}); continuing`);
}
