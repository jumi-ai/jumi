/**
 * Claude helper argv and env (split from `pi_claude.ts` for the file-size
 * ratchet).
 *
 * The credential is the operator's static subscription token
 * (`CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`), read from the Job
 * parent env and passed to the helper explicitly. The helper env is a
 * minimal allowlist plus that one token: forge, provider, proxy and
 * `ANTHROPIC_*` variables are dropped, never fatal, and `ANTHROPIC_API_KEY`
 * never reaches the helper so billing cannot switch to API credit. A fresh
 * empty per-attempt `HOME`/`CLAUDE_CONFIG_DIR` is used; no login state is
 * copied and nothing refreshes or mints a credential.
 */

import { CLAUDE_SWITCH_MODELS_OFF_SETTINGS_JSON } from "./claude_refusal.ts";
import {
  isPiClaudeModel,
  PI_CLAUDE_COMMAND,
  PI_CLAUDE_EFFORT,
  PI_CLAUDE_MODEL,
  PI_CLAUDE_MODELS,
  PI_CLAUDE_TOKEN_ENV,
  PI_CLAUDE_TOKEN_REDACTED,
} from "./pi_claude_constants.ts";
import { CLAUDE_EFFORT_LEVELS } from "./runners.ts";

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
 * drops skills and slash commands. Only user settings from the fresh empty
 * HOME load (`--setting-sources user`), never checkout project/local files.
 * `--no-session-persistence` keeps the helper stateless per turn; Pi replays
 * history and owns compaction. Never `--bare`: bare mode skips subscription
 * sign-in. Effort defaults to `high` and rides on every invocation, matching
 * the legacy Gitea Claude runner.
 */
export function buildPiClaudeArgv(opts: { model?: string; effort?: string } = {}): string[] {
  const model = opts.model?.trim() || PI_CLAUDE_MODEL;
  if (!isPiClaudeModel(model)) {
    fail(`pi-claude serves only ${PI_CLAUDE_MODELS.join(" or ")}, got ${JSON.stringify(model)}`);
  }
  const requested = opts.effort?.trim() ? opts.effort.trim() : PI_CLAUDE_EFFORT;
  const effort = parsePiClaudeEffort(requested) ?? PI_CLAUDE_EFFORT;
  if (effort !== PI_CLAUDE_EFFORT) {
    fail(`pi-claude effort must stay ${PI_CLAUDE_EFFORT}, got ${JSON.stringify(effort)} (never lowered silently)`);
  }
  return [
    PI_CLAUDE_COMMAND,
    "-p",
    "--setting-sources",
    "user",
    "--model",
    model,
    // Command-line settings outrank checkout/user files: a safety-flagged
    // request must end as an error, never switch to an older Claude model,
    // and thinking stays on for an Opus 5.6 route.
    "--settings",
    CLAUDE_SWITCH_MODELS_OFF_SETTINGS_JSON,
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
