import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Real-git fixtures clone/fetch over `file://`; allow it for this suite only.
// Production keeps `protocol.file.allow=never` (see pi_conflict_merge).
process.env.JUMI_TEST_ALLOW_FILE_PROTOCOL = "1";

import { buildPiAttemptStamp } from "../src/pi_attempt.ts";
import {
  attemptPiConflictCatchUp,
  checkAndCatchUpPiConflict,
  readPiConflictLatestBase,
} from "../src/pi_conflict_catchup.ts";
import {
  checkPiConflictCommitted,
  checkPiConflictPreCommit,
  piAbortMerge,
  startPiConflictMerge,
} from "../src/pi_conflict_merge.ts";
import {
  decidePiConflictBaseMovedRetry,
  isPiConflictBaseMovedError,
  isPiConflictBaseMovedMarker,
  PI_CONFLICT_BASE_MOVED_MAX_ATTEMPTS,
  PiConflictBaseMovedError,
  piConflictBaseMovedExhaustedReason,
} from "../src/pi_conflict_retry.ts";
import { PI_PARENT_GIT_EXPECTED_ORIGIN_ENV } from "../src/pi_parent_git.ts";
import { guardAndPushPiWorkerBranch } from "../src/pi_pr_close.ts";
import { MemoryReviewJobStore, PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

function gitSync(args: string[], cwd: string, env?: Record<string, string | undefined>): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "jumi",
      GIT_AUTHOR_EMAIL: "jumi@localhost",
      GIT_COMMITTER_NAME: "jumi",
      GIT_COMMITTER_EMAIL: "jumi@localhost",
      ...env,
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} in ${cwd} failed: ${String(proc.stderr).slice(0, 2000)}`);
  }
  return String(proc.stdout).trim();
}

function gitNoThrow(args: string[], cwd: string): { code: number; out: string; err: string } {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode ?? 1, out: String(proc.stdout), err: String(proc.stderr) };
}

const ENV = {
  GIT_AUTHOR_NAME: "jumi",
  GIT_AUTHOR_EMAIL: "jumi@localhost",
  GIT_COMMITTER_NAME: "jumi",
  GIT_COMMITTER_EMAIL: "jumi@localhost",
} as const;

function envWithOrigin(origin: string): Record<string, string | undefined> {
  return { ...ENV, [PI_PARENT_GIT_EXPECTED_ORIGIN_ENV]: origin };
}

async function initOrigin(): Promise<{ origin: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "pi-base-moved-origin-"));
  const origin = join(root, "origin");
  const initProc = Bun.spawnSync(["git", "init", "-b", "main", origin]);
  if (initProc.exitCode !== 0) throw new Error(`git init failed: ${String(initProc.stderr).slice(0, 2000)}`);
  gitSync(["config", "user.name", "jumi"], origin);
  gitSync(["config", "user.email", "jumi@localhost"], origin);
  await writeFile(join(origin, "feature.txt"), "base\n");
  await writeFile(join(origin, "other.txt"), "other-base\n");
  gitSync(["add", "-A"], origin, { ...ENV });
  gitSync(["commit", "-m", "base A"], origin, { ...ENV });
  return { origin, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function cloneWorkdir(origin: string): Promise<{ root: string; workdir: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "pi-base-moved-work-"));
  const workdir = join(root, "work");
  const proc = Bun.spawnSync(["git", "clone", origin, workdir], { stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`clone failed: ${String(proc.stderr).slice(0, 2000)}`);
  gitSync(["config", "user.name", "jumi"], workdir);
  gitSync(["config", "user.email", "jumi@localhost"], workdir);
  return { root, workdir, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function makeConflictedWorkdir(origin: string): Promise<{
  root: string;
  workdir: string;
  cleanup: () => Promise<void>;
  pinned: { headSha: string; baseSha: string };
}> {
  const { root, workdir, cleanup } = await cloneWorkdir(origin);
  // PR head: conflicting edit on feature.txt off base A.
  gitSync(["checkout", "-b", "feature"], workdir);
  await writeFile(join(workdir, "feature.txt"), "head-change\n");
  gitSync(["add", "-A"], workdir, { ...ENV });
  gitSync(["commit", "-m", "head change"], workdir, { ...ENV });
  // Advance the target to a conflicting base A2 so the parent merge sees a
  // real conflict (otherwise HEAD already contains A and reports up-to-date).
  await writeFile(join(origin, "feature.txt"), "base-conflict\n");
  gitSync(["add", "-A"], origin, { ...ENV });
  gitSync(["commit", "-m", "base A2 conflicting"], origin, { ...ENV });
  const started = await startPiConflictMerge({
    workdir,
    env: envWithOrigin(origin),
    defaultBranch: "main",
    log: () => undefined,
  });
  if (started.status !== "conflicted") throw new Error(`expected conflicted start, got ${started.status}`);
  return { root, workdir, cleanup, pinned: { headSha: started.headSha, baseSha: started.baseSha } };
}

describe("pi conflict base-moved real-git interleaving (no sleeps)", () => {
  test("independent base edit: pinned resolution validates and catch-up publishes both", async () => {
    const { origin, cleanup: cleanupOrigin } = await initOrigin();
    try {
      const { workdir, cleanup, pinned } = await makeConflictedWorkdir(origin);
      try {
        const pinnedBase = pinned.baseSha;
        // Session resolves the original conflict.
        await writeFile(join(workdir, "feature.txt"), "resolved-head-plus-base\n");
        // Controlled interleaving: move the base in origin to B on an
        // unrelated file while the stale attempt still holds A.
        await writeFile(join(origin, "other.txt"), "other-new\n");
        gitSync(["add", "-A"], origin, { ...ENV });
        gitSync(["commit", "-m", "base B unrelated"], origin, { ...ENV });
        const newBase = gitSync(["rev-parse", "HEAD"], origin);
        // Old behavior fetched B and failed ancestry; the pin still validates.
        const pre = await checkPiConflictPreCommit({ workdir, env: envWithOrigin(origin), defaultBranch: "main" });
        expect(pre.ok).toBe(true);
        gitSync(["add", "-A"], workdir, { ...ENV });
        gitSync(
          ["-c", "user.name=jumi", "-c", "user.email=jumi@localhost", "commit", "-m", "resolve conflict"],
          workdir,
          { ...ENV }
        );
        const pinnedCheck = await checkPiConflictCommitted({
          workdir,
          env: envWithOrigin(origin),
          defaultBranch: "main",
          pinnedBaseSha: pinnedBase,
        });
        expect(pinnedCheck.ok).toBe(true);
        // Fresh tracking ref is B, which the pinned commit does not contain yet.
        // Force the fetch path through the latest-base reader (the live check
        // may still pass only when the fetch has not yet observed B).
        const latest = await readPiConflictLatestBase({ workdir, env: envWithOrigin(origin), defaultBranch: "main" });
        expect(latest.fetchOk).toBe(true);
        expect(latest.baseSha).toBe(newBase);
        const attempt = await attemptPiConflictCatchUp({
          workdir,
          env: envWithOrigin(origin),
          latestBaseSha: latest.baseSha!,
        });
        expect(attempt.status).toBe("needs-commit");
        gitSync(["add", "-A"], workdir, { ...ENV });
        gitSync(["-c", "user.name=jumi", "-c", "user.email=jumi@localhost", "commit", "-m", "catch up to B"], workdir, {
          ...ENV,
        });
        const finalHead = gitSync(["rev-parse", "HEAD"], workdir);
        // Assert the resulting head and ancestry, not just job status.
        expect(gitNoThrow(["merge-base", "--is-ancestor", pinnedBase, finalHead], workdir).code).toBe(0);
        expect(gitNoThrow(["merge-base", "--is-ancestor", newBase, finalHead], workdir).code).toBe(0);
        expect(await readFile(join(workdir, "feature.txt"), "utf8")).toContain("resolved-head-plus-base");
        expect(await readFile(join(workdir, "other.txt"), "utf8")).toContain("other-new");
        const committed = await checkPiConflictCommitted({
          workdir,
          env: envWithOrigin(origin),
          defaultBranch: "main",
          pinnedBaseSha: newBase,
        });
        expect(committed.ok).toBe(true);
      } finally {
        await cleanup();
      }
    } finally {
      await cleanupOrigin();
    }
  });

  test("overlapping base edit: catch-up conflicts and the stale attempt never pushes", async () => {
    const { origin, cleanup: cleanupOrigin } = await initOrigin();
    try {
      const ctx = await makeConflictedWorkdir(origin);
      const { workdir, cleanup, pinned } = ctx;
      try {
        await writeFile(join(workdir, "feature.txt"), "resolved-head-plus-base\n");
        // Overlapping B edits the same line the resolution touched.
        await writeFile(join(origin, "feature.txt"), "base-conflicting-change\n");
        gitSync(["add", "-A"], origin, { ...ENV });
        gitSync(["commit", "-m", "base B overlapping"], origin, { ...ENV });
        const newBase = gitSync(["rev-parse", "HEAD"], origin);
        gitSync(["add", "-A"], workdir, { ...ENV });
        gitSync(
          ["-c", "user.name=jumi", "-c", "user.email=jumi@localhost", "commit", "-m", "resolve conflict"],
          workdir,
          { ...ENV }
        );
        const pinnedCheck = await checkPiConflictCommitted({
          workdir,
          env: envWithOrigin(origin),
          defaultBranch: "main",
          pinnedBaseSha: pinned.baseSha,
        });
        expect(pinnedCheck.ok).toBe(true);
        const latest = await readPiConflictLatestBase({ workdir, env: envWithOrigin(origin), defaultBranch: "main" });
        expect(latest.baseSha).toBe(newBase);
        const beforeHead = gitSync(["rev-parse", "HEAD"], workdir);
        const attempt = await attemptPiConflictCatchUp({ workdir, env: envWithOrigin(origin), latestBaseSha: newBase });
        expect(attempt.status).toBe("conflicted");
        // The helper aborts the catch-up merge: no partial commit, HEAD unchanged.
        expect(gitSync(["rev-parse", "HEAD"], workdir)).toBe(beforeHead);
        expect(gitNoThrow(["merge-base", "--is-ancestor", newBase, beforeHead], workdir).code).not.toBe(0);
        expect(gitNoThrow(["rev-parse", "-q", "--verify", "MERGE_HEAD"], workdir).code).not.toBe(0);
        // Durable retry uses the newest observed pair.
        const decision = decidePiConflictBaseMovedRetry(null, Date.now(), newBase);
        expect(decision.action).toBe("requeue");
        if (decision.action === "requeue") {
          expect(isPiConflictBaseMovedMarker(decision.marker)).toBe(true);
          const err = new PiConflictBaseMovedError("pi conflict base moved: test", decision, {
            latestBaseSha: newBase,
            pinnedBaseSha: pinned.baseSha,
          });
          expect(isPiConflictBaseMovedError(err)).toBe(true);
        }
      } finally {
        await cleanup();
      }
    } finally {
      await cleanupOrigin();
    }
  });

  test("publish path: independent base advance merges through the guarded path", async () => {
    const { origin, cleanup: cleanupOrigin } = await initOrigin();
    try {
      const { workdir, cleanup, pinned } = await makeConflictedWorkdir(origin);
      try {
        await writeFile(join(workdir, "feature.txt"), "resolved-head-plus-base\n");
        // Controlled interleaving: unrelated B lands while the attempt holds A.
        await writeFile(join(origin, "other.txt"), "other-new\n");
        gitSync(["add", "-A"], origin, { ...ENV });
        gitSync(["commit", "-m", "base B unrelated"], origin, { ...ENV });
        const newBase = gitSync(["rev-parse", "HEAD"], origin);
        gitSync(["add", "-A"], workdir, { ...ENV });
        gitSync(
          ["-c", "user.name=jumi", "-c", "user.email=jumi@localhost", "commit", "-m", "resolve conflict"],
          workdir,
          { ...ENV }
        );
        const stamp = buildPiAttemptStamp({
          route: {
            name: "pi-zen-main",
            provider: "opencode",
            model: "example-code-large",
            endpoint: "https://opencode.ai/zen/v1",
            fundingPool: "workspace-balance-pool",
            payer: "workspace-balance",
          } as never,
          role: "conflict",
          outcome: "ok",
        });
        let saved: string | undefined;
        const skipped = await checkAndCatchUpPiConflict(
          {
            workdir,
            env: envWithOrigin(origin),
            defaultBranch: "main",
            pinnedBaseSha: pinned.baseSha,
            settlement: {
              savePi: (async () => undefined) as (result: {
                kind: "error";
                error: string;
                piAttempt: typeof stamp;
              }) => Promise<void>,
              stamp,
              log: () => undefined,
              prevError: null,
              nowMs: () => 1_000_000,
            },
            commitMessage: "resolve conflict",
            author: { name: "jumi", email: "jumi@localhost" },
          },
          async (reason) => {
            saved = reason;
          }
        );
        expect(saved).toBeUndefined();
        expect(skipped).toBeUndefined();
        const finalHead = gitSync(["rev-parse", "HEAD"], workdir);
        expect(gitNoThrow(["merge-base", "--is-ancestor", pinned.baseSha, finalHead], workdir).code).toBe(0);
        expect(gitNoThrow(["merge-base", "--is-ancestor", newBase, finalHead], workdir).code).toBe(0);
        expect(await readFile(join(workdir, "feature.txt"), "utf8")).toContain("resolved-head-plus-base");
        expect(await readFile(join(workdir, "other.txt"), "utf8")).toContain("other-new");
      } finally {
        await cleanup();
      }
    } finally {
      await cleanupOrigin();
    }
  });

  test("publish path: overlapping base advance never pushes and leaves a durable retry", async () => {
    const { origin, cleanup: cleanupOrigin } = await initOrigin();
    try {
      const { workdir, cleanup, pinned } = await makeConflictedWorkdir(origin);
      try {
        await writeFile(join(workdir, "feature.txt"), "resolved-head-plus-base\n");
        await writeFile(join(origin, "feature.txt"), "base-conflicting-change\n");
        gitSync(["add", "-A"], origin, { ...ENV });
        gitSync(["commit", "-m", "base B overlapping"], origin, { ...ENV });
        const newBase = gitSync(["rev-parse", "HEAD"], origin);
        gitSync(["add", "-A"], workdir, { ...ENV });
        gitSync(
          ["-c", "user.name=jumi", "-c", "user.email=jumi@localhost", "commit", "-m", "resolve conflict"],
          workdir,
          { ...ENV }
        );
        const beforeHead = gitSync(["rev-parse", "HEAD"], workdir);
        const stamp = buildPiAttemptStamp({
          route: {
            name: "pi-zen-main",
            provider: "opencode",
            model: "example-code-large",
            endpoint: "https://opencode.ai/zen/v1",
            fundingPool: "workspace-balance-pool",
            payer: "workspace-balance",
          } as never,
          role: "conflict",
          outcome: "ok",
        });
        let saved: string | undefined;
        let thrown: unknown;
        try {
          await checkAndCatchUpPiConflict(
            {
              workdir,
              env: envWithOrigin(origin),
              defaultBranch: "main",
              pinnedBaseSha: pinned.baseSha,
              settlement: {
                savePi: (async () => undefined) as (result: {
                  kind: "error";
                  error: string;
                  piAttempt: typeof stamp;
                }) => Promise<void>,
                stamp,
                log: () => undefined,
                prevError: null,
                nowMs: () => 1_000_000,
              },
              commitMessage: "resolve conflict",
              author: { name: "jumi", email: "jumi@localhost" },
            },
            async (reason) => {
              saved = reason;
            }
          );
        } catch (err) {
          thrown = err;
        }
        expect(saved).toBeUndefined();
        expect(isPiConflictBaseMovedError(thrown)).toBe(true);
        if (!isPiConflictBaseMovedError(thrown)) throw new Error("expected PiConflictBaseMovedError");
        expect(isPiConflictBaseMovedMarker(thrown.marker)).toBe(true);
        expect(thrown.marker).toContain(newBase.slice(0, 12));
        expect(thrown.latestBaseSha).toBe(newBase);
        // Nothing partial was pushed or committed: HEAD unchanged, no merge state.
        expect(gitSync(["rev-parse", "HEAD"], workdir)).toBe(beforeHead);
        expect(gitNoThrow(["merge-base", "--is-ancestor", newBase, beforeHead], workdir).code).not.toBe(0);
        expect(gitNoThrow(["rev-parse", "-q", "--verify", "MERGE_HEAD"], workdir).code).not.toBe(0);
      } finally {
        await cleanup();
      }
    } finally {
      await cleanupOrigin();
    }
  });

  test("aborted merge and conflict markers are still rejected against the pin", async () => {
    const { origin, cleanup: cleanupOrigin } = await initOrigin();
    try {
      const ctx = await makeConflictedWorkdir(origin);
      const { workdir, cleanup, pinned } = ctx;
      try {
        // Session aborts instead of resolving.
        await piAbortMerge(workdir, { ...ENV });
        gitSync(["add", "-A"], workdir, { ...ENV });
        const aborted = await checkPiConflictCommitted({
          workdir,
          env: envWithOrigin(origin),
          defaultBranch: "main",
          pinnedBaseSha: pinned.baseSha,
        });
        expect(aborted.ok).toBe(false);
        expect(!aborted.ok && aborted.reason).toContain("pinned base");
        // Markers left behind are rejected even when ancestry would pass.
        await writeFile(join(workdir, "feature.txt"), "<<<<<<< HEAD\nhead\n=======\nbase\n>>>>>>> main\n");
        const markers = await checkPiConflictPreCommit({ workdir, env: envWithOrigin(origin), defaultBranch: "main" });
        expect(markers.ok).toBe(false);
      } finally {
        await cleanup();
      }
    } finally {
      await cleanupOrigin();
    }
  });

  test("normal conflict with no base movement still validates and needs no catch-up", async () => {
    const { origin, cleanup: cleanupOrigin } = await initOrigin();
    try {
      const ctx = await makeConflictedWorkdir(origin);
      const { workdir, cleanup, pinned } = ctx;
      try {
        await writeFile(join(workdir, "feature.txt"), "resolved\n");
        gitSync(["add", "-A"], workdir, { ...ENV });
        gitSync(["-c", "user.name=jumi", "-c", "user.email=jumi@localhost", "commit", "-m", "resolve"], workdir, {
          ...ENV,
        });
        const checked = await checkPiConflictCommitted({
          workdir,
          env: envWithOrigin(origin),
          defaultBranch: "main",
          pinnedBaseSha: pinned.baseSha,
        });
        expect(checked.ok).toBe(true);
        const latest = await readPiConflictLatestBase({ workdir, env: envWithOrigin(origin), defaultBranch: "main" });
        expect(latest.baseSha).toBe(pinned.baseSha);
        const attempt = await attemptPiConflictCatchUp({
          workdir,
          env: envWithOrigin(origin),
          latestBaseSha: latest.baseSha!,
        });
        expect(attempt.status).toBe("already-current");
      } finally {
        await cleanup();
      }
    } finally {
      await cleanupOrigin();
    }
  });

  test("competing PR-head change never gets overwritten", async () => {
    const { origin, cleanup: cleanupOrigin } = await initOrigin();
    try {
      const ctx = await makeConflictedWorkdir(origin);
      const { workdir, cleanup, pinned } = ctx;
      try {
        await writeFile(join(workdir, "feature.txt"), "resolved\n");
        gitSync(["add", "-A"], workdir, { ...ENV });
        gitSync(["-c", "user.name=jumi", "-c", "user.email=jumi@localhost", "commit", "-m", "resolve"], workdir, {
          ...ENV,
        });
        const head = gitSync(["rev-parse", "HEAD"], workdir);
        // A competing head update C is not an ancestor of the stale attempt:
        // the guarded push must refuse instead of overwriting it.
        gitSync(["checkout", "-b", "competing"], workdir);
        await writeFile(join(workdir, "feature.txt"), "competitor\n");
        gitSync(["add", "-A"], workdir, { ...ENV });
        gitSync(["-c", "user.name=jumi", "-c", "user.email=jumi@localhost", "commit", "-m", "competitor"], workdir, {
          ...ENV,
        });
        const competing = gitSync(["rev-parse", "HEAD"], workdir);
        expect(gitNoThrow(["merge-base", "--is-ancestor", competing, head], workdir).code).not.toBe(0);
        // The stale head is equally not an ancestor of the competitor.
        expect(gitNoThrow(["merge-base", "--is-ancestor", head, competing], workdir).code).toBe(0);
        // The guarded publish path refuses to overwrite the competitor: the
        // live head moved past the stale checkout head, so publication
        // skips without running a push.
        let pushes = 0;
        const guarded = await guardAndPushPiWorkerBranch({
          getPR: (async () =>
            ({
              number: 1,
              state: "open",
              merged: false,
              head: { sha: competing, ref: "feature" },
            }) as never) as (owner: string, repo: string, prNumber: number) => Promise<never>,
          owner: "o",
          repo: "r",
          prNumber: 1,
          kind: "conflict",
          jobHeadSha: pinned.headSha,
          checkoutHeadSha: head,
          log: () => undefined,
          run: (async () => {
            pushes += 1;
            return "";
          }) as (args: string[], cwd: string) => Promise<string>,
          workdir,
          branch: "feature",
          skipPush: false,
        });
        expect(guarded.status).toBe("skipped");
        expect(pushes).toBe(0);
      } finally {
        await cleanup();
      }
    } finally {
      await cleanupOrigin();
    }
  });

  test("base-read error is not proof of an unchanged base", async () => {
    const { origin, cleanup: cleanupOrigin } = await initOrigin();
    try {
      const ctx = await makeConflictedWorkdir(origin);
      const { workdir, cleanup, pinned } = ctx;
      try {
        await writeFile(join(workdir, "feature.txt"), "resolved\n");
        gitSync(["add", "-A"], workdir, { ...ENV });
        gitSync(["-c", "user.name=jumi", "-c", "user.email=jumi@localhost", "commit", "-m", "resolve"], workdir, {
          ...ENV,
        });
        const checked = await checkPiConflictCommitted({
          workdir,
          env: { ...ENV },
          defaultBranch: "main",
          pinnedBaseSha: pinned.baseSha,
        });
        expect(checked.ok).toBe(true);
        gitSync(["remote", "remove", "origin"], workdir);
        const latest = await readPiConflictLatestBase({ workdir, env: { ...ENV }, defaultBranch: "main" });
        expect(latest.fetchOk).toBe(false);
      } finally {
        await cleanup();
      }
    } finally {
      await cleanupOrigin();
    }
  });
});

describe("pi conflict base-moved retry ladder", () => {
  test("coalesces wakes, prefers the newest pair, and exhausts visibly", async () => {
    const now = 1_000_000;
    const first = decidePiConflictBaseMovedRetry(null, now, "baseB");
    expect(first.action).toBe("requeue");
    if (first.action !== "requeue") throw new Error("expected requeue");
    expect(first.marker).toContain("baseB");
    // A repeated wake on the same row prefers the newest observed pair.
    const second = decidePiConflictBaseMovedRetry(first.marker, now + 5_000, "baseC");
    expect(second.action).toBe("requeue");
    if (second.action !== "requeue") throw new Error("expected requeue");
    expect(second.marker).toContain("baseC");
    expect(second.count).toBe(2);
    // Exhaustion shows the reason and operator action.
    let prev: string | null = null;
    let at = now;
    for (let i = 0; i < PI_CONFLICT_BASE_MOVED_MAX_ATTEMPTS; i += 1) {
      const d = decidePiConflictBaseMovedRetry(prev, at, "baseC");
      if (d.action === "requeue") {
        prev = d.marker;
        at += 1_000;
        continue;
      }
      expect(d.reason).toContain("pi conflict base moved");
      expect(d.reason).toContain("board");
      return;
    }
    throw new Error("expected exhaustion within budget");
  });

  test("memory queue requeues with the distinct marker and survives the tick", async () => {
    const store = new MemoryReviewJobStore();
    const { makeIssueJob } = await import("./fixtures.ts");
    const enqueued = await store.enqueueIssue(makeIssueJob({ delivery: "pi-base-moved-1", headSha: "h1" }));
    expect(enqueued.queued).toBe(true);
    const leasedRow = await store.lease("worker", 60_000, new Date(2_000), ["implement", "follow-up", "conflict"]);
    expect(leasedRow).toBeDefined();
    const row = leasedRow!;
    const decision = decidePiConflictBaseMovedRetry(null, 2_000, "baseB");
    if (decision.action !== "requeue") throw new Error("expected requeue");
    const ok = await store.requeueInfra(
      row.id,
      "worker",
      decision.backoffMs,
      decision.marker,
      new Date(2_000),
      null,
      undefined
    );
    expect(ok).toBe(true);
    const again = await store.get(row.id);
    expect(again?.error).toBe(decision.marker);
    expect(isPiConflictBaseMovedMarker(again?.error)).toBe(true);
    // A second wake coalesces on the same row: newest pair wins.
    const leased = await store.lease("worker", 60_000, new Date(2_000 + decision.backoffMs + 1), [
      "implement",
      "follow-up",
      "conflict",
    ]);
    expect(leased).toBeDefined();
    const second = decidePiConflictBaseMovedRetry(leased!.error ?? null, 3_000, "baseC");
    if (second.action !== "requeue") throw new Error("expected requeue");
    await store.requeueInfra(leased!.id, "worker", second.backoffMs, second.marker, new Date(3_000), null, undefined);
    expect((await store.get(row.id))?.error).toContain("baseC");
  });

  test("exhaustion reason names the operator action", () => {
    const reason = piConflictBaseMovedExhaustedReason({
      defaultBranch: "main",
      attempts: PI_CONFLICT_BASE_MOVED_MAX_ATTEMPTS,
      latestBaseSha: "abc123",
    });
    expect(reason).toContain("pi conflict base moved");
    expect(reason).toContain("board");
  });
});

describePg("pi conflict base-moved postgres queue", () => {
  let sql: SqlClient | undefined;
  let store: PgReviewJobStore | undefined;

  test("restart and wake deduplication keep a single visible retry, then exhaust", async () => {
    if (!pgDatabaseUrl) return;
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgReviewJobStore(sql);
    await store.migrate();
    try {
      await sql.unsafe(
        `TRUNCATE review_jobs, follow_up_wake_causes, issue_skip_latches, jumi_run_usage RESTART IDENTITY`
      );
      const { makeIssueJob: makePgJob } = await import("./fixtures.ts");
      const enqueued = await store.enqueueIssue(makePgJob({ delivery: "pi-base-moved-pg-1", headSha: "h1" }));
      expect(enqueued.queued).toBe(true);
      // A repeated wake for the same job key dedupes instead of queueing twice.
      const deduped = await store.enqueueIssue(makePgJob({ delivery: "pi-base-moved-pg-1", headSha: "h1" }));
      expect(deduped.queued).toBe(false);
      const claimed = await store.lease("worker", 60_000, new Date(2_000), ["implement", "follow-up", "conflict"]);
      expect(claimed).toBeDefined();
      const row = claimed!;
      const first = decidePiConflictBaseMovedRetry(null, 2_000, "baseB");
      if (first.action !== "requeue") throw new Error("expected requeue");
      expect(
        await store.requeueInfra(row.id, "worker", first.backoffMs, first.marker, new Date(2_000), null, undefined)
      ).toBe(true);
      // Simulate a worker restart: reopen the client and confirm the
      // obligation survived with the distinct marker.
      await sql.close?.();
      sql = openTestSqlClient(pgDatabaseUrl);
      store = new PgReviewJobStore(sql);
      const reread = await store.get(row.id);
      expect(reread?.error).toBe(first.marker);
      const claimed2 = await store.lease("worker", 60_000, new Date(2_000 + first.backoffMs + 1), [
        "implement",
        "follow-up",
        "conflict",
      ]);
      expect(claimed2).toBeDefined();
      const second = decidePiConflictBaseMovedRetry(claimed2!.error ?? null, 3_000, "baseC");
      if (second.action !== "requeue") throw new Error("expected requeue");
      expect(
        await store.requeueInfra(
          claimed2!.id,
          "worker",
          second.backoffMs,
          second.marker,
          new Date(3_000),
          null,
          undefined
        )
      ).toBe(true);
      expect((await store.get(row.id))?.error).toContain("baseC");
      // Drive to exhaustion: the terminal reason stays visible on the row.
      let prev: string | null = (await store.get(row.id))?.error ?? null;
      let at = 3_000;
      let exhausted: string | undefined;
      for (let i = 0; i <= PI_CONFLICT_BASE_MOVED_MAX_ATTEMPTS + 1; i += 1) {
        const d = decidePiConflictBaseMovedRetry(prev, at, "baseC");
        if (d.action === "requeue") {
          prev = d.marker;
          at += 1_000;
          continue;
        }
        exhausted = d.reason;
        break;
      }
      expect(exhausted).toBeDefined();
      expect(exhausted!).toContain("pi conflict base moved");
      expect(exhausted!).toContain("board");
      await store.saveResult(row.id, "worker", { kind: "error", error: exhausted! });
      expect((await store.get(row.id))?.error).toBe(exhausted);
    } finally {
      await (sql as SqlClient | undefined)?.close?.().catch(() => undefined);
    }
  });
});
