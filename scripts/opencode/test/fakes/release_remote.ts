/**
 * Stateful in-process GitHub + GHCR HTTP fake shared by the nightly
 * release rehearsal (jumi#1486) and the release allocation/publication
 * tests (`release_allocation_check.test.ts`). One fake serves both
 * APIs on a single loopback origin (the rehearsal points
 * `github.api_url` and `GHCR_API_URL` at it): every write is recorded
 * as an ordered event and is what later reads observe, so a
 * step-to-step handoff through the remote is exercised the way the
 * real night exercises it. Manifest digests are always the sha256 of
 * the exact stored bytes, never invented constants.
 *
 * The allocation tests' hostile knobs (`refCreateRace`,
 * `onRefCreated`, `releaseCreateError`, `releaseListHtmlAfterOkCalls`,
 * `releaseListScript`)
 * and the Actions run/artifact routes live here as optional state so
 * this fake stays the one place to edit when a GHCR/GitHub route or
 * digest-header behavior changes; the rehearsal extras (`events`,
 * `statuses`, `/releases/latest`, `/issues`) ride the same handler.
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

interface FakeManifestEntry {
  body: string;
  contentType?: string;
  /** Digest header override: omitted computes the sha256 of `body`; `null`/`""` sends no header (hostile probes). */
  digestHeader?: string | null;
  /** When set, the manifest route answers this status with the raw body and no digest header (rate-limit probe). */
  status?: number;
}

interface FakeStoredArtifact {
  id: number;
  name: string;
  expired?: boolean;
  zip: Uint8Array;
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
  manifests: Map<string, FakeManifestEntry>;
  /** Commit sha -> combined-status entries (`candidate-status` reads these). */
  statuses: Map<string, Array<{ context: string; state: string; description: string }>>;
  /** `<runId>/<attempt>` -> workflow run record (provenance reads these). */
  runs: Map<string, Record<string, unknown>>;
  /** `<runId>/<attempt>` -> stored verdict artifacts for that run attempt. */
  artifacts: Map<string, FakeStoredArtifact[]>;
  /** Uploaded artifact name -> file content (the rehearsal verdict upload step). */
  uploadedArtifacts: Map<string, string>;
  /** Ordered remote writes, for publication-order assertions. */
  events: FakeReleaseEvent[];
  calls: Array<{ method: string; path: string; url: string }>;
  /** Count of tag objects minted by POST /git/tags on this remote (the first is `tagobj-created`). */
  tagObjectSeq: number;
  /** One-shot: return a winning ref on the next POST /git/refs (422) to simulate a lost create race. */
  refCreateRace?: (() => { sha: string; type: string } | null) | null;
  /** Runs after a successful POST /git/refs (e.g. a GHCR push landing between reserve and step 3). */
  onRefCreated?: (() => void) | null;
  /** When set, POST /releases answers this status/body instead of creating (hostile-body probe). */
  releaseCreateError?: { status: number; body: string } | null;
  /** When set, GET /releases answers this body with 200 after that many successful list responses (finish-path invalid-JSON probe). */
  releaseListHtmlAfterOkCalls?: { okCalls: number; body: string } | null;
  /** Scripted release-list snapshots, one per paginated list invocation: each page-1 GET consumes the next entry (later pages of that invocation serve the rest of the same snapshot); a `null` entry — or an exhausted script — falls back to the stored releases. Lets a test show a higher Release during reservation selection / the first publication list and a stale list afterwards, in call order. */
  releaseListScript?: Array<Array<{ tag_name: string; draft: boolean }> | null> | null;
  /** Index of the next `releaseListScript` entry a page-1 list GET consumes. */
  releaseListScriptIndex?: number;
  /** Snapshot serving the current scripted list invocation, or undefined for the stored releases. */
  releaseListScriptActive?: Array<{ tag_name: string; draft: boolean }>;
}

export function createFakeReleaseRemote(): FakeReleaseRemote {
  return {
    refs: new Map(),
    tagObjects: new Map(),
    tagMessages: new Map(),
    releases: new Map(),
    manifests: new Map(),
    statuses: new Map(),
    runs: new Map(),
    artifacts: new Map(),
    uploadedArtifacts: new Map(),
    events: [],
    calls: [],
    tagObjectSeq: 0,
    refCreateRace: null,
    onRefCreated: null,
    releaseCreateError: null,
    releaseListHtmlAfterOkCalls: null,
    releaseListScript: null,
    releaseListScriptIndex: 0,
    releaseListScriptActive: undefined,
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

function manifestResponseOf(entry: FakeManifestEntry | undefined): Response {
  if (!entry) {
    return new Response(JSON.stringify({ errors: [{ code: "MANIFEST_UNKNOWN", message: "manifest unknown" }] }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  }
  if (entry.status !== undefined) return new Response(entry.body, { status: entry.status });
  const headers: Record<string, string> = { "content-type": entry.contentType ?? IMAGE_MEDIA_TYPE };
  const digestHeader = entry.digestHeader === undefined ? digestOfBody(entry.body) : entry.digestHeader;
  if (digestHeader) headers["docker-content-digest"] = digestHeader;
  return new Response(entry.body, { status: 200, headers });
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

/** Handle one HTTP request against the fake. Mount loopback-only with `Bun.serve({ hostname: "127.0.0.1", port: 0, fetch })`. */
export async function handleFakeReleaseRequest(remote: FakeReleaseRemote, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;
  remote.calls.push({ method, path, url: req.url });
  const bodyText = method === "GET" || method === "HEAD" ? "" : await req.text();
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
  const body: Record<string, unknown> = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
  if (method === "GET" && path === "/repos/jumi-ai/jumi") {
    return jsonResponse({ full_name: "jumi-ai/jumi", default_branch: "main" });
  }
  const statusMatch = /\/commits\/([^/]+)\/status$/.exec(path);
  if (method === "GET" && statusMatch) {
    const sha = decodeURIComponent(statusMatch[1]!);
    return jsonResponse({ sha, statuses: remote.statuses.get(sha) ?? [] });
  }
  const runAttemptMatch = /\/actions\/runs\/(\d+)\/attempts\/(\d+)$/.exec(path);
  if (runAttemptMatch && method === "GET") {
    const run = remote.runs.get(`${runAttemptMatch[1]}/${runAttemptMatch[2]}`);
    return run ? jsonResponse(run) : notFound();
  }
  // GitHub lists artifacts per workflow run across all attempts (there is
  // no attempt-scoped artifacts route); the caller filters by exact name.
  const runArtifactsMatch = /\/actions\/runs\/(\d+)\/artifacts$/.exec(path);
  if (runArtifactsMatch && method === "GET") {
    const perPage = Number(url.searchParams.get("per_page") ?? "100");
    const page = Number(url.searchParams.get("page") ?? "1");
    const all = [...remote.artifacts.entries()]
      .filter(([key]) => key.split("/")[0] === runArtifactsMatch[1])
      .flatMap(([, list]) => list);
    return jsonResponse({
      total_count: all.length,
      artifacts: all
        .slice((page - 1) * perPage, page * perPage)
        .map((a) => ({ id: a.id, name: a.name, expired: a.expired ?? false })),
    });
  }
  const artifactZipMatch = /\/actions\/artifacts\/(\d+)\/zip$/.exec(path);
  if (artifactZipMatch && method === "GET") {
    const artifactId = Number(artifactZipMatch[1]);
    for (const list of remote.artifacts.values()) {
      const found = list.find((a) => a.id === artifactId);
      if (found) {
        return new Response(found.zip.slice().buffer as ArrayBuffer, {
          status: 200,
          headers: { "content-type": "application/zip", "content-length": String(found.zip.length) },
        });
      }
    }
    return notFound();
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
    // Like GitHub's tag list: each entry's commit.sha is already peeled
    // (an annotated tag resolves through its tag object to the commit).
    const perPage = Number(url.searchParams.get("per_page") ?? "100");
    const page = Number(url.searchParams.get("page") ?? "1");
    const entries = [...remote.refs.entries()].map(([name, object]) => ({
      name,
      commit: { sha: object.type === "tag" ? (remote.tagObjects.get(object.sha) ?? object.sha) : object.sha },
    }));
    return jsonResponse(entries.slice((page - 1) * perPage, page * perPage));
  }
  if (method === "POST" && path.endsWith("/git/tags")) {
    remote.tagObjectSeq += 1;
    const sha = remote.tagObjectSeq === 1 ? "tagobj-created" : `tagobj-created-${remote.tagObjectSeq}`;
    remote.tagObjects.set(sha, String(body.object ?? ""));
    remote.tagMessages.set(sha, String(body.message ?? ""));
    remote.events.push({ kind: "tag-object", detail: String(body.tag ?? "") });
    return jsonResponse({ sha }, 201);
  }
  if (method === "POST" && path.endsWith("/git/refs")) {
    const refName = String(body.ref ?? "");
    const version = refName.replace("refs/tags/", "");
    if (remote.refCreateRace) {
      const winner = remote.refCreateRace();
      remote.refCreateRace = null;
      if (winner) {
        remote.refs.set(version, winner);
        return jsonResponse({ message: "Reference already exists" }, 422);
      }
    }
    if (remote.refs.has(version)) return jsonResponse({ message: "Reference already exists" }, 422);
    remote.refs.set(version, { sha: String(body.sha ?? ""), type: "tag" });
    remote.events.push({ kind: "tag-ref", detail: version });
    remote.onRefCreated?.();
    return jsonResponse({}, 201);
  }
  const releaseByTagMatch = /\/releases\/tags\/(.+)$/.exec(path);
  if (method === "GET" && releaseByTagMatch) {
    const release = remote.releases.get(decodeURIComponent(releaseByTagMatch[1]!));
    // Like GitHub, the by-tag lookup only sees published releases.
    return release && !release.draft ? jsonResponse(release) : notFound();
  }
  if (path.endsWith("/releases") && method === "GET") {
    if (remote.releaseListHtmlAfterOkCalls) {
      const priorListGets =
        remote.calls.filter((call) => call.method === "GET" && call.url.includes("/releases?per_page=")).length - 1;
      if (priorListGets >= remote.releaseListHtmlAfterOkCalls.okCalls) {
        return new Response(remote.releaseListHtmlAfterOkCalls.body, {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
    }
    const perPage = Number(url.searchParams.get("per_page") ?? "100");
    const page = Number(url.searchParams.get("page") ?? "1");
    if (remote.releaseListScript) {
      if (page === 1) {
        const index = remote.releaseListScriptIndex ?? 0;
        const scripted = index < remote.releaseListScript.length ? remote.releaseListScript[index] : null;
        remote.releaseListScriptIndex = index + 1;
        remote.releaseListScriptActive = scripted ?? undefined;
      }
    }
    const entries: Array<{ tag_name: string; draft: boolean }> = remote.releaseListScriptActive ?? [
      ...remote.releases.values(),
    ];
    return jsonResponse(entries.slice((page - 1) * perPage, page * perPage));
  }
  if (path.endsWith("/releases") && method === "POST") {
    if (remote.releaseCreateError) {
      return new Response(remote.releaseCreateError.body, { status: remote.releaseCreateError.status });
    }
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
