/**
 * Durable first-PR publication record for GitHub Pi implements (jumi#1428).
 *
 * One row per (forge, owner, repo, issue). The parent writes the record
 * before pushing a verified result, then advances it through compare-and-swap
 * phase transitions (`prepared` -> `push-attempted` -> `pushed` ->
 * `create-claimed` -> `created`, or `stopped`). A worker loss after the push
 * therefore leaves trusted evidence a retry can resume from without its
 * checkout: the verified SHA, branch, intended base, PR inputs, verification
 * note, attempt stamp and actual writers are all bound to the issue, its
 * original generation and job. A stored record that does not parse strictly
 * reads back as corrupt and can never authorize a push or a publication.
 *
 * `create` never replaces any existing row (active, stopped or corrupt), so
 * a verified push is never silently discarded and only a proven pre-push
 * failure clears a record for fresh retry. Ownership may transfer only within
 * the same original generation, guarded by the expected owner, generation and
 * phase; cancel/relabel cannot adopt or publish. `transition` is the
 * single-winner claim and `created`/`create-claimed` phases are never demoted.
 */

import type { PiAttemptStamp } from "./pi_attempt.ts";
import type { RemainingItem } from "./pr_closing.ts";
import type { RunnerStamp } from "./runners.ts";
import type { SqlClient } from "./sql_client.ts";

export const PI_FIRST_PR_PUBLICATION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pi_first_pr_publications (
  forge TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  job_id BIGINT NOT NULL,
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (forge, owner, repo, issue_number)
);
`;

export type PiFirstPrPhase = "prepared" | "push-attempted" | "pushed" | "create-claimed" | "created" | "stopped";

export interface PiFirstPrRecord {
  version: 1;
  phase: PiFirstPrPhase;
  /** Ledger row id of the job that produced (and pushed) this result. */
  jobId: number;
  delivery: string;
  /** Issue latch generation the originating job carried. */
  generation: number;
  /** SHA-256 of the originating task (owner/repo/issue/title/body). */
  taskFingerprint: string;
  branch: string;
  verifiedSha: string;
  base: string;
  title: string;
  /** Worker PR description prose, redacted at record time. */
  description: string;
  remaining: RemainingItem[] | null;
  /** Resolved closing keyword bound into the pre-push record. */
  closingKeyword?: string;
  /** Parent verification receipt line(s), when the hop produced one. */
  verifyNote?: string;
  pickupLabel: string;
  stamp: PiAttemptStamp;
  contributors: RunnerStamp[];
  publisher: RunnerStamp | null;
  /** Set durably before the one scheduling attempt, so it never replays. */
  schedulingAttempted: boolean;
  prNumber?: number;
  prUrl?: string;
  stopReason?: string;
  updatedAt: number;
}

export interface PiFirstPrKey {
  forge: string;
  owner: string;
  repo: string;
  issueNumber: number;
}

export interface PiFirstPrRow {
  key: PiFirstPrKey;
  jobId: number;
  /** Parsed record, or undefined when the stored JSON is not a valid record. */
  record: PiFirstPrRecord | undefined;
  corrupt: boolean;
  updatedAt: number;
}

interface PiFirstPrTransfer {
  expectedJobId: number;
  expectedGeneration: number;
  expectedPhase: PiFirstPrPhase;
  jobId: number;
  updatedAt: number;
}

interface PiFirstPrTransition {
  expected: readonly PiFirstPrPhase[];
  record: PiFirstPrRecord;
}

interface PiFirstPrClear {
  expected: readonly PiFirstPrPhase[];
  expectedJobId?: number;
  expectedGeneration?: number;
}

export interface PiFirstPrPublicationStore {
  migrate(): Promise<void>;
  get(key: PiFirstPrKey): Promise<PiFirstPrRow | undefined>;
  /**
   * Insert a new record. Any existing row (active, stopped or corrupt) blocks
   * replacement: only a proven pre-push failure clears a row for fresh retry.
   */
  create(key: PiFirstPrKey, record: PiFirstPrRecord): Promise<boolean>;
  /**
   * Transfer an active record to another job in the same original generation.
   * The CAS names the expected owner (job id), generation and phase, and the
   * new owner (which may not cross generations). Cancel/relabel cannot adopt.
   */
  adopt(key: PiFirstPrKey, args: PiFirstPrTransfer): Promise<boolean>;
  /** Explicit alias for same-generation owner transfer. */
  transfer(key: PiFirstPrKey, args: PiFirstPrTransfer): Promise<boolean>;
  /**
   * Advance only from an expected owner, generation and phase. The new record
   * must stay the same owner and generation; a stale mutation is refused.
   */
  transition(key: PiFirstPrKey, args: PiFirstPrTransition): Promise<boolean>;
  /**
   * Delete only a row matching the expected phase (and owner/generation when
   * supplied). Used solely for a proven pre-push failure.
   */
  clear(key: PiFirstPrKey, args: PiFirstPrClear): Promise<boolean>;
}

const PHASES: readonly PiFirstPrPhase[] = [
  "prepared",
  "push-attempted",
  "pushed",
  "create-claimed",
  "created",
  "stopped",
];

function isPiFirstPrPhase(value: unknown): value is PiFirstPrPhase {
  return typeof value === "string" && (PHASES as readonly string[]).includes(value);
}

function integerOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function positiveIntegerOf(value: unknown): number | undefined {
  const n = integerOf(value);
  return n !== undefined && n > 0 ? n : undefined;
}

function generationOf(value: unknown): number | undefined {
  const n = integerOf(value);
  return n !== undefined && n >= 0 ? n : undefined;
}

function normalizePhases(phases: readonly PiFirstPrPhase[]): PiFirstPrPhase[] {
  if (!Array.isArray(phases)) return [];
  const out: PiFirstPrPhase[] = [];
  for (const phase of phases) if (isPiFirstPrPhase(phase) && !out.includes(phase)) out.push(phase);
  return out;
}

function allowedPhaseTransition(
  from: PiFirstPrPhase,
  to: PiFirstPrPhase,
  existing: PiFirstPrRecord,
  next: PiFirstPrRecord
): boolean {
  if (from !== to) {
    if (from === "prepared") return to === "push-attempted" || to === "stopped";
    if (from === "push-attempted") return to === "pushed" || to === "stopped";
    if (from === "pushed") return to === "create-claimed" || to === "stopped";
    if (from === "create-claimed") return to === "created";
    // `created` and `stopped` are terminal: neither may be erased or demoted.
    return false;
  }
  if (from === "created" && existing.schedulingAttempted === false && next.schedulingAttempted === true) return true;
  if (from === "pushed" && existing.closingKeyword === undefined && next.closingKeyword !== undefined) return true;
  return false;
}

/** Only a proven pre-push failure may delete a record; pushes and creations are permanent evidence. */
function clearablePhases(phases: readonly PiFirstPrPhase[]): PiFirstPrPhase[] {
  return phases.filter((phase) => phase === "prepared" || phase === "push-attempted");
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function parseRunnerStamp(value: unknown): RunnerStamp | undefined {
  if (!isRecordObject(value)) return undefined;
  const type = nonEmptyString(value.type);
  const model = nonEmptyString(value.model);
  if (!type || !model) return undefined;
  const out: RunnerStamp = { type, model };
  if (typeof value.variant === "string" && value.variant) out.variant = value.variant;
  if (typeof value.effort === "string" && value.effort) out.effort = value.effort;
  if (value.auth === "api-key") out.auth = "api-key";
  return out;
}

function parseRemaining(value: unknown): RemainingItem[] | null | undefined {
  if (value === null) return null;
  if (!Array.isArray(value)) return undefined;
  const out: RemainingItem[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      out.push(entry);
      continue;
    }
    if (!isRecordObject(entry) || typeof entry.text !== "string") return undefined;
    if (entry.kind !== "work" && entry.kind !== "ci_check" && entry.kind !== "post_merge_check") return undefined;
    out.push({ text: entry.text, kind: entry.kind });
  }
  return out;
}

/**
 * Strict record parse: any missing or malformed bound field makes the whole
 * record uncertain (`undefined`), never partially trusted.
 */
function parsePiFirstPrRecord(value: unknown): PiFirstPrRecord | undefined {
  if (!isRecordObject(value) || value.version !== 1) return undefined;
  const phase = value.phase;
  if (typeof phase !== "string" || !(PHASES as readonly string[]).includes(phase)) return undefined;
  const jobId = value.jobId;
  if (typeof jobId !== "number" || !Number.isInteger(jobId) || jobId <= 0) return undefined;
  const generation = value.generation;
  if (typeof generation !== "number" || !Number.isInteger(generation) || generation < 0) return undefined;
  const taskFingerprint = value.taskFingerprint;
  if (typeof taskFingerprint !== "string" || !/^[0-9a-f]{64}$/i.test(taskFingerprint)) return undefined;
  const branch = nonEmptyString(value.branch);
  const base = nonEmptyString(value.base);
  const title = nonEmptyString(value.title);
  const pickupLabel = nonEmptyString(value.pickupLabel);
  if (!branch || !base || !title || !pickupLabel) return undefined;
  const verifiedSha = typeof value.verifiedSha === "string" ? value.verifiedSha.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{40,64}$/.test(verifiedSha)) return undefined;
  if (typeof value.description !== "string" || typeof value.delivery !== "string") return undefined;
  const remaining = parseRemaining(value.remaining);
  if (remaining === undefined) return undefined;
  if (!isRecordObject(value.stamp)) return undefined;
  const stampFields = value.stamp;
  const profile = nonEmptyString(stampFields.profile);
  const model = nonEmptyString(stampFields.model);
  const fundingPool = nonEmptyString(stampFields.fundingPool);
  const payer = nonEmptyString(stampFields.payer);
  if (!profile || !model || !fundingPool || !payer) return undefined;
  if (stampFields.role !== "implement" || typeof stampFields.outcome !== "string" || !stampFields.outcome) {
    return undefined;
  }
  const stamp: PiAttemptStamp = {
    profile,
    role: "implement",
    model,
    fundingPool,
    payer,
    outcome: stampFields.outcome as PiAttemptStamp["outcome"],
  };
  if (isRecordObject(stampFields.usage)) {
    const usage: NonNullable<PiAttemptStamp["usage"]> = {};
    for (const field of [
      "inputTokens",
      "cachedInputTokens",
      "outputTokens",
      "cacheWriteTokens",
      "reasoningTokens",
    ] as const) {
      const cell = stampFields.usage[field];
      if (typeof cell === "number" && Number.isFinite(cell) && cell >= 0) usage[field] = Math.floor(cell);
    }
    if (Object.keys(usage).length > 0) stamp.usage = usage;
  }
  if (!Array.isArray(value.contributors)) return undefined;
  const contributors: RunnerStamp[] = [];
  for (const entry of value.contributors) {
    const parsed = parseRunnerStamp(entry);
    if (!parsed) return undefined;
    contributors.push(parsed);
  }
  let publisher: RunnerStamp | null = null;
  if (value.publisher !== null && value.publisher !== undefined) {
    const parsed = parseRunnerStamp(value.publisher);
    if (!parsed) return undefined;
    publisher = parsed;
  }
  if (typeof value.schedulingAttempted !== "boolean") return undefined;
  let prNumber: number | undefined;
  if (value.prNumber !== undefined) {
    if (typeof value.prNumber !== "number" || !Number.isInteger(value.prNumber) || value.prNumber <= 0)
      return undefined;
    prNumber = value.prNumber;
  }
  const prUrl = nonEmptyString(value.prUrl);
  if (value.prUrl !== undefined && !prUrl) return undefined;
  if (phase === "created" && (prNumber === undefined || !prUrl)) return undefined;
  const updatedAt = value.updatedAt;
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt) || updatedAt <= 0) return undefined;
  const closingKeyword = nonEmptyString(value.closingKeyword);
  if (value.closingKeyword !== undefined && !closingKeyword) return undefined;
  return {
    version: 1,
    phase: phase as PiFirstPrPhase,
    jobId,
    delivery: value.delivery,
    generation,
    taskFingerprint: taskFingerprint.toLowerCase(),
    branch,
    verifiedSha,
    base,
    title,
    description: value.description,
    remaining,
    ...(closingKeyword ? { closingKeyword } : {}),
    ...(typeof value.verifyNote === "string" && value.verifyNote ? { verifyNote: value.verifyNote } : {}),
    pickupLabel,
    stamp,
    contributors,
    publisher,
    schedulingAttempted: value.schedulingAttempted,
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(prUrl ? { prUrl } : {}),
    ...(typeof value.stopReason === "string" && value.stopReason ? { stopReason: value.stopReason } : {}),
    updatedAt,
  };
}

function cloneRecord(record: PiFirstPrRecord): PiFirstPrRecord {
  return JSON.parse(JSON.stringify(record)) as PiFirstPrRecord;
}

function storeKey(key: PiFirstPrKey): string {
  return `${key.forge}|${key.owner}|${key.repo}|${key.issueNumber}`;
}

export class MemoryPiFirstPrPublicationStore implements PiFirstPrPublicationStore {
  private readonly rows = new Map<string, { jobId: number; raw: unknown; updatedAt: number }>();

  async migrate(): Promise<void> {}

  async get(key: PiFirstPrKey): Promise<PiFirstPrRow | undefined> {
    const row = this.rows.get(storeKey(key));
    if (!row) return undefined;
    const record = parsePiFirstPrRecord(row.raw);
    return {
      key: { ...key },
      jobId: row.jobId,
      record,
      corrupt: record === undefined,
      updatedAt: row.updatedAt,
    };
  }

  async create(key: PiFirstPrKey, record: PiFirstPrRecord): Promise<boolean> {
    // Any existing row (active, stopped or corrupt) blocks replacement:
    // only a proven pre-push failure clears a row for fresh retry.
    if (this.rows.has(storeKey(key))) return false;
    this.rows.set(storeKey(key), { jobId: record.jobId, raw: cloneRecord(record), updatedAt: record.updatedAt });
    return true;
  }

  async adopt(key: PiFirstPrKey, args: PiFirstPrTransfer): Promise<boolean> {
    return this.transfer(key, args);
  }

  async transfer(key: PiFirstPrKey, args: PiFirstPrTransfer): Promise<boolean> {
    const { expectedJobId, expectedGeneration, expectedPhase, jobId, updatedAt } = args;
    if (positiveIntegerOf(expectedJobId) !== expectedJobId) return false;
    if (generationOf(expectedGeneration) !== expectedGeneration) return false;
    if (!isPiFirstPrPhase(expectedPhase)) return false;
    if (positiveIntegerOf(jobId) !== jobId) return false;
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) return false;
    const existing = this.rows.get(storeKey(key));
    if (!existing || existing.jobId !== expectedJobId) return false;
    const parsed = parsePiFirstPrRecord(existing.raw);
    if (!parsed || parsed.phase !== expectedPhase || parsed.phase === "stopped") return false;
    // Same original generation only; cancel/relabel cannot adopt.
    if (parsed.generation !== expectedGeneration) return false;
    if (jobId === parsed.jobId) return false;
    const adopted: PiFirstPrRecord = { ...cloneRecord(parsed), jobId, updatedAt };
    this.rows.set(storeKey(key), { jobId, raw: adopted, updatedAt });
    return true;
  }

  async transition(key: PiFirstPrKey, { expected, record: nextRecord }: PiFirstPrTransition): Promise<boolean> {
    const expectedPhases = normalizePhases(expected);
    if (expectedPhases.length === 0) return false;
    const expectedJobId = positiveIntegerOf(nextRecord.jobId);
    const expectedGeneration = generationOf(nextRecord.generation);
    if (expectedJobId === undefined || expectedGeneration === undefined) return false;
    if (!Number.isFinite(nextRecord.updatedAt) || nextRecord.updatedAt <= 0) return false;
    const existing = this.rows.get(storeKey(key));
    if (!existing || existing.jobId !== expectedJobId) return false;
    const parsed = parsePiFirstPrRecord(existing.raw);
    if (!parsed || parsed.jobId !== expectedJobId || parsed.generation !== expectedGeneration) return false;
    if (!expectedPhases.includes(parsed.phase)) return false;
    if (!allowedPhaseTransition(parsed.phase, nextRecord.phase, parsed, nextRecord)) return false;
    this.rows.set(storeKey(key), {
      jobId: nextRecord.jobId,
      raw: cloneRecord(nextRecord),
      updatedAt: nextRecord.updatedAt,
    });
    return true;
  }

  async clear(key: PiFirstPrKey, { expected, expectedJobId, expectedGeneration }: PiFirstPrClear): Promise<boolean> {
    if (expectedJobId !== undefined && positiveIntegerOf(expectedJobId) !== expectedJobId) return false;
    if (expectedGeneration !== undefined && generationOf(expectedGeneration) !== expectedGeneration) return false;
    const clearable = clearablePhases(normalizePhases(expected));
    if (clearable.length === 0) return false;
    const existing = this.rows.get(storeKey(key));
    if (!existing) return false;
    const parsed = parsePiFirstPrRecord(existing.raw);
    if (!parsed || !clearable.includes(parsed.phase)) return false;
    if (expectedJobId !== undefined && parsed.jobId !== expectedJobId) return false;
    if (expectedGeneration !== undefined && parsed.generation !== expectedGeneration) return false;
    this.rows.delete(storeKey(key));
    return true;
  }
}

type FirstPrRowDb = {
  forge: unknown;
  owner: unknown;
  repo: unknown;
  issue_number: unknown;
  job_id: unknown;
  record: unknown;
  updated_at: unknown;
};

function asRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

function rowRecord(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return undefined;
    }
  }
  return value;
}

function epochMs(value: unknown, fallback: number): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export class PgPiFirstPrPublicationStore implements PiFirstPrPublicationStore {
  constructor(private readonly sql: SqlClient) {}

  async migrate(): Promise<void> {
    await this.sql.unsafe(PI_FIRST_PR_PUBLICATION_SCHEMA_SQL);
  }

  async get(key: PiFirstPrKey): Promise<PiFirstPrRow | undefined> {
    const rows = asRows<FirstPrRowDb>(
      await this.sql.unsafe(
        `SELECT forge, owner, repo, issue_number, job_id, record, updated_at
         FROM pi_first_pr_publications
         WHERE forge = $1 AND owner = $2 AND repo = $3 AND issue_number = $4`,
        [key.forge, key.owner, key.repo, key.issueNumber]
      )
    );
    const row = rows[0];
    if (!row) return undefined;
    const parsed = parsePiFirstPrRecord(rowRecord(row.record));
    return {
      key: { ...key },
      jobId: Number(row.job_id),
      record: parsed,
      corrupt: parsed === undefined,
      updatedAt: epochMs(row.updated_at, parsed?.updatedAt ?? Date.now()),
    };
  }

  async create(key: PiFirstPrKey, record: PiFirstPrRecord): Promise<boolean> {
    const rows = asRows<{ job_id: unknown }>(
      await this.sql.unsafe(
        `INSERT INTO pi_first_pr_publications (forge, owner, repo, issue_number, job_id, record, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::timestamptz)
         ON CONFLICT (forge, owner, repo, issue_number) DO NOTHING
         RETURNING job_id`,
        [
          key.forge,
          key.owner,
          key.repo,
          key.issueNumber,
          record.jobId,
          // Pass the object through, not a pre-stringified string: Bun's
          // driver JSON-encodes the bound value for a ::jsonb target, so a
          // string would land as a JSONB string scalar and the server-side
          // `record->>'phase'` guards above would see NULL and never match.
          // The clone drops `undefined` fields and detaches nested values.
          cloneRecord(record),
          new Date(record.updatedAt).toISOString(),
        ]
      )
    );
    return rows.length > 0;
  }

  async adopt(key: PiFirstPrKey, args: PiFirstPrTransfer): Promise<boolean> {
    return this.transfer(key, args);
  }

  async transfer(key: PiFirstPrKey, args: PiFirstPrTransfer): Promise<boolean> {
    const { expectedJobId, expectedGeneration, expectedPhase, jobId, updatedAt } = args;
    if (positiveIntegerOf(expectedJobId) !== expectedJobId) return false;
    if (generationOf(expectedGeneration) !== expectedGeneration) return false;
    if (!isPiFirstPrPhase(expectedPhase)) return false;
    if (positiveIntegerOf(jobId) !== jobId) return false;
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) return false;
    const rows = asRows<{ job_id: unknown }>(
      await this.sql.unsafe(
        `UPDATE pi_first_pr_publications
         SET job_id = $5,
             record = record || jsonb_build_object('jobId', $5::bigint, 'updatedAt', $6::numeric),
             updated_at = $7::timestamptz
         WHERE forge = $1 AND owner = $2 AND repo = $3 AND issue_number = $4
           AND job_id = $8
           AND record->>'phase' = $9
           AND record->>'phase' <> 'stopped'
           AND CASE WHEN jsonb_typeof(record->'generation') = 'number'
                    THEN (record->'generation')::text::numeric = $10::numeric
                    ELSE false END
         RETURNING job_id`,
        [
          key.forge,
          key.owner,
          key.repo,
          key.issueNumber,
          jobId,
          updatedAt,
          new Date(updatedAt).toISOString(),
          expectedJobId,
          expectedPhase,
          expectedGeneration,
        ]
      )
    );
    return rows.length > 0;
  }

  async transition(key: PiFirstPrKey, { expected, record }: PiFirstPrTransition): Promise<boolean> {
    const expectedPhases = normalizePhases(expected);
    if (expectedPhases.length === 0) return false;
    const expectedJobId = positiveIntegerOf(record.jobId);
    const expectedGeneration = generationOf(record.generation);
    if (expectedJobId === undefined || expectedGeneration === undefined) return false;
    if (!Number.isFinite(record.updatedAt) || record.updatedAt <= 0) return false;
    const rows = asRows<{ job_id: unknown }>(
      await this.sql.unsafe(
        `UPDATE pi_first_pr_publications
         SET record = $6::jsonb, updated_at = $7::timestamptz
         WHERE forge = $1 AND owner = $2 AND repo = $3 AND issue_number = $4
           AND job_id = $5 AND record->>'phase' = ANY($8::text[])
           AND CASE WHEN jsonb_typeof(record->'generation') = 'number'
                    THEN (record->'generation')::text::numeric = $9::numeric
                    ELSE false END
           AND (
             (record->>'phase' = 'prepared' AND ($6::jsonb->>'phase') IN ('push-attempted', 'stopped'))
             OR (record->>'phase' = 'push-attempted' AND ($6::jsonb->>'phase') IN ('pushed', 'stopped'))
             OR (record->>'phase' = 'pushed' AND ($6::jsonb->>'phase') IN ('create-claimed', 'stopped'))
             OR (record->>'phase' = 'create-claimed' AND ($6::jsonb->>'phase') = 'created')
             OR (record->>'phase' = 'created'
                 AND ($6::jsonb->>'phase') = 'created'
                 AND record->>'schedulingAttempted' = 'false'
                 AND ($6::jsonb->>'schedulingAttempted') = 'true')
             OR (record->>'phase' = 'pushed'
                 AND ($6::jsonb->>'phase') = 'pushed'
                 AND NULLIF(record->>'closingKeyword', '') IS NULL
                 AND NULLIF($6::jsonb->>'closingKeyword', '') IS NOT NULL)
           )
         RETURNING job_id`,
        [
          key.forge,
          key.owner,
          key.repo,
          key.issueNumber,
          expectedJobId,
          // Same ::jsonb rule as `create`: bind the object itself so the row
          // stays a JSONB object and `record->>'phase' = ANY(...)` can match
          // exactly one winning claim. The phase guard keeps same-phase
          // scheduling claims single-winner once `schedulingAttempted` lands.
          cloneRecord(record),
          new Date(record.updatedAt).toISOString(),
          [...expectedPhases],
          expectedGeneration,
        ]
      )
    );
    return rows.length > 0;
  }

  async clear(key: PiFirstPrKey, { expected, expectedJobId, expectedGeneration }: PiFirstPrClear): Promise<boolean> {
    if (expectedJobId !== undefined && positiveIntegerOf(expectedJobId) !== expectedJobId) return false;
    if (expectedGeneration !== undefined && generationOf(expectedGeneration) !== expectedGeneration) return false;
    const clearable = clearablePhases(normalizePhases(expected));
    if (clearable.length === 0) return false;
    const rows = asRows<{ job_id: unknown }>(
      await this.sql.unsafe(
        `DELETE FROM pi_first_pr_publications
         WHERE forge = $1 AND owner = $2 AND repo = $3 AND issue_number = $4
           AND record->>'phase' = ANY($5::text[])
           AND ($6::bigint IS NULL OR job_id = $6)
           AND ($7::numeric IS NULL OR (jsonb_typeof(record->'generation') = 'number'
                AND (record->'generation')::text::numeric = $7::numeric))
         RETURNING job_id`,
        [
          key.forge,
          key.owner,
          key.repo,
          key.issueNumber,
          [...clearable],
          expectedJobId ?? null,
          expectedGeneration ?? null,
        ]
      )
    );
    return rows.length > 0;
  }
}
