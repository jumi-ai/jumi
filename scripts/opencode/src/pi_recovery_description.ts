/**
 * Fallback effective-status expectation for Pi Gitea recovery (jumi#1382).
 *
 * Used only when no saved or strictly resolved outcome exists.
 * `resolvePiRecoveryOutcome` returns a `PublishedReviewOutcome` for every
 * non-incomplete verdict (`derivePublishedReviewOutcome` returns
 * `undefined` only for `parsed.verdict.incomplete`), so this fallback only
 * ever runs on an incomplete markdown — where there is no effective state
 * or description to expect. The non-incomplete derivation lives solely in
 * `derivePublishedReviewOutcome`; duplicating it here would force every
 * policy/count change to mirror a second copy.
 */

import { prepareReviewComment, truncatedStatusDescription } from "./review_effective.ts";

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
