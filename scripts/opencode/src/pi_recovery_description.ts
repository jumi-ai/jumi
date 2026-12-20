/**
 * Effective-status description expectations for Pi recovery (jumi#1382,
 * jumi#1384): the no-outcome fallback, forge-limited description forms,
 * and the pending merge-hold description a success outcome would post.
 *
 * The fallback is used only when no saved or strictly resolved outcome
 * exists. `resolvePiRecoveryOutcome` returns a `PublishedReviewOutcome`
 * for every non-incomplete verdict (`derivePublishedReviewOutcome`
 * returns `undefined` only for `parsed.verdict.incomplete`), so this
 * fallback only ever runs on an incomplete markdown — where there is no
 * effective state or description to expect. The non-incomplete
 * derivation lives solely in `derivePublishedReviewOutcome`; duplicating
 * it here would force every policy/count change to mirror a second copy.
 */

import type { PublishedReviewOutcome } from "./review_effective.ts";
import { prepareReviewComment, truncatedStatusDescription } from "./review_effective.ts";
import { GITHUB_STATUS_DESCRIPTION_MAX_CHARS, truncateStatusDescription } from "./status_description.ts";
import { suggestionHoldPendingDescription } from "./suggestion_hold.ts";
import { countMaintainerQuestionFindings, maintainerHoldPendingDescription } from "./verdict.ts";

export function piRecoveryEffectiveDescription(markdown: string): {
  state: undefined;
  reason: undefined;
} {
  if (!prepareReviewComment(markdown).parsed.verdict.incomplete) {
    // Invariant break: a non-incomplete verdict must have resolved an
    // outcome above. Throw so recovery withholds writes instead of
    // guessing an expectation from a duplicated derivation.
    throw new Error("pi recovery effective description: non-incomplete verdict unexpectedly unresolved");
  }
  return { state: undefined, reason: undefined };
}

/** Forge-limited comparison form of the effective reason. */
export function piRecoveryTruncatedDescription(reason: string | undefined): string | undefined {
  if (reason == null) return undefined;
  return truncatedStatusDescription(reason);
}

/**
 * Forge-limited form of an expected status description: outcome
 * descriptions carry the publisher's Gitea-byte truncation, and the
 * GitHub status adapter additionally truncates to its character limit,
 * so a GitHub recovery must expect that stored form.
 */
export function piRecoveryForgeDescription(description: string, forgeKind?: string | null): string {
  if ((forgeKind ?? "").trim().toLowerCase() !== "github") return description;
  return truncateStatusDescription(description, { maxChars: GITHUB_STATUS_DESCRIPTION_MAX_CHARS });
}

export interface PiRecoveryPendingHold {
  description: string;
  /** True only for the suggestion hold, whose matched status spends the latch. */
  suggestion: boolean;
}

/**
 * Every pending hold description this outcome could have posted:
 * maintainer form (publisher precedence) and suggestion form. Both
 * stay candidates because the live inputs deciding which one posted
 * (maintainer opt-out, one-hold latch) drift by reclaim time; the
 * matcher in `pi_recovery_hold.ts` derives the kind from the
 * committed status. Holds exist only on a success trailer with no
 * blocking question, mirroring `deriveFinalReviewStatus`.
 */
export function piRecoveryPendingHolds(outcome: PublishedReviewOutcome): PiRecoveryPendingHold[] {
  if (outcome.state !== "success" || (outcome.blockingQuestions ?? 0) !== 0) return [];
  const holds: PiRecoveryPendingHold[] = [];
  const maintainerCount = countMaintainerQuestionFindings(outcome.comment, {
    singleFilePath: outcome.singleFilePath,
  });
  if (maintainerCount > 0) {
    holds.push({ description: maintainerHoldPendingDescription(maintainerCount), suggestion: false });
  }
  const suggestions = outcome.suggestionPosted ?? 0;
  if (suggestions > 0) {
    holds.push({ description: suggestionHoldPendingDescription(suggestions), suggestion: true });
  }
  return holds;
}
