/**
 * Stateful in-process GitHub + GHCR HTTP fake for the nightly release
 * rehearsal (jumi#1486).
 *
 * One fake serves both APIs on a single loopback origin (the rehearsal
 * points `github.api_url` and `GHCR_API_URL` at it): every write is
 * recorded as an ordered event and is what later reads observe, so a
 * step-to-step handoff through the remote is exercised the way the
 * real night exercises it. Manifest digests are always the sha256 of
 * the exact stored bytes, never invented constants.
 */

import { createHash } from "node:crypto";

const IMAGE_MEDIA_TYPE = "application/vnd.oci.image.manifest.v1+json";

/** Exact manifest bytes for one seeded image body. */
export function rehearsalManifestBody(seed: string): string {
  return JSON.stringify({
    schemaVersion: 2,
    mediaType: IMAGE_MEDIA_TYPE,
    config: {
      mediaType: "application/vnd.oci.image.config.v1+json",
      digest: `sha256:${createHash("sha256").update(`config:${seed}`).digest("hex")}`,
      size: 2,
    },
    layers: [],
  });
}

export function digestOfBody(body: string): string {
  return `sha256:${createHash("sha256").update(body, "utf8").digest("hex")}`;
}

interface FakeReleaseEvent {
  /** Write kind: `tag-object`, `tag-ref`, `manifest-put`, `release-created`. */
  kind: string;
  detail: string;
}

export interface FakeReleaseRemote {
  /** Tag name -> ref object. */
  refs: Map<string, { sha: string; type: string }>;
  /** Annotated tag object sha -> peeled commit sha. */
  tagObjects: Map<string, string>;
  /** Annotated tag object sha -> tag message. */
  tagMessages: Map<string, string>;
  /** Tag name -> published release record. */
  releases: Map<string, { tag_name: string; draft: boolean; body?: string; make_latest?: string }>;
  /** `<repository>@<ref>` -> stored manifest entry. */
  manifests: Map<string, { body: string; contentType?: string }>;
  /** Commit sha -> combined-status entries (`candidate-status` reads these). */
  statuses: Map<string, Array<{ context: string; state: string; description: string }>>;
  /** Uploaded artifact name -> file content (the verdict upload step). */
  artifacts: Map<string, string>;
  /** Ordered remote writes, for publication-order assertions. */
  events: FakeReleaseEvent[];
  calls: Array<{ method: string; path: string }>;
}

export function createFakeReleaseRemote(): FakeReleaseRemote {
  return {
    refs: new Map(),
    tagObjects: new Map(),
    tagMessages: new Map(),
    releases: new Map(),
    manifests: new Map(),
    statuses: new Map(),
    artifacts: new Map(),
    events: [],
    calls: [],
  };
}

/** Repository path (`owner/name`) of a `ghcr.io/<repository>` image ref. */
export function repositoryOfImage(image: string): string {
  const withoutDigest = image.split("@")[0] ?? "";
  return withoutDigest.slice(withoutDigest.indexOf("/") + 1);
}

export function seedManifest(remote: FakeReleaseRemote, image: string, ref: string, body: string): void {
  remote.manifests.set(`${repositoryOfImage(image)}@${ref}`, { body });
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function manifestResponseOf(entry: { body: string; contentType?: string } | undefined): Response {
  if (!entry) {
    return new Response(JSON.stringify({ errors: [{ code: "MANIFEST_UNKNOWN", message: "manifest unknown" }] }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  }
  return new Response(entry.body, {
    status: 200,
    headers: {
      "content-type": entry.contentType ?? IMAGE_MEDIA_TYPE,
      "docker-content-digest": digestOfBody(entry.body),
    },
  });
}

function compareVersions(a: string, b: string): number {
  const parts = (v: string): number[] =>
    v
      .replace(/^v/, "")
      .split(".")
      .map((part) => Number.parseInt(part, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

let tagObjectSeq = 0;

/** Handle one HTTP request against the fake. Mount loopback-only with `Bun.serve({ hostname: "127.0.0.1", port: 0, fetch })`. */
export async function handleFakeReleaseRequest(remote: FakeReleaseRemote, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;
  remote.calls.push({ method, path });
  const bodyText = method === "GET" || method === "HEAD" ? "" : await req.text();
  const body: Record<string, unknown> = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
  const notFound = (): Response => jsonResponse({ message: "Not Found" }, 404);

  if (path === "/token") {
    return String(req.headers.get("authorization") ?? "").startsWith("Basic ")
      ? jsonResponse({ token: "pull-token" })
      : jsonResponse({ errors: [{ code: "DENIED", message: "denied" }] }, 401);
  }
  const manifestMatch = /\/v2\/(.+)\/manifests\/(.+)$/.exec(path);
  if (manifestMatch) {
    if (req.headers.get("authorization") !== "Bearer pull-token") {
      return jsonResponse({ errors: [{ code: "DENIED", message: "denied" }] }, 401);
    }
    const key = `${decodeURIComponent(manifestMatch[1]!)}@${decodeURIComponent(manifestMatch[2]!)}`;
    if (method === "PUT") {
      remote.manifests.set(key, { body: bodyText, contentType: req.headers.get("content-type") ?? undefined });
      remote.events.push({ kind: "manifest-put", detail: key });
      return new Response("", {
        status: 201,
        headers: { "docker-content-digest": digestOfBody(bodyText), location: `/v2/${key}` },
      });
    }
    return manifestResponseOf(remote.manifests.get(key));
  }
  if (method === "GET" && path === "/repos/jumi-ai/jumi") {
    return jsonResponse({ full_name: "jumi-ai/jumi", default_branch: "main" });
  }
  const statusMatch = /\/commits\/([^/]+)\/status$/.exec(path);
  if (method === "GET" && statusMatch) {
    const sha = decodeURIComponent(statusMatch[1]!);
    return jsonResponse({ sha, statuses: remote.statuses.get(sha) ?? [] });
  }
  if (method === "GET" && path.endsWith("/releases/latest")) {
    const published = [...remote.releases.values()]
      .filter((release) => !release.draft)
      .sort((a, b) => compareVersions(b.tag_name, a.tag_name));
    return published[0] ? jsonResponse(published[0]) : notFound();
  }
  const refMatch = /\/git\/ref\/tags\/(.+)$/.exec(path);
  if (method === "GET" && refMatch) {
    const ref = remote.refs.get(decodeURIComponent(refMatch[1]!));
    return ref ? jsonResponse({ object: ref }) : notFound();
  }
  const tagObjMatch = /\/git\/tags\/(.+)$/.exec(path);
  if (method === "GET" && tagObjMatch) {
    const objectSha = decodeURIComponent(tagObjMatch[1]!);
    const peeled = remote.tagObjects.get(objectSha);
    return peeled
      ? jsonResponse({
          sha: objectSha,
          message: remote.tagMessages.get(objectSha) ?? "",
          object: { sha: peeled, type: "commit" },
        })
      : notFound();
  }
  if (method === "GET" && path.endsWith("/tags")) {
    const perPage = Number(url.searchParams.get("per_page") ?? "100");
    const page = Number(url.searchParams.get("page") ?? "1");
    const entries = [...remote.refs.entries()].map(([name, object]) => ({
      name,
      commit: { sha: object.type === "tag" ? (remote.tagObjects.get(object.sha) ?? object.sha) : object.sha },
    }));
    return jsonResponse(entries.slice((page - 1) * perPage, page * perPage));
  }
  if (method === "POST" && path.endsWith("/git/tags")) {
    tagObjectSeq += 1;
    const sha = `tagobj-${tagObjectSeq}`;
    remote.tagObjects.set(sha, String(body.object ?? ""));
    remote.tagMessages.set(sha, String(body.message ?? ""));
    remote.events.push({ kind: "tag-object", detail: String(body.tag ?? "") });
    return jsonResponse({ sha }, 201);
  }
  if (method === "POST" && path.endsWith("/git/refs")) {
    const refName = String(body.ref ?? "");
    const version = refName.replace("refs/tags/", "");
    if (remote.refs.has(version)) return jsonResponse({ message: "Reference already exists" }, 422);
    remote.refs.set(version, { sha: String(body.sha ?? ""), type: "tag" });
    remote.events.push({ kind: "tag-ref", detail: version });
    return jsonResponse({}, 201);
  }
  const releaseByTagMatch = /\/releases\/tags\/(.+)$/.exec(path);
  if (method === "GET" && releaseByTagMatch) {
    const release = remote.releases.get(decodeURIComponent(releaseByTagMatch[1]!));
    return release && !release.draft ? jsonResponse(release) : notFound();
  }
  if (path.endsWith("/releases") && method === "GET") {
    const perPage = Number(url.searchParams.get("per_page") ?? "100");
    const page = Number(url.searchParams.get("page") ?? "1");
    const entries = [...remote.releases.values()];
    return jsonResponse(entries.slice((page - 1) * perPage, page * perPage));
  }
  if (path.endsWith("/releases") && method === "POST") {
    const release = {
      tag_name: String(body.tag_name ?? ""),
      draft: false,
      body: typeof body.body === "string" ? body.body : "",
      make_latest: typeof body.make_latest === "string" ? body.make_latest : undefined,
    };
    remote.releases.set(release.tag_name, release);
    remote.events.push({ kind: "release-created", detail: release.tag_name });
    return jsonResponse(release, 201);
  }
  if (method === "GET" && /\/issues$/.test(path)) {
    return jsonResponse([]);
  }
  return jsonResponse({ message: `unexpected ${method} ${path}` }, 500);
}
