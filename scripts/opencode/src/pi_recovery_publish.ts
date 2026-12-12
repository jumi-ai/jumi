/**
 * Pi persisted-outcome publication with idempotent verdict/status recovery
 * (jumi#1218). Reuses the durable outcome saved before the first verdict
 * write and publishes only the effects still missing.
 */

import type { ServiceConfig } from "./config.ts";
import { assertPiRecoveryHead, assertPiRecoveryOwnership, readPiRecoveryAttribution } from "./pi_review_recovery.ts";
import type { ReviewApi, ReviewResult } from "./review.ts";
import { publishReviewResult } from "./review.ts";
import type { ReviewJobRecord, ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

function isTerminalState(state: string): boolean {
  return state === "succeeded" || state === "skipped" || state === "failed" || state === "cancelled";
}

/**
 * Publish a durable Pi review outcome idempotently.
 *
 * - Verifies current ownership (when a store is available) and the exact PR
 *   head before any forge write. A terminal row returns without writes;
 *   a superseded owner, cancel, moved head, or unreadable head throws so
 *   the caller withholds writes/handoff and uses bounded recovery.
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
  if (store) {
    let fresh: ReviewJobRecord | undefined;
    try {
      fresh = await store.get(row.id);
    } catch (err) {
      logger(`pi recovery ownership unreadable for row ${row.id}: ${errorMessage(err)}`);
      throw new Error(`pi recovery withholds writes for row ${row.id}: ownership unreadable`);
    }
    if (fresh && isTerminalState(fresh.state)) {
      // Repeating recovery after completion adds nothing: no further POSTs.
      logger(`pi recovery row ${row.id} already ${fresh.state}: no further writes`);
      return { status: "posted" };
    }
    try {
      await assertPiRecoveryOwnership(store, row);
    } catch (err) {
      logger(errorMessage(err));
      throw err;
    }
  }
  try {
    await assertPiRecoveryHead(api, row);
  } catch (err) {
    logger(errorMessage(err));
    throw err;
  }

  let attribution: Awaited<ReturnType<typeof readPiRecoveryAttribution>>;
  try {
    attribution = await readPiRecoveryAttribution({
      api,
      owner: row.owner,
      repo: row.repo,
      prNumber: row.prNumber,
      headSha: row.headSha,
      botUsername: config.botUsername,
      runner: row.resultRunner ?? null,
      markdown,
    });
  } catch (err) {
    // Inconclusive forge read: no blind POST, no settlement, no handoff.
    logger(errorMessage(err));
    throw err;
  }

  const verdictPresent = attribution.verdict !== undefined;
  const statusPresent = attribution.status !== undefined;
  if (verdictPresent && statusPresent) {
    logger(
      `pi recovery row ${row.id} already published (${attribution.verdict?.kind} ${attribution.verdict?.id}, status ${attribution.status?.state}): no further writes`
    );
    return { status: "posted" };
  }
  if (verdictPresent) {
    logger(`pi recovery row ${row.id} verdict present, publishing missing status`);
  } else if (statusPresent) {
    logger(`pi recovery row ${row.id} status present, publishing missing verdict`);
  } else {
    logger(`pi recovery row ${row.id} publishing durable outcome (no attributable effects yet)`);
  }

  const { resolveSavedOutcomeAdvisoryInputs } = await import("./server_recovery.ts");
  const advisory = await resolveSavedOutcomeAdvisoryInputs(api, row, config.botUsername);
  const previousFindings = advisory.previousFindings;
  const reviewRound = advisory.reviewRound;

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
    resultRunner: row.resultRunner,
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
    strictReviewFallback: true,
  });
}
