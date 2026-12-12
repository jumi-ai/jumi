import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { readFollowUpLatch } from "../src/followup.ts";
import { runOneShotJob } from "../src/job.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../src/pi_opencode_go.ts";
import { PI_PARENT_GIT_EXPECTED_ORIGIN_ENV } from "../src/pi_parent_git.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeComment, makeConfig, makeIssueJob, makeUser, makeWorkerConfig } from "./fixtures.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const GO_ENDPOINT = "https://opencode.ai/zen/go/v1";
const BOT = "jumi";
const OWNER = "kirmanak";
const REPO = "demo";
const PR = 7;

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

type ScriptStep = { tool: string; args: Record<string, unknown> } | { text: string };

async function makeLoopback(steps: ScriptStep[]) {
  const queue = [...steps];
  const api = {
    streamSimple(model: never, _context: never) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const next = queue.shift() ?? { text: "done" };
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
          content: [{ type: "toolCall", id: "call-1", name: typed.tool, arguments: typed.args }],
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
    id: "jumi-pi-github-followup-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-github-followup-loopback",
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
  const model = runtime.getModel("jumi-pi-github-followup-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

function git(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: process.env as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error("git failed: " + String(proc.stderr));
  return String(proc.stdout).trim();
}

function jumiFindingBody(headSha: string): string {
  return [
    "<!-- jumi-review:" + OWNER + "/" + REPO + "#" + String(PR) + " -->",
    "### Jumi review",
    "",
    "Reviewed commit: `" + headSha + "`",
    "",
    "src/demo.ts:1: blocking: fix the null deref",
    "<!-- jumi-check: failure -->",
  ].join("\n");
}

describePg("github pi follow-up durable latch against real postgres", () => {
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
      "TRUNCATE review_jobs, follow_up_wake_causes, issue_skip_latches, jumi_run_usage RESTART IDENTITY"
    );
    await sql.unsafe("TRUNCATE role_gates");
    await store.migrate();
  });

  test("handled finding survives restart; new writer request still runs", async () => {
    if (!pgDatabaseUrl) return;
    const seed = await mkdtemp(join(tmpdir(), "jumi-pi-gh-seed-"));
    const bare = await mkdtemp(join(tmpdir(), "jumi-pi-gh-bare-"));
    const homeA = await mkdtemp(join(tmpdir(), "jumi-pi-gh-home-a-"));
    const workA = await mkdtemp(join(tmpdir(), "jumi-pi-gh-work-a-"));
    const homeB = await mkdtemp(join(tmpdir(), "jumi-pi-gh-home-b-"));
    const workB = await mkdtemp(join(tmpdir(), "jumi-pi-gh-work-b-"));
    const homeC = await mkdtemp(join(tmpdir(), "jumi-pi-gh-home-c-"));
    const workC = await mkdtemp(join(tmpdir(), "jumi-pi-gh-work-c-"));
    const engineWork = await mkdtemp(join(tmpdir(), "jumi-pi-gh-eng-"));
    try {
      git(process.cwd(), ["init", "-q", seed]);
      git(seed, ["config", "user.email", "test@example.com"]);
      git(seed, ["config", "user.name", "test"]);
      await mkdir(join(seed, "src"), { recursive: true });
      await writeFile(join(seed, "src", "demo.ts"), "old\n");
      git(seed, ["add", "-A"]);
      git(seed, ["commit", "-qm", "init"]);
      git(seed, ["branch", "-M", "main"]);
      const headSha = git(seed, ["rev-parse", "HEAD"]);
      expect(headSha).toHaveLength(40);
      git(process.cwd(), ["clone", "-q", "--bare", seed, bare]);

      const findingId = 38022;
      let comments = [makeComment({ id: findingId, body: jumiFindingBody(headSha), user: makeUser({ login: BOT }) })];

      const pr = {
        number: PR,
        title: "Fix the thing",
        body: "Fixes #12",
        state: "open" as const,
        html_url: "https://github.example/" + OWNER + "/" + REPO + "/pull/" + String(PR),
        user: makeUser({ login: "alice" }),
        head: {
          label: OWNER + ":jumi/issue-12-fix-the-thing",
          ref: "jumi/issue-12-fix-the-thing",
          sha: headSha,
          repo: { full_name: OWNER + "/" + REPO, clone_url: bare },
        },
        base: { label: OWNER + ":main", ref: "main", sha: "basesha" },
        merged: false,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      };

      const api = makeIssueApi({
        getRepo: async () => ({
          name: REPO,
          full_name: OWNER + "/" + REPO,
          html_url: "https://github.example/" + OWNER + "/" + REPO,
          clone_url: bare,
          default_branch: "main",
          owner: { login: OWNER },
          private: false,
        }),
        getPR: async () => pr as never,
        listIssueComments: async () => [...comments] as never,
        listPullReviews: async () => [] as never,
        listPullReviewComments: async () => [] as never,
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }] as never,
        listCheckRuns: async () => [] as never,
        listActionJobs: async () => [] as never,
        getActionJobLogs: async () => "" as never,
        getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }) as never,
      });

      const prepareCheckout = async (dir: string) => {
        await rm(dir, { recursive: true, force: true });
        git(process.cwd(), ["clone", "-q", bare, dir]);
        git(dir, ["checkout", "-qB", "jumi/issue-12-fix-the-thing", "origin/main"]);
        return {
          branch: "jumi/issue-12-fix-the-thing",
          env: {
            ...process.env,
            GIT_ALLOW_PROTOCOL: "file",
            [PI_PARENT_GIT_EXPECTED_ORIGIN_ENV]: bare,
          },
          cleanup: async () => undefined,
        };
      };

      const piDeployment = { mode: "pi" as const, catalog: goCatalog(), allowlist: ["pi-go-spark"] };

      let modelCallsA = 0;
      let promptA = "";
      await store.enqueueIssue(
        makeIssueJob({
          delivery: "pi-gh-followup-A",
          mode: "follow-up",
          prNumber: PR,
          headSha,
          trigger: { event: "workflow_job", sender: "github", body: "" },
        })
      );
      const idsA = (await sql.unsafe("SELECT id FROM review_jobs ORDER BY id")) as Array<{ id: unknown }>;
      const jobIdA = Number(idsA[0]?.id);
      expect(jobIdA).toBeGreaterThan(0);
      const seamsA: PiJobSeams = {
        sandboxAvailable: true,
        onWorkerPrompt: (prompt) => {
          promptA = prompt;
        },
        sessionDepsFor: async () => {
          modelCallsA += 1;
          const { runtime, model } = await makeLoopback([
            { tool: "jumi_no_changes", args: { reason: "already fixed" } },
          ]);
          return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
        },
        prepareCheckout: prepareCheckout as never,
      };
      const resultA = await runOneShotJob({
        store,
        jobId: jobIdA,
        engineConfig: makeConfig({ workdir: engineWork, home: homeA, opencodeWellKnownUrl: "disabled" }),
        workerConfig: makeWorkerConfig({
          workdir: workA,
          home: homeA,
          harnessMode: "pi",
          forge: "github",
          opencodeWellKnownUrl: "disabled",
        }),
        api: api as never,
        leasedBy: "pi-gh-A",
        workerExtras: { piDeployment: piDeployment as never, piSeams: seamsA as never },
      });
      expect(resultA.exitCode).toBe(0);
      expect(modelCallsA).toBe(1);
      expect(promptA).toContain("null deref");
      const latchA = await readFollowUpLatch(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: 12 });
      expect(latchA.handledReviewFindings.map((f) => f.id + ":" + String(f.sha).toLowerCase())).toContain(
        findingId + ":" + headSha.toLowerCase()
      );
      expect(latchA.round).toBe(1);
      const bareLogBefore = git(bare, ["log", "--oneline", "--all"]);

      let modelCallsB = 0;
      let promptB = "";
      await store.enqueueIssue(
        makeIssueJob({
          delivery: "pi-gh-followup-B",
          mode: "follow-up",
          prNumber: PR,
          headSha,
          trigger: { event: "workflow_job", sender: "github", body: "" },
        })
      );
      const idsB = (await sql.unsafe("SELECT id FROM review_jobs ORDER BY id DESC LIMIT 1")) as Array<{
        id: unknown;
      }>;
      const jobIdB = Number(idsB[0]?.id);
      expect(jobIdB).toBeGreaterThan(jobIdA);
      const seamsB: PiJobSeams = {
        sandboxAvailable: true,
        onWorkerPrompt: (prompt) => {
          promptB = prompt;
        },
        sessionDepsFor: async () => {
          modelCallsB += 1;
          const { runtime, model } = await makeLoopback([
            { tool: "jumi_no_changes", args: { reason: "should not run" } },
          ]);
          return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
        },
        prepareCheckout: prepareCheckout as never,
      };
      const resultB = await runOneShotJob({
        store,
        jobId: jobIdB,
        engineConfig: makeConfig({ workdir: engineWork, home: homeB, opencodeWellKnownUrl: "disabled" }),
        workerConfig: makeWorkerConfig({
          workdir: workB,
          home: homeB,
          harnessMode: "pi",
          forge: "github",
          opencodeWellKnownUrl: "disabled",
        }),
        api: api as never,
        leasedBy: "pi-gh-B",
        workerExtras: { piDeployment: piDeployment as never, piSeams: seamsB as never },
      });
      expect(resultB.exitCode).toBe(0);
      const rowB = await store.get(jobIdB);
      expect(rowB?.state).toBe("skipped");
      expect(String(rowB?.resultReason ?? "")).toMatch(/no unhandled/i);
      expect(modelCallsB).toBe(0);
      expect(promptB).toBe("");
      const bareLogAfterB = git(bare, ["log", "--oneline", "--all"]);
      expect(bareLogAfterB).toBe(bareLogBefore);
      const latchB = await readFollowUpLatch(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: 12 });
      expect(latchB.round).toBe(1);
      expect(latchB.handledReviewFindings).toEqual(latchA.handledReviewFindings);

      const writerBody = "please fix the typo in README";
      comments = [
        makeComment({ id: findingId, body: jumiFindingBody(headSha), user: makeUser({ login: BOT }) }),
        makeComment({ id: 77, body: writerBody, user: makeUser({ login: "alice" }) }),
      ];
      let modelCallsC = 0;
      let promptC = "";
      await store.enqueueIssue(
        makeIssueJob({
          delivery: "pi-gh-followup-C",
          mode: "follow-up",
          prNumber: PR,
          headSha,
          trigger: { event: "workflow_job", sender: "github", body: "" },
        })
      );
      const idsC = (await sql.unsafe("SELECT id FROM review_jobs ORDER BY id DESC LIMIT 1")) as Array<{
        id: unknown;
      }>;
      const jobIdC = Number(idsC[0]?.id);
      expect(jobIdC).toBeGreaterThan(jobIdB);
      const seamsC: PiJobSeams = {
        sandboxAvailable: true,
        onWorkerPrompt: (prompt) => {
          promptC = prompt;
        },
        sessionDepsFor: async () => {
          modelCallsC += 1;
          const { runtime, model } = await makeLoopback([
            { tool: "jumi_no_changes", args: { reason: "writer request noted" } },
          ]);
          return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
        },
        prepareCheckout: prepareCheckout as never,
      };
      const resultC = await runOneShotJob({
        store,
        jobId: jobIdC,
        engineConfig: makeConfig({ workdir: engineWork, home: homeC, opencodeWellKnownUrl: "disabled" }),
        workerConfig: makeWorkerConfig({
          workdir: workC,
          home: homeC,
          harnessMode: "pi",
          forge: "github",
          opencodeWellKnownUrl: "disabled",
        }),
        api: api as never,
        leasedBy: "pi-gh-C",
        workerExtras: { piDeployment: piDeployment as never, piSeams: seamsC as never },
      });
      expect(resultC.exitCode).toBe(0);
      expect(modelCallsC).toBe(1);
      expect(promptC).toContain(writerBody);
    } finally {
      await rm(seed, { recursive: true, force: true });
      await rm(bare, { recursive: true, force: true });
      await rm(homeA, { recursive: true, force: true });
      await rm(workA, { recursive: true, force: true });
      await rm(homeB, { recursive: true, force: true });
      await rm(workB, { recursive: true, force: true });
      await rm(homeC, { recursive: true, force: true });
      await rm(workC, { recursive: true, force: true });
      await rm(engineWork, { recursive: true, force: true });
    }
  });
});
