/**
 * Exact path evidence for the review-carry disjointness decision.
 *
 * Forge filenames are compared with Git paths as exact strings. Git paths
 * come from NUL-delimited (`-z`) output, so paths may contain newlines,
 * tabs, leading or trailing whitespace, quotes, and a leading BOM; no
 * record is trimmed, unquoted, or lossy-decoded. Any record list that is
 * not unambiguously complete or cannot be represented losslessly is
 * unknown and declines carry.
 */

function losslessPathText(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) return false;
  try {
    const encoded = new TextEncoder().encode(value);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(encoded) === value;
  } catch {
    return false;
  }
}

/**
 * Parse `git diff --name-only -z` output. Empty output is a valid empty
 * path list; every nonempty result must end in NUL and contain only
 * nonempty, lossless path records.
 */
export function parseExactPathList(raw: unknown): string[] | undefined {
  if (typeof raw !== "string") return undefined;
  if (raw === "") return [];
  if (!raw.endsWith("\0")) return undefined;
  const records = raw.slice(0, -1).split("\0");
  if (records.some((record) => !losslessPathText(record))) return undefined;
  return records as string[];
}

/** One validated `git diff --name-status -z` record. */
export interface ExactNameStatusRecord {
  status: string;
  paths: string[];
}

// `--name-status` emits plain status letters, with a similarity score on
// R/C records. Anything else is malformed evidence, not a path.
const EXACT_STATUS_RE = /^(?:[ADMTUXB]|[RC]\d*)$/;

/** Parse and validate `git diff --name-status -z` output. */
export function parseExactNameStatusList(raw: unknown): ExactNameStatusRecord[] | undefined {
  if (typeof raw !== "string") return undefined;
  if (raw === "") return [];
  if (!raw.endsWith("\0")) return undefined;
  const tokens = raw.slice(0, -1).split("\0");
  const records: ExactNameStatusRecord[] = [];
  let index = 0;
  while (index < tokens.length) {
    const status = tokens[index++];
    if (typeof status !== "string" || !EXACT_STATUS_RE.test(status)) return undefined;
    const renameOrCopy = status.startsWith("R") || status.startsWith("C");
    const pathCount = renameOrCopy ? 2 : 1;
    const paths: string[] = [];
    for (let i = 0; i < pathCount; i++) {
      const path = tokens[index++];
      if (!losslessPathText(path)) return undefined;
      paths.push(path);
    }
    records.push({ status, paths });
  }
  return records;
}

/**
 * Validate the forge PR filenames. Both review paths require a nonempty
 * list of exact, usable names: missing/non-string/empty/NUL-containing
 * names or a non-lossless string make the whole PR evidence unusable.
 * Whitespace is path data, never trimmed.
 */
export function usablePullFilenames(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const names: string[] = [];
  for (const value of raw) {
    if (!losslessPathText(value)) return undefined;
    names.push(value);
  }
  return names;
}
