import type { BumpKind } from "./release.ts";

export interface BindingStep {
  sha: string;
  bump: BumpKind;
  touchesWorkflows: boolean;
}

export interface ShaAllocation {
  reuseVersion: string | null;
  baseVersion: string | null;
  steps: BindingStep[];
  taken: readonly string[];
  targetSha: string;
  nextVersion: (latest: string | null, bump: BumpKind) => string;
}

/**
 * One release version per releasable target, assigned at release time.
 *
 * Pure so tests can drive it with mocked tags/refs: every caller that sees
 * the same inputs computes the same version (overlapping runs and retries
 * agree), and the patch-until-free loop means a version is never handed to
 * two SHAs. Only the target allocates: commits between the base and the
 * target consume no version. The bump is the strongest change of any commit
 * in `base..target` (including workflow-touching commits, whose code ships
 * with the next releasable target). Workflow-touching targets bind null
 * (the release backfills instead). A SHA that already owns a tag reuses it;
 * existing tags are never moved.
 */
function bumpRank(bump: BumpKind): number {
  if (bump === "initial") return 4;
  if (bump === "major") return 3;
  if (bump === "minor") return 2;
  return 1;
}

function maxBump(a: BumpKind, b: BumpKind): BumpKind {
  return bumpRank(a) >= bumpRank(b) ? a : b;
}

export function strongestBump(bumps: readonly BumpKind[]): BumpKind | null {
  let best: BumpKind | null = null;
  for (const bump of bumps) {
    best = best === null ? bump : maxBump(best, bump);
  }
  return best;
}

/** Single allocation from the base: one bump, then patch-until-free against all tags. */
export function allocateReleaseVersion(opts: {
  baseVersion: string | null;
  bump: BumpKind;
  taken: readonly string[];
  nextVersion: (latest: string | null, bump: BumpKind) => string;
}): string {
  let candidate = opts.nextVersion(opts.baseVersion, opts.bump);
  const taken = new Set(opts.taken);
  while (taken.has(candidate)) {
    candidate = opts.nextVersion(candidate, "patch");
  }
  return candidate;
}

/** `git describe --long` style build identifier: never a semver tag, never pushed as one. */
export function describeCandidateIdentifier(base: string | null, count: number, sha: string): string {
  const short = sha.slice(0, 12).toLowerCase();
  return `${base ?? "v0.0.0"}-${count}-g${short}`;
}

export function allocateShaVersion(allocation: ShaAllocation): string | null {
  if (allocation.reuseVersion) return allocation.reuseVersion;
  const targetIndex = allocation.steps.findIndex((step) => step.sha === allocation.targetSha);
  if (targetIndex < 0) return null;
  if (allocation.steps[targetIndex]?.touchesWorkflows) return null;
  const bumps = allocation.steps.slice(0, targetIndex + 1).map((step) => step.bump);
  // No ancestor tag: the first release is v1.0.0 (plus patch-until-free).
  if (allocation.baseVersion === null) {
    return allocateReleaseVersion({
      baseVersion: null,
      bump: "initial",
      taken: allocation.taken,
      nextVersion: allocation.nextVersion,
    });
  }
  const strongest = strongestBump(bumps) ?? "patch";
  return allocateReleaseVersion({
    baseVersion: allocation.baseVersion,
    bump: strongest,
    taken: allocation.taken,
    nextVersion: allocation.nextVersion,
  });
}

/** Fail when a version is bound to more than one SHA (pairs, since a Map cannot hold the collision). */
export function assertSingleOwner(bindings: ReadonlyArray<readonly [string, string]>): void {
  const owners = new Map<string, string>();
  for (const [version, sha] of bindings) {
    const seen = owners.get(version);
    if (seen !== undefined && seen !== sha) {
      throw new Error(`Version ${version} is bound to two SHAs (${seen} and ${sha})`);
    }
    owners.set(version, sha);
  }
}

export interface ShaBindingDeps {
  listTags: () => string[];
  peeledCommit: (tag: string) => string | null;
  isAncestor: (commit: string, sha: string) => boolean;
  commitsInRange: (base: string | null, sha: string) => string[];
  contractAt: (ref: string) => string | null;
  touchesWorkflows: (sha: string) => boolean;
  classify: (previous: string | null, current: string) => BumpKind;
  nextVersion: (latest: string | null, bump: BumpKind) => string;
  compareMax: (a: string, b: string) => number;
}

export interface ShaBinding {
  version: string | null;
  reuse: string | null;
  base: string | null;
  bump: BumpKind | null;
}

/**
 * Git-backed binding behind injected queries so the walk stays testable:
 * the newest ancestor tag is the base, every commit from after the base
 * through the target allocates in history order, and the target reuses its
 * own tag when it already has one.
 */
export function describeShaBinding(fullSha: string, deps: ShaBindingDeps): ShaBinding {
  const tags = deps.listTags();
  const reuse = tags.filter((tag) => deps.peeledCommit(tag) === fullSha).at(-1) ?? null;
  if (reuse) return { version: reuse, reuse, base: null, bump: null };
  let base: string | null = null;
  for (const tag of tags) {
    const commit = deps.peeledCommit(tag);
    if (!commit || !deps.isAncestor(commit, fullSha)) continue;
    if (!base || deps.compareMax(tag, base) > 0) base = tag;
  }
  // Per-commit before/after diffs: prev advances through every commit
  // (including workflow-touching ones) so a BREAKING line added and removed
  // inside one night still surfaces as the strongest bump of the range.
  let prev: string | null = base ? (deps.contractAt(base) ?? "") : null;
  const commits = deps.commitsInRange(base, fullSha);
  const steps: BindingStep[] = commits.map((commit) => {
    const contract = deps.contractAt(commit) ?? "";
    const touches = deps.touchesWorkflows(commit);
    const step: BindingStep = { sha: commit, bump: deps.classify(prev, contract), touchesWorkflows: touches };
    prev = contract;
    return step;
  });
  if (commits.length === 0) return { version: null, reuse: null, base, bump: null };
  if (deps.touchesWorkflows(fullSha)) return { version: null, reuse: null, base, bump: null };
  const bump = base === null ? ("initial" as BumpKind) : (strongestBump(steps.map((step) => step.bump)) ?? "patch");
  const version = allocateShaVersion({
    reuseVersion: null,
    baseVersion: base,
    steps,
    taken: tags,
    targetSha: fullSha,
    nextVersion: deps.nextVersion,
  });
  return { version, reuse: null, base, bump: version ? bump : null };
}
