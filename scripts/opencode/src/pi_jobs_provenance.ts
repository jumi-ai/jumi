/**
 * Pi worker provenance session for `pi_jobs.ts` (jumi#1115).
 *
 * Keeps the durable exact-head writer record next to the hop without
 * growing `pi_jobs.ts` past the file-size ratchet. All provenance
 * semantics live in `pi_provenance.ts`; this module only groups the
 * `pi_jobs.ts` call sites (prepare, hop snapshots, contributor narrowing,
 * head confirmation, terminal abandon) behind a small session object.
 */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { piParentGitReadOnlyEnv, runPiParentGit } from "./pi_parent_git.ts";
import type { PiAdapterResult, PiResolvedRoute } from "./pi_profiles.ts";
import {
  abandonPiWorkerNoPushIntent,
  confirmPiWorkerPublication,
  notePiWorkerContributors,
  type PiProvenanceOpts,
  piSnapshotWorktreeStatus,
  preparePiWorkerProvenance,
} from "./pi_provenance.ts";
import type { ProvenanceCollector, ProvenanceStore } from "./provenance.ts";
import { JUMI_SENTINEL_FILES } from "./sentinels.ts";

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

const STREAM_INTERRUPTED_HOP_RE = /stream interrupted \(provider HTTP \d+\)/i;

export function isStreamInterruptedHopResult(result: PiAdapterResult | undefined): boolean {
  return (
    result?.kind === "provider-failure" &&
    result.retryable === true &&
    STREAM_INTERRUPTED_HOP_RE.test(result.message ?? "")
  );
}

export type PiHopStagedInput = { path: string; content: string };

/**
 * Snapshot parent-staged sentinel inputs before an attempt so a clean hop can
 * restore them after `reset`/`clean` (route edits never survive, and the
 * pristine feedback/CI/PR seeds stay readable by the successor route).
 */
export async function capturePiHopStagedInputs(workdir: string): Promise<PiHopStagedInput[]> {
  const captured: PiHopStagedInput[] = [];
  for (const name of JUMI_SENTINEL_FILES) {
    const path = join(workdir, name);
    try {
      captured.push({ path, content: await readFile(path, "utf8") });
    } catch {
      // Missing is the common case; an unreadable sentinel is not restored.
    }
  }
  return captured;
}

export async function resetPiHopWorktreeForCleanHop(
  snapshots: PiHopSnapshot[],
  workdir: string,
  env: Record<string, string>,
  seamWorkdir?: string | undefined,
  stagedInputs: readonly PiHopStagedInput[] = []
): Promise<boolean> {
  const prev = snapshots.at(-1);
  const confirmClean = async (): Promise<boolean> => {
    const after = await piSnapshotWorktreeStatus(workdir);
    if (after === undefined) return false;
    const expected = prev?.before ?? "";
    if (after !== expected) return false;
    if (prev && prev.before !== undefined && prev.after !== undefined) prev.after = prev.before;
    return true;
  };
  // A caller-provided worktree is never modified. The handoff is clean only
  // when a read-only snapshot proves no repository edits exist right now.
  if (seamWorkdir !== undefined) {
    const current = await piSnapshotWorktreeStatus(workdir);
    if (current !== "") return false;
    return confirmClean();
  }
  const gitEnv = piParentGitReadOnlyEnv({ ...process.env, ...env });
  try {
    await runPiParentGit(["reset", "--hard", "HEAD"], { cwd: workdir, env: gitEnv });
    await runPiParentGit(["clean", "-fd", "-e", ".jumi-tmp"], { cwd: workdir, env: gitEnv });
    for (const { path, content } of stagedInputs) await writeFile(path, content, "utf8");
  } catch {
    return false;
  }
  return confirmClean();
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
  if (result.status !== "pr" && result.status !== "pushed") return;
  if (!provenanceOpts) return;
  if (!collector) {
    // The push landed but no Pi writer could be attributed (for example the
    // route carried no provider/model). Never strand the intent as pending
    // for the exact published head and never guess authorship: abandon so
    // the reviewer lookup resolves unknown instead of blocking.
    await abandonPiWorkerNoPushIntent(
      provenanceOpts,
      `published ${result.status} without attributable Pi writers`,
      log
    );
    return;
  }
  let headSha = "";
  try {
    const runHead = (gitArgs: string[]) =>
      job.abortSignal
        ? runPiParentGit(gitArgs, { cwd: workdir, env: release.env, signal: job.abortSignal })
        : runPiParentGit(gitArgs, { cwd: workdir, env: release.env });
    headSha = (await runHead(["rev-parse", "HEAD"])).trim();
  } catch {
    headSha = "";
  }
  if (!headSha) {
    // The push landed but the exact head cannot be proved. Abandon rather
    // than confirm a guessed head or strand the intent as pending.
    await abandonPiWorkerNoPushIntent(provenanceOpts, `published ${result.status} without resolvable head`, log);
    return;
  }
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
  // Every non-publish return settles here, not just the currently known
  // no-push statuses: pushed (`pr`/`pushed`) already confirmed, and any
  // other terminal (including future blocked/failed/error returns) must not
  // strand a pending intent. Abandon is a no-op for confirmed/failed
  // intents, matching the outer worker settlement for the same Pi intent.
  if (!provenanceOpts) return;
  if (result.status === "pr" || result.status === "pushed") return;
  const detail = result.status === "skipped" && typeof result.reason === "string" ? result.reason : result.status;
  await abandonPiWorkerNoPushIntent(provenanceOpts, detail, log);
}
