import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { readFollowUpLatch } from "../src/followup.ts";
import { makeIssueApi, makeReviewApi } from "../src/forge_fake.ts";
import { encodeInfraMarker, INFRA_BUDGET_MS } from "../src/infra.ts";
import { piSessionToAdapterResult } from "../src/pi_jobs.ts";
import type { PiProfileCatalog, PiProfileDefinition } from "../src/pi_profiles.ts";
import { runPiReviewAttempt } from "../src/pi_review.ts";
import { createPiGoSessionDeps } from "../src/pi_runtime.ts";
import type { IssueApi, ReviewApi } from "../src/ports.ts";
import { PR_AUTHOR_CANNOT_PUSH } from "../src/review.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { ReviewVerdictStore } from "../src/review_verdict_store.ts";
import { processEngineTick, reclaimExpiredJobs } from "../src/server.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeConfig, makeFile, makeIssueJob, makeJob, makeWorkerConfig } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { startOrigin } from "./harness/git.ts";
import { withTempDirs } from "./harness/temp.ts";

const ZEN = "https://opencode.ai/inference/go";
const FLASH = "deepseek-v4.1-flash";
const EXACT = "Stream ended without finish_reason";

function flashDeployment(): { mode: "pi"; catalog: PiProfileCatalog; allowlist: string[] } {
  return {
    mode: "pi" as const,
    catalog: {
      "pi-go-flash": {
        provider: "opencode-go",
        model: FLASH,
        effort: "max",
        endpoint: ZEN,
        fundingPool: "go-pool",
        payer: "go-subscription",
        credentialRef: "env:OPENCODE_API_KEY",
        scopes: ["public"],
        sku: "standard",
      },
    },
    allowlist: ["pi-go-flash"],
  };
}

function chunk(delta: Record<string, unknown>, finish_reason: string | null): string {
  return JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 1234567890,
    model: FLASH,
    choices: [{ index: 0, delta, finish_reason }],
  });
}

function truncatedStream(text = "partial failed stream content"): string {
  return `data: ${chunk({ role: "assistant", content: text }, null)}\n\ndata: [DONE]\n\n`;
}

function toolTurn(callId: string, name: string, args: Record<string, unknown>): string {
  const argStr = JSON.stringify(args);
  return (
    `data: ${chunk({ role: "assistant", tool_calls: [{ index: 0, id: callId, type: "function", function: { name, arguments: argStr } }] }, null)}\n\n` +
    `data: ${chunk({}, "tool_calls")}\n\n` +
    `data: [DONE]\n\n`
  );
}

function textTurn(text: string): string {
  return (
    `data: ${chunk({ role: "assistant", content: text }, null)}\n\n` +
    `data: ${chunk({}, "stop")}\n\n` +
    `data: [DONE]\n\n`
  );
}

function installFetchQueue(payloads: string[]) {
  const queue = [...payloads];
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    let url = "";
    try {
      url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    } catch {
      return previous(input as string, init);
    }
    if (!url.includes("opencode.ai")) return previous(input as string, init);
    const payload = queue.shift() ?? textTurn("done");
    return new Response(payload, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return { restore: () => (globalThis.fetch = previous), remaining: () => queue.length };
}

let restoreEnv: (() => void) | undefined;
afterEach(() => {
  restoreEnv?.();
  restoreEnv = undefined;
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

function conflictGitEnv(): Record<string, string> {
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

async function seedConflictBare(bare: string, seed: string): Promise<void> {
  const env = conflictGitEnv();
  git(process.cwd(), ["init", "-q", seed], env);
  git(seed, ["config", "user.email", "test@example.com"], env);
  git(seed, ["config", "user.name", "test"], env);
  await writeFile(join(seed, "app.txt"), "common\n");
  git(seed, ["add", "-A"], env);
  git(seed, ["commit", "-qm", "init"], env);
  git(seed, ["branch", "-M", "main"], env);
  const base = gitOut(seed, ["rev-parse", "HEAD"], env);
  await writeFile(join(seed, "app.txt"), "main version\n");
  git(seed, ["commit", "-qam", "main change"], env);
  git(seed, ["checkout", "-qb", "feature", base], env);
  await writeFile(join(seed, "app.txt"), "feature version\n");
  git(seed, ["commit", "-qam", "feature change"], env);
  git(process.cwd(), ["clone", "-q", "--bare", seed, bare], env);
}

async function seedBare(bare: string, seed: string): Promise<void> {
  git(process.cwd(), ["init", "-q", seed]);
  git(seed, ["config", "user.email", "test@example.com"]);
  git(seed, ["config", "user.name", "test"]);
  await writeFile(join(seed, "app.txt"), "broken\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "init"]);
  git(seed, ["branch", "-M", "main"]);
  git(seed, ["checkout", "-qb", "feature"]);
  git(process.cwd(), ["clone", "-q", "--bare", seed, bare]);
}

function redCiApi() {
  return makeIssueApi({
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
}

type LoopStep =
  | { tool: string; args: Record<string, unknown> }
  | { text: string }
  | { providerError: { status?: number; errorMessage: string } };

async function makeLoopback(steps: LoopStep[]) {
  const queue = [...steps];
  let sticky: { status?: number; errorMessage: string } | null = null;
  const api = {
    streamSimple(
      model: never,
      _context: never,
      streamOptions?: { onResponse?: (r: unknown, m: unknown) => unknown; onErrorResponse?: (r: unknown) => unknown }
    ) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        const next: LoopStep | { text: string } =
          queue.shift() ?? (sticky ? { providerError: sticky } : { text: "done" });
        if ("providerError" in next) {
          sticky = next.providerError;
          const status = next.providerError.status ?? 200;
          const headers = new Headers({});
          try {
            await streamOptions?.onErrorResponse?.({ status, headers });
          } catch {}
          try {
            await streamOptions?.onResponse?.({ status, headers }, model);
          } catch {}
          const msg = {
            role: "assistant",
            content: [{ type: "text", text: next.providerError.errorMessage }],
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
            errorMessage: next.providerError.errorMessage,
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
          content: [{ type: "toolCall", id: `call-${Math.random()}`, name: next.tool, arguments: next.args }],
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
      return (this as unknown as { streamSimple: (m: never, c: never) => never }).streamSimple(model, context);
    },
  };
  const provider = createProvider({
    id: "jumi-stream-retry-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-stream-retry-loopback",
        baseUrl: "http://127.0.0.1/loopback",
        input: [],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 16000,
        maxTokens: 1000,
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
  const model = runtime.getModel("jumi-stream-retry-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const };
}

function twoRouteDeployment(): { mode: "pi"; catalog: PiProfileCatalog; allowlist: string[] } {
  const def = (provider: string, model: string, pool: string): PiProfileDefinition => ({
    provider,
    model,
    endpoint: ZEN,
    fundingPool: pool,
    payer: `payer-${pool}`,
    credentialRef: `env:FICTIONAL_${pool.toUpperCase()}`,
    scopes: ["public"],
  });
  return {
    mode: "pi" as const,
    catalog: {
      "route-a": def("alpha", "m1", "pool-a"),
      "route-b": def("beta", "m2", "pool-b"),
    },
    allowlist: ["route-a", "route-b"],
  };
}

function stagedInputsApi() {
  return makeIssueApi({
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
      body: "Maintained intro\n\n<!-- jumi-pr-body:start -->\nPARENT_PR_BODY_SEED\n<!-- jumi-pr-body:end -->",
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
      { id: 101, body: "PARENT_FEEDBACK_COMMENT", user: { login: "alice" }, created_at: "", updated_at: "" },
    ],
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
    getActionJobLogs: async () => "##[error]PARENT_CI_LOG_TAIL",
  });
}

async function seedForkOrigin(root: string): Promise<{ base: string; head: string; origin: string; stop: () => void }> {
  const src = join(root, "src");
  await mkdir(src, { recursive: true });
  git(src, ["init", "-q", "-b", "main"]);
  git(src, ["config", "user.email", "test@example.com"]);
  git(src, ["config", "user.name", "test"]);
  await writeFile(join(src, "app.txt"), "base\n");
  git(src, ["add", "-A"]);
  git(src, ["commit", "-qm", "base"]);
  const base = gitOut(src, ["rev-parse", "HEAD"]);
  git(src, ["checkout", "-qb", "feature"]);
  await writeFile(join(src, "app.txt"), "head\n");
  git(src, ["commit", "-qam", "head"]);
  const head = gitOut(src, ["rev-parse", "HEAD"]);
  const originRoot = join(root, "origin");
  const baseBare = join(originRoot, "personal", "housing_app.git");
  await mkdir(join(originRoot, "personal"), { recursive: true });
  git(join(originRoot, "personal"), ["clone", "-q", "--bare", src, baseBare]);
  git(baseBare, ["update-ref", "refs/heads/main", base]);
  git(baseBare, ["update-ref", "-d", "refs/heads/feature"]);
  git(baseBare, ["update-server-info"]);
  const forkBare = join(originRoot, "alice", "housing_app.git");
  await mkdir(join(originRoot, "alice"), { recursive: true });
  git(join(originRoot, "alice"), ["clone", "-q", "--bare", src, forkBare]);
  git(forkBare, ["update-ref", "refs/heads/main", base]);
  git(forkBare, ["update-ref", "refs/heads/feature", head]);
  git(forkBare, ["update-server-info"]);
  const server = startOrigin(originRoot);
  return { base, head, origin: `http://127.0.0.1:${server.port}`, stop: () => server.stop() };
}

function workerFollowUpApi(headSha = "abc123") {
  return makeIssueApi({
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
      head: { ref: "feature", sha: headSha, repo: { full_name: "kirmanak/demo", clone_url: "x" } },
      base: { ref: "main", sha: "basesha" },
      merged: false,
      created_at: "",
      updated_at: "",
    }),
    listIssueComments: async () => [
      { id: 101, body: "please fix", user: { login: "alice" }, created_at: "", updated_at: "" },
    ],
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
    getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
    listCommitStatuses: async () => [{ id: 1, context: "checks", status: "failure" }],
    listCheckRuns: async () => [],
    listActionJobs: async () => [],
  });
}

function routeSteps(route: "route-a" | "route-b"): LoopStep[] {
  if (route === "route-a") {
    return [
      { tool: "write", args: { path: "partial-a.txt", content: "ROUTE_A_PARTIAL\n" } },
      { tool: "jumi_set_pr_body", args: { markdown: "ABANDONED_ROUTE_A_BODY" } },
      { tool: "jumi_set_handoff", args: { notes: "route-a partial" } },
      { providerError: { status: 200, errorMessage: EXACT } },
    ];
  }
  return [
    { tool: "write", args: { path: "app.txt", content: "fixed\n" } },
    { tool: "jumi_set_pr_body", args: { markdown: "CLEAN_ROUTE_B_BODY" } },
    { tool: "jumi_set_handoff", args: { notes: "route-b clean" } },
  ];
}

function prepareClone(bare: string, branch = "feature") {
  return async (workdir: string) => {
    await rm(workdir, { recursive: true, force: true });
    git(process.cwd(), ["clone", "-q", bare, workdir]);
    git(workdir, ["checkout", "-qB", branch, `origin/${branch}`]);
    return {
      branch,
      env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
      cleanup: async () => undefined,
    };
  };
}

describe("pi 2xx finish_reason stream stop", () => {
  test("pinned Go Flash Chat Completions adapter yields the exact diagnostic and retry class", async () => {
    restoreEnv = withEnv({ OPENCODE_API_KEY: "probe-loopback-key", JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-flash-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const fetchQueue = installFetchQueue([truncatedStream()]);
      try {
        const deps = await createPiGoSessionDeps({
          env: { OPENCODE_API_KEY: "probe-loopback-key" },
          modelId: FLASH,
        });
        const store = new ReviewVerdictStore({
          changedFiles: [{ filename: "src/demo.ts", patch: "@@ -1 +1 @@\n-old\n+new" }],
        });
        const logs: string[] = [];
        const attempt = await runPiReviewAttempt({
          workdir: checkout,
          prompt: "review",
          store,
          modelRuntime: deps.modelRuntime,
          model: deps.model,
          logger: (line) => logs.push(String(line)),
          routeName: "pi-go-flash",
          thinkingLevel: "max",
          timeoutMs: 15_000,
        });
        expect(attempt.status).toBe("incomplete");
        expect(attempt.provider.stopReason).toBe("error");
        expect(attempt.provider.errorMessage).toBe(EXACT);
        expect(attempt.provider.status).toBe(200);
        const adapted = piSessionToAdapterResult("incomplete", attempt.reason, "x", attempt.provider);
        expect(adapted.kind).toBe("provider-failure");
        if (adapted.kind !== "provider-failure") throw new Error("expected provider-failure");
        expect(adapted.retryable).toBe(true);
        expect(adapted.providerStatus).toBe(200);
        expect(adapted.message).toContain(EXACT);
        expect(adapted.message).toContain("200");
        expect(store.hasVerdict()).toBe(false);
        expect(logs.some((line) => line.includes("providerStatus=200") && line.includes(EXACT))).toBe(true);
        expect(fetchQueue.remaining()).toBe(0);
      } finally {
        fetchQueue.restore();
      }
    });
  });

  test("singleton review waits with advancing marker then publishes only the clean retry once", async () => {
    restoreEnv = withEnv({ OPENCODE_API_KEY: "probe-loopback-key", JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-flash-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const fetchQueue = installFetchQueue([
        truncatedStream("FAILED_STREAM_PARTIAL"),
        truncatedStream("FAILED_STREAM_PARTIAL_2"),
        toolTurn("call-1", "jumi_set_verdict", { state: "success" }),
        textTurn("clean review complete"),
      ]);
      try {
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
        const config = makeConfig({ workdir: workdir!, home: workdir!, harnessMode: "pi" });
        const lines: string[] = [];
        const extras = {
          piDeployment: flashDeployment(),
          piSeams: { sandboxAvailable: true, workdirForReview: checkout },
        };
        const first = await processEngineTick(store, config, api as unknown as ReviewApi, "engine-1", extras, (line) =>
          lines.push(String(line))
        );
        expect(first).toBe("processed");
        let row = await store.get(1);
        expect(row?.state).toBe("queued");
        expect(row?.error ?? "").toMatch(/^infra-retry:1:/);
        expect(row?.error ?? "").not.toContain("quota-wait:");
        expect(row?.resultMarkdown).toBeNull();
        expect(row?.resultReason).toBeNull();
        expect(row?.attempt).toBe(0);
        expect(row?.harnessMode).toBe("pi");
        expect(row?.piProfile).toBe("pi-go-flash");
        expect(row?.piOutcome).toBe("provider-failure");
        expect(row?.leasedUntil ?? 0).toBeGreaterThan(Date.now());
        const firstFailureAt = Number((row?.error ?? "").split(":")[2]);
        expect(lines.some((line) => line.includes("infra-retry") && line.includes("kirmanak/demo#7:headsha"))).toBe(
          true
        );
        expect(lines.some((line) => line.includes(EXACT) && line.includes("200"))).toBe(true);
        expect(api.callsTo("createPullReview")).toHaveLength(0);
        expect(api.callsTo("createIssueComment")).toHaveLength(0);
        expect(
          api.callsTo("createCommitStatus").every((call) => (call.args[3] as { state?: string }).state !== "failure")
        ).toBe(true);
        expect(JSON.stringify(api.calls)).not.toContain("FAILED_STREAM_PARTIAL");

        store.rows[0]!.leasedUntil = Date.now() - 1;
        const second = await processEngineTick(store, config, api as unknown as ReviewApi, "engine-1", extras, (line) =>
          lines.push(String(line))
        );
        expect(second).toBe("processed");
        row = await store.get(1);
        expect(row?.state).toBe("queued");
        expect(row?.error ?? "").toMatch(/^infra-retry:2:/);
        expect(Number((row?.error ?? "").split(":")[2])).toBe(firstFailureAt);
        expect(row?.resultMarkdown).toBeNull();
        expect(row?.resultReason).toBeNull();
        expect(api.callsTo("createPullReview")).toHaveLength(0);
        expect(api.callsTo("createIssueComment")).toHaveLength(0);

        store.rows[0]!.leasedUntil = Date.now() - 1;
        const third = await processEngineTick(store, config, api as unknown as ReviewApi, "engine-1", extras, (line) =>
          lines.push(String(line))
        );
        expect(third).toBe("processed");
        row = await store.get(1);
        expect(row?.state).toBe("succeeded");
        expect(row?.resultMarkdown).toContain("jumi-check:");
        expect(row?.harnessMode).toBe("pi");
        expect(row?.piProfile).toBe("pi-go-flash");
        expect(row?.piOutcome).toBe("ok");
        const reviews = [...api.callsTo("createPullReview"), ...api.callsTo("createIssueComment")];
        expect(reviews.length).toBeGreaterThan(0);
        expect(JSON.stringify(reviews)).not.toContain("FAILED_STREAM_PARTIAL");
      } finally {
        fetchQueue.restore();
      }
    });
  });

  test("same-repo red-CI follow-up retries the same row and pushes only the clean retry", async () => {
    restoreEnv = withEnv({ OPENCODE_API_KEY: "probe-loopback-key", JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const fetchQueue = installFetchQueue([
          truncatedStream("FAILED_WORKER_STREAM_PARTIAL"),
          toolTurn("call-1", "edit", {
            path: "app.txt",
            edits: [{ oldText: "broken", newText: "fixed" }],
          }),
          toolTurn("call-2", "jumi_set_pr_body", { markdown: "fixed the app for red CI" }),
          toolTurn("call-3", "jumi_set_handoff", { notes: "fixed app.txt" }),
          textTurn("clean worker complete"),
        ]);
        try {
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
          const lines: string[] = [];
          const extras = {
            piDeployment: flashDeployment(),
            piSeams: {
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
            },
          };
          const first = await processWorkerTick(store, config, api as unknown as IssueApi, "worker-1", extras, (line) =>
            lines.push(String(line))
          );
          expect(first).toBe("processed");
          let row = await store.get(1);
          expect(row?.state).toBe("queued");
          expect(row?.error ?? "").toMatch(/^infra-retry:1:/);
          expect(row?.resultReason).toBeNull();
          expect(row?.resultMarkdown).toBeNull();
          expect(row?.harnessMode).toBe("pi");
          expect(row?.piProfile).toBe("pi-go-flash");
          expect(row?.piOutcome).toBe("provider-failure");
          expect(row?.leasedUntil ?? 0).toBeGreaterThan(Date.now());
          expect(
            String(
              Bun.spawnSync(["git", "rev-list", "--count", "feature"], { cwd: bare!, stdout: "pipe" }).stdout
            ).trim()
          ).toBe("1");
          expect(api.callsTo("updatePullRequestBody")).toHaveLength(0);
          expect(
            lines.some((line) => line.includes("infra-retry") && line.includes("follow-up:kirmanak/demo#19:abc123"))
          ).toBe(true);
          expect(lines.some((line) => line.includes(EXACT) && line.includes("200"))).toBe(true);

          store.rows[0]!.leasedUntil = Date.now() - 1;
          const second = await processWorkerTick(
            store,
            config,
            api as unknown as IssueApi,
            "worker-1",
            extras,
            (line) => lines.push(String(line))
          );
          expect(second).toBe("processed");
          row = await store.get(1);
          expect(row?.state).toBe("succeeded");
          expect(row?.resultReason).toBeNull();
          expect(
            String(
              Bun.spawnSync(["git", "rev-list", "--count", "feature"], { cwd: bare!, stdout: "pipe" }).stdout
            ).trim()
          ).toBe("2");
          const pushed = String(
            Bun.spawnSync(["git", "log", "--oneline", "feature"], { cwd: bare!, stdout: "pipe" }).stdout
          );
          expect(pushed).toContain("Fix the thing");
          const bodies = api.callsTo("updatePullRequestBody");
          expect(bodies).toHaveLength(1);
          expect(String(bodies[0]!.args[3])).toContain("fixed the app for red CI");
          expect(JSON.stringify(api.calls)).not.toContain("FAILED_WORKER_STREAM_PARTIAL");
        } finally {
          fetchQueue.restore();
        }
      }
    );
  });

  test("two eligible routes isolate partial worker edits, results and provenance", async () => {
    restoreEnv = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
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
        const api = workerFollowUpApi();
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const seen: string[] = [];
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: twoRouteDeployment(),
            piSeams: {
              sandboxAvailable: true,
              sessionDepsFor: async (route) => {
                seen.push(route.name);
                return makeLoopback(routeSteps(route.name === "route-a" ? "route-a" : "route-b"));
              },
              prepareCheckout: prepareClone(bare!),
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(seen).toEqual(["route-a", "route-b"]);
        const row = await store.get(1);
        expect(row?.state).toBe("succeeded");
        expect(gitOut(bare!, ["rev-list", "--count", "feature"])).toBe("2");
        expect(gitOut(bare!, ["show", "feature:app.txt"])).toBe("fixed");
        const partial = Bun.spawnSync(["git", "cat-file", "-e", "feature:partial-a.txt"], {
          cwd: bare!,
          stdout: "pipe",
        });
        expect(partial.exitCode).not.toBe(0);
        const bodies = api.callsTo("updatePullRequestBody");
        expect(bodies).toHaveLength(1);
        const body = String(bodies[0]!.args[3]);
        expect(body).toContain("CLEAN_ROUTE_B_BODY");
        expect(body).not.toContain("ABANDONED_ROUTE_A_BODY");
        expect(JSON.stringify(api.calls)).not.toContain("ROUTE_A_PARTIAL");
        const head = gitOut(bare!, ["rev-parse", "feature"]);
        const provenance = await store.provenance.getByHead("gitea", "kirmanak", "demo", head);
        expect(provenance).toBeDefined();
        const contributorJson = JSON.stringify(provenance?.contributors ?? []);
        expect(contributorJson).toContain("m2");
        expect(contributorJson).not.toContain("m1");
      }
    );
  });

  test("unconfirmable clean handoff skips the in-place hop and recovers on a fresh checkout", async () => {
    restoreEnv = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-", "jumi-pi-seam-"],
      async (home, work, bare, seed, seam) => {
        await seedBare(bare!, seed!);
        await prepareClone(bare!)(seam!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(
          makeIssueJob({
            mode: "follow-up",
            prNumber: 19,
            headSha: "abc123",
            trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix" },
          })
        );
        const api = workerFollowUpApi();
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const seenFirst: string[] = [];
        const deployment = twoRouteDeployment();
        const seamsFor = (seen: string[]) => ({
          sandboxAvailable: true,
          sessionDepsFor: async (route: { name: string }) => {
            seen.push(route.name);
            return makeLoopback(routeSteps(route.name === "route-a" ? "route-a" : "route-b"));
          },
        });
        const first = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: deployment,
            piSeams: { ...seamsFor(seenFirst), workdirForWorker: seam! },
          },
          () => undefined
        );
        expect(first).toBe("processed");
        // Caller-owned seam worktree cannot be confirmed clean: skip the
        // in-place hop, keep the same row queued, and start no route-b work.
        expect(seenFirst).toEqual(["route-a"]);
        let row = await store.get(1);
        expect(row?.state).toBe("queued");
        expect(row?.error ?? "").toMatch(/^infra-retry:1:/);
        expect(row?.resultReason).toBeNull();
        expect(gitOut(bare!, ["rev-list", "--count", "feature"])).toBe("1");
        expect(api.callsTo("updatePullRequestBody")).toHaveLength(0);

        store.rows[0]!.leasedUntil = Date.now() - 1;
        const seenSecond: string[] = [];
        const second = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: deployment,
            piSeams: { ...seamsFor(seenSecond), prepareCheckout: prepareClone(bare!) },
          },
          () => undefined
        );
        expect(second).toBe("processed");
        // Fresh checkout: route-a's partial edit is reset before route-b.
        expect(seenSecond).toEqual(["route-a", "route-b"]);
        row = await store.get(1);
        expect(row?.state).toBe("succeeded");
        expect(gitOut(bare!, ["rev-list", "--count", "feature"])).toBe("2");
        expect(gitOut(bare!, ["show", "feature:app.txt"])).toBe("fixed");
        const partial = Bun.spawnSync(["git", "cat-file", "-e", "feature:partial-a.txt"], {
          cwd: bare!,
          stdout: "pipe",
        });
        expect(partial.exitCode).not.toBe(0);
        const bodies = api.callsTo("updatePullRequestBody");
        expect(bodies).toHaveLength(1);
        expect(String(bodies[0]!.args[3])).toContain("CLEAN_ROUTE_B_BODY");
        expect(String(bodies[0]!.args[3])).not.toContain("ABANDONED_ROUTE_A_BODY");
      }
    );
  });

  test("review exhaustion at eighth failure or twenty minutes settles failed once with cause and stamp", async () => {
    restoreEnv = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    for (const boundary of ["count", "minutes"] as const) {
      await withTempDirs(["jumi-pi-flash-"], async (workdir) => {
        const checkout = join(workdir!, "checkout");
        await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
        const store = new MemoryReviewJobStore();
        await store.enqueue(makeJob());
        const now = Date.now();
        store.rows[0]!.error =
          boundary === "count" ? encodeInfraMarker(7, now - 1_000) : encodeInfraMarker(1, now - INFRA_BUDGET_MS);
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
        let sessions = 0;
        const lines: string[] = [];
        const tick = await processEngineTick(
          store,
          config,
          api as unknown as ReviewApi,
          "engine-1",
          {
            piDeployment: { ...twoRouteDeployment(), allowlist: ["route-a"] },
            piSeams: {
              sandboxAvailable: true,
              workdirForReview: checkout,
              sessionDepsFor: async () => {
                sessions += 1;
                return makeLoopback([{ providerError: { status: 200, errorMessage: EXACT } }]);
              },
            },
          },
          (line) => lines.push(String(line))
        );
        expect(tick).toBe("processed");
        expect(sessions).toBe(1);
        const row = await store.get(1);
        expect(row?.state).toBe("failed");
        expect(row?.error).toContain(EXACT);
        expect(row?.error).toContain("200");
        expect(row?.resultReason).toContain(EXACT);
        expect(row?.resultReason).toContain("200");
        expect(row?.piProfile).toBe("route-a");
        expect(row?.piOutcome).toBe("provider-failure");
        expect(row?.error ?? "").not.toMatch(/^infra-retry:|^quota-wait:/);
        expect(lines.some((line) => line.includes("infra-retry"))).toBe(false);
        const failures = api
          .callsTo("createCommitStatus")
          .filter((call) => (call.args[3] as { state?: string; description?: string }).state === "failure");
        expect(failures).toHaveLength(1);
        const description = String((failures[0]!.args[3] as { description?: string }).description ?? "");
        expect(description).toContain("stream interrupted");
        expect(description).toContain("200");
      });
    }
  });

  test("worker exhaustion at eighth failure or twenty minutes shows the stream cause on the issue once", async () => {
    restoreEnv = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    for (const boundary of ["count", "minutes"] as const) {
      await withTempDirs(["jumi-pi-seam-"], async (seam) => {
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        const now = Date.now();
        store.rows[0]!.error =
          boundary === "count" ? encodeInfraMarker(7, now - 1_000) : encodeInfraMarker(1, now - INFRA_BUDGET_MS);
        const api = workerFollowUpApi();
        const config = makeWorkerConfig({ workdir: seam!, home: seam!, harnessMode: "pi" });
        let sessions = 0;
        const lines: string[] = [];
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: { ...twoRouteDeployment(), allowlist: ["route-a"] },
            piSeams: {
              sandboxAvailable: true,
              workdirForWorker: seam!,
              sessionDepsFor: async () => {
                sessions += 1;
                return makeLoopback([{ providerError: { status: 200, errorMessage: EXACT } }]);
              },
            },
          },
          (line) => lines.push(String(line))
        );
        expect(tick).toBe("processed");
        expect(sessions).toBe(1);
        const row = await store.get(1);
        expect(row?.state).toBe("failed");
        expect(row?.error).toContain(EXACT);
        expect(row?.error).toContain("200");
        expect(row?.resultReason).toContain(EXACT);
        expect(row?.piProfile).toBe("route-a");
        expect(row?.piOutcome).toBe("provider-failure");
        expect(row?.error ?? "").not.toMatch(/^infra-retry:|^quota-wait:/);
        expect(lines.some((line) => line.includes("infra-retry"))).toBe(false);
        const stickies = [...api.callsTo("createIssueComment"), ...api.callsTo("updateIssueComment")]
          .map((call) => String(call.args[call.args.length - 1] ?? ""))
          .join("\n");
        expect(stickies).toContain(EXACT);
        expect(stickies).toContain("200");
      });
    }
  });

  test("budget crossed between the Pi retry decision and the tick keeps cause, status and stamp", async () => {
    restoreEnv = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const t1 = 1_800_000_000_000;
    const firstFailAt = t1 - INFRA_BUDGET_MS + 5;
    const t2 = firstFailAt + INFRA_BUDGET_MS + 5;
    await withTempDirs(["jumi-pi-flash-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      store.rows[0]!.error = encodeInfraMarker(1, firstFailAt);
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
      let clockCalls = 0;
      let sessions = 0;
      const tick = await processEngineTick(
        store,
        config,
        api as unknown as ReviewApi,
        "engine-1",
        {
          piDeployment: { ...twoRouteDeployment(), allowlist: ["route-a"] },
          piSeams: {
            sandboxAvailable: true,
            workdirForReview: checkout,
            nowMs: () => (++clockCalls === 1 ? t1 : t2),
            sessionDepsFor: async () => {
              sessions += 1;
              return makeLoopback([{ providerError: { status: 200, errorMessage: EXACT } }]);
            },
          },
        },
        (line) => lines.push(String(line))
      );
      expect(tick).toBe("processed");
      expect(sessions).toBe(1);
      expect(clockCalls).toBe(2);
      const row = await store.get(1);
      expect(row?.state).toBe("failed");
      expect(row?.error).toContain(EXACT);
      expect(row?.error).toContain("200");
      expect(row?.resultReason).toContain(EXACT);
      expect(row?.resultReason).toContain("200");
      expect(row?.harnessMode).toBe("pi");
      expect(row?.piProfile).toBe("route-a");
      expect(row?.piOutcome).toBe("provider-failure");
      expect(row?.error ?? "").not.toMatch(/^infra-retry:/);
      expect(lines.some((line) => line.includes("infra-retry"))).toBe(false);
      const failures = api
        .callsTo("createCommitStatus")
        .filter((call) => (call.args[3] as { state?: string }).state === "failure");
      expect(failures).toHaveLength(1);
      const description = String((failures[0]!.args[3] as { description?: string }).description ?? "");
      expect(description).toContain("stream interrupted");
      expect(description).toContain("200");
    });
    await withTempDirs(["jumi-pi-seam-"], async (seam) => {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(makeIssueJob());
      store.rows[0]!.error = encodeInfraMarker(1, firstFailAt);
      const api = workerFollowUpApi();
      const config = makeWorkerConfig({ workdir: seam!, home: seam!, harnessMode: "pi" });
      const lines: string[] = [];
      let clockCalls = 0;
      let sessions = 0;
      const tick = await processWorkerTick(
        store,
        config,
        api as unknown as IssueApi,
        "worker-1",
        {
          piDeployment: { ...twoRouteDeployment(), allowlist: ["route-a"] },
          piSeams: {
            sandboxAvailable: true,
            workdirForWorker: seam!,
            nowMs: () => (++clockCalls === 1 ? t1 : t2),
            sessionDepsFor: async () => {
              sessions += 1;
              return makeLoopback([{ providerError: { status: 200, errorMessage: EXACT } }]);
            },
          },
        },
        (line) => lines.push(String(line))
      );
      expect(tick).toBe("processed");
      expect(sessions).toBe(1);
      expect(clockCalls).toBe(2);
      const row = await store.get(1);
      expect(row?.state).toBe("failed");
      expect(row?.error).toContain(EXACT);
      expect(row?.error).toContain("200");
      expect(row?.resultReason).toContain(EXACT);
      expect(row?.resultReason).toContain("200");
      expect(row?.harnessMode).toBe("pi");
      expect(row?.piProfile).toBe("route-a");
      expect(row?.piOutcome).toBe("provider-failure");
      expect(row?.error ?? "").not.toMatch(/^infra-retry:/);
      expect(lines.some((line) => line.includes("infra-retry"))).toBe(false);
      const stickies = [...api.callsTo("createIssueComment"), ...api.callsTo("updateIssueComment")]
        .map((call) => String(call.args[call.args.length - 1] ?? ""))
        .join("\n");
      expect(stickies).toContain(EXACT);
      expect(stickies).toContain("200");
    });
  });

  test("retry boundary faults never log a false retry or publish stale failure", async () => {
    restoreEnv = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const faults = ["refused", "thrown", "lost-ack", "empty-reread", "failed-reread", "cancelled"] as const;
    for (const fault of faults) {
      await withTempDirs(["jumi-pi-flash-"], async (workdir) => {
        const checkout = join(workdir!, "checkout");
        await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
        const store = new MemoryReviewJobStore();
        await store.enqueue(makeJob());
        const originalRequeue = store.requeueInfra.bind(store);
        const originalGet = store.get.bind(store);
        const originalIsCancel = store.isCancelRequested.bind(store);
        if (fault === "refused") store.requeueInfra = async () => false;
        if (fault === "thrown" || fault === "empty-reread" || fault === "failed-reread") {
          store.requeueInfra = async () => {
            throw new Error("write refused");
          };
        }
        if (fault === "lost-ack") {
          store.requeueInfra = async (...args) => {
            await originalRequeue(...args);
            throw new Error("ack lost");
          };
        }
        if (fault === "empty-reread") store.get = async () => undefined;
        if (fault === "failed-reread") {
          store.get = async () => {
            throw new Error("db read failed");
          };
        }
        if (fault === "cancelled") {
          store.requeueInfra = async () => false;
          store.isCancelRequested = async () => true;
        }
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
        let sessions = 0;
        const lines: string[] = [];
        const extras = {
          piDeployment: { ...twoRouteDeployment(), allowlist: ["route-a"] },
          piSeams: {
            sandboxAvailable: true,
            workdirForReview: checkout,
            sessionDepsFor: async () => {
              sessions += 1;
              return makeLoopback([{ providerError: { status: 200, errorMessage: EXACT } }]);
            },
          },
        };
        const tick = await processEngineTick(store, config, api as unknown as ReviewApi, "engine-1", extras, (line) =>
          lines.push(String(line))
        );
        expect(tick).toBe("processed");
        expect(sessions).toBe(1);
        expect(lines.some((line) => line.includes("infra-retry"))).toBe(false);
        store.get = originalGet;
        const row = await store.get(1);
        const failures = api
          .callsTo("createCommitStatus")
          .filter((call) => (call.args[3] as { state?: string }).state === "failure");
        expect(failures).toHaveLength(0);
        expect(api.callsTo("createPullReview")).toHaveLength(0);
        if (fault === "lost-ack") {
          expect(row?.state).toBe("queued");
          expect(row?.error ?? "").toMatch(/^infra-retry:1:/);
          expect(row?.leasedUntil ?? 0).toBeGreaterThan(Date.now());
          // The committed delay is honored: an immediate tick starts no work.
          const idle = await processEngineTick(store, config, api as unknown as ReviewApi, "engine-1", extras, (line) =>
            lines.push(String(line))
          );
          expect(idle).toBe("idle");
          expect(sessions).toBe(1);
        } else if (fault === "cancelled") {
          expect(row?.state).toBe("cancelled");
          expect(row?.leasedBy).toBeNull();
          expect(row?.resultReason).toBeNull();
        } else {
          expect(row?.state).toBe("leased");
          expect(row?.resultReason).toBeNull();
          expect(row?.resultMarkdown).toBeNull();
          expect(lines.some((line) => line.includes("infra") && line.includes("failed"))).toBe(true);
        }
        expect(sessions).toBe(1);
        store.isCancelRequested = originalIsCancel;
      });
    }
  });

  test("exhaustion faults reconcile saved failures and retry publication without rerunning inference", async () => {
    restoreEnv = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const faults = ["refused", "lost-ack", "empty-reread", "failed-reread"] as const;
    for (const fault of faults) {
      await withTempDirs(["jumi-pi-flash-"], async (workdir) => {
        const checkout = join(workdir!, "checkout");
        await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
        const store = new MemoryReviewJobStore();
        await store.enqueue(makeJob());
        store.rows[0]!.error = encodeInfraMarker(7, Date.now() - 1_000);
        const originalSave = store.saveResult.bind(store);
        const originalGet = store.get.bind(store);
        if (fault === "refused") {
          store.saveResult = async () => {
            throw new Error("save refused");
          };
        }
        if (fault === "lost-ack") {
          store.saveResult = async (...args) => {
            await originalSave(...args);
            throw new Error("ack lost");
          };
        }
        if (fault === "empty-reread") store.get = async () => undefined;
        if (fault === "failed-reread") {
          store.get = async () => {
            throw new Error("db read failed");
          };
        }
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
        let sessions = 0;
        const lines: string[] = [];
        const extras = {
          piDeployment: { ...twoRouteDeployment(), allowlist: ["route-a"] },
          piSeams: {
            sandboxAvailable: true,
            workdirForReview: checkout,
            sessionDepsFor: async () => {
              sessions += 1;
              return makeLoopback([{ providerError: { status: 200, errorMessage: EXACT } }]);
            },
          },
        };
        const tick = await processEngineTick(store, config, api as unknown as ReviewApi, "engine-1", extras, (line) =>
          lines.push(String(line))
        );
        expect(tick).toBe("processed");
        expect(sessions).toBe(1);
        expect(lines.some((line) => line.includes("infra-retry"))).toBe(false);
        store.get = originalGet;
        const statusFailures = () =>
          api.callsTo("createCommitStatus").filter((call) => (call.args[3] as { state?: string }).state === "failure");
        if (fault === "refused") {
          const row = await store.get(1);
          expect(row?.state).toBe("leased");
          expect(row?.error ?? "").toMatch(/^infra-retry:7:/);
          expect(row?.resultReason).toBeNull();
          expect(statusFailures()).toHaveLength(0);
        } else if (fault === "lost-ack") {
          const row = await store.get(1);
          expect(row?.state).toBe("failed");
          expect(row?.resultReason).toContain(EXACT);
          expect(statusFailures()).toHaveLength(1);
        } else {
          let row = await store.get(1);
          expect(row?.state).toBe("leased");
          expect(row?.resultReason).toContain(EXACT);
          expect(statusFailures()).toHaveLength(0);
          await reclaimExpiredJobs(store, api as unknown as ReviewApi, config, (line) => lines.push(String(line)));
          row = await store.get(1);
          expect(row?.state).toBe("failed");
          expect(row?.resultReason).toContain(EXACT);
          expect(statusFailures()).toHaveLength(1);
          expect(sessions).toBe(1);
        }
        expect(sessions).toBe(1);
      });
    }
  });

  test("two-route conflict job replays the conflicted merge before route B", async () => {
    restoreEnv = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        await seedConflictBare(bare!, seed!);
        const env = conflictGitEnv();
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: "abc123" }));
        const api = workerFollowUpApi();
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const seen: string[] = [];
        const beforeRouteB: string[] = [];
        let workerWorkdir = "";
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: twoRouteDeployment(),
            piSeams: {
              sandboxAvailable: true,
              prepareCheckout: async (workdir) => {
                workerWorkdir = workdir;
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir], env);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"], env);
                return { branch: "feature", env, cleanup: async () => undefined };
              },
              sessionDepsFor: async (route) => {
                seen.push(route.name);
                if (route.name === "route-b") {
                  beforeRouteB.push(await readFile(join(workerWorkdir, "app.txt"), "utf8"));
                }
                if (route.name === "route-a") {
                  return makeLoopback([
                    { tool: "write", args: { path: "route-a-partial.txt", content: "ROUTE_A_PARTIAL\n" } },
                    { providerError: { status: 200, errorMessage: EXACT } },
                  ]);
                }
                return makeLoopback([
                  { tool: "write", args: { path: "app.txt", content: "resolved by route b\n" } },
                  { tool: "jumi_set_pr_body", args: { markdown: "conflict resolved by route b" } },
                  { tool: "jumi_set_handoff", args: { notes: "conflict resolved" } },
                ]);
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(seen).toEqual(["route-a", "route-b"]);
        expect(beforeRouteB[0]).toContain("<<<<<<<");
        expect(beforeRouteB[0]).toContain("main version");
        const row = await store.get(1);
        expect(row?.state).toBe("succeeded");
        expect(gitOut(bare!, ["show", "feature:app.txt"], env)).toContain("resolved by route b");
        expect(gitOut(bare!, ["rev-list", "--parents", "-n", "1", "feature"], env).split(" ")).toHaveLength(3);
        expect(
          Bun.spawnSync(["git", "cat-file", "-e", "feature:route-a-partial.txt"], { cwd: bare!, stdout: "pipe" })
            .exitCode
        ).not.toBe(0);
      }
    );
  });

  test("worker follow-up exhaustion crossing the budget advances the feedback round once", async () => {
    restoreEnv = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const t1 = 1_800_000_000_000;
    const firstFailAt = t1 - INFRA_BUDGET_MS + 5;
    const t2 = firstFailAt + INFRA_BUDGET_MS + 5;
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
        store.rows[0]!.error = encodeInfraMarker(1, firstFailAt);
        const api = workerFollowUpApi();
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const lines: string[] = [];
        let clockCalls = 0;
        let sessions = 0;
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: { ...twoRouteDeployment(), allowlist: ["route-a"] },
            piSeams: {
              sandboxAvailable: true,
              nowMs: () => (++clockCalls === 1 ? t1 : t2),
              prepareCheckout: prepareClone(bare!),
              sessionDepsFor: async () => {
                sessions += 1;
                return makeLoopback([{ providerError: { status: 200, errorMessage: EXACT } }]);
              },
            },
          },
          (line) => lines.push(String(line))
        );
        expect(tick).toBe("processed");
        expect(sessions).toBe(1);
        expect(clockCalls).toBe(2);
        const row = await store.get(1);
        expect(row?.state).toBe("failed");
        expect(row?.error).toContain(EXACT);
        expect(row?.resultReason).toContain(EXACT);
        expect(lines.some((line) => line.includes("infra-retry"))).toBe(false);
        const latch = await readFollowUpLatch(store.skipLatches, {
          owner: "kirmanak",
          repo: "demo",
          issueNumber: 12,
        });
        expect(latch.round).toBe(1);
        const idle = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: { ...twoRouteDeployment(), allowlist: ["route-a"] },
            piSeams: { sandboxAvailable: true, prepareCheckout: prepareClone(bare!) },
          },
          () => undefined
        );
        expect(idle).toBe("idle");
        expect(
          (
            await readFollowUpLatch(store.skipLatches, {
              owner: "kirmanak",
              repo: "demo",
              issueNumber: 12,
            })
          ).round
        ).toBe(1);
      }
    );
  });

  test("worker follow-up ack-lost terminal save reconciles and advances the feedback round once", async () => {
    restoreEnv = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const faults = ["refused", "lost-ack"] as const;
    for (const fault of faults) {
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
          store.rows[0]!.error = encodeInfraMarker(7, Date.now() - 1_000);
          const originalSave = store.saveResult.bind(store);
          if (fault === "refused") {
            store.saveResult = async () => {
              throw new Error("save refused");
            };
          } else {
            store.saveResult = async (...args) => {
              await originalSave(...args);
              throw new Error("ack lost");
            };
          }
          const api = workerFollowUpApi();
          const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
          let sessions = 0;
          const lines: string[] = [];
          const tick = await processWorkerTick(
            store,
            config,
            api as unknown as IssueApi,
            "worker-1",
            {
              piDeployment: { ...twoRouteDeployment(), allowlist: ["route-a"] },
              piSeams: {
                sandboxAvailable: true,
                prepareCheckout: prepareClone(bare!),
                sessionDepsFor: async () => {
                  sessions += 1;
                  return makeLoopback([{ providerError: { status: 200, errorMessage: EXACT } }]);
                },
              },
            },
            (line) => lines.push(String(line))
          );
          expect(tick).toBe("processed");
          expect(sessions).toBe(1);
          expect(lines.some((line) => line.includes("infra-retry"))).toBe(false);
          const row = await store.get(1);
          const latch = await readFollowUpLatch(store.skipLatches, {
            owner: "kirmanak",
            repo: "demo",
            issueNumber: 12,
          });
          if (fault === "refused") {
            expect(row?.state).toBe("leased");
            expect(row?.resultReason).toBeNull();
            expect(latch.round).toBe(0);
          } else {
            expect(row?.state).toBe("failed");
            expect(row?.error).toContain(EXACT);
            expect(latch.round).toBe(1);
            const stickies = [...api.callsTo("createIssueComment"), ...api.callsTo("updateIssueComment")]
              .map((call) => String(call.args[call.args.length - 1] ?? ""))
              .join("\n");
            expect(stickies).toContain(EXACT);
          }
        }
      );
    }
  });

  test("worker follow-up terminal failure with an ambiguous latch write advances the feedback round once", async () => {
    restoreEnv = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const faults = ["refused", "lost-ack"] as const;
    for (const fault of faults) {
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
          store.rows[0]!.error = encodeInfraMarker(7, Date.now() - 1_000);
          const originalPut = store.skipLatches.put.bind(store.skipLatches);
          let latchPuts = 0;
          store.skipLatches.put = async (key, patch, fence) => {
            latchPuts += 1;
            if (fault === "refused" && latchPuts === 1) throw new Error("latch write refused");
            await originalPut(key, patch, fence);
            if (fault === "lost-ack") throw new Error("latch ack lost");
          };
          const api = workerFollowUpApi();
          const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
          let sessions = 0;
          const tick = await processWorkerTick(
            store,
            config,
            api as unknown as IssueApi,
            "worker-1",
            {
              piDeployment: { ...twoRouteDeployment(), allowlist: ["route-a"] },
              piSeams: {
                sandboxAvailable: true,
                prepareCheckout: prepareClone(bare!),
                sessionDepsFor: async () => {
                  sessions += 1;
                  return makeLoopback([{ providerError: { status: 200, errorMessage: EXACT } }]);
                },
              },
            },
            () => undefined
          );
          expect(tick).toBe("processed");
          expect(sessions).toBe(1);
          const row = await store.get(1);
          expect(row?.state).toBe("failed");
          const latch = await readFollowUpLatch(store.skipLatches, {
            owner: "kirmanak",
            repo: "demo",
            issueNumber: 12,
          });
          expect(latch.round).toBe(1);
          expect(latchPuts).toBe(fault === "lost-ack" ? 1 : 2);
        }
      );
    }
  });

  test("clean hop restores parent-staged feedback, CI and PR seed inputs after route-a edits", async () => {
    restoreEnv = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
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
        const api = stagedInputsApi();
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const seen: string[] = [];
        let workerWorkdir = "";
        const routeBInputs: Record<string, string> = {};
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: twoRouteDeployment(),
            piSeams: {
              sandboxAvailable: true,
              sessionDepsFor: async (route) => {
                seen.push(route.name);
                if (route.name === "route-b") {
                  for (const name of ["JUMI_FEEDBACK.md", "JUMI_CI.md", "JUMI_PR.md"]) {
                    try {
                      routeBInputs[name] = await readFile(join(workerWorkdir, name), "utf8");
                    } catch {
                      routeBInputs[name] = "";
                    }
                  }
                }
                if (route.name === "route-a") {
                  return makeLoopback([
                    { tool: "write", args: { path: "partial-a.txt", content: "ROUTE_A_PARTIAL\n" } },
                    { tool: "write", args: { path: "JUMI_FEEDBACK.md", content: "ROUTE_A_TAMPERED_FEEDBACK\n" } },
                    { tool: "write", args: { path: "JUMI_CI.md", content: "ROUTE_A_TAMPERED_CI\n" } },
                    { tool: "write", args: { path: "JUMI_PR.md", content: "ROUTE_A_TAMPERED_PR\n" } },
                    { providerError: { status: 200, errorMessage: EXACT } },
                  ]);
                }
                return makeLoopback(routeSteps("route-b"));
              },
              prepareCheckout: async (workdir: string) => {
                workerWorkdir = workdir;
                return prepareClone(bare!)(workdir);
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(seen).toEqual(["route-a", "route-b"]);
        const row = await store.get(1);
        expect(row?.state).toBe("succeeded");
        expect(routeBInputs["JUMI_FEEDBACK.md"]).not.toContain("ROUTE_A_TAMPERED");
        expect(routeBInputs["JUMI_FEEDBACK.md"]).toContain("# Review feedback");
        expect(routeBInputs["JUMI_CI.md"]).not.toContain("ROUTE_A_TAMPERED");
        expect(routeBInputs["JUMI_CI.md"]).toContain("PARENT_CI_LOG_TAIL");
        expect(routeBInputs["JUMI_PR.md"]).not.toContain("ROUTE_A_TAMPERED");
        expect(routeBInputs["JUMI_PR.md"]).toContain("PARENT_PR_BODY_SEED");
        const bodies = api.callsTo("updatePullRequestBody");
        expect(bodies).toHaveLength(1);
        expect(String(bodies[0]!.args[3])).toContain("CLEAN_ROUTE_B_BODY");
        expect(JSON.stringify(api.calls)).not.toContain("ROUTE_A_TAMPERED");
      }
    );
  });

  test("admitted fork review retries the same row on a 2xx stream stop and publishes only the clean retry", async () => {
    restoreEnv = withEnv({ OPENCODE_API_KEY: "probe-loopback-key", JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-fork-"], async (home, work, forkRoot) => {
      const seeded = await seedForkOrigin(forkRoot!);
      const fetchQueue = installFetchQueue([
        truncatedStream("FAILED_FORK_PARTIAL"),
        toolTurn("call-1", "jumi_set_verdict", { state: "success", reason: "clean fork review" }),
        textTurn("clean fork review complete"),
      ]);
      try {
        const store = new MemoryReviewJobStore();
        await store.enqueue(makeJob({ prNumber: 48, headSha: seeded.head }));
        const api = makeReviewApi({
          getRepo: async () => ({
            name: "housing_app",
            full_name: "personal/housing_app",
            html_url: `${seeded.origin}/personal/housing_app`,
            clone_url: `${seeded.origin}/personal/housing_app.git`,
            default_branch: "main",
            owner: { login: "personal" },
            private: false,
          }),
          getPR: async () => ({
            number: 48,
            title: "Fork change",
            body: "PR body",
            state: "open",
            html_url: `${seeded.origin}/personal/housing_app/pulls/48`,
            user: { login: "alice" },
            head: {
              ref: "feature",
              sha: seeded.head,
              repo: { full_name: "alice/housing_app", clone_url: `${seeded.origin}/alice/housing_app.git` },
            },
            base: { ref: "main", sha: seeded.base },
            merged: false,
            created_at: "2026-05-23T00:00:00Z",
            updated_at: "2026-05-23T00:00:00Z",
          }),
          getPRFiles: async () => [makeFile({ filename: "app.txt", patch: "@@ -1 +1 @@\n-base\n+head\n" })],
          getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
          listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
        });
        const config = makeConfig({
          workdir: work!,
          home: home!,
          harnessMode: "pi",
          giteaUrl: `${seeded.origin}/`,
        });
        const lines: string[] = [];
        const extras = {
          piDeployment: flashDeployment(),
          piSeams: { sandboxAvailable: true },
        };
        const first = await processEngineTick(store, config, api as unknown as ReviewApi, "engine-1", extras, (line) =>
          lines.push(String(line))
        );
        expect(first).toBe("processed");
        let row = await store.get(1);
        expect(row?.state).toBe("queued");
        expect(row?.error ?? "").toMatch(/^infra-retry:1:/);
        expect(row?.resultMarkdown).toBeNull();
        expect(row?.resultReason).toBeNull();
        expect(row?.harnessMode).toBe("pi");
        expect(row?.piProfile).toBe("pi-go-flash");
        expect(row?.piOutcome).toBe("provider-failure");
        expect(row?.leasedUntil ?? 0).toBeGreaterThan(Date.now());
        expect(lines.some((line) => line.includes("Fetching PR head branch feature from source repository"))).toBe(
          true
        );
        expect(lines.some((line) => line.includes(EXACT) && line.includes("200"))).toBe(true);
        expect(api.callsTo("createPullReview")).toHaveLength(0);
        expect(api.callsTo("createIssueComment")).toHaveLength(0);
        expect(fetchQueue.remaining()).toBe(2);

        store.rows[0]!.leasedUntil = Date.now() - 1;
        const second = await processEngineTick(store, config, api as unknown as ReviewApi, "engine-1", extras, (line) =>
          lines.push(String(line))
        );
        expect(second).toBe("processed");
        row = await store.get(1);
        expect(row?.state).toBe("succeeded");
        expect(row?.resultMarkdown).toContain("jumi-check:");
        expect(row?.piOutcome).toBe("ok");
        const reviews = [...api.callsTo("createPullReview"), ...api.callsTo("createIssueComment")];
        expect(reviews.length).toBeGreaterThan(0);
        expect(JSON.stringify(reviews)).not.toContain("FAILED_FORK_PARTIAL");
        expect(fetchQueue.remaining()).toBe(0);
      } finally {
        fetchQueue.restore();
        seeded.stop();
      }
    });
  });

  test("ineligible fork review skips before any model call", async () => {
    restoreEnv = withEnv({ OPENCODE_API_KEY: "probe-loopback-key", JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-home-", "jumi-pi-work-"], async (home, work) => {
      const fetchQueue = installFetchQueue([textTurn("must not run")]);
      try {
        const store = new MemoryReviewJobStore();
        await store.enqueue(makeJob({ prNumber: 48, headSha: "headsha" }));
        let sessions = 0;
        const api = makeReviewApi({
          getPR: async () => ({
            number: 48,
            title: "Fork change",
            body: "PR body",
            state: "open",
            html_url: "https://gitea.kirmanak.stream/personal/housing_app/pulls/48",
            user: { login: "mallory" },
            head: {
              ref: "feature",
              sha: "headsha",
              repo: {
                full_name: "mallory/housing_app",
                clone_url: "https://gitea.kirmanak.stream/mallory/housing_app.git",
              },
            },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            created_at: "2026-05-23T00:00:00Z",
            updated_at: "2026-05-23T00:00:00Z",
          }),
          getCollaboratorPermission: async () => ({ permission: "read", role_name: "read" }),
        });
        const config = makeConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const result = await processEngineTick(
          store,
          config,
          api as unknown as ReviewApi,
          "engine-1",
          {
            piDeployment: flashDeployment(),
            piSeams: {
              sandboxAvailable: true,
              sessionDepsFor: async () => {
                sessions += 1;
                return makeLoopback([{ text: "must not run" }]);
              },
            },
          },
          () => undefined
        );
        expect(result).toBe("processed");
        const row = await store.get(1);
        expect(row?.state).toBe("skipped");
        expect(row?.resultReason).toBe(PR_AUTHOR_CANNOT_PUSH);
        expect(sessions).toBe(0);
        expect(fetchQueue.remaining()).toBe(1);
        expect(api.callsTo("getPRFiles")).toHaveLength(0);
        expect(api.callsTo("createPullReview")).toHaveLength(0);
        expect(api.callsTo("createIssueComment")).toHaveLength(0);
      } finally {
        fetchQueue.restore();
      }
    });
  });
});
