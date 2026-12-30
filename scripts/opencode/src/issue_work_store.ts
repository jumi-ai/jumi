/**
 * Durable per-repository issue-work places, wake revisions and deployment
 * ceilings (jumi#1542). Both the memory and Postgres stores share the same
 * admission, reuse, wake and release semantics.
 */

import {
  ISSUE_WORK_NEW_ISSUE_LIMIT_NAME,
  ISSUE_WORK_OPEN_PR_FALLBACK_MS,
  ISSUE_WORK_OPEN_PR_LIMIT_NAME,
  ISSUE_WORK_WINDOW_MS,
  type IssueWorkLimits,
  isIssueWorkReadError,
  type OpenPullSummary,
} from "./issue_work_limit.ts";
import {
  isLimitWaitMarker,
  MODEL_RUN_WINDOW_MS,
  type ModelRunAdmissionInput,
  type ModelRunRow,
  parseLimitWaitMarker,
} from "./model_run_limit.ts";
import { type PiAttemptStamp, piAttemptStampToRecord } from "./pi_attempt.ts";
import { pgLockQuotaRecoveryRevision } from "./quota_recovery_ledger.ts";
import { pgTextArrayLiteral, type SqlClient, wrapSqlError } from "./sql_client.ts";

export const ISSUE_WORK_RUNS_SCHEMA_SQL = `
ALTER TABLE jumi_model_runs ADD COLUMN IF NOT EXISTS owner TEXT NULL;
ALTER TABLE jumi_model_runs ADD COLUMN IF NOT EXISTS repo TEXT NULL;
ALTER TABLE jumi_model_runs ADD COLUMN IF NOT EXISTS issue_number INTEGER NULL;
ALTER TABLE jumi_model_runs ADD COLUMN IF NOT EXISTS new_issue_start BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS jumi_model_runs_repo_new_issue
  ON jumi_model_runs (owner, repo, new_issue_start, started_at);
`;

const ISSUE_WORK_RUN_COLUMNS = ["owner", "repo", "issue_number", "new_issue_start"] as const;

export const ISSUE_WORK_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS jumi_issue_work_places (
  place_key TEXT PRIMARY KEY,
  job_id BIGINT NULL,
  job_key TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  issue_number INTEGER NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS jumi_issue_work_places_repo
  ON jumi_issue_work_places (owner, repo);

CREATE TABLE IF NOT EXISTS jumi_issue_work_state (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (owner, repo)
);

CREATE TABLE IF NOT EXISTS jumi_issue_work_deployment (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  max_open_prs INTEGER NULL,
  max_new_issues_per_day INTEGER NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

export interface IssueWorkPlaceRow {
  placeKey: string;
  jobId: number | null;
  jobKey: string;
  owner: string;
  repo: string;
  issueNumber: number | null;
  createdAt: number;
}

export interface IssueWorkDeploymentState {
  maxOpenPrs: number | null;
  maxNewIssuesPerDay: number | null;
  revision: number;
  recorded: boolean;
}

export interface IssueWorkMemoryHost {
  rows: Array<{
    id: number;
    state: string;
    owner?: string;
    repo?: string;
    jobKey?: string;
    error?: string | null;
    leasedUntil?: number | null;
    updatedAt?: number;
  }>;
  modelRuns: ModelRunRow[];
  issueWorkPlaces: IssueWorkPlaceRow[];
  issueWorkRepoRevisions: Map<string, number>;
  issueWorkDeployment: IssueWorkDeploymentState;
}

export interface IssueWorkAdmissionInput {
  jobId: number | null;
  jobKey: string;
  owner: string;
  repo: string;
  issueNumber: number | null;
  limits: IssueWorkLimits;
  /** Global model-run cap for the precheck (null or <=0 means no cap). */
  modelRunLimit: number | null;
  now: Date;
  readOpenPulls: () => Promise<OpenPullSummary>;
}

export type IssueWorkAdmissionResult =
  | {
      status: "admitted";
      reused: boolean;
      newPlace: boolean;
      countsAsNewIssue: boolean;
      wakeToken: string;
      openPrCount: number;
      newIssueCount: number;
    }
  | { status: "existing-work"; wakeToken: string; openPrCount: number }
  | {
      status: "wait";
      limitName: string;
      limit: number;
      dueAtMs: number;
      wakeToken?: string;
      openPrCount?: number;
      newIssueCount?: number;
    };

/** A clock instant or a lazy provider evaluated only when a write or wake needs it. */
export type IssueWorkNow = Date | (() => Date);

function resolveIssueWorkNow(now: IssueWorkNow | undefined): Date {
  if (now === undefined) return new Date();
  return typeof now === "function" ? now() : now;
}

export interface IssueWorkReleaseResult {
  released: boolean;
  woken: number;
}

export interface IssueWorkCapacityStore {
  admitIssueWork?(input: IssueWorkAdmissionInput): Promise<IssueWorkAdmissionResult>;
  wakeIssueWorkWaiters?(owner: string, repo: string, now?: Date): Promise<number>;
  markIssueWorkPrOpened?(input: { jobId: number | null; jobKey: string }): Promise<boolean>;
  releaseIssueWorkPlace?(input: {
    jobId: number | null;
    jobKey: string;
    now?: IssueWorkNow;
  }): Promise<IssueWorkReleaseResult>;
  releaseIssueWorkPlaceIfNoModelStart?(input: {
    jobId: number | null;
    jobKey: string;
    now?: IssueWorkNow;
  }): Promise<IssueWorkReleaseResult>;
  syncIssueWorkDeploymentLimits?(
    limits: { maxOpenPrsPerRepo: number | null; maxNewIssuesPerDay: number | null },
    now?: IssueWorkNow
  ): Promise<IssueWorkSyncResult>;
}

export async function assertIssueWorkModelRunColumns(sql: SqlClient): Promise<void> {
  const raw = await sql.unsafe(
    `SELECT column_name AS name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'jumi_model_runs' AND column_name = ANY($1::text[])`,
    [pgTextArrayLiteral([...ISSUE_WORK_RUN_COLUMNS])]
  );
  const columns = Array.isArray(raw) ? (raw as Array<{ name: unknown }>) : [];
  const present = new Set(columns.map((row) => String(row.name)));
  const missing = ISSUE_WORK_RUN_COLUMNS.filter((col) => !present.has(col));
  if (missing.length > 0) {
    throw new Error(
      `ledger schema is outdated (jumi_model_runs missing issue-work columns: ${missing.join(", ")}); router must migrate first`
    );
  }
}

export interface IssueWorkSyncResult {
  changed: boolean;
  woken: number;
}

function repoKey(owner: string, repo: string): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

function placeKeyOf(jobId: number | null, jobKey: string): string {
  return jobId != null ? `job:${jobId}` : `key:${jobKey}`;
}

function isTerminalJobState(state: string): boolean {
  return state !== "queued" && state !== "leased";
}

function isIssueWorkWaitError(error: string | null | undefined): boolean {
  if (!isLimitWaitMarker(error)) return false;
  const parsed = parseLimitWaitMarker(error);
  return parsed?.limitName === ISSUE_WORK_OPEN_PR_LIMIT_NAME || parsed?.limitName === ISSUE_WORK_NEW_ISSUE_LIMIT_NAME;
}

function memoryRepoRevision(host: IssueWorkMemoryHost, owner: string, repo: string): number {
  return host.issueWorkRepoRevisions.get(repoKey(owner, repo)) ?? 0;
}

function bumpMemoryRepoRevision(host: IssueWorkMemoryHost, owner: string, repo: string): number {
  const key = repoKey(owner, repo);
  const next = (host.issueWorkRepoRevisions.get(key) ?? 0) + 1;
  host.issueWorkRepoRevisions.set(key, next);
  return next;
}

export function memoryIssueWorkWakeToken(host: IssueWorkMemoryHost, owner: string, repo: string): string {
  return `${memoryRepoRevision(host, owner, repo)}:${host.issueWorkDeployment.revision}`;
}

export function memoryModelRunIssueFields(
  host: Pick<IssueWorkMemoryHost, "modelRuns">,
  input: ModelRunAdmissionInput
): Partial<ModelRunRow> {
  const iw = input.issueWork;
  if (!iw) return {};
  const first = !host.modelRuns.some((row) =>
    input.jobId != null ? row.jobId === input.jobId : row.jobKey === input.jobKey
  );
  return {
    owner: iw.owner,
    repo: iw.repo,
    issueNumber: iw.issueNumber,
    newIssueStart: iw.countsAsNewIssue === true && first,
  };
}

async function pgIssueWorkInsertValues(sql: SqlClient, input: ModelRunAdmissionInput): Promise<unknown[]> {
  const iw = input.issueWork;
  let newIssueStart = false;
  if (iw) {
    const previousRows = asPgRows<{ id: unknown }>(
      input.jobId != null
        ? await sql.unsafe(`SELECT id FROM jumi_model_runs WHERE job_id = $1 LIMIT 1`, [input.jobId])
        : await sql.unsafe(`SELECT id FROM jumi_model_runs WHERE job_key = $1 LIMIT 1`, [input.jobKey])
    );
    newIssueStart = iw.countsAsNewIssue === true && previousRows.length === 0;
  }
  return [iw?.owner ?? null, iw?.repo ?? null, iw?.issueNumber ?? null, newIssueStart];
}

export async function pgInsertPlainModelRun(
  sql: SqlClient,
  input: ModelRunAdmissionInput,
  nowIso: string
): Promise<void> {
  const fields = await pgIssueWorkInsertValues(sql, input);
  await sql.unsafe(
    `INSERT INTO jumi_model_runs (job_id, job_key, kind, started_at, owner, repo, issue_number, new_issue_start)
     VALUES ($1, $2, $3, $4::timestamptz, $5, $6, $7, $8::boolean)`,
    [input.jobId, input.jobKey, input.kind, nowIso, ...fields]
  );
}

export async function pgInsertApiKeyModelRun(
  sql: SqlClient,
  input: ModelRunAdmissionInput,
  nowIso: string,
  assumedUsd: number
): Promise<number> {
  const fields = await pgIssueWorkInsertValues(sql, input);
  const inserted = asPgRows<{ id: unknown }>(
    await sql.unsafe(
      `INSERT INTO jumi_model_runs
         (job_id, job_key, kind, started_at, api_key, cost_usd, cost_reported, owner, repo, issue_number, new_issue_start)
       VALUES ($1, $2, $3, $4::timestamptz, TRUE, $5::double precision, FALSE, $6, $7, $8, $9::boolean)
       RETURNING id`,
      [input.jobId, input.jobKey, input.kind, nowIso, assumedUsd, ...fields]
    )
  );
  const id = Number(inserted[0]?.id ?? 0);
  return Number.isFinite(id) && id > 0 ? id : 0;
}

/** Park a leased job as a due queued waiter; the single UPDATE site for every PG park path (jumi#1602). */
export async function pgParkQueuedModelRunWait(
  sql: SqlClient,
  args: {
    id: number;
    leasedBy: string;
    marker: string;
    dueAt: Date;
    stamp?: { harnessMode?: unknown; piAttempt?: PiAttemptStamp };
  }
): Promise<boolean> {
  const modeRaw = args.stamp?.harnessMode;
  const modeValue = modeRaw === "pi" ? "pi" : null;
  const pi = piAttemptStampToRecord(args.stamp?.piAttempt);
  const rows = asPgRows<{ id: unknown }>(
    await sql.unsafe(
      `UPDATE review_jobs
       SET state = 'queued',
           leased_by = NULL,
           leased_until = $4::timestamptz,
           leased_started_at = NULL,
           error = $3,
           harness_mode = COALESCE($5, harness_mode),
           pi_profile = COALESCE($6, pi_profile),
           pi_role = COALESCE($7, pi_role),
           pi_model = COALESCE($8, pi_model),
           pi_funding_pool = COALESCE($9, pi_funding_pool),
           pi_payer = COALESCE($10, pi_payer),
           pi_outcome = COALESCE($11, pi_outcome),
           pi_tokens_input = COALESCE($12, pi_tokens_input),
           pi_tokens_cache_read = COALESCE($13, pi_tokens_cache_read),
           pi_tokens_output = COALESCE($14, pi_tokens_output),
           pi_tokens_cache_write = COALESCE($15, pi_tokens_cache_write),
           pi_tokens_reasoning = COALESCE($16, pi_tokens_reasoning),
           updated_at = NOW()
       WHERE id = $1 AND leased_by = $2 AND state = 'leased'
         AND cancel_requested = FALSE
         AND result_markdown IS NULL AND result_reason IS NULL
       RETURNING id`,
      [
        args.id,
        args.leasedBy,
        args.marker,
        args.dueAt.toISOString(),
        modeValue,
        pi.piProfile,
        pi.piRole,
        pi.piModel,
        pi.piFundingPool,
        pi.piPayer,
        pi.piOutcome,
        pi.piTokensInput,
        pi.piTokensCacheRead,
        pi.piTokensOutput,
        pi.piTokensCacheWrite,
        pi.piTokensReasoning,
      ]
    )
  );
  return rows.length > 0;
}

export async function pgParkModelRunWaitWithWake(
  sql: SqlClient,
  args: {
    id: number;
    leasedBy: string;
    marker: string;
    dueAt: Date;
    now?: Date;
    issueWorkWakeToken: string;
    quotaRecoveryRevision?: string;
    stamp?: { harnessMode?: unknown; piAttempt?: PiAttemptStamp };
  }
): Promise<boolean> {
  return await sql.begin(async (tx) => {
    const rowRows = asPgRows<{ owner: unknown; repo: unknown }>(
      await tx.unsafe(`SELECT owner, repo FROM review_jobs WHERE id = $1 AND leased_by = $2 AND state = 'leased'`, [
        args.id,
        args.leasedBy,
      ])
    );
    const row = rowRows[0];
    if (!row) return false;
    const owner = String(row.owner);
    const repo = String(row.repo);
    // Serialize token-check + park with the wake paths (deployment sync takes
    // the deployment lock, per-repo wake takes the repo lock) so a wake that
    // commits while this row is still leased cannot be lost.
    const quotaChanged =
      args.quotaRecoveryRevision !== undefined &&
      (await pgLockQuotaRecoveryRevision(tx)) !== args.quotaRecoveryRevision;
    await pgLockIssueWorkDeployment(tx);
    await pgLockIssueWorkRepo(tx, owner, repo);
    const token = await pgIssueWorkWakeToken(tx, owner, repo);
    const wakeChanged = token !== args.issueWorkWakeToken || quotaChanged;
    const now = args.now ?? new Date();
    const dueAt = wakeChanged ? now : args.dueAt;
    return pgParkQueuedModelRunWait(tx, {
      id: args.id,
      leasedBy: args.leasedBy,
      marker: args.marker,
      dueAt,
      ...(args.stamp ? { stamp: args.stamp } : {}),
    });
  });
}

function memoryWakeQueuedLocked(
  host: IssueWorkMemoryHost,
  owner: string | null,
  repo: string | null,
  nowMs: number
): number {
  let woken = 0;
  for (const row of host.rows) {
    if (row.state !== "queued" || !isIssueWorkWaitError(row.error)) continue;
    if (owner != null && row.owner !== owner) continue;
    if (repo != null && row.repo !== repo) continue;
    if (row.leasedUntil == null || row.leasedUntil <= nowMs) continue;
    row.leasedUntil = nowMs;
    row.updatedAt = nowMs;
    woken++;
  }
  return woken;
}

interface IssueStartRunLike {
  id?: number;
  jobId: number | null;
  jobKey: string;
  kind?: string;
  startedAt: number;
  owner?: string | null;
  repo?: string | null;
  newIssueStart?: boolean;
}

function runRepoOf(row: IssueStartRunLike): string | undefined {
  if (typeof row.owner === "string" && row.owner && typeof row.repo === "string" && row.repo) {
    return repoKey(row.owner, row.repo);
  }
  const match = /^implement:([^/]+)\/([^#]+)#/.exec(row.jobKey);
  if (!match) return undefined;
  return repoKey(match[1]!, match[2]!);
}

/**
 * New issues are first implementations whose first model run falls in the
 * rolling window: one entry per job (later hops/retries never add a start,
 * even after the first run leaves the window), with an explicit tracked
 * non-new first row (existing pull-request work) excluded, while untracked
 * #1554 run records still count by their `implement:owner/repo#issue` key.
 */
function deriveNewIssueStartTimes(
  modelRuns: readonly IssueStartRunLike[],
  owner: string,
  repo: string,
  nowMs: number
): number[] {
  const targetRepo = repoKey(owner, repo);
  const windowStart = nowMs - ISSUE_WORK_WINDOW_MS;
  const jobs = new Map<string, { startedAt: number; id: number; row: IssueStartRunLike }>();
  for (const run of modelRuns) {
    if (run.kind !== undefined && run.kind !== "implement") continue;
    if (runRepoOf(run) !== targetRepo) continue;
    const job = run.jobId != null ? `job:${run.jobId}` : `key:${run.jobKey}`;
    const id = typeof run.id === "number" ? run.id : 0;
    const current = jobs.get(job);
    if (!current || run.startedAt < current.startedAt || (run.startedAt === current.startedAt && id < current.id)) {
      jobs.set(job, { startedAt: run.startedAt, id, row: run });
    }
  }
  const starts: number[] = [];
  for (const { startedAt, row } of jobs.values()) {
    if (!(startedAt > windowStart)) continue;
    if (row.newIssueStart === true) {
      starts.push(startedAt);
    } else if (!(typeof row.owner === "string" && row.owner && typeof row.repo === "string" && row.repo)) {
      starts.push(startedAt);
    }
  }
  return starts.sort((a, b) => a - b);
}

/** Fresh jobs holding a place before their first model run are pending starts, counted once per job. */
function pendingPlaceStartTimes(
  places: readonly IssueWorkPlaceRow[],
  modelRuns: readonly IssueStartRunLike[],
  owner: string,
  repo: string,
  nowMs: number
): number[] {
  const targetRepo = repoKey(owner, repo);
  const windowStart = nowMs - ISSUE_WORK_WINDOW_MS;
  return places
    .filter(
      (place) =>
        repoKey(place.owner, place.repo) === targetRepo &&
        place.createdAt > windowStart &&
        !modelRuns.some((run) => (place.jobId != null ? run.jobId === place.jobId : run.jobKey === place.jobKey))
    )
    .map((place) => place.createdAt);
}

function windowDueAt(starts: readonly number[], limit: number, nowMs: number, fallbackMs: number): number | undefined {
  if (limit <= 0) return nowMs + fallbackMs;
  if (starts.length < limit) return undefined;
  const index = Math.min(starts.length - limit, starts.length - 1);
  return starts[index]! + ISSUE_WORK_WINDOW_MS;
}

function globalModelRunDueAt(
  modelRuns: readonly ModelRunRow[],
  limit: number | null,
  nowMs: number
): number | undefined {
  if (limit == null || limit <= 0) return undefined;
  const windowStart = nowMs - MODEL_RUN_WINDOW_MS;
  const starts = modelRuns
    .filter((row) => row.startedAt > windowStart)
    .sort((a, b) => a.startedAt - b.startedAt || a.id - b.id)
    .map((row) => row.startedAt);
  if (starts.length < limit) return undefined;
  const index = Math.min(starts.length - limit, starts.length - 1);
  return starts[index]! + MODEL_RUN_WINDOW_MS;
}

function pickRepoWait(
  open: { blocked: boolean; limit: number; dueAt: number },
  fresh: { blocked: boolean; limit: number; dueAt: number }
): { limitName: string; limit: number; dueAtMs: number } | undefined {
  if (!open.blocked && !fresh.blocked) return undefined;
  if (open.blocked && fresh.blocked) {
    return fresh.dueAt < open.dueAt
      ? { limitName: ISSUE_WORK_NEW_ISSUE_LIMIT_NAME, limit: fresh.limit, dueAtMs: fresh.dueAt }
      : { limitName: ISSUE_WORK_OPEN_PR_LIMIT_NAME, limit: open.limit, dueAtMs: open.dueAt };
  }
  if (open.blocked) {
    return { limitName: ISSUE_WORK_OPEN_PR_LIMIT_NAME, limit: open.limit, dueAtMs: open.dueAt };
  }
  return { limitName: ISSUE_WORK_NEW_ISSUE_LIMIT_NAME, limit: fresh.limit, dueAtMs: fresh.dueAt };
}

export async function memoryAdmitIssueWork(
  host: IssueWorkMemoryHost,
  input: IssueWorkAdmissionInput,
  runExclusive: <T>(fn: () => T | Promise<T>) => Promise<T>
): Promise<IssueWorkAdmissionResult> {
  const placeKey = placeKeyOf(input.jobId, input.jobKey);
  const nowMs = input.now.getTime();
  const existingQuick = await runExclusive(() => {
    const place = host.issueWorkPlaces.find((p) => p.placeKey === placeKey);
    if (!place || repoKey(place.owner, place.repo) !== repoKey(input.owner, input.repo)) return false;
    const row = place.jobId != null ? host.rows.find((candidate) => candidate.id === place.jobId) : undefined;
    if (row && isTerminalJobState(row.state)) return false;
    return true;
  });
  if (existingQuick) {
    const token = await runExclusive(() => memoryIssueWorkWakeToken(host, input.owner, input.repo));
    return {
      status: "admitted",
      reused: true,
      newPlace: false,
      countsAsNewIssue: true,
      wakeToken: token,
      openPrCount: 0,
      newIssueCount: 0,
    };
  }

  for (let attempt = 0; attempt < 12; attempt++) {
    const beforeToken = await runExclusive(() => memoryIssueWorkWakeToken(host, input.owner, input.repo));
    const summary = await input.readOpenPulls();
    const outcome = await runExclusive((): IssueWorkAdmissionResult | { status: "retry" } => {
      if (memoryIssueWorkWakeToken(host, input.owner, input.repo) !== beforeToken) return { status: "retry" };
      const targetRepo = repoKey(input.owner, input.repo);
      const stale = host.issueWorkPlaces.filter((p) => {
        if (repoKey(p.owner, p.repo) !== targetRepo) return false;
        const row = p.jobId != null ? host.rows.find((candidate) => candidate.id === p.jobId) : undefined;
        return row !== undefined && isTerminalJobState(row.state);
      });
      if (stale.length > 0) {
        host.issueWorkPlaces = host.issueWorkPlaces.filter((p) => !stale.includes(p));
        bumpMemoryRepoRevision(host, input.owner, input.repo);
        memoryWakeQueuedLocked(host, input.owner, input.repo, nowMs);
        return { status: "retry" };
      }
      const existing = host.issueWorkPlaces.find(
        (p) => p.placeKey === placeKey && repoKey(p.owner, p.repo) === targetRepo
      );
      if (existing) {
        return {
          status: "admitted",
          reused: true,
          newPlace: false,
          countsAsNewIssue: true,
          wakeToken: memoryIssueWorkWakeToken(host, input.owner, input.repo),
          openPrCount: summary.openJumiPullCount,
          newIssueCount: 0,
        };
      }
      if (summary.existingIssueWork) {
        return {
          status: "existing-work",
          wakeToken: memoryIssueWorkWakeToken(host, input.owner, input.repo),
          openPrCount: summary.openJumiPullCount,
        };
      }
      const openIssues = new Set(summary.openJumiPullIssues ?? []);
      const placeCount = host.issueWorkPlaces.filter(
        (p) => repoKey(p.owner, p.repo) === targetRepo && (p.issueNumber == null || !openIssues.has(p.issueNumber))
      ).length;
      const openPrCount = summary.openJumiPullCount + placeCount;
      const starts = [
        ...deriveNewIssueStartTimes(host.modelRuns, input.owner, input.repo, nowMs),
        ...pendingPlaceStartTimes(host.issueWorkPlaces, host.modelRuns, input.owner, input.repo, nowMs),
      ].sort((a, b) => a - b);
      const newIssueCount = starts.length;
      const openLimit = input.limits.maxOpenPrs;
      const newLimit = input.limits.maxNewIssuesPerDay;
      const openDue =
        openLimit != null && openPrCount >= openLimit ? nowMs + ISSUE_WORK_OPEN_PR_FALLBACK_MS : undefined;
      const newDue =
        newLimit != null ? windowDueAt(starts, newLimit, nowMs, ISSUE_WORK_OPEN_PR_FALLBACK_MS) : undefined;
      const repoWait = pickRepoWait(
        {
          blocked: openDue !== undefined,
          limit: openLimit ?? 0,
          dueAt: openDue ?? nowMs,
        },
        {
          blocked: newDue !== undefined,
          limit: newLimit ?? 0,
          dueAt: newDue ?? nowMs,
        }
      );
      if (repoWait) {
        return {
          status: "wait",
          ...repoWait,
          wakeToken: memoryIssueWorkWakeToken(host, input.owner, input.repo),
          openPrCount,
          newIssueCount,
        };
      }
      const globalDue = globalModelRunDueAt(host.modelRuns, input.modelRunLimit, nowMs);
      if (globalDue !== undefined) {
        return {
          status: "wait",
          limitName: "MAX_MODEL_RUNS_PER_24H",
          limit: input.modelRunLimit ?? 0,
          dueAtMs: globalDue,
          openPrCount,
          newIssueCount,
        };
      }
      host.issueWorkPlaces.push({
        placeKey,
        jobId: input.jobId,
        jobKey: input.jobKey,
        owner: input.owner,
        repo: input.repo,
        issueNumber: input.issueNumber,
        createdAt: nowMs,
      });
      bumpMemoryRepoRevision(host, input.owner, input.repo);
      return {
        status: "admitted",
        reused: false,
        newPlace: true,
        countsAsNewIssue: true,
        wakeToken: memoryIssueWorkWakeToken(host, input.owner, input.repo),
        openPrCount,
        newIssueCount,
      };
    });
    if (outcome.status !== "retry") return outcome;
  }
  throw new Error(`issue work admission for ${input.owner}/${input.repo} did not settle after repeated place changes`);
}

export async function memoryWakeIssueWorkWaiters(
  host: IssueWorkMemoryHost,
  owner: string,
  repo: string,
  now: Date,
  runExclusive: <T>(fn: () => T | Promise<T>) => Promise<T>
): Promise<number> {
  return runExclusive(() => {
    bumpMemoryRepoRevision(host, owner, repo);
    return memoryWakeQueuedLocked(host, owner, repo, now.getTime());
  });
}

export async function memoryMarkIssueWorkPrOpened(
  host: IssueWorkMemoryHost,
  input: { jobId: number | null; jobKey: string },
  runExclusive: <T>(fn: () => T | Promise<T>) => Promise<T>
): Promise<boolean> {
  return runExclusive(() => {
    const key = placeKeyOf(input.jobId, input.jobKey);
    const place = host.issueWorkPlaces.find((p) => p.placeKey === key);
    if (!place) return false;
    host.issueWorkPlaces = host.issueWorkPlaces.filter((p) => p !== place);
    bumpMemoryRepoRevision(host, place.owner, place.repo);
    return true;
  });
}

async function memoryReleaseLocked(
  host: IssueWorkMemoryHost,
  input: { jobId: number | null; jobKey: string; now?: IssueWorkNow },
  onlyWhenNoModelStart: boolean
): Promise<IssueWorkReleaseResult> {
  const key = placeKeyOf(input.jobId, input.jobKey);
  const place = host.issueWorkPlaces.find((p) => p.placeKey === key);
  if (!place) return { released: false, woken: 0 };
  if (onlyWhenNoModelStart) {
    const started = host.modelRuns.some((row) =>
      place.jobId != null ? row.jobId === place.jobId : row.jobKey === place.jobKey
    );
    if (started) return { released: false, woken: 0 };
  }
  host.issueWorkPlaces = host.issueWorkPlaces.filter((p) => p !== place);
  bumpMemoryRepoRevision(host, place.owner, place.repo);
  const chronoNow = resolveIssueWorkNow(input.now).getTime();
  const woken = memoryWakeQueuedLocked(host, place.owner, place.repo, chronoNow);
  return { released: true, woken };
}

export async function memoryReleaseIssueWorkPlace(
  host: IssueWorkMemoryHost,
  input: { jobId: number | null; jobKey: string; now?: IssueWorkNow },
  runExclusive: <T>(fn: () => T | Promise<T>) => Promise<T>
): Promise<IssueWorkReleaseResult> {
  return runExclusive(() => memoryReleaseLocked(host, input, false));
}

/** Release an implement row's place once it reaches a terminal state. Caller holds the store lock. */
export async function memoryReleaseTerminalIssueWork(
  host: IssueWorkMemoryHost,
  row: { id: number; jobKey: string; kind?: string; state: string },
  nowMs: number
): Promise<void> {
  if ((row.kind ?? "review") !== "implement") return;
  if (row.state === "queued" || row.state === "leased") return;
  await memoryReleaseLocked(host, { jobId: row.id, jobKey: row.jobKey, now: new Date(nowMs) }, false);
}

export async function memoryReleaseIssueWorkPlaceIfNoModelStart(
  host: IssueWorkMemoryHost,
  input: { jobId: number | null; jobKey: string; now?: IssueWorkNow },
  runExclusive: <T>(fn: () => T | Promise<T>) => Promise<T>
): Promise<IssueWorkReleaseResult> {
  return runExclusive(() => memoryReleaseLocked(host, input, true));
}

export async function memorySyncIssueWorkDeploymentLimits(
  host: IssueWorkMemoryHost,
  limits: { maxOpenPrsPerRepo: number | null; maxNewIssuesPerDay: number | null },
  now: IssueWorkNow | undefined,
  runExclusive: <T>(fn: () => T | Promise<T>) => Promise<T>
): Promise<IssueWorkSyncResult> {
  return runExclusive(() => {
    const previous = host.issueWorkDeployment;
    if (!previous.recorded) {
      host.issueWorkDeployment = {
        maxOpenPrs: limits.maxOpenPrsPerRepo,
        maxNewIssuesPerDay: limits.maxNewIssuesPerDay,
        revision: previous.revision,
        recorded: true,
      };
      return { changed: false, woken: 0 };
    }
    if (previous.maxOpenPrs === limits.maxOpenPrsPerRepo && previous.maxNewIssuesPerDay === limits.maxNewIssuesPerDay) {
      return { changed: false, woken: 0 };
    }
    host.issueWorkDeployment = {
      maxOpenPrs: limits.maxOpenPrsPerRepo,
      maxNewIssuesPerDay: limits.maxNewIssuesPerDay,
      revision: previous.revision + 1,
      recorded: true,
    };
    const woken = memoryWakeQueuedLocked(host, null, null, resolveIssueWorkNow(now).getTime());
    return { changed: true, woken };
  });
}

function asPgRows<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function pgTimeMs(raw: unknown): number {
  if (raw instanceof Date) return raw.getTime();
  if (typeof raw === "number") return raw;
  if (typeof raw === "string") return Date.parse(raw);
  return Number.NaN;
}

async function pgDeploymentRevision(tx: SqlClient): Promise<number> {
  const rows = asPgRows<{ revision: unknown }>(
    await tx.unsafe(`SELECT revision FROM jumi_issue_work_deployment WHERE id = 1`)
  );
  return Number(rows[0]?.revision ?? 0);
}

async function pgRepoRevision(tx: SqlClient, owner: string, repo: string): Promise<number> {
  const rows = asPgRows<{ revision: unknown }>(
    await tx.unsafe(`SELECT revision FROM jumi_issue_work_state WHERE owner = $1 AND repo = $2`, [owner, repo])
  );
  return Number(rows[0]?.revision ?? 0);
}

async function pgIssueWorkWakeToken(sql: SqlClient, owner: string, repo: string): Promise<string> {
  const repoRev = await pgRepoRevision(sql, owner, repo);
  const deployRev = await pgDeploymentRevision(sql);
  return `${repoRev}:${deployRev}`;
}

async function pgLockIssueWorkDeployment(tx: SqlClient): Promise<void> {
  await tx.unsafe(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ["jumi_issue_work_deployment"]);
}

async function pgLockIssueWorkRepo(tx: SqlClient, owner: string, repo: string): Promise<void> {
  await tx.unsafe(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [`jumi_issue_work:${repoKey(owner, repo)}`]);
}

export async function pgLockTerminalIssueWorkByIdTx(tx: SqlClient, id: number): Promise<void> {
  const rows = asPgRows<{ kind: unknown; owner: unknown; repo: unknown }>(
    await tx.unsafe(`SELECT kind, owner, repo FROM review_jobs WHERE id = $1`, [id])
  );
  const row = rows[0];
  if (row && String(row.kind) === "implement") {
    await pgLockIssueWorkRepo(tx, String(row.owner), String(row.repo));
  }
}

export async function pgLockTerminalIssueWorkByKeyTx(tx: SqlClient, key: string): Promise<void> {
  const rows = asPgRows<{ kind: unknown; owner: unknown; repo: unknown }>(
    await tx.unsafe(`SELECT kind, owner, repo FROM review_jobs WHERE job_key = $1 AND state = 'queued' LIMIT 1`, [key])
  );
  const row = rows[0];
  if (row && String(row.kind) === "implement") {
    await pgLockIssueWorkRepo(tx, String(row.owner), String(row.repo));
  }
}

export async function pgLockTerminalIssueWorkCandidatesTx(
  tx: SqlClient,
  candidates: ReadonlyArray<{ kind?: unknown; owner?: unknown; repo?: unknown }>
): Promise<void> {
  await pgLockIssueWorkReposTx(
    tx,
    candidates
      .filter((row) => String(row.kind) === "implement")
      .map((row) => ({ owner: String(row.owner ?? ""), repo: String(row.repo ?? "") }))
  );
}

export async function pgReleaseTerminalIssueWorkRowTx(
  tx: SqlClient,
  row: {
    id?: unknown;
    jobId?: unknown;
    jobKey?: unknown;
    job_key?: unknown;
    kind?: unknown;
    owner?: unknown;
    repo?: unknown;
    state?: unknown;
  },
  now?: Date
): Promise<void> {
  if (String(row.kind ?? "") !== "implement") return;
  const state = String(row.state ?? "cancelled");
  if (state === "queued" || state === "leased") return;
  const jobIdRaw = row.jobId ?? row.id;
  const jobId = typeof jobIdRaw === "number" ? jobIdRaw : Number(jobIdRaw);
  const jobKey = String(row.jobKey ?? row.job_key ?? "");
  const owner = String(row.owner ?? "");
  const repo = String(row.repo ?? "");
  if (!Number.isFinite(jobId) || !owner || !repo) return;
  await pgReleaseTerminalImplementPlacesTx(tx, {
    rows: [{ jobId, jobKey, owner, repo }],
    ...(now ? { now } : {}),
  });
}

async function pgLockIssueWorkReposTx(
  tx: SqlClient,
  repos: ReadonlyArray<{ owner: string; repo: string }>
): Promise<void> {
  const unique = new Map<string, { owner: string; repo: string }>();
  for (const item of repos) {
    if (!item.owner || !item.repo) continue;
    const key = repoKey(item.owner, item.repo);
    if (!unique.has(key)) unique.set(key, item);
  }
  for (const key of [...unique.keys()].sort()) {
    const item = unique.get(key)!;
    await pgLockIssueWorkRepo(tx, item.owner, item.repo);
  }
}

async function pgBumpRepoRevision(tx: SqlClient, owner: string, repo: string): Promise<number> {
  const rows = asPgRows<{ revision: unknown }>(
    await tx.unsafe(
      `INSERT INTO jumi_issue_work_state (owner, repo, revision) VALUES ($1, $2, 1)
       ON CONFLICT (owner, repo) DO UPDATE SET revision = jumi_issue_work_state.revision + 1
       RETURNING revision`,
      [owner, repo]
    )
  );
  return Number(rows[0]?.revision ?? 0);
}

const ISSUE_WORK_WAIT_LIKE_PATTERNS = [
  `limit-wait:${ISSUE_WORK_OPEN_PR_LIMIT_NAME.replace(/[!%_]/g, (ch) => `!${ch}`)}:%`,
  `limit-wait:${ISSUE_WORK_NEW_ISSUE_LIMIT_NAME.replace(/[!%_]/g, (ch) => `!${ch}`)}:%`,
] as const;

async function pgWakeQueuedTx(tx: SqlClient, owner: string | null, repo: string | null, now: Date): Promise<number> {
  const nowIso = now.toISOString();
  const params: unknown[] = [nowIso];
  const filters = [
    `state = 'queued'`,
    `leased_until IS NOT NULL`,
    `leased_until > $1::timestamptz`,
    `(error LIKE $2 ESCAPE '!' OR error LIKE $3 ESCAPE '!')`,
  ];
  params.push(ISSUE_WORK_WAIT_LIKE_PATTERNS[0], ISSUE_WORK_WAIT_LIKE_PATTERNS[1]);
  if (owner != null && repo != null) {
    params.push(owner, repo);
    filters.push(`owner = $${params.length - 1}`, `repo = $${params.length}`);
  }
  const rows = asPgRows<{ id: unknown }>(
    await tx.unsafe(
      `UPDATE review_jobs SET leased_until = $1::timestamptz, updated_at = NOW()
       WHERE ${filters.join(" AND ")} RETURNING id`,
      params
    )
  );
  return rows.length;
}

export async function pgAdmitIssueWork(
  sql: SqlClient,
  input: IssueWorkAdmissionInput
): Promise<IssueWorkAdmissionResult> {
  const placeKey = placeKeyOf(input.jobId, input.jobKey);
  const nowMs = input.now.getTime();
  const nowIso = input.now.toISOString();
  try {
    const existingRows = asPgRows<{ place_key: unknown; owner: unknown; repo: unknown; job_id: unknown }>(
      await sql.unsafe(`SELECT place_key, owner, repo, job_id FROM jumi_issue_work_places WHERE place_key = $1`, [
        placeKey,
      ])
    );
    const existing = existingRows[0];
    if (existing && repoKey(String(existing.owner), String(existing.repo)) === repoKey(input.owner, input.repo)) {
      const jobId = existing.job_id == null ? null : Number(existing.job_id);
      const jobRows =
        jobId != null
          ? asPgRows<{ state: unknown }>(await sql.unsafe(`SELECT state FROM review_jobs WHERE id = $1`, [jobId]))
          : [];
      if (jobRows[0] == null || !isTerminalJobState(String(jobRows[0].state))) {
        const token = await pgIssueWorkWakeToken(sql, input.owner, input.repo);
        return {
          status: "admitted",
          reused: true,
          newPlace: false,
          countsAsNewIssue: true,
          wakeToken: token,
          openPrCount: 0,
          newIssueCount: 0,
        };
      }
    }

    for (let attempt = 0; attempt < 12; attempt++) {
      const beforeToken = await pgIssueWorkWakeToken(sql, input.owner, input.repo);
      const summary = await input.readOpenPulls();
      const outcome = await sql.begin(async (tx) => {
        await pgLockIssueWorkRepo(tx, input.owner, input.repo);
        const currentToken = `${await pgRepoRevision(tx, input.owner, input.repo)}:${await pgDeploymentRevision(tx)}`;
        if (currentToken !== beforeToken) return { status: "retry" as const };
        const stale = asPgRows<{ place_key: unknown }>(
          await tx.unsafe(
            `DELETE FROM jumi_issue_work_places p
             WHERE p.owner = $1 AND p.repo = $2
               AND EXISTS (
                 SELECT 1 FROM review_jobs r
                 WHERE r.id = p.job_id AND r.state NOT IN ('queued', 'leased')
               )
             RETURNING place_key`,
            [input.owner, input.repo]
          )
        );
        if (stale.length > 0) {
          await pgBumpRepoRevision(tx, input.owner, input.repo);
          await pgWakeQueuedTx(tx, input.owner, input.repo, input.now);
          return { status: "retry" as const };
        }
        const existingRowsTx = asPgRows<{ place_key: unknown }>(
          await tx.unsafe(`SELECT place_key FROM jumi_issue_work_places WHERE place_key = $1`, [placeKey])
        );
        if (existingRowsTx.length > 0) {
          const token = `${await pgRepoRevision(tx, input.owner, input.repo)}:${await pgDeploymentRevision(tx)}`;
          return {
            status: "admitted" as const,
            reused: true,
            newPlace: false,
            countsAsNewIssue: true,
            wakeToken: token,
            openPrCount: summary.openJumiPullCount,
            newIssueCount: 0,
          };
        }
        if (summary.existingIssueWork) {
          const token = `${await pgRepoRevision(tx, input.owner, input.repo)}:${await pgDeploymentRevision(tx)}`;
          return {
            status: "existing-work" as const,
            wakeToken: token,
            openPrCount: summary.openJumiPullCount,
          };
        }
        const placeRows = asPgRows<{ issue_number: unknown }>(
          await tx.unsafe(`SELECT issue_number FROM jumi_issue_work_places WHERE owner = $1 AND repo = $2`, [
            input.owner,
            input.repo,
          ])
        );
        const openIssues = new Set(summary.openJumiPullIssues ?? []);
        const placeCount = placeRows.filter((row) => {
          const issueNumber = row.issue_number == null ? null : Number(row.issue_number);
          return issueNumber == null || !openIssues.has(issueNumber);
        }).length;
        const openPrCount = summary.openJumiPullCount + placeCount;
        const windowStartIso = new Date(nowMs - ISSUE_WORK_WINDOW_MS).toISOString();
        const startRows = asPgRows<{
          id: unknown;
          job_id: unknown;
          job_key: unknown;
          started_at: unknown;
          owner: unknown;
          repo: unknown;
          new_issue_start: unknown;
        }>(
          await tx.unsafe(
            `SELECT r.id, r.job_id, r.job_key, r.started_at, r.owner, r.repo, r.new_issue_start
             FROM jumi_model_runs r
             WHERE r.kind = 'implement' AND r.started_at > $3::timestamptz
               AND ((lower(r.owner) = lower($1) AND lower(r.repo) = lower($2))
                 OR (r.owner IS NULL AND r.repo IS NULL
                   AND starts_with(lower(r.job_key), lower('implement:' || $1 || '/' || $2 || '#'))))
               AND NOT EXISTS (
                 SELECT 1 FROM jumi_model_runs e
                 WHERE e.kind = 'implement'
                   AND ((r.job_id IS NOT NULL AND e.job_id = r.job_id)
                     OR (r.job_id IS NULL AND e.job_id IS NULL AND e.job_key = r.job_key))
                   AND (e.started_at < r.started_at OR (e.started_at = r.started_at AND e.id < r.id))
               )`,
            [input.owner, input.repo, windowStartIso]
          )
        );
        const derivedStarts = deriveNewIssueStartTimes(
          startRows.map((row) => ({
            id: Number(row.id),
            jobId: row.job_id == null ? null : Number(row.job_id),
            jobKey: String(row.job_key),
            kind: "implement",
            startedAt: pgTimeMs(row.started_at),
            owner: typeof row.owner === "string" ? row.owner : null,
            repo: typeof row.repo === "string" ? row.repo : null,
            newIssueStart: row.new_issue_start === true || row.new_issue_start === "t",
          })),
          input.owner,
          input.repo,
          nowMs
        );
        const pendingRows = asPgRows<{ created_at: unknown }>(
          await tx.unsafe(
            `SELECT p.created_at FROM jumi_issue_work_places p
             WHERE p.owner = $1 AND p.repo = $2
               AND p.created_at > $3::timestamptz
               AND NOT EXISTS (
                 SELECT 1 FROM jumi_model_runs r
                 WHERE (p.job_id IS NOT NULL AND r.job_id = p.job_id)
                    OR (p.job_id IS NULL AND r.job_key = p.job_key)
               )`,
            [input.owner, input.repo, windowStartIso]
          )
        );
        const starts = [
          ...derivedStarts,
          ...pendingRows.map((row) => pgTimeMs(row.created_at)).filter((time) => Number.isFinite(time)),
        ].sort((a, b) => a - b);
        const newIssueCount = starts.length;
        const openLimit = input.limits.maxOpenPrs;
        const newLimit = input.limits.maxNewIssuesPerDay;
        const openDue =
          openLimit != null && openPrCount >= openLimit ? nowMs + ISSUE_WORK_OPEN_PR_FALLBACK_MS : undefined;
        const newDue =
          newLimit != null ? windowDueAt(starts, newLimit, nowMs, ISSUE_WORK_OPEN_PR_FALLBACK_MS) : undefined;
        const repoWait = pickRepoWait(
          { blocked: openDue !== undefined, limit: openLimit ?? 0, dueAt: openDue ?? nowMs },
          { blocked: newDue !== undefined, limit: newLimit ?? 0, dueAt: newDue ?? nowMs }
        );
        const token = `${await pgRepoRevision(tx, input.owner, input.repo)}:${await pgDeploymentRevision(tx)}`;
        if (repoWait) {
          return {
            status: "wait" as const,
            ...repoWait,
            wakeToken: token,
            openPrCount,
            newIssueCount,
          };
        }
        const limit = input.modelRunLimit != null && input.modelRunLimit > 0 ? input.modelRunLimit : null;
        if (limit != null) {
          const globalWindowStartIso = new Date(nowMs - MODEL_RUN_WINDOW_MS).toISOString();
          const countRows = asPgRows<{ n: unknown }>(
            await tx.unsafe(`SELECT COUNT(*)::bigint AS n FROM jumi_model_runs WHERE started_at > $1::timestamptz`, [
              globalWindowStartIso,
            ])
          );
          const count = Number(countRows[0]?.n ?? 0);
          if (count >= limit) {
            const dueRows = asPgRows<{ started_at: unknown }>(
              await tx.unsafe(
                `SELECT started_at FROM jumi_model_runs
                 WHERE started_at > $1::timestamptz
                 ORDER BY started_at ASC, id ASC OFFSET $2 LIMIT 1`,
                [globalWindowStartIso, count - limit]
              )
            );
            const dueMs = pgTimeMs(dueRows[0]?.started_at);
            return {
              status: "wait" as const,
              limitName: "MAX_MODEL_RUNS_PER_24H",
              limit,
              dueAtMs: Number.isFinite(dueMs) ? dueMs + MODEL_RUN_WINDOW_MS : nowMs + MODEL_RUN_WINDOW_MS,
              openPrCount,
              newIssueCount,
            };
          }
        }
        await tx.unsafe(
          `INSERT INTO jumi_issue_work_places (place_key, job_id, job_key, owner, repo, issue_number, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)
           ON CONFLICT (place_key) DO NOTHING`,
          [placeKey, input.jobId, input.jobKey, input.owner, input.repo, input.issueNumber, nowIso]
        );
        const revision = await pgBumpRepoRevision(tx, input.owner, input.repo);
        const deployRevision = await pgDeploymentRevision(tx);
        return {
          status: "admitted" as const,
          reused: false,
          newPlace: true,
          countsAsNewIssue: true,
          wakeToken: `${revision}:${deployRevision}`,
          openPrCount,
          newIssueCount,
        };
      });
      if (outcome.status !== "retry") return outcome;
    }
    throw new Error(
      `issue work admission for ${input.owner}/${input.repo} did not settle after repeated place changes`
    );
  } catch (err) {
    if (isIssueWorkReadError(err)) throw err;
    wrapSqlError(err);
  }
}

export async function pgWakeIssueWorkWaiters(
  sql: SqlClient,
  owner: string,
  repo: string,
  now = new Date()
): Promise<number> {
  try {
    return await sql.begin(async (tx) => {
      await pgLockIssueWorkRepo(tx, owner, repo);
      await pgBumpRepoRevision(tx, owner, repo);
      return pgWakeQueuedTx(tx, owner, repo, now);
    });
  } catch (err) {
    wrapSqlError(err);
  }
}

export async function pgMarkIssueWorkPrOpened(
  sql: SqlClient,
  input: { jobId: number | null; jobKey: string }
): Promise<boolean> {
  const key = placeKeyOf(input.jobId, input.jobKey);
  try {
    const rows = asPgRows<{ owner: unknown; repo: unknown }>(
      await sql.unsafe(`SELECT owner, repo FROM jumi_issue_work_places WHERE place_key = $1`, [key])
    );
    const place = rows[0];
    if (!place) return false;
    const owner = String(place.owner);
    const repo = String(place.repo);
    return await sql.begin(async (tx) => {
      await pgLockIssueWorkRepo(tx, owner, repo);
      const deleted = asPgRows<{ place_key: unknown }>(
        await tx.unsafe(`DELETE FROM jumi_issue_work_places WHERE place_key = $1 RETURNING place_key`, [key])
      );
      if (deleted.length === 0) return false;
      await pgBumpRepoRevision(tx, owner, repo);
      return true;
    });
  } catch (err) {
    wrapSqlError(err);
  }
}

export async function pgLockIssueWorkBeforeCancelTx(
  tx: SqlClient,
  owner: string,
  repo: string,
  affected: ReadonlyArray<{ kind: unknown }>
): Promise<void> {
  if (affected.some((row) => String(row.kind) === "implement")) await pgLockIssueWorkRepo(tx, owner, repo);
}

/** Release terminal implement rows' places under the repo lock and wake waiters once per repository. */
async function pgReleaseTerminalImplementPlacesTx(
  tx: SqlClient,
  input: {
    rows: ReadonlyArray<{ jobId: number | null; jobKey: string; owner: string; repo: string }>;
    now?: IssueWorkNow;
  }
): Promise<IssueWorkReleaseResult> {
  const groups = new Map<
    string,
    { owner: string; repo: string; jobs: Array<{ jobId: number | null; jobKey: string }> }
  >();
  for (const row of input.rows) {
    if (!row.owner || !row.repo) continue;
    const key = repoKey(row.owner, row.repo);
    const group = groups.get(key) ?? { owner: row.owner, repo: row.repo, jobs: [] };
    group.jobs.push({ jobId: row.jobId, jobKey: row.jobKey });
    groups.set(key, group);
  }
  const resolvedNow = input.now !== undefined ? resolveIssueWorkNow(input.now) : undefined;
  let released = false;
  let woken = 0;
  for (const key of [...groups.keys()].sort()) {
    const group = groups.get(key)!;
    await pgLockIssueWorkRepo(tx, group.owner, group.repo);
    const result = await pgReleaseIssueWorkPlacesForJobsTx(tx, {
      owner: group.owner,
      repo: group.repo,
      jobs: group.jobs,
      ...(resolvedNow ? { now: resolvedNow } : {}),
    });
    if (result.released) released = true;
    woken += result.woken;
  }
  return { released, woken };
}

/** Release each job's place (if any) under the repo lock and wake its waiters once when anything released. */
async function pgReleaseIssueWorkPlacesForJobsTx(
  tx: SqlClient,
  input: {
    owner: string;
    repo: string;
    jobs: ReadonlyArray<{ jobId: number | null; jobKey: string }>;
    now?: IssueWorkNow;
  }
): Promise<IssueWorkReleaseResult> {
  let released = false;
  for (const job of input.jobs) {
    const deleted = asPgRows<{ place_key: unknown }>(
      await tx.unsafe(`DELETE FROM jumi_issue_work_places WHERE place_key = $1 RETURNING place_key`, [
        placeKeyOf(job.jobId, job.jobKey),
      ])
    );
    if (deleted.length > 0) released = true;
  }
  if (!released) return { released: false, woken: 0 };
  await pgBumpRepoRevision(tx, input.owner, input.repo);
  const woken = await pgWakeQueuedTx(tx, input.owner, input.repo, resolveIssueWorkNow(input.now));
  return { released: true, woken };
}

/** Release places of queued implement rows cancelled in the caller's transaction. */
export async function pgReleaseCancelledImplementPlacesTx(
  tx: SqlClient,
  input: {
    owner: string;
    repo: string;
    rows: ReadonlyArray<{ id: unknown; job_key: unknown; kind: unknown; state: unknown }>;
    now?: IssueWorkNow;
  }
): Promise<IssueWorkReleaseResult> {
  const jobs = input.rows
    .filter((row) => String(row.kind) === "implement" && String(row.state) === "cancelled")
    .map((row) => ({ jobId: Number(row.id), jobKey: String(row.job_key) }));
  if (jobs.length === 0) return { released: false, woken: 0 };
  return pgReleaseIssueWorkPlacesForJobsTx(tx, {
    owner: input.owner,
    repo: input.repo,
    jobs,
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
}

async function pgReleaseIssueWorkPlaceImpl(
  sql: SqlClient,
  input: { jobId: number | null; jobKey: string; now?: IssueWorkNow },
  onlyWhenNoModelStart: boolean
): Promise<IssueWorkReleaseResult> {
  const key = placeKeyOf(input.jobId, input.jobKey);
  try {
    const outer = asPgRows<{ owner: unknown; repo: unknown }>(
      await sql.unsafe(`SELECT owner, repo FROM jumi_issue_work_places WHERE place_key = $1`, [key])
    );
    if (!outer[0]) return { released: false, woken: 0 };
    const lockOwner = String(outer[0].owner);
    const lockRepo = String(outer[0].repo);
    return await sql.begin(async (tx) => {
      await pgLockIssueWorkRepo(tx, lockOwner, lockRepo);
      const rows = asPgRows<{ owner: unknown; repo: unknown; job_id: unknown; job_key: unknown }>(
        await tx.unsafe(
          `SELECT owner, repo, job_id, job_key FROM jumi_issue_work_places WHERE place_key = $1 FOR UPDATE`,
          [key]
        )
      );
      const place = rows[0];
      if (!place) return { released: false, woken: 0 };
      const owner = String(place.owner);
      const repo = String(place.repo);
      if (onlyWhenNoModelStart) {
        const jobId = place.job_id == null ? null : Number(place.job_id);
        const runRows =
          jobId != null
            ? asPgRows<{ id: unknown }>(
                await tx.unsafe(`SELECT id FROM jumi_model_runs WHERE job_id = $1 LIMIT 1`, [jobId])
              )
            : asPgRows<{ id: unknown }>(
                await tx.unsafe(`SELECT id FROM jumi_model_runs WHERE job_key = $1 LIMIT 1`, [String(place.job_key)])
              );
        if (runRows.length > 0) return { released: false, woken: 0 };
      }
      const deleted = asPgRows<{ place_key: unknown }>(
        await tx.unsafe(`DELETE FROM jumi_issue_work_places WHERE place_key = $1 RETURNING place_key`, [key])
      );
      if (deleted.length === 0) return { released: false, woken: 0 };
      await pgBumpRepoRevision(tx, owner, repo);
      const woken = await pgWakeQueuedTx(tx, owner, repo, resolveIssueWorkNow(input.now));
      return { released: true, woken };
    });
  } catch (err) {
    wrapSqlError(err);
  }
}

export function pgReleaseIssueWorkPlace(
  sql: SqlClient,
  input: { jobId: number | null; jobKey: string; now?: IssueWorkNow }
): Promise<IssueWorkReleaseResult> {
  return pgReleaseIssueWorkPlaceImpl(sql, input, false);
}

export function pgReleaseIssueWorkPlaceIfNoModelStart(
  sql: SqlClient,
  input: { jobId: number | null; jobKey: string; now?: IssueWorkNow }
): Promise<IssueWorkReleaseResult> {
  return pgReleaseIssueWorkPlaceImpl(sql, input, true);
}

export async function pgSyncIssueWorkDeploymentLimits(
  sql: SqlClient,
  limits: { maxOpenPrsPerRepo: number | null; maxNewIssuesPerDay: number | null },
  now: IssueWorkNow = new Date()
): Promise<IssueWorkSyncResult> {
  try {
    return await sql.begin(async (tx) => {
      await pgLockIssueWorkDeployment(tx);
      const rows = asPgRows<{ max_open_prs: unknown; max_new_issues_per_day: unknown }>(
        await tx.unsafe(
          `SELECT max_open_prs, max_new_issues_per_day FROM jumi_issue_work_deployment WHERE id = 1 FOR UPDATE`
        )
      );
      const existing = rows[0];
      if (!existing) {
        await tx.unsafe(
          `INSERT INTO jumi_issue_work_deployment (id, max_open_prs, max_new_issues_per_day, revision)
           VALUES (1, $1, $2, 0)`,
          [limits.maxOpenPrsPerRepo, limits.maxNewIssuesPerDay]
        );
        return { changed: false, woken: 0 };
      }
      const prevOpen = existing.max_open_prs == null ? null : Number(existing.max_open_prs);
      const prevNew = existing.max_new_issues_per_day == null ? null : Number(existing.max_new_issues_per_day);
      if (prevOpen === limits.maxOpenPrsPerRepo && prevNew === limits.maxNewIssuesPerDay) {
        return { changed: false, woken: 0 };
      }
      await tx.unsafe(
        `UPDATE jumi_issue_work_deployment
         SET max_open_prs = $1, max_new_issues_per_day = $2, revision = revision + 1, updated_at = NOW()
         WHERE id = 1`,
        [limits.maxOpenPrsPerRepo, limits.maxNewIssuesPerDay]
      );
      const woken = await pgWakeQueuedTx(tx, null, null, resolveIssueWorkNow(now));
      return { changed: true, woken };
    });
  } catch (err) {
    wrapSqlError(err);
  }
}
