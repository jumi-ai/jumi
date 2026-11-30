import { describe, expect, test } from "bun:test";
import {
  assertPiGrokRequest,
  createPiGrokSessionDeps,
  PI_GROK_CREDENTIAL_REF,
  PI_GROK_DOC,
  PI_GROK_EFFORT,
  PI_GROK_ENDPOINT,
  PI_GROK_EXPIRES_AT_ENV,
  PI_GROK_FORBIDDEN_CLIENT_ID,
  PI_GROK_KEY_ENV,
  PI_GROK_KEY_FILE_ENV,
  PI_GROK_MODEL,
  PI_GROK_PAYER,
  PI_GROK_POOL,
  PI_GROK_PRICING_URL,
  PI_GROK_PROVIDER,
  PI_GROK_ROUTE_NAME,
  PI_GROK_THIRD_PARTY_PROVIDERS,
  piGrokMissingKeyMessage,
  piGrokProfileDefinition,
  resolvePiGrokBearer,
  selectPiGrokRoute,
  withPiGrokTransport,
} from "../src/pi_grok.ts";
import { PiRouteDeniedError, PiRouteNotAllowedError, PiRouteScopeRefusedError } from "../src/pi_profiles.ts";
import {
  isSupergrokApiKeyCredential,
  isSupergrokGoPool,
  isSupergrokImpersonatedClientId,
  PI_SUPERGROK_DOC,
  PI_SUPERGROK_GROK_CLI_CLIENT_ID,
  PI_SUPERGROK_PRICING_URL,
  SupergrokFixtureStore,
  supergrokChildView,
  supergrokChildViewLeaks,
} from "../src/pi_supergrok.ts";

function grokCatalog() {
  return { [PI_GROK_ROUTE_NAME]: piGrokProfileDefinition() as never };
}

describe("grok route shape", () => {
  test("profile is exact grok-4.7, high effort, supergrok payer, public only", () => {
    const def = piGrokProfileDefinition();
    expect(def.provider).toBe(PI_GROK_PROVIDER);
    expect(def.provider).toBe("xai");
    expect(def.model).toBe(PI_GROK_MODEL);
    expect(def.model).toBe("grok-4.7");
    expect(def.effort).toBe("high");
    expect(def.payer).toBe(PI_GROK_PAYER);
    expect(def.payer).toBe("supergrok-subscription");
    expect(def.fundingPool).toBe(PI_GROK_POOL);
    expect(def.fundingPool).toBe("supergrok-pool");
    expect(def.scopes).toEqual(["public"]);
    expect(def.credentialRef).not.toMatch(/sk-|xai-[A-Za-z0-9]{8,}/);
    expect(PI_GROK_ROUTE_NAME).toBe("Pi/Grok-4.7-high");
    expect(PI_GROK_EFFORT).toBe("high");
    expect(PI_GROK_ENDPOINT).toBe("https://api.x.ai/v1");
    expect(PI_GROK_CREDENTIAL_REF).toContain("EXAMPLE_");
    expect(PI_GROK_DOC).toBe(PI_SUPERGROK_DOC);
    expect(PI_GROK_PRICING_URL).toBe(PI_SUPERGROK_PRICING_URL);
    expect(PI_GROK_FORBIDDEN_CLIENT_ID).toBe(PI_SUPERGROK_GROK_CLI_CLIENT_ID);
    expect([...PI_GROK_THIRD_PARTY_PROVIDERS]).toEqual(["supergrok", "xai-auth"]);
    expect(PI_GROK_KEY_ENV).toBe("SUPERGROK_ACCESS");
    expect(PI_GROK_KEY_FILE_ENV).toBe("SUPERGROK_ACCESS_FILE");
    expect(PI_GROK_EXPIRES_AT_ENV).toBe("SUPERGROK_EXPIRES_AT_MS");
  });

  test("disabled by default: allowlist gates selection", () => {
    expect(() => selectPiGrokRoute(PI_GROK_ROUTE_NAME, grokCatalog(), [], { scope: "public" })).toThrow(
      PiRouteNotAllowedError
    );
    const route = selectPiGrokRoute(PI_GROK_ROUTE_NAME, grokCatalog(), [PI_GROK_ROUTE_NAME], { scope: "public" });
    expect(route.model).toBe("grok-4.7");
    expect(route.effort).toBe("high");
    expect(route.payer).toBe("supergrok-subscription");
    expect(route.fundingPool).toBe("supergrok-pool");
  });

  test("private scope is refused before any request", () => {
    expect(() =>
      selectPiGrokRoute(PI_GROK_ROUTE_NAME, grokCatalog(), [PI_GROK_ROUTE_NAME], { scope: "private" })
    ).toThrow(PiRouteScopeRefusedError);
  });

  test("wrong model, effort, provider, payer, or pool is denied without substitution", () => {
    const base = piGrokProfileDefinition();
    const cases: Array<[string, Record<string, unknown>]> = [
      ["model", { ...base, model: "grok-4.6" }],
      ["model-alias", { ...base, model: "grok-latest" }],
      ["effort", { ...base, effort: "medium" }],
      ["effort-missing", { ...base, effort: undefined }],
      ["provider", { ...base, provider: "opencode-go" }],
      ["provider-third-party", { ...base, provider: "supergrok" }],
      ["payer", { ...base, payer: "go-subscription" }],
      ["payer-chatgpt", { ...base, payer: "chatgpt-plan" }],
      ["pool", { ...base, fundingPool: "go-pool" }],
      ["pool-chatgpt", { ...base, fundingPool: "chatgpt-plan-pool" }],
      ["endpoint", { ...base, endpoint: "https://opencode.ai/inference/go" }],
    ];
    for (const [label, def] of cases) {
      expect(
        () =>
          selectPiGrokRoute(PI_GROK_ROUTE_NAME, { [PI_GROK_ROUTE_NAME]: def as never }, [PI_GROK_ROUTE_NAME], {
            scope: "public",
          }),
        label
      ).toThrow(PiRouteDeniedError);
    }
  });
});

describe("no impersonation, token reuse, or API/Go fallback", () => {
  test("borrowed Grok-CLI client id is impersonation", () => {
    expect(isSupergrokImpersonatedClientId(PI_SUPERGROK_GROK_CLI_CLIENT_ID)).toBe(true);
    expect(() =>
      selectPiGrokRoute(PI_GROK_ROUTE_NAME, grokCatalog(), [PI_GROK_ROUTE_NAME], {
        scope: "public",
        clientId: PI_SUPERGROK_GROK_CLI_CLIENT_ID,
      })
    ).toThrow(/borrowed Grok-CLI/);
  });

  test("per-token API keys are refused without paid substitution", () => {
    expect(isSupergrokApiKeyCredential("xai-abc123456789")).toBe(true);
    expect(isSupergrokApiKeyCredential("sk-ant-abc123456789")).toBe(true);
    expect(() =>
      selectPiGrokRoute(PI_GROK_ROUTE_NAME, grokCatalog(), [PI_GROK_ROUTE_NAME], {
        scope: "public",
        accessToken: "xai-abc123456789",
      })
    ).toThrow(/per-token/);
  });

  test("Go payer/pool is a different subscription, never substituted", () => {
    expect(isSupergrokGoPool("go-subscription", "go-pool")).toBe(true);
    expect(isSupergrokGoPool("supergrok-subscription", "supergrok-pool")).toBe(false);
    expect(() =>
      selectPiGrokRoute(
        PI_GROK_ROUTE_NAME,
        {
          [PI_GROK_ROUTE_NAME]: {
            ...piGrokProfileDefinition(),
            payer: "go-subscription",
            fundingPool: "go-pool",
          } as never,
        },
        [PI_GROK_ROUTE_NAME],
        { scope: "public" }
      )
    ).toThrow(PiRouteDeniedError);
  });

  test("third-party providers and token paths are refused", () => {
    expect(() =>
      selectPiGrokRoute(
        PI_GROK_ROUTE_NAME,
        { [PI_GROK_ROUTE_NAME]: { ...piGrokProfileDefinition(), provider: "supergrok" } as never },
        [PI_GROK_ROUTE_NAME],
        { scope: "public" }
      )
    ).toThrow(PiRouteDeniedError);
  });
});

describe("grok effort reaches every request", () => {
  test("exact model and high effort pass; drift throws", () => {
    expect(() =>
      assertPiGrokRequest({ id: "grok-4.7" }, { reasoningEffort: "high", thinkingLevel: "high" })
    ).not.toThrow();
    expect(() => assertPiGrokRequest({ id: "grok-4.6" }, { reasoningEffort: "high" })).toThrow(PiRouteDeniedError);
    expect(() => assertPiGrokRequest({ id: "grok-latest" }, { reasoningEffort: "high" })).toThrow(PiRouteDeniedError);
    expect(() => assertPiGrokRequest({ id: "grok-4.7" }, { reasoningEffort: "medium" })).toThrow(PiRouteDeniedError);
    expect(() => assertPiGrokRequest({ id: "grok-4.7" }, { thinkingLevel: "low" })).toThrow(PiRouteDeniedError);
    expect(() => assertPiGrokRequest({ id: "grok-4.7" }, { effort: "medium" })).toThrow(PiRouteDeniedError);
    expect(() =>
      assertPiGrokRequest({ id: "grok-4.7" }, {}, { model: "grok-4.6", reasoning: { effort: "high" } })
    ).toThrow(PiRouteDeniedError);
    expect(() =>
      assertPiGrokRequest({ id: "grok-4.7" }, {}, { model: "grok-4.7", reasoning: { effort: "low" } })
    ).toThrow(PiRouteDeniedError);
  });

  test("transport asserts initial and subsequent requests and fills missing effort", async () => {
    const seen: Array<{ model: unknown; options: Record<string, unknown> }> = [];
    const inner = {
      stream: async (model: unknown, _ctx: unknown, options?: Record<string, unknown>) => {
        seen.push({ model, options: { ...(options ?? {}) } });
        return "ok";
      },
      streamSimple: async (model: unknown, _ctx: unknown, options?: Record<string, unknown>) => {
        seen.push({ model, options: { ...(options ?? {}) } });
        return "ok";
      },
    };
    const wrapped = withPiGrokTransport(inner);
    const model = { id: "grok-4.7" };
    type GrokStream = (model: unknown, ctx: unknown, options?: Record<string, unknown>) => Promise<unknown>;
    await (wrapped.stream as GrokStream)(model, {}, { reasoningEffort: "high", onPayload: undefined });
    await (wrapped.streamSimple as GrokStream)(model, {}, { thinkingLevel: "high" });
    expect(seen).toHaveLength(2);
    for (const call of seen) {
      expect((call.model as { id: string }).id).toBe("grok-4.7");
      expect(String(call.options["reasoningEffort"]).toLowerCase()).toBe("high");
      expect(String(call.options["thinkingLevel"]).toLowerCase()).toBe("high");
    }
    await expect((wrapped.stream as GrokStream)({ id: "other" }, {}, {})).rejects.toThrow(PiRouteDeniedError);
    await expect((wrapped.stream as GrokStream)(model, {}, { reasoningEffort: "low" })).rejects.toThrow(
      PiRouteDeniedError
    );
  });

  test("payload hook asserts the final model and effort before the wire", async () => {
    let payloadSeen: Record<string, unknown> | undefined;
    const inner = {
      streamSimple: async (_model: unknown, _ctx: unknown, options?: Record<string, unknown>) => {
        await (options?.["onPayload"] as (params: Record<string, unknown>, model: unknown) => unknown)?.(
          { model: "grok-4.6", reasoning: { effort: "high" } },
          { id: "grok-4.7" }
        );
        payloadSeen = { ok: true };
        return "ok";
      },
    };
    const wrapped = withPiGrokTransport(inner);
    type GrokStream = (model: unknown, ctx: unknown, options?: Record<string, unknown>) => Promise<unknown>;
    await expect((wrapped.streamSimple as GrokStream)({ id: "grok-4.7" }, {}, {})).rejects.toThrow(PiRouteDeniedError);
    expect(payloadSeen).toBeUndefined();
  });
});

describe("grok bearer delivery", () => {
  test("file re-read wins over env; missing fails closed without the value", () => {
    const fileResolved = resolvePiGrokBearer(
      { SUPERGROK_ACCESS: "env-bearer", SUPERGROK_ACCESS_FILE: "/f" },
      () => "  file-bearer  extra\n"
    );
    expect(fileResolved.bearer).toBe("file-bearer");
    const envResolved = resolvePiGrokBearer({ SUPERGROK_ACCESS: "env-bearer" }, () => {
      throw new Error("must not read");
    });
    expect(envResolved.bearer).toBe("env-bearer");
    const missing = resolvePiGrokBearer({}, () => {
      throw new Error("nope");
    });
    expect(missing.bearer).toBeUndefined();
    expect(piGrokMissingKeyMessage(missing.filePath, missing.fileError)).not.toContain("bearer");
    expect(piGrokMissingKeyMessage("/f", "empty")).toContain("SUPERGROK_ACCESS_FILE");
  });

  test("session deps refuse missing, expired, and per-token bearers", async () => {
    await expect(createPiGrokSessionDeps({ env: {}, readFile: () => "" })).rejects.toThrow(/provider auth failure/);
    await expect(
      createPiGrokSessionDeps({
        env: { SUPERGROK_ACCESS: "dummy-bearer", SUPERGROK_EXPIRES_AT_MS: String(Date.now() - 1000) },
      })
    ).rejects.toThrow(/expired/);
    await expect(createPiGrokSessionDeps({ env: { SUPERGROK_ACCESS: "xai-abc123456789" } })).rejects.toThrow(
      /per-token/
    );
    await expect(createPiGrokSessionDeps({ env: { SUPERGROK_ACCESS: "sk-abc123456789" } })).rejects.toThrow(
      /per-token/
    );
  });

  test("session deps build the xai grok-4.7 model with the bearer", async () => {
    const deps = await createPiGrokSessionDeps({ env: { SUPERGROK_ACCESS: "dummy-grok-bearer-1" } });
    expect((deps.model as { id?: string }).id).toBe("grok-4.7");
    expect(deps.bearer).toBe("dummy-grok-bearer-1");
    expect(deps.allowedFetchHosts).toContain("api.x.ai");
    expect(deps.allowedFetchHosts.join(" ")).not.toContain("opencode.ai");
  });
});

describe("grok renewal and revocation isolation", () => {
  function seed(at: number) {
    return { access: "dummy-grok-access-1", refresh: "dummy-grok-refresh-1", expiresAtMs: at + 3_600_000 };
  }

  test("permitted inference succeeds; unknown bearer fails; rotation keeps old bearer", async () => {
    const store = new SupergrokFixtureStore(seed(1_000_000), { now: () => 1_000_000 });
    expect(store.inference("dummy-grok-access-1")).toBe(true);
    expect(store.inference("wrong-bearer")).toBe(false);
    const rotated = await store.refresh();
    expect(store.posts).toBe(1);
    // Already-issued bearer is not revoked by rotation alone.
    expect(store.inference("dummy-grok-access-1")).toBe(true);
    expect(store.inference(rotated.access)).toBe(true);
  });

  test("concurrent renewal shares one POST; revocation fails closed", async () => {
    const store = new SupergrokFixtureStore(seed(1_000_000), { now: () => 1_000_000 });
    const [first, second] = await Promise.all([store.refresh(), store.refresh()]);
    expect(store.posts).toBe(1);
    expect(first.access).toBe(second.access);
    expect(store.inference(first.access)).toBe(true);
    store.revoke();
    expect(store.inference(first.access)).toBe(false);
    expect(store.inference("dummy-grok-access-1")).toBe(false);
  });

  test("expired bearer fails closed until refresh; revoked refresh cannot renew", async () => {
    let now = 1_000_000;
    const store = new SupergrokFixtureStore(seed(now), { now: () => now });
    expect(store.inference("dummy-grok-access-1")).toBe(true);
    now = 1_000_000 + 3_600_001;
    expect(store.inference("dummy-grok-access-1")).toBe(false);
    const rotated = await store.refresh();
    expect(store.inference(rotated.access)).toBe(true);
    store.revoke();
    await expect(store.refresh()).rejects.toThrow(/revoked/);
    expect(store.inference(rotated.access)).toBe(false);
  });

  test("tool-context view carries no renewal authority or forge secret", () => {
    const store = new SupergrokFixtureStore(seed(1_000_000), { now: () => 1_000_000 });
    const secret = store.snapshot();
    const view = supergrokChildView(store.snapshot().access);
    expect(supergrokChildViewLeaks(view, secret)).toBeUndefined();
    expect(JSON.stringify(view)).not.toContain(secret.refresh);
    expect(JSON.stringify(view)).not.toContain("opencode-go");
    expect(JSON.stringify(view)).not.toContain("oauth/token");
    expect(view.env["HOME"]).toBe("/empty-job-home");
    expect(Object.keys(view.env).join(" ")).not.toMatch(/FORGE|GITEA|GITHUB|WEBHOOK|SECRETS/);
  });
});
