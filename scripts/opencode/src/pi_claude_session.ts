/**
 * Claude inference session (split from `pi_claude.ts` for the file-size
 * ratchet). Builds the `ModelRuntime` with the `claude-code` helper
 * provider; Pi owns history, tools and compaction while the helper runs
 * with no tools, MCP, settings, hooks or slash commands.
 */

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { claudeRefusalMessage } from "./claude_refusal.ts";
import {
  isPiClaudeModel,
  PI_CLAUDE_EFFORT,
  PI_CLAUDE_ENDPOINT,
  PI_CLAUDE_MODEL,
  PI_CLAUDE_MODELS,
  PI_CLAUDE_PROVIDER,
  PI_CLAUDE_TOKEN_ENV,
} from "./pi_claude_constants.ts";
import { classifyPiClaudeError } from "./pi_claude_failures.ts";
import {
  buildPiClaudeArgv,
  buildPiClaudeEnv,
  piClaudeMissingTokenMessage,
  redactPiClaudeText,
  resolvePiClaudeToken,
} from "./pi_claude_invocation.ts";
import { assertPiClaudeRequest, withPiClaudeTransport } from "./pi_claude_routing.ts";
import { type PiClaudeStreamUsage, parsePiClaudeHelperStream } from "./pi_claude_stream.ts";

export interface PiClaudeSessionDeps {
  modelRuntime: unknown;
  model: unknown;
  sessionId: string;
  /** Redacted marker only: the token value never leaves the helper env. */
  tokenRef: string;
  allowedFetchHosts: readonly string[];
  /** Fresh per-attempt HOME/CLAUDE_CONFIG_DIR. No login state is copied. */
  homeDir: string;
}

function messageUsage(usage: PiClaudeStreamUsage | undefined): Record<string, number> {
  if (!usage) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  const total = usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    cacheRead: usage.cacheReadTokens ?? 0,
    cacheWrite: usage.cacheWriteTokens ?? 0,
    ...(usage.reasoningTokens !== undefined ? { reasoning: usage.reasoningTokens } : {}),
    totalTokens: total,
  };
}

function piClaudeModelLabel(model: string): string {
  return `Claude Opus ${model.replace(/^claude-opus-/, "").replace(/-/g, ".")} subscription`;
}

/**
 * Build one Claude inference session: the operator's static subscription
 * token from the Job parent env, a fresh empty per-attempt
 * `HOME`/`CLAUDE_CONFIG_DIR`, and a `ModelRuntime` with the `claude-code`
 * helper provider wrapped so every request carries the profile's full Opus
 * model ID plus explicit effort `high` and no thinking-off setting. Missing
 * token fails closed as provider auth death before any spawn; the token
 * never appears in the error text (redacted). Helper stdout, stderr and
 * failure text are redacted for the token value before they reach any log
 * or record. There is no API-credit substitution and no metered fallback.
 */
export async function createPiClaudeSessionDeps(opts: {
  env?: Record<string, string | undefined>;
  sessionId?: string;
  homeDir?: string;
  anthropicBaseUrl?: string;
  model?: string;
}): Promise<PiClaudeSessionDeps> {
  const requestedModel = opts.model?.trim() || PI_CLAUDE_MODEL;
  if (!isPiClaudeModel(requestedModel)) {
    throw new Error(
      `refusing the Claude request: model ${PI_CLAUDE_PROVIDER}/${requestedModel} is not one of ` +
        PI_CLAUDE_MODELS.join(", ")
    );
  }
  const env = opts.env ?? process.env;
  if ((env["JUMI_ALLOW_UNSANDBOXED_REVIEWS"] ?? "").trim() === "1") {
    throw new Error(
      "refusing the Claude subscription route with JUMI_ALLOW_UNSANDBOXED_REVIEWS=1: " +
        "the token's isolation from model tools depends on the Landlock shell domain"
    );
  }
  const token = resolvePiClaudeToken(env);
  if (!token) {
    throw new Error(piClaudeMissingTokenMessage());
  }
  const sessionId =
    opts.sessionId ?? `claude-${Date.now().toString(36)}-${Math.floor(Math.random() * 2 ** 32).toString(36)}`;
  const homeDir = opts.homeDir ?? (await mkdtemp(join(tmpdir(), "jumi-pi-claude-home-")));
  const helperEnvBase = buildPiClaudeEnv(homeDir, env, {
    ...(opts.anthropicBaseUrl ? { anthropicBaseUrl: opts.anthropicBaseUrl } : {}),
  });
  const streamSimple = (
    model: never,
    context: { messages: Array<{ role: string; content?: unknown }> },
    streamOptions?: Record<string, unknown>
  ) => {
    const stream = createAssistantMessageEventStream();
    queueMicrotask(async () => {
      try {
        assertPiClaudeRequest(model, streamOptions, undefined, requestedModel);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        stream.push({
          type: "error",
          reason: "error",
          error: { role: "assistant", content: [], stopReason: "error", errorMessage: message },
        } as never);
        stream.end(message as never);
        return;
      }
      const prompt = context.messages
        .map((message) => {
          const content = message.content;
          if (typeof content === "string") return `${message.role}: ${content}`;
          try {
            return `${message.role}: ${JSON.stringify(content) ?? ""}`;
          } catch {
            return `${message.role}: [unserializable]`;
          }
        })
        .join("\n\n");
      const argv = buildPiClaudeArgv({ model: requestedModel, effort: PI_CLAUDE_EFFORT });
      let proc:
        | { stdout: ReadableStream; stderr: ReadableStream; exited: Promise<number>; kill: () => void }
        | undefined;
      try {
        proc = Bun.spawn([...argv], {
          stdin: new Response(prompt),
          stdout: "pipe",
          stderr: "pipe",
          env: helperEnvBase,
        }) as unknown as {
          stdout: ReadableStream;
          stderr: ReadableStream;
          exited: Promise<number>;
          kill: () => void;
        };
        const [stdoutRaw, stderrRaw] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        const code = await proc.exited;
        const parsed = parsePiClaudeHelperStream(stdoutRaw, requestedModel);
        if (parsed.refusal) {
          const message = redactPiClaudeText(claudeRefusalMessage(parsed.refusal), token);
          stream.push({
            type: "error",
            reason: "error",
            error: {
              role: "assistant",
              content: [],
              stopReason: "error",
              errorMessage: message,
              claudeRefusal: parsed.refusal,
            },
          } as never);
          stream.end(message as never);
          return;
        }
        if (code === 0 && parsed.errorResult) {
          const message = "claude helper reported an error result";
          stream.push({
            type: "error",
            reason: "error",
            error: { role: "assistant", content: [], stopReason: "error", errorMessage: message },
          } as never);
          stream.end(message as never);
          return;
        }
        const stdout = redactPiClaudeText(stdoutRaw, token);
        const stderr = redactPiClaudeText(stderrRaw, token);
        if (code !== 0) {
          const combined = `${stdout}\n${stderr}`.trim() || `helper exited ${code}`;
          const kind = classifyPiClaudeError(`${stdoutRaw}\n${stderrRaw}`);
          const suffix =
            kind === "quota"
              ? " (quota: holds claude-subscription-pool and hops)"
              : kind === "auth-expired"
                ? " (auth failure: terminal for the route and hops)"
                : kind === "cancelled"
                  ? " (cancelled)"
                  : " (provider failure)";
          const message = `${redactPiClaudeText(combined.slice(-2000), token)}${suffix}`;
          stream.push({
            type: "error",
            reason: "error",
            error: { role: "assistant", content: [], stopReason: "error", errorMessage: message },
          } as never);
          stream.end(message as never);
          return;
        }
        const text = redactPiClaudeText(parsed.text, token);
        const msg = {
          role: "assistant",
          content: [{ type: "text", text }],
          api: (model as { api: string }).api,
          provider: (model as { provider: string }).provider,
          model: requestedModel,
          usage: {
            ...messageUsage(parsed.usage),
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: msg } as never);
        stream.push({ type: "done", reason: "stop", message: msg } as never);
        stream.end(msg as never);
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        const message = redactPiClaudeText(raw, token);
        stream.push({
          type: "error",
          reason: "error",
          error: { role: "assistant", content: [], stopReason: "error", errorMessage: message },
        } as never);
        stream.end(message as never);
      } finally {
        try {
          proc?.kill();
        } catch {
          // Best effort; the helper already exited.
        }
      }
    });
    return stream;
  };
  const api = {
    streamSimple,
    stream: (
      model: never,
      context: { messages: Array<{ role: string; content?: unknown }> },
      options?: Record<string, unknown>
    ) => streamSimple(model, context, options),
  };
  const wrapped = withPiClaudeTransport(api, requestedModel);
  const provider = createProvider({
    id: PI_CLAUDE_PROVIDER,
    name: "claude-code-subscription",
    models: [
      {
        id: requestedModel,
        name: piClaudeModelLabel(requestedModel),
        api: "claude-code",
        provider: PI_CLAUDE_PROVIDER,
        baseUrl: PI_CLAUDE_ENDPOINT,
        input: [],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: true,
        contextWindow: 200000,
        maxTokens: 32000,
      },
    ],
    auth: {
      apiKey: {
        name: "claude-subscription",
        resolve: async () => ({ auth: { type: "apiKey", key: token }, source: "claude-subscription" }),
      },
    },
    api: wrapped as never,
  } as never);
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false } as never);
  (runtime as unknown as { registerNativeProvider: (provider: unknown) => void }).registerNativeProvider(provider);
  const model = (runtime as unknown as { getModel: (provider: string, model: string) => unknown }).getModel(
    PI_CLAUDE_PROVIDER,
    requestedModel
  );
  if (!model) {
    throw new Error(`refusing the Claude request: model ${PI_CLAUDE_PROVIDER}/${requestedModel} is not registered`);
  }
  // Local helper inference performs no fetches; nothing is allowlisted.
  return { modelRuntime: runtime, model, sessionId, tokenRef: PI_CLAUDE_TOKEN_ENV, allowedFetchHosts: [], homeDir };
}
