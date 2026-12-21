/**
 * GitHub tag/Release publication (split out of `release.ts`): the API client
 * behind immutable annotated tags, the independent readback that binds a
 * published release to one exact SHA, and the gate binding that ties a
 * publication to the exact digests an eval ran.
 */

import { SafeDetailError } from "./safe_detail.ts";
import { parseVersionTag } from "./semver.ts";

interface GitHubRefObject {
  sha?: string;
  type?: string;
  url?: string;
}

export interface GitHubRef {
  ref?: string;
  object?: GitHubRefObject;
}

interface GitHubTagObject {
  sha?: string;
  tag?: string;
  message?: string;
  object?: GitHubRefObject;
}

/**
 * A forge-supplied object SHA, echoed into diagnostics only in the
 * 40-hex shape a real commit/tag object carries; anything else
 * collapses to a fixed placeholder so a hostile or proxied API
 * response cannot smuggle markup into a hold report through a
 * ref/tag-object field.
 */
export function safeShaEcho(value: string): string {
  const trimmed = value.trim();
  return /^[0-9a-f]{40}$/i.test(trimmed) ? trimmed : "(invalid)";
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
  tagObject: (refSha: string, refType: string) => Promise<{ peeledSha: string; message: string | null }>;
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
      throw new SafeDetailError(
        `GitHub API 403 ${method} ${path}. The default Actions token cannot write tags/releases. Do not add a PAT; fix token permissions.`
      );
    }
    return { status: res.status, text };
  }

  async function tagObject(refSha: string, refType: string): Promise<{ peeledSha: string; message: string | null }> {
    if (refType !== "tag") return { peeledSha: refSha, message: null };
    const tagObj = await request("GET", `/git/tags/${encodeURIComponent(refSha)}`);
    if (tagObj.status !== 200) {
      // Status + byte length only: the raw body must never ride an error
      // message into a diagnostic that a shell later renders, and the
      // forge-supplied refSha is echoed only as a validated SHA.
      throw new SafeDetailError(
        `GitHub API GET /git/tags/${safeShaEcho(refSha)} → ${tagObj.status} (${tagObj.text.length} bytes)`
      );
    }
    let parsed: GitHubTagObject;
    try {
      parsed = JSON.parse(tagObj.text) as GitHubTagObject;
    } catch {
      throw new SafeDetailError(`GitHub API GET /git/tags/${safeShaEcho(refSha)} returned invalid JSON`);
    }
    const peeled = parsed.object?.sha ?? "";
    if (!peeled) throw new SafeDetailError(`GitHub tag object ${safeShaEcho(refSha)} is missing peeled commit`);
    return { peeledSha: peeled, message: typeof parsed.message === "string" ? parsed.message : null };
  }

  async function peeledCommit(refSha: string, refType: string): Promise<string> {
    return (await tagObject(refSha, refType)).peeledSha;
  }

  return { request, peeledCommit, tagObject };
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
    throw new SafeDetailError(
      `publication readback failed: GitHub ref tags/${opts.version} → ${ref.status} (${ref.text.length} bytes, expected a tag resolving to ${safeShaEcho(opts.sha)})`
    );
  }
  let parsedRef: GitHubRef;
  try {
    parsedRef = JSON.parse(ref.text) as GitHubRef;
  } catch {
    throw new SafeDetailError(`publication readback failed: GitHub ref tags/${opts.version} returned invalid JSON`);
  }
  const refSha = parsedRef.object?.sha ?? "";
  const refType = parsedRef.object?.type ?? "";
  if (!refSha) {
    throw new SafeDetailError(`publication readback failed: GitHub ref tags/${opts.version} is missing object sha`);
  }
  let peeled: string;
  try {
    peeled = await peeledCommit(refSha, refType);
  } catch (error) {
    // A tagged producer detail keeps its fixed wording; any other
    // caught error is raw remote/fetch text and collapses to a byte
    // count instead of riding the peel detail into the report.
    if (error instanceof SafeDetailError) {
      throw new SafeDetailError(
        `publication readback failed: cannot peel GitHub ref tags/${opts.version}: ${error.message}`
      );
    }
    const raw = error instanceof Error ? error.message : String(error);
    throw new SafeDetailError(
      `publication readback failed: cannot peel GitHub ref tags/${opts.version} (${new TextEncoder().encode(raw).byteLength} bytes)`
    );
  }
  if (peeled.trim().toLowerCase() !== expectedSha) {
    throw new SafeDetailError(
      `publication readback mismatch: tag ${opts.version} resolves to ${safeShaEcho(peeled)}, expected gate target ${safeShaEcho(opts.sha)}`
    );
  }
  const release = await request("GET", `/releases/tags/${encodeURIComponent(opts.version)}`);
  if (release.status !== 200) {
    throw new SafeDetailError(
      `publication readback failed: GitHub Release for tag ${opts.version} → ${release.status} (${release.text.length} bytes)`
    );
  }
  let parsedRelease: { tag_name?: string; draft?: boolean };
  try {
    parsedRelease = JSON.parse(release.text) as { tag_name?: string; draft?: boolean };
  } catch {
    throw new SafeDetailError(
      `publication readback failed: GitHub Release for tag ${opts.version} returned invalid JSON`
    );
  }
  if (parsedRelease.tag_name !== opts.version) {
    // Echo the remote tag_name only as a plain version tag: quoting it
    // verbatim would ride remote text into publication diagnostics.
    const remoteTag =
      typeof parsedRelease.tag_name === "string" && parseVersionTag(parsedRelease.tag_name)
        ? parsedRelease.tag_name
        : "(not a version tag)";
    throw new SafeDetailError(`publication readback mismatch: GitHub Release tag_name ${remoteTag} != ${opts.version}`);
  }
  if (parsedRelease.draft !== false) {
    throw new SafeDetailError(
      `publication readback mismatch: GitHub Release for ${opts.version} is not published (draft is not false)`
    );
  }
  return { version: opts.version, sha: peeled, tagName: parsedRelease.tag_name };
}

export {
  formatReleaseTagMessage,
  highestPublishedReleaseVersion,
  listPublishedReleaseVersions,
  parseReleaseTagTuple,
  type ReleaseTagTuple,
} from "./release_receipt.ts";

import { createPublishedGitHubRelease, reserveReleaseTag } from "./release_receipt.ts";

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
  tagMessage?: string;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}): Promise<{ tagCreated: boolean; releaseCreated: boolean }> {
  const reserved = await reserveReleaseTag({
    apiUrl: opts.apiUrl,
    token: opts.token,
    owner: opts.owner,
    repo: opts.repo,
    sha: opts.sha,
    version: opts.version,
    message: opts.tagMessage,
    fetchImpl: opts.fetchImpl,
  });
  const created = await createPublishedGitHubRelease({
    apiUrl: opts.apiUrl,
    token: opts.token,
    owner: opts.owner,
    repo: opts.repo,
    version: opts.version,
    body: opts.body,
    makeLatest: opts.makeLatest,
    skipMissingRelease: opts.skipMissingRelease,
    targetCommitish: reserved.tagCreated ? opts.sha : undefined,
    fetchImpl: opts.fetchImpl,
  });
  return { tagCreated: reserved.tagCreated, releaseCreated: created.releaseCreated };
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
  if (!parseVersionTag(version)) {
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
