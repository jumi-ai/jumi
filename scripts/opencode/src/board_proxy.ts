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
import { BodyTooLargeError, readBoundedText } from "./http_cap.ts";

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
  let text: string;
  try {
    text = await readBoundedText(response, maxBytes);
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw new Error(`${label} body too large`);
    throw err;
  }
  return JSON.parse(text) as unknown;
}

export async function readBoundedBody(request: Request, maxBytes: number): Promise<string> {
  try {
    return await readBoundedText(request, maxBytes);
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw new Error("payload too large");
    throw err;
  }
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
