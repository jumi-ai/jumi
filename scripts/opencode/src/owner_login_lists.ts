import { isNotFoundError } from "./forge_errors.ts";
import { OWNER_SETTINGS_REPOS, type OwnerSnapshot } from "./owner_settings.ts";
import {
  isOwnerFileUnreadableError,
  loadRepoSettings,
  type RepoSettingsFileApi,
  type RepoSettingsLoad,
} from "./repo_settings.ts";
import { errorMessage } from "./util/error.ts";

/** Marker matching `repo_settings_owner.ts`: tags a forge throw from the owner-file read. */
const OWNER_UNREADABLE_MARKER = "__jumiOwnerUnreadable";

function markOwnerUnreadable<T>(err: T): T {
  try {
    (err as unknown as Record<string, unknown>)[OWNER_UNREADABLE_MARKER] = true;
  } catch {
    // Non-extensible error objects keep identity; callers fall back to `isOwnerFileUnreadableError`.
  }
  return err;
}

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
 * Load the owner-file baseline lists for `<owner>/<repo>`. Missing, invalid,
 * or unreadable-for-content owner files (or no file-read capability, or an empty owner login) mean
 * "no owner list" (`{}`): the deployment and repository lists still apply. Invalid
 * files are logged; a missing file is silent. A forge error while resolving
 * `<owner>/.jumi` (`<owner>/jumi-config` alias) or reading its file (not a 404) throws a marked
 * owner-unreadable error so callers fail closed instead of silently dropping
 * owner entries (lookup-error vs missing are not conflated). Never returns a
 * fallback list on a lookup error. With `rethrowRateLimit`, a recognized
 * GitHub rate limit on the settings file also throws (marked, metadata
 * intact) instead of the in-load owner fallback, for callers that defer on it.
 */
export async function loadOwnerLoginLists(
  api: RepoSettingsFileApi | undefined | null,
  owner: string,
  log?: (message: string) => void,
  opts?: { rethrowRateLimit?: boolean }
): Promise<OwnerLoginLists> {
  try {
    if (!api || typeof api.getRepoFile !== "function") return {};
    const trimmedOwner = owner.trim();
    if (!trimmedOwner) return {};
    const getRepo = api.getRepo;
    if (typeof getRepo !== "function") return {};
    // Try each settings repository in preference order (`.jumi` wins). A clean
    // file miss on the winner falls through to the alias so single-repo
    // forges with only `jumi-config` still resolve. A forge error (not a 404)
    // throws a marked owner-unreadable error so callers fail closed.
    for (const candidate of OWNER_SETTINGS_REPOS) {
      let ownerRef = "";
      try {
        const info = await getRepo.call(api, trimmedOwner, candidate);
        ownerRef = info?.default_branch?.trim() ? info.default_branch.trim() : "";
      } catch (err) {
        if (isNotFoundError(err)) continue;
        log?.(`owner settings unreadable for ${trimmedOwner}/${candidate}: ${errorMessage(err)}`);
        throw markOwnerUnreadable(err);
      }
      if (!ownerRef) {
        // Repo exists but names no branch: unreadable, fail closed like a
        // forge error (matches `loadOwnerState`/`loadOwnerSettings`).
        const msg = `default branch for ${trimmedOwner}/${candidate} cannot be resolved`;
        log?.(`owner settings unreadable for ${trimmedOwner}/${candidate}: ${msg}`);
        throw markOwnerUnreadable(new Error(msg));
      }
      let load: RepoSettingsLoad;
      try {
        // With `rethrowRateLimit` a recognized GitHub limit on the settings
        // file (Contents) throws here instead of falling through to the
        // `jumi-config` owner read inside `loadRepoSettings`, so a leased
        // worker can defer on it; the repo-detail limit above already
        // throws. Default callers keep the existing fallback.
        load = await loadRepoSettings(
          api,
          trimmedOwner,
          candidate,
          ownerRef,
          opts?.rethrowRateLimit === true ? { rethrowRateLimit: true } : undefined
        );
      } catch (err) {
        if (isNotFoundError(err)) continue;
        if (isOwnerFileUnreadableError(err)) throw err;
        log?.(`owner settings unreadable for ${trimmedOwner}/${candidate}@${ownerRef}: ${errorMessage(err)}`);
        throw markOwnerUnreadable(err);
      }
      if (load.state === "invalid") {
        log?.(`owner settings invalid for ${trimmedOwner}/${candidate}@${ownerRef}: ${load.error}`);
        return {};
      }
      if (load.state !== "valid") continue;
      return listsFromLoad(load);
    }
    return {};
  } catch (err) {
    if (isOwnerFileUnreadableError(err)) throw err;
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
