/**
 * Shared helpers for the board's server-side proxies
 * (`board_device_login.ts`, `board_sol_signin.ts`).
 *
 * Each proxy forwards the edge identity headers to one fixed internal target,
 * refuses redirects, bounds the hop with a timeout and a byte cap, and
 * returns uncached JSON. Keeping the hop policy here leaves one edit site for
 * the next timeout, byte-cap, forwarded-header, or redirect change.
 */

import { isAllowedBoardOrigin } from "./board.ts";

export type BoardProxyFetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export function boardJson(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function forwardedEdgeHeaders(request: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of [
    "x-forwarded-user",
    "x-forwarded-email",
    "x-auth-request-user",
    "x-remote-user",
    "x-forwarded-proto",
    "x-forwarded-host",
    "origin",
  ]) {
    const value = request.headers.get(name);
    if (value != null && value !== "") out[name] = value;
  }
  return out;
}

export async function readCappedJson(response: Response, maxBytes: number, label: string): Promise<unknown> {
  const declared = response.headers?.get("content-length");
  if (declared != null) {
    const n = Number.parseInt(declared, 10);
    if (Number.isFinite(n) && n > maxBytes) throw new Error(`${label} body too large`);
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) throw new Error(`${label} body too large`);
    return JSON.parse(text) as unknown;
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
      throw new Error(`${label} body too large`);
    }
    chunks.push(value);
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))) as unknown;
}

export async function readBoundedBody(request: Request, maxBytes: number): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared != null) {
    const n = Number.parseInt(declared, 10);
    if (Number.isFinite(n) && n > maxBytes) throw new Error("payload too large");
  }
  const reader = request.body?.getReader();
  if (!reader) {
    const text = await request.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) throw new Error("payload too large");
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
      throw new Error("payload too large");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export async function fetchBoardHop(
  target: string,
  request: Request,
  init: RequestInit,
  fetchFn: BoardProxyFetchFn,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(target, {
      ...init,
      headers: { ...forwardedEdgeHeaders(request), ...(init.headers as Record<string, string> | undefined) },
      signal: controller.signal,
      redirect: "error",
    });
  } finally {
    clearTimeout(timer);
  }
}

export interface BoardJsonWritePolicy {
  /** Error text when Content-Type is not application/json. */
  invalidContentTypeError: string;
  /** Require a present Origin header, not only a matching one when present. */
  requireOrigin: boolean;
}

/**
 * Same-origin and Content-Type guard shared by board JSON writes. Returns
 * the rejection response when the request may not proceed, otherwise
 * undefined.
 */
export function checkBoardJsonWrite(request: Request, policy: BoardJsonWritePolicy): Response | undefined {
  const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") return boardJson(400, { error: policy.invalidContentTypeError });
  const origin = request.headers.get("origin");
  if (policy.requireOrigin && (origin == null || origin.trim() === "")) {
    return boardJson(403, { error: "forbidden" });
  }
  if (!isAllowedBoardOrigin(request)) return boardJson(403, { error: "forbidden" });
  return undefined;
}
