import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CLAUDE_SWITCH_MODELS_OFF_SETTINGS_JSON,
  checkClaudeRefusal,
  createClaudeStreamInspection,
  inspectClaudeStreamEvent,
} from "../src/claude_refusal.ts";
import {
  judgeSwitchModelsOff,
  judgeSwitchModelsOffReported,
  parseSwitchSettingsReport,
  switchSettingsQueryArgv,
} from "../src/claude_switch_probe.ts";
import { makeIssueApi, makeReviewApi } from "../src/forge_fake.ts";
import { implementIssue } from "../src/implement.ts";
import {
  PI_CLAUDE_CREDENTIAL_REF,
  PI_CLAUDE_EFFORT,
  PI_CLAUDE_ENDPOINT,
  PI_CLAUDE_MODEL,
  PI_CLAUDE_OPUS_56_MODEL,
  PI_CLAUDE_PAYER,
  PI_CLAUDE_POOL,
  PI_CLAUDE_PROVIDER,
} from "../src/pi_claude.ts";
import { parsePiClaudeHelperStream } from "../src/pi_claude_stream.ts";
import { type PiJobSeams, runPiReviewJob, runPiWorkerJob } from "../src/pi_jobs.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { MemoryProvenanceStore } from "../src/provenance.ts";
import type { ReviewApi } from "../src/review.ts";
import { reviewPullRequest } from "../src/review.ts";
import type { NamedRunner } from "../src/runners.ts";
import { renderTokenMetrics, resetTokenMetricsForTests } from "../src/token_metrics.ts";
import { emptyCiMethods, makeBranch, makeFile, makeIssueJob, makePR } from "./fixtures.ts";
import { withFakeBins } from "./harness/bins.ts";
import { withEnv } from "./harness/env.ts";
import { git } from "./harness/git.ts";
import { withTempDirs } from "./harness/temp.ts";

const HEAD = "a".repeat(40);
const CLAUDE_A: NamedRunner = { name: "claude-a", type: "claude", model: "claude-opus-5-5", effort: "high" };
const CLAUDE_B: NamedRunner = { name: "claude-b", type: "claude", model: "claude-opus-5", effort: "high" };

afterEach(() => {
  resetTokenMetricsForTests();
});

function emit(value: unknown): string {
  return `printf '%s\\n' '${JSON.stringify(value)}'`;
}

function modelUsage(models: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(
    models.map((model) => [
      model,
      {
        inputTokens: 10,
        outputTokens: 2,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        thinkingTokens: 0,
        canonicalModel: model,
      },
    ])
  );
}

function reviewResultEvent(models: readonly string[], text = JSON.stringify({ final: "Looks good" })): string {
  return emit({
    type: "result",
    subtype: "success",
    is_error: false,
    stop_reason: "end_turn",
    result: text,
    modelUsage: modelUsage(models),
  });
}

function refusalSystemEvent(category = "cyber", originalModel = "claude-opus-5-5"): string {
  return emit({
    type: "system",
    subtype: "model_refusal_no_fallback",
    original_model: originalModel,
    api_refusal_category: category,
  });
}

function refusalResultEvent(): string {
  return emit({
    type: "result",
    subtype: "success",
    is_error: true,
    stop_reason: "refusal",
    result: "API Error: safety classifier flagged the request",
    modelUsage: modelUsage(["claude-opus-5-5"]),
  });
}

function writeReviewArtifact(): string {
  return `printf 'Looks good\\n<!-- jumi-check: success -->\\n' > "$PWD/JUMI_REVIEW.md"`;
}

function countedScript(logPath: string, first: string, rest: string = first): string {
  return `#!/bin/sh
log='${logPath}'
count=0
if [ -f "$log" ]; then count=$(wc -l < "$log" | tr -d ' '); fi
count=$((count + 1))
printf '%s\\n' "$*" >> "$log"
if [ "$count" = "1" ]; then
${first}
else
${rest}
fi
`;
}

function scheduledScript(logPath: string, branches: readonly string[]): string {
  const first = branches[0] ?? "exit 1";
  const last = branches.at(-1) ?? first;
  const middle = branches
    .slice(1, -1)
    .map((body, index) => `elif [ "$count" = "${index + 2}" ]; then\n${body}`)
    .join("\n");
  return `#!/bin/sh
log='${logPath}'
count=0
if [ -f "$log" ]; then count=$(wc -l < "$log" | tr -d ' '); fi
count=$((count + 1))
printf '%s\\n' "$*" >> "$log"
if [ "$count" = "1" ]; then
${first}
${middle ? `${middle}\n` : ""}else
${last}
fi
`;
}

function successReviewBranch(models: readonly string[], writeFile = true): string {
  return `${writeFile ? `${writeReviewArtifact()}\n` : ""}${reviewResultEvent(models)}\nexit 0`;
}

function refusalBranch(exitCode: number, writeFile = false, category = "cyber"): string {
  return `${writeFile ? `${writeReviewArtifact()}\n` : ""}${refusalSystemEvent(category)}\n${refusalResultEvent()}\nexit ${exitCode}`;
}

function mismatchBranch(requested: string, observed: string, writeFile = false): string {
  return `${writeFile ? `${writeReviewArtifact()}\n` : ""}${reviewResultEvent([requested, observed])}\nexit 0`;
}

async function withCountedClaude(
  first: string | ((logPath: string) => string),
  run: (ctx: { home: string; workdir: string; logPath: string; calls: () => Promise<string[]> }) => Promise<void>,
  rest?: string | ((logPath: string) => string)
): Promise<void> {
  await withTempDirs(["jumi-claude-switch-log-"], async (logDir) => {
    const logPath = join(logDir!, "calls.log");
    const firstBody = typeof first === "function" ? first(logPath) : first;
    const restBody = rest === undefined ? firstBody : typeof rest === "function" ? rest(logPath) : rest;
    const script = countedScript(logPath, firstBody, restBody);
    await withFakeBins({ claude: script }, async ({ home, workdir }) => {
      await run({
        home,
        workdir,
        logPath,
        calls: async () => (await readFile(logPath, "utf8").catch(() => "")).trim().split("\n").filter(Boolean),
      });
    });
  });
}

async function withScheduledClaude(
  branches: readonly string[],
  run: (ctx: { home: string; workdir: string; calls: () => Promise<string[]> }) => Promise<void>
): Promise<void> {
  await withTempDirs(["jumi-claude-switch-log-"], async (logDir) => {
    const logPath = join(logDir!, "calls.log");
    await withFakeBins({ claude: scheduledScript(logPath, branches) }, async ({ home, workdir }) => {
      await run({
        home,
        workdir,
        calls: async () => (await readFile(logPath, "utf8").catch(() => "")).trim().split("\n").filter(Boolean),
      });
    });
  });
}

function legacyReviewApi(record: {
  statuses: Array<{ state: string; description?: string }>;
  reviews: string[];
  comments: string[];
}): ReviewApi {
  return makeReviewApi({
    getRepo: async () => ({
      name: "demo",
      full_name: "o/r",
      html_url: "https://example/o/r",
      clone_url: "https://example/o/r.git",
      default_branch: "main",
      owner: { login: "o" },
      private: false,
    }),
    getPR: async () =>
      makePR({
        number: 7,
        head: makeBranch({
          sha: HEAD,
          repo: { full_name: "o/r", clone_url: "https://example/o/r.git" } as never,
        }),
      }),
    getPRFiles: async () => [makeFile({ filename: "src/demo.ts" })],
    getRepoFile: async () => ({ found: false }),
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
    createPullReview: async (...args) => {
      const body = (args[3] as { body?: string } | undefined)?.body ?? "";
      record.reviews.push(body);
      return { id: record.reviews.length };
    },
    createIssueComment: async (_owner, _repo, _index, body) => {
      record.comments.push(body);
      return { id: record.comments.length, body, user: { login: "jumi" }, created_at: "", updated_at: "" };
    },
    createCommitStatus: async (_owner, _repo, _sha, status) => {
      record.statuses.push({ state: status.state, description: status.description });
      return status;
    },
  }) as unknown as ReviewApi;
}

async function runLegacyReview(opts: {
  first: string | ((logPath: string) => string);
  rest?: string | ((logPath: string) => string);
  chain: NamedRunner[];
  prBody?: string;
}) {
  let outcome!: {
    result?: Awaited<ReturnType<typeof reviewPullRequest>>;
    error?: unknown;
    logs: string[];
    persisted: Array<{ kind: string; markdown?: string; error?: string; reason?: string }>;
    statuses: Array<{ state: string; description?: string }>;
    reviews: string[];
    comments: string[];
    calls: string[];
  };
  await withCountedClaude(
    opts.first,
    async ({ home, workdir, calls }) => {
      const logs: string[] = [];
      const persisted: Array<{ kind: string; markdown?: string; error?: string; reason?: string }> = [];
      const record = {
        statuses: [] as Array<{ state: string; description?: string }>,
        reviews: [] as string[],
        comments: [] as string[],
      };
      let result: Awaited<ReturnType<typeof reviewPullRequest>> | undefined;
      let error: unknown;
      try {
        result = await reviewPullRequest({
          owner: "o",
          repo: "r",
          prNumber: 7,
          model: opts.chain[0]!.model,
          chain: opts.chain,
          workspace: workdir,
          home,
          giteaUrl: "https://example",
          giteaToken: "test-token",
          botUsername: "jumi",
          workspacePreparer: async () => undefined,
          gitRunner: async (args: string[]) => {
            if (args[0] === "rev-parse") return HEAD;
            if (args[0] === "status") return "?? JUMI_REVIEW.md";
            if (args[0] === "ls-files" || args[0] === "checkout" || args[0] === "ls-tree") return "";
            throw new Error(`unexpected git ${args.join(" ")}`);
          },
          logger: (line: string) => logs.push(line),
          verdictContract: "legacy",
          maxIncompleteRetries: 0,
          persistResult: async (row) => {
            persisted.push(row as { kind: string; markdown?: string; error?: string; reason?: string });
          },
          api: legacyReviewApi(record),
        });
      } catch (err) {
        error = err;
      }
      outcome = {
        result,
        error,
        logs,
        persisted,
        statuses: record.statuses,
        reviews: record.reviews,
        comments: record.comments,
        calls: await calls(),
      };
    },
    opts.rest
  );
  return outcome;
}

function piClaudeCatalog(names: readonly string[], model: string = PI_CLAUDE_MODEL): PiProfileCatalog {
  return Object.fromEntries(
    names.map((name) => [
      name,
      {
        provider: PI_CLAUDE_PROVIDER,
        model,
        effort: PI_CLAUDE_EFFORT,
        endpoint: PI_CLAUDE_ENDPOINT,
        fundingPool: PI_CLAUDE_POOL,
        payer: PI_CLAUDE_PAYER,
        credentialRef: PI_CLAUDE_CREDENTIAL_REF,
        scopes: ["public"],
      },
    ])
  );
}

function piDeployment(names: readonly string[], model: string = PI_CLAUDE_MODEL) {
  return { mode: "pi" as const, catalog: piClaudeCatalog(names, model), allowlist: [...names] };
}

function piWorkerApi() {
  return makeIssueApi({
    getRepo: async () => ({
      name: "r",
      full_name: "o/r",
      html_url: "https://example/o/r",
      clone_url: "https://example/o/r.git",
      default_branch: "main",
      owner: { login: "o" },
      private: false,
    }),
    getRepoFile: async () => ({ found: false }),
    ...emptyCiMethods(),
  });
}

async function seedDirtyGitWorkdir(workdir: string): Promise<void> {
  git(workdir, ["init", "-q"]);
  git(workdir, ["config", "user.email", "test@example.com"]);
  git(workdir, ["config", "user.name", "test"]);
  git(workdir, ["checkout", "-qb", "feature"]);
  await Bun.write(join(workdir, "app.txt"), "broken\n");
  git(workdir, ["add", "-A"]);
  git(workdir, ["commit", "-qm", "seed"]);
  await Bun.write(join(workdir, "app.txt"), "fixed\n");
}

async function runPiWorker(opts: {
  first: string | ((logPath: string) => string);
  rest?: string | ((logPath: string) => string);
  routes: readonly string[];
}) {
  let outcome!: {
    result?: Awaited<ReturnType<typeof runPiWorkerJob>>;
    error?: unknown;
    logs: string[];
    saved: Array<{ kind: string; error?: string; piAttempt?: { usage?: { inputTokens?: number } } }>;
    calls: string[];
  };
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: undefined, CLAUDE_CODE_OAUTH_TOKEN: "dummy-token" }, async () => {
    await withCountedClaude(
      opts.first,
      async ({ home, workdir, calls }) => {
        await seedDirtyGitWorkdir(workdir);
        const logs: string[] = [];
        const saved: Array<{ kind: string; error?: string; piAttempt?: { usage?: { inputTokens?: number } } }> = [];
        const api = piWorkerApi();
        let result: Awaited<ReturnType<typeof runPiWorkerJob>> | undefined;
        let error: unknown;
        try {
          result = await runPiWorkerJob({
            kind: "implement",
            owner: "o",
            repo: "r",
            issueNumber: 12,
            title: "Fix the thing",
            body: "Please implement this.",
            defaultBranch: "main",
            config: { workdir, home, giteaUrl: "https://example", giteaToken: "test-token", botUsername: "jumi" },
            api,
            logger: (line: string) => logs.push(line),
            deployment: piDeployment(opts.routes),
            save: async (row) => {
              saved.push(row as { kind: string; error?: string; piAttempt?: { usage?: { inputTokens?: number } } });
            },
            seams: {
              sandboxAvailable: true,
              workdirForWorker: workdir,
            } as PiJobSeams,
          });
        } catch (err) {
          error = err;
        }
        outcome = { result, error, logs, saved, calls: await calls() };
      },
      opts.rest
    );
  });
  return outcome;
}

async function runPiReviewRefusal(opts: { first: string | ((logPath: string) => string); routes: readonly string[] }) {
  let outcome!: {
    result?: Awaited<ReturnType<typeof runPiReviewJob>>;
    error?: unknown;
    logs: string[];
    saved: Array<{ kind: string; markdown?: string; error?: string; reason?: string }>;
    calls: string[];
    reviews: number;
  };
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: undefined, CLAUDE_CODE_OAUTH_TOKEN: "dummy-token" }, async () => {
    await withCountedClaude(opts.first, async ({ home, workdir, calls }) => {
      await Bun.write(join(workdir, "src", "demo.ts"), "changed\n");
      const logs: string[] = [];
      const saved: Array<{ kind: string; markdown?: string; error?: string; reason?: string }> = [];
      const record = {
        statuses: [] as Array<{ state: string; description?: string }>,
        reviews: 0,
        comments: [] as string[],
      };
      const api = makeReviewApi({
        getRepo: async () => ({
          name: "r",
          full_name: "o/r",
          html_url: "https://example/o/r",
          clone_url: "https://example/o/r.git",
          default_branch: "main",
          owner: { login: "o" },
          private: false,
        }),
        getPR: async () =>
          makePR({
            number: 7,
            head: makeBranch({
              sha: HEAD,
              repo: { full_name: "o/r", clone_url: "https://example/o/r.git" } as never,
            }),
            state: "open",
            merged: false,
          }),
        getPRFiles: async () => [makeFile({ filename: "src/demo.ts" })],
        getRepoFile: async () => ({ found: false }),
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
        createPullReview: async () => {
          record.reviews++;
          return { id: record.reviews };
        },
        createCommitStatus: async (_owner, _repo, _sha, status) => {
          record.statuses.push({ state: status.state, description: status.description });
          return status;
        },
      });
      let result: Awaited<ReturnType<typeof runPiReviewJob>> | undefined;
      let error: unknown;
      try {
        result = await runPiReviewJob({
          owner: "o",
          repo: "r",
          prNumber: 7,
          headSha: HEAD,
          config: { workdir, home, giteaUrl: "https://example", giteaToken: "test-token", botUsername: "jumi" },
          api: api as unknown as ReviewApi,
          logger: (line: string) => logs.push(line),
          deployment: piDeployment(opts.routes),
          assumeNoCi: true,
          persist: async (row) => {
            saved.push(row as { kind: string; markdown?: string; error?: string; reason?: string });
          },
          seams: { sandboxAvailable: true, workdirForReview: workdir } as PiJobSeams,
        });
      } catch (err) {
        error = err;
      }
      outcome = { result, error, logs, saved, calls: await calls(), reviews: record.reviews };
    });
  });
  return outcome;
}

describe("legacy Claude safety-flag refusal", () => {
  test("checkout refuses the settings switch globally and logs refusal without prompt text", async () => {
    await withCountedClaude(
      `${refusalSystemEvent()}\n${refusalResultEvent()}\nexit 1`,
      async ({ home, workdir, calls }) => {
        const logs: string[] = [];
        const { runClaude } = await import("../src/claude.ts");
        const result = await runClaude({
          type: "claude",
          model: "claude-opus-5-5",
          runnerName: "claude-a",
          prompt: "PROMPT-SECRET-MARKER-1472",
          workdir,
          home,
          sanitizeEnv: true,
          logger: (line: string) => logs.push(line),
        });
        expect(result.status).toBe("exit");
        expect(result.claudeRefusal?.category).toBe("cyber");
        const call = (await calls())[0] ?? "";
        expect(call).toContain(`--settings ${CLAUDE_SWITCH_MODELS_OFF_SETTINGS_JSON}`);
        expect(call).toContain("claude-opus-5-5");
        const text = logs.join("\n");
        expect(text).toContain("runner=claude-a");
        expect(text).toContain("requested_model=claude-opus-5-5");
        expect(text).toContain("category=cyber");
        expect(text).not.toContain("PROMPT-SECRET-MARKER-1472");
      }
    );
  });

  test.each([1, 0])("structured refusal (exit %i) hops through the policy path to the next route", async (exitCode) => {
    const outcome = await runLegacyReview({
      first: refusalBranch(exitCode),
      rest: successReviewBranch(["claude-opus-5"]),
      chain: [CLAUDE_A, CLAUDE_B],
    });
    expect(outcome.error).toBeUndefined();
    expect(outcome.result?.status).toBe("posted");
    expect(outcome.calls).toHaveLength(2);
    expect(outcome.calls[0]).toContain("claude-opus-5-5");
    expect(outcome.calls[1]).toContain("claude-opus-5");
    expect(outcome.logs.some((line) => line.includes("class=policy") && line.includes("from_runner=claude-a"))).toBe(
      true
    );
    expect(outcome.logs.some((line) => line.includes("claude refusal:") && line.includes("category=cyber"))).toBe(true);
    expect(outcome.reviews).toHaveLength(1);
  });

  test("no route left fails with the refusal reason and publishes no passing review", async () => {
    const outcome = await runLegacyReview({
      first: refusalBranch(1, true),
      chain: [CLAUDE_A],
    });
    expect(outcome.error).toBeDefined();
    expect(String((outcome.error as Error).message)).toMatch(/safety classifier refused the request/i);
    expect(outcome.error instanceof Error && outcome.error.message).toContain("category: cyber");
    expect(outcome.result).toBeUndefined();
    expect(outcome.reviews).toEqual([]);
    expect(outcome.comments).toEqual([]);
    expect(outcome.statuses.at(-1)?.state).toBe("failure");
    expect(outcome.statuses.at(-1)?.description).toMatch(/safety classifier refused the request/i);
    expect(outcome.persisted).toContainEqual(
      expect.objectContaining({ kind: "error", error: expect.stringMatching(/safety classifier refused the request/i) })
    );
    expect(outcome.persisted.some((row) => row.kind === "markdown")).toBe(false);
  });

  test("model usage showing a different Opus version is handled as a refusal and hops", async () => {
    const outcome = await runLegacyReview({
      first: mismatchBranch("claude-opus-5-5", "claude-opus-4-8"),
      rest: successReviewBranch(["claude-opus-5"]),
      chain: [CLAUDE_A, CLAUDE_B],
    });
    expect(outcome.error).toBeUndefined();
    expect(outcome.result?.status).toBe("posted");
    expect(outcome.calls).toHaveLength(2);
    expect(outcome.logs.some((line) => line.includes("class=policy"))).toBe(true);
    expect(
      outcome.logs.some(
        (line) =>
          line.includes("claude refusal:") && line.includes("reason=model-mismatch") && line.includes("claude-opus-4-8")
      )
    ).toBe(true);
    expect(outcome.reviews).toHaveLength(1);
  });

  test("model mismatch with no route left fails with the refusal reason and publishes nothing", async () => {
    const outcome = await runLegacyReview({
      first: mismatchBranch("claude-opus-5-5", "claude-opus-4-8", true),
      chain: [CLAUDE_A],
    });
    expect(outcome.error).toBeDefined();
    expect(String((outcome.error as Error).message)).toMatch(/safety classifier refused the request/i);
    expect(String((outcome.error as Error).message)).toContain("claude-opus-4-8");
    expect(outcome.reviews).toEqual([]);
    expect(outcome.persisted.some((row) => row.kind === "markdown")).toBe(false);
  });

  test("auxiliary Sonnet and Haiku usage next to the requested Opus succeeds and is recorded", async () => {
    const outcome = await runLegacyReview({
      first: successReviewBranch(["claude-opus-5-5", "claude-sonnet-5", "claude-haiku-4-5-20251001"]),
      chain: [CLAUDE_A],
    });
    expect(outcome.error).toBeUndefined();
    expect(outcome.result?.status).toBe("posted");
    expect(outcome.reviews).toHaveLength(1);
    expect(outcome.logs.some((line) => line.includes("claude refusal:"))).toBe(false);
    const metrics = renderTokenMetrics();
    expect(metrics).toContain('model="claude-sonnet-5"');
    expect(metrics).toContain('model="claude-haiku-4-5-20251001"');
  });

  test("alias requested model skips the model check and logs that it was skipped", async () => {
    const aliasChain: NamedRunner[] = [{ name: "claude-a", type: "claude", model: "opus", effort: "high" }];
    const outcome = await runLegacyReview({
      first: successReviewBranch(["claude-opus-5-5"]),
      chain: aliasChain,
    });
    expect(outcome.error).toBeUndefined();
    expect(outcome.result?.status).toBe("posted");
    expect(
      outcome.logs.some((line) => line.includes("skipped") && line.includes("alias") && line.includes("opus"))
    ).toBe(true);
  });

  test("full non-Opus model id is not logged as an alias skip", async () => {
    const sonnetChain: NamedRunner[] = [{ name: "claude-a", type: "claude", model: "claude-sonnet-5", effort: "high" }];
    const outcome = await runLegacyReview({
      first: successReviewBranch(["claude-sonnet-5"]),
      chain: sonnetChain,
    });
    expect(outcome.error).toBeUndefined();
    expect(outcome.result?.status).toBe("posted");
    expect(outcome.logs.some((line) => line.includes("skipped") && line.includes("alias"))).toBe(false);
  });

  test("worker job never pushes or opens a pull request on refusal", async () => {
    await withCountedClaude(refusalBranch(1, false), async ({ home, workdir }) => {
      const api = makeIssueApi({
        createPullRequest: async () => {
          throw new Error("must not open a pull request");
        },
      });
      const gitCalls: string[][] = [];
      await expect(
        implementIssue({
          api,
          job: makeIssueJob({ owner: "kirmanak", repo: "demo", issueNumber: 12 }),
          giteaUrl: "https://gitea.kirmanak.stream",
          giteaToken: "test-token",
          botUsername: "jumi",
          model: "claude-opus-5-5",
          chain: [CLAUDE_A],
          home,
          workdir,
          heartbeatIntervalMs: 0,
          gitRunner: async (args: string[]) => {
            const gitArgs = args[0] === "-c" ? args.slice(2) : args;
            gitCalls.push(gitArgs);
            if (gitArgs[0] === "rev-parse") return "abc123";
            if (gitArgs[0] === "status") return " M src/demo.ts";
            return "";
          },
          logger: () => undefined,
        })
      ).rejects.toThrow(/safety classifier refused the request/i);
      expect(gitCalls.some((args) => args[0] === "push")).toBe(false);
      expect(gitCalls.some((args) => args[0] === "commit")).toBe(false);
      expect(api.callsTo("createPullRequest")).toHaveLength(0);
    });
  });
});

describe("Claude refusal stream classification", () => {
  test("aliasSkipped is true only for alias-shaped requested models, not full non-Opus ids", () => {
    const inspection = createClaudeStreamInspection();
    expect(checkClaudeRefusal({ requestedModel: "opus", inspection }).aliasSkipped).toBe(true);
    expect(checkClaudeRefusal({ requestedModel: "claude-sonnet-5", inspection }).aliasSkipped).toBe(false);
    expect(checkClaudeRefusal({ requestedModel: "claude-opus-5-5", inspection }).aliasSkipped).toBe(false);
  });

  test("bare error results set errorResult without being classified as safety refusals", () => {
    const state = createClaudeStreamInspection();
    inspectClaudeStreamEvent(
      { type: "result", subtype: "error_max_turns", is_error: true, result: "max turns" },
      state
    );
    expect(state.errorResult).toBe(true);
    expect(state.refused).toBe(false);
    expect(checkClaudeRefusal({ requestedModel: "claude-opus-5-5", inspection: state }).refusal).toBeUndefined();

    const piParsed = parsePiClaudeHelperStream(
      JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, result: "max turns" }),
      "claude-opus-5-5"
    );
    expect(piParsed.errorResult).toBe(true);
    expect(piParsed.refusal).toBeUndefined();
  });

  test("error results carrying a refusal stop reason are classified as refusals", () => {
    const state = createClaudeStreamInspection();
    inspectClaudeStreamEvent({ type: "result", is_error: true, stop_reason: "refusal", result: "flagged" }, state);
    expect(state.refused).toBe(true);
    expect(checkClaudeRefusal({ requestedModel: "claude-opus-5-5", inspection: state }).refusal?.reason).toBe(
      "refusal"
    );

    const piParsed = parsePiClaudeHelperStream(
      JSON.stringify({ type: "result", is_error: true, stop_reason: "refusal", result: "flagged" }),
      "claude-opus-5-5"
    );
    expect(piParsed.refusal?.reason).toBe("refusal");
  });
});

describe("switchModelsOnFlag probe judge", () => {
  const run = (code: number, stdout: string) => ({ code, stdout, stderr: "", timedOut: false });
  const refusalOutput = `${JSON.stringify({ type: "system", subtype: "model_refusal_no_fallback", api_refusal_category: "cyber" })}\n${JSON.stringify({ type: "result", is_error: true, stop_reason: "refusal" })}\n`;
  const settingsOutput = (effective: unknown, sources: unknown[]) =>
    `${JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "jumi-switch-models-probe",
        response: { effective: { switchModelsOnFlag: effective }, sources },
      },
    })}\n`;
  const hostile = { source: "projectSettings", settings: { switchModelsOnFlag: true } };
  const flagOff = { source: "flagSettings", settings: { switchModelsOnFlag: false } };
  const policyOff = { source: "policySettings", settings: { switchModelsOnFlag: false } };

  test("passes only when the flagged response ends as an error with no fallback model request", () => {
    expect(judgeSwitchModelsOff(run(1, refusalOutput), ["m", "m"], "m").ok).toBe(true);
    expect(judgeSwitchModelsOff(run(0, refusalOutput), ["m", "m"], "m").ok).toBe(true);
    expect(judgeSwitchModelsOff(run(1, refusalOutput), ["m", "claude-opus-4-8"], "m").ok).toBe(false);
    expect(judgeSwitchModelsOff(run(1, `${refusalOutput}\n"subtype":"model_refusal_fallback"`), ["m"], "m").ok).toBe(
      false
    );
    expect(judgeSwitchModelsOff(run(0, ""), ["m"], "m").ok).toBe(false);
    expect(judgeSwitchModelsOff(run(1, refusalOutput), [], "m").ok).toBe(false);
  });

  test("passes only when the CLI reports command-line false over the hostile true source", () => {
    expect(judgeSwitchModelsOffReported(run(0, settingsOutput(false, [hostile, flagOff]))).ok).toBe(true);
    expect(judgeSwitchModelsOffReported(run(0, settingsOutput(false, [hostile, flagOff, policyOff]))).ok).toBe(true);
    expect(judgeSwitchModelsOffReported(run(0, settingsOutput(true, [hostile, flagOff]))).ok).toBe(false);
    expect(judgeSwitchModelsOffReported(run(0, settingsOutput(false, [hostile, policyOff]))).ok).toBe(false);
    expect(judgeSwitchModelsOffReported(run(0, settingsOutput(false, [flagOff]))).ok).toBe(false);
    expect(judgeSwitchModelsOffReported(run(1, settingsOutput(false, [hostile, flagOff]))).ok).toBe(false);
    expect(judgeSwitchModelsOffReported(run(0, "")).ok).toBe(false);
  });

  test("settings query argv adds stream-json input and parses the CLI control response", () => {
    expect(switchSettingsQueryArgv(["claude", "-p", "--model", "opus"])).toEqual([
      "claude",
      "-p",
      "--input-format",
      "stream-json",
      "--model",
      "opus",
    ]);
    expect(parseSwitchSettingsReport(settingsOutput(false, [hostile, flagOff]))).toEqual({
      effective: { switchModelsOnFlag: false },
      sources: [hostile, flagOff],
    });
  });
});

async function runPiWorkerVerifyRefusal(opts: {
  branches: readonly string[];
  routes: readonly string[];
  verifyStatuses?: readonly ("failed" | "ok")[];
  model?: string;
  provenance?: MemoryProvenanceStore;
}) {
  let outcome!: {
    result?: Awaited<ReturnType<typeof runPiWorkerJob>>;
    error?: unknown;
    logs: string[];
    saved: Array<{
      kind: string;
      error?: string;
      piAttempt?: { model?: string; usage?: { inputTokens?: number } };
    }>;
    calls: string[];
    verifyCalls: string[];
    pullRequests: number;
  };
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: undefined, CLAUDE_CODE_OAUTH_TOKEN: "dummy-token" }, async () => {
    await withTempDirs(
      ["jumi-claude-verify-bare-", "jumi-claude-verify-seed-", "jumi-claude-verify-work-"],
      async (bare, seed, workroot) => {
        git(process.cwd(), ["init", "-q", seed!]);
        git(seed!, ["config", "user.email", "test@example.com"]);
        git(seed!, ["config", "user.name", "test"]);
        await Bun.write(join(seed!, "app.txt"), "broken\n");
        git(seed!, ["add", "-A"]);
        git(seed!, ["commit", "-qm", "seed"]);
        git(seed!, ["branch", "-M", "main"]);
        git(process.cwd(), ["clone", "-q", "--bare", seed!, bare!]);
        await withScheduledClaude(opts.branches, async ({ home, calls }) => {
          const logs: string[] = [];
          const saved: Array<{
            kind: string;
            error?: string;
            piAttempt?: { model?: string; usage?: { inputTokens?: number } };
          }> = [];
          const verifyCalls: string[] = [];
          const api = makeIssueApi({
            getRepo: async () => ({
              name: "r",
              full_name: "o/r",
              html_url: "https://example/o/r",
              clone_url: "https://example/o/r.git",
              default_branch: "main",
              owner: { login: "o" },
              private: false,
            }),
            getRepoFile: async (_owner: string, repo: string) => {
              if (repo === "jumi-config" || repo === ".jumi") return { found: true as const, content: "{}\n" };
              return { found: true as const, content: "verify:\n  run: sh check.sh\n" };
            },
            ...emptyCiMethods(),
          });
          let result: Awaited<ReturnType<typeof runPiWorkerJob>> | undefined;
          let error: unknown;
          try {
            result = await runPiWorkerJob({
              kind: "implement",
              owner: "o",
              repo: "r",
              issueNumber: 12,
              title: "Fix the thing",
              body: "Please implement this.",
              defaultBranch: "main",
              config: {
                workdir: workroot!,
                home,
                giteaUrl: "https://example",
                giteaToken: "test-token",
                botUsername: "jumi",
              },
              api,
              logger: (line: string) => logs.push(line),
              deployment: piDeployment(opts.routes, opts.model),
              ...(opts.provenance
                ? {
                    provenance: opts.provenance,
                    provenanceJob: {
                      jobId: 77,
                      jobKey: "claude-56-e2e",
                      delivery: "claude-56-e2e",
                      kind: "implement",
                      forge: "gitea",
                      issueNumber: 12,
                    },
                  }
                : {}),
              save: async (row) => {
                saved.push(
                  row as {
                    kind: string;
                    error?: string;
                    piAttempt?: { model?: string; usage?: { inputTokens?: number } };
                  }
                );
              },
              seams: {
                sandboxAvailable: true,
                verifyRunScript: async () => {
                  const index = verifyCalls.length;
                  const status = opts.verifyStatuses?.[index] ?? "ok";
                  verifyCalls.push(status);
                  return status === "failed"
                    ? { status: "failed" as const, exitCode: 1, output: "still broken", durationMs: 1 }
                    : { status: "ok" as const, exitCode: 0, output: "ok", durationMs: 1 };
                },
                prepareCheckout: async (workdir) => {
                  git(process.cwd(), ["clone", "-q", bare!, workdir]);
                  const branch = "jumi/issue-12-fix-the-thing";
                  git(workdir, ["checkout", "-qb", branch, "origin/main"]);
                  await Bun.write(join(workdir, "app.txt"), "fixed\n");
                  return {
                    branch,
                    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                    cleanup: async () => undefined,
                  };
                },
              } as PiJobSeams,
            });
          } catch (err) {
            error = err;
          }
          outcome = {
            result,
            error,
            logs,
            saved,
            calls: await calls(),
            verifyCalls,
            pullRequests: api.callsTo("createPullRequest").length,
          };
        });
      }
    );
  });
  return outcome;
}

describe("Pi Claude Opus 5.6 end to end", () => {
  test("a 5.6 profile runs end to end against a scripted Claude child", async () => {
    const provenance = new MemoryProvenanceStore();
    const outcome = await runPiWorkerVerifyRefusal({
      branches: [successReviewBranch([PI_CLAUDE_OPUS_56_MODEL], false)],
      routes: ["route-a"],
      model: PI_CLAUDE_OPUS_56_MODEL,
      provenance,
    });
    expect(outcome.error).toBeUndefined();
    expect(outcome.calls).toHaveLength(1);
    expect(outcome.calls[0]).toContain(`--model ${PI_CLAUDE_OPUS_56_MODEL}`);
    expect(outcome.calls[0]).not.toContain(`--model ${PI_CLAUDE_MODEL}`);
    expect(outcome.calls[0]).toContain("alwaysThinkingEnabled");
    const saved = outcome.saved.find((row) => row.kind === "markdown");
    expect(saved?.piAttempt?.model).toBe(PI_CLAUDE_OPUS_56_MODEL);
    expect(saved?.piAttempt?.usage?.inputTokens ?? 0).toBeGreaterThan(0);
    expect(outcome.pullRequests).toBe(1);
    const intent = await provenance.getIntent(77);
    expect(intent?.status).toBe("confirmed");
    expect(intent?.contributors).toContainEqual({ type: PI_CLAUDE_PROVIDER, model: PI_CLAUDE_OPUS_56_MODEL });
    expect(intent?.publisher).toEqual({ type: PI_CLAUDE_PROVIDER, model: PI_CLAUDE_OPUS_56_MODEL });
  });
});

describe("Pi Claude route safety-flag refusal", () => {
  test.each([1, 0])(
    "structured refusal (exit %i) hops through the policy path when a route remains",
    async (exitCode) => {
      const outcome = await runPiWorker({
        first: refusalBranch(exitCode),
        rest: successReviewBranch([PI_CLAUDE_MODEL], false),
        routes: ["route-a", "route-b"],
      });
      expect(outcome.error).toBeUndefined();
      expect(outcome.calls).toHaveLength(2);
      const text = outcome.logs.join("\n");
      expect(text).toContain("runner=route-a");
      expect(text).toContain("requested_model=claude-opus-5-5");
      expect(text).toContain("category=cyber");
      expect(outcome.saved.some((row) => row.kind === "markdown")).toBe(true);
    }
  );

  test("no route left fails with the refusal reason, opens no pull request and publishes no review", async () => {
    const worker = await runPiWorker({
      first: refusalBranch(1),
      routes: ["route-a"],
    });
    expect(worker.error).toBeDefined();
    expect(String((worker.error as Error).message)).toMatch(/safety classifier refused the request/i);
    expect(worker.saved).toContainEqual(
      expect.objectContaining({ kind: "error", error: expect.stringMatching(/safety classifier refused the request/i) })
    );
    expect(worker.saved.some((row) => row.kind === "markdown")).toBe(false);

    const review = await runPiReviewRefusal({
      first: refusalBranch(1, true),
      routes: ["route-a"],
    });
    expect(review.error).toBeDefined();
    expect(String((review.error as Error).message)).toMatch(/safety classifier refused the request/i);
    expect(review.reviews).toBe(0);
    expect(review.saved.some((row) => row.kind === "markdown")).toBe(false);
  });

  test("model usage showing a different Opus version is handled as a refusal and hops", async () => {
    const outcome = await runPiWorker({
      first: mismatchBranch(PI_CLAUDE_MODEL, "claude-opus-4-8"),
      rest: successReviewBranch([PI_CLAUDE_MODEL], false),
      routes: ["route-a", "route-b"],
    });
    expect(outcome.error).toBeUndefined();
    expect(outcome.calls).toHaveLength(2);
    const text = outcome.logs.join("\n");
    expect(text).toContain("reason=model-mismatch");
    expect(text).toContain("claude-opus-4-8");
    expect(text).toContain("runner=route-a");
    expect(outcome.saved.some((row) => row.kind === "markdown")).toBe(true);

    const noRoute = await runPiWorker({
      first: mismatchBranch(PI_CLAUDE_MODEL, "claude-opus-4-8"),
      routes: ["route-a"],
    });
    expect(noRoute.error).toBeDefined();
    expect(String((noRoute.error as Error).message)).toMatch(/safety classifier refused the request/i);
    expect(String((noRoute.error as Error).message)).toContain("claude-opus-4-8");
    expect(noRoute.saved.some((row) => row.kind === "markdown")).toBe(false);
  });

  test("auxiliary Sonnet and Haiku usage next to the requested Opus still succeeds and is recorded", async () => {
    const outcome = await runPiWorker({
      first: successReviewBranch([PI_CLAUDE_MODEL, "claude-sonnet-5", "claude-haiku-4-5-20251001"], false),
      routes: ["route-a"],
    });
    expect(outcome.error).toBeUndefined();
    expect(outcome.logs.some((line) => line.includes("claude refusal:"))).toBe(false);
    const saved = outcome.saved.find((row) => row.kind === "markdown");
    expect(saved).toBeDefined();
    expect((saved?.piAttempt?.usage?.inputTokens ?? 0) > 10).toBe(true);
  });

  test.each([1, 0])(
    "verify repair resume structured refusal (exit %i) hops through the policy path",
    async (exitCode) => {
      const outcome = await runPiWorkerVerifyRefusal({
        branches: [
          successReviewBranch([PI_CLAUDE_MODEL], false),
          refusalBranch(exitCode),
          successReviewBranch([PI_CLAUDE_MODEL], false),
        ],
        routes: ["route-a", "route-b"],
        verifyStatuses: ["failed", "ok"],
      });
      expect(outcome.error).toBeUndefined();
      expect(outcome.verifyCalls).toEqual(["failed", "ok"]);
      expect(outcome.calls).toHaveLength(3);
      expect(outcome.calls[0]).toContain("claude-opus-5-5");
      const text = outcome.logs.join("\n");
      expect(text).toContain("claude refusal:");
      expect(text).toContain("runner=route-a");
      expect(text).toContain("requested_model=claude-opus-5-5");
      expect(text).toContain("category=cyber");
      expect(outcome.pullRequests).toBe(1);
      expect(outcome.saved.some((row) => row.kind === "markdown")).toBe(true);
    }
  );

  test.each([1, 0])(
    "verify repair resume structured refusal (exit %i) with no route left fails as policy",
    async (exitCode) => {
      const outcome = await runPiWorkerVerifyRefusal({
        branches: [successReviewBranch([PI_CLAUDE_MODEL], false), refusalBranch(exitCode)],
        routes: ["route-a"],
        verifyStatuses: ["failed"],
      });
      expect(outcome.error).toBeDefined();
      expect(String((outcome.error as Error).message)).toMatch(/safety classifier refused the request/i);
      expect(outcome.verifyCalls).toEqual(["failed"]);
      expect(outcome.calls).toHaveLength(2);
      const text = outcome.logs.join("\n");
      expect(text).toContain("claude refusal:");
      expect(text).toContain("runner=route-a");
      expect(text).toContain("category=cyber");
      expect(outcome.pullRequests).toBe(0);
      expect(outcome.saved).toContainEqual(
        expect.objectContaining({
          kind: "error",
          error: expect.stringMatching(/safety classifier refused the request/i),
        })
      );
      expect(outcome.saved.some((row) => row.kind === "markdown")).toBe(false);
    }
  );
});
