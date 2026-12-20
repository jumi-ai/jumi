/**
 * Committed pending-hold recognition for Pi recovery (jumi#1384): match
 * this row's attributable `pending` status against every hold form its
 * (freshly derived) outcome could have posted, and report the kind that
 * actually matched.
 *
 * Tolerating both forms is the point. The live inputs that decided
 * which form the first publication posted — the maintainer opt-out
 * (`maintainerQuestionsHoldEnabled`) and the one-hold latch — drift by
 * reclaim time (opt-out flipped live, latch spent by the first attempt),
 * and a settings edit can drift the posted count (suggestion cap), so
 * the candidate list carries every count this row supports.
 * Guessing one form from the live outcome misrecognizes the other
 * kind's committed status: a maintainer guess against a committed
 * suggestion hold throws `attributable status differs` and strands the
 * pending check, while a guessed suggestion flag against a committed
 * maintainer hold spends the one-hold latch on a hold never posted.
 * The matched kind therefore drives `suggestionHoldPending` downstream:
 * only a matched suggestion hold may spend the latch.
 */

import { piRecoveryForgeDescription } from "./pi_recovery_description.ts";
import { findPiRecoveryStatus } from "./pi_review_effects.ts";
import type { Check } from "./ports.ts";
import type { ReviewApi } from "./review.ts";
import { type PublishedReviewOutcome, truncatedStatusDescription } from "./review_effective.ts";
import { suggestionHoldPendingDescription } from "./suggestion_hold.ts";
import {
  countMaintainerQuestionFindings,
  countSuggestionFindings,
  maintainerHoldPendingDescription,
} from "./verdict.ts";

interface PiRecoveryPendingHold {
  description: string;
  /** True only for the suggestion hold, whose matched status spends the latch. */
  suggestion: boolean;
  /** Count named by the matched committed description (`N suggestions waiting...`). */
  count: number;
}

/**
 * Every pending hold description this outcome could have posted:
 * maintainer form (publisher precedence) and suggestion form at every
 * count this row's comment or raw markdown supports. Both forms and
 * every count stay candidates because the live inputs deciding which
 * one posted (maintainer opt-out, one-hold latch, suggestion cap)
 * drift by reclaim time; the matcher below derives the kind and count
 * from the committed status, which still must be this row's
 * attributable status. Holds exist only on a success trailer with no
 * blocking question, mirroring `deriveFinalReviewStatus`.
 */
function piRecoveryPendingHolds(outcome: PublishedReviewOutcome, markdown?: string): PiRecoveryPendingHold[] {
  if (outcome.state !== "success" || (outcome.blockingQuestions ?? 0) !== 0) return [];
  const holds: PiRecoveryPendingHold[] = [];
  const maintainerCount = Math.max(
    countMaintainerQuestionFindings(outcome.comment, { singleFilePath: outcome.singleFilePath }),
    markdown ? countMaintainerQuestionFindings(markdown) : 0
  );
  for (let count = 1; count <= maintainerCount; count++) {
    holds.push({ description: maintainerHoldPendingDescription(count), suggestion: false, count });
  }
  const suggestions = Math.max(
    outcome.suggestionPosted ?? 0,
    countSuggestionFindings(outcome.comment, { singleFilePath: outcome.singleFilePath }),
    markdown ? countSuggestionFindings(markdown) : 0
  );
  for (let count = 1; count <= suggestions; count++) {
    holds.push({ description: suggestionHoldPendingDescription(count), suggestion: true, count });
  }
  return holds;
}

async function findPiRecoveryPendingHoldStatus(opts: {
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
  // findPiRecoveryStatus returns only a status whose trimmed description is
  // one of the candidates' expectedReasons, so the matched candidate exists;
  // a row-attributable mismatch already throws inside that lookup.
  const hold = candidates.find((candidate) => candidate.expectedReason === (status.description ?? "").trim())!.hold;
  return { hold, status };
}

/**
 * Restore a no-saved-outcome recovery onto this row's committed pending
 * hold, when one is attributable: the returned outcome posts `pending`
 * under the matched hold description, and `suggestionHoldPending` is
 * set only for a matched suggestion hold (a maintainer match clears a
 * flag the live derivation guessed while the maintainer description
 * won). Returns undefined when this row holds no committed pending
 * hold. Throws on a row-attributable status that matches no hold form.
 */
export async function restorePiRecoveryPendingHold(opts: {
  api: ReviewApi;
  owner: string;
  repo: string;
  headSha: string;
  rowId: number | string;
  markdown: string;
  outcome: PublishedReviewOutcome;
  forgeKind?: string | null;
}): Promise<{ outcome: PublishedReviewOutcome; status: Check } | undefined> {
  const holds = piRecoveryPendingHolds(opts.outcome, opts.markdown);
  if (holds.length === 0) return undefined;
  const restored = await findPiRecoveryPendingHoldStatus({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    headSha: opts.headSha,
    rowId: opts.rowId,
    holds,
    forgeKind: opts.forgeKind,
  });
  if (!restored) return undefined;
  const rewritten: PublishedReviewOutcome = {
    ...opts.outcome,
    postedState: "pending",
    postedDescription: restored.hold.description,
    statusDescription: truncatedStatusDescription(restored.hold.description),
  };
  if (restored.hold.suggestion) {
    rewritten.suggestionHoldPending = true;
    // The committed description is the only evidence of the count the
    // first publication posted: live inputs (the suggestion cap) can
    // drift by reclaim time, so the fresh derivation's count may be
    // lower (or zero). Carry the matched count onto the rewritten
    // outcome so latch consumption and the later release description
    // use the committed count, not the drifted one.
    rewritten.suggestionPosted = restored.hold.count;
  } else delete rewritten.suggestionHoldPending;
  return { outcome: rewritten, status: restored.status };
}
