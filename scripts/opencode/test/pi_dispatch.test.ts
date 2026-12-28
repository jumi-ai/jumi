import { afterEach, describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../src/config.ts";
import { makeIssueApi, makeReviewApi } from "../src/forge_fake.ts";
import { runOneShotJob } from "../src/job.ts";
import {
  isPiPrivateEligiblePayer,
  PI_ALLOWED_ROUTES_ENV,
  PI_PRIVATE_ELIGIBLE_PAYERS,
  PI_PROFILES_FILE_ENV,
  type PiStartupCatalog,
  type PiStartupProfile,
  parsePiAllowedRoutesEnv,
  parsePiProfilesText,
  validatePiStartupEnv,
} from "../src/pi_env.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import {
  decidePiTransientRetry,
  PiInfraRetryError,
  piChainAdmitsPrivateScope,
  piQuotaDecision,
  piScopeRefusalReason,
  piSessionToAdapterResult,
  runPiReviewJob,
} from "../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID, postPiGoChatCompletion } from "../src/pi_opencode_go.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { loadPiDeployment, piChainForJob, piScopeForRepo, resolvePiDataScope } from "../src/pi_runtime.ts";
import { PI_SOL_EFFORT, PI_SOL_MODEL, PI_SOL_PROVIDER } from "../src/pi_sol.ts";
import type { IssueApi, ReviewApi } from "../src/ports.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { processEngineTick } from "../src/server.ts";
import { expireStrictRefreshSlotsOnTick } from "../src/strict_refresh_terminal.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeConfig, makeFile, makeIssueJob, makeJob, makeWorkerConfig } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs } from "./harness/temp.ts";

const GO_ENDPOINT = "https://opencode.ai/zen/go/v1";

function goCatalog(): PiProfileCatalog {
  return {
    "pi-go-spark": {
      provider: PI_GO_PROVIDER_ID,
      model: PI_GO_MODEL_ID,
      effort: "high",
      endpoint: GO_ENDPOINT,
      fundingPool: "go-pool",
      payer: "go-subscription",
      credentialRef: "env:EXAMPLE_GO_KEY",
      scopes: ["public"],
      sku: "contributor",
    },
  };
}

function piDeployment() {
  return { mode: "pi" as const, catalog: goCatalog(), allowlist: ["pi-go-spark"] };
}

type ScriptStep =
  | { tool: string; args: Record<string, unknown> }
  | { text: string }
  | { fetch: string }
  | { providerError: { status?: number; errorMessage: string; headers?: Record<string, string> } };

async function makeLoopback(steps: ScriptStep[]) {
  const queue = [...steps];
  let stickyProviderError: { status?: number; errorMessage: string; headers?: Record<string, string> } | null = null;
  const api = {
    streamSimple(
      model: never,
      _context: never,
      streamOptions?: {
        onResponse?: (response: unknown, responseModel: unknown) => unknown;
        onErrorResponse?: (response: unknown) => unknown;
      }
    ) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        let next: ScriptStep | { text: string } = { text: "done" };
        while (queue.length > 0) {
          const peek = queue[0] as ScriptStep;
          if (!("fetch" in peek && (peek as { fetch?: string }).fetch)) break;
          queue.shift();
          try {
            const res = await fetch((peek as { fetch: string }).fetch);
            await res.text().catch(() => undefined);
          } catch {}
        }
        next = queue.shift() ?? (stickyProviderError ? { providerError: stickyProviderError } : { text: "done" });
        if ("fetch" in next) {
          stream.end({ role: "assistant", content: [] } as never);
          return;
        }
        if ("providerError" in next) {
          const spec = (
            next as { providerError: { status?: number; errorMessage: string; headers?: Record<string, string> } }
          ).providerError;
          // Sticky: later turns in the same attempt fail the same way.
          stickyProviderError = spec;
          const status = spec.status ?? 429;
          const headers = new Headers(spec.headers ?? {});
          try {
            await streamOptions?.onErrorResponse?.({ status, headers });
          } catch {}
          try {
            await streamOptions?.onResponse?.({ status, headers }, model);
          } catch {}
          const msg = {
            role: "assistant",
            content: [{ type: "text", text: spec.errorMessage }],
            api: (model as { api: string }).api,
            provider: (model as { provider: string }).provider,
            model: (model as { id: string }).id,
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "error",
            errorMessage: spec.errorMessage,
            timestamp: Date.now(),
          };
          stream.push({ type: "start", partial: msg } as never);
          stream.push({ type: "done", reason: "error", message: msg } as never);
          stream.end(msg as never);
          return;
        }
        if ("text" in next) {
          const msg = {
            role: "assistant",
            content: [{ type: "text", text: next.text }],
            api: (model as { api: string }).api,
            provider: (model as { provider: string }).provider,
            model: (model as { id: string }).id,
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: Date.now(),
          };
          stream.push({ type: "start", partial: msg } as never);
          stream.push({ type: "done", reason: "stop", message: msg } as never);
          stream.end(msg as never);
          return;
        }
        const msg = {
          role: "assistant",
          content: [
            { type: "toolCall", id: `call-${Date.now()}-${Math.random()}`, name: next.tool, arguments: next.args },
          ],
          api: (model as { api: string }).api,
          provider: (model as { provider: string }).provider,
          model: (model as { id: string }).id,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "toolUse",
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: msg } as never);
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: msg } as never);
        stream.push({
          type: "toolcall_end",
          contentIndex: 0,
          toolCall: (msg.content as Array<never>)[0],
          partial: msg,
        } as never);
        stream.push({ type: "done", reason: "toolUse", message: msg } as never);
        stream.end(msg as never);
      });
      return stream;
    },
    stream(model: never, context: never) {
      return (this as unknown as { streamSimple: (model: never, context: never) => never }).streamSimple(
        model,
        context
      );
    },
  };
  const provider = createProvider({
    id: "jumi-pi-dispatch-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-dispatch-loopback",
        baseUrl: "http://127.0.0.1/loopback",
        input: [],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 16_000,
        maxTokens: 1_000,
      },
    ],
    auth: {
      apiKey: {
        name: "loopback",
        resolve: async () => ({ auth: { type: "apiKey", key: "loopback-key" }, source: "test" }),
      },
    },
    api: api as never,
  } as never);
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false } as never);
  (runtime as unknown as { registerNativeProvider: (p: unknown) => void }).registerNativeProvider(provider);
  const model = runtime.getModel("jumi-pi-dispatch-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

function loopbackSeams(steps: ScriptStep[]): PiJobSeams {
  return {
    sandboxAvailable: true,
    sessionDepsFor: async (_route, _sessionId) => {
      const { runtime, model } = await makeLoopback(steps);
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
    },
  };
}

let restoreUnsandboxed: (() => void) | undefined;
afterEach(() => {
  restoreUnsandboxed?.();
  restoreUnsandboxed = undefined;
});

function git(cwd: string, args: string[], env?: Record<string, string>): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: (env ?? process.env) as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
}

/**
 * Hermetic git env for the conflict-merge tests. Production git calls
 * neutralize ambient config (`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL`;
 * see `gitEnv`), but these tests inject their own env for the release
 * checkout, so every git invocation the conflict tests perform — seeding,
 * checkout, and the env the parent merges, commits, and pushes through —
 * gets the same discipline here. Otherwise ambient state on the machine
 * running the suite (global or system gitconfig, identity, signing,
 * hooks, protocol policy) leaks into the merge flow and the tests pass
 * locally but fail in CI. `GIT_ALLOW_PROTOCOL=file` keeps file-remotes
 * working under production's `protocol.file.allow=never`, exactly as the
 * previous inline env did.
 */
function piConflictGitEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? "/tmp",
    ...(process.env.LANG !== undefined ? { LANG: process.env.LANG } : {}),
    ...(process.env.LC_ALL !== undefined ? { LC_ALL: process.env.LC_ALL } : {}),
    ...(process.env.TZ !== undefined ? { TZ: process.env.TZ } : {}),
    ...(process.env.TMPDIR !== undefined ? { TMPDIR: process.env.TMPDIR } : {}),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ALLOW_PROTOCOL: "file",
  };
}

/** Seed a bare repo with `main` and `feature` branches, plus a file the session edits. */
async function seedBare(bare: string, seed: string): Promise<void> {
  git(process.cwd(), ["init", "-q", seed]);
  git(seed, ["config", "user.email", "test@example.com"]);
  git(seed, ["config", "user.name", "test"]);
  await writeFile(join(seed, "app.txt"), "broken\n");
  await writeFile(join(seed, "check.sh"), "#!/bin/sh\ngrep -q fixed app.txt\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "init"]);
  git(seed, ["branch", "-M", "main"]);
  git(seed, ["checkout", "-qb", "feature"]);
  git(process.cwd(), ["clone", "-q", "--bare", seed, bare]);
}

/** Seed a bare repo where `main` and `feature` diverge on the same lines after a common commit. */
async function seedConflictBare(bare: string, seed: string): Promise<void> {
  const env = piConflictGitEnv();
  git(process.cwd(), ["init", "-q", seed], env);
  git(seed, ["config", "user.email", "test@example.com"], env);
  git(seed, ["config", "user.name", "test"], env);
  await writeFile(join(seed, "app.txt"), "common\n");
  git(seed, ["add", "-A"], env);
  git(seed, ["commit", "-qm", "init"], env);
  git(seed, ["branch", "-M", "main"], env);
  // Exit-checked: a silent empty SHA here would branch `feature` off the
  // wrong commit and turn the divergent fixture into a fast-forward.
  const base = gitOut(seed, ["rev-parse", "HEAD"], env);
  await writeFile(join(seed, "app.txt"), "main version\n");
  git(seed, ["commit", "-qam", "main change"], env);
  git(seed, ["checkout", "-qb", "feature", base], env);
  await writeFile(join(seed, "app.txt"), "feature version\n");
  git(seed, ["commit", "-qam", "feature change"], env);
  git(process.cwd(), ["clone", "-q", "--bare", seed, bare], env);
}

function gitOut(cwd: string, args: string[], env?: Record<string, string>): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    ...(env ? { env } : {}),
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
  return String(proc.stdout).trim();
}

/**
 * Run one Pi worker tick on a scripted loopback session and capture the
 * first prompt (jumi#1466 task-check tests). `feedbackComment` stages a
 * writer comment on the PR; `reviewFinding` stages a Jumi sticky review
 * finding on head `abc123`; `redCi` makes head `abc123` fail its check;
 * `forge` selects the fake forge shape and worker config (jumi#1493).
 */
async function capturePiWorkerPrompt(opts: {
  home: string;
  work: string;
  bare: string;
  seed: string;
  job: ReturnType<typeof makeIssueJob>;
  feedbackComment?: string;
  reviewFinding?: string;
  redCi?: boolean;
  forge?: "gitea" | "github";
}) {
  await seedBare(opts.bare, opts.seed);
  const store = new MemoryReviewJobStore();
  await store.enqueueIssue(opts.job);
  const host = opts.forge === "github" ? "github.example" : "gitea.example";
  const prPath = opts.forge === "github" ? "pull" : "pulls";
  const api = makeIssueApi({
    getRepo: async () => ({
      name: "demo",
      full_name: "kirmanak/demo",
      html_url: `https://${host}/kirmanak/demo`,
      clone_url: `https://${host}/kirmanak/demo.git`,
      default_branch: "main",
      owner: { login: "kirmanak" },
      private: false,
    }),
    getPR: async () => ({
      number: 19,
      title: "t",
      body: "b",
      state: "open",
      html_url: `https://${host}/kirmanak/demo/${prPath}/19`,
      user: { login: "alice" },
      head: {
        label: "kirmanak:feature",
        ref: "feature",
        sha: "abc123",
        repo: { id: 7, full_name: "kirmanak/demo", clone_url: "x" },
      },
      base: { label: "kirmanak:main", ref: "main", sha: "basesha" },
      merged: false,
      created_at: "",
      updated_at: "",
    }),
    listIssueComments: async () => {
      const comments: Array<{
        id: number;
        body: string;
        user: { login: string };
        created_at: string;
        updated_at: string;
      }> = [];
      if (opts.feedbackComment)
        comments.push({
          id: 101,
          body: opts.feedbackComment,
          user: { login: "alice" },
          created_at: "",
          updated_at: "",
        });
      if (opts.reviewFinding)
        comments.push({
          id: 900,
          body: [
            "<!-- jumi-review:kirmanak/demo#19 -->",
            "### Jumi review",
            "",
            "Reviewed commit: `abc123`",
            "",
            `🔴 bug: ${opts.reviewFinding}`,
            "<!-- jumi-check: failure -->",
          ].join("\n"),
          user: { login: "jumi" },
          created_at: "2026-05-23T00:00:00Z",
          updated_at: "2026-05-23T00:00:00Z",
        });
      return comments;
    },
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
    getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
    listCommitStatuses: async (_owner: string, _repo: string, sha: string) =>
      opts.redCi && String(sha) === "abc123"
        ? [{ id: 1, context: "checks", status: "failure" }]
        : opts.redCi
          ? [{ id: 2, context: "checks", status: "success" }]
          : [],
    listCheckRuns: async () => [],
    listActionJobs: async (_owner: string, _repo: string, filter?: unknown) =>
      opts.redCi && (filter as { headSha?: string } | undefined)?.headSha === "abc123"
        ? [{ id: 9, name: "checks", head_sha: "abc123", status: "completed", conclusion: "failure" }]
        : [],
    getActionJobLogs: async () => "##[error]boom tail",
  });
  let captured = "";
  const isFollowUp = opts.job.mode === "follow-up";
  const steps: ScriptStep[] = isFollowUp
    ? [{ tool: "jumi_no_changes", args: { reason: "nothing" } }]
    : [
        { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
        { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
        { tool: "jumi_set_handoff", args: { notes: "edited app.txt" } },
      ];
  const config = makeWorkerConfig({
    workdir: opts.work,
    home: opts.home,
    harnessMode: "pi",
    forge: opts.forge ?? "gitea",
  });
  const tick = await processWorkerTick(
    store,
    config,
    api as unknown as IssueApi,
    "worker-1",
    {
      piDeployment: piDeployment(),
      piSeams: {
        ...loopbackSeams(steps),
        onWorkerPrompt: (prompt) => {
          captured = prompt;
        },
        prepareCheckout: async (workdir) => {
          await rm(workdir, { recursive: true, force: true });
          git(process.cwd(), ["clone", "-q", opts.bare, workdir]);
          const branch = isFollowUp ? "feature" : "jumi/issue-12-fix-the-thing";
          if (isFollowUp) git(workdir, ["checkout", "-qB", branch, "origin/feature"]);
          else git(workdir, ["checkout", "-qb", branch, "origin/main"]);
          return {
            branch,
            env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
            cleanup: async () => undefined,
          };
        },
      },
    },
    () => undefined
  );
  return { captured, tick, api };
}

/**
 * Sibling-case guidance concepts (jumi#1493): meaning groups, not
 * verbatim sentences, so rewording that keeps the ask still satisfies
 * a group.
 */
const SIBLING_GUIDANCE_CONCEPTS: Record<string, RegExp[]> = {
  similarBranchesAndCallers: [/similar (branches|callers|paths)/i, /check|inspect|look/i],
  changedBehaviourScope: [/(behavior|behaviour) (this|the) (pull request|pr) (adds|changes)/i, /including (the )?fix/i],
  fixReachableSameMistake: [/same mistake/i, /reachable/i, /this round/i],
  smallestCompleteFixWithParity: [/smallest complete fix/i, /(required )?tests.*docs.*parity|parity.*tests.*docs/i],
  boundedSearch: [/do not search the whole repository/i, /speculative hardening|unrelated repairs/i],
  unaffectedDefectStaysOut: [/does not affect|not affected/i, /stays out|leave.*alone|do not fix/i],
  unknownScopeLeftAlone: [/(scope|reachability).*(cannot|can't|could not) be established/i, /leave.*alone/i],
  declinedOrAnsweredExempt: [/declin\w*/i, /only answer/i],
};

function expectSiblingGuidance(text: string): void {
  for (const [name, patterns] of Object.entries(SIBLING_GUIDANCE_CONCEPTS)) {
    for (const pattern of patterns)
      expect(pattern.test(text), `sibling guidance concept ${name}: ${pattern}`).toBe(true);
  }
}

function expectNoSiblingGuidance(text: string): void {
  // Distinctive markers only: generic words such as "check" appear in
  // unrelated prompt text even when the sibling guidance is absent.
  for (const marker of [
    /similar branches/i,
    /same mistake/i,
    /whole repository/i,
    /speculative hardening/i,
    /stays out/i,
  ])
    expect(marker.test(text), `no sibling guidance marker ${marker}`).toBe(false);
}

describe("pi startup validation", () => {
  test("pi mode without a profiles file fails naming the key", () => {
    expect(() =>
      loadConfig({
        GITEA_URL: "https://gitea.example/",
        GITEA_BOT_TOKEN: "token",
        GITEA_WEBHOOK_SECRET: "secret",
        JUMI_ROLE: "engine",
        DATABASE_URL: "postgres://probe",
        JUMI_HARNESS_MODE: "pi",
      })
    ).toThrow(PI_PROFILES_FILE_ENV);
  });

  test("pi mode with an empty allowlist fails naming the allowlist", async () => {
    await withTempDirs(["jumi-pi-catalog-"], async (dir) => {
      const path = join(dir!, "profiles.json");
      await writeFile(path, JSON.stringify(goCatalog()));
      expect(() =>
        loadConfig({
          GITEA_URL: "https://gitea.example/",
          GITEA_BOT_TOKEN: "token",
          GITEA_WEBHOOK_SECRET: "secret",
          JUMI_ROLE: "engine",
          DATABASE_URL: "postgres://probe",
          JUMI_HARNESS_MODE: "pi",
          [PI_PROFILES_FILE_ENV]: path,
        })
      ).toThrow(PI_ALLOWED_ROUTES_ENV);
    });
  });

  test("pi mode with an unwired route fails as route not wired", async () => {
    await withTempDirs(["jumi-pi-catalog-"], async (dir) => {
      const path = join(dir!, "profiles.json");
      await writeFile(
        path,
        JSON.stringify({
          "pi-chatgpt-oss": {
            provider: "openai",
            model: "gpt-6.2-sol",
            endpoint: "https://api.openai.com/v1",
            fundingPool: "chatgpt-pool",
            payer: "chatgpt-subscription",
            credentialRef: "operator:chatgpt-login",
            scopes: ["public"],
          },
        })
      );
      expect(() =>
        validatePiStartupEnv({ [PI_PROFILES_FILE_ENV]: path, [PI_ALLOWED_ROUTES_ENV]: "pi-chatgpt-oss" })
      ).toThrow("route not wired");
    });
  });

  test("Sol with public+private scopes is accepted as a private opt-in", async () => {
    await withTempDirs(["jumi-pi-catalog-"], async (dir) => {
      const path = join(dir!, "profiles.json");
      await writeFile(
        path,
        JSON.stringify({
          "pi-sol": {
            provider: "openai",
            model: "gpt-6.2-sol",
            effort: "high",
            endpoint: "https://api.openai.com/v1",
            fundingPool: "chatgpt-plan-pool",
            payer: "chatgpt-plan",
            credentialRef: "env:EXAMPLE_CHATGPT_OSS_CREDENTIAL",
            scopes: ["public", "private"],
          },
        })
      );
      const out = validatePiStartupEnv({ [PI_PROFILES_FILE_ENV]: path, [PI_ALLOWED_ROUTES_ENV]: "pi-sol" });
      expect(out.allowlist).toEqual(["pi-sol"]);
      expect(out.catalog["pi-sol"]?.scopes).toEqual(["public", "private"]);
    });
  });

  test("Sol with public scope only is unchanged", async () => {
    await withTempDirs(["jumi-pi-catalog-"], async (dir) => {
      const path = join(dir!, "profiles.json");
      await writeFile(
        path,
        JSON.stringify({
          "pi-sol": {
            provider: "openai",
            model: "gpt-6.2-sol",
            effort: "high",
            endpoint: "https://api.openai.com/v1",
            fundingPool: "chatgpt-plan-pool",
            payer: "chatgpt-plan",
            credentialRef: "env:EXAMPLE_CHATGPT_OSS_CREDENTIAL",
            scopes: ["public"],
          },
        })
      );
      const out = validatePiStartupEnv({ [PI_PROFILES_FILE_ENV]: path, [PI_ALLOWED_ROUTES_ENV]: "pi-sol" });
      expect(out.allowlist).toEqual(["pi-sol"]);
      expect(out.catalog["pi-sol"]?.scopes).toEqual(["public"]);
    });
  });

  test("Contributor with private scope fails naming the profile", async () => {
    await withTempDirs(["jumi-pi-catalog-"], async (dir) => {
      const path = join(dir!, "profiles.json");
      await writeFile(
        path,
        JSON.stringify({
          "pi-go-spark": {
            provider: "opencode-go",
            model: "muse-spark-1.3-contributor",
            endpoint: "https://opencode.ai/zen/go/v1",
            fundingPool: "go-pool",
            payer: "go-subscription",
            credentialRef: "env:EXAMPLE_GO_KEY",
            scopes: ["public", "private"],
            sku: "contributor",
          },
        })
      );
      expect(() =>
        validatePiStartupEnv({ [PI_PROFILES_FILE_ENV]: path, [PI_ALLOWED_ROUTES_ENV]: "pi-go-spark" })
      ).toThrow("pi-go-spark");
    });
  });

  test("Grok with private scope fails naming the profile", async () => {
    await withTempDirs(["jumi-pi-catalog-"], async (dir) => {
      const path = join(dir!, "profiles.json");
      await writeFile(
        path,
        JSON.stringify({
          "pi-grok": {
            provider: "xai",
            model: "grok-4.7",
            effort: "high",
            endpoint: "https://api.x.ai/v1",
            fundingPool: "supergrok-pool",
            payer: "supergrok-subscription",
            credentialRef: "env:EXAMPLE_SUPERGROK_OAUTH_CREDENTIAL",
            scopes: ["public", "private"],
          },
        })
      );
      expect(() => validatePiStartupEnv({ [PI_PROFILES_FILE_ENV]: path, [PI_ALLOWED_ROUTES_ENV]: "pi-grok" })).toThrow(
        "pi-grok"
      );
    });
  });

  test("an unknown scope value fails naming the expected values", async () => {
    await withTempDirs(["jumi-pi-catalog-"], async (dir) => {
      const path = join(dir!, "profiles.json");
      await writeFile(
        path,
        JSON.stringify({
          "pi-sol": {
            provider: "openai",
            model: "gpt-6.2-sol",
            effort: "high",
            endpoint: "https://api.openai.com/v1",
            fundingPool: "chatgpt-plan-pool",
            payer: "chatgpt-plan",
            credentialRef: "env:EXAMPLE_CHATGPT_OSS_CREDENTIAL",
            scopes: ["public", "teleport"],
          },
        })
      );
      expect(() => validatePiStartupEnv({ [PI_PROFILES_FILE_ENV]: path, [PI_ALLOWED_ROUTES_ENV]: "pi-sol" })).toThrow(
        "unknown scope"
      );
    });
  });

  test("private-eligible payers are the plan payers only", () => {
    expect([...PI_PRIVATE_ELIGIBLE_PAYERS]).toEqual(["chatgpt-plan", "claude-subscription"]);
    expect(isPiPrivateEligiblePayer("chatgpt-plan")).toBe(true);
    expect(isPiPrivateEligiblePayer("claude-subscription")).toBe(true);
    expect(isPiPrivateEligiblePayer("supergrok-subscription")).toBe(false);
    expect(isPiPrivateEligiblePayer("go-subscription")).toBe(false);
  });

  test("legacy mode never reads the profiles file", () => {
    const config = loadConfig({
      GITEA_URL: "https://gitea.example/",
      GITEA_BOT_TOKEN: "token",
      GITEA_WEBHOOK_SECRET: "secret",
      JUMI_ROLE: "engine",
      DATABASE_URL: "postgres://probe",
      [PI_PROFILES_FILE_ENV]: "/nonexistent/profiles.json",
    });
    expect(config.harnessMode).toBe("legacy");
  });
});

describe("pi scope and chain", () => {
  test("private, non-public visibility, and missing records are private", () => {
    expect(resolvePiDataScope({ private: false })).toBe("public");
    expect(resolvePiDataScope({ private: false, visibility: "public" })).toBe("public");
    expect(resolvePiDataScope({ private: true })).toBe("private");
    expect(resolvePiDataScope({ private: false, visibility: "internal" })).toBe("private");
    expect(resolvePiDataScope({})).toBe("private");
    expect(resolvePiDataScope(null)).toBe("private");
    expect(resolvePiDataScope(undefined)).toBe("private");
  });

  test("a failed visibility read means private", async () => {
    const out = await piScopeForRepo(
      async () => {
        throw new Error("forge down");
      },
      "o",
      "r"
    );
    expect(out).toEqual({ scope: "private", visibilityFailed: true });
  });

  test("the chain follows the deployment allowlist order capped at two", () => {
    const deployment = { mode: "legacy" as const, catalog: {}, allowlist: ["a", "b", "c"] };
    expect(piChainForJob(deployment)).toEqual(["a", "b"]);
    // Repository narrowing keeps deployment order before any writer routing.
    expect(piChainForJob(deployment, ["c", "b", "a"])).toEqual(["a", "b"]);
    expect(piScopeRefusalReason("o", "r", false)).toContain("private");
    expect(piScopeRefusalReason("o", "r", true)).toContain("unreadable");
  });

  test("profile catalog text is validated without leaking contents", () => {
    const catalog: PiStartupCatalog = parsePiProfilesText(
      JSON.stringify({
        "pi-go-spark": {
          provider: "opencode-go",
          model: "muse-spark-1.3-contributor",
          endpoint: "https://opencode.ai/zen/go/v1",
          fundingPool: "go-pool",
          payer: "go-subscription",
          credentialRef: "env:K",
          scopes: ["public"],
          sku: "contributor",
        },
      }),
      "profiles"
    );
    expect(Object.keys(catalog)).toEqual(["pi-go-spark"]);
    const profile: PiStartupProfile | undefined = catalog["pi-go-spark"];
    expect(profile?.provider).toBe("opencode-go");
    expect(parsePiAllowedRoutesEnv("b, a ,b,")).toEqual(["b", "a"]);
    expect(parsePiAllowedRoutesEnv(undefined)).toEqual([]);
    expect(() => parsePiProfilesText("not json", "profiles")).toThrow("not valid JSON");
    expect(() => parsePiProfilesText(JSON.stringify({ bad: { provider: "x" } }), "profiles")).toThrow(
      "must name provider"
    );
  });

  test("session outcomes classify from the provider outcome, never Jumi's strings", () => {
    expect(piSessionToAdapterResult("complete", undefined, "ok").kind).toBe("ok");
    expect(
      piSessionToAdapterResult("incomplete", "Incomplete review: provider error", "x", {
        stopReason: "error",
        errorMessage: "FreeUsageLimitError: Free usage exceeded",
        status: 429,
      }).kind
    ).toBe("quota");
    expect(
      piSessionToAdapterResult("incomplete", "Incomplete review: provider error", "x", {
        stopReason: "error",
        errorMessage: "API Error: 401 Unauthorized: bad key",
        status: 401,
      }).kind
    ).toBe("auth-expired");
    // A bare transient 429 (the incident: no limit markers) is transient, never a quota hold.
    const bare429 = piSessionToAdapterResult("incomplete", "Incomplete worker: provider error", "x", {
      stopReason: "error",
      errorMessage: "The inference request failed.",
      status: 429,
    });
    expect(bare429.kind).toBe("provider-failure");
    expect(bare429.retryable).toBe(true);
    const rateLimited = piSessionToAdapterResult("incomplete", "r", "x", {
      stopReason: "error",
      errorMessage: "Rate limit exceeded, retry in 5s",
      status: 429,
    });
    expect(rateLimited.kind).toBe("provider-failure");
    expect(rateLimited.retryable).toBe(true);
    // No provider signal (harness-side incomplete) stays a terminal failure, not quota.
    const noSignal = piSessionToAdapterResult("incomplete", "Incomplete review: no verdict", "x");
    expect(noSignal.kind).toBe("provider-failure");
    expect(noSignal.retryable).toBe(false);
    expect(piQuotaDecision(null, 1_000).action).toBe("throw");
  });
});

describe("pi review tick", () => {
  test("public repo runs the Pi session, publishes, stamps, and spawns no legacy runner", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-work-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      let legacyRan = 0;
      const api = makeReviewApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: false,
        }),
        getPRFiles: async () => [makeFile()],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
      });
      const config = makeConfig({ workdir: workdir!, home: workdir!, harnessMode: "pi" });
      const tick = await processEngineTick(
        store,
        config,
        api as unknown as ReviewApi,
        "engine-1",
        {
          engine: async () => {
            legacyRan++;
            throw new Error("must not spawn legacy on pi");
          },
          openCodeRunner: async () => {
            legacyRan++;
            throw new Error("must not spawn legacy on pi");
          },
          piDeployment: piDeployment(),
          piSeams: {
            ...loopbackSeams([
              {
                tool: "jumi_add_finding",
                args: { path: "src/demo.ts", line: 1, severity: "suggestion", title: "t", body: "b" },
              },
              { tool: "jumi_set_verdict", args: { state: "success" } },
            ]),
            workdirForReview: checkout,
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(legacyRan).toBe(0);
      const row = await store.get(1);
      expect(row?.state).toBe("succeeded");
      expect(row?.harnessMode).toBe("pi");
      expect(row?.piProfile).toBe("pi-go-spark");
      expect(row?.piOutcome).toBe("ok");
      expect(row?.piPayer).toBe("go-subscription");
      expect(row?.piFundingPool).toBe("go-pool");
      // The loopback states input:1/output:1 on every assistant message and the
      // session aggregates once per request, so the record carries the summed
      // scripted usage (two tool turns plus the terminal text turn).
      expect(row?.piTokensInput).toBe(3);
      expect(row?.piTokensOutput).toBe(3);
      expect(row?.resultMarkdown).toContain("jumi-check:");
      expect(api.callsTo("createPullReview").length).toBeGreaterThan(0);
    });
  });

  test("private repo is refused with a stamp, zero session calls, and no legacy spawn", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-work-"], async (workdir) => {
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      let sessions = 0;
      let legacyRan = 0;
      const api = makeReviewApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: true,
        }),
      });
      const config = makeConfig({ workdir: workdir!, home: workdir!, harnessMode: "pi" });
      const tick = await processEngineTick(
        store,
        config,
        api as unknown as ReviewApi,
        "engine-1",
        {
          engine: async () => {
            legacyRan++;
            throw new Error("must not spawn legacy on pi");
          },
          piDeployment: piDeployment(),
          piSeams: {
            sandboxAvailable: true,
            sessionDepsFor: async () => {
              sessions++;
              const { runtime, model } = await makeLoopback([]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
            },
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(sessions).toBe(0);
      expect(legacyRan).toBe(0);
      const row = await store.get(1);
      expect(row?.state).toBe("skipped");
      expect(row?.harnessMode).toBe("pi");
      expect(row?.piOutcome).toBe("denied");
      expect(row?.piProfile).toBe("pi-go-spark");
      expect(row?.error).toContain("private");
      expect(api.callsTo("createPullReview")).toHaveLength(0);
    });
  });

  test("unreadable visibility fails closed into a private refusal", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-work-"], async (workdir) => {
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      let sessions = 0;
      const api = makeReviewApi({
        getRepo: async () => {
          throw new Error("forge down");
        },
      });
      const config = makeConfig({ workdir: workdir!, home: workdir!, harnessMode: "pi" });
      const tick = await processEngineTick(
        store,
        config,
        api as unknown as ReviewApi,
        "engine-1",
        {
          piDeployment: piDeployment(),
          piSeams: {
            sandboxAvailable: true,
            sessionDepsFor: async () => {
              sessions++;
              const { runtime, model } = await makeLoopback([]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
            },
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(sessions).toBe(0);
      const row = await store.get(1);
      expect(row?.state).toBe("skipped");
      expect(row?.piOutcome).toBe("denied");
      expect(row?.error).toContain("unreadable");
    });
  });

  test("loopback quota requeues with a quota stamp and no legacy fallback", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-work-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      let legacyRan = 0;
      const api = makeReviewApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: false,
        }),
        getPRFiles: async () => [makeFile()],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
      });
      const config = makeConfig({ workdir: workdir!, home: workdir!, harnessMode: "pi" });
      const tick = await processEngineTick(
        store,
        config,
        api as unknown as ReviewApi,
        "engine-1",
        {
          engine: async () => {
            legacyRan++;
            throw new Error("must not spawn legacy on pi");
          },
          piDeployment: piDeployment(),
          piSeams: {
            ...loopbackSeams([
              {
                providerError: {
                  status: 429,
                  errorMessage: "FreeUsageLimitError: Free usage exceeded",
                  headers: { "retry-after": "120" },
                },
              },
            ]),
            workdirForReview: checkout,
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(legacyRan).toBe(0);
      const row = await store.get(1);
      expect(row?.state).toBe("queued");
      expect(row?.harnessMode).toBe("pi");
      expect(row?.piOutcome).toBe("quota");
    });
  });

  test("loopback auth failure records an auth stamp and never falls back", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-work-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      let legacyRan = 0;
      const api = makeReviewApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: false,
        }),
        getPRFiles: async () => [makeFile()],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
      });
      const config = makeConfig({ workdir: workdir!, home: workdir!, harnessMode: "pi" });
      const tick = await processEngineTick(
        store,
        config,
        api as unknown as ReviewApi,
        "engine-1",
        {
          engine: async () => {
            legacyRan++;
            throw new Error("must not spawn legacy on pi");
          },
          piDeployment: piDeployment(),
          piSeams: {
            ...loopbackSeams([
              {
                providerError: { status: 401, errorMessage: "API Error: 401 Unauthorized: bad key" },
              },
            ]),
            workdirForReview: checkout,
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(legacyRan).toBe(0);
      const row = await store.get(1);
      expect(row?.state).toBe("failed");
      expect(row?.harnessMode).toBe("pi");
      expect(row?.piOutcome).toBe("auth-expired");
    });
  });

  test("loopback bare 429 retries on the infra ladder, never a quota hold", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-work-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      let legacyRan = 0;
      const api = makeReviewApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: false,
        }),
        getPRFiles: async () => [makeFile()],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
      });
      const config = makeConfig({ workdir: workdir!, home: workdir!, harnessMode: "pi" });
      const lines: string[] = [];
      const tick = await processEngineTick(
        store,
        config,
        api as unknown as ReviewApi,
        "engine-1",
        {
          engine: async () => {
            legacyRan++;
            throw new Error("must not spawn legacy on pi");
          },
          piDeployment: piDeployment(),
          piSeams: {
            // The incident shape: a single transient 429 with no limit
            // markers and no stated reset. Must not hold the role.
            ...loopbackSeams([{ providerError: { status: 429, errorMessage: "The inference request failed." } }]),
            workdirForReview: checkout,
          },
        },
        (message) => lines.push(String(message))
      );
      expect(tick).toBe("processed");
      expect(legacyRan).toBe(0);
      const row = await store.get(1);
      expect(row?.state).toBe("queued");
      expect(row?.harnessMode).toBe("pi");
      expect(row?.piOutcome).toBe("provider-failure");
      expect(row?.error ?? "").toMatch(/^infra-retry:/);
      expect(row?.error ?? "").not.toContain("quota-wait:");
      const diag = lines.filter((line) => line.includes("[diag] pi review attempt"));
      expect(diag).toHaveLength(1);
      expect(diag[0]).toContain("route=pi-go-spark");
      expect(diag[0]).toContain("providerStatus=429");
      expect(diag[0]).toContain("stop=error");
    });
  });
});

describe("pi worker ticks", () => {
  test("implement completes on loopback with the parent pushing to the bare remote", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        let legacyRan = 0;
        const legacyStub = async (): Promise<never> => {
          legacyRan++;
          throw new Error("must not spawn legacy on pi");
        };
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
        });
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            implement: legacyStub as never,
            followUp: legacyStub as never,
            conflict: legacyStub as never,
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams([
                { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
                { tool: "jumi_set_handoff", args: { notes: "edited app.txt" } },
              ]),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                const branch = "jumi/issue-12-fix-the-thing";
                git(workdir, ["checkout", "-qb", branch, "origin/main"]);
                return {
                  branch,
                  // File remotes are test-only (`protocol.file.allow=never` is
                  // production git config); the env allowlist lifts it here so
                  // the test exercises the real parent push.
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(legacyRan).toBe(0);
        const row = await store.get(1);
        expect(row?.state).toBe("succeeded");
        expect(row?.harnessMode).toBe("pi");
        expect(row?.piProfile).toBe("pi-go-spark");
        expect(row?.piOutcome).toBe("ok");
        // The loopback states input:1/output:1 on every assistant message and the
        // session aggregates once per request, so the record carries the summed
        // scripted usage (three tool turns plus the terminal text turn).
        expect(row?.piTokensInput).toBe(4);
        expect(row?.piTokensOutput).toBe(4);
        expect(api.callsTo("createPullRequest")).toHaveLength(1);
        const pushed = Bun.spawnSync(["git", "log", "--oneline", "jumi/issue-12-fix-the-thing"], {
          cwd: bare!,
          stdout: "pipe",
        });
        expect(String(pushed.stdout)).toContain("Fix the thing");
      }
    );
  });

  test("follow-up records a stamp with no changes", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob({ mode: "follow-up", prNumber: 19, headSha: "abc123" }));
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open",
            html_url: "https://gitea.example/kirmanak/demo/pulls/19",
            user: { login: "alice" },
            head: { ref: "feature", sha: "abc123", repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
        });
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const steps: Array<{ tool: string; args: Record<string, unknown> }> = [
          { tool: "jumi_set_pr_body", args: { markdown: "follow-up notes" } },
          { tool: "jumi_set_handoff", args: { notes: "done" } },
          { tool: "jumi_no_changes", args: { reason: "already fixed" } },
        ];
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams(steps),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
                return {
                  branch: "feature",
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        const row = await store.get(1);
        expect(row?.harnessMode).toBe("pi");
        expect(row?.piProfile).toBe("pi-go-spark");
        expect(row?.piOutcome).toBe("ok");
      }
    );
  });

  test("pi follow-up records the landed SHA in the push-confirmation obligation", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const beforeSha = gitOut(bare!, ["rev-parse", "feature"]);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob({ mode: "follow-up", prNumber: 19, headSha: "abc123" }));
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open",
            html_url: "https://gitea.example/kirmanak/demo/pulls/19",
            user: { login: "alice" },
            head: { ref: "feature", sha: "abc123", repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
          // A red check on the live head is the follow-up's work signal:
          // without it the gate settles the job as a no-op before the session.
          listCommitStatuses: async (_owner: string, _repo: string, sha: string) =>
            String(sha) === "abc123"
              ? [{ id: 1, context: "checks", status: "failure" }]
              : [{ id: 2, context: "checks", status: "success" }],
          listCheckRuns: async () => [],
          listActionJobs: async (_owner: string, _repo: string, filter?: unknown) =>
            (filter as { headSha?: string } | undefined)?.headSha === "abc123"
              ? [{ id: 9, name: "checks", head_sha: "abc123", status: "completed", conclusion: "failure" }]
              : [],
          getActionJobLogs: async () => "boom",
          listIssueComments: async () => [],
          listPullReviews: async () => [],
          listPullReviewComments: async () => [],
        });
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const steps: Array<{ tool: string; args: Record<string, unknown> }> = [
          { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
          { tool: "jumi_set_pr_body", args: { markdown: "follow-up notes" } },
          { tool: "jumi_set_handoff", args: { notes: "done" } },
        ];
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams(steps),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
                return {
                  branch: "feature",
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        const row = await store.get(1);
        expect(row?.piOutcome).toBe("ok");
        const landedSha = gitOut(bare!, ["rev-parse", "feature"]);
        expect(landedSha).not.toBe(beforeSha);
        expect(gitOut(bare!, ["show", "feature:app.txt"])).toContain("fixed");
        // The obligation recorded for this push names the SHA that landed,
        // not the head the job started from.
        expect(await store.pushConfirm.confirm("kirmanak", "demo", 19, beforeSha)).toBe("mismatch");
        expect(await store.pushConfirm.confirm("kirmanak", "demo", 19, landedSha)).toBe("confirmed");
      }
    );
  });

  test("pi conflict resolves a real divergent merge and pushes a merge commit", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedConflictBare(bare!, seed!);
        // Hermetic git env (see `piConflictGitEnv`): the release checkout
        // below is the env the parent merges, commits, and pushes through,
        // so it gets the same ambient-config discipline as production.
        const gitEnv = piConflictGitEnv();
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: "abc123" }));
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open",
            html_url: "https://gitea.example/kirmanak/demo/pulls/19",
            user: { login: "alice" },
            head: { ref: "feature", sha: "abc123", repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
        });
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams([
                { tool: "write", args: { path: "app.txt", content: "resolved\n" } },
                { tool: "jumi_set_pr_body", args: { markdown: "resolved" } },
                { tool: "jumi_set_handoff", args: { notes: "resolved" } },
              ]),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir], gitEnv);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"], gitEnv);
                return {
                  branch: "feature",
                  env: gitEnv,
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        const row = await store.get(1);
        expect(row?.harnessMode).toBe("pi");
        expect(row?.piProfile).toBe("pi-go-spark");
        expect(row?.piOutcome).toBe("ok");
        const pushed = gitOut(bare!, ["log", "--oneline", "feature"], gitEnv);
        expect(pushed).toContain("Fix the thing");
        const parents = gitOut(bare!, ["rev-list", "--parents", "-n", "1", "feature"], gitEnv).split(" ");
        expect(parents).toHaveLength(3);
        expect(gitOut(bare!, ["merge-base", "--is-ancestor", "main", "feature"], gitEnv)).toBe("");
        const content = gitOut(bare!, ["show", "feature:app.txt"], gitEnv);
        expect(content).not.toContain("<<<<<<<");
        expect(content).toContain("resolved");
        // The guarded conflict push recorded its landed merge SHA (#1545).
        const landedSha = gitOut(bare!, ["rev-parse", "feature"], gitEnv);
        expect(await store.pushConfirm.confirm("kirmanak", "demo", 19, landedSha)).toBe("confirmed");
      }
    );
  });

  test("pi conflict with leftover markers pushes nothing and records a genuine failure", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedConflictBare(bare!, seed!);
        // Hermetic git env (see `piConflictGitEnv`): same discipline as the
        // resolve-and-push test above.
        const gitEnv = piConflictGitEnv();
        const before = gitOut(bare!, ["rev-parse", "feature"], gitEnv);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: "abc123" }));
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open",
            html_url: "https://gitea.example/kirmanak/demo/pulls/19",
            user: { login: "alice" },
            head: { ref: "feature", sha: "abc123", repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
        });
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams([
                { tool: "write", args: { path: "other.txt", content: "unrelated\n" } },
                { tool: "jumi_set_pr_body", args: { markdown: "touched other file" } },
                { tool: "jumi_set_handoff", args: { notes: "left conflict alone" } },
              ]),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir], gitEnv);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"], gitEnv);
                return {
                  branch: "feature",
                  env: gitEnv,
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(gitOut(bare!, ["rev-parse", "feature"], gitEnv)).toBe(before);
        const row = await store.get(1);
        expect(row?.state).toBe("succeeded");
        expect(row?.resultReason).toBe("stuck");
        const latch = await store.readIssueSkipLatch("kirmanak", "demo", 12);
        expect(latch.skipReason).toBe("stuck: cannot resolve conflicts");
        const { readConflictLatch } = await import("../src/conflict.ts");
        const conflict = await readConflictLatch(store.skipLatches, {
          owner: "kirmanak",
          repo: "demo",
          issueNumber: 12,
        });
        expect(conflict.round).toBe(1);
        expect(conflict.lastHeadSha).not.toBe("");
        expect(conflict.lastBaseSha).not.toBe("");
        expect(conflict.mergeDefaultFailed).toMatchObject({
          prNumber: 19,
          headSha: conflict.lastHeadSha,
          baseSha: conflict.lastBaseSha,
        });
        const stickies = [...api.callsTo("createIssueComment"), ...api.callsTo("updateIssueComment")]
          .map((c) => String(c.args.at(-1) ?? c.args.join(" ")))
          .join("\n");
        expect(stickies).toContain("stuck: cannot resolve conflicts");
      }
    );
  });

  test("pi conflict on a clean fast-forwardable head settles up-to-date without a push or session", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        // Hermetic git env (see `piConflictGitEnv`): same discipline as the
        // divergent-merge tests above.
        const gitEnv = piConflictGitEnv();
        const before = gitOut(bare!, ["rev-parse", "feature"], gitEnv);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: "abc123" }));
        let sessions = 0;
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open",
            html_url: "https://gitea.example/kirmanak/demo/pulls/19",
            user: { login: "alice" },
            head: { ref: "feature", sha: "abc123", repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
        });
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              sandboxAvailable: true,
              sessionDepsFor: async () => {
                sessions++;
                const { runtime, model } = await makeLoopback([]);
                return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
              },
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir], gitEnv);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"], gitEnv);
                return {
                  branch: "feature",
                  env: gitEnv,
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(sessions).toBe(0);
        expect(gitOut(bare!, ["rev-parse", "feature"], gitEnv)).toBe(before);
        const row = await store.get(1);
        expect(row?.harnessMode).toBe("pi");
      }
    );
  });

  test("follow-up push applies set_pr_body to the pull request body", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(
          makeIssueJob({
            mode: "follow-up",
            prNumber: 19,
            headSha: "abc123",
            trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix the typo in app.txt" },
          })
        );
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          listIssueComments: async () => [
            {
              id: 101,
              body: "please fix the typo in app.txt",
              user: { login: "alice" },
              created_at: "",
              updated_at: "",
            },
          ],
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "maintainer notes",
            state: "open",
            html_url: "https://gitea.example/kirmanak/demo/pulls/19",
            user: { login: "alice" },
            head: { ref: "feature", sha: "abc123", repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
        });
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams([
                { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                { tool: "jumi_set_pr_body", args: { markdown: "follow-up notes for the fix" } },
                { tool: "jumi_set_handoff", args: { notes: "done" } },
              ]),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
                return {
                  branch: "feature",
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        const bodies = api.callsTo("updatePullRequestBody");
        expect(bodies).toHaveLength(1);
        const published = String(bodies[0]!.args[3]);
        expect(published.startsWith("maintainer notes")).toBe(true);
        expect(published).toContain("<!-- jumi-pr-body:start -->");
        expect(published).toContain("follow-up notes for the fix");
        const pushed = Bun.spawnSync(["git", "log", "--oneline", "feature"], { cwd: bare!, stdout: "pipe" });
        expect(String(pushed.stdout)).toContain("Fix the thing");
      }
    );
  });

  test("follow-up no-changes still applies set_pr_body without a push", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(
          makeIssueJob({
            mode: "follow-up",
            prNumber: 19,
            headSha: "abc123",
            trigger: { event: "comment", commentId: 101, sender: "alice", body: "please confirm nothing is left" },
          })
        );
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          listIssueComments: async () => [
            {
              id: 101,
              body: "please confirm nothing is left",
              user: { login: "alice" },
              created_at: "",
              updated_at: "",
            },
          ],
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "maintainer notes",
            state: "open",
            html_url: "https://gitea.example/kirmanak/demo/pulls/19",
            user: { login: "alice" },
            head: { ref: "feature", sha: "abc123", repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
        });
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams([
                { tool: "jumi_set_pr_body", args: { markdown: "nothing left to do" } },
                { tool: "jumi_no_changes", args: { reason: "already fixed" } },
              ]),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
                return {
                  branch: "feature",
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        const bodies = api.callsTo("updatePullRequestBody");
        expect(bodies).toHaveLength(1);
        const published = String(bodies[0]!.args[3]);
        expect(published.startsWith("maintainer notes")).toBe(true);
        expect(published).toContain("<!-- jumi-pr-body:start -->");
        expect(published).toContain("nothing left to do");
        const count = Bun.spawnSync(["git", "rev-list", "--count", "feature"], { cwd: bare!, stdout: "pipe" });
        expect(String(count.stdout).trim()).toBe("1");
      }
    );
  });

  test("conflict push applies set_pr_body to the pull request body", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        // Real divergence: a clean head settles `up-to-date` without a
        // session or push (see the test above), so the pr-body assertion
        // needs a conflicted merge for the session to resolve and push.
        await seedConflictBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: "abc123" }));
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "conflict base body",
            state: "open",
            html_url: "https://gitea.example/kirmanak/demo/pulls/19",
            user: { login: "alice" },
            head: { ref: "feature", sha: "abc123", repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
        });
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams([
                { tool: "write", args: { path: "app.txt", content: "resolved\n" } },
                { tool: "jumi_set_pr_body", args: { markdown: "resolved the conflict" } },
                { tool: "jumi_set_handoff", args: { notes: "resolved" } },
              ]),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
                return {
                  branch: "feature",
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        const bodies = api.callsTo("updatePullRequestBody");
        expect(bodies).toHaveLength(1);
        const published = String(bodies[0]!.args[3]);
        expect(published.startsWith("conflict base body")).toBe(true);
        expect(published).toContain("<!-- jumi-pr-body:start -->");
        expect(published).toContain("resolved the conflict");
        const pushed = Bun.spawnSync(["git", "log", "--oneline", "feature"], { cwd: bare!, stdout: "pipe" });
        expect(String(pushed.stdout)).toContain("Fix the thing");
      }
    );
  });

  test("pi follow-up prompt carries the PR comment and inline bodies", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(
          makeIssueJob({
            mode: "follow-up",
            prNumber: 19,
            headSha: "abc123",
            trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix foo-bar-971" },
          })
        );
        const prComment = "please fix foo-bar-971";
        const inlineBody = "inline nit baz-qux-472 on app.txt";
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open",
            html_url: "https://gitea.example/kirmanak/demo/pulls/19",
            user: { login: "alice" },
            head: { ref: "feature", sha: "abc123", repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
          listIssueComments: async () => [
            { id: 101, body: prComment, user: { login: "alice" }, created_at: "", updated_at: "" },
          ],
          listPullReviews: async () => [],
          listPullReviewComments: async () => [
            {
              id: 202,
              body: inlineBody,
              user: { login: "alice" },
              created_at: "",
              updated_at: "",
              path: "app.txt",
              commit_id: "abc123",
            },
          ],
          getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
          listCommitStatuses: async () => [],
          listCheckRuns: async () => [],
          listActionJobs: async () => [],
        });
        let captured = "";
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams([
                { tool: "jumi_set_pr_body", args: { markdown: "follow-up notes" } },
                { tool: "jumi_set_handoff", args: { notes: "done" } },
                { tool: "jumi_no_changes", args: { reason: "already fixed" } },
              ]),
              onWorkerPrompt: (prompt) => {
                captured = prompt;
              },
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
                return {
                  branch: "feature",
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(captured).toContain(prComment);
        expect(captured).toContain(inlineBody);
        const row = await store.get(1);
        expect(row?.harnessMode).toBe("pi");
        expect(row?.piOutcome).toBe("ok");
      }
    );
  });

  test("pi follow-up prompt carries failing CI checks and the log tail", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(
          makeIssueJob({
            mode: "follow-up",
            prNumber: 19,
            headSha: "abc123",
            trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix" },
          })
        );
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open",
            html_url: "https://gitea.example/kirmanak/demo/pulls/19",
            user: { login: "alice" },
            head: { ref: "feature", sha: "abc123", repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
          listIssueComments: async () => [],
          listPullReviews: async () => [],
          listPullReviewComments: async () => [],
          getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
          listCommitStatuses: async (_owner: string, _repo: string, sha: string) =>
            String(sha) === "abc123"
              ? [{ id: 1, context: "checks", status: "failure" }]
              : [{ id: 2, context: "checks", status: "success" }],
          listCheckRuns: async () => [],
          listActionJobs: async (_owner: string, _repo: string, filter?: unknown) =>
            (filter as { headSha?: string } | undefined)?.headSha === "abc123"
              ? [{ id: 9, name: "checks", head_sha: "abc123", status: "completed", conclusion: "failure" }]
              : [],
          getActionJobLogs: async () => "##[error]boom tail",
        });
        let captured = "";
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams([{ tool: "jumi_no_changes", args: { reason: "nothing" } }]),
              onWorkerPrompt: (prompt) => {
                captured = prompt;
              },
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
                return {
                  branch: "feature",
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(captured).toContain("checks");
        expect(captured).toContain("boom tail");
        expect(captured).toContain("green on base");
      }
    );
  });

  test("pi implement prompt carries the task check and PR-note instruction without the feedback rerun text", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        // Brief but no acceptance list: the common check still applies to
        // the available request (jumi#1466 fallback).
        const { captured, tick } = await capturePiWorkerPrompt({
          home: home!,
          work: work!,
          bare: bare!,
          seed: seed!,
          job: makeIssueJob({ title: "Fix the thing", body: "Please implement this brief." }),
        });
        expect(tick).toBe("processed");
        expect(captured).toContain("Before finishing, match each locally checkable requirement");
        expect(captured).toContain("Trace the changed behavior through its real caller");
        expect(captured).toContain("When writing PR prose via `jumi_set_pr_body`");
        expect(captured).toContain("If nothing ran, say so");
        expect(captured).toContain("Leave the `Verify:` receipt to the parent");
        expect(captured).not.toContain("smallest complete fix");
        expect(captured).not.toContain("recheck each supplied finding");
        expect(captured).not.toContain("rerun the affected acceptance and regression cases");
      }
    );
  });

  test("pi feedback follow-up prompt carries the task check, rerun text and red-CI evidence", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        const feedbackComment = "maintainer feedback please fix the broken greeting";
        const { captured, tick } = await capturePiWorkerPrompt({
          home: home!,
          work: work!,
          bare: bare!,
          seed: seed!,
          job: makeIssueJob({
            mode: "follow-up",
            prNumber: 19,
            headSha: "abc123",
            title: "Fix the thing",
            body: "Please implement this brief.",
            trigger: { event: "comment", commentId: 101, sender: "alice", body: feedbackComment },
          }),
          feedbackComment,
          redCi: true,
        });
        expect(tick).toBe("processed");
        // Feedback and CI evidence both survive alongside the new text.
        expect(captured).toContain(feedbackComment);
        expect(captured).toContain("checks");
        expect(captured).toContain("boom tail");
        expect(captured).toContain("Before finishing, match each locally checkable requirement");
        expect(captured).toContain("When writing PR prose via `jumi_set_pr_body`");
        expect(captured).toContain("make the smallest complete fix that preserves agreed behavior");
        expect(captured).toContain("recheck each supplied finding");
        expect(captured).toContain("rerun the affected acceptance and regression cases that can run locally");
      }
    );
  });

  test("pi CI-only follow-up prompt carries CI evidence without the new task-check instructions", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        const { captured, tick } = await capturePiWorkerPrompt({
          home: home!,
          work: work!,
          bare: bare!,
          seed: seed!,
          job: makeIssueJob({
            mode: "follow-up",
            prNumber: 19,
            headSha: "abc123",
            trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix" },
          }),
          redCi: true,
        });
        expect(tick).toBe("processed");
        expect(captured).toContain("checks");
        expect(captured).toContain("boom tail");
        expect(captured).not.toContain("Before finishing, match each locally checkable requirement");
        expect(captured).not.toContain("smallest complete fix");
        expect(captured).not.toContain("recheck each supplied finding");
        expect(captured).not.toContain("rerun the affected acceptance and regression cases");
        expect(captured).not.toContain("When writing PR prose via `jumi_set_pr_body`");
      }
    );
  });

  test("pi feedback follow-up prompt asks for reachable sibling cases of the same mistake on both forges (jumi#1493)", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    for (const forge of ["gitea", "github"] as const) {
      const reviewFinding = `sibling-case-${forge} webhook admits before the sibling write settles`;
      const followUpJob = () =>
        makeIssueJob({
          mode: "follow-up",
          prNumber: 19,
          headSha: "abc123",
          title: "Fix the thing",
          body: "Please implement this brief.",
          trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix" },
        });
      // A review finding on the current head, alone (no failing check).
      await withTempDirs(
        ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
        async (home, work, bare, seed) => {
          const { captured, tick } = await capturePiWorkerPrompt({
            home: home!,
            work: work!,
            bare: bare!,
            seed: seed!,
            job: followUpJob(),
            reviewFinding,
            forge,
          });
          expect(tick).toBe("processed");
          expect(captured).toContain(reviewFinding);
          expectSiblingGuidance(captured);
          expect(captured).toContain("recheck each supplied finding");
          expect(captured).toContain("rerun the affected acceptance and regression cases that can run locally");
        }
      );
      // The same finding alongside a failing check: both the finding and
      // the CI evidence ride with the sibling guidance.
      await withTempDirs(
        ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
        async (home, work, bare, seed) => {
          const { captured, tick } = await capturePiWorkerPrompt({
            home: home!,
            work: work!,
            bare: bare!,
            seed: seed!,
            job: followUpJob(),
            reviewFinding,
            redCi: true,
            forge,
          });
          expect(tick).toBe("processed");
          expect(captured).toContain(reviewFinding);
          expect(captured).toContain("checks");
          expect(captured).toContain("boom tail");
          expectSiblingGuidance(captured);
          expect(captured).toContain("recheck each supplied finding");
          expect(captured).toContain("rerun the affected acceptance and regression cases that can run locally");
        }
      );
      // Counterexample: the same failing check with no admitted feedback
      // still carries CI evidence and none of the new guidance.
      await withTempDirs(
        ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
        async (home, work, bare, seed) => {
          const { captured, tick } = await capturePiWorkerPrompt({
            home: home!,
            work: work!,
            bare: bare!,
            seed: seed!,
            job: followUpJob(),
            redCi: true,
            forge,
          });
          expect(tick).toBe("processed");
          expect(captured).toContain("checks");
          expect(captured).toContain("boom tail");
          expectNoSiblingGuidance(captured);
          expect(captured).not.toContain("recheck each supplied finding");
        }
      );
    }
  });

  test("pi PR-only follow-up with blank job text carries both checks alongside the maintainer comment", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        const feedbackComment = "maintainer please fix foo-var-971 in app.txt";
        const { captured, tick, api } = await capturePiWorkerPrompt({
          home: home!,
          work: work!,
          bare: bare!,
          seed: seed!,
          job: makeIssueJob({
            mode: "follow-up",
            prNumber: 19,
            headSha: "abc123",
            title: "",
            body: "",
            trigger: { event: "comment", commentId: 101, sender: "alice", body: feedbackComment },
          }),
          feedbackComment,
        });
        expect(tick).toBe("processed");
        expect(captured).toContain("No task text was supplied with this job");
        expect(captured).toContain(feedbackComment);
        expect(captured).toContain("Before finishing, match each locally checkable requirement");
        expect(captured).toContain("When writing PR prose via `jumi_set_pr_body`");
        expect(captured).toContain("make the smallest complete fix that preserves agreed behavior");
        expect(captured).toContain("recheck each supplied finding");
        expect(captured).toContain("rerun the affected acceptance and regression cases that can run locally");
        // No prior findings and a blank brief need no extra issue lookup.
        expect(api.callsTo("getIssue")).toHaveLength(0);
      }
    );
  });

  test("pi follow-up red CI reruns once and then reports stuck, never silent no-changes", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const redCiApi = () =>
          makeIssueApi({
            getRepo: async () => ({
              name: "demo",
              full_name: "kirmanak/demo",
              html_url: "https://gitea.example/kirmanak/demo",
              clone_url: "https://gitea.example/kirmanak/demo.git",
              default_branch: "main",
              owner: { login: "kirmanak" },
              private: false,
            }),
            getPR: async () => ({
              number: 19,
              title: "t",
              body: "b",
              state: "open",
              html_url: "https://gitea.example/kirmanak/demo/pulls/19",
              user: { login: "alice" },
              head: { ref: "feature", sha: "abc123", repo: { full_name: "kirmanak/demo", clone_url: "x" } },
              base: { ref: "main", sha: "basesha" },
              merged: false,
              created_at: "",
              updated_at: "",
            }),
            listIssueComments: async () => [],
            listPullReviews: async () => [],
            listPullReviewComments: async () => [],
            getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
            listCommitStatuses: async (_owner: string, _repo: string, sha: string) =>
              String(sha) === "abc123"
                ? [{ id: 1, context: "checks", status: "failure" }]
                : [{ id: 2, context: "checks", status: "success" }],
            listCheckRuns: async () => [],
            listActionJobs: async (_owner: string, _repo: string, filter?: unknown) =>
              (filter as { headSha?: string } | undefined)?.headSha === "abc123"
                ? [{ id: 9, name: "checks", head_sha: "abc123", status: "completed", conclusion: "failure" }]
                : [],
            getActionJobLogs: async () => "##[error]boom tail",
            rerunActionJob: async () => undefined,
          });
        const runNoChangesOnce = async () => {
          const store = new MemoryReviewJobStore();
          await store.enqueueIssue(
            makeIssueJob({
              mode: "follow-up",
              prNumber: 19,
              headSha: "abc123",
              trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix" },
            })
          );
          const api = redCiApi();
          const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
          const tick = await processWorkerTick(
            store,
            config,
            api as unknown as IssueApi,
            "worker-1",
            {
              piDeployment: piDeployment(),
              piSeams: {
                ...loopbackSeams([{ tool: "jumi_no_changes", args: { reason: "nothing to do" } }]),
                prepareCheckout: async (workdir) => {
                  await rm(workdir, { recursive: true, force: true });
                  git(process.cwd(), ["clone", "-q", bare!, workdir]);
                  git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
                  return {
                    branch: "feature",
                    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                    cleanup: async () => undefined,
                  };
                },
              },
            },
            () => undefined
          );
          expect(tick).toBe("processed");
          return api;
        };
        const firstApi = await runNoChangesOnce();
        expect(firstApi.callsTo("rerunActionJob")).toHaveLength(1);
        const firstSticky = [...firstApi.callsTo("createIssueComment"), ...firstApi.callsTo("updateIssueComment")]
          .map((call) => String(call.args[call.args.length - 1] ?? ""))
          .join("\n");
        expect(firstSticky).toContain("Automatic rerun 1/1");
        expect(firstSticky).not.toContain("stuck:");
        const secondApi = await runNoChangesOnce();
        expect(secondApi.callsTo("rerunActionJob")).toHaveLength(0);
        const secondSticky = [...secondApi.callsTo("createIssueComment"), ...secondApi.callsTo("updateIssueComment")]
          .map((call) => String(call.args[call.args.length - 1] ?? ""))
          .join("\n");
        expect(secondSticky).toContain("already happened");
        expect(secondSticky).toContain("stuck:");
        expect(secondSticky).toContain("attributable to");
      }
    );
  });

  test("issue #1370 replay: ordinary Pi no-change survives strict refresh and spends no extra rerun", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        const baseOrd = { mode: "follow-up" as const, prNumber: 19, headSha: "abc123" };
        await store.enqueueIssue(
          makeIssueJob({
            ...baseOrd,
            delivery: "hold-release",
            trigger: { event: "comment", commentId: 100, sender: "alice", body: "release" },
          })
        );
        for (const id of [1, 2, 3]) {
          await store.enqueueIssue(
            makeIssueJob({
              ...baseOrd,
              delivery: `actions-${id}`,
              trigger: { event: "workflow_job", sender: "github", workflowJobId: id },
            })
          );
        }
        await store.enqueueIssue(
          makeIssueJob({
            ...baseOrd,
            delivery: "bare-completion",
            trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix" },
          })
        );
        const head = "abc123";
        const baseSha = "basesha";
        const pendingStrict = {
          owner: "kirmanak",
          repo: "demo",
          issueNumber: 12,
          prNumber: 19,
          headSha: head,
          baseSha,
          title: "Fix the thing",
          body: "Please implement this.",
          htmlUrl: "https://gitea.kirmanak.stream/kirmanak/demo/issues/12",
          issueUpdatedAt: "2026-05-23T00:00:00Z",
          defaultBranch: "main",
          cloneUrl: "https://gitea.kirmanak.stream/kirmanak/demo.git",
        };
        await store.strictSlots.tryAdmit(
          {
            owner: "kirmanak",
            repo: "demo",
            baseBranch: "main",
            prNumber: 19,
            headSha: head,
            baseSha,
            admittedAtMs: 1_000,
            updatedAtMs: 1_000,
          },
          pendingStrict
        );
        const drained = await expireStrictRefreshSlotsOnTick({
          slots: store.strictSlots,
          api: {} as never,
          policy: { botUsername: "jumi" } as never,
          enqueueIssue: (job) => store.enqueueIssue(job),
          nowMs: 2_000,
        });
        expect(drained).toEqual({ expired: 0, enqueued: 1 });
        expect(store.rows.filter((row) => row.state === "cancelled")).toHaveLength(4);
        expect(store.rows.find((row) => row.delivery === "bare-completion")?.state).toBe("queued");
        const strictRow = store.rows.find((row) => row.payload?.strictRefresh === true);
        expect(strictRow?.state).toBe("queued");

        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open",
            html_url: "https://gitea.example/kirmanak/demo/pulls/19",
            user: { login: "alice" },
            head: { ref: "feature", sha: head, repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: baseSha },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
          listIssueComments: async () => [],
          listPullReviews: async () => [],
          listPullReviewComments: async () => [],
          getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
          listCommitStatuses: async (_owner: string, _repo: string, sha: string) =>
            String(sha) === head
              ? [{ id: 1, context: "checks", status: "failure" }]
              : [{ id: 2, context: "checks", status: "success" }],
          listCheckRuns: async () => [],
          listActionJobs: async (_owner: string, _repo: string, filter?: unknown) =>
            (filter as { headSha?: string } | undefined)?.headSha === head
              ? [{ id: 9, name: "checks", head_sha: head, status: "completed", conclusion: "failure" }]
              : [],
          getActionJobLogs: async () => "##[error]boom tail",
          rerunActionJob: async () => undefined,
        });
        const baseSeams = loopbackSeams([{ tool: "jumi_no_changes", args: { reason: "nothing to do" } }]);
        let sessions = 0;
        let strictFollowUps = 0;
        const seams = {
          ...baseSeams,
          sessionDepsFor: async (
            route: Parameters<NonNullable<PiJobSeams["sessionDepsFor"]>>[0],
            sessionId: string
          ) => {
            sessions += 1;
            return baseSeams.sessionDepsFor!(route, sessionId);
          },
          prepareCheckout: async (workdir: string) => {
            await rm(workdir, { recursive: true, force: true });
            git(process.cwd(), ["clone", "-q", bare!, workdir]);
            git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
            return {
              branch: "feature",
              env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
              cleanup: async () => undefined,
            };
          },
        };
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const strictStub = async () => {
          strictFollowUps += 1;
          return { status: "skipped", reason: "strict refresh: not behind" };
        };
        const extras = {
          followUp: strictStub as never,
          piDeployment: piDeployment(),
          piSeams: seams,
        };
        const first = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          extras,
          () => undefined
        );
        expect(first).toBe("processed");
        expect(api.callsTo("rerunActionJob")).toHaveLength(1);
        expect(sessions).toBe(1);
        expect(strictFollowUps).toBe(0);

        const second = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-2",
          extras,
          () => undefined
        );
        expect(second).toBe("processed");
        expect(strictFollowUps).toBe(1);
        expect(sessions).toBe(1);
        expect(api.callsTo("rerunActionJob")).toHaveLength(1);
        expect((await store.get(strictRow!.id))?.resultReason).toBe("strict refresh: not behind");
        expect(await store.strictSlots.getSlot("kirmanak", "demo", "main")).toBeUndefined();
      }
    );
  });

  test("pi follow-up snapshot failure on a red head never sits as silent no-changes", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(
          makeIssueJob({
            mode: "follow-up",
            prNumber: 19,
            headSha: "abc123",
            trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix" },
          })
        );
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open",
            html_url: "https://gitea.example/kirmanak/demo/pulls/19",
            user: { login: "alice" },
            head: { ref: "feature", sha: "abc123", repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
          // Snapshot read fails while the head stays red: fail-closed must
          // retry instead of running blind and sitting as silent no-changes.
          listIssueComments: async () => {
            throw new Error("forge unavailable for snapshot");
          },
          listPullReviews: async () => [],
          listPullReviewComments: async () => [],
          getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
          listCommitStatuses: async (_owner: string, _repo: string, sha: string) =>
            String(sha) === "abc123"
              ? [{ id: 1, context: "checks", status: "failure" }]
              : [{ id: 2, context: "checks", status: "success" }],
          listCheckRuns: async () => [],
          listActionJobs: async (_owner: string, _repo: string, filter?: unknown) =>
            (filter as { headSha?: string } | undefined)?.headSha === "abc123"
              ? [{ id: 9, name: "checks", head_sha: "abc123", status: "completed", conclusion: "failure" }]
              : [],
          getActionJobLogs: async () => "##[error]boom tail",
        });
        let prompted = false;
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams([{ tool: "jumi_no_changes", args: { reason: "nothing to do" } }]),
              onWorkerPrompt: () => {
                prompted = true;
              },
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
                return {
                  branch: "feature",
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        // Fail-closed: the blind session never runs, so no silent no-changes
        // settlement and no red-CI rerun/stuck either; the lease expires for
        // a retry instead of publishing a terminal result.
        expect(prompted).toBe(false);
        const row = await store.get(1);
        expect(row?.state).toBe("leased");
        expect(row?.state).not.toBe("succeeded");
        expect(row?.state).not.toBe("skipped");
        const stickies = [...api.callsTo("createIssueComment"), ...api.callsTo("updateIssueComment")]
          .map((call) => String(call.args[call.args.length - 1] ?? ""))
          .join("\n");
        expect(stickies).not.toContain("No changes");
        expect(api.callsTo("rerunActionJob")).toHaveLength(0);
      }
    );
  });

  test("pi follow-up edit made in response to the comment is pushed", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(
          makeIssueJob({
            mode: "follow-up",
            prNumber: 19,
            headSha: "abc123",
            trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix foo-bar-971" },
          })
        );
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open",
            html_url: "https://gitea.example/kirmanak/demo/pulls/19",
            user: { login: "alice" },
            head: { ref: "feature", sha: "abc123", repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
          listIssueComments: async () => [
            {
              id: 101,
              body: "please fix foo-bar-971",
              user: { login: "alice" },
              created_at: "",
              updated_at: "",
            },
          ],
          listPullReviews: async () => [],
          listPullReviewComments: async () => [
            {
              id: 202,
              body: "inline nit baz-qux-472 on app.txt",
              user: { login: "alice" },
              created_at: "",
              updated_at: "",
              path: "app.txt",
              commit_id: "abc123",
            },
          ],
          getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
          listCommitStatuses: async () => [],
          listCheckRuns: async () => [],
          listActionJobs: async () => [],
        });
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams([
                { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                { tool: "jumi_set_pr_body", args: { markdown: "addressed review feedback" } },
                { tool: "jumi_set_handoff", args: { notes: "fixed app.txt" } },
              ]),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
                return {
                  branch: "feature",
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        const row = await store.get(1);
        expect(row?.harnessMode).toBe("pi");
        expect(row?.piOutcome).toBe("ok");
        const pushed = Bun.spawnSync(["git", "log", "--oneline", "feature"], { cwd: bare!, stdout: "pipe" });
        expect(String(pushed.stdout)).toContain("Fix the thing");
        const content = Bun.spawnSync(["git", "show", "feature:app.txt"], { cwd: bare!, stdout: "pipe" });
        expect(String(content.stdout)).toContain("fixed");
      }
    );
  });

  test("pi follow-up never commits the parent-written JUMI_FEEDBACK.md", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const before = String(
          Bun.spawnSync(["git", "rev-parse", "feature"], { cwd: bare!, stdout: "pipe" }).stdout ?? ""
        ).trim();
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(
          makeIssueJob({
            mode: "follow-up",
            prNumber: 19,
            headSha: "abc123",
            trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix foo-bar-971" },
          })
        );
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open",
            html_url: "https://gitea.example/kirmanak/demo/pulls/19",
            user: { login: "alice" },
            head: { ref: "feature", sha: "abc123", repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
          listIssueComments: async () => [
            {
              id: 101,
              body: "please fix foo-bar-971",
              user: { login: "alice" },
              created_at: "",
              updated_at: "",
            },
          ],
          listPullReviews: async () => [],
          listPullReviewComments: async () => [
            {
              id: 202,
              body: "inline nit baz-qux-472 on app.txt",
              user: { login: "alice" },
              created_at: "",
              updated_at: "",
              path: "app.txt",
              commit_id: "abc123",
            },
          ],
          getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
          listCommitStatuses: async () => [],
          listCheckRuns: async () => [],
          listActionJobs: async () => [],
        });
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        // The session fixes app.txt; the parent-written JUMI_FEEDBACK.md sits
        // next to it in the same worktree and must not ride along.
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams([
                { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                { tool: "jumi_set_pr_body", args: { markdown: "addressed review feedback" } },
                { tool: "jumi_set_handoff", args: { notes: "fixed app.txt" } },
              ]),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
                return {
                  branch: "feature",
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        const files = String(
          Bun.spawnSync(["git", "ls-tree", "-r", "--name-only", "feature"], {
            cwd: bare!,
            stdout: "pipe",
          }).stdout ?? ""
        )
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        expect(files).toContain("app.txt");
        expect(files).not.toContain("JUMI_FEEDBACK.md");
        const afterEdit = String(
          Bun.spawnSync(["git", "rev-parse", "feature"], { cwd: bare!, stdout: "pipe" }).stdout ?? ""
        ).trim();
        expect(afterEdit).not.toBe(before);

        // A session that makes no edit and forgets jumi_no_changes must not
        // produce a feedback-only commit from JUMI_FEEDBACK.md alone.
        const store2 = new MemoryReviewJobStore();
        await store2.enqueueIssue(
          makeIssueJob({
            mode: "follow-up",
            prNumber: 19,
            headSha: "abc123",
            trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix foo-bar-971" },
          })
        );
        const tick2 = await processWorkerTick(
          store2,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams([
                { tool: "jumi_set_pr_body", args: { markdown: "nothing to do" } },
                { tool: "jumi_set_handoff", args: { notes: "no edit" } },
              ]),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
                git(workdir, ["fetch", "-q", "origin", "feature"]);
                git(workdir, ["reset", "-q", "--hard", "origin/feature"]);
                return {
                  branch: "feature",
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick2).toBe("processed");
        const afterNoop = String(
          Bun.spawnSync(["git", "rev-parse", "feature"], { cwd: bare!, stdout: "pipe" }).stdout ?? ""
        ).trim();
        expect(afterNoop).toBe(afterEdit);
        const files2 = String(
          Bun.spawnSync(["git", "ls-tree", "-r", "--name-only", "feature"], {
            cwd: bare!,
            stdout: "pipe",
          }).stdout ?? ""
        )
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        expect(files2).not.toContain("JUMI_FEEDBACK.md");
      }
    );
  });

  test("private repo refuses without a session call and without legacy spawn", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-home-", "jumi-pi-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(makeIssueJob());
      let sessions = 0;
      let legacyRan = 0;
      const legacyStub = async (): Promise<never> => {
        legacyRan++;
        throw new Error("must not spawn legacy on pi");
      };
      const api = makeIssueApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: true,
        }),
      });
      const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
      const tick = await processWorkerTick(
        store,
        config,
        api as unknown as IssueApi,
        "worker-1",
        {
          implement: legacyStub as never,
          piDeployment: piDeployment(),
          piSeams: {
            sandboxAvailable: true,
            sessionDepsFor: async () => {
              sessions++;
              const { runtime, model } = await makeLoopback([]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
            },
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(sessions).toBe(0);
      expect(legacyRan).toBe(0);
      const row = await store.get(1);
      expect(row?.state).toBe("skipped");
      expect(row?.harnessMode).toBe("pi");
      expect(row?.piOutcome).toBe("denied");
      expect(api.callsTo("createPullRequest")).toHaveLength(0);
    });
  });
});

describe("pi private opt-in routing", () => {
  function mixedCatalog(): PiProfileCatalog {
    return {
      ...goCatalog(),
      "pi-sol-private": {
        provider: PI_SOL_PROVIDER,
        model: PI_SOL_MODEL,
        effort: PI_SOL_EFFORT,
        endpoint: "https://api.openai.com/v1",
        fundingPool: "chatgpt-plan-pool",
        payer: "chatgpt-plan",
        credentialRef: "env:EXAMPLE_CHATGPT_OSS_CREDENTIAL",
        scopes: ["public", "private"],
      },
    };
  }

  function mixedDeployment() {
    return { mode: "pi" as const, catalog: mixedCatalog(), allowlist: ["pi-go-spark", "pi-sol-private"] };
  }

  test("private admission follows the handoff check per route", () => {
    const catalog = mixedCatalog();
    const allowlist = ["pi-go-spark", "pi-sol-private"];
    expect(piChainAdmitsPrivateScope(["pi-go-spark"], catalog, allowlist)).toBe(false);
    expect(piChainAdmitsPrivateScope(["pi-sol-private"], catalog, allowlist)).toBe(true);
    expect(piChainAdmitsPrivateScope(["pi-go-spark", "pi-sol-private"], catalog, allowlist)).toBe(true);
    expect(piChainAdmitsPrivateScope([], catalog, allowlist)).toBe(false);
  });

  test("review on a private repo skips the Contributor route and runs on Sol", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-work-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      const called: string[] = [];
      const api = makeReviewApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: true,
        }),
        getPRFiles: async () => [makeFile()],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
      });
      const config = makeConfig({ workdir: workdir!, home: workdir!, harnessMode: "pi" });
      const tick = await processEngineTick(
        store,
        config,
        api as unknown as ReviewApi,
        "engine-1",
        {
          engine: async () => {
            throw new Error("must not spawn legacy on pi");
          },
          openCodeRunner: async () => {
            throw new Error("must not spawn legacy on pi");
          },
          piDeployment: mixedDeployment(),
          piSeams: {
            sandboxAvailable: true,
            sessionDepsFor: async (route) => {
              called.push(route.name);
              const { runtime, model } = await makeLoopback([
                {
                  tool: "jumi_add_finding",
                  args: { path: "src/demo.ts", line: 1, severity: "suggestion", title: "t", body: "b" },
                },
                { tool: "jumi_set_verdict", args: { state: "success" } },
              ]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
            },
            workdirForReview: checkout,
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(called).toEqual(["pi-sol-private"]);
      const row = await store.get(1);
      expect(row?.state).toBe("succeeded");
      expect(row?.harnessMode).toBe("pi");
      expect(row?.piProfile).toBe("pi-sol-private");
      expect(row?.piOutcome).toBe("ok");
      expect(api.callsTo("createPullReview").length).toBeGreaterThan(0);
    });
  });

  test("review on a public repo still runs on the first route", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-work-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      const called: string[] = [];
      const api = makeReviewApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: false,
        }),
        getPRFiles: async () => [makeFile()],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
      });
      const config = makeConfig({ workdir: workdir!, home: workdir!, harnessMode: "pi" });
      const tick = await processEngineTick(
        store,
        config,
        api as unknown as ReviewApi,
        "engine-1",
        {
          engine: async () => {
            throw new Error("must not spawn legacy on pi");
          },
          openCodeRunner: async () => {
            throw new Error("must not spawn legacy on pi");
          },
          piDeployment: mixedDeployment(),
          piSeams: {
            sandboxAvailable: true,
            sessionDepsFor: async (route) => {
              called.push(route.name);
              const { runtime, model } = await makeLoopback([
                {
                  tool: "jumi_add_finding",
                  args: { path: "src/demo.ts", line: 1, severity: "suggestion", title: "t", body: "b" },
                },
                { tool: "jumi_set_verdict", args: { state: "success" } },
              ]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
            },
            workdirForReview: checkout,
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(called).toEqual(["pi-go-spark"]);
      const row = await store.get(1);
      expect(row?.state).toBe("succeeded");
      expect(row?.piProfile).toBe("pi-go-spark");
      expect(row?.piOutcome).toBe("ok");
    });
  });

  test("review with unreadable visibility counts as private and runs on Sol", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-work-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      const called: string[] = [];
      const api = makeReviewApi({
        getRepo: async () => {
          throw new Error("forge down");
        },
        getPRFiles: async () => [makeFile()],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
      });
      const config = makeConfig({ workdir: workdir!, home: workdir!, harnessMode: "pi" });
      const tick = await processEngineTick(
        store,
        config,
        api as unknown as ReviewApi,
        "engine-1",
        {
          engine: async () => {
            throw new Error("must not spawn legacy on pi");
          },
          openCodeRunner: async () => {
            throw new Error("must not spawn legacy on pi");
          },
          piDeployment: mixedDeployment(),
          piSeams: {
            sandboxAvailable: true,
            sessionDepsFor: async (route) => {
              called.push(route.name);
              const { runtime, model } = await makeLoopback([
                {
                  tool: "jumi_add_finding",
                  args: { path: "src/demo.ts", line: 1, severity: "suggestion", title: "t", body: "b" },
                },
                { tool: "jumi_set_verdict", args: { state: "success" } },
              ]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
            },
            workdirForReview: checkout,
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(called).toEqual(["pi-sol-private"]);
      const row = await store.get(1);
      expect(row?.state).toBe("succeeded");
      expect(row?.piProfile).toBe("pi-sol-private");
      expect(row?.piOutcome).toBe("ok");
    });
  });

  test("worker on a private repo skips the Contributor route and runs on Sol", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        const called: string[] = [];
        let legacyRan = 0;
        const legacyStub = async (): Promise<never> => {
          legacyRan++;
          throw new Error("must not spawn legacy on pi");
        };
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: true,
          }),
        });
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            implement: legacyStub as never,
            followUp: legacyStub as never,
            conflict: legacyStub as never,
            piDeployment: mixedDeployment(),
            piSeams: {
              sandboxAvailable: true,
              sessionDepsFor: async (route) => {
                called.push(route.name);
                const { runtime, model } = await makeLoopback([
                  { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                  { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
                  { tool: "jumi_set_handoff", args: { notes: "edited app.txt" } },
                ]);
                return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
              },
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                const branch = "jumi/issue-12-fix-the-thing";
                git(workdir, ["checkout", "-qb", branch, "origin/main"]);
                return {
                  branch,
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(called).toEqual(["pi-sol-private"]);
        expect(legacyRan).toBe(0);
        const row = await store.get(1);
        expect(row?.state).toBe("succeeded");
        expect(row?.harnessMode).toBe("pi");
        expect(row?.piProfile).toBe("pi-sol-private");
        expect(row?.piOutcome).toBe("ok");
        expect(api.callsTo("createPullRequest")).toHaveLength(1);
      }
    );
  });

  test("worker on a public repo still runs on the first route", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        const called: string[] = [];
        let legacyRan = 0;
        const legacyStub = async (): Promise<never> => {
          legacyRan++;
          throw new Error("must not spawn legacy on pi");
        };
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
        });
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            implement: legacyStub as never,
            followUp: legacyStub as never,
            conflict: legacyStub as never,
            piDeployment: mixedDeployment(),
            piSeams: {
              sandboxAvailable: true,
              sessionDepsFor: async (route) => {
                called.push(route.name);
                const { runtime, model } = await makeLoopback([
                  { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                  { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
                  { tool: "jumi_set_handoff", args: { notes: "edited app.txt" } },
                ]);
                return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
              },
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                const branch = "jumi/issue-12-fix-the-thing";
                git(workdir, ["checkout", "-qb", branch, "origin/main"]);
                return {
                  branch,
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(called).toEqual(["pi-go-spark"]);
        expect(legacyRan).toBe(0);
        const row = await store.get(1);
        expect(row?.state).toBe("succeeded");
        expect(row?.piProfile).toBe("pi-go-spark");
        expect(row?.piOutcome).toBe("ok");
      }
    );
  });

  test("worker with unreadable visibility and no private-capable route is refused", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-home-", "jumi-pi-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(makeIssueJob());
      let sessions = 0;
      let legacyRan = 0;
      const legacyStub = async (): Promise<never> => {
        legacyRan++;
        throw new Error("must not spawn legacy on pi");
      };
      const api = makeIssueApi({
        getRepo: async () => {
          throw new Error("forge down");
        },
      });
      const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
      const tick = await processWorkerTick(
        store,
        config,
        api as unknown as IssueApi,
        "worker-1",
        {
          implement: legacyStub as never,
          piDeployment: piDeployment(),
          piSeams: {
            sandboxAvailable: true,
            sessionDepsFor: async () => {
              sessions++;
              const { runtime, model } = await makeLoopback([]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
            },
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(sessions).toBe(0);
      expect(legacyRan).toBe(0);
      const row = await store.get(1);
      expect(row?.state).toBe("skipped");
      expect(row?.harnessMode).toBe("pi");
      expect(row?.piProfile).toBe("pi-go-spark");
      expect(row?.piOutcome).toBe("denied");
      expect(row?.error).toContain("unreadable");
    });
  });
});

describe("pi harness fence", () => {
  test("a never-attempted row is leased and run in pi mode for review and worker rows", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-home-", "jumi-pi-work-"], async (home, work) => {
      const checkout = join(work!, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const reviewStore = new MemoryReviewJobStore();
      await reviewStore.enqueue(makeJob());
      const api = makeReviewApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: false,
        }),
        getPRFiles: async () => [makeFile()],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
      });
      const reviewTick = await processEngineTick(
        reviewStore,
        makeConfig({ workdir: work!, home: home!, harnessMode: "pi" }),
        api as unknown as ReviewApi,
        "engine-1",
        {
          piDeployment: piDeployment(),
          piSeams: {
            ...loopbackSeams([
              {
                tool: "jumi_add_finding",
                args: { path: "src/demo.ts", line: 1, severity: "suggestion", title: "t", body: "b" },
              },
              { tool: "jumi_set_verdict", args: { state: "success" } },
            ]),
            workdirForReview: checkout,
          },
        },
        () => undefined
      );
      expect(reviewTick).toBe("processed");
      const reviewRow = await reviewStore.get(1);
      expect(reviewRow?.state).toBe("succeeded");
      expect(reviewRow?.harnessMode).toBe("pi");

      const workerStore = new MemoryReviewJobStore();
      await workerStore.enqueueIssue(makeIssueJob());
      const workerApi = makeIssueApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: true,
        }),
      });
      const workerTick = await processWorkerTick(
        workerStore,
        makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" }),
        workerApi as unknown as IssueApi,
        "worker-1",
        { piDeployment: piDeployment(), piSeams: { sandboxAvailable: true } },
        () => undefined
      );
      expect(workerTick).toBe("processed");
      const workerRow = await workerStore.get(1);
      expect(workerRow?.harnessMode).toBe("pi");
    });
  });

  test("a pi-stamped row runs fresh under a legacy process instead of looping", async () => {
    await withTempDirs(["jumi-pi-home-", "jumi-pi-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(makeIssueJob());
      const leased = await store.lease("probe", 60_000, undefined, ["implement", "follow-up", "conflict"]);
      expect(leased?.kind).toBe("implement");
      await store.saveResult(leased!.id, "probe", {
        kind: "error",
        error: "pi refused: o/r is private",
        harnessMode: "pi",
      });
      // Simulate the requeued row: queued with the other mode's stamp.
      const stamped = store.rows[0]!;
      stamped.state = "queued";
      stamped.leasedBy = null;
      stamped.leasedUntil = null;
      expect(stamped.harnessMode).toBe("pi");
      let legacyRan = 0;
      const api = makeIssueApi();
      const tick = await processWorkerTick(
        store,
        makeWorkerConfig({ workdir: work!, home: home! }),
        api as unknown as IssueApi,
        "worker-1",
        {
          implement: (async () => {
            legacyRan++;
            return { status: "no-changes" };
          }) as never,
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(legacyRan).toBe(1);
    });
  });
});

describe("pi one-shot job", () => {
  test("bun run src/job.ts runs a review row end to end in pi mode", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-home-", "jumi-pi-work-"], async (home, work) => {
      const checkout = join(work!, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      const api = makeReviewApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: false,
        }),
        getPRFiles: async () => [makeFile()],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
      });
      const engineConfig = makeConfig({
        workdir: work!,
        home: home!,
        harnessMode: "pi",
        opencodeWellKnownUrl: "disabled",
      });
      const workerConfig = makeWorkerConfig({
        workdir: work!,
        home: home!,
        harnessMode: "pi",
        opencodeWellKnownUrl: "disabled",
      });
      const result = await runOneShotJob({
        store,
        jobId: 1,
        engineConfig,
        workerConfig,
        api: api as unknown as ReviewApi & IssueApi,
        logger: () => undefined,
        engineExtras: {
          engine: async () => {
            throw new Error("must not spawn legacy on pi");
          },
          piDeployment: piDeployment(),
          piSeams: {
            ...loopbackSeams([
              {
                tool: "jumi_add_finding",
                args: { path: "src/demo.ts", line: 1, severity: "suggestion", title: "t", body: "b" },
              },
              { tool: "jumi_set_verdict", args: { state: "success" } },
            ]),
            workdirForReview: checkout,
          },
        },
      });
      expect(result.exitCode).toBe(0);
      const row = await store.get(1);
      expect(row?.state).toBe("succeeded");
      expect(row?.harnessMode).toBe("pi");
      expect(row?.piProfile).toBe("pi-go-spark");
    });
  });
});

describe("pi go loopback endpoint", () => {
  test("quota, auth, entitlement, and ok classify without touching a vendor", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url);
        if (url.pathname.startsWith("/quota")) {
          return new Response("rate limited", { status: 429, headers: { "retry-after": "7" } });
        }
        if (url.pathname.startsWith("/auth")) {
          return new Response("bad key", { status: 401 });
        }
        if (url.pathname.startsWith("/entitlement")) {
          return new Response("OpenCode Go subscription required.", { status: 403 });
        }
        return Response.json({ usage: { prompt_tokens: 3, completion_tokens: 4 } });
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const session = "ses_0123456789abcdef0123456789abcdef";
      const quota = await postPiGoChatCompletion({
        baseUrl: `${base}/quota`,
        apiKey: "k",
        sessionId: session,
        fetchImpl: fetch,
      });
      expect(quota.kind).toBe("quota");
      expect(quota.quota?.retryAfterMs).toBe(7_000);
      const auth = await postPiGoChatCompletion({
        baseUrl: `${base}/auth`,
        apiKey: "k",
        sessionId: session,
        fetchImpl: fetch,
      });
      expect(auth.kind).toBe("auth-expired");
      const denied = await postPiGoChatCompletion({
        baseUrl: `${base}/entitlement`,
        apiKey: "k",
        sessionId: session,
        fetchImpl: fetch,
      });
      expect(denied.kind).toBe("denied");
      const ok = await postPiGoChatCompletion({
        baseUrl: `${base}/ok`,
        apiKey: "k",
        sessionId: session,
        fetchImpl: fetch,
      });
      expect(ok.kind).toBe("ok");
      expect(ok.usage).toEqual({ inputTokens: 3, outputTokens: 4 });
      const missing = await postPiGoChatCompletion({
        baseUrl: `${base}/ok`,
        apiKey: undefined,
        sessionId: session,
        fetchImpl: fetch,
      });
      expect(missing.kind).toBe("auth-expired");
    } finally {
      server.stop(true);
    }
  });

  test("the deployment loader stays legacy without pi env", () => {
    const deployment = loadPiDeployment({});
    expect(deployment.mode).toBe("legacy");
    expect(deployment.catalog).toEqual({});
    expect(deployment.allowlist).toEqual([]);
  });

  test("runPiReviewJob refuses a private repo with zero session calls", async () => {
    let sessions = 0;
    const api = makeReviewApi({
      getRepo: async () => ({
        name: "demo",
        full_name: "o/r",
        html_url: "https://gitea.example/o/r",
        clone_url: "https://gitea.example/o/r.git",
        default_branch: "main",
        owner: { login: "o" },
        private: true,
      }),
    });
    await withTempDirs(["jumi-pi-review-"], async (dir) => {
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: "headsha",
        config: { workdir: dir!, home: dir!, giteaUrl: "https://gitea.example", giteaToken: "t", botUsername: "jumi" },
        api: api as unknown as ReviewApi,
        logger: () => undefined,
        deployment: piDeployment(),
        persist: async () => undefined,
        seams: {
          sandboxAvailable: true,
          sessionDepsFor: async () => {
            sessions++;
            const { runtime, model } = await makeLoopback([]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        },
      });
      expect(result).toEqual({ status: "skipped", reason: expect.stringContaining("private") });
      expect(sessions).toBe(0);
    });
  });
});

describe("pi worker engine-scratch guard", () => {
  function bareBranchFiles(bare: string, branch: string): string[] {
    const proc = Bun.spawnSync(["git", "ls-tree", "-r", "--name-only", branch], {
      cwd: bare,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) return [];
    return String(proc.stdout)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  }

  function bareFileAt(bare: string, branch: string, path: string): string {
    const proc = Bun.spawnSync(["git", "show", `${branch}:${path}`], {
      cwd: bare,
      stdout: "pipe",
      stderr: "pipe",
    });
    return String(proc.stdout ?? "");
  }

  function bareHasRef(bare: string, branch: string): boolean {
    const proc = Bun.spawnSync(["git", "show-ref", "--verify", `refs/heads/${branch}`], {
      cwd: bare,
      stdout: "pipe",
      stderr: "pipe",
    });
    return proc.exitCode === 0;
  }

  for (const kind of ["implement", "follow-up"] as const) {
    test(`${kind} with scratch writes pushes the edit without any .jumi-tmp path`, async () => {
      restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      await withTempDirs(
        ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
        async (home, work, bare, seed) => {
          await seedBare(bare!, seed!);
          const store = new MemoryReviewJobStore();
          await store.enqueueIssue(
            kind === "implement"
              ? makeIssueJob()
              : makeIssueJob({
                  mode: "follow-up",
                  prNumber: 19,
                  headSha: "abc123",
                  trigger: {
                    event: "comment",
                    commentId: 101,
                    sender: "alice",
                    body: "please fix the typo in app.txt",
                  },
                })
          );
          const api = makeIssueApi({
            getRepo: async () => ({
              name: "demo",
              full_name: "kirmanak/demo",
              html_url: "https://gitea.example/kirmanak/demo",
              clone_url: "https://gitea.example/kirmanak/demo.git",
              default_branch: "main",
              owner: { login: "kirmanak" },
              private: false,
            }),
            ...(kind === "follow-up"
              ? {
                  getPR: async () => ({
                    number: 19,
                    title: "t",
                    body: "b",
                    state: "open",
                    html_url: "https://gitea.example/kirmanak/demo/pulls/19",
                    user: { login: "alice" },
                    head: {
                      ref: "feature",
                      sha: "abc123",
                      repo: { full_name: "kirmanak/demo", clone_url: "x" },
                    },
                    base: { ref: "main", sha: "basesha" },
                    merged: false,
                    created_at: "",
                    updated_at: "",
                  }),
                }
              : {}),
            ...(kind === "follow-up"
              ? {
                  listIssueComments: async () => [
                    {
                      id: 101,
                      body: "please fix the typo in app.txt",
                      user: { login: "alice" },
                      created_at: "",
                      updated_at: "",
                    },
                  ],
                }
              : {}),
          });
          const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
          const branch = kind === "implement" ? "jumi/issue-12-fix-the-thing" : "feature";
          const tick = await processWorkerTick(
            store,
            config,
            api as unknown as IssueApi,
            "worker-1",
            {
              piDeployment: piDeployment(),
              piSeams: {
                ...loopbackSeams([
                  { tool: "write", args: { path: ".jumi-tmp/scratch/leak.txt", content: "secret\n" } },
                  { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                  { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
                  { tool: "jumi_set_handoff", args: { notes: "edited app.txt" } },
                ]),
                prepareCheckout: async (workdir) => {
                  await rm(workdir, { recursive: true, force: true });
                  git(process.cwd(), ["clone", "-q", bare!, workdir]);
                  if (kind === "implement") {
                    git(workdir, ["checkout", "-qb", branch, "origin/main"]);
                  } else {
                    git(workdir, ["checkout", "-qB", branch, "origin/feature"]);
                  }
                  return {
                    branch,
                    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                    cleanup: async () => undefined,
                  };
                },
              },
            },
            () => undefined
          );
          expect(tick).toBe("processed");
          const row = await store.get(1);
          expect(row?.state).toBe("succeeded");
          const files = bareBranchFiles(bare!, branch);
          expect(files).toContain("app.txt");
          expect(files.every((file) => file !== ".jumi-tmp" && !file.startsWith(".jumi-tmp/"))).toBe(true);
          expect(bareFileAt(bare!, branch, "app.txt")).toContain("fixed");
        }
      );
    });
  }

  test("scratch-only session settles no-changes with no push", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
        });
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const branch = "jumi/issue-12-fix-the-thing";
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams([
                { tool: "write", args: { path: ".jumi-tmp/scratch/leak.txt", content: "secret\n" } },
                { tool: "jumi_skip", args: { reason: "nothing to change" } },
              ]),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                git(workdir, ["checkout", "-qb", branch, "origin/main"]);
                return {
                  branch,
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        const row = await store.get(1);
        expect(row?.state).toBe("skipped");
        expect(bareHasRef(bare!, branch)).toBe(false);
        expect(api.callsTo("createPullRequest")).toHaveLength(0);
      }
    );
  });

  test("a head that already tracks .jumi-tmp refuses to push", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        git(process.cwd(), ["init", "-q", seed!]);
        git(seed!, ["config", "user.email", "test@example.com"]);
        git(seed!, ["config", "user.name", "test"]);
        await writeFile(join(seed!, "app.txt"), "broken\n");
        await Bun.write(join(seed!, ".jumi-tmp", "tracked.txt"), "tracked scratch\n");
        git(seed!, ["add", "-A"]);
        git(seed!, ["commit", "-qm", "init with tracked scratch"]);
        git(seed!, ["branch", "-M", "main"]);
        git(process.cwd(), ["clone", "-q", "--bare", seed!, bare!]);
        const before = String(
          Bun.spawnSync(["git", "rev-parse", "main"], { cwd: bare!, stdout: "pipe" }).stdout ?? ""
        ).trim();
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
        });
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const branch = "jumi/issue-12-fix-the-thing";
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams([
                { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
                { tool: "jumi_set_handoff", args: { notes: "edited app.txt" } },
              ]),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                git(workdir, ["checkout", "-qb", branch, "origin/main"]);
                return {
                  branch,
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        const row = await store.get(1);
        expect(row?.state).toBe("skipped");
        const refusal = String((row as unknown as { resultReason?: unknown }).resultReason ?? row?.error ?? "");
        expect(refusal).toContain(".jumi-tmp");
        expect(bareHasRef(bare!, branch)).toBe(false);
        const after = String(
          Bun.spawnSync(["git", "rev-parse", "main"], { cwd: bare!, stdout: "pipe" }).stdout ?? ""
        ).trim();
        expect(after).toBe(before);
        expect(api.callsTo("createPullRequest")).toHaveLength(0);
      }
    );
  });
});

describe("pi transient retry decisions", () => {
  test("fresh transient 429 rides the infra ladder with the stamp and no hold", () => {
    const decision = decidePiTransientRetry(
      null,
      1_000,
      {
        kind: "provider-failure",
        message: "The inference request failed.",
        retryable: true,
        providerStatus: 429,
        retryAfterMs: 45_000,
      },
      "pi review failed: The inference request failed."
    );
    expect(decision.action).toBe("infra-throw");
    if (decision.action !== "infra-throw") throw new Error("expected infra-throw");
    expect(decision.error).toBeInstanceOf(PiInfraRetryError);
    expect(decision.error.infra).toBe(true);
    expect(decision.error.retryAfterMs).toBe(45_000);
    expect(decision.error.piAttempt).toBeUndefined();
  });

  test("infra exhaustion stays terminal, including for a 429: never a role hold", () => {
    // Eight consecutive infra retries exhaust the ladder.
    const exhausted = "infra-retry:8:1000";
    const bare429 = decidePiTransientRetry(
      exhausted,
      2_000,
      { kind: "provider-failure", message: "busy", retryable: true, providerStatus: 429 },
      "pi worker failed: busy"
    );
    expect(bare429.action).toBe("terminal");
    const terminal = decidePiTransientRetry(
      exhausted,
      2_000,
      { kind: "provider-failure", message: "boom", retryable: true, providerStatus: 503 },
      "pi worker failed: boom"
    );
    expect(terminal.action).toBe("terminal");
  });

  test("stated Retry-After raises the infra floor, capped at 60s", async () => {
    const { decideInfraRetry, INFRA_RETRY_AFTER_MAX_MS } = await import("../src/infra.ts");
    expect(INFRA_RETRY_AFTER_MAX_MS).toBe(60_000);
    expect(decideInfraRetry(null, 1_000, 45_000)).toMatchObject({ action: "requeue", backoffMs: 45_000 });
    expect(decideInfraRetry(null, 1_000, 600_000)).toMatchObject({ action: "requeue", backoffMs: 60_000 });
    expect(decideInfraRetry(null, 1_000)).toMatchObject({ action: "requeue", backoffMs: 2_000 });
  });
});
