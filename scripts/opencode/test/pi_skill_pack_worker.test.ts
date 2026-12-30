import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { readConflictLatch } from "../src/conflict.ts";
import { readFollowUpLatch } from "../src/followup.ts";
import { makeIssueApi } from "../src/forge_fake.ts";
import { type PiJobSeams } from "../src/pi_jobs.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { createTrustedPiResourceLoader } from "../src/pi_review.ts";
import { loadPiSkillPacksForRepo, piSkillPackDigest } from "../src/pi_skill_packs.ts";
import { createTrustedPiWorkerResourceLoader, runPiWorkerAttempt } from "../src/pi_worker.ts";
import type { IssueApi } from "../src/ports.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { processWorkerTick } from "../src/worker.ts";
import { WorkerResultStore } from "../src/worker_mcp.ts";
import { makeIssueJob, makeWorkerConfig } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs } from "./harness/temp.ts";

const ZEN = "https://opencode.ai/zen/v1";
const APPROVED_BODY = "APPROVED-WORKER-SKILL-BODY";
const REFERENCE_BODY = "APPROVED-WORKER-REFERENCE-BODY";
const NEIGHBOUR_BODY = "NEIGHBOUR-WORKER-SECRET-BODY";
const REVIEW_ONLY_BODY = "REVIEW-ONLY-BODY";
const WORKER_ONLY_BODY = "WORKER-ONLY-BODY";

type ScriptStep =
  | { tool: string; args: Record<string, unknown> }
  | { text: string }
  | { providerError: { status?: number; errorMessage: string } };

async function makeLoopback(steps: ScriptStep[], captured: string[]) {
  const queue = [...steps];
  let sticky: { status?: number; errorMessage: string } | null = null;
  const api = {
    streamSimple(model: never, context: never) {
      captured.push(JSON.stringify((context as { messages?: unknown }).messages ?? context));
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        const next: ScriptStep | { text: string } =
          queue.shift() ?? (sticky ? { providerError: sticky } : { text: "done" });
        const usage = {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
        const identity = {
          api: (model as { api: string }).api,
          provider: (model as { provider: string }).provider,
          model: (model as { id: string }).id,
          usage,
          timestamp: Date.now(),
        };
        if ("providerError" in next) {
          sticky = next.providerError;
          const msg = {
            ...identity,
            role: "assistant",
            content: [{ type: "text", text: next.providerError.errorMessage }],
            stopReason: "error",
            errorMessage: next.providerError.errorMessage,
          };
          stream.push({ type: "start", partial: msg } as never);
          stream.push({ type: "done", reason: "error", message: msg } as never);
          stream.end(msg as never);
          return;
        }
        if ("text" in next) {
          const msg = {
            ...identity,
            role: "assistant",
            content: [{ type: "text", text: next.text }],
            stopReason: "stop",
          };
          stream.push({ type: "start", partial: msg } as never);
          stream.push({ type: "done", reason: "stop", message: msg } as never);
          stream.end(msg as never);
          return;
        }
        const msg = {
          ...identity,
          role: "assistant",
          content: [
            { type: "toolCall", id: `call-${Date.now()}-${Math.random()}`, name: next.tool, arguments: next.args },
          ],
          stopReason: "toolUse",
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
    id: "jumi-worker-skillpack-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-worker-skillpack-loopback",
        baseUrl: "http://127.0.0.1/loopback",
        input: [],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 16000,
        maxTokens: 1000,
      },
    ],
    auth: {
      apiKey: { name: "loopback", resolve: async () => ({ auth: { type: "apiKey", key: "k" }, source: "t" }) },
    },
    api: api as never,
  } as never);
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false } as never);
  (runtime as unknown as { registerNativeProvider: (p: unknown) => void }).registerNativeProvider(provider);
  const model = runtime.getModel("jumi-worker-skillpack-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const };
}

function routeCatalog(): PiProfileCatalog {
  const route = (provider: string, model: string, pool: string): PiProfileCatalog[string] => ({
    provider,
    model,
    endpoint: ZEN,
    fundingPool: pool,
    payer: `${pool}-payer`,
    credentialRef: "env:FICTIONAL",
    scopes: ["public", "private"],
  });
  return { "route-a": route("alpha", "m1", "pool-a"), "route-b": route("beta", "m2", "pool-b") };
}

function deployment(skillPacksFile: string, routes: string[] = ["route-a"]) {
  return { mode: "pi" as const, catalog: routeCatalog(), allowlist: routes, skillPacksFile };
}

function skillText(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
}

function packFiles(body: string, description = "Approved worker guidance for acme/app"): Record<string, string> {
  return {
    "plugin.json": `${JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "approved-guidance",
      version: "1.0.0",
      description: "Approved worker guidance",
    })}\n`,
    LICENSE: "MIT License\n",
    "skills/approved-review/SKILL.md": skillText("approved-review", description, body),
    "skills/approved-review/references/checklist.md": `${REFERENCE_BODY}\n`,
  };
}

function otherPackFiles(name: string, skill: string, body: string): Record<string, string> {
  return {
    "plugin.json": `${JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name,
      version: "1.0.0",
      description: `${name} guidance`,
    })}\n`,
    [`skills/${skill}/SKILL.md`]: skillText(skill, `${name} guidance`, body),
  };
}

function digestOf(files: Record<string, string>): string {
  return piSkillPackDigest(Object.entries(files).map(([p, c]) => [p, Buffer.from(c)] as const));
}

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const path = join(root, rel);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, content);
  }
}

interface PackFixture {
  root: string;
  mount: string;
  neighbourMount: string;
  reviewOnlyMount: string;
  workerOnlyMount: string;
  catalog: string;
  digest: string;
  skillAbs: string;
  referenceAbs: string;
  neighbourSkillAbs: string;
  reviewOnlySkillAbs: string;
  workerOnlySkillAbs: string;
}

async function packFixture(root: string, roles: string[] = ["review", "worker"]): Promise<PackFixture> {
  const mount = join(root, "pack");
  const neighbourMount = join(root, "neighbour");
  const reviewOnlyMount = join(root, "review-only");
  const workerOnlyMount = join(root, "worker-only");
  const files = packFiles(APPROVED_BODY);
  const neighbour = otherPackFiles("neighbour", "neighbour-review", NEIGHBOUR_BODY);
  const reviewOnly = otherPackFiles("review-only", "review-only-skill", REVIEW_ONLY_BODY);
  const workerOnly = otherPackFiles("worker-only", "worker-only-skill", WORKER_ONLY_BODY);
  await writeTree(mount, files);
  await writeTree(neighbourMount, neighbour);
  await writeTree(reviewOnlyMount, reviewOnly);
  await writeTree(workerOnlyMount, workerOnly);
  const catalog = join(root, "catalog.json");
  await writeFile(
    catalog,
    JSON.stringify({
      packs: [
        {
          name: "approved",
          mount,
          digest: digestOf(files),
          roles,
          repos: ["acme/app"],
        },
        {
          name: "review-only",
          mount: reviewOnlyMount,
          digest: digestOf(reviewOnly),
          roles: ["review"],
          repos: ["acme/app"],
        },
        {
          name: "worker-only",
          mount: workerOnlyMount,
          digest: digestOf(workerOnly),
          roles: ["worker"],
          repos: ["acme/app"],
        },
        {
          name: "neighbour",
          mount: neighbourMount,
          digest: digestOf(neighbour),
          roles: ["review"],
          repos: ["acme/app"],
        },
      ],
    })
  );
  return {
    root,
    mount,
    neighbourMount,
    reviewOnlyMount,
    workerOnlyMount,
    catalog,
    digest: digestOf(files),
    skillAbs: join(mount, "skills/approved-review/SKILL.md"),
    referenceAbs: join(mount, "skills/approved-review/references/checklist.md"),
    neighbourSkillAbs: join(neighbourMount, "skills/neighbour-review/SKILL.md"),
    reviewOnlySkillAbs: join(reviewOnlyMount, "skills/review-only-skill/SKILL.md"),
    workerOnlySkillAbs: join(workerOnlyMount, "skills/worker-only-skill/SKILL.md"),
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
    ...(env ? { env } : {}),
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
  return String(proc.stdout).trim();
}

function piGitEnv(): Record<string, string> {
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

async function seedBare(bare: string, seed: string): Promise<void> {
  const env = piGitEnv();
  git(process.cwd(), ["init", "-q", seed], env);
  git(seed, ["config", "user.email", "test@example.com"], env);
  git(seed, ["config", "user.name", "test"], env);
  await writeFile(join(seed, "app.txt"), "broken\n");
  await writeFile(join(seed, "check.sh"), "#!/bin/sh\ngrep -q fixed app.txt\n");
  git(seed, ["add", "-A"], env);
  git(seed, ["commit", "-qm", "init"], env);
  git(seed, ["branch", "-M", "main"], env);
  git(seed, ["branch", "feature"], env);
  git(process.cwd(), ["clone", "-q", "--bare", seed, bare], env);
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

let restoreUnsandboxed: (() => void) | undefined;
afterEach(() => {
  restoreUnsandboxed?.();
  restoreUnsandboxed = undefined;
});

function unsandboxed(): void {
  restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
}

interface WorkerTickResult {
  tick: string;
  rows: Array<Record<string, unknown>>;
  logs: string[];
  captured: string[];
  sessions: string[];
  comments: string[];
  createdPulls: number;
  modelRuns: number;
  store: MemoryReviewJobStore;
}

async function runImplementTick(opts: {
  root: string;
  home: string;
  work: string;
  bare: string;
  seed: string;
  catalog: string;
  repo?: string;
  owner?: string;
  routes?: string[];
  steps?: ScriptStep[] | ((routeName: string, index: number) => ScriptStep[]);
  onRoute?: (routeName: string, index: number) => Promise<void>;
  verifyYml?: string;
  verifyRun?: import("../src/repo_verify.ts").RepoVerifyRunScript;
  job?: Partial<ReturnType<typeof makeIssueJob>>;
  checkoutEnv?: Record<string, string>;
}): Promise<WorkerTickResult> {
  await seedBare(opts.bare, opts.seed);
  const owner = opts.owner ?? "acme";
  const repo = opts.repo ?? "app";
  const store = new MemoryReviewJobStore();
  await store.enqueueIssue(makeIssueJob({ owner, repo, issueNumber: 12, ...opts.job }));
  const comments: string[] = [];
  const api = makeIssueApi({
    getRepo: async () => ({
      name: repo,
      full_name: `${owner}/${repo}`,
      html_url: `https://gitea.example/${owner}/${repo}`,
      clone_url: `https://gitea.example/${owner}/${repo}.git`,
      default_branch: "main",
      owner: { login: owner },
      private: false,
    }),
    getRepoFile: async (_o: string, r: string, path: string) => {
      if (r === "jumi-config" || r === ".jumi") return { found: true as const, content: "{}\n" };
      if (path === ".jumi.yml") {
        return opts.verifyYml === undefined
          ? { found: false as const }
          : { found: true as const, content: opts.verifyYml };
      }
      return { found: false as const };
    },
    createIssueComment: async (...args: unknown[]) => {
      comments.push(String(args[3] ?? ""));
      return { id: comments.length, body: String(args[3] ?? "") } as never;
    },
  });
  const config = makeWorkerConfig({ workdir: opts.work, home: opts.home, harnessMode: "pi" });
  const captured: string[] = [];
  const sessions: string[] = [];
  const logs: string[] = [];
  const stepsFor = opts.steps ?? [
    { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
    { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
    { tool: "jumi_set_handoff", args: { notes: "edited app.txt" } },
  ];
  const tick = await processWorkerTick(
    store,
    config,
    api as unknown as IssueApi,
    "worker-1",
    {
      implement: (async () => {
        throw new Error("must not spawn legacy on pi");
      }) as never,
      followUp: (async () => {
        throw new Error("must not spawn legacy on pi");
      }) as never,
      conflict: (async () => {
        throw new Error("must not spawn legacy on pi");
      }) as never,
      piDeployment: deployment(opts.catalog, opts.routes ?? ["route-a"]),
      piSeams: {
        sandboxAvailable: true,
        ...(opts.onRoute
          ? {
              sessionDepsFor: async (route: { name: string }, _sessionId: string, index?: number) => {
                sessions.push(route.name);
                await opts.onRoute?.(route.name, index ?? 0);
                const perRoute = typeof stepsFor === "function" ? stepsFor(route.name, index ?? 0) : stepsFor;
                return makeLoopback(perRoute, captured);
              },
            }
          : {
              sessionDepsFor: async (route: { name: string }) => {
                sessions.push(route.name);
                const perRoute = typeof stepsFor === "function" ? stepsFor(route.name, 0) : stepsFor;
                return makeLoopback(perRoute, captured);
              },
            }),
        ...(opts.verifyRun ? { verifyRunScript: opts.verifyRun } : {}),
        prepareCheckout: async (workdir: string) => {
          await rm(workdir, { recursive: true, force: true });
          git(process.cwd(), ["clone", "-q", opts.bare, workdir]);
          const branch = "jumi/issue-12-fix-the-thing";
          git(workdir, ["checkout", "-qb", branch, "origin/main"]);
          return {
            branch,
            env: { ...(opts.checkoutEnv ?? piGitEnv()) },
            cleanup: async () => undefined,
          };
        },
      },
    } as never,
    (message) => logs.push(String(message))
  );
  const rows: Array<Record<string, unknown>> = [];
  const row = await store.get(1);
  if (row) rows.push(row as unknown as Record<string, unknown>);
  return {
    tick,
    rows,
    logs,
    captured,
    sessions,
    comments,
    createdPulls: api.callsTo("createPullRequest").length,
    modelRuns: await store.countModelRunsInWindow(new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)),
    store,
  };
}

async function runWorkerTick(opts: {
  root: string;
  home: string;
  work: string;
  bare: string;
  catalog: string;
  kind?: "implement" | "follow-up" | "conflict";
  owner?: string;
  repo?: string;
  routes?: string[];
  steps: ScriptStep[] | ((routeName: string, index: number) => ScriptStep[]);
  onRoute?: (routeName: string, index: number) => Promise<void>;
  verifyYml?: string;
  verifyRun?: import("../src/repo_verify.ts").RepoVerifyRunScript;
  setupRunScript?: PiJobSeams["setupRunScript"];
  job?: Partial<ReturnType<typeof makeIssueJob>>;
  apiOverrides?: Record<string, unknown>;
  seed?: (store: MemoryReviewJobStore) => Promise<void>;
}): Promise<WorkerTickResult> {
  const owner = opts.owner ?? "acme";
  const repo = opts.repo ?? "app";
  const kind = opts.kind ?? "implement";
  const store = new MemoryReviewJobStore();
  await opts.seed?.(store);
  await store.enqueueIssue(makeIssueJob({ owner, repo, issueNumber: 12, ...opts.job }));
  const comments: string[] = [];
  const api = makeIssueApi({
    getRepo: async () => ({
      name: repo,
      full_name: `${owner}/${repo}`,
      html_url: `https://gitea.example/${owner}/${repo}`,
      clone_url: `https://gitea.example/${owner}/${repo}.git`,
      default_branch: "main",
      owner: { login: owner },
      private: false,
    }),
    getPR: async () => ({
      number: 19,
      title: "t",
      body: "b",
      state: "open" as const,
      html_url: `https://gitea.example/${owner}/${repo}/pulls/19`,
      user: { login: "alice" },
      head: { ref: "feature", sha: "abc123", repo: { full_name: `${owner}/${repo}`, clone_url: "x" } },
      base: { ref: "main", sha: "basesha" },
      merged: false,
      created_at: "",
      updated_at: "",
    }),
    getRepoFile: async (_o: string, r: string, path: string) => {
      if (r === "jumi-config" || r === ".jumi") return { found: true as const, content: "{}\n" };
      if (path === ".jumi.yml") {
        return opts.verifyYml === undefined
          ? { found: false as const }
          : { found: true as const, content: opts.verifyYml };
      }
      return { found: false as const };
    },
    createIssueComment: async (...args: unknown[]) => {
      comments.push(String(args[3] ?? ""));
      return { id: comments.length, body: String(args[3] ?? "") } as never;
    },
    ...(opts.apiOverrides ?? {}),
  } as never);
  const config = makeWorkerConfig({ workdir: opts.work, home: opts.home, harnessMode: "pi" });
  const captured: string[] = [];
  const sessions: string[] = [];
  const logs: string[] = [];
  const tick = await processWorkerTick(
    store,
    config,
    api as unknown as IssueApi,
    "worker-1",
    {
      implement: (async () => {
        throw new Error("must not spawn legacy on pi");
      }) as never,
      followUp: (async () => {
        throw new Error("must not spawn legacy on pi");
      }) as never,
      conflict: (async () => {
        throw new Error("must not spawn legacy on pi");
      }) as never,
      piDeployment: deployment(opts.catalog, opts.routes ?? ["route-a"]),
      piSeams: {
        sandboxAvailable: true,
        sessionDepsFor: async (route: { name: string }) => {
          const index = sessions.length;
          sessions.push(route.name);
          await opts.onRoute?.(route.name, index);
          const steps = typeof opts.steps === "function" ? opts.steps(route.name, index) : opts.steps;
          return makeLoopback(steps, captured);
        },
        ...(opts.verifyRun ? { verifyRunScript: opts.verifyRun } : {}),
        ...(opts.setupRunScript ? { setupRunScript: opts.setupRunScript } : {}),
        prepareCheckout: async (workdir: string) => {
          await rm(workdir, { recursive: true, force: true });
          git(process.cwd(), ["clone", "-q", opts.bare, workdir]);
          if (kind === "implement") {
            const branch = "jumi/issue-12-fix-the-thing";
            git(workdir, ["checkout", "-qb", branch, "origin/main"]);
            return { branch, env: { ...piGitEnv() }, cleanup: async () => undefined };
          }
          const branch = "feature";
          git(workdir, ["checkout", "-qB", branch, "origin/feature"]);
          return { branch, env: { ...piGitEnv() }, cleanup: async () => undefined };
        },
      },
    } as never,
    (message) => logs.push(String(message))
  );
  const rows: Array<Record<string, unknown>> = [];
  const row = await store.get(1);
  if (row) rows.push(row as unknown as Record<string, unknown>);
  return {
    tick,
    rows,
    logs,
    captured,
    sessions,
    comments,
    createdPulls: api.callsTo("createPullRequest").length,
    modelRuns: await store.countModelRunsInWindow(new Date()),
    store,
  };
}

describe("pi skill pack worker ticks", () => {
  test("implement on acme/app gets the dual-role listing, both readers, and role-filtered neighbours", async () => {
    unsandboxed();
    await withTempDirs(["jumi-worker-skillpack-"], async (root) => {
      const fixture = await packFixture(root!);
      const run = await runImplementTick({
        root: root!,
        home: join(root!, "home"),
        work: join(root!, "work"),
        bare: join(root!, "bare"),
        seed: join(root!, "seed"),
        catalog: fixture.catalog,
        steps: [
          { tool: "read", args: { path: fixture.skillAbs } },
          {
            tool: "codemode",
            args: {
              code: `const r = await tools.read({ path: ${JSON.stringify(fixture.referenceAbs)} }); text("CMREF:" + JSON.stringify(r));`,
            },
          },
          { tool: "read", args: { path: fixture.neighbourSkillAbs } },
          { tool: "read", args: { path: fixture.reviewOnlySkillAbs } },
          {
            tool: "codemode",
            args: {
              code: `const r = await tools.read({ path: ${JSON.stringify(fixture.neighbourSkillAbs)} }); text("CMDENY:" + JSON.stringify(r));`,
            },
          },
          { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
          { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
          { tool: "jumi_set_handoff", args: { notes: "edited app.txt" } },
        ],
      });
      expect(run.tick).toBe("processed");
      expect(run.sessions).toEqual(["route-a"]);
      expect(run.logs.join("\n")).toContain(`approved=${fixture.digest}`);
      const first = run.captured[0] ?? "";
      expect(first).toContain("<available_skills>");
      expect(first).toContain("<name>approved-review</name>");
      expect(first).toContain("Approved worker guidance for acme/app");
      expect(first).toContain(`<location>${fixture.skillAbs}</location>`);
      expect(first).toContain("<name>worker-only-skill</name>");
      expect(first).not.toContain("review-only-skill");
      expect(first).not.toContain(APPROVED_BODY);
      expect(first).not.toContain(REFERENCE_BODY);
      expect(first).not.toContain(NEIGHBOUR_BODY);
      const all = run.captured.join("\n");
      expect(all).toContain(APPROVED_BODY);
      expect(all).toContain("CMREF:");
      expect(all).toContain(REFERENCE_BODY);
      expect(all).not.toContain(NEIGHBOUR_BODY);
      expect(all).not.toContain(REVIEW_ONLY_BODY);
      expect(all).toContain("denied: pi review read denies:");
      expect(all).toContain("CMDENY:");
      expect(run.rows[0]?.state).toBe("succeeded");
      expect(run.createdPulls).toBe(1);
    });
  });

  test("one changed byte fails implement before inference with no run, stamp, or push", async () => {
    unsandboxed();
    await withTempDirs(["jumi-worker-skillpack-"], async (root) => {
      const fixture = await packFixture(root!);
      await writeFile(
        fixture.skillAbs,
        skillText("approved-review", "Approved worker guidance for acme/app", `CHANGED-BYTE${APPROVED_BODY}`)
      );
      const run = await runImplementTick({
        root: root!,
        home: join(root!, "home"),
        work: join(root!, "work"),
        bare: join(root!, "bare"),
        seed: join(root!, "seed"),
        catalog: fixture.catalog,
      });
      expect(run.tick).toBe("processed");
      expect(run.sessions).toEqual([]);
      expect(run.captured).toEqual([]);
      expect(run.createdPulls).toBe(0);
      const row = run.rows[0] ?? {};
      expect(row.state).toBe("failed");
      expect(String(row.error)).toContain("pi skill pack approved invalid: digest mismatch");
      expect(row.piAttempt).toBeUndefined();
      const comments = run.comments.join("\n");
      expect(comments).toContain("pi skill pack approved invalid: digest mismatch");
      expect(comments).not.toContain("CHANGED-BYTE");
      expect(run.logs.join("\n")).toContain("pi skill pack approved invalid: digest mismatch");
      expect(run.logs.join("\n")).not.toContain("CHANGED-BYTE");
      expect(await run.store.countModelRunsInWindow(new Date())).toBe(0);
      expect(gitOut(join(root!, "bare"), ["branch", "--list", "jumi/issue-12-fix-the-thing"], piGitEnv())).toBe("");
    });
  });

  test("acme/other gets no listing and cannot read the pack", async () => {
    unsandboxed();
    await withTempDirs(["jumi-worker-skillpack-"], async (root) => {
      const fixture = await packFixture(root!);
      const run = await runImplementTick({
        root: root!,
        home: join(root!, "home"),
        work: join(root!, "work"),
        bare: join(root!, "bare"),
        seed: join(root!, "seed"),
        catalog: fixture.catalog,
        repo: "other",
        routes: ["route-a"],
        steps: [
          { tool: "read", args: { path: fixture.skillAbs } },
          { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
          { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
          { tool: "jumi_set_handoff", args: { notes: "edited app.txt" } },
        ],
      });
      expect(run.tick).toBe("processed");
      const all = run.captured.join("\n");
      expect(all).not.toContain("<available_skills>");
      expect(all).not.toContain(APPROVED_BODY);
      expect(all).toContain("denied: pi review read denies");
      expect(run.logs.join("\n")).not.toContain("pi skill packs:");
    });
  });

  test("follow-up and conflict sessions also receive the dual-role pack listing and reads", async () => {
    unsandboxed();
    for (const kind of ["follow-up", "conflict"] as const) {
      await withTempDirs(["jumi-worker-skillpack-"], async (root) => {
        const fixture = await packFixture(root!);
        if (kind === "follow-up") await seedBare(join(root!, "bare"), join(root!, "seed"));
        else await seedConflictBare(join(root!, "bare"), join(root!, "seed"));
        const steps: ScriptStep[] =
          kind === "follow-up"
            ? [
                { tool: "read", args: { path: fixture.skillAbs } },
                { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                { tool: "jumi_set_pr_body", args: { markdown: "addressed feedback" } },
                { tool: "jumi_set_handoff", args: { notes: "fixed app.txt" } },
              ]
            : [
                { tool: "read", args: { path: fixture.skillAbs } },
                { tool: "write", args: { path: "app.txt", content: "resolved\n" } },
                { tool: "jumi_set_pr_body", args: { markdown: "resolved" } },
                { tool: "jumi_set_handoff", args: { notes: "resolved" } },
              ];
        const job =
          kind === "follow-up"
            ? {
                mode: "follow-up" as const,
                prNumber: 19,
                headSha: "abc123",
                trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix" },
              }
            : { mode: "conflict" as const, prNumber: 19, headSha: "abc123" };
        const run = await runWorkerTick({
          root: root!,
          home: join(root!, "home"),
          work: join(root!, "work"),
          bare: join(root!, "bare"),
          catalog: fixture.catalog,
          kind,
          job,
          ...(kind === "follow-up"
            ? {
                apiOverrides: {
                  listIssueComments: async () => [
                    {
                      id: 101,
                      body: "please fix",
                      user: { login: "alice" },
                      created_at: "",
                      updated_at: "",
                    },
                  ],
                },
              }
            : {}),
          steps,
        });
        expect(run.tick).toBe("processed");
        expect(run.sessions).toEqual(["route-a"]);
        const first = run.captured[0] ?? "";
        expect(first).toContain("<available_skills>");
        expect(first).toContain("<name>approved-review</name>");
        expect(first).toContain(`<location>${fixture.skillAbs}</location>`);
        expect(first).toContain("<name>worker-only-skill</name>");
        expect(first).not.toContain("review-only-skill");
        expect(run.captured.join("\n")).toContain(APPROVED_BODY);
        expect(run.logs.join("\n")).toContain(`approved=${fixture.digest}`);
        expect(run.rows[0]?.state).toBe("succeeded");
      });
    }
  });

  test("mid-session rotation keeps the verified bytes on a second route and repair turn; a fresh attempt rejects drift", async () => {
    unsandboxed();
    await withTempDirs(["jumi-worker-skillpack-rot-"], async (root) => {
      const fixture = await packFixture(root!);
      await seedBare(join(root!, "bare"), join(root!, "seed"));
      const rotate = async () => {
        await writeFile(fixture.skillAbs, skillText("approved-review", "Rotated worker description", `ROTATED-BODY`));
      };
      const run = await runWorkerTick({
        root: root!,
        home: join(root!, "home"),
        work: join(root!, "work"),
        bare: join(root!, "bare"),
        catalog: fixture.catalog,
        routes: ["route-a", "route-b"],
        steps: (route) =>
          route === "route-a"
            ? [
                { tool: "read", args: { path: fixture.skillAbs } },
                { providerError: { status: 503, errorMessage: "Service unavailable: transient 503 boom" } },
              ]
            : [
                { tool: "read", args: { path: fixture.skillAbs } },
                {
                  tool: "codemode",
                  args: {
                    code: `const r = await tools.read({ path: ${JSON.stringify(fixture.referenceAbs)} }); text("CMREF:" + JSON.stringify(r));`,
                  },
                },
                { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
                { tool: "jumi_set_handoff", args: { notes: "edited app.txt" } },
              ],
        onRoute: async (route) => {
          if (route === "route-b") await rotate();
        },
      });
      expect(run.tick).toBe("processed");
      expect(run.sessions).toEqual(["route-a", "route-b"]);
      const routeB = run.captured.slice(2).join("\n");
      expect(routeB).toContain(APPROVED_BODY);
      expect(routeB).toContain(REFERENCE_BODY);
      expect(routeB).not.toContain("ROTATED-BODY");
      expect(routeB).not.toContain("Rotated worker description");
      expect(run.logs.filter((line) => line.startsWith("pi skill packs:"))).toHaveLength(2);

      await seedBare(join(root!, "bare2"), join(root!, "seed2"));
      const fresh = await runWorkerTick({
        root: root!,
        home: join(root!, "home2"),
        work: join(root!, "work2"),
        bare: join(root!, "bare2"),
        catalog: fixture.catalog,
        steps: [{ text: "should not run" }],
      });
      expect(fresh.sessions).toEqual([]);
      expect(fresh.captured).toEqual([]);
      expect(fresh.rows[0]?.state).toBe("failed");
      expect(String(fresh.rows[0]?.error)).toContain("digest mismatch");
      expect(fresh.comments.join("\n")).toContain("digest mismatch");
    });
  });

  test("verify repair turn still reads the original verified bytes after mount rotation", async () => {
    unsandboxed();
    await withTempDirs(["jumi-worker-skillpack-verify-"], async (root) => {
      const fixture = await packFixture(root!);
      await seedBare(join(root!, "bare"), join(root!, "seed"));
      let verifyCalls = 0;
      const run = await runWorkerTick({
        root: root!,
        home: join(root!, "home"),
        work: join(root!, "work"),
        bare: join(root!, "bare"),
        catalog: fixture.catalog,
        verifyYml: "verify:\n  run: sh check.sh\n",
        verifyRun: async () => {
          verifyCalls += 1;
          if (verifyCalls === 1) {
            await writeFile(
              fixture.skillAbs,
              skillText("approved-review", "Rotated after first verify", "ROTATED-AFTER-VERIFY")
            );
            return { status: "failed", exitCode: 1, output: "error: still broken", durationMs: 1 };
          }
          return { status: "ok", exitCode: 0, output: "ok", durationMs: 1 };
        },
        steps: [
          { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "intermediate" }] } },
          { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
          { tool: "jumi_set_handoff", args: { notes: "first pass" } },
          { text: "first pass done" },
          { tool: "read", args: { path: fixture.skillAbs } },
          { text: "repair done" },
        ],
      });
      expect(run.tick).toBe("processed");
      expect(verifyCalls).toBe(2);
      const all = run.captured.join("\n");
      expect(all).toContain(APPROVED_BODY);
      expect(all).not.toContain("ROTATED-AFTER-VERIFY");
      expect(run.logs.filter((line) => line.startsWith("pi skill packs:"))).toHaveLength(1);
      expect(run.rows[0]?.state).toBe("succeeded");
    });
  });

  test("follow-up pack failure leaves feedback accounting unchanged", async () => {
    unsandboxed();
    await withTempDirs(["jumi-worker-skillpack-fu-"], async (root) => {
      const fixture = await packFixture(root!);
      await seedBare(join(root!, "bare"), join(root!, "seed"));
      const beforeSha = gitOut(join(root!, "bare"), ["rev-parse", "feature"], piGitEnv());
      await writeFile(
        fixture.skillAbs,
        skillText("approved-review", "Approved worker guidance for acme/app", `PACK-CHANGED${APPROVED_BODY}`)
      );
      const key = { owner: "acme", repo: "app", issueNumber: 12 };
      const seeded = {
        followup: {
          prNumber: 19,
          round: 1,
          lastHeadSha: "abc123",
          handledCommentIds: [55],
          handledReviewIds: [66],
          handledReviewFindings: [],
          updatedAt: "2026-05-23T00:00:00.000Z",
        },
      };
      const run = await runWorkerTick({
        root: root!,
        home: join(root!, "home"),
        work: join(root!, "work"),
        bare: join(root!, "bare"),
        catalog: fixture.catalog,
        kind: "follow-up",
        job: {
          mode: "follow-up",
          prNumber: 19,
          headSha: "abc123",
          trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix" },
        },
        apiOverrides: {
          listIssueComments: async () => [
            { id: 101, body: "please fix", user: { login: "alice" }, created_at: "", updated_at: "" },
          ],
        },
        seed: async (store) => {
          await store.skipLatches.put(key, seeded);
        },
        steps: [{ text: "must not run" }],
      });
      expect(run.tick).toBe("processed");
      expect(run.sessions).toEqual([]);
      expect(run.captured).toEqual([]);
      expect(run.rows[0]?.state).toBe("failed");
      expect(String(run.rows[0]?.error)).toContain("digest mismatch");
      expect(run.comments.join("\n")).toContain("digest mismatch");
      expect(await readFollowUpLatch(run.store.skipLatches, key)).toEqual(seeded.followup);
      expect(gitOut(join(root!, "bare"), ["rev-parse", "feature"], piGitEnv())).toBe(beforeSha);
    });
  });

  test("conflict pack failure records no merge throw and leaves conflict accounting unchanged", async () => {
    unsandboxed();
    await withTempDirs(["jumi-worker-skillpack-conf-"], async (root) => {
      const fixture = await packFixture(root!);
      await seedConflictBare(join(root!, "bare"), join(root!, "seed"));
      await writeFile(
        fixture.skillAbs,
        skillText("approved-review", "Approved worker guidance for acme/app", `PACK-CHANGED${APPROVED_BODY}`)
      );
      const key = { owner: "acme", repo: "app", issueNumber: 12 };
      const seeded = {
        conflict: {
          prNumber: 19,
          round: 2,
          lastHeadSha: "old-head",
          lastBaseSha: "old-base",
          updatedAt: "2026-05-23T00:00:00.000Z",
          mergeThrow: { headSha: "other-head", baseSha: "other-base", errorHash: "abc" },
        },
      };
      const run = await runWorkerTick({
        root: root!,
        home: join(root!, "home"),
        work: join(root!, "work"),
        bare: join(root!, "bare"),
        catalog: fixture.catalog,
        kind: "conflict",
        job: { mode: "conflict", prNumber: 19, headSha: "abc123" },
        seed: async (store) => {
          await store.skipLatches.put(key, seeded);
        },
        steps: [{ text: "must not run" }],
      });
      expect(run.tick).toBe("processed");
      expect(run.sessions).toEqual([]);
      expect(run.captured).toEqual([]);
      expect(run.rows[0]?.state).toBe("failed");
      expect(String(run.rows[0]?.error)).toContain("digest mismatch");
      expect(run.comments.join("\n")).toContain("digest mismatch");
      expect(await readConflictLatch(run.store.skipLatches, key)).toEqual(seeded.conflict);
    });
  });

  test("conflict pack failure records no merge throw when the terminal save is refused", async () => {
    unsandboxed();
    await withTempDirs(["jumi-worker-skillpack-conf-save-"], async (root) => {
      const fixture = await packFixture(root!);
      await seedConflictBare(join(root!, "bare"), join(root!, "seed"));
      await writeFile(
        fixture.skillAbs,
        skillText("approved-review", "Approved worker guidance for acme/app", `PACK-CHANGED${APPROVED_BODY}`)
      );
      const key = { owner: "acme", repo: "app", issueNumber: 12 };
      const seeded = {
        conflict: {
          prNumber: 19,
          round: 2,
          lastHeadSha: "old-head",
          lastBaseSha: "old-base",
          updatedAt: "2026-05-23T00:00:00.000Z",
          mergeThrow: { headSha: "other-head", baseSha: "other-base", errorHash: "abc" },
        },
      };
      const run = await runWorkerTick({
        root: root!,
        home: join(root!, "home"),
        work: join(root!, "work"),
        bare: join(root!, "bare"),
        catalog: fixture.catalog,
        kind: "conflict",
        job: { mode: "conflict", prNumber: 19, headSha: "abc123" },
        seed: async (store) => {
          await store.skipLatches.put(key, seeded);
          const saveResult = store.saveResult.bind(store);
          store.saveResult = async (id, leasedBy, result) => {
            if (result.kind === "error" && String(result.error ?? "").includes("digest mismatch")) {
              throw new Error("save refused by ledger");
            }
            return saveResult(id, leasedBy, result);
          };
        },
        steps: [{ text: "must not run" }],
      });
      expect(run.tick).toBe("processed");
      expect(run.sessions).toEqual([]);
      expect(run.captured).toEqual([]);
      expect(run.logs.join("\n")).toContain("save refused by ledger");
      expect(await readConflictLatch(run.store.skipLatches, key)).toEqual(seeded.conflict);
    });
  });

  test("worker unset packs keep the pre-change system sections and tool definitions", async () => {
    unsandboxed();
    await withTempDirs(["jumi-worker-skillpack-base-"], async (root) => {
      const workdir = join(root!, "checkout");
      await mkdir(workdir, { recursive: true });
      const captured: string[] = [];
      const { modelRuntime, model } = await makeLoopback(
        [{ tool: "jumi_skip", args: { reason: "nothing to change" } }],
        captured
      );
      const result = await runPiWorkerAttempt({
        workdir,
        intent: "implement",
        prompt: "baseline probe",
        store: new WorkerResultStore(),
        modelRuntime,
        model,
        sandboxProbe: { available: true },
        timeoutMs: 15_000,
      });
      expect(result.status).toBe("complete");
      const first = JSON.parse(captured[0] ?? "[]") as Array<Record<string, unknown>>;
      const system = first[0] as { sections?: Record<string, unknown>; toolsAdded?: Array<Record<string, unknown>> };
      expect(Object.keys(system.sections ?? {})).toEqual(["preamble", "model", "cwd"]);
      expect(JSON.stringify(system)).not.toContain("available_skills");
      expect((system.toolsAdded ?? []).map((tool) => tool.name)).toEqual([
        "read",
        "bash",
        "edit",
        "write",
        "codemode",
        "jumi_skip",
        "jumi_no_changes",
        "jumi_blocked_on",
        "jumi_set_pr_body",
        "jumi_set_handoff",
      ]);
      const readTool = (system.toolsAdded ?? []).find((tool) => tool.name === "read");
      expect(readTool).toEqual({
        name: "read",
        description: "Read a file inside the review checkout",
        parameters: {
          type: "object",
          required: ["path"],
          properties: { path: { type: "string" } },
        },
      });
      const loader = createTrustedPiWorkerResourceLoader("base", "implement");
      await loader.reload();
      expect(loader.getSkills().skills).toEqual([]);
    });
  });

  test("role selection keeps review-only packs out of workers and worker-only packs out of reviews", async () => {
    await withTempDirs(["jumi-worker-skillpack-role-"], async (root) => {
      const fixture = await packFixture(root!);
      const workerPacks = await loadPiSkillPacksForRepo({
        file: fixture.catalog,
        owner: "acme",
        repo: "app",
        role: "worker",
      });
      expect(workerPacks.map((pack) => pack.name)).toEqual(["approved", "worker-only"]);
      const workerLoader = createTrustedPiWorkerResourceLoader("base", "implement", workerPacks);
      await workerLoader.reload();
      expect(workerLoader.getSkills().skills.map((skill) => skill.name)).toEqual([
        "approved-review",
        "worker-only-skill",
      ]);

      const reviewPacks = await loadPiSkillPacksForRepo({
        file: fixture.catalog,
        owner: "acme",
        repo: "app",
        role: "review",
      });
      expect(reviewPacks.map((pack) => pack.name)).toEqual(["approved", "review-only", "neighbour"]);
      const reviewLoader = createTrustedPiResourceLoader("base", reviewPacks);
      await reviewLoader.reload();
      const reviewSkills = reviewLoader.getSkills().skills.map((skill) => skill.name);
      expect(reviewSkills).toEqual(["approved-review", "review-only-skill", "neighbour-review"]);
      expect(reviewSkills).not.toContain("worker-only-skill");
    });
  });

  test("unreadable catalog still completes a clean strict merge-only refresh", async () => {
    await withTempDirs(["jumi-worker-skillpack-merge-"], async (root) => {
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(
        makeIssueJob({
          owner: "acme",
          repo: "app",
          mode: "follow-up",
          prNumber: 42,
          headSha: "abc123",
          mergeOnly: true,
          strictRefresh: true,
        })
      );
      const api = makeIssueApi({
        getRepo: async () => ({
          name: "app",
          full_name: "acme/app",
          html_url: "https://gitea.example/acme/app",
          clone_url: "https://gitea.example/acme/app.git",
          default_branch: "main",
          owner: { login: "acme" },
          private: false,
        }),
      });
      let legacyCalls = 0;
      let piSessions = 0;
      const tick = await processWorkerTick(
        store,
        makeWorkerConfig({ workdir: join(root!, "work"), home: join(root!, "home"), harnessMode: "pi" }),
        api as unknown as IssueApi,
        "worker-1",
        {
          followUp: (async () => {
            legacyCalls += 1;
            return { status: "pushed", prNumber: 42, htmlUrl: "https://gitea.example/acme/app/pulls/42" };
          }) as never,
          piDeployment: deployment(join(root!, "missing-catalog.json")),
          piSeams: {
            sandboxAvailable: true,
            sessionDepsFor: async () => {
              piSessions += 1;
              throw new Error("pi session must not start for a clean strict merge");
            },
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(legacyCalls).toBe(1);
      expect(piSessions).toBe(0);
      expect((await store.get(1))?.state).not.toBe("failed");
    });
  });

  test("unreadable catalog keeps a setup failure on its existing skip path", async () => {
    unsandboxed();
    await withTempDirs(["jumi-worker-skillpack-setup-"], async (root) => {
      await seedBare(join(root!, "bare"), join(root!, "seed"));
      const run = await runWorkerTick({
        root: root!,
        home: join(root!, "home"),
        work: join(root!, "work"),
        bare: join(root!, "bare"),
        catalog: join(root!, "missing-catalog.json"),
        verifyYml: "setup:\n  run: echo hi\n  on_failure: fail\n",
        setupRunScript: async () => ({ status: "failed", exitCode: 7, output: "boom", durationMs: 1 }),
        steps: [{ text: "must not run" }],
      });
      expect(run.tick).toBe("processed");
      expect(run.sessions).toEqual([]);
      expect(run.captured).toEqual([]);
      expect(run.rows[0]?.state).toBe("skipped");
      expect(String(run.rows[0]?.resultReason)).toContain("exit code 7");
      expect(run.logs.join("\n")).not.toContain("pi skill pack catalog");
    });
  });
});
