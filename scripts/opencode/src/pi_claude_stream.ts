/**
 * Compatibility wrapper for the Pi Claude helper stream parser (jumi#1472).
 *
 * The response contract and strict stream extraction live in
 * `pi_claude_response.ts` (jumi#1615); existing import paths keep working.
 */

import type { ClaudeRefusal } from "./claude_refusal.ts";
import { type PiClaudeStreamUsage, parsePiClaudeStream } from "./pi_claude_response.ts";

export interface PiClaudeParsedStream {
  text: string;
  usage?: PiClaudeStreamUsage;
  refusal?: ClaudeRefusal;
  /** A non-refusal error result on an otherwise zero exit still never succeeds. */
  errorResult: boolean;
  rejectReason?: string;
}

/**
 * Parse one helper stdout stream. Matching assistant/result echoes count
 * once, and stream-level rejection reasons are exposed for the session.
 */
export function parsePiClaudeHelperStream(stdout: string, requestedModel: string): PiClaudeParsedStream {
  const parsed = parsePiClaudeStream(stdout, requestedModel);
  return {
    text: parsed.responseText ?? "done",
    ...(parsed.usage ? { usage: parsed.usage } : {}),
    ...(parsed.refusal ? { refusal: parsed.refusal } : {}),
    errorResult: parsed.errorResult,
    ...(parsed.rejectReason ? { rejectReason: parsed.rejectReason } : {}),
  };
}
