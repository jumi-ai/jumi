import { describe, expect, test } from "bun:test";
import { GiteaAPI } from "../src/api.ts";
import {
  AUTOMERGE_NOTE_MARKER,
  AUTOMERGE_REFUSED_MARKER,
  ensureAutomergeAfterPush,
  githubMergeMethodForRepo,
  isAutomergeRepo,
  readAutomergeScheduled,
  scheduleAutomergeForPr,
} from "../src/automerge.ts";
import { JUMI_REVIEW_CONTEXT } from "../src/ci.ts";
import { GithubAPI } from "../src/github_api.ts";
import type { IssueApi } from "../src/ports.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeBranch, makeComment, makePR, makeUser } from "./fixtures.ts";

type TestApi = IssueApi & {
  getPRFiles: (
    owner: string,
    repo: string,
    index: number
  ) => Promise<
    Array<{
      filename: string;
      status: "added" | "modified" | "changed" | "deleted" | "renamed";
      additions: number;
      deletions: number;
      changes: number;
    }>
  >;
  getRepoFile: (
    owner: string,
    repo: string,
    path: string,
    ref: string
  ) => Promise<{ found: boolean; content?: string }>;
  cancelAutoMerge: (owner: string, repo: string, index: number) => Promise<boolean>;
};

function automergeApi(overrides: Partial<TestApi> = {}): TestApi & {
  calls: string[];
  notes: string[];
  scheduled: Array<{ mergeMethod?: string }>;
} {
  const calls: string[] = [];
  const notes: string[] = [];
  const scheduled: Array<{ mergeMethod?: string }> = [];
  const {
    getPRFiles: getPRFilesOverride,
    getRepo: getRepoOverride,
    getPR: getPROverride,
    getIssue: getIssueOverride,
    getRepoFile: getRepoFileOverride,
    cancelAutoMerge: cancelAutoMergeOverride,
    getBranch: getBranchOverride,
    scheduleAutoMerge: scheduleAutoMergeOverride,
    createIssueComment: createIssueCommentOverride,
    updateIssueComment: updateIssueCommentOverride,
    getCollaboratorPermission: getCollaboratorPermissionOverride,
    ...rest
  } = overrides;
  const fake = makeIssueApi({
    getIssue:
      getIssueOverride ??
      (async () => {
        throw new Error("not used");
      }),
    getRepo:
      getRepoOverride ??
      (async () => {
        calls.push("getRepo");
        return {
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example.test/kirmanak/demo",
          clone_url: "https://gitea.example.test/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          defaultMergeStyle: "merge",
        };
      }),
    getPR:
      getPROverride ??
      (async (_owner: string, _repo: string, index: number) => {
        calls.push("getPR");
        return makePR({ number: index });
      }),
    getRepoFile:
      getRepoFileOverride ??
      (async (_owner: string, repo: string) => {
        calls.push("getRepoFile");
        // Owner-file reads resolve against the settings repositories; serve
        // a valid owner file there so tests exercise the repository decision.
        if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: "automerge: false\n" };

        return { found: true, content: "automerge: true\n" };
      }),
    cancelAutoMerge:
      cancelAutoMergeOverride ??
      (async () => {
        calls.push("cancelAutoMerge");
        return true;
      }),
    getBranch:
      getBranchOverride ??
      (async () => {
        calls.push("getBranch");
        return { protected: true, enableStatusCheck: true, requiredContexts: [JUMI_REVIEW_CONTEXT] };
      }),
    scheduleAutoMerge:
      scheduleAutoMergeOverride ??
      (async () => {
        calls.push("scheduleAutoMerge");
        scheduled.push({});
      }),
    getCollaboratorPermission: getCollaboratorPermissionOverride ?? (async () => ({ permission: "write" })),
    createIssueComment:
      createIssueCommentOverride ??
      (async (_owner: string, _repo: string, _index: number, body: string) => {
        calls.push("createIssueComment");
        notes.push(body);
        return makeComment({ body });
      }),
    updateIssueComment:
      updateIssueCommentOverride ??
      (async (_owner: string, _repo: string, _id: number, body: string) => {
        calls.push("updateIssueComment");
        notes.push(body);
        return makeComment({ body });
      }),
    ...rest,
  });
  const api = fake as unknown as TestApi & {
    calls: string[];
    notes: string[];
    scheduled: Array<{ mergeMethod?: string }>;
  };
  if (getPRFilesOverride) {
    (api as unknown as Record<string, unknown>)["getPRFiles"] = getPRFilesOverride;
  } else {
    (api as unknown as Record<string, unknown>)["getPRFiles"] = async () => {
      calls.push("getPRFiles");
      return [];
    };
  }
  return Object.assign(api, { calls, notes, scheduled });
}

describe("automerge opt-in", () => {
  test("deployment switch off with file off stays quiet", async () => {
    const api = automergeApi();
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    const logs: string[] = [];
    const result = await scheduleAutomergeForPr({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: [],
      automergeEnabled: false,
      botUsername: "jumi",
      log: (m) => logs.push(m),
    });
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toEqual([]);
  });

  test("non-listed repo with file off stays quiet", async () => {
    const api = automergeApi();
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    const result = await scheduleAutomergeForPr({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "other",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toEqual([]);
  });

  test("owner lookup error fails closed: no schedule, one note", async () => {
    const boom = new Error("Gitea API GET https://example.invalid/api/v1/repos/kirmanak/jumi-config → 500: boom");
    const api = automergeApi({
      getRepo: async (_owner: string, repo: string) => {
        if (repo === "jumi-config") throw boom;
        return {
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example.test/kirmanak/demo",
          clone_url: "https://gitea.example.test/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          defaultMergeStyle: "merge",
        };
      },
    });
    const logs: string[] = [];
    const result = await scheduleAutomergeForPr({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      prBaseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      automergeEnabled: true,
      botUsername: "jumi",
      log: (m) => logs.push(m),
    });
    expect(result).toEqual({ scheduled: false });
    expect(api.scheduled).toEqual([]);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("could not be read");
    expect(logs.some((m) => m.includes("unreadable"))).toBe(true);
  });

  test("matching is case-insensitive", () => {
    expect(isAutomergeRepo("Kirmanak", "Demo", ["kirmanak/demo"])).toBe(true);
    expect(isAutomergeRepo("kirmanak", "demo", [" Kirmanak/Demo "])).toBe(true);
    expect(isAutomergeRepo("kirmanak", "demo", undefined)).toBe(true);
    expect(isAutomergeRepo("kirmanak", "demo", [])).toBe(true);
    expect(isAutomergeRepo("kirmanak", "demo", ["other/repo"])).toBe(false);
  });

  test("whole-owner entries allow every repository of that owner", () => {
    expect(isAutomergeRepo("acme", "api", ["acme"])).toBe(true);
    expect(isAutomergeRepo("acme", "api", ["ACME"])).toBe(true);
    expect(isAutomergeRepo("acme", "api", ["acme/*"])).toBe(true);
    expect(isAutomergeRepo("acme", "api", ["other"])).toBe(false);
    expect(isAutomergeRepo("acme", "api", ["other/*"])).toBe(false);
    expect(isAutomergeRepo("acme", "api", ["acme/api/extra"])).toBe(false);
  });

  test("every-repository entries allow all repositories", () => {
    expect(isAutomergeRepo("acme", "api", ["*"])).toBe(true);
    expect(isAutomergeRepo("acme", "api", ["*/*"])).toBe(true);
    expect(isAutomergeRepo("acme", "api", [" * "])).toBe(true);
    expect(isAutomergeRepo("acme", "api", ["other/repo"])).toBe(false);
  });
});

describe("deployment-blocked automerge note", () => {
  function baseInput(api: ReturnType<typeof automergeApi>, overrides: Record<string, unknown> = {}) {
    return {
      api,
      forgeKind: "gitea" as const,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"] as readonly string[],
      botUsername: "jumi",
      log: () => undefined,
      ...overrides,
    };
  }

  function withAdmittedLabel(api: ReturnType<typeof automergeApi>) {
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: ["automerge"] as never });
    };
    (api as unknown as Record<string, unknown>)["listIssueTimeline"] = async () => {
      api.calls.push("listIssueTimeline");
      return [{ event: "labeled", label: "automerge", actor: { login: "alice" } }];
    };
  }

  test("switch off + file true: one note + one log", async () => {
    const api = automergeApi();
    const logs: string[] = [];
    const result = await scheduleAutomergeForPr(
      baseInput(api, { automergeEnabled: false, log: (m: string) => logs.push(m) })
    );
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain(AUTOMERGE_NOTE_MARKER);
    expect(api.notes[0]).toContain("JUMI_AUTOMERGE_ENABLED");
    expect(api.notes[0]).toContain("deployer");
    expect(logs.filter((m) => m.includes("deployment switch off"))).toHaveLength(1);
  });

  test("not-listed + file true: one note + one log", async () => {
    const api = automergeApi();
    const logs: string[] = [];
    const result = await scheduleAutomergeForPr(
      baseInput(api, { repo: "other", automergeRepos: ["kirmanak/demo"], log: (m: string) => logs.push(m) })
    );
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain(AUTOMERGE_NOTE_MARKER);
    expect(api.notes[0]).toContain("JUMI_AUTOMERGE_REPOS");
    expect(api.notes[0]).toContain("deployer");
    expect(logs.filter((m) => m.includes("not in deployment allowlist"))).toHaveLength(1);
  });

  test("switch off + admitted label (file off): one note + one log", async () => {
    const api = automergeApi();
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    withAdmittedLabel(api);
    const logs: string[] = [];
    const result = await scheduleAutomergeForPr(
      baseInput(api, { automergeEnabled: false, log: (m: string) => logs.push(m) })
    );
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("JUMI_AUTOMERGE_ENABLED");
    expect(logs.filter((m) => m.includes("deployment switch off"))).toHaveLength(1);
  });

  test("not-listed + admitted label (file off): one note + one log", async () => {
    const api = automergeApi();
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    withAdmittedLabel(api);
    const logs: string[] = [];
    const result = await scheduleAutomergeForPr(
      baseInput(api, {
        repo: "other",
        automergeRepos: ["kirmanak/demo"],
        log: (m: string) => logs.push(m),
      })
    );
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("JUMI_AUTOMERGE_REPOS");
    expect(logs.filter((m) => m.includes("not in deployment allowlist"))).toHaveLength(1);
  });

  test("switch off + invalid file + admitted default label still posts the deployment note", async () => {
    const api = automergeApi();
    api.getRepoFile = async (_owner: string, repo: string) => {
      api.calls.push("getRepoFile");
      if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: "automerge: false\n" };
      return { found: true, content: "automerge: [not valid\n" };
    };
    withAdmittedLabel(api);
    const logs: string[] = [];
    const result = await scheduleAutomergeForPr(
      baseInput(api, { automergeEnabled: false, trustedSenderLogins: ["alice"], log: (m: string) => logs.push(m) })
    );
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("JUMI_AUTOMERGE_ENABLED");
    expect(logs.filter((m) => m.includes("deployment switch off"))).toHaveLength(1);
  });

  test("switch off + unreadable repo file + admitted default label still posts the deployment note", async () => {
    const api = automergeApi();
    api.getRepoFile = async (_owner: string, repo: string) => {
      api.calls.push("getRepoFile");
      if (repo === ".jumi" || repo === "jumi-config") return { found: false };
      throw new Error("Gitea API GET contents/.jumi.yml -> 503: unavailable");
    };
    withAdmittedLabel(api);
    const logs: string[] = [];
    const result = await scheduleAutomergeForPr(
      baseInput(api, { automergeEnabled: false, trustedSenderLogins: ["alice"], log: (m: string) => logs.push(m) })
    );
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("JUMI_AUTOMERGE_ENABLED");
    expect(logs.filter((m) => m.includes("deployment switch off"))).toHaveLength(1);
  });

  test("switch off + issue-only opt-in checks the issue timeline for labeller admission", async () => {
    const api = automergeApi();
    api.getRepoFile = async (_owner: string, repo: string) => {
      api.calls.push("getRepoFile");
      if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: "automerge: false\n" };
      return { found: true, content: "automerge: false\n" };
    };
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: [] as never });
    };
    (api as unknown as Record<string, unknown>)["listIssueTimeline"] = async (
      _o: string,
      _r: string,
      index: number
    ) => {
      api.calls.push("listIssueTimeline");
      return index === 12 ? [{ event: "labeled", label: "automerge", actor: { login: "alice" } }] : [];
    };
    const logs: string[] = [];
    const result = await scheduleAutomergeForPr(
      baseInput(api, {
        automergeEnabled: false,
        trustedSenderLogins: ["alice"],
        issueNumber: 12,
        openingIssue: {
          names: { automergeLabel: "automerge", noAutomergeLabel: "no-automerge" },
          preference: "opt-in",
        },
        log: (m: string) => logs.push(m),
      })
    );
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("JUMI_AUTOMERGE_ENABLED");
    expect(logs.filter((m) => m.includes("deployment switch off"))).toHaveLength(1);
  });

  test("no note when file missing", async () => {
    const api = automergeApi();
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: false };
    };
    const result = await scheduleAutomergeForPr(baseInput(api, { automergeEnabled: false }));
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toEqual([]);
    const api2 = automergeApi();
    api2.getRepoFile = async () => {
      api2.calls.push("getRepoFile");
      return { found: false };
    };
    const result2 = await scheduleAutomergeForPr(baseInput(api2, { repo: "other", automergeRepos: ["kirmanak/demo"] }));
    expect(result2).toEqual({ scheduled: false });
    expect(api2.notes).toEqual([]);
  });

  test("no note when file false and no label", async () => {
    const api = automergeApi();
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    const result = await scheduleAutomergeForPr(baseInput(api, { automergeEnabled: false }));
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toEqual([]);
  });

  test("no note when no-automerge present, even with file true", async () => {
    const api = automergeApi();
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: ["no-automerge"] as never });
    };
    const result = await scheduleAutomergeForPr(baseInput(api, { automergeEnabled: false }));
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toEqual([]);
    const api2 = automergeApi();
    api2.getPR = async (_o: string, _r: string, index: number) => {
      api2.calls.push("getPR");
      return makePR({ number: index, labels: ["no-automerge"] as never });
    };
    const result2 = await scheduleAutomergeForPr(baseInput(api2, { repo: "other", automergeRepos: ["kirmanak/demo"] }));
    expect(result2).toEqual({ scheduled: false });
    expect(api2.notes).toEqual([]);
  });

  test("no note when automerge label untrusted", async () => {
    const api = automergeApi();
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: ["automerge"] as never });
    };
    (api as unknown as Record<string, unknown>)["listIssueTimeline"] = async () => {
      api.calls.push("listIssueTimeline");
      return [{ event: "labeled", label: "automerge", actor: { login: "mallory" } }];
    };
    api.getCollaboratorPermission = async () => ({ permission: "read" });
    const result = await scheduleAutomergeForPr(
      baseInput(api, { automergeEnabled: false, trustedSenderLogins: ["alice"] })
    );
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toEqual([]);
  });

  test("switch off + issue label admitted (via copy): one note + one log", async () => {
    const { scheduleAutomergeForNewPr } = await import("../src/automerge.ts");
    const api = automergeApi();
    api.getIssue = async () => {
      api.calls.push("getIssue");
      return { labels: ["automerge"], number: 12 } as never;
    };
    (api as unknown as Record<string, unknown>)["listIssueTimeline"] = async () => {
      api.calls.push("listIssueTimeline");
      return [{ event: "labeled", label: "automerge", actor: { login: "alice" } }];
    };
    const added: string[] = [];
    api.addIssueLabel = async (_o: string, _r: string, _n: number, label: string) => {
      api.calls.push("addIssueLabel");
      added.push(label);
      return {};
    };
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: ["automerge"] as never });
    };
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    const logs: string[] = [];
    const result = await scheduleAutomergeForNewPr({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      automergeEnabled: false,
      botUsername: "jumi",
      issueNumber: 12,
      log: (m: string) => logs.push(m),
    } as never);
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("JUMI_AUTOMERGE_ENABLED");
    expect(logs.filter((m) => m.includes("deployment switch off"))).toHaveLength(1);
  });

  test("not-listed + issue label admitted (via copy): one note + one log", async () => {
    const { scheduleAutomergeForNewPr } = await import("../src/automerge.ts");
    const api = automergeApi();
    api.getIssue = async () => {
      api.calls.push("getIssue");
      return { labels: ["automerge"], number: 12 } as never;
    };
    (api as unknown as Record<string, unknown>)["listIssueTimeline"] = async () => {
      api.calls.push("listIssueTimeline");
      return [{ event: "labeled", label: "automerge", actor: { login: "alice" } }];
    };
    api.addIssueLabel = async () => {
      api.calls.push("addIssueLabel");
      return {};
    };
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: ["automerge"] as never });
    };
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    const logs: string[] = [];
    const result = await scheduleAutomergeForNewPr({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "other",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      issueNumber: 12,
      log: (m: string) => logs.push(m),
    } as never);
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("JUMI_AUTOMERGE_REPOS");
    expect(logs.filter((m) => m.includes("not in deployment allowlist"))).toHaveLength(1);
  });
});

describe("automerge gate", () => {
  test("schedules with the repo default style when the review check is required", async () => {
    const api = automergeApi();
    api.scheduleAutoMerge = async (_o: string, _r: string, _n: number, opts?: { mergeMethod?: string }) => {
      api.calls.push("scheduleAutoMerge");
      api.scheduled.push({ mergeMethod: opts?.mergeMethod });
    };
    const result = await scheduleAutomergeForPr({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(result).toEqual({ scheduled: true });
    // Repository read plus the owner-default read (`<owner>/jumi-config`).
    expect(api.calls).toEqual([
      "getPRFiles",
      "getRepo",
      "getRepoFile",
      "getRepoFile",
      "getRepo",
      "getRepoFile",
      "getRepo",
      "getRepoFile",
      "getPR",
      "getBranch",
      "getRepo",
      "scheduleAutoMerge",
    ]);
    expect(api.notes).toEqual([]);
    expect(api.scheduled).toEqual([{ mergeMethod: "merge" }]);
  });

  test("fail-closed when the review check is not required: one note, no schedule call", async () => {
    const api = automergeApi();
    api.getBranch = async () => {
      api.calls.push("getBranch");
      return { protected: true, enableStatusCheck: true, requiredContexts: ["ci/build"] };
    };
    const result = await scheduleAutomergeForPr({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).toEqual([
      "getPRFiles",
      "getRepo",
      "getRepoFile",
      "getRepoFile",
      "getRepo",
      "getRepoFile",
      "getRepo",
      "getRepoFile",
      "getPR",
      "getBranch",
      "createIssueComment",
    ]);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain(AUTOMERGE_NOTE_MARKER);
    expect(api.notes[0]).toContain(JUMI_REVIEW_CONTEXT);
  });

  test("fail-closed when the gate cannot be read", async () => {
    const api = automergeApi();
    api.getBranch = async () => {
      api.calls.push("getBranch");
      throw new Error("Gitea API → 404");
    };
    const result = await scheduleAutomergeForPr({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("could not be read");
  });

  test("failed schedule leaves the result unchanged with one note", async () => {
    const { AUTOMERGE_REFUSED_MARKER } = await import("../src/automerge.ts");
    const api = automergeApi();
    api.scheduleAutoMerge = async () => {
      api.calls.push("scheduleAutoMerge");
      throw new Error("Gitea API → 405: User not allowed to merge PR");
    };
    const result = await scheduleAutomergeForPr({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("forge refused (405: User not allowed to merge PR)");
    expect(api.notes[0]).toContain(AUTOMERGE_REFUSED_MARKER);
    expect(api.notes[0]).toContain("tries again after its next push or its next follow-up round");
    // The forge request line stays in the server log, never in the public note.
    expect(api.notes[0]).not.toContain("Gitea API");
    expect(api.notes[0]).not.toContain("https://");
  });

  test("github refused schedule does not promise a push retry", async () => {
    const api = automergeApi({
      getRepo: async () => {
        api.calls.push("getRepo");
        return {
          name: "demo",
          full_name: "acme/demo",
          html_url: "https://github.com/acme/demo",
          clone_url: "https://github.com/acme/demo.git",
          default_branch: "main",
          owner: { login: "acme" },
          allowAutoMerge: true,
          allowMergeCommit: true,
        };
      },
    });
    api.scheduleAutoMerge = async () => {
      api.calls.push("scheduleAutoMerge");
      throw new Error("GitHub API → 405: Auto-merge is not allowed");
    };
    const result = await scheduleAutomergeForPr({
      api,
      forgeKind: "github",
      owner: "acme",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["acme/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("forge refused (405: Auto-merge is not allowed)");
    expect(api.notes[0]).toContain(AUTOMERGE_REFUSED_MARKER);
    expect(api.notes[0]).not.toContain("tries again after its next push");
  });

  test("github refuses when auto-merge is disabled on the repository", async () => {
    const api = automergeApi();
    api.getRepo = async () => {
      api.calls.push("getRepo");
      return {
        name: "demo",
        full_name: "acme/demo",
        html_url: "https://github.com/acme/demo",
        clone_url: "https://github.com/acme/demo.git",
        default_branch: "main",
        owner: { login: "acme" },
        allowAutoMerge: false,
        allowMergeCommit: true,
      };
    };
    const result = await scheduleAutomergeForPr({
      api,
      forgeKind: "github",
      owner: "acme",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["acme/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).toEqual([
      "getPRFiles",
      "getRepo",
      "getRepoFile",
      "getRepoFile",
      "getRepo",
      "getRepoFile",
      "getRepo",
      "getRepoFile",
      "getPR",
      "getBranch",
      "getRepo",
      "createIssueComment",
    ]);
    expect(api.notes[0]).toContain("disabled on this repository");
  });
});

describe("github merge method", () => {
  test("prefers merge, then squash, then rebase", () => {
    expect(githubMergeMethodForRepo({ allowMergeCommit: true })).toBe("MERGE");
    expect(githubMergeMethodForRepo({ allowMergeCommit: false, allowSquashMerge: true })).toBe("SQUASH");
    expect(githubMergeMethodForRepo({ allowMergeCommit: false, allowSquashMerge: false, allowRebaseMerge: true })).toBe(
      "REBASE"
    );
    expect(
      githubMergeMethodForRepo({ allowMergeCommit: false, allowSquashMerge: false, allowRebaseMerge: false })
    ).toBeUndefined();
  });
});

describe("automerge after push", () => {
  test("not opted in makes no calls", async () => {
    const api = automergeApi();
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "github",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: true,
      automergeRepos: ["other/repo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(api.calls).toEqual([]);
  });

  test("person-cancelled schedule is left cancelled without extra calls", async () => {
    const api = automergeApi();
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "github",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: false,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(api.calls).toEqual([]);
    expect(api.notes).toEqual([]);
  });

  test("a touching pull without a prior schedule stays silent", async () => {
    const api = automergeApi();
    api.getPRFiles = async () => {
      api.calls.push("getPRFiles");
      return [{ filename: ".jumi.yml", status: "added", additions: 1, deletions: 0, changes: 1 }];
    };
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "github",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: false,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(api.calls).toEqual([]);
    expect(api.calls).not.toContain("cancelAutoMerge");
    expect(api.notes).toEqual([]);
  });

  test("gitea without a settings touch makes no schedule calls", async () => {
    const api = automergeApi();
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: true,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(api.calls).toEqual([
      "getPRFiles",
      "getRepo",
      "getRepoFile",

      "getPR",
      "getRepo",
      "getRepoFile",
      "getRepo",
      "getRepoFile",
      "getRepo",
      "getRepoFile",
    ]);
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.calls).not.toContain("cancelAutoMerge");
    expect(api.notes).toEqual([]);
  });

  test("kept schedule is not re-scheduled", async () => {
    const api = automergeApi();
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return { ...makePR({ number: index }), autoMergeEnabled: true };
    };
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "github",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: true,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(api.calls).toEqual([
      "getPRFiles",
      "getRepo",
      "getRepoFile",

      "getPR",
      "getRepo",
      "getRepoFile",
      "getRepo",
      "getRepoFile",
      "getRepo",
      "getRepoFile",
    ]);
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.calls).not.toContain("cancelAutoMerge");
    expect(api.notes).toEqual([]);
  });

  test("schedule dropped by the push is restored", async () => {
    const api = automergeApi();
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index });
    };
    api.getRepo = async () => {
      api.calls.push("getRepo");
      return {
        name: "demo",
        full_name: "acme/demo",
        html_url: "https://github.com/acme/demo",
        clone_url: "https://github.com/acme/demo.git",
        default_branch: "main",
        owner: { login: "acme" },
        allowAutoMerge: true,
        allowSquashMerge: true,
      };
    };
    api.scheduleAutoMerge = async () => {
      api.calls.push("scheduleAutoMerge");
    };
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "github",
      owner: "acme",
      repo: "demo",
      prNumber: 3,
      wasScheduled: true,
      automergeRepos: ["acme/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(api.calls).toEqual([
      "getPRFiles",
      "getRepo",
      "getRepoFile",
      "getPR",
      "getRepo",
      "getRepoFile",
      "getRepo",
      "getRepoFile",
      "getRepo",
      "getRepoFile",
      "getBranch",
      "scheduleAutoMerge",
    ]);
  });

  test("merged pull request ends quietly", async () => {
    const api = automergeApi();
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, state: "closed", merged: true });
    };
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "github",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: true,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(api.calls).toEqual(["getPRFiles", "getRepo", "getRepoFile", "getPR"]);
  });

  test("readAutomergeScheduled is false off-list, on gitea, and without calls", async () => {
    const api = automergeApi();
    expect(await readAutomergeScheduled(api, "github", "k", "d", 3, ["other/repo"])).toBe(false);
    expect(await readAutomergeScheduled(api, "gitea", "k", "d", 3, ["k/d"])).toBe(false);
    expect(api.calls).toEqual([]);
  });
});

function scheduleInput(api: ReturnType<typeof automergeApi>, overrides: Record<string, unknown> = {}) {
  return {
    api,
    forgeKind: "gitea" as const,
    owner: "kirmanak",
    repo: "demo",
    prNumber: 3,
    baseBranch: "main",
    automergeRepos: ["kirmanak/demo"],
    botUsername: "jumi",
    log: () => undefined,
    ...overrides,
  };
}

describe("automerge repository settings file", () => {
  test("missing file schedules nothing with no note", async () => {
    const api = automergeApi();
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: false };
    };
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toEqual([]);
    expect(api.calls).toEqual([
      "getPRFiles",
      // Owner gate (fail closed) loads the owner file even when the
      // repository file is missing (`.jumi` wins, `jumi-config` fallback).
      "getRepo",
      "getRepoFile",
      "getRepo",
      "getRepoFile",
      "getRepoFile",
      // `resolveRepoPolicy` re-reads the same owner candidates (alias
      // fallback) for the trusted-sender baseline.
      "getRepo",
      "getRepoFile",

      "getRepo",
      "getRepoFile",
      "getRepo",
      "getRepoFile",
      "getPR",
    ]);
  });

  test("automerge off schedules nothing with no note", async () => {
    const api = automergeApi();
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toEqual([]);
  });

  test("invalid file schedules nothing and the note names the parser error", async () => {
    const api = automergeApi();
    api.getRepoFile = async (_o: string, repo: string) => {
      api.calls.push("getRepoFile");
      if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: "automerge: false\n" };
      return { found: true, content: "automerge: yes-please\n" };
    };
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain(AUTOMERGE_NOTE_MARKER);
    expect(api.notes[0]).toContain("is invalid");
    expect(api.notes[0]).toContain('"automerge" must be a boolean');
  });

  test("unreadable file fails closed with a note", async () => {
    const api = automergeApi();
    api.getRepoFile = async (_o: string, repo: string) => {
      api.calls.push("getRepoFile");
      if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: "automerge: false\n" };
      throw new Error("GitHub API → 500");
    };
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("could not be read");
  });

  test("a pull that changes the settings file is not scheduled", async () => {
    const api = automergeApi();
    api.getPRFiles = async () => {
      api.calls.push("getPRFiles");
      return [{ filename: ".jumi.yml", status: "added", additions: 1, deletions: 0, changes: 1 }];
    };
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain(AUTOMERGE_NOTE_MARKER);
    expect(api.notes[0]).toContain("changes the repository settings file");
  });

  test("a nested .jumi.yml does not block scheduling", async () => {
    const api = automergeApi();
    api.getPRFiles = async () => {
      api.calls.push("getPRFiles");
      return [{ filename: "docs/.jumi.yml", status: "added", additions: 1, deletions: 0, changes: 1 }];
    };
    api.scheduleAutoMerge = async (_o: string, _r: string, _n: number, opts?: { mergeMethod?: string }) => {
      api.calls.push("scheduleAutoMerge");
      api.scheduled.push({ mergeMethod: opts?.mergeMethod });
    };
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: true });
  });

  test("a pull with a file matching review_exclude is not scheduled with one note", async () => {
    const api = automergeApi();
    api.getPRFiles = async () => {
      api.calls.push("getPRFiles");
      return [{ filename: "generated/bundle.js", status: "modified", additions: 10, deletions: 2, changes: 12 }];
    };
    api.getRepoFile = async (_o: string, repo: string) => {
      api.calls.push("getRepoFile");
      if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: "automerge: false\n" };

      return { found: true, content: 'automerge: true\nreview_exclude:\n  - "**/generated/**"\n' };
    };
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain(AUTOMERGE_NOTE_MARKER);
    expect(api.notes[0]).toContain("`generated/bundle.js`");
    expect(api.notes[0]).toContain("a person needs to merge");
  });

  test("a pull with review_exclude patterns but no matching file is scheduled", async () => {
    const api = automergeApi();
    api.getPRFiles = async () => {
      api.calls.push("getPRFiles");
      return [{ filename: "src/app.ts", status: "modified", additions: 10, deletions: 2, changes: 12 }];
    };
    api.getRepoFile = async (_o: string, repo: string) => {
      api.calls.push("getRepoFile");
      if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: "automerge: false\n" };

      return { found: true, content: 'automerge: true\nreview_exclude:\n  - "**/generated/**"\n' };
    };
    api.scheduleAutoMerge = async (_o: string, _r: string, _n: number, opts?: { mergeMethod?: string }) => {
      api.calls.push("scheduleAutoMerge");
      api.scheduled.push({ mergeMethod: opts?.mergeMethod });
    };
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: true });
    expect(api.notes).toEqual([]);
  });

  test("no review_exclude schedules a matching pull as today", async () => {
    const api = automergeApi();
    api.getPRFiles = async () => {
      api.calls.push("getPRFiles");
      return [{ filename: "src/app.ts", status: "modified", additions: 10, deletions: 2, changes: 12 }];
    };
    api.scheduleAutoMerge = async (_o: string, _r: string, _n: number, opts?: { mergeMethod?: string }) => {
      api.calls.push("scheduleAutoMerge");
      api.scheduled.push({ mergeMethod: opts?.mergeMethod });
    };
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: true });
    expect(api.notes).toEqual([]);
  });

  test("unreadable pull files fail closed with a note and no schedule call", async () => {
    const api = automergeApi();
    api.getPRFiles = async () => {
      api.calls.push("getPRFiles");
      throw new Error("Gitea API → 500");
    };
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.calls).not.toContain("getRepoFile");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("could not be read");
  });
});

describe("automerge settings after push", () => {
  function restoreInput(api: ReturnType<typeof automergeApi>, overrides: Record<string, unknown> = {}) {
    return {
      api,
      forgeKind: "github" as const,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: true,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
      ...overrides,
    };
  }

  test("a push that brings the settings file in cancels the schedule with one note", async () => {
    const api = automergeApi();
    api.getPRFiles = async () => {
      api.calls.push("getPRFiles");
      return [{ filename: ".jumi.yml", status: "added", additions: 2, deletions: 0, changes: 2 }];
    };
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return { ...makePR({ number: index }), autoMergeEnabled: true };
    };
    await ensureAutomergeAfterPush(restoreInput(api));
    expect(api.calls).toContain("cancelAutoMerge");
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain(AUTOMERGE_NOTE_MARKER);
    expect(api.notes[0]).toContain("cancelled");
    expect(api.notes[0]).toContain(".jumi.yml");
  });

  test("a push adding a matching file to a scheduled pull cancels with one note", async () => {
    const api = automergeApi();
    api.getPRFiles = async () => {
      api.calls.push("getPRFiles");
      return [{ filename: "pnpm-lock.yaml", status: "modified", additions: 20, deletions: 5, changes: 25 }];
    };
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index });
    };
    api.getRepo = async () => {
      api.calls.push("getRepo");
      return {
        name: "demo",
        full_name: "kirmanak/demo",
        html_url: "https://gitea.example.test/kirmanak/demo",
        clone_url: "https://gitea.example.test/kirmanak/demo.git",
        default_branch: "main",
        owner: { login: "kirmanak" },
        allowAutoMerge: true,
        allowSquashMerge: true,
      };
    };
    api.getRepoFile = async (_o: string, repo: string) => {
      api.calls.push("getRepoFile");
      if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: "automerge: false\n" };

      return { found: true, content: 'automerge: true\nreview_exclude:\n  - "pnpm-lock.yaml"\n' };
    };
    await ensureAutomergeAfterPush(restoreInput(api));
    expect(api.calls).toContain("cancelAutoMerge");
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain(AUTOMERGE_NOTE_MARKER);
    expect(api.notes[0]).toContain("`pnpm-lock.yaml`");
    expect(api.notes[0]).toContain("a person needs to merge");
  });

  test("a push with review_exclude patterns but no matching file restores as today", async () => {
    const api = automergeApi();
    api.getPRFiles = async () => {
      api.calls.push("getPRFiles");
      return [{ filename: "src/app.ts", status: "modified", additions: 10, deletions: 2, changes: 12 }];
    };
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index });
    };
    api.getRepo = async () => {
      api.calls.push("getRepo");
      return {
        name: "demo",
        full_name: "kirmanak/demo",
        html_url: "https://gitea.example.test/kirmanak/demo",
        clone_url: "https://gitea.example.test/kirmanak/demo.git",
        default_branch: "main",
        owner: { login: "kirmanak" },
        allowAutoMerge: true,
        allowSquashMerge: true,
      };
    };
    api.getRepoFile = async (_o: string, repo: string) => {
      api.calls.push("getRepoFile");
      if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: "automerge: false\n" };

      return { found: true, content: 'automerge: true\nreview_exclude:\n  - "**/generated/**"\n' };
    };
    api.scheduleAutoMerge = async () => {
      api.calls.push("scheduleAutoMerge");
    };
    await ensureAutomergeAfterPush(restoreInput(api));
    expect(api.calls).toContain("scheduleAutoMerge");
    expect(api.calls).not.toContain("cancelAutoMerge");
    expect(api.notes).toEqual([]);
  });

  test("an invalid default-branch file is not restored and the note names the error", async () => {
    const api = automergeApi();
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index });
    };
    api.getRepo = async () => {
      api.calls.push("getRepo");
      return {
        name: "demo",
        full_name: "kirmanak/demo",
        html_url: "https://gitea.example.test/kirmanak/demo",
        clone_url: "https://gitea.example.test/kirmanak/demo.git",
        default_branch: "main",
        owner: { login: "kirmanak" },
        defaultMergeStyle: "merge",
      };
    };
    api.getRepoFile = async (_o: string, repo: string) => {
      api.calls.push("getRepoFile");
      if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: "automerge: false\n" };
      return { found: true, content: "automerge: 1\n" };
    };
    await ensureAutomergeAfterPush(restoreInput(api));
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("is invalid");
  });

  test("a settings file turned off is not restored with no note", async () => {
    const api = automergeApi();
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index });
    };
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    await ensureAutomergeAfterPush(restoreInput(api));
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toEqual([]);
  });

  test("unreadable pull files after a push cancel the schedule without restoring", async () => {
    const api = automergeApi();
    api.getPRFiles = async () => {
      api.calls.push("getPRFiles");
      throw new Error("GitHub API → 500");
    };
    await ensureAutomergeAfterPush(restoreInput(api));
    expect(api.calls).toEqual(["getPRFiles", "getRepo", "getRepoFile", "cancelAutoMerge"]);
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toEqual([]);
  });

  test("gitea touching pull with a removed schedule posts the cancelled note", async () => {
    const api = automergeApi();
    api.getPRFiles = async () => {
      api.calls.push("getPRFiles");
      return [{ filename: ".jumi.yml", status: "added", additions: 1, deletions: 0, changes: 1 }];
    };
    api.cancelAutoMerge = async () => {
      api.calls.push("cancelAutoMerge");
      return true;
    };
    await ensureAutomergeAfterPush(restoreInput(api, { forgeKind: "gitea" as const, wasScheduled: false }));
    expect(api.calls).toContain("cancelAutoMerge");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("cancelled");
  });

  test("gitea touching pull with nothing to remove stays silent", async () => {
    const api = automergeApi();
    api.getPRFiles = async () => {
      api.calls.push("getPRFiles");
      return [{ filename: ".jumi.yml", status: "added", additions: 1, deletions: 0, changes: 1 }];
    };
    api.cancelAutoMerge = async () => {
      api.calls.push("cancelAutoMerge");
      return false;
    };
    await ensureAutomergeAfterPush(restoreInput(api, { forgeKind: "gitea" as const, wasScheduled: false }));
    expect(api.calls).toContain("cancelAutoMerge");
    expect(api.notes).toEqual([]);
  });
});

describe("automerge settings renames", () => {
  type FakeApi = ReturnType<typeof automergeApi>;
  const cancelCount = (api: FakeApi) => api.calls.filter((call) => call === "cancelAutoMerge").length;

  function withFiles(api: FakeApi, files: unknown) {
    (api as unknown as Record<string, unknown>)["getPRFiles"] = async () => {
      api.calls.push("getPRFiles");
      return files;
    };
  }

  async function githubAdapterFiles(wire: unknown[]) {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => Response.json(wire)) as unknown as typeof fetch;
      return await new GithubAPI({ token: "token-1" }).getPRFiles("kirmanak", "demo", 3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  async function giteaAdapterFiles(wire: unknown[]) {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => Response.json(wire)) as unknown as typeof fetch;
      return await new GiteaAPI("https://gitea.example.test", "token-1").getPRFiles("kirmanak", "demo", 3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  function restoreRenameInput(api: FakeApi, overrides: Record<string, unknown> = {}) {
    return {
      api,
      forgeKind: "github" as const,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: true,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
      ...overrides,
    };
  }

  const renameAway = {
    filename: "renamed.yml",
    previous_filename: ".jumi.yml",
    status: "renamed",
    additions: 0,
    deletions: 0,
    changes: 0,
  };
  const renameTo = {
    filename: ".jumi.yml",
    previous_filename: "old.yml",
    status: "renamed",
    additions: 0,
    deletions: 0,
    changes: 0,
  };

  test("schedule: a rename away from the settings file (GitHub adapter output) refuses, cancels once, and notes the settings change", async () => {
    const api = automergeApi();
    withFiles(api, await githubAdapterFiles([renameAway]));
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(cancelCount(api)).toBe(1);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("changes the repository settings file");
    expect(api.notes[0]).not.toContain("could not be read");
  });

  test("schedule: a rename to the settings file with no source (Gitea adapter output) is a settings touch, not unreadable evidence", async () => {
    const api = automergeApi();
    withFiles(
      api,
      await giteaAdapterFiles([{ filename: ".jumi.yml", status: "renamed", additions: 0, deletions: 0, changes: 0 }])
    );
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(cancelCount(api)).toBe(1);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("changes the repository settings file");
    expect(api.notes[0]).not.toContain("could not be read");
  });

  test("schedule: a plain settings edit keeps the early note with no cancellation attempt", async () => {
    const api = automergeApi();
    withFiles(api, [{ filename: ".jumi.yml", status: "modified", additions: 1, deletions: 0, changes: 1 }]);
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(cancelCount(api)).toBe(0);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("changes the repository settings file");
  });

  test("schedule: a rename away with a ./-prefixed settings source refuses via the shared normalizer", async () => {
    const api = automergeApi();
    withFiles(api, [
      {
        filename: "renamed.yml",
        previous_filename: "./.jumi.yml",
        status: "renamed",
        additions: 0,
        deletions: 0,
        changes: 0,
      },
    ]);
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(cancelCount(api)).toBe(1);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("changes the repository settings file");
  });

  test("schedule: a plain settings edit alongside a settings rename cancels once via the owner gate", async () => {
    const api = automergeApi();
    withFiles(api, [renameAway, { filename: ".jumi.yml", status: "modified", additions: 1, deletions: 0, changes: 1 }]);
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(cancelCount(api)).toBe(1);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("changes the repository settings file");
  });

  test("schedule: an unrelated rename with two known paths and an ordinary edit schedule as usual", async () => {
    const api = automergeApi();
    withFiles(api, [
      {
        filename: "docs/new.md",
        previous_filename: "docs/old.md",
        status: "renamed",
        additions: 0,
        deletions: 0,
        changes: 0,
      },
      { filename: "src/app.ts", status: "modified", additions: 1, deletions: 1, changes: 2 },
    ]);
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: true });
    expect(api.calls).toContain("scheduleAutoMerge");
    expect(cancelCount(api)).toBe(0);
    expect(api.notes).toEqual([]);
  });

  test("schedule: missing, blank, and invalid rename sources are unreadable evidence", async () => {
    for (const file of [
      { filename: "docs/new.md", status: "renamed", additions: 0, deletions: 0, changes: 0 },
      { filename: "docs/new.md", previous_filename: "  ", status: "renamed", additions: 0, deletions: 0, changes: 0 },
      { filename: "docs/new.md", previous_filename: 42, status: "renamed", additions: 0, deletions: 0, changes: 0 },
    ]) {
      const api = automergeApi();
      withFiles(api, [file]);
      const result = await scheduleAutomergeForPr(scheduleInput(api));
      expect(result).toEqual({ scheduled: false });
      expect(api.calls).not.toContain("scheduleAutoMerge");
      expect(api.calls).not.toContain("getRepoFile");
      expect(cancelCount(api)).toBe(1);
      expect(api.notes).toHaveLength(1);
      expect(api.notes[0]).toContain("could not be read");
    }
  });

  test("schedule: unresolved evidence stays unreadable even alongside a known settings rename", async () => {
    const api = automergeApi();
    withFiles(api, [
      renameAway,
      { filename: "docs/new.md", status: "renamed", additions: 0, deletions: 0, changes: 0 },
    ]);
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(cancelCount(api)).toBe(1);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("could not be read");
    expect(api.notes[0]).not.toContain("changes the repository settings file");
  });

  test("schedule: successful empty lists and thrown reads keep their existing outcomes", async () => {
    const emptyApi = automergeApi();
    withFiles(emptyApi, []);
    expect(await scheduleAutomergeForPr(scheduleInput(emptyApi))).toEqual({ scheduled: true });

    const api = automergeApi();
    api.getPRFiles = async () => {
      api.calls.push("getPRFiles");
      throw new Error("forge down");
    };
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(cancelCount(api)).toBe(1);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("could not be read");
  });

  test("schedule: owner denial wins over a readable settings rename", async () => {
    const api = automergeApi();
    withFiles(api, [renameAway]);
    const result = await scheduleAutomergeForPr(
      scheduleInput(api, { ownerLoad: { state: "invalid", error: "bad owner file" }, ownerRequired: false })
    );
    expect(result).toEqual({ scheduled: false });
    expect(cancelCount(api)).toBe(1);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("did not start work");
    expect(api.notes[0]).not.toContain("changes the repository settings file");
  });

  test("schedule: unresolved evidence posts the unreadable note even when the owner is denied", async () => {
    const api = automergeApi();
    withFiles(api, [{ filename: "docs/new.md", status: "renamed", additions: 0, deletions: 0, changes: 0 }]);
    const result = await scheduleAutomergeForPr(
      scheduleInput(api, { ownerLoad: { state: "invalid", error: "bad owner file" }, ownerRequired: false })
    );
    expect(result).toEqual({ scheduled: false });
    expect(cancelCount(api)).toBe(1);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("could not be read");
    expect(api.notes[0]).not.toContain("did not start work");
  });

  test("schedule: the owner-config repository rule wins over a settings rename", async () => {
    const api = automergeApi();
    withFiles(api, [renameTo]);
    const result = await scheduleAutomergeForPr(
      scheduleInput(api, { repo: ".jumi", automergeRepos: ["kirmanak/.jumi"] })
    );
    expect(result).toEqual({ scheduled: false });
    expect(cancelCount(api)).toBe(1);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("owner settings repository");
    expect(api.notes[0]).not.toContain("changes the repository settings file");
  });

  test("schedule: a failed cancellation is logged once and the settings note still posts", async () => {
    const api = automergeApi();
    const logs: string[] = [];
    withFiles(api, [renameAway]);
    api.cancelAutoMerge = async () => {
      api.calls.push("cancelAutoMerge");
      throw new Error("cancel boom");
    };
    const result = await scheduleAutomergeForPr(scheduleInput(api, { log: (m: string) => logs.push(m) }));
    expect(result).toEqual({ scheduled: false });
    expect(cancelCount(api)).toBe(1);
    expect(logs.some((m) => m.includes("cancel failed"))).toBe(true);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("changes the repository settings file");
  });

  test("schedule: fresh evidence on a later evaluation schedules after an unresolved rename", async () => {
    const api = automergeApi();
    let current: unknown = [{ filename: "docs/new.md", status: "renamed", additions: 0, deletions: 0, changes: 0 }];
    withFiles(api, current);
    (api as unknown as Record<string, unknown>)["getPRFiles"] = async () => {
      api.calls.push("getPRFiles");
      return current;
    };
    expect(await scheduleAutomergeForPr(scheduleInput(api))).toEqual({ scheduled: false });
    expect(api.notes[0]).toContain("could not be read");
    current = [{ filename: "src/app.ts", status: "modified", additions: 1, deletions: 0, changes: 1 }];
    expect(await scheduleAutomergeForPr(scheduleInput(api))).toEqual({ scheduled: true });
    expect(api.calls).toContain("scheduleAutoMerge");
    expect(cancelCount(api)).toBe(1);
  });

  test("restore: a GitHub rename to the settings file cancels with the edit note, like the plain edit control", async () => {
    for (const files of [
      [renameTo],
      [{ filename: ".jumi.yml", status: "modified", additions: 2, deletions: 0, changes: 2 }],
    ]) {
      const api = automergeApi();
      withFiles(api, files);
      await ensureAutomergeAfterPush(restoreRenameInput(api));
      expect(api.calls).not.toContain("scheduleAutoMerge");
      expect(cancelCount(api)).toBe(1);
      expect(api.notes).toHaveLength(1);
      expect(api.notes[0]).toContain("cancelled");
      expect(api.notes[0]).toContain(".jumi.yml");
    }
  });

  test("restore: a GitHub rename away from the settings file (adapter output) cancels with the edit note", async () => {
    const api = automergeApi();
    withFiles(api, await githubAdapterFiles([renameAway]));
    await ensureAutomergeAfterPush(restoreRenameInput(api));
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(cancelCount(api)).toBe(1);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("cancelled");
    expect(api.notes[0]).toContain(".jumi.yml");
  });

  test("restore: a destination-only rename to the settings file is readable settings evidence", async () => {
    const api = automergeApi();
    withFiles(
      api,
      await giteaAdapterFiles([{ filename: ".jumi.yml", status: "renamed", additions: 0, deletions: 0, changes: 0 }])
    );
    await ensureAutomergeAfterPush(restoreRenameInput(api));
    expect(cancelCount(api)).toBe(1);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("cancelled");
  });

  test("restore: an unrelated rename with two known paths restores as ordinary evidence", async () => {
    const api = automergeApi();
    withFiles(api, [
      {
        filename: "docs/new.md",
        previous_filename: "docs/old.md",
        status: "renamed",
        additions: 0,
        deletions: 0,
        changes: 0,
      },
    ]);
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index });
    };
    api.getRepo = async () => {
      api.calls.push("getRepo");
      return {
        name: "demo",
        full_name: "kirmanak/demo",
        html_url: "https://github.com/kirmanak/demo",
        clone_url: "https://github.com/kirmanak/demo.git",
        default_branch: "main",
        owner: { login: "kirmanak" },
        allowAutoMerge: true,
        allowSquashMerge: true,
      };
    };
    await ensureAutomergeAfterPush(restoreRenameInput(api));
    expect(api.calls).toContain("scheduleAutoMerge");
    expect(cancelCount(api)).toBe(0);
    expect(api.notes).toEqual([]);
  });

  test("restore: unresolved evidence cancels once, stays silent, and skips the strict-refresh exception", async () => {
    const api = automergeApi();
    withFiles(api, [{ filename: "docs/new.md", status: "renamed", additions: 0, deletions: 0, changes: 0 }]);
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return {
        ...makePR({ number: index }),
        autoMergeEnabled: true,
        autoMergeEnabledBy: { login: "alice", type: "User" },
      };
    };
    await ensureAutomergeAfterPush(restoreRenameInput(api, { strictRefreshMergeOnly: true }));
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(cancelCount(api)).toBe(1);
    expect(api.notes).toEqual([]);
  });

  test("restore: unresolved evidence keeps the owner-denial note when the owner is denied", async () => {
    const api = automergeApi();
    withFiles(api, [{ filename: "docs/new.md", status: "renamed", additions: 0, deletions: 0, changes: 0 }]);
    await ensureAutomergeAfterPush(
      restoreRenameInput(api, { ownerLoad: { state: "invalid", error: "bad owner file" }, ownerRequired: false })
    );
    expect(cancelCount(api)).toBe(1);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("did not start work");
  });

  test("restore: a previously unarmed GitHub pull returns silently before any file read", async () => {
    for (const files of [
      [renameAway],
      [{ filename: "docs/new.md", status: "renamed", additions: 0, deletions: 0, changes: 0 }],
    ]) {
      const api = automergeApi();
      withFiles(api, files);
      await ensureAutomergeAfterPush(restoreRenameInput(api, { wasScheduled: false }));
      expect(api.calls).toEqual([]);
      expect(api.notes).toEqual([]);
    }
  });

  test("restore: the owner-config repository rule wins over a settings rename before the strict-refresh check", async () => {
    const api = automergeApi();
    withFiles(api, [renameAway]);
    await ensureAutomergeAfterPush(
      restoreRenameInput(api, {
        repo: ".jumi",
        automergeRepos: ["kirmanak/.jumi"],
        strictRefreshMergeOnly: true,
      })
    );
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(cancelCount(api)).toBe(1);
    expect(api.notes).toEqual([]);
  });

  test("restore: Gitea posts the settings note only on confirmed removal of a rename-away schedule", async () => {
    const removedApi = automergeApi();
    withFiles(removedApi, [renameAway]);
    removedApi.cancelAutoMerge = async () => {
      removedApi.calls.push("cancelAutoMerge");
      return true;
    };
    await ensureAutomergeAfterPush(restoreRenameInput(removedApi, { forgeKind: "gitea", wasScheduled: false }));
    expect(cancelCount(removedApi)).toBe(1);
    expect(removedApi.notes).toHaveLength(1);
    expect(removedApi.notes[0]).toContain("cancelled");

    const absentApi = automergeApi();
    withFiles(absentApi, [renameAway]);
    absentApi.cancelAutoMerge = async () => {
      absentApi.calls.push("cancelAutoMerge");
      return false;
    };
    await ensureAutomergeAfterPush(restoreRenameInput(absentApi, { forgeKind: "gitea", wasScheduled: false }));
    expect(cancelCount(absentApi)).toBe(1);
    expect(absentApi.notes).toEqual([]);
  });

  test("restore: a failed Gitea cancellation for a settings rename stays silent and is logged", async () => {
    const api = automergeApi();
    const logs: string[] = [];
    withFiles(api, [renameAway]);
    api.cancelAutoMerge = async () => {
      api.calls.push("cancelAutoMerge");
      throw new Error("cancel boom");
    };
    await ensureAutomergeAfterPush(
      restoreRenameInput(api, { forgeKind: "gitea", wasScheduled: false, log: (m: string) => logs.push(m) })
    );
    expect(cancelCount(api)).toBe(1);
    expect(api.notes).toEqual([]);
    expect(logs.some((m) => m.includes("cancel failed"))).toBe(true);
  });

  test("restore: fresh evidence on a later evaluation handles a settings rename after an unresolved one", async () => {
    const api = automergeApi();
    let current: unknown = [{ filename: "docs/new.md", status: "renamed", additions: 0, deletions: 0, changes: 0 }];
    (api as unknown as Record<string, unknown>)["getPRFiles"] = async () => {
      api.calls.push("getPRFiles");
      return current;
    };
    await ensureAutomergeAfterPush(restoreRenameInput(api));
    expect(cancelCount(api)).toBe(1);
    expect(api.notes).toEqual([]);
    current = [renameAway];
    await ensureAutomergeAfterPush(restoreRenameInput(api));
    expect(cancelCount(api)).toBe(2);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("cancelled");
  });
});

describe("automerge override labels", () => {
  function labelInput(api: ReturnType<typeof automergeApi>, overrides: Record<string, unknown> = {}) {
    return {
      api,
      forgeKind: "gitea" as const,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: undefined as readonly string[] | undefined,
      botUsername: "jumi",
      log: () => undefined,
      ...overrides,
    };
  }

  function withPrLabels(api: ReturnType<typeof automergeApi>, labels: Array<string | { name?: string }>) {
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: labels as never });
    };
  }

  function withTimeline(
    api: ReturnType<typeof automergeApi>,
    events: Array<{ label?: string | { name?: string }; actor?: string; user?: string; event?: string; type?: string }>
  ) {
    (api as unknown as Record<string, unknown>)["listIssueTimeline"] = async () => {
      api.calls.push("listIssueTimeline");
      return events.map((entry) => ({
        ...(entry.event ? { event: entry.event } : {}),
        ...(entry.type ? { type: entry.type } : {}),
        ...(entry.label !== undefined ? { label: entry.label } : {}),
        ...(entry.actor ? { actor: { login: entry.actor } } : {}),
        ...(entry.user ? { user: { login: entry.user } } : {}),
      }));
    };
  }

  test("unset deployer list still opts in by file alone", async () => {
    const api = automergeApi();
    api.scheduleAutoMerge = async () => {
      api.calls.push("scheduleAutoMerge");
    };
    const result = await scheduleAutomergeForPr(labelInput(api, { automergeRepos: undefined }));
    expect(result).toEqual({ scheduled: true });
    expect(api.calls).toContain("scheduleAutoMerge");
  });

  test("non-empty deployer list still narrows even with the file on", async () => {
    const api = automergeApi();
    const logs: string[] = [];
    const result = await scheduleAutomergeForPr(
      labelInput(api, { automergeRepos: ["other/repo"], log: (m: string) => logs.push(m) })
    );
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("JUMI_AUTOMERGE_REPOS");
    expect(logs.filter((m) => m.includes("not in deployment allowlist"))).toHaveLength(1);
  });

  test("switch off schedules nothing; automerge label gets the disabled note", async () => {
    const api = automergeApi();
    withPrLabels(api, ["automerge"]);
    withTimeline(api, [{ label: "automerge", actor: "alice", event: "labeled" }]);
    const result = await scheduleAutomergeForPr(labelInput(api, { automergeEnabled: false }));
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("turned off");
  });

  test("label on issue copied to PR and scheduled with automerge:false", async () => {
    const api = automergeApi();
    api.getIssue = async () => {
      api.calls.push("getIssue");
      return { labels: ["automerge"], number: 12 } as never;
    };
    withTimeline(api, [{ label: "automerge", actor: "alice", event: "labeled" }]);
    const added: string[] = [];
    api.addIssueLabel = async (_o: string, _r: string, _n: number, label: string) => {
      api.calls.push("addIssueLabel");
      added.push(label);
      return {};
    };
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: ["automerge"] as never });
    };
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    api.scheduleAutoMerge = async () => {
      api.calls.push("scheduleAutoMerge");
    };
    const { scheduleAutomergeForNewPr } = await import("../src/automerge.ts");
    const result = await scheduleAutomergeForNewPr({
      ...labelInput(api, { issueNumber: 12 }),
      baseBranch: "main",
    } as never);
    expect(added).toEqual(["automerge"]);
    expect(result).toEqual({ scheduled: true });
    expect(api.calls).toContain("scheduleAutoMerge");
  });

  test("no_automerge with automerge:true does not schedule", async () => {
    const api = automergeApi();
    withPrLabels(api, ["no-automerge"]);
    const result = await scheduleAutomergeForPr(labelInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toEqual([]);
  });

  test("both labels do not schedule with a conflict note", async () => {
    const api = automergeApi();
    withPrLabels(api, ["automerge", "no-automerge"]);
    withTimeline(api, [{ label: "automerge", actor: "alice", event: "labeled" }]);
    const result = await scheduleAutomergeForPr(labelInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("both");
  });

  test("automerge by an untrusted sender does not schedule with a note", async () => {
    const api = automergeApi();
    withPrLabels(api, ["automerge"]);
    withTimeline(api, [{ label: "automerge", actor: "mallory", event: "labeled" }]);
    api.getCollaboratorPermission = async () => ({ permission: "read" });
    const result = await scheduleAutomergeForPr(labelInput(api, { trustedSenderLogins: ["alice"] }));
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("may not turn auto-merge on");
  });

  test("unreadable labeller fails closed with a note", async () => {
    const api = automergeApi();
    withPrLabels(api, ["automerge"]);
    // No listIssueTimeline: history unreadable.
    const result = await scheduleAutomergeForPr(labelInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("could not be read");
  });

  test("adding the label schedules; removing it cancels", async () => {
    const { handleAutomergeLabelChange } = await import("../src/automerge.ts");
    const api = automergeApi();
    withPrLabels(api, [{ name: "automerge" }]);
    withTimeline(api, [{ label: "automerge", actor: "alice", event: "labeled" }]);
    api.scheduleAutoMerge = async () => {
      api.calls.push("scheduleAutoMerge");
    };
    const scheduled = await handleAutomergeLabelChange({
      ...labelInput(api, { baseBranch: "main" }),
      forgeKind: "gitea",
    } as never);
    expect(scheduled.action).toBe("scheduled");
    expect(api.calls).toContain("scheduleAutoMerge");

    const api2 = automergeApi();
    api2.getRepoFile = async () => {
      api2.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    api2.getPR = async (_o: string, _r: string, index: number) => {
      api2.calls.push("getPR");
      return makePR({ number: index, labels: [] as never });
    };
    api2.cancelAutoMerge = async () => {
      api2.calls.push("cancelAutoMerge");
      return true;
    };
    const cancelled = await handleAutomergeLabelChange({
      ...labelInput(api2, { baseBranch: "main" }),
      forgeKind: "gitea",
    } as never);
    expect(cancelled.action).toBe("cancelled");
    expect(api2.calls).toContain("cancelAutoMerge");
  });

  test("a gate refusal still wins with the label present", async () => {
    const api = automergeApi();
    withPrLabels(api, ["automerge"]);
    withTimeline(api, [{ label: "automerge", actor: "alice", event: "labeled" }]);
    api.getBranch = async () => {
      api.calls.push("getBranch");
      return { protected: true, enableStatusCheck: true, requiredContexts: ["ci/build"] };
    };
    const result = await scheduleAutomergeForPr(labelInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain(JUMI_REVIEW_CONTEXT);
  });

  test("custom label names from .jumi.yml decide", async () => {
    const api = automergeApi();
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\nautomerge_label: ship-it\nno_automerge_label: hold\n" };
    };
    withPrLabels(api, ["SHIP-IT"]);
    withTimeline(api, [{ label: "ship-it", actor: "alice", event: "labeled" }]);
    api.scheduleAutoMerge = async () => {
      api.calls.push("scheduleAutoMerge");
    };
    const result = await scheduleAutomergeForPr(labelInput(api));
    expect(result).toEqual({ scheduled: true });

    const api2 = automergeApi();
    api2.getRepoFile = async () => {
      api2.calls.push("getRepoFile");
      return { found: true, content: "automerge: true\nautomerge_label: ship-it\nno_automerge_label: hold\n" };
    };
    api2.getPR = async (_o: string, _r: string, index: number) => {
      api2.calls.push("getPR");
      return makePR({ number: index, labels: ["hold"] as never });
    };
    const held = await scheduleAutomergeForPr(labelInput(api2));
    expect(held).toEqual({ scheduled: false });
    expect(api2.calls).not.toContain("scheduleAutoMerge");
  });
});

describe("router mailbox automerge label path", () => {
  function jumiPr(api: ReturnType<typeof automergeApi>, labels: Array<string | { name?: string }>, index = 3) {
    api.getPR = async (_o: string, _r: string, n: number) => {
      api.calls.push("getPR");
      return makePR({
        number: n || index,
        user: makeUser({ login: "jumi" }),
        head: makeBranch({ ref: "jumi/issue-12-foo", sha: "headsha" }),
        title: "Jumi: fix the thing",
        body: "Fixes #12",
        labels: labels as never,
      });
    };
  }

  function labelWebhookBody(action: string, label: string, sender = "alice", prNumber = 3) {
    return new TextEncoder().encode(
      JSON.stringify({
        action,
        repository: {
          full_name: "kirmanak/demo",
          default_branch: "main",
          html_url: "https://gitea.example.test/kirmanak/demo",
          clone_url: "https://gitea.example.test/kirmanak/demo.git",
        },
        label: { name: label },
        sender: { login: sender },
        pull_request: { number: prNumber },
      })
    );
  }

  function webhookPolicy(overrides: Record<string, unknown> = {}) {
    return {
      giteaUrl: "https://gitea.example.test",
      allowedOrgs: ["kirmanak"],
      allowedRepos: [] as string[],
      botUsername: "jumi",
      forgeKind: "gitea",
      ...overrides,
    };
  }

  test("mailbox forwards the five label-path forge methods", async () => {
    const { workerMailboxApi } = await import("../src/server.ts");
    const api = automergeApi();
    (api as unknown as Record<string, unknown>)["listIssueTimeline"] = async () => {
      api.calls.push("listIssueTimeline");
      return [];
    };
    const mailbox = workerMailboxApi(api as never);
    expect(typeof mailbox?.getBranch).toBe("function");
    expect(typeof mailbox?.scheduleAutoMerge).toBe("function");
    expect(typeof mailbox?.cancelAutoMerge).toBe("function");
    expect(typeof mailbox?.getPRFiles).toBe("function");
    expect(typeof mailbox?.listIssueTimeline).toBe("function");
    await mailbox?.getBranch?.("o", "r", "main");
    await mailbox?.getPRFiles?.("o", "r", 3);
    await mailbox?.listIssueTimeline?.("o", "r", 3);
    expect(api.calls).toContain("getBranch");
    expect(api.calls).toContain("getPRFiles");
    expect(api.calls).toContain("listIssueTimeline");

    const bare = automergeApi();
    delete (bare as unknown as Record<string, unknown>)["getBranch"];
    delete (bare as unknown as Record<string, unknown>)["scheduleAutoMerge"];
    delete (bare as unknown as Record<string, unknown>)["cancelAutoMerge"];
    delete (bare as unknown as Record<string, unknown>)["getPRFiles"];
    const bareMailbox = workerMailboxApi(bare as never);
    expect(bareMailbox?.getBranch).toBeUndefined();
    expect(bareMailbox?.scheduleAutoMerge).toBeUndefined();
    expect(bareMailbox?.cancelAutoMerge).toBeUndefined();
    expect(bareMailbox?.getPRFiles).toBeUndefined();
    expect(bareMailbox?.listIssueTimeline).toBeUndefined();
  });

  test("label add through the mailbox schedules even with automerge:false", async () => {
    const { workerMailboxApi } = await import("../src/server.ts");
    const { tryHandleAutomergeLabelEvent } = await import("../src/automerge_webhook.ts");
    const api = automergeApi();
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    jumiPr(api, ["automerge"]);
    (api as unknown as Record<string, unknown>)["listIssueTimeline"] = async () => {
      api.calls.push("listIssueTimeline");
      return [{ event: "labeled", label: "automerge", actor: { login: "alice" } }];
    };
    api.scheduleAutoMerge = async () => {
      api.calls.push("scheduleAutoMerge");
    };
    const mailbox = workerMailboxApi(api as never);
    const handled = await tryHandleAutomergeLabelEvent({
      rawBody: labelWebhookBody("labeled", "automerge"),
      policy: webhookPolicy(),
      api: mailbox as never,
      log: () => undefined,
    });
    expect(handled).toEqual({ handled: true, reason: expect.stringContaining("scheduled") });
    expect(api.calls).toContain("scheduleAutoMerge");
  });

  test("label remove through the mailbox cancels", async () => {
    const { workerMailboxApi } = await import("../src/server.ts");
    const { handleAutomergeLabelChange } = await import("../src/automerge.ts");
    const api = automergeApi();
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    jumiPr(api, []);
    api.cancelAutoMerge = async () => {
      api.calls.push("cancelAutoMerge");
      return true;
    };
    const mailbox = workerMailboxApi(api as never);
    const result = await handleAutomergeLabelChange({
      api: mailbox as never,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: undefined,
      botUsername: "jumi",
      log: () => undefined,
    } as never);
    expect(result.action).toBe("cancelled");
    expect(api.calls).toContain("cancelAutoMerge");
  });

  test("disabled switch posts the disabled note through the mailbox instead of falling through", async () => {
    const { workerMailboxApi } = await import("../src/server.ts");
    const { handleAutomergeLabelChange } = await import("../src/automerge.ts");
    const { tryHandleAutomergeLabelEvent } = await import("../src/automerge_webhook.ts");
    const api = automergeApi();
    jumiPr(api, ["automerge"]);
    const mailbox = workerMailboxApi(api as never);
    const result = await handleAutomergeLabelChange({
      api: mailbox as never,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: undefined,
      automergeEnabled: false,
      botUsername: "jumi",
      log: () => undefined,
    } as never);
    expect(result.action).toBe("deployment-blocked");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("turned off");

    const api2 = automergeApi();
    jumiPr(api2, ["automerge"]);
    const mailbox2 = workerMailboxApi(api2 as never);
    const handled = await tryHandleAutomergeLabelEvent({
      rawBody: labelWebhookBody("labeled", "automerge"),
      policy: webhookPolicy({ automergeEnabled: false }),
      api: mailbox2 as never,
      log: () => undefined,
    });
    expect(handled.handled).toBe(true);
    expect(api2.notes).toHaveLength(1);
    expect(api2.notes[0]).toContain("turned off");
    if (handled.handled) expect(handled.reason).toContain("deployment-blocked");
  });
});

describe("suggestion hold does not change scheduling", () => {
  test("suggestions_hold_merge: false still schedules", async () => {
    const api = automergeApi({
      getRepoFile: async () => ({ found: true, content: "automerge: true\nsuggestions_hold_merge: false\n" }),
    });
    api.scheduleAutoMerge = async () => {
      api.calls.push("scheduleAutoMerge");
      api.scheduled.push({});
    };
    const result = await scheduleAutomergeForPr({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(result).toEqual({ scheduled: true });
    expect(api.scheduled).toHaveLength(1);
  });
});

describe("gitea refused schedule retry after push", () => {
  function refusedBody(detail = "405: Please try again later"): string {
    return (
      `Jumi tried to schedule auto-merge on this pull request but the forge refused (${detail}). ` +
      `Jumi tries again after its next push or its next follow-up round (for example after a maintainer reply); otherwise a person merges once reviews and CI are green.\n` +
      AUTOMERGE_REFUSED_MARKER
    );
  }

  function withRefusedSticky(api: ReturnType<typeof automergeApi>, body: string) {
    (api as unknown as Record<string, unknown>)["listIssueComments"] = async () => {
      api.calls.push("listIssueComments");
      return [{ id: 1, body: `${AUTOMERGE_NOTE_MARKER}\n${body}`, user: { login: "jumi" } }];
    };
  }

  function withNoSticky(api: ReturnType<typeof automergeApi>) {
    (api as unknown as Record<string, unknown>)["listIssueComments"] = async () => {
      api.calls.push("listIssueComments");
      return [];
    };
  }

  test("refused at open, then conflict push schedules and clears the note", async () => {
    const openApi = automergeApi();
    openApi.scheduleAutoMerge = async () => {
      openApi.calls.push("scheduleAutoMerge");
      throw new Error(
        'Gitea API POST https://gitea.example.test/api/v1/repos/kirmanak/demo/pulls/3/merge → 405: {"message":"Please try again later"}'
      );
    };
    const openResult = await scheduleAutomergeForPr({
      api: openApi,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(openResult).toEqual({ scheduled: false });
    expect(openApi.notes).toHaveLength(1);
    expect(openApi.notes[0]).toContain(AUTOMERGE_REFUSED_MARKER);
    expect(openApi.notes[0]).toContain("405: Please try again later");
    expect(openApi.notes[0]).not.toContain("https://");

    const pushApi = automergeApi();
    withRefusedSticky(pushApi, refusedBody());
    pushApi.scheduleAutoMerge = async () => {
      pushApi.calls.push("scheduleAutoMerge");
      pushApi.scheduled.push({});
    };
    await ensureAutomergeAfterPush({
      api: pushApi,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: false,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(pushApi.calls.filter((call) => call === "scheduleAutoMerge")).toHaveLength(1);
    expect(pushApi.notes).toHaveLength(1);
    expect(pushApi.notes[0]).toContain("Auto-merge is now scheduled");
  });

  test("refused twice keeps the refused marker with the new reason", async () => {
    const pushApi = automergeApi();
    withRefusedSticky(pushApi, refusedBody("405: Please try again later"));
    pushApi.scheduleAutoMerge = async () => {
      pushApi.calls.push("scheduleAutoMerge");
      throw new Error(
        'Gitea API POST https://gitea.example.test/api/v1/repos/kirmanak/demo/pulls/3/merge → 405: {"message":"Please try again later"}'
      );
    };
    await ensureAutomergeAfterPush({
      api: pushApi,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: false,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(pushApi.calls.filter((call) => call === "scheduleAutoMerge")).toHaveLength(1);
    expect(pushApi.notes).toHaveLength(1);
    expect(pushApi.notes[0]).toContain(AUTOMERGE_REFUSED_MARKER);
    expect(pushApi.notes[0]).toContain("405: Please try again later");
  });

  test("no refused note means no schedule call", async () => {
    const api = automergeApi();
    withNoSticky(api);
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: ["automerge"] as never });
    };
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: false,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toEqual([]);

    const otherApi = automergeApi();
    (otherApi as unknown as Record<string, unknown>)["listIssueComments"] = async () => {
      otherApi.calls.push("listIssueComments");
      return [
        {
          id: 2,
          body: `${AUTOMERGE_NOTE_MARKER}\nJumi did not schedule auto-merge: the labeller could not be read.`,
          user: { login: "jumi" },
        },
      ];
    };
    otherApi.getPR = async (_o: string, _r: string, index: number) => {
      otherApi.calls.push("getPR");
      return makePR({ number: index, labels: ["automerge"] as never });
    };
    await ensureAutomergeAfterPush({
      api: otherApi,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: false,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(otherApi.calls).not.toContain("scheduleAutoMerge");
    expect(otherApi.notes).toEqual([]);
  });

  test("refused note plus no_automerge label runs the cancel path without scheduling", async () => {
    const api = automergeApi();
    withRefusedSticky(api, refusedBody());
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: ["automerge", "no-automerge"] as never });
    };
    api.cancelAutoMerge = async () => {
      api.calls.push("cancelAutoMerge");
      return true;
    };
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: false,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.calls).toContain("cancelAutoMerge");
  });

  test("refused note plus untrusted labeller posts the untrusted note without scheduling", async () => {
    const api = automergeApi();
    withRefusedSticky(api, refusedBody());
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: ["automerge"] as never });
    };
    (api as unknown as Record<string, unknown>)["listIssueTimeline"] = async () => {
      api.calls.push("listIssueTimeline");
      return [{ event: "labeled", label: "automerge", actor: { login: "mallory" } }];
    };
    api.getCollaboratorPermission = async () => ({ permission: "read" });
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: false,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      trustedSenderLogins: ["alice"],
      issueNumber: 12,
      log: () => undefined,
    });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("may not turn auto-merge on");
    expect(api.notes[0]).not.toContain(AUTOMERGE_REFUSED_MARKER);
  });

  test("refused markers without the bot author never trigger a schedule", async () => {
    for (const comments of [
      [{ id: 1, body: `${AUTOMERGE_NOTE_MARKER}\n${refusedBody()}` }],
      [{ id: 1, body: `${AUTOMERGE_NOTE_MARKER}\n${refusedBody()}`, user: { login: "someone-else" } }],
    ]) {
      const api = automergeApi();
      (api as unknown as Record<string, unknown>)["listIssueComments"] = async () => {
        api.calls.push("listIssueComments");
        return comments;
      };
      api.getPR = async (_o: string, _r: string, index: number) => {
        api.calls.push("getPR");
        return makePR({ number: index, labels: ["automerge"] as never });
      };
      await ensureAutomergeAfterPush({
        api,
        forgeKind: "gitea",
        owner: "kirmanak",
        repo: "demo",
        prNumber: 3,
        wasScheduled: false,
        automergeRepos: ["kirmanak/demo"],
        botUsername: "jumi",
        log: () => undefined,
      });
      expect(api.calls).not.toContain("scheduleAutoMerge");
      expect(api.notes).toEqual([]);
    }
  });

  test("missing file, refused note, trusted automerge label via issue schedules and clears the note", async () => {
    const api = automergeApi();
    withRefusedSticky(api, refusedBody());
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: false };
    };
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: ["automerge"] as never });
    };
    (api as unknown as Record<string, unknown>)["listIssueTimeline"] = async (
      _o: string,
      _r: string,
      index: number
    ) => {
      api.calls.push("listIssueTimeline");
      if (index === 12) return [{ event: "labeled", label: "automerge", actor: { login: "alice" } }];
      return [{ event: "labeled", label: "automerge", actor: { login: "jumi" } }];
    };
    api.scheduleAutoMerge = async () => {
      api.calls.push("scheduleAutoMerge");
      api.scheduled.push({});
    };
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: false,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      issueNumber: 12,
      log: () => undefined,
    });
    expect(api.calls.filter((call) => call === "scheduleAutoMerge")).toHaveLength(1);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("Auto-merge is now scheduled");
  });

  test("missing file, refused note, no automerge label schedules nothing", async () => {
    const api = automergeApi();
    withRefusedSticky(api, refusedBody());
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: false };
    };
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: [] as never });
    };
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: false,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      issueNumber: 12,
      log: () => undefined,
    });
    expect(api.calls).not.toContain("scheduleAutoMerge");
  });

  test("missing file, refused note, no-automerge label runs the cancel path without scheduling", async () => {
    const api = automergeApi();
    withRefusedSticky(api, refusedBody());
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: false };
    };
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: ["no-automerge"] as never });
    };
    api.cancelAutoMerge = async () => {
      api.calls.push("cancelAutoMerge");
      return true;
    };
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: false,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.calls).toContain("cancelAutoMerge");
  });

  test("missing file, no refused sticky, automerge label schedules nothing", async () => {
    const api = automergeApi();
    withNoSticky(api);
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: false };
    };
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: ["automerge"] as never });
    };
    (api as unknown as Record<string, unknown>)["listIssueTimeline"] = async () => {
      api.calls.push("listIssueTimeline");
      return [{ event: "labeled", label: "automerge", actor: { login: "alice" } }];
    };
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: false,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      issueNumber: 12,
      log: () => undefined,
    });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toEqual([]);
  });

  test("invalid file, refused note schedules nothing without throwing", async () => {
    const api = automergeApi();
    withRefusedSticky(api, refusedBody());
    api.getRepoFile = async (_o: string, repo: string) => {
      api.calls.push("getRepoFile");
      if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: "automerge: false\n" };
      return { found: true, content: "automerge: yes-please\n" };
    };
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: ["automerge"] as never });
    };
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: false,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(api.calls).not.toContain("scheduleAutoMerge");
  });
});

describe("PR base branch required checks diverge from default", () => {
  function branchState(requiresReview: boolean) {
    return requiresReview
      ? { protected: true, enableStatusCheck: true, requiredContexts: [JUMI_REVIEW_CONTEXT] }
      : { protected: true, enableStatusCheck: true, requiredContexts: ["ci/build"] };
  }

  function keyBranchByName(
    api: ReturnType<typeof automergeApi>,
    mainRequires: boolean,
    releaseRequires: boolean,
    seen: string[]
  ) {
    api.getBranch = async (_o: string, _r: string, branch: string) => {
      api.calls.push("getBranch");
      seen.push(branch);
      if (branch === "release-1") return branchState(releaseRequires);
      return branchState(mainRequires);
    };
  }

  function prOnBase(api: ReturnType<typeof automergeApi>, baseRef: string | undefined) {
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      const pr = makePR({ number: index });
      if (baseRef === undefined) return { ...pr, base: undefined as never };
      return { ...pr, base: makeBranch({ label: `kirmanak:${baseRef}`, ref: baseRef, sha: "basesha" }) };
    };
  }

  function captureSettingsRef(api: ReturnType<typeof automergeApi>, seenRefs: string[]) {
    api.getRepoFile = async (_o: string, repo: string, _p: string, ref: string) => {
      api.calls.push("getRepoFile");
      // Owner reads resolve against the settings repositories (`<owner>/.jumi`
      // first, `<owner>/jumi-config` as the alias); they never count as the
      // repository file this helper tracks.
      if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: "automerge: false\n" };
      seenRefs.push(ref);
      return { found: true, content: "automerge: true\n" };
    };
  }

  test("schedule: PR into main schedules while release-1 stays closed", async () => {
    const closedApi = automergeApi();
    const closedBranches: string[] = [];
    const closedRefs: string[] = [];
    keyBranchByName(closedApi, true, false, closedBranches);
    prOnBase(closedApi, "release-1");
    captureSettingsRef(closedApi, closedRefs);
    const closed = await scheduleAutomergeForPr({
      api: closedApi,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(closed).toEqual({ scheduled: false });
    expect(closedApi.calls).not.toContain("scheduleAutoMerge");
    expect(closedBranches).toEqual(["release-1"]);
    expect(closedRefs).toEqual(["main"]);
    expect(closedApi.notes).toHaveLength(1);
    expect(closedApi.notes[0]).toContain("`release-1`");
    expect(closedApi.notes[0]).toContain(JUMI_REVIEW_CONTEXT);

    const openApi = automergeApi();
    const openBranches: string[] = [];
    const openRefs: string[] = [];
    keyBranchByName(openApi, true, false, openBranches);
    prOnBase(openApi, "main");
    captureSettingsRef(openApi, openRefs);
    openApi.scheduleAutoMerge = async () => {
      openApi.calls.push("scheduleAutoMerge");
    };
    const open = await scheduleAutomergeForPr({
      api: openApi,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(open).toEqual({ scheduled: true });
    expect(openBranches).toEqual(["main"]);
    expect(openRefs).toEqual(["main"]);
  });

  test("schedule: PR into release-1 schedules while main stays closed", async () => {
    const openApi = automergeApi();
    const openBranches: string[] = [];
    const openRefs: string[] = [];
    keyBranchByName(openApi, false, true, openBranches);
    prOnBase(openApi, "release-1");
    captureSettingsRef(openApi, openRefs);
    openApi.scheduleAutoMerge = async () => {
      openApi.calls.push("scheduleAutoMerge");
    };
    const open = await scheduleAutomergeForPr({
      api: openApi,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(open).toEqual({ scheduled: true });
    expect(openBranches).toEqual(["release-1"]);
    expect(openRefs).toEqual(["main"]);

    const closedApi = automergeApi();
    const closedBranches: string[] = [];
    keyBranchByName(closedApi, false, true, closedBranches);
    prOnBase(closedApi, "main");
    const closed = await scheduleAutomergeForPr({
      api: closedApi,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(closed).toEqual({ scheduled: false });
    expect(closedApi.calls).not.toContain("scheduleAutoMerge");
    expect(closedBranches).toEqual(["main"]);
    expect(closedApi.notes).toHaveLength(1);
    expect(closedApi.notes[0]).toContain("`main`");
  });

  test("schedule: explicit prBaseBranch wins over the PR base ref", async () => {
    const api = automergeApi();
    const seen: string[] = [];
    keyBranchByName(api, true, false, seen);
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      const pr = makePR({ number: index });
      return { ...pr, base: makeBranch({ label: "kirmanak:main", ref: "main", sha: "basesha" }) };
    };
    const result = await scheduleAutomergeForPr({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      prBaseBranch: "release-1",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(seen).toEqual(["release-1"]);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("`release-1`");
  });

  test("schedule fails closed when the PR base is missing", async () => {
    const api = automergeApi();
    prOnBase(api, undefined);
    const result = await scheduleAutomergeForPr({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.calls).not.toContain("getBranch");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("base branch requirements could not be read");
  });

  test("schedule fails closed when the PR base branch is unreadable", async () => {
    const api = automergeApi();
    prOnBase(api, "release-1");
    api.getBranch = async () => {
      api.calls.push("getBranch");
      throw new Error("Gitea API → 500");
    };
    const result = await scheduleAutomergeForPr({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("base branch requirements could not be read");
  });

  test("label change validates against the PR base, not the settings ref", async () => {
    const { handleAutomergeLabelChange } = await import("../src/automerge.ts");
    const api = automergeApi();
    const seen: string[] = [];
    keyBranchByName(api, true, false, seen);
    prOnBase(api, "release-1");
    const result = await handleAutomergeLabelChange({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    } as never);
    expect(result.action).toBe("none");
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(seen).toEqual(["release-1"]);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("`release-1`");
  });

  test("gitea refused retry validates against the PR base", async () => {
    const api = automergeApi();
    const seen: string[] = [];
    keyBranchByName(api, true, false, seen);
    prOnBase(api, "release-1");
    (api as unknown as Record<string, unknown>)["listIssueComments"] = async () => {
      api.calls.push("listIssueComments");
      return [
        {
          id: 1,
          body: `${AUTOMERGE_NOTE_MARKER}\nJumi tried to schedule auto-merge but the forge refused (405: retry). Jumi tries again after its next push or its next follow-up round (for example after a maintainer reply); otherwise a person merges once reviews and CI are green.\n${AUTOMERGE_REFUSED_MARKER}`,
          user: { login: "jumi" },
        },
      ];
    };
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: false,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(seen).toEqual(["release-1"]);
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("`release-1`");
  });

  test("github restore validates against the PR base and fails closed when unreadable", async () => {
    const closedApi = automergeApi();
    const closedBranches: string[] = [];
    keyBranchByName(closedApi, true, false, closedBranches);
    closedApi.getPR = async (_o: string, _r: string, index: number) => {
      closedApi.calls.push("getPR");
      const pr = makePR({ number: index });
      return { ...pr, base: makeBranch({ label: "kirmanak:release-1", ref: "release-1", sha: "basesha" }) };
    };
    closedApi.getRepo = async () => {
      closedApi.calls.push("getRepo");
      return {
        name: "demo",
        full_name: "acme/demo",
        html_url: "https://github.com/acme/demo",
        clone_url: "https://github.com/acme/demo.git",
        default_branch: "main",
        owner: { login: "acme" },
        allowAutoMerge: true,
        allowSquashMerge: true,
      };
    };
    await ensureAutomergeAfterPush({
      api: closedApi,
      forgeKind: "github",
      owner: "acme",
      repo: "demo",
      prNumber: 3,
      wasScheduled: true,
      automergeRepos: ["acme/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(closedApi.calls).not.toContain("scheduleAutoMerge");
    expect(closedBranches).toEqual(["release-1"]);
    expect(closedApi.notes).toHaveLength(1);
    expect(closedApi.notes[0]).toContain("did not restore");
    expect(closedApi.notes[0]).toContain("`release-1`");

    const unreadableApi = automergeApi();
    unreadableApi.getPR = async (_o: string, _r: string, index: number) => {
      unreadableApi.calls.push("getPR");
      const pr = makePR({ number: index });
      return { ...pr, base: undefined as never };
    };
    unreadableApi.getRepo = async () => {
      unreadableApi.calls.push("getRepo");
      return {
        name: "demo",
        full_name: "acme/demo",
        html_url: "https://github.com/acme/demo",
        clone_url: "https://github.com/acme/demo.git",
        default_branch: "main",
        owner: { login: "acme" },
        allowAutoMerge: true,
        allowSquashMerge: true,
      };
    };
    await ensureAutomergeAfterPush({
      api: unreadableApi,
      forgeKind: "github",
      owner: "acme",
      repo: "demo",
      prNumber: 3,
      wasScheduled: true,
      automergeRepos: ["acme/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(unreadableApi.calls).not.toContain("scheduleAutoMerge");
    expect(unreadableApi.calls).not.toContain("getBranch");
    expect(unreadableApi.notes).toHaveLength(1);
    expect(unreadableApi.notes[0]).toContain("did not restore");
    expect(unreadableApi.notes[0]).toContain("base branch requirements could not be read");
  });
});

describe("truthful automerge cancellation outcomes", () => {
  test("cancel outcome mapping distinguishes all four results", async () => {
    const { cancelAutomergeScheduleOutcome } = await import("../src/automerge.ts");
    const logs: string[] = [];
    const log = (m: string) => logs.push(m);
    const base = { owner: "o", repo: "r", prNumber: 7, forgeKind: "gitea" as const, log };

    const missing = await cancelAutomergeScheduleOutcome(
      { cancelAutoMerge: undefined } as never,
      base.forgeKind,
      base.owner,
      base.repo,
      base.prNumber,
      log
    );
    expect(missing).toBe("unsupported");

    const removed = await cancelAutomergeScheduleOutcome(
      { cancelAutoMerge: async () => true } as never,
      base.forgeKind,
      base.owner,
      base.repo,
      base.prNumber,
      log
    );
    expect(removed).toBe("removed");

    const absent = await cancelAutomergeScheduleOutcome(
      { cancelAutoMerge: async () => false } as never,
      base.forgeKind,
      base.owner,
      base.repo,
      base.prNumber,
      log
    );
    expect(absent).toBe("absent");

    const voided = await cancelAutomergeScheduleOutcome(
      { cancelAutoMerge: async () => undefined } as never,
      base.forgeKind,
      base.owner,
      base.repo,
      base.prNumber,
      log
    );
    expect(voided).toBe("removed");

    const failed = await cancelAutomergeScheduleOutcome(
      {
        cancelAutoMerge: async () => {
          throw new Error("simulated forge outage");
        },
      } as never,
      base.forgeKind,
      base.owner,
      base.repo,
      base.prNumber,
      log
    );
    expect(failed).toBe("failed");

    expect(logs.some((m) => m.includes("automerge cancelled"))).toBe(true);
    expect(logs.some((m) => m.includes("unsupported"))).toBe(true);
    expect(logs.some((m) => m.includes("nothing to remove"))).toBe(true);
    expect(logs.some((m) => m.includes("cancel failed"))).toBe(true);
    // The legacy "cancelled" line never reports an unsupported or failed cancel.
    expect(logs.filter((m) => m.includes("automerge cancelled")).length).toBe(3);
  });

  test("label-change cancel paths report truthfully and conflict still notes", async () => {
    const { handleAutomergeLabelChange } = await import("../src/automerge.ts");
    const input = (api: ReturnType<typeof automergeApi>) => ({
      api,
      forgeKind: "gitea" as const,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: undefined as readonly string[] | undefined,
      botUsername: "jumi",
      log: () => undefined,
    });

    const failing = automergeApi();
    failing.getRepoFile = async () => {
      failing.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    failing.getPR = async (_o: string, _r: string, index: number) => {
      failing.calls.push("getPR");
      return makePR({ number: index, labels: [] as never });
    };
    failing.cancelAutoMerge = async () => {
      failing.calls.push("cancelAutoMerge");
      throw new Error("simulated forge outage");
    };
    const failed = await handleAutomergeLabelChange(input(failing) as never);
    expect(failed.action).toBe("cancel-failed");

    const absentApi = automergeApi();
    absentApi.getRepoFile = async () => {
      absentApi.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    absentApi.getPR = async (_o: string, _r: string, index: number) => {
      absentApi.calls.push("getPR");
      return makePR({ number: index, labels: [] as never });
    };
    absentApi.cancelAutoMerge = async () => {
      absentApi.calls.push("cancelAutoMerge");
      return false;
    };
    expect((await handleAutomergeLabelChange(input(absentApi) as never)).action).toBe("cancelled");

    const voidApi = automergeApi();
    voidApi.getRepoFile = async () => {
      voidApi.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    voidApi.getPR = async (_o: string, _r: string, index: number) => {
      voidApi.calls.push("getPR");
      return makePR({ number: index, labels: [] as never });
    };
    voidApi.cancelAutoMerge = (async () => undefined) as never;
    expect((await handleAutomergeLabelChange(input(voidApi) as never)).action).toBe("cancelled");

    const bare = automergeApi();
    bare.getRepoFile = async () => {
      bare.calls.push("getRepoFile");
      return { found: true, content: "automerge: false\n" };
    };
    bare.getPR = async (_o: string, _r: string, index: number) => {
      bare.calls.push("getPR");
      return makePR({ number: index, labels: [] as never });
    };
    delete (bare as unknown as Record<string, unknown>)["cancelAutoMerge"];
    expect((await handleAutomergeLabelChange(input(bare) as never)).action).toBe("cancel-unsupported");

    // Conflict path still posts its note even when the cancel fails.
    const conflictFailed = automergeApi();
    conflictFailed.getRepoFile = async () => {
      conflictFailed.calls.push("getRepoFile");
      return { found: true, content: "automerge: true\n" };
    };
    conflictFailed.getPR = async (_o: string, _r: string, index: number) => {
      conflictFailed.calls.push("getPR");
      return makePR({ number: index, labels: ["automerge", "no-automerge"] as never });
    };
    conflictFailed.cancelAutoMerge = async () => {
      conflictFailed.calls.push("cancelAutoMerge");
      throw new Error("simulated forge outage");
    };
    const conflict = await handleAutomergeLabelChange(input(conflictFailed) as never);
    expect(conflict.action).toBe("cancel-failed");
    expect(conflictFailed.notes).toHaveLength(1);
    expect(conflictFailed.notes[0]).toContain("both");
  });

  test("webhook wrapper surfaces cancel-failed and cancel-unsupported", async () => {
    const { workerMailboxApi } = await import("../src/server.ts");
    const { tryHandleAutomergeLabelEvent } = await import("../src/automerge_webhook.ts");
    const body = (action: string, label: string) =>
      new TextEncoder().encode(
        JSON.stringify({
          action,
          repository: {
            full_name: "kirmanak/demo",
            default_branch: "main",
            html_url: "https://gitea.example.test/kirmanak/demo",
            clone_url: "https://gitea.example.test/kirmanak/demo.git",
          },
          label: { name: label },
          sender: { login: "alice" },
          pull_request: { number: 3 },
        })
      );
    const policy = {
      giteaUrl: "https://gitea.example.test",
      allowedOrgs: ["kirmanak"],
      allowedRepos: [] as string[],
      botUsername: "jumi",
      forgeKind: "gitea",
    };

    const failing = automergeApi();
    failing.getRepoFile = async () => ({ found: true, content: "automerge: false\n" });
    failing.getPR = async (_o: string, _r: string, index: number) => {
      failing.calls.push("getPR");
      return makePR({
        number: index,
        user: makeUser({ login: "jumi" }),
        head: makeBranch({ ref: "jumi/issue-12-foo", sha: "headsha" }),
        title: "Jumi: fix the thing",
        body: "Fixes #12",
        labels: [] as never,
      });
    };
    failing.cancelAutoMerge = async () => {
      throw new Error("simulated forge outage");
    };
    const failed = await tryHandleAutomergeLabelEvent({
      rawBody: body("unlabeled", "automerge"),
      policy,
      api: workerMailboxApi(failing as never) as never,
      log: () => undefined,
    });
    expect(failed.handled).toBe(true);
    if (failed.handled) expect(failed.reason).toContain("cancel-failed");

    const bare = automergeApi();
    bare.getRepoFile = async () => ({ found: true, content: "automerge: false\n" });
    bare.getPR = async (_o: string, _r: string, index: number) =>
      makePR({
        number: index,
        user: makeUser({ login: "jumi" }),
        head: makeBranch({ ref: "jumi/issue-12-foo", sha: "headsha" }),
        title: "Jumi: fix the thing",
        body: "Fixes #12",
        labels: [] as never,
      });
    delete (bare as unknown as Record<string, unknown>)["cancelAutoMerge"];
    const unsupported = await tryHandleAutomergeLabelEvent({
      rawBody: body("unlabeled", "automerge"),
      policy,
      api: workerMailboxApi(bare as never) as never,
      log: () => undefined,
    });
    expect(unsupported.handled).toBe(true);
    if (unsupported.handled) expect(unsupported.reason).toContain("cancel-unsupported");
  });

  test("label-change re-read and policy failures report unreadable", async () => {
    const { handleAutomergeLabelChange } = await import("../src/automerge.ts");
    const reReadApi = automergeApi();
    reReadApi.getPR = async () => {
      reReadApi.calls.push("getPR");
      throw new Error("simulated forge outage");
    };
    const reRead = await handleAutomergeLabelChange({
      api: reReadApi,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: undefined,
      botUsername: "jumi",
      log: () => undefined,
    } as never);
    expect(reRead.action).toBe("unreadable");
    expect(reReadApi.calls).not.toContain("cancelAutoMerge");

    const policyApi = automergeApi();
    policyApi.getRepoFile = async (_o: string, repo: string) => {
      policyApi.calls.push("getRepoFile");
      if (repo === ".jumi" || repo === "jumi-config") return { found: false };
      throw new Error("simulated forge outage");
    };
    const policy = await handleAutomergeLabelChange({
      api: policyApi,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: undefined,
      botUsername: "jumi",
      log: () => undefined,
    } as never);
    expect(policy.action).toBe("unreadable");
    expect(policyApi.calls).not.toContain("cancelAutoMerge");
  });
});

describe("review-last turn fencing for automerge schedules (issue #1100)", () => {
  function reviewLastApi() {
    const api = automergeApi();
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: true\nreview_last: true\n" };
    };
    api.getBranch = async () => {
      api.calls.push("getBranch");
      return {
        protected: true,
        strict: true,
        enableStatusCheck: true,
        requiredContexts: [JUMI_REVIEW_CONTEXT],
      };
    };
    return api;
  }

  test("schedule without a slot store never schedules on a strict target", async () => {
    const api = reviewLastApi();
    const result = await scheduleAutomergeForPr(scheduleInput(api));
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("review-last turn");
  });

  test("schedule with the holder slot for the current head schedules", async () => {
    const api = reviewLastApi();
    const result = await scheduleAutomergeForPr({
      ...scheduleInput(api),
      strictRefreshSlots: {
        getSlot: async () => ({ prNumber: 3, headSha: "headsha" }),
      },
    });
    expect(result).toEqual({ scheduled: true });
    expect(api.calls).toContain("scheduleAutoMerge");
  });

  test("schedule with another holder's slot never schedules", async () => {
    const api = reviewLastApi();
    const result = await scheduleAutomergeForPr({
      ...scheduleInput(api),
      strictRefreshSlots: {
        getSlot: async () => ({ prNumber: 4, headSha: "other-sha" }),
      },
    });
    expect(result).toEqual({ scheduled: false });
    expect(api.calls).not.toContain("scheduleAutoMerge");
  });

  test("restore without a slot store never restores on a strict target", async () => {
    const api = reviewLastApi();
    api.getRepo = async () => {
      api.calls.push("getRepo");
      return {
        name: "demo",
        full_name: "kirmanak/demo",
        html_url: "https://github.com/kirmanak/demo",
        clone_url: "https://github.com/kirmanak/demo.git",
        default_branch: "main",
        owner: { login: "kirmanak" },
        allowAutoMerge: true,
        allowSquashMerge: true,
      };
    };
    await ensureAutomergeAfterPush({
      api,
      forgeKind: "github",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: true,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(api.calls).not.toContain("scheduleAutoMerge");
  });

  test("label change without a slot store never schedules on a strict target", async () => {
    const { handleAutomergeLabelChange } = await import("../src/automerge.ts");
    const api = reviewLastApi();
    const result = await handleAutomergeLabelChange({
      api,
      forgeKind: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      baseBranch: "main",
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
    });
    expect(result.action).toBe("none");
    expect(api.calls).not.toContain("scheduleAutoMerge");
  });
});

describe("gitea no-automerge person preserve (#1244)", () => {
  type ScheduleIdentity = { login: string; type?: string };
  type ScheduleEvent = { kind: string; identity?: ScheduleIdentity | string };

  function preserveInput(api: ReturnType<typeof automergeApi>, overrides: Record<string, unknown> = {}) {
    return {
      api,
      forgeKind: "gitea" as const,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      wasScheduled: false,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
      ...overrides,
    };
  }

  function withCustomNoAutomerge(api: ReturnType<typeof automergeApi>, prLabel: string) {
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: true\nno_automerge_label: Hold-Merge\n" };
    };
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: [prLabel] as never });
    };
  }

  function withScheduleTimeline(api: ReturnType<typeof automergeApi>, events: ScheduleEvent[]) {
    (api as unknown as Record<string, unknown>)["listIssueTimeline"] = async () => {
      api.calls.push("listIssueTimeline");
      return events.map((entry) => ({
        type: entry.kind,
        ...(typeof entry.identity === "string"
          ? { actor: entry.identity }
          : entry.identity !== undefined
            ? { user: { ...entry.identity } }
            : {}),
      }));
    };
  }

  test("a person's armed schedule stays armed with zero cancel/schedule calls and zero notes", async () => {
    const identities: ScheduleEvent[] = [
      // Explicit `User` type when the forge reports one.
      { kind: "pull_scheduled_merge", identity: { login: "sampo", type: "User" } },
      // Login-only shape Gitea reports in practice (forge omits `type`).
      { kind: "pull_scheduled_merge", identity: { login: "sampo" } },
      // Bare-string actor shape.
      { kind: "pull_scheduled_merge", identity: "sampo" },
    ];
    for (const event of identities) {
      const api = automergeApi();
      withCustomNoAutomerge(api, "hold-MERGE");
      withScheduleTimeline(api, [event]);
      await ensureAutomergeAfterPush(preserveInput(api));
      expect(api.calls).toContain("listIssueTimeline");
      expect(api.calls).not.toContain("cancelAutoMerge");
      expect(api.calls).not.toContain("scheduleAutoMerge");
      expect(api.notes).toEqual([]);
    }
  });

  test("Jumi-owned, bot, unattributed, and cancelled schedules stay on the cancel path", async () => {
    const cases: Array<{ name: string; events: ScheduleEvent[] }> = [
      { name: "jumi", events: [{ kind: "pull_scheduled_merge", identity: { login: "jumi", type: "User" } }] },
      { name: "jumi-typeless", events: [{ kind: "pull_scheduled_merge", identity: { login: "jumi" } }] },
      {
        name: "bot-type",
        events: [{ kind: "pull_scheduled_merge", identity: { login: "deploy-bot", type: "Bot" } }],
      },
      {
        name: "bot-suffix",
        events: [{ kind: "pull_scheduled_merge", identity: { login: "deploy[bot]", type: "User" } }],
      },
      {
        name: "bot-suffix-typeless",
        events: [{ kind: "pull_scheduled_merge", identity: { login: "deploy[bot]" } }],
      },
      { name: "unattributed", events: [{ kind: "pull_scheduled_merge" }] },
      {
        name: "cancelled",
        events: [
          { kind: "pull_scheduled_merge", identity: { login: "sampo", type: "User" } },
          { kind: "pull_cancel_scheduled_merge", identity: { login: "sampo", type: "User" } },
        ],
      },
    ];
    for (const { events } of cases) {
      const api = automergeApi();
      withCustomNoAutomerge(api, "HOLD-merge");
      withScheduleTimeline(api, events);
      await ensureAutomergeAfterPush(preserveInput(api));
      expect(api.calls).toContain("cancelAutoMerge");
      expect(api.calls).not.toContain("scheduleAutoMerge");
      expect(api.notes).toEqual([]);
    }
  });

  test("a person's schedule with both override labels still cancels with the conflict note", async () => {
    const api = automergeApi();
    api.getRepoFile = async () => {
      api.calls.push("getRepoFile");
      return { found: true, content: "automerge: true\nautomerge_label: ship-it\nno_automerge_label: hold\n" };
    };
    api.getPR = async (_o: string, _r: string, index: number) => {
      api.calls.push("getPR");
      return makePR({ number: index, labels: ["ship-it", "hold"] as never });
    };
    withScheduleTimeline(api, [{ kind: "pull_scheduled_merge", identity: { login: "sampo", type: "User" } }]);
    await ensureAutomergeAfterPush(preserveInput(api));
    expect(api.calls).toContain("cancelAutoMerge");
    expect(api.calls).not.toContain("scheduleAutoMerge");
    expect(api.notes).toHaveLength(1);
    expect(api.notes[0]).toContain("ship-it");
    expect(api.notes[0]).toContain("hold");
  });
});
