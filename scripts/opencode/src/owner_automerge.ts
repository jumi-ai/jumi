/**
 * Owner + policy-file gate for automerge (#1028).
 *
 * Keeps `automerge.ts` small (file-size ratchet): schedule, restore, and
 * label paths call these helpers instead of inlining the gate. Helpers do
 * the forge cancel; callers post the sticky notes with their own markers
 * (no import cycle with `automerge.ts`).
 */

import {
  cancelOwnedScheduleForBlockedPull,
  decideOwnerAutomergeGate,
  isOwnerConfigRepo,
  loadOwnerSettings,
  type OwnerLoad,
  ownerDenialLogCause,
  postOwnerDenialNoteOnce,
} from "./owner_gate.ts";
import { isOwnerRequired, parseRequiredOwners, type OwnerPolicy } from "./owner_settings.ts";
import { REPO_SETTINGS_PATH } from "./repo_settings.ts";

type GateApi = {
  getRepo?: (owner: string, repo: string) => Promise<{ default_branch?: string }>;
  getRepoFile?: (
    owner: string,
    repo: string,
    path: string,
    ref: string
  ) => Promise<{ found: boolean; content?: string }>;
  cancelAutoMerge?: (owner: string, repo: string, index: number) => Promise<boolean>;
  findStickyIssueComment?: (
    owner: string,
    repo: string,
    index: number,
    username: string,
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

interface ScheduleGateResult {
  denied: boolean;
  /** Owner note body when blocked (caller posts it once). */
  ownerNote?: string;
  /** Policy kind for the caller's legacy note mapping. */
  policyKind?: "owner-config" | "settings-touch";
}

function isRenameAway(
  files: ReadonlyArray<{ filename?: unknown; previous_filename?: unknown; previousFilename?: unknown }>
): boolean {
  for (const file of files) {
    const prev =
      typeof file.previous_filename === "string"
        ? file.previous_filename
        : typeof file.previousFilename === "string"
          ? file.previousFilename
          : undefined;
    if (
      typeof prev === "string" &&
      prev.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\//, "") === REPO_SETTINGS_PATH
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a missing owner file blocks admission and automerge.
 *
 * Fail closed: an explicit `ownerRequired` wins; otherwise an explicit
 * `ownerPolicy` (deployment allowlist) decides; otherwise the
 * `JUMI_CONFIG_REQUIRED_OWNERS` deployment list decides. Missing for a
 * non-required owner changes nothing either way.
 */
function resolveGateRequired(
  owner: string,
  ownerRequired: boolean | undefined,
  ownerPolicy: OwnerPolicy | undefined
): boolean {
  if (ownerRequired !== undefined) return ownerRequired;
  if (ownerPolicy) return isOwnerRequired(owner, ownerPolicy);
  return isOwnerRequired(owner, parseRequiredOwners());
}

/**
 * Schedule-path gate: the owner file is always loaded (fail closed), then
 * owner denial wins over the owner-config/rename policy half.
 * Legacy unreadable / plain `.jumi.yml` stays in the caller untouched.
 * Returns denied with notes/cancel already handled except sticky posting.
 * Never throws.
 */
async function checkScheduleOwnerGate(opts: {
  api: GateApi;
  owner: string;
  repo: string;
  prNumber: number;
  files: ReadonlyArray<{ filename: string; previous_filename?: string; status?: string }>;
  ownerLoad?: OwnerLoad;
  ownerRequired?: boolean;
  ownerPolicy?: OwnerPolicy;
  log?: (message: string) => void;
}): Promise<ScheduleGateResult> {
  const load: OwnerLoad = opts.ownerLoad ?? (await loadOwnerSettings(opts.api, opts.owner, { log: opts.log }));
  const required = resolveGateRequired(opts.owner, opts.ownerRequired, opts.ownerPolicy);
  const gate = decideOwnerAutomergeGate({
    owner: opts.owner,
    repo: opts.repo,
    load,
    required,
    files: opts.files as Array<{ filename: string; previous_filename?: string }>,
    filesUnreadable: false,
  });
  if (gate.denySchedule && gate.note) {
    opts.log?.(
      `automerge owner denied for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${ownerDenialLogCause(opts.owner, load, required)}`
    );
    await cancelOwnedScheduleForBlockedPull(opts.api, opts.owner, opts.repo, opts.prNumber, opts.log);
    return { denied: true, ownerNote: gate.note };
  }
  if (gate.denySchedule) {
    await cancelOwnedScheduleForBlockedPull(opts.api, opts.owner, opts.repo, opts.prNumber, opts.log);
    if (isOwnerConfigRepo(opts.owner, opts.repo)) return { denied: true, policyKind: "owner-config" };
    return { denied: true, policyKind: "settings-touch" };
  }
  if (isOwnerConfigRepo(opts.owner, opts.repo)) {
    await cancelOwnedScheduleForBlockedPull(opts.api, opts.owner, opts.repo, opts.prNumber, opts.log);
    return { denied: true, policyKind: "owner-config" };
  }
  if (isRenameAway(opts.files)) {
    await cancelOwnedScheduleForBlockedPull(opts.api, opts.owner, opts.repo, opts.prNumber, opts.log);
    return { denied: true, policyKind: "settings-touch" };
  }
  return { denied: false };
}

/**
 * Restore-path gate: the owner file is always loaded (fail closed), then
 * the owner-config/rename policy half. Cancels a Jumi-owned schedule when
 * denied. Never throws.
 */
async function checkRestoreOwnerGate(opts: {
  api: GateApi;
  owner: string;
  repo: string;
  prNumber: number;
  files: ReadonlyArray<{ filename: string; previous_filename?: string; status?: string }>;
  ownerLoad?: OwnerLoad;
  ownerRequired?: boolean;
  ownerPolicy?: OwnerPolicy;
  log?: (message: string) => void;
}): Promise<{ denied: boolean; ownerNote?: string; policyDenied: boolean }> {
  const load: OwnerLoad = opts.ownerLoad ?? (await loadOwnerSettings(opts.api, opts.owner, { log: opts.log }));
  const required = resolveGateRequired(opts.owner, opts.ownerRequired, opts.ownerPolicy);
  // Owner half only (`files: []` never triggers the policy half, so deny
  // means owner-blocked): policy pulls stay with the caller, which posts
  // its own settings-touch notes below.
  const gate = decideOwnerAutomergeGate({
    owner: opts.owner,
    repo: opts.repo,
    load,
    required,
    files: [],
    filesUnreadable: false,
  });
  if (gate.denySchedule) {
    await cancelOwnedScheduleForBlockedPull(opts.api, opts.owner, opts.repo, opts.prNumber, opts.log);
    if (gate.note) {
      opts.log?.(
        `automerge owner denied for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${ownerDenialLogCause(opts.owner, load, required)}`
      );
      return { denied: true, ownerNote: gate.note, policyDenied: false };
    }
    return { denied: true, policyDenied: true };
  }
  if (isOwnerConfigRepo(opts.owner, opts.repo) || isRenameAway(opts.files)) {
    await cancelOwnedScheduleForBlockedPull(opts.api, opts.owner, opts.repo, opts.prNumber, opts.log);
    return { denied: true, policyDenied: true };
  }
  return { denied: false, policyDenied: false };
}

/**
 * Label-path owner check: the owner file is always loaded (fail closed;
 * no pull file reads on this path). Cancels (or defers) when blocked.
 */
async function checkLabelOwnerGate(opts: {
  api: GateApi;
  owner: string;
  repo: string;
  prNumber: number;
  ownerLoad?: OwnerLoad;
  ownerRequired?: boolean;
  ownerPolicy?: OwnerPolicy;
  log?: (message: string) => void;
}): Promise<{ denied: boolean; ownerNote?: string; state?: string }> {
  const load: OwnerLoad = opts.ownerLoad ?? (await loadOwnerSettings(opts.api, opts.owner, { log: opts.log }));
  const required = resolveGateRequired(opts.owner, opts.ownerRequired, opts.ownerPolicy);
  const gate = decideOwnerAutomergeGate({
    owner: opts.owner,
    repo: opts.repo,
    load,
    required,
    files: [],
    filesUnreadable: false,
  });
  // `files: []` never triggers the policy half, so deny means owner-blocked.
  if (!gate.denySchedule || !gate.note) return { denied: false };
  opts.log?.(
    `automerge owner denied for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${ownerDenialLogCause(opts.owner, load, required)}`
  );
  await cancelOwnedScheduleForBlockedPull(opts.api, opts.owner, opts.repo, opts.prNumber, opts.log);
  return { denied: true, ownerNote: gate.note, state: load.state };
}

/** Note bodies for policy-file pulls (shared so `automerge.ts` stays small). */
function ownerConfigNoteBody(): string {
  return (
    `Jumi did not schedule auto-merge on this pull request because it is in the owner settings repository. ` +
    `A person needs to merge once reviews and CI are green.`
  );
}

function touchedSettingsNoteBody(): string {
  return (
    `Jumi did not schedule auto-merge on this pull request because it changes the repository settings file ` +
    `\`${REPO_SETTINGS_PATH}\`. Turning auto-merge on, and every later settings change, takes a person's merge.`
  );
}

type GateInput = { ownerLoad?: OwnerLoad; ownerRequired?: boolean; ownerPolicy?: OwnerPolicy };

/** Schedule-path gate with notes handled; true means the caller returns unscheduled. */
export async function applyScheduleOwnerGate(opts: {
  api: GateApi;
  owner: string;
  repo: string;
  prNumber: number;
  botUsername: string;
  files: ReadonlyArray<{ filename: string; previous_filename?: string; status?: string }>;
  gate: GateInput;
  log?: (message: string) => void;
  postAutoNote: (body: string) => Promise<unknown>;
}): Promise<boolean> {
  const gate = await checkScheduleOwnerGate({ ...opts, ...opts.gate });
  if (!gate.denied) return false;
  if (gate.ownerNote)
    await postOwnerDenialNoteOnce(
      opts.api,
      opts.owner,
      opts.repo,
      opts.prNumber,
      opts.botUsername,
      gate.ownerNote,
      opts.log
    );
  else if (gate.policyKind === "owner-config") await opts.postAutoNote(ownerConfigNoteBody());
  else await opts.postAutoNote(touchedSettingsNoteBody());
  return true;
}

/** Restore-path gate with the owner note handled; true means the caller returns. */
async function applyRestoreOwnerGate(opts: {
  api: GateApi;
  owner: string;
  repo: string;
  prNumber: number;
  botUsername: string;
  files: ReadonlyArray<{ filename: string; previous_filename?: string; status?: string }>;
  gate: GateInput;
  log?: (message: string) => void;
}): Promise<boolean> {
  const gate = await checkRestoreOwnerGate({ ...opts, ...opts.gate });
  if (!gate.denied) return false;
  if (gate.ownerNote)
    await postOwnerDenialNoteOnce(
      opts.api,
      opts.owner,
      opts.repo,
      opts.prNumber,
      opts.botUsername,
      gate.ownerNote,
      opts.log
    );
  return true;
}

/** Restore-path file gates (unreadable files plus the owner restore gate). With unreadable pull files Jumi restores nothing, but a blocked pull still cancels on the next event with the one owner-denial note, and any other pull still cancels so an unreadable file list keeps no schedule. The label gate runs first so a blocked pull cancels exactly once (inside the gate); otherwise the unreadable-files cancel applies. With readable files the owner restore gate applies. Returns true when the caller must return without restoring. Never throws. */
export async function applyRestoreFileGates(opts: {
  api: GateApi;
  owner: string;
  repo: string;
  prNumber: number;
  botUsername: string;
  files: ReadonlyArray<{ filename: string; previous_filename?: string; status?: string }> | undefined;
  gate: GateInput;
  log?: (message: string) => void;
}): Promise<boolean> {
  if (opts.files === undefined) {
    const labelGate = await applyLabelOwnerGate({
      api: opts.api,
      owner: opts.owner,
      repo: opts.repo,
      prNumber: opts.prNumber,
      botUsername: opts.botUsername,
      gate: opts.gate,
      deferCancel: true,
      log: opts.log,
    });
    if (!labelGate) {
      await cancelForUnreadableFiles(opts.api, opts.owner, opts.repo, opts.prNumber, opts.log);
    }
    return true;
  }
  return applyRestoreOwnerGate({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    prNumber: opts.prNumber,
    botUsername: opts.botUsername,
    files: opts.files,
    gate: opts.gate,
    log: opts.log,
  });
}

/** Label-path gate with note + cancel handled; null means not denied. */
export async function applyLabelOwnerGate(opts: {
  api: GateApi;
  owner: string;
  repo: string;
  prNumber: number;
  botUsername: string;
  gate: GateInput;
  deferCancel?: boolean;
  log?: (message: string) => void;
}): Promise<null | { action: "cancel-deferred" | "none" }> {
  const gate = await checkLabelOwnerGate({ ...opts, ...opts.gate });
  if (!gate.denied) return null;
  if (gate.ownerNote)
    await postOwnerDenialNoteOnce(
      opts.api,
      opts.owner,
      opts.repo,
      opts.prNumber,
      opts.botUsername,
      gate.ownerNote,
      opts.log
    );
  if (!opts.deferCancel)
    await cancelOwnedScheduleForBlockedPull(opts.api, opts.owner, opts.repo, opts.prNumber, opts.log);
  else opts.log?.(`automerge label change deferred for ${opts.owner}/${opts.repo}#${opts.prNumber}: cancel-deferred`);
  return { action: opts.deferCancel ? "cancel-deferred" : "none" };
}

/**
 * Cancel for unreadable pull files, whatever the owner state: a pull whose
 * changed-file list cannot be read keeps no Jumi-owned schedule. Fail
 * closed (no opt-in): callers pass no owner fields on this path and the
 * cancel must still happen. Never throws.
 */
export async function cancelForUnreadableFiles(
  api: GateApi,
  owner: string,
  repo: string,
  prNumber: number,
  log?: (message: string) => void
): Promise<void> {
  await cancelOwnedScheduleForBlockedPull(api, owner, repo, prNumber, log);
}

/** @deprecated Use {@link cancelForUnreadableFiles} (fail closed, no gate needed). */
export async function cancelForUnreadableFilesWhenOptedIn(
  api: GateApi,
  owner: string,
  repo: string,
  prNumber: number,
  _gate: GateInput,
  log?: (message: string) => void
): Promise<void> {
  await cancelForUnreadableFiles(api, owner, repo, prNumber, log);
}
