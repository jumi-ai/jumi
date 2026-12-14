/**
 * Worker Job harness selection for router-side holds.
 *
 * In split deployments the router runs `legacy` while worker Jobs run `pi`
 * (the worker Job template carries `JUMI_HARNESS_MODE=pi`). Router-side
 * admission must follow the worker selection, not the router's own mode.
 * A legacy or unknown selection, including a failed lookup, takes ordinary
 * admission; the selection is re-evaluated on every wake (no caching).
 */
import { readFile } from "node:fs/promises";

export type WorkerHarnessSelection = "pi" | "legacy" | "unknown";

export const WORKER_JOB_TEMPLATE_FILE_ENV = "CONTROL_WORKER_JOB_TEMPLATE_FILE" as const;
const WORKER_HARNESS_ENV = "JUMI_HARNESS_MODE" as const;

/** Normalize one raw harness value; anything but `pi`/`legacy` is unknown. */
export function parseWorkerHarnessValue(raw: unknown): WorkerHarnessSelection {
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (normalized === "pi") return "pi";
  if (normalized === "legacy") return "legacy";
  return "unknown";
}

/**
 * Scan a parsed Job template for `JUMI_HARNESS_MODE` env entries. Any shape
 * is accepted via a recursive walk; `pi` wins when mixed, otherwise the
 * first `legacy` wins, otherwise unknown.
 */
export function workerHarnessFromTemplateJson(template: unknown): WorkerHarnessSelection {
  let sawLegacy = false;
  const visit = (node: unknown): WorkerHarnessSelection | undefined => {
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = visit(item);
        if (found === "pi") return "pi";
        if (found === "legacy") sawLegacy = true;
      }
      return undefined;
    }
    if (!node || typeof node !== "object") return undefined;
    const record = node as Record<string, unknown>;
    if (record.name === WORKER_HARNESS_ENV && typeof record.value === "string") {
      const parsed = parseWorkerHarnessValue(record.value);
      if (parsed === "pi") return "pi";
      if (parsed === "legacy") {
        sawLegacy = true;
        return undefined;
      }
      return undefined;
    }
    for (const value of Object.values(record)) {
      const found = visit(value);
      if (found === "pi") return "pi";
    }
    return undefined;
  };
  if (visit(template) === "pi") return "pi";
  return sawLegacy ? "legacy" : "unknown";
}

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
  const env = opts?.env ?? process.env;
  const templateFile = (opts?.templateFile ?? env[WORKER_JOB_TEMPLATE_FILE_ENV] ?? "").trim();
  if (!templateFile) return "unknown";
  try {
    const raw = opts?.readFile ? await opts.readFile(templateFile) : await readFile(templateFile, "utf8");
    return workerHarnessFromTemplateJson(JSON.parse(raw) as unknown);
  } catch {
    return "unknown";
  }
}

/**
 * Selection for one hold wake: the worker template when configured,
 * otherwise the caller-supplied router fallback (single-process
 * deployments with no dispatch template keep the router's own mode).
 * Never throws; a failed lookup is `unknown`.
 */
export async function resolveHoldWorkerHarness(fallbackMode?: string | undefined): Promise<WorkerHarnessSelection> {
  const templateFile = (process.env[WORKER_JOB_TEMPLATE_FILE_ENV] ?? "").trim();
  if (!templateFile) return parseWorkerHarnessValue(fallbackMode);
  try {
    return await resolveWorkerJobHarness({ templateFile });
  } catch {
    return "unknown";
  }
}

export type WorkerHarnessResolver = () => Promise<string | undefined> | string | undefined;

/**
 * Worker Job harness for one hold wake. Explicit override wins, then an
 * injected resolver, then the GitOps-mounted worker template when the
 * deployment configures one (split deployments: router legacy, worker Pi).
 * With no template configured the single-process router mode is preserved
 * via the caller fallback. A failed lookup is unknown (ordinary admission)
 * and is re-evaluated on the next wake (no caching). Never throws.
 */
export async function workerHarnessForWake(opts: {
  workerHarnessMode?: string | undefined;
  resolveWorkerHarness?: WorkerHarnessResolver | undefined;
  fallbackMode?: string | undefined;
}): Promise<string | undefined> {
  if (opts.workerHarnessMode !== undefined) return opts.workerHarnessMode;
  if (opts.resolveWorkerHarness) {
    try {
      const resolved = await opts.resolveWorkerHarness();
      if (resolved !== undefined) return resolved;
    } catch {
      return undefined;
    }
  }
  return resolveHoldWorkerHarness(opts.fallbackMode);
}
