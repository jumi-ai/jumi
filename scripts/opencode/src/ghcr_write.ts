/**
 * GHCR version-ref writes for nightly publication (steps 3 and 6):
 * create a missing ref from the tested candidate by PUTting its exact
 * manifest bytes, never overwriting other bytes. Split out of
 * `ghcr_manifest.ts` by the file-size ratchet; reads stay there.
 */

import { errorDetail, exchangeGhcrToken, fetchGhcrManifest, type GhcrCallOpts, ghcrRepositoryOf } from "./ghcr_auth.ts";
import { digestOfManifestBytes, getGhcrManifestState, IMAGE_MEDIA_TYPES } from "./ghcr_manifest.ts";
import { PROMOTE_DIGEST_RE } from "./release_publication.ts";

export type GhcrPutOutcome = { kind: "created" } | { kind: "unknown"; detail: string };

/**
 * Create (or move) one ref from the tested candidate by PUTting the exact
 * manifest bytes served for `expectedDigest` under `ref`, so the new ref
 * preserves the tested digest at the level the allocator compares (the
 * direct manifest digest). The caller owns the decision: version refs are
 * PUT only after an absent read, `latest` is PUT after the highest-release
 * recheck. Never throws; failures are `unknown` and carry no raw body.
 */
export async function putGhcrManifestFromDigest(
  opts: GhcrCallOpts & { ref: string; expectedDigest: string }
): Promise<GhcrPutOutcome> {
  if (!opts.token.trim()) return { kind: "unknown", detail: "missing GHCR credential" };
  const ref = opts.ref.trim();
  if (!ref) return { kind: "unknown", detail: "missing manifest ref" };
  const expectedDigest = opts.expectedDigest.trim();
  if (!PROMOTE_DIGEST_RE.test(expectedDigest)) {
    return { kind: "unknown", detail: "expected digest is not sha256:<64 hex>" };
  }
  let repository: string;
  try {
    repository = ghcrRepositoryOf(opts.image);
  } catch (error) {
    return { kind: "unknown", detail: errorDetail(error) };
  }
  const source = await fetchGhcrManifest({ ...opts, ref: expectedDigest });
  if (source.kind === "unknown") return source;
  const { status, contentType, digestHeader, body } = source.response;
  if (status !== 200) {
    return {
      kind: "unknown",
      detail: `source manifest GET ${repository}@${expectedDigest} -> ${status} (${body.byteLength} bytes)`,
    };
  }
  const computed = digestOfManifestBytes(body);
  const header = digestHeader?.trim().toLowerCase() ?? "";
  const mediaType = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  // Remote header text is never echoed verbatim into a detail (it can
  // reach a hold report): a digest header is shown only when it is a
  // validated sha256 digest, a content type only as a plain token/token.
  const headerText = !header ? "(none)" : PROMOTE_DIGEST_RE.test(header) ? header : "(invalid)";
  const mediaTypeText = !mediaType
    ? "(none)"
    : /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(mediaType)
      ? mediaType
      : "(invalid)";
  if (computed !== expectedDigest || header !== computed) {
    return {
      kind: "unknown",
      detail: `source manifest bytes do not prove tested digest ${expectedDigest} (computed ${computed}, header ${headerText})`,
    };
  }
  if (!IMAGE_MEDIA_TYPES.has(mediaType)) {
    return {
      kind: "unknown",
      detail: `source manifest content-type ${mediaTypeText} is not an image manifest media type`,
    };
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = (opts.baseUrl ?? "https://ghcr.io").replace(/\/+$/, "");
  const exchanged = await exchangeGhcrToken({
    ...opts,
    repository,
    cacheKey: `${repository}:push`,
    scope: `repository:${repository}:pull,push`,
  });
  if (!("token" in exchanged)) return { kind: "unknown", detail: exchanged.detail };
  let response: Response;
  try {
    response = await fetchImpl(`${base}/v2/${repository}/manifests/${encodeURIComponent(ref)}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${exchanged.token}`,
        "Content-Type": mediaType,
        "User-Agent": "jumi",
      },
      body: new Uint8Array(body),
    });
  } catch (error) {
    return { kind: "unknown", detail: `manifest PUT ${repository}:${ref} failed: ${errorDetail(error)}` };
  }
  const responseBody = await response.arrayBuffer().catch(() => new ArrayBuffer(0));
  if (response.status === 200 || response.status === 201) return { kind: "created" };
  return {
    kind: "unknown",
    detail: `manifest PUT ${repository}:${ref} -> ${response.status} (${responseBody.byteLength} bytes)`,
  };
}

export type GhcrEnsureVersionRefOutcome =
  | { kind: "exact"; created: false }
  | { kind: "created"; created: true }
  | { kind: "conflict"; digests: string[]; detail: string }
  | { kind: "unknown"; detail: string };

/**
 * Ensure one version ref points at the tested digest without ever
 * overwriting other bytes: exact stays untouched, absent is created from
 * the tested candidate, conflict is reported (never PUT), and uncertain
 * evidence stays unknown. GHCR cannot refuse a racing overwrite between
 * the read and the PUT; that accepted risk is the owner's, recorded in
 * the nightly workflow header. Never throws.
 */
export async function ensureGhcrVersionRef(
  opts: GhcrCallOpts & { ref: string; expectedDigest: string }
): Promise<GhcrEnsureVersionRefOutcome> {
  const state = await getGhcrManifestState(opts);
  if (state.kind === "exact") return { kind: "exact", created: false };
  if (state.kind === "conflict") return { kind: "conflict", digests: state.digests, detail: state.detail };
  if (state.kind === "unknown") return state;
  const put = await putGhcrManifestFromDigest(opts);
  if (put.kind === "unknown") return put;
  return { kind: "created", created: true };
}
