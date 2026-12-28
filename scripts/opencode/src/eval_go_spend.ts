/**
 * Go spend capture for named Pi evals (jumi#1323).
 *
 * Sums the valid provider-stated Go allowance on every model request,
 * counting each request once (tool round trips and retries included).
 * Explicit zero is measurable; a missing final usage event, an invalid
 * value, or an unresolved request leaves allowance unknown.
 *
 * For Spark only, the existing list rates may price the trial when the
 * provider states complete input and output totals for every request that
 * cover cached input and reasoning output. Amounts already included in
 * those totals are counted once. SDK defaults, partial counts, and a free
 * SKU cannot establish a price.
 *
 * Numbers only: no logging, no bodies, no prompts, no credentials.
 */

import { isEvalCandidateModel } from "./eval_pi_go_route.ts";
import type { EvalGoRequestResult, EvalSpendDiagnosticRequest } from "./eval_spend_diagnostic.ts";

export { collectEvalGoSpend, type EvalSpendDiagnostic } from "./eval_spend_diagnostic.ts";

export interface EvalGoRequestReceipt {
  /** Valid allowance for this request when stated (explicit zero counts). */
  allowance?: number;
  /** True when this request stated a valid allowance. */
  allowanceValid: boolean;
  /** Complete input total for this request when stated. */
  input?: number;
  /** Complete output total for this request when stated. */
  output?: number;
  /** Cached-input amount when stated (covered by input). */
  cached?: number;
  /** Reasoning amount when stated (covered by output). */
  reasoning?: number;
  /** True when the provider sent a final usage event for this request. */
  hasUsage: boolean;
  /** True when the request never resolved (throw / non-2xx / abort). */
  unresolved: boolean;
}

function cleanAllowance(value: unknown): number | undefined {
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

function cleanCount(value: unknown): number | undefined {
  const num = cleanAllowance(value);
  if (num === undefined) return undefined;
  return Math.floor(num);
}

function allowanceFromRawObject(obj: Record<string, unknown>): number | undefined {
  const direct = cleanAllowance(obj.allowanceUsd ?? obj.allowance);
  if (direct !== undefined) return direct;
  const opencode = obj.opencode;
  if (opencode && typeof opencode === "object" && !(opencode instanceof Map)) {
    const nested = cleanAllowance((opencode as Record<string, unknown>).allowance);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function firstCount(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const found = cleanCount(obj[key]);
    if (found !== undefined) return found;
  }
  return undefined;
}

function countsFromRawObject(obj: Record<string, unknown>): {
  input?: number;
  cached?: number;
  output?: number;
  reasoning?: number;
} {
  const out: { input?: number; cached?: number; output?: number; reasoning?: number } = {};
  const input = firstCount(obj, ["prompt_tokens", "input_tokens", "inputTokens", "input", "tokens_input"]);
  if (input !== undefined) out.input = input;
  const cached = firstCount(obj, [
    "cached_tokens",
    "prompt_cache_hit_tokens",
    "cached_input",
    "cache_read_input_tokens",
    "cache_read",
    "cacheRead",
    "cachedInputTokens",
    "tokens_cache_read",
  ]);
  if (cached !== undefined) out.cached = cached;
  // Nested details objects (OpenAI prompt_tokens_details / input_tokens_details).
  for (const key of ["prompt_tokens_details", "input_tokens_details", "inputTokensDetails"] as const) {
    const nested = obj[key];
    if (nested && typeof nested === "object" && !(nested instanceof Map)) {
      const rec = nested as Record<string, unknown>;
      if (out.cached === undefined) {
        const v = firstCount(rec, ["cached_tokens", "cached_input", "cache_read"]);
        if (v !== undefined) out.cached = v;
      }
    }
  }
  const output = firstCount(obj, ["completion_tokens", "output_tokens", "outputTokens", "output", "tokens_output"]);
  if (output !== undefined) out.output = output;
  const reasoning = firstCount(obj, ["reasoning_tokens", "reasoning", "thinking_tokens", "tokens_reasoning"]);
  if (reasoning !== undefined) out.reasoning = reasoning;
  for (const key of ["completion_tokens_details", "output_tokens_details", "outputTokensDetails"] as const) {
    const nested = obj[key];
    if (nested && typeof nested === "object" && !(nested instanceof Map)) {
      const rec = nested as Record<string, unknown>;
      if (out.reasoning === undefined) {
        const v = firstCount(rec, ["reasoning_tokens", "reasoning", "thinking_tokens"]);
        if (v !== undefined) out.reasoning = v;
      }
    }
  }
  for (const key of ["opencode", "tokens", "usage"] as const) {
    const nested = obj[key];
    if (!nested || typeof nested !== "object" || nested instanceof Map) continue;
    const rec = nested as Record<string, unknown>;
    if (out.input === undefined) {
      const v = firstCount(rec, ["input", "inputTokens", "prompt_tokens", "input_tokens"]);
      if (v !== undefined) out.input = v;
    }
    if (out.cached === undefined) {
      const v = firstCount(rec, ["cache_read", "cached_input", "cachedInputTokens", "cache_read_input_tokens"]);
      if (v !== undefined) out.cached = v;
    }
    if (out.output === undefined) {
      const v = firstCount(rec, ["output", "outputTokens", "completion_tokens", "output_tokens"]);
      if (v !== undefined) out.output = v;
    }
    if (out.reasoning === undefined) {
      const v = firstCount(rec, ["reasoning", "reasoningTokens", "thinking_tokens"]);
      if (v !== undefined) out.reasoning = v;
    }
  }
  return out;
}

function rawUsageCandidates(event: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const push = (v: unknown) => {
    if (v && typeof v === "object" && !(v instanceof Map)) out.push(v as Record<string, unknown>);
  };
  if (!event || typeof event !== "object" || event instanceof Map) return out;
  const rec = event as Record<string, unknown>;
  // Chat Completions: chunk.usage (+ choice.usage fallback).
  push(rec.usage);
  const choices = rec.choices;
  if (Array.isArray(choices)) {
    for (const choice of choices) push((choice as Record<string, unknown>)?.usage);
  }
  // Responses: event.response.usage (+ event.usage).
  const response = rec.response;
  if (response && typeof response === "object" && !(response instanceof Map)) {
    push((response as Record<string, unknown>).usage);
  }
  // Some transports nest the completed response one level deeper.
  for (const key of ["data", "body"] as const) push(rec[key]);
  return out;
}

/**
 * Extract one request's final receipt from a raw provider stream event.
 * Returns `null` when the event carries no usage. Allowance validity,
 * token totals, and nested `opencode` envelopes are handled here so both
 * candidate formats share one parser.
 */
function evalGoReceiptFromStreamEvent(event: unknown): {
  allowance?: number;
  input?: number;
  cached?: number;
  output?: number;
  reasoning?: number;
} | null {
  const candidates = rawUsageCandidates(event);
  if (candidates.length === 0) return null;
  let allowance: number | undefined;
  let input: number | undefined;
  let cached: number | undefined;
  let output: number | undefined;
  let reasoning: number | undefined;
  let seen = false;
  for (const candidate of candidates) {
    const foundAllowance = allowanceFromRawObject(candidate);
    if (foundAllowance !== undefined && allowance === undefined) {
      allowance = foundAllowance;
      seen = true;
    }
    // Invalid allowance values (negative / non-finite / wrong type) leave
    // the receipt unknown: record the presence so the caller can fail the
    // trial instead of silently pricing a partial sum.
    const rawAllowancePresent =
      candidate.allowanceUsd !== undefined ||
      candidate.allowance !== undefined ||
      (candidate.opencode &&
        typeof candidate.opencode === "object" &&
        (candidate.opencode as Record<string, unknown>).allowance !== undefined);
    if (rawAllowancePresent) seen = true;
    const cells = countsFromRawObject(candidate);
    if (cells.input !== undefined && input === undefined) {
      input = cells.input;
      seen = true;
    }
    if (cells.cached !== undefined && cached === undefined) {
      cached = cells.cached;
      seen = true;
    }
    if (cells.output !== undefined && output === undefined) {
      output = cells.output;
      seen = true;
    }
    if (cells.reasoning !== undefined && reasoning === undefined) {
      reasoning = cells.reasoning;
      seen = true;
    }
  }
  if (!seen) return null;
  return {
    ...(allowance !== undefined ? { allowance } : {}),
    ...(input !== undefined ? { input } : {}),
    ...(cached !== undefined ? { cached } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
  };
}

/** Parse SSE text for the final per-request receipt (last usage wins). */
function evalGoReceiptFromSseText(text: string): {
  allowance?: number;
  allowancePresent: boolean;
  allowanceValid: boolean;
  input?: number;
  output?: number;
  cached?: number;
  reasoning?: number;
  hasUsage: boolean;
  ignoredInvalidJson: boolean;
} {
  let allowance: number | undefined;
  let allowancePresent = false;
  let allowanceValid = false;
  let input: number | undefined;
  let output: number | undefined;
  let cached: number | undefined;
  let reasoning: number | undefined;
  let hasUsage = false;
  let ignoredInvalidJson = false;
  const lines = text.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice("data:".length).trim();
    if (!payload || payload === "[DONE]") continue;
    let event: unknown;
    try {
      event = JSON.parse(payload);
    } catch {
      ignoredInvalidJson = true;
      continue;
    }
    const receipt = evalGoReceiptFromStreamEvent(event);
    if (!receipt) continue;
    hasUsage = true;
    // Allowance: last stated value wins per request; an invalid raw value
    // marks the request unknown even when tokens are present.
    const candidates = rawUsageCandidates(event);
    let sawRawAllowance = false;
    let validAllowance: number | undefined;
    for (const candidate of candidates) {
      const rawPresent =
        candidate.allowanceUsd !== undefined ||
        candidate.allowance !== undefined ||
        (candidate.opencode &&
          typeof candidate.opencode === "object" &&
          (candidate.opencode as Record<string, unknown>).allowance !== undefined);
      if (rawPresent) sawRawAllowance = true;
      const found = allowanceFromRawObject(candidate);
      if (found !== undefined && validAllowance === undefined) validAllowance = found;
    }
    if (sawRawAllowance) {
      allowancePresent = true;
      if (validAllowance !== undefined) {
        allowance = validAllowance;
        allowanceValid = true;
      } else {
        allowance = undefined;
        allowanceValid = false;
      }
    }
    if (receipt.input !== undefined) input = receipt.input;
    if (receipt.cached !== undefined) cached = receipt.cached;
    if (receipt.output !== undefined) output = receipt.output;
    if (receipt.reasoning !== undefined) reasoning = receipt.reasoning;
  }
  return {
    ...(allowance !== undefined ? { allowance } : {}),
    allowancePresent,
    allowanceValid,
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cached !== undefined ? { cached } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    hasUsage,
    ignoredInvalidJson,
  };
}

/**
 * Fetch wrapper that records one receipt per model request for eval spend.
 * Each fetch counts once (tool round trips and retries included). A fetch
 * that throws, returns a non-2xx status, or carries no final usage event
 * leaves that request unknown. Clone the body so the SDK still reads the
 * original stream.
 */
export function createEvalGoSpendCapture(originalFetch: typeof fetch): {
  fetch: typeof fetch;
  receipts: () => Promise<EvalGoRequestReceipt[]>;
  requests: () => EvalSpendDiagnosticRequest[];
} {
  const pending: Promise<EvalGoRequestReceipt>[] = [];
  const observed: EvalSpendDiagnosticRequest[] = [];
  const unresolved: EvalGoRequestReceipt = { allowanceValid: false, hasUsage: false, unresolved: true };
  const wrapped = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const index = pending.length;
    observed.push({ status: null, result: "fetch-threw" });
    let settle!: (receipt: EvalGoRequestReceipt) => void;
    pending.push(new Promise<EvalGoRequestReceipt>((resolve) => (settle = resolve)));
    let response: Response;
    try {
      response = await originalFetch(input as string, init);
    } catch (err) {
      observed[index] = { status: null, result: "fetch-threw" };
      settle(unresolved);
      throw err;
    }
    const rawStatus = response.status;
    const status = typeof rawStatus === "number" && Number.isFinite(rawStatus) ? rawStatus : null;
    if (typeof rawStatus === "number" && (rawStatus < 200 || rawStatus > 299)) {
      observed[index] = { status, result: "non-2xx" };
      settle(unresolved);
      return response;
    }
    void (async () => {
      let clone: Response;
      try {
        clone = response.clone();
      } catch {
        observed[index] = { status, result: "clone-failed" };
        settle(unresolved);
        return;
      }
      let text: string;
      try {
        text = await clone.text();
      } catch {
        observed[index] = { status, result: "read-failed" };
        settle(unresolved);
        return;
      }
      let receipt: ReturnType<typeof evalGoReceiptFromSseText>;
      try {
        receipt = evalGoReceiptFromSseText(text);
      } catch {
        observed[index] = { status, result: "parse-failed" };
        settle(unresolved);
        return;
      }
      const result: EvalGoRequestResult = !receipt.hasUsage
        ? "no-recognized-usage"
        : !receipt.allowancePresent
          ? "allowance-absent"
          : receipt.allowanceValid
            ? "allowance-valid"
            : "allowance-invalid";
      observed[index] = { status, result, ignoredInvalidJson: receipt.ignoredInvalidJson };
      if (!receipt.hasUsage) {
        settle({ allowanceValid: false, hasUsage: false, unresolved: false });
        return;
      }
      const allowanceValid = receipt.allowancePresent && receipt.allowanceValid;
      settle({
        ...(receipt.allowance !== undefined && allowanceValid ? { allowance: receipt.allowance } : {}),
        allowanceValid,
        ...(receipt.input !== undefined ? { input: receipt.input } : {}),
        ...(receipt.output !== undefined ? { output: receipt.output } : {}),
        ...(receipt.cached !== undefined ? { cached: receipt.cached } : {}),
        ...(receipt.reasoning !== undefined ? { reasoning: receipt.reasoning } : {}),
        hasUsage: true,
        unresolved: false,
      });
    })().catch(() => {
      observed[index] = { status, result: "parse-failed" };
      settle(unresolved);
    });
    return response;
  }) as typeof fetch;
  return {
    fetch: wrapped,
    receipts: async () => await Promise.all(pending),
    requests: () => observed.slice(),
  };
}

/** List prices for Spark, shared with `eval_harness`. */
const EVAL_GO_SPARK_INPUT_USD_PER_M = 0.1;
const EVAL_GO_SPARK_OUTPUT_USD_PER_M = 0.2;

/**
 * Spend for one trial from per-request receipts. Prefers the summed valid
 * allowance (explicit zero counts); a missing/invalid/unresolved request
 * makes allowance unknown. For Spark only, prices complete input+output
 * totals for every request (covering cached/reasoning, counted once).
 * SDK defaults (no usage event), partial counts, and a free SKU cannot
 * establish a price.
 */
export function evalSpendFromGoReceipts(
  receipts: readonly EvalGoRequestReceipt[],
  opts: { model?: string; sku?: string }
): { spendUsd: number | null; spendSource: "allowance" | "list-estimate" | "unknown"; usage: unknown } {
  const model = (opts.model ?? "").trim();
  const sku = (opts.sku ?? "").trim().toLowerCase();
  const isCandidate = isEvalCandidateModel(model);
  let allowanceSum = 0;
  let allowanceComplete = receipts.length > 0;
  let inputSum = 0;
  let outputSum = 0;
  let tokensComplete = receipts.length > 0;
  let seenAnyUsage = false;
  for (const receipt of receipts) {
    if (receipt.unresolved || !receipt.hasUsage || !receipt.allowanceValid || receipt.allowance === undefined) {
      allowanceComplete = false;
    } else {
      allowanceSum += receipt.allowance;
    }
    const inputOk = receipt.hasUsage && !receipt.unresolved && receipt.input !== undefined;
    const outputOk = receipt.hasUsage && !receipt.unresolved && receipt.output !== undefined;
    if (receipt.hasUsage && !receipt.unresolved && (receipt.input !== undefined || receipt.output !== undefined)) {
      seenAnyUsage = true;
    }
    // Cached/reasoning are covered by the totals: when stated they must be
    // covered (cached <= input, reasoning <= output), otherwise incomplete.
    let covered = true;
    if (receipt.cached !== undefined) {
      if (receipt.input === undefined || receipt.cached > receipt.input) covered = false;
    }
    if (receipt.reasoning !== undefined) {
      if (receipt.output === undefined || receipt.reasoning > receipt.output) covered = false;
    }
    if (inputOk && outputOk && covered) {
      inputSum += receipt.input as number;
      outputSum += receipt.output as number;
    } else {
      tokensComplete = false;
    }
  }
  if (allowanceComplete) {
    const usage: Record<string, number> = {};
    if (seenAnyUsage) {
      if (inputSum > 0 || tokensComplete) usage.inputTokens = inputSum;
      else if (receipts.some((r) => r.input !== undefined)) usage.inputTokens = inputSum;
      if (outputSum > 0 || tokensComplete) usage.outputTokens = outputSum;
      else if (receipts.some((r) => r.output !== undefined)) usage.outputTokens = outputSum;
    }
    return {
      spendUsd: allowanceSum,
      spendSource: "allowance",
      usage: Object.keys(usage).length > 0 ? usage : null,
    };
  }
  const freeSku = sku === "free";
  if (!isCandidate && !freeSku && tokensComplete) {
    const spend =
      (inputSum / 1_000_000) * EVAL_GO_SPARK_INPUT_USD_PER_M + (outputSum / 1_000_000) * EVAL_GO_SPARK_OUTPUT_USD_PER_M;
    return {
      spendUsd: spend,
      spendSource: "list-estimate",
      usage: { inputTokens: inputSum, outputTokens: outputSum },
    };
  }
  // Keep known totals even when the trial is unmeasurable.
  const usage: Record<string, number> = {};
  let knownInput = 0;
  let knownOutput = 0;
  let hasKnownInput = false;
  let hasKnownOutput = false;
  for (const receipt of receipts) {
    if (receipt.input !== undefined && !receipt.unresolved) {
      knownInput += receipt.input;
      hasKnownInput = true;
    }
    if (receipt.output !== undefined && !receipt.unresolved) {
      knownOutput += receipt.output;
      hasKnownOutput = true;
    }
  }
  if (hasKnownInput) usage.inputTokens = knownInput;
  if (hasKnownOutput) usage.outputTokens = knownOutput;
  return { spendUsd: null, spendSource: "unknown", usage: Object.keys(usage).length > 0 ? usage : null };
}
