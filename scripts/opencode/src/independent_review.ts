import {
  INDEPENDENT_REVIEW_FALLBACK_LINE,
  stripIndependentFallbackLine,
  withIndependentFallbackLine,
} from "./independent_review_fallback.ts";
import {
  buildFamilyMap,
  describeIdentity,
  familyOfRunner,
  familyOfStamp,
  identityKeyOfStamp,
} from "./independent_review_family.ts";
import type { ProvenanceLookup } from "./provenance.ts";
import type { IndependentReviewConfig, NamedRunner, RunnerStamp } from "./runners.ts";
import { errorMessage } from "./util/error.ts";

export { INDEPENDENT_REVIEW_FALLBACK_LINE, stripIndependentFallbackLine, withIndependentFallbackLine };

/**
 * Prefix for historical fail-closed refusals. New code never produces it:
 * independent review is a preference with automatic fallback, never a
 * refusal. Kept so rows skipped before the preference change stay
 * recognizable (terminal + kickable) and a board kick on the same commit
 * runs a real review.
 */
export const INDEPENDENT_REVIEW_UNAVAILABLE_PREFIX = "Independent review unavailable:";
export const PROVENANCE_UNKNOWN_DIAGNOSTIC = "provenance-unknown/independence-not-established";

export { isWriterFamilyRunner } from "./independent_review_family.ts";

export function isIndependentReviewRefusal(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return reason.startsWith(INDEPENDENT_REVIEW_UNAVAILABLE_PREFIX);
}

interface IndependentReviewDiagnostics {
  head: string;
  policy: "enabled" | "disabled";
  provenanceStatus: string;
  writers: string[];
  writerGroups: string[];
  excludedFamilies: string[];
  eligible: string[];
  chosen?: string;
  reason?: string;
  /** True when the review ran without independence (writers covered the chain or hop landed on a writer). */
  fallback?: boolean;
  fallbackReason?: string;
  untrackedNote: string;
}

export type IndependentReviewOutcome =
  | { kind: "disabled"; eligible: NamedRunner[]; diagnostics: IndependentReviewDiagnostics }
  | { kind: "unknown"; eligible: NamedRunner[]; diagnostics: IndependentReviewDiagnostics }
  | {
      kind: "selected";
      eligible: NamedRunner[];
      chosen: NamedRunner;
      excludedFamilies: string[];
      /** Full active chain in order (preferred first only in review.ts assembly, not here). */
      fullChain: NamedRunner[];
      writerFamilies: string[];
      fallback: boolean;
      fallbackReason?: string;
      diagnostics: IndependentReviewDiagnostics;
    };

function runnerLabel(runner: NamedRunner): string {
  return runner.name;
}

function stampLabel(stamp: RunnerStamp): string {
  return describeIdentity(stamp.type, stamp.model);
}

function baseDiagnostics(
  head: string,
  policy: "enabled" | "disabled",
  provenanceStatus: string
): IndependentReviewDiagnostics {
  return {
    head,
    policy,
    provenanceStatus,
    writers: [],
    writerGroups: [],
    excludedFamilies: [],
    eligible: [],
    untrackedNote:
      "independence established for recorded Jumi writers only; untracked external contributions not attested",
  };
}

function unknownOutcome(
  head: string,
  provenanceStatus: string,
  chain: NamedRunner[],
  reason: string
): { kind: "unknown"; eligible: NamedRunner[]; diagnostics: IndependentReviewDiagnostics } {
  return {
    kind: "unknown",
    eligible: [...chain],
    diagnostics: {
      ...baseDiagnostics(head, "enabled", provenanceStatus),
      eligible: chain.map(runnerLabel),
      reason,
      untrackedNote:
        provenanceStatus === "unknown"
          ? "genuinely unknown external/legacy/untracked authorship; ordinary reviewer chain applies"
          : "writer provenance not established; ordinary reviewer chain applies with independence not attested",
    },
  };
}

export function resolveIndependentReviewers(input: {
  chain: NamedRunner[];
  provenance: ProvenanceLookup;
  policy?: IndependentReviewConfig | undefined;
  headSha: string;
}): IndependentReviewOutcome {
  const head = input.headSha;
  const chain = input.chain;
  const provenance = input.provenance;
  const policy = input.policy;

  if (policy?.enabled !== true) {
    return {
      kind: "disabled",
      eligible: [...chain],
      diagnostics: {
        ...baseDiagnostics(head, "disabled", provenance.status),
        eligible: chain.map(runnerLabel),
      },
    };
  }

  // Contradictory identities fail process start (parseRunnersCatalog already
  // rejects them at load). Let the throw propagate instead of refusing.
  const familyMap = buildFamilyMap(policy);
  if (familyMap.size === 0) {
    return unknownOutcome(
      head,
      provenance.status,
      chain,
      "independence groups missing; ordinary reviewer chain applies with independence not attested"
    );
  }

  if (provenance.status === "unknown") {
    return {
      kind: "unknown",
      eligible: [...chain],
      diagnostics: {
        ...baseDiagnostics(head, "enabled", provenance.status),
        eligible: chain.map(runnerLabel),
        reason: PROVENANCE_UNKNOWN_DIAGNOSTIC,
        untrackedNote: "genuinely unknown external/legacy/untracked authorship; ordinary reviewer chain applies",
      },
    };
  }

  // Pending/failed provenance means the writers are not known yet: review on
  // the ordinary chain with a diagnostic, never refuse. Name the consulted
  // intent's job id and kind so a provenance state is traceable from the board.
  if (provenance.status === "pending" || provenance.status === "failed") {
    const job =
      provenance.jobId != null
        ? ` (job ${provenance.jobId}${provenance.jobKind ? ` ${provenance.jobKind}` : ""})`
        : "";
    return unknownOutcome(
      head,
      provenance.status,
      chain,
      `writer provenance ${provenance.status} for ${head}${job}; ordinary reviewer chain applies with independence not attested`
    );
  }

  // Known Jumi authorship: prefer every non-writer family. Writers that cannot
  // be resolved or mapped mean the writer set is not known, so the ordinary
  // chain applies with a diagnostic rather than a refusal.
  const seen = new Map<string, RunnerStamp>();
  for (const contributor of [
    ...(provenance.contributors ?? []),
    ...(provenance.publisher ? [provenance.publisher] : []),
  ]) {
    const key = identityKeyOfStamp(contributor);
    if (!key) continue;
    if (!seen.has(key)) seen.set(key, contributor);
  }
  const writers = [...seen.values()];
  const writerLabels = writers.map(stampLabel);

  if (writers.length === 0) {
    return unknownOutcome(
      head,
      provenance.status,
      chain,
      `known provenance for ${head} names no resolvable writer; ordinary reviewer chain applies with independence not attested`
    );
  }

  const writerGroups: string[] = [];
  const unmappedWriters: string[] = [];
  for (const writer of writers) {
    const family = familyOfStamp(writer, familyMap);
    if (!family) {
      unmappedWriters.push(stampLabel(writer));
      continue;
    }
    if (!writerGroups.includes(family)) writerGroups.push(family);
  }
  if (unmappedWriters.length > 0) {
    return unknownOutcome(
      head,
      provenance.status,
      chain,
      `writer lacks independence group for ${head} (unmapped: ${unmappedWriters.join(", ")}); ordinary reviewer chain applies with independence not attested`
    );
  }

  // Unmapped chain candidates likewise mean independence cannot be
  // established: review on the ordinary chain with a diagnostic.
  const unmappedCandidates: string[] = [];
  for (const runner of chain) {
    if (!familyOfRunner(runner, familyMap)) unmappedCandidates.push(runnerLabel(runner));
  }
  if (unmappedCandidates.length > 0) {
    return unknownOutcome(
      head,
      provenance.status,
      chain,
      `reviewer lacks independence group for ${head} (unmapped: ${unmappedCandidates.join(", ")}); ordinary reviewer chain applies with independence not attested`
    );
  }

  const excluded = [...writerGroups].sort();
  const preferred = chain.filter((runner) => {
    const family = familyOfRunner(runner, familyMap);
    return family != null && !excluded.includes(family);
  });

  if (preferred.length > 0) {
    const chosen = preferred[0]!;
    return {
      kind: "selected",
      eligible: preferred,
      chosen,
      excludedFamilies: excluded,
      fullChain: [...chain],
      writerFamilies: [...writerGroups],
      fallback: false,
      diagnostics: {
        head,
        policy: "enabled",
        provenanceStatus: provenance.status,
        writers: writerLabels,
        writerGroups,
        excludedFamilies: excluded,
        eligible: preferred.map(runnerLabel),
        chosen: runnerLabel(chosen),
        fallback: false,
        untrackedNote:
          "independence established for recorded Jumi writers only; untracked external contributions not attested",
      },
    };
  }

  // Every chain family already wrote the head: fall back to the whole active
  // chain under the normal selection mode instead of refusing.
  const fallbackReason = `no eligible reviewer for ${head} (writers: ${writerLabels.join(", ")}; excluded families: ${excluded.join(", ")}); falling back to the whole reviewer chain`;
  const chosen = chain[0];
  return {
    kind: "selected",
    eligible: [...chain],
    chosen: chosen!,
    excludedFamilies: excluded,
    fullChain: [...chain],
    writerFamilies: [...writerGroups],
    fallback: true,
    fallbackReason,
    diagnostics: {
      head,
      policy: "enabled",
      provenanceStatus: provenance.status,
      writers: writerLabels,
      writerGroups,
      excludedFamilies: excluded,
      eligible: chain.map(runnerLabel),
      ...(chosen ? { chosen: runnerLabel(chosen) } : {}),
      reason: fallbackReason,
      fallback: true,
      fallbackReason,
      untrackedNote:
        "independence established for recorded Jumi writers only; untracked external contributions not attested",
    },
  };
}

/**
 * Historical fail-closed reason for a provenance-store lookup failure. New
 * code never refuses on it: a lookup error means the writers are not known,
 * so the review runs on the ordinary chain with a diagnostic. Kept for
 * callers that still format the message.
 */
export function provenanceLookupFailureReason(headSha: string, message: string): string {
  return `provenance lookup failed for ${headSha} (${message}); ordinary reviewer chain applies with independence not attested`;
}

export interface StickyWorkerResolution {
  /** Index in `chain` to start from, or undefined when ordinary selection applies. */
  startIndex: number | undefined;
  /** Writer families recorded for the PR head, in first-seen order. */
  writerFamilies: string[];
  /** Writer identities for diagnostics. */
  writers: string[];
  /** Family chosen for the sticky start, when applicable. */
  stickyFamily?: string;
  /** Human-readable fallback reason when no sticky start applies. */
  reason?: string;
}

/**
 * Sticky writer family for follow-up-style worker jobs on a PR with known
 * Jumi provenance. Returns the chain index whose independence family already
 * wrote the PR, preferring the publisher family and otherwise the first
 * writer family in chain order. Returns `startIndex: undefined` for first
 * implementations, unknown/pending/failed provenance, disabled policy, or
 * when no writer family remains in the active chain (caller falls back to
 * ordinary random-start and logs `reason`).
 */
export function resolveStickyWorkerStart(input: {
  chain: readonly NamedRunner[];
  provenance: ProvenanceLookup;
  policy?: IndependentReviewConfig | undefined;
}): StickyWorkerResolution {
  const empty: StickyWorkerResolution = { startIndex: undefined, writerFamilies: [], writers: [] };
  if (input.chain.length === 0) return { ...empty, reason: "empty worker chain" };
  if (input.policy?.enabled !== true) return { ...empty, reason: "independent review disabled" };
  if (input.provenance.status !== "known") return { ...empty, reason: `provenance ${input.provenance.status}` };
  const contributors = [...(input.provenance.contributors ?? [])];
  if (input.provenance.publisher) contributors.push(input.provenance.publisher);
  if (contributors.length === 0) return { ...empty, reason: "known provenance names no writer" };

  let familyMap: Map<string, string>;
  try {
    familyMap = buildFamilyMap(input.policy);
  } catch (err) {
    return {
      ...empty,
      reason: `contradictory independence groups (${errorMessage(err)})`,
    };
  }
  const writers = contributors.map(stampLabel);
  const writerFamilies: string[] = [];
  for (const contributor of contributors) {
    const family = familyOfStamp(contributor, familyMap);
    if (!family) return { ...empty, writerFamilies, writers, reason: `writer lacks independence group` };
    if (!writerFamilies.includes(family)) writerFamilies.push(family);
  }
  if (writerFamilies.length === 0) return { ...empty, writers, reason: "no writer family" };

  const chainFamilies = input.chain.map((runner) => familyOfRunner(runner, familyMap));
  if (chainFamilies.some((family) => family == null)) {
    return { ...empty, writerFamilies, writers, reason: "worker chain has unmapped runner" };
  }
  // Prefer the publisher family so a re-pushed head stays on its last writer;
  // otherwise the first writer family in chain order keeps the choice stable.
  const publisherFamily = input.provenance.publisher ? familyOfStamp(input.provenance.publisher, familyMap) : undefined;
  const orderedFamilies =
    publisherFamily && writerFamilies.includes(publisherFamily)
      ? [publisherFamily, ...writerFamilies.filter((family) => family !== publisherFamily)]
      : writerFamilies;
  for (const family of orderedFamilies) {
    const idx = input.chain.findIndex((runner) => familyOfRunner(runner, familyMap) === family);
    if (idx >= 0) {
      return { startIndex: idx, writerFamilies, writers, stickyFamily: family };
    }
  }
  return {
    ...empty,
    writerFamilies,
    writers,
    reason: `no writer family in worker chain (writers: ${writerFamilies.join(", ")})`,
  };
}
