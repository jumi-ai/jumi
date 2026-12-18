/**
 * Shared abort-and-wait wrapper for one Pi session prompt (jumi#1386).
 *
 * The Pi SDK prompt takes no AbortSignal; cancellation is `session.abort()`.
 * Wire the caller signal and the timeout to it so a stuck run cannot hang the
 * attempt, and wait for the abort to settle whether the prompt returns or
 * rejects so the lease is released only after the child really stopped.
 */
import { withPiCodemodeScratch } from "./pi_codemode.ts";
import { type PiReviewPromptTimer, schedulePiReviewPromptTimer } from "./pi_review_timeout.ts";

interface PiPromptSession {
  prompt(text: string): Promise<unknown>;
  abort(): Promise<unknown>;
}

interface PiPromptAbortOpts<S extends PiPromptSession = PiPromptSession> {
  session: S;
  prompt: string;
  scratchDir: string;
  abortSignal?: AbortSignal;
  timeoutMs: number;
  /** Test seam: replaces the timeout `setTimeout`; `set` returns the cancel function. */
  promptTimer?: PiReviewPromptTimer;
  /** Test seam: replaces the SDK session's prompt call. */
  runPrompt?: (session: S, prompt: string) => Promise<unknown>;
  /** Called when the local timeout timer fires before any external abort. */
  onTimerFired?: () => void;
}

export async function runPiPromptWithAbort<S extends PiPromptSession>(
  opts: PiPromptAbortOpts<S>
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
  const cancelTimer = schedulePiReviewPromptTimer(
    opts.promptTimer,
    () => {
      timedOut = true;
      // Explicit cancellation wins the classification, never the only wake.
      if (!abortSignal?.aborted) opts.onTimerFired?.();
      void requestAbort();
    },
    opts.timeoutMs
  );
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
      // Codemode spill/image files use `os.tmpdir()`: keep TMPDIR pointed at
      // job-owned scratch so they never land in the diff or outside the write
      // roots. Cancelling aborts the session, which aborts the running script
      // and its in-flight nested calls.
      await withPiCodemodeScratch(opts.scratchDir, () =>
        opts.runPrompt ? opts.runPrompt(session, opts.prompt) : session.prompt(opts.prompt)
      );
    }
  } finally {
    cancelTimer();
    abortSignal?.removeEventListener("abort", onAbort);
    await abortPromise;
  }
  return { callerAborted, timedOut };
}
