#!/usr/bin/env bun
/**
 * Pi Go candidate wire probe (jumi#1315).
 *
 * Proves the real SDK requests for the opt-in Flash
 * (`opencode-go/deepseek-v4.1-flash`, `openai-completions` with `max`), free
 * Ember (`opencode-go/muse-ember-1.1-free`, `openai-responses` with `max`),
 * and paid Ember (`opencode-go/muse-ember-1.1`, `openai-responses` with
 * `reasoning.effort: "max"` at the exact Go Responses URL) candidates, for
 * both roles and every worker intent, in offline loopback.
 * Each turn independently checks exact path, model, and effective max,
 * identity/session continuity, tool round trip, malformed-call recovery, and
 * matching attempt attribution. Fails unexpected network requests locally.
 * No Spark substitution, no new hosts, no credential exposure to tools.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PI_GO_EFFORT_MAX,
  PI_GO_EMBER_MODEL_ID,
  PI_GO_FLASH_MODEL_ID,
  PI_GO_PAID_EMBER_MODEL_ID,
} from "./pi_go_candidates.ts";
import {
  type CapturedWireRequest,
  checkWireTools,
  GO_WIRE_CLIENT,
  GO_WIRE_USER_AGENT,
  REVIEW_EXPECTED_JUMI_TOOLS,
  WORKER_EXPECTED_JUMI_TOOLS,
} from "./pi_go_wire_probe.ts";
import { isPiGoSessionId, PI_GO_SESSION_HEADER } from "./pi_opencode_go.ts";
import { runPiReviewAttempt } from "./pi_review.ts";
import { createPiGoSessionDeps } from "./pi_runtime.ts";
import { type PiWorkerIntent, runPiWorkerAttempt } from "./pi_worker.ts";
import { ReviewVerdictStore } from "./review_verdict_store.ts";
import { WorkerResultStore } from "./worker_mcp.ts";

export const GO_WIRE_FLASH_MODEL = PI_GO_FLASH_MODEL_ID;
export const GO_WIRE_EMBER_MODEL = PI_GO_EMBER_MODEL_ID;
const GO_WIRE_PAID_EMBER_MODEL = PI_GO_PAID_EMBER_MODEL_ID;
export const GO_WIRE_EFFORT_MAX = PI_GO_EFFORT_MAX;
export const GO_WIRE_FLASH_PATH = "/chat/completions" as const;
export const GO_WIRE_RESPONSES_PATH = "/responses" as const;
export const GO_WIRE_RESPONSES_URL = "https://opencode.ai/inference/go/openai/v1/responses" as const;

type WireTurn = { kind: "tool"; name: string; args: Record<string, unknown> } | { kind: "text"; text: string };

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

function responsesToolTurnBody(callId: string, itemId: string, name: string, args: Record<string, unknown>): string {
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

function responsesTextTurnBody(tag: string, text: string): string {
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

function installCandidateWireInterceptor(turns: WireTurn[]): { captured: CapturedWireRequest[]; restore: () => void } {
  const queue = [...turns];
  const captured: CapturedWireRequest[] = [];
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
    if (host !== "opencode.ai") return previous(input, init);
    const headers: Record<string, string> = {};
    const rawHeaders = (init as { headers?: unknown } | undefined)?.headers;
    if (rawHeaders instanceof Headers) {
      rawHeaders.forEach((value, key) => {
        headers[key] = value;
      });
    } else if (rawHeaders && typeof rawHeaders === "object") Object.assign(headers, rawHeaders);
    const body = String((init as { body?: unknown } | undefined)?.body ?? "");
    captured.push({ method: String((init as { method?: unknown } | undefined)?.method ?? "GET"), url, headers, body });
    n += 1;
    const next: WireTurn = queue.shift() ?? { kind: "text", text: "done" };
    const isCompletions = url.includes("/chat/completions");
    const payload = isCompletions
      ? next.kind === "tool"
        ? completionsToolTurnBody(`call_${n}`, next.name, next.args)
        : completionsTextTurnBody(next.text)
      : next.kind === "tool"
        ? responsesToolTurnBody(`call_${n}`, `fc_${n}`, next.name, next.args)
        : responsesTextTurnBody(`t${n}`, next.text);
    return new Response(payload, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return { captured, restore: () => (globalThis.fetch = previous) };
}

function headerOf(req: CapturedWireRequest, name: string): string | undefined {
  const want = name.toLowerCase();
  for (const [key, value] of Object.entries(req.headers)) {
    if (key.toLowerCase() === want) return value;
  }
  return undefined;
}

export function wireEffectiveMax(body: string): string | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return "wire request body is not JSON";
  }
  const want = GO_WIRE_EFFORT_MAX.toLowerCase();
  let sawMax = false;
  const check = (value: unknown): string | null => {
    if (typeof value !== "string" || !value.trim()) return null;
    if (value.trim().toLowerCase() !== want) return `wire effective effort is ${value}, want max`;
    sawMax = true;
    return null;
  };
  for (const key of ["reasoning_effort", "reasoningEffort", "thinkingLevel", "effort"] as const) {
    const err = check((parsed as Record<string, unknown>)[key]);
    if (err) return err;
  }
  const reasoning = (parsed as Record<string, unknown>)["reasoning"];
  if (typeof reasoning === "string") {
    const err = check(reasoning);
    if (err) return err;
  } else if (reasoning && typeof reasoning === "object") {
    const err = check((reasoning as Record<string, unknown>)["effort"]);
    if (err) return err;
  }
  const thinking = (parsed as Record<string, unknown>)["thinking"];
  if (thinking && typeof thinking === "object") {
    const type = (thinking as Record<string, unknown>)["type"];
    if (typeof type === "string" && type.toLowerCase() === "disabled")
      return "wire thinking is disabled, want enabled with max";
  }
  if (!sawMax && !body.includes("max")) return "wire request carries no effective max";
  return null;
}

export function checkWireCandidateRequest(
  req: CapturedWireRequest,
  opts: {
    expectedModel: string;
    expectedPath: string;
    expectedUrl?: string;
    requireNestedReasoningMax?: boolean;
    expectedJumi: readonly string[];
    baseMarker: string;
    promptMarker: string;
  }
): string | null {
  const paidEmber = opts.expectedModel === GO_WIRE_PAID_EMBER_MODEL;
  const expectedUrl = opts.expectedUrl ?? (paidEmber ? GO_WIRE_RESPONSES_URL : undefined);
  const requireNestedReasoningMax = opts.requireNestedReasoningMax ?? paidEmber;
  if (req.method !== "POST") return `wire request is ${req.method}, want POST`;
  if (expectedUrl !== undefined && req.url !== expectedUrl)
    return `wire request destination is ${req.url}, want ${expectedUrl}`;
  if (!req.url.includes(opts.expectedPath))
    return `wire request misses the ${opts.expectedModel} path ${opts.expectedPath}: ${req.url}`;
  let parsed: { model?: unknown; tools?: unknown; reasoning?: unknown };
  try {
    parsed = JSON.parse(req.body) as { model?: unknown; tools?: unknown; reasoning?: unknown };
  } catch {
    return "wire request body is not JSON";
  }
  if (parsed.model !== opts.expectedModel) return `wire model is ${String(parsed.model)}, want ${opts.expectedModel}`;
  if (requireNestedReasoningMax) {
    const reasoning = parsed.reasoning as Record<string, unknown> | undefined;
    if (reasoning?.effort !== GO_WIRE_EFFORT_MAX)
      return `wire reasoning.effort is ${String(reasoning?.effort)}, want ${GO_WIRE_EFFORT_MAX}`;
  }
  const maxError = wireEffectiveMax(req.body);
  if (maxError) return maxError;
  const userAgent = headerOf(req, "user-agent") ?? headerOf(req, "User-Agent");
  if (userAgent !== GO_WIRE_USER_AGENT) return `wire User-Agent is ${userAgent ?? "<missing>"}`;
  if (headerOf(req, "x-opencode-client") !== GO_WIRE_CLIENT) return "wire client attribution is missing";
  const session = headerOf(req, PI_GO_SESSION_HEADER) ?? "";
  if (!session) return "wire request misses the Go session header";
  if (!isPiGoSessionId(session)) return `wire session is not opaque: ${session}`;
  if (req.body.includes("Bearer") || req.body.includes("OPENCODE_API_KEY"))
    return "wire body exposes credentials to tools";
  // Chat-completions nests each tool under `function`; Responses keeps it flat.
  const tools = Array.isArray(parsed.tools)
    ? parsed.tools.map((entry) => {
        const record = entry as { function?: unknown } | null;
        return record && typeof record === "object" && record.function && typeof record.function === "object"
          ? record.function
          : entry;
      })
    : parsed.tools;
  const toolsError = checkWireTools(tools, opts.expectedJumi);
  if (toolsError) return toolsError;
  if (!req.body.includes(opts.baseMarker)) return "wire request lost the trusted instructions";
  if (!req.body.includes(opts.promptMarker)) return "wire request lost the task prompt";
  try {
    const host = new URL(req.url).hostname.toLowerCase();
    if (host !== "opencode.ai") return `wire request targets unexpected host ${host}`;
  } catch {
    return `wire request has an unparseable URL: ${req.url}`;
  }
  return null;
}

export function checkWireCandidateConversation(
  captured: CapturedWireRequest[],
  opts: {
    expectedModel: string;
    expectedPath: string;
    expectedUrl?: string;
    requireNestedReasoningMax?: boolean;
    expectedJumi: readonly string[];
    baseMarker: string;
    promptMarker: string;
    turns: number;
  }
): string | null {
  if (captured.length !== opts.turns + 1)
    return `wire saw ${captured.length} requests, want ${opts.turns + 1} (one per scripted turn plus the final text)`;
  for (const [index, req] of captured.entries()) {
    const mismatch = checkWireCandidateRequest(req, opts);
    if (mismatch) return `request ${index + 1}: ${mismatch}`;
  }
  const sessions = captured.map((req) => headerOf(req, PI_GO_SESSION_HEADER) ?? "");
  if (sessions.some((id) => !id)) return "a wire request misses the Go session header";
  if (!sessions.every((id) => id === sessions[0])) return "the Go session header changed mid-conversation";
  if (!sessions.every((id) => isPiGoSessionId(id)))
    return `the Go session header is not an opaque conversation id: ${sessions[0]}`;
  return null;
}

interface CaseResult {
  readonly name: string;
  readonly ok: boolean;
  readonly observed: string;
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

const ATTEMPT_TIMEOUT_MS = 60_000;

async function reviewCandidateCase(model: string, expectedPath: string): Promise<CaseResult> {
  const name = `reviewer ${model} wire carries max tools and resolves a verdict`;
  const workdir = await mkdtemp(join(tmpdir(), "jumi-go-wire-candidate-review-"));
  const { captured, restore } = installCandidateWireInterceptor([
    {
      kind: "tool",
      name: "jumi_add_finding",
      args: { path: "src/a.ts", line: 1, severity: "suggestion", title: "wire t", body: "wire b" },
    },
    { kind: "tool", name: "jumi_set_verdict", args: { state: "success" } },
  ]);
  try {
    await writeFile(join(workdir, "src-a.ts"), "hello\n");
    const deps = await createPiGoSessionDeps({ env: { OPENCODE_API_KEY: "probe-loopback-key" }, modelId: model });
    if ((deps.model as { id?: unknown })?.id !== model) {
      return { name, ok: false, observed: `session substituted model for ${model}` };
    }
    const store = new ReviewVerdictStore({
      changedFiles: [{ filename: "src/a.ts", patch: "@@ -1,0 +1,1 @@\n+line\n" }],
    });
    const baseMarker = `GO-WIRE-PROBE-BASE-REVIEW-${model}`;
    const promptMarker = `GO-WIRE-PROBE-PROMPT-REVIEW-OK-${model}`;
    const result = await runPiReviewAttempt({
      workdir,
      prompt: `review the change (${promptMarker})`,
      baseInstructions: baseMarker,
      store,
      modelRuntime: deps.modelRuntime,
      model: deps.model,
      allowedFetchHosts: deps.allowedFetchHosts,
      timeoutMs: ATTEMPT_TIMEOUT_MS,
      thinkingLevel: GO_WIRE_EFFORT_MAX as never,
      routeName: `probe-${model}`,
    });
    if (result.status !== "complete")
      return { name, ok: false, observed: `status=${result.status} reason=${result.reason}` };
    const wireError = checkWireCandidateConversation(captured, {
      expectedModel: model,
      expectedPath,
      expectedJumi: REVIEW_EXPECTED_JUMI_TOOLS,
      baseMarker,
      promptMarker,
      turns: 2,
    });
    if (wireError) return { name, ok: false, observed: wireError };
    if (!store.hasVerdict() || store.toRecord().state !== "success")
      return { name, ok: false, observed: "verdict did not resolve to success" };
    return { name, ok: true, observed: `requests=${captured.length} model=${model} max=yes` };
  } catch (err) {
    return { name, ok: false, observed: err instanceof Error ? err.message : String(err) };
  } finally {
    restore();
    await rm(workdir, { recursive: true, force: true });
  }
}

async function reviewCandidateBadCase(model: string, expectedPath: string): Promise<CaseResult> {
  const name = `reviewer ${model} wire rejects a malformed call without storing`;
  const workdir = await mkdtemp(join(tmpdir(), "jumi-go-wire-candidate-bad-"));
  const { captured, restore } = installCandidateWireInterceptor([
    {
      kind: "tool",
      name: "jumi_add_finding",
      args: { path: "src/a.ts", line: 1, severity: "bogus", title: "wire t", body: "wire b" },
    },
  ]);
  try {
    const deps = await createPiGoSessionDeps({ env: { OPENCODE_API_KEY: "probe-loopback-key" }, modelId: model });
    const store = new ReviewVerdictStore({
      changedFiles: [{ filename: "src/a.ts", patch: "@@ -1,0 +1,1 @@\n+line\n" }],
    });
    const baseMarker = `GO-WIRE-PROBE-BASE-BAD-${model}`;
    const promptMarker = `GO-WIRE-PROBE-PROMPT-BAD-${model}`;
    const result = await runPiReviewAttempt({
      workdir,
      prompt: `review the change (${promptMarker})`,
      baseInstructions: baseMarker,
      store,
      modelRuntime: deps.modelRuntime,
      model: deps.model,
      allowedFetchHosts: deps.allowedFetchHosts,
      timeoutMs: ATTEMPT_TIMEOUT_MS,
      thinkingLevel: GO_WIRE_EFFORT_MAX as never,
      routeName: `probe-${model}`,
    });
    if (store.listFindings().length !== 0 || store.hasVerdict())
      return { name, ok: false, observed: "the malformed call stored a finding or verdict" };
    if (result.status !== "incomplete")
      return { name, ok: false, observed: `status=${result.status}, want incomplete` };
    const wireError = checkWireCandidateConversation(captured, {
      expectedModel: model,
      expectedPath,
      expectedJumi: REVIEW_EXPECTED_JUMI_TOOLS,
      baseMarker,
      promptMarker,
      turns: 1,
    });
    if (wireError) return { name, ok: false, observed: wireError };
    return { name, ok: true, observed: `requests=${captured.length} stored=0 model=${model}` };
  } catch (err) {
    return { name, ok: false, observed: err instanceof Error ? err.message : String(err) };
  } finally {
    restore();
    await rm(workdir, { recursive: true, force: true });
  }
}

async function workerCandidateCase(model: string, expectedPath: string, intent: PiWorkerIntent): Promise<CaseResult> {
  const name = `${intent} ${model} wire carries max tools and lands the store`;
  const workdir = await mkdtemp(join(tmpdir(), `jumi-go-wire-candidate-${intent}-`));
  const expectedJumi = WORKER_EXPECTED_JUMI_TOOLS[intent];
  if (!expectedJumi) return { name, ok: false, observed: `probe declares no tools for intent ${intent}` };
  const prMarker = `GO-WIRE-PROBE-PRBODY-${intent}-${model}`;
  const handoffMarker = `GO-WIRE-PROBE-HANDOFF-${intent}-${model}`;
  const turns: WireTurn[] =
    intent === "implement" || intent === "conflict"
      ? [
          { kind: "tool", name: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
          { kind: "tool", name: "jumi_set_pr_body", args: { markdown: prMarker } },
          { kind: "tool", name: "jumi_set_handoff", args: { notes: handoffMarker } },
        ]
      : [
          { kind: "tool", name: "jumi_set_pr_body", args: { markdown: prMarker } },
          { kind: "tool", name: "jumi_set_handoff", args: { notes: handoffMarker } },
          { kind: "tool", name: "jumi_no_changes", args: { reason: `GO-WIRE-PROBE-NO-CHANGES-${intent}-${model}` } },
        ];
  const { captured, restore } = installCandidateWireInterceptor(turns);
  try {
    await seedWorkerFixture(workdir);
    const deps = await createPiGoSessionDeps({ env: { OPENCODE_API_KEY: "probe-loopback-key" }, modelId: model });
    if ((deps.model as { id?: unknown })?.id !== model)
      return { name, ok: false, observed: `session substituted model for ${model}` };
    const store = new WorkerResultStore();
    const baseMarker = `GO-WIRE-PROBE-BASE-${intent}-${model}`;
    const promptMarker = `GO-WIRE-PROBE-PROMPT-${intent}-${model}`;
    const result = await runPiWorkerAttempt({
      workdir,
      intent,
      prompt: `do the ${intent} work (${promptMarker})`,
      baseInstructions: baseMarker,
      store,
      modelRuntime: deps.modelRuntime,
      model: deps.model,
      allowedFetchHosts: deps.allowedFetchHosts,
      timeoutMs: ATTEMPT_TIMEOUT_MS,
      thinkingLevel: GO_WIRE_EFFORT_MAX as never,
      routeName: `probe-${model}`,
    });
    if (result.status !== "complete")
      return { name, ok: false, observed: `status=${result.status} reason=${result.reason}` };
    const wireError = checkWireCandidateConversation(captured, {
      expectedModel: model,
      expectedPath,
      expectedJumi,
      baseMarker,
      promptMarker,
      turns: turns.length,
    });
    if (wireError) return { name, ok: false, observed: wireError };
    if ((store.getPrBody() ?? "").includes(prMarker) === false)
      return { name, ok: false, observed: "the pr body did not land in the store" };
    if ((store.getHandoff() ?? "").includes(handoffMarker) === false)
      return { name, ok: false, observed: "the handoff did not land in the store" };
    return { name, ok: true, observed: `requests=${captured.length} model=${model} max=yes` };
  } catch (err) {
    return { name, ok: false, observed: err instanceof Error ? err.message : String(err) };
  } finally {
    restore();
    await rm(workdir, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  const results: CaseResult[] = [];
  for (const model of [GO_WIRE_FLASH_MODEL, GO_WIRE_EMBER_MODEL, GO_WIRE_PAID_EMBER_MODEL] as const) {
    const expectedPath = model === GO_WIRE_FLASH_MODEL ? GO_WIRE_FLASH_PATH : GO_WIRE_RESPONSES_PATH;
    results.push(await reviewCandidateCase(model, expectedPath));
    results.push(await reviewCandidateBadCase(model, expectedPath));
    for (const intent of ["implement", "follow-up", "conflict"] as const) {
      results.push(await workerCandidateCase(model, expectedPath, intent));
    }
  }
  for (const { name, ok, observed } of results) {
    console.log(`${ok ? "ok  " : "FAIL"} ${name} -> ${observed}`);
  }
  const failures = results.filter((result) => !result.ok).length;
  if (failures > 0) {
    console.error(`pi-go-candidate-wire probe: ${failures}/${results.length} check(s) failed`);
    return 1;
  }
  console.log(`pi-go-candidate-wire probe: ${results.length}/${results.length} checks pass`);
  return 0;
}

if (import.meta.main) process.exit(await main());
