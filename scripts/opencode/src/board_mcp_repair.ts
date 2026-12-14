/**
 * Board MCP `repair_recovery` tool registration.
 *
 * Split from `board_mcp.ts` to keep the file-size ratchet green. Registers
 * the local-factory repair tool (same result object as
 * `POST /api/board/repair-recovery`, actor `board-mcp`, no peer hop).
 */

import { z } from "zod";
import { errorMessage } from "./util/error.ts";
import { redactGitSecrets } from "./workspace.ts";

/** MCP tool that performs the same repair as `POST /api/board/repair-recovery`, local factory only. */
export const BOARD_MCP_REPAIR_TOOL_NAME = "repair_recovery";

function mcpResult(text: string): { content: Array<{ type: "text"; text: string }>; isError?: undefined } {
  return { content: [{ type: "text", text }] };
}

function mcpError(text: string): { content: Array<{ type: "text"; text: string }>; isError: boolean } {
  return { content: [{ type: "text", text }], isError: true };
}

/** Register `repair_recovery` on an already-created MCP server. */
export function registerMcpRepairTool(
  server: {
    // biome-ignore lint/suspicious/noExplicitAny: MCP server type lives in board_mcp.ts; any avoids a second import.
    registerTool: (...args: any[]) => void;
  },
  deps: {
    forge: string;
    secrets: Array<string | undefined>;
    logger: (message: string) => void;
    runRepair?: () => Promise<Response>;
  }
): void {
  const forge = deps.forge;
  const secrets = deps.secrets;
  const logger = deps.logger;
  const runRepair = deps.runRepair;
  const redact = (text: string): string => redactGitSecrets(text, secrets);
  server.registerTool(
    BOARD_MCP_REPAIR_TOOL_NAME,
    {
      description:
        "Hide this factory's recovery-board cards whose issue or PR is confirmed closed (same effect as POST /api/board/repair-recovery): checked / suppressed / skipped. Local factory only, nothing is queued and nothing is forwarded. The log actor is always board-mcp.",
      inputSchema: {
        forge: z.string().optional().describe("Must be absent or this factory; a peer forge is refused"),
      },
    },
    async (args: { forge?: string }) => {
      const started = Date.now();
      const forgeArg = typeof args.forge === "string" ? args.forge.trim() : "";
      const coords = forgeArg !== "" ? forgeArg : forge;
      const logLine = (code: string): string =>
        redact(`[board-mcp] tool=repair_recovery forge=${coords} result=${code} ms=${Date.now() - started}`);
      try {
        if (forgeArg !== "" && forgeArg.toLowerCase() !== forge.toLowerCase()) {
          logger(logLine("bad-request"));
          return mcpError(
            redact("peer forge repairs are not supported over MCP: configure one MCP server per factory")
          );
        }
        if (typeof runRepair !== "function") {
          logger(logLine("error"));
          return mcpError(redact("repair unavailable"));
        }
        const response = await runRepair();
        let payload: unknown = { error: "repair unavailable" };
        try {
          payload = await response.json();
        } catch {
          // Keep the fallback payload.
        }
        const rec = (payload ?? {}) as Record<string, unknown>;
        const code =
          typeof rec.code === "string" && rec.code.trim() !== "" ? rec.code : rec.ok === true ? "ok" : "error";
        logger(logLine(code));
        const text = redact(JSON.stringify(payload));
        if (response.status >= 200 && response.status < 300) return mcpResult(text);
        return mcpError(text);
      } catch (err) {
        logger(logLine("error"));
        return mcpError(redact(`repair unavailable: ${errorMessage(err)}`));
      }
    }
  );
}
