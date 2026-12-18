import { describe, expect, test } from "bun:test";
import { MemoryReviewJobStore, WORKER_JOB_KINDS } from "../src/review_jobs.ts";
import { MemoryStrictRefreshSlotStore } from "../src/strict_refresh_queue.ts";
import { expireStrictRefreshSlotsOnTick } from "../src/strict_refresh_terminal.ts";
import type { IssueJob } from "../src/types.ts";
import { makeIssueJob } from "./fixtures.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const ISSUE = 12;
const PR = 7;
const HEAD = "d21fdcb";
const BASE = "base-tip";

function ordinaryJob(overrides: Partial<IssueJob> = {}): IssueJob {
  return makeIssueJob({
    owner: OWNER,
    repo: REPO,
    issueNumber: ISSUE,
    mode: "follow-up",
    prNumber: PR,
    headSha: HEAD,
    trigger: { event: "issue_comment", sender: "alice", commentId: 1 },
    ...overrides,
  });
}

function strictJob(overrides: Partial<IssueJob> = {}): IssueJob {
  return makeIssueJob({
    owner: OWNER,
    repo: REPO,
    issueNumber: ISSUE,
    mode: "follow-up",
    prNumber: PR,
    headSha: HEAD,
    action: "push",
    mergeOnly: true,
    strictRefresh: true,
    strictBaseSha: BASE,
    trigger: { event: "push", sender: "jumi" },
    delivery: "strict-1",
    ...overrides,
  });
}

function pendingStrictJob(): NonNullable<Awaited<ReturnType<MemoryStrictRefreshSlotStore["getSlot"]>>>["pendingJob"] {
  return {
    owner: OWNER,
    repo: REPO,
    issueNumber: ISSUE,
    prNumber: PR,
    headSha: HEAD,
    baseSha: BASE,
    title: "Fix the thing",
    body: "Please implement this.",
    htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/12",
    issueUpdatedAt: "2026-05-23T00:00:00Z",
    defaultBranch: "main",
    cloneUrl: "https://gitea.kirmanak.stream/kirmanak/demo.git",
  };
}

async function admitPendingStrictSlot(slots: MemoryStrictRefreshSlotStore, nowMs = 1_000): Promise<void> {
  const admitted = await slots.tryAdmit(
    {
      owner: OWNER,
      repo: REPO,
      baseBranch: "main",
      prNumber: PR,
      headSha: HEAD,
      baseSha: BASE,
      admittedAtMs: nowMs,
      updatedAtMs: nowMs,
    },
    pendingStrictJob()
  );
  expect(admitted).toBe(true);
}

describe("strict refresh keeps queued ordinary follow-ups (#1370)", () => {
  test("strict merge-only keeps the queued ordinary row, payload and pending cause", async () => {
    const store = new MemoryReviewJobStore();
    const ordinaryKey = `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}`;
    expect(await store.enqueueIssue(ordinaryJob({ delivery: "ordinary-a" }))).toEqual({
      key: ordinaryKey,
      queued: true,
    });
    const before = store.rows.find((row) => row.jobKey === ordinaryKey);
    expect(before?.state).toBe("queued");
    const payloadBefore = structuredClone(before?.payload);

    // A distinct cause behind the queued ordinary row stays pending.
    expect(
      await store.enqueueIssue(
        ordinaryJob({
          delivery: "ordinary-b",
          body: "later feedback",
          trigger: { event: "issue_comment", sender: "bob", commentId: 2 },
        })
      )
    ).toEqual({ key: ordinaryKey, queued: false, deferred: true });
    expect(await store.wakeCauses.countPending(ordinaryKey)).toBe(1);

    const strict = await store.enqueueIssue(strictJob());
    expect(strict).toEqual({ key: `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}:${BASE}`, queued: true });

    const after = store.rows.find((row) => row.jobKey === ordinaryKey && row.id === before?.id);
    expect(after?.state).toBe("queued");
    expect(after?.delivery).toBe("ordinary-a");
    expect(after?.payload).toEqual(payloadBefore);
    expect(await store.wakeCauses.countPending(ordinaryKey)).toBe(1);
    expect(store.rows.find((row) => row.jobKey === strict.key)?.state).toBe("queued");

    // Both rows are runnable serially under the issue lease. Settling the
    // ordinary row promotes the distinct pending cause normally.
    const leasedOrdinary = await store.lease("worker-1", 60_000, undefined, WORKER_JOB_KINDS);
    expect(leasedOrdinary?.jobKey).toBe(ordinaryKey);
    expect(await store.lease("worker-2", 60_000, undefined, WORKER_JOB_KINDS)).toBeUndefined();
    const settled = await store.markPublished(leasedOrdinary!.id, leasedOrdinary!.leasedBy!, {
      state: "succeeded",
    });
    expect(settled).toMatchObject({ cancelled: false, promoted: 1, parked: 0 });
    const promoted = store.rows.find((row) => row.jobKey === ordinaryKey && row.delivery === "ordinary-b");
    expect(promoted?.state).toBe("queued");
    expect(promoted?.payload).toMatchObject({ body: "later feedback" });

    const leasedStrict = await store.lease("worker-2", 60_000, undefined, WORKER_JOB_KINDS);
    expect(leasedStrict?.jobKey).toBe(strict.key);
  });

  test("ordinary match ignores trigger and Actions job id and compares head SHA case-insensitively", async () => {
    for (const variant of [
      { name: "actions job id", trigger: { event: "workflow_job", sender: "github", workflowJobId: 99 } },
      { name: "bare head", trigger: { event: "issue_comment", sender: "alice", commentId: 5 } },
    ]) {
      const store = new MemoryReviewJobStore();
      const ordinaryKey = `${`follow-up:${OWNER}/${REPO}#${PR}:${HEAD}`}${
        variant.trigger.event === "workflow_job" ? ":99" : ""
      }`;
      expect(
        await store.enqueueIssue(ordinaryJob({ delivery: "ordinary-a", trigger: variant.trigger })),
        variant.name
      ).toEqual({ key: ordinaryKey, queued: true });
      const strict = await store.enqueueIssue(strictJob({ headSha: HEAD.toUpperCase() }));
      expect(strict.queued, variant.name).toBe(true);
      expect(store.rows.find((row) => row.jobKey === ordinaryKey)?.state, variant.name).toBe("queued");
    }
  });

  test("different head still supersedes queued ordinary work and parks its pending cause", async () => {
    const store = new MemoryReviewJobStore();
    const ordinaryKey = `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}`;
    await store.enqueueIssue(ordinaryJob({ delivery: "ordinary-a" }));
    await store.enqueueIssue(ordinaryJob({ delivery: "ordinary-b" }));
    expect(await store.wakeCauses.countPending(ordinaryKey)).toBe(1);

    const strict = await store.enqueueIssue(strictJob({ headSha: "other-head" }));
    expect(strict.queued).toBe(true);
    expect(store.rows.find((row) => row.jobKey === ordinaryKey)?.state).toBe("cancelled");
    expect(await store.wakeCauses.countPending(ordinaryKey)).toBe(0);
    const parked = await store.wakeCauses.list(ordinaryKey, "parked");
    expect(parked).toHaveLength(1);
    expect(parked[0]?.parkReason).toBe("obsolete-head");
  });

  test("different working issue, generation, missing head and non-ordinary rows are still superseded", async () => {
    {
      const store = new MemoryReviewJobStore();
      const ordinaryKey = `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}`;
      await store.enqueueIssue(ordinaryJob({ delivery: "ordinary-a", issueNumber: 13 }));
      await store.enqueueIssue(strictJob());
      expect(store.rows.find((row) => row.jobKey === ordinaryKey)?.state).toBe("cancelled");
    }
    {
      const store = new MemoryReviewJobStore();
      const ordinaryKey = `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}`;
      await store.enqueueIssue(ordinaryJob({ delivery: "ordinary-a" }));
      await store.clearIssueSkipLatch(OWNER, REPO, ISSUE);
      await store.enqueueIssue(strictJob());
      expect(store.rows.find((row) => row.jobKey === ordinaryKey)?.state).toBe("cancelled");
    }
    {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(ordinaryJob({ delivery: "ordinary-a", headSha: "" }));
      await store.enqueueIssue(strictJob());
      expect(store.rows.find((row) => row.delivery === "ordinary-a")?.state).toBe("cancelled");
    }
    {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(ordinaryJob({ delivery: "ordinary-a", headSha: "" }));
      await store.enqueueIssue(strictJob({ headSha: "" }));
      expect(store.rows.find((row) => row.delivery === "ordinary-a")?.state).toBe("cancelled");
    }
    {
      const store = new MemoryReviewJobStore();
      const mergeOnlyKey = `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}`;
      await store.enqueueIssue(ordinaryJob({ delivery: "merge-only-a", mergeOnly: true }));
      await store.enqueueIssue(strictJob());
      expect(store.rows.find((row) => row.jobKey === mergeOnlyKey)?.state).toBe("cancelled");
    }
  });

  test("newer strict base still replaces an older strict row, and ordinary arrivals still supersede", async () => {
    const store = new MemoryReviewJobStore();
    const strictKey1 = `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}:base-1`;
    const strictKey2 = `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}:${BASE}`;
    await store.enqueueIssue(strictJob({ strictBaseSha: "base-1", delivery: "strict-old" }));
    await store.enqueueIssue(strictJob({ delivery: "strict-new" }));
    expect(store.rows.find((row) => row.jobKey === strictKey1)?.state).toBe("cancelled");
    expect(store.rows.find((row) => row.jobKey === strictKey2)?.state).toBe("queued");

    const ordinaryArrival = new MemoryReviewJobStore();
    const firstKey = `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}:1`;
    const secondKey = `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}:2`;
    await ordinaryArrival.enqueueIssue(
      ordinaryJob({ delivery: "actions-1", trigger: { event: "workflow_job", sender: "github", workflowJobId: 1 } })
    );
    await ordinaryArrival.enqueueIssue(
      ordinaryJob({ delivery: "actions-2", trigger: { event: "workflow_job", sender: "github", workflowJobId: 2 } })
    );
    expect(ordinaryArrival.rows.find((row) => row.jobKey === firstKey)?.state).toBe("cancelled");
    expect(ordinaryArrival.rows.find((row) => row.jobKey === secondKey)?.state).toBe("queued");
  });

  test("preserved ordinary rows do not count as superseded for strict slot transfer", async () => {
    const store = new MemoryReviewJobStore();
    await store.strictSlots.tryAdmit({
      owner: OWNER,
      repo: REPO,
      baseBranch: "main",
      prNumber: PR,
      headSha: "slot-head",
      baseSha: "slot-base",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    await store.enqueueIssue(ordinaryJob({ delivery: "ordinary-a" }));
    await store.enqueueIssue(strictJob());
    const held = await store.strictSlots.getSlot(OWNER, REPO, "main");
    expect(held?.headSha).toBe("slot-head");
    expect(held?.baseSha).toBe("slot-base");

    // A non-preserved superseded row still transfers the obligation.
    const withOldStrict = new MemoryReviewJobStore();
    await withOldStrict.strictSlots.tryAdmit({
      owner: OWNER,
      repo: REPO,
      baseBranch: "main",
      prNumber: PR,
      headSha: "slot-head",
      baseSha: "slot-base",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    await withOldStrict.enqueueIssue(ordinaryJob({ delivery: "ordinary-a" }));
    await withOldStrict.enqueueIssue(strictJob({ strictBaseSha: "base-old", delivery: "strict-old" }));
    await withOldStrict.enqueueIssue(strictJob());
    const transferred = await withOldStrict.strictSlots.getSlot(OWNER, REPO, "main");
    expect(transferred?.headSha).toBe(HEAD);
    expect(transferred?.baseSha).toBe(BASE);
  });

  test("replay #1348: first four ordinary rows cancel, last ordinary and drained strict are both runnable", async () => {
    const store = new MemoryReviewJobStore();
    const slots = new MemoryStrictRefreshSlotStore();
    const bareKey = `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}`;
    const actionKeys = [1, 2, 3].map((id) => `${bareKey}:${id}`);

    // Hold release, three distinct Actions job keys, then the bare-head completion.
    expect(await store.enqueueIssue(ordinaryJob({ delivery: "hold-release" }))).toEqual({
      key: bareKey,
      queued: true,
    });
    for (const id of [1, 2, 3]) {
      expect(
        await store.enqueueIssue(
          ordinaryJob({
            delivery: `actions-${id}`,
            trigger: { event: "workflow_job", sender: "github", workflowJobId: id },
          })
        )
      ).toEqual({ key: actionKeys[id - 1], queued: true });
    }
    expect(
      await store.enqueueIssue(
        ordinaryJob({
          delivery: "bare-completion",
          trigger: { event: "issue_comment", sender: "bob", commentId: 9 },
        })
      )
    ).toEqual({ key: bareKey, queued: true });

    expect(store.rows.filter((row) => row.state === "cancelled").map((row) => row.delivery)).toEqual([
      "hold-release",
      "actions-1",
      "actions-2",
      "actions-3",
    ]);
    expect(store.rows.find((row) => row.delivery === "bare-completion")?.state).toBe("queued");

    await admitPendingStrictSlot(slots, 1_000);
    const logs: string[] = [];
    const summary = await expireStrictRefreshSlotsOnTick({
      slots,
      api: {} as never,
      policy: { botUsername: "jumi" } as never,
      enqueueIssue: (job) => store.enqueueIssue(job),
      log: (message) => logs.push(message),
      nowMs: 2_000,
    });
    expect(summary).toEqual({ expired: 0, enqueued: 1 });
    expect(logs.some((message) => message.includes(`queued ${OWNER}/${REPO}#${PR}`))).toBe(true);

    expect(store.rows.find((row) => row.delivery === "bare-completion")?.state).toBe("queued");
    const strictRow = store.rows.find((row) => row.jobKey === `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}:${BASE}`);
    expect(strictRow?.state).toBe("queued");
    expect(strictRow?.payload).toMatchObject({ strictRefresh: true, mergeOnly: true, strictBaseSha: BASE });

    // Run the workers serially with no further delivery.
    const leasedOrdinary = await store.lease("worker-1", 60_000, undefined, WORKER_JOB_KINDS);
    expect(leasedOrdinary?.jobKey).toBe(bareKey);
    expect(await store.lease("worker-2", 60_000, undefined, WORKER_JOB_KINDS)).toBeUndefined();
    await store.markPublished(leasedOrdinary!.id, leasedOrdinary!.leasedBy!, { state: "succeeded" });
    const leasedStrict = await store.lease("worker-2", 60_000, undefined, WORKER_JOB_KINDS);
    expect(leasedStrict?.jobKey).toBe(strictRow?.jobKey);
  });

  test("drain failure leaves the pending intent, ordinary row and causes intact for the next tick", async () => {
    const store = new MemoryReviewJobStore();
    const slots = new MemoryStrictRefreshSlotStore();
    const ordinaryKey = `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}`;
    await store.enqueueIssue(ordinaryJob({ delivery: "bare-completion" }));
    await store.enqueueIssue(ordinaryJob({ delivery: "queued-later", body: "later" }));
    expect(await store.wakeCauses.countPending(ordinaryKey)).toBe(1);
    await admitPendingStrictSlot(slots, 1_000);

    const logs: string[] = [];
    const failed = await expireStrictRefreshSlotsOnTick({
      slots,
      api: {} as never,
      policy: { botUsername: "jumi" } as never,
      enqueueIssue: async () => {
        throw new Error("boom before commit");
      },
      log: (message) => logs.push(message),
      nowMs: 2_000,
    });
    expect(failed).toEqual({ expired: 0, enqueued: 0 });
    expect(logs.some((message) => message.includes("strict refresh pending drain failed: boom before commit"))).toBe(
      true
    );
    expect((await slots.getSlot(OWNER, REPO, "main"))?.pendingJob).toBeDefined();
    expect(store.rows.some((row) => row.payload?.strictRefresh === true)).toBe(false);
    expect(store.rows.find((row) => row.delivery === "bare-completion")?.state).toBe("queued");
    expect(await store.wakeCauses.countPending(ordinaryKey)).toBe(1);

    const recovered = await expireStrictRefreshSlotsOnTick({
      slots,
      api: {} as never,
      policy: { botUsername: "jumi" } as never,
      enqueueIssue: (job) => store.enqueueIssue(job),
      log: (message) => logs.push(message),
      nowMs: 3_000,
    });
    expect(recovered).toEqual({ expired: 0, enqueued: 1 });
    expect((await slots.getSlot(OWNER, REPO, "main"))?.pendingJob).toBeUndefined();
    expect(store.rows.find((row) => row.delivery === "bare-completion")?.state).toBe("queued");
    expect(await store.wakeCauses.countPending(ordinaryKey)).toBe(1);
    expect(store.rows.find((row) => row.jobKey === `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}:${BASE}`)?.state).toBe(
      "queued"
    );
  });
});
