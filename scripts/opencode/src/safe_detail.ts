/**
 * Detail classification for publication failures that can reach a
 * rolling-issue hold report.
 *
 * Publication producers (release_publication.ts, release_receipt.ts,
 * gate_release_order.ts) throw `SafeDetailError` for every failure
 * whose message is fixed internal wording with validated echoes only
 * (safe SHA/version/digest echoes, status + byte counts, fixed
 * templates). The resume path trusts those messages verbatim — a
 * wording change in a producer needs no matching edit in the
 * consumer. Anything else caught at the boundary is raw error/remote
 * text (a thrown fetch, a bare JSON.parse SyntaxError quoting its
 * input, ...) and collapses to a byte count here; the raw text stays
 * in the run log on stderr at the catch site.
 */

export class SafeDetailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafeDetailError";
  }
}

/**
 * The reportable detail for a caught publication failure: a tagged
 * producer error survives with its fixed wording; any other error
 * collapses to `publication step failed (<N> bytes)` over the raw
 * message, so no unstructured remote text reaches the report.
 */
export function safeDetailFromError(error: unknown): string {
  if (error instanceof SafeDetailError) return error.message;
  const raw = (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, " ").trim();
  return `publication step failed (${new TextEncoder().encode(raw).byteLength} bytes)`;
}
