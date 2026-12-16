/**
 * Role-specific Job harness selection for router-side Pi gates.
 *
 * In split deployments the router runs one mode while control dispatches
 * per-role one-shot Jobs from the same mounted Job templates. The router
 * reads each role's template independently on every delivery or recovery
 * tick: the engine template selects review request gating, the worker
 * template selects conflict clean-skip, follow-up CI holds and aborted
 * follow-up recovery. No provider access is required.
 *
 * With no split templates configured the router keeps local mode (its own
 * `JUMI_HARNESS_MODE`). In split mode a missing role input (including a
 * worker-only mount that lacks the engine template), empty or ambiguous
 * result, invalid value, unreadable file or exception is `unknown` for that
 * role this wake; the router setting, the other role and historical stamps
 * never override it. Selection is re-evaluated on the next wake.
 */
import { readFile } from "node:fs/promises";

export const ENGINE_JOB_TEMPLATE_FILE_ENV = "CONTROL_ENGINE_JOB_TEMPLATE_FILE" as const;
export const WORKER_JOB_TEMPLATE_FILE_ENV = "CONTROL_WORKER_JOB_TEMPLATE_FILE" as const;
const HARNESS_MODE_ENV = "JUMI_HARNESS_MODE" as const;

export type RoleHarnessSelection = "pi" | "legacy" | "unknown";
export type RoleHarnessRole = "engine" | "worker";
export type RoleHarnessResolver = () => Promise<unknown> | unknown;

export function parseRoleHarnessValue(raw: unknown): RoleHarnessSelection {
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (normalized === "pi") return "pi";
  if (normalized === "legacy") return "legacy";
  return "unknown";
}

function roleTemplateEnv(role: RoleHarnessRole): string {
  return role === "engine" ? ENGINE_JOB_TEMPLATE_FILE_ENV : WORKER_JOB_TEMPLATE_FILE_ENV;
}

/** True when this process is configured for split dispatch (either role's template env is present). */
export function splitDispatchConfigured(env: Record<string, string | undefined> = process.env): boolean {
  const present = (name: string): boolean => Object.hasOwn(env, name) && env[name] !== undefined;
  return present(ENGINE_JOB_TEMPLATE_FILE_ENV) || present(WORKER_JOB_TEMPLATE_FILE_ENV);
}

interface TemplateHarnessScan {
  values: string[];
  invalid: boolean;
}

function scanRoleHarnessTemplate(template: unknown): TemplateHarnessScan {
  const values: string[] = [];
  let invalid = false;
  const seen = new Set<object>();
  const record = (raw: unknown): void => {
    if (typeof raw !== "string") {
      invalid = true;
      return;
    }
    const normalized = raw.trim().toLowerCase();
    if (normalized === "pi" || normalized === "legacy") values.push(normalized);
    else invalid = true;
  };
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (Object.hasOwn(obj, HARNESS_MODE_ENV)) record(obj[HARNESS_MODE_ENV]);
    if (obj.name === HARNESS_MODE_ENV) {
      if (Object.hasOwn(obj, "value")) record(obj.value);
      else invalid = true;
    }
    for (const [key, value] of Object.entries(obj)) {
      if (key === HARNESS_MODE_ENV) continue;
      if (key === "value" && obj.name === HARNESS_MODE_ENV) continue;
      visit(value);
    }
  };
  visit(template);
  return { values, invalid };
}

/**
 * Scan a parsed Job template for `JUMI_HARNESS_MODE` env entries. Missing,
 * empty, invalid, malformed or conflicting entries are `unknown`; exactly
 * one valid normalized value names the selection.
 */
export function roleHarnessFromTemplateJson(template: unknown): RoleHarnessSelection {
  const scan = scanRoleHarnessTemplate(template);
  if (scan.invalid || scan.values.length === 0) return "unknown";
  const unique = new Set(scan.values);
  if (unique.size !== 1) return "unknown";
  return unique.has("pi") ? "pi" : "legacy";
}

/** Resolve one role's harness from its mounted Job template; all failures are `unknown`. */
export async function resolveRoleHarnessFromTemplate(opts?: {
  role?: RoleHarnessRole | undefined;
  templateFile?: string | undefined;
  readFile?: ((path: string) => Promise<string>) | undefined;
  env?: Record<string, string | undefined> | undefined;
}): Promise<RoleHarnessSelection> {
  const env = opts?.env ?? process.env;
  const role = opts?.role ?? "worker";
  const templateFile = (opts?.templateFile ?? env[roleTemplateEnv(role)] ?? "").trim();
  if (!templateFile) return "unknown";
  try {
    const raw = opts?.readFile ? await opts.readFile(templateFile) : await readFile(templateFile, "utf8");
    if (typeof raw !== "string" || raw.trim() === "") return "unknown";
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return "unknown";
    }
    return roleHarnessFromTemplateJson(parsed);
  } catch {
    return "unknown";
  }
}

/**
 * Role selection for one delivery or recovery tick. Precedence: explicit
 * override, injected resolver, split template for this role, then local mode
 * when no split dispatch is configured. Never throws.
 */
export async function resolveRoleHarnessSelection(opts: {
  role: RoleHarnessRole;
  override?: unknown;
  resolver?: RoleHarnessResolver | undefined;
  fallbackMode?: unknown;
  env?: Record<string, string | undefined> | undefined;
  readFile?: ((path: string) => Promise<string>) | undefined;
}): Promise<RoleHarnessSelection> {
  if (opts.override !== undefined) return parseRoleHarnessValue(opts.override);
  const env = opts.env ?? process.env;
  if (opts.resolver) {
    try {
      return parseRoleHarnessValue(await opts.resolver());
    } catch {
      return "unknown";
    }
  }
  if (splitDispatchConfigured(env)) {
    return resolveRoleHarnessFromTemplate({
      role: opts.role,
      env,
      ...(opts.readFile ? { readFile: opts.readFile } : {}),
    });
  }
  const raw = opts.fallbackMode !== undefined ? opts.fallbackMode : env[HARNESS_MODE_ENV];
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return "legacy";
  return parseRoleHarnessValue(raw);
}
