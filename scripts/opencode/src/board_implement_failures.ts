/**
 * Board read-only projection for recent failed implement attempts (#1558).
 *
 * A failed implement row without a saved wait otherwise disappears from the
 * board behind a stale `repo-mutex` sit. The ledger query returns the latest
 * implement attempt per local issue across all states; this module picks that
 * latest row (highest id, owner/repo case-insensitive, positive integer issue
 * number), builds the display-only failure card for an in-scope latest failed
 * attempt inside its 168-hour lifetime, and names the same-attempt
 * `repo-mutex` sits that the read must hide. No forge calls and no writes.
 */

import type { BoardItem } from "./board.ts";
import type { ReviewJobRecord } from "./review_jobs.ts";
import { isExternalIssueJob } from "./tracker.ts";
import { redactGitSecrets } from "./workspace.ts";

/** How long a latest failed implement stays visible from its `updatedAt`. */
export const IMPLEMENT_FAILURE_MAX_AGE_MS = 168 * 60 * 60 * 1000;
/** Maximum displayed failure message length, after redaction. */
export const IMPLEMENT_FAILURE_MESSAGE_MAX = 500;
/** Fallback headline when a failed implement has no trimmed result reason. */
export const IMPLEMENT_FAILURE_FALLBACK_MESSAGE = "Implement failed.";
/** REST/MCP item reason for a failed implement card. */
export const IMPLEMENT_FAILURE_REASON = "implement failed";

const KNOWN_STATES = new Set<string>(["queued", "leased", "succeeded", "skipped", "failed", "cancelled"]);

export interface ImplementIssue {
  row: ReviewJobRecord;
  owner: string;
  repo: string;
  issueNumber: number;
  /** Folded `owner/repo#issue` key shared with closed markers and sits. */
  key: string;
}

interface ImplementFailureWindow {
  createdAt: number;
  updatedAt: number;
}

export interface ImplementFailurePlan {
  /** Failure cards in scope and lifetime, newest failure id first. */
  items: BoardItem[];
  /** Same-issue `repo-mutex` windows: decided in [createdAt, updatedAt] hides the sit. */
  mutexWindows: Map<string, ImplementFailureWindow>;
}

function implementIssueKey(owner: string, repo: string, issueNumber: number): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}#${issueNumber}`;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function finiteEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Latest local implement attempt per issue across all states.
 *
 * External tracker rows and PR-only identities are excluded before selection
 * so they can never replace a local issue attempt; owner/repo matching is
 * case-insensitive and the positive integer issue number is the identity.
 */
export function latestImplementIssues(rows: readonly ReviewJobRecord[]): Map<string, ImplementIssue> {
  const latest = new Map<string, ImplementIssue>();
  for (const row of rows) {
    if (!row || row.kind !== "implement") continue;
    if (typeof row.owner !== "string" || row.owner.trim() === "") continue;
    if (typeof row.repo !== "string" || row.repo.trim() === "") continue;
    if (!positiveInteger(row.issueNumber)) continue;
    if (!positiveInteger(row.id)) continue;
    if (isExternalIssueJob(row.payload ?? {})) continue;
    const key = implementIssueKey(row.owner, row.repo, row.issueNumber);
    const existing = latest.get(key);
    if (!existing || row.id > existing.row.id) {
      latest.set(key, { row, owner: row.owner, repo: row.repo, issueNumber: row.issueNumber, key });
    }
  }
  return latest;
}

function implementFailureMessage(resultReason: unknown, secrets: readonly (string | undefined)[]): string {
  const trimmed = typeof resultReason === "string" ? resultReason.trim() : "";
  if (trimmed === "") return IMPLEMENT_FAILURE_FALLBACK_MESSAGE;
  const redacted = redactGitSecrets(trimmed, secrets).slice(0, IMPLEMENT_FAILURE_MESSAGE_MAX);
  return redacted === "" ? IMPLEMENT_FAILURE_FALLBACK_MESSAGE : redacted;
}

function implementFailureItem(issue: ImplementIssue, message: string, forge?: string): BoardItem {
  const row = issue.row;
  const item: BoardItem = {
    reason: IMPLEMENT_FAILURE_REASON,
    message,
    owner: issue.owner,
    repo: issue.repo,
    number: issue.issueNumber,
    kind: "implement",
  };
  if (forge) item.forge = forge;
  if (finiteEpoch(row.createdAt)) item.createdAt = row.createdAt;
  return item;
}

/**
 * Build failure cards and mutex-hiding windows from latest implement rows.
 *
 * A valid latest in-scope failure has finite `0 < createdAt <= updatedAt <=
 * now`. Its card shows while the age from `updatedAt` is non-negative and
 * under 168 hours; its mutex window remains even after expiry or a capped
 * card, because a `repo-mutex` decided during that attempt is the stale
 * symptom the card replaces. Missing or ambiguous identity/state/ordering/
 * times produce neither a card nor mutex suppression.
 */
export async function planImplementFailures(args: {
  issues: Iterable<ImplementIssue>;
  inScope?: (issue: ImplementIssue) => boolean;
  secrets?: readonly (string | undefined)[];
  forge?: string;
  nowMs?: number;
  isClosed?: (issue: ImplementIssue) => Promise<boolean>;
}): Promise<ImplementFailurePlan> {
  const now = finiteEpoch(args.nowMs) ? args.nowMs : Date.now();
  const secrets = args.secrets ?? [];
  const mutexWindows = new Map<string, ImplementFailureWindow>();
  const cards: Array<{ id: number; item: BoardItem }> = [];
  for (const issue of args.issues) {
    const row = issue.row;
    if (!KNOWN_STATES.has(String(row.state))) continue;
    if (row.state !== "failed") continue;
    if (args.inScope && !args.inScope(issue)) continue;
    const createdAt = row.createdAt;
    const updatedAt = row.updatedAt;
    if (!finiteEpoch(createdAt) || !finiteEpoch(updatedAt)) continue;
    if (!(createdAt > 0 && createdAt <= updatedAt && updatedAt <= now)) continue;
    mutexWindows.set(issue.key, { createdAt, updatedAt });
    const age = now - updatedAt;
    if (!(age >= 0 && age < IMPLEMENT_FAILURE_MAX_AGE_MS)) continue;
    if (args.isClosed && (await args.isClosed(issue))) continue;
    const item = implementFailureItem(issue, implementFailureMessage(row.resultReason, secrets), args.forge);
    cards.push({ id: row.id, item });
  }
  cards.sort((a, b) => b.id - a.id);
  return { items: cards.map((entry) => entry.item), mutexWindows };
}
