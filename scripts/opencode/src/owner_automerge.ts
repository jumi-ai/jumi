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
  isOwnerRequired,
  loadOwnerSettings,
  type OwnerLoad,
  type OwnerPolicy,
} from "./owner_settings.ts";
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
};

export interface ScheduleGateResult {
  denied: boolean;
  /** Owner note body when blocked (caller posts it once). */
  ownerNote?: string;
  /** Policy kind for the caller's legacy note mapping. */
  policyKind?: "owner-config" | "settings-touch";
}

function isRenameAway(files: ReadonlyArray<{ filename?: unknown; previous_filename?: unknown; previousFilename?: unknown }>): boolean {
  for (const file of files) {
    const prev =
      typeof file.previous_filename === "string"
        ? file.previous_filename
        : typeof file.previousFilename === "string"
          ? file.previousFilename
          : undefined;
    if (typeof prev === "string" && prev.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\//, "") === REPO_SETTINGS_PATH) {
      return true;
    }
  }
  return false;
}

/**
 * Schedule-path gate for new cases only (owner + owner-config + rename).
 * Legacy unreadable / plain `.jumi.yml` stays in the caller untouched.
 * Returns denied with notes/cancel already handled except sticky posting.
 * Never throws.
 */
export async function checkScheduleOwnerGate(opts: {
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
  const hasOptIn = opts.ownerLoad !== undefined || opts.ownerRequired !== undefined || opts.ownerPolicy !== undefined;
  if (hasOptIn) {
    const load: OwnerLoad =
      opts.ownerLoad ?? (await loadOwnerSettings(opts.api, opts.owner, { log: opts.log }));
    const required =
      opts.ownerRequired ?? (opts.ownerPolicy ? isOwnerRequired(opts.owner, opts.ownerPolicy) : false);
    const gate = decideOwnerAutomergeGate({
      owner: opts.owner,
      repo: opts.repo,
      load,
      required,
      files: opts.files as Array<{ filename: string; previous_filename?: string }>,
      filesUnreadable: false,
    });
    if (gate.denySchedule && gate.note) {
      opts.log?.(`automerge owner denied for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${load.state}`);
      await cancelOwnedScheduleForBlockedPull(opts.api, opts.owner, opts.repo, opts.prNumber, opts.log);
      return { denied: true, ownerNote: gate.note };
    }
    if (gate.denySchedule) {
      await cancelOwnedScheduleForBlockedPull(opts.api, opts.owner, opts.repo, opts.prNumber, opts.log);
      if (isOwnerConfigRepo(opts.owner, opts.repo)) return { denied: true, policyKind: "owner-config" };
      return { denied: true, policyKind: "settings-touch" };
    }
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
 * Restore-path gate (owner only when opted in; policy rename/config always).
 * Cancels a Jumi-owned schedule when denied. Never throws.
 */
export async function checkRestoreOwnerGate(opts: {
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
  const hasOptIn = opts.ownerLoad !== undefined || opts.ownerRequired !== undefined || opts.ownerPolicy !== undefined;
  if (hasOptIn) {
    const load: OwnerLoad =
      opts.ownerLoad ?? (await loadOwnerSettings(opts.api, opts.owner, { log: opts.log }));
    const required =
      opts.ownerRequired ?? (opts.ownerPolicy ? isOwnerRequired(opts.owner, opts.ownerPolicy) : false);
    const gate = decideOwnerAutomergeGate({
      owner: opts.owner,
      repo: opts.repo,
      load,
      required,
      files: opts.files as Array<{ filename: string; previous_filename?: string }>,
      filesUnreadable: false,
    });
    if (gate.denySchedule) {
      await cancelOwnedScheduleForBlockedPull(opts.api, opts.owner, opts.repo, opts.prNumber, opts.log);
      if (gate.note) {
        opts.log?.(`automerge owner denied for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${load.state}`);
        return { denied: true, ownerNote: gate.note, policyDenied: false };
      }
      return { denied: true, policyDenied: true };
    }
    return { denied: false, policyDenied: false };
  }
  if (isOwnerConfigRepo(opts.owner, opts.repo) || isRenameAway(opts.files)) {
    await cancelOwnedScheduleForBlockedPull(opts.api, opts.owner, opts.repo, opts.prNumber, opts.log);
    return { denied: true, policyDenied: true };
  }
  return { denied: false, policyDenied: false };
}

/**
 * Label-path owner check (no file reads). Cancels (or defers) when blocked.
 */
export async function checkLabelOwnerGate(opts: {
  api: GateApi;
  owner: string;
  repo: string;
  prNumber: number;
  ownerLoad?: OwnerLoad;
  ownerRequired?: boolean;
  ownerPolicy?: OwnerPolicy;
  log?: (message: string) => void;
}): Promise<{ denied: boolean; ownerNote?: string; state?: string }> {
  const hasOptIn = opts.ownerLoad !== undefined || opts.ownerRequired !== undefined || opts.ownerPolicy !== undefined;
  if (!hasOptIn) return { denied: false };
  const load: OwnerLoad = opts.ownerLoad ?? (await loadOwnerSettings(opts.api, opts.owner, { log: opts.log }));
  const required = opts.ownerRequired ?? (opts.ownerPolicy ? isOwnerRequired(opts.owner, opts.ownerPolicy) : false);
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
  opts.log?.(`automerge owner denied for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${load.state}`);
  await cancelOwnedScheduleForBlockedPull(opts.api, opts.owner, opts.repo, opts.prNumber, opts.log);
  return { denied: true, ownerNote: gate.note, state: load.state };
}
