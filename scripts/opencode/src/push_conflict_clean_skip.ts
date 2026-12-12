/**
 * Pi clean-skip for push conflict wakes (issue #1213).
 *
 * Split from `push_webhook.ts` to keep the file-size ratchet green. All
 * helpers here run once per conflict candidate while handling a
 * default-branch push; each delivery decides independently with no durable
 * record.
 */
import { isPiHarnessMode } from "./harness_mode.ts";
import type { Pull } from "./ports.ts";
import type { IssueJob } from "./types.ts";

export type PushCleanSkipReader = (owner: string, repo: string, index: number) => Promise<Pull>;

export type PushCleanSkipJob = Omit<IssueJob, "delivery" | "receivedAt"> & { headSha: string };

export function isPiCleanSkipEnabled(policyHarnessMode?: unknown, filterHarnessMode?: unknown): boolean {
  return policyHarnessMode === "pi" || filterHarnessMode === "pi" || isPiHarnessMode();
}

export function resolvePushCleanSkipReader(api: { getPR?: unknown }): PushCleanSkipReader | undefined {
  if (typeof api.getPR !== "function") return undefined;
  return (api.getPR as PushCleanSkipReader).bind(api);
}

export async function shouldSkipCleanPushConflict(opts: {
  reader: PushCleanSkipReader | undefined;
  piEnabled: boolean;
  owner: string;
  repo: string;
  pr: Pull;
  job: PushCleanSkipJob;
  defaultBranch: string;
  pushTip: string | undefined;
  delivery?: string;
  logger?: (message: string) => void;
}): Promise<boolean> {
  const { reader, piEnabled, owner, repo, pr, job, defaultBranch, pushTip, delivery, logger } = opts;
  if (!piEnabled || !reader) return false;
  let detail: Pull;
  try {
    detail = await reader(owner, repo, pr.number);
  } catch {
    return false;
  }
  const observedHead = detail.head?.sha;
  const observedBase = (detail.base as { sha?: unknown } | undefined)?.sha;
  const observedTarget = (detail.base as { ref?: unknown } | undefined)?.ref;
  const isOpen = detail.state === "open" && !detail.merged;
  const mergeableClean = detail.mergeable === true;
  const headMatches = typeof observedHead === "string" && observedHead !== "" && observedHead === pr.head.sha;
  const targetMatches = typeof observedTarget === "string" && observedTarget === defaultBranch;
  const baseMatches = typeof observedBase === "string" && observedBase !== "" && observedBase === pushTip;
  if (isOpen && mergeableClean && headMatches && targetMatches && baseMatches) {
    const deliveryPart = delivery ? ` delivery=${delivery}` : "";
    logger?.(
      `clean conflict skip ${owner}/${repo}#${pr.number}${deliveryPart} headSha=${observedHead} baseSha=${observedBase}`
    );
    return true;
  }
  // Fallback keeps admission: preserve the head refresh from this read.
  if (typeof observedHead === "string" && observedHead !== "") {
    job.headSha = observedHead;
  }
  return false;
}
