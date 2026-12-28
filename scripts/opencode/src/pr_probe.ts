import { canonicalRepoFullName, isDeniedRepoFullName } from "./gitea_admission.ts";
import type { Pull } from "./ports.ts";
import { deriveRepoPolicy, fallbackPolicyDeployment, type RepoPolicy, resolveRepoPolicy } from "./repo_policy.ts";
import { isRepoUnreadableMergedLoad, loadRepoSettings, REPO_MODE_OFF_REASON } from "./repo_settings.ts";
import { skipReasonForDraft, skipReasonForPR } from "./review.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Shared normalized-PR probe for the recovery drains that re-read a PR
 * after a webhook may have been lost: the CI-wait recovery probe
 * (`ci_wait_recovery.ts`) and the push-confirmation drain
 * (`push_confirm_pr.ts`). One place owns the normalized field defaults
 * (absent `draft` is false; missing decisive identity is inconclusive),
 * the lifecycle classification (closed/merged vs open), the repository
 * allow/deny lists, the repository-policy resolution (unreadable evidence
 * is inconclusive, never a silent fallback), and the mode/draft/title
 * eligibility skip. Each caller keeps its own ordering of the head-SHA
 * comparison against those outcomes and maps them to its own action.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function isMergedAt(value: unknown): boolean {
  if (typeof value === "string") return value.trim() !== "";
  return typeof value === "number" && Number.isFinite(value);
}

export interface NormalizedPr {
  state: string;
  merged: unknown;
  mergedAt: unknown;
  headSha: string;
  headRepoFullName: string;
  headRef: string;
  baseRef: string;
  title: unknown;
  draft: unknown;
  mergeable: unknown;
  updatedAt: string | undefined;
}

/** Extract the decisive PR fields with the shared defaults; no validation. */
export function normalizedPrFields(pr: Record<string, unknown>): NormalizedPr {
  const head = isRecord(pr.head) ? pr.head : undefined;
  const headRepo = isRecord(head?.repo) ? head.repo : undefined;
  const base = isRecord(pr.base) ? pr.base : undefined;
  return {
    state: trimmedString(pr.state).toLowerCase(),
    merged: pr.merged,
    mergedAt: pr.merged_at,
    headSha: trimmedString(head?.sha),
    headRepoFullName: trimmedString(headRepo?.full_name),
    headRef: trimmedString(head?.ref),
    baseRef: trimmedString(base?.ref),
    title: pr.title,
    draft: pr.draft,
    mergeable: pr.mergeable,
    updatedAt: typeof pr.updated_at === "string" && pr.updated_at ? pr.updated_at : undefined,
  };
}

export type PrLifecycle =
  { kind: "incomplete"; reason: string } | { kind: "closed"; merged: boolean } | { kind: "merged" } | { kind: "open" };

/** Closed/merged/open classification shared by both recovery probes. */
export function classifyPrLifecycle(fields: NormalizedPr): PrLifecycle {
  if (!fields.state) return { kind: "incomplete", reason: "PR state missing" };
  if (fields.state === "closed") {
    return { kind: "closed", merged: fields.merged === true || isMergedAt(fields.mergedAt) };
  }
  if (fields.state !== "open") return { kind: "incomplete", reason: `PR state uncertain: ${fields.state}` };
  if (fields.merged === true || isMergedAt(fields.mergedAt)) return { kind: "merged" };
  if (fields.merged !== false) return { kind: "incomplete", reason: "PR merged state missing" };
  return { kind: "open" };
}

export interface RepositoryLists {
  allowedOrgs?: readonly string[];
  allowedRepos?: readonly string[];
  deniedRepos?: readonly string[];
}

/**
 * Current allow/deny lists for `owner/repo`, compared case-insensitively
 * (canonical `owner/repo`, per the login-comparison rule). A malformed
 * identity is rejected rather than waved through.
 */
export function repositoryListsRejected(lists: RepositoryLists | undefined, owner: string, repo: string): boolean {
  if (!lists) return false;
  const full = `${owner}/${repo}`;
  const canonical = canonicalRepoFullName(full);
  if (!canonical) return true;
  if (isDeniedRepoFullName(full, lists.deniedRepos ?? [])) return true;
  const orgs = lists.allowedOrgs ?? [];
  if (orgs.length > 0 && !orgs.includes("*") && !orgs.some((org) => org.toLowerCase() === owner.toLowerCase())) {
    return true;
  }
  const repos = lists.allowedRepos ?? [];
  if (repos.length > 0 && !repos.some((entry) => canonicalRepoFullName(entry) === canonical)) return true;
  return false;
}

export type ProbeRepoPolicy = Pick<RepoPolicy, "load" | "status" | "mode" | "reviewDrafts" | "ciGateWait">;

export function fallbackProbeRepoPolicy(): ProbeRepoPolicy {
  return { load: { state: "missing" }, status: "missing", mode: "full", reviewDrafts: false, ciGateWait: "required" };
}

export interface ProbeRepoPolicyApi {
  getRepo?(owner: string, repo: string): Promise<unknown>;
  getRepoFile?(owner: string, repo: string, path: string, ref: string): Promise<{ found: boolean; content?: string }>;
}

function probePolicyApi(api: ProbeRepoPolicyApi): {
  getRepoFile?: (
    owner: string,
    repo: string,
    path: string,
    ref: string
  ) => Promise<{ found: boolean; content?: string }>;
  getRepo?: (owner: string, repo: string) => Promise<{ default_branch?: string }>;
} {
  const out: {
    getRepoFile?: (
      owner: string,
      repo: string,
      path: string,
      ref: string
    ) => Promise<{ found: boolean; content?: string }>;
    getRepo?: (owner: string, repo: string) => Promise<{ default_branch?: string }>;
  } = {};
  if (typeof api.getRepoFile === "function") out.getRepoFile = api.getRepoFile.bind(api);
  if (typeof api.getRepo === "function") {
    const getRepo = api.getRepo.bind(api);
    out.getRepo = async (owner: string, repo: string) => {
      const info = await getRepo(owner, repo);
      if (!isRecord(info)) return {};
      return { ...(typeof info.default_branch === "string" ? { default_branch: info.default_branch } : {}) };
    };
  }
  return out;
}

export type ProbeRepoPolicyOutcome =
  { kind: "ok"; policy: ProbeRepoPolicy } | { kind: "pending"; reason: string; err?: unknown };

/**
 * Resolve the current repository policy (mode + draft opt-in + CI gate
 * wait) for a probe: unreadable evidence is inconclusive (pending), never
 * a silent fallback that could admit or retire on partial settings.
 */
export async function resolveProbeRepoPolicy(
  api: ProbeRepoPolicyApi,
  owner: string,
  repo: string,
  baseRef: string
): Promise<ProbeRepoPolicyOutcome> {
  let defaultBranch = "";
  if (typeof api.getRepo === "function") {
    let repoInfo: unknown;
    try {
      repoInfo = await api.getRepo(owner, repo);
    } catch (err) {
      return { kind: "pending", reason: `repository policy repo read failed: ${errorMessage(err)}`, err };
    }
    if (!isRecord(repoInfo)) return { kind: "pending", reason: "repository policy repo detail missing" };
    defaultBranch = trimmedString(repoInfo.default_branch);
  }
  const policyRef = defaultBranch || baseRef;
  let repoPolicy: ProbeRepoPolicy;
  try {
    if (typeof api.getRepo === "function") {
      repoPolicy =
        typeof api.getRepoFile === "function" || defaultBranch
          ? await resolveRepoPolicy(
              { api: probePolicyApi(api) as never, owner, repo, ref: policyRef },
              fallbackPolicyDeployment(),
              { onUnreadable: "throw", rethrowRateLimit: true }
            )
          : fallbackProbeRepoPolicy();
    } else if (typeof api.getRepoFile === "function" && policyRef) {
      // Minimal forges without getRepo cannot resolve owner baselines; read
      // the repository file at the fresh PR's base ref directly. The stub
      // getRepo returns no owner default branch so owner files stay `missing`.
      const load = await loadRepoSettings(
        { getRepoFile: api.getRepoFile.bind(api), getRepo: async () => ({}) },
        owner,
        repo,
        policyRef,
        { rethrowRateLimit: true }
      );
      repoPolicy = {
        load,
        status: load.state === "valid" ? "ok" : load.state,
        ...deriveRepoPolicy(load, fallbackPolicyDeployment()),
      };
    } else {
      repoPolicy = fallbackProbeRepoPolicy();
    }
  } catch (err) {
    return { kind: "pending", reason: `repository policy unreadable: ${errorMessage(err)}`, err };
  }
  // Partial settings (an unreadable repository file falling back to owner or
  // deployment defaults) must authorize neither promotion nor retirement.
  if (repoPolicy.status === "unreadable" || isRepoUnreadableMergedLoad(repoPolicy.load)) {
    return { kind: "pending", reason: "repository policy unreadable; settings incomplete" };
  }
  return { kind: "ok", policy: repoPolicy };
}

/**
 * Definitive eligibility skip for an open PR under current policy:
 * repository review mode off, draft/WIP without opt-in, or a title skip.
 * Returns the skip reason, or undefined when the PR is eligible.
 */
export function probeEligibilitySkipReason(
  title: string,
  draft: boolean,
  policy: Pick<RepoPolicy, "mode" | "reviewDrafts">
): string | undefined {
  if (policy.mode === "off") return REPO_MODE_OFF_REASON;
  const draftSkip = skipReasonForDraft({ title, draft }, policy.reviewDrafts);
  if (draftSkip) return draftSkip;
  return skipReasonForPR({ state: "open", merged: false, title } as Pull);
}
