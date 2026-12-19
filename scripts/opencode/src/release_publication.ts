/**
 * GitHub tag/Release publication (split out of `release.ts`): the API client
 * behind immutable annotated tags, the independent readback that binds a
 * published release to one exact SHA, and the gate binding that ties a
 * publication to the exact digests an eval ran.
 */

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

export function createGitHubReleaseClient(opts: {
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
      // Status + byte length only: the raw body must never ride an error
      // message into a diagnostic that a shell later renders.
      throw new Error(`GitHub API GET /git/tags/${refSha} → ${tagObj.status} (${tagObj.text.length} bytes)`);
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
