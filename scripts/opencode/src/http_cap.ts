/**
 * Bounded body reads shared by the router-side board handlers and control.
 *
 * Dependency-free so both the router and control bundles can import it.
 * Carries one content-length pre-check plus reader drain/cancel/cap loop;
 * callers map `BodyTooLargeError` to their own error type or response.
 */

export class BodyTooLargeError extends Error {
  constructor() {
    super("body too large");
    this.name = "BodyTooLargeError";
  }
}

interface BoundedSource {
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

export async function readBoundedText(source: BoundedSource, maxBytes: number): Promise<string> {
  const declared = source.headers.get("content-length");
  if (declared != null) {
    const n = Number.parseInt(declared, 10);
    if (Number.isFinite(n) && n > maxBytes) throw new BodyTooLargeError();
  }
  const reader = source.body?.getReader();
  if (!reader) {
    const text = await source.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) throw new BodyTooLargeError();
    return text;
  }
  const chunks: Uint8Array[] = [];
  let seen = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    seen += value.byteLength;
    if (seen > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
