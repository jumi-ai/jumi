import type { PiWorkerJobOptions } from "./pi_jobs.ts";
import { errorMessage } from "./util/error.ts";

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
  job: PiWorkerJobOptions;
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
    const { settlePiHold } = await import("./pi_followup_hold_shared.ts");
    await settlePiHold({
      api: opts.api,
      owner: job.owner,
      repo: job.repo,
      prNumber: job.prNumber,
      issueNumber: job.issueNumber,
      intent: { kind: "completed" },
      trigger: job.trigger,
      botUsername: job.config.botUsername,
      defaultBranch: job.defaultBranch ?? "main",
      expectedHeadSha: liveHeadSha,
      deploymentTrusted: job.trustedSenderLogins,
      deploymentIgnore: job.followupIgnoreLogins,
      deploymentBlocking: job.blockingQuestionAuthors,
      configRequiredOwners: job.config.configRequiredOwners,
      ownerRequired: job.config.ownerRequired,
      ownerPolicy: job.config.ownerPolicy,
      sits: job.sits,
      skipLatches: job.skipLatches,
      home: job.config.home,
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
