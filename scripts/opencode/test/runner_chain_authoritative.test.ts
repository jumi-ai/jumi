import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beginClaimedWorktree, type ClaimedWorktree, isClaimedEarlyResult } from "../src/claimed_worktree.ts";
import { RUNNER_AUTH_API_KEY } from "../src/claude_credentials.ts";
import { type Engine, type EngineResult, type EngineRunOptions } from "../src/engine.ts";
import { withEngineChain } from "../src/fallback.ts";
import { CREDIT_QUOTA_MESSAGE, QUOTA_MESSAGE } from "../src/quota.ts";
import { reviewPullRequest } from "../src/review.ts";
import { RunnerCooldownStore } from "../src/runner_cooldown.ts";
import { modelsFromCatalog, orderedRunners, parseRunnersCatalog, type RunnerType } from "../src/runners.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { makeBranch, makeFile, makePR } from "./fixtures.ts";
import { frozenGit } from "./harness/git.ts";
import { withDirs, withWorkspace } from "./harness/temp.ts";

const API_KEY_ENV = "ANTHROPIC_API_KEY_HOMELAB";
const NOW = 1_700_000_000_000;
const QUOTA_STUCK: EngineResult = { status: "stuck", message: QUOTA_MESSAGE, quota: "resetting" };
const CREDIT_STUCK: EngineResult = { status: "stuck", message: CREDIT_QUOTA_MESSAGE, quota: "hard" };
const AUTH_FAILED: EngineResult = { status: "exit", exitCode: 1, message: "Please sign in", auth: true };

function incidentCatalog() {
  return parseRunnersCatalog({
    runners: {
      codex: { type: "codex", model: "gpt-6.2-sol", effort: "high" },
      "claude-api": {
        type: "claude",
        model: "claude-opus-5",
        effort: "high",
        auth: RUNNER_AUTH_API_KEY,
        authEnv: API_KEY_ENV,
      },
      claude: { type: "claude", model: "claude-opus-5", effort: "high" },
    },
    chain: ["codex", "claude-api", "claude"],
    selection: "random-start",
  });
}

interface ExpectedRunner {
  name: string;
  type: RunnerType;
  model: string;
  effort: string;
  auth?: string;
  authEnv?: string;
  keyEnvNames?: string[];
}

const CODEX_EXPECTED: ExpectedRunner = {
  name: "codex",
  type: "codex",
  model: "gpt-6.2-sol",
  effort: "high",
};

const CLAUDE_API_EXPECTED: ExpectedRunner = {
  name: "claude-api",
  type: "claude",
  model: "claude-opus-5",
  effort: "high",
  auth: RUNNER_AUTH_API_KEY,
  authEnv: API_KEY_ENV,
  keyEnvNames: [API_KEY_ENV],
};

const SURVIVORS: Array<{
  label: string;
  cool: (store: RunnerCooldownStore) => void;
  expected: ExpectedRunner;
}> = [
  {
    label: "Codex survivor",
    cool: (store) => {
      store.recordCredit("claude-api", { nowMs: NOW });
      store.recordQuota("claude", { nowMs: NOW });
    },
    expected: CODEX_EXPECTED,
  },
  {
    label: "API-key Claude survivor",
    cool: (store) => {
      store.recordCredit("codex", { nowMs: NOW });
      store.recordQuota("claude", { nowMs: NOW });
    },
    expected: CLAUDE_API_EXPECTED,
  },
];

function expectRunnerIdentity(opts: EngineRunOptions, expected: ExpectedRunner): void {
  expect(opts.runnerName).toBe(expected.name);
  expect(opts.type).toBe(expected.type);
  expect(opts.model).toBe(expected.model);
  expect(opts.effort).toBe(expected.effort);
  expect(opts.variant).toBeUndefined();
  expect(opts.auth).toBe(expected.auth);
  expect(opts.authEnv).toBe(expected.authEnv);
  if (expected.keyEnvNames) expect(opts.keyEnvNames).toEqual(expected.keyEnvNames);
  else expect(opts.keyEnvNames).toBeUndefined();
}

async function beginFromCatalog(input: {
  home: string;
  workdir: string;
  cooldowns: RunnerCooldownStore;
  logs: string[];
  engine: Engine;
}) {
  const catalog = incidentCatalog();
  const models = modelsFromCatalog(catalog);
  expect(models.fallbackModel).toBe("claude-opus-5");
  const claimed = await beginClaimedWorktree({
    job: { owner: "o", repo: "r", issueNumber: 1, issueUpdatedAt: new Date(NOW).toISOString() },
    home: input.home,
    workdir: input.workdir,
    fallbackEngine: input.engine,
    fallbackModel: models.fallbackModel,
    fallbackVariant: models.fallbackVariant,
    chain: orderedRunners(catalog),
    runnerSelection: catalog.selection,
    runnerRandom: () => 0,
    runnerCooldowns: input.cooldowns,
    cooldownNowMs: () => NOW,
    logger: (message) => input.logs.push(message),
    useClaim: false,
  });
  if (isClaimedEarlyResult(claimed)) throw new Error(`expected claimed worktree, got ${claimed.status}`);
  return { claimed, models };
}

function runClaimedEngine(claimed: ClaimedWorktree, model: string) {
  return claimed.engine({
    model,
    workdir: claimed.worktree,
    reviewLabel: "o/r#1",
    trace: { kind: "implement", owner: "o", repo: "r", sha: "abc123", jobId: "job-1" },
  });
}

describe("supplied runner chain authority", () => {
  for (const scenario of SURVIVORS) {
    test(`beginClaimedWorktree keeps the surviving ${scenario.label} identity with compatibility fallback set`, async () => {
      await withDirs(async (home, workdir) => {
        const cooldowns = new RunnerCooldownStore();
        scenario.cool(cooldowns);
        const spawned: EngineRunOptions[] = [];
        const logs: string[] = [];
        const { claimed, models } = await beginFromCatalog({
          home,
          workdir,
          cooldowns,
          logs,
          engine: async (opts) => {
            spawned.push(opts);
            return { status: "ok", exitCode: 0 };
          },
        });
        expect(claimed.effectiveChain?.map((runner) => runner.name)).toEqual([scenario.expected.name]);
        const result = await runClaimedEngine(claimed, models.model);
        expect(result.status).toBe("ok");
        expect(spawned).toHaveLength(1);
        expectRunnerIdentity(spawned[0]!, scenario.expected);
        expect(
          logs.some(
            (line) =>
              line.includes("event=runner_selection") &&
              line.includes(`start=${scenario.expected.name}`) &&
              line.includes(`order=${scenario.expected.name}`)
          )
        ).toBe(true);
        expect(logs.some((line) => line.includes("event=runner_selection") && line.includes("start=primary"))).toBe(
          false
        );
      });
    });
  }

  test("survivor quota failure records its own cooldown without spawning another runner", async () => {
    await withDirs(async (home, workdir) => {
      const cooldowns = new RunnerCooldownStore();
      cooldowns.recordCredit("claude-api", { nowMs: NOW });
      cooldowns.recordQuota("claude", { nowMs: NOW });
      const spawned: EngineRunOptions[] = [];
      const logs: string[] = [];
      const { claimed, models } = await beginFromCatalog({
        home,
        workdir,
        cooldowns,
        logs,
        engine: async (opts) => {
          spawned.push(opts);
          return QUOTA_STUCK;
        },
      });
      const result = await runClaimedEngine(claimed, models.model);
      expect(result.status).toBe("stuck");
      expect(result.runner).toEqual({ type: "codex", model: "gpt-6.2-sol", effort: "high" });
      expect(spawned).toHaveLength(1);
      expectRunnerIdentity(spawned[0]!, CODEX_EXPECTED);
      expect(cooldowns.entry("codex")).toMatchObject({ reason: "quota" });
      expect(cooldowns.cooldownUntil("codex")).toBeGreaterThan(NOW);
      expect(cooldowns.entry("primary")).toBeUndefined();
      expect(cooldowns.entry("fallback")).toBeUndefined();
      expect(logs.some((line) => line.includes("event=opencode_hop"))).toBe(false);
    });
  });

  test("credit and auth failures record the survivor's cooldown under its own name", async () => {
    const failures = [
      { result: CREDIT_STUCK, reason: "credit" },
      { result: AUTH_FAILED, reason: "auth" },
    ] as const;
    for (const failure of failures) {
      await withDirs(async (home, workdir) => {
        const cooldowns = new RunnerCooldownStore();
        cooldowns.recordQuota("codex", { nowMs: NOW });
        cooldowns.recordQuota("claude", { nowMs: NOW });
        const spawned: EngineRunOptions[] = [];
        const logs: string[] = [];
        const { claimed, models } = await beginFromCatalog({
          home,
          workdir,
          cooldowns,
          logs,
          engine: async (opts) => {
            spawned.push(opts);
            return failure.result;
          },
        });
        const result = await runClaimedEngine(claimed, models.model);
        expect(result.status).toBe(failure.result.status);
        expect(spawned).toHaveLength(1);
        expectRunnerIdentity(spawned[0]!, CLAUDE_API_EXPECTED);
        expect(cooldowns.entry("claude-api")?.reason).toBe(failure.reason);
        expect(cooldowns.entry("primary")).toBeUndefined();
        expect(cooldowns.entry("fallback")).toBeUndefined();
      });
    }
  });

  for (const scenario of SURVIVORS) {
    test(`review with independent review disabled uses the sole healthy ${scenario.label}`, async () => {
      await withWorkspace(async (workspace) => {
        const catalog = incidentCatalog();
        const models = modelsFromCatalog(catalog);
        expect(models.fallbackModel).toBe("claude-opus-5");
        const cooldowns = new RunnerCooldownStore();
        scenario.cool(cooldowns);
        const spawned: EngineRunOptions[] = [];
        const logs: string[] = [];
        const result = await reviewPullRequest({
          owner: "kirmanak",
          repo: "demo",
          prNumber: 7,
          model: models.model,
          ...(models.variant ? { variant: models.variant } : {}),
          fallbackModel: models.fallbackModel,
          ...(models.fallbackVariant ? { fallbackVariant: models.fallbackVariant } : {}),
          chain: orderedRunners(catalog),
          runnerSelection: catalog.selection,
          runnerRandom: () => 0,
          independentReview: { enabled: false, groups: {} },
          runnerCooldowns: cooldowns,
          cooldownNowMs: () => NOW,
          workspace,
          giteaUrl: "https://gitea.example",
          giteaToken: "token",
          botUsername: "jumi",
          workspacePreparer: async () => undefined,
          gitRunner: frozenGit("head1"),
          logger: (message) => logs.push(message),
          verdictContract: "legacy",
          api: makeReviewApi({
            getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }),
            getPRFiles: async () => [makeFile()],
            listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
          }),
          engine: async (opts) => {
            spawned.push(opts);
            await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
            return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
          },
        });
        expect(result).toEqual({ status: "posted" });
        expect(spawned).toHaveLength(1);
        expectRunnerIdentity(spawned[0]!, scenario.expected);
        expect(
          logs.some(
            (line) => line.includes("event=runner_selection") && line.includes(`start=${scenario.expected.name}`)
          )
        ).toBe(true);
        expect(logs.some((line) => line.includes("event=runner_selection") && line.includes("start=primary"))).toBe(
          false
        );
      });
    });
  }

  test("one cooled runner still lets a quota failure hop to the other healthy runner", async () => {
    await withDirs(async (home, workdir) => {
      const cooldowns = new RunnerCooldownStore();
      cooldowns.recordCredit("claude", { nowMs: NOW });
      const spawned: EngineRunOptions[] = [];
      const logs: string[] = [];
      const { claimed, models } = await beginFromCatalog({
        home,
        workdir,
        cooldowns,
        logs,
        engine: async (opts) => {
          spawned.push(opts);
          return opts.runnerName === "codex" ? QUOTA_STUCK : { status: "ok", exitCode: 0 };
        },
      });
      expect(claimed.effectiveChain?.map((runner) => runner.name)).toEqual(["codex", "claude-api"]);
      const result = await runClaimedEngine(claimed, models.model);
      expect(result.status).toBe("ok");
      expect(spawned.map((opts) => opts.runnerName)).toEqual(["codex", "claude-api"]);
      expectRunnerIdentity(spawned[0]!, { ...CODEX_EXPECTED, keyEnvNames: [API_KEY_ENV] });
      expectRunnerIdentity(spawned[1]!, CLAUDE_API_EXPECTED);
      expect(cooldowns.entry("codex")?.reason).toBe("quota");
      expect(cooldowns.entry("claude")?.reason).toBe("credit");
      expect(cooldowns.entry("claude-api")).toBeUndefined();
    });
  });

  test("all cooled keeps the full chain ordered by earliest cooldown expiry", async () => {
    await withDirs(async (home, workdir) => {
      const cooldowns = new RunnerCooldownStore();
      cooldowns.recordQuota("codex", { retryAfterMs: 3 * 60 * 1000, nowMs: NOW });
      cooldowns.recordQuota("claude-api", { retryAfterMs: 1 * 60 * 1000, nowMs: NOW });
      cooldowns.recordQuota("claude", { retryAfterMs: 2 * 60 * 1000, nowMs: NOW });
      const spawned: EngineRunOptions[] = [];
      const logs: string[] = [];
      const { claimed, models } = await beginFromCatalog({
        home,
        workdir,
        cooldowns,
        logs,
        engine: async (opts) => {
          spawned.push(opts);
          return { status: "ok", exitCode: 0 };
        },
      });
      expect(claimed.effectiveChain?.map((runner) => runner.name)).toEqual(["claude-api", "claude", "codex"]);
      await runClaimedEngine(claimed, models.model);
      expect(spawned).toHaveLength(1);
      expectRunnerIdentity(spawned[0]!, CLAUDE_API_EXPECTED);
    });
  });
});

describe("withEngineChain supplied chain", () => {
  test("single-entry chain with compatibility fallback keeps the runner and cannot hop", async () => {
    const calls: EngineRunOptions[] = [];
    const cooldowns = new RunnerCooldownStore();
    const engine: Engine = async (opts) => {
      calls.push(opts);
      return { status: "exit", exitCode: 1, message: "429 rate limit exceeded" };
    };
    const result = await withEngineChain(engine, {
      chain: [
        {
          name: "claude-api",
          type: "claude",
          model: "claude-opus-5",
          effort: "high",
          auth: RUNNER_AUTH_API_KEY,
          authEnv: API_KEY_ENV,
        },
      ],
      fallbackModel: "anthropic/claude-sonnet-4-6",
      fallbackVariant: "high",
      logger: () => undefined,
      runnerCooldowns: cooldowns,
      cooldownNowMs: () => NOW,
    })({ model: "openai/gpt-5.5", variant: "xhigh", workdir: "/tmp" });
    expect(result.status).toBe("exit");
    expect(calls).toHaveLength(1);
    expectRunnerIdentity(calls[0]!, CLAUDE_API_EXPECTED);
    expect(cooldowns.size()).toBe(0);
  });

  test("calls without a chain keep their model-fallback behaviour", async () => {
    const models: string[] = [];
    const engine: Engine = async (opts) => {
      models.push(opts.model);
      if (opts.model === "openai/gpt-5.5") {
        return { status: "exit", exitCode: 1, message: "429 rate limit exceeded" };
      }
      return { status: "ok", exitCode: 0, stdout: "done" };
    };
    const result = await withEngineChain(engine, {
      fallbackModel: "anthropic/claude-sonnet-4-6",
      fallbackVariant: "high",
    })({ model: "openai/gpt-5.5", variant: "xhigh", workdir: "/tmp" });
    expect(result.status).toBe("ok");
    expect(models).toEqual(["openai/gpt-5.5", "anthropic/claude-sonnet-4-6"]);
  });
});
