/**
 * Bounded Pi hop across two scripted routes (jumi#939).
 *
 * The driver tries at most two named routes in order, re-evaluating privacy
 * (`checkPiHandoff`), funding (allowlist plus repo narrowing), lease,
 * cancellation, and worktree state before each attempt. A quota-exhausted
 * or credit-held pool is never retried through an alias. Authentication
 * stays distinct from quota, and only a stated reset is recorded (never
 * guessed). Fresh provider session per attempt; a Pi failure never starts a
 * legacy process.
 */

import { buildPiAttemptStamp, type PiAttemptRole, type PiAttemptStamp } from "./pi_attempt.ts";
import { isPiGitCredentialFailure } from "./pi_git_credentials.ts";
import { hopCreditDeferral, hopTerminalResult, isPiHopPropagatedError } from "./pi_hop_continue.ts";
import {
  type PiHopAttemptOutcome,
  type PiHopAttemptSettlement,
  type PiHopGateResult,
  piHopGateForRoute,
  piHopSessionId,
  piHopSettleOutcome,
  resolvePiHopResetAtMs,
} from "./pi_hop_gate.ts";

export type { PiHopAttemptOutcome, PiHopAttemptSettlement, PiHopGateResult } from "./pi_hop_gate.ts";
export { resolvePiHopResetAtMs } from "./pi_hop_gate.ts";

import {
  checkPiHandoff,
  PI_CREDIT_EXHAUSTED_REASON,
  type PiAdapterKind,
  type PiAdapterResult,
  type PiDataScope,
  type PiProfileCatalog,
  type PiResolvedRoute,
} from "./pi_profiles.ts";

/** Maximum routes per hop. Bounded: never more than two scripted routes. */
export const PI_HOP_MAX_ROUTES = 2 as const;

export interface PiHopLease {
  /** True while this process still holds the ledger lease. */
  isLeaseHeld: () => boolean | Promise<boolean>;
  /** True when the router cancelled the job (stop, never hop). */
  isCancelled: () => boolean | Promise<boolean>;
  /** True when the destination worktree is safe to run in. */
  isWorktreeSafe: () => boolean | Promise<boolean>;
}

export interface PiHopRequest {
  /** One or two named routes in attempt order. */
  routes: readonly [string] | readonly [string, string];
  catalog: PiProfileCatalog;
  deploymentAllowlist: readonly string[];
  repoAllowed?: readonly string[];
  scope?: PiDataScope;
  role: PiAttemptRole | string;
  lease: PiHopLease;
  /**
   * One inference call against the resolved route. Receives a fresh
   * `sessionId` per attempt; implementations must start a new provider
   * session with it and must not replay previous opaque tool ids.
   */
  invoke: (
    route: PiResolvedRoute,
    ctx: { sessionId: string; attemptIndex: number }
  ) => Promise<PiAdapterResult> | PiAdapterResult;
  /** Last admission check before a route attempt starts a model run. A throw aborts the hop without counting an attempt. */
  admitAttempt?: (route: PiResolvedRoute, ctx: { attemptIndex: number }) => void | Promise<void>;
  /**
   * Optional pre-attempt clean-handoff hook for a later route in the same
   * worktree. Returning false stops the hop at the previous route's result
   * so the caller can retry on a fresh checkout instead.
   */
  beforeRetry?: (ctx: {
    attemptIndex: number;
    previous: { route: PiResolvedRoute; result: PiAdapterResult; stamp: PiAttemptStamp };
  }) => boolean | Promise<boolean>;
  holdUntilMs?: (route: PiResolvedRoute) => number | undefined | Promise<number | undefined>;
  /** Recovery-aware gate (jumi#1413); replaces `holdUntilMs` when present. */
  gateRoute?: (route: PiResolvedRoute) => PiHopGateResult | Promise<PiHopGateResult>;
  /** Settle one attempt's provider outcome (jumi#1413); replaces `onCreditRejected`. */
  onAttemptOutcome?: (
    route: PiResolvedRoute,
    outcome: PiHopAttemptOutcome
  ) => PiHopAttemptSettlement | Promise<PiHopAttemptSettlement>;
  onCreditRejected?: (
    route: PiResolvedRoute,
    result: PiAdapterResult
  ) => number | undefined | Promise<number | undefined>;
  /** Clock for `retryAfterMs` resolution. Defaults to `Date.now`. */
  nowMs?: () => number;
  /** Fresh session ids. Defaults to `crypto.randomUUID` with a fallback. */
  newSessionId?: () => string;
}

export interface PiHopAttempt {
  route: string;
  sessionId: string;
  stamp: PiAttemptStamp;
  kind: PiAdapterKind;
}

export type PiHopStatus = "ok" | "refused" | "failed" | "deferred";

export interface PiHopResult {
  status: PiHopStatus;
  /** The route that produced the terminal result, when any ran. */
  route?: PiResolvedRoute;
  /** The terminal adapter result, when any ran. */
  result?: PiAdapterResult;
  /** Stamp for the terminal attempt, when any ran. */
  stamp?: PiAttemptStamp;
  /** Stamps for every attempt that ran (contributor stamps accumulate here). */
  attempts: PiHopAttempt[];
  /** Only a reset the provider actually stated (never guessed). */
  quotaResetAtMs?: number;
  /** Machine-readable refusal/failure reason (never provider content). */
  reason?: string;
  /** Funding pools exhausted by quota on this hop (aliases share one pool). */
  exhaustedPools: string[];
  creditHeldPools?: string[];
  holdUntilMs?: number;
}

function isAllowedOutcomeForHop(kind: PiAdapterKind, retryable: boolean | undefined): boolean {
  // Hop on capacity/transport problems a different pool could fix, and on
  // provider safety/policy refusals (about this prompt, not the pool).
  // Auth, denial, cancellation, and terminal stamps never hop.
  if (kind === "quota") return true;
  if (kind === "policy") return true;
  if (kind === "provider-failure") return retryable === true;
  return false;
}

/**
 * Drive the bounded hop. All destination checks run before every attempt,
 * including the second: privacy, funding, lease, cancellation, and worktree
 * are re-evaluated at the destination, never cached from selection time.
 */
export async function runPiHop(request: PiHopRequest): Promise<PiHopResult> {
  const names = [...request.routes];
  if (names.length < 1 || names.length > PI_HOP_MAX_ROUTES) {
    throw new Error(`pi hop needs 1-${PI_HOP_MAX_ROUTES} routes, got ${names.length}`);
  }
  const nowMs = request.nowMs ?? Date.now;
  const attempts: PiHopAttempt[] = [];
  const exhaustedPools = new Set<string>();
  const admittedRoutes: PiResolvedRoute[] = [];
  const creditHeldUntil = new Map<string, number>();
  let statedQuotaResetAtMs: number | undefined;
  let continuing: { route: PiResolvedRoute; result: PiAdapterResult; stamp: PiAttemptStamp } | undefined;
  const role = String(request.role ?? "").trim();
  const deferral = () =>
    hopCreditDeferral({
      admittedRoutes,
      creditHeldUntil,
      attempts,
      exhaustedPools,
      ...(continuing ? { continuing } : {}),
      ...(statedQuotaResetAtMs !== undefined ? { statedQuotaResetAtMs } : {}),
    });
  const gateForRoute = (route: PiResolvedRoute): Promise<PiHopGateResult> =>
    piHopGateForRoute({ gateRoute: request.gateRoute, holdUntilMs: request.holdUntilMs, route, nowMs });
  const settleOutcome = (
    route: PiResolvedRoute,
    result: PiAdapterResult | undefined,
    kind: PiAdapterKind,
    creditExhausted: boolean,
    opts?: { swallow?: boolean }
  ): Promise<void> =>
    piHopSettleOutcome(
      {
        onAttemptOutcome: request.onAttemptOutcome,
        onCreditRejected: request.onCreditRejected,
        creditHeldUntil,
        nowMs,
      },
      route,
      result,
      kind,
      creditExhausted,
      opts
    );

  for (let index = 0; index < names.length; index++) {
    const name = (names[index] as string).trim();
    if (!name) {
      return {
        status: "refused",
        attempts,
        exhaustedPools: [...exhaustedPools],
        reason: "refused:empty-route",
      };
    }
    // Destination re-evaluation: privacy + funding through the handoff
    // check (repo narrowing applies at the destination, never widens).
    let route: PiResolvedRoute;
    try {
      route = checkPiHandoff(name, request.catalog, request.deploymentAllowlist, {
        ...(request.repoAllowed !== undefined ? { repoAllowed: request.repoAllowed } : {}),
        ...(request.scope !== undefined ? { scope: request.scope } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // A denied destination is skipped, not retried: the next scripted
      // route gets its own handoff check (for example a non-contributor
      // route can still serve a private scope the contributor route
      // refused). When nothing remains the hop is refused.
      if (index + 1 < names.length) continue;
      const deferredAtHandoff = deferral();
      if (deferredAtHandoff) return deferredAtHandoff;
      if (continuing) return hopTerminalResult({ ...continuing, attempts, exhaustedPools, statedQuotaResetAtMs });
      return {
        status: "refused",
        attempts,
        exhaustedPools: [...exhaustedPools],
        reason: `refused:handoff:${message.slice(0, 160)}`,
      };
    }
    admittedRoutes.push(route);
    // An exhausted pool is never retried through an alias: same
    // `fundingPool` means the same quota bucket even when the profile,
    // credential ref, or effort differ.
    if (exhaustedPools.has(route.fundingPool)) {
      if (index + 1 < names.length) continue;
      const deferredAtAlias = deferral();
      if (deferredAtAlias) return deferredAtAlias;
      const keepClaudeLimit =
        continuing?.result.claudeSubscriptionLimit !== undefined
          ? { route: continuing.route, result: continuing.result, stamp: continuing.stamp }
          : {};
      return {
        status: "failed",
        ...keepClaudeLimit,
        attempts,
        exhaustedPools: [...exhaustedPools],
        ...(statedQuotaResetAtMs !== undefined ? { quotaResetAtMs: statedQuotaResetAtMs } : {}),
        reason: `failed:pool-exhausted:${route.fundingPool.slice(0, 80)}`,
      };
    }
    // Destination state: lease, cancellation, and worktree are re-checked
    // before every invoke. Any failure refuses the hop without inference.
    try {
      if (await request.lease.isCancelled()) {
        return {
          status: "refused",
          attempts,
          exhaustedPools: [...exhaustedPools],
          reason: "refused:cancelled",
        };
      }
      if (!(await request.lease.isLeaseHeld())) {
        return {
          status: "refused",
          attempts,
          exhaustedPools: [...exhaustedPools],
          reason: "refused:lease-lost",
        };
      }
      if (!(await request.lease.isWorktreeSafe())) {
        if (continuing?.result.claudeSubscriptionLimit !== undefined) {
          return hopTerminalResult({ ...continuing, attempts, exhaustedPools, statedQuotaResetAtMs });
        }
        return {
          status: "refused",
          attempts,
          exhaustedPools: [...exhaustedPools],
          reason: "refused:unsafe-worktree",
        };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        status: "refused",
        attempts,
        exhaustedPools: [...exhaustedPools],
        reason: `refused:destination-check:${message.slice(0, 120)}`,
      };
    }
    let gate: PiHopGateResult;
    try {
      gate = await gateForRoute(route);
    } catch (err) {
      await settleOutcome(route, undefined, "provider-failure", false, { swallow: true });
      throw err;
    }
    if (gate.kind === "held") {
      creditHeldUntil.set(route.fundingPool, gate.untilMs);
      if (index + 1 < names.length) continue;
      const deferredHeld = deferral();
      if (deferredHeld) return deferredHeld;
      if (continuing) return hopTerminalResult({ ...continuing, attempts, exhaustedPools, statedQuotaResetAtMs });
      return { status: "refused", attempts, exhaustedPools: [...exhaustedPools], reason: "refused:exhausted" };
    }
    if (index > 0 && continuing && request.beforeRetry) {
      let proceed = true;
      try {
        proceed = (await request.beforeRetry({ attemptIndex: index, previous: continuing })) !== false;
      } catch (err) {
        if (isPiGitCredentialFailure(err)) {
          await settleOutcome(route, undefined, "provider-failure", false, { swallow: true });
          throw err;
        }
        proceed = false;
      }
      if (!proceed) {
        // No model call runs on this route: release any recovery claim
        // without clearing or advancing the streak.
        await settleOutcome(route, undefined, "provider-failure", false, { swallow: true });
        return {
          status: "failed",
          route: continuing.route,
          result: continuing.result,
          stamp: continuing.stamp,
          attempts,
          exhaustedPools: [...exhaustedPools],
          ...(statedQuotaResetAtMs !== undefined ? { quotaResetAtMs: statedQuotaResetAtMs } : {}),
          reason:
            continuing.result.kind === "quota" && continuing.result.quota?.reason === PI_CREDIT_EXHAUSTED_REASON
              ? "failed:credit-clean-handoff"
              : "failed:unclean-handoff",
        };
      }
    }
    let gateAfterRetry: PiHopGateResult;
    try {
      gateAfterRetry = await gateForRoute(route);
    } catch (err) {
      await settleOutcome(route, undefined, "provider-failure", false, { swallow: true });
      throw err;
    }
    if (gateAfterRetry.kind === "held") {
      creditHeldUntil.set(route.fundingPool, gateAfterRetry.untilMs);
      continue;
    }
    if (request.admitAttempt) {
      try {
        await request.admitAttempt(route, { attemptIndex: index });
      } catch (err) {
        // No model call runs on this route: release any recovery claim
        // (the gate may have claimed it) instead of stranding it until its
        // reservation deadline.
        await settleOutcome(route, undefined, "provider-failure", false, { swallow: true });
        throw err;
      }
    }
    // Fresh provider session per attempt: never replay opaque tool ids or
    // ambiguous side effects from a previous attempt.
    const sessionId = piHopSessionId(request.newSessionId);
    let result: PiAdapterResult;
    try {
      result = await request.invoke(route, { sessionId, attemptIndex: index });
    } catch (err) {
      if (isPiHopPropagatedError(err)) {
        await settleOutcome(route, undefined, "provider-failure", false, { swallow: true });
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const stamp = buildPiAttemptStamp({
        route,
        role: role as PiAttemptRole,
        outcome: "provider-failure",
      });
      attempts.push({ route: route.name, sessionId, stamp, kind: "provider-failure" });
      await settleOutcome(route, undefined, "provider-failure", false, { swallow: true });
      return {
        status: "failed",
        route,
        result: { kind: "provider-failure", message: message.slice(0, 500), retryable: false },
        stamp,
        attempts,
        exhaustedPools: [...exhaustedPools],
        reason: "failed:invoke-threw",
      };
    }
    const kind: PiAdapterKind = result.kind;
    const stamp = buildPiAttemptStamp({
      route,
      role: role as PiAttemptRole,
      outcome: kind,
      usage: result.usage ?? undefined,
    });
    attempts.push({ route: route.name, sessionId, stamp, kind });
    // Recovery settlement rides the provider outcome of this invoke, before
    // any hop/job continuation: a completed response clears even if the
    // job later fails locally, and confirmed credit exhaustion on any turn
    // of the attempt was already flagged by the invoke wrapper.
    await settleOutcome(route, result, kind, kind === "quota" && result.quota?.reason === PI_CREDIT_EXHAUSTED_REASON);
    if (kind === "ok") {
      return { status: "ok", route, result, stamp, attempts, exhaustedPools: [...exhaustedPools] };
    }
    if (kind === "quota") {
      // Record only the stated reset (absolute or retry-after resolved
      // against now); never guess. The pool is exhausted for this hop. The
      // first stated reset is carried forward so an alias-skip over the same
      // pool still reports the backoff the provider stated.
      const resetAtMs = resolvePiHopResetAtMs(result, nowMs());
      if (resetAtMs !== undefined && statedQuotaResetAtMs === undefined) statedQuotaResetAtMs = resetAtMs;
      exhaustedPools.add(route.fundingPool);
      if (index + 1 < names.length) {
        continuing = { route, result, stamp };
        continue;
      }
      const deferredAtCredit = hopCreditDeferral({
        admittedRoutes,
        creditHeldUntil,
        attempts,
        exhaustedPools,
        continuing: { route, result, stamp },
        statedQuotaResetAtMs,
      });
      if (deferredAtCredit) return deferredAtCredit;
      return hopTerminalResult({ route, result, stamp, attempts, exhaustedPools, statedQuotaResetAtMs });
    }
    if (kind === "auth-expired") {
      // Authentication stays distinct from quota: never a quota reset, never
      // retried as capacity. No hop: the credential (not the pool) failed.
      return {
        status: "failed",
        route,
        result,
        stamp,
        attempts,
        exhaustedPools: [...exhaustedPools],
        reason: "failed:auth",
      };
    }
    if (kind === "cancelled") {
      return {
        status: "failed",
        route,
        result,
        stamp,
        attempts,
        exhaustedPools: [...exhaustedPools],
        reason: "failed:cancelled",
      };
    }
    if (kind === "denied") {
      // Denial (scope, endpoint, entitlement) is terminal for this route;
      // the next scripted route still gets its own handoff check.
      if (index + 1 < names.length) {
        continuing = { route, result, stamp };
        continue;
      }
      return hopTerminalResult({ route, result, stamp, attempts, exhaustedPools });
    }
    if (kind === "policy") {
      // Provider safety/content-policy refusal is about this prompt, not the
      // pool: hop from scratch to the next route. Unlike quota the pool is
      // not exhausted and no reset is recorded; unlike denial the terminal
      // failure fails (does not skip) with the provider's refusal wording.
      if (index + 1 < names.length) {
        continuing = { route, result, stamp };
        continue;
      }
      return hopTerminalResult({ route, result, stamp, attempts, exhaustedPools });
    }
    // provider-failure: hop only when retryable (transient 5xx/529); a
    // permanent failure is terminal and never becomes a legacy process.
    if (isAllowedOutcomeForHop(kind, result.retryable) && index + 1 < names.length) {
      continuing = { route, result, stamp };
      continue;
    }
    return hopTerminalResult({ route, result, stamp, attempts, exhaustedPools });
  }
  const deferredAtEnd = deferral();
  if (deferredAtEnd) return deferredAtEnd;
  if (continuing) return hopTerminalResult({ ...continuing, attempts, exhaustedPools, statedQuotaResetAtMs });
  return { status: "refused", attempts, exhaustedPools: [...exhaustedPools], reason: "refused:exhausted" };
}
