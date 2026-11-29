import { RUNNER_AUTH_API_KEY } from "./claude_credentials.ts";
import type { IntentRecord, ProvenanceLookup, ProvenanceRecord } from "./provenance.ts";
import type { RunnerStamp } from "./runners.ts";
import type { SqlClient } from "./sql_client.ts";

export function provenanceRunnerKey(runner: RunnerStamp): string {
  const level = runner.effort ?? runner.variant ?? "";
  // The credential is part of the identity: two catalog entries may share
  // type, model and effort and differ only in billing (subscription token vs
  // API key), and both must be recorded. The public stamp and the
  // independence family ignore it (see `independenceIdentityKey`).
  return `${runner.type}|${runner.model}|${level}|${runner.auth ?? ""}`;
}

export function normalizeRunnerStamp(runner: RunnerStamp): RunnerStamp | undefined {
  const type = (runner.type ?? "").trim();
  const model = (runner.model ?? "").trim();
  if (!type || !model) return undefined;
  const effort = typeof runner.effort === "string" && runner.effort ? runner.effort : undefined;
  const variant = typeof runner.variant === "string" && runner.variant ? runner.variant : undefined;
  const auth = runner.auth === RUNNER_AUTH_API_KEY ? RUNNER_AUTH_API_KEY : undefined;
  if (effort) return auth ? { type, model, effort, auth } : { type, model, effort };
  if (variant) return auth ? { type, model, variant, auth } : { type, model, variant };
  return auth ? { type, model, auth } : { type, model };
}

export function mergeContributors(existing: RunnerStamp[], incoming: RunnerStamp[]): RunnerStamp[] {
  const seen = new Set<string>();
  const out: RunnerStamp[] = [];
  for (const runner of [...existing, ...incoming]) {
    const normalized = normalizeRunnerStamp(runner);
    if (!normalized) continue;
    const key = provenanceRunnerKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

export function unknownLookup(input: {
  forge: string;
  owner: string;
  repo: string;
  prNumber: number;
  branch: string;
  headSha: string;
}): ProvenanceLookup {
  return {
    status: "unknown",
    forge: input.forge,
    owner: input.owner,
    repo: input.repo,
    prNumber: input.prNumber,
    branch: input.branch,
    headSha: input.headSha,
    contributors: [],
    publisher: null,
  };
}

function parseRunnerArray(value: unknown): RunnerStamp[] {
  if (!Array.isArray(value)) return [];
  const out: RunnerStamp[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as { type?: unknown; model?: unknown; variant?: unknown; effort?: unknown; auth?: unknown };
    if (typeof rec.type !== "string" || typeof rec.model !== "string") continue;
    const normalized = normalizeRunnerStamp({
      type: rec.type,
      model: rec.model,
      ...(typeof rec.variant === "string" ? { variant: rec.variant } : {}),
      ...(typeof rec.effort === "string" ? { effort: rec.effort } : {}),
      ...(rec.auth === RUNNER_AUTH_API_KEY ? { auth: rec.auth } : {}),
    });
    if (normalized) out.push(normalized);
  }
  return mergeContributors([], out);
}

function parseRunnerObject(value: unknown): RunnerStamp | null {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as { type?: unknown; model?: unknown; variant?: unknown; effort?: unknown; auth?: unknown };
  if (typeof rec.type !== "string" || typeof rec.model !== "string") return null;
  return (
    normalizeRunnerStamp({
      type: rec.type,
      model: rec.model,
      ...(typeof rec.variant === "string" ? { variant: rec.variant } : {}),
      ...(typeof rec.effort === "string" ? { effort: rec.effort } : {}),
      ...(rec.auth === RUNNER_AUTH_API_KEY ? { auth: rec.auth } : {}),
    }) ?? null
  );
}

export function intentTargetsReview(
  intent: IntentRecord,
  owner: string,
  repo: string,
  prNumber: number,
  branch: string
): boolean {
  if (intent.owner !== owner || intent.repo !== repo) return false;
  if (intent.prNumber !== 0 && intent.prNumber === prNumber) return true;
  if (intent.branch && branch && intent.branch === branch) return true;
  return false;
}

// Earliest pending intent wins; otherwise the earliest failed intent.
// The choice is the lowest intent id, independent of scan order, with no row
// cap. Capping before the PR or branch match turns a real failure into unknown.
// `confirmed` and `abandoned` intents never block: abandoned is the distinct
// non-blocking terminal for jobs that ended without publishing.
export function chooseIntentForReview(
  intents: Iterable<IntentRecord>,
  owner: string,
  repo: string,
  prNumber: number,
  branch: string
): IntentRecord | undefined {
  let pending: IntentRecord | undefined;
  let failed: IntentRecord | undefined;
  for (const intent of intents) {
    if (intent.status !== "pending" && intent.status !== "failed") continue;
    if (!intentTargetsReview(intent, owner, repo, prNumber, branch)) continue;
    if (intent.status === "pending") {
      if (!pending || intent.id < pending.id) pending = intent;
    } else if (!failed || intent.id < failed.id) {
      failed = intent;
    }
  }
  return pending ?? failed;
}

export function lookupFromIntent(
  intent: IntentRecord,
  status: "pending" | "failed",
  headSha: string,
  prNumber: number,
  branch: string
): ProvenanceLookup {
  return {
    status,
    forge: intent.forge,
    owner: intent.owner,
    repo: intent.repo,
    prNumber: intent.prNumber || prNumber,
    branch: intent.branch || branch,
    headSha,
    contributors: [...intent.contributors],
    publisher: intent.publisher,
    jobId: intent.jobId,
    jobKey: intent.jobKey,
    jobKind: intent.jobKind,
  };
}

export type ProvenanceRow = {
  id: unknown;
  forge: unknown;
  owner: unknown;
  repo: unknown;
  pr_number: unknown;
  branch: unknown;
  head_sha: unknown;
  status: unknown;
  contributors: unknown;
  publisher: unknown;
  job_id: unknown;
  job_key: unknown;
  delivery: unknown;
  job_kind: unknown;
  created_at: unknown;
  updated_at: unknown;
};

export type IntentRow = {
  id: unknown;
  forge: unknown;
  owner: unknown;
  repo: unknown;
  issue_number: unknown;
  pr_number: unknown;
  branch: unknown;
  job_id: unknown;
  job_key: unknown;
  job_kind: unknown;
  delivery: unknown;
  status: unknown;
  contributors: unknown;
  publisher: unknown;
  head_sha: unknown;
  error: unknown;
  created_at: unknown;
  updated_at: unknown;
};

export function asRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

function num(value: unknown): number {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return value;
  if (typeof value === "string" && value !== "") return Number(value);
  throw new Error(`expected number, got ${typeof value}`);
}

function str(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  return String(value);
}

function epoch(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

export function parseContributorsJson(value: unknown): RunnerStamp[] {
  if (typeof value === "string") {
    try {
      return parseRunnerArray(JSON.parse(value));
    } catch {
      return [];
    }
  }
  return parseRunnerArray(value);
}

function parsePublisherJson(value: unknown): RunnerStamp | null {
  if (typeof value === "string") {
    try {
      return parseRunnerObject(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return parseRunnerObject(value);
}

export function mapProvenanceRow(row: ProvenanceRow): ProvenanceRecord {
  return {
    id: num(row.id),
    forge: str(row.forge) || "gitea",
    owner: str(row.owner),
    repo: str(row.repo),
    prNumber: num(row.pr_number),
    branch: str(row.branch),
    headSha: str(row.head_sha),
    status: "known",
    contributors: parseContributorsJson(row.contributors),
    publisher: parsePublisherJson(row.publisher),
    jobId: num(row.job_id),
    jobKey: str(row.job_key),
    delivery: str(row.delivery),
    jobKind: str(row.job_kind),
    createdAt: epoch(row.created_at),
    updatedAt: epoch(row.updated_at),
  };
}

export function mapIntentRow(row: IntentRow): IntentRecord {
  const status = str(row.status);
  return {
    id: num(row.id),
    forge: str(row.forge) || "gitea",
    owner: str(row.owner),
    repo: str(row.repo),
    issueNumber: num(row.issue_number),
    prNumber: num(row.pr_number),
    branch: str(row.branch),
    jobId: num(row.job_id),
    jobKey: str(row.job_key),
    jobKind: str(row.job_kind),
    delivery: str(row.delivery),
    status: status === "confirmed" || status === "failed" || status === "abandoned" ? status : "pending",
    contributors: parseContributorsJson(row.contributors),
    publisher: parsePublisherJson(row.publisher),
    headSha: str(row.head_sha),
    error: row.error == null ? null : str(row.error),
    createdAt: epoch(row.created_at),
    updatedAt: epoch(row.updated_at),
  };
}

/**
 * Lookup-time healing verdict for intents stranded by pre-upgrade jobs that
 * ended without a push. Return true only when the job is known to have
 * ended without publishing; leased/reclaimable jobs, crashes around push,
 * and unknown jobs keep failing closed.
 */
export type NoPublishTerminalVerdict = (jobId: number) => boolean | Promise<boolean>;

/**
 * Drop stranded no-push `pending` intents per an explicit verdict. `failed`
 * intents always stay blocking: a real publication failure must not become
 * unknown. An unreadable verdict fails closed and keeps the intent blocking.
 */
export async function filterStrandedNoPushIntents(
  candidates: IntentRecord[],
  verdict: NoPublishTerminalVerdict
): Promise<IntentRecord[]> {
  const live: IntentRecord[] = [];
  for (const intent of candidates) {
    if (intent.status === "failed") {
      live.push(intent);
      continue;
    }
    let terminal = false;
    try {
      terminal = await verdict(intent.jobId);
    } catch {
      terminal = false;
    }
    if (!terminal) live.push(intent);
  }
  return live;
}

/**
 * Ledger reasons that prove a `succeeded` row published nothing. The worker
 * records the terminal outcome (`up-to-date`/`stuck`/`no-changes`) as the
 * ledger reason for no-push `succeeded` terminals; real pushes settle as
 * `succeeded` with no reason, so they stay fail-closed.
 */
const NO_PUSH_SUCCEEDED_REASONS = ["up-to-date", "stuck", "no-changes"] as const;

const NO_PUSH_SUCCEEDED_REASON_LIST = NO_PUSH_SUCCEEDED_REASONS.map((reason) => `'${reason}'`).join(", ");

/**
 * Ledger predicate for stranded pre-upgrade `pending` intents whose job is
 * known to have ended without publishing:
 * - `skipped`/`cancelled` never publish;
 * - `succeeded` with a no-push reason (`up-to-date`/`stuck`/`no-changes`)
 *   published nothing (real pushes settle with no reason);
 * - legacy `succeeded` rows with no reason are only healable when the intent
 *   recorded no runners and the PR has no known writer at all: real pushes
 *   always note runners before pushing, and Jumi-written PRs carry
 *   provenance rows, so both stay fail-closed. This is the Renovate/human
 *   case from #1057: Jumi never wrote the PR, the no-push job ran no model,
 *   and nothing was ever confirmed for it.
 * Leased/queued (may still push), `failed` (recoverable), other `succeeded`
 * rows, and missing rows stay blocking. No-push terminals going forward are
 * also abandoned explicitly at worker settlement.
 */
const NO_PUSH_LEDGER_PREDICATE = `(
  review_jobs.state IN ('skipped', 'cancelled')
  OR (review_jobs.state = 'succeeded' AND review_jobs.result_reason IN (${NO_PUSH_SUCCEEDED_REASON_LIST}))
  OR (
    review_jobs.state = 'succeeded'
    AND (review_jobs.result_reason IS NULL OR review_jobs.result_reason = '')
    AND pr_publication_intents.contributors = '[]'::jsonb
    AND pr_publication_intents.publisher IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM pr_writer_provenance writer
      WHERE writer.owner = pr_publication_intents.owner
        AND writer.repo = pr_publication_intents.repo
        AND writer.pr_number = pr_publication_intents.pr_number
    )
  )
)`;

/** Ledger join for stranded pre-upgrade `pending` intents: only `pending` intents whose ledger row ended without publishing heal (see predicate). */
const STRANDED_NO_PUSH_LEDGER_SQL = `SELECT pr_publication_intents.job_id AS job_id
           FROM pr_publication_intents
           JOIN review_jobs ON review_jobs.id = pr_publication_intents.job_id
           WHERE pr_publication_intents.owner = $1
             AND pr_publication_intents.repo = $2
             AND pr_publication_intents.status = 'pending'
             AND ${NO_PUSH_LEDGER_PREDICATE}`;

/** Ledger-backed stranded set; an unreadable ledger (standalone provenance tests, missing privileges) heals nothing and keeps every pending intent blocking. */
export async function listLedgerStrandedNoPush(sql: SqlClient, owner: string, repo: string): Promise<Set<number>> {
  const stranded = new Set<number>();
  try {
    const terminal = asRows<{ job_id: unknown }>(await sql.unsafe(STRANDED_NO_PUSH_LEDGER_SQL, [owner, repo]));
    for (const row of terminal) {
      const id = num(row.job_id);
      if (Number.isFinite(id)) stranded.add(id);
    }
  } catch {
    // No ledger table (standalone provenance tests) or insufficient
    // privilege: keep every pending intent blocking.
  }
  return stranded;
}

/** One-time healing for intents stranded by pre-upgrade jobs that ended without publishing (see predicate). `succeeded` rows with no reason heal only when the intent recorded no runners and the PR has no known writer; pushed heads (runners noted, or a writer already recorded for the PR) stay `pending` (fail closed) rather than heal to `abandoned`. */
export const HEAL_STRANDED_NO_PUSH_SQL = `UPDATE pr_publication_intents
       SET status = 'abandoned', updated_at = NOW()
       WHERE status = 'pending'
         AND EXISTS (
           SELECT 1 FROM review_jobs
           WHERE review_jobs.id = pr_publication_intents.job_id
             AND ${NO_PUSH_LEDGER_PREDICATE}
         )`;

/** Pre-`abandoned` deployments reject the new status: allow it, then settle stranded no-push pendings. Idempotent inside the migration lock (unnamed CHECKs are named `<table>_status_check`). */
export const ABANDONED_STATUS_CONSTRAINT_SQL = {
  drop: `ALTER TABLE pr_publication_intents DROP CONSTRAINT IF EXISTS pr_publication_intents_status_check`,
  add: `ALTER TABLE pr_publication_intents ADD CONSTRAINT pr_publication_intents_status_check CHECK (status IN ('pending', 'confirmed', 'failed', 'abandoned'))`,
};
