import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { implementFollowUp, needsFollowUp } from "../src/followup.ts";
import { FORGE_CAPABILITIES } from "../src/forge_capabilities.ts";
import { publishReviewResult } from "../src/review.ts";
import { buildCarriedMarkdown } from "../src/review_carry_common.ts";
import { makeIssueApi, makeReviewApi } from "./fakes/forge.ts";
import { makeFile, makeIssue, makeIssueJob, makePR, makeRepo, makeUser } from "./fixtures.ts";
import { withDirs } from "./harness/temp.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const BOT = "jumi";
const HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const OLD_HEAD = "c".repeat(40);
const MARKER = `<!-- jumi-review:${OWNER}/${REPO}#127 -->`;
const SUGGESTION_LINE = "src/demo.ts:8: 💡 simpler: drop the helper.";
const GITHUB_CAPS = FORGE_CAPABILITIES.github;

function stripGitConfigArgs(args: string[]): string[] {
  const out = [...args];
  while (out[0] === "-c") out.splice(0, 2);
  return out;
}

function greenGitRunner(head: string) {
  return async (args: string[]) => {
    const rest = stripGitConfigArgs(args);
    if (rest[0] === "rev-parse") return head;
    if (rest[0] === "status") return "";
    if (rest[0] === "rev-list") return "0";
    return "";
  };
}

function jumiPr(headSha: string, overrides: Record<string, unknown> = {}) {
  const repo = makeRepo();
  return makePR({
    number: 127,
    title: "Fix the thing",
    body: "Fixes #12",
    user: makeUser({ login: "jumi" }),
    html_url: `https://github.com/${OWNER}/${REPO}/pull/127`,
    head: {
      label: `${OWNER}:jumi/issue-12-fix-the-thing`,
      ref: "jumi/issue-12-fix-the-thing",
      sha: headSha,
      repo,
      repo_id: repo.id,
    },
    ...overrides,
  } as never);
}

function greenChecks() {
  return {
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
    listCheckRuns: async () => [{ id: 1, name: "build", status: "completed", conclusion: "success" }],
    listActionJobs: async () => [{ id: 1, name: "build", status: "completed", conclusion: "success", head_sha: HEAD }],
    getActionJobLogs: async () => "",
  };
}

describe("suggestion count trailer to Pi follow-up (fake GitHub forge)", () => {
  test("bare green success publishes one suggestion and wakes one worker session", async () => {
    await withDirs(async (home, workdir) => {
      const reviews: Array<{ body?: string }> = [];
      const statuses: Array<{ state: string; description?: string }> = [];
      const publishApi = makeReviewApi({
        capabilities: GITHUB_CAPS,
        getPR: async () => jumiPr(HEAD),
        getRepo: async () => makeRepo(),
        getPRFiles: async () => [makeFile({ filename: "src/demo.ts" })],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
        listCheckRuns: async () => [],
        listActionJobs: async () => [],
        listPullReviewComments: async () => [],
        listPullReviews: async () => [],
        getRepoFile: async () => ({ found: false }),
        createPullReview: async (_o, _r, _n, review) => {
          reviews.push(review as { body?: string });
          return { id: reviews.length };
        },
        createCommitStatus: async (_o, _r, _s, status) => {
          statuses.push(status);
          return status;
        },
      });
      const result = await publishReviewResult({
        owner: OWNER,
        repo: REPO,
        prNumber: 127,
        expectedHeadSha: HEAD,
        botUsername: BOT,
        forgeKind: "github",
        resultMarkdown: `${SUGGESTION_LINE}\n<!-- jumi-check: success -->`,
        api: publishApi,
        logger: () => undefined,
      });
      expect(result.status).toBe("posted");
      const topLevel = reviews.at(-1)?.body ?? "";
      expect(topLevel).toContain("<!-- jumi-check: success; 1 suggestion -->");
      expect(statuses.at(-1)).toMatchObject({ state: "success", description: "1 suggestion" });

      const published = topLevel;
      const pr = jumiPr(HEAD);
      const followApi = makeIssueApi({
        capabilities: GITHUB_CAPS,
        getIssue: async () => makeIssue(),
        listOpenPulls: async () => [pr as never],
        getPR: async () => pr as never,
        getRepo: async () => makeRepo(),
        getRepoFile: async () => ({ found: false }),
        listIssueComments: async () => [],
        listPullReviews: async () => [
          {
            id: 91,
            body: published,
            user: makeUser({ login: BOT }),
            state: "commented",
            commit_id: HEAD,
            submitted_at: "2026-01-01T00:00:00Z",
          } as never,
        ],
        listPullReviewComments: async () => [],
        ...greenChecks(),
      } as never);
      expect(
        await needsFollowUp({
          api: followApi,
          owner: OWNER,
          repo: REPO,
          pr: pr as never,
          issueNumber: 12,
          botUsername: BOT,
          home,
        })
      ).toBe(true);

      let sessions = 0;
      let feedback = "";
      const followResult = await implementFollowUp({
        api: followApi,
        job: makeIssueJob({
          mode: "follow-up",
          prNumber: 127,
          headSha: HEAD,
          trigger: { event: "review-suggestions", sender: "jumi" },
        }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: BOT,
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: greenGitRunner(HEAD) as never,
        openCodeRunner: (async (opts: unknown) => {
          if (opts && typeof opts === "object" && "prompt" in (opts as Record<string, unknown>)) {
            return { status: "ok" };
          }
          sessions++;
          try {
            feedback = await readFile(join(workdir, `${OWNER}/${REPO}/12/JUMI_FEEDBACK.md`), "utf8");
          } catch {
            feedback = "";
          }
          return { status: "ok" };
        }) as never,
        logger: () => undefined,
      });
      expect(followResult.status).toBe("no-changes");
      expect(sessions).toBe(1);
      expect(feedback).toContain("drop the helper");
      expect(feedback).toContain("src/demo.ts:8");
    });
  });

  test("clean-merge carry with a pending hold still wakes the worker before release", async () => {
    await withDirs(async (home, workdir) => {
      const carried = buildCarriedMarkdown({
        marker: MARKER,
        headSha: NEW_HEAD,
        previousSha: OLD_HEAD,
        targetBranch: "main",
        findings: [SUGGESTION_LINE],
      });
      expect(carried).toContain("<!-- jumi-check: success; 1 suggestion -->");
      expect(carried).toContain(SUGGESTION_LINE);

      const pr = jumiPr(NEW_HEAD);
      const statuses: Array<{ state: string; description?: string }> = [];
      const followApi = makeIssueApi({
        capabilities: GITHUB_CAPS,
        getIssue: async () => makeIssue(),
        listOpenPulls: async () => [pr as never],
        getPR: async () => pr as never,
        getRepo: async () => makeRepo(),
        getRepoFile: async () => ({ found: false }),
        listIssueComments: async () => [],
        listPullReviews: async () => [
          {
            id: 92,
            body: carried,
            user: makeUser({ login: BOT }),
            state: "commented",
            commit_id: NEW_HEAD,
            submitted_at: "2026-01-01T00:00:00Z",
          } as never,
        ],
        listPullReviewComments: async () => [],
        ...greenChecks(),
        createCommitStatus: (async (
          _o: string,
          _r: string,
          _s: string,
          status: { state: string; description?: string }
        ) => {
          statuses.push(status);
          return status;
        }) as never,
      } as never);

      const { writeFollowUpState } = await import("../src/followup.ts");
      const { followUpStatePath } = await import("../src/claim.ts");
      await writeFollowUpState(followUpStatePath(home, OWNER, REPO, 12), {
        prNumber: 127,
        round: 0,
        lastHeadSha: "",
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [],
        updatedAt: "2026-05-23T00:00:00Z",
        suggestionHold: { consumed: true, headSha: NEW_HEAD, count: 1 },
      });

      let sessions = 0;
      let feedback = "";
      const followResult = await implementFollowUp({
        api: followApi,
        job: makeIssueJob({
          mode: "follow-up",
          prNumber: 127,
          headSha: NEW_HEAD,
          trigger: { event: "review-suggestions", sender: "jumi" },
        }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: BOT,
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: greenGitRunner(NEW_HEAD) as never,
        openCodeRunner: (async (opts: unknown) => {
          if (opts && typeof opts === "object" && "prompt" in (opts as Record<string, unknown>)) {
            return { status: "ok" };
          }
          sessions++;
          try {
            feedback = await readFile(join(workdir, `${OWNER}/${REPO}/12/JUMI_FEEDBACK.md`), "utf8");
          } catch {
            feedback = "";
          }
          return { status: "ok" };
        }) as never,
        logger: () => undefined,
      });
      expect(followResult.status).toBe("no-changes");
      expect(sessions).toBe(1);
      expect(feedback).toContain("drop the helper");
      expect(`${feedback} ${carried}`).toContain(OLD_HEAD.slice(0, 12));
      expect(statuses.some((s) => (s.description ?? "").includes("follow-up skipped"))).toBe(false);
    });
  });

  test("cap of one publishes one of two suggestions", async () => {
    const reviews: Array<{ body?: string }> = [];
    const statuses: Array<{ state: string; description?: string }> = [];
    const publishApi = makeReviewApi({
      capabilities: GITHUB_CAPS,
      getPR: async () => jumiPr(HEAD),
      getRepo: async () => makeRepo(),
      getPRFiles: async () => [makeFile({ filename: "src/demo.ts" })],
      listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
      listCheckRuns: async () => [],
      listActionJobs: async () => [],
      listPullReviewComments: async () => [],
      listPullReviews: async () => [],
      getRepoFile: async () => ({ found: true, content: "max_suggestions: 1\n" }),
      createPullReview: async (_o, _r, _n, review) => {
        reviews.push(review as { body?: string });
        return { id: reviews.length };
      },
      createCommitStatus: async (_o, _r, _s, status) => {
        statuses.push(status);
        return status;
      },
    });
    const result = await publishReviewResult({
      owner: OWNER,
      repo: REPO,
      prNumber: 127,
      expectedHeadSha: HEAD,
      botUsername: BOT,
      forgeKind: "github",
      resultMarkdown: [
        "src/demo.ts:8: 💡 simpler: drop the helper.",
        "src/demo.ts:9: 💡 simpler: rename the helper.",
        "<!-- jumi-check: success -->",
      ].join("\n"),
      api: publishApi,
      logger: () => undefined,
    });
    expect(result.status).toBe("posted");
    const topLevel = reviews.at(-1)?.body ?? "";
    expect(topLevel).toContain("<!-- jumi-check: success; 1 suggestion -->");
    expect(topLevel.match(/- 💡/g)?.length).toBe(1);
    expect(statuses.at(-1)).toMatchObject({ state: "success", description: "1 suggestion" });
  });

  test("empty, opted-out, handled, and fork suggestions start zero sessions", async () => {
    // Empty green review: no findings, no wake.
    await withDirs(async (home) => {
      const pr = jumiPr(HEAD);
      const api = makeIssueApi({
        capabilities: GITHUB_CAPS,
        getIssue: async () => makeIssue(),
        listOpenPulls: async () => [pr as never],
        getPR: async () => pr as never,
        getRepo: async () => makeRepo(),
        getRepoFile: async () => ({ found: false }),
        listIssueComments: async () => [],
        listPullReviews: async () => [
          {
            id: 93,
            body: `${MARKER}\n### Jumi review\n\nReviewed commit: \`${HEAD}\`\n\nLooks good\n\n<!-- jumi-check: success -->`,
            user: makeUser({ login: BOT }),
            state: "commented",
            commit_id: HEAD,
            submitted_at: "2026-01-01T00:00:00Z",
          } as never,
        ],
        listPullReviewComments: async () => [],
        ...greenChecks(),
      } as never);
      expect(
        await needsFollowUp({
          api,
          owner: OWNER,
          repo: REPO,
          pr: pr as never,
          issueNumber: 12,
          botUsername: BOT,
          home,
        })
      ).toBe(false);
    });

    // Opted-out suggestions: the switch ignores a suggestion-only success.
    await withDirs(async (home, workdir) => {
      const pr = jumiPr(HEAD);
      const body = `${MARKER}\n### Jumi review\n\nReviewed commit: \`${HEAD}\`\n\n${SUGGESTION_LINE}\n\n<!-- jumi-check: success; 1 suggestion -->`;
      const api = makeIssueApi({
        capabilities: GITHUB_CAPS,
        getIssue: async () => makeIssue(),
        listOpenPulls: async () => [pr as never],
        getPR: async () => pr as never,
        getRepo: async () => makeRepo(),
        getRepoFile: async () => ({ found: true, content: "followup_on_suggestions: false\n" }),
        listIssueComments: async () => [],
        listPullReviews: async () => [
          {
            id: 94,
            body,
            user: makeUser({ login: BOT }),
            state: "commented",
            commit_id: HEAD,
            submitted_at: "2026-01-01T00:00:00Z",
          } as never,
        ],
        listPullReviewComments: async () => [],
        ...greenChecks(),
      } as never);
      expect(
        await needsFollowUp({
          api,
          owner: OWNER,
          repo: REPO,
          pr: pr as never,
          issueNumber: 12,
          botUsername: BOT,
          home,
        })
      ).toBe(false);
      let sessions = 0;
      await implementFollowUp({
        api,
        job: makeIssueJob({
          mode: "follow-up",
          prNumber: 127,
          headSha: HEAD,
          trigger: { event: "review-suggestions", sender: "jumi" },
        }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: BOT,
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: greenGitRunner(HEAD) as never,
        openCodeRunner: (async (opts: unknown) => {
          if (opts && typeof opts === "object" && "prompt" in (opts as Record<string, unknown>)) {
            return { status: "ok" };
          }
          sessions++;
          return { status: "ok" };
        }) as never,
        logger: () => undefined,
      });
      expect(sessions).toBe(0);
    });

    // Already-handled review on a repeat wake: no new session.
    await withDirs(async (home) => {
      const pr = jumiPr(HEAD);
      const body = `${MARKER}\n### Jumi review\n\nReviewed commit: \`${HEAD}\`\n\n${SUGGESTION_LINE}\n\n<!-- jumi-check: success; 1 suggestion -->`;
      const api = makeIssueApi({
        capabilities: GITHUB_CAPS,
        getIssue: async () => makeIssue(),
        listOpenPulls: async () => [pr as never],
        getPR: async () => pr as never,
        getRepo: async () => makeRepo(),
        getRepoFile: async () => ({ found: false }),
        listIssueComments: async () => [],
        listPullReviews: async () => [
          {
            id: 95,
            body,
            user: makeUser({ login: BOT }),
            state: "commented",
            commit_id: HEAD,
            submitted_at: "2026-01-01T00:00:00Z",
          } as never,
        ],
        listPullReviewComments: async () => [],
        ...greenChecks(),
      } as never);
      const { writeFollowUpState } = await import("../src/followup.ts");
      const { followUpStatePath } = await import("../src/claim.ts");
      await writeFollowUpState(followUpStatePath(home, OWNER, REPO, 12), {
        prNumber: 127,
        round: 1,
        lastHeadSha: HEAD,
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [{ id: 95, sha: HEAD }],
        updatedAt: "2026-05-23T00:00:00Z",
      });
      expect(
        await needsFollowUp({
          api,
          owner: OWNER,
          repo: REPO,
          pr: pr as never,
          issueNumber: 12,
          botUsername: BOT,
          home,
        })
      ).toBe(false);
    });

    // Fork PR: a suggestion alone gains no worker session.
    await withDirs(async (home, workdir) => {
      const forkRepo = makeRepo({ full_name: "alice/demo" });
      const forkPr = makePR({
        number: 127,
        title: "Fix the thing",
        body: "Fixes #12",
        user: makeUser({ login: "alice" }),
        html_url: `https://github.com/${OWNER}/${REPO}/pull/127`,
        head: {
          label: "alice:jumi/issue-12-fix-the-thing",
          ref: "jumi/issue-12-fix-the-thing",
          sha: HEAD,
          repo: forkRepo,
          repo_id: forkRepo.id,
        },
      } as never);
      const body = `${MARKER}\n### Jumi review\n\nReviewed commit: \`${HEAD}\`\n\n${SUGGESTION_LINE}\n\n<!-- jumi-check: success; 1 suggestion -->`;
      const api = makeIssueApi({
        capabilities: GITHUB_CAPS,
        getIssue: async () => makeIssue(),
        listOpenPulls: async () => [forkPr as never],
        getPR: async () => forkPr as never,
        getRepo: async () => makeRepo(),
        getRepoFile: async () => ({ found: false }),
        listIssueComments: async () => [],
        listPullReviews: async () => [
          {
            id: 96,
            body,
            user: makeUser({ login: BOT }),
            state: "commented",
            commit_id: HEAD,
            submitted_at: "2026-01-01T00:00:00Z",
          } as never,
        ],
        listPullReviewComments: async () => [],
        ...greenChecks(),
      } as never);
      let sessions = 0;
      const result = await implementFollowUp({
        api,
        job: makeIssueJob({
          mode: "follow-up",
          prNumber: 127,
          headSha: HEAD,
          trigger: { event: "review-suggestions", sender: "jumi" },
        }),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: BOT,
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: greenGitRunner(HEAD) as never,
        openCodeRunner: (async (opts: unknown) => {
          if (opts && typeof opts === "object" && "prompt" in (opts as Record<string, unknown>)) {
            return { status: "ok" };
          }
          sessions++;
          return { status: "ok" };
        }) as never,
        logger: () => undefined,
      });
      expect(sessions).toBe(0);
      expect(result.status).toBe("skipped");
    });
  });
});
