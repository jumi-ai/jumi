/**
 * Structured parser for the Pi Claude helper's `claude -p --output-format
 * stream-json` stdout (jumi#1472).
 *
 * Unlike the legacy adapter this helper keeps only text, so a refusal (even
 * an exit-zero one) and the per-model usage detail used by the Opus model
 * check are parsed from the structured stream before the session decides
 * success or failure. Prompt text never appears in the returned refusal.
 */

import {
  type ClaudeRefusal,
  checkClaudeRefusal,
  createClaudeStreamInspection,
  inspectClaudeStreamEvent,
} from "./claude_refusal.ts";
import { type PiClaudeUsage, piClaudeUsageFromPayload } from "./pi_claude_failures.ts";

export interface PiClaudeStreamUsage extends PiClaudeUsage {
  reasoningTokens?: number;
}

export interface PiClaudeParsedStream {
  text: string;
  usage?: PiClaudeStreamUsage;
  refusal?: ClaudeRefusal;
  /** A non-refusal error result on an otherwise zero exit still never succeeds. */
  errorResult: boolean;
  /** True when the requested model was an alias, so the Opus usage check was skipped. */
  aliasSkipped: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function fieldRecord(record: Record<string, unknown>, ...names: string[]): number | undefined {
  for (const name of names) {
    const value = nonNegative(record[name]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function usageFromModelUsage(modelUsage: unknown): PiClaudeStreamUsage | undefined {
  if (!isRecord(modelUsage)) return undefined;
  let entries = 0;
  let input = 0;
  let output = 0;
  let cacheRead: number | undefined;
  let cacheWrite: number | undefined;
  let reasoning: number | undefined;
  for (const value of Object.values(modelUsage)) {
    if (!isRecord(value)) continue;
    entries++;
    input += fieldRecord(value, "inputTokens", "input_tokens") ?? 0;
    output += fieldRecord(value, "outputTokens", "output_tokens") ?? 0;
    const read = fieldRecord(value, "cacheReadInputTokens", "cache_read_input_tokens");
    if (read !== undefined) cacheRead = (cacheRead ?? 0) + read;
    const write = fieldRecord(value, "cacheCreationInputTokens", "cache_creation_input_tokens");
    if (write !== undefined) cacheWrite = (cacheWrite ?? 0) + write;
    const think = fieldRecord(value, "thinkingTokens", "thinking_tokens");
    if (think !== undefined) reasoning = (reasoning ?? 0) + think;
  }
  if (entries === 0) return undefined;
  return {
    inputTokens: input,
    outputTokens: output,
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
  };
}

function usageFromResult(resultUsage: unknown): PiClaudeStreamUsage | undefined {
  const base = piClaudeUsageFromPayload({ usage: resultUsage });
  if (!base) return undefined;
  const record = isRecord(resultUsage) ? resultUsage : {};
  const details = isRecord(record.output_tokens_details) ? record.output_tokens_details : undefined;
  const thinking = details ? fieldRecord(details, "thinking_tokens", "thinkingTokens") : undefined;
  return { ...base, ...(thinking !== undefined ? { reasoningTokens: thinking } : {}) };
}

/**
 * Parse one helper stdout stream. Never throws: non-JSON lines are ignored
 * as structured input (the helper's own text output is not a failure signal).
 */
export function parsePiClaudeHelperStream(stdout: string, requestedModel: string): PiClaudeParsedStream {
  const inspection = createClaudeStreamInspection();
  const texts: string[] = [];
  let usage: PiClaudeStreamUsage | undefined;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;
    inspectClaudeStreamEvent(event, inspection);
    const type = event.type;
    if (type === "assistant" && isRecord(event.message)) {
      const content = event.message.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isRecord(block) || block.type !== "text") continue;
          if (typeof block.text === "string" && block.text) texts.push(block.text);
        }
      }
    } else if (type === "result") {
      if (typeof event.result === "string" && event.result.trim()) texts.push(event.result);
      usage = usageFromModelUsage(event.modelUsage ?? event.model_usage) ?? usageFromResult(event.usage) ?? usage;
    }
  }
  const refusalCheck = checkClaudeRefusal({
    requestedModel,
    inspection,
    usageModels: inspection.usageModels,
  });
  const joined = texts.join("\n").trim();
  return {
    text: joined || "done",
    ...(usage ? { usage } : {}),
    ...(refusalCheck.refusal ? { refusal: refusalCheck.refusal } : {}),
    errorResult: inspection.errorResult,
    aliasSkipped: refusalCheck.aliasSkipped,
  };
}
