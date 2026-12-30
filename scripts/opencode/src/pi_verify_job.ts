/**
 * Pi pre-push verify for implement and follow-up (jumi#1110).
 *
 * Split from `pi_jobs.ts` for the file-size ratchet: the trusted parent runs
 * the repository's effective `verify` setting before push in the
 * credential-free script sandbox, and a code failure resumes the same Pi
 * session within the existing resume cap. Reuses the legacy verify semantics
 * and reporting (`runVerifyToPush`, `verifyTaskNote`, deployment ceilings)
 * instead of a second key or flag.
 */

import { join } from "node:path";
import { EngineFailedError } from "./engine.ts";
import { preparePiVerifyChild } from "./pi_build_env.ts";
import { PI_VERIFY_REPAIR_CREDIT_SKIP_REASON, piCreditReasonOf } from "./pi_credit.ts";
import { piSessionToAdapterResult } from "./pi_jobs.ts";
import {
  classifyPiProviderOutcome,
  type PiAdapterResult,
  type PiCreditExhaustedObservation,
  type PiProviderOutcome,
} from "./pi_profiles.ts";
import type { VerifiedPiSkillPack } from "./pi_skill_packs.ts";
import { piTelemetryFieldsForOutcome } from "./pi_telemetry.ts";
import type { PiWorkerIntent } from "./pi_worker.ts";
import { startPiWorkerSession } from "./pi_worker_session.ts";
import { loadDefaultBranchSettings } from "./repo_settings.ts";
import {
  effectiveVerifyAttempts,
  effectiveVerifyTimeoutMs,
  isVerifyEnabled,
  type RepoVerify,
  type RepoVerifyRunScript,
  resolveVerifyAttemptsMax,
  resolveVerifyTimeoutMaxMs,
  runVerifyToPush,
  verifyForKind,
  verifyTaskNote,
} from "./repo_verify.ts";

import type { WorkerResultStore } from "./worker_mcp.ts";

export interface PiVerifyLoad {
  verify: RepoVerify;
  timeoutMs: number;
  attempts: number;
}

/**
 * Load the effective repository `verify` for a Pi implement/follow-up job
 * under the same trust/default-branch rules as the legacy contract.
 * Conflict, review, and test-seam workdirs never read `verify`.
 */
export async function loadPiVerifyForJob(opts: {
  api: { getRepoFile?: unknown; getRepo?: unknown };
  owner: string;
  repo: string;
  defaultBranch?: string;
  kind: "implement" | "follow-up" | "conflict";
  verifyEnabled?: boolean;
  verifyTimeoutMaxMs?: number;
  verifyAttemptsMax?: number;
  seamWorkdir?: string;
  log: (message: string) => void;
}): Promise<PiVerifyLoad | undefined> {
  if ((opts.kind !== "implement" && opts.kind !== "follow-up") || opts.seamWorkdir !== undefined) return undefined;
  try {
    const { load } = await loadDefaultBranchSettings(
      opts.api as never,
      opts.owner,
      opts.repo,
      opts.defaultBranch,
      opts.log
    );
    const enabled = opts.verifyEnabled ?? isVerifyEnabled(process.env);
    if (!enabled) return undefined;
    const key = opts.kind === "follow-up" ? "follow-up" : "implement";
    const found = verifyForKind(load, key);
    if (!found) return undefined;
    const timeoutMax = opts.verifyTimeoutMaxMs ?? resolveVerifyTimeoutMaxMs(process.env, opts.log);
    const attemptsMax = opts.verifyAttemptsMax ?? resolveVerifyAttemptsMax(process.env, opts.log);
    return {
      verify: found,
      timeoutMs: effectiveVerifyTimeoutMs(found, timeoutMax),
      attempts: effectiveVerifyAttempts(found, attemptsMax),
    };
  } catch {
    return undefined;
  }
}

/**
 * Carries a policy refusal classified on a verify-repair resume out of
 * `runVerifyToPush` (which rethrows resume errors) so the attempt returns it
 * as its adapter result. The existing refusal log and policy hop path then
 * apply unchanged instead of turning it into a generic resume failure.
 */
class PiVerifyResumePolicyError extends Error {
  readonly adapterResult: PiAdapterResult;
  constructor(adapterResult: PiAdapterResult) {
    super("pi verify repair policy refusal");
    this.name = "PiVerifyResumePolicyError";
    this.adapterResult = adapterResult;
  }
}

/** Carries a confirmed Claude subscription limit out of verify resume without a quota-skip save. */
class PiVerifyClaudeLimitError extends Error {
  readonly adapterResult: PiAdapterResult;
  constructor(adapterResult: PiAdapterResult) {
    super("verification stopped for Claude subscription limit");
    this.name = "PiVerifyClaudeLimitError";
    this.adapterResult = adapterResult;
  }
}

/** Result of one Pi worker session plus its pre-push verify. */
export interface PiWorkerVerifyOutcome {
  adapterResult: PiAdapterResult;
  verifyNote?: string;
  quotaSkip?: { status: "skipped"; reason: string };
  /**
   * Confirmed credit exhaustion from a verify-resume turn's final provider
   * failure (jumi#1411), tied to this session's route. Present only
   * alongside the quota-skip settlement below; never derived from thrown
   * error text (the `runVerifyToPush` quota-throw conversion stays
   * untyped). Absent for every other resume ending.
   */
  creditExhausted?: PiCreditExhaustedObservation;
}

/**
 * Run one Pi worker conversation and, when configured, the pre-push verify
 * on the same session. The handle stays alive through the check so a code
 * failure can be fixed in place; pass, timeout, and infrastructure outcomes
 * never resume. A quota outcome during a resume becomes a quota skip (no
 * hop, no runner failure) exactly as in legacy.
 */
export async function invokePiWorkerWithVerify(opts: {
  workdir: string;
  store: WorkerResultStore;
  intent: PiWorkerIntent;
  kind: "implement" | "follow-up" | "conflict";
  workerPrompt: string;
  deps: { modelRuntime: unknown; model: unknown; allowedFetchHosts: readonly string[] };
  sandboxProbe: { available: boolean; reason?: string };
  abortSignal?: AbortSignal;
  timeoutMs: number;
  logger: (message: string) => void;
  routeName: string;
  thinkingLevel?: string;
  /** Verified deployment skill packs for this session and its verify repair turns (jumi#1609). */
  skillPacks?: readonly VerifiedPiSkillPack[];
  activeVerify?: RepoVerify;
  verifyTimeoutMs: number;
  verifyAttempts: number;
  seamWorkdir?: string;
  verifyRunScript?: RepoVerifyRunScript;
  log: (message: string) => void;
  nowMs?: () => number;
}): Promise<PiWorkerVerifyOutcome> {
  const log = opts.logger;
  const claudeNow = () => opts.nowMs?.() ?? Date.now();
  const handle = await startPiWorkerSession({
    workdir: opts.workdir,
    intent: opts.intent,
    prompt: opts.workerPrompt,
    store: opts.store,
    modelRuntime: opts.deps.modelRuntime,
    model: opts.deps.model,
    allowedFetchHosts: opts.deps.allowedFetchHosts,
    sandboxProbe: opts.sandboxProbe,
    ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    timeoutMs: opts.timeoutMs,
    logger: log,
    routeName: opts.routeName,
    ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
    ...(opts.skillPacks && opts.skillPacks.length > 0 ? { skillPacks: opts.skillPacks } : {}),
  });
  const finishIncomplete = async (reason: string | undefined, provider: PiProviderOutcome) => {
    await handle.dispose().catch(() => undefined);
    return {
      adapterResult: piSessionToAdapterResult(
        "incomplete",
        reason,
        "pi worker session finished",
        provider,
        undefined,
        opts.nowMs
      ),
    };
  };
  let first: Awaited<ReturnType<typeof handle.promptTurn>>;
  try {
    first = await handle.promptTurn(opts.workerPrompt);
  } catch (err) {
    await handle.dispose().catch(() => undefined);
    throw err;
  }
  if (first.escapedPath) {
    return finishIncomplete(
      `Incomplete worker: codemode file write escaped scratch: ${first.escapedPath}`,
      first.provider
    );
  }
  if (first.callerAborted) return finishIncomplete("Incomplete worker: aborted", first.provider);
  if (first.timedOut) return finishIncomplete("Incomplete worker: timed out", first.provider);
  const allowedSet = new Set((opts.deps.allowedFetchHosts ?? []).map((h) => h.toLowerCase()));
  const ambient = (destinations: readonly string[]) =>
    destinations.filter((destination) => {
      try {
        const host = new URL(destination).hostname.toLowerCase();
        return !allowedSet.has(host);
      } catch {
        return true;
      }
    });
  if (ambient(handle.destinations).length > 0) {
    return finishIncomplete(
      `Incomplete worker: ambient network destinations observed: ${[...new Set(handle.destinations)].join(", ")}`,
      first.provider
    );
  }
  if (first.provider.stopReason === "error" || first.provider.stopReason === "aborted") {
    return finishIncomplete(
      `Incomplete worker: provider ${first.provider.stopReason}${first.provider.errorMessage ? `: ${first.provider.errorMessage.slice(0, 200)}` : ""}`,
      first.provider
    );
  }
  const observed = await handle.observe();
  const skipNow = opts.store.getSkipReason() ?? opts.store.getNoChangesReason();
  const blockedNow = opts.store.getBlockedOn();
  let complete = false;
  if (opts.intent === "follow-up" && opts.store.getNoChangesReason() && !observed.dirty) complete = true;
  else if (opts.intent === "implement" && (opts.store.getSkipReason() || opts.store.getBlockedOn())) complete = true;
  // Tolerant implement no-op: jumi_no_changes is accepted as an alias for
  // jumi_skip, but only when the tree is verifiably clean.
  else if (opts.intent === "implement" && opts.store.getNoChangesReason() && !observed.dirty) complete = true;
  else if (observed.dirty) complete = true;
  if (!complete) {
    return finishIncomplete("Incomplete worker: no changes and no skip/no-changes", first.provider);
  }
  const shouldVerify =
    opts.activeVerify !== undefined &&
    (opts.kind === "implement" || opts.kind === "follow-up") &&
    opts.seamWorkdir === undefined &&
    !skipNow &&
    !blockedNow &&
    observed.dirty;
  if (!shouldVerify) {
    await handle.dispose().catch(() => undefined);
    return {
      adapterResult: piSessionToAdapterResult(
        "complete",
        undefined,
        "pi worker session finished",
        first.provider,
        undefined,
        opts.nowMs
      ),
    };
  }
  if (opts.abortSignal?.aborted) {
    await handle.dispose().catch(() => undefined);
    throw new EngineFailedError("pi worker cancelled", false);
  }
  try {
    const piShellHome = join(opts.workdir, ".jumi-tmp", "pi-shell-home");
    const piScratchDir = join(opts.workdir, ".jumi-tmp", "scratch");
    const piVerify = await preparePiVerifyChild({
      workdir: opts.workdir,
      scratchDir: piScratchDir,
      shellHome: piShellHome,
      logger: opts.log,
    });
    const piVerifyEnv = piVerify.verifyEnv;
    const piVerifyRunScript: RepoVerifyRunScript | undefined =
      opts.verifyRunScript === undefined ? piVerify.runScript : undefined;
    // The session stays alive across verify resumes, and every completed
    // prompt already reports cumulative session usage (jumi#1271). Track the
    // last completed turn so the saved attempt counts repair turns too,
    // including a repair that reports quota. With zero resumes this is the
    // first turn, preserving the existing single-turn accounting.
    let latestProvider: PiProviderOutcome = first.provider;
    let creditExhausted: PiCreditExhaustedObservation | undefined;
    const runVerify = () =>
      runVerifyToPush({
        workdir: opts.workdir,
        verify: opts.activeVerify!,
        timeoutMs: opts.verifyTimeoutMs,
        attempts: opts.verifyAttempts,
        log: opts.log,
        env: piVerifyEnv,
        ...(opts.verifyRunScript !== undefined
          ? { runScript: opts.verifyRunScript }
          : piVerifyRunScript
            ? { runScript: piVerifyRunScript }
            : {}),
        resume: async (prompt) => {
          if (opts.abortSignal?.aborted) throw new EngineFailedError("pi worker cancelled", false);
          const resumed = await handle.promptTurn(prompt);
          latestProvider = resumed.provider;
          // Cancellation takes precedence over any credit classification below.
          if (opts.abortSignal?.aborted || resumed.callerAborted)
            throw new EngineFailedError("pi worker cancelled", false);
          if (resumed.escapedPath)
            throw new EngineFailedError(
              `Incomplete worker: codemode file write escaped scratch: ${resumed.escapedPath}`,
              false
            );
          if (resumed.timedOut) throw new EngineFailedError("pi worker resume timed out", false);
          const resumedNow = resumed.provider.piClaudeTurn?.usageLimit ? claudeNow() : Date.now();
          const classified = classifyPiProviderOutcome(resumed.provider, resumedNow);
          if ((classified as { kind: string }).kind === "policy") {
            throw new PiVerifyResumePolicyError(classified);
          }
          if ((classified as { kind: string }).kind === "quota" && classified.claudeSubscriptionLimit) {
            throw new PiVerifyClaudeLimitError(classified);
          }
          if ((classified as { kind: string }).kind === "quota") {
            const creditReason = piCreditReasonOf(classified);
            if (creditReason) {
              creditExhausted = { reason: creditReason, route: opts.routeName };
              // Typed credit exhaustion settles with the fixed reason only
              // (jumi#1417): never copy the provider error text into the skip
              // reason that later lands in the ledger, intent, logs, board, or
              // a reclaim comment. Ordinary quota keeps its existing reason.
              return { status: "skipped" as const, reason: PI_VERIFY_REPAIR_CREDIT_SKIP_REASON };
            }
            const reason = (classified as { message?: string }).message ?? resumed.provider.errorMessage ?? "quota";
            return { status: "skipped" as const, reason: String(reason).slice(0, 500) };
          }
          if ((classified as { kind: string }).kind === "cancelled")
            throw new EngineFailedError("pi worker cancelled", false);
          if (resumed.provider.stopReason === "error" || resumed.provider.stopReason === "aborted") {
            throw new EngineFailedError(
              `pi worker resume failed: ${resumed.provider.errorMessage ?? "provider error"}`,
              false
            );
          }
          if (ambient(handle.destinations).length > 0)
            throw new EngineFailedError(
              `Incomplete worker: ambient network destinations observed: ${[...new Set(handle.destinations)].join(", ")}`,
              false
            );
          return undefined;
        },
        recommit: async () => undefined,
      });
    let verified: Awaited<ReturnType<typeof runVerifyToPush>>;
    try {
      verified = await runVerify();
    } catch (err) {
      if (err instanceof PiVerifyResumePolicyError || err instanceof PiVerifyClaudeLimitError) {
        return { adapterResult: err.adapterResult };
      }
      throw err;
    }
    if (verified.quotaSkip) {
      // Quota skip settles as skipped with the existing reason and an `ok`
      // attempt: carry the quota turn's cumulative usage without
      // reclassifying the outcome as quota.
      return {
        adapterResult: {
          kind: "ok",
          message: "pi worker session finished",
          ...piTelemetryFieldsForOutcome(latestProvider),
        },
        verifyNote: verified.note,
        quotaSkip: verified.quotaSkip,
        ...(creditExhausted ? { creditExhausted } : {}),
      };
    }
    opts.log(`verify ${verified.status}: ${verified.note}`);
    return {
      adapterResult: piSessionToAdapterResult(
        "complete",
        undefined,
        "pi worker session finished",
        latestProvider,
        undefined,
        opts.nowMs
      ),
      verifyNote: verified.note,
    };
  } finally {
    await handle.dispose().catch(() => undefined);
  }
}

/** Build the worker prompt with the verify command when configured. */
export function buildPiWorkerPromptWithVerify(basePrompt: string, loadedVerify: PiVerifyLoad | undefined): string {
  if (loadedVerify === undefined) return basePrompt;
  return `${basePrompt}\n${verifyTaskNote(loadedVerify.verify)}\n`;
}
