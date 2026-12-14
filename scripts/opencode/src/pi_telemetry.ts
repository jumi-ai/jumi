/**
 * Pi session-branch telemetry aggregation (token usage and allowance spend).
 *
 * The deployed Pi/OpenCode Go session returns no usage to the caller; the
 * model requests inside the trial do. This module aggregates the stated
 * numbers across every assistant message in a session branch so the nightly
 * eval budget gate can price real spend. Each message is counted exactly
 * once and messages are summed across the trial, including when the trial's
 * final verdict is not a pass.
 *
 * Only finite, non-negative numbers are measured; missing, negative, or
 * non-finite cells stay unknown (absent), never zero. Numbers only: no
 * logging, no bodies, no prompts, no credentials.
 */

import type { PiProviderOutcome, PiUsage } from "./pi_profiles.ts";

/**
 * Numeric telemetry helpers for Pi session branches. Only finite,
 * non-negative numbers are measured; missing, negative, or non-finite
 * cells stay unknown (absent), never zero. No logging, no bodies, no
 * prompts, no credentials: numbers only.
 */
function cleanPiTelemetryCount(value: unknown): number | undefined {
  let num: number;
  if (typeof value === "bigint") num = Number(value);
  else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    num = Number(trimmed);
  } else if (typeof value === "number") num = value;
  else return undefined;
  if (!Number.isFinite(num) || num < 0) return undefined;
  return Math.floor(num);
}

function cleanPiTelemetryAllowance(value: unknown): number | undefined {
  let num: number;
  if (typeof value === "bigint") num = Number(value);
  else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    num = Number(trimmed);
  } else if (typeof value === "number") num = value;
  else return undefined;
  if (!Number.isFinite(num) || num < 0) return undefined;
  return num;
}

function firstTelemetryCount(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const found = cleanPiTelemetryCount(obj[key]);
    if (found !== undefined) return found;
  }
  return undefined;
}

function allowanceFromTelemetryObject(obj: Record<string, unknown>): number | undefined {
  const direct = cleanPiTelemetryAllowance(obj.allowanceUsd ?? obj.allowance);
  if (direct !== undefined) return direct;
  const opencode = obj.opencode;
  if (opencode && typeof opencode === "object" && !(opencode instanceof Map)) {
    const nested = cleanPiTelemetryAllowance((opencode as Record<string, unknown>).allowance);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function telemetryCountsFromObject(obj: Record<string, unknown>): {
  input?: number;
  cached?: number;
  output?: number;
  cacheWrite?: number;
  reasoning?: number;
} {
  const out: { input?: number; cached?: number; output?: number; cacheWrite?: number; reasoning?: number } = {};
  const input = firstTelemetryCount(obj, ["inputTokens", "input", "prompt_tokens", "input_tokens", "tokens_input"]);
  if (input !== undefined) out.input = input;
  const cached = firstTelemetryCount(obj, [
    "cachedInputTokens",
    "cached_input",
    "cache_read_input_tokens",
    "cache_read",
    "cacheRead",
    "tokens_cache_read",
  ]);
  if (cached !== undefined) out.cached = cached;
  const output = firstTelemetryCount(obj, [
    "outputTokens",
    "output",
    "completion_tokens",
    "output_tokens",
    "tokens_output",
  ]);
  if (output !== undefined) out.output = output;
  const cacheWrite = firstTelemetryCount(obj, [
    "cacheWriteTokens",
    "cache_write",
    "cache_creation_input_tokens",
    "cacheWrite",
    "tokens_cache_write",
  ]);
  if (cacheWrite !== undefined) out.cacheWrite = cacheWrite;
  const reasoning = firstTelemetryCount(obj, ["reasoningTokens", "reasoning", "thinking_tokens", "tokens_reasoning"]);
  if (reasoning !== undefined) out.reasoning = reasoning;
  for (const key of ["opencode", "tokens", "usage"] as const) {
    const nested = obj[key];
    if (!nested || typeof nested !== "object" || nested instanceof Map) continue;
    const rec = nested as Record<string, unknown>;
    if (out.input === undefined) {
      const v = firstTelemetryCount(rec, ["input", "inputTokens", "prompt_tokens", "input_tokens"]);
      if (v !== undefined) out.input = v;
    }
    if (out.cached === undefined) {
      const v = firstTelemetryCount(rec, [
        "cache_read",
        "cached_input",
        "cachedInputTokens",
        "cache_read_input_tokens",
        "cacheRead",
      ]);
      if (v !== undefined) out.cached = v;
    }
    if (out.output === undefined) {
      const v = firstTelemetryCount(rec, ["output", "outputTokens", "completion_tokens", "output_tokens"]);
      if (v !== undefined) out.output = v;
    }
    if (out.cacheWrite === undefined) {
      const v = firstTelemetryCount(rec, [
        "cacheWrite",
        "cache_write",
        "cache_creation_input_tokens",
        "cacheWriteTokens",
      ]);
      if (v !== undefined) out.cacheWrite = v;
    }
    if (out.reasoning === undefined) {
      const v = firstTelemetryCount(rec, ["reasoning", "reasoningTokens", "thinking_tokens"]);
      if (v !== undefined) out.reasoning = v;
    }
  }
  return out;
}

function allowanceFromCandidateObject(obj: Record<string, unknown>): number | undefined {
  const direct = allowanceFromTelemetryObject(obj);
  if (direct !== undefined) return direct;
  // Also look one level deeper for allowance wrapped as
  // `{ opencode: { allowance } }` inside `tokens`/`usage` envelopes.
  for (const key of ["tokens", "usage"] as const) {
    const nested = obj[key];
    if (nested && typeof nested === "object" && !(nested instanceof Map)) {
      const v = allowanceFromTelemetryObject(nested as Record<string, unknown>);
      if (v !== undefined) return v;
    }
  }
  return undefined;
}

/**
 * Aggregate token usage and allowance across every assistant message in a Pi
 * session branch. Each message is counted exactly once (top-level cells win
 * within a message; nested `opencode`/`tokens`/`usage` only fill gaps), and
 * messages are summed across the trial so multi-turn work is priced once per
 * request. Returns `usage` with known totals (partial sums kept for
 * telemetry) and `allowanceUsd` only when every assistant message stated a
 * valid allowance (explicit zero counts); a missing final usage event, an
 * invalid value, or an unresolved request leaves allowance unknown. Missing
 * telemetry stays absent (unknown), never zero.
 */
export function collectPiSessionTelemetry(branch: readonly unknown[]): {
  usage?: PiUsage;
  allowanceUsd?: number;
  tokenComplete?: boolean;
  allowanceComplete?: boolean;
} {
  let input = 0;
  let cached = 0;
  let output = 0;
  let cacheWrite = 0;
  let reasoning = 0;
  let seenInput = false;
  let seenCached = false;
  let seenOutput = false;
  let seenCacheWrite = false;
  let seenReasoning = false;
  let allowance = 0;
  let assistantMessages = 0;
  let messagesWithAllowance = 0;
  let messagesWithCompleteTokens = 0;
  for (const entry of branch) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { type?: unknown; message?: unknown; usage?: unknown };
    const message = (record.message ?? null) as Record<string, unknown> | null;
    const isAssistantMessage = record.type === "message" && message?.role === "assistant";
    if (isAssistantMessage) assistantMessages += 1;
    // One usage object per entry: providers may stage the same spend at
    // both the entry and message levels, so summing both would price one
    // message twice. Merge both levels into a single per-entry view (entry
    // cells win per field; the message level only fills gaps), keeping the
    // exactly-once-per-message contract without dropping complementary
    // cells when the levels carry different fields. A shared reference is
    // naturally counted once.
    const entryUsage = record.usage;
    const messageUsage = message && typeof message === "object" ? message.usage : undefined;
    const entryObj =
      entryUsage && typeof entryUsage === "object" && !(entryUsage instanceof Map)
        ? (entryUsage as Record<string, unknown>)
        : undefined;
    const messageObj =
      messageUsage && typeof messageUsage === "object" && !(messageUsage instanceof Map)
        ? (messageUsage as Record<string, unknown>)
        : undefined;
    // Some providers nest usage one level deeper; the per-message
    // extractor already handles `opencode`/`tokens`/`usage` nesting, but
    // a message that *is* a usage envelope is also honored.
    const primary = entryObj ?? messageObj;
    const secondary = entryObj && messageObj && messageObj !== entryObj ? messageObj : undefined;
    if (primary !== undefined) {
      const primaryCells = telemetryCountsFromObject(primary);
      const secondaryCells = secondary !== undefined ? telemetryCountsFromObject(secondary) : undefined;
      const cells = {
        input: primaryCells.input ?? secondaryCells?.input,
        cached: primaryCells.cached ?? secondaryCells?.cached,
        output: primaryCells.output ?? secondaryCells?.output,
        cacheWrite: primaryCells.cacheWrite ?? secondaryCells?.cacheWrite,
        reasoning: primaryCells.reasoning ?? secondaryCells?.reasoning,
      };
      if (cells.input !== undefined) {
        seenInput = true;
        input += cells.input;
      }
      if (cells.cached !== undefined) {
        seenCached = true;
        cached += cells.cached;
      }
      if (cells.output !== undefined) {
        seenOutput = true;
        output += cells.output;
      }
      if (cells.cacheWrite !== undefined) {
        seenCacheWrite = true;
        cacheWrite += cells.cacheWrite;
      }
      if (cells.reasoning !== undefined) {
        seenReasoning = true;
        reasoning += cells.reasoning;
      }
      const allowanceFound =
        allowanceFromCandidateObject(primary) ??
        (secondary !== undefined ? allowanceFromCandidateObject(secondary) : undefined);
      if (allowanceFound !== undefined) {
        messagesWithAllowance += 1;
        allowance += allowanceFound;
      }
      if (cells.input !== undefined && cells.output !== undefined) messagesWithCompleteTokens += 1;
      // A message whose usage envelope exists but states no allowance
      // leaves the trial unknown: do not count it as complete.
    } else if (isAssistantMessage) {
      // An assistant message with no usage envelope at all (missing final
      // usage event / unresolved request) leaves allowance unknown.
    }
  }
  const out: { usage?: PiUsage; allowanceUsd?: number; tokenComplete?: boolean; allowanceComplete?: boolean } = {};
  if (seenInput || seenCached || seenOutput || seenCacheWrite || seenReasoning) {
    // `PiUsage` requires input+output, but a single stated cell is still
    // measurable for the conservative token estimate: keep whatever was
    // stated (partial shapes are priced by `evalSpendForRun` and accepted
    // by `normalizePiAttemptUsage`). A stated zero stays measurable at $0;
    // absent stays unknown, never zero.
    const usage = {} as PiUsage & Record<string, number>;
    if (seenInput) usage.inputTokens = input;
    if (seenOutput) usage.outputTokens = output;
    if (seenCached) (usage as { cachedInputTokens?: number }).cachedInputTokens = cached;
    if (seenCacheWrite) (usage as { cacheWriteTokens?: number }).cacheWriteTokens = cacheWrite;
    if (seenReasoning) (usage as { reasoningTokens?: number }).reasoningTokens = reasoning;
    // A usage object with no required cells (for example only cache-read
    // stated) is still measurable: anchor it with the stated cells only.
    // When only optional cells were stated, keep them; pricing counts any
    // stated cell. If somehow no cell survived, leave usage absent.
    if (Object.keys(usage).length > 0) out.usage = usage as PiUsage;
  }
  // Allowance is measurable only when every assistant message stated a
  // valid figure (explicit zero counts). A missing final usage event, an
  // invalid value, or an unresolved request leaves allowance unknown.
  if (assistantMessages > 0 && messagesWithAllowance === assistantMessages) out.allowanceUsd = allowance;
  out.allowanceComplete = assistantMessages > 0 && messagesWithAllowance === assistantMessages;
  out.tokenComplete = assistantMessages > 0 && messagesWithCompleteTokens === assistantMessages;
  return out;
}

/** Adapter fields carrying the provider-stated telemetry (absent stays absent). */
export function piTelemetryFieldsForOutcome(outcome: PiProviderOutcome | null | undefined): {
  usage?: PiUsage;
  allowanceUsd?: number;
  tokenComplete?: boolean;
  allowanceComplete?: boolean;
} {
  const out: { usage?: PiUsage; allowanceUsd?: number; tokenComplete?: boolean; allowanceComplete?: boolean } = {};
  if (outcome?.usage !== undefined) out.usage = outcome.usage;
  if (outcome?.allowanceUsd !== undefined) out.allowanceUsd = outcome.allowanceUsd;
  if (outcome?.tokenComplete !== undefined) out.tokenComplete = outcome.tokenComplete;
  if (outcome?.allowanceComplete !== undefined) out.allowanceComplete = outcome.allowanceComplete;
  return out;
}
