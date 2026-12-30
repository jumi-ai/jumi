import { afterEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MAX_API_KEY_USD_PER_MONTH_ENV } from "../../src/api_key_spend.ts";
import { runClaude } from "../../src/claude.ts";
import type { EngineResult } from "../../src/engine.ts";
import { withEngineChain } from "../../src/fallback.ts";
import { bindActiveModelRunLease, parseLimitWaitMarker, runWithModelRunRecorder } from "../../src/model_run_limit.ts";
import { prepareQuotaRuntime } from "../../src/quota_ledger.ts";
import type { ReviewJobStore } from "../../src/review_jobs.ts";
import type { NamedRunner } from "../../src/runners.ts";
import type { QuotaAccount, QuotaReading } from "../../src/subscription_quota.ts";
import { resetTokenMetricsForTests } from "../../src/token_metrics.ts";
import { processWorkerTick } from "../../src/worker.ts";
import { makeIssueApi } from "../fakes/forge.ts";
import { makeIssueJob, makeWorkerConfig } from "../fixtures.ts";
import { withFakeClaude } from "./bins.ts";
import { withEnv } from "./env.ts";
import { withWorkspace } from "./temp.ts";

const T0 = Date.UTC(2026, 1, 15, 12, 0, 0);
const NEXT_MONTH = Date.UTC(2026, 2, 1, 0, 0, 0);
const SUB_RESET = Date.UTC(2026, 1, 20, 12, 0, 0);
const CAP = 100;

const claudeApi: NamedRunner = {
  name: "claude-api",
  type: "claude",
  model: "claude-opus-5-6",
  effort: "high",
  auth: "api-key",
  authEnv: "MY_KEY",
};
const claudeSub: NamedRunner = { name: "claude-sub", type: "claude", model: "claude-opus-5-6", effort: "high" };
const codexSub: NamedRunner = { name: "codex-sub", type: "codex", model: "gpt-6-sol", effort: "high" };

// Complete usage records printed by Claude Code 2.1.358 for a zero-cost
// credit refusal: the refused assistant has `output_tokens_details: null`,
// the final result has `{ thinking_tokens: 0 }`.
function completeAssistantUsage(): Record<string, unknown> {
  return {
    output_tokens_details: null,
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    service_tier: null,
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
    inference_geo: null,
    iterations: null,
    speed: null,
    fallback_credit: null,
  };
}

function completeResultUsage(): Record<string, unknown> {
  return {
    output_tokens_details: { thinking_tokens: 0 },
    input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 0,
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    service_tier: "standard",
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
    inference_geo: "",
    iterations: [],
    speed: "standard",
    fallback_credit: null,
  };
}

interface ApiKeyRowSnapshot {
  costUsd: number | null;
  costReported: boolean;
  sessionId: string | null;
}

export interface ApiKeyCreditRefusalHooks {
  listApiKeyRows?: (store: ReviewJobStore) => Promise<ApiKeyRowSnapshot[]>;
}

function omitKey(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...record };
  delete copy[key];
  return copy;
}

function billingAssistant(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "assistant",
    error: "billing_error",
    is_api_error_message: true,
    api_error_status: 400,
    message: { model: "<synthetic>", usage: completeAssistantUsage() },
    ...patch,
  };
}

function zeroResult(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "result",
    subtype: "success",
    is_error: true,
    terminal_reason: "api_error",
    api_error_status: 400,
    result: "Credit balance is too low",
    total_cost_usd: 0,
    usage: completeResultUsage(),
    modelUsage: {},
    model_usage_since_last_result: {},
    ...patch,
  };
}

function assistantWithTokens(
  tokens: Record<string, number> = { input_tokens: 1000, output_tokens: 20 }
): Record<string, unknown> {
  return {
    type: "assistant",
    message: {
      id: "msg-work",
      model: "claude-opus-5-6",
      usage: {
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        ...tokens,
      },
    },
  };
}

function successResult(totalCostUsd: number): Record<string, unknown> {
  return {
    type: "result",
    subtype: "success",
    result: "done",
    total_cost_usd: totalCostUsd,
    modelUsage: {},
  };
}

function paidRefusalEvents(): Array<Record<string, unknown>> {
  const opusUsage = {
    input_tokens: 1000,
    output_tokens: 20,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  return [
    assistantWithTokens({ input_tokens: 1000, output_tokens: 20 }),
    billingAssistant(),
    zeroResult({
      total_cost_usd: 0.0044,
      usage: opusUsage,
      modelUsage: {
        "claude-opus-5-6": {
          canonicalModel: "claude-opus-5-6",
          inputTokens: 1000,
          outputTokens: 20,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          thinkingTokens: 0,
        },
      },
    }),
  ];
}

function quoteShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

interface ClaudeScriptOptions {
  sessionId?: string;
  uniqueSession?: boolean;
  stderr?: string;
  exitCode?: number;
  signalSelf?: boolean;
  tail?: string;
  hold?: { printed: string; release: string };
}

function claudeScript(events: Array<string | Record<string, unknown>>, opts: ClaudeScriptOptions = {}): string {
  const lines = ["#!/bin/sh"];
  if (opts.uniqueSession) {
    lines.push(`printf '{"type":"system","subtype":"init","session_id":"sess-%s"}\\n' "$$"`);
  } else if (opts.sessionId) {
    lines.push(
      `printf '%s\\n' ${quoteShell(JSON.stringify({ type: "system", subtype: "init", session_id: opts.sessionId }))}`
    );
  }
  if (opts.stderr) lines.push(`printf '%s\\n' ${quoteShell(opts.stderr)} >&2`);
  for (const event of events) {
    lines.push(`printf '%s\\n' ${quoteShell(typeof event === "string" ? event : JSON.stringify(event))}`);
  }
  if (opts.tail) lines.push(opts.tail);
  if (opts.hold) {
    lines.push(`: > "$PWD/${opts.hold.printed}"`);
    lines.push(`while [ ! -f "$PWD/${opts.hold.release}" ]; do sleep 0.01; done`);
  }
  if (opts.signalSelf) lines.push("kill -TERM $$");
  else lines.push(`exit ${opts.exitCode ?? 1}`);
  return `${lines.join("\n")}\n`;
}

async function waitForPath(path: string): Promise<void> {
  for (let attempt = 0; attempt < 2_000; attempt++) {
    if (await Bun.file(path).exists()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${path}`);
}

function workerApi() {
  return makeIssueApi({
    getRepo: async () => ({
      id: 10,
      name: "demo",
      full_name: "kirmanak/demo",
      html_url: "https://gitea.kirmanak.stream/kirmanak/demo",
      clone_url: "https://gitea.kirmanak.stream/kirmanak/demo.git",
      default_branch: "main",
      owner: { login: "kirmanak" },
      private: true,
    }),
    getRepoFile: async () => ({ found: false as const }),
  });
}

function weeklyReading(account: QuotaAccount, percent: number, resetAtMs: number, observedAtMs: number): QuotaReading {
  return { account, window: "weekly", percent, resetAtMs, observedAtMs };
}

let runCounter = 0;
let tickCounter = 0;

interface RunClaudeOptions {
  cap: number | null;
  nowMs?: number;
  continueSession?: boolean;
  abortSignal?: AbortSignal;
  timeoutMs?: number;
  throwAfter?: boolean;
}

async function runApiKey(store: ReviewJobStore, workdir: string, opts: RunClaudeOptions): Promise<EngineResult> {
  const at = opts.nowMs ?? T0;
  const runtime = await prepareQuotaRuntime({
    store,
    config: opts.cap != null ? { maxApiKeyUsdPerMonth: opts.cap } : {},
    now: () => at,
    log: () => {},
  });
  runCounter++;
  return runWithModelRunRecorder({ usdCap: opts.cap, now: () => at }, async () => {
    bindActiveModelRunLease({ jobId: null, jobKey: `api-key-credit-${runCounter}`, kind: "implement", store });
    const chain = withEngineChain(
      async (engineOpts) => {
        const result = await runClaude({ ...engineOpts, prompt: "prompt" });
        if (opts.throwAfter) throw new Error("after child");
        return result;
      },
      { chain: [claudeApi], selection: "ordered", quotaRuntime: runtime }
    );
    return chain({
      model: claudeApi.model,
      type: "claude",
      workdir,
      home: "/data",
      sanitizeEnv: true,
      ...(opts.continueSession ? { continueSession: true } : {}),
      ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });
  });
}

async function keyOnlyTick(
  store: ReviewJobStore,
  home: string,
  nowMs: number,
  chain: NamedRunner[],
  calls: string[],
  cap: number,
  maxQuotaPercentWeekly?: number
): Promise<void> {
  tickCounter++;
  await processWorkerTick(
    store,
    makeWorkerConfig({
      home,
      maxApiKeyUsdPerMonth: cap,
      ...(maxQuotaPercentWeekly !== undefined ? { maxQuotaPercentWeekly } : {}),
    } as Parameters<typeof makeWorkerConfig>[0]),
    workerApi(),
    `worker-zero-${tickCounter}`,
    {
      now: () => nowMs,
      implement: async (opts) => {
        const engine = withEngineChain(
          async (runOpts) => {
            calls.push(runOpts.runnerName ?? "");
            return { status: "ok" as const, exitCode: 0 };
          },
          {
            chain,
            selection: "ordered",
            ...(opts.runnerCooldowns ? { runnerCooldowns: opts.runnerCooldowns } : {}),
            ...(opts.quotaRuntime ? { quotaRuntime: opts.quotaRuntime } : {}),
          }
        );
        await engine({ model: chain[0]?.model ?? "claude-opus-5", type: chain[0]?.type ?? "claude", workdir: home });
        return { status: "skipped" as const, reason: "done" };
      },
    },
    () => {}
  );
}

async function seedTenDollarReports(store: ReviewJobStore, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const admitted = await store.admitModelRun({
      jobId: null,
      jobKey: `seed-report-${i}`,
      kind: "implement",
      limit: null,
      apiKey: true,
      usdCap: CAP,
      now: new Date(T0 + i * 1_000),
    });
    expect(admitted.admitted).toBe(true);
    await store.recordModelRunCost({
      runId: admitted.runId ?? 0,
      totalCostUsd: 10,
      sessionId: `seed-session-${i}`,
      now: new Date(T0 + i * 1_000 + 100),
    });
  }
}

export function describeApiKeyCreditRefusalScenarios(
  name: string,
  makeStore: () => Promise<ReviewJobStore>,
  hooks: ApiKeyCreditRefusalHooks = {}
): void {
  describe(name, () => {
    // runClaude records process-wide token metrics; clear them after every
    // scenario (Bun runs afterEach even when the test fails) so no counters
    // leak into whichever test file runs next in this shared process.
    afterEach(() => {
      resetTokenMetricsForTests();
    });

    test("ten qualifying refusals leave $0 and ten counted starts; a same-month $2.50 run leaves $2.50", async () => {
      const store = await makeStore();
      const refuseScript = claudeScript([billingAssistant(), zeroResult()], { uniqueSession: true });
      const successScript = claudeScript([successResult(2.5)], { uniqueSession: true, exitCode: 0 });
      await withEnv({ MY_KEY: "api-key-value", [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined }, async () => {
        await withFakeClaude(refuseScript, async (workdir) => {
          for (let i = 0; i < 10; i++) {
            const result = await runApiKey(store, workdir, { cap: CAP });
            expect(result.status).toBe("stuck");
            expect(result.quota).toBe("hard");
            expect(result.zeroCostCreditRefusal).toBe(true);
            expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(0);
          }
        });
        expect(await store.countModelRunsInWindow(new Date(T0))).toBe(10);
        await withFakeClaude(successScript, async (workdir) => {
          const result = await runApiKey(store, workdir, { cap: CAP });
          expect(result.status).toBe("ok");
        });
      });
      expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(2.5);
    });

    test("a clean example without model_usage_since_last_result and repeated clean assistants still release the estimate", async () => {
      await withEnv({ MY_KEY: "api-key-value", [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined }, async () => {
        const omittedStore = await makeStore();
        const omitted = omitKey(zeroResult(), "model_usage_since_last_result");
        await withFakeClaude(claudeScript([billingAssistant(), omitted], { uniqueSession: true }), async (workdir) => {
          const result = await runApiKey(omittedStore, workdir, { cap: CAP });
          expect(result.zeroCostCreditRefusal).toBe(true);
        });
        expect((await omittedStore.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(0);

        const repeatedStore = await makeStore();
        await withFakeClaude(
          claudeScript([billingAssistant(), billingAssistant(), zeroResult()], { uniqueSession: true }),
          async (workdir) => {
            const result = await runApiKey(repeatedStore, workdir, { cap: CAP });
            expect(result.zeroCostCreditRefusal).toBe(true);
          }
        );
        expect((await repeatedStore.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(0);
      });
    });

    test("the exception applies even when MAX_API_KEY_USD_PER_MONTH is unset", async () => {
      const store = await makeStore();
      await withEnv({ MY_KEY: "api-key-value", [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined }, async () => {
        await withFakeClaude(
          claudeScript([billingAssistant(), zeroResult()], { uniqueSession: true }),
          async (workdir) => {
            const result = await runApiKey(store, workdir, { cap: null });
            expect(result.zeroCostCreditRefusal).toBe(true);
          }
        );
        expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(0);
        await withFakeClaude(claudeScript(paidRefusalEvents(), { uniqueSession: true }), async (workdir) => {
          await runApiKey(store, workdir, { cap: null });
        });
      });
      expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(0.0044);
    });

    test("a paid refusal charges $0.0044, and changing only its total to zero keeps the estimate", async () => {
      await withEnv({ MY_KEY: "api-key-value", [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined }, async () => {
        const paidStore = await makeStore();
        await withFakeClaude(claudeScript(paidRefusalEvents(), { uniqueSession: true }), async (workdir) => {
          const result = await runApiKey(paidStore, workdir, { cap: CAP });
          expect(result.zeroCostCreditRefusal).toBeUndefined();
        });
        expect((await paidStore.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(0.0044);
        const paidRows = hooks.listApiKeyRows ? await hooks.listApiKeyRows(paidStore) : [];
        if (paidRows.length > 0) {
          expect(paidRows[0]?.costUsd).toBe(0.0044);
          expect(paidRows[0]?.costReported).toBe(true);
        }

        const zeroedStore = await makeStore();
        const zeroedEvents = paidRefusalEvents();
        zeroedEvents[2] = { ...zeroedEvents[2], total_cost_usd: 0 };
        await withFakeClaude(claudeScript(zeroedEvents, { uniqueSession: true }), async (workdir) => {
          const result = await runApiKey(zeroedStore, workdir, { cap: CAP });
          expect(result.zeroCostCreditRefusal).toBeUndefined();
        });
        expect((await zeroedStore.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(10);
      });
    });

    test("work evidence keeps the estimate", async () => {
      const sideModel = {
        "claude-haiku-4-5-20251001": {
          canonicalModel: "claude-haiku-4-5-20251001",
          inputTokens: 0,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          thinkingTokens: 0,
        },
      };
      const variants: Array<{ name: string; events: Array<string | Record<string, unknown>> }> = [
        { name: "earlier tokens", events: [assistantWithTokens(), billingAssistant(), zeroResult()] },
        {
          name: "repeated assistant tokens",
          events: [
            billingAssistant(),
            billingAssistant({
              message: { model: "<synthetic>", usage: { ...completeAssistantUsage(), input_tokens: 1 } },
            }),
            zeroResult(),
          ],
        },
        {
          name: "cache read",
          events: [
            billingAssistant({
              message: { model: "<synthetic>", usage: { ...completeAssistantUsage(), cache_read_input_tokens: 1 } },
            }),
            zeroResult(),
          ],
        },
        {
          name: "cache write",
          events: [
            billingAssistant(),
            zeroResult({ usage: { ...completeResultUsage(), cache_creation_input_tokens: 1 } }),
          ],
        },
        {
          name: "thinking",
          events: [billingAssistant(), zeroResult({ usage: { ...completeResultUsage(), thinking_tokens: 1 } })],
        },
        { name: "side model alone", events: [billingAssistant(), zeroResult({ modelUsage: sideModel })] },
        {
          name: "model_usage_since_last_result",
          events: [billingAssistant(), zeroResult({ model_usage_since_last_result: sideModel })],
        },
      ];
      await withEnv({ MY_KEY: "api-key-value", [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined }, async () => {
        for (const variant of variants) {
          const store = await makeStore();
          await withFakeClaude(claudeScript(variant.events, { uniqueSession: true }), async (workdir) => {
            const result = await runApiKey(store, workdir, { cap: CAP });
            expect(result.zeroCostCreditRefusal).toBeUndefined();
          });
          expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(10);
        }
      });
    });

    test("complete usage mutations keep the estimate in either event", async () => {
      const required = [
        "input_tokens",
        "output_tokens",
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
      ] as const;
      const variants: Array<{ name: string; events: Array<Record<string, unknown>> }> = [];
      for (const field of required) {
        variants.push({
          name: `assistant ${field} null`,
          events: [
            billingAssistant({
              message: { model: "<synthetic>", usage: { ...completeAssistantUsage(), [field]: null } },
            }),
            zeroResult(),
          ],
        });
        variants.push({
          name: `result ${field} null`,
          events: [billingAssistant(), zeroResult({ usage: { ...completeResultUsage(), [field]: null } })],
        });
      }
      for (const thinkingTokens of [1, null]) {
        variants.push({
          name: `assistant thinking_tokens ${thinkingTokens}`,
          events: [
            billingAssistant({
              message: {
                model: "<synthetic>",
                usage: { ...completeAssistantUsage(), output_tokens_details: { thinking_tokens: thinkingTokens } },
              },
            }),
            zeroResult(),
          ],
        });
        variants.push({
          name: `result thinking_tokens ${thinkingTokens}`,
          events: [
            billingAssistant(),
            zeroResult({
              usage: { ...completeResultUsage(), output_tokens_details: { thinking_tokens: thinkingTokens } },
            }),
          ],
        });
      }
      await withEnv({ MY_KEY: "api-key-value", [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined }, async () => {
        for (const variant of variants) {
          const store = await makeStore();
          await withFakeClaude(claudeScript(variant.events, { uniqueSession: true }), async (workdir) => {
            const result = await runApiKey(store, workdir, { cap: CAP });
            expect(result.zeroCostCreditRefusal).toBeUndefined();
          });
          expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(10);
        }
      });
    });

    test("missing, malformed or conflicting evidence keeps the estimate", async () => {
      const variants: Array<{
        name: string;
        events: Array<string | Record<string, unknown>>;
        stderr?: string;
        exitCode?: number;
      }> = [
        { name: "missing cost", events: [billingAssistant(), omitKey(zeroResult(), "total_cost_usd")] },
        { name: "missing result usage", events: [billingAssistant(), omitKey(zeroResult(), "usage")] },
        { name: "missing modelUsage", events: [billingAssistant(), omitKey(zeroResult(), "modelUsage")] },
        {
          name: "missing assistant usage",
          events: [billingAssistant({ message: { model: "<synthetic>" } }), zeroResult()],
        },
        { name: "missing billing assistant", events: [zeroResult()] },
        { name: "missing error field", events: [omitKey(billingAssistant(), "error"), zeroResult()] },
        {
          name: "missing is_api_error_message",
          events: [omitKey(billingAssistant(), "is_api_error_message"), zeroResult()],
        },
        {
          name: "wrong error",
          events: [billingAssistant({ error: "rate_limit_error" }), zeroResult()],
        },
        {
          name: "wrong terminal reason",
          events: [billingAssistant(), zeroResult({ terminal_reason: "success" })],
        },
        { name: "not is_error", events: [billingAssistant(), zeroResult({ is_error: false })] },
        {
          name: "non-numeric total",
          events: [billingAssistant(), zeroResult({ total_cost_usd: "0" })],
        },
        {
          name: "non-empty model_usage_since_last_result",
          events: [
            billingAssistant(),
            zeroResult({ model_usage_since_last_result: { "claude-haiku-4-5-20251001": {} } }),
          ],
        },
        { name: "second result", events: [billingAssistant(), zeroResult(), zeroResult()] },
        {
          name: "event after result",
          events: [billingAssistant(), zeroResult(), { type: "system", subtype: "init" }],
        },
        {
          name: "non-json stdout line",
          events: ["{not json", billingAssistant(), zeroResult()],
        },
        {
          name: "credit text on stderr alone",
          events: [],
          stderr: "Credit balance is too low",
        },
        {
          name: "auth failure alongside the stream",
          events: [billingAssistant(), zeroResult()],
          stderr: "API Error: 401 Unauthorized",
        },
        { name: "exit status 2", events: [billingAssistant(), zeroResult()], exitCode: 2 },
        { name: "exit status 0", events: [billingAssistant(), zeroResult()], exitCode: 0 },
      ];
      await withEnv({ MY_KEY: "api-key-value", [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined }, async () => {
        for (const variant of variants) {
          const store = await makeStore();
          await withFakeClaude(
            claudeScript(variant.events, {
              uniqueSession: true,
              ...(variant.stderr ? { stderr: variant.stderr } : {}),
              ...(variant.exitCode !== undefined ? { exitCode: variant.exitCode } : {}),
            }),
            async (workdir) => {
              const result = await runApiKey(store, workdir, { cap: CAP });
              expect(result.zeroCostCreditRefusal).toBeUndefined();
            }
          );
          expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(10);
        }
      });
    });

    test("killing the child after the zero example keeps the estimate; a positive cost still settles on abort or throw", async () => {
      await withEnv({ MY_KEY: "api-key-value", [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined }, async () => {
        const signalStore = await makeStore();
        await withFakeClaude(
          claudeScript([billingAssistant(), zeroResult()], { uniqueSession: true, signalSelf: true }),
          async (workdir) => {
            const result = await runApiKey(signalStore, workdir, { cap: CAP });
            expect(result.status).toBe("stuck");
            expect(result.zeroCostCreditRefusal).toBeUndefined();
          }
        );
        expect((await signalStore.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(10);

        const timeoutStore = await makeStore();
        await withFakeClaude(
          claudeScript([billingAssistant(), zeroResult()], {
            uniqueSession: true,
            tail: "exec sleep 10",
          }),
          async (workdir) => {
            const result = await runApiKey(timeoutStore, workdir, { cap: CAP, timeoutMs: 200 });
            expect(result.status).toBe("timeout");
            expect(result.zeroCostCreditRefusal).toBeUndefined();
          }
        );
        expect((await timeoutStore.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(10);

        const abortStore = await makeStore();
        await withFakeClaude(
          claudeScript([billingAssistant(), zeroResult()], {
            uniqueSession: true,
            hold: { printed: "zero-printed.marker", release: "never.marker" },
          }),
          async (workdir) => {
            const controller = new AbortController();
            const pending = runApiKey(abortStore, workdir, { cap: CAP, abortSignal: controller.signal });
            await waitForPath(join(workdir, "zero-printed.marker"));
            controller.abort();
            await expect(pending).rejects.toMatchObject({ name: "AbortError" });
          }
        );
        expect((await abortStore.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(10);

        const abortPaidStore = await makeStore();
        await withFakeClaude(
          claudeScript([successResult(2.5)], {
            uniqueSession: true,
            exitCode: 0,
            hold: { printed: "paid-printed.marker", release: "never.marker" },
          }),
          async (workdir) => {
            const controller = new AbortController();
            const pending = runApiKey(abortPaidStore, workdir, { cap: CAP, abortSignal: controller.signal });
            await waitForPath(join(workdir, "paid-printed.marker"));
            controller.abort();
            await expect(pending).rejects.toMatchObject({ name: "AbortError" });
          }
        );
        expect((await abortPaidStore.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(2.5);

        const throwPaidStore = await makeStore();
        await withFakeClaude(
          claudeScript([successResult(2.5)], { uniqueSession: true, exitCode: 0 }),
          async (workdir) => {
            await expect(runApiKey(throwPaidStore, workdir, { cap: CAP, throwAfter: true })).rejects.toThrow(
              "after child"
            );
          }
        );
        expect((await throwPaidStore.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(2.5);
      });
    });

    test("one session: missing report, confirmed resumed zero, then cumulative $2.50 leave $10, $10, $2.50", async () => {
      const store = await makeStore();
      const sessionId = "sess-resumed-zero";
      await withEnv({ MY_KEY: "api-key-value", [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined }, async () => {
        await withFakeClaude(claudeScript([], { sessionId, exitCode: 1 }), async (workdir) => {
          const result = await runApiKey(store, workdir, { cap: CAP });
          expect(result.status).toBe("exit");
        });
        expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(10);

        await withFakeClaude(
          claudeScript([billingAssistant(), zeroResult()], { sessionId, exitCode: 1 }),
          async (workdir) => {
            const result = await runApiKey(store, workdir, { cap: CAP, continueSession: true });
            expect(result.zeroCostCreditRefusal).toBe(true);
          }
        );
        expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(10);

        await withFakeClaude(claudeScript([successResult(2.5)], { sessionId, exitCode: 0 }), async (workdir) => {
          const result = await runApiKey(store, workdir, { cap: CAP, continueSession: true });
          expect(result.status).toBe("ok");
        });
      });
      expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(2.5);
      if (hooks.listApiKeyRows) {
        const rows = await hooks.listApiKeyRows(store);
        expect(rows).toHaveLength(3);
        expect(rows[0]?.sessionId).toBe(sessionId);
        expect(rows[1]?.sessionId).toBe(sessionId);
        expect(rows[2]?.sessionId).toBe(sessionId);
        expect(rows[1]?.costUsd).toBe(0);
      }
    });

    test("a confirmed zero preserves earlier charges and the prior cumulative baseline", async () => {
      const store = await makeStore();
      const sessionId = "sess-baseline";
      await withEnv({ MY_KEY: "api-key-value", [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined }, async () => {
        await withFakeClaude(claudeScript([successResult(5)], { sessionId, exitCode: 0 }), async (workdir) => {
          const result = await runApiKey(store, workdir, { cap: CAP });
          expect(result.status).toBe("ok");
        });
        expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(5);

        await withFakeClaude(
          claudeScript([billingAssistant(), zeroResult()], { sessionId, exitCode: 1 }),
          async (workdir) => {
            const result = await runApiKey(store, workdir, { cap: CAP, continueSession: true });
            expect(result.zeroCostCreditRefusal).toBe(true);
          }
        );
        expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(5);

        await withFakeClaude(claudeScript([successResult(7)], { sessionId, exitCode: 0 }), async (workdir) => {
          const result = await runApiKey(store, workdir, { cap: CAP, continueSession: true });
          expect(result.status).toBe("ok");
        });
      });
      // The $5 prior charge stays and the cumulative report charges only the $2 increase.
      expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(7);
    });

    test("a held zero refusal sits at the $100 cap, then exit 1 returns to $90 and wakes the waiting job", async () => {
      const store = await makeStore();
      await seedTenDollarReports(store, 9);
      expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(90);
      await withEnv({ MY_KEY: "api-key-value", [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined }, async () => {
        await withWorkspace(async (home) => {
          await withFakeClaude(
            claudeScript([billingAssistant(), zeroResult()], {
              uniqueSession: true,
              hold: { printed: "printed.marker", release: "release.marker" },
            }),
            async (workdir) => {
              const pending = runApiKey(store, workdir, { cap: CAP });
              await waitForPath(join(workdir, "printed.marker"));
              expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(100);

              await store.enqueueIssue(makeIssueJob());
              const calls: string[] = [];
              await keyOnlyTick(store, home, T0 + 1_000, [claudeApi], calls, CAP);
              expect(calls).toEqual([]);
              const parked = (await store.get(1))!;
              expect(parked.state).toBe("queued");
              expect(parked.attempt).toBe(0);
              expect(parked.leasedUntil).toBe(NEXT_MONTH);
              expect(parseLimitWaitMarker(parked.error)?.limitName).toBe(MAX_API_KEY_USD_PER_MONTH_ENV);

              await writeFile(join(workdir, "release.marker"), "go");
              const result = await pending;
              expect(result.status).toBe("stuck");
              expect(result.zeroCostCreditRefusal).toBe(true);
              expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(90);
              const woken = (await store.get(1))!;
              expect(woken.state).toBe("queued");
              expect(woken.leasedUntil).toBe(T0);
            }
          );
        });
      });
    });

    test("a confirmed zero release wakes a subscription-parked job onto the API key", async () => {
      const store = await makeStore();
      await store.recordRunnerQuotaReading?.(weeklyReading("claude", 80, SUB_RESET, T0));
      await store.recordRunnerQuotaReading?.(weeklyReading("codex", 80, SUB_RESET, T0));
      await seedTenDollarReports(store, 9);
      await withEnv(
        {
          MY_KEY: "api-key-value",
          [MAX_API_KEY_USD_PER_MONTH_ENV]: undefined,
        },
        async () => {
          await withWorkspace(async (home) => {
            await withFakeClaude(
              claudeScript([billingAssistant(), zeroResult()], {
                uniqueSession: true,
                hold: { printed: "sub-printed.marker", release: "sub-release.marker" },
              }),
              async (workdir) => {
                const pending = runApiKey(store, workdir, { cap: CAP });
                await waitForPath(join(workdir, "sub-printed.marker"));
                expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(100);

                await store.enqueueIssue(makeIssueJob());
                const calls: string[] = [];
                await keyOnlyTick(store, home, T0 + 1_000, [claudeSub, codexSub, claudeApi], calls, CAP, 80);
                expect(calls).toEqual([]);
                expect((await store.get(1))?.leasedUntil).toBe(SUB_RESET);

                await writeFile(join(workdir, "sub-release.marker"), "go");
                const result = await pending;
                expect(result.zeroCostCreditRefusal).toBe(true);
                expect((await store.getApiKeyMonthlySpend(new Date(T0))).spentUsd).toBe(90);
                expect((await store.get(1))?.leasedUntil).toBe(T0);

                await keyOnlyTick(store, home, T0 + 2_000, [claudeSub, codexSub, claudeApi], calls, CAP, 80);
                expect(calls).toEqual(["claude-api"]);
                expect((await store.get(1))?.state).toBe("skipped");
              }
            );
          });
        }
      );
    });
  });
}
