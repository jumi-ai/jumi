/**
 * Paced recovery for ordinary GitHub Pi follow-up CI holds.
 *
 * Due holds are selected oldest due first before limiting. One scheduled
 * check pass starts per minute per router; duplicate ticks share it. A due
 * Pi hold requires unchanged generation, current ordinary pickup and the
 * existing feedback decision. Recognized GitHub rate limits stop the pass and
 * honor Retry-After or the exhausted-quota reset.
 */
import { decideFollowUpCiHold, type FollowUpCiHoldRow, listFollowUpCiHolds } from "./followup_ci_hold.ts";
import {
  classifyDueHoldEligibility,
  type HoldApiLike,
  type HoldPickupPolicy,
  readHoldLatchGeneration,
} from "./followup_ci_hold_eligibility.ts";
import {
  deleteHoldDurably,
  durableWakeState,
  FOLLOWUP_CI_HOLD_RETIRE_MARKER,
  type HoldWorkerEnqueue,
  releaseHoldDurably,
  retireHoldDurably,
  writeHoldDueMs,
} from "./followup_ci_hold_release.ts";
import {
  FOLLOWUP_CI_HOLD_MIN_CHECK_INTERVAL_MS,
  followUpHoldWriteRetryDueMs,
  nextFollowUpHoldDueMs,
} from "./followup_ci_hold_schedule.ts";
import {
  githubRateLimitResetAtMs,
  githubRateLimitRetryAfterMs,
  isGithubRateLimitError,
  isGithubRateLimitWaitError,
} from "./github_rate_limit.ts";
import { clearSitBestEffort, type RouterSitStore } from "./router_sits.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import { type WorkerHarnessResolver, workerHarnessForWake } from "./worker_harness.ts";

export interface FollowUpCiHoldRecoveryOpts {
  holdStore: object;
  workerQueue: HoldWorkerEnqueue;
  sits?: RouterSitStore;
  api: HoldApiLike & Record<string, unknown>;
  logger: (message: string) => void;
  home: string;
  botUsername: string;
  forgeKind?: string | undefined;
  harnessMode?: string | undefined;
  workerHarnessMode?: string | undefined;
  resolveWorkerHarness?: WorkerHarnessResolver | undefined;
  defaultBranch?: string | undefined;
  nowMs?: number;
  limit?: number;
  pickupLabel?: string | undefined;
  isPickedUp?: HoldPickupPolicy["isPickedUp"];
  policy?: {
    pickupLabel?: string | undefined;
    isPickedUp?: HoldPickupPolicy["isPickedUp"];
  };
}

export interface FollowUpCiHoldRecoverySummary {
  checked: number;
  released: number;
  rearmed: number;
  dropped: number;
}

type RecoveryOutcome = "released" | "rearmed" | "dropped" | "none";

interface RouterRecoveryState {
  lastStartedMs: number;
  blockedUntilMs: number;
  inFlight?: Promise<FollowUpCiHoldRecoverySummary>;
}

const routerStates = new WeakMap<object, RouterRecoveryState>();
const pendingRetire = new WeakMap<object, Set<string>>();
const holdBackoffUntil = new WeakMap<object, Map<string, number>>();
const pendingDefer = new WeakMap<object, Map<string, number>>();

function routerKey(store: object): object {
  const sql = (store as { sql?: unknown }).sql;
  return sql && typeof sql === "object" ? (sql as object) : store;
}

function pendingRetireFor(store: object): Set<string> {
  const key = routerKey(store);
  let set = pendingRetire.get(key);
  if (!set) {
    set = new Set();
    pendingRetire.set(key, set);
  }
  return set;
}

function rememberHoldBackoff(store: object, holdKey: string, untilMs: number): void {
  const key = routerKey(store);
  let map = holdBackoffUntil.get(key);
  if (!map) {
    map = new Map();
    holdBackoffUntil.set(key, map);
  }
  map.set(holdKey, untilMs);
}

function clearHoldBackoff(store: object, holdKey: string): void {
  const key = routerKey(store);
  holdBackoffUntil.get(key)?.delete(holdKey);
  pendingDefer.get(key)?.delete(holdKey);
}

function holdBackoff(store: object, holdKey: string): number {
  return holdBackoffUntil.get(routerKey(store))?.get(holdKey) ?? 0;
}

function rememberPendingDefer(store: object, holdKey: string, dueMs: number): void {
  const key = routerKey(store);
  let map = pendingDefer.get(key);
  if (!map) {
    map = new Map();
    pendingDefer.set(key, map);
  }
  map.set(holdKey, dueMs);
}

function pendingDeferDue(store: object, holdKey: string): number | undefined {
  return pendingDefer.get(routerKey(store))?.get(holdKey);
}

/** Fresh admission supersedes any prior retire, deferral or write backoff for the key. */
export function resetFollowUpHoldRecoveryState(store: object, holdKey: string): void {
  const key = routerKey(store);
  pendingRetire.get(key)?.delete(holdKey);
  holdBackoffUntil.get(key)?.delete(holdKey);
  pendingDefer.get(key)?.delete(holdKey);
}

function activeBackoffKeys(store: object, nowMs: number): string[] {
  const map = holdBackoffUntil.get(routerKey(store));
  if (!map) return [];
  const keys: string[] = [];
  for (const [key, until] of map) if (until > nowMs) keys.push(key);
  return keys;
}

function emptySummary(): FollowUpCiHoldRecoverySummary {
  return { checked: 0, released: 0, rearmed: 0, dropped: 0 };
}

/** Retry time for a recognized GitHub limit, respecting Retry-After/reset. */
function followUpRateLimitRetryAtMs(err: unknown, nowMs: number): number | undefined {
  if (isGithubRateLimitWaitError(err)) {
    const backoff = Number.isFinite(err.backoffMs) && err.backoffMs > 0 ? err.backoffMs : 60_000;
    let at = nowMs + backoff;
    if (typeof err.resetAtMs === "number" && Number.isFinite(err.resetAtMs) && err.resetAtMs > nowMs) {
      at = Math.max(at, err.resetAtMs);
    }
    return at;
  }
  if (!isGithubRateLimitError(err)) return undefined;
  const reset = githubRateLimitResetAtMs(err);
  const retry = githubRateLimitRetryAfterMs(err, nowMs);
  let delay = 60_000;
  if (retry != null && Number.isFinite(retry) && retry > 0) delay = retry;
  if (reset != null && Number.isFinite(reset) && reset > nowMs) delay = Math.max(delay, reset - nowMs);
  return nowMs + Math.max(1, delay);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function releaseDeliveryFor(hold: FollowUpCiHoldRow): string {
  if (hold.delivery.trim()) return hold.delivery;
  return `followup-ci-hold-release:${hold.owner}/${hold.repo}#${hold.prNumber}:${hold.headSha}:${hold.firstSeenMs}`;
}

function releaseCloneUrl(hold: FollowUpCiHoldRow, pr: Record<string, unknown>): string {
  const head = isRecord(pr.head) ? pr.head : undefined;
  const repo = head && isRecord(head.repo) ? head.repo : undefined;
  const fromPr = repo && typeof repo.clone_url === "string" ? repo.clone_url.trim() : "";
  if (fromPr) return fromPr;
  return `https://github.com/${hold.owner}/${hold.repo}.git`;
}

function releaseJobFor(
  hold: FollowUpCiHoldRow,
  pr: Record<string, unknown>,
  delivery: string,
  nowMs: number,
  defaultBranch: string
): IssueJob {
  return {
    delivery,
    owner: hold.owner,
    repo: hold.repo,
    issueNumber: hold.issueNumber,
    action: "completed",
    title: typeof pr.title === "string" ? pr.title : "",
    body: typeof pr.body === "string" ? pr.body : "",
    htmlUrl: typeof pr.html_url === "string" ? pr.html_url : "",
    issueUpdatedAt: new Date(nowMs).toISOString(),
    defaultBranch,
    cloneUrl: releaseCloneUrl(hold, pr),
    receivedAt: new Date(nowMs).toISOString(),
    mode: "follow-up",
    prNumber: hold.prNumber,
    headSha: hold.headSha,
    trigger: { event: "workflow_job", sender: "workflow_job" },
  };
}

async function releaseOne(
  opts: FollowUpCiHoldRecoveryOpts,
  hold: FollowUpCiHoldRow,
  pr: Record<string, unknown>,
  nowMs: number,
  reason: string,
  defaultBranch: string
): Promise<RecoveryOutcome> {
  const delivery = releaseDeliveryFor(hold);
  const job = releaseJobFor(hold, pr, delivery, nowMs, defaultBranch);
  const result = await releaseHoldDurably({
    store: opts.holdStore,
    workerQueue: opts.workerQueue,
    hold,
    job,
    logger: opts.logger,
    nowMs,
  });
  if (result.status === "released") {
    pendingRetireFor(opts.holdStore).delete(hold.jobKey);
    if (result.holdDeleted) {
      clearHoldBackoff(opts.holdStore, hold.jobKey);
    } else {
      rememberHoldBackoff(opts.holdStore, hold.jobKey, followUpHoldWriteRetryDueMs(nowMs));
    }
    opts.logger(`followup-ci-hold release ${hold.jobKey} delivery=${delivery} (${reason})`);
    if (result.queued || result.holdDeleted) {
      await clearSitBestEffort(opts.sits, hold.owner, hold.repo, hold.issueNumber, opts.logger);
    }
    return "released";
  }
  if (result.status === "waiting") {
    rememberHoldBackoff(opts.holdStore, hold.jobKey, followUpHoldWriteRetryDueMs(nowMs));
    opts.logger(`followup-ci-hold retain ${hold.jobKey} (release deferred: ${result.reason ?? "hold retained"})`);
    return "rearmed";
  }
  rememberHoldBackoff(opts.holdStore, hold.jobKey, followUpHoldWriteRetryDueMs(nowMs));
  opts.logger(
    `followup-ci-hold release failed for ${hold.jobKey}: ${result.reason ?? "neither hold nor wake durable"}`
  );
  return "none";
}

async function retainHold(
  store: object,
  hold: FollowUpCiHoldRow,
  nowMs: number,
  logger: (message: string) => void,
  reason: string
): Promise<RecoveryOutcome> {
  const due = nextFollowUpHoldDueMs(hold.firstSeenMs, hold.waitUntilMs, nowMs);
  const written = await writeHoldDueMs(store, hold, due, logger);
  logger(`followup-ci-hold retain ${hold.jobKey} (${reason}) due=${new Date(due).toISOString()}`);
  if (written === "gone") {
    clearHoldBackoff(store, hold.jobKey);
    return "none";
  }
  if (written === "retained" || written === "unknown") {
    rememberPendingDefer(store, hold.jobKey, due);
    rememberHoldBackoff(store, hold.jobKey, followUpHoldWriteRetryDueMs(nowMs));
  }
  return "rearmed";
}

async function retireHold(
  opts: FollowUpCiHoldRecoveryOpts,
  hold: FollowUpCiHoldRow,
  nowMs: number,
  reason: string
): Promise<RecoveryOutcome> {
  const { holdStore: store, logger } = opts;
  const state = await retireHoldDurably(store, hold, nowMs, logger);
  logger(`followup-ci-hold drop ${hold.jobKey} (${reason})`);
  if (state === "deleted") {
    pendingRetireFor(store).delete(hold.jobKey);
    clearHoldBackoff(store, hold.jobKey);
    await clearSitBestEffort(opts.sits, hold.owner, hold.repo, hold.issueNumber, logger);
    return "dropped";
  }
  pendingRetireFor(store).add(hold.jobKey);
  rememberHoldBackoff(store, hold.jobKey, followUpHoldWriteRetryDueMs(nowMs));
  return "rearmed";
}

type DefaultBranchCache = Map<string, string | null>;

async function defaultBranchFor(
  opts: FollowUpCiHoldRecoveryOpts,
  hold: FollowUpCiHoldRow,
  cache: DefaultBranchCache
): Promise<string | undefined> {
  const provided = (opts.defaultBranch ?? "").trim();
  if (provided) return provided;
  const repoKey = `${hold.owner}/${hold.repo}`.toLowerCase();
  if (cache.has(repoKey)) return cache.get(repoKey) ?? undefined;
  const api = opts.api as { getRepo?: (owner: string, repo: string) => Promise<unknown> };
  if (typeof api.getRepo !== "function") {
    cache.set(repoKey, null);
    return undefined;
  }
  try {
    const info = await api.getRepo(hold.owner, hold.repo);
    const branch =
      isRecord(info) && typeof info.default_branch === "string" && info.default_branch.trim()
        ? info.default_branch.trim()
        : null;
    cache.set(repoKey, branch);
    return branch ?? undefined;
  } catch (err) {
    if (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err)) throw err;
    opts.logger(`followup-ci-hold default branch read failed for ${hold.owner}/${hold.repo}: ${errorMessage(err)}`);
    cache.set(repoKey, null);
    return undefined;
  }
}

async function processDueHold(
  opts: FollowUpCiHoldRecoveryOpts,
  hold: FollowUpCiHoldRow,
  harness: string | undefined,
  nowMs: number,
  branchCache: DefaultBranchCache
): Promise<RecoveryOutcome> {
  const store = opts.holdStore;
  const logger = opts.logger;
  if (hold.delivery === FOLLOWUP_CI_HOLD_RETIRE_MARKER || pendingRetireFor(store).has(hold.jobKey)) {
    const deleted = await deleteHoldDurably(store, hold, logger);
    if (deleted === "deleted") {
      pendingRetireFor(store).delete(hold.jobKey);
      clearHoldBackoff(store, hold.jobKey);
      await clearSitBestEffort(opts.sits, hold.owner, hold.repo, hold.issueNumber, logger);
      return "dropped";
    }
    await writeHoldDueMs(store, hold, followUpHoldWriteRetryDueMs(nowMs), logger);
    rememberHoldBackoff(store, hold.jobKey, followUpHoldWriteRetryDueMs(nowMs));
    return "rearmed";
  }

  const deferredDue = pendingDeferDue(store, hold.jobKey);
  if (deferredDue !== undefined) {
    const written = await writeHoldDueMs(store, hold, deferredDue, logger);
    if (written === "done" || written === "gone") {
      clearHoldBackoff(store, hold.jobKey);
    } else {
      rememberHoldBackoff(store, hold.jobKey, followUpHoldWriteRetryDueMs(nowMs));
    }
    logger(`followup-ci-hold defer retry ${hold.jobKey} state=${written}`);
    return written === "gone" ? "none" : "rearmed";
  }

  // A previous release may already be durable while its hold delete failed.
  // The release persists its delivery on the hold before enqueueing, so the
  // same durable row confirms the wake after a restart.
  const knownRelease = hold.delivery;
  if (knownRelease.trim()) {
    const state = await durableWakeState(store, {
      jobKey: hold.jobKey,
      delivery: knownRelease,
      owner: hold.owner,
      repo: hold.repo,
      prNumber: hold.prNumber,
    });
    if (state === "job" || state === "cause") {
      const deleted = await deleteHoldDurably(store, hold, logger);
      if (deleted === "deleted") {
        pendingRetireFor(store).delete(hold.jobKey);
        clearHoldBackoff(store, hold.jobKey);
        await clearSitBestEffort(opts.sits, hold.owner, hold.repo, hold.issueNumber, logger);
        logger(`followup-ci-hold consume durable release ${hold.jobKey}`);
        return "none";
      }
      await writeHoldDueMs(store, hold, followUpHoldWriteRetryDueMs(nowMs), logger);
      rememberHoldBackoff(store, hold.jobKey, followUpHoldWriteRetryDueMs(nowMs));
      return "rearmed";
    }
    if (state === "unknown") {
      return retainHold(store, hold, nowMs, logger, "release durability unreadable");
    }
  }

  const mode = (harness ?? "").trim().toLowerCase();
  if (mode !== "pi" && mode !== "legacy") {
    return retainHold(store, hold, nowMs, logger, "unknown worker selection");
  }

  if (mode === "pi") {
    const generation = await readHoldLatchGeneration(store, hold.owner, hold.repo, hold.issueNumber);
    if (!generation.ok) {
      if (generation.error && followUpRateLimitRetryAtMs(generation.error, nowMs) !== undefined) {
        throw generation.error;
      }
      return retainHold(store, hold, nowMs, logger, "generation read failed");
    }
    if (generation.generation !== hold.generation) {
      return retireHold(opts, hold, nowMs, "generation change honors pickup removal");
    }
  }

  const policy: HoldPickupPolicy = {
    botUsername: opts.botUsername,
    pickupLabel: opts.pickupLabel ?? opts.policy?.pickupLabel,
    isPickedUp: opts.isPickedUp ?? opts.policy?.isPickedUp,
  };
  const eligibility = await classifyDueHoldEligibility({
    api: opts.api,
    hold,
    policy,
  });
  if (eligibility.status === "retain") {
    return retainHold(store, hold, nowMs, logger, eligibility.reason);
  }
  if (eligibility.status === "retire") {
    return retireHold(opts, hold, nowMs, eligibility.reason);
  }

  const defaultBranch = await defaultBranchFor(opts, hold, branchCache);
  if (!defaultBranch) {
    return retainHold(store, hold, nowMs, logger, "default branch unreadable");
  }
  if (mode === "legacy") {
    return releaseOne(opts, hold, eligibility.pr, nowMs, "legacy ordinary eligible admission", defaultBranch);
  }

  const head = isRecord(eligibility.pr.head) ? eligibility.pr.head : undefined;
  const decision = await decideFollowUpCiHold({
    api: opts.api,
    owner: hold.owner,
    repo: hold.repo,
    prNumber: hold.prNumber,
    issueNumber: hold.issueNumber,
    pr: eligibility.pr as never,
    jobHeadSha: hold.headSha,
    jobHeadBranch: head && typeof head.ref === "string" ? head.ref : undefined,
    defaultBranch,
    botUsername: opts.botUsername,
    forgeKind: opts.forgeKind ?? "github",
    harnessMode: "pi",
    home: opts.home,
    skipLatches: (store as { skipLatches?: unknown }).skipLatches,
    log: () => undefined,
    nowMs,
    skipPendingCiRetry: true,
    detailed: true,
    rethrowRateLimit: true,
  });
  if (decision.hold) {
    return retainHold(store, hold, nowMs, logger, "pending CI without immediate work");
  }
  if (
    decision.outcome === "unknown" ||
    (!decision.outcome && /uncertain|incomplete|unavailable/i.test(decision.reason))
  ) {
    return retainHold(store, hold, nowMs, logger, decision.reason);
  }
  if (decision.outcome === "ineligible") {
    return retireHold(opts, hold, nowMs, decision.reason);
  }
  return releaseOne(opts, hold, eligibility.pr, nowMs, decision.reason, defaultBranch);
}

async function runRecovery(
  opts: FollowUpCiHoldRecoveryOpts,
  nowMs: number,
  state: RouterRecoveryState
): Promise<FollowUpCiHoldRecoverySummary> {
  const logger = opts.logger;
  let holds: FollowUpCiHoldRow[];
  try {
    holds = await listFollowUpCiHolds(opts.holdStore, {
      dueBeforeMs: nowMs,
      limit: opts.limit ?? 20,
      excludeJobKeys: activeBackoffKeys(opts.holdStore, nowMs),
    });
  } catch (err) {
    logger(`followup-ci-hold recovery list failed: ${errorMessage(err)}`);
    return emptySummary();
  }
  if (holds.length === 0) return emptySummary();
  state.lastStartedMs = nowMs;
  holds = holds.filter((hold) => holdBackoff(opts.holdStore, hold.jobKey) <= nowMs);
  if (holds.length === 0) return emptySummary();
  const workerHarness = await workerHarnessForWake({
    workerHarnessMode: opts.workerHarnessMode,
    resolveWorkerHarness: opts.resolveWorkerHarness,
    fallbackMode: opts.harnessMode,
  });
  const summary = emptySummary();
  const branchCache: DefaultBranchCache = new Map();
  for (const hold of holds) {
    summary.checked++;
    let outcome: RecoveryOutcome;
    try {
      outcome = await processDueHold(opts, hold, workerHarness, nowMs, branchCache);
    } catch (err) {
      const retryAt = followUpRateLimitRetryAtMs(err, nowMs);
      if (retryAt !== undefined) {
        logger(
          `followup-ci-hold recovery stopped for ${hold.jobKey}: ${errorMessage(err)} retryAt=${new Date(retryAt).toISOString()}`
        );
        const written = await writeHoldDueMs(opts.holdStore, hold, retryAt, logger);
        if (written === "done") summary.rearmed++;
        state.blockedUntilMs = Math.max(state.blockedUntilMs, retryAt);
        break;
      }
      logger(`followup-ci-hold recovery error for ${hold.jobKey}: ${errorMessage(err)}`);
      const retained = await retainHold(opts.holdStore, hold, nowMs, logger, "unexpected recovery error");
      outcome = retained;
    }
    if (outcome === "released") summary.released++;
    else if (outcome === "rearmed") summary.rearmed++;
    else if (outcome === "dropped") summary.dropped++;
  }
  return summary;
}

export async function recoverFollowUpCiHolds(opts: FollowUpCiHoldRecoveryOpts): Promise<FollowUpCiHoldRecoverySummary> {
  const nowMs = opts.nowMs ?? Date.now();
  const key = opts.holdStore as object;
  const stateKey = routerKey(key);
  let state = routerStates.get(stateKey);
  if (state?.inFlight) return state.inFlight;
  if (!state || nowMs < state.lastStartedMs) {
    // A backwards clock starts a new pacing window; outstanding hold backoff,
    // deferral and retirement state still apply to the same durable holds.
    state = { lastStartedMs: Number.NEGATIVE_INFINITY, blockedUntilMs: state?.blockedUntilMs ?? 0 };
    routerStates.set(stateKey, state);
  }
  if (nowMs < state.blockedUntilMs) return emptySummary();
  if (
    state.lastStartedMs > Number.NEGATIVE_INFINITY &&
    nowMs - state.lastStartedMs < FOLLOWUP_CI_HOLD_MIN_CHECK_INTERVAL_MS
  ) {
    return emptySummary();
  }
  let run: Promise<FollowUpCiHoldRecoverySummary>;
  run = runRecovery(opts, nowMs, state).finally(() => {
    if (state.inFlight === run) state.inFlight = undefined;
  });
  state.inFlight = run;
  return run;
}
