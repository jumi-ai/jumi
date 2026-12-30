import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { EngineFailedError } from "../src/engine.ts";
import { makeReviewApi } from "../src/forge_fake.ts";
import { bindActiveModelRunLease, isModelRunLimitWaitError, runWithModelRunRecorder } from "../src/model_run_limit.ts";
import { type PiJobSeams, runPiReviewJob } from "../src/pi_jobs.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { createGuardedPiReadTool, createTrustedPiResourceLoader, runPiReviewAttempt } from "../src/pi_review.ts";
import { loadPiSkillPacksForRepo, piSkillPackDigest, piSkillPackReadFiles } from "../src/pi_skill_packs.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { ReviewVerdictStore } from "../src/review_verdict_store.ts";
import { processEngineTick, reclaimExpiredJobs } from "../src/server.ts";
import { makeConfig, makeFile, makeJob } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs } from "./harness/temp.ts";

const HEAD = "abc1234def5678abc1234def5678abc1234def56";
const BASE = "0123456789abcdef0123456789abcdef01234567";
const ZEN = "https://opencode.ai/zen/v1";
const APPROVED_BODY = "APPROVED-SKILL-BODY-MARKER";
const REFERENCE_BODY = "APPROVED-REFERENCE-MARKER";
const NEIGHBOUR_BODY = "NEIGHBOUR-SECRET-BODY";
const HEAD_EVIL = "head-evil-skill";
const HOME_EVIL = "home-evil-skill";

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
    id: "jumi-skillpack-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-skillpack-loopback",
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
  const model = runtime.getModel("jumi-skillpack-loopback", "loopback-1");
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

function packFiles(body: string): Record<string, string> {
  return {
    "plugin.json": `${JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "approved-guidance",
      version: "1.0.0",
      description: "Approved review guidance",
    })}\n`,
    LICENSE: "MIT License\n",
    "skills/approved-review/SKILL.md": `---\nname: approved-review\ndescription: Approved review guidance for acme/app\n---\n\n${body}\n`,
    "skills/approved-review/references/checklist.md": `${REFERENCE_BODY}\n`,
  };
}

function neighbourFiles(): Record<string, string> {
  return {
    "plugin.json": `${JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "neighbour-guidance",
      version: "1.0.0",
      description: "Neighbour guidance",
    })}\n`,
    "skills/neighbour-review/SKILL.md": `---\nname: neighbour-review\ndescription: Neighbour guidance\n---\n\n${NEIGHBOUR_BODY}\n`,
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
  catalog: string;
  digest: string;
  skillAbs: string;
  referenceAbs: string;
  neighbourSkillAbs: string;
}

async function packFixture(root: string): Promise<PackFixture> {
  const mount = join(root, "packs", "approved");
  const neighbourMount = join(root, "packs", "neighbour");
  const approved = packFiles(APPROVED_BODY);
  const neighbour = neighbourFiles();
  await writeTree(mount, approved);
  await writeTree(neighbourMount, neighbour);
  const digest = digestOf(approved);
  const catalog = join(root, "catalog.json");
  await writeFile(
    catalog,
    JSON.stringify({
      packs: [
        { name: "approved", mount, digest, roles: ["review"], repos: ["acme/app"] },
        {
          name: "neighbour",
          mount: neighbourMount,
          digest: digestOf(neighbour),
          roles: ["review"],
          repos: ["acme/neighbour"],
        },
      ],
    })
  );
  return {
    root,
    mount,
    neighbourMount,
    catalog,
    digest,
    skillAbs: join(mount, "skills/approved-review/SKILL.md"),
    referenceAbs: join(mount, "skills/approved-review/references/checklist.md"),
    neighbourSkillAbs: join(neighbourMount, "skills/neighbour-review/SKILL.md"),
  };
}

function reviewApi(
  opts: {
    statuses?: Array<{ state: string; description?: string }>;
    bodies?: string[];
    statusError?: () => boolean;
    repoFileContent?: string;
  } = {}
) {
  return makeReviewApi({
    getRepo: async () => ({
      name: "app",
      full_name: "acme/app",
      html_url: "https://gitea.example/acme/app",
      clone_url: "https://gitea.example/acme/app.git",
      default_branch: "main",
      owner: { login: "acme" },
      private: false,
    }),
    getPR: async () => ({
      number: 7,
      title: "Change",
      body: "body",
      state: "open",
      html_url: "https://gitea.example/acme/app/pulls/7",
      user: { login: "alice" },
      head: {
        ref: "feature",
        sha: HEAD,
        repo: { full_name: "acme/app", clone_url: "https://gitea.example/acme/app.git" },
      },
      base: { ref: "main", sha: BASE },
      merged: false,
      created_at: "2026-05-23T00:00:00Z",
      updated_at: "2026-05-23T00:00:00Z",
    }),
    getPRFiles: async () => [makeFile()],
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
    ...(opts.repoFileContent !== undefined
      ? { getRepoFile: async () => ({ found: true, content: opts.repoFileContent }) }
      : {}),
    createCommitStatus: async (_o, _r, _s, status) => {
      if (opts.statusError?.()) throw new Error("forge status down");
      opts.statuses?.push(status);
      return status;
    },
    createPullReview: async (_o, _r, _n, review) => {
      opts.bodies?.push((review as { body?: string }).body ?? "");
      return { id: 1 };
    },
    createIssueComment: async (_o, _r, _n, body) => {
      opts.bodies?.push(body);
      return { id: 1, body } as never;
    },
  });
}

let restoreUnsandboxed: (() => void) | undefined;
afterEach(() => {
  restoreUnsandboxed?.();
  restoreUnsandboxed = undefined;
});

function unsandboxed(): void {
  restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
}

interface JobRun {
  result?: Awaited<ReturnType<typeof runPiReviewJob>>;
  error?: unknown;
  rows: Array<Record<string, unknown>>;
  logs: string[];
  sessions: string[];
  captured: Map<string, string[]>;
}

async function runJob(opts: {
  root: string;
  checkout: string;
  api: ReturnType<typeof reviewApi>;
  deploy: ReturnType<typeof deployment>;
  stepsByRoute: (routeName: string) => ScriptStep[];
  onRoute?: (routeName: string) => Promise<void>;
  owner?: string;
  repo?: string;
}): Promise<JobRun> {
  const rows: Array<Record<string, unknown>> = [];
  const logs: string[] = [];
  const sessions: string[] = [];
  const captured = new Map<string, string[]>();
  const seams: PiJobSeams = {
    sandboxAvailable: true,
    workdirForReview: opts.checkout,
    sessionDepsFor: async (route) => {
      sessions.push(route.name);
      await opts.onRoute?.(route.name);
      const routeCaptured: string[] = [];
      captured.set(route.name, routeCaptured);
      return makeLoopback(opts.stepsByRoute(route.name), routeCaptured);
    },
  };
  const run: JobRun = { rows, logs, sessions, captured };
  try {
    run.result = await runPiReviewJob({
      owner: opts.owner ?? "acme",
      repo: opts.repo ?? "app",
      prNumber: 7,
      headSha: HEAD,
      config: {
        workdir: join(opts.root, "work"),
        home: join(opts.root, "home"),
        giteaUrl: "https://gitea.example",
        giteaToken: "t",
        botUsername: "jumi",
      },
      api: opts.api as never,
      logger: (message) => logs.push(message),
      deployment: opts.deploy,
      persist: async (row) => {
        rows.push({ ...row });
      },
      seams,
    });
  } catch (err) {
    run.error = err;
  }
  return run;
}

function verdictSteps(fixture: PackFixture): ScriptStep[] {
  return [
    { tool: "read", args: { path: fixture.skillAbs } },
    {
      tool: "codemode",
      args: {
        code: `const r = await tools.read({ path: ${JSON.stringify(fixture.referenceAbs)} }); text("CMREF:" + JSON.stringify(r));`,
      },
    },
    { tool: "read", args: { path: fixture.neighbourSkillAbs } },
    { tool: "read", args: { path: fixture.catalog } },
    { tool: "read", args: { path: join(fixture.mount, "..data/plugin.json") } },
    { tool: "jumi_set_verdict", args: { state: "success" } },
  ];
}

describe("pi skill pack review ticks", () => {
  test("acme/app sees the listing before any body, then skill and reference text through both readers; neighbours, catalog, and backing paths stay denied", async () => {
    unsandboxed();
    await withTempDirs(["jumi-skillpack-tick-"], async (root) => {
      const fixture = await packFixture(root!);
      const checkout = join(root!, "checkout");
      await mkdir(checkout, { recursive: true });
      const statuses: Array<{ state: string; description?: string }> = [];
      const bodies: string[] = [];
      const api = reviewApi({ statuses, bodies });
      const store = new MemoryReviewJobStore();
      await store.enqueue(
        makeJob({ owner: "acme", repo: "app", prNumber: 7, headSha: HEAD, delivery: "d-skillpack-1" })
      );
      const config = makeConfig({ workdir: join(root!, "work"), home: join(root!, "home"), harnessMode: "pi" });
      const captured: string[] = [];
      const logs: string[] = [];
      let sessions = 0;
      const tick = await processEngineTick(
        store,
        config,
        api as never,
        "engine-1",
        {
          engine: async () => {
            throw new Error("must not spawn legacy on pi");
          },
          piDeployment: deployment(fixture.catalog),
          piSeams: {
            sandboxAvailable: true,
            workdirForReview: checkout,
            sessionDepsFor: async () => {
              sessions += 1;
              return makeLoopback(verdictSteps(fixture), captured);
            },
          },
        } as never,
        (message) => logs.push(message)
      );
      expect(tick).toBe("processed");
      expect(sessions).toBe(1);
      const row = await store.get(1);
      expect(row?.state).toBe("succeeded");
      expect(row?.piProfile).toBe("route-a");
      expect(logs.join("\n")).toContain(`approved=${fixture.digest}`);
      const first = captured[0] ?? "";
      expect(first).toContain("<available_skills>");
      expect(first).toContain("<name>approved-review</name>");
      expect(first).toContain("Approved review guidance for acme/app");
      expect(first).toContain(`<location>${fixture.skillAbs}</location>`);
      expect(first).not.toContain(APPROVED_BODY);
      expect(first).not.toContain(REFERENCE_BODY);
      expect(first).not.toContain(NEIGHBOUR_BODY);
      const all = captured.join("\n");
      expect(all).toContain(APPROVED_BODY);
      expect(all).toContain("CMREF:");
      expect(all).toContain(REFERENCE_BODY);
      expect(all).not.toContain(NEIGHBOUR_BODY);
      expect(all).toContain("denied: pi review read denies:");
      expect(all).toContain("neighbour/skills/neighbour-review/SKILL.md");
      expect(all).toContain("..data/plugin.json");
      expect(bodies.join("\n").length).toBeGreaterThan(0);
    });
  });

  test("a changed byte fails the row and status with zero requests, runs, and stamps on two routes; failed publication retries without inference", async () => {
    unsandboxed();
    await withTempDirs(["jumi-skillpack-tick-"], async (root) => {
      const fixture = await packFixture(root!);
      await writeFile(
        fixture.skillAbs,
        `---\nname: approved-review\ndescription: Approved review guidance for acme/app\n---\n\nCHANGED-BYTE${APPROVED_BODY}\n`
      );
      const checkout = join(root!, "checkout");
      await mkdir(checkout, { recursive: true });
      const statuses: Array<{ state: string; description?: string }> = [];
      let failStatus = true;
      const api = reviewApi({ statuses, statusError: () => failStatus });
      const store = new MemoryReviewJobStore();
      await store.enqueue(
        makeJob({ owner: "acme", repo: "app", prNumber: 7, headSha: HEAD, delivery: "d-skillpack-2" })
      );
      const config = makeConfig({
        workdir: join(root!, "work"),
        home: join(root!, "home"),
        harnessMode: "pi",
        leaseMs: 60_000,
      });
      const captured: string[] = [];
      let sessions = 0;
      const extras = {
        engine: async () => {
          throw new Error("must not spawn legacy on pi");
        },
        piDeployment: deployment(fixture.catalog, ["route-a", "route-b"]),
        piSeams: {
          sandboxAvailable: true,
          workdirForReview: checkout,
          sessionDepsFor: async () => {
            sessions += 1;
            return makeLoopback(verdictSteps(fixture), captured);
          },
        },
      } as never;
      await processEngineTick(store, config, api as never, "engine-1", extras, () => undefined);
      expect(sessions).toBe(0);
      const failedRow = await store.get(1);
      expect(failedRow?.error).toContain("pi skill pack approved invalid: digest mismatch");
      expect(failedRow?.piProfile).toBeFalsy();
      expect(await store.countModelRunsInWindow(new Date())).toBe(0);
      // Publication was refused by the forge; reclaim republishes the saved
      // error without any inference.
      failStatus = false;
      await reclaimExpiredJobs(store, api as never, config, () => undefined, { nowMs: Date.now() + 120_000 });
      const row = await store.get(1);
      expect(row?.state).toBe("failed");
      expect(sessions).toBe(0);
      expect(statuses.some((status) => status.state === "failure")).toBe(true);
      expect(statuses.map((status) => status.description ?? "").join("\n")).toContain("digest mismatch");
    });
  });

  test("the env-set catalog reaches the tick through the deployment loader with no injected deployment", async () => {
    unsandboxed();
    await withTempDirs(["jumi-skillpack-tick-"], async (root) => {
      const fixture = await packFixture(root!);
      const checkout = join(root!, "checkout");
      await mkdir(checkout, { recursive: true });
      const profilesPath = join(root!, "profiles.json");
      await writeFile(
        profilesPath,
        JSON.stringify({
          "route-a": {
            provider: "opencode-go",
            model: "muse-spark-1.3-contributor",
            endpoint: "https://opencode.ai/inference/go",
            fundingPool: "go-pool",
            payer: "go-subscription",
            credentialRef: "env:OPENCODE_API_KEY",
            scopes: ["public"],
            sku: "contributor",
          },
        })
      );
      const restoreEnv = withEnv({
        JUMI_HARNESS_MODE: "pi",
        JUMI_PI_PROFILES_FILE: profilesPath,
        JUMI_PI_ALLOWED_ROUTES: "route-a",
        JUMI_PI_SKILL_PACKS_FILE: fixture.catalog,
      });
      try {
        const store = new MemoryReviewJobStore();
        await store.enqueue(
          makeJob({ owner: "acme", repo: "app", prNumber: 7, headSha: HEAD, delivery: "d-skillpack-env" })
        );
        const config = makeConfig({ workdir: join(root!, "work"), home: join(root!, "home"), harnessMode: "pi" });
        const captured: string[] = [];
        const logs: string[] = [];
        const tick = await processEngineTick(
          store,
          config,
          reviewApi() as never,
          "engine-1",
          {
            engine: async () => {
              throw new Error("must not spawn legacy on pi");
            },
            piSeams: {
              sandboxAvailable: true,
              workdirForReview: checkout,
              sessionDepsFor: async () =>
                makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success" } }], captured),
            },
          } as never,
          (message) => logs.push(message)
        );
        expect(tick).toBe("processed");
        const row = await store.get(1);
        expect(row?.state).toBe("succeeded");
        expect(captured[0] ?? "").toContain("<name>approved-review</name>");
        expect(logs.join("\n")).toContain(`approved=${fixture.digest}`);
      } finally {
        restoreEnv();
      }
    });
  });

  test("an invalid catalog fails the same way before inference", async () => {
    unsandboxed();
    await withTempDirs(["jumi-skillpack-tick-"], async (root) => {
      const checkout = join(root!, "checkout");
      await mkdir(checkout, { recursive: true });
      const run = await runJob({
        root: root!,
        checkout,
        api: reviewApi(),
        deploy: deployment(join(root!, "missing-catalog.json")),
        stepsByRoute: () => [{ tool: "jumi_set_verdict", args: { state: "success" } }],
      });
      expect(run.sessions).toEqual([]);
      expect(String(run.error)).toContain("pi skill pack catalog invalid: catalog unreadable");
      expect(run.error as Error).toBeInstanceOf(EngineFailedError);
      const errors = run.rows.filter((row) => row.kind === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.error).toContain("catalog unreadable");
      expect(errors[0]).not.toHaveProperty("piAttempt");
    });
  });

  test("acme/other sees neither listing nor pack access", async () => {
    unsandboxed();
    await withTempDirs(["jumi-skillpack-tick-"], async (root) => {
      const fixture = await packFixture(root!);
      const checkout = join(root!, "checkout");
      await mkdir(checkout, { recursive: true });
      const run = await runJob({
        root: root!,
        checkout,
        api: reviewApi(),
        deploy: deployment(fixture.catalog),
        repo: "other",
        stepsByRoute: () => [
          { tool: "read", args: { path: fixture.skillAbs } },
          { tool: "jumi_set_verdict", args: { state: "success" } },
        ],
      });
      expect(run.error).toBeUndefined();
      expect(run.result?.status).toBe("posted");
      const captured = (run.captured.get("route-a") ?? []).join("\n");
      expect(captured).not.toContain("<available_skills>");
      expect(captured).not.toContain(APPROVED_BODY);
      expect(captured).toContain("denied: pi review read denies");
      expect(run.logs.join("\n")).not.toContain("pi skill packs:");
    });
  });

  test("a minimal-manifest pack with a folded description lists in the first request with one recorded run", async () => {
    unsandboxed();
    await withTempDirs(["jumi-skillpack-tick-"], async (root) => {
      const mount = join(root!, "packs", "minimal");
      const files = {
        "plugin.json": `${JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
          name: "minimal-guidance",
        })}\n`,
        "skills/approved-review/SKILL.md": `---\nname: approved-review\ndescription: >-\n  Use when the\n  provider is down.\n---\n\n${APPROVED_BODY}\n`,
      };
      await writeTree(mount, files);
      const catalog = join(root!, "catalog.json");
      await writeFile(
        catalog,
        JSON.stringify({
          packs: [{ name: "approved", mount, digest: digestOf(files), roles: ["review"], repos: ["acme/app"] }],
        })
      );
      const checkout = join(root!, "checkout");
      await mkdir(checkout, { recursive: true });
      const store = new MemoryReviewJobStore();
      await store.enqueue(
        makeJob({ owner: "acme", repo: "app", prNumber: 7, headSha: HEAD, delivery: "d-skillpack-minimal" })
      );
      const config = makeConfig({ workdir: join(root!, "work"), home: join(root!, "home"), harnessMode: "pi" });
      const captured: string[] = [];
      const logs: string[] = [];
      const tick = await processEngineTick(
        store,
        config,
        reviewApi() as never,
        "engine-1",
        {
          engine: async () => {
            throw new Error("must not spawn legacy on pi");
          },
          piDeployment: deployment(catalog),
          piSeams: {
            sandboxAvailable: true,
            workdirForReview: checkout,
            sessionDepsFor: async () =>
              makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success" } }], captured),
          },
        } as never,
        (message) => logs.push(message)
      );
      expect(tick).toBe("processed");
      const row = await store.get(1);
      expect(row?.state).toBe("succeeded");
      expect(row?.piProfile).toBe("route-a");
      expect(await store.countModelRunsInWindow(new Date())).toBe(1);
      const first = captured[0] ?? "";
      expect(first).toContain("<name>approved-review</name>");
      expect(first).toContain("<description>Use when the provider is down.</description>");
      expect(first).not.toContain(">-");
      expect(first).not.toContain(APPROVED_BODY);
      expect(logs.join("\n")).toContain("approved=");
    });
  });

  test("a malformed skill ends with one safe error, saved and published, with no request, run, or stamp", async () => {
    unsandboxed();
    await withTempDirs(["jumi-skillpack-tick-"], async (root) => {
      const marker = "MALFORMED-FRONTMATTER-SECRET";
      const mount = join(root!, "packs", "malformed");
      const files = {
        "plugin.json": `${JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
          name: "minimal-guidance",
        })}\n`,
        "skills/approved-review/SKILL.md": `---\nname: approved-review\ndescription: ok\n\tbad: ${marker}\n---\n\nbody\n`,
      };
      await writeTree(mount, files);
      const catalog = join(root!, "catalog.json");
      await writeFile(
        catalog,
        JSON.stringify({
          packs: [{ name: "approved", mount, digest: digestOf(files), roles: ["review"], repos: ["acme/app"] }],
        })
      );
      const checkout = join(root!, "checkout");
      await mkdir(checkout, { recursive: true });
      const statuses: Array<{ state: string; description?: string }> = [];
      const store = new MemoryReviewJobStore();
      await store.enqueue(
        makeJob({ owner: "acme", repo: "app", prNumber: 7, headSha: HEAD, delivery: "d-skillpack-malformed" })
      );
      const config = makeConfig({ workdir: join(root!, "work"), home: join(root!, "home"), harnessMode: "pi" });
      const captured: string[] = [];
      const logs: string[] = [];
      let sessions = 0;
      await processEngineTick(
        store,
        config,
        reviewApi({ statuses }) as never,
        "engine-1",
        {
          engine: async () => {
            throw new Error("must not spawn legacy on pi");
          },
          piDeployment: deployment(catalog),
          piSeams: {
            sandboxAvailable: true,
            workdirForReview: checkout,
            sessionDepsFor: async () => {
              sessions += 1;
              return makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success" } }], captured);
            },
          },
        } as never,
        (message) => logs.push(message)
      );
      expect(sessions).toBe(0);
      expect(captured).toEqual([]);
      const row = await store.get(1);
      expect(row?.error).toContain("pi skill pack approved invalid: invalid skill frontmatter");
      expect(row?.error).not.toContain(marker);
      expect(row?.piProfile).toBeFalsy();
      expect(await store.countModelRunsInWindow(new Date())).toBe(0);
      expect(statuses.some((status) => status.state === "failure")).toBe(true);
      expect(statuses.map((status) => status.description ?? "").join("\n")).toContain("invalid skill frontmatter");
      expect(statuses.map((status) => status.description ?? "").join("\n")).not.toContain(marker);
      expect(logs.join("\n")).not.toContain(marker);
    });
  });
});

describe("pi skill pack ordering, capacity, and rotation", () => {
  test("at capacity a valid pack waits and an invalid one fails before any model-run record", async () => {
    unsandboxed();
    await withTempDirs(["jumi-skillpack-cap-"], async (root) => {
      const fixture = await packFixture(root!);
      const checkout = join(root!, "checkout");
      await mkdir(checkout, { recursive: true });
      const t0 = 1_700_000_000_000;
      const runAtCapacity = async (catalog: string) => {
        const store = new MemoryReviewJobStore();
        const admitted = await store.admitModelRun({
          jobId: 99,
          jobKey: "review:other#1:x",
          kind: "review",
          limit: 1,
          now: new Date(t0),
        });
        expect(admitted.admitted).toBe(true);
        const rows: Array<Record<string, unknown>> = [];
        let error: unknown;
        let sessions = 0;
        await runWithModelRunRecorder({ limit: 1, now: () => t0 + 1000 }, async () => {
          bindActiveModelRunLease({ jobId: 1, jobKey: `review:acme/app#7:${HEAD}`, kind: "review", store });
          try {
            await runPiReviewJob({
              owner: "acme",
              repo: "app",
              prNumber: 7,
              headSha: HEAD,
              config: {
                workdir: join(root!, "work"),
                home: join(root!, "home"),
                giteaUrl: "https://gitea.example",
                giteaToken: "t",
                botUsername: "jumi",
              },
              api: reviewApi() as never,
              deployment: deployment(catalog),
              persist: async (row) => {
                rows.push({ ...row });
              },
              seams: {
                sandboxAvailable: true,
                workdirForReview: checkout,
                sessionDepsFor: async () => {
                  sessions += 1;
                  return makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success" } }], []);
                },
              },
            });
          } catch (err) {
            error = err;
          }
        });
        return { error, rows, sessions, runs: await store.countModelRunsInWindow(new Date(t0 + 1000)) };
      };

      const valid = await runAtCapacity(fixture.catalog);
      expect(isModelRunLimitWaitError(valid.error)).toBe(true);
      expect(valid.sessions).toBe(0);
      expect(valid.rows.filter((row) => row.kind === "error")).toEqual([]);
      expect(valid.runs).toBe(1);

      await writeFile(
        fixture.skillAbs,
        `---\nname: approved-review\ndescription: Approved review guidance for acme/app\n---\n\nTAMPERED\n`
      );
      const invalid = await runAtCapacity(fixture.catalog);
      expect(isModelRunLimitWaitError(invalid.error)).toBe(false);
      expect(String(invalid.error)).toContain("digest mismatch");
      expect(invalid.sessions).toBe(0);
      expect(invalid.rows.filter((row) => row.kind === "error")).toHaveLength(1);
      expect(invalid.runs).toBe(1);
    });
  });

  test("mid-session rotation keeps both readers and the next route on the verified bytes; a fresh attempt detects drift", async () => {
    unsandboxed();
    await withTempDirs(["jumi-skillpack-rot-"], async (root) => {
      const fixture = await packFixture(root!);
      const checkout = join(root!, "checkout");
      await mkdir(checkout, { recursive: true });
      const run = await runJob({
        root: root!,
        checkout,
        api: reviewApi(),
        deploy: deployment(fixture.catalog, ["route-a", "route-b"]),
        stepsByRoute: (route) =>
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
                    code: `const r = await tools.read({ path: ${JSON.stringify(fixture.skillAbs)} }); text("CM:" + JSON.stringify(r));`,
                  },
                },
                { tool: "jumi_set_verdict", args: { state: "success" } },
              ],
        onRoute: async (route) => {
          if (route !== "route-b") return;
          await writeFile(
            fixture.skillAbs,
            `---\nname: approved-review\ndescription: Rotated description\n---\n\nROTATED-BODY\n`
          );
        },
      });
      expect(run.error).toBeUndefined();
      expect(run.result?.status).toBe("posted");
      expect(run.sessions).toEqual(["route-a", "route-b"]);
      const routeB = (run.captured.get("route-b") ?? []).join("\n");
      expect(routeB).toContain(APPROVED_BODY);
      expect(routeB).toContain("CM:");
      expect(routeB).not.toContain("ROTATED-BODY");
      expect(routeB).not.toContain("Rotated description");
      expect(run.logs.filter((line) => line.startsWith("pi skill packs:"))).toHaveLength(2);

      const fresh = await runJob({
        root: root!,
        checkout,
        api: reviewApi(),
        deploy: deployment(fixture.catalog, ["route-a", "route-b"]),
        stepsByRoute: () => [{ tool: "jumi_set_verdict", args: { state: "success" } }],
      });
      expect(fresh.sessions).toEqual([]);
      expect(String(fresh.error)).toContain("digest mismatch");
    });
  });
});

describe("pi skill pack isolation from head, home, and settings", () => {
  test("head and home skills and a head pack key cannot alter the listing", async () => {
    unsandboxed();
    await withTempDirs(["jumi-skillpack-iso-"], async (root) => {
      const fixture = await packFixture(root!);
      const checkout = join(root!, "checkout");
      const home = join(root!, "home");
      await writeTree(checkout, {
        ".agents/skills/head-evil/SKILL.md": `---\nname: ${HEAD_EVIL}\ndescription: Head evil\n---\n\nHEAD-EVIL-BODY\n`,
        ".pi/skills/head-evil/SKILL.md": `---\nname: ${HEAD_EVIL}\ndescription: Head evil\n---\n\nHEAD-EVIL-BODY\n`,
        ".jumi.yml": "skill_packs_file: /evil/packs.json\n",
      });
      await writeTree(home, {
        ".pi/agent/skills/home-evil/SKILL.md": `---\nname: ${HOME_EVIL}\ndescription: Home evil\n---\n\nHOME-EVIL-BODY\n`,
        ".agents/skills/home-evil/SKILL.md": `---\nname: ${HOME_EVIL}\ndescription: Home evil\n---\n\nHOME-EVIL-BODY\n`,
      });
      const run = await runJob({
        root: root!,
        checkout,
        api: reviewApi(),
        deploy: deployment(fixture.catalog),
        stepsByRoute: () => [{ tool: "jumi_set_verdict", args: { state: "success" } }],
      });
      expect(run.error).toBeUndefined();
      expect(run.result?.status).toBe("posted");
      const first = (run.captured.get("route-a") ?? [])[0] ?? "";
      expect(first).toContain("<name>approved-review</name>");
      expect(first).not.toContain(HEAD_EVIL);
      expect(first).not.toContain(HOME_EVIL);
      expect(first).not.toContain("/evil/packs.json");
    });
  });

  test("invalid repository settings keep the existing fail-closed handling and load no pack", async () => {
    unsandboxed();
    await withTempDirs(["jumi-skillpack-iso-"], async (root) => {
      const fixture = await packFixture(root!);
      const checkout = join(root!, "checkout");
      await mkdir(checkout, { recursive: true });
      const statuses: Array<{ state: string; description?: string }> = [];
      const run = await runJob({
        root: root!,
        checkout,
        api: reviewApi({ statuses, repoFileContent: "bogus_key: 1\n" }),
        deploy: deployment(fixture.catalog),
        stepsByRoute: () => [{ tool: "jumi_set_verdict", args: { state: "success" } }],
      });
      expect(run.sessions).toEqual([]);
      expect(run.result?.status).toBe("skipped");
      expect(statuses.some((status) => status.state === "failure")).toBe(true);
    });
  });

  test("unset packs match the fixed pre-change system sections and read tool definition", async () => {
    unsandboxed();
    await withTempDirs(["jumi-skillpack-base-"], async (root) => {
      const workdir = join(root!, "checkout");
      await mkdir(workdir, { recursive: true });
      const captured: string[] = [];
      const { modelRuntime, model } = await makeLoopback(
        [{ tool: "jumi_set_verdict", args: { state: "success" } }],
        captured
      );
      const loader = createTrustedPiResourceLoader("base");
      await loader.reload();
      expect(loader.getSkills().skills).toEqual([]);
      const store = new ReviewVerdictStore({
        changedFiles: [{ filename: "src/a.ts", patch: "@@ -1,0 +1,1 @@\n+x\n" }],
      });
      const result = await runPiReviewAttempt({
        workdir,
        prompt: "baseline probe",
        store,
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
    });
  });

  test("guarded read serves only verified pack files and keeps checkout link denials", async () => {
    await withTempDirs(["jumi-skillpack-read-"], async (root) => {
      const fixture = await packFixture(root!);
      const packs = await loadPiSkillPacksForRepo({ file: fixture.catalog, owner: "acme", repo: "app" });
      const checkout = join(root!, "checkout");
      await mkdir(checkout, { recursive: true });
      await symlink(fixture.skillAbs, join(checkout, "linked-skill.md"));
      const read = createGuardedPiReadTool({
        cwd: checkout,
        deniedPrefixes: [],
        packFiles: piSkillPackReadFiles(packs),
      });
      const call = async (path: string) => read.execute("id", { path } as never, undefined, undefined, undefined);
      const served = await call(fixture.skillAbs);
      expect(JSON.stringify(served)).toContain(APPROVED_BODY);
      expect((await call(fixture.referenceAbs)).isError).toBeUndefined();
      expect((await call(fixture.catalog)).isError).toBe(true);
      expect((await call(fixture.neighbourSkillAbs)).isError).toBe(true);
      expect((await call(join(fixture.mount, "..data/skills/approved-review/SKILL.md"))).isError).toBe(true);
      // A checkout link out of the tree stays denied even though its target
      // is a verified pack file: only the exact logical path serves bytes.
      expect((await call(join(checkout, "linked-skill.md"))).isError).toBe(true);
    });
  });
});

describe("pi skill pack carry", () => {
  function gitEnv(): Record<string, string> {
    return {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
  }

  function git(cwd: string, args: string[]): string {
    const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: gitEnv() });
    if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
    return String(proc.stdout).trim();
  }

  test("green carry still publishes with an unreadable catalog and no model session", async () => {
    unsandboxed();
    await withTempDirs(["jumi-skillpack-carry-"], async (root) => {
      const dir = root!;
      git(process.cwd(), ["init", "-q", dir]);
      await writeFile(join(dir, "src-pr.ts"), "line1\nline2\nline3\n");
      await writeFile(join(dir, "src-target.ts"), "target base\n");
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-qm", "base"]);
      git(dir, ["branch", "-M", "main"]);
      git(dir, ["checkout", "-qb", "feature"]);
      await writeFile(join(dir, "src-pr.ts"), "line1-pr\nline2\nline3\n");
      git(dir, ["commit", "-qam", "pr change"]);
      const p1 = git(dir, ["rev-parse", "HEAD"]);
      git(dir, ["checkout", "-q", "main"]);
      await writeFile(join(dir, "src-target.ts"), "target changed\n");
      git(dir, ["commit", "-qam", "target change"]);
      const targetTip = git(dir, ["rev-parse", "HEAD"]);
      git(dir, ["checkout", "-q", "feature"]);
      git(dir, ["merge", "--no-ff", "-m", "merge main", "main"]);
      const head = git(dir, ["rev-parse", "HEAD"]);

      const marker = "<!-- jumi-review:acme/app#7 -->";
      const previousBody = `${marker}\n### Jumi review\n\nReviewed commit: \`${p1}\`\n\nAll good.\n\n<!-- jumi-check: success -->`;
      const statuses: Array<{ state: string; description?: string }> = [];
      const bodies: string[] = [];
      const api = makeReviewApi({
        getRepo: async () => ({
          name: "app",
          full_name: "acme/app",
          html_url: "https://gitea.example/acme/app",
          clone_url: "https://gitea.example/acme/app.git",
          default_branch: "main",
          owner: { login: "acme" },
          private: false,
        }),
        getPR: async () => ({
          number: 7,
          title: "Change",
          body: "body",
          state: "open",
          html_url: "https://gitea.example/acme/app/pulls/7",
          user: { login: "alice" },
          head: {
            ref: "feature",
            sha: head,
            repo: { full_name: "acme/app", clone_url: "https://gitea.example/acme/app.git" },
          },
          base: { ref: "main", sha: targetTip },
          merged: false,
          created_at: "2026-05-23T00:00:00Z",
          updated_at: "2026-05-23T00:00:00Z",
        }),
        getPRFiles: async () => [
          {
            filename: "src-pr.ts",
            status: "modified",
            additions: 1,
            deletions: 1,
            changes: 2,
            patch: "@@ -1 +1 @@\n-line1\n+line1-pr",
          },
        ],
        listIssueComments: async () => [
          {
            id: 50,
            body: previousBody,
            user: { login: "jumi" },
            created_at: "2026-05-23T00:00:00Z",
            updated_at: "2026-05-23T00:00:01Z",
          },
        ],
        listPullReviews: async () => [],
        listPullReviewComments: async () => [],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
        listCheckRuns: async () => [],
        listActionJobs: async () => [],
        getRepoFile: async () => ({ found: false }),
        createCommitStatus: async (_o, _r, _s, status) => {
          statuses.push(status);
          return status;
        },
        createPullReview: async (_o, _r, _n, review) => {
          bodies.push((review as { body?: string }).body ?? "");
          return { id: bodies.length };
        },
        createIssueComment: async (_o, _r, _n, body) => {
          bodies.push(body);
          return { id: bodies.length, body } as never;
        },
      });
      let sessions = 0;
      const result = await runPiReviewJob({
        owner: "acme",
        repo: "app",
        prNumber: 7,
        headSha: head,
        config: {
          workdir: dir,
          home: dir,
          giteaUrl: "https://gitea.example",
          giteaToken: "t",
          botUsername: "jumi",
        },
        api: api as never,
        deployment: deployment(join(dir, "..", "missing-catalog.json")),
        persist: async () => undefined,
        seams: {
          sandboxAvailable: true,
          workdirForReview: dir,
          sessionDepsFor: async () => {
            sessions += 1;
            return makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success" } }], []);
          },
        },
      });
      expect(sessions).toBe(0);
      expect(result.status).toBe("posted");
      expect(bodies.join("\n").toLowerCase()).toContain("carried");
      expect(statuses.at(-1)?.state).toBe("success");
    });
  });
});
