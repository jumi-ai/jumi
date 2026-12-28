import { describe, expect, spyOn, test } from "bun:test";
import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { JUMI_REVIEW_CONTEXT } from "../src/ci.ts";
import { EngineFailedError } from "../src/engine.ts";
import { encodeInfraMarker } from "../src/infra.ts";
import { createPiParentGitCredentials } from "../src/pi_git_credentials.ts";
import { piConflictCleanHopReplay } from "../src/pi_hop_clean.ts";
import { capturePiHopBaseline, resetPiHopWorktreeForCleanHop } from "../src/pi_jobs_provenance.ts";
import { PI_PARENT_GIT_EXPECTED_ORIGIN_ENV } from "../src/pi_parent_git.ts";
import type { IssueApi } from "../src/ports.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { markSuggestionHoldConsumed } from "../src/suggestion_hold.ts";
import { settleWorkerInfraFailure } from "../src/worker_infra_settle.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeIssueJob } from "./fixtures.ts";
import { withTempDirs } from "./harness/temp.ts";

function git(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
  return String(proc.stdout).trim();
}

async function initRepo(repo: string): Promise<{ first: string; head: string }> {
  await mkdir(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "feature"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "test"]);
  await writeFile(join(repo, ".gitignore"), "JUMI_*.md\n");
  await writeFile(join(repo, "app.txt"), "one\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "one"]);
  const first = git(repo, ["rev-parse", "HEAD"]);
  await writeFile(join(repo, "app.txt"), "two\n");
  git(repo, ["commit", "-qam", "two"]);
  const head = git(repo, ["rev-parse", "HEAD"]);
  return { first, head };
}

function pendingSuggestionStatuses() {
  return [
    {
      id: 1,
      context: JUMI_REVIEW_CONTEXT,
      state: "pending" as const,
      description: "2 suggestions waiting for follow-up",
    },
  ];
}

function cancelledWorkerApi() {
  return makeIssueApi({
    listCommitStatuses: async () => pendingSuggestionStatuses(),
    createCommitStatus: async () => ({}) as never,
  } as never);
}

describe("pi clean hop baseline and worker cancel cleanup", () => {
  test("clean hop pins HEAD, restores the staged task file and clears route-a scratch", async () => {
    await withTempDirs(["jumi-hop-clean-"], async (dir) => {
      const repo = join(dir!, "repo");
      const { first, head } = await initRepo(repo);
      await mkdir(join(repo, ".jumi-tmp", "scratch"), { recursive: true });
      await writeFile(join(repo, ".jumi-tmp", "pi-task.md"), "ORIGINAL_TASK\n");
      await writeFile(join(repo, "JUMI_FEEDBACK.md"), "ORIGINAL_FEEDBACK\n");
      const baseline = await capturePiHopBaseline(repo);
      expect(baseline?.headSha).toBe(head);
      expect(baseline?.branch).toBe("feature");
      // Route A overwrites the staged task file and scratch, adds an untracked
      // file, and moves HEAD/branch away from the pinned baseline.
      await writeFile(join(repo, ".jumi-tmp", "pi-task.md"), "ROUTE_A_TASK\n");
      await writeFile(join(repo, ".jumi-tmp", "scratch", "route-a.txt"), "ROUTE_A_SCRATCH\n");
      await writeFile(join(repo, "JUMI_FEEDBACK.md"), "ROUTE_A_FEEDBACK\n");
      await writeFile(join(repo, "route-a.txt"), "ROUTE_A_LEAK\n");
      git(repo, ["checkout", "-q", "-b", "route-a-rogue"]);
      git(repo, ["reset", "--hard", first]);
      const clean = await resetPiHopWorktreeForCleanHop(
        [{ before: "", after: " M app.txt" }],
        repo,
        {},
        undefined,
        baseline
      );
      expect(clean).toBe(true);
      expect(await readFile(join(repo, ".jumi-tmp", "pi-task.md"), "utf8")).toBe("ORIGINAL_TASK\n");
      expect(await readFile(join(repo, "JUMI_FEEDBACK.md"), "utf8")).toBe("ORIGINAL_FEEDBACK\n");
      expect(await readFile(join(repo, "app.txt"), "utf8")).toBe("two\n");
      expect(git(repo, ["rev-parse", "HEAD"])).toBe(head);
      expect(git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("feature");
      await expect(lstat(join(repo, ".jumi-tmp", "scratch"))).rejects.toThrow();
      await expect(lstat(join(repo, "route-a.txt"))).rejects.toThrow();
    });
  });

  test("clean hop conflict replay propagates a credential failure instead of returning false", async () => {
    await withTempDirs(["jumi-hop-clean-cred-"], async (dir) => {
      const repo = join(dir!, "repo");
      const { head } = await initRepo(repo);
      const baseline = await capturePiHopBaseline(repo);
      expect(baseline?.headSha).toBe(head);
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/root",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTH_HOST: "github.com",
        GIT_AUTH_USERNAME: "x-access-token",
        GIT_AUTH_TOKEN: "checkout-token",
        [PI_PARENT_GIT_EXPECTED_ORIGIN_ENV]: join(dir!, "origin.git"),
      };
      const credentials = createPiParentGitCredentials({
        env,
        resolve: async () => {
          throw new Error("renewal failed");
        },
      });
      credentials.markModelRun();
      let pinned = false;
      const replay = piConflictCleanHopReplay({
        workdir: repo,
        env,
        defaultBranch: "main",
        log: () => undefined,
        credentials,
        setPinned: () => {
          pinned = true;
        },
      });
      let replaySpawns = -1;
      const afterReset = async (): Promise<boolean> => {
        const spawnSpy = spyOn(Bun, "spawn");
        try {
          return await replay();
        } finally {
          replaySpawns = spawnSpy.mock.calls.length;
          spawnSpy.mockRestore();
        }
      };
      await expect(
        resetPiHopWorktreeForCleanHop([{ before: "", after: " M app.txt" }], repo, env, undefined, baseline, afterReset)
      ).rejects.toThrow("renewal failed");
      expect(replaySpawns).toBe(0);
      expect(pinned).toBe(false);
      expect(env.GIT_AUTH_TOKEN).toBe("");
    });
  });

  test("clean hop fails closed when an existing staged input cannot be captured or restored", async () => {
    await withTempDirs(["jumi-hop-clean-fail-"], async (dir) => {
      const repo = join(dir!, "repo");
      const { head } = await initRepo(repo);
      await mkdir(join(repo, ".jumi-tmp"), { recursive: true });
      await writeFile(join(repo, ".jumi-tmp", "pi-task.md"), "ORIGINAL_TASK\n");
      const baseline = await capturePiHopBaseline(repo);
      expect(baseline?.headSha).toBe(head);
      // Route A turns the staged task file into a directory: restore must fail.
      await rm(join(repo, ".jumi-tmp", "pi-task.md"), { force: true });
      await mkdir(join(repo, ".jumi-tmp", "pi-task.md"), { recursive: true });
      const clean = await resetPiHopWorktreeForCleanHop(
        [{ before: "", after: " M app.txt" }],
        repo,
        {},
        undefined,
        baseline
      );
      expect(clean).toBe(false);
      expect(await capturePiHopBaseline(repo)).toBeUndefined();
    });
  });

  test("clean hop restores through planted file and scratch symlinks without touching their targets", async () => {
    await withTempDirs(["jumi-hop-clean-links-"], async (dir) => {
      const repo = join(dir!, "repo");
      const outside = join(dir!, "outside");
      await initRepo(repo);
      await mkdir(join(repo, ".jumi-tmp", "scratch"), { recursive: true });
      await writeFile(join(repo, ".jumi-tmp", "pi-task.md"), "ORIGINAL_TASK\n");
      await writeFile(join(repo, "JUMI_FEEDBACK.md"), "ORIGINAL_FEEDBACK\n");
      const baseline = await capturePiHopBaseline(repo);
      expect(baseline).toBeDefined();
      await mkdir(join(outside, "scratch"), { recursive: true });
      await writeFile(join(outside, "keep.txt"), "OUTSIDE_KEEP\n");
      await writeFile(join(outside, "scratch", "keep.txt"), "OUTSIDE_SCRATCH\n");
      // Route A replaces the staged inputs and scratch with links to outside.
      await rm(join(repo, ".jumi-tmp", "pi-task.md"), { force: true });
      await symlink(join(outside, "keep.txt"), join(repo, ".jumi-tmp", "pi-task.md"));
      await rm(join(repo, ".jumi-tmp", "scratch"), { recursive: true, force: true });
      await symlink(join(outside, "scratch"), join(repo, ".jumi-tmp", "scratch"));
      await rm(join(repo, "JUMI_FEEDBACK.md"), { force: true });
      await symlink(join(outside, "keep.txt"), join(repo, "JUMI_FEEDBACK.md"));
      const clean = await resetPiHopWorktreeForCleanHop(
        [{ before: "", after: " M app.txt" }],
        repo,
        {},
        undefined,
        baseline
      );
      expect(clean).toBe(true);
      expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("OUTSIDE_KEEP\n");
      expect(await readFile(join(outside, "scratch", "keep.txt"), "utf8")).toBe("OUTSIDE_SCRATCH\n");
      expect((await lstat(join(repo, ".jumi-tmp", "pi-task.md"))).isFile()).toBe(true);
      expect(await readFile(join(repo, ".jumi-tmp", "pi-task.md"), "utf8")).toBe("ORIGINAL_TASK\n");
      expect((await lstat(join(repo, "JUMI_FEEDBACK.md"))).isFile()).toBe(true);
      expect(await readFile(join(repo, "JUMI_FEEDBACK.md"), "utf8")).toBe("ORIGINAL_FEEDBACK\n");
      await expect(lstat(join(repo, ".jumi-tmp", "scratch"))).rejects.toThrow();
    });
  });

  test("clean hop replaces a symlinked .jumi-tmp with a real directory before restoring", async () => {
    await withTempDirs(["jumi-hop-clean-tmp-link-"], async (dir) => {
      const repo = join(dir!, "repo");
      const outsideJumi = join(dir!, "outside-jumi");
      await initRepo(repo);
      await mkdir(join(repo, ".jumi-tmp"), { recursive: true });
      await writeFile(join(repo, ".jumi-tmp", "pi-task.md"), "ORIGINAL_TASK\n");
      const baseline = await capturePiHopBaseline(repo);
      expect(baseline).toBeDefined();
      await mkdir(join(outsideJumi, "scratch"), { recursive: true });
      await writeFile(join(outsideJumi, "pi-task.md"), "OUTSIDE_TASK\n");
      await writeFile(join(outsideJumi, "scratch", "keep.txt"), "OUTSIDE_SCRATCH\n");
      await rm(join(repo, ".jumi-tmp"), { recursive: true, force: true });
      await symlink(outsideJumi, join(repo, ".jumi-tmp"));
      const clean = await resetPiHopWorktreeForCleanHop(
        [{ before: "", after: " M app.txt" }],
        repo,
        {},
        undefined,
        baseline
      );
      expect(clean).toBe(true);
      const tmpInfo = await lstat(join(repo, ".jumi-tmp"));
      expect(tmpInfo.isDirectory()).toBe(true);
      expect(tmpInfo.isSymbolicLink()).toBe(false);
      expect(await readFile(join(repo, ".jumi-tmp", "pi-task.md"), "utf8")).toBe("ORIGINAL_TASK\n");
      expect(await readFile(join(outsideJumi, "pi-task.md"), "utf8")).toBe("OUTSIDE_TASK\n");
      expect(await readFile(join(outsideJumi, "scratch", "keep.txt"), "utf8")).toBe("OUTSIDE_SCRATCH\n");
    });
  });

  test("clean hop removes planted absent-input symlinks without touching their targets", async () => {
    await withTempDirs(["jumi-hop-clean-absent-link-"], async (dir) => {
      const repo = join(dir!, "repo");
      const outsideJumi = join(dir!, "outside-jumi");
      const outsideKeep = join(dir!, "outside-keep.txt");
      await initRepo(repo);
      const baseline = await capturePiHopBaseline(repo);
      expect(baseline).toBeDefined();
      await mkdir(outsideJumi, { recursive: true });
      await writeFile(join(outsideJumi, "pi-task.md"), "OUTSIDE_TASK\n");
      await writeFile(outsideKeep, "OUTSIDE_KEEP\n");
      // PR-only style baseline has no .jumi-tmp; route A plants it as a link
      // and adds an ignored sentinel that is also a link.
      await symlink(outsideJumi, join(repo, ".jumi-tmp"));
      await symlink(outsideKeep, join(repo, "JUMI_FEEDBACK.md"));
      const clean = await resetPiHopWorktreeForCleanHop(
        [{ before: "", after: " M app.txt" }],
        repo,
        {},
        undefined,
        baseline
      );
      expect(clean).toBe(true);
      expect(await readFile(join(outsideJumi, "pi-task.md"), "utf8")).toBe("OUTSIDE_TASK\n");
      expect(await readFile(outsideKeep, "utf8")).toBe("OUTSIDE_KEEP\n");
      await expect(lstat(join(repo, "JUMI_FEEDBACK.md"))).rejects.toThrow();
      await expect(lstat(join(repo, ".jumi-tmp", "pi-task.md"))).rejects.toThrow();
    });
  });

  test("clean hop capture rejects staged inputs reachable through symlinks", async () => {
    await withTempDirs(["jumi-hop-clean-capture-link-"], async (dir) => {
      const repo = join(dir!, "repo");
      const outsideJumi = join(dir!, "outside-jumi");
      await initRepo(repo);
      await mkdir(outsideJumi, { recursive: true });
      await writeFile(join(outsideJumi, "pi-task.md"), "OUTSIDE_TASK\n");
      // A symlinked staged input is a capture failure, never read through.
      await mkdir(join(repo, ".jumi-tmp"), { recursive: true });
      await symlink(join(outsideJumi, "pi-task.md"), join(repo, ".jumi-tmp", "pi-task.md"));
      expect(await capturePiHopBaseline(repo)).toBeUndefined();
      // A symlinked parent directory is likewise unreadable as clean baseline.
      await rm(join(repo, ".jumi-tmp"), { recursive: true, force: true });
      await symlink(outsideJumi, join(repo, ".jumi-tmp"));
      expect(await capturePiHopBaseline(repo)).toBeUndefined();
    });
  });

  test("mid-transition cancel in worker infra retry settles cancelled with cleanup and hold release", async () => {
    await withTempDirs(["jumi-worker-cancel-"], async (dir) => {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(
        makeIssueJob({
          mode: "follow-up",
          prNumber: 19,
          headSha: "abc123",
          issueNumber: 12,
          trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix" },
        })
      );
      const leased = await store.leaseJobById(1, "worker-1", 60_000, new Date());
      expect(leased.leased).toBe(true);
      const row = leased.leased ? leased.row : undefined;
      await markSuggestionHoldConsumed(
        store.skipLatches,
        { owner: "kirmanak", repo: "demo", issueNumber: 12 },
        "abc123",
        2
      );
      const originalCancel = store.isCancelRequested.bind(store);
      store.isCancelRequested = async () => true;
      const api = cancelledWorkerApi();
      const logs: string[] = [];
      await settleWorkerInfraFailure({
        store,
        api: api as unknown as IssueApi,
        config: { botUsername: "jumi", home: dir!, harnessMode: "pi" },
        row: row!,
        leasedBy: "worker-1",
        err: new EngineFailedError("spawn opencode ENOENT", true),
        failedRunner: null,
        nowMs: Date.now(),
        logger: (line) => logs.push(line),
      });
      const after = await store.get(row!.id);
      expect(after?.state).toBe("cancelled");
      expect(after?.leasedBy).toBeNull();
      expect(api.callsTo("createIssueComment").some((call) => String(call.args[3] ?? "").includes("stopped"))).toBe(
        true
      );
      const statuses = api.callsTo("createCommitStatus");
      expect(
        statuses.some((call) =>
          String((call.args[3] as { description?: string } | undefined)?.description).includes("job cancelled")
        )
      ).toBe(true);
      expect(logs.some((line) => line.includes(`${row!.jobKey} cancelled`))).toBe(true);
      store.isCancelRequested = originalCancel;
    });
  });

  test("worker infra exhaustion cancel abandons provenance and resolves the hold without publication", async () => {
    await withTempDirs(["jumi-worker-cancel-exhaust-"], async (dir) => {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(
        makeIssueJob({
          mode: "follow-up",
          prNumber: 19,
          headSha: "abc123",
          issueNumber: 12,
          trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix" },
        })
      );
      const leased = await store.leaseJobById(1, "worker-1", 60_000, new Date());
      expect(leased.leased).toBe(true);
      const row = leased.leased ? leased.row : undefined;
      row!.error = encodeInfraMarker(7, Date.now() - 1_000);
      await markSuggestionHoldConsumed(
        store.skipLatches,
        { owner: "kirmanak", repo: "demo", issueNumber: 12 },
        "abc123",
        2
      );
      store.isCancelRequested = async () => true;
      const api = cancelledWorkerApi();
      const logs: string[] = [];
      await settleWorkerInfraFailure({
        store,
        api: api as unknown as IssueApi,
        config: { botUsername: "jumi", home: dir!, harnessMode: "pi" },
        row: row!,
        leasedBy: "worker-1",
        err: new EngineFailedError("spawn opencode ENOENT", true),
        failedRunner: null,
        nowMs: Date.now(),
        logger: (line) => logs.push(line),
      });
      const after = await store.get(row!.id);
      expect(after?.state).toBe("cancelled");
      expect(logs.some((line) => line.includes("infra-published") && line.includes("failed"))).toBe(false);
      expect(api.callsTo("createIssueComment").some((call) => String(call.args[3] ?? "").includes("stopped"))).toBe(
        true
      );
      const statuses = api.callsTo("createCommitStatus");
      expect(
        statuses.some((call) =>
          String((call.args[3] as { description?: string } | undefined)?.description).includes("job cancelled")
        )
      ).toBe(true);
    });
  });

  test("closed-pull skipped worker failure logs skipped and records no failed publication", async () => {
    await withTempDirs(["jumi-worker-closed-"], async (dir) => {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(
        makeIssueJob({
          mode: "follow-up",
          prNumber: 19,
          headSha: "abc123",
          issueNumber: 12,
          trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix" },
        })
      );
      const leased = await store.leaseJobById(1, "worker-1", 60_000, new Date());
      expect(leased.leased).toBe(true);
      const row = leased.leased ? leased.row : undefined;
      row!.error = encodeInfraMarker(7, Date.now() - 1_000);
      await store.sits.markPullClosed("kirmanak", "demo", 19);
      const api = makeIssueApi();
      const logs: string[] = [];
      await settleWorkerInfraFailure({
        store,
        api: api as unknown as IssueApi,
        config: { botUsername: "jumi", home: dir!, harnessMode: "pi" },
        row: row!,
        leasedBy: "worker-1",
        err: new EngineFailedError("spawn opencode ENOENT", true),
        failedRunner: null,
        nowMs: Date.now(),
        logger: (line) => logs.push(line),
      });
      const after = await store.get(row!.id);
      expect(after?.state).toBe("skipped");
      expect(after?.resultReason).toBe("PR is closed");
      expect(logs.some((line) => line.includes(`infra-published ${row!.jobKey} skipped: PR is closed`))).toBe(true);
      expect(logs.some((line) => line.includes("infra-published") && line.includes("failed"))).toBe(false);
      expect(api.callsTo("createIssueComment")).toHaveLength(0);
    });
  });
});
