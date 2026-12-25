/**
 * Pi OpenCode Go candidates at max (jumi#1315, jumi#1353).
 *
 * Opt-in Flash (`opencode-go/deepseek-v4.1-flash`, `sku standard`, `go-pool`),
 * free Ember (`opencode-go/muse-ember-1.1-free`, `sku free`, `go-ember-free`),
 * and paid Ember (`opencode-go/muse-ember-1.1`, `sku standard`, `go-pool`),
 * each payer `go-subscription`, credential `env:OPENCODE_API_KEY`, endpoint
 * `https://opencode.ai/inference/go`, scopes `["public"]`, explicit
 * `FORGE=github`, effort `max`. Pinned Go catalog maps Flash to
 * `openai-completions` and Ember to `openai-responses`, both with `max`.
 * Flash and paid Ember share `go-pool` with Spark (paid Go quota is shared);
 * free Ember aliases use `go-ember-free`. `pi_go_model_catalog.ts` pins the
 * Spark/free Ember definitions dropped by the 1.11 Go catalog and registers a
 * missing paid Ember under Go (`pi_go_paid_ember_model.ts` fallback with the
 * paid Go catalog costs).
 */

import type { PiDataScope, PiProfileCatalog, PiResolvedRoute } from "./pi_profiles.ts";
import { PiRouteDeniedError, selectPiRoute } from "./pi_profiles.ts";

export const PI_GO_CANDIDATE_PROVIDER_ID = "opencode-go" as const;
export const PI_GO_FLASH_MODEL_ID = "deepseek-v4.1-flash" as const;
export const PI_GO_EMBER_MODEL_ID = "muse-ember-1.1-free" as const;
export const PI_GO_PAID_EMBER_MODEL_ID = "muse-ember-1.1" as const;
export const PI_GO_FLASH_SKU = "standard" as const;
export const PI_GO_EMBER_SKU = "free" as const;
export const PI_GO_PAID_EMBER_SKU = "standard" as const;
export const PI_GO_FLASH_POOL = "go-pool" as const;
export const PI_GO_EMBER_POOL = "go-ember-free" as const;
export const PI_GO_PAID_EMBER_POOL = "go-pool" as const;
export const PI_GO_PAYER = "go-subscription" as const;
export const PI_GO_CREDENTIAL_REF = "env:OPENCODE_API_KEY" as const;
export const PI_GO_EFFORT_MAX = "max" as const;
export const PI_GO_INFERENCE_ENDPOINT = "https://opencode.ai/inference/go" as const;
export const PI_GO_PAID_EMBER_RESPONSES_BASE_URL = "https://opencode.ai/inference/go/openai/v1" as const;
export const PI_GO_PAID_EMBER_COST_PER_MILLION_USD = {
  input: 0.07,
  cacheRead: 0.002,
  output: 0.35,
  cacheWrite: 0,
} as const;

type PiGoCandidateSpec = { model: string; sku: string; pool: string };

const PI_GO_CANDIDATE_SPECS: readonly PiGoCandidateSpec[] = [
  { model: PI_GO_FLASH_MODEL_ID, sku: PI_GO_FLASH_SKU, pool: PI_GO_FLASH_POOL },
  { model: PI_GO_EMBER_MODEL_ID, sku: PI_GO_EMBER_SKU, pool: PI_GO_EMBER_POOL },
  { model: PI_GO_PAID_EMBER_MODEL_ID, sku: PI_GO_PAID_EMBER_SKU, pool: PI_GO_PAID_EMBER_POOL },
];
export const PI_GO_CANDIDATE_MODEL_IDS: readonly string[] = PI_GO_CANDIDATE_SPECS.map((spec) => spec.model);
const PI_GO_CANDIDATE_MODEL_LABEL = PI_GO_CANDIDATE_MODEL_IDS.join(", ");

function piGoCandidateSpecFor(model: string | undefined): PiGoCandidateSpec | undefined {
  const normalized = (model ?? "").trim();
  return PI_GO_CANDIDATE_SPECS.find((spec) => spec.model === normalized);
}

export function isPiGoCandidateModel(model: string | undefined): boolean {
  return piGoCandidateSpecFor(model) !== undefined;
}

export function piGoCandidateSkuForModel(model: string): string {
  const spec = piGoCandidateSpecFor(model);
  if (!spec) throw new PiRouteDeniedError(model, `unknown Go candidate model ${model}`);
  return spec.sku;
}

export function piGoCandidatePoolForModel(model: string): string {
  const spec = piGoCandidateSpecFor(model);
  if (!spec) throw new PiRouteDeniedError(model, `unknown Go candidate model ${model}`);
  return spec.pool;
}

export function selectPiGoCandidateRoute(
  name: string,
  catalog: PiProfileCatalog,
  allowlist: readonly string[],
  opts: { scope: PiDataScope; forge?: string }
): PiResolvedRoute {
  const forge = (opts.forge ?? "").trim().toLowerCase();
  if (forge !== "github") {
    throw new PiRouteDeniedError(name, `Go candidate routes need explicit FORGE=github, got ${opts.forge ?? "(none)"}`);
  }
  const route = selectPiRoute(name, catalog, allowlist, { scope: opts.scope });
  if (route.provider !== PI_GO_CANDIDATE_PROVIDER_ID) {
    throw new PiRouteDeniedError(
      route.name,
      `Go candidate needs provider ${PI_GO_CANDIDATE_PROVIDER_ID}, got ${route.provider}`
    );
  }
  if (!isPiGoCandidateModel(route.model)) {
    throw new PiRouteDeniedError(
      route.name,
      `Go candidate serves only ${PI_GO_CANDIDATE_MODEL_LABEL}, got ${route.model}`
    );
  }
  if ((route.effort ?? "").trim().toLowerCase() !== PI_GO_EFFORT_MAX) {
    throw new PiRouteDeniedError(
      route.name,
      `Go candidate needs explicit effort ${PI_GO_EFFORT_MAX}, got ${route.effort ?? "(none)"}`
    );
  }
  const expectedSku = piGoCandidateSkuForModel(route.model);
  if ((route.sku ?? "").trim().toLowerCase() !== expectedSku) {
    throw new PiRouteDeniedError(
      route.name,
      `Go candidate ${route.model} needs sku ${expectedSku}, got ${route.sku ?? "(none)"}`
    );
  }
  if (route.payer !== PI_GO_PAYER) {
    throw new PiRouteDeniedError(route.name, `Go candidate bills ${PI_GO_PAYER}, got ${route.payer}`);
  }
  const expectedPool = piGoCandidatePoolForModel(route.model);
  if (route.fundingPool !== expectedPool) {
    throw new PiRouteDeniedError(
      route.name,
      `Go candidate ${route.model} uses pool ${expectedPool}, got ${route.fundingPool} (Flash and paid Ember share go-pool with Spark; free Ember uses go-ember-free)`
    );
  }
  if (route.credentialRef !== PI_GO_CREDENTIAL_REF) {
    throw new PiRouteDeniedError(
      route.name,
      `Go candidate needs credential ${PI_GO_CREDENTIAL_REF}, got ${route.credentialRef}`
    );
  }
  if (route.endpoint.replace(/\/+$/, "") !== PI_GO_INFERENCE_ENDPOINT.replace(/\/+$/, "")) {
    throw new PiRouteDeniedError(
      route.name,
      `Go candidate serves only ${PI_GO_INFERENCE_ENDPOINT}, got ${route.endpoint}`
    );
  }
  if (route.scopes.length !== 1 || route.scopes[0] !== "public") {
    throw new PiRouteDeniedError(
      route.name,
      `Go candidate serves public scope only, got ${route.scopes.join(",") || "(none)"}`
    );
  }
  return route;
}

export function selectPiGoFlashRoute(
  name: string,
  catalog: PiProfileCatalog,
  allowlist: readonly string[],
  opts: { scope: PiDataScope; forge?: string }
): PiResolvedRoute {
  const route = selectPiGoCandidateRoute(name, catalog, allowlist, opts);
  if (route.model !== PI_GO_FLASH_MODEL_ID) {
    throw new PiRouteDeniedError(route.name, `Go Flash serves only ${PI_GO_FLASH_MODEL_ID}, got ${route.model}`);
  }
  return route;
}

export function selectPiGoEmberRoute(
  name: string,
  catalog: PiProfileCatalog,
  allowlist: readonly string[],
  opts: { scope: PiDataScope; forge?: string }
): PiResolvedRoute {
  const route = selectPiGoCandidateRoute(name, catalog, allowlist, opts);
  if (route.model !== PI_GO_EMBER_MODEL_ID && route.model !== PI_GO_PAID_EMBER_MODEL_ID) {
    throw new PiRouteDeniedError(
      route.name,
      `Go Ember serves only ${PI_GO_EMBER_MODEL_ID} or ${PI_GO_PAID_EMBER_MODEL_ID}, got ${route.model}`
    );
  }
  return route;
}

function candidateEffortOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function assertPiGoCandidateRequest(
  model: unknown,
  options: Record<string, unknown> | undefined,
  payload?: Record<string, unknown> | undefined
): void {
  const id = (model as { id?: unknown } | null | undefined)?.id;
  if (id !== PI_GO_FLASH_MODEL_ID && id !== PI_GO_EMBER_MODEL_ID && id !== PI_GO_PAID_EMBER_MODEL_ID) {
    throw new PiRouteDeniedError(
      typeof id === "string" ? id : "go-candidate",
      `Go candidate serves only ${PI_GO_CANDIDATE_MODEL_LABEL}, got ${typeof id === "string" ? id : "(unknown)"}`
    );
  }
  const opts = options ?? {};
  for (const key of ["reasoningEffort", "reasoning", "thinkingLevel", "effort"] as const) {
    const effort = candidateEffortOf((opts as Record<string, unknown>)[key]);
    if (effort !== undefined && effort.toLowerCase() !== PI_GO_EFFORT_MAX) {
      throw new PiRouteDeniedError(
        String(id),
        `Go candidate needs reasoning effort ${PI_GO_EFFORT_MAX}, got ${key}=${effort}`
      );
    }
  }
  if (payload !== undefined) {
    const paidEmber = id === PI_GO_PAID_EMBER_MODEL_ID;
    const payloadModel = (payload as Record<string, unknown>)["model"];
    if (paidEmber && payloadModel !== id) {
      throw new PiRouteDeniedError(
        String(id),
        `paid Ember payload model must be ${PI_GO_PAID_EMBER_MODEL_ID}, got ${typeof payloadModel === "string" ? payloadModel : "(missing)"}`
      );
    }
    if (typeof payloadModel === "string" && payloadModel !== id) {
      throw new PiRouteDeniedError(String(id), `Go candidate payload model must be ${String(id)}, got ${payloadModel}`);
    }
    const reasoning = (payload as Record<string, unknown>)["reasoning"];
    const nestedEffort =
      reasoning !== null && typeof reasoning === "object"
        ? candidateEffortOf((reasoning as Record<string, unknown>)["effort"])
        : undefined;
    if (paidEmber && nestedEffort?.toLowerCase() !== PI_GO_EFFORT_MAX) {
      throw new PiRouteDeniedError(
        String(id),
        `paid Ember payload needs nested reasoning.effort ${PI_GO_EFFORT_MAX}, got ${nestedEffort ?? "(missing)"}`
      );
    }
    if (nestedEffort !== undefined && nestedEffort.toLowerCase() !== PI_GO_EFFORT_MAX) {
      throw new PiRouteDeniedError(
        String(id),
        `Go candidate payload reasoning effort must be ${PI_GO_EFFORT_MAX}, got ${nestedEffort}`
      );
    }
    const reasoningEffort = (payload as Record<string, unknown>)["reasoning_effort"];
    if (typeof reasoningEffort === "string" && reasoningEffort.trim().toLowerCase() !== PI_GO_EFFORT_MAX) {
      throw new PiRouteDeniedError(
        String(id),
        `Go candidate payload reasoning effort must be ${PI_GO_EFFORT_MAX}, got ${reasoningEffort}`
      );
    }
  }
}

export function withPiGoCandidateTransport<TStreams>(streams: TStreams): TStreams {
  const source = streams as {
    stream?: (model: unknown, context: unknown, options?: Record<string, unknown>) => unknown;
    streamSimple?: (model: unknown, context: unknown, options?: Record<string, unknown>) => unknown;
  };
  const wrap = (
    fn: ((model: unknown, context: unknown, options?: Record<string, unknown>) => unknown) | undefined
  ): ((model: unknown, context: unknown, options?: Record<string, unknown>) => unknown) | undefined => {
    if (!fn) return fn;
    return async (model: unknown, context: unknown, options?: Record<string, unknown>) => {
      assertPiGoCandidateRequest(model, options);
      const current: Record<string, unknown> = { ...(options ?? {}) };
      if (candidateEffortOf(current["reasoningEffort"]) === undefined) current["reasoningEffort"] = PI_GO_EFFORT_MAX;
      if (candidateEffortOf(current["reasoning"]) === undefined) current["reasoning"] = PI_GO_EFFORT_MAX;
      if (candidateEffortOf(current["thinkingLevel"]) === undefined) current["thinkingLevel"] = PI_GO_EFFORT_MAX;
      const prevOnPayload = current["onPayload"] as
        | ((params: Record<string, unknown>, model: unknown) => unknown)
        | undefined;
      current["onPayload"] = (params: Record<string, unknown>, payloadModel: unknown) => {
        assertPiGoCandidateRequest(payloadModel ?? model, current, params);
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
