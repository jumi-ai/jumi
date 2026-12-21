import { type CapIssueRawLookup, type CapIssueSession, createCapIssueSession } from "./round_cap_issue.ts";
import type { RouterSitRecord } from "./router_sits.ts";
import { TOO_MANY_FOLLOWUP_ROUNDS_REASON } from "./skip_why_texts.ts";

/** Board display resolver fields for round-cap issue detail (both factories). */
export interface BoardCapIssueOpts {
  /** Raw forge issue-detail lookup for the serving factory. */
  capIssueFor?: CapIssueRawLookup;
  /** Alias kept next to the sibling `roundCapEffectFor` resolver name. */
  roundCapIssueFor?: CapIssueRawLookup;
  /** Optional lookup budget overrides for tests/embedders. */
  capIssueTimeoutMs?: number;
  issueLookupTimeoutMs?: number;
  capIssueConcurrency?: number;
}

export interface BoardCapLatchRead {
  skipReason: string | null;
  generation?: number;
  readable?: boolean;
}

function normalizeLookupValue(value: unknown, issueNumber: number): unknown {
  if (typeof value === "boolean") return { number: issueNumber, state: value ? "open" : "closed" };
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const rec = value as Record<string, unknown>;
  if (typeof rec.open === "boolean") {
    return rec.open
      ? rec.issue && typeof rec.issue === "object"
        ? rec.issue
        : { number: issueNumber, state: "open" }
      : { number: issueNumber, state: "closed" };
  }
  if (rec.state === "open" && rec.issue && typeof rec.issue === "object" && rec.number === undefined) return rec.issue;
  if (rec.state === "closed" && rec.number === undefined) return { number: issueNumber, state: "closed" };
  return value;
}

export function createBoardCapIssueSession(
  opts: BoardCapIssueOpts | undefined,
  forgeKind: string | undefined
): CapIssueSession {
  const rawLookup = opts?.capIssueFor ?? opts?.roundCapIssueFor;
  const lookup: CapIssueRawLookup | undefined = rawLookup
    ? async (owner, repo, issueNumber) => normalizeLookupValue(await rawLookup(owner, repo, issueNumber), issueNumber)
    : undefined;
  const timeoutMs = opts?.capIssueTimeoutMs ?? opts?.issueLookupTimeoutMs;
  return createCapIssueSession({
    ...(lookup ? { lookup } : {}),
    ...(forgeKind !== undefined ? { forgeKind } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(opts?.capIssueConcurrency !== undefined ? { concurrency: opts.capIssueConcurrency } : {}),
  });
}

function isCapLatch(latch: BoardCapLatchRead | undefined): boolean {
  return typeof latch?.skipReason === "string" && latch.skipReason.trim() === TOO_MANY_FOLLOWUP_ROUNDS_REASON;
}

/** Prewarm bounded concurrent issue checks for displayed cap sits before grouping. */
export async function prefetchCapSitIssues(
  sits: readonly RouterSitRecord[],
  latchByKey: ReadonlyMap<string, BoardCapLatchRead>,
  busyKeys: ReadonlySet<string>,
  session: CapIssueSession
): Promise<void> {
  const seen = new Set<string>();
  const pending: Array<Promise<unknown>> = [];
  for (const sit of sits) {
    if (sit.reason !== "implement-latch") continue;
    const key = `${sit.owner.toLowerCase()}/${sit.repo.toLowerCase()}#${sit.number}`;
    if (busyKeys.has(key) || seen.has(key)) continue;
    if (!isCapLatch(latchByKey.get(key))) continue;
    seen.add(key);
    pending.push(session.check(sit.owner, sit.repo, sit.number));
  }
  await Promise.all(pending);
}

/** Omit a cap sit without open issue evidence, or missing/unreadable latch evidence. */
export async function verifyCapSitForRead(
  sit: RouterSitRecord,
  latch: BoardCapLatchRead | undefined,
  session: CapIssueSession
): Promise<{ omit: boolean; issue?: Record<string, unknown> }> {
  if (sit.reason !== "implement-latch") return { omit: false };
  if (latch?.readable === false) return { omit: true };
  const reason = typeof latch?.skipReason === "string" ? latch.skipReason.trim() : "";
  if (reason === "") return { omit: true };
  if (reason !== TOO_MANY_FOLLOWUP_ROUNDS_REASON) return { omit: false };
  const result = await session.check(sit.owner, sit.repo, sit.number);
  if (result.state !== "open") return { omit: true };
  return { omit: false, issue: result.issue };
}
