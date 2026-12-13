import type { AutomergeApi } from "./automerge_decision.ts";
import type { IssueTimelineEvent } from "./ports.ts";
import { isGiteaScheduleArmed } from "./strict_refresh_gitea.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Whether a Gitea push must leave a person's active native `Merge when
 * checks succeed` request alone when the configured opt-out label is the
 * sole reason to cancel (issue #1244). True only when the issue timeline
 * still shows an armed request (the shared `isGiteaScheduleArmed` latest
 * schedule/cancel read) whose scheduler is a named login distinct from the
 * configured Jumi account. Gitea timeline users in practice carry only
 * `login` (no `type`), so a missing or blank `type` still preserves when
 * the login qualifies; an explicit non-`User` forge `type` stays on the
 * existing cancellation path, as do Jumi-owned, `[bot]`-suffixed, and
 * unattributed (missing login) schedulers. A later cancellation ends the
 * request. Never schedules or re-arms: callers return without any
 * cancel/schedule/merge call or sticky when this resolves true. Never
 * throws.
 */
export async function shouldPreservePersonsGiteaNoAutomergeSchedule(opts: {
  api: Pick<AutomergeApi, "listIssueTimeline">;
  owner: string;
  repo: string;
  prNumber: number;
  botUsername: string;
  log: (message: string) => void;
}): Promise<boolean> {
  const list = opts.api.listIssueTimeline;
  if (typeof list !== "function") return false;
  let events: IssueTimelineEvent[];
  try {
    events = await list.call(opts.api, opts.owner, opts.repo, opts.prNumber);
  } catch (err) {
    opts.log(
      `automerge gitea preserve timeline unreadable for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`
    );
    return false;
  }
  if (!Array.isArray(events)) return false;
  if (!isGiteaScheduleArmed(events)) return false;
  // The request is armed, so the latest schedule/cancel event is a schedule:
  // attribute it from the latest `pull_scheduled_merge` entry.
  let schedulerLogin: string | undefined;
  let schedulerType: string | undefined;
  for (const entry of events) {
    if (!entry || typeof entry !== "object") continue;
    const raw =
      typeof entry.type === "string" && entry.type ? entry.type : typeof entry.event === "string" ? entry.event : "";
    if (raw.trim().toLowerCase() !== "pull_scheduled_merge") continue;
    const scheduler = schedulerOf(entry);
    schedulerLogin = scheduler.login;
    schedulerType = scheduler.type;
  }
  const login = (schedulerLogin ?? "").trim();
  if (!login) return false;
  if (login.toLowerCase() === opts.botUsername.trim().toLowerCase()) return false;
  if (/\[bot\]$/i.test(login)) return false;
  // Gitea timeline users in practice carry only `login`, so a missing or
  // blank `type` (the forge omitting it, or the adapter dropping a blank
  // one) still preserves when the login qualifies. Only an explicit
  // non-`User` forge `type` stays on the cancellation path, which keeps
  // forge-identified bots/system schedulers that report a type on the
  // cancel path without blocking the login-only person shape.
  if (schedulerType !== undefined && schedulerType !== "user") return false;
  opts.log(
    `automerge preserved for ${opts.owner}/${opts.repo}#${opts.prNumber}: person's request stays armed despite no-automerge label`
  );
  return true;
}

function schedulerOf(entry: IssueTimelineEvent): { login?: string; type?: string } {
  const actor = entry.actor;
  if (typeof actor === "string" && actor.trim()) return { login: actor.trim() };
  if (actor && typeof actor === "object") {
    const login = typeof actor.login === "string" ? actor.login.trim() : "";
    if (login) {
      const rawType = (actor as { type?: unknown }).type;
      const type = typeof rawType === "string" && rawType.trim() ? rawType.trim().toLowerCase() : undefined;
      return type ? { login, type } : { login };
    }
  }
  const user = entry.user;
  if (user && typeof user === "object") {
    const login = typeof user.login === "string" ? user.login.trim() : "";
    if (login) {
      const rawType = (user as { type?: unknown }).type;
      const type = typeof rawType === "string" && rawType.trim() ? rawType.trim().toLowerCase() : undefined;
      return type ? { login, type } : { login };
    }
  }
  return {};
}
