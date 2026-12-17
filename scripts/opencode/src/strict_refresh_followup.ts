import { type FollowUpWakeCauseStore, payloadGenerationOf } from "./followup_wake_causes.ts";
import type { SqlClient } from "./sql_client.ts";
import { asRows, num, pgPayloadGeneration, str, WAKE_PARK_OBSOLETE_HEAD } from "./worker_pr_close.ts";

interface StrictRefreshAdmissionTarget {
  owner: string;
  repo: string;
  prNumber: number | undefined;
  issueNumber: number;
  headSha: string | undefined;
  generation: number;
}

interface StoredFollowUpRowLike {
  owner: string;
  repo: string;
  prNumber: number;
  issueNumber: number | null;
  headSha: string | null;
  payload: unknown;
}

function followUpPayloadRecord(value: unknown): Record<string, unknown> | null {
  let parsed: unknown = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      parsed = null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

/** Whether a live or stored payload carries both strict-refresh merge-only flags. */
export function isStrictRefreshMergeOnlyPayload(payload: unknown): boolean {
  const rec = followUpPayloadRecord(payload);
  return rec?.strictRefresh === true && rec?.mergeOnly === true;
}

function storedFollowUpPayloadFacts(value: unknown): {
  mergeOnly: boolean;
  strictRefresh: boolean;
  generation: number;
} {
  const rec = followUpPayloadRecord(value);
  if (!rec) return { mergeOnly: false, strictRefresh: false, generation: 0 };
  return {
    mergeOnly: rec.mergeOnly === true,
    strictRefresh: rec.strictRefresh === true,
    generation: payloadGenerationOf(rec),
  };
}

function sameNonEmptyFollowUpHeadSha(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = (left ?? "").trim();
  const b = (right ?? "").trim();
  return a !== "" && b !== "" && a.toLowerCase() === b.toLowerCase();
}

/**
 * A strict refresh merge-only follow-up keeps a queued ordinary follow-up
 * for the same pull/work item/head/generation runnable (#1370). The
 * ordinary row is identified by its stored payload flags, so workflow-job
 * keys (Actions job id suffix) do not matter. Missing head identity or a
 * different generation never establishes a match.
 */
export function preservesOrdinaryFollowUpForStrictRefresh(opts: {
  strictMergeOnly: boolean;
  job: StrictRefreshAdmissionTarget;
  row: StoredFollowUpRowLike;
}): boolean {
  if (!opts.strictMergeOnly) return false;
  const { job, row } = opts;
  if (row.owner !== job.owner || row.repo !== job.repo) return false;
  if (job.prNumber === undefined || row.prNumber !== job.prNumber) return false;
  if (row.issueNumber == null || row.issueNumber !== job.issueNumber) return false;
  if (!sameNonEmptyFollowUpHeadSha(row.headSha, job.headSha)) return false;
  const stored = storedFollowUpPayloadFacts(row.payload);
  if (stored.mergeOnly || stored.strictRefresh) return false;
  return stored.generation === job.generation;
}

/**
 * Cancel every queued different-key follow-up for the PR except the
 * ordinary same-head rows preserved for an incoming strict refresh (when
 * `strictMergeOnly` is set). Runs inside the caller's enqueue transaction:
 * read/write errors propagate so the transaction rolls back with the
 * ordinary rows untouched.
 */
export async function cancelStrictRefreshSupersededFollowUpsPg(opts: {
  tx: SqlClient;
  wakeCauses: Pick<FollowUpWakeCauseStore, "parkPendingForKey">;
  kind: string;
  key: string;
  strictMergeOnly: boolean;
  job: StrictRefreshAdmissionTarget & { prNumber: number };
}): Promise<number> {
  const { tx, wakeCauses, kind, key, strictMergeOnly, job } = opts;
  const candidates = asRows<{
    id: unknown;
    job_key: unknown;
    owner: unknown;
    repo: unknown;
    pr_number: unknown;
    issue_number: unknown;
    head_sha: unknown;
    payload: unknown;
  }>(
    await tx.unsafe(
      `SELECT id, job_key, owner, repo, pr_number, issue_number, head_sha, payload
       FROM review_jobs
       WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND kind = $4 AND state = 'queued' AND job_key <> $5
       ORDER BY job_key ASC, id ASC
       FOR UPDATE`,
      [job.owner, job.repo, job.prNumber, kind, key]
    )
  );
  const superseded: Array<{ job_key: unknown; payload: unknown }> = [];
  for (const candidate of candidates) {
    const row: StoredFollowUpRowLike = {
      owner: str(candidate.owner),
      repo: str(candidate.repo),
      prNumber: candidate.pr_number == null ? 0 : num(candidate.pr_number),
      issueNumber: candidate.issue_number == null || candidate.issue_number === "" ? null : num(candidate.issue_number),
      headSha: str(candidate.head_sha),
      payload: candidate.payload,
    };
    if (
      preservesOrdinaryFollowUpForStrictRefresh({
        strictMergeOnly,
        job,
        row,
      })
    ) {
      continue;
    }
    const cancelled = asRows<{ job_key: unknown; payload: unknown }>(
      await tx.unsafe(
        `UPDATE review_jobs
         SET state = 'cancelled', updated_at = NOW()
         WHERE id = $1 AND owner = $2 AND repo = $3 AND pr_number = $4 AND kind = $5
           AND state = 'queued' AND job_key = $6
         RETURNING job_key, payload`,
        [num(candidate.id), job.owner, job.repo, job.prNumber, kind, str(candidate.job_key)]
      )
    );
    superseded.push(...cancelled);
  }
  const sorted = [...superseded].sort((a, b) => {
    const ka = str(a.job_key);
    const kb = str(b.job_key);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  for (const old of sorted) {
    await wakeCauses.parkPendingForKey(str(old.job_key), WAKE_PARK_OBSOLETE_HEAD, {
      generation: pgPayloadGeneration(old.payload) + 1,
      tx,
    });
  }
  return superseded.length;
}
