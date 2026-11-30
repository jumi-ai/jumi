import { describe, expect, test } from "bun:test";
import { makeForgeApi } from "../src/forge_fake.ts";
import { MemoryReviewJobStore, QueueUnavailableError } from "../src/review_jobs.ts";
import { reclaimExpiredJobs } from "../src/server.ts";
import { MemoryStrictRefreshSlotStore } from "../src/strict_refresh_queue.ts";
import { releaseStrictSlotForTerminalJob } from "../src/strict_refresh_terminal.ts";
import { PR_CLOSED_OBSOLETE_REASON, PR_MERGED_OBSOLETE_REASON } from "../src/worker_pr_close.ts";
import { handleWorkerWebhookEvent, settleReviewsForClosedPull } from "../src/worker_webhook.ts";
import { makeConfig, makeIssue, makeIssueJob, makeLinkedIssue, makePayload, makePR } from "./fixtures.ts";

const POLICY = {
  giteaUrl: "https://gitea.kirmanak.stream",
  allowedOrgs: ["kirmanak"],
  allowedRepos: [] as string[],
  botUsername: "jumi",
};

function closedPayload(action: "closed" | "merged", prNumber = 7) {
  return new TextEncoder().encode(
    JSON.stringify(
      makePayload({
        action,
        pull_request: makePR({ number: prNumber, state: "closed", merged: action === "merged" }),
      })
    )
  );
}

function followUpJob(delivery: string, overrides: Record<string, unknown> = {}) {
  return makeIssueJob({
    delivery,
    owner: "kirmanak",
    repo: "demo",
    issueNumber: 12,
    action: "opened",
    title: "t",
    body: "",
    htmlUrl: "https://example/issues/12",
    issueUpdatedAt: new Date().toISOString(),
    defaultBranch: "main",
    cloneUrl: "https://example.git",
    receivedAt: new Date().toISOString(),
    mode: "follow-up",
    prNumber: 7,
    headSha: "headsha",
    ...overrides,
  });
}

async function leaseOne(store: MemoryReviewJobStore, by: string, expired = false) {
  const at = expired ? new Date(Date.now() - 120_000) : new Date();
  const row = await store.lease(by, expired ? 1_000 : 60_000, at, ["follow-up", "conflict", "implement"]);
  expect(row).not.toBeNull();
  return row!;
}

describe("close stops queued and leased conflict/follow-up work by exact PR number", () => {
  test("queued cancel, leased flag; implement and other PRs untouched", async () => {
    const store = new MemoryReviewJobStore();
    // Leased conflict for PR 7.
    await store.enqueueIssue(followUpJob("d-conflict", { mode: "conflict" }));
    await leaseOne(store, "worker-1");
    // Queued follow-up for PR 7.
    await store.enqueueIssue(followUpJob("d-fu7"));
    // Implement for the same issue and a follow-up for another PR stay live.
    await store.enqueueIssue(followUpJob("d-impl", { mode: "implement", prNumber: 0, headSha: "" }));
    await store.enqueueIssue(followUpJob("d-fu8", { prNumber: 8, headSha: "other" }));
    const cancelled = await store.cancelWorkerJobsForPull("kirmanak", "demo", 7);
    expect(cancelled).toBe(1);
    const rows = store.rows;
    expect(rows.find((r) => r.delivery === "d-fu7")?.state).toBe("cancelled");
    const leased = rows.find((r) => r.delivery === "d-conflict");
    expect(leased?.state).toBe("leased");
    expect(await store.isCancelRequested(leased!.id)).toBe(true);
    expect(rows.find((r) => r.delivery === "d-impl")?.state).toBe("queued");
    const otherPR = rows.find((r) => r.delivery === "d-fu8");
    expect(otherPR?.state).toBe("queued");
    expect(await store.isCancelRequested(otherPR!.id)).toBe(false);
  });

  test("no stale wake promotion on close", async () => {
    const store = new MemoryReviewJobStore();
    const first = await store.enqueueIssue(followUpJob("d-a"));
    expect(first.queued).toBe(true);
    // Distinct cause behind the same key parks as pending.
    const deferred = await store.enqueueIssue(followUpJob("d-b"));
    expect(deferred.queued).toBe(false);
    const key = first.key;
    expect(await store.wakeCauses.peekOldestPending(key)).not.toBeUndefined();
    await store.cancelWorkerJobsForPull("kirmanak", "demo", 7);
    // Stale pending parks; nothing promotes a successor row.
    expect(await store.wakeCauses.peekOldestPending(key)).toBeUndefined();
    expect(store.rows.filter((r) => r.jobKey === key)).toHaveLength(1);
    expect(store.rows.find((r) => r.jobKey === key)?.state).toBe("cancelled");
  });

  test("webhook close cancels worker rows; duplicate close after reopen does not", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(followUpJob("d-fu"));
    await store.enqueueIssue(followUpJob("d-conflict", { mode: "conflict" }));
    const mergedApi = makeForgeApi({
      getPR: (async () => ({ ...makePR({ number: 7 }), state: "closed", merged: true })) as never,
    });
    const res = await handleWorkerWebhookEvent(
      new Uint8Array(closedPayload("merged")),
      "pull_request",
      "pull_request",
      "d-close-1",
      POLICY,
      {
        queue: { enqueue: () => ({ key: "k", queued: false }) },
        review: store,
        sits: store.sits,
        api: mergedApi,
      } as never
    );
    expect(res.status).toBe(202);
    expect(store.rows.find((r) => r.delivery === "d-fu")?.state).toBe("cancelled");
    // Eligible reopen at the same SHA runs through normal admission.
    await store.sits.clearPullClosed?.("kirmanak", "demo", 7);
    const reopened = await store.enqueueIssue(followUpJob("d-reopen"));
    expect(reopened.queued).toBe(true);
    // A late duplicate close that sees an open pull cancels nothing.
    const openApi = makeForgeApi({
      getPR: (async () => ({ ...makePR({ number: 7 }), state: "open", merged: false })) as never,
    });
    await handleWorkerWebhookEvent(
      new Uint8Array(closedPayload("closed")),
      "pull_request",
      "pull_request",
      "d-close-dup",
      POLICY,
      {
        queue: { enqueue: () => ({ key: "k", queued: false }) },
        review: store,
        sits: store.sits,
        api: openApi,
      } as never
    );
    expect(store.rows.find((r) => r.delivery === "d-reopen")?.state).toBe("queued");
    expect(await store.sits.isPullClosed?.("kirmanak", "demo", 7)).toBe(false);
    // A genuine re-close still stops the reopened work.
    const res2 = await handleWorkerWebhookEvent(
      new Uint8Array(closedPayload("closed")),
      "pull_request",
      "pull_request",
      "d-close-2",
      POLICY,
      {
        queue: { enqueue: () => ({ key: "k", queued: false }) },
        review: store,
        sits: store.sits,
        api: mergedApi,
      } as never
    );
    expect(res2.status).toBe(202);
    expect(store.rows.find((r) => r.delivery === "d-reopen")?.state).toBe("cancelled");
  });

  test("close settle stays independent when the review cancel throws", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(followUpJob("d-fu"));
    const throwingReview = {
      cancelQueuedForPull: async () => {
        throw new Error("review ledger down");
      },
      cancelWorkerJobsForPull: store.cancelWorkerJobsForPull.bind(store),
    };
    const logs: string[] = [];
    await settleReviewsForClosedPull(store.sits, throwingReview, "kirmanak", "demo", 7, (m) => logs.push(m));
    expect(store.rows.find((r) => r.delivery === "d-fu")?.state).toBe("cancelled");
    expect(logs.some((l) => l.includes("review cancel for closed pull failed"))).toBe(true);
  });

  test("queue-unavailable ledger writes fail closed instead of acking 202", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(followUpJob("d-fu"));
    const logs: string[] = [];
    const failingSits = {
      ...store.sits,
      markPullClosed: async () => {
        throw new QueueUnavailableError("ledger down");
      },
    };
    await expect(
      settleReviewsForClosedPull(failingSits as never, store, "kirmanak", "demo", 7, (m) => logs.push(m))
    ).rejects.toBeInstanceOf(QueueUnavailableError);
    const failingReview = {
      cancelQueuedForPull: async () => {
        throw new QueueUnavailableError("ledger down");
      },
      cancelWorkerJobsForPull: store.cancelWorkerJobsForPull.bind(store),
    };
    await expect(
      settleReviewsForClosedPull(store.sits, failingReview, "kirmanak", "demo", 7, (m) => logs.push(m))
    ).rejects.toBeInstanceOf(QueueUnavailableError);
    const failingWorkerReview = {
      cancelQueuedForPull: store.cancelQueuedForPull.bind(store),
      cancelWorkerJobsForPull: async () => {
        throw new QueueUnavailableError("ledger down");
      },
    };
    await expect(
      settleReviewsForClosedPull(store.sits, failingWorkerReview, "kirmanak", "demo", 7, (m) => logs.push(m))
    ).rejects.toBeInstanceOf(QueueUnavailableError);
  });

  test("queue-unavailable close webhook returns 503 so the forge retries", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(followUpJob("d-fu"));
    const closedApi = makeForgeApi({
      getPR: (async () => ({ ...makePR({ number: 7 }), state: "closed", merged: false })) as never,
    });
    const failingReview = {
      cancelQueuedForPull: async () => {
        throw new QueueUnavailableError("ledger down");
      },
      cancelWorkerJobsForPull: store.cancelWorkerJobsForPull.bind(store),
    };
    const res = await handleWorkerWebhookEvent(
      new Uint8Array(closedPayload("closed")),
      "pull_request",
      "pull_request",
      "d-close-queue-down",
      POLICY,
      {
        queue: { enqueue: () => ({ key: "k", queued: false }) },
        review: failingReview,
        sits: store.sits,
        api: closedApi,
      } as never
    );
    expect(res.status).toBe(503);
    expect(store.rows.find((r) => r.delivery === "d-fu")?.state).toBe("queued");
  });

  test("unreadable PR defers close (fail-open; no cancel, no marker)", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(followUpJob("d-fu"));
    const blindApi = {
      getPR: async () => {
        throw new Error("forge 500");
      },
    };
    const logs: string[] = [];
    const settled = await settleReviewsForClosedPull(store.sits, store, "kirmanak", "demo", 7, (m) => logs.push(m), {
      api: blindApi,
    });
    expect(settled.deferred).toBe(true);
    expect(store.rows.find((r) => r.delivery === "d-fu")?.state).toBe("queued");
    expect(await store.sits.isPullClosed?.("kirmanak", "demo", 7)).toBe(false);
    expect(logs.some((l) => l.includes("close deferred"))).toBe(true);
  });

  test("deferred close returns 503 so the forge retries; retry settles durably", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(followUpJob("d-fu"));
    const blindApi = makeForgeApi({
      getPR: (async () => {
        throw new Error("forge 500");
      }) as never,
    });
    const deferred = await handleWorkerWebhookEvent(
      new Uint8Array(closedPayload("closed")),
      "pull_request",
      "pull_request",
      "d-close-blind",
      POLICY,
      {
        queue: { enqueue: () => ({ key: "k", queued: false }) },
        review: store,
        sits: store.sits,
        api: blindApi,
      } as never
    );
    // Never ack 202 for a non-durable close: the forge must retry.
    expect(deferred.status).toBe(503);
    expect(store.rows.find((r) => r.delivery === "d-fu")?.state).toBe("queued");
    expect(await store.sits.isPullClosed?.("kirmanak", "demo", 7)).toBe(false);
    // The retry with a readable forge settles durably.
    const closedApi = makeForgeApi({
      getPR: (async () => ({ ...makePR({ number: 7 }), state: "closed", merged: false })) as never,
    });
    const retried = await handleWorkerWebhookEvent(
      new Uint8Array(closedPayload("closed")),
      "pull_request",
      "pull_request",
      "d-close-retry",
      POLICY,
      {
        queue: { enqueue: () => ({ key: "k", queued: false }) },
        review: store,
        sits: store.sits,
        api: closedApi,
      } as never
    );
    expect(retried.status).toBe(202);
    expect(store.rows.find((r) => r.delivery === "d-fu")?.state).toBe("cancelled");
    expect(await store.sits.isPullClosed?.("kirmanak", "demo", 7)).toBe(true);
  });

  test("deferred close with woken issues returns 503 without enqueueing", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(followUpJob("d-fu"));
    const blindApi = makeForgeApi({
      getPR: (async () => {
        throw new Error("forge 500");
      }) as never,
    });
    Object.assign(blindApi, {
      listIssueBlocks: async () => [makeLinkedIssue({ number: 206 })],
      getIssue: async (_owner: string, _repo: string, index: number) => makeIssue({ number: index }),
    });
    let enqueued = 0;
    const res = await handleWorkerWebhookEvent(
      new Uint8Array(closedPayload("closed")),
      "pull_request",
      "pull_request",
      "d-close-blind-wake",
      POLICY,
      {
        queue: {
          enqueue: () => {
            enqueued += 1;
            return { key: "k", queued: true };
          },
        },
        review: store,
        sits: store.sits,
        api: blindApi,
      } as never
    );
    // The woken jobs wait for the retry's durable settle; never ack 202.
    expect(res.status).toBe(503);
    expect(enqueued).toBe(0);
    expect(store.rows.find((r) => r.delivery === "d-fu")?.state).toBe("queued");
    expect(await store.sits.isPullClosed?.("kirmanak", "demo", 7)).toBe(false);
  });
});

describe("reclaim settles obsolete closed-PR work without a sticky write", () => {
  test("expired follow-up for a closed pull skips with a clear reason and no comment", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(followUpJob("d-old", { headSha: "head-old" }));
    const leased = await leaseOne(store, "worker-old", true);
    // A healthy sibling for another PR keeps its sticky behavior.
    await store.enqueueIssue(followUpJob("d-healthy", { issueNumber: 13, prNumber: 8, headSha: "head-8" }));
    await leaseOne(store, "worker-healthy", true);
    await store.sits.markPullClosed?.("kirmanak", "demo", 7);
    const api = makeForgeApi();
    const config = makeConfig({ maxJobAttempts: 1 });
    const logs: string[] = [];
    const summary = await reclaimExpiredJobs(store, api as never, config, (m) => logs.push(m));
    expect(summary.published).toBe(2);
    const stale = await store.get(leased.id);
    expect(stale?.state).toBe("skipped");
    expect(stale?.resultReason).toBe(PR_CLOSED_OBSOLETE_REASON);
    // No sticky overwrite: neither the max-attempts comment nor "stopped".
    expect(api.callsTo("createIssueComment")).toHaveLength(1);
    expect(api.callsTo("updateIssueComment")).toHaveLength(0);
    const bodies = api.callsTo("createIssueComment").map((c) => String((c.args as unknown[])[3] ?? ""));
    expect(bodies.some((b) => b.includes("max attempts") || b.includes("stopped"))).toBe(true);
    // The healthy row still fails with its sticky; the obsolete row wrote none.
    const healthy = store.rows.find((r) => r.delivery === "d-healthy");
    expect(healthy?.state).toBe("failed");
  });

  test("merged-obsolete settle parks with no promotion while a healthy sibling promotes", async () => {
    const store = new MemoryReviewJobStore();
    // Suppressed key: merged PR 7 keeps a distinct pending wake behind the leased row.
    const mergedFirst = await store.enqueueIssue(
      followUpJob("d-merged-a", {
        headSha: "merged-sha",
        body: "merged first",
        trigger: { event: "issue_comment", sender: "alice", commentId: 11 },
      })
    );
    const mergedDeferred = await store.enqueueIssue(
      followUpJob("d-merged-b", {
        headSha: "merged-sha",
        body: "merged second",
        trigger: { event: "issue_comment", sender: "bob", commentId: 12 },
      })
    );
    expect(mergedFirst.queued).toBe(true);
    expect(mergedDeferred.queued).toBe(false);
    const mergedKey = mergedFirst.key;
    // Healthy sibling key: another PR with its own distinct pending wake.
    const healthyFirst = await store.enqueueIssue(
      followUpJob("d-healthy-a", {
        issueNumber: 13,
        prNumber: 8,
        headSha: "healthy-sha",
        htmlUrl: "https://example/issues/13",
        body: "healthy first",
        trigger: { event: "issue_comment", sender: "alice", commentId: 21 },
      })
    );
    const healthyDeferred = await store.enqueueIssue(
      followUpJob("d-healthy-b", {
        issueNumber: 13,
        prNumber: 8,
        headSha: "healthy-sha",
        htmlUrl: "https://example/issues/13",
        body: "healthy second",
        trigger: { event: "issue_comment", sender: "carol", commentId: 22 },
      })
    );
    expect(healthyFirst.queued).toBe(true);
    expect(healthyDeferred.queued).toBe(false);
    const healthyKey = healthyFirst.key;
    expect(healthyKey).not.toBe(mergedKey);
    const mergedLeased = await leaseOne(store, "worker-merged");
    expect(mergedLeased.delivery).toBe("d-merged-a");
    const healthyLeased = await leaseOne(store, "worker-healthy");
    expect(healthyLeased.delivery).toBe("d-healthy-a");
    // Suppressed: the merged reason parks the stale wake with no promotion.
    const mergedOutcome = await store.markPublished(mergedLeased.id, mergedLeased.leasedBy!, {
      state: "skipped",
      reason: PR_MERGED_OBSOLETE_REASON,
    });
    expect(mergedOutcome).toMatchObject({ cancelled: false, promoted: 0 });
    expect(mergedOutcome.parked).toBeGreaterThanOrEqual(1);
    expect(await store.wakeCauses.peekOldestPending(mergedKey)).toBeUndefined();
    expect(store.rows.filter((r) => r.jobKey === mergedKey && r.state === "queued")).toHaveLength(0);
    const mergedRow = await store.get(mergedLeased.id);
    expect(mergedRow?.state).toBe("skipped");
    expect(mergedRow?.resultReason).toBe(PR_MERGED_OBSOLETE_REASON);
    // Sibling still goes through: the healthy settle promotes its distinct pending wake.
    const healthyOutcome = await store.markPublished(healthyLeased.id, healthyLeased.leasedBy!, {
      state: "succeeded",
    });
    expect(healthyOutcome).toMatchObject({ cancelled: false, promoted: 1 });
    const successor = store.rows.find((r) => r.jobKey === healthyKey && r.state === "queued");
    expect(successor).not.toBeUndefined();
    expect(successor?.delivery).toBe("d-healthy-b");
    expect(successor?.payload).toMatchObject({
      body: "healthy second",
      trigger: { event: "issue_comment", sender: "carol", commentId: 22 },
    });
  });

  test("strict slot release is fenced: a newer holder is never released", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    const admitted = await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 7,
      headSha: "abc",
      baseSha: "base-1",
      admittedAtMs: Date.now(),
      updatedAtMs: Date.now(),
      generation: 2,
    });
    expect(admitted).toBe(true);
    // Stale result for an older admission must not release the newer holder.
    const kept = await releaseStrictSlotForTerminalJob({
      slots,
      owner: "o",
      repo: "r",
      prNumber: 7,
      headSha: "abc",
      baseSha: "base-1",
      reason: PR_CLOSED_OBSOLETE_REASON,
      expectedGeneration: 1,
    });
    expect(kept).toBe(false);
    expect(await slots.getSlot("o", "r", "main")).not.toBeUndefined();
    // The matching generation releases.
    const released = await releaseStrictSlotForTerminalJob({
      slots,
      owner: "o",
      repo: "r",
      prNumber: 7,
      headSha: "abc",
      baseSha: "base-1",
      reason: PR_CLOSED_OBSOLETE_REASON,
      expectedGeneration: 2,
    });
    expect(released).toBe(true);
    expect(await slots.getSlot("o", "r", "main")).toBeUndefined();
  });
});
