import { type AutomergeApi, cancelAutomergeScheduleOutcome, isAutomergeRepo } from "./automerge_decision.ts";
import { classifyAutomergeFileEvidence } from "./automerge_file_evidence.ts";
import { excludedFilenames } from "./automerge_label_admission.ts";
import type { ForgeKind } from "./forge.ts";
import { forgeCapabilities } from "./forge_capabilities.ts";
import {
  isOwnerBlocked,
  isOwnerConfigRepo,
  loadOwnerSettings,
  type OwnerGateInput,
  ownerDenialLogCause,
  ownerDenialNoteBody,
  postOwnerDenialNoteOnce,
  resolveOwnerGateRequired,
} from "./owner_gate.ts";
import { fallbackPolicyDeployment, resolveRepoPolicy } from "./repo_policy.ts";
import { isRepoUnreadableMergedLoad, REPO_SETTINGS_PATH } from "./repo_settings.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Cancellation-only post-push file-policy check for Pi follow-up and
 * conflict publication (jumi#1596).
 *
 * The legacy follow-up/conflict push goes through `ensureAutomergeAfterPush`,
 * which restores schedules too. Pi publication keeps the push guards, first
 * publication and legacy/strict-refresh paths untouched, so this module
 * carries only the cancellation half of those post-push file checks: it never
 * schedules, restores or retries a schedule and keeps no durable state. Every
 * eligible push reads fresh evidence; a later push evaluates again. Never
 * throws.
 */

/** Known file-policy vetoes that earn a reason-specific sticky on confirmed removal. */
type PiPushFileVeto = { kind: "owner-config" } | { kind: "settings" } | { kind: "excluded"; files: string[] };

export interface CancelAutomergeAfterPiPushInput extends OwnerGateInput {
  api: AutomergeApi;
  forgeKind: ForgeKind;
  owner: string;
  repo: string;
  prNumber: number;
  automergeRepos: readonly string[] | undefined;
  automergeEnabled?: boolean;
  trustedSenderLogins?: readonly string[];
  /**
   * Live PR detail read by the pre-push publication guard. GitHub maps a
   * non-null `auto_merge` to `autoMergeEnabled: true`; a missing or null
   * value returns silently. Gitea exposes no equivalent PR flag, so it
   * evaluates regardless.
   */
  livePr?: { autoMergeEnabled?: boolean } | undefined;
  botUsername: string;
  log?: (message: string) => void;
}

export interface CancelAutomergeForPiPushHooks {
  /** Post the automerge sticky for a known file veto the forge confirmed as removed. */
  postFileVetoNote: (veto: PiPushFileVeto) => Promise<void>;
}

type FreshFile = { filename?: unknown; previous_filename?: unknown; status?: unknown };

/** Fresh pull file list; undefined when missing or the read failed (including throws). */
async function readFreshPrFiles(
  api: AutomergeApi,
  owner: string,
  repo: string,
  prNumber: number,
  log: (message: string) => void
): Promise<FreshFile[] | undefined> {
  const list = api.getPRFiles;
  if (typeof list !== "function") {
    log(`automerge pull files unreadable for ${owner}/${repo}#${prNumber}: forge does not expose the pull file list`);
    return undefined;
  }
  let files: unknown;
  try {
    files = await list.call(api, owner, repo, prNumber);
  } catch (err) {
    log(`automerge pull files unreadable for ${owner}/${repo}#${prNumber}: ${errorMessage(err)}`);
    return undefined;
  }
  if (!Array.isArray(files)) {
    log(`automerge pull files unreadable for ${owner}/${repo}#${prNumber}: pull file list missing`);
    return undefined;
  }
  return files as FreshFile[];
}

/** Repository default branch for the exclusion policy; undefined when unknown. */
async function readDefaultBranch(
  api: AutomergeApi,
  owner: string,
  repo: string,
  prNumber: number,
  log: (message: string) => void
): Promise<string | undefined> {
  let info: { default_branch?: string } | undefined;
  try {
    const getRepo = api.getRepo;
    if (typeof getRepo !== "function") throw new Error("repository detail is not readable");
    info = await getRepo.call(api, owner, repo);
  } catch (err) {
    log(`automerge repo unreadable for ${owner}/${repo}#${prNumber}: ${errorMessage(err)}`);
    return undefined;
  }
  const branch = typeof info?.default_branch === "string" ? info.default_branch.trim() : "";
  if (!branch) {
    log(`automerge default branch unreadable for ${owner}/${repo}#${prNumber}: repository reports no default branch`);
    return undefined;
  }
  return branch;
}

async function runCancelAutomergeForPiPush(
  input: CancelAutomergeAfterPiPushInput,
  hooks: CancelAutomergeForPiPushHooks,
  log: (message: string) => void
): Promise<void> {
  const api = input.api;
  const { owner, repo, prNumber } = input;
  if (!(input.automergeEnabled ?? true)) return;
  if (!isAutomergeRepo(owner, repo, input.automergeRepos)) return;
  // Live guard read: GitHub maps a non-null `auto_merge` to `autoMergeEnabled`.
  // A missing or null value (unarmed, dropped, or refused schedule) returns
  // silently. Gitea exposes no equivalent PR flag, so it evaluates regardless.
  if (forgeCapabilities(input.forgeKind).readableAutoMergeSchedule && input.livePr?.autoMergeEnabled !== true) {
    return;
  }
  const cancel = () => cancelAutomergeScheduleOutcome(api, input.forgeKind, owner, repo, prNumber, log);
  // Priority 1: owner denial (preserves the owner note whether or not the
  // forge confirmed a removal).
  const load = input.ownerLoad ?? (await loadOwnerSettings(api, owner, { log }));
  const required = resolveOwnerGateRequired(owner, input.ownerRequired, input.ownerPolicy);
  if (isOwnerBlocked(load, required)) {
    log(`automerge owner denied for ${owner}/${repo}#${prNumber}: ${ownerDenialLogCause(owner, load, required)}`);
    await cancel();
    await postOwnerDenialNoteOnce(
      api,
      owner,
      repo,
      prNumber,
      input.botUsername,
      ownerDenialNoteBody(owner, load, required),
      log
    );
    return;
  }
  const cancelKnownVeto = async (veto: PiPushFileVeto): Promise<void> => {
    const outcome = await cancel();
    if (outcome === "removed") await hooks.postFileVetoNote(veto);
  };
  // Priority 2: the owner settings repository never carries a schedule.
  if (isOwnerConfigRepo(owner, repo)) {
    log(`automerge file veto for ${owner}/${repo}#${prNumber}: owner settings repository`);
    await cancelKnownVeto({ kind: "owner-config" });
    return;
  }
  // Priority 3: missing or failed file list (including throws).
  const files = await readFreshPrFiles(api, owner, repo, prNumber, log);
  if (files === undefined) {
    log(`automerge pull files unreadable for ${owner}/${repo}#${prNumber}: failing closed`);
    await cancel();
    return;
  }
  const evidence = classifyAutomergeFileEvidence(files);
  // Priority 4: unresolved rename evidence is unreadable evidence.
  if (evidence.unreadable) {
    log(`automerge pull files unreadable for ${owner}/${repo}#${prNumber}: unresolved rename evidence`);
    await cancel();
    return;
  }
  // Priority 5: root `.jumi.yml` touch (plain edit or a rename either way).
  if (evidence.touchesSettings) {
    log(`automerge file veto for ${owner}/${repo}#${prNumber}: changes ${REPO_SETTINGS_PATH}`);
    await cancelKnownVeto({ kind: "settings" });
    return;
  }
  // Successful empty lists and ordinary files carry no file veto.
  if (files.length === 0) return;
  // Priority 6: default-branch `review_exclude`. A nonempty list needs the
  // exclusion policy; unknown policy logs and cancels silently.
  const defaultBranch = await readDefaultBranch(api, owner, repo, prNumber, log);
  if (defaultBranch === undefined) {
    await cancel();
    return;
  }
  let policy: Awaited<ReturnType<typeof resolveRepoPolicy>>;
  try {
    policy = await resolveRepoPolicy(
      { api, owner, repo, ref: defaultBranch },
      fallbackPolicyDeployment({ trustedSenderLogins: input.trustedSenderLogins }),
      { onUnreadable: "fallback" }
    );
  } catch (err) {
    log(`automerge settings unreadable for ${owner}/${repo}#${prNumber}: ${errorMessage(err)}`);
    await cancel();
    return;
  }
  // Unreadable settings (including the merged unreadable-repo safeguard and
  // the marked owner fallback after an owner lookup failure) leave the
  // exclusion policy unknown.
  if (policy.status === "unreadable" || isRepoUnreadableMergedLoad(policy.load)) {
    const cause =
      policy.error ??
      (isRepoUnreadableMergedLoad(policy.load) ? "repository settings file unreadable" : "settings unreadable");
    log(`automerge settings unreadable for ${owner}/${repo}#${prNumber}: ${cause}`);
    await cancel();
    return;
  }
  if (policy.load.state === "invalid") {
    // Invalid settings leave the exclusion policy unknown.
    log(`automerge settings invalid for ${owner}/${repo}#${prNumber}: ${policy.load.error}`);
    await cancel();
    return;
  }
  // Missing settings supply no patterns; ordinary files carry no veto.
  if (policy.load.state !== "valid") return;
  const excluded = excludedFilenames(
    files as ReadonlyArray<{ filename: string; previous_filename?: string; status?: string }>,
    policy.load
  );
  if (excluded.length === 0) return;
  log(`automerge file veto for ${owner}/${repo}#${prNumber}: ${excluded.length} file(s) match review_exclude`);
  await cancelKnownVeto({ kind: "excluded", files: excluded });
}

/** Cancellation-only post-push check; never schedules, restores, or throws. */
export async function cancelAutomergeForPiPush(
  input: CancelAutomergeAfterPiPushInput,
  hooks: CancelAutomergeForPiPushHooks
): Promise<void> {
  const log = input.log ?? (() => undefined);
  try {
    await runCancelAutomergeForPiPush(input, hooks, log);
  } catch (err) {
    // A check, cancellation, or note failure never fails Pi publication.
    log(`automerge pi push check failed for ${input.owner}/${input.repo}#${input.prNumber}: ${errorMessage(err)}`);
  }
}
