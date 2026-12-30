/**
 * Claude inference session (split from `pi_claude.ts` for the file-size
 * ratchet). Builds the `ModelRuntime` with the `claude-code` helper
 * provider; Pi owns history, tools and compaction while each model turn
 * spawns one fresh, stateless helper with no tools, MCP, settings, hooks or
 * slash commands.
 */

import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  isPiClaudeModel,
  PI_CLAUDE_ENDPOINT,
  PI_CLAUDE_MODEL,
  PI_CLAUDE_MODELS,
  PI_CLAUDE_PROVIDER,
  PI_CLAUDE_TOKEN_ENV,
} from "./pi_claude_constants.ts";
import { piClaudeMissingTokenMessage, resolvePiClaudeToken } from "./pi_claude_invocation.ts";
import { withPiClaudeTransport } from "./pi_claude_routing.ts";
import { createPiClaudeStreamSimple } from "./pi_claude_turn.ts";

export interface PiClaudeSessionDeps {
  modelRuntime: unknown;
  model: unknown;
  sessionId: string;
  /** Redacted marker only: the token value never leaves the helper env. */
  tokenRef: string;
  allowedFetchHosts: readonly string[];
  /** Fresh per-attempt HOME/CLAUDE_CONFIG_DIR root. No login state is copied. */
  homeDir: string;
}

function piClaudeModelLabel(model: string): string {
  return `Claude Opus ${model.replace(/^claude-opus-/, "").replace(/-/g, ".")} subscription`;
}

/**
 * Build one Claude inference session: the operator's static subscription
 * token from the Job parent env, a fresh empty per-attempt
 * `HOME`/`CLAUDE_CONFIG_DIR` root, and a `ModelRuntime` with the
 * `claude-code` helper provider wrapped so every request carries the
 * profile's full Opus model ID plus explicit effort `high` and no
 * thinking-off setting. Missing token fails closed as provider auth death
 * before any spawn; the token never appears in the error text (redacted).
 * Every helper turn gets its own fresh HOME, config and non-repo cwd;
 * stdout, stderr and failure text are redacted for the token value before
 * they reach any log or record. There is no API-credit substitution and no
 * metered fallback.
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
  await mkdir(homeDir, { recursive: true });
  const parentEnv: Record<string, string | undefined> = { ...env };
  const streamSimple = createPiClaudeStreamSimple({
    requestedModel,
    token,
    parentEnv,
    sessionHome: homeDir,
    ...(opts.anthropicBaseUrl ? { anthropicBaseUrl: opts.anthropicBaseUrl } : {}),
  });
  const api = {
    streamSimple,
    stream: (model: unknown, context: unknown, options?: Record<string, unknown>) =>
      streamSimple(model, context, options),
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
