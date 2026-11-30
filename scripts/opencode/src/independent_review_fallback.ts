/** One short line published when the chosen reviewer's family also wrote the head. */
export const INDEPENDENT_REVIEW_FALLBACK_LINE = "Reviewer family also wrote this PR: no other family available";

const CHECK_LINE_RE = /<!--\s*jumi-check:\s*(success|failure)(?:\s*;.*?)?\s*-->\s*$/i;

/** Remove every parent-owned fallback disclosure line. The fallback line is
 * parent-owned: child output (file artifact or MCP verdict) must never be
 * able to forge it on an independent review, so the parent strips any such
 * line when not in fallback and normalizes to the canonical placement when
 * in fallback. Matching is by substring so quoted or emphasized forgeries
 * are also removed. Identity when the line is absent. */
export function stripIndependentFallbackLine(markdown: string): string {
  if (!markdown.includes(INDEPENDENT_REVIEW_FALLBACK_LINE)) return markdown;
  const kept = markdown.split("\n").filter((line) => !line.includes(INDEPENDENT_REVIEW_FALLBACK_LINE));
  const collapsed = kept.join("\n").replace(/\n{3,}/g, "\n\n");
  if (collapsed.trim() === "") return "";
  return collapsed.trimEnd();
}

/** Insert the fallback line before the `jumi-check` trailer (or append when no trailer). Idempotent. */
export function withIndependentFallbackLine(markdown: string): string {
  if (markdown.includes(INDEPENDENT_REVIEW_FALLBACK_LINE)) return markdown;
  const text = markdown.trimEnd();
  if (!text) return INDEPENDENT_REVIEW_FALLBACK_LINE;
  const lines = text.split("\n");
  let trailerIndex = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;
    if (CHECK_LINE_RE.test(line)) trailerIndex = i;
    break;
  }
  if (trailerIndex >= 0) {
    const before = lines.slice(0, trailerIndex).join("\n").trimEnd();
    const trailer = lines.slice(trailerIndex).join("\n");
    const insert = before ? `${before}\n\n${INDEPENDENT_REVIEW_FALLBACK_LINE}` : INDEPENDENT_REVIEW_FALLBACK_LINE;
    return `${insert}\n${trailer}`;
  }
  return `${text}\n\n${INDEPENDENT_REVIEW_FALLBACK_LINE}`;
}
