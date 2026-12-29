/**
 * One delayed final attempt after provider 5xx exhaustion for new GitHub Pi
 * Go/Spark reviews (jumi#1289).
 *
 * Scope: GitHub Pi reviews (`harnessMode === "pi"`, `forge === "github"`,
 * `kind === "review"`) whose failing model call returned a captured HTTP
 * 500–599 classified as retryable `provider-failure`. Gitea, legacy
 * harnesses, worker jobs, other error classes and published findings keep
 * their existing handling. Backfills, forge scans, close/reopen,
 * force-push, CI reruns and route changes are excluded via the delivery
 * guard below.
 *
 * Lifecycle (all persisted on the existing review row + one idempotency row
 * per repo/PR/head):
 * - At either ordinary limit (8 failures or 20 minutes from first failure)
 *   the still-owned qualifying row is parked once with `pi-final-retry:`
 *   marker (`due = now+15m`, `latest = now+30m`). The gate stays blocking
 *   (queued, not-before in the future). Deliveries, restarts and concurrent
 *   ticks cannot refill it (unique obligation + marker checks).
 * - The existing tick leases the row only when due and runs the gates
 *   below before spending a review. Gates use live GitHub reads only.
 * - Confirmed closure/merge/head-change, loss of eligibility or a newer
 *   review settles without stale publication. Lookup failures, pending/red
 *   CI, empty success or missing fields defer five minutes. A red check the
 *   row's own admitted escalation claim covers still proceeds (and runs its
 *   attempt past `latestAt` instead of expiring), so the escalated review
 *   reaches the maintainer question. At expiry the row fails with its saved
 *   cause (`needs_kick` via the terminal failed row) only for a verified open
 *   and current head with green sibling CI; an unverifiable head settles
 *   instead so expiry never publishes stale.
 * - The final start is durably consumed before inference. A clean run
 *   publishes its own verdict. Another 5xx ends failed + failure status on
 *   the still-current head. No fresh ladder.
 */

import type { PiAttemptStamp } from "./pi_attempt.ts";
import { parseEffectiveInfraMarker } from "./pi_pool_hold.ts";
import type { ReviewApi } from "./ports.ts";
import { filterEscalationCoveredChecks } from "./review_escalations.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

export const PI_FINAL_RETRY_DUE_MS = 15 * 60 * 1000;
export const PI_FINAL_RETRY_LATEST_MS = 30 * 60 * 1000;
export const PI_FINAL_RETRY_DEFER_MS = 5 * 60 * 1000;
export const PI_FINAL_RETRY_PREFIX = "pi-final-retry:";
export const PI_FINAL_RETRY_MAX_CAUSE_CHARS = 400;

export type PiFinalRetryPhase = "pending" | "spent";

export interface PiFinalRetryMarker {
  phase: PiFinalRetryPhase;
  count: number;
  firstFailAt: number;
  dueAt: number;
  latestAt: number;
  status: number;
  cause: string;
}

export function isPiFinalRetryMarker(error: string | null | undefined): boolean {
  return typeof error === "string" && error.startsWith(PI_FINAL_RETRY_PREFIX);
}

function toBase64Url(text: string): string {
  try {
    return Buffer.from(text, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  } catch {
    return "";
  }
}

function fromBase64Url(value: string): string {
  try {
    let b64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4;
    if (pad === 2) b64 += "==";
    else if (pad === 3) b64 += "=";
    return Buffer.from(b64, "base64").toString("utf8");
  } catch {
    return "";
  }
}

export function encodePiFinalRetryMarker(marker: PiFinalRetryMarker): string {
  const cause = marker.cause.slice(0, PI_FINAL_RETRY_MAX_CAUSE_CHARS);
  return (
    `${PI_FINAL_RETRY_PREFIX}${marker.phase}:${marker.count}:${marker.firstFailAt}:` +
    `${marker.dueAt}:${marker.latestAt}:${marker.status}:${toBase64Url(cause)}`
  );
}

export function parsePiFinalRetryMarker(error: string | null | undefined): PiFinalRetryMarker | undefined {
  if (!isPiFinalRetryMarker(error) || !error) return undefined;
  const rest = error.slice(PI_FINAL_RETRY_PREFIX.length).split(":");
  if (rest.length !== 7) return undefined;
  const [phaseRaw, countRaw, firstFailAtRaw, dueAtRaw, latestAtRaw, statusRaw, causeRaw] = rest as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (phaseRaw !== "pending" && phaseRaw !== "spent") return undefined;
  const count = Number(countRaw);
  const firstFailAt = Number(firstFailAtRaw);
  const dueAt = Number(dueAtRaw);
  const latestAt = Number(latestAtRaw);
  const status = Number(statusRaw);
  if (!Number.isFinite(count) || count < 1) return undefined;
  if (!Number.isFinite(firstFailAt) || !Number.isFinite(dueAt) || !Number.isFinite(latestAt)) return undefined;
  if (!Number.isInteger(status) || status < 500 || status > 599) return undefined;
  if (dueAt > latestAt) return undefined;
  const cause = fromBase64Url(causeRaw ?? "");
  if (!cause) return undefined;
  return { phase: phaseRaw, count, firstFailAt, dueAt, latestAt, status, cause };
}

/** True for a captured HTTP 500–599. */
export function isQualifyingProviderStatus(status: number | undefined | null): boolean {
  return typeof status === "number" && Number.isInteger(status) && status >= 500 && status <= 599;
}

/** True for the Go/Spark funding route (deployment names, never secrets). */
export function isGoSparkAttempt(stamp?: PiAttemptStamp | null): boolean {
  if (!stamp) return false;
  const profile = (stamp.profile ?? "").toLowerCase();
  const payer = (stamp.payer ?? "").trim();
  const pool = (stamp.fundingPool ?? "").trim();
  const model = (stamp.model ?? "").toLowerCase();
  if (payer === "go-subscription") return true;
  if (pool === "go-pool") return true;
  if (profile.includes("spark") || profile.includes("go-spark")) return true;
  if (profile === "pi-go-spark") return true;
  if (model.includes("spark")) return true;
  return false;
}

const EXCLUDED_DELIVERY_SUBSTRINGS = [
  "backfill",
  "scan",
  "close",
  "reopen",
  "force-push",
  "force_push",
  "rerun",
  "route",
  "bulk",
  "kick",
  "strict",
  "conflict",
  "takeover",
  "followup-body",
  "follow-up",
  "followup",
  "worker",
  "implement",
] as const;

/** Backfills, scans, close/reopen, force-push, reruns and route changes never park. */
export function isExcludedFinalRetryDelivery(delivery: string | null | undefined): boolean {
  if (!delivery) return false;
  const lowered = delivery.toLowerCase();
  // Body-only re-reviews run despite red CI under their own path.
  if (lowered.startsWith("followup-body-")) return true;
  return EXCLUDED_DELIVERY_SUBSTRINGS.some((sub) => lowered.includes(sub));
}

export interface FinalRetryParkCandidate {
  forgeKind?: string | null;
  harnessMode?: string | null;
  kind?: string | null;
  delivery?: string | null;
  hasResultMarkdown?: boolean;
  providerStatus?: number | null;
  retryable?: boolean;
  stamp?: PiAttemptStamp | null;
}

/** Pure park gate. Ledger once-per-head and row-ownership checks live with the caller. */
export function shouldParkFinalRetry(candidate: FinalRetryParkCandidate): boolean {
  if ((candidate.forgeKind ?? "gitea").trim().toLowerCase() !== "github") return false;
  if ((candidate.harnessMode ?? "legacy").trim().toLowerCase() !== "pi") return false;
  if ((candidate.kind ?? "review") !== "review") return false;
  if (candidate.hasResultMarkdown === true) return false;
  if (isExcludedFinalRetryDelivery(candidate.delivery ?? null)) return false;
  if (candidate.retryable !== true) return false;
  if (!isQualifyingProviderStatus(candidate.providerStatus ?? undefined)) return false;
  if (!isGoSparkAttempt(candidate.stamp ?? null)) return false;
  return true;
}

export function finalRetryObligationKey(owner: string, repo: string, prNumber: number, headSha: string): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}#${prNumber}:${headSha}`;
}

export type FinalRetryGate =
  | { action: "proceed" }
  | { action: "settle"; reason: string }
  | { action: "defer"; reason: string }
  | { action: "lease-lost" }
  | { action: "expired" };

function numField(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function prHeadSha(pr: { head?: { sha?: unknown } } | null | undefined): string | undefined {
  const sha = pr?.head?.sha;
  return typeof sha === "string" && sha ? sha : undefined;
}

function prStateOf(pr: { state?: unknown; merged?: unknown; draft?: unknown } | null | undefined): {
  state?: string;
  merged?: boolean;
  mergedAt?: unknown;
  draft?: boolean;
} {
  const rec = (pr ?? {}) as Record<string, unknown>;
  return {
    ...(typeof rec.state === "string" ? { state: rec.state } : {}),
    ...(typeof rec.merged === "boolean" ? { merged: rec.merged } : {}),
    ...("merged_at" in rec ? { mergedAt: rec.merged_at } : {}),
    ...("mergedAt" in rec ? { mergedAt: rec.mergedAt } : {}),
    ...(typeof rec.draft === "boolean" ? { draft: rec.draft } : {}),
  };
}

function isNotFoundError(err: unknown): boolean {
  const text = errorMessage(err).toLowerCase();
  return text.includes("404") || text.includes("not found");
}

export interface FinalRetryGateDeps {
  store: Pick<ReviewJobStore, "get" | "listRowsForNumber" | "escalations">;
  api: Pick<
    ReviewApi,
    "getPR" | "listCommitStatuses" | "listCheckRuns" | "listActionJobs" | "getRepo" | "getRepoFile"
  > &
    Partial<Pick<ReviewApi, "listPullReviews" | "getCollaboratorPermission">>;
  row: ReviewJobRecord;
  leasedBy: string;
  marker: PiFinalRetryMarker;
  nowMs: number;
  logger?: (message: string) => void;
}

/**
 * Gate a due final-retry row before spending a model call. Only reads the
 * target when due (callers lease first). Returns `proceed` on positive green
 * sibling CI for the exact live head, or when every failed check is covered
 * by this row's own admitted escalation claim (matched by repository, pull,
 * head and check) and the covered check is the only check or a green sibling
 * exists; every lookup failure, pending or uncovered red state, empty
 * success or missing field defers; closure, merge, head change,
 * ineligibility or a newer review settles without publication. Past
 * `latestAt` the same verification runs first: `expired` is returned only
 * for a verified open and current head with green sibling CI and no covered
 * red failure, while every otherwise-deferring (unverifiable) outcome settles
 * so expiry never publishes for a stale or unverified head. A covered red
 * failure still proceeds past `latestAt` so the admitted escalation attempt
 * is never settled without its reviewer run.
 */
export async function checkPiFinalRetryGates(deps: FinalRetryGateDeps): Promise<FinalRetryGate> {
  const { store, api, row, leasedBy, marker, nowMs } = deps;
  const log = deps.logger ?? (() => undefined);
  const expired = nowMs > marker.latestAt;
  // Past expiry the head can no longer be re-checked later, so an outcome
  // that would defer (head not verified current) settles instead of failing.
  const defer = (reason: string): FinalRetryGate =>
    expired ? { action: "settle", reason: `expired: ${reason}` } : { action: "defer", reason };
  let fresh: ReviewJobRecord | undefined;
  try {
    fresh = await store.get(row.id);
  } catch (err) {
    log(`final-retry re-read failed row ${row.id}: ${errorMessage(err)}`);
    return defer("final-retry re-read failed");
  }
  if (!fresh || fresh.state !== "leased" || fresh.leasedBy !== leasedBy) return { action: "lease-lost" };
  if (fresh.headSha !== row.headSha) return { action: "settle", reason: `PR head changed from ${row.headSha}` };
  if (isPiFinalRetryMarker(fresh.error)) {
    const current = parsePiFinalRetryMarker(fresh.error);
    if (!current || current.phase === "spent") return { action: "lease-lost" };
  }
  // A newer review row for the same pull settles the old obligation.
  try {
    const siblings = await store.listRowsForNumber(row.owner, row.repo, row.prNumber, 50);
    for (const sib of siblings) {
      if (sib.id === row.id) continue;
      if (sib.kind !== "review") continue;
      if (sib.id > row.id) {
        return { action: "settle", reason: `superseded by review row ${sib.id}` };
      }
    }
  } catch (err) {
    log(`final-retry sibling read failed row ${row.id}: ${errorMessage(err)}`);
    return defer("final-retry sibling lookup failed");
  }
  let pr: {
    head?: { sha?: string; ref?: string };
    state?: string;
    merged?: boolean;
    draft?: boolean;
    html_url?: string;
    base?: { ref?: string; sha?: string };
    number?: number;
  };
  try {
    pr = (await (api as { getPR: ReviewApi["getPR"] }).getPR(row.owner, row.repo, row.prNumber)) as typeof pr;
  } catch (err) {
    log(`final-retry PR read failed row ${row.id}: ${errorMessage(err)}`);
    return defer("final-retry PR lookup failed");
  }
  const state = prStateOf(pr);
  if (state.state === undefined || state.state === "") {
    return defer("final-retry PR state missing");
  }
  const mergedAt = (state as { mergedAt?: unknown }).mergedAt;
  const mergedAtPresent =
    (typeof mergedAt === "string" && mergedAt.trim() !== "") ||
    (typeof mergedAt === "number" && Number.isFinite(mergedAt));
  if (state.merged === true || state.state.toLowerCase() !== "open" || mergedAtPresent) {
    const reason = state.merged === true || mergedAtPresent ? "PR is merged" : `PR is ${state.state}`;
    return { action: "settle", reason };
  }
  if (state.draft === true) return { action: "settle", reason: "PR is draft" };
  const liveHead = prHeadSha(pr);
  if (!liveHead) return defer("final-retry head missing");
  if (liveHead !== row.headSha) return { action: "settle", reason: `PR head changed from ${row.headSha}` };
  // Merge-conflict ineligibility settles like the normal admission path.
  const mergeable = (pr as { mergeable?: unknown }).mergeable;
  if (mergeable === false) return { action: "settle", reason: "merge conflict" };
  // Normal admission: author push permission. Lookup failures defer.
  try {
    const { pullAuthorCanPush } = await import("./permissions.ts");
    const canPush = await pullAuthorCanPush(api as never, row.owner, row.repo, pr as never);
    if (!canPush) return { action: "settle", reason: "pull author cannot push" };
  } catch (err) {
    log(`final-retry push-permission read failed row ${row.id}: ${errorMessage(err)}`);
    return defer("final-retry permission lookup failed");
  }
  // Owner-file denial settles; an unreadable owner file defers.
  try {
    const { resolveOwnerReviewDenial } = await import("./owner_denial.ts");
    const denied = await resolveOwnerReviewDenial(
      api as never,
      row.owner,
      row.repo,
      row.prNumber,
      row.headSha,
      log,
      undefined,
      { giteaUrl: "", giteaToken: "", botUsername: "" } as never
    );
    if (denied) return { action: "settle", reason: denied };
  } catch (err) {
    if (isNotFoundError(err)) return defer("final-retry owner lookup ambiguous");
    log(`final-retry owner read failed row ${row.id}: ${errorMessage(err)}`);
    return defer("final-retry owner lookup failed");
  }
  // Positive green sibling CI on the exact live head under the existing CI
  // policy, or every failed check covered by this row's own admitted
  // escalation claim. Jumi's own check is excluded inside the inspection.
  // One empty source is fine when successful reads establish green
  // elsewhere; an empty overall success, missing fields, any lookup failure
  // (including partial data), a thrown lookup/ambiguous 404, or pending or
  // uncovered red gating CI authorizes zero model calls.
  try {
    const { resolveCiGate, inspectCi } = await import("./ci.ts");
    const gate = await resolveCiGate(api as never, {
      owner: row.owner,
      repo: row.repo,
      prNumber: row.prNumber,
      issueNumber: row.prNumber,
    });
    const inspection = await inspectCi({
      api: api as never,
      owner: row.owner,
      repo: row.repo,
      sha: liveHead,
      home: "",
      issueNumber: row.prNumber,
      ...(gate.requiredContexts ? { requiredContexts: gate.requiredContexts } : {}),
      ...(gate.wait ? { wait: gate.wait } : {}),
    });
    if (inspection.lookupFailed) return defer("final-retry CI lookup failed");
    if (inspection.empty) return defer("final-retry CI empty");
    if (inspection.pending) return defer("CI still pending");
    let admittedClaimCheck: string | undefined;
    if (inspection.failed.length > 0) {
      let claim: import("./review_escalations.ts").EscalationClaimRecord | undefined;
      try {
        claim = await store.escalations.findAdmittedClaim({
          owner: row.owner,
          repo: row.repo,
          prNumber: row.prNumber,
          headSha: liveHead,
          reviewJobId: row.id,
          failedNames: inspection.failed.map((check) => check.name),
        });
      } catch (err) {
        log(`final-retry escalation coverage read failed row ${row.id}: ${errorMessage(err)}`);
        return defer("final-retry escalation coverage failed");
      }
      if (!claim) return defer("CI failed");
      const { remaining } = filterEscalationCoveredChecks(inspection.failed, [claim]);
      if (remaining.length > 0) return defer("CI failed");
      admittedClaimCheck = claim.check;
    }
    const checks = inspection.checks ?? [];
    if (checks.length === 0) return defer("final-retry CI empty");
    const green = checks.some((check) => {
      const conclusion = (check.conclusion ?? "").toLowerCase();
      const state = ((check as { state?: unknown }).state as string | undefined)?.toLowerCase?.() ?? "";
      return conclusion === "success" || conclusion === "neutral" || state === "success";
    });
    const coveredCheckIsOnly =
      admittedClaimCheck !== undefined &&
      filterEscalationCoveredChecks(checks, [{ check: admittedClaimCheck }]).remaining.length === 0;
    if (!green && !coveredCheckIsOnly) return defer("final-retry CI empty");
    void numField;
    // Past expiry the verified-green head still fails with its saved cause
    // (the tick's `expired` branch publishes); a covered red failure still
    // runs its admitted attempt, while anything else settled above.
    if (expired && admittedClaimCheck === undefined) return { action: "expired" };
    return { action: "proceed" };
  } catch (err) {
    if (isNotFoundError(err)) return defer("final-retry CI lookup ambiguous");
    log(`final-retry CI read failed row ${row.id}: ${errorMessage(err)}`);
    return defer("final-retry CI lookup failed");
  }
}

/** Accounting carried from the ordinary ladder marker. Falls back to exhaustion defaults. */
export function finalRetryAccountingFromPrevError(
  prevError: string | null | undefined,
  nowMs: number
): { count: number; firstFailAt: number } {
  try {
    const parsed = parseEffectiveInfraMarker(prevError);
    if (parsed) return { count: parsed.count, firstFailAt: parsed.firstFailAt };
  } catch {
    // fall through to defaults
  }
  return { count: 8, firstFailAt: nowMs };
}

export interface TryParkFinalRetryOpts {
  store: Pick<ReviewJobStore, "get" | "requeueInfra" | "listRowsForNumber">;
  row: ReviewJobRecord;
  leasedBy: string;
  reason: string;
  piAttempt?: PiAttemptStamp | null;
  providerStatus?: number | null;
  retryable?: boolean;
  forgeKind?: string | null;
  harnessMode?: string | null;
  failedRunner?: string | null;
  nowMs: number;
  logger?: (message: string) => void;
}

/**
 * Park the still-owned qualifying row once per repo/PR/head. Persists the
 * provider cause, attempt accounting, due (+15m) and latest (+30m) times,
 * keeps the gate blocking (queued, not-before in the future). Returns true
 * when parked; false keeps the existing terminal failure path.
 */
export async function tryParkFinalRetryRow(opts: TryParkFinalRetryOpts): Promise<boolean> {
  const log = opts.logger ?? (() => undefined);
  const candidate = {
    forgeKind: opts.forgeKind ?? "gitea",
    harnessMode: opts.harnessMode ?? "legacy",
    kind: opts.row.kind ?? "review",
    delivery: opts.row.delivery ?? null,
    hasResultMarkdown: Boolean(opts.row.resultMarkdown),
    providerStatus: opts.providerStatus ?? null,
    retryable: opts.retryable ?? false,
    stamp: opts.piAttempt ?? null,
  };
  if (!shouldParkFinalRetry(candidate)) return false;
  if (isPiFinalRetryMarker(opts.row.error)) return false;
  let fresh: ReviewJobRecord | undefined;
  try {
    fresh = await opts.store.get(opts.row.id);
  } catch (err) {
    log(`final-retry re-read failed row ${opts.row.id}: ${errorMessage(err)}`);
    return false;
  }
  if (!fresh || fresh.state !== "leased" || fresh.leasedBy !== opts.leasedBy) return false;
  if (fresh.resultMarkdown || fresh.resultReason) return false;
  if (isExcludedFinalRetryDelivery(fresh.delivery ?? null)) return false;
  // Once per repo/PR/head via the ledger rows themselves (no new table): a
  // parked marker or a terminal 5xx for the same head refuses a second park.
  // Survives restarts (rows persist); deliveries while parked dedupe; ticks
  // share the same history scan.
  try {
    const siblings = await opts.store.listRowsForNumber(fresh.owner, fresh.repo, fresh.prNumber, 50);
    for (const sib of siblings) {
      if (sib.jobKey !== fresh.jobKey) continue;
      if (sib.id !== fresh.id && isPiFinalRetryMarker(sib.error)) return false;
      if (sib.id !== fresh.id && sib.state === "failed" && typeof sib.resultReason === "string") {
        if (
          /\b50[0-9]\b|\b5[0-9]{2}\b|Service Unavailable|Bad Gateway|Gateway Timeout|Internal Server Error/i.test(
            sib.resultReason
          )
        ) {
          return false;
        }
      }
    }
  } catch {
    return false;
  }
  const accounting = finalRetryAccountingFromPrevError(fresh.error, opts.nowMs);
  const dueAt = opts.nowMs + PI_FINAL_RETRY_DUE_MS;
  const latestAt = opts.nowMs + PI_FINAL_RETRY_LATEST_MS;
  const status = opts.providerStatus ?? 503;
  const cause = (opts.reason || "provider failure").slice(0, PI_FINAL_RETRY_MAX_CAUSE_CHARS);
  const marker = encodePiFinalRetryMarker({
    phase: "pending",
    count: accounting.count,
    firstFailAt: accounting.firstFailAt,
    dueAt,
    latestAt,
    status,
    cause,
  });
  try {
    const ok = await opts.store.requeueInfra(
      fresh.id,
      opts.leasedBy,
      PI_FINAL_RETRY_DUE_MS,
      marker,
      new Date(opts.nowMs),
      opts.failedRunner ?? null,
      opts.piAttempt ? { harnessMode: "pi" as const, piAttempt: opts.piAttempt } : undefined
    );
    if (!ok) {
      log(`final-retry park requeue failed row ${fresh.id}: lease lost or result persisted`);
      return true;
    }
    log(
      `final-retry parked ${fresh.jobKey} due=${new Date(dueAt).toISOString()} latest=${new Date(latestAt).toISOString()} status=${status}`
    );
    return true;
  } catch (err) {
    log(`final-retry park requeue failed row ${fresh.id}: ${errorMessage(err)}`);
    return true;
  }
}
