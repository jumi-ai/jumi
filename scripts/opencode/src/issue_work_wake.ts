/**
 * Wake hooks for repository issue-work waits (jumi#1542): a closed/merged
 * Jumi pull request, a default-branch push that changes `.jumi.yml`, and an
 * implementation that ends without a pull request all wake held issues on
 * that repository so each rechecks both limits fresh.
 */

import { isDefaultBranchPush, type PushPayloadLike, pushChangesRepoSettings } from "./issue_work_limit.ts";
import { loginEquals } from "./util/login.ts";

export interface IssueWorkWakeStore {
  wakeIssueWorkWaiters?(owner: string, repo: string, now?: Date): Promise<number>;
}

export interface IssueWorkWakeApi {
  getRepoFile?(owner: string, repo: string, path: string, ref: string): Promise<{ found: boolean; content?: string }>;
}

export async function wakeIssueWorkForClosedPull(opts: {
  store: IssueWorkWakeStore | undefined;
  owner: string;
  repo: string;
  action: string | null | undefined;
  pullRequest: { user?: { login?: string } | null } | null | undefined;
  botUsername: string;
  now?: Date;
  logger?: (message: string) => void;
}): Promise<number> {
  if (opts.action !== "closed" && opts.action !== "merged") return 0;
  if (!loginEquals(opts.pullRequest?.user?.login, opts.botUsername)) return 0;
  const wake = opts.store?.wakeIssueWorkWaiters;
  if (typeof wake !== "function") return 0;
  const woken = await wake.call(opts.store, opts.owner, opts.repo, opts.now ?? new Date());
  if (woken > 0) opts.logger?.(`issue-work-wake ${opts.owner}/${opts.repo} woken=${woken} closed-pull`);
  return woken;
}

export async function wakeIssueWorkForPush(opts: {
  store: IssueWorkWakeStore | undefined;
  api: IssueWorkWakeApi | undefined;
  payload: PushPayloadLike;
  now?: Date;
  logger?: (message: string) => void;
}): Promise<number> {
  const target = isDefaultBranchPush(opts.payload);
  if (!target) return 0;
  const readFile = opts.api?.getRepoFile;
  const changed = await pushChangesRepoSettings(
    opts.payload,
    typeof readFile === "function"
      ? (owner, repo, path, ref) =>
          (readFile as IssueWorkWakeApi["getRepoFile"] & object).call(opts.api, owner, repo, path, ref)
      : undefined
  );
  if (!changed) return 0;
  const wake = opts.store?.wakeIssueWorkWaiters;
  if (typeof wake !== "function") return 0;
  const woken = await wake.call(opts.store, target.owner, target.repo, opts.now ?? new Date());
  opts.logger?.(`issue-work-wake ${target.owner}/${target.repo} woken=${woken} settings-push`);
  return woken;
}
