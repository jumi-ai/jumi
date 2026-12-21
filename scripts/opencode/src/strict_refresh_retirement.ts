import { isNotFoundError } from "./forge_errors.ts";
import type { Pull } from "./ports.ts";
import type { StrictRefreshSlotStore } from "./strict_refresh_queue.ts";
import { errorMessage } from "./util/error.ts";

export interface StrictRefreshRepoInfo {
  full_name: string;
  html_url: string;
  clone_url: string;
  default_branch: string;
}

type StrictBranchProbe =
  { status: "present"; sha: string } | { status: "absent" } | { status: "inconclusive"; reason: string };

export interface StrictOpenPullsAnalysis {
  pulls: Pull[];
  allBasesUsable: boolean;
  targetsBranch: boolean;
}

export type StrictOpenPullsRead =
  ({ ok: true; complete: true } & StrictOpenPullsAnalysis) | { ok: false; detail: string };

type StrictBranchApi = {
  getBranchHeadSha?: (owner: string, repo: string, branch: string) => Promise<unknown>;
  getRepo?: (owner: string, repo: string) => Promise<unknown>;
};

function usableBaseRef(pr: Pull | null | undefined): string | undefined {
  if (!pr || typeof pr !== "object") return undefined;
  const base = (pr as { base?: unknown }).base;
  if (!base || typeof base !== "object") return undefined;
  const ref = (base as { ref?: unknown }).ref;
  if (typeof ref !== "string" || !ref.trim()) return undefined;
  if (ref !== ref.trim()) return undefined;
  return ref;
}

export function analyzeStrictOpenPulls(pulls: Pull[], baseBranch: string): StrictOpenPullsAnalysis {
  let allBasesUsable = true;
  let targetsBranch = false;
  for (const raw of pulls) {
    const pr = raw as Pull | null | undefined;
    const ref = usableBaseRef(pr);
    if (ref === undefined) {
      allBasesUsable = false;
      continue;
    }
    if (pr?.state === "closed" || pr?.merged === true) continue;
    if (ref === baseBranch) targetsBranch = true;
  }
  return { pulls, allBasesUsable, targetsBranch };
}

async function probeStrictRefreshBranch(opts: {
  api: unknown;
  owner: string;
  repo: string;
  branch: string;
  repoReadable: boolean;
}): Promise<StrictBranchProbe> {
  const branch = (opts.branch ?? "").trim();
  if (!branch) return { status: "inconclusive", reason: "branch missing" };
  const getTip = (opts.api as StrictBranchApi | undefined)?.getBranchHeadSha;
  if (typeof getTip !== "function") {
    return { status: "inconclusive", reason: "branch tip unreadable (missing entrypoint)" };
  }
  let sha: unknown;
  try {
    sha = await getTip.call(opts.api, opts.owner, opts.repo, branch);
  } catch (err) {
    if (!isNotFoundError(err)) {
      return { status: "inconclusive", reason: `branch tip unreadable (${errorMessage(err)})` };
    }
    let readable = opts.repoReadable;
    if (!readable) {
      const getRepo = (opts.api as StrictBranchApi | undefined)?.getRepo;
      if (typeof getRepo !== "function") {
        return { status: "inconclusive", reason: "branch lookup 404 without repo access" };
      }
      try {
        const repo = await getRepo.call(opts.api, opts.owner, opts.repo);
        readable = Boolean(repo && typeof repo === "object");
      } catch {
        readable = false;
      }
    }
    return readable
      ? { status: "absent" }
      : { status: "inconclusive", reason: "branch lookup 404 without readable repository" };
  }
  if (typeof sha !== "string" || !sha.trim()) {
    return { status: "inconclusive", reason: "branch tip unreadable (empty sha)" };
  }
  return { status: "present", sha: sha.trim() };
}

function openPullsLister(
  api: unknown,
  forge: { gitea: boolean; github: boolean }
): ((owner: string, repo: string) => Promise<unknown>) | null {
  const candidate = api as
    | {
        listPulls?: unknown;
        listOpenPulls?: unknown;
        capabilities?: { kind?: unknown };
      }
    | undefined;
  const capabilityKind =
    typeof candidate?.capabilities?.kind === "string" ? candidate.capabilities.kind.trim().toLowerCase() : "";
  const giteaLike = forge.gitea || capabilityKind === "gitea";
  const githubLike = !giteaLike && (forge.github || capabilityKind === "github");
  const listPulls = candidate?.listPulls;
  const fullyPaged =
    typeof listPulls === "function"
      ? (owner: string, repo: string) =>
          (listPulls as (o: string, r: string, opts?: { state?: "open" | "closed" | "all" }) => Promise<unknown>).call(
            api,
            owner,
            repo,
            { state: "open" }
          )
      : null;
  // Gitea's `listOpenPulls` is complete and an established PR-disabled
  // repository returns an empty list. On GitHub the same method is capped
  // (`getPages` stops at 2,000 entries), so a complete negative result
  // requires the fully paged `listPulls`; fail closed when only the capped
  // listing is available.
  if (giteaLike) {
    if (typeof candidate?.listOpenPulls === "function") {
      const listOpenPulls = candidate.listOpenPulls as (owner: string, repo: string) => Promise<unknown>;
      return (owner, repo) => listOpenPulls.call(api, owner, repo);
    }
    return fullyPaged;
  }
  if (githubLike) return fullyPaged;
  if (fullyPaged) return fullyPaged;
  if (typeof candidate?.listOpenPulls === "function") {
    const listOpenPulls = candidate.listOpenPulls as (owner: string, repo: string) => Promise<unknown>;
    return (owner, repo) => listOpenPulls.call(api, owner, repo);
  }
  return null;
}

export async function readStrictOpenPulls(opts: {
  api: unknown;
  owner: string;
  repo: string;
  baseBranch: string;
  gitea: boolean;
  github?: boolean;
}): Promise<StrictOpenPullsRead> {
  const list = openPullsLister(opts.api, { gitea: opts.gitea, github: opts.github === true });
  if (!list) return { ok: false, detail: "open-pull listing unavailable" };
  let raw: unknown;
  try {
    raw = await list(opts.owner, opts.repo);
  } catch (err) {
    return { ok: false, detail: errorMessage(err) };
  }
  if (!Array.isArray(raw)) return { ok: false, detail: "open-pull listing is not a list" };
  return { ok: true, complete: true, ...analyzeStrictOpenPulls(raw as Pull[], opts.baseBranch) };
}

export async function skipFreeStrictPushDeferral(opts: {
  slots: StrictRefreshSlotStore | undefined;
  api: unknown;
  owner: string;
  repo: string;
  baseBranch: string;
  listing?: { allBasesUsable: boolean; targetsBranch: boolean } | null;
  branchPresent?: boolean;
  log?: (message: string) => void;
}): Promise<{ skipped: boolean; reason?: string }> {
  if (!opts.slots) return { skipped: false };
  let held: unknown;
  try {
    held = await opts.slots.getSlot(opts.owner, opts.repo, opts.baseBranch);
  } catch {
    return { skipped: false };
  }
  if (held) return { skipped: false };
  if (opts.listing?.allBasesUsable && !opts.listing.targetsBranch) {
    const reason = "no open PR targets branch";
    opts.log?.(`strict refresh push wake skipped for ${opts.owner}/${opts.repo}#${opts.baseBranch} (${reason})`);
    return { skipped: true, reason };
  }
  if (opts.branchPresent) return { skipped: false };
  const probe = await probeStrictRefreshBranch({
    api: opts.api,
    owner: opts.owner,
    repo: opts.repo,
    branch: opts.baseBranch,
    repoReadable: false,
  });
  if (probe.status === "absent") {
    const reason = "branch absent";
    opts.log?.(`strict refresh push wake skipped for ${opts.owner}/${opts.repo}#${opts.baseBranch} (${reason})`);
    return { skipped: true, reason };
  }
  return { skipped: false };
}

export type StrictFreeTargetEvidence =
  | { kind: "retire"; reason: string }
  | { kind: "keep"; reason: string }
  | {
      kind: "scan";
      repo: StrictRefreshRepoInfo;
      tip: string;
      pulls: Pull[];
    };

export async function collectStrictFreeTargetEvidence(opts: {
  api: unknown;
  owner: string;
  repo: string;
  baseBranch: string;
  gitea: boolean;
  github?: boolean;
  log?: (message: string) => void;
}): Promise<StrictFreeTargetEvidence> {
  const { owner, repo, baseBranch, log } = opts;
  let info: StrictRefreshRepoInfo | null = null;
  try {
    const fetched = await (opts.api as { getRepo: (o: string, r: string) => Promise<StrictRefreshRepoInfo> }).getRepo(
      owner,
      repo
    );
    if (fetched && typeof fetched === "object") info = fetched;
  } catch (err) {
    log?.(`strict refresh tick repo lookup failed for ${owner}/${repo}: ${errorMessage(err)}`);
    return { kind: "keep", reason: `repo lookup failed: ${errorMessage(err)}` };
  }
  if (!info) {
    log?.(`strict refresh tick repo lookup failed for ${owner}/${repo}: empty repository`);
    return { kind: "keep", reason: "repo lookup failed" };
  }
  const probe = await probeStrictRefreshBranch({
    api: opts.api,
    owner,
    repo,
    branch: baseBranch,
    repoReadable: true,
  });
  if (probe.status === "absent") return { kind: "retire", reason: "branch absent" };
  if (probe.status === "inconclusive") {
    log?.(`strict refresh tick branch tip unreadable for ${owner}/${repo}@${baseBranch}`);
  }
  const listing = await readStrictOpenPulls({
    api: opts.api,
    owner,
    repo,
    baseBranch,
    gitea: opts.gitea,
    ...(opts.github !== undefined ? { github: opts.github } : {}),
  });
  if (probe.status === "inconclusive") {
    if (listing.ok && listing.allBasesUsable && !listing.targetsBranch) {
      return { kind: "retire", reason: "no open PR targets branch" };
    }
    return { kind: "keep", reason: "branch tip unreadable" };
  }
  if (!listing.ok) {
    log?.(`strict refresh open-pull lookup failed: ${listing.detail}`);
    return { kind: "keep", reason: "open-pull lookup failed" };
  }
  if (!listing.targetsBranch) {
    if (listing.allBasesUsable) return { kind: "retire", reason: "no open PR targets branch" };
    log?.(`strict refresh open-pull base unreadable for ${owner}/${repo}#${baseBranch}`);
    return { kind: "keep", reason: "open-pull base unreadable" };
  }
  return { kind: "scan", repo: info, tip: probe.sha, pulls: listing.pulls };
}

export async function finishStrictFreeRetirement(opts: {
  slots: StrictRefreshSlotStore;
  owner: string;
  repo: string;
  baseBranch: string;
  generation?: number;
  reason: string;
  log?: (message: string) => void;
}): Promise<boolean> {
  let retired = false;
  try {
    retired = await opts.slots.consumeAdmitNext(opts.owner, opts.repo, opts.baseBranch, opts.generation);
  } catch (err) {
    opts.log?.(
      `strict refresh admit-next clear failed for ${opts.owner}/${opts.repo}#${opts.baseBranch}: ${errorMessage(err)}`
    );
    return false;
  }
  if (!retired) {
    opts.log?.(
      `strict refresh admit-next changed before clear for ${opts.owner}/${opts.repo}#${opts.baseBranch} (keeping newer obligation)`
    );
    return false;
  }
  opts.log?.(`strict refresh admit-next retired for ${opts.owner}/${opts.repo}#${opts.baseBranch} (${opts.reason})`);
  return true;
}
