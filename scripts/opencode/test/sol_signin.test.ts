import { afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChatGptCredentialRecord,
  PI_CHATGPT_DIRECT_SCOPE,
  PI_CHATGPT_DYNAMIC_CLIENT_ID,
  PI_CHATGPT_REQUIRED_SCOPES,
  PI_CHATGPT_RESOURCE,
} from "../src/pi_chatgpt.ts";
import {
  newSolControlRuntimeState,
  readSolGrantFile,
  resetSolControlMetricsForTests,
  runSolControlTick,
  type SolControlRuntimeState,
  writeSolGrantDurably,
} from "../src/sol_control.ts";
import { verifySolIdToken } from "../src/sol_id_token.ts";
import {
  SOL_SIGNIN_CANCEL_PATH,
  SOL_SIGNIN_FINISH_PATH,
  SOL_SIGNIN_START_PATH,
  SOL_SIGNIN_STATUS_PATH,
} from "../src/sol_paths.ts";
import {
  createSolSigninHandler,
  isSolHostId,
  resolveSolSignInHostId,
  SOL_HOST_ID_FILE_SUFFIX,
  SOL_SIGNIN_AGENT_NAME_HINT,
  SOL_SIGNIN_ATTEMPT_TTL_MS,
  SOL_SIGNIN_CALLBACK_HOST,
  SOL_SIGNIN_CALLBACK_PATH,
  SOL_SIGNIN_TARGET,
  solHostIdPath,
} from "../src/sol_signin.ts";

const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 });
const OTHER_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PUBLIC_JWK = {
  ...(KEY.publicKey.export({ format: "jwk" }) as Record<string, unknown>),
  kid: "sol-test-k1",
  alg: "RS256",
  use: "sig",
};

const BASE_NOW = Date.parse("2030-01-01T00:00:00Z");
const TOKEN_URL = "https://token.sol.test/api/accounts/oauth/token";
const JWKS_URL = "https://jwks.sol.test/.well-known/jwks.json";
const K8S_URL = "https://k8s.sol.test";
const DEFAULT_HOST_ID = "urn:uuid:11111111-1111-4111-8111-111111111111";

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function makeIdToken(
  claims: Record<string, unknown>,
  opts: { alg?: string; kid?: string; key?: typeof KEY.privateKey } = {}
): string {
  const header = { alg: opts.alg ?? "RS256", typ: "JWT", kid: opts.kid ?? "sol-test-k1" };
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(claims));
  const sig = sign("RSA-SHA256", Buffer.from(`${h}.${p}`), opts.key ?? KEY.privateKey);
  return `${h}.${p}.${b64url(sig)}`;
}

function baseClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: "https://auth.openai.com",
    aud: "oaiapp_issued1",
    exp: Math.floor((BASE_NOW + 3_600_000) / 1000),
    nonce: "nonce-placeholder",
    sub: "sub-operator-1",
    email: "operator@example.test",
    ...overrides,
  };
}

function grantRecord(overrides: Partial<ChatGptCredentialRecord> = {}): ChatGptCredentialRecord {
  return {
    subject: "sub-saved",
    clientId: "oaiapp_saved1",
    extAgentHostId: DEFAULT_HOST_ID,
    accessToken: "sol-access-saved",
    refreshToken: "sol-refresh-saved",
    idToken: makeIdToken(baseClaims({ aud: "oaiapp_saved1", sub: "sub-saved", nonce: "saved-nonce" })),
    scopes: [...PI_CHATGPT_REQUIRED_SCOPES],
    expiresAtMs: BASE_NOW + 3_600_000,
    savedAt: new Date(BASE_NOW - 60_000).toISOString(),
    ...overrides,
  };
}

function tokenSuccess(opts: {
  nonce: string;
  clientId: string;
  sub?: string;
  iss?: string;
  aud?: string | string[];
  exp?: number;
  scope?: string;
  access?: string;
  refresh?: string;
  idToken?: string;
  expiresIn?: unknown;
  tokenType?: string;
  extra?: Record<string, unknown>;
}): Response {
  const idToken =
    opts.idToken ??
    makeIdToken(
      baseClaims({
        iss: opts.iss ?? "https://auth.openai.com",
        aud: opts.aud ?? opts.clientId,
        exp: opts.exp ?? Math.floor((BASE_NOW + 3_600_000) / 1000),
        nonce: opts.nonce,
        sub: opts.sub ?? "sub-operator-1",
      })
    );
  const body: Record<string, unknown> = {
    access_token: opts.access ?? "sol-access-login-1",
    refresh_token: opts.refresh ?? "sol-refresh-login-1",
    id_token: idToken,
    expires_in: opts.expiresIn === undefined ? 3_600 : opts.expiresIn,
    scope: opts.scope ?? PI_CHATGPT_REQUIRED_SCOPES.join(" "),
    token_type: opts.tokenType ?? "Bearer",
    ...(opts.extra ?? {}),
  };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function jwksResponse(keys: unknown[] = [PUBLIC_JWK]): Response {
  return new Response(JSON.stringify({ keys }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

class SolFake {
  readonly home: string;
  readonly grantFile: string;
  readonly hostIdFile: string;
  readonly state: SolControlRuntimeState;
  readonly logs: string[] = [];
  readonly tokenCalls: Array<{ form: URLSearchParams; init: RequestInit }> = [];
  readonly jwksCalls: Array<RequestInit | undefined> = [];
  readonly secretWrites: Array<{ body: string; text: string }> = [];
  nowMs = BASE_NOW;
  tokenHandler: (form: URLSearchParams, init: RequestInit) => Response | Promise<Response> = () =>
    new Response("unexpected token request", { status: 500 });
  jwksHandler: (init?: RequestInit) => Response | Promise<Response> = () => jwksResponse();
  secretBody: string | undefined;
  secretFailOnce = false;
  writeGrant?: (path: string, record: ChatGptCredentialRecord) => Promise<void>;
  readonly handler: (request: Request) => Promise<Response>;
  readonly fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;

  constructor(opts: { home: string; solSecretName?: string }) {
    this.home = opts.home;
    this.grantFile = join(opts.home, ".chatgpt-oss", "grant.json");
    this.hostIdFile = solHostIdPath(this.grantFile);
    this.state = newSolControlRuntimeState();
    this.fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url === TOKEN_URL) {
        const form = new URLSearchParams(String(init?.body ?? ""));
        this.tokenCalls.push({ form, init: init ?? {} });
        return this.tokenHandler(form, init ?? {});
      }
      if (url === JWKS_URL) {
        this.jwksCalls.push(init);
        return this.jwksHandler(init);
      }
      if (url.startsWith(K8S_URL)) return this.k8sFetch(url, init);
      throw new Error(`unexpected fetch ${url}`);
    };
    this.handler = createSolSigninHandler({
      home: this.home,
      grantFile: this.grantFile,
      solSecretName: opts.solSecretName ?? "sol-bearer",
      state: this.state,
      tokenUrl: TOKEN_URL,
      jwksUrl: JWKS_URL,
      now: () => this.nowMs,
      fetchImpl: this.fetchImpl,
      logger: (message) => this.logs.push(message),
      ...(this.writeGrant ? { writeGrant: this.writeGrant } : {}),
    });
  }

  private async k8sFetch(url: string, init?: RequestInit): Promise<Response> {
    void url;
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "GET") {
      if (!this.secretBody) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify({ metadata: { resourceVersion: "rv-1" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (method === "POST" || method === "PUT") {
      if (this.secretFailOnce) {
        this.secretFailOnce = false;
        return new Response("publish failed", { status: 500 });
      }
      const body = String(init?.body ?? "");
      const parsed = JSON.parse(body) as { data?: Record<string, string> };
      const text = Buffer.from(parsed.data?.access_token ?? "", "base64").toString("utf8");
      this.secretWrites.push({ body, text });
      this.secretBody = body;
      return new Response(JSON.stringify({}), { status: method === "POST" ? 201 : 200 });
    }
    return new Response("method", { status: 405 });
  }
}

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function makeEnv(opts: { solSecretName?: string } = {}): Promise<SolFake> {
  const home = await mkdtemp(join(tmpdir(), "jumi-sol-signin-"));
  dirs.push(home);
  return new SolFake({ home, ...(opts.solSecretName !== undefined ? { solSecretName: opts.solSecretName } : {}) });
}

function request(
  env: SolFake,
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    rawBody?: string;
    actor?: string | null;
    origin?: string | null;
    contentType?: string | null;
    query?: string;
    headers?: Record<string, string>;
  } = {}
): Request {
  void env;
  const method = opts.method ?? (path === SOL_SIGNIN_STATUS_PATH ? "GET" : "POST");
  const headers = new Headers();
  if (opts.actor !== null) headers.set("X-Forwarded-User", opts.actor ?? "operator");
  headers.set("X-Forwarded-Proto", "https");
  headers.set("X-Forwarded-Host", "board.example");
  if (method !== "GET") {
    if (opts.contentType !== null) headers.set("Content-Type", opts.contentType ?? "application/json");
    if (opts.origin !== null) headers.set("Origin", opts.origin ?? "https://board.example");
  }
  for (const [key, value] of Object.entries(opts.headers ?? {})) headers.set(key, value);
  const raw =
    opts.rawBody !== undefined ? opts.rawBody : opts.body === undefined ? undefined : JSON.stringify(opts.body);
  return new Request(`http://control:3010${path}${opts.query ?? ""}`, {
    method,
    headers,
    ...(raw !== undefined ? { body: raw } : {}),
  });
}

async function call(
  env: SolFake,
  path: string,
  opts: Parameters<typeof request>[2] = {}
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const res = await env.handler(request(env, path, opts));
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body, headers: res.headers };
}

interface Started {
  status: number;
  body: Record<string, unknown>;
  link: URL;
  params: URLSearchParams;
  redirectUri: string;
  state: string;
  nonce: string;
  challenge: string;
  clientId: string;
  hostId: string;
  expiresAt: number;
}

async function start(env: SolFake, actor = "operator"): Promise<Started> {
  const out = await call(env, SOL_SIGNIN_START_PATH, { actor, body: {} });
  if (out.status !== 200 || typeof out.body.url !== "string") {
    throw new Error(`start failed: ${JSON.stringify(out.body)}`);
  }
  const link = new URL(out.body.url);
  const params = link.searchParams;
  return {
    status: out.status,
    body: out.body,
    link,
    params,
    redirectUri: String(params.get("redirect_uri")),
    state: String(params.get("state")),
    nonce: String(params.get("nonce")),
    challenge: String(params.get("code_challenge")),
    clientId: String(params.get("client_id")),
    hostId: String(params.get("ext_agent_host_id")),
    expiresAt: Number(out.body.expiresAt),
  };
}

function callbackUrl(
  started: Started,
  params: Record<string, string | undefined>,
  opts: { omit?: string[]; suffix?: string } = {}
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (opts.omit?.includes(key)) continue;
    if (value !== undefined) search.set(key, value);
  }
  return `${started.redirectUri}${search.toString() ? `?${search.toString()}` : ""}${opts.suffix ?? ""}`;
}

async function finish(env: SolFake, url: string, actor = "operator") {
  return call(env, SOL_SIGNIN_FINISH_PATH, { actor, body: { url } });
}

async function statusOf(env: SolFake, actor = "operator") {
  return call(env, SOL_SIGNIN_STATUS_PATH, { actor });
}

async function waitStatus(
  env: SolFake,
  predicate: (body: Record<string, unknown>) => boolean,
  timeoutMs = 3_000
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    const out = await statusOf(env);
    last = out.body;
    if (out.status === 200 && predicate(out.body)) return out.body;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for Sol status: ${JSON.stringify(last)}`);
}

function grantState(body: Record<string, unknown>): Record<string, unknown> {
  return (body.grant ?? {}) as Record<string, unknown>;
}

function attemptState(body: Record<string, unknown>): Record<string, unknown> {
  return (body.attempt ?? {}) as Record<string, unknown>;
}

function tickDeps(env: SolFake, overrides: Record<string, unknown> = {}) {
  return {
    home: env.home,
    grantFile: env.grantFile,
    solSecretName: "sol-bearer",
    solSecretNamespace: "ns",
    now: () => env.nowMs,
    fetchImpl: env.fetchImpl,
    tokenUrl: TOKEN_URL,
    k8sApiUrl: K8S_URL,
    k8sToken: "sa-token",
    k8sFetchImpl: env.fetchImpl,
    logger: (message: string) => env.logs.push(message),
    ...overrides,
  };
}

async function writeGrantFile(env: SolFake, record: ChatGptCredentialRecord): Promise<void> {
  await writeSolGrantDurably(env.grantFile, record);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function loginFlow(
  env: SolFake,
  opts: {
    callbackClientId?: string;
    sub?: string;
    access?: string;
    refresh?: string;
    scope?: string;
  } = {}
): Promise<{
  started: Started;
  finishStatus: number;
  finishBody: Record<string, unknown>;
  final: Record<string, unknown>;
}> {
  const started = await start(env);
  env.tokenHandler = (form) =>
    tokenSuccess({
      nonce: started.nonce,
      clientId: String(form.get("client_id")),
      sub: opts.sub,
      access: opts.access,
      refresh: opts.refresh,
      scope: opts.scope,
    });
  const out = await finish(
    env,
    callbackUrl(started, {
      code: "flow-code",
      state: started.state,
      client_id: opts.callbackClientId ?? "oaiapp_issued1",
    })
  );
  const final = await waitStatus(
    env,
    (body) => attemptState(body).state !== "waiting" && attemptState(body).state !== "finishing"
  );
  return { started, finishStatus: out.status, finishBody: out.body, final };
}

describe("sol sign-in status and start", () => {
  test("status distinguishes missing grant, disabled, storage error, and legacy manual reimport", async () => {
    resetSolControlMetricsForTests();
    const env = await makeEnv();
    let out = await statusOf(env);
    expect(out.status).toBe(200);
    expect(out.headers.get("Cache-Control")).toBe("no-store");
    expect(out.body.enabled).toBe(true);
    expect(out.body.canStart).toBe(true);
    expect(grantState(out.body)).toMatchObject({
      state: "missing",
      saved: false,
      pending: false,
      bearerPublished: false,
    });
    expect(attemptState(out.body)).toMatchObject({ state: "idle" });

    const disabled = await makeEnv({ solSecretName: "" });
    out = await statusOf(disabled);
    expect(out.status).toBe(200);
    expect(out.body.enabled).toBe(false);
    expect(out.body.canStart).toBe(false);
    expect(out.body.startBlockedReason).toBe("disabled");
    const disabledStart = await call(disabled, SOL_SIGNIN_START_PATH, { body: {} });
    expect(disabledStart.status).toBe(409);
    expect(disabledStart.body.code).toBe("disabled");

    const invalid = await makeEnv();
    await mkdir(join(invalid.home, ".chatgpt-oss"), { recursive: true });
    await writeFile(invalid.grantFile, "{not json");
    out = await statusOf(invalid);
    expect(out.status).toBe(500);
    expect(out.body.code).toBe("storage_error");
    const invalidStart = await call(invalid, SOL_SIGNIN_START_PATH, { body: {} });
    expect(invalidStart.status).toBe(500);
    expect(invalidStart.body.code).toBe("storage_error");

    const blank = await makeEnv();
    await mkdir(join(blank.home, ".chatgpt-oss"), { recursive: true });
    await writeFile(blank.grantFile, "   \n");
    out = await statusOf(blank);
    expect(out.status).toBe(200);
    expect(grantState(out.body).state).toBe("missing");
    expect(out.body.canStart).toBe(true);

    const legacy = await makeEnv();
    await writeGrantFile(legacy, grantRecord({ subject: undefined, idToken: undefined }));
    out = await statusOf(legacy);
    expect(out.status).toBe(200);
    expect(grantState(out.body)).toMatchObject({
      state: "reauthorization_required",
      reason: "manual_reimport_required",
      saved: true,
    });
    expect(out.body.canStart).toBe(false);
    expect(out.body.startBlockedReason).toBe("manual_reimport_required");
    const legacyStart = await call(legacy, SOL_SIGNIN_START_PATH, { body: {} });
    expect(legacyStart.status).toBe(409);
    expect(legacyStart.body.code).toBe("manual_reimport_required");
  });

  test("writes require edge identity, bounded JSON, present matching Origin, and no target fields", async () => {
    resetSolControlMetricsForTests();
    const env = await makeEnv();
    expect((await call(env, SOL_SIGNIN_STATUS_PATH, { actor: null })).status).toBe(401);
    expect((await call(env, SOL_SIGNIN_START_PATH, { actor: null, body: {} })).status).toBe(401);
    expect((await call(env, SOL_SIGNIN_START_PATH, { body: {}, contentType: "text/plain" })).status).toBe(400);
    const noOrigin = await call(env, SOL_SIGNIN_START_PATH, { body: {}, origin: null });
    expect(noOrigin.status).toBe(403);
    expect(noOrigin.body.error).toBe("forbidden");
    const foreign = await call(env, SOL_SIGNIN_START_PATH, { body: {}, origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    expect((await call(env, SOL_SIGNIN_START_PATH, { body: {}, query: "?target=worker-1" })).status).toBe(400);
    expect((await call(env, SOL_SIGNIN_STATUS_PATH, { query: "?ordinal=worker-0" })).status).toBe(400);
    expect((await call(env, SOL_SIGNIN_START_PATH, { body: { target: "worker-1" } })).status).toBe(400);
    expect((await call(env, SOL_SIGNIN_START_PATH, { body: { actor: "mallory" } })).status).toBe(400);
    expect((await call(env, SOL_SIGNIN_START_PATH, { method: "GET" })).status).toBe(405);
    const tooBig = await call(env, SOL_SIGNIN_START_PATH, {
      rawBody: JSON.stringify({ pad: "x".repeat(20_000) }),
    });
    expect(tooBig.status).toBe(413);
    const finishWrong = await call(env, SOL_SIGNIN_FINISH_PATH, {
      body: { url: "http://127.0.0.1:5555/auth/callback", actor: "mallory" },
    });
    expect(finishWrong.status).toBe(400);
    for (const out of [
      await call(env, SOL_SIGNIN_STATUS_PATH),
      await call(env, SOL_SIGNIN_START_PATH, { body: {} }),
      await call(env, SOL_SIGNIN_CANCEL_PATH, { body: {} }),
    ]) {
      expect(out.headers.get("Cache-Control")).toBe("no-store");
    }
  });

  test("start issues one owner-shared link with PKCE, dynamic client first registration, and persisted host id", async () => {
    resetSolControlMetricsForTests();
    const env = await makeEnv();
    const started = await start(env);
    expect(started.link.origin).toBe("https://auth.openai.com");
    expect(started.link.pathname).toBe("/api/accounts/authorize");
    const keys = [...started.params.keys()].sort();
    expect(keys).toEqual(
      [
        "agent_name_hint",
        "client_id",
        "code_challenge",
        "code_challenge_method",
        "ext_agent_host_id",
        "nonce",
        "redirect_uri",
        "resource",
        "response_type",
        "scope",
        "state",
      ].sort()
    );
    expect(started.body.target).toBe(SOL_SIGNIN_TARGET);
    expect(started.params.get("client_id")).toBe(PI_CHATGPT_DYNAMIC_CLIENT_ID);
    expect(started.params.get("agent_name_hint")).toBe(SOL_SIGNIN_AGENT_NAME_HINT);
    expect(started.params.get("agent_name_hint")).toBe("Jumi");
    expect(started.params.get("response_type")).toBe("code");
    expect(started.params.get("resource")).toBe(PI_CHATGPT_RESOURCE);
    expect(started.params.get("scope")).toBe(PI_CHATGPT_REQUIRED_SCOPES.join(" "));
    expect(started.params.get("code_challenge_method")).toBe("S256");
    expect(started.params.get("state")).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(started.params.get("nonce")).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(started.params.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(isSolHostId(started.hostId)).toBe(true);
    expect(started.hostId).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const redirect = new URL(started.redirectUri);
    expect(redirect.protocol).toBe("http:");
    expect(redirect.hostname).toBe(SOL_SIGNIN_CALLBACK_HOST);
    expect(redirect.hostname).toBe("127.0.0.1");
    expect(redirect.pathname).toBe(SOL_SIGNIN_CALLBACK_PATH);
    expect(redirect.pathname).toBe("/auth/callback");
    const port = Number.parseInt(redirect.port, 10);
    expect(port).toBeGreaterThanOrEqual(49_152);
    expect(port).toBeLessThanOrEqual(65_535);
    expect(started.expiresAt).toBe(BASE_NOW + SOL_SIGNIN_ATTEMPT_TTL_MS);
    expect(env.tokenCalls).toHaveLength(0);
    expect(env.secretWrites).toHaveLength(0);
    await expect(stat(env.grantFile)).rejects.toThrow();
    const hostFileStat = await stat(env.hostIdFile);
    expect(hostFileStat.mode & 0o777).toBe(0o600);
    expect((await readFile(env.hostIdFile, "utf8")).trim()).toBe(started.hostId);

    const [a, b] = await Promise.all([
      call(env, SOL_SIGNIN_START_PATH, { body: {} }),
      call(env, SOL_SIGNIN_START_PATH, { body: {} }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.url).toBe(started.link.toString());
    expect(b.body.url).toBe(started.link.toString());
    expect(a.body.expiresAt).toBe(started.expiresAt);
    expect(b.body.expiresAt).toBe(started.expiresAt);
    expect(a.body.redirectUri).toBe(started.redirectUri);

    const otherStatus = await statusOf(env, "mallory");
    expect(otherStatus.status).toBe(200);
    expect(attemptState(otherStatus.body)).toEqual({ state: "busy" });
    const otherJson = JSON.stringify(otherStatus.body);
    expect(otherJson).not.toContain(started.state);
    expect(otherJson).not.toContain(started.nonce);
    expect(otherJson).not.toContain(started.hostId);
    expect(otherJson).not.toContain(started.redirectUri);
    expect(otherJson).not.toContain(started.link.toString());
    const otherStart = await call(env, SOL_SIGNIN_START_PATH, { actor: "mallory", body: {} });
    expect(otherStart.status).toBe(409);
    expect(otherStart.body.code).toBe("busy");
    expect(JSON.stringify(otherStart.body)).not.toContain(started.link.toString());
    const otherCancel = await call(env, SOL_SIGNIN_CANCEL_PATH, { actor: "mallory", body: {} });
    expect(otherCancel.status).toBe(409);
    expect(otherCancel.body.code).toBe("busy");
    expect(attemptState((await statusOf(env)).body)).toMatchObject({
      state: "waiting",
      url: started.link.toString(),
      redirectUri: started.redirectUri,
      expiresAt: started.expiresAt,
    });

    const cancelled = await call(env, SOL_SIGNIN_CANCEL_PATH, { body: {} });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.state).toBe("cancelled");
    expect(attemptState((await statusOf(env)).body)).toMatchObject({ state: "cancelled" });
    const stale = await call(env, SOL_SIGNIN_CANCEL_PATH, { body: {} });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("stale");
    await expect(stat(env.grantFile)).rejects.toThrow();
    expect(env.secretWrites).toHaveLength(0);

    const again = await start(env);
    expect(again.link.toString()).not.toBe(started.link.toString());
    expect(again.redirectUri).not.toBe(started.redirectUri);
    expect(again.hostId).toBe(started.hostId);
  });

  test("start reuses a saved grant's issued client and host id, reuses saved ordinal id, and blocks conflicts or invalid records", async () => {
    resetSolControlMetricsForTests();
    const env = await makeEnv();
    const saved = grantRecord({ clientId: "oaiapp_existing", extAgentHostId: DEFAULT_HOST_ID });
    await writeGrantFile(env, saved);
    const beforeGrant = await readFile(env.grantFile, "utf8");
    const started = await start(env);
    expect(started.params.get("client_id")).toBe("oaiapp_existing");
    expect(started.params.has("agent_name_hint")).toBe(false);
    expect(started.hostId).toBe(DEFAULT_HOST_ID);
    expect(await readFile(env.grantFile, "utf8")).toBe(beforeGrant);
    expect((await readFile(env.hostIdFile, "utf8")).trim()).toBe(DEFAULT_HOST_ID);
    expect((await stat(env.hostIdFile)).mode & 0o777).toBe(0o600);
    expect(env.tokenCalls).toHaveLength(0);
    expect(env.secretWrites).toHaveLength(0);
    await call(env, SOL_SIGNIN_CANCEL_PATH, { body: {} });

    await rm(env.grantFile);
    const noGrant = await start(env);
    expect(noGrant.hostId).toBe(DEFAULT_HOST_ID);
    expect(noGrant.params.get("client_id")).toBe(PI_CHATGPT_DYNAMIC_CLIENT_ID);
    expect(noGrant.params.get("agent_name_hint")).toBe("Jumi");
    await call(env, SOL_SIGNIN_CANCEL_PATH, { body: {} });

    await rm(env.hostIdFile);
    const fresh = await start(env);
    expect(isSolHostId(fresh.hostId)).toBe(true);
    expect(fresh.hostId).not.toBe(DEFAULT_HOST_ID);
    expect((await readFile(env.hostIdFile, "utf8")).trim()).toBe(fresh.hostId);
    await call(env, SOL_SIGNIN_CANCEL_PATH, { body: {} });

    const conflict = await makeEnv();
    const otherHostId = "urn:uuid:22222222-2222-4222-8222-222222222222";
    await writeGrantFile(conflict, grantRecord({ extAgentHostId: otherHostId }));
    await mkdir(join(conflict.home, ".chatgpt-oss"), { recursive: true });
    await writeFile(conflict.hostIdFile, `${DEFAULT_HOST_ID}\n`, { mode: 0o600 });
    const conflictStatus = await statusOf(conflict);
    expect(conflictStatus.status).toBe(200);
    expect(conflictStatus.body.canStart).toBe(false);
    expect(conflictStatus.body.startBlockedReason).toBe("host_id_conflict");
    const conflictStart = await call(conflict, SOL_SIGNIN_START_PATH, { body: {} });
    expect(conflictStart.status).toBe(409);
    expect(conflictStart.body.code).toBe("host_id_conflict");

    const invalidHost = await makeEnv();
    await mkdir(join(invalidHost.home, ".chatgpt-oss"), { recursive: true });
    await writeFile(invalidHost.hostIdFile, "not-a-host-id\n");
    expect((await statusOf(invalidHost)).body.code).toBe("storage_error");
    const invalidHostStart = await call(invalidHost, SOL_SIGNIN_START_PATH, { body: {} });
    expect(invalidHostStart.status).toBe(500);
    expect(invalidHostStart.body.code).toBe("storage_error");

    const persistFail = await makeEnv();
    await mkdir(join(persistFail.home, ".chatgpt-oss"), { recursive: true });
    await mkdir(persistFail.hostIdFile);
    const persistFailStart = await call(persistFail, SOL_SIGNIN_START_PATH, { body: {} });
    expect(persistFailStart.status).toBe(500);
    expect(persistFailStart.body.code).toBe("storage_error");
    expect(isSolHostId(DEFAULT_HOST_ID)).toBe(true);
    expect(SOL_HOST_ID_FILE_SUFFIX).toBe(".host-id");
  });

  test("resolveSolSignInHostId validates and persists the chosen id", async () => {
    const env = await makeEnv();
    const path = join(env.home, ".chatgpt-oss", "grant.json");
    const resolved = await resolveSolSignInHostId(path, undefined);
    expect(isSolHostId(resolved)).toBe(true);
    expect(solHostIdPath(path)).toBe(env.hostIdFile);
    expect(await resolveSolSignInHostId(path, undefined)).toBe(resolved);
  });
});

describe("sol sign-in finish validation and claim", () => {
  test("failed callback checks leave the waiting attempt untouched", async () => {
    resetSolControlMetricsForTests();
    const env = await makeEnv();
    const started = await start(env);
    const valid = callbackUrl(started, { code: "code-1", state: started.state, client_id: "oaiapp_issued1" });
    const wrongPort = valid.replace(started.redirectUri, started.redirectUri.replace(/:\d+\//, ":65530/"));
    for (const bad of [
      wrongPort,
      valid.replace("/auth/callback", "/other"),
      valid.replace("http://127.0.0.1", "http://127.0.0.2"),
      `${valid}#fragment`,
      valid.replace(`state=${started.state}`, `state=${started.state}&state=${started.state}`),
      callbackUrl(started, { code: "code-1", state: "wrong-state", client_id: "oaiapp_issued1" }),
      callbackUrl(started, { code: "code-1", client_id: "oaiapp_issued1" }),
      callbackUrl(started, { code: "code-1", state: started.state, client_id: "oaiapp_issued1" }).replace(
        "?",
        "?dup=1&dup=2&"
      ),
    ]) {
      const out = await finish(env, bad);
      expect([400, 409]).toContain(out.status);
      const still = await statusOf(env);
      expect(attemptState(still.body)).toMatchObject({
        state: "waiting",
        url: started.link.toString(),
        redirectUri: started.redirectUri,
        expiresAt: started.expiresAt,
      });
    }
    const other = await finish(env, valid, "mallory");
    expect(other.status).toBe(409);
    expect(other.body.code).toBe("busy");
    expect(attemptState((await statusOf(env)).body).state).toBe("waiting");
    expect(env.tokenCalls).toHaveLength(0);

    env.nowMs = started.expiresAt + 1;
    const expired = await finish(env, valid);
    expect(expired.status).toBe(409);
    expect(expired.body.code).toBe("expired");
    expect(attemptState((await statusOf(env)).body).state).toBe("expired");
    expect(env.tokenCalls).toHaveLength(0);
    const staleCancel = await call(env, SOL_SIGNIN_CANCEL_PATH, { body: {} });
    expect(staleCancel.status).toBe(409);
    expect(staleCancel.body.code).toBe("stale");
    await expect(stat(env.grantFile)).rejects.toThrow();
    expect(env.secretWrites).toHaveLength(0);
  });

  test("OAuth errors and callback-only failures end without exchange and never echo pasted data", async () => {
    resetSolControlMetricsForTests();
    const cases: Array<{
      name: string;
      params: (s: Started) => Record<string, string | undefined>;
      expectedState: string;
      expectedCode: string;
    }> = [
      {
        name: "denied",
        params: (s) => ({ error: "access_denied", state: s.state }),
        expectedState: "denied",
        expectedCode: "oauth_denied",
      },
      {
        name: "oauth error",
        params: (s) => ({ error: "server_error", state: s.state }),
        expectedState: "failed",
        expectedCode: "oauth_error",
      },
      {
        name: "missing code",
        params: (s) => ({ state: s.state }),
        expectedState: "failed",
        expectedCode: "missing_code",
      },
      {
        name: "missing registration client",
        params: (s) => ({ code: "c1", state: s.state }),
        expectedState: "failed",
        expectedCode: "missing_client",
      },
      {
        name: "dynamic registration client",
        params: (s) => ({ code: "c1", state: s.state, client_id: PI_CHATGPT_DYNAMIC_CLIENT_ID }),
        expectedState: "failed",
        expectedCode: "missing_client",
      },
    ];
    for (const entry of cases) {
      const env = await makeEnv();
      const started = await start(env);
      const url = callbackUrl(started, entry.params(started));
      const out = await finish(env, url);
      expect(out.status).toBe(400);
      expect(out.body.state).toBe(entry.expectedState);
      expect(out.body.code).toBe(entry.expectedCode);
      expect(env.tokenCalls).toHaveLength(0);
      const status = await statusOf(env);
      expect(attemptState(status.body)).toMatchObject({
        state: entry.expectedState,
        code: entry.expectedCode,
      });
      expect(JSON.stringify(out.body)).not.toContain(started.state);
      expect(JSON.stringify(out.body)).not.toContain(started.redirectUri);
      expect(JSON.stringify(status.body)).not.toContain(url);
      expect(JSON.stringify(status.body)).not.toContain("auth-code");
      expect(env.logs.join("\n")).not.toContain(started.state);
      expect(env.logs.join("\n")).not.toContain(url);
      await expect(stat(env.grantFile)).rejects.toThrow();
      expect(env.secretWrites).toHaveLength(0);
    }

    const changed = await makeEnv();
    await writeGrantFile(changed, grantRecord({ clientId: "oaiapp_existing", subject: "sub-existing" }));
    const started = await start(changed);
    const changedOut = await finish(
      changed,
      callbackUrl(started, { code: "c1", state: started.state, client_id: "oaiapp_other" })
    );
    expect(changedOut.status).toBe(400);
    expect(changedOut.body.code).toBe("changed_client");
    expect(changed.tokenCalls).toHaveLength(0);

    const omitted = await start(changed);
    changed.tokenHandler = (form) =>
      tokenSuccess({
        nonce: omitted.nonce,
        clientId: String(form.get("client_id")),
        sub: "sub-existing",
        access: "sol-access-returning",
        refresh: "sol-refresh-returning",
      });
    const omittedOut = await finish(changed, callbackUrl(omitted, { code: "c1", state: omitted.state }));
    expect(omittedOut.status).toBe(202);
    await waitStatus(changed, (body) => attemptState(body).state === "saved");
    expect(changed.tokenCalls[0]?.form.get("client_id")).toBe("oaiapp_existing");
  });

  test("claim once acknowledges promptly, refuses concurrent writes, and never auto-replays", async () => {
    resetSolControlMetricsForTests();
    const env = await makeEnv();
    const started = await start(env);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    env.tokenHandler = async (form) => {
      entered();
      await gate;
      return tokenSuccess({
        nonce: started.nonce,
        clientId: String(form.get("client_id")),
        access: "sol-access-claim",
        refresh: "sol-refresh-claim",
      });
    };
    const callback = callbackUrl(started, { code: "code-claim", state: started.state, client_id: "oaiapp_issued1" });
    const first = await finish(env, callback);
    expect(first.status).toBe(202);
    expect(first.body.state).toBe("finishing");
    await enteredPromise;
    expect(env.tokenCalls).toHaveLength(1);
    const finishing = await statusOf(env);
    expect(attemptState(finishing.body)).toMatchObject({ state: "finishing" });
    expect(JSON.stringify(finishing.body)).not.toContain(started.redirectUri);

    const otherStatus = await statusOf(env, "mallory");
    expect(attemptState(otherStatus.body)).toEqual({ state: "busy" });
    expect((await call(env, SOL_SIGNIN_START_PATH, { body: {} })).status).toBe(409);
    expect((await call(env, SOL_SIGNIN_START_PATH, { actor: "mallory", body: {} })).body.code).toBe("busy");
    expect((await call(env, SOL_SIGNIN_CANCEL_PATH, { body: {} })).status).toBe(409);
    const resubmit = await finish(env, callback);
    expect(resubmit.status).toBe(409);
    expect(resubmit.body.code).toBe("finishing");
    expect(env.tokenCalls).toHaveLength(1);

    release();
    await waitStatus(env, (body) => attemptState(body).state === "saved");
    const replay = await finish(env, callback);
    expect(replay.status).toBe(409);
    expect(env.tokenCalls).toHaveLength(1);
    expect(env.secretWrites).toHaveLength(0);
    const savedStatus = await statusOf(env);
    expect(grantState(savedStatus.body)).toMatchObject({
      state: "saved",
      saved: true,
      pending: true,
      bearerPublished: false,
    });
    expect(attemptState(savedStatus.body).state).toBe("saved");
  });
});

describe("sol sign-in exchange, validation, and save/publish", () => {
  test("first registration saves a verified 0600 grant and next tick publishes without restart", async () => {
    resetSolControlMetricsForTests();
    const env = await makeEnv();
    const started = await start(env);
    const issuedClient = "oaiapp_issued1";
    let tokenForm: URLSearchParams | undefined;
    env.tokenHandler = (form) => {
      tokenForm = form;
      return tokenSuccess({
        nonce: started.nonce,
        clientId: issuedClient,
        sub: "sub-operator-1",
        access: "sol-access-new",
        refresh: "sol-refresh-new",
      });
    };
    const callback = callbackUrl(started, {
      code: "auth-code-1",
      state: started.state,
      client_id: issuedClient,
    });
    const out = await finish(env, callback);
    expect(out.status).toBe(202);
    const final = await waitStatus(env, (body) => attemptState(body).state === "saved");
    expect(attemptState(final).state).toBe("saved");
    expect(env.tokenCalls).toHaveLength(1);
    expect(env.jwksCalls).toHaveLength(1);
    expect(env.secretWrites).toHaveLength(0);
    expect(tokenForm?.get("grant_type")).toBe("authorization_code");
    expect(tokenForm?.get("client_id")).toBe(issuedClient);
    expect(tokenForm?.get("client_id")).not.toBe(PI_CHATGPT_DYNAMIC_CLIENT_ID);
    expect(tokenForm?.get("code")).toBe("auth-code-1");
    expect(tokenForm?.get("redirect_uri")).toBe(started.redirectUri);
    expect(tokenForm?.get("resource")).toBe(PI_CHATGPT_RESOURCE);
    expect(tokenForm?.has("client_secret")).toBe(false);
    const verifier = tokenForm?.get("code_verifier") ?? "";
    expect(verifier).not.toBe("");
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(started.challenge);
    expect(env.tokenCalls[0]?.init.redirect).toBe("error");
    expect(env.jwksCalls[0]?.redirect).toBe("error");

    const grantStat = await stat(env.grantFile);
    expect(grantStat.mode & 0o777).toBe(0o600);
    const record = (await readSolGrantFile(env.grantFile)) as ChatGptCredentialRecord;
    expect(record.clientId).toBe(issuedClient);
    expect(record.extAgentHostId).toBe(started.hostId);
    expect(record.subject).toBe("sub-operator-1");
    expect(record.accessToken).toBe("sol-access-new");
    expect(record.refreshToken).toBe("sol-refresh-new");
    expect(record.idToken?.split(".")).toHaveLength(3);
    expect(record.scopes).toEqual([...PI_CHATGPT_REQUIRED_SCOPES]);
    expect(record.scopes).toContain(PI_CHATGPT_DIRECT_SCOPE);
    expect(record.expiresAtMs).toBe(env.nowMs + 3_600_000);
    expect(record.savedAt).toBe(new Date(env.nowMs).toISOString());
    const rawGrant = await readFile(env.grantFile, "utf8");
    expect(rawGrant).not.toContain(verifier);
    expect(rawGrant).not.toContain(started.nonce);
    expect(rawGrant).not.toContain(started.state);

    let status = await statusOf(env);
    expect(attemptState(status.body).state).toBe("saved");
    expect(grantState(status.body)).toMatchObject({
      state: "saved",
      saved: true,
      pending: true,
      bearerPublished: false,
    });
    expect(status.body.canStart).toBe(true);

    env.nowMs += 1_000;
    const tick = await runSolControlTick(env.state, tickDeps(env));
    expect(tick.enabled).toBe(true);
    expect(tick.refreshed).toBe(false);
    expect(tick.published).toBe(true);
    expect(env.tokenCalls).toHaveLength(1);
    expect(env.secretWrites).toHaveLength(1);
    expect(env.secretWrites[0]?.text).toBe("sol-access-new\n");
    const secretBody = env.secretWrites[0]?.body ?? "";
    expect(secretBody).not.toContain("sol-refresh-new");
    expect(secretBody).not.toContain(issuedClient);
    expect(secretBody).not.toContain(started.hostId);
    expect(secretBody).not.toContain("sub-operator-1");
    status = await statusOf(env);
    expect(grantState(status.body)).toMatchObject({
      state: "saved",
      saved: true,
      pending: false,
      bearerPublished: true,
    });

    const restarted = new SolFake({ home: env.home });
    restarted.nowMs = env.nowMs + 10_000;
    const restartedStatus = await statusOf(restarted);
    expect(grantState(restartedStatus.body)).toMatchObject({
      state: "saved",
      pending: true,
      bearerPublished: false,
    });
    const returning = await start(restarted);
    expect(returning.params.get("client_id")).toBe(issuedClient);
    expect(returning.params.has("agent_name_hint")).toBe(false);
    expect(returning.hostId).toBe(started.hostId);
    expect(returning.nonce).not.toBe(started.nonce);
    expect(returning.redirectUri).not.toBe(started.redirectUri);
    let returningForm: URLSearchParams | undefined;
    restarted.tokenHandler = (form) => {
      returningForm = form;
      return tokenSuccess({
        nonce: returning.nonce,
        clientId: String(form.get("client_id")),
        sub: "sub-operator-1",
        access: "sol-access-return2",
        refresh: "sol-refresh-return2",
      });
    };
    const returnFinish = await finish(
      restarted,
      callbackUrl(returning, { code: "auth-code-2", state: returning.state })
    );
    expect(returnFinish.status).toBe(202);
    await waitStatus(restarted, (body) => attemptState(body).state === "saved");
    expect(returningForm?.get("client_id")).toBe(issuedClient);
    const returnedRecord = (await readSolGrantFile(env.grantFile)) as ChatGptCredentialRecord;
    expect(returnedRecord.clientId).toBe(issuedClient);
    expect(returnedRecord.subject).toBe("sub-operator-1");
    expect(returnedRecord.extAgentHostId).toBe(started.hostId);
    expect(returnedRecord.accessToken).toBe("sol-access-return2");
    expect(returnedRecord.refreshToken).toBe("sol-refresh-return2");
    const tick2 = await runSolControlTick(restarted.state, tickDeps(restarted, { now: () => restarted.nowMs + 1 }));
    expect(tick2.published).toBe(true);
    expect(restarted.secretWrites.at(-1)?.text).toBe("sol-access-return2\n");
  });

  test("saved grant requires the same verified subject even when the client matches", async () => {
    resetSolControlMetricsForTests();
    const env = await makeEnv();
    const saved = grantRecord({ subject: "sub-old", clientId: "oaiapp_saved1" });
    await writeGrantFile(env, saved);
    const before = await readFile(env.grantFile, "utf8");
    const started = await start(env);
    env.tokenHandler = (form) =>
      tokenSuccess({
        nonce: started.nonce,
        clientId: String(form.get("client_id")),
        sub: "sub-new",
        access: "sol-access-wrong-sub",
        refresh: "sol-refresh-wrong-sub",
      });
    const out = await finish(env, callbackUrl(started, { code: "c1", state: started.state }));
    expect(out.status).toBe(202);
    const final = await waitStatus(
      env,
      (body) => attemptState(body).state !== "waiting" && attemptState(body).state !== "finishing"
    );
    expect(attemptState(final)).toMatchObject({ state: "failed", code: "subject_mismatch" });
    expect(env.tokenCalls).toHaveLength(1);
    expect(await readFile(env.grantFile, "utf8")).toBe(before);
    expect(env.secretWrites).toHaveLength(0);
    const raw = JSON.stringify(final);
    expect(raw).not.toContain("sub-new");
    expect(raw).not.toContain("sol-access-wrong-sub");
    expect(raw).not.toContain("sol-refresh-wrong-sub");
  });

  test("callback scope is required from the token response even when the saved grant already has direct scope", async () => {
    resetSolControlMetricsForTests();
    const env = await makeEnv();
    const saved = grantRecord({ subject: "sub-existing", clientId: "oaiapp_saved1" });
    await writeGrantFile(env, saved);
    const before = await readFile(env.grantFile, "utf8");
    const started = await start(env);
    env.tokenHandler = (form) =>
      tokenSuccess({
        nonce: started.nonce,
        clientId: String(form.get("client_id")),
        sub: "sub-existing",
        scope: "openid profile email offline_access resource.invoke",
        access: "sol-access-scope",
        refresh: "sol-refresh-scope",
      });
    await finish(env, callbackUrl(started, { code: "c1", state: started.state }));
    const final = await waitStatus(
      env,
      (body) => attemptState(body).state !== "waiting" && attemptState(body).state !== "finishing"
    );
    expect(attemptState(final)).toMatchObject({ state: "failed", code: "validation_error" });
    expect(await readFile(env.grantFile, "utf8")).toBe(before);
    expect(env.secretWrites).toHaveLength(0);
  });

  test("a failed publication is retried on the next tick without another login or refresh", async () => {
    resetSolControlMetricsForTests();
    const env = await makeEnv();
    const login = await loginFlow(env, { access: "sol-access-retry-pub", refresh: "sol-refresh-retry-pub" });
    expect(attemptState(login.final).state).toBe("saved");
    env.tokenCalls.length = 0;
    env.secretFailOnce = true;
    await expect(runSolControlTick(env.state, tickDeps(env))).rejects.toThrow();
    expect(env.tokenCalls).toHaveLength(0);
    expect(env.secretWrites).toHaveLength(0);
    const pending = await statusOf(env);
    expect(grantState(pending.body)).toMatchObject({ state: "saved", pending: true, bearerPublished: false });
    const retried = await runSolControlTick(env.state, tickDeps(env, { now: () => env.nowMs + 1 }));
    expect(retried.published).toBe(true);
    expect(env.tokenCalls).toHaveLength(0);
    expect(env.secretWrites.at(-1)?.text).toBe("sol-access-retry-pub\n");
  });

  test("token response, expiry, scope, ID-token JWKS, and claim failures end without touching grant or Secret", async () => {
    resetSolControlMetricsForTests();
    const failures: Array<{
      name: string;
      token: (started: Started) => Response | Promise<Response>;
      jwks?: () => Response | Promise<Response>;
    }> = [
      {
        name: "missing access token",
        token: (s) =>
          new Response(
            JSON.stringify({
              refresh_token: "r",
              id_token: makeIdToken(baseClaims({ aud: "oaiapp_issued1", nonce: s.nonce })),
              expires_in: 3600,
              scope: PI_CHATGPT_REQUIRED_SCOPES.join(" "),
            }),
            { status: 200 }
          ),
      },
      {
        name: "missing refresh token",
        token: (s) =>
          new Response(
            JSON.stringify({
              access_token: "a",
              id_token: makeIdToken(baseClaims({ aud: "oaiapp_issued1", nonce: s.nonce })),
              expires_in: 3600,
              scope: PI_CHATGPT_REQUIRED_SCOPES.join(" "),
            }),
            { status: 200 }
          ),
      },
      {
        name: "missing id token",
        token: () =>
          new Response(
            JSON.stringify({
              access_token: "a",
              refresh_token: "r",
              expires_in: 3600,
              scope: PI_CHATGPT_REQUIRED_SCOPES.join(" "),
            }),
            { status: 200 }
          ),
      },
      {
        name: "invalid expiry",
        token: (s) => tokenSuccess({ nonce: s.nonce, clientId: "oaiapp_issued1", expiresIn: 0 }),
      },
      {
        name: "missing direct scope",
        token: (s) =>
          tokenSuccess({
            nonce: s.nonce,
            clientId: "oaiapp_issued1",
            scope: "openid profile email offline_access resource.invoke",
          }),
      },
      {
        name: "non-bearer token type",
        token: (s) => tokenSuccess({ nonce: s.nonce, clientId: "oaiapp_issued1", tokenType: "mac" }),
      },
      {
        name: "wrong issuer",
        token: (s) => tokenSuccess({ nonce: s.nonce, clientId: "oaiapp_issued1", iss: "https://evil.example" }),
      },
      {
        name: "wrong audience",
        token: (s) => tokenSuccess({ nonce: s.nonce, clientId: "oaiapp_issued1", aud: "oaiapp_other" }),
      },
      {
        name: "wrong nonce",
        token: () => tokenSuccess({ nonce: "wrong-nonce", clientId: "oaiapp_issued1" }),
      },
      {
        name: "expired id token",
        token: (s) =>
          tokenSuccess({
            nonce: s.nonce,
            clientId: "oaiapp_issued1",
            exp: Math.floor((BASE_NOW - 60_000) / 1000),
          }),
      },
      {
        name: "empty subject",
        token: (s) => tokenSuccess({ nonce: s.nonce, clientId: "oaiapp_issued1", sub: "  " }),
      },
      {
        name: "bad signature",
        token: (s) =>
          tokenSuccess({
            nonce: s.nonce,
            clientId: "oaiapp_issued1",
            idToken: makeIdToken(baseClaims({ aud: "oaiapp_issued1", nonce: s.nonce }), { key: OTHER_KEY.privateKey }),
          }),
      },
      {
        name: "unknown key",
        token: (s) =>
          tokenSuccess({
            nonce: s.nonce,
            clientId: "oaiapp_issued1",
            idToken: makeIdToken(baseClaims({ aud: "oaiapp_issued1", nonce: s.nonce }), { kid: "missing" }),
          }),
      },
      {
        name: "unsupported alg",
        token: (s) =>
          tokenSuccess({
            nonce: s.nonce,
            clientId: "oaiapp_issued1",
            idToken: makeIdToken(baseClaims({ aud: "oaiapp_issued1", nonce: s.nonce }), { alg: "none" }),
          }),
      },
      {
        name: "JWKS unavailable",
        token: (s) => tokenSuccess({ nonce: s.nonce, clientId: "oaiapp_issued1" }),
        jwks: () => {
          throw new Error("network down");
        },
      },
      {
        name: "JWKS redirect refused",
        token: (s) => tokenSuccess({ nonce: s.nonce, clientId: "oaiapp_issued1" }),
        jwks: () => new Response("", { status: 302, headers: { Location: "https://evil.example" } }),
      },
      {
        name: "JWKS malformed",
        token: (s) => tokenSuccess({ nonce: s.nonce, clientId: "oaiapp_issued1" }),
        jwks: () => new Response(JSON.stringify({ keys: "nope" }), { status: 200 }),
      },
      {
        name: "provider error body",
        token: () =>
          new Response(JSON.stringify({ error: "server_error", access_token: "leaked-access" }), { status: 500 }),
      },
      {
        name: "provider non-invalid-grant 400",
        token: () => new Response(JSON.stringify({ error: "access_denied" }), { status: 400 }),
      },
      {
        name: "provider redirect",
        token: () => new Response("", { status: 302, headers: { Location: "https://evil.example/token" } }),
      },
      {
        name: "provider network",
        token: () => {
          throw new Error("fetch failed: provider body secret-token");
        },
      },
      {
        name: "provider invalid JSON",
        token: () => new Response("not json", { status: 200 }),
      },
    ];
    for (const failure of failures) {
      const env = await makeEnv();
      const started = await start(env);
      env.tokenHandler = () => failure.token(started);
      if (failure.jwks) env.jwksHandler = failure.jwks;
      const callback = callbackUrl(started, {
        code: "code-failure",
        state: started.state,
        client_id: "oaiapp_issued1",
      });
      const out = await finish(env, callback);
      expect(out.status).toBe(202);
      const final = await waitStatus(
        env,
        (body) => attemptState(body).state !== "waiting" && attemptState(body).state !== "finishing"
      );
      expect(attemptState(final).state).toBe("failed");
      expect(typeof attemptState(final).code).toBe("string");
      await expect(stat(env.grantFile)).rejects.toThrow();
      expect(env.secretWrites).toHaveLength(0);
      const haystack = `${JSON.stringify(out.body)}\n${JSON.stringify(final)}\n${env.logs.join("\n")}`;
      expect(haystack).not.toContain("code-failure");
      expect(haystack).not.toContain(started.state);
      expect(haystack).not.toContain(started.redirectUri);
      expect(haystack).not.toContain("leaked-access");
      expect(haystack).not.toContain("provider body secret-token");
      expect(haystack).not.toContain("sol-access-login-1");
      expect(haystack).not.toContain("sol-refresh-login-1");
    }
  });

  test("invalid_grant allows only the same owner to retry with the issued client until the original deadline", async () => {
    resetSolControlMetricsForTests();
    const env = await makeEnv();
    const first = await start(env);
    const issued = "oaiapp_retry1";
    env.tokenHandler = () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    const firstOut = await finish(env, callbackUrl(first, { code: "code-bad", state: first.state, client_id: issued }));
    expect(firstOut.status).toBe(202);
    const failed = await waitStatus(env, (body) => attemptState(body).state === "failed");
    expect(attemptState(failed)).toMatchObject({ state: "failed", code: "invalid_grant" });
    expect(env.tokenCalls).toHaveLength(1);
    await expect(stat(env.grantFile)).rejects.toThrow();
    expect(env.secretWrites).toHaveLength(0);

    expect(attemptState((await statusOf(env, "mallory")).body)).toEqual({ state: "busy" });
    const otherStart = await call(env, SOL_SIGNIN_START_PATH, { actor: "mallory", body: {} });
    expect(otherStart.status).toBe(409);
    expect(otherStart.body.code).toBe("busy");

    env.nowMs += 30_000;
    const retry = await start(env);
    expect(retry.params.get("client_id")).toBe(issued);
    expect(retry.params.has("agent_name_hint")).toBe(false);
    expect(retry.expiresAt).toBe(first.expiresAt);
    expect(retry.hostId).toBe(first.hostId);
    env.tokenHandler = (form) =>
      tokenSuccess({
        nonce: retry.nonce,
        clientId: String(form.get("client_id")),
        sub: "sub-operator-1",
        access: "sol-access-retry",
        refresh: "sol-refresh-retry",
      });
    const retryOut = await finish(env, callbackUrl(retry, { code: "code-good", state: retry.state }));
    expect(retryOut.status).toBe(202);
    await waitStatus(env, (body) => attemptState(body).state === "saved");
    expect(env.tokenCalls.at(-1)?.form.get("client_id")).toBe(issued);

    const late = await makeEnv();
    const lateFirst = await start(late);
    late.tokenHandler = () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    await finish(late, callbackUrl(lateFirst, { code: "c", state: lateFirst.state, client_id: "oaiapp_late1" }));
    await waitStatus(late, (body) => attemptState(body).state === "failed");
    late.nowMs = lateFirst.expiresAt + 1;
    const fresh = await start(late);
    expect(fresh.params.get("client_id")).toBe(PI_CHATGPT_DYNAMIC_CLIENT_ID);
    expect(fresh.params.get("agent_name_hint")).toBe("Jumi");
    expect(fresh.expiresAt).toBe(late.nowMs + SOL_SIGNIN_ATTEMPT_TTL_MS);
  });

  test("pending attempt status and responses keep the link owner-only and never expose the verifier or pasted data", async () => {
    resetSolControlMetricsForTests();
    const env = await makeEnv();
    const started = await start(env);
    const ownerStatus = await statusOf(env);
    expect(JSON.stringify(ownerStatus.body)).toContain(started.link.toString());
    const other = await statusOf(env, "mallory");
    const otherRaw = JSON.stringify(other.body);
    for (const secret of [
      started.nonce,
      started.state,
      started.challenge,
      started.redirectUri,
      started.hostId,
      started.link.toString(),
    ]) {
      expect(otherRaw).not.toContain(secret);
    }
    const pasted = callbackUrl(started, { code: "code-pasted", state: started.state, client_id: "oaiapp_x" });
    expect((await finish(env, pasted)).status).toBe(202);
    await waitStatus(env, (body) => attemptState(body).state !== "waiting" && attemptState(body).state !== "finishing");
    const verifier = env.tokenCalls[0]?.form.get("code_verifier") ?? "";
    expect(verifier).not.toBe("");
    const after = await statusOf(env);
    const afterRaw = JSON.stringify(after.body);
    const logs = env.logs.join("\n");
    for (const secret of [
      started.nonce,
      started.state,
      started.challenge,
      started.redirectUri,
      started.hostId,
      started.link.toString(),
      verifier,
      pasted,
    ]) {
      expect(afterRaw).not.toContain(secret);
      expect(logs).not.toContain(secret);
    }
    expect(logs).not.toContain("oauth/token");
    expect(logs).not.toContain("code-pasted");
    expect(logs).not.toContain("//auth/callback");
  });
});

describe("sol sign-in commit serialization and storage uncertainty", () => {
  test("paused old refresh serializes against replacement login; next tick leaves the new grant and bearer current", async () => {
    resetSolControlMetricsForTests();
    const env = await makeEnv();
    const old = grantRecord({
      subject: "sub-existing",
      clientId: "oaiapp_old",
      accessToken: "sol-access-old",
      refreshToken: "sol-refresh-old",
      expiresAtMs: BASE_NOW + 5 * 60_000,
      savedAt: new Date(BASE_NOW - 55 * 60_000).toISOString(),
    });
    await writeGrantFile(env, old);

    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let refreshStarted!: () => void;
    const refreshStartedPromise = new Promise<void>((resolve) => {
      refreshStarted = resolve;
    });
    let pendingNonce = "";
    env.tokenHandler = async (form) => {
      if (form.get("grant_type") === "refresh_token") {
        refreshStarted();
        await refreshGate;
        return new Response(
          JSON.stringify({
            access_token: "sol-access-old-rot",
            refresh_token: "sol-refresh-old-rot",
            expires_in: 3600,
          }),
          { status: 200 }
        );
      }
      return tokenSuccess({
        nonce: pendingNonce,
        clientId: String(form.get("client_id")),
        sub: "sub-existing",
        access: "sol-access-replacement",
        refresh: "sol-refresh-replacement",
      });
    };

    const tickPromise = runSolControlTick(env.state, tickDeps(env));
    await refreshStartedPromise;

    const started = await start(env);
    expect(started.params.get("client_id")).toBe("oaiapp_old");
    expect(started.params.has("agent_name_hint")).toBe(false);
    pendingNonce = started.nonce;
    const finishOut = await finish(env, callbackUrl(started, { code: "code-replacement", state: started.state }));
    expect(finishOut.status).toBe(202);
    await waitForTokenCall(env, 2);
    await Bun.sleep(10);
    const during = await statusOf(env);
    expect(attemptState(during.body).state).toBe("finishing");

    releaseRefresh();
    const tick = await tickPromise;
    expect(tick.refreshed).toBe(true);
    const final = await waitStatus(env, (body) => attemptState(body).state === "saved");
    expect(attemptState(final).state).toBe("saved");
    const afterCommit = (await readSolGrantFile(env.grantFile)) as ChatGptCredentialRecord;
    expect(afterCommit.accessToken).toBe("sol-access-replacement");
    expect(afterCommit.refreshToken).toBe("sol-refresh-replacement");
    expect(afterCommit.subject).toBe("sub-existing");
    expect(afterCommit.clientId).toBe("oaiapp_old");

    expect(env.secretWrites.at(0)?.text).toBe("sol-access-old-rot\n");
    const postsBefore = env.tokenCalls.length;
    const next = await runSolControlTick(env.state, tickDeps(env, { now: () => env.nowMs + 1 }));
    expect(next.refreshed).toBe(false);
    expect(next.published).toBe(true);
    expect(env.secretWrites.at(-1)?.text).toBe("sol-access-replacement\n");
    expect(env.tokenCalls).toHaveLength(postsBefore);
    expect((await readSolGrantFile(env.grantFile))?.accessToken).toBe("sol-access-replacement");
  });

  test("latched refresh token: changed token clears the latch on status read; identical token is rejected", async () => {
    resetSolControlMetricsForTests();
    const env = await makeEnv();
    const old = grantRecord({
      subject: "sub-existing",
      clientId: "oaiapp_old",
      accessToken: "sol-access-old",
      refreshToken: "sol-refresh-old",
      expiresAtMs: BASE_NOW + 5 * 60_000,
      savedAt: new Date(BASE_NOW - 55 * 60_000).toISOString(),
    });
    await writeGrantFile(env, old);
    env.tokenHandler = () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 401 });
    const latched = await runSolControlTick(env.state, tickDeps(env));
    expect(latched.loginDead).toBe(true);
    expect(env.state.loginDead).toBe(true);
    expect(env.state.deadRefreshHash).toBe(sha256Hex("sol-refresh-old"));
    expect(env.secretWrites).toHaveLength(0);
    const grantBefore = await readFile(env.grantFile, "utf8");

    const started = await start(env);
    env.tokenHandler = (form) =>
      tokenSuccess({
        nonce: started.nonce,
        clientId: String(form.get("client_id")),
        sub: "sub-existing",
        access: "sol-access-same",
        refresh: "sol-refresh-old",
      });
    await finish(env, callbackUrl(started, { code: "c1", state: started.state }));
    const rejected = await waitStatus(
      env,
      (body) => attemptState(body).state !== "waiting" && attemptState(body).state !== "finishing"
    );
    expect(attemptState(rejected)).toMatchObject({ state: "failed", code: "latched_refresh_token" });
    expect(await readFile(env.grantFile, "utf8")).toBe(grantBefore);
    expect(env.secretWrites).toHaveLength(0);
    expect(env.state.loginDead).toBe(true);

    const started2 = await start(env);
    env.tokenHandler = (form) =>
      tokenSuccess({
        nonce: started2.nonce,
        clientId: String(form.get("client_id")),
        sub: "sub-existing",
        access: "sol-access-latched-new",
        refresh: "sol-refresh-latched-new",
      });
    await finish(env, callbackUrl(started2, { code: "c2", state: started2.state }));
    const saved = await waitStatus(env, (body) => attemptState(body).state === "saved");
    expect(attemptState(saved).state).toBe("saved");
    // The status read that reported "saved" already cleared the stale latch
    // (the saved grant's refresh token differs from the dead hash), so the
    // grant reads healthy without waiting for the next control tick.
    expect(grantState(saved).state).toBe("saved");
    expect(env.state.loginDead).toBe(false);
    expect(env.state.deadRefreshHash).toBeUndefined();
    const tick = await runSolControlTick(env.state, tickDeps(env, { now: () => env.nowMs + 1 }));
    expect(tick.loginDead).toBe(false);
    expect(tick.published).toBe(true);
    expect(env.state.loginDead).toBe(false);
    expect(env.secretWrites.at(-1)?.text).toBe("sol-access-latched-new\n");
    expect((await readSolGrantFile(env.grantFile))?.refreshToken).toBe("sol-refresh-latched-new");
  });

  test("pre-rename failure preserves previous grant and Secret; uncertain commit reports storage error and next tick verifies by readback", async () => {
    resetSolControlMetricsForTests();
    const env = await makeEnv();
    const previous = grantRecord({
      subject: "sub-existing",
      clientId: "oaiapp_existing",
      accessToken: "sol-access-prev",
      refreshToken: "sol-refresh-prev",
      expiresAtMs: BASE_NOW + 50 * 60_000,
      savedAt: new Date(BASE_NOW - 10 * 60_000).toISOString(),
    });
    await writeGrantFile(env, previous);
    const beforeBytes = await readFile(env.grantFile, "utf8");
    const initialTick = await runSolControlTick(env.state, tickDeps(env));
    expect(initialTick.published).toBe(true);
    expect(env.secretWrites).toHaveLength(1);
    expect(env.secretWrites[0]?.text).toBe("sol-access-prev\n");

    let failWriter = true;
    const writerEnv = new SolFake({ home: env.home });
    writerEnv.state.lastPublishedAccessHash = env.state.lastPublishedAccessHash;
    writerEnv.secretBody = env.secretBody;
    const writerHandler = createSolSigninHandler({
      home: writerEnv.home,
      grantFile: writerEnv.grantFile,
      solSecretName: "sol-bearer",
      state: writerEnv.state,
      tokenUrl: TOKEN_URL,
      jwksUrl: JWKS_URL,
      now: () => writerEnv.nowMs,
      fetchImpl: writerEnv.fetchImpl,
      logger: (message) => writerEnv.logs.push(message),
      writeGrant: async (path, record) => {
        if (failWriter) throw new Error("disk full before rename");
        await writeSolGrantDurably(path, record);
      },
    });
    const wEnv = Object.assign(writerEnv, { handler: writerHandler });
    const started = await start(wEnv);
    wEnv.tokenHandler = (form) =>
      tokenSuccess({
        nonce: started.nonce,
        clientId: String(form.get("client_id")),
        sub: "sub-existing",
        access: "sol-access-failed",
        refresh: "sol-refresh-failed",
      });
    await finish(wEnv, callbackUrl(started, { code: "c1", state: started.state }));
    const failed = await waitStatus(wEnv, (body) => attemptState(body).state === "failed");
    expect(attemptState(failed).code).toBe("storage_error");
    expect(await readFile(env.grantFile, "utf8")).toBe(beforeBytes);
    expect(env.secretWrites).toHaveLength(1);

    failWriter = false;
    const retryStart = await start(wEnv);
    wEnv.tokenHandler = (form) =>
      tokenSuccess({
        nonce: retryStart.nonce,
        clientId: String(form.get("client_id")),
        sub: "sub-existing",
        access: "sol-access-after-fix",
        refresh: "sol-refresh-after-fix",
      });
    await finish(wEnv, callbackUrl(retryStart, { code: "c2", state: retryStart.state }));
    await waitStatus(wEnv, (body) => attemptState(body).state === "saved");
    expect((await readSolGrantFile(env.grantFile))?.accessToken).toBe("sol-access-after-fix");

    const uncertainEnv = await makeEnv();
    const previous2 = grantRecord({
      subject: "sub-existing",
      clientId: "oaiapp_existing",
      accessToken: "sol-access-prev2",
      refreshToken: "sol-refresh-prev2",
      expiresAtMs: BASE_NOW + 50 * 60_000,
      savedAt: new Date(BASE_NOW - 10 * 60_000).toISOString(),
    });
    await writeGrantFile(uncertainEnv, previous2);
    const uHandler = createSolSigninHandler({
      home: uncertainEnv.home,
      grantFile: uncertainEnv.grantFile,
      solSecretName: "sol-bearer",
      state: uncertainEnv.state,
      tokenUrl: TOKEN_URL,
      jwksUrl: JWKS_URL,
      now: () => uncertainEnv.nowMs,
      fetchImpl: uncertainEnv.fetchImpl,
      logger: (message) => uncertainEnv.logs.push(message),
      writeGrant: async (path, record) => {
        await writeSolGrantDurably(path, record);
        throw new Error("uncertain commit after rename");
      },
    });
    const uEnv = Object.assign(uncertainEnv, { handler: uHandler });
    const uStart = await start(uEnv);
    uEnv.tokenHandler = (form) =>
      tokenSuccess({
        nonce: uStart.nonce,
        clientId: String(form.get("client_id")),
        sub: "sub-existing",
        access: "sol-access-uncertain",
        refresh: "sol-refresh-uncertain",
      });
    await finish(uEnv, callbackUrl(uStart, { code: "c1", state: uStart.state }));
    const uFailed = await waitStatus(uEnv, (body) => attemptState(body).state === "failed");
    expect(attemptState(uFailed).code).toBe("storage_error");
    expect((await readSolGrantFile(uncertainEnv.grantFile))?.accessToken).toBe("sol-access-uncertain");
    expect(uncertainEnv.secretWrites).toHaveLength(0);
    const uStatus = await statusOf(uEnv);
    expect(grantState(uStatus.body)).toMatchObject({ state: "saved", pending: true, bearerPublished: false });
    const readbackTick = await runSolControlTick(uncertainEnv.state, tickDeps(uncertainEnv));
    expect(readbackTick.published).toBe(true);
    expect(uncertainEnv.secretWrites.at(-1)?.text).toBe("sol-access-uncertain\n");
  });

  test("commit rechecks deadline and registration changes during exchange", async () => {
    resetSolControlMetricsForTests();
    const env = await makeEnv();
    const started = await start(env);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    env.tokenHandler = async (form) => {
      await gate;
      return tokenSuccess({
        nonce: started.nonce,
        clientId: String(form.get("client_id")),
        access: "sol-access-late",
        refresh: "sol-refresh-late",
      });
    };
    const out = await finish(
      env,
      callbackUrl(started, { code: "c1", state: started.state, client_id: "oaiapp_issued1" })
    );
    expect(out.status).toBe(202);
    env.nowMs = started.expiresAt + 1;
    release();
    const expired = await waitStatus(
      env,
      (body) => attemptState(body).state !== "waiting" && attemptState(body).state !== "finishing"
    );
    expect(attemptState(expired)).toMatchObject({ state: "expired", code: "expired" });
    await expect(stat(env.grantFile)).rejects.toThrow();
    expect(env.secretWrites).toHaveLength(0);

    const reg = await makeEnv();
    await writeGrantFile(reg, grantRecord({ clientId: "oaiapp_existing", subject: "sub-existing" }));
    const regStart = await start(reg);
    let releaseReg!: () => void;
    const regGate = new Promise<void>((resolve) => {
      releaseReg = resolve;
    });
    reg.tokenHandler = async (form) => {
      await regGate;
      return tokenSuccess({
        nonce: regStart.nonce,
        clientId: String(form.get("client_id")),
        sub: "sub-existing",
        access: "sol-access-reg",
        refresh: "sol-refresh-reg",
      });
    };
    const regOut = await finish(reg, callbackUrl(regStart, { code: "c1", state: regStart.state }));
    expect(regOut.status).toBe(202);
    const changedHostId = "urn:uuid:33333333-3333-4333-8333-333333333333";
    await writeFile(reg.hostIdFile, `${changedHostId}\n`, { mode: 0o600 });
    const regGrantBefore = await readFile(reg.grantFile, "utf8");
    releaseReg();
    const drifted = await waitStatus(
      reg,
      (body) => attemptState(body).state !== "waiting" && attemptState(body).state !== "finishing"
    );
    expect(attemptState(drifted)).toMatchObject({ state: "failed", code: "registration_changed" });
    expect(await readFile(reg.grantFile, "utf8")).toBe(regGrantBefore);
    expect(reg.secretWrites).toHaveLength(0);
  });
});

async function waitForTokenCall(env: SolFake, count: number, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (env.tokenCalls.length < count) {
    if (Date.now() > deadline) throw new Error("timed out waiting for token call");
    await Bun.sleep(5);
  }
}

describe("sol id token verifier", () => {
  test("verifies RS256 claims against a trusted JWKS and rejects bad claims", async () => {
    const claims = baseClaims({ aud: ["oaiapp_a", "oaiapp_b"], nonce: "n-1", sub: "sub-verify" });
    const token = makeIdToken(claims);
    const fetchImpl = async (): Promise<Response> => jwksResponse();
    const verified = await verifySolIdToken({
      idToken: token,
      issuer: "https://auth.openai.com",
      audience: "oaiapp_a",
      nonce: "n-1",
      nowMs: BASE_NOW,
      jwksUrl: JWKS_URL,
      fetchImpl,
    });
    expect(verified.subject).toBe("sub-verify");
    expect(verified.email).toBe("operator@example.test");
    const cases: Array<Record<string, unknown>> = [
      { iss: "https://other.example" },
      { aud: "oaiapp_other" },
      { exp: Math.floor((BASE_NOW - 1_000) / 1000) },
      { nonce: "other" },
      { sub: "" },
    ];
    for (const override of cases) {
      const bad = makeIdToken({ ...claims, ...override });
      await expect(
        verifySolIdToken({
          idToken: bad,
          issuer: "https://auth.openai.com",
          audience: "oaiapp_a",
          nonce: "n-1",
          nowMs: BASE_NOW,
          jwksUrl: JWKS_URL,
          fetchImpl,
        })
      ).rejects.toThrow();
    }
  });
});
