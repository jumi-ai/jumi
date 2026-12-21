/**
 * Live issue verification for issue-keyed round-cap `implement-latch` sits
 * (#1465). Both factories must answer with the requested repository's issue
 * detail before the board restores/shows a cap sit or a confirmation queues
 * work. Any empty, mismatched, missing, failed, or throwing response is no
 * open evidence: fail closed, change nothing, and reevaluate next read.
 *
 * These bounded detail reads are the explicit exception to #1197/#1248/#1293
 * (temporary loss of cap-sit visibility during lookup failures is accepted).
 */

const CAP_ISSUE_LOOKUP_TIMEOUT_MS = 1_000;
/** Confirmation clicks wait longer than display lookups, still under the 5s peer-kick hop. */
const CAP_ISSUE_CONFIRM_TIMEOUT_MS = 4_000;
const CAP_ISSUE_LOOKUP_CONCURRENCY = 4;

export const CAP_ISSUE_STALE_ERROR = "Kick is stale: the working issue is not open.";

type CapIssueLookupWhy =
  | "missing-client"
  | "lookup-failed"
  | "timeout"
  | "empty"
  | "not-object"
  | "missing-number"
  | "number-mismatch"
  | "pull-request"
  | "missing-state"
  | "closed"
  | "unknown-state";

export type CapIssueResult =
  | { state: "open"; issue: Record<string, unknown> }
  | { state: "closed"; issue: Record<string, unknown>; why: "closed" }
  | { state: "unknown"; why: Exclude<CapIssueLookupWhy, "closed">; issue?: Record<string, unknown> };

export type CapIssueRawLookup = (
  owner: string,
  repo: string,
  issueNumber: number,
  signal?: AbortSignal
) => Promise<unknown>;

/** Raw issue-detail lookup from a forge client, or undefined when the client cannot answer. */
export function capIssueRawLookup(forgeApi: unknown): CapIssueRawLookup | undefined {
  if (!forgeApi || typeof forgeApi !== "object") return undefined;
  const getIssue = (forgeApi as { getIssue?: unknown }).getIssue;
  if (typeof getIssue !== "function") return undefined;
  return async (owner: string, repo: string, issueNumber: number, signal?: AbortSignal): Promise<unknown> =>
    await (getIssue as (o: string, r: string, n: number, signal?: AbortSignal) => Promise<unknown>).call(
      forgeApi,
      owner,
      repo,
      issueNumber,
      signal
    );
}

function issueIsPull(rec: Record<string, unknown>, forgeKind: string | undefined): boolean {
  if (rec.is_pull === true) return true;
  const pullRequest = rec.pull_request;
  if ((forgeKind ?? "").trim().toLowerCase() === "github") {
    // GitHub omits `pull_request` on an issue; any present value is not an issue response.
    return pullRequest !== undefined;
  }
  // Gitea allows absent or null `pull_request` unless the payload is flagged as a pull.
  return pullRequest !== undefined && pullRequest !== null;
}

/** Classify one issue-detail response against the requested repository number. */
export function classifyCapIssue(raw: unknown, forgeKind: string | undefined, expectedNumber: number): CapIssueResult {
  if (raw == null) return { state: "unknown", why: "empty" };
  if (typeof raw !== "object" || Array.isArray(raw)) return { state: "unknown", why: "not-object" };
  const rec = raw as Record<string, unknown>;
  if (Object.keys(rec).length === 0) return { state: "unknown", why: "empty" };
  if (issueIsPull(rec, forgeKind)) return { state: "unknown", why: "pull-request", issue: rec };
  const number = rec.number;
  if (typeof number !== "number" || !Number.isFinite(number)) {
    return { state: "unknown", why: "missing-number", issue: rec };
  }
  if (number !== expectedNumber) return { state: "unknown", why: "number-mismatch", issue: rec };
  const state = typeof rec.state === "string" ? rec.state.trim().toLowerCase() : "";
  if (state === "") return { state: "unknown", why: "missing-state", issue: rec };
  if (state === "open") return { state: "open", issue: rec };
  if (state === "closed") return { state: "closed", why: "closed", issue: rec };
  return { state: "unknown", why: "unknown-state", issue: rec };
}

type TimeoutRace<T> = { timedOut: false; value: T } | { timedOut: true };

async function raceTimeout<T>(run: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<TimeoutRace<T>> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<TimeoutRace<T>>([
      Promise.resolve()
        .then(() => run(controller.signal))
        .then((value) => ({ timedOut: false as const, value })),
      new Promise<TimeoutRace<T>>((resolve) => {
        timer = setTimeout(() => {
          // Settle the timeout first so cancellation cannot turn the timeout
          // into a lookup failure, then abort the in-flight forge request.
          resolve({ timedOut: true });
          controller.abort();
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Bounded live issue-detail read; never throws. */
export async function readCapIssue(
  lookup: CapIssueRawLookup | undefined,
  forgeKind: string | undefined,
  owner: string,
  repo: string,
  issueNumber: number,
  timeoutMs: number = CAP_ISSUE_LOOKUP_TIMEOUT_MS
): Promise<CapIssueResult> {
  if (!lookup) return { state: "unknown", why: "missing-client" };
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : CAP_ISSUE_LOOKUP_TIMEOUT_MS;
  let raw: unknown;
  try {
    const raced = await raceTimeout((signal) => lookup(owner, repo, issueNumber, signal), budget);
    if (raced.timedOut) return { state: "unknown", why: "timeout" };
    raw = raced.value;
  } catch {
    return { state: "unknown", why: "lookup-failed" };
  }
  return classifyCapIssue(raw, forgeKind, issueNumber);
}

export type CapIssueConfirmationCheck =
  { ok: true; issue: Record<string, unknown> } | { ok: false; unavailable: boolean; why: string };

/** Live issue evidence for one confirmation click; lookup failures stay distinct from closed/unknown. */
export async function requireOpenCapIssue(
  forgeApi: unknown,
  forgeKind: string | undefined,
  owner: string,
  repo: string,
  issueNumber: number,
  timeoutMs: number = CAP_ISSUE_CONFIRM_TIMEOUT_MS
): Promise<CapIssueConfirmationCheck> {
  const lookup = capIssueRawLookup(forgeApi);
  if (!lookup) return { ok: false, unavailable: true, why: "missing-client" };
  const result = await readCapIssue(lookup, forgeKind, owner, repo, issueNumber, timeoutMs);
  if (result.state === "open") return { ok: true, issue: result.issue };
  const unavailable = result.why === "lookup-failed" || result.why === "timeout" || result.why === "missing-client";
  return { ok: false, unavailable, why: result.why };
}

export interface CapIssueSession {
  check(owner: string, repo: string, issueNumber: number): Promise<CapIssueResult>;
}

class CapIssueSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.active -= 1;
  }
}

/**
 * Per-build bounded issue lookup cache: at most one forge call per distinct
 * candidate, bounded parallel calls, and one overall lookup budget so a slow
 * forge cannot hold unrelated board rows open past the deadline.
 */
export function createCapIssueSession(opts: {
  lookup?: CapIssueRawLookup;
  forgeKind?: string;
  timeoutMs?: number;
  concurrency?: number;
  now?: () => number;
}): CapIssueSession {
  const now = opts.now ?? Date.now;
  const budget =
    opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : CAP_ISSUE_LOOKUP_TIMEOUT_MS;
  const concurrency =
    opts.concurrency !== undefined && Number.isFinite(opts.concurrency) && opts.concurrency > 0
      ? Math.floor(opts.concurrency)
      : CAP_ISSUE_LOOKUP_CONCURRENCY;
  // Anchor the lookup budget on the first check, not session creation:
  // board assembly around the session can run unrelated storage work first.
  let deadline: number | undefined;
  const anchorDeadline = (): number => {
    if (deadline === undefined) deadline = now() + budget;
    return deadline;
  };
  const semaphore = new CapIssueSemaphore(Math.max(1, concurrency));
  const cache = new Map<string, Promise<CapIssueResult>>();
  const lookup = opts.lookup;
  const check = (owner: string, repo: string, issueNumber: number): Promise<CapIssueResult> => {
    const key = `${owner.toLowerCase()}/${repo.toLowerCase()}#${issueNumber}`;
    const hit = cache.get(key);
    if (hit) return hit;
    anchorDeadline();
    if (!lookup) {
      const missing = Promise.resolve<CapIssueResult>({ state: "unknown", why: "missing-client" });
      cache.set(key, missing);
      return missing;
    }
    const pending = (async (): Promise<CapIssueResult> => {
      await semaphore.acquire();
      try {
        const remaining = anchorDeadline() - now();
        if (remaining <= 0) return { state: "unknown", why: "timeout" };
        return await readCapIssue(lookup, opts.forgeKind, owner, repo, issueNumber, Math.min(budget, remaining));
      } finally {
        semaphore.release();
      }
    })();
    cache.set(key, pending);
    return pending;
  };
  return { check };
}
