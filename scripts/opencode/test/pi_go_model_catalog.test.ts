import { describe, expect, test } from "bun:test";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { PI_GO_EMBER_MODEL_ID, PI_GO_FLASH_MODEL_ID, PI_GO_PAID_EMBER_MODEL_ID } from "../src/pi_go_candidates.ts";
import { piGoProviderWithWiredModels } from "../src/pi_go_model_catalog.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../src/pi_opencode_go.ts";

describe("wired OpenCode Go model catalog", () => {
  test("keeps pinned catalog entries and fills in missing wired models exactly once", () => {
    const base = opencodeGoProvider();
    const withWired = piGoProviderWithWiredModels(base) as { getModels(): readonly { id: string }[] };
    const ids = withWired.getModels().map((m) => m.id);
    for (const model of [PI_GO_MODEL_ID, PI_GO_FLASH_MODEL_ID, PI_GO_EMBER_MODEL_ID, PI_GO_PAID_EMBER_MODEL_ID]) {
      expect(ids.filter((id) => id === model)).toHaveLength(1);
    }
    const spark = withWired.getModels().find((m) => m.id === PI_GO_MODEL_ID) as unknown as Record<string, unknown>;
    expect(spark).toMatchObject({
      provider: PI_GO_PROVIDER_ID,
      api: "openai-responses",
      baseUrl: "https://opencode.ai/inference/go/openai/v1",
      reasoning: true,
      cost: { input: 0.1, output: 0.2, cacheRead: 0.002, cacheWrite: 0 },
      maxTokens: 131072,
      thinkingLevelMap: { max: null },
    });
    const flash = withWired.getModels().find((m) => m.id === PI_GO_FLASH_MODEL_ID) as unknown as Record<
      string,
      unknown
    >;
    expect(flash).toMatchObject({
      provider: PI_GO_PROVIDER_ID,
      api: "openai-completions",
      baseUrl: "https://opencode.ai/inference/go/openai/v1",
      reasoning: true,
      thinkingLevelMap: { max: "max" },
      compat: {
        thinkingFormat: "deepseek",
        requiresReasoningContentOnAssistantMessages: true,
      },
    });
    const freeEmber = withWired.getModels().find((m) => m.id === PI_GO_EMBER_MODEL_ID) as unknown as Record<
      string,
      unknown
    >;
    expect(freeEmber).toMatchObject({
      provider: PI_GO_PROVIDER_ID,
      api: "openai-responses",
      baseUrl: "https://opencode.ai/inference/go/openai/v1",
      reasoning: true,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      maxTokens: 270000,
      thinkingLevelMap: { max: "max" },
      compat: { sessionAffinityFormat: "openai-nosession" },
    });
  });

  test("registers the Meta-based paid Ember fallback when a catalog omits the paid model", () => {
    const base = opencodeGoProvider();
    const withoutPaid = {
      ...base,
      getModels: () => base.getModels().filter((m) => m.id !== PI_GO_PAID_EMBER_MODEL_ID),
      getAllModels: () => base.getAllModels?.().filter((m) => m.id !== PI_GO_PAID_EMBER_MODEL_ID) ?? [],
    };
    const withWired = piGoProviderWithWiredModels(withoutPaid) as {
      getModels(): readonly { id: string }[];
      getAllModels(): readonly { id: string }[];
    };
    const paid = withWired.getModels().filter((m) => m.id === PI_GO_PAID_EMBER_MODEL_ID);
    expect(paid).toHaveLength(1);
    expect(paid[0]).toMatchObject({
      provider: PI_GO_PROVIDER_ID,
      api: "openai-responses",
      baseUrl: "https://opencode.ai/inference/go/openai/v1",
      reasoning: true,
      thinkingLevelMap: { max: "max" },
      cost: { input: 0.07, cacheRead: 0.002, output: 0.35, cacheWrite: 0 },
      compat: { sessionAffinityFormat: "openai-nosession" },
    });
    expect(withWired.getAllModels().filter((m) => m.id === PI_GO_PAID_EMBER_MODEL_ID)).toHaveLength(1);
  });
});
