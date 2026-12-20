/**
 * Idempotent top-level verdict + status recovery for Pi model reviews on
 * both forges (jumi#1218, jumi#1382, jumi#1384).
 *
 * A completed Pi review can reach the forge before Jumi holds a durable
 * result: a lost POST response or an interrupted settlement leaves a visible
 * verdict while the row retries publication or inference. This module makes
 * the accepted outcome durable first (callers persist before any forge
 * write) and lets a later recovery reuse that outcome, publishing only the
 * effects that are still missing.
 *
 * Scope is deliberately narrow:
 * - Pi model reviews only (`harnessMode === "pi"`) on either forge.
 *   Legacy rows keep the existing blind-republish path untouched.
 * - Top-level verdict (submitted pull review or fallback issue comment) and
 *   its verdict status (`jumi/opencode-review` commit status) only. Inline
 *   handling, carry, worker publication and follow-up decisions are
 *   preserved as-is.
 * - Attribution is strict: marker + exact head SHA + bot author + runner
 *   stamp + matching `jumi-check` state and effective status description. A
 *   pending CI status, an empty inline container, another author's artifact,
 *   or another review's green status never acknowledges this review. A
 *   pending merge-hold status acknowledges this review only when the saved
 *   outcome expects `pending`, or an attributable pending hold for this
 *   exact row is on the forge. Historical rows without the new durable
 *   evidence stay readable but their ambiguous artifacts are never claimed.
 * - An unknown forge response alone never authorizes a fallback comment or
 *   another POST: only a confirmed review rejection (self-review) may use
 *   the existing fallback path. When ownership, head, or prior effects
 *   cannot be established, recovery withholds all verdict writes and
 *   handoff, reports the reason, and throws so the existing bounded
 *   reclaim path (expire / bounded retry) applies. Cancellation or a
 *   superseded owner starts no further writes. Already accepted effects
 *   stay on the forge.
 */

import {
  piRecoveryEffectiveDescription,
  piRecoveryForgeDescription,
  piRecoveryPendingHold,
  piRecoveryTruncatedDescription,
} from "./pi_recovery_description.ts";
import { resolvePiRecoveryOutcome } from "./pi_recovery_expected.ts";
import { findPiRecoveryStatus, findPiRecoveryVerdict } from "./pi_review_effects.ts";
import type { ReviewApi, ReviewResult } from "./review.ts";
import {
  INCOMPLETE_NO_FINDINGS_REASON,
  type PublishedReviewOutcome,
  postedStatusOfOutcome,
  truncatedStatusDescription,
} from "./review_effective.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import type { SkipLatchStore } from "./skip_latches.ts";
import { errorMessage } from "./util/error.ts";

/**
 * True when this row is eligible for Pi verdict/status recovery on either
 * forge: a Pi-harness review row with a durable markdown outcome. Legacy
 * rows and rows without a durable outcome keep the existing paths
 * untouched.
 */
export function isPiRecoveryRow(row: Pick<ReviewJobRecord, "harnessMode" | "resultMarkdown">): boolean {
  if ((row.harnessMode ?? "legacy") !== "pi") return false;
  if (!row.resultMarkdown) return false;
  return true;
}

export interface PiRecoveryAttribution {
  verdict?: { kind: "review" | "comment"; id: number };
  status?: { id?: number; state: string; description?: string };
  /** Effective outcome used to recognize this recovery (saved or freshly derived). */
  outcome?: PublishedReviewOutcome;
}

/**
 * Verify the recovery still owns the row and the row is still leased to the
 * expected publisher. Throws when ownership cannot be established, the
 * lease moved, or a cancel arrived: callers must withhold all verdict
 * writes, report the reason, and use the existing bounded recovery.
 */
export async function assertPiRecoveryOwnership(
  store: ReviewJobStore,
  row: Pick<ReviewJobRecord, "id" | "leasedBy">
): Promise<ReviewJobRecord> {
  let fresh: ReviewJobRecord | undefined;
  try {
    fresh = await store.get(row.id);
  } catch (err) {
    throw new Error(`pi recovery ownership unreadable for row ${row.id}: ${errorMessage(err)}`);
  }
  if (!fresh) throw new Error(`pi recovery ownership unknown for row ${row.id}: row missing`);
  if (fresh.state !== "leased")
    throw new Error(`pi recovery withholds writes for row ${row.id}: row is ${fresh.state}`);
  if (row.leasedBy != null && fresh.leasedBy !== row.leasedBy) {
    throw new Error(`pi recovery withholds writes for row ${row.id}: superseded owner`);
  }
  if (!fresh.leasedBy) throw new Error(`pi recovery withholds writes for row ${row.id}: lease not held`);
  let cancelled = false;
  try {
    cancelled = await store.isCancelRequested(row.id).catch(() => fresh?.cancelRequested ?? false);
  } catch {
    cancelled = fresh.cancelRequested ?? false;
  }
  if (cancelled || fresh.cancelRequested) {
    throw new Error(`pi recovery withholds writes for row ${row.id}: cancel requested`);
  }
  return fresh;
}

/**
 * Verify the PR head still names this review's exact head. Throws when the
 * head moved or the read is inconclusive: the stale publisher must not
 * write. By default also throws when the PR is closed/merged (a pending
 * write needs an open PR). Pass `{ requireOpen: false }` when no write is
 * needed: a merged/closed PR still counts as done when the exact head
 * matches, so both-present recovery reports `posted` after automerge/user
 * merge instead of throwing. Already accepted effects stay on the forge;
 * callers use the existing bounded recovery.
 */
export async function assertPiRecoveryHead(
  api: ReviewApi,
  row: Pick<ReviewJobRecord, "owner" | "repo" | "prNumber" | "headSha" | "id">,
  options?: { requireOpen?: boolean }
): Promise<{ title?: string; body?: string | null; head?: { ref?: string } }> {
  let pr: {
    title?: string;
    body?: string | null;
    head: { sha: string; ref?: string };
    state: string;
    merged?: boolean;
  };
  try {
    pr = await api.getPR(row.owner, row.repo, row.prNumber);
  } catch (err) {
    throw new Error(`pi recovery head unreadable for row ${row.id}: ${errorMessage(err)}`);
  }
  const current = pr.head?.sha;
  if (typeof current !== "string" || !current) {
    throw new Error(`pi recovery head unreadable for row ${row.id}: missing head`);
  }
  if (current !== row.headSha) {
    throw new Error(`pi recovery withholds writes for row ${row.id}: head moved ${row.headSha} -> ${current}`);
  }
  if (options?.requireOpen === false) {
    return { title: pr.title, body: pr.body, head: pr.head };
  }
  const state = (pr as { state?: string }).state;
  const merged = (pr as { merged?: boolean }).merged;
  if (merged === true || (typeof state === "string" && state !== "open")) {
    throw new Error(`pi recovery withholds writes for row ${row.id}: PR is ${merged === true ? "merged" : state}`);
  }
  return { title: pr.title, body: pr.body, head: pr.head };
}

/**
 * Settle an incomplete-no-findings outcome whose failure status is already
 * attributable: the publisher posts no verdict for this outcome, so a
 * present status means recovery is done. Returns the skipped result, or
 * undefined when the caller should publish the missing status. Throws on
 * a moved/unreadable head (exact-head check only; no write is needed).
 */
export async function settlePiIncompleteNoFindings(opts: {
  api: ReviewApi;
  row: Pick<ReviewJobRecord, "owner" | "repo" | "prNumber" | "headSha" | "id">;
  logger: (message: string) => void;
  outcome: PublishedReviewOutcome | undefined;
  statusPresent: boolean;
}): Promise<ReviewResult | undefined> {
  if (!opts.outcome?.incompleteNoFindings || !opts.statusPresent) return undefined;
  try {
    await assertPiRecoveryHead(opts.api, opts.row, { requireOpen: false });
  } catch (err) {
    opts.logger(errorMessage(err));
    throw err;
  }
  opts.logger(`pi recovery row ${opts.row.id} incomplete-no-findings status already published: no further writes`);
  return { status: "skipped", reason: INCOMPLETE_NO_FINDINGS_REASON };
}

/**
 * Full attribution read for one logical Pi review on one exact head.
 * Throws on any inconclusive read so callers withhold blind POSTs.
 */
export async function readPiRecoveryAttribution(opts: {
  api: ReviewApi;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  botUsername: string;
  runner: string | null | undefined;
  markdown: string;
  rowId: number | string;
  previousFindings?: readonly string[];
  reviewRound?: number;
  savedOutcome?: PublishedReviewOutcome | null;
  blockingQuestionAuthors?: readonly string[];
  trustedSenderLogins?: readonly string[];
  automergeEnabled?: boolean;
  skipLatches?: SkipLatchStore;
  forgeKind?: string | null;
  log?: ((message: string) => void) | undefined;
}): Promise<PiRecoveryAttribution> {
  let outcome = opts.savedOutcome ?? undefined;
  if (!outcome) {
    outcome = await resolvePiRecoveryOutcome({
      api: opts.api,
      owner: opts.owner,
      repo: opts.repo,
      prNumber: opts.prNumber,
      rowId: opts.rowId,
      markdown: opts.markdown,
      runner: opts.runner,
      ...(opts.previousFindings ? { previousFindings: opts.previousFindings } : {}),
      ...(opts.reviewRound !== undefined ? { reviewRound: opts.reviewRound } : {}),
      ...(opts.blockingQuestionAuthors ? { blockingQuestionAuthors: opts.blockingQuestionAuthors } : {}),
      ...(opts.trustedSenderLogins ? { trustedSenderLogins: opts.trustedSenderLogins } : {}),
      botUsername: opts.botUsername,
      automergeEnabled: opts.automergeEnabled,
      skipLatches: opts.skipLatches,
      log: opts.log,
    });
  }
  // Verdict trailer state and final posted status state differ when a hold
  // posts `pending`: the verdict stays success/failure, the status is the
  // hold. The incomplete-no-findings outcome posts no verdict at all.
  let expectedState: "success" | "failure" | undefined;
  let expectedStatusState: "success" | "failure" | "pending" | undefined;
  let expectedTruncated: string | undefined;
  let skipVerdictSearch = false;
  if (outcome) {
    expectedState = outcome.state;
    expectedStatusState = postedStatusOfOutcome(outcome).state;
    expectedTruncated = piRecoveryForgeDescription(outcome.statusDescription, opts.forgeKind);
    skipVerdictSearch = outcome.incompleteNoFindings === true;
    if (skipVerdictSearch) expectedState = undefined;
  } else {
    // `resolvePiRecoveryOutcome` returns undefined only for an incomplete
    // verdict: no effective state/description exists to expect, so the
    // attribution searches below run with both undefined (unchanged).
    const effective = piRecoveryEffectiveDescription(opts.markdown);
    expectedState = effective.state;
    expectedStatusState = effective.state;
    expectedTruncated = piRecoveryTruncatedDescription(effective.reason);
  }
  const attributionRunner = outcome?.runner ?? opts.runner;
  const verdict = skipVerdictSearch
    ? undefined
    : await findPiRecoveryVerdict({
        api: opts.api,
        owner: opts.owner,
        repo: opts.repo,
        prNumber: opts.prNumber,
        headSha: opts.headSha,
        botUsername: opts.botUsername,
        runner: attributionRunner,
        expectedState,
        rowId: opts.rowId,
      });
  let effectiveStatus = await findPiRecoveryStatus({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    headSha: opts.headSha,
    expectedState: expectedStatusState,
    expectedReason: expectedTruncated,
    rowId: opts.rowId,
  });
  // No-saved-outcome rows: a freshly derived outcome reads the one-hold
  // latch live, so a first attempt that already consumed it derives plain
  // success even though its pending hold reached the forge. An attributable
  // pending hold for this exact row (never a placeholder, unrelated CI, or
  // an earlier row) restores the pending expectation instead of an early
  // green. A saved outcome is authoritative and never overridden here.
  if (
    !opts.savedOutcome &&
    outcome &&
    !effectiveStatus &&
    !outcome.incompleteNoFindings &&
    outcome.state === "success" &&
    postedStatusOfOutcome(outcome).state === "success"
  ) {
    const hold = piRecoveryPendingHold(outcome);
    if (hold) {
      const holdStatus = await findPiRecoveryStatus({
        api: opts.api,
        owner: opts.owner,
        repo: opts.repo,
        headSha: opts.headSha,
        expectedState: "pending",
        expectedReason: piRecoveryForgeDescription(truncatedStatusDescription(hold.description), opts.forgeKind),
        rowId: opts.rowId,
      });
      if (holdStatus) {
        outcome = {
          ...outcome,
          postedState: "pending",
          postedDescription: hold.description,
          statusDescription: truncatedStatusDescription(hold.description),
          ...(hold.suggestion ? { suggestionHoldPending: true } : {}),
        };
        effectiveStatus = holdStatus;
      }
    }
  }
  const out: PiRecoveryAttribution = {};
  if (verdict) out.verdict = verdict;
  if (effectiveStatus)
    out.status = {
      ...(effectiveStatus.id !== undefined ? { id: effectiveStatus.id } : {}),
      state: String(effectiveStatus.state ?? effectiveStatus.status ?? ""),
      ...(effectiveStatus.description !== undefined ? { description: effectiveStatus.description } : {}),
    };
  if (outcome !== undefined) out.outcome = outcome;
  return out;
}
