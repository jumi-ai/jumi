import { describe, expect, test } from "bun:test";
import { buildClaudeEnv, claudeArgv } from "../src/claude.ts";
import { CLAUDE_SWITCH_MODELS_OFF_SETTINGS_JSON } from "../src/claude_refusal.ts";
import { withEnv } from "./harness/env.ts";

describe("Claude thinking-off guard", () => {
  test("every Claude spawn passes command-line settings that keep thinking on", () => {
    expect(JSON.parse(CLAUDE_SWITCH_MODELS_OFF_SETTINGS_JSON)).toEqual({
      switchModelsOnFlag: false,
      alwaysThinkingEnabled: true,
    });
    const args = claudeArgv({ model: "claude-opus-5-6", effort: "high", workdir: "/work" });
    expect(args[args.indexOf("--settings") + 1]).toBe(CLAUDE_SWITCH_MODELS_OFF_SETTINGS_JSON);
  });

  test("buildClaudeEnv drops MAX_THINKING_TOKENS from extraEnv and an inherited parent env", async () => {
    const sanitized = buildClaudeEnv(
      {
        model: "claude-opus-5-6",
        workdir: "/work/demo",
        home: "/data",
        sanitizeEnv: true,
        extraEnv: { MAX_THINKING_TOKENS: "0", JAVA_HOME: "/opt/java/openjdk" },
      },
      "/work/demo/.jumi-tmp"
    );
    expect(sanitized.MAX_THINKING_TOKENS).toBeUndefined();
    expect(sanitized.JAVA_HOME).toBe("/opt/java/openjdk");

    await withEnv({ MAX_THINKING_TOKENS: "0" }, async () => {
      const inherited = buildClaudeEnv(
        { model: "claude-opus-5-6", workdir: "/work/demo", home: "/data", sanitizeEnv: false },
        "/work/demo/.jumi-tmp"
      );
      expect(inherited.MAX_THINKING_TOKENS).toBeUndefined();
    });
  });
});
