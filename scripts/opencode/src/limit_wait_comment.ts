/**
 * Wait comment for worker jobs parked on a limit (jumi#1544).
 *
 * One bot-owned comment per issue (implement) or pull request (follow-up and
 * conflict). It names the newest queued worker task on that target and the
 * recorded limit in plain words, says Jumi checks automatically and shows the
 * next check minute when one is known. The same comment is reused and edited
 * only when the task, limit or displayed minute changes; it is never deleted.
 * When no waiting task remains the body is edited to "This wait has ended."
 *
 * Forge failures are caught: the job's state, attempt count, due time and
 * model calls are never changed by a failed post or edit. A durable notice
 * record keeps the target pending so the router/worker tick finishes the
 * stale edit once access returns. Other comments (questions, failures, the
 * progress sticky) are never touched.
 */

import { MAX_API_KEY_USD_PER_MONTH_ENV } from "./api_key_spend.ts";
import { ISSUE_WORK_NEW_ISSUE_LIMIT_NAME, ISSUE_WORK_OPEN_PR_LIMIT_NAME } from "./issue_work_limit.ts";
import {
  type LimitWaitNoticeFields,
  type LimitWaitNoticeRecord,
  limitWaitNoticesOf,
  type QueuedLimitWaitRow,
} from "./limit_wait_comment_store.ts";
import { type LimitWaitMarker, parseLimitWaitMarker } from "./model_run_limit.ts";
import { MAX_MODEL_RUNS_PER_24H_ENV } from "./model_run_types.ts";
import { fromBase64Url, toBase64Url } from "./pi_credit_marker.ts";
import { isOwnerFileUnreadableError, type RepoMode, type RepoModeRepoApi, resolveRepoMode } from "./repo_settings.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { MAX_QUOTA_PERCENT_5H_ENV, MAX_QUOTA_PERCENT_WEEKLY_ENV } from "./subscription_quota.ts";
import { errorMessage } from "./util/error.ts";

const LIMIT_WAIT_COMMENT_MARKER_PREFIX = "<!-- jumi-limit-wait:";
const STATE_MARKER_PREFIX = "<!-- jumi-limit-wait-state:";
const WAIT_ENDED_TEXT = "This wait has ended.";
const UNKNOWN_LIMIT_CAUSE = "a limit";
const LIMIT_WAIT_RETRY_MS = 5 * 60_000;
const LIMIT_WAIT_CLAIM_TTL_MS = 2 * 60_000;

const TASK_LABELS: Record<string, string> = {
  implement: "implementation",
  "follow-up": "follow-up",
  conflict: "conflict resolution",
};

const LIMIT_CAUSES: Record<string, string> = {
  [MAX_MODEL_RUNS_PER_24H_ENV]: "model starts per 24 hours",
  [MAX_QUOTA_PERCENT_5H_ENV]: "five-hour subscription use",
  [MAX_QUOTA_PERCENT_WEEKLY_ENV]: "weekly subscription use",
  [MAX_API_KEY_USD_PER_MONTH_ENV]: "monthly API key spending",
  [ISSUE_WORK_NEW_ISSUE_LIMIT_NAME]: "new issues per day",
  [ISSUE_WORK_OPEN_PR_LIMIT_NAME]: "open Jumi PRs per repository",
};

const KNOWN_TASK_LABELS = new Set(Object.values(TASK_LABELS));
const KNOWN_LIMIT_CAUSES = new Set(Object.values(LIMIT_CAUSES));

interface LimitWaitCommentTarget {
  owner: string;
  repo: string;
  number: number;
}

interface LimitWaitCommentApi {
  findStickyIssueComment(
    owner: string,
    repo: string,
    index: number,
    botUsername: string,
    marker: string
  ): Promise<{ id: number; body?: string } | undefined>;
  createIssueComment(owner: string, repo: string, index: number, body: string): Promise<unknown>;
  updateIssueComment(owner: string, repo: string, index: number, body: string): Promise<unknown>;
}

interface LimitWaitCommentState {
  v: 1;
  ended?: true;
  rowId?: number;
  task?: string;
  cause?: string;
  time?: string | null;
}

function limitWaitCommentMarker(owner: string, repo: string, number: number): string {
  return `${LIMIT_WAIT_COMMENT_MARKER_PREFIX}${owner}/${repo}#${number} -->`;
}

function limitWaitCommentTarget(row: {
  kind: string;
  owner: string;
  repo: string;
  issueNumber: number | null;
  prNumber: number;
}): LimitWaitCommentTarget | undefined {
  if (row.kind === "implement") {
    const number = row.issueNumber;
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return undefined;
    return { owner: row.owner, repo: row.repo, number };
  }
  if (row.kind === "follow-up" || row.kind === "conflict") {
    const number = row.prNumber;
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return undefined;
    return { owner: row.owner, repo: row.repo, number };
  }
  return undefined;
}

function limitWaitTaskLabel(kind: string): string | undefined {
  return TASK_LABELS[kind];
}

/** Plain words for every recorded limit; unfamiliar names stay "a limit". */
function limitWaitLimitLabel(limitName: string): string {
  return LIMIT_CAUSES[limitName] ?? UNKNOWN_LIMIT_CAUSE;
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

function limitWaitCheckTimeForMarker(marker: LimitWaitMarker): string | undefined {
  if (marker.limitName === ISSUE_WORK_OPEN_PR_LIMIT_NAME) return undefined;
  if (typeof marker.limit === "number" && marker.limit <= 0) return undefined;
  if (!Number.isFinite(marker.dueAtMs) || marker.dueAtMs <= marker.parkedAtMs) return undefined;
  return formatLimitWaitCheckTime(marker.dueAtMs);
}

function encodeWaitState(state: LimitWaitCommentState): string {
  return toBase64Url(JSON.stringify(state));
}

function decodeWaitState(token: string): LimitWaitCommentState | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(token)) return undefined;
  const raw = fromBase64Url(token);
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const rec = parsed as Record<string, unknown>;
  if (rec.v !== 1) return undefined;
  if (rec.ended === true) return { v: 1, ended: true };
  if (rec.ended !== undefined) return undefined;
  const rowId = rec.rowId;
  const task = rec.task;
  const cause = rec.cause;
  const time = rec.time;
  if (typeof rowId !== "number" || !Number.isSafeInteger(rowId) || rowId <= 0) return undefined;
  if (typeof task !== "string" || !KNOWN_TASK_LABELS.has(task)) return undefined;
  if (typeof cause !== "string" || (cause !== UNKNOWN_LIMIT_CAUSE && !KNOWN_LIMIT_CAUSES.has(cause))) return undefined;
  if (time !== null && (typeof time !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/.test(time)))
    return undefined;
  return { v: 1, rowId, task, cause, time: time === null ? null : time };
}

function renderLimitWaitText(state: LimitWaitCommentState): string {
  if (state.ended === true) return WAIT_ENDED_TEXT;
  const task = state.task ?? "worker";
  const cause = state.cause ?? UNKNOWN_LIMIT_CAUSE;
  const opening =
    cause === UNKNOWN_LIMIT_CAUSE
      ? `Jumi's ${task} task is waiting on a limit.`
      : `Jumi's ${task} task is waiting on a limit: ${cause}.`;
  const automatic = "Jumi checks automatically and no action is needed.";
  const check = state.time ? ` Next check: ${state.time} or sooner.` : "";
  return `${opening} ${automatic}${check}`;
}

function renderLimitWaitCommentBody(owner: string, repo: string, number: number, state: LimitWaitCommentState): string {
  const marker = limitWaitCommentMarker(owner, repo, number);
  const token = encodeWaitState(state);
  return `${marker}\n${STATE_MARKER_PREFIX}${token} -->\n${renderLimitWaitText(state)}`;
}

interface ParsedComment {
  state: LimitWaitCommentState;
  token: string;
}

function parseOwnedComment(body: string | undefined, marker: string): ParsedComment | undefined {
  if (typeof body !== "string") return undefined;
  const prefix = `${marker}\n${STATE_MARKER_PREFIX}`;
  if (!body.startsWith(prefix)) return undefined;
  const end = body.indexOf(" -->\n", prefix.length);
  if (end < 0) return undefined;
  const token = body.slice(prefix.length, end);
  const text = body.slice(end + 5);
  const state = decodeWaitState(token);
  if (!state) return undefined;
  if (renderLimitWaitText(state) !== text) return undefined;
  return { state, token };
}

interface DesiredWait {
  rowId: number;
  key: string;
  body: string;
}

function buildDesiredWait(
  target: LimitWaitCommentTarget,
  row: QueuedLimitWaitRow,
  marker: LimitWaitMarker
): DesiredWait | undefined {
  const task = limitWaitTaskLabel(row.kind);
  if (!task) return undefined;
  const cause = limitWaitLimitLabel(marker.limitName);
  const time = limitWaitCheckTimeForMarker(marker) ?? null;
  const state: LimitWaitCommentState = { v: 1, rowId: row.id, task, cause, time };
  const key = encodeWaitState(state);
  return {
    rowId: row.id,
    key,
    body: renderLimitWaitCommentBody(target.owner, target.repo, target.number, state),
  };
}

function endedWait(target: LimitWaitCommentTarget): DesiredWait {
  const state: LimitWaitCommentState = { v: 1, ended: true };
  return {
    rowId: 0,
    key: encodeWaitState(state),
    body: renderLimitWaitCommentBody(target.owner, target.repo, target.number, state),
  };
}

function rowHasTarget(row: QueuedLimitWaitRow, target: LimitWaitCommentTarget): boolean {
  if (row.kind === "implement") return row.issueNumber === target.number;
  if (row.kind === "follow-up" || row.kind === "conflict") return row.prNumber === target.number;
  return false;
}

async function listQueuedLimitWaits(
  store: ReviewJobStore,
  target: LimitWaitCommentTarget
): Promise<QueuedLimitWaitRow[]> {
  if (typeof store.listQueuedLimitWaitRows === "function") {
    return store.listQueuedLimitWaitRows(target.owner, target.repo, target.number);
  }
  if (typeof store.listRowsForNumber === "function") {
    const rows = await store.listRowsForNumber(target.owner, target.repo, target.number, 50);
    return rows
      .filter(
        (row) =>
          row.owner === target.owner &&
          row.repo === target.repo &&
          row.state === "queued" &&
          typeof row.error === "string" &&
          row.error.startsWith("limit-wait:")
      )
      .map((row) => ({
        id: row.id,
        kind: row.kind,
        owner: row.owner,
        repo: row.repo,
        issueNumber: row.issueNumber,
        prNumber: row.prNumber,
        state: row.state,
        error: row.error,
        createdAt: row.createdAt,
      }))
      .filter((row) => rowHasTarget(row, target))
      .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
  }
  return [];
}

function desiredFromRows(rows: readonly QueuedLimitWaitRow[], target: LimitWaitCommentTarget): DesiredWait | undefined {
  const sorted = [...rows].sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
  for (const row of sorted) {
    if (!rowHasTarget(row, target)) continue;
    const marker = parseLimitWaitMarker(row.error);
    if (!marker) continue;
    const desired = buildDesiredWait(target, row, marker);
    if (desired) return desired;
  }
  return undefined;
}

async function rowIsStillActiveLimitWait(
  store: ReviewJobStore,
  rowId: number,
  target: LimitWaitCommentTarget
): Promise<boolean> {
  if (typeof store.get !== "function") return false;
  let row: ReviewJobRecord | undefined;
  try {
    row = await store.get(rowId);
  } catch {
    return true;
  }
  if (!row) return false;
  if (row.owner !== target.owner || row.repo !== target.repo) return false;
  if (row.state !== "queued") return false;
  const marker = parseLimitWaitMarker(row.error);
  if (!marker) return false;
  const rowTarget = limitWaitCommentTarget(row);
  return rowTarget?.number === target.number;
}

function hasCommentApi(api: unknown): api is LimitWaitCommentApi {
  const candidate = api as Partial<LimitWaitCommentApi> | null | undefined;
  return (
    !!candidate &&
    typeof candidate.findStickyIssueComment === "function" &&
    typeof candidate.createIssueComment === "function" &&
    typeof candidate.updateIssueComment === "function"
  );
}

function commentIdOf(created: unknown): number | null {
  if (!created || typeof created !== "object") return null;
  const id = (created as { id?: unknown }).id;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
}

function recordShowsDesired(record: LimitWaitNoticeRecord, desired: DesiredWait): boolean {
  return (
    !record.needsCheck &&
    record.waitKey === desired.key &&
    record.body === desired.body &&
    record.waitRowId === desired.rowId
  );
}

async function releaseNoticeClaim(
  store: ReviewJobStore,
  target: LimitWaitCommentTarget,
  token: string,
  retryAfter: number | null,
  logger: (message: string) => void
): Promise<void> {
  const notices = limitWaitNoticesOf(store);
  if (!notices) return;
  try {
    await notices.release(target.owner, target.repo, target.number, token, retryAfter);
  } catch (err) {
    logger(`limit wait claim release failed ${target.owner}/${target.repo}#${target.number}: ${errorMessage(err)}`);
  }
}

async function confirmNotice(
  store: ReviewJobStore,
  target: LimitWaitCommentTarget,
  token: string | null,
  fields: LimitWaitNoticeFields,
  logger: (message: string) => void
): Promise<boolean> {
  const notices = limitWaitNoticesOf(store);
  if (!notices) return true;
  if (token === null) return false;
  try {
    return await notices.confirm(target.owner, target.repo, target.number, token, fields);
  } catch (err) {
    logger(`limit wait notice save failed ${target.owner}/${target.repo}#${target.number}: ${errorMessage(err)}`);
    return false;
  }
}

async function confirmDesiredNotice(
  store: ReviewJobStore,
  target: LimitWaitCommentTarget,
  token: string | null,
  commentId: number | null,
  desired: DesiredWait,
  logger: (message: string) => void
): Promise<boolean> {
  return confirmNotice(
    store,
    target,
    token,
    {
      commentId,
      body: desired.body,
      waitKey: desired.key,
      waitRowId: desired.rowId > 0 ? desired.rowId : null,
      updatedAt: Date.now(),
    },
    logger
  );
}

async function deleteClaimedNotice(
  store: ReviewJobStore,
  target: LimitWaitCommentTarget,
  token: string | null,
  logger: (message: string) => void
): Promise<boolean> {
  const notices = limitWaitNoticesOf(store);
  if (!notices) return true;
  if (token === null) return false;
  try {
    return await notices.deleteClaimed(target.owner, target.repo, target.number, token);
  } catch (err) {
    logger(`limit wait notice delete failed ${target.owner}/${target.repo}#${target.number}: ${errorMessage(err)}`);
    return false;
  }
}

async function markNoticeNeedsCheck(
  store: ReviewJobStore,
  target: LimitWaitCommentTarget,
  commentId: number | null,
  nowMs: number,
  logger: (message: string) => void
): Promise<void> {
  const notices = limitWaitNoticesOf(store);
  if (!notices) return;
  try {
    await notices.markNeedsCheck(target.owner, target.repo, target.number, commentId, nowMs);
  } catch (err) {
    logger(`limit wait notice check mark failed ${target.owner}/${target.repo}#${target.number}: ${errorMessage(err)}`);
  }
}

type OwnedCommentLookup =
  | { kind: "found"; existing: { id: number; body?: string }; parsed: ParsedComment }
  | { kind: "missing" }
  | { kind: "stop" };

async function findOwnedLimitWaitComment(opts: {
  api: LimitWaitCommentApi;
  target: LimitWaitCommentTarget;
  botUsername: string;
  marker: string;
  label: string;
  logger: (message: string) => void;
}): Promise<OwnedCommentLookup> {
  let existing: { id: number; body?: string } | undefined;
  try {
    existing = await opts.api.findStickyIssueComment(
      opts.target.owner,
      opts.target.repo,
      opts.target.number,
      opts.botUsername,
      opts.marker
    );
  } catch (err) {
    opts.logger(`limit wait comment lookup failed ${opts.label}: ${errorMessage(err)}`);
    return { kind: "stop" };
  }
  if (!existing) return { kind: "missing" };
  const parsed = parseOwnedComment(existing.body, opts.marker);
  if (!parsed) {
    opts.logger(`limit wait comment ownership unclear ${opts.label}; leaving it alone`);
    return { kind: "stop" };
  }
  return { kind: "found", existing, parsed };
}

type NewerWaitState = { active: false } | { active: true; fresh?: DesiredWait };

async function newerWaitState(
  store: ReviewJobStore,
  target: LimitWaitCommentTarget,
  rowId: number
): Promise<NewerWaitState> {
  if (!(await rowIsStillActiveLimitWait(store, rowId, target))) return { active: false };
  let fresh: QueuedLimitWaitRow[] = [];
  try {
    fresh = await listQueuedLimitWaits(store, target);
  } catch {
    return { active: true };
  }
  const desired = desiredFromRows(fresh, target);
  return desired ? { active: true, fresh: desired } : { active: true };
}

type LimitWaitClock = number | (() => number);

function resolveLimitWaitNowMs(clock: LimitWaitClock | undefined): number {
  return typeof clock === "function" ? clock() : (clock ?? Date.now());
}

export interface ReconcileLimitWaitCommentOpts {
  store: ReviewJobStore;
  api: unknown;
  botUsername: string;
  target: LimitWaitCommentTarget;
  logger?: (message: string) => void;
  /**
   * Clock used for claim expiry and the five-minute failed-attempt retry floor.
   * A getter is only called after the target proves it has a wait or notice to
   * reconcile, so idle ticks never consume an injected seam clock.
   */
  nowMs?: LimitWaitClock;
  /** Row whose model run just started: its wait has ended even while the lease is held. */
  resumedRowId?: number;
  /** Jumi is off for this repository: never start a notice, only finish an existing one. */
  forceEnded?: boolean;
}

export async function reconcileLimitWaitComment(opts: ReconcileLimitWaitCommentOpts): Promise<void> {
  const logger = opts.logger ?? (() => undefined);
  const { store, target } = opts;
  if (!store) return;
  const currentNowMs = (): number => resolveLimitWaitNowMs(opts.nowMs);
  const failureRetryAfter = (): number => currentNowMs() + LIMIT_WAIT_RETRY_MS;
  const label = `${target.owner}/${target.repo}#${target.number}`;
  let claimToken: string | null = null;
  const releaseClaim = async (retryAfter: number | null): Promise<void> => {
    if (claimToken === null) return;
    const token = claimToken;
    claimToken = null;
    await releaseNoticeClaim(store, target, token, retryAfter, logger);
  };
  const refreshDesired = async (): Promise<{ ok: true; desired: DesiredWait | undefined } | { ok: false }> => {
    if (opts.forceEnded === true) return { ok: true, desired: undefined };
    try {
      const rows = await listQueuedLimitWaits(store, target);
      return { ok: true, desired: desiredFromRows(rows, target) };
    } catch (err) {
      logger(`limit wait rows read failed ${label}: ${errorMessage(err)}`);
      return { ok: false };
    }
  };
  try {
    const notices = limitWaitNoticesOf(store);
    let record: LimitWaitNoticeRecord | undefined;
    if (notices) {
      try {
        record = await notices.get(target.owner, target.repo, target.number);
      } catch (err) {
        logger(`limit wait notice read failed ${label}: ${errorMessage(err)}`);
        return;
      }
    }
    if (opts.forceEnded === true && !record) return;
    const initialDesired = await refreshDesired();
    if (!initialDesired.ok) return;
    let desiredWait = initialDesired.desired;
    if (desiredWait && record && recordShowsDesired(record, desiredWait)) return;
    if (!desiredWait && !record) return;
    if (notices) {
      const token = crypto.randomUUID();
      const claimNowMs = currentNowMs();
      let claimed: LimitWaitNoticeRecord | undefined;
      try {
        claimed = await notices.claim(target.owner, target.repo, target.number, {
          token,
          nowMs: claimNowMs,
          expiresAtMs: claimNowMs + LIMIT_WAIT_CLAIM_TTL_MS,
          ...(desiredWait
            ? {
                initial: {
                  commentId: null,
                  body: null,
                  waitKey: null,
                  waitRowId: null,
                  updatedAt: claimNowMs,
                },
              }
            : {}),
        });
      } catch (err) {
        logger(`limit wait claim failed ${label}: ${errorMessage(err)}`);
        return;
      }
      if (!claimed) return;
      claimToken = token;
      record = claimed;
      // The wait may have changed while another process held the claim.
      const afterClaim = await refreshDesired();
      if (!afterClaim.ok) {
        await releaseClaim(null);
        return;
      }
      desiredWait = afterClaim.desired;
      if (desiredWait && record && recordShowsDesired(record, desiredWait)) {
        await releaseClaim(null);
        return;
      }
    }
    const stillHoldingClaim = async (): Promise<boolean> => {
      if (!notices) return true;
      if (claimToken === null) return false;
      try {
        const current = await notices.get(target.owner, target.repo, target.number);
        return current?.claimToken === claimToken;
      } catch (err) {
        logger(`limit wait claim check failed ${label}: ${errorMessage(err)}`);
        return false;
      }
    };
    const confirmWritten = async (commentId: number | null, desired: DesiredWait): Promise<boolean> => {
      const confirmed = await confirmDesiredNotice(store, target, claimToken, commentId, desired, logger);
      if (!confirmed && claimToken !== null) {
        // The forge write may have landed after another process took over the
        // claim: keep the newer confirmed body and force the next pass to
        // verify the visible comment.
        await markNoticeNeedsCheck(store, target, commentId, currentNowMs(), logger);
      }
      return confirmed;
    };
    const applyDesiredToExisting = async (
      existing: { id: number; body?: string },
      parsed: ParsedComment | undefined,
      freshDesired: DesiredWait
    ): Promise<void> => {
      let desired = freshDesired;
      if (
        parsed &&
        parsed.state.ended !== true &&
        typeof parsed.state.rowId === "number" &&
        parsed.state.rowId > desired.rowId
      ) {
        const newer = await newerWaitState(store, target, parsed.state.rowId);
        if (newer.active) {
          // A newer wait row already owns the comment (or arrived after this
          // read): never overwrite it with an older wait.
          if (!newer.fresh || newer.fresh.rowId <= parsed.state.rowId) {
            if (newer.fresh && newer.fresh.rowId === parsed.state.rowId && existing.body === newer.fresh.body) {
              await confirmWritten(existing.id, newer.fresh);
            }
            await releaseClaim(null);
            return;
          }
          desired = newer.fresh;
        }
      }
      if (existing.body === desired.body) {
        await confirmWritten(existing.id, desired);
        await releaseClaim(null);
        return;
      }
      if (!(await stillHoldingClaim())) {
        await releaseClaim(null);
        return;
      }
      try {
        await (opts.api as LimitWaitCommentApi).updateIssueComment(
          target.owner,
          target.repo,
          existing.id,
          desired.body
        );
      } catch (err) {
        logger(`limit wait comment edit failed ${label}: ${errorMessage(err)}`);
        await releaseClaim(failureRetryAfter());
        return;
      }
      await confirmWritten(existing.id, desired);
      await releaseClaim(null);
    };
    const rearmPendingNotice = async (): Promise<void> => {
      if (!notices) return;
      const token = crypto.randomUUID();
      const at = currentNowMs();
      try {
        const reclaimed = await notices.claim(target.owner, target.repo, target.number, {
          token,
          nowMs: at,
          expiresAtMs: at + LIMIT_WAIT_CLAIM_TTL_MS,
          initial: {
            commentId: null,
            body: null,
            waitKey: null,
            waitRowId: null,
            updatedAt: at,
          },
        });
        if (reclaimed) await releaseNoticeClaim(store, target, token, null, logger);
      } catch (err) {
        logger(`limit wait notice rearm failed ${label}: ${errorMessage(err)}`);
      }
    };
    const settleEndedNotice = async (
      existing: { id: number; body?: string } | undefined,
      ended: DesiredWait
    ): Promise<void> => {
      // A wait may have been parked while this pass read or edited the forge:
      // check the ledger again right before dropping the notice record.
      const afterEnded = await refreshDesired();
      if (!afterEnded.ok || afterEnded.desired) {
        if (existing) await confirmWritten(existing.id, ended);
        await releaseClaim(null);
        return;
      }
      const deleted = await deleteClaimedNotice(store, target, claimToken, logger);
      if (!deleted) {
        if (claimToken !== null && existing) {
          await markNoticeNeedsCheck(store, target, existing.id, currentNowMs(), logger);
        }
        await releaseClaim(null);
        return;
      }
      claimToken = null;
      // A park between the last read and the delete had its claim refused by
      // this pass; put a pending record back so the next tick shows it.
      const afterDelete = await refreshDesired();
      if (!afterDelete.ok || afterDelete.desired) await rearmPendingNotice();
    };
    const applyEndedToExisting = async (
      existing: { id: number; body?: string },
      parsed: ParsedComment | undefined,
      ended: DesiredWait
    ): Promise<void> => {
      if (opts.forceEnded !== true && parsed && parsed.state.ended !== true && typeof parsed.state.rowId === "number") {
        const newer = await newerWaitState(store, target, parsed.state.rowId);
        if (newer.active) {
          // A newer wait landed after this pass read the ledger: never end it.
          if (!newer.fresh) {
            await releaseClaim(null);
            return;
          }
          await applyDesiredToExisting(existing, parsed, newer.fresh);
          return;
        }
      }
      if (existing.body !== ended.body) {
        if (!(await stillHoldingClaim())) {
          await releaseClaim(null);
          return;
        }
        try {
          await (opts.api as LimitWaitCommentApi).updateIssueComment(
            target.owner,
            target.repo,
            existing.id,
            ended.body
          );
        } catch (err) {
          logger(`limit wait comment end failed ${label}: ${errorMessage(err)}`);
          await releaseClaim(failureRetryAfter());
          return;
        }
      }
      await settleEndedNotice(existing, ended);
    };
    const ended = endedWait(target);
    const marker = limitWaitCommentMarker(target.owner, target.repo, target.number);
    const lookupExisting = async (): Promise<
      | { kind: "found"; existing: { id: number; body?: string }; parsed?: ParsedComment }
      | { kind: "missing" }
      | { kind: "stop" }
      | { kind: "unavailable" }
    > => {
      if (!opts.botUsername) {
        // Direct close/reconcile calls without the bot login fall back to the
        // comment Jumi recorded for this target instead of searching.
        const commentId = record?.commentId ?? null;
        if (commentId == null) return { kind: "missing" };
        if (typeof (opts.api as Partial<LimitWaitCommentApi> | undefined)?.updateIssueComment !== "function") {
          logger(`limit wait comment api unavailable ${label}`);
          return { kind: "unavailable" };
        }
        const body = record && !record.needsCheck ? record.body : null;
        if (body == null) return { kind: "found", existing: { id: commentId } };
        const parsed = parseOwnedComment(body, marker);
        return {
          kind: "found",
          existing: { id: commentId, body },
          ...(parsed ? { parsed } : {}),
        };
      }
      if (!hasCommentApi(opts.api)) {
        logger(`limit wait comment api unavailable ${label}`);
        return { kind: "unavailable" };
      }
      return findOwnedLimitWaitComment({
        api: opts.api,
        target,
        botUsername: opts.botUsername,
        marker,
        label,
        logger,
      });
    };
    if (desiredWait) {
      const lookup = await lookupExisting();
      if (lookup.kind === "stop") {
        await releaseClaim(failureRetryAfter());
        return;
      }
      if (lookup.kind === "unavailable") {
        await releaseClaim(null);
        return;
      }
      const afterFind = await refreshDesired();
      if (!afterFind.ok) {
        await releaseClaim(null);
        return;
      }
      if (lookup.kind === "found") {
        if (!afterFind.desired) {
          await applyEndedToExisting(lookup.existing, lookup.parsed, ended);
          return;
        }
        await applyDesiredToExisting(lookup.existing, lookup.parsed, afterFind.desired);
        return;
      }
      if (!afterFind.desired) {
        await settleEndedNotice(undefined, ended);
        return;
      }
      if (!opts.botUsername) {
        await releaseClaim(null);
        return;
      }
      desiredWait = afterFind.desired;
      if (!(await stillHoldingClaim())) {
        await releaseClaim(null);
        return;
      }
      let created: unknown;
      try {
        created = await (opts.api as LimitWaitCommentApi).createIssueComment(
          target.owner,
          target.repo,
          target.number,
          desiredWait.body
        );
      } catch (err) {
        logger(`limit wait comment post failed ${label}: ${errorMessage(err)}`);
        await releaseClaim(failureRetryAfter());
        return;
      }
      await confirmWritten(commentIdOf(created), desiredWait);
      await releaseClaim(null);
      return;
    }

    // No queued limit wait remains for this target.
    if (!record) {
      await releaseClaim(null);
      return;
    }
    if (opts.forceEnded !== true && record.waitRowId != null && opts.resumedRowId !== record.waitRowId) {
      let heldRow: ReviewJobRecord | undefined;
      try {
        heldRow = await store.get(record.waitRowId);
      } catch (err) {
        logger(`limit wait resume read failed ${label}: ${errorMessage(err)}`);
        await releaseClaim(null);
        return;
      }
      if (heldRow && heldRow.state === "leased") {
        // An early check leased the job but has not run a model yet: keep the
        // comment through the check instead of ending and reposting it.
        await releaseClaim(null);
        return;
      }
    }
    const lookup = await lookupExisting();
    if (lookup.kind === "stop") {
      await releaseClaim(failureRetryAfter());
      return;
    }
    if (lookup.kind === "unavailable") {
      await releaseClaim(null);
      return;
    }
    if (lookup.kind === "missing") {
      await settleEndedNotice(undefined, ended);
      return;
    }
    const afterFind = await refreshDesired();
    if (!afterFind.ok) {
      await releaseClaim(null);
      return;
    }
    if (afterFind.desired) {
      await applyDesiredToExisting(lookup.existing, lookup.parsed, afterFind.desired);
      return;
    }
    await applyEndedToExisting(lookup.existing, lookup.parsed, ended);
    return;
  } catch (err) {
    logger(`limit wait comment reconcile failed ${label}: ${errorMessage(err)}`);
    await releaseClaim(null);
  }
}

/** Finish any existing wait notice after its issue or pull request closed. */
export async function reconcileLimitWaitCommentForClosedTarget(opts: {
  store: ReviewJobStore;
  api: unknown;
  botUsername: string;
  target: LimitWaitCommentTarget;
  logger?: (message: string) => void;
}): Promise<void> {
  await reconcileLimitWaitComment({
    store: opts.store,
    api: opts.api,
    botUsername: opts.botUsername,
    target: opts.target,
    forceEnded: true,
    ...(opts.logger ? { logger: opts.logger } : {}),
  });
}

export async function reconcileLimitWaitCommentForRow(opts: {
  store: ReviewJobStore;
  api: unknown;
  botUsername: string;
  row: Pick<ReviewJobRecord, "kind" | "owner" | "repo" | "issueNumber" | "prNumber">;
  logger?: (message: string) => void;
  nowMs?: LimitWaitClock;
  resumedRowId?: number;
}): Promise<void> {
  const target = limitWaitCommentTarget(opts.row);
  if (!target) return;
  await reconcileLimitWaitComment({
    store: opts.store,
    api: opts.api,
    botUsername: opts.botUsername,
    target,
    ...(opts.logger ? { logger: opts.logger } : {}),
    ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
    ...(opts.resumedRowId !== undefined ? { resumedRowId: opts.resumedRowId } : {}),
  });
}

/** Finish the wait comment after the first model admission of a lease (cheap when no notice exists). */
export async function reconcileResumedLimitWaitCommentForRow(opts: {
  store: ReviewJobStore;
  api: unknown;
  botUsername: string;
  row: Pick<ReviewJobRecord, "id" | "kind" | "owner" | "repo" | "issueNumber" | "prNumber">;
  logger?: (message: string) => void;
  nowMs?: LimitWaitClock;
}): Promise<void> {
  const target = limitWaitCommentTarget(opts.row);
  if (!target) return;
  const notices = limitWaitNoticesOf(opts.store);
  if (!notices) return;
  let record: LimitWaitNoticeRecord | undefined;
  try {
    record = await notices.get(target.owner, target.repo, target.number);
  } catch {
    return;
  }
  if (!record) return;
  await reconcileLimitWaitComment({
    store: opts.store,
    api: opts.api,
    botUsername: opts.botUsername,
    target,
    resumedRowId: opts.row.id,
    ...(opts.logger ? { logger: opts.logger } : {}),
    ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
  });
}

/** Reconcile every notice record for a repository (cancel/close/replacement paths). */
export async function reconcileLimitWaitCommentsForRepo(opts: {
  store: ReviewJobStore;
  api: unknown;
  botUsername: string;
  owner: string;
  repo: string;
  logger?: (message: string) => void;
  nowMs?: LimitWaitClock;
  forceEnded?: boolean;
}): Promise<void> {
  const notices = limitWaitNoticesOf(opts.store);
  if (!notices) return;
  let records: LimitWaitNoticeRecord[] = [];
  try {
    records = await notices.list(opts.owner, opts.repo);
  } catch (err) {
    opts.logger?.(`limit wait notices read failed ${opts.owner}/${opts.repo}: ${errorMessage(err)}`);
    return;
  }
  if (records.length === 0) return;
  for (const record of records) {
    await reconcileLimitWaitComment({
      store: opts.store,
      api: opts.api,
      botUsername: opts.botUsername,
      target: { owner: record.owner, repo: record.repo, number: record.number },
      ...(opts.logger ? { logger: opts.logger } : {}),
      ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
      ...(opts.forceEnded ? { forceEnded: true } : {}),
    });
  }
}

/** Repository mode off/review-only: never start a notice, only finish existing ones. */
export async function finishLimitWaitCommentsForRepo(opts: {
  store: ReviewJobStore;
  api: unknown;
  botUsername: string;
  owner: string;
  repo: string;
  logger?: (message: string) => void;
  nowMs?: LimitWaitClock;
}): Promise<void> {
  await reconcileLimitWaitCommentsForRepo({ ...opts, forceEnded: true });
}

/** Router/worker tick reconciliation: finishes edits that failed during a forge outage. */
export async function reconcileLimitWaitCommentsOnTick(opts: {
  store: ReviewJobStore;
  api: unknown;
  botUsername: string;
  logger?: (message: string) => void;
  nowMs?: LimitWaitClock;
}): Promise<number> {
  const targets = new Map<string, LimitWaitCommentTarget>();
  const addTarget = (target: LimitWaitCommentTarget | undefined) => {
    if (!target) return;
    targets.set(`${target.owner.toLowerCase()}\0${target.repo.toLowerCase()}\0${target.number}`, target);
  };
  const notices = limitWaitNoticesOf(opts.store);
  if (notices) {
    let records: LimitWaitNoticeRecord[] = [];
    try {
      records = await notices.list();
    } catch (err) {
      opts.logger?.(`limit wait notices tick read failed: ${errorMessage(err)}`);
      return 0;
    }
    for (const record of records) {
      addTarget({ owner: record.owner, repo: record.repo, number: record.number });
    }
  }
  if (typeof opts.store.listQueuedLimitWaitTargets === "function") {
    let queuedTargets: { owner: string; repo: string; number: number }[] = [];
    try {
      queuedTargets = await opts.store.listQueuedLimitWaitTargets();
    } catch (err) {
      opts.logger?.(`limit wait queued targets tick read failed: ${errorMessage(err)}`);
      return 0;
    }
    const repoModes = new Map<string, RepoMode>();
    for (const target of queuedTargets) {
      const key = `${target.owner.toLowerCase()}\0${target.repo.toLowerCase()}\0${target.number}`;
      if (targets.has(key)) continue;
      // A queued row without a notice record may have been parked during a
      // ledger blip: create its notice only while the repository still runs
      // Jumi. Off and review-only repositories finish existing notices only.
      const repoKey = `${target.owner.toLowerCase()}\0${target.repo.toLowerCase()}`;
      let mode = repoModes.get(repoKey);
      if (mode === undefined) {
        try {
          mode = await resolveRepoMode(opts.api as RepoModeRepoApi, target.owner, target.repo, opts.logger);
        } catch (err) {
          mode = isOwnerFileUnreadableError(err) ? "off" : "full";
        }
        repoModes.set(repoKey, mode);
      }
      if (mode !== "full") continue;
      addTarget(target);
    }
  }
  if (targets.size === 0) return 0;
  for (const target of targets.values()) {
    await reconcileLimitWaitComment({
      store: opts.store,
      api: opts.api,
      botUsername: opts.botUsername,
      target,
      ...(opts.logger ? { logger: opts.logger } : {}),
      ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
    });
  }
  return targets.size;
}
