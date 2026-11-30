import { isNotFoundError } from "./forge_errors.ts";
import { loadRepoSettings, parseRepoSettingsText, REPO_SETTINGS_PATH } from "./repo_settings.ts";
import { errorMessage } from "./util/error.ts";

/** Owner-level defaults repository: `<owner>/jumi-config` holds the owner `.jumi.yml`. */
const OWNER_CONFIG_REPO = "jumi-config";

/** Owner file name: same `.jumi.yml`, read from the owner repo's default branch. */
const OWNER_SETTINGS_PATH = REPO_SETTINGS_PATH;

/** Owner file path as named in statuses and notes: `<owner>/jumi-config/.jumi.yml`. */
function ownerFileDisplay(owner: string): string {
  return `${owner}/${OWNER_CONFIG_REPO}/${OWNER_SETTINGS_PATH}`;
}

/** Repository-only keys: the owner file must not set them. */
const OWNER_FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["setup", "verify", "conflict_regenerate", "review_exclude"]);

export type OwnerSettingsLoad =
  | { state: "valid"; settings: Record<string, unknown> }
  | { state: "invalid"; error: string }
  | { state: "unreadable"; error: string }
  | { state: "missing" }
  | { state: "missing-required" };

function ownerOnlyKeyError(key: string): string {
  return `"${key}" cannot be set in the owner file (owner file "${OWNER_SETTINGS_PATH}")`;
}

function firstForbiddenKeyPresent(record: Record<string, unknown>): string | undefined {
  for (const key of ["conflict_regenerate", "review_exclude", "setup", "verify"] as const) {
    if (key in record && (record as Record<string, unknown>)[key] !== undefined) return key;
  }
  return undefined;
}

/** Parse owner-file text: strict repo parsing plus the repository-only ban. */
function parseOwnerSettingsText(
  text: string
): { ok: true; settings: Record<string, unknown> } | { ok: false; error: string } {
  const parsed = parseRepoSettingsText(text);
  if (!parsed.ok) return parsed as { ok: false; error: string };
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(text);
  } catch (err) {
    const message = errorMessage(err).replace(/\s+/g, " ").trim() || "could not be parsed";
    return { ok: false, error: message.length > 500 ? `${message.slice(0, 497)}...` : message };
  }
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const bad = firstForbiddenKeyPresent(raw as Record<string, unknown>);
    if (bad) return { ok: false, error: ownerOnlyKeyError(bad) };
  }
  return { ok: true, settings: parsed.settings as unknown as Record<string, unknown> };
}

export interface OwnerSettingsFileApi {
  getRepoFile?(owner: string, repo: string, path: string, ref: string): Promise<{ found: boolean; content?: string }>;
  getRepo?(owner: string, repo: string): Promise<{ default_branch?: string }>;
}

/**
 * Load the owner file `<owner>/jumi-config/.jumi.yml` from that
 * repository's default branch. Never throws: every failure maps to a state.
 *
 * - No file API, blank owner, or a missing `jumi-config` repository means
 *   `missing` (non-required owner: changes nothing).
 * - A present repository whose file is absent, or whose default branch
 *   cannot be resolved to a name, means `missing-required` (denies).
 * - A failed read (non-404) means `unreadable` (denies).
 * - A file that does not parse, names an unknown key, or sets a
 *   repository-only key means `invalid` (denies).
 */
export async function loadOwnerState(
  api: OwnerSettingsFileApi | undefined,
  owner: string,
  log?: (message: string) => void
): Promise<OwnerSettingsLoad> {
  const trimmedOwner = (owner ?? "").trim();
  if (!trimmedOwner) return { state: "missing" };
  if (!api || typeof api.getRepoFile !== "function") return { state: "missing" };
  let ownerRef = "";
  try {
    const getRepo = api.getRepo;
    if (typeof getRepo !== "function") return { state: "missing" };
    const info = await getRepo.call(api, trimmedOwner, OWNER_CONFIG_REPO);
    ownerRef = info?.default_branch?.trim() ? (info.default_branch as string).trim() : "";
  } catch (err) {
    if (isNotFoundError(err)) return { state: "missing" };
    const msg = errorMessage(err);
    log?.(`owner settings unreadable for ${trimmedOwner}/${OWNER_CONFIG_REPO}: ${msg}`);
    return { state: "unreadable", error: msg };
  }
  if (!ownerRef) {
    // Repository exists (no 404) but names no branch: the file cannot be
    // read, so a required owner denies instead of silently falling back.
    // A missing repository already returned `missing` above.
    try {
      // Distinguish "repo missing" (already handled) from "repo present but
      // branchless": re-check is unnecessary; treat empty ref as
      // missing-required so callers deny with the owner-file reason.
      return { state: "missing-required" };
    } catch {
      return { state: "missing-required" };
    }
  }
  let file: { found: boolean; content?: string };
  try {
    file = await api.getRepoFile(trimmedOwner, OWNER_CONFIG_REPO, OWNER_SETTINGS_PATH, ownerRef);
  } catch (err) {
    if (isNotFoundError(err)) return { state: "missing-required" };
    const msg = errorMessage(err);
    log?.(`owner settings unreadable for ${trimmedOwner}/${OWNER_CONFIG_REPO}@${ownerRef}: ${msg}`);
    return { state: "unreadable", error: msg };
  }
  if (file.found !== true || typeof file.content !== "string") return { state: "missing-required" };
  const parsed = parseOwnerSettingsText(file.content);
  if (!parsed.ok) {
    log?.(`owner settings invalid for ${trimmedOwner}/${OWNER_CONFIG_REPO}@${ownerRef}: ${parsed.error}`);
    return { state: "invalid", error: parsed.error };
  }
  return { state: "valid", settings: parsed.settings };
}

/** True when the owner state must stop work: invalid, unreadable, or missing for a required owner. */
export function isOwnerDenied(load: OwnerSettingsLoad): boolean {
  return load.state === "invalid" || load.state === "unreadable" || load.state === "missing-required";
}

/** Failure/note text naming the owner file and the cause. */
export function ownerDenialReason(owner: string, load: OwnerSettingsLoad): string {
  const display = ownerFileDisplay((owner ?? "").trim() || owner);
  if (load.state === "invalid") return `${display} is invalid: ${load.error}`;
  if (load.state === "unreadable") {
    const detail = (load.error ?? "").trim();
    return detail ? `${display} could not be read: ${detail}` : `${display} could not be read`;
  }
  // missing-required
  return `${display} could not be read: missing file`;
}

/**
 * Validate a `jumi-config` pull head as a candidate owner file. Returns the
 * failure reason when the head leaves the candidate invalid, else undefined.
 * Read failures are fail-open (no failure); only an invalid head fails.
 * The head is never used as policy: callers keep reading the default branch.
 */
export async function invalidHeadOwnerSettingsFailure(opts: {
  api: {
    getRepoFile?: (
      owner: string,
      repo: string,
      path: string,
      ref: string
    ) => Promise<{ found: boolean; content?: string }>;
    getPRFiles?: (owner: string, repo: string, index: number) => Promise<Array<{ filename: string }>>;
  };
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  changedFiles?: readonly { filename: string }[];
  log: (message: string) => void;
}): Promise<string | undefined> {
  if (opts.repo !== OWNER_CONFIG_REPO) return undefined;
  let touches: boolean;
  if (opts.changedFiles !== undefined) {
    touches = opts.changedFiles.some((file) => {
      const name = (file.filename ?? "").replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
      return name === OWNER_SETTINGS_PATH;
    });
  } else {
    const listFiles = opts.api.getPRFiles;
    if (typeof listFiles !== "function") return undefined;
    let files: Array<{ filename: string }>;
    try {
      files = await listFiles.call(opts.api, opts.owner, opts.repo, opts.prNumber);
    } catch (err) {
      opts.log(
        `owner settings pull files unreadable for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`
      );
      return undefined;
    }
    touches = files.some((file) => {
      const name = (file.filename ?? "")
        .replaceAll("\\", "/")
        .replace(/^\.\//, "")
        .replace(/^\/\/+/, "");
      return name === OWNER_SETTINGS_PATH;
    });
  }
  if (!touches) return undefined;
  const getFile = opts.api.getRepoFile;
  if (typeof getFile !== "function") return undefined;
  let file: { found: boolean; content?: string };
  try {
    file = await getFile.call(opts.api, opts.owner, opts.repo, OWNER_SETTINGS_PATH, opts.headSha);
  } catch (err) {
    opts.log(`owner settings head unreadable for ${opts.owner}/${opts.repo}@${opts.headSha}: ${errorMessage(err)}`);
    return undefined;
  }
  if (file.found !== true || typeof file.content !== "string") return undefined;
  const parsed = parseOwnerSettingsText(file.content);
  if (!parsed.ok) return `${ownerFileDisplay(opts.owner)} is invalid: ${parsed.error}`;
  return undefined;
}

/** Review-time owner denial: head candidate first, then default-branch state. Never throws. */
export async function resolveOwnerReviewDenial(
  api: OwnerSettingsFileApi | undefined,
  owner: string,
  repo: string,
  prNumber: number,
  headSha: string,
  log: (message: string) => void
): Promise<string | undefined> {
  try {
    const head = await invalidHeadOwnerSettingsFailure({ api: api as never, owner, repo, prNumber, headSha, log });
    if (head) return head;
  } catch (err) {
    log(`owner head settings unreadable: ${errorMessage(err)}`);
  }
  try {
    const state = await loadOwnerState(api, owner, log);
    if (isOwnerDenied(state)) return ownerDenialReason(owner, state);
  } catch (err) {
    return `${ownerFileDisplay(owner)} could not be read: ${errorMessage(err)}`;
  }
  return undefined;
}
