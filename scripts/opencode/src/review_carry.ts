import type { Comment, InlineComment, PullReview } from "./ports.ts";
import {
  attachCarryNote,
  buildCarriedMarkdown,
  checkCleanMerge,
  findPreviousReviewWithVerdict,
  hasOpenBlockers,
  shaMatches,
} from "./review_carry_common.ts";
import { type ReviewTrustCtx, resolveReviewFacts } from "./review_facts.ts";
import type { GitRunner } from "./workspace.ts";

export { attachCarryNote };

type CarryEvaluation =
  | { kind: "carried"; markdown: string; previousSha: string; findings: string[] }
  | { kind: "refused"; reason: string }
  | { kind: "no-previous" };

/**
 * Full carry evaluation without settings: find previous, check verdict, check git.
 *
 * Pi-only options extend the legacy gate without changing its defaults:
 * `targetTipSha` constrains the merge's second parent to the recorded target
 * tip, `pullRenamed`/`strictRenames`/`useNoRenames` add the rename guards
 * (`requirePullFiles` is retained for compatibility; PR files are required on
 * both paths), `label` prefixes the git-half log lines, and
 * `redeliverCarried` republishes an already-carried head instead of refusing
 * it as already reviewed.
 */
export async function evaluateCarry(opts: {
  comments: readonly Comment[];
  reviews: readonly PullReview[];
  inlines: readonly InlineComment[];
  botUsername: string;
  marker: string;
  headSha: string;
  targetBranch: string;
  pullFilenames: readonly string[];
  git: GitRunner;
  cwd: string;
  env: Record<string, string | undefined>;
  log?: (message: string) => void;
  /** Signed-block verification coordinates (secret, identity, repo/PR). The evaluated head is set here. */
  trust?: ReviewTrustCtx;
  /** Recorded target tip the merge's second parent must equal or descend from (Pi path). */
  targetTipSha?: string;
  /** True when any PR file is a rename: declines as ambiguous (Pi path). */
  pullRenamed?: boolean;
  /** When true, a rename score in the merge diff declines as ambiguous (Pi path). */
  strictRenames?: boolean;
  /** Retained for callers of the earlier Pi-only guard; PR files are now required on both paths. */
  requirePullFiles?: boolean;
  /** When true, the merge diff passes `--no-renames` (Pi path). */
  useNoRenames?: boolean;
  /** Log prefix for the git half of the gate (`carry`, `pi carry`). */
  label?: string;
  /** When true, a head that already names this carried verdict republishes it (Pi redelivery). */
  redeliverCarried?: boolean;
}): Promise<CarryEvaluation> {
  const carryTrust: ReviewTrustCtx | undefined = opts.trust
    ? { ...opts.trust, headSha: opts.headSha, log: opts.log ?? opts.trust.log }
    : undefined;
  const withVerdict = findPreviousReviewWithVerdict({
    comments: opts.comments,
    reviews: opts.reviews,
    inlines: opts.inlines,
    botUsername: opts.botUsername,
    marker: opts.marker,
    ...(carryTrust ? { trust: carryTrust } : {}),
  });
  if (!withVerdict) return { kind: "no-previous" };
  if (withVerdict.state !== "success") return { kind: "refused", reason: "previous review not success" };
  // A verified block on another head falls back with the payload exposed;
  // the clean-merge check below may still prove it a verified ancestor.
  const pendingPayload =
    withVerdict.resolved?.source === "text" && withVerdict.resolved.reason === "head-rule"
      ? withVerdict.resolved.payload
      : undefined;
  let findings = withVerdict.findings;
  let blockers = withVerdict.resolved?.facts.hasOpenBlockers ?? hasOpenBlockers(findings);
  if (blockers && !pendingPayload) {
    return { kind: "refused", reason: "previous review has open findings" };
  }
  if (shaMatches(withVerdict.sha, opts.headSha)) {
    // Pi redelivery: the head already names this green verdict. Re-publish
    // it without a model so a duplicate delivery leaves one effective
    // verdict. The legacy path keeps refusing as already reviewed.
    if (opts.redeliverCarried === true && withVerdict.carriedFrom && !blockers) {
      return {
        kind: "carried",
        markdown: withVerdict.body,
        previousSha: withVerdict.carriedFrom,
        findings,
      };
    }
    return { kind: "refused", reason: "head already reviewed" };
  }
  // Prefer the signed head as the ancestry anchor when it verifies; the
  // marker SHA otherwise. A mismatch between the two on a verified block
  // refuses below unless the merge proves the signed head.
  const anchorSha = pendingPayload?.head ?? withVerdict.sha;
  const clean = await checkCleanMerge({
    previousSha: anchorSha,
    pullFilenames: opts.pullFilenames,
    ...(opts.pullRenamed !== undefined ? { pullRenamed: opts.pullRenamed } : {}),
    ...(opts.strictRenames !== undefined ? { strictRenames: opts.strictRenames } : {}),
    ...(opts.requirePullFiles !== undefined ? { requirePullFiles: opts.requirePullFiles } : {}),
    ...(opts.useNoRenames !== undefined ? { useNoRenames: opts.useNoRenames } : {}),
    ...(opts.targetTipSha !== undefined ? { targetTipSha: opts.targetTipSha } : {}),
    ...(opts.label !== undefined ? { label: opts.label } : {}),
    git: opts.git,
    cwd: opts.cwd,
    env: opts.env,
    log: opts.log,
  });
  if (!clean.eligible) return { kind: "refused", reason: clean.reason ?? "not eligible" };
  if (pendingPayload) {
    if (!clean.parent1 || !shaMatches(clean.parent1, pendingPayload.head)) {
      return { kind: "refused", reason: "previous review has open findings" };
    }
    // Verified ancestor: the signed head is the merge's first parent, so the
    // signed entries drive the open-blocker check like an exact head match.
    const refreshed = resolveReviewFacts({
      body: withVerdict.body,
      inlines: withVerdict.inlineSubset,
      carryMarker: opts.marker,
      trust: { ...carryTrust, ancestorOk: true },
    });
    if (refreshed.source !== "typed") return { kind: "refused", reason: "previous review has open findings" };
    findings = [...new Set(refreshed.facts.carryLines)];
    blockers = refreshed.facts.hasOpenBlockers;
  }
  if (blockers) {
    return { kind: "refused", reason: "previous review has open findings" };
  }
  return {
    kind: "carried",
    markdown: buildCarriedMarkdown({
      marker: opts.marker,
      headSha: opts.headSha,
      previousSha: withVerdict.sha,
      targetBranch: opts.targetBranch,
      findings,
    }),
    previousSha: withVerdict.sha,
    findings,
  };
}

/**
 * Settings-gated carry attempt without a model. Returns the published result
 * when the head qualifies, else undefined to run today's delta review. The
 * `publish` callback keeps `review.ts` as the only `publishReviewResult`
 * caller, so this file stays free of that import cycle.
 */
export async function tryCarryReview<T>(opts: {
  settingsEnabled: boolean;
  comments: readonly Comment[];
  reviews: readonly PullReview[];
  inlines: readonly InlineComment[];
  botUsername: string;
  marker: string;
  headSha: string;
  targetBranch: string;
  pullFilenames: readonly string[];
  git: GitRunner;
  cwd: string;
  env: Record<string, string | undefined>;
  log?: (message: string) => void;
  reviewLabel: string;
  persist: (markdown: string) => Promise<void>;
  publish: (markdown: string, previousSha: string, findings: string[]) => Promise<T>;
  /** Signed-block verification coordinates (secret, identity, repo/PR). The evaluated head is set here. */
  trust?: ReviewTrustCtx;
  /** Recorded target tip the merge's second parent must equal or descend from (Pi path). */
  targetTipSha?: string;
  /** True when any PR file is a rename: declines as ambiguous (Pi path). */
  pullRenamed?: boolean;
  /** When true, a rename score in the merge diff declines as ambiguous (Pi path). */
  strictRenames?: boolean;
  /** Retained for callers of the earlier Pi-only guard; PR files are now required on both paths. */
  requirePullFiles?: boolean;
  /** When true, the merge diff passes `--no-renames` (Pi path). */
  useNoRenames?: boolean;
  /** Log prefix for the git half of the gate (`carry`, `pi carry`). */
  label?: string;
  /** When true, a head that already names this carried verdict republishes it (Pi redelivery). */
  redeliverCarried?: boolean;
}): Promise<T | undefined> {
  if (!opts.settingsEnabled) return undefined;
  const evaluated = await evaluateCarry(opts);
  if (evaluated.kind === "carried") {
    await opts.persist(evaluated.markdown);
    opts.log?.(`review_carry ${opts.reviewLabel}@${opts.headSha} from ${evaluated.previousSha}`);
    return await opts.publish(evaluated.markdown, evaluated.previousSha, evaluated.findings);
  }
  if (evaluated.kind === "refused") {
    opts.log?.(`carry refused for ${opts.reviewLabel}@${opts.headSha}: ${evaluated.reason}`);
  }
  return undefined;
}
