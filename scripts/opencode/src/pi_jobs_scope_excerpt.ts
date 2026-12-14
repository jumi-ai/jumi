// Split from `pi_jobs_scope.ts` to keep the file-size ratchet green: bounded
// working-issue excerpt selection lives here, scope assembly stays there.
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

export function byteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

export function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes || maxBytes <= 0) return maxBytes <= 0 ? "" : text;
  let end = maxBytes;
  while (end > 0) {
    try {
      return decoder.decode(bytes.slice(0, end));
    } catch {
      end -= 1;
    }
  }
  return "";
}

interface PiScopeSection {
  heading: string;
  text: string;
  priority: boolean;
}

function splitSections(body: string): Array<PiScopeSection> {
  const lines = body.split("\n");
  const sections: Array<{ heading: string; lines: string[] }> = [];
  let current: { heading: string; lines: string[] } = { heading: "", lines: [] };
  let hasHeading = false;
  for (const line of lines) {
    if (/^#{1,6}\s+/.test(line)) {
      if (hasHeading || current.lines.length > 0 || current.heading) {
        sections.push(current);
      }
      current = { heading: line, lines: [line] };
      hasHeading = true;
    } else {
      current.lines.push(line);
    }
  }
  sections.push(current);
  // Drop leading empty section when body starts with a heading.
  const filtered = sections.filter((s, i) => !(i === 0 && s.heading === "" && s.lines.join("\n").trim() === ""));
  return filtered.map((s) => {
    const text = s.lines.join("\n");
    const headingText = s.heading.replace(/^#{1,6}\s+/, "");
    const priority =
      s.heading !== "" &&
      /requirements?|required behavior|done when|acceptance|\btests?\b|scope|exclusions?/i.test(headingText);
    return { heading: s.heading, text, priority };
  });
}

const OMISSION_MARK = "\n\n[omitted to fit working-issue budget]\n\n";
export const TRUNCATION_MARK = "\n[truncated to fit working-issue budget]\n";

function selectLeadingTail(leadingText: string, budgetBytes: number): string | undefined {
  const paragraphs = leadingText
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (paragraphs.length === 0 || budgetBytes <= 0) return undefined;
  const sep = "\n\n";
  const sepBytes = byteLength(sep);
  const kept: string[] = [];
  let used = 0;
  for (let i = paragraphs.length - 1; i >= 0; i -= 1) {
    const paragraph = paragraphs[i]!;
    const need = kept.length === 0 ? byteLength(paragraph) : byteLength(paragraph) + sepBytes;
    if (used + need > budgetBytes) break;
    kept.unshift(paragraph);
    used += need;
  }
  if (kept.length === 0) return undefined;
  return kept.join(sep);
}

function headingLabel(heading: string): string {
  return heading.replace(/^#{1,6}\s+/, "").trim();
}

export function incompletePrioritySections(rawBody: string, excerptText: string, truncated: boolean): string[] {
  if (!truncated) return [];
  const sections = splitSections(rawBody ?? "");
  const priority = sections.filter((s) => s.priority);
  if (priority.length === 0) return [];
  const out: string[] = [];
  for (const s of priority) {
    if (!excerptText.includes(s.text)) {
      const label = headingLabel(s.heading);
      if (label) out.push(label);
    }
  }
  return [...new Set(out)];
}

export function selectIssueBody(
  body: string,
  budgetBytes: number
): { text: string; truncated: boolean; incompleteSections: string[] } {
  const raw = body ?? "";
  if (byteLength(raw) <= budgetBytes) return { text: raw, truncated: false, incompleteSections: [] };
  if (budgetBytes <= byteLength(TRUNCATION_MARK) + 32) {
    const labels = splitSections(raw)
      .filter((s) => s.priority)
      .map((s) => headingLabel(s.heading))
      .filter((l) => l.length > 0);
    return {
      text: `[omitted; working-issue body exceeds budget]`,
      truncated: true,
      incompleteSections: [...new Set(labels)],
    };
  }
  const sections = splitSections(raw);
  const hasHeadings = sections.some((s) => s.heading !== "");
  if (!hasHeadings) {
    const kept = truncateUtf8(raw, budgetBytes - byteLength(TRUNCATION_MARK));
    const text = `${kept}${TRUNCATION_MARK}`;
    return { text, truncated: true, incompleteSections: incompletePrioritySections(raw, text, true) };
  }
  const priority = sections.filter((s) => s.priority);
  if (priority.length === 0) {
    const kept = truncateUtf8(raw, budgetBytes - byteLength(TRUNCATION_MARK));
    const text = `${kept}${TRUNCATION_MARK}`;
    return { text, truncated: true, incompleteSections: incompletePrioritySections(raw, text, true) };
  }
  const priorityText = priority.map((s) => s.text).join("\n\n");
  if (byteLength(priorityText) <= budgetBytes) {
    // Keep priority sections, mark narrative omitted. Use spare bytes for
    // unheaded leading prose (an author can state a requirement or
    // exclusion in an ordinary paragraph). When only part fits, prefer
    // complete paragraphs nearest the first heading, kept in reading order.
    const firstHeadingIndex = sections.findIndex((s) => s.heading !== "");
    if (firstHeadingIndex > 0) {
      const leadingText = sections
        .slice(0, firstHeadingIndex)
        .map((s) => s.text)
        .join("\n\n")
        .trim();
      if (leadingText.length > 0) {
        const markBytes = byteLength(OMISSION_MARK);
        const fullBytes = byteLength(leadingText);
        if (fullBytes + markBytes * 2 + byteLength(priorityText) <= budgetBytes) {
          const text = `${leadingText}${OMISSION_MARK}${priorityText}${OMISSION_MARK}`;
          return { text, truncated: true, incompleteSections: incompletePrioritySections(raw, text, true) };
        }
        const tailBudget = budgetBytes - byteLength(priorityText) - markBytes * 3;
        const tail = selectLeadingTail(leadingText, tailBudget);
        if (tail !== undefined) {
          const text = `${OMISSION_MARK}${tail}${OMISSION_MARK}${priorityText}${OMISSION_MARK}`;
          return {
            text,
            truncated: true,
            incompleteSections: incompletePrioritySections(raw, text, true),
          };
        }
      }
    }
    // Keep priority sections, mark narrative omitted.
    const mark = OMISSION_MARK;
    if (byteLength(priorityText) + byteLength(mark) <= budgetBytes) {
      const text = `${priorityText}${mark}`;
      return { text, truncated: true, incompleteSections: incompletePrioritySections(raw, text, true) };
    }
    const kept = truncateUtf8(priorityText, budgetBytes - byteLength(TRUNCATION_MARK));
    const text = `${kept}${TRUNCATION_MARK}`;
    return { text, truncated: true, incompleteSections: incompletePrioritySections(raw, text, true) };
  }
  const kept = truncateUtf8(priorityText, budgetBytes - byteLength(TRUNCATION_MARK));
  const text = `${kept}${TRUNCATION_MARK}`;
  return { text, truncated: true, incompleteSections: incompletePrioritySections(raw, text, true) };
}
