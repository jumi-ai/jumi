import { describe, expect, test } from "bun:test";
import type { Check, Pull } from "../src/ports.ts";
import { enqueueStrictRefreshForGreenReview, shouldEnqueueStrictRefreshOnPush } from "../src/strict_refresh.ts";
import {
  admitNextBackoffMs,
  MemoryStrictRefreshSlotStore,
  STRICT_REFRESH_MAX_LAPS,
  STRICT_REFRESH_SLOT_TIMEOUT_MS,
} from "../src/strict_refresh_queue.ts";
import { expireStrictRefreshSlotsOnTick, releaseStrictSlotForTerminalJob } from "../src/strict_refresh_terminal.ts";
import type { IssueJob } from "../src/types.ts";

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
    base: { ref: "main", sha: "base-old" },
    merged: false,
    draft: false,
    autoMergeEnabled: true,
    created_at: new Date(Date.UTC(2026, 4, 23, 0, 0, number - 1300)).toISOString(),
    updated_at: new Date(Date.UTC(2026, 4, 23, 0, 0, number - 1300)).toISOString(),
    ...overrides,
  };
}

// Matches the Postgres suite's far-future sentinel, which must be a representable Date.
const FAR_FUTURE_MS = Date.UTC(2100, 0, 1);

const policy = {
  giteaUrl: "https://github.com",
  allowedOrgs: ["o"],
  allowedRepos: [],
  botUsername: "jumi",
} as never;

const repoInfo = {
  full_name: "o/r",
  html_url: "https://github.com/o/r",
  clone_url: "https://github.com/o/r.git",
  default_branch: "main",
};

function reviewCheck(state: string): Check {
  return { context: "jumi/opencode-review", state: state as Check["state"], status: state as Check["state"] };
}

function statusPayload(sha: string, state = "success"): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      sha,
      state,
      context: "jumi/opencode-review",
      repository: { full_name: "o/r" },
      sender: { login: "alice" },
    })
  );
}

function liveGithub(opts: {
  pulls: Pull[];
  behind: (head: string) => number;
  tip?: () => Promise<string>;
  list?: () => Promise<Pull[]>;
  repo?: () => Promise<typeof repoInfo>;
  compare?: (owner: string, repo: string, basehead: string) => Promise<{ behind_by: number }>;
  branch?: () => Promise<unknown>;
  statuses?: (headSha: string) => Check[];
  reviewLast?: boolean;
}) {
  const calls: Record<string, number> = {};
  const count = (name: string) => {
    calls[name] = (calls[name] ?? 0) + 1;
  };
  const api = {
    listOpenPulls: async () => {
      count("listOpenPulls");
      return opts.list ? opts.list() : opts.pulls;
    },
    getPR: async (_o: string, _r: string, number: number) => {
      count("getPR");
      const found = opts.pulls.find((pr) => pr.number === number);
      if (!found) throw new Error(`GitHub GET /repos/o/r/pulls/${number} → 404`);
      return found;
    },
    getBranch: async () => {
      count("getBranch");
      if (opts.branch) return opts.branch();
      return { protected: true, strict: true, requiredContexts: ["ci"] };
    },
    getBranchHeadSha: async () => {
      count("getBranchHeadSha");
      return opts.tip ? opts.tip() : "base-tip";
    },
    compareCommits: async (_o: string, _r: string, basehead: string) => {
      count("compareCommits");
      if (opts.compare) return opts.compare(_o, _r, basehead);
      const head = basehead.split("...")[1] ?? "";
      return { behind_by: opts.behind(head) };
    },
    listCommitStatuses: async (_o: string, _r: string, headSha: string) => {
      count("listCommitStatuses");
      return opts.statuses ? opts.statuses(headSha) : [reviewCheck("success")];
    },
    listCheckRuns: async () => [],
    getRepoFile: async () => (opts.reviewLast ? { found: true, content: "review_last: true\n" } : { found: false }),
    getRepo: async () => {
      count("getRepo");
      if (opts.repo) return opts.repo();
      return repoInfo;
    },
  } as never;
  return { api, calls };
}

function pushPayload(branch = "main", after = "base-tip") {
  return {
    ref: `refs/heads/${branch}`,
    before: "base-old",
    after,
    repository: { full_name: "o/r", default_branch: "main", clone_url: "https://github.com/o/r.git" },
    pusher: { login: "alice" },
    sender: { login: "alice" },
  } as never;
}

function behindMap(values: Record<string, number>): (head: string) => number {
  return (head) => values[head] ?? 0;
}

function pendingJob(number: number) {
  const pr = pull(number);
  return {
    owner: "o",
    repo: "r",
    issueNumber: 1000 + number,
    prNumber: number,
    headSha: pr.head.sha,
    baseSha: "base-old",
    title: pr.title,
    body: pr.body ?? "",
    htmlUrl: pr.html_url,
    issueUpdatedAt: pr.updated_at,
    defaultBranch: "main",
    cloneUrl: "https://github.com/o/r.git",
  };
}

/** #1363 is older and current; #1371 is newer and behind. */
function replayPulls(): Pull[] {
  return [
    pull(1363),
    pull(1371, {
      head: {
        ref: "jumi/issue-2371-fix",
        sha: "head-1371",
        repo: { full_name: "o/r", clone_url: "https://github.com/o/r.git" },
      },
    }),
  ];
}

const replayBehind = behindMap({ "head-1371": 2 });

describe("GitHub strict refresh moves past current heads (#1375)", () => {
  test("review success on the older current PR skips it and admits the oldest behind head", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    const { api } = liveGithub({ pulls: replayPulls(), behind: replayBehind });
    const queued: IssueJob[] = [];
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1363"),
      delivery: "d1",
      api: api as never,
      policy,
      slots,
      log: () => undefined,
      enqueue: async (job) => {
        queued.push(job);
        return { queued: true, key: `strict:${job.prNumber}` };
      },
    });
    expect(outcome.outcome).toBe("queued");
    expect(queued).toHaveLength(1);
    expect(queued[0]?.prNumber).toBe(1371);
    expect(queued[0]?.strictBaseSha).toBe("base-tip");
    expect((await slots.getSlot("o", "r", "main"))?.prNumber).toBe(1371);
  });

  test("review success on the behind PR still skips the older current PR", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    const { api } = liveGithub({ pulls: replayPulls(), behind: replayBehind });
    const queued: IssueJob[] = [];
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1371"),
      delivery: "d1",
      api: api as never,
      policy,
      slots,
      log: () => undefined,
      enqueue: async (job) => {
        queued.push(job);
        return { queued: true, key: `strict:${job.prNumber}` };
      },
    });
    expect(outcome.outcome).toBe("queued");
    expect(queued).toHaveLength(1);
    expect(queued[0]?.prNumber).toBe(1371);
    expect(queued[0]?.strictBaseSha).toBe("base-tip");
  });

  test("review success re-refreshes the holder when the target advanced past its stored base", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 1371,
      headSha: "head-1371",
      baseSha: "base-old",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    const { api } = liveGithub({ pulls: replayPulls(), behind: replayBehind });
    const queued: IssueJob[] = [];
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1371"),
      delivery: "d1",
      api: api as never,
      policy,
      slots,
      log: () => undefined,
      nowMs: 2_000,
      enqueue: async (job) => {
        queued.push(job);
        return { queued: true, key: `strict:${job.prNumber}` };
      },
    });
    expect(outcome.outcome).toBe("queued");
    expect(queued).toHaveLength(1);
    expect(queued[0]?.prNumber).toBe(1371);
    expect(queued[0]?.strictBaseSha).toBe("base-tip");
    const held = await slots.getSlot("o", "r", "main");
    expect(held?.baseSha).toBe("base-tip");
    expect(held?.laps).toBe(1);
  });

  test("a current newer holder hands the slot to the older behind head on review success", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 1371,
      headSha: "head-1371",
      baseSha: "base-tip",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    const { api } = liveGithub({
      pulls: replayPulls(),
      behind: behindMap({ "head-1363": 2, "head-1371": 0 }),
    });
    const queued: IssueJob[] = [];
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1363"),
      delivery: "d1",
      api: api as never,
      policy,
      slots,
      log: () => undefined,
      nowMs: 2_000,
      enqueue: async (job) => {
        queued.push(job);
        return { queued: true, key: `strict:${job.prNumber}` };
      },
    });
    expect(outcome.outcome).toBe("queued");
    expect(queued).toHaveLength(1);
    expect(queued[0]?.prNumber).toBe(1363);
    expect(queued[0]?.strictBaseSha).toBe("base-tip");
    expect((await slots.getSlot("o", "r", "main"))?.prNumber).toBe(1363);
  });

  test("push skips the older current PR and admits the oldest behind head", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    const { api } = liveGithub({ pulls: replayPulls(), behind: replayBehind });
    const result = await shouldEnqueueStrictRefreshOnPush(pushPayload(), policy, api, undefined, slots, 1_000);
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0]?.prNumber).toBe(1371);
    expect(result.jobs[0]?.strictBaseSha).toBe("base-tip");
    expect((await slots.getSlot("o", "r", "main"))?.prNumber).toBe(1371);
  });

  test("a due retry skips a current holder and hands the slot to the behind head", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    const { api } = liveGithub({ pulls: replayPulls(), behind: replayBehind });
    const current = pull(1363);
    const pending = {
      owner: "o",
      repo: "r",
      issueNumber: 2363,
      prNumber: 1363,
      headSha: current.head.sha,
      baseSha: "base-old",
      title: current.title,
      body: current.body,
      htmlUrl: current.html_url,
      issueUpdatedAt: current.updated_at,
      defaultBranch: "main",
      cloneUrl: "https://github.com/o/r.git",
    };
    await slots.tryAdmit(
      {
        owner: "o",
        repo: "r",
        baseBranch: "main",
        prNumber: 1363,
        headSha: "head-1363",
        baseSha: "base-old",
        admittedAtMs: 1_000,
        updatedAtMs: 1_000,
      },
      pending
    );
    const held = await slots.getSlot("o", "r", "main");
    await slots.setRetry(
      "o",
      "r",
      "main",
      held?.generation ?? 1,
      "strict-refresh-retry:1:500",
      2_000,
      "503",
      2_000,
      pending
    );
    const enqueued: IssueJob[] = [];
    const summary = await expireStrictRefreshSlotsOnTick({
      slots,
      api: api as never,
      policy,
      enqueueIssue: async (job) => {
        enqueued.push(job);
        return { queued: true, key: `k-${job.prNumber}` };
      },
      log: () => undefined,
      nowMs: 2_000,
    });
    expect(summary.enqueued).toBe(1);
    expect(enqueued[0]?.prNumber).toBe(1371);
    expect(enqueued[0]?.strictBaseSha).toBe("base-tip");
    expect((await slots.getSlot("o", "r", "main"))?.prNumber).toBe(1371);
  });

  test("a due retry with unreadable strictness keeps the slot and pending intent", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    const pending = pendingJob(1363);
    await slots.tryAdmit(
      {
        owner: "o",
        repo: "r",
        baseBranch: "main",
        prNumber: 1363,
        headSha: "head-1363",
        baseSha: "base-old",
        admittedAtMs: 1_000,
        updatedAtMs: 1_000,
      },
      pending
    );
    const held = await slots.getSlot("o", "r", "main");
    await slots.setRetry(
      "o",
      "r",
      "main",
      held?.generation ?? 1,
      "strict-refresh-retry:1:500",
      2_000,
      "503",
      2_000,
      pending
    );
    const { api } = liveGithub({
      pulls: replayPulls(),
      behind: replayBehind,
      branch: async () => {
        throw new Error("GitHub GET /repos/o/r/branches/main → 503");
      },
    });
    const enqueued: IssueJob[] = [];
    const summary = await expireStrictRefreshSlotsOnTick({
      slots,
      api: api as never,
      policy,
      enqueueIssue: async (job) => {
        enqueued.push(job);
        return { queued: true, key: "k" };
      },
      log: () => undefined,
      nowMs: 2_000,
    });
    expect(summary.enqueued).toBe(0);
    expect(enqueued).toHaveLength(0);
    const kept = await slots.getSlot("o", "r", "main");
    expect(kept?.prNumber).toBe(1363);
    expect(kept?.phase).toBe("retry");
    expect(kept?.pendingJob?.prNumber).toBe(1363);
    expect(kept?.lastError).toBe("strictness unknown");
    expect(kept?.dueAtMs).toBe(2_000 + admitNextBackoffMs(0));
  });

  test("an admit-next drain with unreadable strictness keeps the obligation", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    const { api } = liveGithub({
      pulls: replayPulls(),
      behind: replayBehind,
      branch: async () => {
        throw new Error("GitHub GET /repos/o/r/branches/main → 503");
      },
    });
    const enqueued: IssueJob[] = [];
    await expireStrictRefreshSlotsOnTick({
      slots,
      api: api as never,
      policy,
      enqueueIssue: async (job) => {
        enqueued.push(job);
        return { queued: true, key: "k" };
      },
      log: () => undefined,
      nowMs: 2_000,
    });
    expect(enqueued).toHaveLength(0);
    const due = 2_000 + admitNextBackoffMs(0);
    expect(await slots.listAdmitNextDue(due - 1)).toHaveLength(0);
    expect(await slots.listAdmitNextDue(due)).toHaveLength(1);
  });

  test("a due retry keeps a holder whose review is not green", async () => {
    for (const scenario of [
      {
        holder: 1371,
        statuses: () => [reviewCheck("pending")],
      },
      {
        holder: 1363,
        statuses: (head: string) => (head === "head-1363" ? [reviewCheck("pending")] : [reviewCheck("success")]),
      },
    ]) {
      const slots = new MemoryStrictRefreshSlotStore();
      const pending = pendingJob(scenario.holder);
      await slots.tryAdmit(
        {
          owner: "o",
          repo: "r",
          baseBranch: "main",
          prNumber: scenario.holder,
          headSha: `head-${scenario.holder}`,
          baseSha: "base-old",
          admittedAtMs: 1_000,
          updatedAtMs: 1_000,
        },
        pending
      );
      const held = await slots.getSlot("o", "r", "main");
      await slots.setRetry(
        "o",
        "r",
        "main",
        held?.generation ?? 1,
        "strict-refresh-retry:1:500",
        2_000,
        "503",
        2_000,
        pending
      );
      const { api } = liveGithub({ pulls: replayPulls(), behind: replayBehind, statuses: scenario.statuses });
      const enqueued: IssueJob[] = [];
      const summary = await expireStrictRefreshSlotsOnTick({
        slots,
        api: api as never,
        policy,
        enqueueIssue: async (job) => {
          enqueued.push(job);
          return { queued: true, key: "k" };
        },
        log: () => undefined,
        nowMs: 2_000,
      });
      expect(summary.enqueued).toBe(0);
      expect(enqueued).toHaveLength(0);
      const kept = await slots.getSlot("o", "r", "main");
      expect(kept?.prNumber).toBe(scenario.holder);
      expect(kept?.phase).toBe("retry");
      expect(kept?.pendingJob?.prNumber).toBe(scenario.holder);
      expect(kept?.lastError).toBe("holder review not ready");
    }
  });

  test("a due retry in review-last mode re-enqueues the stored intent despite no green verdict", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    const pending = pendingJob(1363);
    await slots.tryAdmit(
      {
        owner: "o",
        repo: "r",
        baseBranch: "main",
        prNumber: 1363,
        headSha: "head-1363",
        baseSha: "base-old",
        admittedAtMs: 1_000,
        updatedAtMs: 1_000,
      },
      pending
    );
    const held = await slots.getSlot("o", "r", "main");
    await slots.setRetry(
      "o",
      "r",
      "main",
      held?.generation ?? 1,
      "strict-refresh-retry:1:500",
      2_000,
      "503",
      2_000,
      pending
    );
    const { api } = liveGithub({
      pulls: replayPulls(),
      behind: replayBehind,
      reviewLast: true,
      statuses: () => [reviewCheck("pending")],
    });
    const enqueued: IssueJob[] = [];
    const summary = await expireStrictRefreshSlotsOnTick({
      slots,
      api: api as never,
      policy,
      enqueueIssue: async (job) => {
        enqueued.push(job);
        return { queued: true, key: `k-${job.prNumber}` };
      },
      log: () => undefined,
      nowMs: 2_000,
    });
    expect(summary.enqueued).toBe(1);
    expect(enqueued[0]?.prNumber).toBe(1363);
    expect(enqueued[0]?.strictBaseSha).toBe("base-old");
  });

  test("a due retry deferral advances the bounded budget and then needs-kick", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    const pending = pendingJob(1363);
    await slots.tryAdmit(
      {
        owner: "o",
        repo: "r",
        baseBranch: "main",
        prNumber: 1363,
        headSha: "head-1363",
        baseSha: "base-old",
        admittedAtMs: 1_000,
        updatedAtMs: 1_000,
      },
      pending
    );
    const held = await slots.getSlot("o", "r", "main");
    await slots.setRetry(
      "o",
      "r",
      "main",
      held?.generation ?? 1,
      "strict-refresh-retry:4:500",
      2_000,
      "503",
      2_000,
      pending
    );
    const { api } = liveGithub({
      pulls: replayPulls(),
      behind: replayBehind,
      branch: async () => {
        throw new Error("GitHub GET /repos/o/r/branches/main → 503");
      },
    });
    const enqueued: IssueJob[] = [];
    const tick = (nowMs: number) =>
      expireStrictRefreshSlotsOnTick({
        slots,
        api: api as never,
        policy,
        enqueueIssue: async (job) => {
          enqueued.push(job);
          return { queued: true, key: "k" };
        },
        log: () => undefined,
        nowMs,
      });
    const first = await tick(2_000);
    expect(first.enqueued).toBe(0);
    const kept = await slots.getSlot("o", "r", "main");
    expect(kept?.phase).toBe("retry");
    expect(kept?.retryMarker).toBe("strict-refresh-retry:5:500");
    expect(kept?.dueAtMs).toBe(2_000 + 300_000);
    const second = await tick(kept?.dueAtMs ?? 0);
    expect(second.enqueued).toBe(0);
    const exhausted = await slots.getSlot("o", "r", "main");
    expect(exhausted?.phase).toBe("needs-kick");
    expect(exhausted?.dueAtMs).toBeNull();
    expect(exhausted?.lastError).toBe("strictness unknown");
  });

  test("slot expiry skips the current holder and admits the behind head", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    const { api } = liveGithub({ pulls: replayPulls(), behind: replayBehind });
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 1363,
      headSha: "head-1363",
      baseSha: "base-old",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    const enqueued: IssueJob[] = [];
    const summary = await expireStrictRefreshSlotsOnTick({
      slots,
      api: api as never,
      policy,
      enqueueIssue: async (job) => {
        enqueued.push(job);
        return { queued: true, key: `k-${job.prNumber}` };
      },
      log: () => undefined,
      nowMs: 1_000 + STRICT_REFRESH_SLOT_TIMEOUT_MS + 1,
    });
    expect(summary.enqueued).toBe(1);
    expect(enqueued[0]?.prNumber).toBe(1371);
    expect((await slots.getSlot("o", "r", "main"))?.prNumber).toBe(1371);
  });

  test("failed ancestry lookup records admit-next; tick waits for the same-head follow-up then admits once", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    let failCompare = true;
    const { api, calls } = liveGithub({
      pulls: replayPulls(),
      behind: replayBehind,
      compare: async (_o, _r, basehead) => {
        const head = basehead.split("...")[1] ?? "";
        if (failCompare && head === "head-1371") {
          throw new Error("GitHub GET /repos/o/r/compare/base-tip...head-1371 → 503");
        }
        return { behind_by: replayBehind(head) };
      },
    });
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1371"),
      delivery: "d1",
      api: api as never,
      policy,
      slots,
      log: () => undefined,
      nowMs: 1_000,
      enqueue: async () => ({ queued: true, key: "k" }),
    });
    expect(outcome.outcome).toBe("deferred");
    expect(await slots.listAdmitNextDue(1_000)).toHaveLength(1);

    // Restart: a fresh store instance over the same durable obligation would
    // be used on PostgreSQL; the memory store keeps the row in place.
    failCompare = false;
    let followUpActive = true;
    const hasPendingFollowUp = async (_o: string, _r: string, prNumber: number, headSha: string) =>
      followUpActive && prNumber === 1371 && headSha === "head-1371";
    const enqueued: IssueJob[] = [];
    const tick = (nowMs: number) =>
      expireStrictRefreshSlotsOnTick({
        slots,
        api: api as never,
        policy,
        enqueueIssue: async (job) => {
          enqueued.push(job);
          return { queued: true, key: `k-${job.prNumber}` };
        },
        hasPendingFollowUp,
        log: () => undefined,
        nowMs,
      });

    await tick(2_000);
    expect(enqueued).toHaveLength(0);
    const due = 2_000 + admitNextBackoffMs(0);
    expect(await slots.listAdmitNextDue(due - 1)).toHaveLength(0);
    expect(await slots.listAdmitNextDue(due)).toHaveLength(1);

    // Ticks before the due time make no forge calls.
    const before = calls.compareCommits ?? 0;
    await tick(3_000);
    await tick(due - 1);
    expect(calls.compareCommits ?? 0).toBe(before);
    expect(enqueued).toHaveLength(0);

    // Follow-up ends without pushing a new head: one refresh at the due tick,
    // without another webhook, and the obligation is consumed.
    followUpActive = false;
    await tick(due);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(1371);
    expect(enqueued[0]?.strictBaseSha).toBe("base-tip");
    expect(await slots.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);
  });

  test("a later failed status lookup survives admitting a ready sibling and holder release", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    let failStatus = true;
    const pulls = [...replayPulls(), pull(1380)];
    const { api } = liveGithub({
      pulls,
      behind: behindMap({ "head-1371": 2, "head-1380": 2 }),
      statuses: (head) => {
        if (failStatus && head === "head-1380") {
          throw new Error("GitHub GET /repos/o/r/commits/head-1380/status → 503");
        }
        return [reviewCheck("success")];
      },
    });
    const result = await shouldEnqueueStrictRefreshOnPush(pushPayload(), policy, api, undefined, slots, 1_000);
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0]?.prNumber).toBe(1371);
    const held = await slots.getSlot("o", "r", "main");
    expect(held?.prNumber).toBe(1371);
    expect(held?.admitNextDeferred).toBe(true);

    // The holder's job ends terminally: the sibling deferral becomes a due
    // admit-next obligation instead of dying with the release.
    expect(
      await releaseStrictSlotForTerminalJob({
        slots,
        owner: "o",
        repo: "r",
        prNumber: 1371,
        headSha: "head-1371",
        baseSha: "base-tip",
        reason: "no-changes",
        nowMs: 4_000,
      })
    ).toBe(true);
    expect(await slots.listAdmitNextDue(4_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);

    failStatus = false;
    const enqueued: IssueJob[] = [];
    await expireStrictRefreshSlotsOnTick({
      slots,
      api: api as never,
      policy,
      enqueueIssue: async (job) => {
        enqueued.push(job);
        return { queued: true, key: `k-${job.prNumber}` };
      },
      log: () => undefined,
      nowMs: 5_000,
    });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(1380);
  });

  test("review success keeps a later failed lookup deferred after admitting a sibling", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    const pulls = [...replayPulls(), pull(1380)];
    const { api } = liveGithub({
      pulls,
      behind: behindMap({ "head-1371": 2, "head-1380": 2 }),
      statuses: (head) => {
        if (head === "head-1380") throw new Error("GitHub GET /repos/o/r/commits/head-1380/status → 503");
        return [reviewCheck("success")];
      },
    });
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1371"),
      delivery: "d1",
      api: api as never,
      policy,
      slots,
      log: () => undefined,
      nowMs: 1_000,
      enqueue: async (job) => ({ queued: true, key: `strict:${job.prNumber}` }),
    });
    expect(outcome.outcome).toBe("queued");
    const held = await slots.getSlot("o", "r", "main");
    expect(held?.prNumber).toBe(1371);
    expect(held?.admitNextDeferred).toBe(true);
    await slots.releaseIfHolder("o", "r", "main", 1371, "head-1371", { nowMs: 4_000 });
    expect(await slots.listAdmitNextDue(4_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);
  });

  test("a disarmed PR earns no refresh and the obligation is consumed conclusively", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    let disarmed = false;
    const pulls = replayPulls();
    const { api } = liveGithub({
      pulls,
      behind: replayBehind,
      compare: async (_o, _r, basehead) => {
        const head = basehead.split("...")[1] ?? "";
        if (disarmed && head === "head-1371") return { behind_by: 0 };
        return { behind_by: replayBehind(head) };
      },
    });
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1371"),
      delivery: "d1",
      api: api as never,
      policy,
      slots,
      log: () => undefined,
      nowMs: 1_000,
      enqueue: async () => ({ queued: true, key: "k" }),
    });
    expect(outcome.outcome).toBe("queued");
    await slots.release("o", "r", "main", { nowMs: 1_100 });
    // Free target with a lazy obligation again after the follow-up was
    // disarmed by a human.
    disarmed = true;
    const target = pulls.find((pr) => pr.number === 1371);
    if (target) target.autoMergeEnabled = false;
    await slots.ensureAdmitNextDue("o", "r", "main", 1_500);
    const enqueued: IssueJob[] = [];
    await expireStrictRefreshSlotsOnTick({
      slots,
      api: api as never,
      policy,
      enqueueIssue: async (job) => {
        enqueued.push(job);
        return { queued: true, key: `k-${job.prNumber}` };
      },
      log: () => undefined,
      nowMs: 2_000,
    });
    expect(enqueued).toHaveLength(0);
    expect(await slots.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);
  });

  test("missing branch or failed admit-next recording reports failure for redelivery", async () => {
    const pulls = replayPulls();
    pulls[0] = pull(1363, { base: { ref: "", sha: "base-old" } });
    const { api } = liveGithub({
      pulls,
      behind: replayBehind,
      list: async () => {
        throw new Error("GitHub GET /repos/o/r/pulls → 503");
      },
      repo: async () => {
        throw new Error("GitHub GET /repos/o/r → 503");
      },
    });
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1363"),
      delivery: "d1",
      api: api as never,
      policy,
      slots: new MemoryStrictRefreshSlotStore(),
      log: () => undefined,
      enqueue: async () => ({ queued: true, key: "k" }),
    });
    expect(outcome.outcome).toBe("failed");

    const slots = new MemoryStrictRefreshSlotStore();
    const failingSlots = Object.assign(Object.create(slots), {
      ensureAdmitNextDeferred: async () => {
        throw new Error("slot store down");
      },
    });
    const { api: okApi } = liveGithub({
      pulls: replayPulls(),
      behind: replayBehind,
      compare: async () => {
        throw new Error("GitHub GET /repos/o/r/compare/base-tip...head-1371 → 503");
      },
    });
    const failed = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1371"),
      delivery: "d1",
      api: okApi as never,
      policy,
      slots: failingSlots as never,
      log: () => undefined,
      enqueue: async () => ({ queued: true, key: "k" }),
    });
    expect(failed.outcome).toBe("failed");
  });

  test("an enqueue failure keeps the admitted intent", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    const { api } = liveGithub({ pulls: replayPulls(), behind: replayBehind });
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1371"),
      delivery: "d1",
      api: api as never,
      policy,
      slots,
      log: () => undefined,
      enqueue: async () => {
        throw new Error("queue down");
      },
    });
    expect(outcome.outcome).toBe("failed");
    const held = await slots.getSlot("o", "r", "main");
    expect(held?.prNumber).toBe(1371);
    expect(held?.pendingJob?.prNumber).toBe(1371);
  });

  test("a repository lookup failure defers on the PR base ref", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    const { api } = liveGithub({
      pulls: replayPulls(),
      behind: replayBehind,
      repo: async () => {
        throw new Error("GitHub GET /repos/o/r → 503");
      },
    });
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1371"),
      delivery: "d1",
      api: api as never,
      policy,
      slots,
      log: () => undefined,
      nowMs: 1_000,
      enqueue: async () => ({ queued: true, key: "k" }),
    });
    expect(outcome.outcome).toBe("deferred");
    expect(await slots.listAdmitNextDue(1_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);
  });

  test("a repository lookup failure with a held slot sets the deferred flag and keeps the holder", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 1363,
      headSha: "head-1363",
      baseSha: "base-old",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    const { api } = liveGithub({
      pulls: replayPulls(),
      behind: replayBehind,
      repo: async () => {
        throw new Error("GitHub GET /repos/o/r → 503");
      },
    });
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1371"),
      delivery: "d1",
      api: api as never,
      policy,
      slots,
      log: () => undefined,
      nowMs: 2_000,
      enqueue: async () => ({ queued: true, key: "k" }),
    });
    expect(outcome.outcome).toBe("deferred");
    const held = await slots.getSlot("o", "r", "main");
    expect(held?.prNumber).toBe(1363);
    expect(held?.admitNextDeferred).toBe(true);
    expect(await slots.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);
    await slots.releaseIfHolder("o", "r", "main", 1363, "head-1363", { nowMs: 3_000 });
    expect(await slots.listAdmitNextDue(3_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);
  });

  test("a list lookup failure with a held slot sets the deferred flag and keeps the holder", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 1363,
      headSha: "head-1363",
      baseSha: "base-old",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    const { api } = liveGithub({
      pulls: replayPulls(),
      behind: replayBehind,
      list: async () => {
        throw new Error("GitHub GET /repos/o/r/pulls → 503");
      },
    });
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1371"),
      delivery: "d1",
      api: api as never,
      policy,
      slots,
      log: () => undefined,
      nowMs: 2_000,
      enqueue: async () => ({ queued: true, key: "k" }),
    });
    expect(outcome.outcome).toBe("deferred");
    const held = await slots.getSlot("o", "r", "main");
    expect(held?.prNumber).toBe(1363);
    expect(held?.admitNextDeferred).toBe(true);
    await slots.releaseIfHolder("o", "r", "main", 1363, "head-1363", { nowMs: 3_000 });
    expect(await slots.listAdmitNextDue(3_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);
  });

  test("a push scan list failure with a held slot sets the deferred flag and keeps the holder", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 1363,
      headSha: "head-1363",
      baseSha: "base-old",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    const { api } = liveGithub({
      pulls: replayPulls(),
      behind: replayBehind,
      list: async () => {
        throw new Error("GitHub GET /repos/o/r/pulls → 503");
      },
    });
    const result = await shouldEnqueueStrictRefreshOnPush(pushPayload(), policy, api as never, undefined, slots, 1_000);
    expect(result.jobs).toHaveLength(0);
    expect(result.deferred).toBe(true);
    expect(result.deferFailure).toBeUndefined();
    const held = await slots.getSlot("o", "r", "main");
    expect(held?.prNumber).toBe(1363);
    expect(held?.admitNextDeferred).toBe(true);
    await slots.releaseIfHolder("o", "r", "main", 1363, "head-1363", { nowMs: 2_000 });
    expect(await slots.listAdmitNextDue(2_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);
  });

  test("a sibling deferral write failure reports failure and keeps the admitted intent", async () => {
    class RejectingDeferralStore extends MemoryStrictRefreshSlotStore {
      override async ensureAdmitNextDeferred(): Promise<boolean> {
        throw new Error("strict_refresh_slots write failed");
      }
    }
    const slots = new RejectingDeferralStore();
    const pulls = [...replayPulls(), pull(1380)];
    const { api } = liveGithub({
      pulls,
      behind: behindMap({ "head-1371": 2, "head-1380": 2 }),
      statuses: (head) => {
        if (head === "head-1380") throw new Error("GitHub GET /repos/o/r/commits/head-1380/status → 503");
        return [reviewCheck("success")];
      },
    });
    const queued: IssueJob[] = [];
    const outcome = await enqueueStrictRefreshForGreenReview({
      rawBody: statusPayload("head-1371"),
      delivery: "d1",
      api: api as never,
      policy,
      slots,
      log: () => undefined,
      nowMs: 1_000,
      enqueue: async (job) => {
        queued.push(job);
        return { queued: true, key: `strict:${job.prNumber}` };
      },
    });
    expect(outcome.outcome).toBe("failed");
    expect(queued).toHaveLength(0);
    const held = await slots.getSlot("o", "r", "main");
    expect(held?.prNumber).toBe(1371);
    expect(held?.pendingJob?.prNumber).toBe(1371);
    expect(held?.admitNextDeferred).toBeUndefined();
  });

  test("a due-retry drain keeps retrying a failed sibling deferral after queueing the holder", async () => {
    class FlakyDeferralStore extends MemoryStrictRefreshSlotStore {
      failDeferral = true;
      override async ensureAdmitNextDeferred(
        owner: string,
        repo: string,
        baseBranch: string,
        nowMs?: number
      ): Promise<boolean> {
        if (this.failDeferral) throw new Error("strict_refresh_slots write failed");
        return super.ensureAdmitNextDeferred(owner, repo, baseBranch, nowMs);
      }
    }
    const slots = new FlakyDeferralStore();
    const pending = pendingJob(1371);
    await slots.tryAdmit(
      {
        owner: "o",
        repo: "r",
        baseBranch: "main",
        prNumber: 1371,
        headSha: "head-1371",
        baseSha: "base-old",
        admittedAtMs: 1_000,
        updatedAtMs: 1_000,
      },
      pending
    );
    const held = await slots.getSlot("o", "r", "main");
    await slots.setRetry(
      "o",
      "r",
      "main",
      held?.generation ?? 1,
      "strict-refresh-retry:1:500",
      2_000,
      "503",
      2_000,
      pending
    );
    let failStatus = true;
    let behind1371 = 2;
    const { api } = liveGithub({
      pulls: [...replayPulls(), pull(1380)],
      behind: (head) => (head === "head-1371" ? behind1371 : head === "head-1380" ? 2 : 0),
      statuses: (head) => {
        if (failStatus && head === "head-1380") throw new Error("GitHub status → 503");
        return [reviewCheck("success")];
      },
    });
    const enqueued: IssueJob[] = [];
    const tick = (nowMs: number) =>
      expireStrictRefreshSlotsOnTick({
        slots,
        api: api as never,
        policy,
        enqueueIssue: async (job) => {
          enqueued.push(job);
          return { queued: true, key: `k-${job.prNumber}` };
        },
        log: () => undefined,
        nowMs,
      });

    const first = await tick(2_000);
    expect(first.enqueued).toBe(1);
    expect(enqueued[0]?.prNumber).toBe(1371);
    expect(enqueued[0]?.strictBaseSha).toBe("base-tip");
    const retrying = await slots.getSlot("o", "r", "main");
    expect(retrying?.phase).toBe("retry");
    expect(retrying?.pendingJob?.prNumber).toBe(1371);
    expect(retrying?.dueAtMs).toBe(2_000 + 60_000);
    expect(retrying?.admitNextDeferred).toBeUndefined();

    slots.failDeferral = false;
    await tick(retrying?.dueAtMs ?? 0);
    const deferred = await slots.getSlot("o", "r", "main");
    expect(deferred?.admitNextDeferred).toBe(true);
    await slots.releaseIfHolder("o", "r", "main", 1371, "head-1371", { nowMs: 70_000 });
    expect(await slots.listAdmitNextDue(70_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);

    failStatus = false;
    behind1371 = 0;
    await tick(70_000);
    expect(enqueued.at(-1)?.prNumber).toBe(1380);
  });

  test("a due-retry drain keeps the admitted intent when retry and deferral writes both fail", async () => {
    class DoubleFailStore extends MemoryStrictRefreshSlotStore {
      failWrites = false;
      override async setRetry(...args: Parameters<MemoryStrictRefreshSlotStore["setRetry"]>): Promise<boolean> {
        if (this.failWrites) throw new Error("strict_refresh_slots write failed");
        return super.setRetry(...args);
      }
      override async ensureAdmitNextDeferred(
        owner: string,
        repo: string,
        baseBranch: string,
        nowMs?: number
      ): Promise<boolean> {
        if (this.failWrites) throw new Error("strict_refresh_slots write failed");
        return super.ensureAdmitNextDeferred(owner, repo, baseBranch, nowMs);
      }
    }
    const slots = new DoubleFailStore();
    const pending = pendingJob(1371);
    await slots.tryAdmit(
      {
        owner: "o",
        repo: "r",
        baseBranch: "main",
        prNumber: 1371,
        headSha: "head-1371",
        baseSha: "base-old",
        admittedAtMs: 1_000,
        updatedAtMs: 1_000,
      },
      pending
    );
    const held = await slots.getSlot("o", "r", "main");
    await slots.setRetry(
      "o",
      "r",
      "main",
      held?.generation ?? 1,
      "strict-refresh-retry:1:500",
      2_000,
      "503",
      2_000,
      pending
    );
    slots.failWrites = true;
    let failStatus = true;
    let behind1371 = 2;
    const { api } = liveGithub({
      pulls: [...replayPulls(), pull(1380)],
      behind: (head) => (head === "head-1371" ? behind1371 : head === "head-1380" ? 2 : 0),
      statuses: (head) => {
        if (failStatus && head === "head-1380") throw new Error("GitHub status → 503");
        return [reviewCheck("success")];
      },
    });
    const enqueued: IssueJob[] = [];
    const tick = (nowMs: number) =>
      expireStrictRefreshSlotsOnTick({
        slots,
        api: api as never,
        policy,
        enqueueIssue: async (job) => {
          enqueued.push(job);
          return { queued: true, key: `k-${job.prNumber}` };
        },
        log: () => undefined,
        nowMs,
      });

    const first = await tick(2_000);
    expect(first.enqueued).toBe(1);
    expect(enqueued[0]?.prNumber).toBe(1371);
    const kept = await slots.getSlot("o", "r", "main");
    expect(kept?.prNumber).toBe(1371);
    expect(kept?.pendingJob?.prNumber).toBe(1371);
    expect(kept?.admitNextDeferred).toBeUndefined();

    slots.failWrites = false;
    failStatus = false;
    behind1371 = 0;
    await tick(2_001);
    expect(enqueued.at(-1)?.prNumber).toBe(1380);
  });

  test("a slot-expiry drain keeps the admitted intent when retry and deferral writes both fail", async () => {
    class DoubleFailStore extends MemoryStrictRefreshSlotStore {
      failWrites = true;
      override async setRetry(...args: Parameters<MemoryStrictRefreshSlotStore["setRetry"]>): Promise<boolean> {
        if (this.failWrites) throw new Error("strict_refresh_slots write failed");
        return super.setRetry(...args);
      }
      override async ensureAdmitNextDeferred(
        owner: string,
        repo: string,
        baseBranch: string,
        nowMs?: number
      ): Promise<boolean> {
        if (this.failWrites) throw new Error("strict_refresh_slots write failed");
        return super.ensureAdmitNextDeferred(owner, repo, baseBranch, nowMs);
      }
    }
    const slots = new DoubleFailStore();
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 1363,
      headSha: "head-1363",
      baseSha: "base-old",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    let failStatus = true;
    let behind1371 = 2;
    const { api } = liveGithub({
      pulls: [...replayPulls(), pull(1380)],
      behind: (head) => (head === "head-1371" ? behind1371 : head === "head-1380" ? 2 : 0),
      statuses: (head) => {
        if (failStatus && head === "head-1380") throw new Error("GitHub status → 503");
        return [reviewCheck("success")];
      },
    });
    const enqueued: IssueJob[] = [];
    const tick = (nowMs: number) =>
      expireStrictRefreshSlotsOnTick({
        slots,
        api: api as never,
        policy,
        enqueueIssue: async (job) => {
          enqueued.push(job);
          return { queued: true, key: `k-${job.prNumber}` };
        },
        log: () => undefined,
        nowMs,
      });
    const expiredAt = 1_000 + STRICT_REFRESH_SLOT_TIMEOUT_MS + 1;

    const first = await tick(expiredAt);
    expect(first.enqueued).toBe(1);
    expect(enqueued[0]?.prNumber).toBe(1371);
    const kept = await slots.getSlot("o", "r", "main");
    expect(kept?.prNumber).toBe(1371);
    expect(kept?.pendingJob?.prNumber).toBe(1371);
    expect(kept?.admitNextDeferred).toBeUndefined();

    // The next engine tick drains the retained pending intent before the
    // holder settles: while writes still fail it keeps the marker, and once
    // the store recovers it converts the marker into the durable flag instead
    // of clearing the sibling obligation.
    await tick(expiredAt + 500);
    const stillKept = await slots.getSlot("o", "r", "main");
    expect(stillKept?.pendingJob?.prNumber).toBe(1371);
    expect(stillKept?.admitNextDeferred).toBeUndefined();
    slots.failWrites = false;
    await tick(expiredAt + 1_000);
    const converted = await slots.getSlot("o", "r", "main");
    expect(converted?.prNumber).toBe(1371);
    expect(converted?.pendingJob).toBeUndefined();
    expect(converted?.admitNextDeferred).toBe(true);

    // The holder job ends without pushing: the converted intent still
    // becomes a due admit-next obligation and admits the sibling without
    // another webhook.
    expect(
      await releaseStrictSlotForTerminalJob({
        slots,
        owner: "o",
        repo: "r",
        prNumber: 1371,
        headSha: "head-1371",
        baseSha: "base-tip",
        reason: "no-changes",
        nowMs: expiredAt + 1_500,
      })
    ).toBe(true);
    expect(await slots.listAdmitNextDue(expiredAt + 1_500)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);

    failStatus = false;
    behind1371 = 0;
    await tick(expiredAt + 2_500);
    expect(enqueued.at(-1)?.prNumber).toBe(1380);
  });

  test("an admit-next drain keeps the admitted intent when retry and deferral writes both fail", async () => {
    class DoubleFailStore extends MemoryStrictRefreshSlotStore {
      failWrites = true;
      override async setRetry(...args: Parameters<MemoryStrictRefreshSlotStore["setRetry"]>): Promise<boolean> {
        if (this.failWrites) throw new Error("strict_refresh_slots write failed");
        return super.setRetry(...args);
      }
      override async ensureAdmitNextDeferred(
        owner: string,
        repo: string,
        baseBranch: string,
        nowMs?: number
      ): Promise<boolean> {
        if (this.failWrites) throw new Error("strict_refresh_slots write failed");
        return super.ensureAdmitNextDeferred(owner, repo, baseBranch, nowMs);
      }
    }
    const slots = new DoubleFailStore();
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    let failStatus = true;
    let behind1371 = 2;
    const { api } = liveGithub({
      pulls: [...replayPulls(), pull(1380)],
      behind: (head) => (head === "head-1371" ? behind1371 : head === "head-1380" ? 2 : 0),
      statuses: (head) => {
        if (failStatus && head === "head-1380") throw new Error("GitHub status → 503");
        return [reviewCheck("success")];
      },
    });
    const enqueued: IssueJob[] = [];
    const tick = (nowMs: number) =>
      expireStrictRefreshSlotsOnTick({
        slots,
        api: api as never,
        policy,
        enqueueIssue: async (job) => {
          enqueued.push(job);
          return { queued: true, key: `k-${job.prNumber}` };
        },
        log: () => undefined,
        nowMs,
      });

    const first = await tick(1_000);
    expect(first.enqueued).toBe(1);
    expect(enqueued[0]?.prNumber).toBe(1371);
    expect(enqueued[0]?.strictBaseSha).toBe("base-tip");
    const kept = await slots.getSlot("o", "r", "main");
    expect(kept?.prNumber).toBe(1371);
    expect(kept?.pendingJob?.prNumber).toBe(1371);
    expect(kept?.admitNextDeferred).toBeUndefined();

    // The next tick drains the retained pending intent before the admitted
    // job settles: while writes still fail it keeps the marker, and once the
    // store recovers it converts the marker instead of clearing it.
    await tick(1_001);
    const stillKept = await slots.getSlot("o", "r", "main");
    expect(stillKept?.pendingJob?.prNumber).toBe(1371);
    expect(stillKept?.admitNextDeferred).toBeUndefined();
    slots.failWrites = false;
    await tick(1_002);
    const converted = await slots.getSlot("o", "r", "main");
    expect(converted?.prNumber).toBe(1371);
    expect(converted?.pendingJob).toBeUndefined();
    expect(converted?.admitNextDeferred).toBe(true);

    // The admitted holder ends without pushing: the sibling deferral becomes
    // due and is admitted without another webhook.
    expect(
      await releaseStrictSlotForTerminalJob({
        slots,
        owner: "o",
        repo: "r",
        prNumber: 1371,
        headSha: "head-1371",
        baseSha: "base-tip",
        reason: "no-changes",
        nowMs: 2_000,
      })
    ).toBe(true);
    expect(await slots.listAdmitNextDue(2_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);

    failStatus = false;
    behind1371 = 0;
    await tick(2_000);
    expect(enqueued.at(-1)?.prNumber).toBe(1380);
  });

  test("a slot-expiry drain keeps retrying a failed sibling deferral after queueing the next holder", async () => {
    class FlakyDeferralStore extends MemoryStrictRefreshSlotStore {
      failDeferral = true;
      override async ensureAdmitNextDeferred(
        owner: string,
        repo: string,
        baseBranch: string,
        nowMs?: number
      ): Promise<boolean> {
        if (this.failDeferral) throw new Error("strict_refresh_slots write failed");
        return super.ensureAdmitNextDeferred(owner, repo, baseBranch, nowMs);
      }
    }
    const slots = new FlakyDeferralStore();
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 1363,
      headSha: "head-1363",
      baseSha: "base-old",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    let failStatus = true;
    let behind1371 = 2;
    const { api } = liveGithub({
      pulls: [...replayPulls(), pull(1380)],
      behind: (head) => (head === "head-1371" ? behind1371 : head === "head-1380" ? 2 : 0),
      statuses: (head) => {
        if (failStatus && head === "head-1380") throw new Error("GitHub status → 503");
        return [reviewCheck("success")];
      },
    });
    const enqueued: IssueJob[] = [];
    const tick = (nowMs: number) =>
      expireStrictRefreshSlotsOnTick({
        slots,
        api: api as never,
        policy,
        enqueueIssue: async (job) => {
          enqueued.push(job);
          return { queued: true, key: `k-${job.prNumber}` };
        },
        log: () => undefined,
        nowMs,
      });
    const expiredAt = 1_000 + STRICT_REFRESH_SLOT_TIMEOUT_MS + 1;

    const first = await tick(expiredAt);
    expect(first.enqueued).toBe(1);
    expect(enqueued[0]?.prNumber).toBe(1371);
    const retrying = await slots.getSlot("o", "r", "main");
    expect(retrying?.prNumber).toBe(1371);
    expect(retrying?.phase).toBe("retry");
    expect(retrying?.pendingJob?.prNumber).toBe(1371);
    expect(retrying?.dueAtMs).toBe(expiredAt + 30_000);
    expect(retrying?.admitNextDeferred).toBeUndefined();

    slots.failDeferral = false;
    await tick(retrying?.dueAtMs ?? 0);
    const deferred = await slots.getSlot("o", "r", "main");
    expect(deferred?.admitNextDeferred).toBe(true);
    await slots.releaseIfHolder("o", "r", "main", 1371, "head-1371", { nowMs: expiredAt + 30_001 });
    expect(await slots.listAdmitNextDue(expiredAt + 30_001)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);

    failStatus = false;
    behind1371 = 0;
    await tick(expiredAt + 30_001);
    expect(enqueued.at(-1)?.prNumber).toBe(1380);
  });

  test("releasing a holder preserves a scheduled deferral retry as an admit-next obligation", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    const pending = pendingJob(1371);
    await slots.tryAdmit(
      {
        owner: "o",
        repo: "r",
        baseBranch: "main",
        prNumber: 1371,
        headSha: "head-1371",
        baseSha: "base-tip",
        admittedAtMs: 1_000,
        updatedAtMs: 1_000,
      },
      pending
    );
    const held = await slots.getSlot("o", "r", "main");
    await slots.setRetry(
      "o",
      "r",
      "main",
      held?.generation ?? 1,
      "strict-refresh-retry:1:500",
      2_000,
      "sibling deferral not recorded",
      1_000,
      pending
    );
    expect(await slots.releaseIfHolder("o", "r", "main", 1371, "head-1371", { nowMs: 2_000 })).toBe(true);
    expect(await slots.listAdmitNextDue(2_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);
  });

  test("a slot-expiry drain with no ready candidate keeps the expired slot until the deferral is recorded", async () => {
    class FlakyDeferralStore extends MemoryStrictRefreshSlotStore {
      failDeferral = true;
      override async ensureAdmitNextDeferred(
        owner: string,
        repo: string,
        baseBranch: string,
        nowMs?: number
      ): Promise<boolean> {
        if (this.failDeferral) throw new Error("strict_refresh_slots write failed");
        return super.ensureAdmitNextDeferred(owner, repo, baseBranch, nowMs);
      }
    }
    const slots = new FlakyDeferralStore();
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 1363,
      headSha: "head-1363",
      baseSha: "base-old",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    const { api } = liveGithub({
      pulls: [...replayPulls(), pull(1380)],
      behind: (head) => (head === "head-1380" ? 2 : 0),
      statuses: (head) => {
        if (head === "head-1380") throw new Error("GitHub status → 503");
        return [reviewCheck("success")];
      },
    });
    const tick = (nowMs: number) =>
      expireStrictRefreshSlotsOnTick({
        slots,
        api: api as never,
        policy,
        enqueueIssue: async () => ({ queued: true, key: "k" }),
        log: () => undefined,
        nowMs,
      });
    const expiredAt = 1_000 + STRICT_REFRESH_SLOT_TIMEOUT_MS + 1;

    const first = await tick(expiredAt);
    expect(first.enqueued).toBe(0);
    const kept = await slots.getSlot("o", "r", "main");
    expect(kept?.prNumber).toBe(1363);
    expect(kept?.admitNextDeferred).toBeUndefined();

    slots.failDeferral = false;
    await tick(expiredAt + 1);
    expect(await slots.getSlot("o", "r", "main")).toBeUndefined();
    expect(await slots.listAdmitNextDue(FAR_FUTURE_MS)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);
  });

  test("a slot-expiry drain re-records a failed deferral when the free row is gone", async () => {
    class FailTwiceStore extends MemoryStrictRefreshSlotStore {
      failures = 2;
      override async ensureAdmitNextDeferred(
        owner: string,
        repo: string,
        baseBranch: string,
        nowMs?: number
      ): Promise<boolean> {
        if (this.failures > 0) {
          this.failures -= 1;
          throw new Error("strict_refresh_slots write failed");
        }
        return super.ensureAdmitNextDeferred(owner, repo, baseBranch, nowMs);
      }
    }
    const slots = new FailTwiceStore();
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 1363,
      headSha: "head-1363",
      baseSha: "base-old",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    const { api } = liveGithub({
      pulls: [...replayPulls(), pull(1380)],
      behind: (head) => (head === "head-1380" ? 2 : 0),
      statuses: (head) => {
        if (head === "head-1380") throw new Error("GitHub status → 503");
        return [reviewCheck("success")];
      },
    });
    const expiredAt = 1_000 + STRICT_REFRESH_SLOT_TIMEOUT_MS + 1;
    const enqueued: IssueJob[] = [];
    await expireStrictRefreshSlotsOnTick({
      slots,
      api: api as never,
      policy,
      enqueueIssue: async (job) => {
        enqueued.push(job);
        return { queued: true, key: `k-${job.prNumber}` };
      },
      log: () => undefined,
      nowMs: expiredAt,
    });
    expect(enqueued).toHaveLength(0);
    const kept = await slots.getSlot("o", "r", "main");
    expect(kept?.prNumber).toBe(1363);
    expect(kept?.admitNextDeferred).toBe(true);
    await slots.releaseIfHolder("o", "r", "main", 1363, "head-1363", { nowMs: expiredAt + 1 });
    expect(await slots.listAdmitNextDue(expiredAt + 1)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);
  });

  test("an admit-next drain consumed mid-scan re-records the deferred sibling obligation", async () => {
    const slots = new MemoryStrictRefreshSlotStore();
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    let failCompare = true;
    let admittedMidScan = false;
    const { api, calls } = liveGithub({
      pulls: replayPulls(),
      behind: replayBehind,
      compare: async (_o, _r, basehead) => {
        const head = basehead.split("...")[1] ?? "";
        if (failCompare && head === "head-1371") {
          throw new Error("GitHub GET /repos/o/r/compare/base-tip...head-1371 → 503");
        }
        return { behind_by: replayBehind(head) };
      },
      repo: async () => {
        // A concurrent webhook admits the current holder while the drain
        // awaits getRepo, and its enqueue clears the holder's pending intent.
        if (!admittedMidScan) {
          admittedMidScan = true;
          expect(
            await slots.tryAdmit(
              {
                owner: "o",
                repo: "r",
                baseBranch: "main",
                prNumber: 1363,
                headSha: "head-1363",
                baseSha: "base-tip",
                admittedAtMs: 2_000,
                updatedAtMs: 2_000,
              },
              pendingJob(1363)
            )
          ).toBe(true);
          await slots.clearPending("o", "r", "main", 1363, "head-1363");
        }
        return repoInfo;
      },
    });
    const logs: string[] = [];
    const enqueued: IssueJob[] = [];
    const tick = (nowMs: number) =>
      expireStrictRefreshSlotsOnTick({
        slots,
        api: api as never,
        policy,
        enqueueIssue: async (job) => {
          enqueued.push(job);
          return { queued: true, key: `k-${job.prNumber}` };
        },
        log: (message) => logs.push(message),
        nowMs,
      });

    await tick(2_000);
    expect(enqueued).toHaveLength(0);
    // The mid-scan holder was current and released with no pending intent, so
    // the consumed admit-next row had to be re-recorded and backed off.
    expect(await slots.getSlot("o", "r", "main")).toBeUndefined();
    const due = 2_000 + admitNextBackoffMs(0);
    expect(await slots.listAdmitNextDue(due - 1)).toHaveLength(0);
    expect(await slots.listAdmitNextDue(due)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);
    expect(logs.some((m) => m.includes("admit-next kept") && m.includes(new Date(due).toISOString()))).toBe(true);

    // The backing-off obligation rechecks without another webhook and admits
    // the behind sibling once its compare recovers.
    failCompare = false;
    const before = calls.compareCommits ?? 0;
    await tick(due - 1);
    expect(calls.compareCommits ?? 0).toBe(before);
    await tick(due);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(1371);
    expect(enqueued[0]?.strictBaseSha).toBe("base-tip");
    expect(await slots.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);
  });

  test("an admit-next drain keeps retrying a failed sibling deferral after queueing the admitted holder", async () => {
    class FlakyDeferralStore extends MemoryStrictRefreshSlotStore {
      failDeferral = true;
      override async ensureAdmitNextDeferred(
        owner: string,
        repo: string,
        baseBranch: string,
        nowMs?: number
      ): Promise<boolean> {
        if (this.failDeferral) throw new Error("strict_refresh_slots write failed");
        return super.ensureAdmitNextDeferred(owner, repo, baseBranch, nowMs);
      }
    }
    const slots = new FlakyDeferralStore();
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    let failStatus = true;
    let behind1371 = 2;
    const { api } = liveGithub({
      pulls: [...replayPulls(), pull(1380)],
      behind: (head) => (head === "head-1371" ? behind1371 : head === "head-1380" ? 2 : 0),
      statuses: (head) => {
        if (failStatus && head === "head-1380") throw new Error("GitHub status → 503");
        return [reviewCheck("success")];
      },
    });
    const enqueued: IssueJob[] = [];
    const tick = (nowMs: number) =>
      expireStrictRefreshSlotsOnTick({
        slots,
        api: api as never,
        policy,
        enqueueIssue: async (job) => {
          enqueued.push(job);
          return { queued: true, key: `k-${job.prNumber}` };
        },
        log: () => undefined,
        nowMs,
      });

    const first = await tick(1_000);
    expect(first.enqueued).toBe(1);
    expect(enqueued[0]?.prNumber).toBe(1371);
    expect(enqueued[0]?.strictBaseSha).toBe("base-tip");
    const retrying = await slots.getSlot("o", "r", "main");
    expect(retrying?.prNumber).toBe(1371);
    expect(retrying?.phase).toBe("retry");
    expect(retrying?.pendingJob?.prNumber).toBe(1371);
    expect(retrying?.dueAtMs).toBe(1_000 + 30_000);
    expect(retrying?.admitNextDeferred).toBeUndefined();

    slots.failDeferral = false;
    await tick(retrying?.dueAtMs ?? 0);
    const deferred = await slots.getSlot("o", "r", "main");
    expect(deferred?.admitNextDeferred).toBe(true);
    await slots.releaseIfHolder("o", "r", "main", 1371, "head-1371", { nowMs: 40_000 });
    expect(await slots.listAdmitNextDue(40_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);

    failStatus = false;
    behind1371 = 0;
    await tick(40_000);
    expect(enqueued.at(-1)?.prNumber).toBe(1380);
  });

  test("an admit-next drain does not overwrite a holder that changed while its job was queued", async () => {
    class FlakyDeferralStore extends MemoryStrictRefreshSlotStore {
      deferralFailures = 1;
      override async ensureAdmitNextDeferred(
        owner: string,
        repo: string,
        baseBranch: string,
        nowMs?: number
      ): Promise<boolean> {
        if (this.deferralFailures > 0) {
          this.deferralFailures -= 1;
          throw new Error("strict_refresh_slots write failed");
        }
        return super.ensureAdmitNextDeferred(owner, repo, baseBranch, nowMs);
      }
    }
    const slots = new FlakyDeferralStore();
    await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
    let failStatus = true;
    const { api } = liveGithub({
      pulls: [...replayPulls(), pull(1380)],
      behind: (head) => (head === "head-1371" || head === "head-1380" ? 2 : 0),
      statuses: (head) => {
        if (failStatus && head === "head-1380") throw new Error("GitHub status → 503");
        return [reviewCheck("success")];
      },
    });
    const enqueued: IssueJob[] = [];
    await expireStrictRefreshSlotsOnTick({
      slots,
      api: api as never,
      policy,
      enqueueIssue: async (job) => {
        enqueued.push(job);
        // A concurrent webhook hands the slot to another PR before the tick
        // finishes preserving the failed sibling deferral.
        expect(
          await slots.handoff("o", "r", "main", {
            expectedPrNumber: 1371,
            next: {
              owner: "o",
              repo: "r",
              baseBranch: "main",
              prNumber: 1380,
              headSha: "head-1380",
              baseSha: "base-tip",
              admittedAtMs: 1_500,
              updatedAtMs: 1_500,
            },
            pendingJob: { ...pendingJob(1380), baseSha: "base-tip" },
            nowMs: 1_500,
          })
        ).toBe(true);
        return { queued: true, key: `k-${job.prNumber}` };
      },
      log: () => undefined,
      nowMs: 1_000,
    });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(1371);
    failStatus = false;
    const held = await slots.getSlot("o", "r", "main");
    expect(held?.prNumber).toBe(1380);
    expect(held?.phase).not.toBe("retry");
    expect(held?.pendingJob?.prNumber).toBe(1380);
    expect(held?.admitNextDeferred).toBe(true);
    await slots.releaseIfHolder("o", "r", "main", 1380, "head-1380", { nowMs: 2_000 });
    expect(await slots.listAdmitNextDue(2_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);
  });

  for (const retryFailure of ["throw", "false"] as const) {
    test(`an admit-next drain falls back to the deferred flag when setRetry ${retryFailure === "throw" ? "throws" : "returns false"}`, async () => {
      class RetryFailingStore extends MemoryStrictRefreshSlotStore {
        deferralFailures = 1;
        retryFailure: "throw" | "false" | null = null;
        override async ensureAdmitNextDeferred(
          owner: string,
          repo: string,
          baseBranch: string,
          nowMs?: number
        ): Promise<boolean> {
          if (this.deferralFailures > 0) {
            this.deferralFailures -= 1;
            throw new Error("strict_refresh_slots write failed");
          }
          return super.ensureAdmitNextDeferred(owner, repo, baseBranch, nowMs);
        }
        override async setRetry(...args: Parameters<MemoryStrictRefreshSlotStore["setRetry"]>): Promise<boolean> {
          if (this.retryFailure === "throw") throw new Error("strict_refresh_slots retry write failed");
          if (this.retryFailure === "false") return false;
          return super.setRetry(...args);
        }
      }
      const slots = new RetryFailingStore();
      slots.retryFailure = retryFailure;
      await slots.ensureAdmitNextDue("o", "r", "main", 1_000);
      let failStatus = true;
      let behind1371 = 2;
      const { api } = liveGithub({
        pulls: [...replayPulls(), pull(1380)],
        behind: (head) => (head === "head-1371" ? behind1371 : head === "head-1380" ? 2 : 0),
        statuses: (head) => {
          if (failStatus && head === "head-1380") throw new Error("GitHub status → 503");
          return [reviewCheck("success")];
        },
      });
      const enqueued: IssueJob[] = [];
      const tick = (nowMs: number) =>
        expireStrictRefreshSlotsOnTick({
          slots,
          api: api as never,
          policy,
          enqueueIssue: async (job) => {
            enqueued.push(job);
            return { queued: true, key: `k-${job.prNumber}` };
          },
          log: () => undefined,
          nowMs,
        });

      await tick(1_000);
      expect(enqueued[0]?.prNumber).toBe(1371);
      const held = await slots.getSlot("o", "r", "main");
      expect(held?.prNumber).toBe(1371);
      expect(held?.phase).toBe("held");
      expect(held?.admitNextDeferred).toBe(true);
      await slots.releaseIfHolder("o", "r", "main", 1371, "head-1371", { nowMs: 2_000 });
      expect(await slots.listAdmitNextDue(2_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);

      failStatus = false;
      behind1371 = 0;
      await tick(2_000);
      expect(enqueued.at(-1)?.prNumber).toBe(1380);
    });
  }

  test("a due-retry drain whose enqueue fails still retries the failed sibling deferral", async () => {
    class FlakyDeferralStore extends MemoryStrictRefreshSlotStore {
      failDeferral = true;
      override async ensureAdmitNextDeferred(
        owner: string,
        repo: string,
        baseBranch: string,
        nowMs?: number
      ): Promise<boolean> {
        if (this.failDeferral) throw new Error("strict_refresh_slots write failed");
        return super.ensureAdmitNextDeferred(owner, repo, baseBranch, nowMs);
      }
    }
    const slots = new FlakyDeferralStore();
    const pending = pendingJob(1363);
    await slots.tryAdmit(
      {
        owner: "o",
        repo: "r",
        baseBranch: "main",
        prNumber: 1363,
        headSha: "head-1363",
        baseSha: "base-old",
        admittedAtMs: 1_000,
        updatedAtMs: 1_000,
      },
      pending
    );
    const held = await slots.getSlot("o", "r", "main");
    await slots.setRetry(
      "o",
      "r",
      "main",
      held?.generation ?? 1,
      "strict-refresh-retry:1:500",
      2_000,
      "503",
      2_000,
      pending
    );
    let failStatus = true;
    let failEnqueue = true;
    let behind1371 = 2;
    const { api } = liveGithub({
      pulls: [...replayPulls(), pull(1380)],
      behind: (head) => (head === "head-1371" ? behind1371 : head === "head-1380" ? 2 : 0),
      statuses: (head) => {
        if (failStatus && head === "head-1380") throw new Error("GitHub status → 503");
        return [reviewCheck("success")];
      },
    });
    const enqueued: IssueJob[] = [];
    const tick = (nowMs: number) =>
      expireStrictRefreshSlotsOnTick({
        slots,
        api: api as never,
        policy,
        enqueueIssue: async (job) => {
          if (failEnqueue) throw new Error("queue down");
          enqueued.push(job);
          return { queued: true, key: `k-${job.prNumber}` };
        },
        log: () => undefined,
        nowMs,
      });

    const first = await tick(2_000);
    expect(first.enqueued).toBe(0);
    expect(enqueued).toHaveLength(0);
    const retrying = await slots.getSlot("o", "r", "main");
    expect(retrying?.prNumber).toBe(1371);
    expect(retrying?.phase).toBe("retry");
    expect(retrying?.pendingJob?.prNumber).toBe(1371);
    expect(retrying?.dueAtMs).toBe(2_000 + 30_000);
    expect(retrying?.admitNextDeferred).toBeUndefined();

    slots.failDeferral = false;
    failEnqueue = false;
    await tick(retrying?.dueAtMs ?? 0);
    const deferred = await slots.getSlot("o", "r", "main");
    expect(deferred?.prNumber).toBe(1371);
    expect(deferred?.admitNextDeferred).toBe(true);
    await slots.releaseIfHolder("o", "r", "main", 1371, "head-1371", { nowMs: 40_000 });
    expect(await slots.listAdmitNextDue(40_000)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);

    failStatus = false;
    behind1371 = 0;
    await tick(40_000);
    expect(enqueued.at(-1)?.prNumber).toBe(1380);
  });

  test("a slot-expiry drain records the free-target obligation when the holder disappears before retry", async () => {
    class FlakyDeferralStore extends MemoryStrictRefreshSlotStore {
      failDeferrals = 1;
      override async ensureAdmitNextDeferred(
        owner: string,
        repo: string,
        baseBranch: string,
        nowMs?: number
      ): Promise<boolean> {
        if (this.failDeferrals > 0) {
          this.failDeferrals -= 1;
          throw new Error("strict_refresh_slots write failed");
        }
        return super.ensureAdmitNextDeferred(owner, repo, baseBranch, nowMs);
      }
    }
    const slots = new FlakyDeferralStore();
    await slots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 1363,
      headSha: "head-1363",
      baseSha: "base-old",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    const { api } = liveGithub({
      pulls: [...replayPulls(), pull(1380)],
      behind: (head) => (head === "head-1380" ? 2 : head === "head-1371" ? 2 : 0),
      statuses: (head) => {
        if (head === "head-1380") throw new Error("GitHub status → 503");
        return [reviewCheck("success")];
      },
    });
    const expiredAt = 1_000 + STRICT_REFRESH_SLOT_TIMEOUT_MS + 1;
    const enqueued: IssueJob[] = [];
    await expireStrictRefreshSlotsOnTick({
      slots,
      api: api as never,
      policy,
      enqueueIssue: async (job) => {
        enqueued.push(job);
        await slots.release("o", "r", "main", { nowMs: expiredAt });
        return { queued: true, key: `k-${job.prNumber}` };
      },
      log: () => undefined,
      nowMs: expiredAt,
    });
    expect(enqueued[0]?.prNumber).toBe(1371);
    expect(await slots.getSlot("o", "r", "main")).toBeUndefined();
    expect(await slots.listAdmitNextDue(expiredAt)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);
  });

  test("a push sibling deferral write failure reports failure and keeps the admitted intent", async () => {
    class RejectingDeferralStore extends MemoryStrictRefreshSlotStore {
      override async ensureAdmitNextDeferred(): Promise<boolean> {
        throw new Error("strict_refresh_slots write failed");
      }
    }
    const slots = new RejectingDeferralStore();
    const pulls = [...replayPulls(), pull(1380)];
    const { api } = liveGithub({
      pulls,
      behind: behindMap({ "head-1371": 2, "head-1380": 2 }),
      statuses: (head) => {
        if (head === "head-1380") throw new Error("GitHub GET /repos/o/r/commits/head-1380/status → 503");
        return [reviewCheck("success")];
      },
    });
    const result = await shouldEnqueueStrictRefreshOnPush(pushPayload(), policy, api as never, undefined, slots, 1_000);
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0]?.prNumber).toBe(1371);
    expect(result.deferFailure).toBe(true);
    const held = await slots.getSlot("o", "r", "main");
    expect(held?.prNumber).toBe(1371);
    expect(held?.pendingJob?.prNumber).toBe(1371);
  });

  test("a laps-exhausted retry holder keeps the slot and retries when the sibling deferral write fails", async () => {
    class FailingDeferralStore extends MemoryStrictRefreshSlotStore {
      failDeferrals = true;
      override async ensureAdmitNextDeferred(
        owner: string,
        repo: string,
        baseBranch: string,
        nowMs?: number
      ): Promise<boolean> {
        if (this.failDeferrals) throw new Error("strict_refresh_slots write failed");
        return super.ensureAdmitNextDeferred(owner, repo, baseBranch, nowMs);
      }
    }
    const slots = new FailingDeferralStore();
    const pending = pendingJob(1371);
    await slots.tryAdmit(
      {
        owner: "o",
        repo: "r",
        baseBranch: "main",
        prNumber: 1371,
        headSha: "head-1371",
        baseSha: "base-old",
        admittedAtMs: 1_000,
        updatedAtMs: 1_000,
        laps: STRICT_REFRESH_MAX_LAPS,
      },
      pending
    );
    const held = await slots.getSlot("o", "r", "main");
    await slots.setRetry(
      "o",
      "r",
      "main",
      held?.generation ?? 1,
      "strict-refresh-retry:1:500",
      2_000,
      "503",
      2_000,
      pending
    );
    let failCompare = true;
    const { api } = liveGithub({
      pulls: [...replayPulls(), pull(1380)],
      behind: (head) => (head === "head-1371" || head === "head-1380" ? 2 : 0),
      compare: async (_o, _r, basehead) => {
        const head = basehead.split("...")[1] ?? "";
        if (failCompare && head === "head-1380") {
          throw new Error("GitHub GET /repos/o/r/compare/base-tip...head-1380 → 503");
        }
        return { behind_by: head === "head-1371" || head === "head-1380" ? 2 : 0 };
      },
    });
    const enqueued: IssueJob[] = [];
    const tick = (nowMs: number) =>
      expireStrictRefreshSlotsOnTick({
        slots,
        api: api as never,
        policy,
        enqueueIssue: async (job) => {
          enqueued.push(job);
          return { queued: true, key: `k-${job.prNumber}` };
        },
        log: () => undefined,
        nowMs,
      });

    const first = await tick(2_000);
    expect(first.enqueued).toBe(0);
    expect(enqueued).toHaveLength(0);
    const kept = await slots.getSlot("o", "r", "main");
    expect(kept?.prNumber).toBe(1371);
    expect(kept?.pendingJob?.prNumber).toBe(1371);
    expect(kept?.phase).toBe("retry");
    expect(kept?.dueAtMs).toBe(2_000 + 60_000);
    expect(kept?.admitNextDeferred).toBeUndefined();
    expect(await slots.getTerminal("o", "r", "main")).toBeUndefined();
    expect(await slots.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);

    slots.failDeferrals = false;
    failCompare = false;
    await tick(kept?.dueAtMs ?? 0);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(1380);
  });

  test("a due-retry drain with no holder left re-records and backs off the deferred sibling obligation", async () => {
    class ConsumingDeferralStore extends MemoryStrictRefreshSlotStore {
      failNext = 0;
      override async release(...args: Parameters<MemoryStrictRefreshSlotStore["release"]>): Promise<void> {
        await super.release(...args);
        await this.consumeAdmitNext(args[0], args[1], args[2]);
        this.failNext = 2;
      }
      override async releaseIfHolder(
        ...args: Parameters<MemoryStrictRefreshSlotStore["releaseIfHolder"]>
      ): Promise<boolean> {
        const released = await super.releaseIfHolder(...args);
        if (released) {
          await this.consumeAdmitNext(args[0], args[1], args[2]);
          this.failNext = 2;
        }
        return released;
      }
      override async ensureAdmitNextDeferred(
        owner: string,
        repo: string,
        baseBranch: string,
        nowMs?: number
      ): Promise<boolean> {
        if (this.failNext > 0) {
          this.failNext -= 1;
          throw new Error("strict_refresh_slots write failed");
        }
        return super.ensureAdmitNextDeferred(owner, repo, baseBranch, nowMs);
      }
    }
    const slots = new ConsumingDeferralStore();
    const pending = pendingJob(1371);
    await slots.tryAdmit(
      {
        owner: "o",
        repo: "r",
        baseBranch: "main",
        prNumber: 1371,
        headSha: "head-1371",
        baseSha: "base-old",
        admittedAtMs: 1_000,
        updatedAtMs: 1_000,
        laps: STRICT_REFRESH_MAX_LAPS,
      },
      pending
    );
    const held = await slots.getSlot("o", "r", "main");
    await slots.setRetry(
      "o",
      "r",
      "main",
      held?.generation ?? 1,
      "strict-refresh-retry:1:500",
      2_000,
      "503",
      2_000,
      pending
    );
    let failCompare = true;
    const { api } = liveGithub({
      pulls: [...replayPulls(), pull(1380)],
      behind: (head) => (head === "head-1371" || head === "head-1380" ? 2 : 0),
      compare: async (_o, _r, basehead) => {
        const head = basehead.split("...")[1] ?? "";
        if (failCompare && head === "head-1380") {
          throw new Error("GitHub GET /repos/o/r/compare/base-tip...head-1380 → 503");
        }
        return { behind_by: head === "head-1371" || head === "head-1380" ? 2 : 0 };
      },
    });
    const enqueued: IssueJob[] = [];
    const tick = (nowMs: number) =>
      expireStrictRefreshSlotsOnTick({
        slots,
        api: api as never,
        policy,
        enqueueIssue: async (job) => {
          enqueued.push(job);
          return { queued: true, key: `k-${job.prNumber}` };
        },
        log: () => undefined,
        nowMs,
      });

    await tick(2_000);
    expect(enqueued).toHaveLength(0);
    expect(await slots.getSlot("o", "r", "main")).toBeUndefined();
    const due = 2_000 + admitNextBackoffMs(0);
    expect(await slots.listAdmitNextDue(due - 1)).toHaveLength(0);
    expect(await slots.listAdmitNextDue(due)).toEqual([{ owner: "o", repo: "r", baseBranch: "main" }]);

    failCompare = false;
    await tick(due);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.prNumber).toBe(1380);
    expect(enqueued[0]?.strictBaseSha).toBe("base-tip");
    expect(await slots.listAdmitNextDue(FAR_FUTURE_MS)).toHaveLength(0);
  });
});
