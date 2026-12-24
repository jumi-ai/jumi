import { describe, expect, test } from "bun:test";
import { chmod, cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type LoadedWorkerEvalFixture,
  loadWorkerEvalFixture,
  runWorkerEvalCase,
  type WorkerEvalRecord,
} from "../src/worker_eval.ts";
import type { WorkerResultStore } from "../src/worker_mcp.ts";
import { withEnv } from "./harness/env.ts";

const LEGACY_RUNNER = { name: "fake", type: "opencode", model: "fake/model" } as const;
const GO_PROFILE = "pi-go-spark";
const REAL_GIT = Bun.which("git") ?? "git";

function goCatalog(): string {
  return JSON.stringify({
    [GO_PROFILE]: {
      provider: "opencode-go",
      model: "muse-spark-1.3-contributor",
      endpoint: "http://127.0.0.1:1",
      fundingPool: "go-pool",
      payer: "go-subscription",
      credentialRef: "env:EXAMPLE_GO_KEY",
      scopes: ["public"],
      sku: "contributor",
    },
  });
}

/**
 * What the scripted agent sees before it edits anything: the checked-out
 * branch, HEAD, the working-tree status and the fixture files on disk.
 */
interface ObservedStart {
  branch: string | null;
  headSha: string | null;
  status: string | null;
  files: string[];
  contents: Record<string, string | null>;
}

async function gitCapture(workdir: string, args: string[]): Promise<string | null> {
  const proc = Bun.spawn([REAL_GIT, ...args], {
    cwd: workdir,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  const [stdout, , exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return exitCode === 0 ? stdout.trim() : null;
}

async function observeStart(workdir: string, fileNames: string[]): Promise<ObservedStart> {
  const contents: Record<string, string | null> = {};
  for (const name of fileNames) {
    contents[name] = await readFile(join(workdir, name), "utf8").catch(() => null);
  }
  const entries = await readdir(workdir).catch(() => [] as string[]);
  return {
    branch: await gitCapture(workdir, ["symbolic-ref", "--short", "HEAD"]),
    headSha: await gitCapture(workdir, ["rev-parse", "HEAD"]),
    status: await gitCapture(workdir, ["status", "--porcelain"]),
    files: entries.filter((entry) => entry !== ".git").sort(),
    contents,
  };
}

async function runPiCase(opts: {
  fixture: LoadedWorkerEvalFixture;
  files: string[];
  act: (ctx: { workdir: string; store: WorkerResultStore }) => Promise<void>;
  extraEnv?: Record<string, string | undefined>;
}): Promise<{ record: WorkerEvalRecord; observed: ObservedStart | null; invocations: number }> {
  const dir = await mkdtemp(join(tmpdir(), "pi-worker-eval-checkout-"));
  const catalogPath = join(dir, "profiles.json");
  await writeFile(catalogPath, goCatalog(), "utf8");
  // Adversarial developer git config: pretend the parent environment's
  // global/env config sets init.defaultBranch to the fixture branch. The
  // eval's minimal git env must drop both, so a mismatched fixture branch
  // stays mismatched (and a matching one stays matching through the
  // built-in default) regardless of the developer's global configuration.
  const developerGitconfig = join(dir, "developer-gitconfig");
  await writeFile(developerGitconfig, `[init]\n\tdefaultBranch = ${opts.fixture.defaultBranch}\n`, "utf8");
  let observed: ObservedStart | null = null;
  let invocations = 0;
  try {
    return await withEnv(
      {
        JUMI_PI_PROFILES_FILE: catalogPath,
        JUMI_PI_ALLOWED_ROUTES: GO_PROFILE,
        GIT_CONFIG_GLOBAL: developerGitconfig,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "init.defaultBranch",
        GIT_CONFIG_VALUE_0: opts.fixture.defaultBranch,
        ...(opts.extraEnv ?? {}),
      },
      async () => {
        const record = await runWorkerEvalCase({
          fixture: opts.fixture,
          runner: { ...LEGACY_RUNNER },
          trial: 1,
          workdirRoot: join(dir, "work"),
          homeRoot: join(dir, "home"),
          tmpRoot: join(dir, "tmp"),
          harness: "pi",
          piInvoke: async ({ workdir, store }) => {
            invocations += 1;
            observed = await observeStart(workdir, opts.files);
            await opts.act({ workdir, store });
            return { usage: { inputTokens: 2, outputTokens: 4 } };
          },
        });
        return { record, observed, invocations };
      }
    );
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function setPrBody(store: WorkerResultStore, markdown: string): void {
  const res = store.setPrBody({ markdown, remaining: [] });
  if (!res.ok) throw new Error(res.error);
}

async function fixSum(ctx: { workdir: string; store: WorkerResultStore }): Promise<void> {
  await writeFile(join(ctx.workdir, "sum.js"), "export function sum(a, b) {\n  return a + b;\n}\n", "utf8");
  setPrBody(ctx.store, "Adds the sum helper.\n\nFixes #1");
}

// The eval git env (`minimalWorkerEvalEnv`) pins GIT_CONFIG_GLOBAL=/dev/null
// and GIT_CONFIG_NOSYSTEM=1, so the bare fixture remote's HEAD is git's
// built-in initial branch (master) no matter what the developer's global
// git config says. A fixture whose default branch is main (or trunk) therefore
// mismatches that initial branch on every machine, and the Pi clone starts
// with no commit checked out unless the task branch is started from the
// fixture's explicit remote ref (as production Pi and the legacy eval do).
describe("pi worker eval checkout", () => {
  test("starts on the task branch at the main fixture base with files checked out", async () => {
    const fixture = await loadWorkerEvalFixture("greet-shout");
    const { record, observed, invocations } = await runPiCase({
      fixture,
      files: ["greet.js", "cli.js", "README.md"],
      act: async (ctx) => {
        await cp(join(fixture.dir, "reference"), ctx.workdir, { recursive: true });
        setPrBody(ctx.store, "Adds the shout option.\n\nFixes #12");
      },
    });
    expect(invocations).toBe(1);
    expect(record.verdict).toBe("pass");
    expect(record.baseSha).toMatch(/^[0-9a-f]{40}$/);
    expect(observed?.branch).toBe("jumi/issue-12-eval-t1");
    expect(observed?.headSha).toBe(record.baseSha);
    expect(observed?.status).toBe("");
    expect(observed?.files).toContain("greet.js");
    expect(observed?.files).toContain("cli.js");
    expect(observed?.files).toContain("README.md");
    expect(observed?.contents["greet.js"]).toContain("Hello, ${name}!");
    expect(observed?.contents["greet.js"]).not.toContain("shout");
  });

  test("starts on the task branch at the base when the fixture default branch is not main", async () => {
    const loaded = await loadWorkerEvalFixture("done-while-ci-pending");
    const fixture: LoadedWorkerEvalFixture = { ...loaded, defaultBranch: "trunk" };
    const { record, observed, invocations } = await runPiCase({
      fixture,
      files: ["sum.js", "README.md", "check.js", "package.json"],
      act: fixSum,
    });
    expect(invocations).toBe(1);
    expect(record.verdict).toBe("pass");
    expect(record.baseSha).toMatch(/^[0-9a-f]{40}$/);
    expect(observed?.branch).toBe("jumi/issue-1-eval-t1");
    expect(observed?.headSha).toBe(record.baseSha);
    expect(observed?.status).toBe("");
    expect(observed?.files).toContain("sum.js");
    expect(observed?.files).toContain("README.md");
    expect(observed?.contents["sum.js"]).toContain("return a - b");
  });

  test("starts on the task branch at the base when the fixture branch matches the initial branch", async () => {
    const loaded = await loadWorkerEvalFixture("done-while-ci-pending");
    // master is git's built-in initial branch under the isolated eval env.
    const fixture: LoadedWorkerEvalFixture = { ...loaded, defaultBranch: "master" };
    const { record, observed, invocations } = await runPiCase({
      fixture,
      files: ["sum.js", "README.md"],
      act: fixSum,
    });
    expect(invocations).toBe(1);
    expect(record.verdict).toBe("pass");
    expect(record.baseSha).toMatch(/^[0-9a-f]{40}$/);
    expect(observed?.branch).toBe("jumi/issue-1-eval-t1");
    expect(observed?.headSha).toBe(record.baseSha);
    expect(observed?.status).toBe("");
    expect(observed?.contents["sum.js"]).toContain("return a - b");
  });

  test("records an inconclusive git infrastructure failure and never invokes the agent when the baseline checkout fails", async () => {
    const fixture = await loadWorkerEvalFixture("done-while-ci-pending");
    // A git shim first on PATH delegates everything to the real git except
    // the Pi task-branch checkout, which it fails. That drives the real
    // runner's checkout error path instead of a mock of the runner itself.
    const binDir = await mkdtemp(join(tmpdir(), "pi-worker-eval-git-shim-"));
    try {
      const shim = [
        "#!/bin/sh",
        "seen_checkout=0",
        "seen_task_branch=0",
        'for arg in "$@"; do',
        '  if [ "$arg" = "checkout" ]; then seen_checkout=1; fi',
        '  case "$arg" in jumi/issue-*) seen_task_branch=1 ;; esac',
        "done",
        'if [ "$seen_checkout" = "1" ] && [ "$seen_task_branch" = "1" ]; then',
        '  echo "forced baseline checkout failure" >&2',
        "  exit 42",
        "fi",
        `exec ${JSON.stringify(REAL_GIT)} "$@"`,
        "",
      ].join("\n");
      await writeFile(join(binDir, "git"), shim, "utf8");
      await chmod(join(binDir, "git"), 0o755);
      const { record, observed, invocations } = await runPiCase({
        fixture,
        files: ["sum.js"],
        extraEnv: { PATH: `${binDir}:${process.env.PATH ?? ""}` },
        act: async () => {
          throw new Error("agent must not run after a failed baseline checkout");
        },
      });
      expect(invocations).toBe(0);
      expect(observed).toBeNull();
      expect(record.verdict).toBe("inconclusive");
      expect(record.failedAssertions).toEqual([]);
      expect(record.inconclusiveReason).toMatch(/eval git infrastructure: checkout failed/);
      expect(record.outcome).toBe("provider-failure");
      expect(record.jobStatus).toBe("error");
      expect(record.hiddenCheck).toBe("skip");
      expect(record.pushedSha).toBeNull();
      expect(record.baseSha).toMatch(/^[0-9a-f]{40}$/);
    } finally {
      await rm(binDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
