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
 * is left alone. Parking over such a status still retains a settled
 * record naming the parked row: leasing strips the `limit-wait:` marker,
 * so the record is the only durable proof that an early-check lease
 * resumed a limit wait (and must not flash "running" over the verdict
 * or hold while admission is refused again).
 *
 * A durable record (`review_limit_wait_store.ts`) names the owning row and
 * the last confirmed description, claims each head before any forge call,
 * and enforces a five-minute retry floor after failed reads/posts or
 * unclear ownership. A tick whose record already shows the desired
 * outcome for a parked or early-check leased row returns without
 * claiming or reading the forge, so the per-second router poll never
 * spends a status read (or holds the claim admission needs) on a settled
 * head; only a changed description, an end state, or an elapsed retry
 * floor takes the claim path. The tick also resolves each recorded
 * repository's mode at most once a minute per repository (throttled on
 * the store object, so a fresh process rechecks immediately): a parked
 * row cannot lease until its limit reset, so `mode: off` would otherwise
 * never be observed for a repository whose review rows are all parked
 * and its pending status would stay pending until that reset. When the
 * mode is `off`, the same explicit-reason pass `finishReviewLimitWaitsForRepo`
 * uses finishes each recorded wait in that repository as skipped. Only a
 * conclusive settings read finishes a wait this way: a lookup failure (or
 * a tick inside the throttle window) is `unknown`, leaves the status and
 * record alone, and retries in the next window — unlike the job-start
 * gate, which still refuses the job on an owner-file lookup error. An
 * off finish on a still-parked row keeps its record (limit text plus the
 * off end reason), so the next successful check that finds the mode back
 * on can restore the limit text while that skipped status is still the
 * latest; ticks that have not rechecked the mode leave the retained
 * record untouched instead of reviving it on guesswork, and a conclusive
 * `off` recheck likewise leaves a settled retained record (unclaimed, no
 * retry floor, limit text kept) untouched — its skipped finish already
 * landed — while a record still waiting on a retry, or held by a claim,
 * takes the claim path again so a failed finish still lands. A park pass,
 * whose tick posted `running` before the limit refused the first spawn,
 * confirms that running text into the record before posting the limit
 * text, so a later cancellation can finish the running status itself
 * when the wait post never landed — a running pending the record does
 * not show stays unattributable and alone. A CI-taken-over row settled on plain
 * pending still rechecks the ledger each tick (newer commit, newer
 * verdict, closure) so its record finishes or drops instead of going
 * stale in the tick scan. The tick scans every recorded head (like the
 * worker wait-comment tick), never a bounded oldest-first window, so a
 * push, cancellation or closure on the newest recorded head is never
 * starved by older settled records. A plain takeover with no status on
 * the forge drops its record, and one over this row's own running
 * pending posts plain unless another active row owns that pending, so
 * neither loops claim/read/release each tick; any other pending shape
 * retries behind the floor. The retry floor lets a router tick finish
 * a stale status once forge access returns without rerunning the job.
 * Every forge failure is caught:
 * posting a notice never changes attempts, due time or model calls and
 * never fails the job.
 */

import { isCiWaitSkipReason, JUMI_REVIEW_CONTEXT, latestStatuses } from "./ci.ts";
import { isMaintainerHoldPendingDescription, isSuggestionHoldPendingDescription } from "./exhausted_hold.ts";
import { isIndependentReviewRefusal } from "./independent_review.ts";
import { LIMIT_WAIT_UNKNOWN_CAUSE, limitWaitCheckTimeForMarker, limitWaitLimitLabel } from "./limit_wait_text.ts";
import { type LimitWaitMarker, parseLimitWaitMarker, setActiveModelAdmittedCallback } from "./model_run_limit.ts";
import type { Check } from "./ports.ts";
import { REPO_MODE_OFF_REASON, type RepoSettingsFileApi, resolveRepoModeStrict } from "./repo_settings.ts";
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
/** Per-repository floor between tick mode lookups (forge reads). */
const LIMIT_WAIT_MODE_CHECK_MS = 60_000;

interface ReviewLimitWaitModeCheckState {
  lastCheckMsByRepo: Map<string, number>;
}

const modeCheckStates = new WeakMap<object, ReviewLimitWaitModeCheckState>();

function modeCheckStateFor(store: object): ReviewLimitWaitModeCheckState {
  let state = modeCheckStates.get(store);
  if (!state) {
    state = { lastCheckMsByRepo: new Map() };
    modeCheckStates.set(store, state);
  }
  return state;
}

/**
 * Tick mode check for one repository: `off` only when a conclusive
 * settings read resolved to `off`, `not-off` when a conclusive read
 * resolved to any other mode, and `unknown` when this tick made no
 * conclusive read (inside the throttle window, a resolver throw, or a
 * resolver that reports the read failed with `null`). `unknown` leaves
 * an off-finished wait exactly as it is and retries next window; it is
 * never a revival and never a finish. Throttled to one lookup per
 * repository per `LIMIT_WAIT_MODE_CHECK_MS` per store, with the slot
 * taken before the lookup so overlapping ticks do not stampede the
 * forge.
 */
type ReviewLimitWaitModeCheck = "off" | "not-off" | "unknown";

async function reviewLimitWaitRepoModeCheck(opts: {
  store: object;
  resolveRepoMode: (owner: string, repo: string) => Promise<string | null>;
  owner: string;
  repo: string;
  nowMs: number;
  logger: (message: string) => void;
}): Promise<ReviewLimitWaitModeCheck> {
  const state = modeCheckStateFor(opts.store);
  const key = `${opts.owner.toLowerCase()}\0${opts.repo.toLowerCase()}`;
  const last = state.lastCheckMsByRepo.get(key);
  if (last !== undefined && opts.nowMs >= last && opts.nowMs - last < LIMIT_WAIT_MODE_CHECK_MS) return "unknown";
  state.lastCheckMsByRepo.set(key, opts.nowMs);
  try {
    const mode: string | null = await opts.resolveRepoMode(opts.owner, opts.repo);
    if (mode === "off") return "off";
    if (mode === null) return "unknown";
    return "not-off";
  } catch (err) {
    opts.logger(`review limit wait mode check failed ${opts.owner}/${opts.repo}: ${errorMessage(err)}`);
    return "unknown";
  }
}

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
  /**
   * Tick mode check for this row's repository. `not-off` (a conclusive
   * read that found the mode back on) lets a retained off finish revive
   * to the limit text; `unknown` or an absent check leaves a retained
   * off record on a still-parked row untouched until a later window
   * reads the mode again.
   */
  modeOffCheck?: ReviewLimitWaitModeCheck;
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
  const named = / limit$/i.test(cause) ? capitalize(cause) : `${capitalize(cause)} limit`;
  const opening = cause === LIMIT_WAIT_UNKNOWN_CAUSE ? "Waiting on a limit." : `${named}.`;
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

/**
 * True when a status description is a skipped-result terminal rather than
 * a verdict: this module's own "Jumi review skipped: ..." finish (warning
 * on Gitea, mapped to failure on GitHub) and the incomplete / independent
 * refusal failures `statusForResult` posts for skipped results. An ended
 * episode on the same head leaves one of these behind; it must not block
 * the next row's limit-wait or running pending on that head.
 */
function isNonVerdictTerminalDescription(description: string | undefined): boolean {
  if (typeof description !== "string") return false;
  const text = description.trim();
  return (
    text.startsWith("Jumi review skipped:") || text.startsWith("Incomplete review:") || isIndependentReviewRefusal(text)
  );
}

/** Terminal skipped description for a finished pending review status. */
function reviewSkippedStatusDescription(reason: string): string {
  const clean = reason.trim() || "cancelled";
  return fitDescription(`Jumi review skipped: ${clean}`);
}

function isPendingHoldDescription(description: string | undefined): boolean {
  return isMaintainerHoldPendingDescription(description) || isSuggestionHoldPendingDescription(description);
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
 * True when the latest status already carries a real result (a verdict) or
 * a pending merge hold: those always win over any limit-wait notice, so
 * nothing is posted over them. Terminal skipped /
 * incomplete statuses from an ended episode on the same head are not
 * verdicts: they still settle `plain`/`skipped` desired (dropping the
 * record so the applier does not loop on a terminal latest), but a fresh
 * `limit`/`running` desired for a new row on that head posts over them.
 */
function latestTakesPrecedence(latest: Check | undefined, desiredKind: Desired["kind"]): boolean {
  if (!latest) return false;
  if (isPendingHoldDescription(latest.description)) return true;
  const state = stateOf(latest);
  if (!state || state === "pending") return false;
  if ((desiredKind === "limit" || desiredKind === "running") && isNonVerdictTerminalDescription(latest.description)) {
    return false;
  }
  return true;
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
 * pending. A verdict or merge hold is never overwritten (a skipped or
 * incomplete terminal from an ended episode on the same head does not
 * block a fresh start). Best-effort: it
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
    if (latestTakesPrecedence(latest, "running")) return;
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

/**
 * Desired outcome for a CI-taken-over row whose plain pending is already
 * confirmed once. The takeover itself stays settled (plain pending), but
 * the ledger still decides whether the review later ended: a newer
 * same-head verdict drops the record (the verdict owns the status), a
 * closed pull finishes skipped, and a newer commit finishes the old
 * head skipped as superseded. Ledger failures settle for this tick only
 * (back to `none`, rechecked next tick) rather than finishing with a
 * guessed reason, and no forge read happens here, so an unchanged head
 * stays forge-free.
 */
async function plainCiTakeoverDesired(opts: {
  store: ReviewLimitWaitStoreLike;
  row: ReviewJobRecord;
}): Promise<Desired> {
  const { row } = opts;
  const sameHead = (candidate: ReviewJobRecord): boolean =>
    (candidate.headSha ?? "").toLowerCase() === (row.headSha ?? "").toLowerCase();
  let newerDifferentHead = false;
  try {
    if (typeof opts.store.listRowsForNumber === "function") {
      const rows = await opts.store.listRowsForNumber(row.owner, row.repo, row.prNumber, 50);
      if (
        rows.some(
          (candidate) =>
            candidate.id > row.id &&
            candidate.kind === "review" &&
            sameHead(candidate) &&
            (candidate.state === "succeeded" || candidate.state === "failed")
        )
      ) {
        return { kind: "none", dropRecord: true };
      }
      newerDifferentHead = rows.some(
        (candidate) => candidate.id > row.id && candidate.kind === "review" && !sameHead(candidate)
      );
    }
  } catch {
    return { kind: "none" };
  }
  try {
    if (
      typeof opts.store.sits?.isPullClosed === "function" &&
      (await opts.store.sits.isPullClosed(row.owner, row.repo, row.prNumber))
    ) {
      const reason = "PR closed";
      return { kind: "skipped", description: reviewSkippedStatusDescription(reason), reason };
    }
  } catch {
    return { kind: "none" };
  }
  if (newerDifferentHead) {
    const reason = "superseded by newer commit";
    return { kind: "skipped", description: reviewSkippedStatusDescription(reason), reason };
  }
  return { kind: "none" };
}

async function computeDesired(opts: {
  store: ReviewLimitWaitStoreLike;
  row: ReviewJobRecord;
  record?: ReviewLimitWaitRecord;
  explicitReason?: string;
  resumed?: boolean;
  nowMs?: number;
}): Promise<Desired> {
  const { row } = opts;
  if (opts.resumed) {
    if (row.state === "succeeded" || row.state === "failed") return { kind: "none", dropRecord: true };
    return { kind: "running" };
  }
  if (row.state === "succeeded" || row.state === "failed") return { kind: "none", dropRecord: true };
  if (row.state === "cancelled" || row.state === "skipped") {
    // A CI wait skip is not an ending: a parked row that leases at its
    // due time while CI is still pending (or red) settles `skipped` with
    // a CI wait reason before any review runs (the queued CI marker can
    // never replace a limit marker in `review_jobs.ts`). That is another
    // wait taking over, so the limit message drops to plain pending
    // instead of finishing red as "skipped: CI still pending" — unless
    // an explicit/recorded end reason (closure, off) says the review
    // really ended, which still wins below. Once plain pending is
    // confirmed the takeover stays settled, but each tick still runs
    // the cheap ledger checks in `plainCiTakeoverDesired` (newer
    // commit, verdict, closure) so a later end finishes or drops the
    // record instead of leaving the old head pending forever. Without
    // a record, a surviving limit marker is the only proof, and the
    // forge-only applier additionally requires the latest pending to
    // match that marker-derived text before it posts plain.
    if (
      row.state === "skipped" &&
      !opts.explicitReason &&
      !opts.record?.endReason &&
      isCiWaitSkipReason((row as ReviewJobRecord & { resultReason?: string | null }).resultReason)
    ) {
      if (opts.record?.description === REVIEW_PLAIN_PENDING_DESCRIPTION) {
        // A record naming a newer row owns the plain pending now; only
        // this row's own settled record rechecks the ledger for an end.
        if (opts.record.rowId !== row.id) return { kind: "none" };
        return plainCiTakeoverDesired({ store: opts.store, row });
      }
      if (opts.record?.description && isReviewLimitWaitDescription(opts.record.description)) {
        return { kind: "plain" };
      }
      // Park post landed but its confirm failed (record description
      // still null, or still the "running" a resume confirmed before
      // the re-park): this row's record alone identifies the limit
      // wait — a record is only created for this module's limit-wait
      // post — because leasing the parked row has already consumed
      // the `limit-wait:` marker (`resumeLimitWaitError`), so a
      // surviving marker cannot be required here. The applier
      // re-checks the latest pending shape before posting plain.
      if (
        opts.record &&
        opts.record.rowId === row.id &&
        (opts.record.description == null || opts.record.description === REVIEW_RUNNING_DESCRIPTION)
      ) {
        return { kind: "plain" };
      }
      if (!opts.record && parseLimitWaitMarker(row.error)) return { kind: "plain" };
    }
    const reason = await resolveEndReason({
      store: opts.store,
      row,
      record: opts.record,
      explicit: opts.explicitReason,
    });
    return { kind: "skipped", description: reviewSkippedStatusDescription(reason), reason };
  }
  if (row.state === "queued") {
    // An explicit end reason (closure, off mode) finishes a parked
    // queued wait too, not only a cancelled/skipped row: a parked row
    // keeps `leased_until` at its reset time, so it cannot lease (and
    // settle skipped that way) for hours, days or weeks. The applier
    // still keeps a verdict or merge hold untouched and only finishes
    // this row's own pending status.
    if (opts.explicitReason) {
      const reason = opts.explicitReason;
      return { kind: "skipped", description: reviewSkippedStatusDescription(reason), reason };
    }
    const marker = parseLimitWaitMarker(row.error);
    if (marker) return { kind: "limit", description: reviewLimitWaitDescription(marker) };
    // Another wait took over (for example CI): drop the limit message to
    // plain pending without claiming progress. Only when our record proves
    // the current pending description is the limit wait AND the row is
    // really held by that wait — it carries the other wait's marker while
    // `leasedUntil` still gates dispatch. A dispatchable queued row
    // (`leasedUntil` null or past) with no limit marker is instead a
    // release/reclaim requeue of an early-check lease: leasing consumed
    // the `limit-wait:` marker (`resumeLimitWaitError` in
    // `review_jobs.ts`), so the limit wait is still active and its
    // status must stay exactly as it is — posting plain there would
    // flash a second status on an unchanged check time before the retry
    // re-posts the limit text.
    const heldByAnotherWait =
      typeof row.error === "string" &&
      row.error !== "" &&
      row.leasedUntil != null &&
      row.leasedUntil > (opts.nowMs ?? Date.now());
    if (heldByAnotherWait && opts.record?.description && isReviewLimitWaitDescription(opts.record.description)) {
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
    const desired = await computeDesired({
      store,
      row,
      explicitReason: opts.reason,
      resumed: opts.resumed,
      nowMs: opts.now(),
    });
    // Forge-only: no record to confirm against, so ownership is the
    // marker-derived text alone (verified against the latest pending
    // inside the applier), with no other active row on the head.
    const markerDescription = marker ? reviewLimitWaitDescription(marker) : undefined;
    await applyDesired({
      api,
      logger,
      key,
      desired,
      retryLater: () => opts.now() + LIMIT_WAIT_RETRY_MS,
      applier: {
        confirm: async () => true,
        release: async () => undefined,
        dropRecord: async () => undefined,
        // No record store: nothing to retain for a later revival.
        finishSkipped: async () => undefined,
        isPlainTarget: (latestDescription) =>
          markerDescription !== undefined && latestDescription === markerDescription,
        canReplaceRunningWithPlain: async () => !(await hasOtherActiveRowForHead({ store, row })),
        ownsSkipped: async (latest) => {
          const owns =
            opts.ownPending === true ||
            (markerDescription !== undefined && (latest.description ?? "").trim() === markerDescription);
          return owns && !(await hasOtherActiveRowForHead({ store, row }));
        },
        plainEndReason: null,
      },
    });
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

  // Retained off finish: a still-parked row whose record carries the off
  // end reason keeps its skipped status (and the limit text needed to
  // revive it) until a tick conclusively reads the mode back on. An
  // `unknown`/absent check must neither revive it (that would flash the
  // limit text inside the throttle window while the repository may
  // still be off) nor drop the record the revival depends on, so return
  // before any claim or forge read. A conclusive `off` check repeats
  // the same explicit off reason every window; that pass also returns
  // here when the retained record is settled — unclaimed, with no retry
  // floor pending and the limit text kept — because only a landed
  // finish (confirm + clean release in `finishSkipped`) leaves that
  // shape. A record still waiting on a retry (`retryAfterMs` set, due
  // or not) or held by a live/dangling claim (`claimToken` set, e.g. a
  // crash between persisting the end reason and posting) falls through
  // to the claim path, so a failed off finish still retries after an
  // outage instead of being mistaken for landed. Park/resume/other
  // explicit-end passes and `not-off` checks fall through: park and
  // resume confirm their own text, an explicit end finishes or drops,
  // and `not-off` recomputes the limit desired below.
  const retainedOffFinishLanded =
    record != null &&
    record.rowId === row.id &&
    record.claimToken == null &&
    record.retryAfterMs == null &&
    isReviewLimitWaitDescription(record.description ?? undefined);
  if (
    record?.endReason === REPO_MODE_OFF_REASON &&
    row.state === "queued" &&
    (!opts.reason || (opts.reason === REPO_MODE_OFF_REASON && retainedOffFinishLanded)) &&
    !opts.resumed &&
    !opts.ownPending &&
    opts.modeOffCheck !== "not-off"
  ) {
    return;
  }

  // Settled-record short-circuit: the router tick runs every second, so
  // a parked (or early-check leased, or CI-taken-over skipped) head whose record already shows the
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
    (row.state === "queued" || row.state === "leased" || row.state === "skipped")
  ) {
    const preDesired = await computeDesired({ store, row, record, nowMs: opts.now() });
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
      // Admission is one-shot: a resumed pass must confirm "running"
      // even inside an earlier failure's retry floor, or an executor's
      // independent running post leaves the forge ahead of the record
      // and a later cancel cannot attribute that pending status. An
      // active claim still fences (the tick that holds it is short).
      ...(opts.resumed ? { bypassRetryFloor: true } : {}),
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
    nowMs: opts.now(),
  });

  if (desired.kind === "none") {
    if (desired.dropRecord) await dropRecord();
    else await release(null);
    return;
  }

  // Park pass over this tick's own "running" pending: remember it in the
  // record before attempting the limit post, so when that post (or its
  // status read) fails, a later cancellation can still attribute the
  // running pending to this row and finish it as skipped. A running
  // pending the record never showed stays unattributable: ownsSkipped
  // below only accepts the text the record actually confirms.
  if (
    opts.ownPending &&
    desired.kind === "limit" &&
    record.description !== REVIEW_RUNNING_DESCRIPTION &&
    record.description !== desired.description
  ) {
    const confirmed = await confirm({
      rowId: row.id,
      description: REVIEW_RUNNING_DESCRIPTION,
      endReason: record.endReason,
    });
    if (!confirmed) {
      await release(retryLater());
      return;
    }
    record = { ...record, description: REVIEW_RUNNING_DESCRIPTION };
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
      // The record still does not show the end: keep it behind the
      // retry floor instead of releasing cleanly, which would let the
      // per-second tick re-claim it every time.
      await release(retryLater());
      return;
    }
    record = { ...record, endReason: desired.reason };
  }

  // Record-backed application through the shared desired tree: the
  // record names this row and the last confirmed description. Running
  // is confirmed before it is posted (below), so the forge never gets
  // ahead of the record from an admission; limit/plain posts whose
  // confirm failed stay attributable by their shape (see the applier).
  // No other active row on the head may be finished either.
  const markerDescription = freshMarker ? reviewLimitWaitDescription(freshMarker) : undefined;
  await applyDesired({
    api,
    logger,
    key,
    desired,
    retryLater,
    applier: {
      confirm: (description, endReason) => confirm({ rowId: row.id, description, endReason }),
      release,
      dropRecord,
      // An off finish on a still-parked row keeps its record (limit text
      // retained, off end reason set) instead of dropping it: if the
      // mode later reads back on while the row is still parked and the
      // skipped status is still latest, the tick restores the limit
      // text from this record/marker. Every other skipped finish drops
      // the record as before.
      finishSkipped: async (reason, latest, posted) => {
        const retain =
          reason === REPO_MODE_OFF_REASON &&
          row.state === "queued" &&
          (posted || (latest?.description ?? "").trim() === reviewSkippedStatusDescription(reason));
        if (!retain) {
          await dropRecord();
          return;
        }
        const latestText = (latest?.description ?? "").trim();
        const description =
          (latestText && isReviewLimitWaitDescription(latestText) ? latestText : undefined) ??
          (record.description && isReviewLimitWaitDescription(record.description) ? record.description : undefined) ??
          markerDescription ??
          record.description;
        const confirmed = await confirm({ rowId: row.id, description, endReason: reason });
        await release(confirmed ? null : retryLater());
      },
      isPlainTarget: (latestDescription) => isReviewLimitWaitDescription(latestDescription),
      canReplaceRunningWithPlain: async () => !(await hasOtherActiveRowForHead({ store, row })),
      ownsSkipped: async (latest) => {
        const latestDescription = (latest.description ?? "").trim();
        const owns =
          opts.ownPending === true ||
          (markerDescription !== undefined && latestDescription === markerDescription) ||
          (record.rowId === row.id &&
            ((record.description != null && latestDescription === record.description) ||
              (record.description == null &&
                markerDescription !== undefined &&
                latestDescription === markerDescription) ||
              // Limit/plain texts are posted only by this module for
              // the record's row lineage, so they stay attributable
              // even when their confirm failed (record still shows
              // the prior text). "Running" is accepted only through
              // the confirmed-text match above (a resumed pass, or the
              // park pass that confirmed this tick's own running post
              // before its limit post failed): any attempt posts it,
              // so a running pending the record does not show is not
              // ours to claim.
              isReviewLimitWaitDescription(latestDescription) ||
              latestDescription === REVIEW_PLAIN_PENDING_DESCRIPTION));
        return owns && !(await hasOtherActiveRowForHead({ store, row }));
      },
      plainEndReason: record.endReason,
    },
  });
  return;
}

/**
 * Persistence/ownership for one `applyDesired` run. The record-backed
 * path supplies fenced confirm/release/drop plus record-based ownership;
 * the forge-only path (no durable record store) supplies no-ops and
 * marker-based ownership. One shared application tree keeps a status
 * rule change (for example the CI-wait mapping in `computeDesired`)
 * from having to be made twice.
 */
interface DesiredApplier {
  /** Confirm the forge now shows `description` for this row. */
  confirm(description: string | null, endReason: string | null): Promise<boolean>;
  release(retryAfterMs: number | null): Promise<void>;
  dropRecord(): Promise<void>;
  /**
   * A skipped finish for `reason` has landed (`posted`) or the latest
   * status already shows it. The record-backed applier retains the
   * record for an off finish on a still-parked row (revival needs it)
   * and drops it for every other finish; the forge-only applier has
   * no record to retain.
   */
  finishSkipped(reason: string, latest: Check | undefined, posted: boolean): Promise<void>;
  /** Whether a pending description may be replaced by plain pending. */
  isPlainTarget(latestDescription: string): boolean;
  /**
   * Whether a latest "running" pending may be replaced by plain pending:
   * only when no other active row on the head could own that running
   * status. When another row owns it, the takeover drops its record
   * instead of overwriting the running status or looping on it.
   */
  canReplaceRunningWithPlain(): Promise<boolean>;
  /** Whether this row owns the latest pending status for a skipped finish. */
  ownsSkipped(latest: Check): Promise<boolean>;
  /** End reason a plain-pending confirm must preserve (record path only). */
  plainEndReason: string | null;
}

async function applyDesired(opts: {
  api: ReviewLimitWaitApi;
  logger: (message: string) => void;
  key: ReviewLimitWaitRecordKey;
  desired: Desired;
  applier: DesiredApplier;
  retryLater: () => number;
}): Promise<void> {
  const { api, logger, key, desired, applier } = opts;
  if (desired.kind === "none") return;
  const label = `${key.owner}/${key.repo}#${key.prNumber}@${key.headSha}`;
  const read = await readLatestReviewStatus({ api, owner: key.owner, repo: key.repo, headSha: key.headSha, logger });
  if (read.kind === "failed") {
    await applier.release(opts.retryLater());
    return;
  }
  const latest = read.kind === "ok" ? read.latest : undefined;
  if (latest && latestTakesPrecedence(latest, desired.kind)) {
    // Never post over a verdict or pending merge hold. For an active
    // (`limit`/`running`) desired the row stays parked or leased and
    // can be leased again after an early wake, so dropping the record
    // here would lose the only durable limit-resume identity: leasing
    // strips the `limit-wait:` marker, the resume arm would find no
    // record, and the executor would flash "running" over the verdict
    // or hold before admission refuses again and re-parks. Instead
    // settle the record on the desired description (the settled shape
    // `recordShowsDesired` short-circuits ticks on, without a forge
    // read) while posting nothing. A failed confirm keeps the record
    // behind the retry floor rather than dropping it. Terminal
    // (`skipped`/`plain`) desired rows never lease again as a limit
    // wait, so their records still drop.
    if (desired.kind === "limit" || desired.kind === "running") {
      const settledDescription = desired.kind === "limit" ? desired.description : REVIEW_RUNNING_DESCRIPTION;
      const confirmed = await applier.confirm(settledDescription, null);
      await applier.release(confirmed ? null : opts.retryLater());
    } else if (desired.kind === "skipped") {
      // A verdict/hold drops the record; an already-landed off finish on
      // a still-parked row retains it (see the applier), because this
      // terminal is the very skipped status a later `not-off` check may
      // revive from.
      await applier.finishSkipped(desired.reason, latest, false);
    } else {
      await applier.dropRecord();
    }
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
  // A failed confirm after a successful post must not release cleanly:
  // the retry floor makes a later pass take the claim path again (and a
  // cancelled row then finishes via the running/plain ownership below)
  // instead of settling a record that no longer matches the forge.
  const confirmPending = async (description: string, endReason: string | null): Promise<void> => {
    const confirmed = await applier.confirm(description, endReason);
    await applier.release(confirmed ? null : opts.retryLater());
  };
  const isPendingWith = (description: string): boolean =>
    !!latest && stateOf(latest) === "pending" && (latest.description ?? "").trim() === description;

  if (desired.kind === "limit") {
    if (isPendingWith(desired.description)) {
      await confirmPending(desired.description, null);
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
      await applier.release(opts.retryLater());
      return;
    }
    await confirmPending(desired.description, null);
    return;
  }

  if (desired.kind === "running") {
    if (isPendingWith(REVIEW_RUNNING_DESCRIPTION)) {
      await confirmPending(REVIEW_RUNNING_DESCRIPTION, null);
      return;
    }
    // Confirm before posting: an admission whose confirm fails must
    // not leave "running" on the forge ahead of a limit-text record
    // (a later cancel could not attribute that pending). The record
    // being ahead when the post itself fails is safe — the limit
    // text still on the forge stays attributable by shape/marker.
    // The forge-only applier's confirm is a no-op success, so direct
    // executor-style passes still post exactly as before.
    const confirmed = await applier.confirm(REVIEW_RUNNING_DESCRIPTION, null);
    if (!confirmed) {
      await applier.release(opts.retryLater());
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
      await applier.release(opts.retryLater());
      return;
    }
    await applier.release(null);
    return;
  }

  if (desired.kind === "plain") {
    // Already plain on the forge (a plain post whose confirm failed):
    // confirm it without posting a second status.
    if (isPendingWith(REVIEW_PLAIN_PENDING_DESCRIPTION)) {
      await confirmPending(REVIEW_PLAIN_PENDING_DESCRIPTION, applier.plainEndReason);
      return;
    }
    // Nothing on the forge to convert to plain (for example a Pi park
    // whose post failed before the lease consumed its marker): drop the
    // record, mirroring the skipped branch, instead of releasing it
    // cleanly and re-claiming/re-reading the forge on every tick.
    if (!latest) {
      await applier.dropRecord();
      return;
    }
    // A legacy first attempt can leave "running" as the latest pending
    // when the park post that would have replaced it failed (the record
    // still shows null/running). Replace it with plain pending unless
    // another active row on the head owns that running status; then the
    // record drops and that row keeps its status. Settling either way
    // stops the per-tick claim/read/release loop.
    if (isPendingWith(REVIEW_RUNNING_DESCRIPTION)) {
      if (!(await applier.canReplaceRunningWithPlain())) {
        await applier.dropRecord();
        return;
      }
    } else if (!(stateOf(latest) === "pending" && applier.isPlainTarget((latest.description ?? "").trim()))) {
      // Any other pending shape is not provably this row's to convert:
      // leave it alone behind the retry floor rather than releasing
      // cleanly, which would re-claim and re-read the forge every tick
      // while the record still does not show plain pending.
      await applier.release(opts.retryLater());
      return;
    }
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
      await applier.release(opts.retryLater());
      return;
    }
    await confirmPending(REVIEW_PLAIN_PENDING_DESCRIPTION, applier.plainEndReason);
    return;
  }

  // Skipped finish: only this row's own pending status, never a verdict,
  // a hold (handled above), a newer row's pending, or an unattributable one.
  if (!latest || stateOf(latest) !== "pending") {
    await applier.finishSkipped(desired.reason, latest, false);
    return;
  }
  if (!(await applier.ownsSkipped(latest))) {
    await applier.release(opts.retryLater());
    return;
  }
  const posted = await postStatus({
    api,
    owner: key.owner,
    repo: key.repo,
    headSha: key.headSha,
    state: "warning",
    description: desired.description,
    targetUrl: latest.target_url,
  });
  if (!posted) {
    logger(`review skipped status post failed ${label}`);
    await applier.release(opts.retryLater());
    return;
  }
  await applier.finishSkipped(desired.reason, latest, true);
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
 * whose row vanished are dropped. The scan is unbounded (like the
 * worker wait-comment tick): a bounded oldest-first window would starve
 * every newer head forever once settled records pass the cap, so a push,
 * cancellation or closure on a newer head would never finish its
 * pending status. Settled records still short-circuit before any claim
 * or forge read, so the full scan costs ledger reads only — except the
 * throttled per-repository mode lookup below.
 *
 * When `resolveRepoMode` is supplied, each repository with recorded
 * waits is resolved to its mode at most once a minute (see
 * `reviewLimitWaitRepoModeCheck`): a repository whose review rows are
 * all parked on a limit cannot lease a row for the job-start off branch
 * to observe `mode: off`, so without this the pending status would stay
 * pending until the limit reset. A conclusive `off` instead gets the
 * explicit-reason finish for every recorded row, exactly as
 * `finishReviewLimitWaitsForRepo` does when a leased row observes off
 * mode — except a settled retained off record whose finish already
 * landed, which short-circuits before any claim or forge read (see
 * the retained-record pass in `reconcileInner`); a conclusive
 * `not-off` revives a retained off finish on a
 * still-parked row; `unknown` (throttled, unreadable, or no resolver)
 * leaves retained off records untouched and otherwise keeps the
 * ledger-only settled behaviour. Rows without a record stay untouched.
 */
export async function reconcileReviewLimitWaitOnTick(opts: {
  store: ReviewLimitWaitStoreLike & object;
  api: ReviewLimitWaitApi;
  logger?: (message: string) => void;
  nowMs?: number | (() => number);
  /**
   * Repository mode for a recorded wait's repository: `off` finishes
   * waits, any other mode revives a retained off finish, and `null`
   * (or a throw) means the settings could not be read this window.
   */
  resolveRepoMode?: (owner: string, repo: string) => Promise<string | null>;
}): Promise<void> {
  const logger = opts.logger ?? (() => undefined);
  const notices = reviewLimitWaitNoticesOf(opts.store);
  if (!notices) return;
  let records: ReviewLimitWaitRecord[];
  try {
    records = await notices.list();
  } catch (err) {
    logger(`review limit wait tick list failed: ${errorMessage(err)}`);
    return;
  }
  const pairs: Array<{ record: ReviewLimitWaitRecord; row: ReviewJobRecord }> = [];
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
    pairs.push({ record, row });
  }
  if (pairs.length === 0) return;
  const nowMs = resolveNowMs(opts.nowMs);
  const byRepo = new Map<string, { owner: string; repo: string; pairs: typeof pairs }>();
  for (const pair of pairs) {
    const key = `${pair.record.owner.toLowerCase()}\0${pair.record.repo.toLowerCase()}`;
    let group = byRepo.get(key);
    if (!group) {
      group = { owner: pair.record.owner, repo: pair.record.repo, pairs: [] };
      byRepo.set(key, group);
    }
    group.pairs.push(pair);
  }
  for (const group of byRepo.values()) {
    const modeOffCheck: ReviewLimitWaitModeCheck = opts.resolveRepoMode
      ? await reviewLimitWaitRepoModeCheck({
          store: opts.store,
          resolveRepoMode: opts.resolveRepoMode,
          owner: group.owner,
          repo: group.repo,
          nowMs,
          logger,
        })
      : "unknown";
    for (const { row } of group.pairs) {
      await reconcileReviewLimitWaitForRow({
        store: opts.store,
        api: opts.api,
        row,
        logger,
        nowMs: opts.nowMs,
        modeOffCheck,
        ...(modeOffCheck === "off" ? { reason: REPO_MODE_OFF_REASON } : {}),
      });
    }
  }
}

/** Finish the recorded pending status named by each record as skipped. */
async function finishRecordedReviewLimitWaits(opts: {
  store: ReviewLimitWaitStoreLike & object;
  api: ReviewLimitWaitApi;
  records: ReviewLimitWaitRecord[];
  reason: string;
  logger: (message: string) => void;
  nowMs?: number | (() => number);
}): Promise<void> {
  for (const record of opts.records) {
    if (record.rowId == null) continue;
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
      logger: opts.logger,
      nowMs: opts.nowMs,
      reason: opts.reason,
    });
  }
}

/**
 * Finish every recorded limit-wait pending status for a closed pull as
 * skipped with "PR closed". Rows without a record are untouched. The
 * store query is filtered by pull, so older records for other pulls can
 * never push this pull's waits past a bounded scan window.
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
    records = await notices.listForPull(opts.owner, opts.repo, opts.prNumber);
  } catch (err) {
    logger(`review limit wait close list failed ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`);
    return;
  }
  await finishRecordedReviewLimitWaits({
    store: opts.store,
    api: opts.api,
    records,
    reason: "PR closed",
    logger,
    nowMs: opts.nowMs,
  });
}

/**
 * Repository mode off: finish every recorded limit-wait pending status
 * in the repository as skipped with `reason`, mirroring
 * `finishLimitWaitCommentsForRepo` for worker waits. A parked review
 * row stays queued until its limit reset (its `leased_until` is the due
 * time), so finishing only the row that happens to lease under off mode
 * would leave every other parked wait pending until that reset. Rows
 * without a record are untouched, so an untouched review gets no status.
 * For the off reason this finish is strict-gated here, so every caller
 * (engine and worker off branches alike) gets the same rule: the waits
 * finish only when a fresh settings read conclusively resolves to `off`
 * (inherited mode included); a failed read leaves every status and
 * record alone for the tick's next window, even though the calling
 * branch still refuses its own job on an owner-file lookup error.
 * Never throws into the tick that observed off mode.
 */
export async function finishReviewLimitWaitsForRepo(opts: {
  store: ReviewLimitWaitStoreLike & object;
  api: ReviewLimitWaitApi;
  owner: string;
  repo: string;
  reason: string;
  logger?: (message: string) => void;
  nowMs?: number | (() => number);
  /**
   * The row whose tick observed the end reason. Only used when the store
   * carries no record ledger: there is nothing to scan, so just that
   * row's own pending status can finish (forge-only ownership rules).
   */
  row?: ReconcileReviewLimitWaitOpts["row"];
}): Promise<void> {
  const logger = opts.logger ?? (() => undefined);
  if (opts.reason === REPO_MODE_OFF_REASON) {
    const mode = await resolveRepoModeStrict(
      opts.api as unknown as RepoSettingsFileApi,
      opts.owner,
      opts.repo,
      logger
    ).catch(() => null);
    if (mode !== "off") {
      logger(`review limit wait off finish deferred ${opts.owner}/${opts.repo}: settings not conclusively off`);
      return;
    }
  }
  const notices = reviewLimitWaitNoticesOf(opts.store);
  if (!notices) {
    if (opts.row) {
      await reconcileReviewLimitWaitForRow({
        store: opts.store,
        api: opts.api,
        row: opts.row,
        logger,
        nowMs: opts.nowMs,
        reason: opts.reason,
      });
    }
    return;
  }
  let records: ReviewLimitWaitRecord[];
  try {
    records = await notices.listForRepo(opts.owner, opts.repo);
  } catch (err) {
    logger(`review limit wait off list failed ${opts.owner}/${opts.repo}: ${errorMessage(err)}`);
    return;
  }
  await finishRecordedReviewLimitWaits({
    store: opts.store,
    api: opts.api,
    records,
    reason: opts.reason,
    logger,
    nowMs: opts.nowMs,
  });
}
