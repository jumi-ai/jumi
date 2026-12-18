/**
 * Durable wake confirmation for follow-up CI holds.
 *
 * A hold is consumed only after the equivalent worker job or a pending or
 * promoted wake cause is durable in `review_jobs` or `follow_up_wake_causes`.
 */
import { resolveFollowUpWakeCauseId } from "./followup_wake_causes.ts";
import { errorMessage } from "./util/error.ts";

export type DurableWakeState = "job" | "cause" | "none" | "unavailable" | "unknown";

export interface DurableWakeTarget {
  jobKey: string;
  delivery: string;
  owner?: string;
  repo?: string;
  prNumber?: number;
  causeId?: string;
}

function asRows<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === "object" && Array.isArray((value as { rows?: unknown }).rows)) {
    return (value as { rows: T[] }).rows;
  }
  return [];
}

function field(row: unknown, key: string): unknown {
  if (!row || typeof row !== "object") return undefined;
  return (row as Record<string, unknown>)[key];
}

interface WakeCauseRowLike {
  state?: unknown;
}

interface WakeCauseReader {
  get?: (jobKey: string, causeId: string) => Promise<WakeCauseRowLike | undefined>;
}

interface RowReader {
  listRowsForNumber?: (
    owner: string,
    repo: string,
    number: number,
    limit?: number
  ) => Promise<Array<Record<string, unknown>>>;
  listInflight?: (limit?: number) => Promise<Array<Record<string, unknown>>>;
}

interface SqlLike {
  unsafe?: (query: string, params?: unknown[]) => Promise<unknown>;
}

interface HoldStoreShape extends WakeCauseReader, RowReader {
  sql?: SqlLike;
  wakeCauses?: WakeCauseReader;
}

/**
 * True when `durableWakeState` can read both the job ledger and wake causes
 * from this store. A hold created against a store without them could never
 * confirm a release, so admission falls back to ordinary enqueue instead.
 */
export function hasDurableWakeReader(store: object): boolean {
  const shaped = store as HoldStoreShape;
  const hasSql = Boolean(shaped.sql && typeof shaped.sql.unsafe === "function");
  const hasCauses = hasSql || Boolean(shaped.wakeCauses && typeof shaped.wakeCauses.get === "function");
  const hasJobs = hasSql || typeof shaped.listRowsForNumber === "function" || typeof shaped.listInflight === "function";
  return hasCauses && hasJobs;
}

/** Check whether the release job or a pending/promoted wake cause is durable. */
export async function durableWakeState(store: object, target: DurableWakeTarget): Promise<DurableWakeState> {
  const delivery = target.delivery.trim();
  const causeId = target.causeId ?? (delivery ? resolveFollowUpWakeCauseId({ delivery }) : undefined);
  const shaped = store as HoldStoreShape;
  const wakeCauses = shaped.wakeCauses;
  const listRows = shaped.listRowsForNumber;
  const listInflight = shaped.listInflight;
  const sqlUnsafe =
    shaped.sql && typeof shaped.sql.unsafe === "function" ? shaped.sql.unsafe.bind(shaped.sql) : undefined;
  let queried = false;
  let causePromoted = false;

  if (wakeCauses && typeof wakeCauses.get === "function" && causeId) {
    queried = true;
    try {
      const cause = await wakeCauses.get(target.jobKey, causeId);
      if (cause) {
        const state = String(cause.state ?? "").toLowerCase();
        if (state === "pending") return "cause";
        if (state === "promoted") causePromoted = true;
      }
    } catch {
      return "unknown";
    }
  }
  if (typeof listRows === "function" && target.owner && target.repo && typeof target.prNumber === "number") {
    queried = true;
    try {
      const rows = await listRows.call(store, target.owner, target.repo, target.prNumber, 50);
      if (
        rows.some((row) => {
          const key = field(row, "jobKey") ?? field(row, "job_key");
          return String(key ?? "") === target.jobKey && String(field(row, "delivery") ?? "") === delivery;
        })
      ) {
        return "job";
      }
    } catch {
      return "unknown";
    }
  } else if (typeof listInflight === "function") {
    queried = true;
    try {
      const rows = await listInflight.call(store, 500);
      if (
        rows.some(
          (row) =>
            String(field(row, "jobKey") ?? field(row, "job_key") ?? "") === target.jobKey &&
            String(field(row, "delivery") ?? "") === delivery
        )
      ) {
        return "job";
      }
    } catch {
      return "unknown";
    }
  } else if (sqlUnsafe) {
    queried = true;
    let failed = false;
    if (causeId) {
      try {
        const rows = asRows<Record<string, unknown>>(
          await sqlUnsafe(`SELECT state FROM follow_up_wake_causes WHERE job_key = $1 AND cause_id = $2 LIMIT 1`, [
            target.jobKey,
            causeId,
          ])
        );
        const row = rows[0];
        if (row) {
          const state = String(row.state ?? "").toLowerCase();
          if (state === "pending") return "cause";
          if (state === "promoted") causePromoted = true;
        }
      } catch (err) {
        if (!/does not exist/i.test(errorMessage(err))) failed = true;
      }
    }
    try {
      const rows = asRows<Record<string, unknown>>(
        await sqlUnsafe(`SELECT 1 AS one FROM review_jobs WHERE job_key = $1 AND delivery = $2 LIMIT 1`, [
          target.jobKey,
          delivery,
        ])
      );
      if (rows.length > 0) return "job";
    } catch (err) {
      if (!/does not exist/i.test(errorMessage(err))) failed = true;
    }
    if (failed) return "unknown";
  }
  if (causePromoted) return "cause";
  if (queried) return "none";
  return "unavailable";
}
