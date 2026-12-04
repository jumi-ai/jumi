/**
 * Durable per-run usage ledger.
 *
 * In-process Prometheus counters (`ai_tokens_total`, `jumi_jobs_completed_total`,
 * `jumi_jobs_reclaimed_total`, `jumi_jobs_reclaimed_leased_seconds_total`,
 * `jumi_job_duration_seconds_*`, `jumi_opencode_exits_total`,
 * `jumi_opencode_runner_exits_total`, `jumi_opencode_runner_quota_reset_seconds`)
 * die with the pod that recorded them, so a one-Job-per-ledger-row world cannot rely on them.
 * This module stores one row per (runner spawn, model) in Postgres (`jumi_run_usage`):
 * runner, model, token counts, exit class, start time, end time. A multi-model
 * spawn writes one row per model; the rows share an `attempt_id` so exit and
 * duration metrics count the attempt once while token sums stay per row. One job
 * row can own many run rows because a job can hop runners.
 *
 * Recording happens at exactly one choke point: `withLedgerRunUsage` wraps the
 * base engine inside `withEngineChain`, so every `opencode` / `claude` / `agy` /
 * `codex` spawn is captured without touching the four harness files. Token
 * attribution comes from diffing the in-process counters around the spawn, so
 * the harness (`source`) and model labels always match what the spawn recorded.
 * The router renders the same metric names from these rows; engine/worker pods
 * must not export the same names or totals double (see README).
 *
 * A pod that dies outright writes no usage for the run it was in. Accepted and
 * documented in README: those tokens are lost, and the job is reclaimed.
 */

import { agentInstance } from "./agent_instance.ts";
import {
  classifyOpenCodeExit,
  classifyRunnerOutcome,
  classifyThrownRunnerOutcome,
  DURATION_BUCKETS_SECONDS,
  JOB_RESULTS,
  OPENCODE_EXIT_CLASSES,
  type OpenCodeExitClass,
  RUN_KINDS,
  RUNNER_EXIT_OUTCOMES,
  type RunnerExitOutcome,
} from "./control_metrics.ts";
import { type Engine, EngineFailedError, type EngineResult, resolveQuotaResetAtMs } from "./engine.ts";
import type { JobKind, ReviewJobState } from "./review_jobs.ts";
import {
  diffTokenMetrics,
  type ModelTokenUsage,
  normalizeOpenCodeModel,
  snapshotTokenMetrics,
  TOKEN_TYPES,
  type TokenType,
} from "./token_metrics.ts";

export const RUN_USAGE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS jumi_run_usage (
  id BIGSERIAL PRIMARY KEY,
  job_id BIGINT NULL,
  job_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  runner TEXT NOT NULL,
  model TEXT NOT NULL,
  agent_instance TEXT NOT NULL,
  tokens_input BIGINT NOT NULL DEFAULT 0,
  tokens_cache_read BIGINT NOT NULL DEFAULT 0,
  tokens_output BIGINT NOT NULL DEFAULT 0,
  tokens_cache_write BIGINT NOT NULL DEFAULT 0,
  tokens_reasoning BIGINT NOT NULL DEFAULT 0,
  sessions BIGINT NOT NULL DEFAULT 0,
  exit_class TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ NOT NULL,
  duration_seconds DOUBLE PRECISION NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS jumi_run_usage_job_key
  ON jumi_run_usage (job_key);

CREATE INDEX IF NOT EXISTS jumi_run_usage_kind_exit
  ON jumi_run_usage (kind, exit_class);

ALTER TABLE jumi_run_usage ADD COLUMN IF NOT EXISTS clone_seconds DOUBLE PRECISION NULL;
ALTER TABLE jumi_run_usage ADD COLUMN IF NOT EXISTS build_seconds DOUBLE PRECISION NULL;
ALTER TABLE jumi_run_usage ADD COLUMN IF NOT EXISTS runner_outcome TEXT NOT NULL DEFAULT 'incomplete';
ALTER TABLE jumi_run_usage ADD COLUMN IF NOT EXISTS quota_reset_at TIMESTAMPTZ NULL;

ALTER TABLE jumi_run_usage ADD COLUMN IF NOT EXISTS attempt_id TEXT NULL;

CREATE INDEX IF NOT EXISTS jumi_run_usage_attempt
  ON jumi_run_usage (attempt_id);

-- Pre-upgrade rows were written before runner_outcome existed and defaulted to
-- 'incomplete'. Backfill from the exit class they already carry, which holds
-- exactly the outcome set minus provider_down/policy (both writers use
-- classifyOpenCodeExit / classifyThrown). Provider outages and policy refusals
-- stay 'incomplete': they are unknowable for history and match the legacy series.
UPDATE jumi_run_usage
  SET runner_outcome = exit_class
  WHERE runner_outcome = 'incomplete'
    AND exit_class IN ('ok', '143', 'timeout', 'infra', 'auth', 'quota');
`;

/** One per-(run, model) ledger row. Multi-model runs write one row per model. */
export interface NewRunUsageRow {
  /**
   * Shared identity for every row one runner spawn writes. Exit and duration
   * metrics count each attempt once; token and session sums stay per row.
   * Null/undefined means a legacy row written before identities existed:
   * each such row counts as its own attempt.
   */
  attemptId?: string | null;
  jobId: number | null;
  jobKey: string;
  kind: JobKind;
  runner: string;
  model: string;
  agentInstance: string;
  tokensInput: number;
  tokensCacheRead: number;
  tokensOutput: number;
  tokensCacheWrite: number;
  tokensReasoning: number;
  sessions: number;
  exitClass: OpenCodeExitClass;
  /** Per-runner outcome: the exit class, with provider outages split out as `provider_down` and policy refusals as `policy`. */
  runnerOutcome: RunnerExitOutcome;
  /** Last quota reset the provider stated for this run, if any. */
  quotaResetAt: Date | null;
  startedAt: Date;
  endedAt: Date;
  durationSeconds: number;
  /** Full-clone seconds for one-shot jobs (no shared cache). Long-running leaves this undefined. */
  cloneSeconds?: number | null;
  /** Reserved build seconds. No writer yet, so this stays null. */
  buildSeconds?: number | null;
}

interface RunUsageContext {
  jobId: number | null;
  jobKey: string;
  kind: JobKind;
  /** Full-clone seconds measured by the one-shot runner. Undefined on long-running. */
  cloneSeconds?: number | null;
  /** Reserved build seconds. No writer yet, so this stays null. */
  buildSeconds?: number | null;
}

export interface RunUsageRecording {
  context: RunUsageContext;
  recordRunUsageRows(rows: NewRunUsageRow[]): Promise<void>;
}

let activeRecording: RunUsageRecording | undefined;

/**
 * Ambient recorder for the job currently leased by this process. Engine and
 * worker ticks set it for the duration of one tick (single-flight: both tick
 * loops await each job before leasing the next). Unset in tests and in
 * ledger-less local/dev mode, where recording is a no-op.
 */
export function setActiveRunUsageRecording(recording: RunUsageRecording | undefined): void {
  activeRecording = recording;
}

export function resetActiveRunUsageRecordingForTests(): void {
  activeRecording = undefined;
}

/**
 * One-shot jobs measure their full clone before the
 * first engine spawn. The tick already installed its ambient recorder by then,
 * so patch its context in place: later spawns carry the cost in their ledger
 * rows. Long-running ticks never call this and keep undefined timings.
 */
export function patchActiveRunUsageTiming(timing: {
  cloneSeconds?: number | null;
  buildSeconds?: number | null;
}): void {
  if (!activeRecording) return;
  activeRecording.context = {
    ...activeRecording.context,
    ...(timing.cloneSeconds != null ? { cloneSeconds: timing.cloneSeconds } : {}),
    ...(timing.buildSeconds != null ? { buildSeconds: timing.buildSeconds } : {}),
  };
}

function escapeLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
}

function classifyThrown(err: unknown): OpenCodeExitClass {
  if (err instanceof EngineFailedError) {
    if (err.quota != null) return "quota";
    if (err.auth) return "auth";
    if (err.infra) return "infra";
    return "incomplete";
  }
  return "incomplete";
}

function toResetDate(atMs: number | undefined): Date | null {
  return typeof atMs === "number" && Number.isFinite(atMs) ? new Date(atMs) : null;
}

function fallbackModelFor(source: string, model: string | undefined): string {
  const raw = (model ?? "").trim() || "unknown";
  return source === "opencode" ? normalizeOpenCodeModel(raw) : raw;
}

function toRow(
  context: RunUsageContext,
  opts: { source: string; model: string; usage: ModelTokenUsage | undefined; sessions: number },
  exitClass: OpenCodeExitClass,
  runnerOutcome: RunnerExitOutcome,
  quotaResetAt: Date | null,
  startedAt: Date,
  endedAt: Date,
  durationSeconds: number,
  attemptId: string | null
): NewRunUsageRow {
  const tokens: Record<TokenType, number> = {
    input: 0,
    cached_input: 0,
    output: 0,
    cache_write: 0,
    reasoning: 0,
  };
  const modelUsage = opts.usage?.get(opts.model);
  if (modelUsage) {
    for (const tokenType of TOKEN_TYPES) tokens[tokenType] = Math.max(0, Math.floor(modelUsage[tokenType] || 0));
  }
  return {
    attemptId,
    jobId: context.jobId,
    jobKey: context.jobKey,
    kind: context.kind,
    runner: opts.source,
    model: opts.model,
    agentInstance: agentInstance(),
    tokensInput: tokens.input,
    tokensCacheRead: tokens.cached_input,
    tokensOutput: tokens.output,
    tokensCacheWrite: tokens.cache_write,
    tokensReasoning: tokens.reasoning,
    sessions: Math.max(0, Math.floor(opts.sessions)),
    exitClass,
    runnerOutcome,
    quotaResetAt,
    startedAt,
    endedAt,
    durationSeconds,
    ...(context.cloneSeconds != null ? { cloneSeconds: context.cloneSeconds } : {}),
    ...(context.buildSeconds != null ? { buildSeconds: context.buildSeconds } : {}),
  };
}

/**
 * Wrap the base engine so every spawn writes its ledger rows before the caller
 * observes the result. A failed write never fails the job: it is swallowed.
 * Lease-lost (aborted) runs still write their token/session cells with exit
 * class `incomplete` and the measured wall-clock duration: every harness
 * records usage before its abort check, so skipping them would systematically
 * undercount `ai_tokens_total`/`ai_sessions` versus the old exporter
 * (long-running engine, heartbeat loss, shutdown race). Only the pod-dies-
 * outright case loses tokens, and runs with no token/session delta write
 * nothing. Note: a deferred quota SIGTERM (a hop is coming) is recorded here
 * with its pre-hop class, while the in-process counter takes the hopped
 * `quota` class in the fallback. Counts and durations still match; only that
 * rare class label differs.
 */
export function withLedgerRunUsage(engine: Engine): Engine {
  return async (opts) => {
    const recording = activeRecording;
    if (!recording) return engine(opts);
    const source = (opts.type ?? "opencode").trim() || "opencode";
    // Catalog entry name when the spawn came through a named chain, else the
    // harness type. Two entries may share type and model and differ only in
    // credential, so the name is what keeps API-billed and
    // subscription-billed runs countable separately.
    const runnerLabel = opts.runnerName?.trim() ? opts.runnerName.trim() : source;
    const before = snapshotTokenMetrics();
    const startedAt = new Date();
    const startMs = Date.now();
    let result: EngineResult | undefined;
    let thrown: unknown;
    try {
      result = await engine(opts);
    } catch (err) {
      thrown = err;
    }
    try {
      const aborted = Boolean(opts.abortSignal?.aborted);
      const after = snapshotTokenMetrics();
      const deltas = diffTokenMetrics(before, after);
      const endedAt = new Date();
      const durationSeconds = Math.max(0, (Date.now() - startMs) / 1000);
      // Lease lost: tokens were already recorded in-process before the harness
      // abort check, so the ledger must keep them. Attribute the run as
      // `incomplete`; a run with no delta writes nothing.
      if (!(aborted && deltas.length === 0)) {
        const exitClass: OpenCodeExitClass = aborted
          ? "incomplete"
          : result
            ? classifyOpenCodeExit(result)
            : classifyThrown(thrown);
        const runnerOutcome: RunnerExitOutcome = aborted
          ? "incomplete"
          : result
            ? classifyRunnerOutcome(result)
            : classifyThrownRunnerOutcome(thrown);
        const quotaResetAt = !aborted && result?.quota != null ? toResetDate(resolveQuotaResetAtMs(result)) : null;
        const attemptId = newAttemptId();
        const rows =
          deltas.length > 0
            ? deltas.map((delta) =>
                toRow(
                  recording.context,
                  { source: runnerLabel, model: delta.model, usage: mergeUsage(deltas), sessions: delta.sessions },
                  exitClass,
                  runnerOutcome,
                  quotaResetAt,
                  startedAt,
                  endedAt,
                  durationSeconds,
                  attemptId
                )
              )
            : [
                toRow(
                  recording.context,
                  { source: runnerLabel, model: fallbackModelFor(source, opts.model), usage: undefined, sessions: 0 },
                  exitClass,
                  runnerOutcome,
                  quotaResetAt,
                  startedAt,
                  endedAt,
                  durationSeconds,
                  attemptId
                ),
              ];
        await recording.recordRunUsageRows(rows);
      }
    } catch {
      // Fail-open: a metric write must not fail the job.
    }
    if (thrown !== undefined) throw thrown;
    return result as EngineResult;
  };
}

function mergeUsage(deltas: Array<{ model: string; tokens: Record<TokenType, number> }>): ModelTokenUsage {
  const usage: ModelTokenUsage = new Map();
  for (const delta of deltas) usage.set(delta.model, delta.tokens);
  return usage;
}

/** One identity per runner spawn, shared by every row the spawn writes. */
function newAttemptId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (typeof uuid === "string" && uuid.length > 0) return uuid;
  return `${Date.now().toString(36)}-${Math.floor(Math.random() * 2 ** 32).toString(36)}`;
}

export interface TokenTotalRow {
  agentInstance: string;
  source: string;
  model: string;
  tokenType: TokenType;
  value: number;
}

export interface SessionTotalRow {
  agentInstance: string;
  source: string;
  model: string;
  value: number;
}

export interface ExitCountRow {
  kind: string;
  exitClass: string;
  count: number;
}

/** Ledger run counts by (kind, runner, outcome), with provider outages split out. */
export interface RunnerExitCountRow {
  kind: string;
  runner: string;
  outcome: string;
  count: number;
}

/** Latest quota reset a runner's provider stated, unix seconds. */
export interface RunnerQuotaResetRow {
  runner: string;
  resetAtSeconds: number;
}

export interface DurationRow {
  kind: string;
  exitClass: string;
  durationSeconds: number;
}

/** Ledger slice the router renderer needs. `ReviewJobStore` satisfies this. */
export interface RunUsageLedger {
  countByKindState(): Promise<Record<JobKind, Record<ReviewJobState, number>>>;
  getRunUsageTokenTotals(): Promise<TokenTotalRow[]>;
  getRunUsageSessionTotals(): Promise<SessionTotalRow[]>;
  getRunExitCounts(): Promise<ExitCountRow[]>;
  getRunRunnerExitCounts(): Promise<RunnerExitCountRow[]>;
  getRunnerQuotaResets(): Promise<RunnerQuotaResetRow[]>;
  getRunDurations(): Promise<DurationRow[]>;
  getReviewSuggestionTotals(): Promise<
    Array<{ runner: string; forge: string; posted: number; dropped: number; addressed: number; reviews: number }>
  >;
  getReviewFindingTotals(): Promise<
    Array<{ runner: string; forge: string; severity: string; outcome: string; count: number }>
  >;
  getJobReclaimTotals(): Promise<Array<{ kind: string; reason: string; count: number; leasedSeconds: number }>>;
}

/** Bounded reclaim reasons for the durable `jumi_jobs_reclaimed_*` series. */
const JOB_RECLAIM_REASONS = ["lease_expired_requeued", "lease_expired_exhausted", "shutdown_released"] as const;

function tokenSeriesLabels(agent: string, source: string, model: string, tokenType?: TokenType): string {
  const parts = [
    `agent_instance="${escapeLabel(agent)}"`,
    `source="${escapeLabel(source)}"`,
    'profile="default"',
    `model="${escapeLabel(model)}"`,
  ];
  if (tokenType) parts.push(`token_type="${escapeLabel(tokenType)}"`);
  return parts.join(",");
}

/**
 * Router-side `/metrics` for everything the ledger owns. Same metric names as
 * the old in-process exports; label sets are preserved (`agent_instance` is
 * the value recorded at run time, so `jumi` and `jumi-worker` rows coexist;
 * `profile` is always `default`; the duration `result` label carries the exit
 * class, matching the historical in-process histogram naming).
 */
export async function renderLedgerMetrics(store: RunUsageLedger): Promise<string> {
  const [
    counts,
    tokenTotals,
    sessionTotals,
    exitCounts,
    runnerExitCounts,
    quotaResets,
    durations,
    suggestionTotals,
    findingTotals,
    reclaimTotals,
  ] = await Promise.all([
    store.countByKindState(),
    store.getRunUsageTokenTotals(),
    store.getRunUsageSessionTotals(),
    store.getRunExitCounts(),
    store.getRunRunnerExitCounts(),
    store.getRunnerQuotaResets(),
    store.getRunDurations(),
    store.getReviewSuggestionTotals(),
    store.getReviewFindingTotals(),
    store.getJobReclaimTotals(),
  ]);
  const lines: string[] = [
    "# HELP ai_tokens_total Cumulative AI tokens recorded in the ledger",
    "# TYPE ai_tokens_total counter",
  ];
  const sortedTokens = [...tokenTotals].sort((a, b) =>
    `${a.agentInstance}\0${a.source}\0${a.model}\0${a.tokenType}`.localeCompare(
      `${b.agentInstance}\0${b.source}\0${b.model}\0${b.tokenType}`
    )
  );
  for (const row of sortedTokens) {
    lines.push(
      `ai_tokens_total{${tokenSeriesLabels(row.agentInstance, row.source, row.model, row.tokenType)}} ${row.value}`
    );
  }

  lines.push("# HELP ai_tokens Ledger token totals by series");
  lines.push("# TYPE ai_tokens gauge");
  for (const row of sortedTokens) {
    lines.push(`ai_tokens{${tokenSeriesLabels(row.agentInstance, row.source, row.model, row.tokenType)}} ${row.value}`);
  }

  lines.push("# HELP ai_sessions Sessions recorded in the ledger");
  lines.push("# TYPE ai_sessions counter");
  const sortedSessions = [...sessionTotals].sort((a, b) =>
    `${a.agentInstance}\0${a.source}\0${a.model}`.localeCompare(`${b.agentInstance}\0${b.source}\0${b.model}`)
  );
  for (const row of sortedSessions) {
    lines.push(`ai_sessions{${tokenSeriesLabels(row.agentInstance, row.source, row.model)}} ${row.value}`);
  }

  lines.push("# HELP jumi_jobs_completed_total Jobs completed (terminal ledger rows)");
  lines.push("# TYPE jumi_jobs_completed_total counter");
  for (const kind of RUN_KINDS) {
    for (const result of JOB_RESULTS) {
      const value = counts[kind]?.[result as ReviewJobState] ?? 0;
      lines.push(`jumi_jobs_completed_total{kind="${kind}",result="${result}"} ${value}`);
    }
  }

  const exitByKey = new Map(exitCounts.map((row) => [`${row.kind}\0${row.exitClass}`, row.count]));
  const durationByKey = new Map<string, number[]>();
  for (const row of durations) {
    const key = `${row.kind}\0${row.exitClass}`;
    const list = durationByKey.get(key) ?? [];
    list.push(row.durationSeconds);
    durationByKey.set(key, list);
  }

  lines.push("# HELP jumi_job_duration_seconds Engine run duration in seconds (ledger)");
  lines.push("# TYPE jumi_job_duration_seconds histogram");
  for (const key of [...durationByKey.keys()].sort((a, b) => a.localeCompare(b))) {
    const [kind, exitClass] = key.split("\0") as [string, string];
    const values = durationByKey.get(key) ?? [];
    const labels = `kind="${escapeLabel(kind)}",result="${escapeLabel(exitClass)}"`;
    let cumulative = 0;
    const sorted = [...values].sort((a, b) => a - b);
    for (const le of DURATION_BUCKETS_SECONDS) {
      while (cumulative < sorted.length && (sorted[cumulative] as number) <= le) cumulative++;
      lines.push(`jumi_job_duration_seconds_bucket{${labels},le="${le}"} ${cumulative}`);
    }
    lines.push(`jumi_job_duration_seconds_bucket{${labels},le="+Inf"} ${values.length}`);
    const sum = values.reduce((total, value) => total + value, 0);
    lines.push(`jumi_job_duration_seconds_sum{${labels}} ${sum}`);
    lines.push(`jumi_job_duration_seconds_count{${labels}} ${values.length}`);
  }

  lines.push("# HELP jumi_opencode_exits_total Engine exits by kind and class (ledger)");
  lines.push("# TYPE jumi_opencode_exits_total counter");
  for (const kind of RUN_KINDS) {
    for (const exitClass of OPENCODE_EXIT_CLASSES) {
      const value = exitByKey.get(`${kind}\0${exitClass}`) ?? 0;
      lines.push(`jumi_opencode_exits_total{kind="${kind}",class="${exitClass}"} ${value}`);
    }
  }

  const runnerExitByKey = new Map(
    runnerExitCounts.map((row) => [`${row.kind}\0${row.runner}\0${row.outcome}`, row.count])
  );
  const runnerNames = [
    ...new Set([...runnerExitCounts.map((row) => row.runner), ...quotaResets.map((row) => row.runner)]),
  ].sort((a, b) => a.localeCompare(b));
  const resetByRunner = new Map(quotaResets.map((row) => [row.runner, row.resetAtSeconds]));
  lines.push("# HELP jumi_opencode_runner_exits_total Engine exits by kind, runner, and outcome (ledger)");
  lines.push("# TYPE jumi_opencode_runner_exits_total counter");
  for (const kind of RUN_KINDS) {
    for (const runner of runnerNames) {
      for (const outcome of RUNNER_EXIT_OUTCOMES) {
        const value = runnerExitByKey.get(`${kind}\0${runner}\0${outcome}`) ?? 0;
        lines.push(
          `jumi_opencode_runner_exits_total{kind="${kind}",runner="${escapeLabel(runner)}",outcome="${outcome}"} ${value}`
        );
      }
    }
  }

  lines.push(
    "# HELP jumi_opencode_runner_quota_reset_seconds Last known quota reset by runner (unix timestamp, 0 when unknown) (ledger)"
  );
  lines.push("# TYPE jumi_opencode_runner_quota_reset_seconds gauge");
  for (const runner of runnerNames) {
    lines.push(
      `jumi_opencode_runner_quota_reset_seconds{runner="${escapeLabel(runner)}"} ${resetByRunner.get(runner) ?? 0}`
    );
  }

  const sortedSuggestions = [...suggestionTotals].sort((a, b) =>
    `${a.runner}\0${a.forge}`.localeCompare(`${b.runner}\0${b.forge}`)
  );
  lines.push("# HELP jumi_review_suggestions_posted_total Suggestion findings published per review (after the cap)");
  lines.push("# TYPE jumi_review_suggestions_posted_total counter");
  for (const row of sortedSuggestions) {
    lines.push(
      `jumi_review_suggestions_posted_total{runner="${escapeLabel(row.runner)}",forge="${escapeLabel(row.forge)}"} ${row.posted}`
    );
  }

  lines.push("# HELP jumi_review_suggestions_dropped_total Suggestion findings dropped by the parent cap");
  lines.push("# TYPE jumi_review_suggestions_dropped_total counter");
  for (const row of sortedSuggestions) {
    lines.push(
      `jumi_review_suggestions_dropped_total{runner="${escapeLabel(row.runner)}",forge="${escapeLabel(row.forge)}"} ${row.dropped}`
    );
  }

  lines.push("# HELP jumi_review_suggestions_addressed_total Earlier suggestions not repeated on the next review");
  lines.push("# TYPE jumi_review_suggestions_addressed_total counter");
  for (const row of sortedSuggestions) {
    lines.push(
      `jumi_review_suggestions_addressed_total{runner="${escapeLabel(row.runner)}",forge="${escapeLabel(row.forge)}"} ${row.addressed}`
    );
  }

  const sortedFindings = [...findingTotals].sort((a, b) =>
    `${a.runner}\0${a.forge}\0${a.severity}\0${a.outcome}`.localeCompare(
      `${b.runner}\0${b.forge}\0${b.severity}\0${b.outcome}`
    )
  );
  lines.push("# HELP jumi_review_findings_total Blocking findings by reviewer runner, severity and outcome");
  lines.push("# TYPE jumi_review_findings_total counter");
  for (const row of sortedFindings) {
    lines.push(
      `jumi_review_findings_total{runner="${escapeLabel(row.runner)}",forge="${escapeLabel(row.forge)}",severity="${escapeLabel(row.severity)}",outcome="${escapeLabel(row.outcome)}"} ${row.count}`
    );
  }
  lines.push(
    "# HELP jumi_review_findings_unmatched_total Blocking findings with no location that could not be matched"
  );
  lines.push("# TYPE jumi_review_findings_unmatched_total counter");
  for (const row of sortedFindings.filter((r) => r.outcome === "unmatched")) {
    lines.push(
      `jumi_review_findings_unmatched_total{runner="${escapeLabel(row.runner)}",forge="${escapeLabel(row.forge)}",severity="${escapeLabel(row.severity)}"} ${row.count}`
    );
  }
  const reclaimByKey = new Map(
    reclaimTotals.map((row) => [`${row.kind}\0${row.reason}`, { count: row.count, leasedSeconds: row.leasedSeconds }])
  );
  lines.push("# HELP jumi_jobs_reclaimed_total Lost lease attempts that did not finish normally (ledger)");
  lines.push("# TYPE jumi_jobs_reclaimed_total counter");
  for (const kind of RUN_KINDS) {
    for (const reason of JOB_RECLAIM_REASONS) {
      const value = reclaimByKey.get(`${kind}\0${reason}`)?.count ?? 0;
      lines.push(`jumi_jobs_reclaimed_total{kind="${kind}",reason="${reason}"} ${value}`);
    }
  }
  lines.push(
    "# HELP jumi_jobs_reclaimed_leased_seconds_total Running time thrown away by lost lease attempts (ledger)"
  );
  lines.push("# TYPE jumi_jobs_reclaimed_leased_seconds_total counter");
  for (const kind of RUN_KINDS) {
    for (const reason of JOB_RECLAIM_REASONS) {
      const value = reclaimByKey.get(`${kind}\0${reason}`)?.leasedSeconds ?? 0;
      lines.push(`jumi_jobs_reclaimed_leased_seconds_total{kind="${kind}",reason="${reason}"} ${value}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
