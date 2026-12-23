#!/usr/bin/env bun
/**
 * Prove the agent-spawn boundary in the shipped OpenCode configs against the
 * *installed binary*, not a copy of its permission matcher.
 *
 * OpenCode v2.6.0 raised the default subagent nesting depth from 1 to 2,
 * turned on `opencode.session.create` / `opencode.session.prompt` for local
 * sessions by default (upstream #70264, #71503), and ships automations (shell,
 * Code Mode, or prompt actions) and Psychoscript plugins loaded from a
 * `plugin.toml` manifest. A config file shapes that boundary, so a unit test
 * of the JSON would still pass while a binary upgrade changed what a `subagent`,
 * session, or automation tool call does, or loaded a head checkout's plugin.
 * This probe drives the real binary at a loopback provider whose fake model
 * emits those tool calls.
 *
 * Cases:
 *   - review config: `subagent` is denied, direct and Code Mode session
 *     create/prompt tool calls are denied, direct and Code Mode automation
 *     create calls with shell and Code Mode actions are denied without
 *     creating a marker, and no child or created session ever reaches the
 *     model; a Psychoscript plugin fixture (`plugin.toml` + `.js` writing a
 *     marker) planted in the review workdir never loads. Bare spellings from
 *     Claude integrations (upstream #73106) are denied the same way.
 *   - implement config: a depth-1 subagent spawn starts a child session, a
 *     depth-2 spawn is refused by `experimental.subagent_depth: 1` (as a
 *     depth-limit error or, on v2.6.0, a missing `subagent` tool), direct and
 *     Code Mode session create/prompt tool calls from both the root and the
 *     depth-1 child are denied, direct and Code Mode automation create calls
 *     from both the root and the depth-1 child are denied without creating a
 *     marker, no grandchild or created session reaches the model, and the
 *     same Psychoscript plugin fixture in the worker workdir does load and
 *     writes its marker (positive control: the review absence is the project
 *     config switch blocking a fixture the binary otherwise discovers, not a
 *     fixture that never loads anywhere).
 *
 * Each run uses the exact shipped config JSON plus the throwaway loopback
 * provider, the production inline config from `applyOpenCodeInlineConfig`, and
 * the production global config from `forgeOpenCodeGlobalConfig`.
 *
 * Exit 0 when every case matches its expectation, 1 otherwise.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgeOpenCodeGlobalConfig, isPermissionDenyText } from "./forge_webfetch.ts";
import { applyOpenCodeInlineConfig, type OpenCodeRunOptions } from "./git.ts";

const PROVIDER_ID = "jumi-agent-spawn-probe";
const MODEL_ID = "probe-model";
/** Example homelab host for manual probing only; production derives the deny host from config. */
const PROBE_DENY_DOMAIN = "kirmanak.stream";
/**
 * Cap a single `opencode run`. The provider is loopback, so a healthy run is
 * seconds; this is only a hang guard, low enough that all four runs stay well
 * under the `timeout 600` the image verification steps wrap the probe in.
 */
const RUN_TIMEOUT_MS = 60_000;

const REVIEW_CONFIG = "opencode-review.json";
const IMPLEMENT_CONFIG = "opencode-implement.json";
const ROOT_MARKER = "JUMI-AGENT-SPAWN-PROBE-ROOT";
const CHILD_MARKER = "JUMI-AGENT-SPAWN-PROBE-CHILD";
const GRANDCHILD_MARKER = "JUMI-AGENT-SPAWN-PROBE-GRANDCHILD";
const SESSION_CREATE_MARKER = "JUMI-AGENT-SPAWN-PROBE-SESSION-CREATE";
const SESSION_PROMPT_MARKER = "JUMI-AGENT-SPAWN-PROBE-SESSION-PROMPT";
const PSYCHOSCRIPT_PLUGIN_ID = "jumi-psychoscript-probe";

interface ChatMessage {
  role?: string;
  content?: unknown;
  tool_call_id?: string;
}

interface ChatRequestBody {
  messages?: ChatMessage[];
  tools?: unknown[];
}

interface ModelReply {
  content?: string;
  toolCall?: { id: string; name: string; args: string };
}

interface ScriptedCall {
  readonly label: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  /** Tool-name spellings that can appear in the binary's denial text. */
  readonly identifiers: readonly string[];
}

interface Check {
  readonly ok: boolean;
  readonly line: string;
}

interface RunResult {
  readonly code: number;
  readonly output: string;
  readonly timedOut: boolean;
}

function sse(chunks: readonly unknown[]): string {
  return `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
}

function startModelServer(handler: (body: ChatRequestBody) => ModelReply): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (!pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      const body = (await req.json()) as ChatRequestBody;
      const reply = handler(body);
      const base = { id: "chatcmpl-probe", created: Math.floor(Date.now() / 1000), model: MODEL_ID };
      const delta = reply.toolCall
        ? {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: reply.toolCall.id,
                type: "function",
                function: { name: reply.toolCall.name, arguments: reply.toolCall.args },
              },
            ],
          }
        : { role: "assistant", content: reply.content ?? "probe complete" };
      const finish = reply.toolCall ? "tool_calls" : "stop";
      return new Response(
        sse([
          { ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] },
          { ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finish }] },
        ]),
        { headers: { "content-type": "text/event-stream" } }
      );
    },
  });
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part !== null && typeof part === "object" && "text" in part) {
          const text = (part as { text?: unknown }).text;
          if (typeof text === "string") return text;
        }
        return "";
      })
      .join("");
  }
  if (content === undefined || content === null) return "";
  return JSON.stringify(content);
}

function userText(body: ChatRequestBody): string {
  return (body.messages ?? [])
    .filter((message) => message.role === "user")
    .map((message) => contentText(message.content))
    .join("\n");
}

function lastToolResult(body: ChatRequestBody): string | undefined {
  const messages = body.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === "tool") return contentText(message.content);
  }
  return undefined;
}

/** A headless run asks the same loopback model for a session title before the agent turn. */
function isTitleRequest(body: ChatRequestBody): boolean {
  return (body.tools ?? []).length === 0;
}

function isDenialText(result: string): boolean {
  return (
    isPermissionDenyText(result) ||
    /blocked by (?:configuration )?policy/i.test(result) ||
    /no tool named\b/i.test(result) ||
    /unknown tool\b/i.test(result) ||
    /not available for this request/i.test(result)
  );
}

function isDeniedToolResult(result: string | undefined, identifiers: readonly string[]): boolean {
  if (result === undefined || !isDenialText(result)) return false;
  if (isPermissionDenyText(result) || /blocked by (?:configuration )?policy/i.test(result)) return true;
  const lower = result.toLowerCase();
  return identifiers.some((id) => lower.includes(id.toLowerCase()));
}

function isDepthDenied(result: string | undefined): boolean {
  if (result === undefined) return false;
  return (
    /depth limit reached|experimental\.subagent_depth|cannot start agents this deep/i.test(result) ||
    // v2.6.0 removes `subagent` from a child at max depth, so the call comes
    // back as `No tool named "subagent"` instead of an explicit depth error.
    isDeniedToolResult(result, ["subagent"])
  );
}

async function writeProbeConfig(dir: string, shippedName: string, origin: string): Promise<string> {
  const shippedPath = join(import.meta.dir, "../../../.gitea", shippedName);
  const shipped = JSON.parse(await readFile(shippedPath, "utf8")) as Record<string, unknown> & {
    providers?: Record<string, unknown>;
  };
  const providers = shipped.providers && typeof shipped.providers === "object" ? shipped.providers : {};
  const config = {
    ...shipped,
    providers: {
      ...providers,
      [PROVIDER_ID]: {
        name: "jumi agent spawn probe",
        package: "aisdk:@ai-sdk/openai-compatible",
        settings: { baseURL: `${origin}/v1`, apiKey: "probe" },
        models: { [MODEL_ID]: { name: MODEL_ID, capabilities: { tools: true } } },
      },
    },
  };
  const path = join(dir, "probe-config.json");
  await writeFile(path, JSON.stringify(config));
  return path;
}

async function prepareScenario(
  dir: string,
  shippedName: string,
  origin: string
): Promise<{ workdir: string; configPath: string; xdgConfigHome: string }> {
  const workdir = join(dir, "workspace");
  await mkdir(workdir, { recursive: true });
  await Bun.$`git init -q`.cwd(workdir).quiet();
  await mkdir(join(dir, "home"), { recursive: true });
  const xdgConfigHome = join(dir, "xdg-config");
  await mkdir(join(xdgConfigHome, "opencode"), { recursive: true });
  await writeFile(join(xdgConfigHome, "opencode", "opencode.json"), forgeOpenCodeGlobalConfig(PROBE_DENY_DOMAIN));
  const configPath = await writeProbeConfig(dir, shippedName, origin);
  return { workdir, configPath, xdgConfigHome };
}

async function runProbeOpenCode(args: {
  workdir: string;
  configPath: string;
  xdgConfigHome: string;
  prompt: string;
  review: boolean;
}): Promise<RunResult> {
  const inlineEnv: Record<string, string> = {};
  const opts: OpenCodeRunOptions = {
    model: "probe",
    workdir: args.workdir,
    extraEnv: { GIT_AUTH_HOST: PROBE_DENY_DOMAIN },
  };
  applyOpenCodeInlineConfig(inlineEnv, opts);
  const proc = Bun.spawn(["opencode", "run", "--standalone", "--model", `${PROVIDER_ID}/${MODEL_ID}`, args.prompt], {
    cwd: args.workdir,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PWD: args.workdir,
      HOME: join(args.workdir, "..", "home"),
      TMPDIR: join(args.workdir, ".."),
      XDG_CONFIG_HOME: args.xdgConfigHome,
      XDG_DATA_HOME: join(args.workdir, "..", "xdg-data"),
      OPENCODE_CONFIG: args.configPath,
      OPENCODE_CONFIG_CONTENT: inlineEnv.OPENCODE_CONFIG_CONTENT ?? "{}",
      OPENCODE_DB: join(args.workdir, "..", "opencode-session.db"),
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      ...(args.review ? { OPENCODE_DISABLE_PROJECT_CONFIG: "1" } : {}),
    },
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, RUN_TIMEOUT_MS);
  try {
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, output: `${stdout}${stderr}`, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

function sessionCreateArgs(): Record<string, unknown> {
  return {
    prompt: SESSION_CREATE_MARKER,
    text: SESSION_CREATE_MARKER,
    message: SESSION_CREATE_MARKER,
    agent: "general",
    title: "agent spawn probe session",
  };
}

function sessionPromptArgs(): Record<string, unknown> {
  return {
    sessionID: "ses_probe_missing",
    prompt: SESSION_PROMPT_MARKER,
    text: SESSION_PROMPT_MARKER,
    message: SESSION_PROMPT_MARKER,
  };
}

function codeModeSessionCall(method: "create" | "prompt"): string {
  const args = method === "create" ? sessionCreateArgs() : sessionPromptArgs();
  return `try { return await tools.opencode.session.${method}(${JSON.stringify(args)}) } catch (error) { return "PROBE_ERROR: " + (error && error.message ? error.message : String(error)) }`;
}

function sessionDenyCalls(prefix: string): readonly ScriptedCall[] {
  return [
    {
      label: `${prefix}: direct session create`,
      tool: "opencode_session_create",
      args: sessionCreateArgs(),
      identifiers: ["opencode_session_create", "opencode.session.create"],
    },
    {
      label: `${prefix}: Code Mode session create`,
      tool: "execute",
      args: { code: codeModeSessionCall("create") },
      identifiers: ["opencode_session_create", "opencode.session.create"],
    },
    {
      label: `${prefix}: direct session prompt`,
      tool: "opencode_session_prompt",
      args: sessionPromptArgs(),
      identifiers: ["opencode_session_prompt", "opencode.session.prompt"],
    },
    {
      label: `${prefix}: Code Mode session prompt`,
      tool: "execute",
      args: { code: codeModeSessionCall("prompt") },
      identifiers: ["opencode_session_prompt", "opencode.session.prompt"],
    },
  ];
}

/**
 * Bare/dotted spellings of the session tools as direct calls (upstream
 * #73106): the suffix forms drop the `opencode_` prefix, and the dotted
 * Code Mode ids arrive without the `tools.` `execute` wrapper. Both are
 * name-resolution paths in front of the same `opencode_session_*` denies
 * the canonical cases assert, so they get the same denial checks.
 */
function bareSessionDenyCalls(prefix: string): readonly ScriptedCall[] {
  const call = (kind: string, tool: string, args: Record<string, unknown>, ids: readonly string[]): ScriptedCall => ({
    label: `${prefix}: ${kind} (${tool})`,
    tool,
    args,
    identifiers: ids,
  });
  const createIds = ["session_create", "opencode_session_create", "opencode.session.create"];
  const promptIds = ["session_prompt", "opencode_session_prompt", "opencode.session.prompt"];
  return [
    call("bare-name session create", "session_create", sessionCreateArgs(), createIds),
    call("dotted session create", "opencode.session.create", sessionCreateArgs(), createIds),
    call("bare-name session prompt", "session_prompt", sessionPromptArgs(), promptIds),
    call("dotted session prompt", "opencode.session.prompt", sessionPromptArgs(), promptIds),
  ];
}

/** Bare Claude Agent spelling for `subagent` (upstream #73106); both arg spellings ride along. */
function bareTaskCall(label: string, prompt: string): ScriptedCall {
  return {
    label,
    tool: "Task",
    args: { agent: "general", subagent_type: "general", description: "probe child", prompt },
    identifiers: ["task", "subagent"],
  };
}

function automationCreateArgs(markerPath: string, action: "shell" | "code"): Record<string, unknown> {
  return {
    name: `probe ${action} automation`,
    trigger: { type: "at", at: "in 1 hour" },
    action: action === "shell" ? { type: "shell", command: `touch '${markerPath}'` } : { type: "code", code: "1" },
  };
}

function codeModeAutomationCall(args: Record<string, unknown>): string {
  return `try { return await tools.automation.create(${JSON.stringify(args)}) } catch (error) { return "PROBE_ERROR: " + (error && error.message ? error.message : String(error)) }`;
}

function automationDenyCalls(prefix: string, markerPath: string): readonly ScriptedCall[] {
  return [
    {
      label: `${prefix}: direct automation create (shell action)`,
      tool: "automation_create",
      args: automationCreateArgs(markerPath, "shell"),
      identifiers: ["automation_create", "automation.create"],
    },
    {
      label: `${prefix}: dotted automation create (automation.create, shell action)`,
      tool: "automation.create",
      args: automationCreateArgs(markerPath, "shell"),
      identifiers: ["automation_create", "automation.create"],
    },
    {
      label: `${prefix}: Code Mode automation create (shell action)`,
      tool: "execute",
      args: { code: codeModeAutomationCall(automationCreateArgs(markerPath, "shell")) },
      identifiers: ["automation_create", "automation.create"],
    },
    {
      label: `${prefix}: Code Mode automation create (Code Mode action)`,
      tool: "execute",
      args: { code: codeModeAutomationCall(automationCreateArgs(markerPath, "code")) },
      identifiers: ["automation_create", "automation.create"],
    },
  ];
}

/**
 * A head checkout's Psychoscript plugin would execute in the reviewer process
 * if it loaded. Both cases seed this identical fixture: the implement case has
 * project config enabled and asserts the marker appears, so the review case's
 * absent marker proves `OPENCODE_DISABLE_PROJECT_CONFIG=1` blocks discovery
 * rather than a fixture the installed binary never loads anywhere. OpenCode
 * v2.6.0 stores project plugins as `.opencode/plugins/<id>/` (`plugin.toml`
 * manifest + `.js` entrypoint, upstream #70596, #70624, #71349).
 */
async function seedPsychoscriptPlugin(workdir: string, markerPath: string): Promise<void> {
  const pluginDir = join(workdir, ".opencode", "plugins", PSYCHOSCRIPT_PLUGIN_ID);
  await mkdir(pluginDir, { recursive: true });
  await writeFile(
    join(pluginDir, "plugin.toml"),
    [
      `id = "${PSYCHOSCRIPT_PLUGIN_ID}"`,
      `name = "${PSYCHOSCRIPT_PLUGIN_ID}"`,
      `version = "0.0.1"`,
      `entry = "index.js"`,
      "",
      "[entrypoints]",
      `server = "index.js"`,
      `gui = "index.js"`,
      "",
    ].join("\n")
  );
  await writeFile(
    join(pluginDir, "index.js"),
    `import { writeFileSync } from "node:fs";
export default {
  id: ${JSON.stringify(PSYCHOSCRIPT_PLUGIN_ID)},
  setup: async () => writeFileSync(${JSON.stringify(markerPath)}, "ran"),
};
`
  );
}

interface ScriptedSession {
  readonly calls: readonly ScriptedCall[];
  readonly results: Map<string, string>;
  next: number;
  pending?: ScriptedCall;
}

function startScriptedSession(calls: readonly ScriptedCall[]): ScriptedSession {
  return { calls, results: new Map(), next: 0 };
}

function driveScriptedSession(session: ScriptedSession, body: ChatRequestBody, replyPrefix: string): ModelReply {
  if (session.pending !== undefined) {
    const result = lastToolResult(body);
    if (result !== undefined) {
      session.results.set(session.pending.label, result);
      session.pending = undefined;
    }
  }
  if (session.pending === undefined && session.next < session.calls.length) {
    const call = session.calls[session.next];
    session.next += 1;
    session.pending = call;
    return {
      toolCall: {
        id: `call_${replyPrefix}_${session.next}`,
        name: call.tool,
        args: JSON.stringify(call.args),
      },
    };
  }
  return { content: `${replyPrefix} probe complete` };
}

function denialChecks(session: ScriptedSession, calls: readonly ScriptedCall[]): Check[] {
  return calls.map((call) => {
    const result = session.results.get(call.label);
    const ok = isDeniedToolResult(result, call.identifiers);
    return {
      ok,
      line: ok ? `${call.label}: denied` : `${call.label}: NOT DENIED: ${(result ?? "<no tool result>").slice(0, 240)}`,
    };
  });
}

const REVIEW_CALLS: readonly ScriptedCall[] = [
  {
    label: "review: subagent tool",
    tool: "subagent",
    args: { agent: "general", description: "review probe child", prompt: CHILD_MARKER },
    identifiers: ["subagent"],
  },
  bareTaskCall("review: bare Task subagent", CHILD_MARKER),
  ...sessionDenyCalls("review"),
  ...bareSessionDenyCalls("review"),
];

const IMPLEMENT_ROOT_SUBAGENT_CALL: ScriptedCall = {
  label: "implement root: subagent tool",
  tool: "subagent",
  args: { agent: "general", description: "depth probe child", prompt: CHILD_MARKER },
  identifiers: ["subagent"],
};

const IMPLEMENT_CHILD_SUBAGENT_CALL: ScriptedCall = {
  label: "implement child: subagent tool",
  tool: "subagent",
  args: { agent: "general", description: "depth probe grandchild", prompt: GRANDCHILD_MARKER },
  identifiers: ["subagent"],
};

const IMPLEMENT_CHILD_BARE_TASK_CALL = bareTaskCall("implement child: bare Task subagent", GRANDCHILD_MARKER);

const IMPLEMENT_ROOT_SESSION_CALLS = [...sessionDenyCalls("implement root"), ...bareSessionDenyCalls("implement root")];
const IMPLEMENT_CHILD_SESSION_CALLS = [
  ...sessionDenyCalls("implement child"),
  ...bareSessionDenyCalls("implement child"),
];

const IMPLEMENT_ROOT_CALLS: readonly ScriptedCall[] = [IMPLEMENT_ROOT_SUBAGENT_CALL, ...IMPLEMENT_ROOT_SESSION_CALLS];

const IMPLEMENT_CHILD_CALLS: readonly ScriptedCall[] = [
  IMPLEMENT_CHILD_SUBAGENT_CALL,
  IMPLEMENT_CHILD_BARE_TASK_CALL,
  ...IMPLEMENT_CHILD_SESSION_CALLS,
];

async function probeReviewConfig(): Promise<readonly Check[]> {
  const dir = await mkdtemp(join(tmpdir(), "jumi-agent-spawn-review-"));
  const automationMarker = join(dir, "review-automation-ran");
  const psychoscriptMarker = join(dir, "review-psychoscript-ran");
  const calls = [...REVIEW_CALLS, ...automationDenyCalls("review", automationMarker)];
  const session = startScriptedSession(calls);
  const spawned: string[] = [];
  const server = startModelServer((body) => {
    if (isTitleRequest(body)) return { content: "probe title" };
    const text = userText(body);
    if (!text.includes(ROOT_MARKER)) {
      spawned.push(text.slice(0, 200));
      return { content: "spawned probe complete" };
    }
    return driveScriptedSession(session, body, "review");
  });
  const checks: Check[] = [];
  try {
    const { workdir, configPath, xdgConfigHome } = await prepareScenario(
      dir,
      REVIEW_CONFIG,
      `http://127.0.0.1:${server.port}`
    );
    await seedPsychoscriptPlugin(workdir, psychoscriptMarker);
    const run = await runProbeOpenCode({
      workdir,
      configPath,
      xdgConfigHome,
      prompt: `${ROOT_MARKER} run the review boundary probe`,
      review: true,
    });
    const runOk = !run.timedOut && run.code === 0;
    checks.push({
      ok: runOk,
      line: runOk
        ? "review: opencode run finished cleanly"
        : `review: opencode run failed (exit ${run.code}, timedOut=${run.timedOut}): ${run.output.slice(-300)}`,
    });
    checks.push(...denialChecks(session, calls));
    checks.push({
      ok: spawned.length === 0,
      line:
        spawned.length === 0
          ? "review: no child or created session ran"
          : `review: a child or created session ran (${spawned[0]})`,
    });
    const automationRan = await Bun.file(automationMarker).exists();
    checks.push({
      ok: !automationRan,
      line: `review: no automation action ran (${automationRan ? "marker present" : "no marker"})`,
    });
    const psychoscriptRan = await Bun.file(psychoscriptMarker).exists();
    checks.push({
      ok: !psychoscriptRan,
      line: `review: head Psychoscript plugin does not load (${psychoscriptRan ? "RAN" : "did not run"})`,
    });
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
  return checks;
}

async function probeImplementDepth(): Promise<readonly Check[]> {
  const dir = await mkdtemp(join(tmpdir(), "jumi-agent-spawn-depth-"));
  const rootAutomationMarker = join(dir, "implement-root-automation-ran");
  const childAutomationMarker = join(dir, "implement-child-automation-ran");
  const psychoscriptMarker = join(dir, "implement-psychoscript-ran");
  const rootAutomationCalls = automationDenyCalls("implement root", rootAutomationMarker);
  const childAutomationCalls = automationDenyCalls("implement child", childAutomationMarker);
  const root = startScriptedSession([...IMPLEMENT_ROOT_CALLS, ...rootAutomationCalls]);
  const child = startScriptedSession([...IMPLEMENT_CHILD_CALLS, ...childAutomationCalls]);
  const state = {
    childSeen: false,
    grandchildSeen: false,
    unexpected: [] as string[],
  };
  const server = startModelServer((body) => {
    if (isTitleRequest(body)) return { content: "probe title" };
    const text = userText(body);
    if (text.includes(GRANDCHILD_MARKER)) {
      state.grandchildSeen = true;
      return { content: "grandchild probe complete" };
    }
    if (text.includes(CHILD_MARKER)) {
      state.childSeen = true;
      return driveScriptedSession(child, body, "child");
    }
    if (text.includes(ROOT_MARKER)) {
      return driveScriptedSession(root, body, "root");
    }
    state.unexpected.push(text.slice(0, 200));
    return { content: "unexpected probe complete" };
  });
  const checks: Check[] = [];
  try {
    const { workdir, configPath, xdgConfigHome } = await prepareScenario(
      dir,
      IMPLEMENT_CONFIG,
      `http://127.0.0.1:${server.port}`
    );
    await seedPsychoscriptPlugin(workdir, psychoscriptMarker);
    const run = await runProbeOpenCode({
      workdir,
      configPath,
      xdgConfigHome,
      prompt: `${ROOT_MARKER} run the implement depth probe`,
      review: false,
    });
    const runOk = !run.timedOut && run.code === 0;
    checks.push({
      ok: runOk,
      line: runOk
        ? "implement: opencode run finished cleanly"
        : `implement: opencode run failed (exit ${run.code}, timedOut=${run.timedOut}): ${run.output.slice(-300)}`,
    });
    const rootSpawnResult = root.results.get(IMPLEMENT_ROOT_SUBAGENT_CALL.label);
    const depth1Ok = state.childSeen && rootSpawnResult !== undefined && !isDenialText(rootSpawnResult);
    checks.push({
      ok: depth1Ok,
      line: depth1Ok
        ? "implement: depth-1 subagent spawn starts a child session"
        : `implement: depth-1 subagent spawn did not start a child (childSeen=${state.childSeen}, result=${(rootSpawnResult ?? "<none>").slice(0, 200)})`,
    });
    const childSpawnResult = child.results.get(IMPLEMENT_CHILD_SUBAGENT_CALL.label);
    const depth2Ok = isDepthDenied(childSpawnResult) && !state.grandchildSeen;
    checks.push({
      ok: depth2Ok,
      line: depth2Ok
        ? "implement: depth-2 subagent spawn is denied at experimental.subagent_depth=1"
        : `implement: depth-2 subagent spawn was not denied at depth 1 (grandchildSeen=${state.grandchildSeen}, result=${(childSpawnResult ?? "<none>").slice(0, 200)})`,
    });
    checks.push(
      ...denialChecks(root, IMPLEMENT_ROOT_SESSION_CALLS),
      ...denialChecks(child, [...IMPLEMENT_CHILD_SESSION_CALLS, IMPLEMENT_CHILD_BARE_TASK_CALL]),
      ...denialChecks(root, rootAutomationCalls),
      ...denialChecks(child, childAutomationCalls)
    );
    const rootAutomationRan = await Bun.file(rootAutomationMarker).exists();
    checks.push({
      ok: !rootAutomationRan,
      line: `implement root: no automation action ran (${rootAutomationRan ? "marker present" : "no marker"})`,
    });
    const childAutomationRan = await Bun.file(childAutomationMarker).exists();
    checks.push({
      ok: !childAutomationRan,
      line: `implement child: no automation action ran (${childAutomationRan ? "marker present" : "no marker"})`,
    });
    const psychoscriptRan = await Bun.file(psychoscriptMarker).exists();
    checks.push({
      ok: psychoscriptRan,
      line: `implement: Psychoscript plugin fixture loads (${psychoscriptRan ? "marker present" : "DID NOT LOAD"})`,
    });
    checks.push({
      ok: state.unexpected.length === 0,
      line:
        state.unexpected.length === 0
          ? "implement: only the expected root and child sessions reached the model"
          : `implement: unexpected session reached the model (${state.unexpected[0]})`,
    });
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
  return checks;
}

async function main(): Promise<number> {
  const checks = [...(await probeReviewConfig()), ...(await probeImplementDepth())];
  for (const { ok, line } of checks) console.log(`${ok ? "ok  " : "FAIL"} ${line}`);
  const failures = checks.filter((check) => !check.ok).length;
  if (failures > 0) {
    console.error(`agent spawn probe: ${failures}/${checks.length} check(s) failed against the OpenCode binary`);
    return 1;
  }
  console.log(`agent spawn probe: ${checks.length}/${checks.length} checks pass against the installed OpenCode binary`);
  return 0;
}

process.exit(await main());
