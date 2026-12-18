/**
 * Shared abort-and-wait wrapper for one Pi session prompt (jumi#1386).
 *
 * The Pi SDK prompt takes no AbortSignal; cancellation is `session.abort()`.
 * Wire the caller signal and the timeout to it so a stuck run cannot hang the
 * attempt, and wait for the abort to settle whether the prompt returns or
 * rejects so the lease is released only after the child really stopped.
 */
import { withPiCodemodeScratch } from "./pi_codemode.ts";

interface PiPromptSession {
  prompt(text: string): Promise<unknown>;
  abort(): Promise<unknown>;
}

interface PiPromptAbortOpts {
  session: PiPromptSession;
  prompt: string;
  scratchDir: string;
  abortSignal?: AbortSignal;
  timeoutMs: number;
}

export async function runPiPromptWithAbort(
  opts: PiPromptAbortOpts
): Promise<{ callerAborted: boolean; timedOut: boolean }> {
  const { session, abortSignal } = opts;
  let timedOut = false;
  let callerAborted = abortSignal?.aborted ?? false;
  let abortPromise: Promise<unknown> | undefined;
  const requestAbort = () => {
    if (abortPromise === undefined) {
      try {
        abortPromise = Promise.resolve(session.abort()).catch(() => undefined);
      } catch {
        abortPromise = Promise.resolve();
      }
    }
    return abortPromise;
  };
  const timer = setTimeout(() => {
    timedOut = true;
    void requestAbort();
  }, opts.timeoutMs);
  const onAbort = () => {
    callerAborted = true;
    void requestAbort();
  };
  if (!callerAborted) {
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  } else {
    void requestAbort();
  }
  try {
    if (!callerAborted) {
      await withPiCodemodeScratch(opts.scratchDir, () => session.prompt(opts.prompt));
    }
  } finally {
    clearTimeout(timer);
    abortSignal?.removeEventListener("abort", onAbort);
    await abortPromise;
  }
  return { callerAborted, timedOut };
}
