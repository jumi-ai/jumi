import { describe, expect, test } from "bun:test";
import { settleFollowUpHold } from "../src/hold_settlement.ts";
import { implementIssue } from "../src/implement.ts";
import { isOwnerDenied, loadOwnerState } from "../src/owner_denial.ts";
import type { CheckPayload } from "../src/ports.ts";
import { reviewPullRequest } from "../src/review.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { emptyCiMethods, makeBranch, makeComment, makeFile, makeIssueJob, makePR, makeRepo } from "./fixtures.ts";
import { withDirs, withWorkspace } from "./harness/temp.ts";

function chain() {
  return [{ name: "grok", type: "opencode" as const, model: "xai/grok-4.6" }];
}

function notFound(): Error {
  return new Error("Gitea API GET https://x → 404: gone");
}

describe("owner queued then broken and recovery", () => {
  test("job queued while valid stops at start once invalid", async () => {
    let mode: "valid" | "invalid" = "valid";
    const api = {
      getRepo: async (_o: string, r: string) => {
        if (r === ".jumi") throw notFound();
        if (r === "jumi-config") return makeRepo({ name: "jumi-config", default_branch: "main" });
        return makeRepo();
      },
      getRepoFile: async (_o: string, r: string) => {
        if (r === ".jumi") throw notFound();
        if (r === "jumi-config") {
          if (mode === "valid") return { found: true, content: "automerge: true\n" };
          return { found: true, content: "bad-key: 1\n" };
        }
        return { found: true, content: "automerge: true\n" };
      },
      getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
      getIssue: async () => ({
        number: 12,
        title: "t",
        body: "b",
        state: "open",
        user: { login: "a" },
        assignee: { login: "jumi" },
        assignees: [{ login: "jumi" }],
      }),
      getPR: async (_o: string, _r: string, n: number) => makePR({ number: n }),
      listOpenPulls: async () => [],
      createPullRequest: async () => makePR({ number: 3 }),
      closePullRequest: async (_o: string, _r: string, n: number) => makePR({ number: n, state: "closed" }),
      updatePullRequestBody: async (_o: string, _r: string, n: number, body: string) => makePR({ number: n, body }),
      findStickyIssueComment: async () => undefined,
      createIssueComment: async (_o: string, _r: string, _i: number, body: string) => makeComment({ body }),
      updateIssueComment: async (_o: string, _r: string, _i: number, body: string) => makeComment({ body }),
      listIssueComments: async () => [],
      listPullReviewComments: async () => [],
      listPullReviews: async () => [],
      ...emptyCiMethods(),
    } as never;
    // Queued while valid: owner check at start sees valid.
    expect(isOwnerDenied(await loadOwnerState(api, "o"))).toBe(false);
    // File breaks before the job starts.
    mode = "invalid";
    await withDirs(async (home, workdir) => {
      let ran = 0;
      const result = await implementIssue({
        api,
        job: makeIssueJob({ owner: "o", repo: "r" }),
        giteaUrl: "https://gitea.example",
        giteaToken: "t",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        logger: () => undefined,
        chain: chain() as never,
        openCodeRunner: async () => {
          ran++;
          throw new Error("no run");
        },
      } as never);
      expect(ran).toBe(0);
      expect((result as { reason?: string }).reason ?? "").toContain("o/.jumi/.jumi.yml");
    });
  });

  test("after fix the next job is not denied", async () => {
    const api = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async () => ({ found: true, content: "automerge: true\n" }),
    } as never;
    expect(isOwnerDenied(await loadOwnerState(api, "o"))).toBe(false);
  });

  test("after fix the next review is not denied", async () => {
    await withWorkspace(async (workspace) => {
      const HEAD = "c".repeat(40);
      const statuses: Array<{ state: string; description?: string }> = [];
      let ran = 0;
      const api = makeReviewApi({
        getPR: async () => makePR({ head: makeBranch({ sha: HEAD }) }),
        getPRFiles: async () => [makeFile()],
        createCommitStatus: async (_o: string, _r: string, _sha: string, s: CheckPayload) => {
          statuses.push({ state: s.state, description: s.description });
          return s;
        },
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" as const }],
        listCheckRuns: async () => [],
        listActionJobs: async () => [],
        getRepo: async (_o: string, r: string) => {
          if (r === ".jumi") throw notFound();
          if (r === "jumi-config") return { ...makeRepo(), name: "jumi-config", default_branch: "main" };
          return { ...makeRepo(), default_branch: "main" };
        },
        getRepoFile: async (_o: string, r: string) => {
          if (r === ".jumi") throw notFound();
          if (r === "jumi-config") return { found: true, content: "automerge: true\n" };
          return { found: true, content: "automerge: true\n" };
        },
      });
      // Stubbed git keeps the review off host git paths: with a bare temp
      // workspace `git rev-parse HEAD` throws outside a repo (CI TMPDIR) but
      // resolves via a parent repo locally, so real git is environment
      // dependent here. The owner file is valid so no owner denial applies.
      const gitRunner = (async (args: string[]) => {
        if (args[0] === "rev-parse") return HEAD;
        if (args[0] === "status") return "";
        return "";
      }) as never;
      // Owner is valid, so the denial reason never appears. The review may
      // still skip for unrelated reasons, but never with the owner file text.
      const result = await reviewPullRequest({
        api: api as never,
        owner: "o",
        repo: "r",
        prNumber: 7,
        model: "openai/gpt-5.5",
        workspace,
        giteaUrl: "https://gitea.example",
        giteaToken: "t",
        botUsername: "jumi",
        workspacePreparer: async () => undefined,
        logger: () => undefined,
        gitRunner,
        chain: chain() as never,
        openCodeRunner: async () => {
          ran++;
          return { status: "ok" };
        },
      } as never);
      // Recovery means the runner starts again instead of an owner denial.
      expect(ran).toBeGreaterThan(0);
      expect(result.reason ?? "").not.toContain(".jumi/.jumi.yml");
      expect(statuses.map((s) => s.description ?? "").join("\n")).not.toContain(".jumi/.jumi.yml");
    });
  });
});

describe("owner failed publish, carry and hold", () => {
  test("failed status publish still starts no runner", async () => {
    await withWorkspace(async (workspace) => {
      let ran = 0;
      const base = makeReviewApi({
        getPRFiles: async () => [makeFile()],
        createCommitStatus: async () => {
          throw new Error("down");
        },
        listCommitStatuses: async () => [],
        getRepo: async (_o: string, r: string) => {
          if (r === ".jumi") throw notFound();
          if (r === "jumi-config") return { ...makeRepo(), name: "jumi-config", default_branch: "main" };
          return { ...makeRepo(), default_branch: "main" };
        },
        getRepoFile: async (_o: string, r: string) => {
          if (r === ".jumi") throw notFound();
          if (r === "jumi-config") return { found: true, content: "bad-key: 1\n" };
          return { found: true, content: "automerge: true\n" };
        },
      });
      const result = await reviewPullRequest({
        api: base as never,
        owner: "o",
        repo: "r",
        prNumber: 7,
        model: "openai/gpt-5.5",
        workspace,
        giteaUrl: "https://gitea.example",
        giteaToken: "t",
        botUsername: "jumi",
        workspacePreparer: async () => undefined,
        logger: () => undefined,
        chain: chain() as never,
        openCodeRunner: async () => {
          ran++;
          return { status: "ok" };
        },
      } as never);
      expect(ran).toBe(0);
      expect(result.reason ?? "").toContain("o/.jumi/.jumi.yml");
    });
  });

  test("green-verdict carry is denied when the owner file is invalid", async () => {
    await withWorkspace(async (workspace) => {
      const MERGE = "c".repeat(40);
      const P1 = "a".repeat(40);
      const P2 = "b".repeat(40);
      const TREE = "e".repeat(40);
      const marker = "<!-- jumi-review:o/r#7 -->";
      const greenBody = `${marker}\n### Jumi review\n\nReviewed commit: \`${P1}\`\n\nAll good.\n\n<!-- jumi-check: success -->`;
      let ran = 0;
      const statuses: Array<{ state: string; description?: string }> = [];
      const api = makeReviewApi({
        getPR: async () => makePR({ head: makeBranch({ sha: MERGE }) }),
        getRepo: async (_o: string, r: string) => {
          if (r === ".jumi") throw notFound();
          if (r === "jumi-config") return { ...makeRepo(), name: "jumi-config", default_branch: "main" };
          return { ...makeRepo(), default_branch: "main" };
        },
        getPRFiles: async () => [makeFile({ filename: "src/pr.ts" })],
        listIssueComments: async () => [makeComment({ id: 50, body: greenBody })],
        listPullReviews: async () => [],
        listPullReviewComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" as const }],
        listCheckRuns: async () => [],
        listActionJobs: async () => [],
        getRepoFile: async (_o: string, r: string) => {
          if (r === ".jumi") throw notFound();
          if (r === "jumi-config") return { found: true, content: "bad-key: 1\n" };
          return { found: true, content: "automerge: true\n" };
        },
        createCommitStatus: async (_o: string, _r: string, _s: string, status: never) => {
          statuses.push(status as { state: string; description?: string });
          return status;
        },
      });
      const gitRunner = (async (args: string[]) => {
        if (args[0] === "rev-list") return `${MERGE} ${P1} ${P2}`;
        if (args[0] === "rev-parse") {
          if (args.includes("HEAD^{tree}")) return TREE;
          return MERGE;
        }
        if (args[0] === "merge-tree") return TREE;
        if (args[0] === "diff" && args.includes("--name-only")) return "src/target.ts\0";
        if (args[0] === "merge-base") return "";
        if (args[0] === "log") return "";
        if (args[0] === "diff") return "";
        if (args[0] === "status") return "?? JUMI_REVIEW.md";
        if (args[0] === "ls-files" || args[0] === "checkout") return "";
        if (args[0] === "ls-tree") return "";
        if (args[0] === "show") throw new Error("no base file");
        throw new Error(`unexpected git ${args.join(" ")}`);
      }) as never;
      const result = await reviewPullRequest({
        api: api as never,
        owner: "o",
        repo: "r",
        prNumber: 7,
        model: "openai/gpt-5.5",
        workspace,
        giteaUrl: "https://gitea.example",
        giteaToken: "t",
        botUsername: "jumi",
        workspacePreparer: async () => undefined,
        logger: () => undefined,
        verdictContract: "legacy" as never,
        gitRunner,
        chain: chain() as never,
        openCodeRunner: async () => {
          ran++;
          return { status: "ok" };
        },
      } as never);
      expect(ran).toBe(0);
      expect(result.status).toBe("skipped");
      expect(result.reason ?? "").toContain("o/.jumi/.jumi.yml");
      expect(statuses.at(-1)?.state).toBe("failure");
      expect(statuses.at(-1)?.description ?? "").toContain("o/.jumi/.jumi.yml");
      // No earlier green verdict is carried onto the head.
      expect(
        statuses
          .map((s) => s.description ?? "")
          .join("\n")
          .toLowerCase()
      ).not.toContain("carried");
    });
  });

  test("hold settlement keeps when owner denied", async () => {
    const logs: string[] = [];
    const api = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (_o: string, r: string) => {
        if (r === ".jumi") throw notFound();
        if (r === "jumi-config") return { found: true, content: "bad-key: 1\n" };
        return { found: false };
      },
      listOpenPulls: async () => [makePR({ number: 7 })],
      getPR: async (_o: string, _r: string, n: number) => makePR({ number: n }),
      listCommitStatuses: async () => [],
    } as never;
    await settleFollowUpHold({
      api,
      owner: "o",
      repo: "r",
      prNumber: 7,
      latches: { read: async () => ({ consumed: true, headSha: "headsha", count: 1 }) } as never,
      latchKey: { owner: "o", repo: "r", issueNumber: 12 } as never,
      intent: { kind: "completed" } as never,
      botUsername: "jumi",
      defaultBranch: "main",
      log: (m: string) => logs.push(m),
    });
    expect(logs.join("\n")).toContain("o/.jumi/.jumi.yml");
  });
});
