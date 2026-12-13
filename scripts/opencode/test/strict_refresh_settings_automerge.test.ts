import { describe, expect, test } from "bun:test";
import { ensureAutomergeAfterPush, pushClaimedBranchWithAutomergeRestore } from "../src/automerge.ts";
import { JUMI_REVIEW_CONTEXT } from "../src/ci.ts";
import type { ClaimedLoop } from "../src/claimed_worktree.ts";
import { GithubAPI } from "../src/github_api.ts";
import { makeComment, makePR } from "./fixtures.ts";

const GITHUB_API_URL = "https://api.github.com";

type NotesApi = {
  calls: string[];
  notes: string[];
};

function settingsPrApi(opts: {
  enabledBy?: { login: string; type?: string } | undefined;
  enabledAfterPush?: boolean;
  mutateOnCancel?: boolean;
}): NotesApi & {
  api: Record<string, unknown>;
  state: { autoMergeEnabled: boolean; enabledBy?: { login: string; type?: string } };
  enableCalls: number;
  disableCalls: number;
} {
  const calls: string[] = [];
  const notes: string[] = [];
  const state: {
    autoMergeEnabled: boolean;
    enabledBy?: { login: string; type?: string };
  } = {
    autoMergeEnabled: opts.enabledAfterPush ?? true,
    ...(opts.enabledBy ? { enabledBy: opts.enabledBy } : {}),
  };
  let enableCalls = 0;
  let disableCalls = 0;
  const api: Record<string, unknown> = {
    getPR: async (_o: string, _r: string, index: number) => {
      calls.push("getPR");
      return {
        ...makePR({ number: index }),
        state: "open",
        merged: false,
        ...(state.autoMergeEnabled ? { autoMergeEnabled: true } : {}),
        ...(state.enabledBy ? { autoMergeEnabledBy: { ...state.enabledBy } } : {}),
      };
    },
    getPRFiles: async () => {
      calls.push("getPRFiles");
      // Root settings file already in the PR; the disjoint target change
      // adds no PR-owned rename, so the PR's own changes stay intact.
      return [{ filename: ".jumi.yml", status: "modified", additions: 2, deletions: 0, changes: 2 }];
    },
    getRepo: async () => {
      calls.push("getRepo");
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
    },
    getRepoFile: async (_o: string, repo: string) => {
      calls.push("getRepoFile");
      if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: "automerge: false\n" };
      return { found: true, content: "automerge: true\n" };
    },
    getBranch: async () => {
      calls.push("getBranch");
      return { protected: true, enableStatusCheck: true, requiredContexts: [JUMI_REVIEW_CONTEXT] };
    },
    getIssue: async () => {
      calls.push("getIssue");
      throw new Error("not used");
    },
    getCollaboratorPermission: async () => ({ permission: "write" }),
    scheduleAutoMerge: async () => {
      calls.push("scheduleAutoMerge");
      enableCalls += 1;
    },
    cancelAutoMerge: async () => {
      calls.push("cancelAutoMerge");
      disableCalls += 1;
      if (opts.mutateOnCancel !== false && state.autoMergeEnabled) {
        state.autoMergeEnabled = false;
      }
      return true;
    },
    findStickyIssueComment: async () => {
      calls.push("findStickyIssueComment");
      return undefined;
    },
    createIssueComment: async (_o: string, _r: string, _n: number, body: string) => {
      calls.push("createIssueComment");
      notes.push(body);
      return makeComment({ body });
    },
    updateIssueComment: async (_o: string, _r: string, id: number, body: string) => {
      calls.push("updateIssueComment");
      notes.push(body);
      return makeComment({ id, body });
    },
    listIssueComments: async () => [],
  };
  return {
    calls,
    notes,
    api,
    state,
    get enableCalls() {
      return enableCalls;
    },
    get disableCalls() {
      return disableCalls;
    },
  };
}

function fakeLoop(onPush: () => void): ClaimedLoop {
  return {
    worktree: "/tmp/strict-refresh-worktree",
    env: {},
    runConfiguredGit: (async (args: string[]) => {
      if (args[0] === "push") onPush();
      if (args[0] === "rev-parse") return "headsha";
      return "";
    }) as ClaimedLoop["runConfiguredGit"],
    refreshGitAuth: (async () => undefined) as ClaimedLoop["refreshGitAuth"],
  } as unknown as ClaimedLoop;
}

function baseInput(api: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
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

describe("strict refresh settings automerge (#1242)", () => {
  test("clean strict refresh leaves a person's squash request armed with no enable/disable or sticky", async () => {
    // Person's native squash request armed before the refresh; the live PR
    // still reports it after the push with a disjoint target change.
    const fake = settingsPrApi({ enabledBy: { login: "kirmanak", type: "User" } });
    let pushes = 0;
    const loop = fakeLoop(() => {
      pushes += 1;
    });
    await pushClaimedBranchWithAutomergeRestore(loop, "jumi/issue-12-fix", {
      api: fake.api as never,
      forgeKind: "github",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 3,
      automergeRepos: ["kirmanak/demo"],
      botUsername: "jumi",
      log: () => undefined,
      strictRefreshMergeOnly: true,
    });
    expect(pushes).toBe(1);
    expect(fake.enableCalls).toBe(0);
    expect(fake.disableCalls).toBe(0);
    expect(fake.calls).not.toContain("scheduleAutoMerge");
    expect(fake.calls).not.toContain("cancelAutoMerge");
    // The original squash request is still active.
    expect(fake.state.autoMergeEnabled).toBe(true);
    const live = (await (fake.api["getPR"] as (o: string, r: string, n: number) => Promise<Record<string, unknown>>)(
      "kirmanak",
      "demo",
      3
    )) as { autoMergeEnabled?: boolean; autoMergeEnabledBy?: { login?: string } };
    expect(live.autoMergeEnabled).toBe(true);
    expect(live.autoMergeEnabledBy?.login).toBe("kirmanak");
    expect(fake.notes.join("\n")).not.toContain("cancelled");
    expect(fake.notes.join("\n")).not.toContain(".jumi.yml");
  });

  test("a request dropped during the push stays off with no re-arm", async () => {
    const fake = settingsPrApi({ enabledBy: { login: "kirmanak", type: "User" }, enabledAfterPush: false });
    // Simulate the forge dropping the schedule on push: the before-push
    // read is armed but every live read after is off.
    let reads = 0;
    const armed = {
      ...makePR({ number: 3 }),
      state: "open",
      merged: false,
      autoMergeEnabled: true,
      autoMergeEnabledBy: { login: "kirmanak", type: "User" },
    };
    const dropped = { ...makePR({ number: 3 }), state: "open", merged: false };
    fake.api["getPR"] = async () => {
      fake.calls.push("getPR");
      reads += 1;
      return (reads <= 1 ? armed : dropped) as never;
    };
    await ensureAutomergeAfterPush(baseInput(fake.api, { strictRefreshMergeOnly: true }) as never);
    expect(fake.enableCalls).toBe(0);
    expect(fake.calls).not.toContain("scheduleAutoMerge");
    const live = (await (fake.api["getPR"] as () => Promise<Record<string, unknown>>)()) as {
      autoMergeEnabled?: boolean;
    };
    expect(live.autoMergeEnabled).not.toBe(true);
  });

  test("an armed Jumi request still follows the cancellation path", async () => {
    const fake = settingsPrApi({ enabledBy: { login: "jumi", type: "User" } });
    await ensureAutomergeAfterPush(baseInput(fake.api, { strictRefreshMergeOnly: true }) as never);
    expect(fake.calls).toContain("cancelAutoMerge");
    expect(fake.calls).not.toContain("scheduleAutoMerge");
    expect(fake.notes).toHaveLength(1);
    expect(fake.notes[0]).toContain("cancelled");
    expect(fake.notes[0]).toContain(".jumi.yml");
  });

  test("a bot enabler still follows the cancellation path", async () => {
    const fake = settingsPrApi({ enabledBy: { login: "some-bot", type: "Bot" } });
    await ensureAutomergeAfterPush(baseInput(fake.api, { strictRefreshMergeOnly: true }) as never);
    expect(fake.calls).toContain("cancelAutoMerge");
    expect(fake.notes).toHaveLength(1);
    expect(fake.notes[0]).toContain("cancelled");
  });

  test("a typeless enabler still follows the cancellation path", async () => {
    // The forge omitting `auto_merge.enabled_by.type` fails closed even
    // for a human login: without an explicit `User` type the request stays
    // on the cancellation path.
    const fake = settingsPrApi({ enabledBy: { login: "kirmanak" } });
    await ensureAutomergeAfterPush(baseInput(fake.api, { strictRefreshMergeOnly: true }) as never);
    expect(fake.calls).toContain("cancelAutoMerge");
    expect(fake.calls).not.toContain("scheduleAutoMerge");
    expect(fake.notes).toHaveLength(1);
    expect(fake.notes[0]).toContain("cancelled");
  });

  test("a typeless bot login without the suffix still follows the cancellation path", async () => {
    // A `Bot`-type enabler whose login lacks a `[bot]` suffix must not
    // survive on the missing `type` alone.
    const fake = settingsPrApi({ enabledBy: { login: "deploy-bot" } });
    await ensureAutomergeAfterPush(baseInput(fake.api, { strictRefreshMergeOnly: true }) as never);
    expect(fake.calls).toContain("cancelAutoMerge");
    expect(fake.calls).not.toContain("scheduleAutoMerge");
    expect(fake.notes).toHaveLength(1);
    expect(fake.notes[0]).toContain("cancelled");
  });

  test("missing enabler information still follows the cancellation path", async () => {
    const fake = settingsPrApi({ enabledBy: undefined });
    await ensureAutomergeAfterPush(baseInput(fake.api, { strictRefreshMergeOnly: true }) as never);
    expect(fake.calls).toContain("cancelAutoMerge");
    expect(fake.calls).not.toContain("scheduleAutoMerge");
    expect(fake.notes).toHaveLength(1);
    expect(fake.notes[0]).toContain("cancelled");
  });

  test("a person's request without the strict-refresh signal still cancels", async () => {
    const fake = settingsPrApi({ enabledBy: { login: "kirmanak", type: "User" } });
    await ensureAutomergeAfterPush(baseInput(fake.api) as never);
    expect(fake.calls).toContain("cancelAutoMerge");
    expect(fake.notes).toHaveLength(1);
    expect(fake.notes[0]).toContain("cancelled");
  });

  test("github adapter surfaces auto_merge.enabled_by", async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (url: RequestInfo | URL) => {
        if (String(url).includes("/pulls/3")) {
          return Response.json({
            number: 3,
            title: "settings pr",
            body: "",
            state: "open",
            html_url: "https://github.com/kirmanak/demo/pull/3",
            user: { login: "jumi" },
            node_id: "node-1",
            auto_merge: { merge_method: "squash", enabled_by: { login: "kirmanak", type: "User" } },
            head: {
              ref: "jumi/issue-12-fix",
              sha: "headsha",
              repo: { full_name: "kirmanak/demo", clone_url: "https://github.com/kirmanak/demo.git" },
            },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            merged_at: null,
            draft: false,
            labels: [],
            created_at: "2026-05-23T00:00:00Z",
            updated_at: "2026-05-23T00:00:00Z",
          });
        }
        return Response.json({});
      }) as unknown as typeof fetch;
      const pr = await new GithubAPI({ token: "token-1" }).getPR("kirmanak", "demo", 3);
      expect(pr.autoMergeEnabled).toBe(true);
      expect(pr.autoMergeEnabledBy).toEqual({ login: "kirmanak", type: "User" });
      expect(`${GITHUB_API_URL}/x`).toContain("api.github.com");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
