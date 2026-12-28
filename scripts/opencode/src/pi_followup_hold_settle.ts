import { CI_PENDING_REASON } from "./ci.ts";
import type { SkipLatchStore } from "./skip_latches.ts";

/**
 * Settle a consumed one-round suggestion hold when an ordinary GitHub Pi
 * follow-up reaches terminal no-work (jumi#1254).
 *
 * The worker already verified the live head has settled green CI and no
 * eligible feedback; the shared hold-settlement gate re-reads the live PR
 * head, the current Jumi review and the pending suggestion status fresh and
 * only then resolves the held `pending` to `success` with the existing
 * skipped-follow-up description. A CI-only wait (`CI still pending`) stays
 * pending, eligible feedback never reaches here, and a superseding review
 * or maintainer hold keeps its own disposition. Newly recorded holds only:
 * without a consumed latch record there is nothing to clear. Never throws.
 */
export async function settlePiFollowUpNoWorkHoldIfNeeded(opts: {
  api: unknown;
  owner: string;
  repo: string;
  prNumber: number;
  issueNumber: number;
  liveHeadSha: string;
  targetUrl?: string;
  botUsername: string;
  defaultBranch: string;
  deploymentTrusted?: readonly string[];
  trigger?: { event?: string; commentId?: number; reviewId?: number; sender?: string };
  skipLatches?: SkipLatchStore;
  home: string;
  forgeKind?: string;
  reason: string;
  log?: (message: string) => void;
}): Promise<void> {
  const log = opts.log ?? (() => undefined);
  if ((opts.forgeKind ?? "github") !== "github") return;
  if (opts.reason === CI_PENDING_REASON) return;
  try {
    const { settlePiHold } = await import("./pi_followup_hold_shared.ts");
    await settlePiHold({
      api: opts.api,
      owner: opts.owner,
      repo: opts.repo,
      prNumber: opts.prNumber,
      issueNumber: opts.issueNumber,
      intent: { kind: "skipped", reason: opts.reason },
      trigger: opts.trigger,
      botUsername: opts.botUsername,
      defaultBranch: opts.defaultBranch,
      deploymentTrusted: opts.deploymentTrusted,
      targetUrl: opts.targetUrl,
      skipLatches: opts.skipLatches,
      home: opts.home,
      log,
    });
  } catch {
    // Best-effort: a settlement failure never fails the no-work skip.
    log(`pi follow-up hold settlement unavailable for ${opts.owner}/${opts.repo}#${opts.prNumber}`);
  }
}
