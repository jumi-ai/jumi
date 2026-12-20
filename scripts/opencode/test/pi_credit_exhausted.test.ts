import { afterEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { makeIssueApi, makeReviewApi } from "../src/forge_fake.ts";
import { PI_VERIFY_REPAIR_CREDIT_SKIP_REASON } from "../src/pi_credit.ts";
import {
  type PiJobCreditExhaustedObservation,
  type PiJobSeams,
  PiQuotaWaitError,
  piSessionToAdapterResult,
  runPiReviewJob,
} from "../src/pi_jobs.ts";
import {
  buildPiProviderOutcome,
  classifyPiProviderOutcome,
  PI_CREDIT_EXHAUSTED_REASON,
  type PiAdapterKind,
  type PiProfileCatalog,
  piCreditExhaustedReason,
} from "../src/pi_profiles.ts";
import { invokePiWorkerWithVerify } from "../src/pi_verify_job.ts";
import type { IssueApi } from "../src/ports.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { processWorkerTick, reclaimExpiredWorkerJobs } from "../src/worker.ts";
import { WorkerResultStore } from "../src/worker_mcp.ts";
import { makeFile, makeIssueJob, makeWorkerConfig } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs } from "./harness/temp.ts";

/** Documented Anthropic API credit message (jumi#1411 default evidence). */
const ANTHROPIC_CREDIT =
  "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";
const HEAD = "abc1234def5678abc1234def5678abc1234def56";
const ZEN = "https://opencode.ai/zen/v1";

type ScriptStep =
  | { tool: string; args: Record<string, unknown> }
  | { text: string }
  | { providerError: { status?: number; errorMessage: string; headers?: Record<string, string> } }
  | { intermediateErrorThenText: { status?: number; errorMessage: string; text: string } };

function assistantMessage(model: never, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    role: "assistant",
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
    timestamp: Date.now(),
    ...extra,
  };
}

async function makeLoopback(steps: ScriptStep[], opts?: { authThrowWhen?: () => boolean }) {
  const queue = [...steps];
  let sticky: { status?: number; errorMessage: string; headers?: Record<string, string> } | null = null;
  const api = {
    streamSimple(
      model: never,
      _context: never,
      streamOptions?: { onResponse?: (r: unknown, m: unknown) => unknown; onErrorResponse?: (r: unknown) => unknown }
    ) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        const next: ScriptStep | { text: string } =
          queue.shift() ?? (sticky ? { providerError: sticky } : { text: "done" });
        if ("providerError" in next) {
          const spec = next.providerError;
          sticky = spec;
          const headers = new Headers(spec.headers ?? {});
          try {
            await streamOptions?.onErrorResponse?.({ status: spec.status ?? 500, headers });
          } catch {}
          try {
            await streamOptions?.onResponse?.({ status: spec.status ?? 500, headers }, model);
          } catch {}
          const msg = assistantMessage(model, {
            content: [{ type: "text", text: spec.errorMessage }],
            stopReason: "error",
            errorMessage: spec.errorMessage,
          });
          stream.push({ type: "start", partial: msg } as never);
          stream.push({ type: "done", reason: "error", message: msg } as never);
          stream.end(msg as never);
          return;
        }
        if ("intermediateErrorThenText" in next) {
          // One model call whose first provider response fails (the credit
          // error response) and whose retry succeeds: only the final 2xx
          // text response ends the turn.
          const spec = next.intermediateErrorThenText;
          try {
            await streamOptions?.onErrorResponse?.({
              status: spec.status ?? 400,
              headers: new Headers({}),
            });
          } catch {}
          try {
            await streamOptions?.onResponse?.({ status: 200, headers: new Headers({}) }, model);
          } catch {}
          const msg = assistantMessage(model, {
            content: [{ type: "text", text: spec.text }],
            stopReason: "stop",
          });
          stream.push({ type: "start", partial: msg } as never);
          stream.push({ type: "done", reason: "stop", message: msg } as never);
          stream.end(msg as never);
          return;
        }
        if ("text" in next) {
          const msg = assistantMessage(model, {
            content: [{ type: "text", text: next.text }],
            stopReason: "stop",
          });
          stream.push({ type: "start", partial: msg } as never);
          stream.push({ type: "done", reason: "stop", message: msg } as never);
          stream.end(msg as never);
          return;
        }
        const msg = assistantMessage(model, {
          content: [
            { type: "toolCall", id: `call-${Date.now()}-${Math.random()}`, name: next.tool, arguments: next.args },
          ],
          stopReason: "toolUse",
        });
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
    id: "jumi-pi-credit-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-credit-loopback",
        baseUrl: "http://127.0.0.1/loopback",
        input: [],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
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
  const model = runtime.getModel("jumi-pi-credit-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  if (!opts?.authThrowWhen) return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const };
  // Locally thrown verify error (jumi#1411): while the gate is on, the
  // session's pre-run auth validation rejects with a plain Error carrying
  // the credit phrase instead of ending in a final provider failure, so
  // the prompt turn rejects before any provider request runs.
  const gated = new Proxy(runtime, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      if (prop === "hasConfiguredAuth")
        return (...args: unknown[]) =>
          opts.authThrowWhen?.() ? false : (value as (...a: unknown[]) => unknown).apply(target, args);
      if (prop === "checkAuth")
        return async (...args: unknown[]) => {
          if (opts.authThrowWhen?.()) throw new Error(ANTHROPIC_CREDIT);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  });
  return { modelRuntime: gated, model, allowedFetchHosts: ["127.0.0.1"] as const };
}

let restoreUnsandboxed: (() => void) | undefined;
afterEach(() => {
  restoreUnsandboxed?.();
  restoreUnsandboxed = undefined;
});

function unsandboxed(): void {
  restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
}

describe("pi credit-exhausted classification", () => {
  test("explicit available-balance evidence on a final provider failure is quota with the typed reason", () => {
    for (const [errorMessage, status] of [
      [ANTHROPIC_CREDIT, 400],
      ["Credit balance is too low", 400],
      ["Insufficient balance: please top up", 402],
      ["Insufficient account funds", 400],
    ] as const) {
      const result = classifyPiProviderOutcome({ stopReason: "error", errorMessage, status });
      expect(result.kind).toBe("quota");
      expect(result.quota?.reason).toBe(PI_CREDIT_EXHAUSTED_REASON);
      expect(result.providerStatus).toBe(status);
    }
  });

  test("a healthy final response quoting the exact phrase never gains the reason", () => {
    const direct = classifyPiProviderOutcome({ stopReason: "stop", errorMessage: ANTHROPIC_CREDIT, status: 200 });
    expect(direct.quota?.reason).toBeUndefined();
    expect(direct.kind).not.toBe("quota");
    const session = piSessionToAdapterResult("complete", undefined, "finished", {
      stopReason: "stop",
      status: 200,
    });
    expect(session.kind).toBe("ok");
    expect(session.quota?.reason).toBeUndefined();
  });

  test("intermediate failed provider requests followed by a successful final response leave no observation", () => {
    const usage = {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const branch = [
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: ANTHROPIC_CREDIT }],
          usage,
          stopReason: "error",
          errorMessage: ANTHROPIC_CREDIT,
        },
      },
      {
        type: "message",
        message: { role: "toolResult", content: [{ type: "text", text: ANTHROPIC_CREDIT }] },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `quoting: ${ANTHROPIC_CREDIT}` }],
          usage,
          stopReason: "stop",
        },
      },
    ];
    const provider = buildPiProviderOutcome(branch, { status: 200 }, false);
    expect(provider.stopReason).toBe("stop");
    expect(provider.errorMessage).toBeUndefined();
    const session = piSessionToAdapterResult("complete", undefined, "finished", provider);
    expect(session.kind).toBe("ok");
    expect(session.quota?.reason).toBeUndefined();
  });

  test("auth, entitlement, policy, cancellation, and timer precedence never gain the reason", () => {
    const cases = [
      { stopReason: "error", errorMessage: `401 Unauthorized: ${ANTHROPIC_CREDIT}`, status: 400 },
      { stopReason: "error", errorMessage: ANTHROPIC_CREDIT, status: 401 },
      { stopReason: "error", errorMessage: `EntitlementError: ${ANTHROPIC_CREDIT}`, status: 403 },
      {
        stopReason: "error",
        errorMessage: `flagged for possible cybersecurity risk: ${ANTHROPIC_CREDIT}`,
        status: 400,
      },
      {
        stopReason: "aborted",
        errorMessage: ANTHROPIC_CREDIT,
        status: 400,
        abortedByCaller: true,
      },
      {
        stopReason: "error",
        errorMessage: "The operation was aborted. Your credit balance is too low to access the Anthropic API",
        status: 400,
      },
      {
        stopReason: "error",
        errorMessage: ANTHROPIC_CREDIT,
        status: 400,
        timedOutByTimer: true,
        timeoutLimitMs: 1000,
      },
    ] as const;
    for (const outcome of cases) {
      const result = classifyPiProviderOutcome(outcome);
      expect(result.quota?.reason).toBeUndefined();
      expect(result.kind).not.toBe("quota");
    }
    expect(
      classifyPiProviderOutcome({ stopReason: "error", errorMessage: `EntitlementError: ${ANTHROPIC_CREDIT}` }).kind
    ).toBe("denied");
    expect(
      classifyPiProviderOutcome({ stopReason: "error", errorMessage: `401 Unauthorized: ${ANTHROPIC_CREDIT}` }).kind
    ).toBe("auth-expired");
  });

  test("transient, ambiguous billing, and subscription/window quota never gain the reason", () => {
    const cases: Array<{ outcome: Parameters<typeof classifyPiProviderOutcome>[0]; kind: PiAdapterKind }> = [
      {
        outcome: { stopReason: "error", errorMessage: "The inference request failed.", status: 429 },
        kind: "provider-failure",
      },
      { outcome: { stopReason: "error", errorMessage: "Service unavailable", status: 503 }, kind: "provider-failure" },
      {
        outcome: { stopReason: "error", errorMessage: "billing error: payment method declined", status: 402 },
        kind: "provider-failure",
      },
      {
        outcome: {
          stopReason: "error",
          errorMessage: "insufficient_quota: You exceeded your current quota",
          status: 429,
          headers: { "retry-after": "3600" },
        },
        kind: "quota",
      },
      {
        outcome: { stopReason: "error", errorMessage: "FreeUsageLimitError: Free usage exceeded", status: 429 },
        kind: "quota",
      },
      { outcome: { stopReason: "error", errorMessage: "Go limit reached", status: 429 }, kind: "quota" },
      { outcome: { stopReason: "error", errorMessage: "quota exceeded", status: 429 }, kind: "quota" },
    ];
    for (const { outcome, kind } of cases) {
      const result = classifyPiProviderOutcome(outcome);
      expect(result.kind).toBe(kind);
      expect(result.quota?.reason).toBeUndefined();
    }
  });

  test("a locally thrown error carrying the phrase (no final assistant failure) never gains the reason", () => {
    expect(piCreditExhaustedReason({ errorMessage: ANTHROPIC_CREDIT })).toBeUndefined();
    expect(piCreditExhaustedReason({ stopReason: "error", errorMessage: ANTHROPIC_CREDIT, status: 400 })).toBe(
      PI_CREDIT_EXHAUSTED_REASON
    );
    const direct = classifyPiProviderOutcome({ errorMessage: ANTHROPIC_CREDIT });
    expect(direct.kind).toBe("provider-failure");
    expect(direct.quota?.reason).toBeUndefined();
    const session = piSessionToAdapterResult(
      "incomplete",
      `Incomplete review: ${ANTHROPIC_CREDIT}`,
      "pi review session finished",
      { errorMessage: ANTHROPIC_CREDIT }
    );
    expect(session.kind).toBe("provider-failure");
    expect(session.quota?.reason).toBeUndefined();
  });
});

// --- Review boundary (fake model provider) ---

function reviewCatalog(): PiProfileCatalog {
  return {
    "route-a": {
      provider: "alpha",
      model: "m1",
      endpoint: ZEN,
      fundingPool: "pool-a",
      payer: "payer-a",
      credentialRef: "env:FICTIONAL_A",
      scopes: ["public", "private"],
    },
    "route-alias": {
      provider: "alpha",
      model: "m1",
      endpoint: ZEN,
      fundingPool: "pool-a",
      payer: "payer-a",
      credentialRef: "env:FICTIONAL_ALIAS",
      scopes: ["public", "private"],
    },
    "route-b": {
      provider: "beta",
      model: "m2",
      endpoint: ZEN,
      fundingPool: "pool-b",
      payer: "payer-b",
      credentialRef: "env:FICTIONAL_B",
      scopes: ["public", "private"],
    },
  };
}

function reviewApi() {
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
    getPR: async () => ({
      number: 7,
      title: "t",
      body: "b",
      state: "open",
      html_url: "https://example/o/r/pulls/7",
      user: { login: "alice" },
      head: { ref: "feature", sha: HEAD, repo: { full_name: "o/r", clone_url: "https://example/o/r.git" } },
      base: { ref: "main", sha: "basesha" },
      merged: false,
      created_at: "",
      updated_at: "",
    }),
    getPRFiles: async () => [makeFile({ filename: "src/demo.ts", patch: "@@ -1 +1 @@\n-old\n+new" })],
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
    listIssueComments: async () => [],
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
  });
}

async function runReviewBoundary(opts: { allowlist: string[]; stepsFor: (route: string) => ScriptStep[] }): Promise<{
  result?: Awaited<ReturnType<typeof runPiReviewJob>>;
  error?: unknown;
  observations: PiJobCreditExhaustedObservation[];
  saved: Array<{ kind: string; runner?: string }>;
  seen: string[];
}> {
  unsandboxed();
  const observations: PiJobCreditExhaustedObservation[] = [];
  const saved: Array<{ kind: string; runner?: string }> = [];
  const seen: string[] = [];
  let result: Awaited<ReturnType<typeof runPiReviewJob>> | undefined;
  let error: unknown;
  await withTempDirs(["jumi-pi-credit-review-"], async (workdir) => {
    const seams: PiJobSeams = {
      sandboxAvailable: true,
      workdirForReview: join(workdir!, "checkout"),
      onPiCreditExhausted: (observation) => observations.push(observation),
      sessionDepsFor: async (route) => {
        seen.push(route.name);
        return makeLoopback(opts.stepsFor(route.name));
      },
    };
    try {
      result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: HEAD,
        config: {
          workdir: workdir!,
          home: workdir!,
          giteaUrl: "https://example",
          giteaToken: "fictional-token",
          botUsername: "jumi",
          opencodeTimeoutMs: 60000,
        },
        api: reviewApi() as never,
        deployment: { mode: "pi" as const, catalog: reviewCatalog(), allowlist: opts.allowlist },
        forgeKind: "gitea",
        persist: async (row) => {
          saved.push({ kind: row.kind, runner: (row as { runner?: string }).runner });
        },
        seams,
      });
    } catch (err) {
      error = err;
    }
  });
  return { result, error, observations, saved, seen };
}

describe("pi review boundary credit exhaustion", () => {
  test("fallback success to another pool still reports the first route's credit observation", async () => {
    const { result, error, observations, saved, seen } = await runReviewBoundary({
      allowlist: ["route-a", "route-b"],
      stepsFor: (route) =>
        route === "route-a"
          ? [{ providerError: { status: 400, errorMessage: ANTHROPIC_CREDIT } }]
          : [{ tool: "jumi_set_verdict", args: { state: "success" } }],
    });
    expect(error).toBeUndefined();
    expect(result?.status).toBe("posted");
    expect(seen).toEqual(["route-a", "route-b"]);
    expect(observations).toEqual([
      { reason: PI_CREDIT_EXHAUSTED_REASON, role: "review", route: "route-a", fundingPool: "pool-a" },
    ]);
    const markdown = saved.find((row) => row.kind === "markdown");
    expect(markdown?.runner).toBe("pi:route-b");
  });

  test("trailing same-pool alias skip keeps the observation and never invokes the alias", async () => {
    const { error, observations, saved, seen } = await runReviewBoundary({
      allowlist: ["route-a", "route-alias"],
      stepsFor: () => [{ providerError: { status: 400, errorMessage: ANTHROPIC_CREDIT } }],
    });
    expect(error).toBeDefined();
    expect(seen).toEqual(["route-a"]);
    expect(observations).toEqual([
      { reason: PI_CREDIT_EXHAUSTED_REASON, role: "review", route: "route-a", fundingPool: "pool-a" },
    ]);
    expect(saved.filter((row) => row.kind === "markdown")).toHaveLength(0);
  });

  test("a submitted verdict cannot make the credit-failed attempt a success", async () => {
    const { result, error, observations, saved } = await runReviewBoundary({
      allowlist: ["route-a"],
      stepsFor: () => [
        { tool: "jumi_set_verdict", args: { state: "success" } },
        { providerError: { status: 400, errorMessage: ANTHROPIC_CREDIT } },
      ],
    });
    expect(result).toBeUndefined();
    expect(error).toBeInstanceOf(PiQuotaWaitError);
    expect((error as PiQuotaWaitError).creditExhausted).toEqual([
      { reason: PI_CREDIT_EXHAUSTED_REASON, role: "review", route: "route-a", fundingPool: "pool-a" },
    ]);
    expect(observations).toHaveLength(1);
    expect(saved.filter((row) => row.kind === "markdown")).toHaveLength(0);
  });

  test("intermediate credit response then healthy quoted text posts with no observation", async () => {
    const { result, error, observations } = await runReviewBoundary({
      allowlist: ["route-a"],
      stepsFor: () => [
        { tool: "jumi_set_verdict", args: { state: "success" } },
        {
          intermediateErrorThenText: {
            status: 400,
            errorMessage: ANTHROPIC_CREDIT,
            text: `healthy final text quoting: ${ANTHROPIC_CREDIT}`,
          },
        },
      ],
    });
    expect(error).toBeUndefined();
    expect(result?.status).toBe("posted");
    expect(observations).toEqual([]);
  });
});

// --- Worker boundaries (fake model provider, real git checkout fixture) ---

const GO_ENDPOINT = "https://opencode.ai/zen/go/v1";

function goDeployment() {
  return {
    mode: "pi" as const,
    catalog: {
      "pi-go-spark": {
        provider: "opencode-go",
        model: "deepseek-v4-flash",
        effort: "high",
        endpoint: GO_ENDPOINT,
        fundingPool: "go-pool",
        payer: "go-subscription",
        credentialRef: "env:EXAMPLE_GO_KEY",
        scopes: ["public"],
        sku: "contributor",
      },
    } satisfies PiProfileCatalog,
    allowlist: ["pi-go-spark"],
  };
}

function git(cwd: string, args: string[]): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: process.env as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
}

function gitOut(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: process.env as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
  return String(proc.stdout).trim();
}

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

function cloneCheckout(bare: string, branch: string) {
  return async (workdir: string) => {
    const { rm } = await import("node:fs/promises");
    await rm(workdir, { recursive: true, force: true });
    git(process.cwd(), ["clone", "-q", bare, workdir]);
    git(workdir, ["checkout", "-qb", branch, "origin/main"]);
    return { branch, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, cleanup: async () => undefined };
  };
}

function verifyApi(verifyYml: string | undefined) {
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
    getRepoFile: async (_owner: string, _repo: string, _path: string, _ref: string) => {
      if (_repo === "jumi-config" || _repo === ".jumi") return { found: true as const, content: "{}\n" };
      if (verifyYml === undefined) return { found: false };
      return { found: true as const, content: verifyYml };
    },
  } as never);
}

function workerLoopbackSeams(
  steps: ScriptStep[],
  extra: Partial<PiJobSeams> = {},
  loopbackOpts?: Parameters<typeof makeLoopback>[1]
): PiJobSeams {
  return {
    sandboxAvailable: true,
    sessionDepsFor: async () => makeLoopback(steps, loopbackOpts),
    ...extra,
  };
}

const EDIT_STEPS_PREFIX: ScriptStep[] = [
  { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "intermediate" }] } },
  { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
  { tool: "jumi_set_handoff", args: { notes: "first pass" } },
  { text: "first pass done" },
];

describe("pi worker boundary credit exhaustion", () => {
  test("implement balance rejection reaches the tick tagged with its route and pushes nothing", async () => {
    unsandboxed();
    await withTempDirs(
      ["jumi-pi-credit-whome-", "jumi-pi-credit-wwork-", "jumi-pi-credit-wbare-", "jumi-pi-credit-wseed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        const observations: PiJobCreditExhaustedObservation[] = [];
        const api = verifyApi(undefined);
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: goDeployment(),
            piSeams: workerLoopbackSeams([{ providerError: { status: 400, errorMessage: ANTHROPIC_CREDIT } }], {
              onPiCreditExhausted: (observation) => observations.push(observation),
              prepareCheckout: cloneCheckout(bare!, "jumi/issue-12-fix-the-thing"),
            }),
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(observations).toEqual([
          { reason: PI_CREDIT_EXHAUSTED_REASON, role: "implement", route: "pi-go-spark", fundingPool: "go-pool" },
        ]);
        expect(api.callsTo("createPullRequest")).toHaveLength(0);
        const row = await store.get(1);
        expect(row?.piOutcome).toBe("quota");
      }
    );
  });

  test("verify repair turn balance rejection keeps usage, settles as a skip, and pushes nothing", async () => {
    unsandboxed();
    await withTempDirs(
      ["jumi-pi-credit-vhome-", "jumi-pi-credit-vwork-", "jumi-pi-credit-vbare-", "jumi-pi-credit-vseed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        const observations: PiJobCreditExhaustedObservation[] = [];
        const api = verifyApi("verify:\n  run: sh check.sh\n");
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: goDeployment(),
            piSeams: workerLoopbackSeams(
              [...EDIT_STEPS_PREFIX, { providerError: { status: 400, errorMessage: ANTHROPIC_CREDIT } }],
              {
                onPiCreditExhausted: (observation) => observations.push(observation),
                verifyRunScript: async () => ({ status: "failed", exitCode: 1, output: "still broken", durationMs: 1 }),
                prepareCheckout: cloneCheckout(bare!, "jumi/issue-12-fix-the-thing"),
              }
            ),
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(observations).toEqual([
          { reason: PI_CREDIT_EXHAUSTED_REASON, role: "implement", route: "pi-go-spark", fundingPool: "go-pool" },
        ]);
        expect(api.callsTo("createPullRequest")).toHaveLength(0);
        const branches = Bun.spawnSync(["git", "-C", bare!, "branch", "--list", "jumi/issue-12-fix-the-thing"], {
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(String(branches.stdout).trim()).toBe("");
        // Cumulative usage includes the failed repair turn (5 assistant
        // messages at one input token each in the fake).
        const row = await store.get(1);
        expect(row?.piOutcome).toBe("ok");
        expect(row?.resultReason).toBe(PI_VERIFY_REPAIR_CREDIT_SKIP_REASON);
        expect((row as unknown as { piTokensInput?: number }).piTokensInput).toBe(5);
      }
    );
  });

  test("verify repair credit exhaustion after an expired hold is a failed recovery (jumi#1413)", async () => {
    unsandboxed();
    await withTempDirs(
      ["jumi-pi-credit-rhome-", "jumi-pi-credit-rwork-", "jumi-pi-credit-rbare-", "jumi-pi-credit-rseed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        // The pool's six-hour hold expired an hour ago; this job is the one
        // ordinary recovery claimant.
        const seeded = await store.piPoolHolds.recordInitialHold("go-pool", Date.now() - 7 * 60 * 60 * 1000, 0);
        expect(seeded).toBeDefined();
        await store.enqueueIssue(makeIssueJob());
        const api = verifyApi("verify:\n  run: sh check.sh\n");
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const before = Date.now();
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: goDeployment(),
            piSeams: workerLoopbackSeams(
              [...EDIT_STEPS_PREFIX, { providerError: { status: 400, errorMessage: ANTHROPIC_CREDIT } }],
              {
                verifyRunScript: async () => ({ status: "failed", exitCode: 1, output: "still broken", durationMs: 1 }),
                prepareCheckout: cloneCheckout(bare!, "jumi/issue-12-fix-the-thing"),
              }
            ),
          },
          () => undefined
        );
        const after = Date.now();
        expect(tick).toBe("processed");
        const row = await store.get(1);
        expect(row?.resultReason).toBe(PI_VERIFY_REPAIR_CREDIT_SKIP_REASON);
        // The first turn completed, but the verify-repair turn supplied
        // confirmed credit exhaustion before settlement: one failed
        // recovery, twelve hours measured from that failure.
        const state = await store.piPoolHolds.getPoolState("go-pool");
        expect(state?.failedRecoveries).toBe(1);
        expect(state?.heldUntilMs).toBeGreaterThanOrEqual(before + 12 * 60 * 60 * 1000);
        expect(state?.heldUntilMs).toBeLessThanOrEqual(after + 12 * 60 * 60 * 1000);
        expect(state?.recoveryClaimId).toBeUndefined();
      }
    );
  });

  test("a completed recovery attempt clears the streak even though publication follows (jumi#1413)", async () => {
    unsandboxed();
    await withTempDirs(
      ["jumi-pi-credit-chome-", "jumi-pi-credit-cwork-", "jumi-pi-credit-cbare-", "jumi-pi-credit-cseed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.piPoolHolds.recordInitialHold("go-pool", Date.now() - 7 * 60 * 60 * 1000, 0);
        await store.enqueueIssue(makeIssueJob());
        const api = verifyApi(undefined);
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: goDeployment(),
            piSeams: workerLoopbackSeams([...EDIT_STEPS_PREFIX], {
              prepareCheckout: cloneCheckout(bare!, "jumi/issue-12-fix-the-thing"),
            }),
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(api.callsTo("createPullRequest")).toHaveLength(1);
        const state = await store.piPoolHolds.getPoolState("go-pool");
        expect(state?.heldUntilMs).toBeNull();
        expect(state?.failedRecoveries).toBe(0);
      }
    );
  });

  test("a locally thrown verify error carrying the phrase fires no credit observation at the tick", async () => {
    unsandboxed();
    await withTempDirs(
      ["jumi-pi-credit-thome2-", "jumi-pi-credit-twork2-", "jumi-pi-credit-tbare2-", "jumi-pi-credit-tseed2-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        const observations: PiJobCreditExhaustedObservation[] = [];
        const api = verifyApi("verify:\n  run: sh check.sh\n");
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        // The repair turn rejects locally with the exact phrase (see the
        // direct invokePiWorkerWithVerify test): quota-skip settlement is
        // retained, but the job seam must never fire.
        let failAuth = false;
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: goDeployment(),
            piSeams: workerLoopbackSeams(
              [...EDIT_STEPS_PREFIX],
              {
                onPiCreditExhausted: (observation) => observations.push(observation),
                verifyRunScript: async () => {
                  failAuth = true;
                  return { status: "failed", exitCode: 1, output: "still broken", durationMs: 1 };
                },
                prepareCheckout: cloneCheckout(bare!, "jumi/issue-12-fix-the-thing"),
              },
              { authThrowWhen: () => failAuth }
            ),
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(observations).toEqual([]);
        expect(api.callsTo("createPullRequest")).toHaveLength(0);
        const branches = Bun.spawnSync(["git", "-C", bare!, "branch", "--list", "jumi/issue-12-fix-the-thing"], {
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(String(branches.stdout).trim()).toBe("");
        const row = await store.get(1);
        expect(row?.piOutcome).toBe("ok");
        expect((row as unknown as { piTokensInput?: number }).piTokensInput).toBe(4);
      }
    );
  });

  test("follow-up verify resume returns the typed observation with its route and the quota-skip settlement", async () => {
    unsandboxed();
    await withTempDirs(
      ["jumi-pi-credit-fhome-", "jumi-pi-credit-fwork-", "jumi-pi-credit-fbare-", "jumi-pi-credit-fseed-"],
      async (_home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const workdir = join(work!, "checkout");
        git(process.cwd(), ["clone", "-q", bare!, workdir]);
        const deps = await makeLoopback([
          ...EDIT_STEPS_PREFIX,
          { providerError: { status: 400, errorMessage: ANTHROPIC_CREDIT } },
        ]);
        const outcome = await invokePiWorkerWithVerify({
          workdir,
          store: new WorkerResultStore(),
          intent: "follow-up",
          kind: "follow-up",
          workerPrompt: "fix it",
          deps,
          sandboxProbe: { available: true },
          timeoutMs: 60_000,
          logger: () => undefined,
          routeName: "pi-go-spark",
          activeVerify: { run: "sh check.sh", kinds: ["implement", "followup"] },
          verifyTimeoutMs: 10_000,
          verifyAttempts: 1,
          verifyRunScript: async () => ({ status: "failed", exitCode: 1, output: "still broken", durationMs: 1 }),
          log: () => undefined,
        });
        expect(outcome.creditExhausted).toEqual({ reason: PI_CREDIT_EXHAUSTED_REASON, route: "pi-go-spark" });
        expect(outcome.quotaSkip?.status).toBe("skipped");
        expect(outcome.quotaSkip?.reason).toBe(PI_VERIFY_REPAIR_CREDIT_SKIP_REASON);
        expect(outcome.adapterResult.kind).toBe("ok");
        expect(outcome.adapterResult.usage?.inputTokens).toBe(5);
      }
    );
  });

  test("a locally thrown verify error carrying the phrase settles as a quota skip with no typed credit reason", async () => {
    unsandboxed();
    await withTempDirs(
      ["jumi-pi-credit-thome-", "jumi-pi-credit-twork-", "jumi-pi-credit-tbare-", "jumi-pi-credit-tseed-"],
      async (_home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const workdir = join(work!, "checkout");
        git(process.cwd(), ["clone", "-q", bare!, workdir]);
        // The repair turn's prompt rejects locally (the fake provider's auth
        // plumbing throws the exact phrase) instead of ending in a final
        // provider failure: the quota-skip settlement is retained, but no
        // typed credit observation may be derived from the thrown text.
        let failAuth = false;
        const deps = await makeLoopback([...EDIT_STEPS_PREFIX], { authThrowWhen: () => failAuth });
        const outcome = await invokePiWorkerWithVerify({
          workdir,
          store: new WorkerResultStore(),
          intent: "follow-up",
          kind: "follow-up",
          workerPrompt: "fix it",
          deps,
          sandboxProbe: { available: true },
          timeoutMs: 60_000,
          logger: () => undefined,
          routeName: "pi-go-spark",
          activeVerify: { run: "sh check.sh", kinds: ["implement", "followup"] },
          verifyTimeoutMs: 10_000,
          verifyAttempts: 1,
          verifyRunScript: async () => {
            failAuth = true;
            return { status: "failed", exitCode: 1, output: "still broken", durationMs: 1 };
          },
          log: () => undefined,
        });
        expect(outcome.quotaSkip?.status).toBe("skipped");
        expect(outcome.creditExhausted).toBeUndefined();
        expect(outcome.adapterResult.kind).toBe("ok");
      }
    );
  });

  test("a verify resume quoting the phrase in healthy text leaves no observation and pushes the verified-or-failed work", async () => {
    unsandboxed();
    await withTempDirs(
      ["jumi-pi-credit-qhome-", "jumi-pi-credit-qwork-", "jumi-pi-credit-qbare-", "jumi-pi-credit-qseed-"],
      async (_home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const workdir = join(work!, "checkout");
        git(process.cwd(), ["clone", "-q", bare!, workdir]);
        const deps = await makeLoopback([
          ...EDIT_STEPS_PREFIX,
          { text: `the error said: ${ANTHROPIC_CREDIT} — fabricated helper output` },
        ]);
        const outcome = await invokePiWorkerWithVerify({
          workdir,
          store: new WorkerResultStore(),
          intent: "follow-up",
          kind: "follow-up",
          workerPrompt: "fix it",
          deps,
          sandboxProbe: { available: true },
          timeoutMs: 60_000,
          logger: () => undefined,
          routeName: "pi-go-spark",
          activeVerify: { run: "sh check.sh", kinds: ["implement", "followup"] },
          verifyTimeoutMs: 10_000,
          verifyAttempts: 1,
          verifyRunScript: async () => ({ status: "failed", exitCode: 1, output: "still broken", durationMs: 1 }),
          log: () => undefined,
        });
        expect(outcome.creditExhausted).toBeUndefined();
        expect(outcome.quotaSkip).toBeUndefined();
        expect(outcome.adapterResult.kind).toBe("ok");
      }
    );
  });

  test("implement verify repair with an Anthropic credit suffix settles with the fixed reason everywhere", async () => {
    unsandboxed();
    await withTempDirs(
      ["jumi-pi-credit-achome-", "jumi-pi-credit-acwork-", "jumi-pi-credit-acbare-", "jumi-pi-credit-acseed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const suffix = "DISTINCTIVE_ANTHROPIC_SUFFIX_1417";
        const rejection = `${ANTHROPIC_CREDIT} ${suffix}`;
        expect(rejection.length).toBeLessThan(500);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        const observations: PiJobCreditExhaustedObservation[] = [];
        const logs: string[] = [];
        const api = verifyApi("verify:\n  run: sh check.sh\n");
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        let depsCalls = 0;
        const seams = workerLoopbackSeams(
          [...EDIT_STEPS_PREFIX, { providerError: { status: 400, errorMessage: rejection } }],
          {
            onPiCreditExhausted: (observation) => observations.push(observation),
            verifyRunScript: async () => ({ status: "failed", exitCode: 1, output: "still broken", durationMs: 1 }),
            prepareCheckout: cloneCheckout(bare!, "jumi/issue-12-fix-the-thing"),
          }
        );
        const origSessionDeps = seams.sessionDepsFor;
        if (!origSessionDeps) throw new Error("loopback seams missing");
        seams.sessionDepsFor = async (route, sessionId) => {
          depsCalls += 1;
          return origSessionDeps(route, sessionId);
        };
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: goDeployment(),
            piSeams: seams,
          },
          (message) => logs.push(message)
        );
        expect(tick).toBe("processed");
        // One session only: the credit skip neither pushes nor hops.
        expect(depsCalls).toBe(1);
        expect(observations).toEqual([
          { reason: PI_CREDIT_EXHAUSTED_REASON, role: "implement", route: "pi-go-spark", fundingPool: "go-pool" },
        ]);
        expect(api.callsTo("createPullRequest")).toHaveLength(0);
        const branches = Bun.spawnSync(["git", "-C", bare!, "branch", "--list", "jumi/issue-12-fix-the-thing"], {
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(String(branches.stdout).trim()).toBe("");
        const row = await store.get(1);
        expect(row?.state).toBe("skipped");
        expect(row?.resultReason).toBe(PI_VERIFY_REPAIR_CREDIT_SKIP_REASON);
        expect(row?.error ?? null).toBeNull();
        expect(row?.piOutcome).toBe("ok");
        expect((row as unknown as { piTokensInput?: number }).piTokensInput).toBe(5);
        const intent = await store.provenance.getIntent(1);
        expect(intent?.status).toBe("abandoned");
        expect(intent?.error).toBe(PI_VERIFY_REPAIR_CREDIT_SKIP_REASON);
        const joinedLogs = logs.join("\n");
        expect(joinedLogs).toContain(PI_VERIFY_REPAIR_CREDIT_SKIP_REASON);
        expect(joinedLogs).not.toContain(suffix);
        expect(joinedLogs).not.toContain(rejection);
      }
    );
  });

  test("follow-up verify repair with an OpenCode Go credit suffix settles with the fixed reason everywhere", async () => {
    unsandboxed();
    await withTempDirs(
      ["jumi-pi-credit-fghome-", "jumi-pi-credit-fgwork-", "jumi-pi-credit-fgbare-", "jumi-pi-credit-fgseed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const realSha = gitOut(bare!, ["rev-parse", "feature"]);
        const suffix = "DISTINCTIVE_GO_SUFFIX_1417";
        const rejection = `Insufficient balance: account funds exhausted. ${suffix}`;
        expect(rejection.length).toBeLessThan(500);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(
          makeIssueJob({
            mode: "follow-up",
            prNumber: 19,
            headSha: realSha,
            trigger: {
              event: "comment",
              commentId: 101,
              sender: "alice",
              body: "please fix the typo in app.txt",
            },
          })
        );
        const observations: PiJobCreditExhaustedObservation[] = [];
        const logs: string[] = [];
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
          getRepoFile: async (_owner: string, repo: string) => {
            if (repo === "jumi-config" || repo === ".jumi") return { found: true as const, content: "{}\n" };
            return { found: true as const, content: "verify:\n  run: sh check.sh\n" };
          },
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open",
            html_url: "https://gitea.example/kirmanak/demo/pulls/19",
            user: { login: "alice" },
            head: {
              ref: "feature",
              sha: realSha,
              repo: { full_name: "kirmanak/demo", clone_url: "https://gitea.example/kirmanak/demo.git" },
            },
            base: { ref: "main", sha: realSha },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
          listIssueComments: async () =>
            [
              {
                id: 101,
                body: "please fix the typo in app.txt",
                user: { login: "alice" },
                created_at: "",
              },
            ] as never,
        } as never);
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        let depsCalls = 0;
        const seams = workerLoopbackSeams(
          [...EDIT_STEPS_PREFIX, { providerError: { status: 400, errorMessage: rejection } }],
          {
            onPiCreditExhausted: (observation) => observations.push(observation),
            verifyRunScript: async () => ({ status: "failed", exitCode: 1, output: "still broken", durationMs: 1 }),
            prepareCheckout: async (workdir: string) => {
              const { rm } = await import("node:fs/promises");
              await rm(workdir, { recursive: true, force: true });
              git(process.cwd(), ["clone", "-q", bare!, workdir]);
              git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
              return {
                branch: "feature",
                headSha: realSha,
                env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                cleanup: async () => undefined,
              };
            },
          }
        );
        const origSessionDeps = seams.sessionDepsFor;
        if (!origSessionDeps) throw new Error("loopback seams missing");
        seams.sessionDepsFor = async (route, sessionId) => {
          depsCalls += 1;
          return origSessionDeps(route, sessionId);
        };
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: goDeployment(),
            piSeams: seams,
          },
          (message) => logs.push(message)
        );
        expect(tick).toBe("processed");
        expect(depsCalls).toBe(1);
        expect(observations).toEqual([
          { reason: PI_CREDIT_EXHAUSTED_REASON, role: "follow-up", route: "pi-go-spark", fundingPool: "go-pool" },
        ]);
        expect(api.callsTo("createPullRequest")).toHaveLength(0);
        expect(api.callsTo("updatePullRequestBody")).toHaveLength(0);
        expect(gitOut(bare!, ["show", "feature:app.txt"])).toBe("broken");
        const row = await store.get(1);
        expect(row?.state).toBe("skipped");
        expect(row?.resultReason).toBe(PI_VERIFY_REPAIR_CREDIT_SKIP_REASON);
        expect(row?.error ?? null).toBeNull();
        expect(row?.piOutcome).toBe("ok");
        expect((row as unknown as { piTokensInput?: number }).piTokensInput).toBe(5);
        const intent = await store.provenance.getIntent(1);
        expect(intent?.status).toBe("abandoned");
        expect(intent?.error).toBe(PI_VERIFY_REPAIR_CREDIT_SKIP_REASON);
        const joinedLogs = logs.join("\n");
        expect(joinedLogs).toContain(PI_VERIFY_REPAIR_CREDIT_SKIP_REASON);
        expect(joinedLogs).not.toContain(suffix);
        expect(joinedLogs).not.toContain(rejection);
      }
    );
  });

  test("expired lease after a saved credit skip recovers the fixed reason on reclaim without another model call", async () => {
    unsandboxed();
    await withTempDirs(
      ["jumi-pi-credit-rhome-", "jumi-pi-credit-rwork-", "jumi-pi-credit-rbare-", "jumi-pi-credit-rseed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const suffix = "DISTINCTIVE_RECLAIM_SUFFIX_1417";
        const rejection = `${ANTHROPIC_CREDIT} ${suffix}`;
        expect(rejection.length).toBeLessThan(500);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        // Expire the lease immediately after the skip is saved, before the
        // tick's final settlement, leaving no overriding row error.
        const originalSave = store.saveResult.bind(store);
        let expired = false;
        store.saveResult = async (
          id: number,
          leasedBy: string,
          result: Parameters<MemoryReviewJobStore["saveResult"]>[2]
        ) => {
          await originalSave(id, leasedBy, result);
          if (!expired && result.kind === "skip") {
            expired = true;
            await store.expireLease(id, leasedBy);
          }
        };
        const observations: PiJobCreditExhaustedObservation[] = [];
        const logs: string[] = [];
        const api = verifyApi("verify:\n  run: sh check.sh\n");
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        let depsCalls = 0;
        const seams = workerLoopbackSeams(
          [...EDIT_STEPS_PREFIX, { providerError: { status: 400, errorMessage: rejection } }],
          {
            onPiCreditExhausted: (observation) => observations.push(observation),
            verifyRunScript: async () => ({ status: "failed", exitCode: 1, output: "still broken", durationMs: 1 }),
            prepareCheckout: cloneCheckout(bare!, "jumi/issue-12-fix-the-thing"),
          }
        );
        const origSessionDeps = seams.sessionDepsFor;
        if (!origSessionDeps) throw new Error("loopback seams missing");
        seams.sessionDepsFor = async (route, sessionId) => {
          depsCalls += 1;
          return origSessionDeps(route, sessionId);
        };
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: goDeployment(),
            piSeams: seams,
            heartbeatMs: 60_000,
          },
          (message) => logs.push(message)
        );
        expect(tick).toBe("processed");
        expect(expired).toBe(true);
        expect(depsCalls).toBe(1);
        expect(observations).toEqual([
          { reason: PI_CREDIT_EXHAUSTED_REASON, role: "implement", route: "pi-go-spark", fundingPool: "go-pool" },
        ]);
        const savedRow = await store.get(1);
        expect(savedRow?.state).toBe("leased");
        expect(savedRow?.resultReason).toBe(PI_VERIFY_REPAIR_CREDIT_SKIP_REASON);
        expect(savedRow?.error ?? null).toBeNull();
        expect(logs.join("\n")).not.toContain(suffix);
        expect(logs.join("\n")).not.toContain(rejection);
        const reclaimLogs: string[] = [];
        const summary = await reclaimExpiredWorkerJobs(store, 2, (message) => reclaimLogs.push(message), {
          api: api as never,
          botUsername: "jumi",
        });
        expect(summary).toEqual({ requeued: 0, published: 1 });
        // Recovery publishes the confirmed saved result without inference.
        expect(depsCalls).toBe(1);
        const commentBodies = [
          ...api.callsTo("createIssueComment").map((call) => String(call.args[3] ?? "")),
          ...api.callsTo("updateIssueComment").map((call) => String(call.args[3] ?? "")),
        ];
        expect(commentBodies.some((body) => body.includes(PI_VERIFY_REPAIR_CREDIT_SKIP_REASON))).toBe(true);
        expect(commentBodies.join("\n")).not.toContain(suffix);
        expect(commentBodies.join("\n")).not.toContain(rejection);
        expect(reclaimLogs.join("\n")).not.toContain(suffix);
        expect(reclaimLogs.join("\n")).not.toContain(rejection);
        const row = await store.get(1);
        // Current recovery state is preserved: the saved skip publishes as a
        // failed row on reclaim, still carrying only the fixed reason.
        expect(row?.state).toBe("failed");
        expect(row?.resultReason).toBe(PI_VERIFY_REPAIR_CREDIT_SKIP_REASON);
      }
    );
  });

  test("intent abandon failure does not block a credit-skip settlement", async () => {
    unsandboxed();
    await withTempDirs(
      ["jumi-pi-credit-ihome-", "jumi-pi-credit-iwork-", "jumi-pi-credit-ibare-", "jumi-pi-credit-iseed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const suffix = "DISTINCTIVE_INTENT_SUFFIX_1417";
        const rejection = `${ANTHROPIC_CREDIT} ${suffix}`;
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        const provenance = store.provenance as unknown as {
          abandonIntent: (jobId: number, reason?: string) => Promise<void>;
        };
        provenance.abandonIntent = async () => {
          throw new Error("intent store unavailable");
        };
        const observations: PiJobCreditExhaustedObservation[] = [];
        const logs: string[] = [];
        const api = verifyApi("verify:\n  run: sh check.sh\n");
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: goDeployment(),
            piSeams: workerLoopbackSeams(
              [...EDIT_STEPS_PREFIX, { providerError: { status: 400, errorMessage: rejection } }],
              {
                onPiCreditExhausted: (observation) => observations.push(observation),
                verifyRunScript: async () => ({ status: "failed", exitCode: 1, output: "still broken", durationMs: 1 }),
                prepareCheckout: cloneCheckout(bare!, "jumi/issue-12-fix-the-thing"),
              }
            ),
          },
          (message) => logs.push(message)
        );
        expect(tick).toBe("processed");
        expect(observations).toEqual([
          { reason: PI_CREDIT_EXHAUSTED_REASON, role: "implement", route: "pi-go-spark", fundingPool: "go-pool" },
        ]);
        expect(api.callsTo("createPullRequest")).toHaveLength(0);
        const row = await store.get(1);
        expect(row?.state).toBe("skipped");
        expect(row?.resultReason).toBe(PI_VERIFY_REPAIR_CREDIT_SKIP_REASON);
        expect((row as unknown as { piTokensInput?: number }).piTokensInput).toBe(5);
        // The stub really fired (settlement logged it) yet never blocked the
        // skipped settlement above; the intent simply stays pending.
        expect(logs.join("\n")).toContain("provenance abandon unavailable");
        expect(logs.join("\n")).not.toContain(suffix);
        expect(logs.join("\n")).not.toContain(rejection);
        const intent = await store.provenance.getIntent(1);
        expect(intent?.status).toBe("pending");
      }
    );
  });

  test("balance phrase in failed verify output alone yields no credit observation or skip for a healthy repair", async () => {
    unsandboxed();
    await withTempDirs(
      ["jumi-pi-credit-vohome-", "jumi-pi-credit-vowork-", "jumi-pi-credit-vobare-", "jumi-pi-credit-voseed-"],
      async (_home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const workdir = join(work!, "checkout");
        git(process.cwd(), ["clone", "-q", bare!, workdir]);
        const suffix = "DISTINCTIVE_VERIFY_OUTPUT_SUFFIX_1417";
        const deps = await makeLoopback([
          ...EDIT_STEPS_PREFIX,
          { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "intermediate", newText: "fixed" }] } },
          { text: "repair done" },
        ]);
        let verifyCalls = 0;
        const outcome = await invokePiWorkerWithVerify({
          workdir,
          store: new WorkerResultStore(),
          intent: "follow-up",
          kind: "follow-up",
          workerPrompt: "fix it",
          deps,
          sandboxProbe: { available: true },
          timeoutMs: 60_000,
          logger: () => undefined,
          routeName: "pi-go-spark",
          activeVerify: { run: "sh check.sh", kinds: ["implement", "followup"] },
          verifyTimeoutMs: 10_000,
          verifyAttempts: 1,
          verifyRunScript: async () => {
            verifyCalls += 1;
            return verifyCalls === 1
              ? { status: "failed", exitCode: 1, output: `${ANTHROPIC_CREDIT} ${suffix}`, durationMs: 1 }
              : { status: "ok", exitCode: 0, output: "ok", durationMs: 1 };
          },
          log: () => undefined,
        });
        expect(verifyCalls).toBe(2);
        expect(outcome.creditExhausted).toBeUndefined();
        expect(outcome.quotaSkip).toBeUndefined();
        expect(outcome.adapterResult.kind).toBe("ok");
        expect(outcome.adapterResult.usage?.inputTokens).toBe(6);
        expect((await readFile(join(workdir, "app.txt"), "utf8")).trim()).toBe("fixed");
      }
    );
  });
});
