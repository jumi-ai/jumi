import { afterEach, describe, expect, test } from "bun:test";
import { GiteaAPI } from "../src/api.ts";
import { GithubAPI } from "../src/github_api.ts";
import type { Pull } from "../src/ports.ts";
import { workerMailboxApi } from "../src/server_mailbox.ts";
import { shouldEnqueueStrictRefreshOnPush } from "../src/strict_refresh.ts";
import {
  admitNextBackoffMs,
  MemoryStrictRefreshSlotStore,
  STRICT_REFRESH_ADMIT_NEXT_BACKOFF_CAP_MS,
} from "../src/strict_refresh_queue.ts";
import { expireStrictRefreshSlotsOnTick } from "../src/strict_refresh_terminal.ts";
import type { IssueJob } from "../src/types.ts";

// listAdmitNextDue serializes nowMs as an ISO timestamp on Postgres, so the
// "far future" sentinel has to be a representable Date (MAX_SAFE_INTEGER is not).
const FAR_FUTURE_MS = Date.UTC(2100, 0, 1);

const policy = {
  giteaUrl: "https://github.com",
  allowedOrgs: ["o"],
  allowedRepos: [],
  botUsername: "jumi",
} as never;

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function pull(number: number, overrides: Partial<Pull> = {}): Pull {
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
    ...overrides,
  };
}

const repoInfo = {
  full_name: "o/r",
  html_url: "https://github.com/o/r",
  clone_url: "https://github.com/o/r.git",
  default_branch: "main",
};

function pushPayload(branch: string, after = "base-2"): any {
  return {
    ref: `refs/heads/${branch}`,
    before: "base-1",
    after,
    repository: {
      full_name: "o/r",
      default_branch: "main",
      clone_url: "https://github.com/o/r.git",
    },
    pusher: { login: "alice" },
    sender: { login: "alice" },
  };
}

function forge(opts: {
  pulls?: Pull[] | (() => Pull[] | Promise<Pull[]>);
  tip?: () => Promise<string>;
  strict?: boolean | "unknown";
  branch?: () => Promise<unknown>;
  repo?: () => Promise<unknown>;
}) {
  const calls: Record<string, number> = {};
  const count = (name: string) => {
    calls[name] = (calls[name] ?? 0) + 1;
  };
  const api = {
    listOpenPulls: async () => {
      count("listOpenPulls");
      if (typeof opts.pulls === "function") return opts.pulls();
      return opts.pulls ?? [];
    },
    getRepo: async () => {
      count("getRepo");
      return opts.repo ? opts.repo() : repoInfo;
    },
    getBranchHeadSha: async () => {
      count("getBranchHeadSha");
      return opts.tip ? opts.tip() : "base-2";
    },
    getBranch: async () => {
      count("getBranch");
      if (opts.branch) return opts.branch();
      if (opts.strict === "unknown") return { protected: true } as never;
      return { protected: true, strict: opts.strict ?? true } as never;
    },
    listCommitStatuses: async () => [{ context: "jumi/opencode-review", state: "success" }],
    listCheckRuns: async () => [],
  } as never;
  return { api, calls };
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

describe("strict refresh retires free targets (#1475)", () => {
  test("branch absence retires once while the PR list is unavailable; later ticks make no calls", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.ensureAdmitNextDue("o", "r", "feature", 1_000);
    const { api, calls } = forge({
      pulls: async () => {
        throw new Error("GitHub GET /repos/o/r/pulls → 503");
      },
      tip: async () => {
        throw new Error("GitHub GET /repos/o/r/branches/feature → 404: Not Found");
      },
    });
    const logs: string[] = [];
    const enqueued: IssueJob[] = [];
    await tick(slots, api, 2_000, logs, enqueued);
    expect(enqueued).toHaveLength(0);
    expect(calls.listOpenPulls).toBeUndefined();
    expect(await slots.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);
    const retired = logs.filter((m) => m.includes("admit-next retired"));
    expect(retired).toHaveLength(1);
    expect(retired[0]).toContain("o/r#feature");
    expect(retired[0]).toContain("branch absent");

    const before = { ...calls };
    for (let i = 0; i < 5; i += 1) {
      await tick(slots, api, 2_000 + STRICT_REFRESH_ADMIT_NEXT_BACKOFF_CAP_MS * (i + 2), logs, enqueued);
    }
    expect(calls).toEqual(before);
    expect(logs.filter((m) => m.includes("admit-next retired"))).toHaveLength(1);
  });

  test("a transient tip failure with a complete list of other bases retires once", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    const { api, calls } = forge({
      pulls: () => [pull(100, { base: { ref: "develop", sha: "x" } })],
      tip: async () => {
        throw new Error("GitHub GET /repos/o/r/branches/main → 502: Bad Gateway");
      },
    });
    const logs: string[] = [];
    const enqueued: IssueJob[] = [];
    await tick(slots, api, 2_000, logs, enqueued);
    expect(enqueued).toHaveLength(0);
    expect(await slots.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);
    const retired = logs.filter((m) => m.includes("admit-next retired"));
    expect(retired).toHaveLength(1);
    expect(retired[0]).toContain("o/r#main");
    expect(retired[0]).toContain("no open PR targets branch");

    const before = { ...calls };
    await tick(slots, api, 2_000 + admitNextBackoffMs(10), logs, enqueued);
    expect(calls).toEqual(before);
  });

  test("push unknown policy with other bases creates no obligation; later target push admits normal refresh", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    const other = pull(100, { base: { ref: "develop", sha: "x" } });
    const { api } = forge({ pulls: [other], strict: "unknown" });
    const pushed = await shouldEnqueueStrictRefreshOnPush(pushPayload("feature"), policy, api, undefined, slots, 1_000);
    expect(pushed.jobs).toHaveLength(0);
    expect(pushed.deferred).toBeUndefined();
    expect(await slots.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);

    const target = pull(101, { base: { ref: "feature", sha: "base-1" } });
    const targetApi = forge({ pulls: [target], strict: true });
    const admitted = await shouldEnqueueStrictRefreshOnPush(
      pushPayload("feature"),
      policy,
      targetApi.api,
      undefined,
      slots,
      2_000
    );
    expect(admitted.jobs).toHaveLength(1);
    expect(admitted.jobs[0]?.prNumber).toBe(101);
    expect((await slots.getSlot("o", "r", "feature"))?.prNumber).toBe(101);
  });

  test("targeting PR counts even when temporarily ineligible/unarmed/behind checks", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    const targeting = pull(100, {
      draft: true,
      autoMergeEnabled: false,
      mergeableState: "behind",
      base: { ref: "feature", sha: "x" },
    });
    const { api } = forge({ pulls: [targeting], strict: "unknown" });
    const result = await shouldEnqueueStrictRefreshOnPush(pushPayload("feature"), policy, api, undefined, slots, 1_000);
    expect(result.deferred).toBe(true);
    expect(await slots.listAdmitNextDue(1_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "feature" }]);
  });

  test("inconclusive tip, failed list, and ambiguous base keep the wake with backoff", async () => {
    for (const scenario of [
      {
        name: "inconclusive tip with failed list",
        pulls: async () => {
          throw new Error("GitHub GET /repos/o/r/pulls → 503");
        },
        tip: async () => {
          throw new Error("GitHub GET /repos/o/r/branches/main → 502");
        },
        reason: "branch tip unreadable",
      },
      {
        name: "failed list with live tip",
        pulls: async () => {
          throw new Error("GitHub GET /repos/o/r/pulls → 503");
        },
        reason: "open-pull lookup failed",
      },
      {
        name: "ambiguous base ref",
        pulls: () => [pull(100, { base: { ref: "", sha: "x" } })],
        reason: "open-pull base unreadable",
      },
    ]) {
      const slots = new MemoryStrictRefreshSlotStore();
      await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
      const { api } = forge({ pulls: scenario.pulls, tip: scenario.tip });
      const logs: string[] = [];
      const enqueued: IssueJob[] = [];
      await tick(slots, api, 2_000, logs, enqueued);
      expect(enqueued, scenario.name).toHaveLength(0);
      expect(await slots.listAdmitNextDue(2_000), scenario.name).toHaveLength(0);
      const due = 2_000 + admitNextBackoffMs(0);
      expect(await slots.listAdmitNextDue(due), scenario.name).toHaveLength(1);
      const kept = logs.filter((m) => m.includes("strict refresh admit-next kept for o/r#main"));
      expect(kept, scenario.name).toHaveLength(1);
      expect(kept[0], scenario.name).toContain(scenario.reason);
    }
  });

  test("unknown targeting non-default branch queues nothing then admits on due retry after recovery", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    const targeting = pull(100, { base: { ref: "release", sha: "base-1" } });
    let readable = false;
    const api = {
      listOpenPulls: async () => [targeting],
      getRepo: async () => repoInfo,
      getBranchHeadSha: async () => "base-2",
      getBranch: async () => {
        if (!readable) throw new Error("GitHub GET /repos/o/r/branches/release → 503");
        return { protected: true, strict: true };
      },
      listCommitStatuses: async () => [{ context: "jumi/opencode-review", state: "success" }],
      listCheckRuns: async () => [],
    } as never;
    const pushed = await shouldEnqueueStrictRefreshOnPush(pushPayload("release"), policy, api, undefined, slots, 1_000);
    expect(pushed.jobs).toHaveLength(0);
    expect(pushed.deferred).toBe(true);
    expect(await slots.listAdmitNextDue(1_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "release" }]);

    const logs: string[] = [];
    const enqueued: IssueJob[] = [];
    await tick(slots, api, 2_000, logs, enqueued);
    expect(enqueued).toHaveLength(0);
    const due = 2_000 + admitNextBackoffMs(0);
    expect(await slots.listAdmitNextDue(due)).toHaveLength(1);

    readable = true;
    await tick(slots, api, due, logs, enqueued);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(100);
    expect(enqueued[0]?.strictBaseSha).toBe("base-2");
    expect(await slots.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);
  });

  test("interleaved holder release to a new admit-next keeps the new obligation", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.ensureAdmitNextDue("o", "r", "feature", 1_000);
    const targeting = pull(100, { base: { ref: "feature", sha: "base-1" } });
    let intervened = false;
    const api = {
      listOpenPulls: async () => [targeting],
      getRepo: async () => {
        if (!intervened) {
          intervened = true;
          expect(
            await slots.tryAdmit(
              {
                owner: "o",
                repo: "r",
                baseBranch: "feature",
                prNumber: 99,
                headSha: "head-99",
                baseSha: "base-1",
                admittedAtMs: 1_500,
                updatedAtMs: 1_500,
              },
              null
            )
          ).toBe(true);
          const held = await slots.getSlot("o", "r", "feature");
          expect(await slots.releaseToAdmitNext("o", "r", "feature", held?.generation ?? 1, 2_000)).toBe(true);
        }
        return repoInfo;
      },
      getBranchHeadSha: async () => {
        throw new Error("GitHub GET /repos/o/r/branches/feature → 404: Not Found");
      },
      getBranch: async () => ({ protected: true, strict: true }),
      listCommitStatuses: async () => [{ context: "jumi/opencode-review", state: "success" }],
      listCheckRuns: async () => [],
    } as never;
    const logs: string[] = [];
    const enqueued: IssueJob[] = [];
    await tick(slots, api, 2_500, logs, enqueued);
    expect(logs.some((m) => m.includes("admit-next retired"))).toBe(false);
    expect(await slots.listAdmitNextDue(2_500)).toEqual([{ owner: "o", repo: "r", baseBranch: "feature" }]);

    const targetApi = forge({ pulls: [targeting], strict: true });
    await tick(slots, targetApi.api, 2_500, logs, enqueued);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(100);
  });

  test("interleaved held holder keeps its slot and pending intent against retirement", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.ensureAdmitNextDue("o", "r", "feature", 1_000);
    const selected = await slots.listAdmitNextDueFenced(1_000);
    expect(selected).toHaveLength(1);
    const staleGeneration = selected[0]?.generation ?? 0;
    expect(staleGeneration).toBeGreaterThan(0);

    const targeting = pull(100, { base: { ref: "feature", sha: "base-1" } });
    const pending = {
      owner: "o",
      repo: "r",
      issueNumber: 1099,
      prNumber: 99,
      headSha: "head-99",
      baseSha: "base-1",
      title: "Fix 99",
      body: "Fixes #1099",
      htmlUrl: "https://github.com/o/r/pull/99",
      issueUpdatedAt: "2026-05-23T00:00:00Z",
      defaultBranch: "main",
      cloneUrl: "https://github.com/o/r.git",
    };
    let intervened = false;
    const api = {
      listOpenPulls: async () => [targeting],
      getRepo: async () => {
        if (!intervened) {
          intervened = true;
          expect(
            await slots.tryAdmit(
              {
                owner: "o",
                repo: "r",
                baseBranch: "feature",
                prNumber: 99,
                headSha: "head-99",
                baseSha: "base-1",
                admittedAtMs: 1_500,
                updatedAtMs: 1_500,
              },
              pending
            )
          ).toBe(true);
        }
        return repoInfo;
      },
      getBranchHeadSha: async () => {
        throw new Error("GitHub GET /repos/o/r/branches/feature → 404: Not Found");
      },
      getBranch: async () => ({ protected: true, strict: true }),
      listCommitStatuses: async () => [{ context: "jumi/opencode-review", state: "success" }],
      listCheckRuns: async () => [],
    } as never;
    const logs: string[] = [];
    const enqueued: IssueJob[] = [];
    await tick(slots, api, 2_500, logs, enqueued);
    expect(enqueued).toHaveLength(0);
    expect(logs.some((m) => m.includes("admit-next retired"))).toBe(false);
    expect(await slots.consumeAdmitNext("o", "r", "feature", staleGeneration)).toBe(false);
    const held = await slots.getSlot("o", "r", "feature");
    expect(held?.prNumber).toBe(99);
    expect(held?.pendingJob?.prNumber).toBe(99);
    expect(await slots.listAdmitNextDue(2_500)).toHaveLength(0);

    await tick(slots, api, 2_500, logs, enqueued);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(99);
    expect(enqueued[0]?.headSha).toBe("head-99");
    expect((await slots.getSlot("o", "r", "feature"))?.pendingJob).toBeUndefined();
  });

  test("interleaved fresh same-key deferral keeps newer work and next tick drains it", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.ensureAdmitNextDue("o", "r", "feature", 1_000);
    const targeting = pull(100, { base: { ref: "feature", sha: "base-1" } });
    let fresh = false;
    const api = {
      listOpenPulls: async () => [targeting],
      getRepo: async () => {
        if (!fresh) {
          fresh = true;
          await slots.ensureAdmitNextDue("o", "r", "feature", 2_000);
        }
        return repoInfo;
      },
      getBranchHeadSha: async () => {
        throw new Error("GitHub GET /repos/o/r/branches/feature → 404: Not Found");
      },
      getBranch: async () => ({ protected: true, strict: true }),
      listCommitStatuses: async () => [{ context: "jumi/opencode-review", state: "success" }],
      listCheckRuns: async () => [],
    } as never;
    const logs: string[] = [];
    const enqueued: IssueJob[] = [];
    await tick(slots, api, 2_500, logs, enqueued);
    expect(logs.some((m) => m.includes("admit-next retired"))).toBe(false);
    expect(await slots.listAdmitNextDue(2_500)).toEqual([{ owner: "o", repo: "r", baseBranch: "feature" }]);

    const targetApi = forge({ pulls: [targeting], strict: true });
    await tick(slots, targetApi.api, 2_500, logs, enqueued);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(100);
  });

  test("GitHub listing reads past the 2,000-entry cutoff; an unread last page stays inconclusive", async () => {
    const row = (number: number, base = "other") => ({
      number,
      title: `PR ${number}`,
      body: "",
      state: "open",
      html_url: `https://github.com/o/r/pull/${number}`,
      user: { login: "jumi" },
      head: { ref: `branch-${number}`, sha: `h-${number}`, repo: { full_name: "o/r" } },
      base: { ref: base, sha: "b" },
      merged: false,
      created_at: "2026-05-23T00:00:00Z",
      updated_at: "2026-05-23T00:00:00Z",
    });
    let failPage21 = true;
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      urls.push(href);
      if (href.includes("/pulls?state=open")) {
        const u = new URL(href);
        const page = Number(u.searchParams.get("page") ?? "1");
        if (page === 21) {
          if (failPage21) return new Response("unavailable", { status: 503 });
          return Response.json([row(2001), row(2002), row(2003), row(2004), row(2005)]);
        }
        return Response.json(Array.from({ length: 100 }, (_, i) => row((page - 1) * 100 + i + 1)));
      }
      if (href.endsWith("/repos/o/r")) {
        return Response.json({
          name: "r",
          full_name: "o/r",
          html_url: "https://github.com/o/r",
          clone_url: "https://github.com/o/r.git",
          default_branch: "main",
          owner: { login: "o" },
        });
      }
      if (href.includes("/branches/feature/protection")) return new Response("unavailable", { status: 503 });
      if (href.includes("/branches/feature")) return Response.json({ name: "feature", commit: { sha: "base-tip" } });
      if (href.includes("/contents/")) return new Response("not found", { status: 404 });
      throw new Error(`unexpected fetch ${href}`);
    }) as unknown as typeof fetch;
    const api = new GithubAPI({ token: "token-1" });
    const slots = new MemoryStrictRefreshSlotStore();
    const incomplete = await shouldEnqueueStrictRefreshOnPush(
      pushPayload("feature"),
      { ...(policy as object), forgeKind: "github" } as never,
      api as never,
      undefined,
      slots,
      1_000
    );
    expect(incomplete.deferred).toBe(true);
    expect(await slots.listAdmitNextDue(1_000)).toHaveLength(1);
    expect(urls.some((u) => u.includes("page=21"))).toBe(true);

    const fresh = new MemoryStrictRefreshSlotStore();
    failPage21 = false;
    urls.length = 0;
    const complete = await shouldEnqueueStrictRefreshOnPush(
      pushPayload("feature"),
      { ...(policy as object), forgeKind: "github" } as never,
      api as never,
      undefined,
      fresh,
      1_000
    );
    expect(complete.jobs).toHaveLength(0);
    expect(complete.deferred).toBeUndefined();
    expect(await fresh.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);
    expect(urls.some((u) => u.includes("page=21"))).toBe(true);
  });

  test("production GitHub push mailbox reads past the 2,000-entry cutoff and keeps the deferral for a late targeting PR", async () => {
    const row = (number: number, base = "other") => ({
      number,
      title: `PR ${number}`,
      body: "",
      state: "open",
      html_url: `https://github.com/o/r/pull/${number}`,
      user: { login: "jumi" },
      head: { ref: `branch-${number}`, sha: `h-${number}`, repo: { full_name: "o/r" } },
      base: { ref: base, sha: "b" },
      merged: false,
      created_at: "2026-05-23T00:00:00Z",
      updated_at: "2026-05-23T00:00:00Z",
    });
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      urls.push(href);
      if (href.includes("/pulls?state=open")) {
        const u = new URL(href);
        const page = Number(u.searchParams.get("page") ?? "1");
        if (page === 21) return Response.json([row(2001), row(2002, "feature")]);
        return Response.json(Array.from({ length: 100 }, (_, i) => row((page - 1) * 100 + i + 1)));
      }
      if (href.endsWith("/repos/o/r")) {
        return Response.json({
          name: "r",
          full_name: "o/r",
          html_url: "https://github.com/o/r",
          clone_url: "https://github.com/o/r.git",
          default_branch: "main",
          owner: { login: "o" },
        });
      }
      if (href.includes("/branches/feature/protection")) return new Response("unavailable", { status: 503 });
      if (href.includes("/branches/feature")) return Response.json({ name: "feature", commit: { sha: "base-tip" } });
      if (href.includes("/contents/")) return new Response("not found", { status: 404 });
      throw new Error(`unexpected fetch ${href}`);
    }) as unknown as typeof fetch;
    const api = new GithubAPI({ token: "token-1" });
    const mailbox = workerMailboxApi(api);
    const slots = new MemoryStrictRefreshSlotStore();
    const result = await shouldEnqueueStrictRefreshOnPush(
      pushPayload("feature"),
      { ...(policy as object), forgeKind: "github" } as never,
      mailbox as never,
      undefined,
      slots,
      1_000
    );
    expect(urls.some((u) => u.includes("page=21") && u.includes("per_page=100"))).toBe(true);
    expect(result.deferred).toBe(true);
    expect(await slots.listAdmitNextDue(1_000)).toHaveLength(1);
  });

  test("a GitHub API without the fully paged listing fails closed instead of trusting listOpenPulls", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.ensureAdmitNextDue("o", "r", "feature", 1_000);
    const api = {
      capabilities: { kind: "github" },
      listOpenPulls: async () => [],
      getRepo: async () => repoInfo,
      getBranchHeadSha: async () => {
        throw new Error("GitHub GET /repos/o/r/branches/feature → 502: Bad Gateway");
      },
      getBranch: async () => ({ protected: true, strict: true }),
      listCommitStatuses: async () => [{ context: "jumi/opencode-review", state: "success" }],
      listCheckRuns: async () => [],
    } as never;
    const logs: string[] = [];
    const enqueued: IssueJob[] = [];
    await tick(slots, api, 2_000, logs, enqueued);
    expect(enqueued).toHaveLength(0);
    expect(logs.some((m) => m.includes("admit-next retired"))).toBe(false);
    expect(await slots.listAdmitNextDue(2_000 + admitNextBackoffMs(0))).toHaveLength(1);
  });

  test("Gitea PR-disabled repository is an established empty target and retires the free obligation", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      if (href.includes("/pulls?state=open")) return new Response('{"message":"not found"}', { status: 404 });
      if (href.endsWith("/repos/o/r")) {
        return Response.json({
          name: "r",
          full_name: "o/r",
          html_url: "https://gitea.example.test/o/r",
          clone_url: "https://gitea.example.test/o/r.git",
          default_branch: "main",
          owner: { login: "o" },
          has_pull_requests: false,
        });
      }
      if (href.includes("/branches/main")) return Response.json({ name: "main", commit: { id: "base-tip" } });
      throw new Error(`unexpected fetch ${href}`);
    }) as unknown as typeof fetch;
    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    const logs: string[] = [];
    const enqueued: IssueJob[] = [];
    await tick(slots, api as never, 2_000, logs, enqueued);
    expect(enqueued).toHaveLength(0);
    expect(await slots.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);
    expect(logs.filter((m) => m.includes("admit-next retired"))).toHaveLength(1);
  });
});
