import {
  type AutomergeApi,
  type AutomergeLabelList,
  hasLabelCaseInsensitive,
  resolveLabelNames,
} from "./automerge_decision.ts";
import { senderCanSteerStrict } from "./permissions.ts";
import type { Forge, IssueTimelineEvent } from "./ports.ts";
import { compileReviewExcludePatterns, partitionReviewExcludedFiles, type RepoSettingsLoad } from "./repo_settings.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Shared automerge policy gates (issue #1242). The `automerge` label trust
 * check, the opt-in answer, and the review-exclusion file list live here so
 * the schedule/restore paths in `automerge.ts` and the settings-preserve
 * gate in `automerge_settings_preserve.ts` share one implementation instead
 * of mirroring each other (a separate module also keeps the file-size
 * ratchet green and avoids an `automerge.ts` import cycle).
 */

/**
 * Shared "will this PR auto-merge?" opt-in answer used by the schedule
 * path, the restore path, the settings-preserve gate, and the review
 * suggestion hold. `true` means the repository opted in through its
 * default-branch file (`automerge: true`) or through an admitted
 * `automerge` label on the PR; `no-automerge` present (or both labels
 * together) always means `false`, and an invalid file never opts in. The
 * caller resolves `labelAdmitted` with `isAutomergeLabelAdmitted` (the same
 * labeller trust check and custom label names); absent labels keep the file
 * answer. Deployment switches, modes, and other schedule gates stay with
 * their callers.
 */
export function isAutomergeOptedIn(
  settings: RepoSettingsLoad,
  labels: AutomergeLabelList | null | undefined,
  labelAdmitted: boolean
): boolean {
  if (settings.state === "invalid") return false;
  const names = resolveLabelNames(settings);
  if (hasLabelCaseInsensitive(labels, names.noAutomergeLabel)) return false;
  if (hasLabelCaseInsensitive(labels, names.automergeLabel)) return labelAdmitted;
  return settings.state === "valid" && settings.automerge === true;
}

/**
 * Resolve the review suggestion-hold opt-in for one PR: the publisher and
 * the saved-outcome derivation share this so a snapshot taken before the
 * first forge write decides the hold exactly as the publisher would.
 * `no-automerge` vetoes whoever added it; an `automerge` label counts only
 * when its labeller is admitted (see `isAutomergeLabelAdmitted`).
 */
export async function resolveSuggestionHoldOptIn(opts: {
  api: Partial<Pick<AutomergeApi, "listIssueTimeline" | "getCollaboratorPermission">>;
  owner: string;
  repo: string;
  prNumber: number;
  issueNumber?: number;
  botUsername: string;
  settings: RepoSettingsLoad;
  labels: AutomergeLabelList | null | undefined;
  trustedSenderLogins?: readonly string[];
  log?: (message: string) => void;
}): Promise<{ optedIn: boolean; forcedByLabel: boolean; unreadable?: boolean }> {
  const names = resolveLabelNames(opts.settings);
  if (hasLabelCaseInsensitive(opts.labels, names.noAutomergeLabel)) return { optedIn: false, forcedByLabel: false };
  if (hasLabelCaseInsensitive(opts.labels, names.automergeLabel)) {
    const verdict = await isAutomergeLabelAdmitted({
      api: opts.api as Pick<AutomergeApi, "listIssueTimeline" | "getCollaboratorPermission">,
      owner: opts.owner,
      repo: opts.repo,
      prNumber: opts.prNumber,
      issueNumber: opts.issueNumber,
      automergeLabel: names.automergeLabel,
      botUsername: opts.botUsername,
      trustedSenderLogins: opts.trustedSenderLogins,
      log: opts.log,
    });
    // Propagate an unreadable admission lookup instead of letting it
    // read as a conclusive "not admitted": strict hold resolution
    // throws on it (withholding writes), while the non-strict publisher
    // keeps its fail-closed `optedIn: false` answer.
    return {
      optedIn: isAutomergeOptedIn(opts.settings, opts.labels, verdict.admitted),
      forcedByLabel: verdict.admitted,
      ...(verdict.unreadable === true ? { unreadable: true } : {}),
    };
  }
  return { optedIn: isAutomergeOptedIn(opts.settings, opts.labels, false), forcedByLabel: false };
}

/**
 * Repository-relative paths left out of the review per the loaded
 * default-branch settings. Missing, invalid, or empty means no exclusions.
 * The settings file itself is never left out. Shared by the restore path
 * (which names the files in its cancel note) and the settings-preserve
 * gate (which treats any hit as another cancel reason).
 */
export function excludedFilenames(files: ReadonlyArray<{ filename: string }>, settings: RepoSettingsLoad): string[] {
  if (settings.state !== "valid" || settings.reviewExclude.length === 0) return [];
  const compiled = compileReviewExcludePatterns(settings.reviewExclude);
  if (compiled.length === 0) return [];
  return partitionReviewExcludedFiles(files, compiled).excluded.map((file) => file.filename);
}

function timelineLabelName(entry: IssueTimelineEvent): string {
  const label = entry.label;
  if (typeof label === "string") return label;
  return label?.name ?? "";
}

function timelineActorLogin(entry: IssueTimelineEvent): string | undefined {
  const actor = entry.actor;
  if (typeof actor === "string" && actor.trim()) return actor.trim();
  if (actor && typeof actor === "object" && typeof actor.login === "string" && actor.login.trim()) {
    return actor.login.trim();
  }
  const user = entry.user;
  if (user && typeof user === "object" && typeof user.login === "string" && user.login.trim()) {
    return user.login.trim();
  }
  return undefined;
}

function timelineEventKind(entry: IssueTimelineEvent): string {
  return (entry.event ?? entry.type ?? "").trim().toLowerCase();
}

function isLabeledKind(kind: string): boolean {
  return kind === "labeled" || kind === "label" || kind === "add_label" || kind === "labelled";
}

function isUnlabeledKind(kind: string): boolean {
  return kind === "unlabeled" || kind === "unlabel" || kind === "remove_label" || kind === "unlabelled";
}

/**
 * Most recent actor that added `labelName` according to the forge timeline.
 * Returns `{unreadable:true}` when the history cannot be read (missing
 * entrypoint, throw, or non-list), `{adder:undefined}` when no labeled event
 * names that label. The last event for the label wins: a trailing unlabeled
 * event means the label is gone, so there is no adder. Shared by the label
 * admission gate and the issue-label copy (which must not re-judge Jumi's
 * own copy as the bot).
 */
export async function findLabelAdder(
  api: Pick<AutomergeApi, "listIssueTimeline">,
  owner: string,
  repo: string,
  index: number,
  labelName: string
): Promise<{ adder?: string } | { unreadable: true }> {
  const list = api.listIssueTimeline;
  if (typeof list !== "function") return { unreadable: true };
  let events: IssueTimelineEvent[];
  try {
    events = await list.call(api, owner, repo, index);
  } catch {
    return { unreadable: true };
  }
  if (!Array.isArray(events)) return { unreadable: true };
  const needle = labelName.trim().toLowerCase();
  let adder: string | undefined;
  let present = false;
  for (const entry of events) {
    if (!entry || typeof entry !== "object") continue;
    if (timelineLabelName(entry).trim().toLowerCase() !== needle) continue;
    const kind = timelineEventKind(entry);
    if (isUnlabeledKind(kind)) {
      present = false;
      adder = undefined;
      continue;
    }
    if (isLabeledKind(kind) || kind === "") {
      // Entries without a kind (some fakes) still name the label; treat as labeled.
      const login = timelineActorLogin(entry);
      present = true;
      adder = login;
    }
  }
  if (!present) return {};
  return { adder };
}

/**
 * Whether the `automerge` label on a PR counts. `no_automerge` is honoured
 * whoever added it (safe direction). `automerge` only counts when the person
 * who added it passes the same sender check a handover needs today
 * (`TRUSTED_SENDER_LOGINS` when set, write access otherwise). Fail closed:
 * an unreadable history or an untrusted labeller never schedules. When the
 * effective trust list requires the collaborator lookup, an unreadable
 * lookup (missing method or a thrown read) is `unreadable`, never a
 * conclusive denial — only a successful read with no write access, a
 * 404 no-collaborator-record answer, or a configured trust-list answer
 * (which needs no lookup) decides `admitted` conclusively. Shared by
 * the schedule/restore paths and the
 * settings-preserve gate so the trust check lives in one place.
 */
export async function isAutomergeLabelAdmitted(opts: {
  api: Pick<AutomergeApi, "listIssueTimeline" | "getCollaboratorPermission">;
  owner: string;
  repo: string;
  prNumber: number;
  issueNumber?: number;
  automergeLabel: string;
  botUsername: string;
  trustedSenderLogins?: readonly string[];
  copiedTrusted?: boolean;
  log?: (message: string) => void;
}): Promise<{ admitted: boolean; adder?: string; unreadable?: boolean }> {
  const log = opts.log ?? (() => undefined);
  if (opts.copiedTrusted !== undefined) {
    log(
      `automerge label verdict carried from issue ${opts.owner}/${opts.repo}#${opts.issueNumber ?? "?"} (trusted=${opts.copiedTrusted})`
    );
    return opts.copiedTrusted ? { admitted: true } : { admitted: false, adder: opts.botUsername };
  }
  const found = await findLabelAdder(opts.api, opts.owner, opts.repo, opts.prNumber, opts.automergeLabel);
  if ("unreadable" in found) {
    log(`automerge labeller unreadable for ${opts.owner}/${opts.repo}#${opts.prNumber}: timeline unreadable`);
    return { admitted: false, unreadable: true };
  }
  let adder = found.adder;
  if (adder && adder.toLowerCase() === opts.botUsername.toLowerCase() && opts.issueNumber !== undefined) {
    // Jumi's own copy onto the PR carries the issue labeller's verdict.
    const issueFound = await findLabelAdder(opts.api, opts.owner, opts.repo, opts.issueNumber, opts.automergeLabel);
    if ("unreadable" in issueFound) {
      log(
        `automerge labeller unreadable for ${opts.owner}/${opts.repo}#${opts.issueNumber} (issue copy): timeline unreadable`
      );
      return { admitted: false, unreadable: true };
    }
    adder = issueFound.adder;
    if (!adder) {
      log(`automerge labeller unreadable for ${opts.owner}/${opts.repo}#${opts.issueNumber}: no labeled event`);
      return { admitted: false, unreadable: true };
    }
  }
  if (!adder) {
    log(`automerge labeller unreadable for ${opts.owner}/${opts.repo}#${opts.prNumber}: no labeled event`);
    return { admitted: false, unreadable: true };
  }
  try {
    const api = opts.api as Partial<Pick<Forge, "getCollaboratorPermission">>;
    // Strict lookup: `canPush` behind `senderCanSteer` swallows every
    // collaborator failure into `false`, which would read as a conclusive
    // "labeller not admitted" and let strict hold resolution derive plain
    // success where a label-forced hold may apply (jumi#1443). The strict
    // twin rethrows on a missing method or a failed read (except a 404,
    // which conclusively reports no collaborator record) so the catch
    // below marks the verdict unreadable; admitted stays fail-closed
    // (`false`) for every non-strict caller.
    const admitted = await senderCanSteerStrict(api, opts.owner, opts.repo, adder, opts.trustedSenderLogins);
    return admitted ? { admitted: true, adder } : { admitted: false, adder };
  } catch (err) {
    log(`automerge sender check failed for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`);
    return { admitted: false, adder, unreadable: true };
  }
}
