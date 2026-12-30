/**
 * Strict response contract for one Claude helper invocation (jumi#1615).
 *
 * The helper is inference only, so its stdout is a JSON envelope rather than
 * native tool use. The stream repeats the assistant message per content
 * block and echoes the same text in the `result` event: matching echoes are
 * counted once, while conflicting copies, extra turns, truncation, malformed
 * or mixed envelopes, duplicate ids, inactive tools and schema violations
 * reject the entire response before Pi dispatches anything. Usage is taken
 * once per invocation (never summed across the echo), and missing cache
 * counts stay unknown.
 */

import type { Tool } from "@earendil-works/pi-ai";
import { compile } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import {
  type ClaudeRefusal,
  checkClaudeRefusal,
  createClaudeStreamInspection,
  inspectClaudeStreamEvent,
} from "./claude_refusal.ts";
import { type PiClaudeUsage, piClaudeUsageFromPayload } from "./pi_claude_failures.ts";
import { createPiClaudeUsageCapture, type PiClaudeUsageLimitEvidence } from "./pi_claude_usage_limit.ts";
import { isRecord } from "./util/object.ts";

export interface PiClaudeStreamUsage extends PiClaudeUsage {
  reasoningTokens?: number;
}

export interface PiClaudeToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

type PiClaudeTurnReply = { kind: "final"; text: string } | { kind: "calls"; calls: PiClaudeToolCall[] };

export interface PiClaudeStreamOutcome {
  responseText?: string;
  usage?: PiClaudeStreamUsage;
  refusal?: ClaudeRefusal;
  errorResult: boolean;
  rejectReason?: string;
  /** Structured subscription-limit evidence from this helper turn's terminal API error/windows. */
  usageLimit?: PiClaudeUsageLimitEvidence;
}

export interface PiClaudeEvaluation {
  refusal?: ClaudeRefusal;
  errorResult: boolean;
  usage?: PiClaudeStreamUsage;
  reply?: PiClaudeTurnReply;
  rejectReason?: string;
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

function stringField(record: Record<string, unknown>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = record[name];
    if (typeof value === "string" && value.trim()) return value;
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

function usageFromUsagePayload(resultUsage: unknown): PiClaudeStreamUsage | undefined {
  const base = piClaudeUsageFromPayload({ usage: resultUsage });
  if (!base) return undefined;
  const record = isRecord(resultUsage) ? resultUsage : {};
  const details = isRecord(record.output_tokens_details) ? record.output_tokens_details : undefined;
  const thinking = details ? fieldRecord(details, "thinking_tokens", "thinkingTokens") : undefined;
  return { ...base, ...(thinking !== undefined ? { reasoningTokens: thinking } : {}) };
}

function isTruncatedStop(stop: string | undefined): boolean {
  if (!stop) return false;
  const normalized = stop.toLowerCase();
  return normalized === "max_tokens" || normalized === "length" || normalized === "max_output_tokens";
}

interface AssistantTurnState {
  texts: string[];
  hasToolUse: boolean;
  truncated: boolean;
  usage?: PiClaudeStreamUsage;
}

/**
 * Extract the single response text, refusal, usage and stream-level
 * violations from one helper stdout stream. Never throws.
 */
export function parsePiClaudeStream(stdout: string, requestedModel: string): PiClaudeStreamOutcome {
  const inspection = createClaudeStreamInspection();
  const assistantTurns = new Map<string, AssistantTurnState>();
  const assistantOrder: string[] = [];
  let anonymousAssistant = 0;
  let resultCount = 0;
  let resultText: string | undefined;
  let resultUsage: PiClaudeStreamUsage | undefined;
  let resultStop: string | undefined;
  let resultSubtype: string | undefined;
  let extraTurns = false;
  let truncated = false;
  let helperToolUse = false;
  const usageCapture = createPiClaudeUsageCapture();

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
    usageCapture.observe(event);
    const type = event.type;
    if (type === "assistant" && isRecord(event.message)) {
      if (event.parent_tool_use_id !== null && event.parent_tool_use_id !== undefined) {
        extraTurns = true;
      }
      const message = event.message;
      const id = stringField(message, "id") ?? `anonymous-${anonymousAssistant++}`;
      let turn = assistantTurns.get(id);
      if (!turn) {
        turn = { texts: [], hasToolUse: false, truncated: false };
        assistantTurns.set(id, turn);
        assistantOrder.push(id);
      } else if (assistantOrder.at(-1) !== id) {
        // A repeated id after another turn is an out-of-order extra turn.
        extraTurns = true;
      }
      const content = message.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isRecord(block)) continue;
          if (block.type === "text" && typeof block.text === "string") {
            if (!turn.texts.includes(block.text)) turn.texts.push(block.text);
          } else if (block.type === "tool_use" || block.type === "server_tool_use") {
            turn.hasToolUse = true;
            helperToolUse = true;
          }
        }
      }
      const stop = stringField(message, "stop_reason", "stopReason");
      if (isTruncatedStop(stop)) turn.truncated = true;
      if (stop?.toLowerCase() === "tool_use") {
        turn.hasToolUse = true;
        helperToolUse = true;
      }
      const usage = usageFromUsagePayload(message.usage);
      if (usage) turn.usage = usage;
      continue;
    }
    if (type !== "result") continue;
    resultCount++;
    if (resultCount > 1) {
      extraTurns = true;
      continue;
    }
    if (typeof event.result === "string") {
      resultText = event.result;
    }
    resultUsage =
      usageFromModelUsage(event.modelUsage ?? event.model_usage) ?? usageFromUsagePayload(event.usage) ?? undefined;
    resultStop = stringField(event, "stop_reason", "stopReason");
    resultSubtype = stringField(event, "subtype");
    if (isTruncatedStop(resultStop) || (resultSubtype && /max[_-]?tokens|max[_-]?output/i.test(resultSubtype))) {
      truncated = true;
    }
    if (resultStop?.toLowerCase() === "tool_use") {
      helperToolUse = true;
      extraTurns = true;
    }
    if (resultSubtype && /max[_-]?turns/i.test(resultSubtype)) extraTurns = true;
    const numTurns = event.num_turns ?? event.numTurns;
    if (typeof numTurns === "number" && Number.isFinite(numTurns) && numTurns > 1) extraTurns = true;
  }

  if (assistantOrder.length > 1) extraTurns = true;
  if (assistantOrder.some((id) => assistantTurns.get(id)?.hasToolUse)) helperToolUse = true;
  if (assistantOrder.some((id) => assistantTurns.get(id)?.truncated)) truncated = true;
  const assistantText = assistantOrder
    .map((id) => assistantTurns.get(id)?.texts.join("") ?? "")
    .join("")
    .trim();
  const resultValue = (resultText ?? "").trim();
  let responseText: string | undefined;
  let rejectReason: string | undefined;
  if (helperToolUse) rejectReason = "helper attempted tool use";
  else if (extraTurns) rejectReason = "extra turns";
  else if (truncated) rejectReason = "truncated response";
  else if (resultCount === 0) rejectReason = "truncated response (missing result event)";
  if (assistantText && resultValue && assistantText !== resultValue) {
    rejectReason ??= "conflicting assistant/result copies";
  } else if (resultValue) {
    responseText = resultValue;
  } else if (assistantText) {
    responseText = assistantText;
  } else {
    rejectReason ??= "missing response text";
  }
  if (resultCount === 0) responseText = undefined;
  const refusalCheck = checkClaudeRefusal({
    requestedModel,
    inspection,
    usageModels: inspection.usageModels,
  });
  const usage =
    resultUsage ?? assistantOrder.map((id) => assistantTurns.get(id)?.usage).find((entry) => entry !== undefined);
  const usageLimit = usageCapture.finish();
  return {
    ...(responseText !== undefined ? { responseText } : {}),
    ...(usage ? { usage } : {}),
    ...(refusalCheck.refusal ? { refusal: refusalCheck.refusal } : {}),
    errorResult: inspection.errorResult,
    ...(rejectReason ? { rejectReason } : {}),
    ...(usageLimit ? { usageLimit } : {}),
  };
}

function exactKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(record);
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(record, key));
}

export type PiClaudeReplyParse = { ok: true; reply: PiClaudeTurnReply } | { ok: false; reason: string };

/** Parse the exact `{"final":...}` / `{"calls":[...]}` envelope with no coercion or extraction. */
export function parsePiClaudeReplyText(text: string): PiClaudeReplyParse {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: "malformed JSON" };
  }
  if (!isRecord(value)) return { ok: false, reason: "response must be one JSON object" };
  if (exactKeys(value, ["final"])) {
    if (typeof value.final !== "string") return { ok: false, reason: "final must be a string" };
    return { ok: true, reply: { kind: "final", text: value.final } };
  }
  if (!exactKeys(value, ["calls"])) {
    return { ok: false, reason: 'response must be exactly {"final":"..."} or {"calls":[...]}' };
  }
  if (!Array.isArray(value.calls) || value.calls.length === 0) {
    return { ok: false, reason: "calls must be a non-empty array" };
  }
  const calls: PiClaudeToolCall[] = [];
  const ids = new Set<string>();
  for (const entry of value.calls) {
    if (!isRecord(entry) || !exactKeys(entry, ["id", "name", "arguments"])) {
      return { ok: false, reason: "each call must be exactly {id,name,arguments}" };
    }
    if (typeof entry.id !== "string" || !entry.id.trim()) {
      return { ok: false, reason: "call id must be a non-empty string" };
    }
    if (typeof entry.name !== "string" || !entry.name.trim()) {
      return { ok: false, reason: "call name must be a non-empty string" };
    }
    if (!isRecord(entry.arguments)) {
      return { ok: false, reason: "call arguments must be a JSON object" };
    }
    if (ids.has(entry.id)) {
      return { ok: false, reason: `duplicate call id ${JSON.stringify(entry.id.slice(0, 120))}` };
    }
    ids.add(entry.id);
    calls.push({ id: entry.id, name: entry.name, arguments: entry.arguments });
  }
  return { ok: true, reply: { kind: "calls", calls } };
}

export type PiClaudeCallsValidation = { ok: true; calls: PiClaudeToolCall[] } | { ok: false; reason: string };

/** Validate calls against only the active tool declarations, without coercing argument types. */
export function validatePiClaudeCalls(
  calls: readonly PiClaudeToolCall[],
  tools: readonly Tool[],
  usedCallIds: ReadonlySet<string> = new Set()
): PiClaudeCallsValidation {
  const active = new Map(tools.map((tool) => [tool.name, tool]));
  const seen = new Set(usedCallIds);
  const out: PiClaudeToolCall[] = [];
  for (const call of calls) {
    if (seen.has(call.id)) {
      return { ok: false, reason: `duplicate call id ${JSON.stringify(call.id.slice(0, 120))}` };
    }
    seen.add(call.id);
    const tool = active.get(call.name);
    if (!tool) {
      return { ok: false, reason: `inactive tool ${JSON.stringify(call.name.slice(0, 120))}` };
    }
    let validator: ReturnType<typeof compile>;
    try {
      validator = compile(tool.parameters, { formats, unresolvedRefs: "reject" });
    } catch {
      return { ok: false, reason: `unusable schema for tool ${JSON.stringify(call.name.slice(0, 120))}` };
    }
    const result = validator.validate(call.arguments);
    if (!result.ok) {
      const detail = result.errors
        .slice(0, 4)
        .map((error) => `${error.path || "/"}: ${error.message}`)
        .join("; ");
      return {
        ok: false,
        reason: `invalid arguments for tool ${JSON.stringify(call.name.slice(0, 120))}: ${detail}`,
      };
    }
    out.push(call);
  }
  return { ok: true, calls: out };
}

/** Interpret one parsed stream against the turn's active tools. Refusal/error are left to the caller. */
export function interpretPiClaudeStream(
  stream: PiClaudeStreamOutcome,
  tools: readonly Tool[],
  usedCallIds: ReadonlySet<string> = new Set()
): PiClaudeEvaluation {
  const base: PiClaudeEvaluation = {
    ...(stream.refusal ? { refusal: stream.refusal } : {}),
    errorResult: stream.errorResult,
    ...(stream.usage ? { usage: stream.usage } : {}),
  };
  if (stream.refusal || stream.errorResult) return base;
  if (stream.rejectReason) return { ...base, rejectReason: stream.rejectReason };
  if (stream.responseText === undefined) return { ...base, rejectReason: "missing response text" };
  const parsed = parsePiClaudeReplyText(stream.responseText);
  if (!parsed.ok) return { ...base, rejectReason: parsed.reason };
  if (parsed.reply.kind === "final") return { ...base, reply: parsed.reply };
  const validated = validatePiClaudeCalls(parsed.reply.calls, tools, usedCallIds);
  if (!validated.ok) return { ...base, rejectReason: validated.reason };
  return { ...base, reply: { kind: "calls", calls: validated.calls } };
}
