/**
 * Tick settlement for GitHub repository visibility waits (jumi#1356, #1442).
 *
 * SDK-free on purpose: `server.ts` and `worker.ts` statically import this
 * module, so legacy processes must never evaluate the Pi SDK through it. The
 * implementation lives in `pi_visibility_tick_core.ts`; the gate helpers that
 * need `pi_runtime.ts` stay in `pi_visibility_admission.ts` reachable only
 * through the dynamically imported `pi_jobs.ts`.
 */

import {
  handlePiVisibilityTickError as handleVisibilityTickError,
  type PiVisibilityTickOpts,
} from "./pi_visibility_tick_core.ts";

export { dueLeaseCurrent } from "./pi_visibility_tick_core.ts";
export type { PiVisibilityTickOpts };

export function handlePiVisibilityTickError(deps: PiVisibilityTickOpts, err: unknown): Promise<boolean> {
  return handleVisibilityTickError(deps, err);
}
