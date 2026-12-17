import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { CI_ABSENT_NOTE } from "../src/ci.ts";
import { makeIssueApi, makeReviewApi } from "../src/forge_fake.ts";
import { INDEPENDENT_REVIEW_FALLBACK_LINE } from "../src/independent_review_fallback.ts";
import { type PiJobSeams, runPiReviewJob, runPiWorkerJob } from "../src/pi_jobs.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { MemoryProvenanceStore } from "../src/provenance.ts";
import type { ReviewApi } from "../src/review.ts";
import { makeFile } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs } from "./harness/temp.ts";

const ZEN = "https://opencode.ai/zen/v1";

function catalog(): PiProfileCatalog {
  return {
    "route-a": {
      provider: "alpha",
      model: "m1",
      endpoint: ZEN,
      fundingPool: "pool-a",
      payer: "payer-a",
      credentialRef: "env:A",
      scopes: ["public", "private"],
    },
    "route-b": {
      provider: "beta",
      model: "m2",
      endpoint: ZEN,
      fundingPool: "pool-b",
      payer: "payer-b",
      credentialRef: "env:B",
      scopes: ["public", "private"],
    },
  };
}

function deployment(enabled: boolean, allowlist: string[] = ["route-a", "route-b"]) {
  return {
    mode: "pi" as const,
    catalog: catalog(),
    allowlist,
    ...(enabled ? { writerReviewRouting: true as const } : {}),
  };
}

type ScriptStep =
  | { tool: string; args: Record<string, unknown> }
  | { text: string }
  | { providerError: { status?: number; errorMessage: string; headers?: Record<string, string> } };

async function makeLoopback(steps: ScriptStep[]) {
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
        let next: ScriptStep | { text: string } = { text: "done" };
        while (queue.length > 0) {
          const peek = queue[0] as ScriptStep;
          if (!("fetch" in (peek as Record<string, unknown>))) break;
          queue.shift();
        }
        next = queue.shift() ?? (sticky ? { providerError: sticky } : { text: "done" });
        if ("providerError" in next) {
          const spec = (
            next as { providerError: { status?: number; errorMessage: string; headers?: Record<string, string> } }
          ).providerError;
          sticky = spec;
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
        const typed = next as { tool: string; args: Record<string, unknown> };
        const msg = {
          role: "assistant",
          content: [
            { type: "toolCall", id: `call-${Date.now()}-${Math.random()}`, name: typed.tool, arguments: typed.args },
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
      return (this as unknown as { streamSimple: (m: never, c: never) => never }).streamSimple(model, context);
    },
  };
  const provider = createProvider({
    id: "jumi-pi-routing-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback-1",
        api: "openai-completions",
        provider: "jumi-pi-routing-loopback",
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
  const model = runtime.getModel("jumi-pi-routing-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

let restoreUnsandboxed: (() => void) | undefined;
afterEach(() => {
  restoreUnsandboxed?.();
  restoreUnsandboxed = undefined;
});

function reviewApi(headSha = "headsha", overrides: Partial<ReviewApi> = {}) {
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
      head: { ref: "feature", sha: headSha, repo: { full_name: "o/r", clone_url: "https://example/o/r.git" } },
      base: { ref: "main", sha: "basesha" },
      merged: false,
      created_at: "",
      updated_at: "",
    }),
    getPRFiles: async () => [makeFile()],
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
    ...overrides,
  });
}

function reviewConfig(workdir: string) {
  return {
    workdir,
    home: workdir,
    giteaUrl: "https://example",
    giteaToken: "token",
    botUsername: "jumi",
    opencodeTimeoutMs: 60000,
  };
}

async function seedKnown(provenance: MemoryProvenanceStore, headSha: string, type: string, model: string) {
  await provenance.ensureIntent({
    forge: "gitea",
    owner: "o",
    repo: "r",
    issueNumber: 1,
    prNumber: 7,
    branch: "feature",
    jobId: 100,
    jobKey: "k100",
    jobKind: "implement",
    delivery: "d",
  });
  await provenance.confirmPublication({
    forge: "gitea",
    owner: "o",
    repo: "r",
    prNumber: 7,
    branch: "feature",
    headSha,
    contributors: [{ type, model }],
    jobId: 100,
    jobKey: "k100",
    delivery: "d",
    jobKind: "implement",
  });
}

describe("pi writer/reviewer routing production path", () => {
  test("disabled mode keeps allowlist order and legacy behavior", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-route-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      const provenance = new MemoryProvenanceStore();
      await seedKnown(provenance, "headsha", "alpha", "m1");
      const seen: string[] = [];
      const api = reviewApi();
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: "headsha",
        config: reviewConfig(workdir!),
        api: api as never,
        deployment: deployment(false),
        provenance,
        forgeKind: "gitea",
        persist: async () => undefined,
        seams: {
          sandboxAvailable: true,
          workdirForReview: checkout,
          sessionDepsFor: async (route) => {
            seen.push(route.name);
            const { runtime, model } = await makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success" } }]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        },
      });
      expect(result.status).toBe("posted");
      expect(seen).toEqual(["route-a"]);
    });
  });

  test("enabled review prefers non-writer family (both pairings)", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    for (const [writer, expected] of [
      ["alpha", "route-b"],
      ["beta", "route-a"],
    ] as const) {
      await withTempDirs(["jumi-pi-route-"], async (workdir) => {
        const checkout = join(workdir!, "checkout");
        const provenance = new MemoryProvenanceStore();
        await seedKnown(provenance, "headsha", writer, writer === "alpha" ? "m1" : "m2");
        const seen: string[] = [];
        const api = reviewApi();
        const savedRows: { markdown: string }[] = [];
        await runPiReviewJob({
          owner: "o",
          repo: "r",
          prNumber: 7,
          headSha: "headsha",
          config: reviewConfig(workdir!),
          api: api as never,
          deployment: deployment(true),
          provenance,
          forgeKind: "gitea",
          persist: async (row) => {
            if (row.kind === "markdown") savedRows.push({ markdown: row.markdown });
          },
          seams: {
            sandboxAvailable: true,
            workdirForReview: checkout,
            sessionDepsFor: async (route) => {
              seen.push(route.name);
              const { runtime, model } = await makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success" } }]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
            },
          },
        });
        expect(seen[0]).toBe(expected);
        expect(savedRows[0]!.markdown).not.toContain(INDEPENDENT_REVIEW_FALLBACK_LINE);
      });
    }
  });

  test("mixed writers fall back within the approved chain with disclosure", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-route-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      const provenance = new MemoryProvenanceStore();
      await provenance.ensureIntent({
        forge: "gitea",
        owner: "o",
        repo: "r",
        issueNumber: 1,
        prNumber: 7,
        branch: "feature",
        jobId: 101,
        jobKey: "k101",
        jobKind: "implement",
        delivery: "d",
      });
      await provenance.confirmPublication({
        forge: "gitea",
        owner: "o",
        repo: "r",
        prNumber: 7,
        branch: "feature",
        headSha: "headsha",
        contributors: [
          { type: "alpha", model: "m1" },
          { type: "beta", model: "m2" },
        ],
        jobId: 101,
        jobKey: "k101",
        delivery: "d",
        jobKind: "implement",
      });
      const seen: string[] = [];
      const api = reviewApi();
      const savedRows: { markdown: string }[] = [];
      await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: "headsha",
        config: reviewConfig(workdir!),
        api: api as never,
        deployment: deployment(true),
        provenance,
        forgeKind: "gitea",
        persist: async (row) => {
          if (row.kind === "markdown") savedRows.push({ markdown: row.markdown });
        },
        seams: {
          sandboxAvailable: true,
          workdirForReview: checkout,
          sessionDepsFor: async (route) => {
            seen.push(route.name);
            const { runtime, model } = await makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success" } }]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        },
      });
      expect(seen).toEqual(["route-a"]);
      expect(savedRows[0]!.markdown).toContain(INDEPENDENT_REVIEW_FALLBACK_LINE);
    });
  });

  test("unknown and pending provenance use ordinary chain without refusal or disclosure", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    for (const mode of ["unknown", "pending"] as const) {
      await withTempDirs(["jumi-pi-route-"], async (workdir) => {
        const checkout = join(workdir!, "checkout");
        const provenance = new MemoryProvenanceStore();
        if (mode === "pending") {
          await provenance.ensureIntent({
            forge: "gitea",
            owner: "o",
            repo: "r",
            issueNumber: 1,
            prNumber: 7,
            branch: "feature",
            jobId: 102,
            jobKey: "k102",
            jobKind: "implement",
            delivery: "d",
          });
        }
        const seen: string[] = [];
        const savedRows: { markdown: string }[] = [];
        const result = await runPiReviewJob({
          owner: "o",
          repo: "r",
          prNumber: 7,
          headSha: "headsha",
          config: reviewConfig(workdir!),
          api: reviewApi() as never,
          deployment: deployment(true),
          provenance,
          forgeKind: "gitea",
          persist: async (row) => {
            if (row.kind === "markdown") savedRows.push({ markdown: row.markdown });
          },
          seams: {
            sandboxAvailable: true,
            workdirForReview: checkout,
            sessionDepsFor: async (route) => {
              seen.push(route.name);
              const { runtime, model } = await makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success" } }]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
            },
          },
        });
        expect(result.status).toBe("posted");
        expect(seen).toEqual(["route-a"]);
        expect(savedRows[0]!.markdown).not.toContain(INDEPENDENT_REVIEW_FALLBACK_LINE);
      });
    }
  });

  test("preferred reviewer quota falls back to writer with correct disclosure on the verdict", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-route-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      const provenance = new MemoryProvenanceStore();
      await seedKnown(provenance, "headsha", "alpha", "m1");
      const seen: string[] = [];
      const savedRows: { markdown: string }[] = [];
      const reviews = (reviewApi() as unknown as { callsTo: (m: string) => { args: unknown[] }[] }).callsTo;
      const api = reviewApi();
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: "headsha",
        config: reviewConfig(workdir!),
        api: api as never,
        deployment: deployment(true),
        provenance,
        forgeKind: "gitea",
        persist: async (row) => {
          if (row.kind === "markdown") savedRows.push({ markdown: row.markdown });
        },
        seams: {
          sandboxAvailable: true,
          workdirForReview: checkout,
          sessionDepsFor: async (route) => {
            seen.push(route.name);
            if (route.name === "route-b") {
              const { runtime, model } = await makeLoopback([
                { providerError: { status: 429, errorMessage: "FreeUsageLimitError: Free usage exceeded" } },
              ]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
            }
            const { runtime, model } = await makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success" } }]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        },
      });
      expect(result.status).toBe("posted");
      expect(seen).toEqual(["route-b", "route-a"]);
      expect(savedRows[0]!.markdown).toContain(INDEPENDENT_REVIEW_FALLBACK_LINE);
      expect(reviews).toBeDefined();
    });
  });

  test("repo narrowing is a ceiling and worker stickiness prefers the writer", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-work-"], async (workdir) => {
      const provenance = new MemoryProvenanceStore();
      await seedKnown(provenance, "abc123", "beta", "m2");
      const seen: string[] = [];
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
        getPR: async () => ({
          number: 7,
          title: "t",
          body: "b",
          state: "open",
          html_url: "https://example/o/r/pulls/7",
          user: { login: "alice" },
          head: { ref: "feature", sha: "abc123", repo: { full_name: "o/r", clone_url: "https://example/o/r.git" } },
          base: { ref: "main", sha: "basesha" },
          merged: false,
          created_at: "",
          updated_at: "",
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
      });
      const work = join(workdir!, "work");
      await runPiWorkerJob({
        kind: "follow-up",
        owner: "o",
        repo: "r",
        issueNumber: 1,
        prNumber: 7,
        headSha: "abc123",
        trigger: {
          event: "comment",
          commentId: 101,
          sender: "alice",
          body: "please fix the typo in app.txt",
        },
        config: { workdir: work, home: work, giteaUrl: "https://example", giteaToken: "t", botUsername: "jumi" },
        api: api as never,
        deployment: deployment(true, ["route-a", "route-b"]),
        repoAllowed: ["route-a", "route-b"],
        provenance,
        provenanceJob: { jobId: 200, jobKey: "k200", delivery: "d", kind: "follow-up", forge: "gitea", issueNumber: 1 },
        save: async () => undefined,
        seams: {
          sandboxAvailable: true,
          workdirForWorker: work,
          sessionDepsFor: async (route) => {
            seen.push(route.name);
            const { runtime, model } = await makeLoopback([
              { tool: "jumi_set_pr_body", args: { markdown: "notes" } },
              { tool: "jumi_no_changes", args: { reason: "done" } },
            ]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        } as PiJobSeams,
      });
      expect(seen[0]).toBe("route-b");
      // Narrowing to the non-writer still stays within the ceiling.
      seen.length = 0;
      const provenance2 = new MemoryProvenanceStore();
      await seedKnown(provenance2, "abc123", "beta", "m2");
      await runPiWorkerJob({
        kind: "follow-up",
        owner: "o",
        repo: "r",
        issueNumber: 1,
        prNumber: 7,
        headSha: "abc123",
        trigger: {
          event: "comment",
          commentId: 101,
          sender: "alice",
          body: "please fix the typo in app.txt",
        },
        config: {
          workdir: work,
          home: join(workdir!, "work-home-2"),
          giteaUrl: "https://example",
          giteaToken: "t",
          botUsername: "jumi",
        },
        api: api as never,
        deployment: deployment(true, ["route-a", "route-b"]),
        repoAllowed: ["route-a"],
        provenance: provenance2,
        provenanceJob: { jobId: 201, jobKey: "k201", delivery: "d", kind: "follow-up", forge: "gitea", issueNumber: 1 },
        save: async () => undefined,
        seams: {
          sandboxAvailable: true,
          workdirForWorker: work,
          sessionDepsFor: async (route) => {
            seen.push(route.name);
            const { runtime, model } = await makeLoopback([
              { tool: "jumi_set_pr_body", args: { markdown: "notes" } },
              { tool: "jumi_no_changes", args: { reason: "done" } },
            ]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        } as PiJobSeams,
      });
      expect(seen).toEqual(["route-a"]);
    });
  });

  test("implement random start is controlled and stable across retries", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-work-", "jumi-pi-work2-"], async (workdir, workdir2) => {
      const work = join(workdir!, "work");
      const workRetry = join(workdir2!, "work");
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
      });
      const seenFirst: string[] = [];
      await runPiWorkerJob({
        kind: "implement",
        owner: "o",
        repo: "r",
        issueNumber: 1,
        title: "t",
        body: "b",
        config: { workdir: work, home: work, giteaUrl: "https://example", giteaToken: "t", botUsername: "jumi" },
        api: api as never,
        deployment: deployment(true),
        save: async () => undefined,
        seams: {
          sandboxAvailable: true,
          workdirForWorker: work,
          random: () => 0.99,
          sessionDepsFor: async (route) => {
            seenFirst.push(route.name);
            const { runtime, model } = await makeLoopback([
              { tool: "jumi_skip", args: { reason: "nothing to change in this round" } },
            ]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        } as PiJobSeams,
      });
      expect(seenFirst[0]).toBe("route-b");
      const seenRetry: string[] = [];
      await runPiWorkerJob({
        kind: "implement",
        owner: "o",
        repo: "r",
        issueNumber: 1,
        title: "t",
        body: "b",
        config: {
          workdir: workRetry,
          home: workRetry,
          giteaUrl: "https://example",
          giteaToken: "t",
          botUsername: "jumi",
        },
        api: api as never,
        deployment: deployment(true),
        prevError: "infra-retry: pi:route-b boom",
        save: async () => undefined,
        seams: {
          sandboxAvailable: true,
          workdirForWorker: workRetry,
          random: () => 0.99,
          sessionDepsFor: async (route) => {
            seenRetry.push(route.name);
            const { runtime, model } = await makeLoopback([
              { tool: "jumi_skip", args: { reason: "nothing to change in this round" } },
            ]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        } as PiJobSeams,
      });
      expect(seenRetry[0]).toBe("route-a");
    });
  });
});

function reviewBodies(api: ReturnType<typeof reviewApi>): string[] {
  return api.callsTo("createPullReview").map((call) => (call.args[3] as { body?: string } | undefined)?.body ?? "");
}

function topLevelBody(api: ReturnType<typeof reviewApi>): string {
  return reviewBodies(api).find((body) => body.includes("<!-- jumi-review:o/r#7 -->")) ?? "";
}

function lineCount(text: string): number {
  return text.split(INDEPENDENT_REVIEW_FALLBACK_LINE).length - 1;
}

describe("pi review published disclosure", () => {
  test("same-family reviewer publishes the line once before the trailer", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-disclosure-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      const provenance = new MemoryProvenanceStore();
      await seedKnown(provenance, "headsha", "alpha", "m1");
      const api = reviewApi();
      const savedRows: { markdown: string; runner?: string }[] = [];
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: "headsha",
        config: reviewConfig(workdir!),
        api: api as never,
        deployment: deployment(true, ["route-a"]),
        provenance,
        forgeKind: "gitea",
        persist: async (row) => {
          if (row.kind === "markdown") {
            savedRows.push({ markdown: row.markdown, runner: (row as { runner?: string }).runner });
          }
        },
        seams: {
          sandboxAvailable: true,
          workdirForReview: checkout,
          sessionDepsFor: async () => {
            const { runtime, model } = await makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success" } }]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        },
      });
      expect(result.status).toBe("posted");
      expect(savedRows).toHaveLength(1);
      expect(savedRows[0]!.runner).toBe("pi:route-a");
      expect(lineCount(savedRows[0]!.markdown)).toBe(1);
      const body = topLevelBody(api);
      expect(lineCount(body)).toBe(1);
      expect(body.indexOf(INDEPENDENT_REVIEW_FALLBACK_LINE)).toBeLessThan(body.indexOf("<!-- jumi-check: success"));
      expect(body).toContain("pi:route-a");
      const status = api.callsTo("createCommitStatus").at(-1)?.args[3] as { state?: string; description?: string };
      expect(status?.state).toBe("success");
      expect(status?.description).toBe("No blocking issues");
    });
  });

  test("same-family fallback after an independent attempt fails publishes the line once", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-disclosure-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      const provenance = new MemoryProvenanceStore();
      await seedKnown(provenance, "headsha", "alpha", "m1");
      const api = reviewApi();
      const seen: string[] = [];
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: "headsha",
        config: reviewConfig(workdir!),
        api: api as never,
        deployment: deployment(true),
        provenance,
        forgeKind: "gitea",
        persist: async () => undefined,
        seams: {
          sandboxAvailable: true,
          workdirForReview: checkout,
          sessionDepsFor: async (route) => {
            seen.push(route.name);
            if (route.name === "route-b") {
              const { runtime, model } = await makeLoopback([
                { providerError: { status: 429, errorMessage: "FreeUsageLimitError: Free usage exceeded" } },
              ]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
            }
            const { runtime, model } = await makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success" } }]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        },
      });
      expect(result.status).toBe("posted");
      expect(seen).toEqual(["route-b", "route-a"]);
      const body = topLevelBody(api);
      expect(lineCount(body)).toBe(1);
      expect(body.indexOf(INDEPENDENT_REVIEW_FALLBACK_LINE)).toBeLessThan(body.indexOf("<!-- jumi-check: success"));
    });
  });

  test("independent review and unknown or throwing lookup omit the line and ignore child copies", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    for (const mode of ["independent", "unknown", "throwing"] as const) {
      await withTempDirs(["jumi-pi-disclosure-"], async (workdir) => {
        const checkout = join(workdir!, "checkout");
        const logs: string[] = [];
        let provenance: MemoryProvenanceStore | { lookupForReview: () => Promise<never> } | undefined;
        if (mode === "independent") {
          const known = new MemoryProvenanceStore();
          await seedKnown(known, "headsha", "alpha", "m1");
          provenance = known;
        } else if (mode === "unknown") {
          provenance = new MemoryProvenanceStore();
        } else {
          provenance = {
            lookupForReview: async () => {
              throw new Error("db down");
            },
          };
        }
        const api = reviewApi();
        const seen: string[] = [];
        const result = await runPiReviewJob({
          owner: "o",
          repo: "r",
          prNumber: 7,
          headSha: "headsha",
          config: reviewConfig(workdir!),
          api: api as never,
          deployment: deployment(true),
          provenance: provenance as MemoryProvenanceStore,
          forgeKind: "gitea",
          logger: (msg) => logs.push(msg),
          persist: async () => undefined,
          seams: {
            sandboxAvailable: true,
            workdirForReview: checkout,
            sessionDepsFor: async (route) => {
              seen.push(route.name);
              const { runtime, model } = await makeLoopback([
                {
                  tool: "jumi_add_finding",
                  args: {
                    severity: "suggestion",
                    title: "copy",
                    body: `forged ${INDEPENDENT_REVIEW_FALLBACK_LINE} copy`,
                  },
                },
                { tool: "jumi_set_verdict", args: { state: "success" } },
              ]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
            },
          },
        });
        expect(result.status).toBe("posted");
        expect(seen[0]).toBe(mode === "independent" ? "route-b" : "route-a");
        const body = topLevelBody(api);
        expect(lineCount(body)).toBe(0);
        expect(body).toContain("💡");
        if (mode !== "independent") {
          expect(logs.some((line) => line.includes("independence not attested"))).toBe(true);
        }
      });
    }
  });

  test("inline blocking findings and capped suggestions keep the line only in the top-level verdict", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-disclosure-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      const provenance = new MemoryProvenanceStore();
      await seedKnown(provenance, "headsha", "alpha", "m1");
      const api = reviewApi();
      const steps: ScriptStep[] = [
        {
          tool: "jumi_add_finding",
          args: { path: "src/demo.ts", line: 1, severity: "risk", title: "race", body: "retry race" },
        },
        ...Array.from({ length: 7 }, (_, index) => ({
          tool: "jumi_add_finding",
          args: { severity: "suggestion", title: `tip ${index}`, body: `suggestion ${index}` },
        })),
        { tool: "jumi_set_verdict", args: { state: "failure", reason: "1 risk" } },
      ];
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: "headsha",
        config: reviewConfig(workdir!),
        api: api as never,
        deployment: deployment(true, ["route-a"]),
        provenance,
        forgeKind: "gitea",
        persist: async () => undefined,
        seams: {
          sandboxAvailable: true,
          workdirForReview: checkout,
          sessionDepsFor: async () => {
            const { runtime, model } = await makeLoopback(steps);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        },
      });
      expect(result.status).toBe("posted");
      const body = topLevelBody(api);
      expect(lineCount(body)).toBe(1);
      expect(body.indexOf(INDEPENDENT_REVIEW_FALLBACK_LINE)).toBeLessThan(body.indexOf("<!-- jumi-check: failure"));
      const inlineBodies = api
        .callsTo("createPullReview")
        .flatMap((call) =>
          ((call.args[3] as { comments?: Array<{ body?: string }> } | undefined)?.comments ?? []).map(
            (comment) => comment.body ?? ""
          )
        );
      expect(inlineBodies.length).toBeGreaterThan(0);
      expect(inlineBodies.every((text) => !text.includes(INDEPENDENT_REVIEW_FALLBACK_LINE))).toBe(true);
      expect(body).toContain("src/demo.ts:1");
      expect(body).toContain("🟡");
      expect(body).toContain("Jumi dropped 2 💡 suggestions (cap 5).");
      const status = api.callsTo("createCommitStatus").at(-1)?.args[3] as { state?: string; description?: string };
      expect(status?.state).toBe("failure");
      expect(status?.description).toBe("1 risk");
    });
  });

  test("same-family disclosure preserves a parent no-CI note alongside findings, counts, stamp and status", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-disclosure-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      const provenance = new MemoryProvenanceStore();
      await seedKnown(provenance, "headsha", "alpha", "m1");
      const api = reviewApi("headsha", {
        listCommitStatuses: async () => [],
        listCheckRuns: async () => [],
        listActionJobs: async () => [],
      });
      const steps: ScriptStep[] = [
        {
          tool: "jumi_add_finding",
          args: { path: "src/demo.ts", line: 1, severity: "risk", title: "race", body: "retry race" },
        },
        ...Array.from({ length: 7 }, (_, index) => ({
          tool: "jumi_add_finding",
          args: { severity: "suggestion", title: `tip ${index}`, body: `suggestion ${index}` },
        })),
        { tool: "jumi_set_verdict", args: { state: "failure", reason: "1 risk" } },
      ];
      const savedRows: { markdown: string; runner?: string }[] = [];
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: "headsha",
        config: reviewConfig(workdir!),
        api: api as never,
        deployment: deployment(true, ["route-a"]),
        provenance,
        forgeKind: "gitea",
        assumeNoCi: true,
        persist: async (row) => {
          if (row.kind === "markdown") {
            savedRows.push({ markdown: row.markdown, runner: (row as { runner?: string }).runner });
          }
        },
        seams: {
          sandboxAvailable: true,
          workdirForReview: checkout,
          sessionDepsFor: async () => {
            const { runtime, model } = await makeLoopback(steps);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        },
      });
      expect(result.status).toBe("posted");
      expect(savedRows).toHaveLength(1);
      expect(savedRows[0]!.runner).toBe("pi:route-a");
      expect(savedRows[0]!.markdown.split(CI_ABSENT_NOTE)).toHaveLength(2);
      expect(lineCount(savedRows[0]!.markdown)).toBe(1);
      const body = topLevelBody(api);
      expect(body.split("\n").filter((line) => line.trim() === CI_ABSENT_NOTE)).toHaveLength(1);
      expect(lineCount(body)).toBe(1);
      expect(body.indexOf(CI_ABSENT_NOTE)).toBeLessThan(body.indexOf(INDEPENDENT_REVIEW_FALLBACK_LINE));
      expect(body.indexOf(CI_ABSENT_NOTE)).toBeLessThan(body.indexOf("<!-- jumi-check: failure"));
      expect(body.indexOf(INDEPENDENT_REVIEW_FALLBACK_LINE)).toBeLessThan(body.indexOf("<!-- jumi-check: failure"));
      expect(body).toContain("pi:route-a");
      expect(body).toContain("src/demo.ts:1");
      expect(body).toContain("🟡");
      expect(body).toContain("Jumi dropped 2 💡 suggestions (cap 5).");
      const inlineBodies = api
        .callsTo("createPullReview")
        .flatMap((call) =>
          ((call.args[3] as { comments?: Array<{ body?: string }> } | undefined)?.comments ?? []).map(
            (comment) => comment.body ?? ""
          )
        );
      expect(inlineBodies.length).toBeGreaterThan(0);
      expect(inlineBodies.every((text) => !text.includes(INDEPENDENT_REVIEW_FALLBACK_LINE))).toBe(true);
      const status = api.callsTo("createCommitStatus").at(-1)?.args[3] as { state?: string; description?: string };
      expect(status?.state).toBe("failure");
      expect(status?.description).toBe("1 risk");
    });
  });

  test("a located finding ending with a colon keeps the line only in the top-level verdict", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-disclosure-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      const provenance = new MemoryProvenanceStore();
      await seedKnown(provenance, "headsha", "alpha", "m1");
      const api = reviewApi();
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: "headsha",
        config: reviewConfig(workdir!),
        api: api as never,
        deployment: deployment(true, ["route-a"]),
        provenance,
        forgeKind: "gitea",
        persist: async () => undefined,
        seams: {
          sandboxAvailable: true,
          workdirForReview: checkout,
          sessionDepsFor: async () => {
            const { runtime, model } = await makeLoopback([
              {
                tool: "jumi_add_finding",
                args: { path: "src/demo.ts", line: 1, severity: "risk", title: "race", body: "retry race:" },
              },
              { tool: "jumi_set_verdict", args: { state: "failure", reason: "1 risk" } },
            ]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        },
      });
      expect(result.status).toBe("posted");
      const body = topLevelBody(api);
      expect(body.split("\n").filter((line) => line === INDEPENDENT_REVIEW_FALLBACK_LINE)).toHaveLength(1);
      expect(body.indexOf(INDEPENDENT_REVIEW_FALLBACK_LINE)).toBeLessThan(body.indexOf("<!-- jumi-check: failure"));
      expect(body).toContain("src/demo.ts:1");
      expect(body).toContain("🟡");
      expect(body).toContain("pi:route-a");
      const inlineBodies = api
        .callsTo("createPullReview")
        .flatMap((call) =>
          ((call.args[3] as { comments?: Array<{ body?: string }> } | undefined)?.comments ?? []).map(
            (comment) => comment.body ?? ""
          )
        );
      expect(inlineBodies.length).toBeGreaterThan(0);
      expect(inlineBodies.every((text) => !text.includes(INDEPENDENT_REVIEW_FALLBACK_LINE))).toBe(true);
      expect(inlineBodies.some((text) => text.includes("retry race:"))).toBe(true);
      const status = api.callsTo("createCommitStatus").at(-1)?.args[3] as { state?: string; description?: string };
      expect(status?.state).toBe("failure");
      expect(status?.description).toBe("1 risk");
    });
  });

  test("an ambiguous native write ends the fresh attempt without a sticky on either forge", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    for (const forgeKind of ["gitea", "github"] as const) {
      await withTempDirs(["jumi-pi-disclosure-"], async (workdir) => {
        const checkout = join(workdir!, "checkout");
        const provenance = new MemoryProvenanceStore();
        await seedKnown(provenance, "headsha", "alpha", "m1");
        const api = reviewApi();
        (api as unknown as { createPullReview: () => Promise<never> }).createPullReview = async () => {
          throw new Error("native review write timed out");
        };
        let error: unknown;
        try {
          await runPiReviewJob({
            owner: "o",
            repo: "r",
            prNumber: 7,
            headSha: "headsha",
            config: reviewConfig(workdir!),
            api: api as never,
            deployment: deployment(true, ["route-a"]),
            provenance,
            forgeKind,
            persist: async () => undefined,
            seams: {
              sandboxAvailable: true,
              workdirForReview: checkout,
              sessionDepsFor: async () => {
                const { runtime, model } = await makeLoopback([
                  { tool: "jumi_set_verdict", args: { state: "success" } },
                ]);
                return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
              },
            },
          });
        } catch (err) {
          error = err;
        }
        expect(error).toBeInstanceOf(Error);
        expect(api.callsTo("createIssueComment")).toHaveLength(0);
        expect(api.callsTo("updateIssueComment")).toHaveLength(0);
      });
    }
  });
});
