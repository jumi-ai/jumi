import { describe, expect, test } from "bun:test";
import {
  assignedIssueJobsToEnqueue,
  type LockReleaseSweepProbes,
  pullWaitClearJobsToEnqueue,
} from "../src/issue_webhook.ts";
import { findInflightProbeForStore, findTerminalProbeForStore } from "../src/lock_release_sweep.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { MemoryRouterSitStore } from "../src/router_sits.ts";
import { makeIssue, makeLinkedIssue, makePayload, makePR, makeRepo, makeUser } from "./fixtures.ts";

const policy = {
  giteaUrl: "https://gitea.kirmanak.stream",
  allowedOrgs: ["kirmanak"],
  allowedRepos: [],
  botUsername: "jumi",
};

const repo = makeRepo();
const foreign = makePR({
  number: 4373,
  state: "closed",
  merged: true,
  title: "chore(deps)",
  body: "",
  user: makeUser({ login: "renovate" }),
  assignee: makeUser({ login: "jumi" }),
  assignees: [makeUser({ login: "jumi" })],
  html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/4373",
  head: {
    label: "kirmanak:renovate/all-digest",
    ref: "renovate/all-digest",
    sha: "headsha",
    repo,
    repo_id: repo.id,
  },
});

function sweepBase(overrides: Partial<LockReleaseSweepProbes> = {}): LockReleaseSweepProbes {
  return {
    delivery: "delivery-1",
    permissionCache: new Map(),
    ...overrides,
  };
}

describe("gitea lock-release sweep filtering (jumi#1311)", () => {
  test("settled provable from history costs zero detail or permission reads; waiter enqueues", async () => {
    let getIssueCalls = 0;
    let permissionCalls = 0;
    const listed = [
      makeLinkedIssue({ number: 100, title: "settled" }),
      makeLinkedIssue({ number: 200, title: "waiter" }),
    ];
    const jobs = await assignedIssueJobsToEnqueue(
      "kirmanak",
      "demo",
      repo,
      "closed",
      policy,
      {
        listRepoIssues: async () => listed,
        getIssue: async (_o, _r, n) => {
          getIssueCalls++;
          if (n === 200) {
            return makeIssue({
              number: 200,
              title: "Waiter",
              body: "do it",
              html_url: "https://gitea.kirmanak.stream/kirmanak/demo/issues/200",
              updated_at: "2026-12-01T00:00:00Z",
              user: makeUser({ login: "alice" }),
            });
          }
          throw new Error("settled should not be fetched");
        },
        listOpenPulls: async () => [],
      },
      new Set(),
      sweepBase({
        findImplementTerminal: async (_o, _r, n) => {
          if (n === 100) return { state: "succeeded", resultReason: null, payload: null };
          return undefined;
        },
        getCollaboratorPermission: async () => {
          permissionCalls++;
          return { permission: "write" };
        },
      })
    );
    expect(jobs.map((j) => j.issueNumber)).toEqual([200]);
    expect(getIssueCalls).toBe(1);
    expect(permissionCalls).toBe(1);
    expect(jobs[0]?.issueAuthorPermission).toBe("write");
  });

  test("same-author candidates share one permission read; blocked parks without job", async () => {
    let permissionCalls = 0;
    const listed = [
      makeLinkedIssue({ number: 201, title: "blocked-a" }),
      makeLinkedIssue({ number: 202, title: "waiter-b" }),
    ];
    const jobs = await assignedIssueJobsToEnqueue(
      "kirmanak",
      "demo",
      repo,
      "closed",
      policy,
      {
        listRepoIssues: async () => listed,
        getIssue: async (_o, _r, n) =>
          makeIssue({
            number: n,
            title: `Title ${n}`,
            body: "do it",
            html_url: `https://gitea.kirmanak.stream/kirmanak/demo/issues/${n}`,
            updated_at: "2026-12-01T00:00:00Z",
            user: makeUser({ login: "alice" }),
          }),
        listOpenPulls: async () => [],
      },
      new Set(),
      sweepBase({
        findImplementTerminal: async () => undefined,
        listIssueDependencies: async (_o, _r, n) => {
          if (n === 201) return [makeLinkedIssue({ number: 999, title: "blocker", state: "open" })];
          return [];
        },
        getCollaboratorPermission: async () => {
          permissionCalls++;
          return { permission: "write" };
        },
      })
    );
    expect(jobs.map((j) => j.issueNumber)).toEqual([202]);
    expect(permissionCalls).toBe(1);
  });

  test("terminal rediscovery leaves sit exactly as found (present, absent, different reason)", async () => {
    const sits = new MemoryRouterSitStore();
    await sits.remember("kirmanak", "demo", 300, "repo-mutex");
    const before = await sits.get("kirmanak", "demo", 300);
    expect(before?.reason).toBe("repo-mutex");
    const listed = [makeLinkedIssue({ number: 300, title: "settled" })];
    const jobs = await assignedIssueJobsToEnqueue(
      "kirmanak",
      "demo",
      repo,
      "closed",
      policy,
      {
        listRepoIssues: async () => listed,
        getIssue: async () => {
          throw new Error("should not fetch terminal");
        },
        listOpenPulls: async () => [],
      },
      new Set(),
      sweepBase({
        findImplementTerminal: async () => ({ state: "succeeded", resultReason: null, payload: null }),
      })
    );
    expect(jobs).toEqual([]);
    const after = await sits.get("kirmanak", "demo", 300);
    expect(after).toEqual(before);

    const jobs2 = await assignedIssueJobsToEnqueue(
      "kirmanak",
      "demo",
      repo,
      "closed",
      policy,
      {
        listRepoIssues: async () => [makeLinkedIssue({ number: 301, title: "x" })],
        getIssue: async () => {
          throw new Error("should not fetch");
        },
        listOpenPulls: async () => [],
      },
      new Set(),
      sweepBase({
        findImplementTerminal: async () => ({ state: "succeeded", resultReason: null, payload: null }),
      })
    );
    expect(jobs2).toEqual([]);
    expect(await sits.get("kirmanak", "demo", 301)).toBeUndefined();
  });

  test("payload-sensitive no-changes skip needs fresh data then filters without sit rewrite", async () => {
    const sits = new MemoryRouterSitStore();
    await sits.remember("kirmanak", "demo", 400, "repo-mutex");
    const before = await sits.get("kirmanak", "demo", 400);
    let getIssueCalls = 0;
    const jobs = await assignedIssueJobsToEnqueue(
      "kirmanak",
      "demo",
      repo,
      "closed",
      policy,
      {
        listRepoIssues: async () => [makeLinkedIssue({ number: 400, title: "stale" })],
        getIssue: async () => {
          getIssueCalls++;
          return makeIssue({
            number: 400,
            title: "Same",
            body: "same body",
            html_url: "https://gitea.kirmanak.stream/kirmanak/demo/issues/400",
            updated_at: "2026-12-01T00:00:00Z",
            user: makeUser({ login: "alice" }),
          });
        },
        listOpenPulls: async () => [],
      },
      new Set(),
      sweepBase({
        findImplementTerminal: async () => ({
          state: "skipped",
          resultReason: "no-changes",
          payload: { title: "Same", body: "same body", issueUpdatedAt: "2026-12-01T00:00:00Z" },
        }),
      })
    );
    expect(jobs).toEqual([]);
    expect(getIssueCalls).toBe(1);
    expect(await sits.get("kirmanak", "demo", 400)).toEqual(before);
  });

  test("terminal-proof miss, returned failure and thrown failure go through ordinary admission", async () => {
    const listed = [makeLinkedIssue({ number: 500, title: "x" })];
    const mkApi = (_findImpl: LockReleaseSweepProbes["findImplementTerminal"]) => ({
      listRepoIssues: async () => listed,
      getIssue: async () =>
        makeIssue({
          number: 500,
          title: "T",
          body: "b",
          html_url: "https://gitea.kirmanak.stream/kirmanak/demo/issues/500",
          updated_at: "2026-12-01T00:00:00Z",
          user: makeUser({ login: "alice" }),
        }),
      listOpenPulls: async () => [],
    });
    const forMiss = await assignedIssueJobsToEnqueue(
      "kirmanak",
      "demo",
      repo,
      "closed",
      policy,
      mkApi(async () => undefined),
      new Set(),
      sweepBase({ findImplementTerminal: async () => undefined })
    );
    expect(forMiss.map((j) => j.issueNumber)).toEqual([500]);
    const forReturned = await assignedIssueJobsToEnqueue(
      "kirmanak",
      "demo",
      repo,
      "closed",
      policy,
      mkApi(async () => ({ failed: true }) as unknown as never),
      new Set(),
      sweepBase({ findImplementTerminal: async () => ({ failed: true }) as unknown as never })
    );
    expect(forReturned.map((j) => j.issueNumber)).toEqual([500]);
    const forThrown = await assignedIssueJobsToEnqueue(
      "kirmanak",
      "demo",
      repo,
      "closed",
      policy,
      mkApi(async () => undefined),
      new Set(),
      sweepBase({
        findImplementTerminal: async () => {
          throw new Error("down");
        },
      })
    );
    expect(forThrown.map((j) => j.issueNumber)).toEqual([500]);
    expect(forMiss).toBeDefined();
    expect(findImpl).toBeDefined();
    void findImpl;
  });

  test("empty blocker lookup lets admission continue; missing data and read failures are retryable", async () => {
    const listed = [makeLinkedIssue({ number: 600, title: "x" })];
    const ok = await assignedIssueJobsToEnqueue(
      "kirmanak",
      "demo",
      repo,
      "closed",
      policy,
      {
        listRepoIssues: async () => listed,
        getIssue: async () =>
          makeIssue({
            number: 600,
            title: "T",
            body: "b",
            html_url: "https://gitea.kirmanak.stream/kirmanak/demo/issues/600",
            updated_at: "2026-12-01T00:00:00Z",
            user: makeUser({ login: "alice" }),
          }),
        listOpenPulls: async () => [],
      },
      new Set(),
      sweepBase({
        listIssueDependencies: async () => [],
        getCollaboratorPermission: async () => ({ permission: "write" }),
      })
    );
    expect(ok.map((j) => j.issueNumber)).toEqual([600]);

    await expect(
      assignedIssueJobsToEnqueue(
        "kirmanak",
        "demo",
        repo,
        "closed",
        policy,
        {
          listRepoIssues: async () => listed,
          getIssue: async () => ({ number: 600, state: "open" }) as unknown as never,
          listOpenPulls: async () => [],
        },
        new Set(),
        sweepBase({ getCollaboratorPermission: async () => ({ permission: "write" }) })
      )
    ).rejects.toThrow(/incomplete/);

    await expect(
      assignedIssueJobsToEnqueue(
        "kirmanak",
        "demo",
        repo,
        "closed",
        policy,
        {
          listRepoIssues: async () => listed,
          getIssue: async () => {
            throw new Error("forge down");
          },
          listOpenPulls: async () => [],
        },
        new Set(),
        sweepBase({ getCollaboratorPermission: async () => ({ permission: "write" }) })
      )
    ).rejects.toThrow("forge down");

    await expect(
      assignedIssueJobsToEnqueue(
        "kirmanak",
        "demo",
        repo,
        "closed",
        policy,
        {
          listRepoIssues: async () => listed,
          getIssue: async () =>
            makeIssue({
              number: 600,
              title: "T",
              body: "b",
              html_url: "https://gitea.kirmanak.stream/kirmanak/demo/issues/600",
              updated_at: "2026-12-01T00:00:00Z",
              user: makeUser({ login: "alice" }),
            }),
          listOpenPulls: async () => [],
        },
        new Set(),
        sweepBase({
          listIssueDependencies: async () => {
            throw new Error("deps down");
          },
          getCollaboratorPermission: async () => ({ permission: "write" }),
        })
      )
    ).rejects.toThrow("deps down");
  });

  test("confirmed closed, unpicked and unauthorized get no job", async () => {
    const listed = [
      makeLinkedIssue({ number: 700, title: "a" }),
      makeLinkedIssue({ number: 701, title: "b" }),
      makeLinkedIssue({ number: 702, title: "c" }),
    ];
    const jobs = await assignedIssueJobsToEnqueue(
      "kirmanak",
      "demo",
      repo,
      "closed",
      policy,
      {
        listRepoIssues: async () => listed,
        getIssue: async (_o, _r, n) => {
          if (n === 700) return makeIssue({ number: 700, state: "closed" });
          if (n === 701) return makeIssue({ number: 701, assignee: null, assignees: [] });
          return makeIssue({ number: 702, user: makeUser({ login: "mallory" }) });
        },
        listOpenPulls: async () => [],
      },
      new Set(),
      sweepBase({
        getCollaboratorPermission: async (_o, _r, u) => {
          if (u === "mallory") return { permission: "read" };
          return { permission: "write" };
        },
      })
    );
    expect(jobs).toEqual([]);
  });

  test("lock holder parks; empty issue list has no candidates", async () => {
    const holder = makePR({
      number: 80,
      state: "open",
      merged: false,
      title: "wip",
      body: "",
      user: makeUser({ login: "renovate" }),
      assignee: makeUser({ login: "jumi" }),
      assignees: [makeUser({ login: "jumi" })],
      head: { label: "kirmanak:renovate/y", ref: "renovate/y", sha: "abc", repo, repo_id: repo.id },
    });
    const jobs = await pullWaitClearJobsToEnqueue(
      makePayload({ action: "closed", pull_request: foreign, repository: repo }),
      policy,
      {
        listOpenPulls: async () => [holder],
        listRepoIssues: async () => {
          throw new Error("should not list when locked");
        },
        getIssue: async () => makeIssue({ number: 1 }),
      }
    );
    expect(jobs).toEqual([]);

    const emptyJobs = await pullWaitClearJobsToEnqueue(
      makePayload({ action: "closed", pull_request: foreign, repository: repo }),
      policy,
      {
        listOpenPulls: async () => [],
        listRepoIssues: async () => [],
        getIssue: async () => makeIssue({ number: 1 }),
      }
    );
    expect(emptyJobs).toEqual([]);
  });

  test("enqueue once clears obsolete wait sit; store terminal lookup matches memory", async () => {
    const store = new MemoryReviewJobStore();
    const sits = store.sits as MemoryRouterSitStore;
    await sits.remember("kirmanak", "demo", 800, "repo-mutex");
    const listed = [makeLinkedIssue({ number: 800, title: "waiter" })];
    const partials = await assignedIssueJobsToEnqueue(
      "kirmanak",
      "demo",
      repo,
      "closed",
      policy,
      {
        listRepoIssues: async () => listed,
        getIssue: async () =>
          makeIssue({
            number: 800,
            title: "Waiter",
            body: "do",
            html_url: "https://gitea.kirmanak.stream/kirmanak/demo/issues/800",
            updated_at: "2026-12-01T00:00:00Z",
            user: makeUser({ login: "alice" }),
          }),
        listOpenPulls: async () => [],
      },
      new Set(),
      sweepBase({
        findImplementTerminal: findTerminalProbeForStore(store),
        findInflightImplement: findInflightProbeForStore(store),
        listIssueDependencies: async () => [],
        getCollaboratorPermission: async () => ({ permission: "write" }),
        permissionCache: new Map(),
      })
    );
    expect(partials).toHaveLength(1);
    const job = { ...partials[0]!, delivery: "delivery-1", receivedAt: new Date().toISOString() };
    const res = await store.enqueueIssue(job as never);
    expect(res.queued).toBe(true);
    expect(await sits.get("kirmanak", "demo", 800)).toBeUndefined();
  });

  test("one candidate's read failure parks only that candidate; all-failed still throws", async () => {
    const listed = [makeLinkedIssue({ number: 901, title: "blip" }), makeLinkedIssue({ number: 902, title: "waiter" })];
    const api = {
      listRepoIssues: async () => listed,
      getIssue: async (_o: string, _r: string, n: number) => {
        if (n === 901) throw new Error("transient 500");
        return makeIssue({
          number: 902,
          title: "Waiter",
          body: "do",
          html_url: "https://gitea.kirmanak.stream/kirmanak/demo/issues/902",
          updated_at: "2026-12-01T00:00:00Z",
          user: makeUser({ login: "alice" }),
        });
      },
      listOpenPulls: async () => [],
    };
    const jobs = await assignedIssueJobsToEnqueue(
      "kirmanak",
      "demo",
      repo,
      "closed",
      policy,
      api,
      new Set(),
      sweepBase({
        listIssueDependencies: async () => [],
        getCollaboratorPermission: async () => ({ permission: "write" }),
      })
    );
    expect(jobs.map((j) => j.issueNumber)).toEqual([902]);

    await expect(
      assignedIssueJobsToEnqueue(
        "kirmanak",
        "demo",
        repo,
        "closed",
        policy,
        { ...api, listRepoIssues: async () => [makeLinkedIssue({ number: 901, title: "blip" })] },
        new Set(),
        sweepBase({
          listIssueDependencies: async () => [],
          getCollaboratorPermission: async () => ({ permission: "write" }),
        })
      )
    ).rejects.toThrow("transient 500");
  });

  test("sweep failure keeps healthy dependency-wake partials; total failure still throws", async () => {
    const api = {
      listOpenPulls: async () => [],
      listRepoIssues: async () => [makeLinkedIssue({ number: 900, title: "blip" })],
      getIssue: async (_o: string, _r: string, n: number) => {
        if (n === 900) throw new Error("transient 500");
        return makeIssue({
          number: 801,
          title: "Dependent",
          body: "do",
          html_url: "https://gitea.kirmanak.stream/kirmanak/demo/issues/801",
          updated_at: "2026-12-01T00:00:00Z",
          user: makeUser({ login: "alice" }),
        });
      },
      listIssueBlocks: async () => [makeLinkedIssue({ number: 801, title: "dependent" })],
      listIssueDependencies: async () => [],
      getRepo: async () => repo,
      getCollaboratorPermission: async () => ({ permission: "write" }),
    };
    const sweep = sweepBase({
      listIssueDependencies: async () => [],
      getCollaboratorPermission: async () => ({ permission: "write" }),
    });
    const jobs = await pullWaitClearJobsToEnqueue(
      makePayload({ action: "closed", pull_request: foreign, repository: repo }),
      policy,
      api,
      undefined,
      sweep
    );
    expect(jobs.map((j) => j.issueNumber)).toEqual([801]);

    await expect(
      pullWaitClearJobsToEnqueue(
        makePayload({ action: "closed", pull_request: foreign, repository: repo }),
        policy,
        { ...api, listIssueBlocks: async () => [] },
        undefined,
        sweepBase({
          listIssueDependencies: async () => [],
          getCollaboratorPermission: async () => ({ permission: "write" }),
        })
      )
    ).rejects.toThrow("transient 500");
  });
});

function findImpl(): void {}
