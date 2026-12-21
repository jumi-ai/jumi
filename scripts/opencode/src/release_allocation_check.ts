/**
 * Pre-eval nightly version allocation against GitHub and both GHCR packages.
 *
 * The releasable target's existing semver plan is the starting slot. For
 * each proposed patch slot (advancing by patch within the proposed
 * major/minor only), the slot is reconciled against canonical evidence:
 * the GitHub tag ref peeled to its commit, the exact Release state
 * (published or draft), and both GHCR version manifests read through
 * `ghcr_manifest.ts`. Both immutable source refs (`image@digest`) are
 * verified against their own candidate-status digests first, and the
 * canonical tag list is checked for any tag the target already owns.
 *
 * Dispositions per resource are recorded as diagnostics. Absent or
 * target-matching evidence is compatible; a conclusively different
 * image, another SHA's tag, or an existing (draft or published) Release
 * occupies the slot and the search advances. Uncertain evidence on
 * either side takes precedence over a conflict on the other, and
 * inconsistent ownership (for example a published Release with no tag
 * ref) stops the search: neither advances nor selects. The search is
 * bounded by `RELEASE_ALLOCATION_MAX_SLOTS` patch slots.
 *
 * A selected slot may still need a GHCR create (`missingSides`): an
 * absent version ref no longer holds the night — it goes to eval for
 * that tuple, and publication creates the ref after reserving the
 * version with the annotated Git tag. Per image, whether the ref was
 * absent or exact at admission is recorded (`admission`) and bound
 * into the publication recheck. This module only reads; it never
 * writes.
 */

import { type GhcrManifestState, getGhcrManifestState } from "./ghcr_manifest.ts";
import { createGitHubReleaseClient, PROMOTE_DIGEST_RE } from "./release_publication.ts";
import { compareVersions, parseVersionTag } from "./semver.ts";

/** Finite documented search bound: patch slots examined from the semver plan. */
export const RELEASE_ALLOCATION_MAX_SLOTS = 100;

/**
 * Finite documented bound for paginated GitHub list scans (releases and
 * tags): at 100 entries per page this covers 10,000 entries — far beyond
 * this repository's few hundred — while still failing closed instead of
 * paging forever if a list never ends.
 */
const RELEASE_ALLOCATION_LIST_MAX_PAGES = 100;
const GITHUB_LIST_PAGE_SIZE = 100;

export type AllocationSide = "reviewer" | "worker";
type AllocationResource =
  "git-ref" | "release" | "reviewer-manifest" | "worker-manifest" | "source-reviewer" | "source-worker" | "target-tags";
type AllocationDisposition = "absent" | "matching" | "occupied" | "unknown" | "inconsistent";

interface AllocationDiagnostic {
  version: string;
  resource: AllocationResource;
  disposition: AllocationDisposition;
  reason: string;
}

export type GitRefState = { kind: "absent" } | { kind: "present"; sha: string } | { kind: "unknown"; detail: string };

export type ReleaseState =
  { kind: "absent" } | { kind: "published" } | { kind: "draft" } | { kind: "unknown"; detail: string };

type TargetTagsState = { kind: "ok"; versions: string[] } | { kind: "unknown"; detail: string };

export interface AllocationDeps {
  gitRef: (version: string) => Promise<GitRefState>;
  release: (version: string) => Promise<ReleaseState>;
  manifest: (side: AllocationSide, version: string) => Promise<GhcrManifestState>;
  sourceManifest: (side: AllocationSide) => Promise<GhcrManifestState>;
  tagsOwnedByTarget: () => Promise<TargetTagsState>;
}

/** Per-image GHCR version-ref state recorded at admission (`absent` is created at publication; `exact` must stay present). */
type AdmissionSideState = "absent" | "exact";
export type AdmissionState = Record<AllocationSide, AdmissionSideState>;

export type AllocationOutcome =
  | {
      kind: "selected";
      version: string;
      /** Sides whose version ref was absent at admission (derived from `admission`). */
      missingSides: AllocationSide[];
      /** Per-image admission state bound into the publication recheck. */
      admission: AdmissionState;
      diagnostics: AllocationDiagnostic[];
    }
  | { kind: "already-tagged"; version: string; versions: string[]; diagnostics: AllocationDiagnostic[] }
  | { kind: "unknown"; version: string; diagnostics: AllocationDiagnostic[] }
  | { kind: "inconsistent"; version: string; diagnostics: AllocationDiagnostic[] }
  | { kind: "exhausted"; version: string; diagnostics: AllocationDiagnostic[] };

function nextPatch(version: string): string {
  const parsed = parseVersionTag(version);
  if (!parsed) throw new Error(`cannot advance patch of ${JSON.stringify(version)}`);
  return `v${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
}

function diag(
  version: string,
  resource: AllocationResource,
  disposition: AllocationDisposition,
  reason: string
): AllocationDiagnostic {
  return { version, resource, disposition, reason };
}

/**
 * Flatten and cap a thrown message for use in a diagnostic detail.
 * Details flow into gate reasons and step outputs, so no detail may
 * embed a raw remote body (quotes, `$(...)`, newlines): producers
 * report status + byte length instead, and thrown `JSON.parse`
 * errors — whose messages quote the input — collapse to a fixed
 * `invalid JSON` wording via `remoteLookupDetail`.
 */
function flattenErrorMessage(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, " ").trim();
  return message.length > 200 ? `${message.slice(0, 200)}...` : message;
}

export function remoteLookupDetail(context: string, error: unknown): string {
  if (error instanceof SyntaxError || (error instanceof Error && error.name === "SyntaxError")) {
    return `${context} returned invalid JSON`;
  }
  const message = flattenErrorMessage(error);
  return message ? `${context} failed: ${message}` : `${context} failed`;
}

async function safe<T>(produce: () => Promise<T>, fallback: (detail: string) => T): Promise<T> {
  try {
    return await produce();
  } catch (error) {
    return fallback(flattenErrorMessage(error));
  }
}

function manifestSlotDisposition(
  state: GhcrManifestState,
  side: AllocationSide,
  expectedDigest: string
): { disposition: AllocationDisposition; reason: string } {
  if (state.kind === "absent") {
    return { disposition: "absent", reason: `${side} version manifest absent (${state.detail})` };
  }
  if (state.kind === "exact") {
    return { disposition: "matching", reason: `${side} version manifest matches tested digest (${state.detail})` };
  }
  if (state.kind === "conflict") {
    const pointedAt = state.digests.length > 0 ? state.digests.join(", ") : "an image with no linux/amd64 child";
    return {
      disposition: "occupied",
      reason: `${side} version manifest conclusively points at ${pointedAt}, not tested digest ${expectedDigest}`,
    };
  }
  return { disposition: "unknown", reason: `${side} version manifest evidence is uncertain: ${state.detail}` };
}

/**
 * Allocate the nightly version for an untagged target starting at the
 * existing semver plan. With `boundVersion` (the publication recheck),
 * a target that already owns exactly that tag proceeds to verify the
 * bound slot; owning any other tag is a veto-shaped `already-tagged`
 * outcome, never a retarget.
 */
export async function allocateVersionAgainstRemote(opts: {
  startVersion: string;
  targetSha: string;
  reviewerDigest: string;
  workerDigest: string;
  reviewerImage: string;
  workerImage: string;
  deps: AllocationDeps;
  boundVersion?: string;
  maxSlots?: number;
}): Promise<AllocationOutcome> {
  const startVersion = opts.startVersion.trim();
  if (!parseVersionTag(startVersion)) {
    throw new Error(`allocation start version ${JSON.stringify(opts.startVersion)} is not a vX.Y.Z tag`);
  }
  const targetSha = opts.targetSha.trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(targetSha)) {
    throw new Error(`allocation target SHA ${JSON.stringify(opts.targetSha)} is not a full commit SHA`);
  }
  const digests: Record<AllocationSide, string> = {
    reviewer: opts.reviewerDigest.trim(),
    worker: opts.workerDigest.trim(),
  };
  for (const side of ["reviewer", "worker"] as const) {
    if (!PROMOTE_DIGEST_RE.test(digests[side])) {
      throw new Error(`allocation ${side} digest ${JSON.stringify(digests[side])} is not sha256:<64 hex>`);
    }
  }
  const maxSlots = opts.maxSlots ?? RELEASE_ALLOCATION_MAX_SLOTS;
  const diagnostics: AllocationDiagnostic[] = [];

  // Both immutable source refs must prove their own status digests before
  // any slot is considered; a missing or wrong source stops allocation.
  let sourceBad = false;
  for (const side of ["reviewer", "worker"] as const) {
    const image = side === "reviewer" ? opts.reviewerImage : opts.workerImage;
    const state = await safe(
      () => opts.deps.sourceManifest(side),
      (detail): GhcrManifestState => ({ kind: "unknown", detail })
    );
    if (state.kind === "exact") {
      diagnostics.push(
        diag(
          startVersion,
          `source-${side}` as AllocationResource,
          "matching",
          `${side} source ${image}@${digests[side]} matches its status digest`
        )
      );
    } else {
      sourceBad = true;
      diagnostics.push(
        diag(
          startVersion,
          `source-${side}` as AllocationResource,
          "unknown",
          `${side} source ${image}@${digests[side]} is not proven exact: ${state.detail}`
        )
      );
    }
  }
  if (sourceBad) return { kind: "unknown", version: startVersion, diagnostics };

  const owned = await safe(
    () => opts.deps.tagsOwnedByTarget(),
    (detail): TargetTagsState => ({ kind: "unknown", detail })
  );
  if (owned.kind === "unknown") {
    diagnostics.push(
      diag(startVersion, "target-tags", "unknown", `canonical tag ownership is uncertain: ${owned.detail}`)
    );
    return { kind: "unknown", version: startVersion, diagnostics };
  }
  const ownedVersions = [...owned.versions].sort(compareVersions);
  if (ownedVersions.length > 0) {
    const onlyBound =
      opts.boundVersion !== undefined && ownedVersions.length === 1 && ownedVersions[0] === opts.boundVersion;
    if (!onlyBound) {
      diagnostics.push(
        diag(
          startVersion,
          "target-tags",
          "inconsistent",
          `target ${targetSha} already owns canonical tag(s) ${ownedVersions.join(", ")}; allocation applies only to an untagged target`
        )
      );
      return {
        kind: "already-tagged",
        version: ownedVersions.at(-1) as string,
        versions: ownedVersions,
        diagnostics,
      };
    }
    diagnostics.push(
      diag(startVersion, "target-tags", "matching", `target already owns only the bound tag ${opts.boundVersion}`)
    );
  } else {
    diagnostics.push(diag(startVersion, "target-tags", "absent", `target ${targetSha} owns no canonical tag`));
  }

  let slot = startVersion;
  let lastSlot = startVersion;
  for (let index = 0; index < maxSlots; index += 1) {
    lastSlot = slot;
    const [gitRef, release, reviewerState, workerState] = await Promise.all([
      safe(
        () => opts.deps.gitRef(slot),
        (detail): GitRefState => ({ kind: "unknown", detail })
      ),
      safe(
        () => opts.deps.release(slot),
        (detail): ReleaseState => ({ kind: "unknown", detail })
      ),
      safe(
        () => opts.deps.manifest("reviewer", slot),
        (detail): GhcrManifestState => ({ kind: "unknown", detail })
      ),
      safe(
        () => opts.deps.manifest("worker", slot),
        (detail): GhcrManifestState => ({ kind: "unknown", detail })
      ),
    ]);
    const slotDiagnostics: AllocationDiagnostic[] = [];

    let gitDisposition: AllocationDisposition;
    let gitReason: string;
    if (gitRef.kind === "absent") {
      gitDisposition = "absent";
      gitReason = `no canonical Git tag ${slot}`;
    } else if (gitRef.kind === "unknown") {
      gitDisposition = "unknown";
      gitReason = `canonical Git tag ${slot} lookup is uncertain: ${gitRef.detail}`;
    } else if (gitRef.sha === targetSha) {
      gitDisposition = "matching";
      gitReason = `Git tag ${slot} peels to the target ${targetSha}`;
    } else {
      gitDisposition = "occupied";
      gitReason = `Git tag ${slot} is owned by ${gitRef.sha}, not the target ${targetSha}`;
    }
    slotDiagnostics.push(diag(slot, "git-ref", gitDisposition, gitReason));

    let releaseDisposition: AllocationDisposition;
    let releaseReason: string;
    if (release.kind === "absent") {
      releaseDisposition = "absent";
      releaseReason = `no Release for ${slot}`;
    } else if (release.kind === "unknown") {
      releaseDisposition = "unknown";
      releaseReason = `Release state for ${slot} is uncertain: ${release.detail}`;
    } else if (release.kind === "draft") {
      releaseDisposition = "occupied";
      releaseReason = `a draft Release already occupies ${slot}`;
    } else if (gitRef.kind === "present" && gitRef.sha === targetSha) {
      releaseDisposition = "matching";
      releaseReason = `published Release for ${slot} matches the target tag`;
    } else if (gitRef.kind === "absent") {
      releaseDisposition = "inconsistent";
      releaseReason = `a published Release exists for ${slot} but its Git tag ref is absent`;
    } else {
      releaseDisposition = "occupied";
      releaseReason = `a published Release already occupies ${slot}`;
    }
    slotDiagnostics.push(diag(slot, "release", releaseDisposition, releaseReason));

    const reviewerDiag = manifestSlotDisposition(reviewerState, "reviewer", digests.reviewer);
    slotDiagnostics.push(diag(slot, "reviewer-manifest", reviewerDiag.disposition, reviewerDiag.reason));
    const workerDiag = manifestSlotDisposition(workerState, "worker", digests.worker);
    slotDiagnostics.push(diag(slot, "worker-manifest", workerDiag.disposition, workerDiag.reason));
    diagnostics.push(...slotDiagnostics);

    const dispositions = slotDiagnostics.map((entry) => entry.disposition);
    // Uncertain evidence on either side takes precedence over conflict on
    // the other; inconsistent ownership likewise stops rather than advances.
    if (dispositions.includes("unknown")) {
      return { kind: "unknown", version: slot, diagnostics };
    }
    if (dispositions.includes("inconsistent")) {
      return { kind: "inconsistent", version: slot, diagnostics };
    }
    if (dispositions.includes("occupied")) {
      slot = nextPatch(slot);
      continue;
    }
    const missingSides: AllocationSide[] = [];
    if (reviewerState.kind === "absent") missingSides.push("reviewer");
    if (workerState.kind === "absent") missingSides.push("worker");
    const admission: AdmissionState = {
      reviewer: reviewerState.kind === "exact" ? "exact" : "absent",
      worker: workerState.kind === "exact" ? "exact" : "absent",
    };
    return { kind: "selected", version: slot, missingSides, admission, diagnostics };
  }
  return { kind: "exhausted", version: lastSlot, diagnostics };
}

/** Compact one-line rendering of the evidence that decided an allocation. */
function summarizeAllocationDiagnostics(diagnostics: readonly AllocationDiagnostic[]): string {
  return diagnostics
    .filter((entry) => entry.disposition !== "absent" && entry.disposition !== "matching")
    .map((entry) => `${entry.version} ${entry.resource} ${entry.disposition}: ${entry.reason}`)
    .join("; ");
}

/**
 * The single flat evidence string the `allocate-version` CLI emits
 * (CR/LF collapsed for step-output safety); the workflow reads it
 * verbatim instead of re-formatting diagnostics in jq.
 */
export function allocationEvidence(diagnostics: readonly AllocationDiagnostic[]): string {
  return summarizeAllocationDiagnostics(diagnostics).replace(/[\r\n]+/g, " ");
}

type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGitHubNotFoundJson(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) && parsed.message === "Not Found";
  } catch {
    return false;
  }
}

/**
 * Paginated semver tag scan shared by allocation ownership and the
 * start-of-night partial-release check: one request per 100 tags, and
 * each entry's `commit.sha` is already the peeled commit (annotated
 * tags included), so a scan costs a handful of requests instead of one
 * tag-object GET per tag — hundreds of sequential calls against the
 * runner token's hourly budget. A semver entry without a peeled 40-hex
 * commit is `unknown` evidence, never skipped. Invalid JSON throws
 * (a SyntaxError) so each caller reports it in its own wording.
 */
export async function listSemVerTags(
  request: (method: string, path: string, body?: unknown) => Promise<{ status: number; text: string }>
): Promise<{ kind: "ok"; tags: Array<{ version: string; sha: string }> } | { kind: "unknown"; detail: string }> {
  const tags: Array<{ version: string; sha: string }> = [];
  for (let page = 1; page <= RELEASE_ALLOCATION_LIST_MAX_PAGES; page += 1) {
    const list = await request("GET", `/tags?per_page=${GITHUB_LIST_PAGE_SIZE}&page=${page}`);
    if (list.status !== 200) {
      return {
        kind: "unknown",
        detail: `GitHub tags list page ${page} -> ${list.status} (${list.text.length} bytes)`,
      };
    }
    const parsed = JSON.parse(list.text) as unknown;
    if (!Array.isArray(parsed)) {
      return { kind: "unknown", detail: "GitHub tags list response is not an array" };
    }
    for (const entry of parsed) {
      if (!isRecord(entry) || typeof entry.name !== "string") {
        return { kind: "unknown", detail: "GitHub tags list entry is malformed" };
      }
      const version = entry.name;
      if (!parseVersionTag(version)) continue;
      const commitSha =
        isRecord(entry.commit) && typeof entry.commit.sha === "string" ? entry.commit.sha.trim().toLowerCase() : "";
      if (!/^[0-9a-f]{40}$/.test(commitSha)) {
        return {
          kind: "unknown",
          detail: `GitHub tag ${version} does not carry a peeled commit sha (got ${commitSha.length} chars)`,
        };
      }
      tags.push({ version, sha: commitSha });
    }
    if (parsed.length < GITHUB_LIST_PAGE_SIZE) return { kind: "ok", tags };
  }
  return {
    kind: "unknown",
    detail: `GitHub tags list exceeds the searched pages (bound: ${RELEASE_ALLOCATION_LIST_MAX_PAGES} pages)`,
  };
}

/**
 * Production read-only deps: canonical GitHub tag/Release lookups (the
 * single tag ref peeled through its annotated tag object, target
 * ownership read from the paginated tag list whose entries already carry
 * the peeled `commit.sha`, drafts accounted for via the paginated
 * release list) and authenticated exact GHCR manifest GETs under the
 * runner's existing token. Never throws out of a lookup; failures are
 * `unknown` evidence.
 */
export function remoteAllocationDeps(opts: {
  targetSha: string;
  reviewerDigest: string;
  workerDigest: string;
  reviewerImage: string;
  workerImage: string;
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  ghcrBaseUrl?: string;
  ghcrActor?: string;
  githubFetchImpl?: FetchImpl;
  ghcrFetchImpl?: FetchImpl;
}): AllocationDeps {
  const client = createGitHubReleaseClient({
    apiUrl: opts.apiUrl,
    token: opts.token,
    owner: opts.owner,
    repo: opts.repo,
    fetchImpl: opts.githubFetchImpl,
  });
  const targetSha = opts.targetSha.trim().toLowerCase();
  const ghcrTokenCache = new Map<string, string>();
  const imageOf = (side: AllocationSide): string => (side === "reviewer" ? opts.reviewerImage : opts.workerImage);
  const digestOf = (side: AllocationSide): string => (side === "reviewer" ? opts.reviewerDigest : opts.workerDigest);
  const manifest = (side: AllocationSide, ref: string): Promise<GhcrManifestState> =>
    getGhcrManifestState({
      image: imageOf(side),
      ref,
      expectedDigest: digestOf(side),
      token: opts.token,
      actor: opts.ghcrActor,
      baseUrl: opts.ghcrBaseUrl,
      fetchImpl: opts.ghcrFetchImpl,
      tokenCache: ghcrTokenCache,
    });

  return {
    manifest,
    sourceManifest: (side) => manifest(side, digestOf(side)),
    async gitRef(version) {
      try {
        const ref = await client.request("GET", `/git/ref/tags/${encodeURIComponent(version)}`);
        if (ref.status === 404) {
          return isGitHubNotFoundJson(ref.text)
            ? { kind: "absent" }
            : {
                kind: "unknown",
                detail: `GitHub ref tags/${version} 404 without a Not Found body (${ref.text.length} bytes)`,
              };
        }
        if (ref.status !== 200) {
          return { kind: "unknown", detail: `GitHub ref tags/${version} -> ${ref.status} (${ref.text.length} bytes)` };
        }
        const parsed = JSON.parse(ref.text) as { object?: { sha?: string; type?: string } };
        const refSha = parsed.object?.sha ?? "";
        const refType = parsed.object?.type ?? "";
        if (!refSha || (refType !== "commit" && refType !== "tag")) {
          return { kind: "unknown", detail: `GitHub ref tags/${version} is missing a commit/tag object` };
        }
        const peeled = (await client.peeledCommit(refSha, refType)).trim().toLowerCase();
        if (!/^[0-9a-f]{40}$/.test(peeled)) {
          return {
            kind: "unknown",
            detail: `GitHub ref tags/${version} peeled to a non-commit-SHA value (${peeled.length} chars), not a commit SHA`,
          };
        }
        return { kind: "present", sha: peeled };
      } catch (error) {
        return { kind: "unknown", detail: remoteLookupDetail(`GitHub ref tags/${version}`, error) };
      }
    },
    async release(version) {
      try {
        const byTag = await client.request("GET", `/releases/tags/${encodeURIComponent(version)}`);
        if (byTag.status === 200) {
          const parsed = JSON.parse(byTag.text) as { tag_name?: string; draft?: boolean };
          if (parsed.tag_name !== version || typeof parsed.draft !== "boolean") {
            return {
              kind: "unknown",
              detail: `Release for ${version} does not name exactly that tag with a boolean draft flag`,
            };
          }
          return parsed.draft ? { kind: "draft" } : { kind: "published" };
        }
        if (byTag.status !== 404) {
          return {
            kind: "unknown",
            detail: `GitHub Release tags/${version} -> ${byTag.status} (${byTag.text.length} bytes)`,
          };
        }
        // The by-tag lookup only returns published releases; account for
        // drafts through the authenticated release list (a draft can
        // exist before its tag ref does). Paginate until a short page
        // proves the list is exhausted — this repository already has more
        // releases than a handful of pages, so any small hard cap would
        // classify every absent slot as unknown.
        for (let page = 1; page <= RELEASE_ALLOCATION_LIST_MAX_PAGES; page += 1) {
          const list = await client.request("GET", `/releases?per_page=${GITHUB_LIST_PAGE_SIZE}&page=${page}`);
          if (list.status !== 200) {
            return { kind: "unknown", detail: `GitHub release list -> ${list.status} (${list.text.length} bytes)` };
          }
          const parsed = JSON.parse(list.text) as unknown;
          if (!Array.isArray(parsed)) {
            return { kind: "unknown", detail: "GitHub release list is not an array" };
          }
          for (const entry of parsed) {
            if (!isRecord(entry) || typeof entry.tag_name !== "string") {
              return { kind: "unknown", detail: "GitHub release list entry is malformed" };
            }
            if (entry.tag_name === version) {
              if (entry.draft === true) return { kind: "draft" };
              return {
                kind: "unknown",
                detail: `Release ${version} is published in the list but the by-tag lookup returned 404`,
              };
            }
          }
          if (parsed.length < GITHUB_LIST_PAGE_SIZE) return { kind: "absent" };
        }
        return {
          kind: "unknown",
          detail: `GitHub release list exceeds the searched pages (bound: ${RELEASE_ALLOCATION_LIST_MAX_PAGES} pages)`,
        };
      } catch (error) {
        return { kind: "unknown", detail: remoteLookupDetail(`GitHub Release lookup for ${version}`, error) };
      }
    },
    async tagsOwnedByTarget() {
      try {
        const listed = await listSemVerTags((method, path, body) => client.request(method, path, body));
        if (listed.kind === "unknown") return listed;
        return {
          kind: "ok" as const,
          versions: listed.tags.filter((tag) => tag.sha === targetSha).map((tag) => tag.version),
        };
      } catch (error) {
        return { kind: "unknown", detail: remoteLookupDetail("GitHub tags list", error) };
      }
    },
  };
}

/** Whether `version` is outside what a local plan binds (reuse: exact; else same major/minor, patch >= plan). */
export function gateVersionOutsidePlan(planVersion: string, bump: string, version: string): boolean {
  if (bump === "reuse") return planVersion !== version;
  const plan = parseVersionTag(planVersion);
  const parsed = parseVersionTag(version);
  return !plan || !parsed || parsed.major !== plan.major || parsed.minor !== plan.minor || parsed.patch < plan.patch;
}

/** Remote context shared by admission, the gate-target check, and publication. */
export interface RemoteAllocationRequest {
  targetSha: string;
  reviewerDigest: string;
  workerDigest: string;
  reviewerImage: string;
  workerImage: string;
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  ghcrBaseUrl?: string;
  ghcrActor?: string;
  githubFetchImpl?: FetchImpl;
  ghcrFetchImpl?: FetchImpl;
}

/** Allocate from `startVersion` with production remote deps in one call. */
export async function allocateForImages(
  req: RemoteAllocationRequest & { startVersion: string; boundVersion?: string }
): Promise<AllocationOutcome> {
  return allocateVersionAgainstRemote({
    startVersion: req.startVersion,
    targetSha: req.targetSha,
    reviewerDigest: req.reviewerDigest,
    workerDigest: req.workerDigest,
    reviewerImage: req.reviewerImage,
    workerImage: req.workerImage,
    ...(req.boundVersion !== undefined ? { boundVersion: req.boundVersion } : {}),
    deps: remoteAllocationDeps(req),
  });
}

/**
 * Publication-side allocation assertion (step 1): recompute from the
 * plan slot and require exactly the bound version. A changed plan
 * vetoes (never retargets). The per-image admission state is bound: a
 * ref that was exact at admission and is now absent vetoes, while a
 * ref that was absent at admission is accepted absent (created at
 * step 3) or exact. Read-only; throws with the evidence attached.
 */
export async function assertAllocatedGateTarget(
  req: RemoteAllocationRequest & {
    startVersion: string;
    expectedVersion: string;
    admission?: Partial<AdmissionState>;
  }
): Promise<Extract<AllocationOutcome, { kind: "selected" }>> {
  const version = req.expectedVersion.trim();
  const tuple = `${req.targetSha} ${version} reviewer=${req.reviewerDigest} worker=${req.workerDigest}`;
  if (
    !req.reviewerDigest?.trim() ||
    !req.workerDigest?.trim() ||
    !req.reviewerImage?.trim() ||
    !req.workerImage?.trim()
  ) {
    throw new Error(
      `gate publication binding for ${tuple} needs both tested digests and both images; a supplied version alone confers no authority`
    );
  }
  const allocation = await allocateForImages({ ...req, boundVersion: version });
  const evidence = summarizeAllocationDiagnostics(allocation.diagnostics);
  const suffix = evidence ? ` (${evidence})` : "";
  if (allocation.kind === "already-tagged") {
    throw new Error(
      `gate allocation veto for ${tuple}: target already owns ${allocation.versions.join(", ")}, not only the bound version${suffix}; no release write attempted`
    );
  }
  if (allocation.kind !== "selected") {
    throw new Error(
      `gate allocation ${allocation.kind} at ${allocation.version} for ${tuple}${evidence ? `: ${evidence}` : ""}; no release write attempted`
    );
  }
  if (allocation.version !== version) {
    throw new Error(
      `gate allocation veto for ${tuple}: recomputed allocation selects ${allocation.version}, not the bound version (a changed plan vetoes this attempt and cannot retarget it)${suffix}; no release write attempted`
    );
  }
  for (const side of ["reviewer", "worker"] as const) {
    if (req.admission?.[side] === "exact" && allocation.missingSides.includes(side)) {
      throw new Error(
        `gate allocation veto for ${tuple}: ${side} version ref was exact at admission and is now absent (exact-then-absent veto)${suffix}; no release write attempted`
      );
    }
  }
  return allocation;
}

/** Local plan validation injected by the CLI owner (avoids a module cycle). */
export type GateLocalBinding = { sha: string; planVersion: string; bump: string };

/**
 * `release.ts check-gate-target` body: flag/env assembly, the injected
 * local plan check, then the same remote allocation assertion publication
 * uses. Returns the JSON line the CLI prints.
 */
export async function runCheckGateTargetCli(opts: {
  args: string[];
  env: Record<string, string | undefined>;
  validateLocal: (sha: string, version: string) => GateLocalBinding;
}): Promise<string> {
  const flagValue = (flag: string): string | undefined => {
    const idx = opts.args.indexOf(flag);
    return idx >= 0 && idx + 1 < opts.args.length ? opts.args[idx + 1] : undefined;
  };
  const targetSha = flagValue("--target-sha") ?? flagValue("--sha");
  const version = flagValue("--version") ?? flagValue("--expected-version");
  if (!targetSha?.trim() || !version?.trim()) {
    throw new Error("check-gate-target --target-sha <sha> and --version <vX.Y.Z> are both required");
  }
  const token = opts.env.GITHUB_TOKEN;
  const repository = opts.env.GITHUB_REPOSITORY;
  if (!token) throw new Error("GITHUB_TOKEN is required to check a gate target");
  if (!repository?.includes("/")) throw new Error("GITHUB_REPOSITORY is required");
  const [owner, repo] = repository.split("/");
  const admissionSide = (flag: string): AdmissionSideState | undefined => {
    const raw = flagValue(flag)?.trim();
    if (raw === undefined || raw === "") return undefined;
    if (raw !== "absent" && raw !== "exact") {
      throw new Error(`${flag} must be absent or exact (got ${JSON.stringify(raw)})`);
    }
    return raw;
  };
  const reviewerAdmission = admissionSide("--reviewer-admission");
  const workerAdmission = admissionSide("--worker-admission");
  const local = opts.validateLocal(targetSha, version);
  const allocation = await assertAllocatedGateTarget({
    targetSha: local.sha,
    startVersion: local.planVersion,
    expectedVersion: version,
    ...(reviewerAdmission !== undefined || workerAdmission !== undefined
      ? {
          admission: {
            ...(reviewerAdmission !== undefined ? { reviewer: reviewerAdmission } : {}),
            ...(workerAdmission !== undefined ? { worker: workerAdmission } : {}),
          },
        }
      : {}),
    reviewerDigest: flagValue("--reviewer-digest") ?? "",
    workerDigest: flagValue("--worker-digest") ?? "",
    reviewerImage: flagValue("--reviewer-image") ?? opts.env.REVIEWER_IMAGE ?? "",
    workerImage: flagValue("--worker-image") ?? opts.env.WORKER_IMAGE ?? "",
    apiUrl: opts.env.GITHUB_API_URL || "https://api.github.com",
    token,
    owner: owner as string,
    repo: repo as string,
    ghcrBaseUrl: opts.env.GHCR_API_URL || undefined,
    ghcrActor: opts.env.GITHUB_ACTOR || undefined,
  });
  return `${JSON.stringify({ sha: local.sha, version: allocation.version, bump: local.bump, planVersion: local.planVersion, allocation })}\n`;
}
