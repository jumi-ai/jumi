import type { RouterSitStore } from "./router_sits.ts";
import type { SkipLatchStore } from "./skip_latches.ts";
import { errorMessage } from "./util/error.ts";

/** Structural Pi follow-up job view for the completed-round settlement. */
export interface PiFollowUpCompletedJob {
  kind?: string;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber?: number;
  defaultBranch?: string;
  trigger?: { event?: string; commentId?: number; reviewId?: number; sender?: string; body?: string };
  trustedSenderLogins?: readonly string[];
  followupIgnoreLogins?: readonly string[];
  blockingQuestionAuthors?: readonly string[];
  skipLatches?: SkipLatchStore;
  sits?: RouterSitStore;
  config: {
    home: string;
    botUsername: string;
    configRequiredOwners?: readonly string[] | Set<string> | Record<string, string | undefined> | undefined | null;
    ownerRequired?: boolean;
    ownerPolicy?: import("./owner_settings.ts").OwnerPolicy;
  };
}

/**
 * Release a held maintainer check when a Pi follow-up round completes with
 * no changes (jumi#1571), on either forge.
 *
 * The caller only routes completed `no-changes` follow-ups here (never
 * skips, cancellations, blocked rounds or red-CI handoffs to review); the
 * shared settlement gate then re-reads fresh evidence and posts `success`
 * only when the held complete-success Jumi review sits on the same live
 * head the round ran on (`liveHeadSha`) and the trigger reply rechecks by
 * ID as a trusted author matching the sender. A failed required read or an
 * unconfirmed status write logs through the gate, retains the stored wait
 * and never re-runs inference. Never throws.
 */
export async function settlePiFollowUpCompletedHold(opts: {
  api: unknown;
  job: PiFollowUpCompletedJob;
  liveHeadSha: string;
  log?: (message: string) => void;
}): Promise<void> {
  const log = opts.log ?? (() => undefined);
  const job = opts.job;
  if (job.kind !== "follow-up" || job.prNumber === undefined) return;
  const liveHeadSha = (opts.liveHeadSha ?? "").trim();
  if (!liveHeadSha) {
    log(`hold settlement kept for ${job.owner}/${job.repo}#${job.prNumber}: unknown (no round head for pi follow-up)`);
    return;
  }
  try {
    const { settleFollowUpHold } = await import("./hold_settlement.ts");
    const { skipLatchesFor } = await import("./skip_latches.ts");
    const trigger = job.trigger;
    await settleFollowUpHold({
      api: opts.api as never,
      owner: job.owner,
      repo: job.repo,
      prNumber: job.prNumber,
      ...(job.sits ? { sits: job.sits } : {}),
      latches: job.skipLatches ?? skipLatchesFor({ home: job.config.home }),
      latchKey: { owner: job.owner, repo: job.repo, issueNumber: job.issueNumber },
      intent: { kind: "completed" },
      ...(trigger
        ? {
            trigger: {
              ...(trigger.event !== undefined ? { event: trigger.event } : {}),
              ...(trigger.commentId !== undefined ? { commentId: trigger.commentId } : {}),
              ...(trigger.reviewId !== undefined ? { reviewId: trigger.reviewId } : {}),
              ...(trigger.sender !== undefined ? { sender: trigger.sender } : {}),
            },
          }
        : {}),
      botUsername: job.config.botUsername,
      defaultBranch: job.defaultBranch ?? "main",
      expectedHeadSha: liveHeadSha,
      ...(job.trustedSenderLogins ? { deploymentTrusted: job.trustedSenderLogins } : {}),
      ...(job.followupIgnoreLogins ? { deploymentIgnore: job.followupIgnoreLogins } : {}),
      ...(job.blockingQuestionAuthors ? { deploymentBlocking: job.blockingQuestionAuthors } : {}),
      ...(job.config.configRequiredOwners ? { configRequiredOwners: job.config.configRequiredOwners } : {}),
      ...(job.config.ownerRequired !== undefined ? { ownerRequired: job.config.ownerRequired } : {}),
      ...(job.config.ownerPolicy ? { ownerPolicy: job.config.ownerPolicy } : {}),
      log,
    });
  } catch (err) {
    // Best-effort: a settlement failure never fails the completed round and
    // never claims a release the forge did not confirm.
    log(
      `hold settlement kept for ${job.owner}/${job.repo}#${job.prNumber}: unknown (pi settlement unavailable: ${errorMessage(err)})`
    );
  }
}
