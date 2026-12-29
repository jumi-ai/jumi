/**
 * Owner admission/automerge gate (#1028).
 *
 * Split from `owner_settings.ts` for the file-size ratchet: denies
 * admission and automerge when the owner file is invalid or unreadable
 * (including missing for a required owner), plus policy-file pulls.
 * `owner_settings.ts` keeps the #1026 snapshot layer; this module keeps
 * the #1028 gate. No import cycle: this module imports base symbols from
 * `owner_settings.ts` and never the reverse.
 */

import { isNotFoundError } from "./forge_errors.ts";
import {
  isOwnerRequired,
  OWNER_SETTINGS_PATH,
  OWNER_SETTINGS_REPO,
  OWNER_SETTINGS_REPO_ALIAS,
  OWNER_SETTINGS_REPOS,
  type OwnerFileApi,
  type OwnerPolicy,
  parseOwnerSettingsText,
  parseRequiredOwners,
  withOwnerRetry,
} from "./owner_settings.ts";
import { upsertStickyComment } from "./sticky_comment.ts";
import { errorMessage } from "./util/error.ts";

/** Sticky marker for the one owner-denial note per issue/pull. */
export const OWNER_NOTE_MARKER = "<!-- jumi-owner-settings -->";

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
/** Pre-resolved owner gate fields threaded through automerge inputs (#1028; #1123 env-only). */
export interface OwnerGateInput {
  ownerLoad?: OwnerLoad;
  /** Explicit required flag; wins over `JUMI_CONFIG_REQUIRED_OWNERS` (allowlist never decides). */
  ownerRequired?: boolean;
  /** Legacy allowlist field; ignored for the required-owner decision. */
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
function ownerDisplayName(owner: string, ownerRepo: string): string {
  return `${owner}/${ownerRepo}/${OWNER_SETTINGS_PATH}`;
}

/**
 * Load the owner file for the #1028 gate. Tries `<owner>/.jumi` then
 * `<owner>/jumi-config` (`.jumi` wins); a clean file miss on the winner
 * falls through to the alias, matching the denial loader
 * (`loadOwnerState` in `owner_denial.ts`). A present-but-blank file or
 * an invalid file denies immediately without consulting the alias. Missing
 * repos / missing files resolve to `{state:"missing"}`; reads that fail
 * for another reason resolve to `{state:"unreadable"}`. Never throws.
 */
export async function loadOwnerSettings(
  api: OwnerFileApi | undefined,
  owner: string,
  opts?: { ownerRepo?: string; ref?: string; log?: (message: string) => void }
): Promise<OwnerLoad> {
  const log = opts?.log ?? (() => undefined);
  if (!api || typeof api.getRepoFile !== "function") return { state: "missing" };
  const candidates = opts?.ownerRepo ? [opts.ownerRepo] : [...OWNER_SETTINGS_REPOS];
  const pinnedRef = opts?.ref?.trim() ? (opts.ref as string).trim() : undefined;
  // A pinned ref is tried on every candidate (`.jumi` wins, alias fallback).
  if (pinnedRef) {
    let sawUnreadable: { error: string } | undefined;
    for (const candidate of candidates) {
      let file: { found: boolean; content?: string };
      try {
        file = await withOwnerRetry(() =>
          (api.getRepoFile as NonNullable<OwnerFileApi["getRepoFile"]>)(
            owner,
            candidate,
            OWNER_SETTINGS_PATH,
            pinnedRef
          )
        );
      } catch (err) {
        if (isNotFoundError(err)) continue;
        log(`owner settings unreadable for ${owner}: ${errorMessage(err)}`);
        // A 404-like read for one candidate may still resolve via the alias.
        // Any other failure is unreadable. Remember it in case the alias misses.
        sawUnreadable = { error: errorMessage(err) };
        continue;
      }
      if (file.found !== true) continue;
      if (typeof file.content !== "string" || file.content.trim() === "") {
        const msg = `owner file has no content for ${owner}/${candidate}@${pinnedRef}`;
        log(`owner settings unreadable for ${owner}: ${msg}`);
        return { state: "unreadable", error: msg, ownerRepo: candidate, ref: pinnedRef };
      }
      const parsed = parseOwnerSettingsText(file.content);
      if (!parsed.ok) {
        return { state: "invalid", error: parsed.error, ownerRepo: candidate, ref: pinnedRef };
      }
      return { state: "valid", ownerRepo: candidate, ref: pinnedRef };
    }
    if (sawUnreadable) return { state: "unreadable", error: sawUnreadable.error };
    return { state: "missing" };
  }
  if (typeof api.getRepo !== "function") return { state: "missing" };
  // Unpinned: resolve each candidate's default branch in preference order so
  // a winner repo without the file still falls through to the alias with the
  // alias's own branch. Mirrors `loadOwnerState` in `owner_denial.ts`
  // (fail-closed): a clean file miss falls through, blank/invalid denies
  // without consulting the alias, and transient reads get one retry.
  let sawUnreadable: { error: string } | undefined;
  for (const candidate of candidates) {
    let branch: string | undefined;
    try {
      const info = await withOwnerRetry(() => (api.getRepo as NonNullable<OwnerFileApi["getRepo"]>)(owner, candidate));
      branch = info?.default_branch?.trim() ? (info.default_branch as string).trim() : undefined;
    } catch (err) {
      if (isNotFoundError(err)) continue;
      log(`owner settings unreadable for ${owner}: ${errorMessage(err)}`);
      return { state: "unreadable", error: errorMessage(err) };
    }
    if (!branch) {
      // Repo exists but names no branch: deny like the denial loader
      // instead of failing open as missing.
      const msg = `default branch for ${owner}/${candidate} cannot be resolved`;
      log(`owner settings unreadable for ${owner}: ${msg}`);
      return { state: "unreadable", error: msg };
    }
    let file: { found: boolean; content?: string };
    try {
      file = await withOwnerRetry(() =>
        (api.getRepoFile as NonNullable<OwnerFileApi["getRepoFile"]>)(
          owner,
          candidate,
          OWNER_SETTINGS_PATH,
          branch as string
        )
      );
    } catch (err) {
      if (isNotFoundError(err)) continue;
      log(`owner settings unreadable for ${owner}: ${errorMessage(err)}`);
      sawUnreadable = { error: errorMessage(err) };
      continue;
    }
    if (file.found !== true) continue;
    if (typeof file.content !== "string" || file.content.trim() === "") {
      const msg = `owner file has no content for ${owner}/${candidate}@${branch}`;
      log(`owner settings unreadable for ${owner}: ${msg}`);
      return { state: "unreadable", error: msg, ownerRepo: candidate, ref: branch };
    }
    const parsed = parseOwnerSettingsText(file.content);
    if (!parsed.ok) {
      return { state: "invalid", error: parsed.error, ownerRepo: candidate, ref: branch };
    }
    return { state: "valid", ownerRepo: candidate, ref: branch };
  }
  if (sawUnreadable) return { state: "unreadable", error: sawUnreadable.error };
  return { state: "missing" };
}

/**
 * Shared required-owner resolution for every #1028 gate (#1123: env list only).
 *
 * An explicit `ownerRequired` wins where the caller supplies one;
 * otherwise the `JUMI_CONFIG_REQUIRED_OWNERS` deployment list decides.
 * The deployment allowlist (`ownerPolicy`) never decides: it only decides
 * which repositories the factory serves. Missing for a non-required owner
 * changes nothing either way.
 */
export function resolveOwnerGateRequired(
  owner: string,
  ownerRequired: boolean | undefined,
  ownerPolicy: OwnerPolicy | undefined
): boolean {
  if (ownerRequired !== undefined) return ownerRequired;
  // Legacy allowlist parameter: ignored so allowlisted owners are not
  // required unless the env list names them. Kept in the signature so
  // existing callers keep compiling.
  void ownerPolicy;
  return isOwnerRequired(owner, parseRequiredOwners());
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

export function normalizePolicyPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/\\/g, "/");
  if (!trimmed) return undefined;
  // `filename` values are repository-relative; strip a leading `./` or `/`.
  // A path that is empty after stripping is no usable path.
  const withoutDot = trimmed.startsWith("./") ? trimmed.slice(2) : trimmed;
  const withoutSlash = withoutDot.startsWith("/") ? withoutDot.slice(1) : withoutDot;
  return withoutSlash === "" ? undefined : withoutSlash;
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
