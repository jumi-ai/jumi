/**
 * Pi worker provenance session for `pi_jobs.ts` (jumi#1115).
 *
 * Keeps the durable exact-head writer record next to the hop without
 * growing `pi_jobs.ts` past the file-size ratchet. All provenance
 * semantics live in `pi_provenance.ts`; this module only groups the
 * `pi_jobs.ts` call sites (prepare, hop snapshots, contributor narrowing,
 * head confirmation, terminal abandon) behind a small session object.
 */

import type { PiResolvedRoute } from "./pi_profiles.ts";
import {
  abandonPiWorkerNoPushIntent,
  confirmPiWorkerPublication,
  notePiWorkerContributors,
  type PiProvenanceOpts,
  piSnapshotWorktreeStatus,
  preparePiWorkerProvenance,
} from "./pi_provenance.ts";
import type { ProvenanceCollector, ProvenanceStore } from "./provenance.ts";
import { gitConfigArgs, runGit } from "./workspace.ts";

export type { PiProvenanceOpts };
export { abandonPiWorkerNoPushIntent };

type PiHopSnapshot = {
  route: PiResolvedRoute;
  before: string | undefined;
  after: string | undefined;
};

export interface PiWorkerProvenanceSession {
  opts: PiProvenanceOpts | undefined;
  snapshots: PiHopSnapshot[];
}

function piProvenanceBranchName(issueNumber: number, title: string): string {
  const slug =
    (title ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "task";
  return `jumi/issue-${issueNumber}-${slug}`;
}

export async function startPiWorkerProvenanceSession(
  job: {
    provenance?: ProvenanceStore;
    provenanceJob?: PiProvenanceOpts["provenanceJob"];
    owner: string;
    repo: string;
    kind: string;
    prNumber?: number;
    issueNumber: number;
    title?: string;
  },
  release: { branch?: string } | undefined,
  log: (message: string) => void
): Promise<PiWorkerProvenanceSession> {
  const opts = await preparePiWorkerProvenance({
    provenance: job.provenance,
    provenanceJob: job.provenanceJob,
    owner: job.owner,
    repo: job.repo,
    prNumber: job.kind === "implement" ? 0 : (job.prNumber ?? 0),
    branch:
      release?.branch ?? (job.kind === "implement" ? piProvenanceBranchName(job.issueNumber, job.title ?? "") : ""),
    logger: log,
  });
  return { opts, snapshots: [] };
}

export function snapshotPiHopWorktree(workdir: string, seamWorkdir: string | undefined): Promise<string | undefined> {
  if (seamWorkdir !== undefined) return Promise.resolve(undefined);
  return piSnapshotWorktreeStatus(workdir);
}

export async function collectPiWorkerProvenance(
  session: PiWorkerProvenanceSession,
  terminalRoute: PiResolvedRoute,
  log: (message: string) => void
): Promise<ProvenanceCollector | undefined> {
  if (!session.opts) return undefined;
  return notePiWorkerContributors(session.opts, session.snapshots, terminalRoute, log);
}

export async function confirmPiWorkerHeadProvenance(
  provenanceOpts: PiProvenanceOpts | undefined,
  collector: ProvenanceCollector | undefined,
  release: { branch: string; env: Record<string, string | undefined>; headSha?: string },
  workdir: string,
  job: { kind: string; owner: string; repo: string; prNumber?: number; headSha?: string; abortSignal?: AbortSignal },
  result: { status: string; prNumber?: number },
  log: (message: string) => void
): Promise<void> {
  if ((result.status !== "pr" && result.status !== "pushed") || !provenanceOpts || !collector) return;
  let headSha = "";
  try {
    const runHead = (gitArgs: string[]) =>
      job.abortSignal
        ? runGit([...gitConfigArgs(), ...gitArgs], { cwd: workdir, env: release.env, signal: job.abortSignal })
        : runGit([...gitConfigArgs(), ...gitArgs], { cwd: workdir, env: release.env });
    headSha = (await runHead(["rev-parse", "HEAD"])).trim();
  } catch {
    headSha = "";
  }
  if (!headSha) return;
  const resolvedPrNumber =
    result.status === "pr" ? (result.prNumber ?? job.prNumber ?? 0) : (job.prNumber ?? result.prNumber ?? 0);
  await confirmPiWorkerPublication(
    provenanceOpts,
    {
      kind: job.kind,
      owner: job.owner,
      repo: job.repo,
      branch: release.branch,
      prNumber: resolvedPrNumber,
      headSha,
      previousHeadSha: release.headSha ?? job.headSha,
      collector,
      workdir,
      env: release.env,
      ...(job.abortSignal ? { abortSignal: job.abortSignal } : {}),
    },
    log
  );
}

export async function abandonPiWorkerTerminalProvenance(
  provenanceOpts: PiProvenanceOpts | undefined,
  result: { status: string; reason?: unknown },
  log: (message: string) => void
): Promise<void> {
  if (
    !provenanceOpts ||
    (result.status !== "no-changes" &&
      result.status !== "skipped" &&
      result.status !== "cancelled" &&
      result.status !== "up-to-date" &&
      result.status !== "stuck")
  ) {
    return;
  }
  const detail = result.status === "skipped" && typeof result.reason === "string" ? result.reason : result.status;
  await abandonPiWorkerNoPushIntent(provenanceOpts, detail, log);
}
