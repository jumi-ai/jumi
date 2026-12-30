import { lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { claudeApiKeyVarNames, RUNNER_AUTH_API_KEY } from "./claude_credentials.ts";
import { cleanupCodexJobHomes, codexHomeKindPath, hasCodexSessionState, readCodexHomeKind } from "./codex_home.ts";
import { recordOpenCodeRun, shouldDeferQuotaExit } from "./control_metrics.ts";
import { logDiagnostic } from "./diagnostics.ts";
import {
  attachRunner,
  type Engine,
  EngineFailedError,
  type EngineResult,
  type EngineRunOptions,
  resolveQuotaResetAtMs,
} from "./engine.ts";
import { looksLikeProviderUnavailable } from "./infra.ts";
import { withModelRunAdmission } from "./model_run_limit.ts";
import {
  isPolicyOnlyHopError,
  isPolicyOnlyHopResult,
  isPolicyRefusalError,
  isPolicyRefusalResult,
  isPolicyRefusalText,
  markPolicyRefusalError,
  markPolicyRefusalResult,
} from "./policy_refusal.ts";
import { narrowedContributors } from "./provenance_contributors.ts";
import { isCreditBalanceText, isQuotaError, isQuotaText } from "./quota.ts";
import {
  chainAnchorIndex,
  isQuotaRestWaitError,
  prepareQuotaRunnersForSpawn,
  pruneRestingWithWait,
  type QuotaRunnerLike,
} from "./quota_rest.ts";
import { withLedgerRunUsage } from "./run_usage.ts";
import {
  logRunnerCooldown,
  type RunnerCooldownConfig,
  type RunnerCooldownStore,
  recordRunnerCooldownForFailure,
} from "./runner_cooldown.ts";
import {
  describeAttemptOrder,
  type NamedRunner,
  OPENCODE_RUNNER_TYPE,
  orderChainForJob,
  RUNNER_SELECTION_ORDERED,
  type RunnerSelectionMode,
  resolveRunnerSelection,
  runnerStamp,
  usesEffort,
} from "./runners.ts";
import { type QuotaRuntime, resolveQuotaRuntime, runWithQuotaRuntime } from "./subscription_quota.ts";
import { isAbortError } from "./util/error.ts";

const OPENCODE_SESSION_DB = "opencode-session.db";
/** Conversation id of the last `agy` child in this worktree; resumed only by the same runner. */
const AGY_CONVERSATION_FILE = "agy-conversation-id";
/** Thread id of the last `codex` child in this worktree; resumed only by the same runner. */
const CODEX_THREAD_FILE = "codex-thread-id";
const CODEX_THREAD_USAGE_FILE = "codex-thread-usage";

/** @deprecated Import from `./infra.ts` instead. Re-exported here so existing callers keep working. */
export { looksLikeProviderUnavailable } from "./infra.ts";

export interface ModelHopOptions {
  /** Compatibility hop model for callers with no non-empty runner chain. */
  fallbackModel?: string;
  fallbackVariant?: string;
  remainingLeaseMs?: () => number | Promise<number>;
  extendLease?: () => Promise<boolean>;
  logger?: (message: string) => void;
}

export interface EngineChainOptions extends ModelHopOptions {
  /** Authoritative runner chain, even when cooldowns leave one entry. */
  chain?: NamedRunner[];
  /**
   * Whole active chain allowed by the repository (after its runner allow-list
   * and review/sticky selection members), before cooldowns or quota rests
   * removed entries from `chain`. Wait deadlines count every runner here,
   * including runners skipped at selection. Defaults to `chain` (or the
   * synthesized chain).
   */
  activeChain?: NamedRunner[];
  /**
   * Runner that failed the previous attempt (ledger `result_runner`). Its
   * bare availability never counts as a recovery for a blocked wait.
   */
  failedRunner?: string | null;
  /**
   * Opt-in per-factory selection mode. `ordered` (default when absent) keeps
   * configured order. `random-start` uniformly picks a start from the eligible
   * chain once per fresh job and rotates around it. Validated at load; an
   * invalid mode fails process start before any job runs.
   */
  selection?: RunnerSelectionMode | string;
  /** Injectable randomness for deterministic tests. Defaults to `Math.random`. */
  random?: () => number;
  /**
   * Best-effort worktree dirtiness probe for narrowing writer provenance.
   * Return true when the worktree has non-scratch changes, false when clean,
   * undefined when unknown. When absent the chain falls back to a direct
   * `git status --porcelain` in `workdir`; when that also fails the hop stays
   * conservative and counts the failed runner.
   */
  worktreeDirty?: () => Promise<boolean | undefined>;
  /** Per-runner cooldowns: cooled runners are skipped for fresh picks. */
  runnerCooldowns?: RunnerCooldownStore;
  /** Durations for per-runner cooldowns. Defaults cover quota/credit/auth. */
  runnerCooldownConfig?: RunnerCooldownConfig;
  /** Injectable clock for deterministic cooldown tests. Defaults to `Date.now`. */
  cooldownNowMs?: () => number;
  /** Current credential fingerprints by runner name for auth cooldowns. */
  authFingerprints?: Record<string, string | undefined>;
  /** Shared subscription quota readings and limits for rest enforcement. */
  quotaRuntime?: QuotaRuntime;
  /** Injectable quota clock for deterministic tests. Defaults to the runtime clock. */
  quotaNowMs?: () => number;
}

function modelProviderPrefix(model: string): string {
  const slash = model.indexOf("/");
  if (slash <= 0) return "";
  return model.slice(0, slash).toLowerCase();
}

export function shouldHopInsteadOfQuotaStuck(primaryModel: string, fallbackModel: string | undefined): boolean {
  if (!fallbackModel) return false;
  const primary = modelProviderPrefix(primaryModel);
  const fallback = modelProviderPrefix(fallbackModel);
  if (primary && fallback) return primary !== fallback;
  return primaryModel !== fallbackModel;
}

/** Credit exhaustion uses the credential, not the model, to decide the hop.
 * Two entries may share type and model and differ only in billing
 * (subscription token vs API key in `authEnv`); the exhausted credential is
 * the API key, so the next runner hops whenever it bills a different
 * credential. The existing refusal stays for the case it was written for:
 * the next runner shares the exhausted credential. */
export function isCreditStuckResult(result: EngineResult): boolean {
  return result.status === "stuck" && isCreditBalanceText(result.message ?? "");
}

function credentialKey(runner: { auth?: string | undefined; authEnv?: string | undefined }): string {
  if (runner.auth === RUNNER_AUTH_API_KEY) return `api-key:${runner.authEnv ?? ""}`;
  return "subscription";
}

export function sameExhaustedCredential(
  current: { auth?: string | undefined; authEnv?: string | undefined },
  next: { auth?: string | undefined; authEnv?: string | undefined }
): boolean {
  return credentialKey(current) === credentialKey(next);
}

export function shouldHopForCreditExhaustion(
  current: { auth?: string | undefined; authEnv?: string | undefined },
  next: { auth?: string | undefined; authEnv?: string | undefined }
): boolean {
  return !sameExhaustedCredential(current, next);
}

function isCreditQuotaError(err: unknown): boolean {
  if (err instanceof EngineFailedError) {
    return isCreditBalanceText(err.message ?? "");
  }
  return false;
}

export function isProviderUnavailableResult(result: EngineResult): boolean {
  if (result.status !== "exit") return false;
  if (result.infra === true) return false;
  if (result.auth === true) return false;
  if (result.exitCode === 143) return false;
  return looksLikeProviderUnavailable(result.message ?? "");
}

export function openCodeSessionDbPath(workdir: string): string {
  return join(workdir, ".jumi-tmp", OPENCODE_SESSION_DB);
}

export function agyConversationPath(workdir: string): string {
  return join(workdir, ".jumi-tmp", AGY_CONVERSATION_FILE);
}

export function codexThreadPath(workdir: string): string {
  return join(workdir, ".jumi-tmp", CODEX_THREAD_FILE);
}

export function codexThreadUsagePath(workdir: string): string {
  return join(workdir, ".jumi-tmp", CODEX_THREAD_USAGE_FILE);
}

async function pathIsFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

export async function hasResumableSession(workdir: string): Promise<boolean> {
  if ((await pathIsFile(openCodeSessionDbPath(workdir))) || (await pathIsFile(agyConversationPath(workdir)))) {
    return true;
  }
  // A Codex thread id outlives its rollout: the id alone must not count as
  // resumable when the spawn owned a Jumi home. With no marker (a run
  // without a Jumi-owned home, or a thread from before the marker) the
  // session lives under `$HOME/.codex` and resumes as today.
  let threadId: string | undefined;
  try {
    threadId = (await readFile(codexThreadPath(workdir), "utf8")).trim() || undefined;
  } catch {
    return false;
  }
  if (!threadId) return false;
  const kind = await readCodexHomeKind(workdir);
  if (kind !== "review" && kind !== "worker") return true;
  return hasCodexSessionState(workdir, kind, threadId);
}

export async function clearOpenCodeSession(workdir: string): Promise<void> {
  const db = openCodeSessionDbPath(workdir);
  await Promise.all([db, `${db}-wal`, `${db}-shm`].map((path) => rm(path, { force: true })));
  await rm(agyConversationPath(workdir), { force: true });
  await rm(codexThreadPath(workdir), { force: true });
  await rm(codexThreadUsagePath(workdir), { force: true });
  await rm(codexHomeKindPath(workdir), { force: true });
  // A hop starts the next runner from scratch: drop the retained Codex
  // session state with the ids so a later retry cannot resume a stale home.
  await cleanupCodexJobHomes(workdir);
}

async function leaseAllowsHop(hop: ModelHopOptions, timeoutMs: number | undefined): Promise<boolean> {
  if (hop.extendLease && !(await hop.extendLease())) {
    const log = hop.logger;
    if (log) {
      logDiagnostic(log, "hop_refused", {
        reason: "extend_lease",
        timeout_ms: timeoutMs ?? null,
      });
    }
    return false;
  }
  if (!timeoutMs || timeoutMs <= 0) return true;
  if (!hop.remainingLeaseMs) return true;
  const remaining = await hop.remainingLeaseMs();
  if (remaining >= timeoutMs) return true;
  const log = hop.logger;
  if (log) {
    logDiagnostic(log, "hop_refused", {
      reason: "lease",
      remaining_ms: Math.max(0, Math.floor(remaining)),
      timeout_ms: Math.floor(timeoutMs),
    });
  }
  return false;
}

function cooldownNowMs(hop: EngineChainOptions): number {
  try {
    const now = hop.cooldownNowMs?.();
    if (typeof now === "number" && Number.isFinite(now)) return now;
  } catch {
    // Fall through to Date.now().
  }
  return Date.now();
}

function noteCooldown(
  hop: EngineChainOptions,
  runner: NamedRunner,
  input: { result?: EngineResult; err?: unknown }
): void {
  if (!hop.runnerCooldowns) return;
  const nowMs = cooldownNowMs(hop);
  const entry = recordRunnerCooldownForFailure(hop.runnerCooldowns, runner.name, {
    ...input,
    nowMs,
    config: hop.runnerCooldownConfig,
    authFingerprint: hop.authFingerprints?.[runner.name],
  });
  if (!entry) return;
  const log = hop.logger;
  if (log) {
    logRunnerCooldown(log, {
      runner: runner.name,
      reason: entry.reason,
      untilMs: entry.untilMs,
      source: entry.source,
    });
  }
}

function clearCooldown(hop: EngineChainOptions, runner: NamedRunner): void {
  hop.runnerCooldowns?.clear(runner.name);
}

function isQuotaStuckResult(result: EngineResult): boolean {
  return result.status === "stuck" && isQuotaText(result.message);
}

function shouldHopFromResult(
  result: EngineResult,
  opts: EngineRunOptions,
  current: NamedRunner,
  next: NamedRunner
): boolean {
  if (opts.continueSession || opts.abortSignal?.aborted) return false;
  if (result.auth === true) return true;
  if (isCreditStuckResult(result)) return shouldHopForCreditExhaustion(current, next);
  if (isPolicyRefusalResult(result)) return true;
  if (isProviderUnavailableResult(result)) return true;
  return isQuotaStuckResult(result) && shouldHopInsteadOfQuotaStuck(current.model, next.model);
}

function shouldHopFromError(err: unknown, opts: EngineRunOptions, current: NamedRunner, next: NamedRunner): boolean {
  if (opts.continueSession || opts.abortSignal?.aborted || isAbortError(err)) return false;
  if (!(err instanceof EngineFailedError) || err.infra) return false;
  if (err.auth) return true;
  if (isCreditQuotaError(err)) return shouldHopForCreditExhaustion(current, next);
  if (isQuotaError(err)) return shouldHopInsteadOfQuotaStuck(current.model, next.model);
  if (isPolicyRefusalError(err)) return true;
  return looksLikeProviderUnavailable(err.message);
}

function shouldHopQuotaResult(
  result: EngineResult,
  opts: EngineRunOptions,
  current: NamedRunner,
  next: NamedRunner
): boolean {
  if (opts.continueSession || opts.abortSignal?.aborted) return false;
  if (isCreditStuckResult(result)) return shouldHopForCreditExhaustion(current, next);
  return isQuotaStuckResult(result) && shouldHopInsteadOfQuotaStuck(current.model, next.model);
}

function shouldHopQuotaError(err: unknown, opts: EngineRunOptions, current: NamedRunner, next: NamedRunner): boolean {
  if (opts.continueSession || opts.abortSignal?.aborted || isAbortError(err)) return false;
  if (!(err instanceof EngineFailedError) || err.infra || err.auth) return false;
  if (isCreditQuotaError(err)) return shouldHopForCreditExhaustion(current, next);
  return isQuotaError(err) && shouldHopInsteadOfQuotaStuck(current.model, next.model);
}

function wouldHopQuota(current: NamedRunner, next: NamedRunner, result: EngineResult): boolean {
  if (isCreditStuckResult(result)) return shouldHopForCreditExhaustion(current, next);
  return isQuotaStuckResult(result) && shouldHopInsteadOfQuotaStuck(current.model, next.model);
}

function wouldHopQuotaError(current: NamedRunner, next: NamedRunner, err: unknown): boolean {
  if (isCreditQuotaError(err)) return shouldHopForCreditExhaustion(current, next);
  return isQuotaError(err) && shouldHopInsteadOfQuotaStuck(current.model, next.model);
}

function refuseQuotaHop(result: EngineResult, current: NamedRunner, next: NamedRunner | undefined): EngineResult {
  if (!next || !wouldHopQuota(current, next, result)) {
    return result;
  }
  return { ...result, hopRefused: true };
}

function refuseQuotaHopError(err: unknown, current: NamedRunner, next: NamedRunner | undefined): void {
  if (!next || !wouldHopQuotaError(current, next, err)) return;
  if (err !== null && typeof err === "object") (err as { hopRefused?: boolean }).hopRefused = true;
}

function settleQuotaSigterm(opts: EngineRunOptions, result: EngineResult, hopped: boolean, runnerName?: string): void {
  if (!shouldDeferQuotaExit(result)) return;
  recordOpenCodeRun(opts.trace?.kind ?? "review", { ...result, hopped }, runnerName);
}

/** Why a hop happened, for the `opencode_hop` line and alerts. */
type HopCause = "quota" | "auth" | "provider-down" | "policy" | "incomplete";

function hopCauseFromResult(result: EngineResult): HopCause {
  if (result.auth === true) return "auth";
  if (isCreditStuckResult(result) || isQuotaStuckResult(result)) return "quota";
  if (isPolicyRefusalResult(result)) return "policy";
  if (isProviderUnavailableResult(result)) return "provider-down";
  return "incomplete";
}

function hopCauseFromError(err: unknown): HopCause {
  if (isQuotaRestWaitError(err)) return "quota";
  if (err instanceof EngineFailedError) {
    if (err.auth) return "auth";
    if (isCreditQuotaError(err) || isQuotaError(err)) return "quota";
    if (isPolicyRefusalError(err)) return "policy";
  } else if (isPolicyRefusalText(err instanceof Error ? err.message : String(err ?? ""))) {
    return "policy";
  }
  return "provider-down";
}

/** Absolute reset the hop carries, unix seconds, when the result states one. */
function hopResetFromResult(result: EngineResult): number | null {
  const atMs = resolveQuotaResetAtMs(result);
  return typeof atMs === "number" && Number.isFinite(atMs) ? Math.floor(atMs / 1000) : null;
}

/** Absolute reset the hop carries, unix seconds, when the thrown error states one. */
function hopResetFromError(err: unknown): number | null {
  if (isQuotaRestWaitError(err)) return Math.floor(err.dueAtMs / 1000);
  const retryAfterMs = err instanceof EngineFailedError ? err.retryAfterMs : undefined;
  if (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs)) return null;
  return Math.floor((Date.now() + retryAfterMs) / 1000);
}

async function beginHop(
  hop: EngineChainOptions,
  opts: EngineRunOptions,
  from: NamedRunner,
  to: NamedRunner,
  cause: HopCause,
  resetAtSeconds?: number | null
): Promise<void> {
  const log = hop.logger ?? opts.logger;
  if (log) {
    logDiagnostic(log, "opencode_hop", {
      review: opts.reviewLabel ?? null,
      from_model: from.model,
      to_model: to.model,
      from_runner: from.name,
      to_runner: to.name,
      class: cause,
      reset_at: resetAtSeconds ?? null,
      hop: true,
    });
  }
  await clearOpenCodeSession(opts.workdir);
}

function engineOptsForRunner(
  opts: EngineRunOptions,
  runner: NamedRunner,
  extra?: Partial<EngineRunOptions>,
  keyEnvNames?: readonly string[]
): EngineRunOptions {
  const fields: Pick<EngineRunOptions, "type" | "model" | "variant" | "effort"> = usesEffort(runner.type)
    ? {
        type: runner.type,
        model: runner.model,
        effort: "effort" in runner ? runner.effort : undefined,
        variant: undefined,
      }
    : {
        type: runner.type,
        model: runner.model,
        variant: "variant" in runner ? runner.variant : undefined,
        effort: undefined,
      };
  const credential: Pick<EngineRunOptions, "runnerName" | "auth" | "authEnv" | "keyEnvNames"> = {
    runnerName: runner.name,
  };
  if (runner.auth !== undefined) credential.auth = runner.auth;
  if (runner.authEnv !== undefined) credential.authEnv = runner.authEnv;
  if (keyEnvNames && keyEnvNames.length > 0) credential.keyEnvNames = [...keyEnvNames];
  return { ...opts, ...fields, ...credential, ...extra };
}

function lazyChain(opts: EngineRunOptions, hop: EngineChainOptions): NamedRunner[] {
  return [
    { name: "primary", type: OPENCODE_RUNNER_TYPE, model: opts.model, variant: opts.variant },
    { name: "fallback", type: OPENCODE_RUNNER_TYPE, model: hop.fallbackModel!, variant: hop.fallbackVariant },
  ];
}

function stampRunner(result: EngineResult, runner: NamedRunner, chainIndex: number): EngineResult {
  return { ...result, runner: runnerStamp(runner), chainIndex };
}

function porcelainRelevantLines(status: string): string[] {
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

async function probeWorktreeDirty(
  workdir: string | undefined,
  custom: EngineChainOptions["worktreeDirty"]
): Promise<boolean | undefined> {
  if (custom) {
    try {
      return await custom();
    } catch {
      return undefined;
    }
  }
  if (!workdir) return undefined;
  try {
    const proc = Bun.spawn(["git", "status", "--porcelain"], {
      cwd: workdir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (exitCode !== 0) return undefined;
    return porcelainRelevantLines(stdout).length > 0;
  } catch {
    return undefined;
  }
}

export function withEngineChain(engine: Engine, hop: EngineChainOptions): Engine {
  // Ledger recording wraps the base engine, not the chain: every spawn of any
  // harness (`opencode` / `claude` / `agy` / `codex`) writes one ledger row per
  // model, including hops, retries, and artifact-recovery rounds. One edit
  // here covers the review and worker flows alike; callers only set the
  // ambient recorder for the leased job (server/worker ticks).
  const quotaRuntime = resolveQuotaRuntime(hop.quotaRuntime);
  const baseRecording = withModelRunAdmission(withLedgerRunUsage(engine));
  const recording: Engine = (runOpts) =>
    runWithQuotaRuntime(quotaRuntime, () => baseRecording({ ...runOpts, quotaRuntime }));
  // Without a chain the bare engine runs and stamps fall back to the spawn
  // options, which workers never type, so they read `opencode`. A Claude
  // primary must therefore arrive through `chain` (a 1-entry one is fine).
  if (!hop.chain?.length && !hop.fallbackModel) {
    // There is no next runner to hop to, so refuse rather than re-spawn the same one.
    return async (opts: EngineRunOptions): Promise<EngineResult> =>
      opts.hopFromIncomplete === true ? { status: "ok", hopDeclined: true } : recording(opts);
  }
  // Validate early so an invalid mode fails clearly instead of silently
  // running ordered. File load already rejects it at process start.
  const selection = resolveRunnerSelection({ selection: hop.selection ?? undefined });

  // A supplied non-empty chain is authoritative, including a chain cooldowns
  // reduced to one entry: each entry keeps its own name, type, model,
  // effort/variant, and credential. `fallbackModel` only builds the
  // synthesized chain when no chain was supplied.
  let configured: NamedRunner[] | undefined;
  if (hop.chain && hop.chain.length > 0) configured = [...hop.chain];
  const activeAllowed = hop.activeChain && hop.activeChain.length > 0 ? [...hop.activeChain] : undefined;
  let effective: NamedRunner[] | undefined;
  let selectionLogged = false;
  let chainIndex = 0;

  const ensureEffective = (opts: EngineRunOptions, base: NamedRunner[]): NamedRunner[] => {
    if (effective) return effective;
    // One fresh selection per wrapper (per job): uniformly pick a start from
    // the eligible chain and rotate around it. Continuations and
    // artifact-recovery calls reuse this order; never rerandomize mid-job.
    // `orderChainForJob` copies, so catalog/config ordering is never mutated
    // and independent jobs never share array state. Cooled runners are
    // excluded before the random pick so a dead runner is not rediscovered.
    effective = orderChainForJob(base, selection, hop.random ?? Math.random, {
      ...(hop.runnerCooldowns ? { cooldowns: hop.runnerCooldowns } : {}),
      nowMs: hop.quotaNowMs?.() ?? hop.cooldownNowMs?.() ?? quotaRuntime.now(),
      logger: hop.logger ?? opts.logger,
      ...(hop.authFingerprints ? { fingerprints: hop.authFingerprints } : {}),
      quotaRuntime: opts.continueSession ? undefined : quotaRuntime,
    });
    if (!selectionLogged) {
      selectionLogged = true;
      const log = hop.logger ?? opts.logger;
      if (log && effective.length > 0) {
        logDiagnostic(log, "runner_selection", {
          review: opts.reviewLabel ?? null,
          selection,
          start: effective[0]?.name ?? null,
          order: describeAttemptOrder(effective),
          kind: opts.trace?.kind ?? null,
          job: opts.trace?.jobId ?? null,
        });
      }
    }
    return effective;
  };

  const runnersFor = (opts: EngineRunOptions): NamedRunner[] => {
    if (configured) return ensureEffective(opts, configured);
    if (effective) return effective;
    const lazy = lazyChain(opts, hop);
    // Env-synthesized fallback chain (no supplied chain): ordered unless
    // random-start explicitly distributes its two entries.
    if (selection === RUNNER_SELECTION_ORDERED) {
      effective = [...lazy];
      return effective;
    }
    return ensureEffective(opts, lazy);
  };

  const activeRunnersFor = (opts: EngineRunOptions): NamedRunner[] => {
    if (activeAllowed) {
      if (!configured) return activeAllowed;
      const seen = new Set(activeAllowed.map((runner) => runner.name));
      return [...activeAllowed, ...configured.filter((runner) => !seen.has(runner.name))];
    }
    if (configured) return configured;
    return lazyChain(opts, hop);
  };

  const excludedClean = new Set<NamedRunner>();

  const noteCleanHop = (
    hopIndex: number,
    runnersRef: readonly NamedRunner[],
    log: ((message: string) => void) | undefined
  ) => {
    const entry = runnersRef[hopIndex];
    if (entry) excludedClean.add(entry);
    if (log) {
      logDiagnostic(log, "provenance", {
        review: null,
        narrowing: "clean-hop-excluded",
        runner: entry?.name ?? null,
        chain_index: hopIndex,
      });
    }
  };

  const attachNarrowed = (result: EngineResult, upto: number, runnersRef: readonly NamedRunner[]): EngineResult => {
    if (result.hopDeclined === true) return result;
    return { ...result, contributors: narrowedContributors(runnersRef, upto, excludedClean) };
  };

  const attachNarrowedError = (err: unknown, upto: number, runnersRef: readonly NamedRunner[]): void => {
    if (err === null || typeof err !== "object") return;
    (err as { contributors?: unknown }).contributors = narrowedContributors(runnersRef, upto, excludedClean);
  };

  const maybeExcludeCleanHop = async (
    hopIndex: number,
    runnersRef: readonly NamedRunner[],
    workdir: string | undefined,
    log: ((message: string) => void) | undefined
  ): Promise<void> => {
    const dirty = await probeWorktreeDirty(workdir, hop.worktreeDirty);
    // Only a definitely-clean worktree excludes the hopped runner. Unknown
    // (undefined) stays conservative and counts it, so ambiguity fails closed.
    if (dirty === false) noteCleanHop(hopIndex, runnersRef, log);
  };

  const triedRunners = new Set<unknown>();
  if (hop.failedRunner) triedRunners.add(hop.failedRunner);

  return async (opts: EngineRunOptions): Promise<EngineResult> => {
    // Resolve (and, on the fresh job, randomly order) before any hop logic so
    // availability hops can still reach entries that originally preceded the
    // selected start. Local positions below are in this call's quota-filtered
    // attempt order; `chainIndex` stays anchored in the cached effective array.
    let runners = runnersFor(opts);
    const originalRunners = [...runners];
    const activeRunners = activeRunnersFor(opts);
    const logForHop = hop.logger ?? opts.logger;
    const quotaNow = () => hop.quotaNowMs?.() ?? hop.cooldownNowMs?.() ?? quotaRuntime.now();
    const cooledUntil = (runner: QuotaRunnerLike): number | undefined => {
      const store = hop.runnerCooldowns;
      const name = runner.name ?? "";
      if (!store || !name || !store.isCooled(name, quotaNow(), hop.authFingerprints?.[name])) return undefined;
      return store.cooldownUntil(name);
    };
    const quotaArgs = {
      runtime: quotaRuntime,
      cooledUntil,
      ...(logForHop ? { log: logForHop } : {}),
    };
    const prepared = await prepareQuotaRunnersForSpawn({
      ...quotaArgs,
      nowMs: quotaNow(),
      runners,
      index: chainIndex,
      opts,
      activeRunners,
      triedRunners,
    });
    if (prepared.wait) throw prepared.wait;
    runners = prepared.runners;
    let index = prepared.index;
    const advance = (): void => {
      index++;
      chainIndex = chainAnchorIndex(originalRunners, runners, index, chainIndex);
    };
    chainIndex = chainAnchorIndex(originalRunners, runners, index, chainIndex);
    const replacedCurrent = prepared.replacedCurrent === true;
    const pruneRestingAfter = async (): Promise<void> => {
      // A spawn can outlast a short rest; re-evaluate the quota clock at prune time.
      const pruned = await pruneRestingWithWait({
        ...quotaArgs,
        nowMs: quotaNow(),
        runners,
        originalRunners,
        index,
        activeRunners,
        triedRunners,
      });
      runners = pruned.runners;
      if (pruned.wait) throw pruned.wait;
    };
    // Parent key-var names across the effective chain. Every Claude spawn
    // strips these from its child env so the operator's variable never leaks
    // into any child under its own name (subscription children included).
    const keyEnvNames = claudeApiKeyVarNames(runners);

    if (opts.hopFromIncomplete === true) {
      // The hop is always from scratch to the *next* runner, so anything that
      // rules that out — a continued session, an abort, no next entry, no lease
      // left — is a refusal. Never re-spawn the runner that just produced nothing.
      if (runners[index]) triedRunners.add(runners[index]!.name);
      if (prepared.hopWait && (await leaseAllowsHop(hop, opts.timeoutMs))) throw prepared.hopWait;
      const next = opts.continueSession || opts.abortSignal?.aborted ? undefined : runners[index + 1];
      if (!next || !(await leaseAllowsHop(hop, opts.timeoutMs))) {
        // Nothing ran: say so rather than look like a runner that produced nothing.
        return { status: "ok", hopDeclined: true };
      }
      // The incomplete round produced nothing by definition; when the
      // worktree is verifiably clean the previous runner did not contribute.
      await maybeExcludeCleanHop(index, runners, opts.workdir, logForHop);
      await beginHop(hop, opts, runners[index]!, next, "incomplete", null);
      advance();
    }

    if (index > 0 && opts.hopFromIncomplete !== true) {
      const current = runners[index]!;
      let next = runners[index + 1];
      let result: EngineResult | undefined;
      const currentExtra: Partial<EngineRunOptions> = replacedCurrent
        ? { deferQuotaExit: true, continueSession: false }
        : { deferQuotaExit: true };
      triedRunners.add(current.name);
      try {
        result = stampRunner(
          await recording(engineOptsForRunner(opts, current, currentExtra, keyEnvNames)),
          current,
          chainIndex
        );
      } catch (err) {
        attachRunner(err, runnerStamp(current), chainIndex);
        noteCooldown(hop, current, { err });
        await pruneRestingAfter();
        next = runners[index + 1];
        const restRefused = isQuotaRestWaitError(err) && !opts.abortSignal?.aborted;
        if (!next || (!restRefused && !shouldHopQuotaError(err, opts, current, next))) {
          if (isPolicyOnlyHopError(err, opts, next !== undefined)) {
            if (await leaseAllowsHop(hop, opts.timeoutMs)) {
              await maybeExcludeCleanHop(index, runners, opts.workdir, logForHop);
              await beginHop(hop, opts, current, next!, "policy", null);
              advance();
            } else {
              markPolicyRefusalError(err);
              attachNarrowedError(err, index, runners);
              throw err;
            }
          } else {
            if (isPolicyRefusalError(err)) markPolicyRefusalError(err);
            if (next) refuseQuotaHopError(err, current, next);
            attachNarrowedError(err, index, runners);
            throw err;
          }
        } else if (!(await leaseAllowsHop(hop, opts.timeoutMs))) {
          refuseQuotaHopError(err, current, next);
          attachNarrowedError(err, index, runners);
          throw err;
        } else {
          await maybeExcludeCleanHop(index, runners, opts.workdir, logForHop);
          await beginHop(hop, opts, current, next, "quota", hopResetFromError(err));
          advance();
        }
      }
      if (result) {
        if (result.status === "ok") clearCooldown(hop, current);
        else {
          noteCooldown(hop, current, { result });
          await pruneRestingAfter();
          next = runners[index + 1];
        }
        if (isPolicyOnlyHopResult(result, opts, next !== undefined)) {
          if (!(await leaseAllowsHop(hop, opts.timeoutMs))) {
            settleQuotaSigterm(opts, result, false, current.name);
            return attachNarrowed(refuseQuotaHop(markPolicyRefusalResult(result), current, next), index, runners);
          }
          try {
            await maybeExcludeCleanHop(index, runners, opts.workdir, logForHop);
            await beginHop(hop, opts, current, next!, "policy", null);
          } catch (err) {
            settleQuotaSigterm(opts, result, false, current.name);
            throw err;
          }
          settleQuotaSigterm(opts, result, true, current.name);
          advance();
        } else if (!next || !shouldHopQuotaResult(result, opts, current, next)) {
          const terminal = isPolicyRefusalResult(result) ? markPolicyRefusalResult(result) : result;
          settleQuotaSigterm(opts, terminal, false, current.name);
          return attachNarrowed(refuseQuotaHop(terminal, current, next), index, runners);
        } else if (!(await leaseAllowsHop(hop, opts.timeoutMs))) {
          settleQuotaSigterm(opts, result, false, current.name);
          return attachNarrowed(refuseQuotaHop(result, current, next), index, runners);
        } else {
          try {
            await maybeExcludeCleanHop(index, runners, opts.workdir, logForHop);
            await beginHop(hop, opts, current, next!, "quota", hopResetFromResult(result));
          } catch (err) {
            settleQuotaSigterm(opts, result, false, current.name);
            throw err;
          }
          settleQuotaSigterm(opts, result, true, current.name);
          advance();
        }
      }
    }

    while (true) {
      const runner = runners[index]!;
      const hopSpawn = index > 0;
      const runOpts: EngineRunOptions = engineOptsForRunner(
        opts,
        runner,
        {
          deferQuotaExit: true,
          ...(hopSpawn ? { hop: true } : {}),
          ...(hopSpawn || replacedCurrent ? { continueSession: false } : {}),
        },
        keyEnvNames
      );

      let result: EngineResult;
      triedRunners.add(runner.name);
      try {
        result = stampRunner(await recording(runOpts), runner, chainIndex);
      } catch (err) {
        attachRunner(err, runnerStamp(runner), chainIndex);
        noteCooldown(hop, runner, { err });
        await pruneRestingAfter();
        const next = runners[index + 1];
        const restRefused = isQuotaRestWaitError(err) && !opts.abortSignal?.aborted;
        if (!next || (!restRefused && !shouldHopFromError(err, opts, runner, next))) {
          if (isPolicyRefusalError(err)) markPolicyRefusalError(err);
          if (next) refuseQuotaHopError(err, runner, next);
          attachNarrowedError(err, index, runners);
          throw err;
        }
        if (!(await leaseAllowsHop(hop, opts.timeoutMs))) {
          if (isPolicyRefusalError(err)) markPolicyRefusalError(err);
          refuseQuotaHopError(err, runner, next);
          attachNarrowedError(err, index, runners);
          throw err;
        }
        await maybeExcludeCleanHop(index, runners, opts.workdir, logForHop);
        await beginHop(hop, opts, runner, next, hopCauseFromError(err), hopResetFromError(err));
        advance();
        continue;
      }

      if (result.status === "ok") clearCooldown(hop, runner);
      else {
        noteCooldown(hop, runner, { result });
        await pruneRestingAfter();
      }
      const next = runners[index + 1];
      if (!next || !shouldHopFromResult(result, opts, runner, next)) {
        const terminal = isPolicyRefusalResult(result) ? markPolicyRefusalResult(result) : result;
        settleQuotaSigterm(opts, terminal, false, runner.name);
        return attachNarrowed(refuseQuotaHop(terminal, runner, next), index, runners);
      }
      if (!(await leaseAllowsHop(hop, opts.timeoutMs))) {
        const terminal = isPolicyRefusalResult(result) ? markPolicyRefusalResult(result) : result;
        settleQuotaSigterm(opts, terminal, false, runner.name);
        return attachNarrowed(refuseQuotaHop(terminal, runner, next), index, runners);
      }
      try {
        await maybeExcludeCleanHop(index, runners, opts.workdir, logForHop);
        await beginHop(hop, opts, runner, next, hopCauseFromResult(result), hopResetFromResult(result));
      } catch (err) {
        settleQuotaSigterm(opts, result, false, runner.name);
        throw err;
      }
      settleQuotaSigterm(opts, result, true, runner.name);
      advance();
    }
  };
}

export function withModelHop(engine: Engine, hop: ModelHopOptions): Engine {
  return withEngineChain(engine, hop);
}
