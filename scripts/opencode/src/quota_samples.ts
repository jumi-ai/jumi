/**
 * Subscription quota sample parsers for the legacy CLIs (jumi#1540).
 *
 * - Claude Code emits `rate_limit_event` lines in `stream-json` output. The
 *   top-level `rate_limit_info` carries one window; `unifiedWindows` is an
 *   optional map with both the `five_hour` and `seven_day` windows.
 * - Codex writes `token_count` events to its rollout session file under
 *   `CODEX_HOME`; windows are distinguished by `window_minutes` (300 = 5h,
 *   10080 = weekly), never by `primary`/`secondary`.
 *
 * Everything here is fail-open: malformed, missing, unreadable or expired
 * samples produce no readings and never throw.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { type QuotaReading, type QuotaWindow, roundQuotaPercent } from "./subscription_quota.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function unixSecondsToMs(value: unknown): number | undefined {
  const seconds = finiteNumber(value);
  if (seconds === undefined || seconds <= 0) return undefined;
  return Math.round(seconds * 1000);
}

function validPercent(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

function claudePercent(value: unknown): number | undefined {
  const utilization = finiteNumber(value);
  if (utilization === undefined || utilization < 0 || utilization > 1) return undefined;
  return roundQuotaPercent(utilization * 100);
}

function claudeWindowName(raw: unknown): QuotaWindow | undefined {
  if (raw === "five_hour" || raw === "5h") return "5h";
  if (raw === "seven_day" || raw === "weekly") return "weekly";
  return undefined;
}

export interface ClaudeQuotaParse {
  readings: QuotaReading[];
  ignored: boolean;
}

/**
 * Parse one Claude `rate_limit_event` stream-json object. `unifiedWindows`
 * is optional; when absent the top-level `rateLimitType`/`utilization`/
 * `resetsAt` describe the single window of that event.
 */
export function parseClaudeRateLimitEvent(event: unknown, observedAtMs: number): ClaudeQuotaParse {
  if (!isRecord(event) || event.type !== "rate_limit_event" || !isRecord(event.rate_limit_info)) {
    return { readings: [], ignored: true };
  }
  const info = event.rate_limit_info;
  const readings: QuotaReading[] = [];
  let ignored = false;
  const push = (window: QuotaWindow, percent: number | undefined, resetAtMs: number | undefined) => {
    if (percent === undefined || resetAtMs === undefined || !validPercent(percent)) {
      ignored = true;
      return;
    }
    if (resetAtMs <= observedAtMs) {
      ignored = true;
      return;
    }
    readings.push({ account: "claude", window, percent, resetAtMs, observedAtMs });
  };

  if (isRecord(info.unifiedWindows)) {
    const unified = info.unifiedWindows;
    for (const key of Object.keys(unified)) {
      const window = claudeWindowName(key);
      if (!window) continue;
      const entry = unified[key];
      if (!isRecord(entry)) {
        ignored = true;
        continue;
      }
      push(window, claudePercent(entry.utilization), unixSecondsToMs(entry.resetsAt));
    }
    if (readings.length === 0 && !ignored) ignored = true;
    return { readings, ignored };
  }

  const window = claudeWindowName(info.rateLimitType);
  if (!window) return { readings: [], ignored: true };
  push(window, claudePercent(info.utilization), unixSecondsToMs(info.resetsAt));
  return { readings, ignored };
}

interface CodexSessionParse {
  readings: QuotaReading[];
  ignored: boolean;
}

function codexWindowName(windowMinutes: unknown): QuotaWindow | undefined {
  const minutes = finiteNumber(windowMinutes);
  if (minutes === 300) return "5h";
  if (minutes === 10080) return "weekly";
  return undefined;
}

function codexTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const numeric = finiteNumber(raw);
  if (numeric !== undefined && numeric > 0) return numeric > 1_000_000_000_000 ? numeric : numeric * 1000;
  return undefined;
}

function codexReadingFromWindow(entry: unknown, observedAtMs: number): { reading?: QuotaReading; ignored: boolean } {
  if (entry == null) return { ignored: false };
  if (!isRecord(entry)) return { ignored: true };
  const window = codexWindowName(entry.window_minutes);
  if (!window) {
    // Unknown window length: not one of the two Jumi tracks. Ignore it
    // without treating a healthy unrelated window as a malformed sample.
    const minutes = finiteNumber(entry.window_minutes);
    return { ignored: minutes === undefined };
  }
  const percent = finiteNumber(entry.used_percent);
  const resetAtMs = unixSecondsToMs(entry.resets_at);
  if (percent === undefined || !validPercent(percent) || resetAtMs === undefined) {
    return { ignored: true };
  }
  if (resetAtMs <= observedAtMs) return { ignored: true };
  return {
    reading: { account: "codex", window, percent: roundQuotaPercent(percent), resetAtMs, observedAtMs },
    ignored: false,
  };
}

/**
 * Parse Codex session-file JSONL lines. Multiple token_count events keep the
 * newest valid reading per window (by event timestamp, then line order).
 */
export function parseCodexSessionLines(
  lines: Iterable<string>,
  opts: { mtimeMs: number; nowMs?: number }
): CodexSessionParse {
  const latest = new Map<QuotaWindow, QuotaReading>();
  const order = new Map<QuotaWindow, number>();
  let ignored = false;
  let lineNumber = 0;
  for (const rawLine of lines) {
    lineNumber += 1;
    const line = rawLine.trim();
    if (!line) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      ignored = true;
      continue;
    }
    if (!isRecord(event)) continue;
    const payload = isRecord(event.payload) ? event.payload : event;
    const isTokenCount =
      (event.type === "event_msg" && payload.type === "token_count") ||
      event.type === "token_count" ||
      payload.type === "token_count";
    if (!isTokenCount) continue;
    if (payload.rate_limits == null) continue;
    if (!isRecord(payload.rate_limits)) {
      ignored = true;
      continue;
    }
    const observedAtMs = codexTimestampMs(event.timestamp) ?? opts.mtimeMs;
    if (observedAtMs <= 0) continue;
    const limits = payload.rate_limits;
    for (const key of ["primary", "secondary"] as const) {
      const parsed = codexReadingFromWindow(limits[key], observedAtMs);
      if (parsed.ignored) ignored = true;
      if (!parsed.reading) continue;
      if (opts.nowMs !== undefined && parsed.reading.resetAtMs <= opts.nowMs) {
        ignored = true;
        continue;
      }
      const existing = latest.get(parsed.reading.window);
      const existingOrder = order.get(parsed.reading.window) ?? -1;
      if (
        !existing ||
        parsed.reading.observedAtMs > existing.observedAtMs ||
        (parsed.reading.observedAtMs === existing.observedAtMs && lineNumber > existingOrder)
      ) {
        latest.set(parsed.reading.window, parsed.reading);
        order.set(parsed.reading.window, lineNumber);
      }
    }
  }
  return { readings: [...latest.values()], ignored: ignored || latest.size === 0 };
}

async function listSessionFiles(root: string, depth = 0): Promise<Array<{ path: string; mtimeMs: number }>> {
  if (depth > 8) return [];
  let entries: Array<import("node:fs").Dirent>;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Array<{ path: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listSessionFiles(full, depth + 1)));
      continue;
    }
    if (!entry.name.endsWith(".jsonl")) continue;
    try {
      const info = await stat(full);
      out.push({ path: full, mtimeMs: info.mtimeMs });
    } catch {
      // Skip unreadable files.
    }
  }
  return out;
}

/** Locate a Codex rollout file under `CODEX_HOME` for a thread id. */
export async function findCodexSessionFile(
  home: string,
  threadId: string | undefined,
  opts: { sinceMs?: number } = {}
): Promise<{ path: string; mtimeMs: number } | undefined> {
  const id = threadId?.trim();
  const candidates = [
    ...(await listSessionFiles(join(home, "sessions"))),
    ...(await listSessionFiles(join(home, "archived_sessions"))),
  ];
  let filtered = id ? candidates.filter((entry) => entry.path.includes(id)) : candidates;
  if (!id && opts.sinceMs !== undefined) {
    filtered = filtered.filter((entry) => entry.mtimeMs >= opts.sinceMs! - 1000);
  }
  filtered.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));
  return filtered[0];
}

export interface CodexSessionQuotaLookup {
  readings: QuotaReading[];
  ignored: boolean;
  reason?: string;
}

/**
 * Read a Codex session file for a spawn and return its newest quota readings.
 * Never throws; a missing, unreadable or malformed file returns no readings
 * with `ignored` set so the caller can log once and carry on.
 */
export async function readCodexSessionQuota(input: {
  home: string;
  threadId?: string;
  sinceMs?: number;
  nowMs?: number;
}): Promise<CodexSessionQuotaLookup> {
  const found = await findCodexSessionFile(input.home, input.threadId, {
    ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
  });
  if (!found) return { readings: [], ignored: true, reason: "session file missing" };
  try {
    const text = await readFile(found.path, "utf8");
    const parsed = parseCodexSessionLines(text.split(/\r?\n/), {
      mtimeMs: found.mtimeMs,
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    });
    return {
      readings: parsed.readings,
      ignored: parsed.ignored || parsed.readings.length === 0,
      ...(parsed.readings.length === 0 ? { reason: "no quota sample" } : {}),
    };
  } catch {
    return { readings: [], ignored: true, reason: "session file unreadable" };
  }
}
