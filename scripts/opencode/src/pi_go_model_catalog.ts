/**
 * Pinned OpenCode Go model definitions for Jumi's wired Go routes.
 *
 * `@earendil-works/pi-ai` 1.11.0 regenerated `opencode-go.json` from a newer
 * catalog: it added paid Ember (`muse-ember-1.1`) under Go but dropped the
 * preserved Spark Contributor SKU (`muse-spark-1.3-contributor`) and free
 * Ember (`muse-ember-1.1-free`) that Jumi's Go routes (jumi#935, jumi#1315,
 * jumi#1353) are wired to serve. Jumi keeps its own exact definitions for
 * those two models (copied verbatim from the pinned 1.10.0 Go catalog) and
 * only fills in a missing paid Ember definition from the existing fallback,
 * so a dependency bump cannot silently drop or swap a wired Go model. Base
 * catalog entries that are already present (Flash, paid Ember in 1.11) are
 * kept untouched and never duplicated.
 */

import { PI_GO_EMBER_MODEL_ID, PI_GO_PAID_EMBER_MODEL_ID } from "./pi_go_candidates.ts";
import { piGoPaidEmberModelDefinition } from "./pi_go_paid_ember_model.ts";
import { PI_GO_MODEL_ID } from "./pi_opencode_go.ts";

const GO_IMAGE_RESIZE = { maxWidth: 2000, maxHeight: 2000, maxBytes: 4718592, jpegQuality: 80 } as const;

/** Exact 1.10.0 `opencode-go.json` entry for the preserved Spark Contributor SKU. */
const PINNED_SPARK_MODEL = {
  id: PI_GO_MODEL_ID,
  name: "Muse Spark 1.3 Contributor",
  api: "openai-responses",
  provider: "opencode-go",
  baseUrl: "https://opencode.ai/inference/go/openai/v1",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0.1, output: 0.2, cacheRead: 0.002, cacheWrite: 0 },
  contextWindow: 1048576,
  maxTokens: 131072,
  compat: { sessionAffinityFormat: "openai-nosession" },
  thinkingLevelMap: {
    off: null,
    minimal: "minimal",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: null,
  },
  inputLimits: { images: { resize: GO_IMAGE_RESIZE } },
  type: "chat",
} as const;

/** Exact 1.10.0 `opencode-go.json` entry for optional free Ember at max. */
const PINNED_FREE_EMBER_MODEL = {
  id: PI_GO_EMBER_MODEL_ID,
  name: "Muse Ember 1.1 Free",
  api: "openai-responses",
  provider: "opencode-go",
  baseUrl: "https://opencode.ai/inference/go/openai/v1",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1048576,
  maxTokens: 270000,
  compat: { sessionAffinityFormat: "openai-nosession" },
  thinkingLevelMap: {
    off: null,
    minimal: "minimal",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  },
  inputLimits: { images: { resize: GO_IMAGE_RESIZE } },
  type: "chat",
} as const;

const PINNED_MODEL_FACTORIES: Readonly<Record<string, () => Record<string, unknown>>> = {
  [PI_GO_MODEL_ID]: () => ({ ...PINNED_SPARK_MODEL }),
  [PI_GO_EMBER_MODEL_ID]: () => ({ ...PINNED_FREE_EMBER_MODEL }),
  [PI_GO_PAID_EMBER_MODEL_ID]: piGoPaidEmberModelDefinition,
};

/**
 * Return the Go provider with every wired Go model registered. Models the
 * pinned catalog already lists are kept as-is; a missing wired model is
 * appended from Jumi's pinned definition (Spark/free Ember) or the Meta-based
 * paid Ember fallback. `getModel` resolves through `getModels`, and
 * `getAllModels` stays complete for typed lookups.
 */
export function piGoProviderWithWiredModels<
  TProvider extends {
    getModels(): readonly { id?: unknown }[];
    getAllModels?(): readonly { id?: unknown }[];
  },
>(provider: TProvider): TProvider {
  const present = new Set(provider.getModels().map((model) => model.id));
  const additions = Object.entries(PINNED_MODEL_FACTORIES)
    .filter(([id]) => !present.has(id))
    .map(([, make]) => make());
  if (additions.length === 0) return provider;
  const getModels = provider.getModels.bind(provider);
  const getAllModels = provider.getAllModels?.bind(provider);
  return {
    ...provider,
    getModels: () => [...getModels(), ...additions],
    ...(getAllModels ? { getAllModels: () => [...getAllModels(), ...additions] } : {}),
  } as TProvider;
}
