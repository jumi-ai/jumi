import type { StrictRefreshPendingJob, StrictRefreshSlot, StrictRefreshSlotStore } from "./strict_refresh_queue.ts";
import { errorMessage } from "./util/error.ts";

export const STRICT_REFRESH_RETRY_MAX_ATTEMPTS = 5;
export const STRICT_REFRESH_RETRY_BACKOFFS_MS = [30_000, 60_000, 120_000, 300_000] as const;
export const STRICT_REFRESH_RETRY_PREFIX = "strict-refresh-retry:";

export function parseStrictRetryMarker(
  marker: string | null | undefined
): { count: number; firstFailAt: number } | undefined {
  if (!marker?.startsWith(STRICT_REFRESH_RETRY_PREFIX)) return undefined;
  const parts = marker.slice(STRICT_REFRESH_RETRY_PREFIX.length).split(":");
  const count = Number(parts[0]);
  const firstFailAt = Number(parts[1]);
  if (!Number.isFinite(count) || count < 1 || !Number.isFinite(firstFailAt)) return undefined;
  return { count, firstFailAt };
}

export function encodeStrictRetryMarker(count: number, firstFailAt: number): string {
  return `${STRICT_REFRESH_RETRY_PREFIX}${count}:${firstFailAt}`;
}

export function strictRetryBackoffMs(count: number): number {
  const idx = Math.min(Math.max(count, 1), STRICT_REFRESH_RETRY_BACKOFFS_MS.length) - 1;
  return STRICT_REFRESH_RETRY_BACKOFFS_MS[idx] ?? 300_000;
}

/** Next retry state, or null when the bounded budget is exhausted. */
function nextStrictRetry(
  retryMarker: string | null | undefined,
  nowMs: number
): { marker: string; dueAtMs: number; count: number } | null {
  const prev = parseStrictRetryMarker(retryMarker);
  const count = (prev?.count ?? 0) + 1;
  if (count > STRICT_REFRESH_RETRY_MAX_ATTEMPTS) return null;
  const firstFailAt = prev?.firstFailAt ?? nowMs;
  return { marker: encodeStrictRetryMarker(count, firstFailAt), dueAtMs: nowMs + strictRetryBackoffMs(count), count };
}

/**
 * Advance the bounded retry budget for a held slot: record the retry with
 * backoff or, once exhausted, surface the needs-kick state. Shared by the
 * worker-settlement and tick-drain deferral paths. Returns true only when the
 * durable write actually landed (a false generation fence or store error is a
 * failure so callers can fall back instead of dropping the obligation).
 */
export async function scheduleStrictRetry(
  slots: StrictRefreshSlotStore | undefined,
  slot: Pick<StrictRefreshSlot, "owner" | "repo" | "baseBranch" | "prNumber" | "retryMarker">,
  opts: {
    generation: number;
    pendingJob: StrictRefreshPendingJob | null | undefined;
    reason: string;
    nowMs: number;
    log?: (message: string) => void;
  }
): Promise<boolean> {
  if (!slots) return false;
  const next = nextStrictRetry(slot.retryMarker, opts.nowMs);
  try {
    if (!next) {
      const landed = await slots.markNeedsKick(
        slot.owner,
        slot.repo,
        slot.baseBranch,
        opts.generation,
        opts.reason,
        opts.nowMs
      );
      if (!landed) {
        opts.log?.(
          `strict refresh retry defer failed: needs-kick did not land for ${slot.owner}/${slot.repo}#${slot.baseBranch}`
        );
        return false;
      }
      opts.log?.(
        `strict refresh slot ${slot.owner}/${slot.repo}#${slot.baseBranch} needs attention (holder #${slot.prNumber}): ${opts.reason}`
      );
      return true;
    }
    const landed = await slots.setRetry(
      slot.owner,
      slot.repo,
      slot.baseBranch,
      opts.generation,
      next.marker,
      next.dueAtMs,
      opts.reason,
      opts.nowMs,
      opts.pendingJob ?? null
    );
    if (!landed) {
      opts.log?.(
        `strict refresh retry defer failed: retry did not land for ${slot.owner}/${slot.repo}#${slot.baseBranch}`
      );
      return false;
    }
    opts.log?.(
      `strict refresh slot ${slot.owner}/${slot.repo}#${slot.baseBranch} retry ${next.count} for #${slot.prNumber} due in ${next.dueAtMs - opts.nowMs}ms: ${opts.reason}`
    );
    return true;
  } catch (err) {
    opts.log?.(`strict refresh retry defer failed: ${errorMessage(err)}`);
    return false;
  }
}
