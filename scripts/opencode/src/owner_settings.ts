/**
 * Owner-level settings: `<owner>/jumi-config` `.jumi.yml` on that
 * repository's default branch, plus the #1028 admission/automerge gate.
 *
 * Location: for a repository `<owner>/<repo>`, the owner file is `.jumi.yml`
 * on the default branch of the owner config repository. The `#1026` slice
 * reads and validates the owner file and records its state (`OwnerSnapshot`
 * via `loadOwnerSnapshot` / `resolveOwnerSnapshot`); the `#1028` slice
 * denies admission and automerge when the owner state is invalid or
 * unreadable (including missing for a required owner) via the `OwnerLoad`
 * gate (`loadOwnerSettings`, `decideOwnerAdmission`,
 * `decideOwnerAutomergeGate`). Inheriting values from the owner file is
 * out of scope here except where the snapshot carries parsed settings.
 *
 * Owner-forbidden keys (describe one codebase): `setup`, `verify`,
 * `conflict_regenerate`, `review_exclude`. An owner file containing any of
 * them is invalid and the reason names the key.
 *
 * States: missing | valid | invalid | unreadable. See `OwnerSnapshot` and
 * `OwnerLoad`.
 */

import { logDiagnostic } from "./diagnostics.ts";
import { isNotFoundError } from "./forge_errors.ts";
import { parseRepoSettingsText, REPO_SETTINGS_PATH } from "./repo_settings.ts";
import { upsertStickyComment } from "./sticky_comment.ts";
import { errorMessage } from "./util/error.ts";

/** Config repository name every owner carries its shared file in. */
export const OWNER_CONFIG_REPO = "jumi-config";

/** Owner-level defaults repository: `<owner>/.jumi` holds the owner `.jumi.yml`. */
const OWNER_SETTINGS_REPO = ".jumi";

/** Alias some forges use for the owner config repository. */
const OWNER_SETTINGS_REPO_ALIAS = "jumi-config";

/** Owner file path: same name as the repository file. */
export const OWNER_SETTINGS_PATH = REPO_SETTINGS_PATH;

/** Deployment setting listing owners that must have a readable owner file. */
export const OWNER_REQUIRED_ENV = "JUMI_CONFIG_REQUIRED_OWNERS";

/** Sticky marker for the one owner-denial note per issue/pull. */
export const OWNER_NOTE_MARKER = "<!-- jumi-owner-settings -->";

/** Keys the owner file may not set: they describe one codebase. */
export const OWNER_DISALLOWED_KEYS = ["setup", "verify", "conflict_regenerate", "review_exclude"] as const;

/**
 * Repository-only keys: read only from the repository file. The owner file
 * must not set them; an owner file that does is invalid.
 */
const OWNER_FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["setup", "verify", "conflict_regenerate", "review_exclude"]);

type OwnerState = "valid" | "invalid" | "unreadable" | "missing";

export interface OwnerLoad {
  state: OwnerState;
  /** Parser error for `invalid`, read error for `unreadable`. */
  error?: string;
  /** Owner repo that supplied the file (`.jumi` preferred, `jumi-config` fallback). */
  ownerRepo?: string;
  /** Ref the file was read at. */
  ref?: string;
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

export interface OwnerFileApi {
  getRepo?(owner: string, repo: string): Promise<{ default_branch?: string }>;
  getRepoFile?(owner: string, repo: string, path: string, ref: string): Promise<{ found: boolean; content?: string }>;
}

export interface OwnerPolicy {
  giteaUrl?: string;
  allowedOrgs: readonly string[];
  allowedRepos: readonly string[];
}

/** Pre-resolved owner gate fields threaded through automerge inputs (#1028). */
export interface OwnerGateInput {
  ownerLoad?: OwnerLoad;
  ownerRequired?: boolean;
  ownerPolicy?: OwnerPolicy;
}

/** Pass-through for nested schedule calls: drops absent fields. */
export function ownerGateFields(input: OwnerGateInput): OwnerGateInput {
  const out: OwnerGateInput = {};
  if (input.ownerLoad) out.ownerLoad = input.ownerLoad;
  if (input.ownerRequired !== undefined) out.ownerRequired = input.ownerRequired;
  if (input.ownerPolicy) out.ownerPolicy = input.ownerPolicy;
  return out;
}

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

function ownerDisplayName(owner: string, ownerRepo: string): string {
  return `${owner}/${ownerRepo}/${OWNER_SETTINGS_PATH}`;
}

function ownerOnlyKeyError(key: string): string {
  return `"${key}" cannot be set in the owner file (owner file "${OWNER_SETTINGS_PATH}")`;
}

function parseOwnerTextForForbiddenKeys(text: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(text);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  for (const key of OWNER_FORBIDDEN_KEYS) {
    if (key in record && record[key] !== undefined) return ownerOnlyKeyError(key);
  }
  return undefined;
}

/**
 * Load the owner file for the #1028 gate. Tries `<owner>/.jumi` then
 * `<owner>/jumi-config`; the first repo that exists wins. Missing repos /
 * missing files resolve to `{state:"missing"}`; reads that fail for another
 * reason resolve to `{state:"unreadable"}`. Never throws.
 */
export async function loadOwnerSettings(
  api: OwnerFileApi | undefined,
  owner: string,
  opts?: { ownerRepo?: string; ref?: string; log?: (message: string) => void }
): Promise<OwnerLoad> {
  const log = opts?.log ?? (() => undefined);
  if (!api || typeof api.getRepoFile !== "function") return { state: "missing" };
  const candidates = opts?.ownerRepo ? [opts.ownerRepo] : [OWNER_SETTINGS_REPO, OWNER_SETTINGS_REPO_ALIAS];
  let resolvedRef = opts?.ref?.trim() ? opts.ref.trim() : undefined;
  let resolvedRepo: string | undefined;
  // Resolve the owner repo default branch when the caller did not pin a ref.
  if (!resolvedRef && typeof api.getRepo === "function") {
    for (const candidate of candidates) {
      try {
        const info = await api.getRepo(owner, candidate);
        const branch = info?.default_branch?.trim();
        if (branch) {
          resolvedRef = branch;
          resolvedRepo = candidate;
          break;
        }
        // Repo exists but names no branch: treat as missing and stop.
        resolvedRepo = candidate;
        break;
      } catch (err) {
        if (!isNotFoundError(err)) {
          log(`owner settings unreadable for ${owner}: ${errorMessage(err)}`);
          return { state: "unreadable", error: errorMessage(err) };
        }
        // Try the next candidate.
      }
    }
    if (!resolvedRef) {
      // No candidate repo exists (or none names a branch): missing.
      return { state: "missing" };
    }
  } else if (!resolvedRef) {
    return { state: "missing" };
  }
  const reposToTry = resolvedRepo ? [resolvedRepo] : candidates;
  let sawUnreadable: { error: string } | undefined;
  for (const candidate of reposToTry) {
    let file: { found: boolean; content?: string };
    try {
      file = await api.getRepoFile(owner, candidate, OWNER_SETTINGS_PATH, resolvedRef);
    } catch (err) {
      if (isNotFoundError(err)) continue;
      log(`owner settings unreadable for ${owner}: ${errorMessage(err)}`);
      // A 404-like read for one candidate may still resolve via the alias.
      // Any other failure is unreadable. Remember it in case the alias misses.
      sawUnreadable = { error: errorMessage(err) };
      continue;
    }
    if (file.found !== true || typeof file.content !== "string") continue;
    const forbidden = parseOwnerTextForForbiddenKeys(file.content);
    if (forbidden) {
      return { state: "invalid", error: forbidden, ownerRepo: candidate, ref: resolvedRef };
    }
    const parsed = parseRepoSettingsText(file.content);
    if (!parsed.ok) {
      return { state: "invalid", error: parsed.error, ownerRepo: candidate, ref: resolvedRef };
    }
    return { state: "valid", ownerRepo: candidate, ref: resolvedRef };
  }
  if (sawUnreadable) return { state: "unreadable", error: sawUnreadable.error };
  return { state: "missing" };
}

/** Whether the owner state blocks admission and automerge. */
export function isOwnerBlocked(load: OwnerLoad, required: boolean): boolean {
  if (load.state === "invalid" || load.state === "unreadable") return true;
  if (load.state === "missing" && required) return true;
  return false;
}

/** Human cause for the denial note. Names only the owner file and state.
 * Raw read/parse detail (`load.error`, which may carry forge request text
 * including URLs) never goes to the forge; it stays in logs. */
function ownerDenialCause(owner: string, load: OwnerLoad, required: boolean): string {
  const display = ownerDisplayName(owner, load.ownerRepo ?? OWNER_SETTINGS_REPO);
  if (load.state === "invalid") {
    return `owner settings file "${display}" is invalid`;
  }
  if (load.state === "unreadable") {
    return `owner settings file "${display}" could not be read`;
  }
  if (load.state === "missing" && required) {
    return `owner settings file "${display}" is missing for required owner "${owner}"`;
  }
  return `owner settings file "${display}" is not usable`;
}

/** Log-only cause: generic denial cause plus raw detail (never posted to the forge). */
export function ownerDenialLogCause(owner: string, load: OwnerLoad, required: boolean): string {
  const cause = ownerDenialCause(owner, load, required);
  return load.error ? `${cause}: ${load.error}` : cause;
}

/** Denial note body (without the sticky marker; the poster appends it). */
export function ownerDenialNoteBody(owner: string, load: OwnerLoad, required: boolean): string {
  return (
    `Jumi did not start work: ${ownerDenialCause(owner, load, required)}. ` +
    `A person with write access to the owner repository can fix the file; Jumi tries again on the next event.`
  );
}

type OwnerNoteApi = {
  findStickyIssueComment?: (
    owner: string,
    repo: string,
    index: number,
    botUsername: string,
    marker: string
  ) => Promise<{ id: number } | undefined>;
  createIssueComment?: (owner: string, repo: string, index: number, body: string) => Promise<unknown>;
  updateIssueComment?: (owner: string, repo: string, commentId: number, body: string) => Promise<unknown>;
  listIssueComments?: (
    owner: string,
    repo: string,
    index: number
  ) => Promise<Array<{ id?: number; body?: string; user?: { login?: string } }>>;
};

/**
 * Post the owner-denial note once per issue/pull. Retries during the same
 * continuous denial add nothing: when a sticky with the owner marker already
 * exists no second comment is created. Never throws.
 */
export async function postOwnerDenialNoteOnce(
  api: OwnerNoteApi | undefined,
  owner: string,
  repo: string,
  index: number,
  botUsername: string,
  body: string,
  log?: (message: string) => void
): Promise<{ posted: boolean }> {
  if (!api) return { posted: false };
  const full = `${body}\n${OWNER_NOTE_MARKER}`;
  try {
    if (typeof api.findStickyIssueComment === "function") {
      const existing = await api.findStickyIssueComment(owner, repo, index, botUsername, OWNER_NOTE_MARKER);
      if (existing) return { posted: false };
    } else if (typeof api.listIssueComments === "function" && botUsername.trim()) {
      try {
        const comments = await api.listIssueComments(owner, repo, index);
        const needle = botUsername.trim().toLowerCase();
        if (
          Array.isArray(comments) &&
          comments.some(
            (comment) =>
              typeof comment.body === "string" &&
              comment.body.includes(OWNER_NOTE_MARKER) &&
              (comment.user?.login ?? "").toLowerCase() === needle
          )
        ) {
          return { posted: false };
        }
      } catch {
        // Fall through to create: a failed list must not block the first note.
      }
    }
    if (typeof api.createIssueComment === "function") {
      await upsertStickyComment(
        api as Parameters<typeof upsertStickyComment>[0],
        owner,
        repo,
        index,
        botUsername,
        OWNER_NOTE_MARKER,
        body
      );
      return { posted: true };
    }
    return { posted: false };
  } catch (err) {
    log?.(`owner denial note unreadable for ${owner}/${repo}#${index}: ${errorMessage(err)}`);
    return { posted: false };
  }
}

/** Whether `owner/repo` is an owner config repository. */
export function isOwnerConfigRepo(owner: string, repo: string): boolean {
  void owner;
  const needle = repo.trim().toLowerCase();
  return needle === OWNER_SETTINGS_REPO.toLowerCase() || needle === OWNER_SETTINGS_REPO_ALIAS.toLowerCase();
}

function normalizePolicyPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/\\/g, "/");
  if (!trimmed) return undefined;
  // `filename` values are repository-relative; strip a leading `./` or `/`.
  const withoutDot = trimmed.startsWith("./") ? trimmed.slice(2) : trimmed;
  const withoutSlash = withoutDot.startsWith("/") ? withoutDot.slice(1) : withoutDot;
  return withoutSlash;
}

export type PolicyFileEntry = {
  filename?: unknown;
  previous_filename?: unknown;
  previousFilename?: unknown;
  status?: unknown;
};

/**
 * Whether a pull touches the root policy file: adds, edits, deletes, or
 * renames away `.jumi.yml`. Covers both `filename` and `previous_filename`
 * spellings so a rename away (old path `.jumi.yml`) still counts.
 */
export function pullTouchesOwnerPolicyFile(files: readonly PolicyFileEntry[]): boolean {
  for (const file of files ?? []) {
    const names = [
      normalizePolicyPath(file.filename),
      normalizePolicyPath(file.previous_filename),
      normalizePolicyPath(file.previousFilename),
    ];
    if (names.some((name) => name === OWNER_SETTINGS_PATH)) return true;
  }
  return false;
}

export interface PolicyFileDecision {
  /** No schedule may be created, restored, or re-armed for this pull. */
  denySchedule: boolean;
  /** An existing Jumi-owned schedule must be cancelled. */
  cancelExisting: boolean;
}

/**
 * Policy-file pull decision, whatever the owner state: a pull in an owner
 * config repository, a pull touching the root `.jumi.yml` (including a
 * rename away), or a pull whose changed-file list cannot be read can neither
 * get nor keep a Jumi-owned merge schedule.
 */
export function decidePolicyFilePull(opts: {
  owner: string;
  repo: string;
  files: readonly PolicyFileEntry[] | undefined;
  filesUnreadable: boolean;
}): PolicyFileDecision {
  if (opts.filesUnreadable || opts.files === undefined) return { denySchedule: true, cancelExisting: true };
  if (isOwnerConfigRepo(opts.owner, opts.repo)) return { denySchedule: true, cancelExisting: true };
  if (pullTouchesOwnerPolicyFile(opts.files)) return { denySchedule: true, cancelExisting: true };
  return { denySchedule: false, cancelExisting: false };
}

export interface OwnerAutomergeGate {
  /** No new schedule, forced schedule, restore, or re-arm. */
  denySchedule: boolean;
  /** Cancel a Jumi-owned schedule on the pull's next event. */
  cancelExisting: boolean;
  /** Note body for the first refused schedule (sticky-deduped by the caller). */
  note?: string;
}

export interface OwnerAutomergeGateInput {
  owner: string;
  repo: string;
  load: OwnerLoad;
  required: boolean;
  files: readonly PolicyFileEntry[] | undefined;
  filesUnreadable: boolean;
}

/**
 * Combined automerge gate: owner denial wins, then policy-file pulls. A
 * missing owner file for a non-required owner changes nothing.
 */
export function decideOwnerAutomergeGate(opts: OwnerAutomergeGateInput): OwnerAutomergeGate {
  const policy = decidePolicyFilePull({
    owner: opts.owner,
    repo: opts.repo,
    files: opts.files,
    filesUnreadable: opts.filesUnreadable,
  });
  if (isOwnerBlocked(opts.load, opts.required)) {
    return {
      denySchedule: true,
      cancelExisting: true,
      note: ownerDenialNoteBody(opts.owner, opts.load, opts.required),
    };
  }
  if (policy.denySchedule) {
    return { denySchedule: true, cancelExisting: true };
  }
  return { denySchedule: false, cancelExisting: false };
}

type CancelApi = {
  cancelAutoMerge?: (owner: string, repo: string, index: number) => Promise<boolean>;
};

/** Admission decision for pickup, handover, takeover, and follow-up steering. */
export interface OwnerAdmissionDecision {
  /** True when nobody is admitted and the collaborator lookup must be skipped. */
  denied: boolean;
  /** Note body for the first refused request (sticky-deduped by the caller). */
  note?: string;
}

/**
 * Admission gate: when the owner state is invalid or unreadable (including
 * missing for a required owner) nobody is admitted. Removing an assignment
 * or pickup label still cancels as today (callers bypass this gate for
 * cancel paths). A missing file for a non-required owner changes nothing.
 */
export function decideOwnerAdmission(owner: string, load: OwnerLoad, required: boolean): OwnerAdmissionDecision {
  if (!isOwnerBlocked(load, required)) return { denied: false };
  return { denied: true, note: ownerDenialNoteBody(owner, load, required) };
}

export type OwnerAdmissionApi = OwnerFileApi &
  OwnerNoteApi & {
    getCollaboratorPermission?: (owner: string, repo: string, username: string) => Promise<{ permission?: string }>;
  };

/**
 * Admit one request through the owner gate. When blocked, posts the denial
 * note once and returns denied without calling `admit` (so the collaborator
 * write-access lookup is never used as a fallback). When open, runs `admit`
 * and returns its verdict. Never throws for owner failures.
 */
export async function admitWithOwnerGate(opts: {
  api: OwnerAdmissionApi | undefined;
  owner: string;
  repo: string;
  index: number;
  botUsername: string;
  load: OwnerLoad;
  required: boolean;
  admit: () => Promise<{ admitted: boolean }> | { admitted: boolean };
  log?: (message: string) => void;
}): Promise<{ admitted: boolean; deniedByOwner: boolean; notePosted: boolean }> {
  const decision = decideOwnerAdmission(opts.owner, opts.load, opts.required);
  if (!decision.denied) {
    const verdict = await opts.admit();
    return { admitted: verdict.admitted, deniedByOwner: false, notePosted: false };
  }
  const posted = await postOwnerDenialNoteOnce(
    opts.api,
    opts.owner,
    opts.repo,
    opts.index,
    opts.botUsername,
    decision.note ?? ownerDenialNoteBody(opts.owner, opts.load, opts.required),
    opts.log
  );
  opts.log?.(
    `owner admission denied for ${opts.owner}/${opts.repo}#${opts.index}: ${ownerDenialLogCause(opts.owner, opts.load, opts.required)}`
  );
  return { admitted: false, deniedByOwner: true, notePosted: posted.posted };
}

/**
 * Automerge-label admission through the owner gate: a blocked owner admits
 * no label (no schedule, forced schedule, restore, or re-arm). Posts the
 * denial note once. When open, runs `admit`.
 */
export async function admitAutomergeLabelWithOwnerGate(opts: {
  api: OwnerAdmissionApi | undefined;
  owner: string;
  repo: string;
  prNumber: number;
  botUsername: string;
  load: OwnerLoad;
  required: boolean;
  admit: () => Promise<{ admitted: boolean }> | { admitted: boolean };
  log?: (message: string) => void;
}): Promise<{ admitted: boolean; deniedByOwner: boolean; notePosted: boolean }> {
  const decision = decideOwnerAdmission(opts.owner, opts.load, opts.required);
  if (!decision.denied) {
    const verdict = await opts.admit();
    return { admitted: verdict.admitted, deniedByOwner: false, notePosted: false };
  }
  const posted = await postOwnerDenialNoteOnce(
    opts.api,
    opts.owner,
    opts.repo,
    opts.prNumber,
    opts.botUsername,
    decision.note ?? ownerDenialNoteBody(opts.owner, opts.load, opts.required),
    opts.log
  );
  opts.log?.(
    `owner automerge denied for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${ownerDenialLogCause(opts.owner, opts.load, opts.required)}`
  );
  return { admitted: false, deniedByOwner: true, notePosted: posted.posted };
}

/**
 * Cancel a Jumi-owned schedule for a blocked or policy-file pull. A failed
 * cancel is logged and tried again on the next event (the caller simply
 * calls again). Never throws.
 */
export async function cancelOwnedScheduleForBlockedPull(
  api: CancelApi | undefined,
  owner: string,
  repo: string,
  prNumber: number,
  log?: (message: string) => void
): Promise<{ cancelled: boolean; failed: boolean }> {
  if (!api || typeof api.cancelAutoMerge !== "function") return { cancelled: false, failed: false };
  try {
    const cancelled = await api.cancelAutoMerge(owner, repo, prNumber);
    return { cancelled, failed: false };
  } catch (err) {
    log?.(`owner automerge cancel failed for ${owner}/${repo}#${prNumber}: ${errorMessage(err)}`);
    return { cancelled: false, failed: true };
  }
}
