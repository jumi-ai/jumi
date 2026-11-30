import { logDiagnostic } from "./diagnostics.ts";
import { isNotFoundError } from "./forge_errors.ts";
import { parseRepoSettingsText, REPO_SETTINGS_PATH } from "./repo_settings.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Owner-level settings: `<owner>/.jumi` `.jumi.yml` on that repository's
 * default branch (`<owner>/jumi-config` is an accepted alias; `.jumi`
 * wins). The denial slices act on the recorded state: invalid,
 * unreadable, or missing-for-required owners deny admission and automerge
 * (router) and deny review and worker runs (denial layer `owner_denial.ts`).
 *
 * Location is the settings repository's own default branch, never the
 * target repository's branch, a pull request head, a fork, or a worktree.
 * It works the same for an organization and a user account. Same format,
 * parser, and key names as the repository file.
 *
 * Owner-forbidden keys: `setup`, `verify`, `conflict_regenerate`,
 * `review_exclude` (describe one codebase), and `additional_trusted_senders`
 * (repository-only: the owner file sets the base list, never the additions).
 * An owner file containing any of them is invalid and the reason names the key.
 * The list itself lives in `repo_settings_trust.ts` (single source of truth)
 * and is re-exported here.
 *
 * States: missing | valid | invalid | unreadable (`OwnerSnapshot`).
 */

/** Owner settings repository: `<owner>/.jumi` holds the owner `.jumi.yml`. */
export const OWNER_SETTINGS_REPO = ".jumi";

/** Alias some forges use for the owner settings repository. */
export const OWNER_SETTINGS_REPO_ALIAS = "jumi-config";

/** Legacy alias for the owner settings repository (`OWNER_SETTINGS_REPO_ALIAS`).
 * Kept for callers/tests that name the alias directly; every loader reads
 * `OWNER_SETTINGS_REPOS` in preference order (`.jumi` wins). */
export const OWNER_CONFIG_REPO = OWNER_SETTINGS_REPO_ALIAS;

/** Settings repository candidates in preference order (first wins). */
export const OWNER_SETTINGS_REPOS: readonly string[] = [OWNER_SETTINGS_REPO, OWNER_SETTINGS_REPO_ALIAS];

/** Owner file path: same name as the repository file. */
export const OWNER_SETTINGS_PATH = REPO_SETTINGS_PATH;

/** Deployment setting listing owners that must have a readable owner file. */
export const OWNER_REQUIRED_ENV = "JUMI_CONFIG_REQUIRED_OWNERS";

/** Keys the owner file may not set: they describe one codebase, plus the repository-only additions key. Single source of truth in `repo_settings_trust.ts`. */
import { OWNER_DISALLOWED_KEYS } from "./repo_settings_trust.ts";

export { OWNER_DISALLOWED_KEYS };

export interface OwnerPolicy {
  giteaUrl?: string;
  allowedOrgs: readonly string[];
  allowedRepos: readonly string[];
}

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
 * owner-file rules: every `OWNER_DISALLOWED_KEYS` entry is invalid and the
 * reason names the key. Parse errors, unknown keys, wrong types, and
 * cross-field rule failures inside the file are invalid with the repository
 * parser's error.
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

/**
 * Whether `owner` is a required owner.
 *
 * Two call shapes share this name (one function, union parameter):
 * - required-owner set/list (`Set<string> | readonly string[]`), used by the
 *   `#1026` snapshot loaders (`JUMI_CONFIG_REQUIRED_OWNERS` semantics). A
 *   missing owner file for a required owner blocks like invalid/unreadable;
 *   missing for anyone else changes nothing.
 * - allowlist policy (`OwnerPolicy` with `allowedOrgs` / `allowedRepos`),
 *   used by the `#1028` admission/automerge gate: Jumi is configured to
 *   serve the owner when it is allowlisted directly or via a repo entry.
 */
export function isOwnerRequired(
  owner: string,
  required: Set<string> | readonly string[] | OwnerPolicy | undefined | null
): boolean {
  if (!required) return false;
  if (required instanceof Set) {
    return required.has(owner.trim().toLowerCase());
  }
  if (Array.isArray(required)) {
    const needle = owner.trim().toLowerCase();
    return required.some((entry) => entry.trim().toLowerCase() === needle);
  }
  const policy = required as OwnerPolicy;
  if (!Array.isArray((policy as OwnerPolicy).allowedOrgs) && !Array.isArray((policy as OwnerPolicy).allowedRepos)) {
    return false;
  }
  const needle = owner.toLowerCase();
  if ((policy.allowedOrgs ?? []).some((entry) => entry.trim().toLowerCase() === needle || entry.trim() === "*")) {
    return true;
  }
  for (const entry of policy.allowedRepos ?? []) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed === "*" || trimmed === "*/*") return true;
    const slash = trimmed.indexOf("/");
    if (slash < 0) {
      if (trimmed.toLowerCase() === needle) return true;
      continue;
    }
    const entryOwner = trimmed.slice(0, slash).toLowerCase();
    if (entryOwner === needle || entryOwner === "*") return true;
  }
  return false;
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

export async function withOwnerRetry<T>(op: () => Promise<T>): Promise<T> {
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
  log?.(
    `owner settings missing for ${owner}: no ${OWNER_SETTINGS_REPO}/${OWNER_SETTINGS_PATH} (or ${OWNER_SETTINGS_REPO_ALIAS}/${OWNER_SETTINGS_PATH}) on its default branch`
  );
}

type OwnerLocation = { repo: string; ref: string } | { missing: true } | { unreadable: string };

/** Owner settings repo + ref: `<owner>/.jumi` wins, `<owner>/jumi-config` is the fallback. */
async function resolveOwnerLocation(
  api: NonNullable<OwnerFileApi>,
  owner: string,
  repos: readonly string[]
): Promise<OwnerLocation> {
  for (const candidate of repos) {
    try {
      const info = await withOwnerRetry(() => (api.getRepo as NonNullable<OwnerFileApi["getRepo"]>)(owner, candidate));
      const branch = info?.default_branch?.trim();
      if (branch) return { repo: candidate, ref: branch };
      return { unreadable: `default branch for ${owner}/${candidate} cannot be resolved` };
    } catch (err) {
      if (!isNotFoundError(err)) return { unreadable: errorMessage(err) };
    }
  }
  return { missing: true };
}

type OwnerFileRead = { content: string; repo: string } | { missing: true } | { unreadable: string };

/** Read the owner file at `ref`, trying `repos` in preference order. */
async function readOwnerFileAtRef(
  api: NonNullable<OwnerFileApi>,
  owner: string,
  repos: readonly string[],
  ref: string
): Promise<OwnerFileRead> {
  let sawUnreadable: string | undefined;
  for (const candidate of repos) {
    try {
      const read = await withOwnerRetry(() =>
        (api.getRepoFile as NonNullable<OwnerFileApi["getRepoFile"]>)(owner, candidate, OWNER_SETTINGS_PATH, ref)
      );
      if (read.found === true && typeof read.content === "string") return { content: read.content, repo: candidate };
      if (read.found === true) return { unreadable: `owner file has no content for ${owner}/${candidate}@${ref}` };
    } catch (err) {
      if (!isNotFoundError(err) && sawUnreadable === undefined) sawUnreadable = errorMessage(err);
    }
  }
  if (sawUnreadable !== undefined) return { unreadable: sawUnreadable };
  return { missing: true };
}

/** Map a failed owner file read to `missing` (or `unreadable` for required owners). */
function missingOrUnreadable(
  owner: string,
  required: Set<string>,
  read: { missing: true } | { unreadable: string },
  log: ((message: string) => void) | undefined
): OwnerSnapshot {
  if ("unreadable" in read) return { state: "unreadable", error: read.unreadable };
  const snapshot = missingToSnapshot(owner, required);
  if (snapshot.state === "missing") logMissingOnce(log, owner, required);
  return snapshot;
}

/** Load one owner snapshot; never throws. `.jumi` wins, `jumi-config` is the fallback. */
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
  const fullApi = api as NonNullable<OwnerFileApi>;
  // Try each settings repository in preference order (`.jumi` wins). A clean
  // file miss on the winner falls through to the alias so single-repo mocks
  // and real forges with only `jumi-config` still resolve; unreadable reads
  // are remembered and reported when no candidate supplies the file.
  let sawUnreadable: string | undefined;
  for (const candidate of OWNER_SETTINGS_REPOS) {
    let branch: string | undefined;
    try {
      const info = await withOwnerRetry(() =>
        (fullApi.getRepo as NonNullable<OwnerFileApi["getRepo"]>)(cleanOwner, candidate)
      );
      branch = info?.default_branch?.trim() ? info.default_branch.trim() : undefined;
      if (!branch)
        return { state: "unreadable", error: `default branch for ${cleanOwner}/${candidate} cannot be resolved` };
    } catch (err) {
      if (isNotFoundError(err)) continue;
      return { state: "unreadable", error: errorMessage(err) };
    }
    let read: OwnerFileRead;
    try {
      read = await readOwnerFileAtRef(fullApi, cleanOwner, [candidate], branch);
    } catch (err) {
      if (isNotFoundError(err)) continue;
      if (sawUnreadable === undefined) sawUnreadable = errorMessage(err);
      continue;
    }
    if ("unreadable" in read) return { state: "unreadable", error: read.unreadable };
    if ("missing" in read) continue;
    const parsed = parseOwnerSettingsText(read.content);
    if (!parsed.ok) return { state: "invalid", error: parsed.error };
    return { state: "valid", ...(parsed.settings as Record<string, unknown>) };
  }
  if (sawUnreadable !== undefined) return { state: "unreadable", error: sawUnreadable };
  const snapshot = missingToSnapshot(cleanOwner, required);
  if (snapshot.state === "missing") logMissingOnce(opts.log, cleanOwner, required);
  return snapshot;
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
 * Single-read helper for jobs in an owner settings repository itself (`<owner>/.jumi`
 * or `<owner>/jumi-config`): the same default-branch content serves the existing
 * repository decision and the owner denial check. The repository load keeps allowing
 * owner-forbidden keys while the owner load rejects them, so an owner-only validation
 * error (for example a `setup` key) is valid as the repository file but
 * invalid as the owner file and still denies review and worker runs.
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
  const ref = (defaultBranch ?? "").trim() ? (defaultBranch as string).trim() : undefined;
  if (!api || typeof api.getRepoFile !== "function") {
    return { ref, repoText: undefined, owner: { state: "unreadable", error: "no file-read capability" } };
  }
  const fullApi = api as NonNullable<OwnerFileApi>;
  // A pinned ref (the job's own branch) is tried on both candidates;
  // otherwise the first existing repository supplies the ref.
  if (ref) {
    const read = await readOwnerFileAtRef(fullApi, owner, OWNER_SETTINGS_REPOS, ref);
    return sharedFromRead(read, ref, required, opts.log, owner);
  }
  if (typeof api.getRepo !== "function") {
    return { ref: undefined, repoText: undefined, owner: { state: "unreadable", error: "no file-read capability" } };
  }
  const location = await resolveOwnerLocation(fullApi, owner, OWNER_SETTINGS_REPOS);
  if ("unreadable" in location) {
    return { ref: undefined, repoText: undefined, owner: { state: "unreadable", error: location.unreadable } };
  }
  if ("missing" in location) {
    return { ref: undefined, repoText: undefined, owner: missingToSnapshot(owner, required) };
  }
  const read = await readOwnerFileAtRef(fullApi, owner, [location.repo], location.ref);
  return sharedFromRead(read, location.ref, required, opts.log, owner);
}

/** Shape a shared file read into the `{ref, repoText, owner}` triple. */
function sharedFromRead(
  read: OwnerFileRead,
  ref: string,
  required: Set<string>,
  log: ((message: string) => void) | undefined,
  owner: string
): { ref: string | undefined; repoText: string | undefined; owner: OwnerSnapshot } {
  if ("missing" in read || "unreadable" in read) {
    return { ref, repoText: undefined, owner: missingOrUnreadable(owner, required, read, log) };
  }
  const parsed = parseOwnerSettingsText(read.content);
  if (!parsed.ok) return { ref, repoText: read.content, owner: { state: "invalid", error: parsed.error } };
  return { ref, repoText: read.content, owner: { state: "valid", ...(parsed.settings as Record<string, unknown>) } };
}
