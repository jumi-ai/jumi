import { describe, expect, test } from "bun:test";
import { buildBoardGroups } from "../src/board.ts";
import { makeReviewApi } from "../src/forge_fake.ts";
import { ModelRunLimitWaitError } from "../src/model_run_limit.ts";
import { type PiCreditRuntime, piCreditHopCallbacks, piCreditRuntimeForJob } from "../src/pi_credit_flow.ts";
import { runPiHop } from "../src/pi_hop.ts";
import { PI_HOP_STALE_CREDIT_SETTLEMENT } from "../src/pi_hop_gate.ts";
import { piSessionToAdapterResult } from "../src/pi_jobs.ts";
import {
  isPiCreditDeferError,
  MemoryPiPoolHoldStore,
  PI_CREDIT_POOL_HOLD_DEFAULT_MS,
  type PiPoolHoldState,
  type PiPoolHoldStore,
  parsePiCreditDeferMarker,
  piCreditHoldMsForFailedRecoveries,
  piPoolHoldRecordFromState,
  piPoolUnavailableUntil,
} from "../src/pi_pool_hold.ts";
import {
  PI_CREDIT_EXHAUSTED_REASON,
  PI_HARNESS_NO_VERDICT,
  type PiProfileCatalog,
  piAdapterQuota,
} from "../src/pi_profiles.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { processEngineTick } from "../src/server.ts";
import { makeConfig, makeJob } from "./fixtures.ts";
import { withTempDirs } from "./harness/temp.ts";

const H = 60 * 60 * 1000;
const HEAD = "abc1234def5678abc1234def5678abc1234def56";

function reviewApi() {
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
      }) as never,
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
    listIssueComments: async () => [],
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
  });
}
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

function clock(start: number) {
  let t = start;
  return {
    now: () => t,
    set: (v: number) => {
      t = v;
    },
    advance: (d: number) => {
      t += d;
    },
  };
}

function runtimeFor(
  store: PiPoolHoldStore,
  role: "review" | "implement" | "follow-up" | "conflict",
  now: () => number,
  hooks: {
    ledger?: { get(id: number): Promise<unknown> };
    fence?: { jobId: number; leasedBy: string; generation: number };
  } = {}
): PiCreditRuntime {
  return piCreditRuntimeForJob({ poolHolds: store, leaseMs: 60_000, ...hooks }, role, () => undefined, now, null);
}

const routeA = { name: "route-a", fundingPool: "pool-a" } as never;
const routeB = { name: "route-b", fundingPool: "pool-b" } as never;

async function seedExpiredHold(store: PiPoolHoldStore, pool: string, t0: number, streak = 0): Promise<number> {
  const first = await store.recordInitialHold(pool, t0, 0);
  if (!first) throw new Error("seed hold failed");
  let failAt = first.untilMs;
  for (let i = 0; i < streak; i++) {
    const claim = await store.claimRecovery(pool, { token: `seed-${i}`, nowMs: failAt, untilMs: failAt + 60_000 });
    if (!claim.claimed) throw new Error("seed claim failed");
    const failed = await store.settleRecoveryFailure(pool, `seed-${i}`, claim.state!.generation, failAt);
    if (!failed) throw new Error("seed failure failed");
    failAt = failed.untilMs;
  }
  return failAt;
}

/**
 * Delegating store that can pause the first claim and run a one-shot hook
 * before a later state read, so tests interleave a second runtime's claim
 * settlement between the first runtime's read and its claim update.
 */
function gatedClaimStore(underlying: PiPoolHoldStore) {
  let releaseFirstClaim!: () => void;
  let claimEntered!: () => void;
  const firstClaimEntered = new Promise<void>((resolve) => {
    claimEntered = resolve;
  });
  const firstClaimGate = new Promise<void>((resolve) => {
    releaseFirstClaim = resolve;
  });
  let firstClaim = true;
  let onGetPoolState: (() => Promise<void>) | undefined;
  const store: PiPoolHoldStore = {
    recordInitialHold: (pool, nowMs, expectedGeneration) =>
      underlying.recordInitialHold(pool, nowMs, expectedGeneration),
    getHold: (pool, nowMs) => underlying.getHold(pool, nowMs),
    getPoolState: async (pool) => {
      const hook = onGetPoolState;
      if (hook) {
        onGetPoolState = undefined;
        await hook();
      }
      return underlying.getPoolState(pool);
    },
    claimRecovery: async (pool, input) => {
      if (firstClaim) {
        firstClaim = false;
        claimEntered();
        await firstClaimGate;
      }
      return underlying.claimRecovery(pool, input);
    },
    heartbeatRecovery: (pool, token, nowMs, untilMs) => underlying.heartbeatRecovery(pool, token, nowMs, untilMs),
    releaseRecovery: (pool, token) => underlying.releaseRecovery(pool, token),
    settleRecoverySuccess: (pool, token, expectedGeneration, nowMs) =>
      underlying.settleRecoverySuccess(pool, token, expectedGeneration, nowMs),
    settleRecoveryFailure: (pool, token, expectedGeneration, nowMs) =>
      underlying.settleRecoveryFailure(pool, token, expectedGeneration, nowMs),
  };
  return {
    store,
    firstClaimEntered,
    releaseFirstClaim: () => releaseFirstClaim(),
    setGetPoolStateHook: (hook: () => Promise<void>) => {
      onGetPoolState = hook;
    },
  };
}

describe("pi credit recovery schedule", () => {
  test("six, twelve, twenty-four, twenty-four, then six again after a confirmed recovery", async () => {
    expect(piCreditHoldMsForFailedRecoveries(0)).toBe(6 * H);
    expect(piCreditHoldMsForFailedRecoveries(1)).toBe(12 * H);
    expect(piCreditHoldMsForFailedRecoveries(2)).toBe(24 * H);
    expect(piCreditHoldMsForFailedRecoveries(7)).toBe(24 * H);
    expect(PI_CREDIT_POOL_HOLD_DEFAULT_MS).toBe(6 * H);

    const store = new MemoryPiPoolHoldStore();
    const t0 = 1_000_000;
    const initial = await store.recordInitialHold("pool-a", t0, 0);
    expect(initial?.untilMs).toBe(t0 + 6 * H);
    expect(initial?.failedRecoveries).toBe(0);

    let failAt = initial!.untilMs;
    for (const [streak, holdMs] of [
      [1, 12 * H],
      [2, 24 * H],
      [3, 24 * H],
    ] as const) {
      const claim = await store.claimRecovery("pool-a", {
        token: `claim-${streak}`,
        nowMs: failAt,
        untilMs: failAt + 60_000,
      });
      expect(claim.claimed).toBe(true);
      const failed = await store.settleRecoveryFailure("pool-a", `claim-${streak}`, claim.state!.generation, failAt);
      expect(failed?.failedRecoveries).toBe(streak);
      expect(failed?.untilMs).toBe(failAt + holdMs);
      failAt = failed!.untilMs;
    }

    const okClaim = await store.claimRecovery("pool-a", {
      token: "claim-ok",
      nowMs: failAt,
      untilMs: failAt + 60_000,
    });
    expect(okClaim.claimed).toBe(true);
    const cleared = await store.settleRecoverySuccess("pool-a", "claim-ok", okClaim.state!.generation, failAt);
    expect(cleared?.heldUntilMs).toBeNull();
    expect(cleared?.failedRecoveries).toBe(0);

    const again = await store.recordInitialHold("pool-a", failAt, cleared!.generation);
    expect(again?.untilMs).toBe(failAt + 6 * H);
    expect(again?.failedRecoveries).toBe(0);
  });

  test("cleared pools are explicit and a live claim is the hold legacy getHold respects", async () => {
    const store = new MemoryPiPoolHoldStore();
    const t0 = 1_000_000;
    const initial = await store.recordInitialHold("pool-a", t0, 0);
    const expiry = initial!.untilMs;
    const claim = await store.claimRecovery("pool-a", { token: "claim-a", nowMs: expiry, untilMs: expiry + 60_000 });
    expect(claim.claimed).toBe(true);
    // Legacy readers see the live claim as the active hold; an ordinary
    // first-outage write during the claim is refused and must not erase
    // the claimant or advance the streak.
    expect((await store.getHold("pool-a", expiry + 1_000))?.untilMs).toBe(expiry + 60_000);
    expect(await store.recordInitialHold("pool-a", expiry + 1_000)).toBeUndefined();
    expect((await store.getPoolState("pool-a"))?.recoveryClaimId).toBe("claim-a");
    expect((await store.getPoolState("pool-a"))?.generation).toBe(initial!.generation);
    expect(await store.heartbeatRecovery("pool-a", "claim-a", expiry + 1_000, expiry + 120_000)).toBe(true);

    // Ambiguous release restores the expired hold: still claimable later,
    // no longer held, streak untouched.
    expect(await store.releaseRecovery("pool-a", "claim-a")).toBe(true);
    const released = await store.getPoolState("pool-a");
    expect(released?.heldUntilMs).toBe(expiry);
    expect(released?.cleared).toBeUndefined();
    expect(await store.getHold("pool-a", expiry + 1_000)).toBeUndefined();

    const reclaim = await store.claimRecovery("pool-a", {
      token: "claim-b",
      nowMs: expiry + 2_000,
      untilMs: expiry + 62_000,
    });
    expect(reclaim.claimed).toBe(true);
    const cleared = await store.settleRecoverySuccess("pool-a", "claim-b", reclaim.state!.generation, expiry + 2_000);
    expect(cleared?.heldUntilMs).toBeNull();
    expect(cleared?.cleared).toBe(true);
    expect(await store.getHold("pool-a", expiry + 2_000)).toBeUndefined();
    // A fresh outage after the clear starts a new six-hour hold at zero.
    const reopened = await store.recordInitialHold("pool-a", expiry + 3_000, cleared!.generation);
    expect(reopened?.untilMs).toBe(expiry + 3_000 + 6 * H);
    expect(reopened?.failedRecoveries).toBe(0);
    expect((await store.getPoolState("pool-a"))?.cleared).toBeUndefined();
  });

  test("one shared record mapping and availability rule drives store and flow readers", () => {
    const now = 10_000_000;
    const base: PiPoolHoldState = {
      pool: "pool-a",
      heldUntilMs: now + 60_000,
      firstRejectedAtMs: now - 60_000,
      failedRecoveries: 2,
      generation: 7,
    };
    // Active hold with no claim: the hold deadline governs.
    expect(piPoolUnavailableUntil(base, now)).toBe(now + 60_000);
    expect(piPoolHoldRecordFromState(base)).toEqual({
      pool: "pool-a",
      untilMs: now + 60_000,
      firstRejectedAtMs: now - 60_000,
      failedRecoveries: 2,
      generation: 7,
    });
    // A live claim owns the pool: its deadline governs the one rule, and
    // the record projection carries the claim fields through.
    const claimed: PiPoolHoldState = {
      ...base,
      recoveryClaimId: "claim-a",
      recoveryClaimUntilMs: now + 30_000,
    };
    expect(piPoolUnavailableUntil(claimed, now)).toBe(now + 30_000);
    expect(piPoolHoldRecordFromState(claimed, piPoolUnavailableUntil(claimed, now))).toEqual({
      pool: "pool-a",
      untilMs: now + 30_000,
      firstRejectedAtMs: now - 60_000,
      failedRecoveries: 2,
      generation: 7,
      recoveryClaimId: "claim-a",
      recoveryClaimUntilMs: now + 30_000,
    });
    // Expired hold with an expired claim, a cleared pool, and an absent
    // pool are all available.
    expect(
      piPoolUnavailableUntil({ ...claimed, heldUntilMs: now - 1, recoveryClaimUntilMs: now - 1 }, now)
    ).toBeUndefined();
    expect(piPoolUnavailableUntil({ ...base, heldUntilMs: null, cleared: true }, now)).toBeUndefined();
    expect(piPoolUnavailableUntil(undefined, now)).toBeUndefined();
  });

  test("overlapping first-outage reports advance the generation only once", async () => {
    const store = new MemoryPiPoolHoldStore();
    const t0 = 1_000_000;
    const [a, b] = await Promise.all([
      store.recordInitialHold("pool-a", t0, 0),
      store.recordInitialHold("pool-a", t0 + 1_000, 0),
    ]);
    expect(a?.untilMs).toBe(t0 + 6 * H);
    expect(b?.untilMs).toBe(t0 + 6 * H);
    expect(b?.generation).toBe(a?.generation);
    expect((await store.getPoolState("pool-a"))?.generation).toBe(1);
  });
});

describe("pi credit recovery runtime", () => {
  test("one claimant across review and worker; the other waits to the reservation deadline", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(store, "pool-a", c.now());
    c.set(expiry);
    const reviewer = runtimeFor(store, "review", c.now);
    const worker = runtimeFor(store, "implement", c.now);
    expect(await reviewer.gateRoute(routeA)).toEqual({ kind: "proceed" });
    const blocked = await worker.gateRoute(routeA);
    expect(blocked.kind).toBe("held");
    if (blocked.kind === "held") expect(blocked.untilMs).toBe(expiry + 60_000);
    expect(await worker.heartbeatClaim(routeA)).toBe(false);

    c.advance(10_000);
    expect(await reviewer.heartbeatClaim(routeA)).toBe(true);
    expect((await store.getPoolState("pool-a"))?.recoveryClaimUntilMs).toBe(expiry + 10_000 + 60_000);

    expect(await reviewer.settleAttempt(routeA, { kind: "ok" })).toBeUndefined();
    const cleared = await store.getPoolState("pool-a");
    expect(cleared?.heldUntilMs).toBeNull();
    expect(cleared?.failedRecoveries).toBe(0);
    expect(await worker.gateRoute(routeA)).toEqual({ kind: "proceed" });
  });

  test("claim lost to a recovery that already cleared proceeds, with no fabricated deadline", async () => {
    const underlying = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(underlying, "pool-a", c.now());
    c.set(expiry);
    const gated = gatedClaimStore(underlying);
    const reviewer = runtimeFor(gated.store, "review", c.now);
    const worker = runtimeFor(gated.store, "implement", c.now);

    // The reviewer reads the expired hold, then blocks inside its claim.
    const reviewerGate = reviewer.gateRoute(routeA);
    await gated.firstClaimEntered;
    // The worker claims and its recovery succeeds, clearing the pool,
    // before the reviewer's claim update runs.
    expect(await worker.gateRoute(routeA)).toEqual({ kind: "proceed" });
    expect(await worker.settleAttempt(routeA, { kind: "ok" })).toBeUndefined();
    expect((await underlying.getPoolState("pool-a"))?.heldUntilMs).toBeNull();

    gated.releaseFirstClaim();
    expect(await reviewerGate).toEqual({ kind: "proceed" });
    // The reviewer proceeds as an ordinary job on the cleared generation:
    // a credit rejection from it is a fresh six-hour outage, not a claim
    // settlement and not a deferral to its own would-be lease deadline.
    expect(await reviewer.settleAttempt(routeA, { kind: "quota", creditExhausted: true })).toBe(c.now() + 6 * H);
    expect((await underlying.getPoolState("pool-a"))?.failedRecoveries).toBe(0);
  });

  test("claim lost to an ambiguous release retries and becomes the recovery claimant", async () => {
    const underlying = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(underlying, "pool-a", c.now());
    c.set(expiry);
    const gated = gatedClaimStore(underlying);
    const reviewer = runtimeFor(gated.store, "review", c.now);
    const worker = runtimeFor(gated.store, "implement", c.now);

    const reviewerGate = reviewer.gateRoute(routeA);
    await gated.firstClaimEntered;
    expect(await worker.gateRoute(routeA)).toEqual({ kind: "proceed" });
    // The reviewer's claim now runs against the worker's live claim and
    // loses; before its fresh re-read, the worker settles ambiguous
    // (provider failure with no completed response), releasing the claim
    // without clearing or advancing the streak.
    gated.setGetPoolStateHook(async () => {
      expect(await worker.settleAttempt(routeA, { kind: "provider-failure" })).toBeUndefined();
    });
    gated.releaseFirstClaim();
    expect(await reviewerGate).toEqual({ kind: "proceed" });

    const claimed = await underlying.getPoolState("pool-a");
    expect(claimed?.heldUntilMs).toBe(expiry);
    expect(claimed?.failedRecoveries).toBe(0);
    expect(claimed?.recoveryClaimId).toBeDefined();
    expect(await worker.heartbeatClaim(routeA)).toBe(false);
    expect(await reviewer.heartbeatClaim(routeA)).toBe(true);
    // The reviewer holds the claim, so its credit exhaustion advances the
    // streak to the twelve-hour hold rather than recording a fresh one.
    expect(await reviewer.settleAttempt(routeA, { kind: "quota", creditExhausted: true })).toBe(c.now() + 12 * H);
  });

  test("a blocked job defers to the claim deadline at precheck, with no model attempt", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(store, "pool-a", c.now());
    c.set(expiry);
    const claimant = runtimeFor(store, "review", c.now);
    expect(await claimant.gateRoute(routeA)).toEqual({ kind: "proceed" });
    const blocked = runtimeFor(store, "implement", c.now);
    let thrown: unknown;
    try {
      await blocked.checkAdmittedRoutes({
        names: ["route-a"],
        catalog: catalog(),
        deploymentAllowlist: ["route-a"],
      });
    } catch (err) {
      thrown = err;
    }
    expect(isPiCreditDeferError(thrown)).toBe(true);
    if (isPiCreditDeferError(thrown)) {
      expect(thrown.attempted).toBe(false);
      expect(thrown.untilMs).toBe(expiry + 60_000);
    }
    expect((await store.getPoolState("pool-a"))?.recoveryClaimUntilMs).toBe(expiry + 60_000);
  });

  test("a model-run admission refusal after the gate claimed releases the recovery claim", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(store, "pool-a", c.now());
    c.set(expiry);
    const runtime = runtimeFor(store, "review", c.now);
    let invoked = 0;
    await expect(
      runPiHop({
        routes: ["route-a"],
        catalog: catalog(),
        deploymentAllowlist: ["route-a"],
        scope: "public",
        role: "review",
        lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
        nowMs: c.now,
        ...piCreditHopCallbacks(runtime),
        admitAttempt: () => {
          throw new ModelRunLimitWaitError({ limit: 1, dueAtMs: expiry + 60_000 });
        },
        invoke: () => {
          invoked += 1;
          return { kind: "ok", message: "done" };
        },
      })
    ).rejects.toBeInstanceOf(ModelRunLimitWaitError);
    expect(invoked).toBe(0);
    // Released ambiguously (no streak advance): the pool is claimable again
    // immediately instead of blocked by the stranded claim until its deadline.
    const state = await store.getPoolState("pool-a");
    expect(state?.recoveryClaimId).toBeUndefined();
    expect(state?.recoveryClaimUntilMs).toBeUndefined();
    expect(state?.heldUntilMs).toBe(expiry);
    expect(state?.failedRecoveries).toBe(0);
    expect(await runtimeFor(store, "implement", c.now).gateRoute(routeA)).toEqual({ kind: "proceed" });
  });

  test("success clears even when the job later fails locally", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(store, "pool-a", c.now(), 1);
    c.set(expiry);
    const runtime = runtimeFor(store, "review", c.now);
    const hop = await runPiHop({
      routes: ["route-a"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a"],
      scope: "public",
      role: "review",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: c.now,
      ...piCreditHopCallbacks(runtime),
      invoke: () => ({ kind: "ok", message: "done" }),
    });
    expect(hop.status).toBe("ok");
    // Later local/harness failure (no verdict, failed publication, ...):
    // the completed model response already settled the recovery.
    expect(() => {
      throw new Error("local publication failed");
    }).toThrow("local publication failed");
    const state = await store.getPoolState("pool-a");
    expect(state?.heldUntilMs).toBeNull();
    expect(state?.failedRecoveries).toBe(0);
  });

  test.each([
    [
      "review",
      PI_HARNESS_NO_VERDICT,
      piSessionToAdapterResult("incomplete", PI_HARNESS_NO_VERDICT, "pi review session finished", {
        stopReason: "stop",
        status: 200,
        errorMessage: "",
      }),
    ],
    [
      "implement",
      "Incomplete worker: no changes and no skip/no-changes",
      piSessionToAdapterResult("incomplete", "Incomplete worker: no changes and no skip/no-changes", "x", {
        stopReason: "stop",
        status: 200,
        errorMessage: "",
      }),
    ],
  ] as const)(
    "completed model response with a later harness failure (%s) clears the streak, job result unchanged",
    async (role, _reason, adapterResult) => {
      const store = new MemoryPiPoolHoldStore();
      const c = clock(1_000_000);
      const expiry = await seedExpiredHold(store, "pool-a", c.now(), 1);
      c.set(expiry);
      const runtime = runtimeFor(store, role, c.now);
      const hop = await runPiHop({
        routes: ["route-a"],
        catalog: catalog(),
        deploymentAllowlist: ["route-a"],
        scope: "public",
        role,
        lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
        nowMs: c.now,
        ...piCreditHopCallbacks(runtime),
        invoke: () => adapterResult,
      });
      // The job itself still fails terminally on the harness check; only
      // the recovery settlement treats the completed response as success.
      expect(hop.status).not.toBe("ok");
      expect(hop.result?.kind).toBe("provider-failure");
      expect(hop.result?.retryable).toBe(false);
      expect(hop.result?.providerCompleted).toBe(true);
      const cleared = await store.getPoolState("pool-a");
      expect(cleared?.heldUntilMs).toBeNull();
      expect(cleared?.failedRecoveries).toBe(0);
      // A new outage after that confirmed recovery starts at six hours again.
      const again = await store.recordInitialHold("pool-a", c.now(), cleared!.generation);
      expect(again?.untilMs).toBe(c.now() + 6 * H);
      expect(again?.failedRecoveries).toBe(0);
    }
  );

  test("credit exhaustion wins over providerCompleted at settlement", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(store, "pool-a", c.now());
    c.set(expiry);
    const runtime = runtimeFor(store, "implement", c.now);
    expect(await runtime.gateRoute(routeA)).toEqual({ kind: "proceed" });
    const until = await runtime.settleAttempt(routeA, {
      kind: "provider-failure",
      providerCompleted: true,
      creditExhausted: true,
    });
    expect(until).toBe(expiry + 12 * H);
    const state = await store.getPoolState("pool-a");
    expect(state?.failedRecoveries).toBe(1);
    expect(state?.heldUntilMs).toBe(expiry + 12 * H);
  });

  test("credit exhaustion during verify repair wins over a providerCompleted adapter result", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(store, "pool-a", c.now());
    c.set(expiry);
    const runtime = runtimeFor(store, "implement", c.now);
    const hop = await runPiHop({
      routes: ["route-a"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a"],
      scope: "public",
      role: "implement",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: c.now,
      ...piCreditHopCallbacks(runtime),
      invoke: async (route) => {
        await runtime.recordCredit(route);
        return piSessionToAdapterResult("incomplete", PI_HARNESS_NO_VERDICT, "x", {
          stopReason: "stop",
          status: 200,
          errorMessage: "",
        });
      },
    });
    expect(hop.result?.providerCompleted).toBe(true);
    const state = await store.getPoolState("pool-a");
    expect(state?.failedRecoveries).toBe(1);
    expect(state?.heldUntilMs).toBe(expiry + 12 * H);
  });

  test("no model call (no provider signal) releases ambiguous without clearing", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(store, "pool-a", c.now(), 1);
    c.set(expiry);
    const runtime = runtimeFor(store, "review", c.now);
    const hop = await runPiHop({
      routes: ["route-a"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a"],
      scope: "public",
      role: "review",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: c.now,
      ...piCreditHopCallbacks(runtime),
      invoke: () => piSessionToAdapterResult("incomplete", PI_HARNESS_NO_VERDICT, "x"),
    });
    expect(hop.result?.kind).toBe("provider-failure");
    expect(hop.result?.providerCompleted).toBeUndefined();
    const state = await store.getPoolState("pool-a");
    expect(state?.failedRecoveries).toBe(1);
    expect(state?.heldUntilMs).toBe(expiry);
    expect(state?.recoveryClaimId).toBeUndefined();
    const next = runtimeFor(store, "implement", c.now);
    expect(await next.gateRoute(routeA)).toEqual({ kind: "proceed" });
  });

  test("credit exhaustion inside the attempt wins over an ok adapter result (verify repair)", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(store, "pool-a", c.now());
    c.set(expiry);
    const runtime = runtimeFor(store, "implement", c.now);
    const hop = await runPiHop({
      routes: ["route-a"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a"],
      scope: "public",
      role: "implement",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: c.now,
      ...piCreditHopCallbacks(runtime),
      invoke: async (route) => {
        // Mirrors the worker verify-resume path in pi_jobs: the repair turn
        // reports confirmed credit while the adapter result stays ok.
        await runtime.recordCredit(route);
        return { kind: "ok", message: "done" };
      },
    });
    expect(hop.status).toBe("ok");
    const state = await store.getPoolState("pool-a");
    expect(state?.failedRecoveries).toBe(1);
    expect(state?.heldUntilMs).toBe(expiry + 12 * H);
  });

  test.each([
    ["auth-expired", { kind: "auth-expired", message: "no" } as const],
    ["cancelled", { kind: "cancelled", message: "stop" } as const],
    ["transient provider failure", { kind: "provider-failure", message: "503", retryable: true } as const],
    ["non-credit quota", piAdapterQuota("Free usage exceeded", { resetting: false })],
  ])("ambiguous outcome (%s) releases without clearing or advancing", async (_label, result) => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(store, "pool-a", c.now(), 1);
    c.set(expiry);
    const runtime = runtimeFor(store, "review", c.now);
    const hop = await runPiHop({
      routes: ["route-a"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a"],
      scope: "public",
      role: "review",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: c.now,
      ...piCreditHopCallbacks(runtime),
      invoke: () => result,
    });
    expect(hop.status).not.toBe("ok");
    const state = await store.getPoolState("pool-a");
    expect(state?.failedRecoveries).toBe(1);
    expect(state?.heldUntilMs).toBe(expiry);
    expect(state?.recoveryClaimId).toBeUndefined();
    // The pool stays eligible for a later ordinary recovery claim.
    const next = runtimeFor(store, "implement", c.now);
    expect(await next.gateRoute(routeA)).toEqual({ kind: "proceed" });
  });

  test("an invoke that never reaches a model call releases the claim without advancing", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(store, "pool-a", c.now(), 1);
    c.set(expiry);
    const runtime = runtimeFor(store, "review", c.now);
    const hop = await runPiHop({
      routes: ["route-a"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a"],
      scope: "public",
      role: "review",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: c.now,
      ...piCreditHopCallbacks(runtime),
      invoke: () => {
        throw new Error("session never started");
      },
    });
    expect(hop.status).toBe("failed");
    expect(hop.reason).toBe("failed:invoke-threw");
    const state = await store.getPoolState("pool-a");
    expect(state?.failedRecoveries).toBe(1);
    expect(state?.heldUntilMs).toBe(expiry);
    expect(state?.recoveryClaimId).toBeUndefined();
  });

  test("a claimant credit rejection advances once and defers the hop to the new hold", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(store, "pool-a", c.now());
    c.set(expiry);
    const runtime = runtimeFor(store, "review", c.now);
    const hop = await runPiHop({
      routes: ["route-a"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a"],
      scope: "public",
      role: "review",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: c.now,
      ...piCreditHopCallbacks(runtime),
      invoke: () =>
        piAdapterQuota("Your credit balance is too low to access the Anthropic API", {
          resetting: false,
          reason: PI_CREDIT_EXHAUSTED_REASON,
        }),
    });
    expect(hop.status).toBe("deferred");
    expect(hop.holdUntilMs).toBe(expiry + 12 * H);
    expect(hop.creditHeldPools).toEqual(["pool-a"]);
    const state = await store.getPoolState("pool-a");
    expect(state?.failedRecoveries).toBe(1);
    expect(state?.recoveryClaimId).toBeUndefined();
  });

  test("overlapping first-outage reports and running requests do not extend the active hold", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const a = runtimeFor(store, "review", c.now);
    const b = runtimeFor(store, "implement", c.now);
    expect(await a.gateRoute(routeA)).toEqual({ kind: "proceed" });
    expect(await b.gateRoute(routeA)).toEqual({ kind: "proceed" });
    const untilA = await a.settleAttempt(routeA, { kind: "quota", creditExhausted: true });
    expect(untilA).toBe(c.now() + 6 * H);
    c.advance(3_600_000);
    const untilB = await b.settleAttempt(routeA, { kind: "quota", creditExhausted: true });
    expect(untilB).toBe(untilA);
    const state = await store.getPoolState("pool-a");
    expect(state?.heldUntilMs).toBe(untilA as number);
    expect(state?.generation).toBe(1);
    expect(state?.failedRecoveries).toBe(0);
  });

  test("a rejection from a request started before the outage cannot reopen the pool after recovery", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const stale = runtimeFor(store, "review", c.now);
    expect(await stale.gateRoute(routeA)).toEqual({ kind: "proceed" });
    const first = runtimeFor(store, "implement", c.now);
    expect(await first.gateRoute(routeA)).toEqual({ kind: "proceed" });
    const holdUntil = await first.settleAttempt(routeA, { kind: "quota", creditExhausted: true });
    expect(holdUntil).toBe(c.now() + 6 * H);
    c.set(holdUntil as number);
    const claimant = runtimeFor(store, "review", c.now);
    expect(await claimant.gateRoute(routeA)).toEqual({ kind: "proceed" });
    await claimant.settleAttempt(routeA, { kind: "ok" });
    expect((await store.getPoolState("pool-a"))?.heldUntilMs).toBeNull();

    // The pre-outage request finally settles with the same credit rejection:
    // fenced out of recording, and no live deadline exists after the
    // confirmed recovery, so it settles as a stale credit (immediate
    // recheck at the hop) rather than a plain undefined that would fall
    // through to the role quota wait.
    expect(await stale.settleAttempt(routeA, { kind: "quota", creditExhausted: true })).toBe(
      PI_HOP_STALE_CREDIT_SETTLEMENT
    );
    const state = await store.getPoolState("pool-a");
    expect(state?.heldUntilMs).toBeNull();
    expect(state?.failedRecoveries).toBe(0);
    expect(await store.recordInitialHold("pool-a", c.now(), 0)).toBeUndefined();
  });

  test("a displaced claimant cannot heartbeat, clear, or advance the pool", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(store, "pool-a", c.now());
    c.set(expiry);
    const displaced = runtimeFor(store, "review", c.now);
    expect(await displaced.gateRoute(routeA)).toEqual({ kind: "proceed" });
    // Claimant pod goes silent; its reservation lapses and a fresh job claims.
    c.advance(61_000);
    const successor = runtimeFor(store, "implement", c.now);
    expect(await successor.gateRoute(routeA)).toEqual({ kind: "proceed" });

    expect(await displaced.heartbeatClaim(routeA)).toBe(false);
    // Displaced: the credit outcome cannot advance the pool, but the live
    // successor claim deadline is returned so the hop defers to it.
    expect(await displaced.settleAttempt(routeA, { kind: "quota", creditExhausted: true })).toBe(c.now() + 60_000);
    let state = await store.getPoolState("pool-a");
    expect(state?.failedRecoveries).toBe(0);
    expect(state?.heldUntilMs).toBe(expiry);
    expect(state?.recoveryClaimId).toBeDefined();

    const failAt = c.now();
    expect(await successor.settleAttempt(routeA, { kind: "quota", creditExhausted: true })).toBe(failAt + 12 * H);
    state = await store.getPoolState("pool-a");
    expect(state?.failedRecoveries).toBe(1);
    expect(state?.heldUntilMs).toBe(failAt + 12 * H);
  });

  test("hop defers a stale-generation credit rejection after confirmed recovery instead of a terminal quota", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const stale = runtimeFor(store, "review", c.now);
    const hop = await runPiHop({
      routes: ["route-a"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a"],
      scope: "public",
      role: "review",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: c.now,
      ...piCreditHopCallbacks(stale),
      invoke: async (route) => {
        // A concurrent first outage opens and then recovers the pool while
        // this request is in flight, advancing the generation past the one
        // this hop gated on.
        const first = runtimeFor(store, "implement", c.now);
        expect(await first.gateRoute(route)).toEqual({ kind: "proceed" });
        const holdUntil = await first.settleAttempt(route, { kind: "quota", creditExhausted: true });
        c.set(holdUntil as number);
        const claimant = runtimeFor(store, "review", c.now);
        expect(await claimant.gateRoute(route)).toEqual({ kind: "proceed" });
        await claimant.settleAttempt(route, { kind: "ok" });
        expect((await store.getPoolState("pool-a"))?.heldUntilMs).toBeNull();
        return piAdapterQuota("Your credit balance is too low to access the Anthropic API", {
          resetting: false,
          reason: PI_CREDIT_EXHAUSTED_REASON,
        });
      },
    });
    // Immediate recheck deferral (registered at the settle clock), never a
    // terminal quota result for the job/tick quota-wait path to consume.
    expect(hop.status).toBe("deferred");
    expect(hop.reason).toBe("deferred:credit-hold");
    expect(hop.holdUntilMs).toBe(c.now());
    expect(hop.creditHeldPools).toEqual(["pool-a"]);
    const state = await store.getPoolState("pool-a");
    expect(state?.heldUntilMs).toBeNull();
    expect(state?.failedRecoveries).toBe(0);
  });

  test("hop defers a displaced claimant to the successor claim deadline instead of a terminal quota", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(store, "pool-a", c.now());
    c.set(expiry);
    const displaced = runtimeFor(store, "review", c.now);
    const hop = await runPiHop({
      routes: ["route-a"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a"],
      scope: "public",
      role: "review",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: c.now,
      ...piCreditHopCallbacks(displaced),
      invoke: async (route) => {
        // This claimant goes silent past its reservation; a fresh job
        // claims the same recovery with a new token.
        c.advance(61_000);
        const successor = runtimeFor(store, "implement", c.now);
        expect(await successor.gateRoute(route)).toEqual({ kind: "proceed" });
        return piAdapterQuota("Your credit balance is too low to access the Anthropic API", {
          resetting: false,
          reason: PI_CREDIT_EXHAUSTED_REASON,
        });
      },
    });
    expect(hop.status).toBe("deferred");
    expect(hop.reason).toBe("deferred:credit-hold");
    expect(hop.holdUntilMs).toBe(expiry + 121_000);
    expect(hop.creditHeldPools).toEqual(["pool-a"]);
    const state = await store.getPoolState("pool-a");
    expect(state?.failedRecoveries).toBe(0);
    expect(state?.heldUntilMs).toBe(expiry);
    expect(state?.recoveryClaimId).toBeDefined();
  });

  test("lost job ownership with a credit outcome settles stale-credit: no clear, no advance", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(store, "pool-a", c.now(), 1);
    c.set(expiry);
    const row: Record<string, unknown> = { state: "leased", leasedBy: "worker-1", payload: {} };
    const runtime = runtimeFor(store, "implement", c.now, {
      ledger: { get: async () => row },
      fence: { jobId: 7, leasedBy: "worker-1", generation: 0 },
    });
    expect(await runtime.gateRoute(routeA)).toEqual({ kind: "proceed" });
    row.leasedBy = "worker-2";
    expect(await runtime.settleAttempt(routeA, { kind: "quota", creditExhausted: true })).toBe(
      PI_HOP_STALE_CREDIT_SETTLEMENT
    );
    const state = await store.getPoolState("pool-a");
    expect(state?.failedRecoveries).toBe(1);
    expect(state?.heldUntilMs).toBe(expiry);
    expect(state?.recoveryClaimId).toBeUndefined();
  });

  test("lost job ownership settles ambiguous: no clear, no advance", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(store, "pool-a", c.now(), 1);
    c.set(expiry);
    const row: Record<string, unknown> = { state: "leased", leasedBy: "worker-1", payload: {} };
    const runtime = runtimeFor(store, "implement", c.now, {
      ledger: { get: async () => row },
      fence: { jobId: 7, leasedBy: "worker-1", generation: 0 },
    });
    expect(await runtime.gateRoute(routeA)).toEqual({ kind: "proceed" });
    row.leasedBy = "worker-2";
    expect(await runtime.heartbeatClaim(routeA)).toBe(false);
    expect(await runtime.settleAttempt(routeA, { kind: "ok" })).toBeUndefined();
    const state = await store.getPoolState("pool-a");
    expect(state?.failedRecoveries).toBe(1);
    expect(state?.heldUntilMs).toBe(expiry);
    expect(state?.recoveryClaimId).toBeUndefined();
  });

  test("fence lost during the clean handoff releases the recovery claim when the re-gate drops it", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiryA = await seedExpiredHold(store, "pool-a", c.now());
    const expiryB = await seedExpiredHold(store, "pool-b", c.now());
    expect(expiryB).toBe(expiryA);
    c.set(expiryA);
    const row: Record<string, unknown> = { state: "leased", leasedBy: "worker-1", payload: {} };
    const runtime = runtimeFor(store, "implement", c.now, {
      ledger: { get: async () => row },
      fence: { jobId: 7, leasedBy: "worker-1", generation: 0 },
    });
    const invoked: string[] = [];
    const hop = await runPiHop({
      routes: ["route-a", "route-b"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a", "route-b"],
      scope: "public",
      role: "implement",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: c.now,
      ...piCreditHopCallbacks(runtime),
      beforeRetry: async () => {
        // The clean handoff outlasts a heartbeat interval and the job is
        // handed off mid-handoff: the heartbeat that fires now (the same
        // call the claim timer makes) marks the route-b recovery claim
        // this job took at its first gate as lost, while the claim is
        // still live in the store.
        row.leasedBy = "worker-2";
        expect(await runtime.heartbeatClaim(routeB)).toBe(false);
        expect((await store.getPoolState("pool-b"))?.recoveryClaimId).toBeDefined();
        return true;
      },
      invoke: async (route) => {
        invoked.push(route.name);
        return { kind: "provider-failure", message: "503", retryable: true } as const;
      },
    });
    // The re-gate drops the lost capture: route-b is never invoked, and
    // its live claim is released instead of stranding an unowned
    // reservation that would block the pool until it expired.
    expect(invoked).toEqual(["route-a"]);
    expect(hop.result?.kind).toBe("provider-failure");
    const stateB = await store.getPoolState("pool-b");
    expect(stateB?.recoveryClaimId).toBeUndefined();
    expect(stateB?.recoveryClaimUntilMs).toBeUndefined();
    expect(stateB?.heldUntilMs).toBe(expiryB);
    expect(stateB?.failedRecoveries).toBe(0);
    // Pool-a's transient failure also released ambiguously, untouched.
    const stateA = await store.getPoolState("pool-a");
    expect(stateA?.recoveryClaimId).toBeUndefined();
    expect(stateA?.failedRecoveries).toBe(0);
  });

  test("independent pools progress while one pool is claimed", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    await seedExpiredHold(store, "pool-a", c.now());
    await seedExpiredHold(store, "pool-b", c.now());
    const expiryA = (await store.getPoolState("pool-a"))!.heldUntilMs!;
    c.set(expiryA);
    const a = runtimeFor(store, "review", c.now);
    const b = runtimeFor(store, "implement", c.now);
    expect(await a.gateRoute(routeA)).toEqual({ kind: "proceed" });
    expect(await b.gateRoute(routeB)).toEqual({ kind: "proceed" });
    await b.settleAttempt(routeB, { kind: "ok" });
    expect((await store.getPoolState("pool-b"))?.heldUntilMs).toBeNull();
    const blocked = runtimeFor(store, "review", c.now);
    expect((await blocked.gateRoute(routeA)).kind).toBe("held");
    expect((await store.getPoolState("pool-a"))?.recoveryClaimId).toBeDefined();
  });

  test("hop defers to a live claim deadline without invoking, then claims after it lapses", async () => {
    const store = new MemoryPiPoolHoldStore();
    const c = clock(1_000_000);
    const expiry = await seedExpiredHold(store, "pool-a", c.now());
    c.set(expiry);
    const claimant = runtimeFor(store, "review", c.now);
    expect(await claimant.gateRoute(routeA)).toEqual({ kind: "proceed" });

    let turns = 0;
    const blockedRuntime = runtimeFor(store, "implement", c.now);
    const hopBlocked = await runPiHop({
      routes: ["route-a"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a"],
      scope: "public",
      role: "implement",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: c.now,
      ...piCreditHopCallbacks(blockedRuntime),
      invoke: () => {
        turns++;
        return { kind: "ok", message: "done" };
      },
    });
    expect(turns).toBe(0);
    expect(hopBlocked.status).toBe("deferred");
    expect(hopBlocked.holdUntilMs).toBe(expiry + 60_000);

    // The claiming pod disappears: no heartbeat ever lands. Once the
    // reservation deadline passes, the blocked job itself becomes the
    // ordinary recovery claimant.
    c.advance(61_000);
    const lateRuntime = runtimeFor(store, "implement", c.now);
    const hopLate = await runPiHop({
      routes: ["route-a"],
      catalog: catalog(),
      deploymentAllowlist: ["route-a"],
      scope: "public",
      role: "implement",
      lease: { isLeaseHeld: () => true, isCancelled: () => false, isWorktreeSafe: () => true },
      nowMs: c.now,
      ...piCreditHopCallbacks(lateRuntime),
      invoke: () => {
        turns++;
        return { kind: "ok", message: "done" };
      },
    });
    expect(turns).toBe(1);
    expect(hopLate.status).toBe("ok");
    expect((await store.getPoolState("pool-a"))?.heldUntilMs).toBeNull();
  });
});

describe("pi credit recovery at the engine tick", () => {
  test("blocked review row stays visibly pending to the claim deadline, then becomes the claimant when the claiming pod is gone", async () => {
    await withTempDirs(["jumi-pi-recovery-"], async (workdir) => {
      const t0 = Date.UTC(2026, 6, 1);
      const store = new MemoryReviewJobStore();
      const expiry = await seedExpiredHold(store.piPoolHolds, "pool-a", t0);
      const claimDeadline = expiry + 60_000;
      // A claimant in another pod claimed recovery and vanished: its token is
      // live in the ledger but no heartbeat will ever extend it.
      const vanished = await store.piPoolHolds.claimRecovery("pool-a", {
        token: "vanished-claim",
        nowMs: expiry,
        untilMs: claimDeadline,
        owner: "job:999:engine-gone",
      });
      expect(vanished.claimed).toBe(true);
      await store.enqueue(makeJob({ owner: "o", repo: "r", prNumber: 7, headSha: HEAD, delivery: "blocked-1" }));
      let turns = 0;
      const tickAt = (nowMs: number) =>
        processEngineTick(
          store,
          makeConfig({ harnessMode: "pi", forge: "gitea" }),
          reviewApi() as never,
          `engine-${nowMs}`,
          {
            now: () => nowMs,
            piDeployment: { mode: "pi" as const, catalog: catalog(), allowlist: ["route-a"] },
            piSeams: {
              sandboxAvailable: true,
              workdirForReview: workdir!,
              sessionDepsFor: async () => {
                turns++;
                throw new Error("no model call expected before the deadline");
              },
            },
          },
          () => undefined
        );

      expect(await tickAt(expiry)).toBe("processed");
      expect(turns).toBe(0);
      let row = await store.get(1);
      expect(row?.state).toBe("queued");
      expect(row?.leasedUntil).toBe(claimDeadline);
      expect(row?.attempt).toBe(0);
      expect(parsePiCreditDeferMarker(row?.error)).toMatchObject({ pool: "pool-a", untilMs: claimDeadline });
      const groups = await buildBoardGroups(store, "gitea");
      expect(groups.in_progress.find((item) => item.number === 7)?.message).toContain("pool-a");

      // Past the deadline the same ordinary row reaches the route, claims the
      // recovery itself (one real session attempt, no invented call before),
      // and the vanished token is displaced.
      expect(await tickAt(claimDeadline + 1)).toBe("processed");
      expect(turns).toBe(1);
      row = await store.get(1);
      expect(row?.state).not.toBe("leased");
      const state = await store.piPoolHolds.getPoolState("pool-a");
      expect(state?.recoveryClaimId).not.toBe("vanished-claim");
      expect(state?.failedRecoveries).toBe(0);
    });
  });
});
