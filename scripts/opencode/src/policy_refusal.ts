/**
 * Provider safety/content-policy refusal detection (jumi#1150).
 *
 * When a provider refuses a prompt on safety or content-policy grounds, the
 * failure is about this prompt only: the next runner in the chain should run
 * it from scratch. The match stays narrow: a non-zero exit without refusal
 * text must not hop. Only the provider's refusal wording (stderr / thrown
 * failure text) counts; agent message text (`stdout`) never does, matching
 * the chain's existing hop classifier which reads `message` only.
 */
import { EngineFailedError, type EngineResult, type EngineRunOptions } from "./engine.ts";
import { isAbortError } from "./util/error.ts";

const POLICY_REFUSAL_RE =
  /flagged\s+for\s+(possible\s+)?cybersecurity\s+risk|daybreak\s+access|safety\s+system|content\s*filter|responsibleaipolicyviolation|content\s+was\s+filtered|blocked\s+due\s+to\s+safety|blocked\s+by\s+.{0,80}?(safety|content\s*filter|moderation|content\s+policy)|rejected\s+as\s+a\s+result\s+of\s+.{0,80}?safety|violates\s+.{0,80}?(usage|content|safety).{0,40}?polic|content\s+policy|usage\s+policies|policy\s+violation|moderation\s+flagged|harm_category|finish\s*reason.{0,40}?safety|safety.{0,40}?finish\s*reason/i;

export function isPolicyRefusalText(text: string | null | undefined): boolean {
  if (!text) return false;
  return POLICY_REFUSAL_RE.test(text);
}

/** Provider safety/content-policy refusal in an exit result. Same guards as
 * provider-unavailable: only a non-infra, non-auth, non-143 exit counts, and
 * only the provider's refusal wording in `message` (never agent `stdout`). */
export function isPolicyRefusalResult(result: EngineResult): boolean {
  if (result.status !== "exit") return false;
  if (result.infra === true) return false;
  if (result.auth === true) return false;
  if (result.exitCode === 143) return false;
  if (result.quota != null) return false;
  return isPolicyRefusalText(result.message ?? "");
}

/** Provider safety/content-policy refusal in a thrown runner failure. */
export function isPolicyRefusalError(err: unknown): boolean {
  if (!(err instanceof EngineFailedError)) return false;
  if (err.infra) return false;
  if (err.auth) return false;
  if (err.quota != null) return false;
  return isPolicyRefusalText(err.message ?? "");
}

/** Prefix naming the cause for a terminal policy refusal, preserving detail. */
function withPolicyRefusalPrefix(message: string): string {
  if (/provider policy refusal/i.test(message)) return message;
  return `provider policy refusal: ${message}`;
}

export function markPolicyRefusalResult(result: EngineResult): EngineResult {
  return { ...result, message: withPolicyRefusalPrefix(result.message ?? "engine exit") };
}

export function markPolicyRefusalError(err: unknown): unknown {
  if (err instanceof EngineFailedError) {
    err.message = withPolicyRefusalPrefix(err.message);
    return err;
  }
  if (err instanceof Error) {
    err.message = withPolicyRefusalPrefix(err.message);
    return err;
  }
  return err;
}

/** A policy refusal hops only from scratch: never on a continued session, an
 * abort, or without a next runner. Same shape as the chain's quota-hop guard. */
export function isPolicyOnlyHopError(err: unknown, opts: EngineRunOptions, hasNext: boolean): boolean {
  return (
    isPolicyRefusalError(err) && hasNext && !opts.continueSession && !opts.abortSignal?.aborted && !isAbortError(err)
  );
}

export function isPolicyOnlyHopResult(result: EngineResult, opts: EngineRunOptions, hasNext: boolean): boolean {
  return isPolicyRefusalResult(result) && hasNext && !opts.continueSession && !opts.abortSignal?.aborted;
}
