import { githubLimitDelayMs } from "./ci_wait_recovery.ts";
import type { ServiceConfig } from "./config.ts";
import { logDiagnostic } from "./diagnostics.ts";
import { githubRateLimitResetAtMs, isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import type { ReviewApi } from "./ports.ts";
import { pushConfirmExhaustedMessage } from "./push_confirm.ts";
import { classifyPushPr } from "./push_confirm_pr.ts";
import type { EnqueueResult } from "./queue.ts";
import { enqueueReviewWithCiGate } from "./review_gate.ts";
import { type EnqueueReviewOpts, HEARTBEAT_MS, makeReclaimOwner, type ReviewJobStore } from "./review_jobs.ts";
import { upsertStickyComment } from "./sticky_comment.ts";
import type { ReviewJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import { redactGitSecrets } from "./workspace.ts";

/**
 * Router drain for Jumi-pushed PR heads whose `synchronize` webhook may
 * never settle the push-confirmation obligation (#895, recovery #1545).
 *
 * Each claimed row re-reads the PR and classifies it with the normalized
 * defaults of `ci_wait_recovery.ts` (absent `draft` is false; missing
 * decisive identity is inconclusive, never a mismatch):
 * - confirmed close/merge or definitive ineligibility (allow/deny lists,
 *   repository mode off, draft/WIP without opt-in): retire quietly;
 * - head repository, branch and SHA all matching the recorded push, and
 *   eligible: run the normal CI gate — but only after rechecking the lease
 *   and generation immediately before queueing (\`PushConfirmFenceLostError\`
 *   admits nothing when a newer push superseded this drain outcome);
 * - a valid SHA mismatch on the recorded repository and branch: spend one
 *   of four budget units, then warn once (sticky note + board sit);
 * - anything inconclusive (failed reads including 404, malformed or
 *   incomplete PR detail, unreadable eligibility evidence, gate/write
 *   failures before durable admission): stay pending with backoff up to
 *   30 minutes, honoring a stated GitHub rate-limit deadline beyond that,
 *   and spend no mismatch budget.
 */

const PUSH_CONFIRM_NOTE_MARKER = "<!-- jumi-push-confirm -->";

const DRAIN_LIMIT = 50;

function redactPushConfirmError(config: ServiceConfig, err: unknown): string {
  const secrets = [
    config.giteaToken,
    config.githubAppPrivateKey,
    config.webhookSecret,
    config.githubWebhookSecret,
    config.webhookAuthToken,
    config.boardPeerToken,
    config.boardMcpToken,
    config.boardMcpKickToken,
  ];
  return redactGitSecrets(errorMessage(err), secrets).slice(0, 1000);
}

function exhaustedNote(expectedSha: string, lastError: string | null): string {
  const detail = (lastError ?? "").trim();
  if (detail && detail !== pushConfirmExhaustedMessage(expectedSha)) {
    return `Jumi could not confirm its push to this pull request (${pushConfirmExhaustedMessage(expectedSha)}): ${detail.slice(0, 300)}. Please push or sync the branch to review the current head.`;
  }
  return `Jumi pushed to this pull request but ${pushConfirmExhaustedMessage(expectedSha)}. Please push or sync the branch to review the current head.`;
}

interface ClaimedPushRow {
  owner: string;
  repo: string;
  prNumber: number;
  generation: number;
  expectedSha: string;
  branch: string;
  retryMarker: string | null;
  nextAttemptAtMs: number | null;
}

type RowOutcome = "completed" | "retried" | "blocked";

/** The drain's lease/generation fence failed at admission time. */
class PushConfirmFenceLostError extends Error {
  constructor(coords: string, generation: number) {
    super(`push confirm fence lost for ${coords} generation=${generation}`);
    this.name = "PushConfirmFenceLostError";
  }
}

export async function drainPushConfirm(
  store: ReviewJobStore,
  api: ReviewApi,
  config: ServiceConfig,
  logger: (message: string) => void = console.log,
  limit = DRAIN_LIMIT,
  opts?: { nowMs?: number }
): Promise<{ claimed: number; completed: number; retried: number; blocked: number }> {
  const cap = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : DRAIN_LIMIT;
  const summary = { claimed: 0, completed: 0, retried: 0, blocked: 0 };
  for (let i = 0; i < cap; i += 1) {
    const token = makeReclaimOwner();
    const nowMs = opts?.nowMs ?? Date.now();
    let rows: Awaited<ReturnType<ReviewJobStore["pushConfirm"]["claimDue"]>>;
    try {
      rows = await store.pushConfirm.claimDue(token, config.leaseMs, 1, nowMs);
    } catch (err) {
      logger(`push confirm claim failed: ${errorMessage(err)}`);
      return summary;
    }
    const row = rows[0];
    if (!row) return summary;
    summary.claimed += 1;
    const outcome = await processPushRow(store, api, config, logger, row, token, opts?.nowMs);
    if (outcome === "completed") summary.completed += 1;
    else if (outcome === "blocked") summary.blocked += 1;
    else summary.retried += 1;
  }
  return summary;
}

/**
 * Latest stated GitHub rate-limit deadline for this error, on GitHub only:
 * the larger of the ci-wait recovery delay and any stated reset, even
 * beyond the 30-minute retry cap. Only an actual rate-limit error counts:
 * the GitHub client attaches `x-ratelimit-reset` info to every non-OK
 * response, so an ordinary 404/403/500 carrying that header must keep the
 * standard backoff (capped at 30 minutes) instead of inheriting the reset.
 */
function rateLimitDelayMs(config: ServiceConfig, err: unknown, nowMs: number): number | undefined {
  if (config.forge !== "github") return undefined;
  if (!isGithubRateLimitError(err) && !isGithubRateLimitWaitError(err)) return undefined;
  const base = githubLimitDelayMs(err, nowMs);
  const reset = githubRateLimitResetAtMs(err);
  const resetDelay = reset !== undefined ? Math.max(0, reset - nowMs) : 0;
  const delay = Math.max(base ?? 0, resetDelay);
  return delay > 0 ? delay : undefined;
}

async function processPushRow(
  store: ReviewJobStore,
  api: ReviewApi,
  config: ServiceConfig,
  logger: (message: string) => void,
  row: ClaimedPushRow,
  token: string,
  nowMsOverride?: number
): Promise<RowOutcome> {
  const coords = `${row.owner}/${row.repo}#${row.prNumber}`;
  const pushConfirm = store.pushConfirm;
  const now = (): number => nowMsOverride ?? Date.now();
  const heartbeat = setInterval(() => {
    void pushConfirm
      .renew(row.owner, row.repo, row.prNumber, token, row.generation, config.leaseMs, now())
      .catch(() => undefined);
  }, HEARTBEAT_MS);
  const stopHeartbeat = (): void => {
    clearInterval(heartbeat);
  };

  const deferInconclusive = async (reason: string, err?: unknown): Promise<RowOutcome> => {
    const message = err !== undefined ? redactPushConfirmError(config, err) : reason;
    const settled = await pushConfirm.defer(
      row.owner,
      row.repo,
      row.prNumber,
      token,
      row.generation,
      message,
      now(),
      err !== undefined ? rateLimitDelayMs(config, err, now()) : undefined
    );
    if (settled === "rearmed" || settled === "lost") {
      logger(`push confirm ${settled} ${coords} generation=${row.generation}`);
    } else {
      logger(`push confirm pending ${coords} generation=${row.generation}: ${reason}`);
    }
    return "retried";
  };

  const retireQuietly = async (reason: string): Promise<RowOutcome> => {
    const settled = await pushConfirm.complete(row.owner, row.repo, row.prNumber, token, row.generation, now());
    if (settled === "deleted") {
      logger(`push confirm ${coords} ${reason}, obligation dropped`);
      return "completed";
    }
    logger(`push confirm ${settled} ${coords} generation=${row.generation}`);
    return "retried";
  };

  try {
    let rawPr: unknown;
    try {
      rawPr = await api.getPR(row.owner, row.repo, row.prNumber);
    } catch (err) {
      return await deferInconclusive(`PR read failed: ${errorMessage(err)}`, err);
    }
    const outcome = await classifyPushPr(config, api, row, rawPr);
    if (outcome.kind === "retire") return await retireQuietly(outcome.reason);
    if (outcome.kind === "pending") return await deferInconclusive(outcome.reason, outcome.err);
    if (outcome.kind === "mismatch") {
      const message = pushConfirmExhaustedMessage(row.expectedSha);
      const settled = await pushConfirm.fail(row.owner, row.repo, row.prNumber, token, row.generation, message, now());
      if (settled === "exhausted") {
        logDiagnostic(logger, "push_confirm_exhausted", {
          owner: row.owner,
          repo: row.repo,
          pr: row.prNumber,
          generation: row.generation,
          expected: row.expectedSha,
          actual: outcome.actualSha,
          reason: message,
        });
        await postExhaustedNote(api, config, logger, row, message);
        try {
          await store.sits.remember(row.owner, row.repo, row.prNumber, "push-unregistered");
        } catch (err) {
          logger(`push confirm sit failed ${coords}: ${errorMessage(err)}`);
        }
        return "blocked";
      }
      if (settled === "rearmed" || settled === "lost") {
        logger(
          `push confirm ${settled} ${coords} generation=${row.generation} expected=${row.expectedSha.slice(0, 12)} actual=${outcome.actualSha.slice(0, 12)}`
        );
      } else {
        logger(
          `push confirm mismatch ${coords} expected=${row.expectedSha.slice(0, 12)} actual=${outcome.actualSha.slice(0, 12)}, retrying`
        );
      }
      return "retried";
    }

    // Matched and eligible. Every forge read above (and inside the CI
    // gate) is done by the time the fenced queue admits the review, so
    // the lease/generation recheck in `enqueue` is the last word before
    // queueing or parking: a newer push generation, a stolen lease, or an
    // expired lease admits nothing for this SHA.
    const job: ReviewJob = {
      delivery: `push-confirm:${row.generation}:${row.expectedSha}`,
      owner: row.owner,
      repo: row.repo,
      prNumber: row.prNumber,
      action: "synchronize",
      headSha: row.expectedSha,
      receivedAt: new Date(now()).toISOString(),
      ...(outcome.prUpdatedAt ? { prUpdatedAt: outcome.prUpdatedAt } : {}),
    };
    const fencedQueue = {
      enqueue: async (queuedJob: ReviewJob, queuedOpts?: EnqueueReviewOpts): Promise<EnqueueResult> => {
        const current = await pushConfirm.renew(
          row.owner,
          row.repo,
          row.prNumber,
          token,
          row.generation,
          config.leaseMs,
          now()
        );
        if (!current) throw new PushConfirmFenceLostError(coords, row.generation);
        return store.enqueue(queuedJob, queuedOpts);
      },
    };
    let result: EnqueueResult;
    try {
      result = await enqueueReviewWithCiGate(fencedQueue, job, {
        ciApi: api as never,
        home: config.home,
        logger,
      });
    } catch (err) {
      if (err instanceof PushConfirmFenceLostError) {
        // Admit nothing and spend nothing: completing with the stale
        // generation only rearms the newer generation's row.
        const settled = await pushConfirm
          .complete(row.owner, row.repo, row.prNumber, token, row.generation, now())
          .catch(() => "lost" as const);
        logger(`push confirm fence lost ${coords} generation=${row.generation} settled=${settled}`);
        return "retried";
      }
      return await deferInconclusive(`CI gate failed before admission: ${errorMessage(err)}`, err);
    }
    logger(
      `push confirm ${coords}@${row.expectedSha.slice(0, 12)} ${result.queued ? "queued" : "deduped"} ${result.key}`
    );
    return await retireQuietly("review admitted");
  } catch (err) {
    logger(`push confirm failed ${coords}: ${errorMessage(err)}`);
    try {
      return await deferInconclusive(redactPushConfirmError(config, err), err);
    } catch {
      // Best-effort: the row keeps its lease and is re-processed next tick.
      return "retried";
    }
  } finally {
    stopHeartbeat();
  }
}

async function postExhaustedNote(
  api: ReviewApi,
  config: ServiceConfig,
  logger: (message: string) => void,
  row: ClaimedPushRow,
  lastError: string
): Promise<void> {
  try {
    await upsertStickyComment(
      api,
      row.owner,
      row.repo,
      row.prNumber,
      config.botUsername,
      PUSH_CONFIRM_NOTE_MARKER,
      exhaustedNote(row.expectedSha, lastError)
    );
  } catch (err) {
    logger(`push confirm note failed ${row.owner}/${row.repo}#${row.prNumber}: ${errorMessage(err)}`);
  }
}
