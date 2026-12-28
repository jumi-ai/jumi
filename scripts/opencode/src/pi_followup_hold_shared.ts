import type { RouterSitStore } from "./router_sits.ts";
import type { SkipLatchStore } from "./skip_latches.ts";

/**
 * Shared Pi hold-settlement assembly (jumi#1571 follow-up).
 *
 * One place maps Pi follow-up coordinates onto `settleFollowUpHold`: the
 * latch/sits stores, the trigger identity (by ID only, never body text),
 * deployment trust/ignore/blocking lists, owner-gate context and the
 * optional round-head tie (`expectedHeadSha`). Callers supply only what
 * their path legitimately knows (completed rounds pass the round head and
 * the full job policy wiring; pre-model cap/no-work skips pass only their
 * coordinates), so a new policy field cannot be forwarded by one Pi path
 * and silently dropped by another. Throws propagate to the caller's
 * best-effort wrapper.
 */
export interface PiHoldSettleOpts {
  api: unknown;
  owner: string;
  repo: string;
  prNumber: number;
  issueNumber: number;
  intent: { kind: "completed" } | { kind: "skipped"; reason: string };
  trigger?: { event?: string; commentId?: number; reviewId?: number; sender?: string };
  botUsername: string;
  defaultBranch: string;
  home?: string;
  skipLatches?: SkipLatchStore;
  sits?: RouterSitStore;
  deploymentTrusted?: readonly string[];
  deploymentIgnore?: readonly string[];
  deploymentBlocking?: readonly string[];
  /** Owners that must have a readable `<owner>/jumi-config` `.jumi.yml`. */
  configRequiredOwners?: readonly string[] | Set<string> | Record<string, string | undefined> | undefined | null;
  /** Explicit required-owner flag for the owner denial; wins over `configRequiredOwners`. */
  ownerRequired?: boolean;
  /** Legacy deployment allowlist field; ignored for the required-owner decision. */
  ownerPolicy?: import("./owner_settings.ts").OwnerPolicy;
  /**
   * Head the completed round ran on. When set, settlement only proceeds
   * while the live head still matches it.
   */
  expectedHeadSha?: string;
  targetUrl?: string;
  log?: (message: string) => void;
}

export async function settlePiHold(opts: PiHoldSettleOpts): Promise<void> {
  const { settleFollowUpHold } = await import("./hold_settlement.ts");
  const { skipLatchesFor } = await import("./skip_latches.ts");
  const trigger = opts.trigger;
  await settleFollowUpHold({
    api: opts.api as never,
    owner: opts.owner,
    repo: opts.repo,
    prNumber: opts.prNumber,
    ...(opts.sits ? { sits: opts.sits } : {}),
    latches: opts.skipLatches ?? skipLatchesFor({ home: opts.home ?? "" }),
    latchKey: { owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber },
    intent: opts.intent,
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
    botUsername: opts.botUsername,
    defaultBranch: opts.defaultBranch,
    ...(opts.expectedHeadSha ? { expectedHeadSha: opts.expectedHeadSha } : {}),
    ...(opts.deploymentTrusted ? { deploymentTrusted: opts.deploymentTrusted } : {}),
    ...(opts.deploymentIgnore ? { deploymentIgnore: opts.deploymentIgnore } : {}),
    ...(opts.deploymentBlocking ? { deploymentBlocking: opts.deploymentBlocking } : {}),
    ...(opts.configRequiredOwners ? { configRequiredOwners: opts.configRequiredOwners } : {}),
    ...(opts.ownerRequired !== undefined ? { ownerRequired: opts.ownerRequired } : {}),
    ...(opts.ownerPolicy ? { ownerPolicy: opts.ownerPolicy } : {}),
    ...(opts.targetUrl ? { targetUrl: opts.targetUrl } : {}),
    log: opts.log,
  });
}
