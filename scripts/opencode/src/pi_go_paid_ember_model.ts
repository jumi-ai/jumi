/**
 * Paid Muse Ember 1.1 (`muse-ember-1.1`) registered under OpenCode Go
 * (jumi#1353).
 *
 * `@earendil-works/pi-ai` 1.11.0 lists the paid ID under OpenCode Go
 * (`dist/providers/data/opencode-go.json`) as well as Meta; the pinned
 * fallback below adapts it for Go when a catalog omits it (as 1.10.0 did:
 * Meta's `openai-responses` entry with `baseUrl https://api.meta.ai/v1`,
 * `reasoning: true`, `thinkingLevelMap.max: "max"`, cost $0.07 input /
 * $0.002 cache read / $0.35 output per million tokens). Go's gateway serves
 * the paid ID through the same Responses base URL as its other
 * `openai-responses` models (`https://opencode.ai/inference/go/openai/v1`)
 * with the Go provider's `openai-nosession` affinity format, so Jumi's Go
 * session header and client attribution stay authoritative. The fallback
 * pins that affinity format over any catalog compat, so it survives a
 * catalog that omits paid Ember (or free Ember) entirely. Registering the
 * adapted definition under `opencode-go` resolves the exact paid model with
 * reasoning enabled and an explicit `max` level; the candidate transport
 * rejects a payload missing the model or nested `reasoning.effort: "max"`
 * before it is sent.
 */

import { META_MODELS } from "@earendil-works/pi-ai/providers/meta.models";
import { OPENCODE_GO_MODELS } from "@earendil-works/pi-ai/providers/opencode-go.models";
import {
  PI_GO_CANDIDATE_PROVIDER_ID,
  PI_GO_EFFORT_MAX,
  PI_GO_EMBER_MODEL_ID,
  PI_GO_PAID_EMBER_COST_PER_MILLION_USD,
  PI_GO_PAID_EMBER_MODEL_ID,
  PI_GO_PAID_EMBER_RESPONSES_BASE_URL,
} from "./pi_go_candidates.ts";
import { PiRouteDeniedError } from "./pi_profiles.ts";

const PAID_EMBER_INVALID = "paid Ember model registration invalid";
const GO_SESSION_AFFINITY_FORMAT = "openai-nosession" as const;

/** Paid Ember definition adapted for the Go provider, read from the pinned Meta catalog. */
export function piGoPaidEmberModelDefinition(): Record<string, unknown> {
  const meta = (META_MODELS as unknown as Record<string, Record<string, unknown> | undefined>)[
    PI_GO_PAID_EMBER_MODEL_ID
  ];
  if (!meta) {
    throw new PiRouteDeniedError(
      PI_GO_PAID_EMBER_MODEL_ID,
      `${PAID_EMBER_INVALID}: missing from the pinned Meta catalog`
    );
  }
  const goModels = OPENCODE_GO_MODELS as unknown as Record<string, { compat?: Record<string, unknown> } | undefined>;
  const goEmberCompat = goModels[PI_GO_PAID_EMBER_MODEL_ID]?.compat ?? goModels[PI_GO_EMBER_MODEL_ID]?.compat;
  return {
    ...meta,
    id: PI_GO_PAID_EMBER_MODEL_ID,
    provider: PI_GO_CANDIDATE_PROVIDER_ID,
    api: "openai-responses",
    baseUrl: PI_GO_PAID_EMBER_RESPONSES_BASE_URL,
    reasoning: true,
    thinkingLevelMap: {
      ...((meta["thinkingLevelMap"] as Record<string, unknown> | undefined) ?? {}),
      max: PI_GO_EFFORT_MAX,
    },
    cost: {
      ...((meta["cost"] as Record<string, unknown> | undefined) ?? {}),
      ...PI_GO_PAID_EMBER_COST_PER_MILLION_USD,
    },
    compat: {
      ...(goEmberCompat ?? {}),
      sessionAffinityFormat: GO_SESSION_AFFINITY_FORMAT,
    },
  };
}

/** Fail closed when the registered paid Ember model is missing or drifted before any request. */
export function assertPiGoPaidEmberModelRegistration(model: unknown): void {
  const bad = (reason: string): never => {
    throw new PiRouteDeniedError(PI_GO_PAID_EMBER_MODEL_ID, `${PAID_EMBER_INVALID}: ${reason}`);
  };
  const m = model as Record<string, unknown> | null | undefined;
  if (!m || typeof m !== "object") bad("model is missing");
  if (m?.id !== PI_GO_PAID_EMBER_MODEL_ID) bad(`id is ${String(m?.id)}, want ${PI_GO_PAID_EMBER_MODEL_ID}`);
  if (m?.provider !== PI_GO_CANDIDATE_PROVIDER_ID) {
    bad(`provider is ${String(m?.provider)}, want ${PI_GO_CANDIDATE_PROVIDER_ID}`);
  }
  if (m?.api !== "openai-responses") bad(`api is ${String(m?.api)}, want openai-responses`);
  const baseUrl = typeof m?.baseUrl === "string" ? m.baseUrl.replace(/\/+$/, "") : "";
  if (baseUrl !== PI_GO_PAID_EMBER_RESPONSES_BASE_URL) {
    bad(`baseUrl is ${String(m?.baseUrl)}, want ${PI_GO_PAID_EMBER_RESPONSES_BASE_URL}`);
  }
  if (m?.reasoning !== true) bad("reasoning is not enabled");
  const map = m?.thinkingLevelMap as Record<string, unknown> | undefined;
  if (map?.max !== PI_GO_EFFORT_MAX) bad(`thinkingLevelMap.max is ${String(map?.max)}, want ${PI_GO_EFFORT_MAX}`);
  const compat = m?.compat as Record<string, unknown> | undefined;
  if (compat?.sessionAffinityFormat !== GO_SESSION_AFFINITY_FORMAT) {
    bad(`compat.sessionAffinityFormat is ${String(compat?.sessionAffinityFormat)}, want ${GO_SESSION_AFFINITY_FORMAT}`);
  }
  const cost = m?.cost as Record<string, unknown> | undefined;
  const expected = PI_GO_PAID_EMBER_COST_PER_MILLION_USD;
  if (cost?.input !== expected.input || cost?.cacheRead !== expected.cacheRead || cost?.output !== expected.output) {
    bad(
      `cost is input=${String(cost?.input)} cacheRead=${String(cost?.cacheRead)} output=${String(cost?.output)}, ` +
        `want input=${expected.input} cacheRead=${expected.cacheRead} output=${expected.output}`
    );
  }
}
