import { beforeEach, describe, expect, test } from "bun:test";
import type { OwnerFileApi, OwnerParse, OwnerSnapshot, ResolveOwnerOptions } from "../src/owner_settings.ts";
import {
  isOwnerRequired,
  isTransientOwnerError,
  loadOwnerSnapshot,
  loadSharedConfigRepoSnapshots,
  logOwnerSnapshot,
  normalizeRequiredOwners,
  OWNER_CONFIG_REPO,
  OWNER_DISALLOWED_KEYS,
  OWNER_REQUIRED_ENV,
  OWNER_SETTINGS_PATH,
  parseOwnerSettingsText,
  parseRequiredOwners,
  resetOwnerMissingLogForTests,
  resolveOwnerSnapshot,
} from "../src/owner_settings.ts";
import { buildFollowUpSnapshot } from "../src/pr_snapshot.ts";
import { parseRepoSettingsText } from "../src/repo_settings.ts";
import { MemorySkipLatchStore } from "../src/skip_latches.ts";
import { makeIssueJob, makePR } from "./fixtures.ts";

function notFoundError(): Error {
  const _types: {
    api?: OwnerFileApi;
    opts?: ResolveOwnerOptions;
    parse?: OwnerParse;
    snapshot?: OwnerSnapshot;
  } | null = null;
  void _types;
  return new Error("Gitea API GET https://example.test/api/v1/repos/o/jumi-config → 404: not found");
}

function serverError(status = 500): Error {
  return new Error(`Gitea API GET https://example.test/api/v1/repos/o/jumi-config → ${status}: boom`);
}

function transientError(): Error {
  return new Error("Gitea API GET https://example.test/api/v1/repos/o/jumi-config → 503: transient boom");
}

interface OwnerFake {
  api: {
    getRepo: (owner: string, repo: string) => Promise<{ default_branch?: string }>;
    getRepoFile: (
      owner: string,
      repo: string,
      path: string,
      ref: string
    ) => Promise<{ found: boolean; content?: string }>;
  };
  calls: { getRepo: unknown[][]; getRepoFile: unknown[][] };
}

function makeOwnerFake(opts: {
  defaultBranch?: string | undefined;
  repoError?: unknown;
  fileContent?: string | undefined;
  fileFound?: boolean;
  fileError?: unknown;
  fileErrors?: unknown[];
  noCapability?: boolean;
}): OwnerFake {
  const calls: OwnerFake["calls"] = { getRepo: [], getRepoFile: [] };
  let fileAttempts = 0;
  const api = {
    getRepo: async (owner: string, repo: string) => {
      calls.getRepo.push([owner, repo]);
      if (opts.repoError) throw opts.repoError;
      if (opts.defaultBranch === undefined) return {};
      return { default_branch: opts.defaultBranch };
    },
    getRepoFile: async (owner: string, repo: string, path: string, ref: string) => {
      calls.getRepoFile.push([owner, repo, path, ref]);
      if (opts.fileErrors && fileAttempts < opts.fileErrors.length) {
        const err = opts.fileErrors[fileAttempts++];
        if (err) throw err;
      } else if (opts.fileError) {
        throw opts.fileError;
      }
      if (opts.fileFound === false) return { found: false };
      if (opts.fileContent === undefined) return { found: true } as { found: boolean; content?: string };
      return { found: true, content: opts.fileContent };
    },
  };
  if (opts.noCapability) {
    return { api: {} as never, calls };
  }
  return { api, calls };
}

beforeEach(() => {
  resetOwnerMissingLogForTests();
});

describe("owner_settings parse", () => {
  test("owner constants describe the contract", () => {
    expect(OWNER_CONFIG_REPO).toBe("jumi-config");
    expect(OWNER_SETTINGS_PATH).toBe(".jumi.yml");
    expect(OWNER_REQUIRED_ENV).toBe("JUMI_CONFIG_REQUIRED_OWNERS");
    expect([...OWNER_DISALLOWED_KEYS].sort()).toEqual([
      "additional_trusted_senders",
      "conflict_regenerate",
      "review_exclude",
      "setup",
      "verify",
    ]);
    expect(isTransientOwnerError(new Error("boom → 503: transient"))).toBe(true);
    const logs: string[] = [];
    logOwnerSnapshot((line: string) => logs.push(line), "acme", { state: "missing" });
    expect(logs.some((line) => line.includes("owner_settings"))).toBe(true);
  });

  test("valid file with allowed keys parses", () => {
    const parsed = parseOwnerSettingsText("automerge: true\nmode: full\n");
    expect(parsed.ok).toBe(true);
  });

  test("parse error is invalid", () => {
    const parsed = parseOwnerSettingsText("automerge: [oops\n");
    expect(parsed.ok).toBe(false);
  });

  test.each([["setup"], ["verify"], ["conflict_regenerate"], ["review_exclude"], ["additional_trusted_senders"]])(
    "disallowed key %s is invalid and names the key",
    (key) => {
      const text = `${key}:\n  run: make foo\n`;
      const parsed = parseOwnerSettingsText(
        key === "review_exclude"
          ? `${key}:\n  - "**/a/**"\n`
          : key === "additional_trusted_senders"
            ? `${key}:\n  - alice\n`
            : text
      );
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain(key);
    }
  );

  test("unknown key is invalid", () => {
    const parsed = parseOwnerSettingsText("nope_not_a_key: true\n");
    expect(parsed.ok).toBe(false);
  });

  test("wrong type is invalid", () => {
    const parsed = parseOwnerSettingsText("automerge: not-a-boolean\n");
    expect(parsed.ok).toBe(false);
  });

  test("cross-field rule broken inside the file is invalid", () => {
    const parsed = parseOwnerSettingsText("automerge_label: same\nno_automerge_label: SAME\n");
    expect(parsed.ok).toBe(false);
  });
});

describe("owner_settings states", () => {
  test("missing repository is missing", async () => {
    const { api, calls } = makeOwnerFake({ repoError: notFoundError() });
    const snapshot = await loadOwnerSnapshot(api, "acme");
    expect(snapshot.state).toBe("missing");
    // Both candidates are probed in preference order before giving up.
    expect(calls.getRepo).toEqual([
      ["acme", ".jumi"],
      ["acme", OWNER_CONFIG_REPO],
    ]);
    expect(calls.getRepoFile).toHaveLength(0);
  });

  test("missing file is missing", async () => {
    const { api } = makeOwnerFake({ defaultBranch: "main", fileError: notFoundError() });
    const snapshot = await loadOwnerSnapshot(api, "acme");
    expect(snapshot.state).toBe("missing");
  });

  test("valid file is valid", async () => {
    const { api, calls } = makeOwnerFake({ defaultBranch: "main", fileContent: "automerge: true\n" });
    const snapshot = await loadOwnerSnapshot(api, "acme");
    expect(snapshot.state).toBe("valid");
    expect(calls.getRepo).toHaveLength(1);
    expect(calls.getRepoFile).toHaveLength(1);
    expect(calls.getRepo[0]).toEqual(["acme", ".jumi"]);
    expect(calls.getRepoFile[0]).toEqual(["acme", ".jumi", OWNER_SETTINGS_PATH, "main"]);
  });

  test("parse error is invalid", async () => {
    const { api } = makeOwnerFake({ defaultBranch: "main", fileContent: "automerge: [oops\n" });
    const snapshot = await loadOwnerSnapshot(api, "acme");
    expect(snapshot.state).toBe("invalid");
  });

  test("unknown key is invalid", async () => {
    const { api } = makeOwnerFake({ defaultBranch: "main", fileContent: "bogus_key: 1\n" });
    const snapshot = await loadOwnerSnapshot(api, "acme");
    expect(snapshot.state).toBe("invalid");
  });

  test("wrong type is invalid", async () => {
    const { api } = makeOwnerFake({ defaultBranch: "main", fileContent: "automerge: 42\n" });
    const snapshot = await loadOwnerSnapshot(api, "acme");
    expect(snapshot.state).toBe("invalid");
  });

  test.each([["setup"], ["verify"], ["conflict_regenerate"], ["review_exclude"], ["additional_trusted_senders"]])(
    "disallowed key %s is invalid and names the key",
    async (key) => {
      const content =
        key === "review_exclude"
          ? `${key}:\n  - "**/a/**"\n`
          : key === "additional_trusted_senders"
            ? `${key}:\n  - alice\n`
            : `${key}:\n  run: make foo\n`;
      const { api } = makeOwnerFake({ defaultBranch: "main", fileContent: content });
      const snapshot = await loadOwnerSnapshot(api, "acme");
      expect(snapshot.state).toBe("invalid");
      if (snapshot.state === "invalid") expect(snapshot.error).toContain(key);
    }
  );

  test("non-404 read error is unreadable", async () => {
    const { api } = makeOwnerFake({ defaultBranch: "main", fileError: serverError(500) });
    const snapshot = await loadOwnerSnapshot(api, "acme");
    expect(snapshot.state).toBe("unreadable");
  });

  test("success without content is unreadable", async () => {
    const { api } = makeOwnerFake({ defaultBranch: "main", fileContent: undefined });
    const snapshot = await loadOwnerSnapshot(api, "acme");
    expect(snapshot.state).toBe("unreadable");
  });

  test("clean file miss ({ found: false }) is missing", async () => {
    const { api } = makeOwnerFake({ defaultBranch: "main", fileFound: false, fileContent: "x" });
    const snapshot = await loadOwnerSnapshot(api, "acme");
    expect(snapshot.state).toBe("missing");
  });

  test("clean file miss for required owner is unreadable", async () => {
    const { api } = makeOwnerFake({ defaultBranch: "main", fileFound: false, fileContent: "x" });
    const snapshot = await loadOwnerSnapshot(api, "Acme", { requiredOwners: ["acme"] });
    expect(snapshot.state).toBe("unreadable");
  });

  test("unresolvable default branch is unreadable", async () => {
    const { api } = makeOwnerFake({ defaultBranch: undefined });
    const snapshot = await loadOwnerSnapshot(api, "acme");
    expect(snapshot.state).toBe("unreadable");
  });

  test("no file-read capability is unreadable", async () => {
    const snapshot = await loadOwnerSnapshot(undefined, "acme");
    expect(snapshot.state).toBe("unreadable");
    const snapshot2 = await loadOwnerSnapshot({} as never, "acme");
    expect(snapshot2.state).toBe("unreadable");
  });

  test("config repository default branch that is not main is used", async () => {
    const { api, calls } = makeOwnerFake({ defaultBranch: "trunk", fileContent: "automerge: true\n" });
    const snapshot = await loadOwnerSnapshot(api, "acme");
    expect(snapshot.state).toBe("valid");
    expect(calls.getRepoFile[0]?.[3]).toBe("trunk");
  });

  test("transient error succeeds on retry and repeats only the failed operation", async () => {
    const { api, calls } = makeOwnerFake({
      defaultBranch: "main",
      fileErrors: [transientError()],
      fileContent: "automerge: true\n",
    });
    const snapshot = await loadOwnerSnapshot(api, "acme");
    expect(snapshot.state).toBe("valid");
    expect(calls.getRepo).toHaveLength(1);
    expect(calls.getRepoFile).toHaveLength(2);
  });

  test("unreadable owner never becomes missing or valid", async () => {
    const { api } = makeOwnerFake({ defaultBranch: "main", fileError: serverError(500) });
    const snapshot = await loadOwnerSnapshot(api, "acme");
    expect(snapshot.state).toBe("unreadable");
    expect(snapshot.state).not.toBe("missing");
    expect(snapshot.state).not.toBe("valid");
  });
});

describe("required owners", () => {
  test("parses comma-separated logins case-insensitively, unset by default", () => {
    expect(parseRequiredOwners({})).toEqual([]);
    expect(parseRequiredOwners({ JUMI_CONFIG_REQUIRED_OWNERS: "" })).toEqual([]);
    expect(parseRequiredOwners({ JUMI_CONFIG_REQUIRED_OWNERS: "Acme, acme , Beta" })).toEqual(["acme", "beta"]);
  });

  test("missing for required owner is unreadable", async () => {
    const { api } = makeOwnerFake({ repoError: notFoundError() });
    const snapshot = await loadOwnerSnapshot(api, "Acme", { requiredOwners: ["acme"] });
    expect(snapshot.state).toBe("unreadable");
  });

  test("missing for required owner matches case-insensitively", async () => {
    const { api } = makeOwnerFake({ defaultBranch: "main", fileError: notFoundError() });
    const snapshot = await loadOwnerSnapshot(api, "ACME", { requiredOwners: new Set(["acme"]) });
    expect(snapshot.state).toBe("unreadable");
  });

  test("missing for non-required owner is missing and logged once per owner per process", async () => {
    const logs: string[] = [];
    const log = (message: string) => {
      logs.push(message);
    };
    const { api } = makeOwnerFake({ repoError: notFoundError() });
    const first = await loadOwnerSnapshot(api, "acme", { log });
    expect(first.state).toBe("missing");
    const second = await loadOwnerSnapshot(api, "acme", { log });
    expect(second.state).toBe("missing");
    const missingLogs = logs.filter((line) => line.includes("acme"));
    expect(missingLogs).toHaveLength(1);
  });

  test("isOwnerRequired is case-insensitive", () => {
    expect(isOwnerRequired("Acme", normalizeRequiredOwners(["ACME"]))).toBe(true);
    expect(isOwnerRequired("acme", undefined)).toBe(false);
  });
});

describe("owner read placement", () => {
  test("owner file is read from .jumi default branch even for a PR head decision", async () => {
    const { api, calls } = makeOwnerFake({ defaultBranch: "trunk", fileContent: "automerge: true\n" });
    const snapshot = await resolveOwnerSnapshot(api, "myorg", { log: () => undefined });
    expect(snapshot.state).toBe("valid");
    // Never the target repository's branch or PR head: always .jumi + its default branch.
    expect(calls.getRepo).toEqual([["myorg", ".jumi"]]);
    expect(calls.getRepoFile).toEqual([["myorg", ".jumi", ".jumi.yml", "trunk"]]);
  });

  test("jumi-config alias is used when the .jumi repository does not exist", async () => {
    const calls: OwnerFake["calls"] = { getRepo: [], getRepoFile: [] };
    const api = {
      getRepo: async (owner: string, repo: string) => {
        calls.getRepo.push([owner, repo]);
        if (repo === ".jumi") throw notFoundError();
        return { default_branch: "main" };
      },
      getRepoFile: async (owner: string, repo: string, path: string, ref: string) => {
        calls.getRepoFile.push([owner, repo, path, ref]);
        return { found: true, content: "automerge: true\n" };
      },
    };
    const snapshot = await loadOwnerSnapshot(api, "myorg");
    expect(snapshot.state).toBe("valid");
    expect(calls.getRepo).toEqual([
      ["myorg", ".jumi"],
      ["myorg", "jumi-config"],
    ]);
    expect(calls.getRepoFile).toEqual([["myorg", "jumi-config", ".jumi.yml", "main"]]);
  });

  test("one decision does at most one owner read", async () => {
    const { api, calls } = makeOwnerFake({ defaultBranch: "main", fileContent: "mode: full\n" });
    const snapshot = await resolveOwnerSnapshot(api, "myorg", { log: () => undefined });
    expect(calls.getRepo.length).toBeLessThanOrEqual(1);
    expect(calls.getRepoFile.length).toBeLessThanOrEqual(1);
    // Every consumer shares the result without re-reading.
    expect(snapshot.state).toBe("valid");
    expect(calls.getRepo).toHaveLength(1);
    expect(calls.getRepoFile).toHaveLength(1);
  });

  test("user-account owner uses the same path", async () => {
    const { api, calls } = makeOwnerFake({ defaultBranch: "main", fileContent: "mode: full\n" });
    const snapshot = await loadOwnerSnapshot(api, "octocat");
    expect(snapshot.state).toBe("valid");
    expect(calls.getRepo[0]).toEqual(["octocat", ".jumi"]);
  });

  test("jobs in jumi-config itself share one default-branch content", async () => {
    const content = "setup:\n  run: make setup\nmode: full\n";
    const calls: { getRepo: unknown[][]; getRepoFile: unknown[][] } = { getRepo: [], getRepoFile: [] };
    const api = {
      getRepo: async (owner: string, repo: string) => {
        calls.getRepo.push([owner, repo]);
        return { default_branch: "main" };
      },
      getRepoFile: async (owner: string, repo: string, path: string, ref: string) => {
        calls.getRepoFile.push([owner, repo, path, ref]);
        return { found: true, content };
      },
    };
    const shared = await loadSharedConfigRepoSnapshots(api, "acme", "main", {});
    expect(shared.ref).toBe("main");
    expect(shared.repoText).toBe(content);
    expect(shared.owner.state).toBe("invalid");
    if (shared.owner.state === "invalid") expect(shared.owner.error).toContain("setup");
    // Same content serves the repository decision: repo parse allows setup.
    const repoParsed = parseRepoSettingsText(shared.repoText as string);
    expect(repoParsed.ok).toBe(true);
    // Only one content read.
    expect(calls.getRepoFile).toHaveLength(1);
  });

  test("follow-up decision logs owner state next to settings and does at most two owner reads", async () => {
    const logs: string[] = [];
    const counts = { getRepo: 0, getRepoFileTarget: 0, getRepoFileOwner: 0 };
    const api = {
      getRepo: async (_owner: string, repo: string) => {
        counts.getRepo += 1;
        expect(repo === ".jumi" || repo === "jumi-config").toBe(true);

        return { default_branch: "main" };
      },
      getRepoFile: async (_owner: string, repo: string, _path: string, _ref: string) => {
        if (repo === ".jumi" || repo === "jumi-config") counts.getRepoFileOwner += 1;
        else counts.getRepoFileTarget += 1;
        if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: "mode: full\n" };
        return { found: false };
      },
      listIssueComments: async () => [],
      listPullReviews: async () => [],
      listPullReviewComments: async () => [],
      getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
      listCommitStatuses: async () => [],
      listCheckRuns: async () => [],
      listActionJobs: async () => [],
      getBranch: async () => ({ protected: false }),
      getPR: async () => makePR(),
      listPullCommits: async () => [],
      getPRFiles: async () => [],
    };
    const latches = new MemorySkipLatchStore();
    const job = makeIssueJob({ defaultBranch: "main" });
    const pr = makePR({ number: 127 }) as unknown as Parameters<typeof buildFollowUpSnapshot>[0]["pr"];
    const snapshot = await buildFollowUpSnapshot(
      {
        owner: "acme",
        repo: "demo",
        issueNumber: 12,
        pr,
        job,
        botUsername: "jumi",
        home: "/tmp/jumi-owner-test",
        defaultBranch: "main",
        deployment: {
          maxFollowupRounds: 3,
          maxConflictRounds: 3,
          blockingQuestionAuthors: [],
          followupIgnoreLogins: [],
          trustedSenderLogins: [],
          ignoreConflictsLabel: "ignore-conflicts",
        },
        skipLatches: latches,
      },
      { api: api as never, log: (line: string) => logs.push(line) } as never
    );
    expect(counts.getRepoFileTarget).toBe(1);
    // Two owner systems read the same `<owner>/jumi-config` file (the slice
    // plus the merged inheritance); caching is out of scope for #1031.
    expect(counts.getRepoFileOwner).toBeLessThanOrEqual(2);
    // One branch lookup per owner system (jumi-config slice plus the
    // merged `<owner>/jumi-config` inheritance).
    expect(counts.getRepo).toBeLessThanOrEqual(2);
    const ownerLines = logs.filter((line) => line.includes("owner_settings"));
    expect(ownerLines.length).toBeGreaterThanOrEqual(1);
    expect(snapshot.ownerSnapshot?.state).toBe("valid");
  });
});
