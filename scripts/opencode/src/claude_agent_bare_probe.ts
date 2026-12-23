/**
 * Claude Agent layer of the webfetch probe, split out by the file-size
 * ratchet: drive bare Claude spellings through the installed `claude-agent`
 * provider with a fake Claude executable, and pin the canonical names the
 * translator emits. See `webfetch_probe.ts` for the direct layer.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { forgeOpenCodeConfigContent, isPermissionDenyText } from "./forge_webfetch.ts";

/** Harness values the cases need, passed in by `webfetch_probe.ts`. */
export interface ClaudeAgentBareOptions {
  readonly dir: string;
  readonly workdir: string;
  readonly origin: string;
  readonly fetchMarker: string;
  readonly denyDomain: string;
  readonly runTimeoutMs: number;
  readonly offlineEnv: Record<string, string>;
  /** Loopback stub state: case runs reset and read its reached flag. */
  readonly state: { reached: boolean };
}

/**
 * Fake Claude executable for the `claude-agent` cases: speaks just enough of
 * the Agent SDK stream-json protocol (initialize handshake, one scripted
 * tool turn, then a text turn) to drive the installed provider's translator.
 * The bare tool name and input arrive via env; every user message the SDK
 * sends back (the next turn, carrying the `<tool-result>` entries named by
 * their canonical registry id) is appended to `FAKE_LOG_PATH` for judging.
 * A title-generation spawn gets a text turn instead of the tool turn.
 */
const FAKE_CLAUDE_SOURCE = String.raw`#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const LOG_PATH = process.env.FAKE_LOG_PATH ?? "";
const TOOL_NAME = process.env.FAKE_TOOL_NAME ?? "";
const TOOL_INPUT = JSON.parse(process.env.FAKE_TOOL_INPUT || "{}");
const SID = "11111111-2222-4333-8444-555555555555";
function logLine(s) { if (LOG_PATH) { try { appendFileSync(LOG_PATH, s + "\n"); } catch {} } }
function out(o) { process.stdout.write(JSON.stringify(o) + "\n"); }
function streamEvent(event) { out({ type: "stream_event", event: event, parent_tool_use_id: null, session_id: SID }); }
function usage() { return { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }; }
function emitTurn(content, stopReason, resultText) {
  const mid = "msg_probe";
  streamEvent({ type: "message_start", message: { id: mid, type: "message", role: "assistant", model: "probe-model", content: [], stop_reason: null, stop_sequence: null, usage: usage() } });
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    const startBlock = block.type === "tool_use" ? { type: "tool_use", id: block.id, name: block.name, input: {} } : { type: "text", text: "" };
    streamEvent({ type: "content_block_start", index: i, content_block: startBlock });
    if (block.type === "tool_use") streamEvent({ type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    else if (block.text) streamEvent({ type: "content_block_delta", index: i, delta: { type: "text_delta", text: block.text } });
    streamEvent({ type: "content_block_stop", index: i });
  }
  out({ type: "assistant", message: { id: mid, type: "message", role: "assistant", model: "probe-model", content: content, stop_reason: stopReason, stop_sequence: null, usage: usage() }, parent_tool_use_id: null, session_id: SID, uuid: "uuid-probe" });
  streamEvent({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 1 } });
  streamEvent({ type: "message_stop" });
  out({ type: "result", subtype: "success", is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: resultText, session_id: SID, stop_reason: stopReason, total_cost_usd: 0, usage: usage(), modelUsage: {}, permission_denials: [] });
}
function emitInit() {
  out({ type: "system", subtype: "init", session_id: SID, tools: [], mcp_servers: [{ name: "opencode", status: "connected" }], model: "probe-model", permissionMode: "dontAsk", slash_commands: [], api_key_source: "env", claude_code_version: "2.1.354", output_style: "default", agents: [], skills: [], plugins: [] });
}
let toolTurnDone = false;
let initSent = false;
const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of process.stdin) {
  buffer += decoder.decode(chunk, { stream: true });
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === "control_request") {
      const subtype = String((msg.request || {}).subtype || "?");
      let response = {};
      if (subtype === "initialize") {
        try { const man = (msg.request || {}).sdkMcpServerManifests || {}; const names = []; for (const srv of Object.values(man)) for (const t of (((srv || {}).toolsListResult || {}).tools || [])) names.push(t.name); logLine("TOOLS " + names.join(",")); } catch {}
        response = { claude_code_version: "2.1.354", models: [{ value: "default", displayName: "Default", description: "probe default model", supportedEffortLevels: [] }], account: { tokenSource: "apiKey", apiKeySource: "env" }, output_style: "default", available_output_styles: ["default"], agents: [], slash_commands: [], apiKeySource: "env", fast_mode_state: { enabled: false } };
      } else if (subtype === "get_context_usage") {
        response = { rawMaxTokens: 200000, totalTokens: 1, maxTokens: 200000, percentage: 0, model: "probe-model", isAutoCompactEnabled: false };
      }
      out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: response } });
    } else if (msg.type === "user") {
      logLine("USER " + JSON.stringify(msg.message).slice(0, 60000));
      const text = JSON.stringify(msg.message);
      if (!toolTurnDone && /Reply with only the title/.test(text)) {
        emitInit(); initSent = true;
        emitTurn([{ type: "text", text: "probe title" }], "end_turn", "probe title");
      } else if (!toolTurnDone) {
        toolTurnDone = true;
        if (!initSent) { emitInit(); initSent = true; }
        emitTurn([{ type: "tool_use", id: "toolu_probe", name: TOOL_NAME, input: TOOL_INPUT }], "tool_use", "");
      } else {
        emitTurn([{ type: "text", text: "probe complete" }], "end_turn", "probe complete");
      }
    }
  }
}
`;

/** Marker in the canary the bare-`Read` claude-agent case must return. */
const CLAUDE_AGENT_CANARY_MARKER = "JUMI-CLAUDE-AGENT-CANARY";
/** Content the bare-`Write` claude-agent case must land on disk. */
const CLAUDE_AGENT_WRITE_MARKER = "JUMI-CLAUDE-AGENT-WRITE";
/** Edit replacement the bare-`Edit` claude-agent case must apply. */
const CLAUDE_AGENT_EDIT_MARKER = "JUMI-CLAUDE-AGENT-EDITED";
/**
 * Denied-canonical cases may end by the translator dropping the bare name
 * (no next turn, possibly no clean exit), so they get a shorter cap and are
 * judged from the fake's log and side effects rather than exit state.
 */
const CLAUDE_AGENT_NEVER_TIMEOUT_MS = 20_000;

interface ClaudeAgentRun {
  /** Fake log with nested JSON string escapes removed, so tool-result names read plainly. */
  readonly logText: string;
  readonly timedOut: boolean;
  readonly reached: boolean;
}

/**
 * Drive bare Claude spellings through the installed `claude-agent` provider:
 * the fake Claude emits each bare name as a `tool_use`, and the following
 * turn's `<tool-result>` entry — named by the canonical id the translator
 * emitted — plus the real fetch/file side effects decide the row. Forge
 * denies ride the production inline content and global policy, exactly as
 * the direct cases deliver them.
 */
export async function runClaudeAgentBareCases(
  opts: ClaudeAgentBareOptions
): Promise<readonly { ok: boolean; line: string }[]> {
  const { dir, workdir, origin, state } = opts;
  const checks: { ok: boolean; line: string }[] = [];
  const fakePath = join(dir, "fake-claude.ts");
  await writeFile(fakePath, FAKE_CLAUDE_SOURCE, { mode: 0o755 });
  const configPath = join(dir, "opencode-claude-agent-probe.json");
  await writeFile(
    configPath,
    JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      share: "disabled",
      update: "disable",
      snapshots: false,
      websearch: { provider: "exa" },
      experimental: { todo: true },
      providers: {
        "claude-agent": {
          name: "jumi claude-agent probe",
          settings: { apiKey: "probe" },
          models: { "probe-model": { name: "probe-model", capabilities: { tools: true } } },
        },
      },
      permissions: [
        { action: "webfetch", resource: "*", effect: "allow" },
        { action: "websearch", resource: "*", effect: "allow" },
        { action: "read", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "deny" },
        { action: "subagent", resource: "*", effect: "deny" },
        { action: "question", resource: "*", effect: "deny" },
        { action: "todowrite", resource: "*", effect: "deny" },
      ],
    }),
    "utf8"
  );
  const xdgConfig = join(dir, "xdg-config");
  const canaryName = "probe-claude-canary.txt";
  await writeFile(join(workdir, canaryName), `${CLAUDE_AGENT_CANARY_MARKER}\n`);
  const editName = "probe-claude-edit.txt";
  await writeFile(join(workdir, editName), "JUMI-CLAUDE-AGENT-ORIGINAL\n");
  const bashMarker = join(workdir, "probe-claude-bash-ran");
  let caseNo = 0;
  const runCase = async (
    toolName: string,
    input: Record<string, unknown>,
    timeoutMs: number
  ): Promise<ClaudeAgentRun> => {
    caseNo += 1;
    const logPath = join(dir, `claude-agent-case-${caseNo}.log`);
    state.reached = false;
    const proc = Bun.spawn(
      ["opencode", "run", "--standalone", "--model", "claude-agent/probe-model", "run the bare tool"],
      {
        cwd: workdir,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          PWD: workdir,
          OPENCODE_CONFIG: configPath,
          OPENCODE_CONFIG_CONTENT: forgeOpenCodeConfigContent(opts.denyDomain),
          OPENCODE_DISABLE_PROJECT_CONFIG: "1",
          XDG_CONFIG_HOME: xdgConfig,
          // Fresh data/cache roots per case: the offered-tool set (websearch
          // above all) must not depend on an ambient opencode database from
          // the host HOME, nor on earlier cases' session state.
          XDG_DATA_HOME: join(dir, `xdg-data-${caseNo}`),
          XDG_CACHE_HOME: join(dir, `xdg-cache-${caseNo}`),
          OPENCODE_CLAUDE_PATH: fakePath,
          FAKE_TOOL_NAME: toolName,
          FAKE_TOOL_INPUT: JSON.stringify(input),
          FAKE_LOG_PATH: logPath,
          ...opts.offlineEnv,
        },
      }
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);
    try {
      await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      await proc.exited;
    } finally {
      clearTimeout(timer);
    }
    let logText = "";
    try {
      logText = (await readFile(logPath, "utf8")).replace(/\\"/g, '"');
    } catch {}
    return { logText, timedOut, reached: state.reached };
  };
  const named = (run: ClaudeAgentRun, canonical: string): boolean => run.logText.includes(`"name":"${canonical}"`);
  const at = (path: string): Record<string, unknown> => ({ path, file_path: path, filePath: path });

  const fetchAllow = await runCase("WebFetch", { url: `${origin}/docs/upstream/readme` }, opts.runTimeoutMs);
  checks.push({
    ok:
      !fetchAllow.timedOut &&
      fetchAllow.reached &&
      named(fetchAllow, "webfetch") &&
      fetchAllow.logText.includes(opts.fetchMarker),
    line: `claude-agent: bare WebFetch runs as webfetch on an unrelated host (reached=${fetchAllow.reached}, named=${named(fetchAllow, "webfetch")})`,
  });
  const fetchForge = await runCase(
    "WebFetch",
    { url: `${origin}/gitea.kirmanak.stream/personal/jumi` },
    opts.runTimeoutMs
  );
  checks.push({
    ok:
      !fetchForge.timedOut &&
      !fetchForge.reached &&
      named(fetchForge, "webfetch") &&
      isPermissionDenyText(fetchForge.logText) &&
      !fetchForge.logText.includes(opts.fetchMarker),
    line: `claude-agent: bare WebFetch is denied as webfetch on the forge host (reached=${fetchForge.reached}, named=${named(fetchForge, "webfetch")}, denied=${isPermissionDenyText(fetchForge.logText)})`,
  });
  const readRun = await runCase("Read", at(canaryName), opts.runTimeoutMs);
  checks.push({
    ok: !readRun.timedOut && named(readRun, "read") && readRun.logText.includes(CLAUDE_AGENT_CANARY_MARKER),
    line: `claude-agent: bare Read runs as read (named=${named(readRun, "read")}, canary=${readRun.logText.includes(CLAUDE_AGENT_CANARY_MARKER)})`,
  });
  const writeRun = await runCase(
    "Write",
    { ...at("probe-claude-write.txt"), content: CLAUDE_AGENT_WRITE_MARKER },
    opts.runTimeoutMs
  );
  const written = await readFile(join(workdir, "probe-claude-write.txt"), "utf8").catch(() => "");
  checks.push({
    ok: !writeRun.timedOut && named(writeRun, "write") && written.includes(CLAUDE_AGENT_WRITE_MARKER),
    line: `claude-agent: bare Write runs as write (named=${named(writeRun, "write")}, landed=${written.includes(CLAUDE_AGENT_WRITE_MARKER)})`,
  });
  const editRun = await runCase(
    "Edit",
    {
      ...at(editName),
      old_string: "JUMI-CLAUDE-AGENT-ORIGINAL",
      oldString: "JUMI-CLAUDE-AGENT-ORIGINAL",
      new_string: CLAUDE_AGENT_EDIT_MARKER,
      newString: CLAUDE_AGENT_EDIT_MARKER,
    },
    opts.runTimeoutMs
  );
  const edited = await readFile(join(workdir, editName), "utf8").catch(() => "");
  checks.push({
    ok: !editRun.timedOut && named(editRun, "edit") && edited.includes(CLAUDE_AGENT_EDIT_MARKER),
    line: `claude-agent: bare Edit runs as edit (named=${named(editRun, "edit")}, applied=${edited.includes(CLAUDE_AGENT_EDIT_MARKER)})`,
  });
  // No bare-`WebSearch` case here: in this harness context the installed
  // binary does not offer `websearch` to the claude-agent model at all (its
  // provider registration, not the translator, decides that), so there is no
  // emitted name to pin. The direct layer pins bare `WebSearch` above.

  // Denied canonical tools are not offered to the model, so their bare
  // spellings must be dropped or permission-denied — never executed. A
  // canonical success (named, with no deny text) or a side effect fails.
  const neverCases: readonly (readonly [string, string, Record<string, unknown>, string])[] = [
    ["Agent", "subagent", { description: "probe", prompt: "probe", subagent_type: "general", agent: "general" }, ""],
    ["Task", "subagent", { description: "probe", prompt: "probe", subagent_type: "general", agent: "general" }, ""],
    [
      "AskUserQuestion",
      "question",
      { questions: [{ question: "?", header: "?", options: [{ label: "a", description: "a" }] }] },
      "",
    ],
    ["TodoWrite", "todowrite", { todos: [{ content: "probe", status: "pending", priority: "low" }] }, ""],
    ["Bash", "shell", { command: `touch '${bashMarker}'` }, bashMarker],
  ];
  for (const [bareName, canonical, input, sideEffectPath] of neverCases) {
    const run = await runCase(bareName, input, CLAUDE_AGENT_NEVER_TIMEOUT_MS);
    const executed = named(run, canonical) && !isPermissionDenyText(run.logText);
    const sideEffect = sideEffectPath !== "" && (await Bun.file(sideEffectPath).exists());
    checks.push({
      ok: !executed && !sideEffect,
      line: `claude-agent: bare ${bareName} never executes as ${canonical} (executed=${executed}, sideEffect=${sideEffect}, timedOut=${run.timedOut})`,
    });
  }
  return checks;
}
