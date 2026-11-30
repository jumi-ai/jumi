import type { BumpKind } from "./release.ts";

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
