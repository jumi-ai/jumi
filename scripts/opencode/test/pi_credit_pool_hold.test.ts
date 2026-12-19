import { describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildBoardGroups } from "../src/board.ts";
import { CI_LOOKUP_BACKOFF_MS, CI_LOOKUP_FAILED_REASON, encodeCiLookupMarker } from "../src/ci.ts";
import { readConflictLatch } from "../src/conflict.ts";
import { makeIssueApi, makeReviewApi } from "../src/forge_fake.ts";
import { encodeInfraMarker } from "../src/infra.ts";
import {
  decidePiConflictBaseMovedRetry,
  PI_CONFLICT_BASE_MOVED_MAX_ATTEMPTS,
  PI_CONFLICT_BASE_MOVED_PREFIX,
} from "../src/pi_conflict_retry.ts";
import type { PiCreditJobHooks } from "../src/pi_credit_flow.ts";
import { piCreditRuntimeForJob } from "../src/pi_credit_flow.ts";
import { encodePiFinalRetryMarker, parsePiFinalRetryMarker } from "../src/pi_final_retry.ts";
import { handleFinalRetryCreditFailure } from "../src/pi_final_retry_credit.ts";
import { runPiHop } from "../src/pi_hop.ts";
import { runPiReviewJob } from "../src/pi_jobs.ts";
import {
  describePiCreditDeferWait,
  effectivePiRetryError,
  encodePiCreditDeferMarker,
  encodePiCreditHandoffRetryMarker,
  isPiCreditDeferMarker,
  isPiCreditHandoffRetryMarker,
  MemoryPiPoolHoldStore,
  PI_CREDIT_DEFER_PREFIX,
  PI_CREDIT_HANDOFF_RETRY_PREFIX,
  PI_CREDIT_POOL_HOLD_DEFAULT_MS,
  PiCreditDeferError,
  type PiCreditDeferMarker,
  type PiCreditFence,
  parsePiCreditDeferMarker,
} from "../src/pi_pool_hold.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { PI_CREDIT_EXHAUSTED_REASON, piAdapterQuota } from "../src/pi_profiles.ts";
import { encodeQuotaWaitMarker } from "../src/quota.ts";
import {
  BACKOFF_ERROR_PREFIXES,
  isBackoffMarker,
  MemoryReviewJobStore,
  type ReviewJobRecord,
} from "../src/review_jobs.ts";
import { processEngineTick } from "../src/server.ts";
import { readStuckLatch } from "../src/stuck.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeConfig, makeIssueJob, makeJob, makeWorkerConfig } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { type LoopbackStep, makeLoopback } from "./harness/loopback.ts";
import { withTempDirs } from "./harness/temp.ts";

const HEAD = "abc1234def5678abc1234def5678abc1234def56";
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
    "route-alias": {
      provider: "alpha",
      model: "m1",
      endpoint: ZEN,
      fundingPool: "pool-a",
      payer: "payer-a",
      credentialRef: "env:FICTIONAL_ALIAS",
      scopes: ["public", "private"],
    },
    "route-b": {
      provider: "beta",
      model: "m1",
      endpoint: ZEN,
      fundingPool: "pool-b",
      payer: "payer-b",
      credentialRef: "env:FICTIONAL_B",
      scopes: ["public", "private"],
    },
  };
}

/** Seed an active initial hold expiring at `untilMs` (offset seed: the initial write always runs the default schedule). */
async function seedHoldUntil(
  store: { recordInitialHold(pool: string, nowMs: number): Promise<{ untilMs: number } | undefined> },
  pool: string,
  untilMs: number
): Promise<void> {
  const seeded = await store.recordInitialHold(pool, untilMs - PI_CREDIT_POOL_HOLD_DEFAULT_MS);
  if (!seeded || seeded.untilMs !== untilMs) throw new Error(`seed hold for ${pool} failed`);
}

function deployment(allowlist: string[]) {
  return { mode: "pi" as const, catalog: catalog(), allowlist };
}

function reviewApi(prOverrides: Record<string, unknown> = {}, apiOverrides: Record<string, unknown> = {}) {
  return makeReviewApi({
    getRepo: async () => ({
      name: "demo",
      full_name: "o/r",
      html_url: "https://example/o/r",
      clone_url: "https://example/o/r.git",
      default_branch: "main",
      owner: { login: "o" },
      private: false,
    }),
    getRepoFile: async () => ({ found: false as const }),
    getPR: async () =>
      ({
        number: 7,
        title: "t",
        body: "b",
        state: "open",
        html_url: "https://example/o/r/pulls/7",
        user: { login: "alice" },
        head: { ref: "feature", sha: HEAD, repo: { full_name: "o/r", clone_url: "https://example/o/r.git" } },
        base: { ref: "main", sha: "basesha" },
        merged: false,
        created_at: "",
        updated_at: "",
        ...prOverrides,
      }) as never,
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
    listIssueComments: async () => [],
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
    ...apiOverrides,
  });
}

function workerApi(overrides: Record<string, unknown> = {}) {
  return makeIssueApi({
    getRepo: async () => ({
      name: "demo",
      full_name: "kirmanak/demo",
      html_url: "https://gitea.example/kirmanak/demo",
      clone_url: "https://gitea.example/kirmanak/demo.git",
      default_branch: "main",
      owner: { login: "kirmanak" },
      private: false,
    }),
    getRepoFile: async (_owner: string, _repo: string, _path: string, _ref: string) =>
      _repo === "jumi-config" || _repo === ".jumi"
        ? { found: true as const, content: "{}\n" }
        : { found: false as const },
    ...overrides,
  } as never);
}

function git(cwd: string, args: string[]): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: process.env as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
}

function gitOut(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: process.env as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
  return String(proc.stdout).trim();
}

async function seedWorkerBare(bare: string, seed: string): Promise<void> {
  git(process.cwd(), ["init", "-q", seed]);
  git(seed, ["config", "user.email", "test@example.com"]);
  git(seed, ["config", "user.name", "test"]);
  await writeFile(join(seed, "app.txt"), "broken\n");
  await writeFile(join(seed, "check.sh"), "#!/bin/sh\ngrep -q fixed app.txt\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "init"]);
  git(seed, ["branch", "-M", "main"]);
  git(seed, ["checkout", "-qb", "feature"]);
  git(process.cwd(), ["clone", "-q", "--bare", seed, bare]);
}

function cloneWorkerCheckout(bare: string, branch: string) {
  return async (workdir: string) => {
    await rm(workdir, { recursive: true, force: true });
    git(process.cwd(), ["clone", "-q", bare, workdir]);
    git(workdir, ["checkout", "-qb", branch, "origin/main"]);
    return { branch, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, cleanup: async () => undefined };
  };
}

async function seedConflictBare(bare: string, seed: string): Promise<void> {
  git(process.cwd(), ["init", "-q", seed]);
  git(seed, ["config", "user.email", "test@example.com"]);
  git(seed, ["config", "user.name", "test"]);
  await writeFile(join(seed, "app.txt"), "common\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "init"]);
  git(seed, ["branch", "-M", "main"]);
  const base = gitOut(seed, ["rev-parse", "HEAD"]);
  await writeFile(join(seed, "app.txt"), "main version\n");
  git(seed, ["commit", "-qam", "main change"]);
  git(seed, ["checkout", "-qb", "feature", base]);
  await writeFile(join(seed, "app.txt"), "feature version\n");
  git(seed, ["commit", "-qam", "feature change"]);
  git(process.cwd(), ["clone", "-q", "--bare", seed, bare]);
}

function cloneConflictCheckout(bare: string) {
  return async (workdir: string) => {
    await rm(workdir, { recursive: true, force: true });
    git(process.cwd(), ["clone", "-q", bare, workdir]);
    git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
    return {
      branch: "feature",
      env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
      cleanup: async () => undefined,
    };
  };
}

describe("pi pool hold ledger and markers", () => {
  test("hold duration, idempotence without sliding, and independent pools", async () => {
    const store = new MemoryPiPoolHoldStore();
    const t0 = 1_000_000;
    expect(PI_CREDIT_POOL_HOLD_DEFAULT_MS).toBe(6 * 60 * 60 * 1000);
    const first = await store.recordInitialHold("pool-a", t0, 0);
    expect(first?.untilMs).toBe(t0 + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
    const second = await store.recordInitialHold("pool-a", t0 + 60_000, 0);
    expect(second?.untilMs).toBe(first?.untilMs);
    expect(await store.getHold("pool-b", t0 + 60_000)).toBeUndefined();
    const other = await store.recordInitialHold("pool-b", t0 + 60_000);
    expect((await store.getHold("pool-a", t0 + 60_000))?.untilMs).toBe(first?.untilMs);
    expect((await store.getHold("pool-b", t0 + 60_000))?.untilMs).toBe(other?.untilMs);
    expect(await store.getHold("pool-a", first!.untilMs)).toBeUndefined();
    // After expiry the pool is pending recovery: an ordinary first-outage
    // report cannot renew it, only the recovery claimant moves the pool.
    expect(await store.recordInitialHold("pool-a", first!.untilMs, first!.generation)).toBeUndefined();
    expect((await store.getPoolState("pool-a"))?.heldUntilMs).toBe(first?.untilMs);
  });

  test("markers are machine readable, carry a previous retry budget, and describe the board wait", () => {
    const marker = encodePiCreditDeferMarker({
      untilMs: 2_000_000,
      pool: "pool-a",
      carriedMarker: encodeQuotaWaitMarker(2, 1_000),
    });
    expect(PI_CREDIT_DEFER_PREFIX).toBe("credit-defer:");
    expect(PI_CREDIT_HANDOFF_RETRY_PREFIX).toBe("credit-handoff-retry:");
    expect(isPiCreditDeferMarker(marker)).toBe(true);
    expect(isPiCreditHandoffRetryMarker(marker)).toBe(false);
    expect(BACKOFF_ERROR_PREFIXES).toContain(PI_CREDIT_DEFER_PREFIX);
    expect(BACKOFF_ERROR_PREFIXES).toContain(PI_CREDIT_HANDOFF_RETRY_PREFIX);
    expect(isBackoffMarker(marker)).toBe(true);
    const parsed: PiCreditDeferMarker | undefined = parsePiCreditDeferMarker(marker);
    expect(parsed?.pool).toBe("pool-a");
    expect(parsed?.untilMs).toBe(2_000_000);
    expect(effectivePiRetryError(marker)).toBe(encodeQuotaWaitMarker(2, 1_000));
    expect(describePiCreditDeferWait(marker, 1_500_000)).toContain("pool-a");
    expect(describePiCreditDeferWait(marker, 1_500_000)).toContain("next eligible at");
    const fresh = encodePiCreditHandoffRetryMarker({ pool: "pool-a" });
    expect(isPiCreditHandoffRetryMarker(fresh)).toBe(true);
    expect(isBackoffMarker(fresh)).toBe(true);
    expect(describePiCreditDeferWait(fresh, 1_500_000)).toContain("fresh checkout");
  });

  test("a hold write is fenced by ownership, generation, cancellation, and result", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: HEAD }));
    const leased = await store.lease("engine-1", 30_000, undefined, ["review"]);
    const rows = (store as unknown as { rows: ReviewJobRecord[] }).rows;
    const row = rows[0] as unknown as { payload: Record<string, unknown>; resultMarkdown: string | null };
    const hooks = (fence: PiCreditFence): PiCreditJobHooks => ({
      poolHolds: store.piPoolHolds,
      ledger: store,
      fence,
    });
    const runtimeFor = (fence: PiCreditFence) =>
      piCreditRuntimeForJob(
        hooks(fence),
        "review",
        () => undefined,
        () => 1000,
        null
      );
    expect(
      await runtimeFor({ jobId: leased!.id, leasedBy: "engine-1", generation: 0 }).recordCredit({
        name: "route-a",
        fundingPool: "pool-a",
      } as never)
    ).toBeGreaterThan(0);
    // Stale ownership: another lease holder's fence never writes a hold.
    await expect(
      runtimeFor({ jobId: leased!.id, leasedBy: "engine-2", generation: 0 }).recordCredit({
        name: "route-b",
        fundingPool: "pool-b",
      } as never)
    ).rejects.toThrow("pi credit fence stale");
    expect(await store.piPoolHolds.getHold("pool-b", 1000)).toBeUndefined();
    // Stale generation: the row moved to a newer generation than the fence.
    row.payload = { ...(row.payload ?? {}), generation: 1 };
    await expect(
      runtimeFor({ jobId: leased!.id, leasedBy: "engine-1", generation: 0 }).recordCredit({
        name: "route-b",
        fundingPool: "pool-b",
      } as never)
    ).rejects.toThrow("pi credit fence stale");
    expect(await store.piPoolHolds.getHold("pool-b", 1000)).toBeUndefined();
    // A settled result is never reopened by a stale hold write.
    row.resultMarkdown = "settled result";
    await expect(
      runtimeFor({ jobId: leased!.id, leasedBy: "engine-1", generation: 1 }).recordCredit({
        name: "route-b",
        fundingPool: "pool-b",
      } as never)
    ).rejects.toThrow("pi credit fence stale");
    expect(await store.piPoolHolds.getHold("pool-b", 1000)).toBeUndefined();
    row.resultMarkdown = null;
    // Durable cancellation wins over a hold write.
    await store.markCancelled(leased!.id, "engine-1");
    await expect(
      runtimeFor({ jobId: leased!.id, leasedBy: "engine-1", generation: 1 }).recordCredit({
        name: "route-b",
        fundingPool: "pool-b",
      } as never)
    ).rejects.toThrow("pi credit fence cancelled");
    expect(await store.piPoolHolds.getHold("pool-b", 1000)).toBeUndefined();
  });
});

describe("pi hop credit-hold boundaries", () => {
  test("credit rejection records the hold before a healthy fallback succeeds", async () => {
    const holds = new MemoryPiPoolHoldStore();
    const seen: string[] = [];
    const t0 = 1_000_000;
    const result = await runPiHop({
      routes: ["route-a", "route-b"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a", "route-b"],
      scope: "public",
      role: "review",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: () => t0,
      onCreditRejected: async (route) => (await holds.recordInitialHold(route.fundingPool, t0))?.untilMs,
      invoke: async (route) => {
        seen.push(route.name);
        if (route.name === "route-a") {
          return piAdapterQuota("Your credit balance is too low to access the Anthropic API", {
            resetting: false,
            reason: PI_CREDIT_EXHAUSTED_REASON,
          });
        }
        return { kind: "ok", message: "done" };
      },
    });
    expect(seen).toEqual(["route-a", "route-b"]);
    expect(result.status).toBe("ok");
    expect((await holds.getHold("pool-a", t0))?.untilMs).toBe(t0 + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
  });

  test("a held pool skips its alias and defers only when every admitted route is held", async () => {
    const holds = new MemoryPiPoolHoldStore();
    const t0 = 1_000_000;
    await holds.recordInitialHold("pool-a", t0);
    const seen: string[] = [];
    const deferred = await runPiHop({
      routes: ["route-a", "route-alias"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a", "route-alias"],
      scope: "public",
      role: "review",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: () => t0,
      holdUntilMs: async (route) => (await holds.getHold(route.fundingPool, t0))?.untilMs,
      invoke: async (route) => {
        seen.push(route.name);
        return { kind: "ok", message: "done" };
      },
    });
    expect(seen).toEqual([]);
    expect(deferred.status).toBe("deferred");
    expect(deferred.creditHeldPools).toEqual(["pool-a"]);
    expect(deferred.holdUntilMs).toBe(t0 + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
  });

  test("two held pools defer to the earliest expiry, while a genuine non-credit failure wins beside a held route", async () => {
    const holds = new MemoryPiPoolHoldStore();
    const t0 = 1_000_000;
    await seedHoldUntil(holds, "pool-a", t0 + 1000);
    await seedHoldUntil(holds, "pool-b", t0 + 5000);
    const deferred = await runPiHop({
      routes: ["route-a", "route-b"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a", "route-b"],
      scope: "public",
      role: "implement",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: () => t0,
      holdUntilMs: async (route) => (await holds.getHold(route.fundingPool, t0))?.untilMs,
      invoke: () => {
        throw new Error("must not invoke");
      },
    });
    expect(deferred.status).toBe("deferred");
    expect(deferred.holdUntilMs).toBe(t0 + 1000);
    expect(deferred.creditHeldPools).toEqual(["pool-a", "pool-b"]);

    const nonCreditHolds = new MemoryPiPoolHoldStore();
    await seedHoldUntil(nonCreditHolds, "pool-b", t0 + 5000);
    const nonCredit = await runPiHop({
      routes: ["route-a", "route-b"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a", "route-b"],
      scope: "public",
      role: "implement",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: () => t0,
      holdUntilMs: async (route) => (await nonCreditHolds.getHold(route.fundingPool, t0))?.untilMs,
      invoke: () => piAdapterQuota("Free usage exceeded", { resetting: false }),
    });
    expect(nonCredit.status).toBe("failed");
    expect(nonCredit.reason).toBe("failed:quota");
  });

  test("held route beside denied route defers; zero admitted routes keeps the denial path", async () => {
    const holds = new MemoryPiPoolHoldStore();
    const t0 = 1_000_000;
    await holds.recordInitialHold("pool-a", t0);
    const deferred = await runPiHop({
      routes: ["route-a", "route-b"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a"],
      scope: "public",
      role: "review",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: () => t0,
      holdUntilMs: async (route) => (await holds.getHold(route.fundingPool, t0))?.untilMs,
      invoke: () => ({ kind: "ok", message: "done" }),
    });
    // route-b is denied by the deployment allowlist, so only route-a is admitted and held.
    expect(deferred.status).toBe("deferred");

    const denied = await runPiHop({
      routes: ["route-b"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a"],
      scope: "public",
      role: "review",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: () => t0,
      holdUntilMs: async () => undefined,
      invoke: () => ({ kind: "ok", message: "done" }),
    });
    expect(denied.status).toBe("refused");
  });

  test("clean handoff failure after a credit rejection asks for a fresh checkout, not the pool expiry", async () => {
    const result = await runPiHop({
      routes: ["route-a", "route-b"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a", "route-b"],
      scope: "public",
      role: "implement",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: () => 1_000_000,
      beforeRetry: () => false,
      invoke: (route) =>
        route.name === "route-a"
          ? piAdapterQuota("Your credit balance is too low to access the Anthropic API", {
              resetting: false,
              reason: PI_CREDIT_EXHAUSTED_REASON,
            })
          : { kind: "ok", message: "done" },
    });
    expect(result.status).toBe("failed");
    expect(result.reason).toBe("failed:credit-clean-handoff");
    expect(result.route?.name).toBe("route-a");
  });
});

describe("pi tick credit deferral", () => {
  test("preheld review row defers to the earliest pool expiry with no model turn and no role gate", async () => {
    const t0 = Date.UTC(2026, 6, 1);
    const store = new MemoryReviewJobStore();
    await store.piPoolHolds.recordInitialHold("pool-a", t0);
    await store.enqueue(makeJob({ owner: "o", repo: "r", prNumber: 7, headSha: HEAD, delivery: "d1" }));
    await store.enqueue(makeJob({ owner: "o", repo: "r", prNumber: 8, headSha: HEAD, delivery: "d2" }));
    let modelTurns = 0;
    const tick = await processEngineTick(
      store,
      makeConfig({ harnessMode: "pi", forge: "gitea" }),
      reviewApi() as never,
      "engine-1",
      {
        now: () => t0,
        piDeployment: deployment(["route-a"]),
        piSeams: {
          sandboxAvailable: true,
          sessionDepsFor: async () => {
            modelTurns++;
            throw new Error("no model turn expected");
          },
        },
      },
      () => undefined
    );
    expect(tick).toBe("processed");
    expect(modelTurns).toBe(0);
    const row = await store.get(1);
    expect(row?.state).toBe("queued");
    const marker = parsePiCreditDeferMarker(row?.error);
    expect(marker?.pool).toBe("pool-a");
    expect(marker?.untilMs).toBe(t0 + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
    expect(row?.leasedUntil).toBe(t0 + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
    expect((await store.checkRoleGate("engine", new Date(t0))).quotaBlocked).toBe(false);
    // A duplicate job event does not re-arm or slide the credit-deferred row.
    const dup = await store.enqueue(
      makeJob({ owner: "o", repo: "r", prNumber: 7, headSha: HEAD, action: "synchronize", delivery: "d3" })
    );
    expect(dup.queued).toBe(false);
    expect((await store.get(1))?.leasedUntil).toBe(t0 + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
    // Unrelated queued work is dispatchable while the pool is held.
    expect((await store.get(2))?.state).toBe("queued");
    expect((await store.lease("engine-other", 30_000, new Date(t0), ["review"]))?.prNumber).toBe(8);
    const groups = await buildBoardGroups(store, "gitea");
    expect(groups.in_progress.find((item) => item.number === 7)?.message).toContain("pool-a");
  });

  test("preheld worker row defers with no model turn, and stale generation/cancel does not defer", async () => {
    const t0 = Date.UTC(2026, 6, 1);
    const store = new MemoryReviewJobStore();
    await store.piPoolHolds.recordInitialHold("pool-a", t0);
    await store.enqueueIssue(makeIssueJob());
    await withTempDirs(["jumi-pi-hold-worker-"], async (workdir) => {
      let modelTurns = 0;
      const tick = await processWorkerTick(
        store,
        makeWorkerConfig({ workdir: workdir!, home: workdir!, harnessMode: "pi" }),
        workerApi(),
        "worker-1",
        {
          now: () => t0,
          piDeployment: deployment(["route-a"]),
          piSeams: {
            sandboxAvailable: true,
            workdirForWorker: workdir!,
            sessionDepsFor: async () => {
              modelTurns++;
              throw new Error("no model turn expected");
            },
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(modelTurns).toBe(0);
    });
    const row = await store.get(1);
    expect(row?.state).toBe("queued");
    expect(parsePiCreditDeferMarker(row?.error)?.untilMs).toBe(t0 + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
    expect((await store.checkRoleGate("worker", new Date(t0))).quotaBlocked).toBe(false);
  });

  test("stale-generation credit rejection after a concurrent recovery defers the row without a role quota gate", async () => {
    const t0 = Date.UTC(2026, 6, 1);
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ owner: "o", repo: "r", prNumber: 7, headSha: HEAD, delivery: "stale-1" }));
    const recheckWindowStart = Date.now();
    await withTempDirs(["jumi-pi-credit-stale-"], async (workdir) => {
      const tick = await processEngineTick(
        store,
        makeConfig({ harnessMode: "pi", forge: "gitea" }),
        reviewApi() as never,
        "engine-1",
        {
          now: () => t0,
          piDeployment: deployment(["route-a"]),
          piSeams: {
            sandboxAvailable: true,
            workdirForReview: workdir!,
            sessionDepsFor: async () => {
              // A concurrent outage and confirmed recovery advance the pool
              // generation while this job's request is in flight, so its
              // later credit rejection is fenced out of recording a hold.
              const first = await store.piPoolHolds.recordInitialHold("pool-a", t0, 0);
              const expiry = first!.untilMs;
              const claim = await store.piPoolHolds.claimRecovery("pool-a", {
                token: "concurrent-recovery",
                nowMs: expiry,
                untilMs: expiry + 60_000,
              });
              expect(claim.claimed).toBe(true);
              await store.piPoolHolds.settleRecoverySuccess("pool-a", "concurrent-recovery", first!.generation, expiry);
              const { runtime, model } = await makeLoopback(`credit-stale-${Date.now()}`, [
                {
                  providerError: {
                    status: 400,
                    errorMessage: "Your credit balance is too low to access the Anthropic API",
                  },
                },
              ]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const };
            },
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
    });
    const row = await store.get(1);
    expect(row?.state).toBe("queued");
    // Immediate recheck: the stale attempt recorded no hold, so the row
    // defers to the settle instant (the hop clock) rather than a new hold
    // expiry, and no role quota gate is set.
    const marker = parsePiCreditDeferMarker(row?.error);
    expect(marker?.pool).toBe("pool-a");
    expect(marker?.untilMs).toBeGreaterThanOrEqual(recheckWindowStart);
    expect(marker?.untilMs).toBeLessThanOrEqual(Date.now());
    expect((await store.checkRoleGate("engine", new Date(t0))).quotaBlocked).toBe(false);
    const state = await store.piPoolHolds.getPoolState("pool-a");
    expect(state?.heldUntilMs).toBeNull();
    expect(state?.failedRecoveries).toBe(0);
  });
});

describe("pi credit pool selection and cancellation", () => {
  test("two cooled pools defer to the earliest expiry and a pool alias shares the hold", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const t0 = Date.UTC(2026, 6, 1);
      const store = new MemoryReviewJobStore();
      await store.piPoolHolds.recordInitialHold("pool-a", t0);
      await seedHoldUntil(store.piPoolHolds, "pool-b", t0 + 2 * 60 * 60 * 1000);
      await store.enqueue(makeJob({ owner: "o", repo: "r", prNumber: 7, headSha: HEAD, delivery: "d1" }));
      let turns = 0;
      await processEngineTick(
        store,
        makeConfig({ harnessMode: "pi", forge: "gitea" }),
        reviewApi() as never,
        "engine-1",
        {
          now: () => t0,
          piDeployment: deployment(["route-a", "route-b"]),
          piSeams: {
            sandboxAvailable: true,
            sessionDepsFor: async () => {
              turns++;
              throw new Error("no model turn");
            },
          },
        },
        () => undefined
      );
      expect(turns).toBe(0);
      const row = await store.get(1);
      const marker = parsePiCreditDeferMarker(row?.error);
      expect(marker?.pool).toBe("pool-b");
      expect(marker?.untilMs).toBe(t0 + 2 * 60 * 60 * 1000);
    });
  });

  test("cancellation racing a deferral settles cancelled only after durable confirmation", async () => {
    const t0 = 1_000_000;
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: HEAD }));
    const leased = (await store.lease("engine-1", 30_000, new Date(t0), ["review"]))!;
    const rows = (store as unknown as { rows: ReviewJobRecord[] }).rows;
    rows[0]!.cancelRequested = true;
    const { settlePiCreditFailure } = await import("../src/pi_credit_flow.ts");
    const outcome = await settlePiCreditFailure({
      store: store as unknown as never,
      row: leased,
      leasedBy: "engine-1",
      err: new PiCreditDeferError({
        kind: "hold",
        untilMs: t0 + 1000,
        pool: "pool-a",
        marker: encodePiCreditDeferMarker({ untilMs: t0 + 1000, pool: "pool-a" }),
        attempted: false,
        generation: 0,
      }),
      nowMs: t0,
      logger: () => undefined,
      role: "engine",
    });
    expect(outcome).toBe("cancelled");
    expect((await store.get(leased.id))?.error).toBeNull();
    expect((await store.get(leased.id))?.leasedUntil).toBe(leased.leasedUntil);
  });
});

describe("pi credit persistence across fallback and fresh checkout retry", () => {
  test("review fallback persists pool A's hold and a later job skips A and its alias", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob({ owner: "o", repo: "r", prNumber: 7, headSha: HEAD, delivery: "d1" }));
      const leased = (await store.lease("engine-1", 30_000, undefined, ["review"]))!;
      await withTempDirs(["jumi-pi-credit-hold-review-"], async (workdir) => {
        const seen: string[] = [];
        const credit = {
          poolHolds: store.piPoolHolds,
          ledger: store,
          fence: { jobId: leased.id, leasedBy: "engine-1", generation: 0 },
        };
        const result = await runPiReviewJob({
          owner: "o",
          repo: "r",
          prNumber: 7,
          headSha: HEAD,
          config: {
            workdir: workdir!,
            home: workdir!,
            giteaUrl: "https://example",
            giteaToken: "fictional-token",
            botUsername: "jumi",
            opencodeTimeoutMs: 60000,
          },
          api: reviewApi() as never,
          deployment: deployment(["route-a", "route-b"]),
          forgeKind: "gitea",
          persist: async () => undefined,
          credit,
          seams: {
            sandboxAvailable: true,
            workdirForReview: workdir!,
            sessionDepsFor: async (route) => {
              seen.push(route.name);
              const { runtime, model } = await makeLoopback(`credit-${route.name}-${Date.now()}`, [
                route.name === "route-a"
                  ? { providerError: { status: 400, errorMessage: "Your credit balance is too low" } }
                  : { tool: "jumi_set_verdict", args: { state: "success" } },
              ]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const };
            },
          },
        });
        expect(result.status).toBe("posted");
        expect(seen).toEqual(["route-a", "route-b"]);
      });
      expect(await store.piPoolHolds.getHold("pool-a", Date.now())).toBeDefined();
      // A later job (fresh process / store view) defers on A and its alias
      // without invoking either alias or the healthy pool.
      await store.enqueue(makeJob({ owner: "o", repo: "r", prNumber: 8, headSha: HEAD, delivery: "d2" }));
      const seen: string[] = [];
      let deferredErr: unknown;
      await withTempDirs(["jumi-pi-credit-hold-review2-"], async (workdir) => {
        const row = (await store.lease("engine-2", 30_000, new Date(), ["review"]))!;
        try {
          await runPiReviewJob({
            owner: row.owner,
            repo: row.repo,
            prNumber: row.prNumber,
            headSha: row.headSha,
            config: {
              workdir: workdir!,
              home: workdir!,
              giteaUrl: "https://example",
              giteaToken: "fictional-token",
              botUsername: "jumi",
              opencodeTimeoutMs: 60000,
            },
            api: reviewApi({ number: 8 }) as never,
            deployment: deployment(["route-a", "route-alias"]),
            forgeKind: "gitea",
            persist: async () => undefined,
            credit: {
              poolHolds: store.piPoolHolds,
              ledger: store,
              fence: { jobId: row.id, leasedBy: "engine-2", generation: 0 },
            },
            seams: {
              sandboxAvailable: true,
              workdirForReview: workdir!,
              sessionDepsFor: async (route) => {
                seen.push(route.name);
                throw new Error("held route must not invoke");
              },
            },
          });
        } catch (err) {
          deferredErr = err;
        }
      });
      expect(seen).toEqual([]);
      expect((deferredErr as { name?: string })?.name).toBe("PiCreditDeferError");
    });
  });

  test("worker clean-handoff failure after a credit rejection retries promptly on a fresh checkout", async () => {
    const t0 = Date.UTC(2026, 6, 1);
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob());
    await withTempDirs(["jumi-pi-credit-handoff-"], async (workdir) => {
      const seen: string[] = [];
      const tick = await processWorkerTick(
        store,
        makeWorkerConfig({ workdir: workdir!, home: workdir!, harnessMode: "pi" }),
        workerApi(),
        "worker-1",
        {
          now: () => t0,
          piDeployment: deployment(["route-a", "route-b"]),
          piSeams: {
            sandboxAvailable: true,
            workdirForWorker: workdir!,
            sessionDepsFor: async (route) => {
              seen.push(route.name);
              if (route.name === "route-b") throw new Error("no inline fallback after failed clean handoff");
              const { runtime, model } = await makeLoopback(`handoff-${Date.now()}`, [
                { providerError: { status: 400, errorMessage: "Your credit balance is too low" } },
              ]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const };
            },
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(seen).toEqual(["route-a"]);
    });
    const row = await store.get(1);
    expect(row?.state).toBe("queued");
    expect(row?.leasedUntil).toBe(t0);
    expect(isPiCreditHandoffRetryMarker(row?.error)).toBe(true);
    expect(await store.piPoolHolds.getHold("pool-a", t0)).toBeDefined();
    expect((await store.checkRoleGate("worker", new Date(t0))).quotaBlocked).toBe(false);
  });
});

describe("pi credit final-review obligation", () => {
  test("a held pool restores the same pending retry due at pool availability, then runs at expiry", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const t0 = Date.UTC(2026, 6, 1);
      const latestAt = t0 + 30 * 60 * 1000;
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob({ owner: "o", repo: "r", prNumber: 7, headSha: HEAD, delivery: "d1" }));
      const rows = (store as unknown as { rows: ReviewJobRecord[] }).rows;
      rows[0]!.error = encodePiFinalRetryMarker({
        phase: "pending",
        count: 8,
        firstFailAt: t0 - 1000,
        dueAt: t0,
        latestAt,
        status: 503,
        cause: "provider HTTP 503",
      });
      await seedHoldUntil(store.piPoolHolds, "pool-a", t0 + 10 * 60 * 1000);
      let now = t0;
      let turns = 0;
      await withTempDirs(["jumi-pi-final-credit-"], async (workdir) => {
        const deps = {
          now: () => now,
          piDeployment: deployment(["route-a"]),
          piSeams: {
            sandboxAvailable: true,
            workdirForReview: workdir!,
            sessionDepsFor: async () => {
              turns++;
              const { runtime, model } = await makeLoopback(`final-credit-${Date.now()}`, [
                { tool: "jumi_set_verdict", args: { state: "success" } },
              ]);
              return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const };
            },
          },
        };
        expect(
          await processEngineTick(
            store,
            makeConfig({ harnessMode: "pi", forge: "gitea", workdir: workdir!, home: workdir! }),
            reviewApi() as never,
            "engine-1",
            deps,
            () => undefined
          )
        ).toBe("processed");
        expect(turns).toBe(0);
        const pending = await store.get(1);
        expect(pending?.state).toBe("queued");
        const marker = parsePiFinalRetryMarker(pending?.error);
        expect(marker?.phase).toBe("pending");
        expect(marker?.dueAt).toBe(t0 + 10 * 60 * 1000);
        expect(pending?.leasedUntil).toBe(t0 + 10 * 60 * 1000);
        expect((await store.checkRoleGate("engine", new Date(now))).quotaBlocked).toBe(false);
        now = t0 + 10 * 60 * 1000 + 1;
        expect(
          await processEngineTick(
            store,
            makeConfig({ harnessMode: "pi", forge: "gitea", workdir: workdir!, home: workdir! }),
            reviewApi() as never,
            "engine-2",
            deps,
            () => undefined
          )
        ).toBe("processed");
        expect(turns).toBe(1);
      });
      const settled = await store.get(1);
      expect(settled?.state).toBe("succeeded");
    });
  });
});

describe("pi credit failure settlement and final retry", () => {
  test("deferral requeue preserves the paid attempt stamp and carried retry budget", async () => {
    const t0 = 1_000_000;
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: HEAD, delivery: "d1" }));
    const leased = await store.lease("engine-1", 30_000, new Date(t0), ["review"]);
    expect(leased).toBeDefined();
    const rows = (store as unknown as { rows: ReviewJobRecord[] }).rows;
    rows[0]!.error = encodeInfraMarker(3, t0 - 10_000);
    const marker = encodePiCreditDeferMarker({
      untilMs: t0 + 10_000,
      pool: "pool-a",
      carriedMarker: encodeInfraMarker(3, t0 - 10_000),
    });
    const err = new PiCreditDeferError({
      kind: "hold",
      untilMs: t0 + 10_000,
      pool: "pool-a",
      marker,
      attempted: true,
      generation: 0,
      piAttempt: {
        profile: "route-a",
        role: "review",
        model: "m1",
        fundingPool: "pool-a",
        payer: "payer-a",
        outcome: "quota",
      },
    });
    const { settlePiCreditFailure } = await import("../src/pi_credit_flow.ts");
    const outcome = await settlePiCreditFailure({
      store: store as unknown as never,
      row: leased!,
      leasedBy: "engine-1",
      err,
      nowMs: t0,
      logger: () => undefined,
      role: "engine",
    });
    expect(outcome).toBe("handled");
    const row = await store.get(1);
    expect(row?.state).toBe("queued");
    expect(row?.leasedUntil).toBe(t0 + 10_000);
    expect(row?.piOutcome).toBe("quota");
    expect(row?.error).toBe(marker);
    // The carried infra budget continues instead of resetting.
    const { decideInfraRetry } = await import("../src/infra.ts");
    const decision = decideInfraRetry(effectivePiRetryError(row?.error), t0 + 10_000);
    expect(decision.action).toBe("requeue");
    if (decision.action === "requeue") expect(decision.count).toBe(4);
  });

  test("final retry restores pending due at pool availability, and an attempted credit rejection does not refill", async () => {
    const t0 = 1_000_000;
    const store = new MemoryReviewJobStore();
    const marker = parsePiFinalRetryMarker(
      encodePiFinalRetryMarker({
        phase: "spent",
        count: 8,
        firstFailAt: t0 - 1000,
        dueAt: t0,
        latestAt: t0 + 60_000,
        status: 503,
        cause: "provider HTTP 503",
      })
    )!;
    const settled: unknown[] = [];
    const finishHeartbeat = () => undefined;
    const deferErr = new PiCreditDeferError({
      kind: "hold",
      untilMs: t0 + 10_000,
      pool: "pool-a",
      marker: encodePiCreditDeferMarker({ untilMs: t0 + 10_000, pool: "pool-a" }),
      attempted: false,
      generation: 0,
    });
    const fakeRow = { id: 1, jobKey: "job", prNumber: 7, state: "leased" } as unknown as ReviewJobRecord;
    await store.enqueue(makeJob({ headSha: HEAD }));
    const leased = (await store.lease("engine-1", 30_000, new Date(t0), ["review"]))!;
    const handled = await handleFinalRetryCreditFailure({
      store,
      row: { ...leased, error: encodePiFinalRetryMarker({ ...marker, phase: "pending", dueAt: t0 }) },
      leasedBy: "engine-1",
      err: deferErr,
      marker: { ...marker, phase: "pending", dueAt: t0 },
      nowMs: t0,
      logger: () => undefined,
      finishHeartbeat,
      settleExpired: async (piAttempt) => {
        settled.push(piAttempt);
      },
    });
    expect(handled).toBe(true);
    const pending = await store.get(leased.id);
    expect(pending?.state).toBe("queued");
    expect(parsePiFinalRetryMarker(pending?.error)?.phase).toBe("pending");
    expect(parsePiFinalRetryMarker(pending?.error)?.dueAt).toBe(t0 + 10_000);
    expect(settled).toEqual([]);
    void fakeRow;
  });

  test("an attempted final-retry credit rejection settles spent failure without refilling or a role gate", async () => {
    const t0 = 1_000_000;
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: HEAD }));
    const leased = (await store.lease("engine-1", 30_000, new Date(t0), ["review"]))!;
    const marker = parsePiFinalRetryMarker(
      encodePiFinalRetryMarker({
        phase: "spent",
        count: 8,
        firstFailAt: t0 - 1000,
        dueAt: t0,
        latestAt: t0 + 60_000,
        status: 503,
        cause: "provider HTTP 503",
      })
    )!;
    const stamp = {
      profile: "route-a",
      role: "review" as const,
      model: "m1",
      fundingPool: "pool-a",
      payer: "payer-a",
      outcome: "quota" as const,
    };
    const settled: unknown[] = [];
    const handled = await handleFinalRetryCreditFailure({
      store,
      row: { ...leased, error: encodePiFinalRetryMarker(marker) },
      leasedBy: "engine-1",
      err: new PiCreditDeferError({
        kind: "hold",
        untilMs: t0 + 10_000,
        pool: "pool-a",
        marker: encodePiCreditDeferMarker({ untilMs: t0 + 10_000, pool: "pool-a" }),
        attempted: true,
        generation: 0,
        piAttempt: stamp,
      }),
      marker,
      nowMs: t0,
      logger: () => undefined,
      finishHeartbeat: () => undefined,
      settleExpired: async (piAttempt) => {
        settled.push(piAttempt);
      },
    });
    expect(handled).toBe(true);
    expect(settled).toEqual([stamp]);
    const row = await store.get(leased.id);
    expect(row?.error).toBeNull();
  });
});

describe("pi credit worker fallback and verify-resume", () => {
  test("worker credit rejection on pool A cleans A's dirty checkout and publishes B from a fresh store", async () => {
    const t0 = Date.UTC(2026, 6, 1);
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob());
    await withTempDirs(
      ["jumi-pi-credit-wh-", "jumi-pi-credit-ww-", "jumi-pi-credit-wb-", "jumi-pi-credit-ws-"],
      async (home, work, bare, seed) => {
        await seedWorkerBare(bare!, seed!);
        const seen: string[] = [];
        const api = workerApi();
        const tick = await processWorkerTick(
          store,
          makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" }),
          api,
          "worker-1",
          {
            now: () => t0,
            piDeployment: deployment(["route-a", "route-b"]),
            piSeams: {
              sandboxAvailable: true,
              prepareCheckout: cloneWorkerCheckout(bare!, "jumi/issue-12-fix-the-thing"),
              sessionDepsFor: async (route) => {
                seen.push(route.name);
                const steps: LoopbackStep[] =
                  route.name === "route-a"
                    ? [
                        {
                          tool: "edit",
                          args: { path: "app.txt", edits: [{ oldText: "broken", newText: "pool-a-partial" }] },
                        },
                        { tool: "jumi_blocked_on", args: { ref: "#9", reason: "pool-a partial answer" } },
                        { tool: "jumi_set_pr_body", args: { markdown: "pool-a partial body" } },
                        { tool: "jumi_set_handoff", args: { notes: "pool-a partial handoff" } },
                        {
                          providerError: {
                            status: 400,
                            errorMessage: "Your credit balance is too low to access the Anthropic API",
                          },
                        },
                      ]
                    : [
                        {
                          tool: "edit",
                          args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] },
                        },
                        { text: "pool-b done" },
                      ];
                const { runtime, model } = await makeLoopback(`credit-worker-${route.name}-${Date.now()}`, steps);
                return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const };
              },
            },
          },
          () => undefined
        );
        expect(tick).toBe("processed");
        expect(seen).toEqual(["route-a", "route-b"]);
        // A's partial edit was reset before B ran, so B published only its own change.
        expect(gitOut(bare!, ["show", "jumi/issue-12-fix-the-thing:app.txt"]).trim()).toBe("fixed");
        const created = api.callsTo("createPullRequest");
        expect(created).toHaveLength(1);
        const body = String((created[0]!.args[2] as { body: string }).body);
        expect(body).not.toContain("pool-a");
        expect(body).toContain("Pi implement for #12");
      }
    );
    const row = await store.get(1);
    expect(row?.state).toBe("succeeded");
    const hold = await store.piPoolHolds.getHold("pool-a", t0);
    expect(hold?.untilMs).toBe(t0 + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
    expect(await store.piPoolHolds.getHold("pool-b", t0)).toBeUndefined();
    expect((await store.checkRoleGate("worker", new Date(t0))).quotaBlocked).toBe(false);
  });

  test("worker verify-resume credit rejection records the hold without pushing or hopping", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const t0 = Date.UTC(2026, 6, 1);
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(makeIssueJob());
      await withTempDirs(
        ["jumi-pi-credit-vh-", "jumi-pi-credit-vw-", "jumi-pi-credit-vb-", "jumi-pi-credit-vs-"],
        async (home, work, bare, seed) => {
          await seedWorkerBare(bare!, seed!);
          const seen: string[] = [];
          const api = workerApi({
            getRepoFile: async (_owner: string, _repo: string, _path: string) =>
              _repo === "jumi-config" || _repo === ".jumi"
                ? { found: true as const, content: "{}\n" }
                : { found: true as const, content: "verify:\n  run: sh check.sh\n" },
          });
          const tick = await processWorkerTick(
            store,
            makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" }),
            api,
            "worker-1",
            {
              now: () => t0,
              piDeployment: deployment(["route-a", "route-b"]),
              piSeams: {
                sandboxAvailable: true,
                prepareCheckout: cloneWorkerCheckout(bare!, "jumi/issue-12-fix-the-thing"),
                verifyRunScript: async () => ({ status: "failed", exitCode: 1, output: "still broken", durationMs: 1 }),
                sessionDepsFor: async (route) => {
                  seen.push(route.name);
                  if (route.name !== "route-a") throw new Error("verify credit rejection must not hop");
                  const { runtime, model } = await makeLoopback(`credit-verify-${Date.now()}`, [
                    {
                      tool: "edit",
                      args: { path: "app.txt", edits: [{ oldText: "broken", newText: "intermediate" }] },
                    },
                    { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
                    { tool: "jumi_set_handoff", args: { notes: "first pass" } },
                    { text: "first pass done" },
                    {
                      providerError: {
                        status: 400,
                        errorMessage: "Your credit balance is too low to access the Anthropic API",
                      },
                    },
                  ]);
                  return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const };
                },
              },
            },
            () => undefined
          );
          expect(tick).toBe("processed");
          expect(seen).toEqual(["route-a"]);
          expect(api.callsTo("createPullRequest")).toHaveLength(0);
          expect(gitOut(bare!, ["branch", "--list", "jumi/issue-12-fix-the-thing"])).toBe("");
        }
      );
      const row = await store.get(1);
      expect(row?.piOutcome).toBe("ok");
      const hold = await store.piPoolHolds.getHold("pool-a", t0);
      expect(hold?.untilMs).toBe(t0 + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
      expect(await store.piPoolHolds.getHold("pool-b", t0)).toBeUndefined();
      expect((await store.checkRoleGate("worker", new Date(t0))).quotaBlocked).toBe(false);
    });
  });
});

describe("pi conflict credit deferral", () => {
  test("two consecutive conflict deferrals on the same pair then run normally due with no merge-failure accounting", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      // Keep the scripted clock ahead of the wall clock RunPiHop compares
      // credit holds against while still driving every deferral at a fixed
      // due time.
      const t0 = Date.now() + 60_000;
      const store = new MemoryReviewJobStore();
      await withTempDirs(
        ["jumi-pi-cdh-", "jumi-pi-cdw-", "jumi-pi-cdb-", "jumi-pi-cds-"],
        async (home, work, bare, seed) => {
          await seedConflictBare(bare!, seed!);
          const realHead = gitOut(bare!, ["rev-parse", "feature"]);
          const realBase = gitOut(bare!, ["rev-parse", "main"]);
          await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: realHead }));
          const api = workerApi({
            getPR: async () => ({
              number: 19,
              title: "t",
              body: "b",
              state: "open" as const,
              html_url: "x",
              user: { login: "alice" },
              head: { ref: "feature", sha: realHead, repo: { full_name: "demo", clone_url: "x" } },
              base: { ref: "main", sha: realBase },
              merged: false,
              created_at: "",
              updated_at: "",
            }),
          });
          const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
          const latchKey = { owner: "kirmanak", repo: "demo", issueNumber: 12 };
          const tickAt = (nowMs: number, routeASteps: LoopbackStep[]) =>
            processWorkerTick(
              store,
              config,
              api,
              `worker-${nowMs}`,
              {
                now: () => nowMs,
                piDeployment: deployment(["route-a"]),
                piSeams: {
                  sandboxAvailable: true,
                  prepareCheckout: cloneConflictCheckout(bare!),
                  sessionDepsFor: async (route) => {
                    if (route.name !== "route-a") throw new Error("no second route expected");
                    const { runtime, model } = await makeLoopback(
                      `credit-conflict-${nowMs}-${Date.now()}`,
                      routeASteps
                    );
                    return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const };
                  },
                },
              },
              () => undefined
            );
          const commentBodies = () =>
            [...api.callsTo("createIssueComment"), ...api.callsTo("updateIssueComment")].map((call) =>
              String(call.args[3] ?? "")
            );
          const creditSteps: LoopbackStep[] = [
            {
              providerError: {
                status: 400,
                errorMessage: "Your credit balance is too low to access the Anthropic API",
              },
            },
          ];
          // First deferral: the route rejects after the merge starts; the
          // abort-merge-then-defer path must not record merge-failure state.
          expect(await tickAt(t0, creditSteps)).toBe("processed");
          const firstDue = t0 + PI_CREDIT_POOL_HOLD_DEFAULT_MS;
          let row = await store.get(1);
          expect(row?.state).toBe("queued");
          expect(row?.leasedUntil).toBe(firstDue);
          expect(parsePiCreditDeferMarker(row?.error)).toMatchObject({ pool: "pool-a", untilMs: firstDue });
          expect(await readConflictLatch(store.skipLatches, latchKey)).toEqual({
            prNumber: 0,
            round: 0,
            lastHeadSha: "",
            lastBaseSha: "",
            updatedAt: "",
          });
          expect((await readStuckLatch(store.skipLatches, latchKey)).fingerprints).toEqual([]);
          expect(commentBodies().some((body) => body.includes("Jumi failed"))).toBe(false);
          // Second consecutive deferral on the same head/base once the hold
          // expires: the recovery attempt itself rejected, so the failed
          // recovery backs the pool off twelve hours (jumi#1413), still with
          // no merge-throw charge.
          const secondNow = firstDue + 1;
          expect(await tickAt(secondNow, creditSteps)).toBe("processed");
          const secondDue = secondNow + 2 * PI_CREDIT_POOL_HOLD_DEFAULT_MS;
          row = await store.get(1);
          expect(row?.state).toBe("queued");
          expect(row?.leasedUntil).toBe(secondDue);
          expect(parsePiCreditDeferMarker(row?.error)).toMatchObject({ pool: "pool-a", untilMs: secondDue });
          expect(await readConflictLatch(store.skipLatches, latchKey)).toEqual({
            prNumber: 0,
            round: 0,
            lastHeadSha: "",
            lastBaseSha: "",
            updatedAt: "",
          });
          expect((await readStuckLatch(store.skipLatches, latchKey)).fingerprints).toEqual([]);
          expect(commentBodies().some((body) => body.includes("Jumi failed"))).toBe(false);
          expect((await store.checkRoleGate("worker", new Date(secondNow))).quotaBlocked).toBe(false);
          // Due time: pool healthy, same pair resolves and publishes normally.
          const resolveSteps: LoopbackStep[] = [
            { tool: "write", args: { path: "app.txt", content: "resolved\n" } },
            { tool: "jumi_set_pr_body", args: { markdown: "resolved" } },
            { tool: "jumi_set_handoff", args: { notes: "resolved" } },
            { text: "resolved" },
          ];
          expect(await tickAt(secondDue + 1, resolveSteps)).toBe("processed");
          expect(gitOut(bare!, ["log", "--oneline", "feature"])).toContain("Fix the thing");
          const after = await readConflictLatch(store.skipLatches, latchKey);
          expect(after.round).toBe(0);
          expect(after.lastHeadSha).toBe(realHead);
          expect(after.lastBaseSha).toBe(realBase);
          expect(after.mergeThrow).toBeUndefined();
          expect(after.mergeDefaultFailed).toBeUndefined();
          expect((await readStuckLatch(store.skipLatches, latchKey)).fingerprints).toEqual([]);
          expect((await store.get(1))?.state).toBe("succeeded");
        }
      );
    });
  });
});

async function advanceConflictBaseTo(bare: string, seed: string, content: string): Promise<string> {
  git(seed, ["checkout", "-q", "main"]);
  await writeFile(join(seed, "app.txt"), content);
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "advance base"]);
  const sha = gitOut(seed, ["rev-parse", "HEAD"]);
  git(seed, ["push", "-q", bare, "main:main"]);
  return sha;
}

describe("pi credit deferral preserves carried retry budgets", () => {
  test("carried CI lookup budget continues on absent CI and exhausts on lookup failure", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const t0 = Date.UTC(2026, 6, 1);
      const firstFailAt = t0 - 1_000;
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob({ owner: "o", repo: "r", prNumber: 7, headSha: HEAD, delivery: "d-ci-1" }));
      const leased = (await store.lease("seed", 30_000, new Date(t0 - 1_000), ["review"]))!;
      const creditMarker = encodePiCreditDeferMarker({
        untilMs: t0,
        pool: "pool-a",
        carriedMarker: encodeCiLookupMarker(3, firstFailAt),
      });
      expect(await store.requeueInfra(leased.id, "seed", 1_000, creditMarker, new Date(t0 - 1_000), null)).toBe(true);
      expect(
        await processEngineTick(
          store,
          makeConfig({ harnessMode: "pi", forge: "gitea" }),
          reviewApi({}, { listCommitStatuses: async () => [] }) as never,
          "engine-1",
          { now: () => t0, piDeployment: deployment(["route-a"]), piSeams: { sandboxAvailable: true } },
          () => undefined
        )
      ).toBe("processed");
      const row = await store.get(1);
      expect(row?.state).toBe("queued");
      expect(row?.error).toBe(encodeCiLookupMarker(4, firstFailAt));
      expect(row?.leasedUntil).toBe(t0 + CI_LOOKUP_BACKOFF_MS[3]);
    });

    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const t0 = Date.UTC(2026, 6, 1);
      const firstFailAt = t0 - 1_000;
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob({ owner: "o", repo: "r", prNumber: 7, headSha: HEAD, delivery: "d-ci-2" }));
      const leased = (await store.lease("seed", 30_000, new Date(t0 - 1_000), ["review"]))!;
      const creditMarker = encodePiCreditDeferMarker({
        untilMs: t0,
        pool: "pool-a",
        carriedMarker: encodeCiLookupMarker(7, firstFailAt),
      });
      expect(await store.requeueInfra(leased.id, "seed", 1_000, creditMarker, new Date(t0 - 1_000), null)).toBe(true);
      const down = async () => {
        throw new Error("CI API down");
      };
      expect(
        await processEngineTick(
          store,
          makeConfig({ harnessMode: "pi", forge: "gitea" }),
          reviewApi({}, { listCommitStatuses: down, listCheckRuns: down, listActionJobs: down }) as never,
          "engine-1",
          { now: () => t0, piDeployment: deployment(["route-a"]), piSeams: { sandboxAvailable: true } },
          () => undefined
        )
      ).toBe("processed");
      const row = await store.get(1);
      expect(row?.state).toBe("failed");
      expect(row?.resultReason).toBe(CI_LOOKUP_FAILED_REASON);
      expect(row?.error ?? "").not.toContain("ci-lookup-retry:");
    });
  });

  test("carried conflict base-moved budget continues and exhausts after a credit deferral", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const runConflictTick = async (carriedCount: number) => {
        const t0 = Date.now() + 60_000;
        const firstHit = t0 - 10_000;
        let carried = "";
        for (let i = 1; i <= carriedCount; i++) {
          const decision = decidePiConflictBaseMovedRetry(carried || null, firstHit, "base-a");
          if (decision.action !== "requeue") throw new Error("expected requeue while building carried marker");
          carried = decision.marker;
        }
        const store = new MemoryReviewJobStore();
        return withTempDirs(
          ["jumi-pi-cbmh-", "jumi-pi-cbmw-", "jumi-pi-cbmb-", "jumi-pi-cbms-"],
          async (home, work, bare, seed) => {
            await seedConflictBare(bare!, seed!);
            const realHead = gitOut(bare!, ["rev-parse", "feature"]);
            const realBase = gitOut(bare!, ["rev-parse", "main"]);
            await store.enqueueIssue(makeIssueJob({ mode: "conflict", prNumber: 19, headSha: realHead }));
            const seedLease = (await store.lease("seed", 60_000, new Date(t0 - 1_000), ["conflict"]))!;
            const creditMarker = encodePiCreditDeferMarker({
              untilMs: t0,
              pool: "pool-a",
              carriedMarker: carried,
            });
            expect(
              await store.requeueInfra(seedLease.id, "seed", 1_000, creditMarker, new Date(t0 - 1_000), null)
            ).toBe(true);
            const api = workerApi({
              getPR: async () => ({
                number: 19,
                title: "t",
                body: "b",
                state: "open" as const,
                html_url: "x",
                user: { login: "alice" },
                head: { ref: "feature", sha: realHead, repo: { full_name: "demo", clone_url: "x" } },
                base: { ref: "main", sha: realBase },
                merged: false,
                created_at: "",
                updated_at: "",
              }),
            });
            const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi" });
            let newBase: string | undefined;
            const steps: LoopbackStep[] = [
              { tool: "write", args: { path: "app.txt", content: "resolved\n" } },
              { tool: "jumi_set_pr_body", args: { markdown: "resolved" } },
              { tool: "jumi_set_handoff", args: { notes: "resolved" } },
              { text: "resolved" },
            ];
            expect(
              await processWorkerTick(
                store,
                config,
                api,
                "worker-1",
                {
                  now: () => t0,
                  piDeployment: deployment(["route-a"]),
                  piSeams: {
                    sandboxAvailable: true,
                    prepareCheckout: cloneConflictCheckout(bare!),
                    sessionDepsFor: async (route) => {
                      if (route.name !== "route-a") throw new Error("no second route expected");
                      newBase = await advanceConflictBaseTo(bare!, seed!, "main moved\n");
                      const { runtime, model } = await makeLoopback(
                        `credit-base-moved-${carriedCount}-${Date.now()}`,
                        steps
                      );
                      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const };
                    },
                  },
                },
                () => undefined
              )
            ).toBe("processed");
            const row = await store.get(1);
            return { row, newBase };
          }
        );
      };

      const continued = await runConflictTick(1);
      expect(continued.row?.state).toBe("queued");
      expect(continued.row?.error?.startsWith(`${PI_CONFLICT_BASE_MOVED_PREFIX}2:`)).toBe(true);
      expect(continued.row?.error).toContain(continued.newBase!.slice(0, 12));

      const exhausted = await runConflictTick(PI_CONFLICT_BASE_MOVED_MAX_ATTEMPTS - 1);
      expect(exhausted.row?.state).not.toBe("queued");
      expect(`${exhausted.row?.error ?? ""} ${exhausted.row?.resultReason ?? ""}`).toContain("beyond the retry budget");
    });
  });
});
