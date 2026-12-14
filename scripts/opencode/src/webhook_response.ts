import type { EnqueueResult } from "./queue.ts";
import { isQueueUnavailable } from "./review_jobs.ts";
import type { RouterSitStore } from "./router_sits.ts";
import { errorMessage } from "./util/error.ts";

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function skipped(reason: string, logger: (message: string) => void): Response {
  logger(`skipped ${reason}`);
  return json(202, { skipped: reason });
}

export function enqueueLogLine(result: EnqueueResult, key: string, delivery: string): string {
  const verb = result.queued ? "queued" : result.deferred ? "deferred" : "deduped";
  return `${verb} ${result.deferred ? `${key} deferred` : key} delivery=${delivery}`;
}

export async function clearSitForEnqueue(
  sits: RouterSitStore | undefined,
  owner: string,
  repo: string,
  number: number,
  logger: (message: string) => void
): Promise<Response | undefined> {
  if (!sits) return undefined;
  try {
    await sits.clear(owner, repo, number);
    // A close/merge retires the PR-backed wait even when the answer never
    // arrived. Best-effort: missing detail on old images is a no-op.
    await sits.clearMaintainerWait?.(owner, repo, number);
  } catch (err) {
    if (isQueueUnavailable(err)) {
      logger(`queue unavailable: ${(err as Error).message}`);
      return json(503, { error: "queue unavailable" });
    }
    logger(`sit clear failed: ${errorMessage(err)}`);
    return json(503, { error: "queue unavailable" });
  }
  return undefined;
}
