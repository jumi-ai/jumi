/**
 * Nightly release route identity and gate evidence (jumi#1352).
 *
 * Both nightly Pi evals run on the public OpenCode Go Flash route at `max`
 * with explicit `FORGE=github`; Spark is retired upstream and is never
 * substituted. Every gate record must carry the exact route, model, and
 * effort evidence plus complete provider allowance (explicit zero counts);
 * missing or mismatched evidence and unknown spend hold ordinary promotion.
 */

import {
  PI_GO_CANDIDATE_PROVIDER_ID,
  PI_GO_CREDENTIAL_REF,
  PI_GO_EFFORT_MAX,
  PI_GO_FLASH_MODEL_ID,
  PI_GO_FLASH_POOL,
  PI_GO_FLASH_SKU,
  PI_GO_INFERENCE_ENDPOINT,
  PI_GO_PAYER,
} from "./pi_go_candidates.ts";

export const NIGHTLY_PI_ROUTE_NAME = "pi-go-flash" as const;
export const NIGHTLY_PI_PROVIDER = PI_GO_CANDIDATE_PROVIDER_ID;
export const NIGHTLY_PI_MODEL = PI_GO_FLASH_MODEL_ID;
export const NIGHTLY_PI_SKU = PI_GO_FLASH_SKU;
export const NIGHTLY_PI_EFFORT = PI_GO_EFFORT_MAX;
export const NIGHTLY_PI_POOL = PI_GO_FLASH_POOL;
export const NIGHTLY_PI_PAYER = PI_GO_PAYER;
export const NIGHTLY_PI_ENDPOINT = PI_GO_INFERENCE_ENDPOINT;
export const NIGHTLY_PI_CREDENTIAL_REF = PI_GO_CREDENTIAL_REF;

/** Wired public Go Flash profile the nightly evals run under at `max`. */
export const NIGHTLY_PI_PROFILE = {
  provider: NIGHTLY_PI_PROVIDER,
  model: NIGHTLY_PI_MODEL,
  effort: NIGHTLY_PI_EFFORT,
  endpoint: NIGHTLY_PI_ENDPOINT,
  fundingPool: NIGHTLY_PI_POOL,
  payer: NIGHTLY_PI_PAYER,
  credentialRef: NIGHTLY_PI_CREDENTIAL_REF,
  scopes: ["public"],
  sku: NIGHTLY_PI_SKU,
} as const;

export interface NightlyGateEvidence {
  route?: string | null;
  model?: string | null;
  effort?: string | null;
  spendUsd?: number | null;
  spendSource?: string | null;
}

export interface NightlyEvalEvidenceRow {
  route?: unknown;
  effectiveModel?: unknown;
  model?: unknown;
  effort?: unknown;
  spendUsd?: unknown;
  spendSource?: unknown;
}

export type NightlyEvidenceFailure = "route-evidence" | "unknown-spend";

/** Pull recorded route/model/effort and spend evidence from one eval row. */
export function gateEvidenceFromRow(row: NightlyEvalEvidenceRow): NightlyGateEvidence {
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
  return {
    route: text(row.route),
    model: text(row.effectiveModel) ?? text(row.model),
    effort: text(row.effort),
    spendUsd: typeof row.spendUsd === "number" && Number.isFinite(row.spendUsd) ? row.spendUsd : null,
    spendSource: text(row.spendSource),
  };
}

/** Null when every record proves the nightly Flash route and allowance spend; else why not. */
export function nightlyEvidenceFailure(records: readonly NightlyGateEvidence[]): NightlyEvidenceFailure | null {
  for (const record of records) {
    const route = (record.route ?? "").trim();
    const model = (record.model ?? "").trim();
    const effort = (record.effort ?? "").trim();
    if (!route || !model || !effort) return "route-evidence";
    if (route !== NIGHTLY_PI_ROUTE_NAME || model !== NIGHTLY_PI_MODEL || effort !== NIGHTLY_PI_EFFORT) {
      return "route-evidence";
    }
  }
  for (const record of records) {
    if (
      record.spendSource !== "allowance" ||
      typeof record.spendUsd !== "number" ||
      !Number.isFinite(record.spendUsd) ||
      record.spendUsd < 0
    ) {
      return "unknown-spend";
    }
  }
  return null;
}
