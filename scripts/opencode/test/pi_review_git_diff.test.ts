import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { makeReviewApi } from "../src/forge_fake.ts";
import { type PiJobSeams, runPiReviewJob } from "../src/pi_jobs.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import type { PullFile } from "../src/ports.ts";
import { fillMissingVerdictPatches } from "../src/review_hunks.ts";
import { ReviewVerdictStore } from "../src/review_verdict_store.ts";
import { type GitRunner, runGit } from "../src/workspace.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs } from "./harness/temp.ts";

function gitEnv(): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Jumi Test",
    GIT_AUTHOR_EMAIL: "jumi@example.test",
    GIT_COMMITTER_NAME: "Jumi Test",
    GIT_COMMITTER_EMAIL: "jumi@example.test",
  };
}

function gitSync(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: gitEnv() });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${proc.exitCode}): ${String(proc.stderr)}`);
  }
  return String(proc.stdout).trim();
}

function numberedLines(count: number): string {
  return `${Array.from({ length: count }, (_, i) => `line ${String(i + 1).padStart(2, "0")}`).join("\n")}\n`;
}

function replacementLines(count: number, replacements: Record<number, string>): string {
  return `${Array.from({ length: count }, (_, i) => replacements[i + 1] ?? `line ${String(i + 1).padStart(2, "0")}`).join("\n")}\n`;
}

/**
 * Divergent history: `feature` branches from the base commit, while the base
 * branch (pinned as `jumi/target`) advances with unrelated changes after the
 * split. Merge base is therefore neither `jumi/target` nor `HEAD`.
 */
async function makeDivergentRepo(repo: string): Promise<{ head: string; base: string }> {
  await mkdir(join(repo, "src"), { recursive: true });
  await mkdir(join(repo, "old"), { recursive: true });
  await mkdir(join(repo, "img"), { recursive: true });
  gitSync(repo, ["init", "-b", "main"]);
  gitSync(repo, ["config", "user.name", "Jumi Test"]);
  gitSync(repo, ["config", "user.email", "jumi@example.test"]);
  gitSync(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(join(repo, "src", "mod.ts"), numberedLines(24));
  await writeFile(join(repo, "src", "base-only.ts"), "base one\nbase two\n");
  await writeFile(join(repo, "src", "unlisted.ts"), "unlisted base\n");
  await writeFile(join(repo, "src", "fail.ts"), "fail base\n");
  await writeFile(join(repo, "old", "name.ts"), "alpha\nbeta\ngamma\n");
  await writeFile(join(repo, "img", "logo.bin"), Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]));
  await writeFile(join(repo, "star*.txt"), "old star\n");
  await writeFile(join(repo, "star1.txt"), "old star1\n");
  gitSync(repo, ["add", "-A"]);
  gitSync(repo, ["commit", "-qm", "base"]);
  gitSync(repo, ["checkout", "-q", "-b", "feature"]);
  await writeFile(join(repo, "src", "mod.ts"), replacementLines(24, { 3: "THREE HEAD" }));
  await writeFile(join(repo, "src", "added.ts"), "added first\nadded second\n");
  await writeFile(join(repo, "src", "unlisted.ts"), "unlisted head\n");
  await writeFile(join(repo, "src", "fail.ts"), "fail head\n");
  await rename(join(repo, "old", "name.ts"), join(repo, "old", "name-renamed.ts"));
  await writeFile(join(repo, "img", "logo.bin"), Buffer.from([0, 9, 8, 7, 6, 5, 4, 3]));
  await writeFile(join(repo, "star*.txt"), "new star\n");
  await writeFile(join(repo, "star1.txt"), "new star1\n");
  gitSync(repo, ["add", "-A"]);
  gitSync(repo, ["commit", "-qm", "head"]);
  gitSync(repo, ["checkout", "-q", "main"]);
  await writeFile(join(repo, "src", "mod.ts"), replacementLines(24, { 15: "FIFTEEN BASE" }));
  await writeFile(join(repo, "src", "base-only.ts"), "BASE ONLY CHANGED\nbase two\n");
  gitSync(repo, ["add", "-A"]);
  gitSync(repo, ["commit", "-qm", "base advance"]);
  gitSync(repo, ["branch", "-f", "jumi/target", "HEAD"]);
  gitSync(repo, ["checkout", "-q", "feature"]);
  return { head: gitSync(repo, ["rev-parse", "HEAD"]), base: gitSync(repo, ["rev-parse", "jumi/target"]) };
}

function file(filename: string, overrides: Partial<PullFile> = {}): PullFile {
  return { filename, status: "modified", additions: 1, deletions: 1, changes: 2, ...overrides };
}

function listing(): PullFile[] {
  return [
    file("src/mod.ts"),
    file("src/added.ts", { status: "added", additions: 2, deletions: 0, changes: 2 }),
    file("img/logo.bin"),
    file("old/name-renamed.ts", { status: "renamed", previous_filename: "old/name.ts" }),
    file("src/base-only.ts"),
    file("star*.txt"),
  ];
}

function fakeGit(overrides: (args: string[]) => Promise<string> | string | undefined): {
  git: GitRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  const git: GitRunner = async (args, opts) => {
    calls.push(args);
    const custom = overrides(args);
    if (custom !== undefined) return await custom;
    return runGit(args, opts);
  };
  return { git, calls };
}

describe("parent-side verdict hunk evidence", () => {
  test("real divergent history validates PR head lines and rejects base-only, distant and unlisted paths", async () => {
    await withTempDirs(["jumi-pi-hunks-"], async (root) => {
      const repo = join(root!, "repo");
      await makeDivergentRepo(repo);
      const out = await fillMissingVerdictPatches({
        git: runGit,
        cwd: repo,
        env: gitEnv(),
        changedFiles: listing(),
      });
      const store = new ReviewVerdictStore({ changedFiles: out });
      expect(store.addFinding({ path: "src/mod.ts", line: 3, severity: "risk", body: "modified head line" }).ok).toBe(
        true
      );
      expect(store.addFinding({ path: "src/added.ts", line: 1, severity: "risk", body: "added line one" }).ok).toBe(
        true
      );
      for (const [path, line] of [
        ["src/mod.ts", 20],
        ["src/mod.ts", 15],
        ["src/base-only.ts", 1],
      ] as const) {
        const rejected = store.addFinding({ path, line, severity: "risk", body: "outside" });
        expect(rejected.ok).toBe(false);
        if (!rejected.ok) {
          expect(rejected.error).toMatch(/line outside hunks/);
          expect(rejected.error).toMatch(/no path and line/);
        }
      }
      const unlisted = store.addFinding({ path: "src/unlisted.ts", line: 1, severity: "risk", body: "unlisted" });
      expect(unlisted.ok).toBe(false);
      if (!unlisted.ok) expect(unlisted.error).toMatch(/path not in pull/);
      expect(store.addFinding({ severity: "risk", body: "unlocated still works" }).ok).toBe(true);
      expect(out.find((item) => item.filename === "src/added.ts")?.patch).toContain("+added first");
      expect(out.find((item) => item.filename === "src/unlisted.ts")).toBeUndefined();
    });
  });

  test("supplied nonempty GitHub patch wins; empty GitHub patch gets parent evidence", async () => {
    await withTempDirs(["jumi-pi-hunks-"], async (root) => {
      const repo = join(root!, "repo");
      await makeDivergentRepo(repo);
      const supplied = "@@ -10,2 +10,2 @@\n context\n-old\n+new";
      const { git, calls } = fakeGit(() => undefined);
      const out = await fillMissingVerdictPatches({
        git,
        cwd: repo,
        env: gitEnv(),
        changedFiles: [
          file("src/mod.ts", { patch: supplied }),
          file("src/fail.ts", { patch: "" }),
          file("src/added.ts", { status: "added", additions: 2, deletions: 0, changes: 2, patch: "" }),
        ],
      });
      const store = new ReviewVerdictStore({ changedFiles: out });
      expect(out.find((item) => item.filename === "src/mod.ts")?.patch).toBe(supplied);
      expect(store.addFinding({ path: "src/mod.ts", line: 11, severity: "risk", body: "supplied anchor" }).ok).toBe(
        true
      );
      expect(store.addFinding({ path: "src/mod.ts", line: 3, severity: "risk", body: "git line ignored" }).ok).toBe(
        false
      );
      expect(
        store.addFinding({ path: "src/fail.ts", line: 1, severity: "risk", body: "empty patch fallback" }).ok
      ).toBe(true);
      expect(store.addFinding({ path: "src/added.ts", line: 1, severity: "risk", body: "added line one" }).ok).toBe(
        true
      );
      expect(calls).toHaveLength(2);
      expect(calls.some((args) => args.includes(":(literal)src/fail.ts"))).toBe(true);
      expect(calls.some((args) => args.includes(":(literal)src/added.ts"))).toBe(true);
      expect(calls.some((args) => args.includes(":(literal)src/mod.ts"))).toBe(false);
    });
  });

  test("hunkless binary, pure rename, empty diff and literal paths keep other files usable", async () => {
    await withTempDirs(["jumi-pi-hunks-"], async (root) => {
      const repo = join(root!, "repo");
      await makeDivergentRepo(repo);
      const { git, calls } = fakeGit(() => undefined);
      const out = await fillMissingVerdictPatches({
        git,
        cwd: repo,
        env: gitEnv(),
        changedFiles: listing(),
      });
      const store = new ReviewVerdictStore({ changedFiles: out });
      for (const path of ["img/logo.bin", "old/name-renamed.ts", "src/base-only.ts"]) {
        const rejected = store.addFinding({ path, line: 1, severity: "risk", body: "unsupported" });
        expect(rejected.ok).toBe(false);
        if (!rejected.ok) {
          expect(rejected.error).toMatch(/line outside hunks/);
          expect(rejected.error).toMatch(/no path and line/);
        }
      }
      expect(store.addFinding({ path: "src/mod.ts", line: 3, severity: "risk", body: "still usable" }).ok).toBe(true);
      expect(store.addFinding({ severity: "risk", body: "unlocated" }).ok).toBe(true);
      expect(out.find((item) => item.filename === "img/logo.bin")?.patch).toContain("Binary files");
      expect(out.find((item) => item.filename === "old/name-renamed.ts")?.patch).not.toContain("@@");
      expect(calls.some((args) => args.includes(":(literal)star*.txt"))).toBe(true);
      expect(out.find((item) => item.filename === "star*.txt")?.patch).not.toContain("star1.txt");
    });
  });

  test("pure rename resolves its old path when the forge omits previous_filename", async () => {
    await withTempDirs(["jumi-pi-hunks-"], async (root) => {
      const repo = join(root!, "repo");
      await makeDivergentRepo(repo);
      const out = await fillMissingVerdictPatches({
        git: runGit,
        cwd: repo,
        env: gitEnv(),
        changedFiles: [file("old/name-renamed.ts", { status: "renamed" })],
      });
      const store = new ReviewVerdictStore({ changedFiles: out });
      const rejected = store.addFinding({
        path: "old/name-renamed.ts",
        line: 1,
        severity: "risk",
        body: "content-free rename has no hunks",
      });
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.error).toMatch(/line outside hunks/);
    });
  });

  test("per-file comparison failure or exception leaves only that file unanchored and a fresh attempt recovers", async () => {
    await withTempDirs(["jumi-pi-hunks-"], async (root) => {
      const repo = join(root!, "repo");
      await makeDivergentRepo(repo);
      const failure = fakeGit((args) => {
        if (!args.includes(":(literal)src/fail.ts")) return undefined;
        return Promise.reject(new Error("comparison failed for src/fail.ts"));
      });
      const first = await fillMissingVerdictPatches({
        git: failure.git,
        cwd: repo,
        env: gitEnv(),
        changedFiles: [file("src/fail.ts"), file("src/added.ts")],
      });
      const firstStore = new ReviewVerdictStore({ changedFiles: first });
      expect(first.map((item) => item.filename)).toEqual(["src/fail.ts", "src/added.ts"]);
      expect(firstStore.addFinding({ path: "src/fail.ts", line: 1, severity: "risk", body: "failed" }).ok).toBe(false);
      expect(firstStore.addFinding({ path: "src/added.ts", line: 1, severity: "risk", body: "usable" }).ok).toBe(true);
      expect(firstStore.addFinding({ severity: "risk", body: "unlocated" }).ok).toBe(true);
      // A fresh attempt reevaluates the comparison and recovers the missing evidence.
      const second = await fillMissingVerdictPatches({
        git: runGit,
        cwd: repo,
        env: gitEnv(),
        changedFiles: [file("src/fail.ts"), file("src/added.ts")],
      });
      const secondStore = new ReviewVerdictStore({ changedFiles: second });
      expect(secondStore.addFinding({ path: "src/fail.ts", line: 1, severity: "risk", body: "recovered" }).ok).toBe(
        true
      );
    });
  });

  test("a thrown comparison and an unavailable comparison leave files unanchored without failing others", async () => {
    await withTempDirs(["jumi-pi-hunks-"], async (root) => {
      const repo = join(root!, "repo");
      await makeDivergentRepo(repo);
      const throwing: GitRunner = () => {
        throw new Error("sync comparison exception");
      };
      const out = await fillMissingVerdictPatches({
        git: throwing,
        cwd: repo,
        env: gitEnv(),
        changedFiles: [file("src/fail.ts"), file("src/mod.ts", { patch: "@@ -1,1 +1,1 @@\n-a\n+b" })],
      });
      const store = new ReviewVerdictStore({ changedFiles: out });
      expect(store.addFinding({ path: "src/fail.ts", line: 1, severity: "risk", body: "no evidence" }).ok).toBe(false);
      expect(store.addFinding({ path: "src/mod.ts", line: 1, severity: "risk", body: "supplied stays" }).ok).toBe(true);
      expect(store.addFinding({ severity: "risk", body: "unlocated" }).ok).toBe(true);
      // An empty successful file list supplies no anchors and starts no fallback.
      const calls: string[][] = [];
      const spy: GitRunner = async (args) => {
        calls.push(args);
        return "";
      };
      const empty = await fillMissingVerdictPatches({
        git: spy,
        cwd: repo,
        env: gitEnv(),
        changedFiles: [],
      });
      expect(empty).toEqual([]);
      expect(calls).toHaveLength(0);
    });
  });
});

// --- Scripted Pi review against a recording Gitea forge ----------------------

const ZEN = "https://opencode.ai/zen/v1";

function catalog(): PiProfileCatalog {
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
      scopes: ["public", "private"],
    },
  };
}

type ScriptStep =
  | { tool: string; args: Record<string, unknown> }
  | { text: string }
  | { providerError: { status?: number; errorMessage: string } };

async function makeLoopback(steps: ScriptStep[]) {
  const queue = [...steps];
  const api = {
    streamSimple(
      model: never,
      _context: never,
      streamOptions?: { onResponse?: (r: unknown, m: unknown) => unknown; onErrorResponse?: (r: unknown) => unknown }
    ) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        const next: ScriptStep = queue.shift() ?? { text: "done" };
        if ("providerError" in next) {
          const spec = next.providerError;
          const status = spec.status ?? 500;
          const headers = new Headers();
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
    id: "jumi-pi-hunks-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-hunks-loopback",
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
  const model = runtime.getModel("jumi-pi-hunks-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const };
}

let restoreUnsandboxed: (() => void) | undefined;
afterEach(() => {
  restoreUnsandboxed?.();
  restoreUnsandboxed = undefined;
});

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

async function runScriptedPiReview(opts: {
  repo: string;
  head: string;
  base: string;
  files: PullFile[];
  steps: ScriptStep[][];
  routes?: string[];
  forgeKind?: "gitea" | "github";
  onPublish?: (saved: Array<Record<string, unknown>>) => void;
  persist?: (row: Record<string, unknown>) => Promise<void>;
  getPRFiles?: () => Promise<PullFile[]>;
}): Promise<{
  result: Awaited<ReturnType<typeof runPiReviewJob>>;
  api: ReturnType<typeof makeReviewApi>;
  saved: Array<Record<string, unknown>>;
  seen: string[];
}> {
  const saved: Array<Record<string, unknown>> = [];
  const seen: string[] = [];
  const routes = opts.routes ?? ["route-a"];
  const api = makeReviewApi({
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
      head: { ref: "feature", sha: opts.head, repo: { full_name: "o/r", clone_url: "https://example/o/r.git" } },
      base: { ref: "main", sha: opts.base },
      merged: false,
      created_at: "",
      updated_at: "",
    }),
    getPRFiles:
      opts.getPRFiles ??
      (async () => {
        return opts.files;
      }),
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
    createPullReview: async (_owner, _repo, _index, review) => {
      opts.onPublish?.(saved);
      return { id: 1, ...(review as object) };
    },
  });
  const seams: PiJobSeams = {
    sandboxAvailable: true,
    workdirForReview: opts.repo,
    sessionDepsFor: async (route) => {
      seen.push(route.name);
      const index = routes.indexOf(route.name);
      return makeLoopback(opts.steps[index] ?? []);
    },
  };
  const result = await runPiReviewJob({
    owner: "o",
    repo: "r",
    prNumber: 7,
    headSha: opts.head,
    config: reviewConfig(opts.repo),
    api: api as never,
    deployment: { mode: "pi" as const, catalog: catalog(), allowlist: routes },
    forgeKind: opts.forgeKind ?? "gitea",
    persist: async (row) => {
      const record = row as unknown as Record<string, unknown>;
      if (opts.persist) await opts.persist(record);
      else saved.push(record);
    },
    seams,
  });
  return { result, api, saved, seen };
}

describe("pi review hunk evidence against a recording Gitea forge", () => {
  test("located risk and failure verdict publish inline, save before publish, and fail the check", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-hunks-"], async (root) => {
      const repo = join(root!, "repo");
      const { head, base } = await makeDivergentRepo(repo);
      let savedAtPublish: Array<Record<string, unknown>> | undefined;
      const { result, api, saved } = await runScriptedPiReview({
        repo,
        head,
        base,
        files: [file("src/mod.ts"), file("src/added.ts", { status: "added" })],
        steps: [
          [
            {
              tool: "jumi_add_finding",
              args: { path: "src/mod.ts", line: 3, severity: "risk", title: "race", body: "retry race" },
            },
            { tool: "jumi_set_verdict", args: { state: "failure", reason: "1 risk" } },
          ],
        ],
        onPublish: (snapshot) => {
          savedAtPublish = [...snapshot];
        },
      });
      expect(result.status).toBe("posted");
      expect(savedAtPublish).toHaveLength(1);
      expect(savedAtPublish?.[0]?.markdown).toContain("src/mod.ts:3: 🟡 risk:");
      expect(savedAtPublish?.[0]?.runner).toBe("pi:route-a");
      expect(savedAtPublish?.[0]?.record).toBeDefined();
      expect(savedAtPublish?.[0]?.piAttempt).toBeDefined();
      expect(saved).toHaveLength(1);
      const reviews = api.callsTo("createPullReview");
      const inline = reviews.find(
        (call) =>
          Array.isArray((call.args[3] as { comments?: unknown[] }).comments) &&
          (call.args[3] as { comments: unknown[] }).comments.length > 0
      );
      expect(inline).toBeDefined();
      if (!inline) throw new Error("inline review missing");
      const comments = (inline.args[3] as { comments: Array<{ path?: string; new_position?: number; body?: string }> })
        .comments;
      expect(comments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "src/mod.ts", new_position: 3, body: expect.stringContaining("retry race") }),
        ])
      );
      const statuses = api.callsTo("createCommitStatus");
      const finalStatus = statuses.at(-1)?.args[3] as { state?: string; description?: string } | undefined;
      expect(finalStatus?.state).toBe("failure");
      expect(finalStatus?.description).toContain("1 risk");
      const issueComments = api.callsTo("createIssueComment");
      expect(issueComments).toHaveLength(0);
    });
  });

  test("route handoff keeps equivalent hunk evidence and never publishes the abandoned finding", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-hunks-"], async (root) => {
      const repo = join(root!, "repo");
      const { head, base } = await makeDivergentRepo(repo);
      const { result, api, saved, seen } = await runScriptedPiReview({
        repo,
        head,
        base,
        routes: ["route-a", "route-b"],
        files: [file("src/mod.ts"), file("src/added.ts", { status: "added" })],
        steps: [
          [
            {
              tool: "jumi_add_finding",
              args: {
                path: "src/mod.ts",
                line: 3,
                severity: "risk",
                title: "ABANDONED-FINDING-1346",
                body: "ABANDONED-FINDING-1346",
              },
            },
            { providerError: { status: 503, errorMessage: "Service unavailable: transient 503" } },
          ],
          [
            {
              tool: "jumi_add_finding",
              args: { path: "src/added.ts", line: 1, severity: "risk", title: "kept", body: "kept finding" },
            },
            { tool: "jumi_set_verdict", args: { state: "failure", reason: "1 risk" } },
          ],
        ],
      });
      expect(result.status).toBe("posted");
      expect(seen).toEqual(["route-a", "route-b"]);
      expect(saved).toHaveLength(1);
      expect(saved[0]?.runner).toBe("pi:route-b");
      const markdown = String(saved[0]?.markdown ?? "");
      expect(markdown).toContain("src/added.ts:1: 🟡 risk:");
      expect(markdown).not.toContain("ABANDONED-FINDING-1346");
      const reviews = api.callsTo("createPullReview");
      const comments = reviews.flatMap(
        (call) => (call.args[3] as { comments?: Array<{ path?: string; new_position?: number }> }).comments ?? []
      );
      expect(comments.some((comment) => comment.path === "src/added.ts" && comment.new_position === 1)).toBe(true);
      expect(JSON.stringify(reviews)).not.toContain("ABANDONED-FINDING-1346");
      expect(JSON.stringify(api.callsTo("createIssueComment"))).not.toContain("ABANDONED-FINDING-1346");
    });
  });

  test("a GitHub file with an empty patch accepts a modified head line and line 1 of an added file", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-hunks-"], async (root) => {
      const repo = join(root!, "repo");
      const { head, base } = await makeDivergentRepo(repo);
      const { result, api, saved } = await runScriptedPiReview({
        repo,
        head,
        base,
        forgeKind: "github",
        files: [
          file("src/mod.ts", { patch: "" }),
          file("src/added.ts", { status: "added", additions: 2, deletions: 0, changes: 2, patch: "" }),
        ],
        steps: [
          [
            {
              tool: "jumi_add_finding",
              args: { path: "src/mod.ts", line: 3, severity: "risk", title: "mod", body: "modified head line" },
            },
            {
              tool: "jumi_add_finding",
              args: { path: "src/added.ts", line: 1, severity: "risk", title: "added", body: "added line one" },
            },
            { tool: "jumi_set_verdict", args: { state: "failure", reason: "2 risks" } },
          ],
        ],
      });
      expect(result.status).toBe("posted");
      const markdown = String(saved[0]?.markdown ?? "");
      expect(markdown).toContain("src/mod.ts:3: 🟡 risk:");
      expect(markdown).toContain("src/added.ts:1: 🟡 risk:");
      const reviews = api.callsTo("createPullReview");
      const comments = reviews.flatMap(
        (call) => (call.args[3] as { comments?: Array<{ path?: string; new_position?: number }> }).comments ?? []
      );
      expect(comments.some((comment) => comment.path === "src/mod.ts" && comment.new_position === 3)).toBe(true);
      expect(comments.some((comment) => comment.path === "src/added.ts" && comment.new_position === 1)).toBe(true);
    });
  });

  test("an unlocated finding still works when the checkout has no comparison evidence", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-hunks-"], async (root) => {
      const repo = join(root!, "plain");
      await mkdir(repo, { recursive: true });
      const { result, api, saved } = await runScriptedPiReview({
        repo,
        head: "headsha",
        base: "basesha",
        files: [file("src/mod.ts")],
        steps: [
          [
            { tool: "jumi_add_finding", args: { severity: "risk", title: "unlocated", body: "unlocated finding" } },
            { tool: "jumi_set_verdict", args: { state: "failure", reason: "1 risk" } },
          ],
        ],
      });
      expect(result.status).toBe("posted");
      expect(String(saved[0]?.markdown ?? "")).toContain("🟡 risk: unlocated");
      expect(saved[0]?.runner).toBe("pi:route-a");
      const statuses = api.callsTo("createCommitStatus");
      expect((statuses.at(-1)?.args[3] as { state?: string } | undefined)?.state).toBe("failure");
    });
  });

  test("a failed save withholds forge publication", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-hunks-"], async (root) => {
      const repo = join(root!, "repo");
      const { head, base } = await makeDivergentRepo(repo);
      let error: unknown;
      let published = 0;
      try {
        await runScriptedPiReview({
          repo,
          head,
          base,
          files: [file("src/mod.ts")],
          steps: [
            [
              {
                tool: "jumi_add_finding",
                args: { path: "src/mod.ts", line: 3, severity: "risk", title: "race", body: "retry race" },
              },
              { tool: "jumi_set_verdict", args: { state: "failure", reason: "1 risk" } },
            ],
          ],
          onPublish: () => {
            published += 1;
          },
          persist: async () => {
            throw new Error("cannot save result for job 1");
          },
        });
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("cannot save result");
      expect(published).toBe(0);
    });
  });

  test("file-list failure stops preparation, propagates once, and starts no session or publication", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-hunks-"], async (root) => {
      const repo = join(root!, "plain");
      await mkdir(repo, { recursive: true });
      let listCalls = 0;
      let error: unknown;
      try {
        await runScriptedPiReview({
          repo,
          head: "headsha",
          base: "basesha",
          files: [],
          steps: [[{ tool: "jumi_set_verdict", args: { state: "success" } }]],
          getPRFiles: async () => {
            listCalls++;
            throw new Error("forge file list failed");
          },
        });
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("forge file list failed");
      expect(listCalls).toBe(1);
    });
  });
});
