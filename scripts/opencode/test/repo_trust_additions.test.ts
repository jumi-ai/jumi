import { describe, expect, test } from "bun:test";
import { isAutomergeLabelAdmitted } from "../src/automerge.ts";
import { requireSenderPush } from "../src/followup_webhook.ts";
import { senderCanSteer } from "../src/permissions.ts";
import {
  effectiveTrustedSenderLogins,
  isOwnerDisallowedKey,
  loadEffectiveTrustedSenderLogins,
  OWNER_DISALLOWED_KEYS,
  parseRepoSettingsText,
  type RepoSettingsLoad,
} from "../src/repo_settings.ts";
import { maybeTakeoverPr } from "../src/takeover.ts";

function repoFileApi(content: string | undefined, opts?: { throw?: Error }) {
  return {
    // Owner inheritance (merged `<owner>/.jumi` read) needs the branch
    // lookup; the owner repository is absent here so only the repository
    // file applies.
    getRepoFile: async (_o: string, r: string) => {
      if (r === "jumi-config" || r === ".jumi") return { found: false };
      if (opts?.throw) throw opts.throw;
      if (content === undefined) return { found: false };
      return { found: true, content };
    },
    getRepo: async () => ({ default_branch: "main" }),
  };
}

function validLoad(overrides?: { trustedSenders?: string[]; additionalTrustedSenders?: string[] }): RepoSettingsLoad {
  return {
    state: "valid",
    automerge: false,
    automergeLabel: "automerge",
    noAutomergeLabel: "no-automerge",
    timeouts: {},
    reviewExclude: [],
    followupOnSuggestions: true,
    blockingRisks: true,
    followupOnRisks: true,
    autoRerunFlakes: true,
    takeoverAuthors: [],
    ignoreConflictsAuthors: [],
    blockingQuestionAuthors: [],
    ...(overrides?.trustedSenders === undefined ? {} : { trustedSenders: overrides.trustedSenders }),
    ...(overrides?.additionalTrustedSenders === undefined
      ? {}
      : { additionalTrustedSenders: overrides.additionalTrustedSenders }),
    mode: "full",
    reviewDrafts: false,
    reviewBudget: {},
    strictBranchRefresh: false,
    reviewLast: false,
    reviewCarry: true,
    workerReviewRules: true,
    retitleAdoptedPrs: true,
  } as RepoSettingsLoad;
}

describe("additional_trusted_senders effective list", () => {
  test("repository list plus additions when the env is unset", () => {
    const effective = effectiveTrustedSenderLogins(
      [],
      validLoad({ trustedSenders: ["alice"], additionalTrustedSenders: ["repo-bot"] })
    );
    expect(effective).toEqual(["alice", "repo-bot"]);
  });

  test("owner list plus additions when the repository list is absent", () => {
    const effective = effectiveTrustedSenderLogins([], validLoad({ additionalTrustedSenders: ["repo-bot"] }), {
      ownerLogins: ["alice"],
    });
    expect(effective).toEqual(["alice", "repo-bot"]);
  });

  test("repository list wins over the owner list as the base", () => {
    const effective = effectiveTrustedSenderLogins(
      [],
      validLoad({ trustedSenders: ["repo-alice"], additionalTrustedSenders: ["repo-bot"] }),
      { ownerLogins: ["owner-bob"] }
    );
    expect(effective).toEqual(["repo-alice", "repo-bot"]);
  });

  test("env-only base: an addition outside the env is not admitted", async () => {
    const effective = effectiveTrustedSenderLogins(["alice"], validLoad({ additionalTrustedSenders: ["mallory"] }));
    expect(effective).toEqual(["alice"]);
    expect(await senderCanSteer(undefined, "o", "r", "mallory", effective)).toBe(false);
    expect(await senderCanSteer(undefined, "o", "r", "alice", effective)).toBe(true);
  });

  test("env cap after additions, including a disjoint result", () => {
    const capped = effectiveTrustedSenderLogins(
      ["alice", "bob"],
      validLoad({ trustedSenders: ["alice"], additionalTrustedSenders: ["bob", "mallory"] })
    );
    expect(capped).toEqual(["alice", "bob"]);
    const disjoint = effectiveTrustedSenderLogins(
      ["alice"],
      validLoad({ trustedSenders: ["bob"], additionalTrustedSenders: ["carol"] })
    );
    expect(disjoint).toEqual([]);
  });

  test("blank-only env counts as unset (no cap)", () => {
    const effective = effectiveTrustedSenderLogins(
      [" ", ""],
      validLoad({ trustedSenders: ["carol"], additionalTrustedSenders: ["dave"] })
    );
    expect(effective).toEqual(["carol", "dave"]);
  });

  test("removal of the last base: additions alone do not admit", () => {
    expect(effectiveTrustedSenderLogins([], validLoad({ additionalTrustedSenders: ["alice"] }))).toBeUndefined();
    expect(effectiveTrustedSenderLogins(["deployer"], validLoad({ additionalTrustedSenders: ["alice"] }))).toEqual([
      "deployer",
    ]);
  });

  test("no base: additions are ignored, the write-access lookup runs, and the ignore is logged", async () => {
    const logs: string[] = [];
    const effective = effectiveTrustedSenderLogins([], validLoad({ additionalTrustedSenders: ["alice"] }), {
      log: (message: string) => logs.push(message),
    });
    expect(effective).toBeUndefined();
    expect(logs.some((message) => message.includes("additional_trusted_senders"))).toBe(true);
    let lookups = 0;
    const writeApi = {
      getCollaboratorPermission: async () => {
        lookups += 1;
        return { permission: "write" };
      },
    };
    const readApi = {
      getCollaboratorPermission: async () => {
        lookups += 1;
        return { permission: "read" };
      },
    };
    expect(await senderCanSteer(writeApi, "o", "r", "alice", effective)).toBe(true);
    expect(await senderCanSteer(readApi, "o", "r", "alice", effective)).toBe(false);
    expect(lookups).toBe(2);
  });

  test("case-insensitive duplicates collapse", () => {
    const effective = effectiveTrustedSenderLogins(
      [],
      validLoad({ trustedSenders: ["Alice"], additionalTrustedSenders: ["alice", "ALICE", "Bob"] })
    );
    expect(effective).toEqual(["Alice", "Bob"]);
  });

  test("invalid entries make the file invalid and fall back to the deployer list", async () => {
    expect(parseRepoSettingsText('additional_trusted_senders:\n  - ""\n').ok).toBe(false);
    expect(parseRepoSettingsText("additional_trusted_senders: [alice, 1]\n").ok).toBe(false);
    expect(parseRepoSettingsText("additional_trusted_senders: alice\n").ok).toBe(false);
    const api = repoFileApi("additional_trusted_senders:\n  - alice\ntrusted_senders: 1\n");
    expect(await loadEffectiveTrustedSenderLogins(api, "o", "r", "main", ["deployer"])).toEqual(["deployer"]);
  });

  test("an explicitly empty list is invalid", () => {
    expect(parseRepoSettingsText("additional_trusted_senders: []\n").ok).toBe(false);
  });

  test("owner file may not set the key", () => {
    expect(OWNER_DISALLOWED_KEYS).toContain("additional_trusted_senders");
    expect(isOwnerDisallowedKey("additional_trusted_senders")).toBe(true);
    expect(isOwnerDisallowedKey("trusted_senders")).toBe(false);
  });

  test("loader merges, caps, and logs the ignored key", async () => {
    const merged = repoFileApi("trusted_senders:\n  - alice\nadditional_trusted_senders:\n  - bob\n");
    expect(await loadEffectiveTrustedSenderLogins(merged, "o", "r", "main", [])).toEqual(["alice", "bob"]);
    const capped = repoFileApi("trusted_senders:\n  - alice\nadditional_trusted_senders:\n  - bob\n");
    expect(await loadEffectiveTrustedSenderLogins(capped, "o", "r", "main", ["alice"])).toEqual(["alice"]);
    const logs: string[] = [];
    const ignored = repoFileApi("additional_trusted_senders:\n  - alice\n");
    expect(await loadEffectiveTrustedSenderLogins(ignored, "o", "r", "main", [], (m) => logs.push(m))).toBeUndefined();
    expect(logs.some((m) => m.includes("additional_trusted_senders"))).toBe(true);
  });
});

describe("additional_trusted_senders at all four uses", () => {
  function fourUseApi(fileContent: string, permission: string) {
    return {
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config" || r === ".jumi") return { found: false };
        return { found: true, content: fileContent };
      },
      getRepo: async () => ({ default_branch: "main" }),
      getCollaboratorPermission: async () => ({ permission, role_name: permission }),
      getIssue: async () => ({ state: "open" }),
      addIssueLabel: async () => undefined,
      findStickyIssueComment: async () => undefined,
      createIssueComment: async () => ({ id: 1 }),
      updateIssueComment: async () => undefined,
    };
  }

  test("implement start: requireSenderPush admits the addition", async () => {
    const api = fourUseApi("trusted_senders:\n  - alice\nadditional_trusted_senders:\n  - repo-bot\n", "read");
    const { effectiveGithubPolicyForRepo } = await import("../src/github_webhook.ts");
    const base = { botUsername: "jumi", trustedSenderLogins: [] as readonly string[] };
    const policy = await effectiveGithubPolicyForRepo(api, "o", "r", "main", base as never);
    const decision = await requireSenderPush(
      { type: "enqueue", job: { owner: "o", repo: "r", issueNumber: 1 } },
      api,
      "repo-bot",
      policy.trustedSenderLogins
    );
    expect(decision.type).toBe("enqueue");
    const refused = await requireSenderPush(
      { type: "enqueue", job: { owner: "o", repo: "r", issueNumber: 1 } },
      api,
      "mallory",
      policy.trustedSenderLogins
    );
    expect(refused).toEqual({ type: "skip", reason: "sender not on trusted list" });
  });

  test("follow-up steering: requireSenderPush admits the addition", async () => {
    const trusted = effectiveTrustedSenderLogins(
      [],
      validLoad({ trustedSenders: ["alice"], additionalTrustedSenders: ["repo-bot"] })
    );
    const api = { getCollaboratorPermission: async () => ({ permission: "read" }) };
    const admitted = await requireSenderPush(
      { type: "enqueue", job: { owner: "o", repo: "r", issueNumber: 1 } },
      api,
      "repo-bot",
      trusted
    );
    expect(admitted.type).toBe("enqueue");
  });

  test("takeover admission: the addition is taken over, others get one note", async () => {
    const notes: string[] = [];
    const api = {
      ...fourUseApi(
        "takeover_authors:\n  - repo-bot\n  - mallory\ntrusted_senders:\n  - alice\nadditional_trusted_senders:\n  - repo-bot\n",
        "read"
      ),
      upsertStickyComment: undefined,
      findStickyIssueComment: async () => undefined,
      createIssueComment: async (_o: string, _r: string, _n: number, body: string) => {
        notes.push(body);
        return { id: notes.length };
      },
      updateIssueComment: async () => undefined,
    };
    const admitted = await maybeTakeoverPr({
      api: api as never,
      forgeKind: "github",
      owner: "o",
      repo: "r",
      prNumber: 11,
      prAuthorLogin: "repo-bot",
      defaultBranch: "main",
      botUsername: "jumi",
      trustedSenderLogins: [],
    });
    expect(admitted).toEqual({ takeover: true, refused: false });
    const refused = await maybeTakeoverPr({
      api: api as never,
      forgeKind: "github",
      owner: "o",
      repo: "r",
      prNumber: 12,
      prAuthorLogin: "mallory",
      defaultBranch: "main",
      botUsername: "jumi",
      trustedSenderLogins: [],
    });
    expect(refused).toEqual({ takeover: false, refused: true });
    expect(notes).toHaveLength(1);
  });

  test("automerge-label admission: the addition is admitted", async () => {
    const trusted = effectiveTrustedSenderLogins(
      [],
      validLoad({ trustedSenders: ["alice"], additionalTrustedSenders: ["repo-bot"] })
    );
    const api = {
      getCollaboratorPermission: async () => ({ permission: "read" }),
    };
    expect(await senderCanSteer(api, "o", "r", "repo-bot", trusted)).toBe(true);
    const verdict = await isAutomergeLabelAdmitted({
      api: { getCollaboratorPermission: async () => ({ permission: "read" }) } as never,
      owner: "o",
      repo: "r",
      prNumber: 1,
      automergeLabel: "automerge",
      botUsername: "jumi",
      trustedSenderLogins: trusted,
      copiedTrusted: undefined,
      log: () => undefined,
    });
    expect(verdict.admitted).toBe(false);
  });

  test("no base: takeover falls back to write access with one note", async () => {
    const notes: string[] = [];
    const readApi = {
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config" || r === ".jumi") return { found: false };
        return { found: true, content: "additional_trusted_senders:\n  - repo-bot\n" };
      },
      getRepo: async () => ({ default_branch: "main" }),
      getCollaboratorPermission: async () => ({ permission: "read", role_name: "read" }),
      addIssueLabel: async () => undefined,
      findStickyIssueComment: async () => undefined,
      createIssueComment: async (_o: string, _r: string, _n: number, body: string) => {
        notes.push(body);
        return { id: notes.length };
      },
      updateIssueComment: async () => undefined,
      getIssue: async () => ({ state: "open" }),
    };
    const apiWithTakeover = {
      ...readApi,
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config" || r === ".jumi") return { found: false };
        return {
          found: true,
          content: "takeover_authors:\n  - repo-bot\nadditional_trusted_senders:\n  - repo-bot\n",
        };
      },
    };
    const refused = await maybeTakeoverPr({
      api: apiWithTakeover as never,
      forgeKind: "github",
      owner: "o",
      repo: "r",
      prNumber: 13,
      prAuthorLogin: "repo-bot",
      defaultBranch: "main",
      botUsername: "jumi",
      trustedSenderLogins: [],
    });
    expect(refused).toEqual({ takeover: false, refused: true });
    expect(notes).toHaveLength(1);
  });
});
