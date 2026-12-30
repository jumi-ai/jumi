import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { JUMI_REVIEW_CONTEXT } from "../src/ci.ts";
import { EngineFailedError } from "../src/engine.ts";
import { makeIssueApi } from "../src/forge_fake.ts";
import { encodeGithubRateLimitMarker, isGithubRateLimitWaitError } from "../src/github_rate_limit.ts";
import {
  type PiFirstPrContext,
  piFirstPrTaskFingerprint,
  publishPiFirstPrAfterCommit,
  resolvePiFirstPrClosingKeywordBeforeModel,
  resumePiFirstPrPublication,
} from "../src/pi_first_pr_recovery.ts";
import { MemoryPiFirstPrPublicationStore, type PiFirstPrRecord } from "../src/pi_first_pr_store.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../src/pi_opencode_go.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import type { IssueApi } from "../src/ports.ts";
import { MemoryProvenanceStore } from "../src/provenance.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeIssueJob, makeWorkerConfig } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs } from "./harness/temp.ts";

const GO_ENDPOINT = "https://opencode.ai/zen/go/v1";
const BRANCH = "jumi/issue-12-fix-the-thing";
const WORK_BRANCH = "work/issue-12-fix-the-thing";
const SHA_A = "a".repeat(40);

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

function piDeployment(skillPacksFile?: string) {
  return {
    mode: "pi" as const,
    catalog: goCatalog(),
    allowlist: ["pi-go-spark"],
    ...(skillPacksFile !== undefined ? { skillPacksFile } : {}),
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
    id: "jumi-pi-first-pr-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-first-pr-loopback",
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
  const model = runtime.getModel("jumi-pi-first-pr-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

function implementSteps(): ScriptStep[] {
  return [
    { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
    { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
    { tool: "jumi_set_handoff", args: { notes: "edited app.txt" } },
  ];
}

let restoreUnsandboxed: (() => void) | undefined;
afterEach(() => {
  restoreUnsandboxed?.();
  restoreUnsandboxed = undefined;
});

function git(cwd: string, args: string[], env?: Record<string, string>): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: (env ?? process.env) as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
  return proc.stdout.toString().trim();
}

function gitMaybe(cwd: string, args: string[]): string | undefined {
  try {
    return git(cwd, args) || undefined;
  } catch {
    return undefined;
  }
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

function rateLimitError(): Error {
  const err = new Error("GitHub API GET /repos/kirmanak/demo/contents/.jumi.yml → 403: API rate limit exceeded");
  (err as unknown as { githubRateLimit: unknown }).githubRateLimit = {
    status: 403,
    isRateLimit: true,
    remaining: "0",
    resetAtMs: Date.now() + 60_000,
    retryAfterMs: 1_000,
  };
  return err;
}

interface FakeState {
  issueLabels: string[];
  issueBody: string;
  issueState: string;
  blockers: Array<{ owner: string; repo: string; number: number; title: string; state: string }>;
  getIssueFailuresAfterPush: number;
  armConventionRateLimitBeforePush: boolean;
  conventionRateLimited: boolean;
  conventionConsumed: boolean;
  listPullsInvalidOnce: boolean;
  listPullsEmpty: boolean;
  createMode: "ok" | "lost" | "moveHead";
  pulls: Array<Record<string, unknown>>;
  failNextSaveMarkdown: boolean;
  gitShimLostAck: boolean;
  skillPacksFile?: string;
}

function defaultState(overrides?: Partial<FakeState>): FakeState {
  return {
    issueLabels: ["jumi"],
    issueBody: "Please implement this.",
    issueState: "open",
    blockers: [],
    getIssueFailuresAfterPush: 0,
    armConventionRateLimitBeforePush: false,
    conventionRateLimited: false,
    conventionConsumed: false,
    listPullsInvalidOnce: false,
    listPullsEmpty: false,
    createMode: "ok",
    pulls: [],
    failNextSaveMarkdown: false,
    gitShimLostAck: false,
    ...overrides,
  };
}

interface Harness {
  state: FakeState;
  store: MemoryReviewJobStore;
  api: IssueApi;
  modelCalls: () => number;
  checkoutCalls: () => number;
  createCalls: Array<{ title: string; body: string; head: string; base: string }>;
  scheduleCalls: number[];
  notes: string[];
  bareSha: (branch: string) => string | undefined;
  missingSkillPacksFile: string;
  moveBareBranch: (branch: string) => Promise<void>;
  pushCompetingBranch: (branch: string) => Promise<void>;
  deleteBareBranch: (branch: string) => void;
  tick: () => Promise<string>;
  releaseRow: () => void;
  reclaim: () => Promise<unknown>;
  row: () => Promise<Awaited<ReturnType<MemoryReviewJobStore["get"]>>>;
}

async function withHarness<T>(state: FakeState, run: (h: Harness) => Promise<T>): Promise<T> {
  restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
  return withTempDirs(
    [
      "jumi-pi-firstpr-home-",
      "jumi-pi-firstpr-work-",
      "jumi-pi-firstpr-bare-",
      "jumi-pi-firstpr-seed-",
      "jumi-pi-firstpr-bin-",
    ],
    async (home, work, bare, seed, bindir) => {
      await seedBare(bare!, seed!);
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(makeIssueJob());
      let modelCalls = 0;
      let checkoutCalls = 0;
      const createCalls: Harness["createCalls"] = [];
      const scheduleCalls: number[] = [];
      const notes: string[] = [];

      const bareSha = (branch: string): string | undefined =>
        gitMaybe(bare!, ["rev-parse", "--verify", `refs/heads/${branch}`]);

      let shimPath: string | undefined;
      if (state.gitShimLostAck) {
        const realGit = gitMaybe(process.cwd(), ["--version"]) ? (Bun.which("git") ?? "git") : "git";
        await writeFile(
          join(bindir!, "git"),
          `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "push" ]; then ${realGit} "$@" >/dev/null 2>&1; echo "fatal: transfer closed with outstanding refs still to send" >&2; exit 1; fi; done\nexec ${realGit} "$@"\n`,
          { mode: 0o755 }
        );
        shimPath = `${bindir}:${process.env.PATH ?? ""}`;
      }

      const defaultPr = (number: number) => ({
        number,
        title: "Fix the thing",
        body: "Fixes #12",
        state: "open",
        html_url: `https://github.com/kirmanak/demo/pull/${number}`,
        user: { login: "jumi" },
        head: {
          ref: BRANCH,
          sha: bareSha(BRANCH) ?? SHA_A,
          repo: { full_name: "kirmanak/demo", clone_url: "https://github.com/kirmanak/demo.git" },
        },
        base: { ref: "main", sha: "basesha" },
        merged: false,
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
        labels: [],
      });

      const base = makeIssueApi({
        getRepo: async (owner: string, repo: string) => {
          if (owner === "kirmanak" && repo === "jumi-config") {
            return {
              name: "jumi-config",
              full_name: "kirmanak/jumi-config",
              html_url: "https://github.com/kirmanak/jumi-config",
              clone_url: "https://github.com/kirmanak/jumi-config.git",
              default_branch: "main",
              owner: { login: "kirmanak" },
            };
          }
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
        },
        getIssue: async () =>
          ({
            number: 12,
            title: "Fix the thing",
            body: state.issueBody,
            state: state.issueState,
            html_url: "https://github.com/kirmanak/demo/issues/12",
            user: { login: "alice" },
            assignee: { login: "jumi" },
            assignees: [{ login: "jumi" }],
            updated_at: "2026-05-23T00:00:00Z",
            created_at: "2026-05-23T00:00:00Z",
            labels: [...state.issueLabels],
          }) as never,
        getPR: async (_o: string, _r: string, n: number) => {
          const found = state.pulls.find((pr) => pr.number === n);
          return (found ?? defaultPr(n)) as never;
        },
        createPullRequest: async (
          _o: string,
          _r: string,
          input: { title: string; body: string; head: string; base: string }
        ) => {
          createCalls.push(input);
          const number = 21;
          const pr: Record<string, unknown> = {
            number,
            title: input.title,
            body: input.body,
            state: "open",
            html_url: `https://github.com/kirmanak/demo/pull/${number}`,
            user: { login: "jumi" },
            head: {
              ref: input.head,
              sha: bareSha(input.head) ?? SHA_A,
              repo: { full_name: "kirmanak/demo", clone_url: "https://github.com/kirmanak/demo.git" },
            },
            base: { ref: input.base, sha: "basesha" },
            merged: false,
            created_at: "2026-05-23T00:00:00Z",
            updated_at: "2026-05-23T00:00:00Z",
            labels: [],
          };
          state.pulls.push(pr);
          if (state.createMode === "lost") {
            throw new Error("GitHub API POST /repos/kirmanak/demo/pulls → 502: Bad Gateway");
          }
          if (state.createMode === "moveHead") {
            await moveBareBranch(input.head);
            return { ...pr, head: { ...(pr.head as object), sha: bareSha(input.head) } } as never;
          }
          return pr as never;
        },
        listIssueDependencies: async (_o: string, _r: string, index: number) => {
          if (index === 12 && state.armConventionRateLimitBeforePush && !state.conventionConsumed) {
            state.conventionConsumed = true;
            state.conventionRateLimited = true;
          }
          return index === 12
            ? (state.blockers.map((b) => ({
                owner: b.owner,
                repo: b.repo,
                number: b.number,
                title: b.title,
                state: b.state,
                html_url: `https://github.com/${b.owner}/${b.repo}/issues/${b.number}`,
                body: "",
                assignee: null,
                updated_at: "2026-05-23T00:00:00Z",
                created_at: "2026-05-23T00:00:00Z",
              })) as never)
            : ([] as never);
        },
        listOpenPulls: async () => [] as never,
      });
      const anyApi = base as unknown as Record<string, unknown>;
      anyApi["getBranchHeadSha"] = async (_o: string, _r: string, branch: string) => {
        const sha = bareSha(branch);
        if (!sha) throw new Error(`GitHub API GET /repos/kirmanak/demo/branches/${branch} → 404: Not Found`);
        return sha;
      };
      anyApi["listPulls"] = async () => {
        if (state.listPullsEmpty) return [];
        if (state.listPullsInvalidOnce) {
          state.listPullsInvalidOnce = false;
          return [{ number: 55, state: "open", title: "broken", head: { ref: "other" } }];
        }
        return [...state.pulls];
      };
      anyApi["getRepoFile"] = async () => {
        if (state.conventionRateLimited) throw rateLimitError();
        return { found: true, content: "automerge: true\n" };
      };
      anyApi["getPRFiles"] = async () => [];
      anyApi["getBranch"] = async () => ({
        protected: true,
        enableStatusCheck: true,
        requiredContexts: [JUMI_REVIEW_CONTEXT],
      });
      anyApi["scheduleAutoMerge"] = async (_o: string, _r: string, prNumber: number) => {
        scheduleCalls.push(prNumber);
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
      anyApi["addIssueLabel"] = async () => undefined;

      // Fail the first recovery-stage issue read after the push lands: the
      // same interruption a worker loss right after push would leave, while
      // the push itself stays accepted on the bare remote.
      const originalGetIssue = (base as unknown as { getIssue: IssueApi["getIssue"] }).getIssue;
      (base as unknown as { getIssue: IssueApi["getIssue"] }).getIssue = (async (...args: unknown[]) => {
        if (state.getIssueFailuresAfterPush > 0 && bareSha(BRANCH)) {
          state.getIssueFailuresAfterPush -= 1;
          throw new Error("GitHub API GET /repos/kirmanak/demo/issues/12 → 500: boom");
        }
        return (originalGetIssue as (...a: unknown[]) => Promise<unknown>)(...args);
      }) as IssueApi["getIssue"];

      if (state.failNextSaveMarkdown) {
        const originalSave = store.saveResult.bind(store);
        let thrown = false;
        store.saveResult = (async (id: number, leasedBy: string, result: never) => {
          if (!thrown && (result as { kind?: string }).kind === "markdown") {
            thrown = true;
            throw new Error("ledger write failed");
          }
          return originalSave(id, leasedBy, result);
        }) as typeof store.saveResult;
      }

      const moveBareBranch = async (branch: string): Promise<void> => {
        const dir = await mkdtemp(join(tmpdir(), "jumi-pi-firstpr-move-"));
        try {
          git(process.cwd(), ["clone", "-q", bare!, dir]);
          git(dir, ["config", "user.email", "test@example.com"]);
          git(dir, ["config", "user.name", "test"]);
          git(dir, ["checkout", "-q", branch]);
          await writeFile(join(dir, "moved.txt"), "moved\n");
          git(dir, ["add", "-A"]);
          git(dir, ["commit", "-qm", "move head"]);
          git(dir, ["push", "-q", "origin", branch], { ...process.env, GIT_ALLOW_PROTOCOL: "file" });
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      };

      const seams: PiJobSeams = {
        sandboxAvailable: true,
        sessionDepsFor: async (_route, _sessionId) => {
          modelCalls += 1;
          const { runtime, model } = await makeLoopback(implementSteps());
          return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
        },
        prepareCheckout: async (workdir: string) => {
          checkoutCalls += 1;
          await rm(workdir, { recursive: true, force: true });
          git(process.cwd(), ["clone", "-q", bare!, workdir]);
          git(workdir, ["checkout", "-qb", BRANCH, "origin/main"]);
          return {
            branch: BRANCH,
            env: {
              ...process.env,
              GIT_ALLOW_PROTOCOL: "file",
              ...(shimPath ? { PATH: shimPath } : {}),
            },
            cleanup: async () => undefined,
          };
        },
      };

      const config = makeWorkerConfig({
        workdir: work!,
        home: home!,
        harnessMode: "pi",
        forge: "github",
      });

      const h: Harness = {
        state,
        store,
        api: base as unknown as IssueApi,
        modelCalls: () => modelCalls,
        checkoutCalls: () => checkoutCalls,
        createCalls,
        scheduleCalls,
        notes,
        bareSha,
        missingSkillPacksFile: join(work!, "missing-skill-packs.json"),
        moveBareBranch,
        pushCompetingBranch: async (branch: string) => {
          const dir = await mkdtemp(join(tmpdir(), "jumi-pi-firstpr-compete-"));
          try {
            git(process.cwd(), ["clone", "-q", bare!, dir]);
            git(dir, ["config", "user.email", "test@example.com"]);
            git(dir, ["config", "user.name", "test"]);
            git(dir, ["checkout", "-qB", branch, "origin/main"]);
            await writeFile(join(dir, "competing.txt"), "competing\n");
            git(dir, ["add", "-A"]);
            git(dir, ["commit", "-qm", "competing"]);
            git(dir, ["push", "-q", "origin", branch], { ...process.env, GIT_ALLOW_PROTOCOL: "file" });
          } finally {
            await rm(dir, { recursive: true, force: true });
          }
        },
        deleteBareBranch: (branch: string) => git(bare!, ["branch", "-D", branch]),
        tick: async () =>
          processWorkerTick(
            store,
            config,
            base as unknown as IssueApi,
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
              piDeployment: piDeployment(state.skillPacksFile),
              piSeams: seams,
            },
            () => undefined
          ),
        releaseRow: () => {
          for (const row of store.rows) row.leasedUntil = Date.now() - 1000;
        },
        reclaim: async () => store.reclaimExpired(10, new Date(), 60_000, ["implement"]),
        row: async () => store.get(1),
      };
      return run(h);
    }
  );
}

const firstPrKey = { forge: "github", owner: "kirmanak", repo: "demo", issueNumber: 12 };

describe("github pi first-pr resume after push", () => {
  test("rate-limited convention GET before push waits without model or push, then restart and duplicate wakes create exactly one linked PR", async () => {
    const state = defaultState({ armConventionRateLimitBeforePush: true });
    await withHarness(state, async (h) => {
      await h.tick();
      expect(h.bareSha(BRANCH)).toBeUndefined();
      expect(h.createCalls).toHaveLength(0);
      expect(h.modelCalls()).toBe(0);
      expect(h.checkoutCalls()).toBe(0);
      expect(await h.store.firstPrPublications.get(firstPrKey)).toBeUndefined();
      const waiting = await h.row();
      expect(waiting?.state).toBe("queued");
      expect(waiting?.error ?? "").toContain("github-rate-limit-wait");

      // The rate limit clears; a duplicate wake races the retry.
      state.conventionRateLimited = false;
      await h.store.enqueueIssue(makeIssueJob({ delivery: "delivery-duplicate" }));
      h.releaseRow();
      await Promise.all([h.tick(), h.tick()]);
      const pushedSha = h.bareSha(BRANCH);
      expect(pushedSha).toBeTruthy();
      const row = await h.row();
      expect(row?.state).toBe("succeeded");
      expect(h.modelCalls()).toBe(1);
      expect(h.checkoutCalls()).toBe(1);
      expect(h.createCalls).toHaveLength(1);
      expect(h.createCalls[0]?.head).toBe(BRANCH);
      expect(h.createCalls[0]?.base).toBe("main");
      expect(h.createCalls[0]?.body).toContain("Fixes #12");
      expect(h.scheduleCalls).toEqual([21]);
      const lookup = await h.store.provenance.lookupByHead("github", "kirmanak", "demo", pushedSha!);
      expect(lookup.status).toBe("known");
      expect(lookup.contributors.length).toBeGreaterThan(0);
      expect(row?.resultMarkdown ?? "").toContain("Fixes #12");
    });
  }, 30000);

  test("interruption immediately after push resumes publication without rerunning the model", async () => {
    const state = defaultState({ getIssueFailuresAfterPush: 1 });
    await withHarness(state, async (h) => {
      await h.tick();
      const pushedSha = h.bareSha(BRANCH);
      expect(h.createCalls).toHaveLength(0);
      expect(h.modelCalls()).toBe(1);
      h.releaseRow();
      await h.tick();
      const row = await h.row();
      expect(row?.state).toBe("succeeded");
      expect(h.modelCalls()).toBe(1);
      expect(h.createCalls).toHaveLength(1);
      expect(h.bareSha(BRANCH)).toBe(pushedSha);
      expect(h.scheduleCalls).toEqual([21]);
    });
  }, 30000);

  test("unreadable skill pack catalog still resumes an already pushed publication without starting a model session", async () => {
    const state = defaultState({ getIssueFailuresAfterPush: 1 });
    await withHarness(state, async (h) => {
      await h.tick();
      const pushedSha = h.bareSha(BRANCH);
      expect(pushedSha).toBeTruthy();
      expect(h.createCalls).toHaveLength(0);
      expect(h.modelCalls()).toBe(1);
      expect((await h.store.firstPrPublications.get(firstPrKey))?.record?.phase).toBe("pushed");
      state.skillPacksFile = h.missingSkillPacksFile;
      h.releaseRow();
      await h.tick();
      const row = await h.row();
      expect(row?.state).toBe("succeeded");
      expect(h.modelCalls()).toBe(1);
      expect(h.checkoutCalls()).toBe(1);
      expect(h.createCalls).toHaveLength(1);
      expect(h.bareSha(BRANCH)).toBe(pushedSha);
      expect(h.scheduleCalls).toEqual([21]);
    });
  }, 30000);

  test("issue opt-out with a 503 on the PR label copy resumes after push, posts the verification note and settles without scheduling", async () => {
    const state = defaultState({ getIssueFailuresAfterPush: 1, issueLabels: ["jumi", "no-automerge"] });
    await withHarness(state, async (h) => {
      await h.tick();
      expect(h.createCalls).toHaveLength(0);
      expect(h.modelCalls()).toBe(1);
      let failLabel = true;
      (h.api as unknown as Record<string, unknown>)["addIssueLabel"] = async () => {
        if (!failLabel) return undefined;
        failLabel = false;
        throw new Error("GitHub API POST /repos/kirmanak/demo/issues/21/labels → 503: unavailable");
      };
      h.releaseRow();
      await h.tick();
      const row = await h.row();
      expect(row?.state).toBe("succeeded");
      expect(row?.resultMarkdown ?? "").toContain("Fixes #12");
      expect(h.createCalls).toHaveLength(1);
      expect(h.modelCalls()).toBe(1);
      expect(h.scheduleCalls).toHaveLength(0);
      expect(h.notes).toHaveLength(1);
      expect(h.notes[0]).toContain("could not be verified");
      expect(h.notes[0]).toContain("check the PR");
      expect(h.notes[0]).not.toContain("jumi-automerge:refused");
      // A later recovery never replays the scheduling claim or creates again.
      h.releaseRow();
      await h.tick();
      expect(h.createCalls).toHaveLength(1);
      expect(h.scheduleCalls).toHaveLength(0);
    });
  }, 30000);

  test("label cancel and relabel after push cannot adopt or publish in the newer generation: record preserved for manual reconciliation", async () => {
    const state = defaultState({ getIssueFailuresAfterPush: 1 });
    await withHarness(state, async (h) => {
      await h.tick();
      const pushedSha = h.bareSha(BRANCH)!;
      expect(pushedSha).toBeTruthy();
      expect(h.modelCalls()).toBe(1);
      expect(h.createCalls).toHaveLength(0);
      const before = await h.store.firstPrPublications.get(firstPrKey);
      expect(before?.record?.phase).toBe("pushed");
      expect(before?.record?.verifiedSha).toBe(pushedSha);
      const generationBefore = before?.record?.generation ?? -1;
      const jobIdBefore = before?.record?.jobId;

      // Pickup label removed and re-added: the router cancel path clears
      // the skip latch (bumping its generation) and cancels the queued
      // work, then the re-label enqueues a fresh implement job carrying
      // the bumped generation.
      await h.store.clearIssueSkipLatch("kirmanak", "demo", 12);
      await h.store.cancelQueuedForIssue("kirmanak", "demo", 12);
      await h.store.enqueueIssue(makeIssueJob({ delivery: "delivery-relabelled" }));
      h.releaseRow();
      for (let i = 0; i < 3; i += 1) {
        await h.tick();
        h.releaseRow();
      }
      // The newer-generation job stops visibly: no second model run, no
      // checkout, one push total, no create or scheduling.
      expect(h.modelCalls()).toBe(1);
      expect(h.checkoutCalls()).toBe(1);
      expect(h.createCalls).toHaveLength(0);
      expect(h.scheduleCalls).toHaveLength(0);
      expect(h.bareSha(BRANCH)).toBe(pushedSha);
      const relabelled = h.store.rows.find((row) => row.id !== 1);
      expect(relabelled?.state).toBe("skipped");
      expect(relabelled?.resultReason ?? "").toContain("generation changed");
      expect(relabelled?.resultReason ?? "").toContain(pushedSha);
      // The verified record is preserved untouched under the original
      // generation/job for manual reconciliation.
      const after = await h.store.firstPrPublications.get(firstPrKey);
      expect(after?.record?.phase).toBe("pushed");
      expect(after?.record?.generation).toBe(generationBefore);
      expect(after?.record?.jobId).toBe(jobIdBefore);
      expect(after?.record?.verifiedSha).toBe(pushedSha);
      expect(after?.record?.branch).toBe(before?.record?.branch);
      expect(after?.record?.base).toBe(before?.record?.base);
      expect(after?.record?.title).toBe(before?.record?.title);
      expect(after?.record?.description).toBe(before?.record?.description);
      expect(after?.record?.taskFingerprint).toBe(before?.record?.taskFingerprint);
      expect(after?.record?.verifyNote).toBe(before?.record?.verifyNote);
      expect(after?.record?.stamp).toEqual(before?.record?.stamp);
      expect(after?.record?.contributors).toEqual(before?.record?.contributors);
    });
  }, 30000);

  test("label cancel and relabel after a stopped push honors the stop: no second model run, record intact", async () => {
    const state = defaultState({ getIssueFailuresAfterPush: 1 });
    await withHarness(state, async (h) => {
      await h.tick();
      const pushedSha = h.bareSha(BRANCH)!;
      expect(pushedSha).toBeTruthy();
      expect(h.modelCalls()).toBe(1);
      // The label is removed before publication resumes: the verified push
      // stops visibly and the record goes terminally `stopped`.
      state.issueLabels = [];
      h.releaseRow();
      await h.tick();
      const stoppedRow = await h.row();
      expect(stoppedRow?.state).toBe("skipped");
      expect(stoppedRow?.resultReason ?? "").toContain("pickup label");
      const before = await h.store.firstPrPublications.get(firstPrKey);
      expect(before?.record?.phase).toBe("stopped");
      expect(before?.record?.verifiedSha).toBe(pushedSha);
      const generationBefore = before?.record?.generation ?? -1;
      const jobIdBefore = before?.record?.jobId;

      // The label is re-added: the router cancel path clears the skip latch
      // (bumping its generation) and the re-label enqueues a newer-
      // generation implement job. That job must honor the terminal stop
      // instead of rerunning the model and overwriting the record.
      state.issueLabels = ["jumi"];
      await h.store.clearIssueSkipLatch("kirmanak", "demo", 12);
      await h.store.cancelQueuedForIssue("kirmanak", "demo", 12);
      await h.store.enqueueIssue(makeIssueJob({ delivery: "delivery-relabelled-stopped" }));
      h.releaseRow();
      for (let i = 0; i < 3; i += 1) {
        await h.tick();
        h.releaseRow();
      }
      expect(h.modelCalls()).toBe(1);
      expect(h.checkoutCalls()).toBe(1);
      expect(h.createCalls).toHaveLength(0);
      expect(h.scheduleCalls).toHaveLength(0);
      expect(h.bareSha(BRANCH)).toBe(pushedSha);
      const relabelled = h.store.rows.find((row) => row.id !== stoppedRow?.id);
      expect(relabelled?.state).toBe("skipped");
      expect(relabelled?.resultReason ?? "").toContain("pickup label");
      const after = await h.store.firstPrPublications.get(firstPrKey);
      expect(after?.record?.phase).toBe("stopped");
      expect(after?.record?.generation).toBe(generationBefore);
      expect(after?.record?.jobId).toBe(jobIdBefore);
      expect(after?.record?.verifiedSha).toBe(pushedSha);
      expect(after?.record?.branch).toBe(before?.record?.branch);
      expect(after?.record?.base).toBe(before?.record?.base);
      expect(after?.record?.title).toBe(before?.record?.title);
      expect(after?.record?.taskFingerprint).toBe(before?.record?.taskFingerprint);
      expect(after?.record?.verifyNote).toBe(before?.record?.verifyNote);
      expect(after?.record?.stamp).toEqual(before?.record?.stamp);
      expect(after?.record?.contributors).toEqual(before?.record?.contributors);
    });
  }, 30000);

  test("lost push acknowledgement is proved by the exact branch sha and continues in the same attempt", async () => {
    const state = defaultState({ gitShimLostAck: true });
    await withHarness(state, async (h) => {
      await h.tick();
      const row = await h.row();
      expect(row?.state).toBe("succeeded");
      expect(h.modelCalls()).toBe(1);
      expect(h.createCalls).toHaveLength(1);
      expect(h.scheduleCalls).toEqual([21]);
    });
  }, 30000);

  test("head moved after confirmation stops recovery with no create", async () => {
    const state = defaultState({ getIssueFailuresAfterPush: 1 });
    await withHarness(state, async (h) => {
      await h.tick();
      const pushedSha = h.bareSha(BRANCH)!;
      await h.moveBareBranch(BRANCH);
      expect(h.bareSha(BRANCH)).not.toBe(pushedSha);
      h.releaseRow();
      await h.tick();
      const row = await h.row();
      expect(row?.state).toBe("skipped");
      expect(row?.resultReason ?? "").toContain("branch head moved");
      expect(row?.resultReason ?? "").toContain(pushedSha);
      expect(h.createCalls).toHaveLength(0);
      expect(h.scheduleCalls).toHaveLength(0);
      expect(h.modelCalls()).toBe(1);
    });
  }, 30000);

  test("branch deleted after confirmation stops recovery with no create", async () => {
    const state = defaultState({ getIssueFailuresAfterPush: 1 });
    await withHarness(state, async (h) => {
      await h.tick();
      h.deleteBareBranch(BRANCH);
      h.releaseRow();
      await h.tick();
      const row = await h.row();
      expect(row?.state).toBe("skipped");
      expect(row?.resultReason ?? "").toContain("branch is missing");
      expect(h.createCalls).toHaveLength(0);
      expect(h.modelCalls()).toBe(1);
    });
  }, 30000);

  for (const variant of ["closed-merged", "open", "fork"] as const) {
    test(`prior ${variant} pull for the source stops publication with no create`, async () => {
      const state = defaultState();
      state.pulls = [
        {
          number: 31,
          title: "Fix the thing",
          body: "Fixes #12",
          state: variant === "closed-merged" ? "closed" : "open",
          merged: variant === "closed-merged",
          html_url: "https://github.com/kirmanak/demo/pull/31",
          user: { login: "jumi" },
          head: {
            ref: BRANCH,
            sha: "b".repeat(40),
            repo: {
              full_name: variant === "fork" ? "someone/demo" : "kirmanak/demo",
              clone_url: "https://github.com/kirmanak/demo.git",
            },
          },
          base: { ref: "main", sha: "basesha" },
          created_at: "2026-05-23T00:00:00Z",
          updated_at: "2026-05-23T00:00:00Z",
          labels: [],
        },
      ];
      await withHarness(state, async (h) => {
        await h.tick();
        const row = await h.row();
        expect(row?.state).toBe("skipped");
        expect(row?.resultReason ?? "").toContain("prior pull #31");
        expect(h.createCalls).toHaveLength(0);
        expect(h.scheduleCalls).toHaveLength(0);
        expect(h.modelCalls()).toBe(1);
      });
    }, 30000);
  }

  test("incomplete pull history never establishes absence; the clean retry creates once", async () => {
    const state = defaultState({ listPullsInvalidOnce: true });
    await withHarness(state, async (h) => {
      await h.tick();
      expect(h.createCalls).toHaveLength(0);
      h.releaseRow();
      await h.tick();
      const row = await h.row();
      expect(row?.state).toBe("succeeded");
      expect(h.createCalls).toHaveLength(1);
      expect(h.modelCalls()).toBe(1);
    });
  }, 30000);

  test("lost create response stops visibly and never POSTs again, even on a later delivery", async () => {
    const state = defaultState({ createMode: "lost" });
    await withHarness(state, async (h) => {
      await h.tick();
      const row = await h.row();
      expect(row?.state).toBe("skipped");
      expect(row?.resultReason ?? "").toContain("create-claimed");
      expect(row?.resultReason ?? "").toContain("pull #21");
      expect(h.createCalls).toHaveLength(1);
      expect(h.scheduleCalls).toHaveLength(0);
      await h.store.enqueueIssue(makeIssueJob({ delivery: "delivery-later" }));
      await h.tick();
      expect(h.createCalls).toHaveLength(1);
      expect(h.modelCalls()).toBe(1);
    });
  }, 30000);

  test("temporarily empty pull history after a successful create cannot authorize another POST", async () => {
    const state = defaultState({ listPullsEmpty: true });
    await withHarness(state, async (h) => {
      await h.tick();
      const row = await h.row();
      expect(row?.state).toBe("succeeded");
      expect(h.createCalls).toHaveLength(1);
      expect(h.scheduleCalls).toEqual([21]);
    });
  }, 30000);

  test("head changing during creation fails verification and stops without scheduling", async () => {
    const state = defaultState({ createMode: "moveHead" });
    await withHarness(state, async (h) => {
      await h.tick();
      const row = await h.row();
      expect(row?.state).toBe("skipped");
      expect(row?.resultReason ?? "").toContain("failed verification");
      expect(row?.resultReason ?? "").toContain("pull #21");
      expect(h.createCalls).toHaveLength(1);
      expect(h.scheduleCalls).toHaveLength(0);
      expect(h.modelCalls()).toBe(1);
    });
  }, 30000);

  test("settlement interruption after scheduling settles without replaying scheduling or create", async () => {
    const state = defaultState({ failNextSaveMarkdown: true });
    await withHarness(state, async (h) => {
      await h.tick();
      expect(h.scheduleCalls).toEqual([21]);
      expect(h.createCalls).toHaveLength(1);
      h.releaseRow();
      await h.reclaim();
      await h.tick();
      const row = await h.row();
      expect(row?.state).toBe("succeeded");
      expect(h.scheduleCalls).toEqual([21]);
      expect(h.createCalls).toHaveLength(1);
      expect(h.modelCalls()).toBe(1);
    });
  }, 30000);

  test("pickup label removed after push stops publication", async () => {
    const state = defaultState({ getIssueFailuresAfterPush: 1 });
    await withHarness(state, async (h) => {
      await h.tick();
      state.issueLabels = [];
      h.releaseRow();
      await h.tick();
      const row = await h.row();
      expect(row?.state).toBe("skipped");
      expect(row?.resultReason ?? "").toContain("pickup label");
      expect(h.createCalls).toHaveLength(0);
    });
  }, 30000);

  test("issue task edited after push stops publication", async () => {
    const state = defaultState({ getIssueFailuresAfterPush: 1 });
    await withHarness(state, async (h) => {
      await h.tick();
      state.issueBody = "Please do something else entirely.";
      h.releaseRow();
      await h.tick();
      const row = await h.row();
      expect(row?.state).toBe("skipped");
      expect(row?.resultReason ?? "").toContain("issue task changed");
      expect(h.createCalls).toHaveLength(0);
    });
  }, 30000);

  test("new native blocker after push stops publication", async () => {
    const state = defaultState({ getIssueFailuresAfterPush: 1 });
    await withHarness(state, async (h) => {
      await h.tick();
      state.blockers = [{ owner: "kirmanak", repo: "demo", number: 99, title: "Blocker", state: "open" }];
      h.releaseRow();
      await h.tick();
      const row = await h.row();
      expect(row?.state).toBe("skipped");
      expect(row?.resultReason ?? "").toContain("blocked on #99");
      expect(h.createCalls).toHaveLength(0);
    });
  }, 30000);

  test("branch already existing at a different sha is never adopted or overwritten", async () => {
    const state = defaultState();
    await withHarness(state, async (h) => {
      await h.pushCompetingBranch(BRANCH);
      const competingSha = h.bareSha(BRANCH)!;
      await h.tick();
      const row = await h.row();
      expect(row?.state).toBe("skipped");
      expect(row?.resultReason ?? "").toContain("already exists at");
      expect(h.bareSha(BRANCH)).toBe(competingSha);
      expect(h.createCalls).toHaveLength(0);
      expect(h.modelCalls()).toBe(1);
    });
  }, 30000);
});

function pushedRecord(overrides?: Partial<PiFirstPrRecord>): PiFirstPrRecord {
  return {
    version: 1,
    phase: "pushed",
    jobId: 999,
    delivery: "delivery-999",
    generation: 3,
    taskFingerprint: piFirstPrTaskFingerprint({
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      title: "Fix the thing",
      body: "Please implement this.",
    }),
    branch: BRANCH,
    verifiedSha: SHA_A,
    base: "main",
    title: "Fix the thing",
    description: "fix the app",
    remaining: null,
    pickupLabel: "jumi",
    stamp: {
      profile: "pi-go-spark",
      role: "implement",
      model: PI_GO_MODEL_ID,
      fundingPool: "go-pool",
      payer: "go-subscription",
      outcome: "ok",
    },
    contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
    publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
    schedulingAttempted: false,
    updatedAt: Date.now(),
    ...overrides,
  };
}

function unitApi(mutable: { getIssue?: () => Promise<unknown>; createCalls: number; scheduleCalls: number }): IssueApi {
  const base = makeIssueApi({
    getRepo: async () => ({
      name: "demo",
      full_name: "kirmanak/demo",
      html_url: "https://github.com/kirmanak/demo",
      clone_url: "https://github.com/kirmanak/demo.git",
      default_branch: "main",
      owner: { login: "kirmanak" },
    }),
    getIssue: (async () =>
      mutable.getIssue
        ? mutable.getIssue()
        : {
            number: 12,
            title: "Fix the thing",
            body: "Please implement this.",
            state: "open",
            html_url: "https://github.com/kirmanak/demo/issues/12",
            user: { login: "alice" },
            assignee: { login: "jumi" },
            assignees: [{ login: "jumi" }],
            updated_at: "2026-05-23T00:00:00Z",
            created_at: "2026-05-23T00:00:00Z",
            labels: ["jumi"],
          }) as never,
    listIssueDependencies: async () => [] as never,
    listOpenPulls: async () => [] as never,
    getPR: async (_o: string, _r: string, n: number) =>
      ({
        number: n,
        title: "Fix the thing",
        body: "Fixes #12\n\nfix the app",
        state: "open",
        html_url: `https://github.com/kirmanak/demo/pull/${n}`,
        user: { login: "jumi" },
        head: {
          ref: BRANCH,
          sha: SHA_A,
          repo: { full_name: "kirmanak/demo", clone_url: "https://github.com/kirmanak/demo.git" },
        },
        base: { ref: "main", sha: "basesha" },
        merged: false,
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
        labels: [],
      }) as never,
    createPullRequest: async (
      _o: string,
      _r: string,
      input: { title: string; body: string; head: string; base: string }
    ) => {
      mutable.createCalls += 1;
      return {
        number: 21,
        title: input.title,
        body: input.body,
        state: "open",
        html_url: "https://github.com/kirmanak/demo/pull/21",
        user: { login: "jumi" },
        head: {
          ref: input.head,
          sha: SHA_A,
          repo: { full_name: "kirmanak/demo", clone_url: "https://github.com/kirmanak/demo.git" },
        },
        base: { ref: input.base, sha: "basesha" },
        merged: false,
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
        labels: [],
      } as never;
    },
  });
  const anyApi = base as unknown as Record<string, unknown>;
  anyApi["listPulls"] = async () => [];
  anyApi["getBranchHeadSha"] = async () => SHA_A;
  anyApi["getRepoFile"] = async () => ({ found: false });
  anyApi["getPRFiles"] = async () => [];
  anyApi["getBranch"] = async () => ({ protected: false });
  anyApi["scheduleAutoMerge"] = async () => {
    mutable.scheduleCalls += 1;
  };
  anyApi["cancelAutoMerge"] = async () => false;
  anyApi["findStickyIssueComment"] = async () => undefined;
  anyApi["createIssueComment"] = async () => ({
    id: 1,
    body: "",
    user: { login: "jumi" },
    created_at: "",
    updated_at: "",
  });
  anyApi["updateIssueComment"] = async () => ({
    id: 1,
    body: "",
    user: { login: "jumi" },
    created_at: "",
    updated_at: "",
  });
  anyApi["listIssueComments"] = async () => [];
  anyApi["listIssueTimeline"] = async () => [];
  anyApi["getCollaboratorPermission"] = async () => ({ permission: "write", role_name: "write" });
  anyApi["addIssueLabel"] = async () => undefined;
  return base as unknown as IssueApi;
}

function unitCtx(args: {
  store: MemoryPiFirstPrPublicationStore;
  provenance: MemoryProvenanceStore;
  api: IssueApi;
  saves: unknown[];
  jobId?: number;
  generation?: number;
  prevError?: string | null;
  revalidateLease?: () => Promise<boolean>;
  nowMs?: () => number;
  title?: string;
  body?: string;
}): PiFirstPrContext {
  return {
    api: args.api,
    owner: "kirmanak",
    repo: "demo",
    issueNumber: 12,
    botUsername: "jumi",
    log: () => undefined,
    savePi: async (result) => {
      args.saves.push(result);
    },
    provenance: args.provenance,
    provenanceJob: {
      jobId: args.jobId ?? 111,
      jobKey: "implement:kirmanak/demo#12",
      delivery: "delivery-111",
      kind: "implement",
      forge: "github",
      issueNumber: 12,
    },
    firstPrPublications: args.store,
    generation: args.generation ?? 3,
    pickupLabel: "jumi",
    title: args.title ?? "Fix the thing",
    body: args.body ?? "Please implement this.",
    prevError: args.prevError ?? null,
    revalidateLease: args.revalidateLease,
    nowMs: args.nowMs ?? (() => Date.now()),
  };
}

describe("pi first-pr resume unit gates", () => {
  test("later same-generation delivery resumes publication under its own job and preserves writers", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    await store.create(firstPrKey, pushedRecord());
    const result = await resumePiFirstPrPublication(unitCtx({ store, provenance, api: unitApi(mutable), saves: [] }));
    expect(result).toEqual({ status: "pr", htmlUrl: "https://github.com/kirmanak/demo/pull/21", prNumber: 21 });
    expect(mutable.createCalls).toBe(1);
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("created");
    const lookup = await provenance.lookupByHead("github", "kirmanak", "demo", SHA_A);
    expect(lookup.status).toBe("known");
    expect(lookup.jobId).toBe(111);
    expect(lookup.contributors).toContainEqual({ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID });
  });

  test("ownership loss refuses every write and spends no skip result", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord());
    await expect(
      resumePiFirstPrPublication(
        unitCtx({
          store,
          provenance,
          api: unitApi(mutable),
          saves,
          revalidateLease: async () => false,
        })
      )
    ).rejects.toThrow(/lease lost or cancelled/);
    expect(saves).toEqual([]);
    expect(mutable.createCalls).toBe(0);
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("pushed");
  });

  test("lease loss before a corrupt-record skip save throws without writing", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, { phase: "pushed" } as unknown as PiFirstPrRecord);
    await expect(
      resumePiFirstPrPublication(
        unitCtx({
          store,
          provenance,
          api: unitApi(mutable),
          saves,
          revalidateLease: async () => false,
        })
      )
    ).rejects.toThrow(/lease lost or cancelled/);
    expect(saves).toEqual([]);
    expect(mutable.createCalls).toBe(0);
  });

  test("create-claimed stop names the known pull even when its head moved after a lost response", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord({ phase: "create-claimed" }));
    const movedSha = "b".repeat(40);
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["listPulls"] = async () => [
      {
        number: 21,
        title: "Fix the thing",
        body: "Fixes #12",
        state: "open",
        html_url: "https://github.com/kirmanak/demo/pull/21",
        user: { login: "jumi" },
        head: {
          ref: BRANCH,
          sha: movedSha,
          repo: { full_name: "kirmanak/demo", clone_url: "https://github.com/kirmanak/demo.git" },
        },
        base: { ref: "main", sha: "basesha" },
        labels: [],
      },
    ];
    const result = await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves }));
    expect(result?.status).toBe("skipped");
    const reason = result?.status === "skipped" ? result.reason : "";
    expect(reason).toContain("pull #21");
    expect(reason).toContain("https://github.com/kirmanak/demo/pull/21");
    expect(reason).toContain(`at head ${movedSha}`);
    expect(reason).toContain(`differs from verified ${SHA_A}`);
    expect(reason).not.toContain("no matching pull was found");
    expect(mutable.createCalls).toBe(0);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("create-claimed");
  });

  test("lease loss during the push writes no pushed record and creates nothing", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getBranchHeadSha"] = async () => {
      throw new Error("GitHub API GET /repos/kirmanak/demo/branches/jumi/issue-12-fix-the-thing \u2192 404: Not Found");
    };
    let leaseHeld = true;
    let pushes = 0;
    const stamp = pushedRecord().stamp;
    let thrown: unknown;
    try {
      await publishPiFirstPrAfterCommit({
        ...unitCtx({
          store,
          provenance,
          api: api as never,
          saves,
          revalidateLease: async () => leaseHeld,
        }),
        runGit: async (gitArgs: string[]) => {
          if (gitArgs[0] === "rev-parse") return SHA_A;
          if (gitArgs[0] === "push") {
            pushes += 1;
            // Cancellation lands while the slow push is in flight.
            leaseHeld = false;
          }
          return "";
        },
        workdir: "/unused",
        branch: BRANCH,
        description: "fix the app",
        remaining: null,
        stamp,
        contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
        publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
      });
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown)).toContain("lease lost or cancelled");
    expect((thrown as { piAttempt?: unknown }).piAttempt).toEqual(stamp);
    expect(pushes).toBe(1);
    expect(saves).toEqual([]);
    expect(mutable.createCalls).toBe(0);
    // The push landed but was never confirmed durably by the stale worker;
    // a later attempt under a current lease proves the exact head.
    expect((await store.get(firstPrKey))?.record?.phase).toBe("push-attempted");
  });

  test("lease loss during the pre-push credential mint writes no prepared record and pushes nothing", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getBranchHeadSha"] = async () => {
      throw new Error("GitHub API GET /repos/kirmanak/demo/branches/jumi/issue-12-fix-the-thing \u2192 404: Not Found");
    };
    let leaseHeld = true;
    let prepareCalls = 0;
    let pushes = 0;
    const stamp = pushedRecord().stamp;
    let thrown: unknown;
    try {
      await publishPiFirstPrAfterCommit({
        ...unitCtx({
          store,
          provenance,
          api: api as never,
          saves,
          revalidateLease: async () => leaseHeld,
        }),
        runGit: async (gitArgs: string[]) => {
          if (gitArgs[0] === "rev-parse") return SHA_A;
          if (gitArgs[0] === "push") pushes += 1;
          return "";
        },
        preparePush: async () => {
          prepareCalls += 1;
          // The control plane reclaims the lease while the credential mint
          // is awaiting the forge API.
          leaseHeld = false;
        },
        workdir: "/unused",
        branch: BRANCH,
        description: "fix the app",
        remaining: null,
        stamp,
        contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
        publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
      });
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown)).toContain("lease lost or cancelled");
    expect((thrown as { piAttempt?: unknown }).piAttempt).toEqual(stamp);
    expect(prepareCalls).toBe(1);
    expect(pushes).toBe(0);
    expect(saves).toEqual([]);
    expect(mutable.createCalls).toBe(0);
    // No durable record (prepared or push-attempted) was left for the stale attempt.
    expect(await store.get(firstPrKey)).toBeUndefined();
  });

  test("lease loss during the branch-read proof writes no pushed record on resume", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord({ phase: "push-attempted" }));
    let leaseHeld = true;
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getBranchHeadSha"] = async () => {
      leaseHeld = false;
      return SHA_A;
    };
    await expect(
      resumePiFirstPrPublication(
        unitCtx({ store, provenance, api: api as never, saves, revalidateLease: async () => leaseHeld })
      )
    ).rejects.toThrow(/lease lost or cancelled/);
    expect(saves).toEqual([]);
    expect(mutable.createCalls).toBe(0);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("push-attempted");
  });

  test("lease loss during the claimed create writes no created record and schedules nothing", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord());
    let leaseHeld = true;
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["createPullRequest"] = async (
      _o: string,
      _r: string,
      input: { title: string; body: string; head: string; base: string }
    ) => {
      mutable.createCalls += 1;
      leaseHeld = false;
      return {
        number: 21,
        title: input.title,
        body: input.body,
        state: "open",
        html_url: "https://github.com/kirmanak/demo/pull/21",
        user: { login: "jumi" },
        head: {
          ref: input.head,
          sha: SHA_A,
          repo: { full_name: "kirmanak/demo", clone_url: "https://github.com/kirmanak/demo.git" },
        },
        base: { ref: input.base, sha: "basesha" },
        merged: false,
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
        labels: [],
      };
    };
    await expect(
      resumePiFirstPrPublication(
        unitCtx({ store, provenance, api: api as never, saves, revalidateLease: async () => leaseHeld })
      )
    ).rejects.toThrow(/lease lost or cancelled/);
    expect(mutable.createCalls).toBe(1);
    expect(mutable.scheduleCalls).toBe(0);
    expect(saves).toEqual([]);
    // Still create-claimed: a later attempt stops visibly and never POSTs again.
    expect((await store.get(firstPrKey))?.record?.phase).toBe("create-claimed");
  });

  test("lease loss after the scheduling claim schedules nothing", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(
      firstPrKey,
      pushedRecord({ phase: "created", prNumber: 21, prUrl: "https://github.com/kirmanak/demo/pull/21" })
    );
    let leaseHeld = true;
    const originalTransition = store.transition.bind(store);
    store.transition = (async (...args: Parameters<typeof originalTransition>) => {
      const result = await originalTransition(...args);
      if (args[1].record.schedulingAttempted) leaseHeld = false;
      return result;
    }) as typeof store.transition;
    await expect(
      resumePiFirstPrPublication(
        unitCtx({ store, provenance, api: unitApi(mutable), saves, revalidateLease: async () => leaseHeld })
      )
    ).rejects.toThrow(/lease lost or cancelled/);
    expect(mutable.scheduleCalls).toBe(0);
    expect(saves).toEqual([]);
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("created");
    expect(row?.record?.schedulingAttempted).toBe(true);
  });

  test("newer generation cannot adopt an active pushed record: stops and preserves evidence", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    const original = pushedRecord({
      verifyNote: "verification passed: tests green",
      closingKeyword: "Fixes",
    });
    await store.create(firstPrKey, original);
    // Transfer/adopt is a CAS on expected owner, generation and phase:
    // wrong owner, wrong phase and any different generation all refuse.
    const transfer = { expectedJobId: 999, expectedGeneration: 3, expectedPhase: "pushed" as const, jobId: 111 };
    expect(await store.adopt(firstPrKey, { ...transfer, expectedJobId: 12345, updatedAt: Date.now() })).toBe(false);
    expect(await store.adopt(firstPrKey, { ...transfer, expectedPhase: "prepared", updatedAt: Date.now() })).toBe(
      false
    );
    expect(await store.adopt(firstPrKey, { ...transfer, expectedGeneration: 4, updatedAt: Date.now() })).toBe(false);
    expect(await store.adopt(firstPrKey, { ...transfer, expectedGeneration: 2, updatedAt: Date.now() })).toBe(false);
    // `create` never replaces an existing row, active or stopped.
    expect(await store.create(firstPrKey, pushedRecord({ generation: 4, jobId: 222 }))).toBe(false);
    expect(await store.create(firstPrKey, pushedRecord({ generation: 9, jobId: 222 }))).toBe(false);
    const result = await resumePiFirstPrPublication(
      unitCtx({ store, provenance, api: unitApi(mutable), saves, generation: 4 })
    );
    expect(result?.status).toBe("skipped");
    expect(JSON.stringify(result)).toContain("generation changed");
    expect(mutable.createCalls).toBe(0);
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("pushed");
    // Original generation/job and every publication input are preserved.
    expect(row?.record?.generation).toBe(3);
    expect(row?.record?.jobId).toBe(999);
    expect(row?.record?.verifiedSha).toBe(original.verifiedSha);
    expect(row?.record?.branch).toBe(original.branch);
    expect(row?.record?.base).toBe(original.base);
    expect(row?.record?.title).toBe(original.title);
    expect(row?.record?.description).toBe(original.description);
    expect(row?.record?.taskFingerprint).toBe(original.taskFingerprint);
    expect(row?.record?.closingKeyword).toBe(original.closingKeyword);
    expect(row?.record?.verifyNote).toBe(original.verifyNote);
    expect(row?.record?.stamp).toEqual(original.stamp);
    expect(row?.record?.contributors).toEqual(original.contributors);
    expect(row?.record?.publisher).toEqual(original.publisher);
    // The preserved row is still active: a later create cannot replace it.
    expect(await store.create(firstPrKey, pushedRecord({ generation: 5, jobId: 222 }))).toBe(false);
    const lookup = await provenance.lookupByHead("github", "kirmanak", "demo", SHA_A);
    expect(lookup.status).toBe("unknown");
  });

  test("newer generation with a changed task refuses adoption and publication without mutating", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord());
    const result = await resumePiFirstPrPublication(
      unitCtx({
        store,
        provenance,
        api: unitApi(mutable),
        saves,
        generation: 4,
        body: "Please implement something else.",
      })
    );
    expect(result?.status).toBe("skipped");
    expect(JSON.stringify(result)).toContain("generation changed");
    expect(JSON.stringify(result)).toContain("issue task changed");
    expect(mutable.createCalls).toBe(0);
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("pushed");
    expect(row?.record?.verifiedSha).toBe(SHA_A);
    expect(row?.record?.generation).toBe(3);
    expect(row?.record?.jobId).toBe(999);
  });

  test("older generation refuses stale publication without touching the record", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    await store.create(firstPrKey, pushedRecord());
    const result = await resumePiFirstPrPublication(
      unitCtx({ store, provenance, api: unitApi(mutable), saves: [], generation: 2 })
    );
    expect(result?.status).toBe("skipped");
    expect(JSON.stringify(result)).toContain("generation changed");
    expect(mutable.createCalls).toBe(0);
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("pushed");
    // Same-generation, older-generation and newer-generation creates
    // alike cannot replace an active row; only adoption rebinds it.
    expect(await store.create(firstPrKey, pushedRecord({ generation: 3, jobId: 222 }))).toBe(false);
    expect(await store.create(firstPrKey, pushedRecord({ generation: 2, jobId: 222 }))).toBe(false);
    expect(await store.create(firstPrKey, pushedRecord({ generation: 4, jobId: 222 }))).toBe(false);
  });

  test("newer generation honors a stopped record for the same task without rerunning", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    const original = pushedRecord({
      phase: "stopped",
      stopReason: "pi first-pr publication phase=pushed ref=stopped: issue no longer carries pickup label jumi",
      verifyNote: "verification passed: tests green",
    });
    await store.create(firstPrKey, original);
    const result = await resumePiFirstPrPublication(
      unitCtx({ store, provenance, api: unitApi(mutable), saves, generation: 4 })
    );
    // A non-undefined skip decides the outcome: no fresh model run, so the
    // competing-branch path can never overwrite the verified record.
    expect(result?.status).toBe("skipped");
    expect(result?.status === "skipped" ? result.reason : "").toBe(original.stopReason!);
    expect(mutable.createCalls).toBe(0);
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({ kind: "skip", piAttempt: original.stamp });
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("stopped");
    expect(row?.record?.generation).toBe(3);
    expect(row?.record?.jobId).toBe(999);
    expect(row?.record?.verifiedSha).toBe(SHA_A);
    expect(row?.record?.verifyNote).toBe(original.verifyNote);
    expect(row?.record?.contributors).toEqual(original.contributors);
    expect(row?.record?.publisher).toEqual(original.publisher);
  });

  test("older generation gets the stale skip for a stopped record, untouched", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord({ phase: "stopped", stopReason: "stopped earlier" }));
    const result = await resumePiFirstPrPublication(
      unitCtx({ store, provenance, api: unitApi(mutable), saves, generation: 2 })
    );
    expect(result?.status).toBe("skipped");
    expect(JSON.stringify(result)).toContain("generation changed");
    expect(mutable.createCalls).toBe(0);
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("stopped");
    expect(row?.record?.generation).toBe(3);
    expect(row?.record?.jobId).toBe(999);
    expect(row?.record?.verifiedSha).toBe(SHA_A);
  });

  test("stopped record with a changed task never falls through to a fresh implementation", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord({ phase: "stopped", stopReason: "stopped earlier" }));
    const result = await resumePiFirstPrPublication(
      unitCtx({
        store,
        provenance,
        api: unitApi(mutable),
        saves,
        generation: 4,
        body: "Please implement something else.",
      })
    );
    expect(result?.status).toBe("skipped");
    expect(result?.status === "skipped" ? result.reason : "").toBe("stopped earlier");
    expect(mutable.createCalls).toBe(0);
    expect(saves).toHaveLength(1);
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("stopped");
    expect(row?.record?.verifiedSha).toBe(SHA_A);
  });

  test("same-generation task change stops the record and no later delivery can replace it", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord());
    const result = await resumePiFirstPrPublication(
      unitCtx({
        store,
        provenance,
        api: unitApi(mutable),
        saves,
        generation: 3,
        body: "Please implement something else.",
      })
    );
    expect(result?.status).toBe("skipped");
    expect(JSON.stringify(result)).toContain("issue task changed");
    expect(mutable.createCalls).toBe(0);
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("stopped");
    // Only a proven pre-push clear permits fresh retry; a stopped row is
    // permanent evidence and cannot be replaced even by a later task edit.
    expect(await store.create(firstPrKey, pushedRecord({ generation: 3, jobId: 222 }))).toBe(false);
  });

  test("rate-limit exhaustion surfaces ref, sha, phase and cause, with no create", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = {
      createCalls: 0,
      scheduleCalls: 0,
      getIssue: async () => {
        throw rateLimitError();
      },
    };
    await store.create(firstPrKey, pushedRecord());
    const now = Date.now();
    const result = await resumePiFirstPrPublication(
      unitCtx({
        store,
        provenance,
        api: unitApi(mutable),
        saves: [],
        prevError: encodeGithubRateLimitMarker(23, now - 1000),
        nowMs: () => now,
      })
    );
    expect(result?.status).toBe("skipped");
    const reason = result?.status === "skipped" ? result.reason : "";
    expect(reason).toContain("phase=pushed");
    expect(reason).toContain(`ref=${BRANCH}`);
    expect(reason).toContain(SHA_A);
    expect(reason).toContain("rate-limit wait exhausted");
    expect(mutable.createCalls).toBe(0);
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("stopped");
  });

  test("corrupt record cannot authorize publication", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    await store.create(firstPrKey, { phase: "pushed" } as unknown as PiFirstPrRecord);
    const result = await resumePiFirstPrPublication(unitCtx({ store, provenance, api: unitApi(mutable), saves: [] }));
    expect(result?.status).toBe("skipped");
    expect(JSON.stringify(result)).toContain("corrupt record");
    expect(mutable.createCalls).toBe(0);
  });

  test("owner policy rate limit defers to the rate-limit wait instead of stopping", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord());
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getRepo"] = async () => {
      throw rateLimitError();
    };
    let thrown: unknown;
    try {
      await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves }));
    } catch (err) {
      thrown = err;
    }
    expect(isGithubRateLimitWaitError(thrown)).toBe(true);
    expect(saves).toEqual([]);
    expect(mutable.createCalls).toBe(0);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("pushed");
  });

  test("owner policy unreadable read rechecks instead of stopping", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    await store.create(firstPrKey, pushedRecord());
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getRepo"] = async () => {
      throw new Error("GitHub API GET /repos/kirmanak/.jumi → 500: boom");
    };
    await expect(
      resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves: [] }))
    ).rejects.toThrow(/could not be read/);
    expect(mutable.createCalls).toBe(0);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("pushed");
  });

  test("invalid owner policy is a definite stop", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    await store.create(firstPrKey, pushedRecord());
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getRepoFile"] = async () => ({ found: true, content: "bogus_key: true\n" });
    const result = await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves: [] }));
    expect(result?.status).toBe("skipped");
    expect(JSON.stringify(result)).toContain("owner policy denied");
    expect(JSON.stringify(result)).toContain("is invalid");
    expect(mutable.createCalls).toBe(0);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("stopped");
  });

  test("resumed created pull whose head sha moved stops without scheduling", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    await store.create(
      firstPrKey,
      pushedRecord({
        phase: "created",
        prNumber: 21,
        prUrl: "https://github.com/kirmanak/demo/pull/21",
      })
    );
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    const originalGetPR = api["getPR"] as (o: string, r: string, n: number) => Promise<Record<string, unknown>>;
    api["getPR"] = async (o: string, r: string, n: number) => {
      const pr = await originalGetPR(o, r, n);
      return { ...pr, head: { ...(pr.head as object), sha: "b".repeat(40) } };
    };
    const result = await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves: [] }));
    expect(result?.status).toBe("skipped");
    expect(JSON.stringify(result)).toContain("head sha does not match the verified sha");
    expect(mutable.createCalls).toBe(0);
    expect(mutable.scheduleCalls).toBe(0);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("created");
  });

  test("scheduling claim lost to a concurrent attempt never schedules again", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    await store.create(
      firstPrKey,
      pushedRecord({
        phase: "created",
        prNumber: 21,
        prUrl: "https://github.com/kirmanak/demo/pull/21",
      })
    );
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    let issueReadCalls = 0;
    const originalGetIssue = api["getIssue"] as (...args: unknown[]) => Promise<unknown>;
    api["getIssue"] = async (...args: unknown[]) => {
      issueReadCalls += 1;
      return originalGetIssue(...args);
    };
    const originalTransition = store.transition.bind(store);
    let flipped = false;
    store.transition = async (key, args) => {
      if (!flipped && args.record.phase === "created" && args.record.schedulingAttempted) {
        flipped = true;
        // A concurrent attempt lands the claim first; our CAS reports the loss.
        await originalTransition(key, args);
        return false;
      }
      return originalTransition(key, args);
    };
    const saves: unknown[] = [];
    const result = await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves }));
    expect(result).toEqual({ status: "pr", htmlUrl: "https://github.com/kirmanak/demo/pull/21", prNumber: 21 });
    // Scheduling copies the issue's automerge label first (it reads the
    // issue); the loser never entered it.
    expect(issueReadCalls).toBe(0);
    expect(mutable.scheduleCalls).toBe(0);
    expect(mutable.createCalls).toBe(0);
    expect((await store.get(firstPrKey))?.record?.schedulingAttempted).toBe(true);
  });

  test("scheduling claim transition admits exactly one winner", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const created = pushedRecord({
      phase: "created",
      prNumber: 21,
      prUrl: "https://github.com/kirmanak/demo/pull/21",
    });
    await store.create(firstPrKey, created);
    const claimed = { ...created, schedulingAttempted: true, updatedAt: Date.now() + 1 };
    expect(await store.transition(firstPrKey, { expected: ["created"], record: claimed })).toBe(true);
    expect(await store.transition(firstPrKey, { expected: ["created"], record: claimed })).toBe(false);
  });

  test("prepared record with a missing branch clears for normal retry", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord({ phase: "prepared" }));
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getBranchHeadSha"] = async () => {
      throw new Error("GitHub API GET /repos/kirmanak/demo/branches/x → 404: Not Found");
    };
    const result = await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves }));
    expect(result).toBeUndefined();
    expect(await store.get(firstPrKey)).toBeUndefined();
    expect(saves).toEqual([]);
    expect(mutable.createCalls).toBe(0);
  });

  test("push-attempted record with a missing branch still stops", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    await store.create(firstPrKey, pushedRecord({ phase: "push-attempted" }));
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getBranchHeadSha"] = async () => {
      throw new Error("GitHub API GET /repos/kirmanak/demo/branches/x → 404: Not Found");
    };
    const result = await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves: [] }));
    expect(result?.status).toBe("skipped");
    expect(JSON.stringify(result)).toContain("branch is missing");
    expect(mutable.createCalls).toBe(0);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("stopped");
  });

  test("prepared record whose branch already equals the verified sha steps through push-attempted and publishes", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    await store.create(firstPrKey, pushedRecord({ phase: "prepared" }));
    const phases: string[] = [];
    const originalTransition = store.transition.bind(store);
    store.transition = async (key, args) => {
      const result = await originalTransition(key, args);
      phases.push(`${args.record.phase}:${result}`);
      return result;
    };
    const result = await resumePiFirstPrPublication(unitCtx({ store, provenance, api: unitApi(mutable), saves: [] }));
    expect(result).toEqual({ status: "pr", htmlUrl: "https://github.com/kirmanak/demo/pull/21", prNumber: 21 });
    expect(mutable.createCalls).toBe(1);
    expect(phases).toContain("push-attempted:true");
    expect(phases).toContain("pushed:true");
    expect((await store.get(firstPrKey))?.record?.phase).toBe("created");
  });

  test("closing keyword bound before push survives a later convention change", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    let branchReads = 0;
    api["getBranchHeadSha"] = async () => {
      branchReads += 1;
      if (branchReads === 1) {
        throw new Error("GitHub API GET /repos/kirmanak/demo/branches/x → 404: Not Found");
      }
      return SHA_A;
    };
    let flipped = false;
    api["getRepoFile"] = async (_owner: string, repo: string) => {
      if (repo === "demo") {
        return { found: true, content: `closing_keyword: ${flipped ? "closes" : "refs"}\n` };
      }
      return { found: false };
    };
    const originalCreate = api["createPullRequest"] as (
      owner: string,
      repo: string,
      input: { title: string; body: string; head: string; base: string }
    ) => Promise<unknown>;
    let createdBody = "";
    api["createPullRequest"] = async (owner: string, repo: string, input: { body: string }) => {
      createdBody = input.body;
      return originalCreate(owner, repo, input as never);
    };
    let pushes = 0;
    const result = await publishPiFirstPrAfterCommit({
      ...unitCtx({ store, provenance, api: api as never, saves: [] }),
      runGit: async (args: string[]) => {
        if (args[0] === "rev-parse") return SHA_A;
        if (args[0] === "push") {
          // The durable record already binds the pre-push closing keyword.
          const beforePush = await store.get(firstPrKey);
          expect(beforePush?.record?.closingKeyword).toBe("refs");
          pushes += 1;
          flipped = true;
        }
        return "";
      },
      workdir: "/unused",
      branch: BRANCH,
      description: "fix the app",
      remaining: null,
      stamp: pushedRecord().stamp,
      contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
      publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
    });
    expect(result.status).toBe("pr");
    expect(pushes).toBe(1);
    expect(mutable.createCalls).toBe(1);
    expect(createdBody).toContain("Refs #12");
    expect(createdBody).not.toContain("Fixes #12");
    expect((await store.get(firstPrKey))?.record?.closingKeyword).toBe("refs");
  });

  test("bound pickup label comes from the validated settings snapshot, not the tick-policy fallback", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = {
      createCalls: 0,
      scheduleCalls: 0,
      getIssue: async () => ({
        number: 12,
        title: "Fix the thing",
        body: "Please implement this.",
        state: "open",
        html_url: "https://github.com/kirmanak/demo/issues/12",
        user: { login: "alice" },
        assignee: null,
        assignees: [],
        updated_at: "2026-05-23T00:00:00Z",
        created_at: "2026-05-23T00:00:00Z",
        labels: ["custom-pickup"],
      }),
    };
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getRepoFile"] = async (_owner: string, repo: string) => {
      if (repo === "demo") return { found: true, content: "pickup_label: custom-pickup\n" };
      return { found: false };
    };
    let branchReads = 0;
    api["getBranchHeadSha"] = async () => {
      branchReads += 1;
      if (branchReads === 1) {
        throw new Error("GitHub API GET /repos/kirmanak/demo/branches/x → 404: Not Found");
      }
      return SHA_A;
    };
    let pushes = 0;
    const result = await publishPiFirstPrAfterCommit({
      ...unitCtx({ store, provenance, api: api as never, saves: [] }),
      runGit: async (args: string[]) => {
        if (args[0] === "rev-parse") return SHA_A;
        if (args[0] === "push") {
          const beforePush = await store.get(firstPrKey);
          expect(beforePush?.record?.pickupLabel).toBe("custom-pickup");
          pushes += 1;
        }
        return "";
      },
      workdir: "/unused",
      branch: BRANCH,
      description: "fix the app",
      remaining: null,
      stamp: pushedRecord().stamp,
      contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
      publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
    });
    expect(result.status).toBe("pr");
    expect(pushes).toBe(1);
    expect(mutable.createCalls).toBe(1);
    expect((await store.get(firstPrKey))?.record?.pickupLabel).toBe("custom-pickup");
  });

  test("pre-model resolution returns the validated pickup label with the closing keyword", async () => {
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getRepoFile"] = async (_owner: string, repo: string) => {
      if (repo === "demo") return { found: true, content: "pickup_label: custom-pickup\nclosing_keyword: refs\n" };
      return { found: false };
    };
    const policy = await resolvePiFirstPrClosingKeywordBeforeModel({
      api: api as never,
      owner: "kirmanak",
      repo: "demo",
      defaultBranch: "main",
      applicable: true,
    });
    expect(policy).toEqual({ closingKeyword: "refs", pickupLabel: "custom-pickup" });
  });

  test("definite push rejection retries a failed record clear before normal retry", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getBranchHeadSha"] = async () => {
      throw new Error("GitHub API GET /repos/kirmanak/demo/branches/x → 404: Not Found");
    };
    const originalClear = store.clear.bind(store);
    let clearCalls = 0;
    store.clear = async (...args: Parameters<typeof originalClear>) => {
      clearCalls += 1;
      if (clearCalls === 1) throw new Error("ledger blip");
      return originalClear(...args);
    };
    const stamp = pushedRecord().stamp;
    await expect(
      publishPiFirstPrAfterCommit({
        ...unitCtx({ store, provenance, api: api as never, saves: [] }),
        runGit: async (args: string[]) => {
          if (args[0] === "rev-parse") return SHA_A;
          if (args[0] === "push") throw new Error("! [rejected] branch -> branch (non-fast-forward)");
          return "";
        },
        workdir: "/unused",
        branch: BRANCH,
        description: "fix the app",
        remaining: null,
        stamp,
        contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
        publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
      })
    ).rejects.toThrow(/non-fast-forward/);
    expect(clearCalls).toBe(2);
    expect(await store.get(firstPrKey)).toBeUndefined();
  });

  test("definite push rejection with a persistently failing clear throws instead of stranding", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getBranchHeadSha"] = async () => {
      throw new Error("GitHub API GET /repos/kirmanak/demo/branches/x → 404: Not Found");
    };
    store.clear = async () => {
      throw new Error("ledger down");
    };
    const stamp = pushedRecord().stamp;
    await expect(
      publishPiFirstPrAfterCommit({
        ...unitCtx({ store, provenance, api: api as never, saves: [] }),
        runGit: async (args: string[]) => {
          if (args[0] === "rev-parse") return SHA_A;
          if (args[0] === "push") throw new Error("! [rejected] branch -> branch (non-fast-forward)");
          return "";
        },
        workdir: "/unused",
        branch: BRANCH,
        description: "fix the app",
        remaining: null,
        stamp,
        contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
        publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
      })
    ).rejects.toThrow(/could not be cleared/);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("push-attempted");
  });

  test("definite push rejection clears even when the branch proof read fails", async () => {
    for (const proofError of [
      () => new Error("GitHub API GET /repos/kirmanak/demo/branches/x → 500: boom"),
      () => rateLimitError(),
    ]) {
      const store = new MemoryPiFirstPrPublicationStore();
      const provenance = new MemoryProvenanceStore();
      const mutable = { createCalls: 0, scheduleCalls: 0 };
      const api = unitApi(mutable) as unknown as Record<string, unknown>;
      let branchReads = 0;
      api["getBranchHeadSha"] = async () => {
        branchReads += 1;
        if (branchReads === 1) {
          throw new Error("GitHub API GET /repos/kirmanak/demo/branches/x → 404: Not Found");
        }
        throw proofError();
      };
      const ctx = unitCtx({ store, provenance, api: api as never, saves: [] });
      await expect(
        publishPiFirstPrAfterCommit({
          ...ctx,
          runGit: async (args: string[]) => {
            if (args[0] === "rev-parse") return SHA_A;
            if (args[0] === "push") throw new Error("! [rejected] branch -> branch (non-fast-forward)");
            return "";
          },
          workdir: "/unused",
          branch: BRANCH,
          description: "fix the app",
          remaining: null,
          stamp: pushedRecord().stamp,
          contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
          publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
        })
      ).rejects.toThrow(/non-fast-forward/);
      // The definite rejection clears the record despite the failed proof
      // read, so the next attempt retries normally instead of stopping on
      // a `push-attempted` row whose branch is missing.
      expect(await store.get(firstPrKey)).toBeUndefined();
      expect(await resumePiFirstPrPublication(ctx)).toBeUndefined();
    }
  });

  test("uncertain push with a failing proof read stays push-attempted for proof", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    let branchReads = 0;
    api["getBranchHeadSha"] = async () => {
      branchReads += 1;
      if (branchReads === 1) {
        throw new Error("GitHub API GET /repos/kirmanak/demo/branches/x → 404: Not Found");
      }
      throw new Error("GitHub API GET /repos/kirmanak/demo/branches/x → 500: boom");
    };
    await expect(
      publishPiFirstPrAfterCommit({
        ...unitCtx({ store, provenance, api: api as never, saves: [] }),
        runGit: async (args: string[]) => {
          if (args[0] === "rev-parse") return SHA_A;
          if (args[0] === "push") throw new Error("connection reset while pushing");
          return "";
        },
        workdir: "/unused",
        branch: BRANCH,
        description: "fix the app",
        remaining: null,
        stamp: pushedRecord().stamp,
        contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
        publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
      })
    ).rejects.toThrow(/recheck inconclusive/);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("push-attempted");
  });

  test("lease loss before the branch read writes no record and saves no skip", async () => {
    const stamp = pushedRecord().stamp;
    const publishWith = async (args: {
      store: MemoryPiFirstPrPublicationStore;
      saves: unknown[];
      aborted: boolean;
      leaseHeld: boolean;
    }) => {
      const provenance = new MemoryProvenanceStore();
      const mutable = { createCalls: 0, scheduleCalls: 0 };
      const api = unitApi(mutable) as unknown as Record<string, unknown>;
      let branchReads = 0;
      api["getBranchHeadSha"] = async () => {
        branchReads += 1;
        return SHA_A;
      };
      let pushes = 0;
      const controller = new AbortController();
      if (args.aborted) controller.abort();
      let thrown: unknown;
      try {
        await publishPiFirstPrAfterCommit({
          ...unitCtx({
            store: args.store,
            provenance,
            api: api as never,
            saves: args.saves,
            revalidateLease: async () => args.leaseHeld,
          }),
          abortSignal: controller.signal,
          runGit: async (gitArgs: string[]) => {
            if (gitArgs[0] === "rev-parse") return SHA_A;
            if (gitArgs[0] === "push") pushes += 1;
            return "";
          },
          workdir: "/unused",
          branch: BRANCH,
          description: "fix the app",
          remaining: null,
          stamp,
          contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
          publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
        });
      } catch (err) {
        thrown = err;
      }
      return { thrown, branchReads, pushes };
    };

    // First case loses the lease via revalidate; second is already aborted
    // even though revalidate would still report the lease held.
    for (const scenario of [
      { aborted: false, leaseHeld: false },
      { aborted: true, leaseHeld: true },
    ]) {
      const store = new MemoryPiFirstPrPublicationStore();
      const saves: unknown[] = [];
      const { thrown, branchReads, pushes } = await publishWith({ store, saves, ...scenario });
      expect(String(thrown)).toContain("lease lost or cancelled");
      expect((thrown as { piAttempt?: unknown }).piAttempt).toEqual(stamp);
      expect(branchReads).toBe(0);
      expect(pushes).toBe(0);
      expect(saves).toEqual([]);
      expect(await store.get(firstPrKey)).toBeUndefined();
    }
  });

  test("lease loss during the competing-branch read writes no stopped record or skip", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    let branchReads = 0;
    api["getBranchHeadSha"] = async () => {
      branchReads += 1;
      return "b".repeat(40);
    };
    let leaseCalls = 0;
    let pushes = 0;
    const stamp = pushedRecord().stamp;
    let thrown: unknown;
    try {
      await publishPiFirstPrAfterCommit({
        ...unitCtx({
          store,
          provenance,
          api: api as never,
          saves,
          revalidateLease: async () => {
            leaseCalls += 1;
            return leaseCalls < 2;
          },
        }),
        runGit: async (gitArgs: string[]) => {
          if (gitArgs[0] === "rev-parse") return SHA_A;
          if (gitArgs[0] === "push") pushes += 1;
          return "";
        },
        workdir: "/unused",
        branch: BRANCH,
        description: "fix the app",
        remaining: null,
        stamp,
        contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
        publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
      });
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown)).toContain("lease lost or cancelled");
    expect((thrown as { piAttempt?: unknown }).piAttempt).toEqual(stamp);
    expect(branchReads).toBe(1);
    expect(pushes).toBe(0);
    expect(saves).toEqual([]);
    expect(await store.get(firstPrKey)).toBeUndefined();
  });

  test("competing branch with an active record throws the bounded retry and saves no skip", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord());
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getBranchHeadSha"] = async () => "b".repeat(40);
    let pushes = 0;
    let thrown: unknown;
    try {
      await publishPiFirstPrAfterCommit({
        ...unitCtx({ store, provenance, api: api as never, saves }),
        runGit: async (gitArgs: string[]) => {
          if (gitArgs[0] === "rev-parse") return SHA_A;
          if (gitArgs[0] === "push") pushes += 1;
          return "";
        },
        workdir: "/unused",
        branch: BRANCH,
        description: "fix the app",
        remaining: null,
        stamp: pushedRecord().stamp,
        contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
        publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
      });
    } catch (err) {
      thrown = err;
    }
    // The stopped-record create refused (same-generation active row): no
    // terminal skip is persisted, so the bounded retry can resume it.
    expect((thrown as Error)?.message ?? String(thrown)).toContain("could not be written");
    expect((thrown as Error)?.message ?? String(thrown)).toContain("phase=pushed");
    expect(pushes).toBe(0);
    expect(saves).toEqual([]);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("pushed");
  });

  test("competing branch with an older-generation active record preserves the verified push", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    const original = pushedRecord({ verifyNote: "verification passed: tests green" });
    await store.create(firstPrKey, original);
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getBranchHeadSha"] = async () => "b".repeat(40);
    let pushes = 0;
    let thrown: unknown;
    try {
      await publishPiFirstPrAfterCommit({
        // Generation 4 is strictly newer than the record's generation 3:
        // the `stopped` create must still refuse (create replaces only a
        // stopped row), throw the bounded retry, and leave the verified
        // record byte-for-byte intact for adoption on the retry.
        ...unitCtx({ store, provenance, api: api as never, saves, generation: 4 }),
        runGit: async (gitArgs: string[]) => {
          if (gitArgs[0] === "rev-parse") return SHA_A;
          if (gitArgs[0] === "push") pushes += 1;
          return "";
        },
        workdir: "/unused",
        branch: BRANCH,
        description: "fix the app",
        remaining: null,
        stamp: pushedRecord().stamp,
        contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
        publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
      });
    } catch (err) {
      thrown = err;
    }
    const message = (thrown as Error)?.message ?? String(thrown);
    expect(message).toContain("could not be written");
    expect(message).toContain("phase=pushed");
    expect(pushes).toBe(0);
    expect(saves).toEqual([]);
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("pushed");
    expect(row?.record?.generation).toBe(3);
    expect(row?.record?.jobId).toBe(999);
    expect(row?.record?.verifiedSha).toBe(SHA_A);
    expect(row?.record?.verifyNote).toBe(original.verifyNote);
    expect(row?.record?.contributors).toEqual(original.contributors);
  });

  test("competing branch create throw rereads and throws with the cause, saving no skip", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    store.create = async () => {
      throw new Error("ledger write exploded");
    };
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getBranchHeadSha"] = async () => "b".repeat(40);
    let pushes = 0;
    let thrown: unknown;
    try {
      await publishPiFirstPrAfterCommit({
        ...unitCtx({ store, provenance, api: api as never, saves }),
        runGit: async (gitArgs: string[]) => {
          if (gitArgs[0] === "rev-parse") return SHA_A;
          if (gitArgs[0] === "push") pushes += 1;
          return "";
        },
        workdir: "/unused",
        branch: BRANCH,
        description: "fix the app",
        remaining: null,
        stamp: pushedRecord().stamp,
        contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
        publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
      });
    } catch (err) {
      thrown = err;
    }
    const message = (thrown as Error)?.message ?? String(thrown);
    expect(message).toContain("could not be written");
    expect(message).toContain("phase=absent");
    expect(message).toContain("ledger write exploded");
    expect(pushes).toBe(0);
    expect(saves).toEqual([]);
    expect(await store.get(firstPrKey)).toBeUndefined();
  });

  test("lease loss after the stopped record lands saves no skip", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getBranchHeadSha"] = async () => "b".repeat(40);
    let leaseCalls = 0;
    const stamp = pushedRecord().stamp;
    let thrown: unknown;
    try {
      await publishPiFirstPrAfterCommit({
        ...unitCtx({
          store,
          provenance,
          api: api as never,
          saves,
          revalidateLease: async () => {
            leaseCalls += 1;
            return leaseCalls <= 2;
          },
        }),
        runGit: async (gitArgs: string[]) => (gitArgs[0] === "rev-parse" ? SHA_A : ""),
        workdir: "/unused",
        branch: BRANCH,
        description: "fix the app",
        remaining: null,
        stamp,
        contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
        publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
      });
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown)).toContain("lease lost or cancelled");
    expect((thrown as { piAttempt?: unknown }).piAttempt).toEqual(stamp);
    expect(saves).toEqual([]);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("stopped");
  });

  test("lease loss before the prepared write pushes nothing and writes no record", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    let branchReads = 0;
    api["getBranchHeadSha"] = async () => {
      branchReads += 1;
      return SHA_A;
    };
    let leaseCalls = 0;
    let pushes = 0;
    const stamp = pushedRecord().stamp;
    let thrown: unknown;
    try {
      await publishPiFirstPrAfterCommit({
        ...unitCtx({
          store,
          provenance,
          api: api as never,
          saves,
          revalidateLease: async () => {
            leaseCalls += 1;
            return leaseCalls < 2;
          },
        }),
        runGit: async (gitArgs: string[]) => {
          if (gitArgs[0] === "rev-parse") return SHA_A;
          if (gitArgs[0] === "push") pushes += 1;
          return "";
        },
        workdir: "/unused",
        branch: BRANCH,
        description: "fix the app",
        remaining: null,
        stamp,
        contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
        publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
      });
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown)).toContain("lease lost or cancelled");
    expect((thrown as { piAttempt?: unknown }).piAttempt).toEqual(stamp);
    expect(branchReads).toBe(1);
    expect(pushes).toBe(0);
    expect(saves).toEqual([]);
    expect(await store.get(firstPrKey)).toBeUndefined();
  });
});

describe("pi first-pr original-generation guards and edit handling", () => {
  test("same-generation transfer updates ownership once and stale expected owner/generation mutates nothing", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const original = pushedRecord();
    await store.create(firstPrKey, original);
    expect(
      await store.transfer(firstPrKey, {
        expectedJobId: 999,
        expectedGeneration: 3,
        expectedPhase: "pushed",
        jobId: 111,
        updatedAt: Date.now(),
      })
    ).toBe(true);
    const moved = await store.get(firstPrKey);
    expect(moved?.jobId).toBe(111);
    expect(moved?.record?.jobId).toBe(111);
    expect(moved?.record?.generation).toBe(3);
    expect(moved?.record?.phase).toBe("pushed");
    expect(moved?.record?.verifiedSha).toBe(original.verifiedSha);
    expect(moved?.record?.branch).toBe(original.branch);
    expect(moved?.record?.base).toBe(original.base);
    expect(moved?.record?.title).toBe(original.title);
    expect(moved?.record?.verifyNote).toBe(original.verifyNote);
    expect(moved?.record?.stamp).toEqual(original.stamp);
    expect(moved?.record?.contributors).toEqual(original.contributors);
    expect(moved?.record?.publisher).toEqual(original.publisher);
    // Stale expected owner/gen/phase can never transfer or mutate.
    const movedTransfer = { expectedPhase: "pushed" as const, jobId: 222, updatedAt: Date.now() };
    expect(await store.transfer(firstPrKey, { ...movedTransfer, expectedJobId: 999, expectedGeneration: 3 })).toBe(
      false
    );
    expect(await store.transfer(firstPrKey, { ...movedTransfer, expectedJobId: 111, expectedGeneration: 4 })).toBe(
      false
    );
    expect(
      await store.transfer(firstPrKey, {
        ...movedTransfer,
        expectedJobId: 111,
        expectedGeneration: 3,
        expectedPhase: "prepared",
      })
    ).toBe(false);
    const stale = { ...moved!.record!, title: "stale mutation" };
    expect(await store.transition(firstPrKey, { expected: ["pushed"], record: stale })).toBe(false);
    expect(
      await store.transition(firstPrKey, { expected: ["pushed"], record: { ...moved!.record!, jobId: 999 } })
    ).toBe(false);
    expect(
      await store.transition(firstPrKey, { expected: ["pushed"], record: { ...moved!.record!, generation: 4 } })
    ).toBe(false);
    // Deletions are guarded by phase and only clearable pre-push phases.
    expect(await store.clear(firstPrKey, { expected: ["pushed"], expectedJobId: 111, expectedGeneration: 3 })).toBe(
      false
    );
    expect(await store.clear(firstPrKey, { expected: ["prepared"], expectedJobId: 999, expectedGeneration: 3 })).toBe(
      false
    );
    expect(await store.clear(firstPrKey, { expected: ["prepared"], expectedJobId: 111, expectedGeneration: 4 })).toBe(
      false
    );
    expect((await store.get(firstPrKey))?.record?.phase).toBe("pushed");
    expect((await store.get(firstPrKey))?.record?.jobId).toBe(111);
  });

  test("creation phases cannot be deleted or demoted by phase validation", async () => {
    for (const phase of ["create-claimed", "created"] as const) {
      const store = new MemoryPiFirstPrPublicationStore();
      const record = pushedRecord({
        phase,
        ...(phase === "created" ? { prNumber: 21, prUrl: "https://github.com/kirmanak/demo/pull/21" } : {}),
      });
      await store.create(firstPrKey, record);
      expect(await store.clear(firstPrKey, { expected: [phase], expectedJobId: 999, expectedGeneration: 3 })).toBe(
        false
      );
      expect(await store.transition(firstPrKey, { expected: [phase], record: { ...record, phase: "stopped" } })).toBe(
        false
      );
      const row = await store.get(firstPrKey);
      expect(row?.record?.phase).toBe(phase);
      expect(row?.record?.verifiedSha).toBe(SHA_A);
    }
  });

  test("redelivered title/body change before claim stops without taking record ownership", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    await store.create(firstPrKey, pushedRecord());
    const result = await resumePiFirstPrPublication(
      unitCtx({ store, provenance, api: unitApi(mutable), saves: [], body: "changed delivery body" })
    );
    expect(result?.status).toBe("skipped");
    expect(JSON.stringify(result)).toContain("issue task changed");
    expect(JSON.stringify(result)).toContain(SHA_A);
    expect(JSON.stringify(result)).toContain(`ref=${BRANCH}`);
    expect(JSON.stringify(result)).toContain("base=main");
    expect(mutable.createCalls).toBe(0);
    const row = await store.get(firstPrKey);
    expect(row?.record?.jobId).toBe(999);
    expect(row?.record?.phase).toBe("stopped");
    expect(row?.record?.verifiedSha).toBe(SHA_A);
  });

  test("edits after a lost committed response keep create-claimed and report known pull details", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    const record = pushedRecord({ phase: "create-claimed", jobId: 111 });
    await store.create(firstPrKey, record);
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["listPulls"] = async () => [
      {
        number: 21,
        title: "Fix the thing",
        body: "Fixes #12",
        state: "open",
        html_url: "https://github.com/kirmanak/demo/pull/21",
        user: { login: "jumi" },
        head: { ref: BRANCH, sha: SHA_A, repo: { full_name: "kirmanak/demo" } },
        base: { ref: "main", sha: "base" },
        labels: [],
      },
    ];
    const result = await resumePiFirstPrPublication(
      unitCtx({
        store,
        provenance,
        api: api as never,
        saves,
        body: "changed delivery body after loss",
        title: "changed delivery title",
      })
    );
    expect(result?.status).toBe("skipped");
    expect(JSON.stringify(result)).toContain("phase=create-claimed");
    expect(JSON.stringify(result)).toContain("pull #21");
    expect(JSON.stringify(result)).toContain("manual reconciliation");
    expect(JSON.stringify(result)).toContain("ref=" + BRANCH);
    expect(JSON.stringify(result)).toContain(SHA_A);
    expect(JSON.stringify(result)).toContain("base=main");
    expect(mutable.createCalls).toBe(0);
    expect(mutable.scheduleCalls).toBe(0);
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("create-claimed");
    expect(row?.record?.jobId).toBe(111);
    expect(row?.record?.verifiedSha).toBe(SHA_A);
  });

  test("edits after durable creation still reverify and settle owned success once", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const record = pushedRecord({
      phase: "created",
      jobId: 111,
      prNumber: 21,
      prUrl: "https://github.com/kirmanak/demo/pull/21",
    });
    await store.create(firstPrKey, record);
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getRepoFile"] = async () => ({ found: true, content: "automerge: true\n" });
    api["getBranch"] = async () => ({
      protected: true,
      enableStatusCheck: true,
      requiredContexts: [JUMI_REVIEW_CONTEXT],
    });
    api["getRepo"] = async () => ({
      name: "demo",
      full_name: "kirmanak/demo",
      html_url: "https://github.com/kirmanak/demo",
      clone_url: "https://github.com/kirmanak/demo.git",
      default_branch: "main",
      owner: { login: "kirmanak" },
      allowAutoMerge: true,
      allowMergeCommit: true,
    });
    const result = await resumePiFirstPrPublication(
      unitCtx({
        store,
        provenance,
        api: api as never,
        saves: [],
        title: "changed delivery title after creation",
        body: "changed delivery body after creation",
      })
    );
    expect(result).toEqual({ status: "pr", htmlUrl: "https://github.com/kirmanak/demo/pull/21", prNumber: 21 });
    expect(mutable.createCalls).toBe(0);
    expect(mutable.scheduleCalls).toBe(1);
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("created");
    expect(row?.record?.jobId).toBe(111);
    expect(row?.record?.schedulingAttempted).toBe(true);
    const lookup = await provenance.lookupByHead("github", "kirmanak", "demo", SHA_A);
    expect(lookup.status).toBe("known");
    // A second resume never replays scheduling or provenance.
    const second = await resumePiFirstPrPublication(
      unitCtx({ store, provenance, api: api as never, saves: [], body: "another edit" })
    );
    expect(second).toEqual({ status: "pr", htmlUrl: "https://github.com/kirmanak/demo/pull/21", prNumber: 21 });
    expect(mutable.scheduleCalls).toBe(1);
    expect(mutable.createCalls).toBe(0);
  });

  test("ambiguous branch 404 is inconclusive and preserves push-attempted evidence", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord({ phase: "push-attempted" }));
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getBranchHeadSha"] = async () => {
      throw new Error("GitHub API GET /repos/kirmanak/demo/branches/x → 404: Not Found");
    };
    api["getRepo"] = async () => {
      throw new Error("GitHub API GET /repos/kirmanak/demo → 404: Not Found");
    };
    let thrown: unknown;
    try {
      await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves }));
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown)).toContain("phase=push-attempted");
    expect(String(thrown)).toContain(shaOrEmpty());
    expect(String(thrown)).toContain(`ref=${BRANCH}`);
    expect(String(thrown)).toContain("base=main");
    expect(String(thrown)).toContain("recheck inconclusive");
    expect(saves).toEqual([]);
    expect(mutable.createCalls).toBe(0);
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("push-attempted");
    expect(row?.record?.verifiedSha).toBe(SHA_A);
  });

  test("missing created pull fields retry instead of stopping or scheduling", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(
      firstPrKey,
      pushedRecord({
        phase: "created",
        jobId: 111,
        prNumber: 21,
        prUrl: "https://github.com/kirmanak/demo/pull/21",
      })
    );
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getPR"] = async () => ({}) as never;
    let thrown: unknown;
    try {
      await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves }));
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown)).toContain("phase=created");
    expect(String(thrown)).toContain("pull #21");
    expect(String(thrown)).toContain("details missing");
    expect(mutable.scheduleCalls).toBe(0);
    expect(mutable.createCalls).toBe(0);
    expect(saves).toEqual([]);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("created");
  });

  test("malformed native blocker entry retries without creating or stopping", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord({ jobId: 111 }));
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["listIssueDependencies"] = async () => [{ owner: "kirmanak", repo: "demo" }] as never;
    let thrown: unknown;
    try {
      await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves }));
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown)).toContain("phase=pushed");
    expect(String(thrown)).toContain("native blocker entry");
    expect(String(thrown)).toContain("recheck inconclusive");
    expect(mutable.createCalls).toBe(0);
    expect(saves).toEqual([]);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("pushed");
  });

  test("custom branch prefix: a closed blocker's open working PR on the custom branch blocks the create", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord({ jobId: 111, branch: WORK_BRANCH }));
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getRepoFile"] = async (_owner: string, repo: string) =>
      repo === "demo" ? { found: true, content: "branch_prefix: work\n" } : { found: false };
    api["listIssueDependencies"] = async (_owner: string, _repo: string, index: number) =>
      index === 12
        ? ([
            {
              owner: "kirmanak",
              repo: "demo",
              number: 7,
              title: "Blocked thing",
              state: "closed",
              html_url: "https://github.com/kirmanak/demo/issues/7",
              body: "",
              assignee: null,
              updated_at: "2026-05-23T00:00:00Z",
              created_at: "2026-05-23T00:00:00Z",
            },
          ] as never)
        : ([] as never);
    // The blocker is closed and its only open closer is a working PR on the
    // custom-prefix branch; its visible title/body carries no linkage. The
    // capped listOpenPulls read returns empty (a large repository truncates
    // past 2,000 open pulls) and must not prove the blocker resolved.
    api["listOpenPulls"] = async () => [] as never;
    let requestedState: string | undefined;
    api["listPulls"] = async (_owner: string, _repo: string, opts?: { state?: string }) => {
      requestedState = opts?.state;
      return [
        {
          number: 41,
          title: "Rework the widget",
          body: "A maintainer description with no visible keyword reference.",
          state: "open",
          merged: false,
          html_url: "https://github.com/kirmanak/demo/pull/41",
          user: { login: "jumi" },
          head: {
            ref: "work/issue-7-rework-the-widget",
            sha: "e".repeat(40),
            repo: { full_name: "kirmanak/demo", clone_url: "https://github.com/kirmanak/demo.git" },
          },
          base: { ref: "main", sha: "basesha" },
          created_at: "2026-05-23T00:00:00Z",
          updated_at: "2026-05-23T00:00:00Z",
          labels: [],
        },
      ];
    };
    const result = await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves }));
    expect(result?.status).toBe("skipped");
    expect(JSON.stringify(result)).toContain("blocked on #7");
    expect(requestedState).toBe("open");
    expect(mutable.createCalls).toBe(0);
    expect(mutable.scheduleCalls).toBe(0);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("stopped");
  });

  test("native blocker recheck treats unavailable complete listPulls as inconclusive even with listOpenPulls", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord({ jobId: 111 }));
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["listOpenPulls"] = async () => [] as never;
    api["listPulls"] = undefined;
    let thrown: unknown;
    try {
      await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves }));
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown)).toContain("phase=pushed");
    expect(String(thrown)).toContain("native blocker read is unavailable");
    expect(mutable.createCalls).toBe(0);
    expect(saves).toEqual([]);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("pushed");
  });

  test("custom branch prefix: a competing prior pull on a custom-prefix issue branch stops the create", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord({ jobId: 111, branch: WORK_BRANCH }));
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getRepoFile"] = async (_owner: string, repo: string) =>
      repo === "demo" ? { found: true, content: "branch_prefix: work\n" } : { found: false };
    api["listPulls"] = async () => [
      {
        number: 52,
        title: "Rework the widget",
        body: "A maintainer description with no visible keyword reference.",
        state: "open",
        merged: false,
        html_url: "https://github.com/kirmanak/demo/pull/52",
        user: { login: "jumi" },
        head: {
          ref: "work/issue-12-rework-the-widget",
          sha: "e".repeat(40),
          repo: { full_name: "kirmanak/demo", clone_url: "https://github.com/kirmanak/demo.git" },
        },
        base: { ref: "main", sha: "basesha" },
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
        labels: [],
      },
    ];
    const result = await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves }));
    expect(result?.status).toBe("skipped");
    expect(JSON.stringify(result)).toContain("prior pull #52");
    expect(mutable.createCalls).toBe(0);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("stopped");
  });

  test("custom branch prefix: a created pull linked only by its custom-prefix branch still settles", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(
      firstPrKey,
      pushedRecord({
        jobId: 111,
        branch: WORK_BRANCH,
        phase: "created",
        prNumber: 21,
        prUrl: "https://github.com/kirmanak/demo/pull/21",
      })
    );
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getRepoFile"] = async (_owner: string, repo: string) =>
      repo === "demo" ? { found: true, content: "branch_prefix: work\n" } : { found: false };
    const originalGetPR = api["getPR"] as (o: string, r: string, n: number) => Promise<Record<string, unknown>>;
    api["getPR"] = async (o: string, r: string, n: number) => {
      const pr = await originalGetPR(o, r, n);
      return {
        ...pr,
        title: "Rework the widget",
        body: "The visible linkage was edited out of the description.",
        head: { ...(pr.head as object), ref: WORK_BRANCH },
      };
    };
    const result = await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves }));
    expect(result).toEqual({ status: "pr", htmlUrl: "https://github.com/kirmanak/demo/pull/21", prNumber: 21 });
    expect(mutable.createCalls).toBe(0);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("created");
  });

  test("invalid repository settings behind a valid owner file retry before claim and never create", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord({ jobId: 111 }));
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getRepoFile"] = async (_owner: string, repo: string) => {
      if (repo === ".jumi") return { found: false };
      if (repo === "jumi-config") return { found: true, content: "automerge: true\n" };
      return { found: true, content: "bogus_key: true\n" };
    };
    let thrown: unknown;
    try {
      await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves }));
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown)).toContain("phase=pushed");
    expect(String(thrown)).toContain("recheck inconclusive");
    expect(String(thrown)).toContain("settings invalid");
    expect(mutable.createCalls).toBe(0);
    expect(saves).toEqual([]);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("pushed");
  });

  test("repository settings unreadable behind a valid owner file retry before claim and never create", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord({ jobId: 111 }));
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getRepoFile"] = async (_owner: string, repo: string) => {
      if (repo === ".jumi") return { found: false };
      if (repo === "jumi-config") return { found: true, content: "automerge: true\n" };
      throw new Error("GitHub API GET /repos/kirmanak/demo/contents/.jumi.yml \u2192 500: boom");
    };
    let thrown: unknown;
    try {
      await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves }));
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown)).toContain("phase=pushed");
    expect(String(thrown)).toContain("recheck inconclusive");
    expect(String(thrown)).toContain("settings unreadable");
    expect(mutable.createCalls).toBe(0);
    expect(saves).toEqual([]);
    expect((await store.get(firstPrKey))?.record?.phase).toBe("pushed");
  });

  test("pre-model closing-policy read refuses invalid repository settings as a bounded retry", async () => {
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getRepoFile"] = async (_owner: string, repo: string) => {
      if (repo === ".jumi") return { found: false };
      if (repo === "jumi-config") return { found: true, content: "automerge: true\n" };
      return { found: true, content: "bogus_key: true\n" };
    };
    let thrown: unknown;
    try {
      await resolvePiFirstPrClosingKeywordBeforeModel({
        api: api as never,
        owner: "kirmanak",
        repo: "demo",
        defaultBranch: "main",
        applicable: true,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(EngineFailedError);
    expect((thrown as EngineFailedError).infra).toBe(true);
    expect(String(thrown)).toContain("closing policy unreadable");
    expect(String(thrown)).toContain("settings invalid");
    expect(mutable.createCalls).toBe(0);
  });

  test("lost create with empty post-submit history stops for manual reconciliation once", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord({ jobId: 111 }));
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["listPulls"] = async () => [];
    api["createPullRequest"] = async () => {
      mutable.createCalls += 1;
      throw new Error("GitHub API POST /repos/kirmanak/demo/pulls → 422: A pull request already exists");
    };
    const result = await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves }));
    expect(result?.status).toBe("skipped");
    expect(JSON.stringify(result)).toContain("phase=create-claimed");
    expect(JSON.stringify(result)).toContain("no matching pull was found");
    expect(JSON.stringify(result)).toContain("never authorizes another create");
    expect(JSON.stringify(result)).toContain("pull request already exists");
    expect(mutable.createCalls).toBe(1);
    expect(mutable.scheduleCalls).toBe(0);
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("create-claimed");
    expect(row?.record?.prNumber).toBeUndefined();
    // A later delivery stops again without a second POST.
    const retry = await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves }));
    expect(retry?.status).toBe("skipped");
    expect(mutable.createCalls).toBe(1);
  });

  test("duplicate create error honors a concurrent durable completion", async () => {
    const store = new MemoryPiFirstPrPublicationStore();
    const provenance = new MemoryProvenanceStore();
    const mutable = { createCalls: 0, scheduleCalls: 0 };
    const saves: unknown[] = [];
    await store.create(firstPrKey, pushedRecord({ jobId: 111 }));
    const api = unitApi(mutable) as unknown as Record<string, unknown>;
    api["getRepoFile"] = async () => ({ found: true, content: "automerge: true\n" });
    api["getBranch"] = async () => ({
      protected: true,
      enableStatusCheck: true,
      requiredContexts: [JUMI_REVIEW_CONTEXT],
    });
    api["getRepo"] = async () => ({
      name: "demo",
      full_name: "kirmanak/demo",
      html_url: "https://github.com/kirmanak/demo",
      clone_url: "https://github.com/kirmanak/demo.git",
      default_branch: "main",
      owner: { login: "kirmanak" },
      allowAutoMerge: true,
      allowMergeCommit: true,
    });
    api["listPulls"] = async () => [];
    api["createPullRequest"] = async () => {
      mutable.createCalls += 1;
      const current = await store.get(firstPrKey);
      await store.transition(firstPrKey, {
        expected: ["create-claimed"],
        record: {
          ...current!.record!,
          phase: "created",
          prNumber: 21,
          prUrl: "https://github.com/kirmanak/demo/pull/21",
          updatedAt: Date.now(),
        },
      });
      throw new Error("GitHub API POST /repos/kirmanak/demo/pulls → 422: A pull request already exists");
    };
    const result = await resumePiFirstPrPublication(unitCtx({ store, provenance, api: api as never, saves }));
    expect(result).toEqual({ status: "pr", htmlUrl: "https://github.com/kirmanak/demo/pull/21", prNumber: 21 });
    expect(mutable.createCalls).toBe(1);
    expect(mutable.scheduleCalls).toBe(1);
    const row = await store.get(firstPrKey);
    expect(row?.record?.phase).toBe("created");
    expect(row?.record?.prNumber).toBe(21);
    expect(row?.record?.prUrl).toBe("https://github.com/kirmanak/demo/pull/21");
  });
});

function shaOrEmpty(): string {
  return SHA_A;
}
