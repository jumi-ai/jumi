/**
 * Fresh-issue work admission integration for worker ticks (jumi#1542).
 *
 * The explicit admission runs after the existing dependency, existing-PR and
 * unfinished-publication checks and before the first model run; the recorder
 * also calls the bound `ensure` lazily so stub/engine paths never skip it.
 */

import {
  effectiveIssueWorkLimits,
  type IssueWorkLimits,
  IssueWorkReadError,
  readCompleteOpenPulls,
  resolveIssueWorkDeploymentLimits,
  summarizeOpenPulls,
} from "./issue_work_limit.ts";
import type { IssueWorkAdmissionResult } from "./issue_work_store.ts";
import { resolveModelRunLimit } from "./model_run_limit.ts";
import { activeIssueWorkState, bindActiveIssueWork } from "./model_run_recorder.ts";
import { ModelRunLimitWaitError as ModelRunLimitWaitErrorClass } from "./model_run_types.ts";
import type { IssueApi } from "./ports.ts";
import { conventionsFromLoad, type RepoSettingsLoad } from "./repo_settings.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

type IssueWorkClockMs = number | (() => number);

function resolveIssueWorkClockMs(value: IssueWorkClockMs): number {
  return typeof value === "function" ? value() : value;
}

function lazyIssueWorkDate(nowMs: IssueWorkClockMs): () => Date {
  return () => new Date(resolveIssueWorkClockMs(nowMs));
}

interface IssueWorkAdmissionContext {
  store: ReviewJobStore;
  api: Pick<IssueApi, "listOpenPulls"> & { listPulls?: unknown };
  owner: string;
  repo: string;
  issueNumber: number | null;
  jobId: number | null;
  jobKey: string;
  botUsername: string;
  branchPrefix?: string;
  limits: IssueWorkLimits;
  modelRunLimit: number | null;
  nowMs: () => number;
}

function wrapReadError(err: unknown): IssueWorkReadError {
  if (err instanceof IssueWorkReadError) return err;
  return new IssueWorkReadError(errorMessage(err), err);
}

async function readOpenPullSummary(ctx: IssueWorkAdmissionContext) {
  let pulls: unknown[];
  try {
    pulls = await readCompleteOpenPulls(ctx.api, ctx.owner, ctx.repo);
  } catch (err) {
    throw wrapReadError(err);
  }
  try {
    return summarizeOpenPulls(pulls, {
      botUsername: ctx.botUsername,
      issueNumber: ctx.issueNumber,
      ...(ctx.branchPrefix !== undefined ? { branchPrefix: ctx.branchPrefix } : {}),
    });
  } catch (err) {
    throw wrapReadError(err);
  }
}

async function admitForContext(
  ctx: IssueWorkAdmissionContext
): Promise<{ countsAsNewIssue: boolean; existingWork?: boolean }> {
  if (ctx.limits.maxOpenPrs == null && ctx.limits.maxNewIssuesPerDay == null) return { countsAsNewIssue: true };
  const admit = ctx.store.admitIssueWork;
  if (typeof admit !== "function") return { countsAsNewIssue: true };
  const result: IssueWorkAdmissionResult = await admit.call(ctx.store, {
    jobId: ctx.jobId,
    jobKey: ctx.jobKey,
    owner: ctx.owner,
    repo: ctx.repo,
    issueNumber: ctx.issueNumber,
    limits: ctx.limits,
    modelRunLimit: ctx.modelRunLimit,
    now: new Date(ctx.nowMs()),
    readOpenPulls: () => readOpenPullSummary(ctx),
  });
  if (result.status === "wait") {
    throw new ModelRunLimitWaitErrorClass({
      limitName: result.limitName,
      limit: result.limit,
      dueAtMs: result.dueAtMs,
      ...(result.wakeToken !== undefined ? { issueWorkWakeToken: result.wakeToken } : {}),
    });
  }
  if (result.status === "existing-work") return { countsAsNewIssue: false, existingWork: true };
  return { countsAsNewIssue: result.countsAsNewIssue, existingWork: false };
}

/** Bind the fresh-issue admission context for one leased worker tick (implement rows only). */
export function bindIssueWorkAdmissionForWorker(
  store: ReviewJobStore,
  api: Pick<IssueApi, "listOpenPulls"> & { listPulls?: unknown },
  row: Pick<ReviewJobRecord, "id" | "jobKey" | "owner" | "repo" | "issueNumber" | "kind">,
  config: {
    botUsername: string;
    maxOpenPrsPerRepo?: number | null;
    maxNewIssuesPerDay?: number | null;
    maxModelRunsPer24h?: number | null;
  },
  settingsLoad: RepoSettingsLoad,
  nowMs: () => number
): void {
  if (row.kind !== "implement") return;
  const branchPrefix = conventionsFromLoad(settingsLoad).branchPrefix;
  const limits = effectiveIssueWorkLimits(resolveIssueWorkDeploymentLimits(config), settingsLoad);
  const ctx: IssueWorkAdmissionContext = {
    store,
    api,
    owner: row.owner,
    repo: row.repo,
    issueNumber: row.issueNumber,
    jobId: row.id,
    jobKey: row.jobKey,
    botUsername: config.botUsername,
    ...(branchPrefix !== undefined ? { branchPrefix } : {}),
    limits,
    modelRunLimit: resolveModelRunLimit(config, {}),
    nowMs,
  };
  bindActiveIssueWork({
    owner: row.owner,
    repo: row.repo,
    issueNumber: row.issueNumber,
    useInjectedClock: limits.maxOpenPrs != null || limits.maxNewIssuesPerDay != null,
    ensure: async () => admitForContext(ctx),
    markPrOpened: () =>
      store.markIssueWorkPrOpened
        ? store.markIssueWorkPrOpened({ jobId: row.id, jobKey: row.jobKey })
        : Promise.resolve(false),
  });
}

/**
 * Explicit admission for implement/Pi after their existing dependency, PR and
 * publication checks. Idempotent for the current lease; no-op without a bound
 * context (direct unit calls, local queue without a ledger).
 */
export async function ensureIssueWorkAdmission(): Promise<void> {
  const state = activeIssueWorkState();
  if (!state || state.checked) return;
  const outcome = await state.ensure();
  state.checked = true;
  state.countsAsNewIssue = outcome.countsAsNewIssue;
  state.existingWork = outcome.existingWork === true;
}

export async function markIssueWorkPrOpenedForActiveLease(logger?: (message: string) => void): Promise<void> {
  const state = activeIssueWorkState();
  if (!state?.markPrOpened) return;
  try {
    await state.markPrOpened();
  } catch (err) {
    logger?.(`issue work place release failed: ${errorMessage(err)}`);
  }
}

export function disableIssueWorkAdmissionForExistingWork(): void {
  const state = activeIssueWorkState();
  if (!state) return;
  state.checked = true;
  state.countsAsNewIssue = false;
  state.existingWork = true;
}

/** Release a fresh place when another limit blocks a job's first model start (never a later run's place). */
export async function releaseIssueWorkOnLimitWait(opts: {
  store: Pick<ReviewJobStore, "releaseIssueWorkPlaceIfNoModelStart">;
  row: Pick<ReviewJobRecord, "id" | "jobKey" | "kind">;
  nowMs: IssueWorkClockMs;
  logger?: (message: string) => void;
}): Promise<void> {
  if (opts.row.kind !== "implement") return;
  try {
    await opts.store.releaseIssueWorkPlaceIfNoModelStart?.({
      jobId: opts.row.id,
      jobKey: opts.row.jobKey,
      now: lazyIssueWorkDate(opts.nowMs),
    });
  } catch (err) {
    opts.logger?.(`issue work place release failed ${opts.row.jobKey}: ${errorMessage(err)}`);
  }
}

/** Terminal worker settlement: give up a held place and wake waiting issues when the job ends without a PR. */
export async function settleIssueWorkTerminal(opts: {
  store: Pick<ReviewJobStore, "get" | "releaseIssueWorkPlace">;
  row: Pick<ReviewJobRecord, "id" | "jobKey" | "kind">;
  nowMs: IssueWorkClockMs;
  logger?: (message: string) => void;
}): Promise<void> {
  if (opts.row.kind !== "implement") return;
  let current: ReviewJobRecord | undefined;
  try {
    current = await opts.store.get(opts.row.id);
  } catch {
    return;
  }
  if (!current || current.state === "queued" || current.state === "leased") return;
  try {
    await opts.store.releaseIssueWorkPlace?.({
      jobId: opts.row.id,
      jobKey: opts.row.jobKey,
      now: lazyIssueWorkDate(opts.nowMs),
    });
  } catch (err) {
    opts.logger?.(`issue work place release failed ${opts.row.jobKey}: ${errorMessage(err)}`);
  }
}

const deploymentSyncCache = new WeakMap<object, string>();

/** Wake held issues when a restart changes the deployment limit values. */
export async function syncIssueWorkDeploymentForTick(
  store: Pick<ReviewJobStore, "syncIssueWorkDeploymentLimits">,
  config: { maxOpenPrsPerRepo?: number | null; maxNewIssuesPerDay?: number | null },
  nowMs: () => number,
  logger?: (message: string) => void
): Promise<void> {
  const limits = resolveIssueWorkDeploymentLimits(config);
  const key = `${limits.maxOpenPrsPerRepo ?? ""}:${limits.maxNewIssuesPerDay ?? ""}`;
  if (deploymentSyncCache.get(store) === key) return;
  try {
    await store.syncIssueWorkDeploymentLimits?.(
      {
        maxOpenPrsPerRepo: limits.maxOpenPrsPerRepo ?? null,
        maxNewIssuesPerDay: limits.maxNewIssuesPerDay ?? null,
      },
      () => new Date(nowMs())
    );
    deploymentSyncCache.set(store, key);
  } catch (err) {
    logger?.(`issue work deployment limit sync failed: ${errorMessage(err)}`);
  }
}

/** Legacy implement read-failure helper: existing listOpenPulls failure text. */
export function issueWorkReadErrorDetail(err: unknown): { error: unknown; message: string } {
  if (err instanceof IssueWorkReadError) {
    return { error: err.causeError ?? err, message: err.message };
  }
  return { error: err, message: errorMessage(err) };
}
