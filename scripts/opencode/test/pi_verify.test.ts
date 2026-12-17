import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { makeIssueApi } from "../src/forge_fake.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../src/pi_opencode_go.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import type { IssueApi } from "../src/ports.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { ALLOW_UNSANDBOXED_REVIEWS_ENV, REVIEW_SANDBOX_WRAPPER_ENV } from "../src/review_sandbox.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeIssueJob, makeWorkerConfig } from "./fixtures.ts";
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
    id: "jumi-pi-verify-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-verify-loopback",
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
  const model = runtime.getModel("jumi-pi-verify-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

function loopbackSeams(steps: ScriptStep[], onDeps?: () => void): PiJobSeams {
  return {
    sandboxAvailable: true,
    sessionDepsFor: async (_route, _sessionId) => {
      onDeps?.();
      const { runtime, model } = await makeLoopback(steps);
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
    },
  };
}

let restoreUnsandboxed: (() => void) | undefined;
let incomingReviewEnv: { allow: string | undefined; wrapper: string | undefined } = {
  allow: undefined,
  wrapper: undefined,
};
beforeEach(() => {
  incomingReviewEnv = {
    allow: process.env[ALLOW_UNSANDBOXED_REVIEWS_ENV],
    wrapper: process.env[REVIEW_SANDBOX_WRAPPER_ENV],
  };
});
afterEach(() => {
  restoreUnsandboxed?.();
  restoreUnsandboxed = undefined;
  const observed = {
    allow: process.env[ALLOW_UNSANDBOXED_REVIEWS_ENV],
    wrapper: process.env[REVIEW_SANDBOX_WRAPPER_ENV],
  };
  if (observed.allow !== incomingReviewEnv.allow || observed.wrapper !== incomingReviewEnv.wrapper) {
    // Put the incoming environment back so one leaked test cannot mask the next,
    // while the expectation below still fails the offending test.
    withEnv({
      [ALLOW_UNSANDBOXED_REVIEWS_ENV]: incomingReviewEnv.allow,
      [REVIEW_SANDBOX_WRAPPER_ENV]: incomingReviewEnv.wrapper,
    });
  }
  expect(observed).toEqual(incomingReviewEnv);
});

async function withUnsandboxedPiReview<T>(run: () => Promise<T> | T): Promise<T> {
  return withEnv({ [ALLOW_UNSANDBOXED_REVIEWS_ENV]: "1" }, run);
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

function gitOut(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
  return String(proc.stdout).trim();
}

function verifyApi(verifyYml: string | undefined, extra: Record<string, unknown> = {}) {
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
      // Owner file (`<owner>/.jumi`, alias `<owner>/jumi-config`) serves an
      // empty mapping: `verify` is forbidden there and would deny the job
      // before the Pi session runs, while a missing file denies an
      // allowlisted owner outright (owner denial).
      if (_repo === "jumi-config" || _repo === ".jumi") return { found: true as const, content: "{}\n" };
      if (verifyYml === undefined) return { found: false };
      return { found: true as const, content: verifyYml };
    },
    ...extra,
  } as never);
}

describe("pi verify before push", () => {
  test("implement fail-then-pass resumes the same session and pushes the verified fix", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-vhome-", "jumi-pi-vwork-", "jumi-pi-vbare-", "jumi-pi-vseed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        let sessionCalls = 0;
        let verifyCalls = 0;
        const prompts: string[] = [];
        // First turn writes an intermediate value; the resume fixes it to `fixed`.
        // The single loopback queue serves both turns on the same session.
        const steps: ScriptStep[] = [
          { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "intermediate" }] } },
          { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
          { tool: "jumi_set_handoff", args: { notes: "first pass" } },
          { text: "first pass done" },
          { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "intermediate", newText: "fixed" }] } },
        ];
        const api = verifyApi("verify:\n  run: sh check.sh\n");
        const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment(),
            piSeams: {
              ...loopbackSeams(steps, () => sessionCalls++),
              onWorkerPrompt: (p) => prompts.push(p),
              verifyRunScript: async () => {
                verifyCalls++;
                if (verifyCalls === 1)
                  return { status: "failed", exitCode: 1, output: "error: still broken", durationMs: 1 };
                return { status: "ok", exitCode: 0, output: "ok", durationMs: 1 };
              },
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                const branch = "jumi/issue-12-fix-the-thing";
                git(workdir, ["checkout", "-qb", branch, "origin/main"]);
                return { branch, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, cleanup: async () => undefined };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(sessionCalls).toBe(1);
        expect(verifyCalls).toBe(2);
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain("sh check.sh");
        // What is pushed is the corrected change, verified before push.
        const pushedFile = gitOut(bare!, ["show", "jumi/issue-12-fix-the-thing:app.txt"]);
        expect(pushedFile.trim()).toBe("fixed");
        const bodies = api.callsTo("createPullRequest");
        expect(bodies).toHaveLength(1);
        expect(String((bodies[0]!.args[2] as { body: string }).body)).toContain("Verify: passed");
        expect(String((bodies[0]!.args[2] as { body: string }).body)).toContain("sh check.sh");
      }
    );
  });

  test("implement passing check does not resume and deployment attempts cap is respected", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-vhome-", "jumi-pi-vwork-", "jumi-pi-vbare-", "jumi-pi-vseed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        let verifyCalls = 0;
        let capturedTimeout = 0;
        const api = verifyApi("verify:\n  run: sh check.sh\n  timeout: 60\n  attempts: 5\n");
        // Deployment caps attempts to 1 resume and timeout to 45s.
        const config = makeWorkerConfig({
          workdir: work!,
          home: home!,
          harnessMode: "pi",
          verifyAttemptsMax: 1,
          verifyTimeoutMaxMs: 45_000,
        });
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
                { tool: "jumi_set_pr_body", args: { markdown: "fix" } },
                { tool: "jumi_set_handoff", args: { notes: "done" } },
              ]),
              verifyRunScript: async (opts) => {
                verifyCalls++;
                capturedTimeout = opts.timeoutMs;
                return { status: "ok", exitCode: 0, output: "ok", durationMs: 1 };
              },
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                const branch = "jumi/issue-12-fix-the-thing";
                git(workdir, ["checkout", "-qb", branch, "origin/main"]);
                return { branch, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, cleanup: async () => undefined };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(verifyCalls).toBe(1);
        expect(capturedTimeout).toBe(45_000);
        const pushedFile = gitOut(bare!, ["show", "jumi/issue-12-fix-the-thing:app.txt"]);
        expect(pushedFile.trim()).toBe("fixed");
      }
    );
  });

  test("implement exhausted failures publish once with the failure reported", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-vhome-", "jumi-pi-vwork-", "jumi-pi-vbare-", "jumi-pi-vseed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        let verifyCalls = 0;
        const api = verifyApi("verify:\n  run: sh check.sh\n  attempts: 1\n");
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
                { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "still-bad" }] } },
                { tool: "jumi_set_pr_body", args: { markdown: "attempt" } },
                { tool: "jumi_set_handoff", args: { notes: "attempt" } },
                { text: "first attempt done" },
                { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "still-bad", newText: "still-bad-2" }] } },
              ]),
              verifyRunScript: async () => {
                verifyCalls++;
                return { status: "failed", exitCode: 1, output: "still bad", durationMs: 1 };
              },
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                const branch = "jumi/issue-12-fix-the-thing";
                git(workdir, ["checkout", "-qb", branch, "origin/main"]);
                return { branch, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, cleanup: async () => undefined };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(verifyCalls).toBe(2);
        const pushedFile = gitOut(bare!, ["show", "jumi/issue-12-fix-the-thing:app.txt"]);
        expect(pushedFile.trim()).toBe("still-bad-2");
        const bodies = api.callsTo("createPullRequest");
        expect(bodies).toHaveLength(1);
        expect(String((bodies[0]!.args[2] as { body: string }).body)).toContain("Verify: failed after 2 attempts");
      }
    );
  });

  test("timeout and infra publish without resuming and report not-run", async () => {
    const incomingAllow = process.env[ALLOW_UNSANDBOXED_REVIEWS_ENV];
    for (const script of [
      { status: "timeout" as const, exitCode: null, output: "hung", durationMs: 5 },
      { status: "failed" as const, exitCode: 127, output: "sh: command not found", durationMs: 1 },
    ]) {
      await withUnsandboxedPiReview(async () => {
        expect(process.env[ALLOW_UNSANDBOXED_REVIEWS_ENV]).toBe("1");
        await withTempDirs(
          ["jumi-pi-vhome-", "jumi-pi-vwork-", "jumi-pi-vbare-", "jumi-pi-vseed-"],
          async (home, work, bare, seed) => {
            await seedBare(bare!, seed!);
            const store = new MemoryReviewJobStore();
            await store.enqueueIssue(makeIssueJob());
            let verifyCalls = 0;
            const api = verifyApi("verify:\n  run: sh check.sh\n  attempts: 2\n");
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
                    { tool: "jumi_set_pr_body", args: { markdown: "fix" } },
                    { tool: "jumi_set_handoff", args: { notes: "done" } },
                    { text: "first done" },
                    // Would only run on a resume; must stay unused.
                    { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "fixed", newText: "resumed" }] } },
                  ]),
                  verifyRunScript: async () => {
                    verifyCalls++;
                    return script;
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
            expect(verifyCalls).toBe(1);
            const pushedFile = gitOut(bare!, ["show", "jumi/issue-12-fix-the-thing:app.txt"]);
            expect(pushedFile.trim()).toBe("fixed");
            const bodies = api.callsTo("createPullRequest");
            expect(bodies).toHaveLength(1);
            expect(String((bodies[0]!.args[2] as { body: string }).body)).toContain("Verify: not run");
          }
        );
      });
      expect(process.env[ALLOW_UNSANDBOXED_REVIEWS_ENV]).toBe(incomingAllow);
    }
  });

  test("verify process cannot see forge or model credentials", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-vhome-", "jumi-pi-vwork-", "jumi-pi-vbare-", "jumi-pi-vseed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        const seen: Array<Record<string, string>> = [];
        const api = verifyApi("verify:\n  run: sh check.sh\n");
        const prev = { GITEA_BOT_TOKEN: process.env.GITEA_BOT_TOKEN, OPENCODE_API_KEY: process.env.OPENCODE_API_KEY };
        process.env.GITEA_BOT_TOKEN = "forge-secret-value";
        process.env.OPENCODE_API_KEY = "provider-secret-value";
        try {
          const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
          await processWorkerTick(
            store,
            config,
            api as unknown as IssueApi,
            "worker-1",
            {
              piDeployment: piDeployment(),
              piSeams: {
                ...loopbackSeams([
                  { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                  { tool: "jumi_set_pr_body", args: { markdown: "fix" } },
                  { tool: "jumi_set_handoff", args: { notes: "done" } },
                ]),
                verifyRunScript: async (opts) => {
                  seen.push(opts.env as Record<string, string>);
                  return { status: "ok", exitCode: 0, output: "ok", durationMs: 1 };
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
        } finally {
          if (prev.GITEA_BOT_TOKEN === undefined) delete process.env.GITEA_BOT_TOKEN;
          else process.env.GITEA_BOT_TOKEN = prev.GITEA_BOT_TOKEN;
          if (prev.OPENCODE_API_KEY === undefined) delete process.env.OPENCODE_API_KEY;
          else process.env.OPENCODE_API_KEY = prev.OPENCODE_API_KEY;
        }
        expect(seen).toHaveLength(1);
        const keys = Object.keys(seen[0]!);
        expect(keys.some((k) => /TOKEN|KEY|SECRET|AUTH/.test(k) && !k.startsWith("GIT_"))).toBe(false);
        expect(Object.values(seen[0]!).join("\n")).not.toContain("forge-secret-value");
        expect(Object.values(seen[0]!).join("\n")).not.toContain("provider-secret-value");
      }
    );
  });

  test("absent or disabled verify leaves publication unchanged", async () => {
    const incomingAllow = process.env[ALLOW_UNSANDBOXED_REVIEWS_ENV];
    for (const mode of ["absent", "disabled"] as const) {
      await withUnsandboxedPiReview(async () => {
        expect(process.env[ALLOW_UNSANDBOXED_REVIEWS_ENV]).toBe("1");
        await withTempDirs(
          ["jumi-pi-vhome-", "jumi-pi-vwork-", "jumi-pi-vbare-", "jumi-pi-vseed-"],
          async (home, work, bare, seed) => {
            await seedBare(bare!, seed!);
            const store = new MemoryReviewJobStore();
            await store.enqueueIssue(makeIssueJob());
            let verifyCalls = 0;
            const api = mode === "absent" ? verifyApi(undefined) : verifyApi("verify:\n  run: sh check.sh\n");
            const config = makeWorkerConfig({
              workdir: work!,
              home: home!,
              harnessMode: "pi",
              ...(mode === "disabled" ? { verifyEnabled: false } : {}),
            });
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
                    { tool: "jumi_set_pr_body", args: { markdown: "fix" } },
                    { tool: "jumi_set_handoff", args: { notes: "done" } },
                  ]),
                  verifyRunScript: async () => {
                    verifyCalls++;
                    return { status: "ok", exitCode: 0, output: "ok", durationMs: 1 };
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
            expect(verifyCalls).toBe(0);
            const bodies = api.callsTo("createPullRequest");
            expect(bodies).toHaveLength(1);
            expect(String((bodies[0]!.args[2] as { body: string }).body)).not.toContain("Verify:");
          }
        );
      });
      expect(process.env[ALLOW_UNSANDBOXED_REVIEWS_ENV]).toBe(incomingAllow);
    }
  });

  test("no-changes path does not run verify and kinds narrow the run", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    // No-changes with a configured check: verify never runs.
    await withTempDirs(
      ["jumi-pi-vhome-", "jumi-pi-vwork-", "jumi-pi-vbare-", "jumi-pi-vseed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        let verifyCalls = 0;
        const api = verifyApi("verify:\n  run: sh check.sh\n");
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
                { tool: "jumi_set_pr_body", args: { markdown: "notes" } },
                { tool: "jumi_set_handoff", args: { notes: "done" } },
                { tool: "jumi_skip", args: { reason: "nothing to do" } },
              ]),
              verifyRunScript: async () => {
                verifyCalls++;
                return { status: "ok", exitCode: 0, output: "ok", durationMs: 1 };
              },
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                const branch = "jumi/issue-12-fix-the-thing";
                git(workdir, ["checkout", "-qb", branch, "origin/main"]);
                return { branch, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, cleanup: async () => undefined };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(verifyCalls).toBe(0);
        const row = await store.get(1);
        // `no-changes` settles as `skipped` in the ledger (see `workerPublishedState`).
        expect(row?.state).toBe("skipped");
      }
    );
    // Kinds narrow: implement job with followup-only verify never runs.
    await withTempDirs(
      ["jumi-pi-vhome-", "jumi-pi-vwork-", "jumi-pi-vbare-", "jumi-pi-vseed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        let verifyCalls = 0;
        const api = verifyApi("verify:\n  run: sh check.sh\n  kinds: [followup]\n");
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
                { tool: "jumi_set_pr_body", args: { markdown: "fix" } },
                { tool: "jumi_set_handoff", args: { notes: "done" } },
              ]),
              verifyRunScript: async () => {
                verifyCalls++;
                return { status: "ok", exitCode: 0, output: "ok", durationMs: 1 };
              },
              prepareCheckout: async (workdir) => {
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                const branch = "jumi/issue-12-fix-the-thing";
                git(workdir, ["checkout", "-qb", branch, "origin/main"]);
                return { branch, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, cleanup: async () => undefined };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(verifyCalls).toBe(0);
      }
    );
  });

  test("model-driven follow-up runs verify before push and reports the fix", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-vhome-", "jumi-pi-vwork-", "jumi-pi-vbare-", "jumi-pi-vseed-"],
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
          getRepoFile: async (_owner: string, _repo: string) =>
            _repo === "jumi-config" || _repo === ".jumi"
              ? { found: true as const, content: "{}\n" }
              : { found: true as const, content: "verify:\n  run: sh check.sh\n" },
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
          listIssueComments: async () => [
            { id: 101, body: "please fix", user: { login: "alice" }, created_at: "", updated_at: "" },
          ],
          listPullReviews: async () => [],
          listPullReviewComments: async () => [],
          getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
          listCommitStatuses: async () => [],
          listCheckRuns: async () => [],
          listActionJobs: async () => [],
        });
        let verifyCalls = 0;
        const prompts: string[] = [];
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
                { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "intermediate" }] } },
                { tool: "jumi_set_pr_body", args: { markdown: "addressed feedback" } },
                { tool: "jumi_set_handoff", args: { notes: "first" } },
                { text: "first done" },
                { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "intermediate", newText: "fixed" }] } },
              ]),
              onWorkerPrompt: (p) => prompts.push(p),
              verifyRunScript: async () => {
                verifyCalls++;
                if (verifyCalls === 1) return { status: "failed", exitCode: 1, output: "still broken", durationMs: 1 };
                return { status: "ok", exitCode: 0, output: "ok", durationMs: 1 };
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
        expect(verifyCalls).toBe(2);
        expect(prompts[0]).toContain("sh check.sh");
        const pushedFile = gitOut(bare!, ["show", "feature:app.txt"]);
        expect(pushedFile.trim()).toBe("fixed");
        const bodies = api.callsTo("updatePullRequestBody");
        expect(bodies.length).toBeGreaterThan(0);
        expect(String(bodies[bodies.length - 1]!.args[3])).toContain("Verify: passed");
      }
    );
  });
});

describe("verify unsandboxed opt-out isolation", () => {
  test("scoped opt-out restores the exact incoming bypass on success and failure", async () => {
    for (const incoming of [undefined, "0", "1"] as const) {
      await withEnv({ [ALLOW_UNSANDBOXED_REVIEWS_ENV]: incoming }, async () => {
        await withUnsandboxedPiReview(async () => {
          expect(process.env[ALLOW_UNSANDBOXED_REVIEWS_ENV]).toBe("1");
        });
        expect(process.env[ALLOW_UNSANDBOXED_REVIEWS_ENV]).toBe(incoming);
        await expect(
          withUnsandboxedPiReview(async () => {
            expect(process.env[ALLOW_UNSANDBOXED_REVIEWS_ENV]).toBe("1");
            throw new Error("iteration failure");
          })
        ).rejects.toThrow("iteration failure");
        expect(process.env[ALLOW_UNSANDBOXED_REVIEWS_ENV]).toBe(incoming);
      });
    }
  });
});
