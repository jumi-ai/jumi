/**
 * One automatic retry for an aborted GitHub Pi ordinary follow-up on the same red head (jumi#1313).
 *
 * Scope: managed same-repository GitHub PRs, ordinary Pi follow-ups
 * (`harnessMode === "pi"`, `kind === "follow-up"`), including already-failed
 * rows whose `error` still carries `The operation was aborted.`. One extra
 * worker attempt per repo/PR/head while CI still needs a fix. Explicit
 * cancellation, forks, reviews, conflict jobs and other terminal errors keep
 * their existing paths.
 *
 * Why a new file: the router recovery tick (`reclaimExpiredJobs` in
 * `server.ts`) owns the scan, and the worker executor stays untouched. All
 * ledger state flows through the job ledger (`ReviewJobStore`,
 * `skipLatches`, `sits`); no `skipLatchesFor` memory fallback, so two worker
 * processes sharing one ledger see the same allowance (#1212, #1217).
 *
 * Lifecycle (ledger only, no new table):
 * - Candidates are failed Pi follow-up rows with the saved abort text. The
 *   tick re-reads each candidate, so a durable cancellation, a generation
 *   reset or a superseding ordinary follow-up retires the recovery. Later
 *   clean conflict rows never supersede it (kinds are checked explicitly).
 * - Gates use live GitHub reads only: PR detail, issue detail, ordinary
 *   admission, the same head, and settled unhandled non-Jumi CI via
 *   SHA-scoped statuses/check-runs/Action jobs plus the existing
 *   handled-check policy (`inspectCi`). Lookup failures, pending CI, empty
 *   overall CI evidence and missing fields after ordinary fallbacks defer
 *   (zero starts, rechecked on a later tick).
 * - When eligible the tick enqueues one queued ordinary follow-up whose
 *   delivery links the source row (`pi-abort-retry:<sourceId>`). `enqueueIssue`
 *   already coalesces a racing equivalent wake in one locked step, so two
 *   ticks race to one recovery job. A possible start consumes the allowance:
 *   the sibling scan refuses a second recovery for the same head.
 * - A second abort for the same head records exhaustion (failed rows stay in
 *   the ledger and a `terminal-result` sit keeps the reason visible on the
 *   board). No third automatic attempt. Only a demonstrably ownerless
 *   `repo-mutex` sit for this PR is suppressed; newer live sits are preserved.
 *
 * Fail-closed: a lookup error never reads as green, a skip never reads as
 * success, and an uncertain write is retried on the next tick after a
 * reread. Gitea and legacy harnesses keep today's behavior (no recovery).
 */

import { isIssuePickedUp } from "./assignee.ts";
import { isJumiReviewContext } from "./ci.ts";
import { extractWorkingIssueNumber, isInScopeJumiPR } from "./gitea_issues.ts";
import { normalizeHarnessMode } from "./harness_mode.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { type RoleHarnessResolver, resolveRoleHarnessSelection } from "./role_harness.ts";
import type { RouterSitStore } from "./router_sits.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";

/** Saved provider abort from the Pi hop (`pi_profiles.ts` classifies it as `cancelled`). */
const PI_FOLLOWUP_ABORT_RE = /The operation was aborted/i;
/** Delivery prefix linking one recovery job to its failed source row. */
const PI_FOLLOWUP_ABORT_RETRY_DELIVERY_PREFIX = "pi-abort-retry:";
/** Board sit kept when the single retry aborts again (fixed sit set; ledger holds the reason). */
const PI_FOLLOWUP_ABORT_EXHAUSTED_SIT = "terminal-result" as const;
/** Mutex sit suppressed only when demonstrably ownerless. */
const PI_FOLLOWUP_ABORT_MUTEX_SIT = "repo-mutex" as const;
/** Max candidates scanned per tick; the ledger scan stays bounded. */
const PI_FOLLOWUP_ABORT_CANDIDATE_LIMIT = 50;

export function isAbortFailureText(text: string | null | undefined): boolean {
  if (typeof text !== "string" || !text) return false;
  return PI_FOLLOWUP_ABORT_RE.test(text);
}

export function isAbortRetryDelivery(delivery: string | null | undefined): boolean {
  if (typeof delivery !== "string" || !delivery) return false;
  return delivery.startsWith(PI_FOLLOWUP_ABORT_RETRY_DELIVERY_PREFIX);
}

export function abortRetryDeliveryFor(sourceId: number): string {
  return `${PI_FOLLOWUP_ABORT_RETRY_DELIVERY_PREFIX}${sourceId}`;
}

export interface AbortRetryCandidateFilter {
  forgeKind?: string | null;
  harnessMode?: string | null;
}

/** Pure ledger gate: failed Pi follow-up with the saved abort, not cancelled. */
export function isAbortRetryCandidateRow(
  row: Pick<ReviewJobRecord, "kind" | "state" | "harnessMode" | "error" | "resultMarkdown" | "cancelRequested">,
  filter?: AbortRetryCandidateFilter
): boolean {
  if ((filter?.forgeKind ?? "github").trim().toLowerCase() !== "github") return false;
  if ((filter?.harnessMode ?? "").trim().toLowerCase() !== "pi") return false;
  // Ordinary Pi follow-ups only: pre-rollout legacy rows (`harness_mode`
  // NULL reads as legacy) and non-pi harness rows keep today's behavior.
  if (normalizeHarnessMode(row.harnessMode) !== "pi") return false;
  if (row.kind !== "follow-up") return false;
  if (row.state !== "failed") return false;
  if (row.cancelRequested === true) return false;
  if (row.resultMarkdown) return false;
  if (!isAbortFailureText(row.error)) return false;
  return true;
}

function sameSha(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function isNotFoundError(err: unknown): boolean {
  const text = errorMessage(err).toLowerCase();
  return text.includes("404") || text.includes("not found");
}

export type AbortRetryGate =
  | { action: "proceed" }
  | { action: "settle"; reason: string }
  | { action: "defer"; reason: string }
  | { action: "exhausted"; reason: string };

export interface AbortRetryGateDeps {
  store: Pick<
    ReviewJobStore,
    "get" | "listRowsForNumber" | "listInflight" | "skipLatches" | "sits" | "isCancelRequested" | "readIssueSkipLatch"
  >;
  api: {
    getPR(owner: string, repo: string, prNumber: number): Promise<unknown>;
    getIssue(owner: string, repo: string, issueNumber: number): Promise<unknown>;
    listCommitStatuses(owner: string, repo: string, sha: string): Promise<unknown[]>;
    listCheckRuns(owner: string, repo: string, sha: string): Promise<unknown[]>;
    listActionJobs(owner: string, repo: string, opts?: { headSha?: string; status?: string }): Promise<unknown[]>;
    getRepo?(owner: string, repo: string): Promise<{ default_branch?: string }>;
    getRepoFile?(owner: string, repo: string, path: string, ref: string): Promise<{ found: boolean; content?: string }>;
    getCollaboratorPermission?(owner: string, repo: string, username: string): Promise<unknown>;
    listPullReviews?(owner: string, repo: string, prNumber: number): Promise<unknown[]>;
  };
  row: ReviewJobRecord;
  policy: {
    botUsername: string;
    trustedSenderLogins?: readonly string[];
    followupIgnoreLogins?: readonly string[];
    home: string;
  };
  nowMs: number;
  logger?: (message: string) => void;
}

interface LivePr {
  state?: unknown;
  merged?: unknown;
  merged_at?: unknown;
  draft?: unknown;
  title?: unknown;
  body?: unknown;
  user?: { login?: unknown };
  head?: { sha?: unknown; ref?: unknown; repo?: { full_name?: unknown } | null };
  base?: { ref?: unknown };
  mergeable?: unknown;
}

function prString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** One matcher for every same-issue-or-PR gate in this file. */
function isSameIssueOrPr(
  entry: { issueNumber: number | null; prNumber: number },
  issueNumber: number,
  prNumber: number
): boolean {
  return entry.issueNumber === issueNumber || entry.prNumber === prNumber;
}

/**
 * Gate one failed abort row before spending a worker slot. Only live GitHub
 * reads decide: closure/merge/head-change, lost eligibility, green or fully
 * handled CI settle without a start; pending CI, competing live work, missing
 * values after fallbacks, empty CI evidence and any partial/returned/thrown
 * lookup failure defer with zero starts.
 */
export async function checkPiFollowupAbortGates(deps: AbortRetryGateDeps): Promise<AbortRetryGate> {
  const { store, api, row, policy, nowMs } = deps;
  const log = deps.logger ?? (() => undefined);
  void nowMs;
  const defer = (reason: string): AbortRetryGate => ({ action: "defer", reason });
  const settle = (reason: string): AbortRetryGate => ({ action: "settle", reason });

  let fresh: ReviewJobRecord | undefined;
  try {
    fresh = await store.get(row.id);
  } catch (err) {
    log(`pi-abort-retry re-read failed row ${row.id}: ${errorMessage(err)}`);
    return defer("pi-abort-retry re-read failed");
  }
  if (!fresh) return settle(`source row ${row.id} missing`);
  if (fresh.state !== "failed") return settle(`source row ${row.id} is ${fresh.state}`);
  if (fresh.cancelRequested) return settle(`source row ${row.id} cancelled`);
  if (!isAbortFailureText(fresh.error)) return settle(`source row ${row.id} no longer aborts`);
  try {
    if (await store.isCancelRequested(fresh.id)) return settle(`source row ${fresh.id} cancel requested`);
  } catch {
    return defer("pi-abort-retry cancel read failed");
  }
  const owner = fresh.owner;
  const repo = fresh.repo;
  const prNumber = fresh.prNumber;
  const headSha = (fresh.headSha ?? "").trim();
  const issueNumber = typeof fresh.issueNumber === "number" ? fresh.issueNumber : 0;
  if (!owner || !repo || !prNumber || !headSha || !issueNumber) {
    return defer("pi-abort-retry missing required values");
  }
  // Generation reset retires the recovery: the latch moved past the failed
  // row's generation (a durable cancel/reset supersedes the abort). Only a
  // forward move retires; a missing latch or an older generation keeps the
  // recovery (test rows may carry a fixture generation ahead of the latch).
  try {
    const payloadGen = (fresh.payload as { generation?: unknown } | null)?.generation;
    if (typeof payloadGen === "number" && Number.isFinite(payloadGen)) {
      const latch = await store.readIssueSkipLatch(owner, repo, issueNumber);
      const currentGen = (latch as { generation?: unknown } | undefined)?.generation;
      if (typeof currentGen === "number" && Number.isFinite(currentGen) && currentGen > payloadGen) {
        return settle(`generation reset for ${owner}/${repo}#${issueNumber}`);
      }
    }
  } catch {
    return defer("pi-abort-retry generation read failed");
  }
  // Sibling scan: a durable cancellation, a superseding ordinary follow-up,
  // or an already-queued recovery retires this tick; a second abort for the
  // same head means exhaustion. Later clean conflict rows never supersede.
  let siblings: ReviewJobRecord[] = [];
  try {
    siblings = await store.listRowsForNumber(owner, repo, prNumber, 50);
  } catch (err) {
    log(`pi-abort-retry sibling read failed row ${fresh.id}: ${errorMessage(err)}`);
    return defer("pi-abort-retry sibling lookup failed");
  }
  const abortFailures = siblings.filter(
    (sib) =>
      sib.kind === "follow-up" &&
      sib.state === "failed" &&
      isAbortFailureText(sib.error) &&
      sameSha(sib.headSha ?? "", headSha)
  );
  if (abortFailures.length >= 2) {
    return { action: "exhausted", reason: `aborted twice on ${headSha.slice(0, 8)}` };
  }
  if (isAbortRetryDelivery(fresh.delivery)) {
    // The recovery itself aborted: the source plus this row are the two
    // failures above, but a lone recovery row (source pruned) still exhausts.
    const others = abortFailures.filter((sib) => sib.id !== fresh.id);
    if (others.length >= 1) return { action: "exhausted", reason: `aborted twice on ${headSha.slice(0, 8)}` };
    return { action: "exhausted", reason: `recovery aborted on ${headSha.slice(0, 8)}` };
  }
  for (const sib of siblings) {
    if (sib.id === fresh.id) continue;
    if (!sameSha(sib.headSha ?? "", headSha)) continue;
    if (sib.cancelRequested) return settle(`sibling row ${sib.id} cancelled`);
    if (sib.kind === "conflict") continue;
    if (sib.kind !== "follow-up") continue;
    if (isAbortRetryDelivery(sib.delivery)) {
      if (sib.state === "queued" || sib.state === "leased") {
        return settle(`recovery row ${sib.id} already ${sib.state}`);
      }
      if (sib.state === "succeeded" || sib.state === "skipped" || sib.state === "failed") {
        return settle(`recovery row ${sib.id} already ${sib.state}`);
      }
      continue;
    }
    // An ordinary follow-up for the same head supersedes the abort recovery
    // in any non-failed state, or a failed state without the abort text
    // (a different terminal error owns the head now).
    if (sib.state === "queued" || sib.state === "leased" || sib.state === "succeeded" || sib.state === "skipped") {
      return settle(`superseded by ordinary follow-up row ${sib.id}`);
    }
    if (sib.state === "failed" && !isAbortFailureText(sib.error)) {
      return settle(`superseded by follow-up row ${sib.id}`);
    }
  }
  // Competing live work for the same issue defers: zero starts while another
  // worker row is queued or leased.
  try {
    const inflight = await store.listInflight(200);
    const competing = inflight.some(
      (entry) =>
        entry.id !== fresh.id &&
        entry.owner === owner &&
        entry.repo === repo &&
        isSameIssueOrPr(entry, issueNumber, prNumber) &&
        (entry.kind === "follow-up" || entry.kind === "implement" || entry.kind === "conflict") &&
        (entry.state === "queued" || entry.state === "leased")
    );
    if (competing) return defer("pi-abort-retry competing live work");
  } catch (err) {
    log(`pi-abort-retry inflight read failed row ${fresh.id}: ${errorMessage(err)}`);
    return defer("pi-abort-retry inflight lookup failed");
  }
  // Live PR detail (GitHub): state/merged/draft/title/user/head/body.
  let pr: LivePr;
  try {
    pr = (await api.getPR(owner, repo, prNumber)) as LivePr;
  } catch (err) {
    if (isNotFoundError(err)) return defer("pi-abort-retry PR lookup ambiguous");
    log(`pi-abort-retry PR read failed row ${fresh.id}: ${errorMessage(err)}`);
    return defer("pi-abort-retry PR lookup failed");
  }
  if (!pr || typeof pr !== "object") return defer("pi-abort-retry PR detail missing");
  const state = typeof pr.state === "string" ? pr.state.toLowerCase() : "";
  if (!state) return defer("pi-abort-retry PR state missing");
  const mergedAt = (pr as { merged_at?: unknown }).merged_at;
  const mergedAtPresent =
    (typeof mergedAt === "string" && mergedAt.trim() !== "") ||
    (typeof mergedAt === "number" && Number.isFinite(mergedAt));
  if (pr.merged === true || mergedAtPresent) return settle("PR is merged");
  if (state !== "open") return settle(`PR is ${state}`);
  if (typeof pr.merged !== "boolean") return defer("pi-abort-retry PR merged missing");
  if (pr.draft === true) return settle("PR is draft");
  const liveHead = prString(pr.head?.sha);
  if (!liveHead) return defer("pi-abort-retry head missing");
  if (!sameSha(liveHead, headSha)) return settle(`PR head changed from ${headSha}`);
  const headRepo = (pr.head?.repo as { full_name?: unknown } | null | undefined)?.full_name;
  if (typeof headRepo === "string" && headRepo.trim() !== "") {
    if (headRepo.trim().toLowerCase() !== `${owner.toLowerCase()}/${repo.toLowerCase()}`) {
      return settle("fork pull request");
    }
  } else {
    return defer("pi-abort-retry head repo missing");
  }
  const title = prString(pr.title);
  if (!title.trim()) return defer("pi-abort-retry PR title missing");
  const login = pr.user?.login;
  if (typeof login !== "string" || !login.trim()) return defer("pi-abort-retry PR author missing");
  // Working-issue fallback: the PR body names the closer, else the row's issue.
  let workingIssue = issueNumber;
  try {
    const { extractWorkingIssueNumber: extract } = await import("./gitea_issues.ts");
    const parsed = extract(pr as never);
    if (typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0) workingIssue = parsed;
  } catch {
    // Fallback below keeps the row's issue; a thrown parse never settles.
  }
  if (!Number.isFinite(workingIssue) || workingIssue <= 0) return defer("pi-abort-retry working issue missing");
  // Issue detail: open and picked up (labels).
  let issue: { state?: unknown; labels?: unknown; assignees?: unknown; assignee?: unknown } | undefined;
  try {
    issue = (await api.getIssue(owner, repo, workingIssue)) as typeof issue;
  } catch (err) {
    if (isNotFoundError(err)) return defer("pi-abort-retry issue lookup ambiguous");
    log(`pi-abort-retry issue read failed row ${fresh.id}: ${errorMessage(err)}`);
    return defer("pi-abort-retry issue lookup failed");
  }
  if (!issue || typeof issue !== "object") return defer("pi-abort-retry issue detail missing");
  const issueState = typeof issue.state === "string" ? issue.state.toLowerCase() : "";
  if (!issueState) return defer("pi-abort-retry issue state missing");
  if (issueState !== "open") return settle("issue is closed");
  const hasPickupEvidence =
    Object.hasOwn(issue, "labels") || Object.hasOwn(issue, "assignee") || Object.hasOwn(issue, "assignees");
  if (!hasPickupEvidence) return defer("pi-abort-retry issue pickup missing");
  try {
    const picked = isIssuePickedUp(issue as never, { botUsername: policy.botUsername } as never);
    if (!picked) return settle("not labeled jumi");
  } catch (err) {
    log(`pi-abort-retry pickup read failed row ${fresh.id}: ${errorMessage(err)}`);
    return defer("pi-abort-retry pickup lookup failed");
  }
  // Ordinary admission: the author can push and the PR is in scope. Lookup
  // failures defer; denials settle without a start.
  try {
    const { pullAuthorCanPush } = await import("./permissions.ts");
    const canPush = await pullAuthorCanPush(api as never, owner, repo, pr as never);
    if (!canPush) return settle("pull author cannot push");
  } catch (err) {
    log(`pi-abort-retry permission read failed row ${fresh.id}: ${errorMessage(err)}`);
    return defer("pi-abort-retry permission lookup failed");
  }
  try {
    if (!isInScopeJumiPR(pr as never, owner, repo, policy.botUsername))
      return settle("not an in-scope jumi pull request");
  } catch (err) {
    log(`pi-abort-retry scope read failed row ${fresh.id}: ${errorMessage(err)}`);
    return defer("pi-abort-retry scope lookup failed");
  }
  void extractWorkingIssueNumber;
  // Settled unhandled non-Jumi CI on the exact live head. Pending, empty,
  // fully handled/green, or any partial/returned/thrown lookup failure
  // authorizes zero starts.
  try {
    const { resolveCiGate, inspectCi } = await import("./ci.ts");
    const gate = await resolveCiGate(api as never, { owner, repo, prNumber, issueNumber: workingIssue });
    const inspection = await inspectCi({
      api: api as never,
      owner,
      repo,
      sha: liveHead,
      home: policy.home,
      issueNumber: workingIssue,
      // Ledger-backed handled-check policy: never the process-memory fallback.
      skipLatches: store.skipLatches,
      ...(gate.requiredContexts ? { requiredContexts: gate.requiredContexts } : {}),
      ...(gate.wait ? { wait: gate.wait } : {}),
    });
    if (inspection.lookupFailed) return defer("pi-abort-retry CI lookup failed");
    if (inspection.empty) return defer("pi-abort-retry CI empty");
    if (inspection.pending) return defer("CI still pending");
    // A thrown forge list is distinct from an empty list: `inspectCi`
    // already marks it `lookupFailed` above, so reaching here with zero
    // checks and no failure is genuinely green, not unreadable.
    const nonJumi = (inspection.checks ?? []).filter((check) => !isJumiReviewContext(check.name));
    if (nonJumi.length === 0 && inspection.unhandled.length === 0) return settle("CI green");
    if (inspection.unhandled.length === 0) return settle("CI handled");
    return { action: "proceed" };
  } catch (err) {
    if (isNotFoundError(err)) return defer("pi-abort-retry CI lookup ambiguous");
    log(`pi-abort-retry CI read failed row ${fresh.id}: ${errorMessage(err)}`);
    return defer("pi-abort-retry CI lookup failed");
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
  // Only a demonstrably ownerless mutex is suppressed: any queued/leased
  // worker row for this issue/PR keeps the sit. Newer live sits (any other
  // reason) are never touched here.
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
}

export interface AbortRetryTickResult {
  scanned: number;
  queued: number;
  settled: number;
  deferred: number;
  exhausted: number;
}

/**
 * Router recovery tick: find candidates from the job ledger (including
 * existing failed Pi rows), gate each against live GitHub + CI, and enqueue
 * at most one ordinary follow-up per repo/PR/head. Racing ticks coalesce
 * through `enqueueIssue`'s same-delivery dedupe. Failed or uncertain writes
 * are retried on the next tick after a reread.
 */
export async function recoverPiFollowupAbortsOnTick(deps: AbortRetryTickDeps): Promise<AbortRetryTickResult> {
  const log = deps.logger ?? (() => undefined);
  const nowMs = deps.nowMs ?? Date.now();
  const limit = deps.limit ?? PI_FOLLOWUP_ABORT_CANDIDATE_LIMIT;
  let candidates: ReviewJobRecord[] = [];
  if (deps.candidates !== undefined) {
    candidates = deps.candidates.slice(0, limit);
  } else if (typeof deps.store.listFollowupAbortCandidates === "function") {
    try {
      candidates = await deps.store.listFollowupAbortCandidates(limit);
    } catch (err) {
      log(`pi-abort-retry candidate scan failed: ${errorMessage(err)}`);
      return { scanned: 0, queued: 0, settled: 0, deferred: 0, exhausted: 0 };
    }
  } else {
    log("pi-abort-retry candidate scan unavailable: store has no ledger scan");
    return { scanned: 0, queued: 0, settled: 0, deferred: 0, exhausted: 0 };
  }
  const result: AbortRetryTickResult = { scanned: candidates.length, queued: 0, settled: 0, deferred: 0, exhausted: 0 };
  const workerHarness = await resolveRoleHarnessSelection({
    role: "worker",
    ...(deps.workerHarnessMode !== undefined ? { override: deps.workerHarnessMode } : {}),
    ...(deps.resolveWorkerHarness ? { resolver: deps.resolveWorkerHarness } : {}),
    fallbackMode: deps.policy.harnessMode,
  });
  for (const candidate of candidates) {
    if (!isAbortRetryCandidateRow(candidate, { forgeKind: deps.policy.forgeKind, harnessMode: workerHarness })) {
      // The ledger scan already filters, but a test-supplied candidate list
      // may carry unknown or ineligible rows: zero starts for those.
      result.deferred += 1;
      continue;
    }
    let gate: AbortRetryGate;
    try {
      gate = await checkPiFollowupAbortGates({
        store: deps.store,
        api: deps.api,
        row: candidate,
        policy: deps.policy,
        nowMs,
        logger: log,
      });
    } catch (err) {
      log(`pi-abort-retry gate failed row ${candidate.id}: ${errorMessage(err)}`);
      result.deferred += 1;
      continue;
    }
    if (gate.action === "settle") {
      log(`pi-abort-retry retires row ${candidate.id}: ${gate.reason}`);
      result.settled += 1;
      continue;
    }
    if (gate.action === "defer") {
      log(`pi-abort-retry defers row ${candidate.id}: ${gate.reason}`);
      result.deferred += 1;
      continue;
    }
    if (gate.action === "exhausted") {
      log(`pi-abort-retry exhausted ${candidate.owner}/${candidate.repo}#${candidate.prNumber}: ${gate.reason}`);
      try {
        const issueNumber =
          typeof candidate.issueNumber === "number" && Number.isFinite(candidate.issueNumber)
            ? candidate.issueNumber
            : candidate.prNumber;
        const existing = await deps.store.sits.get(candidate.owner, candidate.repo, issueNumber).catch(() => undefined);
        if (!existing) {
          await deps.store.sits.remember(candidate.owner, candidate.repo, issueNumber, PI_FOLLOWUP_ABORT_EXHAUSTED_SIT);
        } else if (existing.reason === PI_FOLLOWUP_ABORT_MUTEX_SIT) {
          // A surviving mutex would hide exhaustion behind the old sit, so
          // overwrite a demonstrably ownerless mutex with the terminal
          // result. An owned mutex (a live holder for this issue/PR) or an
          // unreadable ledger keeps the mutex; non-mutex sits are preserved.
          let live = false;
          try {
            const inflight = await deps.store.listInflight(200);
            live = inflight.some(
              (entry) =>
                entry.owner === candidate.owner &&
                entry.repo === candidate.repo &&
                isSameIssueOrPr(entry, issueNumber, candidate.prNumber) &&
                (entry.state === "queued" || entry.state === "leased")
            );
          } catch (err) {
            log(`pi-abort-retry exhaustion mutex read failed row ${candidate.id}: ${errorMessage(err)}`);
            live = true;
          }
          if (!live) {
            await deps.store.sits.remember(
              candidate.owner,
              candidate.repo,
              issueNumber,
              PI_FOLLOWUP_ABORT_EXHAUSTED_SIT
            );
          }
        }
      } catch (err) {
        log(`pi-abort-retry exhaustion sit failed row ${candidate.id}: ${errorMessage(err)}`);
      }
      result.exhausted += 1;
      continue;
    }
    // Eligible: consume the allowance and link one queued ordinary follow-up
    // to the failed row in the same durable step. The delivery carries the
    // source id; a racing equivalent wake dedupes to one recovery job. The
    // worker's own cancel/head checks revalidate before model work.
    let fresh: ReviewJobRecord | undefined;
    try {
      fresh = await deps.store.get(candidate.id);
    } catch (err) {
      log(`pi-abort-retry enqueue reread failed row ${candidate.id}: ${errorMessage(err)}`);
      result.deferred += 1;
      continue;
    }
    if (!fresh || fresh.state !== "failed" || !isAbortFailureText(fresh.error)) {
      log(`pi-abort-retry reread retired row ${candidate.id}`);
      result.settled += 1;
      continue;
    }
    const issueNumber =
      typeof fresh.issueNumber === "number" && Number.isFinite(fresh.issueNumber) ? fresh.issueNumber : fresh.prNumber;
    const delivery = abortRetryDeliveryFor(fresh.id);
    const receivedAt = new Date(nowMs).toISOString();
    const job: IssueJob = {
      delivery,
      owner: fresh.owner,
      repo: fresh.repo,
      issueNumber,
      action: "completed",
      title: `pi-abort-retry ${fresh.owner}/${fresh.repo}#${fresh.prNumber}`,
      body: "",
      htmlUrl: "",
      issueUpdatedAt: receivedAt,
      defaultBranch: "",
      cloneUrl: "",
      receivedAt,
      mode: "follow-up",
      ...(fresh.prNumber ? { prNumber: fresh.prNumber } : {}),
      ...(fresh.headSha ? { headSha: fresh.headSha } : {}),
      trigger: { event: "pi-abort-retry", sender: deps.policy.botUsername, body: `source-row:${fresh.id}` },
    };
    try {
      await suppressOwnerlessMutex(
        deps.store.sits,
        deps.store,
        fresh.owner,
        fresh.repo,
        issueNumber,
        fresh.prNumber,
        log
      );
    } catch {
      // Best-effort; the enqueue below still decides.
    }
    try {
      const enqueued = await deps.store.enqueueIssue(job);
      if (enqueued.queued) {
        log(`pi-abort-retry queued ${enqueued.key} delivery=${delivery} source-row=${fresh.id}`);
        result.queued += 1;
      } else {
        // A racing equivalent wake already holds the head: one recovery job.
        log(`pi-abort-retry coalesced ${enqueued.key} delivery=${delivery} source-row=${fresh.id}`);
        result.settled += 1;
      }
    } catch (err) {
      // Failed or uncertain write: reread and retry only the outstanding
      // transition on the next tick. A possible start consumes the attempt,
      // so a partial enqueue that actually queued still counts via the
      // sibling scan above.
      log(`pi-abort-retry enqueue failed row ${fresh.id}: ${errorMessage(err)}`);
      result.deferred += 1;
    }
  }
  return result;
}
