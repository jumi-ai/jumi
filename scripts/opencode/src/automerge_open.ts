import { type AutomergeApi, hasLabelCaseInsensitive } from "./automerge_decision.ts";
import { findLabelAdder } from "./automerge_label_admission.ts";
import { effectiveTrustedSenderLoginsWithOwner, loadOwnerTrustedSenders } from "./owner_trust.ts";
import { senderCanSteer } from "./permissions.ts";
import type { Forge } from "./ports.ts";
import { fallbackPolicyDeployment, type RepoPolicy, resolveRepoPolicy } from "./repo_policy.ts";
import {
  DEFAULT_AUTOMERGE_LABEL,
  DEFAULT_NO_AUTOMERGE_LABEL,
  effectiveTrustedSenderLogins,
  hasRepoUnreadableMarker,
  isOwnerFileUnreadableError,
  isRepoUnreadableMergedLoad,
} from "./repo_settings.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Shared opening decision for issue-based PRs (issue #1591). Legacy implement,
 * direct Pi creation and Pi first-PR recovery all classify the worked issue's
 * override labels through this module, with the same effective label names and
 * trust list the scheduling decision reads. Keeping the evidence parsing, names
 * resolution and copy here gives both forges one place to change.
 */

export interface AutomergeLabelNames {
  automergeLabel: string;
  noAutomergeLabel: string;
}

export type OpeningIssuePreference = "unknown" | "none" | "opt-out" | "opt-in" | "conflict";

/** Result of reading/classifying the working issue for the opening decision. */
export interface OpeningIssueContext {
  /** Effective override names from the read that classified the issue; absent when it could not establish them. */
  names?: AutomergeLabelNames;
  preference: OpeningIssuePreference;
  /** Verdict carried from the issue labeller for an issue `automerge_label`; absent when unreadable. */
  trusted?: boolean;
}

export type IssueLabelsEvidence =
  { state: "known"; labels: string[] } | { state: "unknown"; reason: "missing" | "malformed" | "unreadable" };

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Effective override names from a resolved policy, or undefined when it cannot establish them. */
export function namesFromPolicy(policy: RepoPolicy): AutomergeLabelNames | undefined {
  if (policy.status === "missing") {
    return { automergeLabel: DEFAULT_AUTOMERGE_LABEL, noAutomergeLabel: DEFAULT_NO_AUTOMERGE_LABEL };
  }
  if (policy.status !== "ok") return undefined;
  if (policy.load.state !== "valid") return undefined;
  if (isRepoUnreadableMergedLoad(policy.load) || hasRepoUnreadableMarker(policy.load)) return undefined;
  if (!isNonBlankString(policy.load.automergeLabel) || !isNonBlankString(policy.load.noAutomergeLabel)) {
    return undefined;
  }
  return {
    automergeLabel: policy.load.automergeLabel.trim(),
    noAutomergeLabel: policy.load.noAutomergeLabel.trim(),
  };
}

export function sameOverrideNames(a: AutomergeLabelNames | undefined, b: AutomergeLabelNames): boolean {
  if (!a) return false;
  return (
    a.automergeLabel.trim().toLowerCase() === b.automergeLabel.trim().toLowerCase() &&
    a.noAutomergeLabel.trim().toLowerCase() === b.noAutomergeLabel.trim().toLowerCase()
  );
}

/**
 * Opening preference against the names the current read established. Without
 * established names (or when the names changed between reads) the preference
 * is unknown, so both schedule paths agree on the fail-closed answer.
 */
export function openingPreferenceFor(
  opening: OpeningIssueContext | undefined,
  names: AutomergeLabelNames | undefined
): OpeningIssuePreference | undefined {
  if (opening === undefined) return undefined;
  if (!names || !sameOverrideNames(opening.names, names)) return "unknown";
  return opening.preference;
}

/**
 * Timeline target for the positive-label admission check on an issue-based
 * PR. An opt-in that exists only on the issue (its copy may be delayed or
 * failed) is judged on the issue timeline; otherwise the PR timeline is read
 * and `issueNumber` lets the admission gate trace Jumi's own copy back.
 */
export function openingAdmissionTarget(opts: {
  prNumber: number;
  issueNumber?: number;
  prHasAutomerge: boolean;
  issueOptIn: boolean;
  opening?: OpeningIssueContext;
  copiedTrusted?: boolean;
}): { prNumber: number; issueNumber?: number; copiedTrusted?: boolean } {
  const issueOnlyPositive = opts.issueOptIn && !opts.prHasAutomerge;
  const carriedTrusted = opts.issueOptIn ? (opts.opening?.trusted ?? opts.copiedTrusted) : opts.copiedTrusted;
  return {
    prNumber: issueOnlyPositive ? (opts.issueNumber ?? opts.prNumber) : opts.prNumber,
    ...(issueOnlyPositive || opts.issueNumber === undefined ? {} : { issueNumber: opts.issueNumber }),
    ...(carriedTrusted !== undefined ? { copiedTrusted: carriedTrusted } : {}),
  };
}

/**
 * Read the effective override names and trusted-sender baseline for the
 * opening decision. A missing settings file uses the built-in default names;
 * invalid, unreadable, or guarded owner-only results cannot establish names.
 * Never throws.
 */
export async function resolveOpeningLabelNames(opts: {
  api: AutomergeApi;
  owner: string;
  repo: string;
  baseBranch: string;
  trustedSenderLogins?: readonly string[];
  log?: (message: string) => void;
  prNumber?: number;
}): Promise<{ names?: AutomergeLabelNames; trustedSenderLogins: readonly string[] | undefined }> {
  const log = opts.log ?? (() => undefined);
  const where =
    opts.prNumber !== undefined ? `${opts.owner}/${opts.repo}#${opts.prNumber}` : `${opts.owner}/${opts.repo}`;
  let effectiveTrusted: readonly string[] | undefined = effectiveTrustedSenderLogins(opts.trustedSenderLogins, {
    state: "missing",
  });
  try {
    const policy = await resolveRepoPolicy(
      { api: opts.api, owner: opts.owner, repo: opts.repo, ref: opts.baseBranch },
      fallbackPolicyDeployment({ trustedSenderLogins: opts.trustedSenderLogins }),
      { onUnreadable: "throw" }
    );
    const names = namesFromPolicy(policy);
    effectiveTrusted = policy.trustedSenderLogins;
    return { ...(names ? { names } : {}), trustedSenderLogins: effectiveTrusted };
  } catch (err) {
    log(`automerge settings unreadable for ${where}: ${errorMessage(err)}`);
    if (isOwnerFileUnreadableError(err)) {
      effectiveTrusted = [];
    } else {
      try {
        const ownerTrusted = await loadOwnerTrustedSenders(opts.api as never, opts.owner, log);
        effectiveTrusted = effectiveTrustedSenderLoginsWithOwner(
          opts.trustedSenderLogins,
          { state: "missing" },
          ownerTrusted
        );
      } catch (innerErr) {
        if (isOwnerFileUnreadableError(innerErr)) effectiveTrusted = [];
        // Otherwise keep the deployment-only placeholder.
      }
    }
    return { trustedSenderLogins: effectiveTrusted };
  }
}

/** Parse and validate issue label evidence from a Task-like payload. */
export function parseIssueLabelsEvidence(raw: unknown): IssueLabelsEvidence {
  if (raw === undefined || raw === null) return { state: "unknown", reason: "missing" };
  if (!Array.isArray(raw)) return { state: "unknown", reason: "malformed" };
  const labels: string[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      if (!entry.trim()) return { state: "unknown", reason: "malformed" };
      labels.push(entry.trim());
      continue;
    }
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const name = (entry as { name?: unknown }).name;
      if (typeof name !== "string" || !name.trim()) return { state: "unknown", reason: "malformed" };
      labels.push(name.trim());
      continue;
    }
    return { state: "unknown", reason: "malformed" };
  }
  return { state: "known", labels };
}

/** Read the worked issue's labels once for the opening decision. Never throws. */
export async function readOpeningIssueLabels(
  api: AutomergeApi,
  owner: string,
  repo: string,
  issueNumber: number,
  log: (message: string) => void
): Promise<IssueLabelsEvidence> {
  const getIssue = api.getIssue;
  if (typeof getIssue !== "function") {
    log(`automerge issue labels unreadable for ${owner}/${repo}#${issueNumber}: issue read unavailable`);
    return { state: "unknown", reason: "unreadable" };
  }
  let issue: unknown;
  try {
    issue = await getIssue.call(api, owner, repo, issueNumber);
  } catch (err) {
    log(`automerge issue labels unreadable for ${owner}/${repo}#${issueNumber}: ${errorMessage(err)}`);
    return { state: "unknown", reason: "unreadable" };
  }
  if (!issue || typeof issue !== "object" || Array.isArray(issue)) {
    log(`automerge issue labels unreadable for ${owner}/${repo}#${issueNumber}: issue payload is malformed`);
    return { state: "unknown", reason: "malformed" };
  }
  const evidence = parseIssueLabelsEvidence((issue as { labels?: unknown }).labels);
  if (evidence.state === "unknown") {
    log(`automerge issue labels unreadable for ${owner}/${repo}#${issueNumber}: labels are ${evidence.reason}`);
  }
  return evidence;
}

export function classifyOpeningPreference(
  evidence: IssueLabelsEvidence,
  names: AutomergeLabelNames | undefined
): OpeningIssuePreference {
  if (!names || evidence.state !== "known") return "unknown";
  const hasNo = hasLabelCaseInsensitive(evidence.labels, names.noAutomergeLabel);
  const hasYes = hasLabelCaseInsensitive(evidence.labels, names.automergeLabel);
  if (hasNo && hasYes) return "conflict";
  if (hasNo) return "opt-out";
  if (hasYes) return "opt-in";
  return "none";
}

/** Issue labeller verdict for an issue positive label, matching the copy's trust rule. */
export async function readIssueAutomergeTrust(opts: {
  api: AutomergeApi;
  owner: string;
  repo: string;
  issueNumber: number;
  automergeLabel: string;
  trustedSenderLogins?: readonly string[];
}): Promise<boolean | undefined> {
  const found = await findLabelAdder(opts.api, opts.owner, opts.repo, opts.issueNumber, opts.automergeLabel);
  if ("unreadable" in found || !found.adder) return undefined;
  try {
    return await senderCanSteer(
      opts.api as Partial<Pick<Forge, "getCollaboratorPermission">>,
      opts.owner,
      opts.repo,
      found.adder,
      opts.trustedSenderLogins
    );
  } catch {
    return false;
  }
}

/** Copy the issue's override labels onto the opened PR. Never throws; copy failures only log. */
export async function copyIssueOverrideLabelsToPr(opts: {
  api: AutomergeApi;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  names: AutomergeLabelNames;
  evidence: IssueLabelsEvidence;
  log?: (message: string) => void;
}): Promise<{ copiedAutomerge: boolean; copiedNoAutomerge: boolean }> {
  const log = opts.log ?? (() => undefined);
  const addLabel = opts.api.addIssueLabel;
  if (typeof addLabel !== "function" || opts.evidence.state !== "known") {
    return { copiedAutomerge: false, copiedNoAutomerge: false };
  }
  const wantAutomerge = hasLabelCaseInsensitive(opts.evidence.labels, opts.names.automergeLabel);
  const wantNoAutomerge = hasLabelCaseInsensitive(opts.evidence.labels, opts.names.noAutomergeLabel);
  if (!wantAutomerge && !wantNoAutomerge) return { copiedAutomerge: false, copiedNoAutomerge: false };
  const copyOne = async (label: string): Promise<boolean> => {
    try {
      await addLabel.call(opts.api, opts.owner, opts.repo, opts.prNumber, label);
      log(`automerge copied label \`${label}\` from issue #${opts.issueNumber} to PR #${opts.prNumber}`);
      return true;
    } catch (err) {
      log(`automerge label copy failed for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`);
      return false;
    }
  };
  let copiedAutomerge = false;
  let copiedNoAutomerge = false;
  if (wantAutomerge) copiedAutomerge = await copyOne(opts.names.automergeLabel);
  if (wantNoAutomerge) copiedNoAutomerge = await copyOne(opts.names.noAutomergeLabel);
  if (wantAutomerge && !copiedAutomerge) {
    log(
      `automerge label copy incomplete for ${opts.owner}/${opts.repo}#${opts.prNumber}: issue #${opts.issueNumber} has \`${opts.names.automergeLabel}\` but the PR was not labeled`
    );
  }
  if (wantNoAutomerge && !copiedNoAutomerge) {
    log(
      `automerge label copy incomplete for ${opts.owner}/${opts.repo}#${opts.prNumber}: issue #${opts.issueNumber} has \`${opts.names.noAutomergeLabel}\` but the PR was not labeled`
    );
  }
  return { copiedAutomerge, copiedNoAutomerge };
}

/** Ordinary note when the opening decision cannot verify the issue's preference. */
export function unverifiedIssuePreferenceNote(): string {
  return (
    `Jumi did not schedule auto-merge on this pull request because the working issue's merge preference ` +
    `could not be verified. A person needs to check the PR and merge once reviews and CI are green.`
  );
}

/** Ordinary note when an issue opt-out could not be confirmed on the pull request. */
export function unverifiedIssueOptOutNote(noAutomergeLabel: string): string {
  return (
    `Jumi did not schedule auto-merge on this pull request because the working issue's \`${noAutomergeLabel}\` ` +
    `opt-out could not be verified on the PR. A person needs to check the PR and merge once reviews and CI are green.`
  );
}
