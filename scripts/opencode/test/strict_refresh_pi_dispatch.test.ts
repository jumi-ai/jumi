import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IssueApi } from "../src/ports.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { MemoryStrictRefreshSlotStore } from "../src/strict_refresh_queue.ts";
import {
  releaseStrictSlotForTerminalJob,
  settleStrictSlotForCancelledJob,
  settleStrictSlotForWorkerOutcome,
} from "../src/strict_refresh_terminal.ts";
import { isStrictMergeOnlyFollowUpJob, processWorkerTick } from "../src/worker.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeIssueJob, makeWorkerConfig } from "./fixtures.ts";

function piDeployment() {
  return {
    mode: "pi" as const,
    catalog: {
      "pi-go-spark": {
        provider: "pi-go",
        model: "pi-go-model",
        effort: "high",
        endpoint: "https://opencode.ai/zen/go/v1",
        fundingPool: "go-pool",
        payer: "go-subscription",
        credentialRef: "env:EXAMPLE_GO_KEY",
        scopes: ["public"],
        sku: "contributor",
      },
    },
    allowlist: ["pi-go-spark"],
  };
}

describe("strict refresh pi dispatch", () => {
  test("helper identifies only strict merge-only follow-ups", () => {
    expect(isStrictMergeOnlyFollowUpJob({ mode: "follow-up", mergeOnly: true, strictRefresh: true })).toBe(true);
    expect(isStrictMergeOnlyFollowUpJob({ mode: "follow-up", mergeOnly: true, strictRefresh: false })).toBe(false);
    expect(isStrictMergeOnlyFollowUpJob({ mode: "follow-up", mergeOnly: false, strictRefresh: true })).toBe(false);
    expect(isStrictMergeOnlyFollowUpJob({ mode: "implement", mergeOnly: true, strictRefresh: true })).toBe(false);
    expect(isStrictMergeOnlyFollowUpJob({} as never)).toBe(false);
  });

  test("pi strict merge-only runs guarded follow-up without a pi session", async () => {
    const home = await mkdtemp(join(tmpdir(), "jumi-pi-strict-home-"));
    const work = await mkdtemp(join(tmpdir(), "jumi-pi-strict-work-"));
    try {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(
        makeIssueJob({ mode: "follow-up", prNumber: 42, headSha: "abc123", mergeOnly: true, strictRefresh: true })
      );
      const api = makeIssueApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: false,
        }),
      });
      let legacyCalls = 0;
      let piSessions = 0;
      const tick = await processWorkerTick(
        store,
        makeWorkerConfig({ workdir: work, home, harnessMode: "pi" }),
        api as unknown as IssueApi,
        "worker-1",
        {
          followUp: (async () => {
            legacyCalls += 1;
            return { status: "pushed", prNumber: 42, htmlUrl: "https://example/pull/42" };
          }) as never,
          piDeployment: piDeployment() as never,
          piSeams: {
            sessionDepsFor: (async () => {
              piSessions += 1;
              throw new Error("pi session must not start for a clean strict merge");
            }) as never,
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(legacyCalls).toBe(1);
      expect(piSessions).toBe(0);
      const row = await store.get(1);
      expect(row?.harnessMode ?? "legacy").toBe("legacy");
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(work, { recursive: true, force: true });
    }
  });

  test("ordinary pi follow-up still reaches pi", async () => {
    const home = await mkdtemp(join(tmpdir(), "jumi-pi-ord-home-"));
    const work = await mkdtemp(join(tmpdir(), "jumi-pi-ord-work-"));
    try {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(makeIssueJob({ mode: "follow-up", prNumber: 19, headSha: "abc123" }));
      const api = makeIssueApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          // Private scope refuses before any session starts: the ordinary
          // follow-up still takes the pi branch (legacy stub untouched)
          // without needing a model runtime.
          private: true,
        }),
      });
      let legacyCalls = 0;
      let sessionDepsCalls = 0;
      const tick = await processWorkerTick(
        store,
        makeWorkerConfig({ workdir: work, home, harnessMode: "pi" }),
        api as unknown as IssueApi,
        "worker-1",
        {
          followUp: (async () => {
            legacyCalls += 1;
            return { status: "no-changes" };
          }) as never,
          piDeployment: piDeployment() as never,
          piSeams: {
            sessionDepsFor: (async () => {
              sessionDepsCalls += 1;
              throw new Error("scope refusal happens before session deps");
            }) as never,
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(legacyCalls).toBe(0);
      expect(sessionDepsCalls).toBe(0);
      const row = await store.get(1);
      expect(row).toBeDefined();
      // Scope refusal still flows through the pi branch (legacy untouched).
      expect(row?.harnessMode ?? "pi").toBe("pi");
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(work, { recursive: true, force: true });
    }
  });

  test("stale generation cannot release a newer admission", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 100,
      headSha: "head-100",
      baseSha: "base-2",
      admittedAtMs: 1000,
      updatedAtMs: 1000,
    });
    const first = (await slots.listHeldSlots())[0]!;
    const gen1 = first.generation ?? 1;
    // Newer admission for the same head bumps the generation.
    await slots.release("o", "r", "main", { nowMs: 1500 });
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 100,
      headSha: "head-100",
      baseSha: "base-2",
      admittedAtMs: 2000,
      updatedAtMs: 2000,
    });
    const current = await slots.getSlot("o", "r", "main");
    expect(current?.generation).not.toBe(gen1);
    const stale = await releaseStrictSlotForTerminalJob({
      slots,
      owner: "o",
      repo: "r",
      prNumber: 100,
      headSha: "head-100",
      baseSha: "base-2",
      reason: "strict refresh: not behind",
      expectedGeneration: gen1,
      nowMs: 3000,
    });
    expect(stale).toBe(false);
    expect((await slots.getSlot("o", "r", "main"))?.prNumber).toBe(100);
    // The current generation can still release.
    const fresh = await releaseStrictSlotForTerminalJob({
      slots,
      owner: "o",
      repo: "r",
      prNumber: 100,
      headSha: "head-100",
      baseSha: "base-2",
      reason: "strict refresh: not behind",
      expectedGeneration: current?.generation,
      nowMs: 3000,
    });
    expect(fresh).toBe(true);
  });

  test("competing head releases but retryable keeps the slot", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 100,
      headSha: "head-100",
      baseSha: "base-2",
      admittedAtMs: 1000,
      updatedAtMs: 1000,
    });
    const gen = (await slots.getSlot("o", "r", "main"))?.generation ?? 1;
    const released = await settleStrictSlotForWorkerOutcome({
      slots,
      job: {
        owner: "o",
        repo: "r",
        prNumber: 100,
        headSha: "head-100",
        strictRefresh: true,
        mergeOnly: true,
        strictBaseSha: "base-2",
      },
      status: "skipped",
      reason: "strict refresh: competing head update",
      expectedGeneration: gen,
      nowMs: 2000,
    });
    expect(released).toBe(true);
    expect(await slots.getSlot("o", "r", "main")).toBeUndefined();
  });

  test("retryable skip with stale generation does not arm a retry", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 100,
      headSha: "head-100",
      baseSha: "base-2",
      admittedAtMs: 1000,
      updatedAtMs: 1000,
    });
    const stale = await settleStrictSlotForWorkerOutcome({
      slots,
      job: {
        owner: "o",
        repo: "r",
        prNumber: 100,
        headSha: "head-100",
        strictRefresh: true,
        mergeOnly: true,
        strictBaseSha: "base-2",
      },
      status: "skipped",
      reason: "strict refresh: branch writer busy; retry after writer finishes (claimed)",
      expectedGeneration: 9999,
      nowMs: 2000,
    });
    expect(stale).toBe(false);
    expect((await slots.getSlot("o", "r", "main"))?.retryMarker ?? null).toBeNull();
  });

  test("cancelled stale generation is ignored", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 100,
      headSha: "head-100",
      baseSha: "base-2",
      admittedAtMs: 1000,
      updatedAtMs: 1000,
    });
    const out = await settleStrictSlotForCancelledJob({
      slots,
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 100,
      headSha: "head-100",
      hasSuccessor: false,
      expectedGeneration: 9999,
      nowMs: 2000,
    });
    expect(out).toBe("ignored");
    expect((await slots.getSlot("o", "r", "main"))?.prNumber).toBe(100);
  });

  test("two strict merge-only jobs drain in order without a model", async () => {
    const home = await mkdtemp(join(tmpdir(), "jumi-pi-strict-two-home-"));
    const work = await mkdtemp(join(tmpdir(), "jumi-pi-strict-two-work-"));
    try {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(
        makeIssueJob({
          mode: "follow-up",
          prNumber: 100,
          headSha: "head-100",
          mergeOnly: true,
          strictRefresh: true,
          strictBaseSha: "base-2",
          delivery: "strict-100",
        })
      );
      await store.enqueueIssue(
        makeIssueJob({
          mode: "follow-up",
          prNumber: 101,
          headSha: "head-101",
          mergeOnly: true,
          strictRefresh: true,
          strictBaseSha: "base-2",
          delivery: "strict-101",
        })
      );
      const api = makeIssueApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: false,
        }),
      });
      let legacyCalls = 0;
      let piSessions = 0;
      const extras = {
        followUp: (async () => {
          legacyCalls += 1;
          return { status: "pushed", prNumber: 100 + legacyCalls - 1, htmlUrl: "https://example/pull/x" };
        }) as never,
        piDeployment: piDeployment() as never,
        piSeams: {
          sessionDepsFor: (async () => {
            piSessions += 1;
            throw new Error("pi session must not start for strict merge-only");
          }) as never,
        },
      };
      const config = makeWorkerConfig({ workdir: work, home, harnessMode: "pi" });
      expect(
        await processWorkerTick(store, config, api as unknown as IssueApi, "worker-1", extras, () => undefined)
      ).toBe("processed");
      expect(
        await processWorkerTick(store, config, api as unknown as IssueApi, "worker-1", extras, () => undefined)
      ).toBe("processed");
      expect(legacyCalls).toBe(2);
      expect(piSessions).toBe(0);
      // Both strict refreshes publish as succeeded ledger rows; the second
      // gets its turn without operator action.
      expect(await store.listInflight(10)).toHaveLength(0);
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(work, { recursive: true, force: true });
    }
  });

  test("strict merge-only already-current and conflict handoff stay off pi", async () => {
    const home = await mkdtemp(join(tmpdir(), "jumi-pi-strict-edge-home-"));
    const work = await mkdtemp(join(tmpdir(), "jumi-pi-strict-edge-work-"));
    try {
      for (const result of [
        { status: "no-changes" },
        { status: "skipped", reason: "stuck: cannot resolve conflicts" },
      ] as const) {
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(
          makeIssueJob({ mode: "follow-up", prNumber: 42, headSha: "abc123", mergeOnly: true, strictRefresh: true })
        );
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
        });
        let legacyCalls = 0;
        let piSessions = 0;
        const tick = await processWorkerTick(
          store,
          makeWorkerConfig({ workdir: work, home, harnessMode: "pi" }),
          api as unknown as IssueApi,
          "worker-1",
          {
            followUp: (async () => {
              legacyCalls += 1;
              return result;
            }) as never,
            piDeployment: piDeployment() as never,
            piSeams: {
              sessionDepsFor: (async () => {
                piSessions += 1;
                throw new Error("pi session must not start for strict merge-only edges");
              }) as never,
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(legacyCalls).toBe(1);
        expect(piSessions).toBe(0);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(work, { recursive: true, force: true });
    }
  });

  test("strict merge-only competing head via the tick releases the fenced slot", async () => {
    const home = await mkdtemp(join(tmpdir(), "jumi-pi-strict-comp-home-"));
    const work = await mkdtemp(join(tmpdir(), "jumi-pi-strict-comp-work-"));
    try {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(
        makeIssueJob({
          mode: "follow-up",
          prNumber: 100,
          headSha: "head-100",
          mergeOnly: true,
          strictRefresh: true,
          strictBaseSha: "base-2",
        })
      );
      await store.strictSlots.tryAdmit({
        owner: "kirmanak",
        repo: "demo",
        baseBranch: "main",
        prNumber: 100,
        headSha: "head-100",
        baseSha: "base-2",
        admittedAtMs: 1000,
        updatedAtMs: 1000,
      });
      const api = makeIssueApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: false,
        }),
      });
      let piSessions = 0;
      const tick = await processWorkerTick(
        store,
        makeWorkerConfig({ workdir: work, home, harnessMode: "pi" }),
        api as unknown as IssueApi,
        "worker-1",
        {
          followUp: (async () => ({ status: "skipped", reason: "strict refresh: competing head update" })) as never,
          piDeployment: piDeployment() as never,
          piSeams: {
            sessionDepsFor: (async () => {
              piSessions += 1;
              throw new Error("pi session must not start for a competing head");
            }) as never,
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(piSessions).toBe(0);
      expect(await store.strictSlots.getSlot("kirmanak", "demo", "main")).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(work, { recursive: true, force: true });
    }
  });

  test("strict merge-only failed publication stays off pi without stranding the slot", async () => {
    const home = await mkdtemp(join(tmpdir(), "jumi-pi-strict-fail-home-"));
    const work = await mkdtemp(join(tmpdir(), "jumi-pi-strict-fail-work-"));
    try {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(
        makeIssueJob({
          mode: "follow-up",
          prNumber: 100,
          headSha: "head-100",
          mergeOnly: true,
          strictRefresh: true,
          strictBaseSha: "base-2",
        })
      );
      await store.strictSlots.tryAdmit({
        owner: "kirmanak",
        repo: "demo",
        baseBranch: "main",
        prNumber: 100,
        headSha: "head-100",
        baseSha: "base-2",
        admittedAtMs: 1000,
        updatedAtMs: 1000,
      });
      const api = makeIssueApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: false,
        }),
      });
      let piSessions = 0;
      const tick = await processWorkerTick(
        store,
        makeWorkerConfig({ workdir: work, home, harnessMode: "pi" }),
        api as unknown as IssueApi,
        "worker-1",
        {
          followUp: (async () => {
            throw new Error("forge read-back failed for the published head");
          }) as never,
          piDeployment: piDeployment() as never,
          piSeams: {
            sessionDepsFor: (async () => {
              piSessions += 1;
              throw new Error("pi session must not start for a failed publication");
            }) as never,
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(piSessions).toBe(0);
      // A thrown publication keeps the lease outcome retryable: the slot stays
      // held for the next attempt instead of stranding or freeing early.
      expect((await store.strictSlots.getSlot("kirmanak", "demo", "main"))?.prNumber).toBe(100);
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(work, { recursive: true, force: true });
    }
  });

  test("denied strict outcomes do not push and keep the slot", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 100,
      headSha: "head-100",
      baseSha: "base-2",
      admittedAtMs: 1000,
      updatedAtMs: 1000,
    });
    for (const reason of [
      "strict refresh: not eligible",
      "strict refresh: strictness off",
      "strict refresh: left to author (ignore-conflicts)",
    ]) {
      const released = await settleStrictSlotForWorkerOutcome({
        slots: undefined as never,
        job: { owner: "o", repo: "r", prNumber: 100, headSha: "head-100", strictRefresh: true, mergeOnly: true },
        status: "skipped",
        reason,
        nowMs: 2000,
      });
      expect(released).toBe(false);
    }
    // pushed / no-changes never release the slot either.
    for (const status of ["pushed", "no-changes"] as const) {
      const released = await settleStrictSlotForWorkerOutcome({
        slots,
        job: {
          owner: "o",
          repo: "r",
          prNumber: 100,
          headSha: "head-100",
          strictRefresh: true,
          mergeOnly: true,
          strictBaseSha: "base-2",
        },
        status,
        nowMs: 2000,
      });
      expect(released).toBe(false);
    }
    expect((await slots.getSlot("o", "r", "main"))?.prNumber).toBe(100);
  });
});
