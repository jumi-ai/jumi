/**
 * Worker Job harness selection for router-side holds and gates.
 *
 * In split deployments the router runs `legacy` while worker Jobs run `pi`
 * (the worker Job template carries `JUMI_HARNESS_MODE=pi`). Router-side
 * admission follows the selected worker role from `src/role_harness.ts`, not
 * the router's own mode. A legacy or unknown selection, including a missing
 * role input or failed lookup, takes ordinary admission; the selection is
 * re-evaluated on every wake (no caching).
 */
import {
  parseRoleHarnessValue,
  type RoleHarnessResolver,
  type RoleHarnessSelection,
  resolveRoleHarnessFromTemplate,
  resolveRoleHarnessSelection,
  roleHarnessFromTemplateJson,
  splitDispatchConfigured,
  WORKER_JOB_TEMPLATE_FILE_ENV,
} from "./role_harness.ts";

export type WorkerHarnessSelection = RoleHarnessSelection;
export { WORKER_JOB_TEMPLATE_FILE_ENV };

/** Normalize one raw harness value; anything but `pi`/`legacy` is unknown. */
export const parseWorkerHarnessValue = parseRoleHarnessValue;

/** Scan a parsed Job template for `JUMI_HARNESS_MODE` env entries. */
export const workerHarnessFromTemplateJson = (template: unknown): WorkerHarnessSelection =>
  roleHarnessFromTemplateJson(template);

/**
 * Resolve the worker Job harness from the GitOps-mounted template file.
 * Missing path, unreadable file, or invalid JSON is `unknown` (ordinary
 * admission), never a throw.
 */
export async function resolveWorkerJobHarness(opts?: {
  templateFile?: string | undefined;
  readFile?: ((path: string) => Promise<string>) | undefined;
  env?: Record<string, string | undefined> | undefined;
}): Promise<WorkerHarnessSelection> {
  return resolveRoleHarnessFromTemplate({
    role: "worker",
    templateFile: opts?.templateFile,
    readFile: opts?.readFile,
    env: opts?.env,
  });
}

/**
 * Selection for one hold wake: the worker template when configured, otherwise
 * the caller-supplied router fallback (single-process deployments with no
 * dispatch template keep the router's own mode). Never throws; a failed
 * lookup is `unknown`.
 */
export async function resolveHoldWorkerHarness(fallbackMode?: string | undefined): Promise<WorkerHarnessSelection> {
  const env = process.env;
  if (splitDispatchConfigured(env)) return resolveRoleHarnessSelection({ role: "worker", env });
  if (fallbackMode !== undefined) return parseWorkerHarnessValue(fallbackMode);
  const envMode = env.JUMI_HARNESS_MODE;
  if (envMode === undefined || envMode.trim() === "") return "unknown";
  return parseWorkerHarnessValue(envMode);
}

export type WorkerHarnessResolver = RoleHarnessResolver;

/**
 * Worker Job harness for one hold wake. Explicit override wins, then an
 * injected resolver, then the GitOps-mounted worker template when the
 * deployment configures split dispatch. With no template configured the
 * single-process router mode is preserved via the caller fallback. A failed
 * lookup is unknown (ordinary admission) and is re-evaluated on the next
 * wake (no caching). Never throws.
 */
export async function workerHarnessForWake(opts: {
  workerHarnessMode?: string | undefined;
  resolveWorkerHarness?: WorkerHarnessResolver | undefined;
  fallbackMode?: string | undefined;
}): Promise<string | undefined> {
  if (opts.workerHarnessMode !== undefined) return parseRoleHarnessValue(opts.workerHarnessMode);
  if (opts.resolveWorkerHarness) {
    try {
      return parseRoleHarnessValue(await opts.resolveWorkerHarness());
    } catch {
      return "unknown";
    }
  }
  return resolveHoldWorkerHarness(opts.fallbackMode);
}
