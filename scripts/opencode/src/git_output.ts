/**
 * Shared Git stdout decoding.
 *
 * Ordinary text commands keep the historical trimmed, lossy UTF-8 stdout
 * contract. Commands that return NUL-delimited path records (`-z`) need a
 * lossless, byte-exact decode: no trimming of significant whitespace, a
 * preserved leading BOM, and an error for invalid UTF-8 bytes instead of a
 * replacement character that could compare equal to a real filename.
 */

export async function readReaderBytes(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

export function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return readReaderBytes(stream.getReader());
}

export function decodeGitText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes).trim();
}

export function decodeGitExactPaths(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("git output cannot be represented losslessly as UTF-8 path records");
  }
}

export function wantsExactPathOutput(args: readonly string[]): boolean {
  return args.includes("-z") || args.includes("--null");
}
