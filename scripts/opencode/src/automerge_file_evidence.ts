import { REPO_SETTINGS_PATH } from "./repo_settings_registry.ts";

/**
 * Changed-file evidence for automerge scheduling and restore only.
 *
 * A reported rename (`status: "renamed"`, or a usable `previous_filename`
 * from an older fake with no status) is resolved at either end: a known
 * root `.jumi.yml` as the destination or the source is a settings rename,
 * two known unrelated paths are ordinary evidence, and any other rename —
 * a missing, blank, or non-string source (or an unknown destination) —
 * makes the whole list unreadable for automerge, even alongside another
 * settings touch. Callers treat unreadable exactly like a failed file-list
 * read. Ordinary edits and additions need no source path.
 *
 * This is deliberately separate from `prTouchesRepoSettings` (head
 * settings validation in review), the review-exclusion partition, and the
 * general-purpose review file list: none of those contracts change here.
 */

type EvidenceFile = {
  filename?: unknown;
  previous_filename?: unknown;
  status?: unknown;
};

/** Repository-relative path when `value` is a usable nonblank string path. */
function knownPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replaceAll("\\", "/");
  if (!trimmed) return undefined;
  let path = trimmed;
  for (;;) {
    if (path.startsWith("./")) {
      path = path.slice(2);
      continue;
    }
    if (path.startsWith("/")) {
      path = path.slice(1);
      continue;
    }
    break;
  }
  return path === "" ? undefined : path;
}

function isReportedRename(file: EvidenceFile): boolean {
  const status = typeof file.status === "string" ? file.status.trim().toLowerCase() : "";
  if (status) return status === "renamed";
  // Older fakes without a status still signal a rename with a usable source.
  return knownPath(file.previous_filename) !== undefined;
}

/**
 * Classify a pull file list as automerge evidence. Never throws on odd
 * entries: a non-array list is unreadable, and non-object or path-less
 * ordinary entries simply carry no evidence.
 */
export function classifyAutomergeFileEvidence(files: ReadonlyArray<EvidenceFile>) {
  let unreadable = false;
  let hasSettingsRename = false;
  let hasPlainSettingsTouch = false;
  if (!Array.isArray(files)) {
    return { unreadable: true, touchesSettings: false, hasSettingsRename, hasPlainSettingsTouch };
  }
  for (const file of files) {
    if (!file || typeof file !== "object") continue;
    const destination = knownPath(file.filename);
    if (!isReportedRename(file)) {
      if (destination === REPO_SETTINGS_PATH) hasPlainSettingsTouch = true;
      continue;
    }
    const source = knownPath(file.previous_filename);
    if (destination === REPO_SETTINGS_PATH || source === REPO_SETTINGS_PATH) {
      hasSettingsRename = true;
      continue;
    }
    if (source === undefined || destination === undefined) unreadable = true;
  }
  return {
    unreadable,
    touchesSettings: hasSettingsRename || hasPlainSettingsTouch,
    hasSettingsRename,
    hasPlainSettingsTouch,
  };
}
