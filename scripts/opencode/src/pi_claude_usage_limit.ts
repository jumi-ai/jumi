/**
 * Claude Code subscription-limit evidence for one Pi helper turn (jumi#1618).
 *
 * Classification reads only Claude Code's structured stream evidence on a
 * failed turn: a terminal API error marked `usage_limit_reached`, a terminal
 * rate-limit API error corroborated by a rejected five-hour or weekly window
 * for that turn, or the older `Claude AI usage limit reached|<epoch>` form
 * inside a helper-owned error diagnostic. A bare 429, warning, error flag,
 * session id, model reply, tool name, copied result text or arbitrary stderr
 * never establishes quota.
 *
 * Reset times prefer the structured Unix-second `resetsAt` values of
 * confirmed blocking windows, then one unambiguous deadline in the helper's
 * own limit diagnostic, then one hour from rejection.
 */

import { isRecord } from "./util/object.ts";

export const CLAUDE_SUBSCRIPTION_DEFAULT_WAIT_MS = 60 * 60 * 1000;

export type PiClaudeLimitSource = "usage_limit_reached" | "rate_limit_window" | "legacy_diagnostic";

type PiClaudeDiagnosticDeadline =
  | { kind: "epoch_seconds"; seconds: number }
  | { kind: "absolute_ms"; atMs: number }
  | { kind: "utc_clock"; hour: number; minute: number }
  | { kind: "month_day_clock"; month: number; day: number; hour: number; minute: number };

export interface PiClaudeUsageLimitEvidence {
  source: PiClaudeLimitSource;
  /** True only when a rejected five-hour or weekly window was observed for this turn. */
  confirmedWindow?: true;
  /** Structured window reset timestamps in Unix seconds. */
  windowResetAtSeconds?: number[];
  /** Unambiguous deadlines from helper-owned limit diagnostics. */
  diagnosticDeadlines?: PiClaudeDiagnosticDeadline[];
}

/** Turn evidence carried through a Pi assistant error message. */
export interface PiClaudeTurnOutcome {
  helper: true;
  usageLimit?: PiClaudeUsageLimitEvidence;
}

type WindowName = "five_hour" | "seven_day";

interface WindowSnapshot {
  name: WindowName;
  status?: string;
  resetsAt?: number;
  utilization?: number;
  atLimit?: boolean;
}

interface RateLimitSnapshot {
  status?: string;
  rateLimitType?: string;
  resetsAt?: number;
  windows: WindowSnapshot[];
}

interface AssistantErrorSnapshot {
  apiError: boolean;
  type?: string;
  status?: number;
  errorKind?: string;
  texts: string[];
}

interface ResultSnapshot {
  isError: boolean;
  type?: string;
  status?: number;
  errorKind?: string;
  terminalReason?: string;
  texts: string[];
}

function trimmedString(record: Record<string, unknown>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = record[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function finiteNumber(record: Record<string, unknown>, ...names: string[]): number | undefined {
  for (const name of names) {
    const value = record[name];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function apiErrorParamText(record: unknown): string[] {
  if (!isRecord(record)) return [];
  const out: string[] = [];
  const serverMessage = trimmedString(record, "server_message", "serverMessage");
  if (serverMessage) out.push(serverMessage);
  return out;
}

function assistantTexts(event: Record<string, unknown>, message: Record<string, unknown> | undefined): string[] {
  const out: string[] = [];
  const content = message?.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        out.push(block.text);
      }
    }
  }
  out.push(...apiErrorParamText(event.api_error_params ?? event.apiErrorParams));
  if (message) out.push(...apiErrorParamText(message.api_error_params ?? message.apiErrorParams));
  return out;
}

function normalizeWindowName(raw: unknown): WindowName | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase();
  if (key === "five_hour" || key === "fivehour" || key === "5h") return "five_hour";
  if (key === "seven_day" || key === "sevenday" || key === "7d" || key === "weekly") return "seven_day";
  return undefined;
}

function explicitApiErrorType(type: string | undefined): string | undefined {
  return type?.trim().toLowerCase() || undefined;
}

function fallbackApiErrorType(errorKind: string | undefined): string | undefined {
  const kind = errorKind?.trim().toLowerCase();
  if (kind === "rate_limit" || kind === "rate_limit_error") return "rate_limit_error";
  if (kind === "usage_limit_reached") return "usage_limit_reached";
  return undefined;
}

function isRateLimitKind(kind: string | undefined): boolean {
  const normalized = kind?.trim().toLowerCase();
  return normalized === "rate_limit" || normalized === "rate_limit_error";
}

function unixSecondsToMs(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0 || value >= 1_000_000_000_000) return undefined;
  return Math.round(value * 1000);
}

function parseRateLimitEvent(event: Record<string, unknown>): RateLimitSnapshot | undefined {
  const info = isRecord(event.rate_limit_info)
    ? event.rate_limit_info
    : isRecord(event.rateLimitInfo)
      ? event.rateLimitInfo
      : undefined;
  if (!info) return undefined;
  const snapshot: RateLimitSnapshot = {
    ...(trimmedString(info, "status") ? { status: trimmedString(info, "status") } : {}),
    ...(trimmedString(info, "rateLimitType", "rate_limit_type")
      ? { rateLimitType: trimmedString(info, "rateLimitType", "rate_limit_type") }
      : {}),
    ...(finiteNumber(info, "resetsAt", "resets_at") !== undefined
      ? { resetsAt: finiteNumber(info, "resetsAt", "resets_at") }
      : {}),
    windows: [],
  };
  const unified = isRecord(info.unifiedWindows)
    ? info.unifiedWindows
    : isRecord(info.unified_windows)
      ? info.unified_windows
      : undefined;
  if (unified) {
    for (const [key, entry] of Object.entries(unified)) {
      const name = normalizeWindowName(key);
      if (!name || !isRecord(entry)) continue;
      const status = trimmedString(entry, "status");
      const utilization = finiteNumber(entry, "utilization");
      const atLimit = entry.at_limit === true || entry.atLimit === true;
      snapshot.windows.push({
        name,
        ...(status ? { status } : {}),
        ...(finiteNumber(entry, "resetsAt", "resets_at") !== undefined
          ? { resetsAt: finiteNumber(entry, "resetsAt", "resets_at") }
          : {}),
        ...(utilization !== undefined ? { utilization } : {}),
        ...(atLimit ? { atLimit: true } : {}),
      });
    }
  }
  return snapshot;
}

interface ConfirmedWindows {
  confirmed: boolean;
  resetsAtSeconds: number[];
}

function confirmedBlockingWindows(events: readonly RateLimitSnapshot[]): ConfirmedWindows {
  let confirmed = false;
  const resetsAtSeconds: number[] = [];
  const pushReset = (value: number | undefined) => {
    if (value !== undefined && Number.isFinite(value) && value > 0) resetsAtSeconds.push(value);
  };
  for (const event of events) {
    const topStatus = event.status?.trim().toLowerCase();
    if (topStatus === "allowed_warning" || topStatus === "allowed") continue;
    const topWindow = normalizeWindowName(event.rateLimitType);
    for (const window of event.windows) {
      const windowStatus = window.status?.trim().toLowerCase();
      if (windowStatus === "rejected") {
        if (topStatus === undefined || topStatus === "rejected") {
          confirmed = true;
          pushReset(window.resetsAt ?? event.resetsAt);
        }
        continue;
      }
      if (windowStatus === undefined && topStatus === "rejected") {
        if (topWindow === window.name || window.atLimit === true || (window.utilization ?? 0) >= 1) {
          confirmed = true;
          pushReset(window.resetsAt ?? event.resetsAt);
        }
      }
    }
    if (topStatus === "rejected" && topWindow && !event.windows.some((window) => window.name === topWindow)) {
      confirmed = true;
      pushReset(event.resetsAt);
    }
  }
  return { confirmed, resetsAtSeconds };
}

function resolveDiagnosticDeadline(deadline: PiClaudeDiagnosticDeadline, nowMs: number): number | undefined {
  if (deadline.kind === "epoch_seconds") return unixSecondsToMs(deadline.seconds);
  if (deadline.kind === "absolute_ms")
    return Number.isFinite(deadline.atMs) && deadline.atMs > 0 ? deadline.atMs : undefined;
  if (deadline.kind === "utc_clock") {
    const now = new Date(nowMs);
    const base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), deadline.hour, deadline.minute);
    if (!Number.isFinite(base)) return undefined;
    return base > nowMs ? base : base + 24 * 60 * 60 * 1000;
  }
  const now = new Date(nowMs);
  let candidate = Date.UTC(now.getUTCFullYear(), deadline.month - 1, deadline.day, deadline.hour, deadline.minute);
  if (!Number.isFinite(candidate)) return undefined;
  if (candidate <= nowMs)
    candidate = Date.UTC(now.getUTCFullYear() + 1, deadline.month - 1, deadline.day, deadline.hour, deadline.minute);
  return candidate;
}

function clockParts(
  hourRaw: string,
  minuteRaw: string | undefined,
  meridiem: string | undefined
):
  | {
      hour: number;
      minute: number;
    }
  | undefined {
  let hour = Number(hourRaw);
  const minute = minuteRaw === undefined ? 0 : Number(minuteRaw);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) return undefined;
  if (meridiem) {
    if (hour < 1 || hour > 12) return undefined;
    const lower = meridiem.toLowerCase();
    if (lower === "am") hour = hour === 12 ? 0 : hour;
    else hour = hour === 12 ? 12 : hour + 12;
  } else {
    if (minuteRaw === undefined || hour < 0 || hour > 23) return undefined;
  }
  return { hour, minute };
}

function parseDiagnosticDeadlines(text: string): PiClaudeDiagnosticDeadline[] {
  const out: PiClaudeDiagnosticDeadline[] = [];
  const isoRe = /\b(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(?:Z|UTC|GMT)\b/gi;
  for (const match of text.matchAll(isoRe)) {
    const atMs = Date.UTC(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      match[6] === undefined ? 0 : Number(match[6])
    );
    if (Number.isFinite(atMs)) out.push({ kind: "absolute_ms", atMs });
  }
  const monthRe =
    /\bresets?\s+(?:at\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:,)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*\(?(?:UTC|GMT)\)?/gi;
  for (const match of text.matchAll(monthRe)) {
    const parts = clockParts(match[3]!, match[4], match[5]);
    if (!parts) continue;
    const month = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(
      match[1]!.toLowerCase()
    );
    const day = Number(match[2]);
    if (month < 0 || day < 1 || day > 31) continue;
    out.push({ kind: "month_day_clock", month: month + 1, day, ...parts });
  }
  const clockRe = /\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*\(?(?:UTC|GMT)\)?/gi;
  for (const match of text.matchAll(clockRe)) {
    const parts = clockParts(match[1]!, match[2], match[3]);
    if (!parts) continue;
    out.push({ kind: "utc_clock", ...parts });
  }
  return out;
}

function legacyResetSeconds(texts: readonly string[]): number[] {
  const out: number[] = [];
  for (const text of texts) {
    for (const match of text.matchAll(/Claude AI usage limit reached\|(\d+)\b/gi)) {
      const seconds = Number(match[1]);
      if (Number.isFinite(seconds) && seconds > 0 && seconds < 1_000_000_000_000) out.push(seconds);
    }
  }
  return out;
}

function collectDiagnostics(
  result: ResultSnapshot | undefined,
  assistant: AssistantErrorSnapshot | undefined,
  resultError: boolean,
  assistantErrorUsable: boolean
): string[] {
  const texts: string[] = [];
  if (result && resultError) texts.push(...result.texts);
  if (assistant && assistant.apiError && assistantErrorUsable) texts.push(...assistant.texts);
  return texts;
}

/**
 * Capture the structured stream evidence of one helper invocation. Feed every
 * parsed stream-json event to `observe`, then call `finish` once.
 */
export function createPiClaudeUsageCapture(): {
  observe: (event: Record<string, unknown>) => void;
  finish: () => PiClaudeUsageLimitEvidence | undefined;
} {
  let resultCount = 0;
  let resultSnapshot: ResultSnapshot | undefined;
  let lastAssistant: AssistantErrorSnapshot | undefined;
  const rateLimitEvents: RateLimitSnapshot[] = [];

  const observeAssistant = (event: Record<string, unknown>) => {
    const message = isRecord(event.message) ? event.message : undefined;
    const isApiError =
      event.is_api_error_message === true ||
      event.isApiErrorMessage === true ||
      message?.is_api_error_message === true ||
      message?.isApiErrorMessage === true;
    const type =
      trimmedString(event, "api_error_type", "apiErrorType") ??
      (message ? trimmedString(message, "api_error_type", "apiErrorType") : undefined);
    const status =
      finiteNumber(event, "api_error_status", "apiErrorStatus") ??
      (message ? finiteNumber(message, "api_error_status", "apiErrorStatus") : undefined);
    const errorKind =
      trimmedString(event, "api_error", "apiError") ??
      trimmedString(event, "error") ??
      (message ? trimmedString(message, "api_error", "apiError") : undefined) ??
      (message ? trimmedString(message, "error") : undefined);
    const apiError =
      isApiError ||
      type !== undefined ||
      isRateLimitKind(errorKind) ||
      errorKind?.trim().toLowerCase() === "usage_limit_reached";
    lastAssistant = apiError
      ? {
          apiError: true,
          ...(type ? { type } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(errorKind ? { errorKind } : {}),
          texts: assistantTexts(event, message),
        }
      : { apiError: false, texts: [] };
  };

  const observeResult = (event: Record<string, unknown>) => {
    resultCount += 1;
    if (resultCount > 1) return;
    const isError = event.is_error === true || event.isError === true;
    const type = trimmedString(event, "api_error_type", "apiErrorType");
    const status = finiteNumber(event, "api_error_status", "apiErrorStatus");
    const errorKind = trimmedString(event, "error");
    const terminalReason = trimmedString(event, "terminal_reason", "terminalReason");
    const errorLike = isError || type !== undefined || terminalReason === "api_error";
    const texts: string[] = [];
    if (errorLike) {
      if (typeof event.result === "string" && event.result.trim()) texts.push(event.result);
      if (Array.isArray(event.errors)) {
        for (const entry of event.errors) {
          if (typeof entry === "string" && entry.trim()) texts.push(entry);
        }
      }
      texts.push(...apiErrorParamText(event.api_error_params ?? event.apiErrorParams));
    }
    resultSnapshot = {
      isError,
      ...(type ? { type } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(errorKind ? { errorKind } : {}),
      ...(terminalReason ? { terminalReason } : {}),
      texts,
    };
  };

  return {
    observe(event) {
      const type = trimmedString(event, "type");
      if (type === "assistant") observeAssistant(event);
      else if (type === "result") observeResult(event);
      else if (type === "rate_limit_event") {
        const parsed = parseRateLimitEvent(event);
        if (parsed) rateLimitEvents.push(parsed);
      }
    },
    finish(): PiClaudeUsageLimitEvidence | undefined {
      if (resultCount > 1) return undefined;
      const result = resultSnapshot;
      const assistant = lastAssistant;
      const windows = confirmedBlockingWindows(rateLimitEvents);
      const windowFields = windows.confirmed
        ? {
            confirmedWindow: true as const,
            ...(windows.resetsAtSeconds.length > 0 ? { windowResetAtSeconds: windows.resetsAtSeconds } : {}),
          }
        : {};

      if (!result) {
        if (!assistant?.apiError) return undefined;
        const type = explicitApiErrorType(assistant.type) ?? fallbackApiErrorType(assistant.errorKind);
        const diagnostics = collectDiagnostics(undefined, assistant, true, true);
        return evidenceForTurn(
          type,
          isRateLimitKind(assistant.errorKind),
          windows.confirmed,
          windowFields,
          diagnostics
        );
      }

      const resultError = result.isError || result.type !== undefined || result.terminalReason === "api_error";
      if (!resultError) return undefined;
      const resultType = explicitApiErrorType(result.type);
      const assistantType = assistant?.apiError ? explicitApiErrorType(assistant.type) : undefined;
      if (resultType && assistantType && resultType !== assistantType) return undefined;
      const type =
        resultType ??
        assistantType ??
        fallbackApiErrorType(result.errorKind) ??
        (assistant?.apiError ? fallbackApiErrorType(assistant.errorKind) : undefined);
      const rateLimited =
        type === "rate_limit_error" ||
        (type === undefined &&
          (isRateLimitKind(result.errorKind) ||
            (assistant?.apiError === true && isRateLimitKind(assistant.errorKind))));
      const diagnostics = collectDiagnostics(result, assistant, true, true);
      return evidenceForTurn(type, rateLimited, windows.confirmed, windowFields, diagnostics);
    },
  };
}

function evidenceForTurn(
  type: string | undefined,
  rateLimited: boolean,
  confirmedWindow: boolean,
  windowFields: Partial<Pick<PiClaudeUsageLimitEvidence, "confirmedWindow" | "windowResetAtSeconds">>,
  diagnostics: readonly string[]
): PiClaudeUsageLimitEvidence | undefined {
  const legacy = legacyResetSeconds(diagnostics);
  const legacyUnique = [...new Set(legacy)];
  const legacyOk = legacyUnique.length === 1;
  const deadlineFields = () => {
    const deadlines = parseDiagnosticDeadlines(diagnostics.join("\n"));
    if (legacyOk) deadlines.push({ kind: "epoch_seconds", seconds: legacyUnique[0]! });
    return deadlines.length > 0 ? { diagnosticDeadlines: deadlines } : {};
  };
  if (type === "usage_limit_reached") {
    return { source: "usage_limit_reached", ...windowFields, ...deadlineFields() };
  }
  if (rateLimited && confirmedWindow) {
    return { source: "rate_limit_window", ...windowFields, ...deadlineFields() };
  }
  if ((type === undefined || type === "rate_limit_error") && legacyOk) {
    return { source: "legacy_diagnostic", ...windowFields, ...deadlineFields() };
  }
  return undefined;
}

/** Resolve the wait deadline for established quota evidence, in Unix milliseconds. */
export function resolvePiClaudeUsageLimit(
  evidence: PiClaudeUsageLimitEvidence,
  nowMs: number
): { resetAtMs: number; source: PiClaudeLimitSource } {
  const futureWindows = (evidence.windowResetAtSeconds ?? [])
    .map((seconds) => unixSecondsToMs(seconds))
    .filter((ms): ms is number => ms !== undefined && ms > nowMs);
  if (futureWindows.length > 0) {
    return { resetAtMs: Math.max(...futureWindows), source: evidence.source };
  }
  const deadlines = new Set<number>();
  for (const deadline of evidence.diagnosticDeadlines ?? []) {
    const ms = resolveDiagnosticDeadline(deadline, nowMs);
    if (ms !== undefined && ms > nowMs) deadlines.add(ms);
  }
  if (deadlines.size === 1) {
    return { resetAtMs: [...deadlines][0]!, source: evidence.source };
  }
  return { resetAtMs: nowMs + CLAUDE_SUBSCRIPTION_DEFAULT_WAIT_MS, source: evidence.source };
}

export function isPiClaudeTurnOutcome(value: unknown): value is PiClaudeTurnOutcome {
  if (!isRecord(value) || value.helper !== true) return false;
  const usageLimit = value.usageLimit;
  if (usageLimit === undefined) return true;
  if (!isRecord(usageLimit)) return false;
  if (
    usageLimit.source !== "usage_limit_reached" &&
    usageLimit.source !== "rate_limit_window" &&
    usageLimit.source !== "legacy_diagnostic"
  ) {
    return false;
  }
  if (usageLimit.confirmedWindow !== undefined && usageLimit.confirmedWindow !== true) return false;
  if (
    usageLimit.windowResetAtSeconds !== undefined &&
    (!Array.isArray(usageLimit.windowResetAtSeconds) ||
      usageLimit.windowResetAtSeconds.some((entry) => typeof entry !== "number"))
  ) {
    return false;
  }
  if (usageLimit.diagnosticDeadlines !== undefined) {
    if (!Array.isArray(usageLimit.diagnosticDeadlines)) return false;
    for (const deadline of usageLimit.diagnosticDeadlines) {
      if (!isRecord(deadline) || typeof deadline.kind !== "string") return false;
    }
  }
  return true;
}
