import { describe, expect, test } from "bun:test";
import { shouldEnqueueIssueCommentFollowUp } from "../src/followup_webhook.ts";
import { shouldHandoverFollowUp } from "../src/handover.ts";
import { loadOwnerLoginLists } from "../src/owner_login_lists.ts";
import { OWNER_CONFIG_REPO, OWNER_SETTINGS_REPO } from "../src/owner_settings.ts";
import { deriveRepoPolicy, resolveRepoPolicy } from "../src/repo_policy.ts";
import {
  effectiveBlockingQuestionAuthors,
  effectiveFollowupIgnoreLogins,
  loadEffectiveBlockingQuestionAuthors,
  loadEffectiveFollowupIgnoreLogins,
  type RepoSettingsLoad,
} from "../src/repo_settings.ts";
import { publishReviewResult } from "../src/review.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { makeIssueCommentPayload, makePR, makeUser } from "./fixtures.ts";

const BOT = "jumi";
const RENOVATE = "renovate-bot";
const TAPIO = "tapio";
const GITEA_ACTIONS = "gitea-actions";
const GITHUB_ACTIONS = "github-actions[bot]";
const DEPENDABOT = "dependabot[bot]";

function repoApi(content: string | undefined, opts?: { throw?: Error }) {
  return makeReviewApi({
    getRepoFile: async (_owner: string, repo: string) => {
      // A repository-only throw: the owner file (`jumi-config`) is missing so the
      // read fails open to deployer plus owner lists instead of surfacing an
      // owner lookup error (which denies/rethrows).
      if (repo === OWNER_CONFIG_REPO) return { found: false };
      if (opts?.throw) throw opts.throw;
      if (content === undefined) return { found: false };
      return { found: true, content };
    },
    getRepo: async () => ({ default_branch: "main" }) as unknown as import("../src/ports.ts").Repo,
    getPR: async () => makePR({ user: makeUser({ login: RENOVATE }) }) as unknown as import("../src/ports.ts").Pull,
    getPRFiles: async () => [],
    listCommitStatuses: async () => [],
    createCommitStatus: async (_o, _r, _s, s) => s,
    createPullReview: async () => ({ id: 1 }),
  });
}

function validBlockingLoad(authors: string[]): RepoSettingsLoad {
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
    blockingQuestionAuthors: authors,
    followupIgnoreLogins: [],
    mode: "full",
    reviewDrafts: false,
    reviewBudget: {},
    strictBranchRefresh: false,
    reviewLast: false,
    reviewCarry: true,
    workerReviewRules: true,
    retitleAdoptedPrs: true,
  } as unknown as RepoSettingsLoad;
}

function validIgnoreLoad(logins: string[]): RepoSettingsLoad {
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
    followupIgnoreLogins: logins,
    mode: "full",
    reviewDrafts: false,
    reviewBudget: {},
    strictBranchRefresh: false,
    reviewLast: false,
    reviewCarry: true,
    workerReviewRules: true,
    retitleAdoptedPrs: true,
  } as unknown as RepoSettingsLoad;
}

const QUESTIONS = "src/foo.ts:12: \u2753 q: is the timeout intentional?\n<!-- jumi-check: success -->";

async function reviewStatusFor(author: string, blocking: readonly string[]) {
  const statuses: Array<{ state: string; description?: string }> = [];
  await publishReviewResult({
    owner: "o",
    repo: "r",
    prNumber: 7,
    expectedHeadSha: "headsha",
    botUsername: BOT,
    logger: () => undefined,
    blockingQuestionAuthors: [...blocking],
    resultMarkdown: QUESTIONS,
    api: makeReviewApi({
      getRepo: async () => ({ default_branch: "main" }) as unknown as import("../src/ports.ts").Repo,
      getRepoFile: async () => ({ found: false }),
      getPR: async () => makePR({ user: makeUser({ login: author }) }) as unknown as import("../src/ports.ts").Pull,
      getPRFiles: async () => [],
      listCommitStatuses: async () => [],
      createCommitStatus: async (_o, _r, _s, s) => {
        statuses.push(s);
        return s;
      },
      createPullReview: async () => ({ id: 1 }),
    }),
  });
  return statuses.at(-1);
}

describe("blocking_question_authors owner baselines", () => {
  test("env only", () => {
    expect(effectiveBlockingQuestionAuthors([RENOVATE], { state: "missing" })).toEqual([RENOVATE]);
  });

  test("owner only", () => {
    expect(effectiveBlockingQuestionAuthors([], { state: "missing" }, [RENOVATE])).toEqual([RENOVATE]);
  });

  test("repository only", () => {
    expect(effectiveBlockingQuestionAuthors([], validBlockingLoad([RENOVATE]))).toEqual([RENOVATE]);
  });

  test("all three union, duplicates fold case-insensitively", () => {
    const effective = effectiveBlockingQuestionAuthors(["Renovate-Bot"], validBlockingLoad(["RENOVATE-bot"]), [
      "renovate-bot",
      "owner-helper",
    ]);
    expect(effective.map((s) => s.toLowerCase()).sort()).toEqual(["owner-helper", "renovate-bot"]);
    const distinct = effectiveBlockingQuestionAuthors([RENOVATE], validBlockingLoad(["repo-bot"]), ["owner-bot"]);
    expect(distinct).toEqual([RENOVATE, "owner-bot", "repo-bot"]);
  });

  test("env unset with owner and repo distinct entries all apply", () => {
    const effective = effectiveBlockingQuestionAuthors(undefined, validBlockingLoad(["repo-bot"]), ["owner-bot"]);
    expect(effective).toEqual(["owner-bot", "repo-bot"]);
  });

  test("empty repository list adds nothing", () => {
    expect(effectiveBlockingQuestionAuthors([RENOVATE], validBlockingLoad([]), ["owner-bot"])).toEqual([
      RENOVATE,
      "owner-bot",
    ]);
  });

  test("invalid repository file contributes nothing, deployer and owner still apply", async () => {
    const api = repoApi("blocking_question_authors: 1\n");
    const logs: string[] = [];
    const effective = await loadEffectiveBlockingQuestionAuthors(api, "o", "r", "main", [RENOVATE], {
      ownerLogins: ["owner-bot"],
      log: (m) => logs.push(m),
    });
    expect(effective).toEqual([RENOVATE, "owner-bot"]);
    expect(logs.some((m) => m.includes("invalid"))).toBe(true);
  });

  test("unreadable repository file contributes nothing and fallback is logged", async () => {
    const api = repoApi(undefined, { throw: new Error("boom") });
    const logs: string[] = [];
    const effective = await loadEffectiveBlockingQuestionAuthors(api, "o", "r", "main", [RENOVATE], {
      ownerLogins: ["owner-bot"],
      log: (m) => logs.push(m),
    });
    expect(effective).toEqual([RENOVATE, "owner-bot"]);
    expect(logs.some((m) => m.includes("unreadable"))).toBe(true);
  });

  test("questions-only review by listed author fails and queues answer follow-up", async () => {
    for (const list of [[RENOVATE], [RENOVATE]]) {
      const status = await reviewStatusFor(RENOVATE, list);
      expect(status).toMatchObject({ state: "failure", description: "1 open question" });
      expect(
        shouldHandoverFollowUp({
          published: { status: "posted" },
          markdown: QUESTIONS,
          prAuthor: RENOVATE,
          blockingQuestionAuthors: list,
        })
      ).toBe(true);
    }
    const ownerEffective = effectiveBlockingQuestionAuthors([], { state: "missing" }, [RENOVATE]);
    const ownerStatus = await reviewStatusFor(RENOVATE, ownerEffective);
    expect(ownerStatus).toMatchObject({ state: "failure" });
    expect(
      shouldHandoverFollowUp({
        published: { status: "posted" },
        markdown: QUESTIONS,
        prAuthor: RENOVATE,
        blockingQuestionAuthors: ownerEffective,
      })
    ).toBe(true);
    const repoEffective = effectiveBlockingQuestionAuthors([], validBlockingLoad([RENOVATE]));
    const repoStatus = await reviewStatusFor(RENOVATE, repoEffective);
    expect(repoStatus).toMatchObject({ state: "failure" });
    const allEffective = effectiveBlockingQuestionAuthors([RENOVATE], validBlockingLoad(["repo-bot"]), ["owner-bot"]);
    const allStatus = await reviewStatusFor(RENOVATE, allEffective);
    expect(allStatus).toMatchObject({ state: "failure" });
    expect(
      shouldHandoverFollowUp({
        published: { status: "posted" },
        markdown: QUESTIONS,
        prAuthor: "alice",
        blockingQuestionAuthors: allEffective,
      })
    ).toBe(false);
  });
});

describe("followup_ignore_logins owner baselines", () => {
  test("env only", () => {
    expect(effectiveFollowupIgnoreLogins([TAPIO], { state: "missing" })).toEqual([TAPIO]);
  });

  test("owner only", () => {
    expect(effectiveFollowupIgnoreLogins([], { state: "missing" }, [GITEA_ACTIONS])).toEqual([GITEA_ACTIONS]);
  });

  test("repository only", () => {
    expect(effectiveFollowupIgnoreLogins([], validIgnoreLoad([GITHUB_ACTIONS]))).toEqual([GITHUB_ACTIONS]);
  });

  test("all three union, duplicates fold case-insensitively", () => {
    const effective = effectiveFollowupIgnoreLogins([TAPIO], validIgnoreLoad([DEPENDABOT]), [GITEA_ACTIONS, "TAPIO"]);
    expect(effective).toEqual([TAPIO, GITEA_ACTIONS, DEPENDABOT]);
    const folded = effectiveFollowupIgnoreLogins(["Tapio"], validIgnoreLoad(["TAPIO"]), ["tapio"]);
    expect(folded).toEqual(["Tapio"]);
  });

  test("env unset with owner and repo distinct entries all apply", () => {
    const effective = effectiveFollowupIgnoreLogins(undefined, validIgnoreLoad([GITHUB_ACTIONS]), [GITEA_ACTIONS]);
    expect(effective).toEqual([GITEA_ACTIONS, GITHUB_ACTIONS]);
  });

  test("empty repository list adds nothing", () => {
    expect(effectiveFollowupIgnoreLogins([TAPIO], validIgnoreLoad([]), [GITEA_ACTIONS])).toEqual([
      TAPIO,
      GITEA_ACTIONS,
    ]);
  });

  test("invalid repository file contributes nothing, deployer and owner still apply", async () => {
    const api = repoApi("followup_ignore_logins: 1\n");
    const logs: string[] = [];
    const effective = await loadEffectiveFollowupIgnoreLogins(api, "o", "r", "main", [TAPIO], {
      ownerLogins: [GITEA_ACTIONS],
      log: (m) => logs.push(m),
    });
    expect(effective).toEqual([TAPIO, GITEA_ACTIONS]);
    expect(logs.some((m) => m.includes("invalid"))).toBe(true);
  });

  test("unreadable repository file contributes nothing and fallback is logged", async () => {
    const api = repoApi(undefined, { throw: new Error("boom") });
    const logs: string[] = [];
    const effective = await loadEffectiveFollowupIgnoreLogins(api, "o", "r", "main", [TAPIO], {
      ownerLogins: [GITEA_ACTIONS],
      log: (m) => logs.push(m),
    });
    expect(effective).toEqual([TAPIO, GITEA_ACTIONS]);
    expect(logs.some((m) => m.includes("unreadable"))).toBe(true);
  });

  test("ignored author's comment starts no follow-up", () => {
    const policy = {
      giteaUrl: "https://gitea.kirmanak.stream",
      allowedOrgs: ["kirmanak"],
      allowedRepos: [],
      botUsername: BOT,
      followupIgnoreLogins: effectiveFollowupIgnoreLogins([TAPIO], validIgnoreLoad([GITHUB_ACTIONS]), [GITEA_ACTIONS]),
    };
    for (const login of [TAPIO, GITEA_ACTIONS, GITHUB_ACTIONS]) {
      expect(
        shouldEnqueueIssueCommentFollowUp(
          makeIssueCommentPayload({ sender: makeUser({ login }) }),
          policy,
          "issue_comment"
        )
      ).toEqual({ type: "skip", reason: "sender ignored" });
    }
    expect(
      shouldEnqueueIssueCommentFollowUp(
        makeIssueCommentPayload({ sender: makeUser({ login: DEPENDABOT }) }),
        {
          ...policy,
          followupIgnoreLogins: effectiveFollowupIgnoreLogins([DEPENDABOT], { state: "missing" }),
        },
        "issue_comment"
      )
    ).toEqual({ type: "skip", reason: "sender ignored" });
  });

  test("BOT_USERNAME still ignored with every list empty", () => {
    const empty = effectiveFollowupIgnoreLogins([], { state: "missing" }, []);
    expect(empty).toEqual([]);
    const policy = {
      giteaUrl: "https://gitea.kirmanak.stream",
      allowedOrgs: ["kirmanak"],
      allowedRepos: [],
      botUsername: BOT,
      followupIgnoreLogins: empty,
    };
    expect(
      shouldEnqueueIssueCommentFollowUp(
        makeIssueCommentPayload({ sender: makeUser({ login: BOT }) }),
        policy,
        "issue_comment"
      )
    ).toEqual({ type: "skip", reason: "sender is bot" });
  });
});

describe("owner baselines through resolveRepoPolicy", () => {
  test("valid file unions deployer, owner, and repository lists", async () => {
    const api = makeReviewApi({
      getRepoFile: async () => ({
        found: true,
        content: "blocking_question_authors:\n  - repo-bot\nfollowup_ignore_logins:\n  - repo-ignore\n",
      }),
    });
    const policy = await resolveRepoPolicy(
      { api, owner: "o", repo: "r", ref: "main" },
      {
        trustedSenderLogins: undefined,
        followupIgnoreLogins: [TAPIO],
        ignoreConflictsLabel: undefined,
        blockingQuestionAuthors: [RENOVATE],
        maxFollowupRounds: 3,
        maxConflictRounds: 3,
      },
      {
        onUnreadable: "fallback",
        ownerBlockingQuestionAuthors: ["owner-bot"],
        ownerFollowupIgnoreLogins: [GITEA_ACTIONS],
      }
    );
    expect(policy.status).toBe("ok");
    expect(policy.blockingQuestionAuthors).toEqual([RENOVATE, "owner-bot", "repo-bot"]);
    expect(policy.followupIgnoreLogins).toEqual([TAPIO, GITEA_ACTIONS, "repo-ignore"]);
  });

  test("invalid file keeps deployer and owner lists", async () => {
    const api = makeReviewApi({
      getRepoFile: async () => ({ found: true, content: "blocking_question_authors: 1\n" }),
    });
    const policy = await resolveRepoPolicy(
      { api, owner: "o", repo: "r", ref: "main" },
      {
        trustedSenderLogins: undefined,
        followupIgnoreLogins: [TAPIO],
        ignoreConflictsLabel: undefined,
        blockingQuestionAuthors: [RENOVATE],
        maxFollowupRounds: 3,
        maxConflictRounds: 3,
      },
      {
        onUnreadable: "fallback",
        ownerBlockingQuestionAuthors: ["owner-bot"],
        ownerFollowupIgnoreLogins: [GITEA_ACTIONS],
      }
    );
    expect(policy.status).toBe("invalid");
    expect(policy.blockingQuestionAuthors).toEqual([RENOVATE, "owner-bot"]);
    expect(policy.followupIgnoreLogins).toEqual([TAPIO, GITEA_ACTIONS]);
  });

  test("deriveRepoPolicy unions owner without reading", () => {
    const derived = deriveRepoPolicy(
      validBlockingLoad(["repo-bot"]),
      {
        trustedSenderLogins: undefined,
        followupIgnoreLogins: [TAPIO],
        ignoreConflictsLabel: undefined,
        blockingQuestionAuthors: [RENOVATE],
        maxFollowupRounds: 3,
        maxConflictRounds: 3,
      },
      { blockingQuestionAuthors: ["owner-bot"], followupIgnoreLogins: [GITEA_ACTIONS] }
    );
    expect(derived.blockingQuestionAuthors).toEqual([RENOVATE, "owner-bot", "repo-bot"]);
  });
});

describe("owner baselines reach production", () => {
  const OWNER_REPO_CONTENT = "blocking_question_authors:\n  - owner-bot\nfollowup_ignore_logins:\n  - owner-ignore\n";
  const REPO_CONTENT = "blocking_question_authors:\n  - repo-bot\nfollowup_ignore_logins:\n  - repo-ignore\n";

  function routedApi(ownerContent: string | undefined) {
    return makeReviewApi({
      getRepo: async () => ({ default_branch: "main" }) as unknown as import("../src/ports.ts").Repo,
      getRepoFile: async (_owner: string, repo: string) => {
        if (repo === OWNER_SETTINGS_REPO || repo === OWNER_CONFIG_REPO) {
          if (ownerContent === undefined) return { found: false };
          return { found: true, content: ownerContent };
        }
        return { found: true, content: REPO_CONTENT };
      },
    });
  }

  function deployment() {
    return {
      trustedSenderLogins: undefined,
      followupIgnoreLogins: [TAPIO],
      ignoreConflictsLabel: undefined,
      blockingQuestionAuthors: [RENOVATE],
      maxFollowupRounds: 3,
      maxConflictRounds: 3,
    };
  }

  test("loadOwnerLoginLists reads both lists from the owner file", async () => {
    const lists = await loadOwnerLoginLists(routedApi(OWNER_REPO_CONTENT), "o");
    expect(lists).toEqual({ blockingQuestionAuthors: ["owner-bot"], followupIgnoreLogins: ["owner-ignore"] });
  });

  test("loadOwnerLoginLists: missing owner file means no owner list", async () => {
    const lists = await loadOwnerLoginLists(routedApi(undefined), "o");
    expect(lists).toEqual({});
  });

  test("loadOwnerLoginLists: invalid owner file contributes nothing and is logged", async () => {
    const logs: string[] = [];
    const lists = await loadOwnerLoginLists(routedApi("blocking_question_authors: 1\n"), "o", (m) => logs.push(m));
    expect(lists).toEqual({});
    expect(logs.some((m) => m.includes("invalid"))).toBe(true);
  });

  test("loadOwnerLoginLists: unreadable owner file throws a marked owner error (fail closed)", async () => {
    const api = makeReviewApi({
      getRepo: async () => {
        throw new Error("boom");
      },
      getRepoFile: async () => ({ found: false }),
    });
    const logs: string[] = [];
    const err = await loadOwnerLoginLists(api, "o", (m) => logs.push(m)).then(
      () => null,
      (e: unknown) => e as Error
    );
    expect(err).not.toBeNull();
    const { isOwnerFileUnreadableError } = await import("../src/repo_settings.ts");
    expect(isOwnerFileUnreadableError(err)).toBe(true);
    expect(logs.some((m) => m.includes("unreadable"))).toBe(true);
  });

  test("loadOwnerLoginLists: no file-read capability means no owner list", async () => {
    const lists = await loadOwnerLoginLists({} as never, "o");
    expect(lists).toEqual({});
  });

  test("resolveRepoPolicy reads the owner file when the caller passes none", async () => {
    const api = routedApi(OWNER_REPO_CONTENT);
    const policy = await resolveRepoPolicy({ api, owner: "o", repo: "r", ref: "main" }, deployment(), {
      onUnreadable: "fallback",
    });
    expect(policy.status).toBe("ok");
    expect(policy.blockingQuestionAuthors).toEqual([RENOVATE, "owner-bot", "repo-bot"]);
    expect(policy.followupIgnoreLogins).toEqual([TAPIO, "owner-ignore", "repo-ignore"]);
    expect(api.callsTo("getRepoFile").some((call) => call.args[1] === OWNER_SETTINGS_REPO)).toBe(true);
  });

  test("resolveRepoPolicy: invalid repository file keeps deployer and owner lists", async () => {
    const api = makeReviewApi({
      getRepo: async () => ({ default_branch: "main" }) as unknown as import("../src/ports.ts").Repo,
      getRepoFile: async (_owner: string, repo: string) => {
        if (repo === OWNER_SETTINGS_REPO || repo === OWNER_CONFIG_REPO)
          return { found: true, content: OWNER_REPO_CONTENT };
        return { found: true, content: "blocking_question_authors: 1\n" };
      },
    });
    const policy = await resolveRepoPolicy({ api, owner: "o", repo: "r", ref: "main" }, deployment(), {
      onUnreadable: "fallback",
    });
    expect(policy.status).toBe("invalid");
    expect(policy.blockingQuestionAuthors).toEqual([RENOVATE, "owner-bot"]);
    expect(policy.followupIgnoreLogins).toEqual([TAPIO, "owner-ignore"]);
  });

  test("resolveRepoPolicy: the config repository reuses its own read", async () => {
    const api = makeReviewApi({
      getRepoFile: async () => ({ found: true, content: REPO_CONTENT }),
    });
    const policy = await resolveRepoPolicy({ api, owner: "o", repo: OWNER_CONFIG_REPO, ref: "main" }, deployment(), {
      onUnreadable: "fallback",
    });
    expect(policy.status).toBe("ok");
    expect(policy.blockingQuestionAuthors).toEqual([RENOVATE, "repo-bot"]);
    expect(policy.followupIgnoreLogins).toEqual([TAPIO, "repo-ignore"]);
    expect(api.callsTo("getRepoFile")).toHaveLength(1);
    expect(api.callsTo("getRepo")).toHaveLength(0);
  });

  test("resolveRepoPolicy reuse without new owner lists returns the memoised policy", async () => {
    const api = routedApi(OWNER_REPO_CONTENT);
    const first = await resolveRepoPolicy({ api, owner: "o", repo: "r", ref: "main" }, deployment(), {
      onUnreadable: "fallback",
    });
    const reused = await resolveRepoPolicy({ api, owner: "o", repo: "r", ref: "main" }, deployment(), {
      onUnreadable: "fallback",
      reuse: first,
    });
    expect(reused).toBe(first);
  });

  test("resolveRepoPolicy reuse with new owner lists re-derives from the memoised load", async () => {
    const api = makeReviewApi({
      getRepoFile: async () => ({ found: true, content: REPO_CONTENT }),
    });
    const first = await resolveRepoPolicy({ api, owner: "o", repo: "r", ref: "main" }, deployment(), {
      onUnreadable: "fallback",
    });
    expect(first.blockingQuestionAuthors).toEqual([RENOVATE, "repo-bot"]);
    const reread = await resolveRepoPolicy({ api, owner: "o", repo: "r", ref: "main" }, deployment(), {
      onUnreadable: "fallback",
      reuse: first,
      ownerBlockingQuestionAuthors: ["owner-bot"],
    });
    expect(reread).not.toBe(first);
    expect(reread.status).toBe(first.status);
    expect(reread.blockingQuestionAuthors).toEqual([RENOVATE, "owner-bot", "repo-bot"]);
    expect(reread.followupIgnoreLogins).toEqual(first.followupIgnoreLogins);
    // One repository read plus owner-file reads (merged settings plus baselines) for the first resolve; the
    // reuse re-derivation reads nothing.
    expect(api.callsTo("getRepoFile")).toHaveLength(3);
  });

  test("questions-only review by an owner-listed author fails without any repository list", async () => {
    const statuses: Array<{ state: string; description?: string }> = [];
    await publishReviewResult({
      owner: "o",
      repo: "r",
      prNumber: 7,
      expectedHeadSha: "headsha",
      botUsername: BOT,
      logger: () => undefined,
      blockingQuestionAuthors: [],
      resultMarkdown: QUESTIONS,
      api: makeReviewApi({
        getRepo: async () => ({ default_branch: "main" }) as unknown as import("../src/ports.ts").Repo,
        getRepoFile: async (_owner: string, repo: string) => {
          if (repo === OWNER_SETTINGS_REPO || repo === OWNER_CONFIG_REPO) {
            return { found: true, content: "blocking_question_authors:\n  - renovate-bot\n" };
          }
          return { found: false };
        },
        getPR: async () => makePR({ user: makeUser({ login: RENOVATE }) }) as unknown as import("../src/ports.ts").Pull,
        getPRFiles: async () => [],
        listCommitStatuses: async () => [],
        createCommitStatus: async (_o, _r, _s, s) => {
          statuses.push(s);
          return s;
        },
        createPullReview: async () => ({ id: 1 }),
      }),
    });
    expect(statuses.at(-1)).toMatchObject({ state: "failure", description: "1 open question" });
    expect(
      shouldHandoverFollowUp({
        published: { status: "posted" },
        markdown: QUESTIONS,
        prAuthor: RENOVATE,
        blockingQuestionAuthors: [RENOVATE],
      })
    ).toBe(true);
  });
});
