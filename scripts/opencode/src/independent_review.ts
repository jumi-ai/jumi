import type { ProvenanceLookup } from "./provenance.ts";
import type { IndependentReviewConfig, NamedRunner, RunnerStamp } from "./runners.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Prefix for historical fail-closed refusals. New code never produces it:
 * independent review is a preference with automatic fallback, never a
 * refusal. Kept so rows skipped before the preference change stay
 * recognizable (terminal + kickable) and a board kick on the same commit
 * runs a real review.
 */
export const INDEPENDENT_REVIEW_UNAVAILABLE_PREFIX = "Independent review unavailable:";
export const PROVENANCE_UNKNOWN_DIAGNOSTIC = "provenance-unknown/independence-not-established";

/** One short line published when the chosen reviewer's family also wrote the head. */
export const INDEPENDENT_REVIEW_FALLBACK_LINE = "Reviewer family also wrote this PR: no other family available";

export function isIndependentReviewRefusal(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return reason.startsWith(INDEPENDENT_REVIEW_UNAVAILABLE_PREFIX);
}

/** Family identity ignores effort/variant AND credential: a subscription Claude
 * and an API-key Claude on the same model are the same writer. Same family
 * across levels or billing stays one family. Nothing is guessed from harness,
 * provider prefix, or fuzzy model-name matching. */
function independenceIdentityKey(type: string, model: string): string {
  return `${type.trim().toLowerCase()}|${model.trim()}`;
}

function identityKeyOfStamp(stamp: RunnerStamp): string | undefined {
  const type = (stamp.type ?? "").trim();
  const model = (stamp.model ?? "").trim();
  if (!type || !model) return undefined;
  return independenceIdentityKey(type, model);
}

function identityKeyOfRunner(runner: { type?: string; model: string }): string | undefined {
  const type = (runner.type ?? "opencode").trim();
  const model = (runner.model ?? "").trim();
  if (!type || !model) return undefined;
  return independenceIdentityKey(type, model);
}

function describeIdentity(type: string, model: string): string {
  return `${type.trim()}:${model.trim()}`;
}

function buildFamilyMap(policy: IndependentReviewConfig): Map<string, string> {
  const map = new Map<string, string>();
  for (const [family, members] of Object.entries(policy.groups)) {
    for (const member of members) {
      const key = independenceIdentityKey(member.type, member.model);
      const owner = map.get(key);
      if (owner && owner !== family) {
        throw new Error(
          `Invalid JUMI_RUNNERS_FILE: independence identity ${member.type}:${member.model} in contradictory groups ${owner} and ${family}`
        );
      }
      map.set(key, family);
    }
  }
  return map;
}

function familyOfStamp(stamp: RunnerStamp, familyMap: Map<string, string>): string | undefined {
  const key = identityKeyOfStamp(stamp);
  if (!key) return undefined;
  return familyMap.get(key);
}

function familyOfRunner(runner: { type?: string; model: string }, familyMap: Map<string, string>): string | undefined {
  const key = identityKeyOfRunner(runner);
  if (!key) return undefined;
  return familyMap.get(key);
}

/** True when the stamp's independence family is one of the writer families. */
export function isWriterFamilyRunner(
  policy: IndependentReviewConfig,
  writerFamilies: readonly string[],
  runner: { type?: string; model: string }
): boolean {
  if (writerFamilies.length === 0) return false;
  try {
    const family = familyOfRunner(runner, buildFamilyMap(policy));
    return family != null && writerFamilies.includes(family);
  } catch {
    return false;
  }
}

const CHECK_LINE_RE = /<!--\s*jumi-check:\s*(success|failure)(?:\s*;.*?)?\s*-->\s*$/i;

/** Remove every parent-owned fallback disclosure line. The fallback line is
 * parent-owned: child output (file artifact or MCP verdict) must never be
 * able to forge it on an independent review, so the parent strips any such
 * line when not in fallback and normalizes to the canonical placement when
 * in fallback. Matching is by substring so quoted or emphasized forgeries
 * are also removed. Identity when the line is absent. */
export function stripIndependentFallbackLine(markdown: string): string {
  if (!markdown.includes(INDEPENDENT_REVIEW_FALLBACK_LINE)) return markdown;
  const kept = markdown.split("\n").filter((line) => !line.includes(INDEPENDENT_REVIEW_FALLBACK_LINE));
  const collapsed = kept.join("\n").replace(/\n{3,}/g, "\n\n");
  if (collapsed.trim() === "") return "";
  return collapsed.trimEnd();
}

/** Insert the fallback line before the `jumi-check` trailer (or append when no trailer). Idempotent. */
export function withIndependentFallbackLine(markdown: string): string {
  if (markdown.includes(INDEPENDENT_REVIEW_FALLBACK_LINE)) return markdown;
  const text = markdown.trimEnd();
  if (!text) return INDEPENDENT_REVIEW_FALLBACK_LINE;
  const lines = text.split("\n");
  let trailerIndex = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;
    if (CHECK_LINE_RE.test(line)) trailerIndex = i;
    break;
  }
  if (trailerIndex >= 0) {
    const before = lines.slice(0, trailerIndex).join("\n").trimEnd();
    const trailer = lines.slice(trailerIndex).join("\n");
    const insert = before ? `${before}\n\n${INDEPENDENT_REVIEW_FALLBACK_LINE}` : INDEPENDENT_REVIEW_FALLBACK_LINE;
    return `${insert}\n${trailer}`;
  }
  return `${text}\n\n${INDEPENDENT_REVIEW_FALLBACK_LINE}`;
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
  // the ordinary chain with a diagnostic, never refuse.
  if (provenance.status === "pending" || provenance.status === "failed") {
    return unknownOutcome(
      head,
      provenance.status,
      chain,
      `writer provenance ${provenance.status} for ${head}; ordinary reviewer chain applies with independence not attested`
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
