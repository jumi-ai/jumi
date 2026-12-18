/**
 * Owner denial layer (issue #1027 slice): deny review and worker runs when
 * the owner file `<owner>/.jumi/.jumi.yml` (alias `<owner>/jumi-config/.jumi.yml`,
 * `.jumi` wins) is invalid, unreadable, or missing for a required owner.
 *
 * Split from `owner_settings.ts` for the file-size ratchet: the owner
 * snapshot reader stays there, the denial states and head-candidate
 * validation live here. The head of a settings-repository pull is never used as
 * policy; callers keep reading the default branch.
 */

import { isNotFoundError } from "./forge_errors.ts";
import { isGithubRateLimitError } from "./github_rate_limit.ts";
import { isMissingRequiredOwner, type OwnerDenialGate, type OwnerRequiredOwners } from "./owner_required_gate.ts";
import {
  isTransientOwnerError,
  OWNER_SETTINGS_PATH,
  OWNER_SETTINGS_REPO,
  OWNER_SETTINGS_REPO_ALIAS,
  OWNER_SETTINGS_REPOS,
  type OwnerPolicy,
  parseOwnerSettingsText,
  withOwnerRetry,
} from "./owner_settings.ts";
import { errorMessage } from "./util/error.ts";

export type { OwnerDenialGate, OwnerPolicy, OwnerRequiredOwners };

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

/** Owner file path as named in statuses and notes: `<owner>/.jumi/.jumi.yml`. */
function ownerFileDisplay(owner: string): string {
  return `${owner}/${OWNER_SETTINGS_REPO}/${OWNER_SETTINGS_PATH}`;
}

/**
 * Load the owner file `<owner>/.jumi/.jumi.yml` (alias `<owner>/jumi-config/.jumi.yml`,
 * `.jumi` wins) from that repository's default branch. Never throws: every failure maps to a state.
 *
 * - No file API or blank owner means `missing` (changes nothing).
 * - A missing `jumi-config` repository or file means `missing` for other
 *   owners but `missing-required` (denies) for a required owner: an owner
 *   listed in `JUMI_CONFIG_REQUIRED_OWNERS` only. Being served via the
 *   deployment allowlist never makes an owner required.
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
  requiredOwners?: OwnerRequiredOwners,
  gate?: OwnerDenialGate | undefined | null,
  readOpts?: { deferGithubRateLimit?: boolean }
): Promise<OwnerSettingsLoad> {
  const trimmedOwner = (owner ?? "").trim();
  if (!trimmedOwner) return { state: "missing" };
  if (!api || typeof api.getRepoFile !== "function") return { state: "missing" };
  const getRepo = api.getRepo;
  if (typeof getRepo !== "function") return { state: "missing" };
  const deferGithubRateLimit = readOpts?.deferGithubRateLimit === true;
  // On the deferring path a recognized GitHub limit stops this lookup before
  // any local retry or alias fallback so the tick can wait on it.
  const retryOwnerRead = <T>(op: () => Promise<T>): Promise<T> =>
    deferGithubRateLimit
      ? withOwnerRetry(op, (err) => !isGithubRateLimitError(err) && isTransientOwnerError(err))
      : withOwnerRetry(op);
  // Try each settings repository in preference order (`.jumi` wins). A clean
  // file miss on the winner falls through to the alias so single-repo forges
  // with only `jumi-config` still resolve; unreadable reads are remembered and
  // reported when no candidate supplies the file.
  let sawUnreadable: string | undefined;
  for (const candidate of OWNER_SETTINGS_REPOS) {
    let ownerRef = "";
    try {
      const info = await retryOwnerRead(() => getRepo.call(api, trimmedOwner, candidate));
      ownerRef = info?.default_branch?.trim() ? (info.default_branch as string).trim() : "";
    } catch (err) {
      if (deferGithubRateLimit && isGithubRateLimitError(err)) throw err;
      if (isNotFoundError(err)) continue;
      const msg = errorMessage(err);
      log?.(`owner settings unreadable for ${trimmedOwner}/${candidate}: ${msg}`);
      return { state: "unreadable", error: msg };
    }
    if (!ownerRef) {
      const msg = `default branch for ${trimmedOwner}/${candidate} cannot be resolved`;
      log?.(`owner settings unreadable for ${trimmedOwner}/${candidate}: ${msg}`);
      return { state: "unreadable", error: msg };
    }
    let file: { found: boolean; content?: string };
    try {
      file = await retryOwnerRead(() =>
        (api.getRepoFile as NonNullable<OwnerSettingsFileApi["getRepoFile"]>)(
          trimmedOwner,
          candidate,
          OWNER_SETTINGS_PATH,
          ownerRef
        )
      );
    } catch (err) {
      if (deferGithubRateLimit && isGithubRateLimitError(err)) throw err;
      if (!isNotFoundError(err)) {
        const msg = errorMessage(err);
        if (sawUnreadable === undefined) sawUnreadable = msg;
        log?.(`owner settings unreadable for ${trimmedOwner}/${candidate}@${ownerRef}: ${msg}`);
        // Remember the failure and try the alias before denying.
        continue;
      }
      continue;
    }
    if (file.found !== true) continue;
    if (typeof file.content !== "string" || file.content.trim() === "") {
      const msg = `owner file has no content for ${trimmedOwner}/${candidate}@${ownerRef}`;
      log?.(`owner settings unreadable for ${trimmedOwner}/${candidate}@${ownerRef}: ${msg}`);
      return { state: "unreadable", error: msg };
    }
    const parsed = parseOwnerSettingsText(file.content);
    if (!parsed.ok) {
      log?.(`owner settings invalid for ${trimmedOwner}/${candidate}@${ownerRef}: ${parsed.error}`);
      return { state: "invalid", error: parsed.error };
    }
    return { state: "valid", settings: parsed.settings };
  }
  if (sawUnreadable !== undefined) return { state: "unreadable", error: sawUnreadable };
  if (isMissingRequiredOwner(trimmedOwner, requiredOwners, gate)) return { state: "missing-required" };
  return { state: "missing" };
}

/** True when the owner state must stop work: invalid, unreadable, or missing for a required owner. */
export function isOwnerDenied(load: OwnerSettingsLoad): boolean {
  return load.state === "invalid" || load.state === "unreadable" || load.state === "missing-required";
}

/**
 * Failure/note text naming only the owner file and the state. Raw
 * parser/forge detail (`load.error`, which may carry forge request text
 * including URLs) never goes to the forge; it stays in logs via
 * `ownerDenialLogReason` and the loader's `log` calls. Matches the
 * documented contract and the `owner_gate.ts` note pattern.
 */
export function ownerDenialReason(owner: string, load: OwnerSettingsLoad): string {
  const display = ownerFileDisplay((owner ?? "").trim() || owner);
  if (load.state === "invalid") return `${display} is invalid`;
  if (load.state === "unreadable") return `${display} could not be read`;
  return `${display} could not be read: missing file`;
}

/** Log-only cause: generic denial reason plus raw detail (never posted to the forge). */
export function ownerDenialLogReason(owner: string, load: OwnerSettingsLoad): string {
  const cause = ownerDenialReason(owner, load);
  const detail = load.state === "invalid" || load.state === "unreadable" ? (load.error ?? "").trim() : "";
  return detail ? `${cause}: ${detail}` : cause;
}

/**
 * Validate a settings-repository (`<owner>/.jumi` or `<owner>/jumi-config`) pull head as a candidate owner file. Returns the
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
  /** Explicit required flag; wins over the required-owners list (mirrors `resolveOwnerGateRequired`). */
  ownerRequired?: boolean;
  /** Legacy deployment allowlist field; ignored for the required-owner decision. */
  ownerPolicy?: OwnerPolicy;
}): Promise<string | undefined> {
  const needle = (opts.repo ?? "").trim().toLowerCase();
  if (needle !== OWNER_SETTINGS_REPO.toLowerCase() && needle !== OWNER_SETTINGS_REPO_ALIAS.toLowerCase())
    return undefined;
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
    if (isMissingRequiredOwner(trimmedOwner, opts.requiredOwners, opts)) {
      return ownerDenialReason(trimmedOwner, { state: "missing-required" });
    }
    return undefined;
  }
  if (typeof file.content !== "string" || file.content.trim() === "") {
    const trimmedOwner = (opts.owner ?? "").trim() || opts.owner;
    const msg = `owner file has no content for ${trimmedOwner}/${opts.repo}@${opts.headSha}`;
    opts.log(`owner settings head unreadable for ${opts.owner}/${opts.repo}@${opts.headSha}: ${msg}`);
    return ownerDenialReason(trimmedOwner, { state: "unreadable", error: msg });
  }
  const parsed = parseOwnerSettingsText(file.content);
  if (!parsed.ok) {
    opts.log(`owner settings head invalid for ${opts.owner}/${opts.repo}@${opts.headSha}: ${parsed.error}`);
    return ownerDenialReason(opts.owner, { state: "invalid", error: parsed.error });
  }
  return undefined;
}

/**
 * Worker-time owner denial: default-branch state only (no head check).
 * Never throws, except that `deferGithubRateLimit` rethrows a recognized
 * GitHub limit so the caller can take the existing rate-limit wait instead
 * of mistaking the limit for a denial.
 */
export async function resolveOwnerWorkerDenial(
  api: OwnerSettingsFileApi | undefined,
  owner: string,
  log: (message: string) => void,
  requiredOwners?: OwnerRequiredOwners,
  gate?: OwnerDenialGate | undefined | null,
  readOpts?: { deferGithubRateLimit?: boolean }
): Promise<string | undefined> {
  try {
    const state = await loadOwnerState(api, owner, log, requiredOwners, gate, readOpts);
    if (isOwnerDenied(state)) {
      log(`owner settings denied for ${ownerFileDisplay(owner)}: ${ownerDenialLogReason(owner, state)}`);
      return ownerDenialReason(owner, state);
    }
  } catch (err) {
    if (readOpts?.deferGithubRateLimit && isGithubRateLimitError(err)) throw err;
    const detail = errorMessage(err);
    log(`owner settings unreadable for ${ownerFileDisplay(owner)}: ${detail}`);
    return ownerDenialReason(owner, { state: "unreadable", error: detail });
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
  requiredOwners?: OwnerRequiredOwners,
  gate?: OwnerDenialGate | undefined | null,
  readOpts?: { deferGithubRateLimit?: boolean }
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
      ...(gate?.ownerRequired !== undefined ? { ownerRequired: gate.ownerRequired } : {}),
      ...(gate?.ownerPolicy ? { ownerPolicy: gate.ownerPolicy } : {}),
    });
    if (head) return head;
  } catch (err) {
    log(`owner head settings unreadable: ${errorMessage(err)}`);
  }
  try {
    const state = await loadOwnerState(api, owner, log, requiredOwners, gate, readOpts);
    if (isOwnerDenied(state)) {
      log(`owner settings denied for ${ownerFileDisplay(owner)}: ${ownerDenialLogReason(owner, state)}`);
      return ownerDenialReason(owner, state);
    }
  } catch (err) {
    if (readOpts?.deferGithubRateLimit && isGithubRateLimitError(err)) throw err;
    const detail = errorMessage(err);
    log(`owner settings unreadable for ${ownerFileDisplay(owner)}: ${detail}`);
    return ownerDenialReason(owner, { state: "unreadable", error: detail });
  }
  return undefined;
}
