/**
 * Durable first-PR publication record for GitHub Pi implements (jumi#1395).
 *
 * One row per (forge, owner, repo, issue). The parent writes the record
 * before pushing a verified result, then advances it through compare-and-swap
 * phase transitions (`prepared` -> `push-attempted` -> `pushed` ->
 * `create-claimed` -> `created`, or `stopped`). A worker loss after the push
 * therefore leaves trusted evidence a retry can resume from without its
 * checkout: the verified SHA, branch, intended base, PR inputs, verification
 * note, attempt stamp and actual writers are all bound to the originating
 * job, its delivery and the issue generation. A stored record that does not
 * parse strictly reads back as corrupt and can never authorize a push or a
 * publication.
 *
 * `create` replaces only a terminal `stopped` row; an active row of any
 * generation blocks a competing record, so a verified push is never
 * silently overwritten. A newer generation (a latch clear deliberately
 * retries the issue) instead rebinds the active record to its own job via
 * `adopt`, keeping the phase, verified SHA, branch, base, PR inputs,
 * closing policy, verification note and writers. `transition`
 * is the single-winner claim: only the caller whose expected phases match
 * the durable phase may advance it, so at most one create request is ever
 * claimed for a result.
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
  /** Resolved closing keyword; absent until publication resolves it once. */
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

export interface PiFirstPrPublicationStore {
  migrate(): Promise<void>;
  get(key: PiFirstPrKey): Promise<PiFirstPrRow | undefined>;
  /** Insert, replacing only a terminal `stopped` row. False when any active row exists. */
  create(key: PiFirstPrKey, record: PiFirstPrRecord): Promise<boolean>;
  /**
   * Rebind an active record to a newer job/generation, preserving every
   * other field. Only the caller naming the stored job, phase and a
   * strictly greater generation wins; false otherwise (including stopped
   * and corrupt rows).
   */
  adopt(
    key: PiFirstPrKey,
    expectedJobId: number,
    expectedPhase: PiFirstPrPhase,
    jobId: number,
    generation: number,
    updatedAt: number
  ): Promise<boolean>;
  /** Advance only from an expected phase. False when the durable phase differs. */
  transition(key: PiFirstPrKey, expected: readonly PiFirstPrPhase[], record: PiFirstPrRecord): Promise<boolean>;
  /** Delete only from an expected phase (proven pre-push failure). */
  clear(key: PiFirstPrKey, expected: readonly PiFirstPrPhase[]): Promise<boolean>;
}

const PHASES: readonly PiFirstPrPhase[] = [
  "prepared",
  "push-attempted",
  "pushed",
  "create-claimed",
  "created",
  "stopped",
];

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
    const existing = this.rows.get(storeKey(key));
    if (existing) {
      const parsed = parsePiFirstPrRecord(existing.raw);
      // Only a terminal `stopped` row may be replaced. An active row of
      // any generation (and a corrupt row, whose phase cannot be read)
      // blocks replacement: discarding a verified push would lose the
      // only evidence that can resume its publication. A newer
      // generation rebinds an active row with `adopt` instead.
      if (parsed?.phase !== "stopped") return false;
    }
    this.rows.set(storeKey(key), { jobId: record.jobId, raw: cloneRecord(record), updatedAt: record.updatedAt });
    return true;
  }

  async adopt(
    key: PiFirstPrKey,
    expectedJobId: number,
    expectedPhase: PiFirstPrPhase,
    jobId: number,
    generation: number,
    updatedAt: number
  ): Promise<boolean> {
    if (!Number.isInteger(jobId) || jobId <= 0) return false;
    if (!Number.isInteger(generation) || generation < 0) return false;
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) return false;
    const existing = this.rows.get(storeKey(key));
    if (!existing || existing.jobId !== expectedJobId) return false;
    const parsed = parsePiFirstPrRecord(existing.raw);
    if (!parsed || parsed.phase !== expectedPhase || parsed.phase === "stopped") return false;
    if (!(parsed.generation < generation)) return false;
    const adopted: PiFirstPrRecord = { ...cloneRecord(parsed), jobId, generation, updatedAt };
    this.rows.set(storeKey(key), { jobId, raw: adopted, updatedAt });
    return true;
  }

  async transition(key: PiFirstPrKey, expected: readonly PiFirstPrPhase[], record: PiFirstPrRecord): Promise<boolean> {
    const existing = this.rows.get(storeKey(key));
    if (!existing || existing.jobId !== record.jobId) return false;
    const parsed = parsePiFirstPrRecord(existing.raw);
    if (!parsed || !expected.includes(parsed.phase)) return false;
    // The scheduling claim is a same-phase `created` -> `created`
    // transition, so the phase guard alone would let every concurrent
    // caller win. Exactly one claim wins: once the durable record already
    // carries `schedulingAttempted`, a same-phase re-claim is refused.
    if (parsed.phase === record.phase && parsed.schedulingAttempted && record.schedulingAttempted) return false;
    this.rows.set(storeKey(key), { jobId: record.jobId, raw: cloneRecord(record), updatedAt: record.updatedAt });
    return true;
  }

  async clear(key: PiFirstPrKey, expected: readonly PiFirstPrPhase[]): Promise<boolean> {
    const existing = this.rows.get(storeKey(key));
    if (!existing) return false;
    const parsed = parsePiFirstPrRecord(existing.raw);
    if (!parsed || !expected.includes(parsed.phase)) return false;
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
         ON CONFLICT (forge, owner, repo, issue_number) DO UPDATE
           SET job_id = EXCLUDED.job_id, record = EXCLUDED.record, updated_at = EXCLUDED.updated_at
           WHERE pi_first_pr_publications.record->>'phase' = 'stopped'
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

  async adopt(
    key: PiFirstPrKey,
    expectedJobId: number,
    expectedPhase: PiFirstPrPhase,
    jobId: number,
    generation: number,
    updatedAt: number
  ): Promise<boolean> {
    if (!Number.isInteger(jobId) || jobId <= 0) return false;
    if (!Number.isInteger(generation) || generation < 0) return false;
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) return false;
    const rows = asRows<{ job_id: unknown }>(
      await this.sql.unsafe(
        `UPDATE pi_first_pr_publications
         SET job_id = $5,
             record = record || jsonb_build_object('jobId', $5, 'generation', $6, 'updatedAt', $7),
             updated_at = $8::timestamptz
         WHERE forge = $1 AND owner = $2 AND repo = $3 AND issue_number = $4
           AND job_id = $9
           AND record->>'phase' = $10
           AND record->>'phase' <> 'stopped'
           AND CASE WHEN jsonb_typeof(record->'generation') = 'number'
                    THEN (record->'generation')::text::numeric < $6::numeric
                    ELSE false END
         RETURNING job_id`,
        [
          key.forge,
          key.owner,
          key.repo,
          key.issueNumber,
          jobId,
          generation,
          updatedAt,
          new Date(updatedAt).toISOString(),
          expectedJobId,
          expectedPhase,
        ]
      )
    );
    return rows.length > 0;
  }

  async transition(key: PiFirstPrKey, expected: readonly PiFirstPrPhase[], record: PiFirstPrRecord): Promise<boolean> {
    if (expected.length === 0) return false;
    const rows = asRows<{ job_id: unknown }>(
      await this.sql.unsafe(
        `UPDATE pi_first_pr_publications
         SET record = $6::jsonb, updated_at = $7::timestamptz
         WHERE forge = $1 AND owner = $2 AND repo = $3 AND issue_number = $4
           AND job_id = $5 AND record->>'phase' = ANY($8::text[])
           AND NOT (record->>'phase' = ($6::jsonb->>'phase')
             AND record->>'schedulingAttempted' = 'true'
             AND ($6::jsonb->>'schedulingAttempted') = 'true')
         RETURNING job_id`,
        [
          key.forge,
          key.owner,
          key.repo,
          key.issueNumber,
          record.jobId,
          // Same ::jsonb rule as `create`: bind the object itself so the row
          // stays a JSONB object and `record->>'phase' = ANY(...)` can match
          // exactly one winning claim. The NOT guard keeps the same-phase
          // scheduling claim single-winner once `schedulingAttempted` lands.
          cloneRecord(record),
          new Date(record.updatedAt).toISOString(),
          [...expected],
        ]
      )
    );
    return rows.length > 0;
  }

  async clear(key: PiFirstPrKey, expected: readonly PiFirstPrPhase[]): Promise<boolean> {
    if (expected.length === 0) return false;
    const rows = asRows<{ job_id: unknown }>(
      await this.sql.unsafe(
        `DELETE FROM pi_first_pr_publications
         WHERE forge = $1 AND owner = $2 AND repo = $3 AND issue_number = $4
           AND record->>'phase' = ANY($5::text[])
         RETURNING job_id`,
        [key.forge, key.owner, key.repo, key.issueNumber, [...expected]]
      )
    );
    return rows.length > 0;
  }
}
