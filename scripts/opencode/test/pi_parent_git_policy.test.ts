import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPiParentGit } from "../src/pi_parent_git.ts";
import { piSnapshotWorktreeStatus } from "../src/pi_provenance.ts";
import { parentGitDiff } from "../src/pi_worker.ts";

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

async function withRepo(fn: (workdir: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "jumi-pi-parent-policy-"));
  const workdir = join(root, "work");
  try {
    gitSetup(["init", "-q", "-b", "main", workdir], root);
    gitSetup(["config", "user.email", "jumi@localhost"], workdir);
    gitSetup(["config", "user.name", "jumi"], workdir);
    await writeFile(join(workdir, "app.txt"), "hello\n");
    gitSetup(["add", "-A"], workdir);
    gitSetup(["commit", "-qm", "init"], workdir);
    await fn(workdir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function plantDistinctFilterKeys(workdir: string): void {
  for (const [key, value] of [
    ["filter.CaseFoo.clean", "cat"],
    ["filter.casefoo.clean", "cat"],
    ["filter.casefoo.smudge", "cat"],
    ["filter.a=b.clean", "cat"],
    ["filter.dup.clean", "cat"],
    ["filter.dup.clean", "cat"],
    ["filter.other.clean", "cat"],
  ] as const) {
    gitSetup(["config", "--add", "--local", key, value], workdir);
  }
}

function effectiveSettings(
  argv: readonly string[],
  env: Record<string, string | undefined> | undefined
): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < argv.length - 1; i += 1) {
    if (argv[i] !== "-c") continue;
    const pair = argv[i + 1] ?? "";
    const cut = pair.indexOf("=");
    if (cut > 0) out.set(pair.slice(0, cut), pair.slice(cut + 1));
  }
  const count = Number(env?.GIT_CONFIG_COUNT ?? "0");
  for (let i = 0; i < count; i += 1) {
    const key = env?.[`GIT_CONFIG_KEY_${i}`];
    if (key) out.set(key, env?.[`GIT_CONFIG_VALUE_${i}`] ?? "");
  }
  return out;
}

describe("pi parent git shared config policy", () => {
  test("production runner resets distinct keys with case-sensitive subsections, = keys and repeats", async () => {
    await withRepo(async (workdir) => {
      plantDistinctFilterKeys(workdir);
      const listing = await runPiParentGit(["config", "--list", "--show-origin"], {
        cwd: workdir,
        env: fixtureEnv(),
      });
      const commandLine = new Set(
        listing
          .split("\n")
          .filter((line) => line.startsWith("command line:\t"))
          .map((line) => line.slice("command line:\t".length))
      );
      for (const key of [
        "filter.CaseFoo.clean",
        "filter.casefoo.clean",
        "filter.casefoo.smudge",
        "filter.a=b.clean",
        "filter.dup.clean",
        "filter.other.clean",
      ]) {
        expect(commandLine.has(`${key}=cat`), `effective reset missing for ${key}`).toBe(true);
      }
    });
  });

  test("successful discovery with no relevant settings runs the baseline only", async () => {
    await withRepo(async (workdir) => {
      const spawnSpy = spyOn(Bun, "spawn");
      try {
        await runPiParentGit(["version"], { cwd: workdir, env: fixtureEnv() });
        const operation = spawnSpy.mock.calls.find((call) => (call[0] as string[]).includes("version"));
        expect(operation).toBeDefined();
        const argv = operation?.[0] as string[];
        const opts = operation?.[1] as { env?: Record<string, string | undefined> } | undefined;
        expect(argv.join(" ")).toContain("core.fsmonitor=");
        expect(argv).not.toContain("filter.CaseFoo.clean=cat");
        expect(opts?.env?.GIT_CONFIG_COUNT).toBeUndefined();
      } finally {
        spawnSpy.mockRestore();
      }
    });
  });

  test("mixed-case URL rewrite sections are removed from the checkout config exactly", async () => {
    await withRepo(async (workdir) => {
      gitSetup(["config", "--local", "url.MixedCase.insteadOf", "https://example.invalid/"], workdir);
      gitSetup(["config", "--local", "url.Mix=Case.insteadOf", "https://example.invalid/other/"], workdir);
      await runPiParentGit(["version"], { cwd: workdir, env: fixtureEnv() });
      const local = gitSetup(["config", "--local", "--list"], workdir);
      expect(local).not.toContain("url.MixedCase");
      expect(local).not.toContain("url.Mix=Case");
      expect(local.toLowerCase()).not.toContain("url.mixedcase");
    });
  });

  test("patch and provenance snapshot subprocesses carry the effective resets", async () => {
    await withRepo(async (workdir) => {
      plantDistinctFilterKeys(workdir);
      const syncSpy = spyOn(Bun, "spawnSync");
      const asyncSpy = spyOn(Bun, "spawn");
      try {
        await parentGitDiff(workdir);
        await piSnapshotWorktreeStatus(workdir);
        const statusSync = syncSpy.mock.calls.find((call) => {
          const argv = call[0] as string[];
          return argv.includes("status") && argv.includes("--porcelain");
        });
        const statusAsync = asyncSpy.mock.calls.find((call) => {
          const argv = call[0] as string[];
          return argv.includes("status") && argv.includes("--porcelain");
        });
        expect(statusSync).toBeDefined();
        expect(statusAsync).toBeDefined();
        for (const call of [statusSync, statusAsync]) {
          const argv = call?.[0] as string[];
          const opts = call?.[1] as { env?: Record<string, string | undefined> } | undefined;
          const settings = effectiveSettings(argv, opts?.env);
          for (const key of [
            "filter.CaseFoo.clean",
            "filter.casefoo.clean",
            "filter.casefoo.smudge",
            "filter.a=b.clean",
            "filter.dup.clean",
            "filter.other.clean",
          ]) {
            expect(settings.get(key), `patch/snapshot reset missing for ${key}`).toBe("cat");
          }
        }
      } finally {
        syncSpy.mockRestore();
        asyncSpy.mockRestore();
      }
    });
  });

  test("a discovery failure skips the operation and succeeds on a fresh call", async () => {
    await withRepo(async (workdir) => {
      const configPath = join(workdir, ".git", "config");
      const original = await readFile(configPath);
      await writeFile(configPath, Buffer.concat([original, Buffer.from("\n[broken\n")]));
      try {
        const spawnSpy = spyOn(Bun, "spawn");
        try {
          await expect(runPiParentGit(["status", "--porcelain"], { cwd: workdir, env: fixtureEnv() })).rejects.toThrow(
            /discovery failed/
          );
          const operationSpawns = spawnSpy.mock.calls.filter((call) =>
            (call[0] as string[]).some((arg) => arg === "status" || arg === "diff" || arg === "ls-files")
          );
          expect(operationSpawns).toHaveLength(0);
        } finally {
          spawnSpy.mockRestore();
        }
        const syncSpy = spyOn(Bun, "spawnSync");
        try {
          await expect(parentGitDiff(workdir)).resolves.toEqual({ diff: "", dirty: false });
          expect(syncSpy.mock.calls.some((call) => (call[0] as string[]).some((arg) => arg === "status"))).toBe(false);
        } finally {
          syncSpy.mockRestore();
        }
        const asyncSpy = spyOn(Bun, "spawn");
        try {
          await expect(piSnapshotWorktreeStatus(workdir)).resolves.toBeUndefined();
          expect(asyncSpy.mock.calls.some((call) => (call[0] as string[]).some((arg) => arg === "status"))).toBe(false);
        } finally {
          asyncSpy.mockRestore();
        }
      } finally {
        await writeFile(configPath, original);
      }
      await expect(runPiParentGit(["status", "--porcelain"], { cwd: workdir, env: fixtureEnv() })).resolves.toBe("");
      await expect(parentGitDiff(workdir)).resolves.toEqual({ diff: "", dirty: false });
      await expect(piSnapshotWorktreeStatus(workdir)).resolves.toBe("");
    });
  });

  test("an undecodable execution key skips the operation and succeeds once fixed", async () => {
    await withRepo(async (workdir) => {
      const configPath = join(workdir, ".git", "config");
      const original = await readFile(configPath);
      const undecodable = Buffer.concat([
        original,
        Buffer.from([0x5b, 0x66, 0x69, 0x6c, 0x74, 0x65, 0x72, 0x20, 0x22, 0x62, 0x61, 0x64, 0xff, 0x22, 0x5d, 0x0a]),
        Buffer.from("\tclean = cat\n"),
      ]);
      await writeFile(configPath, undecodable);
      try {
        await expect(runPiParentGit(["status", "--porcelain"], { cwd: workdir, env: fixtureEnv() })).rejects.toThrow(
          /cannot represent repository config key losslessly/
        );
        await expect(parentGitDiff(workdir)).resolves.toEqual({ diff: "", dirty: false });
        await expect(piSnapshotWorktreeStatus(workdir)).resolves.toBeUndefined();
      } finally {
        await writeFile(configPath, original);
      }
      await expect(runPiParentGit(["status", "--porcelain"], { cwd: workdir, env: fixtureEnv() })).resolves.toBe("");
      await writeFile(join(workdir, "app.txt"), "changed\n");
      await expect(parentGitDiff(workdir)).resolves.toMatchObject({ dirty: true });
      await expect(piSnapshotWorktreeStatus(workdir)).resolves.toContain("app.txt");
    });
  });
});
