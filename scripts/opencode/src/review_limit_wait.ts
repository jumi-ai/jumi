/**
 * Pending review status for a review parked on a limit (jumi#1606).
 *
 * When a model-run limit (model starts per 24 hours, five-hour or weekly
 * subscription use, or monthly API key spending) puts a review back in the
 * queue, the `jumi/opencode-review` status stays pending on the review's
 * original commit and explains the wait in plain words — the shared labels
 * and check-time format from `limit_wait_text.ts`, never accounts, costs or
 * raw errors. No comment is posted. While the row stays blocked, a pass
 * posts a new status only when the reason or the displayed check minute
 * changes, and an early check never flashes "running" in between. When a
 * model actually starts, ordinary pending ("Jumi review is running") is
 * restored; when another wait takes over, the limit message drops to plain
 * pending. When the review ends without a replacement result (cancellation,
 * a newer commit, closure, or `mode: off`), its own pending status finishes
 * as "Jumi review skipped" with the reason — warning on Gitea, failure on
 * GitHub (the GitHub API maps `warning` to `failure`) — never success and
 * never left pending. A real verdict or pending merge hold always takes
 * precedence, and a pending status whose ownership cannot be established
 * is left alone.
 *
 * A durable record (`review_limit_wait_store.ts`) names the owning row and
 * the last confirmed description, claims each head before any forge call,
 * and enforces a five-minute retry floor after failed reads/posts or
 * unclear ownership. A tick whose record already shows the desired
 * outcome for a parked or early-check leased row returns without
 * claiming or reading the forge, so the per-second router poll never
 * spends a status read (or holds the claim admission needs) on a settled
 * head; only a changed description, an end state, or an elapsed retry
 * floor takes the claim path. The retry floor lets a router tick finish
 * a stale status once forge access returns without rerunning the job.
 * Every forge failure is caught:
 * posting a notice never changes attempts, due time or model calls and
 * never fails the job.
 */

import { JUMI_REVIEW_CONTEXT, latestStatuses } from "./ci.ts";
import { LIMIT_WAIT_UNKNOWN_CAUSE, limitWaitCheckTimeForMarker, limitWaitLimitLabel } from "./limit_wait_text.ts";
import { type LimitWaitMarker, parseLimitWaitMarker, setActiveModelAdmittedCallback } from "./model_run_limit.ts";
import type { Check } from "./ports.ts";
import { REPO_MODE_OFF_REASON } from "./repo_settings.ts";
import type { ReviewJobRecord } from "./review_jobs.ts";
import {
  type ReviewLimitWaitRecord,
  type ReviewLimitWaitRecordKey,
  reviewLimitWaitNoticesOf,
} from "./review_limit_wait_store.ts";
import {
  GITEA_STATUS_DESCRIPTION_MAX_BYTES,
  GITHUB_STATUS_DESCRIPTION_MAX_CHARS,
  truncateStatusDescription,
} from "./status_description.ts";
import { errorMessage } from "./util/error.ts";

/** Ordinary pending description while a review model run is in flight. */
export const REVIEW_RUNNING_DESCRIPTION = "Jumi review is running";
/** Plain pending description when another wait (for example CI) takes over. */
export const REVIEW_PLAIN_PENDING_DESCRIPTION = "Jumi review pending";

const LIMIT_WAIT_RETRY_MS = 5 * 60_000;
const LIMIT_WAIT_CLAIM_TTL_MS = 2 * 60_000;

export interface ReviewLimitWaitApi {
  createCommitStatus(
    owner: string,
    repo: string,
    sha: string,
    status: { state: string; context?: string; description?: string; target_url?: string }
  ): Promise<unknown>;
  listCommitStatuses?(owner: string, repo: string, sha: string): Promise<Check[]>;
  getPR?(owner: string, repo: string, index: number): Promise<{ html_url?: string }>;
}

interface ReviewLimitWaitStoreLike {
  get(id: number): Promise<ReviewJobRecord | undefined>;
  listRowsForNumber?(owner: string, repo: string, number: number, limit?: number): Promise<ReviewJobRecord[]>;
  sits?: { isPullClosed?: (owner: string, repo: string, prNumber: number) => Promise<boolean> };
}

export interface ReconcileReviewLimitWaitOpts {
  store: ReviewLimitWaitStoreLike & object;
  api: ReviewLimitWaitApi;
  row: Pick<ReviewJobRecord, "id" | "kind" | "owner" | "repo" | "prNumber" | "headSha" | "state" | "error">;
  logger?: (message: string) => void;
  nowMs?: number | (() => number);
  /** Explicit end reason (closure, off mode): finish the pending status as skipped. */
  reason?: string;
  /** A model run for this row just started: restore ordinary pending. */
  resumed?: boolean;
  /**
   * This very tick owns the latest pending status (it posted "running"
   * before the limit refused the first spawn), so a cancellation at park
   * time may finish it even before any record confirms it.
   */
  ownPending?: boolean;
}

function fitDescription(description: string): string {
  return truncateStatusDescription(description, {
    maxChars: GITHUB_STATUS_DESCRIPTION_MAX_CHARS,
    maxBytes: GITEA_STATUS_DESCRIPTION_MAX_BYTES,
  });
}

function capitalize(text: string): string {
  return text ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}

/**
 * Pending description for a recorded limit wait, within both forges'
 * limits (140 characters on GitHub, 255 bytes on Gitea). Example:
 * "Weekly subscription use limit. Jumi checks again 2026-12-31 09:00 UTC
 * or sooner. No action needed."
 */
export function reviewLimitWaitDescription(marker: LimitWaitMarker): string {
  const cause = limitWaitLimitLabel(marker.limitName);
  const opening = cause === LIMIT_WAIT_UNKNOWN_CAUSE ? "Waiting on a limit." : `${capitalize(cause)} limit.`;
  const time = limitWaitCheckTimeForMarker(marker);
  const check = time ? `Jumi checks again ${time} or sooner.` : "Jumi checks automatically.";
  return fitDescription(`${opening} ${check} No action needed.`);
}

const LIMIT_WAIT_DESCRIPTION_RE =
  /^(?:Waiting on a limit|[A-Z][^.]* limit)\. Jumi checks (?:again \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC or sooner|automatically)\. No action needed\.$/;

/** True when a status description is one this module posts for a limit wait. */
export function isReviewLimitWaitDescription(description: string | undefined): boolean {
  return typeof description === "string" && LIMIT_WAIT_DESCRIPTION_RE.test(description.trim());
}

/** Terminal skipped description for a finished pending review status. */
function reviewSkippedStatusDescription(reason: string): string {
  const clean = reason.trim() || "cancelled";
  return fitDescription(`Jumi review skipped: ${clean}`);
}

function isPendingHoldDescription(description: string | undefined): boolean {
  if (typeof description !== "string") return false;
  return /waiting on maintainer/i.test(description) || /suggestions? waiting for follow-up/i.test(description);
}

function stateOf(status: Check): string {
  return (status.state ?? status.status ?? "") as string;
}

type LatestRead = { kind: "ok"; latest?: Check } | { kind: "missing-api" } | { kind: "failed" };

async function readLatestReviewStatus(opts: {
  api: ReviewLimitWaitApi;
  owner: string;
  repo: string;
  headSha: string;
  logger: (message: string) => void;
}): Promise<LatestRead> {
  if (typeof opts.api.listCommitStatuses !== "function") return { kind: "missing-api" };
  let statuses: Check[];
  try {
    statuses = await opts.api.listCommitStatuses(opts.owner, opts.repo, opts.headSha);
  } catch (err) {
    opts.logger(`review limit wait status read failed ${opts.owner}/${opts.repo}: ${errorMessage(err)}`);
    return { kind: "failed" };
  }
  const ours = (statuses ?? []).filter((status) => (status.context ?? "") === JUMI_REVIEW_CONTEXT);
  if (ours.length === 0) return { kind: "ok" };
  return { kind: "ok", latest: latestStatuses(ours)[0] };
}

/**
 * True when the latest status already carries a real result (a verdict or
 * a terminal skipped) or a pending merge hold: those always win over any
 * limit-wait notice, so the notice record is dropped without a write.
 */
function latestTakesPrecedence(latest: Check | undefined): boolean {
  if (!latest) return false;
  const state = stateOf(latest);
  if (state && state !== "pending") return true;
  return isPendingHoldDescription(latest.description);
}

async function prTargetUrl(opts: {
  api: ReviewLimitWaitApi;
  owner: string;
  repo: string;
  prNumber: number;
  fallback?: string;
  logger: (message: string) => void;
}): Promise<string | undefined> {
  if (opts.fallback) return opts.fallback;
  if (typeof opts.api.getPR !== "function") return undefined;
  try {
    const pr = await opts.api.getPR(opts.owner, opts.repo, opts.prNumber);
    return pr?.html_url;
  } catch (err) {
    opts.logger(`review limit wait PR lookup failed ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`);
    return undefined;
  }
}

async function postStatus(opts: {
  api: ReviewLimitWaitApi;
  owner: string;
  repo: string;
  headSha: string;
  state: string;
  description: string;
  targetUrl?: string;
}): Promise<boolean> {
  try {
    await opts.api.createCommitStatus(opts.owner, opts.repo, opts.headSha, {
      state: opts.state,
      context: JUMI_REVIEW_CONTEXT,
      description: opts.description,
      target_url: opts.targetUrl,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Forge-only running restore for the executors themselves (legacy model
 * admission, Pi route admission): when the latest status is missing, a
 * limit wait, plain pending, or already running, post (or keep) ordinary
 * pending. A verdict or merge hold is never overwritten. Best-effort: it
 * never throws into the spawn that just got admitted.
 */
export async function postReviewRunningAfterLimitWait(opts: {
  api: ReviewLimitWaitApi;
  owner: string;
  repo: string;
  headSha: string;
  prNumber?: number;
  targetUrl?: string;
  logger?: (message: string) => void;
}): Promise<void> {
  const logger = opts.logger ?? (() => undefined);
  const read = await readLatestReviewStatus({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    headSha: opts.headSha,
    logger,
  });
  if (read.kind === "failed") return;
  const latest = read.kind === "ok" ? read.latest : undefined;
  if (latest) {
    if (latestTakesPrecedence(latest)) return;
    if (stateOf(latest) === "pending" && (latest.description ?? "").trim() === REVIEW_RUNNING_DESCRIPTION) return;
  }
  const targetUrl =
    opts.targetUrl ??
    (opts.prNumber
      ? await prTargetUrl({ api: opts.api, owner: opts.owner, repo: opts.repo, prNumber: opts.prNumber, logger })
      : undefined);
  const posted = await postStatus({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    headSha: opts.headSha,
    state: "pending",
    description: REVIEW_RUNNING_DESCRIPTION,
    targetUrl,
  });
  if (!posted) {
    logger(`review running status post failed ${opts.owner}/${opts.repo}@${opts.headSha}`);
  }
}

type Desired =
  | { kind: "limit"; description: string }
  | { kind: "running" }
  | { kind: "plain" }
  | { kind: "skipped"; description: string; reason: string }
  | { kind: "none"; dropRecord?: boolean };

function mapResultReason(reason: string | null | undefined): string | undefined {
  if (reason === "PR is closed") return "PR closed";
  if (reason === "PR is already merged") return "PR merged";
  return undefined;
}

async function resolveEndReason(opts: {
  store: ReviewLimitWaitStoreLike;
  row: ReviewJobRecord;
  record?: ReviewLimitWaitRecord;
  explicit?: string;
}): Promise<string> {
  if (opts.explicit) return opts.explicit;
  if (opts.record?.endReason) return opts.record.endReason;
  const fresh = opts.row as ReviewJobRecord & { resultReason?: string | null };
  const mapped = mapResultReason(fresh.resultReason);
  if (mapped) return mapped;
  if (fresh.resultReason === REPO_MODE_OFF_REASON) return REPO_MODE_OFF_REASON;
  if (fresh.state === "skipped" && typeof fresh.resultReason === "string" && fresh.resultReason.trim()) {
    return fresh.resultReason.trim();
  }
  try {
    if (typeof opts.store.sits?.isPullClosed === "function") {
      if (await opts.store.sits.isPullClosed(fresh.owner, fresh.repo, fresh.prNumber)) return "PR closed";
    }
  } catch {
    // Fall through to the newer-head / cancelled reasons below.
  }
  try {
    if (typeof opts.store.listRowsForNumber === "function") {
      const rows = await opts.store.listRowsForNumber(fresh.owner, fresh.repo, fresh.prNumber, 50);
      const newer = rows.some(
        (row) =>
          row.id > fresh.id &&
          row.kind === "review" &&
          (row.headSha ?? "").toLowerCase() !== (fresh.headSha ?? "").toLowerCase()
      );
      if (newer) return "superseded by newer commit";
    }
  } catch {
    // Fall through to the default below.
  }
  return "cancelled";
}

async function computeDesired(opts: {
  store: ReviewLimitWaitStoreLike;
  row: ReviewJobRecord;
  record?: ReviewLimitWaitRecord;
  explicitReason?: string;
  resumed?: boolean;
}): Promise<Desired> {
  const { row } = opts;
  if (opts.resumed) {
    if (row.state === "succeeded" || row.state === "failed") return { kind: "none", dropRecord: true };
    return { kind: "running" };
  }
  if (row.state === "succeeded" || row.state === "failed") return { kind: "none", dropRecord: true };
  if (row.state === "cancelled" || row.state === "skipped") {
    const reason = await resolveEndReason({
      store: opts.store,
      row,
      record: opts.record,
      explicit: opts.explicitReason,
    });
    return { kind: "skipped", description: reviewSkippedStatusDescription(reason), reason };
  }
  if (row.state === "queued") {
    const marker = parseLimitWaitMarker(row.error);
    if (marker) return { kind: "limit", description: reviewLimitWaitDescription(marker) };
    // Another wait took over (for example CI): drop the limit message to
    // plain pending without claiming progress. Only when our record proves
    // the current pending description is the limit wait.
    if (opts.record?.description && isReviewLimitWaitDescription(opts.record.description)) {
      return { kind: "plain" };
    }
    return { kind: "none" };
  }
  // Leased (an early check that has not admitted a model yet): keep the
  // wait exactly as it is.
  return { kind: "none" };
}

/**
 * True when the durable record already shows the desired outcome for
 * this row, so a pass needs no claim and no forge read. Mirrors
 * `recordShowsDesired` in `limit_wait_comment.ts`: a parked limit wait
 * whose confirmed description matches, ordinary pending already
 * confirmed for a resumed row, and the no-write outcomes for a leased
 * early check (or another wait that already took over) are settled as
 * long as no end reason is recorded and no failure retry floor is
 * still pending. A skipped finish is never settled here: its record
 * only disappears after the finish lands.
 */
function recordShowsDesired(
  record: ReviewLimitWaitRecord,
  row: ReviewJobRecord,
  desired: Desired,
  nowMs: number
): boolean {
  if (record.endReason !== null) return false;
  if (record.retryAfterMs != null && record.retryAfterMs > nowMs) return false;
  if (desired.kind === "limit") return record.rowId === row.id && record.description === desired.description;
  if (desired.kind === "running") return record.rowId === row.id && record.description === REVIEW_RUNNING_DESCRIPTION;
  if (desired.kind === "plain")
    return record.rowId === row.id && record.description === REVIEW_PLAIN_PENDING_DESCRIPTION;
  if (desired.kind === "none") return !desired.dropRecord;
  return false;
}

async function hasOtherActiveRowForHead(opts: {
  store: ReviewLimitWaitStoreLike;
  row: ReviewJobRecord;
}): Promise<boolean> {
  if (typeof opts.store.listRowsForNumber !== "function") return false;
  try {
    const rows = await opts.store.listRowsForNumber(opts.row.owner, opts.row.repo, opts.row.prNumber, 50);
    return rows.some(
      (row) =>
        row.id !== opts.row.id &&
        row.kind === "review" &&
        (row.state === "queued" || row.state === "leased") &&
        (row.headSha ?? "").toLowerCase() === (opts.row.headSha ?? "").toLowerCase()
    );
  } catch {
    return true;
  }
}

function resolveNowMs(clock: number | (() => number) | undefined): number {
  return typeof clock === "function" ? clock() : (clock ?? Date.now());
}

/**
 * Reconcile one review row's limit-wait status from its fresh ledger
 * state. Never throws: forge and ledger failures are logged and, when a
 * durable record exists, retried on a later tick.
 */
export async function reconcileReviewLimitWaitForRow(opts: ReconcileReviewLimitWaitOpts): Promise<void> {
  const logger = opts.logger ?? (() => undefined);
  const store = opts.store;
  const { row: snapshot } = opts;
  if (snapshot.kind && snapshot.kind !== "review") return;
  if (!snapshot.headSha || !(snapshot.prNumber > 0)) return;
  const now = (): number => resolveNowMs(opts.nowMs);
  const label = `${snapshot.owner}/${snapshot.repo}#${snapshot.prNumber}@${snapshot.headSha}`;
  const key: ReviewLimitWaitRecordKey = {
    owner: snapshot.owner,
    repo: snapshot.repo,
    prNumber: snapshot.prNumber,
    headSha: snapshot.headSha,
  };

  const freshRow = async (): Promise<ReviewJobRecord> => {
    try {
      const fresh = await store.get(snapshot.id);
      if (fresh) return fresh;
    } catch (err) {
      logger(`review limit wait row read failed ${label}: ${errorMessage(err)}`);
    }
    return snapshot as ReviewJobRecord;
  };

  try {
    await reconcileInner({ ...opts, logger, store, key, freshRow, now });
  } catch (err) {
    logger(`review limit wait reconcile failed ${label}: ${errorMessage(err)}`);
  }
}

async function reconcileInner(
  opts: ReconcileReviewLimitWaitOpts & {
    logger: (message: string) => void;
    store: ReviewLimitWaitStoreLike;
    key: ReviewLimitWaitRecordKey;
    freshRow: () => Promise<ReviewJobRecord>;
    now: () => number;
  }
): Promise<void> {
  const { logger, store, api, key } = opts;
  const notices = reviewLimitWaitNoticesOf(store);
  let row = await opts.freshRow();
  const marker = parseLimitWaitMarker(row.error);
  const label = `${key.owner}/${key.repo}#${key.prNumber}@${key.headSha}`;

  // No durable record store: forge-only pass. Park/resume post from the
  // row snapshot; a skipped finish requires the latest pending to be this
  // row's own limit wait (marker-derived) with no other active row.
  if (!notices) {
    const desired = await computeDesired({ store, row, explicitReason: opts.reason, resumed: opts.resumed });
    await applyForgeOnly({ api, logger, key, row, marker, desired, ownPending: opts.ownPending === true, store });
    return;
  }

  let record: ReviewLimitWaitRecord | undefined;
  try {
    record = await notices.get(key);
  } catch (err) {
    logger(`review limit wait record read failed ${label}: ${errorMessage(err)}`);
    return;
  }

  const parkedLimit = row.state === "queued" && !!marker;
  if (!record && !parkedLimit) {
    // No record: no proven ownership of any pending status. A resumed
    // pass without one does nothing here; the executors' own forge-only
    // running restore covers direct calls that carry the marker.
    if (opts.resumed) return;
    // Untouched or uncertain ownership: a terminal pass with no record
    // never creates a status, except the tick that just parked this row
    // (ownPending) which may finish the running status it posted itself.
    if (!(opts.ownPending && (row.state === "cancelled" || row.state === "skipped"))) return;
  }

  // Settled-record short-circuit: the router tick runs every second, so
  // a parked (or early-check leased) head whose record already shows the
  // desired outcome must return before claiming or reading the forge —
  // otherwise each tick holds the claim (starving a model admission that
  // lands in between, whose confirm is how the record learns "running")
  // and spends a forge status read. A changed description, an end state,
  // or an unelapsed retry floor still takes the claim path below. Park,
  // resume and explicit-end passes are excluded: a park pass must post
  // the limit text over a "running" its own admission posted even when
  // the record already matches, and an end pass must finish the status.
  if (
    record &&
    !opts.ownPending &&
    !opts.resumed &&
    !opts.reason &&
    (row.state === "queued" || row.state === "leased")
  ) {
    const preDesired = await computeDesired({ store, row, record });
    if (recordShowsDesired(record, row, preDesired, opts.now())) return;
  }

  const token = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
  const claimNow = opts.now();
  let claimed: ReviewLimitWaitRecord | undefined;
  try {
    claimed = await notices.claim(key, {
      token,
      nowMs: claimNow,
      expiresAtMs: claimNow + LIMIT_WAIT_CLAIM_TTL_MS,
      ...(record
        ? {}
        : {
            initial: {
              rowId: row.id,
              description: null,
              endReason: null,
              updatedAtMs: claimNow,
            },
          }),
    });
  } catch (err) {
    logger(`review limit wait claim failed ${label}: ${errorMessage(err)}`);
    return;
  }
  if (!claimed) return;
  record = claimed;

  let released = false;
  const release = async (retryAfterMs: number | null): Promise<void> => {
    if (released) return;
    released = true;
    try {
      await notices.release(key, token, retryAfterMs);
    } catch (err) {
      logger(`review limit wait claim release failed ${label}: ${errorMessage(err)}`);
    }
  };
  const retryLater = (): number => opts.now() + LIMIT_WAIT_RETRY_MS;
  const confirm = async (fields: {
    rowId: number | null;
    description: string | null;
    endReason: string | null;
  }): Promise<boolean> => {
    try {
      return await notices.confirm(key, token, { ...fields, updatedAtMs: opts.now() });
    } catch (err) {
      logger(`review limit wait record save failed ${label}: ${errorMessage(err)}`);
      return false;
    }
  };
  const dropRecord = async (): Promise<void> => {
    try {
      await notices.deleteClaimed(key, token);
    } catch (err) {
      logger(`review limit wait record delete failed ${label}: ${errorMessage(err)}`);
    }
    released = true;
  };

  // A newer row already owns this head's record: never overwrite it.
  if (record.rowId != null && record.rowId > row.id) {
    await release(null);
    return;
  }

  // Re-read after claiming: the row may have moved while another process
  // held the claim.
  row = await opts.freshRow();
  const freshMarker = parseLimitWaitMarker(row.error);
  const desired = await computeDesired({
    store,
    row,
    record,
    explicitReason: opts.reason,
    resumed: opts.resumed,
  });

  if (desired.kind === "none") {
    if (desired.dropRecord) await dropRecord();
    else await release(null);
    return;
  }

  // Persist an explicit end reason before any forge attempt so a failed
  // post retries the same finish on a later tick.
  if (desired.kind === "skipped" && opts.reason && record.endReason !== desired.reason) {
    const confirmed = await confirm({
      rowId: record.rowId ?? row.id,
      description: record.description,
      endReason: desired.reason,
    });
    if (!confirmed) {
      await release(null);
      return;
    }
    record = { ...record, endReason: desired.reason };
  }

  const read = await readLatestReviewStatus({ api, owner: key.owner, repo: key.repo, headSha: key.headSha, logger });
  if (read.kind === "failed") {
    await release(retryLater());
    return;
  }
  const latest = read.kind === "ok" ? read.latest : undefined;

  if (latest && latestTakesPrecedence(latest)) {
    await dropRecord();
    return;
  }

  const targetUrl = async (): Promise<string | undefined> =>
    prTargetUrl({
      api,
      owner: key.owner,
      repo: key.repo,
      prNumber: key.prNumber,
      fallback: latest?.target_url,
      logger,
    });

  if (desired.kind === "limit") {
    if (latest && stateOf(latest) === "pending" && (latest.description ?? "").trim() === desired.description) {
      await confirm({ rowId: row.id, description: desired.description, endReason: null });
      await release(null);
      return;
    }
    const posted = await postStatus({
      api,
      owner: key.owner,
      repo: key.repo,
      headSha: key.headSha,
      state: "pending",
      description: desired.description,
      targetUrl: await targetUrl(),
    });
    if (!posted) {
      logger(`review limit wait status post failed ${label}`);
      await release(retryLater());
      return;
    }
    await confirm({ rowId: row.id, description: desired.description, endReason: null });
    await release(null);
    return;
  }

  if (desired.kind === "running") {
    if (latest && stateOf(latest) === "pending" && (latest.description ?? "").trim() === REVIEW_RUNNING_DESCRIPTION) {
      await confirm({ rowId: row.id, description: REVIEW_RUNNING_DESCRIPTION, endReason: null });
      await release(null);
      return;
    }
    const posted = await postStatus({
      api,
      owner: key.owner,
      repo: key.repo,
      headSha: key.headSha,
      state: "pending",
      description: REVIEW_RUNNING_DESCRIPTION,
      targetUrl: await targetUrl(),
    });
    if (!posted) {
      logger(`review running status post failed ${label}`);
      await release(retryLater());
      return;
    }
    await confirm({ rowId: row.id, description: REVIEW_RUNNING_DESCRIPTION, endReason: null });
    await release(null);
    return;
  }

  if (desired.kind === "plain") {
    if (latest && stateOf(latest) === "pending" && isReviewLimitWaitDescription(latest.description)) {
      const posted = await postStatus({
        api,
        owner: key.owner,
        repo: key.repo,
        headSha: key.headSha,
        state: "pending",
        description: REVIEW_PLAIN_PENDING_DESCRIPTION,
        targetUrl: await targetUrl(),
      });
      if (!posted) {
        logger(`review plain pending status post failed ${label}`);
        await release(retryLater());
        return;
      }
      await confirm({ rowId: row.id, description: REVIEW_PLAIN_PENDING_DESCRIPTION, endReason: record.endReason });
    }
    await release(null);
    return;
  }

  // Skipped finish: only this row's own pending status, never a verdict,
  // a hold (handled above), a newer row's pending, or an unattributable one.
  if (!latest) {
    await dropRecord();
    return;
  }
  if (stateOf(latest) !== "pending") {
    await dropRecord();
    return;
  }
  const latestDescription = (latest.description ?? "").trim();
  const markerDescription = freshMarker ? reviewLimitWaitDescription(freshMarker) : undefined;
  const owns =
    opts.ownPending === true ||
    (record.rowId === row.id &&
      ((record.description != null && latestDescription === record.description) ||
        (record.description == null && markerDescription !== undefined && latestDescription === markerDescription))) ||
    (markerDescription !== undefined && latestDescription === markerDescription);
  if (!owns || (await hasOtherActiveRowForHead({ store, row }))) {
    await release(retryLater());
    return;
  }
  const posted = await postStatus({
    api,
    owner: key.owner,
    repo: key.repo,
    headSha: key.headSha,
    state: "warning",
    description: desired.description,
    targetUrl: latest?.target_url,
  });
  if (!posted) {
    logger(`review skipped status post failed ${label}`);
    await release(retryLater());
    return;
  }
  await dropRecord();
}

async function applyForgeOnly(opts: {
  api: ReviewLimitWaitApi;
  logger: (message: string) => void;
  key: ReviewLimitWaitRecordKey;
  row: ReviewJobRecord;
  marker: LimitWaitMarker | undefined;
  desired: Desired;
  ownPending: boolean;
  store: ReviewLimitWaitStoreLike;
}): Promise<void> {
  const { api, logger, key, row, desired } = opts;
  if (desired.kind === "none") return;
  const read = await readLatestReviewStatus({ api, owner: key.owner, repo: key.repo, headSha: key.headSha, logger });
  if (read.kind === "failed") return;
  const latest = read.kind === "ok" ? read.latest : undefined;
  if (latest && latestTakesPrecedence(latest)) return;
  const targetUrl =
    latest?.target_url ??
    (await prTargetUrl({ api, owner: key.owner, repo: key.repo, prNumber: key.prNumber, logger }));
  if (desired.kind === "limit") {
    if (latest && stateOf(latest) === "pending" && (latest.description ?? "").trim() === desired.description) return;
    await postStatus({
      api,
      owner: key.owner,
      repo: key.repo,
      headSha: key.headSha,
      state: "pending",
      description: desired.description,
      targetUrl,
    });
    return;
  }
  if (desired.kind === "running") {
    if (latest && stateOf(latest) === "pending" && (latest.description ?? "").trim() === REVIEW_RUNNING_DESCRIPTION) {
      return;
    }
    await postStatus({
      api,
      owner: key.owner,
      repo: key.repo,
      headSha: key.headSha,
      state: "pending",
      description: REVIEW_RUNNING_DESCRIPTION,
      targetUrl,
    });
    return;
  }
  if (desired.kind === "plain") {
    // Without a record there is no proof the pending limit wait is ours
    // beyond its shape; the marker-derived text decides.
    if (
      latest &&
      stateOf(latest) === "pending" &&
      opts.marker &&
      (latest.description ?? "").trim() === reviewLimitWaitDescription(opts.marker)
    ) {
      await postStatus({
        api,
        owner: key.owner,
        repo: key.repo,
        headSha: key.headSha,
        state: "pending",
        description: REVIEW_PLAIN_PENDING_DESCRIPTION,
        targetUrl,
      });
    }
    return;
  }
  // Skipped (forge-only): finish only a pending that matches this row's
  // marker-derived limit wait, with no other active row on the head.
  if (!latest || stateOf(latest) !== "pending") return;
  const markerDescription = opts.marker ? reviewLimitWaitDescription(opts.marker) : undefined;
  const owns =
    opts.ownPending || (markerDescription !== undefined && (latest.description ?? "").trim() === markerDescription);
  if (!owns) return;
  if (await hasOtherActiveRowForHead({ store: opts.store, row })) return;
  await postStatus({
    api,
    owner: key.owner,
    repo: key.repo,
    headSha: key.headSha,
    state: "warning",
    description: desired.description,
    targetUrl: latest.target_url,
  });
}

/**
 * Arm the tick's model-admitted callback for a review resumed from a
 * limit wait: ordinary pending returns only once a model actually
 * starts, so an early check refused again keeps the limit message and
 * never flashes "running" in between. The durable record naming this
 * row is the ownership proof (leasing itself consumes the limit marker,
 * so the record is how a resumed lease still knows); no record, no arm.
 * Returns whether the row resumed a recorded limit wait, for the
 * executors' own running deferral.
 */
export async function armReviewLimitWaitResume(opts: {
  store: ReviewLimitWaitStoreLike & object;
  api: ReviewLimitWaitApi;
  row: ReconcileReviewLimitWaitOpts["row"];
  logger?: (message: string) => void;
  nowMs?: number | (() => number);
}): Promise<boolean> {
  const key: ReviewLimitWaitRecordKey = {
    owner: opts.row.owner,
    repo: opts.row.repo,
    prNumber: opts.row.prNumber,
    headSha: opts.row.headSha,
  };
  const notices = reviewLimitWaitNoticesOf(opts.store);
  if (!notices) return false;
  let record: ReviewLimitWaitRecord | undefined;
  try {
    record = await notices.get(key);
  } catch {
    return false;
  }
  if (record?.rowId !== opts.row.id) return false;
  setActiveModelAdmittedCallback(async () => {
    await reconcileReviewLimitWaitForRow({ ...opts, resumed: true });
  });
  return true;
}

/**
 * Notice pass right after a limit park settles: re-read the row (the
 * settle may have cancelled it instead of parking) and reconcile its
 * status. Never throws into the tick.
 */
export async function reconcileReviewLimitWaitAfterPark(opts: ReconcileReviewLimitWaitOpts): Promise<void> {
  const logger = opts.logger ?? (() => undefined);
  try {
    const fresh = await opts.store.get(opts.row.id);
    await reconcileReviewLimitWaitForRow({ ...opts, row: fresh ?? opts.row, ownPending: true });
  } catch (err) {
    logger(
      `review limit wait notice failed ${opts.row.owner}/${opts.row.repo}#${opts.row.prNumber}: ${errorMessage(err)}`
    );
  }
}

/**
 * Tick pass over durable records: each claimed record reconciles its row
 * (claim refusal and retry floors keep idle ticks forge-free). Records
 * whose row vanished are dropped.
 */
export async function reconcileReviewLimitWaitOnTick(opts: {
  store: ReviewLimitWaitStoreLike & object;
  api: ReviewLimitWaitApi;
  logger?: (message: string) => void;
  nowMs?: number | (() => number);
}): Promise<void> {
  const logger = opts.logger ?? (() => undefined);
  const notices = reviewLimitWaitNoticesOf(opts.store);
  if (!notices) return;
  let records: ReviewLimitWaitRecord[];
  try {
    records = await notices.list(200);
  } catch (err) {
    logger(`review limit wait tick list failed: ${errorMessage(err)}`);
    return;
  }
  for (const record of records) {
    let row: ReviewJobRecord | undefined;
    try {
      row = record.rowId != null ? await opts.store.get(record.rowId) : undefined;
    } catch (err) {
      logger(
        `review limit wait tick row read failed ${record.owner}/${record.repo}#${record.prNumber}: ${errorMessage(err)}`
      );
      continue;
    }
    if (!row) {
      try {
        await notices.delete({
          owner: record.owner,
          repo: record.repo,
          prNumber: record.prNumber,
          headSha: record.headSha,
        });
      } catch {
        // Best-effort cleanup; the next tick retries.
      }
      continue;
    }
    await reconcileReviewLimitWaitForRow({ store: opts.store, api: opts.api, row, logger, nowMs: opts.nowMs });
  }
}

/**
 * Finish every recorded limit-wait pending status for a closed pull as
 * skipped with "PR closed". Rows without a record are untouched.
 */
export async function finishReviewLimitWaitForClosedPull(opts: {
  store: ReviewLimitWaitStoreLike & object;
  api: ReviewLimitWaitApi;
  owner: string;
  repo: string;
  prNumber: number;
  logger?: (message: string) => void;
  nowMs?: number | (() => number);
}): Promise<void> {
  const logger = opts.logger ?? (() => undefined);
  const notices = reviewLimitWaitNoticesOf(opts.store);
  if (!notices) return;
  let records: ReviewLimitWaitRecord[];
  try {
    records = await notices.list(500);
  } catch (err) {
    logger(`review limit wait close list failed ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`);
    return;
  }
  for (const record of records) {
    if (
      record.owner.toLowerCase() !== opts.owner.toLowerCase() ||
      record.repo.toLowerCase() !== opts.repo.toLowerCase() ||
      record.prNumber !== opts.prNumber ||
      record.rowId == null
    ) {
      continue;
    }
    let row: ReviewJobRecord | undefined;
    try {
      row = await opts.store.get(record.rowId);
    } catch {
      continue;
    }
    if (!row) continue;
    await reconcileReviewLimitWaitForRow({
      store: opts.store,
      api: opts.api,
      row,
      logger,
      nowMs: opts.nowMs,
      reason: "PR closed",
    });
  }
}
