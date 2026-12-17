import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rejectEvalPiCandidate, resolveEvalPiRoute, resolveEvalPiRouteNamed } from "../src/eval_harness.ts";
import { PI_ALLOWED_ROUTES_ENV, PI_PROFILES_FILE_ENV, validatePiStartupEnv } from "../src/pi_env.ts";
import {
  checkWireCandidateConversation,
  checkWireCandidateRequest,
  GO_WIRE_EFFORT_MAX,
  GO_WIRE_EMBER_MODEL,
  GO_WIRE_FLASH_MODEL,
  GO_WIRE_FLASH_PATH,
  GO_WIRE_RESPONSES_PATH,
  wireEffectiveMax,
} from "../src/pi_go_candidate_wire.ts";
import { checkWireTools, REVIEW_EXPECTED_JUMI_TOOLS } from "../src/pi_go_wire_probe.ts";
import { runPiHop } from "../src/pi_hop.ts";
import {
  assertPiGoCandidateRequest,
  isPiGoCandidateModel,
  PI_GO_CANDIDATE_MODEL_IDS,
  PI_GO_CANDIDATE_PROVIDER_ID,
  PI_GO_CREDENTIAL_REF,
  PI_GO_EFFORT_MAX,
  PI_GO_EMBER_MODEL_ID,
  PI_GO_EMBER_POOL,
  PI_GO_EMBER_SKU,
  PI_GO_FLASH_MODEL_ID,
  PI_GO_FLASH_POOL,
  PI_GO_FLASH_SKU,
  PI_GO_INFERENCE_ENDPOINT,
  PI_GO_MODEL_ID,
  PI_GO_PAID_EMBER_MODEL_ID,
  PI_GO_PAID_EMBER_POOL,
  PI_GO_PAID_EMBER_SKU,
  PI_GO_PAYER,
  PI_GO_PROVIDER_ID,
  piGoCandidatePoolForModel,
  piGoCandidateSkuForModel,
  selectPiGoCandidateRoute,
  selectPiGoEmberRoute,
  selectPiGoFlashRoute,
  selectPiGoRoute,
  withPiGoCandidateTransport,
} from "../src/pi_opencode_go.ts";
import { type PiProfileCatalog, PiRouteDeniedError, PiRouteNotAllowedError } from "../src/pi_profiles.ts";
import { createPiGoSessionDeps, createPiSessionDepsForRoute } from "../src/pi_runtime.ts";
import { orderPiWorkerRouteNames, resolvePiReviewRouteNames } from "../src/pi_writer_review.ts";

function flashDef(overrides: Record<string, unknown> = {}) {
  return {
    provider: PI_GO_PROVIDER_ID,
    model: PI_GO_FLASH_MODEL_ID,
    effort: "max",
    endpoint: PI_GO_INFERENCE_ENDPOINT,
    fundingPool: PI_GO_FLASH_POOL,
    payer: PI_GO_PAYER,
    credentialRef: PI_GO_CREDENTIAL_REF,
    scopes: ["public"],
    sku: PI_GO_FLASH_SKU,
    ...overrides,
  };
}

function emberDef(overrides: Record<string, unknown> = {}) {
  return {
    provider: PI_GO_PROVIDER_ID,
    model: PI_GO_EMBER_MODEL_ID,
    effort: "max",
    endpoint: PI_GO_INFERENCE_ENDPOINT,
    fundingPool: PI_GO_EMBER_POOL,
    payer: PI_GO_PAYER,
    credentialRef: PI_GO_CREDENTIAL_REF,
    scopes: ["public"],
    sku: PI_GO_EMBER_SKU,
    ...overrides,
  };
}

function sparkDef() {
  return {
    provider: PI_GO_PROVIDER_ID,
    model: PI_GO_MODEL_ID,
    endpoint: "https://opencode.ai/zen/go/v1",
    fundingPool: "go-pool",
    payer: "go-subscription",
    credentialRef: "env:EXAMPLE_GO_KEY",
    scopes: ["public"],
    sku: "contributor",
  };
}

describe("Go candidate exact tuples", () => {
  test("Flash and Ember carry the exact public-only Go tuples at max", () => {
    expect(PI_GO_FLASH_MODEL_ID).toBe("deepseek-v4.1-flash");
    expect(GO_WIRE_FLASH_MODEL).toBe(PI_GO_FLASH_MODEL_ID);
    expect(PI_GO_EMBER_MODEL_ID).toBe("muse-ember-1.1-free");
    expect(GO_WIRE_EMBER_MODEL).toBe(PI_GO_EMBER_MODEL_ID);
    expect(GO_WIRE_EFFORT_MAX).toBe("max");
    expect(PI_GO_CANDIDATE_PROVIDER_ID).toBe("opencode-go");
    expect(PI_GO_FLASH_SKU).toBe("standard");
    expect(PI_GO_EMBER_SKU).toBe("free");
    expect(PI_GO_PAYER).toBe("go-subscription");
    expect(PI_GO_CREDENTIAL_REF).toBe("env:OPENCODE_API_KEY");
    expect(PI_GO_INFERENCE_ENDPOINT).toBe("https://opencode.ai/inference/go");
    expect(PI_GO_EFFORT_MAX).toBe("max");
    expect(PI_GO_FLASH_POOL).toBe("go-pool");
    expect(PI_GO_EMBER_POOL).toBe("go-ember-free");
    expect(PI_GO_PAID_EMBER_MODEL_ID).toBe("muse-ember-1.1");
    expect(PI_GO_PAID_EMBER_SKU).toBe("standard");
    expect(PI_GO_PAID_EMBER_POOL).toBe("go-pool");
    expect(piGoCandidatePoolForModel(PI_GO_FLASH_MODEL_ID)).toBe("go-pool");
    expect(piGoCandidatePoolForModel(PI_GO_EMBER_MODEL_ID)).toBe("go-ember-free");
    expect(piGoCandidatePoolForModel(PI_GO_PAID_EMBER_MODEL_ID)).toBe("go-pool");
    expect(PI_GO_CANDIDATE_MODEL_IDS).toEqual([PI_GO_FLASH_MODEL_ID, PI_GO_EMBER_MODEL_ID, PI_GO_PAID_EMBER_MODEL_ID]);
    expect(piGoCandidateSkuForModel(PI_GO_FLASH_MODEL_ID)).toBe("standard");
    expect(piGoCandidateSkuForModel(PI_GO_EMBER_MODEL_ID)).toBe("free");
    expect(piGoCandidateSkuForModel(PI_GO_PAID_EMBER_MODEL_ID)).toBe("standard");
    expect(isPiGoCandidateModel(PI_GO_FLASH_MODEL_ID)).toBe(true);
    expect(isPiGoCandidateModel(PI_GO_EMBER_MODEL_ID)).toBe(true);
    expect(isPiGoCandidateModel(PI_GO_PAID_EMBER_MODEL_ID)).toBe(true);
    expect(isPiGoCandidateModel(PI_GO_MODEL_ID)).toBe(false);
  });

  test("Spark is preserved with its zen endpoint and no explicit effort", () => {
    const route = selectPiGoRoute("pi-go-spark", { "pi-go-spark": sparkDef() } as never, ["pi-go-spark"], {
      scope: "public",
    });
    expect(route.model).toBe(PI_GO_MODEL_ID);
    expect(route.endpoint).toBe("https://opencode.ai/zen/go/v1");
    expect(route.effort).toBeUndefined();
  });

  test("candidate selection needs explicit FORGE=github and public scope", () => {
    const catalog = { flash: flashDef(), ember: emberDef() } as never;
    const flash = selectPiGoFlashRoute("flash", catalog, ["flash", "ember"], { scope: "public", forge: "github" });
    expect(flash.model).toBe(PI_GO_FLASH_MODEL_ID);
    expect(flash.effort).toBe("max");
    const ember = selectPiGoEmberRoute("ember", catalog, ["flash", "ember"], { scope: "public", forge: "github" });
    expect(ember.model).toBe(PI_GO_EMBER_MODEL_ID);
    expect(() => selectPiGoFlashRoute("flash", catalog, ["flash"], { scope: "public", forge: "gitea" })).toThrow(
      PiRouteDeniedError
    );
    expect(() => selectPiGoFlashRoute("flash", catalog, ["flash"], { scope: "public" })).toThrow(PiRouteDeniedError);
    expect(() => selectPiGoEmberRoute("ember", catalog, ["ember"], { scope: "public", forge: "" })).toThrow(
      PiRouteDeniedError
    );
    expect(() => selectPiGoCandidateRoute("flash", catalog, ["flash"], { scope: "private", forge: "github" })).toThrow(
      Error
    );
  });

  test("unknown/mismatched model, effort, SKU, funding, credential, endpoint are denied", () => {
    const base = flashDef();
    const cases: Array<[string, Record<string, unknown>]> = [
      ["model", { ...base, model: "deepseek-v4.1-flash-123" }],
      ["dated-alias", { ...base, model: "deepseek-flash" }],
      ["zen", { ...base, provider: "opencode", endpoint: "https://opencode.ai/zen/v1" }],
      ["effort", { ...base, effort: "high" }],
      ["effort-missing", { ...base, effort: undefined }],
      ["sku", { ...base, sku: "free" }],
      ["pool", { ...base, fundingPool: "go-ember-free" }],
      ["payer", { ...base, payer: "workspace-balance" }],
      ["credential", { ...base, credentialRef: "env:EXAMPLE_GO_KEY" }],
      ["endpoint", { ...base, endpoint: "https://opencode.ai/zen/go/v1" }],
      ["scopes-private", { ...base, scopes: ["public", "private"] }],
      ["scopes-empty", { ...base, scopes: [] }],
    ];
    for (const [label, def] of cases) {
      expect(
        () => selectPiGoFlashRoute("flash", { flash: def } as never, ["flash"], { scope: "public", forge: "github" }),
        label
      ).toThrow(PiRouteDeniedError);
    }
    // Ember with Flash pool is rejected (required pool relationship).
    expect(() =>
      selectPiGoEmberRoute("ember", { ember: emberDef({ fundingPool: "go-pool" }) } as never, ["ember"], {
        scope: "public",
        forge: "github",
      })
    ).toThrow(PiRouteDeniedError);
    // Flash with Ember pool is rejected even when deployed alone.
    expect(() =>
      selectPiGoFlashRoute("flash", { flash: flashDef({ fundingPool: "go-ember-free" }) } as never, ["flash"], {
        scope: "public",
        forge: "github",
      })
    ).toThrow(PiRouteDeniedError);
    // Lookalikes never admit.
    expect(() =>
      selectPiGoCandidateRoute("x", { x: flashDef({ model: "deepseek-v4.1-flash-free" }) } as never, ["x"], {
        scope: "public",
        forge: "github",
      })
    ).toThrow(PiRouteDeniedError);
  });

  test("disabled route stays off; repo narrowing never expands", async () => {
    const catalog = { flash: flashDef() } as never;
    expect(() => selectPiGoFlashRoute("flash", catalog, [], { scope: "public", forge: "github" })).toThrow(
      PiRouteNotAllowedError
    );
    // Spark selection still refuses candidates without substitution.
    expect(() => selectPiGoRoute("flash", { flash: flashDef() } as never, ["flash"], { scope: "public" })).toThrow(
      PiRouteDeniedError
    );
  });
});

describe("Go candidate startup validation", () => {
  async function validate(catalog: Record<string, unknown>, allowlist: string, forge?: string) {
    const dir = await mkdtemp(join(tmpdir(), "jumi-pi-cand-startup-"));
    try {
      const path = join(dir, "profiles.json");
      await writeFile(path, JSON.stringify(catalog));
      return validatePiStartupEnv(
        {
          [PI_PROFILES_FILE_ENV]: path,
          [PI_ALLOWED_ROUTES_ENV]: allowlist,
          ...(forge !== undefined ? { FORGE: forge } : {}),
        },
        undefined as never
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  test("exact Flash and Ember tuples validate with FORGE=github; Spark stays", async () => {
    const out = await validate(
      { spark: sparkDef(), flash: flashDef(), ember: emberDef() },
      "spark,flash,ember",
      "github"
    );
    expect(out.allowlist).toEqual(["spark", "flash", "ember"]);
  });

  test("Flash alone still needs go-pool; Ember alone still needs go-ember-free", async () => {
    await expect(validate({ flash: flashDef({ fundingPool: "other" }) }, "flash", "github")).rejects.toThrow(
      "route not wired"
    );
    await expect(validate({ ember: emberDef({ fundingPool: "go-pool" }) }, "ember", "github")).rejects.toThrow(
      "route not wired"
    );
  });

  test("Gitea and missing forge refuse candidates before fetch without changing Spark", async () => {
    await expect(validate({ flash: flashDef() }, "flash", "gitea")).rejects.toThrow("FORGE=github");
    await expect(validate({ ember: emberDef() }, "ember", undefined)).rejects.toThrow("FORGE=github");
    await expect(validate({ ember: emberDef() }, "ember", "")).rejects.toThrow("FORGE=github");
    // Spark still validates without a forge.
    const sparkOnly = await validate({ spark: sparkDef() }, "spark", undefined);
    expect(sparkOnly.allowlist).toEqual(["spark"]);
    const sparkGitea = await validate({ spark: sparkDef() }, "spark", "gitea");
    expect(sparkGitea.allowlist).toEqual(["spark"]);
  });

  test("private scope on candidates fails startup; unknown scope fails", async () => {
    await expect(validate({ flash: flashDef({ scopes: ["public", "private"] }) }, "flash", "github")).rejects.toThrow(
      /private|route not wired/
    );
    await expect(validate({ flash: flashDef({ scopes: ["secret"] }) }, "flash", "github")).rejects.toThrow(
      /unknown scope/
    );
  });
});

describe("Go candidate transport enforces max", () => {
  test("exact model plus max passes; drift throws before fetch", () => {
    expect(() => assertPiGoCandidateRequest({ id: PI_GO_FLASH_MODEL_ID }, { reasoningEffort: "max" })).not.toThrow();
    expect(() => assertPiGoCandidateRequest({ id: PI_GO_EMBER_MODEL_ID }, { thinkingLevel: "max" })).not.toThrow();
    expect(() => assertPiGoCandidateRequest({ id: PI_GO_MODEL_ID }, { reasoningEffort: "max" })).toThrow(
      PiRouteDeniedError
    );
    expect(() => assertPiGoCandidateRequest({ id: PI_GO_FLASH_MODEL_ID }, { reasoningEffort: "high" })).toThrow(
      PiRouteDeniedError
    );
    expect(() => assertPiGoCandidateRequest({ id: PI_GO_EMBER_MODEL_ID }, { effort: "low" })).toThrow(
      PiRouteDeniedError
    );
    expect(() => assertPiGoCandidateRequest({ id: PI_GO_FLASH_MODEL_ID }, {}, { model: PI_GO_EMBER_MODEL_ID })).toThrow(
      PiRouteDeniedError
    );
    expect(() =>
      assertPiGoCandidateRequest(
        { id: PI_GO_FLASH_MODEL_ID },
        {},
        { model: PI_GO_FLASH_MODEL_ID, reasoning_effort: "high" }
      )
    ).toThrow(PiRouteDeniedError);
  });

  test("candidate wrapper fills missing effort with max and rejects drift", async () => {
    let seen: Record<string, unknown> | undefined;
    const inner = {
      stream: async (_m: unknown, _c: unknown, opts?: Record<string, unknown>) => {
        seen = opts;
        return "ok";
      },
    };
    const wrapped = withPiGoCandidateTransport(inner);
    await wrapped.stream({ id: PI_GO_FLASH_MODEL_ID }, {}, {});
    expect(seen?.["reasoningEffort"]).toBe("max");
    expect(seen?.["thinkingLevel"]).toBe("max");
    await expect(wrapped.stream({ id: PI_GO_MODEL_ID }, {}, {})).rejects.toThrow(PiRouteDeniedError);
    await expect(wrapped.stream({ id: PI_GO_FLASH_MODEL_ID }, {}, { reasoningEffort: "high" })).rejects.toThrow(
      PiRouteDeniedError
    );
  });
});

describe("Go candidate sessions build the exact model", () => {
  test("createPiGoSessionDeps defaults to Spark; modelId selects Flash/Ember without substitution", async () => {
    const spark = await createPiGoSessionDeps({ env: { OPENCODE_API_KEY: "k" } });
    expect((spark.model as { id: string }).id).toBe(PI_GO_MODEL_ID);
    const flash = await createPiGoSessionDeps({ env: { OPENCODE_API_KEY: "k" }, modelId: PI_GO_FLASH_MODEL_ID });
    expect((flash.model as { id: string }).id).toBe(PI_GO_FLASH_MODEL_ID);
    const ember = await createPiGoSessionDeps({ env: { OPENCODE_API_KEY: "k" }, modelId: PI_GO_EMBER_MODEL_ID });
    expect((ember.model as { id: string }).id).toBe(PI_GO_EMBER_MODEL_ID);
    await expect(createPiGoSessionDeps({ env: { OPENCODE_API_KEY: "k" }, modelId: "other" })).rejects.toThrow(
      /not a wired Go model/
    );
    await expect(createPiGoSessionDeps({ env: {} })).rejects.toThrow(/OPENCODE_API_KEY/);
  });

  test("createPiSessionDepsForRoute dispatches Spark, Flash, and Ember by route model", async () => {
    for (const model of [PI_GO_MODEL_ID, PI_GO_FLASH_MODEL_ID, PI_GO_EMBER_MODEL_ID] as const) {
      const endpoint = model === PI_GO_MODEL_ID ? "https://opencode.ai/zen/go/v1" : PI_GO_INFERENCE_ENDPOINT;
      const deps = await createPiSessionDepsForRoute({ provider: PI_GO_PROVIDER_ID, model, endpoint }, "ses_routed", {
        env: { OPENCODE_API_KEY: "k" },
      });
      expect((deps.model as { id: string }).id).toBe(model);
    }
    await expect(
      createPiSessionDepsForRoute(
        { provider: PI_GO_PROVIDER_ID, model: "unknown", endpoint: PI_GO_INFERENCE_ENDPOINT },
        "ses_x",
        { env: { OPENCODE_API_KEY: "k" } }
      )
    ).rejects.toThrow(/no wired session/);
  });
});

describe("evals keep the new profiles out until they can account for them", () => {
  function deploymentFor(model: string) {
    const def = model === PI_GO_FLASH_MODEL_ID ? flashDef() : model === PI_GO_EMBER_MODEL_ID ? emberDef() : sparkDef();
    return { catalog: { route: def } as never, allowlist: ["route"] };
  }

  test("first selection rejects candidates before inference in both evals", () => {
    // Both worker and review evals share resolveEvalPiRoute: Flash/Ember first
    // routes are refused before any fixture starts.
    expect(() => resolveEvalPiRoute(deploymentFor(PI_GO_FLASH_MODEL_ID) as never)).toThrow(/candidate/);
    expect(() => resolveEvalPiRoute(deploymentFor(PI_GO_EMBER_MODEL_ID) as never)).toThrow(/candidate/);
    // Spark still resolves.
    const sparkCatalog = {
      catalog: { "pi-go-spark": sparkDef() } as never,
      allowlist: ["pi-go-spark"],
    };
    // Loopback Spark with the zen endpoint resolves via the Go selector.
    expect(() => resolveEvalPiRoute(sparkCatalog as never)).not.toThrow();
  });

  test("named selection rejects candidates before inference", () => {
    const flashDep = { catalog: { flash: flashDef() } as never, allowlist: ["flash"] };
    const emberDep = { catalog: { ember: emberDef() } as never, allowlist: ["ember"] };
    expect(() => resolveEvalPiRouteNamed("flash", flashDep as never)).toThrow(/candidate/);
    expect(() => resolveEvalPiRouteNamed("ember", emberDep as never)).toThrow(/candidate/);
    expect(() => rejectEvalPiCandidate(flashDep as never, "flash")).toThrow(/candidate/);
  });
});

describe("candidate wire checks", () => {
  test("exact path, model, and effective max pass on each turn", () => {
    const flashTools = [{ name: "codemode", description: "code mode", parameters: { type: "object" } }];
    const emberTools = [{ name: "codemode", description: "code mode", parameters: { type: "object" } }];
    const flashBody = { reasoning_effort: "max", thinking: { type: "enabled" } };
    const err = checkWireCandidateRequest(
      {
        method: "POST",
        url: "https://opencode.ai/inference/go/openai/v1/chat/completions",
        headers: {
          authorization: "Bearer k",
          "x-opencode-session": "ses_" + "b".repeat(32),
          "User-Agent": "jumi/1.0",
          "x-opencode-client": "jumi",
        },
        body: JSON.stringify({
          model: PI_GO_FLASH_MODEL_ID,
          tools: flashTools,
          ...flashBody,
          messages: [{ role: "user", content: "GO-WIRE-PROBE-BASE hi GO-WIRE-PROBE-PROMPT" }],
        }),
      },
      {
        expectedModel: PI_GO_FLASH_MODEL_ID,
        expectedPath: GO_WIRE_FLASH_PATH,
        expectedJumi: [],
        baseMarker: "GO-WIRE-PROBE-BASE",
        promptMarker: "GO-WIRE-PROBE-PROMPT",
      }
    );
    expect(err).toBeNull();
    const emberErr = checkWireCandidateRequest(
      {
        method: "POST",
        url: "https://opencode.ai/inference/go/openai/v1/responses",
        headers: {
          authorization: "Bearer k",
          "x-opencode-session": "ses_" + "c".repeat(32),
          "User-Agent": "jumi/1.0",
          "x-opencode-client": "jumi",
        },
        body: JSON.stringify({
          model: PI_GO_EMBER_MODEL_ID,
          tools: emberTools,
          reasoning: { effort: "max" },
          input: [{ role: "user", content: "GO-WIRE-PROBE-BASE hi GO-WIRE-PROBE-PROMPT" }],
        }),
      },
      {
        expectedModel: PI_GO_EMBER_MODEL_ID,
        expectedPath: GO_WIRE_RESPONSES_PATH,
        expectedJumi: [],
        baseMarker: "GO-WIRE-PROBE-BASE",
        promptMarker: "GO-WIRE-PROBE-PROMPT",
      }
    );
    expect(emberErr).toBeNull();
  });

  test("Spark substitution, wrong path, and lowered effort fail", () => {
    const base = {
      method: "POST",
      url: "https://opencode.ai/inference/go/openai/v1/chat/completions",
      headers: {
        authorization: "Bearer k",
        "x-opencode-session": "ses_" + "d".repeat(32),
        "User-Agent": "jumi/1.0",
        "x-opencode-client": "jumi",
      },
    };
    const sparkSwap = checkWireCandidateRequest(
      { ...base, body: JSON.stringify({ model: PI_GO_MODEL_ID, tools: [], reasoning_effort: "max" }) },
      {
        expectedModel: PI_GO_FLASH_MODEL_ID,
        expectedPath: GO_WIRE_FLASH_PATH,
        expectedJumi: [],
        baseMarker: "a",
        promptMarker: "b",
      }
    );
    expect(sparkSwap).toMatch(/model/i);
    const wrongPath = checkWireCandidateRequest(
      {
        ...base,
        url: "https://opencode.ai/inference/go/openai/v1/responses",
        body: JSON.stringify({ model: PI_GO_FLASH_MODEL_ID, tools: [], reasoning_effort: "max" }),
      },
      {
        expectedModel: PI_GO_FLASH_MODEL_ID,
        expectedPath: GO_WIRE_FLASH_PATH,
        expectedJumi: [],
        baseMarker: "a",
        promptMarker: "b",
      }
    );
    expect(wrongPath).toMatch(/path/i);
    const lowered = checkWireCandidateRequest(
      { ...base, body: JSON.stringify({ model: PI_GO_FLASH_MODEL_ID, tools: [], reasoning_effort: "high" }) },
      {
        expectedModel: PI_GO_FLASH_MODEL_ID,
        expectedPath: GO_WIRE_FLASH_PATH,
        expectedJumi: [],
        baseMarker: "a",
        promptMarker: "b",
      }
    );
    expect(lowered).toMatch(/max|effort/i);
    expect(wireEffectiveMax(JSON.stringify({ reasoning_effort: "high" }))).toMatch(/max|effort/i);
    expect(wireEffectiveMax(JSON.stringify({ reasoning_effort: "max" }))).toBeNull();
    // Declared tools still enforced for candidates.
    expect(checkWireTools([], REVIEW_EXPECTED_JUMI_TOOLS)).toMatch(/jumi_/);
  });

  test("candidate conversation checks every turn plus session continuity", () => {
    const codemode = { name: "codemode", description: "c", parameters: { type: "object" } };
    const mk = (_n: number) => ({
      method: "POST",
      url: "https://opencode.ai/inference/go/openai/v1/responses",
      headers: {
        authorization: "Bearer k",
        "x-opencode-session": "ses_" + "e".repeat(32),
        "User-Agent": "jumi/1.0",
        "x-opencode-client": "jumi",
      },
      body: JSON.stringify({
        model: PI_GO_EMBER_MODEL_ID,
        tools: [codemode],
        reasoning: { effort: "max" },
        input: "BASE PROMPT",
      }),
    });
    const ok = checkWireCandidateConversation([mk(0), mk(1)], {
      expectedModel: PI_GO_EMBER_MODEL_ID,
      expectedPath: GO_WIRE_RESPONSES_PATH,
      expectedJumi: [],
      baseMarker: "BASE",
      promptMarker: "PROMPT",
      turns: 1,
    });
    expect(ok).toBeNull();
    const badCount = checkWireCandidateConversation([mk(0)], {
      expectedModel: PI_GO_EMBER_MODEL_ID,
      expectedPath: GO_WIRE_RESPONSES_PATH,
      expectedJumi: [],
      baseMarker: "BASE",
      promptMarker: "PROMPT",
      turns: 1,
    });
    expect(badCount).toMatch(/want 2/);
  });
});

describe("two-profile candidate chain with writer/reviewer routing", () => {
  function catalog(): PiProfileCatalog {
    return { flash: flashDef() as never, ember: emberDef() as never };
  }

  test("either can start; writer family sticks for fixes and the other model reviews", () => {
    const names = ["flash", "ember"];
    // Fresh implement: random start once (either candidate may start).
    const first = orderPiWorkerRouteNames({ names, catalog: catalog(), enabled: true, random: () => 0.1 });
    const second = orderPiWorkerRouteNames({ names, catalog: catalog(), enabled: true, random: () => 0.9 });
    expect(first[0]).not.toBe(second[0]);
    // Follow-up prefers the actual writer family for fixes.
    const flashFamily = "opencode-go|deepseek-v4.1-flash";
    const stuck = orderPiWorkerRouteNames({
      names,
      catalog: catalog(),
      enabled: true,
      writerFamilies: [flashFamily],
    });
    expect(stuck[0]).toBe("flash");
    // Review prefers the non-writer family with same-family fallback disclosed.
    const review = resolvePiReviewRouteNames({
      names,
      catalog: catalog(),
      provenance: {
        status: "ready",
        contributors: [{ type: "opencode-go", model: "deepseek-v4.1-flash" }],
        headSha: "abc",
      } as never,
      enabled: true,
    });
    expect(review.routes[0]).toBe("ember");
    expect(review.fallbackAtSelection).toBe(false);
    const sameFamily = resolvePiReviewRouteNames({
      names: ["flash"],
      catalog: catalog(),
      provenance: {
        status: "ready",
        contributors: [{ type: "opencode-go", model: "deepseek-v4.1-flash" }],
        headSha: "abc",
      } as never,
      enabled: true,
    });
    expect(sameFamily.fallbackAtSelection).toBe(true);
  });

  test("quota on one pool hops to the other; an exhausted pool is never retried via an alias", async () => {
    const leases = { isLeaseHeld: async () => true, isCancelled: async () => false, isWorktreeSafe: async () => true };
    // Flash quota -> Ember runs (distinct pools).
    const hop1 = await runPiHop({
      routes: ["flash", "ember"],
      catalog: catalog(),
      deploymentAllowlist: ["flash", "ember"],
      scope: "public",
      role: "implement",
      lease: leases,
      invoke: async (route) => {
        if (route.name === "flash") {
          return { kind: "quota", retryable: true, quota: { resetting: false, retryAfterMs: 1000 } };
        }
        return { kind: "ok", message: "ember ok" };
      },
    });
    expect(hop1.status).toBe("ok");
    expect(hop1.route?.name).toBe("ember");
    expect(hop1.exhaustedPools).toContain("go-pool");
    // Ember quota -> Flash runs (other direction).
    const hop2 = await runPiHop({
      routes: ["ember", "flash"],
      catalog: catalog(),
      deploymentAllowlist: ["ember", "flash"],
      scope: "public",
      role: "review",
      lease: leases,
      invoke: async (route) => {
        if (route.name === "ember") {
          return { kind: "quota", retryable: true, quota: { resetting: false } };
        }
        return { kind: "ok", message: "flash ok" };
      },
    });
    expect(hop2.status).toBe("ok");
    expect(hop2.route?.name).toBe("flash");
    // Retryable provider-failure also hops.
    const hop3 = await runPiHop({
      routes: ["flash", "ember"],
      catalog: catalog(),
      deploymentAllowlist: ["flash", "ember"],
      scope: "public",
      role: "implement",
      lease: leases,
      invoke: async (route) => {
        if (route.name === "flash") return { kind: "provider-failure", retryable: true, message: "503" };
        return { kind: "ok", message: "ember ok" };
      },
    });
    expect(hop3.status).toBe("ok");
    expect(hop3.route?.name).toBe("ember");
    // Same-pool alias is skipped, not retried.
    const aliased: PiProfileCatalog = {
      flash: flashDef() as never,
      "flash-alias": flashDef() as never,
    };
    const hop4 = await runPiHop({
      routes: ["flash", "flash-alias"],
      catalog: aliased,
      deploymentAllowlist: ["flash", "flash-alias"],
      scope: "public",
      role: "implement",
      lease: leases,
      invoke: async () => ({ kind: "quota", retryable: true, quota: { resetting: false } }),
    });
    expect(hop4.status).toBe("failed");
    expect(hop4.reason).toMatch(/pool-exhausted/);
    // Terminal denials never hop as quota; the next route still gets its own
    // handoff check, so two denials refuse without inference on the second
    // denied route still counting as an attempt. Cancellation refuses.
    const denied = await runPiHop({
      routes: ["flash", "ember"],
      catalog: catalog(),
      deploymentAllowlist: ["flash", "ember"],
      scope: "public",
      role: "implement",
      lease: leases,
      invoke: async () => ({ kind: "denied", retryable: false, message: "no" }),
    });
    expect(denied.status).toBe("refused");
    const cancelled = await runPiHop({
      routes: ["flash", "ember"],
      catalog: catalog(),
      deploymentAllowlist: ["flash", "ember"],
      scope: "public",
      role: "implement",
      lease: { ...leases, isCancelled: async () => true },
      invoke: async () => ({ kind: "ok", message: "must not run" }),
    });
    expect(cancelled.status).toBe("refused");
  });

  test("disabled routing keeps ordinary order; retry bounds hold at two routes", () => {
    const names = ["flash", "ember"];
    const disabled = orderPiWorkerRouteNames({ names, catalog: catalog(), enabled: false, random: () => 0.9 });
    expect(disabled).toEqual(names);
    expect(
      resolvePiReviewRouteNames({
        names,
        catalog: catalog(),
        provenance: { status: "unknown" } as never,
        enabled: true,
      }).diagnostic
    ).toMatch(/independence-not-established/);
  });
});
