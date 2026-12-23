import { describe, expect, test } from "bun:test";
import type { ClaimedLoop } from "../src/claimed_worktree.ts";
import { RUNNER_AUTH_API_KEY } from "../src/claude_credentials.ts";
import { implementConflict } from "../src/conflict.ts";
import { EngineFailedError, type EngineResult, type EngineRunOptions } from "../src/engine.ts";
import { implementFollowUp } from "../src/followup.ts";
import type { IssueApi } from "../src/gitea_issues.ts";
import { MemoryProvenanceStore } from "../src/provenance.ts";
import { isQuotaWaitError, QUOTA_MESSAGE } from "../src/quota.ts";
import { RunnerCooldownStore } from "../src/runner_cooldown.ts";
import type { NamedRunner } from "../src/runners.ts";
import { buildActiveWorkerEngine } from "../src/sticky_worker.ts";
import type { GitRunner } from "../src/workspace.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeComment, makeIssue, makeIssueJob, makePR, makeRepo, makeUser } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { withDirs } from "./harness/temp.ts";

const API_KEY_ENV = "JUMI_TEST_CLAUDE_API_KEY";
const codex: NamedRunner = { name: "codex", type: "codex", model: "gpt-6", effort: "high" };
const claudeApi: NamedRunner = {
  name: "claude-api",
  type: "claude",
  model: "claude-opus-5",
  effort: "high",
  auth: RUNNER_AUTH_API_KEY,
  authEnv: API_KEY_ENV,
};
const claude: NamedRunner = { name: "claude", type: "claude", model: "claude-opus-5", effort: "high" };
const CHAIN = [codex, claudeApi, claude];
const POLICY = {
  enabled: true as const,
  groups: {
    claude: [{ type: "claude", model: "claude-opus-5" }],
    codex: [{ type: "codex", model: "gpt-6" }],
  },
};
const NOW = 1_700_000_000_000;

async function claudeWrittenStore(): Promise<MemoryProvenanceStore> {
  const store = new MemoryProvenanceStore();
  await store.confirmPublication({
    forge: "gitea",
    owner: "kirmanak",
    repo: "demo",
    prNumber: 127,
    branch: "jumi/issue-12-fix-the-thing",
    headSha: "headsha",
    contributors: [{ type: "claude", model: "claude-opus-5", effort: "high" }],
    publisher: { type: "claude", model: "claude-opus-5", effort: "high" },
    jobId: 1,
    jobKey: "k1",
    delivery: "d1",
    jobKind: "implement",
  });
  return store;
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
    base: {
      label: "kirmanak:main",
      ref: "main",
      sha: "basesha",
      repo,
      repo_id: repo.id,
    },
  });
}

function followupApi(): IssueApi & { comments: string[] } {
  const comments: string[] = [];
  const fake = makeIssueApi({
    getIssue: async () => makeIssue(),
    listOpenPulls: async () => [jumiPr()],
    createIssueComment: async (_owner, _repo, _index, body) => {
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
  });
  return Object.assign(fake, { comments });
}

function conflictApi(): IssueApi & { comments: string[] } {
  const comments: string[] = [];
  const fake = makeIssueApi({
    listOpenPulls: async () => [jumiPr()],
    createIssueComment: async (_owner, _repo, _index, body) => {
      comments.push(body);
      return makeComment({ body });
    },
    updateIssueComment: async (_owner, _repo, _id, body) => {
      comments.push(body);
      return makeComment({ body });
    },
  });
  return Object.assign(fake, { comments });
}

function followupJob() {
  return makeIssueJob({
    mode: "follow-up",
    prNumber: 127,
    trigger: { event: "issue_comment", commentId: 55, sender: "alice" },
  });
}

function conflictJob() {
  return makeIssueJob({
    mode: "conflict",
    prNumber: 127,
    action: "push",
    trigger: { event: "push", sender: "alice" },
  });
}

function stripGitConfigArgs(args: string[]): string[] {
  const result = [...args];
  while (result[0] === "-c") result.splice(0, 2);
  return result;
}

const followupGit: GitRunner = async (args) => {
  const gitArgs = stripGitConfigArgs(args);
  if (gitArgs[0] === "rev-parse") return "abc123";
  if (gitArgs[0] === "status") return " M src/demo.ts";
  if (gitArgs[0] === "rev-list") return "0";
  return "";
};

function conflictGit(): GitRunner {
  let openCodeRan = false;
  return async (args) => {
    const gitArgs = stripGitConfigArgs(args);
    if (gitArgs[0] === "merge-base" && gitArgs.includes("--is-ancestor") && gitArgs.includes("HEAD")) {
      throw new Error("git merge-base --is-ancestor failed with exit code 1");
    }
    if (gitArgs[0] === "rev-parse" && gitArgs.includes("origin/main")) return "basesha";
    if (gitArgs[0] === "rev-parse") return "headsha";
    if (gitArgs[0] === "merge") throw new Error("git merge failed with exit code 1");
    if (gitArgs[0] === "diff" && gitArgs.includes("--diff-filter=U")) return "src/demo.ts";
    if (gitArgs[0] === "grep") return openCodeRan ? "" : "src/demo.ts";
    if (gitArgs[0] === "add" && gitArgs.includes("-A")) openCodeRan = true;
    return "";
  };
}

async function runFollowUp(input: {
  cooldowns?: RunnerCooldownStore;
  engine: (opts: EngineRunOptions) => Promise<EngineResult>;
  provenance?: MemoryProvenanceStore;
  logs?: string[];
}) {
  return withDirs(async (home, workdir) => {
    const api = followupApi();
    const seen: string[] = [];
    let result: Awaited<ReturnType<typeof implementFollowUp>> | undefined;
    let caught: unknown;
    try {
      result = await implementFollowUp({
        api,
        job: followupJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "opencode/primary",
        chain: CHAIN,
        runnerSelection: "random-start",
        runnerRandom: () => 0.99,
        independentReview: POLICY,
        provenance: input.provenance ?? (await claudeWrittenStore()),
        ...(input.cooldowns ? { runnerCooldowns: input.cooldowns } : {}),
        cooldownNowMs: () => NOW,
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: followupGit,
        openCodeRunner: async (opts) => {
          seen.push(opts.runnerName ?? opts.model);
          return input.engine(opts);
        },
        logger: (message) => input.logs?.push(message),
      });
    } catch (err) {
      caught = err;
    }
    return { api, seen, result, caught };
  });
}

async function runConflict(input: {
  cooldowns?: RunnerCooldownStore;
  engine: (opts: EngineRunOptions) => Promise<EngineResult>;
  provenance?: MemoryProvenanceStore;
}) {
  return withDirs(async (home, workdir) => {
    const api = conflictApi();
    const seen: string[] = [];
    let result: Awaited<ReturnType<typeof implementConflict>> | undefined;
    let caught: unknown;
    try {
      result = await implementConflict({
        api,
        job: conflictJob(),
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "bot-token",
        botUsername: "jumi",
        model: "opencode/primary",
        chain: CHAIN,
        runnerSelection: "random-start",
        runnerRandom: () => 0.99,
        independentReview: POLICY,
        provenance: input.provenance ?? (await claudeWrittenStore()),
        ...(input.cooldowns ? { runnerCooldowns: input.cooldowns } : {}),
        cooldownNowMs: () => NOW,
        home,
        workdir,
        heartbeatIntervalMs: 0,
        gitRunner: conflictGit(),
        openCodeRunner: async (opts) => {
          seen.push(opts.runnerName ?? opts.model);
          return input.engine(opts);
        },
        logger: () => undefined,
      });
    } catch (err) {
      caught = err;
    }
    return { api, seen, result, caught };
  });
}

async function buildWorkerChain(input: {
  cooldowns: RunnerCooldownStore;
  provenance?: MemoryProvenanceStore;
  chain?: NamedRunner[];
  runnerRandom?: () => number;
}) {
  const seen: string[] = [];
  const logs: string[] = [];
  const active = await buildActiveWorkerEngine({
    baseEngine: async (opts) => {
      seen.push(opts.runnerName ?? opts.model);
      return { status: "ok" };
    },
    baseChain: input.chain ?? CHAIN,
    effectiveChain: input.chain ?? CHAIN,
    runnerSelection: "random-start",
    runnerRandom: input.runnerRandom ?? (() => 0.99),
    independentReview: POLICY,
    provenance: input.provenance ?? (await claudeWrittenStore()),
    runnerCooldowns: input.cooldowns,
    cooldownNowMs: () => NOW,
    owner: "kirmanak",
    repo: "demo",
    prNumber: 127,
    headSha: "headsha",
    loop: {} as ClaimedLoop,
    log: (message) => logs.push(message),
  });
  await active.engine({ model: "opencode/primary", workdir: "/tmp" });
  return { active, seen, logs };
}

describe("follow-up and conflict runner cooldowns", () => {
  test("follow-up skips a cooled writer-family runner and starts only claude", async () => {
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordCredit("claude-api", { nowMs: NOW });
    const logs: string[] = [];
    const { seen, caught } = await runFollowUp({
      cooldowns,
      logs,
      engine: async () => ({ status: "ok" }),
    });
    expect(caught).toBeUndefined();
    expect(seen).toEqual(["claude"]);
    const selection = logs.find(
      (line) => line.includes("event=runner_selection") && line.includes("job=kirmanak/demo#127")
    );
    expect(selection).toContain("start=claude");
    expect(selection).toContain("order=claude->codex");
    expect(selection).toContain("sticky=writer-family");
  });

  test("conflict skips a cooled writer-family runner and starts only claude", async () => {
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordCredit("claude-api", { nowMs: NOW });
    const { seen, caught } = await runConflict({
      cooldowns,
      engine: async () => ({ status: "ok" }),
    });
    expect(caught).toBeUndefined();
    expect(seen).toEqual(["claude"]);
  });

  test("follow-up records claude-api's credit cooldown after a credit failure", async () => {
    const cooldowns = new RunnerCooldownStore();
    const { seen, caught } = await runFollowUp({
      cooldowns,
      engine: async (opts) => {
        if (opts.runnerName === "claude-api") {
          return { status: "stuck", message: "Credit balance is too low" };
        }
        return { status: "ok" };
      },
    });
    expect(caught).toBeUndefined();
    expect(seen).toEqual(["claude-api", "claude"]);
    expect(cooldowns.isCooled("claude-api", NOW)).toBe(true);
    expect(cooldowns.entry("claude-api")?.reason).toBe("credit");
  });

  test("conflict records claude-api's credit cooldown after a credit failure", async () => {
    const cooldowns = new RunnerCooldownStore();
    const { seen, caught } = await runConflict({
      cooldowns,
      engine: async (opts) => {
        if (opts.runnerName === "claude-api") {
          return { status: "stuck", message: "Credit balance is too low" };
        }
        return { status: "ok" };
      },
    });
    expect(caught).toBeUndefined();
    expect(seen).toEqual(["claude-api", "claude"]);
    expect(cooldowns.isCooled("claude-api", NOW)).toBe(true);
    expect(cooldowns.entry("claude-api")?.reason).toBe("credit");
  });

  test("cooldowns keep writer-family order without regrouping by family", async () => {
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordCredit("claude-api", { nowMs: NOW });
    const { active, seen } = await buildWorkerChain({
      cooldowns,
      chain: [claudeApi, codex, claude],
    });
    expect(active.chain?.map((r) => r.name)).toEqual(["codex", "claude"]);
    expect(seen).toEqual(["codex"]);
  });

  test("both Claude runners cooled start codex", async () => {
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordCredit("claude-api", { nowMs: NOW });
    cooldowns.recordQuota("claude", { retryAfterMs: 10 * 60 * 1000, nowMs: NOW });
    const { active, seen } = await buildWorkerChain({ cooldowns });
    expect(active.chain?.map((r) => r.name)).toEqual(["codex"]);
    expect(seen).toEqual(["codex"]);
  });

  test("all runners cooled tries the earliest expiry first", async () => {
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordQuota("codex", { retryAfterMs: 30 * 60 * 1000, nowMs: NOW });
    cooldowns.recordCredit("claude-api", { nowMs: NOW });
    cooldowns.recordQuota("claude", { retryAfterMs: 10 * 60 * 1000, nowMs: NOW });
    const { active, seen } = await buildWorkerChain({ cooldowns });
    expect(active.chain?.map((r) => r.name)).toEqual(["claude", "codex", "claude-api"]);
    expect(seen).toEqual(["claude"]);
  });

  test("only codex cooled still starts claude-api", async () => {
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordQuota("codex", { retryAfterMs: 30 * 60 * 1000, nowMs: NOW });
    const { active, seen } = await buildWorkerChain({ cooldowns });
    expect(active.chain?.map((r) => r.name)).toEqual(["claude-api", "claude"]);
    expect(seen).toEqual(["claude-api"]);
  });

  test("an expired cooldown does not skip the runner", async () => {
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordCredit("claude-api", { nowMs: NOW - 7 * 60 * 60 * 1000 });
    const { active, seen } = await buildWorkerChain({ cooldowns });
    expect(active.chain?.map((r) => r.name)).toEqual(["claude-api", "claude", "codex"]);
    expect(seen).toEqual(["claude-api"]);
  });

  test("without a sticky family cooldowns filter the existing order", async () => {
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordCredit("claude-api", { nowMs: NOW });
    const { active, seen } = await buildWorkerChain({
      cooldowns,
      provenance: new MemoryProvenanceStore(),
    });
    expect(active.chain?.map((r) => r.name)).toEqual(["codex", "claude"]);
    expect(seen).toEqual(["codex"]);
  });

  test("skipped claude-api API key is still redacted from published text", async () => {
    const secret = "sk-ant-1489-secret-value";
    await withEnv({ [API_KEY_ENV]: secret }, async () => {
      const cooldowns = new RunnerCooldownStore();
      cooldowns.recordCredit("claude-api", { nowMs: NOW });
      const { api, seen, caught } = await runFollowUp({
        cooldowns,
        engine: async () => {
          throw new EngineFailedError(`provider failed with ${secret}`, false);
        },
      });
      expect(caught).toBeInstanceOf(EngineFailedError);
      expect(seen).toEqual(["claude"]);
      const published = api.comments.join("\n");
      expect(published).not.toContain(secret);
      expect(published).toContain("***");
    });
  });

  test("quota wait with claude-api already cooled uses the earliest cooldown of all three", async () => {
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordQuota("claude-api", { retryAfterMs: 5 * 60 * 1000, nowMs: NOW });
    const { seen, caught } = await runFollowUp({
      cooldowns,
      engine: async () => ({ status: "stuck", message: QUOTA_MESSAGE, quota: "resetting" }),
    });
    expect(seen).toEqual(["claude", "codex"]);
    expect(isQuotaWaitError(caught)).toBe(true);
    const backoff = (caught as { backoffMs: number }).backoffMs;
    expect(backoff).toBeGreaterThanOrEqual(5 * 60 * 1000);
    expect(backoff).toBeLessThan(10 * 60 * 1000);
  });

  test("conflict quota wait with claude-api already cooled uses the earliest cooldown of all three", async () => {
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordQuota("claude-api", { retryAfterMs: 5 * 60 * 1000, nowMs: NOW });
    const { seen, caught } = await runConflict({
      cooldowns,
      engine: async () => ({ status: "stuck", message: QUOTA_MESSAGE, quota: "resetting" }),
    });
    expect(seen).toEqual(["claude", "codex"]);
    expect(isQuotaWaitError(caught)).toBe(true);
    const backoff = (caught as { backoffMs: number }).backoffMs;
    expect(backoff).toBeGreaterThanOrEqual(5 * 60 * 1000);
    expect(backoff).toBeLessThan(10 * 60 * 1000);
  });
});
