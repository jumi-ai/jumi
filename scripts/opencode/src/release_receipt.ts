/**
 * Reserved-tag tuple, tag reservation, Release receipt, and the
 * highest-published-release pick for nightly publication (steps 2 and
 * 5). Split out of `release_publication.ts` by the file-size ratchet;
 * the GitHub client and independent readback stay there.
 */

import { createGitHubReleaseClient, type GitHubRef, PROMOTE_DIGEST_RE, safeShaEcho } from "./release_publication.ts";
import { SafeDetailError } from "./safe_detail.ts";
import { compareVersions, parseVersionTag } from "./semver.ts";

/** Machine-readable tuple carried in the reserved annotated tag's message. */
export interface ReleaseTagTuple {
  version: string;
  sha: string;
  reviewerDigest: string;
  workerDigest: string;
  runId: string;
  attempt: string;
  overrideActor?: string;
  overrideReason?: string;
}

const RELEASE_TAG_TUPLE_PREFIX = "jumi-release-tuple: ";

function flattenTupleText(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

/** Annotated-tag message reserving a version: version, SHA, both tested digests, run + attempt, and any override actor/reason. */
export function formatReleaseTagMessage(tuple: ReleaseTagTuple): string {
  const payload: Record<string, string> = {
    version: tuple.version.trim(),
    sha: tuple.sha.trim().toLowerCase(),
    reviewerDigest: tuple.reviewerDigest.trim(),
    workerDigest: tuple.workerDigest.trim(),
    runId: flattenTupleText(tuple.runId),
    attempt: flattenTupleText(tuple.attempt),
  };
  if (tuple.overrideActor?.trim()) payload.overrideActor = flattenTupleText(tuple.overrideActor);
  if (tuple.overrideReason?.trim()) payload.overrideReason = flattenTupleText(tuple.overrideReason);
  return `${tuple.version.trim()}\n\n${RELEASE_TAG_TUPLE_PREFIX}${JSON.stringify(payload)}\n`;
}

/** Parse the tuple line from an annotated tag message; null for legacy/plain messages or malformed payloads. */
export function parseReleaseTagTuple(message: string | null | undefined): ReleaseTagTuple | null {
  if (!message) return null;
  const line = message.split(/\r?\n/).find((entry) => entry.startsWith(RELEASE_TAG_TUPLE_PREFIX));
  if (!line) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice(RELEASE_TAG_TUPLE_PREFIX.length));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const version = typeof record.version === "string" ? record.version.trim() : "";
  const sha = typeof record.sha === "string" ? record.sha.trim().toLowerCase() : "";
  const reviewerDigest = typeof record.reviewerDigest === "string" ? record.reviewerDigest.trim() : "";
  const workerDigest = typeof record.workerDigest === "string" ? record.workerDigest.trim() : "";
  const runId = typeof record.runId === "string" ? record.runId.trim() : "";
  const attempt =
    typeof record.attempt === "string" || typeof record.attempt === "number" ? String(record.attempt).trim() : "";
  if (
    !parseVersionTag(version) ||
    !/^[0-9a-f]{40}$/.test(sha) ||
    !PROMOTE_DIGEST_RE.test(reviewerDigest) ||
    !PROMOTE_DIGEST_RE.test(workerDigest) ||
    !runId ||
    !attempt
  ) {
    return null;
  }
  const tuple: ReleaseTagTuple = { version, sha, reviewerDigest, workerDigest, runId, attempt };
  if (typeof record.overrideActor === "string" && record.overrideActor.trim()) {
    tuple.overrideActor = record.overrideActor.trim();
  }
  if (typeof record.overrideReason === "string" && record.overrideReason.trim()) {
    tuple.overrideReason = record.overrideReason.trim();
  }
  return tuple;
}

/** The reservation criteria: same version, same commit, same tested digests (run/attempt may differ on a lost create race). */
function releaseTagTupleMatches(tuple: ReleaseTagTuple | null, expected: ReleaseTagTuple): boolean {
  return (
    tuple !== null &&
    tuple.version === expected.version.trim() &&
    tuple.sha === expected.sha.trim().toLowerCase() &&
    tuple.reviewerDigest === expected.reviewerDigest.trim() &&
    tuple.workerDigest === expected.workerDigest.trim()
  );
}

function describeParsedTuple(tuple: ReleaseTagTuple | null): string {
  if (!tuple) return "no machine-readable jumi-release-tuple";
  // Run/attempt are caller-supplied tag text: echo them only in the
  // numeric shape a real workflow run carries, never verbatim (the
  // conflict message can reach a hold report).
  const run = /^\d+$/.test(tuple.runId) ? tuple.runId : "(invalid)";
  const attempt = /^\d+$/.test(tuple.attempt) ? tuple.attempt : "(invalid)";
  return `tuple version=${tuple.version} sha=${tuple.sha} reviewer=${tuple.reviewerDigest} worker=${tuple.workerDigest} run=${run} attempt=${attempt}`;
}

/** A remote-supplied tag name, echoed only when it is a plain version tag. */
function safeRemoteTagName(value: unknown): string {
  return typeof value === "string" && parseVersionTag(value) ? value : "(not a version tag)";
}

export interface ReserveReleaseTagResult {
  tagCreated: boolean;
  peeledSha: string;
  tuple: ReleaseTagTuple | null;
}

/**
 * Reserve `version` with an annotated tag on `sha` (publication step 2).
 * An existing ref (including a lost create race on POST /git/refs) is
 * accepted only when it peels to the same commit and — when
 * `expectedTuple` is given — carries the same version, SHA, and digests;
 * anything else stops with a `tag reserve conflict` error. The caller
 * holds its own pass for that exact tuple, so proceeding is legitimate.
 */
export async function reserveReleaseTag(opts: {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  sha: string;
  version: string;
  message?: string;
  expectedTuple?: ReleaseTagTuple;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}): Promise<ReserveReleaseTagResult> {
  const { request, tagObject } = createGitHubReleaseClient(opts);
  const version = opts.version.trim();
  const sha = opts.sha.trim().toLowerCase();
  const refPath = `/git/ref/tags/${encodeURIComponent(version)}`;

  const validateExisting = async (refSha: string, refType: string): Promise<ReserveReleaseTagResult> => {
    const { peeledSha, message } = await tagObject(refSha, refType);
    if (peeledSha.trim().toLowerCase() !== sha) {
      // Both SHAs are forge/caller text in an error that can reach a
      // hold report: echo only the validated 40-hex shape.
      throw new SafeDetailError(
        `tag reserve conflict: refusing to move immutable tag ${version} from ${safeShaEcho(peeledSha)} to ${safeShaEcho(opts.sha)}`
      );
    }
    const tuple = parseReleaseTagTuple(message);
    if (opts.expectedTuple && !releaseTagTupleMatches(tuple, opts.expectedTuple)) {
      throw new SafeDetailError(
        `tag reserve conflict: existing tag ${version} does not carry the bound tuple (${describeParsedTuple(tuple)}); ` +
          `expected version=${version} sha=${sha} reviewer=${opts.expectedTuple.reviewerDigest.trim()} worker=${opts.expectedTuple.workerDigest.trim()}`
      );
    }
    return { tagCreated: false, peeledSha, tuple };
  };

  const parseRef = (text: string): { refSha: string; refType: string } => {
    let parsed: GitHubRef;
    try {
      parsed = JSON.parse(text) as GitHubRef;
    } catch {
      throw new SafeDetailError(`GitHub ref tags/${version} returned invalid JSON`);
    }
    const refSha = parsed.object?.sha ?? "";
    const refType = parsed.object?.type ?? "";
    if (!refSha) throw new SafeDetailError(`GitHub ref tags/${version} is missing object sha`);
    return { refSha, refType };
  };

  const existingRef = await request("GET", refPath);
  if (existingRef.status === 200) {
    const { refSha, refType } = parseRef(existingRef.text);
    return validateExisting(refSha, refType);
  }
  if (existingRef.status !== 404) {
    throw new SafeDetailError(`GitHub API GET ${refPath} → ${existingRef.status} (${existingRef.text.length} bytes)`);
  }
  const tagObj = await request("POST", "/git/tags", {
    tag: version,
    message: opts.message ?? version,
    object: opts.sha,
    type: "commit",
  });
  if (tagObj.status !== 200 && tagObj.status !== 201) {
    throw new SafeDetailError(`GitHub API POST /git/tags → ${tagObj.status} (${tagObj.text.length} bytes)`);
  }
  let parsedTag: { sha?: string };
  try {
    parsedTag = JSON.parse(tagObj.text) as { sha?: string };
  } catch {
    throw new SafeDetailError("GitHub API POST /git/tags returned invalid JSON");
  }
  const tagObjectSha = parsedTag.sha ?? "";
  if (!tagObjectSha) throw new SafeDetailError("GitHub API POST /git/tags did not return a tag object sha");
  const ref = await request("POST", "/git/refs", { ref: `refs/tags/${version}`, sha: tagObjectSha });
  if (ref.status === 200 || ref.status === 201) {
    return {
      tagCreated: true,
      peeledSha: sha,
      tuple: opts.expectedTuple ?? parseReleaseTagTuple(opts.message ?? null),
    };
  }
  if (ref.status === 422) {
    const retry = await request("GET", refPath);
    if (retry.status !== 200) {
      throw new SafeDetailError(`GitHub API POST /git/refs → ${ref.status} (${ref.text.length} bytes)`);
    }
    const { refSha, refType } = parseRef(retry.text);
    return validateExisting(refSha, refType);
  }
  throw new SafeDetailError(`GitHub API POST /git/refs → ${ref.status} (${ref.text.length} bytes)`);
}

/**
 * Create the published GitHub Release for an already-reserved tag
 * (publication step 5). An existing published Release for the exact tag
 * is left untouched — unless `expectedReleaseDigests` is given, in which
 * case its recorded body must carry each `image@digest` before it counts
 * as the receipt (a Release recording other bytes is a hold, never a
 * silent receipt). A draft in the slot fails closed. `body` may be lazy:
 * it is only built when a Release actually has to be created, so a
 * resume that finds the receipt never rebuilds the notes.
 */
export async function createPublishedGitHubRelease(opts: {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  version: string;
  body: string | (() => string | Promise<string>);
  makeLatest?: boolean;
  targetCommitish?: string;
  skipMissingRelease?: boolean;
  expectedReleaseDigests?: Array<{ side: string; image: string; digest: string }>;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}): Promise<{ releaseCreated: boolean }> {
  const { request } = createGitHubReleaseClient(opts);
  const version = opts.version.trim();
  const existingRelease = await request("GET", `/releases/tags/${encodeURIComponent(version)}`);
  if (existingRelease.status === 200) {
    let parsed: { tag_name?: unknown; draft?: unknown };
    try {
      parsed = JSON.parse(existingRelease.text) as { tag_name?: unknown; draft?: unknown };
    } catch {
      throw new SafeDetailError(`GitHub API GET /releases/tags/${version} returned invalid JSON`);
    }
    if (parsed.tag_name !== undefined && parsed.tag_name !== version) {
      throw new SafeDetailError(
        `GitHub Release for ${version} names tag ${safeRemoteTagName(parsed.tag_name)} instead; refusing to treat it as the receipt`
      );
    }
    if (parsed.draft === true) {
      throw new SafeDetailError(`a draft Release occupies ${version}; refusing to publish over it`);
    }
    if (opts.expectedReleaseDigests && opts.expectedReleaseDigests.length > 0) {
      const recordedBody = (parsed as { body?: unknown }).body;
      for (const expected of opts.expectedReleaseDigests) {
        const needle = `${expected.image}@${expected.digest}`;
        if (typeof recordedBody !== "string" || !recordedBody.includes(needle)) {
          throw new SafeDetailError(
            `existing Release for ${version} does not record ${expected.side} image ${needle}; refusing to treat it as the receipt`
          );
        }
      }
    }
    return { releaseCreated: false };
  }
  if (existingRelease.status !== 404) {
    throw new SafeDetailError(
      `GitHub API GET /releases/tags/${version} → ${existingRelease.status} (${existingRelease.text.length} bytes)`
    );
  }
  const createdRelease = await request("POST", "/releases", {
    tag_name: version,
    ...(opts.targetCommitish ? { target_commitish: opts.targetCommitish } : {}),
    name: version,
    body: typeof opts.body === "function" ? await opts.body() : opts.body,
    draft: false,
    prerelease: false,
    generate_release_notes: false,
    make_latest: opts.makeLatest === false ? "false" : "true",
  });
  if (createdRelease.status === 404 && opts.skipMissingRelease) {
    return { releaseCreated: false };
  }
  if (createdRelease.status !== 200 && createdRelease.status !== 201) {
    throw new SafeDetailError(
      `GitHub API POST /releases → ${createdRelease.status} (${createdRelease.text.length} bytes)`
    );
  }
  return { releaseCreated: true };
}

const RELEASE_LIST_MAX_PAGES = 100;

/**
 * Every published (non-draft) semver Release version, from the paginated
 * release list — never `/releases/latest`, whose pick is GitHub's own.
 * Throws on malformed or unbounded lists so callers fail closed.
 */
export async function listPublishedReleaseVersions(opts: {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}): Promise<string[]> {
  const { request } = createGitHubReleaseClient(opts);
  const versions: string[] = [];
  for (let page = 1; page <= RELEASE_LIST_MAX_PAGES; page += 1) {
    const list = await request("GET", `/releases?per_page=100&page=${page}`);
    if (list.status !== 200) {
      throw new SafeDetailError(`GitHub release list -> ${list.status} (${list.text.length} bytes)`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(list.text) as unknown;
    } catch {
      // Fixed wording only: a thrown SyntaxError quotes the remote
      // input, and this list feeds hold details on the finish path.
      throw new SafeDetailError("GitHub release list returned invalid JSON");
    }
    if (!Array.isArray(parsed)) throw new SafeDetailError("GitHub release list is not an array");
    for (const entry of parsed) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        throw new SafeDetailError("GitHub release list entry is malformed");
      }
      const record = entry as { tag_name?: unknown; draft?: unknown };
      if (typeof record.tag_name !== "string") throw new SafeDetailError("GitHub release list entry is malformed");
      if (record.draft === true) continue;
      if (parseVersionTag(record.tag_name)) versions.push(record.tag_name);
    }
    if (parsed.length < 100) return versions;
  }
  throw new SafeDetailError(`GitHub release list exceeds the searched pages (bound: ${RELEASE_LIST_MAX_PAGES} pages)`);
}

/** Highest published semver Release version from a paginated list, or null when none exists. */
export function highestPublishedReleaseVersion(versions: readonly string[]): string | null {
  let best: string | null = null;
  for (const version of versions) {
    if (!parseVersionTag(version)) continue;
    if (best === null || compareVersions(version, best) > 0) best = version;
  }
  return best;
}
