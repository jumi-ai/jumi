/**
 * Pi persisted-outcome publication with idempotent verdict/status recovery
 * (jumi#1218). Reuses the durable outcome saved before the first verdict
 * write and publishes only the effects still missing.
 */

import type { ServiceConfig } from "./config.ts";
import {
  assertPiRecoveryHead,
  assertPiRecoveryOwnership,
  readPiRecoveryAttribution,
  settlePiIncompleteNoFindings,
} from "./pi_review_recovery.ts";
import type { ReviewApi, ReviewResult } from "./review.ts";
import { publishReviewResult } from "./review.ts";
import { type PublishedReviewOutcome, parsePublishedReviewOutcome } from "./review_effective.ts";
import { outcomeMaintainerHold } from "./review_escalations.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { consumeSuggestionHoldOrThrow, suggestionHoldLatchKey } from "./suggestion_hold.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Publish a durable Pi review outcome idempotently.
 *
 * - Verifies current ownership (when a store is available) and reads the
 *   attributable effects before any forge write. A cancelled, failed, or
 *   skipped row throws so the caller withholds writes/handoff and uses
 *   bounded recovery (never reported as posted/success, never starting
 *   follow-up work). An already succeeded row reports posted only after
 *   the attributable verdict and status are both confirmed on the forge;
 *   otherwise it throws instead of claiming success or writing. A
 *   superseded owner, cancel, moved head, or unreadable head throws so the
 *   caller withholds writes/handoff and uses bounded recovery.
 * - When both attributable effects are present no write is needed, so only
 *   the exact head SHA is required: a merged/closed PR still reports
 *   posted (automerge/user merge between the POSTs and the recovery read).
 *   A pending write still requires an open PR, so a merged/closed head
 *   with a missing effect throws and withholds writes.
 * - Reads the attributable top-level verdict (review or fallback comment)
 *   and verdict status. Inconclusive reads throw: no blind POST, no
 *   successful settlement, no worker handoff.
 * - Publishes only missing effects via `publishReviewResult` with
 *   `skipTopVerdict`/`skipStatus` plus `strictReviewFallback` (an ambiguous
 *   review POST never authorizes a fallback comment or another POST; a
 *   confirmed self-review rejection still lands via the COMMENT review).
 */
export async function publishPiPersistedReview(
  api: ReviewApi,
  config: ServiceConfig,
  row: ReviewJobRecord,
  logger: (message: string) => void,
  store?: ReviewJobStore
): Promise<ReviewResult> {
  const markdown = row.resultMarkdown ?? "";
  if (!markdown) {
    throw new Error(`pi recovery withholds writes for row ${row.id}: no durable outcome`);
  }
  const settleClaim = async (held: boolean): Promise<void> => {
    if (!store) return;
    await store.escalations.settleClaim({
      owner: row.owner,
      repo: row.repo,
      prNumber: row.prNumber,
      headSha: row.headSha,
      reviewJobId: row.id,
      outcome: held ? "hold" : "release",
    });
  };
  let savedOutcome = parsePublishedReviewOutcome(row.recoveryOutcome);
  let ownerToken: string | null = row.leasedBy;
  const attributionBase = {
    api,
    owner: row.owner,
    repo: row.repo,
    prNumber: row.prNumber,
    headSha: row.headSha,
    botUsername: config.botUsername,
    runner: row.resultRunner ?? null,
    markdown,
    rowId: row.id,
    automergeEnabled: config.automergeEnabled,
    skipLatches: store?.skipLatches,
    forgeKind: config.forge,
    log: logger,
  };
  // Both-effects-present recovery short-circuits the publisher, so a
  // hold whose pending POST committed but whose reply (and latch
  // consumption) was lost is consumed here instead: the attributable
  // pending status on the forge is the evidence the hold was accepted.
  const consumeRecoveredSuggestionHold = async (
    holdOutcome: PublishedReviewOutcome | undefined,
    headPr: { title?: string; body?: string | null; head?: { ref?: string } }
  ): Promise<void> => {
    const latchStore = store?.skipLatches;
    if (!latchStore || !holdOutcome?.suggestionHoldPending) return;
    // No early return on a non-positive count: while the latch is still
    // open, the shared consume throws and withholds settlement for bounded
    // recovery instead of reporting `posted` with a hold no release path
    // can ever settle. An already consumed latch stays a no-op there, so
    // replays after a correct consumption are unaffected.
    await consumeSuggestionHoldOrThrow(
      latchStore,
      suggestionHoldLatchKey(row.owner, row.repo, headPr, row.prNumber),
      row.headSha,
      holdOutcome.suggestionPosted ?? 0,
      `row ${row.id}`,
      logger
    );
  };
  // One advisory lookup + attribution assembly for both branches below.
  // Lazy (not eager above the store read) so a `savedOutcome` refreshed
  // from the fresh row still skips the history read, and cached so a
  // second call reuses the same inputs instead of re-reading history.
  let advisoryInputs: { previousFindings?: string[]; reviewRound?: number } = {};
  let advisoryResolved = false;
  const readAttribution = async () => {
    if (!savedOutcome && !advisoryResolved) {
      const { resolveSavedOutcomeAdvisoryInputs } = await import("./server_recovery.ts");
      try {
        advisoryInputs = await resolveSavedOutcomeAdvisoryInputs(api, row, config.botUsername, { strict: true });
        advisoryResolved = true;
      } catch (err) {
        // Inconclusive history read: no blind POST, no settlement, no handoff.
        logger(errorMessage(err));
        throw err;
      }
    }
    try {
      return await readPiRecoveryAttribution({
        ...attributionBase,
        ...(savedOutcome ? { savedOutcome } : {}),
        ...(!savedOutcome && config.blockingQuestionAuthors
          ? { blockingQuestionAuthors: config.blockingQuestionAuthors }
          : {}),
        ...(!savedOutcome && config.trustedSenderLogins ? { trustedSenderLogins: config.trustedSenderLogins } : {}),
        ...(advisoryInputs.previousFindings ? { previousFindings: advisoryInputs.previousFindings } : {}),
        ...(advisoryInputs.reviewRound !== undefined ? { reviewRound: advisoryInputs.reviewRound } : {}),
      });
    } catch (err) {
      // Inconclusive forge read: no blind POST, no settlement, no handoff.
      logger(errorMessage(err));
      throw err;
    }
  };
  if (store) {
    let fresh: ReviewJobRecord | undefined;
    try {
      fresh = await store.get(row.id);
    } catch (err) {
      logger(`pi recovery ownership unreadable for row ${row.id}: ${errorMessage(err)}`);
      throw new Error(`pi recovery withholds writes for row ${row.id}: ownership unreadable`);
    }
    // A valid outcome saved on the freshly read row is authoritative,
    // including one a concurrent attempt saved after the caller's
    // snapshot: it determines the verdict/status under changed or
    // unavailable policy and is never re-derived (jumi#1443).
    if (fresh) {
      const freshOutcome = parsePublishedReviewOutcome(fresh.recoveryOutcome);
      if (freshOutcome) savedOutcome = freshOutcome;
    }
    if (fresh && (fresh.state === "failed" || fresh.state === "cancelled" || fresh.state === "skipped")) {
      // A concurrently cancelled/failed/skipped row never reports success:
      // withhold writes/handoff so the caller uses bounded recovery and
      // never maps this to `succeeded` or starts follow-up work.
      const message = `pi recovery withholds writes for row ${row.id}: row is ${fresh.state}`;
      logger(message);
      throw new Error(message);
    }
    if (fresh && fresh.state === "succeeded") {
      // Repeating recovery after completion adds nothing, but only when
      // both attributable effects are confirmed on the forge. The lease is
      // already released, so ownership cannot be asserted here. Read the
      // effects first: when both are present no write is needed, so only
      // the exact head SHA is required and a merged/closed PR still
      // reports posted. A missing effect still needs the full open-PR
      // gate below before withholding.
      const done = await readAttribution();
      if (done.verdict !== undefined && done.status !== undefined) {
        let headPr: Awaited<ReturnType<typeof assertPiRecoveryHead>>;
        try {
          headPr = await assertPiRecoveryHead(api, row, { requireOpen: false });
        } catch (err) {
          logger(errorMessage(err));
          throw err;
        }
        await consumeRecoveredSuggestionHold(done.outcome, headPr);
        logger(`pi recovery row ${row.id} already succeeded: no further writes`);
        return { status: "posted" };
      }
      try {
        await assertPiRecoveryHead(api, row);
      } catch (err) {
        logger(errorMessage(err));
        throw err;
      }
      const message = `pi recovery withholds writes for row ${row.id}: row is succeeded without both attributable effects`;
      logger(message);
      throw new Error(message);
    }
    try {
      const fresh = await assertPiRecoveryOwnership(store, row);
      ownerToken = fresh.leasedBy ?? ownerToken;
    } catch (err) {
      logger(errorMessage(err));
      throw err;
    }
  }
  // Attribution before the open-PR gate: both-present needs no writes, so
  // only the exact head SHA is required (merged/closed still posted). A
  // missing effect requires the full open-PR gate before any write.
  const attribution = await readAttribution();
  const outcome: PublishedReviewOutcome | undefined = savedOutcome ?? attribution.outcome;
  if (!savedOutcome && outcome && store && ownerToken && typeof store.saveRecoveryOutcome === "function") {
    try {
      await store.saveRecoveryOutcome(row.id, ownerToken, outcome);
    } catch (err) {
      const message = `pi recovery withholds writes for row ${row.id}: outcome not durable: ${errorMessage(err)}`;
      logger(message);
      throw new Error(message);
    }
  }

  const verdictPresent = attribution.verdict !== undefined;
  const statusPresent = attribution.status !== undefined;
  const incompleteNoFindings = await settlePiIncompleteNoFindings({ api, row, logger, outcome, statusPresent });
  if (incompleteNoFindings) {
    await settleClaim(false);
    return incompleteNoFindings;
  }
  if (verdictPresent && statusPresent) {
    let headPr: Awaited<ReturnType<typeof assertPiRecoveryHead>>;
    try {
      headPr = await assertPiRecoveryHead(api, row, { requireOpen: false });
    } catch (err) {
      logger(errorMessage(err));
      throw err;
    }
    await consumeRecoveredSuggestionHold(outcome, headPr);
    await settleClaim(outcome ? outcomeMaintainerHold(outcome) : false);
    logger(
      `pi recovery row ${row.id} already published (${attribution.verdict?.kind} ${attribution.verdict?.id}, status ${attribution.status?.state}): no further writes`
    );
    return { status: "posted" };
  }
  try {
    await assertPiRecoveryHead(api, row);
  } catch (err) {
    logger(errorMessage(err));
    throw err;
  }
  if (verdictPresent) {
    logger(`pi recovery row ${row.id} verdict present, publishing missing status`);
  } else if (statusPresent) {
    logger(`pi recovery row ${row.id} status present, publishing missing verdict`);
  } else {
    logger(`pi recovery row ${row.id} publishing durable outcome (no attributable effects yet)`);
  }

  const previousFindings = advisoryInputs.previousFindings;
  const reviewRound = advisoryInputs.reviewRound;

  return await publishReviewResult({
    api,
    owner: row.owner,
    repo: row.repo,
    prNumber: row.prNumber,
    expectedHeadSha: row.headSha,
    botUsername: config.botUsername,
    blockingQuestionAuthors: config.blockingQuestionAuthors,
    automergeRepos: config.automergeRepos,
    ...(store ? { skipLatches: store.skipLatches } : {}),
    ...(store ? { escalationClaims: store.escalations } : {}),
    reviewJobId: row.id,
    home: config.home,
    automergeEnabled: config.automergeEnabled,
    trustedSenderLogins: config.trustedSenderLogins,
    resultMarkdown: row.resultMarkdown,
    resultRunner: outcome?.runner ?? row.resultRunner,
    ...(outcome !== undefined ? { savedOutcome: outcome } : {}),
    resultReason: row.resultReason,
    error: row.error,
    logger,
    ...(previousFindings ? { previousFindings } : {}),
    ...(reviewRound !== undefined ? { reviewRound } : {}),
    meta: {
      webhookSecret: config.webhookSecret,
      giteaUrl: config.giteaUrl,
      ...(config.forgeIdentity ? { forgeIdentity: config.forgeIdentity } : {}),
      jobId: `row-${row.id}`,
      ...((row as { resultJson?: unknown }).resultJson
        ? {
            record: (row as { resultJson?: import("./review_verdict_store.ts").ReviewRecord })
              .resultJson as import("./review_verdict_store.ts").ReviewRecord,
            exactText: true as const,
          }
        : { exactText: false as const }),
    },
    ...(verdictPresent ? { skipTopVerdict: true as const } : {}),
    ...(statusPresent ? { skipStatus: true as const } : {}),
    reviewRowId: row.id,
    strictReviewFallback: true,
  });
}
