/**
 * Pi writer provenance (jumi#1115).
 *
 * Maps a Pi route to the durable writer identity the reviewer consumes.
 * The store reuses the existing forge/repo/head provenance and
 * publication-intent semantics; only the stamp construction is Pi-specific.
 *
 * Identity rule: model identity is `provider` + `model` only. The profile
 * (display) name, payer (who is billed), funding pool, effort/thinking
 * level, credential reference, endpoint, and job display text never create
 * a distinct writer. Family grouping stays with the routing slice: this
 * module records exact identities, never family decisions.
 */

import {
  abandonProvenanceIntent,
  confirmProvenancePublication,
  ensureProvenanceIntent,
  noteProvenanceRunners,
} from "./implement.ts";
import type { PiResolvedRoute } from "./pi_profiles.ts";
import { normalizeForge, ProvenanceCollector, type ProvenanceStore } from "./provenance.ts";
import type { RunnerStamp } from "./runners.ts";
import { gitConfigArgs, runGit } from "./workspace.ts";

/**
 * Writer stamp for one Pi route. Only provider and model survive: effort,
 * payer, pool, profile name, and credentials are billing/display metadata,
 * not authorship.
 */
function piRunnerStampForRoute(route: Pick<PiResolvedRoute, "provider" | "model">): RunnerStamp {
  const type = String(route.provider ?? "").trim();
  const model = String(route.model ?? "").trim();
  if (!type || !model) throw new Error("pi provenance needs a provider and model");
  return { type, model };
}

/** Relevant `git status --porcelain` lines: everything except harness scratch. */
function piRelevantPorcelainLines(status: string): string[] {
  const out: string[] = [];
  for (const line of status.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const rest = line.length >= 4 ? line.slice(3) : line;
    const parts = rest.includes(" -> ") ? rest.split(" -> ") : [rest];
    let relevant = false;
    for (let part of parts) {
      part = part.trim();
      if (part.startsWith('"') && part.endsWith('"') && part.length >= 2) part = part.slice(1, -1);
      if (part.endsWith("/")) part = part.slice(0, -1);
      if (part !== ".jumi-tmp" && !part.startsWith(".jumi-tmp/") && part !== "") {
        relevant = true;
        break;
      }
    }
    if (relevant) out.push(line);
  }
  return out;
}

/**
 * Best-effort worktree snapshot for hop narrowing. Returns the relevant
 * porcelain lines joined ("" when verifiably clean) or `undefined` when
 * the worktree state cannot be proved (missing git, failed status).
 * Unknown stays conservative: the caller must count the attempt.
 */
async function piSnapshotWorktreeStatus(workdir: string): Promise<string | undefined> {
  if (!workdir) return undefined;
  try {
    const proc = Bun.spawn(["git", "status", "--porcelain"], {
      cwd: workdir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (exitCode !== 0) return undefined;
    return piRelevantPorcelainLines(stdout).join("\n");
  } catch {
    return undefined;
  }
}

/**
 * Decide which hop attempts contributed. Only a non-terminal attempt whose
 * snapshot is identical before and after (verifiably left the tree
 * unchanged) is excluded. Unknown snapshots (`undefined` on either side)
 * stay conservative and count the attempt. The terminal attempt always
 * counts: it is the publisher even when it adds no new lines on top of
 * retained changes.
 */
function piIncludedHopIndices(
  snapshots: ReadonlyArray<{ before: string | undefined; after: string | undefined }>
): number[] {
  const out: number[] = [];
  for (let i = 0; i < snapshots.length; i++) {
    const snap = snapshots[i]!;
    const isTerminal = i === snapshots.length - 1;
    if (!isTerminal && snap.before !== undefined && snap.after !== undefined && snap.before === snap.after) {
      continue;
    }
    out.push(i);
  }
  return out;
}

export interface PiProvenanceOpts {
  provenance: ProvenanceStore;
  provenanceJob: { jobId: number; jobKey: string; delivery: string; kind: string; forge: string; issueNumber: number };
  job: { owner: string; repo: string };
  logger: (message: string) => void;
}

/** Build provenance opts for a Pi worker job and ensure its intent (no-op when unset). */
export async function preparePiWorkerProvenance(args: {
  provenance?: ProvenanceStore;
  provenanceJob?: PiProvenanceOpts["provenanceJob"];
  owner: string;
  repo: string;
  prNumber: number;
  branch: string;
  logger: (message: string) => void;
}): Promise<PiProvenanceOpts | undefined> {
  if (!args.provenance || !args.provenanceJob) return undefined;
  const opts: PiProvenanceOpts = {
    provenance: args.provenance,
    provenanceJob: args.provenanceJob,
    job: { owner: args.owner, repo: args.repo },
    logger: args.logger,
  };
  await ensurePiWorkerProvenanceIntent(opts, { prNumber: args.prNumber, branch: args.branch }, args.logger);
  return opts;
}

/** Ensure the publication intent for a Pi worker job (same semantics as legacy). */
async function ensurePiWorkerProvenanceIntent(
  opts: PiProvenanceOpts,
  target: { prNumber: number; branch: string },
  log: (message: string) => void
): Promise<void> {
  type EnsureOpts = Parameters<typeof ensureProvenanceIntent>[0];
  await ensureProvenanceIntent(
    { provenance: opts.provenance, provenanceJob: opts.provenanceJob, job: opts.job as EnsureOpts["job"], logger: log },
    target,
    log
  );
}

/**
 * Build the Pi writer collector from hop snapshots: actual contributing
 * model identities, not the configured first route or the terminal stamp
 * alone. A non-terminal attempt that verifiably left the tree unchanged is
 * excluded; ambiguous snapshots stay conservative. Notes the intent and
 * returns the collector, or undefined when nothing can be attributed.
 */
async function notePiWorkerContributors(
  opts: PiProvenanceOpts,
  snapshots: ReadonlyArray<{ route: PiResolvedRoute; before: string | undefined; after: string | undefined }>,
  terminalRoute: PiResolvedRoute,
  log: (message: string) => void
): Promise<ProvenanceCollector | undefined> {
  try {
    const narrowed = snapshots.map((s) => ({ before: s.before, after: s.after }));
    const included = narrowed.length > 0 ? piIncludedHopIndices(narrowed) : [0];
    const routes = snapshots.map((s) => s.route);
    const stamps: RunnerStamp[] = [];
    for (const idx of included) {
      const route = routes[idx] ?? terminalRoute;
      try {
        stamps.push(piRunnerStampForRoute(route));
      } catch {
        // Never fail the job on provenance shaping.
      }
    }
    if (stamps.length === 0) {
      try {
        stamps.push(piRunnerStampForRoute(terminalRoute));
      } catch {
        // Never fail the job on provenance shaping.
      }
    }
    if (stamps.length === 0) return undefined;
    let publisher: RunnerStamp | null = null;
    try {
      publisher = piRunnerStampForRoute(terminalRoute);
    } catch {
      publisher = null;
    }
    const collector = new ProvenanceCollector();
    collector.noteContributors(stamps, publisher);
    type NoteOpts = Parameters<typeof noteProvenanceRunners>[0];
    await noteProvenanceRunners(
      { provenance: opts.provenance, provenanceJob: opts.provenanceJob, logger: log } as NoteOpts,
      collector,
      log
    );
    return collector;
  } catch {
    return undefined;
  }
}

/**
 * Confirm the published PR head for a Pi worker job. Only pushed heads
 * confirm; callers keep no-op/blocked/failed pushes on the outer terminal
 * abandon so a racing review never gets an attestation from guessed
 * authorship. A parent-only merge (new head, same tree) records no new
 * model author and preserves prior provenance when known.
 */
export async function confirmPiWorkerPublication(
  opts: PiProvenanceOpts,
  input: {
    kind: string;
    owner: string;
    repo: string;
    branch: string;
    prNumber: number;
    headSha: string;
    previousHeadSha?: string;
    collector: ProvenanceCollector;
    workdir: string;
    env: Record<string, string | undefined>;
    abortSignal?: AbortSignal;
  },
  log: (message: string) => void
): Promise<void> {
  try {
    type ConfirmOpts = Parameters<typeof confirmProvenancePublication>[0];
    const asConfirmOpts = (extra: Record<string, never>): ConfirmOpts =>
      ({ provenance: opts.provenance, provenanceJob: opts.provenanceJob, job: opts.job, logger: log }) as ConfirmOpts;
    if (input.kind !== "implement" && input.previousHeadSha) {
      let treeSame = false;
      try {
        const runDiff = (args: string[]) =>
          input.abortSignal
            ? runGit([...gitConfigArgs(), ...args], { cwd: input.workdir, env: input.env, signal: input.abortSignal })
            : runGit([...gitConfigArgs(), ...args], { cwd: input.workdir, env: input.env });
        await runDiff(["diff", "--quiet", input.previousHeadSha, input.headSha, "--"]);
        treeSame = true;
      } catch {
        treeSame = false;
      }
      if (treeSame) {
        try {
          const forge = normalizeForge(opts.provenanceJob.forge);
          const previous = await opts.provenance.getByHead(forge, input.owner, input.repo, input.previousHeadSha);
          if (previous && (previous.contributors.length > 0 || previous.publisher)) {
            const preserved = new ProvenanceCollector();
            preserved.noteContributors(previous.contributors, previous.publisher ?? null);
            await confirmProvenancePublication(
              asConfirmOpts({}),
              { prNumber: input.prNumber, branch: input.branch, headSha: input.headSha, collector: preserved },
              log
            );
          } else {
            type AbandonOpts = Parameters<typeof abandonProvenanceIntent>[0];
            await abandonProvenanceIntent(
              { provenance: opts.provenance, provenanceJob: opts.provenanceJob, logger: log } as AbandonOpts,
              "parent-only merge with unknown authorship",
              log
            );
          }
        } catch {
          // Best-effort: the push already landed.
        }
        return;
      }
    }
    await confirmProvenancePublication(
      asConfirmOpts({}),
      { prNumber: input.prNumber, branch: input.branch, headSha: input.headSha, collector: input.collector },
      log
    );
  } catch {
    // Best-effort: the push already landed; a failed settlement keeps the
    // pending intent for a later round rather than failing the job.
  }
}

/** One hop attempt's worktree evidence for writer attribution. */
export interface PiHopSnapshot {
  route: PiResolvedRoute;
  before: string | undefined;
  after: string | undefined;
}

/** Empty hop evidence list for one worker job. */
export function createPiHopSnapshots(): PiHopSnapshot[] {
  return [];
}

/** Best-effort worktree snapshot for hop narrowing (never in a seam workdir). */
export async function takePiHopSnapshot(workdir: string, seamWorkdir: string | undefined): Promise<string | undefined> {
  if (seamWorkdir !== undefined) return undefined;
  return piSnapshotWorktreeStatus(workdir);
}

/** Record one attempt's evidence for the terminal attribution. */
export function pushPiHopSnapshot(
  snapshots: PiHopSnapshot[],
  route: PiResolvedRoute,
  before: string | undefined,
  after: string | undefined
): void {
  snapshots.push({ route, before, after });
}

/**
 * Settle writer provenance after the release: note actual contributors,
 * then confirm only pushed heads. No-op/blocked/failed pushes keep the
 * pending intent so a racing review never attests from guessed authorship.
 */
export async function settlePiWorkerProvenance(input: {
  provenanceOpts: PiProvenanceOpts | undefined;
  snapshots: ReadonlyArray<PiHopSnapshot>;
  route: PiResolvedRoute | undefined;
  resultStatus: string;
  prNumber: number;
  kind: string;
  owner: string;
  repo: string;
  branch: string;
  previousHeadSha?: string;
  workdir: string;
  env: Record<string, string | undefined>;
  abortSignal?: AbortSignal;
  log: (message: string) => void;
}): Promise<void> {
  const opts = input.provenanceOpts;
  if (!opts || !input.route) return;
  const collector = await notePiWorkerContributors(opts, input.snapshots, input.route, input.log);
  if ((input.resultStatus !== "pr" && input.resultStatus !== "pushed") || !collector) return;
  let headSha = "";
  try {
    const runHead = (args: string[]) =>
      input.abortSignal
        ? runGit([...gitConfigArgs(), ...args], { cwd: input.workdir, env: input.env, signal: input.abortSignal })
        : runGit([...gitConfigArgs(), ...args], { cwd: input.workdir, env: input.env });
    headSha = (await runHead(["rev-parse", "HEAD"])).trim();
  } catch {
    headSha = "";
  }
  if (!headSha) return;
  await confirmPiWorkerPublication(
    opts,
    {
      kind: input.kind,
      owner: input.owner,
      repo: input.repo,
      branch: input.branch,
      prNumber: input.prNumber,
      headSha,
      previousHeadSha: input.previousHeadSha,
      collector,
      workdir: input.workdir,
      env: input.env,
      ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
    },
    input.log
  );
}
