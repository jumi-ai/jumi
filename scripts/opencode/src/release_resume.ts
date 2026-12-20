/**
 * Start-of-night reconciliation of half-finished releases: finish each
 * proven reservation from its first missing step, oldest semver first,
 * and repair a stale `latest` — or hold the whole night, writing
 * nothing further, at the first reservation that cannot be proven or
 * whose finish conflicts/fails.
 *
 * Provenance (all three, fail closed): the tuple's run attempt belongs
 * to this repository's nightly workflow on the default branch; the
 * verdict artifact stored by that attempt exists and matches the tag
 * tuple exactly; the outcome is a pass or an override allowed by
 * today's rule. Tags reserved before verdict records existed carry no
 * artifact and are therefore held, never finished. A published legacy
 * release (no tuple) cannot be resumed, but its stale `latest` is
 * repaired from its own version refs: that creates no release, it only
 * re-points `latest` at the highest published version's bytes.
 */

import { finishReservedReleaseInOrder, type GateReleaseSide, releaseBodyWithImages } from "./gate_release_order.ts";
import { getGhcrManifestState } from "./ghcr_manifest.ts";
import { putGhcrManifestFromDigest } from "./ghcr_write.ts";
import {
  fetchDefaultBranch,
  fetchNightlyVerdict,
  fetchWorkflowRunAttempt,
  type NightlyRunAttemptInfo,
  type NightlyVerdictFetch,
  runProvenanceFailure,
  verdictProvenanceFailure,
} from "./nightly_verdict.ts";
import { candidateDetail, enumerateRemoteReleaseCandidates, type ReleaseEnumeration } from "./partial_release.ts";
import type { AllocationSide } from "./release_allocation_check.ts";
import type { ReleaseTagTuple } from "./release_receipt.ts";
import { compareVersions } from "./semver.ts";

interface ResumedRelease {
  version: string;
  sha: string;
  override?: { actor: string; reason: string; runId: string; attempt: string };
  /** True when this entry is only the legacy stale-`latest` repair for an already-published release. */
  latestRepair?: boolean;
}

export type ReconcileOutcome =
  | { kind: "clear"; resumed: ResumedRelease[]; detail: string }
  | { kind: "hold"; resumed: ResumedRelease[]; heldVersion: string; heldSha: string; detail: string }
  | { kind: "unknown"; resumed: ResumedRelease[]; detail: string };

type FinishOutcome = { kind: "finished" } | { kind: "conflict"; detail: string } | { kind: "failed"; detail: string };

type LegacyLatestRepairOutcome =
  { kind: "clear"; movedSides: string[] } | { kind: "hold"; detail: string } | { kind: "unknown"; detail: string };

export interface ReconcileDeps {
  enumerate: () => Promise<ReleaseEnumeration>;
  defaultBranch: () => Promise<{ kind: "ok"; branch: string } | { kind: "unknown"; detail: string }>;
  runAttempt: (
    tuple: ReleaseTagTuple
  ) => Promise<{ kind: "ok"; run: NightlyRunAttemptInfo } | { kind: "unknown"; detail: string }>;
  verdict: (tuple: ReleaseTagTuple) => Promise<NightlyVerdictFetch>;
  repoFullName: string;
  overrideAllowlistRaw?: string | null;
  finish: (tuple: ReleaseTagTuple) => Promise<FinishOutcome>;
  repairLegacyLatest: (version: string) => Promise<LegacyLatestRepairOutcome>;
}

function flat(text: string): string {
  return text.replace(/[\r\n]+/g, " ").trim();
}

/**
 * Fixed-wording producer shapes on the finish path (GitHub status +
 * byte-length lines, invalid-JSON lines, and the tag/Release/GHCR
 * conflict and readback templates whose substitutions are validated
 * digests, versions and side names). A detail matching none of these
 * is unstructured remote/error text and never reaches the issue.
 */
const STRUCTURED_FINISH_DETAIL =
  /(?:→|->)\s*\d{3}\s*\(\d+ bytes\)|returned invalid JSON|tag reserve conflict:|step 3 conflict on (?:reviewer|worker) |does not record (?:reviewer|worker) image |names tag .* instead; refusing|a draft Release occupies |GitHub release list (?:is not an array|entry is malformed|exceeds the searched pages)|is missing (?:object sha|peeled commit)|did not return a tag object sha|publication readback (?:failed|mismatch):|GHCR version ref create for (?:reviewer|worker) |latest move for (?:reviewer|worker) |latest readback failed:|no release plan for resumed tag |GitHub API 403 |manifest (?:GET|PUT) |source manifest |GHCR token exchange |returned non-JSON|returned no token|missing GHCR (?:pull )?credential|missing manifest ref|expected digest is not sha256:<64 hex>|direct manifest digest sha256:|index (?:linux\/amd64 child|identifies no|child evidence|with no child|body served)|image manifest body served|ambiguous index:|header\/body disagreement|has no valid Docker-Content-Digest header|body is not (?:manifest JSON|a schemaVersion 2 manifest object)|body is neither an index nor an image manifest|content-type is not|is not an (?:index|image manifest) media type|MANIFEST_UNKNOWN/;

/**
 * Characters no fixed producer template emits: markup, quotes, shell
 * and markdown metacharacters a remote body could smuggle into the
 * rolling issue. `@` is legitimate only in `image@sha256:<digest>`;
 * `>` only as part of an ASCII `->` status arrow.
 */
function hasRemoteTextMarkers(text: string): boolean {
  const withoutArrows = text.replace(/->/g, "");
  if (/[<"'`#*|[\]{}]$\\/.test(withoutArrows)) return true;
  if (withoutArrows.replace(/@sha256:[0-9a-f]{64}/g, "").includes("@")) return true;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Hold detail for a stopped finish: only structured diagnostics may
 * reach the rolling issue. A remote body riding an error message
 * after an HTTP status (`→ 502: <body>`) collapses to status + byte
 * count (its prefix survives only marker-free); a SyntaxError from
 * a bare JSON.parse, whose message quotes the input, collapses to
 * a fixed invalid-JSON wording; anything else that is not a
 * recognised fixed-wording shape, or carries remote-text markers,
 * collapses to a byte count. The raw text stays on stderr in the
 * run log (see the `finish` catch below).
 */
function sanitizedFinishDetail(detail: string): string {
  const flattened = flat(detail);
  const byteLength = new TextEncoder().encode(flattened).byteLength;
  const httpBody = /^(.*?)(?:→|->)\s*(\d{3})\s*:\s*(.*)$/.exec(flattened);
  if (httpBody) {
    const droppedBytes = new TextEncoder().encode(httpBody[3] ?? "").byteLength;
    const prefix = httpBody[1] ?? "";
    // The prefix survives only as recognised producer wording: a
    // marker-free but unstructured prefix collapses with its body.
    const recognisedPrefix =
      /GitHub API|publication|GHCR|latest|tag reserve|manifest|source manifest|release list/.test(prefix);
    return !prefix.trim() || !recognisedPrefix || hasRemoteTextMarkers(prefix)
      ? `remote request → ${httpBody[2]} (${droppedBytes} bytes)`
      : `${prefix}→ ${httpBody[2]} (${droppedBytes} bytes)`;
  }
  if (
    /SyntaxError:|JSON Parse error|Unexpected token|Unrecognized token|Unexpected end of JSON input|is not valid JSON/.test(
      flattened
    )
  ) {
    return `returned invalid JSON (${byteLength} bytes)`;
  }
  if (hasRemoteTextMarkers(flattened) || !STRUCTURED_FINISH_DETAIL.test(flattened)) {
    return `unstructured detail (${byteLength} bytes; full detail in run log)`;
  }
  return flattened;
}

function resumedEntry(tuple: ReleaseTagTuple): ResumedRelease {
  return {
    version: tuple.version,
    sha: tuple.sha,
    ...(tuple.overrideActor && tuple.overrideReason
      ? {
          override: {
            actor: tuple.overrideActor,
            reason: tuple.overrideReason,
            runId: tuple.runId,
            attempt: tuple.attempt,
          },
        }
      : {}),
  };
}

/**
 * Reconcile every half-finished candidate in ascending order. The first
 * candidate that cannot be proven, conflicts, or fails stops the walk:
 * later candidates and the night's own target never run while an
 * unproven reservation exists. Resumed entries before the stop are
 * real (their releases now exist) and are reported with the hold.
 */
export async function reconcileReleases(deps: ReconcileDeps): Promise<ReconcileOutcome> {
  const enumeration = await deps.enumerate();
  if (enumeration.kind === "unknown") {
    return { kind: "unknown", resumed: [], detail: flat(enumeration.detail) };
  }
  const resumed: ResumedRelease[] = [];
  const hold = (version: string, sha: string, detail: string): ReconcileOutcome => ({
    kind: "hold",
    resumed,
    heldVersion: version,
    heldSha: sha,
    detail: flat(detail),
  });

  for (const candidate of enumeration.candidates) {
    const base = candidateDetail(candidate, enumeration.newestPublishedRelease);
    const tuple = candidate.tuple;
    if (!tuple) {
      return hold(
        candidate.version,
        candidate.sha,
        `${base}; unproven: the tag carries no release tuple, so no verdict can be matched to it`
      );
    }
    if (tuple.version !== candidate.version || tuple.sha.trim().toLowerCase() !== candidate.sha.trim().toLowerCase()) {
      return hold(
        candidate.version,
        candidate.sha,
        `${base}; unproven: the tuple does not match the tag it rides on (tuple version=${tuple.version} sha=${tuple.sha})`
      );
    }
    const branch = await deps.defaultBranch();
    if (branch.kind === "unknown") {
      return hold(candidate.version, candidate.sha, `${base}; provenance unreadable: ${branch.detail}`);
    }
    const run = await deps.runAttempt(tuple);
    if (run.kind === "unknown") {
      return hold(candidate.version, candidate.sha, `${base}; provenance unreadable: ${run.detail}`);
    }
    const runFailure = runProvenanceFailure(tuple, run.run, {
      repoFullName: deps.repoFullName,
      defaultBranch: branch.branch,
    });
    if (runFailure) {
      return hold(candidate.version, candidate.sha, `${base}; unproven: ${runFailure}`);
    }
    const verdict = await deps.verdict(tuple);
    if (verdict.kind === "unknown") {
      return hold(candidate.version, candidate.sha, `${base}; provenance unreadable: ${verdict.detail}`);
    }
    const verdictFailure = verdictProvenanceFailure(tuple, verdict.kind === "ok" ? verdict.record : null, {
      overrideAllowlistRaw: deps.overrideAllowlistRaw,
    });
    if (verdictFailure) {
      const extra = verdict.kind === "missing" ? ` (${verdict.detail})` : "";
      return hold(candidate.version, candidate.sha, `${base}; unproven: ${verdictFailure}${extra}`);
    }
    const finished = await deps.finish(tuple);
    if (finished.kind !== "finished") {
      return hold(
        candidate.version,
        candidate.sha,
        `${base}; finish stopped (${finished.kind}): ${sanitizedFinishDetail(finished.detail)}`
      );
    }
    resumed.push(resumedEntry(tuple));
  }

  // Stale-`latest` repair for a legacy highest published release: only
  // when no resumed release superseded it (a superseding finish already
  // re-pointed `latest` at itself in its own step 6).
  const highest = enumeration.highestPublished;
  if (highest && highest.tuple === null) {
    const superseded = resumed.some((entry) => compareVersions(entry.version, highest.version) > 0);
    if (!superseded) {
      const repair = await deps.repairLegacyLatest(highest.version);
      if (repair.kind === "unknown") {
        return { kind: "unknown", resumed, detail: flat(repair.detail) };
      }
      if (repair.kind === "hold") {
        return hold(
          highest.version,
          highest.sha,
          `stale latest for highest published release ${highest.version}: ${repair.detail}`
        );
      }
      if (repair.movedSides.length > 0) {
        resumed.push({ version: highest.version, sha: highest.sha, latestRepair: true });
      }
    }
  }

  return {
    kind: "clear",
    resumed,
    detail:
      resumed.length > 0 ? `resumed ${resumed.map((entry) => entry.version).join(", ")}` : "no half-finished release",
  };
}

const LEGACY_PROBE_DIGEST = `sha256:${"0".repeat(64)}`;

export interface ReconcileRemoteRequest {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  ghcrBaseUrl?: string;
  ghcrActor?: string;
  githubFetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  ghcrFetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  reviewerImage: string;
  workerImage: string;
  overrideAllowlistRaw?: string | null;
  /** Base notes body (override prefix already applied) for a tuple whose Release must be created. */
  releaseBodyForTuple: (tuple: ReleaseTagTuple) => string | Promise<string>;
}

/** Production deps: remote enumeration, Actions verdict/run reads, the shared step-2..6 finisher, and legacy latest repair over GHCR. */
function remoteReconcileDeps(req: ReconcileRemoteRequest): ReconcileDeps {
  const apiOpts = {
    apiUrl: req.apiUrl,
    token: req.token,
    owner: req.owner,
    repo: req.repo,
    fetchImpl: req.githubFetchImpl,
  };
  const images: Record<AllocationSide, string> = { reviewer: req.reviewerImage, worker: req.workerImage };
  const ghcrOpts = {
    token: req.token,
    actor: req.ghcrActor,
    baseUrl: req.ghcrBaseUrl,
    fetchImpl: req.ghcrFetchImpl,
  };
  // The default branch cannot change mid-reconcile; fetch it once.
  let defaultBranchCache: ReturnType<typeof fetchDefaultBranch> | undefined;
  return {
    repoFullName: `${req.owner}/${req.repo}`,
    overrideAllowlistRaw: req.overrideAllowlistRaw ?? null,
    enumerate: () =>
      enumerateRemoteReleaseCandidates({
        reviewerImage: req.reviewerImage,
        workerImage: req.workerImage,
        apiUrl: req.apiUrl,
        token: req.token,
        owner: req.owner,
        repo: req.repo,
        ghcrBaseUrl: req.ghcrBaseUrl,
        ghcrActor: req.ghcrActor,
        githubFetchImpl: req.githubFetchImpl,
        ghcrFetchImpl: req.ghcrFetchImpl,
      }),
    defaultBranch: () => (defaultBranchCache ??= fetchDefaultBranch(apiOpts)),
    runAttempt: (tuple) => fetchWorkflowRunAttempt({ ...apiOpts, runId: tuple.runId, attempt: tuple.attempt }),
    verdict: (tuple) => fetchNightlyVerdict({ ...apiOpts, runId: tuple.runId, attempt: tuple.attempt }),
    async finish(tuple) {
      const sides: GateReleaseSide[] = [
        { side: "reviewer", image: images.reviewer, digest: tuple.reviewerDigest },
        { side: "worker", image: images.worker, digest: tuple.workerDigest },
      ];
      try {
        const result = await finishReservedReleaseInOrder({
          apiUrl: req.apiUrl,
          token: req.token,
          owner: req.owner,
          repo: req.repo,
          fetchImpl: req.githubFetchImpl,
          ghcr: { token: req.token, actor: req.ghcrActor, baseUrl: req.ghcrBaseUrl, fetchImpl: req.ghcrFetchImpl },
          sha: tuple.sha,
          version: tuple.version,
          tuple,
          sides,
          body: async () => releaseBodyWithImages(await req.releaseBodyForTuple(tuple), sides),
          override: Boolean(tuple.overrideActor && tuple.overrideReason),
        });
        if (result.outcome === "conflict" && result.conflict) {
          const conflict = result.conflict;
          return {
            kind: "conflict",
            detail:
              `step 3 conflict on ${conflict.side} ${conflict.image}:${conflict.ref}: expected ` +
              `${conflict.expectedDigest}, actual ${conflict.actualDigests.join(", ") || "(none)"}; ` +
              `tag ${tuple.version} stays reserved, no Release or latest move follows`,
          };
        }
        return { kind: "finished" };
      } catch (error) {
        const raw = flat(error instanceof Error ? error.message : String(error));
        // Raw error text (which may embed a remote body) stays in the
        // run log on stderr only; the hold detail is sanitized above.
        process.stderr.write(`reconcile finish failed: ${raw}\n`);
        return { kind: "failed", detail: raw };
      }
    },
    async repairLegacyLatest(version) {
      const movedSides: string[] = [];
      for (const side of ["reviewer", "worker"] as const) {
        const image = images[side];
        const probe = await getGhcrManifestState({
          ...ghcrOpts,
          image,
          ref: version,
          expectedDigest: LEGACY_PROBE_DIGEST,
        });
        if (probe.kind === "unknown") {
          return { kind: "hold", detail: `${side} version manifest evidence is uncertain: ${probe.detail}` };
        }
        if (probe.kind === "absent") {
          return { kind: "hold", detail: `${side} image has no ${version} version ref to repair latest from` };
        }
        const digest =
          probe.kind === "exact" ? probe.digest : probe.digests.length === 1 ? probe.digests[0] : undefined;
        if (!digest) {
          return { kind: "hold", detail: `${side} ${version} version ref does not identify one linux/amd64 digest` };
        }
        const latest = await getGhcrManifestState({ ...ghcrOpts, image, ref: "latest", expectedDigest: digest });
        if (latest.kind === "unknown") {
          return { kind: "hold", detail: `${side} latest manifest evidence is uncertain: ${latest.detail}` };
        }
        if (latest.kind === "exact") continue;
        const put = await putGhcrManifestFromDigest({ ...ghcrOpts, image, ref: "latest", expectedDigest: digest });
        if (put.kind === "unknown") {
          return { kind: "hold", detail: `${side} latest repair PUT is unknown: ${put.detail}` };
        }
        const readback = await getGhcrManifestState({ ...ghcrOpts, image, ref: "latest", expectedDigest: digest });
        if (readback.kind !== "exact") {
          return {
            kind: "hold",
            detail: `${side} latest repair readback is ${readback.kind}, expected exact ${digest}`,
          };
        }
        movedSides.push(side);
      }
      return { kind: "clear", movedSides };
    },
  };
}

/** Production reconcile in one call. */
export async function reconcileRemoteReleases(req: ReconcileRemoteRequest): Promise<ReconcileOutcome> {
  return reconcileReleases(remoteReconcileDeps(req));
}
