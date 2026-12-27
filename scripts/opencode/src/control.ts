import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import {
  buildTokenOnlyAuth,
  type CodexAuthFile,
  CodexLoginDeadError,
  codexAccessRemainingMs,
  codexRefreshTokenUrl,
  codexTokenLifetimeMs,
  durableCodexAuthPath,
  getCodexControlSnapshot,
  isPublishableCodexAuth,
  postCodexRefresh,
  publishTokenOnlyAuth,
  readCodexAuthFile,
  renderCodexControlMetrics,
  resetCodexControlMetricsForTests,
  setCodexControlSnapshot,
  shouldRefreshCodex,
  writeCodexAuthDurably,
} from "./codex_control.ts";
import { scrubSecretEnv } from "./config.ts";
import { type ControlConfig, loadControlConfig } from "./control_config.ts";
import { createOrdinalDeviceLoginServer, deviceLoginResultLogger } from "./device_login.ts";
import { renderDispatchMetrics, runDispatchTick } from "./dispatch.ts";
import { renderGithubMetrics } from "./github_metrics.ts";
import { readK8sCa, withK8sCa } from "./k8s_ca.ts";
import { openPgReviewJobStoreForJob, type ReviewJobStore } from "./review_jobs.ts";
import { CONTROL_SHUTDOWN_GRACE_MS, installProcessShutdown, stopServersWithinBound } from "./shutdown.ts";
import {
  getSolControlSnapshot,
  newSolControlRuntimeState,
  publishCurrentSolBearer,
  renderSolControlMetrics,
  resetSolControlMetricsForTests,
  runSolControlTick,
  solRefreshTokenUrl,
} from "./sol_control.ts";
import { createSolSigninHandler } from "./sol_signin.ts";
import { errorMessage } from "./util/error.ts";

function log(message: string) {
  console.log(`[control] ${message}`);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export interface ControlRuntimeState {
  loginDead: boolean;
  loginDeadReason?: string;
  deadRefreshHash?: string;
  /** SHA-256 of the last access token successfully published to the Secret. */
  lastPublishedAccessHash?: string;
}

export function newControlRuntimeState(): ControlRuntimeState {
  return { loginDead: false };
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function refreshHash(refresh: string): string {
  return tokenHash(refresh);
}

function readTokensRefresh(auth: CodexAuthFile): string | undefined {
  const tokens = auth.tokens;
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) return undefined;
  const refresh = (tokens as Record<string, unknown>).refresh_token;
  return typeof refresh === "string" && refresh ? refresh : undefined;
}

function readTokensAccess(auth: CodexAuthFile): string | undefined {
  const tokens = auth.tokens;
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) return undefined;
  const access = (tokens as Record<string, unknown>).access_token;
  return typeof access === "string" && access ? access : undefined;
}

export interface ControlTickDeps {
  home: string;
  now?: () => number;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  tokenUrl?: string;
  k8sApiUrl?: string;
  k8sNamespace?: string;
  k8sSecretName?: string;
  k8sToken?: string;
  /** Projected service-account token file; re-read per tick so rotation is picked up. */
  k8sTokenFile?: string;
  /** Cluster CA file; read once and passed as `tls.ca` on every K8s call. */
  k8sCaFile?: string;
  /** Test seam: CA bundle text without a file. */
  k8sCa?: string;
  k8sFetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  publish?: boolean;
  logger?: (message: string) => void;
}

export interface ControlTickResult {
  refreshed: boolean;
  published: boolean;
  loginDead: boolean;
  loginDeadReason?: string;
}

async function readK8sToken(tokenFile: string): Promise<string> {
  try {
    return (await readFile(tokenFile, "utf8")).trim();
  } catch {
    return "";
  }
}

/**
 * Projected service-account tokens rotate (default ~1h): re-read the file on
 * every tick/publish instead of closing over the startup value, or the Secret
 * publish 401/403s until the pod restarts. Falls back to the explicit dep
 * token (tests, local/dev without a token file).
 */
async function resolveK8sToken(deps: Pick<ControlTickDeps, "k8sToken" | "k8sTokenFile">): Promise<string> {
  if (deps.k8sTokenFile) {
    const fresh = await readK8sToken(deps.k8sTokenFile);
    if (fresh) return fresh;
  }
  return deps.k8sToken ?? "";
}

async function resolveK8sCa(deps: Pick<ControlTickDeps, "k8sCa" | "k8sCaFile">): Promise<string | undefined> {
  if (deps.k8sCa) return deps.k8sCa;
  return readK8sCa(deps.k8sCaFile);
}

function isK8sAuthFailure(err: unknown): boolean {
  const message = errorMessage(err);
  return message.includes("(401)") || message.includes("(403)");
}

/**
 * Publish one token-only document, with a single service-account re-read
 * retry when the projected token file rotated between the tick's read and
 * the Secret write. Returns true on success; throws on failure (and counts
 * one publish failure). Skips (false, no throw) when publishing is disabled
 * or the K8s target is not configured.
 */
async function publishAuthDoc(
  auth: CodexAuthFile,
  deps: ControlTickDeps,
  logger: (message: string) => void
): Promise<boolean> {
  if (deps.publish === false) return false;
  const k8sToken = await resolveK8sToken(deps);
  if (!deps.k8sApiUrl || !deps.k8sNamespace || !deps.k8sSecretName || !k8sToken) {
    logger("control: K8s publish skipped (no API, namespace, name, or token)");
    return false;
  }
  const tokenOnly = buildTokenOnlyAuth(auth);
  if (!isPublishableCodexAuth(tokenOnly)) {
    throw new Error("control: refusing to publish a Codex document that fails the token-only shape");
  }
  const publishWith = async (token: string): Promise<void> => {
    const ca = await resolveK8sCa(deps);
    const baseFetch = deps.k8sFetchImpl ?? deps.fetchImpl;
    const k8sFetch = ca ? withK8sCa(baseFetch ?? fetch, ca) : (baseFetch ?? fetch);
    await publishTokenOnlyAuth(tokenOnly, {
      apiUrl: deps.k8sApiUrl as string,
      namespace: deps.k8sNamespace as string,
      secretName: deps.k8sSecretName as string,
      token,
      fetchImpl: k8sFetch,
    });
  };
  try {
    await publishWith(k8sToken);
  } catch (err) {
    // The token file may have rotated between the tick's read and the Secret
    // write: re-read once and retry before counting a publish failure.
    if (deps.k8sTokenFile && isK8sAuthFailure(err)) {
      const retried = await resolveK8sToken(deps);
      if (retried && retried !== k8sToken) {
        try {
          await publishWith(retried);
          setCodexControlSnapshot({
            lastPublishTimestampSeconds: Math.floor((deps.now?.() ?? Date.now()) / 1000),
          });
          return true;
        } catch (retryErr) {
          const snap = getCodexControlSnapshot();
          setCodexControlSnapshot({ publishFailures: snap.publishFailures + 1 });
          throw retryErr;
        }
      }
    }
    const snap = getCodexControlSnapshot();
    setCodexControlSnapshot({ publishFailures: snap.publishFailures + 1 });
    throw err;
  }
  setCodexControlSnapshot({ lastPublishTimestampSeconds: Math.floor((deps.now?.() ?? Date.now()) / 1000) });
  return true;
}

/**
 * Clear a recorded login death once the auth file carries a different
 * refresh token (a new device login). Returns true when the stale flag
 * was cleared; a missing, unreadable, or unchanged refresh token keeps
 * the death, so credential presence alone never reads as healthy.
 */
function clearStaleLoginDead(
  state: ControlRuntimeState,
  currentRefresh: string | undefined,
  logger: (message: string) => void
): boolean {
  if (!state.loginDead || !currentRefresh || !state.deadRefreshHash) return false;
  if (refreshHash(currentRefresh) === state.deadRefreshHash) return false;
  state.loginDead = false;
  state.loginDeadReason = undefined;
  state.deadRefreshHash = undefined;
  setCodexControlSnapshot({ loginDead: false, loginDeadReason: undefined });
  logger("control: new Codex login detected; clearing login death");
  return true;
}

/**
 * Login-death status for the board's device-login status endpoint. The
 * same rotation check the tick runs, applied on read so a status reported
 * after a fresh sign-in (the device-login manager stays `signed-in`
 * indefinitely) does not carry the previous grant's death, while a death
 * recorded against the current refresh token is reported as-is. A read
 * failure keeps the last known death instead of inventing health.
 */
export async function currentControlLoginDead(
  state: ControlRuntimeState,
  home: string,
  logger: (message: string) => void = () => {}
): Promise<{ dead: boolean; reason?: string }> {
  if (!state.loginDead) return { dead: false };
  try {
    const path = await durableCodexAuthPath(home);
    const auth = await readCodexAuthFile(path);
    clearStaleLoginDead(state, readTokensRefresh(auth), logger);
  } catch {
    // Keep the last known death; the next tick reconciles from the file.
  }
  return state.loginDead ? { dead: true, reason: state.loginDeadReason } : { dead: false };
}

/**
 * One control tick: refresh when the remaining access-token life drops below
 * the lifetime fraction, write the rotated pair durably, then ensure the
 * token-only Secret holds the current access token. Publish is decoupled
 * from refresh: the last successfully published access-token hash is tracked
 * on the runtime state, and every tick publishes whenever the file's access
 * token differs from it — so a failed publish is retried on the next tick
 * even when no refresh is due. Login death stops refresh retries; a new
 * device login (different refresh token) clears it.
 */
export async function runControlTick(state: ControlRuntimeState, deps: ControlTickDeps): Promise<ControlTickResult> {
  const logger = deps.logger ?? (() => {});
  const now = deps.now?.() ?? Date.now();
  const path = await durableCodexAuthPath(deps.home);
  const auth = await readCodexAuthFile(path);
  const remainingMs = codexAccessRemainingMs(auth, now);
  const lifetimeMs = codexTokenLifetimeMs(auth);
  setCodexControlSnapshot({
    remainingSeconds: remainingMs == null ? undefined : Math.floor(remainingMs / 1000),
    lifetimeSeconds: lifetimeMs == null ? undefined : Math.floor(lifetimeMs / 1000),
  });

  const currentRefresh = readTokensRefresh(auth);
  if (state.loginDead && !clearStaleLoginDead(state, currentRefresh, logger)) {
    setCodexControlSnapshot({ loginDead: true, loginDeadReason: state.loginDeadReason });
    return { refreshed: false, published: false, loginDead: true, loginDeadReason: state.loginDeadReason };
  }

  if (!currentRefresh) {
    // No grant to refresh (missing or token-only file): never POST.
    return { refreshed: false, published: false, loginDead: false };
  }

  if (shouldRefreshCodex(auth, now)) {
    let refreshed: { accessToken: string; refreshToken?: string; idToken?: string };
    try {
      refreshed = await postCodexRefresh(currentRefresh, { fetchImpl: deps.fetchImpl, tokenUrl: deps.tokenUrl });
    } catch (err) {
      if (err instanceof CodexLoginDeadError) {
        state.loginDead = true;
        state.loginDeadReason = err.reason;
        state.deadRefreshHash = refreshHash(currentRefresh);
        setCodexControlSnapshot({ loginDead: true, loginDeadReason: err.reason });
        logger(`control: Codex login dead (${err.reason}); run Codex sign-in on control to restore`);
        return { refreshed: false, published: false, loginDead: true, loginDeadReason: err.reason };
      }
      throw err;
    }

    const tokens = auth.tokens as Record<string, unknown>;
    const next: CodexAuthFile = {
      ...auth,
      tokens: {
        ...(tokens ?? {}),
        access_token: refreshed.accessToken,
        ...(refreshed.idToken ? { id_token: refreshed.idToken } : {}),
        ...(refreshed.refreshToken ? { refresh_token: refreshed.refreshToken } : {}),
      },
      last_refresh: new Date(now).toISOString(),
    };
    await writeCodexAuthDurably(path, next);
    const lastRefreshSec = Math.floor(now / 1000);
    const nextRemainingMs = codexAccessRemainingMs(next, now);
    const nextLifetimeMs = codexTokenLifetimeMs(next);
    setCodexControlSnapshot({
      lastRefreshTimestampSeconds: lastRefreshSec,
      remainingSeconds: nextRemainingMs == null ? undefined : Math.floor(nextRemainingMs / 1000),
      lifetimeSeconds: nextLifetimeMs == null ? undefined : Math.floor(nextLifetimeMs / 1000),
    });
    logger(`control: refreshed the Codex access token on ${path} before publishing`);

    const published = await publishAuthDoc(next, deps, logger);
    if (published) state.lastPublishedAccessHash = tokenHash(refreshed.accessToken);
    return { refreshed: true, published, loginDead: false };
  }

  // No refresh due: still ensure the Secret holds the current access token.
  // A failed publish (refresh-time or startup) leaves the hash unset or
  // stale, so the next tick retries it here without waiting for the next
  // refresh threshold.
  const currentAccess = readTokensAccess(auth);
  if (!currentAccess || tokenHash(currentAccess) === state.lastPublishedAccessHash) {
    return { refreshed: false, published: false, loginDead: false };
  }
  const published = await publishAuthDoc(auth, deps, logger);
  if (published) state.lastPublishedAccessHash = tokenHash(currentAccess);
  return { refreshed: false, published, loginDead: false };
}

/** Publish the current token-only Secret without refreshing (startup). */
export async function publishCurrentToken(deps: ControlTickDeps, state?: ControlRuntimeState): Promise<boolean> {
  const logger = deps.logger ?? (() => {});
  const path = await durableCodexAuthPath(deps.home);
  const auth = await readCodexAuthFile(path);
  const access = readTokensAccess(auth);
  if (!access) {
    logger("control: no Codex access token to publish at startup");
    return false;
  }
  let tokenOnly: CodexAuthFile;
  try {
    tokenOnly = buildTokenOnlyAuth(auth);
  } catch {
    logger("control: refusing to publish a Codex document that fails the token-only shape");
    return false;
  }
  if (!isPublishableCodexAuth(tokenOnly)) {
    logger("control: refusing to publish a Codex document that fails the token-only shape");
    return false;
  }
  const published = await publishAuthDoc(auth, deps, logger);
  if (published && state) state.lastPublishedAccessHash = tokenHash(access);
  return published;
}

export function createControlFetchHandler(opts: {
  logger?: (message: string) => void;
  getStatus?: () => Promise<Record<string, unknown>>;
}): (request: Request) => Promise<Response> {
  const logger = opts.logger ?? log;
  void logger;
  return async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") return json(200, { ok: true });
    if (url.pathname === "/metrics") {
      if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "method not allowed" });
      return new Response(
        `${renderCodexControlMetrics()}${renderSolControlMetrics()}${renderDispatchMetrics()}${renderGithubMetrics()}`,
        {
          status: 200,
          headers: { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" },
        }
      );
    }
    if (url.pathname === "/api/control/status") {
      if (request.method !== "GET") return json(405, { error: "method not allowed" });
      const snap = getCodexControlSnapshot();
      const sol = getSolControlSnapshot();
      const extra = opts.getStatus ? await opts.getStatus().catch(() => ({})) : {};
      return json(200, { ok: true, role: "control", ...snap, sol, ...extra });
    }
    return json(404, { error: "not found" });
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? new Error("aborted"));
      },
      { once: true }
    );
  });
}

export async function startControl(
  config: ControlConfig = loadControlConfig(),
  deps: {
    logger?: (message: string) => void;
    signal?: AbortSignal;
    listen?: boolean;
    fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
    tokenUrl?: string;
    now?: () => number;
    /** Test seam: bound for graceful drain before force-close. Defaults to CONTROL_SHUTDOWN_GRACE_MS. */
    shutdownGraceMs?: number;
    /** Test seam: replaces the control fetch handler (e.g. a stuck in-flight handler). */
    fetchHandler?: (request: Request) => Promise<Response>;
    /** Test seam only: ordinal listener port/host. Production always uses the constant 3010. */
    deviceLoginPort?: number;
    deviceLoginHost?: string;
    /** Test seam: fake JWKS endpoint for the Sol sign-in handler. */
    jwksUrl?: string;
    /** Test seam: fake token endpoint for Sol refresh/exchange. */
    solTokenUrl?: string;
  } = {}
): Promise<{ stop: () => Promise<void>; closed: Promise<void>; port?: number; deviceLoginPort?: number }> {
  const logger = deps.logger ?? log;
  const state = newControlRuntimeState();
  resetCodexControlMetricsForTests();
  const solState = newSolControlRuntimeState();
  resetSolControlMetricsForTests();

  const startupToken = await readK8sToken(config.k8sTokenFile);
  if (!startupToken) {
    logger("control: no K8s service account token; Secret publish will be skipped until the volume mounts");
  }
  const tickDeps = (): ControlTickDeps => ({
    home: config.home,
    now: deps.now,
    fetchImpl: deps.fetchImpl,
    tokenUrl: deps.tokenUrl ?? codexRefreshTokenUrl(),
    k8sApiUrl: config.k8sApiUrl,
    k8sNamespace: config.secretNamespace,
    k8sSecretName: config.secretName,
    // Re-read per tick via k8sTokenFile (projected tokens rotate); the
    // startup read above is only for this log line, never for publishing.
    k8sTokenFile: config.k8sTokenFile,
    k8sCaFile: config.k8sCaFile,
    k8sFetchImpl: deps.fetchImpl,
    logger,
  });

  // Publish at startup: job pods mount the Secret, so a fresh control must
  // publish even before the first refresh threshold is reached. The loop
  // retries a failed startup publish via the last-published hash.
  try {
    const published = await publishCurrentToken(tickDeps(), state);
    if (published) logger("control: published the token-only Codex Secret at startup");
  } catch (err) {
    // A failed publish is retried on the loop; startup still continues.
    logger(`control: startup publish failed (will retry): ${errorMessage(err)}`);
  }

  // Sol grant: independent of Codex, disabled unless the deployment names
  // the Secret. A failure here never affects Codex and vice versa.
  const solTickDeps = () => ({
    home: config.home,
    grantFile: config.solGrantFile,
    solSecretName: config.solSecretName,
    solSecretNamespace: config.solSecretNamespace ?? config.secretNamespace,
    now: deps.now,
    fetchImpl: deps.fetchImpl,
    tokenUrl: deps.solTokenUrl ?? solRefreshTokenUrl(),
    k8sApiUrl: config.k8sApiUrl,
    k8sNamespace: config.solSecretNamespace ?? config.secretNamespace,
    k8sSecretName: config.solSecretName,
    k8sTokenFile: config.k8sTokenFile,
    k8sCaFile: config.k8sCaFile,
    k8sFetchImpl: deps.fetchImpl,
    logger,
  });
  try {
    const published = await publishCurrentSolBearer(solTickDeps(), solState);
    if (published) logger("control: published the token-only Sol bearer Secret at startup");
  } catch (err) {
    logger(`control: Sol startup publish failed (will retry): ${errorMessage(err)}`);
  }

  let server: ReturnType<typeof Bun.serve> | undefined;
  let deviceLoginServer: ReturnType<typeof Bun.serve> | undefined;
  if (deps.listen !== false) {
    server = Bun.serve({
      hostname: config.host,
      port: config.port,
      fetch: deps.fetchHandler ?? createControlFetchHandler({ logger }),
    });
    logger(`listening on ${server.hostname}:${server.port} role=control`);
    try {
      const ordinal = hostname();
      const solSignin = createSolSigninHandler({
        home: config.home,
        grantFile: config.solGrantFile,
        solSecretName: config.solSecretName,
        state: solState,
        tokenUrl: deps.solTokenUrl ?? solRefreshTokenUrl(),
        ...(deps.jwksUrl ? { jwksUrl: deps.jwksUrl } : {}),
        now: deps.now,
        fetchImpl: deps.fetchImpl,
        logger,
      });
      const created = createOrdinalDeviceLoginServer({
        ordinal,
        role: "control",
        home: config.home,
        host: deps.deviceLoginHost,
        port: deps.deviceLoginPort,
        // Control owns the Codex login unconditionally: it is the only
        // process that holds the refresh token, independent of any runner
        // chain on engine/worker ordinals.
        hasXaiRunner: false,
        hasCodexRunner: true,
        isLeased: () => false,
        isLoginDead: () => currentControlLoginDead(state, config.home, logger),
        solSignin,
        logger,
        onResult: deviceLoginResultLogger(logger),
      });
      deviceLoginServer = created.server;
      logger(
        `device login listening on ${deviceLoginServer.hostname}:${deviceLoginServer.port} role=control ordinal=${ordinal}`
      );
    } catch (err) {
      logger(`device login unavailable: ${errorMessage(err)}`);
    }
  }

  const shutdown = new AbortController();
  const graceMs = deps.shutdownGraceMs ?? CONTROL_SHUTDOWN_GRACE_MS;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  let shutdownPromise: Promise<void> | null = null;
  const initiateShutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      if (!shutdown.signal.aborted) shutdown.abort();
      const targets = [server, deviceLoginServer].filter((s) => s !== undefined);
      if (targets.length > 0) await stopServersWithinBound(targets, graceMs, logger).catch(() => undefined);
      deps.signal?.removeEventListener("abort", onAbort);
      resolveClosed();
    })();
    return shutdownPromise;
  };
  const onAbort = () => {
    void initiateShutdown();
  };
  if (deps.signal?.aborted) void initiateShutdown();
  else deps.signal?.addEventListener("abort", onAbort, { once: true });

  const run = async () => {
    while (!shutdown.signal.aborted && !deps.signal?.aborted) {
      try {
        await runControlTick(state, tickDeps());
      } catch (err) {
        if (shutdown.signal.aborted || deps.signal?.aborted) return;
        // Login death is already recorded; transport/refresh/publish errors
        // retry on the next poll. Never log tokens.
        logger(`control tick failed: ${errorMessage(err)}`);
      }
      // Sol grant ticks independently: a failure here never affects Codex.
      try {
        await runSolControlTick(solState, solTickDeps());
      } catch (err) {
        if (shutdown.signal.aborted || deps.signal?.aborted) return;
        logger(`control Sol tick failed: ${errorMessage(err)}`);
      }
      await sleep(config.pollMs, shutdown.signal).catch(() => undefined);
      if (deps.signal?.aborted) return;
    }
  };
  void run();

  // One Job per ledger row (#359): the dispatcher turns runnable rows into
  // Kubernetes Jobs from the GitOps-mounted template. It never migrates (only
  // the router migrates); it opens job-mode and fails clearly when the router
  // has not migrated yet. Dispatch is per-role (`CONTROL_DISPATCH_ENGINE` /
  // `CONTROL_DISPATCH_WORKER`), each with its own required cap and template.
  const dispatchEnabled = config.dispatchEngine.enabled || config.dispatchWorker.enabled;
  if (dispatchEnabled) {
    if (!config.databaseUrl) {
      logger("dispatch: DATABASE_URL is required when dispatch is enabled; dispatch disabled");
    } else {
      let store: ReviewJobStore | undefined;
      const runDispatch = async () => {
        while (!shutdown.signal.aborted && !deps.signal?.aborted) {
          try {
            if (!store) {
              try {
                store = await openPgReviewJobStoreForJob(config.databaseUrl as string);
              } catch (err) {
                logger(`dispatch: ledger unavailable (will retry): ${errorMessage(err)}`);
                await sleep(config.dispatchPollMs, shutdown.signal).catch(() => undefined);
                if (deps.signal?.aborted) return;
                continue;
              }
            }
            try {
              await runDispatchTick(store, config, {
                now: deps.now,
                fetchImpl: deps.fetchImpl,
                logger,
              });
            } catch (err) {
              logger(`dispatch tick failed: ${errorMessage(err)}`);
              // A lost ledger surfaces on the next tick via the store calls;
              // drop it so the loop re-opens job-mode instead of reusing it.
              store = undefined;
            }
          } catch (err) {
            if (shutdown.signal.aborted || deps.signal?.aborted) return;
            logger(`dispatch tick failed: ${errorMessage(err)}`);
            store = undefined;
          }
          await sleep(config.dispatchPollMs, shutdown.signal).catch(() => undefined);
          if (deps.signal?.aborted) return;
        }
      };
      void runDispatch();
    }
  }

  return {
    stop: () => initiateShutdown(),
    closed,
    ...(server ? { port: server.port } : {}),
    ...(deviceLoginServer ? { deviceLoginPort: deviceLoginServer.port } : {}),
  };
}

async function main() {
  const config = loadControlConfig();
  scrubSecretEnv();
  const shutdown = new AbortController();
  installProcessShutdown(shutdown, log);
  const handle = await startControl(config, { signal: shutdown.signal });
  await handle.closed;
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[control] Fatal error:", err);
    process.exit(1);
  });
}
