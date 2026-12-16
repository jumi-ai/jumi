/**
 * Pi clean-skip for push conflict wakes (issue #1213).
 *
 * Split from `push_webhook.ts` to keep the file-size ratchet green. All
 * helpers here run once per conflict candidate while handling a
 * default-branch push; each delivery decides independently with no durable
 * record.
 */
import type { Pull } from "./ports.ts";
import { parseRoleHarnessValue } from "./role_harness.ts";
import type { IssueJob } from "./types.ts";

export type PushCleanSkipReader = (owner: string, repo: string, index: number) => Promise<unknown>;

export type PushCleanSkipJob = Omit<IssueJob, "delivery" | "receivedAt"> & { headSha: string };

/**
 * True only when every supplied selection resolves to `pi`. A router setting
 * is never consulted here; callers pass the delivery's resolved worker role.
 */
export function isPiCleanSkipEnabled(...selections: unknown[]): boolean {
  const present = selections.filter((selection) => selection !== undefined);
  if (present.length === 0) return false;
  return present.every((selection) => parseRoleHarnessValue(selection) === "pi");
}

export function resolvePushCleanSkipReader(api: { getPR?: unknown }): PushCleanSkipReader | undefined {
  if (typeof api.getPR !== "function") return undefined;
  return (api.getPR as PushCleanSkipReader).bind(api);
}

function normalizedSha(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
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
  let detail: unknown;
  try {
    detail = await reader(owner, repo, pr.number);
  } catch {
    return false;
  }
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return false;
  const record = detail as Record<string, unknown>;
  const head = record.head && typeof record.head === "object" ? (record.head as Record<string, unknown>) : undefined;
  const base = record.base && typeof record.base === "object" ? (record.base as Record<string, unknown>) : undefined;
  const observedHead = typeof head?.sha === "string" ? head.sha.trim() : "";
  const observedBaseRef = typeof base?.ref === "string" ? base.ref : "";
  const observedBaseSha = normalizedSha(base?.sha);
  const candidateHead = normalizedSha(pr.head?.sha);
  const pushAfter = normalizedSha(pushTip);
  const defaultRef = (defaultBranch ?? "").trim();
  const isOpenUnmerged = record.state === "open" && record.merged === false;
  const mergeableClean = record.mergeable === true;
  const headMatches = observedHead !== "" && candidateHead !== "" && candidateHead === normalizedSha(observedHead);
  const targetMatches = observedBaseRef !== "" && defaultRef !== "" && observedBaseRef === defaultRef;
  const baseMatches = observedBaseSha !== "" && pushAfter !== "" && observedBaseSha === pushAfter;
  if (isOpenUnmerged && mergeableClean && headMatches && targetMatches && baseMatches) {
    const deliveryPart = delivery ? ` delivery=${delivery}` : "";
    logger?.(
      `clean conflict skip ${owner}/${repo}#${pr.number}${deliveryPart} headSha=${observedHead} baseSha=${observedBaseSha}`
    );
    return true;
  }
  // Fallback keeps admission: preserve the head refresh from this read.
  if (observedHead !== "") job.headSha = observedHead;
  return false;
}
