import type { SettleFollowUpHoldOpts } from "./hold_settlement.ts";
import type { SkipLatchStore } from "./skip_latches.ts";

/**
 * Shared Pi hold-settlement assembly (jumi#1571 follow-up).
 *
 * One place maps Pi follow-up coordinates onto `settleFollowUpHold`: the
 * latch/sits stores, the trigger identity (by ID only, never body text),
 * deployment trust/ignore/blocking lists, owner-gate context and the
 * optional round-head tie (`expectedHeadSha`). `PiHoldSettleOpts` is derived
 * from `SettleFollowUpHoldOpts` (only `latches`/`latchKey` are replaced by the
 * Pi-side `skipLatches`/`home`/`issueNumber` coordinates) and `settlePiHold`
 * forwards the rest untouched, so a new `SettleFollowUpHoldOpts` field reaches
 * every Pi caller automatically instead of being listed (and possibly dropped)
 * here. Callers supply only what their path legitimately knows (completed
 * rounds pass the round head and the full job policy wiring; pre-model
 * cap/no-work skips pass only their coordinates). Throws propagate to the
 * caller's best-effort wrapper.
 */
export type PiHoldSettleOpts = Omit<SettleFollowUpHoldOpts, "latches" | "latchKey"> & {
  issueNumber: number;
  home?: string;
  skipLatches?: SkipLatchStore;
};

export async function settlePiHold(opts: PiHoldSettleOpts): Promise<void> {
  const { settleFollowUpHold } = await import("./hold_settlement.ts");
  const { skipLatchesFor } = await import("./skip_latches.ts");
  const { issueNumber, home, skipLatches, trigger, ...rest } = opts;
  await settleFollowUpHold({
    ...rest,
    latches: skipLatches ?? skipLatchesFor({ home: home ?? "" }),
    latchKey: { owner: opts.owner, repo: opts.repo, issueNumber },
    // Keep the explicit event/commentId/reviewId/sender projection so body
    // text still never reaches the gate.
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
  });
}
