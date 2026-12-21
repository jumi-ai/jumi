import { describe, expect, test } from "bun:test";
import type { Pull } from "../src/ports.ts";
import { shouldEnqueueStrictRefreshOnPush } from "../src/strict_refresh.ts";
import {
  admitNextBackoffMs,
  MemoryStrictRefreshSlotStore,
  STRICT_REFRESH_ADMIT_NEXT_BACKOFF_BASE_MS,
  STRICT_REFRESH_ADMIT_NEXT_BACKOFF_CAP_MS,
  STRICT_REFRESH_SLOT_TIMEOUT_MS,
} from "../src/strict_refresh_queue.ts";
import { expireStrictRefreshSlotsOnTick } from "../src/strict_refresh_terminal.ts";
import type { IssueJob } from "../src/types.ts";

function jumiPull(number: number): Pull {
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
    created_at: new Date(Date.UTC(2026, 4, 23, 0, 0, number)).toISOString(),
    updated_at: new Date(Date.UTC(2026, 4, 23, 0, 0, number)).toISOString(),
  };
}

const policy = {
  giteaUrl: "https://github.com",
  allowedOrgs: ["o"],
  allowedRepos: [],
  botUsername: "jumi",
} as never;

type Calls = Record<string, number>;

/**
 * A forge fake shaped like the real adapters: `getBranch` is the protection
 * reader (no sha), `getBranchHeadSha` is the tip reader. Every call is counted.
 */
function forge(opts: { pulls: Pull[]; tip?: () => Promise<string>; repo?: () => Promise<unknown> }) {
  const calls: Calls = {};
  const count = (name: string) => {
    calls[name] = (calls[name] ?? 0) + 1;
  };
  const api = {
    listOpenPulls: async () => {
      count("listOpenPulls");
      return opts.pulls;
    },
    getBranch: async () => {
      count("getBranch");
      return { protected: true, enableStatusCheck: true, requiredContexts: ["ci"], strict: true };
    },
    getBranchHeadSha: async () => {
      count("getBranchHeadSha");
      return (opts.tip ?? (async () => "base-2"))();
    },
    getRepo: async () => {
      count("getRepo");
      if (opts.repo) return opts.repo();
      return {
        full_name: "o/r",
        html_url: "https://github.com/o/r",
        clone_url: "https://github.com/o/r.git",
        default_branch: "main",
      };
    },
    listCommitStatuses: async () => {
      count("listCommitStatuses");
      return [{ context: "jumi/opencode-review", state: "success" }];
    },
    listCheckRuns: async () => {
      count("listCheckRuns");
      return [];
    },
  } as never;
  const total = () => Object.values(calls).reduce((a, b) => a + b, 0);
  return { api, calls, total };
}

function tick(slots: MemoryStrictRefreshSlotStore, api: never, nowMs: number, logs: string[], enqueued: IssueJob[]) {
  return expireStrictRefreshSlotsOnTick({
    slots,
    api,
    policy,
    enqueueIssue: async (job) => {
      enqueued.push(job);
      return { queued: true, key: `k-${job.prNumber}` };
    },
    log: (m) => logs.push(m),
    nowMs,
  });
}

describe("admitNextBackoffMs (#1035)", () => {
  test("starts at the base, doubles, and is capped", () => {
    expect(admitNextBackoffMs(0)).toBe(STRICT_REFRESH_ADMIT_NEXT_BACKOFF_BASE_MS);
    expect(admitNextBackoffMs(1)).toBe(2 * STRICT_REFRESH_ADMIT_NEXT_BACKOFF_BASE_MS);
    expect(admitNextBackoffMs(2)).toBe(4 * STRICT_REFRESH_ADMIT_NEXT_BACKOFF_BASE_MS);
    expect(admitNextBackoffMs(3)).toBe(STRICT_REFRESH_ADMIT_NEXT_BACKOFF_CAP_MS);
    expect(admitNextBackoffMs(1_000)).toBe(STRICT_REFRESH_ADMIT_NEXT_BACKOFF_CAP_MS);
    expect(admitNextBackoffMs(-5)).toBe(STRICT_REFRESH_ADMIT_NEXT_BACKOFF_BASE_MS);
  });
});

describe("admit-next drain with the real getBranch shape (#1035)", () => {
  test("a working tip reader drains, enqueues the ready PR, and consumes the obligation", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    const { api } = forge({ pulls: [jumiPull(100)] });
    const logs: string[] = [];
    const enqueued: IssueJob[] = [];
    const summary = await tick(slots, api, 2_000, logs, enqueued);
    expect(summary.enqueued).toBe(1);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(100);
    expect(enqueued[0]?.strictBaseSha).toBe("base-2");
    expect(await slots.listAdmitNextDue(Number.MAX_SAFE_INTEGER)).toHaveLength(0);
    expect(logs.some((m) => m.includes("admit-next kept"))).toBe(false);
  });

  test("a completed drain with no ready candidate still consumes the obligation", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    const { api } = forge({ pulls: [] });
    const enqueued: IssueJob[] = [];
    await tick(slots, api, 2_000, [], enqueued);
    expect(enqueued).toHaveLength(0);
    expect(await slots.listAdmitNextDue(Number.MAX_SAFE_INTEGER)).toHaveLength(0);
  });

  test("an unreadable tip keeps the obligation with a future due time; ticks before it make zero forge calls", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    let tipOk = false;
    const { api, calls, total } = forge({
      pulls: [jumiPull(100)],
      tip: async () => {
        if (!tipOk) throw new Error("GitHub GET /repos/o/r/branches/main → 502: boom");
        return "base-2";
      },
    });
    const logs: string[] = [];
    const enqueued: IssueJob[] = [];

    await tick(slots, api, 2_000, logs, enqueued);
    expect(calls.getRepo).toBe(1);
    expect(calls.getBranchHeadSha).toBe(1);
    expect(calls.getBranch).toBeUndefined();
    const due = 2_000 + admitNextBackoffMs(0);
    expect(await slots.listAdmitNextDue(due - 1)).toHaveLength(0);
    expect(await slots.listAdmitNextDue(due)).toHaveLength(1);
    const keeps = logs.filter((m) => m.includes("strict refresh admit-next kept for o/r#main"));
    expect(keeps).toHaveLength(1);
    expect(keeps[0]).toContain("branch tip unreadable");
    expect(keeps[0]).toContain(new Date(due).toISOString());

    // Ticks before the due time: zero forge calls.
    const before = total();
    for (const at of [3_000, 10_000, due - 1]) await tick(slots, api, at, logs, enqueued);
    expect(total()).toBe(before);
    expect(enqueued).toHaveLength(0);

    // After the due time: retried, still failing -> longer backoff, kept (and logged) again.
    await tick(slots, api, due, logs, enqueued);
    expect(total()).toBeGreaterThan(before);
    expect(logs.filter((m) => m.includes("admit-next kept"))).toHaveLength(2);
    const due2 = due + admitNextBackoffMs(1);
    expect(await slots.listAdmitNextDue(due2 - 1)).toHaveLength(0);
    expect(await slots.listAdmitNextDue(due2)).toHaveLength(1);

    // Healed: the retry drains and consumes.
    tipOk = true;
    const summary = await tick(slots, api, due2, logs, enqueued);
    expect(summary.enqueued).toBe(1);
    expect(await slots.listAdmitNextDue(Number.MAX_SAFE_INTEGER)).toHaveLength(0);
  });

  test("a getRepo rate-limit failure backs off the same way", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    const { api, calls, total } = forge({
      pulls: [jumiPull(100)],
      repo: async () => {
        throw new Error("GitHub GET /repos/o/r → 403: API rate limit exceeded for installation ID 1");
      },
    });
    const logs: string[] = [];
    const enqueued: IssueJob[] = [];
    await tick(slots, api, 2_000, logs, enqueued);
    expect(calls).toEqual({ getRepo: 1 });
    const due = 2_000 + admitNextBackoffMs(0);
    expect(await slots.listAdmitNextDue(due - 1)).toHaveLength(0);
    const before = total();
    await tick(slots, api, due - 1, logs, enqueued);
    expect(total()).toBe(before);
    await tick(slots, api, due, logs, enqueued);
    expect(calls.getRepo).toBe(2);
    const keeps = logs.filter((m) => m.includes("admit-next kept"));
    expect(keeps).toHaveLength(2);
    expect(keeps[0]).toContain("repo lookup failed");
    expect(keeps[0]).toContain("rate limit");
  });

  test("an enqueue failure is logged as kept; the admitted holder's durable intent carries the retry", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    const { api } = forge({ pulls: [jumiPull(100)] });
    const logs: string[] = [];
    await expireStrictRefreshSlotsOnTick({
      slots,
      api,
      policy,
      enqueueIssue: async () => {
        throw new Error("queue down");
      },
      log: (m) => logs.push(m),
      nowMs: 2_000,
    });
    // Admission replaced the admit-next row with a held slot whose pending
    // intent survives; nothing is due and nothing is dropped.
    const held = await slots.getSlot("o", "r", "main");
    expect(held?.prNumber).toBe(100);
    expect(held?.pendingJob).toBeDefined();
    expect(logs.some((m) => m.includes("admit-next kept") && m.includes("enqueue failed"))).toBe(true);
  });

  test("a thrown drain keeps the obligation with backoff", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    const { api } = forge({ pulls: [jumiPull(100)] });
    (api as { getRepo: () => Promise<unknown> }).getRepo = async () => ({
      get full_name(): string {
        throw new Error("drain blew up");
      },
    });
    const logs: string[] = [];
    await tick(slots, api, 2_000, logs, []);
    expect(await slots.listAdmitNextDue(2_000)).toHaveLength(0);
    expect(await slots.listAdmitNextDue(2_000 + admitNextBackoffMs(0))).toHaveLength(1);
    expect(logs.some((m) => m.includes("admit-next kept") && m.includes("drain failed"))).toBe(true);
  });

  test("a fresh obligation resets the backoff", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    expect(await slots.deferAdmitNext("o", "r", "main", 1_000)).toBe(1_000 + admitNextBackoffMs(0));
    expect(await slots.deferAdmitNext("o", "r", "main", 1_000)).toBe(1_000 + admitNextBackoffMs(1));
    await slots.ensureAdmitNextDue("o", "r", "main", 5_000);
    expect(await slots.deferAdmitNext("o", "r", "main", 5_000)).toBe(5_000 + admitNextBackoffMs(0));
    expect(await slots.deferAdmitNext("o", "other", "main", 5_000)).toBeNull();
  });
});

describe("expiry reconcile reads the live tip (#1035)", () => {
  async function expireWith(tip: (() => Promise<string>) | undefined) {
    const slots = new MemoryStrictRefreshSlotStore();
    const holder = jumiPull(100);
    const next = jumiPull(101);
    const seed = forge({ pulls: [holder, next] });
    await shouldEnqueueStrictRefreshOnPush(
      {
        ref: "refs/heads/main",
        before: "base-1",
        after: "base-2",
        repository: { full_name: "o/r", default_branch: "main", clone_url: "https://github.com/o/r.git" },
        pusher: { login: "alice" },
        sender: { login: "alice" },
      } as never,
      policy,
      seed.api,
      undefined,
      slots,
      1_000
    );
    expect((await slots.getSlot("o", "r", "main"))?.baseSha).toBe("base-2");
    const { api } = forge({ pulls: [holder, next], tip });
    if (!tip) delete (api as { getBranchHeadSha?: unknown }).getBranchHeadSha;
    const enqueued: IssueJob[] = [];
    await tick(slots, api, 1_000 + STRICT_REFRESH_SLOT_TIMEOUT_MS + 1, [], enqueued);
    return enqueued;
  }

  test("uses the live tip when the read succeeds", async () => {
    const enqueued = await expireWith(async () => "base-3");
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.strictBaseSha).toBe("base-3");
  });

  test("falls back to the stored baseSha when the read fails", async () => {
    const enqueued = await expireWith(async () => {
      throw new Error("boom");
    });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.strictBaseSha).toBe("base-2");
  });

  test("falls back to the stored baseSha when the api has no tip reader", async () => {
    const enqueued = await expireWith(undefined);
    expect(enqueued[0]?.strictBaseSha).toBe("base-2");
  });
});
