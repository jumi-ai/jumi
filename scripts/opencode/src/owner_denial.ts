/**
 * Owner denial layer (issue #1027 slice): deny review and worker runs when
 * the owner file `<owner>/jumi-config/.jumi.yml` is invalid, unreadable, or
 * missing for a required owner.
 *
 * Split from `owner_settings.ts` for the file-size ratchet: the owner
 * snapshot reader stays there, the denial states and head-candidate
 * validation live here. The head of a `jumi-config` pull is never used as
 * policy; callers keep reading the default branch.
 */

import { isNotFoundError } from "./forge_errors.ts";
import {
  isOwnerRequired,
  normalizeRequiredOwners,
  OWNER_CONFIG_REPO,
  OWNER_SETTINGS_PATH,
  parseOwnerSettingsText,
  parseRequiredOwners,
  withOwnerRetry,
} from "./owner_settings.ts";
import { errorMessage } from "./util/error.ts";

export type OwnerSettingsLoad =
  | { state: "valid"; settings: Record<string, unknown> }
  | { state: "invalid"; error: string }
  | { state: "unreadable"; error: string }
  | { state: "missing" }
  | { state: "missing-required" };

export interface OwnerSettingsFileApi {
  getRepoFile?(owner: string, repo: string, path: string, ref: string): Promise<{ found: boolean; content?: string }>;
  getRepo?(owner: string, repo: string): Promise<{ default_branch?: string }>;
}

/** Required-owner list shape accepted by the denial loader (mirrors owner_settings). */
export type OwnerRequiredOwners =
  | readonly string[]
  | Set<string>
  | Record<string, string | undefined>
  | undefined
  | null;

function requiredSetFromDenialOpt(requiredOwners: OwnerRequiredOwners): Set<string> {
  if (!requiredOwners) return new Set(parseRequiredOwners(process.env));
  if (requiredOwners instanceof Set) return requiredOwners;
  if (Array.isArray(requiredOwners)) return normalizeRequiredOwners(requiredOwners);
  return new Set(parseRequiredOwners(requiredOwners as Record<string, string | undefined>));
}

/** Owner file path as named in statuses and notes: `<owner>/jumi-config/.jumi.yml`. */
function ownerFileDisplay(owner: string): string {
  return `${owner}/${OWNER_CONFIG_REPO}/${OWNER_SETTINGS_PATH}`;
}

/**
 * Load the owner file `<owner>/jumi-config/.jumi.yml` from that
 * repository's default branch. Never throws: every failure maps to a state.
 *
 * - No file API or blank owner means `missing` (changes nothing).
 * - A missing `jumi-config` repository or file means `missing` for other
 *   owners but `missing-required` (denies) for a listed required owner.
 * - A present repository whose default branch cannot be resolved, a read
 *   failure (non-404), or missing/blank (whitespace-only) content means
 *   `unreadable` (denies: an emptied file never falls back to defaults).
 *   Transient errors get one bounded retry (shared with the snapshot
 *   loader) before landing here.
 * - A file that does not parse, names an unknown key, or sets a
 *   repository-only key means `invalid` (denies).
 */
export async function loadOwnerState(
  api: OwnerSettingsFileApi | undefined,
  owner: string,
  log?: (message: string) => void,
  requiredOwners?: OwnerRequiredOwners
): Promise<OwnerSettingsLoad> {
  const trimmedOwner = (owner ?? "").trim();
  if (!trimmedOwner) return { state: "missing" };
  if (!api || typeof api.getRepoFile !== "function") return { state: "missing" };
  let ownerRef = "";
  try {
    const getRepo = api.getRepo;
    if (typeof getRepo !== "function") return { state: "missing" };
    const info = await withOwnerRetry(() => getRepo.call(api, trimmedOwner, OWNER_CONFIG_REPO));
    ownerRef = info?.default_branch?.trim() ? (info.default_branch as string).trim() : "";
  } catch (err) {
    if (isNotFoundError(err)) {
      const required = requiredSetFromDenialOpt(requiredOwners);
      if (isOwnerRequired(trimmedOwner, required)) return { state: "missing-required" };
      return { state: "missing" };
    }
    const msg = errorMessage(err);
    log?.(`owner settings unreadable for ${trimmedOwner}/${OWNER_CONFIG_REPO}: ${msg}`);
    return { state: "unreadable", error: msg };
  }
  if (!ownerRef) {
    const msg = `default branch for ${trimmedOwner}/${OWNER_CONFIG_REPO} cannot be resolved`;
    log?.(`owner settings unreadable for ${trimmedOwner}/${OWNER_CONFIG_REPO}: ${msg}`);
    return { state: "unreadable", error: msg };
  }
  let file: { found: boolean; content?: string };
  try {
    file = await withOwnerRetry(() =>
      (api.getRepoFile as NonNullable<OwnerSettingsFileApi["getRepoFile"]>)(
        trimmedOwner,
        OWNER_CONFIG_REPO,
        OWNER_SETTINGS_PATH,
        ownerRef
      )
    );
  } catch (err) {
    if (isNotFoundError(err)) {
      const required = requiredSetFromDenialOpt(requiredOwners);
      if (isOwnerRequired(trimmedOwner, required)) return { state: "missing-required" };
      return { state: "missing" };
    }
    const msg = errorMessage(err);
    log?.(`owner settings unreadable for ${trimmedOwner}/${OWNER_CONFIG_REPO}@${ownerRef}: ${msg}`);
    return { state: "unreadable", error: msg };
  }
  if (file.found !== true) {
    const required = requiredSetFromDenialOpt(requiredOwners);
    if (isOwnerRequired(trimmedOwner, required)) return { state: "missing-required" };
    return { state: "missing" };
  }
  if (typeof file.content !== "string" || file.content.trim() === "") {
    const msg = `owner file has no content for ${trimmedOwner}/${OWNER_CONFIG_REPO}@${ownerRef}`;
    log?.(`owner settings unreadable for ${trimmedOwner}/${OWNER_CONFIG_REPO}@${ownerRef}: ${msg}`);
    return { state: "unreadable", error: msg };
  }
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
  return `${display} could not be read: missing file`;
}

/**
 * Validate a `jumi-config` pull head as a candidate owner file. Returns the
 * failure reason when the head leaves the candidate invalid, missing for a
 * required owner, or without readable content, else undefined.
 * Read failures stay fail-open (no failure); a missing head file denies only
 * for a required owner (same `missing file` denial as the default branch),
 * and a head file with missing or blank (whitespace-only) text denies as
 * unreadable, matching the default-branch mapping. The head is never used as policy: callers keep
 * reading the default branch.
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
  requiredOwners?: OwnerRequiredOwners;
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
      const name = (file.filename ?? "").replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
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
  if (file.found !== true) {
    const trimmedOwner = (opts.owner ?? "").trim();
    const required = requiredSetFromDenialOpt(opts.requiredOwners);
    if (isOwnerRequired(trimmedOwner, required)) return ownerDenialReason(trimmedOwner, { state: "missing-required" });
    return undefined;
  }
  if (typeof file.content !== "string" || file.content.trim() === "") {
    const trimmedOwner = (opts.owner ?? "").trim() || opts.owner;
    const msg = `owner file has no content for ${trimmedOwner}/${OWNER_CONFIG_REPO}@${opts.headSha}`;
    opts.log(`owner settings head unreadable for ${opts.owner}/${opts.repo}@${opts.headSha}: ${msg}`);
    return ownerDenialReason(trimmedOwner, { state: "unreadable", error: msg });
  }
  const parsed = parseOwnerSettingsText(file.content);
  if (!parsed.ok) return `${ownerFileDisplay(opts.owner)} is invalid: ${parsed.error}`;
  return undefined;
}

/** Worker-time owner denial: default-branch state only (no head check). Never throws. */
export async function resolveOwnerWorkerDenial(
  api: OwnerSettingsFileApi | undefined,
  owner: string,
  log: (message: string) => void,
  requiredOwners?: OwnerRequiredOwners
): Promise<string | undefined> {
  try {
    const state = await loadOwnerState(api, owner, log, requiredOwners);
    if (isOwnerDenied(state)) return ownerDenialReason(owner, state);
  } catch (err) {
    return `${ownerFileDisplay(owner)} could not be read: ${errorMessage(err)}`;
  }
  return undefined;
}

/** Review-time owner denial: head candidate first, then default-branch state. Never throws. */
export async function resolveOwnerReviewDenial(
  api: OwnerSettingsFileApi | undefined,
  owner: string,
  repo: string,
  prNumber: number,
  headSha: string,
  log: (message: string) => void,
  requiredOwners?: OwnerRequiredOwners
): Promise<string | undefined> {
  try {
    const head = await invalidHeadOwnerSettingsFailure({
      api: api as never,
      owner,
      repo,
      prNumber,
      headSha,
      log,
      requiredOwners,
    });
    if (head) return head;
  } catch (err) {
    log(`owner head settings unreadable: ${errorMessage(err)}`);
  }
  try {
    const state = await loadOwnerState(api, owner, log, requiredOwners);
    if (isOwnerDenied(state)) return ownerDenialReason(owner, state);
  } catch (err) {
    return `${ownerFileDisplay(owner)} could not be read: ${errorMessage(err)}`;
  }
  return undefined;
}
