/**
 * Pi credit-hold job runtime and tick settlement (jumi#1412).
 *
 * Keeps pool-hold policy out of `pi_jobs.ts`, `server.ts`, and `worker.ts`
 * for the file-size ratchet. The runtime checks the already-selected,
 * bounded route chain against the shared ledger, records a hold at the
 * attempt boundary, and turns an all-held admitted chain into a same-row
 * deferral. The settlement helper handles that deferral in engine and
 * worker ticks without a role quota/infra gate, exhausted-quota latch,
 * synthetic attempt stamp, result save, or partial publication.
 */

import type { PiAttemptRole, PiAttemptStamp } from "./pi_attempt.ts";
import {
  carriedPiRetryMarker,
  encodePiCreditDeferMarker,
  encodePiCreditHandoffRetryMarker,
  inspectPiCreditFence,
  isPiCreditDeferError,
  isPiCreditFenceError,
  isPiCreditWaitMarker,
  PiCreditDeferError,
  type PiCreditFence,
  PiCreditFenceError,
  PiPoolHoldLedgerError,
  type PiPoolHoldRecord,
  type PiPoolHoldStore,
} from "./pi_pool_hold.ts";
import { checkPiHandoff, type PiDataScope, type PiProfileCatalog, type PiResolvedRoute } from "./pi_profiles.ts";
import { errorMessage } from "./util/error.ts";

export interface PiCreditJobHooks {
  /** Ledger-backed pool holds. Absent keeps the pre-hold behavior. */
  poolHolds?: PiPoolHoldStore;
  /** Ledger read for fencing ownership/generation/cancellation. */
  ledger?: { get(id: number): Promise<unknown> };
  fence?: PiCreditFence;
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

  const readHold = async (route: PiResolvedRoute): Promise<PiPoolHoldRecord | undefined> => {
    if (!store) return undefined;
    let record: PiPoolHoldRecord | undefined;
    try {
      record = await store.getHold(route.fundingPool);
    } catch {
      throw new PiPoolHoldLedgerError(`pi pool hold lookup failed for funding pool ${route.fundingPool}`);
    }
    if (!record) return undefined;
    return record.untilMs > now() ? record : undefined;
  };

  const logSkip = (route: PiResolvedRoute, hold: PiPoolHoldRecord) => {
    log(
      `[diag] pi credit-hold skip role=${role} route=${route.name} pool=${route.fundingPool} next=${new Date(hold.untilMs).toISOString()}`
    );
  };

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
          logSkip(route, hold);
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
      logSkip(route, hold);
      return hold.untilMs;
    },
    async recordCredit(route) {
      if (!store) return undefined;
      const fenceStatus = await inspectPiCreditFence(ledger, fence);
      if (fenceStatus !== "ok") throw new PiCreditFenceError(fenceStatus);
      let recorded: PiPoolHoldRecord;
      try {
        recorded = await store.recordHold(route.fundingPool, now());
      } catch {
        throw new PiPoolHoldLedgerError(`pi pool hold write failed for funding pool ${route.fundingPool}`);
      }
      log(
        `[diag] pi credit-hold role=${role} route=${route.name} pool=${recorded.pool} next=${new Date(recorded.untilMs).toISOString()}`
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
  holdUntilMs?: (route: PiResolvedRoute) => Promise<number | undefined>;
  onCreditRejected?: (route: PiResolvedRoute) => Promise<number | undefined>;
} {
  if (!runtime.enabled) return {};
  return {
    holdUntilMs: (route) => runtime.holdUntil(route),
    onCreditRejected: (route) => runtime.recordCredit(route),
  };
}

// --- Tick settlement ---

type SettleRow = {
  id: number;
  jobKey: string;
  state: string;
  leasedBy: string | null;
  cancelRequested?: boolean;
  payload?: unknown;
  resultMarkdown?: string | null;
  resultReason?: string | null;
  resultRunner?: string | null;
  error?: string | null;
};

type SettleStore = {
  get(id: number): Promise<SettleRow | undefined>;
  requeueInfra(
    id: number,
    leasedBy: string,
    backoffMs: number,
    marker: string,
    now?: Date,
    failedRunner?: string | null,
    stamp?: { harnessMode?: unknown; piAttempt?: PiAttemptStamp },
    fence?: { generation?: number }
  ): Promise<boolean>;
  expireLease?(id: number, leasedBy: string, now?: Date, failedRunner?: string | null): Promise<boolean>;
  isCancelRequested?(id: number): Promise<boolean>;
};

export type PiCreditSettleOutcome = "handled" | "cancelled" | "unhandled";

function rowGeneration(row: SettleRow | undefined): number {
  const payload = row?.payload as { generation?: unknown } | null | undefined;
  return typeof payload?.generation === "number" ? payload.generation : 0;
}

/**
 * Handle a Pi credit deferral or fence failure in a tick catch. Returns
 * `"cancelled"` when cancellation wins (caller runs existing cancelled
 * settlement/cleanup only after confirming it durably), `"handled"` when
 * the same-row deferral or stale stop is complete, and `"unhandled"` for
 * every other error (quota/infra/generic paths stay unchanged).
 */
export async function settlePiCreditFailure(opts: {
  store: SettleStore;
  row: { id: number; jobKey: string; owner?: string; repo?: string; issueNumber?: number | null };
  leasedBy: string;
  err: unknown;
  nowMs: number | (() => number);
  logger: (message: string) => void;
  role: "engine" | "worker";
}): Promise<PiCreditSettleOutcome> {
  const { store, row, leasedBy, err, logger, role } = opts;
  if (isPiCreditFenceError(err)) {
    if (err.status === "cancelled") return "cancelled";
    logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=ownership-changed`);
    return "handled";
  }
  if (!isPiCreditDeferError(err)) return "unhandled";
  const nowMs = typeof opts.nowMs === "function" ? opts.nowMs() : opts.nowMs;

  const expire = async (reason: string) => {
    if (!store.expireLease) return;
    try {
      await store.expireLease(row.id, leasedBy, new Date(nowMs));
    } catch (expireErr) {
      logger(`pi credit ${reason} expire failed ${row.jobKey}: ${errorMessage(expireErr)}`);
    }
  };

  let fresh: SettleRow | undefined;
  try {
    fresh = await store.get(row.id);
  } catch (readErr) {
    logger(`pi credit defer reread failed ${row.jobKey}: ${errorMessage(readErr)}`);
    await expire("reread");
    return "handled";
  }
  if (fresh && (fresh.cancelRequested === true || fresh.state === "cancelled")) return "cancelled";
  if (!fresh || fresh.state !== "leased" || fresh.leasedBy !== leasedBy) {
    logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=lease-lost`);
    return "handled";
  }
  if (err.generation !== undefined && rowGeneration(fresh) !== err.generation) {
    logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=generation-changed`);
    return "handled";
  }
  if (fresh.resultMarkdown || fresh.resultReason) {
    logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=result-settled`);
    return "handled";
  }
  if (fresh.error && !isPiCreditWaitMarker(fresh.error)) {
    // Existing backoff markers are replaceable; a non-backoff error is a saved result.
    const backoff =
      fresh.error.startsWith("infra-retry:") ||
      fresh.error.startsWith("quota-wait:") ||
      fresh.error.startsWith("github-rate-limit-wait:") ||
      fresh.error.startsWith("ci-lookup-retry:") ||
      fresh.error.startsWith("ci-wait-") ||
      fresh.error.startsWith("strict-refresh-wait:") ||
      fresh.error.startsWith("conflict-wait:") ||
      fresh.error.startsWith("conflict-lookup-retry:") ||
      fresh.error.startsWith("pi-conflict-base-moved:") ||
      fresh.error.startsWith("pi-final-retry:");
    if (!backoff) {
      logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=result-settled`);
      return "handled";
    }
  }
  const backoffMs = err.kind === "fresh-checkout" ? 0 : Math.max(0, (err.untilMs ?? nowMs) - nowMs);
  const stamp = err.piAttempt ? { harnessMode: "pi" as const, piAttempt: err.piAttempt } : undefined;
  const fence = err.generation !== undefined ? { generation: err.generation } : undefined;
  try {
    const ok = await store.requeueInfra(
      row.id,
      leasedBy,
      backoffMs,
      err.marker,
      new Date(nowMs),
      fresh.resultRunner ?? null,
      stamp,
      fence
    );
    if (ok) {
      const next = err.untilMs !== undefined ? new Date(err.untilMs).toISOString() : new Date(nowMs).toISOString();
      logger(
        err.kind === "fresh-checkout"
          ? `[diag] pi credit-handoff-requeue ${role} job=${row.jobKey} pool=${err.pool} backoff=${backoffMs}`
          : `[diag] pi credit-defer-requeue ${role} job=${row.jobKey} pool=${err.pool} next=${next} backoff=${backoffMs}`
      );
      return "handled";
    }
  } catch (requeueErr) {
    logger(`pi credit defer requeue failed ${row.jobKey}: ${errorMessage(requeueErr)}`);
    await expire("requeue");
    return "handled";
  }
  try {
    const after = await store.get(row.id);
    if (after && (after.cancelRequested === true || after.state === "cancelled")) return "cancelled";
    if (!after || after.state !== "leased" || after.leasedBy !== leasedBy) {
      logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=lease-lost`);
      return "handled";
    }
    if (err.generation !== undefined && rowGeneration(after) !== err.generation) {
      logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=generation-changed`);
      return "handled";
    }
    if (after.resultMarkdown || after.resultReason) {
      logger(`[diag] pi credit stale ${role} job=${row.jobKey} reason=result-settled`);
      return "handled";
    }
    logger(`pi credit defer requeue refused ${row.jobKey}: lease lost or generation changed`);
    await expire("refused");
  } catch (rereadErr) {
    logger(`pi credit defer reconcile failed ${row.jobKey}: ${errorMessage(rereadErr)}`);
    await expire("reconcile");
  }
  return "handled";
}
