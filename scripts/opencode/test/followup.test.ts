import { describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readCiState } from "../src/ci.ts";
import {
  ciStatePath,
  claimFilePath,
  conflictStatePath,
  followUpStatePath,
  readClaim,
  stuckStatePath,
  writeClaim,
} from "../src/claim.ts";
import { readConflictState, writeConflictState } from "../src/conflict.ts";
import { EngineFailedError } from "../src/engine.ts";
import { attachmentsTrackedReason, engineScratchTrackedReason } from "../src/engine_scratch.ts";
import {
  assessAnswerRoundReview,
  blockingOpenQuestionCountWithInlines,
  buildFeedbackMarkdown,
  CI_PENDING_RETRY_MS,
  collectFollowUpItems,
  FEEDBACK_MAX_BYTES,
  FOLLOWUP_TIMEOUT_MS,
  type FollowUpItems,
  hasUnhandledFollowUpItems,
  isBlockingQuestionInline,
  isJumiPullReviewFinding,
  isJumiReviewFinding,
  openMaintainerQuestionsAnyTrailer,
  parsePrHeadChangedReason,
  pickLatestJumiFinding,
  pickLatestJumiReview,
  readFollowUpState,
  implementFollowUp as realImplementFollowUp,
  needsFollowUp as realNeedsFollowUp,
  writeFollowUpState,
} from "../src/followup.ts";
import { traced } from "./golden/trace.ts";

const implementFollowUp = traced("implementFollowUp", realImplementFollowUp);
const needsFollowUp = traced("needsFollowUp", realNeedsFollowUp);

import type { IssueApi } from "../src/gitea_issues.ts";
import { PR_BODY_FENCE_END, PR_BODY_FENCE_START } from "../src/implement.ts";
import { QUOTA_MESSAGE, QUOTA_STUCK_TEXT } from "../src/quota.ts";
import { standingPodRuntime } from "../src/runtime.ts";
import { fingerprintFollowUpText, writeStuckState } from "../src/stuck.ts";
import type { GiteaPullReview } from "../src/types.ts";
import { probeWorkerMcpServer } from "../src/worker_mcp.ts";
import type { GitRunner } from "../src/workspace.ts";
import { forEachForge, makeIssueApi } from "./fakes/forge.ts";
import { makeComment, makeIssue, makeIssueJob, makePR, makeRepo, makeUser } from "./fixtures.ts";
import { withDirs } from "./harness/temp.ts";

function stripGitConfigArgs(args: string[]): string[] {
  const result = [...args];
  while (result[0] === "-c") result.splice(0, 2);
  return result;
}

function jumiPr() {
  const repo = makeRepo();
  return makePR({
    number: 127,
    title: "Fix the thing",
    body: "Fixes #12",
    user: makeUser({ login: "jumi" }),
    html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/127",
    head: {
      label: "kirmanak:jumi/issue-12-fix-the-thing",
      ref: "jumi/issue-12-fix-the-thing",
      sha: "headsha",
      repo,
      repo_id: repo.id,
    },
  });
}

function jumiReviewSticky(opts: { id?: number; sha?: string; finding?: string; createdAt?: string } = {}) {
  const sha = opts.sha ?? "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  return makeComment({
    id: opts.id ?? 38022,
    body: [
      "<!-- jumi-review:kirmanak/demo#127 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${sha}\``,
      "",
      opts.finding ?? "🟡 risk: guard the null deref in `connectToServer`",
      "<!-- jumi-check: failure -->",
    ].join("\n"),
    user: makeUser({ login: "jumi" }),
    created_at: opts.createdAt ?? "2026-09-11T00:00:00Z",
  });
}

function followupApi(
  overrides: Partial<IssueApi> = {}
): IssueApi & { comments: string[]; pulls: unknown[]; commentIndexes: number[] } {
  const comments: string[] = [];
  const pulls: unknown[] = [];
  const commentIndexes: number[] = [];
  const fake = makeIssueApi({
    getIssue: async () => makeIssue(),
    listOpenPulls: async () => [jumiPr()],
    createPullRequest: async (_owner, _repo, pull) => {
      pulls.push(pull);
      return makePR({ number: 3, title: pull.title, body: pull.body });
    },
    createIssueComment: async (_owner, _repo, index, body) => {
      commentIndexes.push(index);
      comments.push(body);
      return makeComment({ body });
    },
    updateIssueComment: async (_owner, _repo, _id, body) => {
      comments.push(body);
      return makeComment({ body });
    },
    listIssueComments: async () => [
      makeComment({ id: 55, body: "please fix the tests", user: makeUser({ login: "alice" }) }),
    ],
    ...overrides,
  });
  return Object.assign(fake, { comments, pulls, commentIndexes });
}

function followUpJob(overrides: Parameters<typeof makeIssueJob>[0] = {}) {
  return makeIssueJob({
    mode: "follow-up",
    prNumber: 127,
    trigger: { event: "issue_comment", commentId: 55, sender: "alice" },
    ...overrides,
  });
}

function makeReview(overrides: Partial<GiteaPullReview> = {}): GiteaPullReview {
  return {
    id: 9,
    body: "please change this",
    user: makeUser({ login: "alice" }),
    state: "REQUEST_CHANGES",
    ...overrides,
  };
}

describe("implementFollowUp", () => {
  test("skips when no open jumi closing PR", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi({
        listOpenPulls: async () => [makePR({ title: "Fix", body: "Fixes #12", user: makeUser({ login: "alice" }) })],
      });
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async () => {
          throw new Error("opencode should not run");
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "no open jumi closing PR" });
      expect(api.pulls).toHaveLength(0);
    });
  });

  test("continues on the current head and keeps the original review-failure sticky", async () => {
    await withDirs(async (home, workdir) => {
      const oldSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const pr = jumiPr();
      const api = followupApi({
        listOpenPulls: async () => [pr],
        listIssueComments: async () => [
          makeComment({
            id: 38022,
            body: [
              "<!-- jumi-review:kirmanak/demo#127 -->",
              "### Jumi review",
              "",
              `Reviewed commit: \`${oldSha}\``,
              "",
              "please fix the tests",
              "<!-- jumi-check: failure -->",
            ].join("\n"),
            user: makeUser({ login: "jumi" }),
          }),
        ],
      });
      let feedback = "";
      const result = await implementFollowUp({
        api,
        job: followUpJob({
          headSha: oldSha,
          trigger: { event: "review-failure", sender: "jumi" },
        }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return " M src/demo.ts";
          return "";
        },
        openCodeRunner: async () => {
          feedback = await readFile(join(workdir, "kirmanak/demo/12/JUMI_FEEDBACK.md"), "utf8");
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result.status).toBe("pushed");
      expect(feedback).toContain("please fix the tests");
      expect(feedback).toContain(oldSha);
    });
  });

  describe("PR body refresh", () => {
    const fenced = (text: string) => `${PR_BODY_FENCE_START}\n${text}\n${PR_BODY_FENCE_END}`;
    const posted = `Human note above.\n\n${fenced("Old writeup.\n\nFixes #12\n\n_Jumi · opencode · openai/gpt-5.5_")}\n\nHuman note below.`;

    async function runFollowUp(opts: {
      body: string;
      porcelain?: string;
      writePr?: (current: string | null) => string | null;
      updateBody?: IssueApi["updatePullRequestBody"];
      logs?: string[];
    }) {
      const patches: string[] = [];
      let seeded: string | null = null;
      let statusSawPrFile = false;
      let result: Awaited<ReturnType<typeof implementFollowUp>> | undefined;
      await withDirs(async (home, workdir) => {
        const worktree = join(workdir, "kirmanak/demo/12");
        const pr = { ...jumiPr(), body: opts.body };
        const api = followupApi({
          listOpenPulls: async () => [pr],
          getPR: async () => pr,
          updatePullRequestBody:
            opts.updateBody ??
            (async (_owner, _repo, index, body) => {
              patches.push(body);
              return makePR({ number: index, body });
            }),
        });
        result = await implementFollowUp({
          api,
          job: followUpJob(),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "openai/gpt-5.5",
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner: async (args) => {
            const gitArgs = stripGitConfigArgs(args);
            if (gitArgs[0] === "rev-parse") return "abc123";
            if (gitArgs[0] === "status") {
              if (await Bun.file(join(worktree, "JUMI_PR.md")).exists()) statusSawPrFile = true;
              return opts.porcelain ?? " M src/demo.ts";
            }
            return "";
          },
          openCodeRunner: async () => {
            const path = join(worktree, "JUMI_PR.md");
            seeded = (await Bun.file(path).exists()) ? await readFile(path, "utf8") : null;
            const next = opts.writePr?.(seeded);
            if (next != null) await writeFile(path, next);
            else if (opts.writePr) await rm(path, { force: true });
            return { status: "ok" };
          },
          logger: (message: string) => {
            opts.logs?.push(message);
          },
        });
      });
      return { result, patches, seeded: seeded as string | null, statusSawPrFile };
    }

    test("seeds the posted region and replaces only the fence after a push", async () => {
      const run = await runFollowUp({ body: posted, writePr: () => "New writeup with lifecycle." });
      expect(run.result?.status).toBe("pushed");
      expect(run.seeded).toBe("Old writeup.\n\nFixes #12\n");
      expect(run.statusSawPrFile).toBe(false);
      expect(run.patches).toEqual([
        `Human note above.\n\n${fenced("New writeup with lifecycle.\n\nFixes #12\n\n_Jumi · opencode · openai/gpt-5.5_")}\n\nHuman note below.`,
      ]);
    });

    test("appends a fenced Jumi section to an unfenced body", async () => {
      const run = await runFollowUp({ body: "Maintainer text.\n\nFixes #12", writePr: () => "Should land below." });
      expect(run.result?.status).toBe("pushed");
      expect(run.seeded).toBeNull();
      expect(run.statusSawPrFile).toBe(false);
      expect(run.patches).toHaveLength(1);
      const patched = run.patches[0] ?? "";
      expect(patched.startsWith("Maintainer text.\n\nFixes #12")).toBe(true);
      expect(patched.slice(0, "Maintainer text.\n\nFixes #12".length)).toBe("Maintainer text.\n\nFixes #12");
      expect(patched).toContain(`${PR_BODY_FENCE_START}\nShould land below.`);
      expect(patched).toContain(PR_BODY_FENCE_END);
    });

    test("a second round replaces only the appended region", async () => {
      const original = "Maintainer text.\n\nFixes #12";
      const first = await runFollowUp({ body: original, writePr: () => "First disclosure." });
      expect(first.patches).toHaveLength(1);
      const firstBody = first.patches[0] ?? "";
      expect(firstBody.startsWith(original)).toBe(true);
      const second = await runFollowUp({ body: firstBody, writePr: () => "Second disclosure." });
      expect(second.patches).toHaveLength(1);
      const secondBody = second.patches[0] ?? "";
      expect(secondBody.startsWith(original)).toBe(true);
      expect(secondBody).toContain("Second disclosure.");
      expect(secondBody).not.toContain("First disclosure.");
    });

    test("leaves the posted body when JUMI_PR.md is removed or empty", async () => {
      expect((await runFollowUp({ body: posted, writePr: () => null })).patches).toEqual([]);
      expect((await runFollowUp({ body: posted, writePr: () => "  \n" })).patches).toEqual([]);
    });

    test("refreshes the posted body when the follow-up has no changes", async () => {
      const run = await runFollowUp({ body: posted, porcelain: "", writePr: () => "New writeup." });
      expect(run.result?.status).toBe("no-changes");
      expect(run.patches).toEqual([
        `Human note above.\n\n${fenced("New writeup.\n\nFixes #12\n\n_Jumi · opencode · openai/gpt-5.5_")}\n\nHuman note below.`,
      ]);
    });

    test("a failed body PATCH does not fail the pushed fix", async () => {
      const logs: string[] = [];
      const run = await runFollowUp({
        body: posted,
        writePr: () => "New writeup.",
        updateBody: async () => {
          throw new Error("gitea 500");
        },
        logs,
      });
      expect(run.result?.status).toBe("pushed");
      expect(logs.some((line) => line.includes("PR body not refreshed:"))).toBe(true);
    });

    test("an identical body refresh logs the reason instead of returning silently", async () => {
      const logs: string[] = [];
      const run = await runFollowUp({
        body: posted,
        porcelain: "",
        writePr: () => "Old writeup.\n\nFixes #12",
        logs,
      });
      expect(run.result?.status).toBe("no-changes");
      expect(run.patches).toEqual([]);
      expect(logs.some((line) => line.includes("PR body not refreshed:"))).toBe(true);
    });

    test("an empty description logs the reason instead of returning silently", async () => {
      const logs: string[] = [];
      const run = await runFollowUp({ body: posted, porcelain: "", writePr: () => null, logs });
      expect(run.patches).toEqual([]);
      expect(logs.some((line) => line.includes("PR body not refreshed:"))).toBe(true);
    });
  });

  test("rejected push because the remote moved skips without burning a follow-up round", async () => {
    await withDirs(async (home, workdir) => {
      let committed = false;
      let fetched = false;
      const result = await implementFollowUp({
        api: followupApi(),
        job: followUpJob({ headSha: "oldsha" }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "commit") committed = true;
          if (gitArgs[0] === "fetch") fetched = true;
          if (gitArgs[0] === "push") throw new Error("non-fast-forward");
          if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/jumi/issue-12-fix-the-thing")) {
            return fetched ? "newsha" : "oldsha";
          }
          if (gitArgs[0] === "rev-parse") return committed ? "localsha" : "oldsha";
          if (gitArgs[0] === "status") return " M src/demo.ts";
          return "";
        },
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "PR head changed from oldsha to newsha" });
      expect(parsePrHeadChangedReason("PR head changed from oldsha to newsha")).toEqual({
        from: "oldsha",
        to: "newsha",
      });
      expect(await readFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12))).toMatchObject({ round: 0 });
    });
  });

  test("failed push when the remote did not move rethrows instead of skipping", async () => {
    await withDirs(async (home, workdir) => {
      let committed = false;
      await expect(
        implementFollowUp({
          api: followupApi(),
          job: followUpJob({ headSha: "oldsha" }),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "openai/gpt-5.5",
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner: async (args) => {
            const gitArgs = stripGitConfigArgs(args);
            if (gitArgs[0] === "commit") committed = true;
            if (gitArgs[0] === "push") throw new Error("authentication failed");
            if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/jumi/issue-12-fix-the-thing")) return "oldsha";
            if (gitArgs[0] === "rev-parse") return committed ? "localsha" : "oldsha";
            if (gitArgs[0] === "status") return " M src/demo.ts";
            return "";
          },
          openCodeRunner: async () => ({ status: "ok" }),
          logger: () => undefined,
        })
      ).rejects.toThrow("authentication failed");
    });
  });

  test("follows up on an assigned foreign PR head ref", async () => {
    await withDirs(async (home, workdir) => {
      const repo = makeRepo();
      const foreign = makePR({
        number: 50,
        title: "chore(deps)",
        body: "",
        user: makeUser({ login: "renovate" }),
        html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/50",
        head: {
          label: "kirmanak:renovate/all-digest",
          ref: "renovate/all-digest",
          sha: "headsha",
          repo,
          repo_id: repo.id,
        },
      });
      const api = followupApi({
        getIssue: async () =>
          makeIssue({
            number: 50,
            title: "chore(deps)",
            body: "",
            html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/50",
            user: makeUser({ login: "renovate" }),
            pull_request: { merged_at: null },
          }),
        listOpenPulls: async () => [foreign],
      });
      const gitCalls: string[][] = [];
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        gitCalls.push(gitArgs);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return " M src/demo.ts";
        return "";
      };
      await implementFollowUp({
        api,
        job: followUpJob({
          issueNumber: 50,
          prNumber: 50,
          title: "chore(deps)",
          body: "",
          htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/50",
        }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      expect(gitCalls.some((args) => args.includes("renovate/all-digest"))).toBe(true);
      expect(gitCalls.some((args) => args[0] === "push")).toBe(true);
      expect(api.pulls).toHaveLength(0);
    });
  });

  test("checks out pr.head.ref, not a freshly slugged branch from a retitled issue", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi();
      const gitCalls: string[][] = [];
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        gitCalls.push(gitArgs);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return " M src/demo.ts";
        return "";
      };
      await implementFollowUp({
        api,
        job: followUpJob({ title: "Completely Retitled Issue" }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      const slugged = "jumi/issue-12-completely-retitled-issue";
      expect(gitCalls.some((args) => args.includes(slugged))).toBe(false);
      expect(gitCalls.some((args) => args.includes("jumi/issue-12-fix-the-thing"))).toBe(true);
      expect(gitCalls.some((args) => args[0] === "worktree" && args[1] === "add" && args.includes("origin/main"))).toBe(
        false
      );
      expect(
        gitCalls.some(
          (args) =>
            args[0] === "worktree" &&
            args[1] === "add" &&
            args.includes("-B") &&
            args.includes("jumi/issue-12-fix-the-thing") &&
            args.includes("origin/jumi/issue-12-fix-the-thing")
        )
      ).toBe(true);
      expect(
        gitCalls.some(
          (args) =>
            args[0] === "worktree" &&
            args[1] === "add" &&
            !args.includes("-B") &&
            args.includes("jumi/issue-12-fix-the-thing")
        )
      ).toBe(false);
    });
  });

  test("checks out origin PR branch even when a stale local ref exists", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi();
      const gitCalls: string[][] = [];
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        gitCalls.push(gitArgs);
        if (gitArgs[0] === "show-ref") return "";
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return " M src/demo.ts";
        return "";
      };
      await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      expect(
        gitCalls.some(
          (args) =>
            args[0] === "worktree" &&
            args[1] === "add" &&
            args.includes("-B") &&
            args.includes("jumi/issue-12-fix-the-thing") &&
            args.includes("origin/jumi/issue-12-fix-the-thing")
        )
      ).toBe(true);
      expect(
        gitCalls.some(
          (args) =>
            args[0] === "worktree" &&
            args[1] === "add" &&
            !args.includes("-B") &&
            args.includes("jumi/issue-12-fix-the-thing")
        )
      ).toBe(false);
    });
  });

  test("existing worktree resets hard to origin PR branch", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi();
      await mkdir(join(workdir, "kirmanak", "demo", "12", ".git"), { recursive: true });
      const gitCalls: string[][] = [];
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        gitCalls.push(gitArgs);
        if (gitArgs[0] === "show-ref") return "";
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return " M src/demo.ts";
        return "";
      };
      await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      expect(gitCalls.some((args) => args[0] === "worktree" && args[1] === "add")).toBe(false);
      expect(gitCalls.some((args) => args[0] === "checkout" && args.includes("jumi/issue-12-fix-the-thing"))).toBe(
        true
      );
      expect(
        gitCalls.some(
          (args) =>
            args[0] === "reset" && args.includes("--hard") && args.includes("origin/jumi/issue-12-fix-the-thing")
        )
      ).toBe(true);
    });
  });

  test("writes JUMI_FEEDBACK.md and runs the follow-up engine", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi();
      let kind: string | undefined;
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async (opts) => {
          if ("prompt" in opts) return { status: "ok" };
          kind = opts.trace?.kind;
          expect("prompt" in opts).toBe(false);
          const feedback = await readFile(join(workdir, "kirmanak/demo/12/JUMI_FEEDBACK.md"), "utf8");
          expect(feedback).toContain("please fix the tests");
          expect(feedback).toContain("pulls/127");
          expect(feedback).toContain("jumi/issue-12-fix-the-thing");
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(kind).toBe("follow-up");
    });
  });

  test("writes webhook review content into JUMI_FEEDBACK.md without a review id", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi({
        listIssueComments: async () => [],
        listPullReviews: async () => [],
      });
      await implementFollowUp({
        api,
        job: followUpJob({
          trigger: {
            event: "pull_request_comment",
            sender: "alice",
            body: "please rename",
          },
        }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          if ("prompt" in (opts as unknown as Record<string, unknown>)) return { status: "ok" };
          const feedback = await readFile(join(workdir, "kirmanak/demo/12/JUMI_FEEDBACK.md"), "utf8");
          expect(feedback).toContain("please rename");
          return { status: "ok" };
        },
        logger: () => undefined,
      });
    });
  });

  test("pushes to existing branch and does not call createPullRequest", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi();
      const gitCalls: string[][] = [];
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        gitCalls.push(gitArgs);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return " M src/demo.ts";
        return "";
      };
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      expect(result).toEqual({
        status: "pushed",
        prNumber: 127,
        htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/127",
      });
      expect(api.pulls).toHaveLength(0);
      expect(gitCalls.find((args) => args[0] === "push")).toEqual([
        "push",
        "-u",
        "origin",
        "jumi/issue-12-fix-the-thing",
      ]);
      expect(gitCalls.some((args) => args[0] === "push" && args.includes("--force"))).toBe(false);
      expect(api.comments.at(-1)).toContain("Pushed follow-up to");
      expect(api.commentIndexes.at(-1)).toBe(127);
    });
  });

  test.each([
    ["engine scratch", ".jumi-tmp", ".jumi-tmp/auth.json\0", engineScratchTrackedReason],
    ["attachments", ".jumi-attachments", ".jumi-attachments/note.txt\0", attachmentsTrackedReason],
  ] as const)("does not push when the tip tracks %s", async (_label, dir, listed, reasonFor) => {
    await withDirs(async (home, workdir) => {
      const api = followupApi();
      const gitCalls: string[][] = [];
      let kind: string | undefined;
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        gitCalls.push(gitArgs);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "1";
        if (gitArgs[0] === "ls-tree") return gitArgs.includes(dir) ? listed : "";
        return "";
      };
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async (opts) => {
          kind = opts.trace?.kind;
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      const reason = reasonFor("jumi/issue-12-fix-the-thing");
      expect(kind).toBe("follow-up");
      expect(result).toEqual({ status: "skipped", reason });
      expect(gitCalls.some((args) => args[0] === "push")).toBe(false);
      expect(gitCalls.some((args) => args[0] === "ls-tree" && args.includes(dir))).toBe(true);
      expect(api.comments.at(-1)).toContain(reason);
    });
  });

  test.each([
    ["engine scratch", ".jumi-tmp", ".jumi-tmp/auth.json\0", engineScratchTrackedReason],
    ["attachments", ".jumi-attachments", ".jumi-attachments/note.txt\0", attachmentsTrackedReason],
  ] as const)("tip refusal for %s survives a throwing destroy", async (_label, dir, listed, reasonFor) => {
    await withDirs(async (home, workdir) => {
      const api = followupApi();
      const gitCalls: string[][] = [];
      const runtime = {
        ...standingPodRuntime,
        destroyRuntimeWorkspace: async () => {
          throw new Error("destroy boom");
        },
      };
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        runtime,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          gitCalls.push(gitArgs);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "1";
          if (gitArgs[0] === "ls-tree") return gitArgs.includes(dir) ? listed : "";
          return "";
        },
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      const reason = reasonFor("jumi/issue-12-fix-the-thing");
      expect(result).toEqual({ status: "skipped", reason });
      expect(gitCalls.some((args) => args[0] === "push")).toBe(false);
      expect(api.comments.some((body) => body.includes("Jumi failed"))).toBe(false);
      expect(api.comments.at(-1)).toContain(reason);
      expect((await readFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12))).round).toBe(0);
    });
  });

  test("closes the existing closer and does not push when the issue is closed after OpenCode", async () => {
    await withDirs(async (home, workdir) => {
      let gets = 0;
      const closed: number[] = [];
      const api = followupApi({
        getIssue: async () => {
          gets++;
          return gets >= 3 ? makeIssue({ state: "closed" }) : makeIssue();
        },
        closePullRequest: async (_owner, _repo, index) => {
          closed.push(index);
          return makePR({ number: index, state: "closed" });
        },
      });
      const gitCalls: string[][] = [];
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        gitCalls.push(gitArgs);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return " M src/demo.ts";
        return "";
      };
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "issue is closed" });
      expect(closed).toEqual([127]);
      expect(gitCalls.some((args) => args[0] === "push")).toBe(false);
      expect(gitCalls.some((args) => args[0] === "push" && args.includes("--force"))).toBe(false);
      expect(api.comments.at(-1)).toContain("Closing this PR because the issue was closed.");
      expect(api.commentIndexes.at(-1)).toBe(127);
    });
  });

  test("clean tree → no-changes, no PR", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi();
      const gitCalls: string[][] = [];
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        gitCalls.push(gitArgs);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "no-changes" });
      expect(api.pulls).toHaveLength(0);
      expect(api.comments.at(-1)).toContain("no follow-up changes");
      expect(gitCalls.some((args) => args[0] === "push")).toBe(false);
      expect(
        gitCalls.some((args) => args[0] === "rev-list" && args.includes("origin/jumi/issue-12-fix-the-thing..HEAD"))
      ).toBe(true);
    });
  });

  test("child extraEnv has GIT_AUTH_TOKEN and not GITEA_BOT_TOKEN", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi();
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      let extraEnv: Record<string, string> | undefined;
      await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async (opts) => {
          extraEnv = opts.extraEnv;
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(extraEnv?.GIT_AUTH_TOKEN).toBe("bot-token");
      expect(extraEnv?.GITEA_BOT_TOKEN).toBeUndefined();
      expect(extraEnv?.JAVA_HOME).toBe(process.env.JAVA_HOME || "/opt/java/openjdk");
      expect(extraEnv?.GRADLE_USER_HOME).toBe(join(process.env.WORKDIR || "/work", ".gradle"));
      expect(extraEnv?.GRADLE_OPTS).toBe("-Dorg.gradle.daemon=false");
      expect(extraEnv?.JAVA_TOOL_OPTIONS).toContain(
        `-Djava.io.tmpdir=${join(workdir, "kirmanak/demo/12/.jumi-tmp/scratch")}`
      );
      expect(extraEnv?.JAVA_TOOL_OPTIONS).toContain("-Duser.home=");
      expect(extraEnv?.JAVA_TOOL_OPTIONS).toContain("-Dmaven.repo.local=");
      expect(extraEnv?.TMPDIR).toBe(join(workdir, "kirmanak/demo/12/.jumi-tmp/scratch"));
    });
  });

  test("abort after push does not open a PR", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi();
      const abort = new AbortController();
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return " M src/demo.ts";
        if (gitArgs[0] === "push") abort.abort();
        return "";
      };
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        abortSignal: abort.signal,
        gitRunner,
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "cancelled" });
      expect(api.pulls).toHaveLength(0);
    });
  });

  test("configured maxFollowupRounds cap sticks (round 5 of 5 stuck, round 3 of 5 runs)", async () => {
    await withDirs(async (home, workdir) => {
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 5,
        lastHeadSha: "abc",
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const api = followupApi();
      let openCode = 0;
      const stuck = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        maxFollowupRounds: 5,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(stuck).toEqual({ status: "skipped", reason: "stuck: too many follow-up rounds" });
      expect(openCode).toBe(0);
      expect(api.comments.at(-1)).toContain("stuck: too many follow-up rounds");
    });

    await withDirs(async (home, workdir) => {
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 3,
        lastHeadSha: "abc",
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      let openCode = 0;
      const result = await implementFollowUp({
        api: followupApi(),
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        maxFollowupRounds: 5,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result.status).not.toBe("skipped");
      expect(openCode).toBe(2);
    });
  });

  test("post-cap trusted maintainer answer runs one round past the cap", async () => {
    await withDirs(async (home, workdir) => {
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 3,
        lastHeadSha: "abc",
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const answerReview = makeReview({
        id: 38024,
        body: [
          "<!-- jumi-review:kirmanak/demo#127 -->",
          "### Jumi review",
          "",
          "src/foo.ts:12: ❓ maintainer: please file a follow-up issue for the leftover scope?",
          "<!-- jumi-check: success -->",
        ].join("\n"),
        user: makeUser({ login: "jumi" }),
        state: "APPROVED",
        commit_id: "headsha",
      });
      const api = followupApi({ listPullReviews: async () => [answerReview] });
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      let openCode = 0;
      const logs: string[] = [];
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: (message: string) => {
          logs.push(message);
        },
      });
      expect(result.status).not.toBe("skipped");
      expect(openCode).toBe(2);
      expect(logs.some((line) => line.includes("answer round past cap for kirmanak/demo#127 (comment 55)"))).toBe(true);
    });
  });

  test("max 3 rounds → stuck, no OpenCode", async () => {
    await withDirs(async (home, workdir) => {
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 3,
        lastHeadSha: "abc",
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const api = followupApi();
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "stuck: too many follow-up rounds" });
      expect(openCode).toBe(0);
      expect(api.comments.at(-1)).toContain("stuck: too many follow-up rounds");
    });
  });

  test("leftover HOME follow-up files are unset, not a second source of truth", async () => {
    await withDirs(async (home, workdir) => {
      const path = followUpStatePath(home, "kirmanak", "demo", 12);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(
        path,
        `${JSON.stringify({
          prNumber: 127,
          round: 3,
          lastHeadSha: "abc",
          handledCommentIds: [],
          handledReviewIds: [],
          handledReviewFindings: [],
          updatedAt: "2026-05-23T00:00:00Z",
        })}\n`
      );
      let openCode = 0;
      const result = await implementFollowUp({
        api: followupApi(),
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return " M src/demo.ts";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result.status).not.toBe("skipped");
      expect(openCode).toBe(1);
    });
  });

  test("same finding 4× → stuck sticky, no OpenCode, assignment stays", async () => {
    await withDirs(async (home, workdir) => {
      const hash = fingerprintFollowUpText("please fix the tests")!;
      await writeStuckState(stuckStatePath(home, "kirmanak", "demo", 12), {
        fingerprints: [
          { kind: "action", hash },
          { kind: "action", hash },
          { kind: "action", hash },
        ],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const api = followupApi();
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "stuck: repeated action" });
      expect(openCode).toBe(0);
      expect(api.comments.at(-1)).toContain("stuck: repeated action");
      expect(await api.getIssue("kirmanak", "demo", 12)).toEqual(makeIssue());
    });
  });

  test("review then CI then same review is not ping-pong", async () => {
    await withDirs(async (home, workdir) => {
      const a = fingerprintFollowUpText("please fix the tests")!;
      await writeStuckState(stuckStatePath(home, "kirmanak", "demo", 12), {
        fingerprints: [
          { kind: "action", hash: a },
          { kind: "ci", hash: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" },
        ],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      let openCode = 0;
      const result = await implementFollowUp({
        api: followupApi(),
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result.status).not.toBe("skipped");
      expect(openCode).toBe(2);
    });
  });

  test("findings-only review body with inlines is not stuck on the empty writeup hash", async () => {
    await withDirs(async (home, workdir) => {
      const writeup = [
        "<!-- jumi-review:kirmanak/demo#127 -->",
        "### Jumi review",
        "",
        "Reviewed commit: `headsha`",
        "",
        "<!-- jumi-check: failure -->",
      ].join("\n");
      const inlineBody =
        "🟡 risk: stuck fingerprint ignores the inlines that now carry the findings.\n\n<!-- jumi-review:kirmanak/demo#127 -->";
      const lastReview = makeComment({ id: 88, body: writeup, user: makeUser({ login: "jumi" }) });
      const bodyOnly = buildFeedbackMarkdown({
        pr: jumiPr(),
        trigger: { event: "review-failure", sender: "jumi" },
        comments: [],
        inlines: [],
        reviews: [],
        lastReview,
      });
      const emptyHash = fingerprintFollowUpText(bodyOnly.markdown)!;
      await writeStuckState(stuckStatePath(home, "kirmanak", "demo", 12), {
        fingerprints: [
          { kind: "action", hash: emptyHash },
          { kind: "action", hash: emptyHash },
          { kind: "action", hash: emptyHash },
        ],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      let openCode = 0;
      const result = await implementFollowUp({
        api: followupApi({
          listIssueComments: async () => [],
          listPullReviews: async () => [
            makeReview({
              id: 88,
              body: writeup,
              state: "REQUEST_CHANGES",
              commit_id: "headsha",
              user: makeUser({ login: "jumi" }),
            }),
          ],
          listPullReviewComments: async () => [
            makeComment({
              id: 11,
              body: inlineBody,
              user: makeUser({ login: "jumi" }),
            }),
          ],
        }),
        job: followUpJob({ trigger: { event: "review-failure", sender: "jumi" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result.status).not.toBe("skipped");
      expect(openCode).toBe(2);
    });
  });

  test("same unresolved inline finding 4× → stuck sticky, no OpenCode", async () => {
    await withDirs(async (home, workdir) => {
      const writeup = [
        "<!-- jumi-review:kirmanak/demo#127 -->",
        "### Jumi review",
        "",
        "Reviewed commit: `headsha`",
        "",
        "<!-- jumi-check: failure -->",
      ].join("\n");
      const inlineBody =
        "🟡 risk: stuck fingerprint ignores the inlines that now carry the findings.\n\n<!-- jumi-review:kirmanak/demo#127 -->";
      const lastReview = makeComment({ id: 88, body: writeup, user: makeUser({ login: "jumi" }) });
      const withInlines = buildFeedbackMarkdown({
        pr: jumiPr(),
        trigger: { event: "review-failure", sender: "jumi" },
        comments: [],
        inlines: [],
        reviews: [],
        lastReview,
        currentInlines: [
          makeComment({
            id: 11,
            body: inlineBody,
            user: makeUser({ login: "jumi" }),
          }),
        ],
      });
      const hash = fingerprintFollowUpText(withInlines.markdown)!;
      await writeStuckState(stuckStatePath(home, "kirmanak", "demo", 12), {
        fingerprints: [
          { kind: "action", hash },
          { kind: "action", hash },
          { kind: "action", hash },
        ],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const api = followupApi({
        listIssueComments: async () => [],
        listPullReviews: async () => [
          makeReview({
            id: 88,
            body: writeup,
            state: "REQUEST_CHANGES",
            commit_id: "headsha",
            user: makeUser({ login: "jumi" }),
          }),
        ],
        listPullReviewComments: async () => [
          makeComment({
            id: 11,
            body: inlineBody,
            user: makeUser({ login: "jumi" }),
          }),
        ],
      });
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob({ trigger: { event: "review-failure", sender: "jumi" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "stuck: repeated action" });
      expect(openCode).toBe(0);
      expect(api.comments.at(-1)).toContain("stuck: repeated action");
    });
  });

  test("A→B→A ping-pong → stuck sticky, no OpenCode", async () => {
    await withDirs(async (home, workdir) => {
      const a = fingerprintFollowUpText("please fix the tests")!;
      const b = fingerprintFollowUpText("please rename the helper")!;
      await writeStuckState(stuckStatePath(home, "kirmanak", "demo", 12), {
        fingerprints: [
          { kind: "action", hash: a },
          { kind: "action", hash: b },
        ],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const api = followupApi();
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "stuck: ping-pong" });
      expect(openCode).toBe(0);
      expect(api.comments.at(-1)).toContain("stuck: ping-pong");
    });
  });

  test("same error 3× → stuck sticky, no OpenCode", async () => {
    await withDirs(async (home, workdir) => {
      const hash = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
      await writeStuckState(stuckStatePath(home, "kirmanak", "demo", 12), {
        fingerprints: [
          { kind: "error", hash },
          { kind: "error", hash },
          { kind: "error", hash },
        ],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const api = followupApi();
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "stuck: repeated error" });
      expect(openCode).toBe(0);
      expect(api.comments.at(-1)).toContain("stuck: repeated error");
    });
  });

  test("empty feedback does not count as a repeating finding", async () => {
    await withDirs(async (home, workdir) => {
      await writeStuckState(stuckStatePath(home, "kirmanak", "demo", 12), {
        fingerprints: [
          { kind: "action", hash: "aaa" },
          { kind: "action", hash: "aaa" },
          { kind: "action", hash: "aaa" },
        ],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      let openCode = 0;
      const result = await implementFollowUp({
        api: followupApi({
          listIssueComments: async () => [],
          listPullReviews: async () => [],
          listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
          listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha" }],
          getActionJobLogs: async () => "##[error]Failed to find package 'platforms;android-37'\n",
        }),
        job: followUpJob({ trigger: { event: "workflow_job", sender: "gitea" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result.status).not.toBe("skipped");
      expect(openCode).toBe(2);
    });
  });

  test("exhausted review rounds still run CI-only follow-up", async () => {
    await withDirs(async (home, workdir) => {
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 3,
        lastHeadSha: "abc",
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const api = followupApi({
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha" }],
        getActionJobLogs: async () => "##[error]Failed to find package 'platforms;android-37'\n",
      });
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          const ci = await readFile(join(workdir, "kirmanak/demo/12/JUMI_CI.md"), "utf8");
          expect(ci).toContain("platforms;android-37");
          const feedback = await readFile(join(workdir, "kirmanak/demo/12/JUMI_FEEDBACK.md"), "utf8");
          expect(feedback).not.toContain("please fix the tests");
          expect(feedback).toContain("Address JUMI_CI.md");
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result.status).toBe("no-changes");
      expect(openCode).toBe(2);
      expect(api.comments.some((body) => body.includes("Jumi is addressing CI failure."))).toBe(true);
      expect(api.comments.some((body) => body.includes("stuck: too many follow-up rounds"))).toBe(false);
      const followState = await readFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12));
      expect(followState.round).toBe(3);
      expect(followState.handledCommentIds).not.toContain(55);
    });
  });

  test("already-handled comment id → skip OpenCode", async () => {
    await withDirs(async (home, workdir) => {
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 1,
        lastHeadSha: "abc",
        handledCommentIds: [55],
        handledReviewIds: [],
        handledReviewFindings: [],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      let openCode = 0;
      const result = await implementFollowUp({
        api: followupApi(),
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "comment already handled" });
      expect(openCode).toBe(0);
    });
  });

  test("review webhook without id skips OpenCode after no-changes", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi();
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      const shared = {
        api,
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        logger: () => undefined,
      };
      expect(
        await implementFollowUp({
          ...shared,
          job: followUpJob(),
          gitRunner,
          openCodeRunner: async () => ({ status: "ok" }),
        })
      ).toEqual({ status: "no-changes" });

      let openCode = 0;
      const result = await implementFollowUp({
        ...shared,
        job: followUpJob({
          trigger: { event: "pull_request_comment", sender: "alice", body: "please change this" },
        }),
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
      });
      expect(result).toEqual({ status: "skipped", reason: "no unhandled feedback" });
      expect(openCode).toBe(0);
    });
  });

  test("first-time review webhook with unhandled COMMENT review runs OpenCode", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi({
        listIssueComments: async () => [],
        listPullReviews: async () => [
          makeReview({
            id: 42,
            body: "please rename",
            state: "COMMENT",
            type: "pull_request_review_comment",
          }),
        ],
      });
      let openCode = 0;
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      const result = await implementFollowUp({
        api,
        job: followUpJob({
          trigger: { event: "pull_request_comment", sender: "alice", body: "please rename" },
        }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(openCode).toBe(2);
      expect(result.status).not.toBe("skipped");
    });
  });

  test("timeout passed to OpenCode is 3600000 by default", async () => {
    await withDirs(async (home, workdir) => {
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      let timeoutMs: number | undefined;
      await implementFollowUp({
        api: followupApi(),
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async (opts) => {
          timeoutMs = opts.timeoutMs;
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(timeoutMs).toBe(FOLLOWUP_TIMEOUT_MS);
      expect(timeoutMs).toBe(3_600_000);
    });
  });

  test("configured timeoutMs is passed to OpenCode", async () => {
    await withDirs(async (home, workdir) => {
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      let timeoutMs: number | undefined;
      await implementFollowUp({
        api: followupApi(),
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        timeoutMs: 1_800_000,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async (opts) => {
          timeoutMs = opts.timeoutMs;
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(timeoutMs).toBe(1_800_000);
    });
  });

  test("does not persist a terminal claim after OpenCode failure", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi();
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        return "";
      };
      await expect(
        implementFollowUp({
          api,
          job: followUpJob(),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "openai/gpt-5.5",
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner,
          openCodeRunner: async () => {
            throw new Error("opencode exploded");
          },
          logger: () => undefined,
        })
      ).rejects.toThrow("opencode exploded");
      expect(await readClaim(claimFilePath(home, "kirmanak", "demo", 12))).toBeUndefined();
      expect(api.comments.at(-1)).toContain("Jumi failed");
      const state = await readFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12));
      expect(state.round).toBe(1);
      expect(state.handledCommentIds).not.toContain(55);
    });
  });

  test("calls merge-default before feedback OpenCode", async () => {
    await withDirs(async (home, workdir) => {
      const events: string[] = [];
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "merge-base") events.push("merge-base");
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      await implementFollowUp({
        api: followupApi(),
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async (opts) => {
          events.push(opts.trace?.kind === "follow-up" ? "feedback" : "other");
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(events.indexOf("merge-base")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("feedback")).toBeGreaterThan(events.indexOf("merge-base"));
    });
  });

  test("unmergeable pull with no feedback runs merge-of-default instead of skipping", async () => {
    await withDirs(async (home, workdir) => {
      const events: string[] = [];
      const pr = { ...jumiPr(), mergeable: false as const };
      const api = followupApi({
        listOpenPulls: async () => [pr],
        listIssueComments: async () => [],
        listPullReviewComments: async () => [],
        listPullReviews: async () => [],
      });
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "merge-base") events.push("merge-base");
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob({ trigger: { event: "assigned", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(events).toContain("merge-base");
      expect(result).not.toEqual({ status: "skipped", reason: "no unhandled feedback" });
      expect(openCode).toBe(2);
    });
  });

  test("merge stuck → no feedback OpenCode", async () => {
    await withDirs(async (home, workdir) => {
      const kinds: string[] = [];
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "merge-base" && gitArgs.includes("--is-ancestor") && gitArgs.includes("HEAD")) {
          throw new Error("git merge-base --is-ancestor failed with exit code 1");
        }
        if (gitArgs[0] === "merge") throw new Error("git merge failed with exit code 1");
        if (gitArgs[0] === "diff" && gitArgs.includes("--diff-filter=U")) return "src/demo.ts";
        if (gitArgs[0] === "grep") return "src/demo.ts";
        if (gitArgs[0] === "rev-parse") return "abc123";
        return "";
      };
      const result = await implementFollowUp({
        api: followupApi(),
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async (opts) => {
          kinds.push(opts.trace?.kind ?? "");
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(kinds).toEqual(["conflict"]);
      expect(result).toEqual({ status: "skipped", reason: "stuck: cannot resolve conflicts" });
      const conflict = await readConflictState(conflictStatePath(home, "kirmanak", "demo", 12));
      expect(conflict.round).toBe(1);
      expect(conflict.lastHeadSha).toBe("abc123");
      expect(conflict.lastBaseSha).toBe("abc123");
    });
  });

  test("prefix-merge quota skip survives a throwing destroy", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi();
      const runtime = {
        ...standingPodRuntime,
        destroyRuntimeWorkspace: async () => {
          throw new Error("destroy boom");
        },
      };
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        runtime,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "merge-base" && gitArgs.includes("--is-ancestor") && gitArgs.includes("HEAD")) {
            throw new Error("git merge-base --is-ancestor failed with exit code 1");
          }
          if (gitArgs[0] === "merge") throw new Error("git merge failed with exit code 1");
          if (gitArgs[0] === "diff" && gitArgs.includes("--diff-filter=U")) return "src/demo.ts";
          if (gitArgs[0] === "grep") return "src/demo.ts";
          if (gitArgs[0] === "rev-parse") return "abc123";
          return "";
        },
        openCodeRunner: async () => ({ status: "stuck", message: QUOTA_MESSAGE, quota: "hard" }),
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: QUOTA_STUCK_TEXT });
      expect(api.comments.some((body) => body.includes("Jumi failed"))).toBe(false);
      expect(api.comments.at(-1)).toContain(QUOTA_STUCK_TEXT);
      expect((await readClaim(claimFilePath(home, "kirmanak", "demo", 12)))?.terminal).not.toBe(true);
    });
  });

  test("follow-up same-SHA after stuck skips merge/OpenCode", async () => {
    await withDirs(async (home, workdir) => {
      await writeConflictState(conflictStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 1,
        lastHeadSha: "headsha",
        lastBaseSha: "basesha",
        updatedAt: "2026-05-23T00:00:00Z",
      });
      let openCode = 0;
      let mergeCalled = false;
      const result = await implementFollowUp({
        api: followupApi(),
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "merge") mergeCalled = true;
          if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/main")) return "basesha";
          if (gitArgs[0] === "rev-parse") return "headsha";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "same head and base already attempted" });
      expect(openCode).toBe(0);
      expect(mergeCalled).toBe(false);
    });
  });

  test("follow-up prefix OpenCode throw records throw, not attempt (first throw retries)", async () => {
    await withDirs(async (home, workdir) => {
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "merge-base" && gitArgs.includes("--is-ancestor") && gitArgs.includes("HEAD")) {
          throw new Error("git merge-base --is-ancestor failed with exit code 1");
        }
        if (gitArgs[0] === "merge") throw new Error("git merge failed with exit code 1");
        if (gitArgs[0] === "diff" && gitArgs.includes("--diff-filter=U")) return "src/demo.ts";
        if (gitArgs[0] === "grep") return "src/demo.ts";
        if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/main")) return "basesha";
        if (gitArgs[0] === "rev-parse") return "headsha";
        return "";
      };
      await expect(
        implementFollowUp({
          api: followupApi(),
          job: followUpJob(),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "openai/gpt-5.5",
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner,
          openCodeRunner: async (opts) => {
            if (opts.trace?.kind === "conflict") throw new Error("opencode crashed");
            throw new Error("feedback should not run");
          },
          logger: () => undefined,
        })
      ).rejects.toThrow("opencode crashed");
      const conflict = await readConflictState(conflictStatePath(home, "kirmanak", "demo", 12));
      expect(conflict.round).toBe(0);
      expect(conflict.lastHeadSha).toBe("");
      expect(conflict.lastBaseSha).toBe("");
      expect(conflict.mergeThrow).toMatchObject({ headSha: "headsha", baseSha: "basesha" });
      const followup = await readFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12));
      expect(followup.round).toBe(1);
    });
  });

  test("follow-up first prefix throw retries merge instead of skipping", async () => {
    await withDirs(async (home, workdir) => {
      const stashFailedGit: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "merge-base" && gitArgs.includes("--is-ancestor")) {
          throw new Error("git merge-base --is-ancestor failed with exit code 1");
        }
        if (gitArgs[0] === "merge") throw new Error("git merge --no-ff failed: fatal: stash failed");
        if (gitArgs[0] === "diff") return "";
        if (gitArgs[0] === "grep") return "";
        if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/main")) return "basesha";
        if (gitArgs[0] === "rev-parse") return "headsha";
        return "";
      };
      await expect(
        implementFollowUp({
          api: followupApi(),
          job: followUpJob(),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "openai/gpt-5.5",
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner: stashFailedGit,
          openCodeRunner: async () => {
            throw new Error("opencode should not run");
          },
          logger: () => undefined,
        })
      ).rejects.toThrow("stash failed");
      const afterFirst = await readConflictState(conflictStatePath(home, "kirmanak", "demo", 12));
      expect(afterFirst.round).toBe(0);
      expect(afterFirst.mergeThrow).toMatchObject({ headSha: "headsha", baseSha: "basesha" });

      let mergeCalled = false;
      const retryGit: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "merge-base" && gitArgs.includes("--is-ancestor")) {
          throw new Error("git merge-base --is-ancestor failed with exit code 1");
        }
        if (gitArgs[0] === "merge") {
          mergeCalled = true;
          throw new Error("git merge --no-ff failed: fatal: stash failed");
        }
        if (gitArgs[0] === "diff") return "";
        if (gitArgs[0] === "grep") return "";
        if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/main")) return "basesha";
        if (gitArgs[0] === "rev-parse") return "headsha";
        return "";
      };
      await expect(
        implementFollowUp({
          api: followupApi(),
          job: followUpJob(),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "openai/gpt-5.5",
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner: retryGit,
          openCodeRunner: async () => {
            throw new Error("opencode should not run");
          },
          logger: () => undefined,
        })
      ).rejects.toThrow("stash failed");
      expect(mergeCalled).toBe(true);
      const afterSecond = await readConflictState(conflictStatePath(home, "kirmanak", "demo", 12));
      expect(afterSecond.round).toBe(1);
      expect(afterSecond.lastHeadSha).toBe("headsha");
      expect(afterSecond.lastBaseSha).toBe("basesha");
      expect(afterSecond.mergeThrow).toBeUndefined();
    });
  });

  test("follow-up second prefix throw on same pair skips next requeue", async () => {
    await withDirs(async (home, workdir) => {
      await writeConflictState(conflictStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 0,
        lastHeadSha: "",
        lastBaseSha: "",
        updatedAt: "2026-05-23T00:00:00Z",
        mergeThrow: { headSha: "headsha", baseSha: "basesha", errorHash: "abc" },
      });
      const throwingGit: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "merge-base" && gitArgs.includes("--is-ancestor")) {
          throw new Error("git merge-base --is-ancestor failed with exit code 1");
        }
        if (gitArgs[0] === "merge") throw new Error("git merge failed again");
        if (gitArgs[0] === "diff") return "";
        if (gitArgs[0] === "grep") return "";
        if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/main")) return "basesha";
        if (gitArgs[0] === "rev-parse") return "headsha";
        return "";
      };
      await expect(
        implementFollowUp({
          api: followupApi(),
          job: followUpJob(),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "openai/gpt-5.5",
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner: throwingGit,
          openCodeRunner: async () => {
            throw new Error("opencode should not run");
          },
          logger: () => undefined,
        })
      ).rejects.toThrow();
      const after = await readConflictState(conflictStatePath(home, "kirmanak", "demo", 12));
      expect(after.round).toBe(1);
      expect(after.lastHeadSha).toBe("headsha");
      expect(after.mergeThrow).toBeUndefined();

      let mergeCalled = false;
      const result = await implementFollowUp({
        api: followupApi(),
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "merge") mergeCalled = true;
          if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/main")) return "basesha";
          if (gitArgs[0] === "rev-parse") return "headsha";
          return "";
        },
        openCodeRunner: async () => {
          throw new Error("opencode should not run");
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "same head and base already attempted" });
      expect(mergeCalled).toBe(false);
    });
  });

  test("follow-up up-to-date retry clears recorded prefix throw", async () => {
    await withDirs(async (home, workdir) => {
      await writeConflictState(conflictStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 0,
        lastHeadSha: "",
        lastBaseSha: "",
        updatedAt: "2026-05-23T00:00:00Z",
        mergeThrow: { headSha: "headsha", baseSha: "basesha", errorHash: "abc" },
      });
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/main")) return "basesha";
        if (gitArgs[0] === "rev-parse") return "headsha";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      const result = await implementFollowUp({
        api: followupApi(),
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "no-changes" });
      const conflict = await readConflictState(conflictStatePath(home, "kirmanak", "demo", 12));
      expect(conflict.mergeThrow).toBeUndefined();
    });
  });

  test("follow-up throw on new base gets its own retry", async () => {
    await withDirs(async (home, workdir) => {
      await writeConflictState(conflictStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 0,
        lastHeadSha: "",
        lastBaseSha: "",
        updatedAt: "2026-05-23T00:00:00Z",
        mergeThrow: { headSha: "headsha", baseSha: "oldbase", errorHash: "abc" },
      });
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "merge-base" && gitArgs.includes("--is-ancestor")) {
          throw new Error("git merge-base --is-ancestor failed with exit code 1");
        }
        if (gitArgs[0] === "merge") throw new Error("git merge failed on new base");
        if (gitArgs[0] === "diff") return "";
        if (gitArgs[0] === "grep") return "";
        if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/main")) return "newbase";
        if (gitArgs[0] === "rev-parse") return "headsha";
        return "";
      };
      await expect(
        implementFollowUp({
          api: followupApi(),
          job: followUpJob(),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "openai/gpt-5.5",
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner,
          openCodeRunner: async () => {
            throw new Error("opencode should not run");
          },
          logger: () => undefined,
        })
      ).rejects.toThrow();
      const conflict = await readConflictState(conflictStatePath(home, "kirmanak", "demo", 12));
      expect(conflict.round).toBe(0);
      expect(conflict.mergeThrow).toMatchObject({ headSha: "headsha", baseSha: "newbase" });
    });
  });

  test("follow-up honors configured maxConflictRounds, not only 3", async () => {
    await withDirs(async (home, workdir) => {
      await writeConflictState(conflictStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 3,
        lastHeadSha: "abc",
        lastBaseSha: "def",
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      let openCode = 0;
      const result = await implementFollowUp({
        api: followupApi(),
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        maxConflictRounds: 5,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result.status).not.toBe("skipped");
      expect(openCode).toBe(2);
    });
  });

  test("follow-up honors MAX_CONFLICT_ROUNDS / shared conflict state", async () => {
    await withDirs(async (home, workdir) => {
      await writeConflictState(conflictStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 3,
        lastHeadSha: "abc",
        lastBaseSha: "def",
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const pr = { ...jumiPr(), mergeable: false as const };
      const api = followupApi({ listOpenPulls: async () => [pr] });
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result).toEqual({
        status: "skipped",
        reason: "stuck: cannot resolve conflicts (3/3 conflict rounds)",
      });
      expect(openCode).toBe(0);
      expect(api.comments.at(-1)).toContain("stuck: cannot resolve conflicts (3/3 conflict rounds)");
      expect(api.comments.at(-1)).toContain("stuck kick");
    });
  });

  test("mergeable pull with exhausted conflict counter still runs follow-up for unhandled comment", async () => {
    await withDirs(async (home, workdir) => {
      await writeConflictState(conflictStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 3,
        lastHeadSha: "abc",
        lastBaseSha: "def",
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const api = followupApi();
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return " M src/demo.ts";
          if (gitArgs[0] === "rev-list") return "1";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(openCode).toBe(1);
      expect(result.status).toBe("pushed");
      const followup = await readFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12));
      expect(followup.round).toBe(1);
    });
  });

  test("mergeable pull with exhausted conflict counter still runs for red CI", async () => {
    await withDirs(async (home, workdir) => {
      await writeConflictState(conflictStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 3,
        lastHeadSha: "abc",
        lastBaseSha: "def",
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha" }],
        getActionJobLogs: async () => "##[error]boom\n",
      });
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(openCode).toBe(2);
      expect(result.status).not.toEqual({
        status: "skipped",
        reason: "stuck: cannot resolve conflicts (3/3 conflict rounds)",
      });
    });
  });

  test("conflicted pull at conflict cap with feedback reports the conflict cap, not the follow-up budget", async () => {
    await withDirs(async (home, workdir) => {
      await writeConflictState(conflictStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 3,
        lastHeadSha: "abc",
        lastBaseSha: "def",
        updatedAt: "2026-05-23T00:00:00Z",
      });
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 3,
        lastHeadSha: "",
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const pr = { ...jumiPr(), mergeable: false as const };
      const api = followupApi({ listOpenPulls: async () => [pr] });
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(openCode).toBe(0);
      expect(result).toEqual({
        status: "skipped",
        reason: "stuck: cannot resolve conflicts (3/3 conflict rounds)",
      });
      expect(api.comments.at(-1)).toContain("stuck kick");
    });
  });

  test("follow-up records conflict SHAs after push on merged, immediately on stuck", async () => {
    await withDirs(async (home, workdir) => {
      let conflictDone = false;
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "merge-base" && gitArgs.includes("--is-ancestor") && gitArgs.includes("HEAD")) {
          throw new Error("git merge-base --is-ancestor failed with exit code 1");
        }
        if (gitArgs[0] === "merge") throw new Error("git merge failed with exit code 1");
        if (gitArgs[0] === "diff" && gitArgs.includes("--diff-filter=U")) return "src/demo.ts";
        if (gitArgs[0] === "grep") return conflictDone ? "" : "src/demo.ts";
        if (gitArgs[0] === "rev-parse" && gitArgs.includes("MERGE_HEAD")) return "mergehead";
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "M src/demo.ts";
        if (gitArgs[0] === "rev-list") return "1";
        return "";
      };
      const result = await implementFollowUp({
        api: followupApi(),
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async (opts) => {
          if (opts.trace?.kind === "conflict") conflictDone = true;
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result.status).toBe("pushed");
      const conflict = await readConflictState(conflictStatePath(home, "kirmanak", "demo", 12));
      expect(conflict.round).toBe(0);
      expect(conflict.lastHeadSha).toBe("abc123");
      expect(conflict.lastBaseSha).toBe("abc123");
    });
  });

  test("follow-up does not record merged conflict SHAs if later step throws", async () => {
    await withDirs(async (home, workdir) => {
      let conflictDone = false;
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "merge-base" && gitArgs.includes("--is-ancestor") && gitArgs.includes("HEAD")) {
          throw new Error("git merge-base --is-ancestor failed with exit code 1");
        }
        if (gitArgs[0] === "merge") throw new Error("git merge failed with exit code 1");
        if (gitArgs[0] === "diff" && gitArgs.includes("--diff-filter=U")) return "src/demo.ts";
        if (gitArgs[0] === "grep") return conflictDone ? "" : "src/demo.ts";
        if (gitArgs[0] === "rev-parse" && gitArgs.includes("MERGE_HEAD")) return "mergehead";
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "M src/demo.ts";
        return "";
      };
      await expect(
        implementFollowUp({
          api: followupApi(),
          job: followUpJob(),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "openai/gpt-5.5",
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner,
          openCodeRunner: async (opts) => {
            if (opts.trace?.kind === "conflict") {
              conflictDone = true;
              return { status: "ok" };
            }
            throw new Error("feedback exploded");
          },
          logger: () => undefined,
        })
      ).rejects.toThrow("feedback exploded");
      const conflict = await readConflictState(conflictStatePath(home, "kirmanak", "demo", 12));
      expect(conflict.round).toBe(0);
      expect(conflict.lastHeadSha).toBe("");
      expect(conflict.lastBaseSha).toBe("");
    });
  });

  test("follow-up that resolved conflicts then throws is not stamped with the resolver", async () => {
    await withDirs(async (home, workdir) => {
      let conflictDone = false;
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "merge-base" && gitArgs.includes("--is-ancestor") && gitArgs.includes("HEAD")) {
          throw new Error("git merge-base --is-ancestor failed with exit code 1");
        }
        if (gitArgs[0] === "merge") throw new Error("git merge failed with exit code 1");
        if (gitArgs[0] === "diff" && gitArgs.includes("--diff-filter=U")) return "src/demo.ts";
        if (gitArgs[0] === "grep") return conflictDone ? "" : "src/demo.ts";
        if (gitArgs[0] === "rev-parse" && gitArgs.includes("MERGE_HEAD")) return "mergehead";
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "M src/demo.ts";
        return "";
      };
      const api = followupApi();
      const resolverStamp = "_Jumi · claude · claude-opus-5 (high)_";
      await expect(
        implementFollowUp({
          api,
          job: followUpJob(),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "openai/gpt-5.5",
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner,
          openCodeRunner: async (opts) => {
            if (opts.trace?.kind === "conflict") {
              conflictDone = true;
              return { status: "ok", runner: { type: "claude", model: "claude-opus-5", effort: "high" } };
            }
            throw new EngineFailedError("host: provider auth death", false, { auth: true });
          },
          logger: () => undefined,
        })
      ).rejects.toThrow("provider auth death");
      const addressing = api.comments.find((body) => body.includes("Jumi is addressing review comments."));
      expect(addressing).toBeDefined();
      expect(addressing).not.toContain(resolverStamp);
      expect(addressing).not.toContain("_Jumi ·");
      const failed = api.comments.find((body) => body.includes("Jumi failed"));
      expect(failed).toContain("Jumi failed");
      expect(failed).not.toContain(resolverStamp);
      expect(failed).toContain("_Jumi · opencode · openai/gpt-5.5_");
    });
  });

  test("follow-up up-to-date merge does not increment conflict round", async () => {
    await withDirs(async (home, workdir) => {
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      await implementFollowUp({
        api: followupApi(),
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      const conflict = await readConflictState(conflictStatePath(home, "kirmanak", "demo", 12));
      expect(conflict.round).toBe(0);
    });
  });

  test("retries the same commentId after OpenCode failure", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi();
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      const shared = {
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        logger: () => undefined,
      };
      await expect(
        implementFollowUp({
          ...shared,
          openCodeRunner: async () => {
            throw new Error("opencode exploded");
          },
        })
      ).rejects.toThrow("opencode exploded");
      let openCode = 0;
      const result = await implementFollowUp({
        ...shared,
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
      });
      expect(result.status).not.toBe("skipped");
      expect(openCode).toBe(2);
    });
  });

  test("no-changes persists jumi-review finding as id+sha, not comment id", async () => {
    await withDirs(async (home, workdir) => {
      const sha = "a62c750c0ffee000000000000000000000000000";
      const pr = jumiPr();
      pr.head.sha = sha;
      const api = followupApi({
        listOpenPulls: async () => [pr],
        listIssueComments: async () => [
          makeComment({
            id: 38022,
            body: [
              "<!-- jumi-review:kirmanak/demo#127 -->",
              "### Jumi review",
              "",
              `Reviewed commit: \`${sha}\``,
              "",
              "1 blocking",
              "<!-- jumi-check: failure; 1 blocking, 1 risk -->",
            ].join("\n"),
            user: makeUser({ login: "jumi" }),
          }),
        ],
      });
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return sha;
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      const result = await implementFollowUp({
        api,
        job: followUpJob({ trigger: undefined }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "no-changes" });
      const state = await readFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12));
      expect(state.handledCommentIds).not.toContain(38022);
      expect(state.handledReviewFindings).toEqual([{ id: 38022, sha }]);
    });
  });

  test("CI-only red check writes JUMI_CI.md and runs OpenCode without review comments", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha" }],
        getActionJobLogs: async () => "##[error]Failed to find package 'platforms;android-37'\n",
      });
      let kind: string | undefined;
      const result = await implementFollowUp({
        api,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          kind = opts.trace?.kind;
          if ("prompt" in (opts as unknown as Record<string, unknown>)) return { status: "ok" };
          const ci = await readFile(join(workdir, "kirmanak/demo/12/JUMI_CI.md"), "utf8");
          expect(ci).toContain("platforms;android-37");
          expect(ci).toContain("Do not call tea");
          const feedback = await readFile(join(workdir, "kirmanak/demo/12/JUMI_FEEDBACK.md"), "utf8");
          expect(feedback).not.toContain("please fix the tests");
          expect(feedback).toContain("Address JUMI_CI.md");
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(kind).toBe("follow-up");
      expect(result.status).toBe("no-changes");
      expect(api.comments.some((body) => body.includes("Jumi is addressing CI failure."))).toBe(true);
      const followState = await readFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12));
      expect(followState.round).toBe(0);
    });
  });

  test("GitHub Actions check-run failure with only jumi/opencode-review status runs OpenCode", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "jumi/opencode-review", state: "success" }],
        listCheckRuns: async () => [
          {
            id: 4,
            context: "checks",
            status: "failure",
            description: "Process completed with exit code 1.",
            target_url: "https://github.com/kirmanak/jumi/actions/runs/9/job/4",
            jobId: 4,
          },
          { id: 5, context: "image", status: "success" },
        ],
        getActionJobLogs: async () => "##[error]lint/typecheck/tests, exit 1\n",
      });
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          const ci = await readFile(join(workdir, "kirmanak/demo/12/JUMI_CI.md"), "utf8");
          expect(ci).toContain("lint/typecheck/tests, exit 1");
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result.status).not.toBe("skipped");
      expect(openCode).toBe(2);
    });
  });

  test("CI-only wake injects the last jumi review into JUMI_FEEDBACK.md", async () => {
    await withDirs(async (home, workdir) => {
      const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const sticky = jumiReviewSticky({ sha });
      const pr = jumiPr();
      pr.head.sha = sha;
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 1,
        lastHeadSha: sha,
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [{ id: sticky.id, sha }],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const api = followupApi({
        listOpenPulls: async () => [pr],
        listIssueComments: async () => [sticky],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: sha }],
        getActionJobLogs: async () => "##[error]Failed to find package 'platforms;android-37'\n",
      });
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "gitea" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return sha;
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          const feedback = await readFile(join(workdir, "kirmanak/demo/12/JUMI_FEEDBACK.md"), "utf8");
          expect(feedback).toContain("## Last review");
          expect(feedback).toContain("🟡 risk: guard the null deref in `connectToServer`");
          expect(feedback).toContain("Event: workflow_job");
          const ci = await readFile(join(workdir, "kirmanak/demo/12/JUMI_CI.md"), "utf8");
          expect(ci).toContain("platforms;android-37");
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result.status).toBe("no-changes");
      expect(openCode).toBe(2);
      expect(api.comments.some((body) => body.includes("Jumi is addressing CI failure."))).toBe(true);
      const followState = await readFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12));
      expect(followState.round).toBe(1);
    });
  });

  test("leftover simplifications wake follow-up without a writer comment", async () => {
    await withDirs(async (home, workdir) => {
      const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const sticky = makeComment({
        id: 38022,
        body: [
          "<!-- jumi-review:kirmanak/demo#127 -->",
          "### Jumi review",
          "",
          `Reviewed commit: \`${sha}\``,
          "",
          "💡 simpler: drop the helper.",
          "<!-- jumi-check: success; 1 suggestion -->",
        ].join("\n"),
        user: makeUser({ login: "jumi" }),
      });
      const pr = jumiPr();
      pr.head.sha = sha;
      const api = followupApi({
        listOpenPulls: async () => [pr],
        listIssueComments: async () => [sticky],
      });
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob({
          headSha: sha,
          trigger: { event: "review-suggestions", sender: "jumi" },
        }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return sha;
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          const feedback = await readFile(join(workdir, "kirmanak/demo/12/JUMI_FEEDBACK.md"), "utf8");
          expect(feedback).toContain("## Last review");
          expect(feedback).toContain("drop the helper");
          expect(feedback).toContain("Event: review-suggestions");
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result.status).toBe("no-changes");
      expect(openCode).toBe(2);
    });
  });

  test("writer comment injects the current-head success review", async () => {
    await withDirs(async (home, workdir) => {
      const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const sticky = makeComment({
        id: 38022,
        body: [
          "<!-- jumi-review:kirmanak/demo#127 -->",
          "### Jumi review",
          "",
          `Reviewed commit: \`${sha}\``,
          "",
          "❓ q: is the timeout intentional?",
          "<!-- jumi-check: success -->",
        ].join("\n"),
        user: makeUser({ login: "jumi" }),
      });
      const pr = jumiPr();
      pr.head.sha = sha;
      const api = followupApi({
        listOpenPulls: async () => [pr],
        listIssueComments: async () => [
          sticky,
          makeComment({ id: 88, body: "let's do that", user: makeUser({ login: "alice" }) }),
        ],
      });
      let openCode = 0;
      await implementFollowUp({
        api,
        job: followUpJob({
          headSha: sha,
          trigger: { event: "issue_comment", commentId: 88, sender: "alice" },
        }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return sha;
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          const feedback = await readFile(join(workdir, "kirmanak/demo/12/JUMI_FEEDBACK.md"), "utf8");
          expect(feedback).toContain("## Last review");
          expect(feedback).toContain("is the timeout intentional");
          expect(feedback).toContain("let's do that");
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(openCode).toBe(2);
    });
  });

  test("address-the-earlier-review stub injects the last jumi review", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi({
        listIssueComments: async () => [
          jumiReviewSticky({ sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }),
          makeComment({
            id: 88,
            body: "Address the earlier review",
            user: makeUser({ login: "alice" }),
          }),
        ],
      });
      let openCode = 0;
      await implementFollowUp({
        api,
        job: followUpJob({
          trigger: { event: "issue_comment", commentId: 88, sender: "alice" },
        }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          const feedback = await readFile(join(workdir, "kirmanak/demo/12/JUMI_FEEDBACK.md"), "utf8");
          expect(feedback).toContain("## Last review");
          expect(feedback).toContain("🟡 risk: guard the null deref in `connectToServer`");
          expect(feedback).toContain("Address the earlier review");
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(openCode).toBe(2);
      expect(api.comments.some((body) => body.includes("Jumi is addressing review comments."))).toBe(true);
    });
  });

  test("writer phrase without findings still runs OpenCode", async () => {
    await withDirs(async (home, workdir) => {
      let openCode = 0;
      const result = await implementFollowUp({
        api: followupApi({
          listIssueComments: async () => [
            makeComment({
              id: 88,
              body: "Address the earlier review",
              user: makeUser({ login: "alice" }),
            }),
          ],
        }),
        job: followUpJob({
          trigger: { event: "issue_comment", commentId: 88, sender: "alice" },
        }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          const feedback = await readFile(join(workdir, "kirmanak/demo/12/JUMI_FEEDBACK.md"), "utf8");
          expect(feedback).toContain("Address the earlier review");
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result.status).toBe("no-changes");
      expect(openCode).toBe(2);
    });
  });

  test("clone/fetch failure before OpenCode does not record CI handled", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha" }],
        getActionJobLogs: async () => "##[error]Failed to find package 'platforms;android-37'\n",
      });
      let openCode = 0;
      await expect(
        implementFollowUp({
          api,
          job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "openai/gpt-5.5",
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner: async (args) => {
            const gitArgs = stripGitConfigArgs(args);
            if (gitArgs[0] === "clone" || gitArgs[0] === "fetch") throw new Error("clone failed");
            throw new Error("git should not run");
          },
          openCodeRunner: async () => {
            openCode++;
            return { status: "ok" };
          },
          logger: () => undefined,
        })
      ).rejects.toThrow("clone failed");
      expect(openCode).toBe(0);
      expect((await readCiState(ciStatePath(home, "kirmanak", "demo", 12))).handled).toEqual([]);
    });
  });

  test("CI-only OpenCode failure does not record handled CI", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha" }],
        getActionJobLogs: async () => "##[error]Failed to find package 'platforms;android-37'\n",
      });
      await expect(
        implementFollowUp({
          api,
          job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "openai/gpt-5.5",
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner: async (args) => {
            const gitArgs = stripGitConfigArgs(args);
            if (gitArgs[0] === "rev-parse") return "abc123";
            if (gitArgs[0] === "status") return "";
            if (gitArgs[0] === "rev-list") return "0";
            return "";
          },
          openCodeRunner: async () => {
            throw new Error("opencode exploded");
          },
          logger: () => undefined,
        })
      ).rejects.toThrow("opencode exploded");
      const ciState = await readCiState(ciStatePath(home, "kirmanak", "demo", 12));
      expect(ciState.handled).toEqual([]);
    });
  });

  test("provider-overload exit result does not consume CI; retry on same head fixes", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha" }],
        getActionJobLogs: async () => "##[error]Biome formatting error in webfetch probe import\n",
      });
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      const shared = {
        api,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        logger: () => undefined,
      };
      await expect(
        implementFollowUp({
          ...shared,
          openCodeRunner: async () => ({
            status: "exit" as const,
            exitCode: 1,
            message: "The backend is temporarily overloaded. Please retry.",
          }),
        })
      ).rejects.toThrow("temporarily overloaded");
      expect((await readCiState(ciStatePath(home, "kirmanak", "demo", 12))).handled).toEqual([]);
      let openCode = 0;
      const retry = await implementFollowUp({
        ...shared,
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
      });
      expect(openCode).toBe(2);
      expect(retry.status).toBe("no-changes");
      const ciState = await readCiState(ciStatePath(home, "kirmanak", "demo", 12));
      expect(ciState.handled).toHaveLength(1);
      expect(ciState.handled[0]?.checkName).toBe("build");
      expect(ciState.handled[0]?.sha).toBe("headsha");
    });
  });

  test("provider-overload exception does not consume CI; retry on same head fixes", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha" }],
        getActionJobLogs: async () => "##[error]Biome formatting error in webfetch probe import\n",
      });
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      const shared = {
        api,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        logger: () => undefined,
      };
      await expect(
        implementFollowUp({
          ...shared,
          openCodeRunner: async () => {
            throw new EngineFailedError("The backend is temporarily overloaded. Please retry.", false);
          },
        })
      ).rejects.toThrow("temporarily overloaded");
      expect((await readCiState(ciStatePath(home, "kirmanak", "demo", 12))).handled).toEqual([]);
      let openCode = 0;
      const retry = await implementFollowUp({
        ...shared,
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
      });
      expect(openCode).toBe(2);
      expect(retry.status).toBe("no-changes");
      expect((await readCiState(ciStatePath(home, "kirmanak", "demo", 12))).handled).toHaveLength(1);
    });
  });

  test("chain hop then final provider failure does not consume CI; retry fixes", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha" }],
        getActionJobLogs: async () => "##[error]Biome formatting error in webfetch probe import\n",
      });
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      const spark = { name: "spark", type: "opencode" as const, model: "provider-a/spark" };
      const grok = { name: "grok", type: "opencode" as const, model: "provider-b/grok" };
      let jobs = 0;
      const shared = {
        api,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: spark.model,
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        chain: [spark, grok],
        logger: () => undefined,
      };
      await expect(
        implementFollowUp({
          ...shared,
          openCodeRunner: async (opts) => {
            if (opts.model === spark.model) {
              return {
                status: "exit" as const,
                exitCode: 1,
                message: "RESOURCE_EXHAUSTED (code 429): Individual quota reached",
              };
            }
            return {
              status: "exit" as const,
              exitCode: 1,
              message: "The backend is temporarily overloaded. Please retry.",
            };
          },
        })
      ).rejects.toThrow("temporarily overloaded");
      jobs++;
      expect((await readCiState(ciStatePath(home, "kirmanak", "demo", 12))).handled).toEqual([]);
      let openCode = 0;
      const retry = await implementFollowUp({
        ...shared,
        openCodeRunner: async (opts) => {
          if (jobs === 0 && opts.model === spark.model) {
            return {
              status: "exit" as const,
              exitCode: 1,
              message: "RESOURCE_EXHAUSTED (code 429): Individual quota reached",
            };
          }
          openCode++;
          return { status: "ok" };
        },
      });
      expect(openCode).toBe(2);
      expect(retry.status).toBe("no-changes");
      expect((await readCiState(ciStatePath(home, "kirmanak", "demo", 12))).handled).toHaveLength(1);
    });
  });

  test("CI still pending skips OpenCode", async () => {
    await withDirs(async (home, workdir) => {
      let listed = 0;
      const waits: number[] = [];
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => {
          listed++;
          return [
            { id: 1, context: "build", status: "failure" },
            { id: 2, context: "test", status: "pending" },
          ];
        },
      });
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
      expect(result).toEqual({ status: "skipped", reason: "CI still pending" });
      expect(openCode).toBe(0);
      expect(listed).toBe(2);
      expect(waits).toEqual([CI_PENDING_RETRY_MS]);
    });
  });

  test("red required check with a pending optional check runs the CI follow-up", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => [
          { id: 1, context: "build", status: "failure" },
          { id: 2, context: "optional", status: "pending" },
        ],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha" }],
        getActionJobLogs: async () => "##[error]boom\n",
        getBranch: async () => ({ enableStatusCheck: true, requiredContexts: ["build"] }),
      });
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(openCode).toBe(2);
      expect(result.status).toBe("no-changes");
    });
  });

  test("pending then terminal completed wake re-lists once and runs OpenCode", async () => {
    await withDirs(async (home, workdir) => {
      let listed = 0;
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => {
          listed++;
          if (listed === 1) {
            return [
              { id: 1, context: "build", status: "failure" },
              { id: 2, context: "test", status: "pending" },
            ];
          }
          return [{ id: 1, context: "build", status: "failure" }];
        },
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha" }],
        getActionJobLogs: async () => "##[error]Failed to find package 'platforms;android-37'\n",
      });
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
        sleep: async () => undefined,
      });
      expect(result.status).toBe("no-changes");
      expect(openCode).toBe(2);
      // Two head listings plus the base-commit comparison read.
      expect(listed).toBe(3);
    });
  });

  test("a checkout timeout log now runs the CI follow-up worker", async () => {
    await withDirs(async (home, workdir) => {
      const rerunCalls: Array<{ jobId: number; runId?: number }> = [];
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha", run_id: 100 }],
        getActionJobLogs: async () => "##[error]Failed to connect to 140.82.112.4 port 443: Connection timed out\n",
        rerunActionJob: async (_owner: string, _repo: string, jobId: number, runId?: number) => {
          rerunCalls.push({ jobId, ...(runId !== undefined ? { runId } : {}) });
        },
      });
      let openCode = 0;
      const result = await implementFollowUp({
        api,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "no-changes" });
      expect(openCode).toBe(2);
      expect(rerunCalls).toHaveLength(1);
      expect(rerunCalls[0]?.jobId).toBe(9);
      expect(api.comments.some((body) => body.includes("Reran `build`"))).toBe(true);
      expect(api.comments.some((body) => body.includes("Automatic rerun 1/1"))).toBe(true);
      expect(api.comments.some((body) => body.includes("no follow-up changes"))).toBe(true);
    });
  });

  test("no_changes on red CI reruns the failed job once with a visible note", async () => {
    await withDirs(async (home, workdir) => {
      const rerunCalls: Array<{ jobId: number; runId?: number }> = [];
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha", run_id: 100 }],
        getActionJobLogs: async () => "##[error]Failed to connect to 140.82.112.4 port 443: Connection timed out\n",
        rerunActionJob: async (_owner: string, _repo: string, jobId: number, runId?: number) => {
          rerunCalls.push({ jobId, ...(runId !== undefined ? { runId } : {}) });
        },
      });
      let openCode = 0;
      const result = await realImplementFollowUp({
        api: api as never,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args as string[]);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "no-changes" });
      expect(openCode).toBe(2);
      expect(rerunCalls).toHaveLength(1);
      expect(rerunCalls[0]?.jobId).toBe(9);
      expect(api.comments.some((body) => body.includes("Reran `build`"))).toBe(true);
      expect(api.comments.some((body) => body.includes("Automatic rerun 1/1"))).toBe(true);
    });
  });

  test("rerun comment posts the worker reason once, sanitized", async () => {
    await withDirs(async (home, workdir) => {
      const rerunCalls: Array<{ jobId: number; runId?: number }> = [];
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha", run_id: 100 }],
        getActionJobLogs: async () => "##[error]Failed to connect to 140.82.112.4 port 443: Connection timed out\n",
        rerunActionJob: async (_owner: string, _repo: string, jobId: number, runId?: number) => {
          rerunCalls.push({ jobId, ...(runId !== undefined ? { runId } : {}) });
        },
      });
      let openCode = 0;
      const result = await realImplementFollowUp({
        api: api as never,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args as string[]);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          const mcp = (opts as unknown as { workerMcp?: { url: string; token: string } }).workerMcp;
          expect(mcp).toBeDefined();
          const out = await probeWorkerMcpServer(mcp!.url, mcp!.token, "no_changes", {
            reason: "Mirror lag is gone;\nchecked the Astral mirror serves the release now.",
          });
          expect(out.ok).toBe(true);
          openCode++;
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "no-changes" });
      expect(openCode).toBe(1);
      expect(rerunCalls).toHaveLength(1);
      const comment = api.comments.find((body) => body.includes("Reran `build`"));
      expect(comment).toBeDefined();
      expect(comment).not.toContain("Worker no_changes reason:");
      expect(comment).not.toContain("\nchecked the Astral mirror");
      const occurrences = comment!.split("Astral mirror").length - 1;
      expect(occurrences).toBe(1);
    });
  });

  test("second no_changes on the same head and check makes no rerun call", async () => {
    await withDirs(async (home, workdir) => {
      const rerunCalls: number[] = [];
      let calls = 0;
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha", run_id: 100 }],
        getActionJobLogs: async () => {
          calls++;
          return calls === 1
            ? "##[error]Failed to connect to 140.82.112.4 port 443: Connection timed out\n"
            : "##[error]Failed to connect to 140.82.112.5 port 443: Connection timed out\n";
        },
        rerunActionJob: async (_owner: string, _repo: string, jobId: number) => {
          rerunCalls.push(jobId);
        },
      });
      const cleanGitRunner = async (args: string[]) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      const runOnce = async () => {
        let openCode = 0;
        const result = await realImplementFollowUp({
          api: api as never,
          job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "openai/gpt-5.5",
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner: cleanGitRunner as never,
          openCodeRunner: async () => {
            openCode++;
            return { status: "ok" };
          },
          logger: () => undefined,
        });
        return { result, openCode };
      };
      const first = await runOnce();
      expect(first.result.status).toBe("no-changes");
      expect(first.openCode).toBe(2);
      expect(rerunCalls).toHaveLength(1);
      const second = await runOnce();
      expect(second.result.status).toBe("no-changes");
      expect(second.openCode).toBe(2);
      expect(rerunCalls).toHaveLength(1);
      expect(api.comments.some((body) => body.includes("already happened"))).toBe(true);
    });
  });

  test("new head SHA resets the rerun budget", async () => {
    await withDirs(async (home, workdir) => {
      const rerunCalls: number[] = [];
      const shas = ["headsha", "newsha"];
      let runIndex = 0;
      const headPr = (sha: string) => {
        const repo = makeRepo();
        return makePR({
          number: 127,
          title: "Fix the thing",
          body: "Fixes #12",
          user: makeUser({ login: "jumi" }),
          html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/127",
          head: {
            label: "kirmanak:jumi/issue-12-fix-the-thing",
            ref: "jumi/issue-12-fix-the-thing",
            sha,
            repo,
            repo_id: repo.id,
          },
        });
      };
      const api = followupApi({
        listIssueComments: async () => [],
        listOpenPulls: async () => [headPr(shas[Math.min(runIndex, shas.length - 1)] as string)],
        getPR: async () => headPr(shas[Math.min(runIndex, shas.length - 1)] as string),
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [
          { id: 9, name: "build", head_sha: "headsha", run_id: 100 },
          { id: 10, name: "build", head_sha: "newsha", run_id: 101 },
        ],
        getActionJobLogs: async () => "##[error]Failed to connect to 140.82.112.4 port 443: Connection timed out\n",
        rerunActionJob: async (_owner: string, _repo: string, jobId: number) => {
          rerunCalls.push(jobId);
        },
      });
      const cleanGitRunner = async (args: string[]) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      const runOnce = async () => {
        const result = await realImplementFollowUp({
          api: api as never,
          job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "bot-token",
          botUsername: "jumi",
          model: "openai/gpt-5.5",
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner: cleanGitRunner as never,
          openCodeRunner: async () => {
            return { status: "ok" };
          },
          logger: () => undefined,
        });
        runIndex++;
        return result;
      };
      await runOnce();
      expect(rerunCalls).toEqual([9]);
      await runOnce();
      expect(rerunCalls).toEqual([9, 10]);
    });
  });

  test("a new log after the rerun reaches the CI-fix path", async () => {
    await withDirs(async (home, workdir) => {
      const rerunCalls: number[] = [];
      let calls = 0;
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha", run_id: 100 }],
        getActionJobLogs: async () => {
          calls++;
          return calls === 1
            ? "##[error]Failed to connect to 140.82.112.4 port 443: Connection timed out\n"
            : "##[error]Failed to find package 'platforms;android-37'\n";
        },
        rerunActionJob: async (_owner: string, _repo: string, jobId: number) => {
          rerunCalls.push(jobId);
        },
      });
      const base = {
        api: api as never,
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        logger: () => undefined,
      };
      let openCode = 0;
      const cleanGitRunner = async (args: string[]) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      const first = await realImplementFollowUp({
        ...base,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        gitRunner: cleanGitRunner as never,
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
      });
      expect(first.status).toBe("no-changes");
      expect(rerunCalls).toHaveLength(1);
      const second = await realImplementFollowUp({
        ...base,
        job: followUpJob(),
        gitRunner: async (args: string[]) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
      });
      expect(openCode).toBe(4);
      expect(second.status).toBe("no-changes");
      expect(rerunCalls).toHaveLength(1);
    });
  });

  test("rerun API error falls back to the no-changes sit with an error note", async () => {
    await withDirs(async (home, workdir) => {
      const rerunCalls: number[] = [];
      const api = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha", run_id: 100 }],
        getActionJobLogs: async () => "##[error]Failed to connect to 140.82.112.4 port 443: Connection timed out\n",
        rerunActionJob: async () => {
          rerunCalls.push(9);
          throw new Error("GitHub API → 403: Actions write permission missing");
        },
      });
      let openCode = 0;
      const result = await realImplementFollowUp({
        api: api as never,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args as string[]);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "no-changes" });
      expect(openCode).toBe(2);
      expect(rerunCalls).toHaveLength(1);
      expect(api.comments.some((body) => body.includes("no follow-up changes"))).toBe(true);
      expect(api.comments.some((body) => body.includes("Automatic rerun failed"))).toBe(true);
    });
  });

  test("auto_rerun_flakes false never reruns after no_changes", async () => {
    await withDirs(async (home, workdir) => {
      let rerunCalls = 0;
      const api = followupApi({
        listIssueComments: async () => [],
        getRepoFile: async () => ({ found: true, content: "auto_rerun_flakes: false\n" }),
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha", run_id: 100 }],
        getActionJobLogs: async () => "##[error]Failed to connect to 140.82.112.4 port 443: Connection timed out\n",
        rerunActionJob: async () => {
          rerunCalls++;
        },
      });
      let openCode = 0;
      const result = await realImplementFollowUp({
        api: api as never,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args as string[]);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          openCode++;
          if (opts && typeof opts === "object" && "prompt" in (opts as unknown as Record<string, unknown>))
            return { status: "ok" };
          return { status: "ok" };
        },
        logger: () => undefined,
      });
      expect(result.status).toBe("no-changes");
      expect(openCode).toBe(2);
      expect(rerunCalls).toBe(0);
      expect(api.comments.some((body) => body.includes("no follow-up changes"))).toBe(true);
      expect(api.comments.some((body) => body.includes("Reran `build`"))).toBe(false);
    });
  });

  forEachForge("no_changes rerun passes the run id through on both forges", (preset) => {
    return withDirs(async (home, workdir) => {
      const seen: Array<{ jobId: number; runId?: number }> = [];
      const base = followupApi({
        listIssueComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        // Gitea needs the run id; GitHub ignores it. The parent always passes it through.
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha", run_id: 100 }],
        getActionJobLogs: async () => "##[error]boom\n",
        rerunActionJob: async (_o: string, _r: string, jobId: number, runId?: number) => {
          seen.push({ jobId, ...(runId !== undefined ? { runId } : {}) });
        },
      });
      const api = Object.assign(base, { capabilities: preset.capabilities });
      const result = await realImplementFollowUp({
        api: api as never,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: (async (args: string[]) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        }) as never,
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "no-changes" });
      expect(seen).toEqual([{ jobId: 9, runId: 100 }]);
    });
  });

  test("review follow-up still injects failed CI logs", async () => {
    await withDirs(async (home, workdir) => {
      const api = followupApi({
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "failure" }],
        listActionJobs: async () => [{ id: 9, name: "build", head_sha: "headsha" }],
        getActionJobLogs: async () => "##[error]Failed to find package 'platforms;android-37'\n",
      });
      await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async (args) => {
          const gitArgs = stripGitConfigArgs(args);
          if (gitArgs[0] === "rev-parse") return "abc123";
          if (gitArgs[0] === "status") return "";
          if (gitArgs[0] === "rev-list") return "0";
          return "";
        },
        openCodeRunner: async (opts) => {
          if ("prompt" in (opts as unknown as Record<string, unknown>)) return { status: "ok" };
          const ci = await readFile(join(workdir, "kirmanak/demo/12/JUMI_CI.md"), "utf8");
          expect(ci).toContain("platforms;android-37");
          const feedback = await readFile(join(workdir, "kirmanak/demo/12/JUMI_FEEDBACK.md"), "utf8");
          expect(feedback).toContain("please fix the tests");
          return { status: "ok" };
        },
        logger: () => undefined,
      });
    });
  });
});

describe("buildFeedbackMarkdown", () => {
  test("omits trimmed extra comment ids that are not in markdown", () => {
    const huge = "x".repeat(FEEDBACK_MAX_BYTES);
    const result = buildFeedbackMarkdown({
      pr: jumiPr(),
      trigger: { event: "issue_comment", commentId: 55, sender: "alice" },
      triggerBody: "please fix the tests",
      comments: [
        makeComment({
          id: 1,
          body: huge,
          created_at: "2026-01-01T00:00:00Z",
          user: makeUser({ login: "bob" }),
        }),
        makeComment({
          id: 55,
          body: "please fix the tests",
          created_at: "2026-01-02T00:00:00Z",
          user: makeUser({ login: "alice" }),
        }),
      ],
      inlines: [],
      reviews: [],
    });
    expect(result.markdown).not.toContain("### Comment 1");
    expect(result.markdown).toContain("Comment id: 55");
    expect(result.commentIds).toContain(55);
    expect(result.commentIds).not.toContain(1);
  });

  test("keeps last jumi review when extras exceed the byte cap", () => {
    const huge = "x".repeat(FEEDBACK_MAX_BYTES);
    const lastReview = jumiReviewSticky();
    const result = buildFeedbackMarkdown({
      pr: jumiPr(),
      trigger: { event: "workflow_job", sender: "gitea" },
      comments: [
        makeComment({
          id: 1,
          body: huge,
          created_at: "2026-01-01T00:00:00Z",
          user: makeUser({ login: "bob" }),
        }),
        lastReview,
      ],
      inlines: [],
      reviews: [],
      lastReview,
    });
    expect(result.markdown).toContain("## Last review");
    expect(result.markdown).toContain("🟡 risk: guard the null deref in `connectToServer`");
    expect(result.markdown).not.toContain("### Comment 1");
    expect(result.commentIds).toContain(38022);
    expect(result.commentIds).not.toContain(1);
  });

  test("puts current-head review and unresolved inlines before earlier jumi findings", () => {
    const lastReview = jumiReviewSticky({ id: 2, finding: "current finding" });
    const earlier = jumiReviewSticky({
      id: 1,
      sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      finding: "earlier finding",
    });
    const result = buildFeedbackMarkdown({
      pr: jumiPr(),
      comments: [],
      inlines: [],
      reviews: [],
      lastReview,
      currentInlines: [
        makeComment({
          id: 11,
          body: "🔴 bug: unresolved inline\n\n<!-- jumi-review:kirmanak/demo#127 -->",
          user: makeUser({ login: "jumi" }),
        }),
      ],
      earlierReviews: [earlier],
    });
    const currentAt = result.markdown.indexOf("current finding");
    const inlineAt = result.markdown.indexOf("unresolved inline");
    const earlierAt = result.markdown.indexOf("earlier finding");
    expect(currentAt).toBeGreaterThan(-1);
    expect(inlineAt).toBeGreaterThan(currentAt);
    expect(earlierAt).toBeGreaterThan(inlineAt);
    expect(result.markdown).toContain("### Earlier review 1");
  });

  test("omission note count matches omittedIds and bytes stay within budget", () => {
    const sizes = [8005, 8008, 8010, 8014, 8016];
    const comments = sizes.map((size, i) =>
      makeComment({
        id: 101 + i,
        body: "x".repeat(size),
        created_at: `2026-01-0${i + 1}T00:00:00Z`,
        user: makeUser({ login: "bob" }),
      })
    );
    const result = buildFeedbackMarkdown({ pr: jumiPr(), comments, inlines: [], reviews: [] });
    expect(new TextEncoder().encode(result.markdown).byteLength).toBeLessThanOrEqual(FEEDBACK_MAX_BYTES);
    const match = result.markdown.match(/\[(\d+) further item\(s\) omitted; feedback budget\]/);
    if (result.omittedIds.length > 0) {
      expect(match).not.toBeNull();
      expect(Number(match?.[1])).toBe(result.omittedIds.length);
    } else {
      expect(match).toBeNull();
    }
    for (const id of result.omittedIds) {
      expect(result.markdown).not.toContain(`### Comment ${id} by`);
    }
  });

  test("multibyte and XML-escaped feedback stays within byte budget", () => {
    const body = (id: number) => `comment ${id} 🎉 café <tag attr="v">&'" 中文テキスト ${"é–".repeat(600)}`;
    const comments = [1, 2, 3, 4, 5].map((id) =>
      makeComment({
        id: 200 + id,
        body: body(id),
        created_at: `2026-02-0${id}T00:00:00Z`,
        user: makeUser({ login: "bob" }),
      })
    );
    const result = buildFeedbackMarkdown({ pr: jumiPr(), comments, inlines: [], reviews: [] });
    expect(new TextEncoder().encode(result.markdown).byteLength).toBeLessThanOrEqual(FEEDBACK_MAX_BYTES);
    const match = result.markdown.match(/\[(\d+) further item\(s\) omitted; feedback budget\]/);
    if (result.omittedIds.length > 0) {
      expect(match).not.toBeNull();
      expect(Number(match?.[1])).toBe(result.omittedIds.length);
    }
  });

  test("fitted trigger, comment, and both review shapes are recorded as handled", () => {
    const triggerComment = makeComment({
      id: 55,
      body: "please fix the tests",
      created_at: "2026-01-01T00:00:00Z",
      user: makeUser({ login: "alice" }),
    });
    const otherComment = makeComment({
      id: 56,
      body: "also fix the docs",
      created_at: "2026-01-02T00:00:00Z",
      user: makeUser({ login: "bob" }),
    });
    const githubReview = makeReview({
      id: 42,
      body: "please rename this variable",
      content: undefined,
      state: "REQUEST_CHANGES",
      user: makeUser({ login: "carol" }),
    });
    const giteaReview = makeReview({
      id: 43,
      body: undefined,
      content: "please add a test for this branch",
      state: "REQUEST_CHANGES",
      user: makeUser({ login: "dave" }),
    });
    const result = buildFeedbackMarkdown({
      pr: jumiPr(),
      trigger: { event: "issue_comment", commentId: 55, sender: "alice" },
      triggerBody: triggerComment.body,
      comments: [triggerComment, otherComment],
      inlines: [],
      reviews: [githubReview, giteaReview],
    });
    expect(result.omittedIds).toEqual([]);
    expect(result.commentIds).toContain(55);
    expect(result.commentIds).toContain(56);
    expect(result.reviewIds).toContain(42);
    expect(result.reviewIds).toContain(43);
    expect(result.markdown).toContain("please fix the tests");
    expect(result.markdown).toContain("please rename this variable");
    expect(result.markdown).toContain("please add a test for this branch");
    const items = {
      comments: [triggerComment, otherComment],
      inlines: [],
      reviews: [githubReview, giteaReview],
    };
    expect(
      hasUnhandledFollowUpItems(items, {
        handledCommentIds: result.commentIds,
        handledReviewIds: result.reviewIds,
        handledReviewFindings: [],
      })
    ).toBe(false);
  });

  test("substantive replies omitted for budget stay actionable for comment and both review shapes", () => {
    const hugeComment = makeComment({
      id: 101,
      body: "x".repeat(FEEDBACK_MAX_BYTES),
      created_at: "2026-01-01T00:00:00Z",
      user: makeUser({ login: "bob" }),
    });
    const hugeGithubReview = makeReview({
      id: 102,
      body: "y".repeat(FEEDBACK_MAX_BYTES),
      content: undefined,
      state: "REQUEST_CHANGES",
      created_at: "2026-01-02T00:00:00Z",
      user: makeUser({ login: "carol" }),
    });
    const hugeGiteaReview = makeReview({
      id: 103,
      body: undefined,
      content: "z".repeat(FEEDBACK_MAX_BYTES),
      state: "REQUEST_CHANGES",
      created_at: "2026-01-03T00:00:00Z",
      user: makeUser({ login: "dave" }),
    });
    const triggerComment = makeComment({
      id: 55,
      body: "please fix the tests",
      created_at: "2026-01-04T00:00:00Z",
      user: makeUser({ login: "alice" }),
    });
    const result = buildFeedbackMarkdown({
      pr: jumiPr(),
      trigger: { event: "issue_comment", commentId: 55, sender: "alice" },
      triggerBody: triggerComment.body,
      comments: [hugeComment, triggerComment],
      inlines: [],
      reviews: [hugeGithubReview, hugeGiteaReview],
    });
    // The small trigger fits and is handled; every huge substantive reply is
    // omitted explicitly instead of being probed via markers.
    expect(result.commentIds).toContain(55);
    expect(result.commentIds).not.toContain(101);
    expect(result.reviewIds).not.toContain(102);
    expect(result.reviewIds).not.toContain(103);
    expect(result.omittedIds).toContain(101);
    expect(result.omittedIds).toContain(102);
    expect(result.omittedIds).toContain(103);
    expect(result.markdown).not.toContain("### Comment 101");
    expect(result.markdown).not.toContain("### Review 102");
    expect(result.markdown).not.toContain("### Review 103");
    const items = {
      comments: [hugeComment, triggerComment],
      inlines: [],
      reviews: [hugeGithubReview, hugeGiteaReview],
    };
    // With only the trigger recorded, every huge reply is still eligible.
    expect(
      hasUnhandledFollowUpItems(items, {
        handledCommentIds: result.commentIds,
        handledReviewIds: result.reviewIds,
        handledReviewFindings: [],
      })
    ).toBe(true);
  });

  test("trigger omitted by truncation is not recorded and stays eligible", () => {
    const hugeBody = "t".repeat(FEEDBACK_MAX_BYTES);
    const triggerComment = makeComment({
      id: 55,
      body: hugeBody,
      created_at: "2026-01-01T00:00:00Z",
      user: makeUser({ login: "alice" }),
    });
    const result = buildFeedbackMarkdown({
      pr: jumiPr(),
      trigger: { event: "issue_comment", commentId: 55, sender: "alice" },
      triggerBody: hugeBody,
      comments: [triggerComment],
      inlines: [],
      reviews: [],
    });
    expect(new TextEncoder().encode(result.markdown).byteLength).toBeLessThanOrEqual(FEEDBACK_MAX_BYTES);
    expect(result.markdown).toContain("[truncated; feedback budget]");
    expect(result.commentIds).not.toContain(55);
    expect(
      hasUnhandledFollowUpItems(
        { comments: [triggerComment], inlines: [], reviews: [] },
        { handledCommentIds: result.commentIds, handledReviewIds: result.reviewIds, handledReviewFindings: [] }
      )
    ).toBe(true);
  });

  test("review trigger omitted by truncation is not recorded and stays eligible", () => {
    const hugeBody = "r".repeat(FEEDBACK_MAX_BYTES);
    const githubTrigger = makeReview({
      id: 77,
      body: hugeBody,
      content: undefined,
      state: "REQUEST_CHANGES",
      created_at: "2026-01-01T00:00:00Z",
      user: makeUser({ login: "carol" }),
    });
    const giteaTrigger = makeReview({
      id: 78,
      body: undefined,
      content: hugeBody,
      state: "REQUEST_CHANGES",
      created_at: "2026-01-02T00:00:00Z",
      user: makeUser({ login: "dave" }),
    });
    for (const [id, review] of [
      [77, githubTrigger],
      [78, giteaTrigger],
    ] as const) {
      const result = buildFeedbackMarkdown({
        pr: jumiPr(),
        trigger: { event: "pull_request_review", reviewId: id, sender: review.user?.login ?? "alice" },
        triggerBody: hugeBody,
        comments: [],
        inlines: [],
        reviews: [review],
      });
      expect(new TextEncoder().encode(result.markdown).byteLength).toBeLessThanOrEqual(FEEDBACK_MAX_BYTES);
      expect(result.reviewIds).not.toContain(id);
      expect(
        hasUnhandledFollowUpItems(
          { comments: [], inlines: [], reviews: [review] },
          { handledCommentIds: result.commentIds, handledReviewIds: result.reviewIds, handledReviewFindings: [] }
        )
      ).toBe(true);
    }
  });
});

describe("pickLatestJumiReview", () => {
  const head = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const staleSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

  test("prefers current-head sticky over a newer stale one", () => {
    const stale = jumiReviewSticky({
      id: 1,
      sha: staleSha,
      finding: "stale finding",
      createdAt: "2026-09-12T00:00:00Z",
    });
    const current = jumiReviewSticky({ id: 2, sha: head, createdAt: "2026-09-11T00:00:00Z" });
    expect(pickLatestJumiReview([stale, current], head)?.id).toBe(2);
  });

  test("falls back to the latest sticky when none match head", () => {
    const older = jumiReviewSticky({ id: 1, sha: staleSha, createdAt: "2026-09-10T00:00:00Z" });
    const newer = jumiReviewSticky({
      id: 2,
      sha: "cccccccccccccccccccccccccccccccccccccccc",
      createdAt: "2026-09-11T00:00:00Z",
    });
    expect(pickLatestJumiReview([older, newer], head)?.id).toBe(2);
  });
});

describe("pickLatestJumiFinding", () => {
  const head = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const staleSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

  function items(overrides: Partial<FollowUpItems> = {}): FollowUpItems {
    return {
      comments: [],
      inlines: [],
      reviews: [],
      jumiStickies: [],
      jumiInlines: [],
      jumiReviews: [],
      jumiFindingReviews: [],
      ...overrides,
    };
  }

  function jumiPull(opts: { id: number; sha: string; finding: string; submittedAt: string }) {
    return makeReview({
      id: opts.id,
      body: [
        "<!-- jumi-review:kirmanak/demo#127 -->",
        "### Jumi review",
        "",
        `Reviewed commit: \`${opts.sha}\``,
        "",
        opts.finding,
        "<!-- jumi-check: failure -->",
      ].join("\n"),
      state: "REQUEST_CHANGES",
      commit_id: opts.sha,
      user: makeUser({ login: "jumi" }),
      submitted_at: opts.submittedAt,
    });
  }

  test("prefers a current-head sticky over a stale pull review", () => {
    const stalePull = jumiPull({
      id: 1,
      sha: staleSha,
      finding: "stale pull finding",
      submittedAt: "2026-09-12T00:00:00Z",
    });
    const currentSticky = jumiReviewSticky({
      id: 2,
      sha: head,
      finding: "current sticky finding",
      createdAt: "2026-09-11T00:00:00Z",
    });
    expect(pickLatestJumiFinding(items({ jumiReviews: [stalePull], jumiStickies: [currentSticky] }), head)?.id).toBe(2);
  });

  test("prefers a current-head pull review over a current-head sticky", () => {
    const currentPull = jumiPull({
      id: 1,
      sha: head,
      finding: "current pull finding",
      submittedAt: "2026-09-10T00:00:00Z",
    });
    const currentSticky = jumiReviewSticky({
      id: 2,
      sha: head,
      finding: "current sticky finding",
      createdAt: "2026-09-12T00:00:00Z",
    });
    expect(pickLatestJumiFinding(items({ jumiReviews: [currentPull], jumiStickies: [currentSticky] }), head)?.id).toBe(
      1
    );
  });

  test("falls back to the latest dated finding when none match head", () => {
    const olderPull = jumiPull({
      id: 1,
      sha: staleSha,
      finding: "older pull finding",
      submittedAt: "2026-09-10T00:00:00Z",
    });
    const newerSticky = jumiReviewSticky({
      id: 2,
      sha: "cccccccccccccccccccccccccccccccccccccccc",
      finding: "newer sticky finding",
      createdAt: "2026-09-11T00:00:00Z",
    });
    expect(pickLatestJumiFinding(items({ jumiReviews: [olderPull], jumiStickies: [newerSticky] }), head)?.id).toBe(1);
  });
});

describe("collectFollowUpItems", () => {
  test("keeps human issue comments when inline listing 404s", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({ id: 55, body: "please fix the tests", user: makeUser({ login: "alice" }) }),
      ],
      listPullReviewComments: async () => {
        throw new Error(
          "Gitea API GET https://gitea.example/api/v1/repos/kirmanak/demo/pulls/127/reviews/9/comments → 404: not found"
        );
      },
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", jumiPr().head.sha);
    expect(items.comments.map((comment) => comment.id)).toEqual([55]);
    expect(items.inlines).toEqual([]);
    await withDirs(async (home) => {
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: jumiPr(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(true);
    });
  });

  test("needsFollowUp is false when inlines 404 and there is no human feedback", async () => {
    const api = followupApi({
      listIssueComments: async () => [],
      listPullReviewComments: async () => {
        throw new Error(
          "GitHub API GET https://api.github.com/repos/kirmanak/demo/pulls/127/comments → 404: Not Found"
        );
      },
      listPullReviews: async () => [],
    });
    await withDirs(async (home) => {
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: jumiPr(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(false);
    });
  });

  test("rejects inline listing errors that are not a forge 404", async () => {
    const errors = [
      "GitHub API GET https://api.github.com/repos/kirmanak/demo/pulls/127/comments → 500: boom",
      "GitHub API GET https://api.github.com/repos/kirmanak/demo/pulls/127/comments → 403: API rate limit exceeded",
      "GitHub GraphQL → Something went wrong",
      "404: not found",
    ];
    for (const message of errors) {
      const api = followupApi({
        listIssueComments: async () => [
          makeComment({ id: 55, body: "please fix the tests", user: makeUser({ login: "alice" }) }),
        ],
        listPullReviewComments: async () => {
          throw new Error(message);
        },
      });
      await expect(collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", jumiPr().head.sha)).rejects.toThrow(
        message
      );
    }
    const api = followupApi({
      listIssueComments: async () => [],
      listPullReviews: async () => [],
      listPullReviewComments: async () => {
        throw new Error("GitHub GraphQL → Something went wrong");
      },
    });
    await withDirs(async (home) => {
      await expect(
        needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: jumiPr(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).rejects.toThrow("GitHub GraphQL → Something went wrong");
    });
  });

  test("includes request-changes and human COMMENT reviews with a body", async () => {
    const api = followupApi({
      listIssueComments: async () => [],
      listPullReviews: async () => [
        makeReview({ id: 1, body: "please change this", state: "REQUEST_CHANGES" }),
        makeReview({
          id: 2,
          body: "please rename",
          state: "COMMENT",
          type: "pull_request_review_comment",
        }),
        makeReview({ id: 3, body: "please review this", state: "REQUEST_REVIEW" }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", jumiPr().head.sha);
    expect(items.reviews.map((review) => review.id)).toEqual([1, 2]);
  });

  test("skips empty, approve-without-body, approve-with-body, and bot reviews", async () => {
    const api = followupApi({
      listIssueComments: async () => [],
      listPullReviews: async () => [
        makeReview({ id: 1, body: "", state: "COMMENT", type: "pull_request_review_comment" }),
        makeReview({ id: 2, body: "", state: "APPROVED" }),
        makeReview({ id: 3, body: "looks good", state: "APPROVED" }),
        makeReview({
          id: 4,
          body: "please rename",
          state: "COMMENT",
          type: "pull_request_review_comment",
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", jumiPr().head.sha);
    expect(items.reviews).toEqual([]);
  });

  test("skips jumi REQUEST_CHANGES reviews so the worker does not follow up itself", async () => {
    const api = followupApi({
      listIssueComments: async () => [],
      listPullReviews: async () => [
        makeReview({
          id: 1,
          body: "Review requested changes",
          state: "REQUEST_CHANGES",
          user: makeUser({ login: "jumi" }),
        }),
        makeReview({ id: 2, body: "please change this", state: "REQUEST_CHANGES", user: makeUser({ login: "alice" }) }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", jumiPr().head.sha);
    expect(items.reviews.map((review) => review.id)).toEqual([2]);
  });

  test("skips bot inlines the same way stickies are ignored", async () => {
    const api = followupApi({
      listIssueComments: async () => [],
      listPullReviewComments: async () => [
        makeComment({
          id: 11,
          body: "🔴 bug: null deref. Guard it.\n\n<!-- jumi-review:kirmanak/demo#127 -->",
          user: makeUser({ login: "jumi" }),
        }),
        makeComment({
          id: 12,
          body: "please rename this helper",
          user: makeUser({ login: "alice" }),
        }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", jumiPr().head.sha);
    expect(items.inlines.map((comment) => comment.id)).toEqual([12]);
  });

  test("skips listed ignore logins and still skips the bot", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({ id: 1, body: "## PR Change Summary", user: makeUser({ login: "tapio" }) }),
        makeComment({ id: 2, body: "Edited/Blocked", user: makeUser({ login: "renovate-bot" }) }),
        makeComment({ id: 3, body: "please fix", user: makeUser({ login: "alice" }) }),
        makeComment({ id: 4, body: "bot note", user: makeUser({ login: "jumi" }) }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", jumiPr().head.sha, [
      "tapio",
      "renovate-bot",
    ]);
    expect(items.comments.map((comment) => comment.id)).toEqual([3]);
  });

  test("unset ignore list keeps non-bot comments as human feedback", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({ id: 1, body: "## PR Change Summary", user: makeUser({ login: "tapio" }) }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", jumiPr().head.sha);
    expect(items.comments.map((comment) => comment.id)).toEqual([1]);
    await withDirs(async (home) => {
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: jumiPr(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(true);
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: jumiPr(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
          followupIgnoreLogins: ["tapio"],
        })
      ).toBe(false);
    });
  });

  const HEAD_SHA = "a62c750c0ffee000000000000000000000000000";
  const STALE_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

  function reviewSticky(opts: { sha?: string; trailer?: string | null; worker?: boolean; review?: boolean } = {}) {
    const lines: string[] = [];
    if (opts.worker) lines.push("<!-- jumi-worker:kirmanak/demo#12 -->");
    if (opts.review !== false) lines.push("<!-- jumi-review:kirmanak/demo#127 -->");
    lines.push("### Jumi review", "", `Reviewed commit: \`${opts.sha ?? HEAD_SHA}\``, "", "1 blocking");
    if (opts.trailer !== null) lines.push(opts.trailer ?? "<!-- jumi-check: failure -->");
    return lines.join("\n");
  }

  function prWithHead(sha = HEAD_SHA) {
    const pr = jumiPr();
    return { ...pr, head: { ...pr.head, sha } };
  }

  test("keeps current-head jumi failure sticky with reason suffix and needsFollowUp", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({
          id: 38022,
          body: reviewSticky({ trailer: "<!-- jumi-check: failure; 1 blocking, 1 risk -->" }),
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", HEAD_SHA);
    expect(items.comments.map((comment) => comment.id)).toEqual([38022]);
    await withDirs(async (home) => {
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: prWithHead(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(true);
    });
  });

  test("keeps current-head jumi failure sticky and needsFollowUp", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({
          id: 38022,
          body: reviewSticky(),
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", HEAD_SHA);
    expect(items.comments.map((comment) => comment.id)).toEqual([38022]);
    await withDirs(async (home) => {
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: prWithHead(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(true);
    });
  });

  test("excludes jumi review sticky when trailer is missing", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({
          id: 38022,
          body: reviewSticky({ trailer: null }),
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", HEAD_SHA);
    expect(items.comments).toEqual([]);
    await withDirs(async (home) => {
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: prWithHead(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(false);
    });
  });

  test("excludes jumi failure sticky for a SHA that is not pr.head.sha", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({
          id: 38022,
          body: reviewSticky({ sha: STALE_SHA }),
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", HEAD_SHA);
    expect(items.comments).toEqual([]);
    expect(items.jumiStickies.map((comment) => comment.id)).toEqual([38022]);
  });

  test("keeps jumi inlines for the brief without treating them as human feedback", async () => {
    const api = followupApi({
      listIssueComments: async () => [],
      listPullReviewComments: async () => [
        makeComment({
          id: 11,
          body: "🟡 risk: guard the null deref\n\n<!-- jumi-review:kirmanak/demo#127 -->",
          user: makeUser({ login: "jumi" }),
        }),
        makeComment({
          id: 12,
          body: "please rename this helper",
          user: makeUser({ login: "alice" }),
        }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", jumiPr().head.sha);
    expect(items.inlines.map((comment) => comment.id)).toEqual([12]);
    expect(items.jumiInlines.map((comment) => comment.id)).toEqual([11]);
  });

  test("includes a stale-head jumi failure sticky when extraHeadShas or review-failure match", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({
          id: 38022,
          body: reviewSticky({ sha: STALE_SHA }),
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    const byExtra = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", HEAD_SHA, [], {
      extraHeadShas: [STALE_SHA],
    });
    expect(byExtra.comments.map((comment) => comment.id)).toEqual([38022]);
    const byTrigger = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", HEAD_SHA, [], {
      anyReviewedCommit: true,
    });
    expect(byTrigger.comments.map((comment) => comment.id)).toEqual([38022]);
  });

  test("excludes questions-only success sticky from findings but keeps it for the brief", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({
          id: 38022,
          body: reviewSticky({ trailer: "<!-- jumi-check: success -->" }),
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", HEAD_SHA);
    expect(items.comments).toEqual([]);
    expect(items.jumiStickies.map((comment) => comment.id)).toEqual([38022]);
  });

  test("excludes success sticky without a suggestion count from findings", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({
          id: 38022,
          body: reviewSticky({ trailer: "<!-- jumi-check: success; no blocking issues -->" }),
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", HEAD_SHA);
    expect(items.comments).toEqual([]);
    expect(items.jumiStickies.map((comment) => comment.id)).toEqual([38022]);
  });

  test("keeps current-head success sticky with leftover simplifications and needsFollowUp", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({
          id: 38022,
          body: reviewSticky({ trailer: "<!-- jumi-check: success; 2 suggestions -->" }),
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", HEAD_SHA);
    expect(items.comments.map((comment) => comment.id)).toEqual([38022]);
    expect(items.jumiStickies.map((comment) => comment.id)).toEqual([38022]);
    await withDirs(async (home) => {
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: prWithHead(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(true);
    });
  });

  test("excludes jumi-worker sticky", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({
          id: 1,
          body: reviewSticky({ worker: true }),
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", HEAD_SHA);
    expect(items.comments).toEqual([]);
  });

  test("keeps a human alice root comment in scope", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({ id: 55, body: "please fix the tests", user: makeUser({ login: "alice" }) }),
        makeComment({
          id: 1,
          body: "<!-- jumi-worker:kirmanak/demo#12 -->\nworking",
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", HEAD_SHA);
    expect(items.comments.map((comment) => comment.id)).toEqual([55]);
  });

  test("excludes human jumi-check failure without jumi-review", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({
          id: 77,
          body: "please fix\n<!-- jumi-check: failure -->",
          user: makeUser({ login: "alice" }),
        }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", HEAD_SHA);
    expect(items.comments).toEqual([]);
  });

  test("needsFollowUp is false when the same jumi-review id and reviewed SHA are already handled", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({
          id: 38022,
          body: reviewSticky(),
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    await withDirs(async (home) => {
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 1,
        lastHeadSha: HEAD_SHA,
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [{ id: 38022, sha: HEAD_SHA }],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: prWithHead(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(false);
    });
  });

  test("needsFollowUp is true when the same jumi-review id has a new current-head SHA", async () => {
    const nextSha = "cccccccccccccccccccccccccccccccccccccccc";
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({
          id: 38022,
          body: reviewSticky({ sha: nextSha }),
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    await withDirs(async (home) => {
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 1,
        lastHeadSha: HEAD_SHA,
        handledCommentIds: [38022],
        handledReviewIds: [],
        handledReviewFindings: [{ id: 38022, sha: HEAD_SHA }],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: prWithHead(nextSha),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(true);
    });
  });

  function reviewWriteup(opts: { sha?: string; trailer?: string; prose?: string } = {}) {
    return [
      "<!-- jumi-review:kirmanak/demo#127 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${opts.sha ?? HEAD_SHA}\``,
      "",
      opts.prose ?? "Guard the null deref.",
      opts.trailer ?? "<!-- jumi-check: failure -->",
    ].join("\n");
  }

  test("keeps current-head jumi pull review with failure trailer and needsFollowUp", async () => {
    const api = followupApi({
      listIssueComments: async () => [],
      listPullReviews: async () => [
        makeReview({
          id: 88,
          body: reviewWriteup(),
          state: "REQUEST_CHANGES",
          commit_id: HEAD_SHA,
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", HEAD_SHA);
    expect(items.jumiFindingReviews.map((review) => review.id)).toEqual([88]);
    expect(items.comments).toEqual([]);
    await withDirs(async (home) => {
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: prWithHead(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(true);
    });
  });

  test("skips empty success pull reviews and old verdict-only bodies", async () => {
    const api = followupApi({
      listIssueComments: async () => [],
      listPullReviews: async () => [
        makeReview({
          id: 1,
          body: "No blocking issues",
          state: "APPROVED",
          commit_id: HEAD_SHA,
          user: makeUser({ login: "jumi" }),
        }),
        makeReview({
          id: 2,
          body: reviewWriteup({ trailer: "<!-- jumi-check: success -->" }),
          state: "APPROVED",
          commit_id: HEAD_SHA,
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", HEAD_SHA);
    expect(items.jumiReviews.map((review) => review.id)).toEqual([2]);
    expect(items.jumiFindingReviews).toEqual([]);
  });

  test("needsFollowUp is false for questions-only success", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({
          id: 38022,
          body: reviewSticky({ trailer: "<!-- jumi-check: success -->" }),
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    await withDirs(async (home) => {
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: prWithHead(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(false);
    });
  });

  test("blocking questions count as findings only for a listed author", async () => {
    const questionsSticky = [
      "<!-- jumi-review:kirmanak/demo#127 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${HEAD_SHA}\``,
      "",
      "src/foo.ts:12: ❓ q: is the timeout intentional?",
      "<!-- jumi-check: success -->",
    ].join("\n");
    const comment = { body: questionsSticky, user: makeUser({ login: "jumi" }) };
    expect(isJumiReviewFinding(comment, HEAD_SHA, {}, "jumi")).toBe(false);
    expect(
      isJumiReviewFinding(
        comment,
        HEAD_SHA,
        { prAuthor: "renovate-bot", blockingQuestionAuthors: ["renovate-bot"] },
        "jumi"
      )
    ).toBe(true);
    expect(
      isJumiReviewFinding(comment, HEAD_SHA, { prAuthor: "alice", blockingQuestionAuthors: ["renovate-bot"] }, "jumi")
    ).toBe(false);
    expect(
      isJumiReviewFinding(comment, HEAD_SHA, { prAuthor: "renovate-bot", blockingQuestionAuthors: [] }, "jumi")
    ).toBe(false);

    const review = makeReview({
      id: 90,
      body: questionsSticky,
      state: "APPROVED",
      commit_id: HEAD_SHA,
      user: makeUser({ login: "jumi" }),
    });
    expect(isJumiPullReviewFinding(review, "jumi", HEAD_SHA)).toBe(false);
    expect(
      isJumiPullReviewFinding(review, "jumi", HEAD_SHA, {
        prAuthor: "renovate-bot",
        blockingQuestionAuthors: ["renovate-bot"],
      })
    ).toBe(true);
    expect(
      isJumiPullReviewFinding(review, "jumi", HEAD_SHA, {
        prAuthor: "alice",
        blockingQuestionAuthors: ["renovate-bot"],
      })
    ).toBe(false);
  });

  test("blocking question inline with marker path counts as a finding for a listed author (#6126)", async () => {
    const emptySuccessBody = [
      "<!-- jumi-review:kirmanak/demo#127 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${HEAD_SHA}\``,
      "",
      "_Jumi · opencode · openai/gpt-5.5_",
      "",
      "<!-- jumi-check: success -->",
    ].join("\n");
    const questionText = "Was the coordinator-drop recovery re-checked against the new zigbee-herdsman?";
    const review = makeReview({
      id: 90,
      body: emptySuccessBody,
      state: "APPROVED",
      commit_id: HEAD_SHA,
      user: makeUser({ login: "jumi" }),
    });
    const inline = {
      ...makeComment({
        id: 101,
        body: `${questionText}\n\n<!-- jumi-review:kirmanak/demo#127 -->`,
        user: makeUser({ login: "jumi" }),
      }),
      path: "❓ q: k3s/garm/values.yaml",
      pull_request_review_id: 90,
    };
    const listedOpts = { prAuthor: "renovate-bot", blockingQuestionAuthors: ["renovate-bot"] };
    expect(isBlockingQuestionInline(inline, "jumi")).toBe(true);
    expect(isJumiPullReviewFinding(review, "jumi", HEAD_SHA, listedOpts, [inline])).toBe(true);
    expect(isJumiPullReviewFinding(review, "jumi", HEAD_SHA, listedOpts, [])).toBe(false);
    expect(
      isJumiPullReviewFinding(
        review,
        "jumi",
        HEAD_SHA,
        { prAuthor: "alice", blockingQuestionAuthors: ["renovate-bot"] },
        [inline]
      )
    ).toBe(false);
    const resolvedInline = { ...inline, resolved: true };
    expect(isBlockingQuestionInline(resolvedInline, "jumi")).toBe(false);
    expect(isJumiPullReviewFinding(review, "jumi", HEAD_SHA, listedOpts, [resolvedInline])).toBe(false);
    const githubResolved = { ...inline, resolver: makeUser({ login: "alice" }) };
    expect(isJumiPullReviewFinding(review, "jumi", HEAD_SHA, listedOpts, [githubResolved])).toBe(false);

    const api = followupApi({
      listIssueComments: async () => [],
      listPullReviews: async () => [review],
      listPullReviewComments: async () => [inline],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", HEAD_SHA, [], listedOpts);
    expect(items.jumiFindingReviews.map((entry) => entry.id)).toEqual([90]);
    const listedPr = { ...prWithHead(), user: makeUser({ login: "renovate-bot" }) };
    await withDirs(async (home) => {
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: listedPr,
          issueNumber: 12,
          botUsername: "jumi",
          home,
          blockingQuestionAuthors: ["renovate-bot"],
        })
      ).toBe(true);
    });
    const feedback = buildFeedbackMarkdown({
      pr: listedPr,
      comments: [],
      inlines: [],
      reviews: [],
      lastReview: {
        id: review.id,
        body: review.body ?? "",
        user: makeUser({ login: "jumi" }),
        created_at: "2026-11-07T00:00:00Z",
        updated_at: "2026-11-07T00:00:00Z",
      },
      currentInlines: [inline],
    });
    expect(feedback.markdown).toContain(questionText);
    expect(feedback.markdown).toContain("k3s/garm/values.yaml");
  });

  test("inline blocking questions still skip for an unlisted author or a resolved thread", async () => {
    const emptySuccessBody = [
      "<!-- jumi-review:kirmanak/demo#127 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${HEAD_SHA}\``,
      "",
      "<!-- jumi-check: success -->",
    ].join("\n");
    const review = makeReview({
      id: 91,
      body: emptySuccessBody,
      state: "APPROVED",
      commit_id: HEAD_SHA,
      user: makeUser({ login: "jumi" }),
    });
    const inline = {
      ...makeComment({
        id: 102,
        body: "Is the timeout intentional?\n\n<!-- jumi-review:kirmanak/demo#127 -->",
        user: makeUser({ login: "jumi" }),
      }),
      path: "❓ q: src/foo.ts",
      pull_request_review_id: 91,
    };
    const listedOpts = { prAuthor: "renovate-bot", blockingQuestionAuthors: ["renovate-bot"] };
    expect(
      isJumiPullReviewFinding(
        review,
        "jumi",
        HEAD_SHA,
        { prAuthor: "alice", blockingQuestionAuthors: ["renovate-bot"] },
        [inline]
      )
    ).toBe(false);
    expect(isJumiPullReviewFinding(review, "jumi", HEAD_SHA, listedOpts, [{ ...inline, resolved: true }])).toBe(false);
    const api = followupApi({
      listIssueComments: async () => [],
      listPullReviews: async () => [review],
      listPullReviewComments: async () => [{ ...inline, resolved: true }],
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", HEAD_SHA, [], listedOpts);
    expect(items.jumiFindingReviews).toEqual([]);
    const listedPr = { ...prWithHead(), user: makeUser({ login: "renovate-bot" }) };
    await withDirs(async (home) => {
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: listedPr,
          issueNumber: 12,
          botUsername: "jumi",
          home,
          blockingQuestionAuthors: ["renovate-bot"],
        })
      ).toBe(false);
    });
  });

  test("a question in the body still counts without inlines", () => {
    const body = [
      "<!-- jumi-review:kirmanak/demo#127 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${HEAD_SHA}\``,
      "",
      "src/foo.ts:12: ❓ q: is the timeout intentional?",
      "<!-- jumi-check: success -->",
    ].join("\n");
    const review = makeReview({
      id: 92,
      body,
      state: "APPROVED",
      commit_id: HEAD_SHA,
      user: makeUser({ login: "jumi" }),
    });
    expect(
      isJumiPullReviewFinding(review, "jumi", HEAD_SHA, {
        prAuthor: "renovate-bot",
        blockingQuestionAuthors: ["renovate-bot"],
      })
    ).toBe(true);
  });

  test("handled inline-question review does not re-trigger, a re-asked question does", async () => {
    const emptySuccessBody = [
      "<!-- jumi-review:kirmanak/demo#127 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${HEAD_SHA}\``,
      "",
      "<!-- jumi-check: success -->",
    ].join("\n");
    const inline = {
      ...makeComment({
        id: 103,
        body: "Is the timeout intentional?\n\n<!-- jumi-review:kirmanak/demo#127 -->",
        user: makeUser({ login: "jumi" }),
      }),
      path: "❓ q: src/foo.ts",
      pull_request_review_id: 93,
    };
    const api = followupApi({
      listIssueComments: async () => [],
      listPullReviews: async () => [
        makeReview({
          id: 93,
          body: emptySuccessBody,
          state: "APPROVED",
          commit_id: HEAD_SHA,
          user: makeUser({ login: "jumi" }),
        }),
      ],
      listPullReviewComments: async () => [inline],
    });
    const listedPr = { ...prWithHead(), user: makeUser({ login: "renovate-bot" }) };
    await withDirs(async (home) => {
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 1,
        lastHeadSha: HEAD_SHA,
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [{ id: 93, sha: HEAD_SHA }],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: listedPr,
          issueNumber: 12,
          botUsername: "jumi",
          home,
          blockingQuestionAuthors: ["renovate-bot"],
        })
      ).toBe(false);
      const reaskedApi = followupApi({
        listIssueComments: async () => [],
        listPullReviews: async () => [
          makeReview({
            id: 94,
            body: emptySuccessBody,
            state: "APPROVED",
            commit_id: HEAD_SHA,
            user: makeUser({ login: "jumi" }),
          }),
        ],
        listPullReviewComments: async () => [
          {
            ...inline,
            id: 104,
            pull_request_review_id: 94,
            body: "Is the timeout still intentional after the retry?\n\n<!-- jumi-review:kirmanak/demo#127 -->",
          },
        ],
      });
      expect(
        await needsFollowUp({
          api: reaskedApi,
          owner: "kirmanak",
          repo: "demo",
          pr: listedPr,
          issueNumber: 12,
          botUsername: "jumi",
          home,
          blockingQuestionAuthors: ["renovate-bot"],
        })
      ).toBe(true);
    });
  });

  test("worker inline count agrees with the engine open-question count", async () => {
    const { blockingOpenQuestionCount } = await import("../src/verdict.ts");
    const original = ["src/foo.ts:12: ❓ q: is the timeout intentional?", "<!-- jumi-check: success -->"].join("\n");
    expect(blockingOpenQuestionCount(original, "renovate-bot", ["renovate-bot"])).toBe(1);
    const publishedBody = [
      "<!-- jumi-review:kirmanak/demo#127 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${HEAD_SHA}\``,
      "",
      "<!-- jumi-check: success -->",
    ].join("\n");
    const inline = {
      ...makeComment({
        id: 105,
        body: "❓ q: is the timeout intentional?\n\n<!-- jumi-review:kirmanak/demo#127 -->",
        user: makeUser({ login: "jumi" }),
      }),
      path: "src/foo.ts",
      new_position: 12,
      pull_request_review_id: 95,
    };
    expect(
      blockingOpenQuestionCountWithInlines(publishedBody, [inline], "renovate-bot", ["renovate-bot"], "jumi")
    ).toBe(1);
    expect(blockingOpenQuestionCountWithInlines(publishedBody, [], "renovate-bot", ["renovate-bot"], "jumi")).toBe(0);
    expect(blockingOpenQuestionCountWithInlines(publishedBody, [inline], "alice", ["renovate-bot"], "jumi")).toBe(0);
  });

  test("needsFollowUp is true for questions-only success when the author is listed", async () => {
    const questionsSticky = [
      "<!-- jumi-review:kirmanak/demo#127 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${HEAD_SHA}\``,
      "",
      "src/foo.ts:12: ❓ q: is the timeout intentional?",
      "<!-- jumi-check: success -->",
    ].join("\n");
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({
          id: 38022,
          body: questionsSticky,
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    const listedPr = { ...prWithHead(), user: makeUser({ login: "renovate-bot" }) };
    await withDirs(async (home) => {
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: listedPr,
          issueNumber: 12,
          botUsername: "jumi",
          home,
          blockingQuestionAuthors: ["renovate-bot"],
        })
      ).toBe(true);
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: prWithHead(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
          blockingQuestionAuthors: ["renovate-bot"],
        })
      ).toBe(false);
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: listedPr,
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(false);
    });
  });

  test("needsFollowUp is false for a maintainer-only ❓ even when the author is listed", async () => {
    const maintainerSticky = [
      "<!-- jumi-review:kirmanak/demo#127 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${HEAD_SHA}\``,
      "",
      "src/foo.ts:12: ❓ maintainer: please file a follow-up issue for the leftover scope?",
      "<!-- jumi-check: success -->",
    ].join("\n");
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({
          id: 38023,
          body: maintainerSticky,
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    const listedPr = { ...prWithHead(), user: makeUser({ login: "renovate-bot" }) };
    await withDirs(async (home) => {
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: listedPr,
          issueNumber: 12,
          botUsername: "jumi",
          home,
          blockingQuestionAuthors: ["renovate-bot"],
        })
      ).toBe(false);
    });
  });

  test("needsFollowUp still runs when a risk shares the review with a maintainer ❓", async () => {
    const mixedFailure = [
      "<!-- jumi-review:kirmanak/demo#127 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${HEAD_SHA}\``,
      "",
      "src/foo.ts:12: 🟡 risk: race on shutdown",
      "src/bar.ts:1: ❓ maintainer: please file a follow-up issue for the leftover scope?",
      "<!-- jumi-check: failure; 1 risk -->",
    ].join("\n");
    const api = followupApi({
      listIssueComments: async () => [],
      listPullReviews: async () => [
        makeReview({
          id: 91,
          body: mixedFailure,
          state: "REQUEST_CHANGES",
          commit_id: HEAD_SHA,
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    await withDirs(async (home) => {
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: prWithHead(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(true);
    });
  });

  test("needsFollowUp still runs when suggestions share the review with a maintainer ❓", async () => {
    const mixedSuggestion = [
      "<!-- jumi-review:kirmanak/demo#127 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${HEAD_SHA}\``,
      "",
      "src/foo.ts:12: 💡 suggestion: rename the helper",
      "src/bar.ts:1: ❓ maintainer: please file a follow-up issue for the leftover scope?",
      "<!-- jumi-check: success; 1 suggestion -->",
    ].join("\n");
    const pullApi = followupApi({
      listIssueComments: async () => [],
      listPullReviews: async () => [
        makeReview({
          id: 92,
          body: mixedSuggestion,
          state: "APPROVED",
          commit_id: HEAD_SHA,
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    await withDirs(async (home) => {
      expect(
        await needsFollowUp({
          api: pullApi,
          owner: "kirmanak",
          repo: "demo",
          pr: prWithHead(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(true);
    });
    const stickyApi = followupApi({
      listIssueComments: async () => [
        makeComment({
          id: 38024,
          body: mixedSuggestion,
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    await withDirs(async (home) => {
      expect(
        await needsFollowUp({
          api: stickyApi,
          owner: "kirmanak",
          repo: "demo",
          pr: prWithHead(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(true);
    });
  });

  test("needsFollowUp is false when the same jumi pull review id and SHA are already handled", async () => {
    const api = followupApi({
      listIssueComments: async () => [],
      listPullReviews: async () => [
        makeReview({
          id: 88,
          body: reviewWriteup(),
          state: "REQUEST_CHANGES",
          commit_id: HEAD_SHA,
          user: makeUser({ login: "jumi" }),
        }),
      ],
    });
    await withDirs(async (home) => {
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 1,
        lastHeadSha: HEAD_SHA,
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [{ id: 88, sha: HEAD_SHA }],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: prWithHead(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(false);
    });
  });
});

describe("needsFollowUp", () => {
  test("returns true for a human COMMENT review with a summary body", async () => {
    await withDirs(async (home) => {
      const api = followupApi({
        listIssueComments: async () => [],
        listPullReviews: async () => [
          makeReview({
            id: 42,
            body: "please rename",
            state: "COMMENT",
            type: "pull_request_review_comment",
          }),
        ],
      });
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: jumiPr(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(true);
    });
  });

  test("cap sticks at configured maxFollowupRounds, not only 3", async () => {
    await withDirs(async (home) => {
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 3,
        lastHeadSha: "abc",
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      expect(
        await needsFollowUp({
          api: followupApi(),
          owner: "kirmanak",
          repo: "demo",
          pr: jumiPr(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(false);
      expect(
        await needsFollowUp({
          api: followupApi(),
          owner: "kirmanak",
          repo: "demo",
          pr: jumiPr(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
          maxFollowupRounds: 5,
        })
      ).toBe(true);
    });
  });

  test("returns false for empty, approve, and bot reviews", async () => {
    await withDirs(async (home) => {
      const api = followupApi({
        listIssueComments: async () => [],
        listPullReviews: async () => [
          makeReview({ id: 1, body: "", state: "APPROVED" }),
          makeReview({ id: 2, body: "looks good", state: "APPROVED" }),
          makeReview({
            id: 3,
            body: "please rename",
            state: "COMMENT",
            user: makeUser({ login: "jumi" }),
          }),
        ],
      });
      expect(
        await needsFollowUp({
          api,
          owner: "kirmanak",
          repo: "demo",
          pr: jumiPr(),
          issueNumber: 12,
          botUsername: "jumi",
          home,
        })
      ).toBe(false);
    });
  });

  test("excludes outsider comments without write access from feedback", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({ id: 55, body: "please fix the tests", user: makeUser({ login: "alice" }) }),
        makeComment({ id: 56, body: "outsider drive-by", user: makeUser({ login: "mallory" }) }),
      ],
      getCollaboratorPermission: async (_owner, _repo, username) =>
        username.toLowerCase() === "alice"
          ? { permission: "write", role_name: "write" }
          : { permission: "read", role_name: "read" },
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", jumiPr().head.sha);
    expect(items.comments.map((comment) => comment.id)).toEqual([55]);
  });

  test("with a trusted sender list, only listed logins steer and the forge is not asked", async () => {
    let lookups = 0;
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({ id: 55, body: "please fix the tests", user: makeUser({ login: "alice" }) }),
        makeComment({ id: 56, body: "writer but unlisted", user: makeUser({ login: "mallory" }) }),
      ],
      getCollaboratorPermission: async (_owner, _repo, username) => {
        lookups += 1;
        return username === "mallory" ? { permission: "write", role_name: "write" } : { permission: "none" };
      },
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", jumiPr().head.sha, [], {}, [
      "Alice",
    ]);
    expect(items.comments.map((comment) => comment.id)).toEqual([55]);
    expect(lookups).toBe(0);
  });

  test("trusted wake does not pull outsider reviews or inlines", async () => {
    const api = followupApi({
      listIssueComments: async () => [],
      listPullReviews: async () => [
        makeReview({ id: 1, body: "please change this", state: "REQUEST_CHANGES", user: makeUser({ login: "alice" }) }),
        makeReview({ id: 2, body: "outsider nit", state: "COMMENT", user: makeUser({ login: "mallory" }) }),
      ],
      listPullReviewComments: async () => [
        makeComment({ id: 11, body: "trusted inline", user: makeUser({ login: "alice" }) }),
        makeComment({ id: 12, body: "outsider inline", user: makeUser({ login: "mallory" }) }),
      ],
      getCollaboratorPermission: async (_owner, _repo, username) =>
        username.toLowerCase() === "alice"
          ? { permission: "write", role_name: "write" }
          : { permission: "read", role_name: "read" },
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", jumiPr().head.sha);
    expect(items.reviews.map((review) => review.id)).toEqual([1]);
    expect(items.inlines.map((comment) => comment.id)).toEqual([11]);
  });

  test("collect is fail-closed when permission lookup throws", async () => {
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({ id: 55, body: "please fix the tests", user: makeUser({ login: "alice" }) }),
      ],
      getCollaboratorPermission: async () => {
        throw new Error("forge 500");
      },
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", jumiPr().head.sha);
    expect(items.comments).toEqual([]);
  });

  test("bot finding sticky survives permission lookup failure while forged marker is dropped", async () => {
    const headSha = "a62c750c0ffee000000000000000000000000000";
    const stickyBody = [
      "<!-- jumi-review:kirmanak/demo#127 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${headSha}\``,
      "",
      "1 blocking",
      "<!-- jumi-check: failure -->",
    ].join("\n");
    const api = followupApi({
      listIssueComments: async () => [
        makeComment({ id: 38022, body: stickyBody, user: makeUser({ login: "jumi" }) }),
        makeComment({ id: 38023, body: stickyBody, user: makeUser({ login: "mallory" }) }),
      ],
      getCollaboratorPermission: async () => {
        throw new Error("forge 500");
      },
    });
    const items = await collectFollowUpItems(api, "kirmanak", "demo", 127, "jumi", headSha);
    expect(items.comments.map((comment) => comment.id)).toEqual([38022]);
  });
});

describe("suggestion hold latch", () => {
  test("parseFollowUpState preserves the one-hold flag", async () => {
    const { parseFollowUpState } = await import("../src/followup.ts");
    const parsed = parseFollowUpState({
      prNumber: 127,
      round: 0,
      lastHeadSha: "headsha",
      handledCommentIds: [],
      handledReviewIds: [],
      handledReviewFindings: [],
      updatedAt: "2026-01-01T00:00:00Z",
      suggestionHold: { consumed: true, headSha: "HEADsha", count: 2 },
    });
    expect(parsed.suggestionHold).toMatchObject({ consumed: true, headSha: "HEADsha", count: 2 });
    expect(parseFollowUpState({}).suggestionHold).toBeUndefined();
  });

  test("a no-changes round resolves a held pending to success", async () => {
    const { markSuggestionHoldConsumed } = await import("../src/suggestion_hold.ts");
    await withDirs(async (home, workdir) => {
      const hexHead = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const { memorySkipLatchesFor: forHome } = await import("../src/skip_latches.ts");
      await markSuggestionHoldConsumed(forHome(home), { owner: "kirmanak", repo: "demo", issueNumber: 12 }, hexHead, 2);
      const statuses: Array<{ state: string; description?: string }> = [];
      const suggestionSticky = makeComment({
        id: 38022,
        body: [
          "<!-- jumi-review:kirmanak/demo#127 -->",
          "### Jumi review",
          "",
          `Reviewed commit: \`${hexHead}\``,
          "",
          "src/foo.ts:12: 💡 suggestion: extract a helper",
          "<!-- jumi-check: success; 1 suggestion -->",
        ].join("\n"),
        user: makeUser({ login: "jumi" }),
      });
      const hexPr = (() => {
        const base = jumiPr();
        return { ...base, head: { ...base.head, sha: hexHead } };
      })();
      const api = followupApi({
        listOpenPulls: async () => [hexPr],
        listIssueComments: async () => [
          makeComment({ id: 55, body: "please fix the tests", user: makeUser({ login: "alice" }) }),
          suggestionSticky,
        ],
        // deno-lint-ignore no-explicit-any
        ...({
          createCommitStatus: async (
            _owner: string,
            _repo: string,
            _sha: string,
            status: { state: string; description?: string }
          ) => {
            statuses.push(status);
            return status;
          },
        } as unknown as Record<string, unknown>),
      });
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "rev-list") return "0";
        return "";
      };
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "no-changes" });
      expect(statuses).toHaveLength(1);
      expect(statuses[0]).toMatchObject({ state: "success" });
      expect(statuses[0]?.description).toContain("follow-up completed");
    });
  });

  test("an already-handled trigger resolves a held pending to success", async () => {
    await withDirs(async (home, workdir) => {
      const hexHead = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 1,
        lastHeadSha: "abc",
        handledCommentIds: [55],
        handledReviewIds: [],
        handledReviewFindings: [{ id: 38022, sha: hexHead }],
        updatedAt: "2026-05-23T00:00:00Z",
        suggestionHold: { consumed: true, headSha: hexHead, count: 2 },
      });
      const statuses: Array<{ state: string; description?: string }> = [];
      const suggestionSticky = makeComment({
        id: 38022,
        body: [
          "<!-- jumi-review:kirmanak/demo#127 -->",
          "### Jumi review",
          "",
          `Reviewed commit: \`${hexHead}\``,
          "",
          "src/foo.ts:12: 💡 suggestion: extract a helper",
          "<!-- jumi-check: success; 1 suggestion -->",
        ].join("\n"),
        user: makeUser({ login: "jumi" }),
      });
      const hexPr = (() => {
        const base = jumiPr();
        return { ...base, head: { ...base.head, sha: hexHead } };
      })();
      const api = followupApi({
        listOpenPulls: async () => [hexPr],
        listIssueComments: async () => [
          makeComment({ id: 55, body: "please fix the tests", user: makeUser({ login: "alice" }) }),
          suggestionSticky,
        ],
        // deno-lint-ignore no-explicit-any
        ...({
          createCommitStatus: async (
            _owner: string,
            _repo: string,
            _sha: string,
            status: { state: string; description?: string }
          ) => {
            statuses.push(status);
            return status;
          },
        } as unknown as Record<string, unknown>),
      });
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "comment already handled" });
      expect(statuses).toHaveLength(1);
      expect(statuses[0]).toMatchObject({ state: "success" });
      expect(statuses[0]?.description).toContain("comment already handled");
    });
  });

  test("CI still pending resolves a held pending to success", async () => {
    await withDirs(async (home, workdir) => {
      const hexHead = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 1,
        lastHeadSha: "abc",
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [{ id: 38022, sha: hexHead }],
        updatedAt: "2026-05-23T00:00:00Z",
        suggestionHold: { consumed: true, headSha: hexHead, count: 1 },
      });
      const statuses: Array<{ state: string; description?: string }> = [];
      const suggestionSticky = makeComment({
        id: 38022,
        body: [
          "<!-- jumi-review:kirmanak/demo#127 -->",
          "### Jumi review",
          "",
          `Reviewed commit: \`${hexHead}\``,
          "",
          "src/foo.ts:12: 💡 suggestion: extract a helper",
          "<!-- jumi-check: success; 1 suggestion -->",
        ].join("\n"),
        user: makeUser({ login: "jumi" }),
      });
      const hexPr = (() => {
        const base = jumiPr();
        return { ...base, head: { ...base.head, sha: hexHead } };
      })();
      const api = followupApi({
        listOpenPulls: async () => [hexPr],
        listIssueComments: async () => [suggestionSticky],
        listCommitStatuses: async () => [
          { id: 1, context: "build", status: "failure" },
          { id: 2, context: "test", status: "pending" },
        ],
        // deno-lint-ignore no-explicit-any
        ...({
          createCommitStatus: async (
            _owner: string,
            _repo: string,
            _sha: string,
            status: { state: string; description?: string }
          ) => {
            statuses.push(status);
            return status;
          },
        } as unknown as Record<string, unknown>),
      });
      const result = await implementFollowUp({
        api,
        job: followUpJob({ trigger: { event: "workflow_job", sender: "alice" } }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async () => {
          throw new Error("opencode should not run");
        },
        logger: () => undefined,
        sleep: async () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "CI still pending" });
      expect(statuses).toHaveLength(1);
      expect(statuses[0]).toMatchObject({ state: "success" });
      expect(statuses[0]?.description).toContain("CI still pending");
    });
  });

  test("an unassigned issue (cancelled) keeps a held pending without fresh evidence", async () => {
    await withDirs(async (home, workdir) => {
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 1,
        lastHeadSha: "abc",
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [],
        updatedAt: "2026-05-23T00:00:00Z",
        suggestionHold: { consumed: true, headSha: "headsha", count: 2 },
      });
      const statuses: Array<{ state: string; description?: string }> = [];
      const api = followupApi({
        getIssue: async () => makeIssue({ state: "closed" }),
        // deno-lint-ignore no-explicit-any
        ...({
          createCommitStatus: async (
            _owner: string,
            _repo: string,
            _sha: string,
            status: { state: string; description?: string }
          ) => {
            statuses.push(status);
            return status;
          },
        } as unknown as Record<string, unknown>),
      });
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async () => {
          throw new Error("opencode should not run");
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "cancelled" });
      expect(statuses).toHaveLength(0);
    });
  });

  test("no open jumi closing PR keeps a held pending without a fresh read", async () => {
    await withDirs(async (home, workdir) => {
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 1,
        lastHeadSha: "abc",
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [],
        updatedAt: "2026-05-23T00:00:00Z",
        suggestionHold: { consumed: true, headSha: "headsha", count: 2 },
      });
      const statuses: Array<{ state: string; description?: string }> = [];
      const api = followupApi({
        listOpenPulls: async () => [makePR({ title: "Fix", body: "Fixes #12", user: makeUser({ login: "alice" }) })],
        // deno-lint-ignore no-explicit-any
        ...({
          createCommitStatus: async (
            _owner: string,
            _repo: string,
            _sha: string,
            status: { state: string; description?: string }
          ) => {
            statuses.push(status);
            return status;
          },
        } as unknown as Record<string, unknown>),
      });
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async () => {
          throw new Error("opencode should not run");
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "no open jumi closing PR" });
      expect(statuses).toHaveLength(0);
    });
  });

  test("default-branch refusal resolves a held pending to success", async () => {
    await withDirs(async (home, workdir) => {
      const hexHead = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 1,
        lastHeadSha: "abc",
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [],
        updatedAt: "2026-05-23T00:00:00Z",
        suggestionHold: { consumed: true, headSha: hexHead, count: 1 },
      });
      const base = jumiPr();
      const pr = { ...base, head: { ...base.head, ref: "main", sha: hexHead } };
      const statuses: Array<{ state: string; description?: string }> = [];
      const suggestionSticky = makeComment({
        id: 38022,
        body: [
          "<!-- jumi-review:kirmanak/demo#127 -->",
          "### Jumi review",
          "",
          `Reviewed commit: \`${hexHead}\``,
          "",
          "src/foo.ts:12: 💡 suggestion: extract a helper",
          "<!-- jumi-check: success; 1 suggestion -->",
        ].join("\n"),
        user: makeUser({ login: "jumi" }),
      });
      const api = followupApi({
        listOpenPulls: async () => [pr],
        listIssueComments: async () => [
          makeComment({ id: 55, body: "please fix the tests", user: makeUser({ login: "alice" }) }),
          suggestionSticky,
        ],
        // deno-lint-ignore no-explicit-any
        ...({
          createCommitStatus: async (
            _owner: string,
            _repo: string,
            _sha: string,
            status: { state: string; description?: string }
          ) => {
            statuses.push(status);
            return status;
          },
        } as unknown as Record<string, unknown>),
      });
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async () => {
          throw new Error("opencode should not run");
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "refusing to follow up on the default branch" });
      expect(statuses).toHaveLength(1);
      expect(statuses[0]).toMatchObject({ state: "success" });
      expect(statuses[0]?.description).toContain("default branch");
    });
  });

  test("an in-loop skip (issue closed after OpenCode) resolves a held pending to success", async () => {
    const { markSuggestionHoldConsumed } = await import("../src/suggestion_hold.ts");
    const { memorySkipLatchesFor } = await import("../src/skip_latches.ts");
    await withDirs(async (home, workdir) => {
      const hexHead = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      await markSuggestionHoldConsumed(
        memorySkipLatchesFor(home),
        { owner: "kirmanak", repo: "demo", issueNumber: 12 },
        hexHead,
        2
      );
      let gets = 0;
      const statuses: Array<{ state: string; description?: string }> = [];
      const suggestionSticky = makeComment({
        id: 38022,
        body: [
          "<!-- jumi-review:kirmanak/demo#127 -->",
          "### Jumi review",
          "",
          `Reviewed commit: \`${hexHead}\``,
          "",
          "src/foo.ts:12: 💡 suggestion: extract a helper",
          "<!-- jumi-check: success; 1 suggestion -->",
        ].join("\n"),
        user: makeUser({ login: "jumi" }),
      });
      const hexPr = (() => {
        const base = jumiPr();
        return { ...base, head: { ...base.head, sha: hexHead } };
      })();
      const api = followupApi({
        listOpenPulls: async () => [hexPr],
        getIssue: async () => {
          gets++;
          return gets >= 3 ? makeIssue({ state: "closed" }) : makeIssue();
        },
        listIssueComments: async () => [
          makeComment({ id: 55, body: "please fix the tests", user: makeUser({ login: "alice" }) }),
          suggestionSticky,
        ],
        // deno-lint-ignore no-explicit-any
        ...({
          createCommitStatus: async (
            _owner: string,
            _repo: string,
            _sha: string,
            status: { state: string; description?: string }
          ) => {
            statuses.push(status);
            return status;
          },
        } as unknown as Record<string, unknown>),
      });
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "rev-parse") return "abc123";
        if (gitArgs[0] === "status") return " M src/demo.ts";
        return "";
      };
      const result = await implementFollowUp({
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async () => ({ status: "ok" }),
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "issue is closed" });
      expect(statuses).toHaveLength(1);
      expect(statuses[0]).toMatchObject({ state: "success" });
      expect(statuses[0]?.description).toContain("follow-up skipped");
    });
  });
});

describe("strict refresh merge-only writer races", () => {
  function strictPr() {
    return Object.assign(jumiPr(), { autoMergeEnabled: true });
  }

  function strictJob(overrides: Parameters<typeof followUpJob>[0] = {}) {
    return followUpJob({
      mode: "follow-up",
      mergeOnly: true,
      strictRefresh: true,
      headSha: "headsha",
      prNumber: 127,
      defaultBranch: "main",
      ...overrides,
    } as never);
  }

  test("busy branch writer skips with retry-after-writer reason", async () => {
    await withDirs(async (home, workdir) => {
      await writeClaim(claimFilePath(home, "kirmanak", "demo", 12), {
        pid: 42,
        startedAt: "2026-05-23T00:00:00Z",
        heartbeatAt: new Date().toISOString(),
        worktree: join(workdir, "kirmanak/demo/12"),
        branch: "jumi/issue-12-fix-the-thing",
        issueUpdatedAt: "2026-05-23T00:00:00Z",
        headShaAtStart: "abc",
      });
      const api = followupApi({
        listCommitStatuses: async () => [{ context: "jumi/opencode-review", state: "success" }],
      });
      const result = await implementFollowUp({
        api,
        job: strictJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        pidAlive: () => true,
        gitRunner: async () => {
          throw new Error("git should not run while the writer holds the claim");
        },
        openCodeRunner: async () => {
          throw new Error("model should not run while the writer holds the claim");
        },
        logger: () => undefined,
      });
      expect(result).toEqual({
        status: "skipped",
        reason: "strict refresh: branch writer busy; retry after writer finishes (claim is live)",
      });
    });
  });

  test("rejected push maps to competing head update without throwing", async () => {
    await withDirs(async (home, workdir) => {
      const pr = strictPr();
      const api = followupApi({
        listOpenPulls: async () => [pr],
        getPR: async () => pr,
        getBranch: async () => ({ protected: true, strict: true }) as never,
        listCommitStatuses: async () => [{ context: "jumi/opencode-review", state: "success" }],
      });
      const runtime = {
        ...standingPodRuntime,
        ensureBareCache: async () => undefined,
        attachPrWorktree: async () => ({}),
        destroyRuntimeWorkspace: async () => undefined,
      };
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "fetch") return "";
        if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/main")) return "basesha-new";
        if (gitArgs[0] === "rev-parse" && gitArgs.includes("MERGE_HEAD")) return "mergehead";
        if (gitArgs[0] === "rev-parse") return "headsha";
        if (gitArgs[0] === "merge-base") throw new Error("not ancestor");
        if (gitArgs[0] === "merge") return "";
        if (gitArgs[0] === "diff") return "";
        if (gitArgs[0] === "grep") return "";
        if (gitArgs[0] === "ls-tree") return "";
        if (gitArgs[0] === "status") return "";
        if (gitArgs[0] === "commit") return "";
        if (gitArgs[0] === "push") {
          throw new Error("To example.com:demo.git ! [rejected] head -> jumi/issue-12 (non-fast-forward)");
        }
        return "";
      };
      const result = await implementFollowUp({
        api,
        job: strictJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        runtime: runtime as never,
        gitRunner,
        openCodeRunner: async () => {
          throw new Error("model should not run for a clean strict refresh");
        },
        logger: () => undefined,
      });
      expect(result).toEqual({ status: "skipped", reason: "strict refresh: competing head update" });
    });
  });
});

describe("openMaintainerQuestionsAnyTrailer", () => {
  const HEAD = "a62c750c0ffee000000000000000000000000000";
  const sticky = (finding: string, trailer: string) =>
    ["<!-- jumi-review:kirmanak/demo#127 -->", `Reviewed commit: \`${HEAD}\``, "", finding, trailer].join("\n");

  test("counts a maintainer question under a success trailer", () => {
    expect(
      openMaintainerQuestionsAnyTrailer(
        sticky("src/foo.ts:12: ❓ maintainer: please file it?", "<!-- jumi-check: success -->"),
        [],
        "jumi"
      )
    ).toBe(1);
  });

  test("counts a maintainer question under a failure trailer, body plus inline", () => {
    const review: GiteaPullReview = makeReview({
      id: 91,
      body: sticky("src/foo.ts:12: ❓ maintainer: merge now?", "<!-- jumi-check: failure; 1 open question -->"),
      commit_id: HEAD,
    });
    const inline = {
      id: 500,
      body: "❓ maintainer: merge now?\n\n<!-- jumi-review:kirmanak/demo#127 -->",
      path: "src/foo.ts",
      user: makeUser({ login: "jumi" }),
      pull_request_review_id: 91,
      resolved: false,
      resolver: null,
    } as never;
    const items = {
      comments: [],
      inlines: [],
      reviews: [],
      jumiStickies: [],
      jumiInlines: [inline],
      jumiReviews: [review],
      jumiFindingReviews: [review],
      allReviews: [review],
    } as unknown as FollowUpItems;
    expect(assessAnswerRoundReview(items, HEAD, "jumi")).toEqual({
      foundOnHead: true,
      hasAnyReview: true,
      incomplete: false,
      openCount: 2,
      reviewSha: HEAD,
    });
  });

  test("an incomplete review never grants the round", () => {
    expect(openMaintainerQuestionsAnyTrailer("half written", [], "jumi")).toBe(0);
    const items = {
      comments: [],
      inlines: [],
      reviews: [],
      jumiStickies: [makeComment({ id: 1, body: "half written", user: makeUser({ login: "jumi" }) })],
      jumiInlines: [],
      jumiReviews: [],
      jumiFindingReviews: [],
      allReviews: [],
    } as unknown as FollowUpItems;
    const assessment = assessAnswerRoundReview(items, HEAD, "jumi");
    expect(assessment.foundOnHead).toBe(false);
    expect(assessment.openCount).toBe(0);
    const incompleteReview = makeReview({ id: 93, body: "half written", commit_id: HEAD });
    const incompleteItems = {
      comments: [],
      inlines: [],
      reviews: [],
      jumiStickies: [],
      jumiInlines: [],
      jumiReviews: [incompleteReview],
      jumiFindingReviews: [],
      allReviews: [incompleteReview],
    } as unknown as FollowUpItems;
    const incompleteAssessment = assessAnswerRoundReview(incompleteItems, HEAD, "jumi");
    expect(incompleteAssessment.foundOnHead).toBe(true);
    expect(incompleteAssessment.incomplete).toBe(true);
    expect(incompleteAssessment.openCount).toBe(0);
  });

  test("a review on an older head reports no current-head question", () => {
    const items = {
      comments: [],
      inlines: [],
      reviews: [],
      jumiStickies: [
        makeComment({
          id: 2,
          body: sticky("src/foo.ts:12: ❓ maintainer: please file it?", "<!-- jumi-check: success -->"),
          user: makeUser({ login: "jumi" }),
        }),
      ],
      jumiInlines: [],
      jumiReviews: [],
      jumiFindingReviews: [],
      allReviews: [],
    } as unknown as FollowUpItems;
    const assessment = assessAnswerRoundReview(items, "b".repeat(40), "jumi");
    expect(assessment.foundOnHead).toBe(false);
    expect(assessment.hasAnyReview).toBe(true);
  });
});

describe("post-cap refusal idempotency", () => {
  test("trusted refusal marks trigger handled so redelivery is comment-already-handled", async () => {
    await withDirs(async (home, workdir) => {
      await writeFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12), {
        prNumber: 127,
        round: 3,
        lastHeadSha: "abc",
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      const api = followupApi();
      const gitRunner: GitRunner = async () => {
        throw new Error("git should not run");
      };
      const logs: string[] = [];
      const baseOpts = {
        api,
        job: followUpJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner,
        openCodeRunner: async () => ({ status: "ok" as const }),
        logger: (message: string) => {
          logs.push(message);
        },
      };
      const first = await implementFollowUp(baseOpts);
      expect(first).toEqual({ status: "skipped", reason: "stuck: too many follow-up rounds" });
      expect(logs.some((line) => line.includes("post-cap answer refused for kirmanak/demo#127 (comment 55)"))).toBe(
        true
      );
      expect(api.comments.filter((body) => body.includes("Jumi did not act")).length).toBe(1);
      const latchAfterFirst = await readFollowUpState(followUpStatePath(home, "kirmanak", "demo", 12));
      expect(latchAfterFirst.handledCommentIds).toContain(55);
      const secondLogs: string[] = [];
      const second = await implementFollowUp({
        ...baseOpts,
        logger: (message: string) => {
          secondLogs.push(message);
        },
      });
      expect(second).toEqual({ status: "skipped", reason: "comment already handled" });
      expect(api.comments.filter((body) => body.includes("Jumi did not act")).length).toBe(1);
    });
  });
});
