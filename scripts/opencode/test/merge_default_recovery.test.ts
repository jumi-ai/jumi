import { describe, expect, test } from "bun:test";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { MERGE_DEFAULT_STUCK_TEXT } from "../src/skip_why_texts.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeComment, makeIssueJob, makePR, makeWorkerConfig } from "./fixtures.ts";
import { withWorkspace } from "./harness/temp.ts";

const FAILED_HEAD = "a".repeat(40);
const FAILED_BASE = "b".repeat(40);
const OBSERVED_HEAD = "c".repeat(40);
const OBSERVED_BASE = "d".repeat(40);
const NEW_HEAD = "e".repeat(40);

function prWith(opts: { headSha: string; baseSha: string; mergeable?: boolean | null; number?: number }) {
  return {
    ...makePR({ number: opts.number ?? 19 }),
    state: "open" as const,
    merged: false,
    mergeable: opts.mergeable ?? true,
    head: {
      label: "kirmanak:feature",
      ref: "feature",
      sha: opts.headSha,
      repo: { full_name: "kirmanak/demo", clone_url: "https://gitea.kirmanak.stream/kirmanak/demo.git" },
    },
    base: { label: "kirmanak:main", ref: "main", sha: opts.baseSha },
  } as unknown as Record<string, unknown> & {
    head: { repo: { full_name: string } };
    base: { ref: string; sha: string };
    number: number;
    state: string;
    merged: boolean;
    mergeable: boolean | null;
  };
}

function workerApi(prs: unknown[], extra: Record<string, unknown> = {}) {
  const comments: { owner: string; repo: string; index: number; body: string }[] = [];
  const fake = makeIssueApi({
    listOpenPulls: async () => prs as never,
    getRepo: async () => ({ default_branch: "main" }) as never,
    getCollaboratorPermission: async () => ({ permission: "write" }) as never,
    createIssueComment: async (owner: string, repo: string, index: number, body: string) => {
      comments.push({ owner, repo, index, body });
      return makeComment({ body });
    },
    updateIssueComment: async (_o: string, _r: string, id: number, body: string) => makeComment({ id, body }),
    findStickyIssueComment: async () => undefined,
    ...(extra as Record<string, unknown>),
  });
  return Object.assign(fake, { comments });
}

async function seedMarkedLatch(
  store: MemoryReviewJobStore,
  opts?: { prNumber?: number; headSha?: string; baseSha?: string; reason?: string }
) {
  const prNumber = opts?.prNumber ?? 19;
  await store.setIssueSkipReason("kirmanak", "demo", 12, opts?.reason ?? MERGE_DEFAULT_STUCK_TEXT);
  await store.skipLatches.put(
    { owner: "kirmanak", repo: "demo", issueNumber: 12 },
    {
      conflict: {
        prNumber,
        round: 1,
        lastHeadSha: opts?.headSha ?? FAILED_HEAD,
        lastBaseSha: opts?.baseSha ?? FAILED_BASE,
        updatedAt: new Date().toISOString(),
        mergeDefaultFailed: {
          prNumber,
          headSha: opts?.headSha ?? FAILED_HEAD,
          baseSha: opts?.baseSha ?? FAILED_BASE,
        },
      },
    }
  );
}

describe("merge-default stuck recovery", () => {
  test("marked candidate + clean proof clears: conflict settles up-to-date, no executor, log line", async () => {
    await withWorkspace(async () => {
      const api = workerApi([prWith({ headSha: OBSERVED_HEAD, baseSha: OBSERVED_BASE })]);
      const store2 = new MemoryReviewJobStore();
      await seedMarkedLatch(store2);
      await store2.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: OBSERVED_HEAD }));
      const logs2: string[] = [];
      let conflict2 = 0;
      await processWorkerTick(
        store2,
        makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
        api as never,
        "worker-1",
        {
          conflict: async () => {
            conflict2++;
            return { status: "stuck" as const, reason: MERGE_DEFAULT_STUCK_TEXT };
          },
          mergeDefaultRecoveryProbe: async () => ({ clean: true, via: "contained" }),
        } as never,
        (m) => logs2.push(m)
      );
      expect(conflict2).toBe(0);
      expect(store2.rows[0]?.state).toBe("succeeded");
      expect(store2.rows[0]?.resultReason).toBe("up-to-date");
      expect((await store2.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBeNull();
      expect(logs2.some((l) => l.includes("merge-default recovery cleared") && l.includes("contained"))).toBe(true);
    });
  });

  test("unmarked bare latch stays manual, no probe", async () => {
    await withWorkspace(async () => {
      let probed = 0;
      const api = workerApi([prWith({ headSha: OBSERVED_HEAD, baseSha: OBSERVED_BASE })]);
      const store = new MemoryReviewJobStore();
      await store.setIssueSkipReason("kirmanak", "demo", 12, MERGE_DEFAULT_STUCK_TEXT);
      // Unrelated prior conflict attempt without a genuine-failure marker.
      await store.skipLatches.put(
        { owner: "kirmanak", repo: "demo", issueNumber: 12 },
        {
          conflict: {
            prNumber: 19,
            round: 1,
            lastHeadSha: FAILED_HEAD,
            lastBaseSha: FAILED_BASE,
            updatedAt: new Date().toISOString(),
          },
        }
      );
      await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: OBSERVED_HEAD }));
      let conflict = 0;
      await processWorkerTick(
        store,
        makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
        api as never,
        "worker-1",
        {
          conflict: async () => {
            conflict++;
            return { status: "skipped" as const, reason: "unreachable" };
          },
          mergeDefaultRecoveryProbe: async () => {
            probed++;
            return { clean: true, via: "contained" };
          },
        } as never
      );
      expect(probed).toBe(0);
      expect(conflict).toBe(0);
      expect(store.rows[0]?.state).toBe("skipped");
      expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(MERGE_DEFAULT_STUCK_TEXT);
    });
  });

  test("counted cap, quota, fingerprint stops never clear", async () => {
    await withWorkspace(async () => {
      for (const reason of [
        "stuck: cannot resolve conflicts (1/3 conflict rounds)",
        "stuck: usage limit exceeded",
        "stuck: repeated error",
      ]) {
        let probed = 0;
        const api = workerApi([prWith({ headSha: OBSERVED_HEAD, baseSha: OBSERVED_BASE })]);
        const store = new MemoryReviewJobStore();
        await store.setIssueSkipReason("kirmanak", "demo", 12, reason);
        await store.skipLatches.put(
          { owner: "kirmanak", repo: "demo", issueNumber: 12 },
          {
            conflict: {
              prNumber: 19,
              round: 1,
              lastHeadSha: FAILED_HEAD,
              lastBaseSha: FAILED_BASE,
              updatedAt: new Date().toISOString(),
              mergeDefaultFailed: { prNumber: 19, headSha: FAILED_HEAD, baseSha: FAILED_BASE },
            },
          }
        );
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: OBSERVED_HEAD }));
        await processWorkerTick(
          store,
          makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
          api as never,
          "worker-1",
          {
            conflict: async () => ({ status: "skipped" as const, reason: "unreachable" }),
            mergeDefaultRecoveryProbe: async () => {
              probed++;
              return { clean: true, via: "contained" };
            },
          } as never
        );
        expect(probed).toBe(0);
        expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(reason);
      }
    });
  });

  test("observed pair is the failed pair: skip git", async () => {
    await withWorkspace(async () => {
      let probed = 0;
      const api = workerApi([prWith({ headSha: FAILED_HEAD, baseSha: FAILED_BASE })]);
      const store = new MemoryReviewJobStore();
      await seedMarkedLatch(store);
      await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: FAILED_HEAD }));
      await processWorkerTick(
        store,
        makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
        api as never,
        "worker-1",
        {
          conflict: async () => ({ status: "skipped" as const, reason: "unreachable" }),
          mergeDefaultRecoveryProbe: async () => {
            probed++;
            return { clean: true, via: "contained" };
          },
        } as never
      );
      expect(probed).toBe(0);
      expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(MERGE_DEFAULT_STUCK_TEXT);
    });
  });

  test("mergeable flapping keeps the latch", async () => {
    await withWorkspace(async () => {
      let probed = 0;
      const api = workerApi([prWith({ headSha: OBSERVED_HEAD, baseSha: OBSERVED_BASE, mergeable: false })]);
      const store = new MemoryReviewJobStore();
      await seedMarkedLatch(store);
      await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: OBSERVED_HEAD }));
      await processWorkerTick(
        store,
        makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
        api as never,
        "worker-1",
        {
          conflict: async () => ({ status: "skipped" as const, reason: "unreachable" }),
          mergeDefaultRecoveryProbe: async () => {
            probed++;
            return { clean: true, via: "contained" };
          },
        } as never
      );
      expect(probed).toBe(0);
      expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(MERGE_DEFAULT_STUCK_TEXT);
    });
  });

  test("conflicting proof keeps the latch", async () => {
    await withWorkspace(async () => {
      const api = workerApi([prWith({ headSha: OBSERVED_HEAD, baseSha: OBSERVED_BASE })]);
      const store = new MemoryReviewJobStore();
      await seedMarkedLatch(store);
      await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: OBSERVED_HEAD }));
      let conflict = 0;
      await processWorkerTick(
        store,
        makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
        api as never,
        "worker-1",
        {
          conflict: async () => {
            conflict++;
            return { status: "skipped" as const, reason: "unreachable" };
          },
          mergeDefaultRecoveryProbe: async () => ({ clean: false, via: "merge-tree" }),
        } as never
      );
      expect(conflict).toBe(0);
      expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(MERGE_DEFAULT_STUCK_TEXT);
      expect(store.rows[0]?.state).toBe("skipped");
    });
  });

  test("excluded wakes run no probe: implement, merge-only, strict-refresh, untrusted, handled", async () => {
    await withWorkspace(async () => {
      const cases: Array<{ mode?: string; extra?: Record<string, unknown>; trigger?: Record<string, unknown> }> = [
        { mode: "implement" },
        {
          mode: "follow-up",
          extra: { mergeOnly: true },
          trigger: { event: "issue_comment", commentId: 1, sender: "alice" },
        },
        {
          mode: "follow-up",
          extra: { strictRefresh: true, mergeOnly: true },
          trigger: { event: "issue_comment", commentId: 2, sender: "alice" },
        },
        {
          mode: "follow-up",
          trigger: { event: "issue_comment", commentId: 3, sender: "mallory" },
        },
      ];
      for (const c of cases) {
        let probed = 0;
        const api = workerApi([prWith({ headSha: OBSERVED_HEAD, baseSha: OBSERVED_BASE })], {
          getCollaboratorPermission: async () => ({ permission: "read" }),
        });
        const store = new MemoryReviewJobStore();
        await seedMarkedLatch(store);
        await store.enqueueIssue(
          makeIssueJob({
            mode: (c.mode ?? "follow-up") as never,
            prNumber: 19,
            headSha: OBSERVED_HEAD,
            trigger: (c.trigger ?? { event: "issue_comment", commentId: 9, sender: "alice" }) as never,
            ...(c.extra ?? {}),
          })
        );
        await processWorkerTick(
          store,
          makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
          api as never,
          "worker-1",
          {
            followUp: async () => ({ status: "skipped" as const, reason: "unreachable" }),
            conflict: async () => ({ status: "skipped" as const, reason: "unreachable" }),
            implement: async () => ({ status: "skipped" as const, reason: "unreachable" }),
            mergeDefaultRecoveryProbe: async () => {
              probed++;
              return { clean: true, via: "contained" };
            },
          } as never
        );
        expect(probed).toBe(0);
        expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(MERGE_DEFAULT_STUCK_TEXT);
      }
    });
  });

  test("recovered trusted follow-up dispatches once with no latched notice", async () => {
    await withWorkspace(async () => {
      const api = workerApi([prWith({ headSha: OBSERVED_HEAD, baseSha: OBSERVED_BASE })]);
      const store = new MemoryReviewJobStore();
      await seedMarkedLatch(store);
      await store.enqueueIssue(
        makeIssueJob({
          mode: "follow-up",
          prNumber: 19,
          headSha: OBSERVED_HEAD,
          trigger: { event: "issue_comment", commentId: 101, sender: "alice" },
        })
      );
      let followUp = 0;
      await processWorkerTick(
        store,
        makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
        api as never,
        "worker-1",
        {
          followUp: async () => {
            followUp++;
            return { status: "succeeded" as const };
          },
          mergeDefaultRecoveryProbe: async () => ({ clean: true, via: "merge-tree" }),
        } as never
      );
      expect(followUp).toBe(1);
      expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBeNull();
      expect(api.comments.filter((c) => c.body.includes("did not act on")).length).toBe(0);
    });
  });

  test("fenced clear rejects on generation change, reason replacement, re-lease, cancel", async () => {
    const store = new MemoryReviewJobStore();
    await seedMarkedLatch(store);
    await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: OBSERVED_HEAD }));
    const leased = await store.lease("worker-1", 60_000, new Date(), ["conflict"]);
    expect(leased).toBeDefined();
    const rowId = leased!.id;
    const marker = { prNumber: 19, headSha: FAILED_HEAD, baseSha: FAILED_BASE };
    // Generation change.
    await store.setIssueSkipReason("kirmanak", "demo", 12, MERGE_DEFAULT_STUCK_TEXT);
    await store.clearIssueSkipLatch("kirmanak", "demo", 12);
    await store.setIssueSkipReason("kirmanak", "demo", 12, MERGE_DEFAULT_STUCK_TEXT);
    expect(
      await store.clearMergeDefaultStuckLatchIfUnchanged({
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 12,
        jobId: rowId,
        leasedBy: "worker-1",
        observedGeneration: 0,
        observedReason: MERGE_DEFAULT_STUCK_TEXT,
        marker,
      })
    ).toBe(false);
    // Same-generation reason replacement.
    const store2 = new MemoryReviewJobStore();
    await seedMarkedLatch(store2);
    await store2.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: OBSERVED_HEAD }));
    const leased2 = await store2.lease("worker-1", 60_000, new Date(), ["conflict"]);
    await store2.setIssueSkipReason("kirmanak", "demo", 12, "stuck: repeated error");
    expect(
      await store2.clearMergeDefaultStuckLatchIfUnchanged({
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 12,
        jobId: leased2!.id,
        leasedBy: "worker-1",
        observedGeneration: 0,
        observedReason: MERGE_DEFAULT_STUCK_TEXT,
        marker,
      })
    ).toBe(false);
    // Re-lease to another token.
    const store3 = new MemoryReviewJobStore();
    await seedMarkedLatch(store3);
    await store3.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: OBSERVED_HEAD }));
    const leased3 = await store3.lease("worker-1", 60_000, new Date(), ["conflict"]);
    expect(
      await store3.clearMergeDefaultStuckLatchIfUnchanged({
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 12,
        jobId: leased3!.id,
        leasedBy: "worker-2",
        observedGeneration: 0,
        observedReason: MERGE_DEFAULT_STUCK_TEXT,
        marker,
      })
    ).toBe(false);
    // Cancel requested.
    const store4 = new MemoryReviewJobStore();
    await seedMarkedLatch(store4);
    await store4.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: OBSERVED_HEAD }));
    const leased4 = await store4.lease("worker-1", 60_000, new Date(), ["conflict"]);
    await store4.cancelQueuedForPull("kirmanak", "demo", 19).catch(() => undefined);
    try {
      await store4.cancelQueuedForPull("kirmanak", "demo", 19);
    } catch {}
    // Directly flag cancel via the leased row path.
    const row = store4.rows.find((r) => r.id === leased4!.id);
    if (row) row.cancelRequested = true;
    expect(
      await store4.clearMergeDefaultStuckLatchIfUnchanged({
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 12,
        jobId: leased4!.id,
        leasedBy: "worker-1",
        observedGeneration: 0,
        observedReason: MERGE_DEFAULT_STUCK_TEXT,
        marker,
      })
    ).toBe(false);
    expect(NEW_HEAD.length).toBe(40);
  });

  test("closed, fork, forge failure, git failure keep the latch", async () => {
    await withWorkspace(async () => {
      // Closed PR.
      {
        let probed = 0;
        const closed = { ...prWith({ headSha: OBSERVED_HEAD, baseSha: OBSERVED_BASE }), state: "closed" as const };
        const api = workerApi([closed]);
        const store = new MemoryReviewJobStore();
        await seedMarkedLatch(store);
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: OBSERVED_HEAD }));
        await processWorkerTick(
          store,
          makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
          api as never,
          "worker-1",
          {
            conflict: async () => ({ status: "skipped" as const, reason: "unreachable" }),
            mergeDefaultRecoveryProbe: async () => {
              probed++;
              return { clean: true, via: "contained" };
            },
          } as never
        );
        expect(probed).toBe(0);
        expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(MERGE_DEFAULT_STUCK_TEXT);
      }
      // Fork head.
      {
        let probed = 0;
        const forked = prWith({ headSha: OBSERVED_HEAD, baseSha: OBSERVED_BASE });
        forked.head.repo = {
          full_name: "mallory/demo",
        };
        const api = workerApi([forked]);
        const store = new MemoryReviewJobStore();
        await seedMarkedLatch(store);
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: OBSERVED_HEAD }));
        await processWorkerTick(
          store,
          makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
          api as never,
          "worker-1",
          {
            conflict: async () => ({ status: "skipped" as const, reason: "unreachable" }),
            mergeDefaultRecoveryProbe: async () => {
              probed++;
              return { clean: true, via: "contained" };
            },
          } as never
        );
        expect(probed).toBe(0);
        expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(MERGE_DEFAULT_STUCK_TEXT);
      }
      // Forge read failure.
      {
        let probed = 0;
        const api = workerApi([], {
          listOpenPulls: async () => {
            throw new Error("forge down");
          },
        });
        const store = new MemoryReviewJobStore();
        await seedMarkedLatch(store);
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: OBSERVED_HEAD }));
        await processWorkerTick(
          store,
          makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
          api as never,
          "worker-1",
          {
            conflict: async () => ({ status: "skipped" as const, reason: "unreachable" }),
            mergeDefaultRecoveryProbe: async () => {
              probed++;
              return { clean: true, via: "contained" };
            },
          } as never
        );
        expect(probed).toBe(0);
        expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(MERGE_DEFAULT_STUCK_TEXT);
      }
      // Git probe failure.
      {
        const api = workerApi([prWith({ headSha: OBSERVED_HEAD, baseSha: OBSERVED_BASE })]);
        const store = new MemoryReviewJobStore();
        await seedMarkedLatch(store);
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: OBSERVED_HEAD }));
        let conflict = 0;
        await processWorkerTick(
          store,
          makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
          api as never,
          "worker-1",
          {
            conflict: async () => {
              conflict++;
              return { status: "skipped" as const, reason: "unreachable" };
            },
            mergeDefaultRecoveryProbe: async () => {
              throw new Error("git down");
            },
          } as never
        );
        expect(conflict).toBe(0);
        expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(MERGE_DEFAULT_STUCK_TEXT);
      }
    });
  });

  test("stale interleaving after proof settles skipped without restore", async () => {
    await withWorkspace(async () => {
      const api = workerApi([prWith({ headSha: OBSERVED_HEAD, baseSha: OBSERVED_BASE })]);
      const store = new MemoryReviewJobStore();
      await seedMarkedLatch(store);
      await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: OBSERVED_HEAD }));
      await processWorkerTick(
        store,
        makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
        api as never,
        "worker-1",
        {
          conflict: async () => ({ status: "skipped" as const, reason: "unreachable" }),
          // Probe succeeds but interleaves a generation bump before the fenced clear.
          mergeDefaultRecoveryProbe: async () => {
            await store.clearIssueSkipLatch("kirmanak", "demo", 12);
            await store.setIssueSkipReason("kirmanak", "demo", 12, MERGE_DEFAULT_STUCK_TEXT);
            return { clean: true, via: "contained" };
          },
        } as never
      );
      expect(store.rows[0]?.state).toBe("skipped");
      // The interleaving bumped the generation; the stale clear must not restore the old latch.
      expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).generation).toBe(1);
      const sit = await store.sits.get("kirmanak", "demo", 12).catch(() => undefined);
      expect(sit?.reason ?? null).not.toBe("implement-latch");
    });
  });

  test("handled comment gets no probe and no second notice", async () => {
    await withWorkspace(async () => {
      let probed = 0;
      const api = workerApi([prWith({ headSha: OBSERVED_HEAD, baseSha: OBSERVED_BASE })]);
      const store = new MemoryReviewJobStore();
      await seedMarkedLatch(store);
      await store.skipLatches.put(
        { owner: "kirmanak", repo: "demo", issueNumber: 12 },
        {
          followup: {
            prNumber: 19,
            round: 0,
            lastHeadSha: "",
            handledCommentIds: [77],
            handledReviewIds: [],
            handledReviewFindings: [],
            updatedAt: new Date().toISOString(),
          },
        }
      );
      await store.enqueueIssue(
        makeIssueJob({
          mode: "follow-up",
          prNumber: 19,
          headSha: OBSERVED_HEAD,
          trigger: { event: "issue_comment", commentId: 77, sender: "alice" },
        })
      );
      await processWorkerTick(
        store,
        makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never),
        api as never,
        "worker-1",
        {
          followUp: async () => ({ status: "skipped" as const, reason: "unreachable" }),
          mergeDefaultRecoveryProbe: async () => {
            probed++;
            return { clean: true, via: "contained" };
          },
        } as never
      );
      expect(probed).toBe(0);
      expect(api.comments.filter((c) => c.body.includes("did not act on")).length).toBe(0);
    });
  });
});
