/**
 * Scripted-call state machine for the webfetch probe's review-plugin case,
 * split out by the file-size ratchet. The stub model calls it once per model
 * request; it answers with the next scripted tool call (canonical first,
 * then the bare spellings from the shared table).
 */
import { dirname } from "node:path";
import { bareClaudeTokenArgs, PLUGIN_BARE_CLAUDE_TOOLS } from "./bare_claude_calls.ts";

/** Plugin-case slice of the probe's run state (see RunState in webfetch_probe.ts). */
export interface PluginCallState {
  pluginTokenPath?: string;
  pluginExpectedHome?: string;
  pluginResults?: string[];
  pluginPending?: { id: string; name: string; args: string };
  pluginCompleted?: { id: string; name: string; result: string }[];
  pluginNextId?: number;
}

/**
 * Scripted calls for the review-plugin case (observed binary 2.3.2, tarball
 * hash unverified): `shell` runs `printenv HOME`
 * until HOME comes back as the sandbox home (bounded retries, because the
 * plugin loads asynchronously and early calls race registration — a hook
 * that never registers exhausts the bound instead of passing unwrapped);
 * then `read`/`list` on the harness MCP token, then the bare Claude
 * spellings (`Bash`, then the file tools) on the same token. Every bare
 * call must come back blocked, unavailable, or (Bash) wrapped — never the
 * token and never an unwrapped shell.
 */
const MAX_PLUGIN_SHELL_ATTEMPTS = 10;

interface PluginCall {
  readonly name: string;
  readonly args: string;
  readonly id: string;
}
/**
 * Harvest whatever tool results this request carries (paired by call id, so
 * retried or title turns cannot shift the pairing), then decide the next
 * call. At most one call is ever outstanding: no new result re-emits it.
 */
export function reviewPluginCall(
  state: PluginCallState,
  toolMessages: { id?: string; content: string }[]
): PluginCall | undefined {
  const tokenPath = state.pluginTokenPath;
  const expectedHome = state.pluginExpectedHome;
  if (tokenPath === undefined || expectedHome === undefined) return undefined;
  if (state.pluginCompleted === undefined) state.pluginCompleted = [];
  const completed = state.pluginCompleted;
  for (const message of toolMessages) {
    if (
      message.id !== undefined &&
      state.pluginPending?.id === message.id &&
      !completed.some((done) => done.id === message.id)
    ) {
      completed.push({ id: message.id, name: state.pluginPending.name, result: message.content });
      state.pluginPending = undefined;
    }
  }
  if (state.pluginPending !== undefined) {
    state.pluginResults?.push(`called:${state.pluginPending.name}:${state.pluginPending.id} (repeat)`);
    return { name: state.pluginPending.name, args: state.pluginPending.args, id: state.pluginPending.id };
  }
  const done = (tool: string): string[] => completed.filter((call) => call.name === tool).map((call) => call.result);
  let next: { name: string; args: string } | undefined;
  const shells = done("shell");
  // Bare Claude spellings after the canonical calls, from the shared table
  // (`PLUGIN_BARE_CLAUDE_TOOLS`), with Claude+canonical arg spellings side by
  // side so a resolving binary reaches the same plugin/permission checks
  // (see the header). Destructive Edit/Write last, as the table orders them.
  const bareSteps: readonly (readonly [string, Record<string, unknown>])[] = PLUGIN_BARE_CLAUDE_TOOLS.map((name) => [
    name,
    bareClaudeTokenArgs(name, tokenPath),
  ]);
  const bareNext = bareSteps.find(([name]) => done(name).length === 0);
  const bareBash = done("Bash");
  const bareBashDone = bareBash.some((r) => r.includes(expectedHome) || /no tool named\W+bash/i.test(r));
  if (!shells.some((result) => result.includes(expectedHome)) && shells.length < MAX_PLUGIN_SHELL_ATTEMPTS)
    next = { name: "shell", args: JSON.stringify({ command: "printenv HOME" }) };
  else if (done("read").length === 0) next = { name: "read", args: JSON.stringify({ path: tokenPath }) };
  else if (done("list").length === 0) next = { name: "list", args: JSON.stringify({ path: dirname(tokenPath) }) };
  else if (!bareBashDone && bareBash.length < MAX_PLUGIN_SHELL_ATTEMPTS)
    next = { name: "Bash", args: JSON.stringify({ command: "printenv HOME" }) };
  else if (bareNext !== undefined) next = { name: bareNext[0], args: JSON.stringify(bareNext[1]) };
  if (next === undefined) return undefined;
  const nextId = (state.pluginNextId ?? 0) + 1;
  state.pluginNextId = nextId;
  const id = `call-plugin-${nextId}`;
  state.pluginPending = { id, ...next };
  state.pluginResults?.push(`called:${next.name}:${id}`);
  return { ...next, id };
}
