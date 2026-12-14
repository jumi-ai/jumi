/**
 * Pi Go eval route helpers (jumi#1316).
 *
 * Exact dispatch for the preserved Spark profile plus the opt-in
 * Flash/Ember candidates at `max`. Unnamed runs stay Spark-only (a
 * candidate first is refused before inference, zero requests); an
 * explicitly named candidate runs with `FORGE=github` and exact-tuple
 * enforcement. The loopback exception stays hermetic: only 127.0.0.1,
 * ::1 or localhost with the exact tuple selects, anything else fails
 * before inference.
 */

import {
  PI_GO_CANDIDATE_MODEL_IDS,
  PI_GO_CREDENTIAL_REF,
  PI_GO_EFFORT_MAX,
  PI_GO_EMBER_MODEL_ID,
  PI_GO_EMBER_POOL,
  PI_GO_EMBER_SKU,
  PI_GO_FLASH_MODEL_ID,
  PI_GO_FLASH_POOL,
  PI_GO_FLASH_SKU,
  PI_GO_PAYER,
} from "./pi_opencode_go.ts";
import type { PiResolvedRoute } from "./pi_profiles.ts";

/** Forge mode for candidate selection: only explicit `FORGE=github` admits Flash/Ember. */
export function evalForgeMode(env: Record<string, string | undefined> = process.env): string {
  return (env.FORGE ?? "").trim().toLowerCase();
}

/** True for the opt-in Go candidate models (Flash/Ember). Never Spark. */
export function isEvalCandidateModel(model: string): boolean {
  return (PI_GO_CANDIDATE_MODEL_IDS as readonly string[]).includes(model);
}

export function evalCatalogModelOf(deployment: { catalog: Record<string, unknown> }, name: string): string {
  const def = deployment.catalog[name] as Record<string, unknown> | undefined;
  const model = typeof def?.model === "string" ? def.model.trim() : "";
  return model;
}

export function tryLoopbackGoRoute(
  name: string,
  catalog: Record<string, unknown>,
  allowlist: readonly string[],
  err: unknown,
  forge?: string
): PiResolvedRoute {
  const message = err instanceof Error ? err.message : String(err);
  if (!/unknown endpoint/i.test(message)) throw err;
  const def = catalog[name] as Record<string, unknown> | undefined;
  const endpoint = typeof def?.endpoint === "string" ? def.endpoint.trim() : "";
  let host = "";
  try {
    host = new URL(endpoint).hostname.toLowerCase();
  } catch {
    throw err;
  }
  const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
  if (!loopback) throw err;
  const provider = typeof def?.provider === "string" ? def.provider.trim() : "";
  const model = typeof def?.model === "string" ? def.model.trim() : "";
  if (provider !== "opencode-go") throw err;
  if (!allowlist.includes(name)) throw err;
  const scopes = Array.isArray(def?.scopes) ? (def.scopes as unknown[]) : [];
  // Hermetic loopback: exactly `["public"]`, same as the candidate branch
  // below. A stored `"private"` scope (or any extra scope) fails before
  // inference instead of running against training-discounted Spark.
  if (scopes.length !== 1 || scopes[0] !== "public") throw err;
  if (model === "muse-spark-1.3-contributor") {
    const sku = typeof def?.sku === "string" ? def.sku.trim().toLowerCase() : "";
    if (sku !== "contributor") throw err;
    // Spark keeps its preserved baseline shape (zen or loopback endpoint,
    // deployment-owned pool/payer/credential), so the loopback only pins
    // the contributor SKU plus the exact public-only scope above; the
    // candidates below pin their full exact tuples. Non-empty billing
    // fields are still required so an empty tuple fails before inference.
    const pool = typeof def?.fundingPool === "string" ? def.fundingPool.trim() : "";
    const payer = typeof def?.payer === "string" ? def.payer.trim() : "";
    const credentialRef = typeof def?.credentialRef === "string" ? def.credentialRef.trim() : "";
    if (!pool || !payer || !credentialRef) throw err;
    return {
      name,
      provider,
      model,
      endpoint,
      fundingPool: pool,
      payer,
      credentialRef,
      scopes: ["public"],
      sku: "contributor",
      family: `${provider.toLowerCase()}|${model}`,
    };
  }
  if (model === PI_GO_FLASH_MODEL_ID || model === PI_GO_EMBER_MODEL_ID) {
    const expectedSku = model === PI_GO_FLASH_MODEL_ID ? PI_GO_FLASH_SKU : PI_GO_EMBER_SKU;
    const expectedPool = model === PI_GO_FLASH_MODEL_ID ? PI_GO_FLASH_POOL : PI_GO_EMBER_POOL;
    const sku = typeof def?.sku === "string" ? def.sku.trim().toLowerCase() : "";
    const effort = typeof def?.effort === "string" ? def.effort.trim().toLowerCase() : "";
    const pool = typeof def?.fundingPool === "string" ? def.fundingPool.trim() : "";
    const payer = typeof def?.payer === "string" ? def.payer.trim() : "";
    const credentialRef = typeof def?.credentialRef === "string" ? def.credentialRef.trim() : "";
    if (effort !== PI_GO_EFFORT_MAX.toLowerCase()) throw err;
    if (sku !== expectedSku) throw err;
    if (pool !== expectedPool) throw err;
    if (payer !== PI_GO_PAYER) throw err;
    if (credentialRef !== PI_GO_CREDENTIAL_REF) throw err;
    if (scopes.length !== 1 || scopes[0] !== "public") throw err;
    const forgeMode = (forge ?? evalForgeMode()).toLowerCase();
    if (forgeMode !== "github") {
      throw new Error(
        `Go candidate routes need explicit FORGE=github, got ${(forge ?? process.env.FORGE ?? "(none)") as string}`
      );
    }
    return {
      name,
      provider,
      model,
      effort: PI_GO_EFFORT_MAX,
      endpoint,
      fundingPool: pool,
      payer,
      credentialRef,
      scopes: ["public"],
      sku: expectedSku,
      family: `${provider.toLowerCase()}|${model}`,
    };
  }
  throw err;
}

/** Selected Pi route name for one invocation. Validates before fixtures; unnamed uses the first profile. */
export function evalPiRouteNameForRun(
  deployment: { allowlist: readonly string[] },
  piRouteName: string | undefined,
  resolveNamed: (name: string) => unknown,
  resolveFirst: () => unknown
): string {
  const trimmed = piRouteName?.trim();
  if (trimmed) {
    resolveNamed(trimmed);
    return trimmed;
  }
  resolveFirst();
  return deployment.allowlist[0] as string;
}
