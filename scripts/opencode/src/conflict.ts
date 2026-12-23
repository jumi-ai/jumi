import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stageIssueAttachments } from "./attachments.ts";
import { pushClaimedBranchWithAutomergeRestore } from "./automerge.ts";
import {
  beginCheckpointing,
  checkpointRefForJob,
  DEFAULT_CHECKPOINT_INTERVAL_MS,
  deleteCheckpointForIssueViaForge,
  deleteCheckpointRef,
  restoreCheckpoint,
  sweepCheckpointsBestEffort,
} from "./checkpoint.ts";
import { CHILD_FORBIDDEN_KEYS, CHILD_FORBIDDEN_PREFIXES } from "./child_env.ts";
import { isChildStrippedKey } from "./child_git_proxy.ts";
import { buildCiMarkdown, CI_LOG_FILE, inspectCi } from "./ci.ts";
import {
  beginClaimedWorktree,
  type ClaimedLoop,
  commitIfDirty,
  inspectRemoteContainsDefault,
  isClaimedEarlyResult,
  openClaimedLoop,
  recheckAssignedAndOpen,
  runClaimedLoop,
  STAGE_ALL_ARGS,
  skipClaimedWork,
  stripSentinels,
  throwIfAborted,
  withoutEngineTempPorcelain,
  worktreePorcelain,
} from "./claimed_worktree.ts";
import {
  type EngineResult,
  type EngineRunOptions,
  resolveEngine,
  throwIfEngineFailed,
  thrownRunner,
} from "./engine.ts";
import { registeredEngine } from "./engine_dispatch.ts";
import {
  attachmentsTrackedReason,
  engineScratchTrackedReason,
  tipTracksAttachments,
  tipTracksEngineScratch,
} from "./engine_scratch.ts";
import { forgeCommitterEmail, forgeCommitterName } from "./forge.ts";
import { isEligibleWorkerPR, resolveWorkerPullRequest, upsertWorkerComment, workerMarker } from "./gitea_issues.ts";
import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import { type HandoffKey, type HandoffStore, handoffKeyForJob, handoffsFor, injectStoredHandoff } from "./handoff.ts";
import { hasIgnoreConflictsLabel, isIgnoreConflictsAuthor } from "./ignore_conflicts.ts";
import {
  buildTaskMarkdown,
  ensureProvenanceIntent,
  failProvenanceIntent,
  type HelmRunner,
  type ImplementOptions,
  noteProvenanceRunners,
  type OpenCodeRunner,
  provenanceForgeFor,
  saveWorkerHandoff,
  workerPublishSecrets,
} from "./implement.ts";
import { gateShipAfterOpenCode, jobWithIssue, type ShipGate, snapshotFromJob } from "./issue_recheck.ts";
import { confirmMergeOnlyProvenance } from "./merge_provenance.ts";
import { withIssueAuthorPermission } from "./permissions.ts";
import type { Pull } from "./ports.ts";
import { ProvenanceCollector } from "./provenance.ts";
import { pushConfirmForJobOpts } from "./push_confirm.ts";
import { isQuotaError, isQuotaText, quotaStuckReasonForText } from "./quota.ts";
import { throwIfQuotaWait } from "./quota_wait.ts";
import { fallbackPolicyDeployment, resolveRepoPolicy } from "./repo_policy.ts";
import { applyRepoChain, type ConflictRegenerateEntry } from "./repo_settings.ts";
import { runRepoSetupForKind } from "./repo_setup.ts";
import { appendRunnerStamp, type RunnerStamp } from "./runners.ts";
import { type StandingPodRuntime, standingPodRuntime } from "./runtime.ts";
import { JUMI_SENTINEL_FILES, sentinelTrackedReason, tipAddedSentinels } from "./sentinels.ts";
import { type SkipLatchKey, type SkipLatchStore, skipLatchesFor, skipLatchStoreFromPath } from "./skip_latches.ts";
import { MERGE_DEFAULT_STUCK_TEXT } from "./skip_why_texts.ts";
import { stickyFailureDetail } from "./sticky_failure.ts";
import { buildActiveWorkerEngine } from "./sticky_worker.ts";
import { appendStuckLatchFingerprint, fingerprintError, markQuotaStuckLatch } from "./stuck.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import { pathExists } from "./util/fs.ts";
import { WorkerResultStore } from "./worker_mcp.ts";
import { type GitRunner, workerOpenCodeChildEnvWithGradleSeed } from "./workspace.ts";

export const CONFLICT_TIMEOUT_MS = 60 * 60 * 1000;
export const MAX_CONFLICT_ROUNDS = 3;

/** Clean-state note written when an up-to-date check clears a stale conflict failure sticky. */
function conflictCleanNote(defaultBranch: string): string {
  return `Merged ${defaultBranch} cleanly; nothing to push.`;
}

/**
 * Whether a worker sticky body holds a conflict failure: the text after the
 * marker starts with `Jumi failed:` or with the bare merge-default stuck
 * text. Every other sticky (implementing, review, quota, ...) is left alone.
 */
function isConflictFailureSticky(fullBody: string, marker: string): boolean {
  const idx = fullBody.indexOf(marker);
  const after = (idx === -1 ? fullBody : fullBody.slice(idx + marker.length)).trimStart();
  return after.startsWith("Jumi failed:") || after.startsWith(MERGE_DEFAULT_STUCK_TEXT);
}

const GENERATED_LOCKS = new Set(["Chart.lock", "requirements.lock"]);

/** Per-command bound for a `conflict_regenerate` entry, inside the conflict timeout. */
const CONFLICT_REGEN_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Shell command runner for a `conflict_regenerate` entry. The default spawn
 * runs `sh -c <command>` in the lockfile's directory with the sanitized
 * child env. Tests inject a fake and assert the env carries no forge token.
 */
export type ConflictRegenRunner = (
  command: string,
  opts: { cwd: string; env: Record<string, string | undefined> }
) => Promise<string | undefined>;

export type ConflictResult =
  | { status: "pushed"; prNumber: number; htmlUrl: string }
  | { status: "up-to-date" }
  | { status: "stuck"; reason?: string }
  | { status: "skipped"; reason: string }
  | { status: "cancelled" };

interface MergeThrowRecord {
  headSha: string;
  baseSha: string;
  errorHash?: string;
}

export interface MergeDefaultFailedMarker {
  prNumber: number;
  headSha: string;
  baseSha: string;
}

export interface ConflictState {
  prNumber: number;
  round: number;
  lastHeadSha: string;
  lastBaseSha: string;
  updatedAt: string;
  mergeThrow?: MergeThrowRecord;
  /** Positive evidence the bare merge-default latch came from a genuine failed default merge. */
  mergeDefaultFailed?: MergeDefaultFailedMarker;
}

type MergeDefaultStatus = "up-to-date" | "merged" | "stuck" | "conflicted";

export interface MergeDefaultResult {
  status: MergeDefaultStatus;
  headSha: string;
  baseSha: string;
  openCodeRan: boolean;
  conflicted: boolean;
  /** Set when a runner resolved the conflict; the one that actually ran. */
  runner?: RunnerStamp;
  /** Chain position of `runner`; lets provenance include an earlier hopped runner. */
  runnerChainIndex?: number;
  /** Narrowed writer set for the merge engine call (clean hops excluded). */
  contributors?: RunnerStamp[];
}

export interface MergeDefaultIntoWorktreeOpts {
  git: GitRunner;
  env: Record<string, string | undefined>;
  worktree: string;
  /**
   * The computer this engine run boots. Required so a future caller can't
   * silently bypass the seam: the conflict engine always runs through
   * `runtime.runRuntimeEngine`.
   */
  runtime: StandingPodRuntime;
  loop: ClaimedLoop;
  defaultBranch: string;
  headRef: string;
  job: IssueJob;
  pr: Pull;
  /**
   * Parent forge client for attachment staging (parent credentials only).
   * `getRepo` resolves the `<owner>/jumi-config` owner file for the settings read.
   */
  api?: import("./attachments.ts").AttachmentApi & {
    getRepoFile?: (
      owner: string,
      repo: string,
      path: string,
      ref: string
    ) => Promise<{ found: boolean; content?: string }>;
    getRepo?: (owner: string, repo: string) => Promise<{ default_branch?: string }>;
  };
  model: string;
  variant?: string;
  home: string;
  sanitizeOpenCodeEnv?: boolean;
  extraEnv: Record<string, string>;
  maxOutputBytes?: number;
  timeoutMs?: number;
  openCodeRunner: OpenCodeRunner;
  helmRunner?: HelmRunner;
  /**
   * Explicit `conflict_regenerate` entries. When set (even empty) it wins;
   * otherwise the default-branch `.jumi.yml` is read. Never the PR head.
   */
  conflictRegenerate?: ConflictRegenerateEntry[];
  /** Injected shell runner for `conflict_regenerate` commands (tests). */
  regenRunner?: ConflictRegenRunner;
  /** Per-command timeout override for `conflict_regenerate` (tests). */
  regenTimeoutMs?: number;
  logger?: (message: string) => void;
  abortSignal?: AbortSignal;
  onPid?: (pid: number) => void | Promise<void>;
  ciMarkdown?: string;
  jobId?: string;
  skipCleanMerge?: boolean;
  /**
   * Clean-only merge: merge the default branch only when it applies
   * cleanly. Any conflict (including generated locks and
   * `conflict_regenerate` entries) aborts the merge and returns
   * `{ status: "conflicted" }` without lock regeneration, repo commands,
   * or the engine. A clean merge behaves exactly as today.
   */
  cleanOnly?: boolean;
  /** Stored previous-round note; saved from the worktree before sentinels are stripped. */
  handoffStore?: HandoffStore;
  handoffKey?: HandoffKey;
  /** Repository setup block (`<repo_setup ...>`) to append to `JUMI_TASK.md`. */
  repoSetupBlock?: string;
  /** Called with the runner that ran, before any engine failure is thrown. */
  onRunner?: (runner: RunnerStamp, chainIndex?: number) => void;
  /** Parent-owned worker MCP server for conflict spawns (tool wiring only). */
  workerMcp?: { url: string; token: string };
  /** In-memory worker result store backing `workerMcp` (tool-first handoff). */
  workerStore?: import("./worker_mcp.ts").WorkerResultStore;
  /** Exact note Jumi injected before the run (null when none); untouched files stay unsaved. */
  handoffSeed?: string | null;
  /** Runner chain for secret scrubbing (Claude keys) before the handoff store write. */
  chain?: readonly import("./runners.ts").NamedRunner[];
}

function logDefault(message: string) {
  console.log(`[conflict] ${message}`);
}

function emptyConflictState(): ConflictState {
  return { prNumber: 0, round: 0, lastHeadSha: "", lastBaseSha: "", updatedAt: "" };
}

function parseConflictState(parsed: unknown): ConflictState {
  if (!parsed || typeof parsed !== "object") return emptyConflictState();
  const state = parsed as ConflictState & { mergeThrow?: unknown; mergeDefaultFailed?: unknown };
  const base: ConflictState = {
    prNumber: typeof state.prNumber === "number" ? state.prNumber : 0,
    round: typeof state.round === "number" ? state.round : 0,
    lastHeadSha: typeof state.lastHeadSha === "string" ? state.lastHeadSha : "",
    lastBaseSha: typeof state.lastBaseSha === "string" ? state.lastBaseSha : "",
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : "",
  };
  const rawThrow = state.mergeThrow;
  if (rawThrow && typeof rawThrow === "object") {
    const rec = rawThrow as { headSha?: unknown; baseSha?: unknown; errorHash?: unknown };
    if (typeof rec.headSha === "string" && rec.headSha && typeof rec.baseSha === "string" && rec.baseSha) {
      const record: MergeThrowRecord = { headSha: rec.headSha, baseSha: rec.baseSha };
      if (typeof rec.errorHash === "string" && rec.errorHash) record.errorHash = rec.errorHash;
      base.mergeThrow = record;
    }
  }
  const rawFailed = state.mergeDefaultFailed;
  if (rawFailed && typeof rawFailed === "object") {
    const rec = rawFailed as { prNumber?: unknown; headSha?: unknown; baseSha?: unknown };
    if (
      typeof rec.prNumber === "number" &&
      Number.isInteger(rec.prNumber) &&
      rec.prNumber > 0 &&
      typeof rec.headSha === "string" &&
      rec.headSha &&
      typeof rec.baseSha === "string" &&
      rec.baseSha
    ) {
      base.mergeDefaultFailed = { prNumber: rec.prNumber, headSha: rec.headSha, baseSha: rec.baseSha };
    }
  }
  return base;
}

export async function readConflictLatch(store: SkipLatchStore, key: SkipLatchKey): Promise<ConflictState> {
  return parseConflictState((await store.get(key)).conflict);
}

export async function writeConflictLatch(
  store: SkipLatchStore,
  key: SkipLatchKey,
  state: ConflictState
): Promise<void> {
  await store.put(key, { conflict: state });
}

/**
 * One retry per head/base after a `mergeDefaultIntoWorktree` throw. The
 * first throw on a pair records the pair (plus a `fingerprintError` hash for
 * diagnostics) without marking it attempted or incrementing the round, so the
 * requeue runs the merge again. A second throw on the same pair — any error —
 * records the attempt exactly as before. Success, up-to-date, or a different
 * pair clears the record. Shared by the conflict job and the follow-up
 * prefix-merge path so the two cannot drift.
 */
export function isMergeThrowStale(state: ConflictState, headSha: string, baseSha: string): boolean {
  const record = state.mergeThrow;
  if (!record) return false;
  return record.headSha !== headSha || record.baseSha !== baseSha;
}

export function nextConflictStateAfterMergeThrow(
  current: ConflictState,
  opts: { headSha: string; baseSha: string; error?: unknown; prNumber: number; now?: () => Date }
): ConflictState {
  const nowIso = (opts.now ?? (() => new Date()))().toISOString();
  if (
    current.mergeThrow &&
    current.mergeThrow.headSha === opts.headSha &&
    current.mergeThrow.baseSha === opts.baseSha
  ) {
    return {
      prNumber: opts.prNumber,
      round: current.round + 1,
      lastHeadSha: opts.headSha,
      lastBaseSha: opts.baseSha,
      updatedAt: nowIso,
    };
  }
  const errorHash = fingerprintError(errorMessage(opts.error ?? ""));
  return {
    prNumber: opts.prNumber,
    round: current.round,
    lastHeadSha: current.lastHeadSha,
    lastBaseSha: current.lastBaseSha,
    updatedAt: nowIso,
    mergeThrow: {
      headSha: opts.headSha,
      baseSha: opts.baseSha,
      ...(errorHash ? { errorHash } : {}),
    },
  };
}

export function conflictStateWithoutMergeThrow(
  current: ConflictState,
  opts: { prNumber?: number; now?: () => Date } = {}
): ConflictState {
  if (!current.mergeThrow) return current;
  return {
    prNumber: opts.prNumber ?? current.prNumber,
    round: current.round,
    lastHeadSha: current.lastHeadSha,
    lastBaseSha: current.lastBaseSha,
    updatedAt: (opts.now ?? (() => new Date()))().toISOString(),
    ...(current.mergeDefaultFailed ? { mergeDefaultFailed: { ...current.mergeDefaultFailed } } : {}),
  };
}

/** Validated genuine-failure marker, or undefined when the cell carries none. */
export function parseMergeDefaultFailedMarker(value: unknown): MergeDefaultFailedMarker | undefined {
  if (!value || typeof value !== "object") return undefined;
  const rec = value as { prNumber?: unknown; headSha?: unknown; baseSha?: unknown };
  if (typeof rec.prNumber !== "number" || !Number.isInteger(rec.prNumber) || rec.prNumber <= 0) return undefined;
  if (typeof rec.headSha !== "string" || !rec.headSha || typeof rec.baseSha !== "string" || !rec.baseSha) {
    return undefined;
  }
  return { prNumber: rec.prNumber, headSha: rec.headSha, baseSha: rec.baseSha };
}

export async function readConflictState(path: string): Promise<ConflictState> {
  const latch = skipLatchStoreFromPath(path);
  if (!latch) return emptyConflictState();
  return readConflictLatch(latch.store, latch.key);
}

export async function writeConflictState(path: string, state: ConflictState): Promise<void> {
  const latch = skipLatchStoreFromPath(path);
  if (!latch) return;
  await writeConflictLatch(latch.store, latch.key, state);
}

export async function needsConflict(opts: {
  pr: Pull;
  owner: string;
  repo: string;
  issueNumber: number;
  botUsername: string;
  home: string;
  maxConflictRounds?: number;
  maxFollowupRounds?: number;
  skipLatches?: SkipLatchStore;
  ignoreConflictsLabel?: string;
  ignoreConflictsAuthors?: readonly string[];
  hasJumiCommit?: boolean;
  /**
   * Default-branch name for the per-repository `.jumi.yml` policy. When
   * set, the file's conflict cap (ceiled by the deployment value) applies;
   * when unset, today's behavior is preserved with no extra forge calls.
   */
  defaultBranch?: string;
  /**
   * Forge reads for the settings file. `getRepoFile` absent keeps today's
   * behavior; `getRepo` resolves the `<owner>/jumi-config` owner file and must be
   * supplied alongside `getRepoFile`, otherwise the settings read throws
   * instead of silently skipping owner inheritance (fail-closed).
   */
  getRepoFile?(owner: string, repo: string, path: string, ref: string): Promise<{ found: boolean; content?: string }>;
  getRepo?(owner: string, repo: string): Promise<{ default_branch?: string }>;
}): Promise<boolean> {
  const { effectiveConflictRounds, effectiveIgnoreConflictsLabel, isOwnerFileUnreadableError, loadRepoSettings } =
    await import("./repo_settings.ts");
  let load: import("./repo_settings.ts").RepoSettingsLoad = { state: "missing" };
  if (opts.defaultBranch && typeof opts.getRepoFile === "function") {
    if (typeof opts.getRepo !== "function") {
      throw new Error(
        `needsConflict for ${opts.owner}/${opts.repo} requires getRepo to resolve the "<owner>/jumi-config" owner file`
      );
    }
    try {
      load = await loadRepoSettings(
        { getRepoFile: opts.getRepoFile, getRepo: opts.getRepo },
        opts.owner,
        opts.repo,
        opts.defaultBranch
      );
    } catch (err) {
      // An owner-file lookup error (forge error resolving/reading
      // `<owner>/jumi-config`, not a 404) fails closed: no conflict work
      // starts instead of proceeding with deployment-only defaults that
      // drop owner narrowing.
      if (isOwnerFileUnreadableError(err)) return false;
      load = { state: "missing" };
    }
  }
  const effectiveIgnoreLabel = effectiveIgnoreConflictsLabel(opts.ignoreConflictsLabel, load);
  const effectiveMax = effectiveConflictRounds(opts.maxConflictRounds ?? MAX_CONFLICT_ROUNDS, load);
  const prEligible = isEligibleWorkerPR(opts.pr, opts.owner, opts.repo);
  if (!prEligible) return false;
  if (opts.pr.mergeable !== false) return false;
  const labeledOrAuthorListed =
    hasIgnoreConflictsLabel(opts.pr, effectiveIgnoreLabel) ||
    isIgnoreConflictsAuthor(opts.pr.user?.login, opts.ignoreConflictsAuthors);
  if (opts.hasJumiCommit === false && labeledOrAuthorListed) return false;
  const state = await readConflictLatch(skipLatchesFor(opts), {
    owner: opts.owner,
    repo: opts.repo,
    issueNumber: opts.issueNumber,
  });
  const sameHeadBase = Boolean(
    state.lastHeadSha &&
      state.lastBaseSha &&
      state.lastHeadSha === opts.pr.head.sha &&
      state.lastBaseSha === opts.pr.base.sha
  );
  const { classify } = await import("./pr_decision.ts");
  return classify({
    followupRound: 0,
    maxFollowupRounds: 0,
    hasUnhandledFeedback: false,
    maintainerOnlyPending: true,
    ciPending: true,
    ciUnhandledCount: 0,
    prEligible,
    mergeable: opts.pr.mergeable,
    hasJumiCommit: opts.hasJumiCommit,
    labeledOrAuthorListed,
    conflictRound: state.round,
    maxConflictRounds: effectiveMax,
    conflictSameHeadBase: sameHeadBase,
  }).conflict;
}

function splitLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

async function gitLines(
  git: GitRunner,
  args: string[],
  opts: { cwd: string; env: Record<string, string | undefined> }
): Promise<string[]> {
  try {
    return splitLines(await git(args, opts));
  } catch {
    return [];
  }
}

async function unmergedPaths(
  git: GitRunner,
  worktree: string,
  env: Record<string, string | undefined>
): Promise<string[]> {
  return gitLines(git, ["diff", "--name-only", "--diff-filter=U"], { cwd: worktree, env });
}

async function markerPaths(
  git: GitRunner,
  worktree: string,
  env: Record<string, string | undefined>
): Promise<string[]> {
  return gitLines(git, ["grep", "-l", "^<<<<<<<"], { cwd: worktree, env });
}

function isGeneratedLock(path: string): boolean {
  const base = path.split("/").pop() ?? path;
  return GENERATED_LOCKS.has(base);
}

async function runHelm(args: string[], opts: { cwd: string }): Promise<string> {
  const proc = Bun.spawn(["helm", ...args], {
    cwd: opts.cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    const details = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
    throw new Error(`helm ${args.join(" ")} failed with exit code ${exitCode}${details ? `:\n${details}` : ""}`);
  }
  return stdout.trim();
}

function helmAvailable(injected?: HelmRunner): boolean {
  if (injected) return true;
  return typeof Bun.which === "function" && Boolean(Bun.which("helm"));
}

function isRegenStrippedKey(key: string): boolean {
  if ((CHILD_FORBIDDEN_KEYS as readonly string[]).includes(key)) return true;
  if (CHILD_FORBIDDEN_PREFIXES.some((prefix) => key.startsWith(prefix))) return true;
  if (isChildStrippedKey(key)) return true;
  return false;
}

/**
 * Child env for a `conflict_regenerate` command: the same sanitized child
 * the conflict engine run gets (no forge token, same network policy), built
 * from the worker `extraEnv` without ever touching the parent environment.
 * Only allowlisted safe base keys come from the parent process; every
 * credential-looking key from `extraEnv` is stripped.
 */
function buildConflictRegenEnv(
  extraEnv: Record<string, string | undefined>,
  opts: { home?: string; workdir?: string }
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  env.HOME = opts.home ?? process.env.HOME ?? opts.workdir;
  env.PATH = extraEnv.PATH ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  for (const key of ["LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) continue;
    if (key === "HOME" || key === "PATH") continue;
    if (isRegenStrippedKey(key)) continue;
    env[key] = value;
  }
  return env;
}

async function defaultRegenSpawn(
  command: string,
  opts: { cwd: string; env: Record<string, string | undefined>; timeoutMs: number; abortSignal?: AbortSignal }
): Promise<void> {
  const proc = Bun.spawn(["sh", "-c", command], {
    cwd: opts.cwd,
    env: opts.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => {
    try {
      proc.kill();
    } catch {
      // Already exited.
    }
  };
  if (opts.abortSignal?.aborted) {
    try {
      proc.kill();
    } catch {
      // Already exited.
    }
    throw new Error("cancelled");
  }
  opts.abortSignal?.addEventListener("abort", onAbort, { once: true });
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // Already exited.
        }
        reject(new Error(`timed out after ${opts.timeoutMs}ms`));
      }, opts.timeoutMs);
      timer.unref?.();
    });
    const ran = (async () => {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (exitCode !== 0) {
        const details = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
        throw new Error(`command failed with exit code ${exitCode}${details ? `:\n${details}` : ""}`);
      }
    })();
    await Promise.race([ran, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    opts.abortSignal?.removeEventListener("abort", onAbort);
  }
}

async function runRegenCommand(
  command: string,
  opts: {
    cwd: string;
    env: Record<string, string | undefined>;
    timeoutMs: number;
    abortSignal?: AbortSignal;
    runner?: ConflictRegenRunner;
  }
): Promise<void> {
  if (opts.runner) {
    const result = await Promise.race([
      opts.runner(command, { cwd: opts.cwd, env: opts.env }),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`timed out after ${opts.timeoutMs}ms`));
        }, opts.timeoutMs);
        timer.unref?.();
      }),
    ]);
    await result;
    return;
  }
  await defaultRegenSpawn(command, {
    cwd: opts.cwd,
    env: opts.env,
    timeoutMs: opts.timeoutMs,
    abortSignal: opts.abortSignal,
  });
}

/**
 * `conflict_regenerate` entries for one merge. Explicit entries win (even
 * empty); otherwise the default-branch `.jumi.yml` is read, never the PR
 * head. Missing, invalid, or unreadable files mean no repository entries.
 */
async function resolveConflictRegenerateEntries(opts: {
  api?: {
    getRepoFile?: (
      owner: string,
      repo: string,
      path: string,
      ref: string
    ) => Promise<{ found: boolean; content?: string }>;
    getRepo?: (owner: string, repo: string) => Promise<{ default_branch?: string }>;
  };
  owner: string;
  repo: string;
  defaultBranch: string;
  explicit?: ConflictRegenerateEntry[];
  log?: (message: string) => void;
}): Promise<ConflictRegenerateEntry[]> {
  if (opts.explicit !== undefined) return opts.explicit;
  const getFile = opts.api?.getRepoFile;
  if (typeof getFile !== "function" || !opts.defaultBranch.trim()) return [];
  const getRepo = opts.api?.getRepo;
  // Fail closed instead of silently skipping owner inheritance: a settings
  // read without the owner branch lookup would drop `<owner>/jumi-config` entries.
  if (typeof getRepo !== "function") {
    throw new Error(
      `conflict regenerate settings for ${opts.owner}/${opts.repo} require getRepo to resolve the "<owner>/jumi-config" owner file`
    );
  }
  try {
    const policy = await resolveRepoPolicy(
      {
        api: { getRepoFile: getFile.bind(opts.api), getRepo: getRepo.bind(opts.api) },
        owner: opts.owner,
        repo: opts.repo,
        ref: opts.defaultBranch,
      },
      fallbackPolicyDeployment(),
      { onUnreadable: "throw" }
    );
    if (policy.status === "invalid") {
      opts.log?.(
        `conflict regenerate settings invalid for ${opts.owner}/${opts.repo}@${opts.defaultBranch}: ${policy.error}`
      );
      return [];
    }
    return [...policy.conflictRegenerate];
  } catch (err) {
    opts.log?.(
      `conflict regenerate settings unreadable for ${opts.owner}/${opts.repo}@${opts.defaultBranch}: ${errorMessage(err)}`
    );
    return [];
  }
}

async function regenerateCustomLock(
  git: GitRunner,
  env: Record<string, string | undefined>,
  worktree: string,
  lockPath: string,
  command: string,
  regen: {
    cwd: string;
    env: Record<string, string | undefined>;
    timeoutMs: number;
    abortSignal?: AbortSignal;
    runner?: ConflictRegenRunner;
  },
  log: (message: string) => void
): Promise<boolean> {
  try {
    await runRegenCommand(command, regen);
  } catch (err) {
    log(`conflict regenerate failed for ${lockPath}: ${command}: ${errorMessage(err)}`);
    return false;
  }
  const absLock = join(worktree, lockPath);
  if (!(await pathExists(absLock))) {
    log(`conflict regenerate left ${lockPath} missing, handing to model: ${command}`);
    return false;
  }
  await git(["add", "--", lockPath], { cwd: worktree, env }).catch(() => undefined);
  return true;
}

async function regenerateLock(
  git: GitRunner,
  env: Record<string, string | undefined>,
  worktree: string,
  lockPath: string,
  helm: HelmRunner | undefined
): Promise<void> {
  const absLock = join(worktree, lockPath);
  await rm(absLock, { force: true });
  const chartDirRel = dirname(lockPath);
  const chartDir = join(worktree, chartDirRel);
  if (!(await pathExists(join(chartDir, "Chart.yaml"))) || !helmAvailable(helm)) return;
  const runner = helm ?? runHelm;
  await runner(["dependency", "update"], { cwd: chartDir });
  if (await pathExists(absLock)) {
    await git(["add", "--", lockPath], { cwd: worktree, env }).catch(() => undefined);
  }
  const vendorRel = join(chartDirRel, "charts");
  await git(["add", "-u", "--", vendorRel], { cwd: worktree, env }).catch(() => undefined);
}

async function buildConflictMarkdown(opts: {
  git: GitRunner;
  env: Record<string, string | undefined>;
  worktree: string;
  pr: Pull;
  headSha: string;
  headRef: string;
  defaultBranch: string;
  baseSha: string;
  conflicted: string[];
}): Promise<string> {
  let diff = "";
  try {
    diff = await opts.git(["diff"], { cwd: opts.worktree, env: opts.env });
  } catch {
    diff = "";
  }
  return [
    `# Merge conflict`,
    ``,
    `PR: ${opts.pr.html_url}`,
    `Number: ${opts.pr.number}`,
    `Head SHA: ${opts.headSha}`,
    `Head ref: ${opts.headRef}`,
    `Default branch: ${opts.defaultBranch}`,
    `Default SHA: ${opts.baseSha}`,
    ``,
    `## Conflicted paths`,
    ``,
    ...opts.conflicted.map((path) => `- ${path}`),
    ``,
    `## Diff`,
    ``,
    "```",
    diff,
    "```",
    ``,
  ].join("\n");
}

async function gitOk(
  git: GitRunner,
  args: string[],
  opts: { cwd: string; env: Record<string, string | undefined> }
): Promise<boolean> {
  try {
    await git(args, opts);
    return true;
  } catch {
    return false;
  }
}

async function commitMerge(
  git: GitRunner,
  env: Record<string, string | undefined>,
  worktree: string,
  defaultBranch: string,
  headRef: string
): Promise<void> {
  const commitEnv = {
    ...env,
    GIT_AUTHOR_NAME: env.GIT_AUTHOR_NAME ?? forgeCommitterName(),
    GIT_AUTHOR_EMAIL: env.GIT_AUTHOR_EMAIL ?? forgeCommitterEmail(),
    GIT_COMMITTER_NAME: env.GIT_COMMITTER_NAME ?? forgeCommitterName(),
    GIT_COMMITTER_EMAIL: env.GIT_COMMITTER_EMAIL ?? forgeCommitterEmail(),
  };
  await git(["commit", "-m", `Merge ${defaultBranch} into ${headRef}`], { cwd: worktree, env: commitEnv });
}

async function commitMergeIfNeeded(
  git: GitRunner,
  env: Record<string, string | undefined>,
  worktree: string,
  defaultBranch: string,
  headRef: string
): Promise<void> {
  const originDefault = `origin/${defaultBranch}`;
  const mergeInProgress = await gitOk(git, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: worktree, env });
  const dirty = Boolean(withoutEngineTempPorcelain(await git(["status", "--porcelain"], { cwd: worktree, env })));
  if (mergeInProgress || dirty) {
    try {
      await commitMerge(git, env, worktree, defaultBranch, headRef);
    } catch (err) {
      if (await gitOk(git, ["merge-base", "--is-ancestor", originDefault, "HEAD"], { cwd: worktree, env })) {
        return;
      }
      throw err;
    }
    return;
  }
  if (await gitOk(git, ["merge-base", "--is-ancestor", originDefault, "HEAD"], { cwd: worktree, env })) {
    return;
  }
  throw new Error(`merge of ${defaultBranch} into ${headRef} did not complete`);
}

export async function mergeDefaultIntoWorktree(opts: MergeDefaultIntoWorktreeOpts): Promise<MergeDefaultResult> {
  const log = opts.logger ?? logDefault;
  const git = opts.git;
  const { worktree, env, defaultBranch, headRef } = opts;
  const originDefault = `origin/${defaultBranch}`;

  throwIfAborted(opts.abortSignal);
  await git(["fetch", "origin", `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`], {
    cwd: worktree,
    env,
  });
  await git(["fetch", "origin", `+refs/heads/${headRef}:refs/remotes/origin/${headRef}`], {
    cwd: worktree,
    env,
  }).catch(() => undefined);

  const headSha = (await git(["rev-parse", "HEAD"], { cwd: worktree, env })).trim();
  const baseSha = (await git(["rev-parse", originDefault], { cwd: worktree, env })).trim();

  try {
    await git(["merge-base", "--is-ancestor", originDefault, "HEAD"], { cwd: worktree, env });
    return { status: "up-to-date", headSha, baseSha, openCodeRan: false, conflicted: false };
  } catch {
    // Default is not an ancestor; merge.
  }

  throwIfAborted(opts.abortSignal);
  if (opts.cleanOnly) {
    try {
      await git(["merge", "--no-ff", "--no-commit", originDefault], { cwd: worktree, env });
    } catch (err) {
      const unmerged = await unmergedPaths(git, worktree, env);
      if (unmerged.length === 0) throw err;
      await git(["merge", "--abort"], { cwd: worktree, env }).catch(() => undefined);
      return { status: "conflicted", headSha, baseSha, openCodeRan: false, conflicted: true };
    }
    const remaining = [
      ...new Set([...(await unmergedPaths(git, worktree, env)), ...(await markerPaths(git, worktree, env))]),
    ];
    if (remaining.length > 0) {
      await git(["merge", "--abort"], { cwd: worktree, env }).catch(() => undefined);
      return { status: "conflicted", headSha, baseSha, openCodeRan: false, conflicted: true };
    }
    throwIfAborted(opts.abortSignal);
    await commitMergeIfNeeded(git, env, worktree, defaultBranch, headRef);
    return { status: "merged", headSha, baseSha, openCodeRan: false, conflicted: false };
  }
  let conflicted = false;
  const regenEntries = await resolveConflictRegenerateEntries({
    api: opts.api,
    owner: opts.job.owner,
    repo: opts.job.repo,
    defaultBranch,
    explicit: opts.conflictRegenerate,
    log,
  });
  const regenByBase = new Map(regenEntries.map((entry) => [entry.file, entry.run]));
  const regenRunner = opts.regenRunner;
  const regenTimeoutMs = opts.regenTimeoutMs ?? CONFLICT_REGEN_TIMEOUT_MS;
  const regenFailed = new Set<string>();
  try {
    await git(["merge", "--no-ff", "--no-commit", originDefault], { cwd: worktree, env });
  } catch (err) {
    const unmerged = await unmergedPaths(git, worktree, env);
    if (unmerged.length === 0) throw err;
    conflicted = true;
    try {
      for (const path of unmerged) {
        if (isGeneratedLock(path)) {
          await regenerateLock(git, env, worktree, path, opts.helmRunner);
          continue;
        }
        const base = path.split("/").pop() ?? path;
        const command = regenByBase.get(base);
        if (!command) continue;
        const childEnv = buildConflictRegenEnv(opts.extraEnv, { home: opts.home, workdir: worktree });
        const ok = await regenerateCustomLock(
          git,
          env,
          worktree,
          path,
          command,
          {
            cwd: join(worktree, dirname(path)),
            env: childEnv,
            timeoutMs: regenTimeoutMs,
            abortSignal: opts.abortSignal,
            runner: regenRunner,
          },
          log
        );
        if (!ok) regenFailed.add(path);
      }
    } catch (regenErr) {
      log(`Failed to regenerate generated lock: ${errorMessage(regenErr)}`);
      return { status: "stuck", headSha, baseSha, openCodeRan: false, conflicted: true };
    }
  }

  let remaining = [
    ...new Set([...(await unmergedPaths(git, worktree, env)), ...(await markerPaths(git, worktree, env))]),
  ];
  const leftoverLocks = remaining.filter(isGeneratedLock);
  remaining = remaining.filter((path) => !isGeneratedLock(path));
  for (const path of [...remaining]) {
    const base = path.split("/").pop() ?? path;
    const command = regenByBase.get(base);
    if (command && !regenFailed.has(path)) {
      log(`conflict regenerate left ${path} conflicted, handing to model: ${command}`);
      regenFailed.add(path);
    }
  }
  for (const path of regenFailed) {
    if (!remaining.includes(path)) remaining.push(path);
  }
  let openCodeRan = false;
  let runner: RunnerStamp | undefined;
  let runnerChainIndex: number | undefined;
  let mergeNarrowed: RunnerStamp[] | undefined;
  if (leftoverLocks.length > 0) {
    return { status: "stuck", headSha, baseSha, openCodeRan: false, conflicted: true };
  }
  if (opts.skipCleanMerge && remaining.length === 0 && !conflicted) {
    if (await gitOk(git, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: worktree, env })) {
      await git(["merge", "--abort"], { cwd: worktree, env }).catch(() => undefined);
    }
    return { status: "up-to-date", headSha, baseSha, openCodeRan: false, conflicted: false };
  }
  if (remaining.length > 0) {
    throwIfAborted(opts.abortSignal);
    const mergeTaskMarkdown = opts.repoSetupBlock
      ? `${buildTaskMarkdown(opts.job)}\n${opts.repoSetupBlock}\n`
      : buildTaskMarkdown(opts.job);
    await writeFile(join(worktree, "JUMI_TASK.md"), mergeTaskMarkdown);
    await writeFile(
      join(worktree, "JUMI_CONFLICT.md"),
      await buildConflictMarkdown({
        git,
        env,
        worktree,
        pr: opts.pr,
        headSha,
        headRef,
        defaultBranch,
        baseSha,
        conflicted: remaining,
      })
    );
    if (opts.ciMarkdown) await writeFile(join(worktree, CI_LOG_FILE), opts.ciMarkdown);
    if (opts.api) {
      const issueNumber = opts.job.issueNumber;
      await stageIssueAttachments({
        api: opts.api,
        owner: opts.job.owner,
        repo: opts.job.repo,
        indexes: opts.pr.number === issueNumber ? [issueNumber] : [issueNumber, opts.pr.number],
        bodies: [opts.job.body, opts.pr.body],
        worktree,
        log,
      }).catch((err) => log(`attachments staging failed: ${errorMessage(err)}`));
    }
    log(`Running OpenCode conflict resolution for ${opts.job.owner}/${opts.job.repo}#${opts.job.issueNumber}`);
    openCodeRan = true;
    const runOpts: EngineRunOptions = {
      model: opts.model,
      variant: opts.variant,
      workdir: worktree,
      home: opts.home,
      sanitizeEnv: opts.sanitizeOpenCodeEnv ?? true,
      extraEnv: opts.extraEnv,
      timeoutMs: opts.timeoutMs ?? CONFLICT_TIMEOUT_MS,
      maxOutputBytes: opts.maxOutputBytes,
      reviewLabel: `${opts.job.owner}/${opts.job.repo}#${opts.job.issueNumber}`,
      trace: {
        kind: "conflict",
        owner: opts.job.owner,
        repo: opts.job.repo,
        sha: headSha,
        jobId: opts.jobId ?? opts.job.delivery,
      },
      ...(opts.workerMcp ? { workerMcp: opts.workerMcp } : {}),
      logger: log,
      abortSignal: opts.abortSignal,
      onPid: opts.onPid,
    };
    const engineResult = await opts.runtime.runRuntimeEngine(opts.loop, opts.openCodeRunner, runOpts, (r, idx) => {
      runner = r;
      runnerChainIndex = idx;
      opts.onRunner?.(r, idx);
    });
    mergeNarrowed = engineResult.contributors;
    throwIfEngineFailed(engineResult);
    if (opts.handoffStore && opts.handoffKey) {
      await saveWorkerHandoff(
        opts.workerStore ?? new WorkerResultStore(),
        worktree,
        opts.handoffStore,
        opts.handoffKey,
        workerPublishSecrets(opts.loop.auth.token, opts.chain),
        log,
        opts.handoffSeed
      );
    }
    await stripSentinels(worktree, [...JUMI_SENTINEL_FILES]);
    await git([...STAGE_ALL_ARGS], { cwd: worktree, env }).catch(() => undefined);
    remaining = await markerPaths(git, worktree, env);
    if (remaining.length > 0) {
      return {
        status: "stuck",
        headSha,
        baseSha,
        openCodeRan,
        conflicted: true,
        runner,
        ...(runnerChainIndex != null ? { runnerChainIndex } : {}),
        ...(mergeNarrowed ? { contributors: mergeNarrowed } : {}),
      };
    }
  }

  throwIfAborted(opts.abortSignal);
  if (conflicted || openCodeRan) {
    await git([...STAGE_ALL_ARGS], { cwd: worktree, env }).catch(() => undefined);
  }
  await commitMergeIfNeeded(git, env, worktree, defaultBranch, headRef);
  return {
    status: "merged",
    headSha,
    baseSha,
    openCodeRan,
    conflicted,
    ...(runner ? { runner } : {}),
    ...(runnerChainIndex != null ? { runnerChainIndex } : {}),
    ...(mergeNarrowed ? { contributors: mergeNarrowed } : {}),
  };
}

export function shouldIncrementRound(result: MergeDefaultResult): boolean {
  return result.status === "stuck";
}

export function shouldResetConflictRound(result: MergeDefaultResult): boolean {
  return result.status === "merged";
}

export async function implementConflict(opts: ImplementOptions): Promise<ConflictResult> {
  const log = opts.logger ?? logDefault;
  // Owner file denies before any runner starts, push, or hold release.
  // One idempotent note where the job was started; retries do not repeat.
  {
    const { isOwnerDenied, loadOwnerState, ownerDenialLogReason, ownerDenialReason } = await import(
      "./owner_denial.ts"
    );
    const { upsertWorkerComment } = await import("./gitea_issues.ts");
    let denied: string | undefined;
    try {
      const ownerState = await loadOwnerState(opts.api, opts.job.owner, log, opts.configRequiredOwners, opts);
      if (isOwnerDenied(ownerState)) {
        log(`owner settings denied for ${opts.job.owner}: ${ownerDenialLogReason(opts.job.owner, ownerState)}`);
        denied = ownerDenialReason(opts.job.owner, ownerState);
      }
    } catch (err) {
      const { errorMessage } = await import("./util/error.ts");
      const detail = errorMessage(err);
      log(`owner settings unreadable for ${opts.job.owner}: ${detail}`);
      denied = ownerDenialReason(opts.job.owner, { state: "unreadable", error: detail });
    }
    if (denied) {
      await upsertWorkerComment(
        opts.api,
        opts.job.owner,
        opts.job.repo,
        opts.job.issueNumber,
        opts.botUsername,
        denied
      ).catch(() => undefined);
      return { status: "skipped", reason: denied };
    }
  }
  const timeoutMs = opts.timeoutMs ?? CONFLICT_TIMEOUT_MS;
  const claimed = await beginClaimedWorktree({
    ...opts,
    fallbackEngine: registeredEngine,
    forgetTerminal: true,
  });
  if (isClaimedEarlyResult(claimed)) return claimed;
  const { owner, repo, issueNumber, worktree, sanitizeEnv, engine: claimedEngine, now, forgetClaim, claim } = claimed;
  const latches = skipLatchesFor(opts);
  const latchKey = { owner, repo, issueNumber };
  let jobChain = claimed.effectiveChain ?? opts.chain;

  // The runner behind the latest spawn; after a hop this is the one that ran.
  let runner: RunnerStamp | undefined;
  let provenanceCollector = new ProvenanceCollector(jobChain);
  let activeEngine = claimedEngine;
  const sticky = (body: string, index: number) =>
    upsertWorkerComment(opts.api, owner, repo, issueNumber, opts.botUsername, appendRunnerStamp(body, runner), {
      index,
    });

  const assigned = await recheckAssignedAndOpen(claimed, opts);
  if (assigned) return assigned;

  const { isOwnerFileUnreadableError, loadRepoConventions } = await import("./repo_settings.ts");
  const conventions = await loadRepoConventions(opts.api, owner, repo, opts.job.defaultBranch, log).catch((err) => {
    if (isOwnerFileUnreadableError(err)) throw err;
    return {
      branchPrefix: "jumi",
      prTitle: "{title}",
      commitMessage: "Implement #{issue}: {title}",
      closingKeyword: "closes" as const,
    };
  });
  const pr = await resolveWorkerPullRequest(
    opts.api,
    owner,
    repo,
    issueNumber,
    opts.botUsername,
    opts.job.prNumber,
    conventions.branchPrefix
  );
  if (!pr || !isEligibleWorkerPR(pr, owner, repo)) {
    await forgetClaim();
    return { status: "skipped", reason: "no open jumi closing PR" };
  }
  await ensureProvenanceIntent(opts, { prNumber: pr.number, branch: pr.head.ref }, log);

  const branch = pr.head.ref;
  claim.branch = branch;
  const { buildConflictDecisionSnapshot } = await import("./pr_snapshot.ts");
  const { applyEffects, decide } = await import("./pr_decision.ts");
  const built = await buildConflictDecisionSnapshot(
    {
      owner,
      repo,
      pr,
      job: opts.job,
      botUsername: opts.botUsername,
      home: opts.home,
      ...(opts.job.defaultBranch ? { defaultBranch: opts.job.defaultBranch } : {}),
      ...(opts.maxConflictRounds !== undefined ? { maxConflictRounds: opts.maxConflictRounds } : {}),
      ...(opts.maxFollowupRounds !== undefined ? { maxFollowupRounds: opts.maxFollowupRounds } : {}),
      ...(opts.ignoreConflictsLabel !== undefined ? { ignoreConflictsLabel: opts.ignoreConflictsLabel } : {}),
      skipLatches: latches,
    },
    { api: opts.api, log }
  );
  let leftResolved:
    | { value: { leftToAuthor: boolean; leftReason: string; conflictedLeftToAuthor: boolean } }
    | undefined;
  for (;;) {
    const input = leftResolved ? { ...built.base, leftToAuthor: leftResolved } : built.base;
    const decision = decide(input, "conflict");
    if (decision.kind === "need") {
      const resolved = await built.getLeftToAuthor();
      leftResolved = {
        value: {
          leftToAuthor: resolved.leftToAuthor,
          leftReason: resolved.leftReason,
          conflictedLeftToAuthor: resolved.conflictedLeftToAuthor,
        },
      };
      continue;
    }
    if (decision.kind === "skip") {
      await applyEffects(decision.effects, {
        log,
        sticky: (text: string) => sticky(text, pr.number),
        recordCiHandled: async () => {
          throw new Error("conflict decision must not record CI handled");
        },
        resolveHeld: async () => {
          throw new Error("conflict decision must not resolve held");
        },
        forgetClaim,
      });
      if (decision.why === "conflict-cap" || decision.why === "quota" || decision.why === "stuck") {
        return { status: "stuck", reason: decision.reason };
      }
      return { status: "skipped", reason: decision.reason };
    }
    break;
  }
  const conflictLatchState = built.conflictLatch;
  let currentConflictLatch = conflictLatchState;

  const loop = openClaimedLoop(claimed, opts);

  // Repository runner allow-list (default branch only). Invalid or an
  // allow-list that matches nothing fails closed before any runner starts:
  // one sticky on the pull request, then a skipped result. Unreadable fails
  // open with a log. Narrowing runs before the sticky writer-family restart
  // so that restart stays inside the narrowed set.
  let repoChain = opts.chain ?? claimed.effectiveChain;
  const repoBaseChain = opts.chain ?? claimed.effectiveChain;
  // Secret scrubbing covers every configured runner, including runners that
  // a cooldown (or the repository allow-list) removed from the attempt order.
  const secretChain = repoBaseChain;
  if (repoBaseChain && repoBaseChain.length > 0) {
    // Only the resolve runs in the fail-open `try` (inside the helper);
    // the fail-closed sticky runs after it so a sticky failure propagates
    // instead of continuing on the full chain.
    const applied = await applyRepoChain({
      api: opts.api,
      owner,
      repo,
      defaultBranch: opts.job.defaultBranch,
      chain: repoBaseChain,
      log,
      diagBase: { job: `${owner}/${repo}#${issueNumber}`, head: pr.head.sha },
      unreadableContext: `${owner}/${repo}`,
      publish: async (reason) => {
        try {
          await sticky(reason, pr.number);
        } finally {
          await forgetClaim();
        }
      },
    });
    if (applied.failedClosed) return { status: "skipped", reason: applied.reason };
    if (applied.narrowed) repoChain = applied.chain;
  }

  {
    const baseEngine = resolveEngine(opts, registeredEngine);
    const active = await buildActiveWorkerEngine({
      baseEngine,
      baseChain: repoChain,
      effectiveChain: repoChain,
      runnerSelection: opts.runnerSelection,
      runnerRandom: opts.runnerRandom,
      independentReview: opts.independentReview,
      provenance: opts.provenance,
      provenanceJob: opts.provenanceJob,
      ...(opts.runnerCooldowns ? { runnerCooldowns: opts.runnerCooldowns } : {}),
      ...(opts.runnerCooldownConfig ? { runnerCooldownConfig: opts.runnerCooldownConfig } : {}),
      ...(opts.cooldownNowMs ? { cooldownNowMs: opts.cooldownNowMs } : {}),
      ...(opts.authFingerprints ? { authFingerprints: opts.authFingerprints } : {}),
      owner,
      repo,
      prNumber: pr.number,
      headSha: pr.head.sha,
      branch: pr.head.ref,
      jobKey: opts.jobId ?? opts.job.delivery,
      loop,
      log,
      remainingLeaseMs: opts.remainingLeaseMs,
      extendLease: opts.extendLease,
    });
    jobChain = active.chain;
    activeEngine = active.engine;
    provenanceCollector = active.collector;
  }

  const recordAttempt = async (headSha: string, baseSha: string, increment: boolean) => {
    await writeConflictLatch(latches, latchKey, {
      prNumber: pr.number,
      round: increment ? conflictLatchState.round + 1 : conflictLatchState.round,
      lastHeadSha: headSha,
      lastBaseSha: baseSha,
      updatedAt: now().toISOString(),
      mergeDefaultFailed: { prNumber: pr.number, headSha, baseSha },
    });
  };

  let attemptedHeadSha = "";
  let attemptedBaseSha = "";
  let mergeDefaultThrew = false;

  let conflictCheckpointRef: string | undefined;
  try {
    conflictCheckpointRef = checkpointRefForJob(opts.job);
  } catch {
    conflictCheckpointRef = undefined;
  }
  const conflictCheckpointEnabled = opts.checkpointEnabled ?? true;
  const conflictCheckpointIntervalMs = opts.checkpointIntervalMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS;
  const conflictCheckpoint =
    conflictCheckpointRef &&
    conflictCheckpointEnabled &&
    conflictCheckpointIntervalMs > 0 &&
    branch !== opts.job.defaultBranch
      ? { ref: conflictCheckpointRef, intervalMs: conflictCheckpointIntervalMs }
      : undefined;

  const { WorkerResultStore: ConflictWorkerStore, startWorkerMcpServer: startConflictWorkerMcp } = await import(
    "./worker_mcp.ts"
  );
  const conflictWorkerStore = new ConflictWorkerStore();
  const conflictWorkerServer = await startConflictWorkerMcp({ store: conflictWorkerStore });
  const conflictWorkerMcpRef = { url: conflictWorkerServer.url, token: conflictWorkerServer.token };
  const saveConflictHandoff = async (store: HandoffStore, key: HandoffKey, worktree: string, seed?: string | null) => {
    return saveWorkerHandoff(
      conflictWorkerStore,
      worktree,
      store,
      key,
      workerPublishSecrets(loop.auth.token, secretChain),
      log,
      seed
    );
  };

  let conflictResult: ConflictResult;
  try {
    conflictResult = await runClaimedLoop(
      loop,
      opts.abortSignal,
      async () => {
        const runtime = opts.runtime ?? standingPodRuntime;
        await runtime.ensureBareCache(loop, {
          cloneUrl: opts.job.cloneUrl,
          giteaUrl: opts.giteaUrl,
          abortSignal: opts.abortSignal,
          log,
        });
        await sweepCheckpointsBestEffort(loop, {
          maxAgeMs: opts.checkpointMaxAgeMs,
          api: opts.api,
          owner,
          repo,
          log,
          exclude: conflictCheckpoint ? [conflictCheckpoint.ref] : undefined,
        });
        const attached = await runtime.attachPrWorktree(loop, {
          branch,
          defaultBranch: opts.job.defaultBranch,
          abortSignal: opts.abortSignal,
          log,
        });
        if (isClaimedEarlyResult(attached)) return attached;
        const { headSha, baseSha } = attached;
        attemptedHeadSha = headSha;
        attemptedBaseSha = baseSha;
        await loop.stampHeadSha(headSha);
        if (conflictCheckpoint) {
          const restored = await restoreCheckpoint(loop, conflictCheckpoint.ref, {
            branch,
            defaultBranch: opts.job.defaultBranch,
            log,
          }).catch(() => undefined);
          if (restored?.restored && restored.sha) {
            await loop
              .runConfiguredGit(["reset", "--hard", restored.sha], { cwd: worktree, env: loop.env })
              .catch(() => undefined);
          }
          beginCheckpointing(loop, {
            ref: conflictCheckpoint.ref,
            branch,
            defaultBranch: opts.job.defaultBranch,
            intervalMs: conflictCheckpoint.intervalMs,
            enabled: true,
            log,
          });
        }
        const handoffStore = handoffsFor({ home: opts.home, handoffs: opts.handoffs });
        const handoffKey = handoffKeyForJob({ owner, repo, issueNumber }, provenanceForgeFor(opts));
        const injectedHandoff = await injectStoredHandoff(worktree, handoffStore, handoffKey, log);

        if (
          conflictLatchState.lastHeadSha &&
          conflictLatchState.lastBaseSha &&
          conflictLatchState.lastHeadSha === headSha &&
          conflictLatchState.lastBaseSha === baseSha
        ) {
          await runtime.destroyRuntimeWorkspace(loop, { pushLanded: false, logger: log });
          return { status: "skipped", reason: "same head and base already attempted" };
        }
        if (isMergeThrowStale(currentConflictLatch, headSha, baseSha)) {
          const cleared = conflictStateWithoutMergeThrow(currentConflictLatch, { prNumber: pr.number, now });
          await writeConflictLatch(latches, latchKey, cleared).catch(() => undefined);
          currentConflictLatch = cleared;
        }

        const currentIssue = await opts.api.getIssue(owner, repo, issueNumber);
        const taskJob: IssueJob = {
          ...opts.job,
          title: currentIssue.title,
          body: currentIssue.body ?? "",
          htmlUrl: currentIssue.html_url,
        };
        let conflictSetupBlock: string | undefined;
        {
          const setup = await runRepoSetupForKind({
            api: opts.api,
            kind: "conflict",
            workdir: worktree,
            defaultBranch: opts.job.defaultBranch || undefined,
            auth: loop.auth,
            owner,
            repo,
            home: opts.home,
            timeoutMaxMs: opts.setupTimeoutMaxMs,
            log,
            git: loop.runConfiguredGit,
            gitEnv: loop.env,
            runScript: opts.repoSetupRunScript,
          });
          if (setup.ran) {
            conflictSetupBlock = setup.promptBlock;
            if (setup.failureReason) {
              await sticky(setup.failureReason, pr.number);
              await runtime.destroyRuntimeWorkspace(loop, { pushLanded: false, logger: log });
              return { status: "skipped", reason: setup.failureReason };
            }
          }
        }
        let ciMarkdown: string | undefined;
        try {
          const ci = await inspectCi({
            api: opts.api,
            owner,
            repo,
            sha: pr.head.sha,
            home: opts.home,
            issueNumber,
            skipLatches: latches,
            log,
          });
          if (ci.failed.length) ciMarkdown = buildCiMarkdown({ sha: pr.head.sha, checks: ci.failed });
        } catch (err) {
          log(`CI inspect failed for ${owner}/${repo}#${issueNumber}: ${errorMessage(err)}`);
        }

        let mergeResult: MergeDefaultResult;
        try {
          mergeResult = await mergeDefaultIntoWorktree({
            git: loop.runConfiguredGit,
            env: loop.env,
            worktree,
            runtime,
            loop,
            defaultBranch: opts.job.defaultBranch,
            headRef: branch,
            skipCleanMerge: true,
            job: taskJob,
            pr,
            api: opts.api,
            model: opts.model,
            variant: opts.variant,
            home: opts.home,
            sanitizeOpenCodeEnv: sanitizeEnv,
            extraEnv: await workerOpenCodeChildEnvWithGradleSeed(loop.auth, worktree, {
              owner,
              repo,
              logger: log,
            }),
            maxOutputBytes: opts.maxOutputBytes,
            timeoutMs,
            openCodeRunner: activeEngine,
            helmRunner: opts.helmRunner,
            conflictRegenerate: opts.conflictRegenerate,
            regenRunner: opts.regenRunner,
            regenTimeoutMs: opts.regenTimeoutMs,
            logger: log,
            abortSignal: opts.abortSignal,
            ciMarkdown,
            jobId: opts.jobId ?? opts.job.delivery,
            handoffStore,
            handoffKey,
            handoffSeed: injectedHandoff ?? null,
            workerMcp: conflictWorkerMcpRef,
            workerStore: conflictWorkerStore,
            chain: secretChain,
            ...(conflictSetupBlock ? { repoSetupBlock: conflictSetupBlock } : {}),
            onPid: loop.engineOnPid(opts.onPid),
            onRunner: (r) => {
              runner = r;
            },
          });
        } catch (err: unknown) {
          if (isGithubRateLimitWaitError(err) || isGithubRateLimitError(err)) throw err;
          if (isQuotaError(err)) {
            throwIfQuotaWait({
              err,
              model: opts.model,
              fallbackModel: opts.fallbackModel,
              chain: jobChain,
              ...(repoChain ? { cooldownChain: repoChain } : {}),
              previousError: opts.previousError,
              ...(opts.runnerCooldowns ? { runnerCooldowns: opts.runnerCooldowns } : {}),
              ...(opts.cooldownNowMs ? { nowMs: opts.cooldownNowMs() } : {}),
              ...(opts.authFingerprints ? { cooldownFingerprints: opts.authFingerprints } : {}),
            });
            const quotaReason = quotaStuckReasonForText(errorMessage(err));
            await sticky(quotaReason, pr.number);
            await markQuotaStuckLatch(latches, latchKey, quotaReason, now).catch(() => undefined);
            // The stuck outcome is decided; teardown noise must not replace it.
            await runtime.destroyRuntimeWorkspace(loop, { pushLanded: false, logger: log }).catch(() => undefined);
            return { status: "stuck", reason: quotaReason };
          }
          mergeDefaultThrew = true;
          throw err;
        }

        runner = mergeResult.runner;
        if (mergeResult.contributors && mergeResult.contributors.length > 0) {
          provenanceCollector.noteContributors(mergeResult.contributors, mergeResult.runner ?? null);
        } else if (mergeResult.runner) {
          provenanceCollector.noteRunner(mergeResult.runner, mergeResult.runnerChainIndex);
        }
        await noteProvenanceRunners(opts, provenanceCollector, log);
        if (mergeResult.status === "up-to-date") {
          if (currentConflictLatch.mergeThrow) {
            const cleared = conflictStateWithoutMergeThrow(currentConflictLatch, { prNumber: pr.number, now });
            await writeConflictLatch(latches, latchKey, cleared).catch(() => undefined);
            currentConflictLatch = cleared;
          }
          try {
            const marker = workerMarker(owner, repo, issueNumber);
            const existing = await opts.api.findStickyIssueComment(owner, repo, pr.number, opts.botUsername, marker);
            if (existing) {
              let fullBody = existing.body;
              if (fullBody === undefined && typeof opts.api.listIssueComments === "function") {
                try {
                  const comments = await opts.api.listIssueComments(owner, repo, pr.number);
                  fullBody = comments.find((comment) => comment.id === existing.id)?.body;
                } catch {
                  fullBody = undefined;
                }
              }
              if (typeof fullBody === "string" && isConflictFailureSticky(fullBody, marker)) {
                const clean = appendRunnerStamp(
                  conflictCleanNote(taskJob.defaultBranch || opts.job.defaultBranch),
                  runner
                );
                try {
                  await opts.api.updateIssueComment(owner, repo, existing.id, `${marker}\n${clean}`);
                } catch {
                  // Best-effort: a failed clean-note write must not fail the job.
                }
              }
            }
          } catch {
            // Best-effort: a failed sticky read must not fail the job.
          }
          await runtime.destroyRuntimeWorkspace(loop, { pushLanded: false, logger: log });
          return { status: "up-to-date" };
        }

        if (mergeResult.status === "stuck") {
          await saveConflictHandoff(handoffStore, handoffKey, worktree, injectedHandoff ?? null);
          await sticky(MERGE_DEFAULT_STUCK_TEXT, pr.number);
          await recordAttempt(mergeResult.headSha, mergeResult.baseSha, shouldIncrementRound(mergeResult));
          await runtime.destroyRuntimeWorkspace(loop, { pushLanded: false, logger: log });
          return { status: "stuck", reason: MERGE_DEFAULT_STUCK_TEXT };
        }

        let gate: ShipGate;
        try {
          gate = await gateShipAfterOpenCode({
            api: opts.api,
            owner,
            repo,
            issueNumber,
            botUsername: opts.botUsername,
            snapshot: snapshotFromJob(taskJob),
            closerPrNumber: pr.number,
            previousError: opts.previousError,
            continueOpenCode: async (issue) => {
              throwIfAborted(opts.abortSignal);
              const continuedTaskMarkdown = conflictSetupBlock
                ? `${buildTaskMarkdown(await withIssueAuthorPermission(jobWithIssue(taskJob, issue), opts.api))}\n${conflictSetupBlock}\n`
                : buildTaskMarkdown(await withIssueAuthorPermission(jobWithIssue(taskJob, issue), opts.api));
              await writeFile(join(worktree, "JUMI_TASK.md"), continuedTaskMarkdown);
              await stageIssueAttachments({
                api: opts.api,
                owner,
                repo,
                indexes: pr.number === issueNumber ? [issueNumber] : [issueNumber, pr.number],
                bodies: [issue.body ?? taskJob.body, pr.body],
                worktree,
                log,
              }).catch((err) => log(`attachments staging failed: ${errorMessage(err)}`));
              log(`Re-running OpenCode after issue change for ${owner}/${repo}#${issueNumber}`);
              const continuedOpts: EngineRunOptions = {
                model: opts.model,
                variant: opts.variant,
                workdir: worktree,
                home: opts.home,
                sanitizeEnv,
                extraEnv: await workerOpenCodeChildEnvWithGradleSeed(loop.auth, worktree, {
                  owner,
                  repo,
                  logger: log,
                }),
                timeoutMs,
                maxOutputBytes: opts.maxOutputBytes,
                reviewLabel: `${owner}/${repo}#${issueNumber}`,
                continueSession: true,
                trace: {
                  kind: "follow-up",
                  owner,
                  repo,
                  sha: mergeResult.headSha,
                  jobId: opts.jobId ?? opts.job.delivery,
                },
                workerMcp: conflictWorkerMcpRef,
                logger: log,
                abortSignal: opts.abortSignal,
                onPid: loop.engineOnPid(opts.onPid),
              };
              runner = undefined;
              const runtime = opts.runtime ?? standingPodRuntime;
              let continued: EngineResult;
              try {
                continued = await runtime.runRuntimeEngine(loop, activeEngine, continuedOpts, (r) => {
                  runner = r;
                });
              } catch (err) {
                provenanceCollector.noteError(err);
                await noteProvenanceRunners(opts, provenanceCollector, log);
                throw err;
              }
              provenanceCollector.noteResult(continued, { model: opts.model, variant: opts.variant });
              await noteProvenanceRunners(opts, provenanceCollector, log);
              // Gate on the message so a future non-quota `stuck` producer does
              // not set the human-clear quota flag.
              if (continued.status === "stuck" && isQuotaText(continued.message)) {
                throwIfQuotaWait({
                  result: continued,
                  model: opts.model,
                  fallbackModel: opts.fallbackModel,
                  chain: jobChain,
                  ...(repoChain ? { cooldownChain: repoChain } : {}),
                  previousError: opts.previousError,
                  ...(opts.runnerCooldowns ? { runnerCooldowns: opts.runnerCooldowns } : {}),
                  ...(opts.cooldownNowMs ? { nowMs: opts.cooldownNowMs() } : {}),
                  ...(opts.authFingerprints ? { cooldownFingerprints: opts.authFingerprints } : {}),
                });
                const quotaReason = quotaStuckReasonForText(continued.message);
                await sticky(quotaReason, pr.number);
                await markQuotaStuckLatch(latches, latchKey, quotaReason, now).catch(() => undefined);
                throw new Error(quotaReason);
              }
              throwIfEngineFailed(continued);
              await saveConflictHandoff(handoffStore, handoffKey, worktree, injectedHandoff ?? null);
              await stripSentinels(worktree, [...JUMI_SENTINEL_FILES]);
            },
          });
        } catch (err) {
          if (isQuotaError(err)) {
            throwIfQuotaWait({
              err,
              model: opts.model,
              fallbackModel: opts.fallbackModel,
              chain: jobChain,
              ...(repoChain ? { cooldownChain: repoChain } : {}),
              previousError: opts.previousError,
              ...(opts.runnerCooldowns ? { runnerCooldowns: opts.runnerCooldowns } : {}),
              ...(opts.cooldownNowMs ? { nowMs: opts.cooldownNowMs() } : {}),
              ...(opts.authFingerprints ? { cooldownFingerprints: opts.authFingerprints } : {}),
            });
            // The stuck outcome is decided; teardown noise must not replace it.
            await runtime.destroyRuntimeWorkspace(loop, { pushLanded: false, logger: log }).catch(() => undefined);
            return { status: "stuck", reason: quotaStuckReasonForText(errorMessage(err)) };
          }
          throw err;
        }
        if (gate.action === "skip") {
          if (gate.keepLocalWork) return skipClaimedWork(loop, gate.reason, { detach: false });
          await runtime.destroyRuntimeWorkspace(loop, { pushLanded: false, logger: log });
          return { status: "skipped", reason: gate.reason };
        }
        if (gate.continued) {
          await stripSentinels(worktree, [...JUMI_SENTINEL_FILES]);
          const { renderCommitMessage } = await import("./implement.ts");
          await commitIfDirty(
            loop,
            await worktreePorcelain(loop),
            renderCommitMessage(conventions.commitMessage, gate.snapshot.title, issueNumber)
          );
        }
        await saveConflictHandoff(handoffStore, handoffKey, worktree, injectedHandoff ?? null);
        await stripSentinels(worktree, [...JUMI_SENTINEL_FILES]);

        if (await tipTracksEngineScratch(loop.runConfiguredGit, { cwd: loop.worktree, env: loop.env })) {
          const reason = engineScratchTrackedReason(branch);
          await sticky(reason, pr.number);
          // The refusal is decided; teardown noise must not replace it.
          await runtime.destroyRuntimeWorkspace(loop, { pushLanded: false, logger: log }).catch(() => undefined);
          return { status: "skipped", reason };
        }
        if (await tipTracksAttachments(loop.runConfiguredGit, { cwd: loop.worktree, env: loop.env })) {
          const reason = attachmentsTrackedReason(branch);
          await sticky(reason, pr.number);
          await runtime.destroyRuntimeWorkspace(loop, { pushLanded: false, logger: log }).catch(() => undefined);
          return { status: "skipped", reason };
        }
        {
          const added = await tipAddedSentinels(loop.runConfiguredGit, {
            cwd: loop.worktree,
            env: loop.env,
            defaultBranch: opts.job.defaultBranch,
          });
          if (added.length > 0) {
            const reason = sentinelTrackedReason(branch, added);
            await sticky(reason, pr.number);
            // The refusal is decided; teardown noise must not replace it.
            await runtime.destroyRuntimeWorkspace(loop, { pushLanded: false, logger: log }).catch(() => undefined);
            return { status: "skipped", reason };
          }
        }

        try {
          await pushClaimedBranchWithAutomergeRestore(loop, branch, {
            api: opts.api,
            forgeKind: opts.forgeKind ?? "gitea",
            owner,
            repo,
            prNumber: pr.number,
            automergeRepos: opts.automergeRepos,
            automergeEnabled: opts.automergeEnabled,
            trustedSenderLogins: opts.trustedSenderLogins,
            issueNumber: opts.job.issueNumber,
            botUsername: opts.botUsername,
            log,
            pushConfirm: pushConfirmForJobOpts(opts as never),
            strictRefreshSlots: (
              opts as { strictRefreshSlots?: import("./automerge_review_last.ts").ReviewLastSlotStore }
            ).strictRefreshSlots,
          });
        } catch (err) {
          if (await inspectRemoteContainsDefault(loop, branch, opts.job.defaultBranch)) {
            await runtime.destroyRuntimeWorkspace(loop, { pushLanded: false, logger: log });
            return { status: "skipped", reason: "remote already contains default" };
          }
          await failProvenanceIntent(opts, errorMessage(err), undefined, log);
          throw err;
        }
        if (conflictCheckpoint) {
          await deleteCheckpointRef(loop, conflictCheckpoint.ref, { log }).catch(() => undefined);
        }
        throwIfAborted(opts.abortSignal);

        const publishedHead = (
          await loop.runConfiguredGit(["rev-parse", "HEAD"], { cwd: worktree, env: loop.env }).catch(() => "")
        ).trim();
        // Shared with followup.ts merge-only push: the merged head inherits
        // the previous head's known writers plus any runner that resolved
        // conflicts. A pure git merge on a PR with no prior provenance
        // abandons the intent and leaves the head `unknown` instead of
        // recording a `known` head with zero contributors.
        await confirmMergeOnlyProvenance(
          { ...opts, chain: jobChain },
          {
            prNumber: pr.number,
            branch,
            headSha: publishedHead || mergeResult.headSha,
            previousHeadSha: pr.head.sha,
            owner,
            repo,
            mergeContributors: mergeResult.contributors,
            mergeRunner: mergeResult.runner,
            mergeRunnerChainIndex: mergeResult.runnerChainIndex,
            extraCollector: provenanceCollector,
          },
          log
        );
        await sticky(`Pushed merge of ${opts.job.defaultBranch}.`, pr.number);
        await writeConflictLatch(latches, latchKey, {
          prNumber: pr.number,
          round: 0,
          lastHeadSha: mergeResult.headSha,
          lastBaseSha: mergeResult.baseSha,
          updatedAt: now().toISOString(),
        });
        // Push already landed; a failed destroy must not discard it.
        await runtime.destroyRuntimeWorkspace(loop, { pushLanded: true, logger: log });
        return { status: "pushed", prNumber: pr.number, htmlUrl: pr.html_url };
      },
      async (err) => {
        if (isGithubRateLimitWaitError(err) || isGithubRateLimitError(err)) throw err;
        runner = thrownRunner(err) ?? runner;
        provenanceCollector.noteError(err);
        await noteProvenanceRunners(opts, provenanceCollector, log);
        if (isQuotaError(err)) {
          throwIfQuotaWait({
            err,
            model: opts.model,
            fallbackModel: opts.fallbackModel,
            chain: jobChain,
            ...(repoChain ? { cooldownChain: repoChain } : {}),
            previousError: opts.previousError,
            ...(opts.runnerCooldowns ? { runnerCooldowns: opts.runnerCooldowns } : {}),
            ...(opts.cooldownNowMs ? { nowMs: opts.cooldownNowMs() } : {}),
            ...(opts.authFingerprints ? { cooldownFingerprints: opts.authFingerprints } : {}),
          });
          const quotaReason = quotaStuckReasonForText(errorMessage(err));
          await sticky(quotaReason, pr.number).catch(() => undefined);
          await markQuotaStuckLatch(latches, latchKey, quotaReason, now).catch(() => undefined);
          await (opts.runtime ?? standingPodRuntime).destroyRuntimeWorkspace(loop, {
            pushLanded: false,
            logger: log,
          });
          return;
        }
        await sticky(
          `Jumi failed: ${stickyFailureDetail(err, workerPublishSecrets(loop.auth.token, secretChain))}`,
          pr.number
        ).catch(() => undefined);
        const errorHash = fingerprintError(errorMessage(err));
        if (errorHash) {
          await appendStuckLatchFingerprint(latches, latchKey, { kind: "error", hash: errorHash }, now).catch(
            () => undefined
          );
        }
        if (mergeDefaultThrew && attemptedHeadSha && attemptedBaseSha) {
          await writeConflictLatch(
            latches,
            latchKey,
            nextConflictStateAfterMergeThrow(currentConflictLatch, {
              headSha: attemptedHeadSha,
              baseSha: attemptedBaseSha,
              error: err,
              prNumber: pr.number,
              now,
            })
          ).catch(() => undefined);
        }
        await (opts.runtime ?? standingPodRuntime).destroyRuntimeWorkspace(loop, { pushLanded: false, logger: log });
      }
    );
  } finally {
    conflictWorkerStore.close();
    try {
      conflictWorkerServer.close();
    } catch {
      // Best-effort: never replace the conflict result.
    }
  }
  if (
    conflictCheckpoint &&
    typeof conflictResult === "object" &&
    conflictResult !== null &&
    "status" in conflictResult &&
    (conflictResult.status === "skipped" ||
      conflictResult.status === "up-to-date" ||
      conflictResult.status === "stuck" ||
      conflictResult.status === "cancelled")
  ) {
    await deleteCheckpointForIssueViaForge(opts.api, owner, repo, issueNumber, { log });
  }
  return conflictResult;
}
