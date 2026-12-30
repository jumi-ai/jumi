/**
 * Stream evidence for a zero-cost Claude API-key credit refusal (jumi#1621).
 *
 * The monthly ledger keeps a started run's assumed cost unless the child
 * exited on its own with status 1, Jumi classified the exit as credit
 * exhaustion, and the stream proves the first request was refused for credit
 * without any work. Only strict structured evidence qualifies: a zero-usage
 * `billing_error` assistant followed by a single final zero-cost `api_error`
 * result carrying the credit phrase. Any token, cache, thinking, side-model,
 * malformed or conflicting evidence keeps the estimate.
 */

import { isCreditBalanceText } from "./quota.ts";
import { isRecord } from "./util/object.ts";

type JsonObject = Record<string, unknown>;

const ZERO_COST_REQUIRED_USAGE_FIELDS = [
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
] as const;

function isTokenCountKey(key: string): boolean {
  return /token/i.test(key);
}

/** A detail container such as `output_tokens_details`; null means absent detail, not a count. */
function isTokenDetailsKey(key: string): boolean {
  return /tokens?_details$/i.test(key) || /TokensDetails$/.test(key);
}

function isNumericZero(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value === 0;
}

/** True for any positive or malformed count in a usage-shaped record. */
function usageRecordHasWork(record: JsonObject): boolean {
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "number") {
      if (!Number.isFinite(value) || value < 0 || value > 0) return true;
      continue;
    }
    if (typeof value === "string") {
      if (isTokenCountKey(key)) return true;
      continue;
    }
    if (value === null) {
      if (isTokenCountKey(key) && !isTokenDetailsKey(key)) return true;
      continue;
    }
    if (typeof value === "boolean") {
      if (isTokenCountKey(key)) return true;
      continue;
    }
    if (isRecord(value)) {
      if (usageRecordHasWork(value)) return true;
      continue;
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === "number" && (!Number.isFinite(entry) || entry > 0)) return true;
        if (isRecord(entry) && usageRecordHasWork(entry)) return true;
        if (typeof entry === "string" && isTokenCountKey(key)) return true;
      }
    }
  }
  return false;
}

function usageHasRequiredZeros(usage: unknown): boolean {
  if (!isRecord(usage)) return false;
  for (const field of ZERO_COST_REQUIRED_USAGE_FIELDS) {
    if (!isNumericZero(usage[field])) return false;
  }
  return !usageRecordHasWork(usage);
}

function isEmptyRecord(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 0;
}

function usageValueHasWork(value: unknown): boolean {
  return !isRecord(value) || usageRecordHasWork(value);
}

function modelUsageHasWork(value: unknown): boolean {
  return !isRecord(value) || Object.keys(value).length > 0;
}

/** Any positive token, cache, thinking, or side-model usage anywhere in one event. */
function eventHasWorkEvidence(event: JsonObject): boolean {
  if (Object.hasOwn(event, "usage") && usageValueHasWork(event.usage)) return true;
  if (Object.hasOwn(event, "modelUsage") && modelUsageHasWork(event.modelUsage)) return true;
  if (Object.hasOwn(event, "model_usage_since_last_result") && modelUsageHasWork(event.model_usage_since_last_result)) {
    return true;
  }
  if (isRecord(event.message)) {
    const message = event.message;
    if (Object.hasOwn(message, "usage") && usageValueHasWork(message.usage)) return true;
    if (Object.hasOwn(message, "modelUsage") && modelUsageHasWork(message.modelUsage)) {
      return true;
    }
    if (
      Object.hasOwn(message, "model_usage_since_last_result") &&
      modelUsageHasWork(message.model_usage_since_last_result)
    ) {
      return true;
    }
    if (Object.hasOwn(message, "thinking_tokens") && !isNumericZero(message.thinking_tokens)) {
      return true;
    }
    if (Object.hasOwn(message, "thinkingTokens") && !isNumericZero(message.thinkingTokens)) {
      return true;
    }
  }
  if (Object.hasOwn(event, "thinking_tokens") && !isNumericZero(event.thinking_tokens)) {
    return true;
  }
  if (Object.hasOwn(event, "thinkingTokens") && !isNumericZero(event.thinkingTokens)) {
    return true;
  }
  if (event.type === "assistant") {
    if (assistantContentHasWork(event.content)) return true;
    if (isRecord(event.message) && assistantContentHasWork(event.message.content)) return true;
    for (const field of ["stop_reason", "stopReason"] as const) {
      if (event[field] === "tool_use") return true;
      if (isRecord(event.message) && event.message[field] === "tool_use") return true;
    }
  }
  return false;
}

function assistantContentHasWork(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "tool_use" || block.type === "thinking" || block.type === "redacted_thinking") {
      return true;
    }
  }
  return false;
}

/** Accumulates one invocation's stream evidence; call `observe` per parsed event. */
export class ClaudeZeroCostCreditRefusalTracker {
  private resultSeen = false;
  private resultCount = 0;
  private resultValid = false;
  private billingAssistantBeforeResult = false;
  private disqualified = false;

  /** Any non-blank line after the result means it was not the single final event. */
  noteLineStart(): void {
    if (this.resultSeen) this.disqualified = true;
  }

  markMalformed(): void {
    this.disqualified = true;
  }

  observe(event: JsonObject): void {
    if (this.resultSeen || eventHasWorkEvidence(event)) this.disqualified = true;
    if (event.type === "assistant") {
      const message = isRecord(event.message) ? event.message : undefined;
      const billing =
        event.error === "billing_error" && event.is_api_error_message === true && usageHasRequiredZeros(message?.usage);
      if (!billing) {
        this.disqualified = true;
        return;
      }
      if (!this.resultSeen) this.billingAssistantBeforeResult = true;
      return;
    }
    if (event.type !== "result") return;
    this.resultCount += 1;
    if (this.resultCount > 1) {
      this.disqualified = true;
      return;
    }
    const valid =
      event.is_error === true &&
      event.terminal_reason === "api_error" &&
      typeof event.total_cost_usd === "number" &&
      Number.isFinite(event.total_cost_usd) &&
      event.total_cost_usd === 0 &&
      typeof event.result === "string" &&
      isCreditBalanceText(event.result) &&
      usageHasRequiredZeros(event.usage) &&
      isEmptyRecord(event.modelUsage) &&
      (!Object.hasOwn(event, "model_usage_since_last_result") || isEmptyRecord(event.model_usage_since_last_result));
    if (valid) this.resultValid = true;
    else this.disqualified = true;
    this.resultSeen = true;
  }

  confirmed(): boolean {
    return (
      !this.disqualified &&
      this.billingAssistantBeforeResult &&
      this.resultCount === 1 &&
      this.resultSeen &&
      this.resultValid
    );
  }
}
