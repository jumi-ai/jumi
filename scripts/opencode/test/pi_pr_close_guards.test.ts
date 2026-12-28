import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { makeIssueApi } from "../src/forge_fake.ts";
import { type PiJobSeams, runPiWorkerJob } from "../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../src/pi_opencode_go.ts";
import {
  fetchPrHeadWithCloseRecheck,
  guardAndPushPiWorkerBranch,
  PiClosedPrSkip,
  piClosedPrReason,
  resolvePrHeadForPiCheckout,
} from "../src/pi_pr_close.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import type { IssueApi } from "../src/ports.ts";
import { MemoryPushConfirmStore } from "../src/push_confirm.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeIssueJob, makeWorkerConfig } from "./fixtures.ts";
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
              type: `toolCall`,
              id: `call-${Date.now()}-${Math.random()}`,
              name: (next as { tool: string; args: Record<string, unknown> }).tool,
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
    id: "jumi-pi-close-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback-1",
        api: "openai-completions",
        provider: "jumi-pi-close-loopback",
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
  const model = runtime.getModel("jumi-pi-close-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

function loopbackSeams(steps: ScriptStep[]): PiJobSeams {
  return {
    sandboxAvailable: true,
    sessionDepsFor: async () => {
      const { runtime, model } = await makeLoopback(steps);
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
    },
  };
}

import { withEnv } from "./harness/env.ts";

function git(cwd: string, args: string[], env?: Record<string, string>): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: (env ?? process.env) as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
}

function refExists(cwd: string, ref: string, env?: Record<string, string>): boolean {
  const proc = Bun.spawnSync([`git`, `show-ref`, `--verify`, ref], {
    cwd,
    stdout: `pipe`,
    stderr: `pipe`,
    env: (env ?? process.env) as Record<string, string>,
  });
  return proc.exitCode === 0;
}

function gitOut(cwd: string, args: string[], env?: Record<string, string>): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: (env ?? process.env) as Record<string, string>,
  });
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
  git(seed, ["checkout", "-qb", "feature"]);
  git(process.cwd(), ["clone", "-q", "--bare", seed, bare]);
}

function openPr(sha: string, overrides: Record<string, unknown> = {}) {
  return {
    number: 19,
    title: "t",
    body: "b",
    state: "open",
    html_url: "https://gitea.example/kirmanak/demo/pulls/19",
    user: { login: "alice" },
    head: { ref: "feature", sha, repo: { full_name: "kirmanak/demo", clone_url: "x" } },
    base: { ref: "main", sha: "basesha" },
    merged: false,
    created_at: "",
    updated_at: "",
    ...overrides,
  };
}

function repoApi() {
  return {
    name: "demo",
    full_name: "kirmanak/demo",
    html_url: "https://gitea.example/kirmanak/demo",
    clone_url: "https://gitea.example/kirmanak/demo.git",
    default_branch: "main",
    owner: { login: "kirmanak" },
    private: false,
  };
}

describe("pi checkout close guards", () => {
  test("open pull resolves even with a retained head branch", async () => {
    const pr = openPr("abc123");
    const resolved = await resolvePrHeadForPiCheckout(async () => pr as never, "o", "r", 7);
    expect(resolved.headRef).toBe("feature");
    expect(resolved.pr).toBe(pr as never);
  });

  test("closed and merged pulls throw a skip even when the head is retained", async () => {
    const closed = openPr("abc123", { state: "closed" });
    await expect(resolvePrHeadForPiCheckout(async () => closed as never, "o", "r", 7)).rejects.toThrow("PR is closed");
    const merged = openPr("abc123", { state: "closed", merged: true });
    await expect(resolvePrHeadForPiCheckout(async () => merged as never, "o", "r", 7)).rejects.toThrow(
      "PR is already merged"
    );
    expect(piClosedPrReason(closed as never)).toBe("PR is closed");
    expect(piClosedPrReason(merged as never)).toBe("PR is already merged");
    expect(piClosedPrReason(openPr("x") as never)).toBeUndefined();
  });

  test("fork head reports its own clone url", async () => {
    const pr = openPr("abc123");
    (pr.head.repo as { clone_url: string }).clone_url = "https://fork.example/other.git";
    const resolved = await resolvePrHeadForPiCheckout(async () => pr as never, "o", "r", 7);
    expect(resolved.headCloneUrl).toBe("https://fork.example/other.git");
  });

  test("fetch failure after an open read re-checks: closed skips", async () => {
    const fetchErr = new Error("fatal: couldn't find remote ref refs/heads/feature");
    const run = async () => {
      throw fetchErr;
    };
    const closed = openPr("abc123", { state: "closed" });
    await expect(
      fetchPrHeadWithCloseRecheck({
        run,
        getPR: async () => closed as never,
        owner: "o",
        repo: "r",
        prNumber: 7,
        workdir: "/tmp",
        args: ["fetch"],
      })
    ).rejects.toBeInstanceOf(PiClosedPrSkip);
  });

  test("fetch failure with an open re-read rethrows the genuine error", async () => {
    const fetchErr = new Error("fatal: couldn't find remote ref refs/heads/feature");
    const run = async (): Promise<unknown> => {
      throw fetchErr;
    };
    const open = openPr("abc123");
    try {
      await fetchPrHeadWithCloseRecheck({
        run,
        getPR: async () => open as never,
        owner: "o",
        repo: "r",
        prNumber: 7,
        workdir: "/tmp",
        args: ["fetch"],
      });
      expect(false).toBe(true);
    } catch (err) {
      expect(err).toBe(fetchErr);
    }
  });

  test("fetch failure with an unavailable PR API rethrows the genuine error", async () => {
    const fetchErr = new Error("fatal: Authentication failed");
    const run = async (): Promise<unknown> => {
      throw fetchErr;
    };
    try {
      await fetchPrHeadWithCloseRecheck({
        run,
        getPR: async () => {
          throw new Error("forge 500");
        },
        owner: "o",
        repo: "r",
        prNumber: 7,
        workdir: "/tmp",
        args: ["fetch"],
      });
      expect(false).toBe(true);
    } catch (err) {
      expect(err).toBe(fetchErr);
    }
  });

  test("successful fetch never re-reads the pull", async () => {
    let prCalls = 0;
    await fetchPrHeadWithCloseRecheck({
      run: async () => undefined,
      getPR: async () => {
        prCalls++;
        return openPr("x") as never;
      },
      owner: "o",
      repo: "r",
      prNumber: 7,
      workdir: "/tmp",
      args: ["fetch"],
    });
    expect(prCalls).toBe(0);
  });

  test("runPiWorkerJob settles a checkout skip without starting a session", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-pi-closedir-"));
    try {
      let sessions = 0;
      const saved: unknown[] = [];
      const api = makeIssueApi({
        getRepo: async () => repoApi() as never,
      });
      const result = await runPiWorkerJob({
        kind: "follow-up",
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 12,
        prNumber: 19,
        headSha: "abc123",
        title: "t",
        body: "b",
        config: { workdir: dir, home: dir, giteaUrl: "https://gitea.example", giteaToken: "x", botUsername: "jumi" },
        api: api as never,
        logger: () => undefined,
        deployment: piDeployment(),
        save: async (persisted) => {
          saved.push(persisted);
        },
        seams: {
          sandboxAvailable: true,
          sessionDepsFor: async () => {
            sessions++;
            throw new Error("must not start a session for a closed pull");
          },
          prepareCheckout: async () => {
            throw new PiClosedPrSkip("PR is closed");
          },
        },
      });
      expect(result).toEqual({ status: "skipped", reason: "PR is closed" });
      expect(sessions).toBe(0);
      expect(saved).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe("pi publication close guards", () => {
  test("healthy open work still publishes to the bare remote", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      await withTempDirs(
        ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
        async (home, work, bare, seed) => {
          await seedBare(bare!, seed!);
          const realSha = gitOut(bare!, ["rev-parse", "feature"]);
          const store = new MemoryReviewJobStore();
          await store.enqueueIssue(
            makeIssueJob({
              mode: "follow-up",
              prNumber: 19,
              headSha: realSha,
              trigger: {
                event: "comment",
                commentId: 101,
                sender: "alice",
                body: "please fix the typo in app.txt",
              },
            })
          );
          const api = makeIssueApi({
            getRepo: async () => repoApi() as never,
            getPR: async () => openPr(realSha) as never,
            listIssueComments: async () =>
              [
                {
                  id: 101,
                  body: "please fix the typo in app.txt",
                  user: { login: "alice" },
                  created_at: "",
                  updated_at: "",
                },
              ] as never,
          });
          const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
          const tick = await processWorkerTick(
            store,
            config,
            api as unknown as IssueApi,
            "worker-1",
            {
              piDeployment: piDeployment(),
              piSeams: {
                ...loopbackSeams([
                  { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                  { tool: "jumi_set_pr_body", args: { markdown: "follow-up notes" } },
                  { tool: "jumi_set_handoff", args: { notes: "done" } },
                ]),
                prepareCheckout: async (workdir) => {
                  await rm(workdir, { recursive: true, force: true });
                  git(process.cwd(), ["clone", "-q", bare!, workdir]);
                  git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
                  return {
                    branch: "feature",
                    headSha: gitOut(workdir, ["rev-parse", "HEAD"]),
                    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                    cleanup: async () => undefined,
                  };
                },
              },
            },
            () => undefined
          );
          expect(tick).toBe("processed");
          const content = gitOut(bare!, ["show", "feature:app.txt"]);
          expect(content).toContain("fixed");
          const row = await store.get(1);
          expect(row?.state).toBe("succeeded");
        }
      );
    });
  });

  test("close between checkout and publication skips without pushing", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      await withTempDirs(
        ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
        async (home, work, bare, seed) => {
          await seedBare(bare!, seed!);
          const realSha = gitOut(bare!, ["rev-parse", "feature"]);
          const before = gitOut(bare!, ["rev-parse", "feature"]);
          let closed = false;
          const store = new MemoryReviewJobStore();
          await store.enqueueIssue(
            makeIssueJob({
              mode: "follow-up",
              prNumber: 19,
              headSha: realSha,
              trigger: {
                event: "comment",
                commentId: 101,
                sender: "alice",
                body: "please fix the typo in app.txt",
              },
            })
          );
          const api = makeIssueApi({
            getRepo: async () => repoApi() as never,
            getPR: async () => (closed ? openPr(realSha, { state: "closed", merged: true }) : openPr(realSha)) as never,
            listIssueComments: async () =>
              [
                {
                  id: 101,
                  body: "please fix the typo in app.txt",
                  user: { login: "alice" },
                  created_at: "",
                  updated_at: "",
                },
              ] as never,
          });
          const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
          const tick = await processWorkerTick(
            store,
            config,
            api as unknown as IssueApi,
            "worker-1",
            {
              piDeployment: piDeployment(),
              piSeams: {
                ...loopbackSeams([
                  { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                  { tool: "jumi_set_pr_body", args: { markdown: "notes" } },
                  { tool: "jumi_set_handoff", args: { notes: "done" } },
                ]),
                prepareCheckout: async (workdir) => {
                  await rm(workdir, { recursive: true, force: true });
                  git(process.cwd(), ["clone", "-q", bare!, workdir]);
                  git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
                  const headSha = gitOut(workdir, ["rev-parse", "HEAD"]);
                  closed = true;
                  return {
                    branch: "feature",
                    headSha,
                    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                    cleanup: async () => undefined,
                  };
                },
              },
            },
            () => undefined
          );
          expect(tick).toBe("processed");
          const row = await store.get(1);
          expect(row?.state).toBe("skipped");
          expect(row?.resultReason).toContain("already merged");
          expect(gitOut(bare!, ["rev-parse", "feature"])).toBe(before);
        }
      );
    });
  });

  test("competing head between checkout and publication skips without overwriting", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      await withTempDirs(
        ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
        async (home, work, bare, seed) => {
          await seedBare(bare!, seed!);
          const realSha = gitOut(bare!, ["rev-parse", "feature"]);
          const before = gitOut(bare!, ["rev-parse", "feature"]);
          let moved = false;
          const store = new MemoryReviewJobStore();
          await store.enqueueIssue(
            makeIssueJob({
              mode: "follow-up",
              prNumber: 19,
              headSha: realSha,
              trigger: {
                event: "comment",
                commentId: 101,
                sender: "alice",
                body: "please fix the typo in app.txt",
              },
            })
          );
          const api = makeIssueApi({
            getRepo: async () => repoApi() as never,
            getPR: async () => (moved ? openPr("moved-sha") : openPr(realSha)) as never,
            listIssueComments: async () =>
              [
                {
                  id: 101,
                  body: "please fix the typo in app.txt",
                  user: { login: "alice" },
                  created_at: "",
                  updated_at: "",
                },
              ] as never,
          });
          const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
          const tick = await processWorkerTick(
            store,
            config,
            api as unknown as IssueApi,
            "worker-1",
            {
              piDeployment: piDeployment(),
              piSeams: {
                ...loopbackSeams([
                  { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                  { tool: "jumi_set_pr_body", args: { markdown: "notes" } },
                  { tool: "jumi_set_handoff", args: { notes: "done" } },
                ]),
                prepareCheckout: async (workdir) => {
                  await rm(workdir, { recursive: true, force: true });
                  git(process.cwd(), ["clone", "-q", bare!, workdir]);
                  git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
                  const headSha = gitOut(workdir, ["rev-parse", "HEAD"]);
                  moved = true;
                  return {
                    branch: "feature",
                    headSha,
                    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                    cleanup: async () => undefined,
                  };
                },
              },
            },
            () => undefined
          );
          expect(tick).toBe("processed");
          const row = await store.get(1);
          expect(row?.state).toBe("skipped");
          expect(row?.resultReason).toContain("PR head changed");
          expect(gitOut(bare!, ["rev-parse", "feature"])).toBe(before);
        }
      );
    });
  });

  test("branch deleted after checkout is not recreated", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      await withTempDirs(
        ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
        async (home, work, bare, seed) => {
          await seedBare(bare!, seed!);
          const realSha = gitOut(bare!, ["rev-parse", "feature"]);
          let deleted = false;
          const store = new MemoryReviewJobStore();
          await store.enqueueIssue(
            makeIssueJob({
              mode: "follow-up",
              prNumber: 19,
              headSha: realSha,
              trigger: {
                event: "comment",
                commentId: 101,
                sender: "alice",
                body: "please fix the typo in app.txt",
              },
            })
          );
          const api = makeIssueApi({
            getRepo: async () => repoApi() as never,
            getPR: async () => openPr(realSha) as never,
            listIssueComments: async () =>
              [
                {
                  id: 101,
                  body: "please fix the typo in app.txt",
                  user: { login: "alice" },
                  created_at: "",
                  updated_at: "",
                },
              ] as never,
          });
          const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
          const tick = await processWorkerTick(
            store,
            config,
            api as unknown as IssueApi,
            "worker-1",
            {
              piDeployment: piDeployment(),
              piSeams: {
                ...loopbackSeams([
                  { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                  { tool: "jumi_set_pr_body", args: { markdown: "notes" } },
                  { tool: "jumi_set_handoff", args: { notes: "done" } },
                ]),
                prepareCheckout: async (workdir) => {
                  await rm(workdir, { recursive: true, force: true });
                  git(process.cwd(), ["clone", "-q", bare!, workdir]);
                  git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
                  const headSha = gitOut(workdir, ["rev-parse", "HEAD"]);
                  git(bare!, ["update-ref", "-d", "refs/heads/feature"]);
                  deleted = true;
                  return {
                    branch: "feature",
                    headSha,
                    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                    cleanup: async () => undefined,
                  };
                },
              },
            },
            () => undefined
          );
          expect(tick).toBe("processed");
          expect(deleted).toBe(true);
          const row = await store.get(1);
          expect(row?.state).toBe("skipped");
          expect(row?.resultReason).toContain("no longer exists");
          expect(refExists(bare!, "refs/heads/feature")).toBe(false);
        }
      );
    });
  });

  test("a lease-guarded push fails instead of recreating a branch deleted in the gap", async () => {
    await withTempDirs(["jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"], async (work, bare, seed) => {
      await seedBare(bare!, seed!);
      const sha = gitOut(bare!, ["rev-parse", "feature"]);
      const clone = join(work!, "clone");
      git(process.cwd(), ["clone", "-q", bare!, clone]);
      git(clone, ["checkout", "-qB", "feature", "origin/feature"]);
      git(bare!, ["update-ref", "-d", "refs/heads/feature"]);
      const proc = Bun.spawnSync(["git", "push", `--force-with-lease=feature:${sha}`, "origin", "feature"], {
        cwd: clone,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" } as Record<string, string>,
      });
      expect(proc.exitCode).not.toBe(0);
      expect(refExists(bare!, "refs/heads/feature")).toBe(false);
    });
  });

  test("stale enqueue head does not skip work that checked out the live head", async () => {
    const liveHead = "newsha000000000000000000000000000000000001";
    const staleHead = "oldsha000000000000000000000000000000000002";
    const pushes: string[][] = [];
    const result = await guardAndPushPiWorkerBranch({
      getPR: async () => openPr(liveHead) as never,
      owner: "o",
      repo: "r",
      prNumber: 19,
      kind: "follow-up",
      jobHeadSha: staleHead,
      checkoutHeadSha: liveHead,
      log: () => undefined,
      run: async (args) => {
        if (args[0] === "ls-remote") return `${liveHead}\trefs/heads/feature\n`;
        if (args[0] === "merge-base") return "";
        if (args[0] === "push") {
          pushes.push(args);
          return "";
        }
        return "";
      },
      workdir: "/tmp",
      branch: "feature",
      skipPush: false,
    });
    expect(result).toEqual({ status: "pushed" });
    expect(pushes).toHaveLength(1);
  });

  test("pre-push PR read failure never pushes: the read error propagates", async () => {
    const forgeErr = new Error("forge 500");
    let runs = 0;
    const logged: string[] = [];
    try {
      await guardAndPushPiWorkerBranch({
        getPR: async () => {
          throw forgeErr;
        },
        owner: "o",
        repo: "r",
        prNumber: 19,
        kind: "follow-up",
        jobHeadSha: "abc123",
        log: (message: string) => {
          logged.push(message);
        },
        run: async () => {
          runs++;
          return "";
        },
        workdir: "/tmp",
        branch: "feature",
        skipPush: false,
      });
      expect(false).toBe(true);
    } catch (err) {
      expect(err).toBe(forgeErr);
    }
    expect(runs).toBe(0);
    expect(logged.join("\n")).toContain("pre-push PR read failed");
  });

  test("initial implementation still opens its first PR", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      await withTempDirs(
        ["jumi-pi-home-", "jumi-pi-work-", "jumi-pi-bare-", "jumi-pi-seed-"],
        async (home, work, bare, seed) => {
          await seedBare(bare!, seed!);
          const store = new MemoryReviewJobStore();
          await store.enqueueIssue(makeIssueJob({ mode: "implement" }));
          const api = makeIssueApi({
            getRepo: async () => repoApi() as never,
          });
          const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
          const tick = await processWorkerTick(
            store,
            config,
            api as unknown as IssueApi,
            "worker-1",
            {
              piDeployment: piDeployment(),
              piSeams: {
                ...loopbackSeams([
                  { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                  { tool: "jumi_set_pr_body", args: { markdown: "implement it" } },
                  { tool: "jumi_set_handoff", args: { notes: "done" } },
                ]),
                prepareCheckout: async (workdir) => {
                  await rm(workdir, { recursive: true, force: true });
                  git(process.cwd(), ["clone", "-q", bare!, workdir]);
                  const branch = "jumi/issue-12-fix";
                  git(workdir, ["checkout", "-qb", branch, "origin/main"]);
                  return {
                    branch,
                    headSha: gitOut(workdir, ["rev-parse", "HEAD"]),
                    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                    cleanup: async () => undefined,
                  };
                },
              },
            },
            () => undefined
          );
          expect(tick).toBe("processed");
          expect(api.callsTo("createPullRequest")).toHaveLength(1);
          const row = await store.get(1);
          expect(row?.state).toBe("succeeded");
        }
      );
    });
  });
});

describe("guardAndPushPiWorkerBranch push-confirmation recording (#1545)", () => {
  const OWNER = "kirmanak";
  const REPO = "demo";
  const PR = 19;
  const BRANCH = "feature";
  const REMOTE_SHA = "a".repeat(40);
  const HEAD_SHA = "b".repeat(40);

  function guardedOpts(run: (args: string[]) => Promise<string>, kind: string, extra: Record<string, unknown> = {}) {
    return {
      getPR: async () => openPr(REMOTE_SHA) as never,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      kind,
      jobHeadSha: REMOTE_SHA,
      checkoutHeadSha: REMOTE_SHA,
      log: () => undefined,
      run: async (args: string[]) => run(args),
      workdir: "/tmp",
      branch: BRANCH,
      skipPush: false,
      ...extra,
    };
  }

  function scriptedRun(hooks: { onPush?: () => Promise<void>; pushError?: Error; mergeBaseFails?: boolean } = {}) {
    const pushes: string[][] = [];
    const run = async (args: string[]): Promise<string> => {
      if (args[0] === "rev-parse") return `${HEAD_SHA}\n`;
      if (args[0] === "ls-remote") return `${REMOTE_SHA}\trefs/heads/${BRANCH}\n`;
      if (args[0] === "merge-base") {
        if (hooks.mergeBaseFails) throw new Error("not an ancestor");
        return "";
      }
      if (args[0] === "push") {
        pushes.push(args);
        await hooks.onPush?.();
        if (hooks.pushError) throw hooks.pushError;
        return "";
      }
      return "";
    };
    return { run, pushes };
  }

  test.each(["follow-up", "conflict"])("%s records the outgoing SHA before the Git write", async (kind) => {
    const store = new MemoryPushConfirmStore();
    let confirmAtPush: string | undefined;
    const { run, pushes } = scriptedRun({
      onPush: async () => {
        // Runs inside the push itself: the obligation must already exist.
        confirmAtPush = await store.confirm(OWNER, REPO, PR, HEAD_SHA);
      },
    });
    const result = await guardAndPushPiWorkerBranch(guardedOpts(run, kind, { pushConfirm: store }) as never);
    expect(result).toEqual({ status: "pushed" });
    expect(pushes).toHaveLength(1);
    expect(confirmAtPush).toBe("confirmed");
  });

  test("a failed push propagates and discards only its own generation", async () => {
    const store = new MemoryPushConfirmStore();
    const pushError = new Error("push rejected");
    const { run } = scriptedRun({ pushError });
    let caught: unknown;
    try {
      await guardAndPushPiWorkerBranch(guardedOpts(run, "follow-up", { pushConfirm: store }) as never);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(pushError);
    // The failed push's generation is gone; a same-SHA retry re-records.
    expect(await store.confirm(OWNER, REPO, PR, HEAD_SHA)).toBe("unknown");
    const retry = await store.request(OWNER, REPO, PR, HEAD_SHA, BRANCH, "retry-cause", Date.now());
    expect(retry.generation).toBeGreaterThan(0);
    expect(await store.confirm(OWNER, REPO, PR, HEAD_SHA)).toBe("confirmed");
  });

  test("skips and suppressed pushes create no obligation", async () => {
    const store = new MemoryPushConfirmStore();
    const skipped = scriptedRun({ mergeBaseFails: true });
    const skipResult = await guardAndPushPiWorkerBranch(
      guardedOpts(skipped.run, "conflict", { pushConfirm: store }) as never
    );
    expect(skipResult.status).toBe("skipped");
    expect(await store.confirm(OWNER, REPO, PR, HEAD_SHA)).toBe("unknown");

    const suppressed = scriptedRun();
    const suppressedResult = await guardAndPushPiWorkerBranch(
      guardedOpts(suppressed.run, "follow-up", { pushConfirm: store, skipPush: true }) as never
    );
    expect(suppressedResult).toEqual({ status: "pushed" });
    expect(suppressed.pushes).toHaveLength(0);
    expect(await store.confirm(OWNER, REPO, PR, HEAD_SHA)).toBe("unknown");
  });

  test("a failing confirmation store still permits the push", async () => {
    const { run, pushes } = scriptedRun();
    const badStore = {
      request: async () => {
        throw new Error("ledger down");
      },
      settle: async () => "deleted",
    };
    const result = await guardAndPushPiWorkerBranch(guardedOpts(run, "follow-up", { pushConfirm: badStore }) as never);
    expect(result).toEqual({ status: "pushed" });
    expect(pushes).toHaveLength(1);
  });
});
