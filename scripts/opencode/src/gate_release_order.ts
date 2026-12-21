/**
 * Nightly publication order steps 2-6 (reserve the tag, create and read
 * back the GHCR version refs, create and read back the Release, then
 * move `latest`). Split out of `release.ts` by the file-size ratchet;
 * the step-1 recheck and CLI stay there. The same steps finish an
 * interrupted reserved release on a later night (`finishReservedReleaseInOrder`):
 * every step is guarded (exact refs untouched, absent created, other
 * bytes a reported conflict, an existing Release's recorded digests
 * verified), so a resume writes only what is actually missing.
 */

import { getGhcrManifestState } from "./ghcr_manifest.ts";
import { ensureGhcrVersionRef, putGhcrManifestFromDigest } from "./ghcr_write.ts";
import { verifyPublishedGitHubRelease } from "./release_publication.ts";
import {
  createPublishedGitHubRelease,
  formatReleaseTagMessage,
  highestPublishedReleaseVersion,
  listPublishedReleaseVersions,
  type ReleaseTagTuple,
  reserveReleaseTag,
} from "./release_receipt.ts";
import { SafeDetailError } from "./safe_detail.ts";
import { compareVersions } from "./semver.ts";

type PublishGitHubOutcome = "published" | "already-published" | "conflict";

interface PublishVersionRefAction {
  side: "reviewer" | "worker";
  image: string;
  ref: string;
  action: "created" | "exact";
}

interface PublishGitHubConflict {
  side: "reviewer" | "worker";
  image: string;
  ref: string;
  expectedDigest: string;
  actualDigests: string[];
}

export interface PublishGitHubResult {
  outcome: PublishGitHubOutcome;
  sha: string;
  /** Gate-bound version this call published or confirmed. */
  version: string;
  tagCreated: boolean;
  releaseCreated: boolean;
  /** True after the gate-target path read back tag + Release following publication. */
  verified: boolean;
  /** Step 3 actions taken before any stop, in side order. */
  versionRefs: PublishVersionRefAction[];
  /** True when the Release was marked GitHub's latest (highest published semver). */
  makeLatest: boolean;
  /** True only when step 6 left both `latest` refs at this version (moved or already exact; never for an older version). */
  latestMoved: boolean;
  /** Set only on the step-3 `conflict` outcome: the tag stays, no Release/`latest` followed. */
  conflict?: PublishGitHubConflict;
}

export interface GateReleaseSide {
  side: "reviewer" | "worker";
  image: string;
  digest: string;
}

type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

export interface PublicationStepsOpts {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  fetchImpl?: FetchImpl;
  ghcr: { token: string; actor?: string; baseUrl?: string; fetchImpl?: FetchImpl };
  sha: string;
  version: string;
  tuple: ReleaseTagTuple;
  sides: readonly GateReleaseSide[];
  /** Release notes body, or a lazy builder invoked only when a Release must be created. */
  body: string | (() => string | Promise<string>);
  bump?: string;
  override: boolean;
  /** Completion log sink (default: console.log). Resumes pass a quiet sink so stdout stays machine-readable. */
  logLine?: (line: string) => void;
}

/** Append the `## Images` section recording each side's tested `image@digest` (the receipt a later readback verifies). */
export function releaseBodyWithImages(body: string, sides: readonly GateReleaseSide[]): string {
  return (
    `${body}\n\n## Images\n\n` +
    sides.map(({ side, image, digest }) => `- ${side}: \`${image}@${digest}\``).join("\n") +
    "\n"
  );
}

/**
 * Run publication steps 2-6 for the already-rechecked bound tuple.
 * Stops at the first failure; a step-3 conflict returns the `conflict`
 * outcome (tag left reserved, no Release or `latest` move).
 */
export async function publishGateReleaseInOrder(
  opts: PublicationStepsOpts & { bump: string }
): Promise<PublishGitHubResult> {
  return runPublicationSteps2To6(opts);
}

/**
 * Finish an already-reserved release (its tag tuple was proven by the
 * caller) from the first missing step. Identical guards to first
 * publication; the tag reservation validates the existing ref instead
 * of creating one, and the notes body stays lazy so an existing
 * Release (verified by its recorded digests) never rebuilds it.
 */
export async function finishReservedReleaseInOrder(opts: PublicationStepsOpts): Promise<PublishGitHubResult> {
  return runPublicationSteps2To6({ bump: "resume", ...opts, logLine: opts.logLine ?? (() => undefined) });
}

async function runPublicationSteps2To6(opts: PublicationStepsOpts & { bump: string }): Promise<PublishGitHubResult> {
  const { apiUrl, token, owner, repo, fetchImpl } = opts;
  const expectedVersion = opts.version;
  const resolvedSha = opts.sha;
  const tuple = opts.tuple;
  const sides = opts.sides;
  const ghcrTokenCache = new Map<string, string>();
  const ghcrOpts = {
    token,
    actor: opts.ghcr.actor,
    baseUrl: opts.ghcr.baseUrl,
    fetchImpl: opts.ghcr.fetchImpl,
    tokenCache: ghcrTokenCache,
  };
  // Step 2 (reserve): the annotated tag carries the machine-readable
  // tuple. An existing ref continues only for the same commit +
  // version + digests; anything else throws before any GHCR write.
  const reserved = await reserveReleaseTag({
    apiUrl,
    token,
    owner,
    repo,
    sha: resolvedSha,
    version: expectedVersion,
    message: formatReleaseTagMessage(tuple),
    expectedTuple: tuple,
    fetchImpl,
  });
  // Step 3 (create the GHCR version refs): absent creates from the
  // tested candidate, exact is left untouched, other bytes are never
  // overwritten — that side stops the night as a `conflict` with the
  // tag left in place and no Release or `latest` move following.
  const versionRefs: PublishVersionRefAction[] = [];
  for (const { side, image, digest } of sides) {
    const ensured = await ensureGhcrVersionRef({ ...ghcrOpts, image, ref: expectedVersion, expectedDigest: digest });
    if (ensured.kind === "conflict") {
      const conflict: PublishGitHubConflict = {
        side,
        image,
        ref: expectedVersion,
        expectedDigest: digest,
        actualDigests: ensured.digests,
      };
      return {
        outcome: "conflict",
        sha: resolvedSha,
        version: expectedVersion,
        tagCreated: reserved.tagCreated,
        releaseCreated: false,
        verified: false,
        versionRefs,
        makeLatest: false,
        latestMoved: false,
        conflict,
      };
    }
    if (ensured.kind === "unknown") {
      throw new SafeDetailError(
        `GHCR version ref create for ${side} ${image}:${expectedVersion} is unknown: ${ensured.detail}; ` +
          `tag ${expectedVersion} stays reserved, no Release created`
      );
    }
    versionRefs.push({ side, image, ref: expectedVersion, action: ensured.kind === "created" ? "created" : "exact" });
  }
  // Step 4 (read back): both version refs must prove the tested digests
  // before any Release exists.
  for (const { side, image, digest } of sides) {
    const state = await getGhcrManifestState({ ...ghcrOpts, image, ref: expectedVersion, expectedDigest: digest });
    if (state.kind !== "exact") {
      const pointedAt = state.kind === "conflict" && state.digests.length > 0 ? ` at ${state.digests.join(", ")}` : "";
      throw new SafeDetailError(
        `publication readback failed: ${side} image ${image}:${expectedVersion} is ${state.kind}${pointedAt}, expected exact ${digest}: ${state.detail}`
      );
    }
  }
  // Step 5 (receipt): create the Release for the reserved tag with both
  // digests in the notes, marked latest only when it is the highest
  // published semver (from the paginated list), then the independent
  // tag + Release readback.
  const githubOpts = { apiUrl, token, owner, repo, fetchImpl };
  const highestBefore = highestPublishedReleaseVersion(await listPublishedReleaseVersions(githubOpts));
  const makeLatest = highestBefore === null || compareVersions(expectedVersion, highestBefore) >= 0;
  const body = opts.body;
  const createdRelease = await createPublishedGitHubRelease({
    ...githubOpts,
    version: expectedVersion,
    body,
    makeLatest,
    expectedReleaseDigests: sides.map(({ side, image, digest }) => ({ side, image, digest })),
  });
  const verified = await verifyPublishedGitHubRelease({ ...githubOpts, sha: resolvedSha, version: expectedVersion });
  // Step 6 (`latest` last): recheck this is still the highest released
  // semver, then move each `latest` verifying each move. An older
  // version never moves `latest`.
  const highestAfter = highestPublishedReleaseVersion(await listPublishedReleaseVersions(githubOpts));
  let latestMoved = false;
  if (highestAfter === expectedVersion) {
    for (const { side, image, digest } of sides) {
      // Guarded move: a `latest` already at the tested digest (an
      // interrupted run may have moved one side) is left untouched —
      // only the side that is missing or wrong is PUT, then read back.
      const before = await getGhcrManifestState({ ...ghcrOpts, image, ref: "latest", expectedDigest: digest });
      if (before.kind === "exact") continue;
      if (before.kind === "unknown") {
        throw new SafeDetailError(
          `latest move for ${side} ${image}:latest is unknown: ${before.detail}; verified Release ${expectedVersion} stays published`
        );
      }
      const put = await putGhcrManifestFromDigest({ ...ghcrOpts, image, ref: "latest", expectedDigest: digest });
      if (put.kind === "unknown") {
        throw new SafeDetailError(
          `latest move for ${side} ${image}:latest is unknown: ${put.detail}; verified Release ${expectedVersion} stays published`
        );
      }
      const state = await getGhcrManifestState({ ...ghcrOpts, image, ref: "latest", expectedDigest: digest });
      if (state.kind !== "exact") {
        const pointedAt =
          state.kind === "conflict" && state.digests.length > 0 ? ` at ${state.digests.join(", ")}` : "";
        throw new SafeDetailError(
          `latest readback failed: ${side} image ${image}:latest is ${state.kind}${pointedAt}, expected exact ${digest}: ${state.detail}`
        );
      }
    }
    latestMoved = true;
  }
  const outcome: PublishGitHubOutcome =
    reserved.tagCreated || createdRelease.releaseCreated ? "published" : "already-published";
  (opts.logLine ?? console.log)(
    `${outcome === "published" ? "Published" : "Confirmed existing"} ${expectedVersion} bump=${opts.bump}${opts.override ? " override" : ""} tagCreated=${reserved.tagCreated} releaseCreated=${createdRelease.releaseCreated} verified=${verified.sha}`
  );
  return {
    outcome,
    sha: resolvedSha,
    version: expectedVersion,
    tagCreated: reserved.tagCreated,
    releaseCreated: createdRelease.releaseCreated,
    verified: true,
    versionRefs,
    makeLatest,
    latestMoved,
  };
}
