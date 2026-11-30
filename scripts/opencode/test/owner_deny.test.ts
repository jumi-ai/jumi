import { describe, expect, test } from "bun:test";
import { implementConflict } from "../src/conflict.ts";
import { implementFollowUp } from "../src/followup.ts";
import { implementIssue } from "../src/implement.ts";
import {
  invalidHeadOwnerSettingsFailure,
  isOwnerDenied,
  loadOwnerState,
  ownerDenialLogReason,
  ownerDenialReason,
} from "../src/owner_denial.ts";
import type { CheckPayload } from "../src/ports.ts";
import { reviewPullRequest } from "../src/review.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { emptyCiMethods, makeComment, makeFile, makeIssue, makeIssueJob, makePR, makeRepo } from "./fixtures.ts";
import { withDirs, withWorkspace } from "./harness/temp.ts";

function chain() {
  return [
    { name: "grok", type: "opencode" as const, model: "xai/grok-4.6" },
    { name: "opus", type: "claude" as const, model: "claude-opus-5" },
  ];
}

type OwnerMode = "invalid" | "unreadable" | "missing-required" | "missing" | "valid";

function notFoundError(): Error {
  return new Error("Gitea API GET https://example/api → 404: not found");
}

function ownerFileFor(mode: OwnerMode, text?: string): { found: boolean; content?: string } | { throw: Error } {
  if (mode === "unreadable") return { throw: new Error("Gitea API GET https://example/api → 500: boom") };
  if (mode === "missing-required") return { found: false };
  if (mode === "invalid") return { found: true, content: text ?? "bad-key: 1\n" };
  return { found: true, content: text ?? "automerge: true\n" };
}

function reviewApiForOwner(
  mode: OwnerMode,
  opts?: { ownerText?: string; repoText?: string; statuses?: Array<{ state: string; description?: string }> }
) {
  const statuses = opts?.statuses ?? [];
  const fake = makeReviewApi({
    getPRFiles: async () => [makeFile()],
    createCommitStatus: async (_o: string, _r: string, _sha: string, status: CheckPayload) => {
      statuses.push({ state: status.state, description: status.description });
      return status;
    },
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" as const }],
    getRepo: async (o: string, r: string) => {
      if (r === ".jumi") throw notFoundError();
      if (r === "jumi-config") {
        if (mode === "missing") throw notFoundError();
        return { ...makeRepo(), name: "jumi-config", full_name: `${o}/jumi-config`, default_branch: "main" };
      }
      return { ...makeRepo(), default_branch: "main" };
    },
    getRepoFile: async (o: string, r: string) => {
      if (r === ".jumi") throw notFoundError();
      if (r === "jumi-config") {
        if (mode === "missing") throw notFoundError();
        const res = ownerFileFor(mode, opts?.ownerText);
        if ("throw" in res) throw res.throw;
        return res;
      }
      if (opts?.repoText !== undefined) return { found: true, content: opts.repoText };
      return { found: true, content: "automerge: true\n" };
    },
  });
  return { api: fake, statuses };
}

describe("owner states", () => {
  test("invalid, unreadable, missing-required deny; missing and valid allow", async () => {
    const api = (mode: OwnerMode) =>
      ({
        getRepo: async (_o: string, r: string) => {
          if (r === ".jumi") throw notFoundError();
          if (r === "jumi-config") {
            if (mode === "missing") throw notFoundError();
            return { default_branch: "main" };
          }
          return { default_branch: "main" };
        },
        getRepoFile: async (_o: string, r: string) => {
          if (r === ".jumi") throw notFoundError();
          if (r === "jumi-config") {
            const res = ownerFileFor(mode);
            if ("throw" in res) throw res.throw;
            return res;
          }
          return { found: false };
        },
      }) as never;
    expect(isOwnerDenied(await loadOwnerState(api("invalid"), "o"))).toBe(true);
    expect(isOwnerDenied(await loadOwnerState(api("unreadable"), "o"))).toBe(true);
    expect(isOwnerDenied(await loadOwnerState(api("missing-required"), "o", undefined, ["o"]))).toBe(true);
    expect(isOwnerDenied(await loadOwnerState(api("missing-required"), "o"))).toBe(false);
    expect(isOwnerDenied(await loadOwnerState(api("missing"), "o"))).toBe(false);
    expect(isOwnerDenied(await loadOwnerState(api("valid"), "o"))).toBe(false);
    expect(ownerDenialReason("o", { state: "invalid", error: "boom" })).toContain("o/.jumi/.jumi.yml");
    expect(ownerDenialReason("o", { state: "invalid", error: "boom" })).not.toContain("boom");
    expect(ownerDenialLogReason("o", { state: "invalid", error: "boom" })).toContain("boom");
    expect(ownerDenialReason("o", { state: "unreadable", error: "x" })).toContain("could not be read");
    expect(ownerDenialReason("o", { state: "unreadable", error: "x" })).not.toContain(": x");
    expect(ownerDenialLogReason("o", { state: "unreadable", error: "x" })).toContain("x");
    expect(ownerDenialReason("o", { state: "missing-required" })).toContain("could not be read");
  });
  test("repo-only key in owner file is invalid and names the key", async () => {
    const api = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async () => ({ found: true, content: "setup:\n  run: echo hi\n" }),
    } as never;
    const load = await loadOwnerState(api, "o");
    expect(load.state).toBe("invalid");
    if (load.state === "invalid") expect(load.error).toContain("setup");
  });
});

describe("review owner denial", () => {
  for (const mode of ["invalid", "unreadable", "missing-required"] as const) {
    test(`review denies on ${mode}`, async () => {
      await withWorkspace(async (workspace) => {
        let ran = 0;
        const statuses: Array<{ state: string; description?: string }> = [];
        const { api } = reviewApiForOwner(mode, {
          statuses,
          ownerText: mode === "invalid" ? "bad-key: 1\n" : undefined,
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
          ...(mode === "missing-required" ? { configRequiredOwners: ["o"] } : {}),
          openCodeRunner: async () => {
            ran++;
            return { status: "ok" };
          },
        } as never);
        expect(ran).toBe(0);
        expect(result.status).toBe("skipped");
        expect(result.reason ?? "").toContain("o/.jumi/.jumi.yml");
        if (mode === "invalid") expect(result.reason ?? "").not.toContain("bad-key");
        else expect(result.reason ?? "").toContain("could not be read");
        const last = statuses.at(-1);
        expect(last?.state).toBe("failure");
        expect(last?.description ?? "").toContain("o/.jumi/.jumi.yml");
      });
    });
  }
  test("valid repo file does not rescue an invalid owner", async () => {
    await withWorkspace(async (workspace) => {
      let ran = 0;
      const statuses: Array<{ state: string; description?: string }> = [];
      const { api } = reviewApiForOwner("invalid", { statuses, repoText: "automerge: true\n" });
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
      expect(result.reason ?? "").toContain("o/.jumi/.jumi.yml");
    });
  });
  test("denial holds with absent and empty chain", async () => {
    for (const ch of [undefined, []] as const) {
      await withWorkspace(async (workspace) => {
        let ran = 0;
        const { api } = reviewApiForOwner("invalid", {});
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
          ...(ch === undefined ? {} : { chain: ch as never }),
          openCodeRunner: async () => {
            ran++;
            return { status: "ok" };
          },
        } as never);
        expect(ran).toBe(0);
        expect(result.reason ?? "").toContain("o/.jumi/.jumi.yml");
      });
    }
  });
  test("jumi-config head adding setup fails and head is not policy", async () => {
    const logs: string[] = [];
    const failure = await invalidHeadOwnerSettingsFailure({
      api: {
        getPRFiles: async () => [{ filename: ".jumi.yml" }],
        getRepoFile: async () => ({ found: true, content: "setup:\n  run: echo hi\n" }),
      },
      owner: "o",
      repo: "jumi-config",
      prNumber: 7,
      headSha: "headsha",
      log: (message: string) => logs.push(message),
    });
    expect(failure ?? "").toContain("o/.jumi/.jumi.yml");
    expect(failure ?? "").not.toContain("setup");
    expect(logs.join("\n")).toContain("setup");
  });
  test("jumi-config head deleting the file denies for a required owner", async () => {
    const failure = await invalidHeadOwnerSettingsFailure({
      api: {
        getRepoFile: async () => ({ found: false }),
      },
      owner: "o",
      repo: "jumi-config",
      prNumber: 7,
      headSha: "headsha",
      changedFiles: [{ filename: ".jumi.yml" }],
      log: () => undefined,
      requiredOwners: ["o"],
    });
    expect(failure ?? "").toContain("o/.jumi/.jumi.yml");
    expect(failure ?? "").toContain("could not be read");
  });
  test("jumi-config head deleting the file allows a non-required owner", async () => {
    const failure = await invalidHeadOwnerSettingsFailure({
      api: {
        getRepoFile: async () => ({ found: false }),
      },
      owner: "o",
      repo: "jumi-config",
      prNumber: 7,
      headSha: "headsha",
      changedFiles: [{ filename: ".jumi.yml" }],
      log: () => undefined,
    });
    expect(failure).toBeUndefined();
  });
  test("jumi-config head without text denies as unreadable", async () => {
    const logs: string[] = [];
    const failure = await invalidHeadOwnerSettingsFailure({
      api: {
        getRepoFile: async () => ({ found: true }),
      },
      owner: "o",
      repo: "jumi-config",
      prNumber: 7,
      headSha: "headsha",
      changedFiles: [{ filename: ".jumi.yml" }],
      log: (message: string) => logs.push(message),
    });
    expect(failure ?? "").toContain("o/.jumi/.jumi.yml");
    expect(failure ?? "").toContain("could not be read");
  });
  test.each([
    ["empty", ""],
    ["whitespace-only", "  \n \t\n"],
  ])("jumi-config head with %s content denies as unreadable", async (_label, content) => {
    const failure = await invalidHeadOwnerSettingsFailure({
      api: {
        getRepoFile: async () => ({ found: true, content }),
      },
      owner: "o",
      repo: "jumi-config",
      prNumber: 7,
      headSha: "headsha",
      changedFiles: [{ filename: ".jumi.yml" }],
      log: () => undefined,
    });
    expect(failure ?? "").toContain("o/.jumi/.jumi.yml");
    expect(failure ?? "").toContain("could not be read");
  });
  test.each([
    ["empty", ""],
    ["whitespace-only", "  \n \t\n"],
  ])("owner file with %s content loads as unreadable", async (_label, content) => {
    const load = await loadOwnerState(
      {
        getRepo: async () => ({ default_branch: "main" }),
        getRepoFile: async () => ({ found: true, content }),
      } as never,
      "o"
    );
    expect(load.state).toBe("unreadable");
    expect(isOwnerDenied(load)).toBe(true);
  });
  test("missing owner for non-required owner changes nothing", async () => {
    const load = await loadOwnerState(
      {
        getRepo: async () => {
          throw notFoundError();
        },
        getRepoFile: async () => ({ found: false }),
      } as never,
      "o"
    );
    expect(load.state).toBe("missing");
    expect(isOwnerDenied(load)).toBe(false);
  });
});

function workerApiForOwner(mode: OwnerMode, opts?: { ownerText?: string }) {
  const sticky = new Map<number, { id: number; body: string }>();
  let nextId = 1;
  const api = {
    getRepo: async (_o: string, r: string) => {
      if (r === ".jumi") throw notFoundError();
      if (r === "jumi-config") {
        if (mode === "missing") throw notFoundError();
        return makeRepo({ name: "jumi-config", default_branch: "main" });
      }
      return makeRepo();
    },
    getRepoFile: async (_o: string, r: string) => {
      if (r === ".jumi") throw notFoundError();
      if (r === "jumi-config") {
        const res = ownerFileFor(mode, opts?.ownerText);
        if ("throw" in res) throw res.throw;
        return res;
      }
      return { found: true, content: "automerge: true\n" };
    },
    getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
    getIssue: async () => makeIssue({ number: 12 }),
    getPR: async (_o: string, _r: string, n: number) => makePR({ number: n }),
    listOpenPulls: async () => [],
    createPullRequest: async () => makePR({ number: 3 }),
    closePullRequest: async (_o: string, _r: string, n: number) => makePR({ number: n, state: "closed" }),
    updatePullRequestBody: async (_o: string, _r: string, n: number, body: string) => makePR({ number: n, body }),
    findStickyIssueComment: async () => {
      const found = sticky.get(12);
      return found ? { id: found.id, body: found.body } : undefined;
    },
    createIssueComment: async (_o: string, _r: string, _i: number, body: string) => {
      const id = nextId++;
      sticky.set(12, { id, body });
      return makeComment({ body, id });
    },
    updateIssueComment: async (_o: string, _r: string, _i: number, body: string) => {
      const existing = sticky.get(12);
      const id = existing?.id ?? nextId++;
      sticky.set(12, { id, body });
      return makeComment({ body, id });
    },
    listIssueComments: async () => [],
    listPullReviewComments: async () => [],
    listPullReviews: async () => [],
    ...emptyCiMethods(),
  };
  return { api: api as never, sticky };
}

describe("worker owner denial", () => {
  for (const mode of ["invalid", "unreadable", "missing-required"] as const) {
    test(`implement denies on ${mode}: no runner, one note, retry keeps one note`, async () => {
      await withDirs(async (home, workdir) => {
        const { api, sticky } = workerApiForOwner(mode, { ownerText: mode === "invalid" ? "bad-key: 1\n" : undefined });
        let ran = 0;
        const runOpts = {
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
          ...(mode === "missing-required" ? { configRequiredOwners: ["o"] } : {}),
          openCodeRunner: async () => {
            ran++;
            throw new Error("runner should not run");
          },
        } as never;
        const first = await implementIssue(runOpts);
        expect(ran).toBe(0);
        expect((first as { reason?: string }).reason ?? "").toContain("o/.jumi/.jumi.yml");
        const second = await implementIssue(runOpts);
        expect(ran).toBe(0);
        expect((second as { reason?: string }).reason ?? "").toContain("o/.jumi/.jumi.yml");
        expect([...sticky.values()].length).toBe(1);
        expect([...sticky.values()][0]?.body ?? "").toContain("o/.jumi/.jumi.yml");
      });
    });
    test(`follow-up denies on ${mode}`, async () => {
      await withDirs(async (home, workdir) => {
        const { api } = workerApiForOwner(mode, { ownerText: mode === "invalid" ? "bad-key: 1\n" : undefined });
        let ran = 0;
        const result = await implementFollowUp({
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
          ...(mode === "missing-required" ? { configRequiredOwners: ["o"] } : {}),
          openCodeRunner: async () => {
            ran++;
            throw new Error("runner should not run");
          },
        } as never);
        expect(ran).toBe(0);
        expect((result as { reason?: string }).reason ?? "").toContain("o/.jumi/.jumi.yml");
      });
    });
    test(`conflict denies on ${mode}`, async () => {
      await withDirs(async (home, workdir) => {
        const { api } = workerApiForOwner(mode, { ownerText: mode === "invalid" ? "bad-key: 1\n" : undefined });
        let ran = 0;
        const result = await implementConflict({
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
          ...(mode === "missing-required" ? { configRequiredOwners: ["o"] } : {}),
          openCodeRunner: async () => {
            ran++;
            throw new Error("runner should not run");
          },
        } as never);
        expect(ran).toBe(0);
        expect((result as { reason?: string }).reason ?? "").toContain("o/.jumi/.jumi.yml");
      });
    });
  }
});
