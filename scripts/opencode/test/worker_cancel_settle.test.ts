import { describe, expect, test } from "bun:test";
import { JUMI_REVIEW_CONTEXT } from "../src/ci.ts";
import type { IssueApi } from "../src/ports.ts";
import { MarkPublishedRefusedError, MemoryReviewJobStore } from "../src/review_jobs.ts";
import { processWorkerTick } from "../src/worker.ts";
import { createOwnedWorkerCancelSettler } from "../src/worker_cancel_settle.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeIssueJob, makeWorkerConfig } from "./fixtures.ts";
import { withTempDirs } from "./harness/temp.ts";

function cancelledWorkerApi() {
  return makeIssueApi({
    listCommitStatuses: async () => [
      {
        id: 1,
        context: JUMI_REVIEW_CONTEXT,
        state: "pending" as const,
        description: "2 suggestions waiting for follow-up",
      },
    ],
    createCommitStatus: async () => ({}) as never,
  } as never);
}

async function leasedFollowUp(store: MemoryReviewJobStore) {
  await store.enqueueIssue(
    makeIssueJob({
      mode: "follow-up",
      prNumber: 19,
      headSha: "abc123",
      issueNumber: 12,
      trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix" },
    })
  );
  const leased = await store.leaseJobById(1, "worker-1", 60_000, new Date());
  if (!leased.leased) throw new Error("follow-up seed did not lease");
  const row = leased.row;
  await store.provenance.ensureIntent({
    forge: "gitea",
    owner: "kirmanak",
    repo: "demo",
    issueNumber: 12,
    prNumber: 19,
    branch: "jumi/issue-12-fix-the-thing",
    jobId: row.id,
    jobKey: row.jobKey,
    jobKind: "follow-up",
    delivery: row.delivery,
  });
  return row;
}

function stoppedComments(api: ReturnType<typeof cancelledWorkerApi>): number {
  return api.callsTo("createIssueComment").filter((call) => String(call.args[3] ?? "").includes("stopped")).length;
}

function makeSettler(
  store: MemoryReviewJobStore,
  api: ReturnType<typeof cancelledWorkerApi>,
  home: string,
  row: Awaited<ReturnType<typeof leasedFollowUp>>
) {
  return createOwnedWorkerCancelSettler({
    store,
    api: api as unknown as IssueApi,
    config: { botUsername: "jumi", home },
    row,
    leasedBy: "worker-1",
    logger: () => undefined,
  });
}

/** Another actor (reclaim of the expired lease) settles the cancellation. */
async function cancelViaReclaim(store: MemoryReviewJobStore, row: Awaited<ReturnType<typeof leasedFollowUp>>) {
  await store.expireLease(row.id, "worker-1", new Date());
  await store.reclaimExpired(10, new Date(Date.now() + 1_000), 1_000, ["follow-up"] as never);
}

describe("owned worker cancel settler proof", () => {
  test("unknown cancel write reread as still leased clears the attempt; a later other-actor cancellation gets no cleanup", async () => {
    await withTempDirs(["jumi-cancel-settle-"], async (home) => {
      const store = new MemoryReviewJobStore();
      const row = await leasedFollowUp(store);
      await store.cancelQueuedForIssue("kirmanak", "demo", 12);
      expect(await store.isCancelRequested(row.id)).toBe(true);

      const realMarkCancelled = store.markCancelled.bind(store);
      let markCalls = 0;
      store.markCancelled = async () => {
        markCalls++;
        throw new Error("cancel acknowledgement lost");
      };
      const api = cancelledWorkerApi();
      const logs: string[] = [];
      const settler = createOwnedWorkerCancelSettler({
        store,
        api: api as unknown as IssueApi,
        config: { botUsername: "jumi", home: home! },
        row,
        leasedBy: "worker-1",
        logger: (line) => logs.push(line),
      });

      // The write throws without committing; the definite reread sees the
      // row still leased to this worker, proving the attempt landed nothing.
      expect(await settler.settle()).toBe(false);
      expect(markCalls).toBe(1);
      expect((await store.get(row.id))?.state).toBe("leased");

      // Another actor (reclaim of the expired lease) settles the
      // cancellation afterwards; the tick-retry settler call must not
      // attribute that settlement to this worker.
      store.markCancelled = realMarkCancelled;
      await store.expireLease(row.id, "worker-1", new Date());
      await store.reclaimExpired(10, new Date(Date.now() + 1_000), 1_000, ["follow-up"] as never);
      expect((await store.get(row.id))?.state).toBe("cancelled");

      expect(await settler.settle()).toBe(false);
      expect(stoppedComments(api)).toBe(0);
      expect((await store.provenance.getIntent(row.id))?.status).toBe("pending");
      expect(logs.some((line) => line === `${row.jobKey} cancelled`)).toBe(false);
    });
  });

  test("lost-ack cancel write reread as cancelled runs cleanup once and abandons the intent", async () => {
    await withTempDirs(["jumi-cancel-settle-"], async (home) => {
      const store = new MemoryReviewJobStore();
      const row = await leasedFollowUp(store);
      await store.cancelQueuedForIssue("kirmanak", "demo", 12);

      const realMarkCancelled = store.markCancelled.bind(store);
      store.markCancelled = async (id, leasedBy) => {
        await realMarkCancelled(id, leasedBy);
        throw new Error("cancel acknowledgement lost");
      };
      const api = cancelledWorkerApi();
      const settler = createOwnedWorkerCancelSettler({
        store,
        api: api as unknown as IssueApi,
        config: { botUsername: "jumi", home: home! },
        row,
        leasedBy: "worker-1",
        logger: () => undefined,
      });

      expect(await settler.settle()).toBe(true);
      expect((await store.get(row.id))?.state).toBe("cancelled");
      expect(stoppedComments(api)).toBe(1);
      expect((await store.provenance.getIntent(row.id))?.status).toBe("abandoned");
      // A duplicate settler call never replays the cleanup.
      expect(await settler.settle()).toBe(false);
      expect(stoppedComments(api)).toBe(1);
    });
  });

  test("unknown cancel write with a failed reread keeps the attempt for the retry", async () => {
    await withTempDirs(["jumi-cancel-settle-"], async (home) => {
      const store = new MemoryReviewJobStore();
      const row = await leasedFollowUp(store);
      await store.cancelQueuedForIssue("kirmanak", "demo", 12);

      const realMarkCancelled = store.markCancelled.bind(store);
      store.markCancelled = async (id, leasedBy) => {
        await realMarkCancelled(id, leasedBy);
        throw new Error("cancel acknowledgement lost");
      };
      const realGet = store.get.bind(store);
      let failReread = true;
      let reads = 0;
      store.get = async (id) => {
        reads++;
        // Entry ownership reread passes; the post-attempt reread fails.
        if (failReread && reads === 2) throw new Error("settle reread failed");
        return realGet(id);
      };
      const api = cancelledWorkerApi();
      const settler = createOwnedWorkerCancelSettler({
        store,
        api: api as unknown as IssueApi,
        config: { botUsername: "jumi", home: home! },
        row,
        leasedBy: "worker-1",
        logger: () => undefined,
      });

      expect(await settler.settle()).toBe(false);
      expect(stoppedComments(api)).toBe(0);

      failReread = false;
      store.get = realGet;
      store.markCancelled = realMarkCancelled;
      expect(await settler.settle()).toBe(true);
      expect(stoppedComments(api)).toBe(1);
      expect((await store.provenance.getIntent(row.id))?.status).toBe("abandoned");
    });
  });

  test("refused markPublished failure clears the attempt without a reread; a later other-actor cancellation gets no cleanup", async () => {
    await withTempDirs(["jumi-cancel-settle-"], async (home) => {
      const store = new MemoryReviewJobStore();
      const row = await leasedFollowUp(store);
      await store.cancelQueuedForIssue("kirmanak", "demo", 12);
      const api = cancelledWorkerApi();
      const settler = makeSettler(store, api, home!, row);

      settler.noteTerminalWriteAttempt();
      const realGet = store.get.bind(store);
      // A proven refusal committed nothing: the reset must not depend on
      // a reread, so a throwing read cannot keep the attempt alive.
      store.get = async () => {
        throw new Error("reread must not run for a proven refusal");
      };
      await settler.noteTerminalWriteFailure(new MarkPublishedRefusedError(row.id));
      store.get = realGet;

      await cancelViaReclaim(store, row);
      expect((await store.get(row.id))?.state).toBe("cancelled");
      expect(await settler.settle()).toBe(false);
      expect(stoppedComments(api)).toBe(0);
      expect((await store.provenance.getIntent(row.id))?.status).toBe("pending");
    });
  });

  test("unknown markPublished failure reread as still leased clears the attempt; a later other-actor cancellation gets no cleanup", async () => {
    await withTempDirs(["jumi-cancel-settle-"], async (home) => {
      const store = new MemoryReviewJobStore();
      const row = await leasedFollowUp(store);
      await store.cancelQueuedForIssue("kirmanak", "demo", 12);
      const api = cancelledWorkerApi();
      const settler = makeSettler(store, api, home!, row);

      settler.noteTerminalWriteAttempt();
      // The write throws without committing; the definite reread sees the
      // row still leased to this worker, proving the attempt landed nothing.
      await settler.noteTerminalWriteFailure(new Error("publish acknowledgement lost"));
      expect((await store.get(row.id))?.state).toBe("leased");

      await cancelViaReclaim(store, row);
      expect((await store.get(row.id))?.state).toBe("cancelled");
      expect(await settler.settle()).toBe(false);
      expect(stoppedComments(api)).toBe(0);
      expect((await store.provenance.getIntent(row.id))?.status).toBe("pending");
    });
  });

  test("unknown markPublished failure reread as cancelled for different work clears the attempt", async () => {
    await withTempDirs(["jumi-cancel-settle-"], async (home) => {
      const store = new MemoryReviewJobStore();
      const row = await leasedFollowUp(store);
      await store.cancelQueuedForIssue("kirmanak", "demo", 12);
      const api = cancelledWorkerApi();
      const settler = makeSettler(store, api, home!, row);

      settler.noteTerminalWriteAttempt();
      // A cancelled row for different work (here a different PR) is not
      // this attempt's proven commit, however the state alone reads.
      const realGet = store.get.bind(store);
      store.get = async (id) => {
        const current = await realGet(id);
        return current ? { ...current, state: "cancelled" as const, prNumber: 999 } : current;
      };
      await settler.noteTerminalWriteFailure(new Error("publish acknowledgement lost"));
      store.get = realGet;

      await cancelViaReclaim(store, row);
      expect((await store.get(row.id))?.state).toBe("cancelled");
      expect(await settler.settle()).toBe(false);
      expect(stoppedComments(api)).toBe(0);
      expect((await store.provenance.getIntent(row.id))?.status).toBe("pending");
    });
  });

  test("unknown markPublished failure reread as same-work cancelled keeps the attempt; the retry settle cleans up once", async () => {
    await withTempDirs(["jumi-cancel-settle-"], async (home) => {
      const store = new MemoryReviewJobStore();
      const row = await leasedFollowUp(store);
      await store.cancelQueuedForIssue("kirmanak", "demo", 12);
      const api = cancelledWorkerApi();
      const settler = makeSettler(store, api, home!, row);

      settler.noteTerminalWriteAttempt();
      // The write committed the cancellation; only its ack was lost, so
      // the failure handler's reread keeps the attempted-write proof.
      await store.markCancelled(row.id, "worker-1");
      await settler.noteTerminalWriteFailure(new Error("publish acknowledgement lost"));
      expect(stoppedComments(api)).toBe(0);

      expect(await settler.settle()).toBe(true);
      expect(stoppedComments(api)).toBe(1);
      expect((await store.provenance.getIntent(row.id))?.status).toBe("abandoned");
      expect(await settler.settle()).toBe(false);
      expect(stoppedComments(api)).toBe(1);
    });
  });

  test("unknown markPublished failure with a failed reread keeps the attempt for the retry", async () => {
    await withTempDirs(["jumi-cancel-settle-"], async (home) => {
      const store = new MemoryReviewJobStore();
      const row = await leasedFollowUp(store);
      await store.cancelQueuedForIssue("kirmanak", "demo", 12);
      const api = cancelledWorkerApi();
      const settler = makeSettler(store, api, home!, row);

      settler.noteTerminalWriteAttempt();
      await store.markCancelled(row.id, "worker-1");
      const realGet = store.get.bind(store);
      store.get = async () => {
        throw new Error("terminal write reread failed");
      };
      await settler.noteTerminalWriteFailure(new Error("publish acknowledgement lost"));
      store.get = realGet;
      expect(stoppedComments(api)).toBe(0);

      expect(await settler.settle()).toBe(true);
      expect(stoppedComments(api)).toBe(1);
      expect((await store.provenance.getIntent(row.id))?.status).toBe("abandoned");
    });
  });
});

async function runObservedCancelTick(
  store: MemoryReviewJobStore,
  home: string,
  api: ReturnType<typeof cancelledWorkerApi>
): Promise<"idle" | "processed"> {
  return await processWorkerTick(store, makeWorkerConfig({ home }), api, "worker-1", {
    implement: async () => {
      await store.cancelQueuedForIssue("kirmanak", "demo", 12);
      return { status: "cancelled" };
    },
  });
}

async function letAnotherOwnerSettleCancel(store: MemoryReviewJobStore): Promise<void> {
  await store.expireLease(store.rows[0]!.id, "worker-1", new Date());
  await store.reclaimExpired(10, new Date(Date.now() + 1_000), 1_000, ["implement"] as never);
}

describe("normal worker tick cancel proof", () => {
  test("proven markCancelled refusal after another owner settled runs no cleanup", async () => {
    await withTempDirs(["jumi-cancel-tick-"], async (home) => {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(makeIssueJob());
      const rowId = store.rows[0]!.id;
      const realMarkCancelled = store.markCancelled.bind(store);
      let markCalls = 0;
      store.markCancelled = async (id, leasedBy) => {
        markCalls++;
        await letAnotherOwnerSettleCancel(store);
        return realMarkCancelled(id, leasedBy);
      };
      const api = cancelledWorkerApi();

      expect(await runObservedCancelTick(store, home!, api)).toBe("processed");
      expect(markCalls).toBe(1);
      expect((await store.get(rowId))?.state).toBe("cancelled");
      expect(stoppedComments(api)).toBe(0);
      expect(api.callsTo("createIssueComment")).toHaveLength(0);
    });
  });

  test("ledger ack refusal after another owner settled runs no cleanup", async () => {
    await withTempDirs(["jumi-cancel-tick-"], async (home) => {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(makeIssueJob());
      const rowId = store.rows[0]!.id;
      let markCalls = 0;
      store.markCancelled = async (): Promise<void> => {
        markCalls++;
        await letAnotherOwnerSettleCancel(store);
        return false as unknown as void;
      };
      const api = cancelledWorkerApi();

      expect(await runObservedCancelTick(store, home!, api)).toBe("processed");
      expect(markCalls).toBe(1);
      expect((await store.get(rowId))?.state).toBe("cancelled");
      expect(stoppedComments(api)).toBe(0);
      expect(api.callsTo("createIssueComment")).toHaveLength(0);
    });
  });

  test("unknown cancel write reread as cancelled for different work runs no cleanup", async () => {
    await withTempDirs(["jumi-cancel-tick-"], async (home) => {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(makeIssueJob());
      const rowId = store.rows[0]!.id;
      let markCalls = 0;
      store.markCancelled = async () => {
        markCalls++;
        const row = store.rows.find((item) => item.id === rowId)!;
        row.state = "cancelled";
        row.leasedBy = null;
        row.leasedUntil = null;
        row.cancelRequested = false;
        row.prNumber = 999;
        throw new Error("cancel acknowledgement lost");
      };
      const api = cancelledWorkerApi();

      expect(await runObservedCancelTick(store, home!, api)).toBe("processed");
      expect(markCalls).toBe(1);
      expect((await store.get(rowId))?.state).toBe("cancelled");
      expect(stoppedComments(api)).toBe(0);
      expect(api.callsTo("createIssueComment")).toHaveLength(0);
    });
  });

  test("unknown cancel write reread as same-work cancelled runs cleanup once from the fresh row", async () => {
    await withTempDirs(["jumi-cancel-tick-"], async (home) => {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(makeIssueJob());
      const rowId = store.rows[0]!.id;
      let markCalls = 0;
      store.markCancelled = async () => {
        markCalls++;
        const row = store.rows.find((item) => item.id === rowId)!;
        row.state = "cancelled";
        row.leasedBy = null;
        row.leasedUntil = null;
        row.cancelRequested = false;
        row.error = "settled by this lost ack";
        throw new Error("cancel acknowledgement lost");
      };
      const api = cancelledWorkerApi();

      expect(await runObservedCancelTick(store, home!, api)).toBe("processed");
      expect(markCalls).toBe(1);
      expect((await store.get(rowId))?.state).toBe("cancelled");
      expect(stoppedComments(api)).toBe(1);
    });
  });
});
