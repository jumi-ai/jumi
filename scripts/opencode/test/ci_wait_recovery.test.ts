import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CI_LOOKUP_BUDGET_MS, encodeCiAbsentWait, encodeCiPendingWait } from "../src/ci.ts";
import {
  ciWaitProbeIntervalAfter,
  encodeCiPendingProbeWait,
  encodeConflictProbeWait,
  parseCiPendingWaitTiming,
  recoverCiWaitPendingReviewsOnTick,
} from "../src/ci_wait_recovery.ts";
import type { ControlConfig } from "../src/control_config.ts";
import { resetDispatchMetricsForTests, runDispatchTick } from "../src/dispatch.ts";
import {
  attachGithubRateLimitInfo,
  githubRateLimitInfoFromParts,
  normalizeGithubRateLimitHeaders,
} from "../src/github_rate_limit.ts";
import type { Pull } from "../src/ports.ts";
import { encodeConflictWait } from "../src/review_conflict.ts";
import { enqueueReviewWithCiGate } from "../src/review_gate.ts";
import { MemoryReviewJobStore, ROUTER_WAIT_ERROR_SQL } from "../src/review_jobs.ts";
import { reclaimExpiredJobs } from "../src/server.ts";
import type { ReviewJob } from "../src/types.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { makeConfig, makeJob } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { createFakeK8s } from "./harness/k8s.ts";
import { withWorkspace } from "./harness/temp.ts";

const MINUTE = 60_000;
const FIVE_MIN = 5 * MINUTE;
const TEN_MIN = 10 * MINUTE;
const DAY = 24 * 60 * MINUTE;
const HEAD = "0123456789abcdef0123456789abcdef01234567";

function openPr(overrides: Record<string, unknown> = {}): Pull {
  return {
    number: 7,
    title: "Add feature",
    body: "body",
    state: "open",
    merged: false,
    merged_at: null,
    draft: false,
    mergeable: true,
    user: { login: "author" },
    head: {
      sha: HEAD,
      ref: "feature",
      repo: { full_name: "kirmanak/demo" },
    },
    base: { ref: "main", sha: "base" },
    html_url: "https://github.com/kirmanak/demo/pull/7",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides,
  } as unknown as Pull;
}

function callLog(api: ReturnType<typeof makeReviewApi>): string[] {
  return api.calls.map((call) => call.method);
}

function readCalls(api: ReturnType<typeof makeReviewApi>): string[] {
  return callLog(api).filter((method) =>
    [
      "getPR",
      "getRepo",
      "getRepoFile",
      "getBranch",
      "listCommitStatuses",
      "listCheckRuns",
      "listActionJobs",
      "getActionJobLogs",
    ].includes(method)
  );
}

function ciApi(overrides: Record<string, unknown> = {}) {
  return makeReviewApi({
    getPR: async () => openPr(),
    getRepo: async () => ({
      name: "demo",
      full_name: "kirmanak/demo",
      html_url: "https://github.com/kirmanak/demo",
      clone_url: "https://github.com/kirmanak/demo.git",
      default_branch: "main",
      owner: { login: "kirmanak" },
    }),
    getRepoFile: async () => ({ found: false }),
    getBranch: async () => ({ protected: false }),
    listCommitStatuses: async () => [{ id: 1, context: "build", state: "success" }],
    listCheckRuns: async () => [],
    listActionJobs: async () => [],
    ...overrides,
  } as never) as ReturnType<typeof makeReviewApi>;
}

async function parkPending(store: MemoryReviewJobStore, nowMs: number, jobOverrides: Partial<ReviewJob> = {}) {
  const job = makeJob({ headSha: HEAD, prNumber: 7, delivery: `d-${nowMs}`, ...jobOverrides });
  const gated = await enqueueReviewWithCiGate(store, job, {
    ciApi: ciApi({
      listCommitStatuses: async () => [{ id: 1, context: "build", state: "pending" }],
    }) as never,
    home: "/tmp",
    nowMs,
  });
  expect(gated.queued).toBe(true);
  const row = store.rows.find((r) => r.jobKey === gated.key)!;
  expect(row.state).toBe("queued");
  expect(row.error?.startsWith("ci-wait-pending:")).toBe(true);
  return row;
}

function probeState() {
  return { pendingWrites: new Map() };
}

describe("ci-wait-pending probe timing", () => {
  test("first probe at +5m then intervals double to the 30m cap", () => {
    expect(ciWaitProbeIntervalAfter(1)).toBe(10 * MINUTE);
    expect(ciWaitProbeIntervalAfter(2)).toBe(20 * MINUTE);
    expect(ciWaitProbeIntervalAfter(3)).toBe(30 * MINUTE);
    expect(ciWaitProbeIntervalAfter(8)).toBe(30 * MINUTE);
  });

  test("marker persists first seen, probe count and next due", () => {
    const firstSeen = 1_000_000;
    const next = firstSeen + FIVE_MIN;
    const marker = encodeCiPendingProbeWait(firstSeen, 0, next);
    expect(parseCiPendingWaitTiming(marker)).toEqual({ firstSeenMs: firstSeen, probesDone: 0, nextProbeAtMs: next });
    expect(parseCiPendingWaitTiming(encodeCiPendingWait(firstSeen))).toEqual({
      firstSeenMs: firstSeen,
      probesDone: 0,
      nextProbeAtMs: firstSeen + FIVE_MIN,
    });
    expect(parseCiPendingWaitTiming("ci-wait-absent:1")).toBeUndefined();
    const conflictTimed = encodeConflictProbeWait(firstSeen, 2, next);
    expect(conflictTimed.startsWith("conflict-wait:")).toBe(true);
    expect(parseCiPendingWaitTiming(conflictTimed)).toEqual({
      firstSeenMs: firstSeen,
      probesDone: 2,
      nextProbeAtMs: next,
    });
    expect(parseCiPendingWaitTiming(encodeConflictWait(firstSeen))).toEqual({
      firstSeenMs: firstSeen,
      probesDone: 0,
      nextProbeAtMs: firstSeen + FIVE_MIN,
    });
    expect(ROUTER_WAIT_ERROR_SQL).toContain("ci-wait-pending:%");
  });
});

describe("ci-wait recovery probe", () => {
  test("zero early reads before first seen +5m and no early Job", async () => {
    resetDispatchMetricsForTests();
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await parkPending(store, now);
    const api = ciApi();
    const state = probeState();
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN - 1,
      probeState: state,
    });
    expect(result.probed).toBe(0);
    expect(readCalls(api)).toEqual([]);
    expect(await store.peekRunnable(["review"], 10, new Date(now + FIVE_MIN - 1))).toEqual([]);
  });

  test("failed PR discovery keeps the row parked and reschedules with persisted timing", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    const seeded = await parkPending(store, now);
    const originalFallback = seeded.leasedUntil!;
    const api = ciApi({
      getPR: async () => {
        throw new Error("GitHub API GET → 404: not found");
      },
    });
    const state = probeState();
    const first = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: state,
    });
    expect(first.probed).toBe(1);
    expect(first.promoted).toBe(0);
    const row = store.rows[0]!;
    expect(row.state).toBe("queued");
    expect(row.leasedUntil).toBe(originalFallback);
    const timing = parseCiPendingWaitTiming(row.error)!;
    expect(timing.probesDone).toBe(1);
    expect(timing.nextProbeAtMs).toBe(now + FIVE_MIN + 10 * MINUTE);
    expect(store.rows).toHaveLength(1);
  });

  test("restart recovers the original runnable row on green without a push", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    const seeded = await parkPending(store, now);
    const api = ciApi();
    // Simulated restart after downtime: fresh probe state, same persisted
    // ledger row; the row was parked on pending CI and is now green.
    const restarted = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    expect(restarted.promoted).toBe(1);
    const row = store.rows[0]!;
    expect(row.id).toBe(seeded.id);
    expect(row.state).toBe("queued");
    expect(row.error).toBeNull();
    expect(row.leasedUntil).toBeNull();
    expect(store.rows).toHaveLength(1);
    expect((await store.peekRunnable(["review"], 10, new Date(now + FIVE_MIN))).map((r) => r.id)).toEqual([seeded.id]);
  });

  test("pending webhook replay preserves persisted probe timing and original fallback", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    const seeded = await parkPending(store, now);
    const originalFallback = seeded.leasedUntil!;
    await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: ciApi({ listCommitStatuses: async () => [{ id: 1, context: "build", state: "pending" }] }) as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    const marker = encodeCiPendingProbeWait(now, 1, now + FIVE_MIN + TEN_MIN);
    expect(store.rows[0]?.error).toBe(marker);
    expect(store.rows[0]?.leasedUntil).toBe(originalFallback);

    // A duplicate/replayed pending webhook (or ready_for_review) in a later
    // router tick must not reset the schedule or extend the 24h fallback.
    const replay = await store.enqueue(makeJob({ headSha: HEAD, prNumber: 7, delivery: "replay" }), {
      waitUntilMs: now + 2 * DAY,
      waitMarker: encodeCiPendingWait(now + FIVE_MIN),
      nowMs: now + FIVE_MIN + 30_000,
    });
    expect(replay.queued).toBe(false);
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]?.error).toBe(marker);
    expect(store.rows[0]?.leasedUntil).toBe(originalFallback);
  });

  test("pending stays parked and doubles the interval with zero early reads", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await parkPending(store, now);
    const api = ciApi({ listCommitStatuses: async () => [{ id: 1, context: "build", state: "pending" }] });
    const state = probeState();
    await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: state,
    });
    const row = store.rows[0]!;
    const timing = parseCiPendingWaitTiming(row.error)!;
    expect(timing.probesDone).toBe(1);
    expect(timing.nextProbeAtMs).toBe(now + FIVE_MIN + 10 * MINUTE);
    expect(row.leasedUntil).toBe(now + DAY);
    const before = readCalls(api).length;
    const early = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN + 10 * MINUTE - 1,
      probeState: state,
    });
    expect(early.probed).toBe(0);
    expect(readCalls(api).length).toBe(before);
    expect(await store.peekRunnable(["review"], 10, new Date(now + FIVE_MIN + 10 * MINUTE - 1))).toEqual([]);
  });

  test("green after one empty source promotes, excluding Jumi's review", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await parkPending(store, now);
    const api = ciApi({
      listCommitStatuses: async () => [{ id: 1, context: "jumi/opencode-review", state: "pending" }],
      listCheckRuns: async () => [{ id: 2, context: "checks", state: "success" }],
    });
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    expect(result.promoted).toBe(1);
    expect(store.rows[0]?.error).toBeNull();
    expect(store.rows[0]?.leasedUntil).toBeNull();
  });

  test("settled red clears the wait for ordinary Job handling", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await parkPending(store, now);
    const api = ciApi({
      listCommitStatuses: async () => [{ id: 1, context: "build", state: "failure" }],
      listActionJobs: async () => [
        { id: 9, name: "build", head_sha: HEAD, status: "completed", conclusion: "failure" },
      ],
      getActionJobLogs: async () => "##[error]boom\n",
    });
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    expect(result.promoted).toBe(1);
    expect(store.rows[0]?.error).toBeNull();
  });

  test("settled red promotes when a failed check run's log download throws", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await parkPending(store, now);
    const api = ciApi({
      listCommitStatuses: async () => [],
      listCheckRuns: async () => [{ id: 55, context: "codecov/patch", state: "failure", jobId: 55 }],
      listActionJobs: async () => [],
      getActionJobLogs: async () => {
        throw new Error("Must have admin rights to Repository");
      },
    });
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    expect(result.promoted).toBe(1);
    expect(store.rows[0]?.error).toBeNull();
    expect(store.rows[0]?.leasedUntil).toBeNull();
  });

  test("settled red promotes when the failure-detail job read throws", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await parkPending(store, now);
    const api = ciApi({
      listCommitStatuses: async () => [{ id: 1, context: "build", state: "failure" }],
      listCheckRuns: async () => [],
      listActionJobs: async (_owner: string, _repo: string, opts?: { status?: string }) => {
        if (opts?.status === "failure") throw new Error("502 bad gateway");
        return [];
      },
    });
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    expect(result.promoted).toBe(1);
    expect(store.rows[0]?.error).toBeNull();
  });

  test("complete absence enters ci-wait-absent for ten minutes capped by original fallback", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await parkPending(store, now);
    const api = ciApi({
      listCommitStatuses: async () => [],
      listCheckRuns: async () => [],
      listActionJobs: async () => [],
    });
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    expect(result.absent).toBe(1);
    const row = store.rows[0]!;
    expect(row.error).toBe(encodeCiAbsentWait(now + FIVE_MIN));
    expect(row.leasedUntil).toBe(now + FIVE_MIN + TEN_MIN);
    expect(await store.peekRunnable(["review"], 10, new Date(now + FIVE_MIN + TEN_MIN - 1))).toEqual([]);
  });

  test("absence wait is capped by the original fallback", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: HEAD, prNumber: 7 }), {
      waitUntilMs: now + 2 * MINUTE,
      waitMarker: encodeCiPendingWait(now - 30 * MINUTE),
      nowMs: now,
    });
    const api = ciApi({
      listCommitStatuses: async () => [],
      listCheckRuns: async () => [],
      listActionJobs: async () => [],
    });
    await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now,
      probeState: probeState(),
    });
    const row = store.rows[0]!;
    expect(row.error).toBe(encodeCiAbsentWait(now));
    expect(row.leasedUntil).toBe(now + 2 * MINUTE);
  });

  test("pending required context does not take the absent wait", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await parkPending(store, now);
    const api = ciApi({
      getBranch: async () => ({ enableStatusCheck: true, requiredContexts: ["build"] }),
      listCommitStatuses: async () => [],
      listCheckRuns: async () => [],
      listActionJobs: async () => [],
    });
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    expect(result.absent).toBe(0);
    const row = store.rows[0]!;
    expect(row.error?.startsWith("ci-wait-pending:")).toBe(true);
    expect(parseCiPendingWaitTiming(row.error)?.probesDone).toBe(1);
  });

  test("confirmed wait=none clears the wait", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await parkPending(store, now);
    const api = ciApi({
      getRepoFile: async () => ({ found: true, content: "ci_gate:\n  wait: none\n" }),
      listCommitStatuses: async () => [{ id: 1, context: "build", state: "pending" }],
    });
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    expect(result.promoted).toBe(1);
    expect(store.rows[0]?.error).toBeNull();
  });

  test("file-only API without getRepo applies repository policy at the PR base ref", async () => {
    const cases = [
      {
        policy: "mode: off\n",
        settled: 1,
        promoted: 0,
        state: "skipped",
        reason: "repository mode is off",
      },
      {
        policy: "ci_gate:\n  wait: none\n",
        settled: 0,
        promoted: 1,
        state: "queued",
        reason: null,
      },
    ] as const;
    for (const [index, item] of cases.entries()) {
      const now = 1_700_000_000_000 + index * DAY;
      const store = new MemoryReviewJobStore();
      await parkPending(store, now);
      const api = ciApi({
        getRepoFile: async (_owner: string, repo: string) =>
          repo === "demo" ? { found: true, content: item.policy } : { found: false },
      });
      delete (api as unknown as Record<string, unknown>).getRepo;
      const result = await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: now + FIVE_MIN,
        probeState: probeState(),
      });
      expect(result.deferred).toBe(0);
      expect(result.settled).toBe(item.settled);
      expect(result.promoted).toBe(item.promoted);
      const row = store.rows[0]!;
      expect(row.state).toBe(item.state);
      if (item.reason) expect(row.resultReason).toBe(item.reason);
      else expect(row.error).toBeNull();
      expect(api.calls.filter((call) => call.method === "getRepoFile").map((call) => call.args)).toEqual([
        ["kirmanak", "demo", ".jumi.yml", "main"],
      ]);
    }
  });

  test("missing decisive PR fields defer without promotion or retirement", async () => {
    const cases: unknown[] = [
      openPr({ merged: undefined }),
      openPr({ head: { sha: HEAD, repo: null } }),
      openPr({ head: { sha: HEAD, ref: "feature", repo: { full_name: "" } } }),
      openPr({ base: null }),
      openPr({ title: undefined }),
      openPr({ draft: "yes" }),
      openPr({ state: undefined }),
    ];
    for (const [index, pr] of cases.entries()) {
      const now = 1_700_000_000_000 + index * DAY;
      const store = new MemoryReviewJobStore();
      await parkPending(store, now);
      const api = ciApi({ getPR: async () => pr });
      const result = await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: now + FIVE_MIN,
        probeState: probeState(),
      });
      expect(result.promoted).toBe(0);
      expect(result.settled).toBe(0);
      expect(store.rows[0]?.state).toBe("queued");
      expect(store.rows[0]?.error?.startsWith("ci-wait-pending:")).toBe(true);
      expect(store.rows[0]?.leasedUntil).toBe(now + DAY);
    }
  });

  test("returned CI partial failures and malformed evidence defer", async () => {
    const scenarios = [
      ciApi({ listCommitStatuses: async () => undefined }),
      ciApi({ listCommitStatuses: async () => [{ id: 1, context: "build" }] }),
      ciApi({ listCheckRuns: async () => [{ id: 2, context: "", state: "success" }] }),
      ciApi({
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: HEAD, status: "completed" }],
      }),
      ciApi({
        listCommitStatuses: async () => [{ id: 1, context: "build", state: "success" }],
        listActionJobs: async () => {
          throw new Error("500 boom");
        },
      }),
    ];
    for (const [index, api] of scenarios.entries()) {
      const now = 1_700_000_000_000 + index * DAY;
      const store = new MemoryReviewJobStore();
      await parkPending(store, now);
      const result = await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: now + FIVE_MIN,
        probeState: probeState(),
      });
      expect(result.promoted).toBe(0);
      expect(result.absent).toBe(0);
      expect(result.settled).toBe(0);
      expect(store.rows[0]?.state).toBe("queued");
      expect(store.rows[0]?.error?.startsWith("ci-wait-pending:")).toBe(true);
    }
  });

  test("closed, merged and head-changed PRs settle without publication", async () => {
    const cases: Array<{ pr: Pull; reason: string; state: "cancelled" | "skipped" }> = [
      { pr: openPr({ state: "closed" }), reason: "PR is closed", state: "cancelled" },
      { pr: openPr({ merged: true }), reason: "PR is already merged", state: "cancelled" },
      {
        pr: openPr({ merged: false, merged_at: "2026-01-01T00:00:00Z" }),
        reason: "PR is already merged",
        state: "cancelled",
      },
      {
        pr: openPr({ head: { sha: "f".repeat(40), ref: "feature", repo: { full_name: "kirmanak/demo" } } }),
        reason: `PR head changed from ${HEAD} to ${"f".repeat(40)}`,
        state: "cancelled",
      },
    ];
    for (const [index, item] of cases.entries()) {
      const now = 1_700_000_000_000 + index * DAY;
      const store = new MemoryReviewJobStore();
      await parkPending(store, now);
      const api = ciApi({ getPR: async () => item.pr });
      const result = await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: now + FIVE_MIN,
        probeState: probeState(),
      });
      expect(result.settled).toBe(1);
      expect(store.rows[0]?.state).toBe(item.state);
      expect(store.rows[0]?.resultReason).toBe(item.reason);
      expect(callLog(api)).not.toContain("createCommitStatus");
      expect(callLog(api)).not.toContain("createIssueComment");
      expect(callLog(api)).not.toContain("updateIssueComment");
      expect(callLog(api)).not.toContain("listCommitStatuses");
    }
  });

  test("unreadable repository settings with owner fallback defer without settling or promoting", async () => {
    const base = 1_700_000_000_000;
    const cases = [
      { pr: openPr(), owner: "mode: off\n" },
      { pr: openPr({ draft: true }), owner: "review_drafts: false\n" },
    ];
    for (const [index, item] of cases.entries()) {
      const now = base + index * DAY;
      const store = new MemoryReviewJobStore();
      await parkPending(store, now);
      const api = ciApi({
        getPR: async () => item.pr,
        getRepoFile: async (_owner: string, repo: string) => {
          if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: item.owner };
          throw new Error("GitHub API GET → 500: boom");
        },
      });
      const result = await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: now + FIVE_MIN,
        probeState: probeState(),
      });
      expect(result.settled).toBe(0);
      expect(result.promoted).toBe(0);
      expect(result.deferred).toBe(1);
      const row = store.rows[0]!;
      expect(row.state).toBe("queued");
      expect(row.error?.startsWith("ci-wait-pending:")).toBe(true);
      expect(parseCiPendingWaitTiming(row.error)?.probesDone).toBe(1);
      expect(row.leasedUntil).toBe(now + DAY);
    }
  });

  test("invalid owner settings behind an unreadable repository file settle mode-off instead of deferring", async () => {
    // The invalid load from the unreadable-repository branch carries the
    // strict-only marker, but ci_wait_recovery is a non-strict caller:
    // the documented invalid treatment (mode off, settle skipped) must
    // win over the unreadable deferral, unlike the valid owner fallback
    // above which defers. Before the marker split this parked the row
    // until the 24h fallback on every tick.
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await parkPending(store, now);
    const api = ciApi({
      getPR: async () => openPr(),
      getRepoFile: async (_owner: string, repo: string) => {
        if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: "mode: bogus\n" };
        throw new Error("GitHub API GET → 503: boom");
      },
    });
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    expect(result.settled).toBe(1);
    expect(result.deferred).toBe(0);
    const row = store.rows[0]!;
    expect(row.state).toBe("skipped");
    expect(row.resultReason).toBe("repository mode is off");
  });

  test("rate-limited repository and owner settings defer honoring the GitHub reset delay", async () => {
    const base = 1_700_000_000_000;
    const scenarios = ["repository", "owner"] as const;
    for (const [index, scenario] of scenarios.entries()) {
      const now = base + index * DAY;
      const probeAt = now + FIVE_MIN;
      const rateErr = attachGithubRateLimitInfo(
        new Error("GitHub API GET → 403 : API rate limit exceeded"),
        githubRateLimitInfoFromParts({
          status: 403,
          headers: normalizeGithubRateLimitHeaders(
            new Headers({
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(Math.floor((probeAt + 7 * MINUTE) / 1000)),
            })
          ),
          body: "API rate limit exceeded",
          nowMs: probeAt,
        })
      );
      const store = new MemoryReviewJobStore();
      await parkPending(store, now);
      const api = ciApi({
        getRepoFile: async (_owner: string, repo: string) => {
          if (scenario === "repository") {
            if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: "mode: off\n" };
            throw rateErr;
          }
          if (repo === ".jumi") throw rateErr;
          return { found: false };
        },
      });
      const result = await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: probeAt,
        probeState: probeState(),
      });
      expect(result.settled).toBe(0);
      expect(result.promoted).toBe(0);
      expect(result.deferred).toBe(1);
      const row = store.rows[0]!;
      expect(row.state).toBe("queued");
      expect(row.leasedUntil).toBe(now + DAY);
      const timing = parseCiPendingWaitTiming(row.error)!;
      expect(timing.nextProbeAtMs).toBe(probeAt + 7 * MINUTE);
    }
  });

  test("draft, WIP title and repository mode off settle as skipped", async () => {
    const cases = [
      { pr: openPr({ draft: true }), policy: { found: false }, reason: "draft or WIP pull request" },
      { pr: openPr({ title: "WIP: thing" }), policy: { found: false }, reason: "draft or WIP pull request" },
      { pr: openPr({ title: "wip thing" }), policy: { found: false }, reason: "PR title disables review" },
      {
        pr: openPr({ draft: true }),
        policy: { found: true, content: "review_drafts: true\n" },
        reason: null,
      },
      {
        pr: openPr(),
        policy: { found: true, content: "mode: off\n" },
        reason: "repository mode is off",
      },
    ];
    for (const [index, item] of cases.entries()) {
      const now = 1_700_000_000_000 + index * DAY;
      const store = new MemoryReviewJobStore();
      await parkPending(store, now);
      const api = ciApi({
        getPR: async () => item.pr,
        getRepoFile: async (_owner: string, repo: string) =>
          repo === ".jumi" || repo === "jumi-config" ? { found: false } : item.policy,
      });
      const result = await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: now + FIVE_MIN,
        probeState: probeState(),
      });
      const row = store.rows[0]!;
      if (item.reason) {
        expect(result.settled).toBe(1);
        expect(row.state).toBe("skipped");
        expect(row.resultReason).toBe(item.reason);
      } else {
        expect(result.promoted).toBe(1);
        expect(row.error).toBeNull();
      }
    }
  });

  test("admitted forks promote for ordinary Job-side permission checks", async () => {
    const now = 1_700_000_000_000;
    const forkPr = openPr({
      head: { sha: HEAD, ref: "feature", repo: { full_name: "fork/demo" } },
    });
    const store = new MemoryReviewJobStore();
    await parkPending(store, now);
    const api = ciApi({ getPR: async () => forkPr });
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
      repositoryPolicy: { allowedOrgs: ["kirmanak"], allowedRepos: [], deniedRepos: [] },
    });
    expect(result.promoted).toBe(1);
    expect(store.rows[0]?.error).toBeNull();
    expect(callLog(api)).not.toContain("getCollaboratorPermission");
  });

  test("mergeable false keeps conflict deferral without promotion", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    const seeded = await parkPending(store, now);
    const api = ciApi({ getPR: async () => openPr({ mergeable: false }) });
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    expect(result.conflicts).toBe(1);
    const row = store.rows[0]!;
    expect(row.error).toBe(encodeConflictProbeWait(now, 1, now + FIVE_MIN + TEN_MIN));
    expect(row.leasedUntil).toBe(seeded.leasedUntil!);
    expect(readCalls(api)).not.toContain("listCommitStatuses");
  });

  test("original fallback stops probing, leaves the row queued and runnable for the Job gate", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    const seeded = await parkPending(store, now);
    const api = ciApi();
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + DAY,
      probeState: probeState(),
    });
    expect(result.probed).toBe(0);
    expect(readCalls(api)).toEqual([]);
    expect(store.rows[0]?.error).toBe(seeded.error);
    expect((await store.peekRunnable(["review"], 10, new Date(now + DAY))).map((r) => r.id)).toEqual([seeded.id]);
  });

  test("limit errors defer and persist the retry not before the stated delay", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await parkPending(store, now);
    const rateErr = attachGithubRateLimitInfo(
      new Error("GitHub API GET → 403 : API rate limit exceeded"),
      githubRateLimitInfoFromParts({
        status: 403,
        headers: normalizeGithubRateLimitHeaders(
          new Headers({
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor((now + FIVE_MIN + 7 * MINUTE) / 1000)),
          })
        ),
        body: "API rate limit exceeded",
        nowMs: now + FIVE_MIN,
      })
    );
    const api = ciApi({
      getPR: async () => {
        throw rateErr;
      },
    });
    const state = probeState();
    const first = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: state,
    });
    expect(first.deferred).toBe(1);
    const timing = parseCiPendingWaitTiming(store.rows[0]?.error)!;
    expect(timing.nextProbeAtMs).toBe(now + FIVE_MIN + 7 * MINUTE);
    const before = readCalls(api).length;
    await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN + 6 * MINUTE,
      probeState: state,
    });
    expect(readCalls(api).length).toBe(before);
  });

  test("failed writes reread and retry with backoff without repeating forge reads", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    const seeded = await parkPending(store, now);
    const api = ciApi();
    const state = probeState();
    const originalApply = store.applyQueuedCiWaitChange.bind(store);
    let applyCalls = 0;
    store.applyQueuedCiWaitChange = async () => {
      applyCalls += 1;
      throw new Error("database unavailable");
    };
    const first = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: state,
    });
    expect(first.deferred).toBe(1);
    expect(store.rows[0]?.error?.startsWith("ci-wait-pending:")).toBe(true);
    expect(store.rows[0]?.leasedUntil).toBe(seeded.leasedUntil);
    expect(state.pendingWrites.has(seeded.id)).toBe(true);
    const readsAfterProbe = readCalls(api).length;
    store.applyQueuedCiWaitChange = originalApply;
    // Not yet due for backoff: no write and no forge read.
    await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN + 1_000,
      probeState: state,
    });
    expect(state.pendingWrites.has(seeded.id)).toBe(true);
    expect(readCalls(api).length).toBe(readsAfterProbe);
    // Backoff elapsed: retry applies without redoing forge reads.
    const retried = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN + 30_000,
      probeState: state,
    });
    expect(retried.writeRetries).toBe(1);
    expect(state.pendingWrites.has(seeded.id)).toBe(false);
    expect(store.rows[0]?.error).toBeNull();
    expect(store.rows[0]?.leasedUntil).toBeNull();
    expect(readCalls(api).length).toBe(readsAfterProbe);
    expect(applyCalls).toBe(1);
  });

  test("a racing webhook promotion, cancellation or another tick is never overwritten", async () => {
    for (const mode of ["webhook", "cancel", "tick"] as const) {
      const now = 1_700_000_000_000;
      const store = new MemoryReviewJobStore();
      const seeded = await parkPending(store, now);
      const api = ciApi({
        listCommitStatuses: async () => {
          if (mode === "webhook") {
            await store.enqueue(makeJob({ headSha: HEAD, prNumber: 7, delivery: "wake" }));
          } else if (mode === "cancel") {
            await store.cancelQueuedForPull("kirmanak", "demo", 7);
          } else {
            await store.applyQueuedCiWaitChange(seeded.id, seeded.error!, {
              action: "reschedule",
              marker: encodeCiPendingProbeWait(now, 1, now + 5 * MINUTE),
              nowMs: now + FIVE_MIN,
            });
          }
          return [{ id: 1, context: "build", state: "success" }];
        },
      });
      const result = await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: now + FIVE_MIN,
        probeState: probeState(),
      });
      expect(result.promoted).toBe(0);
      expect(store.rows).toHaveLength(1);
      const row = store.rows[0]!;
      if (mode === "webhook") {
        expect(row.error).toBeNull();
        expect(row.leasedUntil).toBeNull();
        expect(row.state).toBe("queued");
      } else if (mode === "cancel") {
        expect(row.state).toBe("cancelled");
      } else {
        expect(row.error).toBe(encodeCiPendingProbeWait(now, 1, now + 5 * MINUTE));
        expect(row.leasedUntil).toBe(seeded.leasedUntil);
      }
    }
  });

  test("zero early reads through the router reclaim tick and no early Job", async () => {
    resetDispatchMetricsForTests();
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await parkPending(store, now);
    const api = ciApi();
    await reclaimExpiredJobs(store, api as never, makeConfig({ forge: "github" }), () => undefined, {
      nowMs: now + FIVE_MIN - 1,
    });
    expect(readCalls(api)).toEqual([]);
    expect(await store.peekRunnable(["review"], 10, new Date(now + FIVE_MIN - 1))).toEqual([]);
  });

  test("at most one probe per minute per router and oldest due first", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: "older", prNumber: 7, delivery: "d-oldest" }), {
      waitUntilMs: now + DAY,
      waitMarker: encodeCiPendingWait(now - FIVE_MIN),
      nowMs: now - FIVE_MIN,
    });
    await store.enqueue(makeJob({ headSha: "newer", prNumber: 8, delivery: "d-newer" }), {
      waitUntilMs: now + DAY,
      waitMarker: encodeCiPendingWait(now - FIVE_MIN + 1_000),
      nowMs: now - FIVE_MIN + 1_000,
    });
    const api = ciApi({
      getPR: async (_owner: string, _repo: string, prNumber: number) =>
        openPr({
          number: prNumber,
          head: {
            sha: prNumber === 7 ? "older" : "newer",
            ref: "feature",
            repo: { full_name: "kirmanak/demo" },
          },
        }),
      listCommitStatuses: async () => [{ id: 1, context: "build", state: "pending" }],
    });
    const state = probeState();
    const first = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now,
      probeState: state,
    });
    expect(first.probed).toBe(1);
    const oldest = store.rows.find((r) => r.headSha === "older")!;
    const newer = store.rows.find((r) => r.headSha === "newer")!;
    expect(oldest.error?.startsWith("ci-wait-pending:")).toBe(true);
    expect(parseCiPendingWaitTiming(oldest.error)?.probesDone).toBe(1);
    expect(newer.error?.startsWith("ci-wait-pending:")).toBe(true);
    expect(parseCiPendingWaitTiming(newer.error)?.probesDone).toBe(0);
    const readsAfterFirst = readCalls(api).length;
    const sameMinute = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + 59_000,
      probeState: state,
    });
    expect(sameMinute.probed).toBe(0);
    expect(readCalls(api).length).toBe(readsAfterFirst);
    const nextMinute = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + MINUTE,
      probeState: state,
    });
    expect(nextMinute.probed).toBe(1);
    expect(parseCiPendingWaitTiming(store.rows.find((r) => r.headSha === "newer")?.error)?.probesDone).toBe(1);
  });

  test("unknown evidence stays parked past ten minutes and never becomes runnable early", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await parkPending(store, now);
    const api = ciApi({
      listActionJobs: async () => {
        throw new Error("500 partial");
      },
    });
    await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    expect(store.rows[0]?.leasedUntil).toBe(now + DAY);
    expect(await store.peekRunnable(["review"], 10, new Date(now + FIVE_MIN + TEN_MIN))).toEqual([]);
  });

  test("complete absence wait expires into dispatch at ten minutes", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await parkPending(store, now);
    const api = ciApi({
      listCommitStatuses: async () => [],
      listCheckRuns: async () => [],
      listActionJobs: async () => [],
    });
    await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    const row = store.rows[0]!;
    expect(row.error?.startsWith("ci-wait-absent:")).toBe(true);
    expect(row.leasedUntil).toBe(now + FIVE_MIN + TEN_MIN);
    expect(await store.peekRunnable(["review"], 10, new Date(now + FIVE_MIN + TEN_MIN))).toHaveLength(1);
  });

  test("existing absent waits, other wait types and terminal rows are untouched", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    const absentMarker = encodeCiAbsentWait(now);
    const conflictMarker = encodeConflictWait(now);
    await store.enqueue(makeJob({ headSha: "absent", prNumber: 1, delivery: "d1" }), {
      waitUntilMs: now + TEN_MIN,
      waitMarker: absentMarker,
      nowMs: now,
    });
    await store.enqueue(makeJob({ headSha: "conflict", prNumber: 2, delivery: "d2" }), {
      waitUntilMs: now + DAY,
      waitMarker: conflictMarker,
      nowMs: now,
    });
    const terminal = makeJob({ headSha: "terminal", prNumber: 3, delivery: "d3" });
    await store.enqueue(terminal);
    const leased = await store.lease("engine", 1000, new Date(now));
    await store.saveResult(leased!.id, "engine", { kind: "skip", reason: "done" });
    await store.markPublished(leased!.id, "engine", { state: "skipped", reason: "done" });
    const api = ciApi();
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    expect(result.probed).toBe(0);
    expect(readCalls(api)).toEqual([]);
    expect(store.rows.find((r) => r.headSha === "absent")?.error).toBe(absentMarker);
    expect(store.rows.find((r) => r.headSha === "conflict")?.error).toBe(conflictMarker);
    expect(store.rows.find((r) => r.headSha === "terminal")?.state).toBe("skipped");
  });

  test("router tick runs recovery for GitHub and Gitea without engine harness template", async () => {
    await withWorkspace(async (dir) => {
      const templateFile = join(dir, "worker.json");
      await writeFile(
        templateFile,
        JSON.stringify({
          spec: {
            template: {
              spec: { containers: [{ name: "job", image: "img", env: [{ name: "JUMI_HARNESS_MODE", value: "pi" }] }] },
            },
          },
        }),
        "utf8"
      );
      const now = 1_700_000_000_000;
      const giteaStore = new MemoryReviewJobStore();
      await parkPending(giteaStore, now);
      const giteaApi = ciApi();
      await reclaimExpiredJobs(giteaStore, giteaApi as never, makeConfig({ forge: "gitea" }), () => undefined, {
        nowMs: now + FIVE_MIN,
      });
      expect(giteaStore.rows[0]?.error).toBeNull();
      expect(giteaStore.rows[0]?.leasedUntil).toBeNull();
      expect(readCalls(giteaApi)).toContain("getPR");

      const githubStore = new MemoryReviewJobStore();
      await parkPending(githubStore, now);
      const githubApi = ciApi();
      await withEnv({ CONTROL_WORKER_JOB_TEMPLATE_FILE: templateFile }, async () => {
        await reclaimExpiredJobs(githubStore, githubApi as never, makeConfig({ forge: "github" }), () => undefined, {
          nowMs: now + FIVE_MIN,
        });
      });
      expect(githubStore.rows[0]?.error).toBeNull();
      expect(githubStore.rows[0]?.leasedUntil).toBeNull();
    });
  });

  test("dispatcher creates one Job for the recovered original row and none early", async () => {
    resetDispatchMetricsForTests();
    const now = 1_700_000_000_000;
    const dir = await mkdtemp(join(tmpdir(), "jumi-ci-wait-"));
    try {
      const templateFile = join(dir, "job.json");
      await writeFile(
        templateFile,
        JSON.stringify({
          apiVersion: "batch/v1",
          kind: "Job",
          metadata: { name: "placeholder" },
          spec: {
            backoffLimit: 0,
            template: {
              metadata: { labels: {} },
              spec: { restartPolicy: "Never", containers: [{ name: "job", image: "img", env: [] }] },
            },
          },
        }),
        "utf8"
      );
      const config: ControlConfig = {
        host: "127.0.0.1",
        port: 3000,
        home: "/data",
        role: "control",
        secretName: "codex-token",
        secretNamespace: "default",
        k8sApiUrl: "https://k8s.test",
        k8sTokenFile: "/nonexistent",
        k8sCaFile: "/nonexistent-ca.crt",
        pollMs: 60_000,
        databaseUrl: undefined,
        jobNamespace: "test-ns",
        jobStartupTimeoutMs: 10 * 60 * 1000,
        dispatchPollMs: 10_000,
        dispatchEngine: { enabled: true, maxJobs: 2, templateFile },
        dispatchWorker: { enabled: false },
      };
      const store = new MemoryReviewJobStore();
      const seeded = await parkPending(store, now);
      const fake = createFakeK8s();
      const early = await runDispatchTick(store, config, {
        fetchImpl: fake.fetchImpl,
        k8sToken: "t",
        logger: () => {},
        now: () => now + FIVE_MIN - 1,
      });
      expect(early[0]?.created ?? 0).toBe(0);
      await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: ciApi() as never,
        home: "/tmp",
        nowMs: now + FIVE_MIN,
        probeState: probeState(),
      });
      const after = await runDispatchTick(store, config, {
        fetchImpl: fake.fetchImpl,
        k8sToken: "t",
        logger: () => {},
        now: () => now + FIVE_MIN,
      });
      expect(after[0]?.created).toBe(1);
      const jobName = [...fake.jobs.keys()][0]!;
      expect(jobName).toContain(`-${seeded.id}-`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("existing inner inspection error can take the shorter absent wait at enqueue", async () => {
    await withWorkspace(async (home) => {
      const store = new MemoryReviewJobStore();
      const now = 1_700_000_000_000;
      const job = makeJob({ headSha: HEAD, prNumber: 7, delivery: "d-inner" });
      const api = ciApi({
        listCommitStatuses: async () => {
          throw new Error("statuses → 500");
        },
        listCheckRuns: async () => {
          throw new Error("checks → 500");
        },
        listActionJobs: async () => {
          throw new Error("jobs → 500");
        },
      });
      await enqueueReviewWithCiGate(store, job, { ciApi: api as never, home, nowMs: now });
      const row = store.rows[0]!;
      expect(row.error).toBe(encodeCiAbsentWait(now));
      expect(row.leasedUntil).toBe(now + CI_LOOKUP_BUDGET_MS);
    });
  });
});

describe("ci-wait recovery probe on Gitea", () => {
  test("green head CI is promoted to normal dispatch by the tick with no webhook", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    const seeded = await parkPending(store, now);
    const api = ciApi({
      listCommitStatuses: async () => [{ id: 1, context: "Plan / gate (pull_request)", status: "success" }],
    });
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      forgeKind: "gitea",
      repositoryPolicy: { allowedOrgs: ["kirmanak"], allowedRepos: [], deniedRepos: [] },
      probeState: probeState(),
    });
    expect(result.promoted).toBe(1);
    const row = store.rows[0]!;
    expect(row.id).toBe(seeded.id);
    expect(row.state).toBe("queued");
    expect(row.error).toBeNull();
    expect(row.leasedUntil).toBeNull();
    expect((await store.peekRunnable(["review"], 10, new Date(now + FIVE_MIN))).map((r) => r.id)).toEqual([seeded.id]);
  });

  test("pending CI keeps the wait and persists the next probe time", async () => {
    const now = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    await parkPending(store, now);
    const api = ciApi({
      listCommitStatuses: async () => [{ id: 1, context: "Plan / gate (pull_request)", status: "pending" }],
    });
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      forgeKind: "gitea",
      probeState: probeState(),
    });
    expect(result.deferred).toBe(1);
    const row = store.rows[0]!;
    expect(row.state).toBe("queued");
    expect(row.error?.startsWith("ci-wait-pending:")).toBe(true);
    const timing = parseCiPendingWaitTiming(row.error)!;
    expect(timing.probesDone).toBe(1);
    expect(timing.nextProbeAtMs).toBe(now + FIVE_MIN + TEN_MIN);
    expect(row.leasedUntil).toBe(now + DAY);
  });

  test("closed, merged and moved-head pulls settle without dispatch", async () => {
    const cases: Array<{ pr: Pull; reason: string }> = [
      { pr: openPr({ state: "closed" }), reason: "PR is closed" },
      { pr: openPr({ merged: true }), reason: "PR is already merged" },
      {
        pr: openPr({ head: { sha: "f".repeat(40), ref: "feature", repo: { full_name: "kirmanak/demo" } } }),
        reason: `PR head changed from ${HEAD} to ${"f".repeat(40)}`,
      },
    ];
    for (const [index, item] of cases.entries()) {
      const now = 1_700_000_000_000 + index * DAY;
      const store = new MemoryReviewJobStore();
      await parkPending(store, now);
      const api = ciApi({ getPR: async () => item.pr });
      const result = await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: now + FIVE_MIN,
        forgeKind: "gitea",
        probeState: probeState(),
      });
      expect(result.settled).toBe(1);
      expect(result.promoted).toBe(0);
      const row = store.rows[0]!;
      expect(row.state).toBe("cancelled");
      expect(row.resultReason).toBe(item.reason);
      expect(readCalls(api)).not.toContain("listCommitStatuses");
      expect(await store.peekRunnable(["review"], 10, new Date(now + FIVE_MIN))).toEqual([]);
    }
  });

  test("thrown read schedules the next probe without GitHub rate-limit back-off", async () => {
    const base = 1_700_000_000_000;
    const probeAt = base + FIVE_MIN;
    const errors = [
      new Error("Gitea API GET /repos/kirmanak/demo/pulls/7 → 500: boom"),
      attachGithubRateLimitInfo(
        new Error("GitHub API GET → 403 : API rate limit exceeded"),
        githubRateLimitInfoFromParts({
          status: 403,
          headers: normalizeGithubRateLimitHeaders(
            new Headers({
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(Math.floor((probeAt + 7 * MINUTE) / 1000)),
            })
          ),
          body: "API rate limit exceeded",
          nowMs: probeAt,
        })
      ),
    ];
    for (const [index, error] of errors.entries()) {
      const now = base + index * DAY;
      const store = new MemoryReviewJobStore();
      await parkPending(store, now);
      const api = ciApi({
        getPR: async () => {
          throw error;
        },
      });
      const result = await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: now + FIVE_MIN,
        forgeKind: "gitea",
        probeState: probeState(),
      });
      expect(result.probed).toBe(1);
      expect(result.promoted).toBe(0);
      const row = store.rows[0]!;
      expect(row.state).toBe("queued");
      const timing = parseCiPendingWaitTiming(row.error)!;
      expect(timing.probesDone).toBe(1);
      expect(timing.nextProbeAtMs).toBe(now + FIVE_MIN + TEN_MIN);
      expect(row.leasedUntil).toBe(now + DAY);
    }
  });

  test("repository admission denies or filters Gitea rows without dispatch", async () => {
    const policies = [
      { deniedRepos: ["kirmanak/demo"] },
      { allowedOrgs: ["someone-else"] },
      { allowedRepos: ["someone-else/demo"] },
    ];
    for (const [index, policy] of policies.entries()) {
      const now = 1_700_000_000_000 + index * DAY;
      const store = new MemoryReviewJobStore();
      await parkPending(store, now);
      const result = await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: ciApi() as never,
        home: "/tmp",
        nowMs: now + FIVE_MIN,
        forgeKind: "gitea",
        repositoryPolicy: { allowedOrgs: [], allowedRepos: [], deniedRepos: [], ...policy },
        probeState: probeState(),
      });
      expect(result.settled).toBe(1);
      expect(result.promoted).toBe(0);
      const row = store.rows[0]!;
      expect(row.state).toBe("skipped");
      expect(row.resultReason).toBe("repository not allowed");
      expect(await store.peekRunnable(["review"], 10, new Date(now + FIVE_MIN))).toEqual([]);
    }
  });
});
