import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { makeIssueApi } from "../src/forge_fake.ts";
import { runPiWorkerJob } from "../src/pi_jobs.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { withTempDirs } from "./harness/temp.ts";

function catalog(): PiProfileCatalog {
  return {
    "route-a": {
      provider: "alpha",
      model: "m1",
      endpoint: "https://opencode.ai/zen/v1",
      fundingPool: "pool-a",
      payer: "payer-a",
      credentialRef: "env:A",
      scopes: ["public", "private"],
    },
  };
}

function deployment() {
  return { mode: "pi" as const, catalog: catalog(), allowlist: ["route-a"] };
}

type ScriptStep = { tool: string; args: Record<string, unknown> } | { text: string };

async function makeLoopback(steps: ScriptStep[]) {
  const queue = [...steps];
  const api = {
    streamSimple(model: never, _context: never) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        const next: ScriptStep | { text: string } = queue.shift() ?? { text: "done" };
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
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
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
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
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
    id: "jumi-pi-finding-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-finding-loopback",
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
  const model = runtime.getModel("jumi-pi-finding-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

describe("pi follow-up finding responses", () => {
  test("a worker answer reaches recordFindingResponse with its status and reason", async () => {
    await withTempDirs(["jumi-pi-finding-"], async (dir) => {
      const work = join(dir!, "work");
      await mkdir(work, { recursive: true });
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
            body: "please address the fp note in src/a.ts",
            user: { login: "alice" },
            created_at: "",
            updated_at: "",
          },
        ],
      });
      const calls: Array<{
        owner: string;
        repo: string;
        prNumber: number;
        status: string;
        reason: string;
      }> = [];
      const ledger = {
        recordFindingResponse: async (opts: {
          owner: string;
          repo: string;
          prNumber: number;
          status: string;
          reason: string;
        }) => {
          calls.push({ ...opts });
          return true;
        },
      };
      const logs: string[] = [];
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
          body: "please address the fp note in src/a.ts",
        },
        config: { workdir: work, home: work, giteaUrl: "https://example", giteaToken: "t", botUsername: "jumi" },
        api: api as never,
        logger: (message: string) => {
          logs.push(message);
        },
        deployment: deployment(),
        ledger,
        save: async () => undefined,
        seams: {
          sandboxAvailable: true,
          workdirForWorker: work,
          sessionDepsFor: async () => {
            const { runtime, model } = await makeLoopback([
              {
                tool: "jumi_finding_response",
                args: { finding: "src/a.ts:10: fp note", status: "fixed", reason: "fixed it" },
              },
              { tool: "jumi_set_pr_body", args: { markdown: "follow-up notes" } },
              // A clean-tree report keeps the scripted session complete even
              // when the temp dir sits outside any git checkout (where the
              // parent-observed diff is clean and the session would otherwise
              // end incomplete before the ledger write runs).
              {
                tool: "jumi_no_changes",
                args: { reason: "No tree changes were needed. The findings are answered above." },
              },
            ]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        },
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.status).toBe("fixed");
      expect(calls[0]?.reason).toBe("fixed it");
      expect(calls[0]?.prNumber).toBe(7);
      expect(logs.join("\n")).toContain("finding_response(s) recorded");
    });
  });
});
