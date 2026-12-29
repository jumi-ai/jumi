/**
 * Durable red-CI escalation claims (issue #1497).
 *
 * A worker escalation is admitted together with the one same-head
 * `followup-body` review slot under the worker's lease and working-issue
 * generation fence. The claim is the single source of coverage: the snapshot,
 * follow-ups, abort retries and the reviewer bypass all read it, matched by
 * repository, pull, head and check. Claims live in the shared job ledger's
 * `review_escalations` table (memory twin in tests), so separate worker and
 * reviewer homes/processes see the same admitted claim. Release is idempotent
 * and kept retryable; a pending maintainer hold retains coverage.
 */

import type { PublishedReviewOutcome } from "./review_effective.ts";
import type { ReviewJobRecord } from "./review_jobs.ts";
import { LatchFenceRejected, LatchFenceUnsupported, type SkipLatchFence } from "./skip_latches.ts";
import type { SqlClient } from "./sql_client.ts";
import { countMaintainerQuestionFindings } from "./verdict.ts";

type EscalationClaimState = "active" | "held" | "released";

export interface EscalationClaimRecord {
  reviewJobId: number;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  check: string;
  reason: string;
  issueNumber: number;
  generation: number;
  state: EscalationClaimState;
}

export interface WorkerEscalationFence {
  jobId: number;
  leasedBy: string;
  generation: number;
  recordFenceFailure?: (failure: { kind: "rejected" | "unsupported"; error: Error }) => void;
}

export interface EscalationAdmissionInput {
  fence: WorkerEscalationFence;
  owner: string;
  repo: string;
  prNumber: number;
  issueNumber: number;
  headSha: string;
  check: string;
  reason: string;
  prUpdatedAt?: string;
  nowMs?: number;
}

export type EscalationAdmissionResult =
  | {
      status: "admitted";
      reviewJobId: number;
      check: string;
      reason: string;
      created: boolean;
      idempotent: boolean;
    }
  | {
      status: "refused";
      why: "ordinary" | "running" | "conflict" | "stale";
      message: string;
    };

export interface EscalationCoverageInput {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
}

export interface EscalationIssueHeadCoverageInput {
  owner: string;
  repo: string;
  issueNumber: number;
  headSha: string;
}

export interface AdmittedClaimInput extends EscalationCoverageInput {
  reviewJobId: number;
  failedNames: readonly string[];
}

export interface SettleEscalationClaimInput extends EscalationCoverageInput {
  reviewJobId: number;
  outcome: "hold" | "release";
}

export interface EscalationClaimStore {
  admitEscalationReview(input: EscalationAdmissionInput): Promise<EscalationAdmissionResult>;
  listCoverage(input: EscalationCoverageInput): Promise<EscalationClaimRecord[]>;
  listIssueHeadCoverage(input: EscalationIssueHeadCoverageInput): Promise<EscalationClaimRecord[]>;
  findAdmittedClaim(input: AdmittedClaimInput): Promise<EscalationClaimRecord | undefined>;
  settleClaim(input: SettleEscalationClaimInput): Promise<void>;
}

const REVIEW_ESCALATIONS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS review_escalations (
  review_job_id BIGINT PRIMARY KEY,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  check_name TEXT NOT NULL,
  reason TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  generation BIGINT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'held', 'released')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS review_escalations_identity
  ON review_escalations (owner, repo, pr_number, head_sha, check_name);

CREATE INDEX IF NOT EXISTS review_escalations_issue_head
  ON review_escalations (owner, repo, issue_number, head_sha);
`;

export async function migrateReviewEscalations(tx: SqlClient): Promise<void> {
  await tx.unsafe(REVIEW_ESCALATIONS_SCHEMA_SQL);
}

function normalizeEscalationCheck(name: string): string {
  return name.trim();
}

/** True when a saved outcome posted the maintainer-hold pending status. */
export function outcomeMaintainerHold(outcome: PublishedReviewOutcome): boolean {
  if (outcome.state !== "success" || outcome.maintainerQuestionsHoldEnabled === false) return false;
  if ((outcome.postedState ?? outcome.state) !== "pending") return false;
  return countMaintainerQuestionFindings(outcome.comment, { singleFilePath: outcome.singleFilePath }) > 0;
}

function normalizedFailureSet(names: readonly string[]): Set<string> {
  return new Set(names.map(normalizeEscalationCheck).filter((name) => name.length > 0));
}

/** Filter checks covered by durable claims (matched by repo, pull, head, check). */
export function filterEscalationCoveredChecks<T extends { name: string }>(
  checks: readonly T[],
  claims: readonly Pick<EscalationClaimRecord, "check">[]
): { remaining: T[]; coveredNames: string[] } {
  const covered = new Set(claims.map((claim) => normalizeEscalationCheck(claim.check)).filter(Boolean));
  if (covered.size === 0) return { remaining: [...checks], coveredNames: [] };
  const coveredNames = new Set<string>();
  const remaining = checks.filter((check) => {
    const normalized = normalizeEscalationCheck(check.name);
    if (!covered.has(normalized)) return true;
    coveredNames.add(normalized);
    return false;
  });
  return { remaining, coveredNames: [...coveredNames] };
}

const PROMOTE_CLEAR_ERROR_PREFIXES = [
  "ci-wait-pending:",
  "ci-wait-absent:",
  "strict-refresh-wait:",
  "conflict-wait:",
  "conflict-lookup-retry:",
] as const;
const PROMOTE_CLEAR_WAIT_PREFIXES = [...PROMOTE_CLEAR_ERROR_PREFIXES, "ci-lookup-retry:"] as const;
const PROMOTE_CLEAR_WAIT_PATTERNS = PROMOTE_CLEAR_WAIT_PREFIXES.map((prefix) => `${prefix}%`);
const PROMOTE_CLEAR_ERROR_PATTERNS = PROMOTE_CLEAR_ERROR_PREFIXES.map((prefix) => `${prefix}%`);

function isPromotedWaitError(error: string | null | undefined): boolean {
  return Boolean(error && PROMOTE_CLEAR_ERROR_PREFIXES.some((prefix) => error.startsWith(prefix)));
}

function isPromotedWaitMarker(error: string | null | undefined): boolean {
  return Boolean(error && PROMOTE_CLEAR_WAIT_PREFIXES.some((prefix) => error.startsWith(prefix)));
}

function promotionForWaitingRow(
  row: { leasedUntil: number | null | undefined; error: string | null | undefined },
  now: number
): { leasedUntil: number | null; error: string | null } | undefined {
  if (row.leasedUntil == null || row.leasedUntil <= now) return undefined;
  const error = row.error ?? null;
  if (!isPromotedWaitMarker(error)) return undefined;
  return { leasedUntil: null, error: isPromotedWaitError(error) ? null : error };
}

function bodyOnlyDelivery(delivery: string | null | undefined): boolean {
  return typeof delivery === "string" && delivery.startsWith("followup-body-");
}

function escalationReviewDelivery(prNumber: number, headSha: string): string {
  return `followup-body-${prNumber}-${headSha}`;
}

export interface MemoryEscalationHost {
  rows: ReviewJobRecord[];
  nextRowId(): number;
  latchGeneration(owner: string, repo: string, issueNumber: number): number;
  clearSits(owner: string, repo: string, prNumber: number): Promise<unknown>;
  runExclusive<T>(fn: () => T | Promise<T>): Promise<T>;
}

export class MemoryEscalationClaimStore implements EscalationClaimStore {
  private readonly claims = new Map<number, EscalationClaimRecord>();

  constructor(private readonly host: MemoryEscalationHost) {}

  releaseActiveForRow(reviewJobId: number): void {
    const claim = this.claims.get(reviewJobId);
    if (claim?.state === "active") claim.state = "released";
  }

  releaseActiveForRows(reviewJobIds: readonly number[]): void {
    for (const id of reviewJobIds) this.releaseActiveForRow(id);
  }

  private effectiveClaim(claim: EscalationClaimRecord): boolean {
    if (claim.state === "released") return false;
    if (this.host.latchGeneration(claim.owner, claim.repo, claim.issueNumber) !== claim.generation) return false;
    const row = this.host.rows.find((candidate) => candidate.id === claim.reviewJobId);
    if (!row || row.state === "cancelled") return false;
    return claim.state === "held" || row.state === "queued" || row.state === "leased";
  }

  admitEscalationReview(input: EscalationAdmissionInput): Promise<EscalationAdmissionResult> {
    return this.host.runExclusive(async () => {
      validateFenceShape(input.fence);
      const check = normalizeEscalationCheck(input.check);
      const reason = input.reason;
      const now = input.nowMs ?? Date.now();
      const worker = this.host.rows.find((row) => row.id === input.fence.jobId);
      if (
        !worker ||
        worker.state !== "leased" ||
        worker.leasedBy !== input.fence.leasedBy ||
        worker.owner !== input.owner ||
        worker.repo !== input.repo ||
        worker.issueNumber !== input.issueNumber
      ) {
        throw new LatchFenceRejected(`escalation admission fence rejected for job ${input.fence.jobId}`);
      }
      if (this.host.latchGeneration(input.owner, input.repo, input.issueNumber) !== input.fence.generation) {
        throw new LatchFenceRejected(`escalation admission fence rejected for job ${input.fence.jobId}`);
      }
      const jobKey = `${input.owner}/${input.repo}#${input.prNumber}:${input.headSha}`;
      const active = this.host.rows.filter(
        (row) => row.kind === "review" && row.jobKey === jobKey && (row.state === "queued" || row.state === "leased")
      );
      if (active.length > 0) {
        const leased = active.find((row) => row.state === "leased");
        if (leased) {
          const claim = this.claims.get(leased.id);
          if (
            bodyOnlyDelivery(leased.delivery) &&
            claim?.state === "active" &&
            claim.owner === input.owner &&
            claim.repo === input.repo &&
            claim.prNumber === input.prNumber &&
            claim.headSha === input.headSha &&
            claim.check === check &&
            claim.reason === reason &&
            claim.issueNumber === input.issueNumber &&
            claim.generation === input.fence.generation
          ) {
            return admittedClaim(claim, false, true);
          }
          return refused("running", `review ${leased.id} is already running for ${jobKey}`);
        }
        const row = active[0] as ReviewJobRecord;
        if (!bodyOnlyDelivery(row.delivery)) {
          return refused("ordinary", `review ${row.id} is an ordinary review for ${jobKey}`);
        }
        const existing = this.claims.get(row.id);
        if (existing?.state === "active") {
          const currentGeneration = this.host.latchGeneration(input.owner, input.repo, existing.issueNumber);
          if (existing.generation === currentGeneration) {
            if (
              existing.owner === input.owner &&
              existing.repo === input.repo &&
              existing.prNumber === input.prNumber &&
              existing.headSha === input.headSha &&
              existing.check === check &&
              existing.reason === reason &&
              existing.issueNumber === input.issueNumber &&
              existing.generation === input.fence.generation
            ) {
              return admittedClaim(existing, false, true);
            }
            return refused("conflict", `review ${row.id} already carries a conflicting escalation claim`);
          }
          existing.state = "released";
        } else if (existing?.state === "held") {
          return refused("conflict", `review ${row.id} already holds an escalation claim`);
        }
        const claim: EscalationClaimRecord = {
          reviewJobId: row.id,
          owner: input.owner,
          repo: input.repo,
          prNumber: input.prNumber,
          headSha: input.headSha,
          check,
          reason,
          issueNumber: input.issueNumber,
          generation: input.fence.generation,
          state: "active",
        };
        this.claims.set(row.id, claim);
        const promote = promotionForWaitingRow(row, now);
        if (promote) {
          row.leasedUntil = promote.leasedUntil;
          row.error = promote.error;
          row.updatedAt = now;
        }
        return admittedClaim(claim, false, false);
      }
      for (const claim of this.claims.values()) {
        if (
          claim.owner === input.owner &&
          claim.repo === input.repo &&
          claim.prNumber === input.prNumber &&
          claim.headSha === input.headSha &&
          claim.check === check &&
          this.effectiveClaim(claim)
        ) {
          return refused("conflict", `escalation claim already covers ${check} on ${jobKey}`);
        }
      }
      const incomingTs = input.prUpdatedAt ? Date.parse(input.prUpdatedAt) : null;
      if (
        incomingTs != null &&
        Number.isFinite(incomingTs) &&
        this.host.rows.some(
          (row) =>
            row.kind === "review" &&
            row.owner === input.owner &&
            row.repo === input.repo &&
            row.prNumber === input.prNumber &&
            row.jobKey !== jobKey &&
            (row.state === "queued" || row.state === "leased") &&
            row.prUpdatedAt != null &&
            row.prUpdatedAt > incomingTs
        )
      ) {
        return refused(
          "stale",
          `a newer review is already in flight for ${input.owner}/${input.repo}#${input.prNumber}`
        );
      }
      for (const row of this.host.rows) {
        if (
          row.kind === "review" &&
          row.owner === input.owner &&
          row.repo === input.repo &&
          row.prNumber === input.prNumber &&
          row.state === "queued" &&
          row.jobKey !== jobKey &&
          (incomingTs == null || row.prUpdatedAt == null || row.prUpdatedAt <= incomingTs)
        ) {
          row.state = "cancelled";
          row.updatedAt = now;
          this.releaseActiveForRow(row.id);
        }
      }
      const row: ReviewJobRecord = {
        id: this.host.nextRowId(),
        jobKey,
        kind: "review",
        owner: input.owner,
        repo: input.repo,
        prNumber: input.prNumber,
        headSha: input.headSha,
        issueNumber: null,
        payload: null,
        delivery: escalationReviewDelivery(input.prNumber, input.headSha),
        state: "queued",
        attempt: 0,
        leasedBy: null,
        leasedUntil: null,
        resultMarkdown: null,
        resultReason: null,
        error: null,
        pendingStatusAt: null,
        publishedAt: null,
        prUpdatedAt: incomingTs != null && Number.isFinite(incomingTs) ? incomingTs : null,
        cancelRequested: false,
        createdAt: now,
        updatedAt: now,
      };
      this.host.rows.push(row);
      const claim: EscalationClaimRecord = {
        reviewJobId: row.id,
        owner: input.owner,
        repo: input.repo,
        prNumber: input.prNumber,
        headSha: input.headSha,
        check,
        reason,
        issueNumber: input.issueNumber,
        generation: input.fence.generation,
        state: "active",
      };
      this.claims.set(row.id, claim);
      await this.host.clearSits(input.owner, input.repo, input.prNumber);
      return admittedClaim(claim, true, false);
    });
  }

  listCoverage(input: EscalationCoverageInput): Promise<EscalationClaimRecord[]> {
    return this.host.runExclusive(() =>
      [...this.claims.values()]
        .filter(
          (claim) =>
            claim.owner === input.owner &&
            claim.repo === input.repo &&
            claim.prNumber === input.prNumber &&
            claim.headSha === input.headSha &&
            this.effectiveClaim(claim)
        )
        .map((claim) => ({ ...claim }))
    );
  }

  listIssueHeadCoverage(input: EscalationIssueHeadCoverageInput): Promise<EscalationClaimRecord[]> {
    return this.host.runExclusive(() =>
      [...this.claims.values()]
        .filter(
          (claim) =>
            claim.owner === input.owner &&
            claim.repo === input.repo &&
            claim.issueNumber === input.issueNumber &&
            claim.headSha === input.headSha &&
            this.effectiveClaim(claim)
        )
        .map((claim) => ({ ...claim }))
    );
  }

  findAdmittedClaim(input: AdmittedClaimInput): Promise<EscalationClaimRecord | undefined> {
    return this.host.runExclusive(() => {
      const claim = this.claims.get(input.reviewJobId);
      if (!claim || claim.state !== "active") return undefined;
      if (
        claim.owner !== input.owner ||
        claim.repo !== input.repo ||
        claim.prNumber !== input.prNumber ||
        claim.headSha !== input.headSha
      ) {
        return undefined;
      }
      if (this.host.latchGeneration(claim.owner, claim.repo, claim.issueNumber) !== claim.generation) return undefined;
      const row = this.host.rows.find((candidate) => candidate.id === input.reviewJobId);
      if (!row || (row.state !== "queued" && row.state !== "leased")) return undefined;
      if (!normalizedFailureSet(input.failedNames).has(claim.check)) return undefined;
      return { ...claim };
    });
  }

  settleClaim(input: SettleEscalationClaimInput): Promise<void> {
    return this.host.runExclusive(() => {
      const claim = this.claims.get(input.reviewJobId);
      if (!claim) return;
      if (
        claim.owner !== input.owner ||
        claim.repo !== input.repo ||
        claim.prNumber !== input.prNumber ||
        claim.headSha !== input.headSha
      ) {
        return;
      }
      if (input.outcome === "hold") {
        if (claim.state === "active" || claim.state === "held") claim.state = "held";
        return;
      }
      if (claim.state === "active" || claim.state === "held") claim.state = "released";
    });
  }
}

function refused(why: "ordinary" | "running" | "conflict" | "stale", message: string): EscalationAdmissionResult {
  return { status: "refused", why, message };
}

function admittedClaim(claim: EscalationClaimRecord, created: boolean, idempotent: boolean): EscalationAdmissionResult {
  return {
    status: "admitted",
    reviewJobId: claim.reviewJobId,
    check: claim.check,
    reason: claim.reason,
    created,
    idempotent,
  };
}

function validateFenceShape(fence: SkipLatchFence): void {
  if (!Number.isInteger(fence.jobId) || fence.jobId <= 0) {
    throw new LatchFenceRejected(`invalid escalation fence jobId ${JSON.stringify(fence.jobId)}`);
  }
  if (typeof fence.leasedBy !== "string" || fence.leasedBy.length === 0) {
    throw new LatchFenceRejected("invalid escalation fence leasedBy");
  }
  if (!Number.isInteger(fence.generation) || fence.generation < 0) {
    throw new LatchFenceRejected(`invalid escalation fence generation ${JSON.stringify(fence.generation)}`);
  }
}

function rowText(value: unknown): string {
  return value == null ? "" : String(value);
}

function rowNumber(value: unknown): number {
  if (value == null || value === "") return 0;
  if (value instanceof Date) return value.getTime();
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function rowDateMs(value: unknown): number | null {
  if (value == null || value === "") return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" || typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function pgClaim(row: Record<string, unknown>): EscalationClaimRecord {
  return {
    reviewJobId: rowNumber(row.review_job_id),
    owner: rowText(row.owner),
    repo: rowText(row.repo),
    prNumber: rowNumber(row.pr_number),
    headSha: rowText(row.head_sha),
    check: rowText(row.check_name),
    reason: rowText(row.reason),
    issueNumber: rowNumber(row.issue_number),
    generation: rowNumber(row.generation),
    state: rowText(row.state) as EscalationClaimState,
  };
}

function pgRows<T = Record<string, unknown>>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

/**
 * Read the issue latch generation under a share lock, creating the absent row
 * first so the lock decides ordering with `clearIssueSkipLatch`'s generation
 * bump within this transaction. Mirrors the fenced latch write in
 * `PgSkipLatchStore.put`.
 */
async function lockSkipLatchGeneration(
  tx: SqlClient,
  owner: string,
  repo: string,
  issueNumber: number
): Promise<number> {
  await tx.unsafe(
    `INSERT INTO issue_skip_latches (owner, repo, issue_number)
     VALUES ($1, $2, $3)
     ON CONFLICT (owner, repo, issue_number) DO NOTHING`,
    [owner, repo, issueNumber]
  );
  const rows = pgRows<{ generation: unknown }>(
    await tx.unsafe(
      `SELECT generation FROM issue_skip_latches
       WHERE owner = $1 AND repo = $2 AND issue_number = $3
       FOR SHARE`,
      [owner, repo, issueNumber]
    )
  );
  return rows[0] ? rowNumber(rows[0].generation) : 0;
}

export async function releaseActiveEscalationClaimsTx(tx: SqlClient, reviewJobIds: readonly number[]): Promise<void> {
  for (const id of reviewJobIds) {
    await tx.unsafe(
      `UPDATE review_escalations SET state = 'released', updated_at = NOW()
       WHERE review_job_id = $1 AND state = 'active'`,
      [id]
    );
  }
}

export async function releaseCancelledReviewEscalationClaimsTx(
  tx: SqlClient,
  owner: string,
  repo: string,
  prNumber: number,
  exceptJobKey?: string
): Promise<void> {
  await tx.unsafe(
    `UPDATE review_escalations SET state = 'released', updated_at = NOW()
     WHERE state = 'active'
       AND review_job_id IN (
         SELECT id FROM review_jobs
         WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND kind = 'review' AND state = 'cancelled'
           AND ($4::text IS NULL OR job_key <> $4)
       )`,
    [owner, repo, prNumber, exceptJobKey ?? null]
  );
}

export class PgEscalationClaimStore implements EscalationClaimStore {
  constructor(private readonly sql: SqlClient) {}

  async admitEscalationReview(input: EscalationAdmissionInput): Promise<EscalationAdmissionResult> {
    validateFenceShape(input.fence);
    const check = normalizeEscalationCheck(input.check);
    const reason = input.reason;
    const prUpdatedAt = input.prUpdatedAt ?? null;
    const jobKey = `${input.owner}/${input.repo}#${input.prNumber}:${input.headSha}`;
    const outcome = await this.sql.begin(async (tx) => {
      const workerRows = pgRows<{
        id: unknown;
        state: unknown;
        leased_by: unknown;
        owner: unknown;
        repo: unknown;
        issue_number: unknown;
      }>(
        await tx.unsafe(
          `SELECT id, state, leased_by, owner, repo, issue_number FROM review_jobs WHERE id = $1 FOR SHARE`,
          [input.fence.jobId]
        )
      );
      const worker = workerRows[0];
      if (
        !worker ||
        rowText(worker.state) !== "leased" ||
        rowText(worker.leased_by) !== input.fence.leasedBy ||
        rowText(worker.owner) !== input.owner ||
        rowText(worker.repo) !== input.repo ||
        rowNumber(worker.issue_number) !== input.issueNumber
      ) {
        return { kind: "fence" as const };
      }
      const generation = await lockSkipLatchGeneration(tx, input.owner, input.repo, input.issueNumber);
      if (generation !== input.fence.generation) return { kind: "fence" as const };
      const active = pgRows<{
        id: unknown;
        state: unknown;
        delivery: unknown;
        error: unknown;
        leased_until: unknown;
      }>(
        await tx.unsafe(
          `SELECT id, state, delivery, error, leased_until FROM review_jobs
           WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND head_sha = $4 AND kind = 'review'
             AND state IN ('queued', 'leased')
           ORDER BY id
           FOR UPDATE`,
          [input.owner, input.repo, input.prNumber, input.headSha]
        )
      );
      if (active.length > 0) {
        const leased = active.find((row) => rowText(row.state) === "leased");
        if (leased) {
          const leasedId = rowNumber(leased.id);
          const claimRows = pgRows(
            await tx.unsafe(`SELECT * FROM review_escalations WHERE review_job_id = $1`, [leasedId])
          );
          const claim = claimRows[0] ? pgClaim(claimRows[0]) : undefined;
          if (
            bodyOnlyDelivery(rowText(leased.delivery)) &&
            claim?.state === "active" &&
            claim.owner === input.owner &&
            claim.repo === input.repo &&
            claim.prNumber === input.prNumber &&
            claim.headSha === input.headSha &&
            claim.check === check &&
            claim.reason === reason &&
            claim.issueNumber === input.issueNumber &&
            claim.generation === input.fence.generation
          ) {
            return { kind: "admitted" as const, result: admittedClaim(claim, false, true) };
          }
          return {
            kind: "refused" as const,
            result: refused("running", `review ${leasedId} is already running for ${jobKey}`),
          };
        }
        const row = active[0] as {
          id: unknown;
          state: unknown;
          delivery: unknown;
          error: unknown;
          leased_until: unknown;
        };
        const rowId = rowNumber(row.id);
        if (!bodyOnlyDelivery(rowText(row.delivery))) {
          return {
            kind: "refused" as const,
            result: refused("ordinary", `review ${rowId} is an ordinary review for ${jobKey}`),
          };
        }
        const claimRows = pgRows(await tx.unsafe(`SELECT * FROM review_escalations WHERE review_job_id = $1`, [rowId]));
        const existing = claimRows[0] ? pgClaim(claimRows[0]) : undefined;
        if (existing?.state === "active") {
          const existingGeneration = await lockSkipLatchGeneration(
            tx,
            existing.owner,
            existing.repo,
            existing.issueNumber
          );
          if (existing.generation === existingGeneration) {
            if (
              existing.owner === input.owner &&
              existing.repo === input.repo &&
              existing.prNumber === input.prNumber &&
              existing.headSha === input.headSha &&
              existing.check === check &&
              existing.reason === reason &&
              existing.issueNumber === input.issueNumber &&
              existing.generation === input.fence.generation
            ) {
              return { kind: "admitted" as const, result: admittedClaim(existing, false, true) };
            }
            return {
              kind: "refused" as const,
              result: refused("conflict", `review ${rowId} already carries a conflicting escalation claim`),
            };
          }
          await tx.unsafe(
            `UPDATE review_escalations SET state = 'released', updated_at = NOW() WHERE review_job_id = $1`,
            [rowId]
          );
        } else if (existing?.state === "held") {
          return {
            kind: "refused" as const,
            result: refused("conflict", `review ${rowId} already holds an escalation claim`),
          };
        }
        const claim: EscalationClaimRecord = {
          reviewJobId: rowId,
          owner: input.owner,
          repo: input.repo,
          prNumber: input.prNumber,
          headSha: input.headSha,
          check,
          reason,
          issueNumber: input.issueNumber,
          generation: input.fence.generation,
          state: "active",
        };
        if (claimRows[0]) {
          await tx.unsafe(
            `UPDATE review_escalations
             SET owner = $2, repo = $3, pr_number = $4, head_sha = $5, check_name = $6, reason = $7,
                 issue_number = $8, generation = $9, state = 'active', updated_at = NOW()
             WHERE review_job_id = $1`,
            [
              rowId,
              claim.owner,
              claim.repo,
              claim.prNumber,
              claim.headSha,
              claim.check,
              claim.reason,
              claim.issueNumber,
              claim.generation,
            ]
          );
        } else {
          await tx.unsafe(
            `INSERT INTO review_escalations
               (review_job_id, owner, repo, pr_number, head_sha, check_name, reason, issue_number, generation, state)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active')`,
            [
              claim.reviewJobId,
              claim.owner,
              claim.repo,
              claim.prNumber,
              claim.headSha,
              claim.check,
              claim.reason,
              claim.issueNumber,
              claim.generation,
            ]
          );
        }
        const leasedUntilMs = rowDateMs(row.leased_until);
        const promote = promotionForWaitingRow(
          { leasedUntil: leasedUntilMs, error: rowText(row.error) || null },
          input.nowMs ?? Date.now()
        );
        if (promote) {
          await tx.unsafe(
            `UPDATE review_jobs
             SET leased_until = CASE WHEN leased_until > NOW() AND error LIKE ANY($2::text[]) THEN NULL ELSE leased_until END,
                 error = CASE WHEN leased_until > NOW() AND error LIKE ANY($3::text[]) THEN NULL ELSE error END,
                 updated_at = NOW()
             WHERE id = $1`,
            [rowId, PROMOTE_CLEAR_WAIT_PATTERNS, PROMOTE_CLEAR_ERROR_PATTERNS]
          );
        }
        return { kind: "admitted" as const, result: admittedClaim(claim, false, false) };
      }
      const existingClaims = pgRows(
        await tx.unsafe(
          `SELECT e.* FROM review_escalations e
           JOIN review_jobs r ON r.id = e.review_job_id
           LEFT JOIN issue_skip_latches l
             ON l.owner = e.owner AND l.repo = e.repo AND l.issue_number = e.issue_number
           WHERE e.owner = $1 AND e.repo = $2 AND e.pr_number = $3 AND e.head_sha = $4 AND e.check_name = $5
             AND e.state IN ('active', 'held')
             AND COALESCE(l.generation, 0) = e.generation
             AND r.state <> 'cancelled'
             AND (e.state = 'held' OR r.state IN ('queued', 'leased'))
           LIMIT 1`,
          [input.owner, input.repo, input.prNumber, input.headSha, check]
        )
      );
      if (existingClaims[0]) {
        return {
          kind: "refused" as const,
          result: refused("conflict", `escalation claim already covers ${check} on ${jobKey}`),
        };
      }
      if (prUpdatedAt != null) {
        const newer = pgRows(
          await tx.unsafe(
            `SELECT 1 AS one FROM review_jobs
             WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND kind = 'review'
               AND job_key <> $4 AND state IN ('queued', 'leased')
               AND pr_updated_at IS NOT NULL AND pr_updated_at > $5::timestamptz
             LIMIT 1`,
            [input.owner, input.repo, input.prNumber, jobKey, prUpdatedAt]
          )
        );
        if (newer.length > 0) {
          return {
            kind: "refused" as const,
            result: refused(
              "stale",
              `a newer review is already in flight for ${input.owner}/${input.repo}#${input.prNumber}`
            ),
          };
        }
      }
      const insertedRows = pgRows<{ id: unknown }>(
        await tx.unsafe(
          `INSERT INTO review_jobs (
             job_key, kind, owner, repo, pr_number, head_sha, delivery, state, attempt, pr_updated_at
           ) VALUES ($1, 'review', $2, $3, $4, $5, $6, 'queued', 0, $7::timestamptz)
           RETURNING id`,
          [
            jobKey,
            input.owner,
            input.repo,
            input.prNumber,
            input.headSha,
            escalationReviewDelivery(input.prNumber, input.headSha),
            prUpdatedAt,
          ]
        )
      );
      const reviewJobId = rowNumber(insertedRows[0]?.id);
      await tx.unsafe(
        `UPDATE review_jobs SET state = 'cancelled', updated_at = NOW()
         WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND kind = 'review' AND state = 'queued' AND job_key <> $4
           AND ($5::timestamptz IS NULL OR pr_updated_at IS NULL OR pr_updated_at <= $5::timestamptz)`,
        [input.owner, input.repo, input.prNumber, jobKey, prUpdatedAt]
      );
      await releaseCancelledReviewEscalationClaimsTx(tx, input.owner, input.repo, input.prNumber, jobKey);
      await tx.unsafe(`DELETE FROM router_sits WHERE owner = $1 AND repo = $2 AND number = $3`, [
        input.owner,
        input.repo,
        input.prNumber,
      ]);
      const claim: EscalationClaimRecord = {
        reviewJobId,
        owner: input.owner,
        repo: input.repo,
        prNumber: input.prNumber,
        headSha: input.headSha,
        check,
        reason,
        issueNumber: input.issueNumber,
        generation: input.fence.generation,
        state: "active",
      };
      await tx.unsafe(
        `INSERT INTO review_escalations
           (review_job_id, owner, repo, pr_number, head_sha, check_name, reason, issue_number, generation, state)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active')`,
        [
          claim.reviewJobId,
          claim.owner,
          claim.repo,
          claim.prNumber,
          claim.headSha,
          claim.check,
          claim.reason,
          claim.issueNumber,
          claim.generation,
        ]
      );
      return { kind: "admitted" as const, result: admittedClaim(claim, true, false) };
    });
    if (outcome.kind === "fence") {
      throw new LatchFenceRejected(`escalation admission fence rejected for job ${input.fence.jobId}`);
    }
    return outcome.result;
  }

  async listCoverage(input: EscalationCoverageInput): Promise<EscalationClaimRecord[]> {
    const rows = pgRows(
      await this.sql.unsafe(
        `SELECT e.* FROM review_escalations e
         JOIN review_jobs r ON r.id = e.review_job_id
         LEFT JOIN issue_skip_latches l
           ON l.owner = e.owner AND l.repo = e.repo AND l.issue_number = e.issue_number
         WHERE e.owner = $1 AND e.repo = $2 AND e.pr_number = $3 AND e.head_sha = $4
           AND e.state IN ('active', 'held')
           AND COALESCE(l.generation, 0) = e.generation
           AND r.state <> 'cancelled'
           AND (e.state = 'held' OR r.state IN ('queued', 'leased'))
         ORDER BY e.review_job_id`,
        [input.owner, input.repo, input.prNumber, input.headSha]
      )
    );
    return rows.map((row) => pgClaim(row));
  }

  async listIssueHeadCoverage(input: EscalationIssueHeadCoverageInput): Promise<EscalationClaimRecord[]> {
    const rows = pgRows(
      await this.sql.unsafe(
        `SELECT e.* FROM review_escalations e
         JOIN review_jobs r ON r.id = e.review_job_id
         LEFT JOIN issue_skip_latches l
           ON l.owner = e.owner AND l.repo = e.repo AND l.issue_number = e.issue_number
         WHERE e.owner = $1 AND e.repo = $2 AND e.issue_number = $3 AND e.head_sha = $4
           AND e.state IN ('active', 'held')
           AND COALESCE(l.generation, 0) = e.generation
           AND r.state <> 'cancelled'
           AND (e.state = 'held' OR r.state IN ('queued', 'leased'))
         ORDER BY e.review_job_id`,
        [input.owner, input.repo, input.issueNumber, input.headSha]
      )
    );
    return rows.map((row) => pgClaim(row));
  }

  async findAdmittedClaim(input: AdmittedClaimInput): Promise<EscalationClaimRecord | undefined> {
    const rows = pgRows(
      await this.sql.unsafe(
        `SELECT e.* FROM review_escalations e
         JOIN review_jobs r ON r.id = e.review_job_id
         LEFT JOIN issue_skip_latches l
           ON l.owner = e.owner AND l.repo = e.repo AND l.issue_number = e.issue_number
         WHERE e.review_job_id = $1 AND e.owner = $2 AND e.repo = $3
           AND e.pr_number = $4 AND e.head_sha = $5
           AND e.state = 'active'
           AND COALESCE(l.generation, 0) = e.generation
           AND r.state IN ('queued', 'leased')
         LIMIT 1`,
        [input.reviewJobId, input.owner, input.repo, input.prNumber, input.headSha]
      )
    );
    const claim = rows[0] ? pgClaim(rows[0]) : undefined;
    if (!claim) return undefined;
    if (!normalizedFailureSet(input.failedNames).has(claim.check)) return undefined;
    return claim;
  }

  async settleClaim(input: SettleEscalationClaimInput): Promise<void> {
    const nextState = input.outcome === "hold" ? "held" : "released";
    await this.sql.unsafe(
      `UPDATE review_escalations
       SET state = $6, updated_at = NOW()
       WHERE review_job_id = $1 AND owner = $2 AND repo = $3 AND pr_number = $4 AND head_sha = $5
         AND state IN ('active', 'held')`,
      [input.reviewJobId, input.owner, input.repo, input.prNumber, input.headSha, nextState]
    );
  }
}

function isEscalationClaimStore(value: unknown): value is EscalationClaimStore {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.admitEscalationReview === "function" &&
    typeof candidate.listCoverage === "function" &&
    typeof candidate.listIssueHeadCoverage === "function" &&
    typeof candidate.findAdmittedClaim === "function" &&
    typeof candidate.settleClaim === "function"
  );
}

/**
 * Resolve the shared escalation claim store from the first candidate that is
 * a claim store itself or carries one under `.escalations`. Keeps the
 * documented option > ledger > queue precedence in one place for every
 * wiring site.
 */
export function escalationClaimsFrom(...candidates: unknown[]): EscalationClaimStore | undefined {
  for (const candidate of candidates) {
    if (isEscalationClaimStore(candidate)) return candidate;
    if (!candidate || typeof candidate !== "object") continue;
    const nested = (candidate as { escalations?: unknown }).escalations;
    if (isEscalationClaimStore(nested)) return nested;
  }
  return undefined;
}

/**
 * Check names covered by effective claims for one issue head across all
 * pulls. Settlement uses this so the shared issue CI latch never marks a
 * check another pull's claim covers handled during unrelated work. An
 * unreadable store returns undefined so the caller leaves checks unmarked
 * instead of treating a lookup error as empty coverage.
 */
export async function issueHeadCoverageChecks(
  store: EscalationClaimStore | undefined,
  input: EscalationIssueHeadCoverageInput
): Promise<string[] | undefined> {
  if (!store) return [];
  try {
    const claims = await store.listIssueHeadCoverage(input);
    return claims.map((claim) => normalizeEscalationCheck(claim.check)).filter((name) => name.length > 0);
  } catch {
    return undefined;
  }
}

/**
 * Require the shared escalation claim store and the current worker lease
 * fence before attempting admission. Missing wiring fails closed rather than
 * writing latch coverage that reviewers ignore.
 */
export function requireEscalationAdmission(
  claimStore: EscalationClaimStore | undefined,
  fence: WorkerEscalationFence | undefined
): { claimStore: EscalationClaimStore; fence: WorkerEscalationFence } {
  if (!claimStore) throw new Error("escalation admission requires the shared escalation claim store");
  if (!fence) throw new Error("escalation admission requires the current worker lease fence");
  return { claimStore, fence };
}

/**
 * Admit a worker escalation with bounded retry for an uncertain (non-fence)
 * failure. Fence rejections are never retried and report through the worker's
 * fence failure recorder; a refusal is returned immediately. The admission is
 * idempotent by identity, so a retry after an ambiguous commit reconciles the
 * same review/claim instead of duplicating it.
 */
export async function admitEscalationWithRetry(
  store: EscalationClaimStore,
  input: EscalationAdmissionInput,
  log: (message: string) => void,
  attempts = 3
): Promise<EscalationAdmissionResult> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await store.admitEscalationReview(input);
    } catch (err) {
      if (err instanceof LatchFenceRejected || err instanceof LatchFenceUnsupported) {
        input.fence.recordFenceFailure?.({
          kind: err instanceof LatchFenceUnsupported ? "unsupported" : "rejected",
          error: err instanceof Error ? err : new Error(String(err)),
        });
        throw err;
      }
      lastError = err;
      if (attempt < attempts) {
        log(
          `escalation admission uncertain for ${input.owner}/${input.repo}#${input.prNumber}@${input.headSha}; retrying (${attempt}/${attempts})`
        );
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Decide whether a review row may bypass `CI failed`. Only the row's own
 * admitted claim can bypass, and only while its check is in the live failed
 * list. A missing claim store or row identity fails closed; a coverage read
 * error propagates so the caller retries without consuming the review.
 */
export async function bypassCiFailedForAdmittedReview(input: {
  store: EscalationClaimStore | undefined;
  reviewJobId: number | undefined;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  failedNames: readonly string[];
  action: string | undefined;
  skipReason: string | undefined;
  bodyOnlyAction: string;
  ciFailedReason: string;
}): Promise<EscalationClaimRecord | undefined> {
  if (
    input.action !== input.bodyOnlyAction ||
    input.skipReason !== input.ciFailedReason ||
    !input.store ||
    input.reviewJobId === undefined
  ) {
    return undefined;
  }
  return input.store.findAdmittedClaim({
    owner: input.owner,
    repo: input.repo,
    prNumber: input.prNumber,
    headSha: input.headSha,
    reviewJobId: input.reviewJobId,
    failedNames: input.failedNames,
  });
}
