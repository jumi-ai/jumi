/**
 * Claude safety-classifier refusal detection and settings guard (jumi#1472).
 *
 * Claude Code silently re-runs a request flagged by its safety classifiers on
 * an older Claude model (Opus 5.5 -> Opus 4.8/5, Opus 5.6 -> Opus 4.8/5/5.5).
 * Every Claude spawn turns that off at command-line settings precedence with
 * `{"switchModelsOnFlag":false}`. A refusal the structured stream still
 * reports (or an Opus model swap visible in `modelUsage`) is carried as
 * structured data through the legacy and Pi adapters and follows the existing
 * policy-refusal hop path.
 *
 * Classification reads only structured stream fields (stop reason, refusal
 * category/model-swap events, error result markers) and usage model names.
 * Prompt text is never read, stored, or logged here.
 *
 * Upstream docs: https://code.claude.com/docs/en/settings-reference#switchmodelsonflag
 * and https://code.claude.com/docs/en/model-config#automatic-model-fallback.
 * Captured live against claude 2.1.352 by the loopback probes (the pinned
 * binary is re-checked by those probes): flagged responses emit `system`
 * `model_refusal_fallback` (with a second model request and `modelUsage`
 * entry) unless command-line `--settings` sets `switchModelsOnFlag: false`,
 * which emits `model_refusal_no_fallback`, an assistant
 * `stop_reason: "refusal"` + `stop_details.category`, and a `result` event
 * with `is_error: true` and `stop_reason: "refusal"`. The same command-line
 * settings set `alwaysThinkingEnabled: true`: a checkout
 * `.claude/settings.json` with `alwaysThinkingEnabled: false` omitted the
 * `thinking` request field, and Opus 5.6 errors on a thinking-off request.
 */

import { isRecord } from "./util/object.ts";

/** Command-line settings JSON every Claude spawn passes; outranks HOME and checkout files. */
export const CLAUDE_SWITCH_MODELS_OFF_SETTINGS_JSON = JSON.stringify({
  switchModelsOnFlag: false,
  alwaysThinkingEnabled: true,
});

type ClaudeRefusalReason = "refusal" | "model-mismatch";

/** Structured refusal attached to an engine result/error and Pi adapter result. */
export interface ClaudeRefusal {
  reason: ClaudeRefusalReason;
  /** Claude's refusal category from the structured stream, when stated (for example `cyber`). */
  category?: string;
  /** Structured stop reason that marked the refusal, when stated. */
  stopReason?: string;
  /** Model this spawn requested. */
  requestedModel?: string;
  /** Model names observed in the run's structured usage. */
  observedModels?: string[];
  /** Different Opus model ids observed in usage when `reason` is `model-mismatch`. */
  mismatchModels?: string[];
  /** Model the CLI named as the refused session's original model. */
  originalModel?: string;
  /** Model the CLI named as its fallback target (must stay absent with the switch off). */
  fallbackModel?: string;
}

/** Accumulated structured signals from one Claude stream-json stream. */
export interface ClaudeStreamInspection {
  refused: boolean;
  errorResult: boolean;
  category?: string;
  stopReason?: string;
  originalModel?: string;
  fallbackModel?: string;
  usageModels: string[];
}

export function createClaudeStreamInspection(): ClaudeStreamInspection {
  return { refused: false, errorResult: false, usageModels: [] };
}

function textField(record: Record<string, unknown>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = record[name];
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function boolField(record: Record<string, unknown>, ...names: string[]): boolean | undefined {
  for (const name of names) {
    const value = record[name];
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

function addModel(state: ClaudeStreamInspection, value: unknown): void {
  if (typeof value !== "string") return;
  const model = value.trim();
  if (!model || model.startsWith("<")) return;
  if (!state.usageModels.includes(model)) state.usageModels.push(model);
}

function recordCategory(state: ClaudeStreamInspection, value: unknown): void {
  if (typeof value === "string" && value.trim() && !state.category) state.category = value.trim();
}

function recordModelUsage(state: ClaudeStreamInspection, value: unknown): void {
  if (!isRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    const canonical = isRecord(entry) ? textField(entry, "canonicalModel", "canonical_model") : undefined;
    addModel(state, canonical ?? key);
    if (canonical) addModel(state, key);
  }
}

function inspectStopDetails(state: ClaudeStreamInspection, details: unknown): void {
  if (!isRecord(details)) return;
  const category = textField(details, "category");
  if (category) {
    state.refused = true;
    recordCategory(state, category);
  }
}

function isRefusalErrorResult(event: Record<string, unknown>): boolean {
  const stop = textField(event, "stop_reason", "stopReason");
  if (stop?.toLowerCase() === "refusal") return true;
  const apiErrorType = textField(event, "api_error_type", "apiErrorType");
  return apiErrorType?.toLowerCase() === "refusal";
}

/**
 * Fold one parsed stream-json event into the inspection. Only structured
 * fields are read: stop reason, stop-details category, model-refusal system
 * events, API refusal error type, and modelUsage entries.
 */
export function inspectClaudeStreamEvent(event: Record<string, unknown>, state: ClaudeStreamInspection): void {
  const type = textField(event, "type");
  if (type === "system") {
    const subtype = textField(event, "subtype") ?? "";
    if (subtype.startsWith("model_refusal")) {
      state.refused = true;
      recordCategory(state, textField(event, "api_refusal_category", "apiRefusalCategory"));
      const original = textField(event, "original_model", "originalModel");
      if (original && !state.originalModel) state.originalModel = original;
      const fallback = textField(event, "fallback_model", "fallbackModel");
      if (fallback && !state.fallbackModel) state.fallbackModel = fallback;
    }
    return;
  }
  if (type === "user") {
    if (boolField(event, "refusal_retry", "refusalRetry") === true || textField(event, "refused_message_id")) {
      state.refused = true;
    }
    return;
  }
  if (type === "assistant") {
    const message = isRecord(event.message) ? event.message : undefined;
    if (message) {
      const stop = textField(message, "stop_reason", "stopReason");
      if (stop) {
        if (stop.toLowerCase() === "refusal") {
          state.refused = true;
          if (!state.stopReason) state.stopReason = stop;
        }
      }
      inspectStopDetails(state, message.stop_details ?? message.stopDetails);
      const apiErrorType = textField(message, "api_error_type", "apiErrorType");
      if (apiErrorType?.toLowerCase() === "refusal") state.refused = true;
      const errorType = textField(message, "error");
      if (errorType?.toLowerCase() === "refusal") state.refused = true;
      const model = textField(message, "model");
      if (model && !model.startsWith("<")) addModel(state, model);
    }
    if (textField(event, "api_error_type", "apiErrorType")?.toLowerCase() === "refusal") state.refused = true;
    if (textField(event, "error")?.toLowerCase() === "refusal") state.refused = true;
    return;
  }
  if (type === "result") {
    const stop = textField(event, "stop_reason", "stopReason");
    if (stop?.toLowerCase() === "refusal") {
      state.refused = true;
      if (!state.stopReason) state.stopReason = stop;
    }
    inspectStopDetails(state, event.stop_details ?? event.stopDetails);
    const apiErrorType = textField(event, "api_error_type", "apiErrorType");
    if (apiErrorType?.toLowerCase() === "refusal") state.refused = true;
    recordCategory(state, event.api_refusal_category ?? event.apiRefusalCategory);
    const isError = boolField(event, "is_error", "isError") === true;
    if (isError) {
      state.errorResult = true;
      if (isRefusalErrorResult(event)) state.refused = true;
    }
    recordModelUsage(state, event.modelUsage ?? event.model_usage);
  }
}

const FULL_OPUS_MODEL_RE = /^(?:anthropic\/)?claude-opus-(\d+)((?:-\d+)*)$/i;

function parseOpusTokens(model: string): { major: number; minor: number } | undefined {
  const trimmed = model.trim().replace(/\[[^\]]+\]$/, "");
  const match = FULL_OPUS_MODEL_RE.exec(trimmed);
  if (!match) return undefined;
  const tokens = (match[2] ?? "").split("-").filter(Boolean);
  // A trailing 8-digit date suffix (`...-20251101`) is a snapshot date, not a version.
  if (tokens.length > 0 && /^\d{8}$/.test(tokens[tokens.length - 1]!)) tokens.pop();
  if (tokens.length > 1) return undefined;
  const major = Number(match[1]);
  const minor = tokens.length === 1 ? Number(tokens[0]) : 0;
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return undefined;
  return { major, minor };
}

/** True for a full Opus model id (for example `claude-opus-5-5`), never an alias like `opus`. */
function isFullOpusModelId(model: string | null | undefined): boolean {
  return typeof model === "string" && parseOpusTokens(model) !== undefined;
}

const MODEL_ALIAS_RE = /^[a-z][a-z0-9]*$/i;

/** True for a model alias (for example `opus`, `sonnet`), never a full id like `claude-sonnet-5`. */
function isModelAlias(model: string | null | undefined): boolean {
  return typeof model === "string" && MODEL_ALIAS_RE.test(model.trim().replace(/\[[^\]]+\]$/, ""));
}

/** Normalized Opus version (`major.minor`), or undefined for aliases/non-Opus ids. */
function claudeOpusVersion(model: string | null | undefined): string | undefined {
  if (typeof model !== "string") return undefined;
  const parsed = parseOpusTokens(model);
  return parsed ? `${parsed.major}.${parsed.minor}` : undefined;
}

/** Opus models in `observed` whose version differs from the requested full Opus id. */
function differentOpusModels(requestedModel: string, observedModels: readonly string[]): string[] {
  const requested = claudeOpusVersion(requestedModel);
  if (!requested) return [];
  const out: string[] = [];
  for (const observed of observedModels) {
    const version = claudeOpusVersion(observed);
    if (version && version !== requested && !out.includes(observed)) out.push(observed);
  }
  return out;
}

export interface ClaudeRefusalCheck {
  refusal?: ClaudeRefusal;
  /** True when the requested model is an alias, so the usage model check was skipped. */
  aliasSkipped: boolean;
}

/**
 * Decide whether one finished Claude run is refused. A structured stream
 * refusal wins as the reason; otherwise a full requested Opus id whose usage
 * names a different Opus version is refused (Sonnet/Haiku auxiliary entries
 * are recorded, never failure). An alias requested model skips the model check
 * and reports `aliasSkipped`; a full non-Opus id has no Opus version to check.
 */
export function checkClaudeRefusal(input: {
  requestedModel: string;
  inspection: Pick<
    ClaudeStreamInspection,
    "refused" | "category" | "stopReason" | "originalModel" | "fallbackModel" | "usageModels"
  >;
  usageModels?: readonly string[];
}): ClaudeRefusalCheck {
  const requested = input.requestedModel?.trim() ?? "";
  const observedModels: string[] = [];
  for (const model of [...input.inspection.usageModels, ...(input.usageModels ?? [])]) {
    if (model && !observedModels.includes(model)) observedModels.push(model);
  }
  const fullOpus = isFullOpusModelId(requested);
  const mismatchModels = fullOpus ? differentOpusModels(requested, observedModels) : [];
  const structuredRefusal = input.inspection.refused === true;
  const aliasSkipped = isModelAlias(requested);
  if (!structuredRefusal && mismatchModels.length === 0) {
    return { aliasSkipped };
  }
  return {
    aliasSkipped,
    refusal: {
      reason: structuredRefusal ? "refusal" : "model-mismatch",
      ...(input.inspection.category ? { category: input.inspection.category } : {}),
      ...(input.inspection.stopReason ? { stopReason: input.inspection.stopReason } : {}),
      ...(requested ? { requestedModel: requested } : {}),
      ...(observedModels.length > 0 ? { observedModels } : {}),
      ...(mismatchModels.length > 0 ? { mismatchModels } : {}),
      ...(input.inspection.originalModel ? { originalModel: input.inspection.originalModel } : {}),
      ...(input.inspection.fallbackModel ? { fallbackModel: input.inspection.fallbackModel } : {}),
    },
  };
}

/** Visible failure reason for a refused run; never contains prompt text. */
export function claudeRefusalMessage(refusal: ClaudeRefusal): string {
  const details: string[] = [];
  if (refusal.category) details.push(`category: ${refusal.category}`);
  if (refusal.requestedModel) details.push(`requested model: ${refusal.requestedModel}`);
  if (refusal.mismatchModels && refusal.mismatchModels.length > 0) {
    details.push(`usage shows: ${refusal.mismatchModels.join(", ")}`);
  } else if (refusal.fallbackModel) {
    details.push(`fallback model: ${refusal.fallbackModel}`);
  }
  if (refusal.stopReason) details.push(`stop reason: ${refusal.stopReason}`);
  return `Claude safety classifier refused the request${details.length > 0 ? ` (${details.join("; ")})` : ""}`;
}

function singleLineLogValue(value: string | undefined): string {
  return (value ?? "unknown").replace(/\s+/g, " ").trim().slice(0, 120) || "unknown";
}

/** Single-line refusal log naming the runner/route, requested model, and category when present. */
export function formatClaudeRefusalLog(refusal: ClaudeRefusal, runnerOrRoute: string): string {
  const fields = [
    `runner=${singleLineLogValue(runnerOrRoute)}`,
    `requested_model=${singleLineLogValue(refusal.requestedModel)}`,
    `reason=${refusal.reason}`,
  ];
  if (refusal.category) fields.push(`category=${singleLineLogValue(refusal.category)}`);
  if (refusal.stopReason) fields.push(`stop_reason=${singleLineLogValue(refusal.stopReason)}`);
  if (refusal.mismatchModels && refusal.mismatchModels.length > 0) {
    fields.push(`observed_models=${singleLineLogValue(refusal.mismatchModels.join(","))}`);
  } else if (refusal.observedModels && refusal.observedModels.length > 0) {
    fields.push(`observed_models=${singleLineLogValue(refusal.observedModels.join(","))}`);
  }
  if (refusal.fallbackModel) fields.push(`fallback_model=${singleLineLogValue(refusal.fallbackModel)}`);
  return `claude refusal: ${fields.join(" ")}`;
}

/** Narrow runtime check for a refusal passed through a Pi assistant message field. */
export function isClaudeRefusal(value: unknown): value is ClaudeRefusal {
  if (!isRecord(value)) return false;
  if (value.reason !== "refusal" && value.reason !== "model-mismatch") return false;
  if (value.category !== undefined && typeof value.category !== "string") return false;
  if (value.stopReason !== undefined && typeof value.stopReason !== "string") return false;
  if (value.requestedModel !== undefined && typeof value.requestedModel !== "string") return false;
  if (
    value.observedModels !== undefined &&
    (!Array.isArray(value.observedModels) || value.observedModels.some((entry) => typeof entry !== "string"))
  ) {
    return false;
  }
  if (
    value.mismatchModels !== undefined &&
    (!Array.isArray(value.mismatchModels) || value.mismatchModels.some((entry) => typeof entry !== "string"))
  ) {
    return false;
  }
  if (value.originalModel !== undefined && typeof value.originalModel !== "string") return false;
  if (value.fallbackModel !== undefined && typeof value.fallbackModel !== "string") return false;
  return true;
}
