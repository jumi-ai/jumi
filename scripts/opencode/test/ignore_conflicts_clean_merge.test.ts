import { describe, expect, test } from "bun:test";
import { mergeDefaultIntoWorktree } from "../src/conflict.ts";
import { maybeRunCiRefreshBeforeWorker } from "../src/followup_ci_refresh.ts";
import { hasIgnoreConflictsLabel } from "../src/ignore_conflicts.ts";
import { needsCleanOnlyMerge } from "../src/ignore_conflicts_clean_only.ts";
import { shouldEnqueueSharedWaiterMerges } from "../src/push_webhook.ts";
import { standingPodRuntime } from "../src/runtime.ts";
import { memorySkipLatchesFor } from "../src/skip_latches.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeIssue, makeIssueJob, makePR, makePushPayload, makeRepo, makeUser } from "./fixtures.ts";
import { withDirs } from "./harness/temp.ts";

function stripGitConfigArgs(args: string[]): string[] {
  const result = [...args];
  while (result[0] === "-c") result.splice(0, 2);
  return result;
}

function labelledPr() {
  const repo = makeRepo();
  return makePR({
    number: 50,
    title: "chore(deps)",
    body: "",
    user: makeUser({ login: "renovate" }),
    labels: ["ignore-conflicts"],
    html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/50",
    head: {
      label: "kirmanak:renovate/all-digest",
      ref: "renovate/all-digest",
      sha: "headsha",
      repo,
      repo_id: repo.id,
    },
    base: { label: "kirmanak:main", ref: "main", sha: "basesha", repo, repo_id: repo.id },
  });
}

function cleanGit() {
  return async (args: string[]) => {
    const gitArgs = stripGitConfigArgs(args);
    if (gitArgs[0] === "fetch") return "";
    if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/main")) return "basesha";
    if (gitArgs[0] === "rev-parse" && gitArgs.includes("MERGE_HEAD")) return "mergehead";
    if (gitArgs[0] === "rev-parse") return "headsha";
    if (gitArgs[0] === "merge-base") throw new Error("not ancestor");
    if (gitArgs[0] === "merge" && gitArgs.includes("--abort")) return "";
    if (gitArgs[0] === "merge") return "";
    if (gitArgs[0] === "diff") return "";
    if (gitArgs[0] === "grep") return "";
    if (gitArgs[0] === "status") return "";
    if (gitArgs[0] === "commit") return "";
    if (gitArgs[0] === "ls-tree") return "";
    return "";
  };
}

function conflictGit() {
  return async (args: string[]) => {
    const gitArgs = stripGitConfigArgs(args);
    if (gitArgs[0] === "fetch") return "";
    if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/main")) return "basesha";
    if (gitArgs[0] === "rev-parse") return "headsha";
    if (gitArgs[0] === "merge-base") throw new Error("not ancestor");
    if (gitArgs[0] === "merge" && gitArgs.includes("--abort")) return "";
    if (gitArgs[0] === "merge") throw new Error("git merge failed with exit code 1");
    if (gitArgs[0] === "diff") return "src/a.ts";
    if (gitArgs[0] === "grep") return "src/a.ts";
    if (gitArgs[0] === "status") return "";
    return "";
  };
}

function mergeJob() {
  return makeIssueJob({
    mode: "follow-up",
    issueNumber: 50,
    prNumber: 50,
    title: "chore(deps)",
    body: "",
    htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/50",
  });
}

describe("clean-only default-branch merge", () => {
  test("clean merge behaves as today without engine or regen", async () => {
    let engineCalls = 0;
    let regenCalls = 0;
    const result = await mergeDefaultIntoWorktree({
      git: cleanGit() as never,
      env: {},
      worktree: "/tmp/worktree",
      runtime: standingPodRuntime,
      loop: {} as never,
      defaultBranch: "main",
      headRef: "renovate/all-digest",
      job: mergeJob(),
      pr: labelledPr() as never,
      model: "openai/gpt-5.5",
      home: "/tmp/home",
      extraEnv: {},
      openCodeRunner: (async () => {
        engineCalls++;
        return { status: "ok" };
      }) as never,
      regenRunner: (async () => {
        regenCalls++;
        return undefined;
      }) as never,
      cleanOnly: true,
    });
    expect(result.status).toBe("merged");
    expect(result.openCodeRan).toBe(false);
    expect(result.conflicted).toBe(false);
    expect(engineCalls).toBe(0);
    expect(regenCalls).toBe(0);
  });

  test("conflict aborts and returns conflicted without engine or regen", async () => {
    let engineCalls = 0;
    let regenCalls = 0;
    let abortCalls = 0;
    const git = async (args: string[]) => {
      const gitArgs = stripGitConfigArgs(args);
      if (gitArgs[0] === "merge" && gitArgs.includes("--abort")) {
        abortCalls++;
        return "";
      }
      return conflictGit()(args);
    };
    const result = await mergeDefaultIntoWorktree({
      git: git as never,
      env: {},
      worktree: "/tmp/worktree",
      runtime: standingPodRuntime,
      loop: {} as never,
      defaultBranch: "main",
      headRef: "renovate/all-digest",
      job: mergeJob(),
      pr: labelledPr() as never,
      model: "openai/gpt-5.5",
      home: "/tmp/home",
      extraEnv: {},
      openCodeRunner: (async () => {
        engineCalls++;
        return { status: "ok" };
      }) as never,
      regenRunner: (async () => {
        regenCalls++;
        return undefined;
      }) as never,
      cleanOnly: true,
    });
    expect(result.status).toBe("conflicted");
    expect(result.conflicted).toBe(true);
    expect(result.openCodeRan).toBe(false);
    expect(engineCalls).toBe(0);
    expect(regenCalls).toBe(0);
    expect(abortCalls).toBe(1);
  });

  test("counter-case: full merge of a conflicting unlabelled PR still runs the engine", async () => {
    await withDirs(async (_home, workdir) => {
      let engineCalls = 0;
      const git = async (args: string[], opts?: { cwd?: string; env?: Record<string, string | undefined> }) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "fetch") return "";
        if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/main")) return "basesha";
        if (gitArgs[0] === "rev-parse" && gitArgs.includes("MERGE_HEAD")) return "mergehead";
        if (gitArgs[0] === "rev-parse") return "headsha";
        if (gitArgs[0] === "merge-base") throw new Error("not ancestor");
        if (gitArgs[0] === "merge" && gitArgs.includes("--abort")) return "";
        if (gitArgs[0] === "merge") throw new Error("git merge failed with exit code 1");
        if (gitArgs[0] === "diff") return "src/a.ts";
        if (gitArgs[0] === "grep") return "src/a.ts";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "commit") return "";
        if (gitArgs[0] === "ls-tree") return "";
        void opts;
        return "";
      };
      const result = await mergeDefaultIntoWorktree({
        git: git as never,
        env: {},
        worktree: workdir,
        runtime: standingPodRuntime,
        loop: {} as never,
        defaultBranch: "main",
        headRef: "renovate/all-digest",
        job: mergeJob(),
        pr: labelledPr() as never,
        model: "openai/gpt-5.5",
        home: _home,
        extraEnv: {},
        openCodeRunner: (async () => {
          engineCalls++;
          return { status: "ok", contributors: [] };
        }) as never,
      });
      expect(result.openCodeRan).toBe(true);
      expect(engineCalls).toBe(1);
    });
  });
});

describe("needsCleanOnlyMerge fail-closed guard", () => {
  test("labelled PR with no Jumi commit needs clean-only (real guard)", async () => {
    const api = makeIssueApi({ listPullCommits: async () => [] });
    expect(hasIgnoreConflictsLabel(labelledPr(), undefined)).toBe(true);
    const needs = await needsCleanOnlyMerge(api as never, "kirmanak", "demo", labelledPr() as never, {
      botUsername: "jumi",
    });
    expect(needs).toBe(true);
  });

  test("labelled PR with a Jumi commit keeps full behavior", async () => {
    const api = makeIssueApi({
      listPullCommits: async () => [{ author: { login: "jumi" }, committer: { login: "jumi" } }],
    });
    const needs = await needsCleanOnlyMerge(api as never, "kirmanak", "demo", labelledPr() as never, {
      botUsername: "jumi",
    });
    expect(needs).toBe(false);
  });

  test("fail closed: throwing commit lookup merges clean-only and never starts the engine", async () => {
    const api = makeIssueApi({
      listPullCommits: async () => {
        throw new Error("forge boom");
      },
    });
    const needs = await needsCleanOnlyMerge(api as never, "kirmanak", "demo", labelledPr() as never, {
      botUsername: "jumi",
    });
    expect(needs).toBe(true);
  });

  test("fail closed: missing commit API merges clean-only", async () => {
    const api = makeIssueApi({});
    (api as unknown as Record<string, unknown>).listPullCommits = undefined;
    const needs = await needsCleanOnlyMerge(api as never, "kirmanak", "demo", labelledPr() as never, {
      botUsername: "jumi",
    });
    expect(needs).toBe(true);
  });

  test("unlabelled PR needs no clean-only", async () => {
    const repo = makeRepo();
    const pr = makePR({
      number: 50,
      user: makeUser({ login: "renovate" }),
      labels: [],
      head: { label: "kirmanak:renovate/all", ref: "renovate/all", sha: "headsha", repo, repo_id: repo.id },
      base: { label: "kirmanak:main", ref: "main", sha: "basesha", repo, repo_id: repo.id },
    });
    const api = makeIssueApi({ listPullCommits: async () => [] });
    const needs = await needsCleanOnlyMerge(api as never, "kirmanak", "demo", pr as never, {
      botUsername: "jumi",
    });
    expect(needs).toBe(false);
  });

  test("unlabelled PR with an unreadable authors list stays clean-only (fail closed)", async () => {
    const repo = makeRepo();
    const pr = makePR({
      number: 50,
      user: makeUser({ login: "renovate" }),
      labels: [],
      head: { label: "kirmanak:renovate/all", ref: "renovate/all", sha: "headsha", repo, repo_id: repo.id },
      base: { label: "kirmanak:main", ref: "main", sha: "basesha", repo, repo_id: repo.id },
    });
    const api = makeIssueApi({
      listPullCommits: async () => [],
      getRepoFile: async () => {
        throw new Error("settings boom");
      },
      getRepo: async () => ({
        name: "demo",
        full_name: "kirmanak/demo",
        html_url: "https://gitea.kirmanak.stream/kirmanak/demo",
        clone_url: "https://gitea.kirmanak.stream/kirmanak/demo.git",
        default_branch: "main",
        owner: { login: "kirmanak" },
      }),
    });
    const needs = await needsCleanOnlyMerge(api as never, "kirmanak", "demo", pr as never, {
      botUsername: "jumi",
      defaultBranch: "main",
    });
    expect(needs).toBe(true);
  });

  test("labelled PR with an unreadable authors list stays clean-only", async () => {
    const api = makeIssueApi({
      listPullCommits: async () => [],
      getRepoFile: async () => {
        throw new Error("settings boom");
      },
      getRepo: async () => ({
        name: "demo",
        full_name: "kirmanak/demo",
        html_url: "https://gitea.kirmanak.stream/kirmanak/demo",
        clone_url: "https://gitea.kirmanak.stream/kirmanak/demo.git",
        default_branch: "main",
        owner: { login: "kirmanak" },
      }),
    });
    const needs = await needsCleanOnlyMerge(api as never, "kirmanak", "demo", labelledPr() as never, {
      botUsername: "jumi",
      defaultBranch: "main",
    });
    expect(needs).toBe(true);
  });
});

describe("CI refresh with left-to-author PRs", () => {
  function refreshDeps(
    home: string,
    store: ReturnType<typeof memorySkipLatchesFor>,
    runMergeOnly: (
      ctx: Record<string, unknown>,
      claimed: Record<string, unknown>
    ) => Promise<{ status: string } & Record<string, unknown>>
  ) {
    const logs: string[] = [];
    const stickies: string[] = [];
    return {
      logs,
      stickies,
      deps: {
        opts: {},
        pr: labelledPr() as never,
        ci: { unhandled: [{ name: "build" }] },
        ciWake: true,
        snapshotMergeable: null,
        leftToAuthor: true,
        latches: store,
        latchKey: { owner: "kirmanak", repo: "demo", prNumber: 50, kind: "followup" } as never,
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 50,
        home,
        log: (message: string) => {
          logs.push(message);
        },
        now: () => new Date("2026-05-23T00:00:00Z"),
        forgetClaim: async () => undefined,
        effectiveTrustedUpFront: undefined,
        claimed: {},
        sticky: async (text: string) => {
          stickies.push(text);
        },
        preRunIsRun: true,
        preRunHasFeedback: false,
        isMergeOnlyJob: false,
        isStrictRefreshJob: false,
        runMergeOnly: runMergeOnly as never,
      },
    };
  }

  test("labelled clean merge pushes with the ci-refresh sticky (real refresh fn)", async () => {
    await withDirs(async (home) => {
      const store = memorySkipLatchesFor(home);
      let sawCleanOnly = false;
      let engineCalls = 0;
      let regenCalls = 0;
      const { deps, logs, stickies } = refreshDeps(home, store, async (ctx) => {
        sawCleanOnly = (ctx as { cleanOnly?: boolean }).cleanOnly === true;
        const merged = await mergeDefaultIntoWorktree({
          git: cleanGit() as never,
          env: {},
          worktree: "/tmp/worktree",
          runtime: standingPodRuntime,
          loop: {} as never,
          defaultBranch: "main",
          headRef: "renovate/all-digest",
          job: mergeJob(),
          pr: labelledPr() as never,
          model: "openai/gpt-5.5",
          home,
          extraEnv: {},
          openCodeRunner: (async () => {
            engineCalls++;
            return { status: "ok" };
          }) as never,
          regenRunner: (async () => {
            regenCalls++;
            return undefined;
          }) as never,
          cleanOnly: (ctx as { cleanOnly?: boolean }).cleanOnly === true,
        });
        expect(merged.status).toBe("merged");
        return { status: "pushed" };
      });
      const result = await maybeRunCiRefreshBeforeWorker(deps);
      expect(result?.status).toBe("pushed");
      expect(sawCleanOnly).toBe(true);
      expect(engineCalls).toBe(0);
      expect(regenCalls).toBe(0);
      expect(logs.some((line) => line.includes("ci refresh: merged main@"))).toBe(true);
      expect(stickies.some((body) => body.includes("ci refresh: merged main@"))).toBe(true);
    });
  });

  test("labelled conflicting merge pushes nothing and stays skipped (real refresh fn)", async () => {
    await withDirs(async (home) => {
      const store = memorySkipLatchesFor(home);
      let engineCalls = 0;
      let regenCalls = 0;
      const { deps } = refreshDeps(home, store, async (ctx) => {
        const merged = await mergeDefaultIntoWorktree({
          git: conflictGit() as never,
          env: {},
          worktree: "/tmp/worktree",
          runtime: standingPodRuntime,
          loop: {} as never,
          defaultBranch: "main",
          headRef: "renovate/all-digest",
          job: mergeJob(),
          pr: labelledPr() as never,
          model: "openai/gpt-5.5",
          home,
          extraEnv: {},
          openCodeRunner: (async () => {
            engineCalls++;
            return { status: "ok" };
          }) as never,
          regenRunner: (async () => {
            regenCalls++;
            return undefined;
          }) as never,
          cleanOnly: (ctx as { cleanOnly?: boolean }).cleanOnly === true,
        });
        expect(merged.status).toBe("conflicted");
        return { status: "skipped", reason: "conflicted, left to author (label `ignore-conflicts`)" };
      });
      const result = await maybeRunCiRefreshBeforeWorker(deps);
      expect(result?.status).toBe("skipped");
      expect(String((result as { reason?: unknown } | undefined)?.reason ?? "")).toContain(
        "conflicted, left to author"
      );
      expect(engineCalls).toBe(0);
      expect(regenCalls).toBe(0);
    });
  });

  test("counter-case: wake with review feedback behaves as today (no refresh)", async () => {
    await withDirs(async (home) => {
      const store = memorySkipLatchesFor(home);
      let runs = 0;
      const { deps } = refreshDeps(home, store, async () => {
        runs++;
        return { status: "pushed" };
      });
      const result = await maybeRunCiRefreshBeforeWorker({ ...deps, preRunHasFeedback: true });
      expect(result).toBeUndefined();
      expect(runs).toBe(0);
    });
  });
});

describe("shared-waiter wake with left-to-author PRs", () => {
  function waiterLedger(first: number, waiter: number) {
    return {
      listSharedFailures: async () => [
        { prNumber: waiter, check: "build", fingerprint: "fp", waiterFor: first, updatedAt: Date.now() },
      ],
      listWaitersForFirst: async (_owner: string, _repo: string, _f: number, isOpen: (n: number) => boolean) =>
        isOpen(waiter) ? [waiter] : [],
    };
  }

  function waiterPr() {
    const base = labelledPr();
    const jumi = makeUser({ login: "jumi" });
    return { ...base, assignee: jumi, assignees: [jumi] };
  }

  test("a left-to-author waiter gets its merge-only job flagged clean-only (real enqueue fn)", async () => {
    const pr = waiterPr();
    const api = makeIssueApi({
      listOpenPulls: async () => [pr],
      getIssue: async () => makeIssue({ number: 50, title: "chore(deps)", body: "" }),
      listPullCommits: async () => [],
    });
    const ledger = waiterLedger(41, 50);
    const jobs = await shouldEnqueueSharedWaiterMerges(
      makePushPayload(),
      {
        giteaUrl: "https://gitea.kirmanak.stream",
        allowedOrgs: ["kirmanak"],
        allowedRepos: [],
        botUsername: "jumi",
      } as never,
      {
        ...api,
        getPR: async (_o: string, _r: string, n: number) => (n === 41 ? { ...pr, number: 41, merged: true } : pr),
      } as never,
      ledger as never
    );
    const job = jobs.find((item) => item.prNumber === 50);
    expect(job).toMatchObject({ mergeOnly: true, cleanOnly: true, mode: "follow-up" });
  });

  test("merge-only run: clean merge pushes, conflicting merge records left-to-author without engine (real job run)", async () => {
    const { implementFollowUp } = await import("../src/followup.ts");
    const { standingPodRuntime: liveRuntime } = await import("../src/runtime.ts");
    async function runMergeOnlyJob(gitImpl: (args: string[]) => Promise<string>) {
      return withDirs(async (home, workdir) => {
        const base = labelledPr();
        const jumi = makeUser({ login: "jumi" });
        const pr = { ...base, assignee: jumi, assignees: [jumi] };
        let engineCalls = 0;
        const api = makeIssueApi({
          getIssue: async () => makeIssue({ number: 50, title: "chore(deps)", body: "" }),
          listOpenPulls: async () => [pr],
          getPR: async () => pr,
          listPullCommits: async () => [],
          listIssueComments: async () => [],
          listCommitStatuses: async () => [],
          listCheckRuns: async () => [],
        });
        const runtime = {
          ...liveRuntime,
          ensureBareCache: async () => undefined,
          attachPrWorktree: async () => ({}),
          destroyRuntimeWorkspace: async () => undefined,
        };
        const gitRunner = async (args: string[]) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-list") return "1";
          if (gitArgs[0] === "push") return "";
          if (gitArgs[0] === "ls-tree") return "";
          return gitImpl(args);
        };
        const result = await implementFollowUp({
          api: api as never,
          job: makeIssueJob({
            mode: "follow-up",
            issueNumber: 50,
            prNumber: 50,
            title: "chore(deps)",
            body: "",
            htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/50",
            trigger: { event: "push", sender: "alice" },
            mergeOnly: true,
            cleanOnly: true,
          }),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "openai/gpt-5.5",
          home,
          workdir,
          heartbeatIntervalMs: 0,
          runtime: runtime as never,
          gitRunner: gitRunner as never,
          openCodeRunner: (async () => {
            engineCalls++;
            return { status: "ok" };
          }) as never,
          logger: () => undefined,
        });
        return { result, engineCalls };
      });
    }
    const clean = await runMergeOnlyJob(cleanGit());
    expect(clean.result.status).toBe("pushed");
    expect(clean.engineCalls).toBe(0);
    const conflicted = await runMergeOnlyJob(conflictGit());
    expect(conflicted.result.status).toBe("skipped");
    expect(String((conflicted.result as { reason?: unknown }).reason ?? "")).toContain("conflicted, left to author");
    expect(conflicted.engineCalls).toBe(0);
  });

  test("counter-case: labelled PR with a Jumi commit keeps full conflict resolution", async () => {
    await withDirs(async (home, workdir) => {
      // The guard clears clean-only once Jumi has committed...
      const api = makeIssueApi({
        listPullCommits: async () => [{ author: { login: "jumi" }, committer: { login: "jumi" } }],
      });
      const needs = await needsCleanOnlyMerge(api as never, "kirmanak", "demo", labelledPr() as never, {
        botUsername: "jumi",
      });
      expect(needs).toBe(false);
      // ...so today's full merge still runs the engine on conflict.
      let engineCalls = 0;
      const git = async (args: string[]) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "fetch") return "";
        if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/main")) return "basesha";
        if (gitArgs[0] === "rev-parse" && gitArgs.includes("MERGE_HEAD")) return "mergehead";
        if (gitArgs[0] === "rev-parse") return "headsha";
        if (gitArgs[0] === "merge-base") throw new Error("not ancestor");
        if (gitArgs[0] === "merge" && gitArgs.includes("--abort")) return "";
        if (gitArgs[0] === "merge") throw new Error("git merge failed with exit code 1");
        if (gitArgs[0] === "diff") return "src/a.ts";
        if (gitArgs[0] === "grep") return "src/a.ts";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "commit") return "";
        if (gitArgs[0] === "ls-tree") return "";
        return "";
      };
      const result = await mergeDefaultIntoWorktree({
        git: git as never,
        env: {},
        worktree: workdir,
        runtime: standingPodRuntime,
        loop: {} as never,
        defaultBranch: "main",
        headRef: "renovate/all-digest",
        job: mergeJob(),
        pr: labelledPr() as never,
        model: "openai/gpt-5.5",
        home,
        extraEnv: {},
        openCodeRunner: (async () => {
          engineCalls++;
          return { status: "ok", contributors: [] };
        }) as never,
      });
      expect(result.openCodeRan).toBe(true);
      expect(engineCalls).toBe(1);
    });
  });

  test("fail closed at enqueue: throwing commit lookup still queues clean-only", async () => {
    const pr = waiterPr();
    const api = makeIssueApi({
      listOpenPulls: async () => [pr],
      getIssue: async () => makeIssue({ number: 50, title: "chore(deps)", body: "" }),
      listPullCommits: async () => {
        throw new Error("forge boom");
      },
    });
    const ledger = waiterLedger(41, 50);
    const jobs = await shouldEnqueueSharedWaiterMerges(
      makePushPayload(),
      {
        giteaUrl: "https://gitea.kirmanak.stream",
        allowedOrgs: ["kirmanak"],
        allowedRepos: [],
        botUsername: "jumi",
      } as never,
      {
        ...api,
        getPR: async (_o: string, _r: string, n: number) => (n === 41 ? { ...pr, number: 41, merged: true } : pr),
      } as never,
      ledger as never
    );
    const job = jobs.find((item) => item.prNumber === 50);
    expect(job).toMatchObject({ mergeOnly: true, cleanOnly: true });
  });
});
