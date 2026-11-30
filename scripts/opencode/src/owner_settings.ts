/**
 * Owner-level settings: `<owner>/jumi-config` `.jumi.yml` on that
 * repository's default branch.
 *
 * First slice of an owner-level settings layer modelled on Renovate's
 * inherited org config (`<org>/renovate-config`, ranked below repository
 * config). This slice reads and validates the owner file and records its
 * state. Later slices make jobs act on it: in this release jobs only log
 * the owner state next to the existing settings diagnostic and otherwise
 * behave exactly as today.
 *
 * Location: for a repository `<owner>/<repo>`, the owner file is `.jumi.yml`
 * on the default branch of `<owner>/jumi-config`. That is the config
 * repository's own default branch, never the target repository's branch, a
 * pull request head, a fork, or a worktree. It works the same for an
 * organization and a user account. Same format, parser, and key names as
 * the repository file.
 *
 * Owner-forbidden keys (describe one codebase): `setup`, `verify`,
 * `conflict_regenerate`, `review_exclude`. An owner file containing any of
 * them is invalid and the reason names the key.
 *
 * States: missing | valid | invalid | unreadable. See `OwnerSnapshot`.
 */

import { logDiagnostic } from "./diagnostics.ts";
import { isNotFoundError } from "./forge_errors.ts";
import {
  loadRepoSettings,
  parseRepoSettingsText,
  REPO_SETTINGS_PATH,
  type RepoSettingsFileApi,
  type RepoSettingsLoad,
} from "./repo_settings.ts";
import { errorMessage } from "./util/error.ts";

/** Config repository name every owner carries its shared file in. */
export const OWNER_CONFIG_REPO = "jumi-config";

/** Owner file path: same name as the repository file. */
export const OWNER_SETTINGS_PATH = REPO_SETTINGS_PATH;

/** Deployment setting listing owners that must have a readable owner file. */
export const OWNER_REQUIRED_ENV = "JUMI_CONFIG_REQUIRED_OWNERS";

/** Keys the owner file may not set: they describe one codebase. */
export const OWNER_DISALLOWED_KEYS = ["setup", "verify", "conflict_regenerate", "review_exclude"] as const;

/** Parsed owner settings: same shape as the repository settings when valid. */
export type OwnerSnapshot =
  | { state: "missing" }
  | ({ state: "valid" } & Record<string, unknown> & {
        automerge?: unknown;
        mode?: unknown;
      })
  | { state: "invalid"; error: string }
  | { state: "unreadable"; error: string };

export type OwnerParse = { ok: true; settings: Record<string, unknown> } | { ok: false; error: string };

/**
 * Parse owner file text. Same parser as the repository file plus the
 * owner-file rules: `setup`, `verify`, `conflict_regenerate`, and
 * `review_exclude` are invalid and the reason names the key. Parse errors,
 * unknown keys, wrong types, and cross-field rule failures inside the file
 * are invalid with the repository parser's error.
 */
export function parseOwnerSettingsText(text: string): OwnerParse {
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(text);
  } catch (err) {
    const message = errorMessage(err).replace(/\s+/g, " ").trim();
    const single = message.length > 500 ? `${message.slice(0, 497)}...` : message;
    return { ok: false, error: single || "could not be parsed" };
  }
  if (raw === null || raw === undefined) {
    const parsed = parseRepoSettingsText(text);
    if (!parsed.ok) return parsed;
    return { ok: true, settings: parsed.settings as unknown as Record<string, unknown> };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "top-level value must be a mapping" };
  }
  const record = raw as Record<string, unknown>;
  for (const key of OWNER_DISALLOWED_KEYS) {
    if (key in record) {
      return { ok: false, error: `"${key}" may not be set in the owner file` };
    }
  }
  const parsed = parseRepoSettingsText(text);
  if (!parsed.ok) return parsed;
  return { ok: true, settings: parsed.settings as unknown as Record<string, unknown> };
}

/** Parse `JUMI_CONFIG_REQUIRED_OWNERS` into lowercase owner logins. */
export function parseRequiredOwners(env: Record<string, string | undefined> = process.env): string[] {
  const raw = env[OWNER_REQUIRED_ENV];
  if (!raw) return [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const login = part.trim().toLowerCase();
    if (!login || seen.has(login)) continue;
    seen.add(login);
  }
  return [...seen];
}

/** Parse required owners from an already-split list (tests and callers). */
export function normalizeRequiredOwners(list: readonly string[] | undefined | null): Set<string> {
  const out = new Set<string>();
  for (const entry of list ?? []) {
    const login = entry.trim().toLowerCase();
    if (login) out.add(login);
  }
  return out;
}

export function isOwnerRequired(owner: string, required: Set<string> | readonly string[] | undefined | null): boolean {
  if (!required) return false;
  const login = owner.trim().toLowerCase();
  if (required instanceof Set) return required.has(login);
  return required.some((entry) => entry.trim().toLowerCase() === login);
}

/** Whether a read failure is worth one bounded retry (5xx, 429, network). */
export function isTransientOwnerError(err: unknown): boolean {
  if (isNotFoundError(err)) return false;
  const message = errorMessage(err);
  if (/→\s*(429|5\d\d)\b/.test(message)) return true;
  if (/transient/i.test(message)) return true;
  if (
    /(temporar|try again|rate.?limit|econn|etimedout|eai_again|fetch failed|network|socket|timeout|503|502|504|429)/i.test(
      message
    )
  ) {
    return true;
  }
  return false;
}

async function withOwnerRetry<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    if (!isTransientOwnerError(err)) throw err;
    return await op();
  }
}

/** Owners whose plain missing line already logged once this process. */
const loggedMissingOwners = new Set<string>();

/** Owners whose structured `owner_settings` missing diagnostic already logged once this process. */
const loggedMissingOwnerDiagnostics = new Set<string>();

/** Clear the once-per-process missing logs (tests only). */
export function resetOwnerMissingLogForTests(): void {
  loggedMissingOwners.clear();
  loggedMissingOwnerDiagnostics.clear();
}

export interface OwnerFileApi {
  getRepo?(owner: string, repo: string): Promise<{ default_branch?: string }>;
  getRepoFile?(owner: string, repo: string, path: string, ref: string): Promise<{ found: boolean; content?: string }>;
}

export interface ResolveOwnerOptions {
  /** Required owners: raw env map, split list, or pre-normalized set. */
  requiredOwners?: Record<string, string | undefined> | readonly string[] | Set<string> | undefined | null;
  log?: ((message: string) => void) | undefined;
}

function requiredSetFromOption(requiredOwners: ResolveOwnerOptions["requiredOwners"]): Set<string> {
  if (!requiredOwners) return parseRequiredOwnersAsSet(process.env);
  if (requiredOwners instanceof Set) return requiredOwners;
  if (Array.isArray(requiredOwners)) return normalizeRequiredOwners(requiredOwners);
  return parseRequiredOwnersAsSet(requiredOwners as Record<string, string | undefined>);
}

function parseRequiredOwnersAsSet(env: Record<string, string | undefined>): Set<string> {
  return new Set(parseRequiredOwners(env));
}

function missingToSnapshot(owner: string, required: Set<string>): OwnerSnapshot {
  if (isOwnerRequired(owner, required)) {
    return { state: "unreadable", error: `owner file missing for required owner "${owner}"` };
  }
  return { state: "missing" };
}

function logMissingOnce(log: ((message: string) => void) | undefined, owner: string, required: Set<string>): void {
  if (isOwnerRequired(owner, required)) return;
  const key = owner.trim().toLowerCase();
  if (loggedMissingOwners.has(key)) return;
  loggedMissingOwners.add(key);
  log?.(`owner settings missing for ${owner}: no ${OWNER_CONFIG_REPO}/${OWNER_SETTINGS_PATH} on its default branch`);
}

/**
 * Load one owner snapshot. Never throws: every failure maps to a state.
 *
 * - Clean not-found for `jumi-config` or for the file on its default branch
 *   is `missing` (or `unreadable` for a required owner).
 * - Parse, unknown-key, wrong-type, disallowed-key, and cross-field failures
 *   are `invalid`.
 * - Anything else (other read errors, success without content, no file-read
 *   capability, unresolvable default branch) is `unreadable`. Transient
 *   errors get one bounded retry before landing here.
 *
 * A successful first attempt needs at most one branch lookup (`getRepo`)
 * and one content read (`getRepoFile`). Only the bounded retry repeats a
 * failed operation.
 */
export async function loadOwnerSnapshot(
  api: OwnerFileApi | undefined | null,
  owner: string,
  opts: ResolveOwnerOptions = {}
): Promise<OwnerSnapshot> {
  const required = requiredSetFromOption(opts.requiredOwners);
  const cleanOwner = (owner ?? "").trim();
  if (!cleanOwner) return { state: "unreadable", error: "owner login is missing" };
  if (!api || typeof api.getRepo !== "function" || typeof api.getRepoFile !== "function") {
    return { state: "unreadable", error: "no file-read capability" };
  }
  let defaultBranch: string | undefined;
  try {
    const info = await withOwnerRetry(() =>
      (api.getRepo as NonNullable<OwnerFileApi["getRepo"]>)(cleanOwner, OWNER_CONFIG_REPO)
    );
    defaultBranch = info?.default_branch?.trim() ? info.default_branch.trim() : undefined;
  } catch (err) {
    if (isNotFoundError(err)) {
      const snapshot = missingToSnapshot(cleanOwner, required);
      if (snapshot.state === "missing") logMissingOnce(opts.log, cleanOwner, required);
      return snapshot;
    }
    return { state: "unreadable", error: errorMessage(err) };
  }
  if (!defaultBranch) {
    return { state: "unreadable", error: `default branch for ${cleanOwner}/${OWNER_CONFIG_REPO} cannot be resolved` };
  }
  let file: { found: boolean; content?: string };
  try {
    file = await withOwnerRetry(() =>
      (api.getRepoFile as NonNullable<OwnerFileApi["getRepoFile"]>)(
        cleanOwner,
        OWNER_CONFIG_REPO,
        OWNER_SETTINGS_PATH,
        defaultBranch as string
      )
    );
  } catch (err) {
    if (isNotFoundError(err)) {
      const snapshot = missingToSnapshot(cleanOwner, required);
      if (snapshot.state === "missing") logMissingOnce(opts.log, cleanOwner, required);
      return snapshot;
    }
    return { state: "unreadable", error: errorMessage(err) };
  }
  if (file.found !== true) {
    const snapshot = missingToSnapshot(cleanOwner, required);
    if (snapshot.state === "missing") logMissingOnce(opts.log, cleanOwner, required);
    return snapshot;
  }
  if (typeof file.content !== "string") {
    return {
      state: "unreadable",
      error: `owner file has no content for ${cleanOwner}/${OWNER_CONFIG_REPO}@${defaultBranch}`,
    };
  }
  const parsed = parseOwnerSettingsText(file.content);
  if (!parsed.ok) return { state: "invalid", error: parsed.error };
  return { state: "valid", ...(parsed.settings as Record<string, unknown>) };
}

/** One-line structured log for the owner snapshot, next to `repo_settings`. */
export function logOwnerSnapshot(
  log: ((message: string) => void) | undefined,
  owner: string,
  snapshot: OwnerSnapshot,
  extra?: Record<string, string | number | boolean | null | undefined>
): void {
  if (!log) return;
  if (snapshot.state === "missing") {
    const key = owner.trim().toLowerCase();
    if (loggedMissingOwnerDiagnostics.has(key)) return;
    loggedMissingOwnerDiagnostics.add(key);
  }
  const fields: Record<string, string | number | boolean | null | undefined> = {
    ...(extra ?? {}),
    owner,
    state: snapshot.state,
  };
  if (snapshot.state === "invalid" || snapshot.state === "unreadable") {
    fields.error = snapshot.error;
  }
  logDiagnostic(log, "owner_settings", fields);
}

/**
 * Resolve one owner snapshot for a decision and log it. Every consumer in
 * that decision shares the returned value; nothing is read in the
 * background. The owner state stays separate from the repository state: an
 * unreadable owner never becomes missing, valid, or a repository-file state.
 */
export async function resolveOwnerSnapshot(
  api: OwnerFileApi | undefined | null,
  owner: string,
  opts: ResolveOwnerOptions & { diagExtra?: Record<string, string | number | boolean | null | undefined> } = {}
): Promise<OwnerSnapshot> {
  // Load without the plain missing logger: this path always emits the
  // structured `owner_settings` diagnostic below, which has its own
  // once-per-process dedup set. Forwarding `log` would let the plain
  // `logMissingOnce` claim the shared flow and suppress the diagnostic.
  const snapshot = await loadOwnerSnapshot(api, owner, { ...opts, log: undefined });
  logOwnerSnapshot(opts.log, owner, snapshot, opts.diagExtra);
  return snapshot;
}

/**
 * Single-read helper for jobs in `<owner>/jumi-config` itself: the same
 * default-branch content serves the existing repository decision and the
 * owner diagnostic. The repository load keeps allowing owner-forbidden keys
 * while the owner diagnostic rejects them, so an owner-only validation
 * error (for example a `setup` key) changes only the diagnostic.
 *
 * Returns the shared ref plus both loads derived from the same text. Never
 * throws: unreadable content maps to an unreadable owner and a missing
 * repository load is impossible here (the file was read).
 */
export async function loadSharedConfigRepoSnapshots(
  api: OwnerFileApi | undefined | null,
  owner: string,
  defaultBranch: string | undefined | null,
  opts: ResolveOwnerOptions = {}
): Promise<{ ref: string | undefined; repoText: string | undefined; owner: OwnerSnapshot }> {
  const required = requiredSetFromOption(opts.requiredOwners);
  void required;
  let ref = (defaultBranch ?? "").trim() ? (defaultBranch as string).trim() : undefined;
  if (!ref) {
    if (!api || typeof api.getRepo !== "function") {
      return { ref: undefined, repoText: undefined, owner: { state: "unreadable", error: "no file-read capability" } };
    }
    try {
      const info = await withOwnerRetry(() =>
        (api.getRepo as NonNullable<OwnerFileApi["getRepo"]>)(owner, OWNER_CONFIG_REPO)
      );
      ref = info?.default_branch?.trim() ? info.default_branch.trim() : undefined;
    } catch (err) {
      if (isNotFoundError(err)) {
        const snapshot = missingToSnapshot(owner, requiredSetFromOption(opts.requiredOwners));
        return { ref: undefined, repoText: undefined, owner: snapshot };
      }
      return { ref: undefined, repoText: undefined, owner: { state: "unreadable", error: errorMessage(err) } };
    }
    if (!ref) {
      return {
        ref: undefined,
        repoText: undefined,
        owner: { state: "unreadable", error: `default branch for ${owner}/${OWNER_CONFIG_REPO} cannot be resolved` },
      };
    }
  }
  if (!api || typeof api.getRepoFile !== "function") {
    return { ref, repoText: undefined, owner: { state: "unreadable", error: "no file-read capability" } };
  }
  const finalRef = ref as string;
  let file: { found: boolean; content?: string };
  try {
    file = await withOwnerRetry(() =>
      (api.getRepoFile as NonNullable<OwnerFileApi["getRepoFile"]>)(
        owner,
        OWNER_CONFIG_REPO,
        OWNER_SETTINGS_PATH,
        finalRef
      )
    );
  } catch (err) {
    if (isNotFoundError(err)) {
      const snapshot = missingToSnapshot(owner, requiredSetFromOption(opts.requiredOwners));
      if (snapshot.state === "missing") logMissingOnce(opts.log, owner, requiredSetFromOption(opts.requiredOwners));
      return { ref: finalRef, repoText: undefined, owner: snapshot };
    }
    return { ref: finalRef, repoText: undefined, owner: { state: "unreadable", error: errorMessage(err) } };
  }
  if (file.found !== true) {
    const snapshot = missingToSnapshot(owner, requiredSetFromOption(opts.requiredOwners));
    if (snapshot.state === "missing") logMissingOnce(opts.log, owner, requiredSetFromOption(opts.requiredOwners));
    return { ref: finalRef, repoText: undefined, owner: snapshot };
  }
  if (typeof file.content !== "string") {
    return {
      ref: finalRef,
      repoText: undefined,
      owner: { state: "unreadable", error: `owner file has no content for ${owner}/${OWNER_CONFIG_REPO}@${finalRef}` },
    };
  }
  const parsed = parseOwnerSettingsText(file.content);
  if (!parsed.ok) return { ref: finalRef, repoText: file.content, owner: { state: "invalid", error: parsed.error } };
  return {
    ref: finalRef,
    repoText: file.content,
    owner: { state: "valid", ...(parsed.settings as Record<string, unknown>) },
  };
}

/**
 * Owner-level login baselines for the additive lists (`blocking_question_authors`,
 * `followup_ignore_logins`).
 *
 * For a repository `<owner>/<repo>`, the owner file is `.jumi.yml` on the default
 * branch of `<owner>/jumi-config` (the config repository's own default branch, never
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
    try {
      const getRepo = api.getRepo;
      if (typeof getRepo !== "function") return {};
      const info = await getRepo.call(api, trimmedOwner, OWNER_CONFIG_REPO);
      ownerRef = info?.default_branch?.trim() ? info.default_branch.trim() : "";
    } catch (err) {
      if (!isNotFoundError(err)) {
        log?.(`owner settings unreadable for ${trimmedOwner}/${OWNER_CONFIG_REPO}: ${errorMessage(err)}`);
      }
      return {};
    }
    if (!ownerRef) return {};
    let load: RepoSettingsLoad;
    try {
      load = await loadRepoSettings(api, trimmedOwner, OWNER_CONFIG_REPO, ownerRef);
    } catch (err) {
      if (!isNotFoundError(err)) {
        log?.(`owner settings unreadable for ${trimmedOwner}/${OWNER_CONFIG_REPO}@${ownerRef}: ${errorMessage(err)}`);
      }
      return {};
    }
    if (load.state === "invalid") {
      log?.(`owner settings invalid for ${trimmedOwner}/${OWNER_CONFIG_REPO}@${ownerRef}: ${load.error}`);
      return {};
    }
    if (load.state !== "valid") return {};
    return listsFromLoad(load);
  } catch (err) {
    log?.(`owner settings unreadable for ${owner}/${OWNER_CONFIG_REPO}: ${errorMessage(err)}`);
    return {};
  }
}

/**
 * Owner baseline for one resolve: explicit caller lists win, otherwise the
 * config-repository shortcut applies when the job is in `jumi-config` itself,
 * otherwise `<owner>/jumi-config` is read (missing/invalid/unreadable means
 * no owner list). Never throws.
 */
/**
 * Baseline lists derived from an already-resolved owner snapshot (no I/O).
 * Valid snapshots contribute their additive lists (empty stays empty);
 * missing, invalid, and unreadable snapshots contribute nothing (`{}`).
 * Lets callers that already resolved the snapshot for diagnostics reuse it
 * for the union without a second owner read.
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
  if (repo.trim().toLowerCase() === OWNER_CONFIG_REPO) {
    // The job is in the config repository itself: the already-read repository
    // file is the owner file, so its lists serve both roles without a second read.
    const self = listsFromLoad(load);
    if (self.blockingQuestionAuthors === undefined && self.followupIgnoreLogins === undefined) return undefined;
    return self;
  }
  const lists = await loadOwnerLoginLists(api, owner);
  if (lists.blockingQuestionAuthors === undefined && lists.followupIgnoreLogins === undefined) return undefined;
  return lists;
}
