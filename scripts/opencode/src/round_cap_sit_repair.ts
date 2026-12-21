import { isBoardCandidateClosed } from "./board_recovery_closure.ts";
import type { IssueSkipLatch, ReviewJobRecord } from "./review_jobs.ts";
import { TOO_MANY_FOLLOWUP_ROUNDS_REASON } from "./skip_why_texts.ts";
import type { SqlClient } from "./sql_client.ts";
import { asRows } from "./worker_pr_close.ts";

/**
 * Atomic board-read repair of one missing round-cap `implement-latch` sit.
 *
 * The board lists latched issues, then repairs each missing sit later. Both
 * the memory store (under its lock) and Postgres (in one transaction) verify
 * the listed generation and cap reason, recheck idle/open state, and insert
 * only when no case-insensitive sit exists, so a concurrent kick, reset, or
 * stronger wait (`no-changes`) is never overwritten by a stale board read.
 */

export interface RoundCapSitRepairInput {
  owner: string;
  repo: string;
  issueNumber: number;
  generation: number;
  skipReason: string;
}

interface MemoryRepairStore {
  rows: ReviewJobRecord[];
  issueSkipLatches: Map<string, IssueSkipLatch>;
  sits: {
    remember(owner: string, repo: string, number: number, reason: "implement-latch"): Promise<void>;
    rememberIfAbsent?(owner: string, repo: string, number: number, reason: "implement-latch"): Promise<boolean>;
    isPullClosed?(owner: string, repo: string, number: number): Promise<boolean>;
    get(owner: string, repo: string, number: number): Promise<{ reason: string } | undefined>;
  };
  locked<T>(fn: () => T | Promise<T>): Promise<T>;
}

function memoryIssueBusy(rows: readonly ReviewJobRecord[], owner: string, repo: string, issueNumber: number): boolean {
  const ownerKey = owner.toLowerCase();
  const repoKey = repo.toLowerCase();
  return rows.some((row) => {
    if (row.state !== "queued" && row.state !== "leased") return false;
    if (row.owner.toLowerCase() !== ownerKey || row.repo.toLowerCase() !== repoKey) return false;
    const number =
      row.kind === "review"
        ? row.prNumber
        : typeof row.issueNumber === "number" && row.issueNumber !== 0
          ? row.issueNumber
          : row.prNumber;
    return number === issueNumber;
  });
}

export async function memoryRepairRoundCapSit(store: unknown, input: RoundCapSitRepairInput): Promise<boolean> {
  if (input.skipReason !== TOO_MANY_FOLLOWUP_ROUNDS_REASON) return false;
  const internals = store as MemoryRepairStore;
  return internals.locked(async () => {
    const latch = internals.issueSkipLatches.get(`${input.owner}/${input.repo}#${input.issueNumber}`);
    if (!latch || latch.generation !== input.generation || latch.skipReason !== input.skipReason) return false;
    if (latch.skipReason !== TOO_MANY_FOLLOWUP_ROUNDS_REASON) return false;
    if (memoryIssueBusy(internals.rows, input.owner, input.repo, input.issueNumber)) return false;
    if (await isBoardCandidateClosed(internals.sits, undefined, input.owner, input.repo, input.issueNumber)) {
      return false;
    }
    if (await internals.sits.get(input.owner, input.repo, input.issueNumber)) return false;
    if (typeof internals.sits.rememberIfAbsent === "function") {
      return await internals.sits.rememberIfAbsent(input.owner, input.repo, input.issueNumber, "implement-latch");
    }
    if (await internals.sits.get(input.owner, input.repo, input.issueNumber)) return false;
    await internals.sits.remember(input.owner, input.repo, input.issueNumber, "implement-latch");
    return true;
  });
}

export async function pgRepairRoundCapSit(sql: SqlClient, input: RoundCapSitRepairInput): Promise<boolean> {
  if (input.skipReason !== TOO_MANY_FOLLOWUP_ROUNDS_REASON) return false;
  return sql.begin(async (tx) => {
    const latchRows = asRows<{ generation: unknown; skip_reason: unknown }>(
      await tx.unsafe(
        `SELECT generation, skip_reason FROM issue_skip_latches WHERE owner = $1 AND repo = $2 AND issue_number = $3 FOR UPDATE`,
        [input.owner, input.repo, input.issueNumber]
      )
    );
    const latch = latchRows[0];
    if (!latch) return false;
    if (Number(latch.generation) !== input.generation) return false;
    const skipReason = latch.skip_reason == null ? null : String(latch.skip_reason);
    if (skipReason !== input.skipReason || skipReason !== TOO_MANY_FOLLOWUP_ROUNDS_REASON) return false;
    const busyRows = asRows<{ one: unknown }>(
      await tx.unsafe(
        `SELECT 1 AS one FROM review_jobs
         WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2)
           AND state IN ('queued', 'leased')
           AND (CASE WHEN kind = 'review' THEN pr_number
                     WHEN issue_number IS NOT NULL AND issue_number <> 0 THEN issue_number
                     ELSE pr_number END) = $3
         LIMIT 1`,
        [input.owner, input.repo, input.issueNumber]
      )
    );
    if (busyRows.length > 0) return false;
    const closed = await isBoardCandidateClosed(
      {
        sql: tx,
        isPullClosed: async (owner: string, repo: string, number: number): Promise<boolean> => {
          const rows = asRows<{ one: unknown }>(
            await tx.unsafe(
              `SELECT 1 AS one FROM closed_pulls WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3 LIMIT 1`,
              [owner, repo, number]
            )
          );
          return rows.length > 0;
        },
      },
      undefined,
      input.owner,
      input.repo,
      input.issueNumber
    );
    if (closed) return false;
    const inserted = asRows<{ one: unknown }>(
      await tx.unsafe(
        `INSERT INTO router_sits (owner, repo, number, reason, decided_at, updated_at)
         SELECT $1::text, $2::text, $3::integer, $4::text, NOW(), NOW()
         WHERE NOT EXISTS (
           SELECT 1 FROM router_sits WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3
         )
         ON CONFLICT (owner, repo, number) DO NOTHING
         RETURNING 1 AS one`,
        [input.owner, input.repo, input.issueNumber, "implement-latch"]
      )
    );
    return inserted.length > 0;
  });
}
