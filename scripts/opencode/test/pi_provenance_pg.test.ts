/**
 * Pi writer provenance publication/ledger integration (jumi#1115).
 *
 * Real Postgres (`PgReviewJobStore`), real git (bare remote + parent push),
 * fake forge. Every case checks the stored record through the actual
 * reviewer lookup for the exact head (`lookupForReview`), not just the
 * attempt stamp or a mock method call.
 */

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import { PI_PARENT_GIT_EXPECTED_ORIGIN_ENV } from "../src/pi_parent_git.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { confirmPiWorkerPublication, preparePiWorkerProvenance } from "../src/pi_provenance.ts";
import type { IssueApi } from "../src/ports.ts";
import { ProvenanceCollector } from "../src/provenance.ts";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeIssueJob, makeWorkerConfig } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const ZEN = "https://opencode.ai/zen/v1";
const GO = "https://opencode.ai/zen/go/v1";

function provenanceCatalog(): PiProfileCatalog {
  return {
    "pi-prova-a": {
      provider: "opencode",
      model: "prova-model-a",
      effort: "high",
      endpoint: ZEN,
      fundingPool: "pool-a",
      payer: "payer-a",
      credentialRef: "env:EXAMPLE_A",
      scopes: ["public"],
    },
    "pi-prova-b": {
      provider: "opencode-go",
      model: "prova-model-b",
      effort: "high",
      endpoint: GO,
      fundingPool: "pool-b",
      payer: "payer-b",
      credentialRef: "env:EXAMPLE_B",
      scopes: ["public"],
    },
  };
}

type ScriptStep =
  | { tool: string; args: Record<string, unknown> }
  | { text: string }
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
        const next = queue.shift() ?? (stickyProviderError ? { providerError: stickyProviderError } : { text: "done" });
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
      return (this as unknown as { streamSimple: (model: never, context: never) => never }).streamSimple(
        model,
        context
      );
    },
  };
  const provider = createProvider({
    id: "jumi-pi-prov-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-prov-loopback",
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
  const model = runtime.getModel("jumi-pi-prov-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

function seamsFor(stepsByRoute: Record<string, ScriptStep[]>): PiJobSeams {
  return {
    sandboxAvailable: true,
    sessionDepsFor: async (route) => {
      const steps = stepsByRoute[route.name] ?? stepsByRoute["*"] ?? [{ text: "done" }];
      const { runtime, model } = await makeLoopback(steps);
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
    },
  };
}

function git(cwd: string, args: string[], env?: Record<string, string>): void {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", ...(env ? { env } : {}) });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
}

function gitOut(cwd: string, args: string[], env?: Record<string, string>): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", ...(env ? { env } : {}) });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
  return String(proc.stdout).trim();
}

async function seedBare(bare: string, seed: string): Promise<void> {
  git(process.cwd(), ["init", "-q", seed]);
  git(seed, ["config", "user.email", "test@example.com"]);
  git(seed, ["config", "user.name", "test"]);
  await writeFile(join(seed, "app.txt"), "broken\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "init"]);
  git(seed, ["branch", "-M", "main"]);
  git(process.cwd(), ["clone", "-q", "--bare", seed, bare]);
}

describePg("Pi writer provenance against real postgres", () => {
  let sql!: SqlClient;
  let store!: PgReviewJobStore;

  beforeAll(async () => {
    if (!pgDatabaseUrl) return;
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgReviewJobStore(sql);
    await store.migrate();
  });

  afterAll(async () => {
    await (sql as SqlClient | undefined)?.close?.();
  });

  beforeEach(async () => {
    if (!pgDatabaseUrl) return;
    await sql.unsafe(
      `TRUNCATE review_jobs, follow_up_wake_causes, issue_skip_latches, jumi_run_usage RESTART IDENTITY`
    );
    await sql.unsafe(`TRUNCATE role_gates`);
    await sql.unsafe(`TRUNCATE pr_writer_provenance, pr_publication_intents RESTART IDENTITY`);
    await sql.unsafe(`DROP TABLE IF EXISTS pr_writer_provenance_tmp`);
    await store.migrate();
    store = new PgReviewJobStore(sql);
    await store.migrate();
  });

  test("initial PR publication records the actual Pi model identity", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const home = await mkdtemp(join(tmpdir(), "jumi-pi-prov-home-"));
      const work = await mkdtemp(join(tmpdir(), "jumi-pi-prov-work-"));
      const bare = await mkdtemp(join(tmpdir(), "jumi-pi-prov-bare-"));
      const seed = await mkdtemp(join(tmpdir(), "jumi-pi-prov-seed-"));
      try {
        await seedBare(bare, seed);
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
        const tick = await processWorkerTick(
          store,
          makeWorkerConfig({ workdir: work, home, harnessMode: "pi" }),
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: { mode: "pi", catalog: provenanceCatalog(), allowlist: ["pi-prova-a"] },
            piSeams: {
              ...seamsFor({
                "pi-prova-a": [
                  { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                  { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
                  { tool: "jumi_set_handoff", args: { notes: "edited" } },
                ],
              }),
              prepareCheckout: async (dir) => {
                await rm(dir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare, dir]);
                git(dir, ["checkout", "-qB", "jumi/issue-12-fix-the-thing", "origin/main"]);
                return {
                  branch: "jumi/issue-12-fix-the-thing",
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file", [PI_PARENT_GIT_EXPECTED_ORIGIN_ENV]: bare },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        const branch = "jumi/issue-12-fix-the-thing";
        const headSha = gitOut(bare, ["rev-parse", branch]);
        const review = await store.provenance.lookupForReview({
          forge: "gitea",
          owner: "kirmanak",
          repo: "demo",
          prNumber: 3,
          headSha,
          branch,
        });
        expect(review.status).toBe("known");
        expect(review.contributors).toEqual([{ type: "opencode", model: "prova-model-a" }]);
        expect(review.publisher).toEqual({ type: "opencode", model: "prova-model-a" });
        const intent = await store.provenance.getIntent(1);
        expect(intent?.status).toBe("confirmed");
      } finally {
        await rm(home, { recursive: true, force: true });
        await rm(work, { recursive: true, force: true });
        await rm(bare, { recursive: true, force: true });
        await rm(seed, { recursive: true, force: true });
      }
    });
  });

  test("follow-up preserves earlier contributors across pushes", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const home = await mkdtemp(join(tmpdir(), "jumi-pi-prov-home-"));
      const work = await mkdtemp(join(tmpdir(), "jumi-pi-prov-work-"));
      const bare = await mkdtemp(join(tmpdir(), "jumi-pi-prov-bare-"));
      const seed = await mkdtemp(join(tmpdir(), "jumi-pi-prov-seed-"));
      try {
        await seedBare(bare, seed);
        await store.enqueueIssue(makeIssueJob());
        const baseApi = makeIssueApi({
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
        await processWorkerTick(
          store,
          makeWorkerConfig({ workdir: work, home, harnessMode: "pi" }),
          baseApi as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: { mode: "pi", catalog: provenanceCatalog(), allowlist: ["pi-prova-a"] },
            piSeams: {
              ...seamsFor({
                "pi-prova-a": [
                  { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                  { tool: "jumi_set_pr_body", args: { markdown: "fix" } },
                  { tool: "jumi_set_handoff", args: { notes: "edited" } },
                ],
              }),
              prepareCheckout: async (dir) => {
                await rm(dir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare, dir]);
                git(dir, ["checkout", "-qB", "jumi/issue-12-fix-the-thing", "origin/main"]);
                return {
                  branch: "jumi/issue-12-fix-the-thing",
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file", [PI_PARENT_GIT_EXPECTED_ORIGIN_ENV]: bare },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        const branch = "jumi/issue-12-fix-the-thing";
        const firstHead = gitOut(bare, ["rev-parse", branch]);
        await store.enqueueIssue(
          makeIssueJob({
            delivery: "delivery-2",
            mode: "follow-up",
            prNumber: 3,
            headSha: firstHead,
            trigger: {
              event: "comment",
              commentId: 101,
              sender: "alice",
              body: "please add a second file",
            },
          })
        );
        const followApi = makeIssueApi({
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
            number: 3,
            title: "t",
            body: "b",
            state: "open" as const,
            html_url: "https://gitea.example/kirmanak/demo/pulls/3",
            user: { login: "alice" },
            head: { ref: branch, sha: firstHead, repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
          listIssueComments: async () => [
            {
              id: 101,
              body: "please add a second file",
              user: { login: "alice" },
              created_at: "",
              updated_at: "",
            },
          ],
        });
        await processWorkerTick(
          store,
          makeWorkerConfig({ workdir: work, home, harnessMode: "pi" }),
          followApi as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: { mode: "pi", catalog: provenanceCatalog(), allowlist: ["pi-prova-b"] },
            piSeams: {
              ...seamsFor({
                "pi-prova-b": [
                  { tool: "write", args: { path: "second.txt", content: "more\n" } },
                  { tool: "jumi_set_pr_body", args: { markdown: "follow-up" } },
                  { tool: "jumi_set_handoff", args: { notes: "second" } },
                ],
              }),
              prepareCheckout: async (dir) => {
                await rm(dir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare, dir]);
                git(dir, ["checkout", "-qB", branch, `origin/${branch}`]);
                return {
                  branch,
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file", [PI_PARENT_GIT_EXPECTED_ORIGIN_ENV]: bare },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        const secondHead = gitOut(bare, ["rev-parse", branch]);
        expect(secondHead).not.toBe(firstHead);
        const review = await store.provenance.lookupForReview({
          forge: "gitea",
          owner: "kirmanak",
          repo: "demo",
          prNumber: 3,
          headSha: secondHead,
          branch,
        });
        expect(review.status).toBe("known");
        expect(review.contributors).toEqual([
          { type: "opencode", model: "prova-model-a" },
          { type: "opencode-go", model: "prova-model-b" },
        ]);
      } finally {
        await rm(home, { recursive: true, force: true });
        await rm(work, { recursive: true, force: true });
        await rm(bare, { recursive: true, force: true });
        await rm(seed, { recursive: true, force: true });
      }
    });
  });

  test("conflict push records the resolving Pi model", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const home = await mkdtemp(join(tmpdir(), "jumi-pi-prov-home-"));
      const work = await mkdtemp(join(tmpdir(), "jumi-pi-prov-work-"));
      const bare = await mkdtemp(join(tmpdir(), "jumi-pi-prov-bare-"));
      const seed = await mkdtemp(join(tmpdir(), "jumi-pi-prov-seed-"));
      try {
        git(process.cwd(), ["init", "-q", seed]);
        git(seed, ["config", "user.email", "test@example.com"]);
        git(seed, ["config", "user.name", "test"]);
        await writeFile(join(seed, "app.txt"), "common\n");
        git(seed, ["add", "-A"]);
        git(seed, ["commit", "-qm", "init"]);
        git(seed, ["branch", "-M", "main"]);
        const base = gitOut(seed, ["rev-parse", "HEAD"]);
        await writeFile(join(seed, "app.txt"), "main version\n");
        git(seed, ["commit", "-qam", "main change"]);
        git(seed, ["checkout", "-qb", "feature", base]);
        await writeFile(join(seed, "app.txt"), "feature version\n");
        git(seed, ["commit", "-qam", "feature change"]);
        git(process.cwd(), ["clone", "-q", "--bare", seed, bare]);
        const featureHead = gitOut(bare, ["rev-parse", "feature"]);
        await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: featureHead }));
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
            state: "open" as const,
            html_url: "https://gitea.example/kirmanak/demo/pulls/19",
            user: { login: "alice" },
            head: { ref: "feature", sha: featureHead, repo: { full_name: "kirmanak/demo", clone_url: "x" } },
            base: { ref: "main", sha: "basesha" },
            merged: false,
            created_at: "",
            updated_at: "",
          }),
        });
        const env = {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: process.env.HOME ?? "/tmp",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_ALLOW_PROTOCOL: "file",
          [PI_PARENT_GIT_EXPECTED_ORIGIN_ENV]: bare,
        };
        await processWorkerTick(
          store,
          makeWorkerConfig({ workdir: work, home, harnessMode: "pi" }),
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: { mode: "pi", catalog: provenanceCatalog(), allowlist: ["pi-prova-b"] },
            piSeams: {
              ...seamsFor({
                "pi-prova-b": [
                  { tool: "write", args: { path: "app.txt", content: "resolved\n" } },
                  { tool: "jumi_set_pr_body", args: { markdown: "resolved" } },
                  { tool: "jumi_set_handoff", args: { notes: "resolved" } },
                ],
              }),
              prepareCheckout: async (dir) => {
                await rm(dir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare, dir], env);
                git(dir, ["checkout", "-qB", "feature", "origin/feature"], env);
                return { branch: "feature", env, cleanup: async () => undefined };
              },
            },
          },
          () => undefined
        );
        const pushed = gitOut(bare, ["rev-parse", "feature"], env);
        expect(pushed).not.toBe(featureHead);
        const review = await store.provenance.lookupForReview({
          forge: "gitea",
          owner: "kirmanak",
          repo: "demo",
          prNumber: 19,
          headSha: pushed,
          branch: "feature",
        });
        expect(review.status).toBe("known");
        expect(review.contributors).toEqual([{ type: "opencode-go", model: "prova-model-b" }]);
      } finally {
        await rm(home, { recursive: true, force: true });
        await rm(work, { recursive: true, force: true });
        await rm(bare, { recursive: true, force: true });
        await rm(seed, { recursive: true, force: true });
      }
    });
  });

  test("parent-only merge preserves prior provenance without a new author", async () => {
    if (!pgDatabaseUrl) return;
    await store.provenance.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "feature",
      jobId: 9001,
      jobKey: "follow-up:kirmanak/demo#7:9001",
      jobKind: "follow-up",
      delivery: "d9001",
    });
    await store.provenance.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "feature",
      headSha: "prev-tree-head",
      contributors: [{ type: "opencode", model: "prova-model-a" }],
      publisher: { type: "opencode", model: "prova-model-a" },
      jobId: 9000,
      jobKey: "implement:kirmanak/demo#12",
      delivery: "d9000",
      jobKind: "implement",
      issueNumber: 12,
    });
    const work = await mkdtemp(join(tmpdir(), "jumi-pi-prov-parent-"));
    try {
      git(process.cwd(), ["init", "-q", work]);
      git(work, ["config", "user.email", "test@example.com"]);
      git(work, ["config", "user.name", "test"]);
      await writeFile(join(work, "app.txt"), "same\n");
      git(work, ["add", "-A"]);
      git(work, ["commit", "-qm", "base"]);
      const prev = gitOut(work, ["rev-parse", "HEAD"]);
      git(work, ["commit", "-q", "--allow-empty", "-m", "parent-only"]);
      const next = gitOut(work, ["rev-parse", "HEAD"]);
      expect(next).not.toBe(prev);
      const opts = await preparePiWorkerProvenance({
        provenance: store.provenance,
        provenanceJob: {
          jobId: 9001,
          jobKey: "follow-up:kirmanak/demo#7:9001",
          delivery: "d9001",
          kind: "follow-up",
          forge: "gitea",
          issueNumber: 12,
        },
        owner: "kirmanak",
        repo: "demo",
        prNumber: 7,
        branch: "feature",
        logger: () => undefined,
      });
      const collector = new ProvenanceCollector();
      collector.noteContributors([{ type: "opencode-go", model: "prova-model-b" }], {
        type: "opencode-go",
        model: "prova-model-b",
      });
      await store.provenance.ensureIntent({
        forge: "gitea",
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 12,
        prNumber: 7,
        branch: "feature",
        jobId: 9002,
        jobKey: "follow-up:kirmanak/demo#7:9002",
        jobKind: "follow-up",
        delivery: "d9002",
      });
      const opts2 = await preparePiWorkerProvenance({
        provenance: store.provenance,
        provenanceJob: {
          jobId: 9002,
          jobKey: "follow-up:kirmanak/demo#7:9002",
          delivery: "d9002",
          kind: "follow-up",
          forge: "gitea",
          issueNumber: 12,
        },
        owner: "kirmanak",
        repo: "demo",
        prNumber: 7,
        branch: "feature",
        logger: () => undefined,
      });
      expect(opts2).toBeDefined();
      expect(opts).toBeDefined();
      await confirmPiWorkerPublication(
        opts2!,
        {
          kind: "follow-up",
          owner: "kirmanak",
          repo: "demo",
          branch: "feature",
          prNumber: 7,
          headSha: next,
          previousHeadSha: prev,
          collector,
          workdir: work,
          env: process.env as Record<string, string | undefined>,
        },
        () => undefined
      );
      const review = await store.provenance.lookupForReview({
        forge: "gitea",
        owner: "kirmanak",
        repo: "demo",
        prNumber: 7,
        headSha: next,
        branch: "feature",
      });
      expect(review.status).toBe("known");
      expect(review.contributors).toEqual([{ type: "opencode", model: "prova-model-a" }]);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  test("no-op push abandons the intent and stays unknown", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const home = await mkdtemp(join(tmpdir(), "jumi-pi-prov-home-"));
      const work = await mkdtemp(join(tmpdir(), "jumi-pi-prov-work-"));
      const bare = await mkdtemp(join(tmpdir(), "jumi-pi-prov-bare-"));
      const seed = await mkdtemp(join(tmpdir(), "jumi-pi-prov-seed-"));
      try {
        await seedBare(bare, seed);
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
        await processWorkerTick(
          store,
          makeWorkerConfig({ workdir: work, home, harnessMode: "pi" }),
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: { mode: "pi", catalog: provenanceCatalog(), allowlist: ["pi-prova-a"] },
            piSeams: {
              ...seamsFor({
                "pi-prova-a": [
                  { tool: "jumi_set_pr_body", args: { markdown: "nothing" } },
                  { tool: "jumi_set_handoff", args: { notes: "noop" } },
                  { tool: "jumi_no_changes", args: { reason: "already fixed" } },
                ],
              }),
              prepareCheckout: async (dir) => {
                await rm(dir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare, dir]);
                git(dir, ["checkout", "-qB", "jumi/issue-12-fix-the-thing", "origin/main"]);
                return {
                  branch: "jumi/issue-12-fix-the-thing",
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file", [PI_PARENT_GIT_EXPECTED_ORIGIN_ENV]: bare },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        const intent = await store.provenance.getIntent(1);
        expect(intent?.status).toBe("abandoned");
        const review = await store.provenance.lookupForReview({
          forge: "gitea",
          owner: "kirmanak",
          repo: "demo",
          prNumber: 3,
          headSha: "deadbeef",
          branch: "jumi/issue-12-fix-the-thing",
        });
        expect(review.status).toBe("unknown");
      } finally {
        await rm(home, { recursive: true, force: true });
        await rm(work, { recursive: true, force: true });
        await rm(bare, { recursive: true, force: true });
        await rm(seed, { recursive: true, force: true });
      }
    });
  });

  test("clean quota handoff attributes only the completing model", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const home = await mkdtemp(join(tmpdir(), "jumi-pi-prov-home-"));
      const work = await mkdtemp(join(tmpdir(), "jumi-pi-prov-work-"));
      const bare = await mkdtemp(join(tmpdir(), "jumi-pi-prov-bare-"));
      const seed = await mkdtemp(join(tmpdir(), "jumi-pi-prov-seed-"));
      try {
        await seedBare(bare, seed);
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
        await processWorkerTick(
          store,
          makeWorkerConfig({ workdir: work, home, harnessMode: "pi" }),
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: { mode: "pi", catalog: provenanceCatalog(), allowlist: ["pi-prova-a", "pi-prova-b"] },
            piSeams: {
              ...seamsFor({
                "pi-prova-a": [
                  {
                    providerError: {
                      status: 429,
                      errorMessage: "FreeUsageLimitError: quota exceeded",
                      headers: { "retry-after": "1" },
                    },
                  },
                ],
                "pi-prova-b": [
                  { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                  { tool: "jumi_set_pr_body", args: { markdown: "fix" } },
                  { tool: "jumi_set_handoff", args: { notes: "fixed" } },
                ],
              }),
              prepareCheckout: async (dir) => {
                await rm(dir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare, dir]);
                git(dir, ["checkout", "-qB", "jumi/issue-12-fix-the-thing", "origin/main"]);
                return {
                  branch: "jumi/issue-12-fix-the-thing",
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file", [PI_PARENT_GIT_EXPECTED_ORIGIN_ENV]: bare },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        const branch = "jumi/issue-12-fix-the-thing";
        const headSha = gitOut(bare, ["rev-parse", branch]);
        const review = await store.provenance.lookupForReview({
          forge: "gitea",
          owner: "kirmanak",
          repo: "demo",
          prNumber: 3,
          headSha,
          branch,
        });
        expect(review.status).toBe("known");
        expect(review.contributors).toEqual([{ type: "opencode-go", model: "prova-model-b" }]);
      } finally {
        await rm(home, { recursive: true, force: true });
        await rm(work, { recursive: true, force: true });
        await rm(bare, { recursive: true, force: true });
        await rm(seed, { recursive: true, force: true });
      }
    });
  });

  test("handoff with retained changes attributes both models", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const home = await mkdtemp(join(tmpdir(), "jumi-pi-prov-home-"));
      const work = await mkdtemp(join(tmpdir(), "jumi-pi-prov-work-"));
      const bare = await mkdtemp(join(tmpdir(), "jumi-pi-prov-bare-"));
      const seed = await mkdtemp(join(tmpdir(), "jumi-pi-prov-seed-"));
      try {
        await seedBare(bare, seed);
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
        await processWorkerTick(
          store,
          makeWorkerConfig({ workdir: work, home, harnessMode: "pi" }),
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: { mode: "pi", catalog: provenanceCatalog(), allowlist: ["pi-prova-a", "pi-prova-b"] },
            piSeams: {
              ...seamsFor({
                "pi-prova-a": [
                  { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "partial" }] } },
                  {
                    providerError: {
                      status: 429,
                      errorMessage: "FreeUsageLimitError: quota exceeded",
                      headers: { "retry-after": "1" },
                    },
                  },
                ],
                "pi-prova-b": [
                  { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "partial", newText: "fixed" }] } },
                  { tool: "jumi_set_pr_body", args: { markdown: "fix" } },
                  { tool: "jumi_set_handoff", args: { notes: "fixed" } },
                ],
              }),
              prepareCheckout: async (dir) => {
                await rm(dir, { recursive: true, force: true });
                git(process.cwd(), ["clone", "-q", bare, dir]);
                git(dir, ["checkout", "-qB", "jumi/issue-12-fix-the-thing", "origin/main"]);
                return {
                  branch: "jumi/issue-12-fix-the-thing",
                  env: { ...process.env, GIT_ALLOW_PROTOCOL: "file", [PI_PARENT_GIT_EXPECTED_ORIGIN_ENV]: bare },
                  cleanup: async () => undefined,
                };
              },
            },
          },
          () => undefined
        );
        const branch = "jumi/issue-12-fix-the-thing";
        const headSha = gitOut(bare, ["rev-parse", branch]);
        const review = await store.provenance.lookupForReview({
          forge: "gitea",
          owner: "kirmanak",
          repo: "demo",
          prNumber: 3,
          headSha,
          branch,
        });
        expect(review.status).toBe("known");
        expect(review.contributors).toEqual([
          { type: "opencode", model: "prova-model-a" },
          { type: "opencode-go", model: "prova-model-b" },
        ]);
      } finally {
        await rm(home, { recursive: true, force: true });
        await rm(work, { recursive: true, force: true });
        await rm(bare, { recursive: true, force: true });
        await rm(seed, { recursive: true, force: true });
      }
    });
  });
});
