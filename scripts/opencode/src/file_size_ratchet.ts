/**
 * File-size ratchet: compare `src` TypeScript line counts against the base
 * commit instead of a committed baseline file.
 *
 * Rules (unchanged): an existing file may grow at most +50 lines past its
 * base count, and a file that does not exist at the base may be at most
 * 2,000 lines. Shrinking or deleting a file always passes.
 *
 * Base resolution:
 * - In GitHub Actions the base is `HEAD^1` (pull_request runs check out the
 *   merge commit whose first parent is the base branch tip; pushes to the
 *   default branch make it the previous tip).
 * - Outside CI the base is the merge-base of `HEAD` with the default
 *   branch's remote-tracking ref, compared against the working tree.
 * - With no resolvable base the check passes locally with a one-line skip
 *   notice. In CI an unresolvable base (or an unreadable baseline) is an
 *   error, never a pass, so a shallow or misconfigured checkout cannot go
 *   green without checking anything.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

export const MAX_NEW_FILE_LINES = 2000;
export const MAX_GROWTH_LINES = 50;

export function countLines(text: string): number {
  if (text === "") return 0;
  const parts = text.split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts.length;
}

/** Line counts for every `*.ts` file under `dir`, keyed by `dir`-relative path. */
export function readLineCounts(dir: string): Record<string, number> {
  const out: Record<string, number> = {};
  const walk = (current: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".ts")) continue;
      const key = relative(dir, full).split(sep).join("/");
      out[key] = countLines(readFileSync(full, "utf8"));
    }
  };
  walk(dir);
  return out;
}

export function checkFileSizes(baseline: Record<string, number>, current: Record<string, number>): string[] {
  const failures: string[] = [];
  for (const [file, lines] of Object.entries(current)) {
    const base = baseline[file];
    if (base === undefined) {
      if (lines > MAX_NEW_FILE_LINES) {
        failures.push(
          `${file}: new file has ${lines} lines, exceeding the ${MAX_NEW_FILE_LINES}-line limit; split it before landing.`
        );
      }
      continue;
    }
    if (lines > base + MAX_GROWTH_LINES) {
      failures.push(
        `${file}: has ${lines} lines, ${lines - base} over its baseline of ${base} (max +${MAX_GROWTH_LINES}); split it instead of growing it.`
      );
    }
  }
  return failures;
}

export type BaseResolution =
  | { kind: "resolved"; sha: string; via: "ci-parent" | "merge-base"; ref: string }
  | { kind: "skipped"; reason: string };

function runGit(repoRoot: string, args: string[]): { ok: boolean; stdout: string } {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env } as Record<string, string>,
  });
  const stdout = proc.stdout?.toString().trim() ?? "";
  return { ok: proc.exitCode === 0, stdout };
}

/**
 * Find the base commit. `env` defaults to `process.env` so tests can inject
 * `{ GITHUB_ACTIONS: "true" }` (CI shape) or `{}` (local shape) without
 * touching the real environment.
 */
export function resolveBaseCommit(
  repoRoot: string,
  env: Record<string, string | undefined> = process.env
): BaseResolution {
  if (env.GITHUB_ACTIONS === "true") {
    const parent = runGit(repoRoot, ["rev-parse", "HEAD^1"]);
    if (parent.ok && parent.stdout) {
      return { kind: "resolved", sha: parent.stdout, via: "ci-parent", ref: "HEAD^1" };
    }
    return {
      kind: "skipped",
      reason: "no resolvable base (HEAD^1 not found; shallow clone or missing history?)",
    };
  }
  const candidates: string[] = [];
  const symbolic = runGit(repoRoot, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (symbolic.ok && symbolic.stdout) {
    const ref = symbolic.stdout.replace(/^refs\/remotes\//, "").trim();
    if (ref) candidates.push(ref);
  }
  for (const fallback of ["origin/main", "origin/master"]) {
    if (!candidates.includes(fallback)) candidates.push(fallback);
  }
  for (const ref of candidates) {
    const verify = runGit(repoRoot, ["rev-parse", "--verify", ref]);
    if (!verify.ok) continue;
    const base = runGit(repoRoot, ["merge-base", "HEAD", ref]);
    if (base.ok && base.stdout) {
      return { kind: "resolved", sha: base.stdout, via: "merge-base", ref };
    }
  }
  return {
    kind: "skipped",
    reason: "no resolvable base (no remote-tracking default branch ref found)",
  };
}

/**
 * Line counts for every `*.ts` file under `srcPrefix` (repo-relative, posix,
 * e.g. `scripts/opencode/src`) at `sha`, keyed by `src`-relative path with
 * the same counting as {@link readLineCounts}.
 */
export function readLineCountsAtCommit(repoRoot: string, sha: string, srcPrefix: string): Record<string, number> {
  const out: Record<string, number> = {};
  const prefix = srcPrefix.replace(/\/+$/, "");
  const list = Bun.spawnSync(["git", "ls-tree", "-r", "--name-only", "-z", sha, "--", prefix], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env } as Record<string, string>,
  });
  if (list.exitCode !== 0) {
    throw new Error(`file-size ratchet: git ls-tree failed for ${sha}: ${list.stderr.toString().trim()}`);
  }
  const names = list.stdout
    .toString()
    .split("\0")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.endsWith(".ts"));
  for (const name of names) {
    const key = name.slice(prefix.length + 1);
    if (!key || key.includes("\\") || key.startsWith("/")) continue;
    const shown = Bun.spawnSync(["git", "show", `${sha}:${name}`], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env } as Record<string, string>,
    });
    if (shown.exitCode !== 0) {
      throw new Error(`file-size ratchet: git show failed for ${sha}:${name}: ${shown.stderr.toString().trim()}`);
    }
    out[key] = countLines(shown.stdout.toString());
  }
  return out;
}

export type RatchetResult =
  | { kind: "compared"; baseSha: string; via: string; ref: string; failures: string[]; notice: string }
  | { kind: "skipped"; reason: string; notice: string }
  | { kind: "error"; reason: string; notice: string };

/** Compare the working tree under `srcDir` against the base commit.
 *
 * `opts.requireBase` turns an unresolvable base into an `error` instead of
 * a local `skipped` pass. Pre-push verify passes it so a missing
 * remote-tracking default branch fails the push; the ordinary local check
 * (including `bun test`) keeps the skip behavior by omitting it. */
export function runFileSizeRatchet(
  repoRoot: string,
  srcDir: string,
  srcPrefix: string,
  env: Record<string, string | undefined> = process.env,
  opts: { requireBase?: boolean } = {}
): RatchetResult {
  const base = resolveBaseCommit(repoRoot, env);
  if (base.kind === "skipped") {
    if (env.GITHUB_ACTIONS === "true" || opts.requireBase) {
      return { kind: "error", reason: base.reason, notice: `file-size ratchet error: ${base.reason}` };
    }
    return { kind: "skipped", reason: base.reason, notice: `file-size ratchet skipped: ${base.reason}` };
  }
  let baseline: Record<string, number>;
  try {
    baseline = readLineCountsAtCommit(repoRoot, base.sha, srcPrefix);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { kind: "error", reason, notice: `file-size ratchet error: ${reason}` };
  }
  const current = readLineCounts(srcDir);
  const failures = checkFileSizes(baseline, current);
  return {
    kind: "compared",
    baseSha: base.sha,
    via: base.via,
    ref: base.ref,
    failures,
    notice: `file-size ratchet: compared against base ${base.sha} (via ${base.via} ${base.ref})`,
  };
}
