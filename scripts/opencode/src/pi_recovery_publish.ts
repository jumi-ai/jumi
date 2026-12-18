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
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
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
    log: logger,
  };
  if (store) {
    let fresh: ReviewJobRecord | undefined;
    try {
      fresh = await store.get(row.id);
    } catch (err) {
      logger(`pi recovery ownership unreadable for row ${row.id}: ${errorMessage(err)}`);
      throw new Error(`pi recovery withholds writes for row ${row.id}: ownership unreadable`);
    }
    if (!savedOutcome && fresh) savedOutcome = parsePublishedReviewOutcome(fresh.recoveryOutcome);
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
      let advisoryDone: { previousFindings?: string[]; reviewRound?: number } = {};
      if (!savedOutcome) {
        const { resolveSavedOutcomeAdvisoryInputs: resolveAdvisoryDone } = await import("./server_recovery.ts");
        try {
          advisoryDone = await resolveAdvisoryDone(api, row, config.botUsername, { strict: true });
        } catch (err) {
          logger(errorMessage(err));
          throw err;
        }
      }
      let done: Awaited<ReturnType<typeof readPiRecoveryAttribution>>;
      try {
        done = await readPiRecoveryAttribution({
          ...attributionBase,
          ...(savedOutcome ? { savedOutcome } : {}),
          ...(!savedOutcome && config.blockingQuestionAuthors
            ? { blockingQuestionAuthors: config.blockingQuestionAuthors }
            : {}),
          ...(!savedOutcome && config.trustedSenderLogins ? { trustedSenderLogins: config.trustedSenderLogins } : {}),
          ...(advisoryDone.previousFindings ? { previousFindings: advisoryDone.previousFindings } : {}),
          ...(advisoryDone.reviewRound !== undefined ? { reviewRound: advisoryDone.reviewRound } : {}),
        });
      } catch (err) {
        logger(errorMessage(err));
        throw err;
      }
      if (done.verdict !== undefined && done.status !== undefined) {
        try {
          await assertPiRecoveryHead(api, row, { requireOpen: false });
        } catch (err) {
          logger(errorMessage(err));
          throw err;
        }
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
  const { resolveSavedOutcomeAdvisoryInputs: resolveAdvisoryEarly } = await import("./server_recovery.ts");
  let advisoryEarly: { previousFindings?: string[]; reviewRound?: number } = {};
  if (!savedOutcome) {
    try {
      advisoryEarly = await resolveAdvisoryEarly(api, row, config.botUsername, { strict: true });
    } catch (err) {
      // Inconclusive history read: no blind POST, no settlement, no handoff.
      logger(errorMessage(err));
      throw err;
    }
  }
  let attribution: Awaited<ReturnType<typeof readPiRecoveryAttribution>>;
  try {
    attribution = await readPiRecoveryAttribution({
      ...attributionBase,
      ...(savedOutcome ? { savedOutcome } : {}),
      ...(!savedOutcome && config.blockingQuestionAuthors
        ? { blockingQuestionAuthors: config.blockingQuestionAuthors }
        : {}),
      ...(!savedOutcome && config.trustedSenderLogins ? { trustedSenderLogins: config.trustedSenderLogins } : {}),
      ...(advisoryEarly.previousFindings ? { previousFindings: advisoryEarly.previousFindings } : {}),
      ...(advisoryEarly.reviewRound !== undefined ? { reviewRound: advisoryEarly.reviewRound } : {}),
    });
  } catch (err) {
    // Inconclusive forge read: no blind POST, no settlement, no handoff.
    logger(errorMessage(err));
    throw err;
  }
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
  if (incompleteNoFindings) return incompleteNoFindings;
  if (verdictPresent && statusPresent) {
    try {
      await assertPiRecoveryHead(api, row, { requireOpen: false });
    } catch (err) {
      logger(errorMessage(err));
      throw err;
    }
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

  const previousFindings = advisoryEarly.previousFindings;
  const reviewRound = advisoryEarly.reviewRound;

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
