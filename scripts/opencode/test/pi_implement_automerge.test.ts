import { afterEach, describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { AUTOMERGE_REFUSED_MARKER } from "../src/automerge.ts";
import { JUMI_REVIEW_CONTEXT } from "../src/ci.ts";
import { makeIssueApi } from "../src/forge_fake.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../src/pi_opencode_go.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import type { IssueApi } from "../src/ports.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { shouldEnqueueStrictRefreshForPR } from "../src/strict_refresh.ts";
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
        const msg = {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: `call-${Date.now()}-${Math.random()}`,
              name: (next as { tool: string }).tool,
              arguments: (next as { tool: string; args: Record<string, unknown> }).args,
            },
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
    id: "jumi-pi-automerge-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-automerge-loopback",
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
  const model = runtime.getModel("jumi-pi-automerge-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

function loopbackSeams(steps: ScriptStep[]): PiJobSeams {
  return {
    sandboxAvailable: true,
    sessionDepsFor: async (_route, _sessionId) => {
      const { runtime, model } = await makeLoopback(steps);
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
    },
  };
}

let restoreUnsandboxed: (() => void) | undefined;
afterEach(() => {
  restoreUnsandboxed?.();
  restoreUnsandboxed = undefined;
});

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
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "init"]);
  git(seed, ["branch", "-M", "main"]);
  git(process.cwd(), ["clone", "-q", "--bare", seed, bare]);
}

function implementSteps(): ScriptStep[] {
  return [
    { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
    { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
    { tool: "jumi_set_handoff", args: { notes: "edited app.txt" } },
  ];
}

type Preset = "gitea" | "github";

interface EligibleOpts {
  preset: Preset;
  barePath?: string;
  issueLabels?: string[];
  prLabels?: string[];
  prFiles?: Array<{ filename: string }>;
  branchProtection?: Record<string, unknown>;
  repoFileContent?: string | { found: false };
  scheduleImpl?: (owner: string, repo: string, prNumber: number, opts?: { mergeMethod?: string }) => Promise<void>;
}

interface EligibleApi {
  api: IssueApi;
  scheduled: Array<{ owner: string; repo: string; prNumber: number; mergeMethod?: string }>;
  notes: string[];
  addedLabels: string[];
  createdPrNumbers: number[];
}

function eligibleApi(opts: EligibleOpts): EligibleApi {
  const createdPulls: unknown[] = [];
  const branchSha = (branch: string): string | undefined => {
    if (!opts.barePath) return undefined;
    try {
      const proc = Bun.spawnSync(["git", "-C", opts.barePath, "rev-parse", "--verify", `refs/heads/${branch}`], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = proc.stdout.toString().trim();
      return proc.exitCode === 0 && out ? out : undefined;
    } catch {
      return undefined;
    }
  };
  const scheduled: EligibleApi["scheduled"] = [];
  const notes: string[] = [];
  const addedLabels: string[] = [];
  const createdPrNumbers: number[] = [];
  const prLabelState: string[] = [...(opts.prLabels ?? [])];
  const base = makeIssueApi({
    getRepo: async (owner: string, repo: string) => {
      if (owner === "kirmanak" && repo === "jumi-config") {
        return {
          name: "jumi-config",
          full_name: "kirmanak/jumi-config",
          html_url: "https://example.test/kirmanak/jumi-config",
          clone_url: "https://example.test/kirmanak/jumi-config.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
        };
      }
      if (opts.preset === "github") {
        return {
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://github.com/kirmanak/demo",
          clone_url: "https://github.com/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: false,
          allowAutoMerge: true,
          allowMergeCommit: true,
        };
      }
      return {
        name: "demo",
        full_name: "kirmanak/demo",
        html_url: "https://gitea.example/kirmanak/demo",
        clone_url: "https://gitea.example/kirmanak/demo.git",
        default_branch: "main",
        owner: { login: "kirmanak" },
        private: false,
        defaultMergeStyle: "merge",
      };
    },
    getIssue: async () =>
      ({
        number: 12,
        title: "Fix the thing",
        body: "Please implement this.",
        state: "open",
        html_url: "https://example.test/kirmanak/demo/issues/12",
        user: { login: "alice" },
        assignee: { login: "jumi" },
        assignees: [{ login: "jumi" }],
        updated_at: "2026-05-23T00:00:00Z",
        created_at: "2026-05-23T00:00:00Z",
        labels: [...(opts.issueLabels ?? (opts.preset === "github" ? ["jumi"] : []))],
      }) as never,
    getPR: async (_o: string, _r: string, n: number) =>
      ({
        number: n,
        title: "Fix the thing",
        body: "fix the app",
        state: "open",
        html_url: `https://example.test/kirmanak/demo/pulls/${n}`,
        user: { login: "alice" },
        head: {
          ref: "jumi/issue-12-fix-the-thing",
          sha: "headsha",
          repo: { full_name: "kirmanak/demo", clone_url: "https://example.test/kirmanak/demo.git" },
        },
        base: { ref: "main", sha: "basesha" },
        merged: false,
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
        labels: [...prLabelState],
      }) as never,
    createPullRequest: async (
      _o: string,
      _r: string,
      input: { title: string; body: string; head: string; base: string }
    ) => {
      const number = 11;
      createdPrNumbers.push(number);
      const created = {
        number,
        title: input.title,
        body: input.body,
        state: "open",
        html_url: `https://example.test/kirmanak/demo/pulls/${number}`,
        user: { login: "jumi" },
        head: {
          ref: input.head,
          sha: branchSha(input.head) ?? "headsha",
          repo: { full_name: "kirmanak/demo", clone_url: "https://example.test/kirmanak/demo.git" },
        },
        base: { ref: input.base, sha: "basesha" },
        merged: false,
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
        labels: [...prLabelState],
      } as never;
      createdPulls.push(created);
      return created;
    },
  });
  const anyApi = base as unknown as Record<string, unknown>;
  anyApi["getRepoFile"] = async () => {
    if (opts.repoFileContent !== undefined && typeof opts.repoFileContent !== "string") return opts.repoFileContent;
    return { found: true, content: opts.repoFileContent ?? "automerge: true\n" };
  };
  anyApi["getBranchHeadSha"] = async (_o: string, _r: string, branch: string) => {
    const sha = branchSha(branch);
    if (!sha) throw new Error(`GitHub API GET /repos/kirmanak/demo/branches/${branch} → 404: Not Found`);
    return sha;
  };
  anyApi["listPulls"] = async () => [...createdPulls];
  anyApi["getPRFiles"] = async () => opts.prFiles ?? [];
  anyApi["getBranch"] = async () =>
    opts.branchProtection ?? { protected: true, enableStatusCheck: true, requiredContexts: [JUMI_REVIEW_CONTEXT] };
  anyApi["scheduleAutoMerge"] = async (
    owner: string,
    repo: string,
    prNumber: number,
    scheduleOpts?: { mergeMethod?: string }
  ) => {
    if (opts.scheduleImpl) return opts.scheduleImpl(owner, repo, prNumber, scheduleOpts);
    scheduled.push({
      owner,
      repo,
      prNumber,
      ...(scheduleOpts?.mergeMethod ? { mergeMethod: scheduleOpts.mergeMethod } : {}),
    });
  };
  anyApi["cancelAutoMerge"] = async () => false;
  anyApi["findStickyIssueComment"] = async () => undefined;
  anyApi["createIssueComment"] = async (_o: string, _r: string, _n: number, body: string) => {
    notes.push(body);
    return { id: 55, body, user: { login: "jumi" }, created_at: "", updated_at: "" };
  };
  anyApi["updateIssueComment"] = async (_o: string, _r: string, id: number, body: string) => {
    notes.push(body);
    return { id, body, user: { login: "jumi" }, created_at: "", updated_at: "" };
  };
  anyApi["listIssueComments"] = async () => [];
  anyApi["listIssueTimeline"] = async () => [];
  anyApi["getCollaboratorPermission"] = async () => ({ permission: "write", role_name: "write" });
  anyApi["addIssueLabel"] = async (_o: string, _r: string, _n: number, label: string) => {
    addedLabels.push(label);
    if (!prLabelState.some((existing) => existing.toLowerCase() === label.toLowerCase())) prLabelState.push(label);
  };
  return { api: base as unknown as IssueApi, scheduled, notes, addedLabels, createdPrNumbers };
}

async function runImplementPublication(input: {
  preset: Preset;
  api: IssueApi;
  configOverrides?: Record<string, unknown>;
  home: string;
  work: string;
  bare: string;
  seed: string;
}) {
  await seedBare(input.bare, input.seed);
  const store = new MemoryReviewJobStore();
  await store.enqueueIssue(makeIssueJob());
  const config = makeWorkerConfig({
    workdir: input.work,
    home: input.home,
    harnessMode: "pi",
    forge: input.preset,
    ...(input.configOverrides ?? {}),
  });
  const tick = await processWorkerTick(
    store,
    config,
    input.api,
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
      piDeployment: piDeployment(),
      piSeams: {
        ...loopbackSeams(implementSteps()),
        prepareCheckout: async (workdir) => {
          await rm(workdir, { recursive: true, force: true });
          git(process.cwd(), ["clone", "-q", input.bare, workdir]);
          const branch = "jumi/issue-12-fix-the-thing";
          git(workdir, ["checkout", "-qb", branch, "origin/main"]);
          return { branch, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, cleanup: async () => undefined };
        },
      },
    },
    () => undefined
  );
  const row = await store.get(1);
  return { tick, row };
}

describe("pi implement arms auto-merge", () => {
  for (const preset of ["gitea", "github"] as const) {
    test(`eligible ${preset} PR schedules on the opened PR`, async () => {
      restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      await withTempDirs(
        ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
        async (home, work, bare, seed) => {
          const fake = eligibleApi({ preset, barePath: bare! });
          const { tick, row } = await runImplementPublication({
            preset,
            api: fake.api,
            home: home!,
            work: work!,
            bare: bare!,
            seed: seed!,
          });
          expect(tick).toBe("processed");
          expect(row?.state).toBe("succeeded");
          expect(fake.createdPrNumbers).toEqual([11]);
          expect(fake.scheduled).toHaveLength(1);
          expect(fake.scheduled[0]?.prNumber).toBe(11);
          expect(fake.scheduled[0]?.owner).toBe("kirmanak");
          expect(fake.scheduled[0]?.repo).toBe("demo");
          expect(fake.scheduled[0]?.mergeMethod).toBe(preset === "github" ? "MERGE" : "merge");
          expect(fake.notes.join("\n")).not.toContain(AUTOMERGE_REFUSED_MARKER);
        }
      );
    });
  }

  test("deployment opt-out still publishes but does not arm", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        const fake = eligibleApi({ preset: "gitea" });
        const { tick, row } = await runImplementPublication({
          preset: "gitea",
          api: fake.api,
          home: home!,
          work: work!,
          bare: bare!,
          seed: seed!,
          configOverrides: { automergeEnabled: false },
        });
        expect(tick).toBe("processed");
        expect(row?.state).toBe("succeeded");
        expect(fake.createdPrNumbers).toEqual([11]);
        expect(fake.scheduled).toHaveLength(0);
      }
    );
  });

  test("issue opt-out with a failing label copy still publishes with the verification note and no arm", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        const fake = eligibleApi({ preset: "gitea", issueLabels: ["no-automerge"], prLabels: [] });
        (fake.api as unknown as Record<string, unknown>)["addIssueLabel"] = async () => {
          throw new Error("Gitea API POST /repos/kirmanak/demo/issues/11/labels → 503: unavailable");
        };
        const { tick, row } = await runImplementPublication({
          preset: "gitea",
          api: fake.api,
          home: home!,
          work: work!,
          bare: bare!,
          seed: seed!,
        });
        expect(tick).toBe("processed");
        expect(row?.state).toBe("succeeded");
        expect(fake.createdPrNumbers).toEqual([11]);
        expect(fake.scheduled).toHaveLength(0);
        expect(fake.notes).toHaveLength(1);
        expect(fake.notes[0]).toContain("could not be verified");
        expect(fake.notes[0]).toContain("check the PR");
        expect(fake.notes[0]).not.toContain("jumi-automerge:refused");
      }
    );
  });

  test("inherited no-automerge still publishes but does not arm", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        const fake = eligibleApi({ preset: "gitea", issueLabels: ["no-automerge"], prLabels: ["no-automerge"] });
        const { tick, row } = await runImplementPublication({
          preset: "gitea",
          api: fake.api,
          home: home!,
          work: work!,
          bare: bare!,
          seed: seed!,
        });
        expect(tick).toBe("processed");
        expect(row?.state).toBe("succeeded");
        expect(fake.createdPrNumbers).toEqual([11]);
        expect(fake.scheduled).toHaveLength(0);
        expect(fake.addedLabels.map((label) => label.toLowerCase())).toContain("no-automerge");
      }
    );
  });

  test("PR touching .jumi.yml still publishes but does not arm", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        const fake = eligibleApi({ preset: "gitea", prFiles: [{ filename: ".jumi.yml" }] });
        const { tick, row } = await runImplementPublication({
          preset: "gitea",
          api: fake.api,
          home: home!,
          work: work!,
          bare: bare!,
          seed: seed!,
        });
        expect(tick).toBe("processed");
        expect(row?.state).toBe("succeeded");
        expect(fake.createdPrNumbers).toEqual([11]);
        expect(fake.scheduled).toHaveLength(0);
        expect(fake.notes.join("\n")).toContain(".jumi.yml");
      }
    );
  });

  test("ineligible target branch still publishes but does not arm", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        const fake = eligibleApi({
          preset: "gitea",
          branchProtection: { protected: true, enableStatusCheck: true, requiredContexts: ["ci/other"] },
        });
        const { tick, row } = await runImplementPublication({
          preset: "gitea",
          api: fake.api,
          home: home!,
          work: work!,
          bare: bare!,
          seed: seed!,
        });
        expect(tick).toBe("processed");
        expect(row?.state).toBe("succeeded");
        expect(fake.createdPrNumbers).toEqual([11]);
        expect(fake.scheduled).toHaveLength(0);
      }
    );
  });

  test("forge refusal preserves the PR and leaves the refused note", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        const fake = eligibleApi({
          preset: "gitea",
          scheduleImpl: async () => {
            throw new Error('Gitea API → 405: {"message":"User not allowed to merge PR"}');
          },
        });
        const { tick, row } = await runImplementPublication({
          preset: "gitea",
          api: fake.api,
          home: home!,
          work: work!,
          bare: bare!,
          seed: seed!,
        });
        expect(tick).toBe("processed");
        expect(row?.state).toBe("succeeded");
        expect(fake.createdPrNumbers).toEqual([11]);
        expect(fake.notes.join("\n")).toContain(AUTOMERGE_REFUSED_MARKER);
      }
    );
  });

  test("strict github handoff: armed PR stays refreshable after the base advances", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(
      ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
      async (home, work, bare, seed) => {
        const fake = eligibleApi({
          preset: "github",
          barePath: bare!,
          branchProtection: {
            protected: true,
            strict: true,
            enableStatusCheck: true,
            requiredContexts: [JUMI_REVIEW_CONTEXT],
          },
        });
        const { tick, row } = await runImplementPublication({
          preset: "github",
          api: fake.api,
          home: home!,
          work: work!,
          bare: bare!,
          seed: seed!,
        });
        expect(tick).toBe("processed");
        expect(row?.state).toBe("succeeded");
        expect(fake.scheduled).toHaveLength(1);
        const prNumber = fake.createdPrNumbers[0]!;
        const headSha = "headsha";
        const strictApi = {
          getBranch: async () => ({
            protected: true,
            strict: true,
            enableStatusCheck: true,
            requiredContexts: [JUMI_REVIEW_CONTEXT],
          }),
          listCommitStatuses: async (_o: string, _r: string, sha: string) =>
            sha === headSha ? [{ id: 1, context: JUMI_REVIEW_CONTEXT, status: "success", state: "success" }] : [],
          listCheckRuns: async () => [],
        };
        const pr = {
          number: prNumber,
          title: "Fix the thing",
          body: "fix the app",
          state: "open",
          html_url: `https://github.com/kirmanak/demo/pulls/${prNumber}`,
          user: { login: "jumi" },
          head: {
            ref: "jumi/issue-12-fix-the-thing",
            sha: headSha,
            repo: { full_name: "kirmanak/demo", clone_url: "https://github.com/kirmanak/demo.git" },
          },
          base: { ref: "main", sha: "new-base-tip" },
          merged: false,
          draft: false,
          created_at: "2026-05-23T00:00:00Z",
          updated_at: "2026-05-23T00:00:00Z",
          autoMergeEnabled: true,
          mergeableState: "behind",
        };
        const job = await shouldEnqueueStrictRefreshForPR({
          pr: pr as never,
          owner: "kirmanak",
          repo: "demo",
          defaultBranch: "main",
          cloneUrl: "https://github.com/kirmanak/demo.git",
          policy: { botUsername: "jumi" } as never,
          api: strictApi as never,
        });
        expect(job).not.toBeNull();
        expect(job?.mergeOnly).toBe(true);
        expect(job?.strictRefresh).toBe(true);
        expect(job?.prNumber).toBe(prNumber);
        expect(job?.headSha).toBe(headSha);
      }
    );
  });
});
