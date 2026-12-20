/**
 * Half-finished release detection for the nightly gate: a semver tag
 * newer than the newest published Release, or a tag carrying the
 * publication tuple with no published Release, holds the night before
 * target selection and writes nothing. Split out of
 * `release_allocation_check.ts` by the file-size ratchet.
 */

import { type GhcrManifestState, getGhcrManifestState } from "./ghcr_manifest.ts";
import {
  type AllocationSide,
  compareVersions,
  GITHUB_LIST_PAGE_SIZE,
  isRecord,
  parseVersionTag,
  RELEASE_ALLOCATION_LIST_MAX_PAGES,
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

/**
 * Half-finished release detection, run at the start of every night
 * before the already-released no-op and before selecting a target: a
 * semver tag newer than the newest published Release, or a tag carrying
 * the publication tuple with no published Release, holds the night and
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
    }
    if (!candidate) return { kind: "clear" };

    const missingSteps: string[] = [];
    const conflicts: PartialReleaseConflict[] = [];
    if (candidate.tuple) {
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
      const tags: Array<{ version: string; sha: string }> = [];
      for (let page = 1; page <= RELEASE_ALLOCATION_LIST_MAX_PAGES; page += 1) {
        const list = await client.request("GET", `/tags?per_page=${GITHUB_LIST_PAGE_SIZE}&page=${page}`);
        if (list.status !== 200) {
          throw new Error(`GitHub tags list page ${page} -> ${list.status} (${list.text.length} bytes)`);
        }
        const parsed = JSON.parse(list.text) as unknown;
        if (!Array.isArray(parsed)) throw new Error("GitHub tags list response is not an array");
        for (const entry of parsed) {
          if (!isRecord(entry) || typeof entry.name !== "string") {
            throw new Error("GitHub tags list entry is malformed");
          }
          if (!parseVersionTag(entry.name)) continue;
          const commitSha =
            isRecord(entry.commit) && typeof entry.commit.sha === "string" ? entry.commit.sha.trim().toLowerCase() : "";
          if (!/^[0-9a-f]{40}$/.test(commitSha)) {
            throw new Error(
              `GitHub tag ${entry.name} does not carry a peeled commit sha (got ${commitSha.length} chars)`
            );
          }
          tags.push({ version: entry.name, sha: commitSha });
        }
        if (parsed.length < GITHUB_LIST_PAGE_SIZE) return tags;
      }
      throw new Error(
        `GitHub tags list exceeds the searched pages (bound: ${RELEASE_ALLOCATION_LIST_MAX_PAGES} pages)`
      );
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
