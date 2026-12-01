import { isNotFoundError } from "./forge_errors.ts";
import { OWNER_SETTINGS_PATH, OWNER_SETTINGS_REPOS, parseOwnerSettingsText } from "./owner_settings.ts";
import {
  effectiveTrustedSenderLogins,
  isOwnerFileUnreadableError,
  loadRepoSettings,
  markOwnerFileUnreadable,
  type RepoSettingsFileApi,
  type RepoSettingsLoad,
} from "./repo_settings.ts";
import { errorMessage } from "./util/error.ts";

type OwnerTrustFileApi = RepoSettingsFileApi;

/**
 * Load the owner-level `trusted_senders` list from
 * `<owner>/.jumi` (alias `<owner>/jumi-config`; `.jumi` wins) (`.jumi.yml` at the root of that repository's
 * default branch). A missing repository or file (including a 404), an invalid file,
 * a file without the key, or a file containing any
 * owner-forbidden key (see `OWNER_DISALLOWED_KEYS`) all mean "no owner list"
 * (`undefined`): the owner file is optional and silent. A forge error while
 * resolving/reading `<owner>/.jumi` (`<owner>/jumi-config` alias, not a 404) throws a marked
 * owner-unreadable error so callers fail closed instead of dropping owner narrowing.
 * An explicitly empty `trusted_senders: []` in either file is invalid,
 * so it also yields no owner list here. The owner parser (not the repository
 * parser) decides validity, so the trust decision agrees with the
 * `owner_settings` diagnostic.
 */
export async function loadOwnerTrustedSenders(
  api: OwnerTrustFileApi | undefined,
  owner: string,
  log?: (message: string) => void
): Promise<readonly string[] | undefined> {
  try {
    if (!api || typeof api.getRepoFile !== "function") return undefined;
    const trimmedOwner = owner.trim();
    if (!trimmedOwner) return undefined;
    const getRepo = api.getRepo;
    if (typeof getRepo !== "function") return undefined;
    // Try each settings repository in preference order (`.jumi` wins). A clean
    // miss falls through to the alias; a forge error (not a 404) throws a
    // marked owner-unreadable error so callers fail closed.
    for (const repo of OWNER_SETTINGS_REPOS) {
      let ownerRef = "";
      try {
        const info = await getRepo.call(api, trimmedOwner, repo);
        ownerRef = info?.default_branch?.trim() ? info.default_branch.trim() : "";
      } catch (err) {
        if (isNotFoundError(err)) continue;
        log?.(`owner settings unreadable for ${trimmedOwner}/${repo}: ${errorMessage(err)}`);
        throw markOwnerFileUnreadable(err);
      }
      if (!ownerRef) {
        // Repo exists but names no branch: unreadable, fail closed like a
        // forge error (matches `loadOwnerState`/`loadOwnerSettings`).
        const msg = `default branch for ${trimmedOwner}/${repo} cannot be resolved`;
        log?.(`owner settings unreadable for ${trimmedOwner}/${repo}: ${msg}`);
        throw markOwnerFileUnreadable(new Error(msg));
      }
      let file: { found: boolean; content?: string };
      try {
        const getFile = api.getRepoFile;
        if (typeof getFile !== "function") return undefined;
        file = await getFile.call(api, trimmedOwner, repo, OWNER_SETTINGS_PATH, ownerRef);
      } catch (err) {
        if (isNotFoundError(err)) continue;
        log?.(`owner settings unreadable for ${trimmedOwner}/${repo}@${ownerRef}: ${errorMessage(err)}`);
        throw markOwnerFileUnreadable(err);
      }
      if (file.found !== true || typeof file.content !== "string") continue;
      const parsed = parseOwnerSettingsText(file.content);
      if (!parsed.ok) {
        log?.(`owner settings invalid for ${trimmedOwner}/${repo}@${ownerRef}: ${parsed.error}`);
        return undefined;
      }
      const trusted = (parsed.settings as { trustedSenders?: unknown }).trustedSenders;
      if (trusted === undefined) return undefined;
      if (!Array.isArray(trusted)) return undefined;
      return [...(trusted as string[])];
    }
    return undefined;
  } catch (err) {
    if (isOwnerFileUnreadableError(err)) throw err;
    log?.(`owner settings unreadable for ${owner}: ${errorMessage(err)}`);
    return undefined;
  }
}

/**
 * Effective trusted senders with the owner default. The repository file's
 * `trusted_senders` wins when it sets one (replacing the owner list,
 * wider or narrower, as in Renovate); otherwise the owner list applies;
 * otherwise none. The non-blank deployment list caps the file list
 * (case-insensitive intersection) and is the list when neither file sets
 * one. A computed empty intersection admits nobody and never falls back
 * to the write-access lookup.
 */
export function effectiveTrustedSenderLoginsWithOwner(
  deployerLogins: readonly string[] | undefined | null,
  repoSettings: RepoSettingsLoad,
  ownerTrusted: readonly string[] | undefined | null,
  log?: (message: string) => void
): readonly string[] | undefined {
  // Delegate to the base-plus-additions-plus-cap resolver: the repository
  // list replaces the owner list, additions append to that base, and the
  // deployment list caps the combination. Invalid/missing/unreadable
  // repository files discard their entries so the valid owner list applies.
  return effectiveTrustedSenderLogins(deployerLogins, repoSettings, { ownerLogins: ownerTrusted, log });
}

/**
 * Resolve the effective trusted-sender list with the owner default without
 * re-reading the repository file when its load is already known. When the
 * repository load already sets a list the owner file is not read (the
 * repository replaces the owner). Otherwise the owner file is read once.
 * Repository invalid/unreadable discards its entries: the valid owner list
 * applies when there is one, then the non-blank env cap. Never throws.
 */
export async function resolveEffectiveTrustedSenderLogins(
  api: OwnerTrustFileApi | undefined,
  owner: string,
  repo: string,
  deployerLogins: readonly string[] | undefined | null,
  repoSettings: RepoSettingsLoad,
  log?: (message: string) => void
): Promise<readonly string[] | undefined> {
  // An invalid result that names the owner file denies (`[]`, no eligible senders)
  // so one owner typo or owner/repo collision never widens access. A repository
  // error with a valid owner default also names the owner file (so `mode` fails
  // closed) but keeps the trust fallback to the owner list here.
  if (
    repoSettings.state === "invalid" &&
    repoSettings.error.includes("owner file") &&
    !repoSettings.error.includes("default not applied")
  )
    return [];
  if (repoSettings.state === "valid" && repoSettings.trustedSenders !== undefined) {
    return effectiveTrustedSenderLogins(deployerLogins, repoSettings, { log });
  }
  // The repository sets no list (missing, invalid, unreadable, or valid
  // without the key): the owner default applies when there is one.
  const repoLower = repo.trim().toLowerCase();
  if (repoLower === "jumi-config" || repoLower === ".jumi") {
    // The config repository's own file is both lists: avoid a second read.
    return effectiveTrustedSenderLogins(deployerLogins, repoSettings, { log });
  }
  try {
    const ownerTrusted = await loadOwnerTrustedSenders(api, owner, log);
    return effectiveTrustedSenderLoginsWithOwner(deployerLogins, repoSettings, ownerTrusted, log);
  } catch (err) {
    if (isOwnerFileUnreadableError(err)) return [];
    throw err;
  }
}

/**
 * Load the default-branch settings file and intersect its `trusted_senders`
 * with the deployer list. Missing, invalid, or unreadable files fall back to
 * the deployer list so one repository's file never widens access. Never
 * throws.
 */
export async function loadEffectiveTrustedSenderLogins(
  api: OwnerTrustFileApi,
  owner: string,
  repo: string,
  defaultBranch: string,
  deployerLogins: readonly string[] | undefined | null,
  log?: (message: string) => void
): Promise<readonly string[] | undefined> {
  if (!defaultBranch.trim()) {
    try {
      const ownerTrusted = await loadOwnerTrustedSenders(api, owner, log);
      return effectiveTrustedSenderLoginsWithOwner(deployerLogins, { state: "missing" }, ownerTrusted, log);
    } catch (err) {
      if (isOwnerFileUnreadableError(err)) return [];
      throw err;
    }
  }
  let settings: RepoSettingsLoad;
  try {
    settings = await loadRepoSettings(api, owner, repo, defaultBranch);
  } catch (err) {
    log?.(`trusted sender settings unreadable for ${owner}/${repo}@${defaultBranch}: ${errorMessage(err)}`);
    // Owner-file lookup error (forge error resolving/reading `<owner>/jumi-config`,
    // not a 404) denies (`[]`, no eligible senders) so a 500/429 never widens
    // access by dropping owner narrowing. Other unreadable files fall back to
    // the deployer plus owner lists.
    if (isOwnerFileUnreadableError(err)) return [];
    try {
      const ownerTrusted = await loadOwnerTrustedSenders(api, owner, log);
      return effectiveTrustedSenderLoginsWithOwner(deployerLogins, { state: "missing" }, ownerTrusted);
    } catch (ownerErr) {
      if (isOwnerFileUnreadableError(ownerErr)) return [];
      throw ownerErr;
    }
  }
  if (settings.state === "invalid") {
    log?.(`trusted sender settings invalid for ${owner}/${repo}@${defaultBranch}: ${settings.error}`);
    // An invalid result that names the owner file (merged owner/repo collision
    // or owner error with no repository file) denies instead of falling back.
    // A repository error with a valid owner default also names the owner file
    // (so `mode` fails closed) but keeps the trust fallback to the owner list.
    if (settings.error.includes("owner file") && !settings.error.includes("default not applied")) return [];
    try {
      const ownerTrusted = await loadOwnerTrustedSenders(api, owner, log);
      return effectiveTrustedSenderLoginsWithOwner(deployerLogins, { state: "missing" }, ownerTrusted, log);
    } catch (err) {
      if (isOwnerFileUnreadableError(err)) return [];
      throw err;
    }
  }
  if (settings.state === "valid" && settings.trustedSenders !== undefined) {
    return effectiveTrustedSenderLogins(deployerLogins, settings, { log });
  }
  try {
    const ownerTrusted = await loadOwnerTrustedSenders(api, owner, log);
    return effectiveTrustedSenderLoginsWithOwner(deployerLogins, settings, ownerTrusted, log);
  } catch (err) {
    if (isOwnerFileUnreadableError(err)) return [];
    throw err;
  }
}
