/**
 * Shared helpers for the opt-in evals (`src/worker_eval.ts`, `src/review_eval.ts`)
 * behind jumi#982: harness selection, hermetic roots, comparable records, and
 * the Pi deployment gate.
 *
 * - `--harness legacy|pi` also accepts `legacy,pi` to run both harnesses over
 *   identical inputs in one invocation. Omitted means `legacy`.
 * - Grading never changes between harnesses; auth/quota/timeout/harness crash
 *   stays `inconclusive`.
 * - Every record carries `harness`; Pi records also carry the attempt stamp
 *   fields (route, payer, pool, outcome, usage). Unknown usage stays `null`,
 *   never `0`.
 * - The fake forge reports the repository as public so the Contributor scope
 *   rule admits the Go route.
 * - A Pi run with a missing profile file, empty allowlist, or unwired route
 *   fails before the first fixture starts and writes no records.
 */

import { mkdir } from "node:fs/promises";
import { type EvalGoRequestReceipt, evalSpendFromGoReceipts } from "./eval_go_spend.ts";
import { evalCatalogModelOf, evalForgeMode, isEvalCandidateModel, tryLoopbackGoRoute } from "./eval_pi_go_route.ts";
import { validatePiStartupEnv } from "./pi_env.ts";
import { selectPiGoCandidateRoute, selectPiGoRoute } from "./pi_opencode_go.ts";
import { resolvePiDataScope } from "./pi_runtime.ts";
import {
  loadRunnersCatalog,
  type NamedRunner,
  orderedRunners,
  parseRunnersFile,
  refuseAntigravityUnlessGithub,
} from "./runners.ts";

export {
  EVAL_SPEND_UNMEASURABLE_MARKER,
  readEvalSpendFile,
  writeEvalSpendFile,
  writeEvalSpendUnmeasurable,
} from "./eval_spend_file.ts";

export type EvalHarness = "legacy" | "pi";

export function parseEvalHarness(raw: unknown): EvalHarness[] {
  if (raw === undefined || raw === null) return ["legacy"];
  const text = String(raw).trim();
  if (!text) return ["legacy"];
  const parts = text
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  const out: EvalHarness[] = [];
  for (const part of parts) {
    if (part !== "legacy" && part !== "pi") {
      throw new Error(`Invalid --harness ${String(raw)} (want legacy|pi or legacy,pi)`);
    }
    if (!out.includes(part)) out.push(part);
  }
  if (out.length === 0) return ["legacy"];
  return out;
}

/** Create every eval root before `mkdtemp` so an empty volume still works. */
export async function ensureEvalRoots(dirs: Array<string | undefined | null>): Promise<void> {
  for (const dir of dirs) {
    if (!dir) continue;
    const trimmed = dir.trim();
    if (!trimmed) continue;
    await mkdir(trimmed, { recursive: true });
  }
}

/** Image digest for comparable records, when the deploy provides one. */
export function evalImageDigest(env: Record<string, string | undefined> = process.env): string | null {
  const digest = env.JUMI_IMAGE_DIGEST?.trim() ?? "";
  return digest ? digest : null;
}

/**
 * Usage for comparable records. Unknown stays `null`, never `0`. A stated
 * zero stays zero; a missing object stays `null`.
 */
export function evalUsageOrNull(usage: unknown): unknown {
  if (usage === undefined || usage === null) return null;
  if (typeof usage !== "object") return usage;
  return usage;
}

/** Fake-forge visibility the evals report: public, so Contributor scope admits. */
export function evalPublicRepoVisibility(): { private: false; visibility: "public" } {
  return { private: false, visibility: "public" };
}

/** Assert the fake-forge repo resolves to public scope (fail closed otherwise). */
function assertEvalPublicScope(): void {
  const scope = resolvePiDataScope(evalPublicRepoVisibility() as never);
  if (scope !== "public") {
    throw new Error("eval harness refuses non-public scope for the synthetic public fixture");
  }
}

/**
 * Validate the Pi deployment before the first fixture starts. Missing file,
 * empty allowlist, or unwired route throws naming the cause; the caller must
 * run this before creating `outDir` records so a misconfigured run writes no
 * records.
 */
export function loadEvalPiDeployment(
  env: Record<string, string | undefined> = process.env,
  readFile?: (path: string) => string
): { filePath: string; catalog: Parameters<typeof selectPiGoRoute>[1]; allowlist: string[] } {
  const validated = readFile ? validatePiStartupEnv(env, readFile) : validatePiStartupEnv(env);
  return validated as unknown as {
    filePath: string;
    catalog: Parameters<typeof selectPiGoRoute>[1];
    allowlist: string[];
  };
}

/** First allowlisted Go route for scope `public`. Unnamed runs stay Spark-only: a
 * candidate first is refused before inference so zero requests are sent. Named
 * candidates run through `resolveEvalPiRouteNamed` with explicit `FORGE=github`. */
export function resolveEvalPiRoute(deployment: {
  catalog: Parameters<typeof selectPiGoRoute>[1];
  allowlist: readonly string[];
}): ReturnType<typeof selectPiGoRoute> {
  if (deployment.allowlist.length === 0) {
    throw new Error("JUMI_PI_ALLOWED_ROUTES is empty: refusing the Pi eval run before any fixture");
  }
  assertEvalPublicScope();
  // Unnamed selection stays Spark-only (jumi#1316): a candidate first sends
  // zero requests. Explicit `--pi-route <candidate>` runs through the named
  // resolver with `FORGE=github` and exact-tuple enforcement.
  rejectEvalPiCandidate(deployment, deployment.allowlist[0]!);
  try {
    return selectPiGoRoute(deployment.allowlist[0]!, deployment.catalog, deployment.allowlist, { scope: "public" });
  } catch (err) {
    return tryLoopbackGoRoute(deployment.allowlist[0]!, deployment.catalog, deployment.allowlist, err);
  }
}

/**
 * Unnamed-candidate refusal for the evals (jumi#1316): an unnamed run keeps
 * the preserved Spark profile. A first-allowlisted Flash/Ember candidate is
 * refused before inference (zero requests) until the operator names it
 * explicitly via `--pi-route` with `FORGE=github`. Named selection
 * (`resolveEvalPiRouteNamed`) lifts only that explicit case with exact-tuple
 * dispatch and allowance-only accounting.
 */
export function rejectEvalPiCandidate(
  deployment: { catalog: Parameters<typeof selectPiGoRoute>[1]; allowlist?: readonly string[] },
  name: string
): void {
  const model = evalCatalogModelOf(deployment, name);
  if (model === "deepseek-v4.1-flash" || model === "muse-ember-1.1-free") {
    throw new Error(
      `refusing unnamed Pi eval candidate ${JSON.stringify(name)} (model ${JSON.stringify(model)}): name the profile explicitly via --pi-route with FORGE=github; unnamed evals run the preserved Spark profile only`
    );
  }
}

/** Named Go route for scope `public`, with the same loopback allowance as the first-route helper.
 * An explicitly named Flash/Ember candidate runs with `FORGE=github` and
 * exact-tuple enforcement; no fallback during measurement. */
export function resolveEvalPiRouteNamed(
  name: string,
  deployment: { catalog: Parameters<typeof selectPiGoRoute>[1]; allowlist: readonly string[] },
  opts?: { forge?: string }
): ReturnType<typeof selectPiGoRoute> {
  assertEvalPublicScope();
  const trimmed = name.trim();
  if (!trimmed) throw new Error("--pi-route needs a non-empty profile name");
  if (!deployment.allowlist.includes(trimmed)) {
    throw new Error(`Unknown Pi profile ${JSON.stringify(trimmed)} (allowlist: ${deployment.allowlist.join(", ")})`);
  }
  const forge = (opts?.forge ?? evalForgeMode()).trim().toLowerCase();
  const model = evalCatalogModelOf(deployment, trimmed);
  if (isEvalCandidateModel(model)) {
    if (forge !== "github") {
      throw new Error(
        `Go candidate routes need explicit FORGE=github, got ${opts?.forge ?? process.env.FORGE ?? "(none)"}`
      );
    }
    try {
      return selectPiGoCandidateRoute(trimmed, deployment.catalog as never, deployment.allowlist, {
        scope: "public",
        forge: "github",
      }) as unknown as ReturnType<typeof selectPiGoRoute>;
    } catch (err) {
      return tryLoopbackGoRoute(trimmed, deployment.catalog, deployment.allowlist, err, "github");
    }
  }
  try {
    return selectPiGoRoute(trimmed, deployment.catalog, deployment.allowlist, { scope: "public" });
  } catch (err) {
    return tryLoopbackGoRoute(trimmed, deployment.catalog, deployment.allowlist, err, forge);
  }
}

/** Hermetic fetch hosts for a Pi eval: just the selected endpoint. */
export function piAllowedHostsForRoute(route: { endpoint: string }): string[] {
  try {
    return [new URL(route.endpoint).hostname.toLowerCase()];
  } catch {
    return [];
  }
}

// --- Hard spend budget (shared by `worker_eval` and `review_eval`) ---

/**
 * List prices for `muse-spark-1.3-contributor`, USD per 1M tokens.
 * Source: https://opencode.ai/data/meta/muse-spark-1-3-contributor (read
 * 2026-11-28): $0.10 / 1M input, $0.20 / 1M output. No cached-input rate is
 * published there for this estimate, so cached input counts at the full
 * input price. Output includes reasoning, so reasoning counts at the output
 * price.
 */
export const EVAL_SPEND_INPUT_USD_PER_M = 0.1;
export const EVAL_SPEND_OUTPUT_USD_PER_M = 0.2;

/** Where one eval record's `spendUsd` came from. */
export type EvalSpendSource = "allowance" | "list-estimate" | "unknown";

/** `inconclusiveReason` for runs never started because the budget was reached. */
export const EVAL_BUDGET_EXHAUSTED_REASON = "budget-exhausted" as const;
/** `inconclusiveReason` when no run can be priced, so the budget is unenforceable. */
export const EVAL_BUDGET_UNMEASURABLE_REASON = "budget-unmeasurable" as const;

function cleanSpendNumber(value: unknown): number | undefined {
  if (typeof value === "bigint") value = Number(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    value = Number(trimmed);
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

function cleanTokenCell(value: unknown): number | undefined {
  const num = cleanSpendNumber(value);
  if (num === undefined) return undefined;
  return Math.floor(num);
}

function allowanceFromObject(obj: Record<string, unknown>): number | undefined {
  const direct = cleanSpendNumber(obj.allowanceUsd ?? obj.allowance);
  if (direct !== undefined) return direct;
  const opencode = obj.opencode;
  if (opencode && typeof opencode === "object") {
    const nested = cleanSpendNumber((opencode as Record<string, unknown>).allowance);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

/**
 * Provider's own figure: `opencode.allowance` (Go only: dollars of the
 * monthly limit) per https://opencode.ai/docs/console/api/inference (read
 * 2026-11-28). Also accepts a top-level `allowance`/`allowanceUsd` so the
 * scripted `piInvoke` seam and future transports can carry it without
 * mimicking the full response envelope.
 */
export function evalAllowanceUsdFrom(usage: unknown, allowanceUsd?: unknown): number | undefined {
  const explicit = cleanSpendNumber(allowanceUsd);
  if (explicit !== undefined) return explicit;
  if (!usage || typeof usage !== "object") return undefined;
  if (usage instanceof Map) {
    for (const value of usage.values()) {
      if (value && typeof value === "object") {
        const found = allowanceFromObject(value as Record<string, unknown>);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  }
  const record = usage as Record<string, unknown>;
  const top = allowanceFromObject(record);
  if (top !== undefined) return top;
  for (const key of ["usage", "tokens", "opencodeUsage"]) {
    const nested = record[key];
    if (nested && typeof nested === "object" && !(nested instanceof Map)) {
      const found = allowanceFromObject(nested as Record<string, unknown>);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function firstTokenCell(obj: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const found = cleanTokenCell(obj[key]);
    if (found !== undefined) return found;
  }
  return undefined;
}

function tokenCellsFromObject(obj: Record<string, unknown>): {
  input?: number;
  cached?: number;
  output?: number;
  reasoning?: number;
} {
  const out: { input?: number; cached?: number; output?: number; reasoning?: number } = {};
  const input = firstTokenCell(obj, ["inputTokens", "input", "prompt_tokens", "input_tokens", "tokens_input"]);
  if (input !== undefined) out.input = input;
  const cached = firstTokenCell(obj, [
    "cachedInputTokens",
    "cached_input",
    "cache_read_input_tokens",
    "cache_read",
    "tokens_cache_read",
  ]);
  if (cached !== undefined) out.cached = cached;
  const output = firstTokenCell(obj, ["outputTokens", "output", "completion_tokens", "output_tokens", "tokens_output"]);
  if (output !== undefined) out.output = output;
  const reasoning = firstTokenCell(obj, ["reasoningTokens", "reasoning", "thinking_tokens", "tokens_reasoning"]);
  if (reasoning !== undefined) out.reasoning = reasoning;
  const nestedKeys = ["opencode", "tokens", "usage"] as const;
  for (const key of nestedKeys) {
    const nested = obj[key];
    if (!nested || typeof nested !== "object" || nested instanceof Map) continue;
    const rec = nested as Record<string, unknown>;
    // `opencode.tokens` uses short names (`input`, `output`, `reasoning`,
    // `cache_read`, ...); the generic lists above already cover them.
    if (out.input === undefined) {
      const v = firstTokenCell(rec, ["input", "inputTokens", "prompt_tokens", "input_tokens"]);
      if (v !== undefined) out.input = v;
    }
    if (out.cached === undefined) {
      const v = firstTokenCell(rec, ["cache_read", "cached_input", "cachedInputTokens", "cache_read_input_tokens"]);
      if (v !== undefined) out.cached = v;
    }
    if (out.output === undefined) {
      const v = firstTokenCell(rec, ["output", "outputTokens", "completion_tokens", "output_tokens"]);
      if (v !== undefined) out.output = v;
    }
    if (out.reasoning === undefined) {
      const v = firstTokenCell(rec, ["reasoning", "reasoningTokens", "thinking_tokens"]);
      if (v !== undefined) out.reasoning = v;
    }
  }
  return out;
}

/**
 * Spark list-price estimate in USD: `input / 1M * input price + output /
 * 1M * output price`, where cached input is already covered by counting
 * `input + cached` once (SDK input is exclusive) and reasoning output is
 * already covered by `output` alone (output includes reasoning, so adding
 * reasoning again would double-count). Returns `undefined` unless the usage
 * states complete input and output totals (unknown, never zero): a stated
 * zero stays measurable with spend `0`, but SDK defaults, partial counts,
 * and a free SKU cannot establish a price.
 *
 * Spark-only estimate (jumi#1316, jumi#1323): never apply Spark list prices
 * to the Flash/Ember candidates or a free SKU. Callers pass the resolved
 * route model (and SKU); candidate models or `free` return `undefined` so a
 * budgeted run stops as unmeasurable instead of guessing rates or inferring
 * free usage.
 */
export function evalListEstimateUsdFrom(usage: unknown, model?: string, sku?: string): number | undefined {
  if (typeof model === "string" && isEvalCandidateModel(model.trim())) return undefined;
  if (typeof sku === "string" && sku.trim().toLowerCase() === "free") return undefined;
  if (!usage || typeof usage !== "object") return undefined;
  let input = 0;
  let cached = 0;
  let output = 0;
  let seenInput = false;
  let seenCached = false;
  let seenOutput = false;
  const add = (cells: { input?: number; cached?: number; output?: number; reasoning?: number }) => {
    if (cells.input !== undefined) {
      seenInput = true;
      input += cells.input;
    }
    if (cells.cached !== undefined) {
      seenCached = true;
      cached += cells.cached;
    }
    if (cells.output !== undefined) {
      seenOutput = true;
      output += cells.output;
    }
    // Reasoning is already included in output: count output once, never
    // output + reasoning. Cached input is exclusive in SDK usage, so
    // input + cached counts the inclusive total once.
  };
  if (usage instanceof Map) {
    for (const value of usage.values()) {
      if (!value || typeof value !== "object") continue;
      add(tokenCellsFromObject(value as Record<string, unknown>));
    }
  } else {
    add(tokenCellsFromObject(usage as Record<string, unknown>));
  }
  // Complete totals for every request: input and output must both be
  // stated. Partial counts (input-only, output-only, cache/reasoning-only)
  // and SDK defaults with no stated totals cannot establish a price.
  // A stated zero for both stays measurable at $0.
  if (!seenInput || !seenOutput) return undefined;
  void seenCached;
  return (
    ((input + cached) / 1_000_000) * EVAL_SPEND_INPUT_USD_PER_M + (output / 1_000_000) * EVAL_SPEND_OUTPUT_USD_PER_M
  );
}

/**
 * Spend for one finished run, in priority order: the provider's own
 * `opencode.allowance` figure, else the conservative list-price estimate,
 * else unmeasurable (`spendUsd: null`). An explicit `allowanceUsd` (for
 * example from the scripted `piInvoke` seam) wins over anything in `usage`.
 *
 * Model identity rides along (jumi#1316, jumi#1323): pass the resolved route
 * model (and SKU) so Flash/Ember candidates and a free SKU never take the
 * Spark list-price path. Candidates price from the explicit provider
 * allowance only (including a reported zero verified through the SDK
 * path); without trustworthy pricing under a budget they stay unmeasurable
 * so the run stops instead of guessing. Spark prices complete provider
 * token totals only (input and output); SDK defaults, partial counts, and
 * a free SKU cannot establish a price.
 */
export function evalSpendForRun(input: {
  usage?: unknown;
  allowanceUsd?: unknown;
  model?: string;
  sku?: string;
  tokenComplete?: boolean;
  allowanceComplete?: boolean;
}): {
  spendUsd: number | null;
  spendSource: EvalSpendSource;
} {
  if (input.allowanceComplete !== false) {
    const allowance = evalAllowanceUsdFrom(input.usage, input.allowanceUsd);
    if (allowance !== undefined) return { spendUsd: allowance, spendSource: "allowance" };
  }
  if (input.tokenComplete === false) return { spendUsd: null, spendSource: "unknown" };
  const estimate = evalListEstimateUsdFrom(input.usage, input.model, input.sku);
  if (estimate !== undefined) return { spendUsd: estimate, spendSource: "list-estimate" };
  return { spendUsd: null, spendSource: "unknown" };
}

export function evalPiSpendFromReceiptsOrFallback(opts: {
  receipts: readonly EvalGoRequestReceipt[];
  fallbackUsage: unknown;
  fallbackAllowance?: unknown;
  model: string;
  sku?: string;
  tokenComplete?: boolean;
  allowanceComplete?: boolean;
}): { usage: unknown; spendUsd: number | null; spendSource: EvalSpendSource } {
  if (opts.receipts.length > 0) {
    const { spendUsd, spendSource, usage } = evalSpendFromGoReceipts(opts.receipts, {
      model: opts.model,
      ...(opts.sku ? { sku: opts.sku } : {}),
    });
    return { usage: evalUsageOrNull(usage), spendUsd, spendSource };
  }
  const { spendUsd, spendSource } = evalSpendForRun({
    usage: opts.fallbackUsage,
    allowanceUsd: opts.fallbackAllowance,
    model: opts.model,
    ...(opts.sku ? { sku: opts.sku } : {}),
    ...(opts.tokenComplete !== undefined ? { tokenComplete: opts.tokenComplete } : {}),
    ...(opts.allowanceComplete !== undefined ? { allowanceComplete: opts.allowanceComplete } : {}),
  });
  return { usage: evalUsageOrNull(opts.fallbackUsage), spendUsd, spendSource };
}

/** Parse `--budget-usd <n>`: finite and > 0, else throw (never silently drop a cap). */
export function parseEvalBudgetUsd(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const text = String(raw).trim();
  if (!text) throw new Error("Missing --budget-usd <n>");
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid --budget-usd ${String(raw)} (want a number > 0)`);
  return value;
}

/**
 * Legacy baseline for a comparison: exactly one explicitly selected runner
 * loaded from a minimal catalog that holds only that runner, with no fallback
 * to another runner. A dormant `agy` entry elsewhere in the source catalog
 * never fails the run because the refuse check runs on the minimal catalog.
 *
 * When `runnerNames` is omitted the full configured chain is returned (today's
 * records plus `harness`), so omitting `--harness` keeps today's shape.
 */
export function loadEvalLegacyRunners(
  runnerNames: string[] | undefined,
  env: Record<string, string | undefined> = process.env,
  fromEnv?: { model: string; variant?: string; fallbackModel?: string; fallbackVariant?: string }
): NamedRunner[] {
  const forge = (env.FORGE?.trim() === "github" ? "github" : "gitea") as "github" | "gitea";
  const resolvedFromEnv =
    fromEnv ??
    ({
      model: env.OPENCODE_MODEL?.trim() ? env.OPENCODE_MODEL : "openai/gpt-5.5",
      ...(env.OPENCODE_VARIANT ? { variant: env.OPENCODE_VARIANT } : {}),
      ...(env.OPENCODE_FALLBACK_MODEL ? { fallbackModel: env.OPENCODE_FALLBACK_MODEL } : {}),
      ...(env.OPENCODE_FALLBACK_VARIANT ? { fallbackVariant: env.OPENCODE_FALLBACK_VARIANT } : {}),
    } as { model: string; variant?: string; fallbackModel?: string; fallbackVariant?: string });
  const path = env.JUMI_RUNNERS_FILE?.trim() ? env.JUMI_RUNNERS_FILE.trim() : undefined;
  if (path) {
    const full = parseRunnersFile(path);
    if (!runnerNames || runnerNames.length === 0) {
      refuseAntigravityUnlessGithub(full, forge);
      return orderedRunners(full);
    }
    const byName = new Map(orderedRunners(full).map((runner) => [runner.name, runner]));
    const selected = runnerNames.map((name) => {
      const found = byName.get(name);
      if (!found) {
        throw new Error(
          `Unknown runner ${name} (chain: ${orderedRunners(full)
            .map((r) => r.name)
            .join(", ")})`
        );
      }
      return found;
    });
    const runners: Record<string, NamedRunner> = {};
    for (const runner of selected) {
      const { name, ...spec } = runner;
      runners[name] = spec as NamedRunner;
    }
    const minimal = { runners, chain: selected.map((runner) => runner.name) };
    refuseAntigravityUnlessGithub(minimal as never, forge);
    return selected;
  }
  const full = loadRunnersCatalog(undefined, resolvedFromEnv, forge);
  if (!runnerNames || runnerNames.length === 0) return orderedRunners(full);
  const byName = new Map(orderedRunners(full).map((runner) => [runner.name, runner]));
  const selected = runnerNames.map((name) => {
    const found = byName.get(name);
    if (!found) {
      throw new Error(
        `Unknown runner ${name} (chain: ${orderedRunners(full)
          .map((r) => r.name)
          .join(", ")})`
      );
    }
    return found;
  });
  const runners: Record<string, NamedRunner> = {};
  for (const runner of selected) {
    const { name, ...spec } = runner;
    runners[name] = spec as NamedRunner;
  }
  refuseAntigravityUnlessGithub({ runners, chain: selected.map((r) => r.name) } as never, forge);
  return selected;
}
