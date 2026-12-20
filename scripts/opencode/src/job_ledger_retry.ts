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
