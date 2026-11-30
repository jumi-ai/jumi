/**
 * Owner settings file (`<owner>/.jumi` repository, `.jumi.yml` at its root).
 *
 * Slice #1028: deny admission and automerge when the owner file is invalid
 * or unreadable (including missing for a required owner). Inheriting values
 * from the owner file is out of scope; this module only decides whether the
 * owner state blocks new work and merges.
 */

import { isNotFoundError } from "./forge_errors.ts";
import { parseRepoSettingsText, REPO_SETTINGS_PATH } from "./repo_settings.ts";
import { upsertStickyComment } from "./sticky_comment.ts";
import { errorMessage } from "./util/error.ts";

/** Owner-level defaults repository: `<owner>/.jumi` holds the owner `.jumi.yml`. */
export const OWNER_SETTINGS_REPO = ".jumi";

/** Alias some forges use for the owner config repository. */
export const OWNER_SETTINGS_REPO_ALIAS = "jumi-config";

/** Owner file name: same `.jumi.yml`, read from the owner repo's default branch. */
export const OWNER_SETTINGS_PATH = REPO_SETTINGS_PATH;

/** Sticky marker for the one owner-denial note per issue/pull. */
export const OWNER_NOTE_MARKER = "<!-- jumi-owner-settings -->";

/**
 * Repository-only keys: read only from the repository file. The owner file
 * must not set them; an owner file that does is invalid.
 */
export const OWNER_FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "setup",
  "verify",
  "conflict_regenerate",
  "review_exclude",
]);

export type OwnerState = "valid" | "invalid" | "unreadable" | "missing";

export interface OwnerLoad {
  state: OwnerState;
  /** Parser error for `invalid`, read error for `unreadable`. */
  error?: string;
  /** Owner repo that supplied the file (`.jumi` preferred, `jumi-config` fallback). */
  ownerRepo?: string;
  /** Ref the file was read at. */
  ref?: string;
}

export type OwnerFileApi = {
  getRepo?: (owner: string, repo: string) => Promise<{ default_branch?: string }>;
  getRepoFile?: (
    owner: string,
    repo: string,
    path: string,
    ref: string
  ) => Promise<{ found: boolean; content?: string }>;
};

export interface OwnerPolicy {
  giteaUrl?: string;
  allowedOrgs: readonly string[];
  allowedRepos: readonly string[];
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
 * Whether `owner` is a required owner: Jumi is configured to serve it
 * (allowlisted org or an allowlisted `owner/repo`). A missing owner file for
 * a required owner blocks like invalid/unreadable; missing for anyone else
 * changes nothing.
 */
export function isOwnerRequired(owner: string, policy: OwnerPolicy | undefined | null): boolean {
  if (!policy) return false;
  const needle = owner.toLowerCase();
  if (policy.allowedOrgs.some((entry) => entry.trim().toLowerCase() === needle || entry.trim() === "*")) return true;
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

/**
 * Load the owner file. Tries `<owner>/.jumi` then `<owner>/jumi-config`;
 * the first repo that exists wins. Missing repos / missing files resolve to
 * `{state:"missing"}`; reads that fail for another reason resolve to
 * `{state:"unreadable"}`. Never throws.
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

/** Human cause for the denial note. Names the owner file. */
export function ownerDenialCause(owner: string, load: OwnerLoad, required: boolean): string {
  const display = ownerDisplayName(owner, load.ownerRepo ?? OWNER_SETTINGS_REPO);
  if (load.state === "invalid") {
    return `owner settings file "${display}" is invalid${load.error ? `: ${load.error}` : ""}`;
  }
  if (load.state === "unreadable") {
    return `owner settings file "${display}" could not be read${load.error ? `: ${load.error}` : ""}`;
  }
  if (load.state === "missing" && required) {
    return `owner settings file "${display}" is missing for required owner "${owner}"`;
  }
  return `owner settings file "${display}" is not usable`;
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
    const names = [normalizePolicyPath(file.filename), normalizePolicyPath(file.previous_filename), normalizePolicyPath(file.previousFilename)];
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
  const policy = decidePolicyFilePull({ owner: opts.owner, repo: opts.repo, files: opts.files, filesUnreadable: opts.filesUnreadable });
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
    getCollaboratorPermission?: (
      owner: string,
      repo: string,
      username: string
    ) => Promise<{ permission?: string }>;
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
    `owner admission denied for ${opts.owner}/${opts.repo}#${opts.index}: ${ownerDenialCause(opts.owner, opts.load, opts.required)}`
  );
  return { admitted: false, deniedByOwner: true, notePosted: posted.posted };
}

/**
 * Load the owner state and admit one request. Convenience for router call
 * sites with a fake forge in tests and the real forge in production.
 * `required` may be a boolean or derived via `isOwnerRequired`.
 */
export async function loadAndAdmitWithOwnerGate(opts: {
  api: OwnerAdmissionApi | undefined;
  owner: string;
  repo: string;
  index: number;
  botUsername: string;
  required: boolean;
  ownerLoad?: OwnerLoad;
  admit: () => Promise<{ admitted: boolean }> | { admitted: boolean };
  log?: (message: string) => void;
}): Promise<{ admitted: boolean; deniedByOwner: boolean; notePosted: boolean; load: OwnerLoad }> {
  const load = opts.ownerLoad ?? (await loadOwnerSettings(opts.api, opts.owner, { log: opts.log }));
  const result = await admitWithOwnerGate({ ...opts, load });
  return { ...result, load };
}

/**
 * Steering gate for comment/review follow-ups: when the owner blocks, post
 * the denial note once and refuse without calling `admit` (so the
 * collaborator write-access lookup never runs). When open, runs `admit`.
 * Unrelated webhooks get no comment because callers only invoke this for
 * refused pickup/takeover/steering/schedule requests.
 */
export async function steerWithOwnerGate(opts: {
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
  return admitWithOwnerGate(opts);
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
    `owner automerge denied for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${ownerDenialCause(opts.owner, opts.load, opts.required)}`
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
