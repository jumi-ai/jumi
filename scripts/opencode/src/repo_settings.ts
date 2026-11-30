/**
 * Repository settings file: `.jumi.yml` at the root of the repository's
 * default branch. The parent parses and applies it; no setting is handed to
 * a model, and nothing an agent writes during a job changes the settings
 * that job runs under.
 *
 * Strict: a file that does not parse, an unknown key, or a value of the
 * wrong type makes the whole file invalid. Invalid is its own state and is
 * never treated as "no file". A missing file is normal and silent.
 *
 * Adding a key: add one file under `repo_settings_keys/` (named after the
 * YAML key), import it in `repo_settings_registry.ts`, and list it in `REPO_SETTINGS_REGISTRY` at the
 * alphabetical position. Keep the registry sorted: parallel additions then
 * land in different hunks instead of conflicting at the same spot. Document
 * the key in `docs/repo-settings.md` (see "Adding a setting" there) and cover
 * it with a per-key test under `test/repo_settings_keys/`.
 */

import { logDiagnostic } from "./diagnostics.ts";
import { isPiHarnessMode } from "./harness_mode.ts";
import {
  isOwnerFileUnreadableError,
  loadRepoSettings,
  markOwnerFileUnreadable,
  ownerUnreadableError,
  type RepoSettingsFileApi,
} from "./repo_settings_owner.ts";
import { REPO_SETTINGS_PATH, type RepoSettingsLoad } from "./repo_settings_registry.ts";
import {
  type CiGateWait,
  DEFAULT_BRANCH_PREFIX,
  DEFAULT_CLOSING_KEYWORD,
  DEFAULT_COMMIT_MESSAGE_TEMPLATE,
  DEFAULT_IGNORE_CONFLICTS_LABEL,
  DEFAULT_PICKUP_LABEL,
  DEFAULT_PR_TITLE_TEMPLATE,
  REPO_SETUP_KINDS,
  type RepoClosingKeyword,
  type RepoMode,
  type RepoSetup,
  type RepoSetupKind,
  TIMEOUT_KEYS,
} from "./repo_settings_shared.ts";
import { effectiveTrustedSenderLogins } from "./repo_settings_trust.ts";
import { globToRegExp } from "./review_md.ts";
import { errorMessage } from "./util/error.ts";

export {
  isOwnerFileUnreadableError,
  isRepoUnreadableMergedLoad,
  loadRepoSettings,
  markOwnerFileUnreadable,
  ownerUnreadableError,
  parseAndMergeOwnerRepoTexts,
  type RepoSettingsFileApi,
} from "./repo_settings_owner.ts";
export {
  KNOWN_KEYS,
  parseRepoSettingsText,
  REPO_SETTINGS_PATH,
  REPO_SETTINGS_REGISTRY,
  type RepoSettingsLoad,
} from "./repo_settings_registry.ts";

/** Default per-repository setup timeout: 10 minutes. */
const DEFAULT_SETUP_TIMEOUT_MINUTES = 10;

/** Default setup timeout in milliseconds. */
export const DEFAULT_SETUP_TIMEOUT_MS = DEFAULT_SETUP_TIMEOUT_MINUTES * 60 * 1000;

/**
 * Re-exported key-definition surface: the registry entries live in
 * `repo_settings_keys/`, but external importers keep importing them here.
 */
export {
  type CiGateWait,
  type ConflictRegenerateEntry,
  DEFAULT_AUTOMERGE_LABEL,
  DEFAULT_COMMIT_MESSAGE_TEMPLATE,
  DEFAULT_NO_AUTOMERGE_LABEL,
  DEFAULT_PR_TITLE_TEMPLATE,
  REVIEW_BUDGET_KEYS,
  type RepoMode,
  type RepoSetup,
  TIMEOUT_KEYS,
} from "./repo_settings_shared.ts";

export const REPO_MODE_DISABLED_NOTE =
  "Jumi worker jobs are turned off in this repository's settings (`.jumi.yml` `mode: review-only`). Reviews still run; assigning or labelling will not start work.";

export const REPO_MODE_OFF_REASON = "repository mode is off";
export const REPO_MODE_REVIEW_ONLY_REASON = "repository mode is review-only";

type RepoTimeoutKey = (typeof TIMEOUT_KEYS)[number];

/** Default CI gate wait mode: `required` waits only for required checks. */
export const DEFAULT_CI_GATE_WAIT: CiGateWait = "required";

const TIMEOUT_LEASE_BUFFER_MS = 10 * 60 * 1000;

/** Render a validated title/commit template for one forge issue. */
export function renderIssueTemplate(template: string, title: string, issueNumber: number): string {
  return template.replaceAll("{title}", title).replaceAll("{issue}", String(issueNumber));
}

/**
 * Single default-branch `.jumi.yml` read held as a tri-state so every
 * follow-up consumer derives from the same load without re-reading.
 * `loaded` wraps the `RepoSettingsLoad` (valid/invalid/missing), `threw` is
 * a read that failed for another reason, `no-branch` is an empty ref or a
 * file-API-less caller (no read attempted).
 */
export type SettingsSnapshot =
  | { state: "loaded"; load: RepoSettingsLoad }
  | { state: "threw"; error: unknown }
  | { state: "no-branch" };

/** Load the default-branch file once into a `SettingsSnapshot`. Never throws. */
export async function loadSettingsSnapshot(
  api: RepoSettingsFileApi | undefined,
  owner: string,
  repo: string,
  defaultBranch: string | undefined | null
): Promise<SettingsSnapshot> {
  const ref = (defaultBranch ?? "").trim();
  if (!ref) return { state: "no-branch" };
  if (!api || typeof api.getRepoFile !== "function") return { state: "no-branch" };
  try {
    const load = await loadRepoSettings(api, owner, repo, ref);
    return { state: "loaded", load };
  } catch (error) {
    return { state: "threw", error };
  }
}

/**
 * Fail-open load for `effective*` derivation: threw/no-branch behave as missing,
 * except an owner-file lookup error (forge error resolving/reading
 * `<owner>/jumi-config`, not a 404), which denies instead (an owner-named
 * invalid load: `mode` reads as `off`, `trusted_senders` admits nobody) so a
 * 500/429 never widens access by dropping owner narrowing.
 */
export function failOpenLoadFromSnapshot(snapshot: SettingsSnapshot): RepoSettingsLoad {
  if (snapshot.state === "loaded") return snapshot.load;
  if (snapshot.state === "threw" && isOwnerFileUnreadableError(snapshot.error)) {
    const message = errorMessage(snapshot.error);
    return {
      state: "invalid",
      error: message.includes("owner file") ? message : `owner file ".jumi.yml" unreadable: ${message}`,
    };
  }
  return { state: "missing" };
}

/** Ledger kind to repository timeout key: `follow-up` reads `followup`. */
function timeoutKeyForKind(kind: string): RepoTimeoutKey | undefined {
  if (kind === "follow-up") return "followup";
  if ((TIMEOUT_KEYS as readonly string[]).includes(kind)) return kind as RepoTimeoutKey;
  return undefined;
}

/**
 * Effective run timeout for one kind. Missing settings, a missing key, or an
 * invalid file runs with the deployment default (`baseMs`). A value above
 * the deployer maximum (`maxMs`) is applied as the maximum. Unset, the
 * maximum is the deployment timeout itself, so a repository can only shorten.
 */
export function effectiveTimeoutMsForKind(load: RepoSettingsLoad, kind: string, baseMs: number, maxMs: number): number {
  if (load.state !== "valid") return baseMs;
  const key = timeoutKeyForKind(kind);
  if (!key) return baseMs;
  const minutes = load.timeouts[key];
  if (minutes === undefined) return baseMs;
  const wanted = minutes * 60 * 1000;
  const cap = maxMs > 0 ? maxMs : baseMs;
  return Math.min(wanted, cap);
}

/**
 * Queue lease that covers the effective timeout. The buffer is the
 * deployment's 10-minute reclaim margin: the effective lease never drops
 * below the configured `LEASE_MS`, and grows past it when a longer repository
 * timeout needs it, so a job allowed to run longer is not reclaimed halfway.
 */
export function effectiveLeaseMs(configLeaseMs: number, effectiveTimeoutMs: number): number {
  return Math.max(configLeaseMs, effectiveTimeoutMs + TIMEOUT_LEASE_BUFFER_MS);
}

/** Setup key for a ledger kind: `follow-up` reads `followup`, like `timeouts`. */
function setupKeyForKind(kind: string): RepoSetupKind | undefined {
  const normalized = kind === "follow-up" ? "followup" : kind;
  if ((REPO_SETUP_KINDS as readonly string[]).includes(normalized)) return normalized as RepoSetupKind;
  return undefined;
}

/**
 * Repository setup for one job kind. Missing, invalid, or absent `setup`
 * means no setup. A present `setup` whose `kinds` does not include the kind
 * also means no setup. `kinds` can only narrow: there is no way to run setup
 * on a kind that is not one of the four.
 */
export function setupForKind(load: RepoSettingsLoad, kind: string): RepoSetup | undefined {
  if (load.state !== "valid" || !load.setup) return undefined;
  const key = setupKeyForKind(kind);
  if (!key) return undefined;
  if (!load.setup.kinds.includes(key)) return undefined;
  return load.setup;
}

/** Whether this job kind runs the repository setup. */
function setupAppliesToKind(load: RepoSettingsLoad, kind: string): boolean {
  return setupForKind(load, kind) !== undefined;
}

/**
 * Effective setup timeout for one setup. Missing setup runs nothing; the
 * caller checks `setupForKind` first. A value above the deployer maximum
 * (`SETUP_TIMEOUT_MAX_MS`, unset defaults to the 10-minute default) applies
 * as the maximum, so out of the box a repository can only shorten. The job's
 * own timeout and queue lease are not extended: setup time counts inside them.
 */
export function effectiveSetupTimeoutMs(setup: RepoSetup | undefined, maxMs: number): number {
  const wanted = (setup?.timeout ?? DEFAULT_SETUP_TIMEOUT_MINUTES) * 60 * 1000;
  const cap = maxMs > 0 ? maxMs : DEFAULT_SETUP_TIMEOUT_MS;
  return Math.min(wanted, cap);
}

/**
 * Deployer maximum for `setup.timeout` (`SETUP_TIMEOUT_MAX_MS`, unset
 * defaults to the 10-minute default). Never throws: a missing or invalid
 * value degrades to the default with a log line, so a typo never stops a job.
 * Production always threads the loaded config value through instead; this
 * direct-env read is the fallback for paths without a config.
 */
export function resolveSetupTimeoutMaxMs(
  env: Record<string, string | undefined> = process.env,
  log?: (message: string) => void
): number {
  const raw = env.SETUP_TIMEOUT_MAX_MS?.trim();
  if (!raw) return DEFAULT_SETUP_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    log?.(`Invalid SETUP_TIMEOUT_MAX_MS ${JSON.stringify(raw)}, using default ${DEFAULT_SETUP_TIMEOUT_MS}ms`);
    return DEFAULT_SETUP_TIMEOUT_MS;
  }
  return parsed;
}

/**
 * Whether the Gitea strict-refresh opt-in is enabled. Missing, invalid, or
 * unreadable files behave as `false`. GitHub never reads this key.
 */
export function isStrictBranchRefreshEnabled(load: RepoSettingsLoad): boolean {
  if (load.state !== "valid") return false;
  return (load as { strictBranchRefresh?: boolean }).strictBranchRefresh === true;
}

/**
 * Whether strict auto-merge PRs review last (issue #1100). Off unless a
 * valid default-branch file sets `review_last: true`. Missing, invalid, or
 * unreadable files behave as `false`: an unknown setting or unreadable
 * protection never authorizes merge. No deployer setting; read from the
 * default branch only, never from a PR head. Pi-harness deployments resolve
 * to off in code (#1095): Pi workers cannot run the guarded merge-only
 * branch update yet, so the ordinary path applies there. Injectable `env`
 * keeps tests hermetic; defaults to the process environment.
 */
export function isReviewLastEnabled(
  load: RepoSettingsLoad,
  env: Record<string, string | undefined> = process.env
): boolean {
  if (isPiHarnessMode(env)) return false;
  if (load.state !== "valid") return false;
  return (load as { reviewLast?: boolean }).reviewLast === true;
}

/**
 * Whether drafts and `WIP:` titles are reviewed in this repository. Missing
 * or invalid files behave as today (`false`): drafts are skipped.
 */
export function isReviewDraftsEnabled(load: RepoSettingsLoad): boolean {
  if (load.state !== "valid") return false;
  return load.reviewDrafts === true;
}

/**
 * Whether a green review is carried across a clean target-branch merge
 * without running a model. Default on: missing, invalid, or unreadable files
 * behave as `true`. The repository opts out with `review_carry: false`.
 */
export function isReviewCarryEnabled(load: RepoSettingsLoad): boolean {
  if (load.state !== "valid") return true;
  return (load as { reviewCarry?: boolean }).reviewCarry !== false;
}

/**
 * Whether adopted PRs may be retitled when Jumi's commits change what they
 * do. Default on: a missing file or missing key means on. An invalid or
 * unreadable file means off, because the retitle is a write. No deployer
 * setting.
 */
export function isRetitleAdoptedPrsEnabled(load: RepoSettingsLoad): boolean {
  if (load.state === "missing") return true;
  if (load.state !== "valid") return false;
  return (load as { retitleAdoptedPrs?: boolean }).retitleAdoptedPrs !== false;
}

/**
 * Load the default-branch settings file and report whether drafts review.
 * Missing, invalid, or unreadable files fall back to `false` (skip drafts,
 * as today). Never throws.
 */
export async function loadReviewDraftsEnabled(
  api: RepoSettingsFileApi,
  owner: string,
  repo: string,
  defaultBranch: string,
  log?: (message: string) => void
): Promise<boolean> {
  if (!defaultBranch.trim()) return false;
  try {
    const settings = await loadRepoSettings(api, owner, repo, defaultBranch);
    if (settings.state !== "valid") return false;
    return isReviewDraftsEnabled(settings);
  } catch (err) {
    log?.(`review drafts settings unreadable for ${owner}/${repo}@${defaultBranch}: ${errorMessage(err)}`);
    if (isOwnerFileUnreadableError(err)) throw err;
    return false;
  }
}

/**
 * Effective budget value for one key. Missing settings, a missing key, or an
 * invalid file runs with the deployment value (`base`). A value above the
 * deployer maximum (`max`) applies as the maximum. Unset, the maximum is
 * the deployment value itself, so a repository can only lower the budget.
 */
function effectiveReviewBudgetValue(
  load: RepoSettingsLoad,
  key: "maxFiles" | "maxPatchBytes",
  base: number,
  max: number
): number {
  if (load.state !== "valid") return base;
  const wanted = key === "maxFiles" ? load.reviewBudget.maxFiles : load.reviewBudget.maxPatchBytes;
  if (wanted === undefined) return base;
  const cap = max > 0 ? max : base;
  return Math.min(wanted, cap);
}

export interface EffectiveReviewBudget {
  maxFiles: number;
  maxPatchBytes: number;
}

/**
 * Effective review size budget. Missing, invalid, or unreadable files run
 * with the deployment values; a higher file value applies as the deployer
 * maximum (which defaults to the deployment value, so a repository can only
 * lower the budget out of the box).
 */
export function effectiveReviewBudget(
  load: RepoSettingsLoad,
  deployment: { maxFiles: number; maxFilesMax: number; maxPatchBytes: number; maxPatchBytesMax: number }
): EffectiveReviewBudget {
  return {
    maxFiles: effectiveReviewBudgetValue(load, "maxFiles", deployment.maxFiles, deployment.maxFilesMax),
    maxPatchBytes: effectiveReviewBudgetValue(
      load,
      "maxPatchBytes",
      deployment.maxPatchBytes,
      deployment.maxPatchBytesMax
    ),
  };
}

/**
 * Load the default-branch settings file and resolve the effective review
 * budget. Missing, invalid, or unreadable files fall back to the deployment
 * values. Never throws.
 */
async function loadEffectiveReviewBudget(
  api: RepoSettingsFileApi,
  owner: string,
  repo: string,
  defaultBranch: string,
  deployment: { maxFiles: number; maxFilesMax: number; maxPatchBytes: number; maxPatchBytesMax: number },
  log?: (message: string) => void
): Promise<EffectiveReviewBudget> {
  const fallback: EffectiveReviewBudget = { maxFiles: deployment.maxFiles, maxPatchBytes: deployment.maxPatchBytes };
  if (!defaultBranch.trim()) return fallback;
  try {
    const settings = await loadRepoSettings(api, owner, repo, defaultBranch);
    if (settings.state !== "valid") return fallback;
    return effectiveReviewBudget(settings, deployment);
  } catch (err) {
    log?.(`review budget settings unreadable for ${owner}/${repo}@${defaultBranch}: ${errorMessage(err)}`);
    if (isOwnerFileUnreadableError(err)) throw err;
    return fallback;
  }
}

/**
 * Effective 💡 suggestion cap for a repository. `MAX_SUGGESTION_FINDINGS` in
 * `verdict.ts` stays the ceiling: a higher file value applies as the ceiling.
 * Missing or invalid files run with the ceiling.
 */
export function effectiveSuggestionCap(load: RepoSettingsLoad, ceiling: number): number {
  if (load.state !== "valid" || load.maxSuggestions === undefined) return ceiling;
  return Math.min(load.maxSuggestions, ceiling);
}

/**
 * Load the default-branch settings file and resolve the effective 💡 cap.
 * Missing, invalid, or unreadable files fall back to the ceiling. Never throws.
 */
async function loadEffectiveSuggestionCap(
  api: RepoSettingsFileApi,
  owner: string,
  repo: string,
  defaultBranch: string,
  ceiling: number,
  log?: (message: string) => void
): Promise<number> {
  if (!defaultBranch.trim()) return ceiling;
  try {
    const settings = await loadRepoSettings(api, owner, repo, defaultBranch);
    if (settings.state !== "valid") return ceiling;
    return effectiveSuggestionCap(settings, ceiling);
  } catch (err) {
    log?.(`suggestion settings unreadable for ${owner}/${repo}@${defaultBranch}: ${errorMessage(err)}`);
    if (isOwnerFileUnreadableError(err)) throw err;
    return ceiling;
  }
}

/**
 * Load the settings file once from the default branch. Never throws:
 * unreadable stays `{state:"missing"}` so the caller runs with deployment
 * defaults — except an owner-file lookup error (forge error resolving/reading
 * `<owner>/jumi-config`, not a 404), which denies instead (an owner-named
 * invalid load) so a 500/429 never widens access by dropping owner narrowing.
 * Resolves the default branch via `getRepo` when no hint is
 * given (review jobs); worker jobs pass `job.defaultBranch` directly.
 */
export async function loadDefaultBranchSettings(
  api: RepoSettingsFileApi,
  owner: string,
  repo: string,
  defaultBranch: string | undefined,
  log?: (message: string) => void
): Promise<{ load: RepoSettingsLoad; ref: string | undefined }> {
  let ref = defaultBranch;
  if (!ref) {
    try {
      const getRepo = api.getRepo;
      if (typeof getRepo !== "function") return { load: { state: "missing" }, ref: undefined };
      const info = await getRepo.call(api, owner, repo);
      ref = info?.default_branch;
    } catch (err) {
      log?.(`settings timeouts unreadable for ${owner}/${repo}: ${errorMessage(err)}`);
      return { load: { state: "missing" }, ref: undefined };
    }
    if (!ref) return { load: { state: "missing" }, ref: undefined };
  }
  try {
    const load = await loadRepoSettings(api, owner, repo, ref);
    if (load.state === "invalid") {
      log?.(`settings timeouts invalid for ${owner}/${repo}@${ref}: ${load.error}`);
    }
    return { load, ref };
  } catch (err) {
    log?.(`settings timeouts unreadable for ${owner}/${repo}@${ref}: ${errorMessage(err)}`);
    if (isOwnerFileUnreadableError(err)) {
      const message = errorMessage(err);
      return {
        load: {
          state: "invalid",
          error: message.includes("owner file") ? message : `owner file ".jumi.yml" unreadable: ${message}`,
        },
        ref,
      };
    }
    return { load: { state: "missing" }, ref };
  }
}

/**
 * Repository mode from a loaded settings file. Missing or invalid files are
 * today's behavior (`full`): this setting adds no new invalid-file rule, and
 * an unreadable file also falls back to `full` via the loaders below.
 * Owner-related invalid files (the error names the owner file) deny instead
 * (`off`) so one owner typo or owner/repo label collision never re-enables
 * work the repository turned off.
 */
export function repoMode(settings: RepoSettingsLoad): RepoMode {
  if (settings.state !== "valid") {
    if (settings.state === "invalid" && settings.error.includes("owner file")) return "off";
    return "full";
  }
  return settings.mode;
}

/**
 * Effective CI gate wait mode from a loaded settings file. Missing, invalid,
 * or absent `ci_gate`/`wait` is today's `#502` behaviour (`required`):
 * nothing ever falls back to `none`.
 */
export function effectiveCiGateWait(load: RepoSettingsLoad): CiGateWait {
  if (load.state !== "valid") return DEFAULT_CI_GATE_WAIT;
  const wait = load.ciGate?.wait;
  if (wait === "all" || wait === "none" || wait === "required") return wait;
  return DEFAULT_CI_GATE_WAIT;
}

/**
 * Load the mode at a default-branch ref. Missing, invalid, or unreadable
 * files fall back to `full` so one repository's file never changes another
 * repository. An invalid result that names the owner file denies instead
 * (`off`), mirroring `repoMode`, so one owner typo or owner/repo label
 * collision never re-enables work the repository turned off. An owner-file
 * lookup error (forge error resolving/reading `<owner>/jumi-config`, not a
 * 404) also denies (`off`) instead of silently dropping the owner default.
 * Never throws.
 */
export async function loadRepoMode(
  api: RepoSettingsFileApi,
  owner: string,
  repo: string,
  defaultBranch: string,
  log?: (message: string) => void
): Promise<RepoMode> {
  if (!defaultBranch.trim()) return "full";
  let settings: RepoSettingsLoad;
  try {
    settings = await loadRepoSettings(api, owner, repo, defaultBranch);
  } catch (err) {
    log?.(`mode settings unreadable for ${owner}/${repo}@${defaultBranch}: ${errorMessage(err)}`);
    if (isOwnerFileUnreadableError(err)) return "off";
    return "full";
  }
  if (settings.state === "invalid") {
    log?.(`mode settings invalid for ${owner}/${repo}@${defaultBranch}: ${settings.error}`);
    if (settings.error.includes("owner file")) return "off";
    return "full";
  }
  return repoMode(settings);
}

export type RepoModeRepoApi = RepoSettingsFileApi;

/**
 * Resolve the mode via the repository's default branch. Missing, invalid,
 * unreadable, or branchless repositories fall back to `full`. An invalid
 * result that names the owner file denies (`off`) via `loadRepoMode`.
 * Never throws.
 */
export async function resolveRepoMode(
  api: RepoModeRepoApi,
  owner: string,
  repo: string,
  log?: (message: string) => void
): Promise<RepoMode> {
  try {
    const getRepo = api.getRepo;
    if (typeof getRepo !== "function") return "full";
    const info = await getRepo.call(api, owner, repo);
    const defaultBranch = info.default_branch?.trim() ? info.default_branch : "";
    if (!defaultBranch) return "full";
    return await loadRepoMode(api, owner, repo, defaultBranch, log);
  } catch (err) {
    log?.(`mode settings unreadable for ${owner}/${repo}: ${errorMessage(err)}`);
    if (isOwnerFileUnreadableError(err)) throw err;
    return "full";
  }
}

/**
 * Follow-up policy from a loaded settings file. Missing or invalid behaves
 * as today: suggestions still follow up and both caps stay at the
 * deployment values. A higher file value never exceeds the deployment
 * ceiling; zero is valid and means no rounds of that kind.
 */
export function effectiveFollowupRounds(deploymentMax: number, load: RepoSettingsLoad): number {
  if (load.state === "valid" && load.maxFollowupRounds !== undefined)
    return Math.min(deploymentMax, load.maxFollowupRounds);
  return deploymentMax;
}

export function effectiveConflictRounds(deploymentMax: number, load: RepoSettingsLoad): number {
  if (load.state === "valid" && load.maxConflictRounds !== undefined)
    return Math.min(deploymentMax, load.maxConflictRounds);
  return deploymentMax;
}

export function isSuggestionFollowupEnabled(load: RepoSettingsLoad): boolean {
  if (load.state !== "valid") return true;
  return load.followupOnSuggestions !== false;
}

/**
 * Whether 🟡 risk findings fail `jumi/opencode-review`. Missing, invalid, or
 * unreadable files behave as today (`true`): every actionable 🟡 blocks.
 * `blocking_risks: false` leaves 🟡 advisory: still published, but the status
 * stays `success` with an `N non-blocking risk(s)` note.
 */
export function isRiskBlockingEnabled(load: RepoSettingsLoad): boolean {
  if (load.state !== "valid") return true;
  return load.blockingRisks !== false;
}

/**
 * Whether a `success` review whose only findings are non-blocking 🟡 still
 * wakes a follow-up worker. Missing, invalid, or unreadable files behave as
 * today (`true`), the same rule as `followup_on_suggestions` for 💡.
 */
export function isRiskFollowupEnabled(load: RepoSettingsLoad): boolean {
  if (load.state !== "valid") return true;
  return load.followupOnRisks !== false;
}

/**
 * Whether Jumi reruns still-failed CI jobs once per head and check after a
 * worker `no_changes` on red CI. Missing, invalid, or unreadable files
 * behave as today (on): the repository opts out with
 * `auto_rerun_flakes: false`.
 */
export function isAutoRerunFlakesEnabled(load: RepoSettingsLoad): boolean {
  if (load.state !== "valid") return true;
  return load.autoRerunFlakes !== false;
}

/**
 * Whether implement and follow-up workers receive the base-branch REVIEW.md
 * rules. Default on: missing, invalid, or unreadable files behave as today
 * (on when the repo has a REVIEW.md, nothing new when it does not). The
 * repository opts out with `worker_review_rules: false`.
 */
export function isWorkerReviewRulesEnabled(load: RepoSettingsLoad): boolean {
  if (load.state !== "valid") return true;
  return load.workerReviewRules !== false;
}

/**
 * Whether open 💡 suggestions hold the merge for one follow-up round.
 * Only in auto-merge repositories: the deployment switch must be on and the
 * repository must opt in through its valid default-branch file
 * (`automerge: true`, `mode: full`, no `suggestions_hold_merge: false`
 * opt-out) — or through an admitted `automerge` label on the PR
 * (`labelForced`), which also holds when the file is missing (the rest of
 * the policy then uses its defaults: follow-up on, full mode, hold on).
 * `no-automerge` and invalid files never hold; the review caller enforces
 * the `no-automerge` veto through the shared `isAutomergeOptedIn` helper.
 */
export function isSuggestionHoldEnabled(load: RepoSettingsLoad, automergeEnabled = true, labelForced = false): boolean {
  if (!automergeEnabled) return false;
  if (load.state === "missing") return labelForced;
  if (load.state !== "valid") return false;
  if (load.mode !== "full") return false;
  if (load.suggestionsHoldMerge === false) return false;
  if (load.automerge === true) return true;
  return labelForced;
}

/**
 * Whether open `❓ maintainer:` questions hold the merge via a `pending`
 * `jumi/opencode-review` status. Default on: missing, invalid, unreadable,
 * and `automerge: false` files all hold — the status gates every PR, not just
 * auto-merge ones. An explicit `maintainer_questions_hold_merge: false`
 * opts out and keeps today's `success`.
 */
export function isMaintainerQuestionsHoldEnabled(load: RepoSettingsLoad | undefined): boolean {
  if (!load) return true;
  if (load.state !== "valid") return true;
  return load.maintainerQuestionsHoldMerge !== false;
}

interface RepoFollowupPolicy {
  followupOnSuggestions: boolean;
  followupOnRisks: boolean;
  maxFollowupRounds: number;
  maxConflictRounds: number;
}

/**
 * Load the follow-up policy from the default branch. Fail-open: missing,
 * invalid, unreadable, or no file API behaves as today (deployment caps,
 * suggestions on) and never throws. Callers that need fail-closed (auto-
 * merge) keep using `loadRepoSettings` directly.
 */
async function loadRepoFollowupPolicy(
  api: RepoSettingsFileApi,
  owner: string,
  repo: string,
  defaultBranch: string,
  deployment: { maxFollowupRounds: number; maxConflictRounds: number },
  log?: (message: string) => void
): Promise<RepoFollowupPolicy> {
  const fallback: RepoFollowupPolicy = {
    followupOnSuggestions: true,
    followupOnRisks: true,
    maxFollowupRounds: deployment.maxFollowupRounds,
    maxConflictRounds: deployment.maxConflictRounds,
  };
  try {
    const load = await loadRepoSettings(api, owner, repo, defaultBranch);
    return {
      followupOnSuggestions: isSuggestionFollowupEnabled(load),
      followupOnRisks: isRiskFollowupEnabled(load),
      maxFollowupRounds: effectiveFollowupRounds(deployment.maxFollowupRounds, load),
      maxConflictRounds: effectiveConflictRounds(deployment.maxConflictRounds, load),
    };
  } catch (err) {
    log?.(`follow-up settings unreadable for ${owner}/${repo}@${defaultBranch}: ${errorMessage(err)}`);
    if (isOwnerFileUnreadableError(err)) throw err;
    return fallback;
  }
}

/**
 * Owner baseline for additive login lists (`blocking_question_authors`,
 * `followup_ignore_logins`). The owner file's list unions with the deployer
 * and repository lists; either file may be absent or empty.
 */
export interface OwnerLoginListOptions {
  ownerLogins?: readonly string[] | undefined | null;
  log?: ((message: string) => void) | undefined;
}

/** Normalize the owner argument accepted by the additive-list helpers. */
function normalizeOwnerLogins(
  ownerOrOpts: readonly string[] | OwnerLoginListOptions | undefined | null
): readonly string[] | undefined {
  if (ownerOrOpts == null) return undefined;
  if (Array.isArray(ownerOrOpts)) return ownerOrOpts;
  return (ownerOrOpts as OwnerLoginListOptions).ownerLogins ?? undefined;
}

/** Append trimmed, case-insensitive-deduped logins to `merged`/`seen`. */
function appendUniqueLogins(merged: string[], seen: Set<string>, entries: readonly string[] | undefined | null): void {
  for (const entry of entries ?? []) {
    const trimmed = entry.trim();
    const key = trimmed.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(trimmed);
  }
}

/**
 * Effective blocking-question authors for a repository: the union of the
 * deployer's list, the owner file's list, and the repository file's list.
 * No list can remove a login another listed; matching stays
 * case-insensitive whole-login. Invalid or missing files contribute nothing
 * (the deployer and owner lists still apply). An empty list in either file
 * adds nothing, and duplicates within and across sources fold.
 */
export function effectiveBlockingQuestionAuthors(
  deployerAuthors: readonly string[] | undefined | null,
  settings: RepoSettingsLoad,
  ownerOrOpts?: readonly string[] | OwnerLoginListOptions | undefined | null
): string[] {
  const merged = [...(deployerAuthors ?? [])];
  const seen = new Set(merged.map((entry) => entry.trim().toLowerCase()).filter(Boolean));
  appendUniqueLogins(merged, seen, normalizeOwnerLogins(ownerOrOpts));
  if (settings.state === "valid") {
    appendUniqueLogins(merged, seen, settings.blockingQuestionAuthors);
  }
  return merged;
}

/**
 * Load the default-branch settings file and merge its
 * `blocking_question_authors` with the deployer and owner lists. Missing,
 * invalid, or unreadable files fall back to the deployer plus owner lists so
 * one repository's file never changes another repository. Never throws.
 */
export async function loadEffectiveBlockingQuestionAuthors(
  api: RepoSettingsFileApi,
  owner: string,
  repo: string,
  defaultBranch: string,
  deployerAuthors: readonly string[] | undefined | null,
  logOrOpts?: ((message: string) => void) | OwnerLoginListOptions
): Promise<string[]> {
  const ownerLogins = typeof logOrOpts === "function" ? undefined : normalizeOwnerLogins(logOrOpts);
  const log = typeof logOrOpts === "function" ? logOrOpts : logOrOpts?.log;
  const fallback = effectiveBlockingQuestionAuthors(deployerAuthors, { state: "missing" }, ownerLogins);
  if (!defaultBranch.trim()) return fallback;
  let settings: RepoSettingsLoad;
  try {
    settings = await loadRepoSettings(api, owner, repo, defaultBranch);
  } catch (err) {
    log?.(`blocking settings unreadable for ${owner}/${repo}@${defaultBranch}: ${errorMessage(err)}`);
    if (isOwnerFileUnreadableError(err)) throw err;
    return fallback;
  }
  if (settings.state === "invalid") {
    log?.(`blocking settings invalid for ${owner}/${repo}@${defaultBranch}: ${settings.error}`);
    return fallback;
  }
  return effectiveBlockingQuestionAuthors(deployerAuthors, settings, ownerLogins);
}

/**
 * Trusted-sender trust resolution lives in `repo_settings_trust.ts` (split
 * under the file-size ratchet); re-exported here so existing importers keep
 * importing from `repo_settings.ts`.
 */
export {
  effectiveTrustedSenderLogins,
  isOwnerDisallowedKey,
  OWNER_DISALLOWED_KEYS,
} from "./repo_settings_trust.ts";

/**
 * Load the default-branch settings file and resolve its `trusted_senders`
 * plus `additional_trusted_senders` against the deployer list (base plus
 * additions, then the deployment cap). Missing, invalid, or unreadable
 * files fall back to the deployer list so one repository's file never widens
 * access. An owner-file lookup error (not a 404) denies instead (`[]`, no
 * eligible senders) so a 500/429 on `<owner>/jumi-config` never widens
 * access by dropping the owner narrowing. Logs when additions are ignored
 * for lack of a base. Never throws.
 */
export async function loadEffectiveTrustedSenderLogins(
  api: RepoSettingsFileApi,
  owner: string,
  repo: string,
  defaultBranch: string,
  deployerLogins: readonly string[] | undefined | null,
  log?: (message: string) => void
): Promise<readonly string[] | undefined> {
  if (!defaultBranch.trim())
    return (deployerLogins ?? []).some((entry) => entry.trim() !== "") ? [...(deployerLogins ?? [])] : undefined;
  let settings: RepoSettingsLoad;
  try {
    settings = await loadRepoSettings(api, owner, repo, defaultBranch);
  } catch (err) {
    log?.(`trusted sender settings unreadable for ${owner}/${repo}@${defaultBranch}: ${errorMessage(err)}`);
    if (isOwnerFileUnreadableError(err)) return [];
    const deployer = [...(deployerLogins ?? [])].filter((entry) => entry.trim() !== "");
    return deployer.length > 0 ? deployer : undefined;
  }
  if (settings.state === "invalid") {
    log?.(`trusted sender settings invalid for ${owner}/${repo}@${defaultBranch}: ${settings.error}`);
    // A repository error with a valid owner default names the owner file
    // (so `mode` fails closed) but keeps the trust fallback to the owner
    // list here; only other owner-named results deny.
    if (settings.error.includes("owner file") && !settings.error.includes("default not applied")) return [];
    const deployer = [...(deployerLogins ?? [])].filter((entry) => entry.trim() !== "");
    return deployer.length > 0 ? deployer : undefined;
  }
  return effectiveTrustedSenderLogins(deployerLogins, settings, {
    ...(log !== undefined
      ? {
          log: (message: string) => log(`trusted sender settings for ${owner}/${repo}@${defaultBranch}: ${message}`),
        }
      : {}),
  });
}

/**
 * Effective follow-up ignore logins for a repository: the union of the
 * deployer's list, the owner file's list, and the repository file's list.
 * No list can remove a login another listed, the same rule as
 * `blocking_question_authors`. Invalid or missing files contribute nothing
 * (the deployer and owner lists still apply). An empty list in either file
 * adds nothing, and duplicates fold case-insensitively.
 */
export function effectiveFollowupIgnoreLogins(
  deployerLogins: readonly string[] | undefined | null,
  settings: RepoSettingsLoad,
  ownerOrOpts?: readonly string[] | OwnerLoginListOptions | undefined | null
): string[] {
  const merged = [...(deployerLogins ?? [])];
  const seen = new Set(merged.map((entry) => entry.trim().toLowerCase()).filter(Boolean));
  appendUniqueLogins(merged, seen, normalizeOwnerLogins(ownerOrOpts));
  if (settings.state === "valid") {
    appendUniqueLogins(merged, seen, settings.followupIgnoreLogins ?? []);
  }
  return merged;
}

/**
 * Load the default-branch settings file and merge its
 * `followup_ignore_logins` with the deployer and owner lists. Missing,
 * invalid, or unreadable files fall back to the deployer plus owner lists.
 * Never throws.
 */
export async function loadEffectiveFollowupIgnoreLogins(
  api: RepoSettingsFileApi,
  owner: string,
  repo: string,
  defaultBranch: string,
  deployerLogins: readonly string[] | undefined | null,
  logOrOpts?: ((message: string) => void) | OwnerLoginListOptions
): Promise<string[]> {
  const ownerLogins = typeof logOrOpts === "function" ? undefined : normalizeOwnerLogins(logOrOpts);
  const log = typeof logOrOpts === "function" ? logOrOpts : logOrOpts?.log;
  const fallback = effectiveFollowupIgnoreLogins(deployerLogins, { state: "missing" }, ownerLogins);
  if (!defaultBranch.trim()) return fallback;
  let settings: RepoSettingsLoad;
  try {
    settings = await loadRepoSettings(api, owner, repo, defaultBranch);
  } catch (err) {
    log?.(`followup ignore settings unreadable for ${owner}/${repo}@${defaultBranch}: ${errorMessage(err)}`);
    if (isOwnerFileUnreadableError(err)) throw err;
    return fallback;
  }
  if (settings.state === "invalid") {
    log?.(`followup ignore settings invalid for ${owner}/${repo}@${defaultBranch}: ${settings.error}`);
    return fallback;
  }
  return effectiveFollowupIgnoreLogins(deployerLogins, settings, ownerLogins);
}

/**
 * Effective ignore-conflicts label for a repository: the file's
 * `ignore_conflicts_label` when present, otherwise the deployment value.
 * Missing, invalid, or unreadable files fall back to the deployment value.
 */
export function effectiveIgnoreConflictsLabel(
  deployerLabel: string | undefined | null,
  settings: RepoSettingsLoad
): string {
  const fallback = (deployerLabel ?? "").trim() ? (deployerLabel as string).trim() : DEFAULT_IGNORE_CONFLICTS_LABEL;
  if (settings.state !== "valid" || !settings.ignoreConflictsLabel) return fallback;
  return settings.ignoreConflictsLabel;
}

/**
 * Load the default-branch settings file and resolve its
 * `ignore_conflicts_label` against the deployment value. Missing, invalid, or
 * unreadable files fall back to the deployment value. Never throws.
 */
export async function loadEffectiveIgnoreConflictsLabel(
  api: RepoSettingsFileApi,
  owner: string,
  repo: string,
  defaultBranch: string,
  deployerLabel: string | undefined | null,
  log?: (message: string) => void
): Promise<string> {
  const fallback = (deployerLabel ?? "").trim() ? (deployerLabel as string).trim() : DEFAULT_IGNORE_CONFLICTS_LABEL;
  if (!defaultBranch.trim()) return fallback;
  try {
    const settings = await loadRepoSettings(api, owner, repo, defaultBranch);
    if (settings.state !== "valid") {
      if (settings.state === "invalid")
        log?.(`ignore-conflicts label settings invalid for ${owner}/${repo}@${defaultBranch}: ${settings.error}`);
      return fallback;
    }
    return effectiveIgnoreConflictsLabel(deployerLabel, settings);
  } catch (err) {
    log?.(`ignore-conflicts label settings unreadable for ${owner}/${repo}@${defaultBranch}: ${errorMessage(err)}`);
    if (isOwnerFileUnreadableError(err)) throw err;
    return fallback;
  }
}

/**
 * Effective GitHub pickup label for a repository: the file's `pickup_label`
 * when present, otherwise `jumi`. Missing, invalid, or unreadable files fall
 * back to `jumi`. Gitea ignores the key and keeps using assignment.
 */
export function effectivePickupLabel(settings: RepoSettingsLoad): string {
  if (settings.state !== "valid" || !settings.pickupLabel) return DEFAULT_PICKUP_LABEL;
  return settings.pickupLabel;
}

/**
 * Load the default-branch settings file and resolve its `pickup_label`.
 * Missing, invalid, or unreadable files fall back to `jumi`. Never throws.
 */
export async function loadEffectivePickupLabel(
  api: RepoSettingsFileApi,
  owner: string,
  repo: string,
  defaultBranch: string,
  log?: (message: string) => void
): Promise<string> {
  if (!defaultBranch.trim()) return DEFAULT_PICKUP_LABEL;
  try {
    const settings = await loadRepoSettings(api, owner, repo, defaultBranch);
    if (settings.state === "invalid") {
      log?.(`pickup label settings invalid for ${owner}/${repo}@${defaultBranch}: ${settings.error}`);
      return DEFAULT_PICKUP_LABEL;
    }
    return effectivePickupLabel(settings);
  } catch (err) {
    log?.(`pickup label settings unreadable for ${owner}/${repo}@${defaultBranch}: ${errorMessage(err)}`);
    if (isOwnerFileUnreadableError(err)) throw err;
    return DEFAULT_PICKUP_LABEL;
  }
}

/** Effective branch prefix: the file's `branch_prefix` or `jumi`. Missing/invalid/unreadable falls back to `jumi`. */
function effectiveBranchPrefix(settings: RepoSettingsLoad): string {
  if (settings.state !== "valid" || !settings.branchPrefix) return DEFAULT_BRANCH_PREFIX;
  return settings.branchPrefix;
}

/** Effective PR title template: the file's `pr_title` or `{title}`. */
function effectivePrTitleTemplate(settings: RepoSettingsLoad): string {
  if (settings.state !== "valid" || !settings.prTitle) return DEFAULT_PR_TITLE_TEMPLATE;
  return settings.prTitle;
}

/** Effective commit message template: the file's `commit_message` or the default. */
function effectiveCommitMessageTemplate(settings: RepoSettingsLoad): string {
  if (settings.state !== "valid" || !settings.commitMessage) return DEFAULT_COMMIT_MESSAGE_TEMPLATE;
  return settings.commitMessage;
}

/** Effective closing keyword: the file's `closing_keyword` or `closes`. */
function effectiveClosingKeyword(settings: RepoSettingsLoad): RepoClosingKeyword {
  if (settings.state !== "valid" || !settings.closingKeyword) return DEFAULT_CLOSING_KEYWORD;
  return settings.closingKeyword;
}

export interface RepoConventions {
  branchPrefix: string;
  prTitle: string;
  commitMessage: string;
  closingKeyword: RepoClosingKeyword;
}

export function defaultRepoConventions(): RepoConventions {
  return {
    branchPrefix: DEFAULT_BRANCH_PREFIX,
    prTitle: DEFAULT_PR_TITLE_TEMPLATE,
    commitMessage: DEFAULT_COMMIT_MESSAGE_TEMPLATE,
    closingKeyword: DEFAULT_CLOSING_KEYWORD,
  };
}

export function conventionsFromLoad(settings: RepoSettingsLoad): RepoConventions {
  return {
    branchPrefix: effectiveBranchPrefix(settings),
    prTitle: effectivePrTitleTemplate(settings),
    commitMessage: effectiveCommitMessageTemplate(settings),
    closingKeyword: effectiveClosingKeyword(settings),
  };
}

/**
 * Load PR conventions from the default branch only. Missing, invalid, or
 * unreadable files fall back to today's formats (fail-open). Never throws.
 */
export async function loadRepoConventions(
  api: RepoSettingsFileApi,
  owner: string,
  repo: string,
  defaultBranch: string,
  log?: (message: string) => void,
  preloaded?: SettingsSnapshot
): Promise<RepoConventions> {
  const fallback = defaultRepoConventions();
  if (preloaded) {
    const load = failOpenLoadFromSnapshot(preloaded);
    if (load.state !== "valid") return fallback;
    return conventionsFromLoad(load);
  }
  if (!defaultBranch.trim()) return fallback;
  try {
    const settings = await loadRepoSettings(api, owner, repo, defaultBranch);
    if (settings.state !== "valid") {
      if (settings.state === "invalid") {
        log?.(`pr convention settings invalid for ${owner}/${repo}@${defaultBranch}: ${settings.error}`);
      }
      return fallback;
    }
    return conventionsFromLoad(settings);
  } catch (err) {
    log?.(`pr convention settings unreadable for ${owner}/${repo}@${defaultBranch}: ${errorMessage(err)}`);
    if (isOwnerFileUnreadableError(err)) throw err;
    return fallback;
  }
}

function normalizePath(filename: string): string {
  return filename.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

/** Whether any changed file is the root settings file. */
export function prTouchesRepoSettings(files: ReadonlyArray<{ filename: string }>): boolean {
  return files.some((file) => normalizePath(file.filename) === REPO_SETTINGS_PATH);
}

/** Failure text for an invalid default-branch settings file. Names the parser error. */
export function invalidRepoSettingsReason(error: string): string {
  return `${REPO_SETTINGS_PATH} is invalid: ${error}`;
}

/**
 * True for a review skip reason produced when the pull head leaves
 * `.jumi.yml` invalid (or sets `mode: off` where the base requires the
 * review check). Both shapes start with the settings path, so one prefix
 * check covers them. Used to keep the strict check (still a `failure`
 * status) while giving the worker a path to fix the pull.
 */
export function isHeadSettingsFailureReason(reason: string | null | undefined): boolean {
  if (typeof reason !== "string") return false;
  return (
    reason.trimStart().startsWith(`${REPO_SETTINGS_PATH} is invalid:`) ||
    reason.trimStart().startsWith(`${REPO_SETTINGS_PATH} sets mode:`)
  );
}

/**
 * Worker-facing feedback for an invalid-head-settings failure. Carries the
 * parser error verbatim (including any "did you mean" suggestion) and
 * explains that merging the file as it is would turn Jumi off in the
 * repository until a release that knows the key is deployed. Default
 * guidance: for an unknown key the pull itself adds to the parser, take the
 * settings-file change out of this pull and keep the code; enabling the key
 * in this repository's own file is a separate pull after a release that
 * knows the key is deployed (and the PR body says so). For a typo or a wrong
 * value, fix the file. Never loosen the parser to get past the check.
 */
export function headSettingsFollowUpFeedback(failure: string): string {
  const trimmed = failure.trim();
  return [
    `The pull head leaves \`.jumi.yml\` invalid:`,
    ``,
    `${trimmed}`,
    ``,
    `Merging the file as it is would turn Jumi off in the repository until a`,
    `release that knows the key is deployed: the deployed parser reads the`,
    `default branch after merge and rejects the same file, so no runner job`,
    `would start.`,
    ``,
    `Default guidance:`,
    `- If this is an unknown key the pull itself adds to the parser, take the`,
    `  \`.jumi.yml\` change out of this pull and keep the code. Enabling the`,
    `  key in this repository's own file is a separate pull after a release`,
    `  that knows the key is deployed, and that pull's body says so.`,
    `- If this is a typo or a wrong value, fix the file.`,
    `- Never make the parser less strict to get past the check.`,
  ].join("\n");
}

/**
 * Fail-closed text when the repository's runner allow-list leaves no
 * eligible runner. Names the repository setting as the cause.
 */
export function noAllowedRunnerReason(owner: string, repo: string, allowed: readonly string[]): string {
  const listed = allowed.length > 0 ? allowed.join(", ") : "(empty list)";
  return (
    `repository settings left no eligible runner for ${owner}/${repo}: ` +
    `` +
    `allowed_runners [${listed}] matches no runner in the active chain`
  );
}

export interface NarrowedChain<T extends { name: string }> {
  /** Chain entries whose name is on the allow-list, in configured order. */
  chain: T[];
  /** Allow-list names that match no chain entry. Never an error. */
  unknownNames: string[];
}

/**
 * Narrowing only: keep the chain entries whose name is on the repository
 * allow-list, preserving configured order. `undefined` (key absent) keeps
 * the full chain. Names outside the active chain grant nothing; they are
 * reported via `log` and otherwise ignored.
 */
export function narrowChainForRepo<T extends { name: string }>(
  chain: readonly T[],
  allowedRunners: readonly string[] | undefined,
  log?: (message: string) => void
): NarrowedChain<T> {
  if (allowedRunners === undefined) return { chain: [...chain], unknownNames: [] };
  const allowed = new Set(allowedRunners);
  const narrowed = chain.filter((entry) => allowed.has(entry.name));
  const chainNames = new Set(chain.map((entry) => entry.name));
  const unknownNames = [...allowed].filter((name) => !chainNames.has(name));
  if (unknownNames.length > 0) {
    log?.(`repository settings list unknown runner(s): ${unknownNames.join(", ")} (not in the active chain)`);
  }
  return { chain: narrowed, unknownNames };
}

export type RepoChainResolution<T extends { name: string }> =
  | { state: "unrestricted"; chain: T[] }
  | { state: "narrowed"; chain: T[]; unknownNames: string[] }
  | { state: "empty"; reason: string; unknownNames: string[] }
  | { state: "invalid"; reason: string };

/**
 * Resolve the effective chain for one repository job from the default-branch
 * settings. Missing (or no file API, or an empty ref) is unrestricted.
 * Reads that fail for another reason throw so the caller can log and fail
 * open; only an invalid file and an allow-list that matches nothing fail
 * closed here.
 */
export async function resolveRepoChain<T extends { name: string }>(opts: {
  api: RepoSettingsFileApi;
  owner: string;
  repo: string;
  defaultBranch: string;
  chain: readonly T[] | undefined;
  log?: (message: string) => void;
  /** Pre-loaded single settings read: when present no forge read happens. */
  preloaded?: SettingsSnapshot;
}): Promise<RepoChainResolution<T>> {
  const base = opts.chain ? [...opts.chain] : [];
  if (opts.preloaded) {
    const snapshot = opts.preloaded;
    if (snapshot.state === "threw") throw snapshot.error;
    if (snapshot.state === "no-branch") return { state: "unrestricted", chain: base };
    const settings = snapshot.load;
    if (settings.state === "missing") return { state: "unrestricted", chain: base };
    if (settings.state === "invalid") return { state: "invalid", reason: invalidRepoSettingsReason(settings.error) };
    if (settings.allowedRunners === undefined) return { state: "unrestricted", chain: base };
    const narrowed = narrowChainForRepo(base, settings.allowedRunners, opts.log);
    if (narrowed.chain.length === 0) {
      return {
        state: "empty",
        reason: noAllowedRunnerReason(opts.owner, opts.repo, settings.allowedRunners),
        unknownNames: narrowed.unknownNames,
      };
    }
    return { state: "narrowed", chain: narrowed.chain, unknownNames: narrowed.unknownNames };
  }
  if (!opts.defaultBranch.trim()) return { state: "unrestricted", chain: base };
  const settings = await loadRepoSettings(opts.api, opts.owner, opts.repo, opts.defaultBranch);
  if (settings.state === "missing") return { state: "unrestricted", chain: base };
  if (settings.state === "invalid") return { state: "invalid", reason: invalidRepoSettingsReason(settings.error) };
  if (settings.allowedRunners === undefined) return { state: "unrestricted", chain: base };
  const narrowed = narrowChainForRepo(base, settings.allowedRunners, opts.log);
  if (narrowed.chain.length === 0) {
    return {
      state: "empty",
      reason: noAllowedRunnerReason(opts.owner, opts.repo, settings.allowedRunners),
      unknownNames: narrowed.unknownNames,
    };
  }
  return { state: "narrowed", chain: narrowed.chain, unknownNames: narrowed.unknownNames };
}

export type RepoChainApply<T> =
  | { failedClosed: false; chain: T[] | undefined; narrowed: boolean }
  | { failedClosed: true; reason: string };

/**
 * Shared resolve→log→publish→return step for every job that runs on a
 * runner chain. `resolveRepoChain` runs inside the `try` (unreadable fails
 * open with a log); the `invalid`/`empty` publish runs after the `catch` so
 * a publish failure propagates instead of continuing on the full chain.
 * The caller passes its own `publish` (review status, worker comment, PR
 * sticky) and returns `skipped` when `failedClosed` is true.
 */
export async function applyRepoChain<T extends { name: string }>(opts: {
  api: RepoSettingsFileApi;
  owner: string;
  repo: string;
  defaultBranch: string;
  chain: readonly T[] | undefined;
  log?: (message: string) => void;
  /** Extra diagnostic fields, e.g. `{ review: "o/r#7", head }` or `{ job: "o/r#7", head }`. */
  diagBase?: Record<string, string | null | undefined>;
  /** Log context for the fail-open unreadable line. Defaults to `owner/repo`. */
  unreadableContext?: string;
  publish: (reason: string) => Promise<void>;
  /** Pre-loaded single settings read: when present no forge read happens. */
  preloaded?: SettingsSnapshot;
}): Promise<RepoChainApply<T>> {
  const base = opts.chain ? [...opts.chain] : undefined;
  if (!opts.chain || opts.chain.length === 0) return { failedClosed: false, chain: base, narrowed: false };
  let resolution: RepoChainResolution<T>;
  try {
    resolution = await resolveRepoChain({
      api: opts.api,
      owner: opts.owner,
      repo: opts.repo,
      defaultBranch: opts.defaultBranch,
      chain: opts.chain,
      log: opts.log,
      ...(opts.preloaded ? { preloaded: opts.preloaded } : {}),
    });
  } catch (err) {
    const context = opts.unreadableContext ?? `${opts.owner}/${opts.repo}`;
    opts.log?.(`runner settings unreadable for ${context}: ${errorMessage(err)}`);
    if (isOwnerFileUnreadableError(err)) throw err;
    return { failedClosed: false, chain: base, narrowed: false };
  }
  if (resolution.state === "invalid" || resolution.state === "empty") {
    if (opts.log) {
      logDiagnostic(opts.log, "repo_settings", {
        ...(opts.diagBase ?? {}),
        state: resolution.state,
        reason: resolution.reason,
      });
    }
    await opts.publish(resolution.reason);
    return { failedClosed: true, reason: resolution.reason };
  }
  if (resolution.state === "narrowed") {
    if (opts.log) {
      logDiagnostic(opts.log, "repo_settings", {
        ...(opts.diagBase ?? {}),
        state: "narrowed",
        eligible: resolution.chain.map((runner) => runner.name).join(",") || null,
      });
    }
    return { failedClosed: false, chain: resolution.chain, narrowed: true };
  }
  return { failedClosed: false, chain: base, narrowed: false };
}
/**
 * Compile `review_exclude` patterns to matchers over repository-relative
 * file paths. Uses the same gitignore-style glob dialect as `REVIEW.md`
 * path sections (`globToRegExp`). An invalid glob never matches: the
 * repository still reviews in full instead of failing the review.
 */
export function compileReviewExcludePatterns(patterns: readonly string[]): RegExp[] {
  const out: RegExp[] = [];
  for (const pattern of patterns) {
    try {
      out.push(globToRegExp(pattern));
    } catch {}
  }
  return out;
}

/** True when this repository-relative path is left out of the review. */
export function isReviewExcluded(filename: string, compiled: readonly RegExp[]): boolean {
  if (compiled.length === 0) return false;
  const normalized = normalizePath(filename);
  if (normalized === REPO_SETTINGS_PATH) return false;
  return compiled.some((matcher) => matcher.test(normalized));
}

/** Split changed files into reviewed and left-out sets. The settings file itself is never left out. */
export function partitionReviewExcludedFiles<T extends { filename: string }>(
  files: readonly T[],
  compiled: readonly RegExp[]
): { included: T[]; excluded: T[] } {
  const included: T[] = [];
  const excluded: T[] = [];
  for (const file of files) {
    if (isReviewExcluded(file.filename, compiled)) excluded.push(file);
    else included.push(file);
  }
  return { included, excluded };
}
