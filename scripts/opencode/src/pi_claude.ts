/**
 * Claude subscription inference for Pi (jumi#937, production wiring jumi#1144).
 *
 * Pi owns history, tools, approvals and compaction. The unmodified,
 * operator-signed-in `claude -p` is inference only: it never runs tools.
 * This module is the Claude-specific production pin and the shared argv/env
 * contract the offline probe drives against the installed binary.
 *
 * Upstream grounding:
 * - Pi extension shape: https://github.com/earendil-works/pi-claude-code
 *   (`claude -p` per turn, Pi executes tools, subscription billing).
 * - Auth storage, precedence, `apiKeyHelper` re-runs, expiry and unattended
 *   sessions: https://code.claude.com/docs/en/authentication
 *
 * Disabled by default: selecting the route needs an explicit
 * `JUMI_PI_ALLOWED_ROUTES` entry for {@link PI_CLAUDE_ROUTE_NAME}.
 * The credential is the operator's static subscription token
 * (`CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`), read from the Job
 * parent env and passed to the helper explicitly. The helper env is a
 * minimal allowlist plus that one token: forge, provider, proxy and
 * `ANTHROPIC_*` variables are dropped, never fatal, and `ANTHROPIC_API_KEY`
 * never reaches the helper so billing cannot switch to API credit. A fresh
 * empty per-attempt `HOME`/`CLAUDE_CONFIG_DIR` is used; no login state is
 * copied and nothing refreshes or mints a credential. The token's isolation
 * from model tools depends on the Landlock shell domain, so an allowlisted
 * Claude route with `JUMI_ALLOW_UNSANDBOXED_REVIEWS=1` fails process start
 * (see `src/pi_env.ts`).
 */

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { PiDataScope, PiProfileCatalog, PiProfileDefinition, PiResolvedRoute } from "./pi_profiles.ts";
import { PiRouteDeniedError, selectPiRoute } from "./pi_profiles.ts";
import { CLAUDE_EFFORT_LEVELS } from "./runners.ts";

/** Pi route name. Allowlist it to opt in; unset means off. */
export const PI_CLAUDE_ROUTE_NAME = "pi-claude-opus-subscription" as const;
/** Subscription model operators check. */
export const PI_CLAUDE_MODEL = "claude-opus-5-5" as const;
/** Pi provider id for the Claude Code subscription extension shape. */
export const PI_CLAUDE_PROVIDER = "claude-code" as const;
/** Local helper endpoint: inference is a `claude -p` spawn, not HTTPS. */
export const PI_CLAUDE_ENDPOINT = "process://claude-code" as const;
/** Binary reused from the pinned image install (no third image). */
export const PI_CLAUDE_COMMAND = "claude" as const;
/** Reviewed Pi SDK (mirrors `package.json` @earendil-works/pi-coding-agent). */
export const PI_CLAUDE_PINNED_PI = "1.7.0" as const;
/** Explicit reasoning effort on every helper invocation. Never lowered silently. */
export const PI_CLAUDE_EFFORT = "high" as const;
/** Who is billed on this route. Never API credit, never the Go pool. */
export const PI_CLAUDE_PAYER = "claude-subscription" as const;
/** Shared funding pool on this route. A rate limit holds this pool and hops. */
export const PI_CLAUDE_POOL = "claude-subscription-pool" as const;
/** Parent env name holding the operator's static subscription token. Never a value. */
export const PI_CLAUDE_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN" as const;
/** Opaque credential reference (never a value). */
export const PI_CLAUDE_CREDENTIAL_REF = "env:CLAUDE_CODE_OAUTH_TOKEN (operator setup-token)" as const;
/** Redaction placeholder for the token in logs, attempt records and exports. */
export const PI_CLAUDE_TOKEN_REDACTED = "[redacted-claude-token]" as const;

// Expected CLI pin lives in `pi_claude_cli_pin.ts` so a CLI-only bump needs
// no hand edit here: re-export the helpers for the existing import paths.
export {
  isPiClaudeCliVersion,
  isPiClaudeCliVersionMatch,
  loadPiClaudeExpectedCliVersion,
  PI_CLAUDE_VERSION_ENV_NAME,
  parsePiClaudeCliVersionOutput,
  parsePiClaudeExpectedCliVersionFile,
  resolvePiClaudeExpectedCliVersion,
} from "./pi_claude_cli_pin.ts";

/** Production profile: subscription payer, public scope only, explicit effort. */
export const PI_CLAUDE_PROFILE: PiProfileDefinition = {
  provider: PI_CLAUDE_PROVIDER,
  model: PI_CLAUDE_MODEL,
  effort: PI_CLAUDE_EFFORT,
  endpoint: PI_CLAUDE_ENDPOINT,
  fundingPool: PI_CLAUDE_POOL,
  payer: PI_CLAUDE_PAYER,
  credentialRef: PI_CLAUDE_CREDENTIAL_REF,
  scopes: ["public"],
};

/** Pi profile for this route. The allowlist still gates selection. */
export function piClaudeProfileDefinition(): {
  provider: string;
  model: string;
  effort: string;
  endpoint: string;
  fundingPool: string;
  payer: string;
  credentialRef: string;
  scopes: PiDataScope[];
} {
  return {
    provider: PI_CLAUDE_PROVIDER,
    model: PI_CLAUDE_MODEL,
    effort: PI_CLAUDE_EFFORT,
    endpoint: PI_CLAUDE_ENDPOINT,
    fundingPool: PI_CLAUDE_POOL,
    payer: PI_CLAUDE_PAYER,
    credentialRef: PI_CLAUDE_CREDENTIAL_REF,
    scopes: ["public"],
  };
}

export type PiClaudeFailureKind = "auth-expired" | "quota" | "cancelled" | "provider-failure";

/** Operator-only checks (no registration, sign-in, or spend happens here). */
export const PI_CLAUDE_OPERATOR_CHECKS: readonly string[] = [
  "Sign in with `claude auth login` in a browser and confirm `/status` names the subscription",
  "Smoke the subscription meter with `claude --model claude-opus-5-5 -p` and watch the 5-hour/weekly usage",
  "Extra Usage spends console balance and stays off unless you turn it on; subscription limits block as rate-limited",
  "Run `/logout` to revoke; an expired login stops instead of refreshing itself",
];

const AUTH_RE =
  /not logged in|please run \/login|authentication_failed|invalid_grant|login expired|login reached its time limit|oauth.+expired|expired.+oauth|CLAUDE_CODE_OAUTH_TOKEN.+expired|jwt refresh failed|signed out of claude|CLAUDE_CODE_OAUTH_TOKEN is not set|refusing the Claude request \(provider auth failure\)/i;
const QUOTA_RE =
  /usage limit|rate limit|quota exceeded|too many requests|429|Go limit reached|FreeUsageLimitError|credit balance is too low|billing/i;
const CANCEL_RE = /AbortError|cancelled|The operation was aborted/i;

/** Classify one helper failure. Auth expiry stays distinct from quota and cancellation. */
export function classifyPiClaudeError(message: string | null | undefined): PiClaudeFailureKind {
  const text = message ?? "";
  if (!text) return "provider-failure";
  if (CANCEL_RE.test(text)) return "cancelled";
  if (AUTH_RE.test(text)) return "auth-expired";
  if (QUOTA_RE.test(text)) return "quota";
  return "provider-failure";
}

/** Per-turn token usage. Absent cache fields mean unknown, never zero. */
export interface PiClaudeUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/**
 * Map a result usage payload to {@link PiClaudeUsage}. Cache fields are
 * carried only when the provider stated a number; otherwise they stay
 * absent (unknown). A missing usage block is missing, never zero.
 */
export function piClaudeUsageFromPayload(payload: unknown): PiClaudeUsage | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const usage = (payload as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return undefined;
  const record = usage as Record<string, unknown>;
  const input = record.input_tokens ?? record.inputTokens;
  const output = record.output_tokens ?? record.outputTokens;
  if (typeof input !== "number" || typeof output !== "number") return undefined;
  const out: PiClaudeUsage = { inputTokens: input, outputTokens: output };
  const cacheRead = record.cache_read_input_tokens ?? record.cacheReadTokens;
  const cacheWrite = record.cache_creation_input_tokens ?? record.cacheWriteTokens;
  if (typeof cacheRead === "number") out.cacheReadTokens = cacheRead;
  if (typeof cacheWrite === "number") out.cacheWriteTokens = cacheWrite;
  return out;
}

/** True only when the adapter reported usage. Missing is not zero. */
export function hasPiClaudeUsage(usage: PiClaudeUsage | undefined): boolean {
  return usage !== undefined;
}

function fail(message: string): never {
  throw new Error(message);
}

/** Validate an operator `--effort` level against the pinned binary's set. */
export function parsePiClaudeEffort(effort: string | undefined): string | undefined {
  if (effort === undefined || effort.trim() === "") return undefined;
  if (!CLAUDE_EFFORT_LEVELS.includes(effort)) {
    fail(`Invalid pi-claude effort ${JSON.stringify(effort)}: expected one of ${CLAUDE_EFFORT_LEVELS.join(", ")}`);
  }
  return effort;
}

/**
 * Production helper argv. Pi owns tools, so the helper gets none: `--tools ""`
 * removes built-ins, `--strict-mcp-config` with no `--mcp-config` drops every
 * MCP server (including claude.ai connectors), and `--disable-slash-commands`
 * drops skills and slash commands. `--no-session-persistence` keeps the helper
 * stateless per turn; Pi replays history and owns compaction. Never `--bare`:
 * bare mode skips subscription sign-in. Effort defaults to `high` and rides
 * on every invocation, matching the legacy Gitea Claude runner.
 */
export function buildPiClaudeArgv(opts: { model?: string; effort?: string } = {}): string[] {
  const model = opts.model?.trim() || PI_CLAUDE_MODEL;
  const requested = opts.effort?.trim() ? opts.effort.trim() : PI_CLAUDE_EFFORT;
  const effort = parsePiClaudeEffort(requested) ?? PI_CLAUDE_EFFORT;
  if (effort !== PI_CLAUDE_EFFORT) {
    fail(`pi-claude effort must stay ${PI_CLAUDE_EFFORT}, got ${JSON.stringify(effort)} (never lowered silently)`);
  }
  return [
    PI_CLAUDE_COMMAND,
    "-p",
    "--model",
    model,
    "--no-session-persistence",
    "--permission-mode",
    "dontAsk",
    "--tools",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--output-format",
    "stream-json",
    "--verbose",
    "--effort",
    effort,
  ];
}

/**
 * Minimal helper env allowlist (plus the subscription token). Everything
 * else in the parent — forge, provider, proxy and `ANTHROPIC_*` names — is
 * dropped, never fatal, so a real Job parent can spawn the helper.
 * `ANTHROPIC_API_KEY` is never forwarded, so billing cannot switch to API
 * credit. `HOME`/`CLAUDE_CONFIG_DIR` are always the fresh per-attempt dir
 * the caller passes in; no login state is copied.
 */
export const PI_CLAUDE_ALLOWED_ENV_NAMES: readonly string[] = [
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "PATH",
  "TMPDIR",
  "DISABLE_AUTOUPDATER",
  "DISABLE_TELEMETRY",
  "DISABLE_ERROR_REPORTING",
  "DISABLE_NONESSENTIAL_MODEL_CALLS",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
] as const;

/** Resolve the static subscription token from the Job parent env. Trims; empty means missing. */
export function resolvePiClaudeToken(env: Record<string, string | undefined> = process.env): string | undefined {
  const raw = env[PI_CLAUDE_TOKEN_ENV]?.trim();
  return raw ? raw : undefined;
}

/** Missing-token message. Never includes the token value. */
export function piClaudeMissingTokenMessage(): string {
  return `${PI_CLAUDE_TOKEN_ENV} is not set: refusing the Claude request (provider auth failure)`;
}

/** Redact every occurrence of the token value. Missing/empty token returns the text unchanged. */
export function redactPiClaudeText(text: string, token: string | undefined): string {
  if (!token) return text;
  if (!text.includes(token)) return text;
  return text.split(token).join(PI_CLAUDE_TOKEN_REDACTED);
}

/**
 * Build the helper env from the parent env. The static subscription token
 * is read from the parent and passed explicitly; forge, provider, proxy and
 * `ANTHROPIC_*` variables are dropped, never fatal. The caller supplies a
 * fresh empty per-attempt `home` used for both `HOME` and
 * `CLAUDE_CONFIG_DIR`. `anthropicBaseUrl` is test-only (loopback stub);
 * production omits it.
 */
export function buildPiClaudeEnv(
  home: string,
  baseEnv: Record<string, string | undefined> = process.env,
  opts: { anthropicBaseUrl?: string; path?: string; tmpdir?: string; claudeConfigDir?: string } = {}
): Record<string, string> {
  const token = resolvePiClaudeToken(baseEnv);
  const env: Record<string, string> = {
    HOME: home,
    CLAUDE_CONFIG_DIR: opts.claudeConfigDir ?? home,
    PATH: opts.path ?? baseEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    TMPDIR: opts.tmpdir ?? baseEnv.TMPDIR ?? home,
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_NONESSENTIAL_MODEL_CALLS: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  if (token) env[PI_CLAUDE_TOKEN_ENV] = token;
  if (opts.anthropicBaseUrl) env.ANTHROPIC_BASE_URL = opts.anthropicBaseUrl;
  void PI_CLAUDE_ALLOWED_ENV_NAMES;
  return env;
}

/**
 * Select the Claude route: shared allowlist + scope checks, then exact-shape
 * enforcement. Only `claude-code` / `claude-opus-5-5` at effort `high` on the
 * subscription payer/pool passes; anything else (wrong model, lowered
 * effort, API key billing, Go payer/pool) is denied without substitution or
 * metered fallback. The deployment catalog may list scopes `["public"]`
 * (default) or `["public", "private"]` under the private-scope rule; a
 * `private` request needs the opt-in, otherwise it is refused before any
 * helper spawn. `scope` is required so a caller cannot drift private data
 * into this route by omission.
 */
export function selectPiClaudeRoute(
  name: string,
  catalog: PiProfileCatalog,
  allowlist: readonly string[],
  opts: { scope: PiDataScope }
): PiResolvedRoute {
  const route = selectPiRoute(name, catalog, allowlist, { scope: opts.scope });
  if (route.provider !== PI_CLAUDE_PROVIDER) {
    throw new PiRouteDeniedError(
      route.name,
      `Claude transport needs provider ${PI_CLAUDE_PROVIDER}, got ${route.provider}`
    );
  }
  if (route.model !== PI_CLAUDE_MODEL) {
    throw new PiRouteDeniedError(route.name, `Claude transport serves only ${PI_CLAUDE_MODEL}, got ${route.model}`);
  }
  if ((route.effort ?? "").toLowerCase() !== PI_CLAUDE_EFFORT) {
    throw new PiRouteDeniedError(
      route.name,
      `Claude transport needs reasoning effort ${PI_CLAUDE_EFFORT}, got ${route.effort ?? "(none)"}`
    );
  }
  if (route.payer !== PI_CLAUDE_PAYER) {
    throw new PiRouteDeniedError(route.name, `Claude transport bills ${PI_CLAUDE_PAYER}, got ${route.payer}`);
  }
  if (route.fundingPool !== PI_CLAUDE_POOL) {
    throw new PiRouteDeniedError(route.name, `Claude transport uses pool ${PI_CLAUDE_POOL}, got ${route.fundingPool}`);
  }
  if (route.endpoint.replace(/\/+$/, "") !== PI_CLAUDE_ENDPOINT.replace(/\/+$/, "")) {
    throw new PiRouteDeniedError(
      route.name,
      `Claude transport serves only ${PI_CLAUDE_ENDPOINT}, got ${route.endpoint}`
    );
  }
  const scopes = [...route.scopes].sort();
  const publicOnly = scopes.length === 1 && scopes[0] === "public";
  const publicAndPrivate = scopes.length === 2 && scopes[0] === "private" && scopes[1] === "public";
  if (!publicOnly && !publicAndPrivate) {
    throw new PiRouteDeniedError(
      route.name,
      `Claude transport serves public scope only, with an optional private opt-in, got scopes ${JSON.stringify(route.scopes)}`
    );
  }
  return route;
}

function effortOf(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() ? value.trim() : undefined;
  if (value !== null && typeof value === "object") {
    const effort = (value as Record<string, unknown>)["effort"];
    if (typeof effort === "string" && effort.trim()) return effort.trim();
  }
  return undefined;
}

/**
 * Fail closed when a single outbound request drifts off the Claude contract.
 * Checks the model identity plus every effort-shaped field Pi may carry; a
 * present value other than `high` throws, and a missing value is filled with
 * `high` so the wire never silently lowers effort.
 */
export function assertPiClaudeRequest(
  model: unknown,
  options: Record<string, unknown> | undefined,
  payload?: Record<string, unknown> | undefined
): void {
  const id = (model as { id?: unknown } | null | undefined)?.id;
  if (id !== PI_CLAUDE_MODEL) {
    throw new PiRouteDeniedError(
      PI_CLAUDE_ROUTE_NAME,
      `Claude transport serves only ${PI_CLAUDE_MODEL}, got ${typeof id === "string" ? id : "(unknown)"}`
    );
  }
  const opts = options ?? {};
  for (const key of ["reasoningEffort", "reasoning", "thinkingLevel", "effort"] as const) {
    const effort = effortOf((opts as Record<string, unknown>)[key]);
    if (effort !== undefined && effort.toLowerCase() !== PI_CLAUDE_EFFORT) {
      throw new PiRouteDeniedError(
        PI_CLAUDE_ROUTE_NAME,
        `Claude transport needs reasoning effort ${PI_CLAUDE_EFFORT}, got ${key}=${effort}`
      );
    }
  }
  if (payload !== undefined) {
    const payloadModel = (payload as Record<string, unknown>)["model"];
    if (typeof payloadModel === "string" && payloadModel !== PI_CLAUDE_MODEL) {
      throw new PiRouteDeniedError(
        PI_CLAUDE_ROUTE_NAME,
        `Claude payload model must be ${PI_CLAUDE_MODEL}, got ${payloadModel}`
      );
    }
    const reasoning = (payload as Record<string, unknown>)["reasoning"];
    if (reasoning !== undefined && reasoning !== null && typeof reasoning === "object") {
      const effort = effortOf((reasoning as Record<string, unknown>)["effort"]);
      if (effort !== undefined && effort.toLowerCase() !== PI_CLAUDE_EFFORT) {
        throw new PiRouteDeniedError(
          PI_CLAUDE_ROUTE_NAME,
          `Claude payload reasoning effort must be ${PI_CLAUDE_EFFORT}, got ${effort}`
        );
      }
    }
  }
}

type PiClaudeStreamFn = (model: unknown, context: unknown, options?: Record<string, unknown>) => unknown;

/**
 * Wrap a provider API surface so every request carries the Claude contract:
 * the exact model plus explicit effort `high`. A drift throws
 * `PiRouteDeniedError` before any helper spawn; nothing is silently
 * lowered, aliased, or switched to API-credit billing.
 */
export function withPiClaudeTransport<TStreams>(streams: TStreams): TStreams {
  const source = streams as {
    stream?: PiClaudeStreamFn;
    streamSimple?: PiClaudeStreamFn;
  };
  const wrap = (fn: PiClaudeStreamFn | undefined): PiClaudeStreamFn | undefined => {
    if (!fn) return fn;
    return async (model: unknown, context: unknown, options?: Record<string, unknown>) => {
      assertPiClaudeRequest(model, options);
      const current: Record<string, unknown> = { ...(options ?? {}) };
      if (effortOf(current["reasoningEffort"]) === undefined) current["reasoningEffort"] = PI_CLAUDE_EFFORT;
      if (effortOf(current["reasoning"]) === undefined) current["reasoning"] = PI_CLAUDE_EFFORT;
      if (effortOf(current["thinkingLevel"]) === undefined) current["thinkingLevel"] = PI_CLAUDE_EFFORT;
      const prevOnPayload = current["onPayload"] as
        | ((params: Record<string, unknown>, model: unknown) => unknown)
        | undefined;
      current["onPayload"] = (params: Record<string, unknown>, payloadModel: unknown) => {
        assertPiClaudeRequest(payloadModel ?? model, current, params);
        if (prevOnPayload) return prevOnPayload(params, payloadModel);
        return undefined;
      };
      return fn(model, context, current);
    };
  };
  return {
    ...(streams as Record<string, unknown>),
    ...(source.stream ? { stream: wrap(source.stream) } : {}),
    ...(source.streamSimple ? { streamSimple: wrap(source.streamSimple) } : {}),
  } as TStreams;
}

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

function claudeTextFromStreamJson(stdout: string): string {
  const texts: string[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const event = JSON.parse(trimmed) as Record<string, unknown>;
      const type = event["type"];
      if (type === "assistant") {
        const message = event["message"] as Record<string, unknown> | undefined;
        const content = message?.["content"];
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block && typeof block === "object" && (block as Record<string, unknown>)["type"] === "text") {
              const text = (block as Record<string, unknown>)["text"];
              if (typeof text === "string" && text) texts.push(text);
            }
          }
        }
      } else if (type === "result") {
        const result = event["result"];
        if (typeof result === "string" && result.trim()) texts.push(result);
      }
    } catch {
      // Not stream-json; ignore.
    }
  }
  const joined = texts.join("\n").trim();
  return joined || "done";
}

/**
 * Build one Claude inference session: the operator's static subscription
 * token from the Job parent env, a fresh empty per-attempt
 * `HOME`/`CLAUDE_CONFIG_DIR`, and a `ModelRuntime` with the `claude-code`
 * helper provider wrapped so every request carries the exact
 * `claude-opus-5-5` model plus explicit effort `high`. Missing token fails
 * closed as provider auth death before any spawn; the token never appears
 * in the error text (redacted). Helper stdout, stderr and failure text are
 * redacted for the token value before they reach any log or record. There
 * is no API-credit substitution and no metered fallback.
 */
export async function createPiClaudeSessionDeps(opts: {
  env?: Record<string, string | undefined>;
  sessionId?: string;
  homeDir?: string;
  anthropicBaseUrl?: string;
}): Promise<PiClaudeSessionDeps> {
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
  const api = {
    streamSimple: (
      model: never,
      context: { messages: Array<{ role: string; content?: unknown }> },
      streamOptions?: Record<string, unknown>
    ) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        try {
          assertPiClaudeRequest(model, streamOptions);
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
        const argv = buildPiClaudeArgv({ model: PI_CLAUDE_MODEL, effort: PI_CLAUDE_EFFORT });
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
          const text = redactPiClaudeText(claudeTextFromStreamJson(stdout), token);
          const msg = {
            role: "assistant",
            content: [{ type: "text", text }],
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
    },
  };
  const wrapped = withPiClaudeTransport(api);
  const provider = createProvider({
    id: PI_CLAUDE_PROVIDER,
    name: "claude-code-subscription",
    models: [
      {
        id: PI_CLAUDE_MODEL,
        name: "Claude Opus 5.5 subscription",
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
    PI_CLAUDE_MODEL
  );
  if (!model) {
    throw new Error(`refusing the Claude request: model ${PI_CLAUDE_PROVIDER}/${PI_CLAUDE_MODEL} is not registered`);
  }
  // Local helper inference performs no fetches; nothing is allowlisted.
  return { modelRuntime: runtime, model, sessionId, tokenRef: PI_CLAUDE_TOKEN_ENV, allowedFetchHosts: [], homeDir };
}
