/**
 * Claude subscription route constants (split from `pi_claude.ts` for the
 * file-size ratchet: the route module stays small while new files hold the
 * production wiring).
 *
 * Pi owns history, tools, approvals and compaction. The unmodified,
 * operator-signed-in `claude -p` is inference only: it never runs tools.
 */

import type { PiDataScope, PiProfileDefinition } from "./pi_profiles.ts";

/** Pi route name. Allowlist it to opt in; unset means off. */
export const PI_CLAUDE_ROUTE_NAME = "pi-claude-opus-subscription" as const;
/** Default subscription model and the helper's default with no input. */
export const PI_CLAUDE_MODEL = "claude-opus-5-5" as const;
/** Second full Opus model ID admitted on the Claude subscription route. */
export const PI_CLAUDE_OPUS_56_MODEL = "claude-opus-5-6" as const;
/** Full model IDs the Claude subscription route admits; aliases are rejected. */
export const PI_CLAUDE_MODELS = [PI_CLAUDE_MODEL, PI_CLAUDE_OPUS_56_MODEL] as const;
type PiClaudeModel = (typeof PI_CLAUDE_MODELS)[number];
export function isPiClaudeModel(value: unknown): value is PiClaudeModel {
  return typeof value === "string" && (PI_CLAUDE_MODELS as readonly string[]).includes(value);
}
/** Pi provider id for the Claude Code subscription extension shape. */
export const PI_CLAUDE_PROVIDER = "claude-code" as const;
/** Local helper endpoint: inference is a `claude -p` spawn, not HTTPS. */
export const PI_CLAUDE_ENDPOINT = "process://claude-code" as const;
/** Binary reused from the pinned image install (no third image). */
export const PI_CLAUDE_COMMAND = "claude" as const;
/** Reviewed Pi SDK (mirrors `package.json` @earendil-works/pi-coding-agent). */
export const PI_CLAUDE_PINNED_PI = "1.12.0" as const;
/** Explicit reasoning effort on every helper invocation. Never lowered silently. */
export const PI_CLAUDE_EFFORT = "high" as const;
/** Limit marker name and display cause while waiting for a subscription reset (jumi#1618). */
export const CLAUDE_SUBSCRIPTION_LIMIT_NAME = "claude-subscription-limit" as const;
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
