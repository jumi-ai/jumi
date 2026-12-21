/**
 * Half-finished release enumeration for the nightly gate: every
 * unpublished tuple tag (oldest first in the returned candidate list),
 * any plain semver tag newer than the newest published Release, and
 * the newest published tuple tag when one of its steps is incomplete.
 * Split out of `release_allocation_check.ts` by the file-size ratchet;
 * `release_resume.ts` consumes this enumeration to finish proven
 * reservations and hold everything else. Read-only: writes nothing.
 */

import { type GhcrManifestState, getGhcrManifestState } from "./ghcr_manifest.ts";
import { type AllocationSide, listSemVerTags, type RemoteAllocationRequest } from "./release_allocation_check.ts";
import { createGitHubReleaseClient, PROMOTE_DIGEST_RE } from "./release_publication.ts";
import {
  highestPublishedReleaseVersion,
  listPublishedReleaseVersions,
  parseReleaseTagTuple,
  type ReleaseTagTuple,
} from "./release_receipt.ts";
import { compareVersions, parseVersionTag } from "./semver.ts";

interface PartialReleaseDeps {
  listTags: () => Promise<Array<{ version: string; sha: string }>>;
  listReleases: () => Promise<Array<{ tagName: string; draft: boolean }>>;
  tagTuple: (version: string) => Promise<ReleaseTagTuple | null>;
  manifestState: (side: AllocationSide, ref: string, expectedDigest: string) => Promise<GhcrManifestState>;
  images: Record<AllocationSide, string>;
}

interface PartialReleaseConflict {
  side: AllocationSide;
  image: string;
  expectedDigest: string;
  actualDigests: string[];
}

export interface ReleaseCandidateInfo {
  version: string;
  /** Peeled commit the tag ref resolves to. */
  sha: string;
  tuple: ReleaseTagTuple | null;
  published: boolean;
  missingSteps: string[];
  conflicts: PartialReleaseConflict[];
}

export type ReleaseEnumeration =
  | {
      kind: "ok";
      candidates: ReleaseCandidateInfo[];
      newestPublishedRelease: string | null;
      /** The newest published Release's tag, when known (tuple null for legacy/plain tags). */
      highestPublished: { version: string; sha: string; tuple: ReleaseTagTuple | null } | null;
    }
  | { kind: "unknown"; detail: string };

type AssessOutcome =
  { kind: "ok"; missingSteps: string[]; conflicts: PartialReleaseConflict[] } | { kind: "unknown"; detail: string };

async function assessCandidate(
  deps: PartialReleaseDeps,
  candidate: { version: string; sha: string; tuple: ReleaseTagTuple | null; published: boolean }
): Promise<AssessOutcome> {
  const missingSteps: string[] = [];
  const conflicts: PartialReleaseConflict[] = [];
  if (!candidate.tuple) {
    missingSteps.push("3 create GHCR version refs (tag carries no tuple to verify against)");
    missingSteps.push("4 read back GHCR version refs (tag carries no tuple to verify against)");
    if (!candidate.published) missingSteps.push("5 create GitHub Release");
    missingSteps.push("6 move latest (tag carries no tuple to verify against)");
    return { kind: "ok", missingSteps, conflicts };
  }
  const tuple = candidate.tuple;
  if (tuple.version !== candidate.version || tuple.sha.trim().toLowerCase() !== candidate.sha.trim().toLowerCase()) {
    missingSteps.push(
      `2 reserve tag (tag ${candidate.version} peels to ${candidate.sha}, tuple carries version=${tuple.version} sha=${tuple.sha})`
    );
  }
  const tupleDigests: Record<AllocationSide, string> = {
    reviewer: tuple.reviewerDigest,
    worker: tuple.workerDigest,
  };
  const notExact: AllocationSide[] = [];
  for (const side of ["reviewer", "worker"] as const) {
    const state = await deps.manifestState(side, candidate.version, tupleDigests[side]);
    if (state.kind === "unknown") {
      return {
        kind: "unknown",
        detail: `${side} version manifest evidence is uncertain for partial tag ${candidate.version}: ${state.detail}`,
      };
    }
    if (state.kind === "exact") continue;
    notExact.push(side);
    if (state.kind === "absent") {
      missingSteps.push(`3 create GHCR version ref (${side} absent)`);
    } else {
      const actual = state.digests.length > 0 ? state.digests.join(", ") : "an image with no linux/amd64 child";
      missingSteps.push(
        `3 create GHCR version ref (${side} conflict: expected ${tupleDigests[side]}, actual ${actual})`
      );
      conflicts.push({
        side,
        image: deps.images[side],
        expectedDigest: tupleDigests[side],
        actualDigests: state.digests,
      });
    }
  }
  if (notExact.length > 0) {
    missingSteps.push(`4 read back GHCR version refs (${notExact.join(", ")} not exact)`);
  }
  if (!candidate.published) {
    missingSteps.push("5 create GitHub Release");
  }
  const latestNotExact: AllocationSide[] = [];
  for (const side of ["reviewer", "worker"] as const) {
    const state = await deps.manifestState(side, "latest", tupleDigests[side]);
    if (state.kind === "unknown") {
      return {
        kind: "unknown",
        detail: `${side} latest manifest evidence is uncertain for partial tag ${candidate.version}: ${state.detail}`,
      };
    }
    if (state.kind !== "exact") latestNotExact.push(side);
  }
  if (latestNotExact.length > 0) {
    missingSteps.push(`6 move latest (${latestNotExact.join(", ")} not at the tuple digest)`);
  }
  return { kind: "ok", missingSteps, conflicts };
}

/**
 * Echoes for hold reports: a field is emitted only in the shape a
 * real reservation carries (semver tag, 40-hex SHA, sha256 digest,
 * numeric run id + attempt, login-shaped override actor); anything
 * else collapses to a fixed placeholder. The override reason is
 * free text from the dispatching actor, so only its presence is
 * reported, never its contents.
 */
function safeVersionEcho(value: string): string {
  return parseVersionTag(value.trim()) ? value.trim() : "(invalid)";
}

function safeShaEcho(value: string): string {
  return /^[0-9a-f]{40}$/i.test(value.trim()) ? value.trim().toLowerCase() : "(invalid)";
}

function safeDigestEcho(value: string): string {
  return PROMOTE_DIGEST_RE.test(value.trim()) ? value.trim() : "(invalid)";
}

function safeNumericEcho(value: string): string {
  return /^\d+$/.test(value.trim()) ? value.trim() : "(invalid)";
}

function safeActorEcho(value: string): string {
  return /^[A-Za-z0-9-]+$/.test(value.trim()) ? value.trim() : "(invalid)";
}

function tupleSummary(tuple: ReleaseTagTuple | null): string {
  if (!tuple) return "none";
  const override =
    tuple.overrideActor || tuple.overrideReason
      ? ` overrideActor=${tuple.overrideActor ? safeActorEcho(tuple.overrideActor) : "(absent)"} overrideReason=${tuple.overrideReason ? "(present)" : "(absent)"}`
      : "";
  return (
    `version=${safeVersionEcho(tuple.version)} sha=${safeShaEcho(tuple.sha)} reviewer=${safeDigestEcho(tuple.reviewerDigest)} ` +
    `worker=${safeDigestEcho(tuple.workerDigest)} run=${safeNumericEcho(tuple.runId)} attempt=${safeNumericEcho(tuple.attempt)}${override}`
  );
}

/** Human-readable one-line summary of a candidate's missing steps (for hold reports). */
export function candidateDetail(candidate: ReleaseCandidateInfo, newestPublishedRelease: string | null): string {
  const conflictSummary =
    candidate.conflicts.length > 0
      ? `; post-reservation conflict on ${candidate.conflicts
          .map(
            (entry) =>
              `${entry.side} expected ${safeDigestEcho(entry.expectedDigest)} actual ${entry.actualDigests.map(safeDigestEcho).join(", ") || "(none)"}`
          )
          .join("; ")}`
      : "";
  return (
    `tag ${safeVersionEcho(candidate.version)} on ${safeShaEcho(candidate.sha)}; newest published Release ${newestPublishedRelease ? safeVersionEcho(newestPublishedRelease) : "none"}; ` +
    `tuple ${tupleSummary(candidate.tuple)}; missing steps: ${candidate.missingSteps.join("; ")}${conflictSummary}`
  ).replace(/[\r\n]+/g, " ");
}

/**
 * Enumerate half-finished candidates in ascending semver order. A
 * candidate is: any semver tag with no published Release that carries
 * a tuple (plus any plain semver tag newer than the newest published
 * Release, which can never be proven), or the newest published tuple
 * tag when a step is incomplete. Uncertain manifest evidence anywhere
 * makes the whole enumeration unknown — holds must never guess.
 */
async function enumerateReleaseCandidates(deps: PartialReleaseDeps): Promise<ReleaseEnumeration> {
  try {
    const tags = (await deps.listTags())
      .filter((tag) => parseVersionTag(tag.version) !== null)
      .sort((a, b) => compareVersions(a.version, b.version));
    const releases = await deps.listReleases();
    const published = releases
      .filter((release) => !release.draft && parseVersionTag(release.tagName) !== null)
      .map((release) => release.tagName);
    const publishedSet = new Set(published);
    const newestPublishedRelease = highestPublishedReleaseVersion(published);

    const candidates: ReleaseCandidateInfo[] = [];
    for (const tag of tags) {
      if (publishedSet.has(tag.version)) continue;
      const tuple = await deps.tagTuple(tag.version);
      const newerThanNewest =
        newestPublishedRelease === null || compareVersions(tag.version, newestPublishedRelease) > 0;
      if (!tuple && !newerThanNewest) continue;
      const assessed = await assessCandidate(deps, { version: tag.version, sha: tag.sha, tuple, published: false });
      if (assessed.kind === "unknown") return assessed;
      candidates.push({
        version: tag.version,
        sha: tag.sha,
        tuple,
        published: false,
        missingSteps: assessed.missingSteps,
        conflicts: assessed.conflicts,
      });
    }

    let highestPublished: { version: string; sha: string; tuple: ReleaseTagTuple | null } | null = null;
    if (newestPublishedRelease !== null) {
      const tag = tags.find((entry) => entry.version === newestPublishedRelease);
      if (tag) {
        const tuple = await deps.tagTuple(tag.version);
        highestPublished = { version: tag.version, sha: tag.sha, tuple };
        if (tuple) {
          const assessed = await assessCandidate(deps, {
            version: tag.version,
            sha: tag.sha,
            tuple,
            published: true,
          });
          if (assessed.kind === "unknown") return assessed;
          if (assessed.missingSteps.length > 0 || assessed.conflicts.length > 0) {
            candidates.push({
              version: tag.version,
              sha: tag.sha,
              tuple,
              published: true,
              missingSteps: assessed.missingSteps,
              conflicts: assessed.conflicts,
            });
          }
        }
      } else {
        highestPublished = { version: newestPublishedRelease, sha: "", tuple: null };
      }
    }

    candidates.sort((a, b) => compareVersions(a.version, b.version));
    return { kind: "ok", candidates, newestPublishedRelease, highestPublished };
  } catch (error) {
    // Fixed wording only: this detail feeds the rolling-issue hold
    // report, so a thrown message (which may quote a remote body)
    // never rides along; the raw error stays in the run log.
    const invalidJson = error instanceof SyntaxError || (error instanceof Error && error.name === "SyntaxError");
    return {
      kind: "unknown",
      detail: invalidJson ? "release enumeration returned invalid JSON" : "release enumeration failed",
    };
  }
}

type PartialReleaseRequest = Omit<RemoteAllocationRequest, "targetSha" | "reviewerDigest" | "workerDigest"> & {
  reviewerImage: string;
  workerImage: string;
};

/** Production enumeration deps: paginated tag/Release lists, tag tuple reads, authenticated GHCR manifests at the tuple digests. */
function remoteEnumerationDeps(opts: PartialReleaseRequest): PartialReleaseDeps {
  const client = createGitHubReleaseClient({
    apiUrl: opts.apiUrl,
    token: opts.token,
    owner: opts.owner,
    repo: opts.repo,
    fetchImpl: opts.githubFetchImpl,
  });
  const ghcrTokenCache = new Map<string, string>();
  const images: Record<AllocationSide, string> = {
    reviewer: opts.reviewerImage,
    worker: opts.workerImage,
  };
  const githubOpts = {
    apiUrl: opts.apiUrl,
    token: opts.token,
    owner: opts.owner,
    repo: opts.repo,
    fetchImpl: opts.githubFetchImpl,
  };
  return {
    images,
    async listTags() {
      const listed = await listSemVerTags((method, path, body) => client.request(method, path, body));
      if (listed.kind === "unknown") throw new Error(listed.detail);
      return listed.tags;
    },
    async listReleases() {
      const versions = await listPublishedReleaseVersions(githubOpts);
      return versions.map((tagName) => ({ tagName, draft: false }));
    },
    async tagTuple(version) {
      const ref = await client.request("GET", `/git/ref/tags/${encodeURIComponent(version)}`);
      if (ref.status !== 200) {
        throw new Error(`GitHub ref tags/${version} -> ${ref.status} (${ref.text.length} bytes)`);
      }
      const parsed = JSON.parse(ref.text) as { object?: { sha?: string; type?: string } };
      const refSha = parsed.object?.sha ?? "";
      const refType = parsed.object?.type ?? "";
      if (!refSha || (refType !== "commit" && refType !== "tag")) {
        throw new Error(`GitHub ref tags/${version} is missing a commit/tag object`);
      }
      const { message } = await client.tagObject(refSha, refType);
      return parseReleaseTagTuple(message);
    },
    manifestState: (side, ref, expectedDigest) =>
      getGhcrManifestState({
        image: images[side],
        ref,
        expectedDigest,
        token: opts.token,
        actor: opts.ghcrActor,
        baseUrl: opts.ghcrBaseUrl,
        fetchImpl: opts.ghcrFetchImpl,
        tokenCache: ghcrTokenCache,
      }),
  };
}

/** Start-of-night enumeration with production remote deps in one call. */
export async function enumerateRemoteReleaseCandidates(req: PartialReleaseRequest): Promise<ReleaseEnumeration> {
  return enumerateReleaseCandidates(remoteEnumerationDeps(req));
}
