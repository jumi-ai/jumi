/**
 * Authenticated GHCR token exchange and manifest fetch shared by the
 * exact manifest reader (`ghcr_manifest.ts`) and the version-ref writer
 * (`ghcr_write.ts`). Split out by the file-size ratchet. Never throws:
 * every failure is `unknown` evidence with no raw response body, exactly
 * as the manifest reader has always reported it.
 */

import type { GhcrManifestResponseLike } from "./ghcr_manifest.ts";
import { PROMOTE_DIGEST_RE } from "./release_publication.ts";

const GHCR_MANIFEST_ACCEPT =
  "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, " +
  "application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Fixed wording for a thrown local fetch/parse failure. The thrown
 * message never rides a detail: details can reach a hold report,
 * and thrown text is the one place unstructured (possibly remote-
 * influenced) wording could otherwise be interpolated verbatim.
 * The raw error stays with the caller that caught it if it logs it.
 */
const INVALID_IMAGE_DETAIL = "invalid GHCR image reference";

/** Repository path (`owner/name`) of a GHCR image ref, tag/digest stripped. */
export function ghcrRepositoryOf(image: string): string {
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

type GhcrFetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

export interface GhcrCallOpts {
  image: string;
  token: string;
  actor?: string;
  baseUrl?: string;
  fetchImpl?: GhcrFetchImpl;
  tokenCache?: Map<string, string>;
}

type GhcrTokenResult = { token: string } | { detail: string };

export async function exchangeGhcrToken(
  opts: GhcrCallOpts & { repository: string; cacheKey: string; scope: string }
): Promise<GhcrTokenResult> {
  const cached = opts.tokenCache?.get(opts.cacheKey) ?? "";
  if (cached) return { token: cached };
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = (opts.baseUrl ?? "https://ghcr.io").replace(/\/+$/, "");
  const tokenUrl = `${base}/token?service=ghcr.io&scope=${encodeURIComponent(opts.scope)}`;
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
  } catch {
    return { detail: `GHCR token exchange failed for ${opts.repository}` };
  }
  const tokenText = await tokenResponse.text().catch(() => "");
  if (tokenResponse.status !== 200) {
    return {
      detail: `GHCR token exchange for ${opts.repository} -> ${tokenResponse.status} (${tokenText.length} bytes)`,
    };
  }
  let parsedToken: unknown;
  try {
    parsedToken = JSON.parse(tokenText);
  } catch {
    return { detail: `GHCR token exchange for ${opts.repository} returned non-JSON (${tokenText.length} bytes)` };
  }
  const candidate = isRecord(parsedToken)
    ? typeof parsedToken.token === "string"
      ? parsedToken.token
      : parsedToken.access_token
    : undefined;
  if (typeof candidate !== "string" || !candidate.trim()) {
    return { detail: `GHCR token exchange for ${opts.repository} returned no token` };
  }
  const token = candidate.trim();
  opts.tokenCache?.set(opts.cacheKey, token);
  return { token };
}

type GhcrManifestFetch = { kind: "ok"; response: GhcrManifestResponseLike } | { kind: "unknown"; detail: string };

export async function fetchGhcrManifest(opts: GhcrCallOpts & { ref: string }): Promise<GhcrManifestFetch> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = (opts.baseUrl ?? "https://ghcr.io").replace(/\/+$/, "");
  let repository: string;
  try {
    repository = ghcrRepositoryOf(opts.image);
  } catch {
    return { kind: "unknown", detail: INVALID_IMAGE_DETAIL };
  }
  const exchanged = await exchangeGhcrToken({
    ...opts,
    repository,
    cacheKey: repository,
    scope: `repository:${repository}:pull`,
  });
  if (!("token" in exchanged)) return { kind: "unknown", detail: exchanged.detail };
  const ref = opts.ref.trim();
  const refSegment = PROMOTE_DIGEST_RE.test(ref) ? ref : encodeURIComponent(ref);
  let response: Response;
  try {
    response = await fetchImpl(`${base}/v2/${repository}/manifests/${refSegment}`, {
      headers: {
        Authorization: `Bearer ${exchanged.token}`,
        Accept: GHCR_MANIFEST_ACCEPT,
        "User-Agent": "jumi",
      },
    });
  } catch {
    return { kind: "unknown", detail: `manifest GET ${repository}:${ref} failed` };
  }
  const body = new Uint8Array(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));
  return {
    kind: "ok",
    response: {
      status: response.status,
      contentType: response.headers.get("content-type"),
      digestHeader: response.headers.get("docker-content-digest"),
      body,
    },
  };
}
