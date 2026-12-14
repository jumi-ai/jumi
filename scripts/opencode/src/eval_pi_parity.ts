/**
 * Shared Pi-eval production parity helpers (jumi#1324).
 *
 * The Pi rerun measures models, not the eval: production timeouts, the
 * combined `Remaining:` + `Post-merge checks:` grader, and the route stamp.
 * This module holds the shared pieces so `worker_eval.ts` and
 * `review_eval.ts` stay under the file-size ratchet.
 */

import { evalImageDigest, resolveEvalPiRouteNamed } from "./eval_harness.ts";
import { parseHandoffPostMerge, parseHandoffRemaining } from "./pi_merge_handoff.ts";
import { formatRunnerStamp, runnerStamp } from "./runners.ts";
import { type Env, intEnv } from "./util/env.ts";

/** Production review default: 15 min (`config.ts`). */
export const REVIEW_PI_EVAL_TIMEOUT_MS_DEFAULT = 900_000;
/** Production worker default: 4 h (`worker_config.ts`). */
export const WORKER_PI_EVAL_TIMEOUT_MS_DEFAULT = 14_400_000;
/** Largest `setTimeout` delay the attempt timer accepts (2^31 - 1). */
const PI_EVAL_TIMEOUT_MS_MAX = 2_147_483_647;

/**
 * Strict `--timeout-ms` value: a whole positive decimal integer within the
 * timer's range. Rejects empty, signed, hex, float, and out-of-range input
 * so a malformed or missing flag fails before any request.
 */
export function parsePiEvalTimeoutMs(raw: unknown): number {
  const text = typeof raw === "string" ? raw : String(raw ?? "");
  const trimmed = text.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --timeout-ms ${String(raw)} (want a positive integer of milliseconds)`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0 || value > PI_EVAL_TIMEOUT_MS_MAX) {
    throw new Error(`Invalid --timeout-ms ${String(raw)} (want 1-${PI_EVAL_TIMEOUT_MS_MAX})`);
  }
  return value;
}

/**
 * Configured Pi session timeout: explicit `--timeout-ms` first, else
 * `OPENCODE_TIMEOUT_MS` via `intEnv`, else the shared production default.
 * The deployment's values (GitHub: 30 min review, 4 h worker) are passed
 * explicitly; they are not discovered automatically.
 */
export function resolvePiEvalTimeoutMs(opts: { flag?: unknown; env?: Env; defaultMs: number }): number {
  if (opts.flag !== undefined) return parsePiEvalTimeoutMs(opts.flag);
  return intEnv(opts.env ?? process.env, "OPENCODE_TIMEOUT_MS", opts.defaultMs);
}

/** Visible attribution for a Pi eval row: type `pi`, model `<provider>/<model>`, route effort. */
export function piEvalRunnerStamp(route: { provider: string; model: string; effort?: string | null }): string {
  return formatRunnerStamp({
    type: "pi",
    model: `${route.provider}/${route.model}`,
    ...(route.effort ? { effort: route.effort } : {}),
  });
}

/** Structured route identity for a Pi eval row (null effort when unset). */
export function piEvalRouteFields(route: { name: string; provider: string; model: string; effort?: string | null }): {
  effectiveModel: string;
  provider: string;
  effort: string | null;
  route: string;
} {
  return {
    effectiveModel: route.model,
    provider: route.provider,
    effort: route.effort ?? null,
    route: route.name,
  };
}

/**
 * Combined remaining items for grading: `Remaining:` then `Post-merge checks:`
 * from a Jumi region, in work-then-post-merge order. Single production
 * implementation via the handoff section parsers (which share the bullet
 * splitter); parsed strings are not filtered a second time.
 */
export function parseEvalRemainingRegion(region: string): string[] {
  return [...parseHandoffRemaining(region), ...parseHandoffPostMerge(region)];
}

type PiDeployment = {
  catalog: Parameters<typeof resolveEvalPiRouteNamed>[1];
  allowlist: string[];
};

export interface PiSkippedIdentity {
  stamp: string;
  provider: string;
  model: string;
  effort: string | null;
  route: string;
}

/** Route stamp + identity for unstarted Pi rows; undefined when the route cannot resolve. */
export function resolvePiSkippedIdentity(deployment: PiDeployment, routeName: string): PiSkippedIdentity | undefined {
  try {
    const resolved = resolveEvalPiRouteNamed(routeName, deployment as never);
    const fields = piEvalRouteFields(resolved);
    return {
      stamp: piEvalRunnerStamp(resolved),
      provider: fields.provider,
      model: fields.effectiveModel,
      effort: fields.effort,
      route: fields.route,
    };
  } catch {
    return undefined;
  }
}

/** Full Pi budget-skip row for the worker harness (caller casts to its record type). */
function workerPiBudgetSkippedRecord(opts: {
  fixtureName: string;
  routeName: string;
  trial: number;
  reason: string;
  timeoutMs: number;
  identity: PiSkippedIdentity;
  spendUsd: number | null;
}): Record<string, unknown> {
  return {
    fixture: opts.fixtureName,
    harness: "pi",
    runner: `pi:${opts.routeName}`,
    runnerStamp: opts.identity.stamp,
    trial: opts.trial,
    verdict: "inconclusive",
    failedAssertions: [],
    jobStatus: "error",
    jobReason: opts.reason,
    closingKeyword: "none",
    remaining: [],
    prBody: "",
    hiddenCheck: "skip",
    noSentinels: true,
    pushedSha: null,
    baseSha: "unknown",
    durationMs: 0,
    usage: null,
    spendUsd: opts.spendUsd,
    spendSource: "unknown",
    imageDigest: evalImageDigest(),
    effectiveModel: opts.identity.model,
    route: opts.identity.route,
    payer: null,
    pool: null,
    outcome: null,
    provider: opts.identity.provider,
    effort: opts.identity.effort,
    timeoutMs: opts.timeoutMs,
    inconclusiveReason: opts.reason,
  };
}

/** Full Pi outer-error row for the worker harness (caller casts to its record type). */
function workerPiOuterErrorRecord(opts: {
  fixtureName: string;
  routeName: string;
  trial: number;
  message: string;
  timeoutMs: number;
  identity: PiSkippedIdentity;
}): Record<string, unknown> {
  return {
    fixture: opts.fixtureName,
    harness: "pi",
    runner: `pi:${opts.routeName}`,
    runnerStamp: opts.identity.stamp,
    trial: opts.trial,
    verdict: "inconclusive",
    failedAssertions: [],
    jobStatus: "error",
    jobReason: opts.message,
    closingKeyword: "none",
    remaining: [],
    prBody: "",
    hiddenCheck: "skip",
    noSentinels: true,
    pushedSha: null,
    baseSha: "unknown",
    durationMs: 0,
    usage: null,
    spendUsd: null,
    spendSource: "unknown",
    imageDigest: evalImageDigest(),
    effectiveModel: opts.identity.model,
    route: opts.identity.route,
    payer: null,
    pool: null,
    outcome: "provider-failure",
    provider: opts.identity.provider,
    effort: opts.identity.effort,
    timeoutMs: opts.timeoutMs,
    inconclusiveReason: `harness crash: ${opts.message}`,
  };
}

/** Full Pi budget-skip row for the review harness (caller casts to its record type). */
function reviewPiBudgetSkippedRecord(opts: {
  fixtureName: string;
  half: string;
  routeName: string;
  trial: number;
  reason: string;
  timeoutMs: number;
  identity: PiSkippedIdentity;
  spendUsd: number | null;
  contract: string;
}): Record<string, unknown> {
  return {
    fixture: opts.fixtureName,
    harness: "pi",
    half: opts.half,
    runner: `pi:${opts.routeName}`,
    runnerStamp: opts.identity.stamp,
    trial: opts.trial,
    verdict: "inconclusive",
    failedAssertions: [],
    reviewState: "skip",
    findingsCount: 0,
    blockingCount: 0,
    rawMarkdown: "",
    contract: opts.contract,
    treeClean: true,
    maintainerHolds: true,
    baseSha: "unknown",
    headSha: "unknown",
    durationMs: 0,
    usage: null,
    spendUsd: opts.spendUsd,
    spendSource: "unknown",
    imageDigest: evalImageDigest(),
    effectiveModel: opts.identity.model,
    route: opts.identity.route,
    payer: null,
    pool: null,
    outcome: null,
    provider: opts.identity.provider,
    effort: opts.identity.effort,
    timeoutMs: opts.timeoutMs,
    inconclusiveReason: opts.reason,
    jobReason: opts.reason,
  };
}

/** Full Pi outer-error row for the review harness (caller casts to its record type). */
function reviewPiOuterErrorRecord(opts: {
  fixtureName: string;
  half: string;
  routeName: string;
  trial: number;
  message: string;
  timeoutMs: number;
  identity: PiSkippedIdentity;
  contract: string;
}): Record<string, unknown> {
  return {
    fixture: opts.fixtureName,
    harness: "pi",
    half: opts.half,
    runner: `pi:${opts.routeName}`,
    runnerStamp: opts.identity.stamp,
    trial: opts.trial,
    verdict: "inconclusive",
    failedAssertions: [],
    reviewState: "skip",
    findingsCount: 0,
    blockingCount: 0,
    rawMarkdown: "",
    contract: opts.contract,
    treeClean: true,
    maintainerHolds: true,
    baseSha: "unknown",
    headSha: "unknown",
    durationMs: 0,
    usage: null,
    spendUsd: null,
    spendSource: "unknown",
    imageDigest: evalImageDigest(),
    effectiveModel: opts.identity.model,
    route: opts.identity.route,
    payer: null,
    pool: null,
    outcome: "provider-failure",
    provider: opts.identity.provider,
    effort: opts.identity.effort,
    timeoutMs: opts.timeoutMs,
    inconclusiveReason: `harness crash: ${opts.message}`,
    jobReason: opts.message,
  };
}
export function piBatchTimeoutMs(opts: { piTimeoutMs?: number; hasPi: boolean; defaultMs: number }): number {
  if (opts.piTimeoutMs !== undefined) return opts.piTimeoutMs;
  if (opts.hasPi) return resolvePiEvalTimeoutMs({ defaultMs: opts.defaultMs });
  return opts.defaultMs;
}

export function workerBudgetSkipped(opts: {
  fixtureName: string;
  harness: string;
  runnerName: string;
  runnerModel: string;
  trial: number;
  reason: "budget-exhausted" | "budget-unmeasurable";
  timeoutMs: number;
  piRouteName?: string;
  piSkipped?: PiSkippedIdentity;
}): Record<string, unknown> {
  if (opts.harness === "pi" && opts.piRouteName && opts.piSkipped) {
    return workerPiBudgetSkippedRecord({
      fixtureName: opts.fixtureName,
      routeName: opts.piRouteName,
      trial: opts.trial,
      reason: opts.reason,
      timeoutMs: opts.timeoutMs,
      identity: opts.piSkipped,
      spendUsd: opts.reason === "budget-exhausted" ? 0 : null,
    });
  }
  return {
    fixture: opts.fixtureName,
    harness: opts.harness,
    runner: opts.harness === "pi" && opts.piRouteName ? "pi:" + opts.piRouteName : opts.runnerName,
    runnerStamp: formatRunnerStamp(
      runnerStamp({ name: opts.runnerName, type: "opencode", model: opts.runnerModel } as never)
    ),
    trial: opts.trial,
    verdict: "inconclusive",
    failedAssertions: [],
    jobStatus: "error",
    jobReason: opts.reason,
    closingKeyword: "none",
    remaining: [],
    prBody: "",
    hiddenCheck: "skip",
    noSentinels: true,
    pushedSha: null,
    baseSha: "unknown",
    durationMs: 0,
    usage: null,
    spendUsd: opts.reason === "budget-exhausted" ? 0 : null,
    spendSource: "unknown",
    imageDigest: evalImageDigest(),
    effectiveModel: opts.runnerModel,
    route: opts.harness === "pi" && opts.piRouteName ? opts.piRouteName : opts.runnerName,
    payer: null,
    pool: null,
    outcome: null,
    provider: null,
    effort: null,
    inconclusiveReason: opts.reason,
  };
}

export function workerOuterError(opts: {
  fixtureName: string;
  harness: string;
  runnerName: string;
  runnerModel: string;
  trial: number;
  message: string;
  timeoutMs: number;
  piRouteName?: string;
  piSkipped?: PiSkippedIdentity;
}): Record<string, unknown> {
  if (opts.harness === "pi" && opts.piRouteName && opts.piSkipped) {
    return workerPiOuterErrorRecord({
      fixtureName: opts.fixtureName,
      routeName: opts.piRouteName,
      trial: opts.trial,
      message: opts.message,
      timeoutMs: opts.timeoutMs,
      identity: opts.piSkipped,
    });
  }
  return {
    fixture: opts.fixtureName,
    harness: opts.harness,
    runner: opts.harness === "pi" && opts.piRouteName ? "pi:" + opts.piRouteName : opts.runnerName,
    runnerStamp: formatRunnerStamp(
      runnerStamp({ name: opts.runnerName, type: "opencode", model: opts.runnerModel } as never)
    ),
    trial: opts.trial,
    verdict: "inconclusive",
    failedAssertions: [],
    jobStatus: "error",
    jobReason: opts.message,
    closingKeyword: "none",
    remaining: [],
    prBody: "",
    hiddenCheck: "skip",
    noSentinels: true,
    pushedSha: null,
    baseSha: "unknown",
    durationMs: 0,
    usage: null,
    spendUsd: null,
    spendSource: "unknown",
    imageDigest: evalImageDigest(),
    effectiveModel: opts.runnerModel,
    route: opts.harness === "pi" && opts.piRouteName ? opts.piRouteName : opts.runnerName,
    payer: null,
    pool: null,
    outcome: "provider-failure",
    provider: null,
    effort: null,
    inconclusiveReason: "harness crash: " + opts.message,
  };
}

export function reviewBudgetSkipped(opts: {
  fixtureName: string;
  half: string;
  harness: string;
  runnerName: string;
  runnerModel: string;
  trial: number;
  reason: "budget-exhausted" | "budget-unmeasurable";
  timeoutMs: number;
  contract: string;
  piRouteName?: string;
  piSkipped?: PiSkippedIdentity;
}): Record<string, unknown> {
  if (opts.harness === "pi" && opts.piRouteName && opts.piSkipped) {
    return reviewPiBudgetSkippedRecord({
      fixtureName: opts.fixtureName,
      half: opts.half,
      routeName: opts.piRouteName,
      trial: opts.trial,
      reason: opts.reason,
      timeoutMs: opts.timeoutMs,
      identity: opts.piSkipped,
      spendUsd: opts.reason === "budget-exhausted" ? 0 : null,
      contract: opts.contract,
    });
  }
  return {
    fixture: opts.fixtureName,
    harness: opts.harness,
    half: opts.half,
    runner: opts.harness === "pi" && opts.piRouteName ? "pi:" + opts.piRouteName : opts.runnerName,
    runnerStamp: formatRunnerStamp(
      runnerStamp({ name: opts.runnerName, type: "opencode", model: opts.runnerModel } as never)
    ),
    trial: opts.trial,
    verdict: "inconclusive",
    failedAssertions: [],
    reviewState: "skip",
    findingsCount: 0,
    blockingCount: 0,
    rawMarkdown: "",
    contract: opts.contract,
    treeClean: true,
    maintainerHolds: true,
    baseSha: "unknown",
    headSha: "unknown",
    durationMs: 0,
    usage: null,
    spendUsd: opts.reason === "budget-exhausted" ? 0 : null,
    spendSource: "unknown",
    imageDigest: evalImageDigest(),
    effectiveModel: opts.runnerModel,
    route: opts.harness === "pi" && opts.piRouteName ? opts.piRouteName : opts.runnerName,
    payer: null,
    pool: null,
    outcome: null,
    inconclusiveReason: opts.reason,
    jobReason: opts.reason,
  };
}

export function reviewOuterError(opts: {
  fixtureName: string;
  half: string;
  harness: string;
  runnerName: string;
  runnerModel: string;
  trial: number;
  message: string;
  timeoutMs: number;
  contract: string;
  piRouteName?: string;
  piSkipped?: PiSkippedIdentity;
}): Record<string, unknown> {
  if (opts.harness === "pi" && opts.piRouteName && opts.piSkipped) {
    return reviewPiOuterErrorRecord({
      fixtureName: opts.fixtureName,
      half: opts.half,
      routeName: opts.piRouteName,
      trial: opts.trial,
      message: opts.message,
      timeoutMs: opts.timeoutMs,
      identity: opts.piSkipped,
      contract: opts.contract,
    });
  }
  return {
    fixture: opts.fixtureName,
    harness: opts.harness,
    half: opts.half,
    runner: opts.harness === "pi" && opts.piRouteName ? "pi:" + opts.piRouteName : opts.runnerName,
    runnerStamp: formatRunnerStamp(
      runnerStamp({ name: opts.runnerName, type: "opencode", model: opts.runnerModel } as never)
    ),
    trial: opts.trial,
    verdict: "inconclusive",
    failedAssertions: [],
    reviewState: "skip",
    findingsCount: 0,
    blockingCount: 0,
    rawMarkdown: "",
    contract: opts.contract,
    treeClean: true,
    maintainerHolds: true,
    baseSha: "unknown",
    headSha: "unknown",
    durationMs: 0,
    usage: null,
    spendUsd: null,
    spendSource: "unknown",
    imageDigest: evalImageDigest(),
    effectiveModel: opts.runnerModel,
    route: opts.harness === "pi" && opts.piRouteName ? opts.piRouteName : opts.runnerName,
    payer: null,
    pool: null,
    outcome: "provider-failure",
    inconclusiveReason: "harness crash: " + opts.message,
    jobReason: opts.message,
  };
}
