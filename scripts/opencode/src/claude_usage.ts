/**
 * Parent-side parser for `claude -p --output-format stream-json --verbose`.
 *
 * Token usage comes from the final `result` event's `modelUsage` (top-level
 * `usage` undercounts and omits side models such as the Haiku classifier).
 * When the child is killed before `result` (timeout, 143), fall back to the
 * per-message `assistant` usage seen so far. Everything is fail-open: lines
 * that are not stream-json are kept as plain output text.
 */

import {
  type ClaudeStreamInspection,
  createClaudeStreamInspection,
  inspectClaudeStreamEvent,
} from "./claude_refusal.ts";
import { ClaudeZeroCostCreditRefusalTracker } from "./claude_zero_cost.ts";
import { parseClaudeRateLimitEvent } from "./quota_samples.ts";
import type { QuotaReading } from "./subscription_quota.ts";
import { type ModelTokenUsage, TOKEN_TYPES, type TokenType } from "./token_metrics.ts";
import { isRecord } from "./util/object.ts";

type JsonObject = Record<string, unknown>;

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function emptyTokens(): Record<TokenType, number> {
  return Object.fromEntries(TOKEN_TYPES.map((tokenType) => [tokenType, 0])) as Record<TokenType, number>;
}

function addTokens(usage: ModelTokenUsage, model: string, tokens: Record<TokenType, number>): void {
  const current = usage.get(model) ?? emptyTokens();
  for (const tokenType of TOKEN_TYPES) current[tokenType] += tokens[tokenType];
  usage.set(model, current);
}

function modelLabel(value: unknown, fallback = "unknown"): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function parseClaudeModelUsage(modelUsage: unknown): ModelTokenUsage | undefined {
  if (!isRecord(modelUsage)) return undefined;
  const usage: ModelTokenUsage = new Map();
  for (const [key, value] of Object.entries(modelUsage)) {
    if (!isRecord(value)) continue;
    addTokens(usage, modelLabel(value.canonicalModel, modelLabel(key)), {
      input: count(value.inputTokens),
      cached_input: count(value.cacheReadInputTokens),
      output: count(value.outputTokens),
      cache_write: count(value.cacheCreationInputTokens),
      reasoning: count(value.thinkingTokens),
    });
  }
  return usage.size > 0 ? usage : undefined;
}

/**
 * One `hook_no_verdict` informational event from the pinned binary's
 * stream-json output: a hook that could not run or timed out, after which
 * the binary continued without that hook's verdict. Captured live from
 * claude 2.1.348 (`claude_flag_probe.ts`): a timed-out hook and an unfound
 * hook command emit this event; a hook exiting 1 or returning invalid
 * JSON emits nothing in stream-json mode, and an exit-2 block is a tool
 * refusal, not a no-verdict.
 */
export interface ClaudeHookNoVerdict {
  readonly hookEvent?: string;
  readonly timedOut?: boolean;
  readonly pluginId?: string;
  readonly content?: string;
}

export class ClaudeStreamParser {
  private readonly decoder = new TextDecoder();
  private readonly now: () => number;
  private readonly quotaEvents: QuotaReading[] = [];
  private quotaSeen = false;
  private quotaIgnored = false;
  private buffer = "";
  private readonly textParts: string[] = [];
  private readonly noVerdictHooks: ClaudeHookNoVerdict[] = [];
  private resultUsage: ModelTokenUsage | undefined;
  private readonly assistantUsage = new Map<string, { model: string; tokens: Record<TokenType, number> }>();
  private readonly streamInspection = createClaudeStreamInspection();
  private anonymousMessages = 0;
  private resultCostUsd: number | undefined;
  private lastSessionId: string | undefined;
  private readonly zeroCostRefusal = new ClaudeZeroCostCreditRefusalTracker();

  constructor(opts?: { now?: () => number }) {
    this.now = opts?.now ?? Date.now;
  }

  /** Drain subscription quota readings parsed since the last call, in arrival order. */
  takeQuotaReadings(): QuotaReading[] {
    return this.quotaEvents.splice(0);
  }

  /** Whether any rate_limit_event carried a reading, and whether one was malformed or expired. */
  quotaSampleState(): { seen: boolean; ignored: boolean } {
    return { seen: this.quotaSeen, ignored: this.quotaIgnored };
  }

  push(chunk: Uint8Array): void {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      this.parseLine(this.buffer.slice(0, newline));
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf("\n");
    }
  }

  end(): void {
    this.buffer += this.decoder.decode();
    if (this.buffer) this.parseLine(this.buffer);
    this.buffer = "";
  }

  /** Human-readable stdout: the `result` text plus any non-stream-json lines. */
  text(): string {
    return this.textParts.join("\n");
  }

  /** Hooks that gave no verdict, in arrival order. Empty on a clean run. */
  hookNoVerdicts(): readonly ClaudeHookNoVerdict[] {
    return this.noVerdictHooks;
  }

  usage(): ModelTokenUsage | undefined {
    if (this.resultUsage) return this.resultUsage;
    if (this.assistantUsage.size === 0) return undefined;
    const usage: ModelTokenUsage = new Map();
    for (const { model, tokens } of this.assistantUsage.values()) addTokens(usage, model, tokens);
    return usage;
  }

  /** Claude Code's own session spend estimate from the final `result` event, when present. */
  costUsd(): number | undefined {
    return this.resultCostUsd;
  }

  /** Claude session id seen in the stream (result or earlier event), when present. */
  sessionId(): string | undefined {
    return this.lastSessionId;
  }

  /** Structured refusal signals collected from the stream-json events. */
  inspection(): ClaudeStreamInspection {
    return this.streamInspection;
  }

  /**
   * True only when this stream is the clean zero-cost credit refusal: a
   * zero-usage `billing_error` assistant followed by a single final zero-cost
   * `api_error` result carrying the credit phrase, with no work evidence
   * anywhere else in the invocation.
   */
  zeroCostCreditRefusal(): boolean {
    return this.zeroCostRefusal.confirmed();
  }

  private parseLine(rawLine: string): void {
    const line = rawLine.replace(/\r$/, "");
    if (!line.trim()) return;
    this.zeroCostRefusal.noteLineStart();
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      this.textParts.push(line);
      this.zeroCostRefusal.markMalformed();
      return;
    }
    if (!isRecord(event) || typeof event.type !== "string") {
      this.textParts.push(line);
      this.zeroCostRefusal.markMalformed();
      return;
    }
    inspectClaudeStreamEvent(event, this.streamInspection);
    this.zeroCostRefusal.observe(event);
    if (typeof event.session_id === "string" && event.session_id.trim()) {
      this.lastSessionId = event.session_id.trim();
    }
    if (event.type === "rate_limit_event") {
      const parsed = parseClaudeRateLimitEvent(event, this.now());
      if (parsed.readings.length > 0) {
        this.quotaSeen = true;
        this.quotaEvents.push(...parsed.readings);
      }
      if (parsed.ignored || parsed.readings.length === 0) this.quotaIgnored = true;
      return;
    }
    if (event.tag === "hook_no_verdict" && isRecord(event.hook_no_verdict)) {
      const noVerdict = event.hook_no_verdict;
      this.noVerdictHooks.push({
        ...(typeof noVerdict.hook_event === "string" ? { hookEvent: noVerdict.hook_event } : {}),
        ...(typeof noVerdict.timed_out === "boolean" ? { timedOut: noVerdict.timed_out } : {}),
        ...(typeof noVerdict.plugin_id === "string" ? { pluginId: noVerdict.plugin_id } : {}),
        ...(typeof event.content === "string" && event.content ? { content: event.content } : {}),
      });
    }
    if (event.type === "result") {
      if (typeof event.result === "string" && event.result) this.textParts.push(event.result);
      this.resultUsage = parseClaudeModelUsage(event.modelUsage) ?? this.resultUsage;
      if (
        typeof event.total_cost_usd === "number" &&
        Number.isFinite(event.total_cost_usd) &&
        event.total_cost_usd >= 0
      ) {
        this.resultCostUsd = event.total_cost_usd;
      }
      return;
    }
    if (event.type === "assistant" && isRecord(event.message)) this.recordAssistant(event.message);
  }

  private recordAssistant(message: JsonObject): void {
    const usage = message.usage;
    if (!isRecord(usage)) return;
    // stream-json repeats one message per content block with the same id and
    // usage; keep the latest copy rather than summing duplicates.
    const id = typeof message.id === "string" && message.id ? message.id : `anonymous-${this.anonymousMessages++}`;
    this.assistantUsage.set(id, {
      model: modelLabel(message.model),
      tokens: {
        input: count(usage.input_tokens),
        cached_input: count(usage.cache_read_input_tokens),
        output: count(usage.output_tokens),
        cache_write: count(usage.cache_creation_input_tokens),
        reasoning: 0,
      },
    });
  }
}
