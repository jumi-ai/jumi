/**
 * One fresh, stateless Claude helper invocation for one Pi model turn (jumi#1615).
 *
 * Pi owns history, tools, approvals and scheduling. The unmodified helper
 * runs inference only in a fresh empty HOME/config/cwd per turn, sends the
 * resolved Pi system prompt, active tool schemas and separate history from
 * stdin, and must answer with the strict JSON envelope parsed in
 * `pi_claude_response.ts`. A rejected envelope returns a redacted provider
 * error before Pi sees any tool call.
 */

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { claudeRefusalMessage } from "./claude_refusal.ts";
import { PI_CLAUDE_EFFORT } from "./pi_claude_constants.ts";
import { classifyPiClaudeError } from "./pi_claude_failures.ts";
import { buildPiClaudeArgv, buildPiClaudeEnv, redactPiClaudeText } from "./pi_claude_invocation.ts";
import { buildPiClaudePrompt, resolvePiClaudeTurn } from "./pi_claude_prompt.ts";
import {
  interpretPiClaudeStream,
  type PiClaudeStreamUsage,
  type PiClaudeToolCall,
  parsePiClaudeStream,
} from "./pi_claude_response.ts";
import { assertPiClaudeRequest } from "./pi_claude_routing.ts";
import type { PiClaudeTurnOutcome } from "./pi_claude_usage_limit.ts";
import { isRecord } from "./util/object.ts";

export interface PiClaudeStreamSimpleOptions {
  requestedModel: string;
  token: string;
  parentEnv: Record<string, string | undefined>;
  sessionHome: string;
  anthropicBaseUrl?: string;
}

export type PiClaudeStreamFn = (model: unknown, context: unknown, options?: Record<string, unknown>) => unknown;

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function zeroUsage(): Usage {
  return { totalTokens: 0, cost: { ...ZERO_COST } } as unknown as Usage;
}

function messageUsage(usage: PiClaudeStreamUsage | undefined): Usage {
  if (!usage) return zeroUsage();
  const cacheRead = usage.cacheReadTokens;
  const cacheWrite = usage.cacheWriteTokens;
  const total = usage.inputTokens + usage.outputTokens + (cacheRead ?? 0) + (cacheWrite ?? 0);
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(usage.reasoningTokens !== undefined ? { reasoning: usage.reasoningTokens } : {}),
    totalTokens: total,
    cost: { ...ZERO_COST },
  } as unknown as Usage;
}

function redactJson(value: unknown, token: string): unknown {
  if (typeof value === "string") return redactPiClaudeText(value, token);
  if (Array.isArray(value)) return value.map((entry) => redactJson(entry, token));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[redactPiClaudeText(key, token)] = redactJson(entry, token);
    }
    return out;
  }
  return value;
}

interface StreamMessageShape {
  role: "assistant";
  content: unknown[];
  api: string;
  provider: string;
  model: string;
  usage: Usage;
  stopReason: "pending" | "stop" | "toolUse" | "error" | "aborted";
  errorMessage?: string;
  claudeRefusal?: unknown;
  piClaudeTurn?: PiClaudeTurnOutcome;
  timestamp: number;
}

function pushError(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  input: {
    model: { api: string; provider: string };
    requestedModel: string;
    message: string;
    usage?: PiClaudeStreamUsage;
    refusal?: unknown;
    turn?: PiClaudeTurnOutcome;
    aborted?: boolean;
  }
): void {
  const message: StreamMessageShape = {
    role: "assistant",
    content: [],
    api: input.model.api,
    provider: input.model.provider,
    model: input.requestedModel,
    usage: messageUsage(input.usage),
    stopReason: input.aborted ? "aborted" : "error",
    errorMessage: input.message,
    ...(input.refusal ? { claudeRefusal: input.refusal } : {}),
    ...(input.turn ? { piClaudeTurn: input.turn } : {}),
    timestamp: Date.now(),
  };
  stream.push({
    type: "error",
    reason: input.aborted ? "aborted" : "error",
    error: message,
  } as never);
  stream.end(message as never);
}

function pushFinal(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  input: { model: { api: string; provider: string }; requestedModel: string; text: string; usage?: PiClaudeStreamUsage }
): void {
  const message: StreamMessageShape = {
    role: "assistant",
    content: [],
    api: input.model.api,
    provider: input.model.provider,
    model: input.requestedModel,
    usage: messageUsage(input.usage),
    stopReason: "pending",
    timestamp: Date.now(),
  };
  stream.push({ type: "start", partial: message } as never);
  message.content = [{ type: "text", text: input.text }];
  message.stopReason = "stop";
  stream.push({ type: "done", reason: "stop", message: message as unknown as AssistantMessage } as never);
  stream.end(message as unknown as AssistantMessage);
}

function pushCalls(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  input: {
    model: { api: string; provider: string };
    requestedModel: string;
    calls: readonly PiClaudeToolCall[];
    usage?: PiClaudeStreamUsage;
  }
): void {
  const message: StreamMessageShape = {
    role: "assistant",
    content: [],
    api: input.model.api,
    provider: input.model.provider,
    model: input.requestedModel,
    usage: messageUsage(input.usage),
    stopReason: "pending",
    timestamp: Date.now(),
  };
  stream.push({ type: "start", partial: message } as never);
  input.calls.forEach((call, index) => {
    const block = { type: "toolCall", id: call.id, name: call.name, arguments: call.arguments };
    message.content.push(block);
    stream.push({ type: "toolcall_start", contentIndex: index, partial: message } as never);
    stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: message } as never);
  });
  message.stopReason = "toolUse";
  stream.push({ type: "done", reason: "toolUse", message: message as unknown as AssistantMessage } as never);
  stream.end(message as unknown as AssistantMessage);
}

function helperFailureSuffix(raw: string, quota: boolean): string {
  if (quota) return " (quota: holds claude-subscription-pool and hops)";
  const kind = classifyPiClaudeError(raw);
  if (kind === "auth-expired") return " (auth failure: terminal for the route and hops)";
  if (kind === "cancelled") return " (cancelled)";
  return " (provider failure)";
}

/** Build the provider stream function for one Claude subscription session. */
export function createPiClaudeStreamSimple(opts: PiClaudeStreamSimpleOptions): PiClaudeStreamFn {
  const { requestedModel, token, parentEnv, sessionHome, anthropicBaseUrl } = opts;
  return (model: unknown, context: unknown, streamOptions?: Record<string, unknown>) => {
    const stream = createAssistantMessageEventStream();
    const modelShape = model as { api?: string; provider?: string };
    const api = modelShape.api ?? "claude-code";
    const provider = modelShape.provider ?? "claude-code";
    queueMicrotask(async () => {
      try {
        assertPiClaudeRequest(model, streamOptions, undefined, requestedModel);
      } catch (err) {
        const message = redactPiClaudeText(err instanceof Error ? err.message : String(err), token);
        pushError(stream, { model: { api, provider }, requestedModel, message });
        return;
      }
      const signal = (streamOptions as { signal?: AbortSignal } | undefined)?.signal;
      if (signal?.aborted) {
        pushError(stream, {
          model: { api, provider },
          requestedModel,
          message: "claude helper cancelled",
          aborted: true,
        });
        return;
      }
      let proc:
        | { stdout: ReadableStream; stderr: ReadableStream; exited: Promise<number>; kill: () => void }
        | undefined;
      let turnRoot: string | undefined;
      let exited = false;
      let aborted = false;
      const onAbort = () => {
        aborted = true;
        try {
          proc?.kill();
        } catch {
          // Best effort; the process may already have exited.
        }
      };
      try {
        const turn = resolvePiClaudeTurn(context);
        const prompt = buildPiClaudePrompt(turn);
        await mkdir(sessionHome, { recursive: true });
        turnRoot = await mkdtemp(join(sessionHome, "turn-"));
        const turnHome = join(turnRoot, "home");
        const turnCwd = join(turnRoot, "cwd");
        await mkdir(turnHome);
        await mkdir(turnCwd);
        const helperEnv = buildPiClaudeEnv(turnHome, parentEnv, {
          ...(anthropicBaseUrl ? { anthropicBaseUrl } : {}),
          tmpdir: turnHome,
          claudeConfigDir: turnHome,
        });
        const argv = buildPiClaudeArgv({ model: requestedModel, effort: PI_CLAUDE_EFFORT });
        if (signal?.aborted) {
          pushError(stream, {
            model: { api, provider },
            requestedModel,
            message: "claude helper cancelled",
            aborted: true,
          });
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        proc = Bun.spawn([...argv], {
          cwd: turnCwd,
          stdin: new Response(prompt),
          stdout: "pipe",
          stderr: "pipe",
          env: helperEnv,
        }) as unknown as {
          stdout: ReadableStream;
          stderr: ReadableStream;
          exited: Promise<number>;
          kill: () => void;
        };
        if (signal?.aborted) onAbort();
        const [stdoutRaw, stderrRaw] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        const code = await proc.exited;
        exited = true;
        const outcome = parsePiClaudeStream(stdoutRaw, requestedModel);
        const usage = outcome.usage;
        const turnOutcome: PiClaudeTurnOutcome = {
          helper: true,
          ...(outcome.usageLimit ? { usageLimit: outcome.usageLimit } : {}),
        };
        if (aborted || signal?.aborted) {
          pushError(stream, {
            model: { api, provider },
            requestedModel,
            message: "claude helper cancelled",
            ...(usage ? { usage } : {}),
            aborted: true,
          });
          return;
        }
        if (outcome.refusal) {
          const message = redactPiClaudeText(claudeRefusalMessage(outcome.refusal), token);
          pushError(stream, {
            model: { api, provider },
            requestedModel,
            message,
            ...(usage ? { usage } : {}),
            refusal: outcome.refusal,
          });
          return;
        }
        const stdout = redactPiClaudeText(stdoutRaw, token);
        const stderr = redactPiClaudeText(stderrRaw, token);
        if (code !== 0) {
          const combined = `${stdout}\n${stderr}`.trim() || `helper exited ${code}`;
          const suffix = helperFailureSuffix(`${stdoutRaw}\n${stderrRaw}`, outcome.usageLimit !== undefined);
          const message = `${redactPiClaudeText(combined.slice(-2000), token)}${suffix}`;
          pushError(stream, {
            model: { api, provider },
            requestedModel,
            message,
            ...(usage ? { usage } : {}),
            turn: turnOutcome,
          });
          return;
        }
        if (outcome.errorResult || outcome.usageLimit) {
          pushError(stream, {
            model: { api, provider },
            requestedModel,
            message: outcome.errorResult
              ? "claude helper reported an error result"
              : "claude helper reported a subscription limit",
            ...(usage ? { usage } : {}),
            turn: turnOutcome,
          });
          return;
        }
        const evaluation = interpretPiClaudeStream(outcome, turn.tools, turn.usedCallIds);
        const evaluationUsage = evaluation.usage ?? usage;
        if (evaluation.rejectReason || !evaluation.reply) {
          const reason = evaluation.rejectReason ?? "missing response";
          const message = redactPiClaudeText(`pi-claude response rejected: ${reason}`, token);
          pushError(stream, {
            model: { api, provider },
            requestedModel,
            message,
            ...(evaluationUsage ? { usage: evaluationUsage } : {}),
            turn: { helper: true },
          });
          return;
        }
        if (evaluation.reply.kind === "final") {
          pushFinal(stream, {
            model: { api, provider },
            requestedModel,
            text: redactPiClaudeText(evaluation.reply.text, token),
            ...(evaluationUsage ? { usage: evaluationUsage } : {}),
          });
          return;
        }
        const calls = evaluation.reply.calls.map((call) => ({
          id: redactPiClaudeText(call.id, token),
          name: redactPiClaudeText(call.name, token),
          arguments: redactJson(call.arguments, token) as Record<string, unknown>,
        }));
        pushCalls(stream, {
          model: { api, provider },
          requestedModel,
          calls,
          ...(evaluationUsage ? { usage: evaluationUsage } : {}),
        });
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        pushError(stream, {
          model: { api, provider },
          requestedModel,
          message: redactPiClaudeText(raw, token),
        });
      } finally {
        signal?.removeEventListener("abort", onAbort);
        if (proc && !exited) {
          try {
            proc.kill();
          } catch {
            // Best effort.
          }
        }
        if (turnRoot) await rm(turnRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    });
    return stream;
  };
}
