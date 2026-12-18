import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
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
import { isMissingRequiredOwner, ownerPolicyFromConfig, ownerPolicyFromEnv } from "../src/owner_required_gate.ts";
import type { CheckPayload } from "../src/ports.ts";
import { reviewPullRequest } from "../src/review.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { emptyCiMethods, makeComment, makeFile, makeIssue, makeIssueJob, makePR, makeRepo } from "./fixtures.ts";
import { frozenGit } from "./harness/git.ts";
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
    getRepoFile: async (_o: string, r: string) => {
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

describe("allowlisted owner without an owner file", () => {
  const missingApi = () =>
    ({
      getRepo: async () => {
        throw notFoundError();
      },
      getRepoFile: async () => ({ found: false }),
    }) as never;
  const allowlist = { allowedOrgs: ["o"], allowedRepos: [] as string[] };
  const otherAllowlist = { allowedOrgs: ["other"], allowedRepos: [] as string[] };

  test("worker denial defers a recognized GitHub rate limit only when asked", async () => {
    const { resolveOwnerWorkerDenial } = await import("../src/owner_denial.ts");
    const limit = new Error("GitHub API GET /repos/o/.jumi → 403: API rate limit exceeded");
    (limit as unknown as { githubRateLimit: unknown }).githubRateLimit = {
      status: 403,
      isRateLimit: true,
      remaining: "0",
      resetAtMs: Date.now() + 60_000,
      retryAfterMs: 1_000,
    };
    const api = {
      getRepo: async () => {
        throw limit;
      },
      getRepoFile: async () => ({ found: false }),
    } as never;
    // Default worker denial never throws: the limit reads as unreadable.
    expect(await resolveOwnerWorkerDenial(api, "o", () => undefined, [])).toContain("could not be read");
    // Deferring callers rethrow so they can take the rate-limit wait.
    await expect(
      resolveOwnerWorkerDenial(api, "o", () => undefined, [], undefined, { deferGithubRateLimit: true })
    ).rejects.toThrow(/rate limit/);
  });

  test("missing file changes nothing for an allowlisted-but-not-env-listed owner", async () => {
    // Counterexample (#1123): allowlisted (including `*`) without an env
    // listing is not required, so a missing file changes nothing.
    const load = await loadOwnerState(missingApi(), "o", undefined, [], { ownerPolicy: allowlist });
    expect(load.state).toBe("missing");
    expect(isOwnerDenied(load)).toBe(false);
    expect(isMissingRequiredOwner("o", [], { ownerPolicy: allowlist })).toBe(false);
    const star = await loadOwnerState(missingApi(), "o", undefined, [], {
      ownerPolicy: { allowedOrgs: ["*"], allowedRepos: [] as string[] },
    });
    expect(star.state).toBe("missing");
    expect(isOwnerDenied(star)).toBe(false);
    // Fail-closed as shipped: invalid or unreadable still denies for the
    // same non-listed owner, allowlist or not.
    const invalidApi = () =>
      ({
        getRepo: async () => ({ default_branch: "main" }),
        getRepoFile: async () => ({ found: true, content: "bad-key: 1\n" }),
      }) as never;
    const invalid = await loadOwnerState(invalidApi(), "o", undefined, [], { ownerPolicy: allowlist });
    expect(invalid.state).toBe("invalid");
    expect(isOwnerDenied(invalid)).toBe(true);
    const unreadableApi = () =>
      ({
        getRepo: async () => ({ default_branch: "main" }),
        getRepoFile: async () => {
          throw new Error("Gitea API GET https://example/api \u2192 500: boom");
        },
      }) as never;
    const unreadable = await loadOwnerState(unreadableApi(), "o", undefined, [], { ownerPolicy: allowlist });
    expect(unreadable.state).toBe("unreadable");
    expect(isOwnerDenied(unreadable)).toBe(true);
  });
  test("missing file denies when the env list names the owner, allowlist or not", async () => {
    const load = await loadOwnerState(missingApi(), "o", undefined, ["o"], { ownerPolicy: allowlist });
    expect(load.state).toBe("missing-required");
    expect(isOwnerDenied(load)).toBe(true);
    expect(isMissingRequiredOwner("o", ["o"], { ownerPolicy: otherAllowlist })).toBe(true);
    const other = await loadOwnerState(missingApi(), "o", undefined, ["o"], { ownerPolicy: otherAllowlist });
    expect(other.state).toBe("missing-required");
  });
  test("explicit ownerRequired wins over the required-owners list", async () => {
    expect(isMissingRequiredOwner("o", [], { ownerRequired: true, ownerPolicy: otherAllowlist })).toBe(true);
    expect(isMissingRequiredOwner("o", ["o"], { ownerRequired: false, ownerPolicy: allowlist })).toBe(false);
    const denied = await loadOwnerState(missingApi(), "o", undefined, ["o"], { ownerRequired: false });
    expect(denied.state).toBe("missing");
    const required = await loadOwnerState(missingApi(), "o", undefined, [], { ownerRequired: true });
    expect(required.state).toBe("missing-required");
  });
  test("allowlist never wins over the required-owners list, mirroring the router gate", async () => {
    // Router precedence (`resolveOwnerGateRequired`): the env list decides;
    // a passed policy is ignored.
    expect(isMissingRequiredOwner("o", ["o"], { ownerPolicy: otherAllowlist })).toBe(true);
    expect(isMissingRequiredOwner("o", [], { ownerPolicy: allowlist })).toBe(false);
  });
  test("deployment allowlist from the environment never makes an owner required", async () => {
    const savedGithubOrgs = process.env.GITHUB_ALLOWED_ORGS;
    const savedGiteaOrgs = process.env.GITEA_ALLOWED_ORGS;
    const savedGithubRepos = process.env.GITHUB_ALLOWED_REPOS;
    const savedGiteaRepos = process.env.GITEA_ALLOWED_REPOS;
    const savedForge = process.env.FORGE;
    try {
      delete process.env.GITHUB_ALLOWED_ORGS;
      delete process.env.GITEA_ALLOWED_ORGS;
      delete process.env.GITHUB_ALLOWED_REPOS;
      delete process.env.GITEA_ALLOWED_REPOS;
      // GitHub has no default allowlist: nothing names the owner, so the
      // required-owners list decides and a missing file changes nothing.
      process.env.FORGE = "github";
      expect(ownerPolicyFromEnv()).toBeUndefined();
      const allowed = await loadOwnerState(missingApi(), "o", undefined, []);
      expect(allowed.state).toBe("missing");
      // Gitea (the default when FORGE is unset) serves kirmanak out of the
      // box, but serving never makes an owner required: without an env
      // listing a missing file changes nothing (#1123).
      delete process.env.FORGE;
      expect(ownerPolicyFromEnv()).toEqual({ allowedOrgs: ["kirmanak"], allowedRepos: [] });
      const defaultDenied = await loadOwnerState(missingApi(), "kirmanak", undefined, []);
      expect(defaultDenied.state).toBe("missing");
      expect(isOwnerDenied(defaultDenied)).toBe(false);
      const defaultOther = await loadOwnerState(missingApi(), "someone-else", undefined, []);
      expect(defaultOther.state).toBe("missing");
      process.env.GITEA_ALLOWED_ORGS = "o";
      expect(ownerPolicyFromEnv()).toEqual({ allowedOrgs: ["o"], allowedRepos: [] });
      const denied = await loadOwnerState(missingApi(), "o", undefined, []);
      expect(denied.state).toBe("missing");
      expect(isOwnerDenied(denied)).toBe(false);
      const other = await loadOwnerState(missingApi(), "someone-else", undefined, []);
      expect(other.state).toBe("missing");
      process.env.GITHUB_ALLOWED_REPOS = "o/r";
      const viaRepo = await loadOwnerState(missingApi(), "o", undefined, []);
      expect(viaRepo.state).toBe("missing");
      // The same setup with the owner in the env list still denies.
      const envDenied = await loadOwnerState(missingApi(), "o", undefined, ["o"]);
      expect(envDenied.state).toBe("missing-required");
      expect(isOwnerDenied(envDenied)).toBe(true);
    } finally {
      if (savedGithubOrgs === undefined) delete process.env.GITHUB_ALLOWED_ORGS;
      else process.env.GITHUB_ALLOWED_ORGS = savedGithubOrgs;
      if (savedGiteaOrgs === undefined) delete process.env.GITEA_ALLOWED_ORGS;
      else process.env.GITEA_ALLOWED_ORGS = savedGiteaOrgs;
      if (savedGithubRepos === undefined) delete process.env.GITHUB_ALLOWED_REPOS;
      else process.env.GITHUB_ALLOWED_REPOS = savedGithubRepos;
      if (savedGiteaRepos === undefined) delete process.env.GITEA_ALLOWED_REPOS;
      else process.env.GITEA_ALLOWED_REPOS = savedGiteaRepos;
      if (savedForge === undefined) delete process.env.FORGE;
      else process.env.FORGE = savedForge;
    }
  });
  test("ownerPolicyFromConfig mirrors the deployment allowlist and stays empty without one", () => {
    expect(ownerPolicyFromConfig({ allowedOrgs: ["o"], allowedRepos: [] })).toEqual({
      allowedOrgs: ["o"],
      allowedRepos: [],
    });
    expect(ownerPolicyFromConfig({ allowedOrgs: [], allowedRepos: [] })).toBeUndefined();
    expect(ownerPolicyFromConfig(undefined)).toBeUndefined();
  });
  test("implement denies a missing file for an env-listed owner: no runner, one note", async () => {
    await withDirs(async (home, workdir) => {
      const { api, sticky } = workerApiForOwner("missing");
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
        configRequiredOwners: ["o"],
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
    });
  });
  test("implement allows a missing file for an allowlisted-but-not-env-listed owner", async () => {
    const { resolveOwnerWorkerDenial } = await import("../src/owner_denial.ts");
    const denied = await resolveOwnerWorkerDenial(missingApi(), "o", () => undefined, [], {
      ownerPolicy: allowlist,
    });
    expect(denied).toBeUndefined();
    const deniedOther = await resolveOwnerWorkerDenial(missingApi(), "o", () => undefined, [], {
      ownerPolicy: otherAllowlist,
    });
    expect(deniedOther).toBeUndefined();
  });
  test("follow-up and conflict allow a missing file for an allowlisted-but-not-env-listed owner", async () => {
    // Same shared worker denial backs implement, follow-up and conflict:
    // allowlisted-but-not-env-listed means missing changes nothing on every
    // worker path, while the env listing still denies (#1123 counterexample).
    const { resolveOwnerWorkerDenial } = await import("../src/owner_denial.ts");
    for (const policy of [allowlist, otherAllowlist]) {
      expect(
        await resolveOwnerWorkerDenial(missingApi(), "o", () => undefined, [], { ownerPolicy: policy })
      ).toBeUndefined();
      expect(
        await resolveOwnerWorkerDenial(missingApi(), "o", () => undefined, [], { ownerPolicy: policy })
      ).toBeUndefined();
    }
    expect(
      await resolveOwnerWorkerDenial(missingApi(), "o", () => undefined, ["o"], { ownerPolicy: allowlist })
    ).toContain("o/.jumi/.jumi.yml");
  });
  test("implement allows a default-allowlisted owner with no env listing: no denial", async () => {
    // Gitea deployments serve kirmanak out of the box (loadForgeBind
    // default), but serving never makes an owner required: a queued worker
    // with no env listing must run as if owner files did not exist (#1123).
    const saved = {
      githubOrgs: process.env.GITHUB_ALLOWED_ORGS,
      giteaOrgs: process.env.GITEA_ALLOWED_ORGS,
      githubRepos: process.env.GITHUB_ALLOWED_REPOS,
      giteaRepos: process.env.GITEA_ALLOWED_REPOS,
      forge: process.env.FORGE,
    };
    try {
      delete process.env.GITHUB_ALLOWED_ORGS;
      delete process.env.GITEA_ALLOWED_ORGS;
      delete process.env.GITHUB_ALLOWED_REPOS;
      delete process.env.GITEA_ALLOWED_REPOS;
      delete process.env.FORGE;
      const { resolveOwnerWorkerDenial } = await import("../src/owner_denial.ts");
      // Default Gitea allowlist (kirmanak) never requires: missing changes nothing.
      expect(await resolveOwnerWorkerDenial(missingApi(), "kirmanak", () => undefined, [])).toBeUndefined();
      expect((await loadOwnerState(missingApi(), "kirmanak", undefined, [])).state).toBe("missing");
      // Same for an explicitly allowlisted owner.
      process.env.GITEA_ALLOWED_ORGS = "o";
      expect(await resolveOwnerWorkerDenial(missingApi(), "o", () => undefined, [])).toBeUndefined();
      // With the env listing, the same missing file denies.
      expect(await resolveOwnerWorkerDenial(missingApi(), "o", () => undefined, ["o"])).toContain("o/.jumi/.jumi.yml");
    } finally {
      if (saved.githubOrgs === undefined) delete process.env.GITHUB_ALLOWED_ORGS;
      else process.env.GITHUB_ALLOWED_ORGS = saved.githubOrgs;
      if (saved.giteaOrgs === undefined) delete process.env.GITEA_ALLOWED_ORGS;
      else process.env.GITEA_ALLOWED_ORGS = saved.giteaOrgs;
      if (saved.githubRepos === undefined) delete process.env.GITHUB_ALLOWED_REPOS;
      else process.env.GITHUB_ALLOWED_REPOS = saved.githubRepos;
      if (saved.giteaRepos === undefined) delete process.env.GITEA_ALLOWED_REPOS;
      else process.env.GITEA_ALLOWED_REPOS = saved.giteaRepos;
      if (saved.forge === undefined) delete process.env.FORGE;
      else process.env.FORGE = saved.forge;
    }
  });
  test("review denies a missing file for an env-listed owner", async () => {
    await withWorkspace(async (workspace) => {
      let ran = 0;
      const statuses: Array<{ state: string; description?: string }> = [];
      const { api } = reviewApiForOwner("missing", { statuses });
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
        configRequiredOwners: ["o"],
        openCodeRunner: async () => {
          ran++;
          return { status: "ok" };
        },
      } as never);
      expect(ran).toBe(0);
      expect(result.status).toBe("skipped");
      expect(result.reason ?? "").toContain("o/.jumi/.jumi.yml");
    });
  });
  test("review allows a missing file for an allowlisted-but-not-env-listed owner", async () => {
    // Hermetic: an explicit empty required-owners list isolates this test
    // from `JUMI_CONFIG_REQUIRED_OWNERS` mutations in other test files
    // running in the same process (bun shares process.env across files).
    // No process.env touch here so this test never perturbs parallel files.
    // Frozen git: the bare temp workspace is not a checkout, so real git
    // calls resolve via a parent repo locally but throw outside one (CI
    // TMPDIR); the frozen runner keeps the post-run HEAD check
    // deterministic everywhere (same as the owner_deny_extra "after fix"
    // review test).
    await withWorkspace(async (workspace) => {
      let ran = 0;
      const statuses: Array<{ state: string; description?: string }> = [];
      const { api } = reviewApiForOwner("missing", { statuses });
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
        configRequiredOwners: [],
        ownerPolicy: allowlist,
        // File-artifact path with a stubbed runner pins the legacy contract
        // (same as the review.test.ts harnesses).
        verdictContract: "legacy",
        gitRunner: frozenGit(),
        openCodeRunner: async () => {
          ran++;
          await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok" };
        },
      } as never);
      // Recovery means the review runs normally: the runner starts, the
      // review posts, and nothing carries the owner file text.
      expect(ran).toBe(1);
      expect(result.status).toBe("posted");
      expect(statuses.map((s) => s.state)).not.toContain("failure");
      expect(statuses.map((s) => s.description ?? "").join("\n")).not.toContain("o/.jumi/.jumi.yml");
      expect(result.reason ?? "").not.toContain("o/.jumi/.jumi.yml");
    });
  });
  test("follow-up denies a missing file for an env-listed owner: no runner", async () => {
    await withDirs(async (home, workdir) => {
      const { api } = workerApiForOwner("missing");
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
        configRequiredOwners: ["o"],
        openCodeRunner: async () => {
          ran++;
          throw new Error("runner should not run");
        },
      } as never);
      expect(ran).toBe(0);
      expect((result as { reason?: string }).reason ?? "").toContain("o/.jumi/.jumi.yml");
    });
  });
  test("conflict denies a missing file for an env-listed owner: no runner", async () => {
    await withDirs(async (home, workdir) => {
      const { api } = workerApiForOwner("missing");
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
        configRequiredOwners: ["o"],
        openCodeRunner: async () => {
          ran++;
          throw new Error("runner should not run");
        },
      } as never);
      expect(ran).toBe(0);
      expect((result as { reason?: string }).reason ?? "").toContain("o/.jumi/.jumi.yml");
    });
  });
  test("settings-repo head deleting the file denies an env-listed owner only", async () => {
    const logs: string[] = [];
    const failure = await invalidHeadOwnerSettingsFailure({
      api: {
        getPRFiles: async () => [{ filename: ".jumi.yml" }],
        getRepoFile: async () => ({ found: false }),
      },
      owner: "o",
      repo: "jumi-config",
      prNumber: 7,
      headSha: "headsha",
      log: (message: string) => logs.push(message),
      requiredOwners: ["o"],
      ownerPolicy: allowlist,
    });
    expect(failure ?? "").toContain("o/.jumi/.jumi.yml");
    const allowedAllowlisted = await invalidHeadOwnerSettingsFailure({
      api: {
        getPRFiles: async () => [{ filename: ".jumi.yml" }],
        getRepoFile: async () => ({ found: false }),
      },
      owner: "o",
      repo: "jumi-config",
      prNumber: 7,
      headSha: "headsha",
      log: () => undefined,
      requiredOwners: [],
      ownerPolicy: allowlist,
    });
    expect(allowedAllowlisted).toBeUndefined();
    const allowed = await invalidHeadOwnerSettingsFailure({
      api: {
        getPRFiles: async () => [{ filename: ".jumi.yml" }],
        getRepoFile: async () => ({ found: false }),
      },
      owner: "o",
      repo: "jumi-config",
      prNumber: 7,
      headSha: "headsha",
      log: () => undefined,
      requiredOwners: [],
      ownerPolicy: otherAllowlist,
    });
    expect(allowed).toBeUndefined();
  });
});
