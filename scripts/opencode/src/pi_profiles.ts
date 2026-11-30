/**
 * Pi model profile resolution without changing payer or privacy policy.
 *
 * A named Pi profile resolves to an exact provider, model, effort (Pi
 * thinking level), funding pool, credential reference, and model-family
 * identity. One deployment-owned route allowlist is authoritative: all
 * production routes default off. Having a profile, a key, an installed
 * adapter, or a discovered model never enables a route.
 *
 * Checks run at selection time (`selectPiRoute`) and at handoff time
 * (`checkPiHandoff`). A repository may narrow permissions, never add models
 * or accounts (`narrowPiRoutesWithRepo` is an intersection). Callers pass an
 * explicit allowlist; an allowlist inside an isolated fixture never opts
 * production in because production reads only the deployment env
 * (`JUMI_PI_ALLOWED_ROUTES`, default empty) and this module keeps no global.
 *
 * Upstream grounding:
 * - Pi providers/models/auth: https://docs.pi.dev/latest/models,
 *   https://docs.pi.dev/latest/providers
 * - Pi 429/401/403/quota/529/5xx rotation classes:
 *   https://pi.dev/packages/@jeryjs/pi-keyrouter
 * - OpenCode Zen pay-as-you-go (`opencode`, workspace balance) vs Go
 *   subscription (`opencode-go`, shared pool), Go usage endpoint
 *   `GET https://opencode.ai/zen/go/v1/usage`, Contributor training terms,
 *   Google retention: https://opencode.ai/docs/console/go,
 *   https://opencode.ai/docs/console/models, https://getaight.ai/blog/opencode-zen/
 * - Zen endpoint topology `https://opencode.ai/zen/v1/*`:
 *   https://github.com/rabden/pi-opencode-zen/blob/main/docs/zen-gate-notes.md
 *
 * Legacy catalogs and behavior are unchanged: this module is not imported by
 * the legacy dispatch (`engine_dispatch.ts`, `runners.ts`, `config.ts`), and
 * Pi selection never creates an `independentReview` policy.
 */

import { chooseRandomStartIndex } from "./runners.ts";

/** Deployment-owned allowlist env: CSV of allowed Pi route (profile) names. Default off. */
export const PI_ALLOWED_ROUTES_ENV = "JUMI_PI_ALLOWED_ROUTES" as const;

/** Data sensitivity of one request. Contributor SKUs train on data, so private is refused. */
export type PiDataScope = "public" | "private";

/** One configured Pi profile. The credential reference is opaque (never a value). */
export interface PiProfileDefinition {
  provider: string;
  model: string;
  effort?: string;
  /** Provider base URL. Must be a known endpoint; unknown endpoints fail closed. */
  endpoint: string;
  /** Shared funding pool (aliases share one pool). Opaque name, never a secret. */
  fundingPool: string;
  /** Who is billed (for example `workspace-balance` vs `go-subscription`). Opaque name. */
  payer: string;
  /** Opaque credential reference (for example `env:EXAMPLE_ZEN_KEY`). Never a value. */
  credentialRef: string;
  /** Data scopes this route may serve. Contributor routes list only `public`. */
  scopes: PiDataScope[];
  /** Billing SKU (for example `contributor` for training-discounted models). */
  sku?: string;
}

export type PiProfileCatalog = Record<string, PiProfileDefinition>;

/** A resolved Pi route: exact selection plus family identity. */
export interface PiResolvedRoute {
  name: string;
  provider: string;
  model: string;
  effort?: string;
  endpoint: string;
  fundingPool: string;
  payer: string;
  credentialRef: string;
  scopes: PiDataScope[];
  sku?: string;
  /** Model-family identity: provider (lowercased) + model. Ignores effort and billing. */
  family: string;
}

export type PiSelectionMode = "ordered" | "random-start";

/** Known Pi/OpenCode endpoints. Anything else fails closed at resolve time. */
export const KNOWN_PI_ENDPOINTS: readonly string[] = [
  "https://opencode.ai/zen/v1",
  "https://opencode.ai/zen/go/v1",
  // Documented Go API base (matches PI_GO_BASE_URL in pi_opencode_go.ts).
  "https://opencode.ai/inference/go",
  "https://opencode.ai/inference/v1",
  // Official xAI API base (Pi built-in `xai` provider model details). The
  // direct SuperGrok subscription route addresses this base with an OAuth
  // subscription bearer, never an API key; listing it here does not enable
  // any route (the deployment allowlist still defaults off).
  "https://api.x.ai/v1",
  "process://claude-code",
  // Public Responses API for the OSS Sign in with ChatGPT plan route
  // (src/pi_chatgpt.ts). The deployment allowlist still gates selection.
  "https://api.openai.com/v1",
];

const GOOGLE_PI_PROVIDERS = new Set(["google", "google-vertex", "google-vertex-ai", "google-generative-ai"]);

export class PiRouteNotFoundError extends Error {
  constructor(name: string) {
    super(`Unknown Pi profile: ${name}`);
    this.name = "PiRouteNotFoundError";
  }
}

export class PiRouteDeniedError extends Error {
  constructor(name: string, reason: string) {
    super(`Pi route denied for ${name}: ${reason}`);
    this.name = "PiRouteDeniedError";
  }
}

export class PiRouteNotAllowedError extends Error {
  constructor(name: string) {
    super(
      `Pi route not allowed: ${name} is configured but not in the deployment allowlist (${PI_ALLOWED_ROUTES_ENV}); refusing without substitution or paid fallback`
    );
    this.name = "PiRouteNotAllowedError";
  }
}

export class PiRouteScopeRefusedError extends Error {
  constructor(name: string, scope: PiDataScope) {
    super(`Pi route refused for ${name}: ${scope} scope is not permitted for this SKU`);
    this.name = "PiRouteScopeRefusedError";
  }
}

/** Parse a deployment allowlist value (CSV string or string array). Default off: unset is `[]`. */
export function parsePiAllowedRoutes(raw: unknown): string[] {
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

/** Read the deployment allowlist from env. Unset or blank is `[]` (all routes off). */
export function piAllowedRoutesFromEnv(env: Record<string, string | undefined> = process.env): string[] {
  return parsePiAllowedRoutes(env[PI_ALLOWED_ROUTES_ENV]);
}

/** True for Google models, including a Google model served through another payer (Go). */
export function isGooglePiModel(provider: string, model: string): boolean {
  const normalizedProvider = provider.trim().toLowerCase();
  if (GOOGLE_PI_PROVIDERS.has(normalizedProvider)) return true;
  const normalizedModel = model.trim().toLowerCase();
  return normalizedModel.includes("gemini") || normalizedModel.includes("gemma") || normalizedModel.includes("google");
}

/** True for training-discounted SKUs (for example Muse Spark Contributor). */
export function isContributorSku(sku: string | undefined): boolean {
  return (sku ?? "").trim().toLowerCase() === "contributor";
}

/** Model-family identity. Ignores effort/thinking level, payer, pool, and credential. */
export function piFamilyOf(provider: string, model: string): string {
  return `${provider.trim().toLowerCase()}|${model.trim()}`;
}

function normalizeEndpoint(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, "");
}

function isKnownPiEndpoint(endpoint: string): boolean {
  const normalized = normalizeEndpoint(endpoint);
  return KNOWN_PI_ENDPOINTS.some((known) => normalizeEndpoint(known) === normalized);
}

/**
 * Resolve a named profile to its exact route. Fails closed on unknown
 * profiles, unknown endpoints, and Google models (including via Go). Having
 * the profile does not allow it; callers must still check the allowlist.
 */
export function resolvePiProfile(name: string, catalog: PiProfileCatalog): PiResolvedRoute {
  const trimmed = name.trim();
  if (!trimmed) throw new PiRouteNotFoundError(name);
  const def = catalog[trimmed];
  if (!def) throw new PiRouteNotFoundError(name);
  const provider = def.provider.trim();
  const model = def.model.trim();
  if (!provider || !model) throw new PiRouteDeniedError(trimmed, "profile must name a provider and model");
  if (!def.endpoint.trim() || !isKnownPiEndpoint(def.endpoint)) {
    throw new PiRouteDeniedError(trimmed, `unknown endpoint ${def.endpoint.trim() || "(empty)"}`);
  }
  if (isGooglePiModel(provider, model)) {
    throw new PiRouteDeniedError(trimmed, `Google models are denied (provider ${provider}, model ${model})`);
  }
  if (!def.fundingPool.trim() || !def.payer.trim() || !def.credentialRef.trim()) {
    throw new PiRouteDeniedError(trimmed, "profile must name a funding pool, payer, and credential reference");
  }
  if (def.scopes.length === 0) throw new PiRouteDeniedError(trimmed, "profile must allow at least one scope");
  const effort = def.effort?.trim() ? def.effort.trim() : undefined;
  const sku = def.sku?.trim() ? def.sku.trim() : undefined;
  return {
    name: trimmed,
    provider,
    model,
    ...(effort ? { effort } : {}),
    endpoint: def.endpoint.trim(),
    fundingPool: def.fundingPool.trim(),
    payer: def.payer.trim(),
    credentialRef: def.credentialRef.trim(),
    scopes: [...def.scopes],
    ...(sku ? { sku } : {}),
    family: piFamilyOf(provider, model),
  };
}

/** Exact allowlist match. Case-sensitive; all production routes default off. */
export function isPiRouteAllowed(name: string, allowlist: readonly string[]): boolean {
  return allowlist.includes(name.trim());
}

/**
 * Repository narrowing: the effective allowlist is the intersection. A repo
 * list may narrow permissions, never add models or accounts; `undefined`
 * keeps the deployment list.
 */
export function narrowPiRoutesWithRepo(
  deploymentAllowlist: readonly string[],
  repoAllowed: readonly string[] | undefined
): string[] {
  if (repoAllowed === undefined) return [...deploymentAllowlist];
  const deployed = new Set(deploymentAllowlist.map((name) => name.trim()).filter(Boolean));
  return repoAllowed.map((name) => name.trim()).filter((name) => name && deployed.has(name));
}

function throwIfScopeRefused(route: PiResolvedRoute, scope: PiDataScope | undefined): void {
  if (scope === undefined) return;
  if (route.scopes.includes(scope)) {
    if (scope === "private" && isContributorSku(route.sku)) {
      throw new PiRouteScopeRefusedError(route.name, scope);
    }
    return;
  }
  throw new PiRouteScopeRefusedError(route.name, scope);
}

/**
 * Selection check: resolve, deny unknown endpoints/Google models, require an
 * explicit allowlist entry, then enforce the data scope. Fails without
 * substitution or paid fallback: the caller must not pick another route.
 */
export function selectPiRoute(
  name: string,
  catalog: PiProfileCatalog,
  allowlist: readonly string[],
  opts: { scope?: PiDataScope } = {}
): PiResolvedRoute {
  const route = resolvePiProfile(name, catalog);
  if (!isPiRouteAllowed(route.name, allowlist)) throw new PiRouteNotAllowedError(route.name);
  throwIfScopeRefused(route, opts.scope);
  return route;
}

/**
 * Handoff check: re-resolve and re-check the effective (repo-narrowed)
 * allowlist plus scope when a route crosses a stage boundary. Same fail-
 * closed shape as selection; never widens.
 */
export function checkPiHandoff(
  name: string,
  catalog: PiProfileCatalog,
  deploymentAllowlist: readonly string[],
  opts: { repoAllowed?: readonly string[]; scope?: PiDataScope } = {}
): PiResolvedRoute {
  const effective = narrowPiRoutesWithRepo(deploymentAllowlist, opts.repoAllowed);
  return selectPiRoute(name, catalog, effective, { scope: opts.scope });
}

// --- Adapter result contract ---

/** Per-run token usage. Absent (`undefined`) means missing, never zero. */
export interface PiUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export type PiAdapterKind = "ok" | "auth-expired" | "quota" | "cancelled" | "provider-failure" | "denied";

export interface PiAdapterResult {
  kind: PiAdapterKind;
  /** Absent means the provider reported no usage (missing), never zero. */
  usage?: PiUsage;
  /** Stated allowance spend in USD, when the provider reported one (missing is unknown, never zero). */
  allowanceUsd?: number;
  /** True only for auth-expiry results. */
  authExpired?: boolean;
  /** Quota class plus the reset the provider actually stated (never guessed). */
  quota?: { resetting: boolean; resetAtMs?: number; retryAfterMs?: number };
  message?: string;
  /** Whether the caller may retry (quota with reset, transient 5xx/529). */
  retryable?: boolean;
  /** Minimum delay before the next attempt from a stated `Retry-After` (capped at 60s). */
  retryAfterMs?: number;
  /** Final model-response HTTP status that ended the turn, when the provider stated one. */
  providerStatus?: number;
}

/** True only when the adapter reported usage. Missing (`undefined`) is not zero. */
export function hasPiUsage(result: PiAdapterResult): boolean {
  return result.usage !== undefined;
}

/**
 * In-request provider retry shared by every Pi settings object (review,
 * worker, codemode loader). A 429/408/409/5xx is retried inside the
 * provider request, honouring `Retry-After`/`retry-after-ms` up to
 * `maxRetryDelayMs`; a 429'd request had no side effects. Session-level
 * (agent-loop) retry stays off: `retry.enabled` remains `false`.
 */
export const PI_PROVIDER_RETRY = { maxRetries: 2, maxRetryDelayMs: 60_000 } as const;

/** Cap for a provider-stated `Retry-After` carried as the next-attempt floor. */
export const PI_PROVIDER_RETRY_AFTER_MAX_MS = 60_000;

const PI_AUTH_RE =
  /invalid_grant|oauth.+expired|expired.+oauth|refresh_token_invalidated|token_invalidated|ProviderAuthError|failed to retrieve token|error getting token source|not logged in|login expired|please run \/login|401\s*Unauthorized|API Error:\s*401/i;

/**
 * Real usage-limit markers only. Bare HTTP numbers (`429`) and generic
 * throttle wording (`Rate limit exceeded`, `too many requests`,
 * `account_rate_limit`) are transient, never quota: the status comes from
 * the captured model response, never from matching Jumi's reason text.
 */
const PI_QUOTA_RE =
  /FreeUsageLimitError|GoUsageLimitError|Free usage exceeded|Free limit reached|Go limit reached|free_tier_limit|quota exceeded|insufficient_quota|insufficient balance|Insufficient account funds/i;

/** Pi's provider-retry overflow error: the server asked for Ns (reset = now + Ns). */
const PI_QUOTA_DELAY_RE = /Server requested (\d+)s retry delay \(max: (\d+)s\)/i;

/**
 * Only a stated retry delay at quota scale (at or above the quota-wait floor
 * in `quota.ts`, where smaller values would be clamped up to a 1h role hold)
 * may become a quota hold. Anything smaller is a per-request rate limit for
 * the infra ladder with Ns as the floor, never a role hold.
 */
const PI_QUOTA_DELAY_QUOTA_MIN_MS = 60 * 60 * 1000;

/** Go subscription entitlement: denied (fix: subscribe), never quota. */
const PI_DENIED_RE = /entitlementerror|go subscription required|subscription required/i;

const PI_CANCEL_RE = /AbortError|cancelled|The operation was aborted/i;

/** Transient transport/server wording. Bare numbers stay out: status classifies, not text. */
const PI_TRANSIENT_RE =
  /overloaded|fetch failed|Connection error|timeout|timed out|Service unavailable|temporarily unavailable|server error|internal error|connection reset|socket hang up|ECONNRESET|ETIMEDOUT|EAI_AGAIN|upstream/i;

/**
 * Classify one adapter failure into the result contract. Auth expiry stays
 * distinct from quota/reset; cancellation stays distinct from provider
 * failures. Pure string match over the provider text the caller passes in,
 * same discipline as `auth.ts`/`quota.ts`.
 */
export function classifyPiAdapterError(message: string | null | undefined): PiAdapterKind {
  const text = message ?? "";
  if (!text) return "provider-failure";
  if (PI_CANCEL_RE.test(text)) return "cancelled";
  if (PI_AUTH_RE.test(text)) return "auth-expired";
  if (PI_QUOTA_RE.test(text)) return "quota";
  return "provider-failure";
}

export function piAdapterDenied(message: string): PiAdapterResult {
  return { kind: "denied", message, retryable: false };
}

export function piAdapterAuthExpired(message: string): PiAdapterResult {
  return { kind: "auth-expired", message, authExpired: true, retryable: false };
}

export function piAdapterQuota(
  message: string,
  opts: { resetting: boolean; resetAtMs?: number; retryAfterMs?: number } = { resetting: false }
): PiAdapterResult {
  return {
    kind: "quota",
    message,
    quota: { ...opts },
    retryable: true,
  };
}

export function piAdapterCancelled(message: string): PiAdapterResult {
  return { kind: "cancelled", message, retryable: false };
}

export function piAdapterProviderFailure(
  message: string,
  retryable?: boolean,
  extra?: { retryAfterMs?: number; providerStatus?: number }
): PiAdapterResult {
  return {
    kind: "provider-failure",
    message,
    retryable: retryable ?? PI_TRANSIENT_RE.test(message),
    ...(extra?.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {}),
    ...(extra?.providerStatus !== undefined ? { providerStatus: extra.providerStatus } : {}),
  };
}

/**
 * Provider outcome carried from one finished Pi session. `stopReason` and
 * `errorMessage` come from the last assistant message; `status`/`headers`
 * are the final model response captured via pi's `onResponse` /
 * `after_provider_response` hook (model calls only). Only the response
 * that ended the turn is recorded: `onErrorResponse` fires per retried
 * attempt, so each delivery overwrites the last and intermediates never
 * accumulate. Never Jumi's own reason strings.
 */
export interface PiProviderOutcome {
  stopReason?: string;
  errorMessage?: string;
  /** Final model-response HTTP status, when the provider stated one. */
  status?: number;
  /** Final model-response headers (lowercased names), when stated. */
  headers?: Record<string, string>;
  /** True when Jumi's own cancel/timeout aborted the turn (never a provider error). */
  abortedByCaller?: boolean;
  /** Aggregated token usage stated across the session branch (absent is unknown, never zero). */
  usage?: PiUsage;
  /** Aggregated allowance spend in USD stated across the session branch (absent is unknown). */
  allowanceUsd?: number;
}

/** Normalize response headers to a lowercase-name record. */
export function normalizePiResponseHeaders(
  headers: Record<string, string> | Headers | undefined
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  if (typeof (headers as Headers).forEach === "function") {
    (headers as Headers).forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
  } else {
    for (const [key, value] of Object.entries(headers as Record<string, string>)) {
      if (typeof value === "string") out[key.toLowerCase()] = value;
    }
  }
  return out;
}

/**
 * Stated `Retry-After` delay in ms, capped at 60s. Reads `retry-after-ms`
 * (milliseconds) then `Retry-After` (seconds or an HTTP date). Returns
 * `undefined` when the provider stated nothing usable.
 */
export function parsePiProviderRetryAfterMs(
  headers: Record<string, string> | undefined,
  nowMs = Date.now()
): number | undefined {
  if (!headers) return undefined;
  const afterMs = headers["retry-after-ms"];
  if (afterMs !== undefined) {
    const value = Number.parseFloat(afterMs);
    if (Number.isFinite(value) && value >= 0) return Math.min(value, PI_PROVIDER_RETRY_AFTER_MAX_MS);
  }
  const after = headers["retry-after"];
  if (after !== undefined) {
    const seconds = Number.parseFloat(after);
    if (!Number.isNaN(seconds) && Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, PI_PROVIDER_RETRY_AFTER_MAX_MS);
    }
    const at = Date.parse(after);
    if (Number.isFinite(at)) return Math.min(Math.max(0, at - nowMs), PI_PROVIDER_RETRY_AFTER_MAX_MS);
  }
  return undefined;
}

function piQuotaDelaySeconds(text: string): number | undefined {
  const match = PI_QUOTA_DELAY_RE.exec(text);
  if (!match) return undefined;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return seconds;
}

/** Whether this HTTP status is retried in-request / on the infra ladder. */
export function isPiRetryableProviderStatus(status: number | undefined): boolean {
  if (status === undefined) return false;
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

/**
 * Numeric telemetry helpers for Pi session branches. Only finite,
 * non-negative numbers are measured; missing, negative, or non-finite
 * cells stay unknown (absent), never zero. No logging, no bodies, no
 * prompts, no credentials: numbers only.
 */
function cleanPiTelemetryCount(value: unknown): number | undefined {
  let num: number;
  if (typeof value === "bigint") num = Number(value);
  else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    num = Number(trimmed);
  } else if (typeof value === "number") num = value;
  else return undefined;
  if (!Number.isFinite(num) || num < 0) return undefined;
  return Math.floor(num);
}

function cleanPiTelemetryAllowance(value: unknown): number | undefined {
  let num: number;
  if (typeof value === "bigint") num = Number(value);
  else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    num = Number(trimmed);
  } else if (typeof value === "number") num = value;
  else return undefined;
  if (!Number.isFinite(num) || num < 0) return undefined;
  return num;
}

function firstTelemetryCount(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const found = cleanPiTelemetryCount(obj[key]);
    if (found !== undefined) return found;
  }
  return undefined;
}

function allowanceFromTelemetryObject(obj: Record<string, unknown>): number | undefined {
  const direct = cleanPiTelemetryAllowance(obj.allowanceUsd ?? obj.allowance);
  if (direct !== undefined) return direct;
  const opencode = obj.opencode;
  if (opencode && typeof opencode === "object" && !(opencode instanceof Map)) {
    const nested = cleanPiTelemetryAllowance((opencode as Record<string, unknown>).allowance);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function telemetryCountsFromObject(obj: Record<string, unknown>): {
  input?: number;
  cached?: number;
  output?: number;
  cacheWrite?: number;
  reasoning?: number;
} {
  const out: { input?: number; cached?: number; output?: number; cacheWrite?: number; reasoning?: number } = {};
  const input = firstTelemetryCount(obj, ["inputTokens", "input", "prompt_tokens", "input_tokens", "tokens_input"]);
  if (input !== undefined) out.input = input;
  const cached = firstTelemetryCount(obj, [
    "cachedInputTokens",
    "cached_input",
    "cache_read_input_tokens",
    "cache_read",
    "cacheRead",
    "tokens_cache_read",
  ]);
  if (cached !== undefined) out.cached = cached;
  const output = firstTelemetryCount(obj, [
    "outputTokens",
    "output",
    "completion_tokens",
    "output_tokens",
    "tokens_output",
  ]);
  if (output !== undefined) out.output = output;
  const cacheWrite = firstTelemetryCount(obj, [
    "cacheWriteTokens",
    "cache_write",
    "cache_creation_input_tokens",
    "cacheWrite",
    "tokens_cache_write",
  ]);
  if (cacheWrite !== undefined) out.cacheWrite = cacheWrite;
  const reasoning = firstTelemetryCount(obj, ["reasoningTokens", "reasoning", "thinking_tokens", "tokens_reasoning"]);
  if (reasoning !== undefined) out.reasoning = reasoning;
  for (const key of ["opencode", "tokens", "usage"] as const) {
    const nested = obj[key];
    if (!nested || typeof nested !== "object" || nested instanceof Map) continue;
    const rec = nested as Record<string, unknown>;
    if (out.input === undefined) {
      const v = firstTelemetryCount(rec, ["input", "inputTokens", "prompt_tokens", "input_tokens"]);
      if (v !== undefined) out.input = v;
    }
    if (out.cached === undefined) {
      const v = firstTelemetryCount(rec, [
        "cache_read",
        "cached_input",
        "cachedInputTokens",
        "cache_read_input_tokens",
        "cacheRead",
      ]);
      if (v !== undefined) out.cached = v;
    }
    if (out.output === undefined) {
      const v = firstTelemetryCount(rec, ["output", "outputTokens", "completion_tokens", "output_tokens"]);
      if (v !== undefined) out.output = v;
    }
    if (out.cacheWrite === undefined) {
      const v = firstTelemetryCount(rec, [
        "cacheWrite",
        "cache_write",
        "cache_creation_input_tokens",
        "cacheWriteTokens",
      ]);
      if (v !== undefined) out.cacheWrite = v;
    }
    if (out.reasoning === undefined) {
      const v = firstTelemetryCount(rec, ["reasoning", "reasoningTokens", "thinking_tokens"]);
      if (v !== undefined) out.reasoning = v;
    }
  }
  return out;
}

/**
 * Aggregate token usage and allowance across every assistant message in a Pi
 * session branch. Each message is counted exactly once (top-level cells win
 * within a message; nested `opencode`/`tokens`/`usage` only fill gaps), and
 * messages are summed across the trial so multi-turn work is priced once per
 * request. Returns `usage` only when at least one token cell was stated and
 * `allowanceUsd` only when at least one allowance figure was stated; missing
 * or incomplete telemetry stays absent (unknown), never zero.
 */
function collectPiSessionTelemetry(branch: readonly unknown[]): {
  usage?: PiUsage;
  allowanceUsd?: number;
} {
  let input = 0;
  let cached = 0;
  let output = 0;
  let cacheWrite = 0;
  let reasoning = 0;
  let seenInput = false;
  let seenCached = false;
  let seenOutput = false;
  let seenCacheWrite = false;
  let seenReasoning = false;
  let allowance = 0;
  let seenAllowance = false;
  for (const entry of branch) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { type?: unknown; message?: unknown; usage?: unknown };
    const message = (record.message ?? null) as Record<string, unknown> | null;
    const candidates: unknown[] = [];
    if (message && typeof message === "object") {
      if (message.usage !== undefined) candidates.push(message.usage);
      // Some providers nest usage one level deeper; the per-message
      // extractor already handles `opencode`/`tokens`/`usage` nesting, but
      // a message that *is* a usage envelope is also honored.
    }
    if (record.usage !== undefined) candidates.push(record.usage);
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== "object" || candidate instanceof Map) continue;
      const obj = candidate as Record<string, unknown>;
      const cells = telemetryCountsFromObject(obj);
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
      if (cells.cacheWrite !== undefined) {
        seenCacheWrite = true;
        cacheWrite += cells.cacheWrite;
      }
      if (cells.reasoning !== undefined) {
        seenReasoning = true;
        reasoning += cells.reasoning;
      }
      const allowanceHere =
        allowanceFromTelemetryObject(obj) ??
        (obj.opencode && typeof obj.opencode === "object"
          ? allowanceFromTelemetryObject(obj as Record<string, unknown>)
          : undefined);
      // Also look one level deeper for allowance wrapped as
      // `{ opencode: { allowance } }` inside `tokens`/`usage` envelopes.
      let allowanceFound = allowanceHere;
      if (allowanceFound === undefined) {
        for (const key of ["tokens", "usage"] as const) {
          const nested = obj[key];
          if (nested && typeof nested === "object" && !(nested instanceof Map)) {
            const v = allowanceFromTelemetryObject(nested as Record<string, unknown>);
            if (v !== undefined) {
              allowanceFound = v;
              break;
            }
          }
        }
      }
      if (allowanceFound !== undefined) {
        seenAllowance = true;
        allowance += allowanceFound;
      }
    }
  }
  const out: { usage?: PiUsage; allowanceUsd?: number } = {};
  if (seenInput || seenCached || seenOutput || seenCacheWrite || seenReasoning) {
    // `PiUsage` requires input+output, but a single stated cell is still
    // measurable for the conservative token estimate: keep whatever was
    // stated (partial shapes are priced by `evalSpendForRun` and accepted
    // by `normalizePiAttemptUsage`). A stated zero stays measurable at $0;
    // absent stays unknown, never zero.
    const usage = {} as PiUsage & Record<string, number>;
    if (seenInput) usage.inputTokens = input;
    if (seenOutput) usage.outputTokens = output;
    if (seenCached) (usage as { cachedInputTokens?: number }).cachedInputTokens = cached;
    if (seenCacheWrite) (usage as { cacheWriteTokens?: number }).cacheWriteTokens = cacheWrite;
    if (seenReasoning) (usage as { reasoningTokens?: number }).reasoningTokens = reasoning;
    // A usage object with no required cells (for example only cache-read
    // stated) is still measurable: anchor it with the stated cells only.
    // When only optional cells were stated, keep them; pricing counts any
    // stated cell. If somehow no cell survived, leave usage absent.
    if (Object.keys(usage).length > 0) out.usage = usage as PiUsage;
  }
  if (seenAllowance) out.allowanceUsd = allowance;
  return out;
}

/** Adapter fields carrying the provider-stated telemetry (absent stays absent). */
function piTelemetryFieldsForOutcome(outcome: PiProviderOutcome | null | undefined): {
  usage?: PiUsage;
  allowanceUsd?: number;
} {
  const out: { usage?: PiUsage; allowanceUsd?: number } = {};
  if (outcome?.usage !== undefined) out.usage = outcome.usage;
  if (outcome?.allowanceUsd !== undefined) out.allowanceUsd = outcome.allowanceUsd;
  return out;
}

/**
 * Classify one finished Pi turn from the provider outcome only, never from
 * Jumi's reason strings:
 * - Usage limit (quota markers, optionally with a stated reset; or pi's
 *   `Server requested Ns retry delay` overflow at quota scale, Ns >= 1h) →
 *   `quota` (role hold, unchanged). Reset from a stated reset
 *   or `Retry-After`; else the caller falls back to `QUOTA_WAIT_DEFAULT_MS`.
 * - Auth expiry → `auth-expired` (unchanged handling).
 * - Entitlement → `denied` (never quota).
 * - Everything else provider-side (a 429 without limit markers, 5xx/529,
 *   network/timeout, a sub-quota-scale `Server requested Ns` delay, or an
 *   error stop with no status) → transient `provider-failure`
 *   (`retryable: true`): retry the same job on the
 *   infra ladder with no role hold. A `Retry-After` up to 60s rides along
 *   as the next-attempt floor.
 */
export function classifyPiProviderOutcome(
  outcome: PiProviderOutcome | null | undefined,
  nowMs = Date.now()
): PiAdapterResult {
  const errorMessage = outcome?.errorMessage ?? "";
  const stopReason = outcome?.stopReason;
  const status = outcome?.status;
  const telemetry = piTelemetryFieldsForOutcome(outcome);
  if (outcome?.abortedByCaller) return { ...piAdapterCancelled(errorMessage || "aborted"), ...telemetry };
  if (PI_DENIED_RE.test(errorMessage)) return { ...piAdapterDenied(errorMessage.slice(0, 500)), ...telemetry };
  if (PI_AUTH_RE.test(errorMessage)) return { ...piAdapterAuthExpired(errorMessage.slice(0, 500)), ...telemetry };
  if (PI_QUOTA_RE.test(errorMessage)) {
    const delaySeconds = piQuotaDelaySeconds(errorMessage);
    const headerRetryAfterMs = parsePiProviderRetryAfterMs(outcome?.headers, nowMs);
    const retryAfterMs = delaySeconds !== undefined ? delaySeconds * 1000 : headerRetryAfterMs;
    return {
      ...piAdapterQuota(errorMessage.slice(0, 500), {
        resetting: false,
        ...(retryAfterMs !== undefined ? { retryAfterMs, resetAtMs: nowMs + retryAfterMs } : {}),
      }),
      ...(status !== undefined ? { providerStatus: status } : {}),
      ...telemetry,
    };
  }
  const delaySeconds = piQuotaDelaySeconds(errorMessage);
  if (delaySeconds !== undefined) {
    const retryAfterMs = delaySeconds * 1000;
    if (retryAfterMs >= PI_QUOTA_DELAY_QUOTA_MIN_MS) {
      return {
        ...piAdapterQuota(errorMessage.slice(0, 500), {
          resetting: false,
          retryAfterMs,
          resetAtMs: nowMs + retryAfterMs,
        }),
        ...(status !== undefined ? { providerStatus: status } : {}),
        ...telemetry,
      };
    }
    // Sub-quota-scale retry delay: a per-request rate limit for the infra
    // ladder with Ns as the floor (capped at 60s), never a role hold.
    return {
      ...piAdapterProviderFailure(errorMessage.slice(0, 500), true),
      retryAfterMs: Math.min(retryAfterMs, PI_PROVIDER_RETRY_AFTER_MAX_MS),
      ...(status !== undefined ? { providerStatus: status } : {}),
      ...telemetry,
    };
  }
  if (status === 401)
    return { ...piAdapterAuthExpired((errorMessage || "401 Unauthorized").slice(0, 500)), ...telemetry };
  if (status !== undefined) {
    const retryAfterMs = parsePiProviderRetryAfterMs(outcome?.headers, nowMs);
    if (isPiRetryableProviderStatus(status)) {
      return {
        ...piAdapterProviderFailure((errorMessage || `provider HTTP ${status}`).slice(0, 500), true),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        providerStatus: status,
        ...telemetry,
      };
    }
    return {
      ...piAdapterProviderFailure(
        (errorMessage || `provider HTTP ${status}`).slice(0, 500),
        PI_TRANSIENT_RE.test(errorMessage)
      ),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      providerStatus: status,
      ...telemetry,
    };
  }
  const providerSided = stopReason === "error" || stopReason === "aborted";
  if (providerSided) {
    const headerRetryAfterMs = parsePiProviderRetryAfterMs(outcome?.headers, nowMs);
    return {
      ...piAdapterProviderFailure(
        (errorMessage || "provider failure").slice(0, 500),
        true,
        headerRetryAfterMs !== undefined ? { retryAfterMs: headerRetryAfterMs } : undefined
      ),
      ...telemetry,
    };
  }
  return {
    ...piAdapterProviderFailure((errorMessage || "provider failure").slice(0, 500), PI_TRANSIENT_RE.test(errorMessage)),
    ...telemetry,
  };
}

/** Last model-response captured from the wrapped runtime (model calls only). */
export interface PiCapturedModelResponse {
  status?: number;
  headers?: Record<string, string>;
}

type PiStreamFn = (model: unknown, context: unknown, options?: Record<string, unknown>) => unknown;

function wrapPiStreamFnWithResponseCapture(
  fn: PiStreamFn,
  record: (response: { status?: unknown; headers?: unknown }) => void
): PiStreamFn {
  return (model: unknown, context: unknown, options?: Record<string, unknown>) => {
    const opts: Record<string, unknown> = { ...(options ?? {}) };
    const prevOnResponse = opts.onResponse as
      | ((response: { status?: unknown; headers?: unknown }, model: unknown) => unknown)
      | undefined;
    const prevOnErrorResponse = opts.onErrorResponse as
      | ((response: { status?: unknown; headers?: unknown }) => unknown)
      | undefined;
    opts.onResponse = (response: { status?: unknown; headers?: unknown }, responseModel: unknown) => {
      record(response);
      return prevOnResponse?.(response, responseModel);
    };
    opts.onErrorResponse = (response: { status?: unknown; headers?: unknown }) => {
      record(response);
      return prevOnErrorResponse?.(response);
    };
    return fn(model, context, opts);
  };
}

/**
 * Wrap a Pi `ModelRuntime` so the final model response (`onResponse` /
 * `onErrorResponse`) is captured for classification. Model calls only:
 * the wrapper sits on the runtime the session streams through, never on
 * `globalThis.fetch`. Each delivery overwrites the last, so only the
 * response that ended the turn is kept — retried intermediates (which fire
 * `onErrorResponse` per attempt) never accumulate.
 */
export function wrapPiModelRuntimeWithResponseCapture(runtime: unknown): {
  modelRuntime: unknown;
  getLastResponse: () => PiCapturedModelResponse;
} {
  const captured: PiCapturedModelResponse = {};
  const record = (response: { status?: unknown; headers?: unknown }): void => {
    if (typeof response?.status === "number") captured.status = response.status;
    const headers = normalizePiResponseHeaders(response?.headers as Record<string, string> | Headers | undefined);
    if (headers) captured.headers = headers;
  };
  const modelRuntime = new Proxy((runtime ?? {}) as Record<string | symbol, unknown>, {
    get(target, prop, receiver) {
      if (prop === "streamSimple" || prop === "stream") {
        const fn = Reflect.get(target, prop, receiver);
        if (typeof fn === "function") {
          return wrapPiStreamFnWithResponseCapture(fn.bind(target) as PiStreamFn, record);
        }
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { modelRuntime, getLastResponse: () => ({ ...captured }) };
}

/** Last assistant message outcome from a Pi session branch (stop + provider error). */
export function readPiAssistantOutcome(branch: readonly unknown[]): {
  stopReason?: string;
  errorMessage?: string;
} {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index] as {
      type?: unknown;
      message?: { role?: unknown; stopReason?: unknown; errorMessage?: unknown };
    };
    if (entry?.type !== "message") continue;
    const message = entry.message;
    if (message?.role !== "assistant") continue;
    const out: { stopReason?: string; errorMessage?: string } = {};
    if (typeof message.stopReason === "string") out.stopReason = message.stopReason;
    if (typeof message.errorMessage === "string") out.errorMessage = message.errorMessage;
    return out;
  }
  return {};
}

/**
 * Assemble the provider outcome for one finished turn: the last assistant
 * message's stop/error plus the final captured model response. When Jumi's
 * own cancel/timeout aborted the turn, the outcome is marked caller-side
 * so it classifies as cancelled, never as a provider error.
 */
export function buildPiProviderOutcome(
  branch: readonly unknown[],
  lastResponse: PiCapturedModelResponse,
  abortedByCaller: boolean
): PiProviderOutcome {
  const assistant = readPiAssistantOutcome(branch);
  const outcome: PiProviderOutcome = { ...assistant };
  if (lastResponse.status !== undefined) outcome.status = lastResponse.status;
  if (lastResponse.headers !== undefined) outcome.headers = lastResponse.headers;
  if (abortedByCaller) outcome.abortedByCaller = true;
  // Aggregate real usage/allowance stated across every model request in
  // the trial (once per assistant message). Missing stays unknown, never
  // zero, and a trial that did work but did not pass still carries spend.
  const telemetry = collectPiSessionTelemetry(branch);
  if (telemetry.usage !== undefined) outcome.usage = telemetry.usage;
  if (telemetry.allowanceUsd !== undefined) outcome.allowanceUsd = telemetry.allowanceUsd;
  return outcome;
}

function singleLine(text: string, maxChars: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, maxChars) || "none";
}

/**
 * One log line per Pi attempt: role, route, session status, assistant stop
 * reason, final provider status, and the provider error (truncated). Never
 * a secret: the error is provider text, and the route is a deployment name.
 */
export function formatPiAttemptDiag(input: {
  role: string;
  route?: string;
  status: string;
  provider: PiProviderOutcome;
}): string {
  const provider = input.provider ?? {};
  const error = typeof provider.errorMessage === "string" ? provider.errorMessage : "";
  return (
    `[diag] pi ${input.role} attempt` +
    ` route=${input.route?.trim() ? input.route.trim() : "unknown"}` +
    ` status=${input.status}` +
    ` stop=${provider.stopReason ?? "none"}` +
    ` providerStatus=${provider.status ?? "none"}` +
    ` error=${error ? singleLine(error, 300) : "none"}`
  );
}

// --- Chain order (ordered / random-start), never independent review ---

/**
 * Order one Pi attempt. `ordered` (default) keeps configured order;
 * `random-start` uniformly picks a start from the eligible chain and
 * rotates, wrapping. Mirrors `orderChainForJob` without importing runner
 * policy or enabling independent review: same-family routes stay eligible.
 */
export function orderPiRoutes(
  chain: readonly PiResolvedRoute[],
  selection?: PiSelectionMode | undefined,
  random: () => number = Math.random
): PiResolvedRoute[] {
  const copy = [...chain];
  if (selection !== "random-start" || copy.length <= 1) return copy;
  const start = chooseRandomStartIndex(copy.length, random);
  const normalized = ((Math.trunc(start) % copy.length) + copy.length) % copy.length;
  if (normalized === 0) return copy;
  return [...copy.slice(normalized), ...copy.slice(0, normalized)];
}
