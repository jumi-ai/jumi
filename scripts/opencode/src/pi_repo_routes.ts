/**
 * Effective repository `allowed_runners` narrowing for Pi routes (jumi#1383).
 *
 * The deployment-owned Pi allowlist (`JUMI_PI_ALLOWED_ROUTES`) is the ceiling.
 * A repository `.jumi.yml` `allowed_runners` list narrows it (intersection,
 * deployment order kept) for every Pi attempt, including no-CI reviews,
 * retries and hops. Only the merged default-branch settings are policy: a PR
 * head never authorizes its own runner, and legacy runner names outside the
 * deployment allowlist grant no Pi route. Missing settings keep ordinary
 * behavior (the full deployment allowlist); unreadable repository settings
 * fail open with a log; an owner-file lookup error rethrows like legacy
 * `applyRepoChain`; invalid settings and an allow-list matching no eligible
 * route fail closed through `publish` before any model starts.
 */

import { narrowPiRoutesWithRepo } from "./pi_profiles.ts";
import {
  applyRepoChain,
  failOpenLoadFromSnapshot,
  loadSettingsSnapshot,
  type RepoSettingsFileApi,
  type RepoSettingsLoad,
} from "./repo_settings.ts";
import {
  GITEA_STATUS_DESCRIPTION_MAX_BYTES,
  omitOpenCodeStderr,
  truncateStatusDescription,
} from "./status_description.ts";
import { errorMessage } from "./util/error.ts";

/** Forge-limited description for a repository-route failure status. */
export function piRouteStatusDescription(reason: string): string {
  return truncateStatusDescription(omitOpenCodeStderr(reason), {
    maxBytes: GITEA_STATUS_DESCRIPTION_MAX_BYTES,
  });
}

export interface ResolvePiRepoRoutesInput {
  api: RepoSettingsFileApi | undefined;
  owner: string;
  repo: string;
  /** Known default branch; resolved via `getRepo` when absent. */
  defaultBranch?: string | undefined;
  /** Deployment-owned Pi profile allowlist (its order is kept). */
  deploymentAllowlist: readonly string[];
  /** Explicit caller ceiling; `undefined` keeps the deployment allowlist. */
  repoAllowed?: readonly string[] | undefined;
  diagBase?: Record<string, string | null | undefined>;
  log?: ((message: string) => void) | undefined;
  /** Fail-closed notice (review failure status, worker note) before any model starts. */
  publish: (reason: string) => Promise<void>;
}

export type PiRepoRoutesResolution =
  | {
      failedClosed: false;
      /** Effective route names in deployment order (empty only with no restriction). */
      names: string[];
      /** Effective repository ceiling for handoff/hop checks; `undefined` when unrestricted. */
      repoAllowed: readonly string[] | undefined;
      /** Effective default-branch settings load (callers may reuse it). */
      load: RepoSettingsLoad;
    }
  | { failedClosed: true; reason: string };

/**
 * Resolve the effective Pi route allow-list for one job from the merged
 * default-branch settings. Never widens the deployment allowlist or an
 * explicit caller ceiling. Unknown or legacy-only names narrow to nothing.
 */
export async function resolvePiRepoRoutes(input: ResolvePiRepoRoutesInput): Promise<PiRepoRoutesResolution> {
  const baseNames = narrowPiRoutesWithRepo(input.deploymentAllowlist, input.repoAllowed);
  let ref = (input.defaultBranch ?? "").trim();
  const hasFileApi = typeof input.api?.getRepoFile === "function";
  if (hasFileApi && !ref) {
    const getRepo = input.api?.getRepo;
    if (typeof getRepo === "function") {
      try {
        const info = await getRepo.call(input.api, input.owner, input.repo);
        ref = (info?.default_branch ?? "").trim();
      } catch (err) {
        input.log?.(`pi route settings repo unreadable for ${input.owner}/${input.repo}: ${errorMessage(err)}`);
      }
    }
  }
  const snapshot = await loadSettingsSnapshot(input.api, input.owner, input.repo, ref || undefined);
  // Unconditional, even on an empty base list: with the preloaded snapshot
  // `applyRepoChain` still resolves it against the empty chain, so an
  // invalid file or a set `allowed_runners` list publishes its denial,
  // an owner-file error rethrows, and other unreadable reads fail open.
  const applied = await applyRepoChain({
    api: input.api as RepoSettingsFileApi,
    owner: input.owner,
    repo: input.repo,
    defaultBranch: ref,
    chain: baseNames.map((name) => ({ name })),
    ...(input.log ? { log: input.log } : {}),
    ...(input.diagBase ? { diagBase: input.diagBase } : {}),
    unreadableContext: `${input.owner}/${input.repo}@${ref || "(unknown branch)"}`,
    preloaded: snapshot,
    publish: input.publish,
  });
  if (applied.failedClosed) return { failedClosed: true, reason: applied.reason };
  const names = (applied.chain ?? []).map((entry) => entry.name);
  return {
    failedClosed: false,
    names,
    repoAllowed: applied.narrowed ? names : input.repoAllowed,
    load: failOpenLoadFromSnapshot(snapshot),
  };
}
