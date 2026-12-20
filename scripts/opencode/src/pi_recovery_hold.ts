/**
 * Committed pending-hold recognition for Pi recovery (jumi#1384): match
 * this row's attributable `pending` status against every hold form its
 * (freshly derived) outcome could have posted, and report the kind that
 * actually matched.
 *
 * Tolerating both forms is the point. The live inputs that decided
 * which form the first publication posted — the maintainer opt-out
 * (`maintainerQuestionsHoldEnabled`) and the one-hold latch — drift by
 * reclaim time (opt-out flipped live, latch spent by the first attempt).
 * Guessing one form from the live outcome misrecognizes the other
 * kind's committed status: a maintainer guess against a committed
 * suggestion hold throws `attributable status differs` and strands the
 * pending check, while a guessed suggestion flag against a committed
 * maintainer hold spends the one-hold latch on a hold never posted.
 * The matched kind therefore drives `suggestionHoldPending` downstream:
 * only a matched suggestion hold may spend the latch.
 */

import { type PiRecoveryPendingHold, piRecoveryForgeDescription } from "./pi_recovery_description.ts";
import { findPiRecoveryStatus } from "./pi_review_effects.ts";
import type { Check } from "./ports.ts";
import type { ReviewApi } from "./review.ts";
import { truncatedStatusDescription } from "./review_effective.ts";

export async function findPiRecoveryPendingHoldStatus(opts: {
  api: ReviewApi;
  owner: string;
  repo: string;
  headSha: string;
  rowId: number | string;
  holds: readonly PiRecoveryPendingHold[];
  forgeKind?: string | null;
}): Promise<{ hold: PiRecoveryPendingHold; status: Check } | undefined> {
  const candidates = opts.holds.map((hold) => ({
    hold,
    expectedReason: piRecoveryForgeDescription(truncatedStatusDescription(hold.description), opts.forgeKind),
  }));
  const status = await findPiRecoveryStatus({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    headSha: opts.headSha,
    expectedState: "pending",
    expectedReason: candidates.map((candidate) => candidate.expectedReason),
    rowId: opts.rowId,
  });
  if (!status) return undefined;
  const hold = candidates.find((candidate) => candidate.expectedReason === (status.description ?? "").trim())?.hold;
  if (!hold) {
    throw new Error(
      `pi recovery withholds writes for row ${opts.rowId}: attributable pending hold differs from expected pending`
    );
  }
  return { hold, status };
}
