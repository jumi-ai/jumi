import { describe, expect, test } from "bun:test";
import {
  discardPushObligationAfterFailedPush,
  encodePushMarker,
  MemoryPushConfirmStore,
  nextPushMarker,
  type PushConfirmStore,
  parsePushMarker,
  recordPushObligationBeforePush,
  runRecordedPush,
} from "../src/push_confirm.ts";

function freshStore(): PushConfirmStore {
  return new MemoryPushConfirmStore();
}

describe("push-confirm retry marker", () => {
  test("encodes one timestamp for both counters and round-trips", () => {
    const marker = { mismatchCount: 2, retryCount: 5, firstAt: 123 };
    expect(encodePushMarker(marker)).toBe("push-confirm:2:5:123");
    expect(parsePushMarker("push-confirm:2:5:123")).toEqual(marker);
    const first = nextPushMarker(undefined, "mismatch", 1_000);
    expect(first).toEqual({ mismatchCount: 1, retryCount: 1, firstAt: 1_000 });
    // The single firstAt anchor survives later failures of either kind.
    expect(nextPushMarker(first, "inconclusive", 9_000)).toEqual({ mismatchCount: 1, retryCount: 2, firstAt: 1_000 });
  });

  test("legacy two-field markers stay compatible", () => {
    expect(parsePushMarker("push-confirm:3:1000")).toEqual({ mismatchCount: 0, retryCount: 3, firstAt: 1_000 });
    // The four-field shape was never written by a deployed version.
    expect(parsePushMarker("push-confirm:2:555:5:555")).toBeUndefined();
    expect(parsePushMarker("push-confirm:0:1000")).toBeUndefined();
    expect(parsePushMarker("push-confirm:2:5")).toEqual({ mismatchCount: 0, retryCount: 2, firstAt: 5 });
    expect(parsePushMarker("push-confirm:1:2:3:4:5")).toBeUndefined();
    expect(parsePushMarker("other:1:2:3")).toBeUndefined();
    expect(parsePushMarker(null)).toBeUndefined();
  });
});

describe("MemoryPushConfirmStore contract", () => {
  test("superseded causes are pruned on bump so the cause table stays bounded", async () => {
    const store = freshStore();
    const a = await store.request("o", "r", 7, "sha-a", "branch", "cause-a", 1_000);
    expect(a.status).toBe("created");
    const b = await store.request("o", "r", 7, "sha-b", "branch", "cause-b", 2_000);
    expect(b.status).toBe("bumped");
    expect(b.generation).toBeGreaterThan(a.generation);

    // The current cause still dedupes.
    const replayB = await store.request("o", "r", 7, "sha-b", "branch", "cause-b", 3_000);
    expect(replayB.status).toBe("duplicate");
    expect(replayB.generation).toBe(b.generation);

    // The superseded cause was pruned with its generation, so a replay
    // admits a new generation instead of returning a duplicate. Production
    // cause ids are fresh UUIDs per push and never replay, so this path
    // only matters for boundedness.
    const replayA = await store.request("o", "r", 7, "sha-a", "branch", "cause-a", 4_000);
    expect(replayA.status).toBe("bumped");
    expect(replayA.generation).toBeGreaterThan(b.generation);

    expect(await store.settle("o", "r", 7, a.generation)).toBe("stale");
    const claimed = await store.claimDue("tok-live", 60_000, 10, 4_000 + 180_000 + 1);
    expect(claimed.length).toBe(1);
    expect(claimed[0]?.generation).toBe(replayA.generation);
    expect(claimed[0]?.expectedSha).toBe("sha-a");
  });

  test("confirm deletes on matching head and reports mismatch otherwise", async () => {
    const store = freshStore();
    await store.request("o", "r", 7, "sha-a", "branch", "sha-a", 1_000);
    expect(await store.confirm("o", "r", 7, "sha-other")).toBe("mismatch");
    expect(await store.confirm("o", "r", 7, "sha-a")).toBe("confirmed");
    expect(await store.confirm("o", "r", 7, "sha-a")).toBe("unknown");
  });

  test("fail retries with backoff then exhausts; exhausted lists", async () => {
    const store = freshStore();
    await store.request("o", "r", 7, "sha-a", "branch", "sha-a", 1_000);
    let now = 1_000 + 180_000;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const claimed = await store.claimDue(`tok-${attempt}`, 60_000, 10, now);
      expect(claimed.length).toBe(1);
      const row = claimed[0]!;
      const status = await store.fail("o", "r", 7, `tok-${attempt}`, row.generation, "mismatch", now);
      if (attempt < 4) {
        expect(status).toBe("retry");
        now += 2_000_000;
      } else {
        expect(status).toBe("exhausted");
      }
    }
    const exhausted = await store.listExhausted(10);
    expect(exhausted.length).toBe(1);
    expect(exhausted[0]?.expectedSha).toBe("sha-a");
    expect(await store.dismiss("o", "r", 7)).toBe(true);
    expect(await store.listExhausted(10)).toEqual([]);
  });

  test("defer spends no mismatch budget and never exhausts; mismatches still exhaust", async () => {
    const store = freshStore();
    await store.request("o", "r", 7, "sha-a", "branch", "sha-a", 1_000);
    let now = 1_000 + 180_000;
    for (let attempt = 1; attempt <= 6; attempt++) {
      const claimed = await store.claimDue(`defer-${attempt}`, 60_000, 10, now);
      expect(claimed.length).toBe(1);
      const row = claimed[0]!;
      expect(await store.defer("o", "r", 7, `defer-${attempt}`, row.generation, "read failed", now)).toBe("retry");
      now += 2_000_000;
    }
    expect(await store.listExhausted(10)).toEqual([]);
    for (let attempt = 1; attempt <= 4; attempt++) {
      const claimed = await store.claimDue(`mismatch-${attempt}`, 60_000, 10, now);
      expect(claimed.length).toBe(1);
      const row = claimed[0]!;
      const status = await store.fail("o", "r", 7, `mismatch-${attempt}`, row.generation, "mismatch", now);
      if (attempt < 4) expect(status).toBe("retry");
      else expect(status).toBe("exhausted");
      now += 2_000_000;
    }
    expect((await store.listExhausted(10))[0]?.expectedSha).toBe("sha-a");
  });

  test("retry backoff grows 1m then 2m, and a stated delay floors the retry", async () => {
    const store = freshStore();
    await store.request("o", "r", 7, "sha-a", "branch", "sha-a", 1_000);
    const firstAt = 1_000 + 180_000;
    const first = (await store.claimDue("tok-1", 60_000, 10, firstAt))[0]!;
    expect(await store.defer("o", "r", 7, "tok-1", first.generation, "boom", firstAt)).toBe("retry");
    expect(await store.claimDue("peek", 60_000, 10, firstAt + 59_000)).toEqual([]);
    const secondAt = firstAt + 60_000;
    const second = (await store.claimDue("tok-2", 60_000, 10, secondAt))[0]!;
    // A stated deadline (e.g. a rate-limit reset 20 minutes out) wins over
    // the 2-minute standard backoff, even though it is well under the cap.
    expect(await store.defer("o", "r", 7, "tok-2", second.generation, "limited", secondAt, 20 * 60_000)).toBe("retry");
    expect(await store.claimDue("peek", 60_000, 10, secondAt + 19 * 60_000)).toEqual([]);
    expect((await store.claimDue("tok-3", 60_000, 10, secondAt + 20 * 60_000)).length).toBe(1);
  });

  test("new push bumps the expected SHA and resets the budget", async () => {
    const store = freshStore();
    const a = await store.request("o", "r", 7, "sha-a", "branch", "sha-a", 1_000);
    expect(a.status).toBe("created");
    const b = await store.request("o", "r", 7, "sha-b", "branch", "sha-b", 2_000);
    expect(b.status).toBe("bumped");
    expect(await store.confirm("o", "r", 7, "sha-a")).toBe("mismatch");
    expect(await store.confirm("o", "r", 7, "sha-b")).toBe("confirmed");
  });

  test("same-SHA re-record after settle admits a new obligation", async () => {
    const store = freshStore();
    const loop = {
      worktree: "/tmp",
      env: {},
      runConfiguredGit: async () => "sha-same\n",
    };
    const first = await recordPushObligationBeforePush(loop, store, "o", "r", 7, "branch");
    expect(first).toBeDefined();
    await discardPushObligationAfterFailedPush(store, "o", "r", 7, first);
    const second = await recordPushObligationBeforePush(loop, store, "o", "r", 7, "branch");
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(await store.confirm("o", "r", 7, "sha-same")).toBe("confirmed");
  });

  test("same-SHA re-record after confirm admits a new obligation", async () => {
    const store = freshStore();
    const loop = {
      worktree: "/tmp",
      env: {},
      runConfiguredGit: async () => "sha-same\n",
    };
    const first = await recordPushObligationBeforePush(loop, store, "o", "r", 7, "branch");
    expect(first).toBeDefined();
    expect(await store.confirm("o", "r", 7, "sha-same")).toBe("confirmed");
    const second = await recordPushObligationBeforePush(loop, store, "o", "r", 7, "branch");
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(await store.confirm("o", "r", 7, "sha-same")).toBe("confirmed");
  });
});

describe("runRecordedPush", () => {
  const obligation = { owner: "o", repo: "r", prNumber: 7, branch: "branch" };
  const loop = (head = "sha-head\n") => ({
    worktree: "/tmp",
    env: {},
    runConfiguredGit: async () => head,
  });

  test("records the outgoing SHA before the push runs and returns its result", async () => {
    const store = freshStore();
    let confirmAtPush: string | undefined;
    const result = await runRecordedPush(loop(), store, obligation, async () => {
      confirmAtPush = await store.confirm("o", "r", 7, "sha-head");
      return "pushed";
    });
    expect(result).toBe("pushed");
    expect(confirmAtPush).toBe("confirmed");
  });

  test("a failed push propagates and discards only its own generation", async () => {
    const store = freshStore();
    const pushError = new Error("push rejected");
    let caught: unknown;
    try {
      await runRecordedPush(loop(), store, obligation, async () => {
        // A newer push generation lands while this push is in flight; the
        // failure must not settle it.
        await store.request("o", "r", 7, "sha-newer", "branch", "cause-newer", Date.now());
        throw pushError;
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(pushError);
    expect(await store.confirm("o", "r", 7, "sha-newer")).toBe("confirmed");
  });

  test("a missing or failing store still permits the push", async () => {
    expect(await runRecordedPush(loop(), undefined, obligation, async () => "ok")).toBe("ok");
    const badStore = {
      request: async () => {
        throw new Error("ledger down");
      },
      settle: async () => "deleted" as const,
    };
    expect(await runRecordedPush(loop(), badStore as never, obligation, async () => "ok")).toBe("ok");
    // A failed HEAD read records nothing but still pushes.
    const noHead = {
      worktree: "/tmp",
      env: {},
      runConfiguredGit: async () => {
        throw new Error("no head");
      },
    };
    expect(await runRecordedPush(noHead, freshStore(), obligation, async () => "ok")).toBe("ok");
  });
});
