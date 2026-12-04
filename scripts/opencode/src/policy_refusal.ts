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

const POLICY_REFUSAL_RE =
  /flagged\s+for\s+(possible\s+)?cybersecurity\s+risk|daybreak\s+access|safety\s+system|content\s*filter|responsibleaipolicyviolation|content\s+was\s+filtered|blocked\s+due\s+to\s+safety|blocked\s+by\s+.{0,80}?(safety|content\s*filter|moderation|content\s+policy)|rejected\s+as\s+a\s+result\s+of\s+.{0,80}?safety|violates\s+.{0,80}?(usage|content|safety).{0,40}?polic|content\s+policy|usage\s+policies|policy\s+violation|moderation\s+flagged|harm_category|finish\s*reason.{0,40}?safety|safety.{0,40}?finish\s*reason/i;

export function isPolicyRefusalText(text: string | null | undefined): boolean {
  if (!text) return false;
  return POLICY_REFUSAL_RE.test(text);
}
