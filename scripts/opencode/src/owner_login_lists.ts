import { isNotFoundError } from "./forge_errors.ts";
import { OWNER_SETTINGS_REPOS, type OwnerSnapshot } from "./owner_settings.ts";
import { loadRepoSettings, type RepoSettingsFileApi, type RepoSettingsLoad } from "./repo_settings.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Owner-level login baselines for the additive lists (`blocking_question_authors`,
 * `followup_ignore_logins`).
 *
 * For a repository `<owner>/<repo>`, the owner file is `.jumi.yml` on the default
 * branch of `<owner>/.jumi` (`<owner>/jumi-config` is accepted as an alias;
 * `.jumi` wins when both exist) (the settings repository's own default branch, never
 * the target repository's branch, a pull request head, a fork, or a worktree). Same
 * format, parser, and key names as the repository file. The owner file is optional
 * and silent: a missing repository or file, an invalid file, an unreadable file, or
 * a file without the key all mean "no owner list" (`undefined`). Never throws.
 *
 * The owner list unions with the deployer and repository lists (no list can remove a
 * login another listed); an explicitly empty owner list adds nothing. Callers pass
 * the loaded lists into the existing pure `effective*` helpers in `repo_settings.ts`
 * (kept parameter-only so that module stays import-cycle free).
 */

/** Owner-file baseline lists unioned with the deployer and repository lists. */
export interface OwnerLoginLists {
  blockingQuestionAuthors?: readonly string[] | undefined;
  followupIgnoreLogins?: readonly string[] | undefined;
}

/** Copies of the additive lists on a valid load. Empty lists stay empty (add nothing). */
function listsFromLoad(load: RepoSettingsLoad): OwnerLoginLists {
  if (load.state !== "valid") return {};
  const out: OwnerLoginLists = {};
  if (load.blockingQuestionAuthors !== undefined) {
    out.blockingQuestionAuthors = [...load.blockingQuestionAuthors];
  }
  if (load.followupIgnoreLogins !== undefined) {
    out.followupIgnoreLogins = [...load.followupIgnoreLogins];
  }
  return out;
}

/**
 * Load the owner-file baseline lists for `<owner>/<repo>`. Missing, invalid, or
 * unreadable owner files (or no file-read capability, or an empty owner login) mean
 * "no owner list" (`{}`): the deployment and repository lists still apply. Invalid
 * and unreadable files are logged; a missing file is silent. Never throws.
 */
export async function loadOwnerLoginLists(
  api: RepoSettingsFileApi | undefined | null,
  owner: string,
  log?: (message: string) => void
): Promise<OwnerLoginLists> {
  try {
    if (!api || typeof api.getRepoFile !== "function") return {};
    const trimmedOwner = owner.trim();
    if (!trimmedOwner) return {};
    let ownerRef = "";
    let ownerRepo = "";
    try {
      const getRepo = api.getRepo;
      if (typeof getRepo !== "function") return {};
      for (const candidate of OWNER_SETTINGS_REPOS) {
        try {
          const info = await getRepo.call(api, trimmedOwner, candidate);
          const branch = info?.default_branch?.trim() ? info.default_branch.trim() : "";
          if (branch) {
            ownerRef = branch;
            ownerRepo = candidate;
            break;
          }
          // Repo exists but names no branch: missing, stop without the alias.
          return {};
        } catch (err) {
          if (!isNotFoundError(err)) {
            log?.(`owner settings unreadable for ${trimmedOwner}/${candidate}: ${errorMessage(err)}`);
            return {};
          }
          // Try the next candidate.
        }
      }
    } catch (err) {
      log?.(`owner settings unreadable for ${owner}/${OWNER_SETTINGS_REPOS[0]}: ${errorMessage(err)}`);
      return {};
    }
    if (!ownerRef || !ownerRepo) return {};
    let load: RepoSettingsLoad;
    try {
      load = await loadRepoSettings(api, trimmedOwner, ownerRepo, ownerRef);
    } catch (err) {
      if (!isNotFoundError(err)) {
        log?.(`owner settings unreadable for ${trimmedOwner}/${ownerRepo}@${ownerRef}: ${errorMessage(err)}`);
      }
      return {};
    }
    if (load.state === "invalid") {
      log?.(`owner settings invalid for ${trimmedOwner}/${ownerRepo}@${ownerRef}: ${load.error}`);
      return {};
    }
    if (load.state !== "valid") return {};
    return listsFromLoad(load);
  } catch (err) {
    log?.(`owner settings unreadable for ${owner}/${OWNER_SETTINGS_REPOS[0]}: ${errorMessage(err)}`);
    return {};
  }
}

/**
 * Baseline lists derived from an already-resolved owner snapshot (no I/O).
 * Valid snapshots contribute their additive lists (empty stays empty);
 * missing, invalid, and unreadable snapshots contribute nothing (`{}`).
 * Lets callers that already resolved the snapshot for diagnostics reuse it
 * for the union without a second owner read.
 *
 * Owner baseline for one resolve: explicit caller lists win, otherwise the
 * settings-repository shortcut applies when the job is in `<owner>/.jumi`
 * or `<owner>/jumi-config` itself,
 * otherwise `<owner>/.jumi` is read (`<owner>/jumi-config` is the alias fallback;
 * missing/invalid/unreadable means
 * no owner list). Never throws.
 */
export function ownerLoginListsFromSnapshot(snapshot: OwnerSnapshot | undefined | null): OwnerLoginLists {
  if (!snapshot || snapshot.state !== "valid") return {};
  const out: OwnerLoginLists = {};
  const blocking = (snapshot as { blockingQuestionAuthors?: unknown }).blockingQuestionAuthors;
  if (Array.isArray(blocking)) {
    const cleaned = blocking.filter((e): e is string => typeof e === "string");
    out.blockingQuestionAuthors = [...cleaned];
  }
  const ignore = (snapshot as { followupIgnoreLogins?: unknown }).followupIgnoreLogins;
  if (Array.isArray(ignore)) {
    const cleaned = ignore.filter((e): e is string => typeof e === "string");
    out.followupIgnoreLogins = [...cleaned];
  }
  return out;
}

export async function resolvePolicyOwner(
  api: RepoSettingsFileApi | undefined | null,
  owner: string,
  repo: string,
  explicit: OwnerLoginLists | undefined,
  load: RepoSettingsLoad
): Promise<OwnerLoginLists | undefined> {
  if (explicit !== undefined) return explicit;
  const needle = repo.trim().toLowerCase();
  if ((OWNER_SETTINGS_REPOS as readonly string[]).some((candidate) => candidate.toLowerCase() === needle)) {
    // The job is in the owner settings repository itself: the already-read repository
    // file is the owner file, so its lists serve both roles without a second read.
    const self = listsFromLoad(load);
    if (self.blockingQuestionAuthors === undefined && self.followupIgnoreLogins === undefined) return undefined;
    return self;
  }
  const lists = await loadOwnerLoginLists(api, owner);
  if (lists.blockingQuestionAuthors === undefined && lists.followupIgnoreLogins === undefined) return undefined;
  return lists;
}
