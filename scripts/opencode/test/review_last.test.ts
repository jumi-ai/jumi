import { describe, expect, test } from "bun:test";
import { reviewLastAllowsAutomerge } from "../src/automerge.ts";
import { reviewLastTurnBlocked, reviewLastTurnCheck } from "../src/automerge_review_last.ts";
import type { Check, Pull } from "../src/ports.ts";
import { isReviewLastEnabled, parseRepoSettingsText } from "../src/repo_settings.ts";
import {
  recheckStrictRefreshEligibility,
  shouldEnqueueStrictRefreshForPR,
  shouldEnqueueStrictRefreshOnPush,
  shouldEnqueueStrictRefreshOnReviewGreen,
} from "../src/strict_refresh.ts";
import { MemoryStrictRefreshSlotStore } from "../src/strict_refresh_queue.ts";
import {
  classifyReviewLastYield,
  effectiveReviewLast,
  isReviewLastTurnHolder,
  isReviewLastYieldTerminal,
  resolveReviewLastEnabled,
  reviewLastWaitReason,
} from "../src/strict_refresh_review_last.ts";

function reviewCheck(state: string): Check {
  return { context: "jumi/opencode-review", state: state as Check["state"], status: state as Check["state"] };
}

function basePull(number: number, overrides: Partial<Pull> = {}): Pull {
  const issue = 1000 + number;
  return {
    number,
    title: `Fix ${number}`,
    body: `Fixes #${issue}`,
    state: "open",
    html_url: `https://github.com/o/r/pull/${number}`,
    user: { login: "jumi" },
    head: {
      ref: `jumi/issue-${issue}-fix`,
      sha: `head-${number}`,
      repo: { full_name: "o/r", clone_url: "https://github.com/o/r.git" },
    },
    base: { ref: "main", sha: "base-1" },
    merged: false,
    draft: false,
    autoMergeEnabled: true,
    mergeableState: "behind",
    created_at: new Date(Date.UTC(2026, 4, 23, 0, 0, number)).toISOString(),
    updated_at: new Date(Date.UTC(2026, 4, 23, 0, 0, number)).toISOString(),
    ...overrides,
  };
}

function pushPayload(after = "base-2") {
  return {
    ref: "refs/heads/main",
    before: "base-1",
    after,
    repository: { full_name: "o/r", default_branch: "main", clone_url: "https://github.com/o/r.git" },
    pusher: { login: "alice" },
    sender: { login: "alice" },
  } as never;
}

const githubPolicy = {
  giteaUrl: "https://github.com",
  allowedOrgs: ["o"],
  allowedRepos: [],
  botUsername: "jumi",
} as never;
const giteaPolicy = {
  giteaUrl: "https://gitea.example.test",
  allowedOrgs: ["o"],
  allowedRepos: [],
  botUsername: "jumi",
  forgeKind: "gitea",
} as never;

function giteaPushPayload(after = "base-2") {
  return {
    ref: "refs/heads/main",
    before: "base-1",
    after,
    repository: { full_name: "o/r", default_branch: "main", clone_url: "https://gitea.example.test/o/r.git" },
    pusher: { login: "alice" },
    sender: { login: "alice" },
  } as never;
}

function githubApi(opts: { pulls: Pull[]; statuses?: Record<string, Check[]> | "throw"; strict?: boolean | "throw" }) {
  const statuses = opts.statuses ?? {};
  return {
    listOpenPulls: async () => opts.pulls,
    getPR: async (_o: string, _r: string, index: number) => {
      const found = opts.pulls.find((pr) => pr.number === index);
      if (!found) throw new Error("unreadable");
      return found;
    },
    getBranch: async () => {
      if (opts.strict === "throw") throw new Error("boom");
      return { protected: true, strict: opts.strict ?? true, requiredContexts: ["ci"] };
    },
    listCommitStatuses: async (_o: string, _r: string, sha: string) => {
      if (statuses === "throw") throw new Error("status boom");
      return (statuses as Record<string, Check[]>)[sha] ?? [];
    },
    listCheckRuns: async () => [],
    getRepo: async () => ({ default_branch: "main" }),
    getRepoFile: async () => ({ found: false }),
  } as never;
}

function giteaApi(opts: { pulls: Pull[]; behind?: number; scheduled?: boolean }) {
  const { behind = 2, scheduled = true } = opts;
  return {
    capabilities: { kind: "gitea" },
    listOpenPulls: async () => opts.pulls,
    getPR: async (_o: string, _r: string, index: number) => {
      const found = opts.pulls.find((pr) => pr.number === index);
      if (!found) throw new Error("unreadable");
      return found;
    },
    getBranch: async () => ({ protected: true, strict: true }) as never,
    listIssueTimeline: async () =>
      scheduled ? [{ type: "pull_scheduled_merge" }] : [{ type: "pull_cancel_scheduled_merge" }],
    compareCommits: async () => ({ totalCommits: behind }),
    listCommitStatuses: async () => [],
    listCheckRuns: async () => [],
    getRepo: async () => ({ default_branch: "main" }),
    getRepoFile: async () => ({ found: false }),
  } as never;
}

describe("review-last setting", () => {
  test("off unless a valid file opts in; invalid/unreadable never authorize", async () => {
    expect(isReviewLastEnabled({ state: "missing" })).toBe(false);
    expect(isReviewLastEnabled({ state: "invalid", error: "boom" })).toBe(false);
    expect(resolveReviewLastEnabled).toBeDefined();
    // Default branch file read: true opts in.
    const on = await resolveReviewLastEnabled({
      api: {
        getRepo: async () => ({ default_branch: "main" }),
        getRepoFile: async () => ({ found: true, content: "review_last: true\n" }),
      } as never,
      owner: "o",
      repo: "r",
      defaultBranch: "main",
    });
    expect(on).toBe(true);
    // PR-head content is never consulted here: the caller passes the default
    // branch ref, and an unreadable file fails closed.
    const off = await resolveReviewLastEnabled({
      api: {
        getRepo: async () => ({ default_branch: "main" }),
        getRepoFile: async () => ({ found: false }),
      } as never,
      owner: "o",
      repo: "r",
      defaultBranch: "main",
    });
    expect(off).toBe(false);
    const unreadable = await resolveReviewLastEnabled({
      api: {
        getRepo: async () => ({ default_branch: "main" }),
        getRepoFile: async () => {
          throw new Error("boom");
        },
      } as never,
      owner: "o",
      repo: "r",
      defaultBranch: "main",
    });
    expect(unreadable).toBe(false);
  });
});

describe("review-last strict admission, github", () => {
  test("behind PR with no green old-head review is admitted only when review-last is on", async () => {
    const pulls = [basePull(100)];
    const api = githubApi({ pulls, statuses: {} });
    const off = await shouldEnqueueStrictRefreshOnPush(
      pushPayload(),
      githubPolicy,
      api,
      undefined,
      new MemoryStrictRefreshSlotStore(),
      1_000,
      undefined,
      false
    );
    expect(off.jobs).toHaveLength(0);
    const slots = new MemoryStrictRefreshSlotStore();
    const on = await shouldEnqueueStrictRefreshOnPush(
      pushPayload(),
      githubPolicy,
      api,
      undefined,
      slots,
      1_000,
      undefined,
      true
    );
    expect(on.jobs).toHaveLength(1);
    expect(on.jobs[0]?.prNumber).toBe(100);
    // Durable queue ownership: one active turn per repo+target, confirmed head.
    const held = await slots.getSlot("o", "r", "main");
    expect(held?.prNumber).toBe(100);
    expect(held?.headSha).toBe("head-100");
  });

  test("already-current PR earns a turn without a write in review-last mode", async () => {
    const current = basePull(101, { mergeableState: "clean" });
    const api = githubApi({ pulls: [current], statuses: {} });
    const slots = new MemoryStrictRefreshSlotStore();
    const { jobs } = await shouldEnqueueStrictRefreshOnPush(
      pushPayload(),
      githubPolicy,
      api,
      undefined,
      slots,
      1_000,
      undefined,
      true
    );
    expect(jobs).toHaveLength(1);
    // No behind/old-head merge: the job carries the current head/base evidence.
    expect(jobs[0]?.headSha).toBe("head-101");
    expect(jobs[0]?.strictBaseSha).toBe("base-2");
    // Worker recheck proceeds in review-last mode without a green verdict.
    const recheck = await recheckStrictRefreshEligibility({
      api: api as never,
      owner: "o",
      repo: "r",
      prNumber: 101,
      expectedHeadSha: "head-101",
      botUsername: "jumi",
      reviewLast: true,
    });
    expect(recheck.skipReason).toBeNull();
  });

  test("ordinary path preserved when off: pending review is not refreshed", async () => {
    const api = githubApi({ pulls: [basePull(102)], statuses: { "head-102": [reviewCheck("pending")] } });
    const { jobs } = await shouldEnqueueStrictRefreshOnPush(
      pushPayload(),
      githubPolicy,
      api,
      undefined,
      new MemoryStrictRefreshSlotStore(),
      1_000
    );
    expect(jobs).toHaveLength(0);
  });

  test("non-strict targets and no-automerge PRs keep the ordinary path", async () => {
    const offStrict = githubApi({ pulls: [basePull(103)], statuses: {}, strict: false });
    expect(
      (
        await shouldEnqueueStrictRefreshOnPush(
          pushPayload(),
          githubPolicy,
          offStrict,
          undefined,
          new MemoryStrictRefreshSlotStore(),
          1_000,
          undefined,
          true
        )
      ).jobs
    ).toHaveLength(0);
    const noAuto = githubApi({ pulls: [basePull(104, { autoMergeEnabled: false })], statuses: {} });
    expect(
      (
        await shouldEnqueueStrictRefreshOnPush(
          pushPayload(),
          githubPolicy,
          noAuto,
          undefined,
          new MemoryStrictRefreshSlotStore(),
          1_000,
          undefined,
          true
        )
      ).jobs
    ).toHaveLength(0);
  });

  test("two PRs: A holds the turn while B waits; release hands B the turn", async () => {
    const a = basePull(110);
    const b = basePull(111);
    const api = githubApi({ pulls: [a, b], statuses: {} });
    const slots = new MemoryStrictRefreshSlotStore();
    const first = await shouldEnqueueStrictRefreshOnPush(
      pushPayload(),
      githubPolicy,
      api,
      undefined,
      slots,
      1_000,
      undefined,
      true
    );
    expect(first.jobs[0]?.prNumber).toBe(110);
    // B's own activity cannot steal the turn while A holds it.
    const steal = await shouldEnqueueStrictRefreshForPR({
      pr: b,
      owner: "o",
      repo: "r",
      defaultBranch: "main",
      cloneUrl: "https://github.com/o/r.git",
      policy: githubPolicy,
      api: api as never,
      slots,
      nowMs: 2_000,
      reviewLast: true,
    });
    expect(steal).toBeNull();
    expect((await slots.getSlot("o", "r", "main"))?.prNumber).toBe(110);
    // A yields on blocking feedback: release with terminal evidence, then B is admitted.
    await slots.release("o", "r", "main", {
      terminal: { prNumber: 110, headSha: "head-110", baseSha: "base-2", reason: "blocked" },
      nowMs: 3_000,
    });
    const second = await shouldEnqueueStrictRefreshOnPush(
      pushPayload(),
      githubPolicy,
      api,
      undefined,
      slots,
      4_000,
      undefined,
      true
    );
    // Terminal evidence is per head+base: same base with a new head for A would
    // still be blocked, so B (oldest non-terminal) is admitted.
    expect(second.jobs[0]?.prNumber).toBe(111);
  });

  test("unknown readiness falls back without authorizing merge", async () => {
    // Unreadable protection: strict unknown fails closed, no slot, no job.
    const api = githubApi({ pulls: [basePull(112)], statuses: "throw", strict: "throw" });
    const slots = new MemoryStrictRefreshSlotStore();
    const { jobs } = await shouldEnqueueStrictRefreshOnPush(
      pushPayload(),
      githubPolicy,
      api,
      undefined,
      slots,
      1_000,
      undefined,
      true
    );
    expect(jobs).toHaveLength(0);
    expect(await slots.getSlot("o", "r", "main")).toBeUndefined();
    expect(reviewLastWaitReason("protection unreadable", 112)).toContain("112");
    expect(classifyReviewLastYield({ unknownReadiness: true })).toBe("unknown-readiness");
    // Fallback never authorizes merge: no holder, waiter cannot schedule.
    expect(reviewLastAllowsAutomerge({ slot: undefined, prNumber: 112, headSha: "head-112" })).toBe(false);
  });
});

describe("review-last strict admission, gitea", () => {
  test("behind PR with no green review is admitted on gitea when on", async () => {
    const pulls = [basePull(200)];
    const api = giteaApi({ pulls, behind: 2 });
    const off = await shouldEnqueueStrictRefreshOnPush(
      giteaPushPayload(),
      giteaPolicy,
      api,
      undefined,
      new MemoryStrictRefreshSlotStore(),
      1_000
    );
    expect(off.jobs).toHaveLength(0);
    const slots = new MemoryStrictRefreshSlotStore();
    const on = await shouldEnqueueStrictRefreshOnPush(
      giteaPushPayload(),
      giteaPolicy,
      api,
      undefined,
      slots,
      1_000,
      undefined,
      true
    );
    expect(on.jobs).toHaveLength(1);
    expect((await slots.getSlot("o", "r", "main"))?.prNumber).toBe(200);
  });

  test("already-current PR earns a turn on gitea in review-last mode", async () => {
    const pulls = [basePull(201)];
    const api = giteaApi({ pulls, behind: 0 });
    const slots = new MemoryStrictRefreshSlotStore();
    const { jobs } = await shouldEnqueueStrictRefreshOnPush(
      giteaPushPayload(),
      giteaPolicy,
      api,
      undefined,
      slots,
      1_000,
      undefined,
      true
    );
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.prNumber).toBe(201);
  });
});

describe("review-last turn fencing for automerge", () => {
  test("only the holder's reviewed current head may schedule", async () => {
    const slot = { prNumber: 110, headSha: "head-110", generation: 3 };
    expect(reviewLastAllowsAutomerge({ slot, prNumber: 110, headSha: "head-110" })).toBe(true);
    // Parked/fallback review for another PR authorizes nothing.
    expect(reviewLastAllowsAutomerge({ slot, prNumber: 111, headSha: "head-111" })).toBe(false);
    // A later head does not pass on old evidence.
    expect(reviewLastAllowsAutomerge({ slot, prNumber: 110, headSha: "head-110-new" })).toBe(false);
    // Duplicate/stale delivery fenced by generation.
    expect(isReviewLastTurnHolder(slot, 110, "head-110", 3)).toBe(true);
    expect(isReviewLastTurnHolder(slot, 110, "head-110", 4)).toBe(false);
    expect(isReviewLastTurnHolder(slot, 110, "HEAD-110")).toBe(true);
    expect(isReviewLastTurnHolder(undefined, 110, "head-110")).toBe(false);
  });

  test("delayed result for A authorizes neither merge nor release of B's turn", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.tryAdmit(
      {
        owner: "o",
        repo: "r",
        baseBranch: "main",
        prNumber: 110,
        headSha: "head-110",
        baseSha: "base-2",
        admittedAtMs: 1_000,
        updatedAtMs: 1_000,
      },
      null
    );
    const held = await slots.getSlot("o", "r", "main");
    // Handoff to B with the holder's generation fences A's late release.
    const moved = await slots.handoff("o", "r", "main", {
      expectedPrNumber: 110,
      expectedGeneration: held?.generation,
      expectedHeadSha: "head-110",
      next: {
        owner: "o",
        repo: "r",
        baseBranch: "main",
        prNumber: 111,
        headSha: "head-111",
        baseSha: "base-2",
        admittedAtMs: 2_000,
        updatedAtMs: 2_000,
      },
      nowMs: 2_000,
    });
    expect(moved).toBe(true);
    // A's stale release (old generation) must not clear B's turn.
    const stale = await slots.releaseIfHolder("o", "r", "main", 110, "head-110", {
      expectedGeneration: held?.generation,
    });
    // releaseIfHolder with the old generation matches the stored generation
    // only when generations align; B holds a newer generation so this is false.
    expect(stale).toBe(false);
    expect((await slots.getSlot("o", "r", "main"))?.prNumber).toBe(111);
    expect(
      reviewLastAllowsAutomerge({ slot: await slots.getSlot("o", "r", "main"), prNumber: 110, headSha: "head-110" })
    ).toBe(false);
    expect(
      reviewLastAllowsAutomerge({ slot: await slots.getSlot("o", "r", "main"), prNumber: 111, headSha: "head-111" })
    ).toBe(true);
  });

  test("yield reasons never monopolize the branch", () => {
    expect(classifyReviewLastYield({ failedCi: true })).toBe("failed-ci");
    expect(classifyReviewLastYield({ changesRequested: true })).toBe("changes-requested");
    expect(classifyReviewLastYield({ suggestionHold: true })).toBe("suggestion-hold");
    expect(classifyReviewLastYield({ humanAction: true })).toBe("human-action");
    expect(classifyReviewLastYield({ expired: true })).toBe("expired");
    expect(classifyReviewLastYield({ ineligible: true })).toBe("ineligible");
    expect(classifyReviewLastYield({ conflict: true })).toBe("conflict");
    expect(isReviewLastYieldTerminal("failed-ci")).toBe(true);
    expect(isReviewLastYieldTerminal("suggestion-hold")).toBe(false);
    expect(classifyReviewLastYield({})).toBeUndefined();
  });

  test("review-green wake admits a behind PR without green in review-last mode", async () => {
    const pulls = [basePull(120)];
    const api = {
      ...(githubApi({ pulls, statuses: {} }) as object),
      getBranchHeadSha: async () => "base-2",
    } as never;
    const slots = new MemoryStrictRefreshSlotStore();
    const woken = await shouldEnqueueStrictRefreshOnReviewGreen({
      owner: "o",
      repo: "r",
      prNumber: 120,
      headSha: "head-120",
      defaultBranch: "main",
      cloneUrl: "https://github.com/o/r.git",
      policy: githubPolicy,
      api: api as never,
      slots,
      nowMs: 1_000,
      reviewLast: true,
    });
    expect(woken.job?.prNumber).toBe(120);
    expect(woken.deferred).toBe(false);
  });
});

describe("review-last turn gate without a slot store", () => {
  test("fail-closed on strict targets, open on non-strict", async () => {
    const strictApi = { getBranch: async () => ({ strict: true }) } as never;
    const gate = {
      api: strictApi,
      slots: undefined,
      owner: "o",
      repo: "r",
      gateBranch: "main",
      prNumber: 110,
      headSha: "head-110",
    };
    expect(await reviewLastTurnCheck(gate)).toEqual({ applies: true, allowed: false });
    expect(await reviewLastTurnBlocked(gate)).toBe(true);
    const laxApi = { getBranch: async () => ({ strict: false }) } as never;
    expect(await reviewLastTurnCheck({ ...gate, api: laxApi })).toEqual({ applies: false, allowed: true });
    expect(await reviewLastTurnBlocked({ ...gate, api: laxApi })).toBe(false);
    let reads = 0;
    const countingApi = {
      getBranch: async () => {
        reads += 1;
        return { strict: true };
      },
    } as never;
    expect(await reviewLastTurnBlocked({ ...gate, api: countingApi, enabled: false })).toBe(false);
    expect(reads).toBe(0);
  });
});

describe("review-last generation fence and Pi gate", () => {
  test("a generation-less slot never proves an expected generation", () => {
    const slot = { prNumber: 100, headSha: "HEAD-100" };
    // Fail closed: unknown stored generation cannot authorize the turn.
    expect(isReviewLastTurnHolder(slot, 100, "head-100", 1)).toBe(false);
    expect(isReviewLastTurnHolder({ ...slot, generation: 1 }, 100, "head-100", 1)).toBe(true);
    expect(isReviewLastTurnHolder({ ...slot, generation: 2 }, 100, "head-100", 1)).toBe(false);
    // Without an expected generation the holder check still names PR+head.
    expect(isReviewLastTurnHolder(slot, 100, "head-100")).toBe(true);
  });

  test("Pi deployments resolve the opt-in to off in code", async () => {
    const pi = { JUMI_HARNESS_MODE: "pi" };
    const legacy = { JUMI_HARNESS_MODE: "" };
    const file = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async () => ({ found: true, content: "review_last: true\n" }),
    } as never;
    expect(await resolveReviewLastEnabled({ api: file, owner: "o", repo: "r", defaultBranch: "main", env: pi })).toBe(
      false
    );
    expect(
      await resolveReviewLastEnabled({ api: file, owner: "o", repo: "r", defaultBranch: "main", env: legacy })
    ).toBe(true);
    expect(await effectiveReviewLast(true, file, "o", "r", "main", undefined, pi)).toBe(false);
    expect(await effectiveReviewLast(true, file, "o", "r", "main", undefined, legacy)).toBe(true);
    const parsed = parseRepoSettingsText("review_last: true\n");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(isReviewLastEnabled({ state: "valid", ...parsed.settings }, pi)).toBe(false);
    expect(isReviewLastEnabled({ state: "valid", ...parsed.settings }, legacy)).toBe(true);
  });

  test("Pi admission keeps the ordinary path even when review-last is requested", async () => {
    const previous = process.env.JUMI_HARNESS_MODE;
    process.env.JUMI_HARNESS_MODE = "pi";
    try {
      const pulls = [basePull(110)];
      const api = githubApi({ pulls, statuses: {} });
      const slots = new MemoryStrictRefreshSlotStore();
      const { jobs } = await shouldEnqueueStrictRefreshOnPush(
        pushPayload(),
        githubPolicy,
        api,
        undefined,
        slots,
        1_000,
        undefined,
        true
      );
      expect(jobs).toHaveLength(0);
      expect(await slots.getSlot("o", "r", "main")).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.JUMI_HARNESS_MODE;
      else process.env.JUMI_HARNESS_MODE = previous;
    }
  });
});
