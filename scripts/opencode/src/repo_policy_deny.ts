import { deriveRepoPolicy, type RepoPolicyDeployment } from "./repo_policy_derive.ts";
import type { RepoSettingsLoad } from "./repo_settings.ts";
import { errorMessage } from "./util/error.ts";

/** Deny load for an owner-file lookup error: owner-named invalid so `mode` reads as `off`. */
function ownerDenyLoad(message: string): RepoSettingsLoad {
  return {
    state: "invalid",
    error: message.includes("owner file") ? message : `owner file ".jumi.yml" unreadable: ${message}`,
  };
}

type DenyStatus = "unreadable";

/** Deployment-only policy shape without importing `repo_policy.ts` (avoids a cycle). */
export interface DenyPolicy {
  load: RepoSettingsLoad;
  status: DenyStatus;
  error?: string;
  trustedSenderLogins: readonly string[] | undefined;
  followupIgnoreLogins: string[];
  ignoreConflictsLabel: string;
  blockingQuestionAuthors: string[];
  maxFollowupRounds: number;
  maxConflictRounds: number;
  followupOnSuggestions: boolean;
  followupOnRisks: boolean;
  blockingRisks: boolean;
  pickupLabel: string;
  ciGateWait: import("./repo_settings.ts").CiGateWait;
  mode: import("./repo_settings.ts").RepoMode;
  automergeLabel: string;
  noAutomergeLabel: string;
  reviewExclude: string[];
  reviewDrafts: boolean;
  takeoverAuthors: string[];
  ignoreConflictsAuthors: string[];
  conflictRegenerate: import("./repo_settings.ts").ConflictRegenerateEntry[];
}

/** Build the fail-closed policy for an owner lookup error (drops owner entries never). */
export function denyOwnerPolicy(
  deployment: RepoPolicyDeployment,
  err: unknown,
  status: DenyStatus = "unreadable"
): DenyPolicy {
  const message = errorMessage(err);
  const load = ownerDenyLoad(message);
  return { load, status, error: message, ...deriveRepoPolicy(load, deployment, undefined) };
}
