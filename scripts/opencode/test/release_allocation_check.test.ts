import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyGhcrManifestResponse,
  digestOfManifestBytes,
  type GhcrManifestState,
  getGhcrManifestState,
} from "../src/ghcr_manifest.ts";
import { putGhcrManifestFromDigest } from "../src/ghcr_write.ts";
import { buildNightlyVerdictRecord, nightlyVerdictArtifactName } from "../src/nightly_verdict.ts";
import {
  type AllocationDeps,
  type AllocationSide,
  allocateVersionAgainstRemote,
  allocationEvidence,
  type GitRefState,
  RELEASE_ALLOCATION_MAX_SLOTS,
  type ReleaseState,
  remoteAllocationDeps,
} from "../src/release_allocation_check.ts";
import { formatReleaseTagMessage, parseReleaseTagTuple } from "../src/release_publication.ts";
import {
  digestOfBody as digestOf,
  type FakeReleaseRemote as FakeRemote,
  handleFakeReleaseRequest,
  rehearsalManifestBody as manifestJson,
  createFakeReleaseRemote as newFakeRemote,
  repositoryOfImage as repoOf,
  seedManifest,
} from "./fakes/release_remote.ts";

const repoRoot = join(process.cwd(), "../..");
const TARGET_SHA = "c".repeat(40);
const OTHER_SHA = "d".repeat(40);
const reviewerImage = "ghcr.io/jumi-ai/jumi-reviewer";
const workerImage = "ghcr.io/jumi-ai/jumi-worker";

// Manifest fixtures: digests are sha256 of the exact bytes served, never
// invented constants (the observed Dec 18 pair is reproduced by shape:
// two valid, different linux/amd64 manifests under one version name).
// `manifestJson`/`digestOf` are the shared fake's body/digest helpers.
const reviewerBody = manifestJson("reviewer");
const workerBody = manifestJson("worker");
const otherBody = manifestJson("other");
const thirdBody = manifestJson("third");
const reviewerDigest = digestOf(reviewerBody);
const workerDigest = digestOf(workerBody);
const otherDigest = digestOf(otherBody);
const thirdDigest = digestOf(thirdBody);
const INDEX_TYPE = "application/vnd.oci.image.index.v1+json";
const IMAGE_TYPE = "application/vnd.oci.image.manifest.v1+json";
const indexBody = (children: Array<{ digest: string; platform?: { os: string; architecture: string } }>): string =>
  JSON.stringify({
    schemaVersion: 2,
    mediaType: INDEX_TYPE,
    manifests: children.map((child) => ({
      mediaType: IMAGE_TYPE,
      digest: child.digest,
      ...(child.platform ? { platform: child.platform } : {}),
    })),
  });
const amd64 = { os: "linux", architecture: "amd64" };
const arm64 = { os: "linux", architecture: "arm64" };

function response(
  status: number,
  body: string,
  opts?: { contentType?: string | null; digestHeader?: string | null }
): Parameters<typeof classifyGhcrManifestResponse>[0] {
  return {
    status,
    contentType: opts && "contentType" in opts ? (opts.contentType ?? null) : IMAGE_TYPE,
    digestHeader: opts && "digestHeader" in opts ? (opts.digestHeader ?? null) : digestOf(body),
    body: new TextEncoder().encode(body),
  };
}

describe("GHCR manifest response classification", () => {
  test("only a single unambiguous MANIFEST_UNKNOWN 404 proves a miss", () => {
    const miss = JSON.stringify({ errors: [{ code: "MANIFEST_UNKNOWN", message: "manifest unknown" }] });
    expect(
      classifyGhcrManifestResponse(
        response(404, miss, { contentType: "application/json", digestHeader: null }),
        reviewerDigest
      )
    ).toEqual({
      kind: "absent",
      detail: expect.stringContaining("MANIFEST_UNKNOWN"),
    });
    // Mixed error codes are ambiguous, even when one is MANIFEST_UNKNOWN.
    const mixed = JSON.stringify({
      errors: [
        { code: "MANIFEST_UNKNOWN", message: "manifest unknown" },
        { code: "DENIED", message: "denied" },
      ],
    });
    expect(
      classifyGhcrManifestResponse(
        response(404, mixed, { contentType: "application/json", digestHeader: null }),
        reviewerDigest
      ).kind
    ).toBe("unknown");
    // Token/proxy 404s and other codes prove nothing about the manifest.
    expect(
      classifyGhcrManifestResponse(
        response(404, JSON.stringify({ errors: [{ code: "DENIED", message: "denied" }] }), {
          contentType: "application/json",
          digestHeader: null,
        }),
        reviewerDigest
      ).kind
    ).toBe("unknown");
    expect(
      classifyGhcrManifestResponse(response(404, "<html>not found</html>", { digestHeader: null }), reviewerDigest).kind
    ).toBe("unknown");
    expect(classifyGhcrManifestResponse(response(429, "slow down"), reviewerDigest).kind).toBe("unknown");
    expect(classifyGhcrManifestResponse(response(503, "unavailable"), reviewerDigest).kind).toBe("unknown");
  });

  test("raw remote bodies never ride a diagnostic detail (hostile proxy text)", () => {
    // A proxy/GHCR error page can carry an unbalanced quote, $(...),
    // backticks, and CR/LF; details report status + byte length only,
    // so none of it can reach a shell that renders the gate reason.
    const hostile = '<html>502 "unbalanced $(touch pwned) `id` ; rm -rf /\r\n<script>';
    for (const status of [404, 429, 502]) {
      const state = classifyGhcrManifestResponse(response(status, hostile, { digestHeader: null }), reviewerDigest);
      expect(state.kind).toBe("unknown");
      expect(state.detail).not.toContain("<html>");
      expect(state.detail).not.toContain("$(");
      expect(state.detail).not.toContain("touch");
      expect(state.detail).not.toContain("\r");
      expect(state.detail).toContain("bytes)");
    }
    const malformed = classifyGhcrManifestResponse(response(200, hostile), reviewerDigest);
    expect(malformed.kind).toBe("unknown");
    expect(malformed.detail).not.toContain("<html>");
    expect(malformed.detail).toContain(`${hostile.length} bytes`);
  });

  test("hostile registry digest/content-type headers never ride a PUT detail", async () => {
    // The source-manifest readback for a version-ref PUT echoes its
    // Docker-Content-Digest and content-type headers into the detail;
    // a hostile registry could put markup there, so both are shown
    // only in validated shape (digest regex / plain token-token).
    const hostile = "<html>502 @evil $(touch pwned)</html>";
    const putWithHeaders = (headers: Record<string, string>) =>
      putGhcrManifestFromDigest({
        image: reviewerImage,
        token: "token",
        ref: "v1.0.1",
        expectedDigest: reviewerDigest,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("/token")) {
            return new Response(JSON.stringify({ token: "pull-token" }), { status: 200 });
          }
          return new Response(reviewerBody, { status: 200, headers });
        },
      });
    const badDigest = await putWithHeaders({ "content-type": IMAGE_TYPE, "docker-content-digest": hostile });
    expect(badDigest.kind).toBe("unknown");
    if (badDigest.kind !== "unknown") throw new Error("expected unknown");
    expect(badDigest.detail).toContain("do not prove tested digest");
    expect(badDigest.detail).toContain("header (invalid)");
    expect(badDigest.detail).not.toContain("<html>");
    expect(badDigest.detail).not.toContain("@evil");
    expect(badDigest.detail).not.toContain("touch");
    const badType = await putWithHeaders({ "content-type": hostile, "docker-content-digest": reviewerDigest });
    expect(badType.kind).toBe("unknown");
    if (badType.kind !== "unknown") throw new Error("expected unknown");
    expect(badType.detail).toContain("content-type (invalid) is not an image manifest media type");
    expect(badType.detail).not.toContain("<html>");
    expect(badType.detail).not.toContain("@evil");
    expect(badType.detail).not.toContain("touch");
  });

  test("a 200 is validated against its original bytes, header, content type, and shape", () => {
    expect(classifyGhcrManifestResponse(response(200, reviewerBody), reviewerDigest)).toMatchObject({
      kind: "exact",
      digest: reviewerDigest,
    });
    // A valid different image occupies the name.
    expect(classifyGhcrManifestResponse(response(200, otherBody), reviewerDigest)).toEqual({
      kind: "conflict",
      digests: [otherDigest],
      detail: expect.stringContaining("!="),
    });
    // Header/body disagreement is uncertain, never a guess.
    expect(
      classifyGhcrManifestResponse(response(200, reviewerBody, { digestHeader: otherDigest }), reviewerDigest).kind
    ).toBe("unknown");
    expect(classifyGhcrManifestResponse(response(200, reviewerBody, { digestHeader: null }), reviewerDigest).kind).toBe(
      "unknown"
    );
    // Malformed 200s stop allocation.
    expect(classifyGhcrManifestResponse(response(200, "not json"), reviewerDigest).kind).toBe("unknown");
    expect(
      classifyGhcrManifestResponse(response(200, reviewerBody, { contentType: "text/plain" }), reviewerDigest).kind
    ).toBe("unknown");
    expect(classifyGhcrManifestResponse(response(200, JSON.stringify({ hello: "world" })), reviewerDigest).kind).toBe(
      "unknown"
    );
    expect(
      classifyGhcrManifestResponse(
        response(200, JSON.stringify({ schemaVersion: 1, config: {}, layers: [] })),
        reviewerDigest
      ).kind
    ).toBe("unknown");
  });

  test("raw LF/CRLF bytes are part of the digest, never stripped", () => {
    const lfBody = `${reviewerBody}\n`;
    const lfDigest = digestOf(lfBody);
    expect(digestOfManifestBytes(new TextEncoder().encode(lfBody))).toBe(lfDigest);
    expect(classifyGhcrManifestResponse(response(200, lfBody, { digestHeader: lfDigest }), lfDigest)).toMatchObject({
      kind: "exact",
    });
    // The same JSON served with a trailing LF does not match the digest of
    // the bytes without it (and the header agrees with the LF bytes).
    expect(
      classifyGhcrManifestResponse(response(200, lfBody, { digestHeader: lfDigest }), reviewerDigest)
    ).toMatchObject({
      kind: "conflict",
      digests: [lfDigest],
    });
    const crlfBody = `${reviewerBody}\r\n`;
    expect(
      classifyGhcrManifestResponse(response(200, crlfBody, { digestHeader: digestOf(crlfBody) }), digestOf(crlfBody))
    ).toMatchObject({ kind: "exact" });
    expect(
      classifyGhcrManifestResponse(response(200, crlfBody, { digestHeader: reviewerDigest }), reviewerDigest).kind
    ).toBe("unknown");
  });

  test("an index matches only through one unambiguous linux/amd64 child", () => {
    const exactIndex = indexBody([
      { digest: reviewerDigest, platform: amd64 },
      { digest: otherDigest, platform: arm64 },
    ]);
    expect(
      classifyGhcrManifestResponse(response(200, exactIndex, { contentType: INDEX_TYPE }), reviewerDigest)
    ).toMatchObject({
      kind: "exact",
      digest: reviewerDigest,
    });
    // Tested digest only under arm64: the amd64 image is a different one.
    const wrongPlatform = indexBody([
      { digest: otherDigest, platform: amd64 },
      { digest: reviewerDigest, platform: arm64 },
    ]);
    expect(
      classifyGhcrManifestResponse(response(200, wrongPlatform, { contentType: INDEX_TYPE }), reviewerDigest)
    ).toEqual({
      kind: "conflict",
      digests: [otherDigest],
      detail: expect.stringContaining("!="),
    });
    // No amd64 child at all still conclusively occupies the name.
    const armOnly = indexBody([{ digest: reviewerDigest, platform: arm64 }]);
    expect(classifyGhcrManifestResponse(response(200, armOnly, { contentType: INDEX_TYPE }), reviewerDigest).kind).toBe(
      "conflict"
    );
    // Ambiguous or incomplete indexes are unknown.
    const ambiguous = indexBody([
      { digest: reviewerDigest, platform: amd64 },
      { digest: otherDigest, platform: amd64 },
    ]);
    expect(
      classifyGhcrManifestResponse(response(200, ambiguous, { contentType: INDEX_TYPE }), reviewerDigest).kind
    ).toBe("unknown");
    const noPlatform = indexBody([{ digest: reviewerDigest }]);
    expect(
      classifyGhcrManifestResponse(response(200, noPlatform, { contentType: INDEX_TYPE }), reviewerDigest).kind
    ).toBe("unknown");
    const badChild = indexBody([{ digest: "sha256:not-hex", platform: amd64 }]);
    expect(
      classifyGhcrManifestResponse(response(200, badChild, { contentType: INDEX_TYPE }), reviewerDigest).kind
    ).toBe("unknown");
    expect(
      classifyGhcrManifestResponse(response(200, indexBody([]), { contentType: INDEX_TYPE }), reviewerDigest).kind
    ).toBe("unknown");
  });
});

describe("GHCR authenticated manifest GET", () => {
  test("token and proxy failures are unknown; a pull-scoped token precedes the exact GET", async () => {
    const seen: string[] = [];
    const token404 = async (input: string, _init?: RequestInit) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ errors: [{ code: "NOT_FOUND", message: "not found" }] }), { status: 404 });
    };
    const miss = await getGhcrManifestState({
      image: workerImage,
      ref: "v1.0.1",
      expectedDigest: workerDigest,
      token: "t",
      actor: "kirmanak",
      fetchImpl: token404,
    });
    expect(miss.kind).toBe("unknown");
    expect(seen.some((url) => url.includes("/v2/"))).toBe(false);

    const requests: Array<{ url: string; auth: string }> = [];
    const okFetch = async (input: string, init?: RequestInit) => {
      const url = String(input);
      const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
      requests.push({ url, auth });
      if (url.includes("/token?")) return new Response(JSON.stringify({ token: "pull-token" }), { status: 200 });
      return new Response(workerBody, {
        status: 200,
        headers: { "content-type": IMAGE_TYPE, "docker-content-digest": workerDigest },
      });
    };
    const exact = await getGhcrManifestState({
      image: workerImage,
      ref: "v1.0.1",
      expectedDigest: workerDigest,
      token: "secret-token",
      actor: "kirmanak",
      fetchImpl: okFetch,
    });
    expect(exact.kind).toBe("exact");
    const tokenReq = requests.find((req) => req.url.includes("/token?"));
    expect(tokenReq?.auth).toMatch(/^Basic /);
    expect(decodeURIComponent(tokenReq?.url ?? "")).toContain("scope=repository:jumi-ai/jumi-worker:pull");
    const manifestReq = requests.find((req) => req.url.includes("/v2/jumi-ai/jumi-worker/manifests/v1.0.1"));
    expect(manifestReq?.auth).toBe("Bearer pull-token");

    const throwing = async () => {
      throw new Error("request timeout");
    };
    expect(
      (
        await getGhcrManifestState({
          image: workerImage,
          ref: "v1.0.1",
          expectedDigest: workerDigest,
          token: "t",
          fetchImpl: throwing,
        })
      ).kind
    ).toBe("unknown");

    // A hostile token-endpoint body is reported by length, never quoted.
    const hostileToken = async () =>
      new Response('<html>"$(touch pwned)</html>', { status: 502, headers: { "content-type": "text/html" } });
    const tokenState = await getGhcrManifestState({
      image: workerImage,
      ref: "v1.0.1",
      expectedDigest: workerDigest,
      token: "t",
      fetchImpl: hostileToken,
    });
    expect(tokenState.kind).toBe("unknown");
    expect(tokenState.detail).not.toContain("<html>");
    expect(tokenState.detail).not.toContain("$(");
    expect(tokenState.detail).toContain("bytes)");
  });
});

// --- Allocation engine over stubbed evidence --------------------------------

const exactState = (digest: string): GhcrManifestState => ({ kind: "exact", digest, detail: "exact" });
const absentState: GhcrManifestState = { kind: "absent", detail: "absent" };
const conflictState = (digest: string): GhcrManifestState => ({
  kind: "conflict",
  digests: [digest],
  detail: "different",
});
const unknownState = (detail = "uncertain"): GhcrManifestState => ({ kind: "unknown", detail });

function stubDeps(seed?: {
  git?: Record<string, GitRefState>;
  releases?: Record<string, ReleaseState>;
  manifests?: Record<string, GhcrManifestState>;
  sources?: Partial<Record<AllocationSide, GhcrManifestState>>;
  owned?: string[];
}) {
  const manifestCalls: string[] = [];
  const deps: AllocationDeps = {
    gitRef: async (version) => seed?.git?.[version] ?? { kind: "absent" },
    release: async (version) => seed?.releases?.[version] ?? { kind: "absent" },
    manifest: async (side, version) => {
      manifestCalls.push(`${side}@${version}`);
      return seed?.manifests?.[`${side}@${version}`] ?? absentState;
    },
    sourceManifest: async (side) =>
      seed?.sources?.[side] ?? exactState(side === "reviewer" ? reviewerDigest : workerDigest),
    tagsOwnedByTarget: async () => ({ kind: "ok", versions: seed?.owned ?? [] }),
  };
  return { deps, manifestCalls };
}

const allocate = (deps: AllocationDeps, extra?: { startVersion?: string; maxSlots?: number; boundVersion?: string }) =>
  allocateVersionAgainstRemote({
    startVersion: extra?.startVersion ?? "v13.0.1",
    targetSha: TARGET_SHA,
    reviewerDigest,
    workerDigest,
    reviewerImage,
    workerImage,
    deps,
    ...(extra?.maxSlots !== undefined ? { maxSlots: extra.maxSlots } : {}),
    ...(extra?.boundVersion !== undefined ? { boundVersion: extra.boundVersion } : {}),
  });

describe("version allocation against canonical evidence", () => {
  test("the observed Dec 18 pair occupies v13.0.1 on both sides and advances to v13.0.2", async () => {
    const { deps } = stubDeps({
      manifests: {
        "reviewer@v13.0.1": conflictState(otherDigest),
        "worker@v13.0.1": conflictState(thirdDigest),
      },
    });
    const outcome = await allocate(deps);
    expect(outcome.kind).toBe("selected");
    if (outcome.kind !== "selected") throw new Error("expected selected");
    expect(outcome.version).toBe("v13.0.2");
    expect(outcome.missingSides).toEqual(["reviewer", "worker"]);
    expect(outcome.admission).toEqual({ reviewer: "absent", worker: "absent" });
    const occupied = outcome.diagnostics.filter(
      (entry) => entry.version === "v13.0.1" && entry.disposition === "occupied"
    );
    expect(occupied.map((entry) => entry.resource).sort()).toEqual(["reviewer-manifest", "worker-manifest"]);
  });

  test("absent GHCR refs reach eval and record absent admission (the old hold case)", async () => {
    const { deps } = stubDeps({
      manifests: { "reviewer@v13.0.1": exactState(reviewerDigest) },
    });
    const outcome = await allocate(deps);
    expect(outcome).toMatchObject({
      kind: "selected",
      version: "v13.0.1",
      missingSides: ["worker"],
      admission: { reviewer: "exact", worker: "absent" },
    });
  });

  test("allocationEvidence is the flat one-line rendering, CR/LF collapsed", async () => {
    const { deps } = stubDeps({
      manifests: {
        "reviewer@v13.0.1": conflictState(otherDigest),
        "worker@v13.0.1": unknownState("throttled\r\nretry later"),
      },
    });
    const outcome = await allocate(deps);
    expect(outcome.kind).toBe("unknown");
    const evidence = allocationEvidence(outcome.diagnostics);
    expect(evidence).not.toContain("\r");
    expect(evidence).not.toContain("\n");
    expect(evidence).toContain(
      `v13.0.1 reviewer-manifest occupied: reviewer version manifest conclusively points at ${otherDigest}, not tested digest ${reviewerDigest}`
    );
    expect(evidence).toContain("v13.0.1 worker-manifest unknown:");
    expect(evidence).toContain("throttled retry later");
    // Absent/matching evidence is excluded from the flat string.
    const clean = stubDeps({ manifests: { "reviewer@v13.0.1": conflictState(otherDigest) } });
    expect(allocationEvidence((await allocate(clean.deps)).diagnostics)).not.toContain("absent");
  });

  test("occupying the advanced slot advances again; a single conflicting image also advances", async () => {
    const twice = stubDeps({
      manifests: {
        "reviewer@v13.0.1": conflictState(otherDigest),
        "worker@v13.0.1": conflictState(thirdDigest),
        "reviewer@v13.0.2": conflictState(otherDigest),
      },
    });
    expect(await allocate(twice.deps)).toMatchObject({ kind: "selected", version: "v13.0.3" });

    const single = stubDeps({ manifests: { "worker@v13.0.1": conflictState(otherDigest) } });
    expect(await allocate(single.deps)).toMatchObject({
      kind: "selected",
      version: "v13.0.2",
      missingSides: ["reviewer", "worker"],
    });
  });

  test("another SHA's tag, its published Release, and a draft without a ref each occupy", async () => {
    const byTag = stubDeps({ git: { "v13.0.1": { kind: "present", sha: OTHER_SHA } } });
    expect(await allocate(byTag.deps)).toMatchObject({ kind: "selected", version: "v13.0.2" });

    const byRelease = stubDeps({
      git: { "v13.0.1": { kind: "present", sha: OTHER_SHA } },
      releases: { "v13.0.1": { kind: "published" } },
    });
    expect(await allocate(byRelease.deps)).toMatchObject({ kind: "selected", version: "v13.0.2" });

    const draft = stubDeps({ releases: { "v13.0.1": { kind: "draft" } } });
    const draftOutcome = await allocate(draft.deps);
    expect(draftOutcome).toMatchObject({ kind: "selected", version: "v13.0.2" });
    expect(draftOutcome.diagnostics).toContainEqual(
      expect.objectContaining({ version: "v13.0.1", resource: "release", disposition: "occupied" })
    );
  });

  test("each bump class start advances by patch only, within its major/minor", async () => {
    for (const [start, advanced] of [
      ["v2.0.0", "v2.0.1"],
      ["v1.3.0", "v1.3.1"],
      ["v1.2.4", "v1.2.5"],
    ] as const) {
      const { deps } = stubDeps({ manifests: { [`reviewer@${start}`]: conflictState(otherDigest) } });
      expect(await allocate(deps, { startVersion: start })).toMatchObject({ kind: "selected", version: advanced });
    }
  });

  test("an already-tagged target (including stale local data) is not allocated a second version", async () => {
    const { deps, manifestCalls } = stubDeps({ owned: ["v13.0.0"] });
    const outcome = await allocate(deps);
    expect(outcome).toMatchObject({ kind: "already-tagged", version: "v13.0.0", versions: ["v13.0.0"] });
    expect(manifestCalls).toEqual([]);
  });

  test("a missing or wrong-digest candidate source stops allocation before any slot", async () => {
    const missing = stubDeps({ sources: { worker: absentState } });
    expect(await allocate(missing.deps)).toMatchObject({ kind: "unknown", version: "v13.0.1" });
    expect(missing.manifestCalls).toEqual([]);

    const wrong = stubDeps({ sources: { reviewer: conflictState(otherDigest) } });
    const outcome = await allocate(wrong.deps);
    expect(outcome.kind).toBe("unknown");
    expect(outcome.diagnostics).toContainEqual(
      expect.objectContaining({ resource: "source-reviewer", disposition: "unknown" })
    );
  });

  test("uncertain evidence beats conflict on the other side, in either order", async () => {
    for (const manifests of [
      { "reviewer@v13.0.1": conflictState(otherDigest), "worker@v13.0.1": unknownState() },
      { "worker@v13.0.1": conflictState(otherDigest), "reviewer@v13.0.1": unknownState() },
    ]) {
      const { deps, manifestCalls } = stubDeps({ manifests });
      const outcome = await allocate(deps);
      expect(outcome).toMatchObject({ kind: "unknown", version: "v13.0.1" });
      // Both sides were read for the same slot; the search did not advance.
      expect(manifestCalls.sort()).toEqual(["reviewer@v13.0.1", "worker@v13.0.1"]);
    }
  });

  test("failed peeling and a published Release without a ref stop, never advance", async () => {
    const peel = stubDeps({ git: { "v13.0.1": { kind: "unknown", detail: "tag object 404" } } });
    expect(await allocate(peel.deps)).toMatchObject({ kind: "unknown", version: "v13.0.1" });

    const orphan = stubDeps({ releases: { "v13.0.1": { kind: "published" } } });
    const outcome = await allocate(orphan.deps);
    expect(outcome).toMatchObject({ kind: "inconsistent", version: "v13.0.1" });
    expect(outcome.diagnostics).toContainEqual(
      expect.objectContaining({ resource: "release", disposition: "inconsistent" })
    );
  });

  test("exact or absent sides select in place; the search bound is finite and documented", async () => {
    const exact = stubDeps({
      manifests: { "reviewer@v13.0.1": exactState(reviewerDigest), "worker@v13.0.1": exactState(workerDigest) },
    });
    expect(await allocate(exact.deps)).toMatchObject({ kind: "selected", version: "v13.0.1", missingSides: [] });

    const mixed = stubDeps({ manifests: { "reviewer@v13.0.1": exactState(reviewerDigest) } });
    expect(await allocate(mixed.deps)).toMatchObject({
      kind: "selected",
      version: "v13.0.1",
      missingSides: ["worker"],
    });

    expect(RELEASE_ALLOCATION_MAX_SLOTS).toBe(100);
    const exhaustedDeps = stubDeps({
      manifests: Object.fromEntries(
        ["v13.0.1", "v13.0.2", "v13.0.3"].map((version) => [`reviewer@${version}`, conflictState(otherDigest)])
      ),
    });
    const exhausted = await allocate(exhaustedDeps.deps, { maxSlots: 3 });
    expect(exhausted).toMatchObject({ kind: "exhausted", version: "v13.0.3" });
    expect(new Set(exhausted.diagnostics.map((entry) => entry.version))).toEqual(
      new Set(["v13.0.1", "v13.0.2", "v13.0.3"])
    );
  });

  test("bound mode: owning only the bound tag proceeds; owning another tag vetoes", async () => {
    const boundOwned = stubDeps({
      owned: ["v13.0.1"],
      git: { "v13.0.1": { kind: "present", sha: TARGET_SHA } },
      releases: { "v13.0.1": { kind: "published" } },
      manifests: { "reviewer@v13.0.1": exactState(reviewerDigest), "worker@v13.0.1": exactState(workerDigest) },
    });
    expect(await allocate(boundOwned.deps, { boundVersion: "v13.0.1" })).toMatchObject({
      kind: "selected",
      version: "v13.0.1",
      missingSides: [],
    });

    const otherOwned = stubDeps({ owned: ["v13.0.2"] });
    expect(await allocate(otherOwned.deps, { boundVersion: "v13.0.1" })).toMatchObject({
      kind: "already-tagged",
      version: "v13.0.2",
    });
  });
});

// --- Fake GitHub + GHCR remote (in-process fetch and local HTTP server) ----

// The stateful GitHub+GHCR fake itself (state type, factory, manifest
// seeding and the request handler) is shared with the nightly
// rehearsal: see `./fakes/release_remote.ts`. This file only adds the
// stored-entry zip writer and the reservation seeding below.
function seedSources(state: FakeRemote): void {
  seedManifest(state, reviewerImage, reviewerDigest, reviewerBody);
  seedManifest(state, workerImage, workerDigest, workerBody);
}

function seedExactVersion(state: FakeRemote, version: string): void {
  seedSources(state);
  seedManifest(state, reviewerImage, version, reviewerBody);
  seedManifest(state, workerImage, version, workerBody);
}

// Minimal stored-entry zip writer for verdict artifacts (independent of the
// production reader: its CRC/sizes are recomputed here from the bytes).
function crc32Of(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function storedZip(entries: Array<{ name: string; data: string }>): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const header = (size: number, fill: (view: DataView) => void): Uint8Array => {
    const buf = new ArrayBuffer(size);
    fill(new DataView(buf));
    return new Uint8Array(buf);
  };
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const dataBytes = encoder.encode(entry.data);
    const crc = crc32Of(dataBytes);
    const local = header(30, (view) => {
      view.setUint32(0, 0x04034b50, true);
      view.setUint16(4, 20, true);
      view.setUint16(8, 0, true);
      view.setUint32(14, crc, true);
      view.setUint32(18, dataBytes.length, true);
      view.setUint32(22, dataBytes.length, true);
      view.setUint16(26, nameBytes.length, true);
    });
    chunks.push(local, nameBytes, dataBytes);
    central.push(
      header(46, (view) => {
        view.setUint32(0, 0x02014b50, true);
        view.setUint16(10, 0, true);
        view.setUint32(16, crc, true);
        view.setUint32(20, dataBytes.length, true);
        view.setUint32(24, dataBytes.length, true);
        view.setUint16(28, nameBytes.length, true);
        view.setUint32(42, offset, true);
      }),
      nameBytes
    );
    offset += local.length + nameBytes.length + dataBytes.length;
  }
  const centralBytes = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const eocd = header(22, (view) => {
    view.setUint32(0, 0x06054b50, true);
    view.setUint16(8, entries.length, true);
    view.setUint16(10, entries.length, true);
    view.setUint32(12, centralBytes, true);
    view.setUint32(16, offset, true);
  });
  const out = new Uint8Array(offset + centralBytes + 22);
  let at = 0;
  for (const chunk of [...chunks, ...central, eocd]) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

let verdictArtifactSeq = 0;

/**
 * Seed an interrupted reservation exactly as a crashed night left it: the
 * annotated tag with its tuple, the workflow run attempt record, and the
 * verdict artifact of that attempt. Options distort one provenance leg at
 * a time for the hold cases; `verdict: "missing"` seeds no artifact.
 */
function seedReservation(
  state: FakeRemote,
  opts: {
    version: string;
    sha: string;
    runId?: string;
    attempt?: string;
    reviewerDigest?: string;
    workerDigest?: string;
    overrideActor?: string;
    overrideReason?: string;
    runPath?: string;
    runBranch?: string;
    runRepo?: string;
    verdict?: "pass" | "override" | "fail" | "missing" | "mismatch";
    artifactRunId?: string;
    artifactAttempt?: string;
  }
): void {
  const tuple = {
    version: opts.version,
    sha: opts.sha,
    reviewerDigest: opts.reviewerDigest ?? reviewerDigest,
    workerDigest: opts.workerDigest ?? workerDigest,
    runId: opts.runId ?? "42",
    attempt: opts.attempt ?? "1",
    ...(opts.overrideActor ? { overrideActor: opts.overrideActor, overrideReason: opts.overrideReason } : {}),
  };
  const tagSha = `tagobj-${opts.version}`;
  state.refs.set(opts.version, { sha: tagSha, type: "tag" });
  state.tagObjects.set(tagSha, opts.sha);
  state.tagMessages.set(tagSha, formatReleaseTagMessage(tuple));
  state.runs.set(`${tuple.runId}/${tuple.attempt}`, {
    id: Number(tuple.runId),
    run_attempt: Number(tuple.attempt),
    path: opts.runPath ?? ".github/workflows/jumi-nightly-release.yml",
    head_branch: opts.runBranch ?? "main",
    head_repository: { full_name: opts.runRepo ?? "jumi-ai/jumi" },
  });
  const verdictKind = opts.verdict ?? (opts.overrideActor ? "override" : "pass");
  if (verdictKind === "missing") return;
  const record = buildNightlyVerdictRecord({
    version: tuple.version,
    sha: tuple.sha,
    reviewerDigest: tuple.reviewerDigest,
    workerDigest: verdictKind === "mismatch" ? otherDigest : tuple.workerDigest,
    runId: tuple.runId,
    attempt: tuple.attempt,
    outcome: verdictKind === "mismatch" ? "pass" : verdictKind,
    overrideActor: opts.overrideActor,
    overrideReason: opts.overrideReason,
  });
  // The artifact carries the storing run/attempt in its name, as the
  // workflow's upload step names it; distorting the storing attempt
  // therefore also distorts the name the provenance filter selects by.
  const storedRunId = opts.artifactRunId ?? tuple.runId;
  const storedAttempt = opts.artifactAttempt ?? tuple.attempt;
  const key = `${storedRunId}/${storedAttempt}`;
  verdictArtifactSeq += 1;
  state.artifacts.set(key, [
    {
      id: 9000 + verdictArtifactSeq,
      name: nightlyVerdictArtifactName(storedRunId, storedAttempt),
      zip: storedZip([{ name: "verdict.json", data: `${JSON.stringify(record)}\n` }]),
    },
  ]);
}

function fakeFetchOf(state: FakeRemote) {
  return async (input: string, init?: RequestInit): Promise<Response> =>
    handleFakeReleaseRequest(state, new Request(input, init));
}

describe("remote allocation deps over fake GitHub/GHCR", () => {
  const depsOf = (state: FakeRemote): AllocationDeps => {
    const fakeFetch = fakeFetchOf(state);
    return remoteAllocationDeps({
      targetSha: TARGET_SHA,
      reviewerDigest,
      workerDigest,
      reviewerImage,
      workerImage,
      apiUrl: "https://api.github.com",
      token: "t",
      owner: "jumi-ai",
      repo: "jumi",
      githubFetchImpl: fakeFetch,
      ghcrFetchImpl: fakeFetch,
    });
  };

  test("the observed pair through the real readers selects the next compatible slot", async () => {
    const state = newFakeRemote();
    seedSources(state);
    seedManifest(state, reviewerImage, "v13.0.1", otherBody);
    seedManifest(state, workerImage, "v13.0.1", thirdBody);
    const outcome = await allocate(depsOf(state));
    expect(outcome).toMatchObject({ kind: "selected", version: "v13.0.2", missingSides: ["reviewer", "worker"] });
  });

  test("annotated tags peel to their commit; a failed peel is unknown evidence", async () => {
    const state = newFakeRemote();
    seedSources(state);
    state.refs.set("v13.0.1", { sha: "tagobj-other", type: "tag" });
    state.tagObjects.set("tagobj-other", OTHER_SHA);
    expect(await allocate(depsOf(state))).toMatchObject({ kind: "selected", version: "v13.0.2" });

    const broken = newFakeRemote();
    seedSources(broken);
    broken.refs.set("v13.0.1", { sha: "tagobj-missing", type: "tag" });
    expect(await allocate(depsOf(broken))).toMatchObject({ kind: "unknown", version: "v13.0.1" });
  });

  test("a release list longer than five pages still proves an absent slot", async () => {
    const state = newFakeRemote();
    seedSources(state);
    for (let i = 0; i < 550; i += 1) {
      state.releases.set(`v0.1.${i}`, { tag_name: `v0.1.${i}`, draft: false });
    }
    const outcome = await allocate(depsOf(state));
    expect(outcome).toMatchObject({ kind: "selected", version: "v13.0.1", missingSides: ["reviewer", "worker"] });
    // 550 entries at 100 per page: five full pages plus a short sixth
    // page exhaust the list, so absence is proven rather than unknown.
    expect(state.calls.filter((call) => call.url.includes("/releases?per_page=100")).length).toBe(6);
  });

  test("hundreds of annotated tags cost one paginated tag list, with no per-tag peel calls", async () => {
    const state = newFakeRemote();
    seedSources(state);
    for (let i = 0; i < 250; i += 1) {
      state.refs.set(`v2.${i}.0`, { sha: `tagobj-${i}`, type: "tag" });
      state.tagObjects.set(`tagobj-${i}`, OTHER_SHA);
    }
    state.refs.set("v2.250.0", { sha: "tagobj-target", type: "tag" });
    state.tagObjects.set("tagobj-target", TARGET_SHA);
    const outcome = await allocate(depsOf(state));
    expect(outcome).toMatchObject({ kind: "already-tagged", version: "v2.250.0", versions: ["v2.250.0"] });
    // 251 tags at 100 per page is three list requests; the peeled
    // commit.sha on each entry makes per-tag object GETs unnecessary.
    expect(state.calls.filter((call) => call.url.includes("/tags?per_page=100")).length).toBe(3);
    expect(state.calls.some((call) => call.url.includes("/git/tags/"))).toBe(false);
  });

  test("a draft Release without a ref is accounted for through the release list", async () => {
    const state = newFakeRemote();
    seedSources(state);
    state.releases.set("v13.0.1", { tag_name: "v13.0.1", draft: true });
    const outcome = await allocate(depsOf(state));
    expect(outcome).toMatchObject({ kind: "selected", version: "v13.0.2" });
    expect(outcome.diagnostics).toContainEqual(
      expect.objectContaining({ version: "v13.0.1", resource: "release", disposition: "occupied" })
    );
  });

  test("a wrong digest at a source URL stops allocation", async () => {
    const state = newFakeRemote();
    seedSources(state);
    // The worker source ref now serves a different (valid) manifest whose
    // header agrees with its own bytes: by-digest identity is disproven.
    seedManifest(state, workerImage, workerDigest, otherBody);
    expect(await allocate(depsOf(state))).toMatchObject({ kind: "unknown", version: "v13.0.1" });
  });

  test("an index destination matching through its amd64 child is exact", async () => {
    const state = newFakeRemote();
    seedSources(state);
    const reviewerIndex = indexBody([{ digest: reviewerDigest, platform: amd64 }]);
    const workerIndex = indexBody([{ digest: workerDigest, platform: amd64 }]);
    state.manifests.set(`${repoOf(reviewerImage)}@v13.0.1`, { body: reviewerIndex, contentType: INDEX_TYPE });
    state.manifests.set(`${repoOf(workerImage)}@v13.0.1`, { body: workerIndex, contentType: INDEX_TYPE });
    expect(await allocate(depsOf(state))).toMatchObject({ kind: "selected", version: "v13.0.1", missingSides: [] });
  });

  test("hostile GitHub bodies stay out of lookup details; malformed JSON collapses to a fixed wording", async () => {
    const hostile = '<html>502 "unbalanced $(touch pwned)\r\nnever rendered</html>';
    const depsWith = (status: number) =>
      remoteAllocationDeps({
        targetSha: TARGET_SHA,
        reviewerDigest,
        workerDigest,
        reviewerImage,
        workerImage,
        apiUrl: "https://api.github.com",
        token: "t",
        owner: "jumi-ai",
        repo: "jumi",
        githubFetchImpl: async () => new Response(hostile, { status, headers: { "content-type": "text/html" } }),
      });
    const expectClean = (detail: string) => {
      expect(detail).not.toContain("<html>");
      expect(detail).not.toContain("$(");
      expect(detail).not.toContain("touch");
      expect(detail).not.toContain("\r");
    };
    const down = depsWith(502);
    const gitRef = await down.gitRef("v13.0.1");
    expect(gitRef.kind).toBe("unknown");
    if (gitRef.kind === "unknown") {
      expectClean(gitRef.detail);
      expect(gitRef.detail).toContain("502");
      expect(gitRef.detail).toContain("bytes)");
    }
    const release = await down.release("v13.0.1");
    expect(release.kind).toBe("unknown");
    if (release.kind === "unknown") expectClean(release.detail);
    const tags = await down.tagsOwnedByTarget();
    expect(tags.kind).toBe("unknown");
    if (tags.kind === "unknown") expectClean(tags.detail);
    // A 200 carrying HTML fails JSON parsing; the SyntaxError message
    // quotes the body, so the detail must be the fixed wording only.
    const badJson = await depsWith(200).gitRef("v13.0.1");
    expect(badJson.kind).toBe("unknown");
    if (badJson.kind === "unknown") {
      expect(badJson.detail).toContain("returned invalid JSON");
      expectClean(badJson.detail);
    }
  });
});

// --- Production CLIs over a local fake-remote HTTP server -------------------

function git(args: string[], cwd: string): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout || "").trim()}`);
}

async function withLocalRepo(run: (dir: string, target: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "jumi-alloc-"));
  try {
    git(["init", "-b", "main"], dir);
    git(["config", "user.email", "jumi@example.com"], dir);
    git(["config", "user.name", "jumi"], dir);
    git(["config", "commit.gpgsign", "false"], dir);
    await mkdir(join(dir, "deploy"), { recursive: true });
    await writeFile(
      join(dir, "deploy/contract.md"),
      "# Deploy contract\n\n### reviewer\n- none\n\n### worker\n- none\n"
    );
    git(["add", "deploy/contract.md"], dir);
    git(["commit", "-m", "baseline"], dir);
    git(["tag", "-a", "v1.0.0", "-m", "v1.0.0"], dir);
    await writeFile(join(dir, "fix.txt"), "fix\n");
    git(["add", "fix.txt"], dir);
    git(["commit", "-m", "code fix"], dir);
    const target = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
    await run(dir, target);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withServerRepo(
  seed: (state: FakeRemote) => void,
  run: (ctx: { state: FakeRemote; base: string; dir: string; target: string }) => Promise<void>
): Promise<void> {
  const state = newFakeRemote();
  seed(state);
  const server = Bun.serve({
    port: 0,
    fetch: (req: Request) => handleFakeReleaseRequest(state, req),
  });
  try {
    await withLocalRepo(async (dir, target) => {
      await run({ state, base: `http://127.0.0.1:${server.port}`, dir, target });
    });
  } finally {
    server.stop(true);
  }
}

async function runCli(
  script: string,
  args: string[],
  opts: { cwd: string; base: string; extraEnv?: Record<string, string> }
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", script, ...args], {
    cwd: opts.cwd,
    env: {
      ...process.env,
      GITHUB_TOKEN: "t",
      GITHUB_REPOSITORY: "jumi-ai/jumi",
      GITHUB_API_URL: opts.base,
      GHCR_API_URL: opts.base,
      GITHUB_ACTOR: "kirmanak",
      ...(opts.extraEnv ?? {}),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

const writes = (state: FakeRemote) => state.calls.filter((call) => call.method !== "GET");

const gateTargetArgs = (target: string, version: string, extra: string[] = []): string[] => [
  "check-gate-target",
  "--target-sha",
  target,
  "--version",
  version,
  "--reviewer-digest",
  reviewerDigest,
  "--worker-digest",
  workerDigest,
  "--reviewer-image",
  reviewerImage,
  "--worker-image",
  workerImage,
  ...extra,
];

const publishArgs = (target: string, version: string, extra: string[] = []): string[] => [
  "publish-github",
  "--target-sha",
  target,
  "--version",
  version,
  "--reviewer-digest",
  reviewerDigest,
  "--worker-digest",
  workerDigest,
  "--reviewer-image",
  reviewerImage,
  "--worker-image",
  workerImage,
  ...extra,
];

describe("production CLI allocation and gate binding over HTTP fakes", () => {
  test("allocate-version reproduces the observed pair and selects v13.0.2", async () => {
    await withServerRepo(
      (state) => {
        seedSources(state);
        seedManifest(state, reviewerImage, "v13.0.1", otherBody);
        seedManifest(state, workerImage, "v13.0.1", thirdBody);
      },
      async ({ base, dir }) => {
        const result = await runCli(
          join(repoRoot, "scripts/opencode/src/nightly_release.ts"),
          [
            "allocate-version",
            "--target-sha",
            TARGET_SHA,
            "--version",
            "v13.0.1",
            "--reviewer-digest",
            reviewerDigest,
            "--worker-digest",
            workerDigest,
            "--reviewer-image",
            reviewerImage,
            "--worker-image",
            workerImage,
          ],
          { cwd: dir, base }
        );
        expect(result.code).toBe(0);
        const outcome = JSON.parse(result.stdout) as {
          kind: string;
          version: string;
          missingSides: string[];
          evidence: string;
        };
        expect(outcome).toMatchObject({ kind: "selected", version: "v13.0.2", missingSides: ["reviewer", "worker"] });
        // The CLI emits the flat evidence string the workflow reads
        // verbatim: occupied slots only, one line, CR/LF collapsed.
        expect(outcome.evidence).toContain("v13.0.1 reviewer-manifest occupied:");
        expect(outcome.evidence).toContain("v13.0.1 worker-manifest occupied:");
        expect(outcome.evidence).not.toMatch(/[\r\n]/);
      }
    );
  });

  test("allocate-version stops on a throttled manifest before spend", async () => {
    await withServerRepo(
      (state) => {
        seedSources(state);
        state.manifests.set(`${repoOf(workerImage)}@v13.0.1`, { body: "slow down", status: 429 });
      },
      async ({ base, dir }) => {
        const result = await runCli(
          join(repoRoot, "scripts/opencode/src/nightly_release.ts"),
          [
            "allocate-version",
            "--target-sha",
            TARGET_SHA,
            "--version",
            "v13.0.1",
            "--reviewer-digest",
            reviewerDigest,
            "--worker-digest",
            workerDigest,
            "--reviewer-image",
            reviewerImage,
            "--worker-image",
            workerImage,
          ],
          { cwd: dir, base }
        );
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ kind: "unknown", version: "v13.0.1" });
      }
    );
  });

  test("check-gate-target passes exact and absent-at-admission tuples read-only; exact-then-absent vetoes", async () => {
    const exactAdmission = ["--reviewer-admission", "exact", "--worker-admission", "exact"];
    const absentAdmission = ["--reviewer-admission", "absent", "--worker-admission", "absent"];
    await withServerRepo(
      (state) => seedExactVersion(state, "v1.0.1"),
      async ({ state, base, dir, target }) => {
        const ok = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          gateTargetArgs(target, "v1.0.1", exactAdmission),
          { cwd: dir, base }
        );
        expect(ok.code).toBe(0);
        expect(JSON.parse(ok.stdout)).toMatchObject({ sha: target, version: "v1.0.1", planVersion: "v1.0.1" });
        expect(writes(state)).toEqual([]);
        // Absent at admission, exact by publication: accepted.
        const nowExact = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          gateTargetArgs(target, "v1.0.1", absentAdmission),
          { cwd: dir, base }
        );
        expect(nowExact.code).toBe(0);
        expect(writes(state)).toEqual([]);
      }
    );

    // Absent at admission and still absent: accepted (created at step 3).
    await withServerRepo(
      (state) => seedSources(state),
      async ({ state, base, dir, target }) => {
        const ok = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          gateTargetArgs(target, "v1.0.1", absentAdmission),
          { cwd: dir, base }
        );
        expect(ok.code).toBe(0);
        expect(writes(state)).toEqual([]);
      }
    );

    // Exact at admission and now absent: veto, nothing written.
    await withServerRepo(
      (state) => seedSources(state),
      async ({ state, base, dir, target }) => {
        const vetoed = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          gateTargetArgs(target, "v1.0.1", exactAdmission),
          { cwd: dir, base }
        );
        expect(vetoed.code).not.toBe(0);
        expect(vetoed.stderr).toContain("exact at admission and is now absent");
        expect(writes(state)).toEqual([]);
      }
    );
  });

  test("check-gate-target vetoes a substituted plausible version without any write", async () => {
    await withServerRepo(
      (state) => seedExactVersion(state, "v1.0.1"),
      async ({ state, base, dir, target }) => {
        const result = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          gateTargetArgs(target, "v1.0.2"),
          { cwd: dir, base }
        );
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain("gate allocation veto");
        expect(result.stderr).toContain("selects v1.0.1");
        expect(writes(state)).toEqual([]);
      }
    );
  });

  test("publish-github exact path: version refs untouched, tag reserved before Release, readback after", async () => {
    await withServerRepo(
      (state) => seedExactVersion(state, "v1.0.1"),
      async ({ state, base, dir, target }) => {
        const admitted = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          gateTargetArgs(target, "v1.0.1", ["--reviewer-admission", "exact", "--worker-admission", "exact"]),
          { cwd: dir, base }
        );
        expect(admitted.code).toBe(0);
        state.calls.length = 0;
        const result = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          publishArgs(target, "v1.0.1", [
            "--reviewer-admission",
            "exact",
            "--worker-admission",
            "exact",
            "--run-id",
            "42",
            "--run-attempt",
            "1",
          ]),
          { cwd: dir, base }
        );
        expect(result.code).toBe(0);
        expect(result.stdout).toContain("Published v1.0.1");
        const calls = state.calls;
        // Exact version refs are left untouched (no PUT to the version
        // manifests); only the step-6 `latest` PUTs write to GHCR.
        expect(calls.some((call) => call.method === "PUT" && call.url.includes("/manifests/v1.0.1"))).toBe(false);
        expect(calls.filter((call) => call.method === "PUT" && call.url.includes("/manifests/latest")).length).toBe(2);
        const firstPost = calls.findIndex((call) => call.method === "POST");
        const allocationGet = calls.findIndex((call) => call.url.includes("/tags?per_page="));
        const versionGet = calls.findIndex((call) => call.url.includes("/manifests/v1.0.1"));
        expect(allocationGet).toBeGreaterThan(-1);
        expect(versionGet).toBeGreaterThan(-1);
        expect(firstPost).toBeGreaterThan(allocationGet);
        expect(firstPost).toBeGreaterThan(versionGet);
        expect(state.tagObjects.get("tagobj-created")).toBe(target);
        // The reserved tag message carries the machine-readable tuple.
        expect(parseReleaseTagTuple(state.tagMessages.get("tagobj-created"))).toMatchObject({
          version: "v1.0.1",
          sha: target,
          reviewerDigest,
          workerDigest,
          runId: "42",
          attempt: "1",
        });
        // Independent readback GETs follow the release creation, and the
        // `latest` moves follow the readback.
        const releasePost = calls.findIndex((call) => call.method === "POST" && call.url.endsWith("/releases"));
        const refGetsAfter = calls
          .map((call, index) => ({ call, index }))
          .filter(
            ({ call, index }) =>
              index > releasePost && call.method === "GET" && call.url.includes("/git/ref/tags/v1.0.1")
          );
        expect(refGetsAfter.length).toBeGreaterThan(0);
        const firstLatestPut = calls.findIndex(
          (call) => call.method === "PUT" && call.url.includes("/manifests/latest")
        );
        expect(firstLatestPut).toBeGreaterThan(releasePost);
      }
    );
  });

  test("drift after admission stops publish-github before release writes", async () => {
    // Changed pin: the worker digest handed to publication is not the source.
    await withServerRepo(
      (state) => seedExactVersion(state, "v1.0.1"),
      async ({ state, base, dir, target }) => {
        state.calls.length = 0;
        const args = publishArgs(target, "v1.0.1");
        args[args.indexOf(workerDigest)] = otherDigest;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/release.ts"), args, { cwd: dir, base });
        expect(result.code).not.toBe(0);
        expect(writes(state)).toEqual([]);
      }
    );

    // The target gains another tag than the bound one.
    await withServerRepo(
      (state) => seedExactVersion(state, "v1.0.1"),
      async ({ state, base, dir, target }) => {
        state.refs.set("v1.0.2", { sha: target, type: "commit" });
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/release.ts"), publishArgs(target, "v1.0.1"), {
          cwd: dir,
          base,
        });
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain("already owns v1.0.2");
        expect(writes(state)).toEqual([]);
      }
    );

    // A destination exact at admission is removed: the exact-then-absent veto.
    await withServerRepo(
      (state) => seedExactVersion(state, "v1.0.1"),
      async ({ state, base, dir, target }) => {
        const exactAdmission = ["--reviewer-admission", "exact", "--worker-admission", "exact"];
        const admitted = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          gateTargetArgs(target, "v1.0.1", exactAdmission),
          { cwd: dir, base }
        );
        expect(admitted.code).toBe(0);
        state.manifests.delete(`${repoOf(workerImage)}@v1.0.1`);
        state.calls.length = 0;
        const result = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          publishArgs(target, "v1.0.1", exactAdmission),
          { cwd: dir, base }
        );
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain("exact at admission and is now absent");
        expect(result.stderr).toContain("worker");
        expect(writes(state)).toEqual([]);
      }
    );

    // A destination is replaced after admission by a different valid image.
    await withServerRepo(
      (state) => seedExactVersion(state, "v1.0.1"),
      async ({ state, base, dir, target }) => {
        seedManifest(state, workerImage, "v1.0.1", otherBody);
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/release.ts"), publishArgs(target, "v1.0.1"), {
          cwd: dir,
          base,
        });
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain("gate allocation veto");
        expect(writes(state)).toEqual([]);
      }
    );

    // An earlier occupied slot frees up: the changed plan vetoes, never retargets.
    await withServerRepo(
      (state) => {
        seedSources(state);
        seedManifest(state, reviewerImage, "v1.0.1", otherBody);
        seedManifest(state, workerImage, "v1.0.1", workerBody);
        seedManifest(state, reviewerImage, "v1.0.2", reviewerBody);
        seedManifest(state, workerImage, "v1.0.2", workerBody);
      },
      async ({ state, base, dir, target }) => {
        const admitted = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          gateTargetArgs(target, "v1.0.2"),
          { cwd: dir, base }
        );
        expect(admitted.code).toBe(0);
        state.manifests.delete(`${repoOf(reviewerImage)}@v1.0.1`);
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/release.ts"), publishArgs(target, "v1.0.2"), {
          cwd: dir,
          base,
        });
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain("selects v1.0.1");
        expect(writes(state)).toEqual([]);
      }
    );
  });

  test("the override follows the same publication order; a denied override makes no calls", async () => {
    await withServerRepo(
      (state) => seedSources(state),
      async ({ state, base, dir, target }) => {
        state.calls.length = 0;
        const published = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          publishArgs(target, "v1.0.1", [
            "--override-actor",
            "kirmanak",
            "--override-reason",
            "hotfix",
            "--reviewer-admission",
            "absent",
            "--worker-admission",
            "absent",
            "--run-id",
            "99",
            "--run-attempt",
            "3",
          ]),
          { cwd: dir, base }
        );
        expect(published.code).toBe(0);
        expect(published.stdout).toContain("Published v1.0.1");
        // Absent version refs were created, the Release was created, and
        // `latest` moved — the same order as a passing night.
        expect(state.manifests.get(`${repoOf(reviewerImage)}@v1.0.1`)?.body).toBe(reviewerBody);
        expect(state.manifests.get(`${repoOf(workerImage)}@latest`)?.body).toBe(workerBody);
        const release = state.releases.get("v1.0.1");
        expect(release?.draft).toBe(false);
        // Override notes lead with the skip line and carry both digests.
        expect(release?.body).toContain("Evals skipped by @kirmanak: hotfix");
        expect(release?.body).toContain(reviewerDigest);
        expect(release?.body).toContain(workerDigest);
        // The reserved tag tuple records the override actor and reason.
        expect(parseReleaseTagTuple(state.tagMessages.get("tagobj-created"))).toMatchObject({
          version: "v1.0.1",
          sha: target,
          runId: "99",
          attempt: "3",
          overrideActor: "kirmanak",
          overrideReason: "hotfix",
        });

        state.calls.length = 0;
        const denied = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          publishArgs(target, "v1.0.1", ["--override-actor", "mallory", "--override-reason", "hotfix"]),
          { cwd: dir, base }
        );
        expect(denied.code).not.toBe(0);
        expect(denied.stderr).toContain("eval skip refused");
        expect(state.calls).toEqual([]);
      }
    );
  });
});

describe("publication order 1-6 and half-finished holds over HTTP fakes", () => {
  const callIndex = (state: FakeRemote, pred: (call: { method: string; url: string }) => boolean): number =>
    state.calls.findIndex(pred);
  const partialArgs = (): string[] => [
    "reconcile-releases",
    "--reviewer-image",
    reviewerImage,
    "--worker-image",
    workerImage,
  ];
  const absentAdmission = ["--reviewer-admission", "absent", "--worker-admission", "absent"];
  const exactAdmission = ["--reviewer-admission", "exact", "--worker-admission", "exact"];
  const runFlags = ["--run-id", "42", "--run-attempt", "1"];
  const rel = (version: string) => ({ tag_name: version, draft: false });

  test("both refs absent: full order 1-6, Release created after both version readbacks", async () => {
    await withServerRepo(
      (state) => seedSources(state),
      async ({ state, base, dir, target }) => {
        const result = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          publishArgs(target, "v1.0.1", [...absentAdmission, ...runFlags]),
          { cwd: dir, base }
        );
        expect(result.code).toBe(0);
        expect(result.stdout).toContain("Published v1.0.1");
        const calls = state.calls;
        const allocationGet = callIndex(state, (c) => c.method === "GET" && c.url.includes("/tags?per_page="));
        const tagPost = callIndex(state, (c) => c.method === "POST" && c.url.endsWith("/git/tags"));
        const refPost = callIndex(state, (c) => c.method === "POST" && c.url.endsWith("/git/refs"));
        const reviewerPut = callIndex(
          state,
          (c) => c.method === "PUT" && c.url.includes("jumi-reviewer/manifests/v1.0.1")
        );
        const workerPut = callIndex(state, (c) => c.method === "PUT" && c.url.includes("jumi-worker/manifests/v1.0.1"));
        const releasePost = callIndex(state, (c) => c.method === "POST" && c.url.endsWith("/releases"));
        const latestPut = callIndex(state, (c) => c.method === "PUT" && c.url.includes("/manifests/latest"));
        expect(allocationGet).toBeGreaterThan(-1);
        expect(tagPost).toBeGreaterThan(allocationGet);
        expect(refPost).toBeGreaterThan(tagPost);
        expect(reviewerPut).toBeGreaterThan(refPost);
        expect(workerPut).toBeGreaterThan(refPost);
        // Both version readbacks (GETs after the PUTs) precede the Release.
        const readbacksBeforeRelease = calls.filter(
          (c, i) => i < releasePost && c.method === "GET" && c.url.includes("/manifests/v1.0.1")
        );
        expect(readbacksBeforeRelease.length).toBeGreaterThanOrEqual(2);
        const lastVersionGetBeforeRelease = calls.reduce(
          (last, c, i) => (i < releasePost && c.method === "GET" && c.url.includes("/manifests/v1.0.1") ? i : last),
          -1
        );
        expect(lastVersionGetBeforeRelease).toBeGreaterThan(Math.max(reviewerPut, workerPut));
        expect(releasePost).toBeGreaterThan(lastVersionGetBeforeRelease);
        // Independent verify readback follows Release creation; latest moves last.
        expect(
          calls.some((c, i) => i > releasePost && c.method === "GET" && c.url.includes("/git/ref/tags/v1.0.1"))
        ).toBe(true);
        expect(latestPut).toBeGreaterThan(releasePost);
        // Final state: tag reserved with tuple, refs created, Release receipt.
        expect(state.refs.get("v1.0.1")).toBeDefined();
        expect(parseReleaseTagTuple(state.tagMessages.get("tagobj-created"))).toMatchObject({
          version: "v1.0.1",
          sha: target,
          reviewerDigest,
          workerDigest,
          runId: "42",
          attempt: "1",
        });
        expect(state.manifests.get(`${repoOf(reviewerImage)}@v1.0.1`)?.body).toBe(reviewerBody);
        expect(state.manifests.get(`${repoOf(workerImage)}@v1.0.1`)?.body).toBe(workerBody);
        expect(state.manifests.get(`${repoOf(reviewerImage)}@latest`)?.body).toBe(reviewerBody);
        expect(state.manifests.get(`${repoOf(workerImage)}@latest`)?.body).toBe(workerBody);
        const release = state.releases.get("v1.0.1");
        expect(release?.make_latest).toBe("true");
        expect(release?.body).toContain(reviewerDigest);
        expect(release?.body).toContain(workerDigest);
      }
    );
  });

  test("one side already exact: that side is skipped and the other created", async () => {
    await withServerRepo(
      (state) => {
        seedSources(state);
        seedManifest(state, reviewerImage, "v1.0.1", reviewerBody);
      },
      async ({ state, base, dir, target }) => {
        const result = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          publishArgs(target, "v1.0.1", ["--reviewer-admission", "exact", "--worker-admission", "absent", ...runFlags]),
          { cwd: dir, base }
        );
        expect(result.code).toBe(0);
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("jumi-reviewer/manifests/v1.0.1"))).toBe(
          false
        );
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("jumi-worker/manifests/v1.0.1"))).toBe(
          true
        );
        expect(state.releases.has("v1.0.1")).toBe(true);
      }
    );
  });

  test("one side conflicting at step 3: conflict outcome, tag stays, no Release/latest; next night holds", async () => {
    await withServerRepo(
      (state) => {
        seedSources(state);
        state.onRefCreated = () => seedManifest(state, workerImage, "v1.0.1", otherBody);
      },
      async ({ state, base, dir, target }) => {
        const result = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          publishArgs(target, "v1.0.1", [...absentAdmission, ...runFlags]),
          { cwd: dir, base }
        );
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain("conflict:");
        expect(result.stderr).toContain("worker");
        expect(result.stderr).toContain(workerDigest);
        expect(result.stderr).toContain(otherDigest);
        // Tag stays reserved; nothing overwrote the conflicting bytes.
        expect(state.refs.has("v1.0.1")).toBe(true);
        expect(state.manifests.get(`${repoOf(workerImage)}@v1.0.1`)?.body).toBe(otherBody);
        expect(state.releases.size).toBe(0);
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("/manifests/latest"))).toBe(false);
        expect(state.calls.some((c) => c.method === "POST" && c.url.endsWith("/releases"))).toBe(false);

        // The next night's reconcile reports the same state and writes
        // nothing: this reservation predates verdict records (the direct
        // publish above stored none), so it is held unproven — with the
        // worker conflict named in the missing-steps report.
        state.calls.length = 0;
        const partial = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(partial.code).toBe(0);
        const outcome = JSON.parse(partial.stdout) as { kind: string; heldVersion: string; detail: string };
        expect(outcome.kind).toBe("hold");
        expect(outcome.heldVersion).toBe("v1.0.1");
        expect(outcome.detail).toContain(workerDigest);
        expect(outcome.detail).toContain(otherDigest);
        expect(outcome.detail).toContain("3 create GHCR version ref (worker conflict");
        expect(outcome.detail).toContain("5 create GitHub Release");
        expect(writes(state)).toEqual([]);
      }
    );
  });

  test("create-ref race: same commit and tuple continues", async () => {
    await withServerRepo(
      (state) => seedSources(state),
      async ({ state, base, dir, target }) => {
        state.tagObjects.set("tagobj-winner", target);
        state.tagMessages.set(
          "tagobj-winner",
          formatReleaseTagMessage({
            version: "v1.0.1",
            sha: target,
            reviewerDigest,
            workerDigest,
            runId: "7",
            attempt: "2",
          })
        );
        state.refCreateRace = () => ({ sha: "tagobj-winner", type: "tag" });
        const result = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          publishArgs(target, "v1.0.1", [...absentAdmission, ...runFlags]),
          { cwd: dir, base }
        );
        expect(result.code).toBe(0);
        expect(state.refs.get("v1.0.1")?.sha).toBe("tagobj-winner");
        expect(state.releases.has("v1.0.1")).toBe(true);
      }
    );
  });

  test("create-ref race: another commit stops before any GHCR or Release write", async () => {
    await withServerRepo(
      (state) => seedSources(state),
      async ({ state, base, dir, target }) => {
        state.tagObjects.set("tagobj-winner", OTHER_SHA);
        state.tagMessages.set(
          "tagobj-winner",
          formatReleaseTagMessage({
            version: "v1.0.1",
            sha: OTHER_SHA,
            reviewerDigest,
            workerDigest,
            runId: "7",
            attempt: "2",
          })
        );
        state.refCreateRace = () => ({ sha: "tagobj-winner", type: "tag" });
        const result = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          publishArgs(target, "v1.0.1", [...absentAdmission, ...runFlags]),
          { cwd: dir, base }
        );
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain("tag reserve conflict");
        expect(result.stderr).toContain("immutable tag");
        expect(state.releases.size).toBe(0);
        expect(state.calls.some((c) => c.method === "PUT")).toBe(false);
      }
    );
  });

  test("create-ref race: another tuple on the same commit stops", async () => {
    await withServerRepo(
      (state) => seedSources(state),
      async ({ state, base, dir, target }) => {
        state.tagObjects.set("tagobj-winner", target);
        state.tagMessages.set(
          "tagobj-winner",
          formatReleaseTagMessage({
            version: "v1.0.1",
            sha: target,
            reviewerDigest,
            workerDigest: otherDigest,
            runId: "7",
            attempt: "2",
          })
        );
        state.refCreateRace = () => ({ sha: "tagobj-winner", type: "tag" });
        const result = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          publishArgs(target, "v1.0.1", [...absentAdmission, ...runFlags]),
          { cwd: dir, base }
        );
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain("tag reserve conflict");
        expect(result.stderr).toContain("does not carry the bound tuple");
        expect(state.releases.size).toBe(0);
        expect(state.calls.some((c) => c.method === "PUT")).toBe(false);
      }
    );
  });

  test("a tuple tag without a Release holds the night and writes nothing", async () => {
    await withServerRepo(
      (state) => {
        seedSources(state);
        state.releases.set("v1.0.0", { tag_name: "v1.0.0", draft: false });
        state.refs.set("v1.0.1", { sha: "tagobj-partial", type: "tag" });
      },
      async ({ state, base, dir, target }) => {
        state.tagObjects.set("tagobj-partial", target);
        state.tagMessages.set(
          "tagobj-partial",
          formatReleaseTagMessage({
            version: "v1.0.1",
            sha: target,
            reviewerDigest,
            workerDigest,
            runId: "7",
            attempt: "2",
          })
        );
        state.calls.length = 0;
        const partial = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(partial.code).toBe(0);
        const outcome = JSON.parse(partial.stdout) as {
          kind: string;
          heldVersion: string;
          heldSha: string;
          heldReviewerDigest: string;
          heldWorkerDigest: string;
          detail: string;
        };
        // No verdict artifact exists for run 7/2: held unproven (never
        // finished), with every missing publication step reported.
        expect(outcome.kind).toBe("hold");
        expect(outcome.heldVersion).toBe("v1.0.1");
        expect(outcome.heldSha).toBe(target);
        // The held tuple's exact tested digests ride the structured
        // outcome fields; the hold still writes nothing and publishes nothing.
        expect(outcome.heldReviewerDigest).toBe(reviewerDigest);
        expect(outcome.heldWorkerDigest).toBe(workerDigest);
        expect(outcome.detail).toContain("run=7 attempt=2");
        expect(outcome.detail).toContain("3 create GHCR version ref");
        expect(outcome.detail).toContain("5 create GitHub Release");
        expect(outcome.detail).toContain("6 move latest");
        // No run record can be read back for run 7/2: provenance unreadable.
        expect(outcome.detail).toContain("provenance unreadable");
        expect(writes(state)).toEqual([]);
      }
    );
  });

  test("a tag newer than the newest published Release holds even without a tuple; a clean published tree passes", async () => {
    await withServerRepo(
      (state) => {
        seedSources(state);
        state.releases.set("v1.0.0", { tag_name: "v1.0.0", draft: false });
        state.refs.set("v1.0.0", { sha: OTHER_SHA, type: "commit" });
        state.refs.set("v1.0.2", { sha: OTHER_SHA, type: "commit" });
      },
      async ({ state, base, dir }) => {
        state.calls.length = 0;
        const partial = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(partial.code).toBe(0);
        const outcome = JSON.parse(partial.stdout) as {
          kind: string;
          heldVersion: string;
          heldReviewerDigest: string;
          heldWorkerDigest: string;
          detail: string;
        };
        expect(outcome.kind).toBe("hold");
        expect(outcome.heldVersion).toBe("v1.0.2");
        expect(outcome.heldReviewerDigest).toBe("");
        expect(outcome.heldWorkerDigest).toBe("");
        expect(outcome.detail).toContain("tuple none");
        expect(outcome.detail).toContain("5 create GitHub Release");
        expect(writes(state)).toEqual([]);
      }
    );

    await withServerRepo(
      (state) => {
        seedExactVersion(state, "v1.0.0");
        seedManifest(state, reviewerImage, "latest", reviewerBody);
        seedManifest(state, workerImage, "latest", workerBody);
        state.releases.set("v1.0.0", { tag_name: "v1.0.0", draft: false });
        state.refs.set("v1.0.0", { sha: OTHER_SHA, type: "commit" });
      },
      async ({ base, dir }) => {
        const partial = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(partial.code).toBe(0);
        expect(JSON.parse(partial.stdout)).toMatchObject({ kind: "clear", resumed: [] });
      }
    );
  });

  test("a published tuple Release whose latest move failed (no verdict) holds on step 6; exact latest clears", async () => {
    const seedPublished =
      (reviewerLatestBody: string) =>
      (state: FakeRemote): void => {
        seedExactVersion(state, "v1.0.1");
        seedManifest(state, reviewerImage, "latest", reviewerLatestBody);
        seedManifest(state, workerImage, "latest", workerBody);
        state.releases.set("v1.0.1", { tag_name: "v1.0.1", draft: false });
        state.refs.set("v1.0.1", { sha: "tagobj-published", type: "tag" });
      };
    const seedPublishedTuple = (state: FakeRemote, target: string, peeledSha: string): void => {
      state.tagObjects.set("tagobj-published", peeledSha);
      state.tagMessages.set(
        "tagobj-published",
        formatReleaseTagMessage({
          version: "v1.0.1",
          sha: target,
          reviewerDigest,
          workerDigest,
          runId: "7",
          attempt: "2",
        })
      );
    };

    // Step 5 created the Release, then the step-6 latest move stopped:
    // the reviewer :latest is still on the previous digest.
    await withServerRepo(seedPublished(otherBody), async ({ state, base, dir, target }) => {
      seedPublishedTuple(state, target, target);
      state.calls.length = 0;
      const partial = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
        cwd: dir,
        base,
      });
      expect(partial.code).toBe(0);
      const outcome = JSON.parse(partial.stdout) as { kind: string; heldVersion: string; detail: string };
      // The Release exists (no step-5 gap) and step 6 is missing for the
      // reviewer, but no verdict record proves run 7/2: held, unwritten.
      expect(outcome.kind).toBe("hold");
      expect(outcome.heldVersion).toBe("v1.0.1");
      expect(outcome.detail).toContain(reviewerDigest);
      expect(outcome.detail).toContain("6 move latest (reviewer");
      expect(outcome.detail).not.toContain("5 create GitHub Release");
      expect(outcome.detail).toContain("provenance unreadable");
      expect(writes(state)).toEqual([]);
    });

    // Both :latest refs exact at the tuple digests: the release is complete.
    await withServerRepo(seedPublished(reviewerBody), async ({ state, base, dir, target }) => {
      seedPublishedTuple(state, target, target);
      const partial = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
        cwd: dir,
        base,
      });
      expect(partial.code).toBe(0);
      expect(JSON.parse(partial.stdout)).toMatchObject({ kind: "clear", resumed: [] });
    });

    // A published tuple tag peeling to another commit than its tuple
    // carries is not a complete release either.
    await withServerRepo(seedPublished(reviewerBody), async ({ state, base, dir, target }) => {
      seedPublishedTuple(state, target, OTHER_SHA);
      state.calls.length = 0;
      const partial = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
        cwd: dir,
        base,
      });
      expect(partial.code).toBe(0);
      const outcome = JSON.parse(partial.stdout) as { kind: string; heldVersion: string; detail: string };
      expect(outcome.kind).toBe("hold");
      expect(outcome.heldVersion).toBe("v1.0.1");
      expect(outcome.detail).toContain("2 reserve tag");
      expect(writes(state)).toEqual([]);
    });
  });

  test("an older version publishing while a newer Release exists: no latest move, Release not latest", async () => {
    await withServerRepo(
      (state) => {
        seedSources(state);
        state.releases.set("v1.0.2", { tag_name: "v1.0.2", draft: false });
        state.refs.set("v1.0.2", { sha: OTHER_SHA, type: "commit" });
      },
      async ({ state, base, dir, target }) => {
        const result = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          publishArgs(target, "v1.0.1", [...absentAdmission, ...runFlags]),
          { cwd: dir, base }
        );
        expect(result.code).toBe(0);
        expect(state.releases.get("v1.0.1")?.make_latest).toBe("false");
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("/manifests/latest"))).toBe(false);
        expect(state.manifests.get(`${repoOf(reviewerImage)}@latest`)).toBeUndefined();
        expect(state.manifests.get(`${repoOf(reviewerImage)}@v1.0.1`)?.body).toBe(reviewerBody);
      }
    );
  });

  test("a hold whose tag tuple carries an invalid digest reports neither structured field and writes nothing", async () => {
    await withServerRepo(
      (state) => {
        seedSources(state);
        state.releases.set("v1.0.0", { tag_name: "v1.0.0", draft: false });
        state.refs.set("v1.0.2", { sha: "tagobj-bad", type: "tag" });
      },
      async ({ state, base, dir, target }) => {
        state.tagObjects.set("tagobj-bad", target);
        state.tagMessages.set(
          "tagobj-bad",
          `v1.0.2\n\njumi-release-tuple: ${JSON.stringify({
            version: "v1.0.2",
            sha: target,
            reviewerDigest: "<reviewer>@evil",
            workerDigest: workerDigest,
            runId: "42",
            attempt: "1",
          })}\n`
        );
        state.calls.length = 0;
        const partial = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(partial.code).toBe(0);
        const outcome = JSON.parse(partial.stdout) as {
          kind: string;
          heldVersion: string;
          heldReviewerDigest: string;
          heldWorkerDigest: string;
          detail: string;
        };
        expect(outcome.kind).toBe("hold");
        expect(outcome.heldVersion).toBe("v1.0.2");
        expect(outcome.heldReviewerDigest).toBe("");
        expect(outcome.heldWorkerDigest).toBe("");
        expect(outcome.detail).not.toContain("<reviewer>");
        expect(outcome.detail).not.toContain("@evil");
        expect(writes(state)).toEqual([]);
      }
    );
  });

  test("interrupted after the tag: the next night finishes it with no duplicate writes", async () => {
    await withServerRepo(
      (state) => seedSources(state),
      async ({ state, base, dir, target }) => {
        seedReservation(state, { version: "v1.0.1", sha: target });
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(result.code).toBe(0);
        const outcome = JSON.parse(result.stdout) as {
          kind: string;
          resumed: Array<{ version: string; sha: string }>;
          detail: string;
        };
        expect(outcome.kind).toBe("clear");
        expect(outcome.resumed).toEqual([{ version: "v1.0.1", sha: target }]);
        // The tag already exists: only the missing steps are written.
        expect(state.calls.some((c) => c.method === "POST" && c.url.endsWith("/git/tags"))).toBe(false);
        expect(state.calls.some((c) => c.method === "POST" && c.url.endsWith("/git/refs"))).toBe(false);
        expect(state.manifests.get(`${repoOf(reviewerImage)}@v1.0.1`)?.body).toBe(reviewerBody);
        expect(state.manifests.get(`${repoOf(workerImage)}@v1.0.1`)?.body).toBe(workerBody);
        expect(state.manifests.get(`${repoOf(reviewerImage)}@latest`)?.body).toBe(reviewerBody);
        expect(state.manifests.get(`${repoOf(workerImage)}@latest`)?.body).toBe(workerBody);
        const release = state.releases.get("v1.0.1");
        expect(release?.make_latest).toBe("true");
        expect(release?.body).toContain(`${reviewerImage}@${reviewerDigest}`);
        expect(release?.body).toContain(`${workerImage}@${workerDigest}`);

        // A second reconcile is a pure no-op: every step already exact.
        state.calls.length = 0;
        const again = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(JSON.parse(again.stdout)).toMatchObject({ kind: "clear", resumed: [] });
        expect(writes(state)).toEqual([]);
      }
    );
  });

  test("resumed notes diff from the allocation base, not the semver-previous tag on another commit", async () => {
    await withServerRepo(
      (state) => seedSources(state),
      async ({ state, base, dir, target }) => {
        // As in the workflow checkout (fetch-tags): an intervening
        // semver tag on a side commit plus the reserved tag locally on
        // the target. The old reuse path diffed the resumed Release
        // against the side contract; the allocation base is v1.0.0.
        git(["checkout", "-b", "side", "HEAD~1"], dir);
        await writeFile(
          join(dir, "deploy/contract.md"),
          "# Deploy contract\n\n### reviewer\n\n#### required env\n- `SIDE_ONLY_REQUIRED`\n\n### worker\n\n#### required env\n"
        );
        git(["add", "deploy/contract.md"], dir);
        git(["commit", "-m", "side contract"], dir);
        git(["tag", "-a", "v1.0.1", "-m", "v1.0.1"], dir);
        git(["checkout", "main"], dir);
        git(["tag", "-a", "v1.0.2", "-m", "v1.0.2", target], dir);
        seedReservation(state, { version: "v1.0.2", sha: target });
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({
          kind: "clear",
          resumed: [{ version: "v1.0.2", sha: target }],
        });
        const release = state.releases.get("v1.0.2");
        expect(release?.body).toContain("code fix");
        expect(release?.body).not.toContain("SIDE_ONLY_REQUIRED");
        expect(release?.body).not.toContain("side contract");
      }
    );
  });

  test("a hostile GitHub body on the resumed finish path never reaches the hold detail", async () => {
    const hostile = '<html>502 @evil $(touch pwned) "unbalanced</html>';
    await withServerRepo(
      (state) => seedSources(state),
      async ({ state, base, dir, target }) => {
        seedReservation(state, { version: "v1.0.1", sha: target });
        state.releaseCreateError = { status: 502, body: hostile };
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(result.code).toBe(0);
        const outcome = JSON.parse(result.stdout) as { kind: string; heldVersion: string; detail: string };
        expect(outcome.kind).toBe("hold");
        expect(outcome.heldVersion).toBe("v1.0.1");
        expect(outcome.detail).toContain("finish stopped (failed)");
        expect(outcome.detail).toContain("GitHub API POST /releases → 502");
        expect(outcome.detail).toContain("bytes)");
        expect(outcome.detail).not.toContain("<html>");
        expect(outcome.detail).not.toContain("@evil");
        expect(outcome.detail).not.toContain("touch");
        expect(outcome.detail).not.toContain("unbalanced");
        expect(state.releases.has("v1.0.1")).toBe(false);
      }
    );
  });

  test("a non-JSON release list during the resumed finish holds with the fixed wording only", async () => {
    const hostile = '<html>502 @evil $(touch pwned) "unbalanced</html>';
    await withServerRepo(
      (state) => seedSources(state),
      async ({ state, base, dir, target }) => {
        seedReservation(state, { version: "v1.0.1", sha: target });
        // Both version refs already exact: the finish reaches the
        // release-list read (step 5) with no GHCR write before it.
        seedExactVersion(state, "v1.0.1");
        // Enumeration's list succeeds; the finish's list answers HTML.
        state.releaseListHtmlAfterOkCalls = { okCalls: 1, body: hostile };
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(result.code).toBe(0);
        const outcome = JSON.parse(result.stdout) as { kind: string; heldVersion: string; detail: string };
        expect(outcome.kind).toBe("hold");
        expect(outcome.heldVersion).toBe("v1.0.1");
        expect(outcome.detail).toContain("finish stopped (failed)");
        expect(outcome.detail).toContain("GitHub release list returned invalid JSON");
        expect(outcome.detail).not.toContain("<html>");
        expect(outcome.detail).not.toContain("@evil");
        expect(outcome.detail).not.toContain("touch");
        expect(outcome.detail).not.toContain("unbalanced");
        expect(state.releases.has("v1.0.1")).toBe(false);
        expect(writes(state)).toEqual([]);
      }
    );
  });

  test("interrupted after one GHCR ref and after both: each finishes from the next step", async () => {
    await withServerRepo(
      (state) => seedSources(state),
      async ({ state, base, dir, target }) => {
        seedReservation(state, { version: "v1.0.1", sha: target });
        seedManifest(state, reviewerImage, "v1.0.1", reviewerBody);
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ kind: "clear" });
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("jumi-reviewer/manifests/v1.0.1"))).toBe(
          false
        );
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("jumi-worker/manifests/v1.0.1"))).toBe(
          true
        );
        expect(state.releases.has("v1.0.1")).toBe(true);
      }
    );

    await withServerRepo(
      (state) => seedExactVersion(state, "v1.0.1"),
      async ({ state, base, dir, target }) => {
        seedReservation(state, { version: "v1.0.1", sha: target });
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(result.code).toBe(0);
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("/manifests/v1.0.1"))).toBe(false);
        expect(state.calls.some((c) => c.method === "POST" && c.url.endsWith("/releases"))).toBe(true);
        expect(state.manifests.get(`${repoOf(reviewerImage)}@latest`)?.body).toBe(reviewerBody);
      }
    );
  });

  test("interrupted after the Release: recorded digests verify, only latest moves; wrong digests hold", async () => {
    const releaseBody = `- reviewer: \`${reviewerImage}@${reviewerDigest}\`\n- worker: \`${workerImage}@${workerDigest}\`\n`;
    await withServerRepo(
      (state) => seedExactVersion(state, "v1.0.1"),
      async ({ state, base, dir, target }) => {
        seedReservation(state, { version: "v1.0.1", sha: target });
        state.releases.set("v1.0.1", { tag_name: "v1.0.1", draft: false, body: releaseBody });
        seedManifest(state, reviewerImage, "latest", otherBody);
        seedManifest(state, workerImage, "latest", otherBody);
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ kind: "clear" });
        expect(state.calls.some((c) => c.method === "POST" && c.url.endsWith("/releases"))).toBe(false);
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("/manifests/v1.0.1"))).toBe(false);
        expect(state.manifests.get(`${repoOf(reviewerImage)}@latest`)?.body).toBe(reviewerBody);
        expect(state.manifests.get(`${repoOf(workerImage)}@latest`)?.body).toBe(workerBody);
      }
    );

    // An existing Release recording other digests is not a receipt.
    await withServerRepo(
      (state) => seedExactVersion(state, "v1.0.1"),
      async ({ state, base, dir, target }) => {
        seedReservation(state, { version: "v1.0.1", sha: target });
        state.releases.set("v1.0.1", {
          tag_name: "v1.0.1",
          draft: false,
          body: `- reviewer: \`${reviewerImage}@${otherDigest}\`\n`,
        });
        seedManifest(state, reviewerImage, "latest", otherBody);
        seedManifest(state, workerImage, "latest", otherBody);
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(result.code).toBe(0);
        const outcome = JSON.parse(result.stdout) as { kind: string; detail: string };
        expect(outcome.kind).toBe("hold");
        expect(outcome.detail).toContain("does not record reviewer image");
        expect(writes(state)).toEqual([]);
      }
    );
  });

  test("interrupted between the two latest moves: only the stale side moves", async () => {
    await withServerRepo(
      (state) => seedExactVersion(state, "v1.0.1"),
      async ({ state, base, dir, target }) => {
        seedReservation(state, { version: "v1.0.1", sha: target });
        state.releases.set("v1.0.1", {
          tag_name: "v1.0.1",
          draft: false,
          body: `- reviewer: \`${reviewerImage}@${reviewerDigest}\`\n- worker: \`${workerImage}@${workerDigest}\`\n`,
        });
        seedManifest(state, reviewerImage, "latest", reviewerBody);
        seedManifest(state, workerImage, "latest", otherBody);
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ kind: "clear" });
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("jumi-reviewer/manifests/latest"))).toBe(
          false
        );
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("jumi-worker/manifests/latest"))).toBe(
          true
        );
        expect(state.manifests.get(`${repoOf(workerImage)}@latest`)?.body).toBe(workerBody);
      }
    );
  });

  test("stale final list omitting the verified Release still confirms both latest aliases", async () => {
    await withServerRepo(
      (state) => {
        seedExactVersion(state, "v1.0.1");
        // Both aliases start on the previous release's bytes, except the
        // worker side, which is already exact and must stay untouched.
        seedManifest(state, reviewerImage, "latest", otherBody);
        seedManifest(state, workerImage, "latest", workerBody);
        state.releases.set("v1.0.0", { tag_name: "v1.0.0", draft: false });
        // Allocation list, first publication list, then a final list that
        // still ends at the previous version after v1.0.1 verifies.
        state.releaseListScript = [[rel("v1.0.0")], [rel("v1.0.0")], [rel("v1.0.0")]];
      },
      async ({ state, base, dir, target }) => {
        state.calls.length = 0;
        const result = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          publishArgs(target, "v1.0.1", [...exactAdmission, ...runFlags]),
          { cwd: dir, base }
        );
        expect(result.code).toBe(0);
        expect(result.stdout).toContain("Published v1.0.1");
        // The log distinguishes the stale final list from the confirmed aliases.
        expect(result.stdout).toContain("finalHighestPublished=v1.0.0");
        expect(result.stdout).toContain("latestConfirmed=true");
        expect(result.stdout).not.toContain("blockedByHigherVersion");
        // Only the stale reviewer side is PUT; the exact worker side is left alone.
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("jumi-reviewer/manifests/latest"))).toBe(
          true
        );
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("jumi-worker/manifests/latest"))).toBe(
          false
        );
        expect(state.manifests.get(`${repoOf(reviewerImage)}@latest`)?.body).toBe(reviewerBody);
        expect(state.manifests.get(`${repoOf(workerImage)}@latest`)?.body).toBe(workerBody);
        expect(state.releases.has("v1.0.1")).toBe(true);
      }
    );
  });

  test("empty final list still confirms both latest aliases and logs none", async () => {
    await withServerRepo(
      (state) => {
        seedExactVersion(state, "v1.0.1");
        seedManifest(state, reviewerImage, "latest", otherBody);
        seedManifest(state, workerImage, "latest", thirdBody);
        state.releases.set("v1.0.0", { tag_name: "v1.0.0", draft: false });
        state.releaseListScript = [[rel("v1.0.0")], [rel("v1.0.0")], []];
      },
      async ({ state, base, dir, target }) => {
        state.calls.length = 0;
        const result = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          publishArgs(target, "v1.0.1", [...exactAdmission, ...runFlags]),
          { cwd: dir, base }
        );
        expect(result.code).toBe(0);
        expect(result.stdout).toContain("finalHighestPublished=none");
        expect(result.stdout).toContain("latestConfirmed=true");
        expect(state.calls.filter((c) => c.method === "PUT" && c.url.includes("/manifests/latest")).length).toBe(2);
        expect(state.manifests.get(`${repoOf(reviewerImage)}@latest`)?.body).toBe(reviewerBody);
        expect(state.manifests.get(`${repoOf(workerImage)}@latest`)?.body).toBe(workerBody);
      }
    );
  });

  test("higher version in either list vetoes latest even when the other list omits it", async () => {
    const finals: Array<{
      name: string;
      firstList: Array<{ tag_name: string; draft: boolean }>;
      finalList: Array<{ tag_name: string; draft: boolean }>;
      finalHighest: string;
      makeLatest: string;
    }> = [
      {
        name: "higher in the first list, stale final list",
        firstList: [rel("v1.0.0"), rel("v1.0.2")],
        finalList: [rel("v1.0.0")],
        finalHighest: "v1.0.0",
        makeLatest: "false",
      },
      {
        name: "higher in the first list, final list containing the verified version",
        firstList: [rel("v1.0.0"), rel("v1.0.2")],
        finalList: [rel("v1.0.0"), rel("v1.0.1")],
        finalHighest: "v1.0.1",
        makeLatest: "false",
      },
      {
        name: "higher only in the final list",
        firstList: [rel("v1.0.0")],
        finalList: [rel("v1.0.0"), rel("v1.0.2")],
        finalHighest: "v1.0.2",
        makeLatest: "true",
      },
    ];
    for (const { name, firstList, finalList, finalHighest, makeLatest } of finals) {
      await withServerRepo(
        (state) => {
          seedExactVersion(state, "v1.0.1");
          seedManifest(state, reviewerImage, "latest", otherBody);
          seedManifest(state, workerImage, "latest", thirdBody);
          state.releases.set("v1.0.0", { tag_name: "v1.0.0", draft: false });
          state.releaseListScript = [firstList, firstList, finalList];
        },
        async ({ state, base, dir, target }) => {
          state.calls.length = 0;
          const result = await runCli(
            join(repoRoot, "scripts/opencode/src/release.ts"),
            publishArgs(target, "v1.0.1", [...exactAdmission, ...runFlags]),
            { cwd: dir, base }
          );
          expect(result.code, name).toBe(0);
          expect(result.stdout, name).toContain("Published v1.0.1");
          expect(result.stdout, name).toContain(`finalHighestPublished=${finalHighest}`);
          expect(result.stdout, name).toContain("latestConfirmed=false");
          expect(result.stdout, name).toContain("blockedByHigherVersion=v1.0.2");
          expect(
            state.calls.some((c) => c.method === "PUT" && c.url.includes("/manifests/latest")),
            name
          ).toBe(false);
          expect(state.manifests.get(`${repoOf(reviewerImage)}@latest`)?.body, name).toBe(otherBody);
          expect(state.manifests.get(`${repoOf(workerImage)}@latest`)?.body, name).toBe(thirdBody);
          // The older Release still completes, and GitHub's own latest stays on the higher version.
          expect(state.releases.has("v1.0.1"), name).toBe(true);
          expect(state.releases.get("v1.0.1")?.make_latest, name).toBe(makeLatest);
        }
      );
    }
  });

  test("uncertain latest read in the promotion case stops before any alias PUT", async () => {
    await withServerRepo(
      (state) => {
        seedExactVersion(state, "v1.0.1");
        seedManifest(state, reviewerImage, "latest", reviewerBody);
        state.manifests.set(`${repoOf(workerImage)}@latest`, { body: "slow down", status: 429 });
        state.releases.set("v1.0.0", { tag_name: "v1.0.0", draft: false });
        state.releaseListScript = [[rel("v1.0.0")], [rel("v1.0.0")], [rel("v1.0.0")]];
      },
      async ({ state, base, dir, target }) => {
        state.calls.length = 0;
        const result = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          publishArgs(target, "v1.0.1", [...exactAdmission, ...runFlags]),
          { cwd: dir, base }
        );
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain("latest move for worker");
        expect(result.stderr).toContain("unknown");
        // The exact reviewer side was left untouched and the uncertain worker side was never PUT.
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("/manifests/latest"))).toBe(false);
        // The verified Release receipt is preserved for ordinary reconciliation.
        expect(state.releases.has("v1.0.1")).toBe(true);
      }
    );
  });

  test("failed final publication list stops before either alias write and preserves the Release", async () => {
    await withServerRepo(
      (state) => {
        seedExactVersion(state, "v1.0.1");
        seedManifest(state, reviewerImage, "latest", otherBody);
        seedManifest(state, workerImage, "latest", thirdBody);
        state.releases.set("v1.0.0", { tag_name: "v1.0.0", draft: false });
        // Allocation and first publication lists succeed; the final list answers HTML.
        state.releaseListHtmlAfterOkCalls = { okCalls: 2, body: "<html>502 unavailable</html>" };
      },
      async ({ state, base, dir, target }) => {
        state.calls.length = 0;
        const result = await runCli(
          join(repoRoot, "scripts/opencode/src/release.ts"),
          publishArgs(target, "v1.0.1", [...exactAdmission, ...runFlags]),
          { cwd: dir, base }
        );
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain("GitHub release list returned invalid JSON");
        expect(result.stderr).not.toContain("<html>");
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("/manifests/latest"))).toBe(false);
        expect(state.manifests.get(`${repoOf(reviewerImage)}@latest`)?.body).toBe(otherBody);
        expect(state.releases.has("v1.0.1")).toBe(true);
      }
    );
  });

  test("reconcile: a higher published Release at selection vetoes the older reservation's latest writes", async () => {
    await withServerRepo(
      (state) => {
        seedSources(state);
        seedExactVersion(state, "v1.0.1");
        seedExactVersion(state, "v1.0.2");
      },
      async ({ state, base, dir, target }) => {
        seedReservation(state, { version: "v1.0.1", sha: target });
        // The higher release carries its own tested digests, distinct from
        // the older reservation's, so `latest` sitting on the higher
        // digests is not already exact for the older finish: without the
        // selection veto its step 6 would PUT `latest` back to the older
        // (v1.0.1) digests and demote it.
        seedReservation(state, {
          version: "v1.0.2",
          sha: target,
          runId: "43",
          reviewerDigest: otherDigest,
          workerDigest: thirdDigest,
        });
        seedManifest(state, reviewerImage, otherDigest, otherBody);
        seedManifest(state, workerImage, thirdDigest, thirdBody);
        seedManifest(state, reviewerImage, "v1.0.2", otherBody);
        seedManifest(state, workerImage, "v1.0.2", thirdBody);
        state.releases.set("v1.0.2", {
          tag_name: "v1.0.2",
          draft: false,
          body: `- reviewer: \`${reviewerImage}@${otherDigest}\`\n- worker: \`${workerImage}@${thirdDigest}\`\n`,
        });
        // The higher release's aliases are exact at its own digests, so it
        // is complete and not a candidate.
        seedManifest(state, reviewerImage, "latest", otherBody);
        seedManifest(state, workerImage, "latest", thirdBody);
        // Selection list shows v1.0.2; both publication lists in the older finish end below v1.0.1.
        state.releaseListScript = [[rel("v1.0.2")], [rel("v1.0.0")], [rel("v1.0.0")]];
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(result.code).toBe(0);
        const outcome = JSON.parse(result.stdout) as { kind: string; resumed: Array<{ version: string }> };
        expect(outcome.kind).toBe("clear");
        expect(outcome.resumed.map((entry) => entry.version)).toEqual(["v1.0.1"]);
        // The older Release completes, with no alias PUTs in this invocation:
        // `latest` stays on the higher release's digests, never demoted to
        // the older reservation's.
        expect(state.releases.has("v1.0.1")).toBe(true);
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("/manifests/latest"))).toBe(false);
        expect(state.manifests.get(`${repoOf(reviewerImage)}@latest`)?.body).toBe(otherBody);
        expect(state.manifests.get(`${repoOf(workerImage)}@latest`)?.body).toBe(thirdBody);
      }
    );
  });

  test("two reservations without Releases finish in ascending order; latest ends on the highest", async () => {
    await withServerRepo(
      (state) => seedSources(state),
      async ({ state, base, dir, target }) => {
        seedManifest(state, reviewerImage, thirdDigest, thirdBody);
        seedManifest(state, workerImage, otherDigest, otherBody);
        seedReservation(state, { version: "v1.0.1", sha: target });
        seedReservation(state, {
          version: "v1.0.2",
          sha: target,
          runId: "43",
          reviewerDigest: thirdDigest,
          workerDigest: otherDigest,
        });
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(result.code).toBe(0);
        const outcome = JSON.parse(result.stdout) as { kind: string; resumed: Array<{ version: string; sha: string }> };
        expect(outcome.kind).toBe("clear");
        expect(outcome.resumed.map((entry) => entry.version)).toEqual(["v1.0.1", "v1.0.2"]);
        expect([...state.releases.keys()]).toEqual(["v1.0.1", "v1.0.2"]);
        const v101Release = callIndex(state, (c) => c.method === "POST" && c.url.endsWith("/releases"));
        const v102Refs = state.calls.findIndex(
          (c, i) => i > v101Release && c.method === "PUT" && c.url.includes("jumi-reviewer/manifests/v1.0.2")
        );
        expect(v102Refs).toBeGreaterThan(v101Release);
        expect(state.manifests.get(`${repoOf(reviewerImage)}@latest`)?.body).toBe(thirdBody);
        expect(state.manifests.get(`${repoOf(workerImage)}@latest`)?.body).toBe(otherBody);
      }
    );
  });

  test("unproven reservations hold with nothing written: run, verdict, and outcome legs", async () => {
    type SeedOpts = Omit<Parameters<typeof seedReservation>[1], "version" | "sha">;
    const cases: Array<{ name: string; opts: SeedOpts }> = [
      { name: "run from another workflow", opts: { runPath: ".github/workflows/other.yml" } },
      { name: "run from another branch", opts: { runBranch: "feature-x" } },
      { name: "run from a hostile branch name", opts: { runBranch: "feat/<b>#evil@x" } },
      { name: "non-numeric tuple run id", opts: { runId: "42<evil>" } },
      { name: "run from another repo", opts: { runRepo: "fork/jumi" } },
      { name: "missing verdict record", opts: { verdict: "missing" } },
      { name: "mismatched verdict record", opts: { verdict: "mismatch" } },
      { name: "failing verdict outcome", opts: { verdict: "fail" } },
      { name: "verdict stored by another attempt", opts: { artifactAttempt: "2" } },
    ];
    for (const testCase of cases) {
      await withServerRepo(
        (state) => seedSources(state),
        async ({ state, base, dir, target }) => {
          seedReservation(state, { version: "v1.0.1", sha: target, ...testCase.opts });
          state.calls.length = 0;
          const result = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
            cwd: dir,
            base,
          });
          expect(result.code, testCase.name).toBe(0);
          const outcome = JSON.parse(result.stdout) as { kind: string; heldVersion: string; detail: string };
          expect(outcome.kind, testCase.name).toBe("hold");
          expect(outcome.heldVersion, testCase.name).toBe("v1.0.1");
          expect(outcome.detail, testCase.name).toContain("unproven");
          // Hostile branch/run text from the tag or the run record
          // never reaches the rolling-issue hold report verbatim.
          expect(outcome.detail, testCase.name).not.toContain("<");
          expect(outcome.detail, testCase.name).not.toContain("@evil");
          expect(outcome.detail, testCase.name).not.toContain("#evil");
          expect(writes(state), testCase.name).toEqual([]);
          expect(state.releases.size, testCase.name).toBe(0);
        }
      );
    }
  });

  test("override reservation resumes with its skip notes; a denied override actor holds", async () => {
    await withServerRepo(
      (state) => seedSources(state),
      async ({ state, base, dir, target }) => {
        seedReservation(state, {
          version: "v1.0.1",
          sha: target,
          overrideActor: "kirmanak",
          overrideReason: "hotfix needed",
        });
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(result.code).toBe(0);
        const outcome = JSON.parse(result.stdout) as {
          kind: string;
          resumed: Array<{
            version: string;
            sha: string;
            override?: { actor: string; reason: string; runId: string; attempt: string };
          }>;
        };
        expect(outcome.kind).toBe("clear");
        expect(outcome.resumed).toEqual([
          {
            version: "v1.0.1",
            sha: target,
            override: { actor: "kirmanak", reason: "hotfix needed", runId: "42", attempt: "1" },
          },
        ]);
        expect(state.releases.get("v1.0.1")?.body?.startsWith("Evals skipped by @kirmanak: hotfix needed")).toBe(true);
      }
    );

    await withServerRepo(
      (state) => seedSources(state),
      async ({ state, base, dir, target }) => {
        seedReservation(state, {
          version: "v1.0.1",
          sha: target,
          overrideActor: "mallory",
          overrideReason: "hotfix needed",
        });
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        const outcome = JSON.parse(result.stdout) as { kind: string; detail: string };
        expect(outcome.kind).toBe("hold");
        expect(outcome.detail).toContain("today's override rule");
        expect(writes(state)).toEqual([]);
      }
    );
  });

  test("a proven reservation whose GHCR ref now conflicts stays held with no Release or latest move", async () => {
    await withServerRepo(
      (state) => seedSources(state),
      async ({ state, base, dir, target }) => {
        seedReservation(state, { version: "v1.0.1", sha: target });
        seedManifest(state, workerImage, "v1.0.1", otherBody);
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(result.code).toBe(0);
        const outcome = JSON.parse(result.stdout) as { kind: string; detail: string };
        expect(outcome.kind).toBe("hold");
        expect(outcome.detail).toContain("finish stopped (conflict)");
        expect(outcome.detail).toContain(otherDigest);
        expect(state.releases.size).toBe(0);
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("/manifests/latest"))).toBe(false);
        expect(state.manifests.get(`${repoOf(workerImage)}@v1.0.1`)?.body).toBe(otherBody);
      }
    );
  });

  test("stale latest with all Releases present (legacy tag): repaired to the highest version only", async () => {
    await withServerRepo(
      (state) => seedExactVersion(state, "v1.0.1"),
      async ({ state, base, dir, target }) => {
        void target;
        state.releases.set("v1.0.1", { tag_name: "v1.0.1", draft: false });
        state.refs.set("v1.0.1", { sha: OTHER_SHA, type: "commit" });
        seedManifest(state, reviewerImage, "latest", otherBody);
        seedManifest(state, workerImage, "latest", workerBody);
        state.calls.length = 0;
        const result = await runCli(join(repoRoot, "scripts/opencode/src/nightly_release.ts"), partialArgs(), {
          cwd: dir,
          base,
        });
        expect(result.code).toBe(0);
        const outcome = JSON.parse(result.stdout) as {
          kind: string;
          resumed: Array<{ version: string; sha: string; latestRepair?: boolean }>;
        };
        expect(outcome.kind).toBe("clear");
        expect(outcome.resumed).toEqual([{ version: "v1.0.1", sha: OTHER_SHA, latestRepair: true }]);
        expect(state.calls.some((c) => c.method === "PUT" && c.url.includes("jumi-worker/manifests/latest"))).toBe(
          false
        );
        expect(state.manifests.get(`${repoOf(reviewerImage)}@latest`)?.body).toBe(reviewerBody);
        expect(writes(state).some((c) => c.method === "POST")).toBe(false);
      }
    );
  });
});
