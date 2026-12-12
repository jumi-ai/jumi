import {
  type AutomergeApi,
  type AutomergeLabelList,
  hasLabelCaseInsensitive,
  resolveLabelNames,
} from "./automerge_decision.ts";
import { fallbackPolicyDeployment, resolveRepoPolicy } from "./repo_policy.ts";
import {
  compileReviewExcludePatterns,
  partitionReviewExcludedFiles,
  type RepoSettingsLoad,
  repoMode,
} from "./repo_settings.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Whether a settings-touching strict-refresh merge-only push must leave a
 * person's active native request alone. True only when every guard holds:
 * the live PR still shows an armed request whose `auto_merge.enabled_by`
 * is a named GitHub `User` distinct from Jumi (bot, Jumi, or unattributed
 * stays on the cancellation path), and root `.jumi.yml` is the sole reason
 * to cancel (no conflicting/`no_automerge`/unadmitted label, no
 * left-out file, no `automerge: false` opt-out without an admitted label,
 * and no restricted repository mode would cancel anyway). Never schedules
 * or re-arms: callers
 * return without any enable/disable call or sticky when this resolves true.
 * Never throws.
 */
export async function shouldPreservePersonsSettingsSchedule(opts: {
  api: AutomergeApi;
  owner: string;
  repo: string;
  prNumber: number;
  botUsername: string;
  files: ReadonlyArray<{ filename: string; previous_filename?: string }>;
  trustedSenderLogins?: readonly string[];
  issueNumber?: number;
  log: (message: string) => void;
}): Promise<boolean> {
  let live: {
    merged?: boolean;
    state?: string;
    autoMergeEnabled?: boolean;
    autoMergeEnabledBy?: { login?: unknown; type?: unknown };
    labels?: AutomergeLabelList | null;
  };
  try {
    live = (await opts.api.getPR(opts.owner, opts.repo, opts.prNumber)) as typeof live;
  } catch (err) {
    opts.log(
      `automerge settings preserve re-read failed for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`
    );
    return false;
  }
  if (!live || live.merged || live.state !== "open") return false;
  if (live.autoMergeEnabled !== true) return false;
  const rawLogin = live.autoMergeEnabledBy?.login;
  const login = typeof rawLogin === "string" ? rawLogin.trim() : "";
  if (!login) return false;
  if (login.toLowerCase() === opts.botUsername.trim().toLowerCase()) return false;
  if (login.toLowerCase().endsWith("[bot]")) return false;
  const rawType = live.autoMergeEnabledBy?.type;
  const enablerType = typeof rawType === "string" ? rawType.trim().toLowerCase() : "";
  if (enablerType && enablerType !== "user") return false;
  let defaultBranch = "main";
  try {
    const info = await opts.api.getRepo(opts.owner, opts.repo);
    if (typeof info.default_branch === "string" && info.default_branch.trim()) {
      defaultBranch = info.default_branch.trim();
    }
  } catch (err) {
    opts.log(
      `automerge settings preserve repo unreadable for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`
    );
    return false;
  }
  let settings: RepoSettingsLoad;
  let restoredTrusted: readonly string[] | undefined;
  try {
    const policy = await resolveRepoPolicy(
      { api: opts.api, owner: opts.owner, repo: opts.repo, ref: defaultBranch },
      fallbackPolicyDeployment({ trustedSenderLogins: opts.trustedSenderLogins }),
      { onUnreadable: "throw" }
    );
    settings = policy.load;
    restoredTrusted = policy.trustedSenderLogins;
  } catch (err) {
    opts.log(
      `automerge settings preserve settings unreadable for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`
    );
    return false;
  }
  if (settings.state !== "valid") return false;
  const names = resolveLabelNames(settings);
  const prLabels = (live.labels ?? []) as AutomergeLabelList;
  if (hasLabelCaseInsensitive(prLabels, names.noAutomergeLabel)) return false;
  let forcedByLabel = false;
  if (hasLabelCaseInsensitive(prLabels, names.automergeLabel)) {
    const { isAutomergeLabelAdmitted } = await import("./automerge.ts");
    const verdict = await isAutomergeLabelAdmitted({
      api: opts.api,
      owner: opts.owner,
      repo: opts.repo,
      prNumber: opts.prNumber,
      issueNumber: opts.issueNumber,
      automergeLabel: names.automergeLabel,
      botUsername: opts.botUsername,
      trustedSenderLogins: restoredTrusted,
      log: opts.log,
    });
    if (!verdict.admitted) return false;
    forcedByLabel = true;
  }
  if (settings.state === "valid" && settings.reviewExclude.length > 0) {
    const compiled = compileReviewExcludePatterns(settings.reviewExclude);
    if (compiled.length > 0) {
      const excluded = partitionReviewExcludedFiles(opts.files, compiled).excluded;
      if (excluded.length > 0) return false;
    }
  }
  // Mirror the restore/schedule gates: preservation applies only when the
  // default-branch policy otherwise allows automerge (opted in directly or
  // forced by an admitted label) in full mode. An opt-out or restricted
  // repo is another cancel reason, so follow the cancellation path there.
  if (!forcedByLabel && settings.automerge !== true) return false;
  if (repoMode(settings) !== "full") return false;
  opts.log(
    `automerge settings preserved for ${opts.owner}/${opts.repo}#${opts.prNumber}: person's request stays armed after strict refresh`
  );
  return true;
}
