/** One short line published when the chosen reviewer's family also wrote the head. */
export const INDEPENDENT_REVIEW_FALLBACK_LINE = "Reviewer family also wrote this PR: no other family available";

const CHECK_LINE_RE = /<!--\s*jumi-check:\s*(success|failure)(?:\s*;.*?)?\s*-->\s*$/i;

const CHECK_TRAILER_RE = /^(\s*)<!--\s*jumi-check:\s*(success|failure)(?:\s*;\s*((?:(?!-->).)*?))?\s*-->\s*$/i;

/** True when a line is the canonical standalone parent-owned disclosure line. */
export function isIndependentFallbackLine(line: string): boolean {
  return line === INDEPENDENT_REVIEW_FALLBACK_LINE;
}

/** True when the accepted markdown carries the canonical standalone disclosure line. */
export function hasIndependentFallbackLine(markdown: string): boolean {
  return markdown.split(/\r?\n/).some(isIndependentFallbackLine);
}

/** Remove every parent-owned fallback disclosure line. The fallback line is
 * parent-owned: child output (file artifact or MCP verdict) must never be
 * able to forge it on an independent review, so the parent strips any such
 * occurrence when not in fallback and normalizes to the canonical placement
 * when in fallback. Matching is by substring so quoted or emphasized
 * forgeries are also removed; a finding or trailer that merely carries the
 * text loses the copied phrase instead of losing its severity or trailer.
 * Identity when the line is absent. */
export function stripIndependentFallbackLine(markdown: string): string {
  if (!markdown.includes(INDEPENDENT_REVIEW_FALLBACK_LINE)) return markdown;
  const kept: string[] = [];
  for (const line of markdown.split("\n")) {
    if (!line.includes(INDEPENDENT_REVIEW_FALLBACK_LINE)) {
      kept.push(line);
      continue;
    }
    const trailer = CHECK_TRAILER_RE.exec(line);
    if (trailer) {
      const state = (trailer[2] ?? "success").toLowerCase();
      const reason = (trailer[3] ?? "").split(INDEPENDENT_REVIEW_FALLBACK_LINE).join("").replace(/\s+/g, " ").trim();
      kept.push(
        `${trailer[1] ?? ""}${reason ? `<!-- jumi-check: ${state}; ${reason} -->` : `<!-- jumi-check: ${state} -->`}`
      );
      continue;
    }
    const leading = /^\s*/.exec(line)?.[0] ?? "";
    const body = line
      .slice(leading.length)
      .split(INDEPENDENT_REVIEW_FALLBACK_LINE)
      .join("")
      .replace(/[ \t]{2,}/g, " ")
      .trimEnd();
    // A line that only wrapped the forged disclosure publishes nothing; a
    // finding, proof or prose line keeps its own text without the copy.
    if (!body.trim() || /^[\s>*_`~\-+]+$/.test(body.trim())) continue;
    kept.push(`${leading}${body}`);
  }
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
