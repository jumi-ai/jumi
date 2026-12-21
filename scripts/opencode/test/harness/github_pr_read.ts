import { attachGithubPrReadEvidence, GITHUB_PR_READ_EXHAUSTED_REASON } from "../../src/github_pr_read.ts";
import { isGithubPrReadInfraMarker, isInfraRetryMarker, parseInfraMarker } from "../../src/infra.ts";
import type { ReviewJobRecord, ReviewJobStore } from "../../src/review_jobs.ts";
import { reclaimExpiredJobs } from "../../src/server.ts";
import { makeConfig, makeIssueJob, makeJob } from "../fixtures.ts";
import { withEnv } from "./env.ts";
import {
  advanceToDue,
  forgeError,
  HEAD,
  ISSUE,
  makeContext,
  OWNER,
  openPr,
  PR,
  REPO,
  runJob,
  sessionCount,
  withRunDirs,
} from "./pi_visibility_retry.ts";

// --- GitHub PR-read deferral scenarios (jumi#1445) ---

function prReadError(status: number, retryAfterMs?: number): Error {
  const err = forgeError(status, `status ${status}`, `https://api.github.com/repos/${OWNER}/${REPO}/pulls/${PR}`);
  return attachGithubPrReadEvidence(err, {
    method: "GET",
    status,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
}

function assertPrReadWaiting(row: ReviewJobRecord | undefined, expectedMs: number, nowMs: number, count: number) {
  if (!row) throw new Error("row missing");
  if (row.state !== "queued") throw new Error(`expected queued, got ${row.state} (${row.error ?? ""})`);
  if (!isInfraRetryMarker(row.error)) throw new Error(`expected infra marker, got ${row.error}`);
  const marker = parseInfraMarker(row.error);
  if (marker?.count !== count) throw new Error(`expected infra count ${count}, got ${row.error}`);
  if (row.leasedUntil == null) throw new Error("expected a due time");
  const wait = row.leasedUntil - nowMs;
  if (Math.abs(wait - expectedMs) > 5_000) throw new Error(`expected wait ~${expectedMs}ms, got ${wait}ms`);
  if (row.attempt !== 0) throw new Error(`expected attempt 0, got ${row.attempt}`);
  if (row.resultMarkdown != null || row.resultReason != null) throw new Error("unexpected saved result");
}

async function assertEngineBreakerUntouched(store: ReviewJobStore, nowMs: number) {
  const gate = await store.checkRoleGate("engine", new Date(nowMs));
  if (gate.infraConsecutive !== 0 || gate.infraBlocked) {
    throw new Error(`engine breaker changed: consecutive=${gate.infraConsecutive} blocked=${gate.infraBlocked}`);
  }
}

export async function reviewPrRead503DefersThenRecovers(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "review", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const before = await store.get(runCtx.jobId);
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}: ${first.reason}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 2_000, baseNow, 1);
      const queued = await store.get(runCtx.jobId);
      if (JSON.stringify(queued?.payload ?? null) !== JSON.stringify(before?.payload ?? null)) {
        throw new Error("pr-read defer changed the queued payload/generation");
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran while pr-read waiting");
      if (runCtx.state.reviews.length !== 0) throw new Error("verdict posted while pr-read waiting");
      await assertEngineBreakerUntouched(store, baseNow);
      const readsAfterFirst = runCtx.state.prReads;
      const early = await runJob(runCtx);
      if (early.exitCode !== 0) throw new Error(`early exit ${early.exitCode}`);
      if (runCtx.state.prReads !== readsAfterFirst) throw new Error("pr read happened inside the wait window");
      await advanceToDue(runCtx);
      const second = await runJob(runCtx);
      if (second.exitCode !== 0) throw new Error(`second exit ${second.exitCode}: ${second.reason}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 5_000, runCtx.now.ms, 2);
      await advanceToDue(runCtx);
      const third = await runJob(runCtx);
      if (third.exitCode !== 0) throw new Error(`third exit ${third.exitCode}: ${third.reason}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 15_000, runCtx.now.ms, 3);
      await assertEngineBreakerUntouched(store, runCtx.now.ms);
      // Unrelated work stays runnable after three pr-read failures.
      runCtx.state.prError = undefined;
      await store.enqueue(
        makeJob({ owner: OWNER, repo: REPO, headSha: HEAD, prNumber: 9, delivery: "pr-read-unrelated" })
      );
      const unrelated = (await store.listInflight(20)).find((row) => row.prNumber === 9);
      if (!unrelated) throw new Error("unrelated job missing");
      const unrelatedRun = await runJob(runCtx, store, unrelated.id);
      if (unrelatedRun.exitCode !== 0)
        throw new Error(`unrelated exit ${unrelatedRun.exitCode}: ${unrelatedRun.reason}`);
      if ((await store.get(unrelated.id))?.state !== "succeeded") throw new Error("unrelated job did not succeed");
      if (sessionCount(runCtx) !== 1) throw new Error(`expected one unrelated session, got ${sessionCount(runCtx)}`);
      runCtx.state.prError = prReadError(503);
      await advanceToDue(runCtx);
      const fourth = await runJob(runCtx);
      if (fourth.exitCode !== 0) throw new Error(`fourth exit ${fourth.exitCode}: ${fourth.reason}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 30_000, runCtx.now.ms, 4);
      runCtx.state.prError = undefined;
      await advanceToDue(runCtx);
      const recovered = await runJob(runCtx);
      if (recovered.exitCode !== 0) throw new Error(`recovery exit ${recovered.exitCode}: ${recovered.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "succeeded") throw new Error(`expected succeeded after recovery, got ${row?.state}`);
      if (row?.attempt !== 0) throw new Error(`attempt changed: ${row?.attempt}`);
      if (sessionCount(runCtx) !== 2)
        throw new Error(`expected unrelated plus recovery sessions, got ${sessionCount(runCtx)}`);
    });
  });
}

export async function reviewPrReadRetryAfterRaisesFloor(
  store: ReviewJobStore,
  retryAfterMs: number,
  expectedMs: number
): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "review", baseNow, prError: prReadError(503, retryAfterMs) });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}: ${first.reason}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), expectedMs, baseNow, 1);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran while pr-read waiting");
    });
  });
}

export async function reviewPrReadExhaustsAtCountEight(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "review", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const waits = [2_000, 5_000, 15_000, 30_000, 60_000, 60_000, 60_000];
      for (const [index, expected] of waits.entries()) {
        const result = await runJob(runCtx);
        if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}: ${result.reason}`);
        assertPrReadWaiting(await store.get(runCtx.jobId), expected, runCtx.now.ms, index + 1);
        await advanceToDue(runCtx);
      }
      const eighth = await runJob(runCtx);
      if (eighth.exitCode !== 0) throw new Error(`exhaust exit ${eighth.exitCode}: ${eighth.reason}`);
      // Publication cannot land while GitHub is still 503ing: the exact
      // reason is saved and the lease expires for publication recovery.
      const saved = await store.get(runCtx.jobId);
      if (saved?.resultReason !== GITHUB_PR_READ_EXHAUSTED_REASON) {
        throw new Error(`exhaustion did not save the exact reason: ${saved?.resultReason ?? saved?.error}`);
      }
      if (saved.leasedBy != null) throw new Error("failed publication kept the lease owner");
      if (saved.attempt !== 0) throw new Error(`attempt changed: ${saved.attempt}`);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on exhaustion");
      await assertEngineBreakerUntouched(store, runCtx.now.ms);
      runCtx.state.prError = undefined;
      await reclaimExpiredJobs(
        store,
        runCtx.api as never,
        makeConfig({
          workdir: runCtx.workdir,
          home: runCtx.workdir,
          forge: "github",
          harnessMode: "pi",
          maxJobAttempts: 5,
        }),
        () => undefined
      );
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "failed") throw new Error(`expected failed after recovery, got ${row?.state}`);
      if ((row?.error ?? row?.resultReason) !== GITHUB_PR_READ_EXHAUSTED_REASON) {
        throw new Error(`unexpected exhaustion reason: ${row?.error ?? row?.resultReason}`);
      }
      if (isInfraRetryMarker(row?.error)) throw new Error("exhausted row kept an infra marker");
    });
  });
}

export async function reviewPrReadExhaustsAtTwentyMinutes(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "review", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}: ${first.reason}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 2_000, baseNow, 1);
      runCtx.now.ms = baseNow + 20 * 60 * 1000;
      const second = await runJob(runCtx);
      if (second.exitCode !== 0) throw new Error(`exhaust exit ${second.exitCode}: ${second.reason}`);
      const saved = await store.get(runCtx.jobId);
      if (saved?.resultReason !== GITHUB_PR_READ_EXHAUSTED_REASON) {
        throw new Error(`twenty-minute exhaustion did not save the exact reason: ${saved?.resultReason}`);
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on exhaustion");
      runCtx.state.prError = undefined;
      await reclaimExpiredJobs(
        store,
        runCtx.api as never,
        makeConfig({
          workdir: runCtx.workdir,
          home: runCtx.workdir,
          forge: "github",
          harnessMode: "pi",
          maxJobAttempts: 5,
        }),
        () => undefined
      );
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "failed") throw new Error(`expected failed at 20 minutes, got ${row?.state}`);
      if ((row?.error ?? row?.resultReason) !== GITHUB_PR_READ_EXHAUSTED_REASON) {
        throw new Error(`unexpected reason: ${row?.error ?? row?.resultReason}`);
      }
    });
  });
}

export async function followUpPrReadSeed503DefersThenRecovers(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "follow-up", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}: ${first.reason}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 2_000, baseNow, 1);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran while seed pr-read waiting");
      const queued = await store.get(runCtx.jobId);
      const dup = await store.enqueueIssue(
        makeIssueJob({
          delivery: "pr-read-followup-dup",
          owner: OWNER,
          repo: REPO,
          issueNumber: ISSUE,
          mode: "follow-up",
          prNumber: PR,
          headSha: HEAD,
          title: "Fix the thing",
          body: "Fixes #12",
        } as never)
      );
      if (dup.queued) throw new Error("duplicate wake created a row");
      const afterDup = await store.get(runCtx.jobId);
      if (afterDup?.error !== queued?.error || afterDup?.leasedUntil !== queued?.leasedUntil) {
        throw new Error("duplicate wake changed the pr-read wait");
      }
      if (JSON.stringify(afterDup?.payload ?? null) !== JSON.stringify(queued?.payload ?? null)) {
        throw new Error("duplicate wake changed the payload generation");
      }
      const workerGate = await store.checkRoleGate("worker", new Date(baseNow));
      if (workerGate.infraConsecutive !== 0 || workerGate.infraBlocked) throw new Error("worker breaker changed");
      await advanceToDue(runCtx);
      runCtx.state.prError = undefined;
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`due exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state === "queued" || row?.state === "leased") {
        throw new Error(`follow-up stayed pending after recovery: ${row?.state} ${row?.error ?? ""}`);
      }
      if (row?.attempt !== 0) throw new Error(`attempt changed: ${row?.attempt}`);
      if (sessionCount(runCtx) !== 1) throw new Error(`expected one continuation, got ${sessionCount(runCtx)}`);
    });
  });
}

export async function followUpPrReadExhaustsByTime(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "follow-up", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}: ${first.reason}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 2_000, baseNow, 1);
      runCtx.now.ms = baseNow + 20 * 60 * 1000;
      const second = await runJob(runCtx);
      if (second.exitCode !== 0) throw new Error(`exhaust exit ${second.exitCode}: ${second.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "failed") throw new Error(`expected failed follow-up, got ${row?.state} ${row?.error ?? ""}`);
      const reason = row?.error ?? row?.resultReason ?? "";
      if (reason !== GITHUB_PR_READ_EXHAUSTED_REASON) throw new Error(`unexpected follow-up reason: ${reason}`);
      if (row?.attempt !== 0) throw new Error(`attempt changed: ${row?.attempt}`);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on follow-up exhaustion");
    });
  });
}

export async function reviewPrReadNonQualifyingNoWait(
  store: ReviewJobStore,
  variant: "404" | "403" | "429" | "plain-text-503"
): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const prError =
      variant === "plain-text-503"
        ? forgeError(503, "Service Unavailable", `https://api.github.com/repos/${OWNER}/${REPO}/pulls/${PR}`)
        : prReadError(Number(variant));
    const ctx = await makeContext(store, { kind: "review", baseNow, prError });
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx);
      if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (isInfraRetryMarker(row?.error)) throw new Error(`${variant} took a pr-read wait: ${row?.error}`);
      if (row?.state === "queued" && row.leasedUntil != null && row.leasedUntil > runCtx.now.ms) {
        throw new Error(`${variant} parked the row in the future`);
      }
      if (row?.resultReason === GITHUB_PR_READ_EXHAUSTED_REASON) throw new Error(`${variant} exhausted as pr-read`);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran");
    });
  });
}

export async function reviewPrReadCancellationWins(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    let cancelFirst = true;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      prError: prReadError(503),
      onPrRead: async () => {
        if (!cancelFirst) return;
        cancelFirst = false;
        await store.cancelQueuedForPull(OWNER, REPO, PR);
      },
    });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`exit ${first.exitCode}: ${first.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "cancelled") throw new Error(`expected cancelled, got ${row?.state} ${row?.error ?? ""}`);
      if (isInfraRetryMarker(row?.error)) throw new Error("cancelled row kept an infra marker");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran");
    });
  });
}

export async function reviewPrReadDueClosedSkipsWithoutInference(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "review", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 2_000, baseNow, 1);
      await advanceToDue(runCtx);
      runCtx.state.prError = undefined;
      runCtx.state.pr = openPr({ state: "closed" });
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`due exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "skipped") throw new Error(`expected skipped closed due row, got ${row?.state}`);
      if ((row?.resultReason ?? row?.error) !== "PR is closed") {
        throw new Error(`unexpected skip reason: ${row?.resultReason ?? row?.error}`);
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on closed due row");
    });
  });
}

export async function followUpPrReadDueMovedHeadSkips(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "follow-up", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 2_000, baseNow, 1);
      await advanceToDue(runCtx);
      runCtx.state.prError = undefined;
      runCtx.state.pr = openPr({ head: { ...openPr().head, sha: "movedsha" } });
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`due exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "skipped")
        throw new Error(`expected skipped moved due row, got ${row?.state} ${row?.error ?? ""}`);
      const reason = row?.resultReason ?? row?.error ?? "";
      if (reason !== `PR head changed from ${HEAD} to movedsha`) throw new Error(`unexpected reason: ${reason}`);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on moved due row");
    });
  });
}

export async function followUpPrReadReclaimedMalformedThenMovedSkips(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "follow-up", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 2_000, baseNow, 1);
      await advanceToDue(runCtx);
      runCtx.state.prError = undefined;
      // Malformed detail on the due lease fails ordinarily (no skip), then
      // lease recovery reclaims the row charged one attempt.
      runCtx.state.pr = openPr({ head: { ref: "feature", repo: { full_name: `${OWNER}/${REPO}` } } });
      const malformed = await runJob(runCtx);
      if (malformed.exitCode !== 0) throw new Error(`malformed exit ${malformed.exitCode}: ${malformed.reason}`);
      const malformedRow = await store.get(runCtx.jobId);
      if (malformedRow?.state === "skipped" || malformedRow?.state === "succeeded") {
        throw new Error(`malformed detail settled as ${malformedRow?.state}: ${malformedRow?.error ?? ""}`);
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on malformed due follow-up");
      const reclaimed = await store.reclaimExpired(5, new Date(runCtx.now.ms + 1_000), 1_000, ["follow-up"] as never);
      if (reclaimed.requeued.length !== 1) throw new Error("reclaim did not requeue the ordinary failure");
      const after = await store.get(runCtx.jobId);
      if (!isGithubPrReadInfraMarker(after?.error)) {
        throw new Error(`reclaim dropped the pr-read marker: ${after?.error}`);
      }
      // A moved head after reclaim still takes the obsolete skip instead of
      // checking out the live branch and running on the new head.
      runCtx.state.pr = openPr({ head: { ...openPr().head, sha: "movedsha" } });
      const moved = await runJob(runCtx);
      if (moved.exitCode !== 0) throw new Error(`moved exit ${moved.exitCode}: ${moved.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "skipped")
        throw new Error(`expected skipped moved reclaimed row, got ${row?.state} ${row?.error ?? ""}`);
      const reason = row?.resultReason ?? row?.error ?? "";
      if (reason !== `PR head changed from ${HEAD} to movedsha`) throw new Error(`unexpected reason: ${reason}`);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on moved reclaimed row");
    });
  });
}

export async function reviewPrReadDueMissingHeadFailsOrdinarily(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const ctx = await makeContext(store, { kind: "review", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const first = await runJob(runCtx);
      if (first.exitCode !== 0) throw new Error(`first exit ${first.exitCode}`);
      assertPrReadWaiting(await store.get(runCtx.jobId), 2_000, baseNow, 1);
      await advanceToDue(runCtx);
      runCtx.state.prError = undefined;
      runCtx.state.pr = openPr({ head: { ref: "feature", repo: { full_name: `${OWNER}/${REPO}` } } });
      const due = await runJob(runCtx);
      if (due.exitCode !== 0) throw new Error(`due exit ${due.exitCode}: ${due.reason}`);
      const row = await store.get(runCtx.jobId);
      // Ordinary failure: the ladder did not advance and no future wait was
      // scheduled; lease recovery requeues the row with a fresh check.
      if (parseInfraMarker(row?.error)?.count !== 1) throw new Error(`missing head advanced the ladder: ${row?.error}`);
      if (row?.state === "queued" && row.leasedUntil != null && row.leasedUntil > runCtx.now.ms) {
        throw new Error("missing head parked the row");
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on missing head");
      const reclaimed = await store.reclaimExpired(5, new Date(runCtx.now.ms + 1_000), 1_000, ["review"] as never);
      if (reclaimed.requeued.length !== 1) throw new Error("reclaim did not requeue the ordinary failure");
      const after = await store.get(runCtx.jobId);
      // The PR-read marker survives reclaim (jumi#1445 follow-up): the
      // reclaimed row is still a PR-read retry, so its next lease repeats
      // the fresh-detail check instead of skipping on malformed detail.
      if (after?.state !== "queued" || !isGithubPrReadInfraMarker(after?.error)) {
        throw new Error(`reclaim dropped the pr-read marker: ${after?.error}`);
      }
      if (parseInfraMarker(after?.error)?.count !== 1) throw new Error(`reclaim reset the ladder: ${after?.error}`);
      const rerun = await runJob(runCtx);
      if (rerun.exitCode !== 0) throw new Error(`reclaimed exit ${rerun.exitCode}: ${rerun.reason}`);
      const rerunRow = await store.get(runCtx.jobId);
      if (rerunRow?.state === "skipped" || rerunRow?.state === "succeeded") {
        throw new Error(`reclaimed malformed detail settled as ${rerunRow?.state}: ${rerunRow?.error ?? ""}`);
      }
      if (parseInfraMarker(rerunRow?.error)?.count !== 1) {
        throw new Error(`reclaimed malformed detail advanced the ladder: ${rerunRow?.error}`);
      }
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran on reclaimed missing head");
      const reclaimedAgain = await store.reclaimExpired(5, new Date(runCtx.now.ms + 2_000), 1_000, ["review"] as never);
      if (reclaimedAgain.requeued.length !== 1) throw new Error("second reclaim did not requeue");
      runCtx.state.pr = openPr();
      const recovered = await runJob(runCtx);
      if (recovered.exitCode !== 0) throw new Error(`recovered exit ${recovered.exitCode}: ${recovered.reason}`);
      if (sessionCount(runCtx) !== 1) throw new Error("valid detail after reclaim did not reach inference");
    });
  });
}

export async function githubPrReadRefusedRequeueRecoversThroughLease(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    const refusing = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "requeueInfra") return async () => false;
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ReviewJobStore;
    const ctx = await makeContext(store, { kind: "review", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx, refusing);
      if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.leasedBy != null) throw new Error("refused defer kept lease owner");
      if (row?.leasedUntil == null || row.leasedUntil >= baseNow) throw new Error("lease was not expired");
      if (isInfraRetryMarker(row?.error)) throw new Error("refused defer wrote a marker");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran after refused defer");
      const reclaimed = await store.reclaimExpired(2, new Date(baseNow + 1_000), 1_000, ["review"] as never);
      if (reclaimed.requeued.length !== 1) throw new Error("normal recovery did not requeue");
    });
  });
}

export async function githubPrReadLostAckReconcilesQueued(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    let lostAckArmed = true;
    const lostAck = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "requeueInfra" && lostAckArmed) {
          return async (...args: Parameters<ReviewJobStore["requeueInfra"]>) => {
            lostAckArmed = false;
            await (target.requeueInfra as (...a: unknown[]) => Promise<boolean>)(...args);
            throw new Error("write acknowledged after commit");
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ReviewJobStore;
    const ctx = await makeContext(store, { kind: "review", baseNow, prError: prReadError(503) });
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx, lostAck);
      if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.state !== "queued") throw new Error(`expected reconciled queued row, got ${row?.state}`);
      assertPrReadWaiting(row, 2_000, baseNow, 1);
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran");
    });
  });
}

export async function githubPrReadUnreadableReconcileStops(store: ReviewJobStore): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    const baseNow = Date.now() + 60_000;
    let unreadableArmed = false;
    const unreadable = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "get" && unreadableArmed) {
          return async () => {
            unreadableArmed = false;
            throw new Error("ledger unreadable");
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ReviewJobStore;
    const ctx = await makeContext(store, {
      kind: "review",
      baseNow,
      prError: prReadError(503),
      onPrRead: () => {
        unreadableArmed = true;
      },
    });
    await withRunDirs(ctx, async (runCtx) => {
      const result = await runJob(runCtx, unreadable);
      if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}: ${result.reason}`);
      const row = await store.get(runCtx.jobId);
      if (row?.leasedBy != null) throw new Error("unreadable reconcile kept lease owner");
      if (isInfraRetryMarker(row?.error)) throw new Error("unreadable reconcile wrote a marker");
      if (row?.resultReason != null || row?.resultMarkdown != null)
        throw new Error("unreadable reconcile saved a result");
      if (sessionCount(runCtx) !== 0) throw new Error("inference ran");
    });
  });
}
