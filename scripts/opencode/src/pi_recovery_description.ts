/**
 * Effective-status description expectations for Pi recovery (jumi#1382,
 * jumi#1384): the no-outcome fallback and forge-limited description
 * forms. The pending merge-hold descriptions a success outcome could
 * have posted live with their matcher in `pi_recovery_hold.ts`.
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

import { prepareReviewComment, truncatedStatusDescription } from "./review_effective.ts";
import { GITHUB_STATUS_DESCRIPTION_MAX_CHARS, truncateStatusDescription } from "./status_description.ts";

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
