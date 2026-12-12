import { blockedOnComment, checkIssueBlockers } from "./dependencies.ts";
import { dependencyReadFailureReason } from "./dependency_read_errors.ts";
import { upsertWorkerComment } from "./gitea_issues.ts";
import type { IssueApi } from "./ports.ts";
import { isOwnerFileUnreadableError, loadRepoConventions } from "./repo_settings.ts";

/**
 * First-run native blocker gate for Pi (jumi#1206), split from `pi_jobs.ts`
 * for the file-size ratchet.
 *
 * Before any checkout or model work, reads the issue's native blockers
 * through the factory's normal forge access with the existing
 * direct/transitive rules (open, or closed with an open closer, cross-repo
 * edges in the forge-named repo). Returns a skipped result when the gate
 * fires, or `undefined` when the issue may proceed.
 */
export async function runPiFirstRunBlockerGate(args: {
  owner: string;
  repo: string;
  issueNumber: number;
  defaultBranch?: string;
  api: IssueApi;
  botUsername: string;
  log?: (message: string) => void;
  saveSkip: (reason: string) => Promise<void>;
}): Promise<{ status: "skipped"; reason: string } | undefined> {
  const { owner, repo, issueNumber, api, botUsername, log, saveSkip } = args;
  let branchPrefix: string | undefined;
  try {
    if (args.defaultBranch && args.defaultBranch.trim()) {
      const conventions = await loadRepoConventions(api as never, owner, repo, args.defaultBranch, log);
      branchPrefix = conventions.branchPrefix;
    }
  } catch (err) {
    if (isOwnerFileUnreadableError(err)) throw err;
    branchPrefix = undefined;
  }
  try {
    const blockers = await checkIssueBlockers(
      {
        listIssueDependencies: (o, r, index) => (api as IssueApi).listIssueDependencies(o, r, index),
        listOpenPulls: (o, r) => (api as IssueApi).listOpenPulls(o, r),
      },
      owner,
      repo,
      issueNumber,
      branchPrefix !== undefined ? { branchPrefix } : undefined
    );
    if (blockers.status === "stuck") {
      await upsertWorkerComment(api, owner, repo, issueNumber, botUsername, blockers.reason).catch(() => undefined);
      await saveSkip(blockers.reason);
      return { status: "skipped", reason: blockers.reason };
    }
    if (blockers.status === "blocked") {
      const reason = blockedOnComment(blockers.blockers, owner, repo);
      await upsertWorkerComment(api, owner, repo, issueNumber, botUsername, reason).catch(() => undefined);
      await saveSkip(reason);
      return { status: "skipped", reason };
    }
    return undefined;
  } catch (err) {
    if (isOwnerFileUnreadableError(err)) throw err;
    const reason = dependencyReadFailureReason(owner, repo, issueNumber, err);
    log?.(reason);
    await saveSkip(reason);
    return { status: "skipped", reason };
  }
}
