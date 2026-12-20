/**
 * Single-claimant recovery gate for expired Pi funding-pool holds
 * (jumi#1413).
 *
 * Split from `pi_credit_flow.ts` for the file-size ratchet. The first
 * ordinary job reaching a route whose hold expired atomically claims the
 * pool's one recovery attempt; the claim follows the owner job's
 * lease/heartbeat and fence, and settles on the attempt's provider
 * outcome. No standalone probe or extra provider request exists here.
 */

import type { PiAttemptRole } from "./pi_attempt.ts";
import {
  PI_HOP_STALE_CREDIT_SETTLEMENT,
  type PiHopAttemptOutcome,
  type PiHopAttemptSettlement,
  type PiHopGateResult,
} from "./pi_hop_gate.ts";
import {
  inspectPiCreditFence,
  type PiCreditFence,
  PiCreditFenceError,
  PiPoolHoldLedgerError,
  type PiPoolHoldRecord,
  type PiPoolHoldState,
  type PiPoolHoldStore,
} from "./pi_pool_hold.ts";
import type { PiResolvedRoute } from "./pi_profiles.ts";

export interface PiCreditClaimGateDeps {
  store: PiPoolHoldStore;
  fence?: PiCreditFence;
  ledger?: { get(id: number): Promise<unknown> };
  now: () => number;
  role: PiAttemptRole;
  log: (message: string) => void;
  claimLeaseMs: number;
  claimOwner?: string;
  readState: (route: PiResolvedRoute) => Promise<PiPoolHoldState | undefined>;
  unavailableUntil: (state: PiPoolHoldState | undefined, nowMs: number) => number | undefined;
  logSkip: (route: PiResolvedRoute, untilMs: number) => void;
}

export interface PiCreditClaimGate {
  gateRoute(route: PiResolvedRoute): Promise<PiHopGateResult>;
  settleAttempt(route: PiResolvedRoute, outcome: PiHopAttemptOutcome): Promise<PiHopAttemptSettlement>;
  heartbeatClaim(route: PiResolvedRoute): Promise<boolean>;
  /** Worker verify-repair turns report credit from inside the invoke. */
  claimCredit(route: PiResolvedRoute): Promise<{ handled: true; untilMs: number | undefined } | { handled: false }>;
  /** Ordinary first-outage hold at the captured generation; undefined when fencing refused the write. */
  recordOrdinaryCredit(route: PiResolvedRoute, generation: number | undefined): Promise<PiPoolHoldRecord | undefined>;
  generationFor(pool: string): number | undefined;
}

interface RecoveryClaim {
  pool: string;
  token: string;
  generation: number;
  failedRecoveries: number;
  settled: boolean;
}

interface AttemptCapture {
  generation: number;
  claim?: RecoveryClaim;
  lost?: boolean;
  timer?: ReturnType<typeof setInterval>;
}

export function createPiCreditClaimGate(deps: PiCreditClaimGateDeps): PiCreditClaimGate {
  const { store, fence, ledger, now, role, log, claimLeaseMs, claimOwner } = deps;
  const { readState, unavailableUntil, logSkip } = deps;
  const attempts = new Map<string, AttemptCapture>();

  const stopTimer = (capture: AttemptCapture) => {
    if (capture.timer) {
      clearInterval(capture.timer);
      capture.timer = undefined;
    }
  };

  const heartbeatCapture = async (capture: AttemptCapture): Promise<boolean> => {
    const claim = capture.claim;
    if (!claim || claim.settled || capture.lost) return false;
    const fenceStatus = await inspectPiCreditFence(ledger, fence);
    if (fenceStatus !== "ok") {
      stopTimer(capture);
      capture.lost = true;
      return false;
    }
    let ok: boolean;
    try {
      ok = await store.heartbeatRecovery(claim.pool, claim.token, now(), now() + claimLeaseMs);
    } catch {
      throw new PiPoolHoldLedgerError(`pi pool recovery heartbeat failed for funding pool ${claim.pool}`);
    }
    if (!ok) {
      stopTimer(capture);
      capture.lost = true;
      return false;
    }
    return true;
  };

  const startTimer = (capture: AttemptCapture) => {
    const intervalMs = Math.min(30_000, Math.max(250, Math.floor(claimLeaseMs / 3)));
    const timer = setInterval(() => {
      void heartbeatCapture(capture).catch(() => undefined);
    }, intervalMs);
    (timer as { unref?: () => void }).unref?.();
    capture.timer = timer;
  };

  const failClaim = async (route: PiResolvedRoute, claim: RecoveryClaim): Promise<number | undefined> => {
    let recorded: PiPoolHoldRecord | undefined;
    try {
      recorded = await store.settleRecoveryFailure(claim.pool, claim.token, claim.generation, now());
    } catch {
      throw new PiPoolHoldLedgerError(`pi pool recovery settlement failed for funding pool ${claim.pool}`);
    }
    if (!recorded) {
      log(`[diag] pi credit-recovery stale role=${role} route=${route.name} pool=${claim.pool} reason=displaced`);
      return undefined;
    }
    log(
      `[diag] pi credit-recovery failed role=${role} route=${route.name} pool=${claim.pool} streak=${recorded.failedRecoveries} next=${new Date(recorded.untilMs).toISOString()}`
    );
    return recorded.untilMs;
  };

  /**
   * Settlement for a credit outcome fencing refused to record (stale pool
   * generation, displaced/expired claim, or lost claim fence): defer to
   * the pool's live hold/claim deadline when one exists, else report the
   * stale-credit settlement so the hop rechecks immediately instead of
   * falling through to the role-wide quota wait. This attempt never
   * records a hold of its own here.
   */
  const staleCreditSettlement = async (
    route: PiResolvedRoute,
    reason: string
  ): Promise<number | typeof PI_HOP_STALE_CREDIT_SETTLEMENT> => {
    const state = await readState(route);
    const untilMs = unavailableUntil(state, now());
    if (untilMs !== undefined) {
      log(
        `[diag] pi credit-recovery stale role=${role} route=${route.name} pool=${route.fundingPool} reason=${reason} next=${new Date(untilMs).toISOString()}`
      );
      return untilMs;
    }
    log(
      `[diag] pi credit-recovery stale role=${role} route=${route.name} pool=${route.fundingPool} reason=${reason} recheck=immediate`
    );
    return PI_HOP_STALE_CREDIT_SETTLEMENT;
  };

  const recordOrdinaryCredit = async (
    route: PiResolvedRoute,
    generation: number | undefined
  ): Promise<PiPoolHoldRecord | undefined> => {
    const pool = route.fundingPool;
    let recorded: PiPoolHoldRecord | undefined;
    try {
      recorded = await store.recordInitialHold(pool, now(), generation);
    } catch {
      throw new PiPoolHoldLedgerError(`pi pool hold write failed for funding pool ${pool}`);
    }
    if (!recorded) return undefined;
    log(
      `[diag] pi credit-hold role=${role} route=${route.name} pool=${recorded.pool} streak=${recorded.failedRecoveries} next=${new Date(recorded.untilMs).toISOString()}`
    );
    return recorded;
  };

  const releaseClaim = async (route: PiResolvedRoute, claim: RecoveryClaim, reason: string): Promise<void> => {
    try {
      await store.releaseRecovery(claim.pool, claim.token);
    } catch {
      throw new PiPoolHoldLedgerError(`pi pool recovery release failed for funding pool ${claim.pool}`);
    }
    log(`[diag] pi credit-recovery released role=${role} route=${route.name} pool=${claim.pool} reason=${reason}`);
  };

  let claimCounter = 0;
  const newClaimToken = (): string => {
    try {
      const id = globalThis.crypto?.randomUUID?.();
      if (id) return id;
    } catch {}
    claimCounter += 1;
    return `pi-claim-${Date.now().toString(36)}-${claimCounter.toString(36)}-${Math.floor(Math.random() * 2 ** 32).toString(36)}`;
  };

  const gateRoute = async (route: PiResolvedRoute): Promise<PiHopGateResult> => {
    const pool = route.fundingPool;
    const existing = attempts.get(pool);
    if (existing?.claim && !existing.claim.settled && !existing.lost) return { kind: "proceed" };
    // A lost claim races the winner's settlement. Re-read and re-decide a
    // bounded number of times rather than inventing a deadline: cleared
    // (or absent) proceeds, an active hold or live claim holds at that
    // real deadline, and an expired hold with no live claim (the winner
    // released ambiguously or its reservation lapsed) retries the claim.
    for (let claimAttempt = 0; claimAttempt < 3; claimAttempt++) {
      const state = await readState(route);
      if (!state) {
        attempts.set(pool, { generation: 0 });
        return { kind: "proceed" };
      }
      const nowMs = now();
      const heldUntil = unavailableUntil(state, nowMs);
      if (heldUntil !== undefined) {
        // This job's own claim can be the live claim behind the hold:
        // its heartbeat fence went stale (cancelled, lease handed off)
        // during a long retry handoff and marked the capture lost, but
        // the reservation is still live in the store. Dropping the
        // capture without releasing that token would strand an unowned
        // live claim blocking the pool until the reservation expires,
        // because no model call follows on this path to settle it.
        // Release it (a displaced token is a no-op) before overwriting.
        if (existing?.claim && !existing.claim.settled && state.recoveryClaimId === existing.claim.token) {
          stopTimer(existing);
          await releaseClaim(route, existing.claim, "ownership-lost");
          existing.claim.settled = true;
        }
        attempts.set(pool, { generation: state.generation });
        logSkip(route, heldUntil);
        return { kind: "held", untilMs: heldUntil };
      }
      if (state.heldUntilMs === null) {
        attempts.set(pool, { generation: state.generation });
        return { kind: "proceed" };
      }
      // Expired hold with no live claim: exactly one ordinary job may try
      // the pool now. The claim is acquired here, at the route, never as
      // a standalone probe.
      const token = newClaimToken();
      const untilMs = nowMs + claimLeaseMs;
      let result: Awaited<ReturnType<typeof store.claimRecovery>>;
      try {
        result = await store.claimRecovery(pool, {
          token,
          nowMs: nowMs,
          untilMs,
          ...(claimOwner ? { owner: claimOwner } : {}),
        });
      } catch {
        throw new PiPoolHoldLedgerError(`pi pool recovery claim failed for funding pool ${pool}`);
      }
      if (result.claimed && result.state) {
        const claim: RecoveryClaim = {
          pool,
          token,
          generation: result.state.generation,
          failedRecoveries: result.state.failedRecoveries,
          settled: false,
        };
        const capture: AttemptCapture = { generation: result.state.generation, claim };
        attempts.set(pool, capture);
        startTimer(capture);
        log(
          `[diag] pi credit-recovery claimed role=${role} route=${route.name} pool=${pool} streak=${claim.failedRecoveries} deadline=${new Date(untilMs).toISOString()}`
        );
        return { kind: "proceed" };
      }
      // Lost the claim: loop to re-read the fresh state and re-decide.
    }
    // Retries exhausted under churn: no live claim and no real deadline
    // exist to defer to, and proceeding unclaimed would break the
    // single-claimant rule, so fail closed for the ordinary retry path.
    throw new PiPoolHoldLedgerError(`pi pool recovery claim repeatedly lost for funding pool ${pool}`);
  };

  const settleAttempt = async (
    route: PiResolvedRoute,
    outcome: PiHopAttemptOutcome
  ): Promise<PiHopAttemptSettlement> => {
    const pool = route.fundingPool;
    const capture = attempts.get(pool);
    if (!capture) return undefined;
    const claim = capture.claim;
    if (claim && claim.settled) {
      attempts.delete(pool);
      // Settled inside the invoke (verify-repair credit via `claimCredit`):
      // a final credit outcome still defers to the live pool deadline (or
      // an immediate recheck when fencing refused that settlement), never
      // to the role quota wait. A non-credit final outcome stands as is.
      if (outcome.creditExhausted) return staleCreditSettlement(route, "already-settled");
      return undefined;
    }
    if (claim) {
      stopTimer(capture);
      attempts.delete(pool);
      const fenceStatus = await inspectPiCreditFence(ledger, fence);
      claim.settled = true;
      if (fenceStatus !== "ok") {
        await releaseClaim(route, claim, "ownership-lost");
        if (outcome.creditExhausted) return staleCreditSettlement(route, "ownership-lost");
        return undefined;
      }
      if (outcome.creditExhausted) {
        const recordedUntil = await failClaim(route, claim);
        return recordedUntil !== undefined ? recordedUntil : staleCreditSettlement(route, "displaced");
      }
      // A completed model response clears the streak even when the harness
      // check after it failed the job (no verdict / no changes): that
      // outcome arrives as a benign-stop provider-failure flagged
      // `providerCompleted`, not as `ok` (jumi#1413). Credit exhaustion on
      // any turn of this attempt already won above.
      if (outcome.kind === "ok" || outcome.providerCompleted) {
        let cleared: PiPoolHoldState | undefined;
        try {
          cleared = await store.settleRecoverySuccess(pool, claim.token, claim.generation, now());
        } catch {
          throw new PiPoolHoldLedgerError(`pi pool recovery settlement failed for funding pool ${pool}`);
        }
        if (!cleared) {
          log(`[diag] pi credit-recovery stale role=${role} route=${route.name} pool=${pool} reason=displaced`);
          return undefined;
        }
        log(`[diag] pi credit-recovery cleared role=${role} route=${route.name} pool=${pool} streak=0`);
        return undefined;
      }
      await releaseClaim(route, claim, "ambiguous");
      return undefined;
    }
    attempts.delete(pool);
    if (!outcome.creditExhausted) return undefined;
    const fenceStatus = await inspectPiCreditFence(ledger, fence);
    if (fenceStatus !== "ok") throw new PiCreditFenceError(fenceStatus);
    const recorded = await recordOrdinaryCredit(route, capture.generation);
    if (!recorded) return staleCreditSettlement(route, "stale-generation");
    return recorded.untilMs;
  };

  return {
    gateRoute,
    settleAttempt,
    async heartbeatClaim(route) {
      const capture = attempts.get(route.fundingPool);
      if (!capture?.claim) return false;
      return heartbeatCapture(capture);
    },
    async claimCredit(route) {
      const capture = attempts.get(route.fundingPool);
      if (!capture?.claim || capture.claim.settled) return { handled: false };
      stopTimer(capture);
      capture.claim.settled = true;
      const untilMs = await failClaim(route, capture.claim);
      return { handled: true, untilMs };
    },
    generationFor(pool) {
      return attempts.get(pool)?.generation;
    },
    recordOrdinaryCredit,
  };
}
