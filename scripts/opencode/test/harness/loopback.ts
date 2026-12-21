/**
 * Shared scripted Pi provider/model runtime for tests. Callers pass a unique
 * `providerId` per runtime so concurrently created loopback models do not
 * collide; the model id is always `loopback-1`.
 */
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

export type LoopbackStep =
  | { tool: string; args: Record<string, unknown> }
  | { text: string }
  | { providerError: { status?: number; errorMessage: string; headers?: Record<string, string> } };

export interface LoopbackOptions {
  /** Called synchronously with each request context before the scripted reply. */
  onContext?: (context: unknown) => void;
}

function collectContextStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectContextStrings(item, out);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) collectContextStrings(item, out);
  }
}

/** Every string in a model request context, joined by newlines. */
export function contextText(context: unknown): string {
  try {
    const parts: string[] = [];
    collectContextStrings(context, parts);
    return parts.join("\n");
  } catch {
    return String(context);
  }
}

export async function makeLoopback(providerId: string, steps: LoopbackStep[], options: LoopbackOptions = {}) {
  const queue = [...steps];
  const api = {
    streamSimple(
      model: never,
      context: unknown,
      streamOptions?: {
        onResponse?: (response: unknown, responseModel: unknown) => unknown;
        onErrorResponse?: (response: unknown) => unknown;
      }
    ) {
      try {
        options.onContext?.(context);
      } catch {}
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        const next: LoopbackStep = queue.shift() ?? { text: "done" };
        if ("providerError" in next) {
          const spec = next.providerError;
          const status = spec.status ?? 500;
          const headers = new Headers(spec.headers ?? {});
          try {
            await streamOptions?.onErrorResponse?.({ status, headers });
          } catch {}
          try {
            await streamOptions?.onResponse?.({ status, headers }, model);
          } catch {}
          const msg = {
            role: "assistant",
            content: [{ type: "text", text: spec.errorMessage }],
            api: (model as { api: string }).api,
            provider: (model as { provider: string }).provider,
            model: (model as { id: string }).id,
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "error",
            errorMessage: spec.errorMessage,
            timestamp: Date.now(),
          };
          stream.push({ type: "start", partial: msg } as never);
          stream.push({ type: "done", reason: "error", message: msg } as never);
          stream.end(msg as never);
          return;
        }
        if ("text" in next) {
          const msg = {
            role: "assistant",
            content: [{ type: "text", text: next.text }],
            api: (model as { api: string }).api,
            provider: (model as { provider: string }).provider,
            model: (model as { id: string }).id,
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: Date.now(),
          };
          stream.push({ type: "start", partial: msg } as never);
          stream.push({ type: "done", reason: "stop", message: msg } as never);
          stream.end(msg as never);
          return;
        }
        const msg = {
          role: "assistant",
          content: [
            { type: "toolCall", id: `call-${Date.now()}-${Math.random()}`, name: next.tool, arguments: next.args },
          ],
          api: (model as { api: string }).api,
          provider: (model as { provider: string }).provider,
          model: (model as { id: string }).id,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "toolUse",
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: msg } as never);
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: msg } as never);
        stream.push({
          type: "toolcall_end",
          contentIndex: 0,
          toolCall: (msg.content as Array<never>)[0],
          partial: msg,
        } as never);
        stream.push({ type: "done", reason: "toolUse", message: msg } as never);
        stream.end(msg as never);
      });
      return stream;
    },
    stream(model: never, context: never) {
      return (this as unknown as { streamSimple: (m: never, c: never) => never }).streamSimple(model, context);
    },
  };
  const provider = createProvider({
    id: providerId,
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: providerId,
        baseUrl: "http://127.0.0.1/loopback",
        input: [],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 16_000,
        maxTokens: 1_000,
      },
    ],
    auth: {
      apiKey: {
        name: "loopback",
        resolve: async () => ({ auth: { type: "apiKey", key: "loopback-key" }, source: "test" }),
      },
    },
    api: api as never,
  } as never);
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false } as never);
  (runtime as unknown as { registerNativeProvider: (p: unknown) => void }).registerNativeProvider(provider);
  const model = runtime.getModel(providerId, "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}
