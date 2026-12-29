/**
 * Runner state attached to the operator board response and page.
 *
 * Every factory exposes the same bounded snapshot the `runners` MCP tool
 * already reads: persisted engine/worker cooldowns (without credential
 * fingerprints), future runner quota resets, one GitHub rate-limit summary
 * from the bounded in-flight scan, and the router's GitHub App subscription
 * warnings. It also turns recorded queued-row wait markers into one sentence
 * without claiming a worker is available.
 *
 * Kept out of `board.ts` so the board file-size ratchet stays green.
 */

import {
  type ApiKeySpendView,
  buildApiKeySpendView,
  resolveApiKeyUsdCap,
  sanitizeApiKeySpendView,
} from "./api_key_spend.ts";
import { isCiLookupRetryMarker, isCiWaitMarker } from "./ci.ts";
import { GITHUB_REQUIRED_APP_EVENTS } from "./github_app_events.ts";
import {
  describeGithubRateLimitWait,
  githubRateLimitMarkerResetAtMs,
  isGithubRateLimitWaitMarker,
} from "./github_rate_limit.ts";
import { describeLimitWait, isLimitWaitMarker } from "./model_run_limit.ts";
import { describePiCreditDeferWait, isPiCreditWaitMarker } from "./pi_pool_hold.ts";
import { isQuotaWaitMarker } from "./quota.ts";
import { type BoardQuotaAccount, buildBoardQuotaAccounts, sanitizeBoardQuotaAccounts } from "./quota_runner_state.ts";
import { isConflictLookupRetryMarker, isConflictWaitMarker } from "./review_conflict.ts";
import type { ReviewJobStore } from "./review_jobs.ts";
import { isStrictRefreshWaitMarker } from "./strict_refresh.ts";
import { type QuotaPercentLimits, resolveQuotaLimits } from "./subscription_quota.ts";
import { isXaiModel } from "./xai_auth.ts";

/** Same bounded in-flight snapshot size the board MCP `runners` tool uses. */
const BOARD_RUNNER_INFLIGHT_LIMIT = 500;

type BoardRunnerCooldownReason = "quota" | "credit" | "auth" | "unknown";
type BoardRunnerCooldownSource = "parsed" | "default" | "credential" | "unknown";

interface BoardRunnerCooldown {
  role: "engine" | "worker";
  runner: string;
  reason: BoardRunnerCooldownReason;
  source: BoardRunnerCooldownSource;
  untilMs: number;
  until: string;
  remainingMs: number;
  attention: boolean;
}

interface BoardRunnerQuotaReset {
  runner: string;
  resetAtSeconds: number;
  resetAtMs: number;
  resetAt: string;
  remainingMs: number;
}

interface BoardGithubRateLimitSummary {
  count: number;
  /** Always a bounded snapshot, never presented as exhaustive. */
  bounded: true;
  exhaustive: false;
  snapshotLimit: number;
  snapshotRows: number;
  resetAtMs: number | null;
  resetAt: string | null;
  latestResetAtMs: number | null;
  latestResetAt: string | null;
  resetUnknown: boolean;
  unknownReset: boolean;
  unknownResetCount: number;
}

interface BoardGithubAppSubscriptionState {
  status: "clean" | "warning" | "unreadable" | "unknown";
  warnings: string[];
}

export interface BoardRunnerState {
  known: boolean;
  available?: boolean;
  status?: "known" | "unknown";
  reason?: string;
  cooldowns?: BoardRunnerCooldown[];
  quotaResets?: BoardRunnerQuotaReset[];
  quotaAccounts?: BoardQuotaAccount[];
  apiKeySpend?: ApiKeySpendView;
  githubRateLimitWaits?: BoardGithubRateLimitSummary;
  githubAppWarnings?: string[];
  githubAppSubscriptions?: BoardGithubAppSubscriptionState;
}

interface GithubRateLimitWaitRow {
  jobKey: string;
  kind: string;
  owner: string;
  repo: string;
  number: number;
  resetAtMs: number | null;
  resetAt: string | null;
}

interface GithubRateLimitSnapshot {
  waits: GithubRateLimitWaitRow[];
  snapshotRows: number;
  limit: number;
}

function normalizeReason(raw: unknown): BoardRunnerCooldownReason {
  return raw === "quota" || raw === "credit" || raw === "auth" ? raw : "unknown";
}

function normalizeSource(raw: unknown): BoardRunnerCooldownSource {
  return raw === "parsed" || raw === "default" || raw === "credential" ? raw : "unknown";
}

function safeRunnerName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, 200);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isoFromMs(ms: number | null): string | null {
  return ms != null && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function buildCooldown(
  role: "engine" | "worker",
  raw: { runner?: unknown; untilMs?: unknown; reason?: unknown; source?: unknown },
  nowMs: number
): BoardRunnerCooldown | undefined {
  const runner = safeRunnerName(raw.runner);
  const untilMs = typeof raw.untilMs === "number" ? raw.untilMs : Number(raw.untilMs);
  if (!runner || !Number.isFinite(untilMs) || untilMs <= nowMs) return undefined;
  const reason = normalizeReason(raw.reason);
  return {
    role,
    runner,
    reason,
    source: normalizeSource(raw.source),
    untilMs,
    until: new Date(untilMs).toISOString(),
    remainingMs: untilMs - nowMs,
    attention: reason === "credit" || reason === "auth",
  };
}

function buildQuotaReset(
  raw: { runner?: unknown; resetAtSeconds?: unknown; resetAtMs?: unknown },
  nowMs: number
): BoardRunnerQuotaReset | undefined {
  const runner = safeRunnerName(raw.runner);
  let resetAtMs: number | undefined;
  if (typeof raw.resetAtMs === "number" && Number.isFinite(raw.resetAtMs) && raw.resetAtMs > 0) {
    resetAtMs = Math.trunc(raw.resetAtMs);
  } else if (typeof raw.resetAtSeconds === "number" && Number.isFinite(raw.resetAtSeconds) && raw.resetAtSeconds > 0) {
    resetAtMs = Math.trunc(raw.resetAtSeconds * 1000);
  }
  if (!runner || resetAtMs == null || resetAtMs <= nowMs) return undefined;
  return {
    runner,
    resetAtSeconds: Math.floor(resetAtMs / 1000),
    resetAtMs,
    resetAt: new Date(resetAtMs).toISOString(),
    remainingMs: resetAtMs - nowMs,
  };
}

/** Stable unknown marker: never carries zero counts that look healthy. */
export function unknownBoardRunnerState(reason = "runner state unavailable"): BoardRunnerState {
  return { known: false, available: false, status: "unknown", reason };
}

/**
 * GitHub App subscription warning lines safe to show on the board. Event
 * names/effects are our own fixed strings; an unreadable check never exposes
 * an upstream error body, and any other line collapses to a generic notice.
 */
function sanitizeGithubAppWarnings(lines: readonly string[] | undefined): string[] {
  if (!lines) return [];
  const out: string[] = [];
  for (const raw of lines) {
    if (typeof raw !== "string") continue;
    const line = raw.trim();
    if (!line) continue;
    if (/^github app subscriptions unreadable\b/i.test(line)) {
      out.push("github app subscriptions unreadable");
      continue;
    }
    const missing = /^github app not subscribed to "([A-Za-z0-9_.-]+)":/i.exec(line);
    if (missing?.[1]) {
      const event = missing[1].toLowerCase();
      const required = GITHUB_REQUIRED_APP_EVENTS.find((entry) => entry.event === event);
      if (required) {
        out.push(`github app not subscribed to "${required.event}": ${required.effect}`);
        continue;
      }
    }
    out.push("github app subscription warning");
  }
  return [...new Set(out)];
}

function subscriptionStatus(warnings: string[], provided: boolean): BoardGithubAppSubscriptionState {
  if (!provided) return { status: "unknown", warnings };
  if (warnings.some((line) => /unreadable/i.test(line))) return { status: "unreadable", warnings };
  if (warnings.length > 0) return { status: "warning", warnings };
  return { status: "clean", warnings };
}

/**
 * The same bounded in-flight scan the board MCP `runners` tool uses.
 * Throws when the store cannot answer so callers surface unknown/error rather
 * than an empty rate-limit list.
 */
async function loadGithubRateLimitSnapshot(store: {
  listInflight?: (limit?: number) => Promise<unknown[]>;
}): Promise<GithubRateLimitSnapshot> {
  if (typeof store.listInflight !== "function") throw new Error("inflight snapshot unavailable");
  const raw = await store.listInflight(BOARD_RUNNER_INFLIGHT_LIMIT);
  const rows = (Array.isArray(raw) ? raw : []).slice(0, BOARD_RUNNER_INFLIGHT_LIMIT);
  const waits: GithubRateLimitWaitRow[] = [];
  for (const entry of rows) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as {
      jobKey?: unknown;
      kind?: unknown;
      owner?: unknown;
      repo?: unknown;
      prNumber?: unknown;
      issueNumber?: unknown;
      error?: unknown;
    };
    const error = typeof row.error === "string" ? row.error : null;
    if (!isGithubRateLimitWaitMarker(error)) continue;
    const resetAtMs = githubRateLimitMarkerResetAtMs(error);
    const kind = typeof row.kind === "string" ? row.kind : "";
    const owner = typeof row.owner === "string" ? row.owner : "";
    const repo = typeof row.repo === "string" ? row.repo : "";
    if (!owner || !repo) continue;
    const prNumber = typeof row.prNumber === "number" ? row.prNumber : 0;
    const issueNumber = typeof row.issueNumber === "number" ? row.issueNumber : undefined;
    const number = kind === "review" ? prNumber : typeof issueNumber === "number" ? issueNumber : prNumber;
    waits.push({
      jobKey: typeof row.jobKey === "string" ? row.jobKey : "",
      kind,
      owner,
      repo,
      number,
      resetAtMs: resetAtMs ?? null,
      resetAt: isoFromMs(resetAtMs ?? null),
    });
  }
  waits.sort((a, b) =>
    `${a.owner}\0${a.repo}\0${a.number}\0${a.jobKey}`.localeCompare(`${b.owner}\0${b.repo}\0${b.number}\0${b.jobKey}`)
  );
  return { waits, snapshotRows: rows.length, limit: BOARD_RUNNER_INFLIGHT_LIMIT };
}

/** Row list used by the `runners` MCP tool: the same bounded snapshot. */
export async function listGithubRateLimitWaits(store: ReviewJobStore): Promise<GithubRateLimitWaitRow[]> {
  return (await loadGithubRateLimitSnapshot(store)).waits;
}

function summarizeGithubRateLimits(snapshot: GithubRateLimitSnapshot): BoardGithubRateLimitSummary {
  const known = snapshot.waits
    .map((row) => row.resetAtMs)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const latest = known.length > 0 ? Math.max(...known) : null;
  const unknownResetCount = snapshot.waits.filter((row) => row.resetAtMs == null).length;
  return {
    count: snapshot.waits.length,
    bounded: true,
    exhaustive: false,
    snapshotLimit: snapshot.limit,
    snapshotRows: snapshot.snapshotRows,
    resetAtMs: latest,
    resetAt: isoFromMs(latest),
    latestResetAtMs: latest,
    latestResetAt: isoFromMs(latest),
    resetUnknown: latest == null,
    unknownReset: latest == null,
    unknownResetCount,
  };
}

export interface CollectBoardRunnerStateInput {
  store: Partial<
    Pick<
      ReviewJobStore,
      | "listInflight"
      | "listRunnerCooldowns"
      | "getRunnerQuotaResets"
      | "listRunnerQuotaReadings"
      | "getApiKeyMonthlySpend"
    >
  >;
  githubAppWarnings?: readonly string[];
  nowMs?: number;
  quotaLimits?: QuotaPercentLimits;
  apiKeyUsdCap?: number | null;
}

/**
 * Read one factory's runner state. A failed read returns the explicit
 * unknown state instead of an empty, healthy-looking list.
 */
export async function collectBoardRunnerState(input: CollectBoardRunnerStateInput): Promise<BoardRunnerState> {
  const nowMs = input.nowMs ?? Date.now();
  try {
    const store = input.store;
    const cooldowns: BoardRunnerCooldown[] = [];
    if (typeof store.listRunnerCooldowns === "function") {
      for (const role of ["engine", "worker"] as const) {
        const rows = await store.listRunnerCooldowns(role);
        for (const row of Array.isArray(rows) ? rows : []) {
          if (!isRecord(row)) continue;
          const cooldown = buildCooldown(role, row, nowMs);
          if (cooldown) cooldowns.push(cooldown);
        }
      }
    }
    cooldowns.sort((a, b) => `${a.role}\0${a.runner}`.localeCompare(`${b.role}\0${b.runner}`));

    const quotaResets: BoardRunnerQuotaReset[] = [];
    if (typeof store.getRunnerQuotaResets === "function") {
      const rows = await store.getRunnerQuotaResets();
      for (const row of Array.isArray(rows) ? rows : []) {
        if (!isRecord(row)) continue;
        const reset = buildQuotaReset(row, nowMs);
        if (reset) quotaResets.push(reset);
      }
    }
    quotaResets.sort((a, b) => a.runner.localeCompare(b.runner));
    const quotaReadings =
      typeof store.listRunnerQuotaReadings === "function" ? await store.listRunnerQuotaReadings() : [];
    const quotaAccounts = buildBoardQuotaAccounts(
      Array.isArray(quotaReadings) ? quotaReadings : [],
      input.quotaLimits ?? resolveQuotaLimits({}, process.env),
      nowMs
    );
    const configuredCap = input.apiKeyUsdCap !== undefined ? input.apiKeyUsdCap : resolveApiKeyUsdCap({}, process.env);
    const monthSpend =
      typeof store.getApiKeyMonthlySpend === "function" ? await store.getApiKeyMonthlySpend(new Date(nowMs)) : null;
    const apiKeySpend =
      monthSpend === null
        ? undefined
        : buildApiKeySpendView({
            monthStartMs: monthSpend.monthStartMs,
            spentUsd: monthSpend.spentUsd,
            capUsd: configuredCap,
          });

    const snapshot = await loadGithubRateLimitSnapshot(store);
    const warnings = sanitizeGithubAppWarnings(input.githubAppWarnings);
    return {
      known: true,
      available: true,
      status: "known",
      cooldowns,
      quotaResets,
      quotaAccounts,
      ...(apiKeySpend ? { apiKeySpend } : {}),
      githubRateLimitWaits: summarizeGithubRateLimits(snapshot),
      githubAppWarnings: warnings,
      githubAppSubscriptions: subscriptionStatus(warnings, input.githubAppWarnings !== undefined),
    };
  } catch {
    return unknownBoardRunnerState();
  }
}

/**
 * Validate a peer's runner state before preserving it on the combined board.
 * Accepts only the shape `collectBoardRunnerState` emits (plus the explicit
 * unknown marker); anything else becomes explicit unknown instead of an
 * empty clean list. Untrusted extras such as fingerprints and raw errors are
 * dropped and expired rows are discarded.
 */
export function sanitizeBoardRunnerState(value: unknown, nowMs = Date.now()): BoardRunnerState {
  if (!isRecord(value)) return unknownBoardRunnerState("runner state omitted");
  if (value.known === false || value.available === false || value.status === "unknown") {
    return unknownBoardRunnerState("runner state unknown");
  }
  const summary = value.githubRateLimitWaits;
  const subs = value.githubAppSubscriptions;
  if (
    value.known !== true ||
    value.available !== true ||
    value.status !== "known" ||
    !Array.isArray(value.cooldowns) ||
    !Array.isArray(value.quotaResets) ||
    !isRecord(summary) ||
    typeof summary.count !== "number" ||
    !Number.isFinite(summary.count) ||
    summary.count < 0 ||
    typeof summary.snapshotRows !== "number" ||
    !Number.isFinite(summary.snapshotRows) ||
    summary.snapshotRows < 0 ||
    !(summary.resetAtMs === null || (typeof summary.resetAtMs === "number" && Number.isFinite(summary.resetAtMs))) ||
    typeof summary.unknownResetCount !== "number" ||
    !Number.isFinite(summary.unknownResetCount) ||
    summary.unknownResetCount < 0 ||
    !Array.isArray(value.githubAppWarnings) ||
    !isRecord(subs) ||
    (subs.status !== "clean" && subs.status !== "warning" && subs.status !== "unreadable" && subs.status !== "unknown")
  ) {
    return unknownBoardRunnerState("runner state omitted");
  }

  const cooldowns: BoardRunnerCooldown[] = [];
  for (const entry of value.cooldowns) {
    if (!isRecord(entry)) continue;
    const role = entry.role === "engine" || entry.role === "worker" ? entry.role : undefined;
    if (!role) continue;
    const cooldown = buildCooldown(role, entry, nowMs);
    if (cooldown) cooldowns.push(cooldown);
  }
  cooldowns.sort((a, b) => `${a.role}\0${a.runner}`.localeCompare(`${b.role}\0${b.runner}`));

  const quotaResets: BoardRunnerQuotaReset[] = [];
  for (const entry of value.quotaResets) {
    if (!isRecord(entry)) continue;
    const reset = buildQuotaReset(entry, nowMs);
    if (reset) quotaResets.push(reset);
  }
  quotaResets.sort((a, b) => a.runner.localeCompare(b.runner));
  const quotaAccounts = sanitizeBoardQuotaAccounts(value.quotaAccounts, nowMs);
  const apiKeySpend = sanitizeApiKeySpendView(value.apiKeySpend);

  const resetAtMs =
    typeof summary.resetAtMs === "number" && summary.resetAtMs > 0 ? Math.trunc(summary.resetAtMs) : null;
  const githubRateLimitWaits: BoardGithubRateLimitSummary = {
    count: Math.trunc(summary.count),
    bounded: true,
    exhaustive: false,
    snapshotLimit: BOARD_RUNNER_INFLIGHT_LIMIT,
    snapshotRows: Math.trunc(summary.snapshotRows),
    resetAtMs,
    resetAt: isoFromMs(resetAtMs),
    latestResetAtMs: resetAtMs,
    latestResetAt: isoFromMs(resetAtMs),
    resetUnknown: resetAtMs == null,
    unknownReset: resetAtMs == null,
    unknownResetCount: Math.trunc(summary.unknownResetCount),
  };

  const warnings = sanitizeGithubAppWarnings(
    value.githubAppWarnings.filter((line): line is string => typeof line === "string")
  );
  const subStatus = subs.status;
  const status =
    subStatus === "unreadable" || warnings.some((line) => /unreadable/i.test(line))
      ? "unreadable"
      : subStatus === "warning" || warnings.length > 0
        ? "warning"
        : subStatus === "clean"
          ? "clean"
          : "unknown";
  return {
    known: true,
    available: true,
    status: "known",
    cooldowns,
    quotaResets,
    quotaAccounts,
    ...(apiKeySpend ? { apiKeySpend } : {}),
    githubRateLimitWaits,
    githubAppWarnings: warnings,
    githubAppSubscriptions: { status, warnings },
  };
}

function capitalizeKind(kind: string): string {
  if (!kind) return kind;
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

/** A recorded queued wait's predicate, never raw error text. */
function describeBoardQueuedWait(error: string | null | undefined, nowMs = Date.now()): string | undefined {
  if (!error) return undefined;
  if (isLimitWaitMarker(error)) return describeLimitWait(error);
  if (isGithubRateLimitWaitMarker(error)) return describeGithubRateLimitWait(error, nowMs);
  if (isPiCreditWaitMarker(error)) return describePiCreditDeferWait(error, nowMs);
  if (isQuotaWaitMarker(error)) return "waiting on a timed quota retry";
  if (isStrictRefreshWaitMarker(error)) return "waiting for a strict-refresh to finish";
  if (isConflictWaitMarker(error)) return "parked on a merge conflict with the target branch";
  if (isConflictLookupRetryMarker(error)) return "waiting to confirm mergeability";
  if (isCiWaitMarker(error)) {
    return error.startsWith("ci-wait-absent:") ? "waiting for CI checks to start" : "waiting for CI checks to finish";
  }
  if (isCiLookupRetryMarker(error)) return "waiting to read CI check status";
  return undefined;
}

/**
 * Server-supplied one-sentence queued/running headline. A queued row with no
 * recorded wait says only "Queued": it never claims a worker is available.
 */
export function boardInflightMessage(kind: string, state: string, error?: string | null, nowMs = Date.now()): string {
  if (state === "leased") return `${capitalizeKind(kind)} is running.`;
  if (state === "queued") {
    const wait = describeBoardQueuedWait(error, nowMs);
    if (wait) return `${capitalizeKind(kind)} is ${wait}.`;
    return "Queued";
  }
  return `${kind} is ${state}.`;
}

/** Per-runner sign-in anchors for the local factory's existing controls only. */
export function boardSignInAnchors(input: {
  forge?: string;
  runners?: Record<string, { type?: string; model?: string }>;
  chain?: readonly string[];
}): Record<string, string> {
  const out: Record<string, string> = {};
  if ((input.forge ?? "gitea") === "github") return out;
  const chain = new Set(input.chain ?? []);
  for (const [name, runner] of Object.entries(input.runners ?? {})) {
    if (chain.size > 0 && !chain.has(name)) continue;
    if (runner?.type === "codex") out[name] = "#codex";
    else if (runner?.type === "opencode" && isXaiModel(runner.model)) out[name] = "#grok";
  }
  return out;
}
