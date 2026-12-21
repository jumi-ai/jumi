/**
 * Claude helper failure classification and usage (split from `pi_claude.ts`
 * for the file-size ratchet).
 */

import { PI_CLAUDE_MODELS } from "./pi_claude_constants.ts";

export type PiClaudeFailureKind = "auth-expired" | "quota" | "cancelled" | "provider-failure";

/** Operator-only checks (no registration, sign-in, or spend happens here). */
export const PI_CLAUDE_OPERATOR_CHECKS: readonly string[] = [
  "Sign in with `claude auth login` in a browser and confirm `/status` names the subscription",
  `Smoke the subscription meter with \`claude --model <model> -p\` for the profile's model (${PI_CLAUDE_MODELS.join(" or ")}) and watch the 5-hour/weekly usage`,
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
