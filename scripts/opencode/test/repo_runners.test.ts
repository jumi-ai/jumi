import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { implementIssue } from "../src/implement.ts";
import type { CheckPayload } from "../src/ports.ts";
import {
  applyRepoChain,
  invalidRepoSettingsReason,
  narrowChainForRepo,
  noAllowedRunnerReason,
  parseRepoSettingsText,
  resolveRepoChain,
  type SettingsSnapshot,
} from "../src/repo_settings.ts";
import { ownerUnreadableError } from "../src/repo_settings_owner.ts";
import { type ReviewApi, reviewPullRequest } from "../src/review.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { emptyCiMethods, makeBranch, makeComment, makeFile, makeIssue, makePR, makeRepo } from "./fixtures.ts";
import { withDirs, withWorkspace } from "./harness/temp.ts";

function chain() {
  return [
    { name: "grok", type: "opencode" as const, model: "xai/grok-4.6" },
    { name: "opus", type: "claude" as const, model: "claude-opus-5" },
  ];
}

/**
 * Owner-repo lookup reporting no `<owner>/.jumi` repo (404) while still
 * serving repository info: the owner file is missing, so these tests
 * exercise repo-only behavior without breaking repo-info reads.
 */
async function noOwnerRepo(_owner: string, repo: string) {
  if (repo === "jumi-config" || repo === ".jumi") {
    throw new Error("Gitea API GET https://example.invalid/api/v1/repos/o/.jumi → 404: not found");
  }
  return makeRepo();
}

describe("allowed_runners parsing", () => {
  test("absent means unrestricted", () => {
    expect(parseRepoSettingsText("automerge: true\n")).toEqual({
      ok: true,
      settings: {
        automerge: true,
        automergeLabel: "automerge",
        noAutomergeLabel: "no-automerge",
        timeouts: {},
        allowedRunners: undefined,
        reviewExclude: [],
        followupOnSuggestions: true,
        blockingRisks: true,
        followupOnRisks: true,
        autoRerunFlakes: true,
        takeoverAuthors: [],
        ignoreConflictsAuthors: [],
        blockingQuestionAuthors: [],
        mode: "full",
        reviewDrafts: false,
        reviewBudget: {},
        strictBranchRefresh: false,
        reviewLast: false,
        reviewCarry: true,
        workerReviewRules: true,
        retitleAdoptedPrs: true,
      },
    });
  });

  test("list parses, trims, and dedupes", () => {
    expect(parseRepoSettingsText("allowed_runners: [grok, opus, grok]\n")).toEqual({
      ok: true,
      settings: {
        automerge: false,
        automergeLabel: "automerge",
        noAutomergeLabel: "no-automerge",
        timeouts: {},
        allowedRunners: ["grok", "opus"],
        reviewExclude: [],
        followupOnSuggestions: true,
        blockingRisks: true,
        followupOnRisks: true,
        autoRerunFlakes: true,
        takeoverAuthors: [],
        ignoreConflictsAuthors: [],
        blockingQuestionAuthors: [],
        mode: "full",
        reviewDrafts: false,
        reviewBudget: {},
        strictBranchRefresh: false,
        reviewLast: false,
        reviewCarry: true,
        workerReviewRules: true,
        retitleAdoptedPrs: true,
      },
    });
  });

  test("empty list is invalid", () => {
    expect(parseRepoSettingsText("allowed_runners: []\n")).toEqual({
      ok: false,
      error:
        '"allowed_runners" is empty, so no runner could work on the repository; use mode: off or mode: review-only',
    });
  });

  test("blank or non-string entries are invalid", () => {
    for (const text of [
      "allowed_runners: [grok, '  ']\n",
      'allowed_runners: [""]\n',
      "allowed_runners: [grok, 42]\n",
    ]) {
      const parsed = parseRepoSettingsText(text);
      expect(parsed).toEqual({ ok: false, error: '"allowed_runners" must not contain blank entries' });
    }
  });

  test("wrong types are invalid", () => {
    for (const text of ["allowed_runners: grok\n", "allowed_runners: null\n"]) {
      const parsed = parseRepoSettingsText(text);
      expect(parsed).toEqual({ ok: false, error: `"allowed_runners" must be a list of runner names` });
    }
  });
});

describe("narrowChainForRepo", () => {
  test("undefined keeps the full chain in order", () => {
    const narrowed = narrowChainForRepo(chain(), undefined);
    expect(narrowed.chain.map((r) => r.name)).toEqual(["grok", "opus"]);
    expect(narrowed.unknownNames).toEqual([]);
  });

  test("names one of two keeps only that entry", () => {
    const logs: string[] = [];
    const narrowed = narrowChainForRepo(chain(), ["opus"], (m) => logs.push(m));
    expect(narrowed.chain.map((r) => r.name)).toEqual(["opus"]);
    expect(narrowed.unknownNames).toEqual([]);
    expect(logs).toEqual([]);
  });

  test("unknown names grant nothing and are logged", () => {
    const logs: string[] = [];
    const narrowed = narrowChainForRepo(chain(), ["opus", "nope"], (m) => logs.push(m));
    expect(narrowed.chain.map((r) => r.name)).toEqual(["opus"]);
    expect(narrowed.unknownNames).toEqual(["nope"]);
    expect(logs.join(" ")).toContain("nope");
  });

  test("only unknown names narrows to empty", () => {
    const narrowed = narrowChainForRepo(chain(), ["nope"], () => undefined);
    expect(narrowed.chain).toEqual([]);
    expect(narrowed.unknownNames).toEqual(["nope"]);
  });
});

describe("resolveRepoChain", () => {
  test("missing file is unrestricted", async () => {
    const res = await resolveRepoChain({
      api: { getRepo: noOwnerRepo, getRepoFile: async () => ({ found: false }) },
      owner: "o",
      repo: "r",
      defaultBranch: "main",
      chain: chain(),
      log: () => undefined,
    });
    expect(res.state).toBe("unrestricted");
  });

  test("invalid file fails closed", async () => {
    const res = await resolveRepoChain({
      api: {
        getRepo: noOwnerRepo,
        getRepoFile: async (_o: string, r: string) =>
          r === "jumi-config" || r === ".jumi"
            ? { found: true, content: "automerge: true\n" }
            : { found: true, content: "nope: 1\n" },
      },

      owner: "o",
      repo: "r",
      defaultBranch: "main",
      chain: chain(),
      log: () => undefined,
    });
    expect(res.state).toBe("invalid");
    if (res.state === "invalid") expect(res.reason).toContain(".jumi.yml is invalid");
  });

  test("empty match fails closed with the settings reason", async () => {
    const res = await resolveRepoChain({
      api: { getRepo: noOwnerRepo, getRepoFile: async () => ({ found: true, content: "allowed_runners: [nope]\n" }) },
      owner: "o",
      repo: "r",
      defaultBranch: "main",
      chain: chain(),
      log: () => undefined,
    });
    expect(res.state).toBe("empty");
    if (res.state === "empty") {
      expect(res.reason).toContain("repository settings left no eligible runner");
      expect(res.reason).toContain("o/r");
    }
  });

  test("unreadable throws so the caller can fail open", async () => {
    await expect(
      resolveRepoChain({
        api: {
          getRepo: noOwnerRepo,
          getRepoFile: async () => {
            throw new Error("GitHub API → 500");
          },
        },
        owner: "o",
        repo: "r",
        defaultBranch: "main",
        chain: chain(),
        log: () => undefined,
      })
    ).rejects.toThrow("500");
  });

  test("reason helpers name the cause", () => {
    expect(invalidRepoSettingsReason("boom")).toBe(".jumi.yml is invalid: boom");
    expect(noAllowedRunnerReason("o", "r", ["a"])).toContain("repository settings left no eligible runner for o/r");
  });
});

function repoRunnersApi(overrides: Partial<ReviewApi> = {}) {
  const statuses: Array<{ state: string; description?: string }> = [];
  const fake = makeReviewApi({
    getPRFiles: async () => [makeFile()],
    createCommitStatus: async (_o: string, _r: string, _sha: string, status: CheckPayload) => {
      statuses.push({ state: status.state, description: status.description });
      return status;
    },
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" as const }],
    ...overrides,
  });
  return { api: fake, statuses };
}

describe("review runner allow-list", () => {
  test("invalid default-branch file posts failure and runs no runner", async () => {
    await withWorkspace(async (workspace) => {
      let ran = 0;
      const { api, statuses } = repoRunnersApi({
        getRepoFile: async (_o: string, r: string) =>
          r === "jumi-config" || r === ".jumi"
            ? { found: true, content: "automerge: true\n" }
            : { found: true, content: "nope: 1\n" },
      });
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
        chain: chain() as never,
        openCodeRunner: async () => {
          ran++;
          return { status: "ok" };
        },
      } as never);
      expect(ran).toBe(0);
      expect(result.status).toBe("skipped");
      expect(result.reason).toContain(".jumi.yml is invalid");
      expect(statuses.at(-1)?.state).toBe("failure");
      expect(statuses.at(-1)?.description).toContain(".jumi.yml is invalid");
    });
  });

  test("allow-list matching nothing posts failure and runs no runner", async () => {
    await withWorkspace(async (workspace) => {
      let ran = 0;
      const { api, statuses } = repoRunnersApi({
        getRepo: noOwnerRepo,
        getRepoFile: async () => ({ found: true, content: "allowed_runners: [nope]\n" }),
      });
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
        chain: chain() as never,
        openCodeRunner: async () => {
          ran++;
          return { status: "ok" };
        },
      } as never);
      expect(ran).toBe(0);
      expect(result.reason).toContain("repository settings left no eligible runner");
      expect(statuses.at(-1)?.state).toBe("failure");
    });
  });

  test("allow-list naming one of two runs on that runner", async () => {
    await withWorkspace(async (workspace) => {
      const seen: string[] = [];
      const { api } = repoRunnersApi({
        getRepo: noOwnerRepo,
        getRepoFile: async () => ({ found: true, content: "allowed_runners: [opus]\n" }),
      });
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
        gitRunner: async (args: string[]) => {
          if (args[0] === "rev-parse") return "headsha";
          if (args[0] === "status") return "?? JUMI_REVIEW.md";
          if (args[0] === "ls-files") return "";
          if (args[0] === "checkout") return "";
          if (args[0] === "ls-tree") return "";
          throw new Error(`unexpected git ${args.join(" ")}`);
        },
        logger: () => undefined,
        chain: chain() as never,
        // File-artifact path: the stubbed runner never wires the structured adapter.
        verdictContract: "legacy",
        openCodeRunner: async (opts: { model: string; workdir: string }) => {
          seen.push(opts.model);
          await writeFile(join(opts.workdir, "JUMI_REVIEW.md"), "file.ts:1: 🟡 note\n<!-- jumi-check: failure -->");
          return { status: "ok" };
        },
      } as never);
      expect(result.status).toBe("posted");
      expect(seen).toEqual(["claude-opus-5"]);
    });
  });
});

describe("worker runner allow-list", () => {
  test("invalid file posts once and runs no runner", async () => {
    await withDirs(async (home, workdir) => {
      const comments: string[] = [];
      const api = {
        getRepo: async () => makeRepo(),
        getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
        getIssue: async () => makeIssue(),
        getPR: async (_o: string, _r: string, n: number) => makePR({ number: n }),
        listOpenPulls: async () => [],
        createPullRequest: async () => makePR({ number: 3 }),
        closePullRequest: async (_o: string, _r: string, n: number) => makePR({ number: n, state: "closed" }),
        updatePullRequestBody: async (_o: string, _r: string, n: number, body: string) => makePR({ number: n, body }),
        findStickyIssueComment: async () => undefined,
        createIssueComment: async (_o: string, _r: string, _i: number, body: string) => {
          comments.push(body);
          return makeComment({ body });
        },
        updateIssueComment: async (_o: string, _r: string, _i: number, body: string) => {
          comments.push(body);
          return makeComment({ body });
        },
        listIssueComments: async () => [],
        listPullReviewComments: async () => [],
        listPullReviews: async () => [],
        ...emptyCiMethods(),
        getRepoFile: async () => ({ found: true, content: "bad: 1\n" }),
      };
      let ran = 0;
      const { makeIssueJob } = await import("./fixtures.ts");
      const result = await implementIssue({
        api: api as never,
        job: makeIssueJob(),
        giteaUrl: "https://gitea.example",
        giteaToken: "t",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async () => {
          ran++;
          throw new Error("runner should not run");
        },
        logger: () => undefined,
        chain: chain() as never,
      });
      expect(ran).toBe(0);
      expect(result).toEqual({ status: "skipped", reason: expect.stringContaining(".jumi.yml is invalid") });
      expect(comments.some((c) => c.includes(".jumi.yml is invalid"))).toBe(true);
    });
  });

  test("empty allow-list posts once and runs no runner", async () => {
    await withDirs(async (home, workdir) => {
      const comments: string[] = [];
      const api = {
        getRepo: async () => makeRepo(),
        getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
        getIssue: async () => makeIssue(),
        getPR: async (_o: string, _r: string, n: number) => makePR({ number: n }),
        listOpenPulls: async () => [],
        findStickyIssueComment: async () => undefined,
        createIssueComment: async (_o: string, _r: string, _i: number, body: string) => {
          comments.push(body);
          return makeComment({ body });
        },
        updateIssueComment: async (_o: string, _r: string, _i: number, body: string) => {
          comments.push(body);
          return makeComment({ body });
        },
        listIssueComments: async () => [],
        listPullReviewComments: async () => [],
        listPullReviews: async () => [],
        ...emptyCiMethods(),
        getRepoFile: async () => ({ found: true, content: "allowed_runners: [nope]\n" }),
      };
      let ran = 0;
      const { makeIssueJob } = await import("./fixtures.ts");
      const result = await implementIssue({
        api: api as never,
        job: makeIssueJob(),
        giteaUrl: "https://gitea.example",
        giteaToken: "t",
        botUsername: "jumi",
        model: "openai/gpt-5.5",
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: async () => {
          throw new Error("git should not run");
        },
        openCodeRunner: async () => {
          ran++;
          throw new Error("runner should not run");
        },
        logger: () => undefined,
        chain: chain() as never,
      });
      expect(ran).toBe(0);
      expect(result).toEqual({
        status: "skipped",
        reason: expect.stringContaining("repository settings left no eligible runner"),
      });
      expect(comments.some((c) => c.includes("repository settings left no eligible runner"))).toBe(true);
    });
  });

  test("writer-only allow-list falls back to the writer family with a fallback line", async () => {
    const { MemoryProvenanceStore } = await import("../src/provenance.ts");
    const store = new MemoryProvenanceStore();
    const writer = { type: "claude", model: "claude-opus-5" };
    await store.confirmPublication({
      forge: "gitea",
      owner: "o",
      repo: "r",
      prNumber: 7,
      branch: "feature",
      headSha: "head1",
      contributors: [{ ...writer }],
      publisher: { ...writer },
      jobId: 1,
      jobKey: "k",
      delivery: "d",
      jobKind: "implement",
    });
    await withWorkspace(async (workspace) => {
      const statuses: Array<{ state: string; description?: string }> = [];
      const persisted: Array<{ kind: string; markdown?: string }> = [];
      let ran = 0;
      const { api } = repoRunnersApi({
        getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }),
        getRepo: noOwnerRepo,
        getRepoFile: async () => ({ found: true, content: "allowed_runners: [opus]\n" }),
        createCommitStatus: async (_o: string, _r: string, _s: string, status: CheckPayload) => {
          statuses.push(status);
          return status;
        },
      });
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
        gitRunner: async (args: string[]) => {
          if (args[0] === "rev-parse") return "head1";
          if (args[0] === "status") return "?? JUMI_REVIEW.md";
          if (args[0] === "ls-files") return "";
          if (args[0] === "checkout") return "";
          if (args[0] === "ls-tree") return "";
          throw new Error(`unexpected git ${args.join(" ")}`);
        },
        logger: () => undefined,
        chain: chain() as never,
        independentReview: {
          enabled: true,
          groups: {
            opus: [{ type: "claude", model: "claude-opus-5" }],
            grok: [{ type: "opencode", model: "xai/grok-4.6" }],
          },
        },
        provenance: store as never,
        forgeKind: "gitea",
        // File-artifact path: the stubbed runner never wires the structured adapter.
        verdictContract: "legacy",
        persistResult: async (value: { kind: string; markdown?: string }) => {
          persisted.push(value);
        },
        engine: async (opts: { model: string; type?: string }) => {
          ran++;
          await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
        },
      } as never);
      expect(ran).toBe(1);
      expect(result).toEqual({ status: "posted" });
      const markdown = persisted.find((p) => p.kind === "markdown")?.markdown ?? "";
      expect(markdown).toContain("Reviewer family also wrote this PR");
      expect(statuses.at(-1)?.state).toBe("success");
    });
  });
});

describe("applyRepoChain fail-closed ordering", () => {
  test("unreadable resolves fail-open without publishing", async () => {
    let published = 0;
    const applied = await applyRepoChain({
      api: {
        getRepo: noOwnerRepo,
        getRepoFile: async () => {
          throw new Error("GitHub API → 500");
        },
      },
      owner: "o",
      repo: "r",
      defaultBranch: "main",
      chain: chain(),
      log: () => undefined,
      publish: async () => {
        published++;
      },
    });
    expect(published).toBe(0);
    expect(applied.failedClosed).toBe(false);
    if (!applied.failedClosed) {
      expect(applied.narrowed).toBe(false);
      expect(applied.chain?.map((r) => r.name)).toEqual(["grok", "opus"]);
    }
  });

  test("empty chain stays silent without a preloaded snapshot but fails closed with one", async () => {
    // Legacy callers pass no `preloaded`: an empty chain returns before
    // any forge read and publishes nothing.
    let reads = 0;
    const silentPublished: string[] = [];
    const silent = await applyRepoChain({
      api: {
        getRepo: noOwnerRepo,
        getRepoFile: async () => {
          reads++;
          throw new Error("must not read");
        },
      },
      owner: "o",
      repo: "r",
      defaultBranch: "main",
      chain: [] as { name: string }[],
      log: () => undefined,
      publish: async (reason) => {
        silentPublished.push(reason);
      },
    });
    expect(reads).toBe(0);
    expect(silentPublished).toEqual([]);
    expect(silent).toEqual({ failedClosed: false, chain: [], narrowed: false });

    async function runEmpty(preloaded: SettingsSnapshot) {
      const published: string[] = [];
      const applied = await applyRepoChain({
        api: {
          getRepo: noOwnerRepo,
          getRepoFile: async () => {
            throw new Error("must not read");
          },
        },
        owner: "o",
        repo: "r",
        defaultBranch: "main",
        chain: [] as { name: string }[],
        log: () => undefined,
        preloaded,
        publish: async (reason) => {
          published.push(reason);
        },
      });
      return { applied, published };
    }

    const invalid = await runEmpty({ state: "loaded", load: { state: "invalid", error: "bad yaml" } });
    expect(invalid.published).toEqual([invalidRepoSettingsReason("bad yaml")]);
    expect(invalid.applied).toEqual({
      failedClosed: true,
      reason: invalidRepoSettingsReason("bad yaml"),
    });

    const parsed = parseRepoSettingsText("allowed_runners: [grok]\n");
    if (!parsed.ok) throw new Error(parsed.error);
    const allowed = await runEmpty({ state: "loaded", load: { state: "valid", ...parsed.settings } });
    expect(allowed.published).toEqual([noAllowedRunnerReason("o", "r", ["grok"])]);
    expect(allowed.applied.failedClosed).toBe(true);

    const missing = await runEmpty({ state: "loaded", load: { state: "missing" } });
    expect(missing.published).toEqual([]);
    expect(missing.applied).toEqual({ failedClosed: false, chain: [], narrowed: false });

    const unreadable = await runEmpty({ state: "threw", error: new Error("GitHub API → 500") });
    expect(unreadable.published).toEqual([]);
    expect(unreadable.applied).toEqual({ failedClosed: false, chain: [], narrowed: false });

    await expect(
      applyRepoChain({
        api: { getRepo: noOwnerRepo, getRepoFile: async () => ({ found: false as const }) },
        owner: "o",
        repo: "r",
        defaultBranch: "main",
        chain: [] as { name: string }[],
        log: () => undefined,
        preloaded: { state: "threw", error: ownerUnreadableError("owner file unreadable") },
        publish: async () => undefined,
      })
    ).rejects.toThrow("owner file unreadable");
  });

  test("publish failure propagates instead of continuing on the full chain", async () => {
    let published = 0;
    await expect(
      applyRepoChain({
        api: {
          getRepo: noOwnerRepo,
          getRepoFile: async (_o: string, r: string) =>
            r === "jumi-config" || r === ".jumi"
              ? { found: true, content: "automerge: true\n" }
              : { found: true, content: "nope: 1\n" },
        },

        owner: "o",
        repo: "r",
        defaultBranch: "main",
        chain: chain(),
        log: () => undefined,
        publish: async () => {
          published++;
          throw new Error("status store unavailable");
        },
      })
    ).rejects.toThrow("status store unavailable");
    expect(published).toBe(1);
  });

  test("review fail-closed status failure runs no runner", async () => {
    await withWorkspace(async (workspace) => {
      let ran = 0;
      const { api } = repoRunnersApi({
        getRepoFile: async (_o: string, r: string) =>
          r === "jumi-config" || r === ".jumi"
            ? { found: true, content: "automerge: true\n" }
            : { found: true, content: "nope: 1\n" },

        createCommitStatus: async () => {
          throw new Error("status store unavailable");
        },
      });
      await expect(
        reviewPullRequest({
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
          chain: chain() as never,
          openCodeRunner: async () => {
            ran++;
            return { status: "ok" };
          },
        } as never)
      ).rejects.toThrow("status store unavailable");
      expect(ran).toBe(0);
    });
  });
});
