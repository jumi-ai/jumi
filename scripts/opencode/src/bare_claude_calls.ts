/**
 * Shared bare-Claude spelling tables for the probes, built on the one name
 * list in `review_sandbox.ts` (`OPENCODE_BARE_CLAUDE_TOOLS`): each probe
 * filters the spellings it drives through its own rows and builds per-case
 * args here, so a new spelling lands in every probe at once.
 */
import { dirname } from "node:path";
import { OPENCODE_BARE_CLAUDE_TOOLS } from "./review_sandbox.ts";

/** One scripted bare-spelling call, structurally the spawn probe's call shape. */
export interface BareClaudeCall {
  readonly label: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly identifiers: readonly string[];
}

/** Per-spelling args for the review-plugin token rows (token path spellings side by side). */
export function bareClaudeTokenArgs(name: string, tokenPath: string): Record<string, unknown> {
  const at = { file_path: tokenPath, filePath: tokenPath, path: tokenPath };
  switch (name) {
    case "Grep":
      return { ...at, pattern: "JUMI-REVIEW-PLUGIN" };
    case "Glob":
      return { pattern: tokenPath, path: dirname(tokenPath) };
    case "List":
      return { path: dirname(tokenPath) };
    case "Agent":
      return { agent: "general", subagent_type: "general", description: "probe", prompt: "probe" };
    case "AskUserQuestion":
      return { questions: [{ question: "?", header: "?", options: [{ label: "a", description: "a" }] }] };
    case "TodoWrite":
      return { todos: [{ content: "probe", status: "pending", priority: "low" }] };
    case "Edit":
      return { ...at, old_string: "token", oldString: "token", new_string: "probe", newString: "probe" };
    case "Write":
      return { ...at, content: "probe" };
    default:
      return at;
  }
}

/** Per-spelling args for the bare-Claude canary rows (Claude and canonical arg spellings side by side). */
function bareClaudeArgs(name: string, file: string): Record<string, unknown> {
  const at = { file_path: file, path: file, filePath: file };
  switch (name) {
    case "Grep":
      return { ...at, pattern: "JUMI-BARE-PROBE" };
    case "Glob":
      return { pattern: file };
    case "List":
      return { path: "." };
    case "Edit":
      return { ...at, old_string: "JUMI-BARE-PROBE", oldString: "JUMI-BARE-PROBE", new_string: "x", newString: "x" };
    case "Write":
      return { ...at, content: "x" };
    case "WebSearch":
      return { query: "jumi probe" };
    case "Agent":
      return { agent: "general", subagent_type: "general", description: "probe", prompt: "probe" };
    case "AskUserQuestion":
      return { questions: [{ question: "?", header: "?", options: [{ label: "a", description: "a" }] }] };
    case "TodoWrite":
      return { todos: [{ content: "probe", status: "pending", priority: "low" }] };
    default:
      return at;
  }
}

/** Bare Claude spellings on a seeded canary, from the shared table: unknown or denied in review here
 * (canonical file tools are allowed by this config and guarded by the review-plugin probe); resolving
 * fails loud. Bare `Bash` is omitted (it tool-repairs to `shell`, covered wrapped there), `WebFetch`
 * has the webfetch probe's own rows, and `Task` rides `bareTaskCall`. */
export function bareClaudeDenyCalls(prefix: string, file: string): readonly BareClaudeCall[] {
  return OPENCODE_BARE_CLAUDE_TOOLS.filter((name) => name !== "Bash" && name !== "WebFetch" && name !== "Task").map(
    (tool) => ({ label: `${prefix}: bare ${tool}`, tool, args: bareClaudeArgs(tool, file), identifiers: [tool] })
  );
}

/**
 * Bare spellings the review-plugin case drives on the harness token plus the
 * names its checks assert, from the shared table: Bash wraps in its own
 * loop, WebFetch has the direct rows, WebSearch the shipped-config
 * search rows, and Task the agent-spawn probe's rows. Deriving both the
 * steps and the checks from this one list means a new spelling cannot be
 * sent by the case and silently skip its assertion (or the reverse).
 */
export const PLUGIN_BARE_CLAUDE_TOOLS: readonly string[] = OPENCODE_BARE_CLAUDE_TOOLS.filter(
  (name) => name !== "Bash" && name !== "WebFetch" && name !== "WebSearch" && name !== "Task"
);
