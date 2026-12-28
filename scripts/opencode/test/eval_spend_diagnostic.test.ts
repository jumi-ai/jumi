import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectEvalGoSpend, createEvalGoSpendCapture } from "../src/eval_go_spend.ts";
import { evalPiSpendFromReceiptsOrFallback, evalSpendForRun, readEvalSpendFile } from "../src/eval_harness.ts";
import { evaluateGate, normalizeEvalRecords, reviewRecordsToGate } from "../src/nightly_release.ts";
import { loadReviewEvalFixture, runReviewEval } from "../src/review_eval.ts";
import { loadWorkerEvalFixture, runWorkerEval } from "../src/worker_eval.ts";
import { withEnv } from "./harness/env.ts";

const FLASH_PROFILE = "pi-go-flash";
const FLASH_MODEL = "deepseek-v4.1-flash";
const LEGACY_RUNNER = { name: "fake", type: "opencode", model: "fake/model" } as const;

function flashCatalog(): string {
  return JSON.stringify({
    [FLASH_PROFILE]: {
      provider: "opencode-go",
      model: FLASH_MODEL,
      effort: "max",
      endpoint: "https://opencode.ai/inference/go",
      fundingPool: "go-pool",
      payer: "go-subscription",
      credentialRef: "env:OPENCODE_API_KEY",
      scopes: ["public"],
      sku: "standard",
    },
  });
}

function responsesCompleted(usage: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    type: "response.completed",
    response: { id: "resp_test", status: "completed", output: [], usage },
  })}\n`;
}

function responseWithUsage(usage: Record<string, unknown>, status = 200): Response {
  return new Response(responsesCompleted(usage), {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

function patchClone(response: Response, clone: () => unknown): Response {
  Object.defineProperty(response, "clone", { value: clone });
  return response;
}

describe("spend capture diagnostics", () => {
  test("stage failures report ordered status and result codes without sentinels", async () => {
    const sentinel = "SENTINEL_SECRET_DO_NOT_RECORD";
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("nav/throw")) throw new Error(`boom ${sentinel}`);
      if (url.includes("nav/non2xx")) {
        return new Response(sentinel, { status: 503, headers: { "x-sentinel": sentinel } });
      }
      if (url.includes("nav/clone")) {
        return patchClone(responseWithUsage({ input_tokens: 1, output_tokens: 1 }), () => {
          throw new Error(sentinel);
        });
      }
      if (url.includes("nav/read")) {
        return patchClone(responseWithUsage({ input_tokens: 1, output_tokens: 1 }), () => ({
          text: async () => {
            throw new Error(sentinel);
          },
        }));
      }
      if (url.includes("nav/parse")) {
        return patchClone(responseWithUsage({ input_tokens: 1, output_tokens: 1 }), () => ({
          text: async () => ({ not: sentinel }),
        }));
      }
      return responseWithUsage({ input_tokens: 1, output_tokens: 1 });
    }) as unknown as typeof fetch;
    const capture = createEvalGoSpendCapture(fetchImpl);
    const calls = [
      capture.fetch("https://eval.invalid/nav/throw").catch(() => undefined),
      capture.fetch("https://eval.invalid/nav/non2xx"),
      capture.fetch("https://eval.invalid/nav/clone"),
      capture.fetch("https://eval.invalid/nav/read"),
      capture.fetch("https://eval.invalid/nav/parse"),
    ];
    await Promise.all(calls);
    const { receipts, spendDiagnostic } = await collectEvalGoSpend(capture);
    expect(receipts).toHaveLength(5);
    expect(spendDiagnostic).toEqual({
      capture: "collected",
      requests: [
        { status: null, result: "fetch-threw" },
        { status: 503, result: "non-2xx" },
        { status: 200, result: "clone-failed" },
        { status: 200, result: "read-failed" },
        { status: 200, result: "parse-failed" },
      ],
    });
    expect(JSON.stringify(spendDiagnostic)).not.toContain(sentinel);
  });

  test("parsed outcomes follow settlement rules and carry the skipped-JSON flag", async () => {
    const runBody = async (body: string) => {
      const capture = createEvalGoSpendCapture(
        (async () =>
          new Response(body, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          })) as unknown as typeof fetch
      );
      await capture.fetch("https://eval.invalid/go");
      return await collectEvalGoSpend(capture);
    };
    const parse = async (body: string) => {
      const { receipts, spendDiagnostic } = await runBody(body);
      return {
        request: spendDiagnostic.requests[0],
        spend: evalPiSpendFromReceiptsOrFallback({
          receipts,
          fallbackUsage: null,
          model: FLASH_MODEL,
          sku: "standard",
        }),
      };
    };
    const noUsage = await parse(`data: ${JSON.stringify({ type: "response.created", response: { id: "r" } })}\n`);
    expect(noUsage.request).toEqual({
      status: 200,
      result: "no-recognized-usage",
      ignoredInvalidJson: false,
    });
    expect(noUsage.spend.spendUsd).toBeNull();

    const invalidLine = await parse(
      "data: {broken json\n" + responsesCompleted({ input_tokens: 10, output_tokens: 5, opencode: { allowance: 0.02 } })
    );
    expect(invalidLine.request).toEqual({
      status: 200,
      result: "allowance-valid",
      ignoredInvalidJson: true,
    });
    expect(invalidLine.spend.spendUsd).toBeCloseTo(0.02, 9);
    expect(invalidLine.spend.spendSource).toBe("allowance");

    const tokenOnly = await parse(responsesCompleted({ input_tokens: 10, output_tokens: 5 }));
    expect(tokenOnly.request).toEqual({
      status: 200,
      result: "allowance-absent",
      ignoredInvalidJson: false,
    });
    expect(tokenOnly.spend.spendUsd).toBeNull();
    expect(tokenOnly.spend.spendSource).toBe("unknown");
    expect(tokenOnly.spend.usage).toEqual({ inputTokens: 10, outputTokens: 5 });

    const zero = await parse(responsesCompleted({ input_tokens: 1, output_tokens: 1, opencode: { allowance: 0 } }));
    expect(zero.request).toEqual({ status: 200, result: "allowance-valid", ignoredInvalidJson: false });
    expect(zero.spend.spendUsd).toBe(0);
    expect(zero.spend.spendSource).toBe("allowance");

    const validThenNegative = await parse(
      responsesCompleted({ input_tokens: 2, output_tokens: 1, opencode: { allowance: 0.02 } }) +
        "\n" +
        `data: ${JSON.stringify({
          type: "response.completed",
          response: { usage: { input_tokens: 2, output_tokens: 1, opencode: { allowance: -1 } } },
        })}\n`
    );
    expect(validThenNegative.request).toEqual({
      status: 200,
      result: "allowance-invalid",
      ignoredInvalidJson: false,
    });
    expect(validThenNegative.spend.spendUsd).toBeNull();
    expect(validThenNegative.spend.usage).toEqual({ inputTokens: 2, outputTokens: 1 });

    // A valid usage event split across data lines is still skipped by the
    // current parser: flag true, pricing unchanged (unknown), no fault.
    const split = await parse(
      'data: {"type":"response.completed","response":{"usage":{\n' +
        'data: "input_tokens":2,"output_tokens":1,"opencode":{"allowance":0.02}}}}\n'
    );
    expect(split.request).toEqual({
      status: 200,
      result: "no-recognized-usage",
      ignoredInvalidJson: true,
    });
    expect(split.spend.spendUsd).toBeNull();
    expect(split.spend.usage).toBeNull();
  });

  test("dispatch order wins over reversed completion order", async () => {
    let resolveFirst!: (response: Response) => void;
    let resolveSecond!: (response: Response) => void;
    let calls = 0;
    const capture = createEvalGoSpendCapture((async () => {
      calls += 1;
      return await new Promise<Response>((resolve) => {
        if (calls === 1) resolveFirst = resolve;
        else resolveSecond = resolve;
      });
    }) as unknown as typeof fetch);
    const first = capture.fetch("https://eval.invalid/first");
    const second = capture.fetch("https://eval.invalid/second");
    // Second dispatch completes first.
    resolveSecond(responseWithUsage({ input_tokens: 1, output_tokens: 1, opencode: { allowance: 0.01 } }));
    await second;
    resolveFirst(new Response("unavailable", { status: 503 }));
    await first;
    const { spendDiagnostic } = await collectEvalGoSpend(capture);
    expect(spendDiagnostic).toEqual({
      capture: "collected",
      requests: [
        { status: 503, result: "non-2xx" },
        { status: 200, result: "allowance-valid", ignoredInvalidJson: false },
      ],
    });
  });

  test("empty and failed collection carry empty request lists", async () => {
    const empty = await collectEvalGoSpend(
      createEvalGoSpendCapture((async () => new Response("")) as unknown as typeof fetch)
    );
    expect(empty.spendDiagnostic).toEqual({ capture: "empty", requests: [] });
    expect(empty.receipts).toEqual([]);

    const failed = await collectEvalGoSpend({
      receipts: async () => {
        throw new Error("collection rejected");
      },
      requests: () => [{ status: 200, result: "allowance-valid" }],
    });
    expect(failed.spendDiagnostic).toEqual({ capture: "failed", requests: [] });
    expect(failed.receipts).toEqual([]);
  });

  test("unmeasurable marker and spend describe incomplete spend evidence", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-spend-marker-"));
    try {
      const file = join(dir, "spend.txt");
      await writeFile(file, "budget-unmeasurable\n", "utf8");
      await expect(readEvalSpendFile(file)).rejects.toThrow(/incomplete spend evidence/);
      await expect(readEvalSpendFile(file)).rejects.not.toThrow(/neither an allowance/);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    expect(evalSpendForRun({ usage: { inputTokens: 10 } })).toEqual({ spendUsd: null, spendSource: "unknown" });
  });
});

describe("Pi eval unknown-spend diagnostic rows", () => {
  const FINDING = {
    path: "eligibility.js",
    line: 2,
    severity: "bug",
    title: "Off-by-one: isAdult(18) is false",
    body: "isAdult(18) returns false, want true: an 18-year-old counts as an adult.",
  } as const;

  const turnUsage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, opencode: { allowance: 0.01 } };

  function completionsToolTurn(
    callId: string,
    name: string,
    args: Record<string, unknown>,
    usage: Record<string, unknown> = turnUsage
  ): string {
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
      usage,
    };
    return `data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`;
  }

  function completionsTextTurn(text: string, usage: Record<string, unknown>): string {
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
      usage,
    };
    return `data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`;
  }

  function installInterceptor(next: (callIndex: number, url: string) => Response | Promise<Response>): {
    calls: number;
    restore: () => void;
  } {
    const previous = globalThis.fetch;
    const state = { calls: 0 };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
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
      if (host !== "opencode.ai") return previous(input as string, init);
      state.calls += 1;
      return await next(state.calls, url);
    }) as typeof fetch;
    return {
      get calls() {
        return state.calls;
      },
      restore: () => {
        globalThis.fetch = previous;
      },
    };
  }

  test("retryable 503 yields four ordered entries, retained tokens, unmeasurable stop and skipped slots", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-diag-review-"));
    try {
      const catalogPath = join(dir, "profiles.json");
      await writeFile(catalogPath, flashCatalog(), "utf8");
      await withEnv(
        {
          JUMI_PI_PROFILES_FILE: catalogPath,
          JUMI_PI_ALLOWED_ROUTES: FLASH_PROFILE,
          FORGE: "github",
          OPENCODE_API_KEY: "offline-test-key",
          OPENCODE_TIMEOUT_MS: undefined,
        },
        async () => {
          const fixture = await loadReviewEvalFixture("adult-boundary");
          const spendFile = join(dir, "spend.txt");
          const outDir = join(dir, "review");
          const interceptor = installInterceptor((call) => {
            if (call === 1) {
              return new Response("retry me", {
                status: 503,
                headers: { "retry-after-ms": "0", "x-sentinel": "SENTINEL_HEADER" },
              });
            }
            if (call === 2) {
              return new Response(completionsToolTurn("c1", "jumi_add_finding", FINDING), {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              });
            }
            if (call === 3) {
              return new Response(
                completionsToolTurn("c2", "jumi_set_verdict", { state: "failure", reason: "blocking" }),
                {
                  status: 200,
                  headers: { "content-type": "text/event-stream" },
                }
              );
            }
            return new Response(completionsTextTurn("done", turnUsage), {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          });
          try {
            await expect(
              runReviewEval({
                fixtures: [fixture],
                halves: ["defective"],
                runners: [{ ...LEGACY_RUNNER }],
                trials: 3,
                outDir,
                workdirRoot: join(dir, "work"),
                homeRoot: join(dir, "home"),
                harnesses: ["pi"],
                piRouteName: FLASH_PROFILE,
                piTimeoutMs: 60_000,
                budgetUsd: 1,
                spendFile,
              })
            ).rejects.toThrow(/incomplete spend evidence/);
          } finally {
            interceptor.restore();
          }
          const rows = (await readFile(join(outDir, "results.jsonl"), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>);
          expect(interceptor.calls).toBe(4);
          expect(rows).toHaveLength(3);
          expect(rows[0]?.verdict).toBe("pass");
          expect(rows[0]?.spendUsd).toBeNull();
          expect(rows[0]?.usage).toEqual({ inputTokens: 30, outputTokens: 15 });
          expect(rows[0]?.spendDiagnostic).toEqual({
            capture: "collected",
            requests: [
              { status: 503, result: "non-2xx" },
              { status: 200, result: "allowance-valid", ignoredInvalidJson: false },
              { status: 200, result: "allowance-valid", ignoredInvalidJson: false },
              { status: 200, result: "allowance-valid", ignoredInvalidJson: false },
            ],
          });
          expect(JSON.stringify(rows[0]?.spendDiagnostic)).not.toContain("SENTINEL");
          expect(rows[1]?.inconclusiveReason).toBe("budget-unmeasurable");
          expect(rows[1]?.spendDiagnostic).toBeUndefined();
          expect(rows[2]?.inconclusiveReason).toBe("budget-unmeasurable");
          expect(rows[2]?.spendDiagnostic).toBeUndefined();
          expect((await readFile(spendFile, "utf8")).trim()).toBe("budget-unmeasurable");
          const runFiles = (await readdir(outDir)).filter(
            (name) => name.startsWith("results-") && name !== "results.jsonl"
          );
          expect(runFiles).toHaveLength(1);
          const runRows = (await readFile(join(outDir, runFiles[0]!), "utf8")).trim().split("\n");
          expect(runRows).toHaveLength(3);
          expect(JSON.parse(runRows[0]!).spendDiagnostic).toEqual(rows[0]?.spendDiagnostic);
          const gateRows = reviewRecordsToGate(rows as never);
          expect(JSON.stringify(gateRows)).not.toContain("spendDiagnostic");
          const gate = evaluateGate(normalizeEvalRecords([], rows as never), [], {
            workerExit: 0,
            reviewExit: 1,
          });
          expect(gate.outcome).toBe("inconclusive");
          expect(gate.reasonCategory).toBe("eval-execution");
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 30000);

  test("worker token-only text turn records allowance-absent and stops before review inference", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-diag-worker-"));
    try {
      const catalogPath = join(dir, "profiles.json");
      await writeFile(catalogPath, flashCatalog(), "utf8");
      await withEnv(
        {
          JUMI_PI_PROFILES_FILE: catalogPath,
          JUMI_PI_ALLOWED_ROUTES: FLASH_PROFILE,
          FORGE: "github",
          OPENCODE_API_KEY: "offline-test-key",
          OPENCODE_TIMEOUT_MS: undefined,
        },
        async () => {
          const fixture = await loadWorkerEvalFixture("done-while-ci-pending");
          const outDir = join(dir, "worker");
          const spendFile = join(dir, "spend.txt");
          const interceptor = installInterceptor(
            () =>
              new Response(completionsTextTurn("done", { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 }), {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              })
          );
          try {
            await expect(
              runWorkerEval({
                fixtures: [fixture],
                runners: [{ ...LEGACY_RUNNER }],
                trials: 2,
                outDir,
                workdirRoot: join(dir, "work"),
                homeRoot: join(dir, "home"),
                tmpRoot: join(dir, "tmp"),
                harnesses: ["pi"],
                piRouteName: FLASH_PROFILE,
                piTimeoutMs: 60_000,
                budgetUsd: 1,
                spendFile,
              })
            ).rejects.toThrow(/incomplete spend evidence/);
          } finally {
            interceptor.restore();
          }
          expect(interceptor.calls).toBe(1);
          const rows = (await readFile(join(outDir, "results.jsonl"), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>);
          expect(rows).toHaveLength(2);
          expect(rows[0]?.verdict).toBe("inconclusive");
          expect(rows[0]?.usage).toEqual({ inputTokens: 7, outputTokens: 3 });
          expect(rows[0]?.spendDiagnostic).toEqual({
            capture: "collected",
            requests: [{ status: 200, result: "allowance-absent", ignoredInvalidJson: false }],
          });
          expect(rows[1]?.inconclusiveReason).toBe("budget-unmeasurable");
          expect(rows[1]?.spendDiagnostic).toBeUndefined();
          expect((await readFile(spendFile, "utf8")).trim()).toBe("budget-unmeasurable");
          // The review command refuses the shared stop before inference and writes no rows.
          await expect(
            runReviewEval({
              fixtures: [await loadReviewEvalFixture("adult-boundary")],
              halves: ["defective"],
              runners: [{ ...LEGACY_RUNNER }],
              trials: 1,
              outDir: join(dir, "review"),
              workdirRoot: join(dir, "rwork"),
              homeRoot: join(dir, "rhome"),
              harnesses: ["pi"],
              piRouteName: FLASH_PROFILE,
              piTimeoutMs: 60_000,
              budgetUsd: 1,
              spendFile,
            })
          ).rejects.toThrow(/incomplete spend evidence/);
          await expect(readFile(join(dir, "review", "results.jsonl"), "utf8")).rejects.toThrow();
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 30000);

  test("read-failed first body leaves Pi completing normally and records read-failed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-diag-readfail-"));
    try {
      const catalogPath = join(dir, "profiles.json");
      await writeFile(catalogPath, flashCatalog(), "utf8");
      await withEnv(
        {
          JUMI_PI_PROFILES_FILE: catalogPath,
          JUMI_PI_ALLOWED_ROUTES: FLASH_PROFILE,
          FORGE: "github",
          OPENCODE_API_KEY: "offline-test-key",
          OPENCODE_TIMEOUT_MS: undefined,
        },
        async () => {
          const fixture = await loadReviewEvalFixture("adult-boundary");
          const spendFile = join(dir, "spend.txt");
          const outDir = join(dir, "review");
          const interceptor = installInterceptor((call) => {
            if (call === 1) {
              const response = new Response(completionsToolTurn("c1", "jumi_add_finding", FINDING), {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              });
              return patchClone(response, () => ({
                text: async () => {
                  throw new Error("SENTINEL_READ_FAILURE");
                },
              }));
            }
            if (call === 2) {
              return new Response(
                completionsToolTurn("c2", "jumi_set_verdict", { state: "failure", reason: "blocking" }),
                { status: 200, headers: { "content-type": "text/event-stream" } }
              );
            }
            return new Response(completionsTextTurn("done", turnUsage), {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          });
          try {
            await expect(
              runReviewEval({
                fixtures: [fixture],
                halves: ["defective"],
                runners: [{ ...LEGACY_RUNNER }],
                trials: 1,
                outDir,
                workdirRoot: join(dir, "work"),
                homeRoot: join(dir, "home"),
                harnesses: ["pi"],
                piRouteName: FLASH_PROFILE,
                piTimeoutMs: 60_000,
                budgetUsd: 1,
                spendFile,
              })
            ).rejects.toThrow(/incomplete spend evidence/);
          } finally {
            interceptor.restore();
          }
          expect(interceptor.calls).toBe(3);
          const row = JSON.parse((await readFile(join(outDir, "results.jsonl"), "utf8")).trim()) as Record<
            string,
            unknown
          >;
          expect(row.verdict).toBe("pass");
          expect(row.spendUsd).toBeNull();
          expect(row.spendDiagnostic).toEqual({
            capture: "collected",
            requests: [
              { status: 200, result: "read-failed" },
              { status: 200, result: "allowance-valid", ignoredInvalidJson: false },
              { status: 200, result: "allowance-valid", ignoredInvalidJson: false },
            ],
          });
          expect(JSON.stringify(row.spendDiagnostic)).not.toContain("SENTINEL");
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 30000);

  test("thrown first fetch records fetch-threw and the same unmeasurable stop", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-diag-throw-"));
    try {
      const catalogPath = join(dir, "profiles.json");
      await writeFile(catalogPath, flashCatalog(), "utf8");
      await withEnv(
        {
          JUMI_PI_PROFILES_FILE: catalogPath,
          JUMI_PI_ALLOWED_ROUTES: FLASH_PROFILE,
          FORGE: "github",
          OPENCODE_API_KEY: "offline-test-key",
          OPENCODE_TIMEOUT_MS: undefined,
        },
        async () => {
          const fixture = await loadReviewEvalFixture("adult-boundary");
          const spendFile = join(dir, "spend.txt");
          const outDir = join(dir, "review");
          const interceptor = installInterceptor((call) => {
            if (call === 1) throw new Error("SENTINEL_THROWN_ERROR");
            if (call === 2) {
              return new Response(completionsToolTurn("c1", "jumi_add_finding", FINDING), {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              });
            }
            if (call === 3) {
              return new Response(
                completionsToolTurn("c2", "jumi_set_verdict", { state: "failure", reason: "blocking" }),
                { status: 200, headers: { "content-type": "text/event-stream" } }
              );
            }
            return new Response(completionsTextTurn("done", turnUsage), {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          });
          try {
            await expect(
              runReviewEval({
                fixtures: [fixture],
                halves: ["defective"],
                runners: [{ ...LEGACY_RUNNER }],
                trials: 1,
                outDir,
                workdirRoot: join(dir, "work"),
                homeRoot: join(dir, "home"),
                harnesses: ["pi"],
                piRouteName: FLASH_PROFILE,
                piTimeoutMs: 60_000,
                budgetUsd: 1,
                spendFile,
              })
            ).rejects.toThrow(/incomplete spend evidence/);
          } finally {
            interceptor.restore();
          }
          const row = JSON.parse((await readFile(join(outDir, "results.jsonl"), "utf8")).trim()) as Record<
            string,
            unknown
          >;
          expect(interceptor.calls).toBe(4);
          expect(row.verdict).toBe("pass");
          expect(row.spendDiagnostic).toEqual({
            capture: "collected",
            requests: [
              { status: null, result: "fetch-threw" },
              { status: 200, result: "allowance-valid", ignoredInvalidJson: false },
              { status: 200, result: "allowance-valid", ignoredInvalidJson: false },
              { status: 200, result: "allowance-valid", ignoredInvalidJson: false },
            ],
          });
          expect((row.spendDiagnostic as { requests: unknown[] }).requests[0]).toEqual({
            status: null,
            result: "fetch-threw",
          });
          expect(JSON.stringify(row.spendDiagnostic)).not.toContain("SENTINEL");
          expect((await readFile(spendFile, "utf8")).trim()).toBe("budget-unmeasurable");
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 30000);

  test("priced reviews sum allowance including zero, omit diagnostics and skip at the cap without calls", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-diag-priced-"));
    try {
      const catalogPath = join(dir, "profiles.json");
      await writeFile(catalogPath, flashCatalog(), "utf8");
      await withEnv(
        {
          JUMI_PI_PROFILES_FILE: catalogPath,
          JUMI_PI_ALLOWED_ROUTES: FLASH_PROFILE,
          FORGE: "github",
          OPENCODE_API_KEY: "offline-test-key",
          OPENCODE_TIMEOUT_MS: undefined,
        },
        async () => {
          const fixture = await loadReviewEvalFixture("adult-boundary");
          const spendFile = join(dir, "spend.txt");
          const usage = (allowance: number) => ({
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
            opencode: { allowance },
          });
          const interceptor = installInterceptor((call) => {
            const step = ((call - 1) % 3) + 1;
            if (step === 1) {
              return new Response(completionsToolTurn("c1", "jumi_add_finding", FINDING, usage(0.01)), {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              });
            }
            if (step === 2) {
              return new Response(
                completionsToolTurn("c2", "jumi_set_verdict", { state: "failure", reason: "blocking" }, usage(0.01)),
                { status: 200, headers: { "content-type": "text/event-stream" } }
              );
            }
            return new Response(completionsTextTurn("done", usage(0)), {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          });
          try {
            const records = await runReviewEval({
              fixtures: [fixture],
              halves: ["defective"],
              runners: [{ ...LEGACY_RUNNER }],
              trials: 3,
              outDir: join(dir, "review"),
              workdirRoot: join(dir, "work"),
              homeRoot: join(dir, "home"),
              harnesses: ["pi"],
              piRouteName: FLASH_PROFILE,
              piTimeoutMs: 60_000,
              budgetUsd: 1,
              spendFile,
            });
            expect(interceptor.calls).toBe(9);
            expect(records).toHaveLength(3);
            for (const record of records) {
              expect(record.verdict).toBe("pass");
              expect(record.spendUsd).toBeCloseTo(0.02, 9);
              expect(record.spendSource).toBe("allowance");
              expect(record.spendDiagnostic).toBeUndefined();
            }
            expect(Number((await readFile(spendFile, "utf8")).trim())).toBeCloseTo(0.06, 9);
          } finally {
            interceptor.restore();
          }
          // Starting at the cap records only budget-exhausted skips with no calls or diagnostics.
          await writeFile(spendFile, "1\n", "utf8");
          let skippedCalls = 0;
          const skippedInterceptor = installInterceptor(() => {
            skippedCalls += 1;
            return new Response("unexpected", { status: 200 });
          });
          try {
            const skipped = await runReviewEval({
              fixtures: [fixture],
              halves: ["defective"],
              runners: [{ ...LEGACY_RUNNER }],
              trials: 3,
              outDir: join(dir, "review-skipped"),
              workdirRoot: join(dir, "work-skipped"),
              homeRoot: join(dir, "home-skipped"),
              harnesses: ["pi"],
              piRouteName: FLASH_PROFILE,
              piTimeoutMs: 60_000,
              budgetUsd: 1,
              spendFile,
            });
            expect(skipped).toHaveLength(3);
            expect(skippedCalls).toBe(0);
            for (const record of skipped) {
              expect(record.verdict).toBe("inconclusive");
              expect(record.inconclusiveReason).toBe("budget-exhausted");
              expect(record.spendUsd).toBe(0);
              expect(record.spendDiagnostic).toBeUndefined();
            }
            expect(Number((await readFile(spendFile, "utf8")).trim())).toBe(1);
          } finally {
            skippedInterceptor.restore();
          }
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 30000);
});
