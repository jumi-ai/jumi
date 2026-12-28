import type { ServiceConfig } from "./config.ts";
import { canonicalRepoFullName, isDeniedRepoFullName } from "./gitea_admission.ts";
import type { Pull, ReviewApi } from "./ports.ts";
import { deriveRepoPolicy, fallbackPolicyDeployment, type RepoPolicy, resolveRepoPolicy } from "./repo_policy.ts";
import { isRepoUnreadableMergedLoad, loadRepoSettings, REPO_MODE_OFF_REASON } from "./repo_settings.ts";
import { skipReasonForDraft, skipReasonForPR } from "./review.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Normalized PR classification for the push-confirmation drain (#1545):
 * the `ci_wait_recovery.ts` defaults (absent `draft` is false; missing
 * decisive identity is inconclusive, never a mismatch) applied to the
 * recorded push coordinates. Extracted from `push_confirm_drain.ts` for
 * the file-size ratchet.
 */

export interface PushConfirmPrRow {
  owner: string;
  repo: string;
  prNumber: number;
  expectedSha: string;
  branch: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isMergedAt(value: unknown): boolean {
  if (typeof value === "string") return value.trim() !== "";
  return typeof value === "number" && Number.isFinite(value);
}

function repositoryRejected(config: ServiceConfig, owner: string, repo: string): boolean {
  const full = `${owner}/${repo}`;
  const canonical = canonicalRepoFullName(full);
  if (!canonical) return true;
  if (isDeniedRepoFullName(full, config.deniedRepos ?? [])) return true;
  const orgs = config.allowedOrgs ?? [];
  if (orgs.length > 0 && !orgs.includes("*") && !orgs.some((org) => org.toLowerCase() === owner.toLowerCase())) {
    return true;
  }
  const repos = config.allowedRepos ?? [];
  if (repos.length > 0 && !repos.some((entry) => canonicalRepoFullName(entry) === canonical)) return true;
  return false;
}

type DrainRepoPolicy = Pick<RepoPolicy, "load" | "status" | "mode" | "reviewDrafts">;

function fallbackDrainRepoPolicy(): DrainRepoPolicy {
  return { load: { state: "missing" }, status: "missing", mode: "full", reviewDrafts: false };
}

type DrainPolicyOutcome = { kind: "ok"; policy: DrainRepoPolicy } | { kind: "pending"; reason: string; err?: unknown };

/**
 * Resolve the current repository policy (mode + draft opt-in) for the
 * recorded PR, mirroring `ci_wait_recovery`: unreadable evidence is
 * inconclusive (pending), never a silent fallback that could admit or
 * retire on partial settings.
 */
async function resolveDrainRepoPolicy(
  api: ReviewApi,
  row: PushConfirmPrRow,
  baseRef: string
): Promise<DrainPolicyOutcome> {
  let defaultBranch = "";
  if (typeof api.getRepo === "function") {
    let repoInfo: unknown;
    try {
      repoInfo = await api.getRepo(row.owner, row.repo);
    } catch (err) {
      return { kind: "pending", reason: `repository policy repo read failed: ${errorMessage(err)}`, err };
    }
    if (!isRecord(repoInfo)) return { kind: "pending", reason: "repository policy repo detail missing" };
    defaultBranch = trimmedString(repoInfo.default_branch);
  }
  const policyRef = defaultBranch || baseRef;
  let repoPolicy: DrainRepoPolicy;
  try {
    if (typeof api.getRepo === "function") {
      repoPolicy =
        typeof api.getRepoFile === "function" || defaultBranch
          ? await resolveRepoPolicy(
              { api: api as never, owner: row.owner, repo: row.repo, ref: policyRef },
              fallbackPolicyDeployment(),
              { onUnreadable: "throw", rethrowRateLimit: true }
            )
          : fallbackDrainRepoPolicy();
    } else if (typeof api.getRepoFile === "function" && policyRef) {
      const load = await loadRepoSettings(
        { getRepoFile: api.getRepoFile.bind(api), getRepo: async () => ({}) },
        row.owner,
        row.repo,
        policyRef,
        { rethrowRateLimit: true }
      );
      repoPolicy = {
        load,
        status: load.state === "valid" ? "ok" : load.state,
        ...deriveRepoPolicy(load, fallbackPolicyDeployment()),
      };
    } else {
      repoPolicy = fallbackDrainRepoPolicy();
    }
  } catch (err) {
    return { kind: "pending", reason: `repository policy unreadable: ${errorMessage(err)}`, err };
  }
  if (repoPolicy.status === "unreadable" || isRepoUnreadableMergedLoad(repoPolicy.load)) {
    return { kind: "pending", reason: "repository policy unreadable; settings incomplete" };
  }
  return { kind: "ok", policy: repoPolicy };
}

export type PushPrOutcome =
  | { kind: "retire"; reason: string }
  | { kind: "pending"; reason: string; err?: unknown }
  | { kind: "mismatch"; actualSha: string }
  | { kind: "matched"; prUpdatedAt?: string };

export async function classifyPushPr(
  config: ServiceConfig,
  api: ReviewApi,
  row: PushConfirmPrRow,
  rawPr: unknown
): Promise<PushPrOutcome> {
  const pending = (reason: string, err?: unknown): PushPrOutcome => ({ kind: "pending", reason, err });
  if (!isRecord(rawPr)) return pending("PR detail missing");
  const pr = rawPr;
  const state = trimmedString(pr.state).toLowerCase();
  if (!state) return pending("PR state missing");
  if (state === "closed") {
    const merged = pr.merged === true || isMergedAt(pr.merged_at);
    return { kind: "retire", reason: merged ? "PR is already merged" : "PR is closed" };
  }
  if (state !== "open") return pending(`PR state uncertain: ${state}`);
  if (pr.merged === true || isMergedAt(pr.merged_at)) return { kind: "retire", reason: "PR is already merged" };
  if (pr.merged !== false) return pending("PR merged state missing");

  const head = isRecord(pr.head) ? pr.head : undefined;
  const headSha = trimmedString(head?.sha);
  if (!headSha) return pending("PR head identity missing");
  const headRepo = isRecord(head?.repo) ? head.repo : undefined;
  const headRepoFullName = trimmedString(headRepo?.full_name);
  if (!headRepoFullName) return pending("PR head repository identity missing");
  const headRef = trimmedString(head?.ref);
  if (!headRef) return pending("PR head branch identity missing");
  if (typeof pr.title !== "string" || !pr.title.trim()) return pending("PR title missing");
  const title = pr.title;
  if (pr.draft !== undefined && pr.draft !== null && typeof pr.draft !== "boolean") {
    return pending("PR draft field invalid");
  }
  const draft = pr.draft === true;

  if (repositoryRejected(config, row.owner, row.repo)) {
    return { kind: "retire", reason: "repository not allowed" };
  }
  // The head must be the recorded push's own repository and branch. A
  // different repository or branch is inconclusive for this obligation:
  // it neither admits the recorded SHA nor spends mismatch budget.
  if (canonicalRepoFullName(headRepoFullName) !== canonicalRepoFullName(`${row.owner}/${row.repo}`)) {
    return pending("PR head repository does not match the recorded push");
  }
  if (headRef !== row.branch) return pending("PR head branch does not match the recorded push");
  if (headSha.toLowerCase() !== row.expectedSha.toLowerCase()) {
    return { kind: "mismatch", actualSha: headSha };
  }

  const base = isRecord(pr.base) ? pr.base : undefined;
  const policyOutcome = await resolveDrainRepoPolicy(api, row, trimmedString(base?.ref));
  if (policyOutcome.kind === "pending") return policyOutcome;
  const repoPolicy = policyOutcome.policy;
  if (repoPolicy.mode === "off") return { kind: "retire", reason: REPO_MODE_OFF_REASON };
  const draftSkip = skipReasonForDraft({ title, draft }, repoPolicy.reviewDrafts);
  if (draftSkip) return { kind: "retire", reason: draftSkip };
  const titleSkip = skipReasonForPR({ state: "open", merged: false, title } as Pull);
  if (titleSkip) return { kind: "retire", reason: titleSkip };
  const prUpdatedAt = typeof pr.updated_at === "string" && pr.updated_at ? pr.updated_at : undefined;
  return { kind: "matched", ...(prUpdatedAt ? { prUpdatedAt } : {}) };
}
