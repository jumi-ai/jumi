import { isNotFoundError } from "./forge_errors.ts";
import {
  effectiveTrustedSenderLogins,
  loadRepoSettings,
  type RepoSettingsFileApi,
  type RepoSettingsLoad,
} from "./repo_settings.ts";
import { errorMessage } from "./util/error.ts";

/** Owner settings repository: `<owner>/jumi-config` holds the owner-level `.jumi.yml`. */
const OWNER_CONFIG_REPO = "jumi-config";

type OwnerSettingsFileApi = RepoSettingsFileApi;

/**
 * Load the owner-level `trusted_senders` list from
 * `<owner>/jumi-config` (`.jumi.yml` at the root of that repository's
 * default branch). A missing repository or file, an invalid file, an
 * unreadable file, or a file without the key all mean "no owner list"
 * (`undefined`): the owner file is optional and silent. Never throws.
 * An explicitly empty `trusted_senders: []` in either file is invalid,
 * so it also yields no owner list here.
 */
export async function loadOwnerTrustedSenders(
  api: OwnerSettingsFileApi | undefined,
  owner: string,
  log?: (message: string) => void
): Promise<readonly string[] | undefined> {
  try {
    if (!api || typeof api.getRepoFile !== "function") return undefined;
    const trimmedOwner = owner.trim();
    if (!trimmedOwner) return undefined;
    let ownerRef = "";
    try {
      const getRepo = api.getRepo;
      if (typeof getRepo !== "function") return undefined;
      const info = await getRepo.call(api, trimmedOwner, OWNER_CONFIG_REPO);
      ownerRef = info?.default_branch?.trim() ? info.default_branch.trim() : "";
    } catch (err) {
      if (!isNotFoundError(err))
        log?.(`owner settings unreadable for ${trimmedOwner}/${OWNER_CONFIG_REPO}: ${errorMessage(err)}`);
      return undefined;
    }
    if (!ownerRef) return undefined;
    let load: RepoSettingsLoad;
    try {
      load = await loadRepoSettings(api, trimmedOwner, OWNER_CONFIG_REPO, ownerRef);
    } catch (err) {
      if (!isNotFoundError(err))
        log?.(`owner settings unreadable for ${trimmedOwner}/${OWNER_CONFIG_REPO}@${ownerRef}: ${errorMessage(err)}`);
      return undefined;
    }
    if (load.state !== "valid") {
      if (load.state === "invalid")
        log?.(`owner settings invalid for ${trimmedOwner}/${OWNER_CONFIG_REPO}@${ownerRef}: ${load.error}`);
      return undefined;
    }
    if (load.trustedSenders === undefined) return undefined;
    return [...load.trustedSenders];
  } catch (err) {
    log?.(`owner settings unreadable for ${owner}/${OWNER_CONFIG_REPO}: ${errorMessage(err)}`);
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
  ownerTrusted: readonly string[] | undefined | null
): readonly string[] | undefined {
  if (repoSettings.state === "valid" && repoSettings.trustedSenders !== undefined) {
    return effectiveTrustedSenderLogins(deployerLogins, repoSettings);
  }
  const ownerList = [...(ownerTrusted ?? [])].filter((entry) => entry.trim() !== "");
  if (ownerList.length === 0) {
    return effectiveTrustedSenderLogins(deployerLogins, repoSettings);
  }
  const deployer = [...(deployerLogins ?? [])].filter((entry) => entry.trim() !== "");
  const hasDeployer = deployer.length > 0;
  if (!hasDeployer) return [...ownerList];
  const deployerKeys = new Set(deployer.map((entry) => entry.trim().toLowerCase()));
  return ownerList.filter((entry) => deployerKeys.has(entry.trim().toLowerCase()));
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
  api: OwnerSettingsFileApi | undefined,
  owner: string,
  repo: string,
  deployerLogins: readonly string[] | undefined | null,
  repoSettings: RepoSettingsLoad,
  log?: (message: string) => void
): Promise<readonly string[] | undefined> {
  if (repoSettings.state === "valid" && repoSettings.trustedSenders !== undefined) {
    return effectiveTrustedSenderLogins(deployerLogins, repoSettings);
  }
  // The repository sets no list (missing, invalid, unreadable, or valid
  // without the key): the owner default applies when there is one.
  if (repo.trim() === OWNER_CONFIG_REPO) {
    // The config repository's own file is both lists: avoid a second read.
    return effectiveTrustedSenderLogins(deployerLogins, repoSettings);
  }
  const ownerTrusted = await loadOwnerTrustedSenders(api, owner, log);
  return effectiveTrustedSenderLoginsWithOwner(deployerLogins, repoSettings, ownerTrusted);
}

/**
 * Load the default-branch settings file and intersect its `trusted_senders`
 * with the deployer list. Missing, invalid, or unreadable files fall back to
 * the deployer list so one repository's file never widens access. Never
 * throws.
 */
export async function loadEffectiveTrustedSenderLogins(
  api: RepoSettingsFileApi,
  owner: string,
  repo: string,
  defaultBranch: string,
  deployerLogins: readonly string[] | undefined | null,
  log?: (message: string) => void
): Promise<readonly string[] | undefined> {
  if (!defaultBranch.trim()) {
    const ownerTrusted = await loadOwnerTrustedSenders(api, owner, log);
    return effectiveTrustedSenderLoginsWithOwner(deployerLogins, { state: "missing" }, ownerTrusted);
  }
  let settings: RepoSettingsLoad;
  try {
    settings = await loadRepoSettings(api, owner, repo, defaultBranch);
  } catch (err) {
    log?.(`trusted sender settings unreadable for ${owner}/${repo}@${defaultBranch}: ${errorMessage(err)}`);
    const ownerTrusted = await loadOwnerTrustedSenders(api, owner, log);
    return effectiveTrustedSenderLoginsWithOwner(deployerLogins, { state: "missing" }, ownerTrusted);
  }
  if (settings.state === "invalid") {
    log?.(`trusted sender settings invalid for ${owner}/${repo}@${defaultBranch}: ${settings.error}`);
    const ownerTrusted = await loadOwnerTrustedSenders(api, owner, log);
    return effectiveTrustedSenderLoginsWithOwner(deployerLogins, { state: "missing" }, ownerTrusted);
  }
  if (settings.state === "valid" && settings.trustedSenders !== undefined) {
    return effectiveTrustedSenderLogins(deployerLogins, settings);
  }
  const ownerTrusted = await loadOwnerTrustedSenders(api, owner, log);
  return effectiveTrustedSenderLoginsWithOwner(deployerLogins, settings, ownerTrusted);
}
