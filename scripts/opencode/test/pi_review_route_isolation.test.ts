import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { makeReviewApi } from "../src/forge_fake.ts";
import { type PiJobSeams, runPiReviewJob } from "../src/pi_jobs.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import {
  buildReviewMetaBlock,
  deriveReviewMetaKey,
  encodeMetaPayload,
  insertReviewMetaBeforeTrailer,
  sha256Hex,
  signMetaPayload,
} from "../src/review_meta.ts";
import { makeFile } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs } from "./harness/temp.ts";

const ZEN = "https://opencode.ai/zen/v1";
const HEAD = "abc1234def5678abc1234def5678abc1234def56";
const SECRET = "test-route-isolation-secret-1";
const ABANDONED = "ABANDONED-FINDING-1219";

function catalog(publicOnlySecond = false): PiProfileCatalog {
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
    "route-b": {
      provider: "beta",
      model: "m2",
      endpoint: ZEN,
      fundingPool: "pool-b",
      payer: "payer-b",
      credentialRef: "env:FICTIONAL_B",
      scopes: publicOnlySecond ? ["public"] : ["public", "private"],
    },
  };
}

function deployment(allowlist: string[] = ["route-a", "route-b"]) {
  return { mode: "pi" as const, catalog: catalog(), allowlist };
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
        const next: ScriptStep | { text: string } =
          queue.shift() ?? (sticky ? { providerError: sticky } : { text: "done" });
        if ("providerError" in next) {
          const spec = (
            next as { providerError: { status?: number; errorMessage: string; headers?: Record<string, string> } }
          ).providerError;
          sticky = spec;
          const status = spec.status ?? 500;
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
    id: "jumi-pi-isolation-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-isolation-loopback",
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
  const model = runtime.getModel("jumi-pi-isolation-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const };
}

let restoreUnsandboxed: (() => void) | undefined;
afterEach(() => {
  restoreUnsandboxed?.();
  restoreUnsandboxed = undefined;
});

function reviewApi(opts: { priorBodies?: string[]; privateRepo?: boolean } = {}) {
  const priors = opts.priorBodies ?? [];
  return makeReviewApi({
    getRepo: async () => ({
      name: "demo",
      full_name: "o/r",
      html_url: "https://example/o/r",
      clone_url: "https://example/o/r.git",
      default_branch: "main",
      owner: { login: "o" },
      private: opts.privateRepo === true,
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
    listIssueComments: async () =>
      priors.map((body, i) => ({ id: 100 + i, body, user: { login: "jumi" }, created_at: "", updated_at: "" })),
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
  });
}

function reviewConfig(workdir: string) {
  return {
    workdir,
    home: workdir,
    giteaUrl: "https://example",
    giteaToken: "fictional-token",
    botUsername: "jumi",
    opencodeTimeoutMs: 60000,
  };
}

function signedPrior(opts: { key: string; text: string; head?: string }): string {
  const head = opts.head ?? HEAD;
  const marker = "<!-- jumi-review:o/r#7 -->";
  const bodyWithoutMeta = `${marker}\n### Jumi review\n\nReviewed commit: \`${head}\`\n\n${opts.text}\n\n<!-- jumi-check: success -->`;
  const payload = {
    v: 1 as const,
    forge: "example/jumi",
    repo: "o/r",
    pr: 7,
    head,
    state: "success" as const,
    md: sha256Hex(bodyWithoutMeta),
    findings: [{ k: opts.key, s: "suggestion" as const, p: "body" as const, proof: 0 as const, o: 1 as const }],
  };
  const hex = encodeMetaPayload(payload);
  const sig = signMetaPayload(hex, deriveReviewMetaKey(SECRET));
  return insertReviewMetaBeforeTrailer(bodyWithoutMeta, buildReviewMetaBlock(hex, sig));
}

describe("pi review route isolation", () => {
  test("abandoned finding does not leak into successor review", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-isolation-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      const api = reviewApi();
      const seen: string[] = [];
      const saved: Array<{ markdown: string; runner?: string; record?: unknown }> = [];
      const seams: PiJobSeams = {
        sandboxAvailable: true,
        workdirForReview: checkout,
        sessionDepsFor: async (route) => {
          seen.push(route.name);
          if (route.name === "route-a") {
            return makeLoopback([
              { tool: "jumi_add_finding", args: { severity: "suggestion", title: ABANDONED, body: ABANDONED } },
              { providerError: { status: 503, errorMessage: "Service unavailable: transient 503 boom" } },
            ]);
          }
          return makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success" } }]);
        },
      };
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: HEAD,
        config: reviewConfig(workdir!),
        api: api as never,
        deployment: deployment(),
        forgeKind: "gitea",
        persist: async (row) => {
          if (row.kind === "markdown")
            saved.push({
              markdown: row.markdown,
              runner: (row as { runner?: string }).runner,
              record: (row as { record?: unknown }).record,
            });
        },
        seams,
      });
      expect(result.status).toBe("posted");
      expect(seen).toEqual(["route-a", "route-b"]);
      expect(saved).toHaveLength(1);
      expect(saved[0]!.runner).toBe("pi:route-b");
      expect(saved[0]!.markdown).not.toContain(ABANDONED);
      const record = saved[0]!.record as { findings?: Array<{ title?: string; body?: string }> } | undefined;
      expect(JSON.stringify(record ?? {})).not.toContain(ABANDONED);
      const reviewCalls = [...api.callsTo("createPullReview"), ...api.callsTo("createIssueComment")];
      expect(reviewCalls.length).toBeGreaterThan(0);
      expect(JSON.stringify(reviewCalls)).not.toContain(ABANDONED);
    });
  });

  test("abandoned verdict does not publish when successor sets none", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-isolation-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      const api = reviewApi();
      const saved: Array<{ kind: string; markdown?: string }> = [];
      const seams: PiJobSeams = {
        sandboxAvailable: true,
        workdirForReview: checkout,
        sessionDepsFor: async (route) => {
          if (route.name === "route-a") {
            return makeLoopback([
              {
                tool: "jumi_add_finding",
                args: { severity: "suggestion", title: "abandoned note", body: "abandoned note" },
              },
              { tool: "jumi_set_verdict", args: { state: "success" } },
              { providerError: { status: 503, errorMessage: "Service unavailable: transient 503 after verdict" } },
            ]);
          }
          return makeLoopback([{ text: "successor sets no verdict" }]);
        },
      };
      let error: unknown;
      try {
        await runPiReviewJob({
          owner: "o",
          repo: "r",
          prNumber: 7,
          headSha: HEAD,
          config: reviewConfig(workdir!),
          api: api as never,
          deployment: deployment(),
          forgeKind: "gitea",
          persist: async (row) => {
            saved.push({ kind: row.kind, markdown: (row as { markdown?: string }).markdown });
          },
          seams,
        });
      } catch (err) {
        error = err;
      }
      expect(error).toBeDefined();
      expect(saved.filter((row) => row.kind === "markdown")).toHaveLength(0);
      expect([...api.callsTo("createPullReview"), ...api.callsTo("createIssueComment")]).toHaveLength(0);
    });
  });

  test("refused successor never promotes abandoned verdict", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-isolation-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      const api = reviewApi({ privateRepo: true });
      const saved: Array<{ kind: string }> = [];
      const seen: string[] = [];
      const privateCatalog: PiProfileCatalog = {
        "route-a": {
          provider: "alpha",
          model: "m1",
          endpoint: ZEN,
          fundingPool: "pool-a",
          payer: "payer-a",
          credentialRef: "env:FICTIONAL_A",
          scopes: ["public", "private"],
        },
        "route-b": {
          provider: "beta",
          model: "m2",
          endpoint: ZEN,
          fundingPool: "pool-b",
          payer: "payer-b",
          credentialRef: "env:FICTIONAL_B",
          scopes: ["public"],
        },
      };
      const seams: PiJobSeams = {
        sandboxAvailable: true,
        workdirForReview: checkout,
        sessionDepsFor: async (route) => {
          seen.push(route.name);
          return makeLoopback([
            {
              tool: "jumi_add_finding",
              args: { severity: "suggestion", title: "abandoned note", body: "abandoned note" },
            },
            { tool: "jumi_set_verdict", args: { state: "success" } },
            { providerError: { status: 503, errorMessage: "Service unavailable: transient 503 after verdict" } },
          ]);
        },
      };
      let error: unknown;
      try {
        await runPiReviewJob({
          owner: "o",
          repo: "r",
          prNumber: 7,
          headSha: HEAD,
          config: reviewConfig(workdir!),
          api: api as never,
          deployment: { mode: "pi" as const, catalog: privateCatalog, allowlist: ["route-a", "route-b"] },
          forgeKind: "gitea",
          persist: async (row) => {
            saved.push({ kind: row.kind });
          },
          seams,
        });
      } catch (err) {
        error = err;
      }
      expect(seen).toEqual(["route-a"]);
      expect(error).toBeDefined();
      expect(String(error)).toContain("transient 503 after verdict");
      expect(saved.filter((row) => row.kind === "markdown")).toHaveLength(0);
      expect([...api.callsTo("createPullReview"), ...api.callsTo("createIssueComment")]).toHaveLength(0);
    });
  });

  test("abandoned disposition cannot satisfy successor; successor disposition publishes", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const priorKey = "k_prior_1219";
    const priorText = "💡 suggestion: prior suggestion text";
    const priorBody = signedPrior({ key: priorKey, text: priorText });
    // Abandoned-only disposition: successor sets no disposition, so no verdict may publish.
    await withTempDirs(["jumi-pi-isolation-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      const api = reviewApi({ priorBodies: [priorBody] });
      const saved: Array<{ kind: string }> = [];
      const seams: PiJobSeams = {
        sandboxAvailable: true,
        workdirForReview: checkout,
        sessionDepsFor: async (route) => {
          if (route.name === "route-a") {
            return makeLoopback([
              { tool: "jumi_set_disposition", args: { key: priorKey, disposition: "fixed" } },
              { tool: "jumi_set_verdict", args: { state: "success" } },
              { providerError: { status: 503, errorMessage: "Service unavailable: transient 503 after verdict" } },
            ]);
          }
          return makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success" } }]);
        },
      };
      let error: unknown;
      try {
        await runPiReviewJob({
          owner: "o",
          repo: "r",
          prNumber: 7,
          headSha: HEAD,
          config: reviewConfig(workdir!),
          api: api as never,
          deployment: deployment(),
          forgeKind: "gitea",
          webhookSecret: SECRET,
          persist: async (row) => {
            saved.push({ kind: row.kind });
          },
          seams,
        });
      } catch (err) {
        error = err;
      }
      expect(error).toBeDefined();
      expect(saved.filter((row) => row.kind === "markdown")).toHaveLength(0);
      expect([...api.callsTo("createPullReview"), ...api.callsTo("createIssueComment")]).toHaveLength(0);
    });
    // Successor supplies its own disposition: key and successor disposition survive.
    await withTempDirs(["jumi-pi-isolation-"], async (workdir) => {
      const checkout = join(workdir!, "checkout");
      const api = reviewApi({ priorBodies: [priorBody] });
      const saved: Array<{ markdown: string; record?: unknown }> = [];
      const seams: PiJobSeams = {
        sandboxAvailable: true,
        workdirForReview: checkout,
        sessionDepsFor: async (route) => {
          if (route.name === "route-a") {
            return makeLoopback([
              { tool: "jumi_set_disposition", args: { key: priorKey, disposition: "fixed" } },
              { tool: "jumi_set_verdict", args: { state: "success" } },
              { providerError: { status: 503, errorMessage: "Service unavailable: transient 503 after verdict" } },
            ]);
          }
          return makeLoopback([
            { tool: "jumi_set_disposition", args: { key: priorKey, disposition: "fixed" } },
            { tool: "jumi_set_verdict", args: { state: "success" } },
          ]);
        },
      };
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: HEAD,
        config: reviewConfig(workdir!),
        api: api as never,
        deployment: deployment(),
        forgeKind: "gitea",
        webhookSecret: SECRET,
        persist: async (row) => {
          if (row.kind === "markdown")
            saved.push({ markdown: row.markdown, record: (row as { record?: unknown }).record });
        },
        seams,
      });
      expect(result.status).toBe("posted");
      expect(saved).toHaveLength(1);
      const record = saved[0]!.record as
        | { dispositions?: Array<{ key: string; disposition: string; by: string }> }
        | undefined;
      expect(record?.dispositions).toContainEqual({ key: priorKey, disposition: "fixed", by: "reviewer" });
    });
  });
});
