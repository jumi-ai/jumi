import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EVAL_BUDGET_UNMEASURABLE_REASON,
  EVAL_SPEND_UNMEASURABLE_MARKER,
  evalListEstimateUsdFrom,
  evalSpendForRun,
  loadEvalPiDeployment,
  readEvalSpendFile,
  resolveEvalPiRoute,
  resolveEvalPiRouteNamed,
  writeEvalSpendFile,
  writeEvalSpendUnmeasurable,
} from "../src/eval_harness.ts";
import { tryLoopbackGoRoute } from "../src/eval_pi_go_route.ts";
import { loadReviewEvalFixture, parseReviewEvalArgs, runReviewEval, runReviewEvalCase } from "../src/review_eval.ts";
import { loadWorkerEvalFixture, parseWorkerEvalArgs, runWorkerEval, runWorkerEvalCase } from "../src/worker_eval.ts";
import { withEnv } from "./harness/env.ts";

const SPARK_MODEL = "muse-spark-1.3-contributor";
const FLASH_MODEL = "deepseek-v4.1-flash";
const EMBER_MODEL = "muse-ember-1.1-free";
const GO_PAYER = "go-subscription";

function sparkDef(endpoint = "https://opencode.ai/zen/go/v1") {
  return {
    provider: "opencode-go",
    model: SPARK_MODEL,
    endpoint,
    fundingPool: "go-pool",
    payer: GO_PAYER,
    credentialRef: "env:EXAMPLE_GO_KEY",
    scopes: ["public"],
    sku: "contributor",
  };
}

function flashDef(endpoint = "https://opencode.ai/inference/go", overrides: Record<string, unknown> = {}) {
  return {
    provider: "opencode-go",
    model: FLASH_MODEL,
    effort: "max",
    endpoint,
    fundingPool: "go-pool",
    payer: GO_PAYER,
    credentialRef: "env:OPENCODE_API_KEY",
    scopes: ["public"],
    sku: "standard",
    ...overrides,
  };
}

function emberDef(endpoint = "https://opencode.ai/inference/go", overrides: Record<string, unknown> = {}) {
  return {
    provider: "opencode-go",
    model: EMBER_MODEL,
    effort: "max",
    endpoint,
    fundingPool: "go-ember-free",
    payer: GO_PAYER,
    credentialRef: "env:OPENCODE_API_KEY",
    scopes: ["public"],
    sku: "free",
    ...overrides,
  };
}

type WireTurn = { kind: "tool"; name: string; args: Record<string, unknown> } | { kind: "text"; text: string };

type Captured = { method: string; url: string; headers: Record<string, string>; body: string };

function completionsToolTurn(callId: string, name: string, args: Record<string, unknown>): string {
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

function completionsTextTurn(text: string): string {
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

function responsesToolTurn(callId: string, itemId: string, name: string, args: Record<string, unknown>): string {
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
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    },
  ];
  return `${events.map((e) => `data: ${JSON.stringify(e)}\n`).join("\n")}\n`;
}

function responsesTextTurn(tag: string, text: string): string {
  const item = { type: "message", id: `msg_${tag}`, role: "assistant", content: [] };
  const done = {
    type: "message",
    id: `msg_${tag}`,
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  };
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
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    },
  ];
  return `${events.map((e) => `data: ${JSON.stringify(e)}\n`).join("\n")}\n`;
}

function installGoInterceptor(turns: WireTurn[]): { captured: Captured[]; restore: () => void } {
  const queue = [...turns];
  const captured: Captured[] = [];
  let n = 0;
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    let url = "";
    try {
      url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    } catch {
      return previous(input as string, init);
    }
    let host = "";
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return previous(input, init);
    }
    if (host !== "opencode.ai") return previous(input, init) as Promise<Response>;
    const headers: Record<string, string> = {};
    const rawHeaders = (init as { headers?: unknown } | undefined)?.headers;
    if (rawHeaders instanceof Headers) {
      rawHeaders.forEach((value, key) => {
        headers[key] = value;
      });
    } else if (rawHeaders && typeof rawHeaders === "object") {
      Object.assign(headers, rawHeaders);
    }
    const body = String((init as { body?: unknown } | undefined)?.body ?? "");
    captured.push({ method: String((init as { method?: unknown } | undefined)?.method ?? "GET"), url, headers, body });
    n += 1;
    const next: WireTurn = queue.shift() ?? { kind: "text", text: "done" };
    const isCompletions = url.includes("/chat/completions");
    const payload = isCompletions
      ? next.kind === "tool"
        ? completionsToolTurn(`call_${n}`, next.name, next.args)
        : completionsTextTurn(next.text)
      : next.kind === "tool"
        ? responsesToolTurn(`call_${n}`, `fc_${n}`, next.name, next.args)
        : responsesTextTurn(`t${n}`, next.text);
    return new Response(payload, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return { captured, restore: () => (globalThis.fetch = previous) };
}

function headerOf(req: Captured, name: string): string | undefined {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(req.headers)) if (k.toLowerCase() === want) return v;
  return undefined;
}

function bodyModelOf(req: Captured): string | undefined {
  try {
    const parsed = JSON.parse(req.body) as Record<string, unknown>;
    if (typeof parsed["model"] === "string") return parsed["model"] as string;
  } catch {
    return undefined;
  }
  return undefined;
}

function bodyEffectiveMax(req: Captured): string | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(req.body) as Record<string, unknown>;
  } catch {
    return "wire request body is not JSON";
  }
  const texts: string[] = [];
  const collect = (v: unknown) => {
    if (typeof v === "string" && v.trim()) texts.push(v.trim());
    else if (v && typeof v === "object") {
      if (Array.isArray(v)) v.forEach(collect);
      else Object.values(v as Record<string, unknown>).forEach(collect);
    }
  };
  collect(parsed);
  const lowered = texts.map((s) => s.toLowerCase());
  if (lowered.includes("max")) return null;
  if (parsed["reasoning_effort"] !== undefined || parsed["reasoning"] !== undefined)
    return "wire effective effort is not max";
  return null;
}

const LEGACY_RUNNER = { name: "fake", type: "opencode", model: "fake/model" } as const;

describe("pi go eval cli and routing", () => {
  test("both CLIs accept an explicit pi profile by name", () => {
    expect(parseWorkerEvalArgs(["--out", "x", "--pi-route", "pi-go-flash"]).piRoute).toBe("pi-go-flash");
    expect(parseWorkerEvalArgs(["--out", "x", "--pi-route=pi-go-ember"]).piRoute).toBe("pi-go-ember");
    expect(parseReviewEvalArgs(["--out", "x", "--pi-route", "pi-go-spark"]).piRoute).toBe("pi-go-spark");
    expect(parseReviewEvalArgs(["--out", "x", "--pi-route=pi-go-flash"]).piRoute).toBe("pi-go-flash");
  });

  test("unnamed spark keeps working; unnamed candidate first sends zero requests", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-pi-route-"));
    try {
      const sparkPath = join(dir, "spark.json");
      await writeFile(sparkPath, JSON.stringify({ spark: sparkDef("http://127.0.0.1:1") }));
      await withEnv(
        { JUMI_PI_PROFILES_FILE: sparkPath, JUMI_PI_ALLOWED_ROUTES: "spark", FORGE: undefined },
        async () => {
          const dep = loadEvalPiDeployment();
          expect(resolveEvalPiRoute(dep).model).toBe(SPARK_MODEL);
        }
      );
      const candPath = join(dir, "cand.json");
      await writeFile(candPath, JSON.stringify({ flash: flashDef() }));
      await withEnv({ JUMI_PI_PROFILES_FILE: candPath, JUMI_PI_ALLOWED_ROUTES: "flash", FORGE: "github" }, async () => {
        const dep = loadEvalPiDeployment();
        let requests = 0;
        const prev = globalThis.fetch;
        globalThis.fetch = (async (...a: Parameters<typeof fetch>) => {
          requests += 1;
          return prev(...a);
        }) as typeof fetch;
        try {
          expect(() => resolveEvalPiRoute(dep)).toThrow(/unnamed.*candidate|--pi-route/);
        } finally {
          globalThis.fetch = prev;
        }
        expect(requests).toBe(0);
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("named non-first candidate works with FORGE=github; missing forge fails before inference", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-pi-named-"));
    try {
      const path = join(dir, "profiles.json");
      await writeFile(path, JSON.stringify({ spark: sparkDef(), flash: flashDef() }));
      await withEnv(
        { JUMI_PI_PROFILES_FILE: path, JUMI_PI_ALLOWED_ROUTES: "spark,flash", FORGE: "github" },
        async () => {
          const dep = loadEvalPiDeployment();
          const route = resolveEvalPiRouteNamed("flash", dep);
          expect(route.model).toBe(FLASH_MODEL);
          expect(route.effort).toBe("max");
        }
      );
      await withEnv(
        { JUMI_PI_PROFILES_FILE: path, JUMI_PI_ALLOWED_ROUTES: "spark,flash", FORGE: undefined },
        async () => {
          let requests = 0;
          const prev = globalThis.fetch;
          globalThis.fetch = (async (...a: Parameters<typeof fetch>) => {
            requests += 1;
            return prev(...a);
          }) as typeof fetch;
          try {
            expect(() => loadEvalPiDeployment()).toThrow(/FORGE=github/);
          } finally {
            globalThis.fetch = prev;
          }
          expect(requests).toBe(0);
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("invalid tuples, private scope and unapproved destinations fail before inference", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-pi-invalid-"));
    try {
      const badSku = join(dir, "badsku.json");
      await writeFile(badSku, JSON.stringify({ flash: flashDef(undefined, { sku: "free" }) }));
      await withEnv({ JUMI_PI_PROFILES_FILE: badSku, JUMI_PI_ALLOWED_ROUTES: "flash", FORGE: "github" }, async () => {
        expect(() => loadEvalPiDeployment()).toThrow();
      });
      const evil = join(dir, "evil.json");
      await writeFile(
        evil,
        JSON.stringify({ flash: { ...flashDef("https://evil.example.com/x"), endpoint: "https://evil.example.com/x" } })
      );
      await withEnv({ JUMI_PI_PROFILES_FILE: evil, JUMI_PI_ALLOWED_ROUTES: "flash", FORGE: "github" }, async () => {
        let requests = 0;
        const prev = globalThis.fetch;
        globalThis.fetch = (async (...a: Parameters<typeof fetch>) => {
          requests += 1;
          return prev(...a);
        }) as typeof fetch;
        try {
          expect(() => loadEvalPiDeployment()).toThrow();
        } finally {
          globalThis.fetch = prev;
        }
        expect(requests).toBe(0);
      });
      for (const key of ["flash", "ember"] as const) {
        const def = key === "flash" ? flashDef() : emberDef();
        const privatePath = join(dir, `${key}-private.json`);
        await writeFile(privatePath, JSON.stringify({ [key]: { ...def, scopes: ["private"] } }));
        await withEnv(
          { JUMI_PI_PROFILES_FILE: privatePath, JUMI_PI_ALLOWED_ROUTES: key, FORGE: "github" },
          async () => {
            let requests = 0;
            const prev = globalThis.fetch;
            globalThis.fetch = (async (...a: Parameters<typeof fetch>) => {
              requests += 1;
              return prev(...a);
            }) as typeof fetch;
            try {
              expect(() => loadEvalPiDeployment()).toThrow(/private scope/);
            } finally {
              globalThis.fetch = prev;
            }
            expect(requests).toBe(0);
          }
        );
      }
      const loopPrivate = join(dir, "loop-private.json");
      await writeFile(
        loopPrivate,
        JSON.stringify({
          flash: { ...flashDef("http://127.0.0.1:1"), endpoint: "http://127.0.0.1:1", scopes: ["private"] },
        })
      );
      await withEnv(
        { JUMI_PI_PROFILES_FILE: loopPrivate, JUMI_PI_ALLOWED_ROUTES: "flash", FORGE: "github" },
        async () => {
          let requests = 0;
          const prev = globalThis.fetch;
          globalThis.fetch = (async (...a: Parameters<typeof fetch>) => {
            requests += 1;
            return prev(...a);
          }) as typeof fetch;
          try {
            expect(() => loadEvalPiDeployment()).toThrow();
            const privateCatalog = {
              flash: {
                ...flashDef("http://127.0.0.1:1"),
                endpoint: "http://127.0.0.1:1",
                scopes: ["private"],
              },
            };
            expect(() =>
              resolveEvalPiRouteNamed("flash", { catalog: privateCatalog, allowlist: ["flash"] } as never, {
                forge: "github",
              })
            ).toThrow();
            expect(() =>
              tryLoopbackGoRoute(
                "flash",
                privateCatalog as never,
                ["flash"],
                new Error("unknown endpoint http://127.0.0.1:1"),
                "github"
              )
            ).toThrow();
          } finally {
            globalThis.fetch = prev;
          }
          expect(requests).toBe(0);
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe("pi go eval spend identity", () => {
  test("never applies spark prices to candidates; allowance wins including zero", () => {
    expect(evalListEstimateUsdFrom({ inputTokens: 1000000 }, FLASH_MODEL)).toBeUndefined();
    expect(evalListEstimateUsdFrom({ inputTokens: 1000000 }, EMBER_MODEL)).toBeUndefined();
    expect(evalListEstimateUsdFrom({ inputTokens: 1000000, outputTokens: 0 }, SPARK_MODEL)).toBeCloseTo(0.1, 9);
    expect(evalListEstimateUsdFrom({ inputTokens: 1000000 }, SPARK_MODEL)).toBeUndefined();
    expect(evalListEstimateUsdFrom({ outputTokens: 1000000 }, SPARK_MODEL)).toBeUndefined();
    expect(evalListEstimateUsdFrom({ inputTokens: 1000000 }, SPARK_MODEL, "free")).toBeUndefined();
    const candTokens = evalSpendForRun({ usage: { inputTokens: 1000000 }, model: FLASH_MODEL });
    expect(candTokens).toEqual({ spendUsd: null, spendSource: "unknown" });
    const candZero = evalSpendForRun({ usage: { inputTokens: 1000000 }, allowanceUsd: 0, model: FLASH_MODEL });
    expect(candZero).toEqual({ spendUsd: 0, spendSource: "allowance" });
    const sparkTokens = evalSpendForRun({
      usage: { inputTokens: 1000000, outputTokens: 0 },
      model: SPARK_MODEL,
    });
    expect(sparkTokens.spendSource).toBe("list-estimate");
  });

  test("invalid spend file and failed persistence surface a nonzero stop", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-spend-strict-"));
    try {
      const bad = join(dir, "bad.txt");
      await writeFile(bad, "not-a-number\n");
      await expect(readEvalSpendFile(bad)).rejects.toThrow(/invalid/);
      const marker = join(dir, "marker.txt");
      await writeEvalSpendUnmeasurable(marker);
      expect((await readFile(marker, "utf8")).trim()).toBe(EVAL_SPEND_UNMEASURABLE_MARKER);
      await expect(readEvalSpendFile(marker)).rejects.toThrow(/unmeasurable/);
      const missing = join(dir, "does-not-exist.txt");
      expect(await readEvalSpendFile(missing)).toBe(0);
      const round = join(dir, "round.txt");
      await writeEvalSpendFile(round, 0.25);
      expect(await readEvalSpendFile(round)).toBeCloseTo(0.25, 9);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe("pi go eval offline for all three profiles", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "eval-pi-go-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  async function catalogFor(model: string, endpoint: string): Promise<string> {
    const path = join(dir, `profiles-${model}-${Date.now()}.json`);
    const def =
      model === SPARK_MODEL ? sparkDef(endpoint) : model === FLASH_MODEL ? flashDef(endpoint) : emberDef(endpoint);
    const name = model === SPARK_MODEL ? "pi-go-spark" : model === FLASH_MODEL ? "pi-go-flash" : "pi-go-ember";
    await writeFile(path, JSON.stringify({ [name]: def }));
    return path;
  }

  test("worker eval runs spark, flash and ember on the default SDK path with exact model and effort", async () => {
    const cases: Array<{ model: string; name: string }> = [
      { model: SPARK_MODEL, name: "pi-go-spark" },
      { model: FLASH_MODEL, name: "pi-go-flash" },
      { model: EMBER_MODEL, name: "pi-go-ember" },
    ];
    for (const { model, name } of cases) {
      const endpoint =
        model === FLASH_MODEL
          ? "https://opencode.ai/inference/go"
          : model === EMBER_MODEL
            ? "https://opencode.ai/inference/go"
            : "https://opencode.ai/zen/go/v1";
      const catalogPath = await catalogFor(model, endpoint);
      await withEnv(
        {
          JUMI_PI_PROFILES_FILE: catalogPath,
          JUMI_PI_ALLOWED_ROUTES: name,
          FORGE: "github",
          OPENCODE_API_KEY: "probe-loopback-key",
        },
        async () => {
          const fixture = await loadWorkerEvalFixture("done-while-ci-pending");
          const { captured, restore } = installGoInterceptor([
            {
              kind: "tool",
              name: "write",
              args: { path: "sum.js", content: "export function sum(a, b) {\n  return a + b;\n}\n" },
            },
            { kind: "tool", name: "jumi_set_pr_body", args: { markdown: "Adds sum helper.\n\nFixes #1" } },
            { kind: "tool", name: "jumi_set_handoff", args: { notes: "wrote sum.js" } },
          ]);
          try {
            const record = await runWorkerEvalCase({
              fixture,
              runner: { ...LEGACY_RUNNER },
              trial: 1,
              workdirRoot: join(dir, "work"),
              homeRoot: join(dir, "home"),
              tmpRoot: join(dir, "tmp"),
              harness: "pi",
              piRouteName: name,
            });
            expect(captured.length).toBeGreaterThan(0);
            expect(record.route).toBe(name);
            expect(record.effectiveModel).toBe(model);
            expect(record.payer).toBe(GO_PAYER);
            expect(record.trial).toBe(1);
            expect(record.durationMs).toBeGreaterThanOrEqual(0);
            expect(record.usage).toBeDefined();
            for (const req of captured) {
              expect(bodyModelOf(req)).toBe(model);
              expect(req.url).toContain("opencode.ai");
              expect(headerOf(req, "authorization")).toMatch(/^Bearer /);
              const session = headerOf(req, "x-opencode-session");
              expect(session).toBeDefined();
              expect(String(session).trim().length).toBeGreaterThan(8);
              expect(headerOf(req, "User-Agent")).toBe("jumi/1.0");
              expect(headerOf(req, "x-opencode-client")).toBe("jumi");
              if (model === SPARK_MODEL) {
                expect(req.body).not.toContain(FLASH_MODEL);
                expect(req.body).not.toContain(EMBER_MODEL);
              } else {
                expect(bodyEffectiveMax(req)).toBeNull();
                expect(req.body).not.toContain(SPARK_MODEL);
              }
            }
            const sessions = new Set(captured.map((r) => headerOf(r, "x-opencode-session")));
            expect(sessions.size).toBe(1);
            expect(record.provider).toBe("opencode-go");
            if (model === SPARK_MODEL) {
              expect(record.effort).toBeNull();
              expect(record.spendSource).toBe("list-estimate");
            } else {
              expect(record.effort).toBe("max");
              expect(record.spendSource).toBe("unknown");
              expect(record.spendUsd).toBeNull();
            }
            expect(record.verdict).toBe("pass");
          } finally {
            restore();
          }
        }
      );
    }
  }, 60000);

  test("review eval runs both halves for spark, flash and ember with exact model", async () => {
    const cases: Array<{ model: string; name: string }> = [
      { model: SPARK_MODEL, name: "pi-go-spark" },
      { model: FLASH_MODEL, name: "pi-go-flash" },
      { model: EMBER_MODEL, name: "pi-go-ember" },
    ];
    for (const { model, name } of cases) {
      const endpoint = "https://opencode.ai/inference/go";
      const useEndpoint = model === SPARK_MODEL ? "https://opencode.ai/zen/go/v1" : endpoint;
      const catalogPath = await catalogFor(model, useEndpoint);
      for (const half of ["defective", "repaired"] as const) {
        await withEnv(
          {
            JUMI_PI_PROFILES_FILE: catalogPath,
            JUMI_PI_ALLOWED_ROUTES: name,
            FORGE: "github",
            OPENCODE_API_KEY: "probe-loopback-key",
          },
          async () => {
            const fixture = await loadReviewEvalFixture("adult-boundary");
            const turns: WireTurn[] =
              half === "defective"
                ? [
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
                  ]
                : [{ kind: "tool", name: "jumi_set_verdict", args: { state: "success", reason: "clean" } }];
            const { captured, restore } = installGoInterceptor(turns);
            try {
              const record = await runReviewEvalCase({
                fixture,
                half,
                runner: { ...LEGACY_RUNNER },
                trial: 1,
                workdirRoot: join(dir, "work"),
                homeRoot: join(dir, "home"),
                harness: "pi",
                piRouteName: name,
              });
              expect(captured.length).toBeGreaterThan(0);
              expect(record.route).toBe(name);
              expect(record.effectiveModel).toBe(model);
              expect(record.half).toBe(half);
              for (const req of captured) {
                expect(bodyModelOf(req)).toBe(model);
                if (model !== SPARK_MODEL) expect(bodyEffectiveMax(req)).toBeNull();
              }
              expect(record.verdict).toBe("pass");
              expect(record.treeClean).toBe(true);
            } finally {
              restore();
            }
          }
        );
      }
    }
  }, 90000);

  test("non-first candidate selection works through runWorkerEval with one spend file", async () => {
    const catalogPath = join(dir, "profiles.json");
    await writeFile(
      catalogPath,
      JSON.stringify({
        "pi-go-spark": sparkDef("https://opencode.ai/zen/go/v1"),
        "pi-go-flash": flashDef("https://opencode.ai/inference/go"),
      })
    );
    await withEnv(
      {
        JUMI_PI_PROFILES_FILE: catalogPath,
        JUMI_PI_ALLOWED_ROUTES: "pi-go-spark,pi-go-flash",
        FORGE: "github",
        OPENCODE_API_KEY: "probe-loopback-key",
      },
      async () => {
        const fixture = await loadWorkerEvalFixture("done-while-ci-pending");
        const spendFile = join(dir, "spend.txt");
        const { captured, restore } = installGoInterceptor([
          {
            kind: "tool",
            name: "write",
            args: { path: "sum.js", content: "export function sum(a, b) {\n  return a + b;\n}\n" },
          },
          { kind: "tool", name: "jumi_set_pr_body", args: { markdown: "Adds sum helper.\n\nFixes #1" } },
          { kind: "tool", name: "jumi_set_handoff", args: { notes: "wrote sum.js" } },
        ]);
        try {
          const records = await runWorkerEval({
            fixtures: [fixture],
            runners: [{ ...LEGACY_RUNNER }],
            trials: 1,
            outDir: join(dir, "out"),
            workdirRoot: join(dir, "work"),
            homeRoot: join(dir, "home"),
            tmpRoot: join(dir, "tmp"),
            harnesses: ["pi"],
            piRouteName: "pi-go-flash",
            spendFile,
          });
          expect(records[0]?.route).toBe("pi-go-flash");
          expect(records[0]?.effectiveModel).toBe(FLASH_MODEL);
          expect(captured.length).toBeGreaterThan(0);
          for (const req of captured) expect(bodyModelOf(req)).toBe(FLASH_MODEL);
        } finally {
          restore();
        }
      }
    );
  }, 30000);

  test("sequential worker then review share one spend file in both role orders", async () => {
    const catalogPath = join(dir, "profiles.json");
    await writeFile(catalogPath, JSON.stringify({ "pi-go-spark": sparkDef("https://opencode.ai/zen/go/v1") }));
    const runOnce = async (order: "worker-first" | "review-first") => {
      const spendFile = join(dir, `spend-${order}.txt`);
      const workerOut = join(dir, `wout-${order}`);
      const reviewOut = join(dir, `rout-${order}`);
      await withEnv(
        { JUMI_PI_PROFILES_FILE: catalogPath, JUMI_PI_ALLOWED_ROUTES: "pi-go-spark", OPENCODE_API_KEY: "k" },
        async () => {
          const workerFixture = await loadWorkerEvalFixture("done-while-ci-pending");
          const reviewFixture = await loadReviewEvalFixture("adult-boundary");
          const piInvokeWorker = async ({
            workdir,
            store,
          }: {
            workdir: string;
            store: { setPrBody: (v: unknown) => { ok: boolean }; getPrRemaining?: () => string[] };
          }) => {
            const { writeFile: wf } = await import("node:fs/promises");
            const { join: j } = await import("node:path");
            await wf(j(workdir, "sum.js"), "export function sum(a, b) {\n  return a + b;\n}\n");
            (store as unknown as { setPrBody: (v: unknown) => unknown }).setPrBody({
              markdown: "Adds sum helper.\n\nFixes #1",
            });
            return { usage: { inputTokens: 1000000, outputTokens: 0 }, allowanceUsd: 0.05 };
          };
          const piInvokeReview = async ({
            half,
          }: {
            store: { addFinding: (v: unknown) => { ok: boolean }; setVerdict: (v: unknown) => { ok: boolean } };
            half?: string;
          }) => {
            void half;
            return { usage: { inputTokens: 1000000, outputTokens: 0 }, allowanceUsd: 0.04 };
          };
          if (order === "worker-first") {
            await runWorkerEval({
              fixtures: [workerFixture],
              runners: [{ ...LEGACY_RUNNER }],
              trials: 1,
              outDir: workerOut,
              workdirRoot: join(dir, "wwork"),
              homeRoot: join(dir, "whome"),
              tmpRoot: join(dir, "wtmp"),
              harnesses: ["pi"],
              budgetUsd: 10,
              spendFile,
              piInvokeForRoute: () => piInvokeWorker as never,
            });
            await runReviewEval({
              fixtures: [reviewFixture],
              halves: ["defective"],
              runners: [{ ...LEGACY_RUNNER }],
              trials: 1,
              outDir: reviewOut,
              workdirRoot: join(dir, "rwork"),
              homeRoot: join(dir, "rhome"),
              harnesses: ["pi"],
              budgetUsd: 10,
              spendFile,
              piInvokeForRoute: () => piInvokeReview as never,
            });
          } else {
            await runReviewEval({
              fixtures: [reviewFixture],
              halves: ["defective"],
              runners: [{ ...LEGACY_RUNNER }],
              trials: 1,
              outDir: reviewOut,
              workdirRoot: join(dir, "rwork2"),
              homeRoot: join(dir, "rhome2"),
              harnesses: ["pi"],
              budgetUsd: 10,
              spendFile,
              piInvokeForRoute: () => piInvokeReview as never,
            });
            await runWorkerEval({
              fixtures: [workerFixture],
              runners: [{ ...LEGACY_RUNNER }],
              trials: 1,
              outDir: workerOut,
              workdirRoot: join(dir, "wwork2"),
              homeRoot: join(dir, "whome2"),
              tmpRoot: join(dir, "wtmp2"),
              harnesses: ["pi"],
              budgetUsd: 10,
              spendFile,
              piInvokeForRoute: () => piInvokeWorker as never,
            });
          }
          const total = await readEvalSpendFile(spendFile);
          expect(total).toBeCloseTo(0.09, 9);
        }
      );
    };
    await runOnce("worker-first");
    await runOnce("review-first");
  }, 60000);

  test("unmeasurable persists across processes", async () => {
    const catalogPath = join(dir, "profiles-persist.json");
    await writeFile(catalogPath, JSON.stringify({ "pi-go-flash": flashDef() }));
    const spendFile = join(dir, "spend-unmeas.txt");
    await withEnv(
      { JUMI_PI_PROFILES_FILE: catalogPath, JUMI_PI_ALLOWED_ROUTES: "pi-go-flash", FORGE: "github" },
      async () => {
        const fixture = await loadWorkerEvalFixture("done-while-ci-pending");
        let threw = false;
        try {
          await runWorkerEval({
            fixtures: [fixture],
            runners: [{ ...LEGACY_RUNNER }],
            trials: 1,
            outDir: join(dir, "uout"),
            workdirRoot: join(dir, "uwork"),
            homeRoot: join(dir, "uhome"),
            tmpRoot: join(dir, "utmp"),
            harnesses: ["pi"],
            piRouteName: "pi-go-flash",
            budgetUsd: 10,
            spendFile,
            piInvokeForRoute: () => (async () => ({ usage: { inputTokens: 10 } })) as never,
          });
        } catch (err) {
          threw = true;
          expect(String(err)).toMatch(/unmeasurable/);
        }
        expect(threw).toBe(true);
        expect((await readFile(spendFile, "utf8")).trim()).toBe(EVAL_SPEND_UNMEASURABLE_MARKER);
        let threw2 = false;
        try {
          await readEvalSpendFile(spendFile);
        } catch (err) {
          threw2 = true;
          expect(String(err)).toMatch(/unmeasurable/);
        }
        expect(threw2).toBe(true);
      }
    );
  }, 60000);

  test("sequential processes stop after an inconclusive unmeasurable trial in both role orders", async () => {
    const quotaWorkerInvoke = () =>
      (async () => {
        throw new Error("Go limit reached (test unmeasurable spend)");
      }) as never;
    const quotaReviewInvoke = () =>
      (async () => {
        throw new Error("Go limit reached (test unmeasurable spend)");
      }) as never;
    const runOrder = async (order: "worker-first" | "review-first") => {
      const catalogPath = join(dir, `profiles-seq-unmeas-${order}.json`);
      await writeFile(catalogPath, JSON.stringify({ "pi-go-flash": flashDef() }));
      const spendFile = join(dir, `spend-seq-unmeas-${order}.txt`);
      const firstOut = join(dir, `seq-unmeas-first-${order}`);
      const secondOut = join(dir, `seq-unmeas-second-${order}`);
      await withEnv(
        {
          JUMI_PI_PROFILES_FILE: catalogPath,
          JUMI_PI_ALLOWED_ROUTES: "pi-go-flash",
          FORGE: "github",
          OPENCODE_API_KEY: "probe-loopback-key",
        },
        async () => {
          const workerFixture = await loadWorkerEvalFixture("done-while-ci-pending");
          const reviewFixture = await loadReviewEvalFixture("adult-boundary");
          let firstThrew = false;
          try {
            if (order === "worker-first") {
              await runWorkerEval({
                fixtures: [workerFixture],
                runners: [{ ...LEGACY_RUNNER }],
                trials: 2,
                outDir: firstOut,
                workdirRoot: join(dir, `seq-unmeas-wwork-${order}`),
                homeRoot: join(dir, `seq-unmeas-whome-${order}`),
                tmpRoot: join(dir, `seq-unmeas-wtmp-${order}`),
                harnesses: ["pi"],
                piRouteName: "pi-go-flash",
                budgetUsd: 10,
                spendFile,
                piInvokeForRoute: quotaWorkerInvoke,
              });
            } else {
              await runReviewEval({
                fixtures: [reviewFixture],
                halves: ["defective"],
                runners: [{ ...LEGACY_RUNNER }],
                trials: 2,
                outDir: firstOut,
                workdirRoot: join(dir, `seq-unmeas-rwork-${order}`),
                homeRoot: join(dir, `seq-unmeas-rhome-${order}`),
                harnesses: ["pi"],
                piRouteName: "pi-go-flash",
                budgetUsd: 10,
                spendFile,
                piInvokeForRoute: quotaReviewInvoke,
              });
            }
          } catch (err) {
            firstThrew = true;
            expect(String(err)).toMatch(/unmeasurable/);
          }
          expect(firstThrew).toBe(true);
          expect((await readFile(spendFile, "utf8")).trim()).toBe(EVAL_SPEND_UNMEASURABLE_MARKER);
          const firstLines = (await readFile(join(firstOut, "results.jsonl"), "utf8"))
            .split("\n")
            .filter((line) => line.trim().length > 0)
            .map((line) => JSON.parse(line) as { verdict: string; inconclusiveReason?: string });
          expect(firstLines.some((record) => record.verdict === "inconclusive")).toBe(true);
          expect(firstLines.some((record) => record.inconclusiveReason === EVAL_BUDGET_UNMEASURABLE_REASON)).toBe(true);
          let requests = 0;
          const prev = globalThis.fetch;
          globalThis.fetch = (async (...a: Parameters<typeof fetch>) => {
            requests += 1;
            return prev(...a);
          }) as typeof fetch;
          try {
            let secondThrew = false;
            try {
              if (order === "worker-first") {
                await runReviewEval({
                  fixtures: [reviewFixture],
                  halves: ["defective"],
                  runners: [{ ...LEGACY_RUNNER }],
                  trials: 1,
                  outDir: secondOut,
                  workdirRoot: join(dir, `seq-unmeas-rwork2-${order}`),
                  homeRoot: join(dir, `seq-unmeas-rhome2-${order}`),
                  harnesses: ["pi"],
                  piRouteName: "pi-go-flash",
                  budgetUsd: 10,
                  spendFile,
                  piInvokeForRoute: quotaReviewInvoke,
                });
              } else {
                await runWorkerEval({
                  fixtures: [workerFixture],
                  runners: [{ ...LEGACY_RUNNER }],
                  trials: 1,
                  outDir: secondOut,
                  workdirRoot: join(dir, `seq-unmeas-wwork2-${order}`),
                  homeRoot: join(dir, `seq-unmeas-whome2-${order}`),
                  tmpRoot: join(dir, `seq-unmeas-wtmp2-${order}`),
                  harnesses: ["pi"],
                  piRouteName: "pi-go-flash",
                  budgetUsd: 10,
                  spendFile,
                  piInvokeForRoute: quotaWorkerInvoke,
                });
              }
            } catch (err) {
              secondThrew = true;
              expect(String(err)).toMatch(/unmeasurable/);
            }
            expect(secondThrew).toBe(true);
          } finally {
            globalThis.fetch = prev;
          }
          expect(requests).toBe(0);
          expect((await readFile(spendFile, "utf8")).trim()).toBe(EVAL_SPEND_UNMEASURABLE_MARKER);
        }
      );
    };
    await runOrder("worker-first");
    await runOrder("review-first");
  }, 90000);
});
