/**
 * Resumable Pi worker session for repository verify (jumi#1110).
 *
 * Shares the exact sandbox/scope/tool boundaries of `runPiWorkerAttempt`.
 * The parent keeps one conversation across verify resumes: the initial
 * worker prompt plus each verify-failure resume prompt run on the same
 * `createAgentSession` session. The caller owns the handle and must dispose
 * it; disposal restores `globalThis.fetch` and removes the isolated agent
 * dir, mirroring the single-turn wrapper.
 */

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { EngineFailedError } from "./engine.ts";
import { preparePiWorkerShellBuild } from "./pi_build_env.ts";
import {
  collectPiCodemodeCalls,
  findCodemodeEscape,
  PI_CODEMODE_TOOL_NAME,
  withPiCodemodeScratch,
} from "./pi_codemode.ts";
import {
  buildPiProviderOutcome,
  type PiProviderOutcome,
  wrapPiModelRuntimeWithResponseCapture,
} from "./pi_profiles.ts";
import { buildPiSessionEnv, createGuardedPiReadTool } from "./pi_review.ts";
import {
  assertPiWorkerSandboxAvailable,
  buildPiWorkerScope,
  createGuardedPiWorkerBashTool,
  createGuardedPiWorkerEditTool,
  createGuardedPiWorkerWriteTool,
  createPiWorkerCustomTools,
  createPiWorkerSettings,
  createTrustedPiWorkerResourceLoader,
  PI_WORKER_TOOLS_BY_INTENT,
  type PiWorkerAttemptOptions,
  type PiWorkerToolCallRecord,
  parentGitDiff,
  piWorkerToolsForIntent,
} from "./pi_worker.ts";
import {
  allowUnsandboxedReviews,
  ensureSandboxedShellHome,
  findReviewEnvViolations,
  resolveWorktreeGitDirsSync,
  reviewSandboxWrapperPath,
} from "./review_sandbox.ts";

export interface PiWorkerSessionHandle {
  readonly toolCalls: PiWorkerToolCallRecord[];
  readonly destinations: string[];
  promptTurn(prompt: string): Promise<{
    provider: PiProviderOutcome;
    timedOut: boolean;
    callerAborted: boolean;
    escapedPath?: string;
  }>;
  observe(): Promise<{ diff: string; dirty: boolean }>;
  getBranch(): readonly unknown[];
  dispose(): Promise<void>;
}

export async function startPiWorkerSession(opts: PiWorkerAttemptOptions): Promise<PiWorkerSessionHandle> {
  if (!opts.workdir || opts.workdir === process.cwd()) {
    throw new EngineFailedError("pi worker refused: workdir must be a disposable checkout, not the parent cwd", false);
  }
  assertPiWorkerSandboxAvailable(opts.sandboxProbe ?? { available: true });
  const shellHome = join(opts.workdir, ".jumi-tmp", "pi-shell-home");
  const scratchDir = join(opts.workdir, ".jumi-tmp", "scratch");
  try {
    await mkdir(scratchDir, { recursive: true });
    await mkdir(shellHome, { recursive: true });
    await ensureSandboxedShellHome(scratchDir);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new EngineFailedError(`pi worker refused: cannot create shell scratch dirs: ${message}`, false);
  }
  const logger = opts.logger ?? (() => undefined);
  let sessionEnv =
    opts.shellEnv ??
    buildPiSessionEnv({
      home: shellHome,
      scratchDir,
      gitHost: opts.gitHost,
      extra: opts.extraEnv,
    });
  let piBuildReadOnlyExtra: readonly string[] = [];
  let piBuildDirs: string[] = [];
  if (opts.shellEnv === undefined) {
    const built = await preparePiWorkerShellBuild({
      workdir: opts.workdir,
      scratchDir,
      shellHome,
      baseEnv: sessionEnv,
      logger,
    });
    sessionEnv = built.sessionEnv;
    piBuildDirs = built.buildDirs;
    piBuildReadOnlyExtra = built.readOnlyExtra;
  }
  const violations = findReviewEnvViolations(sessionEnv);
  if (violations.length > 0) {
    throw new EngineFailedError(
      `pi worker refused: session env carries forbidden keys: ${violations.join(", ")}`,
      false
    );
  }
  const agentDir = opts.agentDir ?? (await mkdtemp(join(tmpdir(), "jumi-pi-worker-")));
  const ownAgentDir = opts.agentDir === undefined;
  const scope = buildPiWorkerScope({
    workdir: opts.workdir,
    scratchDir,
    agentDir,
    shellHome,
    extraWriteRoots: [...(opts.extraWriteRoots ?? []), ...piBuildDirs],
    gitDirs: resolveWorktreeGitDirsSync(opts.workdir),
  });
  if (scope.allowedRoots.length === 0) {
    throw new EngineFailedError("pi worker refused: no allowed write roots", false);
  }
  const destinations: string[] = [];
  const realFetch = globalThis.fetch;
  const spy = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    try {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url
      );
      destinations.push(`${url.protocol}//${url.host}${url.pathname}`);
    } catch {
      destinations.push(String(typeof input === "string" ? input : ((input as Request)?.url ?? input)));
    }
    return realFetch(input as never, init as never);
  };
  globalThis.fetch = spy as typeof fetch;
  const toolCalls: PiWorkerToolCallRecord[] = [];
  const guardedRead = createGuardedPiReadTool({
    cwd: opts.workdir,
    deniedPrefixes: [agentDir, shellHome],
    onCall: (path, denied) => {
      toolCalls.push({ name: "read", args: { path }, ok: !denied, text: denied ? "denied" : "ran" });
    },
  });
  const sandboxed = !allowUnsandboxedReviews();
  const guardedBash = createGuardedPiWorkerBashTool({
    cwd: opts.workdir,
    scope,
    env: sessionEnv,
    secrets: opts.redactSecrets,
    toolTimeoutMs: opts.toolTimeoutMs,
    onCall: (command, denied) => {
      toolCalls.push({ name: "bash", args: { command }, ok: !denied, text: denied ? "denied" : "ran" });
    },
    ...(sandboxed
      ? {
          sandbox: {
            scratchDir,
            gitDirs: resolveWorktreeGitDirsSync(opts.workdir),
            wrapperPath: reviewSandboxWrapperPath(),
            ...(piBuildReadOnlyExtra.length > 0 ? { readOnlyExtra: piBuildReadOnlyExtra } : {}),
          },
        }
      : {}),
  });
  const guardedEdit = createGuardedPiWorkerEditTool({
    scope,
    secrets: opts.redactSecrets,
    onCall: (path, denied) => {
      toolCalls.push({ name: "edit", args: { path }, ok: !denied, text: denied ? "denied" : "ran" });
    },
  });
  const guardedWrite = createGuardedPiWorkerWriteTool({
    scope,
    secrets: opts.redactSecrets,
    onCall: (path, denied) => {
      toolCalls.push({ name: "write", args: { path }, ok: !denied, text: denied ? "denied" : "ran" });
    },
  });
  const resourceLoader = createTrustedPiWorkerResourceLoader(opts.baseInstructions, opts.intent);
  await resourceLoader.reload();
  const settingsManager = createPiWorkerSettings(opts.intent);
  const sessionManager = SessionManager.inMemory(opts.workdir);
  const { modelRuntime: attemptRuntime, getLastResponse } = wrapPiModelRuntimeWithResponseCapture(opts.modelRuntime);
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    const roleTools = piWorkerToolsForIntent(opts.intent);
    const created = await withPiCodemodeScratch(scratchDir, () =>
      createAgentSession({
        cwd: opts.workdir,
        agentDir,
        model: opts.model as never,
        ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel as never } : {}),
        modelRuntime: attemptRuntime as never,
        resourceLoader,
        tools: ["read", "bash", "edit", "write", PI_CODEMODE_TOOL_NAME, ...roleTools],
        customTools: [
          ...createPiWorkerCustomTools(opts.store, opts.intent, (record) => toolCalls.push(record)),
          guardedBash,
          guardedRead,
          guardedEdit,
          guardedWrite,
        ] as never[],
        sessionManager,
        settingsManager,
        ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel as never } : {}),
      })
    );
    session = created.session;
    const running = created.session;
    const active = new Set(session.getActiveToolNames());
    for (const required of ["read", "bash", "edit", "write", PI_CODEMODE_TOOL_NAME, ...roleTools]) {
      if (!active.has(required)) {
        throw new EngineFailedError(`pi worker refused: required tool not active: ${required}`, false);
      }
    }
    const allWorkerTools = new Set(Object.values(PI_WORKER_TOOLS_BY_INTENT).flat());
    for (const other of allWorkerTools) {
      if (!roleTools.includes(other) && active.has(other)) {
        throw new EngineFailedError(`pi worker refused: out-of-role tool active: ${other}`, false);
      }
    }
    for (const extra of ["grep", "find", "ls", "powershell", "tool_search"]) {
      if (active.has(extra)) {
        throw new EngineFailedError(`pi worker refused: search tool must stay disabled: ${extra}`, false);
      }
    }
    for (const name of active) {
      if (name.startsWith("mcp__") || name.startsWith("mcp_")) {
        throw new EngineFailedError(`pi worker refused: non-role tool active: ${name}`, false);
      }
    }
    let disposed = false;
    const handle: PiWorkerSessionHandle = {
      toolCalls,
      destinations,
      async promptTurn(prompt: string) {
        const timeoutMs = opts.timeoutMs ?? 120_000;
        let timedOut = false;
        let callerAborted = opts.abortSignal?.aborted ?? false;
        let abortPromise: Promise<void> | undefined;
        const requestAbort = () => {
          abortPromise ??= running.abort().catch(() => undefined);
          return abortPromise;
        };
        const timer = setTimeout(() => {
          timedOut = true;
          void requestAbort();
        }, timeoutMs);
        const onAbort = () => {
          callerAborted = true;
          void requestAbort();
        };
        if (!callerAborted) {
          opts.abortSignal?.addEventListener("abort", onAbort, { once: true });
        } else {
          void requestAbort();
        }
        try {
          if (!callerAborted) {
            await withPiCodemodeScratch(scratchDir, () => running.prompt(prompt));
          }
        } finally {
          clearTimeout(timer);
          opts.abortSignal?.removeEventListener("abort", onAbort);
          await abortPromise;
        }
        const branch = sessionManager.getBranch() as readonly unknown[];
        try {
          const codemodeCalls = collectPiCodemodeCalls(branch);
          for (const call of codemodeCalls) {
            toolCalls.push({ name: call.name, args: call.args, ok: call.ok, text: call.text });
          }
          const escapedPath = findCodemodeEscape(codemodeCalls, scratchDir, opts.workdir);
          if (escapedPath) {
            const provider = buildPiProviderOutcome(branch, getLastResponse(), callerAborted || timedOut);
            return { provider, timedOut, callerAborted, escapedPath: escapedPath.slice(0, 120) };
          }
        } catch {
          // Evidence collection never fails the attempt.
        }
        const provider = buildPiProviderOutcome(branch, getLastResponse(), callerAborted || timedOut);
        return { provider, timedOut, callerAborted };
      },
      async observe() {
        return parentGitDiff(opts.workdir);
      },
      getBranch() {
        return sessionManager.getBranch() as readonly unknown[];
      },
      async dispose() {
        if (disposed) return;
        disposed = true;
        globalThis.fetch = realFetch;
        try {
          session?.dispose();
        } catch {}
        if (ownAgentDir) {
          await rm(agentDir, { recursive: true, force: true }).catch(() => undefined);
        }
      },
    };
    return handle;
  } catch (err) {
    globalThis.fetch = realFetch;
    try {
      session?.dispose();
    } catch {}
    if (ownAgentDir) {
      await rm(agentDir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw err;
  }
}
