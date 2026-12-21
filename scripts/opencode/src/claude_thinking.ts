/**
 * Thinking-off guard for Claude routes (jumi#1473).
 *
 * Opus 5.6 has thinking always on and errors on a request that turns it off.
 * The Pi transport guard and the installed-binary probe judge share this
 * detector so a payload/options check and the captured outbound request cannot
 * drift. It reads only structured thinking/effort fields, never prompt text.
 */

import { isRecord } from "./util/object.ts";

const OFF_TOKENS = new Set(["off", "none", "disabled", "false"]);

function isOffToken(value: unknown): boolean {
  return typeof value === "string" && OFF_TOKENS.has(value.trim().toLowerCase());
}

/** True when a thinking- or effort-shaped value explicitly turns thinking off. */
function isThinkingOffValue(value: unknown): boolean {
  if (value === false || value === 0) return true;
  if (isOffToken(value)) return true;
  if (!isRecord(value)) return false;
  if (value.enabled === false) return true;
  for (const key of ["type", "mode", "status", "effort", "thinkingLevel", "reasoningEffort"]) {
    if (isOffToken(value[key])) return true;
  }
  for (const key of ["budget_tokens", "budgetTokens", "max_thinking_tokens", "maxThinkingTokens", "thinkingBudget"]) {
    const budget = value[key];
    if (typeof budget === "number" && budget <= 0) return true;
  }
  return false;
}

const THINKING_KEYS = [
  "thinking",
  "reasoningEffort",
  "reasoning",
  "thinkingLevel",
  "thinking_level",
  "effort",
  "maxThinkingTokens",
  "max_thinking_tokens",
] as const;

/** Structured reasons a request options object or payload turns thinking off. */
export function thinkingOffReasons(source: Record<string, unknown>): string[] {
  const reasons: string[] = [];
  for (const key of THINKING_KEYS) {
    if (!(key in source)) continue;
    const value = source[key];
    if (isThinkingOffValue(value)) reasons.push(`${key}=${JSON.stringify(value)}`);
  }
  for (const container of ["output_config", "outputConfig"] as const) {
    const nested = source[container];
    if (!isRecord(nested)) continue;
    for (const key of ["effort", "thinking", "thinkingLevel", "reasoningEffort"] as const) {
      if (!(key in nested)) continue;
      if (isThinkingOffValue(nested[key])) {
        reasons.push(`${container}.${key}=${JSON.stringify(nested[key])}`);
      }
    }
  }
  return reasons;
}

/**
 * Judge one captured outbound Messages API body: any explicit thinking-off
 * setting is a failure, and an Opus 5.6 request that carries no thinking
 * setting at all is treated as thinking-off too (a checkout
 * `alwaysThinkingEnabled: false` drops the field).
 */
export function outboundThinkingOffReasons(body: unknown): string[] {
  if (!isRecord(body)) return ["request body is not a JSON object"];
  const reasons = thinkingOffReasons(body);
  if (body["thinking"] === undefined || body["thinking"] === null) {
    reasons.push("thinking is missing from the request");
  }
  return reasons;
}
