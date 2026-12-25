import type { Pull } from "./ports.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Merge-conflict deferral for automatic reviews (jumi#1099).
 *
 * A confirmed conflict (`mergeable === false`) parks automatic review with a
 * visible, actionable wait reason instead of running the model. The park is a
 * router waiting row (`conflict-wait:<firstSeen>` or the probe-timed
 * `conflict-wait:<firstSeen>:<probesDone>:<nextProbeAt>` in `review_jobs.error`
 * with `leased_until` in the future) so control's `peekRunnable`/`lease`
 * skips it without forge access, the same slot semantics as the CI and
 * strict-refresh waits. A later head push, a push to the PR's actual target
 * branch (including a non-default target), or a retarget/close reconciles
 * the park: a target-only change can clear a real conflict without a new
 * head SHA, so same-SHA enqueue dedupe must promote (not swallow) the wake.
 *
 * What counts as a conflict is deliberately narrow:
 * - `mergeable === false` is the only confirmed conflict. It is checked
 *   against the live PR at admission and re-checked before dispatch.
 * - `mergeable === true` (including a clean-but-behind head) is clear.
 * - `mergeable == null` (still being calculated / missing), a transient read
 *   failure, a stale branch, a generic forge `blocked` state, missing CI, or
 *   any `mergeableState` alone is unknown, never a conflict. Unknown parks
 *   only on bounded retries (`conflict-lookup-retry:<count>:<firstFailAt>`)
 *   via the existing due-work (`leased_until` + `requeueInfra`) and then
 *   fails open to the ordinary review eligibility and CI rules. This is
 *   never permission to auto-merge.
 *
 * Forge wake paths (tested through the production adapter/router path):
 * - GitHub: head pushes arrive as `pull_request` (`synchronize`,
 *   `opened`, `reopened`, `ready_for_review`) through
 *   `handleGithubWebhookEvent`; target-branch pushes arrive as `push`
 *   through the same handler. `edited` (retarget) reconciles a parked row.
 * - Gitea: head pushes arrive as `pull_request` (`synchronized`,
 *   `synchronize`, `opened`, `reopened`) through the server
 *   `createFetchHandler` `/webhooks/gitea` router; target-branch pushes
 *   arrive as `push` through `handleWorkerWebhookEvent` (worker router).
 *   `edited` (retarget) reconciles a parked row on the server router.
 */

export const MERGE_CONFLICT_WAIT_REASON = "merge conflict with target branch";

/** Router waiting marker for a confirmed conflict. Shares the CI-wait slot. */
export const CONFLICT_WAIT_PREFIX = "conflict-wait:";
/** Long fallback so a missed wake does not hide a parked row forever. */
const CONFLICT_WAIT_FALLBACK_MS = 24 * 60 * 60 * 1000;

/** Bounded unknown-state retries before failing open to ordinary rules. */
export const CONFLICT_LOOKUP_RETRY_PREFIX = "conflict-lookup-retry:";
const CONFLICT_LOOKUP_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;
const CONFLICT_LOOKUP_MAX_ATTEMPTS = 5;
export const CONFLICT_LOOKUP_BUDGET_MS = 10 * 60 * 1000;

export function isConflictWaitMarker(error: string | null | undefined): boolean {
  return Boolean(error?.startsWith(CONFLICT_WAIT_PREFIX));
}

export function encodeConflictWait(firstSeenMs: number): string {
  return `${CONFLICT_WAIT_PREFIX}${firstSeenMs}`;
}

export function isConflictLookupRetryMarker(error: string | null | undefined): boolean {
  return Boolean(error?.startsWith(CONFLICT_LOOKUP_RETRY_PREFIX));
}

function encodeConflictLookupMarker(count: number, firstFailAt: number): string {
  return `${CONFLICT_LOOKUP_RETRY_PREFIX}${count}:${firstFailAt}`;
}

function conflictLookupBackoffMs(count: number): number {
  const index = Math.min(Math.max(count, 1), CONFLICT_LOOKUP_BACKOFF_MS.length) - 1;
  return CONFLICT_LOOKUP_BACKOFF_MS[index] ?? 300_000;
}

export type ConflictLookupDecision =
  { action: "requeue"; count: number; firstFailAt: number; backoffMs: number; marker: string } | { action: "exhaust" };

function parseConflictLookupMarker(
  error: string | null | undefined
): { count: number; firstFailAt: number } | undefined {
  if (!isConflictLookupRetryMarker(error) || !error) return undefined;
  const parts = error.slice(CONFLICT_LOOKUP_RETRY_PREFIX.length).split(":");
  const count = Number(parts[0]);
  const firstFailAt = Number(parts[1]);
  if (!Number.isFinite(count) || count < 1 || !Number.isFinite(firstFailAt)) return undefined;
  return { count, firstFailAt };
}

export function decideConflictLookupRetry(prevError: string | null | undefined, nowMs: number): ConflictLookupDecision {
  const prev = parseConflictLookupMarker(prevError);
  if (prev) {
    const count = prev.count + 1;
    if (count > CONFLICT_LOOKUP_MAX_ATTEMPTS || nowMs - prev.firstFailAt >= CONFLICT_LOOKUP_BUDGET_MS) {
      return { action: "exhaust" };
    }
    return {
      action: "requeue",
      count,
      firstFailAt: prev.firstFailAt,
      backoffMs: conflictLookupBackoffMs(count),
      marker: encodeConflictLookupMarker(count, prev.firstFailAt),
    };
  }
  // Also bound a conflict-wait park that somehow re-enters lookup: treat the
  // wait's firstSeen as the budget start so an unknown state cannot spin.
  if (isConflictWaitMarker(prevError) && prevError) {
    const firstSeen = Number(prevError.slice(CONFLICT_WAIT_PREFIX.length).split(":")[0]);
    if (Number.isFinite(firstSeen)) {
      if (nowMs - firstSeen >= CONFLICT_LOOKUP_BUDGET_MS) return { action: "exhaust" };
      return {
        action: "requeue",
        count: 1,
        firstFailAt: firstSeen,
        backoffMs: conflictLookupBackoffMs(1),
        marker: encodeConflictLookupMarker(1, firstSeen),
      };
    }
  }
  return {
    action: "requeue",
    count: 1,
    firstFailAt: nowMs,
    backoffMs: conflictLookupBackoffMs(1),
    marker: encodeConflictLookupMarker(1, nowMs),
  };
}

/** Only `mergeable === false` is a confirmed conflict. Nothing else infers one. */
function isConfirmedMergeConflict(pr: Pick<Pull, "mergeable">): boolean {
  return pr.mergeable === false;
}

export type MergeConflictState =
  { state: "conflict"; pr: Pull } | { state: "clear"; pr: Pull } | { state: "unknown"; pr?: Pull };

export async function resolveMergeConflictState(
  api: Pick<import("./review.ts").ReviewApi, "getPR">,
  owner: string,
  repo: string,
  prNumber: number,
  logger?: (message: string) => void
): Promise<MergeConflictState> {
  let pr: Pull;
  try {
    pr = await api.getPR(owner, repo, prNumber);
  } catch (err) {
    logger?.(`conflict lookup failed for ${owner}/${repo}#${prNumber}: ${errorMessage(err)}`);
    return { state: "unknown" };
  }
  // Closed/merged pulls are not conflicts; ordinary eligibility skips them.
  if (pr.state !== "open" || pr.merged) return { state: "clear", pr };
  if (isConfirmedMergeConflict(pr)) return { state: "conflict", pr };
  if (pr.mergeable === true) return { state: "clear", pr };
  // `null`/`undefined` (still calculating), generic `blocked`, stale base,
  // and missing CI are unknown, never a conflict.
  return { state: "unknown", pr };
}

/** Push branch for a `refs/heads/<branch>` ref, or undefined for tags/deletes. */
function pushBranchOf(ref: string | undefined): string | undefined {
  if (typeof ref !== "string" || !ref.startsWith("refs/heads/")) return undefined;
  const branch = ref.slice("refs/heads/".length);
  return branch ? branch : undefined;
}

/**
 * Target-push reconcile for conflict-parked reviews.
 *
 * Lists open pulls whose *actual* target (`base.ref`) equals the pushed
 * branch (including non-default targets), and for each PR with a parked
 * conflict wait re-enqueues the live head through the ordinary CI gate.
 * A cleared conflict promotes the same-SHA row (dedupe promotes, not
 * swallows); a persisting conflict refreshes the park; CI-not-ready parks
 * as a CI wait. PRs without a parked wait create no review. Duplicate
 * deliveries coalesce via the ledger's per-effect retry guard.
 */
export async function wakeConflictWaitsForPush(opts: {
  pushRef: string | undefined;
  owner: string;
  repo: string;
  api: {
    listOpenPulls: (owner: string, repo: string) => Promise<Pull[]>;
    getPR: (owner: string, repo: string, n: number) => Promise<Pull>;
  } & Record<string, unknown>;
  review: {
    enqueue: (
      job: import("./types.ts").ReviewJob,
      opts?: import("./review_jobs.ts").EnqueueReviewOpts
    ) => import("./queue.ts").EnqueueResult | Promise<import("./queue.ts").EnqueueResult>;
    listRowsForNumber?: (
      owner: string,
      repo: string,
      n: number,
      limit?: number
    ) => Promise<{ error?: string | null; state?: string }[]>;
  };
  ciHome: string;
  logger?: (message: string) => void;
  nowMs?: number;
}): Promise<{ woken: number; kept: number }> {
  const branch = pushBranchOf(opts.pushRef);
  if (!branch) return { woken: 0, kept: 0 };
  let pulls: Pull[];
  try {
    pulls = await opts.api.listOpenPulls(opts.owner, opts.repo);
  } catch (err) {
    opts.logger?.(`conflict push wake: listOpenPulls failed for ${opts.owner}/${opts.repo}: ${errorMessage(err)}`);
    return { woken: 0, kept: 0 };
  }
  let woken = 0;
  let kept = 0;
  const { enqueueReviewWithCiGate } = await import("./review_gate.ts");
  for (const pull of pulls) {
    try {
      if (pull.state !== "open" || pull.merged) continue;
      if ((pull.base?.ref ?? "") !== branch) continue;
      // Only reconcile PRs with a parked conflict wait; never invent work.
      let parked = false;
      try {
        if (typeof opts.review.listRowsForNumber === "function") {
          const rows = await opts.review.listRowsForNumber(opts.owner, opts.repo, pull.number, 10);
          parked = rows.some(
            (row) =>
              (row.state === "queued" || (row as { state?: string }).state === undefined) &&
              (isConflictWaitMarker(row.error ?? null) || isConflictLookupRetryMarker(row.error ?? null))
          );
          // Fall back to treating any queued row check via list when the
          // shape differs (Pg rows carry state); absent means not parked.
          if (!parked && rows.length > 0) {
            parked = rows.some(
              (row) => isConflictWaitMarker(row.error ?? null) || isConflictLookupRetryMarker(row.error ?? null)
            );
          }
        }
      } catch {
        parked = false;
      }
      if (!parked) continue;
      // Re-read the live PR so the wake reflects the post-push merge state.
      let live: Pull = pull;
      try {
        live = await opts.api.getPR(opts.owner, opts.repo, pull.number);
      } catch (err) {
        opts.logger?.(
          `conflict push wake: getPR failed for ${opts.owner}/${opts.repo}#${pull.number}: ${errorMessage(err)}`
        );
        continue;
      }
      if (live.state !== "open" || live.merged) continue;
      const job: import("./types.ts").ReviewJob = {
        delivery: `conflict-push-${branch}-${live.head.sha}`,
        owner: opts.owner,
        repo: opts.repo,
        prNumber: live.number,
        action: "synchronize",
        headSha: live.head.sha,
        receivedAt: new Date().toISOString(),
        ...(live.updated_at ? { prUpdatedAt: live.updated_at } : {}),
      };
      const result = await enqueueReviewWithCiGate(opts.review, job, {
        ciApi: opts.api as never,
        home: opts.ciHome,
        logger: opts.logger,
        ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
        ...(live.base?.ref ? { baseBranch: live.base.ref } : {}),
      });
      if (result.queued) woken += 1;
      else kept += 1;
      opts.logger?.(`${result.queued ? "woke" : "kept"} ${result.key} via target push ${branch}`);
    } catch (err) {
      opts.logger?.(`conflict push wake failed for #${pull.number}: ${errorMessage(err)}`);
    }
  }
  return { woken, kept };
}

/**
 * Retarget/edit reconcile for a single parked PR. Only wakes when a
 * conflict wait is parked; otherwise stays a skip (human edits never wake
 * the reviewer through this path).
 */
async function wakeConflictWaitForPull(opts: {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  prUpdatedAt?: string;
  baseBranch?: string;
  api: {
    getPR: (owner: string, repo: string, n: number) => Promise<Pull>;
  } & Record<string, unknown>;
  review: {
    enqueue: (
      job: import("./types.ts").ReviewJob,
      opts?: import("./review_jobs.ts").EnqueueReviewOpts
    ) => import("./queue.ts").EnqueueResult | Promise<import("./queue.ts").EnqueueResult>;
    listRowsForNumber?: (
      owner: string,
      repo: string,
      n: number,
      limit?: number
    ) => Promise<{ error?: string | null; state?: string }[]>;
  };
  ciHome: string;
  logger?: (message: string) => void;
  nowMs?: number;
  delivery?: string;
}): Promise<{ queued: boolean; key: string } | undefined> {
  let parked = false;
  try {
    if (typeof opts.review.listRowsForNumber === "function") {
      const rows = await opts.review.listRowsForNumber(opts.owner, opts.repo, opts.prNumber, 10);
      parked = rows.some(
        (row) => isConflictWaitMarker(row.error ?? null) || isConflictLookupRetryMarker(row.error ?? null)
      );
    }
  } catch {
    parked = false;
  }
  if (!parked) return undefined;
  const { enqueueReviewWithCiGate } = await import("./review_gate.ts");
  const job: import("./types.ts").ReviewJob = {
    delivery: opts.delivery ?? `conflict-retarget-${opts.owner}/${opts.repo}#${opts.prNumber}:${opts.headSha}`,
    owner: opts.owner,
    repo: opts.repo,
    prNumber: opts.prNumber,
    action: "synchronize",
    headSha: opts.headSha,
    receivedAt: new Date().toISOString(),
    ...(opts.prUpdatedAt ? { prUpdatedAt: opts.prUpdatedAt } : {}),
  };
  const result = await enqueueReviewWithCiGate(opts.review, job, {
    ciApi: opts.api as never,
    home: opts.ciHome,
    logger: opts.logger,
    ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
    ...(opts.baseBranch ? { baseBranch: opts.baseBranch } : {}),
  });
  return result;
}

export function conflictReason(pr: Pick<Pull, "mergeable">): string | undefined {
  return pr.mergeable === false ? MERGE_CONFLICT_WAIT_REASON : undefined;
}

export type ConflictGetPR = { getPR: (o: string, r: string, n: number) => Promise<Pull> };

export async function parkIfConflicted(
  queue: {
    enqueue: (job: import("./types.ts").ReviewJob, opts?: import("./review_jobs.ts").EnqueueReviewOpts) => unknown;
  },
  job: import("./types.ts").ReviewJob,
  getPR: ConflictGetPR["getPR"] | undefined,
  logger?: (m: string) => void,
  nowMs?: number
): Promise<unknown | undefined> {
  if (typeof getPR !== "function") return undefined;
  let pr: Pull | undefined;
  try {
    pr = await getPR(job.owner, job.repo, job.prNumber);
  } catch (err) {
    logger?.(`conflict gate: PR read failed for ${job.owner}/${job.repo}#${job.prNumber}: ${errorMessage(err)}`);
    return undefined;
  }
  if (pr?.state === "open" && !pr.merged && pr.mergeable === false) {
    const at = nowMs ?? Date.now();
    logger?.(`conflict gate: parking ${job.owner}/${job.repo}#${job.prNumber}@${job.headSha}`);
    return queue.enqueue(job, {
      waitUntilMs: at + CONFLICT_WAIT_FALLBACK_MS,
      waitMarker: encodeConflictWait(at),
      nowMs: at,
    });
  }
  return undefined;
}

export async function holdIfConflicted(
  queue: {
    enqueue: (job: import("./types.ts").ReviewJob, opts?: import("./review_jobs.ts").EnqueueReviewOpts) => unknown;
  },
  job: import("./types.ts").ReviewJob,
  key: string,
  getPR: ConflictGetPR["getPR"] | undefined,
  logger?: (m: string) => void,
  nowMs?: number
): Promise<{ key: string; queued: false; waiting: true } | undefined> {
  if (typeof getPR !== "function") return undefined;
  try {
    const pr = await getPR(job.owner, job.repo, job.prNumber);
    if (pr?.state === "open" && !pr.merged && pr.mergeable === false) {
      const at = nowMs ?? Date.now();
      logger?.(`CI wake: still conflicted ${key}, keeping conflict wait`);
      await queue.enqueue(job, {
        waitUntilMs: at + CONFLICT_WAIT_FALLBACK_MS,
        waitMarker: encodeConflictWait(at),
        nowMs: at,
      });
      return { key, queued: false, waiting: true };
    }
  } catch (err) {
    logger?.(`CI wake conflict recheck failed open for ${key}: ${errorMessage(err)}`);
  }
  return undefined;
}

export async function requeueIfConflicted(
  store: { requeueInfra: (id: number, by: string, ms: number, m: string, at: Date, x: null) => Promise<boolean> },
  api: ConflictGetPR,
  row: { id: number; owner: string; repo: string; prNumber: number; jobKey: string },
  leasedBy: string,
  nowMs: number,
  logger?: (m: string) => void
): Promise<boolean> {
  try {
    const c = await resolveMergeConflictState(api, row.owner, row.repo, row.prNumber, logger);
    if (c.state !== "conflict") return false;
    const ok = await store.requeueInfra(
      row.id,
      leasedBy,
      CONFLICT_WAIT_FALLBACK_MS,
      encodeConflictWait(nowMs),
      new Date(nowMs),
      null
    );
    logger?.(
      ok ? `${row.jobKey} conflict wait: ${MERGE_CONFLICT_WAIT_REASON}` : `${row.jobKey} conflict wait requeue failed`
    );
    return true;
  } catch (err) {
    logger?.(`${row.jobKey} conflict recheck failed open: ${errorMessage(err)}`);
    return false;
  }
}

async function editedWake(input: {
  api: never;
  review: never;
  ciHome: string;
  logger?: (m: string) => void;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  prUpdatedAt?: string;
  baseBranch?: string;
  delivery: string;
}): Promise<{ queued: boolean; key: string } | undefined> {
  try {
    const w = await wakeConflictWaitForPull({ ...input, api: input.api as never, review: input.review as never });
    if (w) input.logger?.(`${w.queued ? "woke" : "kept"} ${w.key} via retarget edited`);
    return w;
  } catch (err) {
    input.logger?.(`conflict retarget reconcile failed: ${errorMessage(err)}`);
    return undefined;
  }
}

async function pushWake(input: {
  pushRef: string | undefined;
  owner: string;
  repo: string;
  api: never;
  review: never;
  ciHome: string;
  logger?: (m: string) => void;
}): Promise<{ woken: number; kept: number }> {
  try {
    const r = await wakeConflictWaitsForPush({ ...input, api: input.api as never, review: input.review as never });
    if (r.woken > 0 || r.kept > 0)
      input.logger?.(
        `conflict push reconcile ${input.owner}/${input.repo}@${input.pushRef} woken=${r.woken} kept=${r.kept}`
      );
    return r;
  } catch (err) {
    input.logger?.(`conflict push reconcile failed: ${errorMessage(err)}`);
    return { woken: 0, kept: 0 };
  }
}

async function settleClosed(
  sits: unknown,
  queue: unknown,
  owner: string,
  repo: string,
  n: number,
  logger?: (m: string) => void,
  opts?: { api?: unknown }
): Promise<{ deferred: boolean }> {
  try {
    const { settleReviewsForClosedPull } = await import("./worker_webhook.ts");
    // Deferred-aware pre-settle: thread the forge `api` through so the live-PR
    // probe runs before any mark/cancel. An unreadable forge defers (keeps
    // rows) and an open-again PR skips/clears, matching the authoritative
    // worker-router settle that runs next on the same ledger. Ignoring the
    // return stays safe because no cancel happened in those cases.
    return await (
      settleReviewsForClosedPull as unknown as (
        s: unknown,
        q: unknown,
        o: string,
        r: string,
        x: number,
        l?: (m: string) => void,
        o2?: { api?: unknown }
      ) => Promise<{ deferred: boolean }>
    )(sits, queue, owner, repo, n, logger, opts?.api !== undefined ? { api: opts.api } : undefined);
  } catch {
    /* best-effort */
  }
  return { deferred: false };
}

export async function settleClosedFromBody(
  sits: unknown,
  queue: unknown,
  rawBody: Uint8Array,
  logger?: (m: string) => void,
  opts?: { api?: unknown }
): Promise<{ deferred: boolean }> {
  try {
    const { parsePullRequestPayload } = await import("./webhook.ts");
    const q = parsePullRequestPayload(rawBody);
    const [o, r] = q.repository.full_name.split("/");
    if (o && r) return await settleClosed(sits, queue, o, r, q.pull_request.number, logger, opts);
  } catch {
    /* best-effort */
  }
  return { deferred: false };
}

export async function editedWakeFromBody(input: {
  api: never;
  review: never;
  ciHome: string;
  logger?: (m: string) => void;
  rawBody: Uint8Array;
  delivery: string;
}): Promise<{ queued: boolean; key: string } | undefined> {
  const { parsePullRequestPayload } = await import("./webhook.ts");
  const q = parsePullRequestPayload(input.rawBody);
  const [o, r] = q.repository.full_name.split("/");
  if (!o || !r) return undefined;
  return editedWake({
    api: input.api,
    review: input.review,
    ciHome: input.ciHome,
    logger: input.logger,
    owner: o,
    repo: r,
    prNumber: q.pull_request.number,
    headSha: q.pull_request.head?.sha ?? "",
    ...(q.pull_request.updated_at ? { prUpdatedAt: q.pull_request.updated_at } : {}),
    ...(typeof q.pull_request.base?.ref === "string" && q.pull_request.base.ref
      ? { baseBranch: q.pull_request.base.ref }
      : {}),
    delivery: input.delivery,
  });
}

export async function pushWakeFromBody(input: {
  pushRef: string | undefined;
  fullName: string | undefined;
  api: never;
  review: never;
  ciHome: string;
  logger?: (m: string) => void;
}): Promise<{ woken: number; kept: number }> {
  const [o, r] = (input.fullName ?? "").split("/");
  if (!o || !r) return { woken: 0, kept: 0 };
  return pushWake({
    pushRef: input.pushRef,
    owner: o,
    repo: r,
    api: input.api,
    review: input.review,
    ciHome: input.ciHome,
    logger: input.logger,
  });
}
