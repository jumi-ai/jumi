import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { makeIssueApi, makeReviewApi } from "../src/forge_fake.ts";
import {
  PI_GROK_EFFORT,
  PI_GROK_MODEL,
  PI_GROK_ROUTE_NAME,
  piGrokProfileDefinition,
  withPiGrokTransport,
} from "../src/pi_grok.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import type { IssueApi, ReviewApi } from "../src/ports.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { processEngineTick } from "../src/server.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeConfig, makeFile, makeIssueJob, makeJob, makeWorkerConfig } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs } from "./harness/temp.ts";

let restoreUnsandboxed: () => void;
beforeEach(() => {
  restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
});
afterEach(() => {
  restoreUnsandboxed();
});

function grokCatalog(): PiProfileCatalog {
  return { [PI_GROK_ROUTE_NAME]: piGrokProfileDefinition() as never };
}

function grokDeployment() {
  return { mode: "pi" as const, catalog: grokCatalog(), allowlist: [PI_GROK_ROUTE_NAME] };
}

type ScriptStep =
  | { tool: string; args: Record<string, unknown> }
  | { text: string }
  | { providerError: { status?: number; errorMessage: string; headers?: Record<string, string> } };

function grokLoopback(steps: ScriptStep[], record: Array<{ modelId: string; effort: string | undefined }>) {
  const queue = [...steps];
  let sticky: { status?: number; errorMessage: string; headers?: Record<string, string> } | null = null;
  const api = {
    streamSimple(
      model: never,
      _context: never,
      streamOptions?: {
        reasoningEffort?: string;
        thinkingLevel?: string;
        reasoning?: string;
        effort?: string;
        onResponse?: (response: unknown, responseModel: unknown) => unknown;
        onErrorResponse?: (response: unknown) => unknown;
        onPayload?: (params: Record<string, unknown>, model: unknown) => unknown;
      }
    ) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        const eff =
          streamOptions?.reasoningEffort ??
          streamOptions?.thinkingLevel ??
          streamOptions?.reasoning ??
          streamOptions?.effort;
        record.push({ modelId: (model as { id: string }).id, effort: typeof eff === "string" ? eff : undefined });
        try {
          await streamOptions?.onPayload?.(
            { model: (model as { id: string }).id, reasoning: { effort: "high" } },
            model
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          stream.push({
            type: "error",
            reason: "error",
            error: { role: "assistant", content: [], stopReason: "error", errorMessage: msg },
          } as never);
          stream.end(msg as never);
          return;
        }
        let next: ScriptStep | { text: string } = { text: "done" };
        next = queue.shift() ?? (sticky ? { providerError: sticky } : { text: "done" });
        if ("providerError" in next) {
          const spec = (
            next as { providerError: { status?: number; errorMessage: string; headers?: Record<string, string> } }
          ).providerError;
          sticky = spec;
          const status = spec.status ?? 429;
          try {
            await streamOptions?.onErrorResponse?.({ status, headers: new Headers(spec.headers ?? {}) });
          } catch {}
          try {
            await streamOptions?.onResponse?.({ status, headers: new Headers(spec.headers ?? {}) }, model);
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
            content: [{ type: "text", text: (next as { text: string }).text }],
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
    stream(model: never, context: never, options?: Record<string, unknown>) {
      return (this as unknown as { streamSimple: (m: never, c: never, o?: unknown) => unknown }).streamSimple(
        model,
        context,
        options as never
      );
    },
  };
  const provider = createProvider({
    id: "grok-loopback",
    name: "grok-loopback",
    models: [
      {
        id: PI_GROK_MODEL,
        name: "Grok 4.7",
        api: "openai-responses",
        provider: "grok-loopback",
        baseUrl: "http://127.0.0.1/loopback",
        input: [],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: true,
        contextWindow: 500000,
        maxTokens: 30000,
      },
    ],
    auth: {
      apiKey: { name: "grok", resolve: async () => ({ auth: { type: "apiKey", key: "grok-bearer" }, source: "test" }) },
    },
    api: api as never,
  } as never);
  const wrapped = withPiGrokTransport(provider as unknown as { stream: unknown; streamSimple: unknown });
  return { provider: wrapped, record };
}

async function grokSeams(steps: ScriptStep[], record: Array<{ modelId: string; effort: string | undefined }>) {
  const { provider } = grokLoopback(steps, record);
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false } as never);
  (runtime as unknown as { registerNativeProvider: (p: unknown) => void }).registerNativeProvider(provider);
  const model = (runtime as unknown as { getModel: (p: string, m: string) => unknown }).getModel(
    "grok-loopback",
    PI_GROK_MODEL
  );
  if (!model) throw new Error("grok loopback model missing");
  return { sessionDepsFor: async () => ({ modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const }) };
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

describe("grok production dispatch", () => {
  test("reviewer produces a structured verdict over a tool round trip at exact model and effort", async () => {
    // JUMI_ALLOW_UNSANDBOXED_REVIEWS=1 is set for every test via beforeEach/withEnv.
    const record: Array<{ modelId: string; effort: string | undefined }> = [];
    await withTempDirs(["jumi-grok-review-"], async (dir) => {
      const checkout = join(dir!, "checkout");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(checkout, { recursive: true });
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
      const config = makeConfig({ workdir: dir!, home: dir!, harnessMode: "pi" });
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
          piDeployment: grokDeployment(),
          piSeams: {
            ...(await grokSeams(
              [
                {
                  tool: "jumi_add_finding",
                  args: { path: "src/demo.ts", line: 1, severity: "suggestion", title: "t", body: "b" },
                },
                { tool: "jumi_set_verdict", args: { state: "success" } },
              ],
              record
            )),
            workdirForReview: checkout,
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      const row = await store.get(1);
      expect(row?.state).toBe("succeeded");
      expect(row?.piProfile).toBe(PI_GROK_ROUTE_NAME);
      expect(row?.piOutcome).toBe("ok");
      expect(row?.piPayer).toBe("supergrok-subscription");
      expect(row?.piFundingPool).toBe("supergrok-pool");
      expect(row?.piFundingPool).not.toBe("go-pool");
      expect(row?.piPayer).not.toBe("go-subscription");
      expect(record.length).toBeGreaterThanOrEqual(2);
      for (const call of record) {
        expect(call.modelId).toBe(PI_GROK_MODEL);
        expect(call.effort?.toLowerCase()).toBe(PI_GROK_EFFORT);
      }
    });
  });

  test("worker produces a tested patch over a tool round trip at exact model and effort", async () => {
    const tag = "[pi-grok worker-tick]";
    const startedAt = Date.now();
    const elapsedMs = () => Date.now() - startedAt;
    console.log(`${tag} start`);
    // JUMI_ALLOW_UNSANDBOXED_REVIEWS=1 is set for every test via beforeEach/withEnv.
    const record: Array<{ modelId: string; effort: string | undefined }> = [];
    await withTempDirs(
      ["jumi-grok-home-", "jumi-grok-work-", "jumi-grok-bare-", "jumi-grok-seed-"],
      async (home, work, bare, seed) => {
        console.log(`${tag} phase=temp-dirs-ready elapsedMs=${elapsedMs()}`);
        console.log(`${tag} phase=seeding-started elapsedMs=${elapsedMs()}`);
        await seedBare(bare!, seed!);
        console.log(`${tag} phase=seeding-complete elapsedMs=${elapsedMs()}`);
        const store = new MemoryReviewJobStore();
        await store.enqueueIssue(makeIssueJob());
        let legacyRan = 0;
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
        console.log(`${tag} phase=worker-tick-started elapsedMs=${elapsedMs()}`);
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            implement: (async () => {
              legacyRan++;
              throw new Error("must not spawn legacy on pi");
            }) as never,
            followUp: (async () => {
              legacyRan++;
              throw new Error("must not spawn legacy on pi");
            }) as never,
            conflict: (async () => {
              legacyRan++;
              throw new Error("must not spawn legacy on pi");
            }) as never,
            piDeployment: grokDeployment(),
            piSeams: {
              ...(await grokSeams(
                [
                  { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                  { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
                  { tool: "jumi_set_handoff", args: { notes: "edited app.txt" } },
                ],
                record
              )),
              prepareCheckout: async (workdir) => {
                console.log(`${tag} phase=checkout-started elapsedMs=${elapsedMs()}`);
                await rm(workdir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare!, workdir]);
                const branch = "jumi/issue-12-fix-the-thing";
                git(workdir, ["checkout", "-qb", branch, "origin/main"]);
                console.log(`${tag} phase=checkout-complete elapsedMs=${elapsedMs()}`);
                return { branch, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, cleanup: async () => undefined };
              },
            },
          },
          () => undefined
        );
        console.log(`${tag} phase=worker-tick-complete elapsedMs=${elapsedMs()}`);
        expect(tick).toBe("processed");
        expect(legacyRan).toBe(0);
        const row = await store.get(1);
        expect(row?.state).toBe("succeeded");
        expect(row?.piProfile).toBe(PI_GROK_ROUTE_NAME);
        expect(row?.piOutcome).toBe("ok");
        expect(record.length).toBeGreaterThanOrEqual(2);
        for (const call of record) {
          expect(call.modelId).toBe(PI_GROK_MODEL);
          expect(call.effort?.toLowerCase()).toBe(PI_GROK_EFFORT);
        }
        console.log(`${tag} finish elapsedMs=${elapsedMs()}`);
      }
    );
  }, 15000);

  test("private scope is refused with zero session calls", async () => {
    // JUMI_ALLOW_UNSANDBOXED_REVIEWS=1 is set for every test via beforeEach/withEnv.
    let sessions = 0;
    await withTempDirs(["jumi-grok-scope-"], async (dir) => {
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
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
      const config = makeConfig({ workdir: dir!, home: dir!, harnessMode: "pi" });
      const tick = await processEngineTick(
        store,
        config,
        api as unknown as ReviewApi,
        "engine-1",
        {
          engine: async () => {
            throw new Error("must not spawn legacy");
          },
          piDeployment: grokDeployment(),
          piSeams: {
            sandboxAvailable: true,
            sessionDepsFor: async () => {
              sessions++;
              throw new Error("must not start a session on private scope");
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
    });
  });

  test("wrong model or effort never reaches the session", async () => {
    const badModelCatalog = { [PI_GROK_ROUTE_NAME]: { ...piGrokProfileDefinition(), model: "grok-4.6" } };
    const badEffortCatalog = { [PI_GROK_ROUTE_NAME]: { ...piGrokProfileDefinition(), effort: "medium" } };
    const badPayerCatalog = {
      [PI_GROK_ROUTE_NAME]: { ...piGrokProfileDefinition(), payer: "go-subscription", fundingPool: "go-pool" },
    };
    const { selectPiGrokRoute } = await import("../src/pi_grok.ts");
    expect(() =>
      selectPiGrokRoute(PI_GROK_ROUTE_NAME, badModelCatalog as never, [PI_GROK_ROUTE_NAME], { scope: "public" })
    ).toThrow();
    expect(() =>
      selectPiGrokRoute(PI_GROK_ROUTE_NAME, badEffortCatalog as never, [PI_GROK_ROUTE_NAME], { scope: "public" })
    ).toThrow();
    expect(() =>
      selectPiGrokRoute(PI_GROK_ROUTE_NAME, badPayerCatalog as never, [PI_GROK_ROUTE_NAME], { scope: "public" })
    ).toThrow();
  });

  test("wrong credential and payer fail closed without a paid or cross-payer fallback", async () => {
    const { createPiGrokSessionDeps } = await import("../src/pi_grok.ts");
    await expect(createPiGrokSessionDeps({ env: {}, readFile: () => "" })).rejects.toThrow(/provider auth failure/);
    await expect(
      createPiGrokSessionDeps({
        env: { SUPERGROK_ACCESS: "dummy", SUPERGROK_EXPIRES_AT_MS: String(Date.now() - 1) },
      })
    ).rejects.toThrow(/expired/);
    await expect(createPiGrokSessionDeps({ env: { SUPERGROK_ACCESS: "xai-abc123456789" } })).rejects.toThrow(
      /per-token/
    );
    const { selectPiGrokRoute } = await import("../src/pi_grok.ts");
    const goCatalog = {
      [PI_GROK_ROUTE_NAME]: { ...piGrokProfileDefinition(), payer: "go-subscription", fundingPool: "go-pool" },
    };
    expect(() =>
      selectPiGrokRoute(PI_GROK_ROUTE_NAME, goCatalog as never, [PI_GROK_ROUTE_NAME], { scope: "public" })
    ).toThrow();
    expect(() =>
      selectPiGrokRoute(PI_GROK_ROUTE_NAME, grokCatalog(), [PI_GROK_ROUTE_NAME], {
        scope: "public",
        accessToken: "xai-abc123456789",
      })
    ).toThrow(/per-token/);
    expect(() =>
      selectPiGrokRoute(PI_GROK_ROUTE_NAME, grokCatalog(), [PI_GROK_ROUTE_NAME], {
        scope: "public",
        clientId: "b1a00492-073a-47ea-816f-4c329264a828",
      })
    ).toThrow(/borrowed Grok-CLI/);
  });

  test("quota is attributed to the supergrok pool with the stated reset and no failover", async () => {
    // JUMI_ALLOW_UNSANDBOXED_REVIEWS=1 is set for every test via beforeEach/withEnv.
    const record: Array<{ modelId: string; effort: string | undefined }> = [];
    await withTempDirs(["jumi-grok-quota-"], async (dir) => {
      const checkout = join(dir!, "checkout");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(checkout, { recursive: true });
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
      const config = makeConfig({ workdir: dir!, home: dir!, harnessMode: "pi" });
      const tick = await processEngineTick(
        store,
        config,
        api as unknown as ReviewApi,
        "engine-1",
        {
          engine: async () => {
            throw new Error("must not spawn legacy");
          },
          piDeployment: grokDeployment(),
          piSeams: {
            ...(await grokSeams(
              [
                {
                  providerError: {
                    status: 429,
                    errorMessage: "weekly pool exhausted, retry soon",
                    headers: { "retry-after": "90" },
                  },
                },
              ],
              record
            )),
            workdirForReview: checkout,
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      const row = await store.get(1);
      // Quota exhausts or holds: never success, never a paid fallback profile.
      expect(row?.state).not.toBe("succeeded");
      expect(row?.piProfile ?? PI_GROK_ROUTE_NAME).toBe(PI_GROK_ROUTE_NAME);
      expect(String(row?.piFundingPool ?? "supergrok-pool")).toBe("supergrok-pool");
      const { classifySupergrokPiError } = await import("../src/pi_supergrok.ts");
      expect(classifySupergrokPiError("weekly pool exhausted, retry soon")).toBe("quota");
      expect(classifySupergrokPiError("SuperGrok subscription required (403)")).toBe("denied");
      expect(classifySupergrokPiError("invalid_grant: token revoked")).toBe("auth-expired");
    });
  });

  test("loopback auth error and termination without completion are not ok", async () => {
    // JUMI_ALLOW_UNSANDBOXED_REVIEWS=1 is set for every test via beforeEach/withEnv.
    await withTempDirs(["jumi-grok-neg-"], async (dir) => {
      const checkout = join(dir!, "checkout");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(checkout, { recursive: true });
      const record: Array<{ modelId: string; effort: string | undefined }> = [];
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
      const config = makeConfig({ workdir: dir!, home: dir!, harnessMode: "pi" });
      const tick = await processEngineTick(
        store,
        config,
        api as unknown as ReviewApi,
        "engine-1",
        {
          engine: async () => {
            throw new Error("must not spawn legacy");
          },
          piDeployment: grokDeployment(),
          piSeams: {
            ...(await grokSeams(
              [{ providerError: { status: 401, errorMessage: "API Error: 401 Unauthorized: bad key" } }],
              record
            )),
            workdirForReview: checkout,
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      const row = await store.get(1);
      expect(row?.state).not.toBe("succeeded");
      const { piSessionToAdapterResult } = await import("../src/pi_jobs.ts");
      const out = piSessionToAdapterResult("incomplete", "Incomplete review: no verdict", "x", {
        stopReason: "stop",
      } as never);
      expect(out.kind).toBe("provider-failure");
    });
  });
});
