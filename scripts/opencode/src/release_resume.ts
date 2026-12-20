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
 * Anchored whole-clause shapes for every reconcile detail component
 * (candidate summaries, provenance and verdict failures, GitHub
 * status + byte-length lines, invalid-JSON lines, and the
 * tag/Release/GHCR conflict and readback templates). Every clause of
 * a detail — clauses are the `; `-separated segments, optionally
 * carrying one composition label (`unproven:`, `provenance
 * unreadable:`, `finish stopped (…):`, the stale-latest label) —
 * must match one shape in full, with every substitution restricted
 * to the validated token alphabet a real producer emits (semver
 * tags, 40-hex SHAs, sha256 digests, side names, safe path/branch/
 * repo echoes, numeric run ids, image refs). Merely containing a
 * known phrase is not enough: remote text riding after a recognised
 * prefix (`publication readback mismatch: tag v1 resolves to <words
 * the template never emits>`) fails the anchor and collapses, in
 * the run log only. A detail matching no shape in full is
 * unstructured remote/error text and never reaches the issue.
 */
const D_VERSION = String.raw`v\d+\.\d+\.\d+`;
const D_TOKEN = String.raw`[A-Za-z0-9._-]+`;
const D_PATH = String.raw`/[A-Za-z0-9._/?=&%()-]+`;
const D_SHA = String.raw`(?:[0-9a-f]{40}|\(invalid\))`;
const D_HEX40 = String.raw`[0-9a-f]{40}`;
const D_DIGEST = String.raw`sha256:[0-9a-f]{64}`;
const D_DIGEST_ECHO = String.raw`(?:${D_DIGEST}|\(invalid\))`;
const D_DIGEST_LIST = String.raw`${D_DIGEST}(?:, ${D_DIGEST})*`;
const D_SIDE = String.raw`(?:reviewer|worker)`;
const D_SIDES = String.raw`${D_SIDE}(?:, ${D_SIDE})?`;
const D_NUM = String.raw`\d+`;
const D_ECHO = String.raw`(?:[A-Za-z0-9._/-]+|\(invalid\)|\(unknown\))`;
const D_NUM_ECHO = String.raw`(?:\d+|\(invalid\))`;
const D_REPO_ECHO = String.raw`(?:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+|\(invalid\)|\(unknown\))`;
const D_REPO = String.raw`[A-Za-z0-9._/-]+`;
const D_REF = String.raw`[A-Za-z0-9._:-]+`;
const D_IMAGE = String.raw`[A-Za-z0-9._/-]+`;
const D_ARROW = String.raw`(?:→|->)`;
const D_STATUS = String.raw`\d{3} \(\d+ bytes\)`;
const D_MT = String.raw`[a-z0-9][a-z0-9.+-]*/[a-z0-9][a-z0-9.+-]*`;
const D_MT_INDEX = String.raw`application/vnd\.(?:oci\.image\.index\.v1|docker\.distribution\.manifest\.list\.v2)\+json`;
const D_MT_IMAGE = String.raw`application/vnd\.(?:oci\.image\.manifest\.v1|docker\.distribution\.manifest\.v2)\+json`;
const D_ARTIFACT = String.raw`jumi-nightly-verdict-\d+-\d+`;

/** HTTP status + byte-length lines, every producer prefix with validated substitutions only. */
const D_STATUS_LINE =
  String.raw`(?:GitHub API (?:GET|POST|PUT|DELETE) ${D_PATH}` +
  String.raw`|GitHub ref tags/${D_TOKEN}|GitHub Release tags/${D_TOKEN}` +
  String.raw`|GitHub release list|GitHub tags list page ${D_NUM}` +
  String.raw`|GitHub run attempt GET ${D_NUM}/${D_NUM}|GitHub run artifacts GET ${D_NUM}` +
  String.raw`|GitHub artifact zip GET ${D_NUM}|GitHub repo GET` +
  String.raw`|manifest GET|manifest GET ${D_REPO}:${D_REF}|manifest PUT ${D_REPO}:${D_REF}` +
  String.raw`|GHCR token exchange for ${D_REPO}` +
  String.raw`|source manifest GET ${D_REPO}@${D_DIGEST}) ${D_ARROW} ${D_STATUS}`;

/** Every GHCR manifest/token detail shape, as one alternation for embedding in wrapper templates. */
const D_GHCR_DETAIL = [
  String.raw`missing GHCR (?:pull )?credential`,
  String.raw`missing manifest ref`,
  String.raw`expected digest is not sha256:<64 hex>`,
  String.raw`invalid GHCR image reference`,
  String.raw`authenticated manifest GET 404 MANIFEST_UNKNOWN`,
  String.raw`manifest GET 404 without an unambiguous MANIFEST_UNKNOWN body \(\d+ bytes\)`,
  String.raw`manifest GET 404 is not a single MANIFEST_UNKNOWN error \(ambiguous miss, \d+ bytes\)`,
  String.raw`manifest GET 200 has no valid Docker-Content-Digest header \(body digest ${D_DIGEST}\)`,
  String.raw`manifest header/body disagreement: Docker-Content-Digest ${D_DIGEST} != sha256 of body bytes ${D_DIGEST}`,
  String.raw`manifest GET 200 content-type is not an image manifest/index media type`,
  String.raw`manifest GET 200 body is not manifest JSON \(\d+ bytes\)`,
  String.raw`manifest GET 200 body is not a schemaVersion 2 manifest object \(\d+ bytes\)`,
  String.raw`index mediaType is not an index media type`,
  String.raw`index body served with non-index content-type ${D_MT_IMAGE}`,
  String.raw`index with no child manifests`,
  String.raw`index child evidence is incomplete \(every child needs a valid digest and platform\.os/architecture\)`,
  String.raw`ambiguous index: multiple distinct linux/amd64 images \(${D_DIGEST_LIST}\)`,
  String.raw`index identifies no linux/amd64 image`,
  String.raw`index linux/amd64 child ${D_DIGEST}(?: != expected ${D_DIGEST})?`,
  String.raw`image mediaType is not an image manifest media type`,
  String.raw`image manifest body served with non-image content-type ${D_MT_INDEX}`,
  String.raw`manifest GET 200 body is neither an index nor an image manifest \(\d+ bytes\)`,
  String.raw`direct manifest digest ${D_DIGEST}(?: != expected ${D_DIGEST})?`,
  String.raw`source manifest bytes do not prove tested digest ${D_DIGEST} \(computed ${D_DIGEST}, header (?:${D_DIGEST}|\(none\)|\(invalid\))\)`,
  String.raw`source manifest content-type (?:${D_MT}|\(none\)|\(invalid\)) is not an image manifest media type`,
  String.raw`GHCR token exchange failed for ${D_REPO}`,
  String.raw`GHCR token exchange for ${D_REPO} returned non-JSON \(\d+ bytes\)`,
  String.raw`GHCR token exchange for ${D_REPO} returned no token`,
  String.raw`manifest GET ${D_REPO}:${D_REF} failed`,
  String.raw`manifest PUT ${D_REPO}:${D_REF} failed`,
  D_STATUS_LINE,
].join("|");

/** One missing-step item from a candidate summary (bare, or after the `missing steps:` prefix). */
const D_MISSING_ITEM =
  String.raw`(?:2 reserve tag \(tag ${D_TOKEN} peels to ${D_HEX40}, tuple carries version=${D_TOKEN} sha=${D_HEX40}\)` +
  String.raw`|3 create GHCR version refs? \((?:tag carries no tuple to verify against|${D_SIDE} absent|${D_SIDE} conflict: expected ${D_DIGEST}, actual (?:${D_DIGEST_LIST}|an image with no linux/amd64 child))\)` +
  String.raw`|4 read back GHCR version refs \((?:tag carries no tuple to verify against|${D_SIDES} not exact)\)` +
  String.raw`|5 create GitHub Release` +
  String.raw`|6 move latest \((?:tag carries no tuple to verify against|${D_SIDES} not at the tuple digest)\))`;

/** Whole-clause producer shapes (before the optional composition label). */
const D_CLAUSES = [
  // Candidate summary sections and missing-step items.
  String.raw`tag (?:${D_VERSION}|\(invalid\)) on ${D_SHA}`,
  String.raw`newest published Release (?:${D_VERSION}|\(invalid\)|none)`,
  String.raw`tuple (?:none|version=(?:${D_VERSION}|\(invalid\)) sha=${D_SHA} reviewer=${D_DIGEST_ECHO} worker=${D_DIGEST_ECHO} run=${D_NUM_ECHO} attempt=${D_NUM_ECHO}(?: overrideActor=(?:[A-Za-z0-9-]+|\(invalid\)|\(absent\)) overrideReason=\((?:present|absent)\))?)`,
  D_MISSING_ITEM,
  String.raw`missing steps: ${D_MISSING_ITEM}`,
  String.raw`missing steps:`,
  String.raw`post-reservation conflict on ${D_SIDE} expected ${D_DIGEST_ECHO} actual (?:${D_DIGEST_ECHO}(?:, ${D_DIGEST_ECHO})*|\(none\))`,
  // Provenance and verdict failures.
  String.raw`the tag carries no release tuple, so no verdict can be matched to it`,
  String.raw`the tuple does not match the tag it rides on`,
  String.raw`(?:tag tuple run/attempt|verdict artifact read|GitHub run attempt GET) is not a workflow run id \+ attempt`,
  String.raw`workflow run record is ${D_NUM_ECHO}/${D_NUM_ECHO}, not the tuple run ${D_NUM}/${D_NUM}`,
  String.raw`run ${D_NUM} attempt ${D_NUM} belongs to workflow ${D_ECHO}, not \.github/workflows/jumi-nightly-release\.yml`,
  String.raw`run ${D_NUM} attempt ${D_NUM} ran on branch ${D_ECHO}, not the default branch ${D_ECHO}`,
  String.raw`run ${D_NUM} attempt ${D_NUM} ran from repository ${D_REPO_ECHO}, not ${D_REPO_ECHO}`,
  String.raw`no verdict record for run ${D_NUM_ECHO} attempt ${D_NUM_ECHO} \(tags reserved before verdict records existed are never finished\)(?: \((?:no verdict artifact ${D_ARTIFACT} for run ${D_NUM} attempt ${D_NUM}|verdict artifact ${D_ARTIFACT} for run ${D_NUM} attempt ${D_NUM} is expired)\)| \(unstructured detail \(\d+ bytes)?`,
  String.raw`verdict record for run ${D_NUM_ECHO} attempt ${D_NUM_ECHO} does not match the tag tuple exactly(?: \((?:no verdict artifact ${D_ARTIFACT} for run ${D_NUM} attempt ${D_NUM}|verdict artifact ${D_ARTIFACT} for run ${D_NUM} attempt ${D_NUM} is expired)\)| \(unstructured detail \(\d+ bytes)?`,
  String.raw`verdict outcome is pass but the tuple carries an override actor/reason`,
  String.raw`verdict outcome is override but the tuple carries no override actor/reason`,
  String.raw`verdict outcome is (?:fail|inconclusive|\(invalid\)), not pass or an authorized override`,
  String.raw`override verdict does not satisfy today's override rule`,
  // Continuation clauses and sanitizer-emitted fixed outputs.
  String.raw`tag ${D_TOKEN} stays reserved, no Release created`,
  String.raw`tag ${D_TOKEN} stays reserved, no Release or latest move follows`,
  String.raw`verified Release ${D_TOKEN} stays published`,
  String.raw`refusing to publish over it`,
  String.raw`refusing to treat it as the receipt`,
  String.raw`refusing to invent release notes`,
  String.raw`fix token permissions\.`,
  String.raw`full detail in run log\)+`,
  String.raw`unstructured detail \(\d+ bytes`,
  String.raw`remote request ${D_ARROW} \d{3} \(\d+ bytes\)`,
  // Verdict-artifact and run reads.
  String.raw`GitHub repo GET carries no default_branch`,
  String.raw`GitHub repo GET failed`,
  String.raw`GitHub run attempt ${D_NUM}/${D_NUM} record is malformed`,
  String.raw`GitHub run attempt GET ${D_NUM}/${D_NUM} failed`,
  String.raw`GitHub run artifacts ${D_NUM} is malformed`,
  String.raw`GitHub run artifacts ${D_NUM} exceeds the searched pages`,
  String.raw`no verdict artifact ${D_ARTIFACT} for run ${D_NUM} attempt ${D_NUM}`,
  String.raw`verdict artifact ${D_ARTIFACT} for run ${D_NUM} attempt ${D_NUM} is expired`,
  String.raw`multiple verdict artifacts named ${D_ARTIFACT} for run ${D_NUM} attempt ${D_NUM}`,
  String.raw`verdict artifact ${D_NUM} zip exceeds ${D_NUM} bytes`,
  String.raw`verdict artifact ${D_ARTIFACT}: verdict artifact (?:zip (?:exceeds \d+ bytes|has no end-of-central-directory record|has too many entries|central directory is malformed|entry name is truncated|has no [A-Za-z0-9._-]+ entry|has multiple [A-Za-z0-9._-]+ entries|entry is encrypted|local header is malformed|entry data is truncated|entry uses unsupported compression method \d+|entry size does not match the central directory|entry CRC-32 does not match|entry zip64 extra is malformed)|zip64 (?:locator|end-of-central-directory) is malformed|entry exceeds \d+ bytes)`,
  String.raw`verdict artifact ${D_ARTIFACT} zip is malformed`,
  String.raw`verdict artifact ${D_ARTIFACT} does not carry a valid verdict record`,
  String.raw`verdict artifact read for run ${D_NUM} attempt ${D_NUM} failed`,
  // Enumeration and release-list reads.
  String.raw`release enumeration failed`,
  String.raw`release enumeration returned invalid JSON`,
  String.raw`GitHub tags list response is not an array`,
  String.raw`GitHub tags list entry is malformed`,
  String.raw`GitHub tag ${D_VERSION} does not carry a peeled commit sha \(got \d+ chars\)`,
  String.raw`GitHub tags list exceeds the searched pages \(bound: \d+ pages\)`,
  String.raw`GitHub release list is not an array`,
  String.raw`GitHub release list entry is malformed`,
  String.raw`GitHub release list exceeds the searched pages \(bound: \d+ pages\)`,
  String.raw`GitHub release list returned invalid JSON`,
  // Tag reserve, Release receipt, and publication readback templates.
  String.raw`GitHub ref tags/${D_TOKEN} is missing object sha`,
  String.raw`GitHub ref tags/${D_TOKEN} is missing a commit/tag object`,
  String.raw`GitHub API POST /git/tags did not return a tag object sha`,
  String.raw`GitHub tag object ${D_SHA} is missing peeled commit`,
  String.raw`tag reserve conflict: refusing to move immutable tag ${D_TOKEN} from ${D_SHA} to ${D_SHA}`,
  String.raw`tag reserve conflict: existing tag ${D_TOKEN} does not carry the bound tuple \((?:tuple version=${D_TOKEN} sha=${D_HEX40} reviewer=${D_DIGEST} worker=${D_DIGEST} run=${D_NUM_ECHO} attempt=${D_NUM_ECHO}|no machine-readable jumi-release-tuple)\)`,
  String.raw`expected version=${D_TOKEN} sha=${D_SHA} reviewer=${D_DIGEST_ECHO} worker=${D_DIGEST_ECHO}`,
  String.raw`a draft Release occupies ${D_TOKEN}`,
  String.raw`GitHub Release for ${D_TOKEN} names tag (?:${D_VERSION}|\(not a version tag\)) instead`,
  String.raw`existing Release for ${D_TOKEN} does not record ${D_SIDE} image ${D_IMAGE}@${D_DIGEST}`,
  String.raw`publication readback mismatch: tag ${D_TOKEN} resolves to ${D_SHA}, expected gate target ${D_SHA}`,
  String.raw`publication readback mismatch: GitHub Release tag_name (?:${D_VERSION}|\(not a version tag\)) != ${D_TOKEN}`,
  String.raw`publication readback mismatch: GitHub Release for ${D_TOKEN} is not published \(draft is not false\)`,
  String.raw`publication readback failed: GitHub ref tags/${D_TOKEN} ${D_ARROW} \d{3} \(\d+ bytes, expected a tag resolving to ${D_SHA}\)`,
  String.raw`publication readback failed: GitHub Release for tag ${D_TOKEN} ${D_ARROW} \d{3} \(\d+ bytes\)`,
  String.raw`publication readback failed: cannot peel GitHub ref tags/${D_TOKEN}: (?:GitHub API GET /git/tags/${D_SHA} ${D_ARROW} \d{3} \(\d+ bytes\)|GitHub tag object ${D_SHA} is missing peeled commit|GitHub API GET /git/tags/${D_SHA} returned invalid JSON|GitHub API 403 (?:GET|POST|PUT|DELETE) ${D_PATH}\. The default Actions token cannot write tags/releases\. Do not add a PAT)`,
  String.raw`(?:publication readback failed: )?(?:GitHub API (?:GET|POST|PUT|DELETE) ${D_PATH}|GitHub ref tags/${D_TOKEN}|GitHub Release for tag ${D_TOKEN}) returned invalid JSON`,
  String.raw`GitHub API 403 (?:GET|POST|PUT|DELETE|PATCH) ${D_PATH}\. The default Actions token cannot write tags/releases\. Do not add a PAT`,
  String.raw`no release plan for resumed tag ${D_TOKEN} at ${D_SHA}`,
  String.raw`returned invalid JSON(?: \(\d+ bytes\))?`,
  // Gate step wrappers around GHCR evidence, and the legacy repair.
  String.raw`GHCR version ref create for ${D_SIDE} ${D_IMAGE}:${D_TOKEN} is unknown: (?:${D_GHCR_DETAIL})`,
  String.raw`publication readback failed: ${D_SIDE} image ${D_IMAGE}:${D_TOKEN} is (?:absent|conflict|unknown)(?: at ${D_DIGEST_LIST})?, expected exact ${D_DIGEST}: (?:${D_GHCR_DETAIL})`,
  String.raw`latest move for ${D_SIDE} ${D_IMAGE}:latest is unknown: (?:${D_GHCR_DETAIL})`,
  String.raw`latest readback failed: ${D_SIDE} image ${D_IMAGE}:latest is (?:absent|conflict|unknown)(?: at ${D_DIGEST_LIST})?, expected exact ${D_DIGEST}: (?:${D_GHCR_DETAIL})`,
  String.raw`step 3 conflict on ${D_SIDE} ${D_IMAGE}:${D_TOKEN}: expected ${D_DIGEST}, actual (?:${D_DIGEST_LIST}|\(none\))`,
  String.raw`${D_SIDE} (?:version|latest) manifest evidence is uncertain for partial tag ${D_TOKEN}: (?:${D_GHCR_DETAIL})`,
  String.raw`${D_SIDE} (?:version|latest) manifest evidence is uncertain: (?:${D_GHCR_DETAIL})`,
  String.raw`${D_SIDE} image has no ${D_TOKEN} version ref to repair latest from`,
  String.raw`${D_SIDE} ${D_TOKEN} version ref does not identify one linux/amd64 digest`,
  String.raw`${D_SIDE} latest repair PUT is unknown: (?:${D_GHCR_DETAIL})`,
  String.raw`${D_SIDE} latest repair readback is (?:absent|conflict|unknown), expected exact ${D_DIGEST}`,
  // GHCR details standing alone, status lines, and composed outcomes.
  `(?:${D_GHCR_DETAIL})`,
  D_STATUS_LINE,
  String.raw`resumed ${D_VERSION}(?:, ${D_VERSION})*`,
  String.raw`no half-finished release`,
].join("|");

const STRUCTURED_CLAUSE = new RegExp(
  String.raw`^(?:(?:provenance unreadable|unproven|finish stopped \((?:conflict|failed)\)|stale latest for highest published release ${D_VERSION}): )?(?:${D_CLAUSES})$`
);

/** True only when every `; `-clause of the detail matches a producer shape in full. */
function isStructuredDetail(text: string): boolean {
  return text.split("; ").every((clause) => STRUCTURED_CLAUSE.test(clause));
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
 * structured, marker-free diagnostics may reach the rolling issue.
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
  if (hasRemoteTextMarkers(flattened) || !isStructuredDetail(flattened)) {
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
