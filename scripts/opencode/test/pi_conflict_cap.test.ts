import { describe, expect } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { readConflictLatch } from "../src/conflict.ts";
import { makeIssueApi } from "../src/forge_fake.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import type { IssueApi } from "../src/ports.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { processWorkerTick } from "../src/worker.ts";
import { forEachForge } from "./fakes/forge.ts";
import { makeIssueJob, makeWorkerConfig } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs } from "./harness/temp.ts";

function piDeployment() {
  return {
    mode: "pi" as const,
    catalog: {
      "pi-go-spark": {
        provider: "opencode-go",
        model: "muse-spark-1.3-contributor",
        endpoint: "https://opencode.ai/zen/go/v1",
        fundingPool: "go-pool",
        payer: "go-subscription",
        credentialRef: "env:EXAMPLE_GO_KEY",
        scopes: ["public"],
        sku: "contributor",
      },
    },
    allowlist: ["pi-go-spark"],
  };
}

type ScriptStep =
  | { tool: string; args: Record<string, unknown> }
  | { text: string }
  | { providerError: { status?: number; errorMessage: string } };

async function makeLoopback(steps: ScriptStep[]) {
  const queue = [...steps];
  const api = {
    streamSimple(model: never, _context: never) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        const next: ScriptStep | { text: string } = queue.shift() ?? { text: "done" };
        if ("providerError" in next) {
          const spec = (next as { providerError: { status?: number; errorMessage: string } }).providerError;
          const msg = {
            role: "assistant",
            content: [{ type: "text", text: spec.errorMessage }],
            api: (model as unknown as { api: string }).api,
            provider: (model as unknown as { provider: string }).provider,
            model: (model as unknown as { id: string }).id,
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
            content: [{ type: "text", text: (next as { text: string }).text }],
            api: (model as unknown as { api: string }).api,
            provider: (model as unknown as { provider: string }).provider,
            model: (model as unknown as { id: string }).id,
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
        const step = next as { tool: string; args: Record<string, unknown> };
        const msg = {
          role: "assistant",
          content: [{ type: "toolCall", id: `call-${Date.now()}`, name: step.tool, arguments: step.args }],
          api: (model as unknown as { api: string }).api,
          provider: (model as unknown as { provider: string }).provider,
          model: (model as unknown as { id: string }).id,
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
    stream(m: never, c: never) {
      return (this as unknown as { streamSimple: (m: never, c: never) => never }).streamSimple(m, c);
    },
  };
  const provider = createProvider({
    id: "loop",
    name: "loop",
    models: [
      {
        id: "loop-1",
        name: "loop",
        api: "openai-completions",
        provider: "loop",
        baseUrl: "http://127.0.0.1/",
        input: [],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 16000,
        maxTokens: 1000,
      },
    ],
    auth: { apiKey: { name: "loop", resolve: async () => ({ auth: { type: "apiKey", key: "k" }, source: "test" }) } },
    api: api as never,
  } as never);
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false } as never);
  (runtime as unknown as { registerNativeProvider: (p: unknown) => void }).registerNativeProvider(provider);
  const model = runtime.getModel("loop", "loop-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

function loopbackSeams(steps: ScriptStep[], onSession?: () => void): PiJobSeams {
  return {
    sandboxAvailable: true,
    sessionDepsFor: async () => {
      onSession?.();
      const { runtime, model } = await makeLoopback(steps);
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
    },
  };
}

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
    env: (env ?? process.env) as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
  return String(proc.stdout).trim();
}

function piGitEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? "/tmp",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ALLOW_PROTOCOL: "file",
  };
}

async function seedConflictBare(bare: string, seed: string): Promise<void> {
  const env = piGitEnv();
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

function resolveSteps(): ScriptStep[] {
  return [
    { tool: "write", args: { path: "app.txt", content: "resolved\n" } },
    { tool: "jumi_set_pr_body", args: { markdown: "resolved" } },
    { tool: "jumi_set_handoff", args: { notes: "resolved" } },
  ];
}

function unresolvedSteps(): ScriptStep[] {
  return [
    { tool: "write", args: { path: "other.txt", content: "unrelated\n" } },
    { tool: "jumi_set_pr_body", args: { markdown: "touched" } },
    { tool: "jumi_set_handoff", args: { notes: "left" } },
  ];
}

describe("pi conflict cap", () => {
  forEachForge("genuine failure below cap records round/pair/marker/latch", (preset) => {
    let restore: (() => void) | undefined;
    try {
      restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      return withTempDirs(["h-", "w-", "b-", "s-"], async (home, work, bare, seed) => {
        await seedConflictBare(bare!, seed!);
        const env = piGitEnv();
        const realHead = gitOut(bare!, ["rev-parse", "feature"], env);
        const realBase = gitOut(bare!, ["rev-parse", "main"], env);
        const before = realHead;
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: realHead }));
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "d",
            html_url: "x",
            clone_url: "x",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open" as const,
            html_url: "x",
            user: { login: "alice" },
            head: { ref: "feature", sha: realHead, repo: { full_name: "demo", clone_url: "x" } },
            base: { ref: "main", sha: realBase },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
        });
        (api as unknown as { capabilities: unknown }).capabilities = preset.capabilities;
        const config = makeWorkerConfig({
          workdir: work!,
          home: home!,
          harnessMode: "pi",
          forge: preset.name as "gitea",
        });
        let sessions = 0;
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "w1",
          {
            piDeployment: piDeployment() as never,
            piSeams: {
              ...loopbackSeams(unresolvedSteps(), () => sessions++),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir], env);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"], env);
                return { branch: "feature", env, cleanup: async () => undefined };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(gitOut(bare!, ["rev-parse", "feature"], env)).toBe(before);
        const row = await store.get(1);
        expect(row?.state).toBe("succeeded");
        expect(row?.resultReason).toBe("stuck");
        expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBe(
          "stuck: cannot resolve conflicts"
        );
        const c = await readConflictLatch(store.skipLatches, { owner: "kirmanak", repo: "demo", issueNumber: 12 });
        expect(c.round).toBe(1);
        expect(c.mergeDefaultFailed).toMatchObject({ prNumber: 19 });
        expect(sessions).toBe(1);
      });
    } finally {
      restore?.();
    }
  });

  forEachForge("ceiling zero blocks without a session", (preset) => {
    let restore: (() => void) | undefined;
    try {
      restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      return withTempDirs(["h-", "w-", "b-", "s-"], async (home, work, bare, seed) => {
        await seedConflictBare(bare!, seed!);
        const env = piGitEnv();
        const realHead = gitOut(bare!, ["rev-parse", "feature"], env);
        const realBase = gitOut(bare!, ["rev-parse", "main"], env);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: realHead }));
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "d",
            html_url: "x",
            clone_url: "x",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open" as const,
            html_url: "x",
            user: { login: "alice" },
            head: { ref: "feature", sha: realHead, repo: { full_name: "demo", clone_url: "x" } },
            base: { ref: "main", sha: realBase },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
        });
        (api as unknown as { capabilities: unknown }).capabilities = preset.capabilities;
        const config = makeWorkerConfig({
          workdir: work!,
          home: home!,
          harnessMode: "pi",
          forge: preset.name as "gitea",
          maxConflictRounds: 0,
        });
        let sessions = 0;
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "w1",
          {
            piDeployment: piDeployment() as never,
            piSeams: {
              ...loopbackSeams(resolveSteps(), () => sessions++),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir], env);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"], env);
                return { branch: "feature", env, cleanup: async () => undefined };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(sessions).toBe(0);
        const row = await store.get(1);
        expect(row?.state).toBe("succeeded");
        expect(row?.resultReason).toBe("stuck");
        expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toMatch(
          /cannot resolve conflicts \(0\/0 conflict rounds\)/
        );
        const c = await readConflictLatch(store.skipLatches, { owner: "kirmanak", repo: "demo", issueNumber: 12 });
        expect(c.round).toBe(0);
        expect(c.mergeDefaultFailed).toBeUndefined();
      });
    } finally {
      restore?.();
    }
  });

  forEachForge("same-pair suppression skips without a session", (preset) => {
    let restore: (() => void) | undefined;
    try {
      restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      return withTempDirs(["h-", "w-", "b-", "s-"], async (home, work, bare, seed) => {
        await seedConflictBare(bare!, seed!);
        const env = piGitEnv();
        const realHead = gitOut(bare!, ["rev-parse", "feature"], env);
        const realBase = gitOut(bare!, ["rev-parse", "main"], env);
        const store = new MemoryReviewJobStore();
        await store.skipLatches.put(
          { owner: "kirmanak", repo: "demo", issueNumber: 12 },
          {
            conflict: {
              prNumber: 19,
              round: 1,
              lastHeadSha: realHead,
              lastBaseSha: realBase,
              updatedAt: new Date().toISOString(),
            },
          }
        );
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: realHead }));
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "d",
            html_url: "x",
            clone_url: "x",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open" as const,
            html_url: "x",
            user: { login: "alice" },
            head: { ref: "feature", sha: realHead, repo: { full_name: "demo", clone_url: "x" } },
            base: { ref: "main", sha: realBase },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
        });
        (api as unknown as { capabilities: unknown }).capabilities = preset.capabilities;
        const config = makeWorkerConfig({
          workdir: work!,
          home: home!,
          harnessMode: "pi",
          forge: preset.name as "gitea",
        });
        let sessions = 0;
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "w1",
          {
            piDeployment: piDeployment() as never,
            piSeams: {
              ...loopbackSeams(resolveSteps(), () => sessions++),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir], env);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"], env);
                return { branch: "feature", env, cleanup: async () => undefined };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(sessions).toBe(0);
        const row = await store.get(1);
        expect(row?.resultReason).toMatch(/same head and base already attempted/);
        const c = await readConflictLatch(store.skipLatches, { owner: "kirmanak", repo: "demo", issueNumber: 12 });
        expect(c.round).toBe(1);
      });
    } finally {
      restore?.();
    }
  });

  forEachForge("resolving push resets round and keeps attempted pair", (preset) => {
    let restore: (() => void) | undefined;
    try {
      restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      return withTempDirs(["h-", "w-", "b-", "s-"], async (home, work, bare, seed) => {
        await seedConflictBare(bare!, seed!);
        const env = piGitEnv();
        const realHead = gitOut(bare!, ["rev-parse", "feature"], env);
        const realBase = gitOut(bare!, ["rev-parse", "main"], env);
        const store = new MemoryReviewJobStore();
        await store.skipLatches.put(
          { owner: "kirmanak", repo: "demo", issueNumber: 12 },
          {
            conflict: {
              prNumber: 19,
              round: 1,
              lastHeadSha: "other-head",
              lastBaseSha: "other-base",
              updatedAt: new Date().toISOString(),
            },
          }
        );
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: realHead }));
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "d",
            html_url: "x",
            clone_url: "x",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open" as const,
            html_url: "x",
            user: { login: "alice" },
            head: { ref: "feature", sha: realHead, repo: { full_name: "demo", clone_url: "x" } },
            base: { ref: "main", sha: realBase },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
        });
        (api as unknown as { capabilities: unknown }).capabilities = preset.capabilities;
        const config = makeWorkerConfig({
          workdir: work!,
          home: home!,
          harnessMode: "pi",
          forge: preset.name as "gitea",
        });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "w1",
          {
            piDeployment: piDeployment() as never,
            piSeams: {
              ...loopbackSeams(resolveSteps()),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir], env);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"], env);
                return { branch: "feature", env, cleanup: async () => undefined };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(gitOut(bare!, ["log", "--oneline", "feature"], env)).toContain("Fix the thing");
        const after = await readConflictLatch(store.skipLatches, { owner: "kirmanak", repo: "demo", issueNumber: 12 });
        expect(after.round).toBe(0);
        expect(after.mergeDefaultFailed).toBeUndefined();
      });
    } finally {
      restore?.();
    }
  });

  forEachForge("merge throws count on second throw then cap", (preset) => {
    let restore: (() => void) | undefined;
    try {
      restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      return withTempDirs(["h-", "w-", "b-", "s-"], async (home, work, bare, seed) => {
        await seedConflictBare(bare!, seed!);
        const env = piGitEnv();
        const realHead = gitOut(bare!, ["rev-parse", "feature"], env);
        const realBase = gitOut(bare!, ["rev-parse", "main"], env);
        const store = new MemoryReviewJobStore();
        const apiFor = () => {
          const api = makeIssueApi({
            getRepo: async () => ({
              name: "demo",
              full_name: "d",
              html_url: "x",
              clone_url: "x",
              default_branch: "main",
              owner: { login: "kirmanak" },
              private: false,
            }),
            getPR: async () => ({
              number: 19,
              title: "t",
              body: "b",
              state: "open" as const,
              html_url: "x",
              user: { login: "alice" },
              head: { ref: "feature", sha: realHead, repo: { full_name: "demo", clone_url: "x" } },
              base: { ref: "main", sha: realBase },
              merged: false,
              created_at: "",
              updated_at: "",
            }),
          });
          (api as unknown as { capabilities: unknown }).capabilities = preset.capabilities;
          return api;
        };
        const config = makeWorkerConfig({
          workdir: work!,
          home: home!,
          harnessMode: "pi",
          forge: preset.name as "gitea",
          maxConflictRounds: 1,
        });
        const dirtyCheckout = async (workdir: string) => {
          await rm(workdir, { recursive: true, force: true });
          git(process.cwd(), ["clone", "-q", bare!, workdir], env);
          git(workdir, ["checkout", "-qB", "feature", "origin/feature"], env);
          await writeFile(join(workdir, "app.txt"), "dirty local\n");
          return { branch: "feature", env, cleanup: async () => undefined };
        };
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: realHead }));
        let s1 = 0;
        await processWorkerTick(
          store,
          config,
          apiFor() as unknown as IssueApi,
          "w1",
          {
            piDeployment: piDeployment() as never,
            piSeams: { ...loopbackSeams(resolveSteps(), () => s1++), prepareCheckout: dirtyCheckout },
          },
          () => undefined
        );
        expect(s1).toBe(0);
        let c = await readConflictLatch(store.skipLatches, { owner: "kirmanak", repo: "demo", issueNumber: 12 });
        expect(c.round).toBe(0);
        expect(c.mergeThrow?.headSha).not.toBe("");
        const { handlePiConflictThrowForJob } = await import("../src/pi_conflict_cap.ts");
        const api2 = apiFor();
        await handlePiConflictThrowForJob(
          {
            kind: "conflict",
            owner: "kirmanak",
            repo: "demo",
            issueNumber: 12,
            prNumber: 19,
            config: { home: home!, botUsername: "jumi", giteaToken: "bot-token" },
            skipLatches: store.skipLatches,
            api: api2,
          },
          { headSha: c.mergeThrow!.headSha, baseSha: c.mergeThrow!.baseSha },
          false,
          new Error("resolver boom beta different")
        );
        c = await readConflictLatch(store.skipLatches, { owner: "kirmanak", repo: "demo", issueNumber: 12 });
        expect(c.round).toBe(1);
        expect(c.mergeThrow).toBeUndefined();
        const capStore = new MemoryReviewJobStore();
        await capStore.skipLatches.put(
          { owner: "kirmanak", repo: "demo", issueNumber: 12 },
          {
            conflict: {
              prNumber: 19,
              round: 1,
              lastHeadSha: realHead,
              lastBaseSha: realBase,
              updatedAt: new Date().toISOString(),
            },
          }
        );
        await capStore.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: realHead }));
        let s3 = 0;
        const t3 = await processWorkerTick(
          capStore,
          config,
          apiFor() as unknown as IssueApi,
          "w1",
          {
            piDeployment: piDeployment() as never,
            piSeams: { ...loopbackSeams(resolveSteps(), () => s3++), prepareCheckout: dirtyCheckout },
          },
          () => undefined
        );
        expect(t3).toBe("processed");
        expect(s3).toBe(0);
        expect((await capStore.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toMatch(
          /cannot resolve conflicts \(1\/1 conflict rounds\)/
        );
      });
    } finally {
      restore?.();
    }
  });

  forEachForge("inherited and lowered limit caps, deployment clamp wins", (preset) => {
    let restore: (() => void) | undefined;
    try {
      restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      return withTempDirs(["h-", "w-", "b-", "s-"], async (home, work, bare, seed) => {
        await seedConflictBare(bare!, seed!);
        const env = piGitEnv();
        const realHead = gitOut(bare!, ["rev-parse", "feature"], env);
        const realBase = gitOut(bare!, ["rev-parse", "main"], env);
        const mkApi = (roundsYaml: string) => {
          const api = makeIssueApi({
            getRepo: async () => ({
              name: "demo",
              full_name: "d",
              html_url: "x",
              clone_url: "x",
              default_branch: "main",
              owner: { login: "kirmanak" },
              private: false,
            }),
            getRepoFile: async () => ({ found: true, content: roundsYaml }),
            getPR: async () => ({
              number: 19,
              title: "t",
              body: "b",
              state: "open" as const,
              html_url: "x",
              user: { login: "alice" },
              head: { ref: "feature", sha: realHead, repo: { full_name: "demo", clone_url: "x" } },
              base: { ref: "main", sha: realBase },
              merged: false,
              created_at: "",
              updated_at: "",
            }),
          });
          (api as unknown as { capabilities: unknown }).capabilities = preset.capabilities;
          return api;
        };
        const checkout = async (workdir: string) => {
          await rm(workdir, { recursive: true, force: true });
          git(process.cwd(), ["clone", "-q", bare!, workdir], env);
          git(workdir, ["checkout", "-qB", "feature", "origin/feature"], env);
          return { branch: "feature", env, cleanup: async () => undefined };
        };
        const lowStore = new MemoryReviewJobStore();
        await lowStore.skipLatches.put(
          { owner: "kirmanak", repo: "demo", issueNumber: 12 },
          {
            conflict: {
              prNumber: 19,
              round: 1,
              lastHeadSha: "h",
              lastBaseSha: "b",
              updatedAt: new Date().toISOString(),
            },
          }
        );
        await lowStore.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: realHead }));
        const lowConfig = makeWorkerConfig({
          workdir: work!,
          home: home!,
          harnessMode: "pi",
          forge: preset.name as "gitea",
          maxConflictRounds: 3,
        });
        let sLow2 = 0;
        await processWorkerTick(
          lowStore,
          lowConfig,
          mkApi("max_conflict_rounds: 1\n") as unknown as IssueApi,
          "w1",
          {
            piDeployment: piDeployment() as never,
            piSeams: { ...loopbackSeams(resolveSteps(), () => sLow2++), prepareCheckout: checkout },
          },
          () => undefined
        );
        expect(sLow2).toBe(0);
        expect((await lowStore.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toMatch(/1\/1 conflict rounds/);
        const clampStore = new MemoryReviewJobStore();
        await clampStore.skipLatches.put(
          { owner: "kirmanak", repo: "demo", issueNumber: 12 },
          {
            conflict: {
              prNumber: 19,
              round: 1,
              lastHeadSha: "h",
              lastBaseSha: "b",
              updatedAt: new Date().toISOString(),
            },
          }
        );
        await clampStore.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: realHead }));
        let sClamp = 0;
        await processWorkerTick(
          clampStore,
          lowConfig,
          mkApi("max_conflict_rounds: 99\n") as unknown as IssueApi,
          "w1",
          {
            piDeployment: piDeployment() as never,
            piSeams: { ...loopbackSeams(resolveSteps(), () => sClamp++), prepareCheckout: checkout },
          },
          () => undefined
        );
        expect(sClamp).toBe(1);
      });
    } finally {
      restore?.();
    }
  });

  forEachForge("base movement after validation consumes nothing", (preset) => {
    let restore: (() => void) | undefined;
    try {
      restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      return withTempDirs(["h-", "w-", "b-", "s-"], async (home, work, bare, seed) => {
        await seedConflictBare(bare!, seed!);
        const env = piGitEnv();
        const realHead = gitOut(bare!, ["rev-parse", "feature"], env);
        const realBase = gitOut(bare!, ["rev-parse", "main"], env);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: realHead }));
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "d",
            html_url: "x",
            clone_url: "x",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open" as const,
            html_url: "x",
            user: { login: "alice" },
            head: { ref: "feature", sha: realHead, repo: { full_name: "demo", clone_url: "x" } },
            base: { ref: "main", sha: realBase },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
        });
        (api as unknown as { capabilities: unknown }).capabilities = preset.capabilities;
        const config = makeWorkerConfig({
          workdir: work!,
          home: home!,
          harnessMode: "pi",
          forge: preset.name as "gitea",
        });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "w1",
          {
            piDeployment: piDeployment() as never,
            piSeams: {
              ...loopbackSeams(resolveSteps()),
              onWorkerPrompt: () => {
                git(bare!, ["checkout", "-q", "main"], env);
                git(bare!, ["commit", "-q", "--allow-empty", "-m", "advance"], env);
              },
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir], env);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"], env);
                return { branch: "feature", env, cleanup: async () => undefined };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        const c = await readConflictLatch(store.skipLatches, { owner: "kirmanak", repo: "demo", issueNumber: 12 });
        expect(c.round).toBe(0);
        expect(c.mergeDefaultFailed).toBeUndefined();
        expect((await store.readIssueSkipLatch("kirmanak", "demo", 12)).skipReason).toBeNull();
      });
    } finally {
      restore?.();
    }
  });

  forEachForge("failed admission read runs no model", (preset) => {
    let restore: (() => void) | undefined;
    try {
      restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      return withTempDirs(["h-", "w-", "b-", "s-"], async (home, work, bare, seed) => {
        await seedConflictBare(bare!, seed!);
        const env = piGitEnv();
        const realHead = gitOut(bare!, ["rev-parse", "feature"], env);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: realHead }));
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "d",
            html_url: "x",
            clone_url: "x",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => {
            throw new Error("forge down");
          },
        });
        (api as unknown as { capabilities: unknown }).capabilities = preset.capabilities;
        const config = makeWorkerConfig({
          workdir: work!,
          home: home!,
          harnessMode: "pi",
          forge: preset.name as "gitea",
        });
        let sessions = 0;
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "w1",
          {
            piDeployment: piDeployment() as never,
            piSeams: {
              ...loopbackSeams(resolveSteps(), () => sessions++),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir], env);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"], env);
                return { branch: "feature", env, cleanup: async () => undefined };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(sessions).toBe(0);
        const row = await store.get(1);
        expect(row?.state).not.toBe("succeeded");
      });
    } finally {
      restore?.();
    }
  });

  forEachForge("failed outcome write surfaces without successful accounting", (preset) => {
    let restore: (() => void) | undefined;
    try {
      restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      return withTempDirs(["h-", "w-", "b-", "s-"], async (home, work, bare, seed) => {
        await seedConflictBare(bare!, seed!);
        const env = piGitEnv();
        const realHead = gitOut(bare!, ["rev-parse", "feature"], env);
        const realBase = gitOut(bare!, ["rev-parse", "main"], env);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: realHead }));
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "d",
            html_url: "x",
            clone_url: "x",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open" as const,
            html_url: "x",
            user: { login: "alice" },
            head: { ref: "feature", sha: realHead, repo: { full_name: "demo", clone_url: "x" } },
            base: { ref: "main", sha: realBase },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
          createIssueComment: async () => {
            throw new Error("sticky down");
          },
          updateIssueComment: async () => {
            throw new Error("sticky down");
          },
        });
        (api as unknown as { capabilities: unknown }).capabilities = preset.capabilities;
        const config = makeWorkerConfig({
          workdir: work!,
          home: home!,
          harnessMode: "pi",
          forge: preset.name as "gitea",
        });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "w1",
          {
            piDeployment: piDeployment() as never,
            piSeams: {
              ...loopbackSeams(unresolvedSteps()),
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir], env);
                git(workdir, ["checkout", "-qB", "feature", "origin/feature"], env);
                return { branch: "feature", env, cleanup: async () => undefined };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        const row = await store.get(1);
        expect(row?.state).not.toBe("succeeded");
      });
    } finally {
      restore?.();
    }
  });

  forEachForge("conflict wake under follow-up cap reaches decision, counted cap blocks, no notice", (preset) => {
    let restore: (() => void) | undefined;
    try {
      restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      return withTempDirs(["h-", "w-", "b-", "s-"], async (home, work, bare, seed) => {
        await seedConflictBare(bare!, seed!);
        const env = piGitEnv();
        const realHead = gitOut(bare!, ["rev-parse", "feature"], env);
        const realBase = gitOut(bare!, ["rev-parse", "main"], env);
        const mkApi = () => {
          const api = makeIssueApi({
            getRepo: async () => ({
              name: "demo",
              full_name: "d",
              html_url: "x",
              clone_url: "x",
              default_branch: "main",
              owner: { login: "kirmanak" },
              private: false,
            }),
            getPR: async () => ({
              number: 19,
              title: "t",
              body: "b",
              state: "open" as const,
              html_url: "x",
              user: { login: "alice" },
              head: { ref: "feature", sha: realHead, repo: { full_name: "demo", clone_url: "x" } },
              base: { ref: "main", sha: realBase },
              merged: false,
              created_at: "",
              updated_at: "",
            }),
            listIssueComments: async () => [
              { id: 101, body: "please fix", user: { login: "alice" }, created_at: "", updated_at: "" },
            ],
          });
          (api as unknown as { capabilities: unknown }).capabilities = preset.capabilities;
          return api;
        };
        const checkout = async (workdir: string) => {
          await rm(workdir, { recursive: true, force: true });
          git(process.cwd(), ["clone", "-q", bare!, workdir], env);
          git(workdir, ["checkout", "-qB", "feature", "origin/feature"], env);
          return { branch: "feature", env, cleanup: async () => undefined };
        };
        const followCapStore = new MemoryReviewJobStore();
        await followCapStore.skipLatches.put(
          { owner: "kirmanak", repo: "demo", issueNumber: 12 },
          {
            followup: {
              prNumber: 19,
              round: 3,
              lastHeadSha: "x",
              handledCommentIds: [],
              handledReviewIds: [],
              handledReviewFindings: [],
              updatedAt: new Date().toISOString(),
            },
          }
        );
        await followCapStore.setIssueSkipReason("kirmanak", "demo", 12, "stuck: too many follow-up rounds");
        await followCapStore.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: realHead }));
        let sFollowCap = 0;
        const tFollowCap = await processWorkerTick(
          followCapStore,
          makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi", forge: preset.name as "gitea" }),
          mkApi() as unknown as IssueApi,
          "w1",
          {
            piDeployment: piDeployment() as never,
            piSeams: { ...loopbackSeams(resolveSteps(), () => sFollowCap++), prepareCheckout: checkout },
          },
          () => undefined
        );
        expect(tFollowCap).toBe("processed");
        expect(sFollowCap).toBe(1);
        const conflictCapStore = new MemoryReviewJobStore();
        await conflictCapStore.skipLatches.put(
          { owner: "kirmanak", repo: "demo", issueNumber: 12 },
          {
            conflict: {
              prNumber: 19,
              round: 3,
              lastHeadSha: "h",
              lastBaseSha: "b",
              updatedAt: new Date().toISOString(),
            },
          }
        );
        await conflictCapStore.setIssueSkipReason(
          "kirmanak",
          "demo",
          12,
          "stuck: cannot resolve conflicts (3/3 conflict rounds)"
        );
        await conflictCapStore.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: realHead }));
        let sConflictCap = 0;
        const apiCap = mkApi();
        await processWorkerTick(
          conflictCapStore,
          makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi", forge: preset.name as "gitea" }),
          apiCap as unknown as IssueApi,
          "w1",
          {
            piDeployment: piDeployment() as never,
            piSeams: { ...loopbackSeams(resolveSteps(), () => sConflictCap++), prepareCheckout: checkout },
          },
          () => undefined
        );
        expect(sConflictCap).toBe(0);
        const notices = [...apiCap.callsTo("createIssueComment"), ...apiCap.callsTo("updateIssueComment")]
          .map((c) => String(c.args.at(-1) ?? ""))
          .join("\n");
        expect(notices).not.toMatch(/did not act/);
      });
    } finally {
      restore?.();
    }
  });

  forEachForge("marked Pi failure with clean proof recovers without resolver", (preset) => {
    let restore: (() => void) | undefined;
    try {
      restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      return withTempDirs(["h-", "w-", "b-", "s-"], async (home, work, bare, seed) => {
        await seedConflictBare(bare!, seed!);
        const env = piGitEnv();
        const realHead = gitOut(bare!, ["rev-parse", "feature"], env);
        const realBase = gitOut(bare!, ["rev-parse", "main"], env);
        const failedHead = "a".repeat(40);
        const failedBase = "b".repeat(40);
        const store = new MemoryReviewJobStore();
        await store.setIssueSkipReason("kirmanak", "demo", 12, "stuck: cannot resolve conflicts");
        await store.skipLatches.put(
          { owner: "kirmanak", repo: "demo", issueNumber: 12 },
          {
            conflict: {
              prNumber: 19,
              round: 1,
              lastHeadSha: failedHead,
              lastBaseSha: failedBase,
              updatedAt: new Date().toISOString(),
              mergeDefaultFailed: { prNumber: 19, headSha: failedHead, baseSha: failedBase },
            },
          }
        );
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: realHead }));
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "d",
            html_url: "x",
            clone_url: "x",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open" as const,
            html_url: "x",
            user: { login: "alice" },
            head: { ref: "feature", sha: realHead, repo: { full_name: "demo", clone_url: "x" } },
            base: { ref: "main", sha: realBase },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
          listOpenPulls: async () => [
            {
              number: 19,
              title: "t",
              body: "b",
              state: "open" as const,
              html_url: "x",
              user: { login: "alice" },
              head: { ref: "feature", sha: realHead, repo: { full_name: "kirmanak/demo", clone_url: "x" } },
              base: { ref: "main", sha: realBase },
              merged: false,
              created_at: "",
              updated_at: "",
            },
          ],
          getIssue: async () => ({
            number: 12,
            title: "t",
            body: "b",
            state: "open" as const,
            html_url: "x",
            user: { login: "alice" },
            created_at: "",
            updated_at: "",
          }),
        });
        (api as unknown as { capabilities: unknown }).capabilities = preset.capabilities;
        const config = makeWorkerConfig({
          workdir: work!,
          home: home!,
          harnessMode: "pi",
          forge: preset.name as "gitea",
        });
        let sessions = 0;
        const checkout = async (workdir: string) => {
          await rm(workdir, { recursive: true, force: true });
          git(process.cwd(), ["clone", "-q", bare!, workdir], env);
          git(workdir, ["checkout", "-qB", "feature", "origin/feature"], env);
          return { branch: "feature", env, cleanup: async () => undefined };
        };
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "w1",
          {
            piDeployment: piDeployment() as never,
            piSeams: { ...loopbackSeams(resolveSteps(), () => sessions++), prepareCheckout: checkout },
            mergeDefaultRecoveryProbe: async () => ({ clean: true, via: "contained" }),
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(sessions).toBe(0);
        const c = await readConflictLatch(store.skipLatches, { owner: "kirmanak", repo: "demo", issueNumber: 12 });
        expect(c.round).toBe(1);
      });
    } finally {
      restore?.();
    }
  });

  forEachForge("trusted follow-up gets notice when Pi recovery fails", (preset) => {
    let restore: (() => void) | undefined;
    try {
      restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      return withTempDirs(["h-", "w-", "b-", "s-"], async (home, work, bare, seed) => {
        await seedConflictBare(bare!, seed!);
        const env = piGitEnv();
        const realHead = gitOut(bare!, ["rev-parse", "feature"], env);
        const realBase = gitOut(bare!, ["rev-parse", "main"], env);
        const store = new MemoryReviewJobStore();
        await store.setIssueSkipReason("kirmanak", "demo", 12, "stuck: cannot resolve conflicts");
        await store.skipLatches.put(
          { owner: "kirmanak", repo: "demo", issueNumber: 12 },
          {
            conflict: {
              prNumber: 19,
              round: 1,
              lastHeadSha: realHead,
              lastBaseSha: realBase,
              updatedAt: new Date().toISOString(),
              mergeDefaultFailed: { prNumber: 19, headSha: realHead, baseSha: realBase },
            },
          }
        );
        await store.enqueueIssue(
          makeIssueJob({
            mode: "follow-up",
            prNumber: 19,
            headSha: realHead,
            trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix" },
          })
        );
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "d",
            html_url: "x",
            clone_url: "x",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => ({
            number: 19,
            title: "t",
            body: "b",
            state: "open" as const,
            html_url: "x",
            user: { login: "alice" },
            head: { ref: "feature", sha: realHead, repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: realBase },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
          listOpenPulls: async () => [
            {
              number: 19,
              title: "t",
              body: "b",
              state: "open" as const,
              html_url: "x",
              user: { login: "alice" },
              head: { ref: "feature", sha: realHead, repo: { full_name: "kirmanak/demo", clone_url: "x" } },
              base: { ref: "main", sha: realBase },
              merged: false,
              created_at: "",
              updated_at: "",
            },
          ],
          listIssueComments: async () => [
            { id: 101, body: "please fix", user: { login: "alice" }, created_at: "", updated_at: "" },
          ],
          getIssue: async () => ({
            number: 12,
            title: "t",
            body: "b",
            state: "open" as const,
            html_url: "x",
            user: { login: "alice" },
            created_at: "",
            updated_at: "",
          }),
        });
        (api as unknown as { capabilities: unknown }).capabilities = preset.capabilities;
        const config = makeWorkerConfig({
          workdir: work!,
          home: home!,
          harnessMode: "pi",
          forge: preset.name as "gitea",
          trustedSenderLogins: ["alice"],
        });
        const checkout = async (workdir: string) => {
          await rm(workdir, { recursive: true, force: true });
          git(process.cwd(), ["clone", "-q", bare!, workdir], env);
          git(workdir, ["checkout", "-qB", "feature", "origin/feature"], env);
          return { branch: "feature", env, cleanup: async () => undefined };
        };
        await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "w1",
          {
            piDeployment: piDeployment() as never,
            piSeams: { ...loopbackSeams(resolveSteps()), prepareCheckout: checkout },
            mergeDefaultRecoveryProbe: async () => ({ clean: false, via: "contained" as const }),
          },
          () => undefined
        );
        const notices = [...api.callsTo("createIssueComment"), ...api.callsTo("updateIssueComment")]
          .map((c) => String(c.args.at(-1) ?? ""))
          .join("\n");
        expect(notices).toMatch(/did not act/);
      });
    } finally {
      restore?.();
    }
  });

  forEachForge("Pi decisions and effects match legacy for same fixtures", (preset) => {
    let restore: (() => void) | undefined;
    try {
      restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      return withTempDirs(["h-", "w-", "b-", "s-"], async (home) => {
        const { buildConflictDecisionSnapshot } = await import("../src/pr_snapshot.ts");
        const { decide } = await import("../src/pr_decision.ts");
        const { evaluatePiConflictAdmission } = await import("../src/pi_conflict_cap.ts");
        const pr = {
          number: 19,
          title: "t",
          body: "b",
          state: "open" as const,
          html_url: "x",
          user: { login: "alice" },
          head: { ref: "feature", sha: "h".repeat(40), repo: { full_name: "d", clone_url: "x" } },
          base: { ref: "main", sha: "b".repeat(40) },
          merged: false,
          created_at: "",
          updated_at: "",
        };
        const api = makeIssueApi({
          getRepo: async () => ({
            name: "demo",
            full_name: "d",
            html_url: "x",
            clone_url: "x",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: false,
          }),
          getPR: async () => pr,
          getRepoFile: async () => ({ found: false }),
        });
        (api as unknown as { capabilities: unknown }).capabilities = preset.capabilities;
        const job = {
          delivery: "d",
          owner: "kirmanak",
          repo: "demo",
          issueNumber: 12,
          action: "assigned",
          title: "",
          body: "",
          htmlUrl: "x",
          issueUpdatedAt: new Date().toISOString(),
          defaultBranch: "main",
          cloneUrl: "",
          receivedAt: new Date().toISOString(),
          mode: "conflict",
          prNumber: 19,
          headSha: "h".repeat(40),
        };
        const { skipLatchesFor } = await import("../src/skip_latches.ts");
        const store = skipLatchesFor({ home: home! });
        const built = await buildConflictDecisionSnapshot(
          {
            owner: "kirmanak",
            repo: "demo",
            pr: pr as never,
            job: job as never,
            botUsername: "jumi",
            home: home!,
            defaultBranch: "main",
            maxConflictRounds: 3,
            skipLatches: store,
          },
          { api: api as never }
        );
        let left: { value: { leftToAuthor: boolean; leftReason: string; conflictedLeftToAuthor: boolean } } | undefined;
        let legacyDecision: ReturnType<typeof decide> | undefined;
        for (;;) {
          const input = left ? { ...built.base, leftToAuthor: left } : built.base;
          const d = decide(input, "conflict");
          if (d.kind !== "need") {
            legacyDecision = d;
            break;
          }
          const resolved = await built.getLeftToAuthor();
          left = {
            value: {
              leftToAuthor: resolved.leftToAuthor,
              leftReason: resolved.leftReason,
              conflictedLeftToAuthor: resolved.conflictedLeftToAuthor,
            },
          };
        }
        const pi = await evaluatePiConflictAdmission(
          {
            owner: "kirmanak",
            repo: "demo",
            issueNumber: 12,
            prNumber: 19,
            headSha: "h".repeat(40),
            botUsername: "jumi",
            home: home!,
            maxConflictRounds: 3,
          },
          { api: api as never }
        );
        expect(pi.kind).toBe("run");
        expect(legacyDecision?.kind).toBe("run");
      });
    } finally {
      restore?.();
    }
  });
});
