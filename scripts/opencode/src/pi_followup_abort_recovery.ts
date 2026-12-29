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
  deferRecoveryRecord,
  deferStartingRecord,
  delaySourceRetry,
  ensureExhaustedSit,
  exhaustRecoveryWithSit,
  markParkPending,
  markStarted,
  PI_FOLLOWUP_ABORT_MUTEX_SIT,
  processDueExhaustedSitRepairs,
  processDuePendingEffects,
  recordTransition,
  rescheduleStartingRecord,
  retireRecoveryRecord,
  sourceRetryDelayed,
} from "./pi_followup_abort_effects.ts";
import {
  type AbortRetryGateApi,
  type AbortRetryPolicy,
  checkAbortRetryCiGate,
  checkLiveAbortEligibility,
  classifyAbortSiblings,
  isSameIssueOrPr,
  type LivePr,
} from "./pi_followup_abort_eligibility.ts";
import {
  nextPiFollowupAbortWriteRetryMs,
  PI_FOLLOWUP_ABORT_CLAIM_LEASE_MS,
  PI_FOLLOWUP_ABORT_MIN_CHECK_INTERVAL_MS,
  piFollowupAbortRateLimitDelayMs,
} from "./pi_followup_abort_schedule.ts";
import {
  abortRetryDeliveryFor,
  abortRetrySourceIdFor,
  claimPiFollowupAbortRecovery,
  claimPiFollowupAbortStartingRecovery,
  findAbortedPiFollowupRecoveryJob,
  isAbortFailureText,
  isAbortRetryCandidateRow,
  isAbortRetryDelivery,
  listAbortRetrySiblingRows,
  listDuePiFollowupAbortCandidates,
  type PiFollowupAbortCandidate,
  type PiFollowupAbortRecovery,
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

const PI_FOLLOWUP_ABORT_CANDIDATE_LIMIT = 50;

export interface AbortRetryTickDeps {
  store: Pick<
    ReviewJobStore,
    | "get"
    | "listRowsForNumber"
    | "listInflight"
    | "skipLatches"
    | "escalations"
    | "sits"
    | "isCancelRequested"
    | "enqueueIssue"
    | "readIssueSkipLatch"
  > & {
    sql?: import("./sql_client.ts").SqlClient;
    rows?: ReviewJobRecord[];
    wakeCauses?: {
      list(jobKey: string, state?: "pending" | "promoted" | "parked"): Promise<Array<{ delivery?: string }>>;
      parkPendingByDelivery(jobKey: string, delivery: string, reason: string): Promise<number>;
    };
  };
  api: AbortRetryGateApi;
  policy: AbortRetryPolicy & { forgeKind?: string; harnessMode?: string };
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

interface RouterPacingState {
  lastStartedMs: number;
  blockedUntilMs: number;
  inFlight?: Promise<AbortRetryTickResult>;
}

const routerStates = new WeakMap<object, RouterPacingState>();

function routerStateFor(deps: AbortRetryTickDeps): RouterPacingState {
  const key = deps.routerKey ?? deps.probeKey ?? (deps.store as object);
  let state = routerStates.get(key);
  if (!state) {
    state = { lastStartedMs: Number.NEGATIVE_INFINITY, blockedUntilMs: 0 };
    routerStates.set(key, state);
  }
  return state;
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

async function parkRecoveryPendingCauses(
  store: AbortRetryTickDeps["store"],
  jobKey: string,
  delivery: string,
  logger: (message: string) => void
): Promise<boolean> {
  const wakeCauses = store.wakeCauses;
  if (!wakeCauses) return true;
  const isRecoveryDelivery = (value: unknown): value is string =>
    typeof value === "string" && value.trim() !== "" && (value === delivery || isAbortRetryDelivery(value));
  try {
    const pending = await wakeCauses.list(jobKey, "pending");
    const recoveryDeliveries = [
      ...new Set(pending.map((cause) => cause.delivery).filter((value): value is string => isRecoveryDelivery(value))),
    ];
    for (const target of recoveryDeliveries) {
      await wakeCauses.parkPendingByDelivery(jobKey, target, "pi-abort-retry-coalesced");
    }
    const remaining = await wakeCauses.list(jobKey, "pending");
    return !remaining.some((cause) => isRecoveryDelivery(cause.delivery));
  } catch (err) {
    logger(`pi-abort-retry pending cause park failed: ${errorMessage(err)}`);
    return false;
  }
}

function sourceIssueNumber(fresh: ReviewJobRecord | undefined, recovery: PiFollowupAbortRecovery | undefined): number {
  if (typeof fresh?.issueNumber === "number" && Number.isFinite(fresh.issueNumber) && fresh.issueNumber > 0) {
    return fresh.issueNumber;
  }
  if (recovery && recovery.issueNumber > 0) return recovery.issueNumber;
  return fresh?.prNumber ?? recovery?.prNumber ?? 0;
}

type RecoveryPreconditionResult =
  | { status: "ok" }
  | { status: "retire"; reason: string; headSettled: boolean }
  | { status: "exhaust"; reason: string }
  | { status: "defer"; reason: string; retryDelayMs?: number };

async function checkRecoveryPreconditions(
  deps: AbortRetryTickDeps,
  fresh: ReviewJobRecord,
  recovery: PiFollowupAbortRecovery | undefined,
  log: (message: string) => void,
  nowMs: number
): Promise<RecoveryPreconditionResult> {
  const owner = fresh.owner;
  const repo = fresh.repo;
  const issueNumber = sourceIssueNumber(fresh, recovery);
  try {
    const rawGen = (fresh.payload as { generation?: unknown } | null)?.generation;
    const payloadGen = typeof rawGen === "number" && Number.isFinite(rawGen) ? rawGen : 0;
    const latch = await deps.store.readIssueSkipLatch(owner, repo, issueNumber);
    const currentGen = (latch as { generation?: unknown } | undefined)?.generation;
    if (typeof currentGen === "number" && Number.isFinite(currentGen) && currentGen > payloadGen) {
      return { status: "retire", reason: `generation reset for ${owner}/${repo}#${issueNumber}`, headSettled: true };
    }
  } catch (err) {
    log(`pi-abort-retry precondition generation read failed row ${fresh.id}: ${errorMessage(err)}`);
    const retryDelayMs = piFollowupAbortRateLimitDelayMs(err, nowMs);
    return {
      status: "defer",
      reason: "pi-abort-retry generation read failed",
      ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
    };
  }
  let siblings: ReviewJobRecord[];
  try {
    siblings = await listAbortRetrySiblingRows(deps.store, owner, repo, fresh.prNumber, fresh.headSha ?? "");
  } catch (err) {
    log(`pi-abort-retry precondition sibling read failed row ${fresh.id}: ${errorMessage(err)}`);
    const retryDelayMs = piFollowupAbortRateLimitDelayMs(err, nowMs);
    return {
      status: "defer",
      reason: "pi-abort-retry sibling lookup failed",
      ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
    };
  }
  const head = (fresh.headSha ?? "").trim().toLowerCase();
  const siblingScan = classifyAbortSiblings(fresh, head, siblings);
  if (siblingScan.action === "exhaust") return { status: "exhaust", reason: siblingScan.reason };
  if (siblingScan.action === "retire") {
    return { status: "retire", reason: siblingScan.reason, headSettled: siblingScan.headSettled };
  }
  try {
    const inflight = await deps.store.listInflight(200);
    const competing = inflight.filter(
      (entry) =>
        entry.id !== fresh.id &&
        entry.owner === owner &&
        entry.repo === repo &&
        isSameIssueOrPr(entry, issueNumber, fresh.prNumber) &&
        (entry.kind === "follow-up" || entry.kind === "implement" || entry.kind === "conflict") &&
        (entry.state === "queued" || entry.state === "leased")
    );
    if (competing.length > 0) {
      const superseding = competing.find(
        (entry) =>
          entry.kind === "follow-up" &&
          entry.id > fresh.id &&
          !isAbortRetryDelivery(entry.delivery) &&
          (entry.headSha ?? "").trim().toLowerCase() === head
      );
      if (superseding) {
        return {
          status: "retire",
          reason: `superseded by ordinary follow-up row ${superseding.id}`,
          headSettled: false,
        };
      }
      return { status: "defer", reason: "pi-abort-retry competing live work" };
    }
  } catch (err) {
    log(`pi-abort-retry precondition inflight read failed row ${fresh.id}: ${errorMessage(err)}`);
    const retryDelayMs = piFollowupAbortRateLimitDelayMs(err, nowMs);
    return {
      status: "defer",
      reason: "pi-abort-retry inflight lookup failed",
      ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
    };
  }
  return { status: "ok" };
}

async function startRecoveryWake(
  deps: AbortRetryTickDeps,
  fresh: ReviewJobRecord,
  record: PiFollowupAbortRecovery,
  job: IssueJob,
  alreadyStarting: boolean,
  nowMs: number,
  log: (message: string) => void,
  result: AbortRetryTickResult
): Promise<void> {
  const delivery = job.delivery;
  let current = record;
  if (!alreadyStarting) {
    const starting: PiFollowupAbortRecovery = {
      ...current,
      checks: current.checks + 1,
      state: "starting",
      issueNumber: job.issueNumber || current.issueNumber,
      recoveryDelivery: delivery,
      recoveryJobKey: workerJobKey(job),
      dueAtMs: nextPiFollowupAbortWriteRetryMs(nowMs, 1),
      updatedAtMs: nowMs,
      headSettled: false,
      sitPending: false,
      parkPending: false,
    };
    let startingPersisted = false;
    try {
      startingPersisted = await writePiFollowupAbortRecovery(deps.store, starting, {
        state: current.state,
        checks: current.checks,
      });
    } catch (err) {
      log(`pi-abort-retry starting write failed row ${fresh.id}: ${errorMessage(err)}`);
    }
    if (!startingPersisted) {
      try {
        const reread = await readPiFollowupAbortRecovery(deps.store, fresh.id);
        if (reread?.state === "starting" && reread.recoveryDelivery === delivery) {
          startingPersisted = true;
          current = reread;
        } else if (reread && reread.state !== current.state) {
          return;
        }
      } catch (err) {
        log(`pi-abort-retry starting reread failed row ${fresh.id}: ${errorMessage(err)}`);
      }
    }
    if (!startingPersisted) {
      await recordTransition(
        deps.store,
        fresh.id,
        starting,
        { state: current.state, checks: current.checks },
        nowMs,
        1,
        log
      );
      result.deferred += 1;
      return;
    }
    current = { ...starting };
  } else {
    // Revalidation ownership: the claimed starting record must still be ours
    // before the wake is enqueued. A failed CAS (a competing tick retired or
    // advanced the row) aborts the enqueue instead of refilling a start.
    const jobKey = workerJobKey(job);
    const updated: PiFollowupAbortRecovery = {
      ...current,
      checks: current.checks + 1,
      state: "starting",
      issueNumber: job.issueNumber || current.issueNumber,
      recoveryDelivery: delivery,
      recoveryJobKey: jobKey,
      dueAtMs: nextPiFollowupAbortWriteRetryMs(nowMs, 1),
      updatedAtMs: nowMs,
    };
    let written = false;
    try {
      written = await writePiFollowupAbortRecovery(deps.store, updated, {
        state: current.state,
        checks: current.checks,
      });
    } catch (err) {
      log(`pi-abort-retry starting update failed row ${fresh.id}: ${errorMessage(err)}`);
    }
    if (written) {
      current = { ...updated };
    } else {
      let reread: PiFollowupAbortRecovery | undefined;
      try {
        reread = await readPiFollowupAbortRecovery(deps.store, fresh.id);
      } catch (err) {
        log(`pi-abort-retry starting update reread failed row ${fresh.id}: ${errorMessage(err)}`);
      }
      if (
        reread &&
        reread.state === "starting" &&
        reread.checks === updated.checks &&
        reread.recoveryDelivery === delivery &&
        reread.recoveryJobKey === jobKey &&
        reread.claimToken === current.claimToken
      ) {
        current = { ...reread };
      } else if (
        reread &&
        reread.state === "starting" &&
        reread.checks === current.checks &&
        reread.claimToken === current.claimToken
      ) {
        await recordTransition(
          deps.store,
          fresh.id,
          updated,
          { state: current.state, checks: current.checks },
          nowMs,
          1,
          log
        );
        result.deferred += 1;
        return;
      } else {
        if (!reread) result.deferred += 1;
        return;
      }
    }
  }
  try {
    await suppressOwnerlessMutex(
      deps.store.sits,
      deps.store,
      job.owner,
      job.repo,
      job.issueNumber,
      fresh.prNumber,
      log
    );
  } catch {
    // Best-effort; the enqueue below still decides.
  }
  try {
    const enqueued = await deps.store.enqueueIssue(job);
    if (enqueued.queued) {
      await markStarted(deps.store, current, nowMs, log);
      result.queued += 1;
      log(`pi-abort-retry queued ${enqueued.key} delivery=${delivery} source-row=${fresh.id}`);
      return;
    }
    const confirmed = await linkedRecoveryJob(deps.store, current.owner, current.repo, current.prNumber, delivery);
    if (confirmed.status === "found") {
      await markStarted(deps.store, current, nowMs, log);
      result.queued += 1;
      log(`pi-abort-retry confirmed existing start delivery=${delivery} source-row=${fresh.id}`);
      return;
    }
    if (confirmed.status === "unknown") {
      await rescheduleStartingRecord(deps.store, current, nextPiFollowupAbortWriteRetryMs(nowMs, 1), nowMs, log);
      result.deferred += 1;
      return;
    }
    const jobKey = workerJobKey(job);
    const parked = await parkRecoveryPendingCauses(deps.store, jobKey, delivery, log);
    if (!parked) {
      log(`pi-abort-retry pending cause park deferred ${enqueued.key} delivery=${delivery} source-row=${fresh.id}`);
      await markParkPending(deps.store, current, jobKey, delivery, nowMs, log);
      result.deferred += 1;
      return;
    }
    log(`pi-abort-retry coalesced with ordinary wake ${enqueued.key} delivery=${delivery} source-row=${fresh.id}`);
    await retireRecoveryRecord(deps.store, current, "coalesced with ordinary wake", "retired", nowMs, log, result, {
      headSettled: false,
    });
  } catch (err) {
    log(`pi-abort-retry enqueue failed row ${fresh.id}: ${errorMessage(err)}`);
    const committed = await linkedRecoveryJob(deps.store, current.owner, current.repo, current.prNumber, delivery);
    if (committed.status === "found") {
      log(`pi-abort-retry enqueue committed despite error row ${fresh.id}: ${errorMessage(err)}`);
      await markStarted(deps.store, current, nowMs, log);
      result.queued += 1;
      return;
    }
    if (current.dueAtMs <= nowMs) {
      await rescheduleStartingRecord(deps.store, current, nextPiFollowupAbortWriteRetryMs(nowMs, 1), nowMs, log);
    }
    result.deferred += 1;
  }
}

type StartValidation =
  | {
      status: "ok";
      fresh: ReviewJobRecord;
      live: Extract<Awaited<ReturnType<typeof checkLiveAbortEligibility>>, { action: "ok" }>;
    }
  | { status: "retire"; reason: string; headSettled: boolean; fresh?: ReviewJobRecord }
  | { status: "exhaust"; reason: string; fresh?: ReviewJobRecord }
  | { status: "defer"; reason?: string; retryDelayMs?: number; fresh?: ReviewJobRecord };

/**
 * One pre-start pipeline shared by starting retries and regular pre-start
 * revalidation: source reread and head validation, durable cancel check,
 * preconditions, live eligibility, optional CI gate, preconditions again and a
 * final source reread. Every step returns ok/retire/exhaust/defer so the two
 * callers cannot drift.
 */
async function validateRecoveryStart(
  deps: AbortRetryTickDeps,
  sourceId: number,
  recovery: PiFollowupAbortRecovery,
  expectedHeadInput: string,
  runCiGate: boolean,
  log: (message: string) => void,
  nowMs: number
): Promise<StartValidation> {
  const expectedHead = expectedHeadInput.trim();
  let current: ReviewJobRecord | undefined;
  try {
    current = await deps.store.get(sourceId);
  } catch (err) {
    log(`pi-abort-retry pre-start reread failed row ${sourceId}: ${errorMessage(err)}`);
    const retryDelayMs = piFollowupAbortRateLimitDelayMs(err, nowMs);
    return { status: "defer", ...(retryDelayMs !== undefined ? { retryDelayMs } : {}) };
  }
  if (
    current?.state !== "failed" ||
    current.cancelRequested ||
    current.resultMarkdown ||
    !isAbortFailureText(current.error)
  ) {
    return {
      status: "retire",
      reason: `source row ${sourceId} no longer eligible`,
      headSettled: true,
      ...(current ? { fresh: current } : {}),
    };
  }
  if ((current.headSha ?? "").trim().toLowerCase() !== expectedHead.toLowerCase()) {
    return { status: "retire", reason: `PR head changed from ${expectedHead}`, headSettled: true, fresh: current };
  }
  try {
    if (await deps.store.isCancelRequested(current.id)) {
      return {
        status: "retire",
        reason: `source row ${current.id} cancel requested`,
        headSettled: true,
        fresh: current,
      };
    }
  } catch (err) {
    log(`pi-abort-retry pre-start cancel read failed row ${current.id}: ${errorMessage(err)}`);
    const retryDelayMs = piFollowupAbortRateLimitDelayMs(err, nowMs);
    return { status: "defer", fresh: current, ...(retryDelayMs !== undefined ? { retryDelayMs } : {}) };
  }
  const preconditions = await checkRecoveryPreconditions(deps, current, recovery, log, nowMs);
  if (preconditions.status !== "ok") return { ...preconditions, fresh: current };
  const liveHead = (current.headSha ?? expectedHead).trim();
  const liveResult = await checkLiveAbortEligibility({
    api: deps.api,
    owner: current.owner,
    repo: current.repo,
    prNumber: current.prNumber,
    headSha: liveHead,
    rowIssueNumber: sourceIssueNumber(current, recovery),
    policy: deps.policy,
    nowMs,
    logger: log,
    rowId: current.id,
  });
  if (liveResult.action === "settle") {
    return {
      status: "retire",
      reason: liveResult.reason,
      headSettled: liveResult.headSettled !== false,
      fresh: current,
    };
  }
  if (liveResult.action === "defer") {
    return {
      status: "defer",
      reason: liveResult.reason,
      fresh: current,
      ...(liveResult.retryDelayMs !== undefined ? { retryDelayMs: liveResult.retryDelayMs } : {}),
    };
  }
  const live = liveResult;
  if (runCiGate) {
    const ciGate = await checkAbortRetryCiGate({
      store: deps.store,
      api: deps.api,
      owner: current.owner,
      repo: current.repo,
      prNumber: current.prNumber,
      pr: live.pr,
      workingIssue: live.workingIssue,
      liveHeadSha: live.liveHeadSha,
      defaultBranch: live.defaultBranch,
      ...(live.load ? { load: live.load } : {}),
      policy: deps.policy,
      nowMs,
      logger: log,
      rowId: current.id,
    });
    if (ciGate.action === "settle") {
      return {
        status: "retire",
        reason: ciGate.reason,
        headSettled: ciGate.headSettled !== false,
        fresh: current,
      };
    }
    if (ciGate.action === "defer") {
      return {
        status: "defer",
        reason: ciGate.reason,
        fresh: current,
        ...(ciGate.retryDelayMs !== undefined ? { retryDelayMs: ciGate.retryDelayMs } : {}),
      };
    }
  }
  const rechecked = await checkRecoveryPreconditions(deps, current, recovery, log, nowMs);
  if (rechecked.status !== "ok") return { ...rechecked, fresh: current };
  let tail: ReviewJobRecord | undefined;
  try {
    tail = await deps.store.get(current.id);
    if (tail?.state !== "failed" || tail.cancelRequested || tail.resultMarkdown || !isAbortFailureText(tail.error)) {
      return {
        status: "retire",
        reason: `source row ${current.id} no longer eligible`,
        headSettled: true,
        ...(tail ? { fresh: tail } : {}),
      };
    }
    if ((tail.headSha ?? "").trim().toLowerCase() !== expectedHead.toLowerCase()) {
      return { status: "retire", reason: `PR head changed from ${expectedHead}`, headSettled: true, fresh: tail };
    }
    if (await deps.store.isCancelRequested(tail.id)) {
      return { status: "retire", reason: `source row ${tail.id} cancel requested`, headSettled: true, fresh: tail };
    }
  } catch (err) {
    log(`pi-abort-retry pre-start final reread failed row ${current.id}: ${errorMessage(err)}`);
    const retryDelayMs = piFollowupAbortRateLimitDelayMs(err, nowMs);
    return { status: "defer", fresh: current, ...(retryDelayMs !== undefined ? { retryDelayMs } : {}) };
  }
  return { status: "ok", fresh: tail, live };
}

/** Shared mapping of one validated start attempt to its durable transition. */
async function handleStartValidation(
  deps: AbortRetryTickDeps,
  record: PiFollowupAbortRecovery,
  fallbackFresh: ReviewJobRecord | undefined,
  validation: StartValidation,
  alreadyStarting: boolean,
  nowMs: number,
  log: (message: string) => void,
  result: AbortRetryTickResult,
  pacing: RouterPacingState
): Promise<void> {
  const phase = alreadyStarting ? "starting revalidation" : "pre-start revalidation";
  if (validation.status === "retire") {
    log(`pi-abort-retry ${phase} retired row ${record.sourceJobId}: ${validation.reason}`);
    await retireRecoveryRecord(deps.store, record, validation.reason, "retired", nowMs, log, result, {
      headSettled: validation.headSettled,
    });
    return;
  }
  if (validation.status === "exhaust") {
    log(`pi-abort-retry ${phase} exhausted row ${record.sourceJobId}`);
    await exhaustRecoveryWithSit(
      deps.store,
      record,
      validation.reason,
      sourceIssueNumber(validation.fresh ?? fallbackFresh, record),
      nowMs,
      log,
      result
    );
    return;
  }
  if (validation.status === "defer") {
    log(`pi-abort-retry defers row ${record.sourceJobId}: ${validation.reason ?? "revalidation unavailable"}`);
    if (alreadyStarting) {
      await deferStartingRecord(deps.store, record, nowMs, validation.retryDelayMs, log, result);
    } else {
      await deferRecoveryRecord(
        deps.store,
        record,
        validation.reason ?? "pi-abort-retry pre-start validation unavailable",
        nowMs,
        validation.retryDelayMs,
        log,
        result
      );
    }
    if (validation.retryDelayMs !== undefined) {
      pacing.blockedUntilMs = Math.max(pacing.blockedUntilMs, nowMs + validation.retryDelayMs);
    }
    return;
  }
  const fresh = validation.fresh;
  const live = validation.live;
  const workingIssue = live.workingIssue || record.issueNumber || fresh.issueNumber || fresh.prNumber;
  const job = recoveryJobFor(fresh, record, workingIssue, live.pr, live.defaultBranch ?? "", deps.policy, nowMs);
  await startRecoveryWake(deps, fresh, record, job, alreadyStarting, nowMs, log, result);
}

async function processStartingCandidate(
  deps: AbortRetryTickDeps,
  recovery: PiFollowupAbortRecovery,
  nowMs: number,
  log: (message: string) => void,
  result: AbortRetryTickResult,
  pacing: RouterPacingState
): Promise<void> {
  const claimToken = `starting:${nowMs}:${recovery.sourceJobId}:${Math.random().toString(36).slice(2)}`;
  let claimed: PiFollowupAbortRecovery | undefined;
  try {
    claimed = await claimPiFollowupAbortStartingRecovery(
      deps.store,
      recovery.sourceJobId,
      nowMs,
      PI_FOLLOWUP_ABORT_CLAIM_LEASE_MS,
      claimToken
    );
  } catch (err) {
    log(`pi-abort-retry starting claim failed row ${recovery.sourceJobId}: ${errorMessage(err)}`);
    let fresh: PiFollowupAbortRecovery | undefined;
    try {
      fresh = await readPiFollowupAbortRecovery(deps.store, recovery.sourceJobId);
    } catch (rereadErr) {
      log(`pi-abort-retry starting claim reread failed row ${recovery.sourceJobId}: ${errorMessage(rereadErr)}`);
    }
    if (fresh && fresh.state === "starting" && fresh.claimToken === claimToken && fresh.checks > recovery.checks) {
      claimed = fresh;
    } else {
      const retryDue = nextPiFollowupAbortWriteRetryMs(nowMs, 1);
      try {
        await rescheduleStartingRecord(deps.store, recovery, retryDue, nowMs, log);
      } catch (rescheduleErr) {
        log(
          `pi-abort-retry starting claim retry reschedule failed row ${recovery.sourceJobId}: ${errorMessage(rescheduleErr)}`
        );
      }
      delaySourceRetry(deps.store, recovery.sourceJobId, retryDue);
      result.deferred += 1;
      return;
    }
  }
  if (!claimed) return;
  const delivery = claimed.recoveryDelivery ?? abortRetryDeliveryFor(claimed.sourceJobId);
  const linked = await linkedRecoveryJob(deps.store, claimed.owner, claimed.repo, claimed.prNumber, delivery);
  if (linked.status === "found") {
    await markStarted(deps.store, claimed, nowMs, log);
    result.queued += 1;
    log(`pi-abort-retry confirmed durable start ${delivery} source-row=${claimed.sourceJobId}`);
    return;
  }
  if (linked.status === "unknown") {
    await rescheduleStartingRecord(deps.store, claimed, nextPiFollowupAbortWriteRetryMs(nowMs, 1), nowMs, log);
    result.deferred += 1;
    return;
  }
  if (claimed.parkPending) {
    const jobKey =
      claimed.recoveryJobKey || `follow-up:${claimed.owner}/${claimed.repo}#${claimed.prNumber}:${claimed.headSha}`;
    const parked = await parkRecoveryPendingCauses(deps.store, jobKey, delivery, log);
    if (parked) {
      log(`pi-abort-retry coalesced pending cause parked source-row=${claimed.sourceJobId}`);
      await retireRecoveryRecord(deps.store, claimed, "coalesced with ordinary wake", "retired", nowMs, log, result, {
        headSettled: false,
      });
      return;
    }
    await rescheduleStartingRecord(deps.store, claimed, nextPiFollowupAbortWriteRetryMs(nowMs, 1), nowMs, log);
    result.deferred += 1;
    return;
  }
  const validation = await validateRecoveryStart(
    deps,
    claimed.sourceJobId,
    claimed,
    claimed.headSha ?? "",
    true,
    log,
    nowMs
  );
  await handleStartValidation(deps, claimed, undefined, validation, true, nowMs, log, result, pacing);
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

  const validation = await validateRecoveryStart(deps, row.id, record, (row.headSha ?? "").trim(), true, log, nowMs);
  await handleStartValidation(deps, record, row, validation, false, nowMs, log, result, pacing);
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
    if (!sitOk) {
      log(`pi-abort-retry exhaustion sit pending for ${row.owner}/${row.repo}#${row.prNumber}`);
    }
    result.exhausted += 1;
    return;
  }
  const sourceId = abortRetrySourceIdFor(row.delivery);
  const sourceRecord = sourceId
    ? await readPiFollowupAbortRecovery(deps.store, sourceId).catch(() => undefined)
    : undefined;
  if (sourceRecord) {
    await retireRecoveryRecord(deps.store, sourceRecord, "recovery aborted", "exhausted", nowMs, log, emptyResult(), {
      headSettled: true,
      sitPending: false,
      reportOutcome: false,
    });
  }
  const issueNumber = row.issueNumber && row.issueNumber > 0 ? row.issueNumber : row.prNumber;
  await exhaustRecoveryWithSit(
    deps.store,
    record,
    `recovery aborted on ${(row.headSha ?? "").trim().slice(0, 8)}`,
    issueNumber,
    nowMs,
    log,
    result
  );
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
  const pendingHandled = await processDuePendingEffects(deps.store, nowMs, log, result);
  await processDueExhaustedSitRepairs(deps.store, nowMs, log);
  if (pendingHandled) return result;
  if (workerHarness !== "pi") return result;
  // Ledger-only exhaustion for a failed recovery job needs no forge read and
  // stays visible even inside the per-minute check window.
  try {
    const abortedId = await findAbortedPiFollowupRecoveryJob(deps.store, nowMs);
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
    try {
      candidates = await listDuePiFollowupAbortCandidates(deps.store, nowMs, limit);
    } catch (err) {
      log(`pi-abort-retry candidate scan failed: ${errorMessage(err)}`);
      return result;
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
      await processStartingCandidate(deps, existing, nowMs, log, result, pacing);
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
