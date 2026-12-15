/**
 * Router-side proxy for control's Sol sign-in (Sign in with ChatGPT plan).
 *
 * Fixed target `control:3010`: no selectable host, no peer forwarding, and no
 * device code. The actor always comes from the forwarded edge identity headers
 * on both hops; writes require bounded JSON POSTs with a present Origin that
 * matches the public board origin. The pasted callback URL travels only in the
 * POST body to control and is never fetched, stored, or logged here.
 */

import { boardUsername, isAllowedBoardOrigin } from "./board.ts";
import { errorMessage } from "./util/error.ts";

const SOL_CONTROL_HOST = "control";
const SOL_CONTROL_PORT = 3010;

export const SOL_SIGNIN_BOARD_STATUS_PATH = "/api/board/sol-signin/status";
export const SOL_SIGNIN_BOARD_START_PATH = "/api/board/sol-signin/start";
export const SOL_SIGNIN_BOARD_CANCEL_PATH = "/api/board/sol-signin/cancel";
export const SOL_SIGNIN_BOARD_FINISH_PATH = "/api/board/sol-signin/finish";

// Keep in sync with `src/sol_signin.ts`.
const CONTROL_STATUS_PATH = "/api/sol-signin/status";
const CONTROL_START_PATH = "/api/sol-signin/start";
const CONTROL_CANCEL_PATH = "/api/sol-signin/cancel";
const CONTROL_FINISH_PATH = "/api/sol-signin/finish";

const SOL_PROXY_TIMEOUT_MS = 5_000;
const SOL_PROXY_MAX_BYTES = 1_048_576;
const SOL_BODY_MAX_BYTES = 16_384;
const SOL_CALLBACK_URL_MAX_LENGTH = 8_192;

type BoardSolFetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface SolSigninProxyDeps {
  fetchFn?: BoardSolFetchFn;
  timeoutMs?: number;
  logger?: (message: string) => void;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function asSafeString(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || hasControlChars(trimmed)) return undefined;
  return trimmed.slice(0, max);
}

function asSafeCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!/^[a-z0-9_]{1,64}$/.test(trimmed)) return undefined;
  return trimmed;
}

function asSafeUrl(value: unknown): string | undefined {
  const trimmed = asSafeString(value, 2048);
  if (!trimmed || !/^https?:\/\/[^\s"'<>]+$/i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  return trimmed;
}

function asLoopbackRedirect(value: unknown): string | undefined {
  const trimmed = asSafeString(value, 2048);
  if (!trimmed) return undefined;
  if (!/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/.test(trimmed)) return undefined;
  const port = Number.parseInt(trimmed.split(":")[2]?.split("/")[0] ?? "", 10);
  if (!Number.isFinite(port) || port < 1 || port > 65_535) return undefined;
  return trimmed;
}

function forwardedHeaders(request: Request): Record<string, string> {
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

async function readCappedJson(response: Response, maxBytes: number): Promise<unknown> {
  const declared = response.headers?.get("content-length");
  if (declared != null) {
    const n = Number.parseInt(declared, 10);
    if (Number.isFinite(n) && n > maxBytes) throw new Error("control body too large");
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) throw new Error("control body too large");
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
      throw new Error("control body too large");
    }
    chunks.push(value);
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))) as unknown;
}

async function readBoundedBody(request: Request, maxBytes: number): Promise<string> {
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

async function fetchControl(
  path: string,
  request: Request,
  init: RequestInit,
  fetchFn: BoardSolFetchFn,
  timeoutMs: number
): Promise<Response> {
  const target = `http://${SOL_CONTROL_HOST}:${SOL_CONTROL_PORT}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(target, {
      ...init,
      headers: { ...forwardedHeaders(request), ...(init.headers as Record<string, string> | undefined) },
      signal: controller.signal,
      redirect: "error",
    });
  } finally {
    clearTimeout(timer);
  }
}

function sanitizeGrant(value: unknown): Record<string, unknown> {
  const rec = isObject(value) ? value : {};
  const stateRaw = typeof rec.state === "string" ? rec.state : "missing";
  const state =
    stateRaw === "saved" || stateRaw === "reauthorization_required" || stateRaw === "missing" ? stateRaw : "missing";
  const reason = asSafeCode(rec.reason);
  return {
    state,
    saved: rec.saved === true,
    pending: rec.pending === true,
    bearerPublished: rec.bearerPublished === true,
    ...(reason ? { reason } : {}),
  };
}

function sanitizeAttempt(value: unknown): Record<string, unknown> {
  const rec = isObject(value) ? value : {};
  const raw = typeof rec.state === "string" ? rec.state : "idle";
  const allowed = new Set([
    "idle",
    "waiting",
    "finishing",
    "saved",
    "failed",
    "denied",
    "expired",
    "cancelled",
    "busy",
  ]);
  const state = allowed.has(raw) ? raw : "idle";
  const out: Record<string, unknown> = { state };
  if (state === "waiting") {
    const url = asSafeUrl(rec.url);
    if (url) out.url = url;
    const redirectUri = asLoopbackRedirect(rec.redirectUri);
    if (redirectUri) out.redirectUri = redirectUri;
    if (typeof rec.expiresAt === "number" && Number.isFinite(rec.expiresAt)) out.expiresAt = rec.expiresAt;
  } else if (state === "finishing") {
    if (typeof rec.expiresAt === "number" && Number.isFinite(rec.expiresAt)) out.expiresAt = rec.expiresAt;
  } else if (state === "idle" || state === "busy") {
    if (rec.retryAvailable === true) out.retryAvailable = true;
    if (typeof rec.expiresAt === "number" && Number.isFinite(rec.expiresAt)) out.expiresAt = rec.expiresAt;
  } else {
    const code = asSafeCode(rec.code);
    if (code) out.code = code;
    const message = asSafeString(rec.message, 300);
    if (message) out.message = message;
  }
  return out;
}

function sanitizeSolSigninStatus(value: unknown): Record<string, unknown> | undefined {
  if (!isObject(value)) return undefined;
  const out: Record<string, unknown> = {
    ok: true,
    target: "control",
    available: value.available !== false,
    enabled: value.enabled === true,
    grant: sanitizeGrant(value.grant),
    attempt: sanitizeAttempt(value.attempt),
    canStart: value.canStart === true,
  };
  const blocked = asSafeCode(value.startBlockedReason);
  if (blocked) out.startBlockedReason = blocked;
  return out;
}

function sanitizeStart(value: unknown): Record<string, unknown> | undefined {
  if (!isObject(value) || value.state !== "waiting") return undefined;
  const url = asSafeUrl(value.url);
  const redirectUri = asLoopbackRedirect(value.redirectUri);
  if (!url || !redirectUri) return undefined;
  if (typeof value.expiresAt !== "number" || !Number.isFinite(value.expiresAt)) return undefined;
  return {
    ok: true,
    target: "control",
    state: "waiting",
    url,
    redirectUri,
    expiresAt: value.expiresAt,
  };
}

function sanitizeControlError(value: unknown): Record<string, unknown> {
  const rec = isObject(value) ? value : {};
  const out: Record<string, unknown> = {};
  if (rec.ok === false) out.ok = false;
  const error = asSafeString(rec.error, 300);
  if (error) out.error = error;
  const code = asSafeCode(rec.code);
  if (code) out.code = code;
  const stateRaw = typeof rec.state === "string" ? rec.state : "";
  if (stateRaw === "busy" || stateRaw === "finishing" || stateRaw === "failed" || stateRaw === "denied") {
    out.state = stateRaw;
  }
  return out;
}

function unreachable(): Response {
  return json(502, { error: "control unavailable", code: "unreachable", available: false });
}

export async function handleSolSigninStatus(request: Request, deps: SolSigninProxyDeps = {}): Promise<Response> {
  const logger = deps.logger ?? ((message: string) => console.log(`[board] ${message}`));
  const actor = boardUsername(request) ?? "";
  if (!actor) return json(401, { error: "missing edge identity" });
  if (request.method !== "GET") return json(405, { error: "method not allowed" });
  const url = new URL(request.url);
  if (url.search !== "" && url.search !== "?") {
    return json(400, { error: "invalid target", code: "invalid_target" });
  }
  const fetchFn = deps.fetchFn ?? fetch;
  const timeoutMs = deps.timeoutMs ?? SOL_PROXY_TIMEOUT_MS;
  let response: Response;
  try {
    response = await fetchControl(
      CONTROL_STATUS_PATH,
      request,
      { method: "GET", headers: { Accept: "application/json" } },
      fetchFn,
      timeoutMs
    );
  } catch (err) {
    logger(`sol sign-in status unavailable actor=${actor}: ${errorMessage(err)}`);
    return unreachable();
  }
  if (response.status >= 300 && response.status < 400) return unreachable();
  let parsed: unknown;
  try {
    parsed = await readCappedJson(response, SOL_PROXY_MAX_BYTES);
  } catch {
    return unreachable();
  }
  if (response.status === 500 && isObject(parsed) && parsed.code === "storage_error") {
    return json(500, { error: "Sol grant storage error", code: "storage_error" });
  }
  if (!response.ok) return unreachable();
  const status = sanitizeSolSigninStatus(parsed);
  if (!status) return unreachable();
  return json(200, status);
}

async function handleSolSigninWrite(
  request: Request,
  kind: "start" | "cancel" | "finish",
  deps: SolSigninProxyDeps
): Promise<Response> {
  const logger = deps.logger ?? ((message: string) => console.log(`[board] ${message}`));
  const actor = boardUsername(request) ?? "";
  if (!actor) return json(401, { error: "missing edge identity" });
  if (request.method !== "POST") return json(405, { error: "method not allowed" });
  const url = new URL(request.url);
  if (url.search !== "" && url.search !== "?") {
    return json(400, { error: "invalid target", code: "invalid_target" });
  }
  const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") return json(400, { error: "invalid Sol sign-in payload" });
  const origin = request.headers.get("origin");
  if (origin == null || origin.trim() === "" || !isAllowedBoardOrigin(request)) {
    return json(403, { error: "forbidden" });
  }
  let text: string;
  try {
    text = await readBoundedBody(request, SOL_BODY_MAX_BYTES);
  } catch (err) {
    if (errorMessage(err) === "payload too large") {
      return json(413, { error: "Sol sign-in payload too large", code: "payload_too_large" });
    }
    return json(400, { error: "invalid Sol sign-in payload" });
  }
  let body: unknown;
  try {
    body = text.trim() === "" ? {} : (JSON.parse(text) as unknown);
  } catch {
    return json(400, { error: "invalid JSON" });
  }
  if (!isObject(body)) return json(400, { error: "invalid Sol sign-in payload" });
  let forwardBody: Record<string, unknown> = {};
  if (kind === "finish") {
    const keys = Object.keys(body);
    if (keys.length !== 1 || keys[0] !== "url" || typeof body.url !== "string") {
      return json(400, { error: "invalid Sol sign-in payload" });
    }
    const callbackUrl = body.url.trim();
    if (callbackUrl === "" || callbackUrl.length > SOL_CALLBACK_URL_MAX_LENGTH) {
      return json(400, { error: "Callback URL is invalid", code: "invalid_callback" });
    }
    forwardBody = { url: callbackUrl };
  } else if (Object.keys(body).length !== 0) {
    return json(400, { error: "invalid Sol sign-in payload" });
  }
  const fetchFn = deps.fetchFn ?? fetch;
  const timeoutMs = deps.timeoutMs ?? SOL_PROXY_TIMEOUT_MS;
  const controlPath =
    kind === "start" ? CONTROL_START_PATH : kind === "cancel" ? CONTROL_CANCEL_PATH : CONTROL_FINISH_PATH;
  let response: Response;
  try {
    response = await fetchControl(
      controlPath,
      request,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(forwardBody),
      },
      fetchFn,
      timeoutMs
    );
  } catch (err) {
    logger(`sol sign-in ${kind} unavailable actor=${actor}: ${errorMessage(err)}`);
    return unreachable();
  }
  if (response.status >= 300 && response.status < 400) return unreachable();
  let parsed: unknown;
  try {
    parsed = await readCappedJson(response, SOL_PROXY_MAX_BYTES);
  } catch {
    return unreachable();
  }
  if (response.status === 202 && kind === "finish") {
    if (isObject(parsed) && parsed.state === "finishing") {
      return json(202, { ok: true, state: "finishing" });
    }
    return unreachable();
  }
  if (response.ok && kind === "start") {
    const started = sanitizeStart(parsed);
    if (!started) return unreachable();
    return json(200, started);
  }
  if (response.ok && kind === "cancel") {
    if (isObject(parsed) && parsed.state === "cancelled") return json(200, { ok: true, state: "cancelled" });
    return unreachable();
  }
  if (!response.ok) {
    if (response.status === 500 && isObject(parsed) && parsed.code === "storage_error") {
      return json(500, { error: "Sol grant storage error", code: "storage_error" });
    }
    if (response.status === 400 || response.status === 403 || response.status === 409 || response.status === 413) {
      return json(response.status, sanitizeControlError(parsed));
    }
    return unreachable();
  }
  return unreachable();
}

export async function handleSolSigninStart(request: Request, deps: SolSigninProxyDeps = {}): Promise<Response> {
  return handleSolSigninWrite(request, "start", deps);
}

export async function handleSolSigninCancel(request: Request, deps: SolSigninProxyDeps = {}): Promise<Response> {
  return handleSolSigninWrite(request, "cancel", deps);
}

export async function handleSolSigninFinish(request: Request, deps: SolSigninProxyDeps = {}): Promise<Response> {
  return handleSolSigninWrite(request, "finish", deps);
}
