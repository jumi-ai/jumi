import { isPullRequestIssue } from "./assignee.ts";
import { errorMessage } from "./util/error.ts";
import { isObjectLike } from "./util/object.ts";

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

function truthyFlag(value: string | undefined | null): boolean {
  if (value === undefined || value === null) return false;
  const normalized = value.trim().toLowerCase();
  return ["1", "true", "yes", "y", "on"].includes(normalized);
}

type DeniedPolicyLike = {
  deniedRepos?: readonly string[];
  giteaDeniedRepos?: readonly string[];
  denied?: readonly string[];
};

/** Deployment deny list regardless of which alias the policy carries. */
export function deniedReposFor(policy: unknown): readonly string[] {
  const anyPolicy = (policy ?? {}) as DeniedPolicyLike;
  return anyPolicy.deniedRepos ?? anyPolicy.giteaDeniedRepos ?? anyPolicy.denied ?? [];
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

type SameRepoPolicyLike = {
  sameRepoOnly?: unknown;
  requireSameRepo?: unknown;
  requireSameRepoOnly?: unknown;
  sameRepoOnlyPRs?: unknown;
  giteaSameRepoOnly?: unknown;
};

/** Whether the policy opts into same-repo-only PR heads. */
export function isSameRepoOnlyPolicy(policy: unknown): boolean {
  const anyPolicy = (policy ?? {}) as SameRepoPolicyLike;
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

export type EventRepoDecision =
  | { kind: "proceed" }
  | { kind: "invalid"; field: "repository" | "repository.full_name" }
  | { kind: "denied"; fullName: string };

/**
 * Shared Gitea admission for the authenticated event repository.
 * Decides before any event-specific forge read, ledger op, or follow-up.
 * Malformed identity is invalid; a valid out-of-scope identity is denied.
 * A missing repository section proceeds so repo-less deliveries keep working.
 */
export function decideEventRepoAdmission(
  rawBody: Uint8Array,
  deniedRepos: readonly string[] | undefined | null
): EventRepoDecision {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    return { kind: "proceed" };
  }
  if (!isObjectLike(parsed)) return { kind: "proceed" };
  const repository = (parsed as { repository?: unknown }).repository;
  if (repository === undefined) return { kind: "proceed" };
  if (!isObjectLike(repository)) return { kind: "invalid", field: "repository" };
  const fullName = (repository as { full_name?: unknown }).full_name;
  if (typeof fullName !== "string" || !fullName) return { kind: "proceed" };
  if (!canonicalRepoFullName(fullName)) return { kind: "invalid", field: "repository.full_name" };
  if (isDeniedRepoFullName(fullName, deniedRepos)) return { kind: "denied", fullName };
  return { kind: "proceed" };
}

/** Resolve the authoritative head identity when the payload omits it (opt-in policy). */
async function resolveAuthoritativeHeadFullName(
  api: unknown,
  owner: string,
  repo: string,
  prNumber: number | undefined
): Promise<string | undefined> {
  if (prNumber === undefined || !Number.isFinite(prNumber)) return undefined;
  const getPR = (api as { getPR?: (o: string, r: string, n: number) => Promise<unknown> } | undefined)?.getPR;
  if (typeof getPR !== "function") return undefined;
  const pr = (await (getPR as (o: string, r: string, n: number) => Promise<unknown>).call(
    api,
    owner,
    repo,
    prNumber
  )) as { head?: { repo?: { full_name?: unknown } | null } | null } | null | undefined;
  const fullName = pr?.head?.repo?.full_name;
  return typeof fullName === "string" && fullName ? fullName : undefined;
}

function splitBase(fullName: string): { owner: string; repo: string } | undefined {
  const [owner, repo] = fullName.trim().split("/");
  if (!owner || !repo) return undefined;
  return { owner: owner.trim(), repo: repo.trim() };
}

export type SameRepoDecision = { kind: "proceed" } | { kind: "skip" };

/**
 * Opt-in same-repo-only gate for the direct event payload.
 * Foreign, conflicting, or still-missing head identity skips.
 * Throws the forge error so callers map retryable failures to 503.
 */
export async function decideSameRepoOnlyForEvent(
  rawBody: Uint8Array,
  sameRepoOnly: boolean,
  api: unknown,
  opts?: { includeIssueFallback?: boolean }
): Promise<SameRepoDecision> {
  if (!sameRepoOnly) return { kind: "proceed" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    return { kind: "proceed" };
  }
  if (!isObjectLike(parsed)) return { kind: "proceed" };
  const record = parsed as Record<string, unknown>;
  const repository = record.repository;
  const direct = record.pull_request;
  let pull: { number?: unknown; head?: { repo?: { full_name?: unknown } | null } | null } | undefined;
  if (isObjectLike(direct)) {
    pull = direct as { number?: unknown; head?: { repo?: { full_name?: unknown } | null } | null };
  } else if (opts?.includeIssueFallback === true) {
    const fallback = record.issue;
    if (isObjectLike(fallback)) {
      // Ordinary issues carry `pull_request: null` (or no marker): they start
      // from the admitted repo default branch and need no PR head lookup.
      // Only PR-backed issue envelopes count as PR evidence for the
      // same-repo head check.
      const isPrBacked = isPullRequestIssue(fallback as { pull_request?: unknown; is_pull?: boolean });
      if (!isPrBacked) return { kind: "proceed" };
      pull = fallback as {
        number?: unknown;
        head?: { repo?: { full_name?: unknown } | null } | null;
      };
    }
  }
  if (!isObjectLike(repository) || pull === undefined || pull === null || !isObjectLike(pull)) {
    return { kind: "proceed" };
  }
  const baseFullName = (repository as { full_name?: unknown }).full_name;
  if (typeof baseFullName !== "string" || !canonicalRepoFullName(baseFullName)) return { kind: "proceed" };
  const base = splitBase(baseFullName);
  if (!base) return { kind: "proceed" };
  const head = (pull as { head?: unknown }).head;
  const headFullName =
    head !== null && typeof head === "object" && head !== undefined
      ? ((head as { repo?: { full_name?: unknown } | null }).repo?.full_name as unknown)
      : undefined;
  if (typeof headFullName === "string" && headFullName) {
    return isSameRepoHead(headFullName, base.owner, base.repo) ? { kind: "proceed" } : { kind: "skip" };
  }
  const prNumber =
    typeof (pull as { number?: unknown }).number === "number"
      ? ((pull as { number: number }).number as number)
      : undefined;
  // Ordinary issue implementation begins from the admitted repo default branch: no head needed.
  if (prNumber === undefined) return { kind: "proceed" };
  const resolved = await resolveAuthoritativeHeadFullName(api, base.owner, base.repo, prNumber);
  if (resolved === undefined) return { kind: "skip" };
  return isSameRepoHead(resolved, base.owner, base.repo) ? { kind: "proceed" } : { kind: "skip" };
}

/**
 * Opt-in same-repo-only gate for an already-parsed PR payload head.
 * Missing identity resolves from the authoritative PR when available.
 * Throws the forge error so callers map retryable failures to 503.
 */
async function decideSameRepoOnlyForHead(
  baseFullName: string,
  headFullName: unknown,
  prNumber: number,
  sameRepoOnly: boolean,
  api: unknown
): Promise<SameRepoDecision> {
  if (!sameRepoOnly) return { kind: "proceed" };
  const base = splitBase(baseFullName);
  if (!base) return { kind: "proceed" };
  if (typeof headFullName === "string" && headFullName) {
    return isSameRepoHead(headFullName, base.owner, base.repo) ? { kind: "proceed" } : { kind: "skip" };
  }
  const getPR = (api as { getPR?: (o: string, r: string, n: number) => Promise<unknown> } | undefined)?.getPR;
  if (typeof getPR !== "function") return { kind: "skip" };
  const authoritative = (await (getPR as (o: string, r: string, n: number) => Promise<unknown>).call(
    api,
    base.owner,
    base.repo,
    prNumber
  )) as {
    head?: { repo?: { full_name?: unknown } | null } | null;
  };
  const resolved = authoritative?.head?.repo?.full_name;
  if (typeof resolved !== "string" || !isSameRepoHead(resolved, base.owner, base.repo)) return { kind: "skip" };
  return { kind: "proceed" };
}

export type ServerAdmission =
  | { kind: "proceed" }
  | { kind: "invalid"; field: "repository" | "repository.full_name" }
  | { kind: "denied"; fullName: string }
  | { kind: "skip" }
  | { kind: "retryable"; error: unknown };

/** Combined pre-parse admission for the combined router: event repo plus direct PR same-repo gate. */
export async function decideServerPreAdmission(
  rawBody: Uint8Array,
  deniedRepos: readonly string[] | undefined | null,
  sameRepoOnly: boolean,
  api: unknown,
  isRetryable?: (err: unknown) => boolean
): Promise<ServerAdmission> {
  const admission = decideEventRepoAdmission(rawBody, deniedRepos);
  if (admission.kind !== "proceed") return admission;
  try {
    const sameRepo = await decideSameRepoOnlyForEvent(rawBody, sameRepoOnly, api);
    if (sameRepo.kind === "skip") return { kind: "skip" };
  } catch (err) {
    if (isRetryable?.(err) === true) return { kind: "retryable", error: err };
    return { kind: "skip" };
  }
  return { kind: "proceed" };
}

/** Combined parsed-payload admission for PR activity: repo, deny list, then head gate. */
export async function decideServerPayloadAdmission(
  baseFullName: string,
  headFullName: unknown,
  prNumber: number,
  deniedRepos: readonly string[] | undefined | null,
  sameRepoOnly: boolean,
  api: unknown,
  isRetryable?: (err: unknown) => boolean
): Promise<ServerAdmission> {
  if (!canonicalRepoFullName(baseFullName)) {
    return { kind: "invalid", field: "repository.full_name" };
  }
  if (isDeniedRepoFullName(baseFullName, deniedRepos)) return { kind: "denied", fullName: baseFullName };
  try {
    const sameRepo = await decideSameRepoOnlyForHead(baseFullName, headFullName, prNumber, sameRepoOnly, api);
    if (sameRepo.kind === "skip") return { kind: "skip" };
  } catch (err) {
    if (isRetryable?.(err) === true) return { kind: "retryable", error: err };
    return { kind: "skip" };
  }
  return { kind: "proceed" };
}

export type WebhookPolicyConfig = {
  giteaUrl: string;
  allowedOrgs: readonly string[];
  allowedRepos: readonly string[];
  deniedRepos?: readonly string[];
  sameRepoOnly?: boolean;
};

/** Build the repository policy for payload validation from deployment config. */
export function webhookPolicyFor(config: WebhookPolicyConfig): {
  giteaUrl: string;
  allowedOrgs: readonly string[];
  allowedRepos: readonly string[];
  deniedRepos: readonly string[];
  sameRepoOnly: boolean;
} {
  return {
    giteaUrl: config.giteaUrl,
    allowedOrgs: config.allowedOrgs,
    allowedRepos: config.allowedRepos,
    deniedRepos: config.deniedRepos ?? [],
    sameRepoOnly: config.sameRepoOnly ?? false,
  };
}

export type AdmissionResponder = {
  logger: (message: string) => void;
  json: (status: number, body: unknown) => Response;
  markDurable: (response: Response) => Response;
};

/**
 * Map a server admission decision to its HTTP response.
 * Returns undefined when the delivery may proceed to normal handling.
 */
export function mapServerAdmission(admission: ServerAdmission, respond: AdmissionResponder): Response | undefined {
  if (admission.kind === "proceed") return undefined;
  if (admission.kind === "invalid") {
    respond.logger(`invalid webhook payload: missing ${admission.field}`);
    return respond.json(400, { error: "invalid webhook payload" });
  }
  if (admission.kind === "retryable") {
    respond.logger(`queue unavailable: ${errorMessage(admission.error)}`);
    return respond.json(503, { error: "queue unavailable" });
  }
  const reason = admission.kind === "denied" ? "repository not allowed" : "fork pull request";
  respond.logger(`skipped ${reason}`);
  return respond.markDurable(respond.json(202, { skipped: reason }));
}
