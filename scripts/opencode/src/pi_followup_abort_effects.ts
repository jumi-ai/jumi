/**
 * Durable recovery effects for aborted GitHub Pi follow-up recovery
 * (jumi#1357, closing jumi#1313).
 *
 * Every recovery state transition is one CAS write: on a failed or uncertain
 * write the durable row is reread, a durable target or advanced state is
 * recorded without replay, and only the missing effect is queued as a paced
 * pending transition. Retry delays and pending transitions are keyed by the
 * persistence root so thin store wrappers share them.
 */
import { isSameIssueOrPr } from "./pi_followup_abort_eligibility.ts";
import { nextPiFollowupAbortDueMs, nextPiFollowupAbortWriteRetryMs } from "./pi_followup_abort_schedule.ts";
import {
  listDuePiFollowupAbortSitRepairs,
  type PiFollowupAbortRecovery,
  type PiFollowupAbortRecoveryState,
  readPiFollowupAbortRecovery,
  writePiFollowupAbortRecovery,
} from "./pi_followup_abort_store.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import type { SqlClient } from "./sql_client.ts";
import { errorMessage } from "./util/error.ts";

/** Board sit kept when the single retry aborts again (fixed sit set; ledger holds the reason). */
const PI_FOLLOWUP_ABORT_EXHAUSTED_SIT = "terminal-result" as const;
/** Mutex sit suppressed only when demonstrably ownerless. */
export const PI_FOLLOWUP_ABORT_MUTEX_SIT = "repo-mutex" as const;

/** Store fields needed by durable recovery effects and sit repair. */
export type AbortEffectsStore = Pick<ReviewJobStore, "listInflight" | "sits"> & {
  sql?: SqlClient;
  rows?: ReviewJobRecord[];
};

/** Counters shared with the router tick result. */
export interface TransitionResultCounts {
  settled: number;
  deferred: number;
  exhausted: number;
}

interface PendingTransition {
  key: string;
  kind: "transition";
  sourceJobId: number;
  next: PiFollowupAbortRecovery;
  expected: { state: PiFollowupAbortRecoveryState; checks: number };
  nextAtMs: number;
  attempts: number;
}

const pendingEffects = new WeakMap<object, Map<string, PendingTransition>>();
const retryDelays = new WeakMap<object, Map<number, number>>();

function persistenceRoot(store: object): object {
  const sql = (store as { sql?: object }).sql;
  if (sql && typeof sql === "object") return sql;
  const rows = (store as { rows?: object }).rows;
  if (Array.isArray(rows)) return rows;
  return store;
}

function retryDelayMapFor(store: object): Map<number, number> {
  const root = persistenceRoot(store);
  let map = retryDelays.get(root);
  if (!map) {
    map = new Map();
    retryDelays.set(root, map);
  }
  return map;
}

export function delaySourceRetry(store: object, sourceJobId: number, untilMs: number): void {
  retryDelayMapFor(store).set(sourceJobId, untilMs);
}

export function sourceRetryDelayed(store: object, sourceJobId: number, nowMs: number): boolean {
  const map = retryDelayMapFor(store);
  const until = map.get(sourceJobId);
  if (until === undefined) return false;
  if (nowMs < until) return true;
  map.delete(sourceJobId);
  return false;
}

function pendingMapFor(store: object): Map<string, PendingTransition> {
  const root = persistenceRoot(store);
  let map = pendingEffects.get(root);
  if (!map) {
    map = new Map();
    pendingEffects.set(root, map);
  }
  return map;
}

export function recordTransition(
  store: object,
  sourceJobId: number,
  next: PiFollowupAbortRecovery,
  expected: { state: PiFollowupAbortRecoveryState; checks: number },
  nowMs: number,
  attempts = 1
): void {
  const map = pendingMapFor(store);
  const key = `transition:${sourceJobId}`;
  map.set(key, {
    key,
    kind: "transition",
    sourceJobId,
    next,
    expected,
    nextAtMs: nextPiFollowupAbortWriteRetryMs(nowMs, attempts),
    attempts,
  });
}

type TransitionAttempt =
  { status: "written" } | { status: "fresh"; fresh: PiFollowupAbortRecovery | undefined } | { status: "reread-failed" };

/** CAS write, then on failure/uncertainty reread the durable row once. */
async function attemptTransition(
  store: object,
  record: PiFollowupAbortRecovery,
  next: PiFollowupAbortRecovery,
  logger: (message: string) => void,
  label: string
): Promise<TransitionAttempt> {
  try {
    const written = await writePiFollowupAbortRecovery(store, next, {
      state: record.state,
      checks: record.checks,
    });
    if (written) return { status: "written" };
  } catch (err) {
    logger(`pi-abort-retry ${label} write failed row ${record.sourceJobId}: ${errorMessage(err)}`);
  }
  try {
    return { status: "fresh", fresh: await readPiFollowupAbortRecovery(store, record.sourceJobId) };
  } catch (err) {
    logger(`pi-abort-retry ${label} reread failed row ${record.sourceJobId}: ${errorMessage(err)}`);
    return { status: "reread-failed" };
  }
}

function recoveryMatchesDurable(fresh: PiFollowupAbortRecovery, target: PiFollowupAbortRecovery): boolean {
  return (
    fresh.state === target.state &&
    fresh.dueAtMs === target.dueAtMs &&
    fresh.deferrals === target.deferrals &&
    fresh.recoveryDelivery === target.recoveryDelivery &&
    fresh.retiredReason === target.retiredReason &&
    fresh.headSettled === target.headSettled &&
    fresh.sitPending === target.sitPending &&
    fresh.parkPending === target.parkPending
  );
}

function countPendingOutcome(target: PiFollowupAbortRecovery, result: TransitionResultCounts): void {
  if (target.state === "active") result.deferred += 1;
  else if (target.state === "exhausted") result.exhausted += 1;
  else if (target.state === "retired") result.settled += 1;
}

function postponePendingEffect(map: Map<string, PendingTransition>, effect: PendingTransition, nowMs: number): void {
  map.set(effect.key, {
    ...effect,
    attempts: effect.attempts + 1,
    nextAtMs: nextPiFollowupAbortWriteRetryMs(nowMs, effect.attempts + 1),
  });
}

export async function ensureExhaustedSit(
  sits: AbortEffectsStore["sits"] | undefined,
  store: Pick<ReviewJobStore, "listInflight">,
  owner: string,
  repo: string,
  issueNumber: number,
  prNumber: number,
  logger: (message: string) => void
): Promise<boolean> {
  if (!sits) return true;
  try {
    const existing = await sits.get(owner, repo, issueNumber);
    if (!existing) {
      await sits.remember(owner, repo, issueNumber, PI_FOLLOWUP_ABORT_EXHAUSTED_SIT);
      return true;
    }
    if (existing.reason !== PI_FOLLOWUP_ABORT_MUTEX_SIT) return true;
    // A surviving mutex would hide exhaustion behind the old sit, so
    // overwrite a demonstrably ownerless mutex with the terminal result. An
    // owned mutex (a live holder for this issue/PR) or an unreadable ledger
    // keeps the mutex; non-mutex sits are preserved.
    let live = true;
    try {
      const inflight = await store.listInflight(200);
      live = inflight.some(
        (entry) =>
          entry.owner === owner &&
          entry.repo === repo &&
          isSameIssueOrPr(entry, issueNumber, prNumber) &&
          (entry.state === "queued" || entry.state === "leased")
      );
    } catch (err) {
      logger(`pi-abort-retry exhaustion mutex read failed ${owner}/${repo}#${issueNumber}: ${errorMessage(err)}`);
      return false;
    }
    if (live) return false;
    await sits.remember(owner, repo, issueNumber, PI_FOLLOWUP_ABORT_EXHAUSTED_SIT);
    return true;
  } catch (err) {
    logger(`pi-abort-retry exhaustion sit failed ${owner}/${repo}#${issueNumber}: ${errorMessage(err)}`);
    return false;
  }
}

async function clearExhaustedSitPending(
  store: object,
  sourceJobId: number,
  nowMs: number,
  logger: (message: string) => void
): Promise<void> {
  try {
    const fresh = await readPiFollowupAbortRecovery(store, sourceJobId);
    if (!fresh || fresh.state !== "exhausted" || !fresh.sitPending) return;
    const next: PiFollowupAbortRecovery = { ...fresh, sitPending: false, updatedAtMs: nowMs };
    try {
      const written = await writePiFollowupAbortRecovery(store, next, {
        state: "exhausted",
        checks: fresh.checks,
      });
      if (written) return;
    } catch (err) {
      logger(`pi-abort-retry exhaustion sit clear failed row ${sourceJobId}: ${errorMessage(err)}`);
    }
    try {
      const again = await readPiFollowupAbortRecovery(store, sourceJobId);
      if (!again || again.state !== "exhausted" || !again.sitPending) return;
      await rescheduleExhaustedSitRepair(store, again, nowMs, logger);
      return;
    } catch (err) {
      logger(`pi-abort-retry exhaustion sit clear reread failed row ${sourceJobId}: ${errorMessage(err)}`);
    }
  } catch (err) {
    logger(`pi-abort-retry exhaustion sit clear read failed row ${sourceJobId}: ${errorMessage(err)}`);
  }
}

async function rescheduleExhaustedSitRepair(
  store: object,
  record: PiFollowupAbortRecovery,
  nowMs: number,
  logger: (message: string) => void
): Promise<void> {
  const dueAtMs = nextPiFollowupAbortWriteRetryMs(nowMs, 1);
  const next: PiFollowupAbortRecovery = {
    ...record,
    state: "exhausted",
    sitPending: true,
    headSettled: true,
    dueAtMs,
    updatedAtMs: nowMs,
  };
  try {
    const written = await writePiFollowupAbortRecovery(store, next, {
      state: "exhausted",
      checks: record.checks,
    });
    if (written) {
      delaySourceRetry(store, record.sourceJobId, dueAtMs);
      return;
    }
  } catch (err) {
    logger(`pi-abort-retry exhaustion sit retry write failed row ${record.sourceJobId}: ${errorMessage(err)}`);
  }
  try {
    const fresh = await readPiFollowupAbortRecovery(store, record.sourceJobId);
    if (!fresh || fresh.state !== "exhausted" || !fresh.sitPending) return;
    if (fresh.dueAtMs > nowMs) {
      delaySourceRetry(store, record.sourceJobId, fresh.dueAtMs);
      return;
    }
  } catch (err) {
    logger(`pi-abort-retry exhaustion sit retry reread failed row ${record.sourceJobId}: ${errorMessage(err)}`);
  }
  delaySourceRetry(store, record.sourceJobId, dueAtMs);
}

export async function processDueExhaustedSitRepairs(
  store: AbortEffectsStore,
  nowMs: number,
  log: (message: string) => void
): Promise<void> {
  let repairs: PiFollowupAbortRecovery[];
  try {
    repairs = await listDuePiFollowupAbortSitRepairs(store, nowMs, 50);
  } catch (err) {
    log(`pi-abort-retry exhaustion sit repair scan failed: ${errorMessage(err)}`);
    return;
  }
  for (const record of repairs) {
    if (sourceRetryDelayed(store, record.sourceJobId, nowMs)) continue;
    const issueNumber = record.issueNumber > 0 ? record.issueNumber : record.prNumber;
    const ok = await ensureExhaustedSit(
      store.sits,
      store,
      record.owner,
      record.repo,
      issueNumber,
      record.prNumber,
      log
    );
    if (ok) await clearExhaustedSitPending(store, record.sourceJobId, nowMs, log);
    else await rescheduleExhaustedSitRepair(store, record, nowMs, log);
  }
}

export async function markStarted(
  store: object,
  record: PiFollowupAbortRecovery,
  nowMs: number,
  logger: (message: string) => void
): Promise<"done" | "pending"> {
  const next: PiFollowupAbortRecovery = {
    ...record,
    state: "started",
    dueAtMs: nowMs,
    updatedAtMs: nowMs,
    retiredAtMs: null,
    retiredReason: null,
    parkPending: false,
  };
  const attempt = await attemptTransition(store, record, next, logger, "started");
  if (attempt.status === "written") return "done";
  if (attempt.status === "fresh") {
    const fresh = attempt.fresh;
    if (fresh?.state === "started") return "done";
    if (fresh && (fresh.state === "retired" || fresh.state === "exhausted")) return "done";
    if (fresh && fresh.state === "starting" && fresh.checks === record.checks) {
      recordTransition(store, record.sourceJobId, next, { state: fresh.state, checks: fresh.checks }, nowMs);
      return "pending";
    }
  }
  recordTransition(store, record.sourceJobId, next, { state: record.state, checks: record.checks }, nowMs);
  return "pending";
}

export async function retireRecoveryRecord(
  store: object,
  record: PiFollowupAbortRecovery,
  reason: string,
  state: "retired" | "exhausted",
  nowMs: number,
  logger: (message: string) => void,
  result: TransitionResultCounts,
  opts: { headSettled?: boolean; sitPending?: boolean } = {}
): Promise<"done" | "pending"> {
  const sitPending = opts.sitPending === true;
  const next: PiFollowupAbortRecovery = {
    ...record,
    state,
    dueAtMs: sitPending ? nextPiFollowupAbortWriteRetryMs(nowMs, 1) : nowMs,
    retiredReason: reason,
    retiredAtMs: nowMs,
    updatedAtMs: nowMs,
    headSettled: opts.headSettled ?? true,
    sitPending,
    parkPending: false,
  };
  const count = () => {
    if (state === "exhausted") result.exhausted += 1;
    else result.settled += 1;
  };
  const attempt = await attemptTransition(store, record, next, logger, "retire");
  if (attempt.status === "written") {
    count();
    return "done";
  }
  if (attempt.status === "fresh") {
    const fresh = attempt.fresh;
    if (fresh && fresh.state === state) {
      count();
      return "done";
    }
    if (fresh?.state === "started") return "done";
    if (fresh && fresh.checks === record.checks) {
      recordTransition(store, record.sourceJobId, next, { state: fresh.state, checks: fresh.checks }, nowMs);
      return "pending";
    }
  }
  recordTransition(store, record.sourceJobId, next, { state: record.state, checks: record.checks }, nowMs);
  return "pending";
}

export async function exhaustRecoveryWithSit(
  store: AbortEffectsStore,
  record: PiFollowupAbortRecovery,
  reason: string,
  issueNumber: number,
  nowMs: number,
  logger: (message: string) => void,
  result: TransitionResultCounts
): Promise<void> {
  const sitIssue = issueNumber > 0 ? issueNumber : record.prNumber;
  logger(`pi-abort-retry exhausted ${record.owner}/${record.repo}#${record.prNumber}: ${reason}`);
  await retireRecoveryRecord(store, record, reason, "exhausted", nowMs, logger, result, {
    headSettled: true,
    sitPending: true,
  });
  const sitOk = await ensureExhaustedSit(
    store.sits,
    store,
    record.owner,
    record.repo,
    sitIssue,
    record.prNumber,
    logger
  );
  if (sitOk) await clearExhaustedSitPending(store, record.sourceJobId, nowMs, logger);
}

export async function deferRecoveryRecord(
  store: object,
  record: PiFollowupAbortRecovery,
  reason: string,
  nowMs: number,
  retryDelayMs: number | undefined,
  logger: (message: string) => void,
  result: TransitionResultCounts
): Promise<"done" | "pending"> {
  const deferrals = record.deferrals + 1;
  const ladderDue = nextPiFollowupAbortDueMs(nowMs, record.deferrals);
  const dueAtMs = retryDelayMs !== undefined ? Math.max(ladderDue, nowMs + retryDelayMs) : ladderDue;
  const next: PiFollowupAbortRecovery = {
    ...record,
    state: "active",
    dueAtMs,
    deferrals,
    updatedAtMs: nowMs,
    parkPending: false,
  };
  result.deferred += 1;
  const attempt = await attemptTransition(store, record, next, logger, `defer (${reason})`);
  if (attempt.status === "written") return "done";
  if (attempt.status === "fresh") {
    const fresh = attempt.fresh;
    if (fresh && fresh.state === "active" && fresh.dueAtMs === next.dueAtMs && fresh.deferrals === next.deferrals) {
      return "done";
    }
    if (fresh && fresh.state === "active" && fresh.dueAtMs >= next.dueAtMs) return "done";
    if (fresh && (fresh.state === "retired" || fresh.state === "exhausted" || fresh.state === "started")) {
      return "done";
    }
    if (fresh && fresh.checks === record.checks) {
      recordTransition(store, record.sourceJobId, next, { state: fresh.state, checks: fresh.checks }, nowMs);
      return "pending";
    }
  }
  recordTransition(store, record.sourceJobId, next, { state: record.state, checks: record.checks }, nowMs);
  return "pending";
}

export async function processDuePendingEffects(
  store: object,
  nowMs: number,
  log: (message: string) => void,
  result: TransitionResultCounts
): Promise<boolean> {
  const map = pendingMapFor(store);
  if (map.size === 0) return false;
  const due = [...map.values()].filter((effect) => effect.nextAtMs <= nowMs).sort((a, b) => a.nextAtMs - b.nextAtMs);
  if (due.length === 0) return false;
  for (const effect of due) {
    if (effect.kind !== "transition") continue;
    let fresh: PiFollowupAbortRecovery | undefined;
    try {
      fresh = await readPiFollowupAbortRecovery(store, effect.sourceJobId);
    } catch (err) {
      log(`pi-abort-retry pending write reread failed row ${effect.sourceJobId}: ${errorMessage(err)}`);
      postponePendingEffect(map, effect, nowMs);
      continue;
    }
    if (!fresh) {
      map.delete(effect.key);
      continue;
    }
    const target = effect.next;
    if (recoveryMatchesDurable(fresh, target)) {
      map.delete(effect.key);
      countPendingOutcome(target, result);
      log(`pi-abort-retry pending transition already durable row ${effect.sourceJobId}`);
      continue;
    }
    if (fresh.state !== effect.expected.state || fresh.checks !== effect.expected.checks) {
      map.delete(effect.key);
      log(`pi-abort-retry pending transition dropped row ${effect.sourceJobId}: state advanced`);
      continue;
    }
    try {
      const written = await writePiFollowupAbortRecovery(store, target, {
        state: fresh.state,
        checks: fresh.checks,
      });
      if (written) {
        map.delete(effect.key);
        countPendingOutcome(target, result);
        log(`pi-abort-retry pending transition applied row ${effect.sourceJobId} state=${target.state}`);
        continue;
      }
    } catch (err) {
      log(`pi-abort-retry pending transition failed row ${effect.sourceJobId}: ${errorMessage(err)}`);
    }
    let again: PiFollowupAbortRecovery | undefined;
    try {
      again = await readPiFollowupAbortRecovery(store, effect.sourceJobId);
    } catch (err) {
      log(`pi-abort-retry pending transition reread failed row ${effect.sourceJobId}: ${errorMessage(err)}`);
      postponePendingEffect(map, effect, nowMs);
      continue;
    }
    if (again && recoveryMatchesDurable(again, target)) {
      map.delete(effect.key);
      countPendingOutcome(target, result);
      continue;
    }
    if (again && (again.state !== effect.expected.state || again.checks !== effect.expected.checks)) {
      map.delete(effect.key);
      log(`pi-abort-retry pending transition dropped row ${effect.sourceJobId}: state advanced`);
      continue;
    }
    postponePendingEffect(map, effect, nowMs);
  }
  return true;
}

export async function rescheduleStartingRecord(
  store: object,
  record: PiFollowupAbortRecovery,
  dueAtMs: number,
  nowMs: number,
  logger: (message: string) => void
): Promise<void> {
  if (record.state !== "starting") return;
  const next: PiFollowupAbortRecovery = { ...record, state: "starting", dueAtMs, updatedAtMs: nowMs };
  const attempt = await attemptTransition(store, record, next, logger, "starting defer");
  if (attempt.status === "written") return;
  if (attempt.status === "fresh") {
    const fresh = attempt.fresh;
    if (!fresh || fresh.state !== "starting") return;
    if (fresh.dueAtMs >= dueAtMs) return;
    const pending: PiFollowupAbortRecovery = {
      ...fresh,
      dueAtMs,
      deferrals: Math.max(fresh.deferrals, record.deferrals),
      parkPending: record.parkPending,
      updatedAtMs: nowMs,
    };
    recordTransition(store, record.sourceJobId, pending, { state: fresh.state, checks: fresh.checks }, nowMs);
    return;
  }
  recordTransition(store, record.sourceJobId, next, { state: record.state, checks: record.checks }, nowMs);
}

/** Check-evidence deferral in the starting state: advance the persisted ladder. */
export async function deferStartingRecord(
  store: object,
  record: PiFollowupAbortRecovery,
  nowMs: number,
  retryDelayMs: number | undefined,
  logger: (message: string) => void,
  result: TransitionResultCounts
): Promise<void> {
  const deferrals = record.deferrals + 1;
  const ladderDue = nextPiFollowupAbortDueMs(nowMs, record.deferrals);
  const dueAtMs = retryDelayMs !== undefined ? Math.max(ladderDue, nowMs + retryDelayMs) : ladderDue;
  await rescheduleStartingRecord(store, { ...record, deferrals }, dueAtMs, nowMs, logger);
  result.deferred += 1;
}

/** Persist that a coalesced recovery cause still needs a durable targeted park. */
export async function markParkPending(
  store: object,
  record: PiFollowupAbortRecovery,
  jobKey: string,
  delivery: string,
  nowMs: number,
  logger: (message: string) => void
): Promise<void> {
  const next: PiFollowupAbortRecovery = {
    ...record,
    state: "starting",
    recoveryDelivery: delivery,
    recoveryJobKey: jobKey,
    parkPending: true,
    dueAtMs: nextPiFollowupAbortWriteRetryMs(nowMs, 1),
    updatedAtMs: nowMs,
  };
  const attempt = await attemptTransition(store, record, next, logger, "park pending");
  if (attempt.status === "written") return;
  if (attempt.status === "fresh") {
    const fresh = attempt.fresh;
    if (
      fresh &&
      fresh.state === "starting" &&
      fresh.parkPending &&
      fresh.recoveryDelivery === delivery &&
      fresh.recoveryJobKey === jobKey
    ) {
      return;
    }
    if (fresh && fresh.state === "starting" && fresh.checks === record.checks) {
      recordTransition(store, record.sourceJobId, next, { state: fresh.state, checks: fresh.checks }, nowMs);
      return;
    }
  }
  recordTransition(store, record.sourceJobId, next, { state: record.state, checks: record.checks }, nowMs);
}
