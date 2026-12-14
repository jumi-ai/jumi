import {
  findInflightProbeForStore,
  findTerminalProbeForStore,
  type LockReleaseSweepProbes,
} from "./lock_release_sweep.ts";
import { withIssueAuthorPermission } from "./permissions.ts";
import type { EnqueueResult } from "./queue.ts";
import { isQueueUnavailable } from "./review_jobs.ts";
import type { RouterSitStore } from "./router_sits.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function skipped(reason: string, logger: (message: string) => void): Response {
  logger(`skipped ${reason}`);
  return json(202, { skipped: reason });
}

function enqueueLogLine(result: EnqueueResult, key: string, delivery: string): string {
  const verb = result.queued ? "queued" : result.deferred ? "deferred" : "deduped";
  return `${verb} ${result.deferred ? `${key} deferred` : key} delivery=${delivery}`;
}

async function clearSitForEnqueue(
  sits: RouterSitStore | undefined,
  owner: string,
  repo: string,
  number: number,
  logger: (message: string) => void
): Promise<Response | undefined> {
  if (!sits) return undefined;
  try {
    await sits.clear(owner, repo, number);
    await sits.clearMaintainerWait?.(owner, repo, number);
  } catch (err) {
    if (isQueueUnavailable(err)) {
      logger(`queue unavailable: ${(err as Error).message}`);
      return json(503, { error: "queue unavailable" });
    }
    logger(`sit clear failed: ${errorMessage(err)}`);
    return json(503, { error: "queue unavailable" });
  }
  return undefined;
}

type SitSnapshot = { reason: string; decidedAt: number; updatedAt: number };

async function snapshotSitForReplay(
  sits: RouterSitStore | undefined,
  owner: string,
  repo: string,
  number: number
): Promise<SitSnapshot | undefined> {
  if (!sits) return undefined;
  const sit = await sits.get(owner, repo, number);
  if (!sit) return undefined;
  return { reason: sit.reason, decidedAt: sit.decidedAt, updatedAt: sit.updatedAt };
}

function sameSitSnapshot(a: SitSnapshot | undefined, b: SitSnapshot | undefined): boolean {
  if (!a || !b) return false;
  return a.reason === b.reason && a.decidedAt === b.decidedAt && a.updatedAt === b.updatedAt;
}

export type ReplayQueue = {
  enqueue(job: IssueJob): EnqueueResult | Promise<EnqueueResult>;
};

async function enqueueOneWithReplayClear(
  job: IssueJob,
  queue: ReplayQueue,
  logger: (message: string) => void,
  sits?: RouterSitStore
): Promise<{ result: EnqueueResult; replayClearResponse?: Response }> {
  let before: SitSnapshot | undefined;
  if (sits) {
    try {
      before = await snapshotSitForReplay(sits, job.owner, job.repo, job.issueNumber);
    } catch (err) {
      if (isQueueUnavailable(err)) {
        logger(`queue unavailable: ${(err as Error).message}`);
        return {
          result: { key: `${job.owner}/${job.repo}#${job.issueNumber}`, queued: false },
          replayClearResponse: json(503, { error: "queue unavailable" }),
        };
      }
      logger(`sit read failed: ${errorMessage(err)}`);
      return {
        result: { key: `${job.owner}/${job.repo}#${job.issueNumber}`, queued: false },
        replayClearResponse: json(503, { error: "failed to wake waiting issues" }),
      };
    }
  }
  if (sits && before && (before.reason === "terminal-result" || before.reason === "no-changes")) {
    return { result: { key: `${job.owner}/${job.repo}#${job.issueNumber}`, queued: false } };
  }
  const result: EnqueueResult = await queue.enqueue(job);
  logger(enqueueLogLine(result, result.key, job.delivery));
  if (result.queued && sits) {
    const cleared = await clearSitForEnqueue(sits, job.owner, job.repo, job.issueNumber, logger);
    if (cleared) return { result, replayClearResponse: cleared };
    return { result };
  }
  if (!result.queued && sits) {
    let after: SitSnapshot | undefined;
    try {
      after = await snapshotSitForReplay(sits, job.owner, job.repo, job.issueNumber);
    } catch (err) {
      if (isQueueUnavailable(err)) {
        logger(`queue unavailable: ${(err as Error).message}`);
        return { result, replayClearResponse: json(503, { error: "queue unavailable" }) };
      }
      logger(`sit read failed: ${errorMessage(err)}`);
      return { result, replayClearResponse: json(503, { error: "failed to wake waiting issues" }) };
    }
    if (after?.reason === "repo-mutex") {
      const cleared = await clearSitForEnqueue(sits, job.owner, job.repo, job.issueNumber, logger);
      if (cleared) return { result, replayClearResponse: cleared };
    } else if (sameSitSnapshot(before, after)) {
      const cleared = await clearSitForEnqueue(sits, job.owner, job.repo, job.issueNumber, logger);
      if (cleared) return { result, replayClearResponse: cleared };
    }
  }
  return { result };
}

export async function enqueueJobListWithReplay(
  jobs: IssueJob[],
  queue: ReplayQueue,
  logger: (message: string) => void,
  sits?: RouterSitStore
): Promise<Response> {
  if (jobs.length === 1) {
    const job = jobs[0];
    if (!job) return skipped("no waiting issues to wake", logger);
    const { result, replayClearResponse } = await enqueueOneWithReplayClear(job, queue, logger, sits);
    if (replayClearResponse) return replayClearResponse;
    return json(202, result);
  }
  const keys: string[] = [];
  for (const job of jobs) {
    const { result, replayClearResponse } = await enqueueOneWithReplayClear(job, queue, logger, sits);
    if (replayClearResponse) return replayClearResponse;
    keys.push(result.key);
  }
  return json(202, { queued: true, keys });
}

export type LockReleaseDeps = {
  review?: unknown;
  api?: Record<string, unknown> & {
    listOpenPulls?: (owner: string, repo: string) => Promise<import("./ports.ts").Pull[]>;
    getCollaboratorPermission?: (
      owner: string,
      repo: string,
      username: string
    ) => Promise<import("./ports.ts").CollaboratorPermission>;
  };
};

export function buildLockReleaseSweep(
  delivery: string,
  deps: LockReleaseDeps
): { sweep: LockReleaseSweepProbes; permissionCache: Map<string, { permission: string; push: boolean }> } {
  const permissionCache = new Map<string, { permission: string; push: boolean }>();
  const sweep: LockReleaseSweepProbes = { delivery, permissionCache };
  const terminalProbe = findTerminalProbeForStore(deps.review);
  if (terminalProbe) sweep.findImplementTerminal = terminalProbe;
  const inflightProbe = findInflightProbeForStore(deps.review);
  if (inflightProbe) sweep.findInflightImplement = inflightProbe;
  const apiAny = deps.api as Record<string, unknown> | undefined;
  if (apiAny && typeof apiAny.listIssueDependencies === "function") {
    const fn = apiAny.listIssueDependencies as (
      owner: string,
      repo: string,
      index: number
    ) => Promise<import("./ports.ts").LinkedIssue[]>;
    const apiRef = deps.api;
    sweep.listIssueDependencies = (owner, repo, index) => fn.call(apiRef, owner, repo, index);
  }
  if (deps.api && typeof deps.api.listOpenPulls === "function") {
    const fn = deps.api.listOpenPulls.bind(deps.api);
    sweep.listOpenPullsForBlockers = (owner, repo) => fn(owner, repo);
  }
  if (deps.api && typeof deps.api.getCollaboratorPermission === "function") {
    const fn = deps.api.getCollaboratorPermission.bind(deps.api);
    sweep.getCollaboratorPermission = (owner, repo, username) => fn(owner, repo, username);
  }
  return { sweep, permissionCache };
}

export async function enrichLockReleaseJobs(
  partials: Array<Omit<IssueJob, "delivery" | "receivedAt">>,
  delivery: string,
  receivedAt: string,
  api: { getCollaboratorPermission?: unknown } | undefined,
  permissionCache: Map<string, { permission: string; push: boolean }>
): Promise<IssueJob[]> {
  const jobs: IssueJob[] = [];
  for (const partial of partials) {
    const withPerm = partial as { issueAuthorPermission?: string; issueAuthor?: string };
    if (withPerm.issueAuthorPermission) {
      const key = `${partial.owner}/${partial.repo}:${(partial.issueAuthor ?? "").trim().toLowerCase()}`;
      if ((partial.issueAuthor ?? "").trim() && !permissionCache.has(key)) {
        permissionCache.set(key, { permission: withPerm.issueAuthorPermission.toLowerCase(), push: true });
      }
      jobs.push({ ...partial, delivery, receivedAt });
      continue;
    }
    const author = (partial as { issueAuthor?: string }).issueAuthor?.trim() ?? "";
    const getPerm = (api as { getCollaboratorPermission?: unknown } | undefined)?.getCollaboratorPermission;
    if (author && typeof getPerm === "function") {
      const key = `${partial.owner}/${partial.repo}:${author.toLowerCase()}`;
      const cached = permissionCache.get(key);
      if (cached) {
        jobs.push({ ...partial, issueAuthorPermission: cached.permission, delivery, receivedAt });
        continue;
      }
      try {
        const raw = await (getPerm as (o: string, r: string, u: string) => Promise<unknown>).call(
          api,
          partial.owner,
          partial.repo,
          author
        );
        const rec = raw as unknown as Record<string, unknown>;
        const failed =
          rec != null &&
          typeof rec === "object" &&
          ((rec as Record<string, unknown>).failed === true || (rec as Record<string, unknown>).ok === false);
        if (!failed) {
          const rawPerm =
            typeof rec.permission === "string" && (rec.permission as string).trim()
              ? (rec.permission as string).trim().toLowerCase()
              : undefined;
          const rolePerm =
            typeof rec.role_name === "string" && (rec.role_name as string).trim()
              ? (rec.role_name as string).trim().toLowerCase()
              : undefined;
          const permission = rawPerm ?? rolePerm;
          if (permission) {
            permissionCache.set(key, { permission, push: true });
            jobs.push({ ...partial, issueAuthorPermission: permission, delivery, receivedAt });
            continue;
          }
        }
      } catch {
        // Legacy enrichment silence for the dependency-wake path.
      }
    }
    jobs.push({ ...(await withIssueAuthorPermission(partial, api as never)), delivery, receivedAt });
  }
  return jobs;
}
