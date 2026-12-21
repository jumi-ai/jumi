import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { outboundThinkingOffReasons } from "../src/claude_thinking.ts";
import {
  buildPiClaudeEnv,
  createPiClaudeSessionDeps,
  PI_CLAUDE_CREDENTIAL_REF,
  PI_CLAUDE_EFFORT,
  PI_CLAUDE_ENDPOINT,
  PI_CLAUDE_MODEL,
  PI_CLAUDE_OPUS_56_MODEL,
  PI_CLAUDE_PAYER,
  PI_CLAUDE_POOL,
  PI_CLAUDE_PROVIDER,
  PI_CLAUDE_ROUTE_NAME,
  PI_CLAUDE_TOKEN_ENV,
} from "../src/pi_claude.ts";
import { judgeClaude56Run, judgeClaude56ThinkingOn } from "../src/pi_claude_opus_56_probe.ts";
import { PI_ALLOWED_ROUTES_ENV, PI_PROFILES_FILE_ENV, validatePiStartupEnv } from "../src/pi_env.ts";

function claudeProfile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    provider: PI_CLAUDE_PROVIDER,
    model: PI_CLAUDE_MODEL,
    effort: PI_CLAUDE_EFFORT,
    endpoint: PI_CLAUDE_ENDPOINT,
    fundingPool: PI_CLAUDE_POOL,
    payer: PI_CLAUDE_PAYER,
    credentialRef: PI_CLAUDE_CREDENTIAL_REF,
    scopes: ["public"],
    ...overrides,
  };
}

async function admit(profile: Record<string, unknown>, env: Record<string, string | undefined> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "jumi-pi-claude-admission-"));
  try {
    const path = join(dir, "profiles.json");
    await writeFile(path, JSON.stringify({ [PI_CLAUDE_ROUTE_NAME]: profile }));
    return validatePiStartupEnv({
      [PI_PROFILES_FILE_ENV]: path,
      [PI_ALLOWED_ROUTES_ENV]: PI_CLAUDE_ROUTE_NAME,
      ...env,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("Pi Claude route admission", () => {
  test("admits the full 5.5 and 5.6 tuples and the existing valid variants", async () => {
    for (const model of [PI_CLAUDE_MODEL, PI_CLAUDE_OPUS_56_MODEL]) {
      const out = await admit(claudeProfile({ model }));
      expect(out.catalog[PI_CLAUDE_ROUTE_NAME]?.model).toBe(model);
      const optedIn = await admit(claudeProfile({ model, scopes: ["public", "private"] }));
      expect(optedIn.catalog[PI_CLAUDE_ROUTE_NAME]?.scopes).toEqual(["public", "private"]);
      const normalized = await admit(
        claudeProfile({ model, effort: " HIGH ", endpoint: "process://claude-code/", scopes: ["private", "public"] })
      );
      expect(normalized.catalog[PI_CLAUDE_ROUTE_NAME]?.model).toBe(model);
      expect(normalized.catalog[PI_CLAUDE_ROUTE_NAME]?.effort).toBe("HIGH");
    }
  });

  test("rejects an alias, Sonnet, any other model, and a missing model", async () => {
    for (const model of ["opus", "claude-sonnet-5-6", "claude-opus-5-7", "claude-opus-5"]) {
      await expect(admit(claudeProfile({ model }))).rejects.toThrow("route not wired");
    }
    const missing = claudeProfile();
    delete missing.model;
    await expect(admit(missing)).rejects.toThrow(/must name provider, model/);
    await expect(admit(claudeProfile({ model: "   " }))).rejects.toThrow(/must name provider, model/);
  });

  test("rejects a 5.6 profile when any other tuple field is wrong", async () => {
    const base = claudeProfile({ model: PI_CLAUDE_OPUS_56_MODEL });
    const invalid: Array<[string, Record<string, unknown>, RegExp]> = [
      ["provider", { ...base, provider: "opencode-go" }, /route not wired/],
      ["effort", { ...base, effort: "medium" }, /route not wired/],
      ["missing effort", { ...base, effort: undefined }, /route not wired/],
      ["payer", { ...base, payer: "go-subscription" }, /route not wired/],
      ["pool", { ...base, fundingPool: "go-pool" }, /route not wired/],
      ["endpoint", { ...base, endpoint: "https://api.anthropic.com/v1" }, /route not wired/],
      ["scope", { ...base, scopes: ["private"] }, /route not wired/],
      ["unknown scope", { ...base, scopes: ["public", "teleport"] }, /unknown scope/],
    ];
    for (const [label, profile, expected] of invalid) {
      await expect(admit(profile), label).rejects.toThrow(expected);
    }
  });

  test("the 5.6 route still refuses an unsandboxed review setup", async () => {
    await expect(
      admit(claudeProfile({ model: PI_CLAUDE_OPUS_56_MODEL }), { JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" })
    ).rejects.toThrow(/Landlock/);
  });
});

describe("Pi Claude Opus 5.6 session propagation", () => {
  test("session registers the profile model and rejects an alias/other model", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-pi-claude-session-"));
    try {
      const deps = await createPiClaudeSessionDeps({
        env: { [PI_CLAUDE_TOKEN_ENV]: "tok" },
        homeDir: dir,
        model: PI_CLAUDE_OPUS_56_MODEL,
      });
      expect((deps.model as { id: string }).id).toBe(PI_CLAUDE_OPUS_56_MODEL);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    await expect(createPiClaudeSessionDeps({ env: { [PI_CLAUDE_TOKEN_ENV]: "tok" }, model: "opus" })).rejects.toThrow(
      /not one of/
    );
  });

  test("helper env drops a parent thinking-off variable", () => {
    const env = buildPiClaudeEnv("/tmp/pi-claude-home", {
      PATH: "/usr/bin:/bin",
      MAX_THINKING_TOKENS: "0",
      [PI_CLAUDE_TOKEN_ENV]: "tok",
    });
    expect(env.MAX_THINKING_TOKENS).toBeUndefined();
    expect(env[PI_CLAUDE_TOKEN_ENV]).toBe("tok");
  });
});

describe("Claude Opus 5.6 probe judges", () => {
  const run = (code: number, stdout: string, stderr = "") => ({ code, stdout, stderr, timedOut: false });
  const request = (model: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ model, thinking: { type: "adaptive", display: "updates" }, ...extra });

  test("fails on an unrecognized_model warning or a wrong/missing request model", () => {
    expect(
      judgeClaude56Run(
        run(0, "PI-CLAUDE-PROBE-OK"),
        [PI_CLAUDE_OPUS_56_MODEL],
        PI_CLAUDE_OPUS_56_MODEL,
        "PI-CLAUDE-PROBE-OK"
      ).ok
    ).toBe(true);
    expect(
      judgeClaude56Run(
        run(0, "PI-CLAUDE-PROBE-OK", "[claude-code:unrecognized_model] {}"),
        [PI_CLAUDE_OPUS_56_MODEL],
        PI_CLAUDE_OPUS_56_MODEL,
        "PI-CLAUDE-PROBE-OK"
      ).ok
    ).toBe(false);
    expect(judgeClaude56Run(run(0, "PI-CLAUDE-PROBE-OK"), [PI_CLAUDE_MODEL], PI_CLAUDE_OPUS_56_MODEL).ok).toBe(false);
    expect(judgeClaude56Run(run(0, ""), [PI_CLAUDE_OPUS_56_MODEL], PI_CLAUDE_OPUS_56_MODEL, "PROBE-OK").ok).toBe(false);
  });

  test("rejects an outbound request that disables or omits thinking", () => {
    expect(outboundThinkingOffReasons(JSON.parse(request(PI_CLAUDE_OPUS_56_MODEL)))).toEqual([]);
    expect(judgeClaude56ThinkingOn([request(PI_CLAUDE_OPUS_56_MODEL)], PI_CLAUDE_OPUS_56_MODEL).ok).toBe(true);
    for (const body of [
      request(PI_CLAUDE_OPUS_56_MODEL, { thinking: { type: "disabled" } }),
      request(PI_CLAUDE_OPUS_56_MODEL, { thinking: false }),
      request(PI_CLAUDE_OPUS_56_MODEL, { thinking: null }),
      request(PI_CLAUDE_OPUS_56_MODEL, { thinking: { type: "enabled", budget_tokens: 0 } }),
      request(PI_CLAUDE_OPUS_56_MODEL, { max_thinking_tokens: 0 }),
      JSON.stringify({ model: PI_CLAUDE_OPUS_56_MODEL, output_config: { effort: "high" } }),
      JSON.stringify({
        model: PI_CLAUDE_OPUS_56_MODEL,
        thinking: { type: "adaptive" },
        output_config: { effort: "none" },
      }),
    ]) {
      expect(outboundThinkingOffReasons(JSON.parse(body)).length, body).toBeGreaterThan(0);
      expect(judgeClaude56ThinkingOn([body], PI_CLAUDE_OPUS_56_MODEL).ok, body).toBe(false);
    }
    expect(judgeClaude56ThinkingOn([], PI_CLAUDE_OPUS_56_MODEL).ok).toBe(false);
    expect(judgeClaude56ThinkingOn([request(PI_CLAUDE_MODEL)], PI_CLAUDE_OPUS_56_MODEL).ok).toBe(false);
  });
});
