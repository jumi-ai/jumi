/**
 * Shared `vX.Y.Z` parsing and comparison for the nightly release flow:
 * allocation, publication ordering, the Release receipt, and partial
 * release detection all read semver tags through this one parser so a
 * rule change edits a single place.
 */

/** Parse a strict `vX.Y.Z` tag into its numeric parts, or null for anything else. */
export function parseVersionTag(version: string): { major: number; minor: number; patch: number } | null {
  const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/** Numeric semver comparison for `vX.Y.Z` tags (either side unparseable falls back to string order). */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersionTag(a);
  const pb = parseVersionTag(b);
  if (!pa || !pb) return a < b ? -1 : a > b ? 1 : 0;
  return pa.major - pb.major || pa.minor - pb.minor || pa.patch - pb.patch;
}
