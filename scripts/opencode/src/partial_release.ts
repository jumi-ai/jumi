/**
 * Half-finished release detection for the nightly gate: a semver tag
 * newer than the newest published Release, a tag carrying the
 * publication tuple with no published Release, or the newest published
 * tuple tag whose `:latest` move never landed, holds the night before
 * target selection and writes nothing. Split out of
 * `release_allocation_check.ts` by the file-size ratchet.
 */

import { type GhcrManifestState, getGhcrManifestState } from "./ghcr_manifest.ts";
import {
  type AllocationSide,
  listSemVerTags,
  type RemoteAllocationRequest,
  remoteLookupDetail,
} from "./release_allocation_check.ts";
import { createGitHubReleaseClient } from "./release_publication.ts";
import {
  highestPublishedReleaseVersion,
  listPublishedReleaseVersions,
  parseReleaseTagTuple,
  type ReleaseTagTuple,
} from "./release_receipt.ts";
import { compareVersions, parseVersionTag } from "./semver.ts";

/**
 * Half-finished release detection, run at the start of every night
 * before the already-released no-op and before selecting a target: a
 * semver tag newer than the newest published Release, a tag carrying
 * the publication tuple with no published Release, or the newest
 * published tuple tag whose step-6 `:latest` move is missing (the
 * Release was created, then publication stopped), holds the night and
 * writes nothing. The report names the tag, its tuple, and which of
 * publication steps 3–6 are missing (a post-reservation GHCR conflict
 * included) — distinct from allocation-time occupancy. Automatic
 * recovery is a separate follow-up; here a partial state only holds.
 */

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

export type PartialReleaseOutcome =
  | { kind: "clear" }
  | { kind: "unknown"; detail: string }
  | {
      kind: "partial-release";
      version: string;
      sha: string;
      tuple: ReleaseTagTuple | null;
      newestPublishedRelease: string | null;
      missingSteps: string[];
      conflicts: PartialReleaseConflict[];
      detail: string;
    };

async function detectPartialRelease(deps: PartialReleaseDeps): Promise<PartialReleaseOutcome> {
  try {
    const tags = (await deps.listTags())
      .filter((tag) => parseVersionTag(tag.version) !== null)
      .sort((a, b) => compareVersions(b.version, a.version));
    const releases = await deps.listReleases();
    const published = releases
      .filter((release) => !release.draft && parseVersionTag(release.tagName) !== null)
      .map((release) => release.tagName);
    const publishedSet = new Set(published);
    const newestPublishedRelease = highestPublishedReleaseVersion(published);

    let candidate: { version: string; sha: string; tuple: ReleaseTagTuple | null } | null = null;
    const newerTags =
      newestPublishedRelease === null
        ? tags
        : tags.filter((tag) => compareVersions(tag.version, newestPublishedRelease) > 0);
    if (newerTags.length > 0) {
      const tag = newerTags[0] as { version: string; sha: string };
      candidate = { version: tag.version, sha: tag.sha, tuple: await deps.tagTuple(tag.version) };
    } else {
      for (const tag of tags) {
        if (publishedSet.has(tag.version)) continue;
        const tuple = await deps.tagTuple(tag.version);
        if (tuple) {
          candidate = { version: tag.version, sha: tag.sha, tuple };
          break;
        }
      }
      if (!candidate && newestPublishedRelease !== null) {
        // A release that stopped after step 5 (its Release exists) but
        // before or during step 6 leaves `:latest` on the previous
        // digest: the newest published tuple tag is the candidate, and
        // the checks below report it half-finished instead of clear. A
        // published tag with no tuple is a legacy/historical release;
        // it cannot be verified against a tuple and stays clear.
        const tag = tags.find((entry) => entry.version === newestPublishedRelease);
        if (tag) {
          const tuple = await deps.tagTuple(tag.version);
          if (tuple) candidate = { version: tag.version, sha: tag.sha, tuple };
        }
      }
    }
    if (!candidate) return { kind: "clear" };

    const missingSteps: string[] = [];
    const conflicts: PartialReleaseConflict[] = [];
    if (candidate.tuple) {
      if (
        candidate.tuple.version !== candidate.version ||
        candidate.tuple.sha.trim().toLowerCase() !== candidate.sha.trim().toLowerCase()
      ) {
        missingSteps.push(
          `2 reserve tag (tag ${candidate.version} peels to ${candidate.sha}, tuple carries version=${candidate.tuple.version} sha=${candidate.tuple.sha})`
        );
      }
      const tupleDigests: Record<AllocationSide, string> = {
        reviewer: candidate.tuple.reviewerDigest,
        worker: candidate.tuple.workerDigest,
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
      if (!publishedSet.has(candidate.version)) {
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
    } else {
      missingSteps.push("3 create GHCR version refs (tag carries no tuple to verify against)");
      missingSteps.push("4 read back GHCR version refs (tag carries no tuple to verify against)");
      if (!publishedSet.has(candidate.version)) {
        missingSteps.push("5 create GitHub Release");
      }
      missingSteps.push("6 move latest (tag carries no tuple to verify against)");
    }

    // The published fallback candidate is half-finished only when a
    // step is actually missing: a newest published tuple tag whose
    // version refs and `:latest` are all exact is a complete release.
    if (publishedSet.has(candidate.version) && missingSteps.length === 0 && conflicts.length === 0) {
      return { kind: "clear" };
    }

    const tupleSummary = candidate.tuple
      ? `version=${candidate.tuple.version} sha=${candidate.tuple.sha} reviewer=${candidate.tuple.reviewerDigest} ` +
        `worker=${candidate.tuple.workerDigest} run=${candidate.tuple.runId} attempt=${candidate.tuple.attempt}` +
        (candidate.tuple.overrideActor
          ? ` overrideActor=${candidate.tuple.overrideActor} overrideReason=${candidate.tuple.overrideReason ?? ""}`
          : "")
      : "none";
    const conflictSummary =
      conflicts.length > 0
        ? `; post-reservation conflict on ${conflicts
            .map(
              (entry) =>
                `${entry.side} expected ${entry.expectedDigest} actual ${entry.actualDigests.join(", ") || "(none)"}`
            )
            .join("; ")}`
        : "";
    const detail =
      `tag ${candidate.version} on ${candidate.sha}; newest published Release ${newestPublishedRelease ?? "none"}; ` +
      `tuple ${tupleSummary}; missing steps: ${missingSteps.join("; ")}${conflictSummary}`;
    return {
      kind: "partial-release",
      version: candidate.version,
      sha: candidate.sha,
      tuple: candidate.tuple,
      newestPublishedRelease,
      missingSteps,
      conflicts,
      detail: detail.replace(/[\r\n]+/g, " "),
    };
  } catch (error) {
    return { kind: "unknown", detail: remoteLookupDetail("partial release check", error) };
  }
}

type PartialReleaseRequest = Omit<RemoteAllocationRequest, "targetSha" | "reviewerDigest" | "workerDigest"> & {
  reviewerImage: string;
  workerImage: string;
};

/** Production partial-release deps: paginated tag/Release lists, tag tuple reads, authenticated GHCR manifests at the tuple digests. */
function remotePartialReleaseDeps(opts: PartialReleaseRequest): PartialReleaseDeps {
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

/** Start-of-night partial-release check with production remote deps in one call. */
export async function checkPartialRelease(req: PartialReleaseRequest): Promise<PartialReleaseOutcome> {
  return detectPartialRelease(remotePartialReleaseDeps(req));
}
