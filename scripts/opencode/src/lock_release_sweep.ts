import { isIssuePickedUp, isPullRequestIssue, type PickupPolicy } from "./assignee.ts";
import { checkIssueBlockers } from "./dependencies.ts";
import { type IssueWebhookPolicy, issueJobFrom } from "./issue_webhook.ts";
import { hasWriteAccessFromPermission } from "./permissions.ts";
import type { CollaboratorPermission, LinkedIssue, Pull, Task } from "./ports.ts";
import { isImplementTerminal } from "./review_jobs.ts";
import type { IssueJob } from "./types.ts";

export type LockReleaseSweepProbes = {
  delivery?: string;
  findImplementTerminal?: (owner: string, repo: string, issueNumber: number) => Promise<unknown>;
  findInflightImplement?: (owner: string, repo: string, issueNumber: number) => Promise<unknown>;
  listIssueDependencies?: (owner: string, repo: string, index: number) => Promise<LinkedIssue[]>;
  listOpenPullsForBlockers?: (owner: string, repo: string) => Promise<Pull[]>;
  getCollaboratorPermission?: (owner: string, repo: string, username: string) => Promise<CollaboratorPermission>;
  permissionCache?: Map<string, { permission: string; push: boolean }>;
};

export function isStrictSweep(sweep: LockReleaseSweepProbes | undefined): boolean {
  return (
    sweep != null &&
    (sweep.findImplementTerminal != null ||
      sweep.listIssueDependencies != null ||
      sweep.getCollaboratorPermission != null ||
      sweep.findInflightImplement != null)
  );
}

function isFailureSentinel(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  if (rec.failed === true) return true;
  if (rec.ok === false) return true;
  if (typeof rec.error === "string" && rec.error) return true;
  return false;
}

function asTerminalInfo(value: unknown):
  | {
      state: string;
      resultReason: string | null;
      payload: { title?: unknown; body?: unknown; issueUpdatedAt?: unknown } | null;
    }
  | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (isFailureSentinel(value)) return undefined;
  const rec = value as Record<string, unknown>;
  if (typeof rec.state !== "string") return undefined;
  const resultReason = rec.resultReason == null ? null : String(rec.resultReason);
  const payload = (rec.payload ?? null) as { title?: unknown; body?: unknown; issueUpdatedAt?: unknown } | null;
  return { state: rec.state, resultReason, payload };
}

function terminalProvesDedupeWithoutFreshData(terminal: { state: string } | undefined): boolean {
  return terminal?.state === "succeeded";
}

function permissionCacheKey(owner: string, repo: string, author: string): string {
  return `${owner}/${repo}:${author.trim().toLowerCase()}`;
}

function normalizePermissionResult(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const rec = result as Record<string, unknown>;
  const permission = typeof rec.permission === "string" && rec.permission.trim() ? rec.permission.trim() : undefined;
  if (permission) return permission;
  const role = typeof rec.role_name === "string" && rec.role_name.trim() ? rec.role_name.trim() : undefined;
  if (role) return role;
  return undefined;
}

async function cachedPushAccess(
  owner: string,
  repo: string,
  author: string,
  api: Pick<LockReleaseSweepProbes, "getCollaboratorPermission" | "permissionCache"> & {
    getCollaboratorPermission: NonNullable<LockReleaseSweepProbes["getCollaboratorPermission"]>;
  }
): Promise<{ permission: string; push: boolean }> {
  const key = permissionCacheKey(owner, repo, author);
  const cached = api.permissionCache?.get(key);
  if (cached) return cached;
  const raw = await api.getCollaboratorPermission(owner, repo, author.trim());
  if (isFailureSentinel(raw)) throw new Error("collaborator permission lookup failed");
  const permission = normalizePermissionResult(raw);
  if (!permission) throw new Error("collaborator permission lookup incomplete");
  const push = hasWriteAccessFromPermission(raw);
  const decision = { permission: permission.trim().toLowerCase(), push };
  api.permissionCache?.set(key, decision);
  return decision;
}

function requireCompleteIssueForSweep(issue: Task, rowNumber: number, policy: IssueWebhookPolicy): void {
  if (!issue || typeof issue !== "object") throw new Error(`issue ${rowNumber} lookup incomplete`);
  if (typeof (issue as { title?: unknown }).title !== "string" || !(issue as { title: string }).title.trim()) {
    throw new Error(`issue ${rowNumber} lookup incomplete: missing title`);
  }
  if (
    typeof (issue as { html_url?: unknown }).html_url !== "string" ||
    !(issue as { html_url: string }).html_url.trim()
  ) {
    throw new Error(`issue ${rowNumber} lookup incomplete: missing html_url`);
  }
  if (
    typeof (issue as { updated_at?: unknown }).updated_at !== "string" ||
    !(issue as { updated_at: string }).updated_at.trim()
  ) {
    throw new Error(`issue ${rowNumber} lookup incomplete: missing updated_at`);
  }
  if ((issue as { state?: unknown }).state !== "open" && (issue as { state?: unknown }).state !== "closed") {
    throw new Error(`issue ${rowNumber} lookup incomplete: missing state`);
  }
  if (policy.isPickedUp) {
    if ((issue as { labels?: unknown }).labels === undefined) {
      throw new Error(`issue ${rowNumber} lookup incomplete: missing labels`);
    }
  } else if (
    (issue as { assignees?: unknown }).assignees === undefined &&
    (issue as { assignee?: unknown }).assignee === undefined
  ) {
    throw new Error(`issue ${rowNumber} lookup incomplete: missing assignees`);
  }
}

export type SweepIssueApi = {
  listRepoIssues(
    owner: string,
    repo: string,
    opts?: { state?: "open" | "closed" | "all"; type?: "issues" | "pulls"; assignedBy?: string }
  ): Promise<LinkedIssue[]>;
  getIssue(owner: string, repo: string, index: number): Promise<Task>;
  listOpenPulls?: (owner: string, repo: string) => Promise<Pull[]>;
};

export async function assignedLockReleaseJobs(
  owner: string,
  repo: string,
  repository: { default_branch: string; clone_url: string },
  action: string,
  policy: IssueWebhookPolicy & PickupPolicy,
  api: SweepIssueApi,
  exclude: ReadonlySet<number>,
  sweep: LockReleaseSweepProbes
): Promise<Omit<IssueJob, "delivery" | "receivedAt">[]> {
  const listed = await api.listRepoIssues(owner, repo, {
    state: "open",
    type: "issues",
    ...(policy.isPickedUp ? {} : { assignedBy: policy.botUsername }),
  });
  const jobs: Omit<IssueJob, "delivery" | "receivedAt">[] = [];
  const seen = new Set<number>();
  let pendingFailure: unknown;
  let sawFailure = false;
  for (const row of listed) {
    if (row.owner !== owner || row.repo !== repo) continue;
    if (typeof row.number !== "number" || !Number.isFinite(row.number)) {
      throw new Error("issue list incomplete: missing number");
    }
    if (exclude.has(row.number) || seen.has(row.number)) continue;
    seen.add(row.number);
    try {
      if (sweep.findImplementTerminal) {
        let pre: unknown;
        try {
          pre = await sweep.findImplementTerminal(owner, repo, row.number);
        } catch {
          pre = undefined;
        }
        if (isFailureSentinel(pre)) pre = undefined;
        const terminal = asTerminalInfo(pre);
        if (terminalProvesDedupeWithoutFreshData(terminal)) continue;
      }
      let issue: Task;
      issue = await api.getIssue(owner, repo, row.number);
      if (issue == null || typeof issue !== "object" || isFailureSentinel(issue)) {
        throw new Error(`issue ${row.number} lookup failed`);
      }
      requireCompleteIssueForSweep(issue, row.number, policy);
      if (isPullRequestIssue(issue) || issue.state !== "open") continue;
      if (!isIssuePickedUp(issue, policy)) continue;
      const candidate = issueJobFrom(owner, repo, issue, repository, action);
      if (sweep.findImplementTerminal) {
        let post: unknown;
        try {
          post = await sweep.findImplementTerminal(owner, repo, row.number);
        } catch {
          post = undefined;
        }
        if (!isFailureSentinel(post)) {
          const terminal = asTerminalInfo(post);
          if (terminal) {
            const terminalRow = {
              kind: "implement" as const,
              state: terminal.state as "succeeded" | "skipped",
              resultReason: terminal.resultReason,
              payload: terminal.payload as unknown as Parameters<typeof isImplementTerminal>[0]["payload"],
            };
            try {
              if (
                isImplementTerminal(
                  terminalRow as unknown as Parameters<typeof isImplementTerminal>[0],
                  candidate as unknown as Parameters<typeof isImplementTerminal>[1]
                )
              )
                continue;
            } catch {
              // A proof that needs fresh data falls through to ordinary admission below.
            }
          }
        }
      }
      if (sweep.findInflightImplement) {
        let inflight: unknown;
        try {
          inflight = await sweep.findInflightImplement(owner, repo, row.number);
        } catch {
          inflight = undefined;
        }
        if (!isFailureSentinel(inflight) && inflight != null && typeof inflight === "object") {
          const delivery = (inflight as Record<string, unknown>).delivery;
          if (typeof delivery === "string" && delivery) {
            if (sweep.delivery != null && delivery === sweep.delivery) {
              // Same-delivery replay stays eligible to finish an outstanding sit clear.
            } else {
              continue;
            }
          } else {
            continue;
          }
        }
      }
      if (sweep.getCollaboratorPermission) {
        const author = typeof issue.user?.login === "string" ? issue.user.login.trim() : "";
        if (!author) throw new Error(`issue ${row.number} lookup incomplete: missing author`);
        if (issue.user == null || typeof issue.user !== "object" || (issue as { user?: unknown }).user === undefined) {
          throw new Error(`issue ${row.number} lookup incomplete: missing author`);
        }
        const access = await cachedPushAccess(owner, repo, author, {
          getCollaboratorPermission: sweep.getCollaboratorPermission,
          ...(sweep.permissionCache ? { permissionCache: sweep.permissionCache } : {}),
        });
        if (!access.push) continue;
        const enrichedForBlockers = { ...candidate, issueAuthorPermission: access.permission };
        if (sweep.listIssueDependencies) {
          const listDeps = sweep.listIssueDependencies;
          const listPulls = sweep.listOpenPullsForBlockers ?? api.listOpenPulls;
          if (listPulls) {
            const blockers = await checkIssueBlockers(
              { listIssueDependencies: listDeps, listOpenPulls: listPulls },
              owner,
              repo,
              row.number
            );
            if (blockers.status === "blocked" || blockers.status === "stuck") continue;
          } else {
            throw new Error(`issue ${row.number} blocker lookup unavailable`);
          }
        }
        jobs.push(enrichedForBlockers);
        continue;
      }
      if (sweep.listIssueDependencies) {
        const listDeps = sweep.listIssueDependencies;
        const listPulls = sweep.listOpenPullsForBlockers ?? api.listOpenPulls;
        if (listPulls) {
          const blockers = await checkIssueBlockers(
            { listIssueDependencies: listDeps, listOpenPulls: listPulls },
            owner,
            repo,
            row.number
          );
          if (blockers.status === "blocked" || blockers.status === "stuck") continue;
        } else {
          throw new Error(`issue ${row.number} blocker lookup unavailable`);
        }
      }
      jobs.push(candidate);
    } catch (err) {
      // Park only this candidate: one forge-read failure must not discard
      // healthy siblings. The first failure is rethrown below when the sweep
      // produced no jobs, preserving the retryable 503 behavior.
      if (!sawFailure) {
        sawFailure = true;
        pendingFailure = err;
      }
    }
  }
  if (sawFailure && jobs.length === 0) throw pendingFailure;
  return jobs;
}

type AnyStore = {
  rows?: Array<{ jobKey: string; state: string; resultReason?: string | null; payload?: unknown; delivery?: string }>;
  sql?: { unsafe: (query: string, params: unknown[]) => Promise<unknown[]> };
};

function rowToTerminal(row: { state: string; resultReason?: string | null; payload?: unknown }): {
  state: string;
  resultReason: string | null;
  payload: { title?: unknown; body?: unknown; issueUpdatedAt?: unknown } | null;
} {
  return {
    state: row.state,
    resultReason: (row.resultReason ?? null) as string | null,
    payload: (row.payload ?? null) as { title?: unknown; body?: unknown; issueUpdatedAt?: unknown } | null,
  };
}

export function findTerminalProbeForStore(store: unknown): LockReleaseSweepProbes["findImplementTerminal"] {
  if (!store || typeof store !== "object") return undefined;
  const anyStore = store as AnyStore & {
    findImplementTerminal?: (owner: string, repo: string, issueNumber: number) => Promise<unknown>;
  };
  if (typeof anyStore.findImplementTerminal === "function") {
    const fn = anyStore.findImplementTerminal.bind(store);
    return (owner, repo, issueNumber) => fn(owner, repo, issueNumber);
  }
  if (Array.isArray(anyStore.rows)) {
    return async (owner, repo, issueNumber) => {
      const key = `implement:${owner}/${repo}#${issueNumber}`;
      const rows = anyStore.rows!.filter((r) => r.jobKey === key && (r.state === "succeeded" || r.state === "skipped"));
      if (rows.length === 0) return undefined;
      rows.sort((_a, _b) => 0);
      const latest = rows[rows.length - 1];
      if (!latest) return undefined;
      return rowToTerminal({ state: latest.state, resultReason: latest.resultReason ?? null, payload: latest.payload });
    };
  }
  if (anyStore.sql && typeof anyStore.sql.unsafe === "function") {
    return async (owner, repo, issueNumber) => {
      const key = `implement:${owner}/${repo}#${issueNumber}`;
      const rows = (await anyStore.sql!.unsafe(
        `SELECT state, result_reason, payload FROM review_jobs WHERE job_key = $1 AND state IN ('succeeded', 'skipped') ORDER BY id DESC LIMIT 1`,
        [key]
      )) as Array<{ state: unknown; result_reason: unknown; payload: unknown }>;
      const row = rows[0];
      if (!row) return undefined;
      let payload: { title?: unknown; body?: unknown; issueUpdatedAt?: unknown } | null = null;
      const rawPayload = row.payload;
      if (typeof rawPayload === "string" && rawPayload) {
        try {
          payload = JSON.parse(rawPayload) as typeof payload;
        } catch {
          payload = null;
        }
      } else if (rawPayload && typeof rawPayload === "object") {
        payload = rawPayload as unknown as typeof payload;
      }
      return {
        state: String(row.state),
        resultReason: row.result_reason == null ? null : String(row.result_reason),
        payload,
      };
    };
  }
  return undefined;
}

export function findInflightProbeForStore(store: unknown): LockReleaseSweepProbes["findInflightImplement"] {
  if (!store || typeof store !== "object") return undefined;
  const anyStore = store as AnyStore & {
    findInflightImplement?: (owner: string, repo: string, issueNumber: number) => Promise<unknown>;
  };
  if (typeof anyStore.findInflightImplement === "function") {
    const fn = anyStore.findInflightImplement.bind(store);
    return (owner, repo, issueNumber) => fn(owner, repo, issueNumber);
  }
  if (Array.isArray(anyStore.rows)) {
    return async (owner, repo, issueNumber) => {
      const key = `implement:${owner}/${repo}#${issueNumber}`;
      const found = anyStore.rows!.find((r) => r.jobKey === key && (r.state === "queued" || r.state === "leased"));
      if (!found) return undefined;
      return { delivery: String(found.delivery ?? "") };
    };
  }
  if (anyStore.sql && typeof anyStore.sql.unsafe === "function") {
    return async (owner, repo, issueNumber) => {
      const key = `implement:${owner}/${repo}#${issueNumber}`;
      const rows = (await anyStore.sql!.unsafe(
        `SELECT delivery FROM review_jobs WHERE job_key = $1 AND state IN ('queued', 'leased') ORDER BY id LIMIT 1`,
        [key]
      )) as Array<{ delivery: unknown }>;
      const row = rows[0];
      if (!row) return undefined;
      return { delivery: String(row.delivery ?? "") };
    };
  }
  return undefined;
}
