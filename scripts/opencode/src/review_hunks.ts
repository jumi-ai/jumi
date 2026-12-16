/**
 * Parent-side hunk evidence for review verdict validation (jumi#662,
 * jumi#1346).
 *
 * Gitea's changed-file payload has no `patch` field and GitHub's diff entry
 * makes it optional, so a changed file can reach the verdict store with no
 * hunk map and reject every located finding as "line outside hunks". Both
 * review paths keep a supplied nonempty forge patch and otherwise build
 * bounded parent-side evidence for that listed file from the pinned PR
 * comparison: the merge base of `jumi/target` and `HEAD` to `HEAD`, with
 * literal pathspecs so the evidence belongs to that file only. The forge's
 * changed-file list is never extended, and prompt budgets, `review_files`
 * byte counts and publication/finding-outcome inputs keep the forge patches
 * unchanged: this evidence is only for finding validation.
 */

import type { PullFile } from "./ports.ts";
import { usableMcpPath } from "./review_verdict_store.ts";
import { errorMessage } from "./util/error.ts";
import type { GitRunner } from "./workspace.ts";

/** Byte cap for one file's fallback hunk evidence; cut on a whole line. */
const MAX_FALLBACK_PATCH_BYTES = 500_000;

function parseDiffGitHeader(header: string): { a?: string; b?: string } | undefined {
  const rest = header.slice("diff --git ".length);
  const tokens: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (quoted) {
      cur += ch;
      if (ch === "\\" && i + 1 < rest.length) {
        cur += rest[i + 1];
        i++;
      } else if (ch === '"') {
        quoted = false;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
      cur += ch;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  if (tokens.length < 2) return undefined;
  const strip = (token: string, prefix: string): string | undefined => {
    let value = token;
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value
        .slice(1, -1)
        .replace(/\\(["\\])/g, "$1")
        .replace(/\\t/g, "\t");
    }
    if (!value.startsWith(prefix)) return undefined;
    return value.slice(prefix.length);
  };
  return { a: strip(tokens[0] ?? "", "a/"), b: strip(tokens[1] ?? "", "b/") };
}

export function splitGitDiffByFile(diffText: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!diffText.trim()) return out;
  const lines = diffText.split("\n");
  const starts: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("diff --git ")) starts.push(i);
  }
  if (starts.length === 0) return out;
  for (let s = 0; s < starts.length; s++) {
    const start = starts[s] ?? 0;
    const end = s + 1 < starts.length ? (starts[s + 1] ?? lines.length) : lines.length;
    const section = lines.slice(start, end).join("\n");
    const paths = parseDiffGitHeader(lines[start] ?? "");
    if (!paths) continue;
    const { a, b } = paths;
    if (b && b !== "dev/null") {
      const prev = out.get(b);
      out.set(b, prev ? `${prev}\n${section}` : section);
    }
    if (a && a !== "dev/null" && a !== b && !out.has(a)) {
      out.set(a, section);
    }
  }
  return out;
}

/** A path the verdict store will accept as a location key, unchanged by normalization. */
function literalVerdictPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const usable = usableMcpPath(value);
  if (!usable || usable !== value) return undefined;
  return usable;
}

/** Bound one file's diff to complete lines; a partial row never reads as a line. */
function boundPatch(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const bytes = new TextEncoder().encode(trimmed);
  if (bytes.byteLength <= MAX_FALLBACK_PATCH_BYTES) return trimmed;
  let cut = MAX_FALLBACK_PATCH_BYTES;
  while (cut > 0 && bytes[cut - 1] !== 0x0a) cut--;
  if (cut === 0) return undefined;
  const bounded = new TextDecoder().decode(bytes.slice(0, cut)).trim();
  return bounded || undefined;
}

/** Keep only the section for `filename` when a pathspec matched more than one file. */
function sectionForFile(raw: string, filename: string): string {
  if (raw.split("\n").filter((line) => line.startsWith("diff --git ")).length <= 1) return raw;
  return splitGitDiffByFile(raw).get(filename) ?? "";
}

/** Parse `git diff --name-status -z` output into new-path -> old-path for renames. */
function parseRenameMap(output: string): Map<string, string> {
  const out = new Map<string, string>();
  const tokens = output.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i++] ?? "";
    if (!status) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = tokens[i++] ?? "";
      const to = tokens[i++] ?? "";
      if (from && to) out.set(to, from);
    } else {
      i += 1;
    }
  }
  return out;
}

interface FillMissingVerdictPatchesOpts {
  git: GitRunner;
  cwd: string;
  env: Record<string, string | undefined>;
  changedFiles: readonly PullFile[];
  excludedFiles?: readonly string[];
  log?: (message: string) => void;
}

/**
 * Fill missing/empty forge patches for the verdict store's hunk map.
 * Every listed eligible file is handled on its own so a comparison failure
 * or exception for one path leaves only that path without inferred
 * locations; other paths keep their evidence. No retry and no saved state:
 * a later independently admitted review reevaluates the comparison.
 */
export async function fillMissingVerdictPatches(opts: FillMissingVerdictPatchesOpts): Promise<PullFile[]> {
  const unchanged = [...opts.changedFiles];
  if (unchanged.length === 0) return unchanged;
  const excluded = new Set(opts.excludedFiles ?? []);
  const missing = new Set<number>();
  for (let i = 0; i < unchanged.length; i++) {
    const file = unchanged[i];
    if (!file || typeof file.filename !== "string") continue;
    if (excluded.has(file.filename)) continue;
    if (typeof file.patch === "string" && file.patch.trim() !== "") continue;
    if (!literalVerdictPath(file.filename)) continue;
    missing.add(i);
  }
  if (missing.size === 0) return unchanged;

  let renameMapPromise: Promise<Map<string, string>> | undefined;
  const renameMap = () => {
    renameMapPromise ??= (async () => {
      try {
        const raw = await opts.git(
          ["diff", "--no-ext-diff", "--no-textconv", "--find-renames", "--name-status", "-z", "jumi/target...HEAD"],
          {
            cwd: opts.cwd,
            env: opts.env,
          }
        );
        return parseRenameMap(raw);
      } catch (err) {
        opts.log?.(`git rename map unavailable for hunk evidence: ${errorMessage(err)}`);
        return new Map<string, string>();
      }
    })();
    return renameMapPromise;
  };

  const patchCache = new Map<string, string | undefined>();
  const readPatch = async (file: PullFile, previous: string | undefined): Promise<string | undefined> => {
    const pathspecs = [`:(literal)${file.filename}`];
    if (previous && previous !== file.filename) pathspecs.push(`:(literal)${previous}`);
    const key = pathspecs.join("\0");
    if (patchCache.has(key)) return patchCache.get(key);
    let patch: string | undefined;
    try {
      const raw = await opts.git(
        [
          "diff",
          "jumi/target...HEAD",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--unified=3",
          "--find-renames",
          "--",
          ...pathspecs,
        ],
        { cwd: opts.cwd, env: opts.env }
      );
      patch = boundPatch(sectionForFile(typeof raw === "string" ? raw : "", file.filename));
    } catch (err) {
      opts.log?.(`git diff for hunk evidence unavailable for ${file.filename}: ${errorMessage(err)}`);
      patch = undefined;
    }
    patchCache.set(key, patch);
    return patch;
  };

  const out: PullFile[] = [];
  for (let i = 0; i < unchanged.length; i++) {
    const file = unchanged[i]!;
    if (!missing.has(i)) {
      out.push(file);
      continue;
    }
    let previous = literalVerdictPath(file.previous_filename);
    if (previous === file.filename) previous = undefined;
    const status = typeof file.status === "string" ? file.status.toLowerCase() : "";
    if (!previous && status === "renamed") {
      const from = (await renameMap()).get(file.filename);
      if (from && from !== file.filename && literalVerdictPath(from)) previous = from;
    }
    let patch = await readPatch(file, previous);
    if (!previous && patch && status !== "added" && /^new file mode /m.test(patch)) {
      const from = (await renameMap()).get(file.filename);
      if (from && from !== file.filename && literalVerdictPath(from)) {
        previous = from;
        patch = await readPatch(file, previous);
      }
    }
    if (patch) {
      out.push({ ...file, patch });
    } else {
      const rest = { ...file };
      delete rest.patch;
      out.push(rest);
    }
  }
  return out;
}
