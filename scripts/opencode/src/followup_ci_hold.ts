/**
 * Durable hold for ordinary GitHub Pi follow-ups while sibling CI is pending.
 *
 * An Actions completion can otherwise start a Pi worker Job that clones the
 * PR and exits `CI still pending` without calling a model. Collapsing
 * equivalent completions on one head to a single durable wake keeps worker
 * slots free until the head settles (including green, which still releases
 * one ordinary evaluation).
 */
import { CI_PENDING_REASON } from "./ci.ts";
import { resolveRepoModeFull } from "./followup_ci_hold_eligibility.ts";
import { FOLLOWUP_CI_HOLD_MAX_DELAY_MS, initialFollowUpHoldDueMs } from "./followup_ci_hold_schedule.ts";
import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import type { SqlClient } from "./sql_client.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import { isSameRepoHead } from "./webhook.ts";

export const FOLLOWUP_CI_HOLD_FALLBACK_MS = FOLLOWUP_CI_HOLD_MAX_DELAY_MS;
const FOLLOWUP_CI_HOLD_PREFIX = "followup-ci-wait-pending:";

function encodeFollowUpCiHold(firstSeenMs: number): string {
  return `${FOLLOWUP_CI_HOLD_PREFIX}${firstSeenMs}`;
}

/** Hold key collapses sibling `workflow_job` completions (and `workflow_run`) on one head. */
export function followUpHoldKey(owner: string, repo: string, prNumber: number, headSha: string): string {
  return `follow-up:${owner}/${repo}#${prNumber}:${headSha}`;
}

function headsEqual(a: string, b: string): boolean {
  const left = (a ?? "").trim().toLowerCase();
  const right = (b ?? "").trim().toLowerCase();
  return Boolean(left && right && left === right);
}

interface FollowUpHoldRequest {
  owner: string;
  repo: string;
  prNumber: number;
  issueNumber: number;
  liveHeadSha: string;
  liveHeadRef: string;
  liveHeadRepoFullName?: string | null;
  jobHeadSha?: string | null;
  jobHeadBranch?: string | null;
  forgeKind?: string | undefined;
  harnessMode?: string | undefined;
  botUsername: string;
}

type FollowUpHoldEligibility = { eligible: true } | { eligible: false; reason: string };

/**
 * Gate-keeper before any forge CI/feedback read: exact live head, same-repo,
 * known GitHub Pi worker-Job harness. Branch-only matches, forks, unknown
 * head repos, non-GitHub forges and non-Pi worker selections all admit as
 * today. `harnessMode` is the selected worker Job harness (worker template),
 * never the router's own mode: only `pi` holds, `legacy`/unknown (including
 * a failed lookup) admits for this wake and is re-evaluated on the next one.
 */
function holdEligibilityForHead(req: FollowUpHoldRequest): FollowUpHoldEligibility {
  if ((req.forgeKind ?? "github") !== "github") {
    return { eligible: false, reason: "non-github forge keeps today's behavior" };
  }
  const liveRepo = (req.liveHeadRepoFullName ?? "").trim();
  if (!liveRepo) return { eligible: false, reason: "unknown head repository keeps today's behavior" };
  if (liveRepo.toLowerCase() !== `${req.owner}/${req.repo}`.toLowerCase()) {
    return { eligible: false, reason: "fork pull request keeps today's behavior" };
  }
  if (!isSameRepoHead(liveRepo, req.owner, req.repo)) {
    return { eligible: false, reason: "fork pull request keeps today's behavior" };
  }
  const mode = (req.harnessMode ?? "").trim().toLowerCase();
  if (mode !== "pi") {
    if (mode === "legacy") return { eligible: false, reason: "non-pi worker keeps today's behavior" };
    return { eligible: false, reason: "uncertain worker mode keeps today's behavior" };
  }
  const liveSha = (req.liveHeadSha ?? "").trim();
  const jobSha = (req.jobHeadSha ?? "").trim();
  if (!liveSha || !jobSha) return { eligible: false, reason: "incomplete evidence keeps today's behavior" };
  if (!headsEqual(jobSha, liveSha)) {
    const jobBranch = (req.jobHeadBranch ?? "").trim();
    const liveRef = (req.liveHeadRef ?? "").trim();
    if (jobBranch && liveRef && jobBranch === liveRef) {
      return { eligible: false, reason: "branch-only match keeps today's behavior" };
    }
    return { eligible: false, reason: "stale head keeps today's behavior" };
  }
  return { eligible: true };
}

export interface FollowUpCiHoldRow {
  jobKey: string;
  owner: string;
  repo: string;
  prNumber: number;
  issueNumber: number;
  headSha: string;
  delivery: string;
  generation: number;
  firstSeenMs: number;
  waitUntilMs: number;
}

const FOLLOWUP_CI_HOLDS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS followup_ci_holds (
  job_key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  issue_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  delivery TEXT NOT NULL DEFAULT '',
  generation INTEGER NOT NULL DEFAULT 0,
  first_seen_ms BIGINT NOT NULL,
  wait_until_ms BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS followup_ci_holds_pr
  ON followup_ci_holds (owner, repo, pr_number);
`;

const memoryHolds = new WeakMap<object, Map<string, FollowUpCiHoldRow>>();

function memoryMapFor(store: object): Map<string, FollowUpCiHoldRow> {
  let map = memoryHolds.get(store);
  if (!map) {
    map = new Map();
    memoryHolds.set(store, map);
  }
  return map;
}

function holdSqlFor(store: unknown): SqlClient | undefined {
  const sql = (store as { sql?: SqlClient }).sql;
  return sql && typeof sql.unsafe === "function" ? sql : undefined;
}

async function ensureHoldTable(sql: SqlClient): Promise<void> {
  await sql.unsafe(FOLLOWUP_CI_HOLDS_SCHEMA_SQL);
}

type HoldStore = object;

export async function findFollowUpCiHold(store: HoldStore, holdKey: string): Promise<FollowUpCiHoldRow | undefined> {
  const sql = holdSqlFor(store);
  // No `sql` client means the in-process test store; production SQL errors
  // propagate so the router fails open instead of claiming a durable wait
  // from memory (a restart would lose the collapsed wake with no retry).
  if (!sql) return memoryMapFor(store as object).get(holdKey);
  await ensureHoldTable(sql);
  const rows = (await sql.unsafe(
    `SELECT job_key, owner, repo, pr_number, issue_number, head_sha, delivery, generation, first_seen_ms, wait_until_ms FROM followup_ci_holds WHERE job_key = $1 LIMIT 1`,
    [holdKey]
  )) as Array<Record<string, unknown>>;
  const row = rows[0];
  if (!row) return undefined;
  return {
    jobKey: String(row.job_key),
    owner: String(row.owner),
    repo: String(row.repo),
    prNumber: Number(row.pr_number),
    issueNumber: Number(row.issue_number),
    headSha: String(row.head_sha),
    delivery: String(row.delivery ?? ""),
    generation: Number(row.generation ?? 0),
    firstSeenMs: Number(row.first_seen_ms),
    waitUntilMs: Number(row.wait_until_ms),
  };
}

export async function insertFollowUpCiHoldIfMissing(
  store: HoldStore,
  hold: FollowUpCiHoldRow,
  refreshExisting = false
): Promise<boolean> {
  const sql = holdSqlFor(store);
  if (!sql) {
    const map = memoryMapFor(store as object);
    const existing = map.has(hold.jobKey);
    if (existing && !refreshExisting) return false;
    map.set(hold.jobKey, { ...hold });
    return !existing;
  }
  // Production SQL failures throw: the router fails open (enqueue as today) and
  // never reports a durable `waiting` hold backed only by memory.
  await ensureHoldTable(sql);
  const conflict = refreshExisting
    ? "DO UPDATE SET delivery = EXCLUDED.delivery, generation = EXCLUDED.generation, issue_number = EXCLUDED.issue_number, first_seen_ms = EXCLUDED.first_seen_ms, wait_until_ms = EXCLUDED.wait_until_ms"
    : "DO NOTHING";
  const rows = (await sql.unsafe(
    `INSERT INTO followup_ci_holds (job_key, owner, repo, pr_number, issue_number, head_sha, delivery, generation, first_seen_ms, wait_until_ms) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (job_key) ${conflict} RETURNING job_key`,
    [
      hold.jobKey,
      hold.owner,
      hold.repo,
      hold.prNumber,
      hold.issueNumber,
      hold.headSha,
      hold.delivery,
      hold.generation,
      hold.firstSeenMs,
      hold.waitUntilMs,
    ]
  )) as Array<unknown>;
  return rows.length > 0;
}
export async function deleteFollowUpCiHold(store: HoldStore, holdKey: string): Promise<void> {
  const sql = holdSqlFor(store);
  if (!sql) {
    memoryMapFor(store as object).delete(holdKey);
    return;
  }
  await ensureHoldTable(sql);
  await sql.unsafe(`DELETE FROM followup_ci_holds WHERE job_key = $1`, [holdKey]);
}
/** Select holds, optionally only those due by `dueBeforeMs`, oldest due first. */
export async function listFollowUpCiHolds(
  store: HoldStore,
  opts?: { dueBeforeMs?: number; limit?: number; excludeJobKeys?: readonly string[] }
): Promise<FollowUpCiHoldRow[]> {
  const sql = holdSqlFor(store);
  const dueBeforeMs = opts?.dueBeforeMs;
  const limit = Math.max(1, Math.min(500, Math.trunc(opts?.limit ?? 200)));
  const excluded = opts?.excludeJobKeys ?? [];
  if (!sql) {
    let rows = [...memoryMapFor(store as object).values()];
    if (dueBeforeMs !== undefined) rows = rows.filter((row) => row.waitUntilMs <= dueBeforeMs);
    if (excluded.length) rows = rows.filter((row) => !excluded.includes(row.jobKey));
    return rows
      .sort((a, b) =>
        dueBeforeMs !== undefined
          ? a.waitUntilMs - b.waitUntilMs || a.firstSeenMs - b.firstSeenMs || a.jobKey.localeCompare(b.jobKey)
          : a.firstSeenMs - b.firstSeenMs || a.jobKey.localeCompare(b.jobKey)
      )
      .slice(0, limit)
      .map((row) => ({ ...row }));
  }
  await ensureHoldTable(sql);
  const due = dueBeforeMs !== undefined;
  const where = due ? "WHERE wait_until_ms <= $1::bigint" : "";
  const marks = excluded.map((_, i) => "$" + ((due ? 3 : 2) + i)).join(",");
  const notIn = excluded.length ? `${where ? " AND" : "WHERE"} job_key NOT IN (${marks})` : "";
  const order = due ? "wait_until_ms ASC, first_seen_ms ASC, job_key ASC" : "first_seen_ms ASC, job_key ASC";
  const rows = (await sql.unsafe(
    `SELECT job_key, owner, repo, pr_number, issue_number, head_sha, delivery, generation, first_seen_ms, wait_until_ms FROM followup_ci_holds ${where}${notIn} ORDER BY ${order} LIMIT ${due ? "$2" : "$1"}`,
    due ? [dueBeforeMs, limit, ...excluded] : [limit, ...excluded]
  )) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    jobKey: String(row.job_key),
    owner: String(row.owner),
    repo: String(row.repo),
    prNumber: Number(row.pr_number),
    issueNumber: Number(row.issue_number),
    headSha: String(row.head_sha),
    delivery: String(row.delivery ?? ""),
    generation: Number(row.generation ?? 0),
    firstSeenMs: Number(row.first_seen_ms),
    waitUntilMs: Number(row.wait_until_ms),
  }));
}

export async function rearmFollowUpCiHold(store: HoldStore, holdKey: string, waitUntilMs: number): Promise<void> {
  const sql = holdSqlFor(store);
  if (!sql) {
    const map = memoryMapFor(store as object);
    const existing = map.get(holdKey);
    if (existing) map.set(holdKey, { ...existing, waitUntilMs });
    return;
  }
  await ensureHoldTable(sql);
  await sql.unsafe(`UPDATE followup_ci_holds SET wait_until_ms = $2 WHERE job_key = $1`, [holdKey, waitUntilMs]);
}
export async function setFollowUpCiHoldDelivery(store: HoldStore, holdKey: string, delivery: string): Promise<void> {
  const sql = holdSqlFor(store);
  if (!sql) {
    const map = memoryMapFor(store as object);
    const existing = map.get(holdKey);
    if (existing) map.set(holdKey, { ...existing, delivery });
    return;
  }
  await ensureHoldTable(sql);
  await sql.unsafe(`UPDATE followup_ci_holds SET delivery = $2 WHERE job_key = $1`, [holdKey, delivery]);
}
/**
 * Router-side hold decision for one otherwise eligible ordinary follow-up.
 * Returns `hold` only when fresh evidence confirms the exact live head,
 * pending CI under its existing wait policy, and no feedback requiring
 * immediate evaluation. Every other case admits as today with a log reason.
 */
export async function decideFollowUpCiHold(opts: {
  api: Record<string, unknown>;
  owner: string;
  repo: string;
  prNumber: number;
  issueNumber: number;
  pr: { head: { sha: string; ref: string; repo?: { full_name?: string } | null }; base: { ref: string } };
  jobHeadSha?: string | null;
  jobHeadBranch?: string | null;
  defaultBranch?: string | undefined;
  botUsername: string;
  forgeKind?: string | undefined;
  harnessMode?: string | undefined;
  home: string;
  skipLatches?: unknown;
  log?: (message: string) => void;
  nowMs?: number;
  /** Recovery-side read: omit the webhook admission's 2-second CI re-inspect. */
  skipPendingCiRetry?: boolean;
  sleep?: (ms: number) => Promise<void>;
  /** Recovery-side result detail; ordinary callers keep the historical shape. */
  detailed?: boolean;
  /** Recovery-side: recognized GitHub limits propagate to stop the pass. */
  rethrowRateLimit?: boolean;
}): Promise<
  | { hold: true; holdKey: string; waitUntilMs: number; waitMarker: string; firstSeenMs: number; outcome?: "pending" }
  | { hold: false; reason: string; outcome?: "ineligible" | "immediate" | "settled" | "unknown" }
> {
  const nowMs = opts.nowMs ?? Date.now();
  const log = opts.log ?? (() => undefined);
  const detailed = opts.detailed === true;
  const outcome = (value: "ineligible" | "immediate" | "settled" | "unknown") => (detailed ? { outcome: value } : {});
  const eligibility = holdEligibilityForHead({
    owner: opts.owner,
    repo: opts.repo,
    prNumber: opts.prNumber,
    issueNumber: opts.issueNumber,
    liveHeadSha: opts.pr.head.sha,
    liveHeadRef: opts.pr.head.ref,
    liveHeadRepoFullName: opts.pr.head.repo?.full_name,
    jobHeadSha: opts.jobHeadSha,
    jobHeadBranch: opts.jobHeadBranch,
    forgeKind: opts.forgeKind,
    harnessMode: opts.harnessMode,
    botUsername: opts.botUsername,
  });
  if (!eligibility.eligible) {
    log(`followup-ci-hold fallback admission for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${eligibility.reason}`);
    return {
      hold: false,
      reason: eligibility.reason,
      ...outcome(/uncertain|incomplete|unknown/i.test(eligibility.reason) ? "unknown" : "ineligible"),
    };
  }
  const mode = await resolveRepoModeFull(
    opts.api as never,
    opts.owner,
    opts.repo,
    opts.defaultBranch,
    opts.log,
    opts.rethrowRateLimit === true
  );
  if (mode !== "full") {
    const reason =
      mode === "unknown"
        ? "uncertain worker mode keeps today's behavior"
        : `worker mode ${mode} keeps today's behavior`;
    log(`followup-ci-hold fallback admission for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${reason}`);
    return { hold: false, reason, ...outcome(mode === "unknown" ? "unknown" : "immediate") };
  }
  const api = opts.api as {
    listCommitStatuses?: unknown;
    listCheckRuns?: unknown;
    listActionJobs?: unknown;
  };
  if (
    typeof api.listCommitStatuses !== "function" &&
    typeof api.listCheckRuns !== "function" &&
    typeof api.listActionJobs !== "function"
  ) {
    const reason = "incomplete CI evidence keeps today's behavior";
    log(`followup-ci-hold fallback admission for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${reason}`);
    return { hold: false, reason, ...outcome("unknown") };
  }
  try {
    const { buildFollowUpSnapshot } = await import("./pr_snapshot.ts");
    const { decidePiFollowUpGate } = await import("./pi_followup_gate.ts");
    const { skipLatchesFor } = await import("./skip_latches.ts");
    const skipLatches =
      (opts.skipLatches as import("./skip_latches.ts").SkipLatchStore | undefined) ??
      skipLatchesFor({ home: opts.home });
    const job: IssueJob = {
      delivery: `followup-ci-hold-decide-${nowMs}`,
      owner: opts.owner,
      repo: opts.repo,
      issueNumber: opts.issueNumber,
      action: "completed",
      title: "",
      body: "",
      htmlUrl: "",
      issueUpdatedAt: new Date(nowMs).toISOString(),
      defaultBranch: opts.defaultBranch ?? "",
      cloneUrl: "",
      receivedAt: new Date(nowMs).toISOString(),
      mode: "follow-up",
      prNumber: opts.prNumber,
      headSha: opts.pr.head.sha,
      trigger: { event: "workflow_job", sender: "workflow_job" },
    };
    const snapshot = await buildFollowUpSnapshot(
      {
        owner: opts.owner,
        repo: opts.repo,
        issueNumber: opts.issueNumber,
        pr: opts.pr as never,
        job: job as never,
        botUsername: opts.botUsername,
        home: opts.home,
        defaultBranch: opts.defaultBranch ?? opts.pr.base.ref,
        deployment: { maxFollowupRounds: 3, maxConflictRounds: 3 },
        skipLatches: skipLatches as never,
      },
      {
        api: opts.api as never,
        log,
        ...(opts.skipPendingCiRetry ? { skipPendingCiRetry: true } : {}),
        ...(opts.sleep ? { sleep: opts.sleep } : {}),
        ...(opts.rethrowRateLimit ? { rethrowRateLimit: true } : {}),
      }
    );
    const gate = decidePiFollowUpGate(snapshot, {
      liveHeadSha: opts.pr.head.sha,
      triggerEvent: "workflow_job",
      botUsername: opts.botUsername,
      forgeKind: "github",
      fallbackHasFeedback: false,
    });
    if (gate.skip && gate.reason === CI_PENDING_REASON) {
      const holdKey = followUpHoldKey(opts.owner, opts.repo, opts.prNumber, opts.pr.head.sha);
      const firstSeenMs = nowMs;
      return {
        hold: true,
        holdKey,
        waitUntilMs: initialFollowUpHoldDueMs(firstSeenMs),
        waitMarker: encodeFollowUpCiHold(firstSeenMs),
        firstSeenMs,
        ...(detailed ? { outcome: "pending" as const } : {}),
      };
    }
    const reason = gate.skip
      ? `no unhandled work (${gate.reason}) keeps today's behavior`
      : `unhandled work during pending CI (${gate.reason}) keeps today's behavior`;
    log(`followup-ci-hold fallback admission for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${reason}`);
    const resultOutcome = gate.hasWork
      ? gate.hasFeedbackWork
        ? "immediate"
        : snapshot.ci.lookupFailed
          ? "unknown"
          : "immediate"
      : snapshot.ci.lookupFailed
        ? "unknown"
        : "settled";
    return { hold: false, reason, ...outcome(resultOutcome) };
  } catch (err) {
    if (opts.rethrowRateLimit && (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err))) throw err;
    const reason = `incomplete evidence keeps today's behavior: ${errorMessage(err)}`;
    log(`followup-ci-hold fallback admission for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${reason}`);
    return { hold: false, reason, ...outcome("unknown") };
  }
}
