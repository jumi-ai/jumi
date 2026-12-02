import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

interface BiomeJson {
  linter?: { rules?: Record<string, unknown> };
  overrides?: { includes?: string[]; linter?: { rules?: Record<string, unknown> } }[];
}

function loadBiomeJson(): BiomeJson {
  const raw = readFileSync(join(process.cwd(), "biome.json"), "utf8");
  return JSON.parse(raw) as BiomeJson;
}

describe("lint config gates unused code", () => {
  test("unused-code rules are errors so new unused code fails `bun run lint`", () => {
    const config = loadBiomeJson();
    const rules = (config.linter?.rules ?? {}) as Record<string, Record<string, unknown>>;
    const correctness = (rules.correctness ?? {}) as Record<string, unknown>;
    expect(correctness.noUnusedImports).toBe("error");
    expect(correctness.noUnusedVariables).toBe("error");
    expect(correctness.noUnusedFunctionParameters).toBe("error");
  });

  test("noTemplateCurlyInString stays on for src and is off for test only", () => {
    const config = loadBiomeJson();
    const rules = (config.linter?.rules ?? {}) as Record<string, Record<string, unknown>>;
    const suspicious = (rules.suspicious ?? {}) as Record<string, unknown>;
    // No top-level override for src: the rule keeps its recommended level there.
    expect("noTemplateCurlyInString" in suspicious).toBe(false);
    const testOverride = (config.overrides ?? []).find((entry) =>
      (entry.includes ?? []).some((pattern) => pattern.includes("test/"))
    );
    expect(testOverride).toBeDefined();
    const overrideSuspicious = ((testOverride?.linter?.rules as Record<string, Record<string, unknown>> | undefined)
      ?.suspicious ?? {}) as Record<string, unknown>;
    expect(overrideSuspicious.noTemplateCurlyInString).toBe("off");
  });
});
