/**
 * GitHub tag/Release publication (split out of `release.ts`): the API client
 * behind immutable annotated tags, the independent readback that binds a
 * published release to one exact SHA, and the gate binding that ties a
 * publication to the exact digests an eval ran.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

interface GitHubRefObject {
  sha?: string;
  type?: string;
  url?: string;
}

interface GitHubRef {
  ref?: string;
  object?: GitHubRefObject;
}

interface GitHubTagObject {
  sha?: string;
  tag?: string;
  object?: GitHubRefObject;
}

function createGitHubReleaseClient(opts: {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}): {
  request: (method: string, path: string, body?: unknown) => Promise<{ status: number; text: string }>;
  peeledCommit: (refSha: string, refType: string) => Promise<string>;
} {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = `${opts.apiUrl.replace(/\/+$/, "")}/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}`;
  const headers = {
    Authorization: `Bearer ${opts.token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "jumi",
  };

  async function request(method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text().catch(() => "");
    if (res.status === 403) {
      throw new Error(
        `GitHub API 403 ${method} ${path}. The default Actions token cannot write tags/releases. Do not add a PAT; fix token permissions.`
      );
    }
    return { status: res.status, text };
  }

  async function peeledCommit(refSha: string, refType: string): Promise<string> {
    if (refType !== "tag") return refSha;
    const tagObj = await request("GET", `/git/tags/${refSha}`);
    if (tagObj.status !== 200) {
      throw new Error(`GitHub API GET /git/tags/${refSha} → ${tagObj.status}: ${tagObj.text}`);
    }
    const parsed = JSON.parse(tagObj.text) as GitHubTagObject;
    const peeled = parsed.object?.sha ?? "";
    if (!peeled) throw new Error(`GitHub tag object ${refSha} is missing peeled commit`);
    return peeled;
  }

  return { request, peeledCommit };
}

/**
 * Independent readback of a published release: re-read the exact tag ref,
 * peel annotated tags, and require a non-draft GitHub Release for that exact
 * tag. Throws a distinct readback error when the ref or Release is absent,
 * resolves to another SHA, or names another tag — a publisher no-op (or an
 * unrelated backfill) never satisfies this.
 */
export async function verifyPublishedGitHubRelease(opts: {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  sha: string;
  version: string;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}): Promise<{ version: string; sha: string; tagName: string }> {
  const { request, peeledCommit } = createGitHubReleaseClient(opts);
  const expectedSha = opts.sha.trim().toLowerCase();
  const refPath = `/git/ref/tags/${encodeURIComponent(opts.version)}`;
  const ref = await request("GET", refPath);
  if (ref.status !== 200) {
    throw new Error(
      `publication readback failed: GitHub ref tags/${opts.version} → ${ref.status} (expected a tag resolving to ${opts.sha}): ${ref.text}`
    );
  }
  const parsedRef = JSON.parse(ref.text) as GitHubRef;
  const refSha = parsedRef.object?.sha ?? "";
  const refType = parsedRef.object?.type ?? "";
  if (!refSha) {
    throw new Error(`publication readback failed: GitHub ref tags/${opts.version} is missing object sha`);
  }
  let peeled: string;
  try {
    peeled = await peeledCommit(refSha, refType);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`publication readback failed: cannot peel GitHub ref tags/${opts.version}: ${detail}`);
  }
  if (peeled.trim().toLowerCase() !== expectedSha) {
    throw new Error(
      `publication readback mismatch: tag ${opts.version} resolves to ${peeled}, expected gate target ${opts.sha}`
    );
  }
  const release = await request("GET", `/releases/tags/${encodeURIComponent(opts.version)}`);
  if (release.status !== 200) {
    throw new Error(
      `publication readback failed: GitHub Release for tag ${opts.version} → ${release.status}: ${release.text}`
    );
  }
  const parsedRelease = JSON.parse(release.text) as { tag_name?: string; draft?: boolean };
  if (parsedRelease.tag_name !== opts.version) {
    throw new Error(
      `publication readback mismatch: GitHub Release tag_name ${JSON.stringify(parsedRelease.tag_name ?? null)} != ${opts.version}`
    );
  }
  if (parsedRelease.draft !== false) {
    throw new Error(
      `publication readback mismatch: GitHub Release for ${opts.version} is not published (draft=${JSON.stringify(parsedRelease.draft ?? null)})`
    );
  }
  return { version: opts.version, sha: peeled, tagName: parsedRelease.tag_name };
}

export async function publishGitHubRelease(opts: {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  sha: string;
  version: string;
  body: string;
  makeLatest?: boolean;
  skipMissingRelease?: boolean;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}): Promise<{ tagCreated: boolean; releaseCreated: boolean }> {
  const { request, peeledCommit } = createGitHubReleaseClient(opts);

  const refPath = `/git/ref/tags/${encodeURIComponent(opts.version)}`;
  const existingRef = await request("GET", refPath);
  let tagCreated = false;
  if (existingRef.status === 200) {
    const parsed = JSON.parse(existingRef.text) as GitHubRef;
    const refSha = parsed.object?.sha ?? "";
    const refType = parsed.object?.type ?? "";
    if (!refSha) throw new Error(`GitHub ref tags/${opts.version} is missing object sha`);
    const peeled = await peeledCommit(refSha, refType);
    if (peeled !== opts.sha) {
      throw new Error(`Refusing to move immutable tag ${opts.version} from ${peeled} to ${opts.sha}`);
    }
  } else if (existingRef.status === 404) {
    const tagObj = await request("POST", "/git/tags", {
      tag: opts.version,
      message: opts.version,
      object: opts.sha,
      type: "commit",
    });
    if (tagObj.status !== 200 && tagObj.status !== 201) {
      throw new Error(`GitHub API POST /git/tags → ${tagObj.status}: ${tagObj.text}`);
    }
    const parsedTag = JSON.parse(tagObj.text) as { sha?: string };
    const tagObjectSha = parsedTag.sha ?? "";
    if (!tagObjectSha) throw new Error("GitHub API POST /git/tags did not return a tag object sha");
    const ref = await request("POST", "/git/refs", {
      ref: `refs/tags/${opts.version}`,
      sha: tagObjectSha,
    });
    if (ref.status === 200 || ref.status === 201) {
      tagCreated = true;
    } else if (ref.status === 422) {
      const retry = await request("GET", refPath);
      if (retry.status !== 200) {
        throw new Error(`GitHub API POST /git/refs → ${ref.status}: ${ref.text}`);
      }
      const reparsed = JSON.parse(retry.text) as GitHubRef;
      const retrySha = reparsed.object?.sha ?? "";
      const retryType = reparsed.object?.type ?? "";
      if (!retrySha) throw new Error(`GitHub ref tags/${opts.version} is missing object sha`);
      const peeled = await peeledCommit(retrySha, retryType);
      if (peeled !== opts.sha) {
        throw new Error(`Refusing to move immutable tag ${opts.version} from ${peeled} to ${opts.sha}`);
      }
    } else {
      throw new Error(`GitHub API POST /git/refs → ${ref.status}: ${ref.text}`);
    }
  } else {
    throw new Error(`GitHub API GET ${refPath} → ${existingRef.status}: ${existingRef.text}`);
  }

  const existingRelease = await request("GET", `/releases/tags/${encodeURIComponent(opts.version)}`);
  if (existingRelease.status === 200) {
    return { tagCreated, releaseCreated: false };
  }
  if (existingRelease.status !== 404) {
    throw new Error(
      `GitHub API GET /releases/tags/${opts.version} → ${existingRelease.status}: ${existingRelease.text}`
    );
  }
  const createdRelease = await request("POST", "/releases", {
    tag_name: opts.version,
    ...(tagCreated ? { target_commitish: opts.sha } : {}),
    name: opts.version,
    body: opts.body,
    draft: false,
    prerelease: false,
    generate_release_notes: false,
    make_latest: opts.makeLatest === false ? "false" : "true",
  });
  if (createdRelease.status === 404 && opts.skipMissingRelease) {
    return { tagCreated, releaseCreated: false };
  }
  if (createdRelease.status !== 200 && createdRelease.status !== 201) {
    throw new Error(`GitHub API POST /releases → ${createdRelease.status}: ${createdRelease.text}`);
  }
  return { tagCreated, releaseCreated: true };
}

/** Digest shape the gate outputs and the registry promotes (`sha256:` + 64 hex). */
export const PROMOTE_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/**
 * Bind a publication to the gate: the exact target SHA and version must be
 * well-formed, and the candidates re-read at publish time must carry the
 * exact digests the evals ran (never a rebuilt or substituted image). A
 * mismatch fails before any registry ref or GitHub tag moves.
 */
export function validateGatePublicationBinding(opts: {
  targetSha: string;
  version: string;
  reviewerDigest: string;
  workerDigest: string;
  reviewerCandidateDigest: string;
  workerCandidateDigest: string;
}): { ok: true } | { ok: false; reason: "missing-candidate" | "version-mismatch"; detail: string } {
  const sha = opts.targetSha.trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    return {
      ok: false,
      reason: "version-mismatch",
      detail: `target SHA ${JSON.stringify(opts.targetSha)} is not a full commit SHA`,
    };
  }
  const version = opts.version.trim();
  if (!/^v\d+\.\d+\.\d+$/.test(version)) {
    return {
      ok: false,
      reason: "version-mismatch",
      detail: `version ${JSON.stringify(opts.version)} is not a vX.Y.Z tag`,
    };
  }
  for (const [name, testedDigest, candidateDigest] of [
    ["reviewer", opts.reviewerDigest, opts.reviewerCandidateDigest],
    ["worker", opts.workerDigest, opts.workerCandidateDigest],
  ] as const) {
    const tested = testedDigest.trim();
    if (!PROMOTE_DIGEST_RE.test(tested)) {
      return {
        ok: false,
        reason: "missing-candidate",
        detail: `${name} tested digest ${JSON.stringify(testedDigest)} is not sha256:<64 hex>`,
      };
    }
    if (candidateDigest.trim() !== tested) {
      return {
        ok: false,
        reason: "version-mismatch",
        detail: `${name} candidate digest ${candidateDigest.trim()} != tested digest ${tested} for ${sha}`,
      };
    }
  }
  return { ok: true };
}

export interface ImagetoolsResult {
  status: number;
  stdout: string;
  stderr: string;
}

export type VersionDestinationState =
  { kind: "absent" } | { kind: "present"; digests: string[] } | { kind: "indeterminate"; detail: string };

function imagetoolsDetail(result: ImagetoolsResult): string {
  const detail = `${result.stdout}\n${result.stderr}`.trim();
  return detail || `imagetools exited ${result.status} with no output`;
}

const NOT_FOUND_INDICATOR_RE = /not found|manifest unknown|MANIFEST_UNKNOWN|no such manifest|name unknown|\b404\b/i;
const MANIFEST_NOT_FOUND_CODE_RE = /manifest unknown|MANIFEST_UNKNOWN|no such manifest|name unknown/i;
// An auth/token, permission, or intermediary failure anywhere in the error
// makes the whole response ambiguous, even when it also carries a 404 or
// not-found phrase: only a definite not-found for the exact destination
// manifest may authorize a create.
const AMBIGUOUS_INSPECT_RE = /token|auth|bearer|denied|credential|proxy|\b401\b|\b403\b/i;

/**
 * Whether a failed inspect proves the exact destination manifest absent:
 * a not-found indicator tied to the destination itself (its full version
 * ref in the error, or the registry's `/v2/<repo>/manifests/<tag>` URL),
 * with no auth/intermediary ambiguity in the detail. A bare
 * `404`/"not found" (e.g. from an auth token endpoint) proves nothing
 * about the destination manifest and stays indeterminate. The anchored
 * shapes are the ones buildx's resolver surfaces for a missing manifest:
 * the containerd resolver returns the registry response as
 * `Head "https://<registry>/v2/<repo>/manifests/<tag>": 404 Not Found`,
 * and the OCI distribution spec defines the `MANIFEST_UNKNOWN` error code
 * for a manifest that does not exist.
 */
function isDefiniteManifestAbsent(detail: string, versionTag?: string): boolean {
  if (AMBIGUOUS_INSPECT_RE.test(detail)) return false;
  if (versionTag) {
    if (detail.includes(versionTag) && NOT_FOUND_INDICATOR_RE.test(detail)) return true;
    const slash = versionTag.indexOf("/");
    const colon = versionTag.lastIndexOf(":");
    if (slash > 0 && colon > slash) {
      const registry = versionTag.slice(0, slash);
      const repo = versionTag.slice(slash + 1, colon);
      const tag = versionTag.slice(colon + 1);
      if (
        repo &&
        tag &&
        detail.includes(`${registry}/v2/${repo}/manifests/${tag}`) &&
        NOT_FOUND_INDICATOR_RE.test(detail)
      ) {
        return true;
      }
    }
    return false;
  }
  return (
    (/\/v2\/\S+\/manifests\/\S+/.test(detail) && NOT_FOUND_INDICATOR_RE.test(detail)) ||
    MANIFEST_NOT_FOUND_CODE_RE.test(detail)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Digest of one direct (non-index) manifest from its `--raw` bytes: per the
 * OCI image spec a manifest's digest is `sha256:` + hex of its exact bytes,
 * so hash stdout after stripping the single trailing newline a framing
 * layer may add (registry manifest bytes themselves end in `}`).
 */
function directManifestDigest(stdout: string): string {
  const bytes = stdout.replace(/\r?\n$/, "");
  return `sha256:${createHash("sha256").update(bytes, "utf8").digest("hex")}`;
}

/**
 * Digests proven to be an index's linux/amd64 images, or `null` when any
 * child lacks a valid digest or a complete `platform.{os,architecture}` —
 * incomplete evidence must never count as an exact match. Per the OCI
 * image spec an index child carries `digest` and, for platform-specific
 * manifests, `platform.os` / `platform.architecture`.
 */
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
 * Classify one `docker buildx imagetools inspect --raw <ref>` run for a
 * version destination. Fail closed: only a definite not-found for the exact
 * destination manifest is "absent" (see `isDefiniteManifestAbsent`), and a
 * successful inspect whose stdout is not the structured manifest JSON is
 * indeterminate (never a guess). Evidence for the parsed shapes: buildx
 * upstream (`commands/imagetools/inspect.go`) implements `--raw` by writing
 * the resolved manifest bytes to stdout, and the OCI image spec defines an
 * image index by its `manifests[]` entries (`digest`,
 * `platform.{os,architecture}`) and a manifest digest as the sha256 of its
 * exact bytes. The human-readable summary format is deliberately not
 * parsed, so a summary-format change cannot misclassify a destination. A
 * present direct manifest contributes its computed digest. A present image
 * index contributes only the digests proven to be its linux/amd64 images
 * (every child needs a valid digest and a complete platform object), so a
 * tested digest listed under another platform — or carried by an index
 * whose platform evidence is missing — never counts as an exact match.
 * Pass `versionTag` (the promotion path always does) to anchor the
 * not-found evidence to the exact destination ref.
 */
export function parseVersionDestinationInspect(result: ImagetoolsResult, versionTag?: string): VersionDestinationState {
  if (result.status === 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      return {
        kind: "indeterminate",
        detail: `inspect --raw output is not manifest JSON: ${imagetoolsDetail(result)}`,
      };
    }
    if (!isRecord(parsed)) {
      return {
        kind: "indeterminate",
        detail: `inspect --raw output is not a manifest object: ${imagetoolsDetail(result)}`,
      };
    }
    if (Array.isArray(parsed.manifests)) {
      if (parsed.manifests.length === 0) {
        return {
          kind: "indeterminate",
          detail: `inspect --raw output is an index with no child manifests: ${imagetoolsDetail(result)}`,
        };
      }
      const digests = linuxAmd64ChildDigests(parsed.manifests);
      if (digests === null) {
        return {
          kind: "indeterminate",
          detail:
            `inspect --raw output is an index with incomplete child evidence ` +
            `(every child needs a valid digest and platform.os/architecture): ${imagetoolsDetail(result)}`,
        };
      }
      return { kind: "present", digests };
    }
    if ("config" in parsed || "layers" in parsed || parsed.schemaVersion === 2) {
      return { kind: "present", digests: [directManifestDigest(result.stdout)] };
    }
    return {
      kind: "indeterminate",
      detail: `inspect --raw output is neither an index nor a manifest: ${imagetoolsDetail(result)}`,
    };
  }
  const detail = imagetoolsDetail(result);
  if (isDefiniteManifestAbsent(detail, versionTag)) {
    return { kind: "absent" };
  }
  return { kind: "indeterminate", detail };
}

function runImagetoolsDefault(args: string[]): ImagetoolsResult {
  try {
    const proc = spawnSync("docker", ["buildx", "imagetools", ...args], { encoding: "utf8" });
    return { status: proc.status ?? -1, stdout: proc.stdout ?? "", stderr: proc.stderr ?? "" };
  } catch (error) {
    return { status: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}

export interface VersionPromotionTarget {
  digest: string;
  source: string;
  versionTag: string;
}

export type VersionPromotionAction = "created" | "skipped-exact";

/**
 * Preflight both version destinations, then create only the confirmed-absent
 * ones from the exact tested digests. Both tested sources and both
 * destinations are inspected with `imagetools inspect --raw` (and classified
 * against their tested digest) before either `imagetools create` runs, so a
 * conflicting or indeterminate destination — or an unreadable
 * source — fails with zero registry writes instead of leaving one image
 * promoted under a version the other image (or the GitHub release) does not
 * share. An exact match — a direct manifest with the tested digest, or an
 * image index whose single linux/amd64 child is the tested digest — is
 * left untouched, which is what makes a retry after a partial create safe;
 * an index that carries the tested digest only under another platform, or
 * several linux/amd64 images, is conflicting/ambiguous evidence and fails
 * before either ref is written.
 */
export function promoteVersionRefs(opts: {
  reviewer: VersionPromotionTarget;
  worker: VersionPromotionTarget;
  runImagetools?: (args: string[]) => ImagetoolsResult;
}): { reviewer: { action: VersionPromotionAction }; worker: { action: VersionPromotionAction } } {
  const run = opts.runImagetools ?? runImagetoolsDefault;
  const entries = [
    ["reviewer", opts.reviewer],
    ["worker", opts.worker],
  ] as const;
  const plans = entries.map(([name, target]) => {
    if (!PROMOTE_DIGEST_RE.test(target.digest)) {
      throw new Error(
        `refusing version promotion: ${name} digest ${JSON.stringify(target.digest)} is not sha256:<64 hex>`
      );
    }
    const source = run(["inspect", "--raw", target.source]);
    if (source.status !== 0) {
      throw new Error(
        `refusing version promotion: ${name} source ${target.source} is unreadable: ${imagetoolsDetail(source)}`
      );
    }
    return {
      name,
      target,
      state: parseVersionDestinationInspect(run(["inspect", "--raw", target.versionTag]), target.versionTag),
    };
  });
  for (const { name, target, state } of plans) {
    if (state.kind === "indeterminate") {
      throw new Error(
        `refusing version promotion: ${name} destination ${target.versionTag} is indeterminate (expected absent or tested digest ${target.digest}): ${state.detail}`
      );
    }
    if (state.kind === "present" && state.digests.includes(target.digest) && state.digests.length > 1) {
      throw new Error(
        `refusing version promotion: ${name} destination ${target.versionTag} is ambiguous: index carries multiple linux/amd64 images (${state.digests.join(", ")}), expected exactly the tested digest ${target.digest}`
      );
    }
    if (state.kind === "present" && !state.digests.includes(target.digest)) {
      const pointedAt = state.digests.length > 0 ? state.digests.join(", ") : "an index with no linux/amd64 image";
      throw new Error(
        `refusing version promotion: ${name} destination ${target.versionTag} already points at ${pointedAt}, not tested digest ${target.digest}`
      );
    }
  }
  const actions = {} as Record<string, VersionPromotionAction>;
  for (const { name, target, state } of plans) {
    if (state.kind === "present") {
      actions[name] = "skipped-exact";
      continue;
    }
    const created = run(["create", "--tag", target.versionTag, target.source]);
    if (created.status !== 0) {
      throw new Error(
        `version promotion failed for ${name} ${target.versionTag} from ${target.source}: ${imagetoolsDetail(created)}`
      );
    }
    actions[name] = "created";
  }
  return {
    reviewer: { action: actions.reviewer! },
    worker: { action: actions.worker! },
  };
}
