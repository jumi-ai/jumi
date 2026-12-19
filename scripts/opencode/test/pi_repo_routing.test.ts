import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { CI_ABSENT_NOTE, CI_LOOKUP_MAX_ATTEMPTS, encodeCiLookupMarker } from "../src/ci.ts";
import { makeIssueApi, makeReviewApi } from "../src/forge_fake.ts";
import { INDEPENDENT_REVIEW_FALLBACK_LINE } from "../src/independent_review_fallback.ts";
import { type PiJobSeams, runPiReviewJob, runPiWorkerJob } from "../src/pi_jobs.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import type { IssueApi, ReviewApi } from "../src/ports.ts";
import { MemoryProvenanceStore } from "../src/provenance.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { processEngineTick } from "../src/server.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeConfig, makeFile, makeIssueJob, makeJob, makeWorkerConfig } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs } from "./harness/temp.ts";

const ZEN = "https://opencode.ai/zen/v1";
const FIRST = "route-a";
const SECOND = "route-b";

function catalog(): PiProfileCatalog {
  return {
    [FIRST]: {
      provider: "alpha",
      model: "m1",
      endpoint: ZEN,
      fundingPool: "pool-a",
      payer: "payer-a",
      credentialRef: "env:A",
      scopes: ["public", "private"],
    },
    [SECOND]: {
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

function deployment(enabled: boolean, allowlist: readonly string[] = [FIRST, SECOND]) {
  return {
    mode: "pi" as const,
    catalog: catalog(),
    allowlist: [...allowlist],
    ...(enabled ? { writerReviewRouting: true as const } : {}),
  };
}

type ScriptStep =
  | { tool: string; args: Record<string, unknown> }
  | { text: string }
  | { providerError: { status?: number; errorMessage: string } };

async function makeLoopback(steps: ScriptStep[]) {
  const queue = [...steps];
  let sticky: { status?: number; errorMessage: string } | null = null;
  const api = {
    streamSimple(model: never, _context: never) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const next: ScriptStep | { text: string } =
          queue.shift() ?? (sticky ? { providerError: sticky } : { text: "done" });
        if ("providerError" in next) {
          const spec = next.providerError;
          sticky = spec;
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
      return (this as unknown as { streamSimple: (m: never, c: never) => never }).streamSimple(model, context);
    },
  };
  const provider = createProvider({
    id: "jumi-pi-repo-routing-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback-1",
        api: "openai-completions",
        provider: "jumi-pi-repo-routing-loopback",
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
  const model = runtime.getModel("jumi-pi-repo-routing-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

let restoreUnsandboxed: (() => void) | undefined;
afterEach(() => {
  restoreUnsandboxed?.();
  restoreUnsandboxed = undefined;
});

type SettingsFiles = {
  /** Owner file at `<owner>/jumi-config` (`.jumi.yml`). */
  owner?: string;
  /** Repository default-branch `.jumi.yml`. */
  repo?: string;
  /** Optional per-ref repository content (head-only changes etc). */
  repoByRef?: Record<string, string | undefined>;
};

function repoFileApi(files: SettingsFiles) {
  return async (_owner: string, repo: string, path: string, ref: string) => {
    if (path !== ".jumi.yml") return { found: false as const };
    if (repo === "jumi-config" || repo === ".jumi") {
      return files.owner !== undefined ? { found: true as const, content: files.owner } : { found: false as const };
    }
    const content = files.repoByRef?.[ref] ?? (ref === "main" ? files.repo : undefined);
    return content !== undefined ? { found: true as const, content } : { found: false as const };
  };
}

function repoInfo() {
  return {
    name: "r",
    full_name: "o/r",
    html_url: "https://example/o/r",
    clone_url: "https://example/o/r.git",
    default_branch: "main",
    owner: { login: "o" },
    private: false,
  };
}

function reviewApi(files: SettingsFiles, overrides: Partial<ReviewApi> = {}) {
  return makeReviewApi({
    getRepo: async () => repoInfo(),
    getRepoFile: repoFileApi(files) as never,
    getPR: async () => ({
      number: 7,
      title: "t",
      body: "b",
      state: "open",
      html_url: "https://example/o/r/pulls/7",
      user: { login: "alice" },
      head: { ref: "feature", sha: "headsha", repo: { full_name: "o/r", clone_url: "https://example/o/r.git" } },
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

function workerApi(files: SettingsFiles, overrides: Partial<IssueApi> = {}) {
  return makeIssueApi({
    getRepo: async () => repoInfo(),
    getRepoFile: repoFileApi(files) as never,
    getPR: async () => ({
      number: 19,
      title: "t",
      body: "b",
      state: "open",
      html_url: "https://example/o/r/pulls/19",
      user: { login: "alice" },
      head: { ref: "feature", sha: "abc123", repo: { full_name: "o/r", clone_url: "https://example/o/r.git" } },
      base: { ref: "main", sha: "main" },
      merged: false,
      created_at: "",
      updated_at: "",
    }),
    listIssueComments: async () => [
      { id: 101, body: "please fix the typo", user: { login: "alice" }, created_at: "", updated_at: "" },
    ],
    ...overrides,
  });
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

async function driveReviewTick(
  files: SettingsFiles,
  opts: {
    enabled: boolean;
    steps: ScriptStep[];
    seen: string[];
    api?: ReturnType<typeof reviewApi>;
    store?: MemoryReviewJobStore;
    workdir: string;
    provenance?: MemoryProvenanceStore;
    assumeNoCi?: boolean;
    allowlist?: readonly string[];
  }
) {
  const store = opts.store ?? new MemoryReviewJobStore();
  if (!opts.store) {
    const job = makeJob({ owner: "o", repo: "r", prNumber: 7, headSha: "headsha" });
    if (opts.assumeNoCi) {
      await store.enqueue(job);
      const row = store.rows[0];
      if (row) row.error = encodeCiLookupMarker(CI_LOOKUP_MAX_ATTEMPTS, Date.now());
    } else {
      await store.enqueue(job);
    }
  }
  const config = makeConfig({ workdir: opts.workdir, home: opts.workdir, harnessMode: "pi" });
  const api = opts.api ?? reviewApi(files, opts.assumeNoCi ? { listCommitStatuses: async () => [] } : {});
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
      piDeployment: deployment(opts.enabled, opts.allowlist),
      ...(opts.provenance ? { provenance: opts.provenance } : {}),
      piSeams: {
        sandboxAvailable: true,
        workdirForReview: join(opts.workdir, "checkout"),
        sessionDepsFor: async (route) => {
          opts.seen.push(route.name);
          const { runtime, model } = await makeLoopback(opts.steps);
          return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
        },
      } as PiJobSeams,
    },
    () => undefined
  );
  return { tick, store, api };
}

async function driveWorkerTick(
  files: SettingsFiles,
  opts: {
    enabled: boolean;
    steps: ScriptStep[];
    seen: string[];
    workdir: string;
    prevError?: string;
    api?: ReturnType<typeof workerApi>;
    job?: ReturnType<typeof makeIssueJob>;
    allowlist?: readonly string[];
  }
) {
  const store = new MemoryReviewJobStore();
  await store.enqueueIssue(opts.job ?? makeIssueJob({ owner: "o", repo: "r", issueNumber: 12 }));
  if (opts.prevError !== undefined) {
    const row = store.rows[0];
    if (row) row.error = opts.prevError;
  }
  const config = makeWorkerConfig({ workdir: opts.workdir, home: opts.workdir, harnessMode: "pi" });
  const api = opts.api ?? workerApi(files);
  const tick = await processWorkerTick(
    store,
    config,
    api as unknown as IssueApi,
    "worker-1",
    {
      implement: async () => {
        throw new Error("must not spawn legacy on pi");
      },
      followUp: async () => {
        throw new Error("must not spawn legacy on pi");
      },
      conflict: async () => {
        throw new Error("must not spawn legacy on pi");
      },
      piDeployment: deployment(opts.enabled, opts.allowlist),
      piSeams: {
        sandboxAvailable: true,
        workdirForWorker: join(opts.workdir, "work"),
        sessionDepsFor: async (route) => {
          opts.seen.push(route.name);
          const { runtime, model } = await makeLoopback(opts.steps);
          return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
        },
      } as PiJobSeams,
    },
    () => undefined
  );
  return { tick, store, api };
}

describe("pi repository allowed_runners production dispatch: review", () => {
  test("routing disabled and enabled both select only the allowed second route", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    for (const enabled of [false, true]) {
      await withTempDirs(["jumi-pi-repo-review-"], async (workdir) => {
        await Bun.write(join(workdir!, "checkout", "src", "demo.ts"), "old\n");
        const seen: string[] = [];
        const files: SettingsFiles = { repo: `allowed_runners: [${SECOND}]\n` };
        const { tick, api, store } = await driveReviewTick(files, {
          enabled,
          seen,
          workdir: workdir!,
          steps: [{ tool: "jumi_set_verdict", args: { state: "success" } }],
        });
        expect(tick).toBe("processed");
        expect(seen).toEqual([SECOND]);
        expect(api.callsTo("createPullReview").length).toBeGreaterThan(0);
        expect(store.rows[0]?.piProfile).toBe(SECOND);
        expect(store.rows[0]?.piPayer).toBe("payer-b");
      });
    }
  });

  test("quota, same-head provenance and no-CI retry never contact the excluded first route", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const files: SettingsFiles = { repo: `allowed_runners: [${SECOND}]\n` };
    // Quota on the only eligible route: no hop to the first (excluded) profile.
    await withTempDirs(["jumi-pi-repo-review-quota-"], async (workdir) => {
      await Bun.write(join(workdir!, "checkout", "src", "demo.ts"), "old\n");
      const seen: string[] = [];
      const { tick } = await driveReviewTick(files, {
        enabled: true,
        seen,
        workdir: workdir!,
        steps: [{ providerError: { status: 429, errorMessage: "GoUsageLimitError: Go limit reached" } }],
      });
      expect(tick).toBe("processed");
      expect(seen).toEqual([SECOND]);
    });
    // Same-head writer provenance prefers a non-writer family at selection,
    // but the excluded first profile is never chosen and same-family
    // fallback stays inside the narrowed chain.
    await withTempDirs(["jumi-pi-repo-review-prov-"], async (workdir) => {
      await Bun.write(join(workdir!, "checkout", "src", "demo.ts"), "old\n");
      const seen: string[] = [];
      const provenance = new MemoryProvenanceStore();
      await seedKnown(provenance, "headsha", "beta", "m2");
      const { tick, store } = await driveReviewTick(files, {
        enabled: true,
        seen,
        workdir: workdir!,
        provenance,
        steps: [{ tool: "jumi_set_verdict", args: { state: "success" } }],
      });
      expect(tick).toBe("processed");
      expect(seen).toEqual([SECOND]);
      expect((store.rows[0]?.resultMarkdown ?? "").includes(INDEPENDENT_REVIEW_FALLBACK_LINE)).toBe(true);
    });
    // No-CI review runs under the same narrowed policy.
    await withTempDirs(["jumi-pi-repo-review-noci-"], async (workdir) => {
      await Bun.write(join(workdir!, "checkout", "src", "demo.ts"), "old\n");
      const seen: string[] = [];
      const { tick, store } = await driveReviewTick(files, {
        enabled: true,
        seen,
        workdir: workdir!,
        assumeNoCi: true,
        steps: [{ tool: "jumi_set_verdict", args: { state: "success" } }],
      });
      expect(tick).toBe("processed");
      expect(seen).toEqual([SECOND]);
      expect((store.rows[0]?.resultMarkdown ?? "").includes(CI_ABSENT_NOTE)).toBe(true);
    });
  });

  test("inherited, replaced, absent and head-only settings behave as default-branch policy", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const cases: Array<{ name: string; files: SettingsFiles; seen: string[] }> = [
      {
        name: "owner inherited restriction",
        files: { owner: `allowed_runners: [${SECOND}]\n` },
        seen: [SECOND],
      },
      {
        name: "repository replaces owner restriction",
        files: { owner: `allowed_runners: [${SECOND}]\n`, repo: `allowed_runners: [${FIRST}]\n` },
        seen: [FIRST],
      },
      {
        name: "absent restriction keeps deployment order",
        files: {},
        seen: [FIRST],
      },
      {
        name: "legacy-only name mixed with a profile grants only that profile",
        files: { repo: `allowed_runners: [primary, ${SECOND}]\n` },
        seen: [SECOND],
      },
      {
        name: "head-only restriction cannot narrow this run",
        files: { repoByRef: { headsha: `allowed_runners: [${SECOND}]\n` } },
        seen: [FIRST],
      },
      {
        name: "head-only widening cannot authorize the first route",
        files: {
          repo: `allowed_runners: [${SECOND}]\n`,
          repoByRef: { headsha: `allowed_runners: [${FIRST}, ${SECOND}]\n` },
        },
        seen: [SECOND],
      },
    ];
    for (const entry of cases) {
      await withTempDirs(["jumi-pi-repo-case-"], async (workdir) => {
        await Bun.write(join(workdir!, "checkout", "src", "demo.ts"), "old\n");
        const seen: string[] = [];
        const { tick } = await driveReviewTick(entry.files, {
          enabled: false,
          seen,
          workdir: workdir!,
          steps: [{ tool: "jumi_set_verdict", args: { state: "success" } }],
        });
        expect(tick).toBe("processed");
        expect({ name: entry.name, seen }).toEqual({ name: entry.name, seen: entry.seen });
      });
    }
  });

  test("malformed and legacy-only allow-lists fail closed with a failure status and no provider call", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    for (const [repo, expected] of [
      ["allowed_runners: [route-b, '']\n", ".jumi.yml is invalid"],
      ["allowed_runners: [primary, fallback]\n", "repository settings left no eligible runner"],
    ] as const) {
      await withTempDirs(["jumi-pi-repo-deny-"], async (workdir) => {
        await Bun.write(join(workdir!, "checkout", "src", "demo.ts"), "old\n");
        const seen: string[] = [];
        const api = reviewApi({ repo });
        const { tick, store } = await driveReviewTick(
          { repo },
          {
            enabled: true,
            seen,
            workdir: workdir!,
            api,
            steps: [{ tool: "jumi_set_verdict", args: { state: "success" } }],
          }
        );
        expect(tick).toBe("processed");
        expect(seen).toEqual([]);
        expect(api.callsTo("createPullReview")).toHaveLength(0);
        const status = api.callsTo("createCommitStatus").at(-1)?.args[3] as
          | { state?: string; description?: string }
          | undefined;
        expect(status?.state).toBe("failure");
        expect(status?.description ?? "").toContain(expected);
        expect(store.rows[0]?.state).toBe("skipped");
      });
    }
  });

  test("empty deployment allowlist still publishes the settings denial and contacts no provider", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    for (const [repo, expected] of [
      ["allowed_runners: 42\n", ".jumi.yml is invalid"],
      [`allowed_runners: [${FIRST}]\n`, "repository settings left no eligible runner"],
    ] as const) {
      await withTempDirs(["jumi-pi-repo-empty-deny-"], async (workdir) => {
        await Bun.write(join(workdir!, "checkout", "src", "demo.ts"), "old\n");
        const seen: string[] = [];
        const api = reviewApi({ repo });
        const { tick, store } = await driveReviewTick(
          { repo },
          {
            enabled: true,
            allowlist: [],
            seen,
            workdir: workdir!,
            api,
            steps: [{ tool: "jumi_set_verdict", args: { state: "success" } }],
          }
        );
        expect(tick).toBe("processed");
        expect(seen).toEqual([]);
        const status = api.callsTo("createCommitStatus").at(-1)?.args[3] as
          | { state?: string; description?: string }
          | undefined;
        expect(status?.state).toBe("failure");
        expect(status?.description ?? "").toContain(expected);
        expect(store.rows[0]?.state).toBe("skipped");
      });
    }
    // Missing settings with an empty deployment allowlist stay silent: no
    // failure status is published for a restriction that does not exist.
    await withTempDirs(["jumi-pi-repo-empty-silent-"], async (workdir) => {
      await Bun.write(join(workdir!, "checkout", "src", "demo.ts"), "old\n");
      const seen: string[] = [];
      const api = reviewApi({});
      const { tick } = await driveReviewTick(
        {},
        {
          enabled: false,
          allowlist: [],
          seen,
          workdir: workdir!,
          api,
          steps: [{ tool: "jumi_set_verdict", args: { state: "success" } }],
        }
      );
      expect(tick).toBe("processed");
      expect(seen).toEqual([]);
      const failures = api
        .callsTo("createCommitStatus")
        .filter((call) => (call.args[3] as { state?: string } | undefined)?.state === "failure");
      expect(failures).toHaveLength(0);
    });
  });

  test("settings denial status publish failure propagates instead of settling skipped silently", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-repo-deny-publish-"], async (workdir) => {
      const seen: string[] = [];
      const persisted: string[] = [];
      const api = reviewApi(
        { repo: "allowed_runners: 42\n" },
        {
          createCommitStatus: async () => {
            throw new Error("forge 5xx");
          },
        }
      );
      await expect(
        runPiReviewJob({
          owner: "o",
          repo: "r",
          prNumber: 7,
          headSha: "headsha",
          config: {
            workdir: workdir!,
            home: workdir!,
            giteaUrl: "https://example",
            giteaToken: "t",
            botUsername: "jumi",
          },
          api: api as unknown as ReviewApi,
          deployment: deployment(true),
          persist: async (result) => {
            if (result.kind === "skip") persisted.push(result.reason);
          },
          seams: {
            sandboxAvailable: true,
            sessionDepsFor: async (route) => {
              seen.push(route.name);
              const { runtime, model } = await makeLoopback([]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
            },
          } as PiJobSeams,
        })
      ).rejects.toThrow("forge 5xx");
      expect(seen).toEqual([]);
      expect(persisted.some((reason) => reason.includes(".jumi.yml is invalid"))).toBe(true);
    });
  });

  test("unreadable repository settings fail open while owner denial still denies first", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    // Unreadable repository file (owner repo 404): ordinary deployment chain runs.
    await withTempDirs(["jumi-pi-repo-unreadable-"], async (workdir) => {
      await Bun.write(join(workdir!, "checkout", "src", "demo.ts"), "old\n");
      const seen: string[] = [];
      const api = makeReviewApi({
        getRepo: async () => repoInfo(),
        getRepoFile: async (_owner: string, repo: string, path: string) => {
          if (path !== ".jumi.yml") return { found: false as const };
          if (repo === "jumi-config" || repo === ".jumi") return { found: false as const };
          throw new Error("GitHub API → 500");
        },
        getPR: async () => ({
          number: 7,
          title: "t",
          body: "b",
          state: "open",
          html_url: "https://example/o/r/pulls/7",
          user: { login: "alice" },
          head: { ref: "feature", sha: "headsha", repo: { full_name: "o/r", clone_url: "https://example/o/r.git" } },
          base: { ref: "main", sha: "basesha" },
          merged: false,
          created_at: "",
          updated_at: "",
        }),
        getPRFiles: async () => [makeFile()],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
      });
      const { tick } = await driveReviewTick(
        {},
        {
          enabled: false,
          seen,
          workdir: workdir!,
          api,
          steps: [{ tool: "jumi_set_verdict", args: { state: "success" } }],
        }
      );
      expect(tick).toBe("processed");
      expect(seen).toEqual([FIRST]);
    });
    // Invalid owner file still stops before any model through the existing
    // fail-closed path (the tick's repository mode gate reads it as off).
    await withTempDirs(["jumi-pi-owner-denied-"], async (workdir) => {
      await Bun.write(join(workdir!, "checkout", "src", "demo.ts"), "old\n");
      const seen: string[] = [];
      const api = reviewApi({ owner: "nope: 1\n" });
      const { tick, store } = await driveReviewTick(
        { owner: "nope: 1\n" },
        {
          enabled: false,
          seen,
          workdir: workdir!,
          api,
          steps: [{ tool: "jumi_set_verdict", args: { state: "success" } }],
        }
      );
      expect(tick).toBe("processed");
      expect(seen).toEqual([]);
      expect(store.rows[0]?.state).toBe("skipped");
      expect(api.callsTo("createCommitStatus")).toHaveLength(0);
    });
  });
});

describe("pi repository allowed_runners production dispatch: worker", () => {
  test("implement routing disabled and enabled both select only the allowed second route", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    for (const enabled of [false, true]) {
      await withTempDirs(["jumi-pi-repo-worker-"], async (workdir) => {
        const seen: string[] = [];
        const files: SettingsFiles = { repo: `allowed_runners: [${SECOND}]\n` };
        const { tick, store, api } = await driveWorkerTick(files, {
          enabled,
          seen,
          workdir: workdir!,
          steps: [{ tool: "jumi_no_changes", args: { reason: "done" } }],
        });
        expect(tick).toBe("processed");
        expect(seen).toEqual([SECOND]);
        expect(api.callsTo("createPullRequest")).toHaveLength(0);
        expect(store.rows[0]?.state).toBe("skipped");
      });
    }
  });

  test("quota and retry rotation never contact the excluded first route", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const files: SettingsFiles = { repo: `allowed_runners: [${SECOND}]\n` };
    await withTempDirs(["jumi-pi-repo-worker-quota-"], async (workdir) => {
      const seen: string[] = [];
      const { tick } = await driveWorkerTick(files, {
        enabled: true,
        seen,
        workdir: workdir!,
        steps: [{ providerError: { status: 429, errorMessage: "GoUsageLimitError: Go limit reached" } }],
      });
      expect(tick).toBe("processed");
      expect(seen).toEqual([SECOND]);
    });
    await withTempDirs(["jumi-pi-repo-worker-retry-"], async (workdir) => {
      const seen: string[] = [];
      const { tick } = await driveWorkerTick(files, {
        enabled: true,
        seen,
        workdir: workdir!,
        prevError: "pi:route-b failed",
        steps: [{ tool: "jumi_no_changes", args: { reason: "done" } }],
      });
      expect(tick).toBe("processed");
      expect(seen).toEqual([SECOND]);
    });
  });

  test("sticky writer preference cannot authorize the excluded first route for a follow-up", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-repo-followup-"], async (workdir) => {
      const work = join(workdir!, "work");
      const files: SettingsFiles = { repo: `allowed_runners: [${SECOND}]\n` };
      const seen: string[] = [];
      const api = workerApi(files);
      const provenance = new MemoryProvenanceStore();
      await seedKnown(provenance, "abc123", "alpha", "m1");
      await runPiWorkerJob({
        kind: "follow-up",
        owner: "o",
        repo: "r",
        issueNumber: 1,
        prNumber: 19,
        headSha: "abc123",
        trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix the typo" },
        config: { workdir: work, home: work, giteaUrl: "https://example", giteaToken: "t", botUsername: "jumi" },
        api: api as never,
        deployment: deployment(true),
        provenance,
        provenanceJob: { jobId: 200, jobKey: "k200", delivery: "d", kind: "follow-up", forge: "gitea", issueNumber: 1 },
        save: async () => undefined,
        seams: {
          sandboxAvailable: true,
          workdirForWorker: work,
          sessionDepsFor: async (route) => {
            seen.push(route.name);
            const { runtime, model } = await makeLoopback([{ tool: "jumi_no_changes", args: { reason: "done" } }]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        } as PiJobSeams,
      });
      expect(seen).toEqual([SECOND]);
    });
  });

  test("malformed and legacy-only allow-lists fail closed with one worker note and no provider call", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    for (const [repo, expected] of [
      ["allowed_runners: 42\n", ".jumi.yml is invalid"],
      ["allowed_runners: [primary]\n", "repository settings left no eligible runner"],
    ] as const) {
      await withTempDirs(["jumi-pi-repo-worker-deny-"], async (workdir) => {
        const seen: string[] = [];
        const api = workerApi({ repo });
        const { tick, store } = await driveWorkerTick(
          { repo },
          {
            enabled: true,
            seen,
            workdir: workdir!,
            api,
            steps: [{ tool: "jumi_no_changes", args: { reason: "done" } }],
          }
        );
        expect(tick).toBe("processed");
        expect(seen).toEqual([]);
        expect(api.callsTo("createPullRequest")).toHaveLength(0);
        const notes = api.callsTo("createIssueComment").filter((call) => String(call.args[3] ?? "").includes(expected));
        expect(notes.length).toBeGreaterThan(0);
        // An implement job has no PR: the note lands on the issue it started on.
        for (const note of notes) expect(note.args[2]).toBe(12);
        expect(store.rows[0]?.state).toBe("skipped");
      });
    }
    // A follow-up starts on its PR, so the denial note lands on the PR, not the
    // linked working issue.
    await withTempDirs(["jumi-pi-repo-followup-deny-"], async (workdir) => {
      const work = join(workdir!, "work");
      const api = workerApi({ repo: "allowed_runners: [primary]\n" });
      const seen: string[] = [];
      const result = await runPiWorkerJob({
        kind: "follow-up",
        owner: "o",
        repo: "r",
        issueNumber: 1,
        prNumber: 19,
        headSha: "abc123",
        trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix the typo" },
        config: { workdir: work, home: work, giteaUrl: "https://example", giteaToken: "t", botUsername: "jumi" },
        api: api as never,
        deployment: deployment(true),
        save: async () => undefined,
        seams: {
          sandboxAvailable: true,
          workdirForWorker: work,
          sessionDepsFor: async (route) => {
            seen.push(route.name);
            const { runtime, model } = await makeLoopback([]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        } as PiJobSeams,
      });
      expect(result.status).toBe("skipped");
      if (result.status === "skipped") {
        expect(result.reason).toContain("repository settings left no eligible runner");
      }
      expect(seen).toEqual([]);
      const notes = api
        .callsTo("createIssueComment")
        .filter((call) => String(call.args[3] ?? "").includes("repository settings left no eligible runner"));
      expect(notes.length).toBeGreaterThan(0);
      for (const note of notes) expect(note.args[2]).toBe(19);
    });
  });

  test("empty deployment allowlist still publishes the settings denial note and contacts no provider", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    for (const [repo, expected] of [
      ["allowed_runners: 42\n", ".jumi.yml is invalid"],
      [`allowed_runners: [${FIRST}]\n`, "repository settings left no eligible runner"],
    ] as const) {
      await withTempDirs(["jumi-pi-repo-worker-empty-deny-"], async (workdir) => {
        const seen: string[] = [];
        const api = workerApi({ repo });
        const { tick, store } = await driveWorkerTick(
          { repo },
          {
            enabled: true,
            allowlist: [],
            seen,
            workdir: workdir!,
            api,
            steps: [{ tool: "jumi_no_changes", args: { reason: "done" } }],
          }
        );
        expect(tick).toBe("processed");
        expect(seen).toEqual([]);
        expect(api.callsTo("createPullRequest")).toHaveLength(0);
        const notes = api.callsTo("createIssueComment").filter((call) => String(call.args[3] ?? "").includes(expected));
        expect(notes.length).toBeGreaterThan(0);
        for (const note of notes) expect(note.args[2]).toBe(12);
        expect(store.rows[0]?.state).toBe("skipped");
      });
    }
    // Missing settings with an empty deployment allowlist stay silent: no
    // denial note is published for a restriction that does not exist.
    await withTempDirs(["jumi-pi-repo-worker-empty-silent-"], async (workdir) => {
      const seen: string[] = [];
      const api = workerApi({});
      const { tick } = await driveWorkerTick(
        {},
        {
          enabled: false,
          allowlist: [],
          seen,
          workdir: workdir!,
          api,
          steps: [{ tool: "jumi_no_changes", args: { reason: "done" } }],
        }
      );
      expect(tick).toBe("processed");
      expect(seen).toEqual([]);
      const notes = api
        .callsTo("createIssueComment")
        .filter(
          (call) =>
            String(call.args[3] ?? "").includes(".jumi.yml is invalid") ||
            String(call.args[3] ?? "").includes("repository settings left no eligible runner")
        );
      expect(notes).toHaveLength(0);
    });
  });

  test("worker settings denial note failure propagates instead of settling skipped silently", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-repo-worker-deny-publish-"], async (workdir) => {
      const work = join(workdir!, "work");
      const seen: string[] = [];
      const api = workerApi(
        { repo: "allowed_runners: [primary]\n" },
        {
          createIssueComment: async () => {
            throw new Error("forge 5xx");
          },
        }
      );
      await expect(
        runPiWorkerJob({
          kind: "follow-up",
          owner: "o",
          repo: "r",
          issueNumber: 1,
          prNumber: 19,
          headSha: "abc123",
          trigger: { event: "comment", commentId: 101, sender: "alice", body: "please fix the typo" },
          config: { workdir: work, home: work, giteaUrl: "https://example", giteaToken: "t", botUsername: "jumi" },
          api: api as never,
          deployment: deployment(true),
          save: async () => undefined,
          seams: {
            sandboxAvailable: true,
            workdirForWorker: work,
            sessionDepsFor: async (route) => {
              seen.push(route.name);
              const { runtime, model } = await makeLoopback([]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
            },
          } as PiJobSeams,
        })
      ).rejects.toThrow("forge 5xx");
      expect(seen).toEqual([]);
    });
  });

  test("conflict jobs fail closed on an empty repository allow-list without a merge or model", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-repo-conflict-"], async (workdir) => {
      const work = join(workdir!, "work");
      const files: SettingsFiles = { repo: "allowed_runners: [primary]\n" };
      const seen: string[] = [];
      const api = workerApi(files);
      const result = await runPiWorkerJob({
        kind: "conflict",
        owner: "o",
        repo: "r",
        issueNumber: 1,
        prNumber: 19,
        headSha: "abc123",
        title: "t",
        body: "b",
        config: { workdir: work, home: work, giteaUrl: "https://example", giteaToken: "t", botUsername: "jumi" },
        api: api as never,
        deployment: deployment(true),
        save: async () => undefined,
        seams: {
          sandboxAvailable: true,
          workdirForWorker: work,
          sessionDepsFor: async (route) => {
            seen.push(route.name);
            const { runtime, model } = await makeLoopback([]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        } as PiJobSeams,
      });
      expect(result.status).toBe("skipped");
      if (result.status === "skipped") {
        expect(result.reason).toContain("repository settings left no eligible runner");
      }
      expect(seen).toEqual([]);
      const notes = api
        .callsTo("createIssueComment")
        .filter((call) => String(call.args[3] ?? "").includes("repository settings left no eligible runner"));
      expect(notes.length).toBeGreaterThan(0);
      // The conflict job started on PR #19, so the denial note lands there.
      for (const note of notes) expect(note.args[2]).toBe(19);
    });
  });
});
