/**
 * Router integration for the ordinary follow-up CI hold.
 *
 * Keeps `github_webhook.ts` and `server.ts` under the file-size ratchet by
 * owning the hold-or-enqueue branch and the bounded recovery tick. Holds
 * live in `followup_ci_holds` (Postgres; memory store only when no `sql`
 * client is present, i.e. tests). The normal ledger only ever sees the
 * single released ordinary evaluation.
 */
import {
  decideFollowUpCiHold,
  deleteFollowUpCiHold,
  FOLLOWUP_CI_HOLD_FALLBACK_MS,
  findFollowUpCiHold,
  followUpHoldKey,
  insertFollowUpCiHoldIfMissing,
  listFollowUpCiHolds,
  rearmFollowUpCiHold,
} from "./followup_ci_hold.ts";
import type { RouterSitStore } from "./router_sits.ts";
import { isQueueUnavailable } from "./sql_client.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import { type WorkerHarnessResolver, workerHarnessForWake } from "./worker_harness.ts";

type WorkerEnqueue = {
  enqueue: (
    job: IssueJob
  ) =>
    | { key: string; queued: boolean; deferred?: boolean }
    | Promise<{ key: string; queued: boolean; deferred?: boolean }>;
};

type HoldApi = {
  getPR?: (
    owner: string,
    repo: string,
    index: number
  ) => Promise<{
    number: number;
    state: string;
    merged?: boolean;
    head: { sha: string; ref: string; repo?: { full_name?: string } | null };
    base: { ref: string };
    title?: string;
    body?: string | null;
  }>;
  getIssue?: (owner: string, repo: string, issueNumber: number) => Promise<{ state: string }>;
} & Record<string, unknown>;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function latchGeneration(holdStore: object, owner: string, repo: string, issueNumber: number): Promise<number> {
  try {
    const reader = (
      holdStore as {
        readIssueSkipLatch?: (owner: string, repo: string, issueNumber: number) => Promise<{ generation?: unknown }>;
      }
    ).readIssueSkipLatch;
    if (typeof reader !== "function") return 0;
    const latch = await reader.call(holdStore, owner, repo, issueNumber);
    const gen = (latch as { generation?: unknown } | undefined)?.generation;
    return typeof gen === "number" && Number.isFinite(gen) ? Math.trunc(gen) : 0;
  } catch {
    return 0;
  }
}

async function clearSit(
  sits: RouterSitStore | undefined,
  owner: string,
  repo: string,
  issueNumber: number
): Promise<void> {
  try {
    await sits?.clear(owner, repo, issueNumber);
  } catch {
    // Best-effort.
  }
}

async function rememberMutex(
  sits: RouterSitStore | undefined,
  owner: string,
  repo: string,
  issueNumber: number
): Promise<void> {
  try {
    await sits?.remember(owner, repo, issueNumber, "repo-mutex");
  } catch {
    // Best-effort.
  }
}

function holdJobFor(
  partial: Omit<IssueJob, "delivery" | "receivedAt">,
  delivery: string,
  receivedAt: string
): IssueJob {
  const { trigger, ...rest } = partial as Omit<IssueJob, "delivery" | "receivedAt"> & {
    trigger?: IssueJob["trigger"];
  };
  const cleanTrigger =
    trigger && typeof trigger === "object" && trigger.event === "workflow_job"
      ? { event: "workflow_job", sender: trigger.sender }
      : trigger;
  return {
    ...(rest as Omit<IssueJob, "delivery" | "receivedAt" | "trigger">),
    ...(cleanTrigger ? { trigger: cleanTrigger as IssueJob["trigger"] } : {}),
    delivery,
    receivedAt,
  } as IssueJob;
}

/**
 * Hold-or-enqueue branch for otherwise eligible ordinary `workflow_job` /
 * `workflow_run` follow-ups. Holds one durable wake per head while CI is
 * pending with no feedback; further equivalent completions while pending
 * consume no worker slots. Settlement (including green) releases one
 * ordinary evaluation. Every fallback admits as today.
 */
export async function enqueueWorkflowFollowUpsWithHold(opts: {
  holdStore: object;
  workerQueue: WorkerEnqueue;
  sits?: RouterSitStore;
  api: HoldApi;
  jobs: Omit<IssueJob, "delivery" | "receivedAt">[];
  payloadHeadSha?: string | null;
  payloadHeadBranch?: string | null;
  policy: { botUsername: string; harnessMode?: string; forgeKind?: string };
  logger: (message: string) => void;
  home: string;
  forgeKind?: string | undefined;
  defaultBranch?: string | undefined;
  delivery: string;
  followupDelivery: string;
  receivedAt: string;
  nowMs?: number;
  /**
   * Selected worker Job harness override for this wake (`pi` holds).
   * When absent the worker template is read when configured, otherwise the
   * router `policy.harnessMode` fallback is preserved. Re-evaluated on
   * every wake; legacy/unknown (including a failed lookup) admits.
   */
  workerHarnessMode?: string | undefined;
  /** Injected worker-harness resolver (tests); a throw admits this wake. */
  resolveWorkerHarness?: WorkerHarnessResolver | undefined;
  /** Test seam for the hold predicate; defaults to the live CI/feedback decision. */
  decideHold?: typeof decideFollowUpCiHold;
}): Promise<Response> {
  const nowMs = opts.nowMs ?? Date.now();
  const logger = opts.logger;
  if (opts.jobs.length === 0) return json(202, { queued: false });
  const api = opts.api;
  const canInspect =
    typeof api.getPR === "function" &&
    (typeof (api as Record<string, unknown>).listCommitStatuses === "function" ||
      typeof (api as Record<string, unknown>).listCheckRuns === "function" ||
      typeof (api as Record<string, unknown>).listActionJobs === "function");
  const results: Array<{ key: string; queued: boolean; deferred?: boolean }> = [];
  const heldKeys = new Set<string>();
  const decideHold = opts.decideHold ?? decideFollowUpCiHold;
  const workerHarness = await workerHarnessForWake({
    workerHarnessMode: opts.workerHarnessMode,
    resolveWorkerHarness: opts.resolveWorkerHarness,
    fallbackMode: opts.policy.harnessMode,
  });
  for (const partial of opts.jobs) {
    const prNumber = partial.prNumber ?? 0;
    const liveHeadSha = (partial.headSha ?? "").trim();
    const payloadSha = (opts.payloadHeadSha ?? "").trim();
    if (!prNumber || !liveHeadSha || !payloadSha || payloadSha.toLowerCase() !== liveHeadSha.toLowerCase()) {
      if (payloadSha && liveHeadSha && payloadSha.toLowerCase() !== liveHeadSha.toLowerCase()) {
        logger(
          `followup-ci-hold fallback admission for ${partial.owner}/${partial.repo}#${prNumber}: branch-only or stale head keeps today's behavior`
        );
      }
      const job: IssueJob = { ...partial, delivery: opts.followupDelivery, receivedAt: opts.receivedAt };
      const result = await opts.workerQueue.enqueue(job);
      logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${job.delivery}`);
      if (result.queued) await clearSit(opts.sits, job.owner, job.repo, job.issueNumber);
      results.push({
        key: result.key,
        queued: result.queued,
        ...(result.deferred ? { deferred: result.deferred } : {}),
      });
      continue;
    }
    if (!canInspect) {
      logger(
        `followup-ci-hold fallback admission for ${partial.owner}/${partial.repo}#${prNumber}: incomplete CI evidence keeps today's behavior`
      );
      const job: IssueJob = { ...partial, delivery: opts.followupDelivery, receivedAt: opts.receivedAt };
      const result = await opts.workerQueue.enqueue(job);
      logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${job.delivery}`);
      if (result.queued) await clearSit(opts.sits, job.owner, job.repo, job.issueNumber);
      results.push({
        key: result.key,
        queued: result.queued,
        ...(result.deferred ? { deferred: result.deferred } : {}),
      });
      continue;
    }
    let pr:
      | {
          number: number;
          state: string;
          merged?: boolean;
          head: { sha: string; ref: string; repo?: { full_name?: string } | null };
          base: { ref: string };
        }
      | undefined;
    try {
      pr = (await api.getPR?.(partial.owner, partial.repo, prNumber)) as typeof pr;
    } catch (err) {
      logger(
        `followup-ci-hold fallback admission for ${partial.owner}/${partial.repo}#${prNumber}: unavailable reads keep today's behavior: ${errorMessage(err)}`
      );
      const job: IssueJob = { ...partial, delivery: opts.followupDelivery, receivedAt: opts.receivedAt };
      const result = await opts.workerQueue.enqueue(job);
      logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${job.delivery}`);
      results.push({
        key: result.key,
        queued: result.queued,
        ...(result.deferred ? { deferred: result.deferred } : {}),
      });
      continue;
    }
    if (!pr || pr.state !== "open" || pr.merged) {
      try {
        await deleteFollowUpCiHold(opts.holdStore, followUpHoldKey(partial.owner, partial.repo, prNumber, liveHeadSha));
      } catch {
        // Best-effort.
      }
      logger(`followup-ci-hold closed PR for ${partial.owner}/${partial.repo}#${prNumber}: keeps today's behavior`);
      const job: IssueJob = { ...partial, delivery: opts.followupDelivery, receivedAt: opts.receivedAt };
      const result = await opts.workerQueue.enqueue(job);
      logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${job.delivery}`);
      results.push({
        key: result.key,
        queued: result.queued,
        ...(result.deferred ? { deferred: result.deferred } : {}),
      });
      continue;
    }
    if ((pr.head.sha ?? "").trim().toLowerCase() !== liveHeadSha.toLowerCase()) {
      logger(
        `followup-ci-hold fallback admission for ${partial.owner}/${partial.repo}#${prNumber}: successor head keeps today's behavior`
      );
      const job: IssueJob = { ...partial, delivery: opts.followupDelivery, receivedAt: opts.receivedAt };
      const result = await opts.workerQueue.enqueue(job);
      logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${job.delivery}`);
      results.push({
        key: result.key,
        queued: result.queued,
        ...(result.deferred ? { deferred: result.deferred } : {}),
      });
      continue;
    }
    const decision = await decideHold({
      api: api as Record<string, unknown>,
      owner: partial.owner,
      repo: partial.repo,
      prNumber,
      issueNumber: partial.issueNumber,
      pr,
      jobHeadSha: opts.payloadHeadSha,
      jobHeadBranch: opts.payloadHeadBranch,
      defaultBranch: opts.defaultBranch,
      botUsername: opts.policy.botUsername,
      forgeKind: opts.forgeKind ?? opts.policy.forgeKind ?? "github",
      harnessMode: workerHarness,
      home: opts.home,
      log: logger,
      nowMs,
    });
    const holdKey = followUpHoldKey(partial.owner, partial.repo, prNumber, liveHeadSha);
    if (!decision.hold) {
      let existing: Awaited<ReturnType<typeof findFollowUpCiHold>>;
      try {
        existing = await findFollowUpCiHold(opts.holdStore, holdKey);
      } catch (err) {
        // Durability unreadable: fail open (enqueue as today) rather than
        // drop the wake or claim a wait that may not be durable.
        logger(
          `followup-ci-hold fallback admission for ${partial.owner}/${partial.repo}#${prNumber}: hold read failed keeps today's behavior: ${errorMessage(err)}`
        );
        const job: IssueJob = { ...partial, delivery: opts.followupDelivery, receivedAt: opts.receivedAt };
        const result = await opts.workerQueue.enqueue(job);
        logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${job.delivery}`);
        if (result.queued) await clearSit(opts.sits, job.owner, job.repo, job.issueNumber);
        results.push({
          key: result.key,
          queued: result.queued,
          ...(result.deferred ? { deferred: result.deferred } : {}),
        });
        continue;
      }
      if (existing) {
        await deleteFollowUpCiHold(opts.holdStore, holdKey);
        const release: IssueJob = holdJobFor(partial, opts.followupDelivery, opts.receivedAt);
        const result = await opts.workerQueue.enqueue(release);
        logger(`followup-ci-hold release ${holdKey} delivery=${release.delivery} (${decision.reason})`);
        logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${release.delivery}`);
        if (result.queued) await clearSit(opts.sits, release.owner, release.repo, release.issueNumber);
        results.push({
          key: result.key,
          queued: result.queued,
          ...(result.deferred ? { deferred: result.deferred } : {}),
        });
        continue;
      }
      const job: IssueJob = { ...partial, delivery: opts.followupDelivery, receivedAt: opts.receivedAt };
      const result = await opts.workerQueue.enqueue(job);
      logger(
        `followup-ci-hold fallback admission for ${partial.owner}/${partial.repo}#${prNumber}: ${decision.reason}`
      );
      logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${job.delivery}`);
      if (result.queued) await clearSit(opts.sits, job.owner, job.repo, job.issueNumber);
      results.push({
        key: result.key,
        queued: result.queued,
        ...(result.deferred ? { deferred: result.deferred } : {}),
      });
      continue;
    }
    const generation = await latchGeneration(opts.holdStore, partial.owner, partial.repo, partial.issueNumber);
    let inserted: boolean;
    try {
      inserted = await insertFollowUpCiHoldIfMissing(opts.holdStore, {
        jobKey: holdKey,
        owner: partial.owner,
        repo: partial.repo,
        prNumber,
        issueNumber: partial.issueNumber,
        headSha: liveHeadSha,
        delivery: opts.followupDelivery,
        generation,
        firstSeenMs: decision.firstSeenMs,
        waitUntilMs: decision.waitUntilMs,
      });
    } catch (err) {
      // Durable write failed: fail open (enqueue as today) and never claim
      // a `waiting` hold backed only by memory; a restart would lose it.
      // When the fallback enqueue also fails, return an error that permits
      // redelivery (the delivery stays unmarked) instead of a 202.
      logger(
        `followup-ci-hold fallback admission for ${partial.owner}/${partial.repo}#${prNumber}: hold write failed keeps today's behavior: ${errorMessage(err)}`
      );
      const job: IssueJob = { ...partial, delivery: opts.followupDelivery, receivedAt: opts.receivedAt };
      try {
        const result = await opts.workerQueue.enqueue(job);
        logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${job.delivery}`);
        if (result.queued) await clearSit(opts.sits, job.owner, job.repo, job.issueNumber);
        results.push({
          key: result.key,
          queued: result.queued,
          ...(result.deferred ? { deferred: result.deferred } : {}),
        });
      } catch (enqueueErr) {
        logger(
          `followup-ci-hold fallback enqueue failed for ${partial.owner}/${partial.repo}#${prNumber}: ${errorMessage(enqueueErr)}`
        );
        if (isQueueUnavailable(enqueueErr)) return json(503, { error: "queue unavailable" });
        return json(500, { error: "followup enqueue failed" });
      }
      continue;
    }
    if (inserted) {
      logger(
        `followup-ci-hold wait ${holdKey} delivery=${opts.followupDelivery} until=${new Date(decision.waitUntilMs).toISOString()} (pending CI, no feedback)`
      );
    } else {
      logger(`followup-ci-hold deduped ${holdKey} delivery=${opts.followupDelivery} (wait retained)`);
      await rememberMutex(opts.sits, partial.owner, partial.repo, partial.issueNumber);
    }
    heldKeys.add(holdKey);
    results.push({ key: holdKey, queued: false });
  }
  if (results.length === 1 && results[0]) {
    const only = results[0];
    if (!only.queued && heldKeys.has(only.key)) {
      return json(202, { queued: false, waiting: true, key: only.key });
    }
    return json(202, only);
  }
  return json(202, { queued: results.some((r) => r.queued), keys: results.map((r) => r.key) });
}

/**
 * Bounded recovery for held wakes. Survives restart via the durable table,
 * never extends on replays (only this tick re-arms), retains a future
 * opportunity while still pending, and honors close, pickup removal,
 * successor heads and generation changes.
 */
export async function recoverFollowUpCiHolds(opts: {
  holdStore: object;
  workerQueue: WorkerEnqueue;
  sits?: RouterSitStore;
  api: HoldApi;
  logger: (message: string) => void;
  home: string;
  botUsername: string;
  forgeKind?: string | undefined;
  harnessMode?: string | undefined;
  /**
   * Selected worker Job harness override for this tick (`pi` releases on
   * settlement). Same selection as webhook admission: template when
   * configured, otherwise the `harnessMode` fallback. Re-evaluated every
   * tick; legacy/unknown (including a failed lookup) keeps the wait.
   */
  workerHarnessMode?: string | undefined;
  /** Injected worker-harness resolver (tests); a throw keeps the wait. */
  resolveWorkerHarness?: WorkerHarnessResolver | undefined;
  defaultBranch?: string | undefined;
  nowMs?: number;
  limit?: number;
}): Promise<{ checked: number; released: number; rearmed: number; dropped: number }> {
  const nowMs = opts.nowMs ?? Date.now();
  const logger = opts.logger;
  const workerHarness = await workerHarnessForWake({
    workerHarnessMode: opts.workerHarnessMode,
    resolveWorkerHarness: opts.resolveWorkerHarness,
    fallbackMode: opts.harnessMode,
  });
  let holds: Array<{
    jobKey: string;
    owner: string;
    repo: string;
    prNumber: number;
    issueNumber: number;
    headSha: string;
    delivery: string;
    generation: number;
    firstSeenMs: number;
    waitUntilMs: number;
  }> = [];
  try {
    holds = await listFollowUpCiHolds(opts.holdStore);
  } catch (err) {
    logger(`followup-ci-hold recovery list failed: ${errorMessage(err)}`);
    return { checked: 0, released: 0, rearmed: 0, dropped: 0 };
  }
  const limit = opts.limit ?? 20;
  let checked = 0;
  let released = 0;
  let rearmed = 0;
  let dropped = 0;
  for (const hold of holds.slice(0, limit)) {
    checked++;
    let pr:
      | {
          number: number;
          state: string;
          merged?: boolean;
          head: { sha: string; ref: string; repo?: { full_name?: string } | null };
          base: { ref: string };
        }
      | undefined;
    try {
      pr = (await opts.api.getPR?.(hold.owner, hold.repo, hold.prNumber)) as typeof pr;
    } catch {
      logger(`followup-ci-hold recovery keeps ${hold.jobKey} (unavailable reads retain a future opportunity)`);
      if (nowMs >= hold.waitUntilMs) {
        await rearmFollowUpCiHold(opts.holdStore, hold.jobKey, nowMs + FOLLOWUP_CI_HOLD_FALLBACK_MS);
        rearmed++;
      }
      continue;
    }
    if (!pr || pr.state !== "open" || pr.merged) {
      await deleteFollowUpCiHold(opts.holdStore, hold.jobKey);
      logger(`followup-ci-hold drop ${hold.jobKey} (closed PR honors close)`);
      dropped++;
      continue;
    }
    if ((pr.head.sha ?? "").trim().toLowerCase() !== hold.headSha.trim().toLowerCase()) {
      await deleteFollowUpCiHold(opts.holdStore, hold.jobKey);
      logger(`followup-ci-hold drop ${hold.jobKey} (successor head honors head change)`);
      dropped++;
      continue;
    }
    const generation = await latchGeneration(opts.holdStore, hold.owner, hold.repo, hold.issueNumber);
    if (generation !== hold.generation) {
      await deleteFollowUpCiHold(opts.holdStore, hold.jobKey);
      logger(`followup-ci-hold drop ${hold.jobKey} (generation change honors pickup removal)`);
      dropped++;
      continue;
    }
    try {
      const issue = (await opts.api.getIssue?.(hold.owner, hold.repo, hold.issueNumber)) as
        | { state?: string }
        | undefined;
      if (issue && issue.state !== "open") {
        await deleteFollowUpCiHold(opts.holdStore, hold.jobKey);
        logger(`followup-ci-hold drop ${hold.jobKey} (closed issue honors close)`);
        dropped++;
        continue;
      }
    } catch {
      // Unavailable issue reads keep the wait.
    }
    const decision = await decideFollowUpCiHold({
      api: opts.api as Record<string, unknown>,
      owner: hold.owner,
      repo: hold.repo,
      prNumber: hold.prNumber,
      issueNumber: hold.issueNumber,
      pr,
      jobHeadSha: hold.headSha,
      jobHeadBranch: pr.head.ref,
      defaultBranch: opts.defaultBranch,
      botUsername: opts.botUsername,
      forgeKind: opts.forgeKind ?? "github",
      harnessMode: workerHarness,
      home: opts.home,
      log: () => undefined,
      nowMs,
    });
    if (!decision.hold) {
      await deleteFollowUpCiHold(opts.holdStore, hold.jobKey);
      const release: IssueJob = {
        delivery: hold.delivery || `followup-ci-hold-release-${nowMs}`,
        owner: hold.owner,
        repo: hold.repo,
        issueNumber: hold.issueNumber,
        action: "completed",
        title: "",
        body: "",
        htmlUrl: "",
        issueUpdatedAt: new Date(nowMs).toISOString(),
        defaultBranch: opts.defaultBranch ?? "",
        cloneUrl: "",
        receivedAt: new Date(nowMs).toISOString(),
        mode: "follow-up",
        prNumber: hold.prNumber,
        headSha: hold.headSha,
        trigger: { event: "workflow_job", sender: "workflow_job" },
      };
      try {
        const result = await opts.workerQueue.enqueue(release);
        logger(`followup-ci-hold release ${hold.jobKey} delivery=${release.delivery} (${decision.reason})`);
        logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${release.delivery}`);
        if (result.queued) await clearSit(opts.sits, release.owner, release.repo, release.issueNumber);
      } catch (err) {
        logger(`followup-ci-hold release failed for ${hold.jobKey}: ${errorMessage(err)}`);
      }
      released++;
      continue;
    }
    if (nowMs >= hold.waitUntilMs) {
      await rearmFollowUpCiHold(opts.holdStore, hold.jobKey, nowMs + FOLLOWUP_CI_HOLD_FALLBACK_MS);
      logger(`followup-ci-hold rearm ${hold.jobKey} (still pending retains a future opportunity)`);
      rearmed++;
    }
  }
  return { checked, released, rearmed, dropped };
}
