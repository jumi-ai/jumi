/**
 * Deployment-owned Pi profile catalog env (jumi#981). Pure startup validation: no Pi SDK imports, so a legacy process never imports Pi. Both loaders call `validatePiStartupEnv` when `JUMI_HARNESS_MODE=pi`; legacy never reads the file.
 */

import { readFileSync } from "node:fs";

/** Deployment-owned Pi profile catalog file. Unset in legacy mode (never read). */
export const PI_PROFILES_FILE_ENV = "JUMI_PI_PROFILES_FILE" as const;

/** Deployment-owned Pi route allowlist (CSV of profile names). */
export const PI_ALLOWED_ROUTES_ENV = "JUMI_PI_ALLOWED_ROUTES" as const;

/**
 * Wired transports and their exact shapes. Source of truth for the
 * values is `src/pi_opencode_go.ts` (`PI_GO_PROVIDER_ID`, `PI_GO_MODEL_ID`,
 * `PI_GO_SKU`, plus the Flash/Ember candidate tuples); they are repeated
 * here so legacy startup validation stays free of Pi imports.
 */
const WIRED_GO_PROVIDER = "opencode-go";
const WIRED_GO_MODEL = "muse-spark-1.3-contributor";
const WIRED_GO_SKU = "contributor";
const WIRED_GO_FLASH_MODEL = "deepseek-v4.1-flash";
const WIRED_GO_FLASH_SKU = "standard";
const WIRED_GO_FLASH_POOL = "go-pool";
const WIRED_GO_EMBER_MODEL = "muse-ember-1.1-free";
const WIRED_GO_EMBER_SKU = "free";
const WIRED_GO_EMBER_POOL = "go-ember-free";
const WIRED_GO_PAID_EMBER_MODEL = "muse-ember-1.1";
const WIRED_GO_PAID_EMBER_SKU = "standard";
const WIRED_GO_PAID_EMBER_POOL = "go-pool";
const WIRED_GO_PAYER = "go-subscription";
const WIRED_GO_CREDENTIAL_REF = "env:OPENCODE_API_KEY";
const WIRED_GO_EFFORT = "max";
const WIRED_GO_INFERENCE_ENDPOINT = "https://opencode.ai/inference/go";
const WIRED_GROK_PROVIDER = "xai";
const WIRED_GROK_MODEL = "grok-4.7";
const WIRED_GROK_EFFORT = "high";
const WIRED_GROK_PAYER = "supergrok-subscription";
const WIRED_GROK_POOL = "supergrok-pool";
const WIRED_GROK_ENDPOINT = "https://api.x.ai/v1";
const WIRED_SOL_PROVIDER = "openai";
const WIRED_SOL_MODEL = "gpt-6.2-sol";
const WIRED_SOL_EFFORT = "high";
const WIRED_SOL_PAYER = "chatgpt-plan";
const WIRED_SOL_POOL = "chatgpt-plan-pool";
const WIRED_SOL_ENDPOINT = "https://api.openai.com/v1";
const WIRED_CLAUDE_PROVIDER = "claude-code";
const WIRED_CLAUDE_MODELS: readonly string[] = ["claude-opus-5-5", "claude-opus-5-6"];
const WIRED_CLAUDE_EFFORT = "high";
const WIRED_CLAUDE_PAYER = "claude-subscription";
const WIRED_CLAUDE_POOL = "claude-subscription-pool";
const WIRED_CLAUDE_ENDPOINT = "process://claude-code";
/** Payers whose plan funding may serve private repositories when the profile opts in (jumi#1140). */
export const PI_PRIVATE_ELIGIBLE_PAYERS: readonly string[] = ["chatgpt-plan", "claude-subscription"] as const;

export interface PiStartupProfile {
  provider: string;
  model: string;
  effort?: string;
  endpoint: string;
  fundingPool: string;
  payer: string;
  credentialRef: string;
  scopes: string[];
  sku?: string;
}

export type PiStartupCatalog = Record<string, PiStartupProfile>;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Parse and shape-check one catalog file. Throws naming `source` (the env key
 * plus the file path) on unreadable, non-JSON, or misshapen content. Never
 * throws the file contents.
 */
export function parsePiProfilesText(text: string, source: string): PiStartupCatalog {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`${source} is not valid JSON: ${reason.slice(0, 160)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${source} must hold a JSON object of named profiles`);
  }
  const catalog: PiStartupCatalog = {};
  for (const [name, def] of Object.entries(parsed as Record<string, unknown>)) {
    const record = def as Record<string, unknown>;
    const scopes = Array.isArray(record?.scopes) ? record.scopes : [];
    const sku = record?.sku;
    const effort = record?.effort;
    if (
      !record ||
      typeof record !== "object" ||
      !isNonEmptyString(record.provider) ||
      !isNonEmptyString(record.model) ||
      !isNonEmptyString(record.endpoint) ||
      !isNonEmptyString(record.fundingPool) ||
      !isNonEmptyString(record.payer) ||
      !isNonEmptyString(record.credentialRef) ||
      scopes.length === 0 ||
      !scopes.every(isNonEmptyString)
    ) {
      throw new Error(
        `${source} profile ${JSON.stringify(name)} must name provider, model, endpoint, ` +
          `fundingPool, payer, credentialRef, and a non-empty scopes list`
      );
    }
    const trimmedScopes = (scopes as string[]).map((scope) => scope.trim());
    for (const scope of trimmedScopes) {
      if (scope !== "public" && scope !== "private") {
        throw new Error(
          `${source} profile ${JSON.stringify(name)} has unknown scope ${JSON.stringify(scope)}: ` +
            `expected "public" or "private"`
        );
      }
    }
    catalog[name] = {
      provider: (record.provider as string).trim(),
      model: (record.model as string).trim(),
      ...(typeof effort === "string" && effort.trim() ? { effort: effort.trim() } : {}),
      endpoint: (record.endpoint as string).trim(),
      fundingPool: (record.fundingPool as string).trim(),
      payer: (record.payer as string).trim(),
      credentialRef: (record.credentialRef as string).trim(),
      scopes: (scopes as string[]).map((scope) => scope.trim()),
      ...(isNonEmptyString(sku) ? { sku: sku.trim() } : {}),
    };
  }
  return catalog;
}

/** Parse the deployment allowlist (CSV). Unset or blank means no Pi route. */
export function parsePiAllowedRoutesEnv(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const parts = Array.isArray(raw) ? raw : String(raw).split(",");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    if (typeof part !== "string") continue;
    const name = part.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

export interface PiStartupDeployment {
  filePath: string;
  catalog: PiStartupCatalog;
  allowlist: string[];
}

/**
 * True for plan-funded payers that may opt into the private scope
 * (jumi#1140): the Sol `chatgpt-plan` route and the Claude
 * `claude-subscription` route. Contributor SKUs and the Grok SuperGrok
 * route stay public-only.
 */
export function isPiPrivateEligiblePayer(payer: string): boolean {
  const normalized = payer.trim();
  return (PI_PRIVATE_ELIGIBLE_PAYERS as readonly string[]).includes(normalized);
}

function isPublicOnlyScopes(scopes: readonly string[]): boolean {
  return scopes.length === 1 && scopes[0] === "public";
}
function isGoCandidateTuple(profile: PiStartupProfile, model: string, sku: string, pool: string): boolean {
  return (
    profile.provider === WIRED_GO_PROVIDER &&
    profile.model === model &&
    (profile.effort ?? "").trim().toLowerCase() === WIRED_GO_EFFORT &&
    (profile.sku ?? "").trim().toLowerCase() === sku &&
    profile.payer === WIRED_GO_PAYER &&
    profile.fundingPool === pool &&
    profile.credentialRef === WIRED_GO_CREDENTIAL_REF &&
    profile.endpoint.replace(/\/+$/, "") === WIRED_GO_INFERENCE_ENDPOINT.replace(/\/+$/, "") &&
    isPublicOnlyScopes(profile.scopes)
  );
}

function isPublicAndPrivateScopes(scopes: readonly string[]): boolean {
  return scopes.length === 2 && scopes.includes("public") && scopes.includes("private");
}

/**
 * Fail process start in pi mode naming the cause: unset profiles file,
 * unreadable or misshapen catalog, empty allowlist, unknown profile, an
 * unknown scope value, private scope on a Contributor SKU or on the Grok
 * SuperGrok route, or an allowlisted route whose transport is not wired yet
 * (only the OpenCode Go, Grok SuperGrok, Sol plan, and Claude subscription routes are wired;
 * other shapes fail here, never skipped). A Sol plan or Claude subscription profile may declare
 * `scopes` `public` (default) or `public` plus `private` (opt-in); every
 * other wired route stays public-only.
 */
export function validatePiStartupEnv(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8")
): PiStartupDeployment {
  const filePath = env[PI_PROFILES_FILE_ENV]?.trim();
  if (!filePath) {
    throw new Error(
      `${PI_PROFILES_FILE_ENV} is not set: JUMI_HARNESS_MODE=pi needs a deployment-owned ` +
        `Pi profile catalog file naming that key`
    );
  }
  const source = `${PI_PROFILES_FILE_ENV} (${filePath})`;
  let text: string;
  try {
    text = readFile(filePath);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`${source} is unreadable: ${reason.slice(0, 160)}`);
  }
  const catalog = parsePiProfilesText(text, source);
  const allowlist = parsePiAllowedRoutesEnv(env[PI_ALLOWED_ROUTES_ENV]);
  if (allowlist.length === 0) {
    throw new Error(`${PI_ALLOWED_ROUTES_ENV} is empty: JUMI_HARNESS_MODE=pi needs at least one allowlisted Pi route`);
  }
  for (const name of allowlist) {
    const profile = catalog[name];
    if (!profile) {
      throw new Error(`${source} has no profile ${JSON.stringify(name)} named by ${PI_ALLOWED_ROUTES_ENV}`);
    }
    for (const scope of profile.scopes) {
      if (scope !== "public" && scope !== "private") {
        throw new Error(
          `${source} profile ${JSON.stringify(name)} has unknown scope ${JSON.stringify(scope)}: ` +
            `expected "public" or "private"`
        );
      }
    }
    if ((profile.sku ?? "").trim().toLowerCase() === WIRED_GO_SKU && profile.scopes.includes("private")) {
      throw new Error(
        `${source} profile ${JSON.stringify(name)} declares private scope on a Contributor SKU: ` +
          `Contributor routes serve public scope only`
      );
    }
    if (profile.payer === WIRED_GROK_PAYER && profile.scopes.includes("private")) {
      throw new Error(
        `${source} profile ${JSON.stringify(name)} declares private scope on the Grok SuperGrok route: ` +
          `that route serves public scope only`
      );
    }
    if (
      profile.provider === WIRED_GO_PROVIDER &&
      (profile.model === WIRED_GO_FLASH_MODEL ||
        profile.model === WIRED_GO_EMBER_MODEL ||
        profile.model === WIRED_GO_PAID_EMBER_MODEL ||
        (profile.sku ?? "").trim().toLowerCase() === WIRED_GO_FLASH_SKU.toLowerCase() ||
        (profile.sku ?? "").trim().toLowerCase() === WIRED_GO_EMBER_SKU.toLowerCase()) &&
      profile.scopes.includes("private")
    ) {
      throw new Error(
        `${source} profile ${JSON.stringify(name)} declares private scope on a Go candidate route: ` +
          `Go Flash and Ember routes serve public scope only`
      );
    }
    const isGo =
      profile.provider === WIRED_GO_PROVIDER &&
      profile.model === WIRED_GO_MODEL &&
      (profile.sku ?? "").trim().toLowerCase() === WIRED_GO_SKU;
    const isGoFlash = isGoCandidateTuple(profile, WIRED_GO_FLASH_MODEL, WIRED_GO_FLASH_SKU, WIRED_GO_FLASH_POOL);
    const isGoEmber = isGoCandidateTuple(profile, WIRED_GO_EMBER_MODEL, WIRED_GO_EMBER_SKU, WIRED_GO_EMBER_POOL);
    const isGoPaidEmber = isGoCandidateTuple(
      profile,
      WIRED_GO_PAID_EMBER_MODEL,
      WIRED_GO_PAID_EMBER_SKU,
      WIRED_GO_PAID_EMBER_POOL
    );
    const isGrok =
      profile.provider === WIRED_GROK_PROVIDER &&
      profile.model === WIRED_GROK_MODEL &&
      (profile.effort ?? "").trim().toLowerCase() === WIRED_GROK_EFFORT &&
      profile.payer === WIRED_GROK_PAYER &&
      profile.fundingPool === WIRED_GROK_POOL &&
      profile.endpoint.replace(/\/+$/, "") === WIRED_GROK_ENDPOINT.replace(/\/+$/, "") &&
      isPublicOnlyScopes(profile.scopes);
    const isSol =
      profile.provider === WIRED_SOL_PROVIDER &&
      profile.model === WIRED_SOL_MODEL &&
      (profile.effort ?? "").trim().toLowerCase() === WIRED_SOL_EFFORT &&
      profile.payer === WIRED_SOL_PAYER &&
      profile.fundingPool === WIRED_SOL_POOL &&
      profile.endpoint.replace(/\/+$/, "") === WIRED_SOL_ENDPOINT.replace(/\/+$/, "") &&
      (isPublicOnlyScopes(profile.scopes) ||
        (isPublicAndPrivateScopes(profile.scopes) && isPiPrivateEligiblePayer(profile.payer)));
    const isClaude =
      profile.provider === WIRED_CLAUDE_PROVIDER &&
      WIRED_CLAUDE_MODELS.includes(profile.model) &&
      (profile.effort ?? "").trim().toLowerCase() === WIRED_CLAUDE_EFFORT &&
      profile.payer === WIRED_CLAUDE_PAYER &&
      profile.fundingPool === WIRED_CLAUDE_POOL &&
      profile.endpoint.replace(/\/+$/, "") === WIRED_CLAUDE_ENDPOINT.replace(/\/+$/, "") &&
      (isPublicOnlyScopes(profile.scopes) ||
        (isPublicAndPrivateScopes(profile.scopes) && isPiPrivateEligiblePayer(profile.payer)));
    if (!isGo && !isGoFlash && !isGoEmber && !isGoPaidEmber && !isGrok && !isSol && !isClaude) {
      // A Go-shaped profile that is not exactly Spark, Flash, free Ember, or
      // paid Ember is rejected here (not admitted as Spark): this documents
      // the required pool relationship and rejects inconsistent new
      // configurations. Flash aliases and paid Ember must use `go-pool`;
      // free Ember aliases must use `go-ember-free`. Any other pool, SKU,
      // effort, payer, credential, endpoint, or scope fails as "route not wired".
      throw new Error(
        `route not wired: ${JSON.stringify(name)} (provider ${JSON.stringify(profile.provider)}, ` +
          `model ${JSON.stringify(profile.model)}): only the OpenCode Go (Spark, Flash at max on go-pool, free Ember at max on go-ember-free, paid Ember at max on go-pool), Grok SuperGrok, Sol plan, and Claude subscription routes are wired in pi mode`
      );
    }
    // Go candidates are public GitHub-only: require explicit FORGE=github.
    // Gitea or a missing forge refuses before any fetch without changing Spark.
    if ((isGoFlash || isGoEmber || isGoPaidEmber) && (env["FORGE"] ?? "").trim() !== "github") {
      throw new Error(
        `route not wired: ${JSON.stringify(name)} needs explicit FORGE=github for the Go Flash/Ember candidate (got ${JSON.stringify(env["FORGE"] ?? "(none)")})`
      );
    }
    if (isClaude && (env["JUMI_ALLOW_UNSANDBOXED_REVIEWS"] ?? "").trim() === "1") {
      throw new Error(
        `refusing Claude subscription route ${JSON.stringify(name)} with JUMI_ALLOW_UNSANDBOXED_REVIEWS=1: ` +
          `the token's isolation from model tools depends on the Landlock shell domain`
      );
    }
  }
  return { filePath, catalog, allowlist };
}
