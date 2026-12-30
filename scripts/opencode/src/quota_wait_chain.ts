/**
 * Whole-chain quota wait decision for legacy engine spawns (jumi#1605).
 *
 * A blocked fresh start or fallback waits for the earliest return across the
 * whole active chain allowed by the repository, including runners skipped at
 * selection. Each runner's return is its latest blocking window: a
 * subscription rest, the UTC month boundary for a capped API-key runner, or
 * its current cooldown for the role. Cooldown-only chains keep the existing
 * behavior; a runner skipped from the current attempt that is already usable
 * makes the job due for the next poll instead of parking on a later blocker.
 */

import { apiKeySpendRestUntilMs, isApiKeyClaudeRunner, MAX_API_KEY_USD_PER_MONTH_ENV } from "./api_key_spend.ts";
import { ModelRunLimitWaitError } from "./model_run_limit.ts";
import {
  type QuotaRuntime,
  quotaAccountStatus,
  quotaLimitNames,
  restingLimitForStatus,
  runnerQuotaAccount,
} from "./subscription_quota.ts";

export interface QuotaRunnerLike {
  name?: string;
  type?: string;
  auth?: string;
}

interface RestCandidate {
  until: number;
  limitName: string;
  limit: number;
}

function restCandidate(
  runner: QuotaRunnerLike,
  runtime: Pick<QuotaRuntime, "store" | "limits" | "apiKeySpend">,
  nowMs: number
): RestCandidate | undefined {
  const account = runnerQuotaAccount(runner);
  if (account) {
    const status = quotaAccountStatus(runtime.store, account, runtime.limits, nowMs);
    if (!status.resting || status.restUntilMs === undefined) return undefined;
    const limitInfo = restingLimitForStatus(status) ?? { limitName: quotaLimitNames()[0]!, limit: 100 };
    return { until: status.restUntilMs, ...limitInfo };
  }
  if (isApiKeyClaudeRunner(runner)) {
    const until = apiKeySpendRestUntilMs(runtime, nowMs);
    if (until === undefined) return undefined;
    return { until, limitName: MAX_API_KEY_USD_PER_MONTH_ENV, limit: runtime.apiKeySpend?.capUsd ?? 0 };
  }
  return undefined;
}

export interface QuotaChainWaitInput<T extends QuotaRunnerLike = QuotaRunnerLike> {
  runtime: Pick<QuotaRuntime, "store" | "limits" | "apiKeySpend">;
  /** Whole active chain allowed by the repository. */
  runners: readonly T[];
  nowMs: number;
  cooledUntil: (runner: QuotaRunnerLike) => number | undefined;
  /** Runners in the current attempt order; a usable one means no wait. */
  attempt?: ReadonlySet<unknown>;
  /** Runners already tried by this job; real blockers count, bare availability does not. */
  tried?: ReadonlySet<unknown>;
  quotaRecoveryRevision?: string;
}

interface QuotaRunnerBlock {
  rest?: RestCandidate;
  /** Latest instant all blocking windows end, so the runner is usable again. */
  until?: number;
}

export function quotaRunnerKey(runner: QuotaRunnerLike): unknown {
  return runner.name ?? runner;
}

function quotaRunnerBlock(
  runner: QuotaRunnerLike,
  runtime: Pick<QuotaRuntime, "store" | "limits" | "apiKeySpend">,
  nowMs: number,
  cooledUntil: (runner: QuotaRunnerLike) => number | undefined
): QuotaRunnerBlock {
  const rest = restCandidate(runner, runtime, nowMs);
  const activeRest = rest && rest.until > nowMs ? rest : undefined;
  const cooled = cooledUntil(runner);
  const activeCool = typeof cooled === "number" && Number.isFinite(cooled) && cooled > nowMs ? cooled : undefined;
  if (!activeRest && activeCool === undefined) return {};
  return {
    ...(activeRest ? { rest: activeRest } : {}),
    until: Math.max(activeRest?.until ?? nowMs, activeCool ?? nowMs),
  };
}

/**
 * The wait error when every runner the job may use is unavailable and at
 * least one is quota-resting (subscription window or monthly API-key cap).
 * Cooldown-only chains keep the existing behavior. Each runner returns when
 * its latest blocking window (rest and/or cooldown) ends; the deadline is the
 * earliest such return across the whole active chain. A skipped runner that
 * is already usable makes the job due for the next poll instead of parking it
 * on a later deadline.
 */
export function quotaChainWaitError<T extends QuotaRunnerLike>(
  input: QuotaChainWaitInput<T>
): ModelRunLimitWaitError | undefined {
  const { runtime, nowMs } = input;
  const attempt = input.attempt;
  const tried = input.tried;
  let earliest: number | undefined;
  let resting: RestCandidate | undefined;
  let skippedReady = false;
  for (const runner of input.runners) {
    const key = quotaRunnerKey(runner);
    const block = quotaRunnerBlock(runner, runtime, nowMs, input.cooledUntil);
    if (block.until === undefined) {
      if (attempt === undefined || attempt.has(key)) return undefined;
      if (tried?.has(key)) continue;
      skippedReady = true;
      continue;
    }
    if (block.rest && (!resting || block.rest.until < resting.until)) resting = block.rest;
    if (earliest === undefined || block.until < earliest) earliest = block.until;
  }
  if (!resting) return undefined;
  const dueAtMs = skippedReady ? nowMs + 1 : earliest === undefined ? undefined : Math.max(earliest, nowMs + 1);
  if (dueAtMs === undefined) return undefined;
  return new ModelRunLimitWaitError({
    limitName: resting.limitName,
    limit: resting.limit,
    dueAtMs,
    ...(input.quotaRecoveryRevision !== undefined ? { quotaRecoveryRevision: input.quotaRecoveryRevision } : {}),
  });
}
