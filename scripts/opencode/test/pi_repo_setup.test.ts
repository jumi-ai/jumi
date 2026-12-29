import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FORGE_CAPABILITIES } from "../src/forge_capabilities.ts";
import { makeIssueApi } from "../src/forge_fake.ts";
import { type PiJobSeams, runPiWorkerJob } from "../src/pi_jobs.ts";
import { runPiParentGit } from "../src/pi_parent_git.ts";
import { runPiRepoSetupForWorker } from "../src/pi_repo_setup.ts";
import type { RepoSetupRunScript, SetupScriptResult } from "../src/repo_setup.ts";
import type { GitRunner } from "../src/workspace.ts";
import { withEnv } from "./harness/env.ts";
import { makeLoopback } from "./harness/loopback.ts";

const CANARY_GIT = "canary-setup-git-token";
const CANARY_PROVIDER = "canary-setup-provider-key";
const CANARY_PROCESS = "canary-setup-process-token";

function fixtureEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? "/root",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
}

function gitSetup(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: fixtureEnv(),
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr).trim()}`);
  return String(proc.stdout ?? "");
}

async function withWorkdir(fn: (workdir: string, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "jumi-pi-setup-"));
  const workdir = join(root, "work");
  try {
    await mkdir(workdir, { recursive: true });
    gitSetup(["init", "-q", "-b", "main", workdir], root);
    gitSetup(["config", "user.email", "jumi@localhost"], workdir);
    gitSetup(["config", "user.name", "jumi"], workdir);
    await writeFile(join(workdir, "app.txt"), "initial\n");
    gitSetup(["add", "-A"], workdir);
    gitSetup(["commit", "-qm", "init"], workdir);
    await fn(workdir, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function settingsApi(content: string, owner = "o", repo = "r") {
  return makeIssueApi({
    getRepo: async (_owner, name) =>
      name === "jumi-config" || name === ".jumi"
        ? ({ default_branch: "" } as never)
        : ({
            name: repo,
            full_name: `${owner}/${repo}`,
            html_url: `https://example.invalid/${owner}/${repo}`,
            clone_url: `https://example.invalid/${owner}/${repo}.git`,
            default_branch: "main",
            owner: { login: owner },
            private: false,
          } as never),
    getRepoFile: async (_owner, name, path) =>
      name === repo && path === ".jumi.yml" ? { found: true, content } : { found: false },
  });
}

function setupOptions(
  workdir: string,
  kind: "implement" | "follow-up" | "conflict",
  content: string,
  extra: Partial<Parameters<typeof runPiRepoSetupForWorker>[0]> = {}
): Parameters<typeof runPiRepoSetupForWorker>[0] {
  return {
    api: settingsApi(content) as never,
    owner: "o",
    repo: "r",
    kind,
    workdir,
    defaultBranch: "main",
    giteaUrl: "https://example.invalid",
    botUsername: "jumi",
    log: () => undefined,
    gitEnv: { ...fixtureEnv(), GIT_AUTH_TOKEN: CANARY_GIT, OPENAI_API_KEY: CANARY_PROVIDER },
    sandboxProbe: { available: true },
    ...extra,
  };
}

const OK_SCRIPT: SetupScriptResult = { status: "ok", exitCode: 0, output: "setup done", durationMs: 4 };
const FAILED_SCRIPT: SetupScriptResult = { status: "failed", exitCode: 7, output: "boom", durationMs: 4 };
const TIMEOUT_SCRIPT: SetupScriptResult = { status: "timeout", exitCode: null, output: "hung", durationMs: 4 };

function scriptFor(result: SetupScriptResult, mutate?: (workdir: string) => Promise<void>): RepoSetupRunScript {
  return async ({ workdir }) => {
    await mutate?.(workdir);
    return { ...result };
  };
}

interface RecordedGitCall {
  args: string[];
  env: Record<string, string | undefined>;
  cwd: string;
}

function recordedGit(script: { status?: Array<string | Error>; failReset?: string; failClean?: string }): {
  git: GitRunner;
  calls: RecordedGitCall[];
} {
  const calls: RecordedGitCall[] = [];
  let statusCall = 0;
  const git: GitRunner = async (args, runOpts) => {
    calls.push({ args: [...args], env: { ...runOpts.env }, cwd: runOpts.cwd });
    const command = args[0];
    if (command === "status" && script.status !== undefined) {
      const next = script.status[Math.min(statusCall, script.status.length - 1)] ?? "";
      statusCall += 1;
      if (next instanceof Error) throw next;
      return next;
    }
    if (command === "reset" && script.failReset !== undefined) throw new Error(script.failReset);
    if (command === "clean" && script.failClean !== undefined) throw new Error(script.failClean);
    return runPiParentGit(args, {
      cwd: runOpts.cwd,
      env: runOpts.env,
      ...(runOpts.signal ? { signal: runOpts.signal } : {}),
    });
  };
  return { git, calls };
}

function expectCredentialFree(calls: RecordedGitCall[]): void {
  for (const call of calls) {
    expect(call.env.GIT_AUTH_TOKEN).toBeUndefined();
    expect(call.env.OPENAI_API_KEY).toBeUndefined();
    for (const value of Object.values(call.env)) {
      if (typeof value !== "string") continue;
      expect(value).not.toContain(CANARY_GIT);
      expect(value).not.toContain(CANARY_PROVIDER);
      expect(value).not.toContain(CANARY_PROCESS);
    }
  }
}

function setupConfig(policy: "continue" | "fail"): string {
  return `setup:\n  run: echo hi\n  on_failure: ${policy}\n`;
}

describe("runPiRepoSetupForWorker", () => {
  test("production cleanup uses the shared policy and a credential-free env, restoring staged files", async () => {
    await withWorkdir(async (workdir) => {
      gitSetup(["config", "--local", "filter.Case.clean", "cat"], workdir);
      gitSetup(["config", "--local", "filter.a=b.clean", "cat"], workdir);
      await writeFile(join(workdir, "JUMI_PR.md"), "original PR body\n");
      await writeFile(join(workdir, "JUMI_FEEDBACK.md"), "original feedback\n");
      await writeFile(join(workdir, "JUMI_CI.md"), "original ci\n");
      const spawnSpy = spyOn(Bun, "spawn");
      try {
        await withEnv(
          {
            GIT_AUTH_TOKEN: CANARY_GIT,
            OPENAI_API_KEY: CANARY_PROVIDER,
            JUMI_TEST_CANARY_TOKEN: CANARY_PROCESS,
          },
          async () => {
            const result = await runPiRepoSetupForWorker(
              setupOptions(workdir, "implement", setupConfig("continue"), {
                log: () => undefined,
                runScript: scriptFor(OK_SCRIPT),
              })
            );
            expect(result).toEqual({ ran: true, promptBlock: '<repo_setup state="ok"/>' });
          }
        );
        expect(spawnSpy.mock.calls.length).toBeGreaterThan(0);
        for (const call of spawnSpy.mock.calls) {
          const opts = call[1] as { env?: Record<string, string | undefined> } | undefined;
          const env = opts?.env ?? {};
          expect(env.GIT_AUTH_TOKEN).toBeUndefined();
          expect(env.OPENAI_API_KEY).toBeUndefined();
          expect(env.JUMI_TEST_CANARY_TOKEN).toBeUndefined();
          for (const value of Object.values(env)) {
            if (typeof value !== "string") continue;
            expect(value).not.toContain(CANARY_GIT);
            expect(value).not.toContain(CANARY_PROVIDER);
            expect(value).not.toContain(CANARY_PROCESS);
          }
        }
        const operation = spawnSpy.mock.calls.find((call) => {
          const argv = call[0] as string[];
          return argv.includes("status") && argv.includes("--porcelain");
        });
        expect(operation).toBeDefined();
        const argv = operation?.[0] as string[];
        const opts = operation?.[1] as { env?: Record<string, string | undefined> } | undefined;
        expect(argv.join(" ")).toContain("core.fsmonitor=");
        expect(argv.join(" ")).toContain("filter.Case.clean=cat");
        const configEntries = new Map<string, string>();
        const count = Number(opts?.env?.GIT_CONFIG_COUNT ?? "0");
        for (let i = 0; i < count; i += 1) {
          const key = opts?.env?.[`GIT_CONFIG_KEY_${i}`];
          if (key) configEntries.set(key, opts?.env?.[`GIT_CONFIG_VALUE_${i}`] ?? "");
        }
        expect(configEntries.get("filter.a=b.clean")).toBe("cat");
      } finally {
        spawnSpy.mockRestore();
      }
      expect(await readFile(join(workdir, "JUMI_PR.md"), "utf8")).toBe("original PR body\n");
      expect(await readFile(join(workdir, "JUMI_FEEDBACK.md"), "utf8")).toBe("original feedback\n");
      expect(await readFile(join(workdir, "JUMI_CI.md"), "utf8")).toBe("original ci\n");
    });
  });

  test("all three job kinds restore a dirty tree, continue on continue, and stop on fail", async () => {
    const kinds = ["implement", "follow-up", "conflict"] as const;
    for (const [index, kind] of kinds.entries()) {
      const policy = index % 2 === 0 ? "continue" : "fail";
      await withWorkdir(async (workdir) => {
        await writeFile(join(workdir, "JUMI_PR.md"), "staged\n");
        const { git, calls } = recordedGit({});
        const result = await runPiRepoSetupForWorker(
          setupOptions(workdir, kind, setupConfig(policy), {
            git,
            runScript: scriptFor(OK_SCRIPT, async (dir) => {
              await writeFile(join(dir, "app.txt"), "dirty\n");
              await writeFile(join(dir, "extra.txt"), "untracked\n");
            }),
          })
        );
        expect(result.ran).toBe(true);
        expect(result.promptBlock).toContain('<repo_setup state="dirty"');
        if (policy === "continue") expect(result.failureReason).toBeUndefined();
        else expect(result.failureReason).toContain("dirty tree");
        expect(calls.map((call) => call.args[0])).toEqual(["status", "reset", "clean", "status"]);
        expectCredentialFree(calls);
        expect(await readFile(join(workdir, "app.txt"), "utf8")).toBe("initial\n");
        await expect(readFile(join(workdir, "extra.txt"), "utf8")).rejects.toThrow();
        expect(await readFile(join(workdir, "JUMI_PR.md"), "utf8")).toBe("staged\n");
      });
    }
    // Default continue on dirty for the remaining kinds (exercises continue on all three).
    for (const kind of kinds) {
      await withWorkdir(async (workdir) => {
        const { git, calls } = recordedGit({ status: [" M app.txt\n", ""] });
        const result = await runPiRepoSetupForWorker(
          setupOptions(workdir, kind, setupConfig("continue"), { git, runScript: scriptFor(OK_SCRIPT) })
        );
        expect(result.promptBlock).toContain('<repo_setup state="dirty"');
        expect(result.failureReason).toBeUndefined();
        expect(calls.map((call) => call.args[0])).toEqual(["status", "reset", "clean", "status"]);
      });
    }
  });

  test("safe cleanup of failed and timed-out scripts follows the configured policy", async () => {
    const kinds = ["implement", "follow-up", "conflict"] as const;
    for (const [index, script] of [FAILED_SCRIPT, TIMEOUT_SCRIPT].entries()) {
      for (const policy of ["continue", "fail"] as const) {
        for (const cleanup of ["clean", "dirty"] as const) {
          const kind = kinds[(index + (policy === "fail" ? 1 : 0) + (cleanup === "dirty" ? 1 : 0)) % kinds.length]!;
          await withWorkdir(async (workdir) => {
            const { git } = recordedGit({ status: cleanup === "dirty" ? [" M app.txt\n", ""] : [""] });
            const result = await runPiRepoSetupForWorker(
              setupOptions(workdir, kind, setupConfig(policy), { git, runScript: scriptFor(script) })
            );
            const state = cleanup === "dirty" ? "dirty" : script.status;
            expect(result.ran).toBe(true);
            expect(result.promptBlock).toContain(`<repo_setup state="${state}"`);
            if (policy === "continue") {
              expect(result.failureReason).toBeUndefined();
            } else if (state === "dirty") {
              expect(result.failureReason).toContain("dirty tree");
            } else if (script.status === "timeout") {
              expect(result.failureReason).toContain("timed out");
            } else {
              expect(result.failureReason).toContain("exit code 7");
            }
          });
        }
      }
    }
  });

  test("a recovered initial status error with a verified clean tree stays successful under both policies", async () => {
    for (const policy of ["continue", "fail"] as const) {
      for (const kind of ["implement", "follow-up", "conflict"] as const) {
        await withWorkdir(async (workdir) => {
          const { git, calls } = recordedGit({ status: [new Error("cannot lock index"), ""] });
          const result = await runPiRepoSetupForWorker(
            setupOptions(workdir, kind, setupConfig(policy), { git, runScript: scriptFor(OK_SCRIPT) })
          );
          expect(result).toEqual({ ran: true, promptBlock: '<repo_setup state="ok"/>' });
          expect(calls.map((call) => call.args[0])).toEqual(["status", "reset", "clean", "status"]);
          expectCredentialFree(calls);
        });
      }
    }
    // Same recovery on a failed script preserves the configured result.
    for (const policy of ["continue", "fail"] as const) {
      await withWorkdir(async (workdir) => {
        const { git } = recordedGit({ status: [new Error("cannot lock index"), ""] });
        const result = await runPiRepoSetupForWorker(
          setupOptions(workdir, "implement", setupConfig(policy), { git, runScript: scriptFor(FAILED_SCRIPT) })
        );
        expect(result.promptBlock).toContain('<repo_setup state="failed"');
        if (policy === "continue") expect(result.failureReason).toBeUndefined();
        else expect(result.failureReason).toContain("exit code 7");
      });
    }
  });

  test("unsafe cleanup fails under either policy with prompt state, diagnostic and redacted reason", async () => {
    const token = `ghp_${"b".repeat(24)}`;
    const cases: Array<{
      name: string;
      script: { status?: Array<string | Error>; failReset?: string; failClean?: string };
      expectedCalls: string[];
      expectedReason: string;
      secret?: string;
    }> = [
      {
        name: "failed reset",
        script: { status: [" M app.txt\n", ""], failReset: `fatal: locked with ${token}` },
        expectedCalls: ["status", "reset", "status"],
        expectedReason: "cannot restore worktree",
        secret: token,
      },
      {
        name: "failed clean",
        script: { status: [" M app.txt\n", ""], failClean: `fatal: clean locked with ${token}` },
        expectedCalls: ["status", "reset", "clean", "status"],
        expectedReason: "cannot restore worktree",
        secret: token,
      },
      {
        name: "failed final check",
        script: { status: [" M app.txt\n", new Error(`final status failed ${token}`)] },
        expectedCalls: ["status", "reset", "clean", "status"],
        expectedReason: "cannot restore worktree",
        secret: token,
      },
      {
        name: "tree stays dirty",
        script: { status: [" M app.txt\n", " M app.txt\n"] },
        expectedCalls: ["status", "reset", "clean", "status"],
        expectedReason: "still dirty after restore",
      },
      {
        name: "persistent status failure",
        script: { status: [new Error("status locked"), new Error("status still locked")] },
        expectedCalls: ["status", "reset", "clean", "status"],
        expectedReason: "cannot restore worktree",
      },
    ];
    const scripts: Array<{ name: string; result: SetupScriptResult }> = [
      { name: "ok", result: OK_SCRIPT },
      { name: "failed", result: FAILED_SCRIPT },
      { name: "timeout", result: TIMEOUT_SCRIPT },
    ];
    const kinds = ["implement", "follow-up", "conflict"] as const;
    let caseIndex = 0;
    for (const scenario of cases) {
      for (const policy of ["continue", "fail"] as const) {
        for (const script of scripts) {
          const kind = kinds[caseIndex % kinds.length]!;
          const label = `${scenario.name}/${script.name}/${policy}`;
          caseIndex += 1;
          await withWorkdir(async (workdir) => {
            const logs: string[] = [];
            const { git, calls } = recordedGit(scenario.script);
            const result = await runPiRepoSetupForWorker(
              setupOptions(workdir, kind, setupConfig(policy), {
                git,
                log: (line) => logs.push(line),
                runScript: scriptFor(script.result),
              })
            );
            expect(result.ran).toBe(true);
            expect(result.promptBlock).toContain('<repo_setup state="failed"');
            expect(result.failureReason, `${label} must fail`).toBeDefined();
            expect(result.failureReason).toContain(scenario.expectedReason);
            if (scenario.secret) expect(result.failureReason).not.toContain(scenario.secret);
            expect(calls.map((call) => call.args[0])).toEqual(scenario.expectedCalls);
            expect(
              logs.some(
                (line) =>
                  line.includes("[diag]") &&
                  line.includes("event=repo_setup") &&
                  line.includes(`kind=${kind}`) &&
                  line.includes("state=failed")
              ),
              `${label} diagnostic missing`
            ).toBe(true);
          });
        }
      }
    }
  });
});

describe("Pi worker setup boundary", () => {
  async function runWorkerSetupCase(opts: {
    forge: "gitea" | "github";
    policy: "continue" | "fail";
    unsafe: boolean;
  }): Promise<{
    result: Awaited<ReturnType<typeof runPiWorkerJob>>;
    sessions: number;
    prompt: string;
    notes: string[];
    saves: unknown[];
  }> {
    const root = await mkdtemp(join(tmpdir(), "jumi-pi-setup-worker-"));
    const work = join(root, "work");
    const notes: string[] = [];
    const saves: unknown[] = [];
    let sessions = 0;
    let prompt = "";
    const api = makeIssueApi({
      capabilities: FORGE_CAPABILITIES[opts.forge],
      getRepo: async (_owner, name) =>
        name === "jumi-config" || name === ".jumi"
          ? ({ default_branch: "main" } as never)
          : ({
              name: "r",
              full_name: "o/r",
              html_url: "https://example.invalid/o/r",
              clone_url: "https://example.invalid/o/r.git",
              default_branch: "main",
              owner: { login: "o" },
              private: false,
            } as never),
      getRepoFile: async (_owner, name, path) =>
        name === "r" && path === ".jumi.yml" ? { found: true, content: setupConfig(opts.policy) } : { found: false },
      createIssueComment: async (_owner, _repo, _issue, body) => {
        notes.push(String(body));
        return {
          id: 1,
          body: String(body),
          user: { login: "jumi" },
          created_at: "",
          updated_at: "",
        } as never;
      },
      updateIssueComment: async (_owner, _repo, id, body) => {
        notes.push(String(body));
        return {
          id,
          body: String(body),
          user: { login: "jumi" },
          created_at: "",
          updated_at: "",
        } as never;
      },
    });
    const { runtime, model } = await makeLoopback(
      `jumi-pi-setup-${opts.forge}-${opts.policy}-${opts.unsafe ? "unsafe" : "safe"}`,
      [{ tool: "jumi_skip", args: { reason: "worker boundary skip" } }]
    );
    const seams: PiJobSeams = {
      sandboxAvailable: true,
      onWorkerPrompt: (value) => {
        prompt = value;
      },
      prepareCheckout: async (workdir) => {
        await rm(workdir, { recursive: true, force: true });
        await mkdir(workdir, { recursive: true });
        gitSetup(["init", "-q", "-b", "jumi/issue-1-fix-the-thing", workdir], root);
        gitSetup(["config", "user.email", "jumi@localhost"], workdir);
        gitSetup(["config", "user.name", "jumi"], workdir);
        await writeFile(join(workdir, "app.txt"), "initial\n");
        gitSetup(["add", "-A"], workdir);
        gitSetup(["commit", "-qm", "init"], workdir);
        return {
          branch: "jumi/issue-1-fix-the-thing",
          env: { ...process.env },
          cleanup: async () => undefined,
        };
      },
      sessionDepsFor: async () => {
        sessions += 1;
        return { modelRuntime: runtime, model, allowedFetchHosts: [] };
      },
      ...(opts.unsafe
        ? {
            setupGit: (async (args: string[]) => {
              if (args[0] === "status") return " M app.txt\n";
              if (args[0] === "reset") throw new Error("reset locked");
              return "";
            }) as GitRunner,
            setupRunScript: scriptFor(OK_SCRIPT),
          }
        : {
            setupRunScript: scriptFor(FAILED_SCRIPT, async (workdir) => {
              await writeFile(join(workdir, "app.txt"), "dirty\n");
            }),
          }),
    };
    try {
      const result = await runPiWorkerJob({
        kind: "implement",
        owner: "o",
        repo: "r",
        issueNumber: 1,
        title: "t",
        body: "b",
        defaultBranch: "main",
        config: {
          workdir: work,
          home: root,
          giteaUrl: "https://example.invalid",
          giteaToken: "token",
          botUsername: "jumi",
        },
        api: api as never,
        logger: () => undefined,
        deployment: {
          mode: "pi",
          catalog: {
            "route-a": {
              provider: "alpha",
              model: "m1",
              endpoint: "https://opencode.ai/zen/v1",
              fundingPool: "pool-a",
              payer: "payer-a",
              credentialRef: "env:A",
              scopes: ["public"],
            },
          },
          allowlist: ["route-a"],
        },
        forgeKind: opts.forge,
        save: async (persisted) => {
          saves.push(persisted);
        },
        seams,
      });
      return { result, sessions, prompt, notes, saves };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  test("safe cleanup under continue reaches session preparation on both forges", async () => {
    for (const forge of ["gitea", "github"] as const) {
      const out = await runWorkerSetupCase({ forge, policy: "continue", unsafe: false });
      expect(out.sessions, `${forge} session must be prepared`).toBeGreaterThan(0);
      expect(out.prompt).toContain('<repo_setup state="dirty"');
      expect(out.notes).toEqual([]);
    }
  });

  test("unsafe cleanup takes the note and skip path under either policy on both forges", async () => {
    for (const forge of ["gitea", "github"] as const) {
      for (const policy of ["continue", "fail"] as const) {
        const out = await runWorkerSetupCase({ forge, policy, unsafe: true });
        expect(out.result.status, `${forge}/${policy}`).toBe("skipped");
        expect(out.result.status === "skipped" ? out.result.reason : "").toContain("cannot restore worktree");
        expect(out.sessions, `${forge}/${policy} must not start a session`).toBe(0);
        expect(out.prompt).toBe("");
        expect(out.notes.some((note) => note.includes("cannot restore worktree"))).toBe(true);
        expect(
          out.saves.some((saved) => {
            const record = saved as { kind?: string; reason?: string };
            return record.kind === "skip" && String(record.reason ?? "").includes("cannot restore worktree");
          })
        ).toBe(true);
      }
    }
  });

  test("pre-invocation cancellation check stays green", async () => {
    const controller = new AbortController();
    controller.abort();
    // runPiHop refuses a pre-aborted route before invoking the session.
    const { runPiHop } = await import("../src/pi_hop.ts");
    let invoked = false;
    const hop = await runPiHop({
      routes: ["route-a"],
      catalog: {
        "route-a": {
          provider: "alpha",
          model: "m1",
          endpoint: "https://opencode.ai/zen/v1",
          fundingPool: "pool-a",
          payer: "payer-a",
          credentialRef: "env:A",
          scopes: ["public"],
        },
      },
      deploymentAllowlist: ["route-a"],
      role: "implement",
      lease: { isLeaseHeld: () => true, isCancelled: () => controller.signal.aborted, isWorktreeSafe: () => true },
      invoke: () => {
        invoked = true;
        return { kind: "ok" };
      },
    });
    expect(hop.status).toBe("refused");
    expect(invoked).toBe(false);
  });
});
