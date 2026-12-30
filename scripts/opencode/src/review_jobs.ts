import { buildApiKeySpendView, renderApiKeySpendMetrics, resolveApiKeyUsdCap } from "./api_key_spend.ts";
import * as apiKeySpendStore from "./api_key_spend_store.ts";
import {
  AUTOMERGE_RECONCILE_SCHEMA_SQL,
  type AutomergeReconcileStore,
  MemoryAutomergeReconcileStore,
  PgAutomergeReconcileStore,
} from "./automerge_reconcile.ts";
import {
  ensureRecoveryTables,
  handleRecoveryReopen as handleRecoveryReopenForJobs,
  isRecoveryReopenAction,
} from "./board_recovery_closure.ts";
import {
  CI_ABSENT_WAIT_PREFIX,
  CI_LOOKUP_RETRY_PREFIX,
  CI_PENDING_REASON,
  CI_PENDING_WAIT_PREFIX,
  isCiLookupRetryMarker,
  isCiWaitMarker,
} from "./ci.ts";
import {
  applyQueuedCiWaitChangeMemory,
  applyQueuedCiWaitChangePg,
  listQueuedCiWaitPendingMemory,
  listQueuedCiWaitPendingPg,
  type QueuedCiWaitChange,
  type QueuedCiWaitPendingRow,
  type QueuedCiWaitScanOptions,
} from "./ci_wait_row_store.ts";
import {
  listTerminalFollowUpsMemory,
  listTerminalFollowUpsPg,
  listTerminalImplementsMemory,
  listTerminalImplementsPg,
  listTerminalReviewsMemory,
  memoryFollowUpKickAccess,
  pgFollowUpKickAccess,
  queueFailedFollowUpKick,
} from "./followup_kick.ts";
import {
  FOLLOW_UP_WAKE_CAUSES_SCHEMA_SQL,
  type FollowUpWakeCauseStore,
  MemoryFollowUpWakeCauseStore,
  PgFollowUpWakeCauseStore,
  resolveFollowUpWakeCauseId,
} from "./followup_wake_causes.ts";
import { GITHUB_RATE_LIMIT_WAIT_PREFIX, isGithubRateLimitWaitMarker } from "./github_rate_limit.ts";
import { isVisibilityWaitMarker, VISIBILITY_WAIT_PREFIX } from "./github_visibility.ts";
import { type HandoffStore, ISSUE_HANDOFFS_SCHEMA_SQL, MemoryHandoffStore, PgHandoffStore } from "./handoff.ts";
import {
  GITHUB_PR_READ_INFRA_MARKER_SUFFIX,
  INFRA_BREAKER_CONSECUTIVE,
  INFRA_BREAKER_COOLDOWN_MS,
  INFRA_RETRY_PREFIX,
  isGithubPrReadInfraMarker,
  isInfraRetryMarker,
} from "./infra.ts";
import * as issueWorkStore from "./issue_work_store.ts";
import {
  disabledKickWhy,
  isKickableReviewRow,
  isReviewStuckLatchReason,
  kickReasonOf,
  STUCK_KICK_ALIASES,
} from "./kick.ts";
import {
  LIMIT_WAIT_NOTICES_SCHEMA_SQL,
  type LimitWaitNoticeStore,
  MemoryLimitWaitNoticeStore,
  memoryListQueuedLimitWaitRows,
  PgLimitWaitNoticeStore,
  pgListQueuedLimitWaitRows,
  type QueuedLimitWaitRow,
} from "./limit_wait_comment_store.ts";
import { memoryMergeDefaultClearShouldClear } from "./merge_default_clear.ts";
import * as modelRunLimit from "./model_run_limit.ts";
import * as mrs from "./model_run_store.ts";
import { type PiAttemptStamp, piAttemptStampFromRecord, piAttemptStampToRecord } from "./pi_attempt.ts";
import { PI_CONFLICT_BASE_MOVED_PREFIX } from "./pi_conflict_retry.ts";
import { PI_FINAL_RETRY_PREFIX } from "./pi_final_retry.ts";
import {
  MemoryPiFirstPrPublicationStore,
  PgPiFirstPrPublicationStore,
  PI_FIRST_PR_PUBLICATION_SCHEMA_SQL,
  type PiFirstPrPublicationStore,
} from "./pi_first_pr_store.ts";
import { PI_FOLLOWUP_ABORT_RECOVERY_SCHEMA_SQL } from "./pi_followup_abort_store.ts";
import {
  isPiCreditWaitMarker,
  MemoryPiPoolHoldStore,
  PgPiPoolHoldStore,
  PI_CREDIT_WAIT_PREFIXES,
  PI_POOL_HOLD_COLUMNS,
  PI_POOL_HOLDS_SCHEMA_SQL,
  type PiPoolHoldStore,
} from "./pi_pool_hold.ts";
import { parseSkipWhy } from "./pr_decision.ts";
import {
  MemoryProvenanceStore,
  PgProvenanceStore,
  PROVENANCE_SCHEMA_SQL,
  type ProvenanceStore,
  widenPublicationIntentsStatusCheck,
} from "./provenance.ts";
import { MemoryPushConfirmStore, PUSH_CONFIRM_SCHEMA_SQL, type PushConfirmStore } from "./push_confirm.ts";
import { PgPushConfirmStore } from "./push_confirm_store_pg.ts";
import type { EnqueueResult } from "./queue.ts";
import { QUOTA_WAIT_PREFIX } from "./quota.ts";
import * as quotaLedger from "./quota_ledger.ts";
import * as quotaRecoveryLedger from "./quota_recovery_ledger.ts";
import { canonicalKickCoords, type RequeueForgeSnapshot, requeueForgeRefusal } from "./requeue_gate.ts";
import { BODY_ONLY_REVIEW_ACTION, isTerminalSkipReason, type PersistReviewResult, reviewJobKey } from "./review.ts";
import {
  CONFLICT_LOOKUP_RETRY_PREFIX,
  CONFLICT_WAIT_PREFIX,
  isConflictLookupRetryMarker,
  isConflictWaitMarker,
} from "./review_conflict.ts";
import type { PublishedReviewOutcome } from "./review_effective.ts";
import {
  type EscalationClaimStore,
  MemoryEscalationClaimStore,
  migrateReviewEscalations,
  PgEscalationClaimStore,
  releaseActiveEscalationClaimsTx,
  releaseCancelledReviewEscalationClaimsTx,
} from "./review_escalations.ts";
import type { NewReviewFindingRow, ReviewFindingTotalsRow } from "./review_findings.ts";
import {
  findingForgeMatches,
  mapMemoryFindingRow,
  mapPgFindingRow,
  normalizeForgeParam,
  type RecordFindingResponseOpts,
  type ReviewFindingRow,
  selectStrictFindingTarget,
} from "./review_jobs_findings.ts";
import {
  MemoryReviewLimitWaitNoticeStore,
  PgReviewLimitWaitNoticeStore,
  REVIEW_LIMIT_WAIT_NOTICES_SCHEMA_SQL,
  type ReviewLimitWaitNoticeStore,
} from "./review_limit_wait_store.ts";
import * as publishRow from "./review_publish_row.ts";
import { applyMemoryRecoveryOutcome, recoveryOutcomeField, savePgRecoveryOutcome } from "./review_recovery_store.ts";
import type { ReviewSuggestionCounts, ReviewSuggestionTotalsRow } from "./review_suggestions.ts";
import type { ReviewRecord } from "./review_verdict_store.ts";
import * as roundCapSettlement from "./round_cap_settlement.ts";
import * as roundCapSitRepair from "./round_cap_sit_repair.ts";
import {
  CLOSED_PULLS_SCHEMA_SQL,
  MAINTAINER_WAITS_SCHEMA_SQL,
  MemoryRouterSitStore,
  PgRouterSitStore,
  ROUTER_SITS_SCHEMA_SQL,
  type RouterSitStore,
} from "./router_sits.ts";
import {
  type DurationRow,
  type ExitCountRow,
  type NewRunUsageRow,
  RUN_USAGE_SCHEMA_SQL,
  type RunnerExitCountRow,
  type RunnerQuotaResetRow,
  type SessionTotalRow,
  type TokenTotalRow,
} from "./run_usage.ts";
import {
  ISSUE_SKIP_LATCHES_SCHEMA_SQL,
  LedgerMemorySkipLatchStore,
  type MemorySkipLatchStore,
  PgSkipLatchStore,
  type SkipLatchStore,
} from "./skip_latches.ts";
import { createBunSqlClient, pgTextArrayLiteral, type SqlClient, wrapSqlError } from "./sql_client.ts";
import { isStrictRefreshWaitMarker, STRICT_REFRESH_WAIT_PREFIX } from "./strict_refresh.ts";
import {
  cancelStrictRefreshSupersededFollowUpsPg,
  isStrictRefreshMergeOnlyPayload,
  preservesOrdinaryFollowUpForStrictRefresh,
} from "./strict_refresh_followup.ts";
import { transferStrictSlotOnEnqueue } from "./strict_refresh_obligation.ts";
import {
  MemoryStrictRefreshSlotStore,
  migrateStrictRefreshSlots,
  PgStrictRefreshSlotStore,
  type StrictRefreshSlotStore,
} from "./strict_refresh_queue.ts";
import { deleteReviewStuckLatch } from "./stuck.ts";
import * as stuckKickTargetModule from "./stuck_kick_target.ts";
import { type QuotaReading, SubscriptionQuotaStore } from "./subscription_quota.ts";
import { isExternalIssueJob } from "./tracker.ts";
import type { IssueJob, IssueJobTrigger, ReviewJob } from "./types.ts";
import { assertValidIssueJobForEnqueue } from "./worker_intent.ts";
import {
  asRows,
  cancelMemoryWorkerJobsForPull,
  isClosedPrObsoleteReason,
  isFollowUpKind,
  num,
  parkMemoryObsoleteFollowUp,
  parkPgObsoleteFollowUp,
  payloadGeneration,
  payloadGenerationNumberExpr,
  payloadGenerationTextExpr,
  payloadObjectScalarPredicate,
  pgCancelWorkerJobsForPull,
  pgLatchGenerationTx,
  pgLockWakeKeys,
  pgPayloadGeneration,
  pgPromoteOldestPendingTx,
  settleMemoryCancelledFollowUp,
  settlePgCancelledFollowUp,
  str,
  WAKE_PARK_CANCELLED,
  WAKE_PARK_DROPPED,
  WAKE_PARK_GENERATION_RESET,
  WAKE_PARK_OBSOLETE_HEAD,
} from "./worker_pr_close.ts";

export { isQueueUnavailable, QueueUnavailableError } from "./sql_client.ts";

const REVIEW_JOB_STATES = ["queued", "leased", "succeeded", "skipped", "failed", "cancelled"] as const;
export type ReviewJobState = (typeof REVIEW_JOB_STATES)[number];

const JOB_KINDS = ["review", "implement", "follow-up", "conflict"] as const;
export type JobKind = (typeof JOB_KINDS)[number];
export const REVIEW_KIND: JobKind = "review";
export const WORKER_JOB_KINDS: readonly JobKind[] = ["implement", "follow-up", "conflict"];

/** An `implement` due this long stops deferring to follow-up/conflict work (#1543);
 * due time counts from `leased_until` (timer/limit expiry) or creation. */
const WORKER_PRIORITY_IMPLEMENT_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Fence refusal from `markCancelled`: the `leased_by`/`state = 'leased'`
 * update matched zero rows, so the caller provably did not commit the
 * cancellation. Distinct from an unknown outcome (a throw after commit,
 * e.g. a lost acknowledgement), where the caller must reread durable row
 * state before treating the cancellation as its own settlement.
 */
export class MarkCancelledRefusedError extends Error {
  constructor(id: number) {
    super(`cannot mark cancelled for job ${id}`);
    this.name = "MarkCancelledRefusedError";
  }
}

export function isMarkCancelledRefusedError(err: unknown): err is MarkCancelledRefusedError {
  return err instanceof MarkCancelledRefusedError;
}

/**
 * Fence refusal from `markPublished`/`markPublishedWithHandover`: the
 * `leased_by`/`state = 'leased'` update matched zero rows, so nothing was
 * committed. Same refusal-vs-unknown distinction as
 * `MarkCancelledRefusedError`.
 */
export class MarkPublishedRefusedError extends Error {
  constructor(id: number) {
    super(`cannot mark published for job ${id}`);
    this.name = "MarkPublishedRefusedError";
  }
}

export function isMarkPublishedRefusedError(err: unknown): err is MarkPublishedRefusedError {
  return err instanceof MarkPublishedRefusedError;
}

export interface IssueJobPayload {
  issueNumber: number;
  title: string;
  body: string;
  htmlUrl: string;
  issueUpdatedAt: string;
  defaultBranch: string;
  cloneUrl: string;
  action: string;
  trigger?: IssueJobTrigger;
  generation?: number;
  /**
   * Merge-only follow-up: only bring the branch up to date with the default
   * branch, push, and stop. Persisted so a strict-refresh wake that loses a
   * lease race still runs as a merge-only refresh once the writer finishes.
   */
  mergeOnly?: boolean;
  /** Strict-refresh merge-only (same merge-only path plus strict rechecks). */
  strictRefresh?: boolean;
  /** Base tip seen when a strict-refresh job was enqueued (dedupe/debug). */
  strictBaseSha?: string;
  tracker?: string;
  trackerId?: string;
  trackerUrl?: string;
  issueAuthor?: string;
  issueAuthorPermission?: string;
}

export const MAX_ATTEMPTS_REASON = "Jumi review failed: max attempts exceeded";
export const WORKER_MAX_ATTEMPTS_REASON = "Jumi failed: max attempts exceeded";
/**
 * Consecutive reclaim-publish failures that settle a still-leased row to
 * `failed` instead of expiring the lease for another retry. A permanently
 * failing publish (gone repo/installation/PR, closed or merged PR) settles on
 * the first failure; a transient-looking error loops at most this many
 * reclaim passes so it cannot spin forever like the 404 loop in #810.
 */
export const RECLAIM_PUBLISH_MAX_FAILURES = 5;
export const HEARTBEAT_MS = 30_000;
/** Max `updated_at` age for a leased holder to count as live in
 * `oldestQueuedAgeSeconds` (workers heartbeat every `HEARTBEAT_MS`). */
export const LIVE_WORKER_HOLDER_MAX_AGE_MS = 5 * 60 * 1000;
export const QUEUE_POLL_MS = 1_000;
export const RECLAIM_LEASED_BY = "reclaim";
const RECLAIM_PREFIX = `${RECLAIM_LEASED_BY}:`;
/** A reclaim publication claim owns its row only while `leasedBy` equals its token. */
export function isReclaimOwner(leasedBy: string | null | undefined): boolean {
  return leasedBy === RECLAIM_LEASED_BY || (typeof leasedBy === "string" && leasedBy.startsWith(RECLAIM_PREFIX));
}
/** Unique owner per reclaim publication claim; the `:suffix` keeps the `reclaim` prefix for old readers. */
export function makeReclaimOwner(): string {
  try {
    return `${RECLAIM_PREFIX}${crypto.randomUUID()}`;
  } catch {
    return `${RECLAIM_PREFIX}${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
  }
}

/**
 * Bounded reasons for a lost lease attempt (issue #994). Every reclaim that
 * throws away running time records exactly one of these; a reclaim of a
 * cancel-requested row (settles to `cancelled`) records nothing.
 */
const JOB_RECLAIM_REASONS = ["lease_expired_requeued", "lease_expired_exhausted", "shutdown_released"] as const;
type JobReclaimReason = (typeof JOB_RECLAIM_REASONS)[number];

function isJobReclaimReason(value: string | null | undefined): value is JobReclaimReason {
  return value === "lease_expired_requeued" || value === "lease_expired_exhausted" || value === "shutdown_released";
}

/** One durable reclaim event: the lost attempt's kind, reason, and running time. */
export interface NewJobReclaimRow {
  kind: JobKind;
  reason: JobReclaimReason;
  /** Seconds the lost attempt had been running when it was reclaimed/released. */
  leasedSeconds: number;
}

/** Ledger totals for one `{kind, reason}` reclaim series. */
export interface JobReclaimTotalRow {
  kind: string;
  reason: string;
  count: number;
  leasedSeconds: number;
}

export const JOB_RECLAIMS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS jumi_job_reclaims (
  id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  leased_seconds DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS jumi_job_reclaims_kind_reason
  ON jumi_job_reclaims (kind, reason);
`;

/** Elapsed running time for a lost attempt, in seconds. Unknown start reads as 0. */
function leasedSecondsSince(startedAt: number | null | undefined, nowMs: number): number {
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt)) return 0;
  const elapsed = (nowMs - startedAt) / 1000;
  if (!Number.isFinite(elapsed) || elapsed < 0) return 0;
  return elapsed;
}

/** Prefix for a terminal implement skipped behind open issue dependencies. */
const BLOCKED_ON_PREFIX = "blocked on ";

/** True when a terminal implement reason is a dependency-blocked row. */
export function isBlockedOnReason(reason: string | null | undefined): boolean {
  return typeof reason === "string" && reason.startsWith(BLOCKED_ON_PREFIX);
}

export type { PersistReviewResult };

/**
 * Router-side CI gating for review rows. When set, the row is stored as
 * waiting for CI (`leased_until` in the future + wait marker in `error`) so
 * control's `peekRunnable`/`lease` skips it without forge access. A later
 * CI-completion wake for the same head promotes it via a plain `enqueue`
 * (no wait opts). No schema change: reuses the existing not-before column.
 */
export interface EnqueueReviewOpts {
  /** Not-before ms for a waiting row. */
  waitUntilMs?: number;
  /** `ci-wait-pending:*` or `ci-wait-absent:*` marker for a waiting row. */
  waitMarker?: string;
  /** Test seam for `Date.now()`. */
  nowMs?: number;
}

export interface ReviewJobRecord {
  id: number;
  jobKey: string;
  kind: JobKind;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  issueNumber: number | null;
  payload: IssueJobPayload | null;
  delivery: string;
  state: ReviewJobState;
  attempt: number;
  leasedBy: string | null;
  leasedUntil: number | null;
  /**
   * When the current attempt started running (ms since epoch). Set on every
   * `lease`/`leaseJobById`, preserved across heartbeats and `expireLease`,
   * cleared when the row leaves `leased` for `queued`/`cancelled`/terminal.
   * Absent (NULL) on rows written before the reclaim-metrics rollout and
   * read as absent; a reclaim of such a row records 0 leased seconds.
   */
  leasedStartedAt?: number | null;
  resultMarkdown: string | null;
  /** Formatted runner stamp for the spawn that produced `resultMarkdown`. */
  resultRunner?: string | null;
  /**
   * Typed form of `resultMarkdown` as produced by `ReviewVerdictStore.toRecord()`.
   * Only present when the persisted markdown is byte-identical to the store's
   * `toMarkdown()`; otherwise the row omits it. Old rows predate the column
   * and read as absent. Nothing reads it yet.
   */
  resultJson?: ReviewRecord | null;
  /** Durable effective outcome snapshot for Pi Gitea recovery (jumi#1382). */
  recoveryOutcome?: PublishedReviewOutcome | null;
  resultReason: string | null;
  error: string | null;
  /**
   * Consecutive reclaim-publish failures on this row (see
   * `RECLAIM_PUBLISH_MAX_FAILURES`). Absent on rows written before #810 and
   * read as 0. Never set by the runner path; only the router's reclaim
   * publish failure path bumps it, and a terminal settle ends its use.
   */
  reclaimPublishFailures?: number | null;
  /**
   * Additive attempt-mode stamp (`legacy` today, `pi` in the future).
   * Absent (NULL) on rows written before the harness-mode rollout and read
   * as `legacy` for compatibility. Set on `saveResult`; never inferred from
   * forge and never changed for a live session (a mode change needs a fresh,
   * fenced attempt).
   */
  harnessMode?: string | null;
  /**
   * Additive Pi attempt stamp (jumi#939): named profile, role, model,
   * actual funding route (pool + payer), and outcome, plus the available
   * token/cache/reasoning usage. Every field is absent (never zero-filled)
   * on rows written before the rollout and reads as absent for
   * compatibility. Set on `saveResult` alongside `harnessMode`; never
   * inferred from forge, never carries secrets, content, or per-session
   * metric labels.
   */
  piProfile?: string | null;
  piRole?: string | null;
  piModel?: string | null;
  piFundingPool?: string | null;
  piPayer?: string | null;
  piOutcome?: string | null;
  /** Stated input tokens; absent (not zero) when the provider stated none. */
  piTokensInput?: number | null;
  /** Stated cached-input tokens; absent when unstated. */
  piTokensCacheRead?: number | null;
  /** Stated output tokens; absent when unstated. */
  piTokensOutput?: number | null;
  /** Stated cache-write tokens; absent when unstated. */
  piTokensCacheWrite?: number | null;
  /** Stated reasoning tokens; absent when unstated. */
  piTokensReasoning?: number | null;
  pendingStatusAt: number | null;
  publishedAt: number | null;
  prUpdatedAt: number | null;
  /** A same-key review wake arrived while this row was leased; a CI-wait skip requeues instead of finishing. */
  rewakeRequested?: boolean;
  /**
   * Unassign arrived while this row was leased. The router sets it (see
   * `cancelQueuedForIssue`); the one-shot job observes it on its next
   * heartbeat, stops the child, posts the same `stopped` cleanup as
   * `cancelIssueWork`, and settles the row via `markCancelled`.
   */
  cancelRequested: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ReclaimResult {
  requeued: ReviewJobRecord[];
  publish: ReviewJobRecord[];
}

export interface ForceExpireLeaseExpected {
  generation: number;
  attempt: number;
  leasedBy: string | null;
}

export interface PeekRunnableExclude {
  id: number;
  generation: number;
  attempt: number;
}

export interface ReviewJobStore extends modelRunLimit.ModelRunCapacityStore, issueWorkStore.IssueWorkCapacityStore {
  readonly escalations: EscalationClaimStore;
  recordRunnerQuotaReading?(reading: QuotaReading): Promise<void>;
  listRunnerQuotaReadings?(): Promise<QuotaReading[]>;
  wakeQuotaRestWaiters?(limitNames: readonly string[], now?: Date): Promise<number>;
  migrate(): Promise<void>;
  /** Job-mode check: fail clearly when the schema is too old. Never migrates. */
  assertSchema?(): Promise<void>;
  enqueue(job: ReviewJob, opts?: EnqueueReviewOpts): Promise<EnqueueResult>;
  enqueueIssue(job: IssueJob): Promise<EnqueueResult>;
  drop(key: string): Promise<boolean>;
  lease(
    leasedBy: string,
    leaseMs: number,
    now?: Date,
    kinds?: readonly JobKind[]
  ): Promise<ReviewJobRecord | undefined>;
  /**
   * One-shot lease for a single ledger row id. Same conditions as `lease()`:
   * the row must be `queued`, its not-before time (`leased_until`) must have
   * passed, no other leased worker row may hold the same issue, and the caller
   * checks the shared role gate before calling. Returns the leased row, or the
   * reason the row could not be leased (logged by the one-shot runner, exit 0).
   */
  leaseJobById(
    id: number,
    leasedBy: string,
    leaseMs: number,
    now?: Date
  ): Promise<{ leased: true; row: ReviewJobRecord } | { leased: false; reason: string }>;
  heartbeat(id: number, leasedBy: string, leaseMs: number, now?: Date): Promise<boolean>;
  expireLease(id: number, leasedBy: string, now?: Date, failedRunner?: string | null): Promise<boolean>;
  /**
   * Reclaim-publish failure accounting (#810). Bumps the row's
   * `reclaimPublishFailures` counter, refreshes `error`/`result_reason` with
   * the latest publish error, and keeps the reclaim lease held so the caller
   * can either settle `failed` (permanent error or the retry bound) or
   * `expireLease` for another pass. Returns the new consecutive count.
   */
  recordReclaimPublishFailure(id: number, leasedBy: string, publishError: string, now?: Date): Promise<number>;
  /**
   * Dispatch-only fast path for a dead pod (#359): mark a still-leased row
   * expired when it still matches what the dispatcher observed (generation,
   * attempt, lease owner), so the next reclaim moves it within seconds
   * instead of waiting for `LEASE_MS`. State, attempt, and error are
   * untouched; reclaim still counts the attempt and applies `MAX_JOB_ATTEMPTS`.
   * A row that changed after observation is left untouched (`false`).
   */
  forceExpireLease(id: number, expected: ForceExpireLeaseExpected, now?: Date): Promise<boolean>;
  /**
   * Dispatch peek with the same runnable conditions as `lease()` (not the
   * `queued` count, which includes backoff rows and same-issue-held rows):
   * `queued`, not-before passed, and no same-issue worker lease held.
   * Reviews oldest-first; worker kinds use the `lease()` tier order
   * (follow-up/conflict and 24h-due implements first). No state change:
   * the one-shot Job leases the row itself.
   * `exclude` holds current Job identities from a valid inventory; matching
   * rows are skipped before the limit so free slots fill past AlreadyExists
   * rows. Only a valid inventory may supply exclusions: an unreadable list
   * skips the tick before this is called.
   */
  peekRunnable(
    kinds: readonly JobKind[],
    limit: number,
    now?: Date,
    exclude?: readonly PeekRunnableExclude[]
  ): Promise<ReviewJobRecord[]>;
  requeueInfra(
    id: number,
    leasedBy: string,
    backoffMs: number,
    marker: string,
    now?: Date,
    failedRunner?: string | null,
    /**
     * Additive attempt-mode stamp for the requeued row. Quota holds requeue
     * without a `saveResult`, so a Pi quota attempt carries its stamp here;
     * legacy callers omit it and the row keeps its existing stamp columns.
     */
    stamp?: { harnessMode?: unknown; piAttempt?: PiAttemptStamp },
    /** Optional payload-generation fence for credit deferrals. */
    fence?: { generation?: number }
  ): Promise<boolean>;
  releaseLease(id: number, leasedBy: string): Promise<boolean>;
  /**
   * Shutdown release for SIGTERM/SIGINT (issue #994): the same fenced
   * `queued` transition as `releaseLease`, plus one durable
   * `shutdown_released` reclaim event with the attempt's running time. No
   * attempt is consumed. Requires a current, uncancelled row still leased to
   * this owner with no saved result or terminal error; identity, generation,
   * attempt and prior retry state stay intact. Returns false when the row is
   * not releasable (legacy callers fall back to `expireLease` like the old
   * shutdown path; the Pi shutdown contract rereads and leaves reclaim to it).
   */
  shutdownRelease(id: number, leasedBy: string, now?: Date): Promise<boolean>;
  /** Restore the pending `pi-final-retry` marker on a still-leased, uncancelled row after
   * shutdown interrupted the consumed final attempt; fenced on the exact `spent` marker,
   * no state transition or reclaim event so the caller then runs one `shutdownRelease`. */
  restoreFinalRetryMarker(id: number, leasedBy: string, fromMarker: string, toMarker: string): Promise<boolean>;
  /**
   * Clear the exact fresh-Pi-PR-lookup retry marker on a still-leased,
   * uncancelled row with no saved result, after a successful admission
   * read resets the lookup ladder. Fenced on the exact marker; no state
   * transition. Optional so partial store doubles in tests can omit it.
   */
  clearFreshPrLookupMarker?(id: number, leasedBy: string, fromMarker: string): Promise<boolean>;
  saveResult(id: number, leasedBy: string, result: PersistReviewResult): Promise<void>;
  /** Persist the effective recovery outcome snapshot while the row is still leased (jumi#1382). */
  saveRecoveryOutcome?(id: number, leasedBy: string, outcome: PublishedReviewOutcome): Promise<void>;
  markPublished(
    id: number,
    leasedBy: string,
    outcome: { state: "succeeded" | "skipped" | "failed"; reason?: string; parkWakesReason?: string },
    now?: Date
  ): Promise<{ cancelled: boolean; promoted: number; parked: number }>;
  /**
   * Atomic settle plus handover obligation: the same fenced `markPublished`
   * transition and the `review_handover_pending` insert in one transaction
   * (one locked step in memory). Review completion paths use this so a
   * pending-insert failure cannot leave a terminal review with no obligation.
   */
  markPublishedWithHandover(
    id: number,
    leasedBy: string,
    outcome: { state: "succeeded" | "skipped" | "failed"; reason?: string; parkWakesReason?: string },
    publishedStatus: "posted" | "updated" | "skipped",
    now?: Date
  ): Promise<{ cancelled: boolean; promoted: number; parked: number }>;
  /**
   * Durable per-run usage: one row per (runner spawn, model). Called by the
   * engine wrapper before the job completes, so a pod that exits after one
   * job does not take its counters with it. Fail-open: callers swallow errors
   * and never fail the job when this write fails.
   */
  recordRunUsageRows(rows: NewRunUsageRow[]): Promise<void>;
  /** Ledger token sums by (agent_instance, source, model, token_type). */
  getRunUsageTokenTotals(): Promise<TokenTotalRow[]>;
  /** Ledger session sums by (agent_instance, source, model). */
  getRunUsageSessionTotals(): Promise<SessionTotalRow[]>;
  /** Ledger run counts by (kind, exit class), one per spawn attempt. */
  getRunExitCounts(): Promise<ExitCountRow[]>;
  /** Ledger run counts by (kind, runner, outcome), one per spawn attempt, with provider outages split out. */
  getRunRunnerExitCounts(): Promise<RunnerExitCountRow[]>;
  /** Latest quota reset a runner's provider stated, unix seconds. */
  getRunnerQuotaResets(): Promise<RunnerQuotaResetRow[]>;
  /** Ledger run durations by (kind, exit class), one per spawn attempt, for the duration histogram. */
  getRunDurations(): Promise<DurationRow[]>;
  /**
   * Durable lost-lease attempts (issue #994): one row per reclaim that threw
   * away running time (`lease_expired_requeued`, `lease_expired_exhausted`,
   * `shutdown_released`). No repo, job key, pod, or runner labels.
   * Fail-open like usage rows: callers swallow errors and never fail the job.
   */
  recordJobReclaim(rows: NewJobReclaimRow[]): Promise<void>;
  /** Ledger reclaim totals by (kind, reason): counts and summed leased seconds. */
  getJobReclaimTotals(): Promise<JobReclaimTotalRow[]>;
  /**
   * Durable per-review 💡 counts: one row per published review (runner, forge,
   * posted after the cap, dropped by the cap, earlier 💡 not repeated).
   * Fail-open: callers swallow errors and never fail the review when this
   * write fails. Labels stay bounded (runner type, forge); no PR number or
   * repo is stored here.
   */
  recordReviewSuggestions(counts: ReviewSuggestionCounts): Promise<void>;
  /** Ledger 💡 sums by (runner, forge). */
  getReviewSuggestionTotals(): Promise<ReviewSuggestionTotalsRow[]>;
  /**
   * Durable per-finding 🔴/🟡 outcomes: one row per blocking finding of the
   * previous review (forge, owner, repo, PR, severity, reviewer runner,
   * writer runner, review round, outcome). Fail-open like suggestions.
   * Repo-level detail stays in the ledger; metrics aggregate by
   * (runner, forge, severity, outcome).
   */
  recordReviewFindings(rows: NewReviewFindingRow[]): Promise<void>;
  /** Ledger 🔴/🟡 counts by (runner, forge, severity, outcome). */
  getReviewFindingTotals(): Promise<ReviewFindingTotalsRow[]>;
  /**
   * Settle on merge/close: every `repeated` row for the PR becomes
   * `open_at_merge`. Returns the number of rows settled.
   */
  markFindingsOpenAtMerge(owner: string, repo: string, prNumber: number): Promise<number>;
  /**
   * Structured worker pushback for one finding: `fixed`, `unchanged` with a reason, or `needs_maintainer`
   * with a reason. Recorded on the matching ledger row (by fingerprint, else by
   * path+line); returns true when a row was updated.
   */
  recordFindingResponse(opts: RecordFindingResponseOpts): Promise<boolean>;
  /** Fail-open read of durable finding rows for one PR (response attribution). Empty when none. */
  listReviewFindings(owner: string, repo: string, prNumber: number): Promise<ReviewFindingRow[]>;
  reclaimExpired(maxAttempts: number, now?: Date, leaseMs?: number, kinds?: readonly JobKind[]): Promise<ReclaimResult>;
  /**
   * Router cancel for one issue. Queued worker rows become `cancelled`
   * immediately (as before); leased worker rows stay `leased` but are marked
   * `cancel_requested` so the running one-shot job can stop its child, post
   * the `stopped` cleanup, and settle itself via `markCancelled`. Returns the
   * number of queued rows cancelled (leased marks are not counted: the job
   * posts `stopped` when it settles, so the router must not post it twice).
   */
  cancelQueuedForIssue(owner: string, repo: string, issueNumber: number): Promise<number>;
  cancelQueuedForPull(owner: string, repo: string, prNumber: number): Promise<number>; // queued->cancelled, leased->cancel_requested
  /**
   * Close/merge settle for worker rows: queued conflict/follow-up rows for the exact
   * repository and PR number become `cancelled`; leased rows stay `leased` but are
   * flagged `cancel_requested` so the running job settles itself via `markCancelled`.
   * Follow-up wake causes park generation-scoped (`settlingGen + 1`) with no promotion:
   * stale pending triggers never promote and a newer reopen wake stays pending.
   * Implement rows, other PRs, and other repos are untouched. Returns queued rows cancelled.
   */
  cancelWorkerJobsForPull(owner: string, repo: string, prNumber: number): Promise<number>;
  /** True when the router has marked a leased row cancel-requested. Polled on every heartbeat. */
  isCancelRequested(id: number): Promise<boolean>;
  /**
   * One-shot settle for an observed cancel: `leased` (held by `leasedBy`) to
   * `cancelled`, lease cleared, `cancel_requested` cleared. Throws
   * `MarkCancelledRefusedError` when the fence matches no row (this caller
   * provably committed nothing); any other throw is an unknown outcome the
   * caller must reread before treating the cancellation as settled.
   */
  markCancelled(id: number, leasedBy: string, now?: Date): Promise<void>;
  countSucceeded(kind: JobKind, owner: string, repo: string, issueNumber: number): Promise<number>;
  countByState(): Promise<Record<ReviewJobState, number>>;
  countByKindState(): Promise<Record<JobKind, Record<ReviewJobState, number>>>;
  oldestQueuedAgeSeconds(now?: Date): Promise<Record<JobKind, number>>;
  /**
   * Durable count of skip-only review rows (`skipped: CI still pending`).
   * Backstop races still publish these; the CI gate keeps them near zero.
   */
  countCiPendingSkips(): Promise<number>;
  /** Queued review rows currently waiting for CI (not dispatchable). */
  countCiWaiting(now?: Date): Promise<number>;
  get(id: number): Promise<ReviewJobRecord | undefined>;
  /** Queued or leased rows for the operator board. No forge calls. Throws when the ledger is down. */
  listInflight(limit?: number): Promise<ReviewJobRecord[]>;
  /** Terminal review rows for the operator board requeue kick. No forge calls. Throws when the ledger is down. */
  listTerminalReviews(limit?: number): Promise<ReviewJobRecord[]>;
  /** Latest implement attempt per local issue (all states) for the operator board. No forge calls. Throws when the ledger is down. */
  listTerminalImplements?(limit?: number): Promise<ReviewJobRecord[]>;
  /** Latest terminal follow-up row per pull for the operator board failed-follow-up kick. No forge calls. Throws when the ledger is down. */
  listTerminalFollowUps?(limit?: number): Promise<ReviewJobRecord[]>;
  /**
   * Rows where the number is the `prNumber` or the `issueNumber` (issue and
   * pull share one number space), any kind, any state, newest first.
   * Backs the read-only board MCP `issue_history` tool. Capped at 50 rows.
   */
  listRowsForNumber(owner: string, repo: string, number: number, limit?: number): Promise<ReviewJobRecord[]>;
  /** Durable limit wait comment notice records (jumi#1544). */
  limitWaitNotices?: LimitWaitNoticeStore;
  /** Durable review limit-wait status records (jumi#1606). */
  reviewLimitWaitNotices?: ReviewLimitWaitNoticeStore;
  /** Newest queued worker rows watching a limit for one issue or pull request. */
  listQueuedLimitWaitRows?(owner: string, repo: string, number: number): Promise<QueuedLimitWaitRow[]>;
  /** Queued `ci-wait-pending` (plus Gitea `conflict-wait`) review rows for the router probe; bounded scan, no forge calls. */
  listQueuedCiWaitPending(limit?: number, options?: QueuedCiWaitScanOptions): Promise<QueuedCiWaitPendingRow[]>;
  /** Compare-and-swap write on the exact still-queued review row marker; never creates or supersedes rows. */
  applyQueuedCiWaitChange(id: number, expectedMarker: string, change: QueuedCiWaitChange): Promise<boolean>;
  /**
   * Same-commit requeue for a terminal review row, or same-head requeue
   * for a failed follow-up row whose stalled/killed reason matches the
   * kick (the failed follow-up spends no further automatic attempts, so
   * the board kick is its only way back). Bypasses the enqueue terminal
   * no-op: the terminal row is kept and a new queued row with the same
   * job key is inserted. An in-flight row for that key (for a follow-up:
   * any in-flight follow-up for the pull) is a conflict. No push, no CI
   * calls, no empty commit. Records the kick call.
   */
  requeueKick(input: RequeueKickInput): Promise<RequeueKickOutcome>;
  /**
   * Implement retry kick for a no-changes terminal. Bypasses the
   * enqueue terminal no-op: the terminal row is kept and a new queued
   * implement row with the same job key is inserted. Clears the latch
   * (router sit) in the same transaction, then the caller updates the
   * forge label so the forge matches. Never opens a pull request.
   * An in-flight row for that key is a conflict. Shares the review_kicks
   * idempotency key space with requeue/reopen.
   */
  implementKick(input: ImplementKickInput): Promise<ImplementKickOutcome>;
  /**
   * Stuck-latch kick for an open closer. Clears the issue skip
   * latch (bumping the generation and dropping the stuck skip reason plus
   * the worker followup/conflict/ci/stuck latch state, preserving review
   * stuck) and inserts a worker job
   * for the open closer in one transaction; the router sit goes away
   * because that enqueue landed, never via a bare sit delete. A
   * conflict-capped latch (`stuck: cannot resolve conflicts`, including
   * older `stuck: conflict ...` variants) or a currently
   * unmergeable pull queues `conflict` resolution (the same
   * `conflict:<owner>/<repo>#<closer>:<head>` identity the router uses for
   * a conflict wake); any other stuck latch queues `follow-up`. Never opens
   * a pull request, never unassigns, never adds a pickup label: the
   * inserted job is the wake. Shares the review_kicks idempotency key
   * space with requeue/reopen/implement.
   */
  stuckKick(input: StuckKickInput): Promise<StuckKickOutcome>;
  /** Kick audit log. Never served by the board page. */
  listKickLog(limit?: number): Promise<KickLogRecord[]>;
  /** Find a kick log row by idempotency key. Empty key never matches. */
  getKickByIdempotencyKey(key: string): Promise<KickLogRecord | undefined>;
  /**
   * Record a reopen kick call. Never inserts a job: the reopen webhook wake
   * is the enqueue. Used by the close-then-reopen kick for foreign or reuse
   * pulls that must not be pushed.
   */
  recordReopenKick(input: RecordReopenKickInput): Promise<KickLogRecord>;
  /**
   * Record an implement kick call that queued nothing (for example a
   * still-blocked dependency re-check). Never inserts a job. Shares the
   * review_kicks idempotency key space with the other kicks.
   */
  recordImplementKick(input: RecordImplementKickInput): Promise<KickLogRecord>;
  readonly skipLatches: SkipLatchStore;
  readonly sits: RouterSitStore;
  /** Durable writer provenance for published PR heads. Old heads stay unknown; never guessed from prose. */
  readonly provenance: ProvenanceStore;
  /** Durable GitHub Pi first-PR publication record per issue (jumi#1395). */
  readonly firstPrPublications: PiFirstPrPublicationStore;
  /** Previous-round worker notes, keyed by forge/owner/repo/issue. Sibling of the issue latch rows. */
  readonly handoffs: HandoffStore;
  /** Single-slot strict-refresh queue (one active refresh per repo and target branch). */
  readonly strictSlots: StrictRefreshSlotStore;
  /** Durable follow-up wake causes: every accepted distinct cause per follow-up job key. */
  readonly wakeCauses: FollowUpWakeCauseStore;
  /** Durable automerge-cancel verification obligation (at most one per PR). */
  readonly automergeReconcile: AutomergeReconcileStore;
  /** Durable push-confirmation obligation (at most one per PR). */
  readonly pushConfirm: PushConfirmStore;
  /** Durable Pi funding-pool credit holds (router-migrated, shared ledger). */
  readonly piPoolHolds: PiPoolHoldStore;
  readIssueSkipLatch(owner: string, repo: string, issueNumber: number): Promise<IssueSkipLatch>;
  clearIssueSkipLatch(owner: string, repo: string, issueNumber: number): Promise<IssueSkipLatch>;
  setIssueSkipReason(owner: string, repo: string, issueNumber: number, reason: string): Promise<void>;
  settleBlockingRoundCapHandover(
    input: roundCapSettlement.RoundCapHandoverSettlementInput
  ): Promise<roundCapSettlement.RoundCapHandoverSettlementOutcome>;
  listRoundCapLatchedIssues(limit?: number): Promise<roundCapSettlement.RoundCapLatchedIssue[]>;
  repairRoundCapSit(input: roundCapSitRepair.RoundCapSitRepairInput): Promise<boolean>;
  /** Targeted recovery clear: only `skip_reason` cleared, no generation bump. */
  clearMergeDefaultStuckLatchIfUnchanged(
    opts: import("./merge_default_clear.ts").MergeDefaultClearOpts
  ): Promise<boolean>;
  /**
   * Shared CI failure ledger (issue #628). Follow-up fingerprints live in
   * `review_jobs.result_json` (`{ sharedFailures: [...] }`) so no new table
   * is needed. `electSharedFailure` wraps the check-and-record in
   * `pg_advisory_xact_lock` on (repo, fingerprint) for Postgres and an
   * equivalent mutex for the memory store, electing exactly one first PR
   * when a burst fails together.
   */
  listSharedFailures(
    owner: string,
    repo: string,
    sinceMs: number,
    nowMs?: number
  ): Promise<import("./shared_failure.ts").SharedFailureLedgerEntry[]>;
  recordSharedFailures(
    owner: string,
    repo: string,
    prNumber: number,
    headSha: string | undefined,
    entries: Array<{ check: string; fingerprint: string; waiterFor?: number | null }>,
    nowMs?: number
  ): Promise<void>;
  electSharedFailure(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    headSha?: string;
    check: string;
    fingerprint: string;
    nowMs?: number;
    isOpen: (prNumber: number) => boolean | Promise<boolean>;
    isLivePush: (prNumber: number) => boolean | Promise<boolean>;
    isMerged?: (prNumber: number) => boolean | Promise<boolean>;
  }): Promise<{ role: "first" } | { role: "waiter"; firstPr: number }>;
  listWaitersForFirst(
    owner: string,
    repo: string,
    firstPr: number,
    isOpen: (prNumber: number) => boolean | Promise<boolean>
  ): Promise<number[]>;
  /**
   * Ledger-backed share of the infra breaker and quota cooldown, per role.
   * One row per role (`engine`|`worker`); each deployment owns its database.
   * Thresholds match `infra.ts`: 3 consecutive failures open a 60s window,
   * reset when a model is reached. Quota `until` only moves forward.
   * The dispatcher in #359 uses `checkRoleGate` before spawning a one-shot
   * Job; the long-running ticks check it before leasing.
   */
  checkRoleGate(role: RoleGateRole, now?: Date): Promise<RoleGateStatus>;
  /** True when `checkRoleGate` says the role may start work. */
  mayStartWork(role: RoleGateRole, now?: Date): Promise<boolean>;
  recordRoleInfra(role: RoleGateRole, now?: Date): Promise<void>;
  recordRoleSuccess(role: RoleGateRole): Promise<void>;
  recordRoleQuotaWait(role: RoleGateRole, until: Date | number): Promise<void>;
  /** Per-runner cooldowns, persisted alongside the role gate. Best-effort: missing table reads empty. */
  recordRunnerCooldown?(
    role: RoleGateRole,
    runner: string,
    until: Date | number,
    reason?: string,
    source?: string | null,
    fingerprint?: string | null
  ): Promise<void>;
  clearRunnerCooldown?(role: RoleGateRole, runner: string): Promise<void>;
  listRunnerCooldowns?(
    role: RoleGateRole
  ): Promise<
    Array<{ runner: string; untilMs: number; reason: string | null; source: string | null; fingerprint: string | null }>
  >;
}

export interface IssueSkipLatch {
  generation: number;
  skipReason: string | null;
}

/** One board-kick call. This log is not the page: the board GET never returns it. */
export interface KickLogRecord {
  id: number;
  idempotencyKey: string;
  actor: string;
  owner: string;
  repo: string;
  number: number;
  commit: string;
  kick: string;
  result: string;
  terminalJobId: number | null;
  newJobId: number | null;
  createdAt: number;
}

export interface RequeueKickInput {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  /** Must equal the terminal row's current reason. */
  kick: string;
  /** Edge identity. Never taken from the body. */
  actor: string;
  idempotencyKey: string;
  /** Delivery stamp for the new queued row. */
  delivery: string;
  /**
   * Live forge snapshot for the kick gate (#810). Set by the board's requeue
   * kick handler; absent means unchecked. A `notFound` PR, or a closed/merged
   * PR, refuses the kick instead of inserting a job. `canonicalFullName` is
   * the forge's canonical `owner/repo`: when it differs from the terminal
   * row, the new row uses it instead of the stale terminal coordinates.
   */
  forge?: RequeueForgeSnapshot;
}

export type RequeueKickOutcome =
  | {
      status: "ok";
      job: ReviewJobRecord;
      terminalId: number;
      deduped: boolean;
      kickLogId: number;
      /**
       * The review stuck latch reason cleared by this kick, when the terminal
       * row was a review fingerprint latch (`stuck: repeated ...`,
       * `stuck: ping-pong`, same-finding). Null when no latch was cleared.
       * Lets the board log and response record the clear with actor + reason.
       */
      clearedReviewStuck?: string | null;
    }
  | {
      status: "rejected";
      code: "bad-request" | "not-found" | "stale-kick" | "conflict" | "not-kickable" | "still-blocked";
      why: string;
      terminalId: number | null;
      newJobId: number | null;
      kickLogId: number | null;
      /** Set when an idempotent replay returns the first result. */
      deduped?: boolean;
      /** Set on replay so the caller can return the first job without a new insert. */
      job?: ReviewJobRecord;
    };

export interface RecordReopenKickInput {
  owner: string;
  repo: string;
  number: number;
  commit: string;
  kick: string;
  actor: string;
  idempotencyKey: string;
  result: string;
}

/** Reopen kicks share the review_kicks idempotency key space with requeues. */
export function reopenIdempotencyMismatch(
  input: { owner: string; repo: string; number: number; kick: string },
  prior: KickLogRecord
): boolean {
  return (
    prior.owner !== input.owner ||
    prior.repo !== input.repo ||
    prior.number !== input.number ||
    prior.kick !== input.kick
  );
}

export interface ImplementKickInput {
  owner: string;
  repo: string;
  issueNumber: number;
  /** Must be the implement kick id. */
  kick: string;
  /** Edge identity. Never taken from the body. */
  actor: string;
  idempotencyKey: string;
  /** Delivery stamp for the new queued row. */
  delivery: string;
}

export type ImplementKickOutcome = RequeueKickOutcome;

/** Direct kick-log write for a blocked implement that queued nothing. */
export interface RecordImplementKickInput {
  owner: string;
  repo: string;
  issueNumber: number;
  kick: string;
  actor: string;
  idempotencyKey: string;
  result: string;
  terminalJobId: number | null;
  newJobId: number | null;
}

export interface StuckKickInput {
  owner: string;
  repo: string;
  issueNumber: number;
  /** Must be a stuck-latch kick id (stuck, follow-up, followup, stuck-latch). */
  kick: string;
  /** Edge identity. Never taken from the body. */
  actor: string;
  idempotencyKey: string;
  /** Delivery stamp for the new queued row. */
  delivery: string;
  /**
   * Live forge mergeability of the open closer, when the caller looked it up.
   * `false` means the pull is currently unmergeable and the kick queues a
   * `conflict` job even when the latch itself is not a conflict cap. Omitted
   * (or any non-`false` value) keeps the latch-only decision: a conflict-capped
   * latch still queues `conflict`, any other stuck latch queues `follow-up`.
   */
  mergeable?: boolean | null;
  /**
   * Current head SHA of the open closer, when the caller looked it up.
   * Empty/omitted falls back to the terminal row's head SHA for the job key.
   */
  headSha?: string;
  closerPrNumber?: number;
  syntheticPayload?: IssueJobPayload | null;
  terminalReviewJobId?: number | null;
  expectedGeneration?: number;
  expectedSkipReason?: string;
}

export type StuckKickOutcome = RequeueKickOutcome;

/** Stuck kicks share the review_kicks key space; identity is issue-based, commit is always empty. */
export function stuckIdempotencyMismatch(
  input: { owner: string; repo: string; issueNumber: number; kick: string },
  prior: KickLogRecord
): boolean {
  if (prior.owner !== input.owner || prior.repo !== input.repo || prior.number !== input.issueNumber) return true;
  if (prior.kick === input.kick) return false;
  // Aliases address the same operation: a replay under a different alias
  // replays the first result instead of failing as a different kick.
  return !(STUCK_KICK_ALIASES.has(prior.kick.trim()) && STUCK_KICK_ALIASES.has(input.kick.trim()));
}

/**
 * A conflict-capped stuck latch: the closer stopped because conflict
 * resolution hit its round cap (`stuck: cannot resolve conflicts`, including
 * older `stuck: conflict ...` variants). A stuck kick on such a latch queues
 * `conflict` resolution, never `follow-up`: a follow-up job on a green,
 * finding-free head returns `skipped: no unhandled feedback` before any
 * merge-of-default work, so the click would clear the latch and do nothing
 * visible. Matched as a prefix allowlist (not a `conflict` substring) so a
 * future non-cap reason that merely mentions conflicts keeps queuing
 * `follow-up`; the live `mergeable === false` check in `stuckKickJobKind`
 * remains the forge-state override.
 */

/**
 * Which worker job a stuck kick queues. Conflict resolution runs first: a
 * conflict-capped latch or a currently unmergeable pull queues `conflict`
 * (the same `conflict:<owner>/<repo>#<closer>:<head>` identity the router
 * uses for a conflict wake); any other stuck latch queues `follow-up`.
 */
function stuckKickJobKind(input: { mergeable?: boolean | null }, skipReason: string | null): JobKind {
  if (input.mergeable === false) return "conflict";
  if (parseSkipWhy(skipReason).kickKind === "conflict") return "conflict";
  return "follow-up";
}

/** Implement kicks share the review_kicks key space; identity is issue-based, commit is always empty. */
export function implementIdempotencyMismatch(
  input: { owner: string; repo: string; issueNumber: number; kick: string },
  prior: KickLogRecord
): boolean {
  return (
    prior.owner !== input.owner ||
    prior.repo !== input.repo ||
    prior.number !== input.issueNumber ||
    prior.kick !== input.kick
  );
}

function implementIdempotencyMismatchOutcome(
  prior: KickLogRecord
): Extract<RequeueKickOutcome, { status: "rejected" }> {
  return {
    status: "rejected",
    code: "bad-request",
    why: `Idempotency key was already used for ${prior.owner}/${prior.repo}#${prior.number} @ ${prior.commit} with a different kick; use a fresh key for a different item.`,
    terminalId: null,
    newJobId: null,
    kickLogId: null,
  };
}

function emptyIssueSkipLatch(): IssueSkipLatch {
  return { generation: 0, skipReason: null };
}

function issueSkipLatchKey(owner: string, repo: string, issueNumber: number): string {
  return `${owner}/${repo}#${issueNumber}`;
}

/**
 * Idempotency keys are single-use per kick operation. A replay must carry the
 * same item (owner/repo/number/commit/kick); a reused key with different
 * params is a client error, never a replay of the first job.
 */
function kickIdempotencyMismatch(input: RequeueKickInput, prior: KickLogRecord): boolean {
  return (
    prior.owner !== input.owner ||
    prior.repo !== input.repo ||
    prior.number !== input.prNumber ||
    prior.commit !== input.headSha ||
    prior.kick !== input.kick
  );
}

function kickIdempotencyMismatchOutcome(
  input: RequeueKickInput,
  prior: KickLogRecord
): Extract<RequeueKickOutcome, { status: "rejected" }> {
  void input;
  // 400 carries only the rejected item and the prior binding — never the
  // first item's job ids, and never deduped (this is not a replay).
  return {
    status: "rejected",
    code: "bad-request",
    why: `Idempotency key was already used for ${prior.owner}/${prior.repo}#${prior.number} @ ${prior.commit} with a different kick; use a fresh key for a different item.`,
    terminalId: null,
    newJobId: null,
    kickLogId: null,
  };
}

export const REVIEW_JOBS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS review_jobs (
  id BIGSERIAL PRIMARY KEY,
  job_key TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  delivery TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'leased', 'succeeded', 'skipped', 'failed', 'cancelled')),
  attempt INTEGER NOT NULL DEFAULT 0,
  leased_by TEXT,
  leased_until TIMESTAMPTZ,
  result_markdown TEXT,
  result_reason TEXT,
  error TEXT,
  pending_status_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  pr_updated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS review_jobs_inflight_job_key
  ON review_jobs (job_key)
  WHERE state IN ('queued', 'leased');

CREATE INDEX IF NOT EXISTS review_jobs_queued_created
  ON review_jobs (created_at, id)
  WHERE state = 'queued';

CREATE INDEX IF NOT EXISTS review_jobs_leased_until
  ON review_jobs (leased_until)
  WHERE state = 'leased';

ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pr_updated_at TIMESTAMPTZ;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'review';
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS issue_number INTEGER;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS payload JSONB;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS result_runner TEXT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS result_json JSONB;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS recovery_outcome JSONB;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS rewake_requested BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS cancel_requested BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS reclaim_publish_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS harness_mode TEXT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_profile TEXT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_role TEXT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_model TEXT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_funding_pool TEXT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_payer TEXT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_outcome TEXT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_tokens_input BIGINT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_tokens_cache_read BIGINT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_tokens_output BIGINT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_tokens_cache_write BIGINT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_tokens_reasoning BIGINT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS leased_started_at TIMESTAMPTZ;

-- Pre-#1412 writers bound JSON.stringify(payload) to ::jsonb, so Bun stored
-- the object as a jsonb string scalar: JS parsePayload still JSON-parses it,
-- but SQL payload->>'generation' is NULL. Unwrap object scalars in place.
UPDATE review_jobs
SET payload = (payload #>> '{}')::jsonb
WHERE ${payloadObjectScalarPredicate()};

CREATE INDEX IF NOT EXISTS review_jobs_queued_kind_created
  ON review_jobs (kind, created_at, id)
  WHERE state = 'queued';

UPDATE review_jobs
SET state = 'queued', leased_by = NULL, leased_until = NULL, updated_at = NOW()
WHERE id IN (
  SELECT id FROM (
    SELECT id, ROW_NUMBER() OVER (
      PARTITION BY owner, repo, issue_number
      ORDER BY id ASC
    ) AS rn
    FROM review_jobs
    WHERE state = 'leased'
      AND kind IN ('implement', 'follow-up', 'conflict')
      AND issue_number IS NOT NULL
  ) ranked
  WHERE rn > 1
);

CREATE UNIQUE INDEX IF NOT EXISTS review_jobs_leased_worker_issue
  ON review_jobs (owner, repo, issue_number)
  WHERE state = 'leased' AND kind IN ('implement', 'follow-up', 'conflict') AND issue_number IS NOT NULL;

CREATE INDEX IF NOT EXISTS review_jobs_delivery_job_key
  ON review_jobs (delivery, job_key);
`;

const REVIEW_KICKS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS review_kicks (
  id BIGSERIAL PRIMARY KEY,
  idempotency_key TEXT,
  actor TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  commit TEXT NOT NULL,
  kick TEXT NOT NULL,
  result TEXT NOT NULL,
  terminal_job_id BIGINT,
  new_job_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS review_kicks_idempotency_key
  ON review_kicks (idempotency_key)
  WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';
`;

const ROLE_GATES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS role_gates (
  role TEXT PRIMARY KEY,
  infra_consecutive INTEGER NOT NULL DEFAULT 0,
  infra_open_until TIMESTAMPTZ,
  quota_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

const RUNNER_COOLDOWNS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runner_cooldowns (
  role TEXT NOT NULL,
  runner TEXT NOT NULL,
  cooldown_until TIMESTAMPTZ NOT NULL,
  reason TEXT,
  source TEXT,
  fingerprint TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (role, runner)
);
`;

const REVIEW_SUGGESTIONS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS jumi_review_suggestions (
  id BIGSERIAL PRIMARY KEY,
  runner TEXT NOT NULL,
  forge TEXT NOT NULL,
  posted INTEGER NOT NULL DEFAULT 0,
  dropped INTEGER NOT NULL DEFAULT 0,
  addressed INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS jumi_review_suggestions_runner_forge
  ON jumi_review_suggestions (runner, forge);
`;

const REVIEW_FINDINGS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS jumi_review_findings (
  id BIGSERIAL PRIMARY KEY,
  forge TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  severity TEXT NOT NULL,
  reviewer_runner TEXT NOT NULL,
  writer_runner TEXT NOT NULL DEFAULT '',
  review_round INTEGER NOT NULL DEFAULT 1,
  outcome TEXT NOT NULL,
  fingerprint TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  line INTEGER NOT NULL DEFAULT 0,
  worker_status TEXT NOT NULL DEFAULT '',
  worker_reason TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS jumi_review_findings_pr
  ON jumi_review_findings (owner, repo, pr_number);

CREATE INDEX IF NOT EXISTS jumi_review_findings_runner_severity_outcome
  ON jumi_review_findings (reviewer_runner, severity, outcome);
`;

const REVIEW_HANDOVER_PENDING_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS review_handover_pending (
  review_job_id BIGINT PRIMARY KEY,
  published_status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

export type RoleGateRole = "engine" | "worker";

export interface RoleGateStatus {
  role: RoleGateRole;
  mayStart: boolean;
  infraBlocked: boolean;
  quotaBlocked: boolean;
  infraConsecutive: number;
  infraOpenUntil: number | null;
  quotaUntil: number | null;
}

function emptyRoleGateStatus(role: RoleGateRole): RoleGateStatus {
  return {
    role,
    mayStart: true,
    infraBlocked: false,
    quotaBlocked: false,
    infraConsecutive: 0,
    infraOpenUntil: null,
    quotaUntil: null,
  };
}

function roleGateStatusFromMs(input: {
  role: RoleGateRole;
  infraConsecutive: number;
  infraOpenUntil: number | null;
  quotaUntil: number | null;
  nowMs: number;
}): RoleGateStatus {
  const infraBlocked = input.infraOpenUntil != null && input.nowMs < input.infraOpenUntil;
  const quotaBlocked = input.quotaUntil != null && input.nowMs < input.quotaUntil;
  return {
    role: input.role,
    mayStart: !infraBlocked && !quotaBlocked,
    infraBlocked,
    quotaBlocked,
    infraConsecutive: input.infraConsecutive,
    infraOpenUntil: input.infraOpenUntil,
    quotaUntil: input.quotaUntil,
  };
}

/** Fresh Pi PR-admission lookup retry marker prefix (owned here; `pi_fresh_pr_admission.ts` imports it). */
export const PI_FRESH_PR_LOOKUP_PREFIX = "pi-fresh-pr-lookup:";

/** Every queued backoff/wait marker prefix; drives `isBackoffMarker` and its SQL predicate. */
export const BACKOFF_ERROR_PREFIXES = [
  INFRA_RETRY_PREFIX,
  QUOTA_WAIT_PREFIX,
  GITHUB_RATE_LIMIT_WAIT_PREFIX,
  VISIBILITY_WAIT_PREFIX,
  CI_LOOKUP_RETRY_PREFIX,
  CI_PENDING_WAIT_PREFIX,
  CI_ABSENT_WAIT_PREFIX,
  STRICT_REFRESH_WAIT_PREFIX,
  CONFLICT_WAIT_PREFIX,
  CONFLICT_LOOKUP_RETRY_PREFIX,
  PI_CONFLICT_BASE_MOVED_PREFIX,
  PI_FINAL_RETRY_PREFIX,
  ...PI_CREDIT_WAIT_PREFIXES,
  PI_FRESH_PR_LOOKUP_PREFIX,
  modelRunLimit.LIMIT_WAIT_PREFIX,
] as const;

function sqlLikePrefixPattern(prefix: string): string {
  const escaped = prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  return `${escaped.replace(/'/g, "''")}%`;
}

function sqlLikeAnyPrefix(column: string, prefixes: readonly string[]): string {
  return prefixes.map((prefix) => `${column} LIKE '${sqlLikePrefixPattern(prefix)}'`).join(" OR ");
}

const BACKOFF_ERROR_PREDICATE = `(error IS NULL OR ${sqlLikeAnyPrefix("error", BACKOFF_ERROR_PREFIXES)})`;
/** SQL twin of `!isBackoffMarker(error)`: a NULL `error` is not a backoff
 * marker. Not the negation of `BACKOFF_ERROR_PREDICATE`, which also matches
 * NULL ("clearable"), so negating it would exclude plain queued rows. */
const NOT_BACKOFF_ERROR_PREDICATE = `(error IS NULL OR NOT (${sqlLikeAnyPrefix("error", BACKOFF_ERROR_PREFIXES)}))`;
const CREDIT_WAIT_ERROR_GUARD = `NOT (${sqlLikeAnyPrefix("COALESCE(error, '')", PI_CREDIT_WAIT_PREFIXES)})`;

function isPiFreshPrLookupBackoffMarker(error: string | null | undefined): boolean {
  return typeof error === "string" && error.startsWith(PI_FRESH_PR_LOOKUP_PREFIX);
}

export function isBackoffMarker(error: string | null | undefined): boolean {
  return typeof error === "string" && BACKOFF_ERROR_PREFIXES.some((prefix) => error.startsWith(prefix));
}

/**
 * Every queued review parked at a router wait that control will not dispatch.
 * Single source of truth for the `jumi_review_ci_waiting_queued` gauge: both
 * store implementations of `countCiWaiting` must use this predicate (or its
 * SQL twin below). Backoff/retry markers (`quota-wait`, `infra-retry`,
 * `ci-lookup-retry`, `conflict-lookup-retry`, rate-limit waits) are
 * intentionally excluded so a quota hold keeps paging.
 */
export function isRouterWaitMarker(error: string | null | undefined): boolean {
  return isCiWaitMarker(error) || isConflictWaitMarker(error) || isStrictRefreshWaitMarker(error);
}

/** SQL twin of {@link isRouterWaitMarker} for the Postgres store. */
export const ROUTER_WAIT_ERROR_SQL = `(error LIKE 'ci-wait-pending:%' OR error LIKE 'ci-wait-absent:%' OR error LIKE 'conflict-wait:%' OR error LIKE 'strict-refresh-wait:%')`;

export function hasPersistedResult(row: ReviewJobRecord): boolean {
  if (row.resultMarkdown || row.resultReason) return true;
  return Boolean(row.error && !isBackoffMarker(row.error));
}

function maxAttemptsReasonFor(kind: JobKind): string {
  return isWorkerKind(kind) ? WORKER_MAX_ATTEMPTS_REASON : MAX_ATTEMPTS_REASON;
}

function isTerminalOutcome(state: ReviewJobState, reason: string | null | undefined): boolean {
  return state === "succeeded" || (state === "skipped" && isTerminalSkipReason(reason));
}

function memoryHandoverPendings(
  store: ReviewJobStore
): Map<number, { reviewJobId: number; publishedStatus: string; createdAt: number }> {
  // Same process-shared side map `review_handover_pending.ts` uses (one-shot
  // proxies forward property reads, so both see one map). Same key on purpose.
  const holder = store as unknown as {
    __reviewHandoverPending?: Map<number, { reviewJobId: number; publishedStatus: string; createdAt: number }>;
  };
  if (!holder.__reviewHandoverPending) holder.__reviewHandoverPending = new Map();
  return holder.__reviewHandoverPending;
}

/** Single shared payload-generation helper lives in followup_wake_causes.ts. */

function jobPrUpdatedAtMs(job: ReviewJob): number | null {
  if (!job.prUpdatedAt) return null;
  const parsed = Date.parse(job.prUpdatedAt);
  return Number.isFinite(parsed) ? parsed : null;
}

function isSamePullRequest(
  row: { owner: string; repo: string; prNumber: number },
  job: { owner: string; repo: string; prNumber: number }
): boolean {
  return row.owner === job.owner && row.repo === job.repo && row.prNumber === job.prNumber;
}

function rowKind(row: { kind?: JobKind | null }): JobKind {
  return row.kind || REVIEW_KIND;
}

function hasNewerInflight(rows: ReviewJobRecord[], job: ReviewJob, key: string): boolean {
  const incomingTs = jobPrUpdatedAtMs(job);
  if (incomingTs == null) return false;
  return rows.some(
    (row) =>
      rowKind(row) === REVIEW_KIND &&
      isSamePullRequest(row, job) &&
      (row.state === "queued" || row.state === "leased") &&
      row.jobKey !== key &&
      row.prUpdatedAt != null &&
      row.prUpdatedAt > incomingTs
  );
}

function workerJobKind(job: IssueJob): JobKind {
  return job.mode ?? "implement";
}

export function workerJobKey(job: IssueJob): string {
  const kind = workerJobKind(job);
  if (kind === "implement" && isExternalIssueJob(job)) {
    const tracker = (job.tracker ?? "").trim();
    const trackerId = (job.trackerId ?? "").trim();
    return `implement:${tracker}:${trackerId}`;
  }
  if (kind === "implement") return `implement:${job.owner}/${job.repo}#${job.issueNumber}`;
  let base = `${kind}:${job.owner}/${job.repo}#${job.prNumber ?? 0}:${job.headSha ?? ""}`;
  if (typeof job.strictBaseSha === "string" && job.strictBaseSha) {
    base += `:${job.strictBaseSha}`;
  }
  if (kind !== "follow-up" || job.trigger?.event !== "workflow_job") return base;
  const jobId = job.trigger.workflowJobId;
  if (typeof jobId === "number" && Number.isFinite(jobId)) return `${base}:${jobId}`;
  return base;
}

function issueJobPayload(job: IssueJob): IssueJobPayload {
  return {
    issueNumber: job.issueNumber,
    title: job.title,
    body: job.body,
    htmlUrl: job.htmlUrl,
    issueUpdatedAt: job.issueUpdatedAt,
    defaultBranch: job.defaultBranch,
    cloneUrl: job.cloneUrl,
    action: job.action,
    trigger: job.trigger,
    ...(job.tracker ? { tracker: job.tracker } : {}),
    ...(job.trackerId ? { trackerId: job.trackerId } : {}),
    ...(job.trackerUrl ? { trackerUrl: job.trackerUrl } : {}),
    ...(job.issueAuthor ? { issueAuthor: job.issueAuthor } : {}),
    ...(job.issueAuthorPermission ? { issueAuthorPermission: job.issueAuthorPermission } : {}),
    ...(job.mergeOnly ? { mergeOnly: true as const } : {}),
    ...(job.strictRefresh ? { strictRefresh: true as const } : {}),
    ...(typeof job.strictBaseSha === "string" && job.strictBaseSha ? { strictBaseSha: job.strictBaseSha } : {}),
  };
}

function issueJobPayloadAt(job: IssueJob, generation: number): IssueJobPayload {
  return { ...issueJobPayload(job), generation };
}

export function issueJobFromRecord(row: ReviewJobRecord): IssueJob {
  const payload = row.payload;
  if (!payload) throw new Error(`job ${row.id} missing payload`);
  const kind = rowKind(row);
  return {
    delivery: row.delivery,
    owner: row.owner,
    repo: row.repo,
    issueNumber: payload.issueNumber,
    action: payload.action,
    title: payload.title,
    body: payload.body,
    htmlUrl: payload.htmlUrl,
    issueUpdatedAt: payload.issueUpdatedAt,
    defaultBranch: payload.defaultBranch,
    cloneUrl: payload.cloneUrl,
    receivedAt: new Date(row.createdAt).toISOString(),
    mode: kind === "review" ? undefined : kind,
    prNumber: row.prNumber || undefined,
    headSha: row.headSha || undefined,
    trigger: payload.trigger,
    ...(payload.tracker ? { tracker: payload.tracker } : {}),
    ...(payload.trackerId ? { trackerId: payload.trackerId } : {}),
    ...(payload.trackerUrl ? { trackerUrl: payload.trackerUrl } : {}),
    ...(payload.issueAuthor ? { issueAuthor: payload.issueAuthor } : {}),
    ...(payload.issueAuthorPermission ? { issueAuthorPermission: payload.issueAuthorPermission } : {}),
    ...(payload.mergeOnly ? { mergeOnly: payload.mergeOnly } : {}),
    ...(payload.strictRefresh ? { strictRefresh: payload.strictRefresh } : {}),
    ...(payload.strictBaseSha ? { strictBaseSha: payload.strictBaseSha } : {}),
  };
}

function parsePayload(value: unknown): IssueJobPayload | null {
  if (value == null) return null;
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object") return null;
  const rec = parsed as Partial<IssueJobPayload>;
  if (typeof rec.issueNumber !== "number" || typeof rec.title !== "string") return null;
  return {
    issueNumber: rec.issueNumber,
    title: rec.title,
    body: typeof rec.body === "string" ? rec.body : "",
    htmlUrl: typeof rec.htmlUrl === "string" ? rec.htmlUrl : "",
    issueUpdatedAt: typeof rec.issueUpdatedAt === "string" ? rec.issueUpdatedAt : "",
    defaultBranch: typeof rec.defaultBranch === "string" ? rec.defaultBranch : "",
    cloneUrl: typeof rec.cloneUrl === "string" ? rec.cloneUrl : "",
    action: typeof rec.action === "string" ? rec.action : "",
    trigger: rec.trigger,
    ...(typeof rec.generation === "number" && Number.isFinite(rec.generation) ? { generation: rec.generation } : {}),
    ...(typeof rec.tracker === "string" && rec.tracker ? { tracker: rec.tracker } : {}),
    ...(typeof rec.trackerId === "string" && rec.trackerId ? { trackerId: rec.trackerId } : {}),
    ...(typeof rec.trackerUrl === "string" && rec.trackerUrl ? { trackerUrl: rec.trackerUrl } : {}),
    ...(typeof rec.issueAuthor === "string" && rec.issueAuthor ? { issueAuthor: rec.issueAuthor } : {}),
    ...(typeof rec.issueAuthorPermission === "string" && rec.issueAuthorPermission
      ? { issueAuthorPermission: rec.issueAuthorPermission }
      : {}),
    ...(typeof rec.mergeOnly === "boolean" ? { mergeOnly: rec.mergeOnly } : {}),
    ...(typeof rec.strictRefresh === "boolean" ? { strictRefresh: rec.strictRefresh } : {}),
    ...(typeof rec.strictBaseSha === "string" && rec.strictBaseSha ? { strictBaseSha: rec.strictBaseSha } : {}),
  };
}

function kindsOrReview(kinds?: readonly JobKind[]): readonly JobKind[] {
  return kinds && kinds.length > 0 ? kinds : [REVIEW_KIND];
}

function isWorkerKind(kind: JobKind): boolean {
  return WORKER_JOB_KINDS.includes(kind);
}

function sameWorkerIssue(
  left: { owner: string; repo: string; issueNumber: number | null },
  right: { owner: string; repo: string; issueNumber: number | null }
): boolean {
  return left.owner === right.owner && left.repo === right.repo && left.issueNumber === right.issueNumber;
}

function workerIssueIsLeased(
  rows: readonly ReviewJobRecord[],
  candidate: { owner: string; repo: string; issueNumber: number | null }
): boolean {
  return rows.some(
    (held) => held.state === "leased" && isWorkerKind(rowKind(held)) && sameWorkerIssue(held, candidate)
  );
}

/** Live same-issue holder: leased by a non-reclaim owner, not
 * cancel-requested, heartbeated recently. `leasedUntil` is ignored: it
 * outlives a dead Job by hours. SQL twin: Pg `oldestQueuedAgeSeconds`. */
function liveWorkerHolderExists(
  rows: readonly ReviewJobRecord[],
  candidate: { owner: string; repo: string; issueNumber: number | null },
  nowMs: number
): boolean {
  return rows.some(
    (held) =>
      held.state === "leased" &&
      isWorkerKind(rowKind(held)) &&
      sameWorkerIssue(held, candidate) &&
      held.leasedBy != null &&
      !isReclaimOwner(held.leasedBy) &&
      !held.cancelRequested &&
      held.updatedAt >= nowMs - LIVE_WORKER_HOLDER_MAX_AGE_MS
  );
}

function leasesWorkerKinds(kinds: readonly JobKind[]): boolean {
  return kinds.some((kind) => isWorkerKind(kind));
}

/**
 * Worker tiers (issue #1543): follow-up/conflict first, plus implements due
 * at least `WORKER_PRIORITY_IMPLEMENT_AGE_MS`; oldest first within a tier.
 * Postgres twin: `workerPriorityOrderBy`, built from the same constant.
 */
function workerPriorityTier(row: Pick<ReviewJobRecord, "kind" | "createdAt" | "leasedUntil">, nowMs: number): number {
  const kind = rowKind(row);
  if (kind === "follow-up" || kind === "conflict") return 0;
  if (kind === "implement") {
    const dueSinceMs = row.leasedUntil ?? row.createdAt;
    return dueSinceMs <= nowMs - WORKER_PRIORITY_IMPLEMENT_AGE_MS ? 0 : 1;
  }
  return 1;
}

/** Postgres worker-tier `ORDER BY` (#1543) shared by `lease` (`$3` = now) and `peekRunnable` (`$2` = now).
 * Threshold interpolates `WORKER_PRIORITY_IMPLEMENT_AGE_MS`, matching `workerPriorityTier`. */
function workerPriorityOrderBy(nowParam: "$2" | "$3"): string {
  return `ORDER BY CASE WHEN kind IN ('follow-up', 'conflict') OR (kind = 'implement' AND COALESCE(leased_until, created_at) <= ${nowParam}::timestamptz - (${WORKER_PRIORITY_IMPLEMENT_AGE_MS} * interval '1 millisecond')) THEN 0 ELSE 1 END ASC, created_at ASC, id ASC`;
}

/** Queue comparison shared by the in-memory `lease`/`peekRunnable`. */
function compareQueuedRows(workerPriority: boolean, nowMs: number): (a: ReviewJobRecord, b: ReviewJobRecord) => number {
  return (a, b) => {
    if (workerPriority) {
      const tier = workerPriorityTier(a, nowMs) - workerPriorityTier(b, nowMs);
      if (tier !== 0) return tier;
    }
    return a.createdAt - b.createdAt || a.id - b.id;
  };
}

export function isImplementTerminal(
  row: Pick<ReviewJobRecord, "kind" | "state" | "resultReason" | "payload">,
  job: IssueJob
): boolean {
  if (rowKind(row) !== "implement") return false;
  if (row.state === "succeeded") return true;
  if (!(row.state === "skipped" && row.resultReason === "no-changes")) return false;
  // No-changes stays terminal until the issue body changes. A label-only
  // change bumps `updated_at` without touching title/body, so comparing only
  // `issueUpdatedAt` would let a remove/re-add cycle requeue. Compare the
  // tracked body/title instead; fall back to `issueUpdatedAt` when the
  // payload or job body is unavailable.
  const tracked = row.payload;
  if (tracked && typeof job.body === "string" && typeof job.title === "string") {
    return tracked.body === job.body && tracked.title === job.title;
  }
  return tracked?.issueUpdatedAt === job.issueUpdatedAt;
}

function emptyCounts(): Record<ReviewJobState, number> {
  return { queued: 0, leased: 0, succeeded: 0, skipped: 0, failed: 0, cancelled: 0 };
}

function emptyKindStateCounts(): Record<JobKind, Record<ReviewJobState, number>> {
  return {
    review: emptyCounts(),
    implement: emptyCounts(),
    "follow-up": emptyCounts(),
    conflict: emptyCounts(),
  };
}

function emptyOldestQueuedAge(): Record<JobKind, number> {
  return { review: 0, implement: 0, "follow-up": 0, conflict: 0 };
}

function mapIssueSkipLatch(row: { generation: unknown; skip_reason: unknown }): IssueSkipLatch {
  return {
    generation: num(row.generation),
    skipReason: strOrNull(row.skip_reason),
  };
}

/**
 * One runner spawn writes one row per model with a shared `attemptId`; rows
 * without one predate identities. Exit and duration metrics count each
 * identity once, with every legacy row counting as its own attempt.
 */
function attemptKeyForRow(row: NewRunUsageRow & { id: number }): string {
  const attempt = row.attemptId?.trim();
  return attempt ? attempt : `legacy:${row.id}`;
}

export class MemoryReviewJobStore implements ReviewJobStore {
  readonly rows: ReviewJobRecord[] = [];
  // Ledger-aware adapter (still a MemorySkipLatchStore so existing callers
  // and assignments keep working); standalone memory stores reject fences.
  readonly skipLatches: MemorySkipLatchStore = new LedgerMemorySkipLatchStore({
    findLedgerRow: (jobId) => this.rows.find((row) => row.id === jobId),
    readLatchGeneration: (owner, repo, issueNumber) =>
      this.issueSkipLatches.get(issueSkipLatchKey(owner, repo, issueNumber))?.generation ?? 0,
  });
  readonly sits = new MemoryRouterSitStore();
  readonly provenance = new MemoryProvenanceStore();
  readonly firstPrPublications = new MemoryPiFirstPrPublicationStore();
  readonly handoffs = new MemoryHandoffStore();
  readonly strictSlots = new MemoryStrictRefreshSlotStore();
  readonly wakeCauses = new MemoryFollowUpWakeCauseStore();
  readonly automergeReconcile = new MemoryAutomergeReconcileStore();
  readonly pushConfirm = new MemoryPushConfirmStore();
  readonly piPoolHolds = new MemoryPiPoolHoldStore();
  readonly limitWaitNotices = new MemoryLimitWaitNoticeStore();
  readonly reviewLimitWaitNotices = new MemoryReviewLimitWaitNoticeStore();
  readonly escalations: MemoryEscalationClaimStore;
  private nextId = 1;
  private chain = Promise.resolve();
  private readonly sharedLocks = new Map<string, Promise<void>>();
  private sharedLedger: import("./shared_failure.ts").SharedFailureLedgerEntry[] = [];
  private readonly issueSkipLatches = new Map<string, IssueSkipLatch>();
  private readonly roleGates = new Map<
    RoleGateRole,
    { infraConsecutive: number; infraOpenUntil: number | null; quotaUntil: number | null }
  >();
  private readonly runnerCooldowns = new Map<
    string,
    { untilMs: number; reason: string | null; source: string | null; fingerprint: string | null }
  >();
  private readonly kickLog: KickLogRecord[] = [];
  private nextKickId = 1;
  private nextRunUsageId = 1;
  readonly runUsage: Array<NewRunUsageRow & { id: number }> = [];
  readonly modelRuns: modelRunLimit.ModelRunRow[] = [];
  quotaRecoveryRevision = 0;
  issueWorkPlaces: issueWorkStore.IssueWorkPlaceRow[] = [];
  readonly issueWorkRepoRevisions = new Map<string, number>();
  issueWorkDeployment: issueWorkStore.IssueWorkDeploymentState = {
    maxOpenPrs: null,
    maxNewIssuesPerDay: null,
    revision: 0,
    recorded: false,
  };
  private readonly quotaReadings = new SubscriptionQuotaStore();
  private nextReclaimId = 1;
  readonly jobReclaims: Array<NewJobReclaimRow & { id: number; createdAt: number }> = [];
  private nextSuggestionId = 1;
  readonly reviewSuggestions: Array<ReviewSuggestionCounts & { id: number }> = [];
  private nextFindingId = 1;
  readonly reviewFindings: Array<NewReviewFindingRow & { id: number }> = [];

  constructor() {
    this.escalations = new MemoryEscalationClaimStore({
      rows: this.rows,
      nextRowId: () => this.nextId++,
      latchGeneration: (owner, repo, issueNumber) => this.latchGenerationFor(owner, repo, issueNumber),
      clearSits: (owner, repo, prNumber) => this.sits.clear(owner, repo, prNumber),
      runExclusive: (fn) => this.locked(fn),
    });
    this.provenance.setJobLookup((jobId) => {
      const row = this.rows.find((candidate) => candidate.id === jobId);
      if (!row) return undefined;
      return { state: row.state, headSha: row.headSha, reason: row.resultReason };
    });
  }

  private locked<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private latchGenerationFor(owner: string, repo: string, issueNumber: number | null): number {
    if (issueNumber == null) return 0;
    return this.issueSkipLatches.get(issueSkipLatchKey(owner, repo, issueNumber))?.generation ?? 0;
  }

  /** Insert one ordinary queued follow-up from the oldest pending cause. Caller holds the store lock. */
  private async promoteOldestPendingForKeyLocked(key: string): Promise<number> {
    const pending = await this.wakeCauses.peekOldestPending(key);
    if (!pending) return 0;
    if (this.rows.some((row) => row.jobKey === key && (row.state === "queued" || row.state === "leased"))) {
      return 0;
    }
    const now = Date.now();
    const newRow: ReviewJobRecord = {
      id: this.nextId++,
      jobKey: pending.jobKey,
      kind: "follow-up",
      owner: pending.owner,
      repo: pending.repo,
      prNumber: pending.prNumber,
      headSha: pending.headSha,
      issueNumber: pending.issueNumber,
      payload: structuredClone(pending.payload) as ReviewJobRecord["payload"],
      delivery: pending.delivery,
      state: "queued",
      attempt: 0,
      leasedBy: null,
      leasedUntil: null,
      resultMarkdown: null,
      resultRunner: null,
      resultReason: null,
      error: null,
      pendingStatusAt: null,
      publishedAt: null,
      prUpdatedAt: null,
      cancelRequested: false,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.push(newRow);
    const ok = await this.wakeCauses.markPromoted(pending.id, newRow.id);
    if (!ok) {
      const idx = this.rows.findIndex((row) => row.id === newRow.id);
      if (idx >= 0) this.rows.splice(idx, 1);
      return 0;
    }
    return 1;
  }

  /** Park obsolete generations then promote the oldest still-valid cause. Caller holds the store lock. */
  private async settleFollowUpPendingLocked(
    key: string,
    owner: string,
    repo: string,
    issueNumber: number | null,
    opts?: { parkAllReason?: string }
  ): Promise<{ promoted: number; parked: number }> {
    if (opts?.parkAllReason) {
      const parked = await this.wakeCauses.parkPendingForKey(key, opts.parkAllReason);
      return { promoted: 0, parked };
    }
    const latchGen = this.latchGenerationFor(owner, repo, issueNumber);
    let parked = 0;
    if (latchGen > 0) {
      parked += await this.wakeCauses.parkPendingForKey(key, WAKE_PARK_GENERATION_RESET, {
        generation: latchGen,
      });
    }
    const promoted = await this.promoteOldestPendingForKeyLocked(key);
    return { promoted, parked };
  }

  async migrate(): Promise<void> {
    await this.sits.migrate();
  }

  async assertSchema(): Promise<void> {
    // Memory ledger is always current.
  }

  enqueue(job: ReviewJob, opts?: EnqueueReviewOpts): Promise<EnqueueResult> {
    return this.locked(async () => {
      const key = reviewJobKey(job);
      const now = opts?.nowMs ?? Date.now();
      const waitUntil = opts?.waitUntilMs;
      const waitMarker = opts?.waitMarker;
      const wantsWait = waitUntil != null && waitMarker != null;
      // The one shared reopen helper clears the legacy closed marker and
      // the repair suppression together, even when deduped, mirroring
      // `enqueueIssue`. Reopen evidence only: PR `opened` / `reopened` /
      // `ready_for_review` (a `synchronize` push also arrives for closed
      // pulls, so a freshly queued synchronize must not unhide its card;
      // open-state synchronize clearing happens on the webhook path, which
      // checks the payload state). Every clear failure propagates so
      // ingress answers 503 and the forge retries instead of acking behind
      // a stale suppression.
      if (isRecoveryReopenAction(job.action)) {
        await handleRecoveryReopenForJobs(this.sits, job.owner, job.repo, job.prNumber);
      }
      const sameKey = this.rows.filter((row) => row.jobKey === key);
      // A follow-up body-only refresh re-queues the same head after a failed
      // review without a code push. It uses its own action so unrelated human
      // `edited` events (which the router never enqueues) cannot wake the
      // reviewer through this path.
      const isBodyOnlyReReview = job.action === BODY_ONLY_REVIEW_ACTION;
      if (!isBodyOnlyReReview && sameKey.some((row) => isTerminalOutcome(row.state, row.resultReason))) {
        await this.sits.remember(job.owner, job.repo, job.prNumber, "terminal-result");
        return { key, queued: false };
      }
      if (sameKey.some((row) => row.state === "queued" || row.state === "leased")) {
        for (const row of sameKey) {
          if (row.state === "leased") row.rewakeRequested = true;
          if (row.state !== "queued") continue;
          if (modelRunLimit.isLimitWaitMarker(row.error)) continue;
          if (isGithubRateLimitWaitMarker(row.error) || isVisibilityWaitMarker(row.error)) continue;
          if (isPiCreditWaitMarker(row.error)) continue;
          if (
            isCiWaitMarker(row.error) ||
            isStrictRefreshWaitMarker(row.error) ||
            isConflictWaitMarker(row.error) ||
            isConflictLookupRetryMarker(row.error)
          ) {
            if (wantsWait) {
              // Still waiting (e.g. duplicate PR webhook while CI pending, a
              // strict refresh still queued, or a conflict still present):
              // refresh the wait instead of promoting. A conflict-to-CI
              // transition replaces the marker so the CI gate owns the head.
              // A pending-CI wait keeps its persisted probe schedule and the
              // original 24h fallback across webhook replays.
              const preservePendingTiming =
                typeof row.error === "string" &&
                row.error.startsWith("ci-wait-pending:") &&
                waitMarker.startsWith("ci-wait-pending:");
              if (!preservePendingTiming) {
                row.leasedUntil = waitUntil;
                row.error = waitMarker;
                row.updatedAt = now;
              }
            } else {
              // Wake for the same head: make it dispatchable. A strict-refresh
              // failure/cancel promotes the parked head so the review does not
              // stay stuck waiting for an update that will not land. A
              // target-only push that clears a conflict promotes the same way
              // even though the head SHA is unchanged.
              row.leasedUntil = null;
              row.error = null;
              row.updatedAt = now;
            }
            continue;
          }
          if (row.leasedUntil != null && row.leasedUntil > now && isCiLookupRetryMarker(row.error)) {
            if (wantsWait) {
              row.leasedUntil = waitUntil;
              row.error = waitMarker;
              row.updatedAt = now;
            } else {
              row.leasedUntil = null;
              row.updatedAt = now;
            }
          } else if (wantsWait) {
            // A dispatchable row that is now known to be pending (race where
            // CI regressed after the first enqueue): hide it until the wake.
            row.leasedUntil = waitUntil;
            row.error = waitMarker;
            row.updatedAt = now;
          }
        }
        await this.sits.remember(job.owner, job.repo, job.prNumber, "repo-mutex");
        return { key, queued: false };
      }
      // Per-effect retry guard: a retried delivery repeats only effects that
      // did not settle. A row with the same delivery and job key (any state)
      // means this effect already enqueued. Checked after the in-flight path
      // so wait-marker refreshes still run. A different delivery stays eligible.
      if (job.delivery && this.rows.some((row) => row.jobKey === key && row.delivery === job.delivery)) {
        return { key, queued: false };
      }
      if (hasNewerInflight(this.rows, job, key)) {
        return { key, queued: false };
      }
      const incomingTs = jobPrUpdatedAtMs(job);
      for (const row of this.rows) {
        if (
          rowKind(row) === REVIEW_KIND &&
          isSamePullRequest(row, job) &&
          row.state === "queued" &&
          row.jobKey !== key &&
          (incomingTs == null || row.prUpdatedAt == null || row.prUpdatedAt <= incomingTs)
        ) {
          row.state = "cancelled";
          row.updatedAt = now;
          this.escalations.releaseActiveForRow(row.id);
        }
      }
      this.rows.push({
        id: this.nextId++,
        jobKey: key,
        kind: REVIEW_KIND,
        owner: job.owner,
        repo: job.repo,
        prNumber: job.prNumber,
        headSha: job.headSha,
        issueNumber: null,
        payload: null,
        delivery: job.delivery,
        state: "queued",
        attempt: 0,
        leasedBy: null,
        leasedUntil: wantsWait ? (waitUntil as number) : null,
        resultMarkdown: null,
        resultReason: null,
        error: wantsWait ? (waitMarker as string) : null,
        pendingStatusAt: null,
        publishedAt: null,
        prUpdatedAt: incomingTs,
        cancelRequested: false,
        createdAt: now,
        updatedAt: now,
      });
      await this.sits.clear(job.owner, job.repo, job.prNumber);
      return { key, queued: true };
    });
  }

  enqueueIssue(job: IssueJob): Promise<EnqueueResult> {
    return this.locked(async () => {
      assertValidIssueJobForEnqueue(job);
      // The one shared reopen helper clears the legacy closed marker and
      // the repair suppression together, even when deduped or parked behind
      // inflight work. Reopen evidence only: issues lift on `reopened`
      // only; a linked PR lifts on PR `opened` / `reopened` /
      // `ready_for_review` (never on `synchronize` here: the job carries no
      // PR state, and the webhook path already clears open-state
      // synchronizes). Every clear failure propagates so ingress answers
      // 503 and the forge retries instead of acking behind a stale
      // suppression.
      if (job.prNumber && isRecoveryReopenAction(job.action)) {
        await handleRecoveryReopenForJobs(this.sits, job.owner, job.repo, job.prNumber);
      }
      if (job.action === "reopened" && Number.isFinite(job.issueNumber) && (job.issueNumber as number) > 0) {
        await handleRecoveryReopenForJobs(this.sits, job.owner, job.repo, job.issueNumber as number);
      }
      const key = workerJobKey(job);
      const kind = workerJobKind(job);
      const now = Date.now();
      if (isFollowUpKind(kind)) {
        const latchGen =
          this.issueSkipLatches.get(issueSkipLatchKey(job.owner, job.repo, job.issueNumber))?.generation ?? 0;
        const payload = issueJobPayloadAt(job, latchGen);
        const causeId = resolveFollowUpWakeCauseId({ delivery: job.delivery, payload });
        // (a) Ledger replay in any state: no write, no extra wake.
        if (await this.wakeCauses.get(key, causeId)) return { key, queued: false };
        const sameKey = this.rows.filter((row) => row.jobKey === key);
        const inflight = sameKey.filter((row) => row.state === "queued" || row.state === "leased");
        if (inflight.length > 0) {
          // Legacy ordinary retry with the same genuine delivery: same
          // effect, not a distinct cause. Keeps the repo-mutex sit only.
          if (job.delivery && inflight.some((row) => row.delivery === job.delivery)) {
            await this.sits.remember(job.owner, job.repo, job.issueNumber, "repo-mutex");
            return { key, queued: false };
          }
          // (c) Distinct cause behind the same key: record pending, keep
          // the old row's payload untouched. A persistence failure throws
          // so ingress answers retryable before any accepted response.
          const outcome = await this.wakeCauses.record({
            jobKey: key,
            owner: job.owner,
            repo: job.repo,
            issueNumber: job.issueNumber,
            prNumber: job.prNumber ?? 0,
            headSha: job.headSha ?? "",
            delivery: job.delivery,
            payload,
          });
          if (outcome === "duplicate") return { key, queued: false };
          await this.sits.remember(job.owner, job.repo, job.issueNumber, "repo-mutex");
          return { key, queued: false, deferred: true };
        }
        // (b) Legacy genuine-delivery guard for ordinary rows without a
        // ledger cause yet.
        if (job.delivery && sameKey.some((row) => row.delivery === job.delivery)) {
          return { key, queued: false };
        }
        // (d) No in-flight row: insert the ordinary row and promote its
        // cause identity in the same locked step, never a standalone
        // pending cause.
        const newRow: ReviewJobRecord = {
          id: this.nextId++,
          jobKey: key,
          kind,
          owner: job.owner,
          repo: job.repo,
          prNumber: job.prNumber ?? 0,
          headSha: job.headSha ?? "",
          issueNumber: job.issueNumber,
          payload,
          delivery: job.delivery,
          state: "queued",
          attempt: 0,
          leasedBy: null,
          leasedUntil: null,
          resultMarkdown: null,
          resultRunner: null,
          resultReason: null,
          error: null,
          pendingStatusAt: null,
          publishedAt: null,
          prUpdatedAt: null,
          cancelRequested: false,
          createdAt: now,
          updatedAt: now,
        };
        this.rows.push(newRow);
        try {
          const recorded = await this.wakeCauses.record({
            jobKey: key,
            owner: job.owner,
            repo: job.repo,
            issueNumber: job.issueNumber,
            prNumber: job.prNumber ?? 0,
            headSha: job.headSha ?? "",
            delivery: job.delivery,
            payload,
          });
          if (recorded === "duplicate") {
            const idx = this.rows.findIndex((row) => row.id === newRow.id);
            if (idx >= 0) this.rows.splice(idx, 1);
            return { key, queued: false };
          }
          const cause = await this.wakeCauses.get(key, causeId);
          if (!cause || !(await this.wakeCauses.markPromoted(cause.id, newRow.id))) {
            const idx = this.rows.findIndex((row) => row.id === newRow.id);
            if (idx >= 0) this.rows.splice(idx, 1);
            return { key, queued: false };
          }
        } catch (err) {
          const idx = this.rows.findIndex((row) => row.id === newRow.id);
          if (idx >= 0) this.rows.splice(idx, 1);
          throw err;
        }
        if (job.prNumber) {
          const strictMergeOnly = isStrictRefreshMergeOnlyPayload(payload);
          const supersededRows = this.rows.filter(
            (row) =>
              rowKind(row) === kind &&
              isSamePullRequest(row, { owner: job.owner, repo: job.repo, prNumber: job.prNumber as number }) &&
              row.state === "queued" &&
              row.jobKey !== key &&
              !preservesOrdinaryFollowUpForStrictRefresh({
                strictMergeOnly,
                job: {
                  owner: job.owner,
                  repo: job.repo,
                  prNumber: job.prNumber,
                  issueNumber: job.issueNumber,
                  headSha: job.headSha,
                  generation: payload.generation ?? 0,
                },
                row,
              })
          );
          supersededRows.sort((a, b) => (a.jobKey < b.jobKey ? -1 : a.jobKey > b.jobKey ? 1 : 0));
          const superseded = supersededRows.map((row) => ({
            key: row.jobKey,
            generation: payloadGeneration(row.payload),
          }));
          for (const row of supersededRows) {
            row.state = "cancelled";
            row.updatedAt = now;
          }
          for (const entry of superseded) {
            await this.wakeCauses.parkPendingForKey(entry.key, WAKE_PARK_OBSOLETE_HEAD, {
              generation: entry.generation + 1,
            });
          }
          if (kind === "follow-up" && job.prNumber && superseded.length > 0) {
            await transferStrictSlotOnEnqueue(this.strictSlots, job, Date.now()).catch(() => undefined);
          }
        }
        await this.sits.clear(job.owner, job.repo, job.issueNumber);
        return { key, queued: true };
      }
      const sameKey = this.rows.filter((row) => row.jobKey === key);
      if (sameKey.some((row) => row.state === "queued" || row.state === "leased")) {
        await this.sits.remember(job.owner, job.repo, job.issueNumber, "repo-mutex");
        return { key, queued: false };
      }
      // Per-effect retry guard (see `enqueue`): same delivery + same job key
      // in any state means this effect already settled; a new delivery stays
      // eligible. Checked after the in-flight path.
      if (job.delivery && sameKey.some((row) => row.delivery === job.delivery)) {
        return { key, queued: false };
      }
      if (kind === "implement" && sameKey.some((row) => isImplementTerminal(row, job))) {
        const terminal = sameKey.find((row) => isImplementTerminal(row, job));
        if (terminal?.resultReason === "no-changes") {
          await this.sits.remember(job.owner, job.repo, job.issueNumber, "no-changes");
        } else {
          await this.sits.remember(job.owner, job.repo, job.issueNumber, "terminal-result");
        }
        return { key, queued: false };
      }
      if (kind !== "implement" && job.prNumber) {
        const superseded: Array<{ key: string; generation: number }> = [];
        for (const row of this.rows) {
          if (
            rowKind(row) === kind &&
            isSamePullRequest(row, { owner: job.owner, repo: job.repo, prNumber: job.prNumber }) &&
            row.state === "queued" &&
            row.jobKey !== key
          ) {
            superseded.push({ key: row.jobKey, generation: payloadGeneration(row.payload) });
          }
        }
        superseded.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        for (const row of this.rows) {
          if (
            rowKind(row) === kind &&
            isSamePullRequest(row, { owner: job.owner, repo: job.repo, prNumber: job.prNumber }) &&
            row.state === "queued" &&
            row.jobKey !== key
          ) {
            row.state = "cancelled";
            row.updatedAt = now;
          }
        }
        if (isFollowUpKind(kind)) {
          for (const entry of superseded) {
            await this.wakeCauses.parkPendingForKey(entry.key, WAKE_PARK_OBSOLETE_HEAD, {
              generation: entry.generation + 1,
            });
          }
          if (job.prNumber && superseded.length > 0) {
            await transferStrictSlotOnEnqueue(this.strictSlots, job, Date.now()).catch(() => undefined);
          }
        }
      }
      this.rows.push({
        id: this.nextId++,
        jobKey: key,
        kind,
        owner: job.owner,
        repo: job.repo,
        prNumber: job.prNumber ?? 0,
        headSha: job.headSha ?? "",
        issueNumber: job.issueNumber,
        payload: issueJobPayloadAt(
          job,
          this.issueSkipLatches.get(issueSkipLatchKey(job.owner, job.repo, job.issueNumber))?.generation ?? 0
        ),
        delivery: job.delivery,
        state: "queued",
        attempt: 0,
        leasedBy: null,
        leasedUntil: null,
        resultMarkdown: null,
        resultReason: null,
        error: null,
        pendingStatusAt: null,
        publishedAt: null,
        prUpdatedAt: null,
        cancelRequested: false,
        createdAt: now,
        updatedAt: now,
      });
      await this.sits.clear(job.owner, job.repo, job.issueNumber);
      return { key, queued: true };
    });
  }

  drop(key: string): Promise<boolean> {
    return this.locked(async () => {
      const row = this.rows.find((item) => item.jobKey === key && item.state === "queued");
      if (!row) return false;
      const kind = rowKind(row);
      const settlingGen = payloadGeneration(row.payload);
      const owner = row.owner;
      const repo = row.repo;
      const issueNumber = row.issueNumber;
      const ts = Date.now();
      row.state = "cancelled";
      row.updatedAt = ts;
      this.escalations.releaseActiveForRow(row.id);
      await issueWorkStore.memoryReleaseTerminalIssueWork(this, row, ts);
      if (!isFollowUpKind(kind)) return true;
      const latchGen = this.latchGenerationFor(owner, repo, issueNumber);
      if (latchGen > 0) {
        await this.wakeCauses.parkPendingForKey(key, WAKE_PARK_GENERATION_RESET, { generation: latchGen });
      }
      await this.wakeCauses.parkPendingForKey(key, WAKE_PARK_DROPPED, { generation: settlingGen + 1 });
      await this.promoteOldestPendingForKeyLocked(key);
      return true;
    });
  }

  lease(
    leasedBy: string,
    leaseMs: number,
    now = new Date(),
    kinds?: readonly JobKind[]
  ): Promise<ReviewJobRecord | undefined> {
    return this.locked(() => {
      const allowed = kindsOrReview(kinds);
      const serializeWorkers = leasesWorkerKinds(allowed);
      // Worker priority only for a worker-only queue (Postgres twin below).
      const workerPriority = allowed.every((kind) => isWorkerKind(kind));
      const ts = now.getTime();
      const row = this.rows
        .filter((item) => {
          if (item.state !== "queued" || !allowed.includes(rowKind(item))) return false;
          if (item.leasedUntil != null && item.leasedUntil > ts) return false;
          if (serializeWorkers && isWorkerKind(rowKind(item)) && workerIssueIsLeased(this.rows, item)) return false;
          return true;
        })
        .sort(compareQueuedRows(workerPriority, ts))[0];
      if (!row) return undefined;
      row.state = "leased";
      row.leasedBy = leasedBy;
      row.leasedUntil = ts + leaseMs;
      row.leasedStartedAt = ts;
      row.updatedAt = ts;
      row.error = modelRunLimit.resumeLimitWaitError(row.error, ts) ?? null;
      return { ...row };
    });
  }

  leaseJobById(
    id: number,
    leasedBy: string,
    leaseMs: number,
    now = new Date()
  ): Promise<{ leased: true; row: ReviewJobRecord } | { leased: false; reason: string }> {
    return this.locked(() => {
      const ts = now.getTime();
      const row = this.rows.find((item) => item.id === id);
      if (!row) return { leased: false as const, reason: `row ${id} not found` };
      if (row.state !== "queued") return { leased: false as const, reason: `row ${id} is ${row.state}, not queued` };
      if (row.leasedUntil != null && row.leasedUntil > ts) {
        return { leased: false as const, reason: `row ${id} not-before ${new Date(row.leasedUntil).toISOString()}` };
      }
      if (isWorkerKind(rowKind(row)) && workerIssueIsLeased(this.rows, row)) {
        return { leased: false as const, reason: `issue ${row.owner}/${row.repo}#${row.issueNumber} already leased` };
      }
      row.state = "leased";
      row.leasedBy = leasedBy;
      row.leasedUntil = ts + leaseMs;
      row.leasedStartedAt = ts;
      row.updatedAt = ts;
      row.error = modelRunLimit.resumeLimitWaitError(row.error, ts) ?? null;
      return { leased: true as const, row: { ...row } };
    });
  }

  heartbeat(id: number, leasedBy: string, leaseMs: number, now = new Date()): Promise<boolean> {
    return this.locked(() => {
      const row = this.rows.find((item) => item.id === id);
      if (row?.state !== "leased" || row.leasedBy !== leasedBy) return false;
      const ts = now.getTime();
      row.leasedUntil = ts + leaseMs;
      row.updatedAt = ts;
      return true;
    });
  }

  expireLease(id: number, leasedBy: string, now = new Date(), failedRunner?: string | null): Promise<boolean> {
    return this.locked(() => {
      const row = this.rows.find((item) => item.id === id);
      if (row?.state !== "leased" || row.leasedBy !== leasedBy) return false;
      const ts = now.getTime();
      row.leasedUntil = ts - 1;
      row.leasedBy = null;
      row.updatedAt = ts;
      // Overwrite (clearing to null when the runner is unknown) so a stale
      // name from an earlier attempt cannot steer the next retry.
      row.resultRunner = failedRunner ?? null;
      return true;
    });
  }

  recordReclaimPublishFailure(id: number, leasedBy: string, publishError: string, now = new Date()): Promise<number> {
    return this.locked(() => {
      const row = this.rows.find((item) => item.id === id);
      if (row?.state !== "leased" || row.leasedBy !== leasedBy)
        throw new Error(`cannot record publish failure for job ${id}`);
      const ts = now.getTime();
      const next = (row.reclaimPublishFailures ?? 0) + 1;
      row.reclaimPublishFailures = next;
      row.error = publishError;
      row.resultReason = publishError;
      row.updatedAt = ts;
      return next;
    });
  }

  forceExpireLease(id: number, expected: ForceExpireLeaseExpected, now = new Date()): Promise<boolean> {
    return this.locked(() => {
      const row = this.rows.find((item) => item.id === id);
      if (row?.state !== "leased") return false;
      if (row.attempt !== expected.attempt || row.leasedBy !== expected.leasedBy) return false;
      if (payloadGeneration(row.payload) !== expected.generation) return false;
      const ts = now.getTime();
      row.leasedUntil = ts - 1;
      row.leasedBy = null;
      row.updatedAt = ts;
      return true;
    });
  }

  peekRunnable(
    kinds: readonly JobKind[],
    limit: number,
    now = new Date(),
    exclude: readonly PeekRunnableExclude[] = []
  ): Promise<ReviewJobRecord[]> {
    return this.locked(() => {
      const allowed = kindsOrReview(kinds);
      const serializeWorkers = leasesWorkerKinds(allowed);
      const workerPriority = allowed.every((kind) => isWorkerKind(kind));
      const ts = now.getTime();
      const cap = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 0;
      if (cap <= 0) return [];
      const excluded = (exclude ?? []).filter(
        (entry) =>
          Number.isInteger(entry.id) &&
          entry.id > 0 &&
          Number.isInteger(entry.attempt) &&
          entry.attempt >= 0 &&
          Number.isInteger(entry.generation) &&
          entry.generation >= 0
      );
      return this.rows
        .filter((item) => {
          if (item.state !== "queued" || !allowed.includes(rowKind(item))) return false;
          if (item.leasedUntil != null && item.leasedUntil > ts) return false;
          if (serializeWorkers && isWorkerKind(rowKind(item)) && workerIssueIsLeased(this.rows, item)) return false;
          if (
            excluded.length > 0 &&
            excluded.some(
              (entry) =>
                entry.id === item.id &&
                entry.attempt === item.attempt &&
                entry.generation === payloadGeneration(item.payload)
            )
          )
            return false;
          return true;
        })
        .sort(compareQueuedRows(workerPriority, ts))
        .slice(0, cap)
        .map((row) => ({ ...row }));
    });
  }

  requeueInfra(
    id: number,
    leasedBy: string,
    backoffMs: number,
    marker: string,
    now = new Date(),
    failedRunner?: string | null,
    stamp?: { harnessMode?: unknown; piAttempt?: PiAttemptStamp },
    fence?: { generation?: number }
  ): Promise<boolean> {
    return this.locked(() => {
      const row = this.rows.find((item) => item.id === id);
      if (row?.state !== "leased" || row.leasedBy !== leasedBy) return false;
      if (row.cancelRequested) return false;
      if (fence?.generation !== undefined && payloadGeneration(row.payload) !== fence.generation) return false;
      if (hasPersistedResult(row)) return false;
      const ts = now.getTime();
      row.state = "queued";
      row.leasedBy = null;
      row.leasedUntil = ts + backoffMs;
      delete row.leasedStartedAt;
      row.error = marker;
      row.updatedAt = ts;
      // Record the runner that just failed (or clear when unknown) so the
      // next attempt rotates past it instead of reusing a stale name. A
      // non-runner backoff clears to null for a fresh draw.
      row.resultRunner = failedRunner ?? null;
      // A Pi quota hold carries its attempt stamp through the requeue: only
      // a non-legacy mode is stored, and only a complete stamp is stored, so
      // old whole-row assertions keep passing. Legacy callers omit the stamp
      // and the row keeps its existing stamp columns untouched.
      if (stamp !== undefined) {
        const mode = (stamp as { harnessMode?: unknown }).harnessMode;
        if (typeof mode === "string" && mode !== "" && mode !== "legacy") row.harnessMode = mode;
        else if (mode === "legacy") delete row.harnessMode;
        applyPiAttemptToRecord(row, stamp.piAttempt);
      }
      return true;
    });
  }

  releaseLease(id: number, leasedBy: string): Promise<boolean> {
    return this.locked(() => {
      const row = this.rows.find((item) => item.id === id);
      if (row?.state !== "leased" || row.leasedBy !== leasedBy) return false;
      if (hasPersistedResult(row)) return false;
      const ts = Date.now();
      row.state = "queued";
      row.leasedBy = null;
      row.leasedUntil = null;
      delete row.leasedStartedAt;
      row.updatedAt = ts;
      return true;
    });
  }

  shutdownRelease(id: number, leasedBy: string, now = new Date()): Promise<boolean> {
    return this.locked(() => {
      const row = this.rows.find((item) => item.id === id);
      if (row?.state !== "leased" || row.leasedBy !== leasedBy) return false;
      if (row.cancelRequested) return false;
      if (hasPersistedResult(row)) return false;
      const ts = now.getTime();
      const kind = rowKind(row);
      const leasedSeconds = leasedSecondsSince(row.leasedStartedAt, ts);
      row.state = "queued";
      row.leasedBy = null;
      row.leasedUntil = null;
      delete row.leasedStartedAt;
      row.updatedAt = ts;
      this.jobReclaims.push({
        id: this.nextReclaimId++,
        kind,
        reason: "shutdown_released",
        leasedSeconds,
        createdAt: ts,
      });
      return true;
    });
  }

  restoreFinalRetryMarker(id: number, leasedBy: string, fromMarker: string, toMarker: string): Promise<boolean> {
    return this.locked(() => {
      const row = this.rows.find((item) => item.id === id);
      if (row?.state !== "leased" || row.leasedBy !== leasedBy) return false;
      if (row.cancelRequested) return false;
      if (hasPersistedResult(row)) return false;
      if (row.error !== fromMarker) return false;
      row.error = toMarker;
      row.updatedAt = Date.now();
      return true;
    });
  }

  clearFreshPrLookupMarker(id: number, leasedBy: string, fromMarker: string): Promise<boolean> {
    return this.locked(() => {
      const row = this.rows.find((item) => item.id === id);
      if (row?.state !== "leased" || row.leasedBy !== leasedBy) return false;
      if (row.cancelRequested) return false;
      if (hasPersistedResult(row)) return false;
      if (row.error !== fromMarker) return false;
      row.error = null;
      row.updatedAt = Date.now();
      return true;
    });
  }

  saveResult(id: number, leasedBy: string, result: PersistReviewResult): Promise<void> {
    return this.locked(() => {
      const row = this.rows.find((item) => item.id === id);
      if (row?.state !== "leased" || row.leasedBy !== leasedBy) throw new Error(`cannot save result for job ${id}`);
      const mode = (result as { harnessMode?: unknown }).harnessMode;
      const normalizedMode = typeof mode === "string" && mode !== "" ? mode : undefined;
      if (result.kind === "markdown") {
        row.resultMarkdown = result.markdown;
        row.resultRunner = result.runner ?? null;
        if (result.record !== undefined) {
          row.resultJson = result.record;
        } else {
          delete row.resultJson;
        }
        if (result.recoveryOutcome !== undefined) {
          row.recoveryOutcome = result.recoveryOutcome;
        } else {
          delete row.recoveryOutcome;
        }
        row.resultReason = null;
        row.error = null;
      } else if (result.kind === "skip") {
        row.resultReason = result.reason;
        row.resultMarkdown = null;
        delete row.resultJson;
        if (row.error && isBackoffMarker(row.error)) row.error = null;
        delete row.recoveryOutcome;
      } else {
        row.error = result.error;
        row.resultReason = result.error;
        row.resultMarkdown = null;
        delete row.resultJson;
        delete row.recoveryOutcome;
      }
      // Additive attempt-mode stamp: only carry non-legacy so old whole-row
      // assertions keep passing. Absent reads as legacy.
      if (normalizedMode !== undefined && normalizedMode !== "legacy") row.harnessMode = normalizedMode;
      else if (normalizedMode === "legacy") delete row.harnessMode;
      // Additive Pi attempt stamp: only carry a complete stamp so old
      // whole-row assertions keep passing. Absent reads as no stamp.
      applyPiAttemptToRecord(row, (result as { piAttempt?: PiAttemptStamp }).piAttempt);
      row.updatedAt = Date.now();
    });
  }

  saveRecoveryOutcome(id: number, leasedBy: string, outcome: PublishedReviewOutcome): Promise<void> {
    return this.locked(() => {
      applyMemoryRecoveryOutcome(this.rows, id, leasedBy, outcome);
    });
  }

  markPublished(
    id: number,
    leasedBy: string,
    outcome: { state: "succeeded" | "skipped" | "failed"; reason?: string; parkWakesReason?: string },
    now?: Date
  ): Promise<{ cancelled: boolean; promoted: number; parked: number }> {
    return this.locked(async () => {
      const row = this.rows.find((item) => item.id === id);
      if (row?.state !== "leased" || row.leasedBy !== leasedBy) throw new MarkPublishedRefusedError(id);
      const kind = rowKind(row);
      const key = row.jobKey;
      const settlingGen = payloadGeneration(row.payload);
      const owner = row.owner;
      const repo = row.repo;
      const issueNumber = row.issueNumber;
      // A cancel that lands after the tick's final `isCancelRequested` poll
      // must not publish a normal result: settle atomically like the rewake
      // branch so the late mark wins and the caller posts `stopped`.
      const ts = now?.getTime() ?? Date.now();
      const settled = publishRow.applyMarkPublishedRow(row, outcome, ts);
      if (!settled.requeued) this.escalations.releaseActiveForRow(row.id);
      if (!settled.requeued) await issueWorkStore.memoryReleaseTerminalIssueWork(this, row, ts);
      if (!isFollowUpKind(kind) || settled.requeued) {
        return { cancelled: settled.cancelled, promoted: 0, parked: 0 };
      }
      if (settled.cancelled) {
        const tail = await settleMemoryCancelledFollowUp(
          {
            wakeCauses: this.wakeCauses,
            sits: this.sits,
            latchGenerationFor: (o, r, i) => this.latchGenerationFor(o, r, i),
            promote: (promoteKey) => this.promoteOldestPendingForKeyLocked(promoteKey),
          },
          { jobKey: key, settlingGen, owner, repo, issueNumber, prNumber: row.prNumber },
          isClosedPrObsoleteReason(outcome.reason)
        );
        return { cancelled: true, ...tail };
      }
      const parkAll = outcome.parkWakesReason?.trim();
      if (parkAll) {
        const parked = await this.wakeCauses.parkPendingForKey(key, parkAll);
        return { cancelled: false, promoted: 0, parked };
      }
      if (isClosedPrObsoleteReason(outcome.reason)) {
        const tail = await parkMemoryObsoleteFollowUp(
          {
            wakeCauses: this.wakeCauses,
            latchGenerationFor: (o, r, i) => this.latchGenerationFor(o, r, i),
          },
          { jobKey: key, settlingGen, owner, repo, issueNumber }
        );
        return { cancelled: false, ...tail };
      }
      const wake = await this.settleFollowUpPendingLocked(key, owner, repo, issueNumber);
      return { cancelled: false, promoted: wake.promoted, parked: wake.parked };
    });
  }

  markPublishedWithHandover(
    id: number,
    leasedBy: string,
    outcome: { state: "succeeded" | "skipped" | "failed"; reason?: string; parkWakesReason?: string },
    publishedStatus: "posted" | "updated" | "skipped",
    now?: Date
  ): Promise<{ cancelled: boolean; promoted: number; parked: number }> {
    return this.locked(async () => {
      const row = this.rows.find((item) => item.id === id);
      if (row?.state !== "leased" || row.leasedBy !== leasedBy) throw new MarkPublishedRefusedError(id);
      const kind = rowKind(row);
      const key = row.jobKey;
      const settlingGen = payloadGeneration(row.payload);
      const owner = row.owner;
      const repo = row.repo;
      const issueNumber = row.issueNumber;
      const ts = now?.getTime() ?? Date.now();
      const settled = publishRow.applyMarkPublishedRow(row, outcome, ts);
      if (!settled.requeued) this.escalations.releaseActiveForRow(row.id);
      if (!settled.requeued) await issueWorkStore.memoryReleaseTerminalIssueWork(this, row, ts);
      const pendings = memoryHandoverPendings(this);
      if (settled.cancelled) {
        pendings.delete(id);
        if (!isFollowUpKind(kind)) return { cancelled: true, promoted: 0, parked: 0 };
        const tail = await settleMemoryCancelledFollowUp(
          {
            wakeCauses: this.wakeCauses,
            sits: this.sits,
            latchGenerationFor: (o, r, i) => this.latchGenerationFor(o, r, i),
            promote: (promoteKey) => this.promoteOldestPendingForKeyLocked(promoteKey),
          },
          { jobKey: key, settlingGen, owner, repo, issueNumber, prNumber: row.prNumber },
          isClosedPrObsoleteReason(outcome.reason)
        );
        return { cancelled: true, ...tail };
      }
      if (settled.requeued) return { cancelled: false, promoted: 0, parked: 0 };
      if (publishRow.isHandoverPendingStatus(publishedStatus) && !pendings.has(id)) {
        pendings.set(id, { reviewJobId: id, publishedStatus, createdAt: Date.now() });
      }
      if (!isFollowUpKind(kind)) return { cancelled: false, promoted: 0, parked: 0 };
      const parkAll = outcome.parkWakesReason?.trim();
      if (parkAll) {
        const parked = await this.wakeCauses.parkPendingForKey(key, parkAll);
        return { cancelled: false, promoted: 0, parked };
      }
      if (isClosedPrObsoleteReason(outcome.reason)) {
        const tail = await parkMemoryObsoleteFollowUp(
          {
            wakeCauses: this.wakeCauses,
            latchGenerationFor: (o, r, i) => this.latchGenerationFor(o, r, i),
          },
          { jobKey: key, settlingGen, owner, repo, issueNumber }
        );
        return { cancelled: false, ...tail };
      }
      const wake = await this.settleFollowUpPendingLocked(key, owner, repo, issueNumber);
      return { cancelled: false, promoted: wake.promoted, parked: wake.parked };
    });
  }

  reclaimExpired(
    maxAttempts: number,
    now = new Date(),
    leaseMs = HEARTBEAT_MS,
    kinds?: readonly JobKind[]
  ): Promise<ReclaimResult> {
    return this.locked(async () => {
      const allowed = kindsOrReview(kinds);
      const ts = now.getTime();
      const claimedUntil = ts + leaseMs;
      const requeued: ReviewJobRecord[] = [];
      const publish: ReviewJobRecord[] = [];
      for (const row of this.rows) {
        if (row.state !== "leased" || row.leasedUntil == null || row.leasedUntil >= ts) continue;
        if (!allowed.includes(rowKind(row))) continue;
        // A recorded cancel wins over reclaim: settle to `cancelled`.
        if (row.cancelRequested) {
          const kind = rowKind(row);
          const key = row.jobKey;
          const settlingGen = payloadGeneration(row.payload);
          const owner = row.owner;
          const repo = row.repo;
          const issueNumber = row.issueNumber;
          row.state = "cancelled";
          row.leasedBy = null;
          row.leasedUntil = null;
          delete row.leasedStartedAt;
          row.cancelRequested = false;
          row.updatedAt = ts;
          this.escalations.releaseActiveForRow(row.id);
          await issueWorkStore.memoryReleaseTerminalIssueWork(this, row, ts);
          if (isFollowUpKind(kind)) {
            await settleMemoryCancelledFollowUp(
              {
                wakeCauses: this.wakeCauses,
                sits: this.sits,
                latchGenerationFor: (o, r, i) => this.latchGenerationFor(o, r, i),
                promote: (promoteKey) => this.promoteOldestPendingForKeyLocked(promoteKey),
              },
              { jobKey: key, settlingGen, owner, repo, issueNumber, prNumber: row.prNumber },
              false
            );
          }
          continue;
        }
        if (hasPersistedResult(row)) {
          row.leasedBy = makeReclaimOwner();
          row.leasedUntil = claimedUntil;
          row.updatedAt = ts;
          publish.push({ ...row });
          continue;
        }
        row.attempt += 1;
        row.updatedAt = ts;
        // GitHub PR-read markers survive reclaim (jumi#1445) so a reclaimed
        // due row repeats its fresh-detail checks; plain infra markers clear.
        if (
          (isInfraRetryMarker(row.error) && !isGithubPrReadInfraMarker(row.error)) ||
          isPiFreshPrLookupBackoffMarker(row.error)
        )
          row.error = null;
        if (row.attempt >= maxAttempts) {
          const reason = maxAttemptsReasonFor(rowKind(row));
          const lostKind = rowKind(row);
          const leasedSeconds = leasedSecondsSince(row.leasedStartedAt, ts);
          row.error = reason;
          row.resultReason = reason;
          row.leasedBy = makeReclaimOwner();
          row.leasedUntil = claimedUntil;
          this.jobReclaims.push({
            id: this.nextReclaimId++,
            kind: lostKind,
            reason: "lease_expired_exhausted",
            leasedSeconds,
            createdAt: ts,
          });
          publish.push({ ...row });
          continue;
        }
        {
          const lostKind = rowKind(row);
          const leasedSeconds = leasedSecondsSince(row.leasedStartedAt, ts);
          row.state = "queued";
          row.leasedBy = null;
          row.leasedUntil = null;
          delete row.leasedStartedAt;
          this.jobReclaims.push({
            id: this.nextReclaimId++,
            kind: lostKind,
            reason: "lease_expired_requeued",
            leasedSeconds,
            createdAt: ts,
          });
          requeued.push({ ...row });
        }
      }
      return { requeued, publish };
    });
  }

  recordRunUsageRows(rows: NewRunUsageRow[]): Promise<void> {
    return this.locked(() => {
      for (const row of rows) this.runUsage.push({ ...row, id: this.nextRunUsageId++ });
    });
  }

  admitModelRun = (input: modelRunLimit.ModelRunAdmissionInput) => mrs.memoryAdmitModelRun(this, input);
  recordModelRun = (input: modelRunLimit.ModelRunRecordInput) => mrs.memoryRecordModelRun(this, input);
  recordModelRunCost = (input: modelRunLimit.ModelRunCostInput) =>
    apiKeySpendStore.memoryRecordModelRunCost(this, input);
  releaseModelRun = (input: modelRunLimit.ModelRunReleaseInput) => apiKeySpendStore.memoryReleaseModelRun(this, input);
  getApiKeyMonthlySpend = (now?: Date) => apiKeySpendStore.memoryGetApiKeyMonthlySpend(this, now);
  // biome-ignore format: compact durable issue-work adapter
  parkModelRunWait = (id: number, leasedBy: string, marker: string, dueAt: Date, now?: Date, opts?: { issueWorkWakeToken?: string; quotaRecoveryRevision?: string; stamp?: { harnessMode?: unknown; piAttempt?: PiAttemptStamp } }) => mrs.memoryParkModelRunWait(this, { id, leasedBy, marker, dueAt, ...(now ? { now } : {}), ...opts });
  countModelRunsInWindow = (now?: Date) => mrs.memoryCountModelRunsInWindow(this, now);
  countModelRunWaiters = (limitName?: string) => mrs.memoryCountModelRunWaiters(this, limitName);
  admitIssueWork = (input: issueWorkStore.IssueWorkAdmissionInput) =>
    issueWorkStore.memoryAdmitIssueWork(this, input, (fn) => this.locked(fn));
  wakeIssueWorkWaiters = (owner: string, repo: string, now = new Date()) =>
    issueWorkStore.memoryWakeIssueWorkWaiters(this, owner, repo, now, (fn) => this.locked(fn));
  markIssueWorkPrOpened = (input: { jobId: number | null; jobKey: string }) =>
    issueWorkStore.memoryMarkIssueWorkPrOpened(this, input, (fn) => this.locked(fn));
  releaseIssueWorkPlace = (input: { jobId: number | null; jobKey: string; now?: issueWorkStore.IssueWorkNow }) =>
    issueWorkStore.memoryReleaseIssueWorkPlace(this, input, (fn) => this.locked(fn));
  // biome-ignore format: compact durable issue-work adapter
  releaseIssueWorkPlaceIfNoModelStart = (input: { jobId: number | null; jobKey: string; now?: issueWorkStore.IssueWorkNow }) => issueWorkStore.memoryReleaseIssueWorkPlaceIfNoModelStart(this, input, (fn) => this.locked(fn));
  syncIssueWorkDeploymentLimits = (
    limits: { maxOpenPrsPerRepo: number | null; maxNewIssuesPerDay: number | null },
    now?: issueWorkStore.IssueWorkNow
  ) => issueWorkStore.memorySyncIssueWorkDeploymentLimits(this, limits, now, (fn) => this.locked(fn));
  recordRunnerQuotaReading = (reading: QuotaReading) => {
    // An accepted newer reading may end a rest; advance the recovery revision
    // so a job between refusal and park rechecks instead of sleeping (#1602).
    if (this.quotaReadings.restore(reading)) this.quotaRecoveryRevision++;
    return Promise.resolve();
  };
  listRunnerQuotaReadings = () => Promise.resolve(this.quotaReadings.list());
  wakeQuotaRestWaiters = (limitNames: readonly string[], now = new Date()) =>
    this.locked(() => quotaLedger.memoryWakeQuotaRestWaiters(this, limitNames, now.getTime()));
  getQuotaRecoveryRevision = () => Promise.resolve(String(this.quotaRecoveryRevision));

  getRunUsageTokenTotals(): Promise<TokenTotalRow[]> {
    return this.locked(() => {
      const sums = new Map<string, TokenTotalRow>();
      for (const row of this.runUsage) {
        const cells: Array<[TokenTotalRow["tokenType"], number]> = [
          ["input", row.tokensInput],
          ["cached_input", row.tokensCacheRead],
          ["output", row.tokensOutput],
          ["cache_write", row.tokensCacheWrite],
          ["reasoning", row.tokensReasoning],
        ];
        for (const [tokenType, value] of cells) {
          const key = `${row.agentInstance}\0${row.runner}\0${row.model}\0${tokenType}`;
          const existing = sums.get(key);
          if (existing) existing.value += value;
          else
            sums.set(key, { agentInstance: row.agentInstance, source: row.runner, model: row.model, tokenType, value });
        }
      }
      return [...sums.values()];
    });
  }

  getRunUsageSessionTotals(): Promise<SessionTotalRow[]> {
    return this.locked(() => {
      const sums = new Map<string, SessionTotalRow>();
      for (const row of this.runUsage) {
        const key = `${row.agentInstance}\0${row.runner}\0${row.model}`;
        const existing = sums.get(key);
        if (existing) existing.value += row.sessions;
        else
          sums.set(key, {
            agentInstance: row.agentInstance,
            source: row.runner,
            model: row.model,
            value: row.sessions,
          });
      }
      return [...sums.values()];
    });
  }

  getRunExitCounts(): Promise<ExitCountRow[]> {
    return this.locked(() => {
      const seen = new Set<string>();
      const counts = new Map<string, ExitCountRow>();
      for (const row of this.runUsage) {
        const dedup = `${attemptKeyForRow(row)}\0${row.kind}\0${row.exitClass}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        const key = `${row.kind}\0${row.exitClass}`;
        const existing = counts.get(key);
        if (existing) existing.count += 1;
        else counts.set(key, { kind: row.kind, exitClass: row.exitClass, count: 1 });
      }
      return [...counts.values()];
    });
  }

  getRunRunnerExitCounts(): Promise<RunnerExitCountRow[]> {
    return this.locked(() => {
      const seen = new Set<string>();
      const counts = new Map<string, RunnerExitCountRow>();
      for (const row of this.runUsage) {
        const dedup = `${attemptKeyForRow(row)}\0${row.kind}\0${row.runner}\0${row.runnerOutcome}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        const key = `${row.kind}\0${row.runner}\0${row.runnerOutcome}`;
        const existing = counts.get(key);
        if (existing) existing.count += 1;
        else counts.set(key, { kind: row.kind, runner: row.runner, outcome: row.runnerOutcome, count: 1 });
      }
      return [...counts.values()];
    });
  }

  getRunnerQuotaResets(): Promise<RunnerQuotaResetRow[]> {
    return this.locked(() => {
      const latest = new Map<string, number>();
      for (const row of this.runUsage) {
        if (!row.quotaResetAt) continue;
        const seconds = Math.floor(row.quotaResetAt.getTime() / 1000);
        const prev = latest.get(row.runner);
        if (prev == null || seconds > prev) latest.set(row.runner, seconds);
      }
      return [...latest.entries()].map(([runner, resetAtSeconds]) => ({ runner, resetAtSeconds }));
    });
  }

  getRunDurations(): Promise<DurationRow[]> {
    return this.locked(() => {
      const seen = new Set<string>();
      const durations: DurationRow[] = [];
      for (const row of this.runUsage) {
        const key = attemptKeyForRow(row);
        if (seen.has(key)) continue;
        seen.add(key);
        durations.push({ kind: row.kind, exitClass: row.exitClass, durationSeconds: row.durationSeconds });
      }
      return durations;
    });
  }

  recordJobReclaim(rows: NewJobReclaimRow[]): Promise<void> {
    return this.locked(() => {
      const now = Date.now();
      for (const row of rows) {
        if (!isJobReclaimReason(row.reason)) continue;
        const kind = row.kind || REVIEW_KIND;
        const leasedSeconds =
          typeof row.leasedSeconds === "number" && Number.isFinite(row.leasedSeconds)
            ? Math.max(0, row.leasedSeconds)
            : 0;
        this.jobReclaims.push({ id: this.nextReclaimId++, kind, reason: row.reason, leasedSeconds, createdAt: now });
      }
    });
  }

  getJobReclaimTotals(): Promise<JobReclaimTotalRow[]> {
    return this.locked(() => {
      const sums = new Map<string, JobReclaimTotalRow>();
      for (const row of this.jobReclaims) {
        const key = `${row.kind}\0${row.reason}`;
        const existing = sums.get(key);
        if (existing) {
          existing.count += 1;
          existing.leasedSeconds += row.leasedSeconds;
        } else {
          sums.set(key, { kind: row.kind, reason: row.reason, count: 1, leasedSeconds: row.leasedSeconds });
        }
      }
      return [...sums.values()];
    });
  }

  recordReviewSuggestions(counts: ReviewSuggestionCounts): Promise<void> {
    return this.locked(() => {
      this.reviewSuggestions.push({
        ...counts,
        runner: counts.runner,
        forge: counts.forge,
        posted: Math.max(0, Math.floor(counts.posted)),
        dropped: Math.max(0, Math.floor(counts.dropped)),
        addressed: Math.max(0, Math.floor(counts.addressed)),
        id: this.nextSuggestionId++,
      });
    });
  }

  getReviewSuggestionTotals(): Promise<ReviewSuggestionTotalsRow[]> {
    return this.locked(() => {
      const sums = new Map<string, ReviewSuggestionTotalsRow>();
      for (const row of this.reviewSuggestions) {
        const key = `${row.runner}\0${row.forge}`;
        const existing = sums.get(key);
        if (existing) {
          existing.posted += row.posted;
          existing.dropped += row.dropped;
          existing.addressed += row.addressed;
          existing.reviews += 1;
        } else {
          sums.set(key, {
            runner: row.runner,
            forge: row.forge,
            posted: row.posted,
            dropped: row.dropped,
            addressed: row.addressed,
            reviews: 1,
          });
        }
      }
      return [...sums.values()];
    });
  }

  recordReviewFindings(rows: NewReviewFindingRow[]): Promise<void> {
    return this.locked(() => {
      for (const row of rows) {
        this.reviewFindings.push({ ...row, id: this.nextFindingId++ });
      }
    });
  }

  getReviewFindingTotals(): Promise<ReviewFindingTotalsRow[]> {
    return this.locked(() => {
      const sums = new Map<string, ReviewFindingTotalsRow>();
      for (const row of this.reviewFindings) {
        const key = `${row.reviewerRunner}\0${row.forge}\0${row.severity}\0${row.outcome}`;
        const existing = sums.get(key);
        if (existing) existing.count += 1;
        else {
          sums.set(key, {
            runner: row.reviewerRunner,
            forge: row.forge,
            severity: row.severity,
            outcome: row.outcome,
            count: 1,
          });
        }
      }
      return [...sums.values()];
    });
  }

  markFindingsOpenAtMerge(owner: string, repo: string, prNumber: number): Promise<number> {
    return this.locked(() => {
      let settled = 0;
      for (const row of this.reviewFindings) {
        if (row.owner === owner && row.repo === repo && row.prNumber === prNumber && row.outcome === "repeated") {
          row.outcome = "open_at_merge";
          settled++;
        }
      }
      return settled;
    });
  }

  recordFindingResponse(opts: RecordFindingResponseOpts): Promise<boolean> {
    return this.locked(() => {
      // Strict match: fingerprint wins; a location match only lands when it identifies exactly one row.
      // Empty strings count as absent; with neither selector there is no
      // match (updating the PR's latest row would clobber an unrelated row).
      const fingerprint = typeof opts.fingerprint === "string" && opts.fingerprint !== "" ? opts.fingerprint : null;
      const path = typeof opts.path === "string" && opts.path !== "" ? opts.path : null;
      const line = typeof opts.line === "number" && Number.isFinite(opts.line) ? opts.line : null;
      if (fingerprint == null && path == null) return false;
      const scoped = this.reviewFindings.filter(
        (row) =>
          row.owner === opts.owner &&
          row.repo === opts.repo &&
          row.prNumber === opts.prNumber &&
          findingForgeMatches(row.forge, opts.forge)
      );
      const target = selectStrictFindingTarget(scoped, fingerprint, path, line);
      if (!target) return false;
      target.workerStatus = opts.status;
      target.workerReason = opts.reason;
      return true;
    });
  }
  listReviewFindings(owner: string, repo: string, prNumber: number): Promise<ReviewFindingRow[]> {
    return this.locked(() =>
      this.reviewFindings
        .filter((row) => row.owner === owner && row.repo === repo && row.prNumber === prNumber)
        .map(mapMemoryFindingRow)
    );
  }

  countByState(): Promise<Record<ReviewJobState, number>> {
    return this.locked(() => {
      const counts = emptyCounts();
      for (const row of this.rows) counts[row.state]++;
      return counts;
    });
  }

  countByKindState(): Promise<Record<JobKind, Record<ReviewJobState, number>>> {
    return this.locked(() => {
      const counts = emptyKindStateCounts();
      for (const row of this.rows) {
        const kind = rowKind(row);
        if (kind in counts && row.state in counts[kind]) counts[kind][row.state]++;
      }
      return counts;
    });
  }

  oldestQueuedAgeSeconds(now = new Date()): Promise<Record<JobKind, number>> {
    return this.locked(() => {
      const nowMs = now.getTime();
      const oldest: Partial<Record<JobKind, number>> = {};
      for (const row of this.rows) {
        if (row.state !== "queued") continue;
        const kind = rowKind(row);
        // Rows waiting on a live same-issue holder are undispatchable by
        // design (`peekRunnable`), not a stuck queue; backoff rows still
        // page, and `createdAt` is untouched so age resumes on settle.
        if (isWorkerKind(kind) && !isBackoffMarker(row.error) && liveWorkerHolderExists(this.rows, row, nowMs))
          continue;
        if (oldest[kind] == null || row.createdAt < oldest[kind]!) oldest[kind] = row.createdAt;
      }
      const ages = emptyOldestQueuedAge();
      for (const kind of JOB_KINDS) {
        const createdAt = oldest[kind];
        if (createdAt != null) ages[kind] = Math.max(0, (nowMs - createdAt) / 1000);
      }
      return ages;
    });
  }

  countCiPendingSkips(): Promise<number> {
    return this.locked(
      () => this.rows.filter((row) => row.state === "skipped" && row.resultReason === CI_PENDING_REASON).length
    );
  }

  countCiWaiting(now = new Date()): Promise<number> {
    return this.locked(() => {
      const ts = now.getTime();
      return this.rows.filter(
        (row) =>
          row.state === "queued" && row.leasedUntil != null && row.leasedUntil > ts && isRouterWaitMarker(row.error)
      ).length;
    });
  }

  get(id: number): Promise<ReviewJobRecord | undefined> {
    return this.locked(() => {
      const row = this.rows.find((item) => item.id === id);
      return row ? { ...row } : undefined;
    });
  }

  listInflight(limit = 200): Promise<ReviewJobRecord[]> {
    return this.locked(() => {
      const cap = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 200;
      return this.rows
        .filter((row) => row.state === "queued" || row.state === "leased")
        .sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)
        .slice(0, cap)
        .map((row) => ({ ...row }));
    });
  }

  listTerminalReviews(limit?: number): Promise<ReviewJobRecord[]> {
    return this.locked(() => listTerminalReviewsMemory(this.rows, limit));
  }

  listTerminalImplements(limit?: number): Promise<ReviewJobRecord[]> {
    return this.locked(() => listTerminalImplementsMemory(this.rows, limit));
  }

  listTerminalFollowUps(limit?: number): Promise<ReviewJobRecord[]> {
    return this.locked(() => listTerminalFollowUpsMemory(this.rows, limit));
  }

  listRowsForNumber(owner: string, repo: string, number: number, limit = 50): Promise<ReviewJobRecord[]> {
    return this.locked(() => {
      const cap = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 50) : 50;
      return this.rows
        .filter(
          (row) => row.owner === owner && row.repo === repo && (row.prNumber === number || row.issueNumber === number)
        )
        .sort((a, b) => b.id - a.id)
        .slice(0, cap)
        .map((row) => ({ ...row }));
    });
  }

  listQueuedCiWaitPending(limit = 200, options?: QueuedCiWaitScanOptions): Promise<QueuedCiWaitPendingRow[]> {
    return this.locked(() => listQueuedCiWaitPendingMemory(this.rows, limit, options));
  }

  listQueuedLimitWaitRows(owner: string, repo: string, number: number): Promise<QueuedLimitWaitRow[]> {
    return this.locked(() => memoryListQueuedLimitWaitRows(this.rows, owner, repo, number));
  }

  applyQueuedCiWaitChange(id: number, expectedMarker: string, change: QueuedCiWaitChange): Promise<boolean> {
    return this.locked(() => applyQueuedCiWaitChangeMemory(this.rows, id, expectedMarker, change));
  }

  requeueKick(input: RequeueKickInput): Promise<RequeueKickOutcome> {
    return this.locked(async () => {
      const now = Date.now();
      // Idempotent replay returns the first result without new side effects.
      if (input.idempotencyKey) {
        const prior = this.kickLog.find((entry) => entry.idempotencyKey === input.idempotencyKey);
        if (prior) {
          if (kickIdempotencyMismatch(input, prior)) return kickIdempotencyMismatchOutcome(input, prior);
          if (prior.result === "ok" && prior.newJobId != null) {
            const job = this.rows.find((row) => row.id === prior.newJobId);
            if (job) {
              return {
                status: "ok",
                job: { ...job },
                terminalId: prior.terminalJobId ?? 0,
                deduped: true,
                kickLogId: prior.id,
                ...(isReviewStuckLatchReason(prior.kick) ? { clearedReviewStuck: prior.kick } : {}),
              };
            }
          }
          return {
            status: "rejected",
            code:
              prior.result === "conflict"
                ? "conflict"
                : prior.result === "stale-kick"
                  ? "stale-kick"
                  : prior.result === "not-found"
                    ? "not-found"
                    : "not-kickable",
            why: prior.result === "ok" ? "already kicked" : `already decided: ${prior.result}`,
            terminalId: prior.terminalJobId,
            newJobId: prior.newJobId,
            kickLogId: prior.id,
            deduped: true,
          };
        }
      }
      const record = (terminalId: number | null, newJobId: number | null, result: string): KickLogRecord => {
        const entry: KickLogRecord = {
          id: this.nextKickId++,
          idempotencyKey: input.idempotencyKey,
          actor: input.actor,
          owner: input.owner,
          repo: input.repo,
          number: input.prNumber,
          commit: input.headSha,
          kick: input.kick,
          result,
          terminalJobId: terminalId,
          newJobId: newJobId,
          createdAt: now,
        };
        this.kickLog.push(entry);
        return entry;
      };
      const candidates = this.rows.filter(
        (row) =>
          rowKind(row) === REVIEW_KIND &&
          row.owner === input.owner &&
          row.repo === input.repo &&
          row.prNumber === input.prNumber &&
          row.headSha === input.headSha
      );
      const terminals = candidates
        .filter(
          (row) =>
            row.state === "failed" || row.state === "skipped" || row.state === "succeeded" || row.state === "cancelled"
        )
        .sort((a, b) => a.id - b.id);
      const terminal = terminals.length > 0 ? terminals[terminals.length - 1] : undefined;
      const followUp = await queueFailedFollowUpKick(
        memoryFollowUpKickAccess({
          rows: this.rows,
          now,
          allocateId: () => this.nextId++,
          latchGenerationFor: (row) => this.latchGenerationFor(row.owner, row.repo, row.issueNumber),
          clearSit: (issueNumber) => this.sits.clear(input.owner, input.repo, issueNumber),
          recordKick: async (terminalId, newJobId, result) => record(terminalId, newJobId, result),
          input,
        }),
        input,
        terminal !== undefined
      );
      if (followUp) return followUp;
      if (!terminal) {
        const entry = record(null, null, "not-found");
        return {
          status: "rejected",
          code: "not-found",
          why: `No terminal review for ${input.owner}/${input.repo}#${input.prNumber} @ ${input.headSha}.`,
          terminalId: null,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      const currentReason = kickReasonOf(terminal);
      if (input.kick !== currentReason) {
        const entry = record(terminal.id, null, "stale-kick");
        return {
          status: "rejected",
          code: "stale-kick",
          why: `Kick id does not match the item's current reason (expected ${JSON.stringify(currentReason)}).`,
          terminalId: terminal.id,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      const forgeRefusal = requeueForgeRefusal(input.owner, input.repo, input.prNumber, input.forge);
      if (forgeRefusal) {
        const entry = record(terminal.id, null, forgeRefusal.code === "not-found" ? "not-found" : "not-kickable");
        return {
          status: "rejected",
          code: forgeRefusal.code,
          why: forgeRefusal.why,
          terminalId: terminal.id,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      if (!isKickableReviewRow(terminal)) {
        const entry = record(terminal.id, null, "not-kickable");
        return {
          status: "rejected",
          code: "not-kickable",
          why: `No kick: review is ${terminal.state}, only a failed, skipped, or failing-verdict review can be requeued.`,
          terminalId: terminal.id,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      const disabled = disabledKickWhy(currentReason);
      if (disabled) {
        const entry = record(terminal.id, null, "not-kickable");
        return {
          status: "rejected",
          code: "not-kickable",
          why: disabled,
          terminalId: terminal.id,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      const key = terminal.jobKey;
      if (this.rows.some((row) => row.jobKey === key && (row.state === "queued" || row.state === "leased"))) {
        const entry = record(terminal.id, null, "conflict");
        return {
          status: "rejected",
          code: "conflict",
          why: `A job for ${key} is already queued or leased; not a second queued row.`,
          terminalId: terminal.id,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      const job: ReviewJobRecord = {
        id: this.nextId++,
        jobKey: key,
        kind: REVIEW_KIND,
        owner: canonicalKickCoords(input.forge?.canonicalFullName)?.owner ?? terminal.owner,
        repo: canonicalKickCoords(input.forge?.canonicalFullName)?.repo ?? terminal.repo,
        prNumber: terminal.prNumber,
        headSha: terminal.headSha,
        issueNumber: null,
        payload: null,
        delivery: input.delivery,
        state: "queued",
        attempt: 0,
        leasedBy: null,
        leasedUntil: null,
        resultMarkdown: null,
        resultRunner: null,
        resultReason: null,
        error: null,
        pendingStatusAt: null,
        publishedAt: null,
        prUpdatedAt: terminal.prUpdatedAt,
        cancelRequested: false,
        createdAt: now,
        updatedAt: now,
      };
      this.rows.push(job);
      await this.sits.clear(input.owner, input.repo, input.prNumber);
      // An operator requeue is the signal that a runner/provider error is
      // fixed: clear the PR's review stuck latch so the requeued row runs a
      // real review instead of skipping. Only fingerprint latches clear here;
      // quota keeps its TTL and every non-stuck failure keeps its history, so
      // a returning error re-latches after three more identical failures.
      // The latch clears only after the insert succeeds, so a conflict leaves
      // it untouched.
      let clearedReviewStuck: string | null = null;
      if (isReviewStuckLatchReason(currentReason)) {
        await deleteReviewStuckLatch(this.skipLatches, input.owner, input.repo, input.prNumber);
        clearedReviewStuck = currentReason;
      }
      const entry = record(terminal.id, job.id, "ok");
      return {
        status: "ok",
        job: { ...job },
        terminalId: terminal.id,
        deduped: false,
        kickLogId: entry.id,
        ...(clearedReviewStuck ? { clearedReviewStuck } : {}),
      };
    });
  }

  implementKick(input: ImplementKickInput): Promise<ImplementKickOutcome> {
    return this.locked(async () => {
      const now = Date.now();
      // Idempotent replay shares the review_kicks key space with requeue/reopen.
      if (input.idempotencyKey) {
        const prior = this.kickLog.find((entry) => entry.idempotencyKey === input.idempotencyKey);
        if (prior) {
          if (
            implementIdempotencyMismatch(
              { owner: input.owner, repo: input.repo, issueNumber: input.issueNumber, kick: input.kick },
              prior
            )
          ) {
            return implementIdempotencyMismatchOutcome(prior);
          }
          if (prior.result === "ok" && prior.newJobId != null) {
            const job = this.rows.find((row) => row.id === prior.newJobId);
            if (job) {
              return {
                status: "ok",
                job: { ...job },
                terminalId: prior.terminalJobId ?? 0,
                deduped: true,
                kickLogId: prior.id,
              };
            }
          }
          return {
            status: "rejected",
            code:
              prior.result === "conflict"
                ? "conflict"
                : prior.result === "stale-kick"
                  ? "stale-kick"
                  : prior.result === "not-found"
                    ? "not-found"
                    : prior.result === "still-blocked"
                      ? "still-blocked"
                      : "not-kickable",
            why: prior.result === "ok" ? "already kicked" : `already decided: ${prior.result}`,
            terminalId: prior.terminalJobId,
            newJobId: prior.newJobId,
            kickLogId: prior.id,
            deduped: true,
          };
        }
      }
      const record = (terminalId: number | null, newJobId: number | null, result: string): KickLogRecord => {
        const entry: KickLogRecord = {
          id: this.nextKickId++,
          idempotencyKey: input.idempotencyKey,
          actor: input.actor,
          owner: input.owner,
          repo: input.repo,
          number: input.issueNumber,
          commit: "",
          kick: input.kick,
          result,
          terminalJobId: terminalId,
          newJobId: newJobId,
          createdAt: now,
        };
        this.kickLog.push(entry);
        return entry;
      };
      const candidates = this.rows.filter(
        (row) =>
          rowKind(row) === "implement" &&
          row.owner === input.owner &&
          row.repo === input.repo &&
          row.issueNumber === input.issueNumber
      );
      const terminals = candidates
        .filter((row) => row.state === "succeeded" || row.state === "skipped")
        .sort((a, b) => a.id - b.id);
      const terminal = terminals.length > 0 ? terminals[terminals.length - 1] : undefined;
      if (!terminal) {
        const entry = record(null, null, "not-found");
        return {
          status: "rejected",
          code: "not-found",
          why: `No terminal implement for ${input.owner}/${input.repo}#${input.issueNumber}.`,
          terminalId: null,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      if (input.kick !== "implement") {
        const entry = record(terminal.id, null, "stale-kick");
        return {
          status: "rejected",
          code: "stale-kick",
          why: `Kick id does not match the item's current reason (expected "implement").`,
          terminalId: terminal.id,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      if (terminal.state === "succeeded") {
        const entry = record(terminal.id, null, "not-kickable");
        return {
          status: "rejected",
          code: "not-kickable",
          why: "No kick: implement already succeeded; a retry would open a second pull.",
          terminalId: terminal.id,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      if (terminal.resultReason !== "no-changes" && !isBlockedOnReason(terminal.resultReason)) {
        const entry = record(terminal.id, null, "not-kickable");
        return {
          status: "rejected",
          code: "not-kickable",
          why: `No kick: implement is ${terminal.state} (${terminal.resultReason ?? "no reason"}), only a no-changes or blocked-on row can be retried.`,
          terminalId: terminal.id,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      const key = terminal.jobKey;
      if (this.rows.some((row) => row.jobKey === key && (row.state === "queued" || row.state === "leased"))) {
        const entry = record(terminal.id, null, "conflict");
        return {
          status: "rejected",
          code: "conflict",
          why: `A job for ${key} is already queued or leased; not a second queued row.`,
          terminalId: terminal.id,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      const generation =
        this.issueSkipLatches.get(issueSkipLatchKey(input.owner, input.repo, input.issueNumber))?.generation ?? 0;
      const basePayload = terminal.payload;
      if (!basePayload) {
        const entry = record(terminal.id, null, "not-kickable");
        return {
          status: "rejected",
          code: "not-kickable",
          why: "No kick: terminal implement has no payload to retry.",
          terminalId: terminal.id,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      const job: ReviewJobRecord = {
        id: this.nextId++,
        jobKey: key,
        kind: "implement",
        owner: terminal.owner,
        repo: terminal.repo,
        prNumber: 0,
        headSha: "",
        issueNumber: input.issueNumber,
        payload: { ...basePayload, generation },
        delivery: input.delivery,
        state: "queued",
        attempt: 0,
        leasedBy: null,
        leasedUntil: null,
        resultMarkdown: null,
        resultRunner: null,
        resultReason: null,
        error: null,
        pendingStatusAt: null,
        publishedAt: null,
        prUpdatedAt: null,
        cancelRequested: false,
        createdAt: now,
        updatedAt: now,
      };
      // One locked section clears the latch and inserts the job together;
      // the caller updates the forge label afterwards so the forge matches.
      // Never calls createPullRequest: the worker owns PR creation.
      this.rows.push(job);
      await this.sits.clear(input.owner, input.repo, input.issueNumber);
      const entry = record(terminal.id, job.id, "ok");
      return { status: "ok", job: { ...job }, terminalId: terminal.id, deduped: false, kickLogId: entry.id };
    });
  }

  async stuckKick(input: StuckKickInput): Promise<StuckKickOutcome> {
    return this.locked(async () => {
      const now = Date.now();
      if (input.idempotencyKey) {
        const prior = this.kickLog.find((entry) => entry.idempotencyKey === input.idempotencyKey);
        if (prior) {
          if (
            stuckIdempotencyMismatch(
              { owner: input.owner, repo: input.repo, issueNumber: input.issueNumber, kick: input.kick },
              prior
            )
          ) {
            return {
              status: "rejected",
              code: "bad-request",
              why: `Idempotency key was already used for ${prior.owner}/${prior.repo}#${prior.number} @ ${prior.commit} with a different kick; use a fresh key for a different item.`,
              terminalId: null,
              newJobId: null,
              kickLogId: null,
            };
          }
          if (prior.result === "ok" && prior.newJobId != null) {
            const job = this.rows.find((row) => row.id === prior.newJobId);
            if (job) {
              return {
                status: "ok",
                job: { ...job },
                terminalId: prior.terminalJobId ?? 0,
                deduped: true,
                kickLogId: prior.id,
              };
            }
          }
          return {
            status: "rejected",
            code:
              prior.result === "conflict"
                ? "conflict"
                : prior.result === "stale-kick"
                  ? "stale-kick"
                  : prior.result === "not-found"
                    ? "not-found"
                    : "not-kickable",
            why: prior.result === "ok" ? "already kicked" : `already decided: ${prior.result}`,
            terminalId: prior.terminalJobId,
            newJobId: prior.newJobId,
            kickLogId: prior.id,
            deduped: true,
          };
        }
      }
      const record = (terminalId: number | null, newJobId: number | null, result: string): KickLogRecord => {
        const entry: KickLogRecord = {
          id: this.nextKickId++,
          idempotencyKey: input.idempotencyKey,
          actor: input.actor,
          owner: input.owner,
          repo: input.repo,
          number: input.issueNumber,
          commit: "",
          kick: input.kick,
          result,
          terminalJobId: terminalId,
          newJobId: newJobId,
          createdAt: now,
        };
        this.kickLog.push(entry);
        return entry;
      };
      const latchKey = issueSkipLatchKey(input.owner, input.repo, input.issueNumber);
      const latch = this.issueSkipLatches.get(latchKey);
      const currentGeneration = latch?.generation ?? 0;
      if (input.expectedGeneration !== undefined && currentGeneration !== input.expectedGeneration) {
        const entry = record(null, null, "stale-kick");
        return {
          status: "rejected",
          code: "stale-kick",
          why: "Kick is stale: the latch changed since confirmation; refresh and confirm again.",
          terminalId: null,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      const sit = await this.sits.get(input.owner, input.repo, input.issueNumber);
      if (!sit) {
        const entry = record(null, null, "not-found");
        return {
          status: "rejected",
          code: "not-found",
          why: `No sitting row for ${input.owner}/${input.repo}#${input.issueNumber}.`,
          terminalId: null,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      if (sit.reason !== "implement-latch") {
        const entry = record(null, null, "stale-kick");
        return {
          status: "rejected",
          code: "stale-kick",
          why: `Kick id does not match the item's current reason (expected ${JSON.stringify(sit.reason)}).`,
          terminalId: null,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      if (!STUCK_KICK_ALIASES.has(input.kick.trim())) {
        const entry = record(null, null, "stale-kick");
        return {
          status: "rejected",
          code: "stale-kick",
          why: `Kick id does not match the item's current reason (expected "stuck").`,
          terminalId: null,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      if (latch?.skipReason == null || !parseSkipWhy(latch.skipReason).latches) {
        const entry = record(null, null, "not-kickable");
        return {
          status: "rejected",
          code: "not-kickable",
          why: "No kick: no stuck latch for this issue; sitting on purpose until the owning job finishes.",
          terminalId: null,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      const feedbackReset = stuckKickTargetModule.isRoundCapFeedbackReset(latch.skipReason);
      const staleWhy = stuckKickTargetModule.feedbackResetStaleWhy(input, latch.generation ?? 0, latch.skipReason);
      if (staleWhy) {
        const entry = record(null, null, "stale-kick");
        return {
          status: "rejected",
          code: "stale-kick",
          why: staleWhy,
          terminalId: null,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      const candidates = this.rows.filter(
        (row) =>
          row.owner === input.owner &&
          row.repo === input.repo &&
          row.issueNumber === input.issueNumber &&
          (rowKind(row) === "follow-up" || rowKind(row) === "conflict" || rowKind(row) === "implement")
      );
      const terminals = candidates
        .filter((row) => row.state === "succeeded" || row.state === "skipped" || row.state === "failed")
        .sort((a, b) => a.id - b.id);
      const terminal = terminals.length > 0 ? terminals[terminals.length - 1] : undefined;
      const target = stuckKickTargetModule.resolveStuckKickTarget({
        issueNumber: input.issueNumber,
        headSha: input.headSha,
        closerPrNumber: input.closerPrNumber,
        syntheticPayload: input.syntheticPayload,
        terminalReviewJobId: input.terminalReviewJobId,
        feedbackReset,
        terminal,
      });
      if (!target.ok) {
        const entry = record(target.terminalId, null, target.code);
        return {
          status: "rejected",
          code: target.code,
          why: stuckKickTargetModule.stuckKickTargetRejectWhy(target, input.owner, input.repo, input.issueNumber),
          terminalId: target.terminalId,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      const { closer, headSha, payload: basePayload, terminalId: terminalLogId } = target;
      if (
        this.rows.some(
          (row) =>
            row.owner === input.owner &&
            row.repo === input.repo &&
            row.issueNumber === input.issueNumber &&
            (rowKind(row) === "implement" || rowKind(row) === "follow-up" || rowKind(row) === "conflict") &&
            (row.state === "queued" || row.state === "leased")
        )
      ) {
        const entry = record(terminalLogId, null, "conflict");
        return {
          status: "rejected",
          code: "conflict",
          why: `A job for ${input.owner}/${input.repo}#${input.issueNumber} is already queued or leased; not a second queued row.`,
          terminalId: terminalLogId,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      if (feedbackReset && stuckKickTargetModule.memoryReviewInflight(this.rows, input.owner, input.repo, closer)) {
        const entry = record(terminalLogId, null, "conflict");
        return {
          status: "rejected",
          code: "conflict",
          why: `A review for ${input.owner}/${input.repo}#${closer} is already queued or leased; not resetting the latch.`,
          terminalId: terminalLogId,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      const kind = stuckKickJobKind(input, latch.skipReason);
      const key = `${kind}:${input.owner}/${input.repo}#${closer}:${headSha}`;
      if (this.rows.some((row) => row.jobKey === key && (row.state === "queued" || row.state === "leased"))) {
        const entry = record(terminalLogId, null, "conflict");
        return {
          status: "rejected",
          code: "conflict",
          why: `A job for ${key} is already queued or leased; not a second queued row.`,
          terminalId: terminalLogId,
          newJobId: null,
          kickLogId: entry.id,
        };
      }
      // One locked section clears the issue skip latch and inserts the
      // worker job together; the sit row goes away because this enqueue
      // landed. Conflict-capped latches (and unmergeable pulls) queue
      // conflict resolution so the click does merge-of-default work instead
      // of a follow-up that would skip with `no unhandled feedback`.
      // Never opens a pull request, never unassigns, never labels.
      const generation = (latch.generation ?? 0) + 1;
      const cellsKey = { owner: input.owner, repo: input.repo, issueNumber: input.issueNumber };
      const previousCells = await this.skipLatches.get(cellsKey);
      try {
        // Worker kick clears only worker latch cells; review stuck lives in
        // review_stuck on the same row and must survive.
        await this.skipLatches.put(cellsKey, { followup: {}, conflict: {}, ci: {}, stuck: {} });
      } catch (err) {
        await this.skipLatches.put(cellsKey, previousCells).catch(() => {});
        throw err;
      }
      try {
        await this.sits.clear(input.owner, input.repo, input.issueNumber);
      } catch (err) {
        await this.skipLatches.put(cellsKey, previousCells).catch(() => {});
        const current = await this.sits.get(input.owner, input.repo, input.issueNumber).catch(() => undefined);
        if (!current) {
          const memoryRows = (this.sits as unknown as { rows?: Map<string, typeof sit> }).rows;
          if (memoryRows instanceof Map) {
            memoryRows.set(`${sit.owner.toLowerCase()}/${sit.repo.toLowerCase()}#${sit.number}`, { ...sit });
          } else {
            await this.sits.remember(sit.owner, sit.repo, sit.number, sit.reason).catch(() => {});
          }
        }
        throw err;
      }
      const job: ReviewJobRecord = {
        id: this.nextId++,
        jobKey: key,
        kind,
        owner: input.owner,
        repo: input.repo,
        prNumber: closer,
        headSha,
        issueNumber: input.issueNumber,
        payload: { ...basePayload, generation },
        delivery: input.delivery,
        state: "queued",
        attempt: 0,
        leasedBy: null,
        leasedUntil: null,
        resultMarkdown: null,
        resultRunner: null,
        resultReason: null,
        error: null,
        pendingStatusAt: null,
        publishedAt: null,
        prUpdatedAt: null,
        cancelRequested: false,
        createdAt: now,
        updatedAt: now,
      };
      this.rows.push(job);
      this.issueSkipLatches.set(latchKey, { generation, skipReason: null });
      const entry = record(terminalLogId, job.id, "ok");
      return { status: "ok", job: { ...job }, terminalId: terminalLogId ?? 0, deduped: false, kickLogId: entry.id };
    });
  }

  listKickLog(limit = 100): Promise<KickLogRecord[]> {
    return this.locked(() => {
      const cap = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 100;
      return [...this.kickLog]
        .sort((a, b) => b.id - a.id)
        .slice(0, cap)
        .map((row) => ({ ...row }));
    });
  }

  getKickByIdempotencyKey(key: string): Promise<KickLogRecord | undefined> {
    return this.locked(() => {
      if (!key) return undefined;
      const row = this.kickLog.find((entry) => entry.idempotencyKey === key);
      return row ? { ...row } : undefined;
    });
  }

  recordReopenKick(input: RecordReopenKickInput): Promise<KickLogRecord> {
    return this.locked(() => {
      if (input.idempotencyKey) {
        const prior = this.kickLog.find((entry) => entry.idempotencyKey === input.idempotencyKey);
        if (prior) {
          throw Object.assign(
            new Error(`duplicate key value violates unique constraint "review_kicks_idempotency_key"`),
            {
              code: "23505",
            }
          );
        }
      }
      const entry: KickLogRecord = {
        id: this.nextKickId++,
        idempotencyKey: input.idempotencyKey,
        actor: input.actor,
        owner: input.owner,
        repo: input.repo,
        number: input.number,
        commit: input.commit,
        kick: input.kick,
        result: input.result,
        terminalJobId: null,
        newJobId: null,
        createdAt: Date.now(),
      };
      this.kickLog.push(entry);
      return { ...entry };
    });
  }

  recordImplementKick(input: RecordImplementKickInput): Promise<KickLogRecord> {
    return this.locked(() => {
      if (input.idempotencyKey) {
        const prior = this.kickLog.find((entry) => entry.idempotencyKey === input.idempotencyKey);
        if (prior) {
          throw Object.assign(
            new Error(`duplicate key value violates unique constraint "review_kicks_idempotency_key"`),
            {
              code: "23505",
            }
          );
        }
      }
      const entry: KickLogRecord = {
        id: this.nextKickId++,
        idempotencyKey: input.idempotencyKey,
        actor: input.actor,
        owner: input.owner,
        repo: input.repo,
        number: input.issueNumber,
        commit: "",
        kick: input.kick,
        result: input.result,
        terminalJobId: input.terminalJobId,
        newJobId: input.newJobId,
        createdAt: Date.now(),
      };
      this.kickLog.push(entry);
      return { ...entry };
    });
  }

  cancelQueuedForIssue(owner: string, repo: string, issueNumber: number): Promise<number> {
    return this.locked(async () => {
      const now = Date.now();
      let n = 0;
      type Affected = { key: string; generation: number; state: "queued" | "leased"; kind: JobKind };
      const affected: Affected[] = [];
      for (const row of this.rows) {
        if (row.owner !== owner || row.repo !== repo || row.issueNumber !== issueNumber) continue;
        if (!WORKER_JOB_KINDS.includes(rowKind(row))) continue;
        if (row.state === "queued") {
          affected.push({
            key: row.jobKey,
            generation: payloadGeneration(row.payload),
            state: "queued",
            kind: rowKind(row),
          });
        } else if (row.state === "leased") {
          affected.push({
            key: row.jobKey,
            generation: payloadGeneration(row.payload),
            state: "leased",
            kind: rowKind(row),
          });
        }
      }
      // Deterministic key order preserves the same lock-before-row ordering as Postgres.
      affected.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      for (const row of this.rows) {
        if (row.owner !== owner || row.repo !== repo || row.issueNumber !== issueNumber) continue;
        if (!WORKER_JOB_KINDS.includes(rowKind(row))) continue;
        if (row.state === "queued") {
          row.state = "cancelled";
          row.leasedBy = null;
          row.leasedUntil = null;
          row.cancelRequested = false;
          if (row.error && isBackoffMarker(row.error)) row.error = null;
          row.updatedAt = now;
          await issueWorkStore.memoryReleaseTerminalIssueWork(this, row, now);
          n++;
        } else if (row.state === "leased") {
          // A running one-shot job owns this row: leave it leased so its
          // heartbeat keeps the lease, and mark it so the job stops its own
          // child and settles itself. The router must not post `stopped`
          // here; the job posts it when it settles.
          row.cancelRequested = true;
          row.updatedAt = now;
        }
      }
      const latchGen = this.latchGenerationFor(owner, repo, issueNumber);
      // Park causes already present for both queued (settled) and leased
      // (flagged) rows, scoped to the invalidated generation. Promotion only
      // for queued rows that left no active successor; leased rows keep their
      // active row until the worker settles.
      for (const entry of affected) {
        if (!isFollowUpKind(entry.kind)) continue;
        if (latchGen > 0) {
          await this.wakeCauses.parkPendingForKey(entry.key, WAKE_PARK_GENERATION_RESET, {
            generation: latchGen,
          });
        }
        await this.wakeCauses.parkPendingForKey(entry.key, WAKE_PARK_CANCELLED, {
          generation: entry.generation + 1,
        });
        if (entry.state === "queued") {
          await this.promoteOldestPendingForKeyLocked(entry.key);
        }
      }
      await this.handoffs.deleteForIssue(owner, repo, issueNumber);
      await this.sits.clear(owner, repo, issueNumber);
      return n;
    });
  }

  cancelQueuedForPull(owner: string, repo: string, prNumber: number): Promise<number> {
    return this.locked(() => {
      let n = 0;
      for (const row of this.rows) {
        if (row.owner !== owner || row.repo !== repo || row.prNumber !== prNumber || rowKind(row) !== REVIEW_KIND)
          continue;
        if (row.state === "queued") {
          row.state = "cancelled";
          row.leasedBy = null;
          row.leasedUntil = null;
          row.cancelRequested = false;
          if (row.error && isBackoffMarker(row.error)) row.error = null;
          row.updatedAt = Date.now();
          this.escalations.releaseActiveForRow(row.id);
          n++;
        } else if (row.state === "leased") row.cancelRequested = true;
      }
      return n;
    });
  }

  cancelWorkerJobsForPull(owner: string, repo: string, prNumber: number): Promise<number> {
    return cancelMemoryWorkerJobsForPull(
      {
        rows: this.rows,
        wakeCauses: this.wakeCauses,
        sits: this.sits,
        latchGenerationFor: (o, r, i) => this.latchGenerationFor(o, r, i),
        promote: (key) => this.promoteOldestPendingForKeyLocked(key),
        runExclusive: (fn) => this.locked(fn),
      },
      owner,
      repo,
      prNumber
    );
  }

  isCancelRequested(id: number): Promise<boolean> {
    return this.locked(() => {
      const row = this.rows.find((item) => item.id === id);
      return row?.cancelRequested === true;
    });
  }

  markCancelled(id: number, leasedBy: string, now?: Date): Promise<void> {
    return this.locked(async () => {
      const row = this.rows.find((item) => item.id === id);
      if (row?.state !== "leased" || row.leasedBy !== leasedBy) throw new MarkCancelledRefusedError(id);
      const kind = rowKind(row);
      const key = row.jobKey;
      const settlingGen = payloadGeneration(row.payload);
      const owner = row.owner;
      const repo = row.repo;
      const issueNumber = row.issueNumber;
      const prNumber = row.prNumber;
      const ts = now?.getTime() ?? Date.now();
      row.state = "cancelled";
      row.leasedBy = null;
      row.leasedUntil = null;
      delete row.leasedStartedAt;
      row.cancelRequested = false;
      if (row.error && isBackoffMarker(row.error)) row.error = null;
      row.updatedAt = ts;
      this.escalations.releaseActiveForRow(row.id);
      await issueWorkStore.memoryReleaseTerminalIssueWork(this, row, ts);
      if (!isFollowUpKind(kind)) return;
      await settleMemoryCancelledFollowUp(
        {
          wakeCauses: this.wakeCauses,
          sits: this.sits,
          latchGenerationFor: (o, r, i) => this.latchGenerationFor(o, r, i),
          promote: (promoteKey) => this.promoteOldestPendingForKeyLocked(promoteKey),
        },
        { jobKey: key, settlingGen, owner, repo, issueNumber, prNumber },
        false
      );
    });
  }

  countSucceeded(kind: JobKind, owner: string, repo: string, issueNumber: number): Promise<number> {
    return this.locked(() => {
      const generation = this.issueSkipLatches.get(issueSkipLatchKey(owner, repo, issueNumber))?.generation ?? 0;
      return this.rows.filter(
        (row) =>
          rowKind(row) === kind &&
          row.owner === owner &&
          row.repo === repo &&
          row.issueNumber === issueNumber &&
          row.state === "succeeded" &&
          payloadGeneration(row.payload) === generation
      ).length;
    });
  }

  readIssueSkipLatch(owner: string, repo: string, issueNumber: number): Promise<IssueSkipLatch> {
    return this.locked(() => {
      const latch = this.issueSkipLatches.get(issueSkipLatchKey(owner, repo, issueNumber));
      return latch ? { ...latch } : emptyIssueSkipLatch();
    });
  }

  clearIssueSkipLatch(owner: string, repo: string, issueNumber: number): Promise<IssueSkipLatch> {
    return this.locked(async () => {
      const key = issueSkipLatchKey(owner, repo, issueNumber);
      const current = this.issueSkipLatches.get(key);
      const next: IssueSkipLatch = { generation: (current?.generation ?? 0) + 1, skipReason: null };
      this.issueSkipLatches.set(key, next);
      // Worker kill-switch clears only worker latch cells; review stuck lives
      // in review_stuck on the same row and must survive.
      await this.skipLatches.put({ owner, repo, issueNumber }, { followup: {}, conflict: {}, ci: {}, stuck: {} });
      await this.handoffs.deleteForIssue(owner, repo, issueNumber);
      await this.sits.clear(owner, repo, issueNumber);
      return { ...next };
    });
  }

  setIssueSkipReason(owner: string, repo: string, issueNumber: number, reason: string): Promise<void> {
    return this.locked(() => {
      const key = issueSkipLatchKey(owner, repo, issueNumber);
      const current = this.issueSkipLatches.get(key);
      this.issueSkipLatches.set(key, { generation: current?.generation ?? 0, skipReason: reason });
    });
  }
  settleBlockingRoundCapHandover(
    input: roundCapSettlement.RoundCapHandoverSettlementInput
  ): Promise<roundCapSettlement.RoundCapHandoverSettlementOutcome> {
    return roundCapSettlement.memorySettleRoundCapHandover(this, input);
  }
  listRoundCapLatchedIssues(limit?: number): Promise<roundCapSettlement.RoundCapLatchedIssue[]> {
    return this.locked(() => roundCapSettlement.listRoundCapLatchedMemory(this, limit));
  }
  repairRoundCapSit(input: roundCapSitRepair.RoundCapSitRepairInput): Promise<boolean> {
    return roundCapSitRepair.memoryRepairRoundCapSit(this, input);
  }

  clearMergeDefaultStuckLatchIfUnchanged(
    opts: import("./merge_default_clear.ts").MergeDefaultClearOpts
  ): Promise<boolean> {
    return this.locked(() => {
      const row = this.rows.find((item) => item.id === opts.jobId);
      const key = issueSkipLatchKey(opts.owner, opts.repo, opts.issueNumber);
      const latch = this.issueSkipLatches.get(key);
      const conflictValue = (this.skipLatches as MemorySkipLatchStore).peekConflictCell({
        owner: opts.owner,
        repo: opts.repo,
        issueNumber: opts.issueNumber,
      });
      if (!memoryMergeDefaultClearShouldClear({ row, latch, conflictValue, clear: opts })) return false;
      this.issueSkipLatches.set(key, { generation: latch!.generation, skipReason: null });
      return true;
    });
  }

  checkRoleGate(role: RoleGateRole, now = new Date()): Promise<RoleGateStatus> {
    return this.locked(() => {
      const gate = this.roleGates.get(role);
      return roleGateStatusFromMs({
        role,
        infraConsecutive: gate?.infraConsecutive ?? 0,
        infraOpenUntil: gate?.infraOpenUntil ?? null,
        quotaUntil: gate?.quotaUntil ?? null,
        nowMs: now.getTime(),
      });
    });
  }

  mayStartWork(role: RoleGateRole, now = new Date()): Promise<boolean> {
    return this.checkRoleGate(role, now).then((status) => status.mayStart);
  }

  recordRoleInfra(role: RoleGateRole, now = new Date()): Promise<void> {
    return this.locked(() => {
      const nowMs = now.getTime();
      const gate = this.roleGates.get(role) ?? { infraConsecutive: 0, infraOpenUntil: null, quotaUntil: null };
      const consecutive = gate.infraConsecutive + 1;
      const halfOpen = gate.infraOpenUntil != null && gate.infraOpenUntil <= nowMs;
      const shouldOpen = halfOpen || consecutive >= INFRA_BREAKER_CONSECUTIVE;
      this.roleGates.set(role, {
        infraConsecutive: consecutive,
        infraOpenUntil: shouldOpen ? nowMs + INFRA_BREAKER_COOLDOWN_MS : gate.infraOpenUntil,
        quotaUntil: gate.quotaUntil,
      });
    });
  }

  recordRoleSuccess(role: RoleGateRole): Promise<void> {
    return this.locked(() => {
      const gate = this.roleGates.get(role);
      this.roleGates.set(role, {
        infraConsecutive: 0,
        infraOpenUntil: null,
        quotaUntil: gate?.quotaUntil ?? null,
      });
    });
  }

  recordRoleQuotaWait(role: RoleGateRole, until: Date | number): Promise<void> {
    return this.locked(() => {
      const untilMs = until instanceof Date ? until.getTime() : until;
      if (!Number.isFinite(untilMs)) return;
      const gate = this.roleGates.get(role) ?? { infraConsecutive: 0, infraOpenUntil: null, quotaUntil: null };
      this.roleGates.set(role, {
        infraConsecutive: gate.infraConsecutive,
        infraOpenUntil: gate.infraOpenUntil,
        quotaUntil: gate.quotaUntil == null ? untilMs : Math.max(gate.quotaUntil, untilMs),
      });
    });
  }

  recordRunnerCooldown(
    role: RoleGateRole,
    runner: string,
    until: Date | number,
    reason?: string,
    source?: string | null,
    fingerprint?: string | null
  ): Promise<void> {
    return this.locked(() => {
      const untilMs = until instanceof Date ? until.getTime() : until;
      if (!runner || !Number.isFinite(untilMs)) return;
      const key = `${role}:${runner}`;
      const prev = this.runnerCooldowns.get(key);
      // Keep the max: a shorter cooldown never shortens a longer one, and the
      // stored reason/source/fingerprint always describe the winning entry.
      // Mirrors the Postgres upsert below; REVIEW.md requires both to agree.
      if (prev == null || untilMs > prev.untilMs) {
        this.runnerCooldowns.set(key, {
          untilMs,
          reason: reason ?? null,
          source: source ?? null,
          fingerprint: fingerprint ?? null,
        });
      }
    });
  }

  clearRunnerCooldown(role: RoleGateRole, runner: string): Promise<void> {
    return this.locked(() => {
      this.runnerCooldowns.delete(`${role}:${runner}`);
    });
  }

  listRunnerCooldowns(
    role: RoleGateRole
  ): Promise<
    Array<{ runner: string; untilMs: number; reason: string | null; source: string | null; fingerprint: string | null }>
  > {
    return this.locked(() => {
      const out: Array<{
        runner: string;
        untilMs: number;
        reason: string | null;
        source: string | null;
        fingerprint: string | null;
      }> = [];
      for (const [key, value] of this.runnerCooldowns) {
        const sep = key.indexOf(":");
        if (sep < 0) continue;
        if (key.slice(0, sep) !== role) continue;
        out.push({
          runner: key.slice(sep + 1),
          untilMs: value.untilMs,
          reason: value.reason,
          source: value.source,
          fingerprint: value.fingerprint,
        });
      }
      return out;
    });
  }

  private sharedLock<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
    const prev = this.sharedLocks.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.sharedLocks.set(
      key,
      prev.then(() => next)
    );
    return prev.then(async () => {
      try {
        return await fn();
      } finally {
        release();
        if (this.sharedLocks.get(key) === next) this.sharedLocks.delete(key);
      }
    });
  }

  private readSharedLedger(
    owner: string,
    repo: string,
    sinceMs: number,
    nowMs: number
  ): import("./shared_failure.ts").SharedFailureLedgerEntry[] {
    const out: import("./shared_failure.ts").SharedFailureLedgerEntry[] = [];
    for (const row of this.rows) {
      if (row.owner !== owner || row.repo !== repo) continue;
      if (rowKind(row) !== "follow-up") continue;
      const rec = (row.resultJson as unknown as { sharedFailures?: unknown } | null | undefined)?.sharedFailures;
      if (!Array.isArray(rec)) continue;
      for (const entry of rec) {
        if (!entry || typeof entry !== "object") continue;
        const e = entry as {
          check?: unknown;
          fingerprint?: unknown;
          waiterFor?: unknown;
          updatedAt?: unknown;
          headSha?: unknown;
        };
        if (typeof e.check !== "string" || typeof e.fingerprint !== "string") continue;
        const updatedAt = typeof e.updatedAt === "number" ? e.updatedAt : row.updatedAt;
        if (!Number.isFinite(updatedAt) || updatedAt < sinceMs || updatedAt > nowMs) continue;
        out.push({
          prNumber: row.prNumber,
          check: e.check,
          fingerprint: e.fingerprint,
          ...(typeof e.waiterFor === "number" ? { waiterFor: e.waiterFor } : {}),
          updatedAt,
          ...(typeof e.headSha === "string" ? { headSha: e.headSha } : {}),
        });
      }
    }
    // Tests that record without a ledger row use the auxiliary ledger below.
    for (const entry of this.sharedLedger) {
      const current = entry as unknown as {
        owner?: unknown;
        repo?: unknown;
      } & import("./shared_failure.ts").SharedFailureLedgerEntry;
      if (current.owner !== undefined || current.repo !== undefined) continue;
      void current;
    }
    return out;
  }

  listSharedFailures(
    owner: string,
    repo: string,
    sinceMs: number,
    nowMs = Date.now()
  ): Promise<import("./shared_failure.ts").SharedFailureLedgerEntry[]> {
    return this.locked(() => {
      const fromRows = this.readSharedLedger(owner, repo, sinceMs, nowMs);
      const fromAux = this.sharedLedger.filter(
        (entry) => (entry as unknown as { owner?: string }).owner === undefined || true
      );
      void fromAux;
      // Auxiliary ledger stores owner/repo alongside; filter here.
      const aux = (
        this.sharedLedger as Array<
          import("./shared_failure.ts").SharedFailureLedgerEntry & { owner: string; repo: string }
        >
      ).filter(
        (entry) =>
          entry.owner === owner && entry.repo === repo && entry.updatedAt >= sinceMs && entry.updatedAt <= nowMs
      );
      const merged = [...fromRows, ...aux.map(({ owner: _o, repo: _r, ...rest }) => rest)];
      return merged;
    });
  }

  recordSharedFailures(
    owner: string,
    repo: string,
    prNumber: number,
    headSha: string | undefined,
    entries: Array<{ check: string; fingerprint: string; waiterFor?: number | null }>,
    nowMs = Date.now()
  ): Promise<void> {
    return this.locked(() => {
      const timestamp = nowMs;
      // Persist in the auxiliary ledger (drives election) and mirror into the
      // latest follow-up row's result_json so no new table is needed.
      for (const entry of entries) {
        const existing = (
          this.sharedLedger as Array<
            import("./shared_failure.ts").SharedFailureLedgerEntry & { owner: string; repo: string }
          >
        ).find(
          (item) =>
            item.owner === owner &&
            item.repo === repo &&
            item.prNumber === prNumber &&
            item.check === entry.check &&
            item.fingerprint === entry.fingerprint
        );
        if (existing) {
          existing.waiterFor = entry.waiterFor ?? null;
          existing.updatedAt = timestamp;
          if (headSha !== undefined) existing.headSha = headSha;
        } else {
          (
            this.sharedLedger as Array<
              import("./shared_failure.ts").SharedFailureLedgerEntry & { owner: string; repo: string }
            >
          ).push({
            owner,
            repo,
            prNumber,
            check: entry.check,
            fingerprint: entry.fingerprint,
            ...(entry.waiterFor != null ? { waiterFor: entry.waiterFor } : {}),
            updatedAt: timestamp,
            ...(headSha !== undefined ? { headSha } : {}),
          });
        }
      }
      const rows = this.rows.filter(
        (row) => row.owner === owner && row.repo === repo && row.prNumber === prNumber && rowKind(row) === "follow-up"
      );
      const target = rows.sort((a, b) => b.id - a.id)[0];
      if (target) {
        const prev = (target.resultJson as unknown as { sharedFailures?: unknown[] } | null | undefined)
          ?.sharedFailures;
        const merged = Array.isArray(prev) ? [...prev] : [];
        for (const entry of entries) {
          const idx = merged.findIndex(
            (item) =>
              item &&
              typeof item === "object" &&
              (item as { check?: unknown }).check === entry.check &&
              (item as { fingerprint?: unknown }).fingerprint === entry.fingerprint
          );
          const record = {
            check: entry.check,
            fingerprint: entry.fingerprint,
            ...(entry.waiterFor != null ? { waiterFor: entry.waiterFor } : {}),
            updatedAt: timestamp,
            ...(headSha !== undefined ? { headSha } : {}),
          };
          if (idx >= 0) merged[idx] = record;
          else merged.push(record);
        }
        const base =
          target.resultJson && typeof target.resultJson === "object"
            ? (target.resultJson as unknown as Record<string, unknown>)
            : {
                version: 1,
                state: "incomplete",
                findings: [],
                counts: { bug: 0, risk: 0, question: 0, suggestion: 0 },
              };
        target.resultJson = { ...base, sharedFailures: merged } as unknown as typeof target.resultJson;
        target.updatedAt = timestamp;
      }
    });
  }

  electSharedFailure(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    headSha?: string;
    check: string;
    fingerprint: string;
    nowMs?: number;
    isOpen: (prNumber: number) => boolean | Promise<boolean>;
    isLivePush: (prNumber: number) => boolean | Promise<boolean>;
    isMerged?: (prNumber: number) => boolean | Promise<boolean>;
  }): Promise<{ role: "first" } | { role: "waiter"; firstPr: number }> {
    const key = `${opts.owner}/${opts.repo}#${opts.fingerprint}:${opts.check}`;
    return this.sharedLock(key, async () => {
      const nowMs = opts.nowMs ?? Date.now();
      const { SHARED_FAILURE_WINDOW_MS } = await import("./shared_failure.ts");
      const sinceMs = nowMs - SHARED_FAILURE_WINDOW_MS;
      const fromRows = this.readSharedLedger(opts.owner, opts.repo, sinceMs, nowMs);
      const aux = (
        this.sharedLedger as Array<
          import("./shared_failure.ts").SharedFailureLedgerEntry & { owner: string; repo: string }
        >
      ).filter(
        (entry) =>
          entry.owner === opts.owner &&
          entry.repo === opts.repo &&
          entry.updatedAt >= sinceMs &&
          entry.updatedAt <= nowMs
      );
      const entries = [...fromRows, ...aux.map(({ owner: _o, repo: _r, ...rest }) => rest)];
      const { pickSharedFirst } = await import("./shared_failure.ts");
      const openCache = new Map<number, boolean>();
      const liveCache = new Map<number, boolean>();
      const mergedCache = new Map<number, boolean>();
      const isOpen = async (pr: number) => {
        if (!openCache.has(pr)) openCache.set(pr, Boolean(await opts.isOpen(pr)));
        return openCache.get(pr) as boolean;
      };
      const isLivePush = async (pr: number) => {
        if (!liveCache.has(pr)) liveCache.set(pr, Boolean(await opts.isLivePush(pr)));
        return liveCache.get(pr) as boolean;
      };
      const isMerged = async (pr: number) => {
        if (!opts.isMerged) return false;
        if (!mergedCache.has(pr)) mergedCache.set(pr, Boolean(await opts.isMerged(pr)));
        return mergedCache.get(pr) as boolean;
      };
      // Resolve synchronously when callbacks are sync; otherwise await.
      const syncEntries = entries.filter(
        (entry) => entry.check === opts.check && entry.fingerprint === opts.fingerprint
      );
      let found: { firstPr: number; check: string } | undefined;
      // Evaluate in ledger age order (oldest first) so the earliest live
      // first wins even when callbacks are async.
      const sorted = [...syncEntries].sort((a, b) => a.updatedAt - b.updatedAt || a.prNumber - b.prNumber);
      for (const entry of sorted) {
        if (entry.prNumber === opts.prNumber) continue;
        const first = entry.waiterFor ?? entry.prNumber;
        if (first === opts.prNumber) continue;
        if (await isMerged(first)) continue;
        if (!(await isOpen(first))) continue;
        if (!(await isLivePush(first))) continue;
        found = { firstPr: first, check: entry.check };
        break;
      }
      void pickSharedFirst;
      const recordDirect = (waiterFor: number | null): void => {
        type Aux = import("./shared_failure.ts").SharedFailureLedgerEntry & {
          owner: string;
          repo: string;
        };
        const ledger = this.sharedLedger as unknown as Aux[];
        const existing = ledger.find(
          (item) =>
            item.owner === opts.owner &&
            item.repo === opts.repo &&
            item.prNumber === opts.prNumber &&
            item.check === opts.check &&
            item.fingerprint === opts.fingerprint
        );
        if (existing) {
          existing.waiterFor = waiterFor;
          existing.updatedAt = nowMs;
          if (opts.headSha !== undefined) existing.headSha = opts.headSha;
        } else {
          ledger.push({
            owner: opts.owner,
            repo: opts.repo,
            prNumber: opts.prNumber,
            check: opts.check,
            fingerprint: opts.fingerprint,
            ...(waiterFor != null ? { waiterFor } : {}),
            updatedAt: nowMs,
            ...(opts.headSha !== undefined ? { headSha: opts.headSha } : {}),
          });
        }
        const rows = this.rows.filter(
          (row) =>
            row.owner === opts.owner &&
            row.repo === opts.repo &&
            row.prNumber === opts.prNumber &&
            rowKind(row) === "follow-up"
        );
        const target = rows.sort((a, b) => b.id - a.id)[0];
        if (target) {
          const prev = (target.resultJson as unknown as { sharedFailures?: unknown[] } | null | undefined)
            ?.sharedFailures;
          const merged = Array.isArray(prev) ? [...prev] : [];
          const record = {
            check: opts.check,
            fingerprint: opts.fingerprint,
            ...(waiterFor != null ? { waiterFor } : {}),
            updatedAt: nowMs,
            ...(opts.headSha !== undefined ? { headSha: opts.headSha } : {}),
          };
          const idx = merged.findIndex(
            (item) =>
              item !== null &&
              typeof item === "object" &&
              (item as { check?: unknown }).check === opts.check &&
              (item as { fingerprint?: unknown }).fingerprint === opts.fingerprint
          );
          if (idx >= 0) merged[idx] = record;
          else merged.push(record);
          const base =
            target.resultJson && typeof target.resultJson === "object"
              ? (target.resultJson as unknown as Record<string, unknown>)
              : {
                  version: 1,
                  state: "incomplete",
                  findings: [],
                  counts: { bug: 0, risk: 0, question: 0, suggestion: 0 },
                };
          target.resultJson = { ...base, sharedFailures: merged } as unknown as typeof target.resultJson;
          target.updatedAt = nowMs;
        }
      };
      if (found) {
        recordDirect(found.firstPr);
        return { role: "waiter", firstPr: found.firstPr };
      }
      recordDirect(null);
      return { role: "first" };
    });
  }

  listWaitersForFirst(
    owner: string,
    repo: string,
    firstPr: number,
    isOpen: (prNumber: number) => boolean | Promise<boolean>
  ): Promise<number[]> {
    return this.locked(async () => {
      const { waitersForFirst } = await import("./shared_failure.ts");
      const nowMs = Date.now();
      const fromRows = this.readSharedLedger(owner, repo, 0, nowMs);
      const aux = (
        this.sharedLedger as Array<
          import("./shared_failure.ts").SharedFailureLedgerEntry & { owner: string; repo: string }
        >
      ).filter((entry) => entry.owner === owner && entry.repo === repo);
      const entries = [...fromRows, ...aux.map(({ owner: _o, repo: _r, ...rest }) => rest)];
      const openCache = new Map<number, boolean>();
      const checkOpen = async (pr: number) => {
        if (!openCache.has(pr)) openCache.set(pr, Boolean(await isOpen(pr)));
        return openCache.get(pr) as boolean;
      };
      const out = new Set<number>();
      for (const pr of waitersForFirst(entries, firstPr, (pr) => openCache.get(pr) ?? true)) {
        void pr;
      }
      for (const entry of entries) {
        if (entry.waiterFor !== firstPr) continue;
        if (!(await checkOpen(entry.prNumber))) continue;
        out.add(entry.prNumber);
      }
      return [...out].sort((a, b) => a - b);
    });
  }
}

type ReviewJobRow = {
  id: unknown;
  job_key: unknown;
  kind: unknown;
  owner: unknown;
  repo: unknown;
  pr_number: unknown;
  head_sha: unknown;
  issue_number: unknown;
  payload: unknown;
  delivery: unknown;
  state: unknown;
  attempt: unknown;
  leased_by: unknown;
  leased_until: unknown;
  leased_started_at?: unknown;
  result_markdown: unknown;
  result_runner?: unknown;
  result_json?: unknown;
  recovery_outcome?: unknown;
  result_reason: unknown;
  error: unknown;
  pending_status_at: unknown;
  published_at: unknown;
  pr_updated_at: unknown;
  rewake_requested?: unknown;
  cancel_requested?: unknown;
  reclaim_publish_failures?: unknown;
  harness_mode?: unknown;
  pi_profile?: unknown;
  pi_role?: unknown;
  pi_model?: unknown;
  pi_funding_pool?: unknown;
  pi_payer?: unknown;
  pi_outcome?: unknown;
  pi_tokens_input?: unknown;
  pi_tokens_cache_read?: unknown;
  pi_tokens_output?: unknown;
  pi_tokens_cache_write?: unknown;
  pi_tokens_reasoning?: unknown;
  created_at: unknown;
  updated_at: unknown;
};

// Bun's `PostgresError` carries the SQLSTATE in `errno` and puts `ERR_POSTGRES_SERVER_ERROR`
// in `code`, so reading `code` / `sqlState` alone never matches a real unique violation and
// `lease()` would surface a routine index race as a dead queue. Covered by the real-Postgres
// suite in test/review_jobs_pg.test.ts.
export function isUniqueViolation(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth++) {
    const rec = current as { code?: unknown; sqlState?: unknown; errno?: unknown; cause?: unknown };
    for (const value of [rec.code, rec.sqlState, rec.errno]) {
      if (value === "23505" || value === 23505) return true;
    }
    current = rec.cause;
  }
  return false;
}

function strOrNull(value: unknown): string | null {
  if (value == null) return null;
  return String(value);
}

function epoch(value: unknown): number | null {
  if (value == null) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function epochRequired(value: unknown): number {
  return epoch(value) ?? Date.now();
}

function parseResultJson(value: unknown): ReviewRecord | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") {
    if (!value) return undefined;
    try {
      return JSON.parse(value) as ReviewRecord;
    } catch {
      return undefined;
    }
  }
  if (typeof value === "object") return value as ReviewRecord;
  return undefined;
}

/**
 * `result_json` for a shared-failure row. Bun's SQL driver JSON-encodes bound
 * values, so a pre-stringified object would come back as a doubly-encoded
 * string scalar and SQL `? 'sharedFailures'` would miss it. New writes pass
 * objects; this still accepts the old string form so rows written before the
 * fix keep working until they age out of the window.
 */
function asJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value != null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string" && value !== "") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed != null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function mapRow(row: ReviewJobRow): ReviewJobRecord {
  // Old rows predate the #810 column and read as absent: only carry a
  // nonzero count so existing whole-row assertions do not change.
  const reclaimFailures = reclaimPublishFailuresOf(row);
  return {
    id: num(row.id),
    jobKey: str(row.job_key),
    kind: (str(row.kind) || REVIEW_KIND) as JobKind,
    owner: str(row.owner),
    repo: str(row.repo),
    prNumber: num(row.pr_number),
    headSha: str(row.head_sha),
    issueNumber: row.issue_number == null || row.issue_number === "" ? null : num(row.issue_number),
    payload: parsePayload(row.payload),
    delivery: str(row.delivery),
    state: str(row.state) as ReviewJobState,
    attempt: num(row.attempt),
    leasedBy: strOrNull(row.leased_by),
    leasedUntil: epoch(row.leased_until),
    // Old rows predate the reclaim-metrics column and read as absent: only
    // carry a non-null start so existing whole-row assertions do not change.
    ...(epoch(row.leased_started_at) == null ? {} : { leasedStartedAt: epoch(row.leased_started_at) }),
    resultMarkdown: strOrNull(row.result_markdown),
    resultRunner: strOrNull(row.result_runner),
    // Old rows predate the column and read as absent: omit the field instead
    // of setting null so existing whole-row assertions do not change.
    ...(row.result_json == null ? {} : { resultJson: parseResultJson(row.result_json) ?? null }),
    ...recoveryOutcomeField(row.recovery_outcome),
    resultReason: strOrNull(row.result_reason),
    error: strOrNull(row.error),
    pendingStatusAt: epoch(row.pending_status_at),
    publishedAt: epoch(row.published_at),
    prUpdatedAt: epoch(row.pr_updated_at),
    rewakeRequested: row.rewake_requested === true || row.rewake_requested === "t",
    cancelRequested: row.cancel_requested === true || row.cancel_requested === "t",
    // Old rows predate the #810 column and read as absent: only carry a
    // nonzero count so existing whole-row assertions do not change.
    ...(reclaimFailures > 0 ? { reclaimPublishFailures: reclaimFailures } : {}),
    // Old rows predate the harness-mode stamp and read as absent (legacy).
    // Only carry a non-legacy value so existing whole-row assertions do not change.
    ...(row.harness_mode == null || String(row.harness_mode) === "" || String(row.harness_mode) === "legacy"
      ? {}
      : { harnessMode: String(row.harness_mode) }),
    // Old rows predate every pi stamp column and read as absent. Only carry
    // a complete stamp so existing whole-row assertions do not change.
    ...piAttemptFieldsOf(row),
    createdAt: epochRequired(row.created_at),
    updatedAt: epochRequired(row.updated_at),
  };
}

function piAttemptFieldsOf(row: ReviewJobRow): Partial<ReviewJobRecord> {
  const stamp = piAttemptStampFromRecord({
    piProfile: row.pi_profile,
    piRole: row.pi_role,
    piModel: row.pi_model,
    piFundingPool: row.pi_funding_pool,
    piPayer: row.pi_payer,
    piOutcome: row.pi_outcome,
    piTokensInput: row.pi_tokens_input,
    piTokensCacheRead: row.pi_tokens_cache_read,
    piTokensOutput: row.pi_tokens_output,
    piTokensCacheWrite: row.pi_tokens_cache_write,
    piTokensReasoning: row.pi_tokens_reasoning,
  });
  if (!stamp) return {};
  const record = piAttemptStampToRecord(stamp);
  const out: Partial<ReviewJobRecord> = {};
  if (record.piProfile != null) out.piProfile = record.piProfile;
  if (record.piRole != null) out.piRole = record.piRole;
  if (record.piModel != null) out.piModel = record.piModel;
  if (record.piFundingPool != null) out.piFundingPool = record.piFundingPool;
  if (record.piPayer != null) out.piPayer = record.piPayer;
  if (record.piOutcome != null) out.piOutcome = record.piOutcome;
  // Unknown usage stays absent (never zero-filled): only carry stated cells.
  if (record.piTokensInput != null) out.piTokensInput = record.piTokensInput;
  if (record.piTokensCacheRead != null) out.piTokensCacheRead = record.piTokensCacheRead;
  if (record.piTokensOutput != null) out.piTokensOutput = record.piTokensOutput;
  if (record.piTokensCacheWrite != null) out.piTokensCacheWrite = record.piTokensCacheWrite;
  if (record.piTokensReasoning != null) out.piTokensReasoning = record.piTokensReasoning;
  return out;
}

function applyPiAttemptToRecord(row: ReviewJobRecord, stamp: PiAttemptStamp | null | undefined): void {
  if (!stamp) {
    delete row.piProfile;
    delete row.piRole;
    delete row.piModel;
    delete row.piFundingPool;
    delete row.piPayer;
    delete row.piOutcome;
    delete row.piTokensInput;
    delete row.piTokensCacheRead;
    delete row.piTokensOutput;
    delete row.piTokensCacheWrite;
    delete row.piTokensReasoning;
    return;
  }
  const record = piAttemptStampToRecord(stamp);
  if (record.piProfile == null) {
    delete row.piProfile;
    delete row.piRole;
    delete row.piModel;
    delete row.piFundingPool;
    delete row.piPayer;
    delete row.piOutcome;
    delete row.piTokensInput;
    delete row.piTokensCacheRead;
    delete row.piTokensOutput;
    delete row.piTokensCacheWrite;
    delete row.piTokensReasoning;
    return;
  }
  row.piProfile = record.piProfile;
  row.piRole = record.piRole;
  row.piModel = record.piModel;
  row.piFundingPool = record.piFundingPool;
  row.piPayer = record.piPayer;
  row.piOutcome = record.piOutcome;
  // Unknown usage stays absent (never zero-filled).
  if (record.piTokensInput != null) row.piTokensInput = record.piTokensInput;
  else delete row.piTokensInput;
  if (record.piTokensCacheRead != null) row.piTokensCacheRead = record.piTokensCacheRead;
  else delete row.piTokensCacheRead;
  if (record.piTokensOutput != null) row.piTokensOutput = record.piTokensOutput;
  else delete row.piTokensOutput;
  if (record.piTokensCacheWrite != null) row.piTokensCacheWrite = record.piTokensCacheWrite;
  else delete row.piTokensCacheWrite;
  if (record.piTokensReasoning != null) row.piTokensReasoning = record.piTokensReasoning;
  else delete row.piTokensReasoning;
}

function reclaimPublishFailuresOf(row: ReviewJobRow): number {
  const raw = row.reclaim_publish_failures;
  if (raw == null || raw === "") return 0;
  const n = typeof raw === "bigint" ? Number(raw) : typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Router-only migration lock. One process per job would otherwise take a
 * table lock on every pod start (`ALTER TABLE ... IF NOT EXISTS`). The router
 * holds this advisory xact lock for the whole migration so concurrent
 * migrators serialize instead of conflicting. `SKIP LOCKED` on the reclaim
 * and lease paths keeps the worker safe alongside the router.
 */
async function withLedgerMigrationLock(sql: SqlClient, fn: (tx: SqlClient) => Promise<void>): Promise<void> {
  await sql.begin(async (tx) => {
    await tx.unsafe(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, ["jumi_ledger_migrate"]);
    await fn(tx);
  });
}

export const REQUIRED_LEDGER_TABLES = [
  "review_jobs",
  "issue_skip_latches",
  "router_sits",
  "closed_pulls",
  "review_kicks",
  "pr_writer_provenance",
  "pr_publication_intents",
  "jumi_run_usage",
  "role_gates",
  "issue_handoffs",
  "jumi_review_suggestions",
  "jumi_review_findings",
  "jumi_job_reclaims",
  "review_handover_pending",
  "review_escalations",
  "strict_refresh_slots",
  "follow_up_wake_causes",
  "automerge_reconcile",
  "automerge_reconcile_cause",
  "push_confirm",
  "push_confirm_cause",
  "pi_first_pr_publications",
  "pi_pool_holds",
  "jumi_model_runs",
  "runner_quota_readings",
  "jumi_quota_recovery_state",
  "jumi_issue_work_places",
  "jumi_issue_work_state",
  "jumi_issue_work_deployment",
  "jumi_limit_wait_notices",
  "jumi_review_limit_wait_notices",
] as const;

const REQUIRED_REVIEW_JOB_COLUMNS = [
  "job_key",
  "kind",
  "issue_number",
  "payload",
  "result_runner",
  "result_json",
  "recovery_outcome",
  "rewake_requested",
  "cancel_requested",
  "harness_mode",
  "pi_profile",
  "pi_role",
  "pi_model",
  "pi_funding_pool",
  "pi_payer",
  "pi_outcome",
  "pi_tokens_input",
  "pi_tokens_cache_read",
  "pi_tokens_output",
  "pi_tokens_cache_write",
  "pi_tokens_reasoning",
  "leased_started_at",
] as const;

/**
 * Job-mode schema check. Never migrates: a job pod on the old image can run
 * for hours after a rollout, so schema changes stay compatible and the job
 * fails clearly when the router has not migrated yet.
 */
export async function assertLedgerSchema(sql: SqlClient): Promise<void> {
  const tables = asRows<{ name: unknown }>(
    await sql.unsafe(
      `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1::text[])`,
      [pgTextArrayLiteral([...REQUIRED_LEDGER_TABLES])]
    )
  );
  const present = new Set(tables.map((row) => str(row.name)));
  const missingTables = [...REQUIRED_LEDGER_TABLES].filter((table) => !present.has(table));
  if (missingTables.length > 0) {
    throw new Error(
      `ledger schema is outdated (missing tables: ${missingTables.join(", ")}); router must migrate first`
    );
  }
  const columns = asRows<{ name: unknown }>(
    await sql.unsafe(
      `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'review_jobs' AND column_name = ANY($1::text[])`,
      [pgTextArrayLiteral([...REQUIRED_REVIEW_JOB_COLUMNS])]
    )
  );
  const presentColumns = new Set(columns.map((row) => str(row.name)));
  const missingColumns = [...REQUIRED_REVIEW_JOB_COLUMNS].filter((col) => !presentColumns.has(col));
  if (missingColumns.length > 0) {
    throw new Error(
      `ledger schema is outdated (review_jobs missing columns: ${missingColumns.join(", ")}); router must migrate first`
    );
  }
  const poolColumns = asRows<{ name: unknown }>(
    await sql.unsafe(
      `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'pi_pool_holds' AND column_name = ANY($1::text[])`,
      [pgTextArrayLiteral(PI_POOL_HOLD_COLUMNS)]
    )
  );
  const presentPoolColumns = new Set(poolColumns.map((row) => str(row.name)));
  const missingPoolColumns = PI_POOL_HOLD_COLUMNS.filter((col) => !presentPoolColumns.has(col));
  if (missingPoolColumns.length > 0) {
    throw new Error(
      `ledger schema is outdated (pi_pool_holds missing columns: ${missingPoolColumns.join(", ")}); router must migrate first`
    );
  }
  const modelRunColumns = asRows<{ name: unknown }>(
    await sql.unsafe(
      `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'jumi_model_runs' AND column_name = ANY($1::text[])`,
      [pgTextArrayLiteral([...apiKeySpendStore.API_KEY_SPEND_COLUMNS])]
    )
  );
  const presentModelRunColumns = new Set(modelRunColumns.map((row) => str(row.name)));
  const missingModelRunColumns = apiKeySpendStore.API_KEY_SPEND_COLUMNS.filter(
    (col) => !presentModelRunColumns.has(col)
  );
  if (missingModelRunColumns.length > 0) {
    throw new Error(
      `ledger schema is outdated (jumi_model_runs missing columns: ${missingModelRunColumns.join(", ")}); router must migrate first`
    );
  }
  await issueWorkStore.assertIssueWorkModelRunColumns(sql);
}

/**
 * Single fenced terminal transition shared by `markPublished` and
 * `markPublishedWithHandover` so semantics cannot drift. Returns the settled
 * row, or null when nothing matched; callers throw the typed refusal only
 * after `begin` (the SQL client wraps in-transaction throws as queue errors).
 */
async function pgMarkPublishedUpdate(
  sql: SqlClient,
  id: number,
  leasedBy: string,
  outcome: publishRow.MarkPublishedOutcome
): Promise<{
  state: string;
  jobKey: string;
  kind: string;
  owner: string;
  repo: string;
  issueNumber: number | null;
  prNumber: number;
  payload: unknown;
} | null> {
  // Cancel wins atomically like the rewake branch: a mark that lands after
  // the tick's final poll settles to `cancelled` instead of publishing.
  const rows = asRows<{
    state: unknown;
    job_key: unknown;
    kind: unknown;
    owner: unknown;
    repo: unknown;
    issue_number: unknown;
    pr_number: unknown;
    payload: unknown;
  }>(
    await sql.unsafe(
      `UPDATE review_jobs
       SET state = CASE WHEN cancel_requested THEN 'cancelled' WHEN $5::boolean AND rewake_requested THEN 'queued' ELSE $3 END,
           result_reason = CASE WHEN cancel_requested THEN result_reason WHEN $5::boolean AND rewake_requested THEN NULL ELSE COALESCE($4, result_reason) END,
           published_at = CASE WHEN cancel_requested THEN published_at WHEN $5::boolean AND rewake_requested THEN published_at ELSE NOW() END,
           rewake_requested = FALSE,
           cancel_requested = FALSE,
           leased_by = NULL,
           leased_until = NULL,
           leased_started_at = NULL,
           updated_at = NOW()
       WHERE id = $1 AND leased_by = $2 AND state = 'leased'
       RETURNING state, job_key, kind, owner, repo, issue_number, pr_number, payload`,
      [id, leasedBy, outcome.state, outcome.reason ?? null, publishRow.isCiRewakeOutcome(outcome)]
    )
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  if (str(row.state) !== "queued") await releaseActiveEscalationClaimsTx(sql, [id]);
  return {
    state: str(row.state),
    jobKey: str(row.job_key),
    kind: str(row.kind) || REVIEW_KIND,
    owner: str(row.owner),
    repo: str(row.repo),
    issueNumber: row.issue_number == null || row.issue_number === "" ? null : num(row.issue_number),
    prNumber: row.pr_number == null || row.pr_number === "" ? 0 : num(row.pr_number),
    payload: row.payload,
  };
}

export class PgReviewJobStore implements ReviewJobStore {
  readonly skipLatches: PgSkipLatchStore;
  readonly escalations: PgEscalationClaimStore;
  readonly sits: PgRouterSitStore;
  readonly provenance: PgProvenanceStore;
  readonly firstPrPublications: PgPiFirstPrPublicationStore;
  readonly handoffs: PgHandoffStore;
  readonly strictSlots: PgStrictRefreshSlotStore;
  readonly wakeCauses: PgFollowUpWakeCauseStore;
  readonly automergeReconcile: PgAutomergeReconcileStore;
  readonly pushConfirm: PgPushConfirmStore;
  readonly piPoolHolds: PgPiPoolHoldStore;
  readonly limitWaitNotices: LimitWaitNoticeStore;
  readonly reviewLimitWaitNotices: ReviewLimitWaitNoticeStore;

  constructor(private readonly sql: SqlClient) {
    this.skipLatches = new PgSkipLatchStore(sql);
    this.escalations = new PgEscalationClaimStore(sql);
    this.sits = new PgRouterSitStore(sql);
    this.provenance = new PgProvenanceStore(sql);
    this.firstPrPublications = new PgPiFirstPrPublicationStore(sql);
    this.handoffs = new PgHandoffStore(sql);
    this.strictSlots = new PgStrictRefreshSlotStore(sql);
    this.wakeCauses = new PgFollowUpWakeCauseStore(sql);
    this.automergeReconcile = new PgAutomergeReconcileStore(sql);
    this.pushConfirm = new PgPushConfirmStore(sql);
    this.piPoolHolds = new PgPiPoolHoldStore(sql);
    this.limitWaitNotices = new PgLimitWaitNoticeStore(sql);
    this.reviewLimitWaitNotices = new PgReviewLimitWaitNoticeStore(sql);
  }

  async migrate(): Promise<void> {
    try {
      await withLedgerMigrationLock(this.sql, async (tx) => {
        await tx.unsafe(REVIEW_JOBS_SCHEMA_SQL);
        await tx.unsafe(ISSUE_SKIP_LATCHES_SCHEMA_SQL);
        await tx.unsafe(ROUTER_SITS_SCHEMA_SQL);
        await tx.unsafe(CLOSED_PULLS_SCHEMA_SQL);
        await tx.unsafe(MAINTAINER_WAITS_SCHEMA_SQL);
        await tx.unsafe(REVIEW_KICKS_SCHEMA_SQL);
        await tx.unsafe(PROVENANCE_SCHEMA_SQL);
        await tx.unsafe(PI_FIRST_PR_PUBLICATION_SCHEMA_SQL);
        // Widen the pr_publication_intents status CHECK for live databases
        // where CREATE TABLE IF NOT EXISTS is a no-op (see provenance.ts).
        await widenPublicationIntentsStatusCheck(tx);
        await tx.unsafe(RUN_USAGE_SCHEMA_SQL);
        await tx.unsafe(REVIEW_SUGGESTIONS_SCHEMA_SQL);
        await tx.unsafe(REVIEW_FINDINGS_SCHEMA_SQL);
        await tx.unsafe(JOB_RECLAIMS_SCHEMA_SQL);
        await tx.unsafe(ROLE_GATES_SCHEMA_SQL);
        await tx.unsafe(RUNNER_COOLDOWNS_SCHEMA_SQL);
        // Columns added after the table first shipped: existing deployments
        // keep their rows, new columns read NULL until the next cooldown.
        await tx.unsafe(`ALTER TABLE runner_cooldowns ADD COLUMN IF NOT EXISTS source TEXT`);
        await tx.unsafe(`ALTER TABLE runner_cooldowns ADD COLUMN IF NOT EXISTS fingerprint TEXT`);
        await tx.unsafe(ISSUE_HANDOFFS_SCHEMA_SQL);
        await tx.unsafe(REVIEW_HANDOVER_PENDING_SCHEMA_SQL);
        await migrateReviewEscalations(tx);
        await migrateStrictRefreshSlots(tx);
        await tx.unsafe(PI_FOLLOWUP_ABORT_RECOVERY_SCHEMA_SQL);
        await tx.unsafe(FOLLOW_UP_WAKE_CAUSES_SCHEMA_SQL);
        await tx.unsafe(AUTOMERGE_RECONCILE_SCHEMA_SQL);
        await tx.unsafe(PUSH_CONFIRM_SCHEMA_SQL);
        await tx.unsafe(LIMIT_WAIT_NOTICES_SCHEMA_SQL);
        await tx.unsafe(REVIEW_LIMIT_WAIT_NOTICES_SCHEMA_SQL);
        await tx.unsafe(mrs.MODEL_RUNS_SCHEMA_SQL);
        await tx.unsafe(issueWorkStore.ISSUE_WORK_RUNS_SCHEMA_SQL);
        await tx.unsafe(issueWorkStore.ISSUE_WORK_SCHEMA_SQL);
        await tx.unsafe(apiKeySpendStore.API_KEY_SPEND_SCHEMA_SQL);
        await tx.unsafe(quotaLedger.RUNNER_QUOTA_READINGS_SCHEMA_SQL);
        await tx.unsafe(quotaRecoveryLedger.QUOTA_RECOVERY_SCHEMA_SQL);
        await tx.unsafe(PI_POOL_HOLDS_SCHEMA_SQL);
        // Recovery-board repair suppressions share this ledger: create them
        // here so board reads and in-tx deletes never hit a missing table.
        await ensureRecoveryTables(tx);
      });
    } catch (err) {
      wrapSqlError(err);
    }
  }

  /** Job-mode check: fail clearly when the router has not migrated yet. Never migrates. */
  async assertSchema(): Promise<void> {
    try {
      await assertLedgerSchema(this.sql);
    } catch (err) {
      wrapSqlError(err);
    }
  }

  /** Test/job-mode teardown: release the underlying pool back to Postgres. */
  async close(): Promise<void> {
    await this.sql.close?.();
  }

  private async rememberSitTx(
    tx: SqlClient,
    owner: string,
    repo: string,
    number: number,
    reason: "terminal-result" | "repo-mutex" | "no-changes"
  ): Promise<void> {
    await tx.unsafe(
      `INSERT INTO router_sits (owner, repo, number, reason, decided_at, updated_at)
       VALUES ($1, $2, $3, $4, NOW(), NOW())
       ON CONFLICT (owner, repo, number)
       DO UPDATE SET reason = EXCLUDED.reason, decided_at = NOW(), updated_at = NOW()`,
      [owner, repo, number, reason]
    );
  }

  private async clearSitTx(tx: SqlClient, owner: string, repo: string, number: number): Promise<void> {
    await tx.unsafe(`DELETE FROM router_sits WHERE owner = $1 AND repo = $2 AND number = $3`, [owner, repo, number]);
  }

  async enqueue(job: ReviewJob, opts?: EnqueueReviewOpts): Promise<EnqueueResult> {
    const key = reviewJobKey(job);
    const prUpdatedAt = job.prUpdatedAt ?? null;
    // The one shared reopen helper clears the legacy closed marker and the
    // repair suppression together, even when deduped or parked. Reopen
    // evidence only: PR `opened` / `reopened` / `ready_for_review` (a
    // `synchronize` push also arrives for closed pulls, so a freshly queued
    // synchronize must not unhide its card; open-state synchronize clearing
    // happens on the webhook path, which checks the payload state). Every
    // clear failure propagates so ingress answers 503 and the forge retries
    // instead of acking behind a stale suppression.
    // Memory and Postgres agree: both stores funnel every ingress clear
    // through `handleRecoveryReopen`, which also records the reopen
    // timestamp that discards stale repair reads.
    const reopened = isRecoveryReopenAction(job.action);
    if (reopened) {
      await handleRecoveryReopenForJobs(this.sits, job.owner, job.repo, job.prNumber);
    }
    const waitUntilIso =
      opts?.waitUntilMs != null && opts?.waitMarker != null ? new Date(opts.waitUntilMs).toISOString() : null;
    const waitMarker = opts?.waitUntilMs != null && opts?.waitMarker != null ? opts.waitMarker : null;
    const wantsWait = waitUntilIso != null && waitMarker != null;
    const result: EnqueueResult = await this.sql.begin(async (tx) => {
      const done = asRows<{ state: unknown; result_reason: unknown }>(
        await tx.unsafe(
          `SELECT state, result_reason FROM review_jobs WHERE job_key = $1 AND state IN ('succeeded', 'skipped')`,
          [key]
        )
      );
      // Same-head body-only re-review bypasses the terminal row: the follow-up
      // changed only the Jumi-owned body region on a failed head, so the same
      // head is queued again without a code push. Human `edited` events never
      // use this action and stay unhandled.
      if (
        job.action !== BODY_ONLY_REVIEW_ACTION &&
        done.some((row) => isTerminalOutcome(str(row.state) as ReviewJobState, strOrNull(row.result_reason)))
      ) {
        await this.rememberSitTx(tx, job.owner, job.repo, job.prNumber, "terminal-result");
        return { key, queued: false };
      }

      const inflight = asRows<{ job_key: unknown; pr_updated_at: unknown }>(
        await tx.unsafe(
          `SELECT job_key, pr_updated_at FROM review_jobs
           WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND kind = $4 AND state IN ('queued', 'leased')
           ORDER BY id
           FOR UPDATE`,
          [job.owner, job.repo, job.prNumber, REVIEW_KIND]
        )
      );
      if (inflight.some((row) => str(row.job_key) === key)) {
        if (wantsWait) {
          // Still waiting: refresh the wait instead of promoting. A GitHub
          // rate-limit wait keeps its own marker and due time. A pending-CI
          // wait keeps its persisted probe schedule and the original fallback
          // across duplicate/replayed pending webhooks.
          await tx.unsafe(
            `UPDATE review_jobs
             SET rewake_requested = CASE WHEN state = 'leased' THEN TRUE ELSE rewake_requested END,
                 leased_until = CASE WHEN state = 'queued' AND (error IS NULL OR (error NOT LIKE '${GITHUB_RATE_LIMIT_WAIT_PREFIX}%' AND error NOT LIKE '${VISIBILITY_WAIT_PREFIX}%')) AND ${CREDIT_WAIT_ERROR_GUARD} AND COALESCE(error, '') NOT LIKE '${modelRunLimit.LIMIT_WAIT_PREFIX}%' AND NOT (COALESCE(error, '') LIKE 'ci-wait-pending:%' AND $3::text LIKE 'ci-wait-pending:%') THEN $2::timestamptz ELSE leased_until END,
                 error = CASE WHEN state = 'queued' AND (error IS NULL OR (error NOT LIKE '${GITHUB_RATE_LIMIT_WAIT_PREFIX}%' AND error NOT LIKE '${VISIBILITY_WAIT_PREFIX}%')) AND ${CREDIT_WAIT_ERROR_GUARD} AND COALESCE(error, '') NOT LIKE '${modelRunLimit.LIMIT_WAIT_PREFIX}%' AND NOT (COALESCE(error, '') LIKE 'ci-wait-pending:%' AND $3::text LIKE 'ci-wait-pending:%') THEN $3 ELSE error END,
                 updated_at = CASE WHEN state = 'leased' OR (error IS NULL OR ((error NOT LIKE '${GITHUB_RATE_LIMIT_WAIT_PREFIX}%' AND error NOT LIKE '${VISIBILITY_WAIT_PREFIX}%') AND ${CREDIT_WAIT_ERROR_GUARD} AND NOT (COALESCE(error, '') LIKE 'ci-wait-pending:%' AND $3::text LIKE 'ci-wait-pending:%'))) AND COALESCE(error, '') NOT LIKE '${modelRunLimit.LIMIT_WAIT_PREFIX}%' THEN NOW() ELSE updated_at END
             WHERE job_key = $1 AND state IN ('queued', 'leased')`,
            [key, waitUntilIso, waitMarker]
          );
        } else {
          // CI-completion wake for the same head: promote waiting rows and
          // clear legacy lookup backoffs. Waiting markers clear fully; legacy
          // backoffs keep their marker for the budget accounting.
          await tx.unsafe(
            `UPDATE review_jobs
             SET rewake_requested = CASE WHEN state = 'leased' THEN TRUE ELSE rewake_requested END,
                 leased_until = CASE
                   WHEN state = 'queued' AND leased_until > NOW()
                     AND (error LIKE 'ci-lookup-retry:%' OR error LIKE 'ci-wait-pending:%' OR error LIKE 'ci-wait-absent:%' OR error LIKE 'strict-refresh-wait:%' OR error LIKE 'conflict-wait:%' OR error LIKE 'conflict-lookup-retry:%')
                   THEN NULL
                   ELSE leased_until
                 END,
                 error = CASE
                   WHEN state = 'queued' AND leased_until > NOW()
                     AND (error LIKE 'ci-wait-pending:%' OR error LIKE 'ci-wait-absent:%' OR error LIKE 'strict-refresh-wait:%' OR error LIKE 'conflict-wait:%' OR error LIKE 'conflict-lookup-retry:%')
                   THEN NULL
                   ELSE error
                 END,
                 updated_at = NOW()
             WHERE job_key = $1
               AND (state = 'leased' OR (state = 'queued' AND leased_until > NOW()
                 AND (error LIKE 'ci-lookup-retry:%' OR error LIKE 'ci-wait-pending:%' OR error LIKE 'ci-wait-absent:%' OR error LIKE 'strict-refresh-wait:%' OR error LIKE 'conflict-wait:%' OR error LIKE 'conflict-lookup-retry:%')))`,
            [key]
          );
        }
        await this.rememberSitTx(tx, job.owner, job.repo, job.prNumber, "repo-mutex");
        return { key, queued: false };
      }
      // Per-effect retry guard: same delivery + same job key in any state
      // means this effect already settled. After the in-flight path so wait
      // refreshes still run. A different delivery stays eligible.
      if (job.delivery) {
        const settled = asRows<{ one: unknown }>(
          await tx.unsafe(`SELECT 1 AS one FROM review_jobs WHERE delivery = $1 AND job_key = $2 LIMIT 1`, [
            job.delivery,
            key,
          ])
        );
        if (settled.length > 0) return { key, queued: false };
      }
      const incomingTs = jobPrUpdatedAtMs(job);
      if (
        incomingTs != null &&
        inflight.some((row) => {
          const existing = epoch(row.pr_updated_at);
          return existing != null && existing > incomingTs;
        })
      ) {
        return { key, queued: false };
      }

      const inserted = asRows<{ id: unknown }>(
        await tx.unsafe(
          `INSERT INTO review_jobs (
             job_key, owner, repo, pr_number, head_sha, delivery, state, attempt, pr_updated_at, leased_until, error
           ) VALUES ($1, $2, $3, $4, $5, $6, 'queued', 0, $7::timestamptz, $8::timestamptz, $9)
           ON CONFLICT (job_key) WHERE state IN ('queued', 'leased')
           DO NOTHING
           RETURNING id`,
          [key, job.owner, job.repo, job.prNumber, job.headSha, job.delivery, prUpdatedAt, waitUntilIso, waitMarker]
        )
      );
      if (inserted.length === 0) {
        await this.rememberSitTx(tx, job.owner, job.repo, job.prNumber, "repo-mutex");
        return { key, queued: false };
      }

      await tx.unsafe(
        `UPDATE review_jobs
         SET state = 'cancelled', updated_at = NOW()
         WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND kind = $6 AND state = 'queued' AND job_key <> $4
           AND ($5::timestamptz IS NULL OR pr_updated_at IS NULL OR pr_updated_at <= $5::timestamptz)`,
        [job.owner, job.repo, job.prNumber, key, prUpdatedAt, REVIEW_KIND]
      );
      await releaseCancelledReviewEscalationClaimsTx(tx, job.owner, job.repo, job.prNumber, key);
      await this.clearSitTx(tx, job.owner, job.repo, job.prNumber);
      return { key, queued: true };
    });
    return result;
  }

  async enqueueIssue(job: IssueJob): Promise<EnqueueResult> {
    assertValidIssueJobForEnqueue(job);
    const key = workerJobKey(job);
    const kind = workerJobKind(job);
    let followUpSupersededCount = 0;
    // The one shared reopen helper clears the legacy closed marker and the
    // repair suppression together, even when deduped or parked behind
    // inflight work. Reopen evidence only: issues lift on `reopened` only;
    // a linked PR lifts on PR `opened` / `reopened` / `ready_for_review`
    // (never on `synchronize` here: the job carries no PR state, and the
    // webhook path already clears open-state synchronizes). Every clear
    // failure propagates so ingress answers 503 and the forge retries
    // instead of acking behind a stale suppression.
    if (job.prNumber && isRecoveryReopenAction(job.action)) {
      await handleRecoveryReopenForJobs(this.sits, job.owner, job.repo, job.prNumber);
    }
    if (job.action === "reopened" && Number.isFinite(job.issueNumber)) {
      await handleRecoveryReopenForJobs(this.sits, job.owner, job.repo, job.issueNumber as number);
    }
    const result = await this.sql.begin(async (tx) => {
      if (isFollowUpKind(kind)) {
        if (job.prNumber) {
          const oldKeys = asRows<{ job_key: unknown }>(
            await tx.unsafe(
              `SELECT job_key FROM review_jobs
               WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND kind = $4 AND state = 'queued' AND job_key <> $5`,
              [job.owner, job.repo, job.prNumber, kind, key]
            )
          );
          const lockKeys = [...new Set([key, ...oldKeys.map((r) => str(r.job_key))])].sort();
          await pgLockWakeKeys(tx, lockKeys);
        } else {
          await pgLockWakeKeys(tx, [key]);
        }
        const latchRows = asRows<{ generation: unknown }>(
          await tx.unsafe(
            `SELECT generation FROM issue_skip_latches WHERE owner = $1 AND repo = $2 AND issue_number = $3`,
            [job.owner, job.repo, job.issueNumber]
          )
        );
        const latchGen = latchRows[0] ? num(latchRows[0].generation) : 0;
        const payload = issueJobPayloadAt(job, latchGen);
        const causeId = resolveFollowUpWakeCauseId({ delivery: job.delivery, payload });
        // (a) Ledger replay in any state: no write, no extra wake.
        const ledgerHit = asRows<{ one: unknown }>(
          await tx.unsafe(`SELECT 1 AS one FROM follow_up_wake_causes WHERE job_key = $1 AND cause_id = $2 LIMIT 1`, [
            key,
            causeId,
          ])
        );
        if (ledgerHit.length > 0) return { key, queued: false };
        const inflight = asRows<{ job_key: unknown; delivery: unknown }>(
          await tx.unsafe(
            `SELECT job_key, delivery FROM review_jobs
             WHERE job_key = $1 AND state IN ('queued', 'leased')
             ORDER BY id
             FOR UPDATE`,
            [key]
          )
        );
        if (inflight.length > 0) {
          // Legacy ordinary retry with the same genuine delivery: same
          // effect, not a distinct cause.
          if (job.delivery && inflight.some((row) => str(row.delivery) === job.delivery)) {
            await this.rememberSitTx(tx, job.owner, job.repo, job.issueNumber, "repo-mutex");
            return { key, queued: false };
          }
          // (c) Distinct cause behind the same key: record pending, keep
          // the old row's payload untouched. A persistence failure throws
          // so the transaction rolls back and ingress answers retryable.
          const outcome = await this.wakeCauses.record(
            {
              jobKey: key,
              owner: job.owner,
              repo: job.repo,
              issueNumber: job.issueNumber,
              prNumber: job.prNumber ?? 0,
              headSha: job.headSha ?? "",
              delivery: job.delivery,
              payload,
            },
            { tx }
          );
          if (outcome === "duplicate") return { key, queued: false };
          await this.rememberSitTx(tx, job.owner, job.repo, job.issueNumber, "repo-mutex");
          return { key, queued: false, deferred: true };
        }
        // (b) Legacy genuine-delivery guard for ordinary rows without a
        // ledger cause yet.
        if (job.delivery) {
          const settled = asRows<{ one: unknown }>(
            await tx.unsafe(`SELECT 1 AS one FROM review_jobs WHERE delivery = $1 AND job_key = $2 LIMIT 1`, [
              job.delivery,
              key,
            ])
          );
          if (settled.length > 0) return { key, queued: false };
        }
        const inserted = asRows<{ id: unknown }>(
          await tx.unsafe(
            `INSERT INTO review_jobs (
               job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state, attempt
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, 'queued', 0)
             ON CONFLICT (job_key) WHERE state IN ('queued', 'leased')
             DO NOTHING
             RETURNING id`,
            [
              key,
              kind,
              job.owner,
              job.repo,
              job.prNumber ?? 0,
              job.headSha ?? "",
              job.issueNumber,
              // Pass the object, not a pre-stringified string: Bun's driver
              // JSON-encodes a bound value for a ::jsonb target, so a string
              // would land as a jsonb string scalar and server-side
              // `payload->>'generation'` fences would see NULL.
              payload,
              job.delivery,
            ]
          )
        );
        if (inserted.length === 0) {
          // Lost the insert race after the lock: a successor row now owns
          // the key, so record pending instead of dropping the cause.
          const outcome = await this.wakeCauses.record(
            {
              jobKey: key,
              owner: job.owner,
              repo: job.repo,
              issueNumber: job.issueNumber,
              prNumber: job.prNumber ?? 0,
              headSha: job.headSha ?? "",
              delivery: job.delivery,
              payload,
            },
            { tx }
          );
          if (outcome === "duplicate") return { key, queued: false };
          await this.rememberSitTx(tx, job.owner, job.repo, job.issueNumber, "repo-mutex");
          return { key, queued: false, deferred: true };
        }
        // (d) Record the initial cause as promoted to the new row in the
        // same transaction: never a standalone pending cause.
        const newId = num(inserted[0]?.id);
        const recorded = await this.wakeCauses.record(
          {
            jobKey: key,
            owner: job.owner,
            repo: job.repo,
            issueNumber: job.issueNumber,
            prNumber: job.prNumber ?? 0,
            headSha: job.headSha ?? "",
            delivery: job.delivery,
            payload,
          },
          { tx }
        );
        if (recorded === "duplicate") {
          await tx.unsafe(`DELETE FROM review_jobs WHERE id = $1`, [newId]);
          return { key, queued: false };
        }
        const causeRows = asRows<{ id: unknown }>(
          await tx.unsafe(`SELECT id FROM follow_up_wake_causes WHERE job_key = $1 AND cause_id = $2`, [key, causeId])
        );
        const causeRowId = causeRows[0] ? num(causeRows[0].id) : 0;
        const promoted = causeRowId > 0 ? await this.wakeCauses.markPromoted(causeRowId, newId, tx) : false;
        if (!promoted) {
          await tx.unsafe(`DELETE FROM review_jobs WHERE id = $1`, [newId]);
          return { key, queued: false };
        }
        if (job.prNumber) {
          followUpSupersededCount = await cancelStrictRefreshSupersededFollowUpsPg({
            tx,
            wakeCauses: this.wakeCauses,
            kind,
            key,
            strictMergeOnly: isStrictRefreshMergeOnlyPayload(payload),
            job: {
              owner: job.owner,
              repo: job.repo,
              prNumber: job.prNumber,
              issueNumber: job.issueNumber,
              headSha: job.headSha,
              generation: payload.generation ?? 0,
            },
          });
        }
        await this.clearSitTx(tx, job.owner, job.repo, job.issueNumber);
        return { key, queued: true };
      }
      const inflight = asRows<{ job_key: unknown }>(
        await tx.unsafe(
          `SELECT job_key FROM review_jobs
           WHERE job_key = $1 AND state IN ('queued', 'leased')
           ORDER BY id
           FOR UPDATE`,
          [key]
        )
      );
      if (inflight.length > 0) {
        await this.rememberSitTx(tx, job.owner, job.repo, job.issueNumber, "repo-mutex");
        return { key, queued: false };
      }
      // Per-effect retry guard: same delivery + same job key in any state
      // means this effect already settled. After in-flight so queued rows
      // still dedupe first. A different delivery stays eligible.
      if (job.delivery) {
        const settled = asRows<{ one: unknown }>(
          await tx.unsafe(`SELECT 1 AS one FROM review_jobs WHERE delivery = $1 AND job_key = $2 LIMIT 1`, [
            job.delivery,
            key,
          ])
        );
        if (settled.length > 0) return { key, queued: false };
      }

      if (kind === "implement") {
        const done = asRows<{ state: unknown; result_reason: unknown; payload: unknown }>(
          await tx.unsafe(
            `SELECT state, result_reason, payload FROM review_jobs WHERE job_key = $1 AND state IN ('succeeded', 'skipped')`,
            [key]
          )
        );
        const terminal = done.find((row) =>
          isImplementTerminal(
            {
              kind,
              state: str(row.state) as ReviewJobState,
              resultReason: strOrNull(row.result_reason),
              payload: parsePayload(row.payload),
            },
            job
          )
        );
        if (terminal) {
          if (strOrNull(terminal.result_reason) === "no-changes") {
            await this.rememberSitTx(tx, job.owner, job.repo, job.issueNumber, "no-changes");
          } else {
            await this.rememberSitTx(tx, job.owner, job.repo, job.issueNumber, "terminal-result");
          }
          return { key, queued: false };
        }
      }

      const latchRows = asRows<{ generation: unknown }>(
        await tx.unsafe(
          `SELECT generation FROM issue_skip_latches WHERE owner = $1 AND repo = $2 AND issue_number = $3`,
          [job.owner, job.repo, job.issueNumber]
        )
      );
      const payload = issueJobPayloadAt(job, latchRows[0] ? num(latchRows[0].generation) : 0);

      const inserted = asRows<{ id: unknown }>(
        await tx.unsafe(
          `INSERT INTO review_jobs (
             job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state, attempt
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, 'queued', 0)
           ON CONFLICT (job_key) WHERE state IN ('queued', 'leased')
           DO NOTHING
           RETURNING id`,
          [key, kind, job.owner, job.repo, job.prNumber ?? 0, job.headSha ?? "", job.issueNumber, payload, job.delivery]
        )
      );
      if (inserted.length === 0) {
        await this.rememberSitTx(tx, job.owner, job.repo, job.issueNumber, "repo-mutex");
        return { key, queued: false };
      }

      if (kind !== "implement" && job.prNumber) {
        const superseded = asRows<{ job_key: unknown; payload: unknown }>(
          await tx.unsafe(
            `UPDATE review_jobs
             SET state = 'cancelled', updated_at = NOW()
             WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND kind = $4 AND state = 'queued' AND job_key <> $5
             RETURNING job_key, payload`,
            [job.owner, job.repo, job.prNumber, kind, key]
          )
        );
        if (isFollowUpKind(kind) && superseded.length > 0) {
          const sorted = [...superseded].sort((a, b) => {
            const ka = str(a.job_key);
            const kb = str(b.job_key);
            return ka < kb ? -1 : ka > kb ? 1 : 0;
          });
          for (const old of sorted) {
            await this.wakeCauses.parkPendingForKey(str(old.job_key), WAKE_PARK_OBSOLETE_HEAD, {
              generation: pgPayloadGeneration(old.payload) + 1,
              tx,
            });
          }
        }
      }
      await this.clearSitTx(tx, job.owner, job.repo, job.issueNumber);
      return { key, queued: true };
    });
    if (result.queued && job.prNumber && isFollowUpKind(kind) && followUpSupersededCount > 0) {
      await transferStrictSlotOnEnqueue(this.strictSlots, job, Date.now()).catch(() => undefined);
    }
    return result;
  }

  async drop(key: string): Promise<boolean> {
    return this.sql.begin(async (tx) => {
      const kindRows = asRows<{ kind: unknown }>(
        await tx.unsafe(`SELECT kind FROM review_jobs WHERE job_key = $1 AND state = 'queued' LIMIT 1`, [key])
      );
      const kindHint = kindRows[0] ? str(kindRows[0].kind) || REVIEW_KIND : REVIEW_KIND;
      if (isFollowUpKind(kindHint)) {
        await pgLockWakeKeys(tx, [key]);
      }
      await issueWorkStore.pgLockTerminalIssueWorkByKeyTx(tx, key);
      const rows = asRows<{
        id: unknown;
        job_key: unknown;
        kind: unknown;
        owner: unknown;
        repo: unknown;
        issue_number: unknown;
        payload: unknown;
      }>(
        await tx.unsafe(
          `UPDATE review_jobs SET state = 'cancelled', updated_at = NOW()
           WHERE job_key = $1 AND state = 'queued'
           RETURNING id, job_key, kind, owner, repo, issue_number, payload`,
          [key]
        )
      );
      if (rows.length === 0) return false;
      const row = rows[0];
      await issueWorkStore.pgReleaseTerminalIssueWorkRowTx(tx, row);
      await releaseActiveEscalationClaimsTx(tx, [num(row.id)]);
      if (!isFollowUpKind(str(row.kind))) return true;
      const owner = str(row.owner);
      const repo = str(row.repo);
      const issueNumber = row.issue_number == null || row.issue_number === "" ? null : num(row.issue_number);
      const latchGen = await pgLatchGenerationTx(tx, owner, repo, issueNumber);
      if (latchGen > 0) {
        await this.wakeCauses.parkPendingForKey(key, WAKE_PARK_GENERATION_RESET, { generation: latchGen, tx });
      }
      await this.wakeCauses.parkPendingForKey(key, WAKE_PARK_DROPPED, {
        generation: pgPayloadGeneration(row.payload) + 1,
        tx,
      });
      await pgPromoteOldestPendingTx(tx, this.wakeCauses, key);
      return true;
    });
  }

  async lease(
    leasedBy: string,
    leaseMs: number,
    now = new Date(),
    kinds?: readonly JobKind[]
  ): Promise<ReviewJobRecord | undefined> {
    const allowed = kindsOrReview(kinds);
    const until = new Date(now.getTime() + leaseMs).toISOString();
    const serializeWorkers = leasesWorkerKinds(allowed);
    const workerPriority = allowed.every((kind) => isWorkerKind(kind));
    const orderBy = workerPriority ? workerPriorityOrderBy("$3") : `ORDER BY created_at ASC, id ASC`;
    const runnable = `(leased_until IS NULL OR leased_until <= $3::timestamptz)`;
    const query = serializeWorkers
      ? `UPDATE review_jobs
         SET state = 'leased', leased_by = $1, leased_until = $2::timestamptz, leased_started_at = $3::timestamptz, updated_at = NOW()
         WHERE id = (
           SELECT id FROM review_jobs
           WHERE state = 'queued' AND kind = ANY($4::text[]) AND ${runnable}
             AND NOT EXISTS (
               SELECT 1 FROM review_jobs held
               WHERE held.state = 'leased'
                 AND held.kind = ANY($5::text[])
                 AND held.owner = review_jobs.owner
                 AND held.repo = review_jobs.repo
                 AND held.issue_number IS NOT DISTINCT FROM review_jobs.issue_number
             )
           ${orderBy}
           FOR UPDATE SKIP LOCKED
           LIMIT 1
         )
         RETURNING *`
      : `UPDATE review_jobs
         SET state = 'leased', leased_by = $1, leased_until = $2::timestamptz, leased_started_at = $3::timestamptz, updated_at = NOW()
         WHERE id = (
           SELECT id FROM review_jobs
           WHERE state = 'queued' AND kind = ANY($4::text[]) AND ${runnable}
           ORDER BY created_at ASC, id ASC
           FOR UPDATE SKIP LOCKED
           LIMIT 1
         )
         RETURNING *`;
    const nowIso = now.toISOString();
    const params = serializeWorkers
      ? [leasedBy, until, nowIso, pgTextArrayLiteral(allowed), pgTextArrayLiteral([...WORKER_JOB_KINDS])]
      : [leasedBy, until, nowIso, pgTextArrayLiteral(allowed)];
    for (let attempt = 0; ; attempt++) {
      try {
        const rows = asRows<ReviewJobRow>(await this.sql.unsafe(query, params));
        if (!rows[0]) return undefined;
        await mrs.pgRestoreLimitWaitOnLease(this.sql, rows[0] as unknown as Record<string, unknown>, now.getTime());
        return mapRow(rows[0]);
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        if (attempt >= 1) return undefined;
      }
    }
  }

  async leaseJobById(
    id: number,
    leasedBy: string,
    leaseMs: number,
    now = new Date()
  ): Promise<{ leased: true; row: ReviewJobRecord } | { leased: false; reason: string }> {
    const until = new Date(now.getTime() + leaseMs).toISOString();
    const nowIso = now.toISOString();
    for (let attempt = 0; ; attempt++) {
      try {
        const rows = asRows<ReviewJobRow>(
          await this.sql.unsafe(
            `UPDATE review_jobs
             SET state = 'leased', leased_by = $1, leased_until = $2::timestamptz, leased_started_at = $4::timestamptz, updated_at = NOW()
             WHERE id = $3
               AND state = 'queued'
               AND (leased_until IS NULL OR leased_until <= $4::timestamptz)
               AND NOT EXISTS (
                 SELECT 1 FROM review_jobs held
                 WHERE held.state = 'leased'
                   AND held.kind = ANY($5::text[])
                   AND held.owner = review_jobs.owner
                   AND held.repo = review_jobs.repo
                   AND held.issue_number IS NOT DISTINCT FROM review_jobs.issue_number
                   AND review_jobs.kind = ANY($5::text[])
               )
             RETURNING *`,
            [leasedBy, until, id, nowIso, pgTextArrayLiteral([...WORKER_JOB_KINDS])]
          )
        );
        if (rows[0]) {
          await mrs.pgRestoreLimitWaitOnLease(this.sql, rows[0] as unknown as Record<string, unknown>, now.getTime());
          return { leased: true as const, row: mapRow(rows[0]) };
        }
        break;
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        if (attempt >= 1) return { leased: false as const, reason: `row ${id} already leased` };
      }
    }
    const current = asRows<ReviewJobRow>(await this.sql.unsafe(`SELECT * FROM review_jobs WHERE id = $1`, [id]));
    const row = current[0];
    if (!row) return { leased: false as const, reason: `row ${id} not found` };
    const mapped = mapRow(row);
    if (mapped.state !== "queued")
      return { leased: false as const, reason: `row ${id} is ${mapped.state}, not queued` };
    if (mapped.leasedUntil != null && mapped.leasedUntil > now.getTime()) {
      return {
        leased: false as const,
        reason: `row ${id} not-before ${new Date(mapped.leasedUntil).toISOString()}`,
      };
    }
    if (isWorkerKind(mapped.kind)) {
      const held = asRows<{ id: unknown }>(
        await this.sql.unsafe(
          `SELECT held.id FROM review_jobs held
           WHERE held.state = 'leased'
             AND held.kind = ANY($1::text[])
             AND held.owner = $2 AND held.repo = $3
             AND held.issue_number IS NOT DISTINCT FROM $4`,
          [pgTextArrayLiteral([...WORKER_JOB_KINDS]), mapped.owner, mapped.repo, mapped.issueNumber]
        )
      );
      if (held.length > 0) {
        return {
          leased: false as const,
          reason: `issue ${mapped.owner}/${mapped.repo}#${mapped.issueNumber} already leased`,
        };
      }
    }
    return { leased: false as const, reason: `row ${id} could not be leased` };
  }

  async heartbeat(id: number, leasedBy: string, leaseMs: number, now = new Date()): Promise<boolean> {
    const rows = asRows<{ id: unknown }>(
      await this.sql.unsafe(
        `UPDATE review_jobs
         SET leased_until = $3::timestamptz, updated_at = NOW()
         WHERE id = $1 AND leased_by = $2 AND state = 'leased'
         RETURNING id`,
        [id, leasedBy, new Date(now.getTime() + leaseMs).toISOString()]
      )
    );
    return rows.length > 0;
  }

  async expireLease(id: number, leasedBy: string, now = new Date(), failedRunner?: string | null): Promise<boolean> {
    const rows = asRows<{ id: unknown }>(
      await this.sql.unsafe(
        `UPDATE review_jobs
         SET leased_until = $3::timestamptz, leased_by = NULL, result_runner = $4, updated_at = NOW()
         WHERE id = $1 AND leased_by = $2 AND state = 'leased'
         RETURNING id`,
        [id, leasedBy, new Date(now.getTime() - 1).toISOString(), failedRunner ?? null]
      )
    );
    return rows.length > 0;
  }

  async recordReclaimPublishFailure(
    id: number,
    leasedBy: string,
    publishError: string,
    now = new Date()
  ): Promise<number> {
    const rows = asRows<{ reclaim_publish_failures: unknown }>(
      await this.sql.unsafe(
        `UPDATE review_jobs
         SET reclaim_publish_failures = COALESCE(reclaim_publish_failures, 0) + 1,
             error = $3, result_reason = $3, updated_at = NOW()
         WHERE id = $1 AND leased_by = $2 AND state = 'leased'
         RETURNING reclaim_publish_failures`,
        [id, leasedBy, publishError]
      )
    );
    if (rows.length === 0) throw new Error(`cannot record publish failure for job ${id}`);
    const raw = rows[0]?.reclaim_publish_failures;
    const n = typeof raw === "bigint" ? Number(raw) : typeof raw === "number" ? raw : Number(raw);
    void now;
    return Number.isFinite(n) ? Math.floor(n) : 1;
  }

  async forceExpireLease(id: number, expected: ForceExpireLeaseExpected, now = new Date()): Promise<boolean> {
    const rows = asRows<{ id: unknown }>(
      await this.sql.unsafe(
        `UPDATE review_jobs
         SET leased_until = $2::timestamptz, leased_by = NULL, updated_at = NOW()
         WHERE id = $1 AND state = 'leased' AND attempt = $3
           AND leased_by IS NOT DISTINCT FROM $4
           AND ${payloadGenerationNumberExpr()} = $5
         RETURNING id`,
        [id, new Date(now.getTime() - 1).toISOString(), expected.attempt, expected.leasedBy, expected.generation]
      )
    );
    return rows.length > 0;
  }

  async peekRunnable(
    kinds: readonly JobKind[],
    limit: number,
    now = new Date(),
    exclude: readonly PeekRunnableExclude[] = []
  ): Promise<ReviewJobRecord[]> {
    const allowed = kindsOrReview(kinds);
    const cap = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 0;
    if (cap <= 0) return [];
    const nowIso = now.toISOString();
    const serializeWorkers = leasesWorkerKinds(allowed);
    const workerPriority = allowed.every((kind) => isWorkerKind(kind));
    const orderBy = workerPriority ? workerPriorityOrderBy("$2") : `ORDER BY created_at ASC, id ASC`;
    const valid = (exclude ?? []).filter(
      (entry) =>
        Number.isInteger(entry.id) &&
        entry.id > 0 &&
        Number.isInteger(entry.attempt) &&
        entry.attempt >= 0 &&
        Number.isInteger(entry.generation) &&
        entry.generation >= 0
    );
    const generationExpr = payloadGenerationNumberExpr("review_jobs.payload", "bigint");
    const buildExclusion = (start: number): { clause: string; params: number[] } => {
      if (valid.length === 0) return { clause: "", params: [] };
      const parts: string[] = [];
      const params: number[] = [];
      valid.forEach((entry, index) => {
        const a = start + index * 3;
        parts.push(`(review_jobs.id = $${a} AND review_jobs.attempt = $${a + 1} AND ${generationExpr} = $${a + 2})`);
        params.push(entry.id, entry.attempt, entry.generation);
      });
      return { clause: `AND NOT (${parts.join(" OR ")})`, params };
    };
    if (serializeWorkers) {
      const { clause, params } = buildExclusion(5);
      const rows = asRows<ReviewJobRow>(
        await this.sql.unsafe(
          `SELECT * FROM review_jobs
          WHERE state = 'queued' AND kind = ANY($1::text[])
            AND (leased_until IS NULL OR leased_until <= $2::timestamptz)
            AND NOT EXISTS (
              SELECT 1 FROM review_jobs held
              WHERE held.state = 'leased'
                AND held.kind = ANY($3::text[])
                AND held.owner = review_jobs.owner
                AND held.repo = review_jobs.repo
                AND held.issue_number IS NOT DISTINCT FROM review_jobs.issue_number
            )
            ${clause}
          ${orderBy}
          LIMIT $4`,
          [pgTextArrayLiteral(allowed), nowIso, pgTextArrayLiteral([...WORKER_JOB_KINDS]), cap, ...params]
        )
      );
      return rows.map(mapRow);
    }
    const { clause, params } = buildExclusion(4);
    const rows = asRows<ReviewJobRow>(
      await this.sql.unsafe(
        `SELECT * FROM review_jobs
          WHERE state = 'queued' AND kind = ANY($1::text[])
            AND (leased_until IS NULL OR leased_until <= $2::timestamptz)
            ${clause}
          ORDER BY created_at ASC, id ASC
          LIMIT $3`,
        [pgTextArrayLiteral(allowed), nowIso, cap, ...params]
      )
    );
    return rows.map(mapRow);
  }

  async requeueInfra(
    id: number,
    leasedBy: string,
    backoffMs: number,
    marker: string,
    now = new Date(),
    failedRunner?: string | null,
    stamp?: { harnessMode?: unknown; piAttempt?: PiAttemptStamp },
    fence?: { generation?: number }
  ): Promise<boolean> {
    const modeRaw = (stamp as { harnessMode?: unknown } | undefined)?.harnessMode;
    const modeValue = modeRaw === "pi" ? "pi" : null;
    const pi = piAttemptStampToRecord(stamp?.piAttempt);
    const rows = asRows<{ id: unknown }>(
      await this.sql.unsafe(
        `UPDATE review_jobs
         SET state = 'queued',
             leased_by = NULL,
             leased_until = $3::timestamptz,
             leased_started_at = NULL,
             error = $4,
             result_runner = $5,
             harness_mode = COALESCE($6, harness_mode),
             pi_profile = COALESCE($7, pi_profile),
             pi_role = COALESCE($8, pi_role),
             pi_model = COALESCE($9, pi_model),
             pi_funding_pool = COALESCE($10, pi_funding_pool),
             pi_payer = COALESCE($11, pi_payer),
             pi_outcome = COALESCE($12, pi_outcome),
             pi_tokens_input = COALESCE($13, pi_tokens_input),
             pi_tokens_cache_read = COALESCE($14, pi_tokens_cache_read),
             pi_tokens_output = COALESCE($15, pi_tokens_output),
             pi_tokens_cache_write = COALESCE($16, pi_tokens_cache_write),
             pi_tokens_reasoning = COALESCE($17, pi_tokens_reasoning),
             updated_at = NOW()
         WHERE id = $1 AND leased_by = $2 AND state = 'leased'
            AND cancel_requested = FALSE
            AND result_markdown IS NULL AND result_reason IS NULL
            AND ${BACKOFF_ERROR_PREDICATE}
            AND ($18::text IS NULL OR COALESCE(${payloadGenerationTextExpr()}, '0') = $18::text)
           RETURNING id`,
        [
          id,
          leasedBy,
          new Date(now.getTime() + backoffMs).toISOString(),
          marker,
          failedRunner ?? null,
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
          fence?.generation ?? null,
        ]
      )
    );
    return rows.length > 0;
  }

  async releaseLease(id: number, leasedBy: string): Promise<boolean> {
    const rows = asRows<{ id: unknown }>(
      await this.sql.unsafe(
        `UPDATE review_jobs
         SET state = 'queued', leased_by = NULL, leased_until = NULL, leased_started_at = NULL, updated_at = NOW()
         WHERE id = $1 AND leased_by = $2 AND state = 'leased'
            AND result_markdown IS NULL AND result_reason IS NULL
            AND ${BACKOFF_ERROR_PREDICATE}
           RETURNING id`,
        [id, leasedBy]
      )
    );
    return rows.length > 0;
  }

  async shutdownRelease(id: number, leasedBy: string, now = new Date()): Promise<boolean> {
    return this.sql.begin(async (tx) => {
      const current = asRows<{ kind: unknown; leased_started_at: unknown }>(
        await tx.unsafe(
          `SELECT kind, leased_started_at FROM review_jobs
           WHERE id = $1 AND leased_by = $2 AND state = 'leased'
             AND cancel_requested = FALSE
             AND result_markdown IS NULL AND result_reason IS NULL
             AND ${BACKOFF_ERROR_PREDICATE}
           FOR UPDATE`,
          [id, leasedBy]
        )
      );
      if (current.length === 0) return false;
      const kind = (str(current[0].kind) || REVIEW_KIND) as JobKind;
      const leasedSeconds = leasedSecondsSince(epoch(current[0].leased_started_at), now.getTime());
      const released = asRows<{ id: unknown }>(
        await tx.unsafe(
          `UPDATE review_jobs
           SET state = 'queued', leased_by = NULL, leased_until = NULL, leased_started_at = NULL, updated_at = NOW()
           WHERE id = $1 AND leased_by = $2 AND state = 'leased'
             AND cancel_requested = FALSE
             AND result_markdown IS NULL AND result_reason IS NULL
             AND ${BACKOFF_ERROR_PREDICATE}
           RETURNING id`,
          [id, leasedBy]
        )
      );
      if (released.length === 0) return false;
      await tx.unsafe(
        `INSERT INTO jumi_job_reclaims (kind, reason, leased_seconds) VALUES ($1, 'shutdown_released', $2)`,
        [kind, leasedSeconds]
      );
      return true;
    });
  }

  async restoreFinalRetryMarker(id: number, leasedBy: string, fromMarker: string, toMarker: string): Promise<boolean> {
    const rows = asRows<{ id: unknown }>(
      await this.sql.unsafe(
        `UPDATE review_jobs
         SET error = $4, updated_at = NOW()
         WHERE id = $1 AND leased_by = $2 AND state = 'leased'
           AND cancel_requested = FALSE
           AND result_markdown IS NULL AND result_reason IS NULL
           AND error = $3
         RETURNING id`,
        [id, leasedBy, fromMarker, toMarker]
      )
    );
    return rows.length > 0;
  }

  async clearFreshPrLookupMarker(id: number, leasedBy: string, fromMarker: string): Promise<boolean> {
    const rows = asRows<{ id: unknown }>(
      await this.sql.unsafe(
        `UPDATE review_jobs
         SET error = NULL, updated_at = NOW()
         WHERE id = $1 AND leased_by = $2 AND state = 'leased'
           AND cancel_requested = FALSE
           AND result_markdown IS NULL AND result_reason IS NULL
           AND error = $3
         RETURNING id`,
        [id, leasedBy, fromMarker]
      )
    );
    return rows.length > 0;
  }

  async saveResult(id: number, leasedBy: string, result: PersistReviewResult): Promise<void> {
    const modeRaw = (result as { harnessMode?: unknown }).harnessMode;
    // Additive stamp: `pi` persists, legacy (or absent) clears to NULL so old
    // rows and new legacy rows read identically as legacy.
    const modeValue = modeRaw === "pi" ? "pi" : null;
    const pi = piAttemptStampToRecord((result as { piAttempt?: PiAttemptStamp }).piAttempt);
    let rows: { id: unknown }[];
    if (result.kind === "markdown") {
      // A record serialization problem degrades to NULL: it must never turn
      // a successful publish into a failure beyond what the markdown write
      // already does.
      let recordJson: string | null = null;
      if (result.record !== undefined) {
        try {
          recordJson = JSON.stringify(result.record);
        } catch {
          recordJson = null;
        }
      }
      let recoveryOutcomeJson: string | null = null;
      if (result.recoveryOutcome !== undefined) {
        try {
          recoveryOutcomeJson = JSON.stringify(result.recoveryOutcome);
        } catch {
          recoveryOutcomeJson = null;
        }
      }
      rows = asRows<{ id: unknown }>(
        await this.sql.unsafe(
          `UPDATE review_jobs
           SET result_markdown = $3, result_runner = $4, harness_mode = $5, result_json = $6::jsonb, recovery_outcome = $18::jsonb, result_reason = NULL, error = NULL,
               pi_profile = $7, pi_role = $8, pi_model = $9, pi_funding_pool = $10, pi_payer = $11, pi_outcome = $12,
               pi_tokens_input = $13, pi_tokens_cache_read = $14, pi_tokens_output = $15, pi_tokens_cache_write = $16, pi_tokens_reasoning = $17,
               updated_at = NOW()
           WHERE id = $1 AND leased_by = $2 AND state = 'leased'
           RETURNING id`,
          [
            id,
            leasedBy,
            result.markdown,
            result.runner ?? null,
            modeValue,
            recordJson,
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
            recoveryOutcomeJson,
          ]
        )
      );
    } else if (result.kind === "skip") {
      rows = asRows<{ id: unknown }>(
        await this.sql.unsafe(
          `UPDATE review_jobs
           SET result_reason = $3, result_markdown = NULL, result_json = NULL, recovery_outcome = NULL, harness_mode = $4,
               error = CASE WHEN ${BACKOFF_ERROR_PREDICATE} THEN NULL ELSE error END,
               pi_profile = $5, pi_role = $6, pi_model = $7, pi_funding_pool = $8, pi_payer = $9, pi_outcome = $10,
               pi_tokens_input = $11, pi_tokens_cache_read = $12, pi_tokens_output = $13, pi_tokens_cache_write = $14, pi_tokens_reasoning = $15,
               updated_at = NOW()
           WHERE id = $1 AND leased_by = $2 AND state = 'leased'
           RETURNING id`,
          [
            id,
            leasedBy,
            result.reason,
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
    } else {
      rows = asRows<{ id: unknown }>(
        await this.sql.unsafe(
          `UPDATE review_jobs
           SET error = $3, result_reason = $3, result_markdown = NULL, result_json = NULL, recovery_outcome = NULL, harness_mode = $4,
               pi_profile = $5, pi_role = $6, pi_model = $7, pi_funding_pool = $8, pi_payer = $9, pi_outcome = $10,
               pi_tokens_input = $11, pi_tokens_cache_read = $12, pi_tokens_output = $13, pi_tokens_cache_write = $14, pi_tokens_reasoning = $15,
               updated_at = NOW()
           WHERE id = $1 AND leased_by = $2 AND state = 'leased'
           RETURNING id`,
          [
            id,
            leasedBy,
            result.error,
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
    }
    if (rows.length === 0) throw new Error(`cannot save result for job ${id}`);
  }

  async saveRecoveryOutcome(id: number, leasedBy: string, outcome: PublishedReviewOutcome): Promise<void> {
    await savePgRecoveryOutcome(this.sql, id, leasedBy, outcome);
  }

  async markPublished(
    id: number,
    leasedBy: string,
    outcome: { state: "succeeded" | "skipped" | "failed"; reason?: string; parkWakesReason?: string },
    now?: Date
  ): Promise<{ cancelled: boolean; promoted: number; parked: number }> {
    const result = await this.sql.begin(async (tx) => {
      const keyRows = asRows<{ job_key: unknown; kind: unknown }>(
        await tx.unsafe(`SELECT job_key, kind FROM review_jobs WHERE id = $1`, [id])
      );
      const jobKey = keyRows[0] ? str(keyRows[0].job_key) : "";
      const kindHint = keyRows[0] ? str(keyRows[0].kind) || REVIEW_KIND : REVIEW_KIND;
      if (jobKey && isFollowUpKind(kindHint)) {
        await pgLockWakeKeys(tx, [jobKey]);
      }
      await issueWorkStore.pgLockTerminalIssueWorkByIdTx(tx, id);
      const settled = await pgMarkPublishedUpdate(tx, id, leasedBy, outcome);
      if (!settled) return null;
      await issueWorkStore.pgReleaseTerminalIssueWorkRowTx(tx, { ...settled, id }, now);
      if (!isFollowUpKind(settled.kind) || settled.state === "queued") {
        return { cancelled: settled.state === "cancelled", promoted: 0, parked: 0 };
      }
      if (settled.state === "cancelled") {
        const tail = await settlePgCancelledFollowUp(
          tx,
          this.wakeCauses,
          settled,
          isClosedPrObsoleteReason(outcome.reason)
        );
        return { cancelled: true, ...tail };
      }
      const parkAll = outcome.parkWakesReason?.trim();
      if (parkAll) {
        const parked = await this.wakeCauses.parkPendingForKey(settled.jobKey, parkAll, { tx });
        return { cancelled: false, promoted: 0, parked };
      }
      if (isClosedPrObsoleteReason(outcome.reason)) {
        const tail = await parkPgObsoleteFollowUp(tx, this.wakeCauses, {
          jobKey: settled.jobKey,
          owner: settled.owner,
          repo: settled.repo,
          issueNumber: settled.issueNumber,
          payload: settled.payload,
        });
        return { cancelled: false, ...tail };
      }
      let parked = 0;
      const latchGen = await pgLatchGenerationTx(tx, settled.owner, settled.repo, settled.issueNumber);
      if (latchGen > 0) {
        parked += await this.wakeCauses.parkPendingForKey(settled.jobKey, WAKE_PARK_GENERATION_RESET, {
          generation: latchGen,
          tx,
        });
      }
      const promoted = await pgPromoteOldestPendingTx(tx, this.wakeCauses, settled.jobKey);
      return { cancelled: false, promoted, parked };
    });
    if (!result) throw new MarkPublishedRefusedError(id);
    return result;
  }

  async markPublishedWithHandover(
    id: number,
    leasedBy: string,
    outcome: { state: "succeeded" | "skipped" | "failed"; reason?: string; parkWakesReason?: string },
    publishedStatus: "posted" | "updated" | "skipped",
    now?: Date
  ): Promise<{ cancelled: boolean; promoted: number; parked: number }> {
    const result = await this.sql.begin(async (tx) => {
      const keyRows = asRows<{ job_key: unknown; kind: unknown }>(
        await tx.unsafe(`SELECT job_key, kind FROM review_jobs WHERE id = $1`, [id])
      );
      const jobKey = keyRows[0] ? str(keyRows[0].job_key) : "";
      const kindHint = keyRows[0] ? str(keyRows[0].kind) || REVIEW_KIND : REVIEW_KIND;
      if (jobKey && isFollowUpKind(kindHint)) {
        await pgLockWakeKeys(tx, [jobKey]);
      }
      await issueWorkStore.pgLockTerminalIssueWorkByIdTx(tx, id);
      const settled = await pgMarkPublishedUpdate(tx, id, leasedBy, outcome);
      if (!settled) return null;
      await issueWorkStore.pgReleaseTerminalIssueWorkRowTx(tx, { ...settled, id }, now);
      if (settled.state === "cancelled") {
        await tx.unsafe(`DELETE FROM review_handover_pending WHERE review_job_id = $1`, [id]);
        if (!isFollowUpKind(settled.kind)) return { cancelled: true, promoted: 0, parked: 0 };
        const tail = await settlePgCancelledFollowUp(
          tx,
          this.wakeCauses,
          settled,
          isClosedPrObsoleteReason(outcome.reason)
        );
        return { cancelled: true, ...tail };
      }
      if (settled.state === "queued") return { cancelled: false, promoted: 0, parked: 0 };
      if (publishRow.isHandoverPendingStatus(publishedStatus)) {
        await tx.unsafe(
          `INSERT INTO review_handover_pending (review_job_id, published_status)
           VALUES ($1, $2)
           ON CONFLICT (review_job_id) DO NOTHING`,
          [id, publishedStatus]
        );
      }
      if (!isFollowUpKind(settled.kind)) return { cancelled: false, promoted: 0, parked: 0 };
      const parkAll = outcome.parkWakesReason?.trim();
      if (parkAll) {
        const parked = await this.wakeCauses.parkPendingForKey(settled.jobKey, parkAll, { tx });
        return { cancelled: false, promoted: 0, parked };
      }
      if (isClosedPrObsoleteReason(outcome.reason)) {
        const tail = await parkPgObsoleteFollowUp(tx, this.wakeCauses, {
          jobKey: settled.jobKey,
          owner: settled.owner,
          repo: settled.repo,
          issueNumber: settled.issueNumber,
          payload: settled.payload,
        });
        return { cancelled: false, ...tail };
      }
      let parked = 0;
      const latchGen = await pgLatchGenerationTx(tx, settled.owner, settled.repo, settled.issueNumber);
      if (latchGen > 0) {
        parked += await this.wakeCauses.parkPendingForKey(settled.jobKey, WAKE_PARK_GENERATION_RESET, {
          generation: latchGen,
          tx,
        });
      }
      const promoted = await pgPromoteOldestPendingTx(tx, this.wakeCauses, settled.jobKey);
      return { cancelled: false, promoted, parked };
    });
    if (!result) throw new MarkPublishedRefusedError(id);
    return result;
  }

  async reclaimExpired(
    maxAttempts: number,
    now = new Date(),
    leaseMs = HEARTBEAT_MS,
    kinds?: readonly JobKind[]
  ): Promise<ReclaimResult> {
    return this.sql.begin(async (tx) => {
      const allowed = kindsOrReview(kinds);
      const ts = now.toISOString();
      const claimedUntil = new Date(now.getTime() + leaseMs).toISOString();
      // Lock-before-row: discover candidate follow-up keys without row locks,
      // take per-key advisory locks in deterministic order, then take row
      // locks. This preserves the same advisory-then-row ordering as settle.
      const candidates = asRows<{ job_key: unknown; kind: unknown; owner: unknown; repo: unknown }>(
        await tx.unsafe(
          `SELECT job_key, kind, owner, repo FROM review_jobs
           WHERE state = 'leased' AND leased_until < $1::timestamptz AND kind = ANY($2::text[])`,
          [ts, pgTextArrayLiteral(allowed)]
        )
      );
      await issueWorkStore.pgLockTerminalIssueWorkCandidatesTx(tx, candidates);
      const followKeys = [
        ...new Set(candidates.filter((r) => isFollowUpKind(str(r.kind))).map((r) => str(r.job_key))),
      ].sort();
      if (followKeys.length > 0) {
        await pgLockWakeKeys(tx, followKeys);
      }
      const expired = asRows<ReviewJobRow>(
        await tx.unsafe(
          `SELECT * FROM review_jobs
           WHERE state = 'leased' AND leased_until < $1::timestamptz AND kind = ANY($2::text[])
           ORDER BY id
           FOR UPDATE SKIP LOCKED`,
          [ts, pgTextArrayLiteral(allowed)]
        )
      );

      const requeued: ReviewJobRecord[] = [];
      const publish: ReviewJobRecord[] = [];

      const sortedExpired = [...expired].sort((a, b) => {
        const ka = str(a.job_key);
        const kb = str(b.job_key);
        return ka < kb ? -1 : ka > kb ? 1 : num(a.id) - num(b.id);
      });
      for (const raw of sortedExpired) {
        await mrs.pgRestoreLimitWaitOnLease(tx, raw as unknown as Record<string, unknown>, now.getTime());
        const row = mapRow(raw);
        // A recorded cancel wins over reclaim: settle to `cancelled`
        // instead of requeueing, claiming, or counting an attempt.
        if (row.cancelRequested) {
          await tx.unsafe(
            `UPDATE review_jobs SET state = 'cancelled', leased_by = NULL, leased_until = NULL, leased_started_at = NULL, cancel_requested = FALSE, updated_at = NOW() WHERE id = $1 AND state = 'leased' RETURNING *`,
            [row.id]
          );
          await issueWorkStore.pgReleaseTerminalIssueWorkRowTx(tx, { ...row, state: "cancelled" }, now);
          await releaseActiveEscalationClaimsTx(tx, [row.id]);
          if (isFollowUpKind(rowKind(row))) {
            await settlePgCancelledFollowUp(
              tx,
              this.wakeCauses,
              {
                jobKey: row.jobKey,
                kind: rowKind(row),
                owner: row.owner,
                repo: row.repo,
                issueNumber: row.issueNumber,
                prNumber: row.prNumber,
                payload: row.payload,
              },
              false
            );
          }
          continue;
        }
        if (hasPersistedResult(row)) {
          const updated = asRows<ReviewJobRow>(
            await tx.unsafe(
              `UPDATE review_jobs
               SET leased_by = $2,
                   leased_until = $3::timestamptz,
                   updated_at = NOW()
               WHERE id = $1 AND state = 'leased'
               RETURNING *`,
              [row.id, makeReclaimOwner(), claimedUntil]
            )
          );
          if (updated[0]) publish.push(mapRow(updated[0]));
          continue;
        }
        if (row.attempt + 1 >= maxAttempts) {
          const reason = maxAttemptsReasonFor(rowKind(row));
          const lostKind = rowKind(row);
          const leasedSeconds = leasedSecondsSince(row.leasedStartedAt, now.getTime());
          const updated = asRows<ReviewJobRow>(
            await tx.unsafe(
              `UPDATE review_jobs
               SET attempt = attempt + 1,
                   error = $2,
                   result_reason = $2,
                   leased_by = $3,
                   leased_until = $4::timestamptz,
                   updated_at = NOW()
               WHERE id = $1 AND state = 'leased' AND cancel_requested = FALSE
               RETURNING *`,
              [row.id, reason, makeReclaimOwner(), claimedUntil]
            )
          );
          if (updated[0]) {
            await tx.unsafe(
              `INSERT INTO jumi_job_reclaims (kind, reason, leased_seconds) VALUES ($1, 'lease_expired_exhausted', $2)`,
              [lostKind, leasedSeconds]
            );
            publish.push(mapRow(updated[0]));
          }
          continue;
        }
        const lostKind = rowKind(row);
        const leasedSeconds = leasedSecondsSince(row.leasedStartedAt, now.getTime());
        const updated = asRows<ReviewJobRow>(
          await tx.unsafe(
            `UPDATE review_jobs
             SET attempt = attempt + 1,
                 state = 'queued',
                 leased_by = NULL,
                 leased_until = NULL,
                 leased_started_at = NULL,
                 error = CASE WHEN (error LIKE 'infra-retry:%' AND error NOT LIKE '%${GITHUB_PR_READ_INFRA_MARKER_SUFFIX}') OR error LIKE '${PI_FRESH_PR_LOOKUP_PREFIX}%' THEN NULL ELSE error END,
                 updated_at = NOW()
             WHERE id = $1 AND state = 'leased' AND cancel_requested = FALSE
             RETURNING *`,
            [row.id]
          )
        );
        if (updated[0]) {
          await tx.unsafe(
            `INSERT INTO jumi_job_reclaims (kind, reason, leased_seconds) VALUES ($1, 'lease_expired_requeued', $2)`,
            [lostKind, leasedSeconds]
          );
          requeued.push(mapRow(updated[0]));
        }
      }

      return { requeued, publish };
    });
  }

  async countByState(): Promise<Record<ReviewJobState, number>> {
    const rows = asRows<{ state: unknown; n: unknown }>(
      await this.sql.unsafe(`SELECT state, COUNT(*)::bigint AS n FROM review_jobs GROUP BY state`)
    );
    const counts = emptyCounts();
    for (const row of rows) {
      const state = str(row.state) as ReviewJobState;
      if (state in counts) counts[state] = num(row.n);
    }
    return counts;
  }

  async countByKindState(): Promise<Record<JobKind, Record<ReviewJobState, number>>> {
    const rows = asRows<{ kind: unknown; state: unknown; n: unknown }>(
      await this.sql.unsafe(`SELECT kind, state, COUNT(*)::bigint AS n FROM review_jobs GROUP BY kind, state`)
    );
    const counts = emptyKindStateCounts();
    for (const row of rows) {
      const kind = (str(row.kind) || REVIEW_KIND) as JobKind;
      const state = str(row.state) as ReviewJobState;
      if (kind in counts && state in counts[kind]) counts[kind][state] = num(row.n);
    }
    return counts;
  }

  async oldestQueuedAgeSeconds(now = new Date()): Promise<Record<JobKind, number>> {
    // SQL twin of the memory exclusion. `$4`/`$5` mirror `isReclaimOwner`,
    // `$3` derives from `LIVE_WORKER_HOLDER_MAX_AGE_MS`, and
    // `NOT_BACKOFF_ERROR_PREDICATE` (`!isBackoffMarker`, NULL included)
    // keeps quota/infra holds paging (`review` never $2).
    const workerKinds = pgTextArrayLiteral([...WORKER_JOB_KINDS]);
    const liveCutoff = new Date(now.getTime() - LIVE_WORKER_HOLDER_MAX_AGE_MS).toISOString();
    const rows = asRows<{ kind: unknown; age: unknown }>(
      await this.sql.unsafe(
        `SELECT kind, EXTRACT(EPOCH FROM ($1::timestamptz - MIN(created_at))) AS age
         FROM review_jobs
         WHERE state = 'queued' AND NOT (
           kind = ANY($2::text[]) AND ${NOT_BACKOFF_ERROR_PREDICATE}
           AND EXISTS (SELECT 1 FROM review_jobs held
             WHERE held.state = 'leased' AND held.kind = ANY($2::text[])
               AND held.owner = review_jobs.owner AND held.repo = review_jobs.repo
               AND held.issue_number IS NOT DISTINCT FROM review_jobs.issue_number
               AND held.leased_by IS NOT NULL AND held.leased_by <> $4 AND held.leased_by NOT LIKE $5
               AND held.cancel_requested = FALSE AND held.updated_at >= $3::timestamptz))
         GROUP BY kind`,
        [now.toISOString(), workerKinds, liveCutoff, RECLAIM_LEASED_BY, `${RECLAIM_PREFIX}%`]
      )
    );
    const ages = emptyOldestQueuedAge();
    for (const row of rows) {
      const kind = (str(row.kind) || REVIEW_KIND) as JobKind;
      if (kind in ages && row.age != null && row.age !== "") ages[kind] = Math.max(0, num(row.age));
    }
    return ages;
  }

  async get(id: number): Promise<ReviewJobRecord | undefined> {
    const rows = asRows<ReviewJobRow>(await this.sql.unsafe(`SELECT * FROM review_jobs WHERE id = $1`, [id]));
    return rows[0] ? mapRow(rows[0]) : undefined;
  }

  async countCiPendingSkips(): Promise<number> {
    const rows = asRows<{ n: unknown }>(
      await this.sql.unsafe(
        `SELECT COUNT(*)::bigint AS n FROM review_jobs WHERE state = 'skipped' AND result_reason = $1`,
        [CI_PENDING_REASON]
      )
    );
    return rows[0] ? num(rows[0].n) : 0;
  }

  async countCiWaiting(now = new Date()): Promise<number> {
    const rows = asRows<{ n: unknown }>(
      await this.sql.unsafe(
        `SELECT COUNT(*)::bigint AS n FROM review_jobs
         WHERE state = 'queued' AND leased_until > $1::timestamptz
           AND ${ROUTER_WAIT_ERROR_SQL}`,
        [now.toISOString()]
      )
    );
    return rows[0] ? num(rows[0].n) : 0;
  }

  async listInflight(limit = 200): Promise<ReviewJobRecord[]> {
    const cap = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 200;
    const rows = asRows<ReviewJobRow>(
      await this.sql.unsafe(
        `SELECT * FROM review_jobs WHERE state IN ('queued', 'leased') ORDER BY created_at ASC, id ASC LIMIT $1`,
        [cap]
      )
    );
    return rows.map(mapRow);
  }

  async listTerminalReviews(limit?: number): Promise<ReviewJobRecord[]> {
    const cap =
      limit === undefined ? undefined : Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 200;
    const rows = asRows<ReviewJobRow>(
      await this.sql.unsafe(
        `SELECT * FROM (SELECT DISTINCT ON (lower(owner), lower(repo), pr_number) * FROM review_jobs WHERE kind = 'review' AND state IN ('failed', 'skipped', 'succeeded', 'cancelled') ORDER BY lower(owner), lower(repo), pr_number, id DESC) t ORDER BY id DESC${cap === undefined ? "" : " LIMIT $1"}`,
        cap === undefined ? [] : [cap]
      )
    );
    return rows.map(mapRow);
  }

  async listTerminalImplements(limit?: number): Promise<ReviewJobRecord[]> {
    return listTerminalImplementsPg(this.sql, limit, mapRow);
  }

  async listTerminalFollowUps(limit?: number): Promise<ReviewJobRecord[]> {
    return listTerminalFollowUpsPg(this.sql, limit, mapRow);
  }

  async listRowsForNumber(owner: string, repo: string, number: number, limit = 50): Promise<ReviewJobRecord[]> {
    const cap = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 50) : 50;
    const rows = asRows<ReviewJobRow>(
      await this.sql.unsafe(
        `SELECT * FROM review_jobs WHERE owner = $1 AND repo = $2 AND (pr_number = $3 OR issue_number = $3) ORDER BY id DESC LIMIT $4`,
        [owner, repo, number, cap]
      )
    );
    return rows.map(mapRow);
  }

  listQueuedCiWaitPending(limit = 200, options?: QueuedCiWaitScanOptions): Promise<QueuedCiWaitPendingRow[]> {
    return listQueuedCiWaitPendingPg(this.sql, limit, options);
  }

  listQueuedLimitWaitRows(owner: string, repo: string, number: number): Promise<QueuedLimitWaitRow[]> {
    return pgListQueuedLimitWaitRows(this.sql, owner, repo, number);
  }

  applyQueuedCiWaitChange(id: number, expectedMarker: string, change: QueuedCiWaitChange): Promise<boolean> {
    return applyQueuedCiWaitChangePg(this.sql, id, expectedMarker, change);
  }

  async cancelQueuedForIssue(owner: string, repo: string, issueNumber: number): Promise<number> {
    const result = await this.sql.begin(async (tx) => {
      // Lock-before-row: discover affected follow-up keys without row locks,
      // then take per-key advisory locks in deterministic order.
      const affectedKeys = asRows<{ job_key: unknown; kind: unknown }>(
        await tx.unsafe(
          `SELECT job_key, kind FROM review_jobs
           WHERE owner = $1 AND repo = $2 AND issue_number = $3 AND kind = ANY($4::text[]) AND state IN ('queued', 'leased')`,
          [owner, repo, issueNumber, pgTextArrayLiteral(WORKER_JOB_KINDS)]
        )
      );
      await issueWorkStore.pgLockIssueWorkBeforeCancelTx(tx, owner, repo, affectedKeys);
      const followKeys = [
        ...new Set(affectedKeys.filter((r) => isFollowUpKind(str(r.kind))).map((r) => str(r.job_key))),
      ].sort();
      if (followKeys.length > 0) {
        await pgLockWakeKeys(tx, followKeys);
      }
      // Single state-aware statement: queued rows settle, leased rows flag.
      const cancelled = asRows<{ id: unknown; state: unknown; job_key: unknown; kind: unknown; payload: unknown }>(
        await tx.unsafe(
          `UPDATE review_jobs
            SET state = CASE WHEN state = 'queued' THEN 'cancelled' ELSE state END, leased_by = CASE WHEN state = 'queued' THEN NULL ELSE leased_by END,
              leased_until = CASE WHEN state = 'queued' THEN NULL ELSE leased_until END, leased_started_at = CASE WHEN state = 'queued' THEN NULL ELSE leased_started_at END, cancel_requested = CASE WHEN state = 'leased' THEN TRUE WHEN state = 'queued' THEN FALSE ELSE cancel_requested END,
              error = CASE WHEN state = 'queued' AND ${BACKOFF_ERROR_PREDICATE} THEN NULL ELSE error END,
              updated_at = NOW()
            WHERE owner = $1 AND repo = $2 AND issue_number = $3 AND kind = ANY($4::text[]) AND state IN ('queued', 'leased')
            RETURNING id, state, job_key, kind, payload`,
          [owner, repo, issueNumber, pgTextArrayLiteral(WORKER_JOB_KINDS)]
        )
      );
      const latchGen = await pgLatchGenerationTx(tx, owner, repo, issueNumber);
      // Deterministic order preserves lock-before-row across multi-key cancels.
      const sorted = [...cancelled].sort((a, b) => {
        const ka = str(a.job_key);
        const kb = str(b.job_key);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
      await issueWorkStore.pgReleaseCancelledImplementPlacesTx(tx, { owner, repo, rows: sorted });
      for (const row of sorted) {
        if (!isFollowUpKind(str(row.kind))) continue;
        const key = str(row.job_key);
        const state = str(row.state);
        const settlingGen = pgPayloadGeneration(row.payload);
        if (latchGen > 0) {
          await this.wakeCauses.parkPendingForKey(key, WAKE_PARK_GENERATION_RESET, {
            generation: latchGen,
            tx,
          });
        }
        await this.wakeCauses.parkPendingForKey(key, WAKE_PARK_CANCELLED, {
          generation: settlingGen + 1,
          tx,
        });
        // Queued rows left no active successor: promote the oldest
        // still-valid pending. Leased rows stay active (flagged) until the
        // worker settles, so their newer pending waits for that settle.
        if (state === "cancelled") {
          await pgPromoteOldestPendingTx(tx, this.wakeCauses, key);
        }
      }
      return cancelled.filter((row) => str(row.state) === "cancelled").length;
    });
    await this.handoffs.deleteForIssue(owner, repo, issueNumber);
    await this.sits.clear(owner, repo, issueNumber);
    return result;
  }

  async cancelQueuedForPull(owner: string, repo: string, prNumber: number): Promise<number> {
    const cancelled = asRows<{ id: unknown; state: unknown }>(
      await this.sql.unsafe(
        `UPDATE review_jobs SET state = CASE WHEN state = 'queued' THEN 'cancelled' ELSE state END, leased_by = CASE WHEN state = 'queued' THEN NULL ELSE leased_by END, leased_until = CASE WHEN state = 'queued' THEN NULL ELSE leased_until END, leased_started_at = CASE WHEN state = 'queued' THEN NULL ELSE leased_started_at END, cancel_requested = CASE WHEN state = 'leased' THEN TRUE WHEN state = 'queued' THEN FALSE ELSE cancel_requested END, error = CASE WHEN state = 'queued' AND ${BACKOFF_ERROR_PREDICATE} THEN NULL ELSE error END, updated_at = NOW() WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND kind = 'review' AND state IN ('queued', 'leased') RETURNING id, state`,
        [owner, repo, prNumber]
      )
    );
    await releaseCancelledReviewEscalationClaimsTx(this.sql, owner, repo, prNumber);
    return cancelled.filter((row) => str(row.state) === "cancelled").length;
  }

  async cancelWorkerJobsForPull(owner: string, repo: string, prNumber: number): Promise<number> {
    return pgCancelWorkerJobsForPull(this.sql, this.wakeCauses, owner, repo, prNumber);
  }

  async isCancelRequested(id: number): Promise<boolean> {
    const rows = asRows<{ cancel_requested: unknown }>(
      await this.sql.unsafe(`SELECT cancel_requested FROM review_jobs WHERE id = $1`, [id])
    );
    const value = rows[0]?.cancel_requested;
    return value === true || value === "t";
  }

  async markCancelled(id: number, leasedBy: string, now?: Date): Promise<void> {
    // `landed` false = fence matched nothing; refusal thrown after `begin`.
    const landed = await this.sql.begin(async (tx) => {
      const keyRows = asRows<{ job_key: unknown; kind: unknown }>(
        await tx.unsafe(`SELECT job_key, kind FROM review_jobs WHERE id = $1`, [id])
      );
      const jobKey = keyRows[0] ? str(keyRows[0].job_key) : "";
      const kindHint = keyRows[0] ? str(keyRows[0].kind) || REVIEW_KIND : REVIEW_KIND;
      if (jobKey && isFollowUpKind(kindHint)) {
        await pgLockWakeKeys(tx, [jobKey]);
      }
      await issueWorkStore.pgLockTerminalIssueWorkByIdTx(tx, id);
      const rows = asRows<{
        id: unknown;
        job_key: unknown;
        kind: unknown;
        owner: unknown;
        repo: unknown;
        issue_number: unknown;
        pr_number: unknown;
        payload: unknown;
      }>(
        await tx.unsafe(
          `UPDATE review_jobs SET state = 'cancelled', leased_by = NULL, leased_until = NULL, leased_started_at = NULL,
             cancel_requested = FALSE,
             error = CASE WHEN ${BACKOFF_ERROR_PREDICATE} THEN NULL ELSE error END, updated_at = NOW()
           WHERE id = $1 AND leased_by = $2 AND state = 'leased'
           RETURNING id, job_key, kind, owner, repo, issue_number, pr_number, payload`,
          [id, leasedBy]
        )
      );
      if (rows.length === 0) return false;
      const row = rows[0];
      await issueWorkStore.pgReleaseTerminalIssueWorkRowTx(tx, row, now);
      await releaseActiveEscalationClaimsTx(tx, [id]);
      if (!isFollowUpKind(str(row.kind))) return true;
      await settlePgCancelledFollowUp(
        tx,
        this.wakeCauses,
        {
          jobKey: str(row.job_key),
          kind: str(row.kind),
          owner: str(row.owner),
          repo: str(row.repo),
          issueNumber: row.issue_number == null || row.issue_number === "" ? null : num(row.issue_number),
          prNumber: row.pr_number == null || row.pr_number === "" ? 0 : num(row.pr_number),
          payload: row.payload,
        },
        false
      );
      return true;
    });
    if (!landed) throw new MarkCancelledRefusedError(id);
  }

  async countSucceeded(kind: JobKind, owner: string, repo: string, issueNumber: number): Promise<number> {
    const rows = asRows<{ n: unknown }>(
      await this.sql.unsafe(
        `SELECT COUNT(*)::bigint AS n FROM review_jobs
         WHERE kind = $1 AND owner = $2 AND repo = $3 AND issue_number = $4 AND state = 'succeeded'
           AND ${payloadGenerationNumberExpr()} = (
             SELECT COALESCE(
               (SELECT generation FROM issue_skip_latches WHERE owner = $2 AND repo = $3 AND issue_number = $4),
               0
             )
           )`,
        [kind, owner, repo, issueNumber]
      )
    );
    return rows[0] ? num(rows[0].n) : 0;
  }

  async recordRunUsageRows(rows: NewRunUsageRow[]): Promise<void> {
    if (rows.length === 0) return;
    const columns =
      "(job_id, job_key, kind, runner, model, agent_instance, tokens_input, tokens_cache_read, tokens_output, tokens_cache_write, tokens_reasoning, sessions, exit_class, runner_outcome, quota_reset_at, started_at, ended_at, duration_seconds, clone_seconds, build_seconds, attempt_id)";
    const values: unknown[] = [];
    const tuples = rows.map((row, index) => {
      const base = index * 21;
      values.push(
        row.jobId,
        row.jobKey,
        row.kind,
        row.runner,
        row.model,
        row.agentInstance,
        Math.max(0, Math.floor(row.tokensInput)),
        Math.max(0, Math.floor(row.tokensCacheRead)),
        Math.max(0, Math.floor(row.tokensOutput)),
        Math.max(0, Math.floor(row.tokensCacheWrite)),
        Math.max(0, Math.floor(row.tokensReasoning)),
        Math.max(0, Math.floor(row.sessions)),
        row.exitClass,
        row.runnerOutcome,
        row.quotaResetAt ? row.quotaResetAt.toISOString() : null,
        row.startedAt.toISOString(),
        row.endedAt.toISOString(),
        row.durationSeconds,
        row.cloneSeconds ?? null,
        row.buildSeconds ?? null,
        row.attemptId?.trim() ? row.attemptId : null
      );
      const refs = Array.from({ length: 21 }, (_, offset) => {
        // Timestamps ride as ISO strings with an explicit cast, the same way
        // review_jobs timestamps do.
        if (offset === 14 || offset === 15 || offset === 16) return `$${base + offset + 1}::timestamptz`;
        return `$${base + offset + 1}`;
      });
      return `(${refs.join(", ")})`;
    });
    try {
      await this.sql.unsafe(`INSERT INTO jumi_run_usage ${columns} VALUES ${tuples.join(", ")}`, values);
    } catch (err) {
      wrapSqlError(err);
    }
  }

  admitModelRun = (input: modelRunLimit.ModelRunAdmissionInput) => mrs.pgAdmitModelRun(this.sql, input);
  recordModelRun = (input: modelRunLimit.ModelRunRecordInput) => mrs.pgRecordModelRun(this.sql, input);
  recordModelRunCost = (input: modelRunLimit.ModelRunCostInput) =>
    apiKeySpendStore.pgRecordModelRunCost(this.sql, input);
  releaseModelRun = (input: modelRunLimit.ModelRunReleaseInput) => apiKeySpendStore.pgReleaseModelRun(this.sql, input);
  getApiKeyMonthlySpend = (now?: Date) => apiKeySpendStore.pgGetApiKeyMonthlySpend(this.sql, now);
  // biome-ignore format: compact durable issue-work adapter
  parkModelRunWait = (id: number, leasedBy: string, marker: string, dueAt: Date, now?: Date, opts?: { issueWorkWakeToken?: string; quotaRecoveryRevision?: string; stamp?: { harnessMode?: unknown; piAttempt?: PiAttemptStamp } }) => mrs.pgParkModelRunWait(this.sql, { id, leasedBy, marker, dueAt, ...(now ? { now } : {}), ...opts });
  countModelRunsInWindow = (now?: Date) => mrs.pgCountModelRunsInWindow(this.sql, now);
  countModelRunWaiters = (limitName?: string) => mrs.pgCountModelRunWaiters(this.sql, limitName);
  admitIssueWork = (input: issueWorkStore.IssueWorkAdmissionInput) => issueWorkStore.pgAdmitIssueWork(this.sql, input);
  wakeIssueWorkWaiters = (owner: string, repo: string, now = new Date()) =>
    issueWorkStore.pgWakeIssueWorkWaiters(this.sql, owner, repo, now);
  markIssueWorkPrOpened = (input: { jobId: number | null; jobKey: string }) =>
    issueWorkStore.pgMarkIssueWorkPrOpened(this.sql, input);
  releaseIssueWorkPlace = (input: { jobId: number | null; jobKey: string; now?: issueWorkStore.IssueWorkNow }) =>
    issueWorkStore.pgReleaseIssueWorkPlace(this.sql, input);
  releaseIssueWorkPlaceIfNoModelStart = (input: {
    jobId: number | null;
    jobKey: string;
    now?: issueWorkStore.IssueWorkNow;
  }) => issueWorkStore.pgReleaseIssueWorkPlaceIfNoModelStart(this.sql, input);
  syncIssueWorkDeploymentLimits = (
    limits: { maxOpenPrsPerRepo: number | null; maxNewIssuesPerDay: number | null },
    now?: issueWorkStore.IssueWorkNow
  ) => issueWorkStore.pgSyncIssueWorkDeploymentLimits(this.sql, limits, now);
  recordRunnerQuotaReading = (reading: QuotaReading) => quotaLedger.pgRecordRunnerQuotaReading(this.sql, reading);
  listRunnerQuotaReadings = () => quotaLedger.pgListRunnerQuotaReadings(this.sql);
  wakeQuotaRestWaiters = (limitNames: readonly string[], now = new Date()) =>
    quotaLedger.pgWakeQuotaRestWaiters(this.sql, limitNames, now);
  getQuotaRecoveryRevision = () => quotaRecoveryLedger.pgGetQuotaRecoveryRevision(this.sql);

  async getRunUsageTokenTotals(): Promise<TokenTotalRow[]> {
    const rows = asRows<{
      agent_instance: unknown;
      source: unknown;
      model: unknown;
      input: unknown;
      cached_input: unknown;
      output: unknown;
      cache_write: unknown;
      reasoning: unknown;
    }>(
      await this.sql.unsafe(
        `SELECT agent_instance, runner AS source, model,
           COALESCE(SUM(tokens_input), 0)::bigint AS input,
           COALESCE(SUM(tokens_cache_read), 0)::bigint AS cached_input,
           COALESCE(SUM(tokens_output), 0)::bigint AS output,
           COALESCE(SUM(tokens_cache_write), 0)::bigint AS cache_write,
           COALESCE(SUM(tokens_reasoning), 0)::bigint AS reasoning
         FROM jumi_run_usage GROUP BY agent_instance, runner, model`
      )
    );
    const totals: TokenTotalRow[] = [];
    for (const row of rows) {
      const cells: Array<[TokenTotalRow["tokenType"], unknown]> = [
        ["input", row.input],
        ["cached_input", row.cached_input],
        ["output", row.output],
        ["cache_write", row.cache_write],
        ["reasoning", row.reasoning],
      ];
      for (const [tokenType, value] of cells) {
        totals.push({
          agentInstance: str(row.agent_instance),
          source: str(row.source),
          model: str(row.model),
          tokenType,
          value: num(value),
        });
      }
    }
    return totals;
  }

  async getRunUsageSessionTotals(): Promise<SessionTotalRow[]> {
    const rows = asRows<{ agent_instance: unknown; source: unknown; model: unknown; sessions: unknown }>(
      await this.sql.unsafe(
        `SELECT agent_instance, runner AS source, model, COALESCE(SUM(sessions), 0)::bigint AS sessions
         FROM jumi_run_usage GROUP BY agent_instance, runner, model`
      )
    );
    return rows.map((row) => ({
      agentInstance: str(row.agent_instance),
      source: str(row.source),
      model: str(row.model),
      value: num(row.sessions),
    }));
  }

  async getRunExitCounts(): Promise<ExitCountRow[]> {
    const rows = asRows<{ kind: unknown; exit_class: unknown; n: unknown }>(
      await this.sql.unsafe(
        `SELECT kind, exit_class,
            COUNT(DISTINCT COALESCE(NULLIF(attempt_id, ''), 'legacy:' || id::text))::bigint AS n
          FROM jumi_run_usage GROUP BY kind, exit_class`
      )
    );
    return rows.map((row) => ({ kind: str(row.kind), exitClass: str(row.exit_class), count: num(row.n) }));
  }

  async getRunRunnerExitCounts(): Promise<RunnerExitCountRow[]> {
    const rows = asRows<{ kind: unknown; runner: unknown; outcome: unknown; n: unknown }>(
      await this.sql.unsafe(
        `SELECT kind, runner, runner_outcome AS outcome,
            COUNT(DISTINCT COALESCE(NULLIF(attempt_id, ''), 'legacy:' || id::text))::bigint AS n
          FROM jumi_run_usage GROUP BY kind, runner, runner_outcome`
      )
    );
    return rows.map((row) => ({
      kind: str(row.kind),
      runner: str(row.runner),
      outcome: str(row.outcome),
      count: num(row.n),
    }));
  }

  async getRunnerQuotaResets(): Promise<RunnerQuotaResetRow[]> {
    const rows = asRows<{ runner: unknown; reset_at: unknown }>(
      await this.sql.unsafe(
        `SELECT runner, EXTRACT(EPOCH FROM MAX(quota_reset_at))::bigint AS reset_at FROM jumi_run_usage WHERE quota_reset_at IS NOT NULL GROUP BY runner`
      )
    );
    return rows.map((row) => ({ runner: str(row.runner), resetAtSeconds: num(row.reset_at) }));
  }

  async getRunDurations(): Promise<DurationRow[]> {
    const rows = asRows<{ kind: unknown; exit_class: unknown; duration_seconds: unknown }>(
      await this.sql.unsafe(
        `SELECT kind, exit_class, MAX(duration_seconds) AS duration_seconds
          FROM jumi_run_usage
          GROUP BY COALESCE(NULLIF(attempt_id, ''), 'legacy:' || id::text), kind, exit_class`
      )
    );
    return rows.map((row) => ({
      kind: str(row.kind),
      exitClass: str(row.exit_class),
      durationSeconds: Number(row.duration_seconds) || 0,
    }));
  }

  async recordJobReclaim(rows: NewJobReclaimRow[]): Promise<void> {
    if (rows.length === 0) return;
    try {
      for (const row of rows) {
        if (!isJobReclaimReason(row.reason)) continue;
        const leasedSeconds =
          typeof row.leasedSeconds === "number" && Number.isFinite(row.leasedSeconds)
            ? Math.max(0, row.leasedSeconds)
            : 0;
        await this.sql.unsafe(`INSERT INTO jumi_job_reclaims (kind, reason, leased_seconds) VALUES ($1, $2, $3)`, [
          row.kind || REVIEW_KIND,
          row.reason,
          leasedSeconds,
        ]);
      }
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async getJobReclaimTotals(): Promise<JobReclaimTotalRow[]> {
    const rows = asRows<{ kind: unknown; reason: unknown; count: unknown; leased_seconds: unknown }>(
      await this.sql.unsafe(
        `SELECT kind, reason, COUNT(*)::bigint AS count, COALESCE(SUM(leased_seconds), 0) AS leased_seconds
         FROM jumi_job_reclaims GROUP BY kind, reason`
      )
    );
    return rows.map((row) => ({
      kind: str(row.kind),
      reason: str(row.reason),
      count: num(row.count),
      leasedSeconds: Number(row.leased_seconds) || 0,
    }));
  }

  async recordReviewSuggestions(counts: ReviewSuggestionCounts): Promise<void> {
    try {
      await this.sql.unsafe(
        `INSERT INTO jumi_review_suggestions (runner, forge, posted, dropped, addressed)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          counts.runner,
          counts.forge,
          Math.max(0, Math.floor(counts.posted)),
          Math.max(0, Math.floor(counts.dropped)),
          Math.max(0, Math.floor(counts.addressed)),
        ]
      );
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async getReviewSuggestionTotals(): Promise<ReviewSuggestionTotalsRow[]> {
    const rows = asRows<{
      runner: unknown;
      forge: unknown;
      posted: unknown;
      dropped: unknown;
      addressed: unknown;
      reviews: unknown;
    }>(
      await this.sql.unsafe(
        `SELECT runner, forge,
           COALESCE(SUM(posted), 0)::bigint AS posted,
           COALESCE(SUM(dropped), 0)::bigint AS dropped,
           COALESCE(SUM(addressed), 0)::bigint AS addressed,
           COUNT(*)::bigint AS reviews
         FROM jumi_review_suggestions GROUP BY runner, forge`
      )
    );
    return rows.map((row) => ({
      runner: str(row.runner),
      forge: str(row.forge),
      posted: num(row.posted),
      dropped: num(row.dropped),
      addressed: num(row.addressed),
      reviews: num(row.reviews),
    }));
  }

  async recordReviewFindings(rows: NewReviewFindingRow[]): Promise<void> {
    if (rows.length === 0) return;
    try {
      for (const row of rows) {
        await this.sql.unsafe(
          `INSERT INTO jumi_review_findings
            (forge, owner, repo, pr_number, severity, reviewer_runner, writer_runner,
             review_round, outcome, fingerprint, path, line, worker_status, worker_reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [
            row.forge,
            row.owner,
            row.repo,
            row.prNumber,
            row.severity,
            row.reviewerRunner,
            row.writerRunner,
            Math.max(1, Math.floor(row.reviewRound)),
            row.outcome,
            row.fingerprint,
            row.path,
            Math.max(0, Math.floor(row.line)),
            row.workerStatus ?? "",
            row.workerReason ?? "",
          ]
        );
      }
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async getReviewFindingTotals(): Promise<ReviewFindingTotalsRow[]> {
    const rows = asRows<{ runner: unknown; forge: unknown; severity: unknown; outcome: unknown; count: unknown }>(
      await this.sql.unsafe(
        `SELECT reviewer_runner AS runner, forge, severity, outcome, COUNT(*)::bigint AS count
         FROM jumi_review_findings GROUP BY reviewer_runner, forge, severity, outcome`
      )
    );
    return rows.map((row) => ({
      runner: str(row.runner),
      forge: str(row.forge),
      severity: str(row.severity),
      outcome: str(row.outcome),
      count: num(row.count),
    }));
  }

  async markFindingsOpenAtMerge(owner: string, repo: string, prNumber: number): Promise<number> {
    try {
      const rows = asRows<{ count: unknown }>(
        await this.sql.unsafe(
          `UPDATE jumi_review_findings SET outcome = 'open_at_merge'
           WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND outcome = 'repeated'
           RETURNING 1 AS count`,
          [owner, repo, prNumber]
        )
      );
      return rows.length;
    } catch (err) {
      wrapSqlError(err);
      return 0;
    }
  }

  async recordFindingResponse(opts: RecordFindingResponseOpts): Promise<boolean> {
    // Strict match: fingerprint wins; a location match only lands when it identifies exactly one row.
    // Empty strings count as absent; with neither selector there is no match
    // (updating the PR's latest row would clobber an unrelated finding).
    const fingerprint = typeof opts.fingerprint === "string" && opts.fingerprint !== "" ? opts.fingerprint : null;
    const path = typeof opts.path === "string" && opts.path !== "" ? opts.path : null;
    const line = typeof opts.line === "number" && Number.isFinite(opts.line) ? opts.line : null;
    if (fingerprint == null && path == null) return false;
    const forge = normalizeForgeParam(opts.forge);
    try {
      // Fingerprint first: an exact historical association wins even when the
      // location is shared. A location match only lands when it identifies
      // exactly one row, so two findings sharing a location never receive
      // each other's answer.
      if (fingerprint != null) {
        const fingerRows = asRows<{ id: unknown }>(
          await this.sql.unsafe(
            `UPDATE jumi_review_findings SET worker_status = $4, worker_reason = $5
             WHERE id = (
               SELECT id FROM jumi_review_findings
               WHERE owner = $1 AND repo = $2 AND pr_number = $3
                 AND fingerprint = $6
                 AND ($7::text IS NULL OR forge = $7)
               ORDER BY id DESC LIMIT 1
             )
             RETURNING id`,
            [opts.owner, opts.repo, opts.prNumber, opts.status, opts.reason, fingerprint, forge]
          )
        );
        if (fingerRows.length > 0) return true;
      }
      if (path == null) return false;
      const countRows = asRows<{ count: unknown }>(
        await this.sql.unsafe(
          `SELECT COUNT(*)::bigint AS count FROM jumi_review_findings
           WHERE owner = $1 AND repo = $2 AND pr_number = $3
             AND path = $4 AND ($5::integer IS NULL OR line = $5)
             AND ($6::text IS NULL OR forge = $6)`,
          [opts.owner, opts.repo, opts.prNumber, path, line, forge]
        )
      );
      const matchedCount = Number(countRows[0]?.count ?? 0);
      if (!Number.isSafeInteger(matchedCount) || matchedCount !== 1) return false;
      const rows = asRows<{ id: unknown }>(
        await this.sql.unsafe(
          `UPDATE jumi_review_findings SET worker_status = $4, worker_reason = $5
           WHERE id = (
             SELECT id FROM jumi_review_findings
             WHERE owner = $1 AND repo = $2 AND pr_number = $3
               AND path = $6 AND ($7::integer IS NULL OR line = $7)
               AND ($8::text IS NULL OR forge = $8)
             ORDER BY id DESC LIMIT 1
           )
           RETURNING id`,
          [opts.owner, opts.repo, opts.prNumber, opts.status, opts.reason, path, line, forge]
        )
      );
      return rows.length > 0;
    } catch (err) {
      wrapSqlError(err);
      return false;
    }
  }

  async listReviewFindings(owner: string, repo: string, prNumber: number): Promise<ReviewFindingRow[]> {
    try {
      const rows = asRows<{
        forge: unknown;
        owner: unknown;
        repo: unknown;
        pr_number: unknown;
        fingerprint: unknown;
        path: unknown;
        line: unknown;
        worker_status: unknown;
        worker_reason: unknown;
      }>(
        await this.sql.unsafe(
          `SELECT forge, owner, repo, pr_number, fingerprint, path, line, worker_status, worker_reason FROM jumi_review_findings WHERE owner = $1 AND repo = $2 AND pr_number = $3 ORDER BY id ASC`,
          [owner, repo, prNumber]
        )
      );
      return rows.map((row) => mapPgFindingRow(row, { owner, repo, prNumber }));
    } catch (err) {
      wrapSqlError(err);
      return [];
    }
  }

  async readIssueSkipLatch(owner: string, repo: string, issueNumber: number): Promise<IssueSkipLatch> {
    const rows = asRows<{ generation: unknown; skip_reason: unknown }>(
      await this.sql.unsafe(
        `SELECT generation, skip_reason FROM issue_skip_latches WHERE owner = $1 AND repo = $2 AND issue_number = $3`,
        [owner, repo, issueNumber]
      )
    );
    return rows[0] ? mapIssueSkipLatch(rows[0]) : emptyIssueSkipLatch();
  }

  async clearIssueSkipLatch(owner: string, repo: string, issueNumber: number): Promise<IssueSkipLatch> {
    const rows = asRows<{ generation: unknown; skip_reason: unknown }>(
      await this.sql.unsafe(
        `INSERT INTO issue_skip_latches (owner, repo, issue_number, generation, skip_reason, updated_at)
         VALUES ($1, $2, $3, 1, NULL, NOW())
         ON CONFLICT (owner, repo, issue_number)
         DO UPDATE SET generation = issue_skip_latches.generation + 1, skip_reason = NULL,
           followup = '{}'::jsonb, conflict = '{}'::jsonb, ci = '{}'::jsonb, stuck = '{}'::jsonb,
           updated_at = NOW()
         RETURNING generation, skip_reason`,
        [owner, repo, issueNumber]
      )
    );
    await this.handoffs.deleteForIssue(owner, repo, issueNumber);
    await this.sits.clear(owner, repo, issueNumber);
    return rows[0] ? mapIssueSkipLatch(rows[0]) : emptyIssueSkipLatch();
  }

  async setIssueSkipReason(owner: string, repo: string, issueNumber: number, reason: string): Promise<void> {
    await this.sql.unsafe(
      `INSERT INTO issue_skip_latches (owner, repo, issue_number, generation, skip_reason, updated_at)
       VALUES ($1, $2, $3, 0, $4, NOW())
       ON CONFLICT (owner, repo, issue_number)
       DO UPDATE SET skip_reason = EXCLUDED.skip_reason, updated_at = NOW()`,
      [owner, repo, issueNumber, reason]
    );
  }
  async settleBlockingRoundCapHandover(
    input: roundCapSettlement.RoundCapHandoverSettlementInput
  ): Promise<roundCapSettlement.RoundCapHandoverSettlementOutcome> {
    return roundCapSettlement.pgSettleRoundCapHandover(this.sql, input);
  }
  async listRoundCapLatchedIssues(limit?: number): Promise<roundCapSettlement.RoundCapLatchedIssue[]> {
    return roundCapSettlement.pgListRoundCapLatchedIssues(this.sql, limit);
  }
  async repairRoundCapSit(input: roundCapSitRepair.RoundCapSitRepairInput): Promise<boolean> {
    return roundCapSitRepair.pgRepairRoundCapSit(this.sql, input);
  }

  async clearMergeDefaultStuckLatchIfUnchanged(
    opts: import("./merge_default_clear.ts").MergeDefaultClearOpts
  ): Promise<boolean> {
    const { pgMergeDefaultClearTx } = await import("./merge_default_clear.ts");
    return this.sql.begin((tx) => pgMergeDefaultClearTx(tx, opts));
  }

  async checkRoleGate(role: RoleGateRole, now = new Date()): Promise<RoleGateStatus> {
    const rows = asRows<{ infra_consecutive: unknown; infra_open_until: unknown; quota_until: unknown }>(
      await this.sql.unsafe(`SELECT infra_consecutive, infra_open_until, quota_until FROM role_gates WHERE role = $1`, [
        role,
      ])
    );
    const row = rows[0];
    if (!row) return emptyRoleGateStatus(role);
    return roleGateStatusFromMs({
      role,
      infraConsecutive: num(row.infra_consecutive),
      infraOpenUntil: epoch(row.infra_open_until),
      quotaUntil: epoch(row.quota_until),
      nowMs: now.getTime(),
    });
  }

  async mayStartWork(role: RoleGateRole, now = new Date()): Promise<boolean> {
    return (await this.checkRoleGate(role, now)).mayStart;
  }

  async recordRoleInfra(role: RoleGateRole, now = new Date()): Promise<void> {
    const nowIso = now.toISOString();
    const openUntilIso = new Date(now.getTime() + INFRA_BREAKER_COOLDOWN_MS).toISOString();
    await this.sql.unsafe(
      `INSERT INTO role_gates (role, infra_consecutive, infra_open_until, updated_at)
       VALUES ($1, 1,
         CASE WHEN 1 >= $4 THEN $3::timestamptz ELSE NULL END,
         NOW())
       ON CONFLICT (role) DO UPDATE SET
         infra_consecutive = role_gates.infra_consecutive + 1,
         infra_open_until = CASE
           WHEN role_gates.infra_open_until IS NOT NULL AND role_gates.infra_open_until <= $2::timestamptz
             THEN $3::timestamptz
           WHEN role_gates.infra_consecutive + 1 >= $4 THEN $3::timestamptz
           ELSE role_gates.infra_open_until
         END,
         updated_at = NOW()`,
      [role, nowIso, openUntilIso, INFRA_BREAKER_CONSECUTIVE]
    );
  }

  async recordRoleSuccess(role: RoleGateRole): Promise<void> {
    await this.sql.unsafe(
      `INSERT INTO role_gates (role, infra_consecutive, infra_open_until, updated_at)
       VALUES ($1, 0, NULL, NOW())
       ON CONFLICT (role) DO UPDATE SET infra_consecutive = 0, infra_open_until = NULL, updated_at = NOW()`,
      [role]
    );
  }

  async recordRoleQuotaWait(role: RoleGateRole, until: Date | number): Promise<void> {
    const untilMs = until instanceof Date ? until.getTime() : until;
    if (!Number.isFinite(untilMs)) return;
    await this.sql.unsafe(
      `INSERT INTO role_gates (role, quota_until, updated_at)
       VALUES ($1, $2::timestamptz, NOW())
       ON CONFLICT (role) DO UPDATE SET
         quota_until = CASE
           WHEN role_gates.quota_until IS NULL THEN EXCLUDED.quota_until
           WHEN EXCLUDED.quota_until > role_gates.quota_until THEN EXCLUDED.quota_until
           ELSE role_gates.quota_until
         END,
         updated_at = NOW()`,
      [role, new Date(untilMs).toISOString()]
    );
  }

  async recordRunnerCooldown(
    role: RoleGateRole,
    runner: string,
    until: Date | number,
    reason?: string,
    source?: string | null,
    fingerprint?: string | null
  ): Promise<void> {
    const untilMs = until instanceof Date ? until.getTime() : until;
    if (!runner || !Number.isFinite(untilMs)) return;
    try {
      await this.sql.unsafe(
        `INSERT INTO runner_cooldowns (role, runner, cooldown_until, reason, source, fingerprint, updated_at)
         VALUES ($1, $2, $3::timestamptz, $4, $5, $6, NOW())
         ON CONFLICT (role, runner) DO UPDATE SET
           cooldown_until = CASE
             WHEN EXCLUDED.cooldown_until > runner_cooldowns.cooldown_until THEN EXCLUDED.cooldown_until
             ELSE runner_cooldowns.cooldown_until
           END,
           -- The stored reason/source/fingerprint always describe the winning
           -- (later) entry, mirroring the memory store's keep-max rule.
           reason = CASE
             WHEN EXCLUDED.cooldown_until > runner_cooldowns.cooldown_until THEN EXCLUDED.reason
             ELSE runner_cooldowns.reason
           END,
           source = CASE
             WHEN EXCLUDED.cooldown_until > runner_cooldowns.cooldown_until THEN EXCLUDED.source
             ELSE runner_cooldowns.source
           END,
           fingerprint = CASE
             WHEN EXCLUDED.cooldown_until > runner_cooldowns.cooldown_until THEN EXCLUDED.fingerprint
             ELSE runner_cooldowns.fingerprint
           END,
           updated_at = NOW()`,
        [role, runner, new Date(untilMs).toISOString(), reason ?? null, source ?? null, fingerprint ?? null]
      );
    } catch {
      // Best-effort when the router has not migrated yet: the process-local
      // cooldown still skips the dead runner for this process lifetime.
    }
  }

  async clearRunnerCooldown(role: RoleGateRole, runner: string): Promise<void> {
    if (!runner) return;
    try {
      await this.sql.unsafe(`DELETE FROM runner_cooldowns WHERE role = $1 AND runner = $2`, [role, runner]);
    } catch {
      // Best-effort (see recordRunnerCooldown).
    }
  }

  async listRunnerCooldowns(
    role: RoleGateRole
  ): Promise<
    Array<{ runner: string; untilMs: number; reason: string | null; source: string | null; fingerprint: string | null }>
  > {
    try {
      const rows = asRows<{
        runner: unknown;
        cooldown_until: unknown;
        reason: unknown;
        source: unknown;
        fingerprint: unknown;
      }>(
        await this.sql.unsafe(
          `SELECT runner, cooldown_until, reason, source, fingerprint FROM runner_cooldowns WHERE role = $1`,
          [role]
        )
      );
      const out: Array<{
        runner: string;
        untilMs: number;
        reason: string | null;
        source: string | null;
        fingerprint: string | null;
      }> = [];
      for (const row of rows) {
        const untilMs = epoch(row.cooldown_until);
        if (row.runner == null || untilMs == null) continue;
        out.push({
          runner: str(row.runner),
          untilMs,
          reason: strOrNull(row.reason),
          source: strOrNull(row.source),
          fingerprint: strOrNull(row.fingerprint),
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  private mapKickRow(row: {
    id: unknown;
    idempotency_key: unknown;
    actor: unknown;
    owner: unknown;
    repo: unknown;
    number: unknown;
    commit: unknown;
    kick: unknown;
    result: unknown;
    terminal_job_id: unknown;
    new_job_id: unknown;
    created_at: unknown;
  }): KickLogRecord {
    return {
      id: num(row.id),
      idempotencyKey: row.idempotency_key == null ? "" : str(row.idempotency_key),
      actor: str(row.actor),
      owner: str(row.owner),
      repo: str(row.repo),
      number: num(row.number),
      commit: str(row.commit),
      kick: str(row.kick),
      result: str(row.result),
      terminalJobId: row.terminal_job_id == null || row.terminal_job_id === "" ? null : num(row.terminal_job_id),
      newJobId: row.new_job_id == null || row.new_job_id === "" ? null : num(row.new_job_id),
      createdAt: epochRequired(row.created_at),
    };
  }

  private async findKickByIdempotency(tx: SqlClient, idempotencyKey: string): Promise<KickLogRecord | undefined> {
    if (!idempotencyKey) return undefined;
    const rows = asRows<{
      id: unknown;
      idempotency_key: unknown;
      actor: unknown;
      owner: unknown;
      repo: unknown;
      number: unknown;
      commit: unknown;
      kick: unknown;
      result: unknown;
      terminal_job_id: unknown;
      new_job_id: unknown;
      created_at: unknown;
    }>(await tx.unsafe(`SELECT * FROM review_kicks WHERE idempotency_key = $1`, [idempotencyKey]));
    return rows[0] ? this.mapKickRow(rows[0]) : undefined;
  }

  private async insertKickLog(
    tx: SqlClient,
    input: RequeueKickInput,
    result: string,
    terminalId: number | null,
    newJobId: number | null
  ): Promise<KickLogRecord> {
    const rows = asRows<{
      id: unknown;
      idempotency_key: unknown;
      actor: unknown;
      owner: unknown;
      repo: unknown;
      number: unknown;
      commit: unknown;
      kick: unknown;
      result: unknown;
      terminal_job_id: unknown;
      new_job_id: unknown;
      created_at: unknown;
    }>(
      await tx.unsafe(
        `INSERT INTO review_kicks (idempotency_key, actor, owner, repo, number, commit, kick, result, terminal_job_id, new_job_id)
         VALUES (NULLIF($1, ''), $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          input.idempotencyKey,
          input.actor,
          input.owner,
          input.repo,
          input.prNumber,
          input.headSha,
          input.kick,
          result,
          terminalId,
          newJobId,
        ]
      )
    );
    const row = rows[0];
    if (!row) throw new Error("failed to record kick");
    return this.mapKickRow(row);
  }

  async requeueKick(input: RequeueKickInput): Promise<RequeueKickOutcome> {
    try {
      return await this.sql.begin(async (tx) => {
        if (input.idempotencyKey) {
          const prior = await this.findKickByIdempotency(tx, input.idempotencyKey);
          if (prior) {
            if (kickIdempotencyMismatch(input, prior)) return kickIdempotencyMismatchOutcome(input, prior);
            if (prior.result === "ok" && prior.newJobId != null) {
              const jobs = asRows<ReviewJobRow>(
                await tx.unsafe(`SELECT * FROM review_jobs WHERE id = $1`, [prior.newJobId])
              );
              if (jobs[0]) {
                return {
                  status: "ok",
                  job: mapRow(jobs[0]),
                  terminalId: prior.terminalJobId ?? 0,
                  deduped: true,
                  kickLogId: prior.id,
                  ...(isReviewStuckLatchReason(prior.kick) ? { clearedReviewStuck: prior.kick } : {}),
                } as RequeueKickOutcome;
              }
            }
            const code =
              prior.result === "conflict"
                ? ("conflict" as const)
                : prior.result === "stale-kick"
                  ? ("stale-kick" as const)
                  : prior.result === "not-found"
                    ? ("not-found" as const)
                    : ("not-kickable" as const);
            return {
              status: "rejected",
              code,
              why: prior.result === "ok" ? "already kicked" : `already decided: ${prior.result}`,
              terminalId: prior.terminalJobId,
              newJobId: prior.newJobId,
              kickLogId: prior.id,
              deduped: true,
            } as RequeueKickOutcome;
          }
        }
        const terminals = asRows<ReviewJobRow>(
          await tx.unsafe(
            `SELECT * FROM review_jobs
             WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND head_sha = $4 AND kind = $5
               AND state IN ('failed', 'skipped', 'succeeded', 'cancelled')
             ORDER BY id DESC
             LIMIT 1`,
            [input.owner, input.repo, input.prNumber, input.headSha, REVIEW_KIND]
          )
        );
        const terminal = terminals[0] ? mapRow(terminals[0]) : undefined;
        const followUp = await queueFailedFollowUpKick(
          pgFollowUpKickAccess({
            tx,
            mapRow,
            clearSitTx: (issueNumber) => this.clearSitTx(tx, input.owner, input.repo, issueNumber),
            insertKickLog: async (terminalId, newJobId, result) =>
              this.insertKickLog(tx, input, result, terminalId, newJobId),
            input,
          }),
          input,
          terminal !== undefined
        );
        if (followUp) return followUp;
        if (!terminal) {
          const logged = await this.insertKickLog(tx, input, "not-found", null, null);
          return {
            status: "rejected",
            code: "not-found",
            why: `No terminal review for ${input.owner}/${input.repo}#${input.prNumber} @ ${input.headSha}.`,
            terminalId: null,
            newJobId: null,
            kickLogId: logged.id,
          } as RequeueKickOutcome;
        }
        const currentReason = kickReasonOf(terminal);
        if (input.kick !== currentReason) {
          const logged = await this.insertKickLog(tx, input, "stale-kick", terminal.id, null);
          return {
            status: "rejected",
            code: "stale-kick",
            why: `Kick id does not match the item's current reason (expected ${JSON.stringify(currentReason)}).`,
            terminalId: terminal.id,
            newJobId: null,
            kickLogId: logged.id,
          } as RequeueKickOutcome;
        }
        const forgeRefusal = requeueForgeRefusal(input.owner, input.repo, input.prNumber, input.forge);
        if (forgeRefusal) {
          const logged = await this.insertKickLog(
            tx,
            input,
            forgeRefusal.code === "not-found" ? "not-found" : "not-kickable",
            terminal.id,
            null
          );
          return {
            status: "rejected",
            code: forgeRefusal.code,
            why: forgeRefusal.why,
            terminalId: terminal.id,
            newJobId: null,
            kickLogId: logged.id,
          } as RequeueKickOutcome;
        }
        if (!isKickableReviewRow(terminal)) {
          const logged = await this.insertKickLog(tx, input, "not-kickable", terminal.id, null);
          return {
            status: "rejected",
            code: "not-kickable",
            why: `No kick: review is ${terminal.state}, only a failed, skipped, or failing-verdict review can be requeued.`,
            terminalId: terminal.id,
            newJobId: null,
            kickLogId: logged.id,
          } as RequeueKickOutcome;
        }
        const disabled = disabledKickWhy(currentReason);
        if (disabled) {
          const logged = await this.insertKickLog(tx, input, "not-kickable", terminal.id, null);
          return {
            status: "rejected",
            code: "not-kickable",
            why: disabled,
            terminalId: terminal.id,
            newJobId: null,
            kickLogId: logged.id,
          } as RequeueKickOutcome;
        }
        const inflight = asRows<{ id: unknown }>(
          await tx.unsafe(`SELECT id FROM review_jobs WHERE job_key = $1 AND state IN ('queued', 'leased') LIMIT 1`, [
            terminal.jobKey,
          ])
        );
        if (inflight.length > 0) {
          const logged = await this.insertKickLog(tx, input, "conflict", terminal.id, null);
          return {
            status: "rejected",
            code: "conflict",
            why: `A job for ${terminal.jobKey} is already queued or leased; not a second queued row.`,
            terminalId: terminal.id,
            newJobId: null,
            kickLogId: logged.id,
          } as RequeueKickOutcome;
        }
        // ON CONFLICT DO NOTHING keeps the transaction healthy: a concurrent
        // kick that wins the in-flight race yields an empty RETURNING, which
        // is the conflict path below. Catch-and-continue on a unique
        // violation would abort the Postgres transaction and turn the
        // follow-up kick-log insert into a 25P02 rollback (503, no audit row).
        const canonical = canonicalKickCoords(input.forge?.canonicalFullName);
        const inserted = asRows<ReviewJobRow>(
          await tx.unsafe(
            `INSERT INTO review_jobs (job_key, owner, repo, pr_number, head_sha, delivery, state, attempt, pr_updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, 'queued', 0, (SELECT pr_updated_at FROM review_jobs WHERE id = $7))
             ON CONFLICT (job_key) WHERE state IN ('queued', 'leased')
             DO NOTHING
             RETURNING *`,
            [
              terminal.jobKey,
              canonical?.owner ?? terminal.owner,
              canonical?.repo ?? terminal.repo,
              terminal.prNumber,
              terminal.headSha,
              input.delivery,
              terminal.id,
            ]
          )
        );
        if (inserted.length === 0) {
          const logged = await this.insertKickLog(tx, input, "conflict", terminal.id, null);
          return {
            status: "rejected",
            code: "conflict",
            why: `A job for ${terminal.jobKey} is already queued or leased; not a second queued row.`,
            terminalId: terminal.id,
            newJobId: null,
            kickLogId: logged.id,
          } as RequeueKickOutcome;
        }
        const job = inserted[0] ? mapRow(inserted[0]) : undefined;
        if (!job) throw new Error("failed to requeue kick");
        await this.clearSitTx(tx, input.owner, input.repo, input.prNumber);
        // Operator kick is the signal that the runner/provider error is
        // fixed: clear the PR's review stuck latch so the requeued row runs a
        // real review. Only fingerprint latches clear; quota keeps its TTL and
        // non-stuck failures keep their history. Clears only after the insert
        // succeeds so a lost insert race leaves the latch untouched.
        let clearedReviewStuck: string | null = null;
        if (isReviewStuckLatchReason(currentReason)) {
          await tx.unsafe(
            `INSERT INTO issue_skip_latches (owner, repo, issue_number, review_stuck, updated_at)
             VALUES ($1, $2, $3, '{"fingerprints":[],"updatedAt":""}'::jsonb, NOW())
             ON CONFLICT (owner, repo, issue_number)
             DO UPDATE SET review_stuck = '{"fingerprints":[],"updatedAt":""}'::jsonb, updated_at = NOW()`,
            [input.owner, input.repo, input.prNumber]
          );
          clearedReviewStuck = currentReason;
        }
        const logged = await this.insertKickLog(tx, input, "ok", terminal.id, job.id);
        return {
          status: "ok",
          job,
          terminalId: terminal.id,
          deduped: false,
          kickLogId: logged.id,
          ...(clearedReviewStuck ? { clearedReviewStuck } : {}),
        } as RequeueKickOutcome;
      });
    } catch (err) {
      if (isUniqueViolation(err) && input.idempotencyKey) {
        const rows = asRows<{
          id: unknown;
          idempotency_key: unknown;
          actor: unknown;
          owner: unknown;
          repo: unknown;
          number: unknown;
          commit: unknown;
          kick: unknown;
          result: unknown;
          terminal_job_id: unknown;
          new_job_id: unknown;
          created_at: unknown;
        }>(await this.sql.unsafe(`SELECT * FROM review_kicks WHERE idempotency_key = $1`, [input.idempotencyKey]));
        const prior = rows[0] ? this.mapKickRow(rows[0]) : undefined;
        if (prior) {
          if (kickIdempotencyMismatch(input, prior)) return kickIdempotencyMismatchOutcome(input, prior);
          if (prior.result === "ok" && prior.newJobId != null) {
            const jobs = asRows<ReviewJobRow>(
              await this.sql.unsafe(`SELECT * FROM review_jobs WHERE id = $1`, [prior.newJobId])
            );
            if (jobs[0]) {
              return {
                status: "ok",
                job: mapRow(jobs[0]),
                terminalId: prior.terminalJobId ?? 0,
                deduped: true,
                kickLogId: prior.id,
              };
            }
          }
          const code =
            prior.result === "conflict"
              ? ("conflict" as const)
              : prior.result === "stale-kick"
                ? ("stale-kick" as const)
                : prior.result === "not-found"
                  ? ("not-found" as const)
                  : ("not-kickable" as const);
          return {
            status: "rejected",
            code,
            why: prior.result === "ok" ? "already kicked" : `already decided: ${prior.result}`,
            terminalId: prior.terminalJobId,
            newJobId: prior.newJobId,
            kickLogId: prior.id,
            deduped: true,
          };
        }
      }
      throw err;
    }
  }

  private async insertImplementKickLog(
    tx: SqlClient,
    input: ImplementKickInput,
    result: string,
    terminalId: number | null,
    newJobId: number | null
  ): Promise<KickLogRecord> {
    const rows = asRows<{
      id: unknown;
      idempotency_key: unknown;
      actor: unknown;
      owner: unknown;
      repo: unknown;
      number: unknown;
      commit: unknown;
      kick: unknown;
      result: unknown;
      terminal_job_id: unknown;
      new_job_id: unknown;
      created_at: unknown;
    }>(
      await tx.unsafe(
        `INSERT INTO review_kicks (idempotency_key, actor, owner, repo, number, commit, kick, result, terminal_job_id, new_job_id)
         VALUES (NULLIF($1, ''), $2, $3, $4, $5, '', $6, $7, $8, $9)
         RETURNING *`,
        [
          input.idempotencyKey,
          input.actor,
          input.owner,
          input.repo,
          input.issueNumber,
          input.kick,
          result,
          terminalId,
          newJobId,
        ]
      )
    );
    const row = rows[0];
    if (!row) throw new Error("failed to record kick");
    return this.mapKickRow(row);
  }

  async implementKick(input: ImplementKickInput): Promise<ImplementKickOutcome> {
    const toMismatch = (prior: KickLogRecord) => ({
      status: "rejected" as const,
      code: "bad-request" as const,
      why: `Idempotency key was already used for ${prior.owner}/${prior.repo}#${prior.number} @ ${prior.commit} with a different kick; use a fresh key for a different item.`,
      terminalId: null,
      newJobId: null,
      kickLogId: null,
    });
    const replayPrior = async (tx: SqlClient, prior: KickLogRecord): Promise<ImplementKickOutcome> => {
      if (
        implementIdempotencyMismatch(
          { owner: input.owner, repo: input.repo, issueNumber: input.issueNumber, kick: input.kick },
          prior
        )
      ) {
        return toMismatch(prior);
      }
      if (prior.result === "ok" && prior.newJobId != null) {
        const jobs = asRows<ReviewJobRow>(await tx.unsafe(`SELECT * FROM review_jobs WHERE id = $1`, [prior.newJobId]));
        if (jobs[0]) {
          return {
            status: "ok",
            job: mapRow(jobs[0]),
            terminalId: prior.terminalJobId ?? 0,
            deduped: true,
            kickLogId: prior.id,
          } as ImplementKickOutcome;
        }
      }
      const code =
        prior.result === "conflict"
          ? ("conflict" as const)
          : prior.result === "stale-kick"
            ? ("stale-kick" as const)
            : prior.result === "not-found"
              ? ("not-found" as const)
              : prior.result === "still-blocked"
                ? ("still-blocked" as const)
                : ("not-kickable" as const);
      return {
        status: "rejected",
        code,
        why: prior.result === "ok" ? "already kicked" : `already decided: ${prior.result}`,
        terminalId: prior.terminalJobId,
        newJobId: prior.newJobId,
        kickLogId: prior.id,
        deduped: true,
      } as ImplementKickOutcome;
    };
    try {
      return await this.sql.begin(async (tx) => {
        if (input.idempotencyKey) {
          const prior = await this.findKickByIdempotency(tx, input.idempotencyKey);
          if (prior) return replayPrior(tx, prior);
        }
        const terminals = asRows<ReviewJobRow>(
          await tx.unsafe(
            `SELECT * FROM review_jobs
             WHERE owner = $1 AND repo = $2 AND issue_number = $3 AND kind = 'implement'
               AND state IN ('succeeded', 'skipped')
             ORDER BY id DESC
             LIMIT 1`,
            [input.owner, input.repo, input.issueNumber]
          )
        );
        const terminal = terminals[0] ? mapRow(terminals[0]) : undefined;
        if (!terminal) {
          const logged = await this.insertImplementKickLog(tx, input, "not-found", null, null);
          return {
            status: "rejected",
            code: "not-found",
            why: `No terminal implement for ${input.owner}/${input.repo}#${input.issueNumber}.`,
            terminalId: null,
            newJobId: null,
            kickLogId: logged.id,
          } as ImplementKickOutcome;
        }
        if (input.kick !== "implement") {
          const logged = await this.insertImplementKickLog(tx, input, "stale-kick", terminal.id, null);
          return {
            status: "rejected",
            code: "stale-kick",
            why: `Kick id does not match the item's current reason (expected "implement").`,
            terminalId: terminal.id,
            newJobId: null,
            kickLogId: logged.id,
          } as ImplementKickOutcome;
        }
        if (terminal.state === "succeeded") {
          const logged = await this.insertImplementKickLog(tx, input, "not-kickable", terminal.id, null);
          return {
            status: "rejected",
            code: "not-kickable",
            why: "No kick: implement already succeeded; a retry would open a second pull.",
            terminalId: terminal.id,
            newJobId: null,
            kickLogId: logged.id,
          } as ImplementKickOutcome;
        }
        if (terminal.resultReason !== "no-changes" && !isBlockedOnReason(terminal.resultReason)) {
          const logged = await this.insertImplementKickLog(tx, input, "not-kickable", terminal.id, null);
          return {
            status: "rejected",
            code: "not-kickable",
            why: `No kick: implement is ${terminal.state} (${terminal.resultReason ?? "no reason"}), only a no-changes or blocked-on row can be retried.`,
            terminalId: terminal.id,
            newJobId: null,
            kickLogId: logged.id,
          } as ImplementKickOutcome;
        }
        const inflight = asRows<{ id: unknown }>(
          await tx.unsafe(`SELECT id FROM review_jobs WHERE job_key = $1 AND state IN ('queued', 'leased') LIMIT 1`, [
            terminal.jobKey,
          ])
        );
        if (inflight.length > 0) {
          const logged = await this.insertImplementKickLog(tx, input, "conflict", terminal.id, null);
          return {
            status: "rejected",
            code: "conflict",
            why: `A job for ${terminal.jobKey} is already queued or leased; not a second queued row.`,
            terminalId: terminal.id,
            newJobId: null,
            kickLogId: logged.id,
          } as ImplementKickOutcome;
        }
        if (!terminal.payload) {
          const logged = await this.insertImplementKickLog(tx, input, "not-kickable", terminal.id, null);
          return {
            status: "rejected",
            code: "not-kickable",
            why: "No kick: terminal implement has no payload to retry.",
            terminalId: terminal.id,
            newJobId: null,
            kickLogId: logged.id,
          } as ImplementKickOutcome;
        }
        const latchRows = asRows<{ generation: unknown }>(
          await tx.unsafe(
            `SELECT generation FROM issue_skip_latches WHERE owner = $1 AND repo = $2 AND issue_number = $3`,
            [input.owner, input.repo, input.issueNumber]
          )
        );
        const generation = latchRows[0] ? num(latchRows[0].generation) : 0;
        const payload = { ...terminal.payload, generation };
        const inserted = asRows<ReviewJobRow>(
          await tx.unsafe(
            `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state, attempt)
             VALUES ($1, 'implement', $2, $3, 0, '', $4, $5::jsonb, $6, 'queued', 0)
             ON CONFLICT (job_key) WHERE state IN ('queued', 'leased')
             DO NOTHING
             RETURNING *`,
            [terminal.jobKey, terminal.owner, terminal.repo, input.issueNumber, payload, input.delivery]
          )
        );
        if (inserted.length === 0) {
          const logged = await this.insertImplementKickLog(tx, input, "conflict", terminal.id, null);
          return {
            status: "rejected",
            code: "conflict",
            why: `A job for ${terminal.jobKey} is already queued or leased; not a second queued row.`,
            terminalId: terminal.id,
            newJobId: null,
            kickLogId: logged.id,
          } as ImplementKickOutcome;
        }
        const job = inserted[0] ? mapRow(inserted[0]) : undefined;
        if (!job) throw new Error("failed to queue implement kick");
        // Clear the latch and insert the job in one transaction; the caller
        // updates the forge label afterwards. Never opens a pull request.
        await this.clearSitTx(tx, input.owner, input.repo, input.issueNumber);
        const logged = await this.insertImplementKickLog(tx, input, "ok", terminal.id, job.id);
        return {
          status: "ok",
          job,
          terminalId: terminal.id,
          deduped: false,
          kickLogId: logged.id,
        } as ImplementKickOutcome;
      });
    } catch (err) {
      if (isUniqueViolation(err) && input.idempotencyKey) {
        const rows = asRows<{
          id: unknown;
          idempotency_key: unknown;
          actor: unknown;
          owner: unknown;
          repo: unknown;
          number: unknown;
          commit: unknown;
          kick: unknown;
          result: unknown;
          terminal_job_id: unknown;
          new_job_id: unknown;
          created_at: unknown;
        }>(await this.sql.unsafe(`SELECT * FROM review_kicks WHERE idempotency_key = $1`, [input.idempotencyKey]));
        const prior = rows[0] ? this.mapKickRow(rows[0]) : undefined;
        if (prior) {
          if (
            implementIdempotencyMismatch(
              { owner: input.owner, repo: input.repo, issueNumber: input.issueNumber, kick: input.kick },
              prior
            )
          ) {
            return toMismatch(prior);
          }
          if (prior.result === "ok" && prior.newJobId != null) {
            const jobs = asRows<ReviewJobRow>(
              await this.sql.unsafe(`SELECT * FROM review_jobs WHERE id = $1`, [prior.newJobId])
            );
            if (jobs[0]) {
              return {
                status: "ok",
                job: mapRow(jobs[0]),
                terminalId: prior.terminalJobId ?? 0,
                deduped: true,
                kickLogId: prior.id,
              } as ImplementKickOutcome;
            }
          }
          const code =
            prior.result === "conflict"
              ? ("conflict" as const)
              : prior.result === "stale-kick"
                ? ("stale-kick" as const)
                : prior.result === "not-found"
                  ? ("not-found" as const)
                  : prior.result === "still-blocked"
                    ? ("still-blocked" as const)
                    : ("not-kickable" as const);
          return {
            status: "rejected",
            code,
            why: prior.result === "ok" ? "already kicked" : `already decided: ${prior.result}`,
            terminalId: prior.terminalJobId,
            newJobId: prior.newJobId,
            kickLogId: prior.id,
            deduped: true,
          } as ImplementKickOutcome;
        }
      }
      throw err;
    }
  }

  async stuckKick(input: StuckKickInput): Promise<StuckKickOutcome> {
    const toMismatch = (prior: KickLogRecord) => ({
      status: "rejected" as const,
      code: "bad-request" as const,
      why: `Idempotency key was already used for ${prior.owner}/${prior.repo}#${prior.number} @ ${prior.commit} with a different kick; use a fresh key for a different item.`,
      terminalId: null,
      newJobId: null,
      kickLogId: null,
    });
    const replayPrior = async (tx: SqlClient, prior: KickLogRecord): Promise<StuckKickOutcome> => {
      if (
        stuckIdempotencyMismatch(
          { owner: input.owner, repo: input.repo, issueNumber: input.issueNumber, kick: input.kick },
          prior
        )
      ) {
        return toMismatch(prior);
      }
      if (prior.result === "ok" && prior.newJobId != null) {
        const jobs = asRows<ReviewJobRow>(await tx.unsafe(`SELECT * FROM review_jobs WHERE id = $1`, [prior.newJobId]));
        if (jobs[0]) {
          return {
            status: "ok",
            job: mapRow(jobs[0]),
            terminalId: prior.terminalJobId ?? 0,
            deduped: true,
            kickLogId: prior.id,
          } as StuckKickOutcome;
        }
      }
      const code =
        prior.result === "conflict"
          ? ("conflict" as const)
          : prior.result === "stale-kick"
            ? ("stale-kick" as const)
            : prior.result === "not-found"
              ? ("not-found" as const)
              : ("not-kickable" as const);
      return {
        status: "rejected",
        code,
        why: prior.result === "ok" ? "already kicked" : `already decided: ${prior.result}`,
        terminalId: prior.terminalJobId,
        newJobId: prior.newJobId,
        kickLogId: prior.id,
        deduped: true,
      } as StuckKickOutcome;
    };
    try {
      return await this.sql.begin(async (tx) => {
        if (input.idempotencyKey) {
          const prior = await this.findKickByIdempotency(tx, input.idempotencyKey);
          if (prior) return replayPrior(tx, prior);
        }
        // Lock latch, then sit (the settlement's update order) before the
        // expected-latch fence so a concurrent reset cannot slip between.
        const latchRows = asRows<{ generation: unknown; skip_reason: unknown }>(
          await tx.unsafe(
            `SELECT generation, skip_reason FROM issue_skip_latches WHERE owner = $1 AND repo = $2 AND issue_number = $3 FOR UPDATE`,
            [input.owner, input.repo, input.issueNumber]
          )
        );
        const skipReason = latchRows[0] ? strOrNull(latchRows[0].skip_reason) : null;
        const currentGeneration = latchRows[0] ? num(latchRows[0].generation) : 0;
        if (input.expectedGeneration !== undefined && currentGeneration !== input.expectedGeneration) {
          const logged = await this.insertImplementKickLog(tx, input, "stale-kick", null, null);
          return {
            status: "rejected",
            code: "stale-kick",
            why: "Kick is stale: the latch changed since confirmation; refresh and confirm again.",
            terminalId: null,
            newJobId: null,
            kickLogId: logged.id,
          } as StuckKickOutcome;
        }
        const sitRows = asRows<{ reason: unknown }>(
          await tx.unsafe(`SELECT reason FROM router_sits WHERE owner = $1 AND repo = $2 AND number = $3 FOR UPDATE`, [
            input.owner,
            input.repo,
            input.issueNumber,
          ])
        );
        if (!sitRows[0]) {
          const logged = await this.insertImplementKickLog(tx, input, "not-found", null, null);
          return {
            status: "rejected",
            code: "not-found",
            why: `No sitting row for ${input.owner}/${input.repo}#${input.issueNumber}.`,
            terminalId: null,
            newJobId: null,
            kickLogId: logged.id,
          } as StuckKickOutcome;
        }
        if (str(sitRows[0].reason) !== "implement-latch") {
          const logged = await this.insertImplementKickLog(tx, input, "stale-kick", null, null);
          return {
            status: "rejected",
            code: "stale-kick",
            why: `Kick id does not match the item's current reason (expected ${JSON.stringify(str(sitRows[0].reason))}).`,
            terminalId: null,
            newJobId: null,
            kickLogId: logged.id,
          } as StuckKickOutcome;
        }
        if (!STUCK_KICK_ALIASES.has(input.kick.trim())) {
          const logged = await this.insertImplementKickLog(tx, input, "stale-kick", null, null);
          return {
            status: "rejected",
            code: "stale-kick",
            why: `Kick id does not match the item's current reason (expected "stuck").`,
            terminalId: null,
            newJobId: null,
            kickLogId: logged.id,
          } as StuckKickOutcome;
        }
        if (!parseSkipWhy(skipReason).latches) {
          const logged = await this.insertImplementKickLog(tx, input, "not-kickable", null, null);
          return {
            status: "rejected",
            code: "not-kickable",
            why: "No kick: no stuck latch for this issue; sitting on purpose until the owning job finishes.",
            terminalId: null,
            newJobId: null,
            kickLogId: logged.id,
          } as StuckKickOutcome;
        }
        const feedbackReset = stuckKickTargetModule.isRoundCapFeedbackReset(skipReason);
        const staleWhy = stuckKickTargetModule.feedbackResetStaleWhy(
          input,
          latchRows[0] ? num(latchRows[0].generation) : 0,
          skipReason
        );
        if (staleWhy) {
          const logged = await this.insertImplementKickLog(tx, input, "stale-kick", null, null);
          return {
            status: "rejected",
            code: "stale-kick",
            why: staleWhy,
            terminalId: null,
            newJobId: null,
            kickLogId: logged.id,
          } as StuckKickOutcome;
        }
        const terminals = asRows<ReviewJobRow>(
          await tx.unsafe(
            `SELECT * FROM review_jobs
             WHERE owner = $1 AND repo = $2 AND issue_number = $3 AND kind = ANY($4::text[])
               AND state IN ('succeeded', 'skipped', 'failed')
             ORDER BY id DESC
             LIMIT 1`,
            [input.owner, input.repo, input.issueNumber, pgTextArrayLiteral([...WORKER_JOB_KINDS])]
          )
        );
        const terminal = terminals[0] ? mapRow(terminals[0]) : undefined;
        const target = stuckKickTargetModule.resolveStuckKickTarget({
          issueNumber: input.issueNumber,
          headSha: input.headSha,
          closerPrNumber: input.closerPrNumber,
          syntheticPayload: input.syntheticPayload,
          terminalReviewJobId: input.terminalReviewJobId,
          feedbackReset,
          terminal,
        });
        if (!target.ok) {
          const logged = await this.insertImplementKickLog(tx, input, target.code, target.terminalId, null);
          return {
            status: "rejected",
            code: target.code,
            why: stuckKickTargetModule.stuckKickTargetRejectWhy(target, input.owner, input.repo, input.issueNumber),
            terminalId: target.terminalId,
            newJobId: null,
            kickLogId: logged.id,
          } as StuckKickOutcome;
        }
        const { closer, headSha, payload: basePayload, terminalId: terminalLogId } = target;
        const inflight = asRows<{ id: unknown }>(
          await tx.unsafe(
            `SELECT id FROM review_jobs
             WHERE owner = $1 AND repo = $2 AND issue_number = $3 AND kind = ANY($4::text[])
               AND state IN ('queued', 'leased')
             LIMIT 1`,
            [input.owner, input.repo, input.issueNumber, pgTextArrayLiteral([...WORKER_JOB_KINDS])]
          )
        );
        if (inflight.length > 0) {
          const logged = await this.insertImplementKickLog(tx, input, "conflict", terminalLogId, null);
          return {
            status: "rejected",
            code: "conflict",
            why: `A job for ${input.owner}/${input.repo}#${input.issueNumber} is already queued or leased; not a second queued row.`,
            terminalId: terminalLogId,
            newJobId: null,
            kickLogId: logged.id,
          } as StuckKickOutcome;
        }
        if (feedbackReset && (await stuckKickTargetModule.pgReviewInflight(tx, input.owner, input.repo, closer))) {
          const logged = await this.insertImplementKickLog(tx, input, "conflict", terminalLogId, null);
          return {
            status: "rejected",
            code: "conflict",
            why: `A review for ${input.owner}/${input.repo}#${closer} is already queued or leased; not resetting the latch.`,
            terminalId: terminalLogId,
            newJobId: null,
            kickLogId: logged.id,
          } as StuckKickOutcome;
        }
        const kind = stuckKickJobKind(input, skipReason);
        const key = `${kind}:${input.owner}/${input.repo}#${closer}:${headSha}`;
        // Clear the latch and insert the job in one transaction; the sit
        // goes away because this enqueue landed. Conflict-capped latches
        // (and unmergeable pulls) queue conflict resolution instead of a
        // follow-up that would skip with `no unhandled feedback`. The latch
        // mutates only after the insert succeeds, so a job_key conflict
        // leaves the latch and sit untouched.
        const nextGeneration = (latchRows[0] ? num(latchRows[0].generation) : 0) + 1;
        const payload = { ...basePayload, generation: nextGeneration };
        const inserted = asRows<ReviewJobRow>(
          await tx.unsafe(
            `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state, attempt)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, 'queued', 0)
             ON CONFLICT (job_key) WHERE state IN ('queued', 'leased')
             DO NOTHING
             RETURNING *`,
            [key, kind, input.owner, input.repo, closer, headSha, input.issueNumber, payload, input.delivery]
          )
        );
        if (inserted.length === 0) {
          const logged = await this.insertImplementKickLog(tx, input, "conflict", terminalLogId, null);
          return {
            status: "rejected",
            code: "conflict",
            why: `A job for ${key} is already queued or leased; not a second queued row.`,
            terminalId: terminalLogId,
            newJobId: null,
            kickLogId: logged.id,
          } as StuckKickOutcome;
        }
        const job = inserted[0] ? mapRow(inserted[0]) : undefined;
        if (!job) throw new Error("failed to queue stuck kick");
        await tx.unsafe(
          `INSERT INTO issue_skip_latches (owner, repo, issue_number, generation, skip_reason, updated_at)
           VALUES ($1, $2, $3, $4, NULL, NOW())
           ON CONFLICT (owner, repo, issue_number)
           DO UPDATE SET generation = issue_skip_latches.generation + 1, skip_reason = NULL,
             followup = '{}'::jsonb, conflict = '{}'::jsonb, ci = '{}'::jsonb, stuck = '{}'::jsonb,
             updated_at = NOW()`,
          [input.owner, input.repo, input.issueNumber, nextGeneration]
        );
        await this.clearSitTx(tx, input.owner, input.repo, input.issueNumber);
        const logged = await this.insertImplementKickLog(tx, input, "ok", terminalLogId, job.id);
        return {
          status: "ok",
          job,
          terminalId: terminalLogId ?? 0,
          deduped: false,
          kickLogId: logged.id,
        } as StuckKickOutcome;
      });
    } catch (err) {
      if (isUniqueViolation(err) && input.idempotencyKey) {
        const rows = asRows<{
          id: unknown;
          idempotency_key: unknown;
          actor: unknown;
          owner: unknown;
          repo: unknown;
          number: unknown;
          commit: unknown;
          kick: unknown;
          result: unknown;
          terminal_job_id: unknown;
          new_job_id: unknown;
          created_at: unknown;
        }>(await this.sql.unsafe(`SELECT * FROM review_kicks WHERE idempotency_key = $1`, [input.idempotencyKey]));
        const prior = rows[0] ? this.mapKickRow(rows[0]) : undefined;
        if (prior) {
          if (
            stuckIdempotencyMismatch(
              { owner: input.owner, repo: input.repo, issueNumber: input.issueNumber, kick: input.kick },
              prior
            )
          ) {
            return toMismatch(prior);
          }
          if (prior.result === "ok" && prior.newJobId != null) {
            const jobs = asRows<ReviewJobRow>(
              await this.sql.unsafe(`SELECT * FROM review_jobs WHERE id = $1`, [prior.newJobId])
            );
            if (jobs[0]) {
              return {
                status: "ok",
                job: mapRow(jobs[0]),
                terminalId: prior.terminalJobId ?? 0,
                deduped: true,
                kickLogId: prior.id,
              } as StuckKickOutcome;
            }
          }
          const code =
            prior.result === "conflict"
              ? ("conflict" as const)
              : prior.result === "stale-kick"
                ? ("stale-kick" as const)
                : prior.result === "not-found"
                  ? ("not-found" as const)
                  : ("not-kickable" as const);
          return {
            status: "rejected",
            code,
            why: prior.result === "ok" ? "already kicked" : `already decided: ${prior.result}`,
            terminalId: prior.terminalJobId,
            newJobId: prior.newJobId,
            kickLogId: prior.id,
            deduped: true,
          } as StuckKickOutcome;
        }
      }
      throw err;
    }
  }

  async listKickLog(limit = 100): Promise<KickLogRecord[]> {
    const cap = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 100;
    const rows = asRows<{
      id: unknown;
      idempotency_key: unknown;
      actor: unknown;
      owner: unknown;
      repo: unknown;
      number: unknown;
      commit: unknown;
      kick: unknown;
      result: unknown;
      terminal_job_id: unknown;
      new_job_id: unknown;
      created_at: unknown;
    }>(await this.sql.unsafe(`SELECT * FROM review_kicks ORDER BY id DESC LIMIT $1`, [cap]));
    return rows.map((row) => this.mapKickRow(row));
  }

  async getKickByIdempotencyKey(key: string): Promise<KickLogRecord | undefined> {
    if (!key) return undefined;
    const rows = asRows<{
      id: unknown;
      idempotency_key: unknown;
      actor: unknown;
      owner: unknown;
      repo: unknown;
      number: unknown;
      commit: unknown;
      kick: unknown;
      result: unknown;
      terminal_job_id: unknown;
      new_job_id: unknown;
      created_at: unknown;
    }>(await this.sql.unsafe(`SELECT * FROM review_kicks WHERE idempotency_key = $1`, [key]));
    return rows[0] ? this.mapKickRow(rows[0]) : undefined;
  }

  async recordReopenKick(input: RecordReopenKickInput): Promise<KickLogRecord> {
    const rows = asRows<{
      id: unknown;
      idempotency_key: unknown;
      actor: unknown;
      owner: unknown;
      repo: unknown;
      number: unknown;
      commit: unknown;
      kick: unknown;
      result: unknown;
      terminal_job_id: unknown;
      new_job_id: unknown;
      created_at: unknown;
    }>(
      await this.sql.unsafe(
        `INSERT INTO review_kicks (idempotency_key, actor, owner, repo, number, commit, kick, result, terminal_job_id, new_job_id)
         VALUES (NULLIF($1, ''), $2, $3, $4, $5, $6, $7, $8, NULL, NULL)
         RETURNING *`,
        [
          input.idempotencyKey,
          input.actor,
          input.owner,
          input.repo,
          input.number,
          input.commit,
          input.kick,
          input.result,
        ]
      )
    );
    const row = rows[0];
    if (!row) throw new Error("failed to record kick");
    return this.mapKickRow(row);
  }

  async recordImplementKick(input: RecordImplementKickInput): Promise<KickLogRecord> {
    const rows = asRows<{
      id: unknown;
      idempotency_key: unknown;
      actor: unknown;
      owner: unknown;
      repo: unknown;
      number: unknown;
      commit: unknown;
      kick: unknown;
      result: unknown;
      terminal_job_id: unknown;
      new_job_id: unknown;
      created_at: unknown;
    }>(
      await this.sql.unsafe(
        `INSERT INTO review_kicks (idempotency_key, actor, owner, repo, number, commit, kick, result, terminal_job_id, new_job_id)
         VALUES (NULLIF($1, ''), $2, $3, $4, $5, '', $6, $7, $8, $9)
         RETURNING *`,
        [
          input.idempotencyKey,
          input.actor,
          input.owner,
          input.repo,
          input.issueNumber,
          input.kick,
          input.result,
          input.terminalJobId,
          input.newJobId,
        ]
      )
    );
    const row = rows[0];
    if (!row) throw new Error("failed to record kick");
    return this.mapKickRow(row);
  }

  private parseSharedRows(
    rows: Array<{ pr_number: unknown; result_json: unknown; head_sha: unknown; updated_at: unknown }>
  ): import("./shared_failure.ts").SharedFailureLedgerEntry[] {
    const out: import("./shared_failure.ts").SharedFailureLedgerEntry[] = [];
    for (const row of rows) {
      const rec = asJsonObject(row.result_json)?.sharedFailures;
      if (!Array.isArray(rec)) continue;
      for (const entry of rec) {
        if (!entry || typeof entry !== "object") continue;
        const e = entry as {
          check?: unknown;
          fingerprint?: unknown;
          waiterFor?: unknown;
          updatedAt?: unknown;
          headSha?: unknown;
        };
        if (typeof e.check !== "string" || typeof e.fingerprint !== "string") continue;
        const updatedAt = typeof e.updatedAt === "number" ? e.updatedAt : epoch(row.updated_at);
        if (updatedAt == null) continue;
        out.push({
          prNumber: num(row.pr_number),
          check: e.check,
          fingerprint: e.fingerprint,
          ...(typeof e.waiterFor === "number" ? { waiterFor: e.waiterFor } : {}),
          updatedAt,
          ...(typeof e.headSha === "string" ? { headSha: e.headSha } : { headSha: str(row.head_sha) }),
        });
      }
    }
    return out;
  }

  async listSharedFailures(
    owner: string,
    repo: string,
    sinceMs: number,
    nowMs = Date.now()
  ): Promise<import("./shared_failure.ts").SharedFailureLedgerEntry[]> {
    try {
      const rows = asRows<{ pr_number: unknown; result_json: unknown; head_sha: unknown; updated_at: unknown }>(
        await this.sql.unsafe(
          `SELECT pr_number, result_json, head_sha, updated_at FROM review_jobs
           WHERE owner = $1 AND repo = $2 AND kind = 'follow-up' AND result_json IS NOT NULL
             AND result_json ? 'sharedFailures'
             AND updated_at >= $3::timestamptz AND updated_at <= $4::timestamptz`,
          [owner, repo, new Date(sinceMs).toISOString(), new Date(nowMs).toISOString()]
        )
      );
      return this.parseSharedRows(rows);
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async recordSharedFailures(
    owner: string,
    repo: string,
    prNumber: number,
    headSha: string | undefined,
    entries: Array<{ check: string; fingerprint: string; waiterFor?: number | null }>,
    nowMs = Date.now()
  ): Promise<void> {
    try {
      await this.sql.begin(async (tx) => {
        const rows = asRows<{ id: unknown; result_json: unknown }>(
          await tx.unsafe(
            `SELECT id, result_json FROM review_jobs
             WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND kind = 'follow-up'
             ORDER BY id DESC LIMIT 1 FOR UPDATE`,
            [owner, repo, prNumber]
          )
        );
        const timestamp = nowMs;
        const mergeInto = (prev: unknown): Record<string, unknown> => {
          const base: Record<string, unknown> = {
            version: 1,
            state: "incomplete",
            findings: [],
            counts: { bug: 0, risk: 0, question: 0, suggestion: 0 },
            ...asJsonObject(prev),
          };
          const list = Array.isArray((base as { sharedFailures?: unknown }).sharedFailures)
            ? [...(base as { sharedFailures: unknown[] }).sharedFailures]
            : [];
          for (const entry of entries) {
            const record = {
              check: entry.check,
              fingerprint: entry.fingerprint,
              ...(entry.waiterFor != null ? { waiterFor: entry.waiterFor } : {}),
              updatedAt: timestamp,
              ...(headSha !== undefined ? { headSha } : {}),
            };
            const idx = list.findIndex(
              (item) =>
                item !== null &&
                typeof item === "object" &&
                (item as { check?: unknown }).check === entry.check &&
                (item as { fingerprint?: unknown }).fingerprint === entry.fingerprint
            );
            if (idx >= 0) list[idx] = record;
            else list.push(record);
          }
          return { ...base, sharedFailures: list };
        };
        if (rows[0]) {
          const merged = mergeInto(rows[0].result_json);
          await tx.unsafe(`UPDATE review_jobs SET result_json = $2::jsonb, updated_at = NOW() WHERE id = $1`, [
            num(rows[0].id),
            merged,
          ]);
          return;
        }
        // No follow-up row yet (election before the first job row exists):
        // insert a marker row so the fingerprint is still in `result_json`.
        // `kind` must be 'follow-up': every shared-failure read filters on it.
        const merged = mergeInto(null);
        await tx.unsafe(
          `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, delivery, state, attempt, result_json)
           VALUES ($1, 'follow-up', $2, $3, $4, $5, $6, 'skipped', 0, $7::jsonb)
           ON CONFLICT DO NOTHING`,
          [
            `shared-failure:${owner}/${repo}#${prNumber}:${headSha ?? "head"}`,
            owner,
            repo,
            prNumber,
            headSha ?? "",
            `shared-failure-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`,
            merged,
          ]
        );
      });
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async electSharedFailure(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    headSha?: string;
    check: string;
    fingerprint: string;
    nowMs?: number;
    isOpen: (prNumber: number) => boolean | Promise<boolean>;
    isLivePush: (prNumber: number) => boolean | Promise<boolean>;
    isMerged?: (prNumber: number) => boolean | Promise<boolean>;
  }): Promise<{ role: "first" } | { role: "waiter"; firstPr: number }> {
    const nowMs = opts.nowMs ?? Date.now();
    const { SHARED_FAILURE_WINDOW_MS, sharedFailureLockKey } = await import("./shared_failure.ts");
    const lockKey = sharedFailureLockKey(opts.owner, opts.repo, `${opts.fingerprint}:${opts.check}`);
    try {
      return await this.sql.begin(async (tx) => {
        await tx.unsafe(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [lockKey]);
        const sinceMs = nowMs - SHARED_FAILURE_WINDOW_MS;
        const rows = asRows<{ pr_number: unknown; result_json: unknown; head_sha: unknown; updated_at: unknown }>(
          await tx.unsafe(
            `SELECT pr_number, result_json, head_sha, updated_at FROM review_jobs
             WHERE owner = $1 AND repo = $2 AND kind = 'follow-up' AND result_json IS NOT NULL
               AND result_json ? 'sharedFailures'
               AND updated_at >= $3::timestamptz
             ORDER BY updated_at ASC, pr_number ASC
             FOR UPDATE`,
            [opts.owner, opts.repo, new Date(sinceMs).toISOString()]
          )
        );
        const entries = this.parseSharedRows(rows).filter(
          (entry) => entry.check === opts.check && entry.fingerprint === opts.fingerprint
        );
        const sorted = [...entries].sort((a, b) => a.updatedAt - b.updatedAt || a.prNumber - b.prNumber);
        let found: number | undefined;
        for (const entry of sorted) {
          if (entry.prNumber === opts.prNumber) continue;
          const first = entry.waiterFor ?? entry.prNumber;
          if (first === opts.prNumber) continue;
          if (opts.isMerged && (await opts.isMerged(first))) continue;
          if (!(await opts.isOpen(first))) continue;
          if (!(await opts.isLivePush(first))) continue;
          found = first;
          break;
        }
        const timestamp = nowMs;
        const record = (waiterFor: number | null) => ({
          check: opts.check,
          fingerprint: opts.fingerprint,
          ...(waiterFor != null ? { waiterFor } : {}),
          updatedAt: timestamp,
          ...(opts.headSha !== undefined ? { headSha: opts.headSha } : {}),
        });
        const existing = asRows<{ id: unknown; result_json: unknown }>(
          await tx.unsafe(
            `SELECT id, result_json FROM review_jobs
             WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND kind = 'follow-up'
             ORDER BY id DESC LIMIT 1 FOR UPDATE`,
            [opts.owner, opts.repo, opts.prNumber]
          )
        );
        const mergeInto = (prev: unknown, waiterFor: number | null): Record<string, unknown> => {
          const base: Record<string, unknown> = {
            version: 1,
            state: "incomplete",
            findings: [],
            counts: { bug: 0, risk: 0, question: 0, suggestion: 0 },
            ...asJsonObject(prev),
          };
          const list = Array.isArray((base as { sharedFailures?: unknown }).sharedFailures)
            ? [...(base as { sharedFailures: unknown[] }).sharedFailures]
            : [];
          const next = record(waiterFor);
          const idx = list.findIndex(
            (item) =>
              item !== null &&
              typeof item === "object" &&
              (item as { check?: unknown }).check === opts.check &&
              (item as { fingerprint?: unknown }).fingerprint === opts.fingerprint
          );
          if (idx >= 0) list[idx] = next;
          else list.push(next);
          return { ...base, sharedFailures: list };
        };
        if (existing[0]) {
          const merged = mergeInto(existing[0].result_json, found ?? null);
          await tx.unsafe(`UPDATE review_jobs SET result_json = $2::jsonb, updated_at = NOW() WHERE id = $1`, [
            num(existing[0].id),
            merged,
          ]);
        } else {
          const merged = mergeInto(null, found ?? null);
          await tx.unsafe(
            `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, delivery, state, attempt, result_json)
             VALUES ($1, 'follow-up', $2, $3, $4, $5, $6, 'skipped', 0, $7::jsonb)
             ON CONFLICT DO NOTHING`,
            [
              `shared-failure:${opts.owner}/${opts.repo}#${opts.prNumber}:${opts.headSha ?? "head"}`,
              opts.owner,
              opts.repo,
              opts.prNumber,
              opts.headSha ?? "",
              `shared-failure-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`,
              merged,
            ]
          );
        }
        if (found !== undefined) return { role: "waiter", firstPr: found };
        return { role: "first" };
      });
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async listWaitersForFirst(
    owner: string,
    repo: string,
    firstPr: number,
    isOpen: (prNumber: number) => boolean | Promise<boolean>
  ): Promise<number[]> {
    try {
      const rows = asRows<{ pr_number: unknown; result_json: unknown; head_sha: unknown; updated_at: unknown }>(
        await this.sql.unsafe(
          `SELECT pr_number, result_json, head_sha, updated_at FROM review_jobs
           WHERE owner = $1 AND repo = $2 AND kind = 'follow-up' AND result_json IS NOT NULL
             AND result_json ? 'sharedFailures'`,
          [owner, repo]
        )
      );
      const entries = this.parseSharedRows(rows);
      const { waitersForFirst } = await import("./shared_failure.ts");
      const openCache = new Map<number, boolean>();
      const checkOpen = async (pr: number) => {
        if (!openCache.has(pr)) openCache.set(pr, Boolean(await isOpen(pr)));
        return openCache.get(pr) as boolean;
      };
      const candidates = waitersForFirst(entries, firstPr, (pr) => openCache.get(pr) ?? true);
      void candidates;
      const out = new Set<number>();
      for (const entry of entries) {
        if (entry.waiterFor !== firstPr) continue;
        if (!(await checkOpen(entry.prNumber))) continue;
        out.add(entry.prNumber);
      }
      return [...out].sort((a, b) => a - b);
    } catch (err) {
      wrapSqlError(err);
    }
  }
}

export async function createPgReviewJobStore(
  databaseUrl: string,
  opts?: { migrate?: boolean; max?: number }
): Promise<PgReviewJobStore> {
  const store = new PgReviewJobStore(
    createBunSqlClient(databaseUrl, opts?.max != null ? { max: opts.max } : undefined)
  );
  try {
    if (opts?.migrate === false) {
      await store.assertSchema();
    } else {
      await store.migrate();
    }
  } catch (err) {
    await store.close();
    throw err;
  }
  return store;
}

/** Job-mode opener: never migrates, fails clearly when the router has not migrated yet. */
export async function openPgReviewJobStoreForJob(
  databaseUrl: string,
  opts?: { max?: number }
): Promise<PgReviewJobStore> {
  return createPgReviewJobStore(databaseUrl, { migrate: false, ...(opts?.max != null ? { max: opts.max } : {}) });
}

/** One process per ledger row sets `JUMI_JOB_MODE=1` so pod start never takes a migration table lock. */
export function isJobMode(env: Record<string, string | undefined> = process.env): boolean {
  return env.JUMI_JOB_MODE === "1";
}

export async function renderQueueMetrics(
  store: ReviewJobStore,
  now = new Date(),
  opts?: {
    limit?: number | null;
    quotaLimits?: import("./subscription_quota.ts").QuotaPercentLimits;
    apiKeyUsdCap?: number | null;
  }
): Promise<string> {
  const counts = await store.countByKindState();
  const ages = await store.oldestQueuedAgeSeconds(now);
  const lines = ["# HELP jumi_review_jobs Number of jobs by state and kind", "# TYPE jumi_review_jobs gauge"];
  for (const kind of JOB_KINDS) {
    for (const state of REVIEW_JOB_STATES) {
      lines.push(`jumi_review_jobs{state="${state}",kind="${kind}"} ${counts[kind][state]}`);
    }
  }
  lines.push(
    "# HELP jumi_review_jobs_oldest_queued_age_seconds Age in seconds of the oldest queued job by kind; worker rows waiting for a live job on the same issue are excluded"
  );
  lines.push("# TYPE jumi_review_jobs_oldest_queued_age_seconds gauge");
  for (const kind of JOB_KINDS) {
    lines.push(`jumi_review_jobs_oldest_queued_age_seconds{kind="${kind}"} ${ages[kind]}`);
  }
  let pendingSkips = 0;
  let waiting = 0;
  try {
    pendingSkips = await store.countCiPendingSkips();
  } catch {
    pendingSkips = 0;
  }
  try {
    waiting = await store.countCiWaiting(now);
  } catch {
    waiting = 0;
  }
  lines.push("# HELP jumi_review_ci_pending_skips_total Skip-only review Jobs that exited `skipped: CI still pending`");
  lines.push("# TYPE jumi_review_ci_pending_skips_total counter");
  lines.push(`jumi_review_ci_pending_skips_total ${pendingSkips}`);
  lines.push(
    "# HELP jumi_review_ci_waiting_queued Reviews parked at a router wait (CI, merge conflict, strict refresh), not dispatchable"
  );
  lines.push("# TYPE jumi_review_ci_waiting_queued gauge");
  lines.push(`jumi_review_ci_waiting_queued ${waiting}`);
  const quotaMetrics = await quotaLedger.renderQuotaRestMetrics(
    store,
    now,
    opts?.quotaLimits ? { limits: opts.quotaLimits } : {}
  );
  const apiKeySpend = await store.getApiKeyMonthlySpend(now);
  const apiKeyCap = opts?.apiKeyUsdCap !== undefined ? opts.apiKeyUsdCap : resolveApiKeyUsdCap({}, process.env);
  const apiKeyView = buildApiKeySpendView({
    monthStartMs: apiKeySpend.monthStartMs,
    spentUsd: apiKeySpend.spentUsd,
    capUsd: apiKeyCap,
  });
  const apiKeyMetrics = renderApiKeySpendMetrics({
    monthSpendUsd: apiKeyView.monthSpendUsd,
    capUsd: apiKeyView.capUsd,
    resting: apiKeyView.resting,
  });
  return `${lines.join("\n")}\n${await modelRunLimit.renderModelRunMetrics(store, now, opts)}${apiKeyMetrics}${quotaMetrics}`;
}
