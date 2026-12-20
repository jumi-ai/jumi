import type { ServiceConfig } from "./config.ts";
import { pickupPolicyForForge } from "./github_webhook.ts";
import { enqueueFollowUpFromReview } from "./handover.ts";
import type { ReviewApi, ReviewResult } from "./review.ts";
import { parsePublishedReviewOutcome } from "./review_effective.ts";
import type { ReviewJobStore } from "./review_jobs.ts";
import { defaultForgeIdentity } from "./review_meta.ts";
import type { SqlClient } from "./sql_client.ts";
import { errorMessage } from "./util/error.ts";

interface PendingHandoverRow {
  reviewJobId: number;
  publishedStatus: string;
  createdAt: number;
}

function pendingStatuses(): ReadonlySet<string> {
  return new Set(["posted", "updated"]);
}

function getSql(store: ReviewJobStore): SqlClient | undefined {
  const sql = (store as unknown as { sql?: SqlClient }).sql;
  if (sql && typeof sql.unsafe === "function") return sql;
  return undefined;
}

function memoryPendings(store: ReviewJobStore): Map<number, PendingHandoverRow> {
  const holder = store as unknown as { __reviewHandoverPending?: Map<number, PendingHandoverRow> };
  // The one-shot proxy forwards property reads to its target, so the map is
  // shared between the proxy and the real store in the same process.
  if (!holder.__reviewHandoverPending) holder.__reviewHandoverPending = new Map();
  return holder.__reviewHandoverPending;
}

function asRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

/**
 * Record that the handover for a review job is still owed. Called before the
 * terminal transition so a crash after the verdict posts never loses the
 * obligation. Keyed idempotently by review job id: repeats keep the first
 * published status. Only `posted`/`updated` verdicts can hand over; anything
 * else is a no-op.
 *
 * No DDL here: the router migration (`PgReviewJobStore.migrate` under the
 * ledger lock) owns the `review_handover_pending` table, and the job-mode
 * schema check fails clearly when the router has not migrated yet.
 */
export async function recordPendingHandover(
  store: ReviewJobStore,
  reviewJobId: number,
  publishedStatus: ReviewResult["status"]
): Promise<void> {
  if (!pendingStatuses().has(publishedStatus)) return;
  const sql = getSql(store);
  if (sql) {
    await sql.unsafe(
      `INSERT INTO review_handover_pending (review_job_id, published_status)
       VALUES ($1, $2)
       ON CONFLICT (review_job_id) DO NOTHING`,
      [reviewJobId, publishedStatus]
    );
    return;
  }
  const pendings = memoryPendings(store);
  if (!pendings.has(reviewJobId)) {
    pendings.set(reviewJobId, { reviewJobId, publishedStatus, createdAt: Date.now() });
  }
}

/** Drop a pending handover once its follow-up (or hold settlement) completed. */
export async function clearPendingHandover(store: ReviewJobStore, reviewJobId: number): Promise<void> {
  const sql = getSql(store);
  if (sql) {
    await sql.unsafe(`DELETE FROM review_handover_pending WHERE review_job_id = $1`, [reviewJobId]);
    return;
  }
  memoryPendings(store).delete(reviewJobId);
}

async function listPendingHandovers(store: ReviewJobStore, limit = 100): Promise<PendingHandoverRow[]> {
  const cap = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 100;
  const sql = getSql(store);
  if (sql) {
    const rows = asRows<{ review_job_id: unknown; published_status: unknown; created_at: unknown }>(
      await sql.unsafe(
        `SELECT review_job_id, published_status, created_at FROM review_handover_pending ORDER BY review_job_id ASC LIMIT $1`,
        [cap]
      )
    );
    return rows.map((row) => ({
      reviewJobId: Number(row.review_job_id),
      publishedStatus: String(row.published_status),
      createdAt: Date.parse(String(row.created_at)),
    }));
  }
  return [...memoryPendings(store).values()].sort((a, b) => a.reviewJobId - b.reviewJobId).slice(0, cap);
}

/**
 * Blocking question authors for a handover decision: a saved outcome's
 * list is the effective list that produced the published verdict, so
 * neither an immediate nor a resumed handover re-decides eligibility
 * under changed deployment or owner/repository policy. Shared by
 * `handoverFollowUp` and `resumePendingHandoffs`. Without a saved outcome
 * the deployment fallback is only a baseline and the live union still
 * applies (`authoritative: false`). GitHub keeps the live union exactly
 * as before jumi#1382, so a saved outcome is never authoritative there
 * (Pi one-shot no longer saves one for GitHub rows; this also covers any
 * row persisted before that gate).
 */
export function savedEffectiveBlockingQuestionAuthors(
  row: { recoveryOutcome?: unknown } | null | undefined,
  fallback: readonly string[] | undefined,
  forgeKind?: string | null
): { blockingQuestionAuthors: readonly string[] | undefined; authoritative: boolean } {
  if ((forgeKind ?? "gitea").trim().toLowerCase() === "github") {
    return { blockingQuestionAuthors: fallback, authoritative: false };
  }
  const saved = parsePublishedReviewOutcome(row?.recoveryOutcome);
  if (!saved) return { blockingQuestionAuthors: fallback, authoritative: false };
  return { blockingQuestionAuthors: saved.blockingQuestionAuthors, authoritative: true };
}

/**
 * Finish owed handovers without spawning the reviewer or posting another
 * review. Only terminal review rows that can still hand over are drained:
 * queued/leased rows wait for the normal reclaim path to settle them first,
 * and cancelled rows can never hand over, so an orphan pending there is
 * dropped instead of drained. Every outcome that does not throw (a queued
 * follow-up or a settled hold/skip) clears the pending row, so repeated
 * resumption stays idempotent and no-follow-up cases produce none. Failures
 * keep the pending row for the next resumption.
 */
export async function resumePendingHandoffs(
  store: ReviewJobStore,
  api: ReviewApi,
  config: ServiceConfig,
  logger: (message: string) => void = console.log,
  limit = 50
): Promise<{ completed: number; failed: number }> {
  let pendings: PendingHandoverRow[];
  try {
    pendings = await listPendingHandovers(store, limit);
  } catch (err) {
    logger(`handoff resume list failed: ${errorMessage(err)}`);
    return { completed: 0, failed: 0 };
  }
  let completed = 0;
  let failed = 0;
  for (const pending of pendings) {
    try {
      const row = await store.get(pending.reviewJobId);
      if (!row) {
        await clearPendingHandover(store, pending.reviewJobId).catch(() => undefined);
        completed += 1;
        continue;
      }
      if (row.state === "queued" || row.state === "leased") continue;
      if (row.state === "cancelled") {
        // A cancel that landed after the verdict posted can leave an orphan
        // pending behind. The review will never hand over, so drop the
        // obligation instead of draining it.
        await clearPendingHandover(store, pending.reviewJobId).catch(() => undefined);
        completed += 1;
        continue;
      }
      if (row.kind !== "review") {
        await clearPendingHandover(store, pending.reviewJobId).catch(() => undefined);
        completed += 1;
        continue;
      }
      const published = { status: pending.publishedStatus } as ReviewResult;
      const savedAuthors = savedEffectiveBlockingQuestionAuthors(row, config.blockingQuestionAuthors, config.forge);
      const result = await enqueueFollowUpFromReview({
        store,
        api,
        row,
        ...pickupPolicyForForge(config.forge, config.botUsername),
        published,
        markdown: row.resultMarkdown,
        maxFollowupRounds: config.maxFollowupRounds,
        blockingQuestionAuthors: savedAuthors.blockingQuestionAuthors,
        blockingQuestionAuthorsEffective: savedAuthors.authoritative,
        handoverPath: "pending-replay",
        forgeKind: config.forge,
        logger,
        trust: {
          ...(config.webhookSecret ? { webhookSecret: config.webhookSecret } : {}),
          forgeIdentity: config.forgeIdentity ?? defaultForgeIdentity(config.giteaUrl, config.botUsername),
        },
      });
      await clearPendingHandover(store, pending.reviewJobId);
      completed += 1;
      if (result?.queued) logger(`handoff resume follow-up ${result.key}`);
    } catch (err) {
      failed += 1;
      logger(`handoff resume failed review=${pending.reviewJobId}: ${errorMessage(err)}`);
    }
  }
  return { completed, failed };
}
