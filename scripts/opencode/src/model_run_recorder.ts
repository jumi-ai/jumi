/**
 * Per-lease model-run recorder: rolling run-count admission, API-key monthly
 * spend admission and post-run cost reporting (jumi#1554/#1541).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import {
  type ApiKeySpendSnapshot,
  buildApiKeySpendSnapshot,
  isApiKeyClaudeRunner,
  MAX_API_KEY_USD_PER_MONTH_ENV,
} from "./api_key_spend.ts";
import type { Engine, EngineResult, EngineRunOptions } from "./engine.ts";
import {
  isModelRunLimitWaitError,
  type ModelRunCostResult,
  type ModelRunLeaseBinding,
  ModelRunLimitRecordError,
  ModelRunLimitWaitError,
} from "./model_run_types.ts";
import { quotaRecoveryLimitNames, resolveQuotaRuntime } from "./subscription_quota.ts";
import { errorMessage } from "./util/error.ts";

export interface ActiveIssueWorkState {
  owner: string;
  repo: string;
  issueNumber: number | null;
  /** Whether admission/records need the injected seam clock (a limit is active). */
  useInjectedClock: boolean;
  ensure: () => Promise<{ countsAsNewIssue: boolean; existingWork?: boolean }>;
  markPrOpened?: () => Promise<boolean>;
  checked: boolean;
  countsAsNewIssue: boolean;
  existingWork: boolean;
}

interface ModelRunRecorderState {
  limit: number | null;
  usdCap: number | null;
  now: () => number;
  log?: (message: string) => void;
  lease?: ModelRunLeaseBinding & { admitted: boolean };
  issueWork?: ActiveIssueWorkState;
  onModelAdmitted?: () => void | Promise<void>;
  admittedNotified?: boolean;
}

/** Register a once-per-recorder callback run after the first model admission succeeds (wait resume). */
export function setActiveModelAdmittedCallback(callback: () => void | Promise<void>): void {
  const state = recorderStorage.getStore();
  if (state) state.onModelAdmitted = callback;
}

export function bindActiveIssueWork(
  context: Omit<ActiveIssueWorkState, "checked" | "countsAsNewIssue" | "existingWork">
): void {
  const state = recorderStorage.getStore();
  if (state) state.issueWork = { ...context, checked: false, countsAsNewIssue: true, existingWork: false };
}

export function activeIssueWorkState(): ActiveIssueWorkState | undefined {
  return recorderStorage.getStore()?.issueWork;
}

const recorderStorage = new AsyncLocalStorage<ModelRunRecorderState>();

/**
 * Run one lease-owning tick with its own model-run recorder. Async-local
 * state keeps two ticks racing in one process isolated on their own lease
 * and limit decision.
 */
export function runWithModelRunRecorder<T>(
  opts: { limit?: number | null; usdCap?: number | null; now?: () => number; log?: (message: string) => void },
  fn: () => T
): T {
  return recorderStorage.run(
    {
      limit: opts.limit ?? null,
      usdCap: opts.usdCap ?? null,
      now: opts.now ?? Date.now,
      ...(opts.log ? { log: opts.log } : {}),
    },
    fn
  );
}

export function bindActiveModelRunLease(binding: ModelRunLeaseBinding): void {
  const state = recorderStorage.getStore();
  if (state) state.lease = { ...binding, admitted: false };
}

interface ModelRunAttempt {
  readonly runId: number | null;
  readonly apiKey: boolean;
  /** Record the spawn's reported cost/session after the child finishes. Best-effort for the run itself. */
  finish(result: Pick<EngineResult, "costUsd" | "sessionId">): Promise<ModelRunCostResult | undefined>;
  /** Remove the assumed cost when no child process ever started or a zero-cost credit refusal was confirmed. */
  release(sessionId?: string): Promise<ModelRunCostResult | undefined>;
}

/**
 * Account for one model runner start right before it begins. The first call
 * of a lease atomically checks and records; later calls of the same lease
 * only record. API-key runs also check the monthly USD cap on every spawn
 * (including later runs and resumes in the same lease) and insert their
 * assumed cost before the child starts.
 */
async function beginModelRun(input?: {
  apiKey?: boolean;
  runtime?: { apiKeySpend?: ApiKeySpendSnapshot };
}): Promise<ModelRunAttempt | undefined> {
  const state = recorderStorage.getStore();
  const lease = state?.lease;
  if (!state || !lease) return undefined;
  const apiKey = input?.apiKey === true;
  const runtime = input?.runtime;
  const issueWork = state.issueWork;
  if (issueWork && !issueWork.checked && !lease.admitted) {
    const outcome = await issueWork.ensure();
    issueWork.checked = true;
    issueWork.countsAsNewIssue = outcome.countsAsNewIssue;
    issueWork.existingWork = outcome.existingWork === true;
  }
  // Without a limit or API-key accounting the record only timestamps the run;
  // skip the injected seam clock so existing flows keep their clock budget.
  const issueWorkLimited = issueWork?.useInjectedClock === true;
  const needsClock = state.limit != null || apiKey || issueWorkLimited;
  const nowMs = needsClock ? state.now() : Date.now();
  const now = new Date(nowMs);
  let runId: number | null = null;
  if (!lease.admitted || apiKey) {
    try {
      // Capture the recovery revision before admission decides: a recovery
      // landing after this read but before park advances it and parks due.
      let quotaRecoveryRevision: string | undefined;
      if (apiKey && typeof lease.store.getQuotaRecoveryRevision === "function") {
        try {
          quotaRecoveryRevision = await lease.store.getQuotaRecoveryRevision();
        } catch (revErr) {
          state.log?.(`api-key quota recovery revision lookup failed: ${errorMessage(revErr)}`);
        }
      }
      const result = await lease.store.admitModelRun({
        jobId: lease.jobId,
        jobKey: lease.jobKey,
        kind: lease.kind,
        limit: lease.admitted ? null : state.limit,
        ...(apiKey ? { apiKey: true, usdCap: state.usdCap } : {}),
        ...(issueWork
          ? {
              issueWork: {
                owner: issueWork.owner,
                repo: issueWork.repo,
                issueNumber: issueWork.issueNumber,
                countsAsNewIssue: issueWork.existingWork ? false : issueWork.countsAsNewIssue,
              },
            }
          : {}),
        now,
      });
      if (!result.admitted) {
        if (apiKey && runtime && result.limitName === MAX_API_KEY_USD_PER_MONTH_ENV) {
          const capUsd = result.limit ?? state.usdCap ?? null;
          runtime.apiKeySpend = buildApiKeySpendSnapshot({
            nowMs,
            spentUsd: Math.max(result.monthSpendUsd ?? 0, capUsd ?? 0),
            capUsd,
          });
        }
        throw new ModelRunLimitWaitError({
          ...(result.limitName ? { limitName: result.limitName } : {}),
          limit: result.limit ?? state.limit ?? 0,
          dueAtMs: result.dueAtMs ?? nowMs,
          ...(apiKey && result.limitName === MAX_API_KEY_USD_PER_MONTH_ENV && quotaRecoveryRevision !== undefined
            ? { quotaRecoveryRevision }
            : {}),
        });
      }
      if (!lease.admitted) lease.admitted = true;
      runId = result.runId ?? null;
    } catch (err) {
      if (isModelRunLimitWaitError(err)) throw err;
      if (state.limit != null || (apiKey && state.usdCap != null) || issueWorkLimited) {
        throw new ModelRunLimitRecordError(errorMessage(err));
      }
      lease.admitted = true;
      runId = null;
    }
  } else {
    try {
      await lease.store.recordModelRun({
        jobId: lease.jobId,
        jobKey: lease.jobKey,
        kind: lease.kind,
        now,
        ...(issueWork
          ? { issueWork: { owner: issueWork.owner, repo: issueWork.repo, issueNumber: issueWork.issueNumber } }
          : {}),
      });
    } catch (err) {
      if (state.limit != null || issueWorkLimited) throw new ModelRunLimitRecordError(errorMessage(err));
    }
  }
  if (!state.admittedNotified) {
    state.admittedNotified = true;
    if (state.onModelAdmitted) {
      try {
        await state.onModelAdmitted();
      } catch (err) {
        state.log?.(`model admitted callback failed: ${errorMessage(err)}`);
      }
    }
  }
  const settle = async (
    call: (now: Date, id: number) => Promise<ModelRunCostResult>,
    failureLabel: string
  ): Promise<ModelRunCostResult | undefined> => {
    if (!apiKey || runId == null) return undefined;
    const id = runId;
    const active = recorderStorage.getStore() ?? state;
    const finishNow = new Date(active.now());
    try {
      const cost = await call(finishNow, id);
      if (runtime) {
        runtime.apiKeySpend = buildApiKeySpendSnapshot({
          nowMs: finishNow.getTime(),
          spentUsd: cost.monthSpendUsd,
          capUsd: state.usdCap,
        });
      }
      // A recovery is spend crossing down through the cap (jumi#1602): a later
      // cost that stays under the cap does not wake again. Ledgers that do not
      // report prior spend keep the previous wake-on-under-cap behavior.
      const crossedBelowCap =
        state.usdCap != null &&
        cost.monthSpendUsd < state.usdCap &&
        (cost.priorMonthSpendUsd === undefined || cost.priorMonthSpendUsd >= state.usdCap);
      if (crossedBelowCap) {
        try {
          await lease.store.wakeQuotaRestWaiters?.(quotaRecoveryLimitNames(), finishNow);
        } catch (wakeErr) {
          active.log?.(`api-key spend waiter wake failed: ${errorMessage(wakeErr)}`);
        }
      }
      return cost;
    } catch (err) {
      active.log?.(`${failureLabel} for model run ${id}: ${errorMessage(err)}`);
      return undefined;
    }
  };
  return {
    runId,
    apiKey,
    finish: (result) =>
      settle(
        (now, id) =>
          lease.store.recordModelRunCost({
            runId: id,
            ...(typeof result.costUsd === "number" ? { totalCostUsd: result.costUsd } : {}),
            ...(typeof result.sessionId === "string" && result.sessionId ? { sessionId: result.sessionId } : {}),
            now,
          }),
        "reported cost record failed"
      ),
    release: (sessionId) =>
      settle(
        (now, id) =>
          lease.store.releaseModelRun({
            runId: id,
            ...(sessionId ? { sessionId } : {}),
            now,
          }),
        "assumed cost release failed"
      ),
  };
}

/** Back-compat wrapper for callers (Pi attempts) that only need the admission gate. */
export async function beforeModelRun(): Promise<void> {
  await beginModelRun();
}

/** Wrap a legacy base engine so every actual spawn passes the model-run gate. */
export function withModelRunAdmission(engine: Engine): Engine {
  return async (opts: EngineRunOptions): Promise<EngineResult> => {
    const runtime = opts.quotaRuntime ?? resolveQuotaRuntime();
    const apiKey = isApiKeyClaudeRunner({ type: opts.type, auth: opts.auth });
    let attempt: ModelRunAttempt | undefined;
    if (!opts.abortSignal?.aborted) {
      if (opts.type === "claude" || opts.type === "codex") {
        const { assertQuotaAllowsSpawn } = await import("./quota_rest.ts");
        await assertQuotaAllowsSpawn(runtime, opts);
      }
      attempt = await beginModelRun({ apiKey, runtime });
    }
    if (opts.onModelAdmitted && !opts.abortSignal?.aborted) {
      try {
        await opts.onModelAdmitted();
      } catch (err) {
        opts.logger?.(`model admitted callback failed: ${errorMessage(err)}`);
      }
    }
    if (!attempt) return engine(opts);
    let childStarted = false;
    const reported: Pick<EngineResult, "costUsd" | "sessionId"> = {};
    const observedOpts: EngineRunOptions = attempt.apiKey
      ? {
          ...opts,
          modelRunObserver: {
            childStarted: () => {
              childStarted = true;
            },
            childReported: (fields) => {
              if (typeof fields.costUsd === "number") reported.costUsd = fields.costUsd;
              if (typeof fields.sessionId === "string" && fields.sessionId) reported.sessionId = fields.sessionId;
            },
          },
        }
      : opts;
    let result: EngineResult;
    try {
      result = await engine(observedOpts);
    } catch (err) {
      if (childStarted) await attempt.finish(reported);
      else await attempt.release();
      throw err;
    }
    const resultCostUsd = typeof result.costUsd === "number" ? result.costUsd : undefined;
    const reportedCostUsd = typeof reported.costUsd === "number" ? reported.costUsd : undefined;
    // Positive cost takes precedence over a confirmed zero refusal (jumi#1541/#1621).
    const costUsd =
      resultCostUsd !== undefined && resultCostUsd > 0
        ? resultCostUsd
        : reportedCostUsd !== undefined && reportedCostUsd > 0
          ? reportedCostUsd
          : resultCostUsd !== undefined
            ? resultCostUsd
            : reportedCostUsd;
    const sessionId =
      typeof result.sessionId === "string" && result.sessionId
        ? result.sessionId
        : typeof reported.sessionId === "string" && reported.sessionId
          ? reported.sessionId
          : undefined;
    const fields = {
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
    };
    const positiveCost = costUsd !== undefined && costUsd > 0;
    if (
      result.zeroCostCreditRefusal === true &&
      !positiveCost &&
      (resultCostUsd === undefined || resultCostUsd === 0)
    ) {
      await attempt.release(sessionId);
    } else {
      await attempt.finish(fields);
    }
    return result;
  };
}
