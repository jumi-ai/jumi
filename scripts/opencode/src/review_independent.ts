import { logDiagnostic } from "./diagnostics.ts";
import {
  INDEPENDENT_REVIEW_FALLBACK_LINE,
  type IndependentReviewOutcome,
  isWriterFamilyRunner,
  stripIndependentFallbackLine,
  withIndependentFallbackLine,
} from "./independent_review.ts";
import {
  type CooldownOrdering,
  describeAttemptOrder,
  type IndependentReviewConfig,
  type NamedRunner,
  orderChainForJob,
  orderChainForRetry,
  type RunnerSelectionMode,
  type RunnerStamp,
} from "./runners.ts";

/** Mutable preference state threaded through reviewPullRequest. */
export interface IndependentReviewChainState {
  policy: IndependentReviewConfig | undefined;
  writerFamilies: string[];
  writersKnown: boolean;
  fallbackAtSelection: boolean;
  fallbackReason: string | undefined;
  selectionDone: boolean;
}

export function initialIndependentReviewChainState(): IndependentReviewChainState {
  return {
    policy: undefined,
    writerFamilies: [],
    writersKnown: false,
    fallbackAtSelection: false,
    fallbackReason: undefined,
    selectionDone: false,
  };
}

/**
 * Branch on an independent-review outcome: unknown/disabled keeps the
 * ordinary chain, full-writer fallback keeps the whole chain, and a
 * preferred set random-starts over that set with writer families appended
 * so quota/auth/provider hops continue into them instead of ending.
 */
export function planIndependentChain(input: {
  active: NamedRunner[];
  outcome: IndependentReviewOutcome;
  policy: IndependentReviewConfig | undefined;
  runnerSelection: RunnerSelectionMode;
  failedRunner?: string | null;
  runnerRandom?: () => number;
  cooldownOrdering?: CooldownOrdering;
  log: (message: string) => void;
  review: string;
  head: string;
}): { effectiveChain: NamedRunner[]; state: IndependentReviewChainState } {
  const { active, outcome, policy, runnerSelection, failedRunner, runnerRandom, cooldownOrdering, log, review, head } =
    input;
  const state = initialIndependentReviewChainState();
  if (outcome.kind === "disabled" || outcome.kind === "unknown") {
    return { effectiveChain: outcome.eligible, state };
  }
  if (outcome.fallback) {
    state.policy = policy;
    state.writerFamilies = [...outcome.writerFamilies];
    state.writersKnown = true;
    state.fallbackAtSelection = true;
    state.fallbackReason = outcome.fallbackReason;
    return { effectiveChain: outcome.eligible, state };
  }
  state.policy = policy;
  state.writerFamilies = [...outcome.writerFamilies];
  state.writersKnown = true;
  const preferred = outcome.eligible;
  const preferredNames = new Set(preferred.map((r) => r.name));
  const remainder = active.filter((r) => !preferredNames.has(r.name));
  let rotatedPreferred: NamedRunner[];
  if (preferred.length > 1) {
    rotatedPreferred = failedRunner
      ? orderChainForRetry(preferred, runnerSelection, runnerRandom ?? Math.random, failedRunner, cooldownOrdering)
      : orderChainForJob(preferred, runnerSelection, runnerRandom ?? Math.random, cooldownOrdering);
    if (rotatedPreferred.length === 0) rotatedPreferred = [...preferred];
  } else {
    rotatedPreferred = [...preferred];
  }
  logDiagnostic(log, "runner_selection", {
    review,
    head,
    selection: runnerSelection,
    start: rotatedPreferred[0]?.name ?? null,
    order: describeAttemptOrder([...rotatedPreferred, ...remainder]),
  });
  state.selectionDone = true;
  return { effectiveChain: [...rotatedPreferred, ...remainder], state };
}

/** Parent-owned fallback disclosure applier for one review run. */
export function createIndependentFallbackApplier(input: {
  state: IndependentReviewChainState;
  log: (message: string) => void;
  reviewLabel: string;
  head: string;
  getRunnerStamp: () => RunnerStamp | undefined;
  getRunner: () => string | undefined;
}): { applyMarkdown: (markdown: string) => string } {
  let logged = false;
  const fellBackForRunner = (): { fellBack: boolean; reason?: string } => {
    if (!input.state.writersKnown || !input.state.policy) return { fellBack: false };
    const stamp = input.getRunnerStamp();
    if (!stamp) return { fellBack: false };
    if (!isWriterFamilyRunner(input.state.policy, input.state.writerFamilies, stamp)) return { fellBack: false };
    if (input.state.fallbackAtSelection && input.state.fallbackReason) {
      return { fellBack: true, reason: input.state.fallbackReason };
    }
    return {
      fellBack: true,
      reason: `reviewer shares writer family (${input.state.writerFamilies.join(", ")}); ${INDEPENDENT_REVIEW_FALLBACK_LINE}`,
    };
  };
  const applyMarkdown = (markdown: string): string => {
    const check = fellBackForRunner();
    // Parent-owned disclosure: add iff fallback, strip otherwise, so child
    // output can never forge the line on an independent review. Stripping
    // first also normalizes a forged line to the canonical placement.
    if (!check.fellBack) return stripIndependentFallbackLine(markdown);
    const withLine = withIndependentFallbackLine(stripIndependentFallbackLine(markdown));
    if (!logged) {
      logged = true;
      logDiagnostic(input.log, "independent_review", {
        review: input.reviewLabel,
        head: input.head,
        policy: "enabled",
        provenance_status: "known",
        writers: null,
        writer_groups: input.state.writerFamilies.join(",") || null,
        excluded: input.state.writerFamilies.join(",") || null,
        eligible: null,
        chosen: input.getRunner() ?? null,
        reason: check.reason ?? null,
        fallback: true,
        ...(check.reason ? { fallback_reason: check.reason } : {}),
      });
    }
    return withLine;
  };
  return { applyMarkdown };
}
