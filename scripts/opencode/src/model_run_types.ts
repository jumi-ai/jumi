/**
 * Shared model-run limit types, errors, and constants (jumi#1554/#1541).
 */

import { EngineFailedError } from "./engine.ts";
import type { JobKind } from "./review_jobs.ts";

export const MAX_MODEL_RUNS_PER_24H_ENV = "MAX_MODEL_RUNS_PER_24H";
export const MODEL_RUN_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The shared wait kind and the name of this limit, used by markers and the board. */
export const LIMIT_WAIT_KIND = "waiting on a limit";
export const LIMIT_WAIT_PREFIX = "limit-wait:";
export const MODEL_RUN_LIMIT_NAME = MAX_MODEL_RUNS_PER_24H_ENV;

export class ModelRunLimitWaitError extends Error {
  readonly limitName: string;
  /** Cap value when the limit has one; omitted for event/deadline limits such as a provider reset. */
  readonly limit?: number;
  readonly dueAtMs: number;
  /** Wake revision token for a repository issue-work wait, checked when parking. */
  readonly issueWorkWakeToken?: string;
  /** Quota recovery revision captured before the rest decision, checked when parking. */
  readonly quotaRecoveryRevision?: string;

  constructor(input: {
    limitName?: string;
    limit?: number;
    dueAtMs: number;
    issueWorkWakeToken?: string;
    quotaRecoveryRevision?: string;
  }) {
    super(`${LIMIT_WAIT_KIND} (${input.limitName ?? MODEL_RUN_LIMIT_NAME})`);
    this.name = "ModelRunLimitWaitError";
    this.limitName = input.limitName ?? MODEL_RUN_LIMIT_NAME;
    if (input.limit !== undefined) this.limit = input.limit;
    this.dueAtMs = input.dueAtMs;
    if (input.issueWorkWakeToken !== undefined) this.issueWorkWakeToken = input.issueWorkWakeToken;
    if (input.quotaRecoveryRevision !== undefined) this.quotaRecoveryRevision = input.quotaRecoveryRevision;
  }
}

export function isModelRunLimitWaitError(err: unknown): err is ModelRunLimitWaitError {
  return err instanceof ModelRunLimitWaitError || (err as { name?: unknown } | null)?.name === "ModelRunLimitWaitError";
}

export class ModelRunLimitRecordError extends EngineFailedError {
  constructor(detail: string) {
    super(`model run record failed: ${detail}`, true);
    this.name = "ModelRunLimitRecordError";
  }
}

export function isModelRunLimitRecordError(err: unknown): err is ModelRunLimitRecordError {
  return (
    err instanceof ModelRunLimitRecordError || (err as { name?: unknown } | null)?.name === "ModelRunLimitRecordError"
  );
}

export function isModelRunLimitError(err: unknown): boolean {
  return isModelRunLimitWaitError(err) || isModelRunLimitRecordError(err);
}

export interface ModelRunAdmissionInput {
  jobId: number | null;
  jobKey: string;
  kind: JobKind;
  limit: number | null;
  /** True for a legacy Claude API-key run whose assumed cost counts toward the monthly USD cap. */
  apiKey?: boolean;
  /** Monthly USD cap for API-key runs; null/undefined means no cap. */
  usdCap?: number | null;
  /** Fresh-issue admission metadata for the first implementation run (jumi#1542). */
  issueWork?: { owner: string; repo: string; issueNumber: number | null; countsAsNewIssue?: boolean };
  now?: Date;
}

export interface ModelRunAdmissionResult {
  admitted: boolean;
  limit?: number;
  limitName?: string;
  windowCount?: number;
  dueAtMs?: number;
  runId?: number;
  assumedUsd?: number;
  monthSpendUsd?: number;
}

export interface ModelRunRecordInput {
  jobId: number | null;
  jobKey: string;
  kind: JobKind;
  now?: Date;
  /** Fresh-issue metadata carried on later runs of the same implement job (never a new start). */
  issueWork?: { owner: string; repo: string; issueNumber: number | null };
}

export interface ModelRunCostInput {
  runId: number;
  /** Total session spend reported by this run's result event (zero means a crash/missing report). */
  totalCostUsd?: number | null;
  /** Claude session id, used to link resumed runs of the same session. */
  sessionId?: string | null;
  now?: Date;
}

export interface ModelRunReleaseInput {
  runId: number;
  /** Claude session id carried by a confirmed zero-cost refusal, kept when the row has none. */
  sessionId?: string | null;
  now?: Date;
}

export interface ModelRunCostResult {
  monthStartMs: number;
  nextMonthStartMs: number;
  monthSpendUsd: number;
  /** True when a positive reported total replaced costs on this report. */
  recorded?: boolean;
  chargedUsd?: number;
  /** Month spend before this record/release applied, in the same month bounds. */
  priorMonthSpendUsd?: number;
}

export interface ApiKeyMonthSpend {
  monthStartMs: number;
  nextMonthStartMs: number;
  spentUsd: number;
}

/** Store surface the model-run cap relies on. Both stores implement the same contract. */
export interface ModelRunCapacityStore {
  admitModelRun(input: ModelRunAdmissionInput): Promise<ModelRunAdmissionResult>;
  recordModelRun(input: ModelRunRecordInput): Promise<void>;
  recordModelRunCost(input: ModelRunCostInput): Promise<ModelRunCostResult>;
  /** Remove the assumed cost of a run whose child process never started or whose zero-cost credit refusal was confirmed. */
  releaseModelRun(input: ModelRunReleaseInput): Promise<ModelRunCostResult>;
  getApiKeyMonthlySpend(now?: Date): Promise<ApiKeyMonthSpend>;
  parkModelRunWait(
    id: number,
    leasedBy: string,
    marker: string,
    dueAt: Date,
    now?: Date,
    opts?: {
      issueWorkWakeToken?: string;
      quotaRecoveryRevision?: string;
      stamp?: { harnessMode?: unknown; piAttempt?: unknown };
    }
  ): Promise<boolean>;
  countModelRunsInWindow(now?: Date): Promise<number>;
  countModelRunWaiters(limitName?: string): Promise<number>;
  wakeQuotaRestWaiters?(limitNames: readonly string[], now?: Date): Promise<number>;
  /** Current quota recovery revision, captured before a rest decision and rechecked at park time. */
  getQuotaRecoveryRevision?(): Promise<string>;
}

export interface ModelRunRow {
  id: number;
  jobId: number | null;
  jobKey: string;
  kind: JobKind;
  startedAt: number;
  owner?: string | null;
  repo?: string | null;
  issueNumber?: number | null;
  newIssueStart?: boolean;
  apiKey?: boolean;
  costUsd?: number | null;
  costReported?: boolean;
  sessionId?: string | null;
  reportedTotalUsd?: number | null;
}

export interface ModelRunLeaseBinding {
  jobId: number | null;
  jobKey: string;
  kind: JobKind;
  store: ModelRunCapacityStore;
}
