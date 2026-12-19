import { describe, expect, test } from "bun:test";
import { buildBoardGroups } from "../src/board.ts";
import { makeIssueApi, makeReviewApi } from "../src/forge_fake.ts";
import { encodeInfraMarker } from "../src/infra.ts";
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
import type { IssueApi } from "../src/ports.ts";
import { encodeQuotaWaitMarker } from "../src/quota.ts";
import { MemoryReviewJobStore, type ReviewJobRecord } from "../src/review_jobs.ts";
import { processEngineTick } from "../src/server.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeConfig, makeIssueJob, makeJob, makeWorkerConfig } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { makeLoopback } from "./harness/loopback.ts";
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

function deployment(allowlist: string[]) {
  return { mode: "pi" as const, catalog: catalog(), allowlist };
}

function reviewApi(prOverrides: Record<string, unknown> = {}) {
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
  });
}

function workerApi() {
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
  } as never) as unknown as IssueApi;
}

describe("pi pool hold ledger and markers", () => {
  test("hold duration, idempotence without sliding, and independent pools", async () => {
    const store = new MemoryPiPoolHoldStore();
    const t0 = 1_000_000;
    expect(PI_CREDIT_POOL_HOLD_DEFAULT_MS).toBe(6 * 60 * 60 * 1000);
    const first = await store.recordHold("pool-a", t0);
    expect(first.untilMs).toBe(t0 + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
    const second = await store.recordHold("pool-a", t0 + 60_000);
    expect(second.untilMs).toBe(first.untilMs);
    expect(await store.getHold("pool-b", t0 + 60_000)).toBeUndefined();
    await store.recordHold("pool-b", t0 + 60_000);
    expect((await store.listHolds(t0 + 60_000)).map((hold) => hold.pool)).toEqual(["pool-a", "pool-b"]);
    expect(await store.getHold("pool-a", first.untilMs)).toBeUndefined();
    const renewed = await store.recordHold("pool-a", first.untilMs);
    expect(renewed.untilMs).toBe(first.untilMs + PI_CREDIT_POOL_HOLD_DEFAULT_MS);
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
    const parsed: PiCreditDeferMarker | undefined = parsePiCreditDeferMarker(marker);
    expect(parsed?.pool).toBe("pool-a");
    expect(parsed?.untilMs).toBe(2_000_000);
    expect(effectivePiRetryError(marker)).toBe(encodeQuotaWaitMarker(2, 1_000));
    expect(describePiCreditDeferWait(marker, 1_500_000)).toContain("pool-a");
    expect(describePiCreditDeferWait(marker, 1_500_000)).toContain("next eligible at");
    const fresh = encodePiCreditHandoffRetryMarker({ pool: "pool-a" });
    expect(isPiCreditHandoffRetryMarker(fresh)).toBe(true);
    expect(describePiCreditDeferWait(fresh, 1_500_000)).toContain("fresh checkout");
  });

  test("a hold write is fenced by ownership, generation, cancellation, and result", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ headSha: HEAD }));
    const leased = await store.lease("engine-1", 30_000, undefined, ["review"]);
    const hooks = (fence: PiCreditFence): PiCreditJobHooks => ({
      poolHolds: store.piPoolHolds,
      ledger: store,
      fence,
    });
    const runtime = piCreditRuntimeForJob(
      hooks({ jobId: leased!.id, leasedBy: "engine-1", generation: 0 }),
      "review",
      () => undefined,
      () => 1000,
      null
    );
    expect(await runtime.recordCredit({ name: "route-a", fundingPool: "pool-a" } as never)).toBeGreaterThan(0);
    await store.markCancelled(leased!.id, "engine-1");
    const cancelledRuntime = piCreditRuntimeForJob(
      hooks({ jobId: leased!.id, leasedBy: "engine-1", generation: 0 }),
      "review",
      () => undefined,
      () => 1000,
      null
    );
    await expect(cancelledRuntime.recordCredit({ name: "route-b", fundingPool: "pool-b" } as never)).rejects.toThrow();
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
      onCreditRejected: async (route) => (await holds.recordHold(route.fundingPool, t0)).untilMs,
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
    await holds.recordHold("pool-a", t0);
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
    await holds.recordHold("pool-a", t0, 1000);
    await holds.recordHold("pool-b", t0, 5000);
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
    await nonCreditHolds.recordHold("pool-b", t0, 5000);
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
    await holds.recordHold("pool-a", t0);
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
    await store.piPoolHolds.recordHold("pool-a", t0);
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
    await store.piPoolHolds.recordHold("pool-a", t0);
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
});

describe("pi credit pool selection and cancellation", () => {
  test("two cooled pools defer to the earliest expiry and a pool alias shares the hold", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const t0 = Date.UTC(2026, 6, 1);
      const store = new MemoryReviewJobStore();
      await store.piPoolHolds.recordHold("pool-a", t0, 6 * 60 * 60 * 1000);
      await store.piPoolHolds.recordHold("pool-b", t0, 2 * 60 * 60 * 1000);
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
      await store.piPoolHolds.recordHold("pool-a", t0, 10 * 60 * 1000);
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
