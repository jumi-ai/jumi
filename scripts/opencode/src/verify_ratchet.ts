#!/usr/bin/env bun
/**
 * Pre-push verify entry for the file-size ratchet (jumi#1228).
 *
 * Compares the dirty working tree under `scripts/opencode/src` against the
 * merge-base of `HEAD` with the target repository's remote-tracking default
 * branch (`origin/HEAD`, `origin/main`, `origin/master`). Unlike the ordinary
 * local check, an unresolvable base is an error, never a skip, so pre-push
 * verification cannot go green without a real comparison.
 *
 * Reports the base SHA and elapsed time; exits nonzero with a diagnostic on
 * an unresolvable baseline or on any over-limit file. Shrinking or deleting
 * a file always passes; existing files may grow at most +50 lines and new
 * files may be at most 2,000 lines (see `file_size_ratchet.ts`).
 */
import { join } from "node:path";
import { runFileSizeRatchet } from "./file_size_ratchet.ts";

const startedMs = Date.now();

function findRepoRoot(): string {
  const probed = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], {
    cwd: import.meta.dir,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env } as Record<string, string>,
  });
  const toplevel = probed.exitCode === 0 ? probed.stdout.toString().trim() : "";
  if (toplevel) return toplevel;
  return join(import.meta.dir, "..", "..", "..");
}

const repoRoot = findRepoRoot();
const srcDir = join(repoRoot, "scripts", "opencode", "src");
const srcPrefix = "scripts/opencode/src";

// Force the merge-base shape even when GITHUB_ACTIONS leaks into the verify
// child: Pi checkouts are not CI merge commits, and the policy requires the
// merge-base with the target's remote-tracking default branch.
const verifyEnv: Record<string, string | undefined> = { ...process.env, GITHUB_ACTIONS: undefined };

const result = runFileSizeRatchet(repoRoot, srcDir, srcPrefix, verifyEnv, { requireBase: true });
const elapsedSec = ((Date.now() - startedMs) / 1000).toFixed(1);

if (result.kind === "compared") {
  console.log(`${result.notice} in ${elapsedSec}s`);
  if (result.failures.length > 0) {
    for (const failure of result.failures) console.error(failure);
    console.error(`file-size verify failed: ${result.failures.length} over-limit file(s) (base ${result.baseSha})`);
    process.exit(1);
  }
  console.log(`file-size verify passed: base ${result.baseSha} in ${elapsedSec}s`);
} else {
  console.error(result.notice);
  console.error(`file-size verify failed: ${result.reason} (no comparison performed)`);
  process.exit(1);
}
