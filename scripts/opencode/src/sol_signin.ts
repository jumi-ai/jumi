/**
 * Control-side Sol sign-in (Sign in with ChatGPT OSS plan flow).
 *
 * The operator authorizes in a browser and pastes the loopback callback URL
 * back to the board. Control generates a fresh state, nonce, and S256 PKCE
 * verifier, persists a stable `ext_agent_host_id` for this ordinal, claims
 * one callback once, exchanges the code itself (never `dynamic_agent_client`),
 * verifies the ID token against the trusted OpenAI JWKS, and atomically saves
 * the verified grant for the Sol tick to publish.
 *
 * One in-memory attempt independent of Codex; pending state is discarded on
 * cancel, expiry, or restart and never persisted. Tokens, verifiers, pasted
 * data, and provider bodies stay out of logs, diagnostics, and HTTP responses
 * (except the bearer the tick publishes to the Sol Secret and the owner's
 * authorization link).
 */

import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  type ChatGptCredentialRecord,
  hasChatGptDirectScope,
  isIssuedChatGptClientId,
  PI_CHATGPT_AUTHORIZE_URL,
  PI_CHATGPT_DIRECT_SCOPE,
  PI_CHATGPT_DYNAMIC_CLIENT_ID,
  PI_CHATGPT_ISSUER,
  PI_CHATGPT_JWKS_URL,
  PI_CHATGPT_REQUIRED_SCOPES,
  PI_CHATGPT_RESOURCE,
  validateChatGptCredential,
} from "./pi_chatgpt.ts";
import {
  durableSolGrantPath,
  readSolGrantFile,
  type SolControlRuntimeState,
  solRefreshTokenUrl,
  withSolControlLock,
  writeSolGrantDurably,
} from "./sol_control.ts";
import { SolIdTokenError, verifySolIdToken } from "./sol_id_token.ts";
import { errorMessage } from "./util/error.ts";

export const SOL_SIGNIN_STATUS_PATH = "/api/sol-signin/status";
export const SOL_SIGNIN_START_PATH = "/api/sol-signin/start";
export const SOL_SIGNIN_CANCEL_PATH = "/api/sol-signin/cancel";
export const SOL_SIGNIN_FINISH_PATH = "/api/sol-signin/finish";

export const SOL_SIGNIN_TARGET = "control" as const;
export const SOL_SIGNIN_ATTEMPT_TTL_MS = 10 * 60 * 1000;
export const SOL_SIGNIN_CALLBACK_HOST = "127.0.0.1" as const;
export const SOL_SIGNIN_CALLBACK_PATH = "/auth/callback" as const;
export const SOL_SIGNIN_AGENT_NAME_HINT = "Jumi" as const;
export const SOL_HOST_ID_FILE_SUFFIX = ".host-id" as const;

const SOL_CALLBACK_PORT_MIN = 49_152;
const SOL_CALLBACK_PORT_MAX_EXCLUSIVE = 65_536;
const SOL_BODY_MAX_BYTES = 16_384;
const SOL_CALLBACK_URL_MAX_LENGTH = 8_192;
const SOL_EXCHANGE_TIMEOUT_MS = 30_000;
const SOL_TOKENS_MAX_BYTES = 65_536;
const SOL_ERROR_BODY_MAX_BYTES = 65_536;

const SOL_HOST_ID_RE = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SolSigninFetch = (input: string, init?: RequestInit) => Promise<Response>;

class SolSigninStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolSigninStorageError";
  }
}

class SolHostIdConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolHostIdConflictError";
  }
}

export interface SolSigninOptions {
  home: string;
  grantFile?: string;
  solSecretName?: string;
  state: SolControlRuntimeState;
  tokenUrl?: string;
  jwksUrl?: string;
  now?: () => number;
  fetchImpl?: SolSigninFetch;
  logger?: (message: string) => void;
  readGrant?: (path: string) => Promise<ChatGptCredentialRecord | undefined>;
  writeGrant?: (path: string, record: ChatGptCredentialRecord) => Promise<void>;
}

interface SolRegistrationSnapshot {
  present: boolean;
  clientId?: string;
  hostId?: string;
  subject?: string;
  legacy?: boolean;
}

interface ActiveAttempt {
  owner: string;
  state: "waiting" | "finishing";
  createdAtMs: number;
  deadlineMs: number;
  url: string;
  stateParam: string;
  nonce: string;
  verifier: string;
  challenge: string;
  callbackPort: number;
  redirectUri: string;
  pendingClientId: string;
  firstRegistration: boolean;
  hostId: string;
  startRegistration: SolRegistrationSnapshot;
  issuedClientId?: string;
}

interface TerminalAttempt {
  owner: string;
  state: "saved" | "failed" | "denied" | "expired" | "cancelled";
  code?: string;
  message?: string;
  finishedAtMs: number;
}

interface RetryContext {
  owner: string;
  clientId: string;
  deadlineMs: number;
}

interface FinishProgress {
  attempt: ActiveAttempt;
  owner: string;
  deadlineMs: number;
  hostId: string;
  issuedClientId: string;
  firstRegistration: boolean;
  redirectUri: string;
  verifier: string;
  nonce: string;
  code: string;
  startRegistration: SolRegistrationSnapshot;
}

const EDGE_IDENTITY_HEADERS = [
  "x-forwarded-user",
  "x-forwarded-email",
  "x-auth-request-user",
  "x-remote-user",
] as const;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function edgeActor(request: Request): string | undefined {
  for (const header of EDGE_IDENTITY_HEADERS) {
    const value = request.headers.get(header);
    if (value != null && value.trim() !== "") return value.trim();
  }
  return undefined;
}

function publicOrigin(request: Request): string {
  const url = new URL(request.url);
  const proto = (request.headers.get("x-forwarded-proto") ?? "").split(",")[0].trim().toLowerCase();
  const host = (request.headers.get("x-forwarded-host") ?? "").split(",")[0].trim();
  const scheme = proto === "http" || proto === "https" ? proto : url.protocol.replace(":", "").toLowerCase();
  const hostPart = host || url.host;
  try {
    return new URL(`${scheme}://${hostPart}`).origin;
  } catch {
    return url.origin;
  }
}

/** Present and matching the public board origin. Absent Origin is refused for Sol writes. */
function hasPresentMatchingOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin == null || origin.trim() === "") return false;
  let normalized: string;
  try {
    normalized = new URL(origin).origin;
  } catch {
    return false;
  }
  return normalized === publicOrigin(request);
}

function contentTypeIsJson(request: Request): boolean {
  const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  return contentType === "application/json";
}

function hasQueryTarget(url: URL): boolean {
  return url.search !== "" && url.search !== "?";
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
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

type JsonBodyResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: number; code: string; error: string };

async function readJsonObjectBody(request: Request): Promise<JsonBodyResult> {
  let text: string;
  try {
    text = await readBoundedBody(request, SOL_BODY_MAX_BYTES);
  } catch (err) {
    if (errorMessage(err) === "payload too large") {
      return { ok: false, status: 413, code: "payload_too_large", error: "Sol sign-in payload too large" };
    }
    return { ok: false, status: 400, code: "invalid_payload", error: "invalid Sol sign-in payload" };
  }
  let parsed: unknown;
  try {
    parsed = text.trim() === "" ? {} : (JSON.parse(text) as unknown);
  } catch {
    return { ok: false, status: 400, code: "invalid_payload", error: "invalid JSON" };
  }
  if (!isObject(parsed)) {
    return { ok: false, status: 400, code: "invalid_payload", error: "invalid Sol sign-in payload" };
  }
  return { ok: true, body: parsed };
}

async function readCappedResponseText(response: Response, maxBytes: number): Promise<string> {
  const declared = response.headers?.get("content-length");
  if (declared != null) {
    const n = Number.parseInt(declared, 10);
    if (Number.isFinite(n) && n > maxBytes) throw new Error("response too large");
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) throw new Error("response too large");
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
      throw new Error("response too large");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

export function solHostIdPath(grantPath: string): string {
  return `${grantPath}${SOL_HOST_ID_FILE_SUFFIX}`;
}

export function isSolHostId(value: string): boolean {
  return SOL_HOST_ID_RE.test(value);
}

async function readSolHostIdFile(path: string): Promise<string | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT") {
      return undefined;
    }
    throw new SolSigninStorageError("Sol host id record is unreadable");
  }
  if (!raw.trim()) throw new SolSigninStorageError("Sol host id record is empty");
  const value = raw.trim();
  if (value.includes("\n") || !isSolHostId(value)) {
    throw new SolSigninStorageError("Sol host id record is invalid");
  }
  return value;
}

async function writeSolHostIdDurably(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `${basename(path)}.jumi-${randomUUID()}.tmp`);
  const handle = await open(tmp, "w", 0o600);
  try {
    await handle.writeFile(`${value}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  await chmod(path, 0o600).catch(() => undefined);
  const reread = await readSolHostIdFile(path);
  if (!reread || reread.toLowerCase() !== value.toLowerCase()) {
    throw new SolSigninStorageError("Sol host id did not survive a re-read");
  }
}

/**
 * Resolve the stable ordinal host id before issuing an authorization link:
 * prefer the existing grant's host id, else a saved ordinal id, else generate
 * a UUIDv4 `urn:uuid:` value. Persist it before returning. Conflicting ids
 * and invalid/unreadable/persistence errors block Start.
 */
export async function resolveSolSignInHostId(
  grantPath: string,
  grant: ChatGptCredentialRecord | undefined
): Promise<string> {
  const hostPath = solHostIdPath(grantPath);
  const saved = await readSolHostIdFile(hostPath);
  const grantIdRaw = grant?.extAgentHostId?.trim();
  if (grant && grantIdRaw && !isSolHostId(grantIdRaw)) {
    throw new SolSigninStorageError("Sol grant host id is invalid");
  }
  if (grantIdRaw && saved && grantIdRaw.toLowerCase() !== saved.toLowerCase()) {
    throw new SolHostIdConflictError("Sol grant host id conflicts with the saved control host id");
  }
  const chosen = grantIdRaw ?? saved ?? `urn:uuid:${randomUUID()}`;
  if (!isSolHostId(chosen)) throw new SolSigninStorageError("Sol host id is invalid");
  if (!saved || saved.toLowerCase() !== chosen.toLowerCase()) {
    try {
      await writeSolHostIdDurably(hostPath, chosen);
    } catch (err) {
      if (err instanceof SolSigninStorageError) throw err;
      throw new SolSigninStorageError("Sol host id persistence failed");
    }
  }
  return chosen;
}

function buildSolAuthorizeUrl(opts: {
  clientId: string;
  firstRegistration: boolean;
  hostId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  challenge: string;
}): string {
  const url = new URL(PI_CHATGPT_AUTHORIZE_URL);
  const params = new URLSearchParams();
  params.set("client_id", opts.clientId);
  if (opts.firstRegistration) params.set("agent_name_hint", SOL_SIGNIN_AGENT_NAME_HINT);
  params.set("ext_agent_host_id", opts.hostId);
  params.set("response_type", "code");
  params.set("redirect_uri", opts.redirectUri);
  params.set("resource", PI_CHATGPT_RESOURCE);
  params.set("scope", PI_CHATGPT_REQUIRED_SCOPES.join(" "));
  params.set("state", opts.state);
  params.set("code_challenge", opts.challenge);
  params.set("code_challenge_method", "S256");
  params.set("nonce", opts.nonce);
  url.search = params.toString();
  return url.toString();
}

function hasTrustedSubject(record: ChatGptCredentialRecord | undefined): boolean {
  return !!record && typeof record.subject === "string" && record.subject.trim() !== "";
}

function registrationOf(record: ChatGptCredentialRecord | undefined): SolRegistrationSnapshot {
  if (!record) return { present: false };
  return {
    present: true,
    clientId: record.clientId,
    hostId: record.extAgentHostId.trim().toLowerCase(),
    subject: typeof record.subject === "string" ? record.subject.trim() : "",
    legacy: !hasTrustedSubject(record),
  };
}

function sameRegistration(a: SolRegistrationSnapshot, b: SolRegistrationSnapshot): boolean {
  if (a.present !== b.present) return false;
  if (!a.present) return true;
  return a.clientId === b.clientId && a.hostId === b.hostId && a.subject === b.subject && a.legacy === b.legacy;
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function refreshHash(token: string): string {
  return tokenHash(token);
}

function exchangeExpiryMs(parsed: Record<string, unknown>, nowMs: number): number | undefined {
  const inSecs = parsed.expires_in;
  if (inSecs !== undefined) {
    return typeof inSecs === "number" && Number.isFinite(inSecs) && inSecs > 0
      ? nowMs + Math.floor(inSecs * 1000)
      : undefined;
  }
  const at = parsed.expires_at;
  if (typeof at === "number" && Number.isFinite(at) && at > 0) {
    return at < 100_000_000_000 ? Math.floor(at * 1000) : Math.floor(at);
  }
  return undefined;
}

function scopesFromResponse(parsed: Record<string, unknown>): string[] {
  const out: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value !== "string") return;
    for (const part of value.trim().split(/\s+/)) {
      if (part) out.push(part);
    }
  };
  add(parsed.scope);
  if (Array.isArray(parsed.scopes)) {
    for (const entry of parsed.scopes) add(entry);
  }
  return [...new Set(out)];
}

type CallbackParseResult =
  | { ok: true; params: URLSearchParams }
  | { ok: false; status: number; code: string; error: string };

function invalidCallback(error: string, code = "invalid_callback"): CallbackParseResult {
  return { ok: false, status: 400, code, error };
}

function parseSolCallbackUrl(raw: string, attempt: ActiveAttempt): CallbackParseResult {
  if (raw.length > SOL_CALLBACK_URL_MAX_LENGTH) return invalidCallback("Callback URL is too long");
  if (raw !== attempt.redirectUri && !raw.startsWith(`${attempt.redirectUri}?`)) {
    return invalidCallback("Callback URL does not match this sign-in's loopback redirect");
  }
  if (raw.includes("#")) return invalidCallback("Callback URL must not carry a fragment");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return invalidCallback("Callback URL is not a valid URL");
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== SOL_SIGNIN_CALLBACK_HOST ||
    parsed.port !== String(attempt.callbackPort) ||
    parsed.pathname !== SOL_SIGNIN_CALLBACK_PATH ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== "" ||
    `${parsed.origin}${parsed.pathname}` !== attempt.redirectUri
  ) {
    return invalidCallback("Callback URL does not match this sign-in's loopback redirect");
  }
  const query = parsed.search.startsWith("?") ? parsed.search.slice(1) : "";
  const keys = new Set<string>();
  for (const segment of query.split("&")) {
    if (segment === "") continue;
    const eq = segment.indexOf("=");
    const rawKey = eq >= 0 ? segment.slice(0, eq) : segment;
    let key: string;
    try {
      key = decodeURIComponent(rawKey.replaceAll("+", " "));
    } catch {
      return invalidCallback("Callback URL has a malformed parameter");
    }
    if (keys.has(key)) return invalidCallback("Callback URL repeats a parameter", "duplicate_parameter");
    keys.add(key);
  }
  return { ok: true, params: parsed.searchParams };
}

export function createSolSigninHandler(options: SolSigninOptions): (request: Request) => Promise<Response> {
  const now = options.now ?? Date.now;
  const fetchImpl: SolSigninFetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const tokenUrl = options.tokenUrl ?? solRefreshTokenUrl();
  const jwksUrl = options.jwksUrl ?? PI_CHATGPT_JWKS_URL;
  const logger = options.logger ?? (() => {});
  const readGrant = options.readGrant ?? readSolGrantFile;
  const writeGrant = options.writeGrant ?? writeSolGrantDurably;
  const solSecretName = options.solSecretName?.trim() ?? "";
  const enabled = (): boolean => solSecretName !== "";

  let active: ActiveAttempt | undefined;
  let terminal: TerminalAttempt | undefined;
  let retry: RetryContext | undefined;
  let opTail: Promise<unknown> = Promise.resolve();

  function runOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = opTail.then(fn, fn);
    opTail = run.catch(() => undefined);
    return run;
  }

  function finishAttempt(
    progress: FinishProgress,
    state: TerminalAttempt["state"],
    code?: string,
    message?: string
  ): void {
    if (active !== progress.attempt) return;
    terminal = {
      owner: progress.owner,
      state,
      ...(code ? { code } : {}),
      ...(message ? { message } : {}),
      finishedAtMs: now(),
    };
    active = undefined;
  }

  function failAttempt(
    progress: FinishProgress,
    code: string,
    message: string,
    opts: { state?: TerminalAttempt["state"]; keepRetry?: boolean } = {}
  ): void {
    if (active !== progress.attempt) return;
    if (!opts.keepRetry) retry = undefined;
    const state = opts.state ?? "failed";
    finishAttempt(progress, state, code, message);
    logger(`sol sign-in actor=${progress.owner} state=${state} code=${code}`);
  }

  function pruneExpired(nowMs: number): void {
    if (retry && nowMs >= retry.deadlineMs) retry = undefined;
    if (active && active.state === "waiting" && nowMs >= active.deadlineMs) {
      const owner = active.owner;
      terminal = { owner, state: "expired", code: "expired", message: "Sol sign-in expired", finishedAtMs: nowMs };
      active = undefined;
    }
  }

  function attemptView(actor: string): Record<string, unknown> {
    if (active) {
      if (active.owner !== actor) return { state: "busy" };
      if (active.state === "waiting") {
        return {
          state: "waiting",
          url: active.url,
          expiresAt: active.deadlineMs,
          redirectUri: active.redirectUri,
        };
      }
      return { state: "finishing", expiresAt: active.deadlineMs };
    }
    if (terminal && terminal.owner === actor) {
      return {
        state: terminal.state,
        ...(terminal.code ? { code: terminal.code } : {}),
        ...(terminal.message ? { message: terminal.message } : {}),
        ...(retry && retry.owner === actor ? { retryAvailable: true, expiresAt: retry.deadlineMs } : {}),
      };
    }
    if (retry) {
      if (retry.owner !== actor) return { state: "busy" };
      return { state: "idle", retryAvailable: true, expiresAt: retry.deadlineMs };
    }
    return { state: "idle" };
  }

  async function computeStatus(actor: string): Promise<Response> {
    pruneExpired(now());
    let grantPath: string;
    grantPath = await durableSolGrantPath(options.home, options.grantFile);
    let grant: ChatGptCredentialRecord | undefined;
    try {
      grant = await readGrant(grantPath);
    } catch {
      return json(500, {
        ok: false,
        target: SOL_SIGNIN_TARGET,
        error: "Sol grant storage error",
        code: "storage_error",
      });
    }
    let hostConflict = false;
    try {
      const savedHostId = await readSolHostIdFile(solHostIdPath(grantPath));
      const grantHostId = grant?.extAgentHostId?.trim();
      if (grant && grantHostId && !isSolHostId(grantHostId)) {
        throw new SolSigninStorageError("Sol grant host id is invalid");
      }
      if (grantHostId && savedHostId && grantHostId.toLowerCase() !== savedHostId.toLowerCase()) {
        hostConflict = true;
      }
    } catch {
      return json(500, {
        ok: false,
        target: SOL_SIGNIN_TARGET,
        error: "Sol grant storage error",
        code: "storage_error",
      });
    }
    const nowMs = now();
    pruneExpired(nowMs);
    const saved = grant !== undefined;
    const bearerPublished =
      saved &&
      grant !== undefined &&
      typeof options.state.lastPublishedAccessHash === "string" &&
      tokenHash(grant.accessToken) === options.state.lastPublishedAccessHash;
    const pending = saved && !bearerPublished;
    let grantState: "missing" | "saved" | "reauthorization_required" = saved ? "saved" : "missing";
    let grantReason: string | undefined;
    if (saved && grant) {
      if (!hasTrustedSubject(grant)) {
        grantState = "reauthorization_required";
        grantReason = "manual_reimport_required";
      } else if (options.state.loginDead) {
        grantState = "reauthorization_required";
        grantReason = options.state.loginDeadReason ?? "login_dead";
      }
    }
    let startBlockedReason: string | undefined;
    if (!enabled()) startBlockedReason = "disabled";
    else if (hostConflict) startBlockedReason = "host_id_conflict";
    else if (saved && grant && !hasTrustedSubject(grant)) startBlockedReason = "manual_reimport_required";
    else if (active && active.owner !== actor) startBlockedReason = "busy";
    else if (active && active.state === "finishing") startBlockedReason = "finishing";
    else if (retry && retry.owner !== actor) startBlockedReason = "busy";
    const canStart = enabled() && startBlockedReason === undefined && active === undefined;
    return json(200, {
      ok: true,
      target: SOL_SIGNIN_TARGET,
      available: true,
      enabled: enabled(),
      grant: {
        state: grantState,
        saved,
        pending,
        bearerPublished,
        ...(grantReason ? { reason: grantReason } : {}),
      },
      attempt: attemptView(actor),
      canStart,
      ...(startBlockedReason ? { startBlockedReason } : {}),
    });
  }

  async function handleStatus(request: Request): Promise<Response> {
    const actor = edgeActor(request);
    if (!actor) return json(401, { error: "missing edge identity" });
    if (request.method !== "GET") return json(405, { error: "method not allowed" });
    if (hasQueryTarget(new URL(request.url))) {
      return json(400, { error: "invalid target", code: "invalid_target" });
    }
    return computeStatus(actor);
  }

  async function handleStart(request: Request): Promise<Response> {
    const actor = edgeActor(request);
    if (!actor) return json(401, { error: "missing edge identity" });
    if (request.method !== "POST") return json(405, { error: "method not allowed" });
    if (hasQueryTarget(new URL(request.url))) {
      return json(400, { error: "invalid target", code: "invalid_target" });
    }
    if (!contentTypeIsJson(request)) return json(400, { error: "invalid Sol sign-in payload" });
    if (!hasPresentMatchingOrigin(request)) return json(403, { error: "forbidden" });
    const parsed = await readJsonObjectBody(request);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error, code: parsed.code });
    if (Object.keys(parsed.body).length !== 0) {
      return json(400, { error: "invalid Sol sign-in payload", code: "invalid_payload" });
    }
    return runOp(async () => {
      const nowMs = now();
      pruneExpired(nowMs);
      if (!enabled()) return json(409, { error: "Sol sign-in is disabled on control", code: "disabled" });
      if (active) {
        if (active.owner !== actor) {
          return json(409, { error: "Sol sign-in is busy", code: "busy", state: "busy" });
        }
        if (active.state === "finishing") {
          return json(409, { error: "Sol sign-in is finishing", code: "finishing" });
        }
        return json(200, {
          ok: true,
          target: SOL_SIGNIN_TARGET,
          state: "waiting",
          url: active.url,
          expiresAt: active.deadlineMs,
          redirectUri: active.redirectUri,
        });
      }
      if (retry && retry.owner !== actor) {
        return json(409, { error: "Sol sign-in is busy", code: "busy", state: "busy" });
      }
      const grantPath = await durableSolGrantPath(options.home, options.grantFile);
      let grant: ChatGptCredentialRecord | undefined;
      try {
        grant = await readGrant(grantPath);
      } catch {
        return json(500, { error: "Sol grant storage error", code: "storage_error" });
      }
      if (grant && !hasTrustedSubject(grant)) {
        return json(409, {
          error: "Control holds a legacy Sol grant without a verified subject; reimport it manually before signing in",
          code: "manual_reimport_required",
        });
      }
      let hostId: string;
      try {
        hostId = await resolveSolSignInHostId(grantPath, grant);
      } catch (err) {
        if (err instanceof SolHostIdConflictError) {
          return json(409, { error: "Sol host id conflicts with the saved control host id", code: "host_id_conflict" });
        }
        return json(500, { error: "Sol grant storage error", code: "storage_error" });
      }
      let pendingClientId: string;
      let firstRegistration: boolean;
      let deadlineMs = nowMs + SOL_SIGNIN_ATTEMPT_TTL_MS;
      if (retry && retry.owner === actor) {
        pendingClientId = retry.clientId;
        firstRegistration = false;
        deadlineMs = retry.deadlineMs;
      } else if (grant && isIssuedChatGptClientId(grant.clientId)) {
        pendingClientId = grant.clientId.trim();
        firstRegistration = false;
      } else {
        pendingClientId = PI_CHATGPT_DYNAMIC_CLIENT_ID;
        firstRegistration = true;
      }
      const stateParam = randomToken();
      const nonce = randomToken();
      const verifier = randomToken();
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const callbackPort = randomInt(SOL_CALLBACK_PORT_MIN, SOL_CALLBACK_PORT_MAX_EXCLUSIVE);
      const redirectUri = `http://${SOL_SIGNIN_CALLBACK_HOST}:${callbackPort}${SOL_SIGNIN_CALLBACK_PATH}`;
      const url = buildSolAuthorizeUrl({
        clientId: pendingClientId,
        firstRegistration,
        hostId,
        redirectUri,
        state: stateParam,
        nonce,
        challenge,
      });
      const attempt: ActiveAttempt = {
        owner: actor,
        state: "waiting",
        createdAtMs: nowMs,
        deadlineMs,
        url,
        stateParam,
        nonce,
        verifier,
        challenge,
        callbackPort,
        redirectUri,
        pendingClientId,
        firstRegistration,
        hostId,
        startRegistration: registrationOf(grant),
      };
      active = attempt;
      terminal = undefined;
      logger(`sol sign-in actor=${actor} state=waiting`);
      return json(200, {
        ok: true,
        target: SOL_SIGNIN_TARGET,
        state: "waiting",
        url,
        expiresAt: deadlineMs,
        redirectUri,
      });
    });
  }

  async function handleCancel(request: Request): Promise<Response> {
    const actor = edgeActor(request);
    if (!actor) return json(401, { error: "missing edge identity" });
    if (request.method !== "POST") return json(405, { error: "method not allowed" });
    if (hasQueryTarget(new URL(request.url))) {
      return json(400, { error: "invalid target", code: "invalid_target" });
    }
    if (!contentTypeIsJson(request)) return json(400, { error: "invalid Sol sign-in payload" });
    if (!hasPresentMatchingOrigin(request)) return json(403, { error: "forbidden" });
    const parsed = await readJsonObjectBody(request);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error, code: parsed.code });
    if (Object.keys(parsed.body).length !== 0) {
      return json(400, { error: "invalid Sol sign-in payload", code: "invalid_payload" });
    }
    return runOp(async () => {
      const nowMs = now();
      pruneExpired(nowMs);
      if (!active) {
        return json(409, { error: "No waiting Sol sign-in to cancel", code: "stale" });
      }
      if (active.owner !== actor) {
        return json(409, { error: "Sol sign-in is busy", code: "busy", state: "busy" });
      }
      if (active.state === "finishing") {
        return json(409, { error: "Sol sign-in is finishing", code: "finishing" });
      }
      const owner = active.owner;
      active = undefined;
      terminal = {
        owner,
        state: "cancelled",
        code: "cancelled",
        message: "Sol sign-in cancelled",
        finishedAtMs: nowMs,
      };
      logger(`sol sign-in actor=${actor} state=cancelled`);
      return json(200, { ok: true, state: "cancelled" });
    });
  }

  async function handleFinish(request: Request): Promise<Response> {
    const actor = edgeActor(request);
    if (!actor) return json(401, { error: "missing edge identity" });
    if (request.method !== "POST") return json(405, { error: "method not allowed" });
    if (hasQueryTarget(new URL(request.url))) {
      return json(400, { error: "invalid target", code: "invalid_target" });
    }
    if (!contentTypeIsJson(request)) return json(400, { error: "invalid Sol sign-in payload" });
    if (!hasPresentMatchingOrigin(request)) return json(403, { error: "forbidden" });
    const parsed = await readJsonObjectBody(request);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error, code: parsed.code });
    const keys = Object.keys(parsed.body);
    if (keys.length !== 1 || keys[0] !== "url" || typeof parsed.body.url !== "string") {
      return json(400, { error: "invalid Sol sign-in payload", code: "invalid_payload" });
    }
    const rawUrl = parsed.body.url.trim();
    if (rawUrl === "" || rawUrl.length > SOL_CALLBACK_URL_MAX_LENGTH || hasControlChars(rawUrl)) {
      return json(400, { error: "Callback URL is invalid", code: "invalid_callback" });
    }
    return runOp(async () => {
      const nowMs = now();
      pruneExpired(nowMs);
      if (!enabled()) return json(409, { error: "Sol sign-in is disabled on control", code: "disabled" });
      if (!active) {
        if (terminal && terminal.owner === actor && terminal.state === "expired") {
          return json(409, { error: "Sol sign-in expired", code: "expired" });
        }
        return json(409, { error: "No waiting Sol sign-in to finish", code: "no_attempt" });
      }
      if (active.owner !== actor) {
        return json(409, { error: "Sol sign-in is busy", code: "busy", state: "busy" });
      }
      if (active.state === "finishing") {
        return json(409, { error: "Sol sign-in callback already claimed", code: "finishing" });
      }
      const attempt = active;
      const checked = parseSolCallbackUrl(rawUrl, attempt);
      if (!checked.ok) return json(checked.status, { error: checked.error, code: checked.code });
      const params = checked.params;
      if (params.get("state") !== attempt.stateParam) {
        return json(400, { error: "OAuth state mismatch", code: "state_mismatch" });
      }
      const oauthError = params.get("error");
      if (oauthError !== null && oauthError.trim() !== "") {
        const denied = oauthError.trim() === "access_denied";
        const state = denied ? "denied" : "failed";
        const code = denied ? "oauth_denied" : "oauth_error";
        const message = denied ? "ChatGPT authorization was denied" : "ChatGPT authorization failed";
        active = undefined;
        terminal = { owner: attempt.owner, state, code, message, finishedAtMs: nowMs };
        retry = undefined;
        logger(`sol sign-in actor=${attempt.owner} state=${state} code=${code}`);
        return json(400, { ok: false, state, code, error: message });
      }
      const code = params.get("code");
      if (code === null || code.trim() === "") {
        const message = "ChatGPT callback did not include an authorization code";
        active = undefined;
        terminal = { owner: attempt.owner, state: "failed", code: "missing_code", message, finishedAtMs: nowMs };
        retry = undefined;
        logger(`sol sign-in actor=${attempt.owner} state=failed code=missing_code`);
        return json(400, { ok: false, state: "failed", code: "missing_code", error: message });
      }
      const returningClient = params.get("client_id");
      let issuedClientId: string;
      if (attempt.firstRegistration) {
        const candidate = returningClient?.trim() ?? "";
        if (!candidate || !isIssuedChatGptClientId(candidate)) {
          const message = "ChatGPT callback did not include an issued client";
          active = undefined;
          terminal = { owner: attempt.owner, state: "failed", code: "missing_client", message, finishedAtMs: nowMs };
          retry = undefined;
          logger(`sol sign-in actor=${attempt.owner} state=failed code=missing_client`);
          return json(400, { ok: false, state: "failed", code: "missing_client", error: message });
        }
        issuedClientId = candidate;
      } else {
        if (returningClient !== null && returningClient.trim() !== "") {
          if (returningClient.trim() !== attempt.pendingClientId) {
            const message = "ChatGPT callback returned a different client than the pending registration";
            active = undefined;
            terminal = { owner: attempt.owner, state: "failed", code: "changed_client", message, finishedAtMs: nowMs };
            retry = undefined;
            logger(`sol sign-in actor=${attempt.owner} state=failed code=changed_client`);
            return json(400, { ok: false, state: "failed", code: "changed_client", error: message });
          }
        }
        issuedClientId = attempt.pendingClientId;
      }
      if (!isIssuedChatGptClientId(issuedClientId)) {
        const message = "ChatGPT callback did not resolve an issued client";
        active = undefined;
        terminal = { owner: attempt.owner, state: "failed", code: "missing_client", message, finishedAtMs: nowMs };
        retry = undefined;
        logger(`sol sign-in actor=${attempt.owner} state=failed code=missing_client`);
        return json(400, { ok: false, state: "failed", code: "missing_client", error: message });
      }
      const progress: FinishProgress = {
        attempt,
        owner: attempt.owner,
        deadlineMs: attempt.deadlineMs,
        hostId: attempt.hostId,
        issuedClientId,
        firstRegistration: attempt.firstRegistration,
        redirectUri: attempt.redirectUri,
        verifier: attempt.verifier,
        nonce: attempt.nonce,
        code: code.trim(),
        startRegistration: attempt.startRegistration,
      };
      attempt.issuedClientId = issuedClientId;
      attempt.state = "finishing";
      attempt.url = "";
      attempt.stateParam = "";
      attempt.nonce = "";
      attempt.verifier = "";
      attempt.challenge = "";
      logger(`sol sign-in actor=${attempt.owner} state=finishing`);
      void runExchangeAndCommit(progress).catch(() => {
        failAttempt(progress, "internal_error", "Sol sign-in failed");
      });
      return json(202, { ok: true, state: "finishing" });
    });
  }

  async function runExchangeAndCommit(progress: FinishProgress): Promise<void> {
    const form = new URLSearchParams();
    form.set("grant_type", "authorization_code");
    form.set("client_id", progress.issuedClientId);
    form.set("code", progress.code);
    form.set("code_verifier", progress.verifier);
    form.set("redirect_uri", progress.redirectUri);
    form.set("resource", PI_CHATGPT_RESOURCE);
    let response: Response;
    try {
      response = await fetchImpl(tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: form.toString(),
        redirect: "error",
        signal: AbortSignal.timeout(SOL_EXCHANGE_TIMEOUT_MS),
      });
    } catch {
      failAttempt(progress, "provider_unreachable", "ChatGPT token exchange could not reach OpenAI");
      return;
    }
    if (response.status >= 300 && response.status < 400) {
      failAttempt(progress, "provider_error", "ChatGPT token exchange redirect refused");
      return;
    }
    if (!response.ok) {
      let bodyText = "";
      try {
        bodyText = await readCappedResponseText(response, SOL_ERROR_BODY_MAX_BYTES);
      } catch {
        bodyText = "";
      }
      if ((response.status === 400 || response.status === 401) && /invalid_grant/i.test(bodyText)) {
        retry = { owner: progress.owner, clientId: progress.issuedClientId, deadlineMs: progress.deadlineMs };
        failAttempt(
          progress,
          "invalid_grant",
          "ChatGPT authorization code was rejected; retry with a fresh authorization",
          { keepRetry: true }
        );
        return;
      }
      failAttempt(progress, "provider_error", `ChatGPT token exchange failed (${response.status})`);
      return;
    }
    let text: string;
    try {
      text = await readCappedResponseText(response, SOL_TOKENS_MAX_BYTES);
    } catch {
      failAttempt(progress, "provider_error", "ChatGPT token response is unreadable");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      failAttempt(progress, "provider_error", "ChatGPT token response is not JSON");
      return;
    }
    if (!isObject(parsed)) {
      failAttempt(progress, "provider_error", "ChatGPT token response is not an object");
      return;
    }
    const accessToken = typeof parsed.access_token === "string" ? parsed.access_token.trim() : "";
    const refreshToken = typeof parsed.refresh_token === "string" ? parsed.refresh_token.trim() : "";
    const idToken = typeof parsed.id_token === "string" ? parsed.id_token.trim() : "";
    const tokenType = typeof parsed.token_type === "string" ? parsed.token_type.trim().toLowerCase() : undefined;
    if (!accessToken || !refreshToken || !idToken || (tokenType !== undefined && tokenType !== "bearer")) {
      failAttempt(progress, "validation_error", "ChatGPT token response is missing required token fields");
      return;
    }
    const nowMs = now();
    const expiresAtMs = exchangeExpiryMs(parsed, nowMs);
    if (expiresAtMs === undefined || expiresAtMs <= nowMs) {
      failAttempt(progress, "validation_error", "ChatGPT token response has no valid expiry");
      return;
    }
    const scopes = scopesFromResponse(parsed);
    if (!hasChatGptDirectScope(scopes)) {
      failAttempt(progress, "validation_error", `ChatGPT grant did not include ${PI_CHATGPT_DIRECT_SCOPE}`);
      return;
    }
    let verified: { subject: string; email?: string };
    try {
      verified = await verifySolIdToken({
        idToken,
        issuer: PI_CHATGPT_ISSUER,
        audience: progress.issuedClientId,
        nonce: progress.nonce,
        nowMs,
        jwksUrl,
        fetchImpl,
        timeoutMs: 10_000,
      });
    } catch (err) {
      const code = err instanceof SolIdTokenError ? err.code : "id_token_invalid";
      failAttempt(progress, code, "ChatGPT ID token verification failed");
      return;
    }
    await withSolControlLock(async () => {
      await commitSolGrant(progress, {
        accessToken,
        refreshToken,
        idToken,
        scopes,
        expiresAtMs,
        subject: verified.subject,
        ...(verified.email ? { email: verified.email } : {}),
      });
    });
  }

  async function commitSolGrant(
    progress: FinishProgress,
    tokens: {
      accessToken: string;
      refreshToken: string;
      idToken: string;
      scopes: string[];
      expiresAtMs: number;
      subject: string;
      email?: string;
    }
  ): Promise<void> {
    const nowMs = now();
    if (active !== progress.attempt || progress.attempt.state !== "finishing") return;
    if (nowMs >= progress.deadlineMs) {
      failAttempt(progress, "expired", "Sol sign-in expired", { state: "expired" });
      return;
    }
    if (!enabled()) {
      failAttempt(progress, "disabled", "Sol sign-in is disabled on control");
      return;
    }
    const grantPath = await durableSolGrantPath(options.home, options.grantFile);
    let currentGrant: ChatGptCredentialRecord | undefined;
    try {
      currentGrant = await readGrant(grantPath);
    } catch {
      failAttempt(progress, "storage_error", "Sol grant storage failed; fix storage and start again");
      return;
    }
    let savedHostId: string | undefined;
    try {
      savedHostId = await readSolHostIdFile(solHostIdPath(grantPath));
    } catch {
      failAttempt(progress, "storage_error", "Sol grant storage failed; fix storage and start again");
      return;
    }
    if (!savedHostId || savedHostId.toLowerCase() !== progress.hostId.toLowerCase()) {
      failAttempt(progress, "registration_changed", "Control's Sol host id changed during sign-in");
      return;
    }
    const currentRegistration = registrationOf(currentGrant);
    if (!sameRegistration(progress.startRegistration, currentRegistration)) {
      failAttempt(progress, "registration_changed", "Control's Sol registration changed during sign-in");
      return;
    }
    if (currentGrant) {
      if (!hasTrustedSubject(currentGrant)) {
        failAttempt(progress, "manual_reimport_required", "Control's Sol grant needs verified manual reimport");
        return;
      }
      if ((currentGrant.subject ?? "").trim() !== tokens.subject) {
        failAttempt(progress, "subject_mismatch", "Signed-in ChatGPT subject does not match the saved grant");
        return;
      }
      if (currentGrant.extAgentHostId.trim().toLowerCase() !== progress.hostId.toLowerCase()) {
        failAttempt(progress, "registration_changed", "Control's Sol host id changed during sign-in");
        return;
      }
      if (!isIssuedChatGptClientId(currentGrant.clientId)) {
        failAttempt(progress, "registration_changed", "Control's Sol client registration changed during sign-in");
        return;
      }
    }
    if (
      options.state.loginDead &&
      options.state.deadRefreshHash &&
      refreshHash(tokens.refreshToken) === options.state.deadRefreshHash
    ) {
      failAttempt(progress, "latched_refresh_token", "Refusing the latched Sol refresh token");
      return;
    }
    const record: ChatGptCredentialRecord = {
      ...(tokens.email ? { email: tokens.email } : {}),
      subject: tokens.subject,
      clientId: progress.issuedClientId,
      extAgentHostId: progress.hostId,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      idToken: tokens.idToken,
      scopes: [...tokens.scopes],
      expiresAtMs: tokens.expiresAtMs,
      savedAt: new Date(nowMs).toISOString(),
    };
    try {
      validateChatGptCredential(record);
    } catch {
      failAttempt(progress, "validation_error", "ChatGPT grant did not pass validation");
      return;
    }
    try {
      await writeGrant(grantPath, record);
    } catch {
      logger(`sol sign-in actor=${progress.owner} state=failed code=storage_error`);
      finishAttempt(progress, "failed", "storage_error", "Sol grant storage failed; fix storage and start again");
      return;
    }
    retry = undefined;
    finishAttempt(progress, "saved");
    logger(`sol sign-in actor=${progress.owner} state=saved`);
  }

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === SOL_SIGNIN_STATUS_PATH) return handleStatus(request);
    if (url.pathname === SOL_SIGNIN_START_PATH) return handleStart(request);
    if (url.pathname === SOL_SIGNIN_CANCEL_PATH) return handleCancel(request);
    if (url.pathname === SOL_SIGNIN_FINISH_PATH) return handleFinish(request);
    return json(404, { error: "not found" });
  };
}
