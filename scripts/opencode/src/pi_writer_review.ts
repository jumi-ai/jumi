/**
 * Pi writer/reviewer routing (jumi#1117).
 *
 * One opt-in deployment toggle reuses the legacy preference semantics from
 * #1058 (never the old strict exclusion) for Pi routes. Family identity is
 * `provider|model` only (effort, payer, pool, credential, endpoint, and
 * profile name never create a distinct writer). Repo narrowing and the
 * deployment allowlist stay ceilings; routing never widens the chain, the
 * payer scope, or a second merge gate.
 */

import { stripIndependentFallbackLine, withIndependentFallbackLine } from "./independent_review_fallback.ts";
import { PI_HOP_MAX_ROUTES } from "./pi_hop.ts";
import { type PiProfileCatalog, piFamilyOf } from "./pi_profiles.ts";
import type { ProvenanceLookup, ProvenanceStore } from "./provenance.ts";
import { chooseRandomStartIndex } from "./runners.ts";

/** Single deployment toggle. Default off: unset or any value but `1` is disabled. */
export const PI_WRITER_REVIEW_ROUTING_ENV = "JUMI_PI_WRITER_REVIEW_ROUTING" as const;

/** True only when the deployment opts into writer/reviewer routing. */
export function piWriterReviewRoutingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env[PI_WRITER_REVIEW_ROUTING_ENV] ?? "").trim() === "1";
}

/** Diagnostic used when writers are not established; ordinary chain applies, never a refusal. */
const PI_WRITER_REVIEW_UNKNOWN_DIAGNOSTIC = "provenance-unknown/independence-not-established";

/** Family for a catalog entry (same rule as a resolved route). */
function piCatalogFamily(def: Pick<PiProfileCatalog[string], "provider" | "model">): string {
  return piFamilyOf(def.provider, def.model);
}

/** Family for a route name via the catalog; `undefined` when the name is not configured. */
export function piFamilyForRouteName(catalog: PiProfileCatalog, name: string): string | undefined {
  const def = catalog[name.trim()];
  if (!def) return undefined;
  try {
    return piCatalogFamily(def);
  } catch {
    return undefined;
  }
}

/** Writer families from a durable lookup (contributors plus publisher), first-seen order. */
export function piWriterFamiliesFromLookup(lookup: ProvenanceLookup): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const stamps = [...(lookup.contributors ?? []), ...(lookup.publisher ? [lookup.publisher] : [])];
  for (const stamp of stamps) {
    const type = (stamp.type ?? "").trim();
    const model = (stamp.model ?? "").trim();
    if (!type || !model) continue;
    const family = piFamilyOf(type, model);
    if (!seen.has(family)) {
      seen.add(family);
      out.push(family);
    }
  }
  return out;
}

/**
 * Deterministic unit interval for one job key (FNV-1a). Production uses this
 * as the stable random start so retries of the same work keep the choice;
 * tests inject `random` to control the draw.
 */
export function piStableUnitInterval(key: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const unsigned = hash >>> 0;
  return (unsigned % 1000000) / 1000000;
}

/** Best-effort failed-route extraction from a previous error (`pi:<name>` marker).
 * The `pi:` marker must start the string or follow a non-word character so
 * embedded occurrences inside other tokens (notably `api:`, `copy:`) never
 * mis-rotate the route chain. */
export function piFailedRouteFromPrevError(prevError: string | null | undefined): string | undefined {
  if (!prevError) return undefined;
  const match = /(?:^|[^A-Za-z0-9_])pi:([A-Za-z0-9._-]+)/.exec(prevError);
  return match?.[1]?.trim() || undefined;
}

function rotateNamesForStart(names: readonly string[], startIndex: number): string[] {
  const copy = [...names];
  if (copy.length <= 1) return copy;
  const normalized = ((Math.trunc(startIndex) % copy.length) + copy.length) % copy.length;
  if (normalized === 0) return copy;
  return [...copy.slice(normalized), ...copy.slice(0, normalized)];
}

/**
 * Effective worker route names: order first across the whole eligible list,
 * then cap the ordered result at `PI_HOP_MAX_ROUTES` so each job still
 * attempts at most two routes.
 * - Disabled: ordinary order, capped (routing off keeps the first two
 *   allowlisted routes).
 * - Follow-up/conflict with known writer families: start at the first
 *   writer-family route still in the eligible chain; otherwise ordinary.
 * - Fresh implement: random start once (controlled `random` in tests,
 *   stable hash otherwise); a `failedRouteName` rotates past the failure
 *   without consulting `random` again, so retries keep the choice.
 * A fresh implement start on `[a, b, c]` yields the chosen route plus its
 * successor in allowlist order, wrapping (for example start 2 gives
 * `[c, a]`).
 */
export function orderPiWorkerRouteNames(input: {
  names: readonly string[];
  catalog: PiProfileCatalog;
  enabled: boolean;
  random?: () => number;
  failedRouteName?: string | null | undefined;
  writerFamilies?: readonly string[] | undefined;
  stableKey?: string | undefined;
}): string[] {
  const names = [...input.names];
  if (names.length <= 1) return names;
  if (!input.enabled) return names.slice(0, PI_HOP_MAX_ROUTES);
  const families = (input.writerFamilies ?? []).map((f) => f.trim().toLowerCase()).filter(Boolean);
  if (families.length > 0) {
    const familyByName = new Map<string, string>();
    for (const name of names) {
      const family = piFamilyForRouteName(input.catalog, name);
      if (family) familyByName.set(name, family.toLowerCase());
    }
    const idx = names.findIndex((name) => {
      const family = familyByName.get(name);
      return family != null && families.includes(family);
    });
    const stickyOrdered = idx > 0 ? rotateNamesForStart(names, idx) : names;
    if (input.failedRouteName) {
      const failedIndex = stickyOrdered.findIndex((name) => name === input.failedRouteName);
      if (failedIndex >= 0) return rotateNamesForStart(stickyOrdered, failedIndex + 1).slice(0, PI_HOP_MAX_ROUTES);
    }
    return stickyOrdered.slice(0, PI_HOP_MAX_ROUTES);
  }
  if (input.failedRouteName) {
    const failedIndex = names.findIndex((name) => name === input.failedRouteName);
    if (failedIndex >= 0) return rotateNamesForStart(names, failedIndex + 1).slice(0, PI_HOP_MAX_ROUTES);
  }
  const random = input.random ?? (() => piStableUnitInterval(input.stableKey ?? names.join("|")));
  const start = chooseRandomStartIndex(names.length, random);
  return rotateNamesForStart(names, start).slice(0, PI_HOP_MAX_ROUTES);
}

export interface PiReviewRouting {
  /** Attempt order: preferred non-writers first, writer families appended for quota fallback. */
  routes: string[];
  writerFamilies: string[];
  /** True when no non-writer family exists (mixed writers or full coverage). */
  fallbackAtSelection: boolean;
  provenanceStatus: string;
  diagnostic: string;
}

/**
 * Effective review route names with legacy preference semantics.
 * Ordering sees the whole eligible list first then caps the ordered result
 * at `PI_HOP_MAX_ROUTES`, so a non-writer family placed third is still
 * preferred even though each job attempts at most two routes. Disabled
 * keeps the ordinary eligible order, capped (routing off keeps the first
 * two allowlisted routes).
 * Disabled or unknown/pending/failed/unreadable provenance keeps the
 * ordinary eligible chain with an independence-not-established diagnostic
 * and never refuses. Known provenance prefers every non-writer family;
 * when none remains the whole chain is kept and the actual same-family
 * verdict is disclosed by the caller.
 */
export function resolvePiReviewRouteNames(input: {
  names: readonly string[];
  catalog: PiProfileCatalog;
  provenance: ProvenanceLookup;
  enabled: boolean;
}): PiReviewRouting {
  const names = [...input.names];
  const status = input.provenance.status;
  if (!input.enabled) {
    return {
      routes: names.slice(0, PI_HOP_MAX_ROUTES),
      writerFamilies: [],
      fallbackAtSelection: false,
      provenanceStatus: status,
      diagnostic: "",
    };
  }
  if (status === "unknown") {
    return {
      routes: names.slice(0, PI_HOP_MAX_ROUTES),
      writerFamilies: [],
      fallbackAtSelection: false,
      provenanceStatus: status,
      diagnostic: `${PI_WRITER_REVIEW_UNKNOWN_DIAGNOSTIC}: ordinary reviewer chain applies with independence not attested`,
    };
  }
  if (status === "pending" || status === "failed") {
    const job =
      input.provenance.jobId != null
        ? ` (job ${input.provenance.jobId}${input.provenance.jobKind ? ` ${input.provenance.jobKind}` : ""})`
        : "";
    return {
      routes: names.slice(0, PI_HOP_MAX_ROUTES),
      writerFamilies: [],
      fallbackAtSelection: false,
      provenanceStatus: status,
      diagnostic: `writer provenance ${status} for ${input.provenance.headSha}${job}; ordinary reviewer chain applies with independence not attested`,
    };
  }
  const writerFamilies = piWriterFamiliesFromLookup(input.provenance);
  if (writerFamilies.length === 0) {
    return {
      routes: names.slice(0, PI_HOP_MAX_ROUTES),
      writerFamilies: [],
      fallbackAtSelection: false,
      provenanceStatus: status,
      diagnostic: `known provenance for ${input.provenance.headSha} names no resolvable writer; ordinary reviewer chain applies with independence not attested`,
    };
  }
  const lowered = new Set(writerFamilies.map((f) => f.toLowerCase()));
  const unmapped: string[] = [];
  for (const name of names) {
    if (!piFamilyForRouteName(input.catalog, name)) unmapped.push(name);
  }
  if (unmapped.length > 0) {
    return {
      routes: names.slice(0, PI_HOP_MAX_ROUTES),
      writerFamilies: [],
      fallbackAtSelection: false,
      provenanceStatus: status,
      diagnostic: `reviewer lacks independence group for ${input.provenance.headSha} (unmapped: ${unmapped.join(", ")}); ordinary reviewer chain applies with independence not attested`,
    };
  }
  const preferred = names.filter((name) => {
    const family = piFamilyForRouteName(input.catalog, name);
    return family != null && !lowered.has(family.toLowerCase());
  });
  if (preferred.length > 0) {
    const remainder = names.filter((name) => !preferred.includes(name));
    return {
      routes: [...preferred, ...remainder].slice(0, PI_HOP_MAX_ROUTES),
      writerFamilies,
      fallbackAtSelection: false,
      provenanceStatus: status,
      diagnostic: "",
    };
  }
  return {
    routes: names.slice(0, PI_HOP_MAX_ROUTES),
    writerFamilies,
    fallbackAtSelection: true,
    provenanceStatus: status,
    diagnostic: `no eligible reviewer for ${input.provenance.headSha} (writers: ${writerFamilies.join(", ")}); falling back to the whole reviewer chain`,
  };
}

/** Lookup helper: exact-head review provenance, never throws (unreadable => unknown). */
async function piLookupForReviewJob(input: {
  provenance?: import("./provenance.ts").ProvenanceStore | undefined;
  forge: string;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  branch?: string;
}): Promise<import("./provenance.ts").ProvenanceLookup> {
  const head = input.headSha;
  if (!input.provenance) {
    return {
      status: "unknown",
      forge: input.forge,
      owner: input.owner,
      repo: input.repo,
      prNumber: input.prNumber,
      branch: input.branch ?? "",
      headSha: head,
      contributors: [],
      publisher: null,
    };
  }
  try {
    return await input.provenance.lookupForReview(
      {
        forge: input.forge,
        owner: input.owner,
        repo: input.repo,
        prNumber: input.prNumber,
        headSha: head,
        ...(input.branch ? { branch: input.branch } : {}),
      },
      undefined
    );
  } catch {
    return {
      status: "unknown",
      forge: input.forge,
      owner: input.owner,
      repo: input.repo,
      prNumber: input.prNumber,
      branch: input.branch ?? "",
      headSha: head,
      contributors: [],
      publisher: null,
    };
  }
}

/** Lookup helper: exact-head worker provenance for stickiness, never throws. */
async function piWriterFamiliesForHead(input: {
  provenance?: import("./provenance.ts").ProvenanceStore | undefined;
  forge: string;
  owner: string;
  repo: string;
  headSha: string;
}): Promise<{ families: string[]; status: string }> {
  if (!input.provenance || !input.headSha.trim()) return { families: [], status: "unknown" };
  try {
    const lookup = await input.provenance.lookupByHead(input.forge, input.owner, input.repo, input.headSha);
    if (lookup.status !== "known") return { families: [], status: lookup.status };
    return { families: piWriterFamiliesFromLookup(lookup), status: lookup.status };
  } catch {
    return { families: [], status: "unknown" };
  }
}

/** True when the actual review route shares a writer family. */
export function piIsSameFamilyReview(
  routeName: string,
  catalog: PiProfileCatalog,
  writerFamilies: readonly string[]
): boolean {
  if (writerFamilies.length === 0) return false;
  const family = piFamilyForRouteName(catalog, routeName);
  if (!family) return false;
  const lowered = family.toLowerCase();
  return writerFamilies.some((w) => w.toLowerCase() === lowered);
}

/** Parent-owned disclosure: add the line iff the actual verdict is same-family, strip otherwise. */
export function piApplyReviewDisclosure(markdown: string, sameFamily: boolean): string {
  if (!sameFamily) return stripIndependentFallbackLine(markdown);
  return withIndependentFallbackLine(stripIndependentFallbackLine(markdown));
}

/** Resolve review attempt order for one Pi review job (toggle-gated). */
export async function resolvePiReviewRoutesForJob(input: {
  enabled: boolean;
  names: readonly string[];
  catalog: PiProfileCatalog;
  provenance?: ProvenanceStore | undefined;
  forge: string;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  branch: string;
  log: (message: string) => void;
}): Promise<{ routes: string[]; writerFamilies: string[] }> {
  if (!input.enabled || input.names.length === 0)
    return { routes: [...input.names].slice(0, PI_HOP_MAX_ROUTES), writerFamilies: [] };
  const lookup = await piLookupForReviewJob({
    provenance: input.provenance,
    forge: input.forge,
    owner: input.owner,
    repo: input.repo,
    prNumber: input.prNumber,
    headSha: input.headSha,
    branch: input.branch,
  });
  if (
    lookup.status === "known" &&
    String(lookup.headSha ?? "")
      .trim()
      .toLowerCase() !==
      String(input.headSha ?? "")
        .trim()
        .toLowerCase()
  ) {
    const diagnostic = `writer provenance head ${lookup.headSha || "missing"} does not match exact head ${input.headSha}; ordinary reviewer chain applies with independence not attested`;
    input.log(`pi reviewer routing: ${diagnostic}`);
    return { routes: [...input.names].slice(0, PI_HOP_MAX_ROUTES), writerFamilies: [] };
  }
  const routing = resolvePiReviewRouteNames({
    names: input.names,
    catalog: input.catalog,
    provenance: lookup,
    enabled: true,
  });
  if (routing.diagnostic) input.log(`pi reviewer routing: ${routing.diagnostic}`);
  return { routes: routing.routes, writerFamilies: routing.writerFamilies };
}

/** Order worker attempt routes for one Pi worker job (toggle-gated, sticky writers). */
export async function orderPiWorkerRoutesForJob(input: {
  enabled: boolean;
  names: readonly string[];
  catalog: PiProfileCatalog;
  kind: string;
  random?: () => number;
  prevError?: string | null | undefined;
  stableKey: string;
  provenance?: ProvenanceStore | undefined;
  provenanceForge: string;
  owner: string;
  repo: string;
  headSha: string;
  log: (message: string) => void;
}): Promise<string[]> {
  if (!input.enabled || input.names.length === 0) return [...input.names].slice(0, PI_HOP_MAX_ROUTES);
  const failedRouteName = piFailedRouteFromPrevError(input.prevError ?? null);
  if (input.kind !== "implement") {
    const stick = await piWriterFamiliesForHead({
      provenance: input.provenance,
      forge: input.provenanceForge,
      owner: input.owner,
      repo: input.repo,
      headSha: input.headSha,
    });
    if (stick.families.length > 0) input.log(`pi writer routing: sticky writer family ${stick.families.join(",")}`);
    return orderPiWorkerRouteNames({
      names: input.names,
      catalog: input.catalog,
      enabled: true,
      random: input.random,
      failedRouteName,
      writerFamilies: stick.families,
      stableKey: input.stableKey,
    });
  }
  return orderPiWorkerRouteNames({
    names: input.names,
    catalog: input.catalog,
    enabled: true,
    random: input.random,
    failedRouteName,
    stableKey: input.stableKey,
  });
}

/** Whether the actual final reviewer route triggers the parent-owned family disclosure. */
export function piReviewDisclosureDecision(input: {
  enabled: boolean;
  routeName: string;
  catalog: PiProfileCatalog;
  writerFamilies: readonly string[];
}): boolean {
  return input.enabled && piIsSameFamilyReview(input.routeName, input.catalog, input.writerFamilies);
}

/** Apply same-family disclosure to a review verdict (toggle-gated). */
export function disclosePiReviewVerdict(input: {
  enabled: boolean;
  markdown: string;
  routeName: string;
  catalog: PiProfileCatalog;
  writerFamilies: readonly string[];
  log: (message: string) => void;
}): string {
  const sameFamily = piReviewDisclosureDecision(input);
  if (sameFamily) input.log(`pi reviewer routing: same-family review by ${input.routeName}; disclosure added`);
  return piApplyReviewDisclosure(input.markdown, sameFamily);
}
