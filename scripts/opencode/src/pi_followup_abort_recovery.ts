/**
 * Router recovery tick for aborted GitHub Pi ordinary follow-ups (jumi#1313,
 * finished by jumi#1357).
 *
 * Recovery state is tracked per failed `review_jobs` source plus repo/PR/head
 * in `pi_followup_abort_recoveries`, preserving the source error. Under a
 * selected Pi worker Job mode, due work is selected fairly before the
 * 50-candidate cap and the router starts at most one scheduled candidate
 * check per minute (the first check may be immediate). Deferrals persist the
 * 1m -> 2m -> 5m -> 15m cap ladder, honoring longer GitHub limit delays.
 * Retirement/success leaves the source out of the candidate set across
 * restarts. Failed or uncertain writes reread durable state and retry only
 * the missing effect; a possible start is never refilled and retired work is
 * never polled.
 */

import {
  type AbortRetryGateDeps,
  checkPiFollowupAbortGates,
  isSameIssueOrPr,
  type LivePr,
} from "./pi_followup_abort_eligibility.ts";
import {
  nextPiFollowupAbortDueMs,
  nextPiFollowupAbortWriteRetryMs,
  PI_FOLLOWUP_ABORT_CLAIM_LEASE_MS,
  PI_FOLLOWUP_ABORT_MIN_CHECK_INTERVAL_MS,
  piFollowupAbortRateLimitDelayMs,
} from "./pi_followup_abort_schedule.ts";
import {
  abortRetryDeliveryFor,
  abortRetrySourceIdFor,
  claimPiFollowupAbortRecovery,
  findAbortedPiFollowupRecoveryJob,
  isAbortFailureText,
  isAbortRetryCandidateRow,
  isAbortRetryDelivery,
  listDuePiFollowupAbortCandidates,
  type PiFollowupAbortCandidate,
  type PiFollowupAbortRecovery,
  type PiFollowupAbortRecoveryState,
  readPiFollowupAbortRecovery,
  schedulePiFollowupAbortRecoveryRetry,
  writePiFollowupAbortRecovery,
} from "./pi_followup_abort_store.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { workerJobKey } from "./review_jobs.ts";
import { type RoleHarnessResolver, resolveRoleHarnessSelection } from "./role_harness.ts";
import type { RouterSitStore } from "./router_sits.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";

/** Board sit kept when the single retry aborts again (fixed sit set; ledger holds the reason). */
const PI_FOLLOWUP_ABORT_EXHAUSTED_SIT = "terminal-result" as const;
/** Mutex sit suppressed only when demonstrably ownerless. */
const PI_FOLLOWUP_ABORT_MUTEX_SIT = "repo-mutex" as const;
const PI_FOLLOWUP_ABORT_CANDIDATE_LIMIT = 50;

export interface AbortRetryTickDeps {
  store: Pick<
    ReviewJobStore,
    | "get"
    | "listRowsForNumber"
    | "listInflight"
    | "skipLatches"
    | "sits"
    | "isCancelRequested"
    | "enqueueIssue"
    | "readIssueSkipLatch"
  > & {
    listFollowupAbortCandidates?: (limit: number) => Promise<ReviewJobRecord[]>;
    sql?: import("./sql_client.ts").SqlClient;
    rows?: ReviewJobRecord[];
    wakeCauses?: {
      list(jobKey: string, state?: "pending" | "promoted" | "parked"): Promise<Array<{ delivery?: string }>>;
      parkPendingForKey(jobKey: string, reason: string): Promise<number>;
    };
  };
  api: AbortRetryGateDeps["api"];
  policy: AbortRetryGateDeps["policy"] & { forgeKind?: string; harnessMode?: string };
  logger?: (message: string) => void;
  nowMs?: number;
  limit?: number;
  /** Selected worker Job harness override for this tick (tests/callers). */
  workerHarnessMode?: string | undefined;
  /** Injected worker-harness resolver (tests); a throw defers this tick's allowance. */
  resolveWorkerHarness?: RoleHarnessResolver | undefined;
  /** Test seam: explicit candidates instead of the ledger scan. */
  candidates?: ReviewJobRecord[];
  /** Router identity for pacing (tests); defaults to the store. */
  routerKey?: object;
  probeKey?: object;
}

export interface AbortRetryTickResult {
  scanned: number;
  queued: number;
  settled: number;
  deferred: number;
  exhausted: number;
}

function emptyResult(): AbortRetryTickResult {
  return { scanned: 0, queued: 0, settled: 0, deferred: 0, exhausted: 0 };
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

interface PendingSit {
  key: string;
  kind: "sit";
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  reason: string;
  nextAtMs: number;
  attempts: number;
}

interface PendingPark {
  key: string;
  kind: "parkCause";
  jobKey: string;
  delivery: string;
  nextAtMs: number;
  attempts: number;
}

type PendingEffect = PendingTransition | PendingSit | PendingPark;

interface RouterPacingState {
  lastStartedMs: number;
  blockedUntilMs: number;
  inFlight?: Promise<AbortRetryTickResult>;
}

const routerStates = new WeakMap<object, RouterPacingState>();
const pendingEffects = new WeakMap<object, Map<string, PendingEffect>>();
const retryDelays = new WeakMap<object, Map<number, number>>();

function retryDelayMapFor(store: object): Map<number, number> {
  const root = persistenceRoot(store);
  let map = retryDelays.get(root);
  if (!map) {
    map = new Map();
    retryDelays.set(root, map);
  }
  return map;
}

function delaySourceRetry(store: object, sourceJobId: number, untilMs: number): void {
  retryDelayMapFor(store).set(sourceJobId, untilMs);
}

function sourceRetryDelayed(store: object, sourceJobId: number, nowMs: number): boolean {
  const map = retryDelayMapFor(store);
  const until = map.get(sourceJobId);
  if (until === undefined) return false;
  if (nowMs < until) return true;
  map.delete(sourceJobId);
  return false;
}

function routerStateFor(deps: AbortRetryTickDeps): RouterPacingState {
  const key = deps.routerKey ?? deps.probeKey ?? (deps.store as object);
  let state = routerStates.get(key);
  if (!state) {
    state = { lastStartedMs: Number.NEGATIVE_INFINITY, blockedUntilMs: 0 };
    routerStates.set(key, state);
  }
  return state;
}

function persistenceRoot(store: object): object {
  const sql = (store as { sql?: object }).sql;
  if (sql && typeof sql === "object") return sql;
  const rows = (store as { rows?: object }).rows;
  if (Array.isArray(rows)) return rows;
  return store;
}

function pendingMapFor(store: object): Map<string, PendingEffect> {
  const root = persistenceRoot(store);
  let map = pendingEffects.get(root);
  if (!map) {
    map = new Map();
    pendingEffects.set(root, map);
  }
  return map;
}

function recordTransition(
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

function recordSitPending(
  store: object,
  owner: string,
  repo: string,
  issueNumber: number,
  prNumber: number,
  reason: string,
  nowMs: number,
  attempts = 1
): void {
  const map = pendingMapFor(store);
  const key = `sit:${owner}/${repo}#${issueNumber}`;
  map.set(key, {
    key,
    kind: "sit",
    owner,
    repo,
    issueNumber,
    prNumber,
    reason,
    nextAtMs: nextPiFollowupAbortWriteRetryMs(nowMs, attempts),
    attempts,
  });
}

function recordParkPending(store: object, jobKey: string, delivery: string, nowMs: number, attempts = 1): void {
  const map = pendingMapFor(store);
  const key = `park:${jobKey}:${delivery}`;
  map.set(key, {
    key,
    kind: "parkCause",
    jobKey,
    delivery,
    nextAtMs: nextPiFollowupAbortWriteRetryMs(nowMs, attempts),
    attempts,
  });
}

async function ensureExhaustedSit(
  sits: RouterSitStore | undefined,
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
    if (live) return true;
    await sits.remember(owner, repo, issueNumber, PI_FOLLOWUP_ABORT_EXHAUSTED_SIT);
    return true;
  } catch (err) {
    logger(`pi-abort-retry exhaustion sit failed ${owner}/${repo}#${issueNumber}: ${errorMessage(err)}`);
    return false;
  }
}

async function suppressOwnerlessMutex(
  sits: RouterSitStore | undefined,
  store: Pick<ReviewJobStore, "listInflight">,
  owner: string,
  repo: string,
  issueNumber: number,
  prNumber: number,
  logger: (message: string) => void
): Promise<void> {
  if (!sits) return;
  let current: { reason: string } | undefined;
  try {
    current = (await sits.get(owner, repo, issueNumber)) ?? undefined;
  } catch {
    return;
  }
  if (!current || current.reason !== PI_FOLLOWUP_ABORT_MUTEX_SIT) return;
  try {
    const inflight = await store.listInflight(200);
    const live = inflight.some(
      (entry) =>
        entry.owner === owner &&
        entry.repo === repo &&
        isSameIssueOrPr(entry, issueNumber, prNumber) &&
        (entry.state === "queued" || entry.state === "leased")
    );
    if (live) return;
  } catch {
    return;
  }
  try {
    await sits.clear(owner, repo, issueNumber);
    logger(`pi-abort-retry suppressed ownerless mutex ${owner}/${repo}#${issueNumber}`);
  } catch (err) {
    logger(`pi-abort-retry mutex suppress failed ${owner}/${repo}#${issueNumber}: ${errorMessage(err)}`);
  }
}

interface LinkedJobLookup {
  status: "found" | "missing" | "unknown";
  row?: ReviewJobRecord;
}

async function linkedRecoveryJob(
  store: AbortRetryTickDeps["store"],
  owner: string,
  repo: string,
  prNumber: number,
  delivery: string
): Promise<LinkedJobLookup> {
  if (!delivery) return { status: "missing" };
  const rows = (store as { rows?: ReviewJobRecord[] }).rows;
  if (Array.isArray(rows)) {
    const found = rows.find(
      (row) => row.owner === owner && row.repo === repo && row.prNumber === prNumber && row.delivery === delivery
    );
    return found ? { status: "found", row: found } : { status: "missing" };
  }
  const sql = (store as { sql?: import("./sql_client.ts").SqlClient }).sql;
  if (sql && typeof sql.unsafe === "function") {
    try {
      const result = await sql.unsafe(
        `SELECT * FROM review_jobs WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND delivery = $4 ORDER BY id DESC LIMIT 1`,
        [owner, repo, prNumber, delivery]
      );
      const list = Array.isArray(result)
        ? result
        : result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)
          ? (result as { rows: unknown[] }).rows
          : [];
      const row = list[0] as Record<string, unknown> | undefined;
      if (!row) return { status: "missing" };
      return {
        status: "found",
        row: {
          id: Number(row.id),
          state: String(row.state ?? ""),
          delivery: String(row.delivery ?? ""),
          headSha: String(row.head_sha ?? ""),
          prNumber: Number(row.pr_number ?? 0),
          owner: String(row.owner ?? ""),
          repo: String(row.repo ?? ""),
          issueNumber: Number(row.issue_number ?? 0),
        } as ReviewJobRecord,
      };
    } catch {
      return { status: "unknown" };
    }
  }
  try {
    if (typeof store.listRowsForNumber === "function") {
      const recent = await store.listRowsForNumber(owner, repo, prNumber, 50);
      const found = recent.find((row) => row.delivery === delivery);
      if (found) return { status: "found", row: found };
      const inflight = await store.listInflight(200);
      const live = inflight.find(
        (row) => row.owner === owner && row.repo === repo && row.prNumber === prNumber && row.delivery === delivery
      );
      if (live) return { status: "found", row: live };
      return { status: "missing" };
    }
  } catch {
    return { status: "unknown" };
  }
  return { status: "unknown" };
}

function recoveryJobFor(
  fresh: ReviewJobRecord,
  recovery: PiFollowupAbortRecovery | undefined,
  workingIssue: number,
  pr: LivePr | undefined,
  defaultBranch: string,
  policy: { botUsername: string },
  nowMs: number
): IssueJob {
  const delivery = abortRetryDeliveryFor(fresh.id);
  const payload = fresh.payload as
    | { title?: unknown; body?: unknown; htmlUrl?: unknown; defaultBranch?: unknown; cloneUrl?: unknown }
    | null
    | undefined;
  const title =
    typeof pr?.title === "string" && pr.title
      ? pr.title
      : typeof payload?.title === "string"
        ? payload.title
        : `pi-abort-retry ${fresh.owner}/${fresh.repo}#${fresh.prNumber}`;
  const body = typeof pr?.body === "string" ? pr.body : typeof payload?.body === "string" ? payload.body : "";
  const htmlUrl =
    typeof pr?.html_url === "string" && pr.html_url
      ? pr.html_url
      : typeof payload?.htmlUrl === "string"
        ? payload.htmlUrl
        : "";
  const headRepo = pr?.head?.repo as { full_name?: unknown; clone_url?: unknown } | null | undefined;
  const cloneUrl =
    typeof headRepo?.clone_url === "string" && headRepo.clone_url
      ? headRepo.clone_url
      : typeof payload?.cloneUrl === "string" && payload.cloneUrl
        ? payload.cloneUrl
        : `https://github.com/${fresh.owner}/${fresh.repo}.git`;
  const branch =
    defaultBranch ||
    (typeof payload?.defaultBranch === "string" ? payload.defaultBranch : "") ||
    (recovery?.state ? "" : "");
  return {
    delivery,
    owner: fresh.owner,
    repo: fresh.repo,
    issueNumber: workingIssue || recovery?.issueNumber || fresh.issueNumber || fresh.prNumber,
    action: "completed",
    title,
    body,
    htmlUrl,
    issueUpdatedAt: new Date(nowMs).toISOString(),
    defaultBranch: branch,
    cloneUrl,
    receivedAt: new Date(nowMs).toISOString(),
    mode: "follow-up",
    ...(fresh.prNumber ? { prNumber: fresh.prNumber } : {}),
    ...(fresh.headSha ? { headSha: fresh.headSha } : {}),
    trigger: {
      event: "pi-abort-retry",
      sender: policy.botUsername,
      body: `source-row:${fresh.id}`,
    },
  };
}

async function markStarted(
  store: AbortRetryTickDeps["store"],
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
  };
  try {
    const written = await writePiFollowupAbortRecovery(store, next, {
      state: record.state,
      checks: record.checks,
    });
    if (written) return "done";
  } catch (err) {
    logger(`pi-abort-retry started write failed row ${record.sourceJobId}: ${errorMessage(err)}`);
  }
  try {
    const fresh = await readPiFollowupAbortRecovery(store, record.sourceJobId);
    if (fresh?.state === "started") return "done";
    if (fresh && (fresh.state === "retired" || fresh.state === "exhausted")) return "done";
    if (fresh && fresh.state === "starting" && fresh.checks === record.checks) {
      recordTransition(store, record.sourceJobId, next, { state: fresh.state, checks: fresh.checks }, nowMs);
      return "pending";
    }
  } catch (err) {
    logger(`pi-abort-retry started reread failed row ${record.sourceJobId}: ${errorMessage(err)}`);
  }
  recordTransition(store, record.sourceJobId, next, { state: record.state, checks: record.checks }, nowMs);
  return "pending";
}

async function retireRecoveryRecord(
  store: AbortRetryTickDeps["store"],
  record: PiFollowupAbortRecovery,
  reason: string,
  state: "retired" | "exhausted",
  nowMs: number,
  logger: (message: string) => void,
  result: AbortRetryTickResult
): Promise<"done" | "pending"> {
  const next: PiFollowupAbortRecovery = {
    ...record,
    state,
    dueAtMs: nowMs,
    retiredReason: reason,
    retiredAtMs: nowMs,
    updatedAtMs: nowMs,
  };
  try {
    const written = await writePiFollowupAbortRecovery(store, next, {
      state: record.state,
      checks: record.checks,
    });
    if (written) {
      if (state === "exhausted") result.exhausted += 1;
      else result.settled += 1;
      return "done";
    }
  } catch (err) {
    logger(`pi-abort-retry retire write failed row ${record.sourceJobId}: ${errorMessage(err)}`);
  }
  try {
    const fresh = await readPiFollowupAbortRecovery(store, record.sourceJobId);
    if (fresh && fresh.state === state) {
      if (state === "exhausted") result.exhausted += 1;
      else result.settled += 1;
      return "done";
    }
    if (fresh && (fresh.state === "started" || fresh.state === "retired" || fresh.state === "exhausted")) {
      if (fresh.state === "started") return "done";
    }
    if (fresh && fresh.checks === record.checks) {
      recordTransition(store, record.sourceJobId, next, { state: fresh.state, checks: fresh.checks }, nowMs);
      return "pending";
    }
  } catch (err) {
    logger(`pi-abort-retry retire reread failed row ${record.sourceJobId}: ${errorMessage(err)}`);
  }
  recordTransition(store, record.sourceJobId, next, { state: record.state, checks: record.checks }, nowMs);
  return "pending";
}

async function deferRecoveryRecord(
  store: AbortRetryTickDeps["store"],
  record: PiFollowupAbortRecovery,
  reason: string,
  nowMs: number,
  retryDelayMs: number | undefined,
  logger: (message: string) => void,
  result: AbortRetryTickResult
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
  };
  result.deferred += 1;
  try {
    const written = await writePiFollowupAbortRecovery(store, next, {
      state: record.state,
      checks: record.checks,
    });
    if (written) return "done";
  } catch (err) {
    logger(`pi-abort-retry defer write failed row ${record.sourceJobId}: ${err ? errorMessage(err) : reason}`);
  }
  try {
    const fresh = await readPiFollowupAbortRecovery(store, record.sourceJobId);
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
  } catch (err) {
    logger(`pi-abort-retry defer reread failed row ${record.sourceJobId}: ${errorMessage(err)}`);
  }
  recordTransition(store, record.sourceJobId, next, { state: record.state, checks: record.checks }, nowMs);
  return "pending";
}

async function parkRecoveryPendingCauses(
  store: AbortRetryTickDeps["store"],
  jobKey: string,
  delivery: string,
  logger: (message: string) => void
): Promise<boolean> {
  const wakeCauses = store.wakeCauses;
  if (!wakeCauses) return true;
  try {
    const pending = await wakeCauses.list(jobKey, "pending");
    if (!pending.length) return true;
    const onlyRecovery = pending.every(
      (cause) =>
        typeof cause.delivery === "string" &&
        cause.delivery.trim() !== "" &&
        (cause.delivery === delivery || isAbortRetryDelivery(cause.delivery))
    );
    if (!onlyRecovery) return false;
    await wakeCauses.parkPendingForKey(jobKey, "pi-abort-retry-coalesced");
    return true;
  } catch (err) {
    logger(`pi-abort-retry pending cause park failed: ${errorMessage(err)}`);
    return false;
  }
}

async function processDuePendingEffects(
  deps: AbortRetryTickDeps,
  nowMs: number,
  log: (message: string) => void,
  result: AbortRetryTickResult
): Promise<boolean> {
  const map = pendingMapFor(deps.store);
  if (map.size === 0) return false;
  const due = [...map.values()].filter((effect) => effect.nextAtMs <= nowMs).sort((a, b) => a.nextAtMs - b.nextAtMs);
  if (due.length === 0) return false;
  for (const effect of due) {
    if (effect.kind === "transition") {
      let fresh: PiFollowupAbortRecovery | undefined;
      try {
        fresh = await readPiFollowupAbortRecovery(deps.store, effect.sourceJobId);
      } catch (err) {
        log(`pi-abort-retry pending write reread failed row ${effect.sourceJobId}: ${errorMessage(err)}`);
        map.set(effect.key, {
          ...effect,
          attempts: effect.attempts + 1,
          nextAtMs: nextPiFollowupAbortWriteRetryMs(nowMs, effect.attempts + 1),
        });
        continue;
      }
      if (!fresh) {
        map.delete(effect.key);
        continue;
      }
      const target = effect.next;
      if (
        fresh.state === target.state &&
        fresh.dueAtMs === target.dueAtMs &&
        fresh.deferrals === target.deferrals &&
        fresh.recoveryDelivery === target.recoveryDelivery &&
        fresh.retiredReason === target.retiredReason
      ) {
        map.delete(effect.key);
        if (target.state === "active") result.deferred += 1;
        else if (target.state === "exhausted") result.exhausted += 1;
        else if (target.state === "retired") result.settled += 1;
        log(`pi-abort-retry pending transition already durable row ${effect.sourceJobId}`);
        continue;
      }
      if (fresh.state !== effect.expected.state || fresh.checks !== effect.expected.checks) {
        map.delete(effect.key);
        log(`pi-abort-retry pending transition dropped row ${effect.sourceJobId}: state advanced`);
        continue;
      }
      try {
        const written = await writePiFollowupAbortRecovery(deps.store, target, {
          state: fresh.state,
          checks: fresh.checks,
        });
        if (written) {
          map.delete(effect.key);
          if (target.state === "active") result.deferred += 1;
          else if (target.state === "exhausted") result.exhausted += 1;
          else if (target.state === "retired") result.settled += 1;
          log(`pi-abort-retry pending transition applied row ${effect.sourceJobId} state=${target.state}`);
          continue;
        }
      } catch (err) {
        log(`pi-abort-retry pending transition failed row ${effect.sourceJobId}: ${errorMessage(err)}`);
      }
      let again: PiFollowupAbortRecovery | undefined;
      try {
        again = await readPiFollowupAbortRecovery(deps.store, effect.sourceJobId);
      } catch (err) {
        log(`pi-abort-retry pending transition reread failed row ${effect.sourceJobId}: ${errorMessage(err)}`);
        map.set(effect.key, {
          ...effect,
          attempts: effect.attempts + 1,
          nextAtMs: nextPiFollowupAbortWriteRetryMs(nowMs, effect.attempts + 1),
        });
        continue;
      }
      if (
        again &&
        again.state === target.state &&
        again.dueAtMs === target.dueAtMs &&
        again.deferrals === target.deferrals &&
        again.recoveryDelivery === target.recoveryDelivery &&
        again.retiredReason === target.retiredReason
      ) {
        map.delete(effect.key);
        if (target.state === "active") result.deferred += 1;
        else if (target.state === "exhausted") result.exhausted += 1;
        else if (target.state === "retired") result.settled += 1;
        continue;
      }
      if (again && (again.state !== effect.expected.state || again.checks !== effect.expected.checks)) {
        map.delete(effect.key);
        log(`pi-abort-retry pending transition dropped row ${effect.sourceJobId}: state advanced`);
        continue;
      }
      map.set(effect.key, {
        ...effect,
        attempts: effect.attempts + 1,
        nextAtMs: nextPiFollowupAbortWriteRetryMs(nowMs, effect.attempts + 1),
      });
      continue;
    }
    if (effect.kind === "sit") {
      const ok = await ensureExhaustedSit(
        deps.store.sits,
        deps.store,
        effect.owner,
        effect.repo,
        effect.issueNumber,
        effect.prNumber,
        log
      );
      if (ok) map.delete(effect.key);
      else {
        map.set(effect.key, {
          ...effect,
          attempts: effect.attempts + 1,
          nextAtMs: nextPiFollowupAbortWriteRetryMs(nowMs, effect.attempts + 1),
        });
      }
      continue;
    }
    if (effect.kind === "parkCause") {
      const ok = await parkRecoveryPendingCauses(deps.store, effect.jobKey, effect.delivery, log);
      if (ok) map.delete(effect.key);
      else {
        map.set(effect.key, {
          ...effect,
          attempts: effect.attempts + 1,
          nextAtMs: nextPiFollowupAbortWriteRetryMs(nowMs, effect.attempts + 1),
        });
      }
    }
  }
  return true;
}

type StartingRevalidation = "ok" | "retire" | "defer";

async function revalidateStartingSource(
  deps: AbortRetryTickDeps,
  recovery: PiFollowupAbortRecovery,
  fresh: ReviewJobRecord,
  log: (message: string) => void
): Promise<StartingRevalidation> {
  try {
    const rawGen = (fresh.payload as { generation?: unknown } | null)?.generation;
    const payloadGen = typeof rawGen === "number" && Number.isFinite(rawGen) ? rawGen : 0;
    const latch = await deps.store.readIssueSkipLatch(
      fresh.owner,
      fresh.repo,
      fresh.issueNumber ?? recovery.issueNumber ?? fresh.prNumber
    );
    const currentGen = (latch as { generation?: unknown } | undefined)?.generation;
    if (typeof currentGen === "number" && Number.isFinite(currentGen) && currentGen > payloadGen) {
      return "retire";
    }
  } catch (err) {
    log(`pi-abort-retry starting generation read failed row ${fresh.id}: ${errorMessage(err)}`);
    return "defer";
  }
  let siblings: ReviewJobRecord[];
  try {
    siblings = await deps.store.listRowsForNumber(fresh.owner, fresh.repo, fresh.prNumber, 50);
  } catch (err) {
    log(`pi-abort-retry starting sibling read failed row ${fresh.id}: ${errorMessage(err)}`);
    return "defer";
  }
  const head = (fresh.headSha ?? "").trim().toLowerCase();
  for (const sib of siblings) {
    if (sib.id === fresh.id) continue;
    if ((sib.headSha ?? "").trim().toLowerCase() !== head) continue;
    if (sib.cancelRequested) return "retire";
    if (sib.kind === "conflict") continue;
    if (sib.kind !== "follow-up") continue;
    if (isAbortRetryDelivery(sib.delivery)) {
      if (
        sib.state === "queued" ||
        sib.state === "leased" ||
        sib.state === "succeeded" ||
        sib.state === "skipped" ||
        sib.state === "failed"
      ) {
        return "retire";
      }
      continue;
    }
    if (sib.id < fresh.id) continue;
    if (sib.state === "queued" || sib.state === "leased" || sib.state === "succeeded" || sib.state === "skipped") {
      return "retire";
    }
    if (sib.state === "cancelled") return "retire";
    if (sib.state === "failed" && !isAbortFailureText(sib.error)) return "retire";
  }
  try {
    const inflight = await deps.store.listInflight(200);
    const competing = inflight.some(
      (entry) =>
        entry.id !== fresh.id &&
        entry.owner === fresh.owner &&
        entry.repo === fresh.repo &&
        isSameIssueOrPr(entry, fresh.issueNumber || recovery.issueNumber || fresh.prNumber, fresh.prNumber) &&
        (entry.kind === "follow-up" || entry.kind === "implement" || entry.kind === "conflict") &&
        (entry.state === "queued" || entry.state === "leased")
    );
    if (competing) return "defer";
  } catch (err) {
    log(`pi-abort-retry starting inflight read failed row ${fresh.id}: ${errorMessage(err)}`);
    return "defer";
  }
  return "ok";
}

async function processStartingCandidate(
  deps: AbortRetryTickDeps,
  recovery: PiFollowupAbortRecovery,
  nowMs: number,
  log: (message: string) => void,
  result: AbortRetryTickResult
): Promise<void> {
  const delivery = recovery.recoveryDelivery ?? abortRetryDeliveryFor(recovery.sourceJobId);
  const linked = await linkedRecoveryJob(deps.store, recovery.owner, recovery.repo, recovery.prNumber, delivery);
  if (linked.status === "found") {
    await markStarted(deps.store, recovery, nowMs, log);
    result.queued += 1;
    log(`pi-abort-retry confirmed durable start ${delivery} source-row=${recovery.sourceJobId}`);
    return;
  }
  if (linked.status === "unknown") {
    const next = {
      ...recovery,
      dueAtMs: nextPiFollowupAbortWriteRetryMs(nowMs, 1),
      updatedAtMs: nowMs,
    };
    try {
      await writePiFollowupAbortRecovery(deps.store, next, {
        state: recovery.state,
        checks: recovery.checks,
      });
    } catch (err) {
      log(`pi-abort-retry starting defer failed row ${recovery.sourceJobId}: ${errorMessage(err)}`);
    }
    result.deferred += 1;
    return;
  }
  // Duplicate start is never allowed: confirm the source row still failed
  // with its abort before retrying the missing enqueue.
  let fresh: ReviewJobRecord | undefined;
  try {
    fresh = await deps.store.get(recovery.sourceJobId);
  } catch (err) {
    log(`pi-abort-retry starting source reread failed row ${recovery.sourceJobId}: ${errorMessage(err)}`);
    result.deferred += 1;
    return;
  }
  if (
    fresh?.state !== "failed" ||
    fresh.cancelRequested ||
    !isAbortFailureText(fresh.error) ||
    (fresh.headSha ?? "").trim().toLowerCase() !== (recovery.headSha ?? "").trim().toLowerCase()
  ) {
    await retireRecoveryRecord(deps.store, recovery, "source no longer eligible", "retired", nowMs, log, result);
    return;
  }
  try {
    if (await deps.store.isCancelRequested(fresh.id)) {
      await retireRecoveryRecord(deps.store, recovery, "source cancel requested", "retired", nowMs, log, result);
      return;
    }
  } catch (err) {
    log(`pi-abort-retry starting cancel read failed row ${fresh.id}: ${errorMessage(err)}`);
    result.deferred += 1;
    return;
  }
  const startingCheck = await revalidateStartingSource(deps, recovery, fresh, log);
  if (startingCheck === "retire") {
    await retireRecoveryRecord(deps.store, recovery, "source superseded or reset", "retired", nowMs, log, result);
    return;
  }
  if (startingCheck === "defer") {
    const next = { ...recovery, dueAtMs: nextPiFollowupAbortWriteRetryMs(nowMs, 1), updatedAtMs: nowMs };
    try {
      await writePiFollowupAbortRecovery(deps.store, next, {
        state: recovery.state,
        checks: recovery.checks,
      });
    } catch (err) {
      log(`pi-abort-retry starting defer write failed row ${recovery.sourceJobId}: ${errorMessage(err)}`);
    }
    result.deferred += 1;
    return;
  }
  const job = recoveryJobFor(
    fresh,
    recovery,
    recovery.issueNumber || fresh.issueNumber || fresh.prNumber,
    undefined,
    "",
    deps.policy,
    nowMs
  );
  try {
    const enqueued = await deps.store.enqueueIssue(job);
    if (enqueued.queued) {
      await markStarted(deps.store, recovery, nowMs, log);
      result.queued += 1;
      log(`pi-abort-retry queued ${enqueued.key} delivery=${delivery} source-row=${fresh.id}`);
      return;
    }
    if (enqueued.deferred) {
      const parked = await parkRecoveryPendingCauses(deps.store, workerJobKey(job), delivery, log);
      if (!parked) recordParkPending(deps.store, workerJobKey(job), delivery, nowMs);
      await retireRecoveryRecord(deps.store, recovery, "coalesced with ordinary wake", "retired", nowMs, log, result);
      return;
    }
    await markStarted(deps.store, recovery, nowMs, log);
    result.settled += 1;
    log(`pi-abort-retry coaleless start ${delivery} source-row=${fresh.id}`);
  } catch (err) {
    const committed = await linkedRecoveryJob(deps.store, recovery.owner, recovery.repo, recovery.prNumber, delivery);
    if (committed.status === "found") {
      log(`pi-abort-retry enqueue committed despite error row ${fresh.id}: ${errorMessage(err)}`);
      await markStarted(deps.store, recovery, nowMs, log);
      result.queued += 1;
      return;
    }
    const next = {
      ...recovery,
      state: "starting" as const,
      dueAtMs: nextPiFollowupAbortWriteRetryMs(nowMs, 1),
      updatedAtMs: nowMs,
    };
    try {
      await writePiFollowupAbortRecovery(deps.store, next, {
        state: recovery.state,
        checks: recovery.checks,
      });
    } catch (writeErr) {
      log(`pi-abort-retry starting retry write failed row ${recovery.sourceJobId}: ${errorMessage(writeErr)}`);
    }
    log(`pi-abort-retry enqueue failed row ${fresh.id}: ${errorMessage(err)}`);
    result.deferred += 1;
  }
}

type PreStartRevalidation = { status: "ok" } | { status: "retire" } | { status: "defer"; retryDelayMs?: number };

async function revalidateBeforeStart(
  deps: AbortRetryTickDeps,
  fresh: ReviewJobRecord,
  expectedHead: string,
  log: (message: string) => void,
  nowMs: number
): Promise<PreStartRevalidation> {
  let latest: ReviewJobRecord | undefined;
  try {
    latest = await deps.store.get(fresh.id);
  } catch (err) {
    log(`pi-abort-retry pre-start reread failed row ${fresh.id}: ${errorMessage(err)}`);
    return { status: "defer" };
  }
  if (latest?.state !== "failed" || latest.cancelRequested || !isAbortFailureText(latest.error)) {
    return { status: "retire" };
  }
  if ((latest.headSha ?? "").trim().toLowerCase() !== expectedHead.trim().toLowerCase()) return { status: "retire" };
  try {
    if (await deps.store.isCancelRequested(latest.id)) return { status: "retire" };
  } catch (err) {
    log(`pi-abort-retry pre-start cancel read failed row ${fresh.id}: ${errorMessage(err)}`);
    return { status: "defer" };
  }
  try {
    const rawGen = (latest.payload as { generation?: unknown } | null)?.generation;
    const payloadGen = typeof rawGen === "number" && Number.isFinite(rawGen) ? rawGen : 0;
    const latch = await deps.store.readIssueSkipLatch(latest.owner, latest.repo, latest.issueNumber ?? latest.prNumber);
    const currentGen = (latch as { generation?: unknown } | undefined)?.generation;
    if (typeof currentGen === "number" && Number.isFinite(currentGen) && currentGen > payloadGen) {
      return { status: "retire" };
    }
  } catch (err) {
    log(`pi-abort-retry pre-start generation read failed row ${fresh.id}: ${errorMessage(err)}`);
    return { status: "defer" };
  }
  // Revalidate the live head once more before inference can start.
  if (typeof deps.api.getPR === "function") {
    let raw: unknown;
    try {
      raw = await deps.api.getPR(fresh.owner, fresh.repo, fresh.prNumber);
    } catch (err) {
      log(`pi-abort-retry pre-start PR read failed row ${fresh.id}: ${errorMessage(err)}`);
      const retryDelayMs = piFollowupAbortRateLimitDelayMs(err, nowMs);
      return { status: "defer", ...(retryDelayMs !== undefined ? { retryDelayMs } : {}) };
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { status: "defer" };
    const pr = raw as LivePr;
    const state = typeof pr.state === "string" ? pr.state.trim().toLowerCase() : "";
    if (!state) return { status: "defer" };
    if (state === "closed") return { status: "retire" };
    if (state !== "open") return { status: "defer" };
    if (pr.merged === true) return { status: "retire" };
    if (pr.draft === true) return { status: "retire" };
    const liveHead = typeof pr.head?.sha === "string" ? pr.head.sha.trim() : "";
    if (!liveHead) return { status: "defer" };
    if (liveHead.toLowerCase() !== expectedHead.trim().toLowerCase()) return { status: "retire" };
  }
  const head = (latest.headSha ?? "").trim().toLowerCase();
  let siblings: ReviewJobRecord[];
  try {
    siblings = await deps.store.listRowsForNumber(latest.owner, latest.repo, latest.prNumber, 50);
  } catch (err) {
    log(`pi-abort-retry pre-start sibling read failed row ${fresh.id}: ${errorMessage(err)}`);
    return { status: "defer" };
  }
  for (const sib of siblings) {
    if (sib.id === latest.id) continue;
    if ((sib.headSha ?? "").trim().toLowerCase() !== head) continue;
    if (sib.cancelRequested) return { status: "retire" };
    if (sib.kind === "conflict") continue;
    if (sib.kind !== "follow-up") continue;
    if (isAbortRetryDelivery(sib.delivery)) {
      if (sib.state === "queued" || sib.state === "leased" || sib.state === "succeeded" || sib.state === "failed") {
        return { status: "retire" };
      }
      if (sib.state === "skipped") return { status: "retire" };
      continue;
    }
    if (sib.id < latest.id) continue;
    if (sib.state === "queued" || sib.state === "leased" || sib.state === "succeeded" || sib.state === "skipped") {
      return { status: "retire" };
    }
    if (sib.state === "cancelled") return { status: "retire" };
    if (sib.state === "failed" && !isAbortFailureText(sib.error)) return { status: "retire" };
  }
  // A normal wake that raced the gate supersedes the recovery; other live
  // work defers instead of starting a second worker.
  try {
    const inflight = await deps.store.listInflight(200);
    const racing = inflight.find(
      (entry) =>
        entry.id !== latest.id &&
        entry.owner === latest.owner &&
        entry.repo === latest.repo &&
        entry.prNumber === latest.prNumber &&
        (entry.headSha ?? "").trim().toLowerCase() === head &&
        (entry.kind === "follow-up" || entry.kind === "implement" || entry.kind === "conflict") &&
        (entry.state === "queued" || entry.state === "leased")
    );
    if (racing) {
      if (racing.kind === "follow-up" && !isAbortRetryDelivery(racing.delivery)) {
        return { status: "retire" };
      }
      return { status: "defer" };
    }
  } catch (err) {
    log(`pi-abort-retry pre-start inflight read failed row ${fresh.id}: ${errorMessage(err)}`);
    return { status: "defer" };
  }
  let tail: ReviewJobRecord | undefined;
  try {
    tail = await deps.store.get(latest.id);
    if (tail?.state !== "failed" || tail.cancelRequested || !isAbortFailureText(tail.error)) {
      return { status: "retire" };
    }
    if (await deps.store.isCancelRequested(tail.id)) return { status: "retire" };
  } catch (err) {
    log(`pi-abort-retry pre-start final reread failed row ${fresh.id}: ${errorMessage(err)}`);
    return { status: "defer" };
  }
  return { status: "ok" };
}

async function processRegularCandidate(
  deps: AbortRetryTickDeps,
  row: ReviewJobRecord,
  existing: PiFollowupAbortRecovery | undefined,
  nowMs: number,
  log: (message: string) => void,
  result: AbortRetryTickResult,
  pacing: RouterPacingState
): Promise<void> {
  const claimToken = `${nowMs}:${row.id}:${Math.random().toString(36).slice(2)}`;
  let record: PiFollowupAbortRecovery | undefined;
  try {
    record = await claimPiFollowupAbortRecovery(
      deps.store,
      {
        sourceJobId: row.id,
        owner: row.owner,
        repo: row.repo,
        prNumber: row.prNumber,
        headSha: (row.headSha ?? "").trim(),
        error: row.error ?? existing?.error ?? "",
        issueNumber: row.issueNumber ?? existing?.issueNumber ?? 0,
      },
      nowMs,
      PI_FOLLOWUP_ABORT_CLAIM_LEASE_MS,
      claimToken
    );
  } catch (err) {
    log(`pi-abort-retry claim failed row ${row.id}: ${errorMessage(err)}`);
    let committed: PiFollowupAbortRecovery | undefined;
    try {
      const fresh = await readPiFollowupAbortRecovery(deps.store, row.id);
      if (fresh && fresh.state === "claimed" && fresh.claimToken === claimToken) {
        committed = fresh;
      }
    } catch (rereadErr) {
      log(`pi-abort-retry claim reread failed row ${row.id}: ${errorMessage(rereadErr)}`);
    }
    const retryDue =
      committed && committed.dueAtMs > nowMs ? committed.dueAtMs : nextPiFollowupAbortWriteRetryMs(nowMs, 1);
    if (!committed) {
      try {
        await schedulePiFollowupAbortRecoveryRetry(
          deps.store,
          {
            sourceJobId: row.id,
            owner: row.owner,
            repo: row.repo,
            prNumber: row.prNumber,
            headSha: (row.headSha ?? "").trim(),
            error: row.error ?? existing?.error ?? "",
            issueNumber: row.issueNumber ?? existing?.issueNumber ?? 0,
          },
          retryDue,
          nowMs
        );
      } catch (scheduleErr) {
        log(`pi-abort-retry claim retry schedule failed row ${row.id}: ${errorMessage(scheduleErr)}`);
      }
    }
    delaySourceRetry(deps.store, row.id, retryDue);
    pacing.lastStartedMs = nowMs;
    result.deferred += 1;
    return;
  }
  if (!record) return;
  pacing.lastStartedMs = nowMs;

  let gate: Awaited<ReturnType<typeof checkPiFollowupAbortGates>>;
  try {
    gate = await checkPiFollowupAbortGates({
      store: deps.store,
      api: deps.api,
      row,
      policy: deps.policy,
      nowMs,
      logger: log,
    });
  } catch (err) {
    log(`pi-abort-retry gate failed row ${row.id}: ${errorMessage(err)}`);
    const delay = piFollowupAbortRateLimitDelayMs(err, nowMs);
    await deferRecoveryRecord(deps.store, record, "pi-abort-retry gate threw", nowMs, delay, log, result);
    if (delay !== undefined) pacing.blockedUntilMs = Math.max(pacing.blockedUntilMs, nowMs + delay);
    return;
  }
  if (gate.action === "settle") {
    log(`pi-abort-retry retires row ${row.id}: ${gate.reason}`);
    await retireRecoveryRecord(deps.store, record, gate.reason, "retired", nowMs, log, result);
    return;
  }
  if (gate.action === "defer") {
    log(`pi-abort-retry defers row ${row.id}: ${gate.reason}`);
    await deferRecoveryRecord(deps.store, record, gate.reason, nowMs, gate.retryDelayMs, log, result);
    if (gate.retryDelayMs !== undefined) {
      pacing.blockedUntilMs = Math.max(pacing.blockedUntilMs, nowMs + gate.retryDelayMs);
      log(
        `pi-abort-retry recovery stopped for row ${row.id}: retryAt=${new Date(nowMs + gate.retryDelayMs).toISOString()}`
      );
    }
    return;
  }
  if (gate.action === "exhausted") {
    log(`pi-abort-retry exhausted ${row.owner}/${row.repo}#${row.prNumber}: ${gate.reason}`);
    await retireRecoveryRecord(deps.store, record, gate.reason, "exhausted", nowMs, log, result);
    const issueNumber =
      typeof row.issueNumber === "number" && Number.isFinite(row.issueNumber) && row.issueNumber > 0
        ? row.issueNumber
        : row.prNumber;
    const sitOk = await ensureExhaustedSit(
      deps.store.sits,
      deps.store,
      row.owner,
      row.repo,
      issueNumber,
      row.prNumber,
      log
    );
    if (!sitOk) recordSitPending(deps.store, row.owner, row.repo, issueNumber, row.prNumber, gate.reason, nowMs);
    return;
  }

  const liveHead = gate.liveHeadSha ?? (row.headSha ?? "").trim();
  const workingIssue = gate.workingIssue ?? row.issueNumber ?? 0;
  const revalidation = await revalidateBeforeStart(deps, row, liveHead, log, nowMs);
  if (revalidation.status === "retire") {
    log(`pi-abort-retry pre-start revalidation retired row ${row.id}`);
    await retireRecoveryRecord(
      deps.store,
      record,
      "cancelled or head changed before start",
      "retired",
      nowMs,
      log,
      result
    );
    return;
  }
  if (revalidation.status === "defer") {
    await deferRecoveryRecord(
      deps.store,
      record,
      "pi-abort-retry pre-start validation unavailable",
      nowMs,
      revalidation.retryDelayMs,
      log,
      result
    );
    if (revalidation.retryDelayMs !== undefined) {
      pacing.blockedUntilMs = Math.max(pacing.blockedUntilMs, nowMs + revalidation.retryDelayMs);
    }
    return;
  }
  const job = recoveryJobFor(row, record, workingIssue, gate.pr, gate.defaultBranch ?? "", deps.policy, nowMs);
  const delivery = job.delivery;
  const starting: PiFollowupAbortRecovery = {
    ...record,
    state: "starting",
    issueNumber: workingIssue || record.issueNumber,
    recoveryDelivery: delivery,
    recoveryJobKey: workerJobKey(job),
    dueAtMs: nextPiFollowupAbortWriteRetryMs(nowMs, 1),
    updatedAtMs: nowMs,
  };
  let startingPersisted = false;
  try {
    startingPersisted = await writePiFollowupAbortRecovery(deps.store, starting, {
      state: record.state,
      checks: record.checks,
    });
  } catch (err) {
    log(`pi-abort-retry starting write failed row ${row.id}: ${errorMessage(err)}`);
  }
  if (!startingPersisted) {
    try {
      const fresh = await readPiFollowupAbortRecovery(deps.store, row.id);
      if (fresh?.state === "starting" && fresh.recoveryDelivery === delivery) {
        startingPersisted = true;
        record = fresh;
      } else if (fresh && fresh.state !== record.state) {
        return;
      }
    } catch (err) {
      log(`pi-abort-retry starting reread failed row ${row.id}: ${errorMessage(err)}`);
    }
  }
  if (!startingPersisted) {
    recordTransition(deps.store, row.id, starting, { state: record.state, checks: record.checks }, nowMs);
    result.deferred += 1;
    return;
  }
  record = { ...starting };
  pacing.lastStartedMs = nowMs;
  try {
    await suppressOwnerlessMutex(deps.store.sits, deps.store, job.owner, job.repo, job.issueNumber, row.prNumber, log);
  } catch {
    // Best-effort; the enqueue below still decides.
  }
  try {
    const enqueued = await deps.store.enqueueIssue(job);
    if (enqueued.queued) {
      await markStarted(deps.store, record, nowMs, log);
      result.queued += 1;
      log(`pi-abort-retry queued ${enqueued.key} delivery=${delivery} source-row=${row.id}`);
      return;
    }
    if (enqueued.deferred) {
      const parked = await parkRecoveryPendingCauses(deps.store, workerJobKey(job), delivery, log);
      if (!parked) recordParkPending(deps.store, workerJobKey(job), delivery, nowMs);
      log(`pi-abort-retry coalesced with ordinary wake ${enqueued.key} delivery=${delivery} source-row=${row.id}`);
      await retireRecoveryRecord(deps.store, record, "coalesced with ordinary wake", "retired", nowMs, log, result);
      return;
    }
    const confirmed = await linkedRecoveryJob(deps.store, row.owner, row.repo, row.prNumber, delivery);
    if (confirmed.status === "found") {
      await markStarted(deps.store, record, nowMs, log);
      result.queued += 1;
      log(`pi-abort-retry confirmed existing start delivery=${delivery} source-row=${row.id}`);
      return;
    }
    await markStarted(deps.store, record, nowMs, log);
    result.settled += 1;
    log(`pi-abort-retry coalesced ${enqueued.key} delivery=${delivery} source-row=${row.id}`);
  } catch (err) {
    log(`pi-abort-retry enqueue failed row ${row.id}: ${errorMessage(err)}`);
    const committed = await linkedRecoveryJob(deps.store, row.owner, row.repo, row.prNumber, delivery);
    if (committed.status === "found") {
      log(`pi-abort-retry enqueue committed despite error row ${row.id}: ${errorMessage(err)}`);
      await markStarted(deps.store, record, nowMs, log);
      result.queued += 1;
      return;
    }
    result.deferred += 1;
  }
}

async function exhaustAbortedRecoveryRow(
  deps: AbortRetryTickDeps,
  row: ReviewJobRecord,
  existing: PiFollowupAbortRecovery | undefined,
  nowMs: number,
  log: (message: string) => void,
  result: AbortRetryTickResult
): Promise<void> {
  let record = existing;
  if (!record) {
    try {
      record = await claimPiFollowupAbortRecovery(
        deps.store,
        {
          sourceJobId: row.id,
          owner: row.owner,
          repo: row.repo,
          prNumber: row.prNumber,
          headSha: (row.headSha ?? "").trim(),
          error: row.error ?? "",
          issueNumber: row.issueNumber ?? 0,
        },
        nowMs,
        PI_FOLLOWUP_ABORT_CLAIM_LEASE_MS
      );
    } catch (err) {
      log(`pi-abort-retry recovery-row claim failed row ${row.id}: ${errorMessage(err)}`);
    }
  }
  if (!record) {
    const retryDue = nextPiFollowupAbortWriteRetryMs(nowMs, 1);
    try {
      await schedulePiFollowupAbortRecoveryRetry(
        deps.store,
        {
          sourceJobId: row.id,
          owner: row.owner,
          repo: row.repo,
          prNumber: row.prNumber,
          headSha: (row.headSha ?? "").trim(),
          error: row.error ?? "",
          issueNumber: row.issueNumber ?? 0,
        },
        retryDue,
        nowMs
      );
    } catch (err) {
      log(`pi-abort-retry exhaustion retry schedule failed row ${row.id}: ${errorMessage(err)}`);
    }
    delaySourceRetry(deps.store, row.id, retryDue);
    const issueNumber = row.issueNumber && row.issueNumber > 0 ? row.issueNumber : row.prNumber;
    const reason = `recovery aborted on ${(row.headSha ?? "").trim().slice(0, 8)}`;
    log(`pi-abort-retry exhausted ${row.owner}/${row.repo}#${row.prNumber}: ${reason}`);
    const sitOk = await ensureExhaustedSit(
      deps.store.sits,
      deps.store,
      row.owner,
      row.repo,
      issueNumber,
      row.prNumber,
      log
    );
    if (!sitOk) recordSitPending(deps.store, row.owner, row.repo, issueNumber, row.prNumber, reason, nowMs);
    result.exhausted += 1;
    return;
  }
  const sourceId = abortRetrySourceIdFor(row.delivery);
  const sourceRecord = sourceId
    ? await readPiFollowupAbortRecovery(deps.store, sourceId).catch(() => undefined)
    : undefined;
  if (sourceRecord) {
    await retireRecoveryRecord(deps.store, sourceRecord, "recovery aborted", "exhausted", nowMs, log, emptyResult());
  }
  const reason = `recovery aborted on ${(row.headSha ?? "").trim().slice(0, 8)}`;
  log(`pi-abort-retry exhausted ${row.owner}/${row.repo}#${row.prNumber}: ${reason}`);
  await retireRecoveryRecord(deps.store, record, reason, "exhausted", nowMs, log, result);
  const issueNumber = row.issueNumber && row.issueNumber > 0 ? row.issueNumber : row.prNumber;
  const sitOk = await ensureExhaustedSit(
    deps.store.sits,
    deps.store,
    row.owner,
    row.repo,
    issueNumber,
    row.prNumber,
    log
  );
  if (!sitOk) recordSitPending(deps.store, row.owner, row.repo, issueNumber, row.prNumber, reason, nowMs);
}

async function runRecovery(
  deps: AbortRetryTickDeps,
  nowMs: number,
  workerHarness: string,
  pacing: RouterPacingState
): Promise<AbortRetryTickResult> {
  const log = deps.logger ?? (() => undefined);
  const result = emptyResult();
  if ((deps.policy.forgeKind ?? "github").trim().toLowerCase() !== "github") return result;
  const pendingHandled = await processDuePendingEffects(deps, nowMs, log, result);
  if (pendingHandled) return result;
  if (workerHarness !== "pi") return result;
  // Ledger-only exhaustion for a failed recovery job needs no forge read and
  // stays visible even inside the per-minute check window.
  try {
    const abortedId = await findAbortedPiFollowupRecoveryJob(deps.store);
    if (abortedId !== undefined) {
      if (sourceRetryDelayed(deps.store, abortedId, nowMs)) return result;
      const row = await deps.store.get(abortedId);
      if (row && isAbortRetryDelivery(row.delivery)) {
        let existing: PiFollowupAbortRecovery | undefined;
        try {
          existing = await readPiFollowupAbortRecovery(deps.store, row.id);
        } catch {
          existing = undefined;
        }
        if (
          existing &&
          (existing.state === "retired" || existing.state === "exhausted" || existing.state === "started")
        ) {
          return result;
        }
        pacing.lastStartedMs = nowMs;
        result.scanned = 1;
        await exhaustAbortedRecoveryRow(deps, row, existing, nowMs, log, result);
        return result;
      }
    }
  } catch (err) {
    log(`pi-abort-retry exhaustion scan failed: ${errorMessage(err)}`);
  }
  if (nowMs < pacing.blockedUntilMs) return result;
  if (nowMs >= pacing.lastStartedMs) {
    if (pacing.lastStartedMs > Number.NEGATIVE_INFINITY) {
      if (nowMs - pacing.lastStartedMs < PI_FOLLOWUP_ABORT_MIN_CHECK_INTERVAL_MS) return result;
    }
  }

  const limit = deps.limit ?? PI_FOLLOWUP_ABORT_CANDIDATE_LIMIT;
  let candidates: PiFollowupAbortCandidate[];
  if (deps.candidates !== undefined) {
    candidates = deps.candidates.slice(0, limit).map((row) => ({
      sourceJobId: row.id,
      untracked: true,
      dueAtMs: nowMs,
    }));
  } else {
    const shaped = deps.store as {
      rows?: unknown;
      sql?: unknown;
      listFollowupAbortCandidates?: (limit: number) => Promise<ReviewJobRecord[]>;
    };
    const scan = shaped.listFollowupAbortCandidates;
    if (!Array.isArray(shaped.rows) && !shaped.sql && typeof scan === "function") {
      try {
        const rows = await scan.call(deps.store, limit);
        candidates = rows.map((row) => ({ sourceJobId: row.id, untracked: true, dueAtMs: nowMs }));
      } catch (err) {
        log(`pi-abort-retry candidate scan failed: ${errorMessage(err)}`);
        return result;
      }
    } else {
      try {
        candidates = await listDuePiFollowupAbortCandidates(deps.store, nowMs, limit);
      } catch (err) {
        log(`pi-abort-retry candidate scan failed: ${errorMessage(err)}`);
        return result;
      }
    }
  }
  candidates = candidates.filter((candidate) => !sourceRetryDelayed(deps.store, candidate.sourceJobId, nowMs));
  result.scanned = candidates.length;
  if (candidates.length === 0) return result;

  const candidate = candidates[0]!;
  let existing: PiFollowupAbortRecovery | undefined;
  if (!candidate.untracked) {
    try {
      existing = await readPiFollowupAbortRecovery(deps.store, candidate.sourceJobId);
    } catch (err) {
      log(`pi-abort-retry recovery read failed row ${candidate.sourceJobId}: ${errorMessage(err)}`);
      result.deferred += 1;
      return result;
    }
    if (!existing) return result;
    if (existing.state === "retired" || existing.state === "exhausted" || existing.state === "started") return result;
    if (existing.state === "starting") {
      if (existing.dueAtMs > nowMs) return result;
      pacing.lastStartedMs = nowMs;
      result.scanned = 1;
      await processStartingCandidate(deps, existing, nowMs, log, result);
      return result;
    }
  }

  let row: ReviewJobRecord | undefined;
  try {
    row = await deps.store.get(candidate.sourceJobId);
  } catch (err) {
    log(`pi-abort-retry source read failed row ${candidate.sourceJobId}: ${errorMessage(err)}`);
    result.deferred += 1;
    return result;
  }
  if (!row) {
    if (existing) {
      pacing.lastStartedMs = nowMs;
      await retireRecoveryRecord(deps.store, existing, "source row missing", "retired", nowMs, log, result);
    }
    return result;
  }
  if (
    !existing &&
    !isAbortRetryDelivery(row.delivery) &&
    !isAbortRetryCandidateRow(row, { forgeKind: deps.policy.forgeKind, harnessMode: workerHarness })
  ) {
    result.deferred += 1;
    return result;
  }
  if (isAbortRetryDelivery(row.delivery)) {
    pacing.lastStartedMs = nowMs;
    await exhaustAbortedRecoveryRow(deps, row, existing, nowMs, log, result);
    return result;
  }
  await processRegularCandidate(deps, row, existing, nowMs, log, result, pacing);
  return result;
}

/**
 * Router recovery tick: find due recovery work from the durable recovery
 * state/ledger (including existing failed Pi rows), gate each against live
 * GitHub + CI, and enqueue at most one ordinary follow-up per repo/PR/head.
 * Racing ticks coalesce through durable claim and `enqueueIssue`'s delivery
 * dedupe; failed or uncertain writes are reread and retried paced.
 */
export async function recoverPiFollowupAbortsOnTick(deps: AbortRetryTickDeps): Promise<AbortRetryTickResult> {
  const nowMs = deps.nowMs ?? Date.now();
  const pacing = routerStateFor(deps);
  if (pacing.inFlight) {
    await pacing.inFlight.catch(() => undefined);
    return emptyResult();
  }
  if (nowMs < pacing.lastStartedMs) {
    pacing.lastStartedMs = Number.NEGATIVE_INFINITY;
    pacing.blockedUntilMs = 0;
  }
  const workerHarness = await resolveRoleHarnessSelection({
    role: "worker",
    ...(deps.workerHarnessMode !== undefined ? { override: deps.workerHarnessMode } : {}),
    ...(deps.resolveWorkerHarness ? { resolver: deps.resolveWorkerHarness } : {}),
    fallbackMode: deps.policy.harnessMode,
  });
  let run: Promise<AbortRetryTickResult>;
  run = runRecovery(deps, nowMs, workerHarness, pacing).finally(() => {
    if (pacing.inFlight === run) pacing.inFlight = undefined;
  });
  pacing.inFlight = run;
  return run;
}
