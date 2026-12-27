import * as roundCap from "./board_round_cap.ts";
import { parseSkipWhy } from "./pr_decision.ts";
import type { RouterSitReason } from "./router_sits.ts";
import { redactGitSecrets } from "./workspace.ts";

/**
 * Sit kick catalog and display-only push-confirm detail.
 *
 * A sit whose only board action removes its row says so and never offers a
 * retry; a conflict left to the author offers no control at all. An exhausted
 * strict refresh is not a sit and has no kick. The push-unregistered sit
 * matches the exhausted push confirmation by repository and pull number and
 * carries display-only fields (expected commit, branch, bounded redacted last
 * error) that are never copied into the `commit`/`headSha` kick payload fields.
 */

/**
 * Sits with no button: waits the operator cannot finish from this page
 * (draft/not-ready, CI), plus already done, nothing to ship, already queued,
 * or left to the author.
 */
export const NO_KICK_SITS = new Set<string>([
  "terminal-result",
  "no-changes",
  "repo-mutex",
  "ci-not-completed",
  "draft-wip",
  "waiting-maintainer",
  "shared-ci-wait",
  "conflict-ignored",
]);

/** One sentence per sit reason, supplied by the server. The page renders this as the headline. */
const SIT_MESSAGES: Record<string, string> = {
  "ci-not-completed": "Waiting for CI to finish before review can start.",
  "draft-wip": "Pull is draft or not ready and is waiting to be marked ready.",
  "foreign-branch": "Pull comes from a foreign branch and cannot be picked up here.",
  "no-closer": "No closing issue is linked to this pull.",
  "implement-latch": "Stuck latch is holding follow-up for the open closer.",
  "no-changes": "Finished with nothing to ship.",
  "terminal-result": "Finished with a terminal result.",
  "repo-mutex": "Already working on this pull in another job.",
  "no-write-access": "Sender lacks write access for this pull.",
  "not-labeled": "Pull is not labeled for pickup.",
  "conflict-ignored": "conflicted, left to author (ignore label)",
  "waiting-maintainer": "Waiting on a maintainer answer.",
  "shared-ci-wait": "Waiting on another PR's fix to land.",
  "push-unregistered": "Jumi pushed a commit, but the forge may not have registered the commit.",
};

export function sitMessage(reason: RouterSitReason): string {
  return SIT_MESSAGES[reason] ?? "Sitting on purpose.";
}

/**
 * A click that only removes the board row must say it only removes the row.
 * An unregistered push also attempts to dismiss its exhausted confirmation
 * and says it does not register the commit, push, or queue work. A stuck
 * latch queues a worker job: conflict resolution when the latch is a conflict
 * cap, follow-up otherwise. The confirm names the job that will run.
 */
export const SIT_KICK_EFFECTS: Record<string, string> = {
  "foreign-branch": "Remove this board row only",
  "no-closer": "Remove this board row only",
  "implement-latch": roundCap.STUCK_FOLLOWUP_EFFECT,
  "no-write-access": "Remove this board row only",
  "not-labeled": "Remove this board row only",
  "push-unregistered":
    "Remove this board row and attempt to dismiss the exhausted push confirmation; it does not register the commit, does not push, and does not queue work",
};

/** Effect text for a stuck-latch kick: conflict resolution for a conflict-capped latch, follow-up otherwise. */
function stuckKickEffect(stuckReason?: string | null): string {
  return parseSkipWhy(stuckReason).kickKind === "conflict"
    ? roundCap.STUCK_CONFLICT_EFFECT
    : roundCap.STUCK_FOLLOWUP_EFFECT;
}

/** Kick id the page must send for each kickable sit. Owner-only payloads never confirm these. */
export const SIT_KICK_IDS: Record<string, string> = {
  "foreign-branch": "sit-clear",
  "no-closer": "sit-clear",
  "implement-latch": "stuck",
  "no-write-access": "sit-clear",
  "not-labeled": "sit-clear",
  "push-unregistered": "sit-clear",
};

export interface SitKick {
  effect: string;
  kick: string;
  expectedSkipReason?: string;
  expectedGeneration?: number;
}

export function kickForSit(
  reason: RouterSitReason,
  stuckReason?: string | null,
  expectedGeneration?: number,
  effectOverride?: string
): SitKick | undefined {
  if (NO_KICK_SITS.has(reason)) return undefined;
  const effect =
    reason === "implement-latch"
      ? (effectOverride ?? stuckKickEffect(stuckReason))
      : (SIT_KICK_EFFECTS[reason] ?? "Remove this board row only");
  const kick = SIT_KICK_IDS[reason] ?? "sit-clear";
  const expected = reason === "implement-latch" ? roundCap.stuckKickExpectation(stuckReason, expectedGeneration) : {};
  return { effect, kick, ...expected };
}

/** Sit reasons whose only board action dismisses the row. Never a retry. */
const BOARD_DISMISSAL_SIT_REASONS: ReadonlySet<string> = new Set([
  "foreign-branch",
  "no-closer",
  "no-write-access",
  "not-labeled",
  "push-unregistered",
]);

/** True for a sit whose kick only removes the board row (and, for an unregistered push, its confirmation). */
export function isDismissalSitReason(reason: string | null | undefined): boolean {
  return typeof reason === "string" && BOARD_DISMISSAL_SIT_REASONS.has(reason);
}

/** Bound for the display-only push-confirm last error. */
export const PUSH_DETAIL_LAST_ERROR_MAX = 300;
const PUSH_DETAIL_OTHER_MAX = 500;

interface PushExhaustedBoardRow {
  owner: string;
  repo: string;
  prNumber: number;
  expectedSha?: string | null;
  branch?: string | null;
  lastError?: string | null;
}

/** Display-only push-confirm detail. Never copied into commit/headSha. */
export interface PushExhaustedDetail {
  expectedCommit?: string;
  expectedSha?: string;
  branch?: string;
  lastError?: string;
}

export interface PushExhaustedBoardStore {
  pushConfirm?: {
    listExhausted(limit: number): Promise<PushExhaustedBoardRow[]>;
  };
}

function boundedRedactedText(
  value: unknown,
  secrets: readonly (string | undefined)[],
  max: number
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const bounded = redactGitSecrets(trimmed, secrets).slice(0, max).trim();
  return bounded === "" ? undefined : bounded;
}

function pushExhaustedKey(owner: string, repo: string, prNumber: number): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}#${prNumber}`;
}

/** Load exhausted push confirmations keyed by repository and pull number for board display. */
export async function loadPushExhaustedDetails(
  store: PushExhaustedBoardStore,
  secrets: readonly (string | undefined)[]
): Promise<Map<string, PushExhaustedDetail>> {
  const out = new Map<string, PushExhaustedDetail>();
  if (!store?.pushConfirm || typeof store.pushConfirm.listExhausted !== "function") return out;
  try {
    const rows = await store.pushConfirm.listExhausted(500);
    if (!Array.isArray(rows)) return out;
    for (const row of rows) {
      if (!row || typeof row.owner !== "string" || typeof row.repo !== "string") continue;
      if (typeof row.prNumber !== "number" || !Number.isFinite(row.prNumber)) continue;
      const rawExpected = row.expectedSha ?? (row as { expectedCommit?: unknown }).expectedCommit;
      const expected = boundedRedactedText(rawExpected, secrets, PUSH_DETAIL_OTHER_MAX);
      const branch = boundedRedactedText(row.branch, secrets, PUSH_DETAIL_OTHER_MAX);
      const lastError = boundedRedactedText(row.lastError, secrets, PUSH_DETAIL_LAST_ERROR_MAX);
      const detail: PushExhaustedDetail = {};
      if (expected !== undefined) {
        detail.expectedCommit = expected;
        detail.expectedSha = expected;
      }
      if (branch !== undefined) detail.branch = branch;
      if (lastError !== undefined) detail.lastError = lastError;
      if (Object.keys(detail).length > 0) {
        out.set(pushExhaustedKey(row.owner, row.repo, row.prNumber), detail);
      }
    }
  } catch {
    // Best-effort display detail: a push-confirm read never fails the board.
  }
  return out;
}

function firstTextField(rec: Record<string, unknown>, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = rec[name];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

/** Keep display-only push-confirm fields from an untrusted peer payload, bounded and redacted. */
export function peerPushDetailFields(
  rec: Record<string, unknown>,
  secrets: readonly (string | undefined)[]
): PushExhaustedDetail {
  const nestedRaw = rec.pushConfirm ?? rec.push_confirm;
  const nested =
    nestedRaw && typeof nestedRaw === "object" && !Array.isArray(nestedRaw)
      ? (nestedRaw as Record<string, unknown>)
      : {};
  const source = { ...nested, ...rec };
  const detail: PushExhaustedDetail = {};
  const expected = boundedRedactedText(
    firstTextField(source, ["expectedCommit", "expectedSha", "pushExpectedCommit", "pushExpectedSha"]),
    secrets,
    PUSH_DETAIL_OTHER_MAX
  );
  if (expected !== undefined) {
    detail.expectedCommit = expected;
    detail.expectedSha = expected;
  }
  const branch = boundedRedactedText(firstTextField(source, ["branch", "pushBranch"]), secrets, PUSH_DETAIL_OTHER_MAX);
  if (branch !== undefined) detail.branch = branch;
  const lastError = boundedRedactedText(
    firstTextField(source, ["lastError", "pushLastError"]),
    secrets,
    PUSH_DETAIL_LAST_ERROR_MAX
  );
  if (lastError !== undefined) detail.lastError = lastError;
  return detail;
}
