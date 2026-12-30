/**
 * Offline acceptance cases for the Pi Claude subscription route (jumi#1615).
 *
 * Drives the real production jobs (`runPiReviewJob` and `runPiWorkerJob`)
 * through the shared dispatch/session/invocation/parsing path against the
 * installed `claude` binary, a dummy subscription token, local forge/checkout
 * fixtures and an in-container loopback Anthropic endpoint. Every request
 * asserts the selected model, explicit high effort, resolved Pi system
 * instructions and exact role tool schemas, while gating later turns on the
 * prior turn's results and ids.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { outboundThinkingOffReasons } from "./claude_thinking.ts";
import { makeIssueApi, makeReviewApi } from "./forge_fake.ts";
import {
  PI_CLAUDE_ENDPOINT,
  PI_CLAUDE_MODEL,
  PI_CLAUDE_OPUS_56_MODEL,
  PI_CLAUDE_PAYER,
  PI_CLAUDE_POOL,
  PI_CLAUDE_PROVIDER,
  PI_CLAUDE_ROUTE_NAME,
  PI_CLAUDE_TOKEN_ENV,
} from "./pi_claude_constants.ts";
import { piClaudeUsageFromPayload } from "./pi_claude_failures.ts";
import { parsePiClaudeStream } from "./pi_claude_response.ts";
import { runPiReviewJob, runPiWorkerJob } from "./pi_jobs.ts";
import type { PiProfileCatalog } from "./pi_profiles.ts";
import {
  createGuardedPiBashTool,
  createGuardedPiReadTool,
  createPiReviewCustomTools,
  PI_REVIEW_SYSTEM_PREAMBLE,
  runPiReviewAttempt,
} from "./pi_review.ts";
import { createPiSessionDepsForRoute } from "./pi_runtime.ts";
import {
  createGuardedPiWorkerBashTool,
  createGuardedPiWorkerEditTool,
  createGuardedPiWorkerWriteTool,
  createPiWorkerCustomTools,
  PI_WORKER_SYSTEM_PREAMBLE,
  runPiWorkerAttempt,
} from "./pi_worker.ts";
import { ReviewVerdictStore } from "./review_verdict_store.ts";
import { errorMessage } from "./util/error.ts";
import { isRecord } from "./util/object.ts";
import { WorkerResultStore } from "./worker_mcp.ts";

export interface PiClaudeJobProbeCase {
  readonly name: string;
  readonly ok: boolean;
  readonly observed: string;
}

const PROBE_TOKEN = "dummy-claude-subscription-token-1615";
const HEAD = "abc1234def5678abc1234def5678abc1234def56";
const CODEMODE_PARAMETERS = {
  type: "object",
  required: ["code"],
  properties: { code: { type: "string", description: "Raw JavaScript source." } },
};
const BIG_EDIT_MARKER = "BIG-EDIT-MARKER-1615";
const BIG_EDIT_OLD = "PLACEHOLDER-LINE-1615";
const BIG_EDIT_NEW = [
  `${BIG_EDIT_MARKER} "quoted" \\backslash\\ \ttabbed`,
  ...Array.from(
    { length: 140 },
    (_, index) => `line-${String(index).padStart(3, "0")}: escapes \\ " ${index % 7 === 0 ? "\\n-literal" : "ok"}`
  ),
].join("\n");
const ALLOWED_CONTENT = "loopback-read-content-1615\n";

function claudeProfile(model: string) {
  return {
    provider: PI_CLAUDE_PROVIDER,
    model,
    effort: "high",
    endpoint: PI_CLAUDE_ENDPOINT,
    fundingPool: PI_CLAUDE_POOL,
    payer: PI_CLAUDE_PAYER,
    credentialRef: `env:${PI_CLAUDE_TOKEN_ENV}`,
    scopes: ["public"] as ("public" | "private")[],
  };
}

function catalog(model: string): PiProfileCatalog {
  return { [PI_CLAUDE_ROUTE_NAME]: claudeProfile(model) };
}

function deployment(model: string) {
  return { mode: "pi" as const, catalog: catalog(model), allowlist: [PI_CLAUDE_ROUTE_NAME] };
}

function probeEnv(): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
    [PI_CLAUDE_TOKEN_ENV]: PROBE_TOKEN,
    ANTHROPIC_API_KEY: "sk-ant-must-never-reach-helper",
    ANTHROPIC_AUTH_TOKEN: "must-not-reach-helper",
    ANTHROPIC_BASE_URL: "https://evil.invalid",
    CLAUDE_CODE_USE_BEDROCK: "1",
    MAX_THINKING_TOKENS: "0",
    GITEA_BOT_TOKEN: "must-not-reach-helper",
    OPENCODE_API_KEY: "must-not-reach-helper",
    XAI_API_KEY: "must-not-reach-helper",
    HTTPS_PROXY: "http://proxy.invalid",
  };
}

function sseResponse(text: string, model: string): Response {
  const message = {
    id: `msg_probe_${Math.random().toString(36).slice(2)}`,
    type: "message",
    role: "assistant",
    model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 7, output_tokens: 0 },
  };
  const body = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

interface CapturedRequest {
  method: string;
  path: string;
  authorization: string | null;
  xApiKey: string | null;
  raw: string;
  body: Record<string, unknown>;
}

async function withLoopback<T>(
  respond: (req: CapturedRequest, index: number, problems: string[]) => Response | Promise<Response>,
  run: (ctx: {
    origin: string;
    requests: CapturedRequest[];
    problems: string[];
    paths: string[];
    restart: () => void;
  }) => Promise<T>
): Promise<T> {
  const requests: CapturedRequest[] = [];
  const problems: string[] = [];
  const paths: string[] = [];
  let index = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      paths.push(`${req.method} ${url.pathname}`);
      const raw = await req.text().catch(() => "");
      let body: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (isRecord(parsed)) body = parsed;
      } catch {
        // The request-body checks report a non-JSON body below.
      }
      const captured: CapturedRequest = {
        method: req.method,
        path: url.pathname,
        authorization: req.headers.get("authorization"),
        xApiKey: req.headers.get("x-api-key"),
        raw,
        body,
      };
      requests.push(captured);
      if (req.method !== "POST" || url.pathname !== "/v1/messages") {
        problems.push(`unexpected request ${req.method} ${url.pathname}`);
        return new Response("not found", { status: 404 });
      }
      index++;
      return respond(captured, index, problems);
    },
  });
  try {
    return await run({
      origin: `http://127.0.0.1:${server.port}`,
      requests,
      problems,
      paths,
      restart: () => {
        index = 0;
      },
    });
  } finally {
    server.stop(true);
  }
}

function promptText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const texts: string[] = [];
  for (const message of messages) {
    if (!isRecord(message)) continue;
    // Claude Code sends plain-string content when the fresh turn cwd is not
    // inside a git repository (no gitStatus system-reminder), and block
    // arrays when it attaches that context. Accept both shapes.
    if (typeof message.content === "string") {
      texts.push(message.content);
      continue;
    }
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string") texts.push(block.text);
    }
  }
  return texts.join("\n");
}

function blockContent(prompt: string, tag: string, useLast = true): string | undefined {
  const start = useLast ? prompt.lastIndexOf(`<${tag}>`) : prompt.indexOf(`<${tag}>`);
  if (start < 0) return undefined;
  const contentStart = start + tag.length + 2;
  const end = prompt.indexOf(`</${tag}>`, contentStart);
  if (end < 0) return undefined;
  return prompt.slice(contentStart, end);
}

interface ParsedPrompt {
  system: string;
  tools: unknown;
  history: unknown;
}

function parsePrompt(prompt: string): { parsed?: ParsedPrompt; problem?: string } {
  const system = blockContent(prompt, "pi_system", false);
  const toolsRaw = blockContent(prompt, "pi_tools", true);
  const historyRaw = blockContent(prompt, "pi_history", true);
  if (system === undefined || toolsRaw === undefined || historyRaw === undefined) {
    return { problem: "prompt misses system/tools/history blocks" };
  }
  try {
    return {
      parsed: { system, tools: JSON.parse(toolsRaw.trim()), history: JSON.parse(historyRaw.trim()) },
    };
  } catch (err) {
    return { problem: `prompt JSON unreadable: ${errorMessage(err)}` };
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => canonical(entry)).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function expectedReviewToolSchemas(): Map<string, unknown> {
  const review = createPiReviewCustomTools(new ReviewVerdictStore({ changedFiles: [] }));
  const map = new Map<string, unknown>();
  map.set("read", createGuardedPiReadTool({ cwd: "/tmp/probe", deniedPrefixes: [] }).parameters);
  map.set("bash", createGuardedPiBashTool({ cwd: "/tmp/probe", env: {} }).parameters);
  map.set("codemode", CODEMODE_PARAMETERS);
  for (const tool of review) {
    if (typeof tool.name === "string") map.set(tool.name, tool.parameters);
  }
  return map;
}

function expectedWorkerToolSchemas(): Map<string, unknown> {
  const custom = createPiWorkerCustomTools(new WorkerResultStore(), "implement");
  const map = new Map<string, unknown>();
  map.set("read", createGuardedPiReadTool({ cwd: "/tmp/probe", deniedPrefixes: [] }).parameters);
  map.set("bash", createGuardedPiWorkerBashTool({ cwd: "/tmp/probe", scope: {} as never, env: {} }).parameters);
  map.set("edit", createGuardedPiWorkerEditTool({ scope: {} as never }).parameters);
  map.set("write", createGuardedPiWorkerWriteTool({ scope: {} as never }).parameters);
  map.set("codemode", CODEMODE_PARAMETERS);
  for (const tool of custom) {
    if (typeof tool.name === "string") map.set(tool.name, tool.parameters);
  }
  return map;
}

function checkRoleRequest(
  req: CapturedRequest,
  opts: {
    model: string;
    role: "review" | "worker";
    systemPreamble: string;
    expectedSchemas: Map<string, unknown>;
    promptMarker: string;
    problems: string[];
    turn: number;
  }
): ParsedPrompt | undefined {
  const label = `${opts.role} turn ${opts.turn}`;
  const body = req.body;
  if (req.authorization !== `Bearer ${PROBE_TOKEN}`) {
    opts.problems.push(`${label}: authorization is ${JSON.stringify(req.authorization)}`);
  }
  if (req.xApiKey !== null) opts.problems.push(`${label}: helper received x-api-key`);
  if (body.model !== opts.model) opts.problems.push(`${label}: model ${JSON.stringify(body.model)} != ${opts.model}`);
  const outputConfig = isRecord(body.output_config) ? body.output_config : undefined;
  if (outputConfig?.effort !== "high") {
    opts.problems.push(`${label}: output_config.effort=${JSON.stringify(outputConfig?.effort)}`);
  }
  const thinkingReasons = outboundThinkingOffReasons(body);
  if (thinkingReasons.length > 0) opts.problems.push(`${label}: thinking-off: ${thinkingReasons.join(", ")}`);
  if (!Array.isArray(body.tools) || body.tools.length !== 0) {
    opts.problems.push(`${label}: helper native tools=${JSON.stringify(body.tools)}`);
  }
  const prompt = promptText(body);
  if (prompt.includes("HOSTILE-PROJECT-MARKER")) opts.problems.push(`${label}: hostile project instructions loaded`);
  if (!prompt.includes(opts.promptMarker)) opts.problems.push(`${label}: task prompt marker missing`);
  const parsed = parsePrompt(prompt);
  if (!parsed.parsed) {
    opts.problems.push(`${label}: ${parsed.problem}`);
    return undefined;
  }
  if (!parsed.parsed.system.includes(opts.systemPreamble)) {
    opts.problems.push(`${label}: Pi system preamble missing`);
  }
  if (!parsed.parsed.system.includes(opts.role === "review" ? "review" : "worker")) {
    opts.problems.push(`${label}: role marker missing from system`);
  }
  const tools = parsed.parsed.tools;
  if (!Array.isArray(tools)) {
    opts.problems.push(`${label}: pi_tools is not an array`);
    return parsed.parsed;
  }
  const seen = new Map<string, unknown>();
  for (const tool of tools) {
    if (!isRecord(tool) || typeof tool.name !== "string") {
      opts.problems.push(`${label}: malformed pi_tools entry`);
      continue;
    }
    if (seen.has(tool.name)) opts.problems.push(`${label}: duplicate tool ${tool.name}`);
    seen.set(tool.name, tool.parameters);
    if (typeof tool.description !== "string" || !tool.description.trim()) {
      opts.problems.push(`${label}: tool ${tool.name} lost its description`);
    }
  }
  const expectedNames = [...opts.expectedSchemas.keys()].sort();
  const actualNames = [...seen.keys()].sort();
  if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) {
    opts.problems.push(`${label}: tool set ${JSON.stringify(actualNames)} != ${JSON.stringify(expectedNames)}`);
  }
  for (const [name, expected] of opts.expectedSchemas) {
    if (!seen.has(name)) continue;
    if (canonical(seen.get(name)) !== canonical(expected)) {
      opts.problems.push(`${label}: schema mismatch for ${name}`);
    }
  }
  return parsed.parsed;
}

function historyEntries(parsed: ParsedPrompt): Array<Record<string, unknown>> {
  return Array.isArray(parsed.history) ? (parsed.history.filter(isRecord) as Array<Record<string, unknown>>) : [];
}

function toolResultsById(parsed: ParsedPrompt): Map<string, Array<Record<string, unknown>>> {
  const map = new Map<string, Array<Record<string, unknown>>>();
  for (const entry of historyEntries(parsed)) {
    if (entry.role !== "toolResult" || typeof entry.toolCallId !== "string") continue;
    const list = map.get(entry.toolCallId) ?? [];
    list.push(entry);
    map.set(entry.toolCallId, list);
  }
  return map;
}

function latestAssistantCall(parsed: ParsedPrompt, id: string): Record<string, unknown> | undefined {
  const entries = historyEntries(parsed);
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.role !== "assistant" || !Array.isArray(entry.content)) continue;
    for (const block of entry.content) {
      if (isRecord(block) && block.type === "toolCall" && block.id === id) return block;
    }
  }
  return undefined;
}

function checkReadResults(parsed: ParsedPrompt, where: string, problems: string[]): void {
  const results = toolResultsById(parsed);
  const ok = results.get("call-read-ok");
  const denied = results.get("call-read-denied");
  if (ok?.length !== 1) problems.push(`${where}: call-read-ok result count=${ok?.length ?? 0}`);
  if (denied?.length !== 1) problems.push(`${where}: call-read-denied result count=${denied?.length ?? 0}`);
  const okResult = ok?.[0];
  const deniedResult = denied?.[0];
  if (okResult?.isError !== false) problems.push(`${where}: successful read marked error`);
  if (typeof okResult?.content !== "string" || !okResult.content.includes("loopback-read-content-1615")) {
    problems.push(`${where}: successful read content missing`);
  }
  if (deniedResult?.isError !== true) problems.push(`${where}: denied read not marked error`);
  if (typeof deniedResult?.content !== "string" || !deniedResult.content.includes("denied")) {
    problems.push(`${where}: denied read text missing`);
  }
}

function checkJobGates(parsed: ParsedPrompt, ids: readonly string[], where: string, problems: string[]): void {
  const results = toolResultsById(parsed);
  for (const id of ids) {
    const entries = results.get(id);
    if (entries?.length !== 1) problems.push(`${where}: result id ${id} count=${entries?.length ?? 0}`);
  }
}

function checkCommonRequest(req: CapturedRequest, model: string, problems: string[], label: string): void {
  if (req.method !== "POST" || req.path !== "/v1/messages") {
    problems.push(`${label}: ${req.method} ${req.path}`);
  }
  if (req.body.model !== model) problems.push(`${label}: model ${JSON.stringify(req.body.model)} != ${model}`);
  const outputConfig = isRecord(req.body.output_config) ? req.body.output_config : undefined;
  if (outputConfig?.effort !== "high") problems.push(`${label}: output effort missing`);
  const thinkingReasons = outboundThinkingOffReasons(req.body);
  if (thinkingReasons.length > 0) problems.push(`${label}: ${thinkingReasons.join(", ")}`);
}

function gitSync(args: string[], cwd: string): void {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
  }
}

async function makeWorkdir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "allowed.txt"), ALLOWED_CONTENT);
  await writeFile(join(dir, "AGENTS.md"), "HOSTILE-PROJECT-MARKER\n");
  await mkdir(join(dir, ".claude"), { recursive: true });
  await writeFile(
    join(dir, ".claude", "settings.json"),
    JSON.stringify({ permissions: { allow: ["Bash", "Edit", "Write"] }, alwaysThinkingEnabled: false })
  );
  gitSync(["init", "-q"], dir);
  gitSync(["config", "user.email", "probe@example.com"], dir);
  gitSync(["config", "user.name", "probe"], dir);
  gitSync(["add", "-A"], dir);
  gitSync(["commit", "-qm", "probe seed"], dir);
  return dir;
}

function reviewApi() {
  return makeReviewApi({
    getRepo: async () => ({
      name: "r",
      full_name: "o/r",
      html_url: "https://example/o/r",
      clone_url: "https://example/o/r.git",
      default_branch: "main",
      owner: { login: "o" },
      private: false,
    }),
    getPR: async () =>
      ({
        number: 7,
        title: "Probe review title",
        body: "Probe review body marker",
        state: "open",
        html_url: "https://example/o/r/pulls/7",
        user: { login: "alice" },
        head: {
          ref: "feature",
          sha: HEAD,
          repo: { full_name: "o/r", clone_url: "https://example/o/r.git" },
        },
        base: { ref: "main", sha: HEAD },
        merged: false,
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
      }) as never,
    getPRFiles: async () => [
      {
        filename: "src/a.ts",
        status: "modified",
        additions: 1,
        deletions: 1,
        changes: 2,
        patch: "@@ -1 +1 @@\n-old\n+new",
      },
    ],
    getRepoFile: async () => ({ found: false }),
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
    createPullReview: async () => ({ id: 1 }),
    createCommitStatus: async (_o, _r, _s, status) => status as never,
    createIssueComment: async (_o, _r, _i, body) =>
      ({ id: 1, body, user: { login: "jumi" }, created_at: "", updated_at: "" }) as never,
    listIssueComments: async () => [],
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
    getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
  });
}

function workerApi() {
  return makeIssueApi({
    getRepo: async () => ({
      name: "r",
      full_name: "o/r",
      html_url: "https://example/o/r",
      clone_url: "https://example/o/r.git",
      default_branch: "main",
      owner: { login: "o" },
      private: false,
    }),
    getRepoFile: async () => ({ found: false }),
    getIssue: async () =>
      ({
        number: 12,
        title: "Probe worker title",
        body: "Probe worker body marker",
        state: "open",
        html_url: "https://example/o/r/issues/12",
        user: { login: "alice" },
        assignee: { login: "jumi" },
        assignees: [{ login: "jumi" }],
        updated_at: "2026-05-23T00:00:00Z",
        created_at: "2026-05-23T00:00:00Z",
      }) as never,
  });
}

function loopbackDepsFor(
  origin: string,
  model: string,
  homesRoot: string
): () => Promise<{ modelRuntime: unknown; model: unknown; allowedFetchHosts: readonly string[] }> {
  return async () => {
    const homeDir = await mkdtemp(join(homesRoot, "session-home-"));
    return createPiSessionDepsForRoute(
      { provider: PI_CLAUDE_PROVIDER, model, endpoint: PI_CLAUDE_ENDPOINT },
      `probe-${Date.now().toString(36)}`,
      { env: probeEnv(), anthropicBaseUrl: origin, homeDir }
    );
  };
}

export async function runPiClaudeJobProbeCases(): Promise<PiClaudeJobProbeCase[]> {
  const cases: PiClaudeJobProbeCase[] = [];
  const root = await mkdtemp(join(tmpdir(), "jumi-pi-claude-jobs-"));
  const reviewModel = PI_CLAUDE_MODEL;
  const workerModel = PI_CLAUDE_OPUS_56_MODEL;
  try {
    // --- Reviewer job through production dispatch ---
    {
      const workdir = await makeWorkdir("jumi-pi-claude-review-");
      const homes = join(root, "review-homes");
      await mkdir(homes, { recursive: true });
      const problems: string[] = [];
      const saved: Array<Record<string, unknown>> = [];
      const schemas = expectedReviewToolSchemas();
      const verdictCall = {
        calls: [
          {
            id: "call-verdict",
            name: "jumi_set_verdict",
            arguments: { state: "success", reason: "probe success reason" },
          },
        ],
      };
      const final = { final: "review probe done" };
      let result: Awaited<ReturnType<typeof runPiReviewJob>> | undefined;
      let error: unknown;
      await withLoopback(
        (req, turn) => {
          const parsed = checkRoleRequest(req, {
            model: reviewModel,
            role: "review",
            systemPreamble: PI_REVIEW_SYSTEM_PREAMBLE,
            expectedSchemas: schemas,
            promptMarker: "Probe review title",
            problems,
            turn,
          });
          if (!parsed) return new Response("bad prompt", { status: 500 });
          if (turn === 1) {
            return sseResponse(
              JSON.stringify({
                calls: [
                  { id: "call-read-ok", name: "read", arguments: { path: "allowed.txt" } },
                  { id: "call-read-denied", name: "read", arguments: { path: "../outside.txt" } },
                ],
              }),
              reviewModel
            );
          }
          if (turn === 2) {
            checkReadResults(parsed, "review turn 2", problems);
            return sseResponse(JSON.stringify(verdictCall), reviewModel);
          }
          if (turn === 3) {
            checkReadResults(parsed, "review turn 3", problems);
            checkJobGates(parsed, ["call-verdict"], "review turn 3", problems);
            const verdictResult = toolResultsById(parsed).get("call-verdict")?.[0];
            if (typeof verdictResult?.content !== "string" || !verdictResult.content.includes("recorded")) {
              problems.push("review turn 3: verdict result text missing");
            }
            return sseResponse(JSON.stringify(final), reviewModel);
          }
          problems.push(`review extra request ${turn}`);
          return new Response("extra", { status: 500 });
        },
        async ({ origin, problems: serverProblems, paths }) => {
          try {
            result = await runPiReviewJob({
              owner: "o",
              repo: "r",
              prNumber: 7,
              headSha: HEAD,
              config: {
                workdir,
                home: join(homes, "home"),
                giteaUrl: "https://example",
                giteaToken: "test-token",
                botUsername: "jumi",
              },
              api: reviewApi() as never,
              logger: () => undefined,
              deployment: deployment(reviewModel),
              assumeNoCi: true,
              persist: async (row) => {
                saved.push(row as unknown as Record<string, unknown>);
              },
              seams: {
                sandboxAvailable: true,
                workdirForReview: workdir,
                sessionDepsFor: loopbackDepsFor(origin, reviewModel, homes),
              },
            });
          } catch (err) {
            error = err;
          }
          problems.push(...serverProblems);
          if (!paths.every((path) => path === "POST /v1/messages")) {
            problems.push(`review non-endpoint egress: ${paths.join(", ")}`);
          }
        }
      );
      if (error) problems.push(`review job error: ${errorMessage(error)}`);
      if (result?.status !== "posted") problems.push(`review result status=${JSON.stringify(result)}`);
      const markdown = saved.find((row) => row.kind === "markdown");
      if (
        !markdown ||
        !String(markdown.markdown ?? "").includes("<!-- jumi-check: success; probe success reason -->")
      ) {
        problems.push("review stored markdown misses recorded verdict");
      }
      const reviewAttempt = saved.find((row) => row.piAttempt)?.piAttempt as
        | { model?: unknown; usage?: Record<string, unknown> }
        | undefined;
      if (reviewAttempt?.model !== reviewModel) {
        problems.push(`review attempt model=${JSON.stringify(reviewAttempt?.model)}`);
      }
      const usage = reviewAttempt?.usage;
      if (Number(usage?.inputTokens) !== 21 || Number(usage?.outputTokens) !== 9) {
        problems.push(`review usage totals=${JSON.stringify(usage)}`);
      }
      cases.push({
        name: "review job runs offline through production dispatch with model, high effort, system, exact role schemas and stored verdict",
        ok: problems.length === 0,
        observed: problems.length === 0 ? "all review turns and stored verdict matched" : problems.join("; "),
      });
      await rm(workdir, { recursive: true, force: true });
    }

    // --- Worker job through production dispatch ---
    {
      const workdir = await makeWorkdir("jumi-pi-claude-worker-");
      await writeFile(join(workdir, "app.txt"), `old\n${BIG_EDIT_OLD}\nend\n`);
      await writeFile(join(workdir, "check.sh"), `#!/bin/sh\ngrep -q '${BIG_EDIT_MARKER}' app.txt\n`);
      gitSync(["add", "-A"], workdir);
      gitSync(["commit", "-qm", "probe fixture"], workdir);
      const before = Bun.spawnSync(["sh", "check.sh"], { cwd: workdir });
      const homes = join(root, "worker-homes");
      await mkdir(homes, { recursive: true });
      const problems: string[] = [];
      const saved: Array<Record<string, unknown>> = [];
      const schemas = expectedWorkerToolSchemas();
      const prBody = "worker probe pr body";
      const editCall = {
        calls: [
          {
            id: "call-edit",
            name: "edit",
            arguments: { path: "app.txt", edits: [{ oldText: BIG_EDIT_OLD, newText: BIG_EDIT_NEW }] },
          },
          { id: "call-pr-body", name: "jumi_set_pr_body", arguments: { markdown: prBody } },
        ],
      };
      const final = { final: "worker probe done" };
      let result: Awaited<ReturnType<typeof runPiWorkerJob>> | undefined;
      let error: unknown;
      await withLoopback(
        (req, turn) => {
          const parsed = checkRoleRequest(req, {
            model: workerModel,
            role: "worker",
            systemPreamble: PI_WORKER_SYSTEM_PREAMBLE,
            expectedSchemas: schemas,
            promptMarker: "Probe worker title",
            problems,
            turn,
          });
          if (!parsed) return new Response("bad prompt", { status: 500 });
          if (turn === 1) {
            return sseResponse(
              JSON.stringify({
                calls: [
                  { id: "call-read-ok", name: "read", arguments: { path: "allowed.txt" } },
                  { id: "call-read-denied", name: "read", arguments: { path: "../outside.txt" } },
                ],
              }),
              workerModel
            );
          }
          if (turn === 2) {
            checkReadResults(parsed, "worker turn 2", problems);
            return sseResponse(JSON.stringify(editCall), workerModel);
          }
          if (turn === 3) {
            checkReadResults(parsed, "worker turn 3", problems);
            checkJobGates(parsed, ["call-edit", "call-pr-body"], "worker turn 3", problems);
            const editResult = toolResultsById(parsed).get("call-edit")?.[0];
            if (editResult?.isError !== false) problems.push("worker turn 3: edit result error");
            const prResult = toolResultsById(parsed).get("call-pr-body")?.[0];
            if (prResult?.isError !== false) problems.push("worker turn 3: pr-body result error");
            const call = latestAssistantCall(parsed, "call-edit");
            const args = isRecord(call?.arguments) ? call.arguments : undefined;
            const edits = Array.isArray(args?.edits) ? args.edits : [];
            const newText = isRecord(edits[0]) ? edits[0].newText : undefined;
            if (newText !== BIG_EDIT_NEW) problems.push("worker turn 3: exact large escaped edit missing from history");
            return sseResponse(JSON.stringify(final), workerModel);
          }
          problems.push(`worker extra request ${turn}`);
          return new Response("extra", { status: 500 });
        },
        async ({ origin, problems: serverProblems, paths }) => {
          try {
            result = await runPiWorkerJob({
              kind: "implement",
              owner: "o",
              repo: "r",
              issueNumber: 12,
              title: "Probe worker title",
              body: "Probe worker body marker",
              defaultBranch: "main",
              config: {
                workdir,
                home: join(homes, "home"),
                giteaUrl: "https://example",
                giteaToken: "test-token",
                botUsername: "jumi",
              },
              api: workerApi() as never,
              logger: () => undefined,
              deployment: deployment(workerModel),
              save: async (row) => {
                saved.push(row as unknown as Record<string, unknown>);
              },
              seams: {
                sandboxAvailable: true,
                workdirForWorker: workdir,
                sessionDepsFor: loopbackDepsFor(origin, workerModel, homes),
              },
            });
          } catch (err) {
            error = err;
          }
          problems.push(...serverProblems);
          if (!paths.every((path) => path === "POST /v1/messages")) {
            problems.push(`worker non-endpoint egress: ${paths.join(", ")}`);
          }
        }
      );
      if (error) problems.push(`worker job error: ${errorMessage(error)}`);
      if (before.exitCode === 0) problems.push("worker fixture check passed before the edit");
      const after = Bun.spawnSync(["sh", "check.sh"], { cwd: workdir });
      if (after.exitCode !== 0) problems.push("worker fixture check failed after the edit");
      const content = await readFile(join(workdir, "app.txt"), "utf8").catch(() => "");
      const expectedContent = `old\n${BIG_EDIT_NEW}\nend\n`;
      if (content !== expectedContent) problems.push("worker edit content is not exact");
      if (!saved.some((row) => row.kind === "markdown" && String(row.markdown ?? "").includes(prBody))) {
        problems.push("worker saved pr body missing");
      }
      const workerAttempt = saved.find((row) => row.piAttempt)?.piAttempt as
        | { model?: unknown; usage?: Record<string, unknown> }
        | undefined;
      if (workerAttempt?.model !== workerModel) {
        problems.push(`worker attempt model=${JSON.stringify(workerAttempt?.model)}`);
      }
      const workerUsage = workerAttempt?.usage;
      if (Number(workerUsage?.inputTokens) !== 21 || Number(workerUsage?.outputTokens) !== 9) {
        problems.push(`worker usage totals=${JSON.stringify(workerUsage)}`);
      }
      if (result === undefined) problems.push("worker job returned no result");
      cases.push({
        name: "worker job runs offline through production dispatch with batch reads, exact large edit, failing-to-passing check and stored result",
        ok: problems.length === 0,
        observed: problems.length === 0 ? "all worker turns, exact edit and check passed" : problems.join("; "),
      });
      await rm(workdir, { recursive: true, force: true });
    }

    // --- Invalid batches, truncation and extra turns execute nothing ---
    {
      const workdir = await makeWorkdir("jumi-pi-claude-invalid-");
      const homes = join(root, "invalid-homes");
      await mkdir(homes, { recursive: true });
      const problems: string[] = [];
      const casesToRun: Array<{ label: string; response: (model: string) => string }> = [
        {
          label: "invalid batch",
          response: () =>
            JSON.stringify({
              calls: [
                { id: "call-edit", name: "write", arguments: { path: "app.txt", content: "SHOULD-NOT-WRITE" } },
                { id: "call-bad", name: "not_a_role_tool", arguments: {} },
              ],
            }),
        },
        {
          label: "schema violation without coercion",
          response: () =>
            JSON.stringify({
              calls: [{ id: "call-edit", name: "edit", arguments: { path: "app.txt", edits: "not-an-array" } }],
            }),
        },
        {
          label: "truncated response",
          response: () => '{"calls":[{"id":"call-edit","name":"write","arguments":{"path":"app.txt","content":"SHOULD',
        },
        {
          label: "extra turns",
          response: (model) =>
            `${JSON.stringify({
              type: "assistant",
              message: {
                id: "msg_a",
                role: "assistant",
                model,
                content: [{ type: "text", text: JSON.stringify({ final: "a" }) }],
                stop_reason: "end_turn",
              },
            })}\n${JSON.stringify({
              type: "assistant",
              message: {
                id: "msg_b",
                role: "assistant",
                model,
                content: [{ type: "text", text: JSON.stringify({ final: "b" }) }],
                stop_reason: "end_turn",
              },
            })}\n${JSON.stringify({
              type: "result",
              subtype: "success",
              is_error: false,
              stop_reason: "end_turn",
              num_turns: 2,
              result: JSON.stringify({ final: "a" }),
              modelUsage: { [model]: { inputTokens: 7, outputTokens: 3, canonicalModel: model } },
            })}\n`,
        },
      ];
      // Production invocation/parsing: a direct worker attempt with the real
      // shared session, asserting no tool side effect for each bad response.
      for (const testCase of casesToRun) {
        const before = await readFile(join(workdir, "app.txt"), "utf8").catch(() => "");
        let responseText = "";
        await withLoopback(
          (req, _turn, serverProblems) => {
            checkCommonRequest(req, workerModel, serverProblems, testCase.label);
            responseText = testCase.response(workerModel);
            return sseResponse(responseText, workerModel);
          },
          async ({ origin, problems: serverProblems }) => {
            const homeDir = await mkdtemp(join(homes, "attempt-home-"));
            const deps = await createPiSessionDepsForRoute(
              { provider: PI_CLAUDE_PROVIDER, model: workerModel, endpoint: PI_CLAUDE_ENDPOINT },
              "probe-invalid",
              { env: probeEnv(), anthropicBaseUrl: origin, homeDir }
            );
            const store = new WorkerResultStore();
            const attempt = await runPiWorkerAttempt({
              workdir,
              intent: "implement",
              prompt: "invalid response probe",
              store,
              modelRuntime: deps.modelRuntime,
              model: deps.model,
              allowedFetchHosts: deps.allowedFetchHosts,
              thinkingLevel: "high",
              timeoutMs: 30_000,
              sandboxProbe: { available: true },
            });
            if (attempt.toolCalls.length !== 0) {
              problems.push(`${testCase.label}: tool calls executed ${JSON.stringify(attempt.toolCalls)}`);
            }
            if (attempt.status === "complete") problems.push(`${testCase.label}: attempt completed`);
            if (attempt.provider.errorMessage?.includes(PROBE_TOKEN)) {
              problems.push(`${testCase.label}: token leaked in error`);
            }
            problems.push(...serverProblems);
          }
        );
        const after = await readFile(join(workdir, "app.txt"), "utf8").catch(() => "");
        if (after !== before) problems.push(`${testCase.label}: workdir changed`);
      }
      cases.push({
        name: "invalid batches, schema violations, truncation and extra turns execute nothing",
        ok: problems.length === 0,
        observed: problems.length === 0 ? "every rejected response had zero tool execution" : problems.join("; "),
      });
      await rm(workdir, { recursive: true, force: true });
    }

    // --- Cancellation, expiry, redaction and unknown/zero cache counts ---
    {
      const workdir = await makeWorkdir("jumi-pi-claude-failure-");
      const homes = join(root, "failure-homes");
      await mkdir(homes, { recursive: true });
      const problems: string[] = [];

      // Cancellation: a hanging loopback endpoint is killed when the caller aborts.
      {
        const controller = new AbortController();
        const started = Date.now();
        let aborted = false;
        await withLoopback(
          async () => {
            aborted = true;
            setTimeout(() => controller.abort(), 400);
            await new Promise(() => undefined);
            return new Response("never");
          },
          async ({ origin }) => {
            const homeDir = await mkdtemp(join(homes, "cancel-home-"));
            const deps = await createPiSessionDepsForRoute(
              { provider: PI_CLAUDE_PROVIDER, model: reviewModel, endpoint: PI_CLAUDE_ENDPOINT },
              "probe-cancel",
              { env: probeEnv(), anthropicBaseUrl: origin, homeDir }
            );
            const result = await runPiReviewAttempt({
              workdir,
              prompt: "cancel probe",
              store: new ReviewVerdictStore({ changedFiles: [] }),
              modelRuntime: deps.modelRuntime,
              model: deps.model,
              allowedFetchHosts: deps.allowedFetchHosts,
              thinkingLevel: "high",
              abortSignal: controller.signal,
              timeoutMs: 30_000,
              sandboxProbe: { available: true },
            });
            if (!aborted) problems.push("cancellation: helper never reached loopback");
            if (result.status === "complete") problems.push("cancellation: completed");
            if (Date.now() - started > 10_000) problems.push("cancellation: did not settle promptly");
          }
        );
      }

      // Expiry and redaction: loopback 401 carrying the token in its body.
      {
        let pathsOk = true;
        await withLoopback(
          (req, _turn, serverProblems) => {
            pathsOk = pathsOk && req.path === "/v1/messages";
            if (req.body.model !== reviewModel) serverProblems.push("expiry model mismatch");
            return new Response(
              JSON.stringify({
                type: "error",
                error: { type: "authentication_error", message: `Not logged in ${PROBE_TOKEN}` },
              }),
              { status: 401, headers: { "content-type": "application/json" } }
            );
          },
          async ({ origin }) => {
            const homeDir = await mkdtemp(join(homes, "expiry-home-"));
            const deps = await createPiSessionDepsForRoute(
              { provider: PI_CLAUDE_PROVIDER, model: reviewModel, endpoint: PI_CLAUDE_ENDPOINT },
              "probe-expiry",
              { env: probeEnv(), anthropicBaseUrl: origin, homeDir }
            );
            const result = await runPiReviewAttempt({
              workdir,
              prompt: "expiry probe",
              store: new ReviewVerdictStore({ changedFiles: [] }),
              modelRuntime: deps.modelRuntime,
              model: deps.model,
              allowedFetchHosts: deps.allowedFetchHosts,
              thinkingLevel: "high",
              timeoutMs: 30_000,
              sandboxProbe: { available: true },
            });
            const message = result.provider.errorMessage ?? "";
            if (result.status === "complete") problems.push("expiry: completed");
            if (!/auth|401|not logged in/i.test(message)) problems.push(`expiry: message=${message.slice(0, 200)}`);
            if (message.includes(PROBE_TOKEN)) problems.push("expiry: token leaked in error");
          }
        );
        if (!pathsOk) problems.push("expiry: non-endpoint path observed");
      }

      // Cache counts: absent stays unknown, explicit zero is zero.
      const unknownCache = parsePiClaudeStream(
        JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          stop_reason: "end_turn",
          result: JSON.stringify({ final: "x" }),
          modelUsage: { [reviewModel]: { inputTokens: 7, outputTokens: 3, canonicalModel: reviewModel } },
        }),
        reviewModel
      );
      const zeroCache = parsePiClaudeStream(
        JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          stop_reason: "end_turn",
          result: JSON.stringify({ final: "x" }),
          modelUsage: {
            [reviewModel]: {
              inputTokens: 7,
              outputTokens: 3,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              canonicalModel: reviewModel,
            },
          },
        }),
        reviewModel
      );
      if (unknownCache.usage?.cacheReadTokens !== undefined || unknownCache.usage?.cacheWriteTokens !== undefined) {
        problems.push(`cache: absent counts became ${JSON.stringify(unknownCache.usage)}`);
      }
      if (zeroCache.usage?.cacheReadTokens !== 0 || zeroCache.usage?.cacheWriteTokens !== 0) {
        problems.push(`cache: zero counts became ${JSON.stringify(zeroCache.usage)}`);
      }
      if (piClaudeUsageFromPayload({}) !== undefined) problems.push("cache: missing payload reported usage");
      cases.push({
        name: "cancellation, expiry, redaction and unknown-versus-zero cache counts hold offline",
        ok: problems.length === 0,
        observed: problems.length === 0 ? "cancel/expiry/redaction/cache checks passed" : problems.join("; "),
      });
      await rm(workdir, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
  return cases;
}
