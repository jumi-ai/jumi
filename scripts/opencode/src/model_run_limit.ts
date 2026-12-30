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

import { MAX_API_KEY_USD_PER_MONTH_ENV } from "./api_key_spend.ts";
import {
  LIMIT_WAIT_KIND,
  LIMIT_WAIT_PREFIX,
  MAX_MODEL_RUNS_PER_24H_ENV,
  MODEL_RUN_LIMIT_NAME,
  type ModelRunCapacityStore,
} from "./model_run_types.ts";
import { fromBase64Url, toBase64Url } from "./pi_credit_marker.ts";
import { parsePositiveIntValue } from "./util/env.ts";

export {
  beforeModelRun,
  bindActiveModelRunLease,
  runWithModelRunRecorder,
  setActiveModelAdmittedCallback,
  withModelRunAdmission,
} from "./model_run_recorder.ts";
export * from "./model_run_types.ts";
export { MAX_API_KEY_USD_PER_MONTH_ENV };

export function resolveModelRunLimit(
  config: { maxModelRunsPer24h?: number | null },
  env: Record<string, string | undefined> = process.env
): number | null {
  const configured = config.maxModelRunsPer24h;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return Math.trunc(configured);
  }
  try {
    const raw = env[MAX_MODEL_RUNS_PER_24H_ENV];
    return raw !== undefined && raw.trim() !== "" ? parsePositiveIntValue(MAX_MODEL_RUNS_PER_24H_ENV, raw) : null;
  } catch {
    return null;
  }
}

export interface LimitWaitMarker {
  limitName: string;
  dueAtMs: number;
  parkedAtMs: number;
  carriedError?: string;
  /** The recorded cap values at wait time (a zero repository cap omits a check time). */
  limit?: number;
}

export function isLimitWaitMarker(error: string | null | undefined): boolean {
  return typeof error === "string" && error.startsWith(LIMIT_WAIT_PREFIX);
}

export function encodeLimitWaitMarker(input: {
  limitName?: string;
  dueAtMs: number;
  parkedAtMs: number;
  carriedError?: string | null;
  limit?: number | null;
}): string {
  const limitName = encodeURIComponent(input.limitName ?? MODEL_RUN_LIMIT_NAME);
  const carried = input.carriedError ? toBase64Url(input.carriedError) : "-";
  const base = `${LIMIT_WAIT_PREFIX}${limitName}:${Math.trunc(input.dueAtMs)}:${Math.trunc(input.parkedAtMs)}:${carried || "-"}`;
  return typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit >= 0
    ? `${base}:${Math.trunc(input.limit)}`
    : base;
}

export function parseLimitWaitMarker(error: string | null | undefined): LimitWaitMarker | undefined {
  if (!isLimitWaitMarker(error) || !error) return undefined;
  const parts = error.slice(LIMIT_WAIT_PREFIX.length).split(":");
  if (parts.length < 4) return undefined;
  const [limitRaw, dueRaw, parkedRaw, carriedRaw, capRaw] = parts as [
    string,
    string,
    string,
    string,
    string | undefined,
  ];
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
  const cap = capRaw === undefined ? undefined : Number(capRaw);
  const limit = cap !== undefined && Number.isFinite(cap) && cap >= 0 ? Math.trunc(cap) : undefined;
  return {
    limitName,
    dueAtMs,
    parkedAtMs,
    ...(carriedError ? { carriedError } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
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
      const raw = process.env[MAX_MODEL_RUNS_PER_24H_ENV];
      limit = raw !== undefined && raw.trim() !== "" ? parsePositiveIntValue(MAX_MODEL_RUNS_PER_24H_ENV, raw) : 0;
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
