import { randomUUID } from "node:crypto";

/**
 * Durable push-confirmation obligation (issue #895, recovery in #1545).
 *
 * Before pushing to a PR branch Jumi records one obligation per
 * `(owner, repo, pr_number)`: the intended head SHA, branch, and a due time
 * a few minutes out. A webhook settles the obligation only after a durable
 * review row for that head exists (see
 * `settlePushObligationAfterReviewAdmission`); a matching payload alone, a
 * skip, or a bare 202 never settles it. When due without that, the drain
 * re-reads the PR under its lease/generation fence: a matching eligible
 * head runs the normal "new head" path (CI wait, review) idempotently, a
 * confirmed close/merge or definitive ineligibility retires it quietly, and
 * a valid SHA mismatch spends the small warning budget (four) before it
 * exhausts to the board. Inconclusive attempts (failed or malformed reads,
 * gate/write failures before durable admission) spend none of that budget:
 * they retry with backoff growing to a 30-minute cap, honoring a stated
 * GitHub rate-limit reset/Retry-After even beyond the cap.
 *
 * The retry marker carries both counters and one first-failure timestamp
 * (`push-confirm:<mismatches>:<retries>:<firstAt>`) so the two budgets
 * stay independent. Legacy two-field markers
 * (`push-confirm:<count>:<first>`, where the count conflated inconclusive
 * failures with mismatches) still parse: their count becomes the retry
 * count (preserving backoff timing) and the mismatch count restarts at
 * zero, so a legacy read-error history cannot spend the warning budget.
 *
 * Reuses the automerge-reconcile obligation pattern: one row per PR,
 * cause-idempotent requests, monotonic generations, lease + generation fence.
 */

export const PUSH_CONFIRM_DELAY_MS = 3 * 60 * 1000;
export const PUSH_CONFIRM_MAX_ATTEMPTS = 4;
const PUSH_CONFIRM_FIRST_BACKOFF_MS = 60_000;
const PUSH_CONFIRM_MAX_BACKOFF_MS = 30 * 60 * 1000;
const PUSH_CONFIRM_MARKER_PREFIX = "push-confirm:";

export const PUSH_CONFIRM_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS push_confirm (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  generation BIGINT NOT NULL,
  expected_sha TEXT NOT NULL,
  branch TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'exhausted')),
  retry_marker TEXT,
  next_attempt_at TIMESTAMPTZ,
  lease_token TEXT,
  leased_until TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, pr_number)
);

CREATE TABLE IF NOT EXISTS push_confirm_cause (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  cause_id TEXT NOT NULL,
  admitted_generation BIGINT NOT NULL,
  seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, pr_number, cause_id)
);

CREATE SEQUENCE IF NOT EXISTS push_confirm_generation_seq;
`;

export interface PushConfirmRequestResult {
  status: "created" | "bumped" | "revived" | "duplicate";
  generation: number;
}

export type PushConfirmSettleResult = "deleted" | "stale";

export interface PushConfirmClaimedRow {
  owner: string;
  repo: string;
  prNumber: number;
  generation: number;
  expectedSha: string;
  branch: string;
  retryMarker: string | null;
  nextAttemptAtMs: number | null;
}

export type PushConfirmCompleteResult = "deleted" | "rearmed" | "lost";
export type PushConfirmFailResult = "retry" | "exhausted" | "rearmed" | "lost";
export type PushConfirmDeferResult = "retry" | "rearmed" | "lost";
export type PushConfirmBlockResult = "exhausted" | "rearmed" | "lost";

export type PushConfirmConfirmResult = "confirmed" | "mismatch" | "unknown";

export interface PushConfirmExhaustedRow {
  owner: string;
  repo: string;
  prNumber: number;
  generation: number;
  expectedSha: string;
  branch: string;
  retryMarker: string | null;
  lastError: string | null;
  updatedAtMs: number;
}

export interface PushConfirmStore {
  request(
    owner: string,
    repo: string,
    prNumber: number,
    expectedSha: string,
    branch: string,
    causeId: string,
    nowMs: number
  ): Promise<PushConfirmRequestResult>;
  /** Complete when a PR read shows the expected head. No lease needed. */
  confirm(owner: string, repo: string, prNumber: number, headSha: string): Promise<PushConfirmConfirmResult>;
  settle(owner: string, repo: string, prNumber: number, generation: number): Promise<PushConfirmSettleResult>;
  claimDue(token: string, leaseMs: number, limit: number, nowMs: number): Promise<PushConfirmClaimedRow[]>;
  renew(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    leaseMs: number,
    nowMs: number
  ): Promise<boolean>;
  complete(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    nowMs: number
  ): Promise<PushConfirmCompleteResult>;
  /** Record a valid SHA mismatch: spends one unit of the warning budget. */
  fail(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    error: string,
    nowMs: number
  ): Promise<PushConfirmFailResult>;
  /**
   * Reschedule after an inconclusive attempt (failed/malformed read, gate
   * or write failure before durable admission). Spends no mismatch budget
   * and never exhausts; `delayMs` (e.g. a stated rate-limit deadline)
   * floors the standard backoff.
   */
  defer(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    error: string,
    nowMs: number,
    delayMs?: number
  ): Promise<PushConfirmDeferResult>;
  block(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    diagnostic: string,
    nowMs: number
  ): Promise<PushConfirmBlockResult>;
  listExhausted(limit: number): Promise<PushConfirmExhaustedRow[]>;
  /** Dismiss an exhausted row from the board (operator acknowledged). */
  dismiss(owner: string, repo: string, prNumber: number): Promise<boolean>;
}

export function pushConfirmExhaustedMessage(expectedSha: string): string {
  return `forge did not register push ${expectedSha}`;
}

export interface PushObligationReviewStore {
  pushConfirm?: Pick<PushConfirmStore, "confirm">;
  listRowsForNumber?: (
    owner: string,
    repo: string,
    number: number,
    limit?: number
  ) => Promise<readonly { kind?: unknown; headSha?: unknown; state?: unknown }[]>;
}

/**
 * Settle a push obligation after a receiver admitted its review — but only
 * on proof: a durable, non-superseded review row (queued, including CI /
 * conflict / strict-refresh waits, or leased) for this PR and head SHA must
 * exist first. A matching payload, a skip, or a bare HTTP 202 proves
 * nothing, so a gate or enqueue failure before storage leaves the
 * obligation pending for the drain to recover. `confirm` itself only
 * deletes when the obligation's expected SHA still matches, so a newer
 * push generation is never settled by an older head's admission.
 */
async function settlePushObligationAfterReviewAdmission(
  store: PushObligationReviewStore | undefined,
  owner: string,
  repo: string,
  prNumber: number,
  headSha: string,
  logger?: (message: string) => void,
  opts?: { admitted?: boolean }
): Promise<boolean> {
  if (!store?.pushConfirm) return false;
  const confirm = async (): Promise<boolean> => {
    try {
      return (await store.pushConfirm!.confirm(owner, repo, prNumber, headSha)) === "confirmed";
    } catch (err) {
      logger?.(
        `push confirm settle failed ${owner}/${repo}#${prNumber}: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
  };
  if (typeof store.listRowsForNumber !== "function") {
    // A queue proxy that cannot list rows (mailbox topology) can still
    // prove admission through its own queued result; a deduped result
    // proves nothing here and leaves the obligation for the drain.
    return opts?.admitted === true ? confirm() : false;
  }
  let rows: readonly { kind?: unknown; headSha?: unknown; state?: unknown }[];
  try {
    rows = await store.listRowsForNumber(owner, repo, prNumber, 50);
  } catch (err) {
    logger?.(
      `push confirm settle check failed ${owner}/${repo}#${prNumber}: ${err instanceof Error ? err.message : String(err)}`
    );
    return false;
  }
  const admitted = rows.some(
    (row) =>
      row != null &&
      (row.kind == null || row.kind === "review") &&
      typeof row.headSha === "string" &&
      row.headSha.toLowerCase() === headSha.toLowerCase() &&
      (row.state === "queued" || row.state === "leased")
  );
  if (!admitted) return false;
  return confirm();
}

/** One-line settle at a receiver admission point: forwards the admitted job's identity. */
export async function settlePushObligationForAdmittedJob(
  store: PushObligationReviewStore | undefined,
  job: { owner: string; repo: string; prNumber: number; headSha: string },
  logger?: (message: string) => void,
  admitted?: boolean
): Promise<boolean> {
  return settlePushObligationAfterReviewAdmission(store, job.owner, job.repo, job.prNumber, job.headSha, logger, {
    admitted,
  });
}

/** Extract the push-confirmation store from worker job opts (ledger tick). Local/dev has none. */
export function pushConfirmForJobOpts(opts: {
  ledger?: { pushConfirm?: PushConfirmStore } | undefined;
  reviewQueue?: { pushConfirm?: PushConfirmStore } | undefined;
}): PushConfirmStore | undefined {
  return opts.ledger?.pushConfirm ?? opts.reviewQueue?.pushConfirm;
}

export interface PushObligationLoop {
  runConfiguredGit: (args: string[], opts: { cwd: string; env: Record<string, string | undefined> }) => Promise<string>;
  worktree: string;
  env: Record<string, string | undefined>;
}

/** Record the push obligation before pushing. Returns the generation, or undefined when skipped.
 *
 * The cause is a fresh UUID per push attempt (not the head SHA): re-pushing
 * the same HEAD after a confirm/settle delete or after a failed-push discard
 * must admit a new generation, otherwise the retry would run with no
 * confirmation. Dedupe across concurrent records for the same PR still holds
 * because the latest request bumps the single per-PR row; a late duplicate
 * for an older generation settles as stale via the generation fence. */
export async function recordPushObligationBeforePush(
  loop: PushObligationLoop,
  store: PushConfirmStore | undefined,
  owner: string,
  repo: string,
  prNumber: number,
  branch: string,
  log?: (message: string) => void
): Promise<number | undefined> {
  if (!store) return undefined;
  try {
    const head = (await loop.runConfiguredGit(["rev-parse", "HEAD"], { cwd: loop.worktree, env: loop.env })).trim();
    if (!head || /^0+$/.test(head)) return undefined;
    const causeId = randomUUID();
    const admitted = await store.request(owner, repo, prNumber, head, branch, causeId, Date.now());
    log?.(`push confirm recorded ${owner}/${repo}#${prNumber}@${head.slice(0, 12)} generation=${admitted.generation}`);
    return admitted.generation;
  } catch (err) {
    log?.(
      `push confirm record failed ${owner}/${repo}#${prNumber}: ${err instanceof Error ? err.message : String(err)}`
    );
    return undefined;
  }
}

/** Drop the push obligation when the push itself failed. Best-effort. */
export async function discardPushObligationAfterFailedPush(
  store: PushConfirmStore | undefined,
  owner: string,
  repo: string,
  prNumber: number,
  generation: number | undefined
): Promise<void> {
  if (!store || generation === undefined) return;
  try {
    await store.settle(owner, repo, prNumber, generation);
  } catch {
    // Best-effort: a failed push leaves no obligation to confirm.
  }
}

/**
 * Record the push obligation, run the Git write, and on failure discard
 * only the recorded generation before rethrowing. The one sequencing
 * shared by the legacy claimed-branch push and the guarded Pi follow-up /
 * conflict push: a missing or failing store still permits the push, and
 * the push error propagates unchanged (the remote may have accepted it,
 * so existing Git-error handling stays with the caller).
 */
export async function runRecordedPush<T>(
  loop: PushObligationLoop,
  store: PushConfirmStore | undefined,
  obligation: {
    owner: string;
    repo: string;
    prNumber: number;
    branch: string;
    log?: ((message: string) => void) | undefined;
  },
  push: () => Promise<T>
): Promise<T> {
  let pushGeneration: number | undefined;
  try {
    pushGeneration = await recordPushObligationBeforePush(
      loop,
      store,
      obligation.owner,
      obligation.repo,
      obligation.prNumber,
      obligation.branch,
      obligation.log
    );
  } catch {
    pushGeneration = undefined;
  }
  try {
    return await push();
  } catch (err) {
    await discardPushObligationAfterFailedPush(
      store,
      obligation.owner,
      obligation.repo,
      obligation.prNumber,
      pushGeneration
    );
    throw err;
  }
}

function obligationKey(owner: string, repo: string, prNumber: number): string {
  return `${owner}/${repo}#${prNumber}`;
}

function causeKey(owner: string, repo: string, prNumber: number, causeId: string): string {
  return `${owner}/${repo}#${prNumber}\0${causeId}`;
}

interface PushMarker {
  mismatchCount: number;
  retryCount: number;
  firstAt: number;
}

export function parsePushMarker(retryMarker: string | null): PushMarker | undefined {
  if (!retryMarker?.startsWith(PUSH_CONFIRM_MARKER_PREFIX)) return undefined;
  const parts = retryMarker.slice(PUSH_CONFIRM_MARKER_PREFIX.length).split(":");
  if (parts.length === 3) {
    const mismatchCount = Number(parts[0]);
    const retryCount = Number(parts[1]);
    const firstAt = Number(parts[2]);
    if (!Number.isFinite(mismatchCount) || mismatchCount < 0 || !Number.isFinite(retryCount) || retryCount < 0) {
      return undefined;
    }
    if (!Number.isFinite(firstAt)) return undefined;
    return { mismatchCount, retryCount, firstAt };
  }
  if (parts.length !== 2) return undefined;
  // Legacy `count:firstFailAt`: the single count conflated inconclusive
  // failures with mismatches. Keep it as the retry count (timing) and start
  // the mismatch budget at zero so read errors cannot spend it after deploy.
  const count = Number(parts[0]);
  const firstAt = Number(parts[1]);
  if (!Number.isFinite(count) || count < 1 || !Number.isFinite(firstAt)) return undefined;
  return { mismatchCount: 0, retryCount: count, firstAt };
}

export function encodePushMarker(marker: PushMarker): string {
  return `${PUSH_CONFIRM_MARKER_PREFIX}${marker.mismatchCount}:${marker.retryCount}:${marker.firstAt}`;
}

/** Backoff after the Nth retry (any kind): 1m doubling to the 30m cap. */
export function backoffForRetryCount(retryCount: number): number {
  const exponent = Math.max(0, Math.min(Math.trunc(retryCount) - 1, 10));
  return Math.min(PUSH_CONFIRM_FIRST_BACKOFF_MS * 2 ** exponent, PUSH_CONFIRM_MAX_BACKOFF_MS);
}

export function nextPushMarker(
  prev: PushMarker | undefined,
  kind: "mismatch" | "inconclusive",
  nowMs: number
): PushMarker {
  return {
    mismatchCount: (prev?.mismatchCount ?? 0) + (kind === "mismatch" ? 1 : 0),
    retryCount: (prev?.retryCount ?? 0) + 1,
    firstAt: prev?.firstAt ?? nowMs,
  };
}

interface MemoryObligation {
  owner: string;
  repo: string;
  prNumber: number;
  generation: number;
  expectedSha: string;
  branch: string;
  state: "pending" | "exhausted";
  retryMarker: string | null;
  nextAttemptAtMs: number;
  leaseToken: string | null;
  leasedUntilMs: number | null;
  lastError: string | null;
  updatedAtMs: number;
}

function leaseLive(leasedUntilMs: number | null, nowMs: number): boolean {
  return leasedUntilMs != null && leasedUntilMs > nowMs;
}

function holderMatches(row: MemoryObligation, token: string, generation: number, nowMs: number): boolean {
  return row.leaseToken === token && row.generation === generation && leaseLive(row.leasedUntilMs, nowMs);
}

function tokenMatches(row: MemoryObligation, token: string, nowMs: number): boolean {
  return row.leaseToken === token && leaseLive(row.leasedUntilMs, nowMs);
}

function causePrefix(owner: string, repo: string, prNumber: number): string {
  return `${obligationKey(owner, repo, prNumber)}\0`;
}

export class MemoryPushConfirmStore implements PushConfirmStore {
  private readonly obligations = new Map<string, MemoryObligation>();
  private readonly causes = new Map<string, { admittedGeneration: number; seenAtMs: number }>();
  private nextGeneration = 1;
  private chain = Promise.resolve();

  private locked<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async request(
    owner: string,
    repo: string,
    prNumber: number,
    expectedSha: string,
    branch: string,
    causeId: string,
    nowMs: number
  ): Promise<PushConfirmRequestResult> {
    return this.locked(() => {
      const seen = this.causes.get(causeKey(owner, repo, prNumber, causeId));
      if (seen) return { status: "duplicate", generation: seen.admittedGeneration };
      const generation = this.nextGeneration++;
      this.causes.set(causeKey(owner, repo, prNumber, causeId), { admittedGeneration: generation, seenAtMs: nowMs });
      const key = obligationKey(owner, repo, prNumber);
      const row = this.obligations.get(key);
      if (!row) {
        this.obligations.set(key, {
          owner,
          repo,
          prNumber,
          generation,
          expectedSha,
          branch,
          state: "pending",
          retryMarker: null,
          nextAttemptAtMs: nowMs + PUSH_CONFIRM_DELAY_MS,
          leaseToken: null,
          leasedUntilMs: null,
          lastError: null,
          updatedAtMs: nowMs,
        });
        return { status: "created", generation };
      }
      const superseded = row.generation;
      if (row.state === "exhausted") {
        row.generation = generation;
        row.expectedSha = expectedSha;
        row.branch = branch;
        row.state = "pending";
        row.retryMarker = null;
        row.nextAttemptAtMs = nowMs + PUSH_CONFIRM_DELAY_MS;
        row.leaseToken = null;
        row.leasedUntilMs = null;
        row.lastError = null;
        row.updatedAtMs = nowMs;
        this.deleteCausesForGeneration(owner, repo, prNumber, superseded);
        return { status: "revived", generation };
      }
      row.generation = generation;
      row.expectedSha = expectedSha;
      row.branch = branch;
      row.retryMarker = null;
      row.nextAttemptAtMs = nowMs + PUSH_CONFIRM_DELAY_MS;
      row.updatedAtMs = nowMs;
      this.deleteCausesForGeneration(owner, repo, prNumber, superseded);
      return { status: "bumped", generation };
    });
  }

  async confirm(owner: string, repo: string, prNumber: number, headSha: string): Promise<PushConfirmConfirmResult> {
    return this.locked(() => {
      const row = this.obligations.get(obligationKey(owner, repo, prNumber));
      if (!row || row.state !== "pending") return "unknown";
      if (row.expectedSha !== headSha) return "mismatch";
      const generation = row.generation;
      this.obligations.delete(obligationKey(owner, repo, prNumber));
      this.deleteCausesForGeneration(owner, repo, prNumber, generation);
      return "confirmed";
    });
  }

  async settle(owner: string, repo: string, prNumber: number, generation: number): Promise<PushConfirmSettleResult> {
    return this.locked(() => {
      const row = this.obligations.get(obligationKey(owner, repo, prNumber));
      if (!row || row.generation !== generation) return "stale";
      this.obligations.delete(obligationKey(owner, repo, prNumber));
      this.deleteCausesForGeneration(owner, repo, prNumber, generation);
      return "deleted";
    });
  }

  async claimDue(token: string, leaseMs: number, limit: number, nowMs: number): Promise<PushConfirmClaimedRow[]> {
    return this.locked(() => {
      const due = [...this.obligations.values()]
        .filter(
          (row) =>
            row.state === "pending" &&
            row.nextAttemptAtMs <= nowMs &&
            (row.leaseToken == null || !leaseLive(row.leasedUntilMs, nowMs))
        )
        .sort(
          (a, b) =>
            a.nextAttemptAtMs - b.nextAttemptAtMs ||
            (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0) ||
            (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0) ||
            a.prNumber - b.prNumber
        )
        .slice(0, Math.max(0, limit));
      const claimed: PushConfirmClaimedRow[] = [];
      for (const row of due) {
        row.leaseToken = token;
        row.leasedUntilMs = nowMs + leaseMs;
        row.updatedAtMs = nowMs;
        claimed.push({
          owner: row.owner,
          repo: row.repo,
          prNumber: row.prNumber,
          generation: row.generation,
          expectedSha: row.expectedSha,
          branch: row.branch,
          retryMarker: row.retryMarker,
          nextAttemptAtMs: row.nextAttemptAtMs,
        });
      }
      return claimed;
    });
  }

  async renew(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    leaseMs: number,
    nowMs: number
  ): Promise<boolean> {
    return this.locked(() => {
      const row = this.obligations.get(obligationKey(owner, repo, prNumber));
      if (!row || !holderMatches(row, token, generation, nowMs)) return false;
      row.leasedUntilMs = nowMs + leaseMs;
      row.updatedAtMs = nowMs;
      return true;
    });
  }

  async complete(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    nowMs: number
  ): Promise<PushConfirmCompleteResult> {
    return this.locked(() => {
      const row = this.obligations.get(obligationKey(owner, repo, prNumber));
      if (!row || !tokenMatches(row, token, nowMs)) return "lost";
      if (row.generation !== generation) {
        row.leaseToken = null;
        row.leasedUntilMs = null;
        row.nextAttemptAtMs = nowMs;
        row.updatedAtMs = nowMs;
        return "rearmed";
      }
      this.obligations.delete(obligationKey(owner, repo, prNumber));
      this.deleteCausesForGeneration(owner, repo, prNumber, generation);
      return "deleted";
    });
  }

  private deleteCausesForGeneration(owner: string, repo: string, prNumber: number, generation: number): void {
    const prefix = causePrefix(owner, repo, prNumber);
    for (const [key, value] of this.causes) {
      if (key.startsWith(prefix) && value.admittedGeneration === generation) this.causes.delete(key);
    }
  }

  private failLocked(
    row: MemoryObligation,
    error: string,
    nowMs: number,
    kind: "mismatch" | "inconclusive",
    delayMs?: number
  ): "retry" | "exhausted" {
    const marker = nextPushMarker(parsePushMarker(row.retryMarker), kind, nowMs);
    if (kind === "mismatch" && marker.mismatchCount >= PUSH_CONFIRM_MAX_ATTEMPTS) {
      row.state = "exhausted";
      row.lastError = error;
      row.leaseToken = null;
      row.leasedUntilMs = null;
      row.updatedAtMs = nowMs;
      return "exhausted";
    }
    row.retryMarker = encodePushMarker(marker);
    row.nextAttemptAtMs =
      nowMs + Math.max(backoffForRetryCount(marker.retryCount), delayMs != null && delayMs > 0 ? delayMs : 0);
    row.lastError = error;
    row.leaseToken = null;
    row.leasedUntilMs = null;
    row.updatedAtMs = nowMs;
    return "retry";
  }

  private heldRow(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    nowMs: number
  ): MemoryObligation | "rearmed" | "lost" {
    const row = this.obligations.get(obligationKey(owner, repo, prNumber));
    if (!row || !tokenMatches(row, token, nowMs)) return "lost";
    if (row.generation !== generation) {
      row.leaseToken = null;
      row.leasedUntilMs = null;
      row.nextAttemptAtMs = nowMs;
      row.updatedAtMs = nowMs;
      return "rearmed";
    }
    return row;
  }

  async fail(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    error: string,
    nowMs: number
  ): Promise<PushConfirmFailResult> {
    return this.locked(() => {
      const held = this.heldRow(owner, repo, prNumber, token, generation, nowMs);
      if (held === "rearmed" || held === "lost") return held;
      return this.failLocked(held, error, nowMs, "mismatch");
    });
  }

  async defer(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    error: string,
    nowMs: number,
    delayMs?: number
  ): Promise<PushConfirmDeferResult> {
    return this.locked(() => {
      const held = this.heldRow(owner, repo, prNumber, token, generation, nowMs);
      if (held === "rearmed" || held === "lost") return held;
      // Inconclusive attempts never exhaust: only a mismatch can.
      this.failLocked(held, error, nowMs, "inconclusive", delayMs);
      return "retry";
    });
  }

  async block(
    owner: string,
    repo: string,
    prNumber: number,
    token: string,
    generation: number,
    diagnostic: string,
    nowMs: number
  ): Promise<PushConfirmBlockResult> {
    return this.locked(() => {
      const row = this.obligations.get(obligationKey(owner, repo, prNumber));
      if (!row || !tokenMatches(row, token, nowMs)) return "lost";
      if (row.generation !== generation) {
        row.leaseToken = null;
        row.leasedUntilMs = null;
        row.nextAttemptAtMs = nowMs;
        row.updatedAtMs = nowMs;
        return "rearmed";
      }
      row.state = "exhausted";
      row.lastError = diagnostic;
      row.leaseToken = null;
      row.leasedUntilMs = null;
      row.updatedAtMs = nowMs;
      return "exhausted";
    });
  }

  async listExhausted(limit: number): Promise<PushConfirmExhaustedRow[]> {
    const rows = [...this.obligations.values()]
      .filter((row) => row.state === "exhausted")
      .sort((a, b) => a.updatedAtMs - b.updatedAtMs)
      .slice(0, Math.max(0, limit));
    return rows.map((row) => ({
      owner: row.owner,
      repo: row.repo,
      prNumber: row.prNumber,
      generation: row.generation,
      expectedSha: row.expectedSha,
      branch: row.branch,
      retryMarker: row.retryMarker,
      lastError: row.lastError,
      updatedAtMs: row.updatedAtMs,
    }));
  }

  async dismiss(owner: string, repo: string, prNumber: number): Promise<boolean> {
    return this.locked(() => {
      const key = obligationKey(owner, repo, prNumber);
      const row = this.obligations.get(key);
      if (!row || row.state !== "exhausted") return false;
      const generation = row.generation;
      this.obligations.delete(key);
      this.deleteCausesForGeneration(owner, repo, prNumber, generation);
      return true;
    });
  }
}
