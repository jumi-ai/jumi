import type { GiteaPRPayload, ReviewJob } from "./types.ts";
import { isObjectLike } from "./util/object.ts";

export interface WebhookPolicy {
  giteaUrl: string;
  allowedOrgs: readonly string[];
  allowedRepos: readonly string[];
  /** Optional deployment-owned exact owner/repo deny list (`GITEA_DENIED_REPOS`). Empty is the default. */
  deniedRepos?: readonly string[];
  /** Opt-in same-repo-only PR policy: heads must belong to the admitted base repository. */
  sameRepoOnly?: boolean;
}

export const GITEA_DENIED_REPOS_ENV = "GITEA_DENIED_REPOS";
export const GITEA_SAME_REPO_ONLY_ENV = "GITEA_SAME_REPO_ONLY";
export const JUMI_SAME_REPO_ONLY_ENV = "JUMI_SAME_REPO_ONLY";

/** Parse `GITEA_DENIED_REPOS` into trimmed `owner/repo` entries (malformed entries are dropped). */
export function parseGiteaDeniedRepos(value: string | undefined | null): string[] {
  if (!value) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of value.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const canonical = canonicalRepoFullName(trimmed);
    if (!canonical) continue;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(canonical);
  }
  return out;
}

/** Canonical `owner/repo` (lowercased) or undefined when the identity is malformed/ambiguous. */
export function canonicalRepoFullName(fullName: unknown): string | undefined {
  if (typeof fullName !== "string") return undefined;
  const trimmed = fullName.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split("/");
  if (parts.length !== 2) return undefined;
  const owner = (parts[0] ?? "").trim();
  const repo = (parts[1] ?? "").trim();
  if (!owner || !repo) return undefined;
  if (/\s/.test(owner) || /\s/.test(repo)) return undefined;
  return `${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

function deniedListFor(policy: WebhookPolicy): readonly string[] {
  const raw =
    (policy as { deniedRepos?: readonly string[] }).deniedRepos ??
    (policy as { giteaDeniedRepos?: readonly string[] }).giteaDeniedRepos ??
    (policy as { denied?: readonly string[] }).denied ??
    [];
  return raw;
}

/** Deny takes precedence over owner wildcards and repo allow entries. Case-insensitive exact match. */
export function isDeniedRepoFullName(fullName: string, deniedRepos: readonly string[] | undefined | null): boolean {
  const canonical = canonicalRepoFullName(fullName);
  if (!canonical) return false;
  for (const entry of deniedRepos ?? []) {
    const entryCanonical = canonicalRepoFullName(entry);
    if (entryCanonical && entryCanonical === canonical) return true;
  }
  return false;
}

export function isDeniedRepoPolicy(fullName: string, policy: WebhookPolicy): boolean {
  return isDeniedRepoFullName(fullName, deniedListFor(policy));
}

function truthyFlag(value: string | undefined | null): boolean {
  if (value === undefined || value === null) return false;
  const normalized = value.trim().toLowerCase();
  return ["1", "true", "yes", "y", "on"].includes(normalized);
}

/** Parse the opt-in same-repo-only flag from either deployment variable. */
export function parseSameRepoOnly(env: Record<string, string | undefined>): boolean {
  return truthyFlag(env[GITEA_SAME_REPO_ONLY_ENV]) || truthyFlag(env[JUMI_SAME_REPO_ONLY_ENV]);
}

/** Whether the policy opts into same-repo-only PR heads. */
export function isSameRepoOnlyPolicy(policy: WebhookPolicy): boolean {
  const anyPolicy = policy as WebhookPolicy & {
    sameRepoOnly?: unknown;
    requireSameRepo?: unknown;
    requireSameRepoOnly?: unknown;
    sameRepoOnlyPRs?: unknown;
    giteaSameRepoOnly?: unknown;
  };
  for (const value of [
    anyPolicy.sameRepoOnly,
    anyPolicy.requireSameRepo,
    anyPolicy.requireSameRepoOnly,
    anyPolicy.sameRepoOnlyPRs,
    anyPolicy.giteaSameRepoOnly,
  ]) {
    if (value === true) return true;
    if (typeof value === "string" && truthyFlag(value)) return true;
  }
  return false;
}

/** Case-insensitive same-repo head check. Missing/ambiguous identity is not same-repo. */
export function isSameRepoHead(headFullName: unknown, owner: string, repo: string): boolean {
  const canonicalHead = canonicalRepoFullName(headFullName);
  const canonicalBase = canonicalRepoFullName(`${owner}/${repo}`);
  if (!canonicalHead || !canonicalBase) return false;
  return canonicalHead === canonicalBase;
}

const REVIEW_ACTIONS = new Set(["opened", "reopened", "synchronized", "synchronize"]);
const encoder = new TextEncoder();

export function isReviewWebhookAction(action: string | undefined): boolean {
  return typeof action === "string" && REVIEW_ACTIONS.has(action);
}

export function peekWebhookAction(rawBody: Uint8Array): string | undefined {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(rawBody));
    if (
      parsed &&
      typeof parsed === "object" &&
      "action" in parsed &&
      typeof (parsed as { action: unknown }).action === "string"
    ) {
      return (parsed as { action: string }).action;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function normalizeSignature(value: string): string {
  return value
    .trim()
    .replace(/^sha256=/i, "")
    .toLowerCase();
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function verifyGiteaSignature(
  rawBody: Uint8Array,
  secret: string,
  signatureHeader: string | null
): Promise<boolean> {
  // Fail closed and explicitly: an empty or missing secret must never verify,
  // on any runtime. (Bun's subtle crypto throws DataError on a zero-length
  // HMAC key; that accidental failure is not the control.)
  if (!secret || !signatureHeader) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const body = rawBody.buffer.slice(rawBody.byteOffset, rawBody.byteOffset + rawBody.byteLength) as ArrayBuffer;
  const digest = await crypto.subtle.sign("HMAC", key, body);
  return constantTimeEqual(normalizeSignature(signatureHeader), toHex(new Uint8Array(digest)));
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value) throw new Error(`Invalid webhook payload: missing ${name}`);
  return value;
}

function requireNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid webhook payload: missing ${name}`);
  }
  return value;
}

export function parsePullRequestPayload(rawBody: Uint8Array): GiteaPRPayload {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(rawBody));
  if (!isObjectLike(parsed)) throw new Error("Invalid webhook payload: expected object");
  const repository = parsed.repository;
  const pr = parsed.pull_request;
  if (!isObjectLike(repository)) throw new Error("Invalid webhook payload: missing repository");
  if (!isObjectLike(pr)) throw new Error("Invalid webhook payload: missing pull_request");
  requireString(parsed.action, "action");
  requireString(repository.full_name, "repository.full_name");
  requireNumber(pr.number, "pull_request.number");
  return parsed as unknown as GiteaPRPayload;
}

function originMatches(value: string | undefined, giteaUrl: string): boolean {
  if (!value) return false;
  try {
    return new URL(value).origin === new URL(giteaUrl).origin;
  } catch {
    return false;
  }
}

function ownerIsAllowed(owner: string, allowedOrgs: readonly string[]): boolean {
  return allowedOrgs.includes("*") || allowedOrgs.includes(owner);
}

export function assertRepositoryPolicy(
  repository: { full_name: string; html_url?: string; clone_url?: string },
  policy: WebhookPolicy
): { owner: string; repo: string } {
  const canonical = canonicalRepoFullName(repository.full_name);
  if (!canonical) throw new Error(`Invalid repository full_name: ${repository.full_name}`);
  const [owner, repo] = repository.full_name.trim().split("/") as [string, string];
  const trimmedOwner = (owner ?? "").trim();
  const trimmedRepo = (repo ?? "").trim();
  if (!trimmedOwner || !trimmedRepo) throw new Error(`Invalid repository full_name: ${repository.full_name}`);
  if (isDeniedRepoPolicy(repository.full_name, policy)) {
    throw new Error(`Repository ${repository.full_name} is not allowed`);
  }
  if (!ownerIsAllowed(trimmedOwner, policy.allowedOrgs))
    throw new Error(`Repository owner ${trimmedOwner} is not allowed`);
  if (policy.allowedRepos.length > 0 && !policy.allowedRepos.includes(repository.full_name)) {
    throw new Error(`Repository ${repository.full_name} is not allowed`);
  }
  if (!originMatches(repository.html_url, policy.giteaUrl) && !originMatches(repository.clone_url, policy.giteaUrl)) {
    throw new Error(`Repository ${repository.full_name} does not match configured Gitea origin`);
  }
  return { owner: trimmedOwner, repo: trimmedRepo };
}

export function validateWebhookPayload(
  payload: GiteaPRPayload,
  policy: WebhookPolicy,
  opts?: { reviewDrafts?: boolean }
): ReviewJob | { skip: string } {
  if (!REVIEW_ACTIONS.has(payload.action)) {
    return { skip: `unsupported action ${payload.action}` };
  }
  if (!opts?.reviewDrafts) {
    const pr = payload.pull_request as { draft?: boolean; title?: string };
    const title = typeof pr.title === "string" ? pr.title : "";
    const isDraft = pr.draft === true || title.trim().toLowerCase().startsWith("wip:");
    if (isDraft) return { skip: "draft or WIP pull request" };
  }

  const { owner, repo } = assertRepositoryPolicy(payload.repository, policy);
  if (!payload.pull_request.head?.sha) throw new Error("Invalid webhook payload: missing pull_request.head.sha");
  if (!payload.pull_request.updated_at) throw new Error("Invalid webhook payload: missing pull_request.updated_at");

  return {
    delivery: "",
    owner,
    repo,
    prNumber: payload.pull_request.number,
    action: payload.action,
    headSha: payload.pull_request.head.sha,
    receivedAt: new Date().toISOString(),
    prUpdatedAt: payload.pull_request.updated_at,
  };
}
