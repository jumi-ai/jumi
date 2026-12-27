import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  type ChatGptCredentialRecord,
  isIssuedChatGptClientId,
  PI_CHATGPT_DYNAMIC_CLIENT_ID,
  PI_CHATGPT_RESOURCE,
  PI_CHATGPT_TOKEN_URL,
  validateChatGptCredential,
} from "./pi_chatgpt.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Sol control-plane auth: one `control` replica owns the Sign in with
 * ChatGPT (OSS) plan grant for the Sol route and publishes a token-only
 * bearer to a Kubernetes Secret.
 *
 * Job pods hold no refresh token. `control` imports the operator-transferred
 * credential record (issued `client_id`, tokens, host id), refreshes with
 * the issued `client_id` (never `dynamic_agent_client`) when the remaining
 * access-token life drops below half its observed lifetime, writes the
 * rotated pair atomically and durably (never only in memory) **before**
 * publishing, then publishes the access token as plain text — the format the
 * `#1141` reader (`resolvePiSolBearer`) consumes.
 *
 * Record, endpoint, and error classes follow `src/pi_chatgpt.ts`. The Codex
 * grant's behavior and Secret are unchanged; a failure here never affects
 * Codex and vice versa. Disabled unless the deployment configures it: no
 * grant file and no deployment-named Secret means no refresh and no publish.
 */

export const SOL_REFRESH_THRESHOLD_FRACTION = 0.5;

/** Cap on the one refresh POST. Runs on the control loop, not per job. */
const SOL_TOKEN_TIMEOUT_MS = 30_000;

/** Max bytes of a token-endpoint error body kept for classification. Never logged with tokens. */
const MAX_ERROR_BODY = 8_000;

/** K8s Secret data key job pods mount. The mounted file holds plain-text bearer only. */
export const SOL_SECRET_DATA_KEY = "access_token";

/** Test override for the token endpoint (loopback in keyless CI). */
export const SOL_TOKEN_URL_OVERRIDE_ENV = "CHATGPT_OSS_TOKEN_URL_OVERRIDE";

/** Default durable grant location under the retained auth volume (`HOME=/data`). */
export const SOL_GRANT_REL_PATH = ".chatgpt-oss/grant.json";

export function solDefaultGrantPath(home: string): string {
  return join(home, SOL_GRANT_REL_PATH);
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

// Serialize sign-in grant commits against the whole Sol tick (read through
// refresh, write, latch and publication) and startup publication.
let solControlTail: Promise<unknown> = Promise.resolve();
export function withSolControlLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = solControlTail.then(fn, fn);
  solControlTail = run.catch(() => undefined);
  return run;
}

export class SolGrantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolGrantError";
  }
}

/** The token endpoint refused the refresh grant: re-run sign-in, do not retry. */
export class SolLoginDeadError extends SolGrantError {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.name = "SolLoginDeadError";
    this.reason = reason;
  }
}

export class SolPublishError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolPublishError";
  }
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

export function solRefreshTokenUrl(override?: string): string {
  const envOverride = process.env[SOL_TOKEN_URL_OVERRIDE_ENV]?.trim();
  if (nonEmptyString(override)) return override.trim();
  if (nonEmptyString(envOverride)) return envOverride;
  return PI_CHATGPT_TOKEN_URL;
}

function savedAtMs(record: Pick<ChatGptCredentialRecord, "savedAt">): number | undefined {
  if (!nonEmptyString(record.savedAt)) return undefined;
  const parsed = Date.parse(record.savedAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Observed access-token lifetime: `expiresAtMs - savedAt`. Undefined when
 * either end is unknown — callers treat that as needs-refresh rather than
 * inventing a lifetime.
 */
export function solTokenLifetimeMs(
  record: Pick<ChatGptCredentialRecord, "expiresAtMs" | "savedAt">
): number | undefined {
  if (typeof record.expiresAtMs !== "number" || !Number.isFinite(record.expiresAtMs)) return undefined;
  const start = savedAtMs(record);
  if (start == null) return undefined;
  const lifetime = record.expiresAtMs - start;
  return lifetime > 0 ? lifetime : undefined;
}

export function solAccessRemainingMs(
  record: Pick<ChatGptCredentialRecord, "expiresAtMs">,
  nowMs: number
): number | undefined {
  if (typeof record.expiresAtMs !== "number" || !Number.isFinite(record.expiresAtMs)) return undefined;
  return record.expiresAtMs - nowMs;
}

/**
 * Refresh when remaining life drops below `fraction` of the observed
 * lifetime. Half leaves ample time for an updated Secret to reach running
 * Jobs. No expiry at all is "does not cover": refresh. Unknown lifetime is
 * also refresh (fail closed toward a live grant). A record without an
 * issued client or without tokens never POSTs.
 */
export function shouldRefreshSol(
  record: ChatGptCredentialRecord | undefined,
  nowMs: number,
  fraction: number = SOL_REFRESH_THRESHOLD_FRACTION
): boolean {
  if (!record) return false;
  if (!isIssuedChatGptClientId(record.clientId)) return false;
  if (!nonEmptyString(record.accessToken) || !nonEmptyString(record.refreshToken)) return false;
  if (typeof record.expiresAtMs !== "number" || !Number.isFinite(record.expiresAtMs)) return true;
  const remaining = record.expiresAtMs - nowMs;
  if (remaining <= 0) return true;
  const lifetime = solTokenLifetimeMs(record);
  if (lifetime == null) return true;
  return remaining < fraction * lifetime;
}

/**
 * Terminal refresh codes: the grant is unusable and retrying will not
 * help. Known refresh-grant codes (`invalid_grant` and its refresh-token
 * variants) are terminal on both 400 and 401 — the provider reports the
 * terminal `invalid_grant` with either status. An unrecognized 401 still
 * stops refresh as `unauthorized`. Any other status (transient provider
 * or network failures, rate limits, 5xx) stays recoverable.
 */
export function solLoginDeathReason(status: number, body: string): string | undefined {
  const lower = body.toLowerCase();
  let known: string | undefined;
  if (lower.includes("refresh_token_reused")) known = "refresh_token_reused";
  else if (lower.includes("refresh_token_expired")) known = "refresh_token_expired";
  else if (lower.includes("refresh_token_invalidated")) known = "refresh_token_invalidated";
  else if (lower.includes("invalid_refresh_token")) known = "invalid_refresh_token";
  else if (lower.includes("invalid_grant")) known = "invalid_grant";
  if (known && (status === 400 || status === 401)) return known;
  if (status !== 401) return undefined;
  return "unauthorized";
}

function scrubbedBodyText(text: string): string {
  return text
    .replace(/"refresh_token"\s*:\s*"[^"]*"/gi, '"refresh_token":"[redacted]"')
    .replace(/"access_token"\s*:\s*"[^"]*"/gi, '"access_token":"[redacted]"')
    .replace(/"id_token"\s*:\s*"[^"]*"/gi, '"id_token":"[redacted]"')
    .slice(0, MAX_ERROR_BODY);
}

export interface SolRefreshResult {
  accessToken: string;
  refreshToken?: string;
  expiresAtMs: number;
  idToken?: string;
}

interface SolTokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  id_token?: unknown;
  expires_in?: unknown;
  expires_at?: unknown;
}

function expiresAtFromResponse(parsed: SolTokenResponse, nowMs: number): number {
  const inSecs =
    typeof parsed.expires_in === "number" && Number.isFinite(parsed.expires_in) ? parsed.expires_in : undefined;
  if (inSecs != null && inSecs > 0) return nowMs + Math.floor(inSecs * 1000);
  const atSecs =
    typeof parsed.expires_at === "number" && Number.isFinite(parsed.expires_at) ? parsed.expires_at : undefined;
  if (atSecs != null && atSecs > 0) {
    // Heuristic: values below 1e12 are seconds, above are ms.
    return atSecs < 1_000_000_000_00 ? atSecs * 1000 : atSecs;
  }
  // Token reference: access tokens last ~1h. Default keeps the half-life
  // schedule moving when the endpoint omits the field (loopback doubles).
  return nowMs + 3_600_000;
}

/**
 * One refresh POST with the issued `client_id`. Never `dynamic_agent_client`:
 * the registration entrypoint is refused before any fetch.
 *
 * Follows the Sign in with ChatGPT renewal contract: a form-encoded POST
 * (`application/x-www-form-urlencoded`) carrying `grant_type`,
 * `refresh_token`, the issued `client_id`, and the `resource` audience.
 */
export async function postSolRefresh(
  refreshToken: string,
  clientId: string,
  deps: { fetchImpl?: FetchLike; tokenUrl?: string; nowMs?: number } = {}
): Promise<SolRefreshResult> {
  if (!isIssuedChatGptClientId(clientId)) {
    throw new SolGrantError("Sol refresh needs the issued client_id, never dynamic_agent_client");
  }
  if (!nonEmptyString(refreshToken)) {
    throw new SolGrantError("Sol refresh needs a refresh token");
  }
  const fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const url = deps.tokenUrl ?? solRefreshTokenUrl();
  const nowMs = deps.nowMs ?? Date.now();
  let response: Response;
  const form = new URLSearchParams();
  form.set("grant_type", "refresh_token");
  form.set("refresh_token", refreshToken);
  form.set("client_id", clientId);
  form.set("resource", PI_CHATGPT_RESOURCE);
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form.toString(),
      signal: AbortSignal.timeout(SOL_TOKEN_TIMEOUT_MS),
    });
  } catch (err) {
    throw new SolGrantError(`Sol token refresh transport failed: ${errorMessage(err)}`);
  }
  if (!response.ok) {
    const raw = await response.text().catch(() => "");
    const death = solLoginDeathReason(response.status, raw);
    if (death) {
      throw new SolLoginDeadError(death, `Sol refresh grant is dead (${death}); run Sign in with ChatGPT again`);
    }
    throw new SolGrantError(`Sol token refresh failed (${response.status})${raw ? `: ${scrubbedBodyText(raw)}` : ""}`);
  }
  let parsed: SolTokenResponse;
  try {
    parsed = (await response.json()) as SolTokenResponse;
  } catch {
    throw new SolGrantError("Sol token refresh returned non-JSON");
  }
  if (!nonEmptyString(parsed.access_token)) {
    throw new SolGrantError("Sol token refresh response has no access_token");
  }
  const out: SolRefreshResult = {
    accessToken: parsed.access_token as string,
    expiresAtMs: expiresAtFromResponse(parsed, nowMs),
  };
  if (typeof parsed.refresh_token === "string" && parsed.refresh_token.trim()) {
    out.refreshToken = parsed.refresh_token;
  }
  if (typeof parsed.id_token === "string" && parsed.id_token.trim()) {
    out.idToken = parsed.id_token;
  }
  return out;
}

// ---- coalesced refresh: at most one POST in flight ----

let solPostQueue: Promise<unknown> = Promise.resolve();
let solPostInflight: Promise<SolRefreshResult> | undefined;
let solPostInflightKey: string | undefined;

function resetSolPostCoalescingForTests(): void {
  solPostQueue = Promise.resolve();
  solPostInflight = undefined;
  solPostInflightKey = undefined;
}

function coalescedPostSolRefresh(
  refreshToken: string,
  clientId: string,
  deps: { fetchImpl?: FetchLike; tokenUrl?: string; nowMs?: number }
): Promise<SolRefreshResult> {
  const url = deps.tokenUrl ?? solRefreshTokenUrl();
  const key = `${refreshToken}|${clientId}|${url}`;
  if (solPostInflight && solPostInflightKey === key) return solPostInflight;
  const run = solPostQueue.then(
    () => postSolRefresh(refreshToken, clientId, deps),
    () => postSolRefresh(refreshToken, clientId, deps)
  );
  solPostInflight = run;
  solPostInflightKey = key;
  const clear = () => {
    if (solPostInflight === run) {
      solPostInflight = undefined;
      solPostInflightKey = undefined;
    }
  };
  void run.then(clear, clear);
  solPostQueue = run.catch(() => undefined);
  return run;
}

// ---- durable grant file ----

export async function durableSolGrantPath(home: string, grantFile?: string): Promise<string> {
  const candidate = nonEmptyString(grantFile) ? (grantFile as string).trim() : solDefaultGrantPath(home);
  try {
    return await realpath(candidate);
  } catch {
    return candidate;
  }
}

/** Read the operator-transferred grant record. Missing file means Sol is not configured (disabled). */
export async function readSolGrantFile(path: string): Promise<ChatGptCredentialRecord | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
  if (!raw.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SolGrantError(`Sol grant file must contain JSON: ${path}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SolGrantError(`Sol grant file must contain a JSON object: ${path}`);
  }
  const record = parsed as ChatGptCredentialRecord;
  validateChatGptCredential(record);
  return record;
}

function tmpSiblingPath(path: string): string {
  return join(dirname(path), `${basename(path)}.jumi-${randomUUID()}.tmp`);
}

async function fsyncDir(path: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, "r");
    await handle.sync();
  } catch {
    // Directory fsync is unavailable on some filesystems; the verifying
    // re-read below is the real gate.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Atomic, durable grant write: sibling + fsync + rename + re-read.
 * Callers treat a throw as "the new pair is not durable" and must not publish.
 */
export async function writeSolGrantDurably(path: string, record: ChatGptCredentialRecord): Promise<void> {
  validateChatGptCredential(record);
  await mkdir(dirname(path), { recursive: true });
  const tmp = tmpSiblingPath(path);
  const text = `${JSON.stringify(record, null, 2)}\n`;
  const handle = await open(tmp, "w", 0o600);
  try {
    await handle.writeFile(text);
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
  await fsyncDir(dirname(path));
  const reread = await readSolGrantFile(path);
  if (reread?.accessToken !== record.accessToken || reread?.refreshToken !== record.refreshToken) {
    throw new Error(`Sol grant did not survive a re-read of ${path}`);
  }
}

// ---- token-only publish (plain text) ----

/**
 * Build the published bearer text: the access token as plain text, the
 * format the `#1141` reader consumes (`resolvePiSolBearer` trims and takes
 * the first whitespace-delimited token, `*_FILE` re-read wins over env).
 */
export function buildSolBearerText(record: Pick<ChatGptCredentialRecord, "accessToken">): string {
  const token = record.accessToken?.trim() ?? "";
  if (!token) throw new SolPublishError("Sol grant has no access token to publish");
  return `${token}\n`;
}

/**
 * The publish gate for the plain-text bearer. Any document that fails this
 * is refused and never reaches the Secret.
 */
export function isPublishableSolBearerText(doc: unknown): boolean {
  if (typeof doc !== "string") return false;
  const trimmed = doc.trim();
  if (!trimmed) return false;
  // Plain text only: no JSON documents, no multi-token blobs.
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return false;
  if (/\s/.test(trimmed)) return false;
  // No platform-key fallback exists here; a `sk-` bearer is never published.
  if (trimmed.startsWith("sk-")) return false;
  if (trimmed === PI_CHATGPT_DYNAMIC_CLIENT_ID) return false;
  return true;
}

/**
 * Fail closed: no published bearer may carry a refresh token or client
 * registration data. The bearer is the access token alone.
 */
export function assertNoSolRefreshMaterial(
  text: string,
  grant?: Pick<ChatGptCredentialRecord, "refreshToken" | "clientId" | "extAgentHostId">
): void {
  if (/refresh_token/i.test(text)) {
    throw new SolPublishError("Refusing to publish a Sol bearer holding a refresh token");
  }
  const refresh = grant?.refreshToken;
  if (typeof refresh === "string" && refresh && text.includes(refresh)) {
    throw new SolPublishError("Refusing to publish a Sol bearer holding the refresh token");
  }
  const clientId = (grant as { clientId?: unknown } | undefined)?.clientId;
  if (typeof clientId === "string" && clientId.trim() && text.includes(clientId.trim())) {
    throw new SolPublishError("Refusing to publish a Sol bearer holding client registration data");
  }
  const hostId = (grant as { extAgentHostId?: unknown } | undefined)?.extAgentHostId;
  if (typeof hostId === "string" && hostId.trim() && text.includes(hostId.trim())) {
    throw new SolPublishError("Refusing to publish a Sol bearer holding client registration data");
  }
  // A JSON document carrying token or registration fields is never a bearer.
  if (/"refresh_token"\s*:\s*"(?!")/.test(text) || /"client_id"\s*:/.test(text) || /ext_agent_host_id/.test(text)) {
    throw new SolPublishError("Refusing to publish a Sol document holding refresh or registration data");
  }
}

export interface SolK8sPublishDeps {
  apiUrl: string;
  namespace: string;
  secretName: string;
  token: string;
  fetchImpl?: FetchLike;
  dataKey?: string;
}

function k8sSecretUrl(apiUrl: string, namespace: string, secretName: string): string {
  const base = apiUrl.replace(/\/+$/, "");
  return `${base}/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets/${encodeURIComponent(secretName)}`;
}

function b64encode(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

/**
 * Atomic Secret update through plain authenticated HTTP: GET for
 * `resourceVersion`, then PUT the full object (or POST when missing). No
 * Kubernetes client library. Refuses payloads that fail the token-only
 * shape. Never logs tokens.
 */
export async function publishSolBearer(
  text: string,
  grant: ChatGptCredentialRecord | undefined,
  deps: SolK8sPublishDeps
): Promise<void> {
  if (!isPublishableSolBearerText(text)) {
    throw new SolPublishError("Refusing to publish a Sol bearer that fails the token-only shape");
  }
  assertNoSolRefreshMaterial(text, grant);
  const key = deps.dataKey ?? SOL_SECRET_DATA_KEY;
  const payload = text.endsWith("\n") ? text : `${text}\n`;
  const data = { [key]: b64encode(payload) };
  const fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const headers: Record<string, string> = {
    Authorization: `Bearer ${deps.token}`,
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const url = k8sSecretUrl(deps.apiUrl, deps.namespace, deps.secretName);
  let resourceVersion: string | undefined;
  try {
    const existing = await fetchImpl(url, { method: "GET", headers, signal: AbortSignal.timeout(15_000) });
    if (existing.ok) {
      const parsed = (await existing.json()) as { metadata?: { resourceVersion?: unknown } };
      if (typeof parsed?.metadata?.resourceVersion === "string") {
        resourceVersion = parsed.metadata.resourceVersion;
      }
    } else if (existing.status !== 404) {
      const body = (await existing.text().catch(() => "")).slice(0, 500);
      throw new SolPublishError(`Sol Secret read failed (${existing.status})${body ? `: ${body}` : ""}`);
    }
  } catch (err) {
    if (err instanceof SolPublishError) throw err;
    throw new SolPublishError(`Sol Secret read failed: ${errorMessage(err)}`);
  }
  const body: Record<string, unknown> = {
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      name: deps.secretName,
      namespace: deps.namespace,
      ...(resourceVersion ? { resourceVersion } : {}),
    },
    type: "Opaque",
    data,
  };
  let response: Response;
  try {
    if (resourceVersion) {
      response = await fetchImpl(url, {
        method: "PUT",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } else {
      response = await fetchImpl(
        `${deps.apiUrl.replace(/\/+$/, "")}/api/v1/namespaces/${encodeURIComponent(deps.namespace)}/secrets`,
        {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15_000),
        }
      );
    }
  } catch (err) {
    throw new SolPublishError(`Sol Secret write failed: ${errorMessage(err)}`);
  }
  if (response.status === 409 && resourceVersion) {
    throw new SolPublishError("Sol Secret write conflicted; retry the publish");
  }
  if (!response.ok) {
    const textBody = (await response.text().catch(() => "")).slice(0, 500);
    throw new SolPublishError(`Sol Secret write failed (${response.status})${textBody ? `: ${textBody}` : ""}`);
  }
}

// ---- metrics ----

export interface SolControlSnapshot {
  remainingSeconds?: number;
  lifetimeSeconds?: number;
  lastRefreshTimestampSeconds?: number;
  loginDead: boolean;
  loginDeadReason?: string;
  publishFailures: number;
  lastPublishTimestampSeconds?: number;
}

const solSnapshot: SolControlSnapshot = {
  loginDead: false,
  publishFailures: 0,
};

export function resetSolControlMetricsForTests(): void {
  solSnapshot.remainingSeconds = undefined;
  solSnapshot.lifetimeSeconds = undefined;
  solSnapshot.lastRefreshTimestampSeconds = undefined;
  solSnapshot.loginDead = false;
  solSnapshot.loginDeadReason = undefined;
  solSnapshot.publishFailures = 0;
  solSnapshot.lastPublishTimestampSeconds = undefined;
  resetSolPostCoalescingForTests();
}

export function setSolControlSnapshot(patch: Partial<SolControlSnapshot>): void {
  Object.assign(solSnapshot, patch);
}

export function getSolControlSnapshot(): SolControlSnapshot {
  return { ...solSnapshot };
}

function fmtInt(value: number | undefined): string {
  if (value == null || !Number.isFinite(value)) return "-1";
  return String(Math.floor(value));
}

export function renderSolControlMetrics(): string {
  const s = solSnapshot;
  const lines = [
    "# HELP sol_access_token_seconds_remaining Seconds until the Sol access token expires (-1 unknown)",
    "# TYPE sol_access_token_seconds_remaining gauge",
    `sol_access_token_seconds_remaining ${fmtInt(s.remainingSeconds)}`,
    "# HELP sol_access_token_lifetime_seconds Total Sol access token lifetime in seconds (-1 unknown)",
    "# TYPE sol_access_token_lifetime_seconds gauge",
    `sol_access_token_lifetime_seconds ${fmtInt(s.lifetimeSeconds)}`,
    "# HELP sol_last_refresh_timestamp_seconds Unix time of the last successful Sol refresh (0 never)",
    "# TYPE sol_last_refresh_timestamp_seconds gauge",
    `sol_last_refresh_timestamp_seconds ${s.lastRefreshTimestampSeconds ?? 0}`,
    "# HELP sol_login_dead 1 when the Sol refresh grant is dead (re-sign-in required)",
    "# TYPE sol_login_dead gauge",
  ];
  if (s.loginDeadReason) {
    const reason = s.loginDeadReason.replaceAll("\\", "\\\\").replaceAll('"', '\\"').slice(0, 64);
    lines.push(`sol_login_dead{reason="${reason}"} 1`);
  } else {
    lines.push(`sol_login_dead ${s.loginDead ? 1 : 0}`);
  }
  lines.push(
    "# HELP sol_publish_failures_total Failed Sol Secret publishes",
    "# TYPE sol_publish_failures_total counter",
    `sol_publish_failures_total ${s.publishFailures}`
  );
  if (s.lastPublishTimestampSeconds != null) {
    lines.push(
      "# HELP sol_last_publish_timestamp_seconds Unix time of the last successful Sol Secret publish",
      "# TYPE sol_last_publish_timestamp_seconds gauge",
      `sol_last_publish_timestamp_seconds ${s.lastPublishTimestampSeconds}`
    );
  }
  return `${lines.join("\n")}\n`;
}

/** One-line operator notice when the refresh grant is dead. No tokens. */
export function solLoginDeadNotice(): string | undefined {
  if (!solSnapshot.loginDead) return undefined;
  const reason = solSnapshot.loginDeadReason ?? "refresh grant refused";
  return `Sol login dead (${reason}); run Sign in with ChatGPT on control to restore`;
}

// ---- control tick ----

export interface SolControlRuntimeState {
  loginDead: boolean;
  loginDeadReason?: string;
  deadRefreshHash?: string;
  /** SHA-256 of the last access token successfully published to the Secret. */
  lastPublishedAccessHash?: string;
}

export function newSolControlRuntimeState(): SolControlRuntimeState {
  return { loginDead: false };
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function refreshHash(refresh: string): string {
  return tokenHash(refresh);
}

/**
 * Clear a recorded login death once the grant carries a different refresh
 * token (a completed reauthorization). Returns true when the stale flag
 * was cleared; a missing or unchanged refresh token keeps the death, so
 * credential presence alone never reads as healthy.
 */
export function clearStaleSolLoginDead(
  state: SolControlRuntimeState,
  currentRefresh: string | undefined,
  logger: (message: string) => void
): boolean {
  if (!state.loginDead || !currentRefresh || !state.deadRefreshHash) return false;
  if (refreshHash(currentRefresh) === state.deadRefreshHash) return false;
  state.loginDead = false;
  state.loginDeadReason = undefined;
  state.deadRefreshHash = undefined;
  setSolControlSnapshot({ loginDead: false, loginDeadReason: undefined });
  logger("control: new Sol login detected; clearing login death");
  return true;
}

export interface SolTickDeps {
  home: string;
  grantFile?: string;
  solSecretName?: string;
  solSecretNamespace?: string;
  now?: () => number;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  tokenUrl?: string;
  k8sApiUrl?: string;
  k8sNamespace?: string;
  k8sSecretName?: string;
  k8sToken?: string;
  k8sTokenFile?: string;
  k8sCaFile?: string;
  k8sCa?: string;
  k8sFetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  publish?: boolean;
  logger?: (message: string) => void;
}

export interface SolTickResult {
  enabled: boolean;
  refreshed: boolean;
  published: boolean;
  loginDead: boolean;
  loginDeadReason?: string;
}

async function readK8sToken(tokenFile: string): Promise<string> {
  try {
    return (await readFile(tokenFile, "utf8")).trim();
  } catch {
    return "";
  }
}

async function resolveK8sToken(deps: Pick<SolTickDeps, "k8sToken" | "k8sTokenFile">): Promise<string> {
  if (deps.k8sTokenFile) {
    const fresh = await readK8sToken(deps.k8sTokenFile);
    if (fresh) return fresh;
  }
  return deps.k8sToken ?? "";
}

async function resolveK8sCa(deps: Pick<SolTickDeps, "k8sCa" | "k8sCaFile">): Promise<string | undefined> {
  if (deps.k8sCa) return deps.k8sCa;
  if (!deps.k8sCaFile) return undefined;
  try {
    const { readK8sCa } = await import("./k8s_ca.ts");
    return readK8sCa(deps.k8sCaFile);
  } catch {
    return undefined;
  }
}

function isK8sAuthFailure(err: unknown): boolean {
  const message = errorMessage(err);
  return message.includes("(401)") || message.includes("(403)");
}

function secretTarget(deps: SolTickDeps): { namespace?: string; name?: string } {
  const name = deps.k8sSecretName ?? deps.solSecretName;
  const namespace = deps.k8sNamespace ?? deps.solSecretNamespace;
  return { namespace, name };
}

async function publishBearerDoc(
  text: string,
  grant: ChatGptCredentialRecord,
  deps: SolTickDeps,
  logger: (message: string) => void
): Promise<boolean> {
  if (deps.publish === false) return false;
  const k8sToken = await resolveK8sToken(deps);
  const { namespace, name } = secretTarget(deps);
  if (!deps.k8sApiUrl || !namespace || !name || !k8sToken) {
    logger("control: Sol K8s publish skipped (no API, namespace, name, or token)");
    return false;
  }
  if (!isPublishableSolBearerText(text)) {
    throw new Error("control: refusing to publish a Sol bearer that fails the token-only shape");
  }
  assertNoSolRefreshMaterial(text, grant);
  const publishWith = async (token: string): Promise<void> => {
    const ca = await resolveK8sCa(deps);
    let k8sFetch = deps.k8sFetchImpl ?? deps.fetchImpl ?? fetch;
    if (ca) {
      const { withK8sCa } = await import("./k8s_ca.ts");
      k8sFetch = withK8sCa(k8sFetch, ca);
    }
    await publishSolBearer(text, grant, {
      apiUrl: deps.k8sApiUrl as string,
      namespace: namespace as string,
      secretName: name as string,
      token,
      fetchImpl: k8sFetch,
    });
  };
  try {
    await publishWith(k8sToken);
  } catch (err) {
    if (deps.k8sTokenFile && isK8sAuthFailure(err)) {
      const retried = await resolveK8sToken(deps);
      if (retried && retried !== k8sToken) {
        try {
          await publishWith(retried);
          setSolControlSnapshot({
            lastPublishTimestampSeconds: Math.floor((deps.now?.() ?? Date.now()) / 1000),
          });
          return true;
        } catch (retryErr) {
          const snap = getSolControlSnapshot();
          setSolControlSnapshot({ publishFailures: snap.publishFailures + 1 });
          throw retryErr;
        }
      }
    }
    const snap = getSolControlSnapshot();
    setSolControlSnapshot({ publishFailures: snap.publishFailures + 1 });
    throw err;
  }
  setSolControlSnapshot({ lastPublishTimestampSeconds: Math.floor((deps.now?.() ?? Date.now()) / 1000) });
  return true;
}

/**
 * One Sol control tick. Disabled (no grant file, no Secret name) returns
 * `enabled: false` and never POSTs. Otherwise: refresh at half the observed
 * lifetime with the issued `client_id`, persist the rotated pair durably
 * before publishing, then ensure the Secret holds the current access token.
 * A refused grant latches and is never re-POSTed.
 */
export function runSolControlTick(state: SolControlRuntimeState, deps: SolTickDeps): Promise<SolTickResult> {
  return withSolControlLock(() => runSolControlTickLocked(state, deps));
}

async function runSolControlTickLocked(state: SolControlRuntimeState, deps: SolTickDeps): Promise<SolTickResult> {
  const logger = deps.logger ?? (() => {});
  const { name: secretName } = secretTarget(deps);
  if (!secretName) {
    return { enabled: false, refreshed: false, published: false, loginDead: false };
  }
  const path = await durableSolGrantPath(deps.home, deps.grantFile);
  const record = await readSolGrantFile(path);
  if (!record) {
    return { enabled: false, refreshed: false, published: false, loginDead: false };
  }
  const now = deps.now?.() ?? Date.now();
  const remainingMs = solAccessRemainingMs(record, now);
  const lifetimeMs = solTokenLifetimeMs(record);
  setSolControlSnapshot({
    remainingSeconds: remainingMs == null ? undefined : Math.floor(remainingMs / 1000),
    lifetimeSeconds: lifetimeMs == null ? undefined : Math.floor(lifetimeMs / 1000),
  });

  const currentRefresh = record.refreshToken;
  if (state.loginDead && !clearStaleSolLoginDead(state, currentRefresh, logger)) {
    setSolControlSnapshot({ loginDead: true, loginDeadReason: state.loginDeadReason });
    return {
      enabled: true,
      refreshed: false,
      published: false,
      loginDead: true,
      loginDeadReason: state.loginDeadReason,
    };
  }

  if (!currentRefresh || !isIssuedChatGptClientId(record.clientId)) {
    return { enabled: true, refreshed: false, published: false, loginDead: false };
  }

  if (shouldRefreshSol(record, now)) {
    let rotated: SolRefreshResult;
    try {
      rotated = await coalescedPostSolRefresh(currentRefresh, record.clientId, {
        fetchImpl: deps.fetchImpl,
        tokenUrl: deps.tokenUrl ?? solRefreshTokenUrl(),
        nowMs: now,
      });
    } catch (err) {
      if (err instanceof SolLoginDeadError) {
        state.loginDead = true;
        state.loginDeadReason = err.reason;
        state.deadRefreshHash = refreshHash(currentRefresh);
        setSolControlSnapshot({ loginDead: true, loginDeadReason: err.reason });
        logger(`control: Sol login dead (${err.reason}); run Sign in with ChatGPT on control to restore`);
        return { enabled: true, refreshed: false, published: false, loginDead: true, loginDeadReason: err.reason };
      }
      throw err;
    }

    const next: ChatGptCredentialRecord = {
      ...record,
      accessToken: rotated.accessToken,
      refreshToken: rotated.refreshToken ?? record.refreshToken,
      ...(rotated.idToken ? { idToken: rotated.idToken } : {}),
      expiresAtMs: rotated.expiresAtMs,
      savedAt: new Date(now).toISOString(),
    };
    await writeSolGrantDurably(path, next);
    const lastRefreshSec = Math.floor(now / 1000);
    const nextRemainingMs = solAccessRemainingMs(next, now);
    const nextLifetimeMs = solTokenLifetimeMs(next);
    setSolControlSnapshot({
      lastRefreshTimestampSeconds: lastRefreshSec,
      remainingSeconds: nextRemainingMs == null ? undefined : Math.floor(nextRemainingMs / 1000),
      lifetimeSeconds: nextLifetimeMs == null ? undefined : Math.floor(nextLifetimeMs / 1000),
    });
    logger(`control: refreshed the Sol access token on ${path} before publishing`);

    const bearer = buildSolBearerText(next);
    const published = await publishBearerDoc(bearer, next, deps, logger);
    if (published) state.lastPublishedAccessHash = tokenHash(rotated.accessToken);
    return { enabled: true, refreshed: true, published, loginDead: false };
  }

  const currentAccess = record.accessToken;
  if (!currentAccess || tokenHash(currentAccess) === state.lastPublishedAccessHash) {
    return { enabled: true, refreshed: false, published: false, loginDead: false };
  }
  const bearer = buildSolBearerText(record);
  const published = await publishBearerDoc(bearer, record, deps, logger);
  if (published) state.lastPublishedAccessHash = tokenHash(currentAccess);
  return { enabled: true, refreshed: false, published, loginDead: false };
}

/** Publish the current bearer without refreshing (startup). Disabled when unconfigured. */
export function publishCurrentSolBearer(deps: SolTickDeps, state?: SolControlRuntimeState): Promise<boolean> {
  return withSolControlLock(() => publishCurrentSolBearerLocked(deps, state));
}

async function publishCurrentSolBearerLocked(deps: SolTickDeps, state?: SolControlRuntimeState): Promise<boolean> {
  const logger = deps.logger ?? (() => {});
  const { name: secretName } = secretTarget(deps);
  if (!secretName) return false;
  const path = await durableSolGrantPath(deps.home, deps.grantFile);
  const record = await readSolGrantFile(path);
  if (!record || !nonEmptyString(record.accessToken)) {
    logger("control: no Sol access token to publish at startup");
    return false;
  }
  let bearer: string;
  try {
    bearer = buildSolBearerText(record);
  } catch {
    logger("control: refusing to publish a Sol bearer that fails the token-only shape");
    return false;
  }
  if (!isPublishableSolBearerText(bearer)) {
    logger("control: refusing to publish a Sol bearer that fails the token-only shape");
    return false;
  }
  try {
    assertNoSolRefreshMaterial(bearer, record);
  } catch {
    logger("control: refusing to publish a Sol bearer that fails the token-only shape");
    return false;
  }
  const published = await publishBearerDoc(bearer, record, deps, logger);
  if (published && state) state.lastPublishedAccessHash = tokenHash(record.accessToken);
  return published;
}
