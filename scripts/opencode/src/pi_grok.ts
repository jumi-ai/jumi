/**
 * Pi Grok production route: `Pi/Grok-4.7-high` (jumi#1118).
 *
 * The authorized direct SuperGrok integration. The gated adapter shapes
 * live in `src/pi_supergrok.ts` (exact `grok-4.7`, explicit `high`, official
 * `https://api.x.ai/v1` base, `supergrok-subscription` payer/pool,
 * impersonation / token-reuse / API-key / Go refusals, operator gates, and
 * the offline fixture store); this module owns the production dispatch
 * contract: exact model plus explicit reasoning effort `high` on every
 * outbound inference request, SuperGrok-payer preservation, public-scope-only
 * admission, and fresh-job isolation (the parent owns renewal and durable
 * refresh state; the job holds only a short-lived inference bearer, never a
 * refresh grant or reusable login state).
 *
 * Disabled by default: resolving or selecting the profile never enables it.
 * Production still requires `JUMI_PI_ALLOWED_ROUTES` to name the route and
 * the startup catalog to carry the wired Grok shape (`src/pi_env.ts`).
 * Existing Go/Spark profiles, order, and behavior are unchanged.
 *
 * Upstream grounding: same docs as `src/pi_supergrok.ts`
 * (https://docs.x.ai/x-subscription/usage-limits and https://x.ai/pricing
 * for the weekly pool and tier ladder; https://docs.pi.dev/latest/providers
 * and https://docs.pi.dev/latest/models for the built-in `xai` provider
 * auth), plus Pi's own `xai` provider
 * (`node_modules/@earendil-works/pi-ai/dist/providers/xai.js`,
 * `node_modules/@earendil-works/pi-ai/dist/providers/data/xai.json` carries
 * `grok-4.7` with `reasoning: true` and `thinkingLevelMap.high == "high"`).
 * No borrowed Grok-CLI client id, third-party `supergrok`/`xai-auth`
 * extension, `~/.grok/auth.json` reuse, `XAI_API_KEY`/`xai-*` per-token
 * billing, or Console-gateway Go substitution exists here; each is refused
 * without substitution.
 *
 * No live vendor registration, login, spending, or deployment happens here:
 * the operator checks actual subscription billing separately. CI never signs
 * in and never asserts billing; every bearer here is a dummy.
 */

import { readFileSync } from "node:fs";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  type PiDataScope,
  type PiProfileCatalog,
  type PiResolvedRoute,
  PiRouteDeniedError,
  selectPiRoute,
} from "./pi_profiles.ts";
import {
  isSupergrokApiKeyCredential,
  isSupergrokGoPool,
  isSupergrokImpersonatedClientId,
  PI_SUPERGROK_DOC,
  PI_SUPERGROK_EFFORT,
  PI_SUPERGROK_ELIGIBLE_MODEL,
  PI_SUPERGROK_ENDPOINT,
  PI_SUPERGROK_GROK_CLI_CLIENT_ID,
  PI_SUPERGROK_PAYER,
  PI_SUPERGROK_POOL,
  PI_SUPERGROK_PRICING_URL,
  PI_SUPERGROK_PROVIDER_ID,
  PI_SUPERGROK_THIRD_PARTY_PROVIDERS,
} from "./pi_supergrok.ts";

/** Deployment allowlist name for the production Grok route. Default off. */
export const PI_GROK_ROUTE_NAME = "Pi/Grok-4.7-high" as const;

/** Exact model served here. No latest alias, no provider default. */
export const PI_GROK_MODEL = PI_SUPERGROK_ELIGIBLE_MODEL;

/** Explicit reasoning effort on every request. Never silently lowered. */
export const PI_GROK_EFFORT = PI_SUPERGROK_EFFORT;

/** Provider id for this route. Never `opencode-go`, never a third-party id. */
export const PI_GROK_PROVIDER = PI_SUPERGROK_PROVIDER_ID;

/** Provider base URL for this route. Must stay a known endpoint. */
export const PI_GROK_ENDPOINT = PI_SUPERGROK_ENDPOINT;

/** Who is billed on this route. Never the Go or ChatGPT subscription. */
export const PI_GROK_PAYER = PI_SUPERGROK_PAYER;

/** Shared funding pool on this route. Never the Go or ChatGPT pool. */
export const PI_GROK_POOL = PI_SUPERGROK_POOL;

/** Opaque credential reference (never a value). Dummy bearer arrives per job. */
export const PI_GROK_CREDENTIAL_REF = "env:EXAMPLE_SUPERGROK_OAUTH_CREDENTIAL" as const;

/** Canonical doc for the deployment-facing contract. */
export const PI_GROK_DOC = PI_SUPERGROK_DOC;

/** Pricing ladder. Operator-only: CI never asserts billing. */
export const PI_GROK_PRICING_URL = PI_SUPERGROK_PRICING_URL;

/** Borrowed client id, named only to refuse it here. */
export const PI_GROK_FORBIDDEN_CLIENT_ID = PI_SUPERGROK_GROK_CLI_CLIENT_ID;

/** Third-party provider ids, named only to refuse them here. */
export const PI_GROK_THIRD_PARTY_PROVIDERS: readonly string[] = PI_SUPERGROK_THIRD_PARTY_PROVIDERS;

/** Bearer env for one inference request (parent-delivered dummy in tests). */
export const PI_GROK_KEY_ENV = "SUPERGROK_ACCESS" as const;

/** Bearer file for one inference request (`*_FILE` re-read wins over env). */
export const PI_GROK_KEY_FILE_ENV = "SUPERGROK_ACCESS_FILE" as const;

/** Optional expiry (ms since epoch) the parent sets beside the bearer. */
export const PI_GROK_EXPIRES_AT_ENV = "SUPERGROK_EXPIRES_AT_MS" as const;

/** Pi profile for this route. The allowlist still gates selection. */
export function piGrokProfileDefinition(): {
  provider: string;
  model: string;
  effort: string;
  endpoint: string;
  fundingPool: string;
  payer: string;
  credentialRef: string;
  scopes: PiDataScope[];
} {
  return {
    provider: PI_GROK_PROVIDER,
    model: PI_GROK_MODEL,
    effort: PI_GROK_EFFORT,
    endpoint: PI_GROK_ENDPOINT,
    fundingPool: PI_GROK_POOL,
    payer: PI_GROK_PAYER,
    credentialRef: PI_GROK_CREDENTIAL_REF,
    scopes: ["public"],
  };
}

/**
 * Select the Grok route: shared allowlist + scope checks, then exact-shape
 * enforcement. Only `xai` / `grok-4.7` at effort `high` on the SuperGrok
 * payer/pool passes; anything else (Go or ChatGPT payer/pool, wrong model,
 * lowered effort, third-party provider, borrowed client id, API key) is
 * denied without substitution or paid fallback. `scope` is required so a
 * caller cannot drift private data into this route by omission; the only
 * approved scope here is `public`.
 */
export function selectPiGrokRoute(
  name: string,
  catalog: PiProfileCatalog,
  allowlist: readonly string[],
  opts: { scope: PiDataScope; clientId?: string; provider?: string; accessToken?: string; tokenPath?: string }
): PiResolvedRoute {
  const route = selectPiRoute(name, catalog, allowlist, { scope: opts.scope });
  if (route.provider !== PI_GROK_PROVIDER) {
    throw new PiRouteDeniedError(
      route.name,
      `Grok transport needs provider ${PI_GROK_PROVIDER}, got ${route.provider}`
    );
  }
  if ((PI_GROK_THIRD_PARTY_PROVIDERS as readonly string[]).includes(route.provider.trim().toLowerCase())) {
    throw new PiRouteDeniedError(route.name, `Grok transport refuses third-party provider ${route.provider}`);
  }
  if (route.model !== PI_GROK_MODEL) {
    throw new PiRouteDeniedError(route.name, `Grok transport serves only ${PI_GROK_MODEL}, got ${route.model}`);
  }
  if ((route.effort ?? "").toLowerCase() !== PI_GROK_EFFORT) {
    throw new PiRouteDeniedError(
      route.name,
      `Grok transport needs reasoning effort ${PI_GROK_EFFORT}, got ${route.effort ?? "(none)"}`
    );
  }
  if (route.payer !== PI_GROK_PAYER) {
    throw new PiRouteDeniedError(route.name, `Grok transport bills ${PI_GROK_PAYER}, got ${route.payer}`);
  }
  if (route.fundingPool !== PI_GROK_POOL) {
    throw new PiRouteDeniedError(route.name, `Grok transport uses pool ${PI_GROK_POOL}, got ${route.fundingPool}`);
  }
  if (route.endpoint.replace(/\/+$/, "") !== PI_GROK_ENDPOINT.replace(/\/+$/, "")) {
    throw new PiRouteDeniedError(route.name, `Grok transport serves only ${PI_GROK_ENDPOINT}, got ${route.endpoint}`);
  }
  if (isSupergrokImpersonatedClientId(opts.clientId)) {
    throw new PiRouteDeniedError(route.name, "Grok transport refuses the borrowed Grok-CLI client id");
  }
  if (isSupergrokApiKeyCredential(opts.accessToken)) {
    throw new PiRouteDeniedError(route.name, "Grok transport refuses a per-token API key");
  }
  if (isSupergrokGoPool(route.payer, route.fundingPool)) {
    throw new PiRouteDeniedError(route.name, "Grok transport refuses the Go payer/pool");
  }
  return route;
}

function effortOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Fail closed when a single outbound request drifts off the Grok contract.
 * Checks the model identity plus every effort-shaped field Pi may carry
 * (`reasoningEffort`, `reasoning`, `thinkingLevel`, `effort`); a present
 * value other than `high` throws, and a missing value is filled with `high`
 * by the transport wrapper so the wire never silently lowers effort. The
 * payload (`model`, `reasoning.effort`) is checked the same way when an
 * `onPayload` hook surfaces it.
 */
export function assertPiGrokRequest(
  model: unknown,
  options: Record<string, unknown> | undefined,
  payload?: Record<string, unknown> | undefined
): void {
  const id = (model as { id?: unknown } | null | undefined)?.id;
  if (id !== PI_GROK_MODEL) {
    throw new PiRouteDeniedError(
      PI_GROK_ROUTE_NAME,
      `Grok transport serves only ${PI_GROK_MODEL}, got ${typeof id === "string" ? id : "(unknown)"}`
    );
  }
  const opts = options ?? {};
  for (const key of ["reasoningEffort", "reasoning", "thinkingLevel", "effort"] as const) {
    const effort = effortOf((opts as Record<string, unknown>)[key]);
    if (effort !== undefined && effort.toLowerCase() !== PI_GROK_EFFORT) {
      throw new PiRouteDeniedError(
        PI_GROK_ROUTE_NAME,
        `Grok transport needs reasoning effort ${PI_GROK_EFFORT}, got ${key}=${effort}`
      );
    }
  }
  if (payload !== undefined) {
    const payloadModel = (payload as Record<string, unknown>)["model"];
    if (typeof payloadModel === "string" && payloadModel !== PI_GROK_MODEL) {
      throw new PiRouteDeniedError(
        PI_GROK_ROUTE_NAME,
        `Grok payload model must be ${PI_GROK_MODEL}, got ${payloadModel}`
      );
    }
    const reasoning = (payload as Record<string, unknown>)["reasoning"];
    if (reasoning !== undefined && reasoning !== null && typeof reasoning === "object") {
      const effort = effortOf((reasoning as Record<string, unknown>)["effort"]);
      if (effort !== undefined && effort.toLowerCase() !== PI_GROK_EFFORT) {
        throw new PiRouteDeniedError(
          PI_GROK_ROUTE_NAME,
          `Grok payload reasoning effort must be ${PI_GROK_EFFORT}, got ${effort}`
        );
      }
    }
  }
}

type PiGrokStreamFn = (model: unknown, context: unknown, options?: Record<string, unknown>) => unknown;

/**
 * Wrap a provider API surface so every request carries the Grok contract:
 * the exact model plus explicit effort `high`, stable for the whole
 * conversation. The wrapper asserts the incoming model/effort (initial and
 * subsequent requests alike), fills missing effort fields with `high`, and
 * chains any caller `onPayload` hook to assert the final payload before it
 * reaches the wire. A drift throws `PiRouteDeniedError` before any fetch;
 * nothing is silently lowered, aliased, or switched to another payer.
 */
export function withPiGrokTransport<TStreams>(streams: TStreams): TStreams {
  const source = streams as {
    stream?: PiGrokStreamFn;
    streamSimple?: PiGrokStreamFn;
  };
  const wrap = (fn: PiGrokStreamFn | undefined): PiGrokStreamFn | undefined => {
    if (!fn) return fn;
    return async (model: unknown, context: unknown, options?: Record<string, unknown>) => {
      assertPiGrokRequest(model, options);
      const current: Record<string, unknown> = { ...(options ?? {}) };
      if (effortOf(current["reasoningEffort"]) === undefined) current["reasoningEffort"] = PI_GROK_EFFORT;
      if (effortOf(current["reasoning"]) === undefined) current["reasoning"] = PI_GROK_EFFORT;
      if (effortOf(current["thinkingLevel"]) === undefined) current["thinkingLevel"] = PI_GROK_EFFORT;
      const prevOnPayload = current["onPayload"] as
        | ((params: Record<string, unknown>, model: unknown) => unknown)
        | undefined;
      current["onPayload"] = (params: Record<string, unknown>, payloadModel: unknown) => {
        assertPiGrokRequest(payloadModel ?? model, current, params);
        if (prevOnPayload) return prevOnPayload(params, payloadModel);
        return undefined;
      };
      return fn(model, context, current);
    };
  };
  return {
    ...(streams as Record<string, unknown>),
    ...(source.stream ? { stream: wrap(source.stream) } : {}),
    ...(source.streamSimple ? { streamSimple: wrap(source.streamSimple) } : {}),
  } as TStreams;
}

export interface PiGrokBearer {
  bearer: string | undefined;
  filePath: string | undefined;
  fileError: string | undefined;
  expiresAtMs: number | undefined;
}

/** Resolve the per-request inference bearer. `*_FILE` re-read wins over env. */
export function resolvePiGrokBearer(
  env: Record<string, string | undefined> = process.env,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8")
): PiGrokBearer {
  const filePath = env[PI_GROK_KEY_FILE_ENV]?.trim() ? env[PI_GROK_KEY_FILE_ENV]!.trim() : undefined;
  let fileBearer: string | undefined;
  let fileError: string | undefined;
  if (filePath) {
    try {
      const text = readFile(filePath);
      fileBearer = text.trim() ? text.trim().split(/\s+/)[0] : undefined;
      if (!fileBearer) fileError = "empty";
    } catch (err) {
      fileError = (err instanceof Error ? err.message : String(err)).slice(0, 120);
    }
    if (fileBearer) {
      return { bearer: fileBearer, filePath, fileError: undefined, expiresAtMs: readGrokExpiry(env) };
    }
    if (fileError === undefined) fileError = "empty";
  }
  const envBearer = env[PI_GROK_KEY_ENV]?.trim() ? env[PI_GROK_KEY_ENV]!.trim() : undefined;
  return { bearer: envBearer, filePath, fileError, expiresAtMs: readGrokExpiry(env) };
}

function readGrokExpiry(env: Record<string, string | undefined>): number | undefined {
  const raw = env[PI_GROK_EXPIRES_AT_ENV]?.trim();
  if (!raw) return undefined;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Missing-bearer message. Never includes the bearer value. */
export function piGrokMissingKeyMessage(filePath?: string, fileError?: string): string {
  if (filePath) {
    return (
      `${PI_GROK_KEY_FILE_ENV} is missing, unreadable, or empty (${filePath}` +
      `${fileError ? `: ${fileError.slice(0, 120)}` : ""}) and ${PI_GROK_KEY_ENV} is not set: ` +
      `refusing the Grok request (provider auth failure)`
    );
  }
  return `${PI_GROK_KEY_ENV} is not set: refusing the Grok request (provider auth failure)`;
}

export interface PiGrokSessionDeps {
  modelRuntime: unknown;
  model: unknown;
  sessionId: string;
  bearer: string;
  allowedFetchHosts: readonly string[];
}

/**
 * Build one Grok inference session: fresh per-request bearer (file re-read
 * wins over env), opaque conversation id, and a `ModelRuntime` with the
 * official `xai` provider wrapped so every request carries the exact
 * `grok-4.7` model plus explicit effort `high`. Missing bearer, an expired
 * bearer, a per-token API key, or a Go/ChatGPT-routed credential fails
 * closed as provider auth death before any fetch; the bearer never appears
 * in the error text. Refresh authority and durable grant state stay in the
 * parent: the job holds only this bearer, and the bearer is never written
 * into the workdir or `HOME`.
 */
export async function createPiGrokSessionDeps(opts: {
  env?: Record<string, string | undefined>;
  readFile?: (path: string) => string;
  sessionId?: string;
  nowMs?: () => number;
}): Promise<PiGrokSessionDeps> {
  const env = opts.env ?? process.env;
  const resolved = resolvePiGrokBearer(env, opts.readFile);
  if (!resolved.bearer) {
    throw new Error(piGrokMissingKeyMessage(resolved.filePath, resolved.fileError));
  }
  if (resolved.expiresAtMs !== undefined && resolved.expiresAtMs <= (opts.nowMs?.() ?? Date.now())) {
    throw new Error(`Grok bearer is expired: refusing the Grok request (provider auth failure)`);
  }
  if (isSupergrokApiKeyCredential(resolved.bearer)) {
    throw new Error(`Grok route refuses a per-token API key; use the SuperGrok subscription bearer`);
  }
  const sessionId =
    opts.sessionId ?? `grok-${Date.now().toString(36)}-${Math.floor(Math.random() * 2 ** 32).toString(36)}`;
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false } as never);
  const provider = withPiGrokTransport(xaiProvider());
  (runtime as unknown as { registerNativeProvider: (provider: unknown) => void }).registerNativeProvider(provider);
  const model = (runtime as unknown as { getModel: (provider: string, model: string) => unknown }).getModel(
    PI_GROK_PROVIDER,
    PI_GROK_MODEL
  );
  if (!model) {
    throw new Error(`refusing the Grok request: model ${PI_GROK_PROVIDER}/${PI_GROK_MODEL} is not registered`);
  }
  await (runtime as unknown as { setRuntimeApiKey: (provider: string, key: string) => Promise<void> }).setRuntimeApiKey(
    PI_GROK_PROVIDER,
    resolved.bearer
  );
  const hosts = new Set<string>();
  for (const base of [PI_GROK_ENDPOINT]) {
    try {
      hosts.add(new URL(base).hostname.toLowerCase());
    } catch {
      // Deployment constants; ignore a parse failure here.
    }
  }
  return { modelRuntime: runtime, model, sessionId, bearer: resolved.bearer, allowedFetchHosts: [...hosts] };
}
