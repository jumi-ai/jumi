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

import { isCiLookupRetryMarker, isCiWaitMarker } from "./ci.ts";
import { GITHUB_REQUIRED_APP_EVENTS } from "./github_app_events.ts";
import {
  describeGithubRateLimitWait,
  githubRateLimitMarkerResetAtMs,
  isGithubRateLimitWaitMarker,
} from "./github_rate_limit.ts";
import { describePiCreditDeferWait, isPiCreditWaitMarker } from "./pi_pool_hold.ts";
import { isQuotaWaitMarker } from "./quota.ts";
import { isConflictLookupRetryMarker, isConflictWaitMarker } from "./review_conflict.ts";
import type { ReviewJobStore } from "./review_jobs.ts";
import { isStrictRefreshWaitMarker } from "./strict_refresh.ts";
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

function isoFromMs(ms: number | null): string | null {
  return ms != null && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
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
  store: Partial<Pick<ReviewJobStore, "listInflight" | "listRunnerCooldowns" | "getRunnerQuotaResets">>;
  githubAppWarnings?: readonly string[];
  nowMs?: number;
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
          if (!row || typeof row !== "object") continue;
          const rec = row as {
            runner?: unknown;
            untilMs?: unknown;
            reason?: unknown;
            source?: unknown;
          };
          const runner = safeRunnerName(rec.runner);
          const untilMs = typeof rec.untilMs === "number" ? rec.untilMs : Number(rec.untilMs);
          if (!runner || !Number.isFinite(untilMs) || untilMs <= nowMs) continue;
          const reason = normalizeReason(rec.reason);
          cooldowns.push({
            role,
            runner,
            reason,
            source: normalizeSource(rec.source),
            untilMs,
            until: new Date(untilMs).toISOString(),
            remainingMs: untilMs - nowMs,
            attention: reason === "credit" || reason === "auth",
          });
        }
      }
    }
    cooldowns.sort((a, b) => `${a.role}\0${a.runner}`.localeCompare(`${b.role}\0${b.runner}`));

    const quotaResets: BoardRunnerQuotaReset[] = [];
    if (typeof store.getRunnerQuotaResets === "function") {
      const rows = await store.getRunnerQuotaResets();
      for (const row of Array.isArray(rows) ? rows : []) {
        if (!row || typeof row !== "object") continue;
        const rec = row as { runner?: unknown; resetAtSeconds?: unknown };
        const runner = safeRunnerName(rec.runner);
        const seconds = typeof rec.resetAtSeconds === "number" ? rec.resetAtSeconds : Number(rec.resetAtSeconds);
        if (!runner || !Number.isFinite(seconds) || seconds <= 0) continue;
        const resetAtMs = Math.trunc(seconds * 1000);
        if (resetAtMs <= nowMs) continue;
        quotaResets.push({
          runner,
          resetAtSeconds: Math.trunc(seconds),
          resetAtMs,
          resetAt: new Date(resetAtMs).toISOString(),
          remainingMs: resetAtMs - nowMs,
        });
      }
    }
    quotaResets.sort((a, b) => a.runner.localeCompare(b.runner));

    const snapshot = await loadGithubRateLimitSnapshot(store);
    const warnings = sanitizeGithubAppWarnings(input.githubAppWarnings);
    return {
      known: true,
      available: true,
      status: "known",
      cooldowns,
      quotaResets,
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
 * Untrusted fields (fingerprints, raw errors, arbitrary links, expired rows)
 * are dropped; a missing or malformed state becomes explicit unknown.
 */
export function sanitizeBoardRunnerState(value: unknown, nowMs = Date.now()): BoardRunnerState {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return unknownBoardRunnerState("runner state omitted");
  }
  const rec = value as Record<string, unknown>;
  if (rec.known === false || rec.available === false || rec.status === "unknown") {
    return unknownBoardRunnerState("runner state unknown");
  }
  const hasRecognized =
    rec.known === true ||
    rec.available === true ||
    rec.status === "known" ||
    Array.isArray(rec.cooldowns) ||
    Array.isArray(rec.quotaResets) ||
    rec.githubRateLimitWaits != null ||
    Array.isArray(rec.githubAppWarnings) ||
    rec.githubAppSubscriptions != null;
  if (!hasRecognized) return unknownBoardRunnerState("runner state omitted");

  const cooldowns: BoardRunnerCooldown[] = [];
  for (const entry of Array.isArray(rec.cooldowns) ? rec.cooldowns : []) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const role = row.role === "engine" || row.role === "worker" ? row.role : undefined;
    const runner = safeRunnerName(row.runner);
    const untilMs = typeof row.untilMs === "number" ? row.untilMs : Number(row.untilMs);
    if (!role || !runner || !Number.isFinite(untilMs) || untilMs <= nowMs) continue;
    const reason = normalizeReason(row.reason);
    cooldowns.push({
      role,
      runner,
      reason,
      source: normalizeSource(row.source),
      untilMs,
      until: new Date(untilMs).toISOString(),
      remainingMs: untilMs - nowMs,
      attention: reason === "credit" || reason === "auth",
    });
  }
  cooldowns.sort((a, b) => `${a.role}\0${a.runner}`.localeCompare(`${b.role}\0${b.runner}`));

  const quotaResets: BoardRunnerQuotaReset[] = [];
  for (const entry of Array.isArray(rec.quotaResets) ? rec.quotaResets : []) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const runner = safeRunnerName(row.runner);
    const secondsRaw = row.resetAtSeconds;
    const msRaw = row.resetAtMs ?? row.reset_at_ms;
    let resetAtMs: number | undefined;
    if (typeof secondsRaw === "number" && Number.isFinite(secondsRaw) && secondsRaw > 0) {
      resetAtMs = Math.trunc(secondsRaw * 1000);
    } else if (typeof msRaw === "number" && Number.isFinite(msRaw) && msRaw > 0) {
      resetAtMs = Math.trunc(msRaw);
    } else if (typeof msRaw === "string" || typeof row.resetAt === "string") {
      const parsed = Date.parse(typeof msRaw === "string" ? msRaw : (row.resetAt as string));
      if (Number.isFinite(parsed)) resetAtMs = parsed;
    }
    if (!runner || resetAtMs == null || resetAtMs <= nowMs) continue;
    quotaResets.push({
      runner,
      resetAtSeconds: Math.floor(resetAtMs / 1000),
      resetAtMs,
      resetAt: new Date(resetAtMs).toISOString(),
      remainingMs: resetAtMs - nowMs,
    });
  }
  quotaResets.sort((a, b) => a.runner.localeCompare(b.runner));

  const rawSummary = rec.githubRateLimitWaits ?? rec.githubRateLimitSummary ?? rec.githubRateLimit;
  let githubRateLimitWaits: BoardGithubRateLimitSummary = summarizeGithubRateLimits({
    waits: [],
    snapshotRows: 0,
    limit: BOARD_RUNNER_INFLIGHT_LIMIT,
  });
  if (Array.isArray(rawSummary)) {
    const entries = rawSummary.filter(
      (entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object"
    );
    const spacing = entries
      .map((entry) => entry.resetAtMs ?? entry.reset_at_ms ?? entry.resetAt)
      .map((value) => (typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN))
      .filter((value) => Number.isFinite(value) && value > 0) as number[];
    const latest = spacing.length > 0 ? Math.max(...spacing) : null;
    githubRateLimitWaits = {
      count: entries.length,
      bounded: true,
      exhaustive: false,
      snapshotLimit: BOARD_RUNNER_INFLIGHT_LIMIT,
      snapshotRows: entries.length,
      resetAtMs: latest,
      resetAt: isoFromMs(latest),
      latestResetAtMs: latest,
      latestResetAt: isoFromMs(latest),
      resetUnknown: latest == null,
      unknownReset: latest == null,
      unknownResetCount: entries.filter(
        (entry) => entry.resetAtMs == null && entry.reset_at_ms == null && entry.resetAt == null
      ).length,
    };
  } else if (rawSummary && typeof rawSummary === "object") {
    const summary = rawSummary as Record<string, unknown>;
    const countRaw = summary.count;
    const count = typeof countRaw === "number" && Number.isFinite(countRaw) && countRaw >= 0 ? Math.trunc(countRaw) : 0;
    let resetAtMs: number | null = null;
    const candidates = [summary.resetAtMs, summary.latestResetAtMs, summary.reset_at_ms, summary.latest_reset_at_ms];
    for (const candidate of candidates) {
      if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
        resetAtMs = candidate;
        break;
      }
    }
    if (resetAtMs == null) {
      for (const candidate of [summary.resetAt, summary.latestResetAt, summary.reset_at]) {
        if (typeof candidate === "string") {
          const parsed = Date.parse(candidate);
          if (Number.isFinite(parsed)) {
            resetAtMs = parsed;
            break;
          }
        }
      }
    }
    const unknownResetCountRaw = summary.unknownResetCount;
    const unknownResetCount =
      typeof unknownResetCountRaw === "number" && Number.isFinite(unknownResetCountRaw) && unknownResetCountRaw >= 0
        ? Math.trunc(unknownResetCountRaw)
        : resetAtMs == null
          ? count
          : 0;
    githubRateLimitWaits = {
      count,
      bounded: true,
      exhaustive: false,
      snapshotLimit: BOARD_RUNNER_INFLIGHT_LIMIT,
      snapshotRows:
        typeof summary.snapshotRows === "number" && Number.isFinite(summary.snapshotRows)
          ? Math.max(0, Math.trunc(summary.snapshotRows))
          : 0,
      resetAtMs,
      resetAt: isoFromMs(resetAtMs),
      latestResetAtMs: resetAtMs,
      latestResetAt: isoFromMs(resetAtMs),
      resetUnknown: resetAtMs == null,
      unknownReset: resetAtMs == null,
      unknownResetCount,
    };
  }

  const warnings = sanitizeGithubAppWarnings(
    Array.isArray(rec.githubAppWarnings)
      ? rec.githubAppWarnings.filter((line): line is string => typeof line === "string")
      : Array.isArray((rec.githubAppSubscriptions as { warnings?: unknown } | undefined)?.warnings)
        ? (rec.githubAppSubscriptions as { warnings: string[] }).warnings
        : []
  );
  const subRaw = rec.githubAppSubscriptions as { status?: unknown } | undefined;
  const status =
    subRaw?.status === "unreadable" || warnings.some((line) => /unreadable/i.test(line))
      ? "unreadable"
      : subRaw?.status === "warning" || warnings.length > 0
        ? "warning"
        : subRaw?.status === "clean"
          ? "clean"
          : subRaw?.status === "unknown"
            ? "unknown"
            : "clean";
  return {
    known: true,
    available: true,
    status: "known",
    cooldowns,
    quotaResets,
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
