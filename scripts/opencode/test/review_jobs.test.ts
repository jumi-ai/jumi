import { describe, expect, test } from "bun:test";
import { encodeCiAbsentWait, encodeCiLookupMarker, encodeCiPendingWait } from "../src/ci.ts";
import { encodeInfraMarker, INFRA_RETRY_PREFIX } from "../src/infra.ts";
import { encodeLimitWaitMarker } from "../src/model_run_limit.ts";
import { encodeQuotaWaitMarker } from "../src/quota.ts";
import {
  HEARTBEAT_MS,
  hasPersistedResult,
  isReclaimOwner,
  isUniqueViolation,
  LIVE_WORKER_HOLDER_MAX_AGE_MS,
  MarkCancelledRefusedError,
  MarkPublishedRefusedError,
  MemoryReviewJobStore,
  makeReclaimOwner,
  PgReviewJobStore,
  QueueUnavailableError,
  RECLAIM_LEASED_BY,
  REVIEW_JOBS_SCHEMA_SQL,
  REVIEW_KIND,
  renderQueueMetrics,
  WORKER_JOB_KINDS,
} from "../src/review_jobs.ts";
import { ISSUE_SKIP_LATCHES_SCHEMA_SQL } from "../src/skip_latches.ts";
import type { IssueJob } from "../src/types.ts";
import { makeIssueJob, makeJob } from "./fixtures.ts";
import { recordingSql } from "./harness/sql.ts";

describe("MemoryReviewJobStore", () => {
  test("cancel marks leased rows and cancels queued ones for the same issue", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob());
    const leased = await store.lease("worker-1", 60_000, undefined, WORKER_JOB_KINDS);
    expect(leased?.state).toBe("leased");
    await store.enqueueIssue(makeIssueJob({ mode: "follow-up", prNumber: 19, headSha: "headsha" }));
    expect(await store.isCancelRequested(leased!.id)).toBe(false);
    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12)).toBe(1);
    expect(store.rows.find((row) => row.kind === "follow-up")?.state).toBe("cancelled");
    expect((await store.get(leased!.id))?.state).toBe("leased");
    expect(await store.isCancelRequested(leased!.id)).toBe(true);
    await store.markCancelled(leased!.id, "worker-1");
    const settled = await store.get(leased!.id);
    expect(settled?.state).toBe("cancelled");
    expect(settled?.leasedBy).toBeNull();
    expect(await store.isCancelRequested(leased!.id)).toBe(false);
  });

  test("fenced terminal writes throw typed refusals that commit nothing", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob());
    const leased = await store.lease("worker-1", 60_000, undefined, WORKER_JOB_KINDS);
    await expect(store.markCancelled(leased!.id, "other-worker")).rejects.toBeInstanceOf(MarkCancelledRefusedError);
    await expect(store.markPublished(leased!.id, "other-worker", { state: "succeeded" })).rejects.toBeInstanceOf(
      MarkPublishedRefusedError
    );
    expect(store.rows[0]?.state).toBe("leased");
    expect(store.rows[0]?.leasedBy).toBe("worker-1");
    await store.markCancelled(leased!.id, "worker-1");
    expect(store.rows[0]?.state).toBe("cancelled");
  });

  test("cancel settles a queued row immediately", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob());
    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12)).toBe(1);
    expect(store.rows[0]?.state).toBe("cancelled");
    expect(await store.isCancelRequested(store.rows[0]?.id ?? 0)).toBe(false);
  });

  test("reclaim settles a cancel-requested lease as cancelled instead of requeueing", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob());
    await store.enqueueIssue(
      makeIssueJob({
        issueNumber: 13,
        htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/13",
        delivery: "d13",
      })
    );
    const flagged = await store.lease("worker-1", 1, new Date(1_000), WORKER_JOB_KINDS);
    const plain = await store.lease("worker-2", 1, new Date(1_000), WORKER_JOB_KINDS);
    expect(flagged?.issueNumber).toBe(12);
    expect(plain?.issueNumber).toBe(13);
    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12)).toBe(0);
    expect(await store.isCancelRequested(flagged!.id)).toBe(true);
    expect(await store.isCancelRequested(plain!.id)).toBe(false);

    const result = await store.reclaimExpired(5, new Date(5_000), 1_000, WORKER_JOB_KINDS);
    expect(result.requeued.map((row) => row.id)).toEqual([plain!.id]);
    expect(result.publish).toHaveLength(0);

    const settled = await store.get(flagged!.id);
    expect(settled?.state).toBe("cancelled");
    expect(settled?.cancelRequested).toBe(false);
    expect(settled?.leasedBy).toBeNull();
    expect(settled?.attempt).toBe(0);

    const requeued = await store.get(plain!.id);
    expect(requeued?.state).toBe("queued");
    expect(requeued?.attempt).toBe(1);

    // Cancelled work is never requeued.
    const again = await store.reclaimExpired(5, new Date(6_000), 1_000, WORKER_JOB_KINDS);
    expect(again.requeued).toHaveLength(0);
    expect(again.publish).toHaveLength(0);
    expect((await store.get(flagged!.id))?.state).toBe("cancelled");
  });

  test("cancel leaves another issue's rows alone", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob());
    await store.enqueueIssue(
      makeIssueJob({
        issueNumber: 13,
        htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/13",
        delivery: "d13",
      })
    );
    const leased = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(leased?.issueNumber).toBe(12);
    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12)).toBe(0);
    const other = store.rows.find((row) => row.issueNumber === 13);
    expect(other?.state).toBe("queued");
    expect(other?.cancelRequested).toBe(false);
    const second = await store.lease("worker-2", 60_000, new Date(), WORKER_JOB_KINDS);
    expect(second?.issueNumber).toBe(13);
  });

  test("cancel scoped to implement leaves a follow-up row keyed by the same issue queued", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob());
    await store.enqueueIssue(makeIssueJob({ prNumber: 19, mode: "follow-up", headSha: "headsha", delivery: "f19" }));
    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12, ["implement"])).toBe(1);
    expect(store.rows.find((row) => row.kind === "implement")?.state).toBe("cancelled");
    expect(store.rows.find((row) => row.kind === "follow-up")?.state).toBe("queued");
  });

  test("dedupes in-flight job_key", async () => {
    const store = new MemoryReviewJobStore();
    const job = makeJob();
    expect(await store.enqueue(job)).toEqual({ key: "kirmanak/demo#7:headsha", queued: true });
    expect(await store.enqueue(job)).toEqual({ key: "kirmanak/demo#7:headsha", queued: false });
    const leased = await store.lease("engine-1", 60_000);
    expect(leased?.state).toBe("leased");
    expect(await store.enqueue(job)).toEqual({ key: "kirmanak/demo#7:headsha", queued: false });
  });

  test("redelivery of succeeded or skipped SHA does not insert", async () => {
    const store = new MemoryReviewJobStore();
    const job = makeJob();
    await store.enqueue(job);
    const leased = await store.lease("engine-1", 60_000);
    await store.markPublished(leased!.id, "engine-1", { state: "succeeded" });
    expect(await store.enqueue(job)).toEqual({ key: "kirmanak/demo#7:headsha", queued: false });
    expect(store.rows.filter((row) => row.jobKey === "kirmanak/demo#7:headsha")).toHaveLength(1);

    const skipped = makeJob({ headSha: "skippedsha" });
    await store.enqueue(skipped);
    const leasedSkip = await store.lease("engine-1", 60_000);
    await store.saveResult(leasedSkip!.id, "engine-1", { kind: "skip", reason: "Incomplete review: no output" });
    await store.markPublished(leasedSkip!.id, "engine-1", { state: "skipped", reason: "Incomplete review: no output" });
    expect(await store.enqueue(skipped)).toEqual({ key: "kirmanak/demo#7:skippedsha", queued: false });

    const headChange = makeJob({ headSha: "movedsha" });
    await store.enqueue(headChange);
    const leasedHead = await store.lease("engine-1", 60_000);
    await store.markPublished(leasedHead!.id, "engine-1", {
      state: "skipped",
      reason: "PR head changed from movedsha to newsha",
    });
    expect(await store.enqueue(headChange)).toEqual({ key: "kirmanak/demo#7:movedsha", queued: false });
  });

  test("closed or merged skip is not terminal; reopen can insert", async () => {
    const store = new MemoryReviewJobStore();
    const job = makeJob();
    await store.enqueue(job);
    const leased = await store.lease("engine-1", 60_000);
    await store.markPublished(leased!.id, "engine-1", { state: "skipped", reason: "PR is closed" });
    // A new delivery (reopen webhook) stays eligible; the same delivery would
    // dedupe as an already-settled per-effect retry.
    expect(await store.enqueue({ ...job, delivery: "d-reopen" })).toEqual({
      key: "kirmanak/demo#7:headsha",
      queued: true,
    });
    expect(store.rows.filter((row) => row.jobKey === "kirmanak/demo#7:headsha" && row.state === "queued")).toHaveLength(
      1
    );

    const merged = makeJob({ headSha: "mergedsha" });
    await store.enqueue(merged);
    const leasedMerged = await store.lease("engine-1", 60_000);
    await store.markPublished(leasedMerged!.id, "engine-1", { state: "skipped", reason: "PR is already merged" });
    expect(await store.enqueue({ ...merged, delivery: "d-reopen-merged" })).toEqual({
      key: "kirmanak/demo#7:mergedsha",
      queued: true,
    });
  });

  test("failed SHA may be retried", async () => {
    const store = new MemoryReviewJobStore();
    const job = makeJob();
    await store.enqueue(job);
    const leased = await store.lease("engine-1", 60_000);
    await store.markPublished(leased!.id, "engine-1", { state: "failed", reason: "boom" });
    // A new delivery stays eligible; same-delivery retries dedupe per effect.
    expect(await store.enqueue({ ...job, delivery: "d-retry" })).toEqual({
      key: "kirmanak/demo#7:headsha",
      queued: true,
    });
  });

  test("new SHA cancels queued predecessor for the same PR, not a leased one", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: "old" }));
    expect(await store.enqueue(makeJob({ headSha: "new" }))).toEqual({
      key: "kirmanak/demo#7:new",
      queued: true,
    });
    expect(store.rows.find((row) => row.headSha === "old")?.state).toBe("cancelled");
    expect(store.rows.find((row) => row.headSha === "new")?.state).toBe("queued");

    const store2 = new MemoryReviewJobStore();
    await store2.enqueue(makeJob({ headSha: "leased-old" }));
    const leased = await store2.lease("engine-1", 60_000);
    expect(leased?.headSha).toBe("leased-old");
    await store2.enqueue(makeJob({ headSha: "newer" }));
    expect(store2.rows.find((row) => row.headSha === "leased-old")?.state).toBe("leased");
    expect(store2.rows.find((row) => row.headSha === "newer")?.state).toBe("queued");
  });

  test("retry of an in-flight SHA does not cancel a newer queued SHA", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: "sha1" }));
    const leased = await store.lease("engine-1", 60_000);
    expect(leased?.headSha).toBe("sha1");
    await store.enqueue(makeJob({ headSha: "sha2" }));
    expect(await store.enqueue(makeJob({ headSha: "sha1" }))).toEqual({
      key: "kirmanak/demo#7:sha1",
      queued: false,
    });
    expect(store.rows.find((row) => row.headSha === "sha1")?.state).toBe("leased");
    expect(store.rows.find((row) => row.headSha === "sha2")?.state).toBe("queued");
  });

  test("stale SHA retry does not insert or cancel a newer queued SHA", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: "sha2", prUpdatedAt: "2026-05-23T00:00:02Z", delivery: "d2" }));
    expect(
      await store.enqueue(makeJob({ headSha: "sha1", prUpdatedAt: "2026-05-23T00:00:01Z", delivery: "d1" }))
    ).toEqual({
      key: "kirmanak/demo#7:sha1",
      queued: false,
    });
    expect(store.rows.find((row) => row.headSha === "sha2")?.state).toBe("queued");
    expect(store.rows.find((row) => row.headSha === "sha1")).toBeUndefined();
  });

  test("SKIP LOCKED does not double-lease", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const [a, b] = await Promise.all([store.lease("e1", 60_000), store.lease("e2", 60_000)]);
    const leased = [a, b].filter(Boolean);
    expect(leased).toHaveLength(1);
    expect(leased[0]?.leasedBy === "e1" || leased[0]?.leasedBy === "e2").toBe(true);
  });

  test("two workers cannot double-lease the same implement row", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob());
    const [a, b] = await Promise.all([
      store.lease("worker-a", 60_000, undefined, WORKER_JOB_KINDS),
      store.lease("worker-b", 60_000, undefined, WORKER_JOB_KINDS),
    ]);
    const leased = [a, b].filter(Boolean);
    expect(leased).toHaveLength(1);
    expect(leased[0]?.kind).toBe("implement");
    expect(leased[0]?.leasedBy === "worker-a" || leased[0]?.leasedBy === "worker-b").toBe(true);
  });

  test("leased follow-up blocks conflict for the same issue and still leases another issue", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: "olda" }));
    await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 7, headSha: "olda" }));
    await store.enqueueIssue(
      makeIssueJob({
        issueNumber: 13,
        htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/13",
        mode: "conflict",
        prNumber: 8,
        headSha: "other",
      })
    );
    const first = await store.lease("worker-a", 60_000, undefined, WORKER_JOB_KINDS);
    expect(first?.kind).toBe("follow-up");
    expect(first?.issueNumber).toBe(12);
    const second = await store.lease("worker-b", 60_000, undefined, WORKER_JOB_KINDS);
    expect(second?.kind).toBe("conflict");
    expect(second?.issueNumber).toBe(13);
    expect(await store.lease("worker-c", 60_000, undefined, WORKER_JOB_KINDS)).toBeUndefined();
    await store.markPublished(first!.id, "worker-a", { state: "succeeded" });
    const third = await store.lease("worker-c", 60_000, undefined, WORKER_JOB_KINDS);
    expect(third?.kind).toBe("conflict");
    expect(third?.issueNumber).toBe(12);
  });

  // Worker priority (issue #1543): follow-up/conflict work on an open pull
  // beats a new implement for a free slot; peek and lease share the order.
  // Rows are stamped relative to a captured now so ages are deterministic.
  async function workerPriorityStore() {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob({ delivery: "wp-impl-d" }));
    await store.enqueueIssue(
      makeIssueJob({
        mode: "follow-up",
        prNumber: 7,
        headSha: "wp-fu-sha",
        delivery: "wp-fu-d",
        issueNumber: 21,
        htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/21",
      })
    );
    await store.enqueueIssue(
      makeIssueJob({
        mode: "conflict",
        prNumber: 8,
        headSha: "wp-cf-sha",
        delivery: "wp-cf-d",
        issueNumber: 22,
        htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/22",
      })
    );
    const rowOf = (kind: string) => store.rows.find((row) => row.kind === kind)!;
    const stamp = (row: (typeof store.rows)[number], createdAtMs: number, leasedUntilMs: number | null = null) => {
      row.createdAt = createdAtMs;
      row.updatedAt = createdAtMs;
      row.leasedUntil = leasedUntilMs;
    };
    return { store, rowOf, stamp };
  }

  test("worker priority: follow-up and conflict lease before an older implement, peek agreeing", async () => {
    const nowMs = Date.now();
    const { store, rowOf, stamp } = await workerPriorityStore();
    stamp(rowOf("implement"), nowMs - 2 * 3_600_000);
    stamp(rowOf("follow-up"), nowMs - 3_600_000);
    stamp(rowOf("conflict"), nowMs - 1_800_000);
    const peeked = await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs));
    expect(peeked.map((row) => row.kind)).toEqual(["follow-up", "conflict", "implement"]);
    expect((await store.lease("w1", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.id).toBe(peeked[0]?.id);
    expect((await store.lease("w2", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.kind).toBe("conflict");
    expect((await store.lease("w3", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.kind).toBe("implement");
  });

  test("worker priority: an implement due for more than 24 hours beats a newer follow-up", async () => {
    const nowMs = Date.now();
    const { store, rowOf, stamp } = await workerPriorityStore();
    stamp(rowOf("implement"), nowMs - 30 * 3_600_000);
    stamp(rowOf("follow-up"), nowMs - 3_600_000);
    const peeked = await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs));
    expect(peeked.map((row) => row.kind)).toEqual(["implement", "follow-up", "conflict"]);
    expect((await store.lease("w1", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.kind).toBe("implement");
  });

  test("worker priority: an implement due for exactly 24 hours already competes", async () => {
    const nowMs = Date.now();
    const { store, rowOf, stamp } = await workerPriorityStore();
    stamp(rowOf("implement"), nowMs - 24 * 3_600_000);
    stamp(rowOf("follow-up"), nowMs - 3_600_000);
    expect((await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs)))[0]?.kind).toBe("implement");
  });

  test("worker priority: an implement created three days ago but due a minute ago (timer) loses to a newer follow-up", async () => {
    const nowMs = Date.now();
    const { store, rowOf, stamp } = await workerPriorityStore();
    const implement = rowOf("implement");
    stamp(implement, nowMs - 3 * 24 * 3_600_000);
    stamp(rowOf("follow-up"), nowMs - 3_600_000);
    // The row sat on a timer (infra backoff) until a minute ago; the wait
    // does not count towards its due age.
    const leased = await store.leaseJobById(implement.id, "w1", 60_000, new Date(nowMs - 120_000));
    expect(leased.leased).toBe(true);
    expect(
      await store.requeueInfra(
        implement.id,
        "w1",
        60_000,
        encodeInfraMarker(1, nowMs - 120_000),
        new Date(nowMs - 120_000)
      )
    ).toBe(true);
    expect(rowOf("implement").leasedUntil).toBe(nowMs - 60_000);
    const peeked = await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs));
    expect(peeked.map((row) => row.kind)).toEqual(["follow-up", "conflict", "implement"]);
    expect((await store.lease("w2", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.kind).toBe("follow-up");
  });

  test("worker priority: time parked on the model-run limit does not count towards the 24 hours", async () => {
    const nowMs = Date.now();
    const { store, rowOf, stamp } = await workerPriorityStore();
    const implement = rowOf("implement");
    stamp(implement, nowMs - 3 * 24 * 3_600_000);
    stamp(rowOf("follow-up"), nowMs - 3_600_000);
    const parkedAtMs = nowMs - 3 * 24 * 3_600_000;
    const leased = await store.leaseJobById(implement.id, "w1", 60_000, new Date(parkedAtMs));
    expect(leased.leased).toBe(true);
    const marker = encodeLimitWaitMarker({ dueAtMs: nowMs - 60_000, parkedAtMs });
    expect(
      await store.parkModelRunWait(implement.id, "w1", marker, new Date(nowMs - 60_000), new Date(parkedAtMs))
    ).toBe(true);
    const peeked = await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs));
    expect(peeked.map((row) => row.kind)).toEqual(["follow-up", "conflict", "implement"]);
    expect((await store.lease("w2", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.kind).toBe("follow-up");
  });

  test("worker priority: an early quota-rest release counts as due from the release, not creation", async () => {
    const nowMs = Date.now();
    const { store, rowOf, stamp } = await workerPriorityStore();
    const implement = rowOf("implement");
    const parkedAtMs = nowMs - 3 * 24 * 3_600_000;
    stamp(implement, parkedAtMs, nowMs + 24 * 3_600_000);
    stamp(rowOf("follow-up"), nowMs - 3_600_000);
    stamp(rowOf("conflict"), nowMs - 1_800_000);
    implement.error = encodeLimitWaitMarker({
      limitName: "MAX_QUOTA_PERCENT_WEEKLY",
      dueAtMs: nowMs + 24 * 3_600_000,
      parkedAtMs,
    });
    // Resting until tomorrow: only the follow-up and conflict are runnable.
    expect((await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs))).map((row) => row.kind)).toEqual([
      "follow-up",
      "conflict",
    ]);
    // A newer quota reading lifts the rest early; due age counts from now.
    expect(await store.wakeQuotaRestWaiters(["MAX_QUOTA_PERCENT_WEEKLY"], new Date(nowMs))).toBe(1);
    expect(rowOf("implement").leasedUntil).toBe(nowMs);
    expect((await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs))).map((row) => row.kind)).toEqual([
      "follow-up",
      "conflict",
      "implement",
    ]);
    // 24 hours after the release it competes oldest-first instead of deferring.
    expect(
      (await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs + 25 * 3_600_000))).map((row) => row.kind)
    ).toEqual(["implement", "follow-up", "conflict"]);
    expect((await store.lease("w1", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.kind).toBe("follow-up");
  });

  test("worker priority: a follow-up whose wait has not passed does not block a due implement", async () => {
    const nowMs = Date.now();
    const { store, rowOf, stamp } = await workerPriorityStore();
    stamp(rowOf("implement"), nowMs - 2 * 3_600_000);
    stamp(rowOf("follow-up"), nowMs - 3 * 3_600_000, nowMs + 60_000);
    stamp(rowOf("conflict"), nowMs - 3_600_000, nowMs + 120_000);
    const peeked = await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs));
    expect(peeked.map((row) => row.kind)).toEqual(["implement"]);
    expect((await store.lease("w1", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.kind).toBe("implement");
    expect(await store.lease("w2", 60_000, new Date(nowMs), WORKER_JOB_KINDS)).toBeUndefined();
  });

  test("worker priority: the one-job-per-issue lease rule still applies", async () => {
    const nowMs = Date.now();
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob({ delivery: "wp-same-impl-d" }));
    await store.enqueueIssue(
      makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: "wp-same-fu-sha", delivery: "wp-same-fu-d" })
    );
    const implement = store.rows.find((row) => row.kind === "implement")!;
    implement.createdAt = nowMs - 2 * 3_600_000;
    implement.updatedAt = implement.createdAt;
    const followUp = store.rows.find((row) => row.kind === "follow-up")!;
    followUp.createdAt = nowMs - 3_600_000;
    followUp.updatedAt = followUp.createdAt;
    expect((await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs))).map((row) => row.kind)).toEqual([
      "follow-up",
      "implement",
    ]);
    expect((await store.lease("w1", 60_000, new Date(nowMs), WORKER_JOB_KINDS))?.kind).toBe("follow-up");
    // Same issue (12): the implement stays held behind the leased follow-up.
    expect(await store.peekRunnable(WORKER_JOB_KINDS, 10, new Date(nowMs))).toEqual([]);
    expect(await store.lease("w2", 60_000, new Date(nowMs), WORKER_JOB_KINDS)).toBeUndefined();
  });

  test("reviews keep oldest-first order in their own queue", async () => {
    const nowMs = Date.now();
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ prNumber: 7, headSha: "wp-review-newer", delivery: "wp-review-d1" }));
    await store.enqueue(makeJob({ prNumber: 8, headSha: "wp-review-older", delivery: "wp-review-d2" }));
    const [newer, older] = store.rows;
    newer!.createdAt = nowMs - 3_600_000;
    newer!.updatedAt = newer!.createdAt;
    older!.createdAt = nowMs - 2 * 3_600_000;
    older!.updatedAt = older!.createdAt;
    const peeked = await store.peekRunnable([REVIEW_KIND], 10, new Date(nowMs));
    expect(peeked.map((row) => row.prNumber)).toEqual([8, 7]);
    expect((await store.lease("e1", 60_000, new Date(nowMs)))?.prNumber).toBe(8);
  });

  test("lease expiry reclaim requeues with attempt++", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 1, new Date(1_000));
    expect(leased?.attempt).toBe(0);
    const result = await store.reclaimExpired(2, new Date(5_000));
    expect(result.requeued).toHaveLength(1);
    expect(result.requeued[0]?.attempt).toBe(1);
    expect(result.requeued[0]?.state).toBe("queued");
    expect(result.publish).toHaveLength(0);
  });

  test("infra requeue does not increment attempt and cools via leasedUntil", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000, new Date(1_000));
    expect(await store.requeueInfra(leased!.id, "engine-1", 2_000, encodeInfraMarker(1, 1_000), new Date(1_500))).toBe(
      true
    );
    expect(store.rows[0]?.attempt).toBe(0);
    expect(store.rows[0]?.state).toBe("queued");
    expect(store.rows[0]?.leasedUntil).toBe(3_500);
    expect(store.rows[0]?.error?.startsWith(INFRA_RETRY_PREFIX)).toBe(true);
    expect(await store.lease("engine-1", 60_000, new Date(3_000))).toBeUndefined();
    const again = await store.lease("engine-1", 60_000, new Date(3_500));
    expect(again?.id).toBe(leased?.id);
    expect(again?.attempt).toBe(0);
  });

  test("requeueInfra refuses a cancel-requested lease", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000, new Date(1_000));
    expect(await store.cancelQueuedForPull("kirmanak", "demo", 7)).toBe(0);
    expect(await store.isCancelRequested(leased!.id)).toBe(true);
    const marker = "github-rate-limit-wait:1:1000:2000";
    expect(await store.requeueInfra(leased!.id, "engine-1", 60_000, marker, new Date(1_000))).toBe(false);
    const row = await store.get(leased!.id);
    expect(row?.state).toBe("leased");
    expect(row?.leasedBy).toBe("engine-1");
    expect(row?.error).not.toBe(marker);
  });

  test("same-key enqueue clears a queued ci-lookup backoff but keeps the marker", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000, new Date(1_000));
    const now = Date.now();
    const marker = encodeCiLookupMarker(3, now);
    expect(await store.requeueInfra(leased!.id, "engine-1", 60_000, marker, new Date(now))).toBe(true);
    expect(await store.enqueue(makeJob())).toEqual({ key: "kirmanak/demo#7:headsha", queued: false });
    expect(store.rows[0]?.state).toBe("queued");
    expect(store.rows[0]?.leasedUntil).toBeNull();
    expect(store.rows[0]?.error).toBe(marker);
    expect(await store.lease("engine-1", 60_000, new Date(now))).toBeDefined();
  });

  test("router wait markers are backoff, not persisted results", () => {
    const base = {
      id: 1,
      jobKey: "kirmanak/demo#7:headsha",
      kind: "review" as const,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "headsha",
      issueNumber: null,
      payload: null,
      delivery: "d1",
      state: "leased" as const,
      attempt: 0,
      leasedBy: "engine-1",
      leasedUntil: 2_000,
      resultMarkdown: null,
      resultRunner: null,
      resultReason: null,
      pendingStatusAt: null,
      publishedAt: null,
      prUpdatedAt: null,
      cancelRequested: false,
      createdAt: 1_000,
      updatedAt: 1_000,
    };
    expect(hasPersistedResult({ ...base, error: encodeCiAbsentWait(1_000) })).toBe(false);
    expect(hasPersistedResult({ ...base, error: encodeCiPendingWait(1_000) })).toBe(false);
    expect(hasPersistedResult({ ...base, error: encodeCiLookupMarker(1, 1_000) })).toBe(false);
    expect(hasPersistedResult({ ...base, error: "boom" })).toBe(true);
  });

  test("requeueInfra succeeds for a leased row carrying a router wait marker", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000, new Date(1_000));
    store.rows[0]!.error = encodeCiAbsentWait(500);
    const marker = encodeCiLookupMarker(1, 500);
    expect(await store.requeueInfra(leased!.id, "engine-1", 15_000, marker, new Date(1_000))).toBe(true);
    expect(store.rows[0]?.state).toBe("queued");
    expect(store.rows[0]?.error).toBe(marker);
  });

  test("reclaim requeues a leased wait-marker row instead of publishing it", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 1, new Date(1_000));
    store.rows[0]!.error = encodeCiAbsentWait(1_000);
    const result = await store.reclaimExpired(5, new Date(5_000));
    expect(result.publish).toHaveLength(0);
    expect(result.requeued).toHaveLength(1);
    expect(result.requeued[0]?.error).toContain("ci-wait-absent:");
    expect(leased).toBeDefined();
  });

  test("model reclaim still increments attempt after an infra marker", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 1, new Date(1_000));
    await store.requeueInfra(leased!.id, "engine-1", 1, encodeInfraMarker(2, 1_000), new Date(1_000));
    await store.lease("engine-1", 1, new Date(2_000));
    const result = await store.reclaimExpired(2, new Date(5_000));
    expect(result.requeued[0]?.attempt).toBe(1);
    expect(result.requeued[0]?.error).toBeNull();
  });

  test("github pr-read marker survives reclaim so the fresh-detail check repeats", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 1, new Date(1_000));
    const marker = encodeInfraMarker(2, 1_000, { githubPrReadRetry: true });
    await store.requeueInfra(leased!.id, "engine-1", 1, marker, new Date(1_000));
    await store.lease("engine-1", 1, new Date(2_000));
    const result = await store.reclaimExpired(5, new Date(5_000));
    expect(result.requeued[0]?.attempt).toBe(1);
    expect(result.requeued[0]?.error).toBe(marker);
    expect((await store.get(leased!.id))?.error).toBe(marker);
  });

  test("reclaim after max attempts publishes failure without requeue", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    await store.lease("engine-1", 1, new Date(1_000));
    await store.reclaimExpired(2, new Date(5_000));
    await store.lease("engine-1", 1, new Date(6_000));
    const result = await store.reclaimExpired(2, new Date(10_000));
    expect(result.requeued).toHaveLength(0);
    expect(result.publish).toHaveLength(1);
    expect(result.publish[0]?.attempt).toBe(2);
    expect(result.publish[0]?.error).toContain("max attempts");
    expect(result.publish[0]?.state).toBe("leased");
  });

  test("persist-ready reclaim extends leasedUntil so a second reclaim does not republish", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("dead-engine", 1, new Date(1_000));
    await store.saveResult(leased!.id, "dead-engine", {
      kind: "markdown",
      markdown: "Persisted review\n<!-- jumi-check: success -->",
    });
    const first = await store.reclaimExpired(2, new Date(5_000));
    expect(first.publish).toHaveLength(1);
    expect(first.publish[0]?.state).toBe("leased");
    expect(isReclaimOwner(first.publish[0]?.leasedBy)).toBe(true);
    expect(first.publish[0]?.leasedUntil).toBe(5_000 + HEARTBEAT_MS);
    expect(store.rows[0]?.leasedUntil).toBe(5_000 + HEARTBEAT_MS);
    const second = await store.reclaimExpired(2, new Date(5_000));
    expect(second.publish).toHaveLength(0);
    expect(second.requeued).toHaveLength(0);
    expect(store.rows[0]?.state).toBe("leased");
    expect(store.rows[0]?.publishedAt).toBeNull();
  });

  test("persisted markdown keeps the runner stamp for a reclaimed publish", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("dead-engine", 1, new Date(1_000));
    await store.saveResult(leased!.id, "dead-engine", {
      kind: "markdown",
      markdown: "Persisted review\n<!-- jumi-check: success -->",
      runner: "_Jumi · opencode · xai/grok-4.6 (high)_",
    });
    const reclaimed = await store.reclaimExpired(2, new Date(5_000));
    expect(reclaimed.publish[0]?.resultRunner).toBe("_Jumi · opencode · xai/grok-4.6 (high)_");
  });

  test("expireLease nulls leasedBy so a late heartbeat cannot restore leasedUntil", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000, new Date(1_000));
    expect(leased?.leasedBy).toBe("engine-1");
    expect(await store.expireLease(leased!.id, "engine-1", new Date(2_000))).toBe(true);
    const expired = await store.get(leased!.id);
    expect(expired?.state).toBe("leased");
    expect(expired?.leasedBy).toBeNull();
    expect(expired?.leasedUntil).toBe(1_999);
    expect(await store.heartbeat(leased!.id, "engine-1", 60_000, new Date(3_000))).toBe(false);
    const after = await store.get(leased!.id);
    expect(after?.leasedBy).toBeNull();
    expect(after?.leasedUntil).toBe(1_999);
  });

  test("reclaim claim blocks original engine saveResult, expireLease, and markPublished", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("dead-engine", 1, new Date(1_000));
    await store.saveResult(leased!.id, "dead-engine", {
      kind: "markdown",
      markdown: "Persisted review\n<!-- jumi-check: success -->",
    });
    const reclaimed = await store.reclaimExpired(2, new Date(5_000));
    expect(isReclaimOwner(reclaimed.publish[0]?.leasedBy)).toBe(true);

    await expect(store.saveResult(leased!.id, "dead-engine", { kind: "skip", reason: "late" })).rejects.toThrow(
      "cannot save result"
    );
    expect(store.rows[0]?.resultMarkdown).toContain("Persisted review");
    expect(isReclaimOwner(store.rows[0]?.leasedBy)).toBe(true);

    expect(await store.expireLease(leased!.id, "dead-engine")).toBe(false);
    expect(isReclaimOwner(store.rows[0]?.leasedBy)).toBe(true);
    expect(store.rows[0]?.leasedUntil).toBe(5_000 + HEARTBEAT_MS);

    await expect(store.markPublished(leased!.id, "dead-engine", { state: "succeeded" })).rejects.toThrow(
      "cannot mark published"
    );
    expect(store.rows[0]?.state).toBe("leased");
    expect(isReclaimOwner(store.rows[0]?.leasedBy)).toBe(true);
  });

  test("reclaim owner accepts the legacy constant and per-claim suffixes", async () => {
    expect(isReclaimOwner(RECLAIM_LEASED_BY)).toBe(true);
    expect(isReclaimOwner(makeReclaimOwner())).toBe(true);
    expect(isReclaimOwner("engine-1")).toBe(false);
    expect(isReclaimOwner(null)).toBe(false);
  });

  test("sequential reclaims supersede: first holder acknowledge rejected, second succeeds", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("dead-engine", 1, new Date(1_000));
    await store.saveResult(leased!.id, "dead-engine", {
      kind: "markdown",
      markdown: "Persisted review\n<!-- jumi-check: success -->",
    });
    const first = await store.reclaimExpired(2, new Date(5_000));
    expect(first.publish).toHaveLength(1);
    const firstToken = first.publish[0]!.leasedBy!;
    expect(isReclaimOwner(firstToken)).toBe(true);
    const second = await store.reclaimExpired(2, new Date(5_000 + HEARTBEAT_MS + 1));
    expect(second.publish).toHaveLength(1);
    const secondToken = second.publish[0]!.leasedBy!;
    expect(isReclaimOwner(secondToken)).toBe(true);
    expect(secondToken).not.toBe(firstToken);
    await expect(store.markPublished(leased!.id, firstToken, { state: "succeeded" })).rejects.toThrow(
      "cannot mark published"
    );
    expect(await store.heartbeat(leased!.id, firstToken, 60_000, new Date(5_000 + HEARTBEAT_MS + 2))).toBe(false);
    expect(await store.expireLease(leased!.id, firstToken, new Date(5_000 + HEARTBEAT_MS + 2))).toBe(false);
    expect(store.rows[0]?.state).toBe("leased");
    await store.markPublished(leased!.id, secondToken, { state: "succeeded" });
    expect(store.rows[0]?.state).toBe("succeeded");
  });

  test("reclaim claims are per-row: no cross-effects between rows", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ prNumber: 7, headSha: "sha1" }));
    await store.enqueue(makeJob({ prNumber: 8, headSha: "sha2" }));
    const one = await store.lease("dead-engine", 1, new Date(1_000));
    const two = await store.lease("dead-engine", 1, new Date(1_000));
    expect(one?.id).not.toBe(two?.id);
    await store.saveResult(one!.id, "dead-engine", {
      kind: "markdown",
      markdown: "Persisted review\n<!-- jumi-check: success -->",
    });
    await store.saveResult(two!.id, "dead-engine", {
      kind: "markdown",
      markdown: "Persisted review\n<!-- jumi-check: success -->",
    });
    const claimed = await store.reclaimExpired(2, new Date(5_000));
    expect(claimed.publish).toHaveLength(2);
    const [tokenA, tokenB] = claimed.publish.map((row) => row.leasedBy!);
    expect(isReclaimOwner(tokenA)).toBe(true);
    expect(isReclaimOwner(tokenB)).toBe(true);
    expect(tokenA).not.toBe(tokenB);
    const idA = claimed.publish[0]!.id;
    const idB = claimed.publish[1]!.id;
    await expect(store.markPublished(idA, tokenB, { state: "succeeded" })).rejects.toThrow("cannot mark published");
    expect(await store.heartbeat(idA, tokenB, 60_000, new Date(6_000))).toBe(false);
    await store.markPublished(idA, tokenA, { state: "succeeded" });
    await store.markPublished(idB, tokenB, { state: "succeeded" });
    expect(store.rows.find((row) => row.id === idA)?.state).toBe("succeeded");
    expect(store.rows.find((row) => row.id === idB)?.state).toBe("succeeded");
  });

  test("releaseLease requeues without attempt++ and rejects persist-ready or foreign leases", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000, new Date(1_000));
    expect(leased?.attempt).toBe(0);
    expect(await store.releaseLease(leased!.id, "engine-other")).toBe(false);
    expect(store.rows[0]?.state).toBe("leased");
    expect(await store.releaseLease(leased!.id, "engine-1")).toBe(true);
    expect(store.rows[0]?.state).toBe("queued");
    expect(store.rows[0]?.leasedBy).toBeNull();
    expect(store.rows[0]?.leasedUntil).toBeNull();
    expect(store.rows[0]?.attempt).toBe(0);
    expect(await store.heartbeat(leased!.id, "engine-1", 60_000, new Date(3_000))).toBe(false);

    const persistStore = new MemoryReviewJobStore();
    await persistStore.enqueue(makeJob());
    const persist = await persistStore.lease("engine-1", 60_000);
    await persistStore.saveResult(persist!.id, "engine-1", {
      kind: "markdown",
      markdown: "Persisted review\n<!-- jumi-check: success -->",
    });
    expect(await persistStore.releaseLease(persist!.id, "engine-1")).toBe(false);
    expect(persistStore.rows[0]?.state).toBe("leased");
  });

  test("matching owner can expireLease; reclaim owner expire still lets the next tick retry", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000, new Date(1_000));
    expect(await store.expireLease(leased!.id, "engine-1", new Date(2_000))).toBe(true);
    expect(store.rows[0]?.leasedBy).toBeNull();
    expect(store.rows[0]?.leasedUntil).toBe(1_999);

    const store2 = new MemoryReviewJobStore();
    await store2.enqueue(makeJob());
    const persist = await store2.lease("dead-engine", 1, new Date(1_000));
    await store2.saveResult(persist!.id, "dead-engine", {
      kind: "markdown",
      markdown: "Persisted review\n<!-- jumi-check: success -->",
    });
    const claimed = await store2.reclaimExpired(2, new Date(5_000));
    expect(isReclaimOwner(claimed.publish[0]?.leasedBy)).toBe(true);
    expect(await store2.expireLease(persist!.id, claimed.publish[0]!.leasedBy!, new Date(6_000))).toBe(true);
    expect(store2.rows[0]?.leasedBy).toBeNull();
    expect(store2.rows[0]?.leasedUntil).toBe(5_999);
    const retry = await store2.reclaimExpired(2, new Date(7_000));
    expect(retry.publish).toHaveLength(1);
    expect(isReclaimOwner(retry.publish[0]?.leasedBy)).toBe(true);
  });

  test("expireLease overwrites a stale runner and clears it when the runner is unknown", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const first = await store.lease("engine-1", 60_000, new Date(1_000));
    expect(await store.expireLease(first!.id, "engine-1", new Date(2_000), "grok")).toBe(true);
    expect(store.rows[0]?.resultRunner).toBe("grok");
    const reclaimed = await store.reclaimExpired(5, new Date(3_000));
    expect(reclaimed.requeued).toHaveLength(1);
    expect(reclaimed.requeued[0]?.resultRunner).toBe("grok");
    const second = await store.lease("engine-2", 60_000, new Date(3_000));
    expect(second?.resultRunner).toBe("grok");
    // The second attempt fails without an attached runner stamp: the stale
    // name must clear so the next retry draws fresh instead of rotating
    // after the previous attempt's runner again.
    expect(await store.expireLease(second!.id, "engine-2", new Date(4_000))).toBe(true);
    expect(store.rows[0]?.resultRunner).toBeNull();
  });

  test("requeueInfra records the failed runner and clears it for a non-runner backoff", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("engine-1", 60_000, new Date(1_000));
    expect(await store.requeueInfra(leased!.id, "engine-1", 60_000, "quota-wait:1:1000", new Date(1_000), "grok")).toBe(
      true
    );
    expect(store.rows[0]?.resultRunner).toBe("grok");
    const retry = await store.lease("engine-2", 60_000, new Date(70_000));
    expect(retry?.resultRunner).toBe("grok");
    expect(await store.requeueInfra(retry!.id, "engine-2", 60_000, "infra-retry:1:1000", new Date(70_000), null)).toBe(
      true
    );
    expect(store.rows[0]?.resultRunner).toBeNull();
  });

  test("skip latch is shared and kill-switch clear bumps generation", async () => {
    const store = new MemoryReviewJobStore();
    expect(await store.readIssueSkipLatch("kirmanak", "demo", 12)).toEqual({ generation: 0, skipReason: null });
    await store.setIssueSkipReason("kirmanak", "demo", 12, "stuck: cannot resolve conflicts");
    expect(await store.readIssueSkipLatch("kirmanak", "demo", 12)).toEqual({
      generation: 0,
      skipReason: "stuck: cannot resolve conflicts",
    });
    await store.skipLatches.put(
      { owner: "kirmanak", repo: "demo", issueNumber: 12 },
      { followup: { round: 3 }, stuck: { fingerprints: [{ kind: "action", hash: "aaa" }] } }
    );
    expect(await store.clearIssueSkipLatch("kirmanak", "demo", 12)).toEqual({ generation: 1, skipReason: null });
    expect(await store.readIssueSkipLatch("kirmanak", "demo", 12)).toEqual({ generation: 1, skipReason: null });
    expect(await store.skipLatches.get({ owner: "kirmanak", repo: "demo", issueNumber: 12 })).toEqual({
      followup: {},
      conflict: {},
      ci: {},
      stuck: {},
      reviewStuck: {},
    });
    await store.setIssueSkipReason("kirmanak", "demo", 12, "stuck: repeated error");
    expect(await store.readIssueSkipLatch("kirmanak", "demo", 12)).toEqual({
      generation: 1,
      skipReason: "stuck: repeated error",
    });
    expect(await store.clearIssueSkipLatch("kirmanak", "demo", 12)).toEqual({ generation: 2, skipReason: null });
  });

  test("countSucceeded scopes follow-ups to the current skip-latch generation", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: "sha0", delivery: "d0" }));
    const first = await store.lease("worker-1", 60_000, undefined, WORKER_JOB_KINDS);
    expect(first?.payload?.generation).toBe(0);
    await store.markPublished(first!.id, first!.leasedBy!, { state: "succeeded" });
    expect(await store.countSucceeded("follow-up", "kirmanak", "demo", 12)).toBe(1);
    await store.clearIssueSkipLatch("kirmanak", "demo", 12);
    expect(await store.countSucceeded("follow-up", "kirmanak", "demo", 12)).toBe(0);
    expect(store.rows.filter((row) => row.kind === "follow-up" && row.state === "succeeded")).toHaveLength(1);
    await store.enqueueIssue(makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: "sha1", delivery: "d1" }));
    const second = await store.lease("worker-1", 60_000, undefined, WORKER_JOB_KINDS);
    expect(second?.payload?.generation).toBe(1);
    await store.markPublished(second!.id, second!.leasedBy!, { state: "succeeded" });
    expect(await store.countSucceeded("follow-up", "kirmanak", "demo", 12)).toBe(1);
  });

  test("retried delivery repeats only effects that did not settle", async () => {
    const store = new MemoryReviewJobStore();
    const delivery = "ci-delivery-1";
    const jobA = makeIssueJob({
      delivery,
      mode: "follow-up",
      issueNumber: 81,
      prNumber: 102,
      headSha: "sha-a",
      trigger: { event: "workflow_job", sender: "bot", workflowJobId: 11 },
    });
    const jobB = makeIssueJob({
      delivery,
      mode: "follow-up",
      issueNumber: 82,
      prNumber: 103,
      headSha: "sha-b",
      trigger: { event: "workflow_job", sender: "bot", workflowJobId: 12 },
    });
    // First delivery attempt: A settles, B fails before it enqueues.
    expect(await store.enqueueIssue(jobA)).toEqual({ key: expect.any(String), queued: true });
    const leasedA = await store.lease("worker-1", 60_000, undefined, WORKER_JOB_KINDS);
    expect(leasedA?.prNumber).toBe(102);
    await store.markPublished(leasedA!.id, leasedA!.leasedBy!, { state: "succeeded" });
    expect(leasedA?.state).toBe("leased");
    // Retry of the same delivery: A is already settled for this delivery so it
    // dedupes even though its queue key is no longer in flight; B runs.
    expect(await store.enqueueIssue(jobA)).toEqual({ key: expect.any(String), queued: false });
    expect(await store.enqueueIssue(jobB)).toEqual({ key: expect.any(String), queued: true });
    expect(store.rows.filter((row) => row.delivery === delivery)).toHaveLength(2);
  });

  test("a new delivery for the same PR stays eligible after the prior settled", async () => {
    const store = new MemoryReviewJobStore();
    const jobA = makeIssueJob({
      delivery: "ci-delivery-1",
      mode: "follow-up",
      issueNumber: 81,
      prNumber: 102,
      headSha: "sha-a",
      trigger: { event: "workflow_job", sender: "bot", workflowJobId: 11 },
    });
    expect(await store.enqueueIssue(jobA)).toEqual({ key: expect.any(String), queued: true });
    const leased = await store.lease("worker-1", 60_000, undefined, WORKER_JOB_KINDS);
    await store.markPublished(leased!.id, leased!.leasedBy!, { state: "succeeded" });
    // Same effect key but a different delivery is not suppressed.
    expect(await store.enqueueIssue({ ...jobA, delivery: "ci-delivery-2" })).toEqual({
      key: expect.any(String),
      queued: true,
    });
  });
});

describe("MemoryReviewJobStore.oldestQueuedAgeSeconds live holder exclusion (#1512)", () => {
  const nowMs = 1_800_000_000_000;
  const now = new Date(nowMs);
  const conflictAgeMs = 1_800_000;

  // A leased follow-up holds kirmanak/demo#12 while a conflict for the same
  // issue sits queued, created `conflictAgeMs` before `now` with a fresh
  // holder heartbeat.
  async function heldConflictStore() {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(
      makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: "holder-sha", delivery: "holder-d" })
    );
    await store.enqueueIssue(
      makeIssueJob({ mode: "conflict", prNumber: 7, headSha: "conflict-sha", delivery: "conflict-d" })
    );
    const leased = await store.lease("worker-1", 3_600_000, new Date(nowMs - 60_000), WORKER_JOB_KINDS);
    expect(leased?.kind).toBe("follow-up");
    const holder = store.rows.find((row) => row.kind === "follow-up")!;
    const conflict = store.rows.find((row) => row.kind === "conflict")!;
    expect(holder.state).toBe("leased");
    expect(conflict.state).toBe("queued");
    conflict.createdAt = nowMs - conflictAgeMs;
    conflict.updatedAt = conflict.createdAt;
    holder.updatedAt = nowMs - 60_000;
    holder.leasedUntil = nowMs + 3_540_000;
    return { store, holder, conflict };
  }

  test("a queued conflict held by a live follow-up reports age 0 and the HELP text says so", async () => {
    const { store } = await heldConflictStore();
    const ages = await store.oldestQueuedAgeSeconds(now);
    expect(ages.conflict).toBe(0);
    expect(ages.review).toBe(0);
    const text = await renderQueueMetrics(store, now);
    expect(text).toContain('jumi_review_jobs_oldest_queued_age_seconds{kind="conflict"} 0');
    expect(text).toContain(
      "# HELP jumi_review_jobs_oldest_queued_age_seconds Age in seconds of the oldest queued job by kind; worker rows waiting for a live job on the same issue are excluded"
    );
  });

  test("a holder whose heartbeat is older than the live window does not hide the queued conflict, even with leased_until in the future", async () => {
    const { store, holder } = await heldConflictStore();
    holder.updatedAt = nowMs - LIVE_WORKER_HOLDER_MAX_AGE_MS - 60_000;
    expect(holder.leasedUntil).toBeGreaterThan(nowMs);
    expect((await store.oldestQueuedAgeSeconds(now)).conflict).toBe(1_800);
  });

  test("a held conflict plus a newer unheld conflict on another issue reports the unheld row's age", async () => {
    const { store } = await heldConflictStore();
    await store.enqueueIssue(
      makeIssueJob({
        issueNumber: 13,
        htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/13",
        mode: "conflict",
        prNumber: 8,
        headSha: "other-sha",
        delivery: "other-d",
      })
    );
    const other = store.rows.find((row) => row.kind === "conflict" && row.issueNumber === 13)!;
    other.createdAt = nowMs - 600_000;
    other.updatedAt = other.createdAt;
    expect((await store.oldestQueuedAgeSeconds(now)).conflict).toBe(600);
  });

  test("a leased row for the same issue number in another repo does not hide the queued conflict", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(
      makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: "holder-sha", delivery: "holder-d" })
    );
    await store.enqueueIssue(
      makeIssueJob({
        repo: "other",
        htmlUrl: "https://gitea.kirmanak.stream/kirmanak/other/issues/12",
        mode: "conflict",
        prNumber: 7,
        headSha: "conflict-sha",
        delivery: "conflict-d",
      })
    );
    const leased = await store.lease("worker-1", 3_600_000, new Date(nowMs - 60_000), WORKER_JOB_KINDS);
    expect(leased?.kind).toBe("follow-up");
    const conflict = store.rows.find((row) => row.kind === "conflict")!;
    conflict.createdAt = nowMs - conflictAgeMs;
    conflict.updatedAt = conflict.createdAt;
    expect((await store.oldestQueuedAgeSeconds(now)).conflict).toBe(1_800);
  });

  test("a leased review row does not hide a queued worker row, and queued review ages are unchanged", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ prNumber: 7, headSha: "review-sha-1", delivery: "review-d1" }));
    await store.enqueue(makeJob({ prNumber: 8, headSha: "review-sha-2", delivery: "review-d2" }));
    await store.enqueueIssue(
      makeIssueJob({ mode: "conflict", prNumber: 7, headSha: "conflict-sha", delivery: "conflict-d" })
    );
    const leasedReview = await store.lease("engine-1", 3_600_000, new Date(nowMs - 60_000));
    expect(leasedReview?.kind).toBe("review");
    const reviewHolder = store.rows.find((row) => row.id === leasedReview!.id)!;
    // Give the review holder the worker issue number so only its kind can
    // keep it from hiding the queued conflict.
    reviewHolder.issueNumber = 12;
    reviewHolder.updatedAt = nowMs - 60_000;
    const queuedReview = store.rows.find((row) => row.kind === "review" && row.state === "queued")!;
    queuedReview.createdAt = nowMs - 900_000;
    queuedReview.updatedAt = queuedReview.createdAt;
    const conflict = store.rows.find((row) => row.kind === "conflict")!;
    conflict.createdAt = nowMs - conflictAgeMs;
    conflict.updatedAt = conflict.createdAt;
    const ages = await store.oldestQueuedAgeSeconds(now);
    expect(ages.conflict).toBe(1_800);
    expect(ages.review).toBe(900);
  });

  test("a reclaim-owner holder with a fresh heartbeat does not hide the queued conflict", async () => {
    const { store, holder } = await heldConflictStore();
    holder.leasedBy = makeReclaimOwner();
    expect(isReclaimOwner(holder.leasedBy)).toBe(true);
    expect((await store.oldestQueuedAgeSeconds(now)).conflict).toBe(1_800);
  });

  test("a holder left with leased_by NULL by expireLease does not hide the queued conflict", async () => {
    const { store, holder } = await heldConflictStore();
    expect(await store.expireLease(holder.id, "worker-1", new Date(nowMs - 60_000))).toBe(true);
    expect(holder.state).toBe("leased");
    expect(holder.leasedBy).toBeNull();
    expect(holder.updatedAt).toBe(nowMs - 60_000);
    expect((await store.oldestQueuedAgeSeconds(now)).conflict).toBe(1_800);
  });

  test("a holder left with leased_by NULL by forceExpireLease does not hide the queued conflict", async () => {
    const { store, holder } = await heldConflictStore();
    const observed = await store.get(holder.id);
    const expected = {
      generation: observed!.payload?.generation ?? 0,
      attempt: observed!.attempt,
      leasedBy: observed!.leasedBy,
    };
    expect(await store.forceExpireLease(holder.id, expected, new Date(nowMs - 60_000))).toBe(true);
    expect(holder.state).toBe("leased");
    expect(holder.leasedBy).toBeNull();
    expect(holder.updatedAt).toBe(nowMs - 60_000);
    expect((await store.oldestQueuedAgeSeconds(now)).conflict).toBe(1_800);
  });

  test("a cancel-requested holder with a fresh heartbeat does not hide the queued conflict", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(
      makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: "holder-sha", delivery: "holder-d" })
    );
    const leased = await store.lease("worker-1", 3_600_000, new Date(nowMs - 60_000), WORKER_JOB_KINDS);
    expect(leased?.kind).toBe("follow-up");
    // No queued sibling yet: the cancel only flags the leased holder.
    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12)).toBe(0);
    expect(await store.isCancelRequested(leased!.id)).toBe(true);
    await store.enqueueIssue(
      makeIssueJob({ mode: "conflict", prNumber: 7, headSha: "conflict-sha", delivery: "conflict-d" })
    );
    const holder = store.rows.find((row) => row.kind === "follow-up")!;
    holder.updatedAt = nowMs - 60_000;
    const conflict = store.rows.find((row) => row.kind === "conflict")!;
    conflict.createdAt = nowMs - conflictAgeMs;
    conflict.updatedAt = conflict.createdAt;
    expect((await store.oldestQueuedAgeSeconds(now)).conflict).toBe(1_800);
  });

  test("a queued quota-wait conflict reports its age with no holder", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(
      makeIssueJob({ mode: "conflict", prNumber: 7, headSha: "conflict-sha", delivery: "conflict-d" })
    );
    const conflict = store.rows.find((row) => row.kind === "conflict")!;
    conflict.createdAt = nowMs - conflictAgeMs;
    conflict.updatedAt = conflict.createdAt;
    conflict.error = encodeQuotaWaitMarker(1, conflict.createdAt);
    conflict.leasedUntil = nowMs + 60_000;
    expect((await store.oldestQueuedAgeSeconds(now)).conflict).toBe(1_800);
  });

  test("a queued quota-wait conflict reports its age even with a live holder on the same issue", async () => {
    const { store, conflict } = await heldConflictStore();
    conflict.error = encodeQuotaWaitMarker(1, conflict.createdAt);
    conflict.leasedUntil = nowMs + 60_000;
    expect((await store.oldestQueuedAgeSeconds(now)).conflict).toBe(1_800);
  });

  test("once the holder settles, the queued conflict's age counts from its original created_at again", async () => {
    const { store, holder, conflict } = await heldConflictStore();
    expect((await store.oldestQueuedAgeSeconds(now)).conflict).toBe(0);
    await store.markPublished(holder.id, "worker-1", { state: "succeeded" });
    expect(conflict.state).toBe("queued");
    expect(conflict.createdAt).toBe(nowMs - conflictAgeMs);
    expect((await store.oldestQueuedAgeSeconds(now)).conflict).toBe(1_800);
  });
});

describe("follow-up wake admission (#841)", () => {
  const wakeKey = "follow-up:kirmanak/demo#7:headsha";

  function followUpJob(overrides: Partial<IssueJob> = {}): IssueJob {
    return makeIssueJob({
      mode: "follow-up",
      prNumber: 7,
      headSha: "headsha",
      trigger: { event: "issue_comment", sender: "alice", commentId: 1 },
      ...overrides,
    });
  }

  test("leased A; distinct B defers with its exact trigger; replays create nothing", async () => {
    const store = new MemoryReviewJobStore();
    const jobA = followUpJob({ delivery: "delivery-a" });
    expect(await store.enqueueIssue(jobA)).toEqual({ key: wakeKey, queued: true });
    const leased = await store.lease("worker-1", 60_000, undefined, WORKER_JOB_KINDS);
    expect(leased?.state).toBe("leased");
    const jobB = followUpJob({
      delivery: "delivery-b",
      body: "Second wake",
      trigger: { event: "issue_comment", sender: "bob", commentId: 2 },
    });
    expect(await store.enqueueIssue(jobB)).toEqual({ key: wakeKey, queued: false, deferred: true });
    // The old row's payload is untouched: still A's delivery and trigger.
    const inflight = store.rows.find((row) => row.jobKey === wakeKey);
    expect(inflight?.delivery).toBe("delivery-a");
    expect(inflight?.state).toBe("leased");
    const pending = await store.wakeCauses.list(wakeKey, "pending");
    expect(pending).toHaveLength(1);
    expect(pending[0]?.payload).toMatchObject({
      trigger: { event: "issue_comment", sender: "bob", commentId: 2 },
      body: "Second wake",
    });
    // Replay of B with the same delivery creates no second cause.
    expect(await store.enqueueIssue(jobB)).toEqual({ key: wakeKey, queued: false });
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(1);
    // Replay of A's delivery creates none either: its cause is already promoted.
    expect(await store.enqueueIssue(jobA)).toEqual({ key: wakeKey, queued: false });
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(1);
    expect(await store.wakeCauses.list(wakeKey)).toHaveLength(2);
    // Settle A: B promotes, and a later replay of the now-promoted B still
    // creates nothing.
    const settled = await store.markPublished(leased!.id, leased!.leasedBy!, { state: "succeeded" });
    expect(settled).toMatchObject({ promoted: 1, parked: 0 });
    expect(await store.enqueueIssue(jobB)).toEqual({ key: wakeKey, queued: false });
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(0);
    expect(store.rows.filter((row) => row.state === "queued")).toHaveLength(1);
  });

  test("queued normal + merge-only B, and queued merge-only A + normal B, each run with their own intent", async () => {
    const normalThenMerge = new MemoryReviewJobStore();
    await normalThenMerge.enqueueIssue(followUpJob({ delivery: "normal-a" }));
    expect(
      await normalThenMerge.enqueueIssue(
        followUpJob({
          delivery: "merge-b",
          mergeOnly: true,
          trigger: { event: "push", sender: "alice" },
        })
      )
    ).toEqual({ key: wakeKey, queued: false, deferred: true });
    const pendingMerge = await normalThenMerge.wakeCauses.list(wakeKey, "pending");
    expect(pendingMerge).toHaveLength(1);
    expect(pendingMerge[0]?.payload).toMatchObject({ mergeOnly: true });
    const leasedNormal = await normalThenMerge.lease("worker-1", 60_000, undefined, WORKER_JOB_KINDS);
    expect(leasedNormal?.payload).not.toMatchObject({ mergeOnly: true });
    const settledNormal = await normalThenMerge.markPublished(leasedNormal!.id, leasedNormal!.leasedBy!, {
      state: "succeeded",
    });
    expect(settledNormal).toMatchObject({ cancelled: false, promoted: 1, parked: 0 });
    const mergeRun = await normalThenMerge.lease("worker-2", 60_000, undefined, WORKER_JOB_KINDS);
    expect(mergeRun?.payload).toMatchObject({ mergeOnly: true });

    const mergeThenNormal = new MemoryReviewJobStore();
    await mergeThenNormal.enqueueIssue(followUpJob({ delivery: "merge-a", mergeOnly: true }));
    expect(await mergeThenNormal.enqueueIssue(followUpJob({ delivery: "normal-b" }))).toEqual({
      key: wakeKey,
      queued: false,
      deferred: true,
    });
    const pendingNormal = await mergeThenNormal.wakeCauses.list(wakeKey, "pending");
    expect(pendingNormal).toHaveLength(1);
    const pendingPayload = pendingNormal[0]?.payload as { mergeOnly?: boolean } | undefined;
    expect(pendingPayload?.mergeOnly).toBeUndefined();
    const leasedMerge = await mergeThenNormal.lease("worker-1", 60_000, undefined, WORKER_JOB_KINDS);
    expect(leasedMerge?.payload).toMatchObject({ mergeOnly: true });
    const settledMerge = await mergeThenNormal.markPublished(leasedMerge!.id, leasedMerge!.leasedBy!, {
      state: "succeeded",
    });
    expect(settledMerge).toMatchObject({ cancelled: false, promoted: 1, parked: 0 });
    const normalRun = await mergeThenNormal.lease("worker-2", 60_000, undefined, WORKER_JOB_KINDS);
    expect((normalRun?.payload as { mergeOnly?: boolean } | null)?.mergeOnly).toBeUndefined();
  });

  test("empty-delivery payloads dedupe canonically: same payload replays, different payload defers", async () => {
    const store = new MemoryReviewJobStore();
    const base = followUpJob({ delivery: "" });
    expect(await store.enqueueIssue(base)).toEqual({ key: wakeKey, queued: true });
    expect(await store.enqueueIssue(followUpJob({ delivery: "" }))).toEqual({ key: wakeKey, queued: false });
    expect(await store.wakeCauses.list(wakeKey)).toHaveLength(1);
    const different = followUpJob({
      delivery: "",
      body: "A different wake",
      trigger: { event: "issue_comment", sender: "alice", commentId: 9 },
    });
    expect(await store.enqueueIssue(different)).toEqual({ key: wakeKey, queued: false, deferred: true });
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(1);
  });

  test("persistence failure throws and leaves no trace; a retry records once", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(followUpJob({ delivery: "delivery-a" }));
    const jobB = followUpJob({ delivery: "delivery-b" });
    const record = store.wakeCauses.record.bind(store.wakeCauses);
    store.wakeCauses.record = async () => {
      throw new QueueUnavailableError("queue unavailable");
    };
    await expect(store.enqueueIssue(jobB)).rejects.toThrow("queue unavailable");
    expect(store.rows).toHaveLength(1);
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(0);
    store.wakeCauses.record = record;
    expect(await store.enqueueIssue(jobB)).toEqual({ key: wakeKey, queued: false, deferred: true });
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(1);
  });

  test("generation reset between record and settle parks generation-reset and promotes nothing", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(followUpJob({ delivery: "delivery-a" }));
    await store.enqueueIssue(followUpJob({ delivery: "delivery-b" }));
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(1);
    await store.clearIssueSkipLatch("kirmanak", "demo", 12);
    const leased = await store.lease("worker-1", 60_000, undefined, WORKER_JOB_KINDS);
    const settled = await store.markPublished(leased!.id, leased!.leasedBy!, { state: "succeeded" });
    expect(settled).toMatchObject({ cancelled: false, promoted: 0, parked: 1 });
    const parked = await store.wakeCauses.list(wakeKey, "parked");
    expect(parked).toHaveLength(1);
    expect(parked[0]?.parkReason).toBe("generation-reset");
    expect(store.rows.filter((row) => row.state === "queued")).toHaveLength(0);
    // A replay of the parked cause still creates nothing.
    expect(await store.enqueueIssue(followUpJob({ delivery: "delivery-b" }))).toEqual({
      key: wakeKey,
      queued: false,
    });
    expect(await store.wakeCauses.list(wakeKey)).toHaveLength(2);
  });

  test("concurrent B and C both persist; concurrent identical B persists once", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(followUpJob({ delivery: "delivery-a" }));
    const jobB = followUpJob({
      delivery: "delivery-b",
      trigger: { event: "issue_comment", sender: "b", commentId: 2 },
    });
    const jobC = followUpJob({
      delivery: "delivery-c",
      trigger: { event: "issue_comment", sender: "c", commentId: 3 },
    });
    const [resultB, resultC] = await Promise.all([store.enqueueIssue(jobB), store.enqueueIssue(jobC)]);
    expect(resultB).toEqual({ key: wakeKey, queued: false, deferred: true });
    expect(resultC).toEqual({ key: wakeKey, queued: false, deferred: true });
    expect(await store.wakeCauses.countPending(wakeKey)).toBe(2);

    const single = new MemoryReviewJobStore();
    await single.enqueueIssue(followUpJob({ delivery: "delivery-a" }));
    const jobD = followUpJob({ delivery: "delivery-d" });
    const [first, second] = await Promise.all([single.enqueueIssue(jobD), single.enqueueIssue({ ...jobD })]);
    expect([first, second]).toContainEqual({ key: wakeKey, queued: false, deferred: true });
    expect([first, second]).toContainEqual({ key: wakeKey, queued: false });
    expect([first, second]).toHaveLength(2);
    expect(await single.wakeCauses.countPending(wakeKey)).toBe(1);
  });

  test("a wake racing the settle is never stranded: pending-then-promoted or inserted ordinary", async () => {
    const raced = new MemoryReviewJobStore();
    await raced.enqueueIssue(followUpJob({ delivery: "delivery-a" }));
    const leasedA = await raced.lease("worker-1", 60_000, undefined, WORKER_JOB_KINDS);
    const jobB = followUpJob({ delivery: "delivery-b" });
    const [enqueued, settled] = await Promise.all([
      raced.enqueueIssue(jobB),
      raced.markPublished(leasedA!.id, leasedA!.leasedBy!, { state: "succeeded" }),
    ]);
    expect(enqueued).toEqual({ key: wakeKey, queued: false, deferred: true });
    expect(settled).toMatchObject({ promoted: 1, parked: 0 });
    const queuedAfterRace = raced.rows.filter((row) => row.state === "queued");
    expect(queuedAfterRace).toHaveLength(1);
    expect(queuedAfterRace[0]?.delivery).toBe("delivery-b");

    // When the settle lands first, the same wake inserts an ordinary row instead.
    const settledFirst = new MemoryReviewJobStore();
    await settledFirst.enqueueIssue(followUpJob({ delivery: "delivery-a" }));
    const leasedFirst = await settledFirst.lease("worker-1", 60_000, undefined, WORKER_JOB_KINDS);
    await settledFirst.markPublished(leasedFirst!.id, leasedFirst!.leasedBy!, { state: "succeeded" });
    expect(await settledFirst.enqueueIssue(followUpJob({ delivery: "delivery-b" }))).toEqual({
      key: wakeKey,
      queued: true,
    });
    expect(settledFirst.rows.filter((row) => row.state === "queued")).toHaveLength(1);
  });
});

describe("MemoryReviewJobStore.forceExpireLease guard", () => {
  test("stale observation leaves the replacement lease untouched", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob());
    const first = await store.leaseJobById(1, "pod-1", 60_000, new Date(1_000));
    expect(first.leased).toBe(true);
    const observed = await store.get(1);
    const stale = {
      generation: observed!.payload?.generation ?? 0,
      attempt: observed!.attempt,
      leasedBy: observed!.leasedBy,
    };
    // Replacement attempt acquires the row between observation and write.
    expect(await store.forceExpireLease(1, stale, new Date(2_000))).toBe(true);
    const reclaimed = await store.reclaimExpired(5, new Date(2_001), 1_000, WORKER_JOB_KINDS);
    expect(reclaimed.requeued).toHaveLength(1);
    const second = await store.leaseJobById(1, "pod-2", 60_000, new Date(3_000));
    expect(second.leased).toBe(true);
    // Stale write reports no update; the replacement lease is unchanged.
    expect(await store.forceExpireLease(1, stale, new Date(4_000))).toBe(false);
    const row = await store.get(1);
    expect(row?.state).toBe("leased");
    expect(row?.attempt).toBe(1);
    expect(row?.leasedBy).toBe("pod-2");
    expect(row?.leasedUntil).toBe(3_000 + 60_000);
  });

  test("unchanged leased observation expires immediately", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob());
    await store.leaseJobById(1, "pod-1", 60_000, new Date(1_000));
    const observed = await store.get(1);
    const expected = {
      generation: observed!.payload?.generation ?? 0,
      attempt: observed!.attempt,
      leasedBy: observed!.leasedBy,
    };
    expect(await store.forceExpireLease(1, expected, new Date(2_000))).toBe(true);
    const row = await store.get(1);
    expect(row?.state).toBe("leased");
    expect(row?.leasedBy).toBeNull();
    expect(row?.leasedUntil).toBeLessThan(2_000);
    const reclaimed = await store.reclaimExpired(5, new Date(2_001), 1_000, WORKER_JOB_KINDS);
    expect(reclaimed.requeued).toHaveLength(1);
    expect(reclaimed.requeued[0].attempt).toBe(1);
  });

  test("queued row leased by the dispatcher expires with the fresh observation", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob());
    const leased = await store.leaseJobById(1, "dispatch-worker", 60_000, new Date(1_000));
    expect(leased.leased).toBe(true);
    const observed = leased.leased ? leased.row : await store.get(1).then((r) => r!);
    const expected = {
      generation: observed.payload?.generation ?? 0,
      attempt: observed.attempt,
      leasedBy: observed.leasedBy,
    };
    expect(await store.forceExpireLease(1, expected, new Date(2_000))).toBe(true);
    expect((await store.get(1))?.leasedBy).toBeNull();
  });
});

type FakeSql = {
  unsafe(query: string, params?: unknown[]): Promise<unknown>;
  begin<T>(fn: (tx: FakeSql) => Promise<T>): Promise<T>;
};

describe("PgReviewJobStore.enqueue", () => {
  test("retry of an in-flight job_key does not cancel queued successors", async () => {
    const { sql, queries } = recordingSql();
    const store = new PgReviewJobStore(sql);
    expect(await store.enqueue(makeJob({ headSha: "sha1" }))).toEqual({
      key: "kirmanak/demo#7:sha1",
      queued: false,
    });
    expect(queries.some((query) => query.includes("cancelled"))).toBe(false);
  });

  test("cancels queued predecessors only after a successful insert", async () => {
    const { sql, queries } = recordingSql({ insertRows: [{ id: 1 }] });
    const store = new PgReviewJobStore(sql);
    expect(await store.enqueue(makeJob({ headSha: "new" }))).toEqual({
      key: "kirmanak/demo#7:new",
      queued: true,
    });
    const insertAt = queries.findIndex((query) => query.includes("INSERT"));
    const cancelAt = queries.findIndex((query) => query.includes("cancelled"));
    expect(insertAt).toBeGreaterThanOrEqual(0);
    expect(cancelAt).toBeGreaterThan(insertAt);
  });

  test("does not insert or cancel when a queued SHA has a newer pr_updated_at", async () => {
    const { sql, queries } = recordingSql({
      inflightRows: [{ job_key: "kirmanak/demo#7:sha2", pr_updated_at: "2026-05-23T00:00:02Z" }],
    });
    const store = new PgReviewJobStore(sql);
    expect(await store.enqueue(makeJob({ headSha: "sha1", prUpdatedAt: "2026-05-23T00:00:01Z" }))).toEqual({
      key: "kirmanak/demo#7:sha1",
      queued: false,
    });
    // A stale SHA inserts no review job and cancels nothing. Reopen bookkeeping
    // (recovery_reopens) may still write for the open PR; only review-job
    // inserts are forbidden here, matching the precise checks below.
    expect(queries.some((query) => query.includes("INSERT INTO review_jobs"))).toBe(false);
    expect(queries.some((query) => query.includes("cancelled"))).toBe(false);
  });

  test("inserts after a non-terminal closed skip", async () => {
    const { sql, queries } = recordingSql({
      doneRows: [{ state: "skipped", result_reason: "PR is closed" }],
      insertRows: [{ id: 1 }],
    });
    const store = new PgReviewJobStore(sql);
    expect(await store.enqueue(makeJob())).toEqual({
      key: "kirmanak/demo#7:headsha",
      queued: true,
    });
    expect(queries.some((query) => query.includes("INSERT"))).toBe(true);
  });

  test("same-key leased inflight sets rewake_requested instead of inserting", async () => {
    const { sql, queries } = recordingSql({
      inflightRows: [{ job_key: "kirmanak/demo#7:headsha", pr_updated_at: null }],
    });
    const store = new PgReviewJobStore(sql);
    expect(await store.enqueue(makeJob())).toEqual({
      key: "kirmanak/demo#7:headsha",
      queued: false,
    });
    const wake = queries.find((query) => query.includes("rewake_requested"));
    expect(wake).toContain("state = 'leased' THEN TRUE");
    expect(wake).toContain("ci-lookup-retry:%");
    expect(wake).toContain("ci-wait-pending:%");
    expect(wake).toContain("ci-wait-absent:%");
    expect(wake).toContain("leased_until");
    // Waiting markers clear fully on a CI-completion wake; the legacy
    // lookup backoff marker is preserved for its budget accounting.
    expect(wake).toContain("error = CASE");
    expect(queries.some((query) => query.includes("INSERT INTO review_jobs"))).toBe(false);
  });

  test("locks inflight rows FOR UPDATE in id order", async () => {
    const { sql, queries } = recordingSql();
    const store = new PgReviewJobStore(sql);
    await store.enqueue(makeJob());
    const inflight = queries.find((query) => query.includes("FOR UPDATE") && !query.includes("SKIP LOCKED"));
    expect(inflight).toContain("ORDER BY id");
  });

  test("does not insert after an incomplete-review skip", async () => {
    const { sql, queries } = recordingSql({
      doneRows: [{ state: "skipped", result_reason: "Incomplete review: no output" }],
    });
    const store = new PgReviewJobStore(sql);
    expect(await store.enqueue(makeJob())).toEqual({
      key: "kirmanak/demo#7:headsha",
      queued: false,
    });
    expect(queries.some((query) => query.includes("INSERT INTO review_jobs"))).toBe(false);
  });
});

describe("PgReviewJobStore expireLease", () => {
  test("nulls leased_by so a late heartbeat cannot restore leasedUntil", async () => {
    let leasedBy: string | null = "engine-1";
    let leasedUntil = new Date(Date.now() + 60_000).toISOString();
    const queries: string[] = [];
    const sql: FakeSql = {
      async unsafe(query: string, params?: unknown[]) {
        queries.push(query);
        if (query.includes("leased_by = NULL")) {
          if (!query.includes("leased_by = $2") || !query.includes("state = 'leased'")) return [];
          if (leasedBy !== params?.[1]) return [];
          leasedUntil = String(params?.[2]);
          leasedBy = null;
          return [{ id: 1 }];
        }
        if (query.includes("leased_by = $2") && query.includes("state = 'leased'")) {
          if (leasedBy !== params?.[1]) return [];
          leasedUntil = String(params?.[2]);
          return [{ id: 1 }];
        }
        return [];
      },
      async begin<T>(fn: (tx: FakeSql) => Promise<T>) {
        return fn(sql);
      },
    };
    const store = new PgReviewJobStore(sql);
    expect(await store.expireLease(1, "engine-1", new Date(2_000))).toBe(true);
    expect(queries.some((query) => query.includes("leased_by = $2") && query.includes("leased_by = NULL"))).toBe(true);
    expect(leasedBy).toBeNull();
    expect(leasedUntil).toBe(new Date(1_999).toISOString());
    expect(await store.heartbeat(1, "engine-1", 60_000, new Date(3_000))).toBe(false);
    expect(leasedUntil).toBe(new Date(1_999).toISOString());
  });
});

describe("PgReviewJobStore releaseLease", () => {
  test("requeues without a persisted result and no-ops persist-ready rows", async () => {
    let state = "leased";
    let leasedBy: string | null = "engine-1";
    let leasedUntil: string | null = new Date(Date.now() + 60_000).toISOString();
    let resultMarkdown: string | null = null;
    const queries: string[] = [];
    const sql: FakeSql = {
      async unsafe(query: string, params?: unknown[]) {
        queries.push(query);
        if (query.includes("state = 'queued'") && query.includes("leased_by = NULL")) {
          if (leasedBy !== params?.[1] || resultMarkdown) return [];
          state = "queued";
          leasedBy = null;
          leasedUntil = null;
          return [{ id: 1 }];
        }
        return [];
      },
      async begin<T>(fn: (tx: FakeSql) => Promise<T>) {
        return fn(sql);
      },
    };
    const store = new PgReviewJobStore(sql);
    expect(await store.releaseLease(1, "engine-1")).toBe(true);
    expect(
      queries.some((query) => query.includes("state = 'queued'") && query.includes("result_markdown IS NULL"))
    ).toBe(true);
    expect(state).toBe("queued");
    expect(leasedBy).toBeNull();
    expect(leasedUntil).toBeNull();

    state = "leased";
    leasedBy = "engine-1";
    resultMarkdown = "Persisted review";
    expect(await store.releaseLease(1, "engine-1")).toBe(false);
    expect(state).toBe("leased");
  });
});

describe("PgReviewJobStore saveResult and markPublished", () => {
  test("throws when no row is affected and requires leased_by", async () => {
    const queries: string[] = [];
    const sql: FakeSql = {
      async unsafe(query: string) {
        queries.push(query);
        return [];
      },
      async begin<T>(fn: (tx: FakeSql) => Promise<T>) {
        return fn(sql);
      },
    };
    const store = new PgReviewJobStore(sql);
    await expect(store.saveResult(1, "engine-1", { kind: "skip", reason: "late" })).rejects.toThrow(
      "cannot save result"
    );
    expect(queries.some((query) => query.includes("leased_by = $2") && query.includes("state = 'leased'"))).toBe(true);
    await expect(store.markPublished(1, "engine-1", { state: "succeeded" })).rejects.toThrow("cannot mark published");
    expect(queries.some((query) => query.includes("leased_by = $2") && query.includes("state = 'leased'"))).toBe(true);
    expect(queries.some((query) => query.includes("rewake_requested"))).toBe(true);
  });
});

describe("PgReviewJobStore.reclaimExpired", () => {
  test("persist-ready reclaim updates leased_until so a second select does not republish", async () => {
    const persistRow = {
      id: 1,
      job_key: "kirmanak/demo#7:headsha",
      owner: "kirmanak",
      repo: "demo",
      pr_number: 7,
      head_sha: "headsha",
      delivery: "delivery-1",
      state: "leased",
      attempt: 0,
      leased_by: "dead-engine",
      leased_until: new Date(1_000).toISOString(),
      result_markdown: "Persisted review",
      result_reason: null,
      error: null,
      pending_status_at: null,
      published_at: null,
      pr_updated_at: null,
      created_at: new Date(0).toISOString(),
      updated_at: new Date(1_000).toISOString(),
    };
    let leasedUntil = persistRow.leased_until;
    let leasedBy: string | null = persistRow.leased_by;
    const queries: string[] = [];
    const sql: FakeSql = {
      async unsafe(query: string, params?: unknown[]) {
        queries.push(query);
        if (query.includes("FOR UPDATE SKIP LOCKED")) {
          if (Date.parse(String(leasedUntil)) < Date.parse(String(params?.[0]))) {
            return [{ ...persistRow, leased_by: leasedBy, leased_until: leasedUntil }];
          }
          return [];
        }
        if (query.includes("UPDATE") && query.includes("leased_until")) {
          leasedBy = String(params?.[1]);
          leasedUntil = String(params?.[2]);
          return [{ ...persistRow, leased_by: leasedBy, leased_until: leasedUntil }];
        }
        return [];
      },
      async begin<T>(fn: (tx: FakeSql) => Promise<T>) {
        return fn(sql);
      },
    };
    const store = new PgReviewJobStore(sql);
    const first = await store.reclaimExpired(2, new Date(5_000), 30_000);
    expect(first.publish).toHaveLength(1);
    expect(isReclaimOwner(first.publish[0]?.leasedBy)).toBe(true);
    expect(first.publish[0]?.leasedUntil).toBe(35_000);
    expect(queries.some((query) => query.includes("UPDATE") && query.includes("leased_until"))).toBe(true);
    const second = await store.reclaimExpired(2, new Date(5_000), 30_000);
    expect(second.publish).toHaveLength(0);
    expect(second.requeued).toHaveLength(0);
  });
});

describe("PgReviewJobStore.migrate", () => {
  test("requeues extra leased worker rows before creating the unique issue index", () => {
    const requeueAt = REVIEW_JOBS_SCHEMA_SQL.indexOf("ROW_NUMBER()");
    const indexAt = REVIEW_JOBS_SCHEMA_SQL.indexOf("review_jobs_leased_worker_issue");
    expect(requeueAt).toBeGreaterThanOrEqual(0);
    expect(indexAt).toBeGreaterThan(requeueAt);
    expect(REVIEW_JOBS_SCHEMA_SQL).toContain("WHERE rn > 1");
    expect(REVIEW_JOBS_SCHEMA_SQL).toContain("state = 'queued'");
    expect(ISSUE_SKIP_LATCHES_SCHEMA_SQL).toContain("generation INTEGER NOT NULL DEFAULT 0");
    expect(ISSUE_SKIP_LATCHES_SCHEMA_SQL).toContain("skip_reason TEXT");
  });
});

describe("isUniqueViolation", () => {
  test("detects postgres 23505 including wrapped queue errors", () => {
    expect(isUniqueViolation(Object.assign(new Error("duplicate key"), { code: "23505" }))).toBe(true);
    // The shape Bun actually throws; test/review_jobs_pg.test.ts pins it against a real server.
    expect(
      isUniqueViolation(
        Object.assign(new Error("duplicate key value violates unique constraint"), {
          code: "ERR_POSTGRES_SERVER_ERROR",
          errno: "23505",
        })
      )
    ).toBe(true);
    expect(
      isUniqueViolation(new QueueUnavailableError(Object.assign(new Error("duplicate key"), { code: "23505" })))
    ).toBe(true);
    expect(isUniqueViolation(new QueueUnavailableError(new Error("connection refused")))).toBe(false);
  });
});

describe("PgReviewJobStore.lease unique violation", () => {
  test("retries once then skips", async () => {
    let calls = 0;
    const sql: FakeSql = {
      async unsafe() {
        calls++;
        throw Object.assign(new Error("duplicate key"), { code: "23505" });
      },
      async begin<T>(fn: (tx: FakeSql) => Promise<T>) {
        return fn(sql);
      },
    };
    const store = new PgReviewJobStore(sql);
    expect(await store.lease("worker-1", 60_000, new Date(0), WORKER_JOB_KINDS)).toBeUndefined();
    expect(calls).toBe(2);
  });

  test("retries unique violation then leases", async () => {
    let calls = 0;
    const sql: FakeSql = {
      async unsafe() {
        calls++;
        if (calls === 1) throw Object.assign(new Error("duplicate key"), { code: "23505" });
        return [
          {
            id: 9,
            job_key: "follow-up:kirmanak/demo#127:headsha",
            kind: "follow-up",
            owner: "kirmanak",
            repo: "demo",
            pr_number: 127,
            head_sha: "headsha",
            issue_number: 12,
            payload: null,
            delivery: "d1",
            state: "leased",
            attempt: 0,
            leased_by: "worker-1",
            leased_until: new Date(60_000).toISOString(),
            result_markdown: null,
            result_reason: null,
            error: null,
            pending_status_at: null,
            published_at: null,
            pr_updated_at: null,
            created_at: new Date(0).toISOString(),
            updated_at: new Date(0).toISOString(),
          },
        ];
      },
      async begin<T>(fn: (tx: FakeSql) => Promise<T>) {
        return fn(sql);
      },
    };
    const store = new PgReviewJobStore(sql);
    const row = await store.lease("worker-1", 60_000, new Date(0), WORKER_JOB_KINDS);
    expect(row?.id).toBe(9);
    expect(calls).toBe(2);
  });
});

describe("PgReviewJobStore infra requeue", () => {
  test("does not increment attempt and sets leased_until for backoff", async () => {
    const queries: { query: string; params?: unknown[] }[] = [];
    const sql: FakeSql = {
      async unsafe(query: string, params?: unknown[]) {
        queries.push({ query, params });
        if (query.includes("state = 'queued'") && query.includes("error = $4")) {
          expect(params?.[3]).toBe(encodeInfraMarker(1, 1_500));
          return [{ id: 1 }];
        }
        return [];
      },
      async begin<T>(fn: (tx: FakeSql) => Promise<T>) {
        return fn(sql);
      },
    };
    const store = new PgReviewJobStore(sql);
    expect(await store.requeueInfra(1, "engine-1", 2_000, encodeInfraMarker(1, 1_500), new Date(1_500))).toBe(true);
    const update = queries.find((row) => row.query.includes("error = $4"));
    expect(update?.query).not.toContain("attempt = attempt + 1");
    expect(update?.query).toContain("state = 'queued'");
    expect(update?.params?.[2]).toBe(new Date(3_500).toISOString());
  });

  test("quota-wait marker reuses the same not-before requeue", async () => {
    const queries: { query: string; params?: unknown[] }[] = [];
    const sql: FakeSql = {
      async unsafe(query: string, params?: unknown[]) {
        queries.push({ query, params });
        if (query.includes("state = 'queued'") && query.includes("error = $4")) {
          expect(params?.[3]).toBe(encodeQuotaWaitMarker(1, 1_500));
          return [{ id: 1 }];
        }
        return [];
      },
      async begin<T>(fn: (tx: FakeSql) => Promise<T>) {
        return fn(sql);
      },
    };
    const store = new PgReviewJobStore(sql);
    expect(await store.requeueInfra(1, "worker-1", 3_600_000, encodeQuotaWaitMarker(1, 1_500), new Date(1_500))).toBe(
      true
    );
    const update = queries.find((row) => row.query.includes("error = $4"));
    expect(update?.query).toContain("quota-wait:%");
    expect(update?.query).not.toContain("attempt = attempt + 1");
  });

  test("ci-lookup marker reuses the same not-before requeue", async () => {
    const queries: { query: string; params?: unknown[] }[] = [];
    const sql: FakeSql = {
      async unsafe(query: string, params?: unknown[]) {
        queries.push({ query, params });
        if (query.includes("state = 'queued'") && query.includes("error = $4")) {
          expect(params?.[3]).toBe(encodeCiLookupMarker(1, 1_500));
          return [{ id: 1 }];
        }
        return [];
      },
      async begin<T>(fn: (tx: FakeSql) => Promise<T>) {
        return fn(sql);
      },
    };
    const store = new PgReviewJobStore(sql);
    expect(await store.requeueInfra(1, "engine-1", 15_000, encodeCiLookupMarker(1, 1_500), new Date(1_500))).toBe(true);
    const update = queries.find((row) => row.query.includes("error = $4"));
    expect(update?.query).toContain("ci-lookup-retry:%");
    expect(update?.query).not.toContain("attempt = attempt + 1");
  });

  test("lease skips cooling jobs until leased_until", async () => {
    let leasedUntil = new Date(3_500).toISOString();
    const row = {
      id: 1,
      job_key: "kirmanak/demo#7:headsha",
      kind: "review",
      owner: "kirmanak",
      repo: "demo",
      pr_number: 7,
      head_sha: "headsha",
      issue_number: null,
      payload: null,
      delivery: "d1",
      state: "queued",
      attempt: 0,
      leased_by: null,
      leased_until: leasedUntil,
      result_markdown: null,
      result_reason: null,
      error: encodeInfraMarker(1, 1_000),
      pending_status_at: null,
      published_at: null,
      pr_updated_at: null,
      created_at: new Date(0).toISOString(),
      updated_at: new Date(1_000).toISOString(),
    };
    const sql: FakeSql = {
      async unsafe(query: string, params?: unknown[]) {
        if (query.includes("state = 'queued'") && query.includes("RETURNING *")) {
          const now = Date.parse(String(params?.[2]));
          if (Date.parse(leasedUntil) > now) return [];
          leasedUntil = String(params?.[1]);
          return [{ ...row, state: "leased", leased_by: params?.[0], leased_until: leasedUntil }];
        }
        return [];
      },
      async begin<T>(fn: (tx: FakeSql) => Promise<T>) {
        return fn(sql);
      },
    };
    const store = new PgReviewJobStore(sql);
    expect(await store.lease("engine-1", 60_000, new Date(3_000))).toBeUndefined();
    const leased = await store.lease("engine-1", 60_000, new Date(3_500));
    expect(leased?.attempt).toBe(0);
    expect(leased?.id).toBe(1);
  });
});

describe("PgReviewJobStore kind ANY() bind", () => {
  test("lease/reclaim/cancel bind text[] literals instead of JS arrays", async () => {
    const captured: { query: string; params?: unknown[] }[] = [];
    const sql: FakeSql = {
      async unsafe(query: string, params?: unknown[]) {
        captured.push({ query, params });
        return [];
      },
      async begin<T>(fn: (tx: FakeSql) => Promise<T>) {
        return fn(sql);
      },
    };
    const store = new PgReviewJobStore(sql);

    await store.lease("engine-1", 60_000, new Date(0));
    const leaseReview = captured.find((row) => row.query.includes("state = 'queued' AND kind = ANY($4::text[])"));
    expect(leaseReview?.params?.[3]).toBe("{review}");
    expect(Array.isArray(leaseReview?.params?.[3])).toBe(false);
    expect(leaseReview?.query).toContain("leased_until IS NULL OR leased_until <= $3::timestamptz");

    captured.length = 0;
    await store.lease("worker-1", 60_000, new Date(0), WORKER_JOB_KINDS);
    const leaseWorker = captured.find((row) => row.query.includes("kind = ANY($4::text[])"));
    expect(leaseWorker?.params?.[3]).toBe("{implement,follow-up,conflict}");
    expect(leaseWorker?.params?.[4]).toBe("{implement,follow-up,conflict}");
    expect(leaseWorker?.query).toContain("held.issue_number IS NOT DISTINCT FROM review_jobs.issue_number");

    captured.length = 0;
    await store.reclaimExpired(2, new Date(5_000), 30_000, WORKER_JOB_KINDS);
    const reclaim = captured.find((row) => row.query.includes("kind = ANY($2::text[])"));
    expect(reclaim?.params?.[1]).toBe("{implement,follow-up,conflict}");

    captured.length = 0;
    await store.cancelQueuedForIssue("personal", "jumi", 149);
    const cancel = captured.find((row) => row.query.includes("kind = ANY($4::text[])"));
    expect(cancel?.params?.[3]).toBe("{implement,follow-up,conflict}");

    captured.length = 0;
    await store.clearIssueSkipLatch("kirmanak", "demo", 12);
    const clearLatch = captured.find((row) => row.query.includes("issue_skip_latches") && row.query.includes("INSERT"));
    expect(clearLatch?.query).toContain("generation = issue_skip_latches.generation + 1");
    expect(clearLatch?.query).toContain("skip_reason = NULL");
    expect(clearLatch?.query).toContain("followup = '{}'::jsonb");
    expect(clearLatch?.query).toContain("conflict = '{}'::jsonb");
    expect(clearLatch?.query).toContain("ci = '{}'::jsonb");
    expect(clearLatch?.query).toContain("stuck = '{}'::jsonb");
    expect(clearLatch?.params).toEqual(["kirmanak", "demo", 12]);
    expect(captured.some((row) => row.query.includes("DELETE FROM issue_skip_latches"))).toBe(false);

    captured.length = 0;
    await store.countSucceeded("follow-up", "kirmanak", "demo", 12);
    const count = captured.find((row) => row.query.includes("COUNT(*)"));
    expect(count?.query).toContain("payload->>'generation'");
    expect(count?.query).toContain("issue_skip_latches");
    expect(count?.params).toEqual(["follow-up", "kirmanak", "demo", 12]);
  });
});

describe("PgReviewJobStore.cancelQueuedForIssue", () => {
  test("cancels queued rows and flags leased rows in one state-aware statement", async () => {
    const captured: { query: string; params?: unknown[] }[] = [];
    const sql: FakeSql = {
      async unsafe(query: string, params?: unknown[]) {
        captured.push({ query, params });
        return [];
      },
      async begin<T>(fn: (tx: FakeSql) => Promise<T>) {
        return fn(sql);
      },
    };
    const store = new PgReviewJobStore(sql);
    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12)).toBe(0);
    // One ledger statement: a concurrent reclaim (leased -> queued) or lease
    // (queued -> leased) cannot slip a row between two writes into a
    // runnable state without the flag.
    const ledger = captured.filter((row) => row.query.includes("UPDATE review_jobs"));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.query).toContain("CASE WHEN state = 'queued' THEN 'cancelled'");
    expect(ledger[0]?.query).toContain("cancel_requested = CASE WHEN state = 'leased' THEN TRUE");
    expect(ledger[0]?.query).toContain("state IN ('queued', 'leased')");
    expect(ledger[0]?.query).toContain("kind = ANY($4::text[])");
    expect(ledger[0]?.params).toEqual(["kirmanak", "demo", 12, "{implement,follow-up,conflict}"]);
  });

  test("scopes the cancel to the requested worker kinds", async () => {
    const captured: { query: string; params?: unknown[] }[] = [];
    const sql: FakeSql = {
      async unsafe(query: string, params?: unknown[]) {
        captured.push({ query, params });
        return [];
      },
      async begin<T>(fn: (tx: FakeSql) => Promise<T>) {
        return fn(sql);
      },
    };
    const store = new PgReviewJobStore(sql);
    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12, ["implement"])).toBe(0);
    const ledger = captured.filter((row) => row.query.includes("UPDATE review_jobs"));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.params).toEqual(["kirmanak", "demo", 12, "{implement}"]);
  });

  test("counts only rows that settled to cancelled", async () => {
    const sql: FakeSql = {
      async unsafe(query: string) {
        if (query.includes("UPDATE review_jobs")) {
          return [
            { id: 1, state: "cancelled" },
            { id: 2, state: "leased" },
          ];
        }
        return [];
      },
      async begin<T>(fn: (tx: FakeSql) => Promise<T>) {
        return fn(sql);
      },
    };
    const store = new PgReviewJobStore(sql);
    expect(await store.cancelQueuedForIssue("kirmanak", "demo", 12)).toBe(1);
  });
});

describe("PgReviewJobStore.enqueueIssue generation", () => {
  test("stamps the current skip-latch generation on the payload", async () => {
    const captured: { query: string; params?: unknown[] }[] = [];
    const sql: FakeSql = {
      async unsafe(query: string, params?: unknown[]) {
        captured.push({ query, params });
        if (query.includes("SELECT generation FROM issue_skip_latches")) return [{ generation: 2 }];
        if (query.includes("SELECT 1 AS one FROM follow_up_wake_causes")) return [];
        if (query.includes("SELECT job_key, delivery FROM review_jobs")) return [];
        if (query.includes("SELECT 1 AS one FROM review_jobs WHERE delivery")) return [];
        if (query.includes("INSERT INTO review_jobs")) return [{ id: 1 }];
        if (query.includes("INSERT INTO follow_up_wake_causes")) return [{ id: 10 }];
        if (query.includes("SELECT id FROM follow_up_wake_causes")) return [{ id: 10 }];
        if (query.includes("UPDATE follow_up_wake_causes")) return [{ id: 10 }];
        if (query.includes("INSERT")) return [{ id: 1 }];
        return [];
      },
      async begin<T>(fn: (tx: FakeSql) => Promise<T>) {
        return fn(sql);
      },
    };
    const store = new PgReviewJobStore(sql);
    expect(await store.enqueueIssue(makeIssueJob({ mode: "follow-up", prNumber: 7, headSha: "headsha" }))).toEqual({
      key: "follow-up:kirmanak/demo#7:headsha",
      queued: true,
    });
    const insert = captured.find((row) => row.query.includes("INSERT INTO review_jobs"));
    // Bound as an object for `::jsonb`: Bun JSON-encodes the value itself, so a
    // pre-stringified string would land as a jsonb string scalar.
    expect(insert?.params?.[7]).toMatchObject({ generation: 2, issueNumber: 12 });
  });
});
