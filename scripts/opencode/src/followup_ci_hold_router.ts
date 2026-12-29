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
  type FollowUpCiHoldRow,
  findFollowUpCiHold,
  followUpHoldKey,
  insertFollowUpCiHoldIfMissing,
} from "./followup_ci_hold.ts";
import { readHoldLatchGeneration } from "./followup_ci_hold_eligibility.ts";
import { type HoldWorkerEnqueue, hasDurableWakeReader, releaseHoldDurably } from "./followup_ci_hold_release.ts";
import type { EscalationClaimStore } from "./review_escalations.ts";
import { clearSitBestEffort, type RouterSitStore, rememberSitBestEffort } from "./router_sits.ts";
import { isQueueUnavailable } from "./sql_client.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import { type WorkerHarnessResolver, workerHarnessForWake } from "./worker_harness.ts";

export { recoverFollowUpCiHolds } from "./followup_ci_hold_recovery.ts";

type WorkerEnqueue = HoldWorkerEnqueue;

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

function holdClaimMatches(row: FollowUpCiHoldRow, expected: FollowUpCiHoldRow): boolean {
  return (
    row.delivery === expected.delivery &&
    row.generation === expected.generation &&
    row.issueNumber === expected.issueNumber &&
    row.firstSeenMs === expected.firstSeenMs &&
    row.waitUntilMs === expected.waitUntilMs
  );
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

type HoldRouterOpts = {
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
  workerHarnessMode?: string | undefined;
  resolveWorkerHarness?: WorkerHarnessResolver | undefined;
  decideHold?: typeof decideFollowUpCiHold;
  sleep?: (ms: number) => Promise<void>;
};

async function admitOrdinary(
  opts: HoldRouterOpts,
  partial: Omit<IssueJob, "delivery" | "receivedAt">,
  label: string
): Promise<
  { ok: true; result: { key: string; queued: boolean; deferred?: boolean } } | { ok: false; response: Response }
> {
  const job: IssueJob = { ...partial, delivery: opts.followupDelivery, receivedAt: opts.receivedAt };
  try {
    const result = await opts.workerQueue.enqueue(job);
    opts.logger(label);
    opts.logger(`${result.queued ? "queued" : "deduped"} ${result.key} delivery=${job.delivery}`);
    if (result.queued) {
      await clearSitBestEffort(opts.sits, job.owner, job.repo, job.issueNumber, opts.logger);
    }
    return { ok: true, result };
  } catch (err) {
    opts.logger(
      `followup-ci-hold fallback enqueue failed for ${partial.owner}/${partial.repo}#${partial.prNumber ?? 0}: ${errorMessage(err)}`
    );
    if (isQueueUnavailable(err)) return { ok: false, response: json(503, { error: "queue unavailable" }) };
    return { ok: false, response: json(500, { error: "followup enqueue failed" }) };
  }
}

/**
 * Hold-or-enqueue branch for otherwise eligible ordinary `workflow_job` /
 * `workflow_run` follow-ups. Holds one durable wake per head while CI is
 * pending with no feedback; further equivalent completions while pending
 * consume no worker slots. Settlement (including green) releases one
 * ordinary evaluation. Every fallback admits as today.
 */
export async function enqueueWorkflowFollowUpsWithHold(opts: HoldRouterOpts): Promise<Response> {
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
      const label =
        payloadSha && liveHeadSha && payloadSha.toLowerCase() !== liveHeadSha.toLowerCase()
          ? `followup-ci-hold fallback admission for ${partial.owner}/${partial.repo}#${prNumber}: branch-only or stale head keeps today's behavior`
          : `followup-ci-hold admission ${partial.owner}/${partial.repo}#${prNumber}`;
      const admitted = await admitOrdinary(opts, partial, label);
      if (!admitted.ok) return admitted.response;
      results.push(admitted.result);
      continue;
    }
    if (!canInspect) {
      const admitted = await admitOrdinary(
        opts,
        partial,
        `followup-ci-hold fallback admission for ${partial.owner}/${partial.repo}#${prNumber}: incomplete CI evidence keeps today's behavior`
      );
      if (!admitted.ok) return admitted.response;
      results.push(admitted.result);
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
      const admitted = await admitOrdinary(
        opts,
        partial,
        `followup-ci-hold fallback admission for ${partial.owner}/${partial.repo}#${prNumber}: unavailable reads keep today's behavior: ${errorMessage(err)}`
      );
      if (!admitted.ok) return admitted.response;
      results.push(admitted.result);
      continue;
    }
    if (pr?.state !== "open" || pr.merged) {
      const holdKey = followUpHoldKey(partial.owner, partial.repo, prNumber, liveHeadSha);
      let existing: Awaited<ReturnType<typeof findFollowUpCiHold>>;
      try {
        existing = await findFollowUpCiHold(opts.holdStore, holdKey);
      } catch (err) {
        logger(`followup-ci-hold closed PR hold read failed for ${holdKey}: ${errorMessage(err)}`);
        if (isQueueUnavailable(err)) return json(503, { error: "queue unavailable" });
        return json(503, { error: "hold read failed" });
      }
      if (existing) {
        const release = holdJobFor(partial, opts.followupDelivery, opts.receivedAt);
        const outcome = await releaseHoldDurably({
          store: opts.holdStore,
          workerQueue: opts.workerQueue,
          hold: existing,
          job: release,
          logger,
          nowMs,
        });
        if (outcome.status === "released") {
          logger(`followup-ci-hold release ${holdKey} delivery=${release.delivery} (closed PR)`);
          logger(`${outcome.queued ? "queued" : "deduped"} ${outcome.key} delivery=${release.delivery}`);
          if (!outcome.holdChanged && (outcome.queued || outcome.holdDeleted)) {
            await clearSitBestEffort(opts.sits, release.owner, release.repo, release.issueNumber, logger);
          }
          results.push({
            key: outcome.key,
            queued: outcome.queued,
            ...(outcome.deferred ? { deferred: outcome.deferred } : {}),
          });
          continue;
        }
        if (outcome.status === "waiting") {
          if (!outcome.holdChanged) {
            await rememberSitBestEffort(
              opts.sits,
              partial.owner,
              partial.repo,
              partial.issueNumber,
              "repo-mutex",
              logger
            );
          }
          heldKeys.add(holdKey);
          results.push({ key: holdKey, queued: false });
          continue;
        }
        if (outcome.error && isQueueUnavailable(outcome.error)) return json(503, { error: "queue unavailable" });
        return json(503, { error: "followup hold release failed" });
      }
      const admitted = await admitOrdinary(
        opts,
        partial,
        `followup-ci-hold closed PR for ${partial.owner}/${partial.repo}#${prNumber}: keeps today's behavior`
      );
      if (!admitted.ok) return admitted.response;
      results.push(admitted.result);
      continue;
    }
    if ((pr.head.sha ?? "").trim().toLowerCase() !== liveHeadSha.toLowerCase()) {
      const admitted = await admitOrdinary(
        opts,
        partial,
        `followup-ci-hold fallback admission for ${partial.owner}/${partial.repo}#${prNumber}: successor head keeps today's behavior`
      );
      if (!admitted.ok) return admitted.response;
      results.push(admitted.result);
      continue;
    }
    const escalationClaims =
      (opts.holdStore as { escalations?: EscalationClaimStore }).escalations ??
      (opts.workerQueue as { escalations?: EscalationClaimStore }).escalations;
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
      ...(escalationClaims ? { escalationClaims } : {}),
      log: logger,
      nowMs,
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
    });
    const holdKey = followUpHoldKey(partial.owner, partial.repo, prNumber, liveHeadSha);
    if (!decision.hold) {
      let existing: Awaited<ReturnType<typeof findFollowUpCiHold>>;
      try {
        existing = await findFollowUpCiHold(opts.holdStore, holdKey);
      } catch (err) {
        logger(
          `followup-ci-hold fallback admission for ${partial.owner}/${partial.repo}#${prNumber}: hold read failed: ${errorMessage(err)}`
        );
        if (isQueueUnavailable(err)) return json(503, { error: "queue unavailable" });
        return json(503, { error: "hold read failed" });
      }
      if (existing) {
        const release = holdJobFor(partial, opts.followupDelivery, opts.receivedAt);
        const outcome = await releaseHoldDurably({
          store: opts.holdStore,
          workerQueue: opts.workerQueue,
          hold: existing,
          job: release,
          logger,
          nowMs,
        });
        if (outcome.status === "released") {
          logger(`followup-ci-hold release ${holdKey} delivery=${release.delivery} (${decision.reason})`);
          logger(`${outcome.queued ? "queued" : "deduped"} ${outcome.key} delivery=${release.delivery}`);
          if (!outcome.holdChanged && (outcome.queued || outcome.holdDeleted)) {
            await clearSitBestEffort(opts.sits, release.owner, release.repo, release.issueNumber, logger);
          }
          results.push({
            key: outcome.key,
            queued: outcome.queued,
            ...(outcome.deferred ? { deferred: outcome.deferred } : {}),
          });
          continue;
        }
        if (outcome.status === "waiting") {
          logger(
            `followup-ci-hold retain ${holdKey} release deferred delivery=${release.delivery}: ${outcome.reason ?? "hold retained"}`
          );
          if (!outcome.holdChanged) {
            await rememberSitBestEffort(
              opts.sits,
              partial.owner,
              partial.repo,
              partial.issueNumber,
              "repo-mutex",
              logger
            );
          }
          heldKeys.add(holdKey);
          results.push({ key: holdKey, queued: false });
          continue;
        }
        logger(`followup-ci-hold release failed ${holdKey}: ${outcome.reason ?? "neither hold nor wake durable"}`);
        if (outcome.error && isQueueUnavailable(outcome.error)) return json(503, { error: "queue unavailable" });
        return json(503, { error: "followup hold release failed" });
      }
      const admitted = await admitOrdinary(
        opts,
        partial,
        `followup-ci-hold fallback admission for ${partial.owner}/${partial.repo}#${prNumber}: ${decision.reason}`
      );
      if (!admitted.ok) return admitted.response;
      results.push(admitted.result);
      continue;
    }
    if (!hasDurableWakeReader(opts.holdStore)) {
      const admitted = await admitOrdinary(
        opts,
        partial,
        `followup-ci-hold fallback admission for ${partial.owner}/${partial.repo}#${prNumber}: hold store cannot confirm durable wake keeps today's behavior`
      );
      if (!admitted.ok) return admitted.response;
      results.push(admitted.result);
      continue;
    }
    const latch = await readHoldLatchGeneration(opts.holdStore, partial.owner, partial.repo, partial.issueNumber);
    if (!latch.ok) {
      const admitted = await admitOrdinary(
        opts,
        partial,
        `followup-ci-hold fallback admission for ${partial.owner}/${partial.repo}#${prNumber}: latch read failed keeps today's behavior`
      );
      if (!admitted.ok) return admitted.response;
      results.push(admitted.result);
      continue;
    }
    const holdRow = {
      jobKey: holdKey,
      owner: partial.owner,
      repo: partial.repo,
      prNumber,
      issueNumber: partial.issueNumber,
      headSha: liveHeadSha,
      delivery: opts.followupDelivery,
      generation: latch.generation,
      firstSeenMs: decision.firstSeenMs,
      waitUntilMs: decision.waitUntilMs,
    };
    let inserted: boolean;
    try {
      inserted = await insertFollowUpCiHoldIfMissing(opts.holdStore, holdRow, true);
    } catch (err) {
      logger(
        `followup-ci-hold hold write failed for ${partial.owner}/${partial.repo}#${prNumber}: ${errorMessage(err)}`
      );
      let durable: Awaited<ReturnType<typeof findFollowUpCiHold>>;
      try {
        durable = await findFollowUpCiHold(opts.holdStore, holdKey);
      } catch (rereadErr) {
        logger(`followup-ci-hold claim reread failed for ${holdKey}: ${errorMessage(rereadErr)}`);
        if (isQueueUnavailable(rereadErr)) return json(503, { error: "queue unavailable" });
        return json(503, { error: "hold write failed" });
      }
      if (durable) {
        if (!holdClaimMatches(durable, holdRow)) {
          logger(`followup-ci-hold hold refresh unconfirmed for ${holdKey}: stale row retained for replay`);
          return json(503, { error: "hold write failed" });
        }
        logger(
          `followup-ci-hold wait ${holdKey} delivery=${opts.followupDelivery} until=${new Date(durable.waitUntilMs).toISOString()} (claim committed)`
        );
        await rememberSitBestEffort(opts.sits, partial.owner, partial.repo, partial.issueNumber, "repo-mutex", logger);
        heldKeys.add(holdKey);
        results.push({ key: holdKey, queued: false });
        continue;
      }
      const admitted = await admitOrdinary(
        opts,
        partial,
        `followup-ci-hold fallback admission for ${partial.owner}/${partial.repo}#${prNumber}: hold write failed keeps today's behavior: ${errorMessage(err)}`
      );
      if (!admitted.ok) return admitted.response;
      results.push(admitted.result);
      continue;
    }
    if (inserted) {
      logger(
        `followup-ci-hold wait ${holdKey} delivery=${opts.followupDelivery} until=${new Date(decision.waitUntilMs).toISOString()} (pending CI, no feedback)`
      );
    } else {
      logger(`followup-ci-hold wait ${holdKey} delivery=${opts.followupDelivery} (pending CI refreshed)`);
    }
    await rememberSitBestEffort(opts.sits, partial.owner, partial.repo, partial.issueNumber, "repo-mutex", logger);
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
