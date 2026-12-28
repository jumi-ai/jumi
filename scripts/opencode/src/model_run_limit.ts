/**
 * Rolling 24-hour cap on model runner starts (jumi#1554).
 *
 * The cap counts model runs, not jobs: a job that finishes without a model
 * (a skip, a clean merge, a strict refresh without conflicts) never reaches
 * this module. One legacy spawn (including a hop, a retry or a recovery
 * round) or one Pi route attempt records one run before it starts, so a pod
 * that dies mid-run still leaves its run counted. A repair turn inside the
 * same Pi session is part of the same route attempt and is not a new run.
 *
 * The first model run of a lease checks the rolling window and records the
 * run in one atomic store call. Later runs in the same lease record without
 * rechecking, so the total can pass the limit by whatever running jobs still
 * need. A refused first run goes back to the queue with a `limit-wait:`
 * marker; the next lease resumes the marker carried before the wait with its
 * elapsed retry budgets paused by the wait duration.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { type Engine, EngineFailedError, type EngineResult, type EngineRunOptions } from "./engine.ts";
import type { JobKind } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

export const MAX_MODEL_RUNS_PER_24H_ENV = "MAX_MODEL_RUNS_PER_24H";
export const MODEL_RUN_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The shared wait kind and the name of this limit, used by markers and the board. */
const LIMIT_WAIT_KIND = "waiting on a limit";
export const LIMIT_WAIT_PREFIX = "limit-wait:";
const MODEL_RUN_LIMIT_NAME = MAX_MODEL_RUNS_PER_24H_ENV;

function parseModelRunLimitEnv(env: Record<string, string | undefined> = process.env): number | undefined {
  const raw = env[MAX_MODEL_RUNS_PER_24H_ENV];
  if (raw === undefined || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) {
    throw new Error(`Invalid positive integer for ${MAX_MODEL_RUNS_PER_24H_ENV}: ${raw}`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid positive integer for ${MAX_MODEL_RUNS_PER_24H_ENV}: ${raw}`);
  }
  return value;
}

export function resolveModelRunLimit(
  config: { maxModelRunsPer24h?: number | null },
  env: Record<string, string | undefined> = process.env
): number | null {
  const configured = config.maxModelRunsPer24h;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return Math.trunc(configured);
  }
  try {
    return parseModelRunLimitEnv(env) ?? null;
  } catch {
    return null;
  }
}

export class ModelRunLimitWaitError extends Error {
  readonly limitName: string;
  readonly limit: number;
  readonly dueAtMs: number;

  constructor(input: { limitName?: string; limit: number; dueAtMs: number }) {
    super(`${LIMIT_WAIT_KIND} (${input.limitName ?? MODEL_RUN_LIMIT_NAME})`);
    this.name = "ModelRunLimitWaitError";
    this.limitName = input.limitName ?? MODEL_RUN_LIMIT_NAME;
    this.limit = input.limit;
    this.dueAtMs = input.dueAtMs;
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
  now?: Date;
}

export interface ModelRunAdmissionResult {
  admitted: boolean;
  limit?: number;
  windowCount?: number;
  dueAtMs?: number;
}

export interface ModelRunRecordInput {
  jobId: number | null;
  jobKey: string;
  kind: JobKind;
  now?: Date;
}

/** Store surface the model-run cap relies on. Both stores implement the same contract. */
export interface ModelRunCapacityStore {
  admitModelRun(input: ModelRunAdmissionInput): Promise<ModelRunAdmissionResult>;
  recordModelRun(input: ModelRunRecordInput): Promise<void>;
  parkModelRunWait(id: number, leasedBy: string, marker: string, dueAt: Date, now?: Date): Promise<boolean>;
  countModelRunsInWindow(now?: Date): Promise<number>;
  countModelRunWaiters(limitName?: string): Promise<number>;
}

export interface ModelRunRow {
  id: number;
  jobId: number | null;
  jobKey: string;
  kind: JobKind;
  startedAt: number;
}

export interface ModelRunLeaseBinding {
  jobId: number | null;
  jobKey: string;
  kind: JobKind;
  store: ModelRunCapacityStore;
}

interface ModelRunRecorderState {
  limit: number | null;
  now: () => number;
  lease?: ModelRunLeaseBinding & { admitted: boolean };
}

const recorderStorage = new AsyncLocalStorage<ModelRunRecorderState>();

/**
 * Run one lease-owning tick with its own model-run recorder. Async-local
 * state keeps two ticks racing in one process isolated on their own lease
 * and limit decision.
 */
export function runWithModelRunRecorder<T>(opts: { limit?: number | null; now?: () => number }, fn: () => T): T {
  return recorderStorage.run({ limit: opts.limit ?? null, now: opts.now ?? Date.now }, fn);
}

export function bindActiveModelRunLease(binding: ModelRunLeaseBinding): void {
  const state = recorderStorage.getStore();
  if (state) state.lease = { ...binding, admitted: false };
}

/**
 * Account for one model runner start right before it begins. The first call
 * of a lease atomically checks and records; later calls of the same lease
 * only record. With a limit configured a failed record blocks the run (the
 * caller's existing infra retry handles it); with no limit set it never
 * blocks a run.
 */
export async function beforeModelRun(): Promise<void> {
  const state = recorderStorage.getStore();
  const lease = state?.lease;
  if (!state || !lease) return;
  // Without a limit the record only timestamps the run; skip the injected
  // seam clock so existing flows keep their exact clock-call budget.
  const nowMs = state.limit != null ? state.now() : Date.now();
  if (!lease.admitted) {
    try {
      const result = await lease.store.admitModelRun({
        jobId: lease.jobId,
        jobKey: lease.jobKey,
        kind: lease.kind,
        limit: state.limit,
        now: new Date(nowMs),
      });
      if (!result.admitted) {
        throw new ModelRunLimitWaitError({
          limit: state.limit ?? result.limit ?? 0,
          dueAtMs: result.dueAtMs ?? nowMs,
        });
      }
      lease.admitted = true;
    } catch (err) {
      if (isModelRunLimitWaitError(err)) throw err;
      if (state.limit != null) throw new ModelRunLimitRecordError(errorMessage(err));
      lease.admitted = true;
    }
    return;
  }
  try {
    await lease.store.recordModelRun({
      jobId: lease.jobId,
      jobKey: lease.jobKey,
      kind: lease.kind,
      now: new Date(nowMs),
    });
  } catch (err) {
    if (state.limit != null) throw new ModelRunLimitRecordError(errorMessage(err));
  }
}

/** Wrap a legacy base engine so every actual spawn passes the model-run gate. */
export function withModelRunAdmission(engine: Engine): Engine {
  return async (opts: EngineRunOptions): Promise<EngineResult> => {
    if (!opts.abortSignal?.aborted) await beforeModelRun();
    return engine(opts);
  };
}

function toBase64Url(text: string): string {
  try {
    return Buffer.from(text, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  } catch {
    return "";
  }
}

function fromBase64Url(value: string): string | undefined {
  try {
    let b64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4;
    if (pad === 2) b64 += "==";
    else if (pad === 3) b64 += "=";
    const decoded = Buffer.from(b64, "base64").toString("utf8");
    return decoded.trim() !== "" ? decoded : undefined;
  } catch {
    return undefined;
  }
}

export interface LimitWaitMarker {
  limitName: string;
  dueAtMs: number;
  parkedAtMs: number;
  carriedError?: string;
}

export function isLimitWaitMarker(error: string | null | undefined): boolean {
  return typeof error === "string" && error.startsWith(LIMIT_WAIT_PREFIX);
}

export function encodeLimitWaitMarker(input: {
  limitName?: string;
  dueAtMs: number;
  parkedAtMs: number;
  carriedError?: string | null;
}): string {
  const limitName = encodeURIComponent(input.limitName ?? MODEL_RUN_LIMIT_NAME);
  const carried = input.carriedError ? toBase64Url(input.carriedError) : "-";
  return `${LIMIT_WAIT_PREFIX}${limitName}:${Math.trunc(input.dueAtMs)}:${Math.trunc(input.parkedAtMs)}:${carried || "-"}`;
}

export function parseLimitWaitMarker(error: string | null | undefined): LimitWaitMarker | undefined {
  if (!isLimitWaitMarker(error) || !error) return undefined;
  const parts = error.slice(LIMIT_WAIT_PREFIX.length).split(":");
  if (parts.length < 4) return undefined;
  const [limitRaw, dueRaw, parkedRaw, carriedRaw] = parts as [string, string, string, string];
  let limitName: string;
  try {
    limitName = decodeURIComponent(limitRaw).trim();
  } catch {
    return undefined;
  }
  const dueAtMs = Number(dueRaw);
  const parkedAtMs = Number(parkedRaw);
  if (!limitName || !Number.isFinite(dueAtMs) || !Number.isFinite(parkedAtMs)) return undefined;
  const carriedError = carriedRaw && carriedRaw !== "-" ? fromBase64Url(carriedRaw) : undefined;
  return { limitName, dueAtMs, parkedAtMs, ...(carriedError ? { carriedError } : {}) };
}

export function describeLimitWait(marker: string | null | undefined): string {
  const parsed = parseLimitWaitMarker(marker);
  return parsed ? `${LIMIT_WAIT_KIND} (${parsed.limitName})` : LIMIT_WAIT_KIND;
}

function shiftBodyField(marker: string, prefix: string, index: number, deltaMs: number): string {
  const body = marker.slice(prefix.length);
  const parts = body.split(":");
  if (parts.length <= index) return marker;
  const value = Number(parts[index]);
  if (!Number.isFinite(value) || value <= 0) return marker;
  parts[index] = String(Math.trunc(value + deltaMs));
  return `${prefix}${parts.join(":")}`;
}

const SHIFTED_MARKER_PREFIXES: ReadonlyArray<readonly [string, number]> = [
  ["quota-wait:", 1],
  ["github-rate-limit-wait:", 1],
  ["infra-retry:", 1],
  ["ci-lookup-retry:", 1],
  ["conflict-lookup-retry:", 1],
  ["strict-refresh-retry:", 1],
  ["pi-conflict-base-moved:", 1],
  ["pi-fresh-pr-lookup:", 1],
  ["ci-wait-pending:", 0],
  ["ci-wait-absent:", 0],
  ["strict-refresh-wait:", 0],
] as const;

/**
 * Pause elapsed-time retry budgets for a carried marker by shifting its
 * timestamp fields forward by the time spent waiting on a limit. Count-based
 * budgets stay untouched.
 */
export function shiftElapsedTimestamps(marker: string, deltaMs: number): string {
  if (!marker || deltaMs <= 0) return marker;
  for (const [prefix, index] of SHIFTED_MARKER_PREFIXES) {
    if (marker.startsWith(prefix)) return shiftBodyField(marker, prefix, index, deltaMs);
  }
  if (marker.startsWith("conflict-wait:")) {
    const shifted = shiftBodyField(marker, "conflict-wait:", 0, deltaMs);
    const prefixLen = "conflict-wait:".length;
    const parts = shifted.slice(prefixLen).split(":");
    if (parts.length >= 3) {
      const nextProbeAt = Number(parts[2]);
      if (Number.isFinite(nextProbeAt) && nextProbeAt > 0) {
        parts[2] = String(Math.trunc(nextProbeAt + deltaMs));
        return `conflict-wait:${parts.join(":")}`;
      }
    }
    return shifted;
  }
  if (marker.startsWith("visibility-wait:")) return shiftBodyField(marker, "visibility-wait:", 2, deltaMs);
  if (marker.startsWith("pi-final-retry:")) {
    const prefix = "pi-final-retry:";
    const parts = marker.slice(prefix.length).split(":");
    // phase:count:firstFailAt:dueAt:latestAt:status:cause
    for (const index of [2, 3, 4]) {
      const value = Number(parts[index]);
      if (Number.isFinite(value) && value > 0) parts[index] = String(Math.trunc(value + deltaMs));
    }
    return `${prefix}${parts.join(":")}`;
  }
  if (marker.startsWith("credit-defer:")) {
    const prefix = "credit-defer:";
    const parts = marker.slice(prefix.length).split(":");
    if (parts.length === 3) {
      const inner = fromBase64Url(parts[2] ?? "");
      if (inner) parts[2] = toBase64Url(shiftElapsedTimestamps(inner, deltaMs)) || "-";
      return `${prefix}${parts.join(":")}`;
    }
    return marker;
  }
  if (marker.startsWith("credit-handoff-retry:")) {
    const prefix = "credit-handoff-retry:";
    const parts = marker.slice(prefix.length).split(":");
    if (parts.length === 2) {
      const inner = fromBase64Url(parts[1] ?? "");
      if (inner) parts[1] = toBase64Url(shiftElapsedTimestamps(inner, deltaMs)) || "-";
      return `${prefix}${parts.join(":")}`;
    }
    return marker;
  }
  return marker;
}

/**
 * Restore the marker a lease carried before a limit wait, shifting its
 * elapsed-time budgets by the wait duration. Null means the row had no
 * previous marker.
 */
export function resumeLimitWaitError(error: string | null | undefined, resumeAtMs: number): string | null | undefined {
  if (typeof error !== "string" || !isLimitWaitMarker(error)) return error;
  const parsed = parseLimitWaitMarker(error);
  if (!parsed?.carriedError) return null;
  const waitMs = Math.max(0, resumeAtMs - parsed.parkedAtMs);
  return shiftElapsedTimestamps(parsed.carriedError, waitMs);
}

/** Router `/metrics` lines for the rolling model-run window and its waiters. */
export async function renderModelRunMetrics(
  store: Pick<ModelRunCapacityStore, "countModelRunsInWindow" | "countModelRunWaiters">,
  now = new Date(),
  opts?: { limit?: number | null }
): Promise<string> {
  let limit: number;
  if (opts?.limit !== undefined) {
    limit = opts.limit != null && opts.limit > 0 ? Math.trunc(opts.limit) : 0;
  } else {
    try {
      limit = parseModelRunLimitEnv(process.env) ?? 0;
    } catch {
      limit = 0;
    }
  }
  let runs = 0;
  let waiting = 0;
  try {
    runs = await store.countModelRunsInWindow(now);
  } catch {
    runs = 0;
  }
  try {
    waiting = await store.countModelRunWaiters(MODEL_RUN_LIMIT_NAME);
  } catch {
    waiting = 0;
  }
  return [
    "# HELP jumi_model_runs_window Model runner starts in the current rolling 24-hour window (ledger)",
    "# TYPE jumi_model_runs_window gauge",
    `jumi_model_runs_window ${runs}`,
    "# HELP jumi_model_runs_limit Configured rolling 24-hour model run limit (0 when unset)",
    "# TYPE jumi_model_runs_limit gauge",
    `jumi_model_runs_limit ${limit}`,
    "# HELP jumi_model_runs_limit_waiting Jobs waiting on the model run limit",
    "# TYPE jumi_model_runs_limit_waiting gauge",
    `jumi_model_runs_limit_waiting ${waiting}`,
    "",
  ].join("\n");
}
