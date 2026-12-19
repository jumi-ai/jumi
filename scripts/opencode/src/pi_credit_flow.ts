/**
 * Pi credit-hold job runtime and tick settlement (jumi#1412, recovery
 * backoff jumi#1413).
 *
 * Keeps pool-hold policy out of `pi_jobs.ts`, `server.ts`, and `worker.ts`
 * for the file-size ratchet. The runtime checks the already-selected,
 * bounded route chain against the shared ledger, records a hold at the
 * attempt boundary, and turns an all-held admitted chain into a same-row
 * deferral. After a hold expires, the first ordinary job reaching the
 * route atomically claims the one recovery attempt for that pool; the
 * claim follows the owner job's lease via fenced heartbeats and settles on
 * the attempt's provider outcome (completed response clears the streak,
 * confirmed credit exhaustion advances it, anything else releases it).
 * The settlement helper handles deferrals in engine and worker ticks
 * without a role quota/infra gate, exhausted-quota latch, synthetic
 * attempt stamp, result save, or partial publication.
 */

import type { PiAttemptRole, PiAttemptStamp } from "./pi_attempt.ts";
import { createPiCreditClaimGate } from "./pi_credit_claim.ts";
import type { PiHopAttemptOutcome, PiHopAttemptSettlement, PiHopGateResult } from "./pi_hop.ts";
import {
  carriedPiRetryMarker,
  encodePiCreditDeferMarker,
  encodePiCreditHandoffRetryMarker,
  inspectPiCreditFence,
  PI_CREDIT_RECOVERY_CLAIM_DEFAULT_MS,
  PiCreditDeferError,
  type PiCreditFence,
  PiCreditFenceError,
  PiPoolHoldLedgerError,
  type PiPoolHoldRecord,
  type PiPoolHoldState,
  type PiPoolHoldStore,
} from "./pi_pool_hold.ts";
import { checkPiHandoff, type PiDataScope, type PiProfileCatalog, type PiResolvedRoute } from "./pi_profiles.ts";

export interface PiCreditJobHooks {
  /** Ledger-backed pool holds. Absent keeps the pre-hold behavior. */
  poolHolds?: PiPoolHoldStore;
  /** Ledger read for fencing ownership/generation/cancellation. */
  ledger?: { get(id: number): Promise<unknown> };
  fence?: PiCreditFence;
  /** Owner job lease duration; mirrored as the recovery reservation window. */
  leaseMs?: number;
}

interface PiCreditAdmittedRoutes {
  admitted: PiResolvedRoute[];
  healthy: PiResolvedRoute[];
  held: Array<{ route: PiResolvedRoute; hold: PiPoolHoldRecord }>;
}

export interface PiCreditRuntime {
  readonly enabled: boolean;
  readonly fence?: PiCreditFence;
  checkAdmittedRoutes(input: {
    names: readonly string[];
    catalog: PiProfileCatalog;
    deploymentAllowlist: readonly string[];
    repoAllowed?: readonly string[];
    scope?: PiDataScope;
  }): Promise<PiCreditAdmittedRoutes>;
  holdUntil(route: PiResolvedRoute): Promise<number | undefined>;
  /** Recovery gate: atomically claims an expired pool's one attempt. */
  gateRoute(route: PiResolvedRoute): Promise<PiHopGateResult>;
  /** Settle one gated attempt on its provider outcome (live hold deadline, stale-credit settlement, or none). */
  settleAttempt(route: PiResolvedRoute, outcome: PiHopAttemptOutcome): Promise<PiHopAttemptSettlement>;
  /** Extend the live recovery claim for a route, when this job holds one. */
  heartbeatClaim(route: PiResolvedRoute): Promise<boolean>;
  recordCredit(route: PiResolvedRoute): Promise<number | undefined>;
  deferError(input: {
    attempted: boolean;
    piAttempt?: PiAttemptStamp;
    pool: string;
    pools?: readonly string[];
    untilMs: number;
  }): PiCreditDeferError;
  freshCheckoutError(input: { pool: string; piAttempt?: PiAttemptStamp }): PiCreditDeferError;
  deferredErrorFromHop(hop: {
    creditHeldPools?: readonly string[];
    holdUntilMs?: number;
    attempts: readonly unknown[];
    stamp?: PiAttemptStamp;
  }): PiCreditDeferError;
}

function createPiCreditRuntime(opts: {
  hooks?: PiCreditJobHooks;
  role: PiAttemptRole;
  log: (message: string) => void;
  nowMs: () => number;
  prevError?: string | null;
}): PiCreditRuntime {
  const store = opts.hooks?.poolHolds;
  const fence = opts.hooks?.fence;
  const ledger = opts.hooks?.ledger;
  const now = () => {
    try {
      return opts.nowMs();
    } catch {
      return Date.now();
    }
  };
  const role = opts.role;
  const log = opts.log;
  const carried = () => carriedPiRetryMarker(opts.prevError ?? null);
  const generation = fence?.generation;

  const claimLeaseMs = (() => {
    const raw = opts.hooks?.leaseMs;
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0
      ? Math.trunc(raw)
      : PI_CREDIT_RECOVERY_CLAIM_DEFAULT_MS;
  })();
  const claimOwner = fence ? `job:${fence.jobId}:${fence.leasedBy}` : undefined;

  const readState = async (route: PiResolvedRoute): Promise<PiPoolHoldState | undefined> => {
    if (!store) return undefined;
    try {
      return await store.getPoolState(route.fundingPool);
    } catch {
      throw new PiPoolHoldLedgerError(`pi pool hold lookup failed for funding pool ${route.fundingPool}`);
    }
  };

  const recordFromState = (state: PiPoolHoldState, untilMs: number): PiPoolHoldRecord => {
    const record: PiPoolHoldRecord = {
      pool: state.pool,
      untilMs,
      firstRejectedAtMs: state.firstRejectedAtMs,
      failedRecoveries: state.failedRecoveries,
      generation: state.generation,
    };
    if (state.recoveryClaimId !== undefined) record.recoveryClaimId = state.recoveryClaimId;
    if (state.recoveryClaimUntilMs !== undefined) record.recoveryClaimUntilMs = state.recoveryClaimUntilMs;
    return record;
  };

  /** Deadline at which this pool next becomes available, when it is unavailable now. */
  const unavailableUntil = (state: PiPoolHoldState | undefined, nowMs: number): number | undefined => {
    if (!state) return undefined;
    if (state.heldUntilMs !== null && state.heldUntilMs > nowMs) return state.heldUntilMs;
    if (
      state.heldUntilMs !== null &&
      state.recoveryClaimId !== undefined &&
      state.recoveryClaimUntilMs !== undefined &&
      state.recoveryClaimUntilMs > nowMs
    ) {
      return state.recoveryClaimUntilMs;
    }
    return undefined;
  };

  const readHold = async (route: PiResolvedRoute): Promise<PiPoolHoldRecord | undefined> => {
    const state = await readState(route);
    if (!state) return undefined;
    const untilMs = unavailableUntil(state, now());
    return untilMs !== undefined ? recordFromState(state, untilMs) : undefined;
  };

  const logSkip = (route: PiResolvedRoute, untilMs: number) => {
    log(
      `[diag] pi credit-hold skip role=${role} route=${route.name} pool=${route.fundingPool} next=${new Date(untilMs).toISOString()}`
    );
  };

  const claimGate = store
    ? createPiCreditClaimGate({
        store,
        fence,
        ledger,
        now,
        role,
        log,
        claimLeaseMs,
        claimOwner,
        readState,
        unavailableUntil,
        logSkip,
      })
    : undefined;

  const runtime: PiCreditRuntime = {
    enabled: Boolean(store),
    ...(fence ? { fence } : {}),
    async checkAdmittedRoutes(input) {
      const result: PiCreditAdmittedRoutes = { admitted: [], healthy: [], held: [] };
      if (!store) return result;
      for (const name of input.names) {
        let route: PiResolvedRoute;
        try {
          route = checkPiHandoff(name, input.catalog, input.deploymentAllowlist, {
            ...(input.repoAllowed !== undefined ? { repoAllowed: input.repoAllowed } : {}),
            ...(input.scope !== undefined ? { scope: input.scope } : {}),
          });
        } catch {
          // Not admitted: the existing denial path owns it, never a hold deferral.
          continue;
        }
        result.admitted.push(route);
        const hold = await readHold(route);
        if (hold) {
          result.held.push({ route, hold });
          logSkip(route, hold.untilMs);
        } else {
          result.healthy.push(route);
        }
      }
      if (result.admitted.length > 0 && result.healthy.length === 0) {
        const earliest = [...result.held].sort(
          (a, b) => a.hold.untilMs - b.hold.untilMs || (a.route.name < b.route.name ? -1 : 1)
        )[0]!;
        const pools = [...new Set(result.held.map((entry) => entry.route.fundingPool))];
        throw runtime.deferError({
          attempted: false,
          pool: earliest.route.fundingPool,
          pools,
          untilMs: earliest.hold.untilMs,
        });
      }
      return result;
    },
    async holdUntil(route) {
      if (!store) return undefined;
      const hold = await readHold(route);
      if (!hold) return undefined;
      logSkip(route, hold.untilMs);
      return hold.untilMs;
    },
    async gateRoute(route) {
      return claimGate ? claimGate.gateRoute(route) : { kind: "proceed" as const };
    },
    async settleAttempt(route, outcome) {
      return claimGate?.settleAttempt(route, outcome);
    },
    async heartbeatClaim(route) {
      return claimGate ? claimGate.heartbeatClaim(route) : false;
    },
    async recordCredit(route) {
      if (!store) return undefined;
      const fenceStatus = await inspectPiCreditFence(ledger, fence);
      if (fenceStatus !== "ok") throw new PiCreditFenceError(fenceStatus);
      const pool = route.fundingPool;
      // Worker verify-repair turns report confirmed credit exhaustion from
      // inside the invoke, before the hop sees the (ok) adapter result. For
      // a recovery claimant that settles the attempt as a failed recovery
      // now; the hop's later outcome call then no-ops on the settled claim.
      const claimed = await claimGate?.claimCredit(route);
      if (claimed?.handled) return claimed.untilMs;
      let recorded: PiPoolHoldRecord | undefined;
      try {
        recorded = await store.recordInitialHold(pool, now(), claimGate?.generationFor(pool));
      } catch {
        throw new PiPoolHoldLedgerError(`pi pool hold write failed for funding pool ${pool}`);
      }
      if (!recorded) {
        log(`[diag] pi credit-recovery stale role=${role} route=${route.name} pool=${pool} reason=stale-generation`);
        return undefined;
      }
      log(
        `[diag] pi credit-hold role=${role} route=${route.name} pool=${recorded.pool} streak=${recorded.failedRecoveries} next=${new Date(recorded.untilMs).toISOString()}`
      );
      return recorded.untilMs;
    },
    deferError(input) {
      const carriedMarker = carried();
      const marker = encodePiCreditDeferMarker({
        untilMs: input.untilMs,
        pool: input.pool,
        ...(carriedMarker ? { carriedMarker } : {}),
      });
      const pools = input.pools && input.pools.length > 0 ? [...input.pools] : [input.pool];
      log(
        `[diag] pi credit-defer role=${role} pool=${input.pool} pools=${pools.join(",")} next=${new Date(input.untilMs).toISOString()} attempted=${input.attempted ? 1 : 0}`
      );
      return new PiCreditDeferError({
        kind: "hold",
        untilMs: input.untilMs,
        pool: input.pool,
        pools,
        marker,
        attempted: input.attempted,
        ...(input.piAttempt ? { piAttempt: input.piAttempt } : {}),
        ...(generation !== undefined ? { generation } : {}),
      });
    },
    freshCheckoutError(input) {
      const carriedMarker = carried();
      const marker = encodePiCreditHandoffRetryMarker({
        pool: input.pool,
        ...(carriedMarker ? { carriedMarker } : {}),
      });
      log(`[diag] pi credit-handoff-retry role=${role} pool=${input.pool}`);
      return new PiCreditDeferError({
        kind: "fresh-checkout",
        pool: input.pool,
        marker,
        attempted: input.piAttempt !== undefined,
        ...(input.piAttempt ? { piAttempt: input.piAttempt } : {}),
        ...(generation !== undefined ? { generation } : {}),
      });
    },
    deferredErrorFromHop(hop) {
      const pools = hop.creditHeldPools && hop.creditHeldPools.length > 0 ? [...hop.creditHeldPools] : ["unknown"];
      const untilMs = hop.holdUntilMs ?? now();
      const attempted = hop.attempts.length > 0;
      return runtime.deferError({
        attempted,
        ...(attempted && hop.stamp ? { piAttempt: hop.stamp } : {}),
        pool: pools[0]!,
        pools,
        untilMs,
      });
    },
  };
  return runtime;
}

export function piCreditRuntimeForJob(
  hooks: PiCreditJobHooks | undefined,
  role: PiAttemptRole,
  log: (message: string) => void,
  nowMs: () => number,
  prevError?: string | null
): PiCreditRuntime {
  return createPiCreditRuntime({ hooks, role, log, nowMs, prevError });
}

export async function precheckPiCreditRoutes(
  runtime: PiCreditRuntime,
  names: readonly string[],
  deployment: { catalog: PiProfileCatalog; allowlist: readonly string[] },
  repoAllowed?: readonly string[],
  scope?: PiDataScope
): Promise<void> {
  if (!runtime.enabled) return;
  await runtime.checkAdmittedRoutes({
    names,
    catalog: deployment.catalog,
    deploymentAllowlist: deployment.allowlist,
    ...(repoAllowed !== undefined ? { repoAllowed } : {}),
    ...(scope !== undefined ? { scope } : {}),
  });
}

export function piCreditHopCallbacks(runtime: PiCreditRuntime): {
  gateRoute?: (route: PiResolvedRoute) => Promise<PiHopGateResult>;
  onAttemptOutcome?: (route: PiResolvedRoute, outcome: PiHopAttemptOutcome) => Promise<PiHopAttemptSettlement>;
} {
  if (!runtime.enabled) return {};
  return {
    gateRoute: (route) => runtime.gateRoute(route),
    onAttemptOutcome: (route, outcome) => runtime.settleAttempt(route, outcome),
  };
}

export { settlePiCreditFailure } from "./pi_credit_settle.ts";
