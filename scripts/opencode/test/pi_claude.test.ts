import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertPiClaudeRequest,
  buildPiClaudeArgv,
  buildPiClaudeEnv,
  classifyPiClaudeError,
  createPiClaudeSessionDeps,
  hasPiClaudeUsage,
  isPiClaudeCliVersion,
  isPiClaudeCliVersionMatch,
  PI_CLAUDE_ALLOWED_ENV_NAMES,
  PI_CLAUDE_COMMAND,
  PI_CLAUDE_CREDENTIAL_REF,
  PI_CLAUDE_EFFORT,
  PI_CLAUDE_ENDPOINT,
  PI_CLAUDE_MODEL,
  PI_CLAUDE_MODELS,
  PI_CLAUDE_OPERATOR_CHECKS,
  PI_CLAUDE_OPUS_56_MODEL,
  PI_CLAUDE_PAYER,
  PI_CLAUDE_PINNED_PI,
  PI_CLAUDE_POOL,
  PI_CLAUDE_PROFILE,
  PI_CLAUDE_PROVIDER,
  PI_CLAUDE_ROUTE_NAME,
  PI_CLAUDE_TOKEN_ENV,
  PI_CLAUDE_TOKEN_REDACTED,
  parsePiClaudeCliVersionOutput,
  parsePiClaudeEffort,
  parsePiClaudeExpectedCliVersionFile,
  piClaudeMissingTokenMessage,
  piClaudeProfileDefinition,
  piClaudeUsageFromPayload,
  redactPiClaudeText,
  resolvePiClaudeExpectedCliVersion,
  resolvePiClaudeToken,
  selectPiClaudeRoute,
  withPiClaudeTransport,
} from "../src/pi_claude.ts";
import { KNOWN_PI_ENDPOINTS, piAllowedRoutesFromEnv, resolvePiProfile, selectPiRoute } from "../src/pi_profiles.ts";

function claudeCatalog() {
  return { [PI_CLAUDE_ROUTE_NAME]: { ...PI_CLAUDE_PROFILE } };
}

describe("pi claude route", () => {
  test("route is disabled by default and needs an explicit allowlist entry", () => {
    expect(piAllowedRoutesFromEnv({})).toEqual([]);
    expect(() => selectPiRoute(PI_CLAUDE_ROUTE_NAME, claudeCatalog(), [])).toThrow();
    const route = selectPiRoute(PI_CLAUDE_ROUTE_NAME, claudeCatalog(), [PI_CLAUDE_ROUTE_NAME]);
    expect(route.provider).toBe(PI_CLAUDE_PROVIDER);
    expect(route.model).toBe(PI_CLAUDE_MODEL);
  });

  test("local helper endpoint is known; profile carries effort high and the token credential", () => {
    expect(KNOWN_PI_ENDPOINTS).toContain(PI_CLAUDE_ENDPOINT);
    const route = resolvePiProfile(PI_CLAUDE_ROUTE_NAME, claudeCatalog());
    expect(route.endpoint).toBe("process://claude-code");
    expect(route.scopes).toEqual(["public"]);
    expect(route.payer).toBe("claude-subscription");
    expect(route.effort).toBe("high");
    expect(route.credentialRef).toBe(PI_CLAUDE_CREDENTIAL_REF);
    expect(route.payer).toBe(PI_CLAUDE_PAYER);
    expect(PI_CLAUDE_ALLOWED_ENV_NAMES).toContain("HOME");
    expect(PI_CLAUDE_ALLOWED_ENV_NAMES).toContain("CLAUDE_CONFIG_DIR");
    expect(PI_CLAUDE_ALLOWED_ENV_NAMES).not.toContain("ANTHROPIC_API_KEY");
    expect(route.credentialRef).toContain(PI_CLAUDE_TOKEN_ENV);
    expect(route.credentialRef).not.toMatch(/sk-ant-/i);
    expect(piClaudeProfileDefinition().effort).toBe("high");
    expect(PI_CLAUDE_MODEL).toBe("claude-opus-5-5");
    expect(PI_CLAUDE_OPUS_56_MODEL).toBe("claude-opus-5-6");
  });

  test("production argv keeps Pi owning tools and always carries model plus effort high", () => {
    const argv = buildPiClaudeArgv({ model: PI_CLAUDE_MODEL });
    expect(argv[0]).toBe(PI_CLAUDE_COMMAND);
    expect(parsePiClaudeEffort(undefined)).toBeUndefined();
    expect(parsePiClaudeEffort("high")).toBe("high");
    expect(() => parsePiClaudeEffort("hihg")).toThrow();
    expect(PI_CLAUDE_OPERATOR_CHECKS.join("\n")).toMatch(/\/logout/);
    expect(argv).toContain("-p");
    expect(argv).toContain("--no-session-persistence");
    expect(argv).toContain("--strict-mcp-config");
    expect(argv).toContain("--disable-slash-commands");
    const settingSourcesAt = argv.indexOf("--setting-sources");
    expect(settingSourcesAt).toBeGreaterThan(-1);
    expect(argv[settingSourcesAt + 1]).toBe("user");
    expect(argv).not.toContain("--bare");
    expect(argv).not.toContain("--mcp-config");
    const toolsAt = argv.indexOf("--tools");
    expect(argv[toolsAt + 1]).toBe("");
    const effortAt = argv.indexOf("--effort");
    expect(effortAt).toBeGreaterThan(-1);
    expect(argv[effortAt + 1]).toBe(PI_CLAUDE_EFFORT);
    const modelAt = argv.indexOf("--model");
    expect(argv[modelAt + 1]).toBe(PI_CLAUDE_MODEL);
    const settingsAt = argv.indexOf("--settings");
    expect(settingsAt).toBeGreaterThan(-1);
    expect(JSON.parse(argv[settingsAt + 1] ?? "{}")).toEqual({
      switchModelsOnFlag: false,
      alwaysThinkingEnabled: true,
    });
    expect(() => buildPiClaudeArgv({ model: PI_CLAUDE_MODEL, effort: "medium" })).toThrow(/high/);
    const argv56 = buildPiClaudeArgv({ model: PI_CLAUDE_OPUS_56_MODEL });
    expect(argv56[argv56.indexOf("--model") + 1]).toBe(PI_CLAUDE_OPUS_56_MODEL);
    expect(() => buildPiClaudeArgv({ model: "opus" })).toThrow(/serves only/);
    expect(PI_CLAUDE_MODELS).toEqual(["claude-opus-5-5", "claude-opus-5-6"]);
    expect(PI_CLAUDE_OPERATOR_CHECKS.join("\n")).toContain(PI_CLAUDE_OPUS_56_MODEL);
    const defaultArgv = buildPiClaudeArgv();
    expect(defaultArgv[defaultArgv.indexOf("--model") + 1]).toBe(PI_CLAUDE_MODEL);
  });

  test("helper env forwards only the token on the allowlist and drops everything else", () => {
    const token = "dummy-setup-token-abc123";
    const env = buildPiClaudeEnv("/tmp/probe-home", {
      PATH: "/usr/bin:/bin",
      TMPDIR: "/tmp",
      [PI_CLAUDE_TOKEN_ENV]: token,
      ANTHROPIC_API_KEY: "sk-ant-secret",
      ANTHROPIC_AUTH_TOKEN: "x",
      ANTHROPIC_BASE_URL: "https://example.invalid",
      CLAUDE_CODE_USE_BEDROCK: "1",
      HTTPS_PROXY: "http://proxy.invalid",
      https_proxy: "http://proxy.invalid",
      GITEA_BOT_TOKEN: "x",
      OPENCODE_API_KEY: "x",
      XAI_API_KEY: "x",
    });
    expect(env[PI_CLAUDE_TOKEN_ENV]).toBe(token);
    expect(env.HOME).toBe("/tmp/probe-home");
    expect(env.CLAUDE_CONFIG_DIR).toBe("/tmp/probe-home");
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(env.HTTPS_PROXY).toBeUndefined();
    expect(env.GITEA_BOT_TOKEN).toBeUndefined();
    expect(env.OPENCODE_API_KEY).toBeUndefined();
    expect(env.XAI_API_KEY).toBeUndefined();
    const names = new Set(Object.keys(env));
    expect(names.has(PI_CLAUDE_TOKEN_ENV)).toBe(true);
    for (const leaked of ["ANTHROPIC_API_KEY", "GITEA_BOT_TOKEN", "HTTPS_PROXY", "OPENCODE_API_KEY"]) {
      expect(names.has(leaked)).toBe(false);
    }
    const bare = buildPiClaudeEnv("/tmp/empty-home", { PATH: "/usr/bin:/bin" });
    expect(bare[PI_CLAUDE_TOKEN_ENV]).toBeUndefined();
    expect(bare.HOME).toBe("/tmp/empty-home");
    const stubbed = buildPiClaudeEnv("/tmp/h", { PATH: "/usr/bin:/bin" }, { anthropicBaseUrl: "http://127.0.0.1/9" });
    expect(stubbed.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1/9");
  });

  test("token helpers resolve, report missing, and redact", () => {
    expect(resolvePiClaudeToken({ [PI_CLAUDE_TOKEN_ENV]: "  tok  " })).toBe("tok");
    expect(resolvePiClaudeToken({})).toBeUndefined();
    expect(resolvePiClaudeToken({ [PI_CLAUDE_TOKEN_ENV]: "  " })).toBeUndefined();
    expect(piClaudeMissingTokenMessage()).toContain(PI_CLAUDE_TOKEN_ENV);
    expect(piClaudeMissingTokenMessage()).not.toContain("tok");
    const secret = "secret-token-xyz";
    expect(redactPiClaudeText(`out ${secret} err`, secret)).toBe(`out ${PI_CLAUDE_TOKEN_REDACTED} err`);
    expect(redactPiClaudeText("clean", secret)).toBe("clean");
    expect(redactPiClaudeText(`has ${secret}`, undefined)).toBe(`has ${secret}`);
  });

  test("route selection enforces the subscription shape and the private opt-in", () => {
    const route = selectPiClaudeRoute(PI_CLAUDE_ROUTE_NAME, claudeCatalog(), [PI_CLAUDE_ROUTE_NAME], {
      scope: "public",
    });
    expect(route.model).toBe(PI_CLAUDE_MODEL);
    expect(route.effort).toBe("high");
    expect(route.payer).toBe("claude-subscription");
    expect(route.fundingPool).toBe(PI_CLAUDE_POOL);
    const both = selectPiClaudeRoute(
      PI_CLAUDE_ROUTE_NAME,
      { [PI_CLAUDE_ROUTE_NAME]: { ...PI_CLAUDE_PROFILE, scopes: ["public", "private"] } },
      [PI_CLAUDE_ROUTE_NAME],
      { scope: "private" }
    );
    expect(both.scopes).toEqual(["public", "private"]);
    expect(() =>
      selectPiClaudeRoute(PI_CLAUDE_ROUTE_NAME, claudeCatalog(), [PI_CLAUDE_ROUTE_NAME], { scope: "private" })
    ).toThrow();
    expect(() =>
      selectPiClaudeRoute(
        PI_CLAUDE_ROUTE_NAME,
        { [PI_CLAUDE_ROUTE_NAME]: { ...PI_CLAUDE_PROFILE, effort: "medium" } },
        [PI_CLAUDE_ROUTE_NAME],
        { scope: "public" }
      )
    ).toThrow();
    for (const model of [PI_CLAUDE_MODEL, PI_CLAUDE_OPUS_56_MODEL]) {
      const selected = selectPiClaudeRoute(
        PI_CLAUDE_ROUTE_NAME,
        { [PI_CLAUDE_ROUTE_NAME]: { ...PI_CLAUDE_PROFILE, model } },
        [PI_CLAUDE_ROUTE_NAME],
        { scope: "public" }
      );
      expect(selected.model).toBe(model);
    }
    for (const model of ["opus", "claude-sonnet-5-6", "claude-opus-4-6"]) {
      expect(() =>
        selectPiClaudeRoute(
          PI_CLAUDE_ROUTE_NAME,
          { [PI_CLAUDE_ROUTE_NAME]: { ...PI_CLAUDE_PROFILE, model } },
          [PI_CLAUDE_ROUTE_NAME],
          { scope: "public" }
        )
      ).toThrow();
    }
  });

  test("every request asserts model and effort high", async () => {
    expect(() => assertPiClaudeRequest({ id: "other" }, {})).toThrow();
    expect(() => assertPiClaudeRequest({ id: "claude-opus-5-6" }, {}, undefined, PI_CLAUDE_MODEL)).toThrow(/5-5/);
    expect(() => assertPiClaudeRequest({ id: PI_CLAUDE_MODEL }, { effort: "medium" })).toThrow(/high/);
    expect(() => assertPiClaudeRequest({ id: PI_CLAUDE_OPUS_56_MODEL }, { thinkingLevel: "off" })).toThrow();
    expect(() =>
      assertPiClaudeRequest(
        { id: PI_CLAUDE_OPUS_56_MODEL },
        {},
        { model: PI_CLAUDE_OPUS_56_MODEL, thinking: { type: "disabled" } }
      )
    ).toThrow(/thinking-off/);
    expect(() => assertPiClaudeRequest({ id: PI_CLAUDE_OPUS_56_MODEL }, { reasoning: { enabled: false } })).toThrow(
      /thinking-off/
    );
    assertPiClaudeRequest({ id: PI_CLAUDE_MODEL }, {});
    assertPiClaudeRequest({ id: PI_CLAUDE_OPUS_56_MODEL }, {});
    assertPiClaudeRequest({ id: PI_CLAUDE_OPUS_56_MODEL }, {}, undefined, PI_CLAUDE_OPUS_56_MODEL);
    const seen: Array<{ modelId: string; effort: string | undefined }> = [];
    const api = {
      streamSimple: async (model: never, _context: never, options?: Record<string, unknown>) => {
        const effort =
          (options?.["reasoningEffort"] as string | undefined) ??
          (options?.["effort"] as string | undefined) ??
          (options?.["reasoning"] as string | undefined);
        seen.push({ modelId: (model as { id: string }).id, effort });
        return "ok";
      },
    };
    const wrapped = withPiClaudeTransport(api);
    await wrapped.streamSimple({ id: PI_CLAUDE_MODEL } as never, {} as never, {});
    expect(seen[0]?.modelId).toBe(PI_CLAUDE_MODEL);
    expect(seen[0]?.effort).toBe("high");
    await expect(wrapped.streamSimple({ id: "other" } as never, {} as never, {})).rejects.toThrow();
    const wrapped56 = withPiClaudeTransport(api, PI_CLAUDE_OPUS_56_MODEL);
    await wrapped56.streamSimple({ id: PI_CLAUDE_OPUS_56_MODEL } as never, {} as never, {});
    expect(seen[1]?.modelId).toBe(PI_CLAUDE_OPUS_56_MODEL);
    await expect(wrapped56.streamSimple({ id: PI_CLAUDE_MODEL } as never, {} as never, {})).rejects.toThrow();
  });

  test("missing token and sandbox bypass fail closed without leaking the value", async () => {
    await expect(createPiClaudeSessionDeps({ env: {} })).rejects.toThrow(PI_CLAUDE_TOKEN_ENV);
    await expect(
      createPiClaudeSessionDeps({ env: { [PI_CLAUDE_TOKEN_ENV]: "tok", JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" } })
    ).rejects.toThrow(/Landlock/);
  });

  test("expiry stays distinct from quota and cancellation", () => {
    expect(classifyPiClaudeError("Not logged in · Please run /login")).toBe("auth-expired");
    expect(classifyPiClaudeError("authentication_failed")).toBe("auth-expired");
    expect(classifyPiClaudeError("Login expired")).toBe("auth-expired");
    expect(classifyPiClaudeError(piClaudeMissingTokenMessage())).toBe("auth-expired");
    expect(classifyPiClaudeError("Usage limit reached")).toBe("quota");
    expect(classifyPiClaudeError("AbortError: The operation was aborted")).toBe("cancelled");
    expect(classifyPiClaudeError("weird boom")).toBe("provider-failure");
    expect(classifyPiClaudeError("")).toBe("provider-failure");
  });

  test("cache usage reports unknown when absent, never zero", () => {
    expect(hasPiClaudeUsage(undefined)).toBe(false);
    expect(hasPiClaudeUsage(piClaudeUsageFromPayload({}))).toBe(false);
    const usage = piClaudeUsageFromPayload({ usage: { input_tokens: 7, output_tokens: 3 } })!;
    expect(hasPiClaudeUsage(usage)).toBe(true);
    expect(usage.inputTokens).toBe(7);
    expect(usage.outputTokens).toBe(3);
    expect(usage.cacheReadTokens).toBeUndefined();
    expect(usage.cacheWriteTokens).toBeUndefined();
    const cached = piClaudeUsageFromPayload({
      usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 },
    })!;
    expect(cached.cacheReadTokens).toBe(5);
    expect(cached.cacheWriteTokens).toBe(2);
  });

  test("expected CLI version resolves from the image build pin without a second literal", async () => {
    const toolVersions = await readFile(join(import.meta.dir, "..", "..", "..", ".gitea", "tool-versions.env"), "utf8");
    const fileRaw = toolVersions.match(/^CLAUDE_VERSION=(.+)$/m)?.[1]?.trim();
    expect(fileRaw).toMatch(/^\d+\.\d+\.\d+$/);
    expect(parsePiClaudeExpectedCliVersionFile(toolVersions)).toBe(fileRaw!);
    expect(resolvePiClaudeExpectedCliVersion({ fileValue: fileRaw! })).toBe(fileRaw!);
    expect(resolvePiClaudeExpectedCliVersion({ envValue: fileRaw!, fileValue: fileRaw! })).toBe(fileRaw!);
    // A CLI-only bump must not need a second TypeScript edit: neither the
    // route nor the probe carries its own version literal.
    const routeSrc = await readFile(join(import.meta.dir, "..", "src", "pi_claude.ts"), "utf8");
    expect(routeSrc).not.toContain("PI_CLAUDE_PINNED_CLI");
    const probeSrc = await readFile(join(import.meta.dir, "..", "src", "pi_claude_probe.ts"), "utf8");
    expect(probeSrc).not.toContain("PI_CLAUDE_PINNED_CLI");
    expect(probeSrc).toContain("loadPiClaudeExpectedCliVersion");
    expect(probeSrc).toContain("isPiClaudeCliVersionMatch");
    expect(probeSrc).not.toContain("version.includes");
  });

  test("CLI identity is exact and fails closed", () => {
    expect(isPiClaudeCliVersion("1.2.3")).toBe(true);
    expect(isPiClaudeCliVersion(" 1.2.3 ")).toBe(true);
    expect(isPiClaudeCliVersion("")).toBe(false);
    expect(isPiClaudeCliVersion(undefined)).toBe(false);
    expect(isPiClaudeCliVersion("bogus")).toBe(false);
    expect(isPiClaudeCliVersion("2.1")).toBe(false);
    expect(() => resolvePiClaudeExpectedCliVersion({})).toThrow(/missing/);
    expect(() => resolvePiClaudeExpectedCliVersion({ envValue: "" })).toThrow(/missing/);
    expect(() => resolvePiClaudeExpectedCliVersion({ envValue: "bogus" })).toThrow(/invalid/);
    expect(() => resolvePiClaudeExpectedCliVersion({ fileValue: "bogus" })).toThrow(/invalid/);
    expect(() => resolvePiClaudeExpectedCliVersion({ envValue: "1.2.3", fileValue: "1.2.4" })).toThrow(/mismatch/);
    expect(parsePiClaudeCliVersionOutput("1.2.3 (Claude Code)")).toBe("1.2.3");
    expect(isPiClaudeCliVersionMatch("1.2.3 (Claude Code)", "1.2.3")).toBe(true);
    expect(isPiClaudeCliVersionMatch("1.2.3", "1.2.3")).toBe(true);
    // A substring must never accept a different release.
    expect(isPiClaudeCliVersionMatch("1.2.4 (Claude Code)", "1.2.3")).toBe(false);
    expect(isPiClaudeCliVersionMatch("11.2.3 (Claude Code)", "1.2.3")).toBe(false);
    expect(isPiClaudeCliVersionMatch("1.2.30 (Claude Code)", "1.2.3")).toBe(false);
    expect(isPiClaudeCliVersionMatch("", "1.2.3")).toBe(false);
    expect(isPiClaudeCliVersionMatch("1.2.3 (Claude Code)", "bogus")).toBe(false);
    expect(parsePiClaudeExpectedCliVersionFile("CLAUDE_VERSION=bogus\n")).toBeUndefined();
    expect(parsePiClaudeExpectedCliVersionFile("OTHER=1\n")).toBeUndefined();
  });

  test("reviewed Pi SDK pin still matches package.json", async () => {
    const pkg = JSON.parse(await readFile(join(import.meta.dir, "..", "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.["@earendil-works/pi-coding-agent"]).toBe(PI_CLAUDE_PINNED_PI);
  });
});
