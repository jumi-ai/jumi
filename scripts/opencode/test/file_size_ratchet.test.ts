import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkFileSizes,
  countLines,
  MAX_GROWTH_LINES,
  MAX_NEW_FILE_LINES,
  readLineCounts,
  readLineCountsAtCommit,
  resolveBaseCommit,
  runFileSizeRatchet,
} from "../src/file_size_ratchet.ts";

const CI_ENV = { GITHUB_ACTIONS: "true" };
const LOCAL_ENV: Record<string, string | undefined> = {};

function git(repo: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env } as Record<string, string>,
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString().trim()}`);
  }
  return proc.stdout.toString().trim();
}

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ratchet-"));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "ratchet@test"]);
  git(dir, ["config", "user.name", "ratchet"]);
  return dir;
}

function writeSrcFile(repo: string, rel: string, lines: number): void {
  const full = join(repo, "src", rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, lines === 0 ? "" : `${Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join("\n")}\n`);
}

function commitAll(repo: string, message: string): string {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function amendAll(repo: string): string {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "--amend", "--no-edit"]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function checkAgainstBase(
  repo: string,
  env: Record<string, string | undefined>
): ReturnType<typeof runFileSizeRatchet> {
  return runFileSizeRatchet(repo, join(repo, "src"), "src", env);
}

function expectPass(result: ReturnType<typeof runFileSizeRatchet>): void {
  console.log(result.notice);
  if (result.kind === "error") {
    throw new Error(`expected a pass but the check errored: ${result.notice}`);
  }
  if (result.kind === "skipped") {
    throw new Error(`expected a comparison but the check skipped: ${result.notice}`);
  }
  if (result.failures.length > 0) {
    throw new Error(`${result.notice}\n${result.failures.join("\n")}`);
  }
}

function expectFail(result: ReturnType<typeof runFileSizeRatchet>, file: string): void {
  console.log(result.notice);
  if (result.kind === "error") {
    throw new Error(`expected failures but the check errored: ${result.notice}`);
  }
  if (result.kind === "skipped") {
    throw new Error(`expected failures but the check skipped: ${result.notice}`);
  }
  expect(result.failures.length).toBeGreaterThan(0);
  expect(result.failures.some((f) => f.includes(file))).toBe(true);
}

describe("file-size ratchet", () => {
  test("live tree stays within +50 and 2000 of the base commit", () => {
    const srcDir = join(import.meta.dir, "..", "src");
    let repoRoot = join(import.meta.dir, "..", "..", "..");
    const toplevel = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], {
      cwd: import.meta.dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env } as Record<string, string>,
    });
    if (toplevel.exitCode === 0 && toplevel.stdout.toString().trim()) {
      repoRoot = toplevel.stdout.toString().trim();
    }
    const result = runFileSizeRatchet(repoRoot, srcDir, "scripts/opencode/src", process.env);
    console.log(result.notice);
    if (result.kind === "error") {
      throw new Error(result.notice);
    }
    if (result.kind === "skipped") {
      if (process.env.GITHUB_ACTIONS === "true") {
        throw new Error(`expected a comparison in CI but the check skipped: ${result.notice}`);
      }
      return;
    }
    if (result.failures.length > 0) {
      throw new Error(`${result.notice}\n${result.failures.join("\n")}`);
    }
    expect(result.notice).toContain(result.baseSha);
  });

  test("boundary: +50 passes, +51 fails", () => {
    const repo = initRepo();
    try {
      writeSrcFile(repo, "a.ts", 100);
      commitAll(repo, "base");
      writeSrcFile(repo, "a.ts", 100 + MAX_GROWTH_LINES);
      commitAll(repo, "head");
      expectPass(checkAgainstBase(repo, CI_ENV));
      writeSrcFile(repo, "a.ts", 100 + MAX_GROWTH_LINES + 1);
      amendAll(repo);
      const result = checkAgainstBase(repo, CI_ENV);
      expectFail(result, "a.ts");
      expect(result.kind === "compared" && result.failures[0]).toContain("split it instead of growing it");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("new files: 2000 lines pass, 2001 fail", () => {
    const repo = initRepo();
    try {
      writeSrcFile(repo, "a.ts", 10);
      commitAll(repo, "base");
      writeSrcFile(repo, "new.ts", MAX_NEW_FILE_LINES);
      commitAll(repo, "head");
      expectPass(checkAgainstBase(repo, CI_ENV));
      writeSrcFile(repo, "new.ts", MAX_NEW_FILE_LINES + 1);
      amendAll(repo);
      expectFail(checkAgainstBase(repo, CI_ENV), "new.ts");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a split passes: the original shrinks and the new modules stay under 2000", () => {
    const repo = initRepo();
    try {
      writeSrcFile(repo, "big.ts", 1900);
      commitAll(repo, "base");
      writeSrcFile(repo, "big.ts", 400);
      writeSrcFile(repo, "part1.ts", 900);
      writeSrcFile(repo, "part2.ts", 900);
      commitAll(repo, "split");
      expectPass(checkAgainstBase(repo, CI_ENV));
      expect(checkFileSizes({ "big.ts": 1900 }, { "big.ts": 400, "part1.ts": 900, "part2.ts": 900 })).toEqual([]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a head that only shrinks one file passes with no other file changed", () => {
    const repo = initRepo();
    try {
      writeSrcFile(repo, "a.ts", 120);
      writeSrcFile(repo, "b.ts", 80);
      const baseSha = commitAll(repo, "base");
      expect(readLineCountsAtCommit(repo, baseSha, "src")).toEqual({ "a.ts": 120, "b.ts": 80 });
      writeSrcFile(repo, "a.ts", 40);
      commitAll(repo, "shrink");
      const result = checkAgainstBase(repo, CI_ENV);
      expectPass(result);
      expect(readLineCounts(join(repo, "src"))).toEqual({ "a.ts": 40, "b.ts": 80 });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("two branches that change different files both pass after one is merged into the other", () => {
    const repo = initRepo();
    try {
      writeSrcFile(repo, "a.ts", 100);
      writeSrcFile(repo, "b.ts", 100);
      const base = commitAll(repo, "base");
      git(repo, ["update-ref", "refs/remotes/origin/main", base]);
      git(repo, ["checkout", "-qb", "feat-a"]);
      writeSrcFile(repo, "a.ts", 110);
      commitAll(repo, "feat a");
      git(repo, ["checkout", "-q", "main"]);
      git(repo, ["checkout", "-qb", "feat-b", base]);
      writeSrcFile(repo, "b.ts", 110);
      commitAll(repo, "feat b");
      git(repo, ["merge", "-q", "--no-ff", "feat-a", "-m", "merge feat-a into feat-b"]);
      const result = checkAgainstBase(repo, LOCAL_ENV);
      expectPass(result);
      // No shared baseline file changed: only the two feature files differ from base.
      const baseCounts = readLineCountsAtCommit(repo, base, "src");
      const current = readLineCounts(join(repo, "src"));
      expect(Object.keys(current).sort()).toEqual(Object.keys(baseCounts).sort());
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("with no resolvable base the check passes and prints the skip notice", () => {
    const repo = initRepo();
    try {
      writeSrcFile(repo, "a.ts", 10);
      commitAll(repo, "base");
      writeSrcFile(repo, "a.ts", 10 + MAX_GROWTH_LINES + 500);
      const result = checkAgainstBase(repo, LOCAL_ENV);
      if (result.kind !== "skipped") {
        throw new Error(`expected a skip but got: ${result.notice}`);
      }
      expect(result.notice).toContain("skipped");
      expect(result.notice).toContain("no resolvable base");
      expect(result.notice.trim().split("\n")).toHaveLength(1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("in CI with no resolvable base the check errors instead of passing", () => {
    const repo = initRepo();
    try {
      writeSrcFile(repo, "a.ts", 10);
      commitAll(repo, "only commit");
      const result = checkAgainstBase(repo, CI_ENV);
      if (result.kind !== "error") {
        throw new Error(`expected an error but got: ${result.notice}`);
      }
      expect(result.notice).toContain("file-size ratchet error");
      expect(result.notice).toContain("no resolvable base");
      expect(result.notice.trim().split("\n")).toHaveLength(1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("requireBase turns an unresolvable local base into an error for pre-push verify", () => {
    const repo = initRepo();
    try {
      writeSrcFile(repo, "a.ts", 10);
      commitAll(repo, "only commit");
      const skipped = runFileSizeRatchet(repo, join(repo, "src"), "src", LOCAL_ENV);
      expect(skipped.kind).toBe("skipped");
      const strict = runFileSizeRatchet(repo, join(repo, "src"), "src", LOCAL_ENV, { requireBase: true });
      if (strict.kind !== "error") {
        throw new Error(`expected an error but got: ${strict.notice}`);
      }
      expect(strict.notice).toContain("file-size ratchet error");
      expect(strict.notice).toContain("no resolvable base");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("requireBase compares dirty working-tree edits against the merge-base", () => {
    const repo = initRepo();
    try {
      writeSrcFile(repo, "a.ts", 100);
      const base = commitAll(repo, "base");
      git(repo, ["update-ref", "refs/remotes/origin/main", base]);
      git(repo, ["checkout", "-qb", "feature"]);
      // Dirty (uncommitted) follow-up edits count cumulatively toward the +50 budget.
      writeSrcFile(repo, "a.ts", 100 + MAX_GROWTH_LINES);
      const passing = runFileSizeRatchet(repo, join(repo, "src"), "src", LOCAL_ENV, { requireBase: true });
      expectPass(passing);
      writeSrcFile(repo, "a.ts", 100 + MAX_GROWTH_LINES + 1);
      const failing = runFileSizeRatchet(repo, join(repo, "src"), "src", LOCAL_ENV, { requireBase: true });
      expectFail(failing, "a.ts");
      expect(failing.kind === "compared" && failing.baseSha).toBe(base);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("an unreadable baseline fails instead of passing as empty", () => {
    const repo = initRepo();
    try {
      writeSrcFile(repo, "a.ts", 10);
      commitAll(repo, "base");
      expect(() => readLineCountsAtCommit(repo, "deadbeef".repeat(5), "src")).toThrow();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("base resolution picks the merge commit's first parent in the CI shape", () => {
    const repo = initRepo();
    try {
      writeSrcFile(repo, "a.ts", 10);
      commitAll(repo, "base");
      git(repo, ["checkout", "-qb", "feature"]);
      writeSrcFile(repo, "a.ts", 20);
      commitAll(repo, "feature change");
      git(repo, ["checkout", "-q", "main"]);
      writeSrcFile(repo, "b.ts", 5);
      const mainTip = commitAll(repo, "main change");
      git(repo, ["merge", "-q", "--no-ff", "feature", "-m", "merge feature"]);
      const resolved = resolveBaseCommit(repo, CI_ENV);
      expect(resolved.kind).toBe("resolved");
      if (resolved.kind !== "resolved") throw new Error("unresolved");
      expect(resolved.via).toBe("ci-parent");
      expect(resolved.sha).toBe(mainTip);
      expect(resolved.sha).toBe(git(repo, ["rev-parse", "HEAD^1"]));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("base resolution picks the merge-base in the local shape", () => {
    const repo = initRepo();
    try {
      writeSrcFile(repo, "a.ts", 10);
      const base = commitAll(repo, "base");
      git(repo, ["update-ref", "refs/remotes/origin/main", base]);
      git(repo, ["checkout", "-qb", "feature"]);
      writeSrcFile(repo, "a.ts", 20);
      commitAll(repo, "feature change");
      // Advance the remote-tracking default branch with an unrelated commit.
      git(repo, ["checkout", "-q", "main"]);
      writeSrcFile(repo, "unrelated.ts", 5);
      const newMain = commitAll(repo, "unrelated");
      git(repo, ["update-ref", "refs/remotes/origin/main", newMain]);
      git(repo, ["checkout", "-q", "feature"]);
      const resolved = resolveBaseCommit(repo, LOCAL_ENV);
      expect(resolved.kind).toBe("resolved");
      if (resolved.kind !== "resolved") throw new Error("unresolved");
      expect(resolved.via).toBe("merge-base");
      expect(resolved.sha).toBe(base);
      expect(resolved.sha).toBe(git(repo, ["merge-base", "HEAD", "origin/main"]));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("counting matches the ratchet: trailing newlines and src-relative keys", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a\n")).toBe(1);
    expect(countLines("a\nb")).toBe(2);
    expect(countLines("a\nb\n")).toBe(2);
    const repo = initRepo();
    try {
      writeSrcFile(repo, "sub/util.ts", 3);
      writeSrcFile(repo, "top.ts", 2);
      commitAll(repo, "base");
      const counts = readLineCounts(join(repo, "src"));
      expect(counts["sub/util.ts"]).toBe(3);
      expect(counts["top.ts"]).toBe(2);
      expect(Object.keys(counts).filter((f) => f.includes("/"))).not.toEqual([]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
