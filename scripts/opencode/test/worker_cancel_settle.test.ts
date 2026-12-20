import { describe, expect, test } from "bun:test";
import { JUMI_REVIEW_CONTEXT } from "../src/ci.ts";
import type { IssueApi } from "../src/ports.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { createOwnedWorkerCancelSettler } from "../src/worker_cancel_settle.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeIssueJob } from "./fixtures.ts";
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
});
