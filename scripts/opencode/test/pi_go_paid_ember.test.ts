import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EVAL_SPEND_UNMEASURABLE_MARKER,
  evalListEstimateUsdFrom,
  evalSpendForRun,
  loadEvalPiDeployment,
  readEvalSpendFile,
  resolveEvalPiRouteNamed,
} from "../src/eval_harness.ts";
import { makeReviewApi } from "../src/forge_fake.ts";
import { PI_ALLOWED_ROUTES_ENV, PI_PROFILES_FILE_ENV, validatePiStartupEnv } from "../src/pi_env.ts";
import {
  checkWireCandidateConversation,
  checkWireCandidateRequest,
  GO_WIRE_RESPONSES_PATH,
  GO_WIRE_RESPONSES_URL,
} from "../src/pi_go_candidate_wire.ts";
import {
  assertPiGoPaidEmberModelRegistration,
  piGoPaidEmberModelDefinition,
  piGoProviderWithPaidEmber,
} from "../src/pi_go_paid_ember_model.ts";
import { REVIEW_EXPECTED_JUMI_TOOLS, WORKER_EXPECTED_JUMI_TOOLS } from "../src/pi_go_wire_probe.ts";
import { runPiHop } from "../src/pi_hop.ts";
import {
  PI_GO_CANDIDATE_MODEL_IDS,
  PI_GO_CREDENTIAL_REF,
  PI_GO_EFFORT_MAX,
  PI_GO_EMBER_MODEL_ID,
  PI_GO_FLASH_MODEL_ID,
  PI_GO_INFERENCE_ENDPOINT,
  PI_GO_MODEL_ID,
  PI_GO_PAID_EMBER_COST_PER_MILLION_USD,
  PI_GO_PAID_EMBER_MODEL_ID,
  PI_GO_PAID_EMBER_POOL,
  PI_GO_PAID_EMBER_RESPONSES_BASE_URL,
  PI_GO_PAID_EMBER_SKU,
  PI_GO_PAYER,
  PI_GO_PROVIDER_ID,
  selectPiGoCandidateRoute,
  withPiGoCandidateTransport,
} from "../src/pi_opencode_go.ts";
import {
  classifyPiProviderOutcome,
  formatPiAttemptDiag,
  narrowPiRoutesWithRepo,
  type PiProviderOutcome,
  PiRouteDeniedError,
  PiRouteNotAllowedError,
} from "../src/pi_profiles.ts";
import { runPiReviewAttempt } from "../src/pi_review.ts";
import { createPiGoSessionDeps, createPiSessionDepsForRoute, piScopeForRepo } from "../src/pi_runtime.ts";
import { runPiWorkerAttempt } from "../src/pi_worker.ts";
import {
  disclosePiReviewVerdict,
  piApplyReviewDisclosure,
  piIsSameFamilyReview,
  piWriterFamiliesFromLookup,
  resolvePiReviewRouteNames,
} from "../src/pi_writer_review.ts";
import type { ReviewApi } from "../src/ports.ts";
import { loadReviewEvalFixture, runReviewEvalCase } from "../src/review_eval.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { ReviewVerdictStore } from "../src/review_verdict_store.ts";
import { processEngineTick } from "../src/server.ts";
import { loadWorkerEvalFixture, runWorkerEval, runWorkerEvalCase } from "../src/worker_eval.ts";
import { WorkerResultStore } from "../src/worker_mcp.ts";
import { makeConfig, makeFile, makeJob } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs } from "./harness/temp.ts";

const PAID_EMBER_MODEL = "muse-ember-1.1";
const FLASH_MODEL = "deepseek-v4.1-flash";
const FREE_EMBER_MODEL = "muse-ember-1.1-free";
const SPARK_MODEL = "muse-spark-1.3-contributor";
const GO_ENDPOINT = "https://opencode.ai/inference/go";
const GO_RESPONSES_URL = "https://opencode.ai/inference/go/openai/v1/responses";
const DUMMY_KEY = "probe-dummy-key";
const PROFILE_NAME = "pi-go-ember";

function paidEmberDef(overrides: Record<string, unknown> = {}) {
  return {
    provider: PI_GO_PROVIDER_ID,
    model: PAID_EMBER_MODEL,
    effort: "max",
    endpoint: GO_ENDPOINT,
    fundingPool: PI_GO_PAID_EMBER_POOL,
    payer: PI_GO_PAYER,
    credentialRef: PI_GO_CREDENTIAL_REF,
    scopes: ["public"],
    sku: PI_GO_PAID_EMBER_SKU,
    ...overrides,
  };
}

function flashDef(overrides: Record<string, unknown> = {}) {
  return {
    provider: PI_GO_PROVIDER_ID,
    model: FLASH_MODEL,
    effort: "max",
    endpoint: GO_ENDPOINT,
    fundingPool: "go-pool",
    payer: PI_GO_PAYER,
    credentialRef: PI_GO_CREDENTIAL_REF,
    scopes: ["public"],
    sku: "standard",
    ...overrides,
  };
}

function freeEmberDef(overrides: Record<string, unknown> = {}) {
  return {
    provider: PI_GO_PROVIDER_ID,
    model: FREE_EMBER_MODEL,
    effort: "max",
    endpoint: GO_ENDPOINT,
    fundingPool: "go-ember-free",
    payer: PI_GO_PAYER,
    credentialRef: PI_GO_CREDENTIAL_REF,
    scopes: ["public"],
    sku: "free",
    ...overrides,
  };
}

function sparkDef() {
  return {
    provider: PI_GO_PROVIDER_ID,
    model: SPARK_MODEL,
    endpoint: "https://opencode.ai/zen/go/v1",
    fundingPool: "go-pool",
    payer: PI_GO_PAYER,
    credentialRef: "env:EXAMPLE_GO_KEY",
    scopes: ["public"],
    sku: "contributor",
  };
}

async function writeProfiles(dir: string, catalog: Record<string, unknown>, name = "profiles.json") {
  const path = join(dir, name);
  await writeFile(path, JSON.stringify(catalog));
  return path;
}

async function validateCatalog(
  catalog: Record<string, unknown>,
  allowlist: string,
  forge?: string
): Promise<ReturnType<typeof validatePiStartupEnv>> {
  const dir = await mkdtemp(join(tmpdir(), "jumi-paid-ember-startup-"));
  try {
    const path = await writeProfiles(dir, catalog);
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

type WireTurn = { kind: "tool"; name: string; args: Record<string, unknown> } | { kind: "text"; text: string };

interface CapturedPost {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

function responsesUsage(allowance?: number): Record<string, unknown> {
  const usage: Record<string, unknown> = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
  if (allowance !== undefined) usage.opencode = { allowance };
  return usage;
}

function responsesToolTurnBody(
  callId: string,
  itemId: string,
  name: string,
  args: Record<string, unknown>,
  allowance?: number
): string {
  const argStr = JSON.stringify(args);
  const item = { type: "function_call", id: itemId, call_id: callId, name, arguments: "" };
  const done = { ...item, arguments: argStr };
  const output = [{ ...item, arguments: argStr }];
  const events = [
    { type: "response.created", response: { id: `resp_${callId}` } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.function_call_arguments.delta", output_index: 0, delta: argStr },
    { type: "response.output_item.done", output_index: 0, item: done },
    {
      type: "response.completed",
      response: {
        id: `resp_${callId}`,
        status: "completed",
        output,
        usage: responsesUsage(allowance),
      },
    },
  ];
  return `${events.map((e) => `data: ${JSON.stringify(e)}\n`).join("\n")}\n`;
}

function responsesTextTurnBody(tag: string, text: string, allowance?: number): string {
  const item = { type: "message", id: `msg_${tag}`, role: "assistant", content: [] };
  const done = {
    type: "message",
    id: `msg_${tag}`,
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const usage = responsesUsage(allowance);
  const events = [
    { type: "response.created", response: { id: `resp_${tag}` } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_text.delta", output_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: done },
    {
      type: "response.completed",
      response: {
        id: `resp_${tag}`,
        status: "completed",
        output: [done],
        usage,
      },
    },
  ];
  return `${events.map((e) => `data: ${JSON.stringify(e)}\n`).join("\n")}\n`;
}

function completionsToolTurnBody(callId: string, name: string, args: Record<string, unknown>): string {
  const argStr = JSON.stringify(args);
  const chunkId = `chatcmpl-${callId}`;
  const first = {
    id: chunkId,
    object: "chat.completion.chunk",
    created: 1234567890,
    model: "probe",
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [{ index: 0, id: callId, type: "function", function: { name, arguments: argStr } }],
        },
        finish_reason: null,
      },
    ],
  };
  const done = {
    id: chunkId,
    object: "chat.completion.chunk",
    created: 1234567890,
    model: "probe",
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
  };
  return `data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`;
}

function completionsTextTurnBody(text: string): string {
  const chunkId = `chatcmpl-t-${text.length}`;
  const first = {
    id: chunkId,
    object: "chat.completion.chunk",
    created: 1234567890,
    model: "probe",
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
  };
  const done = {
    id: chunkId,
    object: "chat.completion.chunk",
    created: 1234567890,
    model: "probe",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  };
  return `data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`;
}

const GO_FLASH_URL = "https://opencode.ai/inference/go/openai/v1/chat/completions";

function installFlashInterceptor(): { captured: CapturedPost[]; restore: () => void } {
  const queue = [{ name: "jumi_set_verdict", args: { state: "success" } as Record<string, unknown> }];
  const captured: CapturedPost[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== GO_FLASH_URL) throw new Error(`blocked external request: ${url}`);
    const headers: Record<string, string> = {};
    const rawHeaders = (init as { headers?: unknown } | undefined)?.headers;
    if (rawHeaders instanceof Headers)
      rawHeaders.forEach((value, key) => {
        headers[key] = value;
      });
    else if (rawHeaders && typeof rawHeaders === "object") Object.assign(headers, rawHeaders);
    captured.push({
      method: String((init as { method?: unknown } | undefined)?.method ?? "GET"),
      url,
      headers,
      body: String((init as { body?: unknown } | undefined)?.body ?? ""),
    });
    const next = queue.shift();
    const payload = next
      ? completionsToolTurnBody(`call_${captured.length}`, next.name, next.args)
      : completionsTextTurnBody("done");
    return new Response(payload, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return { captured, restore: () => (globalThis.fetch = previous) };
}

/** Intercept every request, block all non-Go-Responses traffic, and answer with canned SSE. */
function installPaidEmberInterceptor(
  turns: WireTurn[],
  opts: { allowance?: number } = {}
): { captured: CapturedPost[]; restore: () => void } {
  const queue = [...turns];
  const captured: CapturedPost[] = [];
  let n = 0;
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== GO_RESPONSES_URL) throw new Error(`blocked external request: ${url}`);
    const headers: Record<string, string> = {};
    const rawHeaders = (init as { headers?: unknown } | undefined)?.headers;
    if (rawHeaders instanceof Headers)
      rawHeaders.forEach((value, key) => {
        headers[key] = value;
      });
    else if (rawHeaders && typeof rawHeaders === "object") Object.assign(headers, rawHeaders);
    captured.push({
      method: String((init as { method?: unknown } | undefined)?.method ?? "GET"),
      url,
      headers,
      body: String((init as { body?: unknown } | undefined)?.body ?? ""),
    });
    n += 1;
    const next = queue.shift() ?? { kind: "text" as const, text: "done" };
    const payload =
      next.kind === "tool"
        ? responsesToolTurnBody(`call_${n}`, `fc_${n}`, next.name, next.args, opts.allowance)
        : responsesTextTurnBody(`t${n}`, next.text, opts.allowance);
    return new Response(payload, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return { captured, restore: () => (globalThis.fetch = previous) };
}

function headerOf(req: CapturedPost, name: string): string | undefined {
  const want = name.toLowerCase();
  for (const [key, value] of Object.entries(req.headers)) if (key.toLowerCase() === want) return value;
  return undefined;
}

function parsedBody(req: CapturedPost): Record<string, unknown> {
  return JSON.parse(req.body) as Record<string, unknown>;
}

/** Strict paid Ember wire checks, used on every serialized POST. */
function assertPaidEmberPost(req: CapturedPost, expectedSession?: string): string | undefined {
  if (req.method !== "POST") return `method is ${req.method}`;
  if (req.url !== GO_RESPONSES_URL) return `destination is ${req.url}`;
  const body = parsedBody(req);
  if (body.model !== PAID_EMBER_MODEL) return `model is ${String(body.model)}`;
  const reasoning = body.reasoning as Record<string, unknown> | undefined;
  if (reasoning?.effort !== PI_GO_EFFORT_MAX) return `reasoning.effort is ${String(reasoning?.effort)}`;
  if (headerOf(req, "user-agent") !== "jumi/1.0") return "missing Go User-Agent";
  if (headerOf(req, "x-opencode-client") !== "jumi") return "missing Go client attribution";
  const session = headerOf(req, "x-opencode-session");
  if (!session || !/^[A-Za-z0-9._-]+$/.test(session)) return "missing Go session header";
  if (expectedSession !== undefined && session !== expectedSession) return "session header changed";
  if (headerOf(req, "authorization") !== `Bearer ${DUMMY_KEY}`) return "missing dummy bearer";
  if (req.body.includes(SPARK_MODEL) || req.body.includes(FREE_EMBER_MODEL)) return "wrong model in body";
  return undefined;
}

function assertAllPaidEmberPosts(captured: CapturedPost[]): void {
  expect(captured.length).toBeGreaterThan(0);
  const sessions = new Set(captured.map((req) => headerOf(req, "x-opencode-session")));
  expect(sessions.size).toBe(1);
  const session = [...sessions][0];
  for (const [index, req] of captured.entries()) {
    const error = assertPaidEmberPost(req, session);
    if (error) throw new Error(`request ${index + 1}: ${error}`);
  }
}

function gitSync(args: string[], cwd: string): void {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
}

async function seedWorkerFixture(dir: string): Promise<void> {
  gitSync(["init"], dir);
  gitSync(["config", "user.email", "probe@example.com"], dir);
  gitSync(["config", "user.name", "probe"], dir);
  await writeFile(join(dir, "app.txt"), "broken\n");
  await writeFile(join(dir, "check.sh"), "#!/bin/sh\ngrep -q fixed app.txt\n");
  gitSync(["add", "-A"], dir);
  gitSync(["commit", "-m", "init"], dir);
}

const LEGACY_RUNNER = { name: "fake", type: "opencode", model: "fake/model" } as const;

let restoreEnv: (() => void) | undefined;
afterEach(() => {
  restoreEnv?.();
  restoreEnv = undefined;
});

describe("paid Ember startup, selection and routing identity", () => {
  test("exact paid Ember tuple validates with FORGE=github; existing profiles keep identities", async () => {
    const out = await validateCatalog(
      {
        "pi-go-flash": flashDef(),
        [PROFILE_NAME]: paidEmberDef(),
        "pi-go-ember-free": freeEmberDef(),
        "pi-go-spark": sparkDef(),
      },
      `pi-go-flash,${PROFILE_NAME},pi-go-ember-free,pi-go-spark`,
      "github"
    );
    expect(out.allowlist).toEqual(["pi-go-flash", PROFILE_NAME, "pi-go-ember-free", "pi-go-spark"]);
    expect(out.catalog["pi-go-spark"]?.model).toBe(SPARK_MODEL);
    expect(out.catalog["pi-go-spark"]?.sku).toBe("contributor");
    expect(out.catalog["pi-go-flash"]?.model).toBe(FLASH_MODEL);
    expect(out.catalog["pi-go-flash"]?.sku).toBe("standard");
    expect(out.catalog["pi-go-flash"]?.fundingPool).toBe("go-pool");
    expect(out.catalog["pi-go-ember-free"]?.model).toBe(FREE_EMBER_MODEL);
    expect(out.catalog["pi-go-ember-free"]?.sku).toBe("free");
    expect(out.catalog["pi-go-ember-free"]?.fundingPool).toBe("go-ember-free");
    expect(PI_GO_PAID_EMBER_MODEL_ID).toBe(PAID_EMBER_MODEL);
    expect(PI_GO_EMBER_MODEL_ID).toBe(FREE_EMBER_MODEL);
    expect(PI_GO_FLASH_MODEL_ID).toBe(FLASH_MODEL);
    expect(PI_GO_MODEL_ID).toBe(SPARK_MODEL);
    expect(PI_GO_INFERENCE_ENDPOINT).toBe(GO_ENDPOINT);
    expect(out.catalog[PROFILE_NAME]?.model).toBe(PAID_EMBER_MODEL);
    expect(out.catalog[PROFILE_NAME]?.sku).toBe(PI_GO_PAID_EMBER_SKU);
    expect(out.catalog[PROFILE_NAME]?.fundingPool).toBe(PI_GO_PAID_EMBER_POOL);
  });

  test("paid Ember plus Flash and Flash alone with Spark and free Ember absent validate", async () => {
    const both = await validateCatalog(
      { [PROFILE_NAME]: paidEmberDef(), "pi-go-flash": flashDef() },
      `${PROFILE_NAME},pi-go-flash`,
      "github"
    );
    expect(both.allowlist).toEqual([PROFILE_NAME, "pi-go-flash"]);
    const flashAlone = await validateCatalog({ "pi-go-flash": flashDef() }, "pi-go-flash", "github");
    expect(flashAlone.allowlist).toEqual(["pi-go-flash"]);
    expect(Object.keys(flashAlone.catalog)).toEqual(["pi-go-flash"]);
    expect(JSON.stringify(flashAlone.catalog)).not.toContain(SPARK_MODEL);
    expect(JSON.stringify(flashAlone.catalog)).not.toContain(FREE_EMBER_MODEL);
  });

  test("paid Ember rejects mismatched SKU, pool, effort, endpoint and model", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["sku", paidEmberDef({ sku: "free" })],
      ["pool", paidEmberDef({ fundingPool: "go-ember-free" })],
      ["effort", paidEmberDef({ effort: "high" })],
      ["effort-missing", paidEmberDef({ effort: undefined })],
      ["endpoint", paidEmberDef({ endpoint: "https://opencode.ai/zen/go/v1" })],
      ["model", paidEmberDef({ model: FREE_EMBER_MODEL })],
    ];
    for (const [label, def] of cases) {
      await expect(validateCatalog({ [PROFILE_NAME]: def }, PROFILE_NAME, "github"), label).rejects.toThrow(
        "route not wired"
      );
      expect(
        () =>
          selectPiGoCandidateRoute(PROFILE_NAME, { [PROFILE_NAME]: def } as never, [PROFILE_NAME], {
            scope: "public",
            forge: "github",
          }),
        label
      ).toThrow(PiRouteDeniedError);
    }
  });

  test("selection rejects mismatched fields, missing allowlist, non-GitHub and private scope", async () => {
    const catalog = { [PROFILE_NAME]: paidEmberDef() } as never;
    const selected = selectPiGoCandidateRoute(PROFILE_NAME, catalog, [PROFILE_NAME], {
      scope: "public",
      forge: "github",
    });
    expect(selected.model).toBe(PAID_EMBER_MODEL);
    expect(selected.effort).toBe("max");
    expect(selected.sku).toBe("standard");
    expect(selected.fundingPool).toBe("go-pool");
    expect(selected.payer).toBe("go-subscription");
    expect(selected.credentialRef).toBe("env:OPENCODE_API_KEY");
    expect(selected.endpoint).toBe(GO_ENDPOINT);
    expect(selected.scopes).toEqual(["public"]);

    for (const [label, def] of [
      ["sku", paidEmberDef({ sku: "free" })],
      ["pool", paidEmberDef({ fundingPool: "go-ember-free" })],
      ["effort", paidEmberDef({ effort: "high" })],
      ["endpoint", paidEmberDef({ endpoint: "https://opencode.ai/zen/go/v1" })],
    ] as Array<[string, Record<string, unknown>]>) {
      expect(
        () =>
          selectPiGoCandidateRoute(PROFILE_NAME, { [PROFILE_NAME]: def } as never, [PROFILE_NAME], {
            scope: "public",
            forge: "github",
          }),
        label
      ).toThrow(PiRouteDeniedError);
    }
    expect(() => selectPiGoCandidateRoute(PROFILE_NAME, catalog, [], { scope: "public", forge: "github" })).toThrow(
      PiRouteNotAllowedError
    );
    expect(() =>
      selectPiGoCandidateRoute(PROFILE_NAME, catalog, [PROFILE_NAME], { scope: "public", forge: "gitea" })
    ).toThrow(/FORGE=github/);
    expect(() =>
      selectPiGoCandidateRoute(PROFILE_NAME, catalog, [PROFILE_NAME], { scope: "public", forge: "" })
    ).toThrow(/FORGE=github/);
    expect(() =>
      selectPiGoCandidateRoute(PROFILE_NAME, catalog, [PROFILE_NAME], { scope: "private", forge: "github" })
    ).toThrow();
    // Repository narrowing is an intersection: it can keep or drop the route, never add it.
    expect(narrowPiRoutesWithRepo([PROFILE_NAME, "pi-go-flash"], [PROFILE_NAME])).toEqual([PROFILE_NAME]);
    expect(narrowPiRoutesWithRepo([PROFILE_NAME, "pi-go-flash"], ["pi-go-flash"])).toEqual(["pi-go-flash"]);
    expect(narrowPiRoutesWithRepo([PROFILE_NAME], ["pi-go-flash"])).toEqual([]);
  });

  test("private and unreadable repositories resolve to private and refuse the paid route", async () => {
    const privateRepo = await piScopeForRepo(async () => ({ private: true, visibility: "private" }), "acme", "demo");
    expect(privateRepo).toEqual({ scope: "private", visibilityFailed: false });
    const internalRepo = await piScopeForRepo(async () => ({ private: false, visibility: "internal" }), "acme", "demo");
    expect(internalRepo.scope).toBe("private");
    const unreadable = await piScopeForRepo(
      async () => {
        throw new Error("forge down");
      },
      "acme",
      "demo"
    );
    expect(unreadable).toEqual({ scope: "private", visibilityFailed: true });
    for (const scope of [privateRepo.scope, internalRepo.scope, unreadable.scope] as const) {
      expect(() =>
        selectPiGoCandidateRoute(PROFILE_NAME, { [PROFILE_NAME]: paidEmberDef() } as never, [PROFILE_NAME], {
          scope,
          forge: "github",
        })
      ).toThrow();
    }
  });

  test("paid Ember model registration is the Go paid tuple with reasoning max", async () => {
    expect(PI_GO_CANDIDATE_MODEL_IDS).toContain(PAID_EMBER_MODEL);
    expect(PI_GO_PAID_EMBER_COST_PER_MILLION_USD).toEqual({
      input: 0.07,
      cacheRead: 0.002,
      output: 0.35,
      cacheWrite: 0,
    });
    const deps = await createPiGoSessionDeps({ env: { OPENCODE_API_KEY: DUMMY_KEY }, modelId: PAID_EMBER_MODEL });
    const model = deps.model as Record<string, unknown>;
    expect(model.id).toBe(PAID_EMBER_MODEL);
    expect(model.provider).toBe(PI_GO_PROVIDER_ID);
    expect(model.api).toBe("openai-responses");
    expect(model.baseUrl).toBe(PI_GO_PAID_EMBER_RESPONSES_BASE_URL);
    expect(model.reasoning).toBe(true);
    expect((model.thinkingLevelMap as Record<string, unknown>).max).toBe("max");
    expect(model.cost).toMatchObject({ input: 0.07, cacheRead: 0.002, output: 0.35, cacheWrite: 0 });
    expect(() => assertPiGoPaidEmberModelRegistration(model)).not.toThrow();

    const routed = await createPiSessionDepsForRoute(
      { provider: PI_GO_PROVIDER_ID, model: PAID_EMBER_MODEL, endpoint: GO_ENDPOINT },
      "ses_" + "a".repeat(32),
      { env: { OPENCODE_API_KEY: DUMMY_KEY } }
    );
    expect((routed.model as { id: string }).id).toBe(PAID_EMBER_MODEL);

    let fetches = 0;
    const previous = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetches += 1;
      throw new Error("must not fetch without credentials");
    }) as unknown as typeof fetch;
    try {
      await expect(createPiGoSessionDeps({ env: {}, modelId: PAID_EMBER_MODEL })).rejects.toThrow(/OPENCODE_API_KEY/);
    } finally {
      globalThis.fetch = previous;
    }
    expect(fetches).toBe(0);

    // Invalid registration (missing explicit max map, reasoning off, drifted cost) fails closed.
    const good = piGoPaidEmberModelDefinition();
    for (const [label, bad] of [
      ["map", { ...good, thinkingLevelMap: { ...(good.thinkingLevelMap as object), max: undefined } }],
      ["reasoning", { ...good, reasoning: false }],
      ["cost", { ...good, cost: { ...(good.cost as object), input: 0.15 } }],
      ["baseUrl", { ...good, baseUrl: "https://api.meta.ai/v1" }],
    ] as Array<[string, Record<string, unknown>]>) {
      expect(() => assertPiGoPaidEmberModelRegistration(bad), label).toThrow(PiRouteDeniedError);
    }
  });

  test("paid Ember provider keeps the pinned Go catalog and adds the paid model", async () => {
    const { opencodeGoProvider } = await import("@earendil-works/pi-ai/providers/opencode-go");
    const base = opencodeGoProvider();
    const withPaid = piGoProviderWithPaidEmber(base) as { getModels(): readonly { id: string }[] };
    expect(base.getModels().some((m) => m.id === PAID_EMBER_MODEL)).toBe(false);
    expect(withPaid.getModels().some((m) => m.id === PAID_EMBER_MODEL)).toBe(true);
    expect(withPaid.getModels().some((m) => m.id === FLASH_MODEL)).toBe(true);
    expect(withPaid.getModels().some((m) => m.id === SPARK_MODEL)).toBe(true);
  });
});

describe("paid Ember routing, quota and retirement rules", () => {
  function catalog() {
    return {
      [PROFILE_NAME]: paidEmberDef(),
      "pi-go-flash": flashDef(),
      "pi-go-ember-free": freeEmberDef(),
    } as never;
  }

  test("paid Ember attempt stamps carry actual profile, role, model, pool, payer and outcome", async () => {
    const leases = { isLeaseHeld: async () => true, isCancelled: async () => false, isWorktreeSafe: async () => true };
    const ok = await runPiHop({
      routes: [PROFILE_NAME],
      catalog: catalog(),
      deploymentAllowlist: [PROFILE_NAME],
      scope: "public",
      role: "implement",
      lease: leases,
      invoke: async () => ({ kind: "ok", message: "done" }),
    });
    expect(ok.status).toBe("ok");
    expect(ok.stamp).toMatchObject({
      profile: PROFILE_NAME,
      role: "implement",
      model: PAID_EMBER_MODEL,
      fundingPool: "go-pool",
      payer: "go-subscription",
      outcome: "ok",
    });
    const quota = await runPiHop({
      routes: [PROFILE_NAME],
      catalog: catalog(),
      deploymentAllowlist: [PROFILE_NAME],
      scope: "public",
      role: "review",
      lease: leases,
      invoke: async () => ({ kind: "quota", retryable: true, quota: { resetting: false } }),
    });
    expect(quota.stamp).toMatchObject({
      profile: PROFILE_NAME,
      role: "review",
      model: PAID_EMBER_MODEL,
      fundingPool: "go-pool",
      payer: "go-subscription",
      outcome: "quota",
    });
  });

  test("paid Go quota shares go-pool with Flash and is never retried via the alias", async () => {
    const leases = { isLeaseHeld: async () => true, isCancelled: async () => false, isWorktreeSafe: async () => true };
    let flashInvokes = 0;
    const hop = await runPiHop({
      routes: [PROFILE_NAME, "pi-go-flash"],
      catalog: catalog(),
      deploymentAllowlist: [PROFILE_NAME, "pi-go-flash"],
      scope: "public",
      role: "review",
      lease: leases,
      invoke: async (route) => {
        if (route.name === "pi-go-flash") {
          flashInvokes += 1;
          return { kind: "ok", message: "must not run" };
        }
        return {
          ...classifyPiProviderOutcome(
            { stopReason: "error", errorMessage: "GoUsageLimitError: Go limit reached", status: 429 },
            1_000
          ),
        };
      },
    });
    expect(flashInvokes).toBe(0);
    expect(hop.status).toBe("failed");
    expect(hop.reason).toBe("failed:pool-exhausted:go-pool");
    expect(hop.attempts).toHaveLength(1);
    expect(hop.exhaustedPools).toEqual(["go-pool"]);

    // Reverse direction: Flash quota also suppresses paid Ember on the shared pool.
    let paidInvokes = 0;
    const reverse = await runPiHop({
      routes: ["pi-go-flash", PROFILE_NAME],
      catalog: catalog(),
      deploymentAllowlist: ["pi-go-flash", PROFILE_NAME],
      scope: "public",
      role: "review",
      lease: leases,
      invoke: async (route) => {
        if (route.name === PROFILE_NAME) {
          paidInvokes += 1;
          return { kind: "ok", message: "must not run" };
        }
        return { kind: "quota", retryable: true, quota: { resetting: false } };
      },
    });
    expect(paidInvokes).toBe(0);
    expect(reverse.reason).toBe("failed:pool-exhausted:go-pool");
  });

  test("repository narrowing drops the paid route before inference", async () => {
    const leases = { isLeaseHeld: async () => true, isCancelled: async () => false, isWorktreeSafe: async () => true };
    let paidInvokes = 0;
    let flashInvokes = 0;
    const hop = await runPiHop({
      routes: [PROFILE_NAME, "pi-go-flash"],
      catalog: catalog(),
      deploymentAllowlist: [PROFILE_NAME, "pi-go-flash"],
      repoAllowed: ["pi-go-flash"],
      scope: "public",
      role: "review",
      lease: leases,
      invoke: async (route) => {
        if (route.name === PROFILE_NAME) paidInvokes += 1;
        else flashInvokes += 1;
        return { kind: "ok", message: "ok" };
      },
    });
    expect(paidInvokes).toBe(0);
    expect(flashInvokes).toBe(1);
    expect(hop.status).toBe("ok");
    expect(hop.route?.name).toBe("pi-go-flash");
  });

  test("observed Spark 410 ModelDeprecated stays terminal with route and provider evidence", async () => {
    const providerOutcome: PiProviderOutcome = {
      stopReason: "error",
      errorMessage: "ModelDeprecated: muse-spark-1.3-contributor is deprecated",
      status: 410,
    };
    const classified = classifyPiProviderOutcome(providerOutcome, 1_000);
    expect(classified.kind).toBe("provider-failure");
    expect(classified.retryable).toBe(false);
    expect(classified.providerStatus).toBe(410);
    expect(classified.message).toContain("ModelDeprecated");
    expect(classified.quota).toBeUndefined();
    const diag = formatPiAttemptDiag({
      role: "review",
      route: "pi-go-spark",
      status: "incomplete",
      provider: providerOutcome,
    });
    expect(diag).toContain("route=pi-go-spark");
    expect(diag).toContain("providerStatus=410");
    expect(diag).toContain("ModelDeprecated");

    // No automatic substitution to the allowlisted paid Ember route, no quota hold, no hop.
    const leases = { isLeaseHeld: async () => true, isCancelled: async () => false, isWorktreeSafe: async () => true };
    let paidInvokes = 0;
    const hop = await runPiHop({
      routes: ["pi-go-spark", PROFILE_NAME],
      catalog: { "pi-go-spark": sparkDef(), [PROFILE_NAME]: paidEmberDef() } as never,
      deploymentAllowlist: ["pi-go-spark", PROFILE_NAME],
      scope: "public",
      role: "review",
      lease: leases,
      invoke: async (route) => {
        if (route.name === PROFILE_NAME) {
          paidInvokes += 1;
          return { kind: "ok", message: "must not substitute" };
        }
        return classified;
      },
    });
    expect(paidInvokes).toBe(0);
    expect(hop.status).toBe("failed");
    expect(hop.reason).toBe("failed:provider");
    expect(hop.attempts).toHaveLength(1);
    expect(hop.stamp?.profile).toBe("pi-go-spark");
    expect(hop.stamp?.outcome).toBe("provider-failure");
    expect(hop.quotaResetAtMs).toBeUndefined();
  });

  test("unavailable provenance keeps ordinary routing; same-family disclosure follows the actual route", () => {
    const unknown = resolvePiReviewRouteNames({
      names: ["pi-go-flash", PROFILE_NAME],
      catalog: catalog(),
      provenance: { status: "unknown" } as never,
      enabled: true,
    });
    expect(unknown.routes).toEqual(["pi-go-flash", PROFILE_NAME]);
    expect(unknown.diagnostic).toContain("independence-not-established");
    expect(unknown.fallbackAtSelection).toBe(false);

    const writerFamilies = piWriterFamiliesFromLookup({
      status: "known",
      contributors: [{ type: PI_GO_PROVIDER_ID, model: PAID_EMBER_MODEL }],
      publisher: null,
      headSha: "abc",
    } as never);
    expect(writerFamilies).toEqual([`${PI_GO_PROVIDER_ID}|${PAID_EMBER_MODEL}`]);
    expect(piIsSameFamilyReview(PROFILE_NAME, catalog(), writerFamilies)).toBe(true);
    expect(piIsSameFamilyReview("pi-go-flash", catalog(), writerFamilies)).toBe(false);
    const known = resolvePiReviewRouteNames({
      names: [PROFILE_NAME, "pi-go-flash"],
      catalog: catalog(),
      provenance: {
        status: "known",
        contributors: [{ type: PI_GO_PROVIDER_ID, model: PAID_EMBER_MODEL }],
        headSha: "abc",
      } as never,
      enabled: true,
    });
    expect(known.routes[0]).toBe("pi-go-flash");
    expect(known.fallbackAtSelection).toBe(false);
    // Disclosure follows the actual verdict route: a fallback to the writer
    // family (paid Ember) is disclosed, a non-writer flash verdict is not.
    const disclosed = disclosePiReviewVerdict({
      enabled: true,
      markdown: "verdict",
      routeName: PROFILE_NAME,
      catalog: catalog(),
      writerFamilies,
      log: () => undefined,
    });
    expect(disclosed).not.toBe("verdict");
    expect(
      disclosePiReviewVerdict({
        enabled: true,
        markdown: "verdict",
        routeName: "pi-go-flash",
        catalog: catalog(),
        writerFamilies,
        log: () => undefined,
      })
    ).toBe("verdict");
    const applied = piApplyReviewDisclosure("verdict", true);
    expect(applied).not.toBe("verdict");
    expect(piApplyReviewDisclosure(applied, false)).toBe("verdict");
  });
});

describe("paid Ember real Pi sessions and eval roles", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "jumi-paid-ember-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  test("review, implement and follow-up sessions send only paid Ember Go Responses with max and land tools", async () => {
    const { captured, restore } = installPaidEmberInterceptor([
      {
        kind: "tool",
        name: "jumi_add_finding",
        args: { path: "src/a.ts", line: 1, severity: "suggestion", title: "paid t", body: "paid b" },
      },
      { kind: "tool", name: "jumi_set_verdict", args: { state: "success" } },
    ]);
    try {
      const workdir = join(dir, "review");
      await mkdir(workdir, { recursive: true });
      await Bun.write(join(workdir, "src", "a.ts"), "hello\n");
      const deps = await createPiGoSessionDeps({ env: { OPENCODE_API_KEY: DUMMY_KEY }, modelId: PAID_EMBER_MODEL });
      const store = new ReviewVerdictStore({
        changedFiles: [{ filename: "src/a.ts", patch: "@@ -1,0 +1,1 @@\n+line\n" }],
      });
      const baseMarker = "PAID-EMBER-BASE-REVIEW";
      const promptMarker = "PAID-EMBER-PROMPT-REVIEW";
      const review = await runPiReviewAttempt({
        workdir,
        prompt: `review the change (${promptMarker})`,
        baseInstructions: baseMarker,
        store,
        modelRuntime: deps.modelRuntime,
        model: deps.model,
        allowedFetchHosts: deps.allowedFetchHosts,
        timeoutMs: 30_000,
        thinkingLevel: "max",
        routeName: PROFILE_NAME,
      });
      expect(review.status).toBe("complete");
      expect(store.hasVerdict()).toBe(true);
      expect(store.toRecord().state).toBe("success");
      expect(store.listFindings()).toHaveLength(1);
      expect(captured).toHaveLength(3);
      assertAllPaidEmberPosts(captured);
      const wireError = checkWireCandidateConversation(captured, {
        expectedModel: PAID_EMBER_MODEL,
        expectedPath: GO_WIRE_RESPONSES_PATH,
        expectedJumi: REVIEW_EXPECTED_JUMI_TOOLS,
        baseMarker,
        promptMarker,
        turns: 2,
      });
      expect(wireError).toBeNull();
    } finally {
      restore();
    }

    // Implement session: edit file, set PR body and handoff, all three tools land.
    const implTurns: WireTurn[] = [
      { kind: "tool", name: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
      { kind: "tool", name: "jumi_set_pr_body", args: { markdown: "PAID-EMBER-PRBODY" } },
      { kind: "tool", name: "jumi_set_handoff", args: { notes: "PAID-EMBER-HANDOFF" } },
    ];
    const implWire = installPaidEmberInterceptor(implTurns);
    try {
      const workdir = join(dir, "implement");
      await mkdir(workdir, { recursive: true });
      await seedWorkerFixture(workdir);
      const deps = await createPiGoSessionDeps({ env: { OPENCODE_API_KEY: DUMMY_KEY }, modelId: PAID_EMBER_MODEL });
      const store = new WorkerResultStore();
      const baseMarker = "PAID-EMBER-BASE-IMPLEMENT";
      const promptMarker = "PAID-EMBER-PROMPT-IMPLEMENT";
      const implement = await runPiWorkerAttempt({
        workdir,
        intent: "implement",
        prompt: `do the implementation (${promptMarker})`,
        baseInstructions: baseMarker,
        store,
        modelRuntime: deps.modelRuntime,
        model: deps.model,
        allowedFetchHosts: deps.allowedFetchHosts,
        timeoutMs: 30_000,
        thinkingLevel: "max",
        routeName: PROFILE_NAME,
      });
      expect(implement.status).toBe("complete");
      expect(store.getPrBody()).toContain("PAID-EMBER-PRBODY");
      expect(store.getHandoff()).toContain("PAID-EMBER-HANDOFF");
      expect(implement.diff).toContain("+fixed");
      expect(implWire.captured).toHaveLength(4);
      assertAllPaidEmberPosts(implWire.captured);
      expect(
        checkWireCandidateConversation(implWire.captured, {
          expectedModel: PAID_EMBER_MODEL,
          expectedPath: GO_WIRE_RESPONSES_PATH,
          expectedJumi: WORKER_EXPECTED_JUMI_TOOLS.implement,
          baseMarker,
          promptMarker,
          turns: implTurns.length,
        })
      ).toBeNull();
    } finally {
      implWire.restore();
    }

    // Follow-up session: no-changes path lands the store.
    const followUpTurns: WireTurn[] = [
      { kind: "tool", name: "jumi_set_pr_body", args: { markdown: "PAID-EMBER-FOLLOWUP-PRBODY" } },
      { kind: "tool", name: "jumi_set_handoff", args: { notes: "PAID-EMBER-FOLLOWUP-HANDOFF" } },
      { kind: "tool", name: "jumi_no_changes", args: { reason: "nothing else" } },
    ];
    const followWire = installPaidEmberInterceptor(followUpTurns);
    try {
      const workdir = join(dir, "followup");
      await mkdir(workdir, { recursive: true });
      await seedWorkerFixture(workdir);
      const deps = await createPiGoSessionDeps({ env: { OPENCODE_API_KEY: DUMMY_KEY }, modelId: PAID_EMBER_MODEL });
      const store = new WorkerResultStore();
      const baseMarker = "PAID-EMBER-BASE-FOLLOWUP";
      const promptMarker = "PAID-EMBER-PROMPT-FOLLOWUP";
      const followUp = await runPiWorkerAttempt({
        workdir,
        intent: "follow-up",
        prompt: `do the follow-up (${promptMarker})`,
        baseInstructions: baseMarker,
        store,
        modelRuntime: deps.modelRuntime,
        model: deps.model,
        allowedFetchHosts: deps.allowedFetchHosts,
        timeoutMs: 30_000,
        thinkingLevel: "max",
        routeName: PROFILE_NAME,
      });
      expect(followUp.status).toBe("complete");
      expect(store.getPrBody()).toContain("PAID-EMBER-FOLLOWUP-PRBODY");
      expect(store.getHandoff()).toContain("PAID-EMBER-FOLLOWUP-HANDOFF");
      expect(followWire.captured).toHaveLength(4);
      assertAllPaidEmberPosts(followWire.captured);
      expect(
        checkWireCandidateConversation(followWire.captured, {
          expectedModel: PAID_EMBER_MODEL,
          expectedPath: GO_WIRE_RESPONSES_PATH,
          expectedJumi: WORKER_EXPECTED_JUMI_TOOLS["follow-up"],
          baseMarker,
          promptMarker,
          turns: followUpTurns.length,
        })
      ).toBeNull();
    } finally {
      followWire.restore();
    }
  }, 60_000);

  test("different destination, missing reasoning.effort and lower effort fail the checks", () => {
    const base: CapturedPost = {
      method: "POST",
      url: GO_RESPONSES_URL,
      headers: {
        authorization: `Bearer ${DUMMY_KEY}`,
        "user-agent": "jumi/1.0",
        "x-opencode-client": "jumi",
        "x-opencode-session": "ses_" + "b".repeat(32),
      },
      body: JSON.stringify({ model: PAID_EMBER_MODEL, reasoning: { effort: "max" } }),
    };
    expect(assertPaidEmberPost(base)).toBeUndefined();
    expect(
      assertPaidEmberPost({ ...base, url: "https://opencode.ai/inference/go/openai/v1/chat/completions" })
    ).toMatch(/destination/);
    expect(assertPaidEmberPost({ ...base, url: "https://evil.example/v1/responses" })).toMatch(/destination/);
    expect(assertPaidEmberPost({ ...base, body: JSON.stringify({ model: PAID_EMBER_MODEL }) })).toMatch(
      /reasoning\.effort/
    );
    expect(
      assertPaidEmberPost({ ...base, body: JSON.stringify({ model: PAID_EMBER_MODEL, reasoning: { effort: "high" } }) })
    ).toMatch(/reasoning\.effort/);
    expect(
      assertPaidEmberPost({ ...base, body: JSON.stringify({ model: SPARK_MODEL, reasoning: { effort: "max" } }) })
    ).toMatch(/model/);
    const wireCheckBase = {
      method: "POST",
      url: GO_WIRE_RESPONSES_URL,
      headers: base.headers,
      body: JSON.stringify({
        model: PAID_EMBER_MODEL,
        reasoning: { effort: "max" },
        tools: [{ name: "codemode", description: "code mode", parameters: { type: "object" } }],
        input: "PAID-EMBER-BASE PAID-EMBER-PROMPT",
      }),
    };
    expect(
      checkWireCandidateRequest(wireCheckBase, {
        expectedModel: PAID_EMBER_MODEL,
        expectedPath: GO_WIRE_RESPONSES_PATH,
        expectedJumi: [],
        baseMarker: "PAID-EMBER-BASE",
        promptMarker: "PAID-EMBER-PROMPT",
      })
    ).toBeNull();
    expect(
      checkWireCandidateRequest(
        { ...wireCheckBase, url: "https://evil.example/v1/responses" },
        {
          expectedModel: PAID_EMBER_MODEL,
          expectedPath: GO_WIRE_RESPONSES_PATH,
          expectedJumi: [],
          baseMarker: "PAID-EMBER-BASE",
          promptMarker: "PAID-EMBER-PROMPT",
        }
      )
    ).toMatch(/destination/);
  });

  test("paid Ember transport rejects a payload missing or downgrading reasoning.effort before send", async () => {
    let seenOptions: Record<string, unknown> | undefined;
    const baseStream = {
      stream: async (_model: unknown, _context: unknown, options?: Record<string, unknown>) => {
        seenOptions = options;
        return "ok";
      },
    };
    const wrapped = withPiGoCandidateTransport(baseStream);
    await wrapped.stream({ id: PAID_EMBER_MODEL }, {}, {});
    expect(seenOptions?.reasoningEffort).toBe("max");
    expect(seenOptions?.thinkingLevel).toBe("max");
    const missingPayload = withPiGoCandidateTransport({
      stream: async (model: unknown, _context: unknown, options?: Record<string, unknown>) => {
        await (options?.onPayload as ((payload: Record<string, unknown>, m: unknown) => unknown) | undefined)?.(
          { model: PAID_EMBER_MODEL },
          model
        );
        return "ok";
      },
    });
    await expect(missingPayload.stream({ id: PAID_EMBER_MODEL }, {}, {})).rejects.toThrow(/reasoning\.effort/);
    const lowered = withPiGoCandidateTransport({
      stream: async (model: unknown, _context: unknown, options?: Record<string, unknown>) => {
        await (options?.onPayload as ((payload: Record<string, unknown>, m: unknown) => unknown) | undefined)?.(
          { model: PAID_EMBER_MODEL, reasoning: { effort: "high" } },
          model
        );
        return "ok";
      },
    });
    await expect(lowered.stream({ id: PAID_EMBER_MODEL }, {}, {})).rejects.toThrow(/reasoning\.effort/);
    const okPayload = withPiGoCandidateTransport({
      stream: async (model: unknown, _context: unknown, options?: Record<string, unknown>) => {
        await (options?.onPayload as ((payload: Record<string, unknown>, m: unknown) => unknown) | undefined)?.(
          { model: PAID_EMBER_MODEL, reasoning: { effort: "max" } },
          model
        );
        return "ok";
      },
    });
    await expect(okPayload.stream({ id: PAID_EMBER_MODEL }, {}, {})).resolves.toBe("ok");
  });

  test("eval roles require explicit --pi-route for paid Ember and measure only that route", async () => {
    const catalogPath = await writeProfiles(dir, {
      "pi-go-flash": flashDef(),
      [PROFILE_NAME]: paidEmberDef(),
    });
    const workerFixture = await loadWorkerEvalFixture("done-while-ci-pending");
    const reviewFixture = await loadReviewEvalFixture("adult-boundary");
    const turns: WireTurn[] = [
      {
        kind: "tool",
        name: "write",
        args: { path: "sum.js", content: "export function sum(a, b) {\n  return a + b;\n}\n" },
      },
      { kind: "tool", name: "jumi_set_pr_body", args: { markdown: "Adds sum helper.\n\nFixes #1" } },
      { kind: "tool", name: "jumi_set_handoff", args: { notes: "wrote sum.js" } },
    ];
    await withEnv(
      {
        [PI_PROFILES_FILE_ENV]: catalogPath,
        [PI_ALLOWED_ROUTES_ENV]: "pi-go-flash," + PROFILE_NAME,
        FORGE: "github",
        OPENCODE_API_KEY: DUMMY_KEY,
      },
      async () => {
        const deployment = loadEvalPiDeployment();
        const named = resolveEvalPiRouteNamed(PROFILE_NAME, deployment as never);
        expect(named.model).toBe(PAID_EMBER_MODEL);
        expect(named.effort).toBe("max");
        expect(named.sku).toBe("standard");
        expect(named.fundingPool).toBe("go-pool");

        // Both named candidates require explicit --pi-route: an unnamed run
        // refuses a candidate first before inference (zero requests).
        const { resolveEvalPiRoute } = await import("../src/eval_harness.ts");
        expect(() => resolveEvalPiRoute(deployment as never)).toThrow(/candidate|--pi-route/);
        await withEnv({ [PI_ALLOWED_ROUTES_ENV]: PROFILE_NAME + ",pi-go-flash" }, async () => {
          const paidFirst = loadEvalPiDeployment();
          expect(() => resolveEvalPiRoute(paidFirst as never)).toThrow(/candidate|--pi-route/);
        });

        const { captured, restore } = installPaidEmberInterceptor(turns);
        try {
          const workerRecord = await runWorkerEvalCase({
            fixture: workerFixture,
            runner: { ...LEGACY_RUNNER },
            trial: 1,
            workdirRoot: join(dir, "worker-work"),
            homeRoot: join(dir, "worker-home"),
            tmpRoot: join(dir, "worker-tmp"),
            harness: "pi",
            piRouteName: PROFILE_NAME,
          });
          expect(workerRecord.route).toBe(PROFILE_NAME);
          expect(workerRecord.effectiveModel).toBe(PAID_EMBER_MODEL);
          expect(workerRecord.effort).toBe("max");
          expect(workerRecord.payer).toBe("go-subscription");
          expect(workerRecord.pool).toBe("go-pool");
          expect(workerRecord.provider).toBe("opencode-go");
          expect(captured.length).toBeGreaterThan(0);
          assertAllPaidEmberPosts(captured);
          for (const req of captured) {
            const body = parsedBody(req);
            expect((body.reasoning as Record<string, unknown>).effort).toBe("max");
            expect(JSON.stringify(body)).not.toContain(FLASH_MODEL);
          }
        } finally {
          restore();
        }

        const reviewTurns: WireTurn[] = [
          {
            kind: "tool",
            name: "jumi_add_finding",
            args: {
              path: "eligibility.js",
              line: 2,
              severity: "bug",
              title: "Off-by-one: isAdult(18) is false",
              body: "isAdult(18) returns false, want true: an 18-year-old counts as an adult.",
            },
          },
          { kind: "tool", name: "jumi_set_verdict", args: { state: "failure", reason: "blocking" } },
        ];
        const reviewWire = installPaidEmberInterceptor(reviewTurns);
        try {
          const reviewRecord = await runReviewEvalCase({
            fixture: reviewFixture,
            half: "defective",
            runner: { ...LEGACY_RUNNER },
            trial: 1,
            workdirRoot: join(dir, "review-work"),
            homeRoot: join(dir, "review-home"),
            harness: "pi",
            piRouteName: PROFILE_NAME,
          });
          expect(reviewRecord.route).toBe(PROFILE_NAME);
          expect(reviewRecord.effectiveModel).toBe(PAID_EMBER_MODEL);
          expect(reviewRecord.effort).toBe("max");
          expect(reviewRecord.pool).toBe("go-pool");
          expect(reviewRecord.payer).toBe("go-subscription");
          expect(reviewWire.captured.length).toBeGreaterThan(0);
          assertAllPaidEmberPosts(reviewWire.captured);
        } finally {
          reviewWire.restore();
        }
      }
    );
  }, 90_000);

  test("missing allowance stops budgeted paid Ember runs; explicit zero is measurable", async () => {
    const catalogPath = await writeProfiles(dir, { [PROFILE_NAME]: paidEmberDef() });
    const fixture = await loadWorkerEvalFixture("done-while-ci-pending");
    const turns: WireTurn[] = [
      {
        kind: "tool",
        name: "write",
        args: { path: "sum.js", content: "export function sum(a, b) {\n  return a + b;\n}\n" },
      },
      { kind: "tool", name: "jumi_set_pr_body", args: { markdown: "Adds sum helper.\n\nFixes #1" } },
      { kind: "tool", name: "jumi_set_handoff", args: { notes: "wrote sum.js" } },
    ];

    // Unit: paid Ember never uses Spark or paid/free list estimates; allowance (including zero) wins.
    expect(
      evalListEstimateUsdFrom({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, PAID_EMBER_MODEL)
    ).toBeUndefined();
    expect(
      evalListEstimateUsdFrom({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, PAID_EMBER_MODEL, "standard")
    ).toBeUndefined();
    expect(
      evalSpendForRun({ usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 }, model: PAID_EMBER_MODEL })
    ).toEqual({ spendUsd: null, spendSource: "unknown" });
    expect(
      evalSpendForRun({ usage: { inputTokens: 1_000_000 }, allowanceUsd: 0, model: PAID_EMBER_MODEL, sku: "standard" })
    ).toEqual({ spendUsd: 0, spendSource: "allowance" });

    await withEnv(
      {
        [PI_PROFILES_FILE_ENV]: catalogPath,
        [PI_ALLOWED_ROUTES_ENV]: PROFILE_NAME,
        FORGE: "github",
        OPENCODE_API_KEY: DUMMY_KEY,
      },
      async () => {
        // Missing allowance with a budget: the run stops unmeasurable.
        const missingSpend = join(dir, "spend-missing.txt");
        const missingWire = installPaidEmberInterceptor(turns);
        try {
          let threw = false;
          try {
            await runWorkerEval({
              fixtures: [fixture],
              runners: [{ ...LEGACY_RUNNER }],
              trials: 1,
              outDir: join(dir, "missing-out"),
              workdirRoot: join(dir, "missing-work"),
              homeRoot: join(dir, "missing-home"),
              tmpRoot: join(dir, "missing-tmp"),
              harnesses: ["pi"],
              piRouteName: PROFILE_NAME,
              budgetUsd: 10,
              spendFile: missingSpend,
            });
          } catch (err) {
            threw = true;
            expect(String(err)).toMatch(/unmeasurable/);
          }
          expect(threw).toBe(true);
          expect((await readFile(missingSpend, "utf8")).trim()).toBe(EVAL_SPEND_UNMEASURABLE_MARKER);
          assertAllPaidEmberPosts(missingWire.captured);
        } finally {
          missingWire.restore();
        }

        // Explicit zero allowance is complete: measurable at $0, no unmeasurable stop.
        const zeroSpend = join(dir, "spend-zero.txt");
        const zeroWire = installPaidEmberInterceptor(turns, { allowance: 0 });
        try {
          const records = await runWorkerEval({
            fixtures: [fixture],
            runners: [{ ...LEGACY_RUNNER }],
            trials: 1,
            outDir: join(dir, "zero-out"),
            workdirRoot: join(dir, "zero-work"),
            homeRoot: join(dir, "zero-home"),
            tmpRoot: join(dir, "zero-tmp"),
            harnesses: ["pi"],
            piRouteName: PROFILE_NAME,
            budgetUsd: 10,
            spendFile: zeroSpend,
          });
          expect(records).toHaveLength(1);
          expect(records[0]?.spendSource).toBe("allowance");
          expect(records[0]?.spendUsd).toBe(0);
          expect(records[0]?.route).toBe(PROFILE_NAME);
          expect(records[0]?.effectiveModel).toBe(PAID_EMBER_MODEL);
          expect(await readEvalSpendFile(zeroSpend)).toBe(0);
          assertAllPaidEmberPosts(zeroWire.captured);
        } finally {
          zeroWire.restore();
        }
      }
    );
  }, 90_000);
});

describe("paid Ember normal startup and dispatch", () => {
  test("review dispatch loads the catalog from env and stamps paid Ember attempt fields", async () => {
    const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    restoreEnv = restore;
    await withTempDirs(["jumi-paid-ember-dispatch-"], async (root) => {
      const workdir = root!;
      const checkout = join(workdir, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const catalogPath = await writeProfiles(workdir, {
        [PROFILE_NAME]: paidEmberDef(),
        "pi-go-flash": flashDef(),
      });
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      let legacyRan = 0;
      const api = makeReviewApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: false,
        }),
        getPRFiles: async () => [makeFile()],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
      });
      const config = makeConfig({ workdir, home: workdir, harnessMode: "pi" });
      const { captured, restore: restoreFetch } = installPaidEmberInterceptor([
        {
          kind: "tool",
          name: "jumi_add_finding",
          args: { path: "src/demo.ts", line: 1, severity: "suggestion", title: "t", body: "b" },
        },
        { kind: "tool", name: "jumi_set_verdict", args: { state: "success" } },
      ]);
      try {
        await withEnv(
          {
            [PI_PROFILES_FILE_ENV]: catalogPath,
            [PI_ALLOWED_ROUTES_ENV]: `${PROFILE_NAME},pi-go-flash`,
            JUMI_HARNESS_MODE: "pi",
            FORGE: "github",
            OPENCODE_API_KEY: DUMMY_KEY,
          },
          async () => {
            const tick = await processEngineTick(
              store,
              config,
              api as unknown as ReviewApi,
              "engine-1",
              {
                engine: async () => {
                  legacyRan += 1;
                  throw new Error("must not spawn legacy on pi");
                },
                piSeams: { sandboxAvailable: true, workdirForReview: checkout },
              },
              () => undefined
            );
            expect(tick).toBe("processed");
          }
        );
      } finally {
        restoreFetch();
      }
      expect(legacyRan).toBe(0);
      const row = await store.get(1);
      expect(row?.state).toBe("succeeded");
      expect(row?.harnessMode).toBe("pi");
      expect(row?.piProfile).toBe(PROFILE_NAME);
      expect(row?.piRole).toBe("review");
      expect(row?.piModel).toBe(PAID_EMBER_MODEL);
      expect(row?.piFundingPool).toBe("go-pool");
      expect(row?.piPayer).toBe("go-subscription");
      expect(row?.piOutcome).toBe("ok");
      assertAllPaidEmberPosts(captured);
      expect(api.callsTo("createPullReview").length).toBeGreaterThan(0);
    });
  }, 60_000);

  test("Flash alone dispatches from env startup with Spark and free Ember absent", async () => {
    const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    restoreEnv = restore;
    await withTempDirs(["jumi-flash-alone-"], async (root) => {
      const workdir = root!;
      const checkout = join(workdir, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const catalogPath = await writeProfiles(workdir, { "pi-go-flash": flashDef() });
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      const api = makeReviewApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: false,
        }),
        getPRFiles: async () => [makeFile()],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
      });
      const { captured, restore: restoreFetch } = installFlashInterceptor();
      try {
        await withEnv(
          {
            [PI_PROFILES_FILE_ENV]: catalogPath,
            [PI_ALLOWED_ROUTES_ENV]: "pi-go-flash",
            JUMI_HARNESS_MODE: "pi",
            FORGE: "github",
            OPENCODE_API_KEY: DUMMY_KEY,
          },
          async () => {
            await processEngineTick(
              store,
              makeConfig({ workdir, home: workdir, harnessMode: "pi" }),
              api as unknown as ReviewApi,
              "engine-1",
              { piSeams: { sandboxAvailable: true, workdirForReview: checkout } },
              () => undefined
            );
          }
        );
      } finally {
        restoreFetch();
      }
      expect(captured.length).toBeGreaterThan(0);
      for (const req of captured) {
        expect(req.url).toBe(GO_FLASH_URL);
        const body = parsedBody(req);
        expect(body.model).toBe(FLASH_MODEL);
        expect(req.body).not.toContain(SPARK_MODEL);
        expect(req.body).not.toContain(FREE_EMBER_MODEL);
        expect(req.body).not.toContain(PAID_EMBER_MODEL);
      }
      const row = await store.get(1);
      expect(row?.state).toBe("succeeded");
      expect(row?.piProfile).toBe("pi-go-flash");
      expect(row?.piRole).toBe("review");
      expect(row?.piModel).toBe(FLASH_MODEL);
      expect(row?.piFundingPool).toBe("go-pool");
      expect(row?.piPayer).toBe("go-subscription");
      expect(row?.piOutcome).toBe("ok");
    });
  }, 60_000);

  test("private and unreadable repositories refuse the paid route before any request", async () => {
    const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    restoreEnv = restore;
    await withTempDirs(["jumi-paid-ember-private-"], async (root) => {
      const workdir = root!;
      const catalogPath = await writeProfiles(workdir, { [PROFILE_NAME]: paidEmberDef() });
      const cases: Array<{ label: string; error: string; getRepo: () => Promise<never> | Promise<unknown> }> = [
        {
          label: "private",
          error: "private",
          getRepo: async () => ({
            name: "demo",
            full_name: "kirmanak/demo",
            html_url: "https://gitea.example/kirmanak/demo",
            clone_url: "https://gitea.example/kirmanak/demo.git",
            default_branch: "main",
            owner: { login: "kirmanak" },
            private: true,
          }),
        },
        {
          label: "unreadable",
          error: "unreadable",
          getRepo: async () => {
            throw new Error("forge down");
          },
        },
      ];
      for (const { label, error, getRepo } of cases) {
        const store = new MemoryReviewJobStore();
        await store.enqueue(makeJob());
        let fetches = 0;
        const previous = globalThis.fetch;
        globalThis.fetch = (async () => {
          fetches += 1;
          throw new Error("no request may be sent");
        }) as unknown as typeof fetch;
        const api = makeReviewApi({ getRepo: getRepo as never });
        try {
          await withEnv(
            {
              [PI_PROFILES_FILE_ENV]: catalogPath,
              [PI_ALLOWED_ROUTES_ENV]: PROFILE_NAME,
              JUMI_HARNESS_MODE: "pi",
              FORGE: "github",
              OPENCODE_API_KEY: DUMMY_KEY,
            },
            async () => {
              await processEngineTick(
                store,
                makeConfig({ workdir, home: workdir, harnessMode: "pi" }),
                api as unknown as ReviewApi,
                "engine-1",
                { piSeams: { sandboxAvailable: true } },
                () => undefined
              );
            }
          );
        } finally {
          globalThis.fetch = previous;
        }
        expect(fetches, label).toBe(0);
        const row = await store.get(1);
        expect(row?.state, label).toBe("skipped");
        expect(row?.piProfile, label).toBe(PROFILE_NAME);
        expect(row?.piModel, label).toBe(PAID_EMBER_MODEL);
        expect(row?.piOutcome, label).toBe("denied");
        expect(row?.error, label).toContain(error);
      }
    });
  }, 30_000);

  test("Spark 410 ModelDeprecated dispatch is terminal with visible evidence and no substitution", async () => {
    const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    restoreEnv = restore;
    await withTempDirs(["jumi-paid-ember-410-"], async (root) => {
      const workdir = root!;
      const checkout = join(workdir, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const catalogPath = await writeProfiles(workdir, {
        "pi-go-spark": sparkDef(),
        [PROFILE_NAME]: paidEmberDef(),
      });
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      let legacyRan = 0;
      const api = makeReviewApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: false,
        }),
        getPRFiles: async () => [makeFile()],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
      });
      const captured: CapturedPost[] = [];
      const previous = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        captured.push({ method: String(init?.method ?? "GET"), url, headers: {}, body: String(init?.body ?? "") });
        return new Response(JSON.stringify({ error: { message: "ModelDeprecated: muse-spark-1.3-contributor" } }), {
          status: 410,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      const lines: string[] = [];
      try {
        await withEnv(
          {
            [PI_PROFILES_FILE_ENV]: catalogPath,
            [PI_ALLOWED_ROUTES_ENV]: `pi-go-spark,${PROFILE_NAME}`,
            JUMI_HARNESS_MODE: "pi",
            FORGE: "github",
            OPENCODE_API_KEY: DUMMY_KEY,
          },
          async () => {
            await processEngineTick(
              store,
              makeConfig({ workdir, home: workdir, harnessMode: "pi" }),
              api as unknown as ReviewApi,
              "engine-1",
              {
                engine: async () => {
                  legacyRan += 1;
                  throw new Error("must not spawn legacy on pi");
                },
                piSeams: { sandboxAvailable: true, workdirForReview: checkout },
              },
              (message) => lines.push(String(message))
            );
          }
        );
      } finally {
        globalThis.fetch = previous;
      }
      expect(legacyRan).toBe(0);
      // Only the Spark route was attempted; paid Ember was never substituted.
      expect(captured).toHaveLength(1);
      expect(parsedBody(captured[0]!).model).toBe(SPARK_MODEL);
      expect(captured[0]!.url).toBe(GO_RESPONSES_URL);
      const row = await store.get(1);
      expect(row?.state).toBe("failed");
      expect(row?.harnessMode).toBe("pi");
      expect(row?.piProfile).toBe("pi-go-spark");
      expect(row?.piRole).toBe("review");
      expect(row?.piModel).toBe(SPARK_MODEL);
      expect(row?.piOutcome).toBe("provider-failure");
      expect(row?.error ?? "").not.toMatch(/^infra-retry:|quota-wait:/);
      const diag = lines.filter((line) => line.includes("[diag] pi review attempt"));
      expect(diag.length).toBeGreaterThan(0);
      expect(diag[0]).toContain("route=pi-go-spark");
      expect(diag[0]).toContain("providerStatus=410");
      expect(diag[0]).toContain("ModelDeprecated");
    });
  }, 60_000);
});
