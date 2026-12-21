import { type BoardRepoForge, prepareBoardRoundCapKick, type RoundCapKickArgs } from "./board_round_cap.ts";
import { isQueueUnavailable, isUniqueViolation, type ReviewJobStore } from "./review_jobs.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Stuck-kick execution shared by the HTTP board and MCP kick routes
 * (#1420): the GitHub round-cap live recheck runs first when wired, then
 * the ledger transaction queues exactly one job. Unique-violation errors
 * propagate so the board handler can replay the prior kick log row.
 */

export interface StuckKickExecutionInput<R> {
  store: ReviewJobStore;
  forgeApi?: unknown;
  kickOpts?: { forge?: string; maxFollowupRounds?: number; blockingQuestionAuthors?: readonly string[] };
  parsed: {
    owner: string;
    repo: string;
    number: number;
    kick: string;
    idempotencyKey: string;
    expectedSkipReason?: string;
    expectedGeneration?: number;
  };
  actor: string;
  logger: (message: string) => void;
  delivery: string;
  body: Record<string, unknown>;
  respond: (status: number, body: Record<string, unknown>) => R;
}

export async function executeStuckKick<R>(input: StuckKickExecutionInput<R>): Promise<R> {
  const { store, parsed, actor, logger, delivery, body, respond } = input;
  const mergeable = typeof body.mergeable === "boolean" ? body.mergeable : undefined;
  const headSha =
    typeof body.headSha === "string" && body.headSha.trim() !== ""
      ? body.headSha.trim()
      : typeof body.head_sha === "string" && body.head_sha.trim() !== ""
        ? body.head_sha.trim()
        : undefined;
  const preparation = await prepareBoardRoundCapKick(
    store,
    input.forgeApi as BoardRepoForge | undefined,
    input.kickOpts,
    {
      owner: parsed.owner,
      repo: parsed.repo,
      number: parsed.number,
      expectedSkipReason: parsed.expectedSkipReason,
      expectedGeneration: parsed.expectedGeneration,
    },
    typeof body.effect === "string" ? body.effect : undefined,
    logger,
    actor
  );
  if (preparation && "response" in preparation) return respond(preparation.response.status, preparation.response.body);
  const liveArgs: RoundCapKickArgs | undefined =
    preparation && "kickArgs" in preparation ? preparation.kickArgs : undefined;
  const expectedLatch = preparation && "expectedLatch" in preparation ? preparation.expectedLatch : undefined;
  let outcome: Awaited<ReturnType<ReviewJobStore["stuckKick"]>>;
  try {
    outcome = await store.stuckKick({
      owner: parsed.owner,
      repo: parsed.repo,
      issueNumber: parsed.number,
      kick: parsed.kick,
      actor,
      idempotencyKey: parsed.idempotencyKey,
      delivery,
      ...(liveArgs
        ? liveArgs
        : {
            // Without a live preparation (e.g. the Gitea factory, where the
            // GitHub round-cap recheck returns nothing) the confirmation's
            // own expected latch still fences the kick in the store.
            ...(expectedLatch
              ? {
                  expectedGeneration: expectedLatch.expectedGeneration,
                  expectedSkipReason: expectedLatch.expectedSkipReason,
                }
              : {
                  ...(parsed.expectedGeneration !== undefined ? { expectedGeneration: parsed.expectedGeneration } : {}),
                  ...(parsed.expectedSkipReason !== undefined ? { expectedSkipReason: parsed.expectedSkipReason } : {}),
                }),
            ...(mergeable !== undefined ? { mergeable } : {}),
          }),
      ...(liveArgs || headSha === undefined ? {} : { headSha }),
    });
  } catch (err) {
    if (isQueueUnavailable(err)) {
      logger(`stuck kick unavailable: ${errorMessage(err)}`);
      return respond(503, { error: "queue unavailable" });
    }
    if (parsed.idempotencyKey && isUniqueViolation(err)) throw err;
    logger(`stuck kick failed: ${errorMessage(err)}`);
    return respond(503, { error: "queue unavailable" });
  }
  if (outcome.status === "ok") {
    logger(
      `stuck kick ok actor=${actor} ${parsed.owner}/${parsed.repo}#${parsed.number} kick=${JSON.stringify(parsed.kick)} kind=${outcome.job.kind} job=${outcome.job.id} terminal=${outcome.terminalId}${outcome.deduped ? " deduped" : ""}`
    );
    return respond(200, {
      ok: true,
      jobId: outcome.job.id,
      newJobId: outcome.job.id,
      key: outcome.job.jobKey,
      kind: outcome.job.kind,
      terminalJobId: outcome.terminalId,
      deduped: outcome.deduped,
    });
  }
  logger(
    `stuck kick ${outcome.code} actor=${actor} ${parsed.owner}/${parsed.repo}#${parsed.number} kick=${JSON.stringify(parsed.kick)}: ${outcome.why}`
  );
  const status =
    outcome.code === "not-found"
      ? 404
      : outcome.code === "stale-kick" || outcome.code === "conflict"
        ? 409
        : outcome.code === "not-kickable"
          ? 422
          : 400;
  return respond(status, {
    error: outcome.why,
    code: outcome.code,
    terminalJobId: outcome.terminalId,
    newJobId: outcome.newJobId,
    ...(outcome.deduped ? { deduped: true } : {}),
  });
}
