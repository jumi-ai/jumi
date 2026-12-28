import { describe, expect, test } from "bun:test";
import type { ServiceConfig } from "../src/config.ts";
import {
  attachGithubRateLimitInfo,
  githubRateLimitInfoFromParts,
  normalizeGithubRateLimitHeaders,
} from "../src/github_rate_limit.ts";
import { PUSH_CONFIRM_DELAY_MS } from "../src/push_confirm.ts";
import { drainPushConfirm } from "../src/push_confirm_drain.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { makeBranch, makeComment, makeConfig, makePR, makeRepo, makeUser } from "./fixtures.ts";

const recordedRepo = () => makeRepo({ name: "r", owner: makeUser({ login: "o" }) });

function prWithHead(sha: string, overrides: Record<string, unknown> = {}) {
  return makePR({
    user: makeUser({ login: "jumi" }),
    head: makeBranch({ ref: "branch", sha, repo: recordedRepo() }),
    title: "Jumi: fix the thing",
    body: "Fixes #12",
    ...overrides,
  });
}

function githubRateLimitError(resetAtMs: number, nowMs: number = resetAtMs - 20 * 60_000): Error {
  return attachGithubRateLimitInfo(
    new Error("GitHub API GET \u2192 403 : API rate limit exceeded"),
    githubRateLimitInfoFromParts({
      status: 403,
      headers: normalizeGithubRateLimitHeaders(
        new Headers({
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(resetAtMs / 1000)),
        })
      ),
      body: "API rate limit exceeded",
      nowMs,
    })
  );
}

function githubNonRateLimitError(resetAtMs: number, nowMs: number): Error {
  // Mirrors the GitHub client: every non-OK response carries parsed
  // x-ratelimit-* headers, including a 404 with remaining quota.
  return attachGithubRateLimitInfo(
    new Error("GitHub API GET \u2192 404 : Not Found"),
    githubRateLimitInfoFromParts({
      status: 404,
      headers: normalizeGithubRateLimitHeaders(
        new Headers({
          "x-ratelimit-remaining": "1",
          "x-ratelimit-reset": String(Math.floor(resetAtMs / 1000)),
        })
      ),
      body: "Not Found",
      nowMs,
    })
  );
}

function drainApi(prSha: string, overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const notes: string[] = [];
  const api = {
    getPR: async () => {
      calls.push("getPR");
      return prWithHead(prSha);
    },
    listCommitStatuses: async () => {
      calls.push("listCommitStatuses");
      return [];
    },
    listCheckRuns: async () => {
      calls.push("listCheckRuns");
      return [];
    },
    listActionJobs: async () => {
      calls.push("listActionJobs");
      return [];
    },
    getActionJobLogs: async () => "",
    findStickyIssueComment: async () => {
      calls.push("findStickyIssueComment");
      return undefined;
    },
    createIssueComment: async (_o: string, _r: string, _i: number, body: string) => {
      calls.push("createIssueComment");
      notes.push(body);
      return makeComment({ body });
    },
    updateIssueComment: async (_o: string, _r: string, id: number, body: string) => {
      calls.push("updateIssueComment");
      notes.push(body);
      return makeComment({ id, body });
    },
    getIssue: async () => {
      throw new Error("not used");
    },
    getRepoFile: async () => ({ found: false }),
    getRepo: async () => ({
      name: "demo",
      full_name: "o/r",
      html_url: "https://example.test/o/r",
      clone_url: "https://example.test/o/r.git",
      default_branch: "main",
      owner: { login: "o" },
    }),
    getCollaboratorPermission: async () => ({ permission: "write" }),
    ...overrides,
  };
  return { api, calls, notes };
}

function config(overrides: Partial<ServiceConfig> = {}): ServiceConfig {
  return makeConfig({ leaseMs: 60_000, allowedOrgs: ["o"], ...overrides });
}

describe("drainPushConfirm", () => {
  test("lost webhook with matching head starts review via CI gate", async () => {
    const store = new MemoryReviewJobStore();
    await store.pushConfirm.request("o", "r", 7, "sha-a", "branch", "sha-a", 1_000);
    const { api } = drainApi("sha-a");
    const summary = await drainPushConfirm(store, api as never, config(), () => undefined, 50, {
      nowMs: 1_000 + PUSH_CONFIRM_DELAY_MS,
    });
    expect(summary).toEqual({ claimed: 1, completed: 1, retried: 0, blocked: 0 });
    expect(await store.pushConfirm.claimDue("peek", 60_000, 10, 1_000 + PUSH_CONFIRM_DELAY_MS)).toEqual([]);
    const inflight = await store.listInflight(10);
    expect(inflight.length).toBe(1);
    expect(inflight[0]?.headSha).toBe("sha-a");
    expect(inflight[0]?.prNumber).toBe(7);
  });

  test("mismatch retries then reaches the board row after the budget", async () => {
    const store = new MemoryReviewJobStore();
    await store.pushConfirm.request("o", "r", 7, "sha-a", "branch", "sha-a", 1_000);
    const { api, notes } = drainApi("sha-other");
    let nowMs = 1_000 + PUSH_CONFIRM_DELAY_MS;
    let blocked = 0;
    for (let i = 0; i < 4; i++) {
      const summary = await drainPushConfirm(store, api as never, config(), () => undefined, 50, { nowMs });
      blocked = summary.blocked;
      nowMs += 2_000_000;
    }
    expect(blocked).toBe(1);
    const exhausted = await store.pushConfirm.listExhausted(10);
    expect(exhausted.length).toBe(1);
    expect(exhausted[0]?.expectedSha).toBe("sha-a");
    const sit = await store.sits.get("o", "r", 7);
    expect(sit?.reason).toBe("push-unregistered");
    expect(notes.join("\n")).toContain("forge did not register push sha-a");
  });

  test("late synchronize after the read-back does not double-queue", async () => {
    const store = new MemoryReviewJobStore();
    await store.pushConfirm.request("o", "r", 7, "sha-a", "branch", "sha-a", 1_000);
    const { api } = drainApi("sha-a");
    const first = await drainPushConfirm(store, api as never, config(), () => undefined, 50, {
      nowMs: 1_000 + PUSH_CONFIRM_DELAY_MS,
    });
    expect(first.completed).toBe(1);
    // The late synchronize enqueues the same head and dedupes against the
    // row the drain admitted.
    const second = await store.enqueue(
      {
        delivery: "late-synchronize",
        owner: "o",
        repo: "r",
        prNumber: 7,
        action: "synchronize",
        headSha: "sha-a",
        receivedAt: new Date().toISOString(),
      },
      { nowMs: 1_000 + PUSH_CONFIRM_DELAY_MS + 1 }
    );
    expect(second.queued).toBe(false);
  });

  test("503 on the PR read retries without counting as a mismatch", async () => {
    const store = new MemoryReviewJobStore();
    await store.pushConfirm.request("o", "r", 7, "sha-a", "branch", "sha-a", 1_000);
    let calls = 0;
    const { api } = drainApi("sha-a", {
      getPR: async () => {
        calls += 1;
        if (calls === 1) throw new Error("forge exploded → 503: Service Unavailable");
        return prWithHead("sha-a");
      },
    });
    const first = await drainPushConfirm(store, api as never, config(), () => undefined, 50, {
      nowMs: 1_000 + PUSH_CONFIRM_DELAY_MS,
    });
    expect(first.retried).toBe(1);
    expect(first.completed).toBe(0);
    expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
    const second = await drainPushConfirm(store, api as never, config(), () => undefined, 50, {
      nowMs: 1_000 + PUSH_CONFIRM_DELAY_MS + 200_000,
    });
    expect(second.completed).toBe(1);
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  test("four failed PR reads stay pending without warning, then recover", async () => {
    const store = new MemoryReviewJobStore();
    const base = 1_700_000_000_000;
    await store.pushConfirm.request("o", "r", 7, "sha-a", "branch", "cause-a", base);
    let failReads = true;
    let reads = 0;
    const { api } = drainApi("sha-a", {
      getPR: async () => {
        reads += 1;
        if (failReads) throw new Error("forge exploded \u2192 503: Service Unavailable");
        return prWithHead("sha-a");
      },
    });
    let nowMs = base + PUSH_CONFIRM_DELAY_MS;
    for (let i = 0; i < 5; i++) {
      const summary = await drainPushConfirm(store, api as never, config(), () => undefined, 50, { nowMs });
      expect(summary.retried).toBe(1);
      nowMs += 2_000_000;
    }
    expect(reads).toBe(5);
    expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
    expect(await store.sits.get("o", "r", 7)).toBeUndefined();
    failReads = false;
    const recovered = await drainPushConfirm(store, api as never, config(), () => undefined, 50, { nowMs });
    expect(recovered.completed).toBe(1);
    const inflight = await store.listInflight(10);
    expect(inflight).toHaveLength(1);
    expect(inflight[0]?.headSha).toBe("sha-a");
  });

  test("GitHub rate-limit reset floors the retry: no reads before reset and no warning", async () => {
    const store = new MemoryReviewJobStore();
    const base = 1_700_000_000_000;
    const due = base + PUSH_CONFIRM_DELAY_MS;
    const reset = due + 20 * 60_000;
    await store.pushConfirm.request("o", "r", 7, "sha-a", "branch", "cause-a", base);
    let limited = true;
    let reads = 0;
    const { api } = drainApi("sha-a", {
      getPR: async () => {
        reads += 1;
        if (limited) throw githubRateLimitError(reset);
        return prWithHead("sha-a");
      },
    });
    const cfg = config({ forge: "github" });
    const first = await drainPushConfirm(store, api as never, cfg, () => undefined, 50, { nowMs: due });
    expect(first.retried).toBe(1);
    expect(reads).toBe(1);
    const early = await drainPushConfirm(store, api as never, cfg, () => undefined, 50, {
      nowMs: due + 10 * 60_000,
    });
    expect(early.claimed).toBe(0);
    expect(reads).toBe(1);
    expect(await store.sits.get("o", "r", 7)).toBeUndefined();
    limited = false;
    const recovered = await drainPushConfirm(store, api as never, cfg, () => undefined, 50, { nowMs: reset });
    expect(recovered.completed).toBe(1);
    expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
    expect((await store.listInflight(10))[0]?.headSha).toBe("sha-a");
  });

  test("non-rate-limit GitHub error carrying x-ratelimit-reset keeps the standard backoff", async () => {
    const store = new MemoryReviewJobStore();
    const base = 1_700_000_000_000;
    const due = base + PUSH_CONFIRM_DELAY_MS;
    // Reset an hour out: past the 30-minute cap, so inheriting it would be
    // visible as no claim at the standard first backoff (60s).
    const reset = due + 60 * 60_000;
    await store.pushConfirm.request("o", "r", 7, "sha-a", "branch", "cause-a", base);
    let failReads = true;
    let reads = 0;
    const { api } = drainApi("sha-a", {
      getPR: async () => {
        reads += 1;
        if (failReads) throw githubNonRateLimitError(reset, due);
        return prWithHead("sha-a");
      },
    });
    const cfg = config({ forge: "github" });
    const first = await drainPushConfirm(store, api as never, cfg, () => undefined, 50, { nowMs: due });
    expect(first.retried).toBe(1);
    expect(reads).toBe(1);
    const early = await drainPushConfirm(store, api as never, cfg, () => undefined, 50, { nowMs: due + 59_000 });
    expect(early.claimed).toBe(0);
    expect(reads).toBe(1);
    failReads = false;
    const recovered = await drainPushConfirm(store, api as never, cfg, () => undefined, 50, {
      nowMs: due + 60_000,
    });
    expect(recovered.completed).toBe(1);
    // Recovery re-reads the PR (drain, classification and CI gate).
    expect(reads).toBeGreaterThan(1);
    expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
    expect(await store.sits.get("o", "r", 7)).toBeUndefined();
    expect((await store.listInflight(10))[0]?.headSha).toBe("sha-a");
  });

  test("a newer push during CI reads fences the stale outcome; the new head stays recoverable", async () => {
    const store = new MemoryReviewJobStore();
    const base = 1_700_000_000_000;
    const due = base + PUSH_CONFIRM_DELAY_MS;
    await store.pushConfirm.request("o", "r", 7, "sha-a", "branch", "cause-a", base);
    let currentSha = "sha-a";
    let bumped = false;
    const { api } = drainApi("sha-a", {
      getPR: async () => prWithHead(currentSha),
      listCommitStatuses: async () => {
        if (!bumped) {
          bumped = true;
          // The same caller pushes H2 while this drain is reading CI for H.
          await store.pushConfirm.request("o", "r", 7, "sha-b", "branch", "cause-b", due);
          currentSha = "sha-b";
        }
        return [];
      },
    });
    const first = await drainPushConfirm(store, api as never, config(), () => undefined, 50, { nowMs: due });
    // The stale H outcome admitted nothing (retried, fenced); the same
    // drain then claims the rearmed H2 obligation and admits only sha-b.
    expect(first).toEqual({ claimed: 2, completed: 1, retried: 1, blocked: 0 });
    expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
    expect(await store.sits.get("o", "r", 7)).toBeUndefined();
    const inflight = await store.listInflight(10);
    expect(inflight).toHaveLength(1);
    expect(inflight[0]?.headSha).toBe("sha-b");
  });

  test("newly excluded repository retires quietly with no review or warning", async () => {
    const store = new MemoryReviewJobStore();
    await store.pushConfirm.request("o", "r", 7, "sha-a", "branch", "cause-a", 1_000);
    const { api, notes } = drainApi("sha-a");
    const summary = await drainPushConfirm(store, api as never, config({ deniedRepos: ["o/r"] }), () => undefined, 50, {
      nowMs: 1_000 + PUSH_CONFIRM_DELAY_MS,
    });
    expect(summary.completed).toBe(1);
    expect(await store.listInflight(10)).toEqual([]);
    expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
    expect(await store.sits.get("o", "r", 7)).toBeUndefined();
    expect(notes).toEqual([]);
  });

  test("draft PR without opt-in retires quietly", async () => {
    const store = new MemoryReviewJobStore();
    await store.pushConfirm.request("o", "r", 7, "sha-a", "branch", "cause-a", 1_000);
    const { api } = drainApi("sha-a", { getPR: async () => prWithHead("sha-a", { draft: true }) });
    const summary = await drainPushConfirm(store, api as never, config(), () => undefined, 50, {
      nowMs: 1_000 + PUSH_CONFIRM_DELAY_MS,
    });
    expect(summary.completed).toBe(1);
    expect(await store.listInflight(10)).toEqual([]);
    expect(await store.sits.get("o", "r", 7)).toBeUndefined();
  });

  test("draft PR without opt-in retires quietly even when the head SHA differs", async () => {
    const store = new MemoryReviewJobStore();
    await store.pushConfirm.request("o", "r", 7, "sha-a", "branch", "cause-a", 1_000);
    const { api, notes } = drainApi("sha-other", {
      getPR: async () => prWithHead("sha-other", { draft: true }),
    });
    const summary = await drainPushConfirm(store, api as never, config(), () => undefined, 50, {
      nowMs: 1_000 + PUSH_CONFIRM_DELAY_MS,
    });
    expect(summary.completed).toBe(1);
    expect(await store.listInflight(10)).toEqual([]);
    expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
    expect(await store.sits.get("o", "r", 7)).toBeUndefined();
    expect(notes).toEqual([]);
  });

  test("repository mode off retires quietly even when the head SHA differs", async () => {
    const store = new MemoryReviewJobStore();
    await store.pushConfirm.request("o", "r", 7, "sha-a", "branch", "cause-a", 1_000);
    const { api, notes } = drainApi("sha-other", {
      getRepoFile: async (_owner: string, repo: string) =>
        repo === "r" ? { found: true, content: "mode: off\n" } : { found: false },
    });
    const summary = await drainPushConfirm(store, api as never, config(), () => undefined, 50, {
      nowMs: 1_000 + PUSH_CONFIRM_DELAY_MS,
    });
    expect(summary.completed).toBe(1);
    expect(await store.listInflight(10)).toEqual([]);
    expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
    expect(await store.sits.get("o", "r", 7)).toBeUndefined();
    expect(notes).toEqual([]);
  });

  test("unreadable eligibility with a differing head SHA spends no mismatch budget", async () => {
    const store = new MemoryReviewJobStore();
    const base = 1_700_000_000_000;
    await store.pushConfirm.request("o", "r", 7, "sha-a", "branch", "cause-a", base);
    let policyReadable = false;
    let headSha = "sha-other";
    const { api, notes } = drainApi("sha-other", {
      getPR: async () => prWithHead(headSha),
      getRepo: async () => {
        if (!policyReadable) throw new Error("forge exploded \u2192 503: Service Unavailable");
        return {
          name: "demo",
          full_name: "o/r",
          html_url: "https://example.test/o/r",
          clone_url: "https://example.test/o/r.git",
          default_branch: "main",
          owner: { login: "o" },
        };
      },
    });
    let nowMs = base + PUSH_CONFIRM_DELAY_MS;
    for (let i = 0; i < 4; i++) {
      const summary = await drainPushConfirm(store, api as never, config(), () => undefined, 50, { nowMs });
      expect(summary.retried).toBe(1);
      nowMs += 2_000_000;
    }
    expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
    expect(await store.sits.get("o", "r", 7)).toBeUndefined();
    expect(notes).toEqual([]);
    policyReadable = true;
    headSha = "sha-a";
    const recovered = await drainPushConfirm(store, api as never, config(), () => undefined, 50, { nowMs });
    expect(recovered.completed).toBe(1);
    expect((await store.listInflight(10))[0]?.headSha).toBe("sha-a");
  });

  test("head on another branch spends no mismatch budget", async () => {
    const store = new MemoryReviewJobStore();
    const base = 1_700_000_000_000;
    await store.pushConfirm.request("o", "r", 7, "sha-a", "branch", "cause-a", base);
    let wrongBranch = true;
    const { api } = drainApi("sha-a", {
      getPR: async () =>
        wrongBranch
          ? prWithHead("sha-a", { head: makeBranch({ ref: "other-branch", sha: "sha-a", repo: recordedRepo() }) })
          : prWithHead("sha-a"),
    });
    let nowMs = base + PUSH_CONFIRM_DELAY_MS;
    for (let i = 0; i < 4; i++) {
      const summary = await drainPushConfirm(store, api as never, config(), () => undefined, 50, { nowMs });
      expect(summary.retried).toBe(1);
      nowMs += 2_000_000;
    }
    expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
    expect(await store.sits.get("o", "r", 7)).toBeUndefined();
    wrongBranch = false;
    const recovered = await drainPushConfirm(store, api as never, config(), () => undefined, 50, { nowMs });
    expect(recovered.completed).toBe(1);
    expect((await store.listInflight(10))[0]?.headSha).toBe("sha-a");
  });

  test("rate-limited CI gate resolution stays pending and recovers at the reset", async () => {
    const store = new MemoryReviewJobStore();
    const base = 1_700_000_000_000;
    const due = base + PUSH_CONFIRM_DELAY_MS;
    const reset = due + 5 * 60_000;
    await store.pushConfirm.request("o", "r", 7, "sha-a", "branch", "cause-a", base);
    let limited = true;
    let branchReads = 0;
    const { api } = drainApi("sha-a", {
      getBranch: async () => {
        branchReads += 1;
        if (limited) throw githubRateLimitError(reset, due);
        return { enableStatusCheck: false, requiredContexts: [] };
      },
    });
    const cfg = config({ forge: "github" });
    const first = await drainPushConfirm(store, api as never, cfg, () => undefined, 50, { nowMs: due });
    expect(first.retried).toBe(1);
    expect(branchReads).toBe(1);
    expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
    const early = await drainPushConfirm(store, api as never, cfg, () => undefined, 50, {
      nowMs: due + 60_000,
    });
    expect(early.claimed).toBe(0);
    expect(branchReads).toBe(1);
    limited = false;
    const recovered = await drainPushConfirm(store, api as never, cfg, () => undefined, 50, { nowMs: reset });
    expect(recovered.completed).toBe(1);
    expect((await store.listInflight(10))[0]?.headSha).toBe("sha-a");
  });
});
