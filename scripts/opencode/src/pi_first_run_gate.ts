import { dependencyReadFailureReason, sanitizeDependencyReadReason } from "./dependency_read_errors.ts";
import { decideFirstRunBlockerSkip } from "./first_run_blockers.ts";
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
  publishSecrets?: readonly (string | undefined)[];
  saveSkip: (reason: string) => Promise<void>;
}): Promise<{ status: "skipped"; reason: string } | undefined> {
  const { owner, repo, issueNumber, api, botUsername, log, saveSkip } = args;
  const publishSecrets = args.publishSecrets ?? [];
  // Unknown (read-failure) skips publish redacted and bounded text only:
  // the raw forge exception never reaches the issue comment, skip artifact,
  // or log verbatim.
  const publishUnknownSkip = async (reason: string): Promise<{ status: "skipped"; reason: string }> => {
    const safe = sanitizeDependencyReadReason(reason, publishSecrets);
    log?.(safe);
    await upsertWorkerComment(api, owner, repo, issueNumber, botUsername, safe).catch(() => undefined);
    await saveSkip(safe);
    return { status: "skipped", reason: safe };
  };
  let branchPrefix: string | undefined;
  try {
    if (args.defaultBranch && args.defaultBranch.trim()) {
      const conventions = await loadRepoConventions(api as never, owner, repo, args.defaultBranch, log);
      branchPrefix = conventions.branchPrefix;
    }
  } catch (err) {
    if (isOwnerFileUnreadableError(err)) throw err;
    // Fail closed: without the repo's branch prefix the blocker check would
    // miss the working PR for a closed-with-closer blocker on a custom-prefix
    // repo and start implementation despite a native blocker. Record a
    // retryable unknown skip instead, like any dependency-read failure.
    return publishUnknownSkip(dependencyReadFailureReason(owner, repo, issueNumber, err));
  }
  // Shared first-run decision with legacy implement (first_run_blockers.ts): the
  // stuck/blocked/unknown mapping lives there; only Pi persistence stays
  // here.
  const decision = await decideFirstRunBlockerSkip(
    {
      listIssueDependencies: (o, r, index) => (api as IssueApi).listIssueDependencies(o, r, index),
      listOpenPulls: (o, r) => (api as IssueApi).listOpenPulls(o, r),
    },
    owner,
    repo,
    issueNumber,
    branchPrefix !== undefined ? { branchPrefix } : undefined
  );
  if (decision.status === "ready") return undefined;
  if (decision.kind === "unknown") return publishUnknownSkip(decision.reason);
  await upsertWorkerComment(api, owner, repo, issueNumber, botUsername, decision.reason).catch(() => undefined);
  await saveSkip(decision.reason);
  return { status: "skipped", reason: decision.reason };
}
