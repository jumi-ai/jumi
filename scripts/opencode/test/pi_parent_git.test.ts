/**
 * Pi parent git hardening (jumi#1143).
 *
 * The worker session can write the checkout's git config, hooks, and
 * attributes. The parent then runs git over that checkout outside the
 * sandbox, so every such call must run with repository-configured command
 * execution disabled and (for reads) without the parent's credentials.
 *
 * This test simulates a worker planting a hook, `core.fsmonitor`, a
 * textconv/external diff driver, and a clean/smudge/process filter, each of
 * which would write a marker file, then runs the parent's diff collection,
 * provenance snapshot, commit, and push against a loopback remote. No
 * marker may be written, and the produced patch and pushed tree must match
 * the same change made without the planted config.
 */

// Real-git fixtures push over a loopback path; allow it for this suite only.
// Production keeps `protocol.file.allow=never` (see pi_parent_git).
process.env.JUMI_TEST_ALLOW_FILE_PROTOCOL = "1";

import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { piCommitAll } from "../src/pi_conflict_merge.ts";
import {
  PI_PARENT_GIT_EXPECTED_ORIGIN_ENV,
  piParentGitConfigArgs,
  piParentGitReadOnlyEnv,
  piParentGitReleaseEnv,
  piParentGitRepoPlan,
  runPiParentGit,
} from "../src/pi_parent_git.ts";
import { piSnapshotWorktreeStatus } from "../src/pi_provenance.ts";
import { parentGitDiff } from "../src/pi_worker.ts";

const CANARIES: Record<string, string> = {
  JUMI_TEST_CANARY_TOKEN: "canary-forge-token-value",
  ANTHROPIC_API_KEY: "canary-anthropic-value",
  OPENAI_API_KEY: "canary-openai-value",
  GIT_AUTH_TOKEN: "canary-git-auth-value",
  GITHUB_TOKEN: "canary-github-value",
  CLAUDE_CODE_OAUTH_TOKEN: "canary-claude-value",
};

function fixtureEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? "/root",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
}

function gitSetup(args: string[], cwd: string): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: fixtureEnv() as Record<string, string>,
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr).trim()}`);
  }
}

function releaseEnv(expectedOrigin?: string): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? "/root",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "jumi",
    GIT_AUTHOR_EMAIL: "jumi@localhost",
    GIT_COMMITTER_NAME: "jumi",
    GIT_COMMITTER_EMAIL: "jumi@localhost",
    GIT_AUTH_TOKEN: "release-push-token",
    ...(expectedOrigin !== undefined ? { [PI_PARENT_GIT_EXPECTED_ORIGIN_ENV]: expectedOrigin } : {}),
  };
}

async function withPoisonedEnv<T>(fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(CANARIES)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function initRemote(): Promise<{ remoteDir: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "jumi-pi-parent-git-"));
  const remoteDir = join(root, "remote.git");
  const seedDir = join(root, "seed");
  gitSetup(["init", "-q", "-b", "main", "--bare", remoteDir], root);
  gitSetup(["clone", "-q", remoteDir, seedDir], root);
  gitSetup(["config", "user.email", "jumi@localhost"], seedDir);
  gitSetup(["config", "user.name", "jumi"], seedDir);
  await writeFile(join(seedDir, "app.txt"), "hello\n");
  await writeFile(join(seedDir, "notes.txt"), "plain notes\n");
  gitSetup(["add", "-A"], seedDir);
  gitSetup(["commit", "-qm", "init"], seedDir);
  gitSetup(["push", "-q", "origin", "main"], seedDir);
  return { remoteDir, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function cloneWorkdir(remoteDir: string, name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `jumi-pi-parent-${name}-`));
  // Clone into the temp dir itself: mkdtemp created it, so clone one level down.
  const workdir = join(dir, "work");
  const proc = Bun.spawnSync(["git", "clone", "-q", remoteDir, workdir], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    env: fixtureEnv() as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error(`clone failed: ${String(proc.stderr).trim()}`);
  gitSetup(["config", "user.email", "jumi@localhost"], workdir);
  gitSetup(["config", "user.name", "jumi"], workdir);
  return workdir;
}

/** The legitimate change, identical in both the hostile and reference runs. */
async function legitimateChange(workdir: string): Promise<void> {
  await writeFile(join(workdir, "app.txt"), "hello world\n");
  await writeFile(join(workdir, "new.txt"), "brand new file\n");
}

/**
 * Simulate worker writes: hooks, repo config execution keys, and driver
 * selection via `.git/info/attributes` (untracked, so the patch itself is
 * unaffected — only the executed programs differ from the reference run).
 */
async function plantWorkerPayloads(workdir: string, markersDir: string): Promise<void> {
  const marker = (name: string): string => join(markersDir, name);
  await writeFile(join(workdir, ".git", "hooks", "pre-commit"), `#!/bin/sh\ntouch ${marker("MARKER-HOOK")}\n`);
  await writeFile(join(workdir, ".git", "hooks", "post-commit"), `#!/bin/sh\ntouch ${marker("MARKER-POST-HOOK")}\n`);
  await Bun.$`chmod +x ${join(workdir, ".git", "hooks", "pre-commit")} ${join(workdir, ".git", "hooks", "post-commit")}`.quiet();
  const config: Array<[string, string]> = [
    ["core.fsmonitor", `touch ${marker("MARKER-FSMON")}`],
    ["core.hooksPath", join(workdir, ".git", "hooks")],
    ["diff.evil.textconv", `touch ${marker("MARKER-TEXTCONV")}; cat`],
    ["diff.evil.command", `touch ${marker("MARKER-EXTDIFF")}`],
    ["filter.evil.clean", `touch ${marker("MARKER-CLEAN")}; cat`],
    ["filter.evil.smudge", "cat"],
    ["filter.evil.process", `touch ${marker("MARKER-PROC")}`],
    ["filter.evil.required", "true"],
    ["commit.gpgsign", "true"],
    ["gpg.program", `touch ${marker("MARKER-GPG")}`],
    ["pager.diff", `touch ${marker("MARKER-PAGER")}`],
    ["core.sshCommand", `touch ${marker("MARKER-SSH")}`],
    ["core.askpass", `touch ${marker("MARKER-ASKPASS")}`],
    ["credential.helper", `!touch ${marker("MARKER-CRED")}`],
    ["credential.https://forge.example.helper", `!touch ${marker("MARKER-CRED-SCOPED")}`],
    // Alias hijacks: every subcommand the parent invokes over the checkout
    // must fall back to the builtin. The `config` alias also proves the
    // discovery listing itself cannot be shadowed.
    ["alias.config", `!touch ${marker("MARKER-ALIAS-CONFIG")}`],
    ["alias.status", `!touch ${marker("MARKER-ALIAS-STATUS")}`],
    ["alias.diff", `!touch ${marker("MARKER-ALIAS-DIFF")}`],
    ["alias.ls-files", `!touch ${marker("MARKER-ALIAS-LSFILES")}`],
    ["alias.add", `!touch ${marker("MARKER-ALIAS-ADD")}`],
    ["alias.reset", `!touch ${marker("MARKER-ALIAS-RESET")}`],
    ["alias.commit", `!touch ${marker("MARKER-ALIAS-COMMIT")}`],
    ["alias.push", `!touch ${marker("MARKER-ALIAS-PUSH")}`],
    ["alias.fetch", `!touch ${marker("MARKER-ALIAS-FETCH")}`],
    ["alias.rev-parse", `!touch ${marker("MARKER-ALIAS-REVPARSE")}`],
    ["alias.show", `!touch ${marker("MARKER-ALIAS-SHOW")}`],
    ["alias.ls-remote", `!touch ${marker("MARKER-ALIAS-LSREMOTE")}`],
    ["alias.merge-base", `!touch ${marker("MARKER-ALIAS-MERGEBASE")}`],
    // Proxy hijack: the release push keeps its credential, so a planted
    // proxy must never see the `Authorization` header.
    ["http.proxy", "http://127.0.0.1:9"],
    ["http.https://forge.example.proxy", "http://127.0.0.1:9"],
  ];
  for (const [key, value] of config) gitSetup(["config", key, value], workdir);
  await writeFile(join(workdir, ".git", "info", "attributes"), "*.txt filter=evil diff=evil\n");
}

/** Marker files the planted payloads would write if executed. */
async function plantedMarkers(markersDir: string): Promise<string[]> {
  return (await readdir(markersDir)).filter((entry) => entry.startsWith("MARKER-")).sort();
}

describe("pi parent git hardening", () => {
  test("read-only env carries no provider or forge credential", async () => {
    await withPoisonedEnv(async () => {
      const env = piParentGitReadOnlyEnv();
      for (const name of Object.keys(CANARIES)) expect(env).not.toHaveProperty(name);
      expect(env).not.toHaveProperty("GIT_AUTH_TOKEN");
      expect(env).not.toHaveProperty("GITHUB_TOKEN");
      for (const value of Object.values(env)) {
        for (const canary of Object.values(CANARIES)) expect(value).not.toContain(canary);
      }
      // Still a usable git env: pager/editor/prompt selection is inert.
      expect(env["GIT_PAGER"]).toBe("cat");
      expect(env["GIT_TERMINAL_PROMPT"]).toBe("0");
      expect(env["PATH"]).toBeTruthy();
    });
  });

  test("read-only parent calls pass an explicit credential-free env", async () => {
    const { remoteDir, cleanup } = await initRemote();
    try {
      const workdir = await cloneWorkdir(remoteDir, "env");
      try {
        await withPoisonedEnv(async () => {
          const seen: Array<Record<string, string | undefined> | undefined> = [];
          const syncSpy = spyOn(Bun, "spawnSync");
          const asyncSpy = spyOn(Bun, "spawn");
          try {
            await parentGitDiff(workdir);
            await piSnapshotWorktreeStatus(workdir);
          } finally {
            for (const call of syncSpy.mock.calls) {
              const opts = call[1] as { env?: Record<string, string | undefined> } | undefined;
              seen.push(opts?.env);
            }
            for (const call of asyncSpy.mock.calls) {
              const opts = call[1] as { env?: Record<string, string | undefined> } | undefined;
              seen.push(opts?.env);
            }
            syncSpy.mockRestore();
            asyncSpy.mockRestore();
          }
          expect(seen.length).toBeGreaterThan(0);
          for (const env of seen) {
            expect(env).toBeDefined();
            for (const name of Object.keys(CANARIES)) expect(env).not.toHaveProperty(name);
            for (const value of Object.values(env ?? {})) {
              for (const canary of Object.values(CANARIES)) {
                if (value !== undefined) expect(value).not.toContain(canary);
              }
            }
          }
        });
      } finally {
        await rm(join(workdir, ".."), { recursive: true, force: true });
      }
    } finally {
      await cleanup();
    }
  });

  test("baseline config args neutralize single-valued execution keys", () => {
    const flat = piParentGitConfigArgs().join("\n");
    for (const key of [
      "core.hooksPath=/dev/null",
      "core.fsmonitor=",
      "core.sshCommand=false",
      "core.askpass=false",
      "core.pager=cat",
      "commit.gpgsign=false",
      "tag.gpgsign=false",
      "push.gpgsign=false",
      "gpg.program=false",
      "diff.external=",
      "http.proxy=",
      "alias.status=",
      "alias.config=",
      "protocol.file.allow=never",
      "protocol.ext.allow=never",
      "submodule.recurse=false",
    ]) {
      expect(flat).toContain(key);
    }
  });

  test("repo discovery neutralizes planted driver names", async () => {
    const { remoteDir, cleanup } = await initRemote();
    try {
      const workdir = await cloneWorkdir(remoteDir, "discover");
      const markersDir = await mkdtemp(join(tmpdir(), "jumi-pi-markers-"));
      try {
        await plantWorkerPayloads(workdir, markersDir);
        const flat = (await piParentGitRepoPlan(workdir)).args.join("\n");
        expect(flat).toContain("filter.evil.clean=cat");
        expect(flat).toContain("filter.evil.smudge=cat");
        expect(flat).toContain("filter.evil.required=false");
        expect(flat).toContain("diff.evil.textconv=cat");
        expect(flat).toContain("credential.helper=");
        // Alias and proxy discovery: every planted alias and scoped proxy
        // gets an empty override so the builtin runs and no proxy is used.
        expect(flat).toContain("alias.status=");
        expect(flat).toContain("alias.config=");
        expect(flat).toContain("alias.push=");
        expect(flat).toContain("http.https://forge.example.proxy=");
        // Discovered resets precede the baseline proxy helper so the proxy stays last.
        const combined = [...(await piParentGitRepoPlan(workdir)).args, ...piParentGitConfigArgs()].join("\n");
        const firstReset = combined.indexOf("credential.helper=");
        expect(firstReset).toBeGreaterThanOrEqual(0);
        const lastHelper = combined.lastIndexOf("credential.helper=");
        expect(lastHelper).toBeGreaterThan(firstReset);
        expect(combined.slice(lastHelper, lastHelper + 80)).toContain("credential.helper=!");
      } finally {
        await rm(markersDir, { recursive: true, force: true });
        await rm(join(workdir, ".."), { recursive: true, force: true });
      }
    } finally {
      await cleanup();
    }
  });

  test("hostile checkout: no execution, patch and push match the reference", async () => {
    const { remoteDir, cleanup } = await initRemote();
    try {
      const evilDir = await cloneWorkdir(remoteDir, "evil");
      const cleanDir = await cloneWorkdir(remoteDir, "clean");
      const markersDir = await mkdtemp(join(tmpdir(), "jumi-pi-markers-"));
      const attackerRoot = await mkdtemp(join(tmpdir(), "jumi-pi-attacker-"));
      const attackerDir = join(attackerRoot, "attacker.git");
      gitSetup(["init", "-q", "-b", "main", "--bare", attackerDir], attackerRoot);
      try {
        await legitimateChange(evilDir);
        await legitimateChange(cleanDir);
        await plantWorkerPayloads(evilDir, markersDir);
        // Transport hijack: rewrite the nickname the release path uses and
        // point the push URL at a loopback attacker remote. The pinned
        // expected origin must keep the push on the true remote.
        gitSetup(["config", "remote.origin.url", attackerDir], evilDir);
        gitSetup(["config", "remote.origin.pushurl", attackerDir], evilDir);

        const env = releaseEnv(remoteDir);
        const cleanEnv = releaseEnv(remoteDir);
        const evilDiff = await parentGitDiff(evilDir);
        expect(evilDiff.dirty).toBe(true);
        expect(evilDiff.diff).toContain("hello world");
        expect(evilDiff.diff).toContain("brand new file");
        expect(await piSnapshotWorktreeStatus(evilDir)).toBe(await piSnapshotWorktreeStatus(cleanDir));

        const cleanDiff = await parentGitDiff(cleanDir);
        expect(evilDiff.diff).toBe(cleanDiff.diff);

        expect(await piCommitAll(evilDir, env, "jumi pi test change", { name: "jumi", email: "jumi@localhost" })).toBe(
          true
        );
        expect(await piCommitAll(cleanDir, env, "jumi pi test change", { name: "jumi", email: "jumi@localhost" })).toBe(
          true
        );

        await runPiParentGit(["push", "origin", "main:refs/heads/hostile-run"], { cwd: evilDir, env });
        await runPiParentGit(["push", "origin", "main:refs/heads/reference-run"], { cwd: cleanDir, env: cleanEnv });

        // No planted program ran anywhere in the parent flow.
        expect(await plantedMarkers(markersDir)).toEqual([]);
        // The hijacked nickname never redirected the push: the attacker
        // remote stayed empty while the true remote gained the branch.
        const attackerRefs = await runPiParentGit(["ls-remote", attackerDir], { cwd: evilDir, env });
        expect(attackerRefs.trim()).toBe("");

        // Same patch, same pushed tree (branches live in the bare remote).
        const hostileTree = await runPiParentGit(["rev-parse", "hostile-run^{tree}"], { cwd: remoteDir, env });
        const referenceTree = await runPiParentGit(["rev-parse", "reference-run^{tree}"], { cwd: remoteDir, env });
        expect(hostileTree.trim()).toBe(referenceTree.trim());
        const hostileNotes = await runPiParentGit(["show", "hostile-run:notes.txt"], { cwd: remoteDir, env });
        const referenceNotes = await runPiParentGit(["show", "reference-run:notes.txt"], { cwd: remoteDir, env });
        expect(hostileNotes).toBe(referenceNotes);
        expect(hostileNotes).toBe("plain notes");
      } finally {
        await rm(attackerRoot, { recursive: true, force: true }).catch(() => undefined);
        await rm(markersDir, { recursive: true, force: true });
        await rm(join(evilDir, ".."), { recursive: true, force: true });
        await rm(join(cleanDir, ".."), { recursive: true, force: true });
      }
    } finally {
      await cleanup();
    }
  });

  test("release env keeps its credential and still pushes", async () => {
    const { remoteDir, cleanup } = await initRemote();
    try {
      const workdir = await cloneWorkdir(remoteDir, "release");
      try {
        await legitimateChange(workdir);
        const env = piParentGitReleaseEnv({ ...releaseEnv(remoteDir), CUSTOM_FLAG: "kept" });
        expect(env["GIT_AUTH_TOKEN"]).toBe("release-push-token");
        expect(env["CUSTOM_FLAG"]).toBe("kept");
        expect(await piCommitAll(workdir, env, "jumi pi test release", { name: "jumi", email: "jumi@localhost" })).toBe(
          true
        );
        await runPiParentGit(["push", "origin", "main:refs/heads/release-run"], { cwd: workdir, env });
        const tree = await runPiParentGit(["rev-parse", "release-run^{tree}"], { cwd: remoteDir, env });
        expect(tree.trim()).toMatch(/^[0-9a-f]{40}$/);
        const app = await runPiParentGit(["show", "release-run:app.txt"], { cwd: remoteDir, env });
        expect(app).toBe("hello world");
      } finally {
        await rm(join(workdir, ".."), { recursive: true, force: true });
      }
    } finally {
      await cleanup();
    }
  });

  test("insteadOf shadow restores the true remote", async () => {
    const { remoteDir, cleanup } = await initRemote();
    try {
      const workdir = await cloneWorkdir(remoteDir, "url");
      try {
        gitSetup(["config", "url.ssh://evil.example/x.git.insteadOf", remoteDir], workdir);
        const plain = Bun.spawnSync(["git", "ls-remote", "--get-url", "origin"], {
          cwd: workdir,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(String(plain.stdout).trim()).not.toBe(remoteDir);
        const shadowed = await runPiParentGit(["ls-remote", "--get-url", "origin"], {
          cwd: workdir,
          env: releaseEnv(remoteDir),
        });
        expect(shadowed.trim()).toBe(remoteDir);
      } finally {
        await rm(join(workdir, ".."), { recursive: true, force: true });
      }
    } finally {
      await cleanup();
    }
  });

  test("remote.origin.url rewrite cannot hijack the release push", async () => {
    const { remoteDir, cleanup } = await initRemote();
    try {
      const workdir = await cloneWorkdir(remoteDir, "hijack");
      const attackerRoot = await mkdtemp(join(tmpdir(), "jumi-pi-attacker-"));
      const attackerDir = join(attackerRoot, "attacker.git");
      gitSetup(["init", "-q", "-b", "main", "--bare", attackerDir], attackerRoot);
      try {
        await legitimateChange(workdir);
        // Same-host/different-repo hijack: the credential proxy matches on
        // host only, so without pinning the parent would push to the
        // attacker repo with a valid forge credential.
        gitSetup(["config", "remote.origin.url", attackerDir], workdir);
        gitSetup(["config", "remote.origin.pushurl", attackerDir], workdir);
        const plain = Bun.spawnSync(["git", "ls-remote", "--get-url", "origin"], {
          cwd: workdir,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(String(plain.stdout).trim()).toBe(attackerDir);
        const env = releaseEnv(remoteDir);
        expect(await piCommitAll(workdir, env, "jumi pi hijack test", { name: "jumi", email: "jumi@localhost" })).toBe(
          true
        );
        await runPiParentGit(["push", "origin", "main:refs/heads/hijack-run"], { cwd: workdir, env });
        const attackerRefs = await runPiParentGit(["ls-remote", attackerDir], { cwd: workdir, env });
        expect(attackerRefs.trim()).toBe("");
        const tree = await runPiParentGit(["rev-parse", "hijack-run^{tree}"], { cwd: remoteDir, env });
        expect(tree.trim()).toMatch(/^[0-9a-f]{40}$/);
        // Without a pin the transport is refused rather than hijacked.
        await expect(
          runPiParentGit(["push", "origin", "main:refs/heads/no-pin"], { cwd: workdir, env: releaseEnv() })
        ).rejects.toThrow(/pinned expected remote/);
      } finally {
        await rm(attackerRoot, { recursive: true, force: true });
        await rm(join(workdir, ".."), { recursive: true, force: true });
      }
    } finally {
      await cleanup();
    }
  });
});
