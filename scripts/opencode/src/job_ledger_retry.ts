import { errorMessage } from "./util/error.ts";

/** Ledger startup wait defaults: 2 s doubling to 30 s, 10 minutes total. */
export const JOB_LEDGER_OPEN_INITIAL_DELAY_MS = 2_000;
export const JOB_LEDGER_OPEN_MAX_DELAY_MS = 30_000;
export const JOB_LEDGER_OPEN_TIMEOUT_MS = 10 * 60 * 1000;

function defaultLedgerSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("ledger open aborted"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("ledger open aborted"));
      },
      { once: true }
    );
  });
}

/**
 * Open the ledger waiting out a transient outage (a Postgres restart
 * refuses new connections while existing pooled ones keep working, so a
 * one-shot pod that starts mid-restart used to exit 1 and burn a whole
 * attempt per pod). Retries with backoff until the total window elapses,
 * then rethrows the last error so the caller exits 1 as before. A shutdown
 * abort during the wait also rethrows the last error; the caller checks
 * its signal and exits 0 instead, so a graceful termination before any
 * lease spends no attempt. No row is leased while waiting, so no attempt
 * is spent.
 */
export async function openJobLedgerWithRetry<T>(
  open: () => Promise<T>,
  options: {
    initialDelayMs?: number;
    maxDelayMs?: number;
    timeoutMs?: number;
    logger?: (message: string) => void;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    now?: () => number;
    signal?: AbortSignal;
  } = {}
): Promise<T> {
  const initialDelayMs = Math.max(0, options.initialDelayMs ?? JOB_LEDGER_OPEN_INITIAL_DELAY_MS);
  const maxDelayMs = Math.max(initialDelayMs, options.maxDelayMs ?? JOB_LEDGER_OPEN_MAX_DELAY_MS);
  const timeoutMs = Math.max(0, options.timeoutMs ?? JOB_LEDGER_OPEN_TIMEOUT_MS);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultLedgerSleep;
  const log = options.logger ?? ((message: string) => console.error(`[job] ${message}`));
  const startedAt = now();
  let attempt = 0;
  let nextDelayMs = initialDelayMs;
  let lastError: unknown;
  for (;;) {
    if (options.signal?.aborted && lastError !== undefined) throw lastError;
    attempt += 1;
    try {
      return await open();
    } catch (err) {
      lastError = err;
      if (options.signal?.aborted) throw err;
      const elapsedMs = now() - startedAt;
      if (elapsedMs >= timeoutMs) throw err;
      const waitMs = Math.min(nextDelayMs, timeoutMs - elapsedMs);
      log(`ledger unreachable attempt ${attempt}: ${errorMessage(err)}; retrying in ${Math.ceil(waitMs / 1000)}s`);
      nextDelayMs = Math.min(nextDelayMs > 0 ? nextDelayMs * 2 : initialDelayMs, maxDelayMs);
      try {
        await sleep(waitMs, options.signal);
      } catch {
        throw err;
      }
    }
  }
}

/**
 * Open the job ledger waiting out a transient outage, or leave via `exit`
 * (process exit by default): a shutdown abort exits 0 (pre-lease idle; no
 * row was leased, so dispatch deleting the succeeded Job leaves the row
 * queued with no attempt spent), while the window expiring without an
 * abort exits 1 with `ledger unreachable`. Returns undefined only when an
 * injected `exit` returns instead of terminating, which only tests do;
 * production callers must not continue without a store.
 */
export async function openJobLedgerOrExit<T>(deps: {
  open: () => Promise<T>;
  signal?: AbortSignal;
  retryOptions?: {
    initialDelayMs?: number;
    maxDelayMs?: number;
    timeoutMs?: number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    now?: () => number;
  };
  exit?: (code: number) => void;
  log?: (message: string) => void;
  logError?: (message: string) => void;
}): Promise<T | undefined> {
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const log = deps.log ?? ((message: string) => console.log(message));
  const logError = deps.logError ?? ((message: string) => console.error(message));
  try {
    return await openJobLedgerWithRetry(deps.open, {
      ...deps.retryOptions,
      logger: (message) => logError(`[job] ${message}`),
      signal: deps.signal,
    });
  } catch (err) {
    if (deps.signal?.aborted) {
      log(
        `[job] shutdown during ledger startup: ${errorMessage(err)}; exiting 0 with the row still queued and unleased`
      );
      exit(0);
      return undefined;
    }
    logError(`[job] ledger unreachable: ${errorMessage(err)}`);
    exit(1);
    return undefined;
  }
}
