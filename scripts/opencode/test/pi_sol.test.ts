import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildChatGptResponsesRequest,
  ChatGptDeniedError,
  ChatGptFixtureStore,
  chatGptChildViewLeaks,
  PI_CHATGPT_EFFORT,
} from "../src/pi_chatgpt.ts";
import { PI_ALLOWED_ROUTES_ENV, PI_PROFILES_FILE_ENV, validatePiStartupEnv } from "../src/pi_env.ts";
import { PiRouteDeniedError, PiRouteNotAllowedError, PiRouteScopeRefusedError } from "../src/pi_profiles.ts";
import {
  assertPiSolRequest,
  createPiSolSessionDeps,
  PI_SOL_CREDENTIAL_REF,
  PI_SOL_DOC,
  PI_SOL_EFFORT,
  PI_SOL_ENDPOINT,
  PI_SOL_EXPIRES_AT_ENV,
  PI_SOL_KEY_ENV,
  PI_SOL_KEY_FILE_ENV,
  PI_SOL_MODEL,
  PI_SOL_PAYER,
  PI_SOL_POOL,
  PI_SOL_PROVIDER,
  PI_SOL_ROUTE_NAME,
  PI_SOL_SKU,
  piSolMissingKeyMessage,
  piSolProfileDefinition,
  resolvePiSolBearer,
  selectPiSolRoute,
  withPiSolTransport,
} from "../src/pi_sol.ts";

function solCatalog() {
  return { [PI_SOL_ROUTE_NAME]: piSolProfileDefinition() as never };
}

describe("sol route shape", () => {
  test("profile is exact model, high effort, plan payer, public only", () => {
    const def = piSolProfileDefinition();
    expect(def.provider).toBe(PI_SOL_PROVIDER);
    expect(def.model).toBe(PI_SOL_MODEL);
    expect(def.effort).toBe("high");
    expect(def.payer).toBe(PI_SOL_PAYER);
    expect(def.fundingPool).toBe(PI_SOL_POOL);
    expect(def.scopes).toEqual(["public"]);
    expect(def.credentialRef).not.toMatch(/sk-/);
    expect(PI_SOL_ROUTE_NAME).toBe("Pi/Sol-6.2-high");
    expect(PI_SOL_MODEL).toBe("gpt-6.2-sol");
    expect(PI_SOL_EFFORT).toBe("high");
    expect(PI_CHATGPT_EFFORT).toBe("high");
    expect(PI_SOL_ENDPOINT).toBe("https://api.openai.com/v1");
    expect(PI_SOL_CREDENTIAL_REF).toContain("EXAMPLE_");
    expect(PI_SOL_SKU).toBeUndefined();
    expect(PI_SOL_DOC).toContain("developers.openai.com");
    expect(PI_SOL_KEY_ENV).toBe("CHATGPT_OSS_ACCESS");
    expect(PI_SOL_KEY_FILE_ENV).toBe("CHATGPT_OSS_ACCESS_FILE");
    expect(PI_SOL_EXPIRES_AT_ENV).toBe("CHATGPT_OSS_EXPIRES_AT_MS");
  });

  test("disabled by default: allowlist gates selection", () => {
    expect(() => selectPiSolRoute(PI_SOL_ROUTE_NAME, solCatalog(), [], { scope: "public" })).toThrow(
      PiRouteNotAllowedError
    );
    const route = selectPiSolRoute(PI_SOL_ROUTE_NAME, solCatalog(), [PI_SOL_ROUTE_NAME], { scope: "public" });
    expect(route.model).toBe("gpt-6.2-sol");
    expect(route.effort).toBe("high");
  });

  test("private scope is refused before any request", () => {
    expect(() => selectPiSolRoute(PI_SOL_ROUTE_NAME, solCatalog(), [PI_SOL_ROUTE_NAME], { scope: "private" })).toThrow(
      PiRouteScopeRefusedError
    );
  });

  test("wrong model, effort, provider, payer, pool, endpoint, or scopes is denied without substitution", () => {
    const base = piSolProfileDefinition();
    const cases: Array<[string, Record<string, unknown>]> = [
      ["model", { ...base, model: "gpt-6.1-sol" }],
      ["effort", { ...base, effort: "medium" }],
      ["provider", { ...base, provider: "opencode-go" }],
      ["payer", { ...base, payer: "go-subscription" }],
      ["pool", { ...base, fundingPool: "go-pool" }],
      ["endpoint", { ...base, endpoint: "https://opencode.ai/zen/v1" }],
    ];
    for (const [label, def] of cases) {
      expect(
        () =>
          selectPiSolRoute(PI_SOL_ROUTE_NAME, { [PI_SOL_ROUTE_NAME]: def as never }, [PI_SOL_ROUTE_NAME], {
            scope: "public",
          }),
        label
      ).toThrow(PiRouteDeniedError);
    }
    // A private-only shape never serves the public scope either.
    expect(() =>
      selectPiSolRoute(
        PI_SOL_ROUTE_NAME,
        { [PI_SOL_ROUTE_NAME]: { ...base, scopes: ["private"] } as never },
        [PI_SOL_ROUTE_NAME],
        { scope: "public" }
      )
    ).toThrow(PiRouteScopeRefusedError);
    // The private opt-in keeps the public shape and admits both scopes.
    const optedIn = { ...base, scopes: ["public", "private"] };
    for (const scope of ["public", "private"] as const) {
      const route = selectPiSolRoute(
        PI_SOL_ROUTE_NAME,
        { [PI_SOL_ROUTE_NAME]: optedIn as never },
        [PI_SOL_ROUTE_NAME],
        { scope }
      );
      expect(route.scopes).toEqual(["public", "private"]);
    }
    expect(() =>
      selectPiSolRoute(
        PI_SOL_ROUTE_NAME,
        { [PI_SOL_ROUTE_NAME]: { ...base, effort: undefined } as never },
        [PI_SOL_ROUTE_NAME],
        {
          scope: "public",
        }
      )
    ).toThrow(PiRouteDeniedError);
  });

  test("startup validation wires the public Sol shape and the public+private opt-in on the exact endpoint", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-pi-sol-startup-"));
    try {
      const writeCatalog = async (profile: Record<string, unknown>) => {
        const path = join(dir, `profiles-${Math.random().toString(36).slice(2)}.json`);
        await writeFile(path, JSON.stringify({ [PI_SOL_ROUTE_NAME]: profile }));
        return path;
      };
      const base = piSolProfileDefinition();
      const wiredPath = await writeCatalog(base);
      expect(
        validatePiStartupEnv({ [PI_PROFILES_FILE_ENV]: wiredPath, [PI_ALLOWED_ROUTES_ENV]: PI_SOL_ROUTE_NAME })
          .allowlist
      ).toEqual([PI_SOL_ROUTE_NAME]);
      const optedInPath = await writeCatalog({ ...base, scopes: ["public", "private"] });
      expect(
        validatePiStartupEnv({ [PI_PROFILES_FILE_ENV]: optedInPath, [PI_ALLOWED_ROUTES_ENV]: PI_SOL_ROUTE_NAME })
          .allowlist
      ).toEqual([PI_SOL_ROUTE_NAME]);
      for (const [label, profile] of [
        ["scopes-private", { ...base, scopes: ["private"] }],
        ["endpoint", { ...base, endpoint: "https://opencode.ai/zen/v1" }],
      ] as Array<[string, Record<string, unknown>]>) {
        const path = await writeCatalog(profile);
        expect(
          () => validatePiStartupEnv({ [PI_PROFILES_FILE_ENV]: path, [PI_ALLOWED_ROUTES_ENV]: PI_SOL_ROUTE_NAME }),
          label
        ).toThrow("route not wired");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("sol effort reaches every request", () => {
  test("exact model and high effort pass; drift throws", () => {
    expect(() =>
      assertPiSolRequest({ id: "gpt-6.2-sol" }, { reasoningEffort: "high", thinkingLevel: "high" })
    ).not.toThrow();
    expect(() => assertPiSolRequest({ id: "gpt-6.1-sol" }, { reasoningEffort: "high" })).toThrow(PiRouteDeniedError);
    expect(() => assertPiSolRequest({ id: "gpt-6.2-sol" }, { reasoningEffort: "medium" })).toThrow(PiRouteDeniedError);
    expect(() => assertPiSolRequest({ id: "gpt-6.2-sol" }, { thinkingLevel: "low" })).toThrow(PiRouteDeniedError);
    expect(() => assertPiSolRequest({ id: "gpt-6.2-sol" }, { effort: "medium" })).toThrow(PiRouteDeniedError);
    expect(() =>
      assertPiSolRequest({ id: "gpt-6.2-sol" }, {}, { model: "gpt-6.1-sol", reasoning: { effort: "high" } })
    ).toThrow(PiRouteDeniedError);
    expect(() =>
      assertPiSolRequest({ id: "gpt-6.2-sol" }, {}, { model: "gpt-6.2-sol", reasoning: { effort: "low" } })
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
    const wrapped = withPiSolTransport(inner);
    const model = { id: "gpt-6.2-sol" };
    type SolStream = (model: unknown, ctx: unknown, options?: Record<string, unknown>) => Promise<unknown>;
    await (wrapped.stream as SolStream)(model, {}, { reasoningEffort: "high", onPayload: undefined });
    await (wrapped.streamSimple as SolStream)(model, {}, { thinkingLevel: "high" });
    expect(seen).toHaveLength(2);
    for (const call of seen) {
      expect((call.model as { id: string }).id).toBe("gpt-6.2-sol");
      expect(String(call.options["reasoningEffort"]).toLowerCase()).toBe("high");
    }
    await expect((wrapped.stream as SolStream)({ id: "other" }, {}, {})).rejects.toThrow(PiRouteDeniedError);
    await expect((wrapped.stream as SolStream)(model, {}, { reasoningEffort: "low" })).rejects.toThrow(
      PiRouteDeniedError
    );
  });

  test("responses builder carries model and high effort; lowered effort refused", () => {
    const request = buildChatGptResponsesRequest({
      accessToken: "dummy-chatgpt-access-1",
      model: "gpt-6.2-sol",
      input: [{ role: "user", content: "hi" }],
    });
    expect(request.body["model"]).toBe("gpt-6.2-sol");
    expect(request.body["reasoning"]).toEqual({ effort: "high" });
    expect(() =>
      buildChatGptResponsesRequest({
        accessToken: "dummy-chatgpt-access-1",
        model: "gpt-6.2-sol",
        input: [{ role: "user", content: "hi" }],
        effort: "medium",
      })
    ).toThrow(ChatGptDeniedError);
    expect(() =>
      buildChatGptResponsesRequest({
        accessToken: "dummy-chatgpt-access-1",
        model: "gpt-6.1-sol",
        input: [{ role: "user" }],
      })
    ).toThrow();
  });
});

describe("sol bearer delivery", () => {
  test("file re-read wins over env; missing fails closed without the value", () => {
    const fileResolved = resolvePiSolBearer(
      { CHATGPT_OSS_ACCESS: "env-bearer", CHATGPT_OSS_ACCESS_FILE: "/f" },
      () => "  file-bearer  extra\n"
    );
    expect(fileResolved.bearer).toBe("file-bearer");
    const envResolved = resolvePiSolBearer({ CHATGPT_OSS_ACCESS: "env-bearer" }, () => {
      throw new Error("must not read");
    });
    expect(envResolved.bearer).toBe("env-bearer");
    const missing = resolvePiSolBearer({}, () => {
      throw new Error("nope");
    });
    expect(missing.bearer).toBeUndefined();
    expect(piSolMissingKeyMessage(missing.filePath, missing.fileError)).not.toContain("bearer");
  });

  test("session deps refuse missing, expired, and platform-key bearers", async () => {
    await expect(createPiSolSessionDeps({ env: {}, readFile: () => "" })).rejects.toThrow(/provider auth failure/);
    await expect(
      createPiSolSessionDeps({
        env: { CHATGPT_OSS_ACCESS: "dummy-bearer", CHATGPT_OSS_EXPIRES_AT_MS: String(Date.now() - 1000) },
      })
    ).rejects.toThrow(/expired/);
    await expect(createPiSolSessionDeps({ env: { CHATGPT_OSS_ACCESS: "sk-abc123" } })).rejects.toThrow(
      /platform API key/
    );
  });

  test("session deps build the openai Sol model with the bearer", async () => {
    const deps = await createPiSolSessionDeps({ env: { CHATGPT_OSS_ACCESS: "dummy-sol-bearer-1" } });
    expect((deps.model as { id?: string }).id).toBe("gpt-6.2-sol");
    expect(deps.bearer).toBe("dummy-sol-bearer-1");
    expect(deps.allowedFetchHosts).toContain("api.openai.com");
  });

  test("cleared bearer mid-session fails closed instead of reusing the stale runtime key", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const inner = {
      stream: async (_model: unknown, _ctx: unknown, options?: Record<string, unknown>) => {
        seen.push({ ...(options ?? {}) });
        return "ok";
      },
    };
    const env: Record<string, string | undefined> = { CHATGPT_OSS_ACCESS: "initial-bearer" };
    const wrapped = withPiSolTransport(inner, {
      env,
      readFile: () => {
        throw new Error("must not read");
      },
      requireBearer: true,
    });
    const model = { id: "gpt-6.2-sol" };
    type SolStream = (model: unknown, ctx: unknown, options?: Record<string, unknown>) => Promise<unknown>;
    await (wrapped.stream as unknown as SolStream)(model, {}, {});
    expect(seen).toHaveLength(1);
    expect(seen[0]?.["apiKey"]).toBe("initial-bearer");
    delete env["CHATGPT_OSS_ACCESS"];
    const failure = await (wrapped.stream as unknown as SolStream)(model, {}, {}).then(
      () => {
        throw new Error("expected provider auth failure");
      },
      (err: unknown) => err
    );
    const message = failure instanceof Error ? failure.message : String(failure);
    expect(message).toMatch(/ProviderAuthError/);
    expect(message).toMatch(/provider auth failure/);
    expect(message).not.toContain("initial-bearer");
    // The stale runtime key is never reused: the inner provider sees no second call.
    expect(seen).toHaveLength(1);
    // Loopback doubles without `requireBearer` keep working with no bearer configured.
    const loopSeen: Array<Record<string, unknown>> = [];
    const loopInner = {
      stream: async (_model: unknown, _ctx: unknown, options?: Record<string, unknown>) => {
        loopSeen.push({ ...(options ?? {}) });
        return "ok";
      },
    };
    const loopWrapped = withPiSolTransport(loopInner, { env: {} });
    await (loopWrapped.stream as unknown as SolStream)(model, {}, {});
    expect(loopSeen).toHaveLength(1);
    expect(loopSeen[0]?.["apiKey"]).toBeUndefined();
  });
});

describe("sol fresh-job dummy boundary", () => {
  test("permitted inference, restart, concurrent renewal shares one POST, revocation fails closed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-sol-boundary-"));
    try {
      const store = new ChatGptFixtureStore(dir);
      await store.persist();
      const before = store.snapshot();
      expect(store.inference(before.access)).toBe(true);
      expect(store.inference("wrong-bearer")).toBe(false);
      await store.restart();
      expect(store.inference(store.snapshot().access)).toBe(true);
      const [first, second] = await Promise.all([store.refresh(), store.refresh()]);
      expect(store.posts).toBe(1);
      expect(first.access).toBe(second.access);
      expect(store.inference(first.access)).toBe(true);
      store.revoke();
      expect(store.inference(first.access)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("shell and non-shell tool views expose no refresh, host, or forge path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-sol-exposure-"));
    try {
      const store = new ChatGptFixtureStore(dir);
      const secret = store.snapshot();
      const shellView = store.childView(["bash", "-lc", "inference --standalone"]);
      const nonShellView = store.childView(["read", "--standalone"]);
      for (const view of [shellView, nonShellView]) {
        expect(chatGptChildViewLeaks(view, secret)).toBeUndefined();
        expect(JSON.stringify(view)).not.toContain(secret.refresh);
        expect(view.endpoints.join(" ")).not.toContain("oauth/token");
        expect(Object.keys(view.env).join(" ")).not.toMatch(/FORGE|GITEA|GITHUB|WEBHOOK|SECRETS/);
        expect(view.env["CHATGPT_OSS_REFRESH"]).toBeUndefined();
        const shellOutput = `inference with ${view.access}`;
        const logLine = `tool result ${view.access}`;
        const sessionExport = JSON.stringify(view);
        expect(shellOutput).not.toContain(secret.refresh);
        expect(logLine).not.toContain(secret.refresh);
        expect(sessionExport).not.toContain(secret.refresh);
      }
      expect(shellView.env["HOME"]).toBe("/empty-job-home");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
