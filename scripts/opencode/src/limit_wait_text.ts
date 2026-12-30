/**
 * Shared plain-words rendering for limit waits (jumi#1544, jumi#1606).
 *
 * One label table and one check-time format serve both surfaces that explain
 * a limit wait: the worker wait comment (`limit_wait_comment.ts`) and the
 * pending `jumi/opencode-review` status (`review_limit_wait.ts`). Keep new
 * limit names here only, so the two surfaces can never drift apart. Raw
 * limit names, accounts, costs and errors never reach either surface:
 * unfamiliar names read as "a limit".
 */

import { MAX_API_KEY_USD_PER_MONTH_ENV } from "./api_key_spend.ts";
import { ISSUE_WORK_NEW_ISSUE_LIMIT_NAME, ISSUE_WORK_OPEN_PR_LIMIT_NAME } from "./issue_work_limit.ts";
import type { LimitWaitMarker } from "./model_run_limit.ts";
import { MAX_MODEL_RUNS_PER_24H_ENV } from "./model_run_types.ts";
import { CLAUDE_SUBSCRIPTION_LIMIT_NAME } from "./pi_claude_constants.ts";
import { MAX_QUOTA_PERCENT_5H_ENV, MAX_QUOTA_PERCENT_WEEKLY_ENV } from "./subscription_quota.ts";

/** Reason shown for a limit name this build does not know. */
export const LIMIT_WAIT_UNKNOWN_CAUSE = "a limit";

const LIMIT_CAUSES: Record<string, string> = {
  [MAX_MODEL_RUNS_PER_24H_ENV]: "model starts per 24 hours",
  [MAX_QUOTA_PERCENT_5H_ENV]: "five-hour subscription use",
  [MAX_QUOTA_PERCENT_WEEKLY_ENV]: "weekly subscription use",
  [MAX_API_KEY_USD_PER_MONTH_ENV]: "monthly API key spending",
  [ISSUE_WORK_NEW_ISSUE_LIMIT_NAME]: "new issues per day",
  [ISSUE_WORK_OPEN_PR_LIMIT_NAME]: "open Jumi PRs per repository",
  [CLAUDE_SUBSCRIPTION_LIMIT_NAME]: "Claude subscription limit",
};

const KNOWN_LIMIT_CAUSES = new Set(Object.values(LIMIT_CAUSES));

/** Plain words for every recorded limit; unfamiliar names stay "a limit". */
export function limitWaitLimitLabel(limitName: string): string {
  return LIMIT_CAUSES[limitName] ?? LIMIT_WAIT_UNKNOWN_CAUSE;
}

/** True when `cause` is a label this build renders (the unknown fallback included). */
export function isKnownLimitWaitCause(cause: string): boolean {
  return cause === LIMIT_WAIT_UNKNOWN_CAUSE || KNOWN_LIMIT_CAUSES.has(cause);
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Check time rounded to the nearest UTC minute. */
function formatLimitWaitCheckTime(dueAtMs: number): string | undefined {
  if (!Number.isFinite(dueAtMs) || dueAtMs <= 0) return undefined;
  const rounded = Math.round(dueAtMs / 60_000) * 60_000;
  const date = new Date(rounded);
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())} UTC`;
}

/**
 * The check minute a marker may show, or undefined when no honest check
 * time exists: the open-PR repo cap has no wall-clock deadline, a zero cap
 * rechecks on other events, and a due time at or before the park time is
 * not a future check.
 */
export function limitWaitCheckTimeForMarker(marker: LimitWaitMarker): string | undefined {
  if (marker.limitName === ISSUE_WORK_OPEN_PR_LIMIT_NAME) return undefined;
  if (typeof marker.limit === "number" && marker.limit <= 0) return undefined;
  if (!Number.isFinite(marker.dueAtMs) || marker.dueAtMs <= marker.parkedAtMs) return undefined;
  return formatLimitWaitCheckTime(marker.dueAtMs);
}
