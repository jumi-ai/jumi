/**
 * Exact GHCR manifest reads for release allocation and publication.
 *
 * A version destination is classified only from the response to an
 * authenticated pull-scope manifest GET for that exact package/ref:
 * `GET /v2/<repository>/manifests/<ref>` after a token exchange for
 * `repository:<repository>:pull`. Only a 404 whose body is the single,
 * unambiguous OCI distribution error `MANIFEST_UNKNOWN` proves a miss;
 * a token-endpoint 404, a proxy/HTML 404, mixed error codes, throttling,
 * timeouts, and thrown fetches are all unknown evidence and stop the
 * caller before any spend or write.
 *
 * A 200 response is validated against its original bytes: the
 * `Docker-Content-Digest` header must equal sha256 of the exact bytes
 * (terminal LF/CRLF are part of the bytes, never stripped), the content
 * type must be an OCI/Docker manifest or index media type, and the JSON
 * shape must be a direct image manifest or an image index whose every
 * child carries a valid digest and a complete `platform.{os,architecture}`.
 * A direct image matches by that computed digest; an index matches only
 * when exactly one distinct linux/amd64 child digest is identified and
 * it is the expected digest. A valid different image is a conflict (the
 * name is occupied); ambiguous or malformed evidence is unknown.
 */

import { createHash } from "node:crypto";
import { PROMOTE_DIGEST_RE } from "./release_publication.ts";

const GHCR_MANIFEST_ACCEPT =
  "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, " +
  "application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json";

const INDEX_MEDIA_TYPES = new Set([
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
]);
const IMAGE_MEDIA_TYPES = new Set([
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
]);

export type GhcrManifestState =
  | { kind: "absent"; detail: string }
  | { kind: "exact"; digest: string; detail: string }
  | { kind: "conflict"; digests: string[]; detail: string }
  | { kind: "unknown"; detail: string };

export interface GhcrManifestResponseLike {
  status: number;
  contentType: string | null;
  digestHeader: string | null;
  body: Uint8Array;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bodyText(body: Uint8Array): string {
  return new TextDecoder().decode(body);
}

/**
 * Details never embed raw response bodies: a proxy/GHCR error page can
 * carry quotes, `$(...)`, or newlines that would break (or execute in)
 * any shell that later renders the diagnostic, so failures report only
 * the status and the body byte length. Thrown-error messages (fetch
 * failures, never bodies) are flattened and capped the same way.
 */
function errorDetail(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, " ").trim();
  return message.length > 200 ? `${message.slice(0, 200)}...` : message;
}

/** sha256 (`sha256:<hex>`) of the exact manifest bytes, terminal newlines included. */
export function digestOfManifestBytes(body: Uint8Array): string {
  return `sha256:${createHash("sha256").update(body).digest("hex")}`;
}

function linuxAmd64ChildDigests(manifests: unknown[]): string[] | null {
  const digests: string[] = [];
  for (const child of manifests) {
    if (!isRecord(child)) return null;
    const digest = child.digest;
    const platform = child.platform;
    if (typeof digest !== "string" || !PROMOTE_DIGEST_RE.test(digest) || !isRecord(platform)) return null;
    const os = platform.os;
    const architecture = platform.architecture;
    if (typeof os !== "string" || !os || typeof architecture !== "string" || !architecture) return null;
    if (os.toLowerCase() === "linux" && architecture.toLowerCase() === "amd64" && !digests.includes(digest)) {
      digests.push(digest);
    }
  }
  return digests;
}

/**
 * Classify one exact package manifest GET response. Pure so the response
 * shapes (definite miss, header/body disagreement, raw LF/CRLF bytes,
 * ambiguous indexes, malformed 200s) are testable without a registry.
 */
export function classifyGhcrManifestResponse(
  response: GhcrManifestResponseLike,
  expectedDigest: string
): GhcrManifestState {
  const text = bodyText(response.body);
  if (response.status === 404) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        kind: "unknown",
        detail: `manifest GET 404 without an unambiguous MANIFEST_UNKNOWN body (${response.body.byteLength} bytes)`,
      };
    }
    const errors = isRecord(parsed) ? parsed.errors : undefined;
    if (Array.isArray(errors) && errors.length === 1 && isRecord(errors[0]) && errors[0].code === "MANIFEST_UNKNOWN") {
      return { kind: "absent", detail: "authenticated manifest GET 404 MANIFEST_UNKNOWN" };
    }
    return {
      kind: "unknown",
      detail: `manifest GET 404 is not a single MANIFEST_UNKNOWN error (ambiguous miss, ${response.body.byteLength} bytes)`,
    };
  }
  if (response.status !== 200) {
    return { kind: "unknown", detail: `manifest GET -> ${response.status} (${response.body.byteLength} bytes)` };
  }
  if (!PROMOTE_DIGEST_RE.test(expectedDigest)) {
    return { kind: "unknown", detail: "expected digest is not sha256:<64 hex>" };
  }
  const computed = digestOfManifestBytes(response.body);
  const header = response.digestHeader?.trim().toLowerCase() ?? "";
  if (!header || !PROMOTE_DIGEST_RE.test(header)) {
    return {
      kind: "unknown",
      detail: `manifest GET 200 has no valid Docker-Content-Digest header (body digest ${computed})`,
    };
  }
  if (header !== computed) {
    return {
      kind: "unknown",
      detail: `manifest header/body disagreement: Docker-Content-Digest ${header} != sha256 of body bytes ${computed}`,
    };
  }
  const contentType = (response.contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!INDEX_MEDIA_TYPES.has(contentType) && !IMAGE_MEDIA_TYPES.has(contentType)) {
    return {
      kind: "unknown",
      detail: "manifest GET 200 content-type is not an image manifest/index media type",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      kind: "unknown",
      detail: `manifest GET 200 body is not manifest JSON (${response.body.byteLength} bytes)`,
    };
  }
  if (!isRecord(parsed) || parsed.schemaVersion !== 2) {
    return {
      kind: "unknown",
      detail: `manifest GET 200 body is not a schemaVersion 2 manifest object (${response.body.byteLength} bytes)`,
    };
  }
  const mediaType = typeof parsed.mediaType === "string" ? parsed.mediaType.trim().toLowerCase() : null;
  if (Array.isArray(parsed.manifests)) {
    if (mediaType !== null && !INDEX_MEDIA_TYPES.has(mediaType)) {
      return { kind: "unknown", detail: "index mediaType is not an index media type" };
    }
    if (!INDEX_MEDIA_TYPES.has(contentType)) {
      return { kind: "unknown", detail: `index body served with non-index content-type ${contentType}` };
    }
    if (parsed.manifests.length === 0) {
      return { kind: "unknown", detail: "index with no child manifests" };
    }
    const digests = linuxAmd64ChildDigests(parsed.manifests);
    if (digests === null) {
      return {
        kind: "unknown",
        detail: "index child evidence is incomplete (every child needs a valid digest and platform.os/architecture)",
      };
    }
    if (digests.length > 1) {
      return {
        kind: "unknown",
        detail: `ambiguous index: multiple distinct linux/amd64 images (${digests.join(", ")})`,
      };
    }
    if (digests.length === 0) {
      return { kind: "conflict", digests: [], detail: "index identifies no linux/amd64 image" };
    }
    const child = digests[0] as string;
    return child === expectedDigest
      ? { kind: "exact", digest: child, detail: `index linux/amd64 child ${child}` }
      : {
          kind: "conflict",
          digests: [child],
          detail: `index linux/amd64 child ${child} != expected ${expectedDigest}`,
        };
  }
  if (mediaType !== null && !IMAGE_MEDIA_TYPES.has(mediaType)) {
    return {
      kind: "unknown",
      detail: "image mediaType is not an image manifest media type",
    };
  }
  if (!IMAGE_MEDIA_TYPES.has(contentType)) {
    return { kind: "unknown", detail: `image manifest body served with non-image content-type ${contentType}` };
  }
  const hasConfig = "config" in parsed && isRecord(parsed.config);
  const hasLayers = "layers" in parsed && Array.isArray(parsed.layers);
  if (!hasConfig && !hasLayers) {
    return {
      kind: "unknown",
      detail: `manifest GET 200 body is neither an index nor an image manifest (${response.body.byteLength} bytes)`,
    };
  }
  return computed === expectedDigest
    ? { kind: "exact", digest: computed, detail: `direct manifest digest ${computed}` }
    : {
        kind: "conflict",
        digests: [computed],
        detail: `direct manifest digest ${computed} != expected ${expectedDigest}`,
      };
}

/** Repository path (`owner/name`) of a GHCR image ref, tag/digest stripped. */
function ghcrRepositoryOf(image: string): string {
  const trimmed = image.trim();
  const withoutDigest = trimmed.split("@")[0] ?? "";
  const slash = withoutDigest.indexOf("/");
  if (slash <= 0) throw new Error(`image ${JSON.stringify(image)} has no registry/repository split`);
  const host = withoutDigest.slice(0, slash);
  if (!host.includes(".") && host !== "localhost" && !host.includes(":")) {
    throw new Error(`image ${JSON.stringify(image)} does not name a registry host`);
  }
  let repository = withoutDigest.slice(slash + 1);
  const colon = repository.lastIndexOf(":");
  if (colon > repository.lastIndexOf("/")) repository = repository.slice(0, colon);
  if (!repository || repository.startsWith("/") || repository.endsWith("/")) {
    throw new Error(`image ${JSON.stringify(image)} has no repository path`);
  }
  return repository;
}

type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Authenticated exact manifest GET for one package ref (`version`, `latest`,
 * or a `sha256:<digest>` source ref). Never throws: every failure —
 * missing credentials, a failed/throttled token exchange, a thrown or
 * timed-out fetch, an unexpected status — is `unknown` evidence.
 */
export async function getGhcrManifestState(opts: {
  image: string;
  ref: string;
  expectedDigest: string;
  token: string;
  actor?: string;
  baseUrl?: string;
  fetchImpl?: FetchImpl;
  tokenCache?: Map<string, string>;
}): Promise<GhcrManifestState> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = (opts.baseUrl ?? "https://ghcr.io").replace(/\/+$/, "");
  const ref = opts.ref.trim();
  if (!opts.token.trim()) return { kind: "unknown", detail: "missing GHCR pull credential" };
  if (!ref) return { kind: "unknown", detail: "missing manifest ref" };
  let repository: string;
  try {
    repository = ghcrRepositoryOf(opts.image);
  } catch (error) {
    return { kind: "unknown", detail: errorDetail(error) };
  }
  let pullToken = opts.tokenCache?.get(repository) ?? "";
  if (!pullToken) {
    const scope = `repository:${repository}:pull`;
    const tokenUrl = `${base}/token?service=ghcr.io&scope=${encodeURIComponent(scope)}`;
    const actor = opts.actor?.trim() || "x-access-token";
    const basic = Buffer.from(`${actor}:${opts.token}`, "utf8").toString("base64");
    let tokenResponse: Response;
    try {
      tokenResponse = await fetchImpl(tokenUrl, {
        headers: {
          Authorization: `Basic ${basic}`,
          Accept: "application/json",
          "User-Agent": "jumi",
        },
      });
    } catch (error) {
      return { kind: "unknown", detail: `GHCR token exchange failed for ${repository}: ${errorDetail(error)}` };
    }
    const tokenText = await tokenResponse.text().catch(() => "");
    if (tokenResponse.status !== 200) {
      return {
        kind: "unknown",
        detail: `GHCR token exchange for ${repository} -> ${tokenResponse.status} (${tokenText.length} bytes)`,
      };
    }
    let parsedToken: unknown;
    try {
      parsedToken = JSON.parse(tokenText);
    } catch {
      return {
        kind: "unknown",
        detail: `GHCR token exchange for ${repository} returned non-JSON (${tokenText.length} bytes)`,
      };
    }
    const candidate = isRecord(parsedToken)
      ? typeof parsedToken.token === "string"
        ? parsedToken.token
        : parsedToken.access_token
      : undefined;
    if (typeof candidate !== "string" || !candidate.trim()) {
      return { kind: "unknown", detail: `GHCR token exchange for ${repository} returned no pull token` };
    }
    pullToken = candidate.trim();
    opts.tokenCache?.set(repository, pullToken);
  }
  const refSegment = PROMOTE_DIGEST_RE.test(ref) ? ref : encodeURIComponent(ref);
  let response: Response;
  try {
    response = await fetchImpl(`${base}/v2/${repository}/manifests/${refSegment}`, {
      headers: {
        Authorization: `Bearer ${pullToken}`,
        Accept: GHCR_MANIFEST_ACCEPT,
        "User-Agent": "jumi",
      },
    });
  } catch (error) {
    return { kind: "unknown", detail: `manifest GET ${repository}:${ref} failed: ${errorDetail(error)}` };
  }
  const body = new Uint8Array(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));
  return classifyGhcrManifestResponse(
    {
      status: response.status,
      contentType: response.headers.get("content-type"),
      digestHeader: response.headers.get("docker-content-digest"),
      body,
    },
    opts.expectedDigest
  );
}
