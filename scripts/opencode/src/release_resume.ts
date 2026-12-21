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
  hasNumericRunAttempt,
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
 * Detail categories a producer may emit, anchored at the start of
 * the (possibly composed) detail. Producers own their templates and
 * validate every echoed field at the source (safe SHA/version/digest/
 * branch/repo echoes), so this list names only each template family's
 * opening words - never the full wording, which would have to be
 * re-encoded here and drift the moment a producer changes a phrase
 * (a lowered detail then collapsed to a byte count). A new wording
 * under an existing opening (e.g. a new publication readback clause,
 * or a new GHCR manifest detail) passes without an edit here.
 * Markup-bearing text is rejected separately by
 * hasRemoteTextMarkers; text under no category is unstructured
 * remote/error text and never reaches the issue. Composed hold
 * details start with the candidate summary (tag ... on ...), so the
 * anchor holds for the whole composition.
 */
const DETAIL_CATEGORY = new RegExp(
  [
    // Resume compositions and sanitizer-emitted fixed outputs.
    "tag (?:v\\d+\\.\\d+\\.\\d+|\\(invalid\\)) on ",
    "(?:unproven|provenance unreadable|finish stopped \\((?:conflict|failed)\\))(?:: | \\()",
    "stale latest for highest published release v\\d+\\.\\d+\\.\\d+:",
    "resumed v\\d+",
    "no half-finished release",
    "the (?:tag carries no release tuple|tuple does not match the tag)",
    "tuple (?:none|version=)",
    "newest published Release ",
    "missing steps:",
    "post-reservation conflict on (?:reviewer|worker) ",
    "unstructured detail \\(\\d+ bytes",
    "remote request (?:\u2192|->) \\d{3}",
    "returned invalid JSON",
    // Provenance and verdict producers.
    "workflow run record is ",
    "run \\d+ attempt \\d+ (?:belongs to workflow|ran on branch|ran from repository)",
    "tag tuple run/attempt is not a workflow run id \\+ attempt",
    "no verdict (?:record for run|artifact)",
    "verdict (?:record for run|outcome is|artifact)",
    "multiple verdict artifacts named ",
    "override verdict does not satisfy today's override rule",
    // GitHub reads, tag reserve, Release receipt, publication readbacks.
    "GitHub (?:API|ref tags/|Release |release list|tags list|tag |run |artifact |repo GET)",
    "publication readback (?:failed|mismatch):",
    "tag reserve conflict:",
    "no release plan for resumed tag ",
    "a draft Release occupies ",
    "existing Release for ",
    "Release (?:for |v\\d)",
    "release enumeration (?:failed|returned invalid JSON)",
    // GHCR producers, gate step wrappers, and the legacy latest repair.
    "GHCR (?:version ref create for|token exchange)",
    "latest (?:move|readback) failed:",
    "latest move for (?:reviewer|worker) ",
    "step 3 conflict on (?:reviewer|worker) ",
    "manifest (?:GET|PUT|header/)",
    "source manifest ",
    "authenticated manifest GET ",
    "missing (?:GHCR|manifest ref)",
    "expected digest is not sha256:<64 hex>",
    "invalid GHCR image reference",
    "(?:index|image) (?:mediaType|body served|with no|child evidence|identifies no|linux/amd64 child|manifest body)",
    "ambiguous index:",
    "direct manifest digest ",
    "(?:reviewer|worker) (?:v\\d+\\.\\d+\\.\\d+ )?(?:version|latest|image) ",
  ]
    .map((part) => "^(?:" + part + ")")
    .join("|")
);

/** True when the detail opens with a recognised producer category. */
function isProducerDetail(text: string): boolean {
  return DETAIL_CATEGORY.test(text);
}

/**
 * Characters no fixed producer template emits: markup, quotes, shell
 * and markdown metacharacters a remote body could smuggle into the
 * rolling issue. `@` is legitimate only in `image@sha256:<digest>`;
 * `>` only as part of an ASCII `->` status arrow.
 */
function hasRemoteTextMarkers(text: string): boolean {
  const withoutArrows = text.replace(/->/g, "");
  // The one fixed producer phrase carrying an apostrophe.
  const withoutFixedPhrases = withoutArrows.replace(/today's override rule/g, "");
  if (/[<"'`#*|[\]{}<>\\]/.test(withoutFixedPhrases)) return true;
  if (withoutArrows.replace(/@sha256:[0-9a-f]{64}/g, "").includes("@")) return true;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Sanitizer for every reconcile detail component and for the
 * composed hold detail (not only the finish detail): only
 * marker-free diagnostics opening with a recognised producer
 * category (see DETAIL_CATEGORY) may reach the rolling issue.
 * A remote body riding an error message after an HTTP status
 * (`→ 502: <body>`) collapses to status + byte count (its prefix
 * survives only marker-free); a SyntaxError from a bare
 * JSON.parse, whose message quotes the input, collapses to a fixed
 * invalid-JSON wording; anything else that is not a recognised
 * fixed-wording shape, or carries remote-text markers, collapses
 * to a byte count. The raw text stays on stderr in the run log
 * (see the `finish` catch below).
 */
function sanitizedDetail(detail: string): string {
  const flattened = flat(detail);
  const byteLength = new TextEncoder().encode(flattened).byteLength;
  const httpBody = /^(.*?)(?:→|->)\s*(\d{3})\s*:\s*(.*)$/.exec(flattened);
  if (httpBody) {
    const droppedBytes = new TextEncoder().encode(httpBody[3] ?? "").byteLength;
    const prefix = httpBody[1] ?? "";
    // The prefix survives only as recognised producer wording: a
    // marker-free but uncategorised prefix collapses with its body.
    const recognisedPrefix = DETAIL_CATEGORY.test(prefix);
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
  if (hasRemoteTextMarkers(flattened) || !isProducerDetail(flattened)) {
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
    return { kind: "unknown", resumed: [], detail: sanitizedDetail(enumeration.detail) };
  }
  const resumed: ResumedRelease[] = [];
  const hold = (version: string, sha: string, detail: string): ReconcileOutcome => ({
    kind: "hold",
    resumed,
    heldVersion: version,
    heldSha: sha,
    // Final backstop: every component was sanitized at its compose
    // site below, and the composed detail passes the same collapse.
    detail: sanitizedDetail(detail),
  });

  for (const candidate of enumeration.candidates) {
    const base = sanitizedDetail(candidateDetail(candidate, enumeration.newestPublishedRelease));
    const tuple = candidate.tuple;
    if (!tuple) {
      return hold(
        candidate.version,
        candidate.sha,
        `${base}; unproven: the tag carries no release tuple, so no verdict can be matched to it`
      );
    }
    if (tuple.version !== candidate.version || tuple.sha.trim().toLowerCase() !== candidate.sha.trim().toLowerCase()) {
      return hold(candidate.version, candidate.sha, `${base}; unproven: the tuple does not match the tag it rides on`);
    }
    // Numeric run/attempt gate before any provenance read keyed on
    // them: the raw tuple values are caller-supplied tag text and
    // must neither be fetched with nor echoed into the hold report.
    if (!hasNumericRunAttempt(tuple)) {
      return hold(
        candidate.version,
        candidate.sha,
        `${base}; unproven: tag tuple run/attempt is not a workflow run id + attempt`
      );
    }
    const branch = await deps.defaultBranch();
    if (branch.kind === "unknown") {
      return hold(
        candidate.version,
        candidate.sha,
        `${base}; provenance unreadable: ${sanitizedDetail(branch.detail)}`
      );
    }
    const run = await deps.runAttempt(tuple);
    if (run.kind === "unknown") {
      return hold(candidate.version, candidate.sha, `${base}; provenance unreadable: ${sanitizedDetail(run.detail)}`);
    }
    const runFailure = runProvenanceFailure(tuple, run.run, {
      repoFullName: deps.repoFullName,
      defaultBranch: branch.branch,
    });
    if (runFailure) {
      return hold(candidate.version, candidate.sha, `${base}; unproven: ${sanitizedDetail(runFailure)}`);
    }
    const verdict = await deps.verdict(tuple);
    if (verdict.kind === "unknown") {
      return hold(
        candidate.version,
        candidate.sha,
        `${base}; provenance unreadable: ${sanitizedDetail(verdict.detail)}`
      );
    }
    const verdictFailure = verdictProvenanceFailure(tuple, verdict.kind === "ok" ? verdict.record : null, {
      overrideAllowlistRaw: deps.overrideAllowlistRaw,
    });
    if (verdictFailure) {
      const extra = verdict.kind === "missing" ? ` (${sanitizedDetail(verdict.detail)})` : "";
      return hold(candidate.version, candidate.sha, `${base}; unproven: ${sanitizedDetail(verdictFailure)}${extra}`);
    }
    const finished = await deps.finish(tuple);
    if (finished.kind !== "finished") {
      return hold(
        candidate.version,
        candidate.sha,
        `${base}; finish stopped (${finished.kind}): ${sanitizedDetail(finished.detail)}`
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
        return { kind: "unknown", resumed, detail: sanitizedDetail(repair.detail) };
      }
      if (repair.kind === "hold") {
        return hold(
          highest.version,
          highest.sha,
          `stale latest for highest published release ${highest.version}: ${sanitizedDetail(repair.detail)}`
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
    detail: sanitizedDetail(
      resumed.length > 0 ? `resumed ${resumed.map((entry) => entry.version).join(", ")}` : "no half-finished release"
    ),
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
          return { kind: "hold", detail: `${side} version ref ${version} does not identify one linux/amd64 digest` };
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
