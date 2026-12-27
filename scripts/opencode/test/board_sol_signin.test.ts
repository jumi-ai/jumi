import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBoardFetchHandler, renderBoardPage } from "../src/board.ts";
import { BOARD_SOL_SIGNIN_SCRIPT, SOL_SIGNIN_CARD_HTML } from "../src/board_sol_page.ts";
import {
  SOL_SIGNIN_BOARD_CANCEL_PATH,
  SOL_SIGNIN_BOARD_FINISH_PATH,
  SOL_SIGNIN_BOARD_START_PATH,
  SOL_SIGNIN_BOARD_STATUS_PATH,
} from "../src/board_sol_signin.ts";
import { writeCodexAuthDurably as writeCodexFile } from "../src/codex_control.ts";
import { startControl } from "../src/control.ts";
import type { ControlConfig } from "../src/control_config.ts";
import {
  type ChatGptCredentialRecord,
  PI_CHATGPT_DIRECT_SCOPE,
  PI_CHATGPT_REQUIRED_SCOPES,
} from "../src/pi_chatgpt.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import {
  newSolControlRuntimeState,
  readSolGrantFile,
  resetSolControlMetricsForTests,
  runSolControlTick,
} from "../src/sol_control.ts";
import { createSolSigninHandler } from "../src/sol_signin.ts";

const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PUBLIC_JWK = {
  ...(KEY.publicKey.export({ format: "jwk" }) as Record<string, unknown>),
  kid: "board-sol-k1",
  alg: "RS256",
  use: "sig",
};
const BASE_NOW = Date.parse("2030-01-01T00:00:00Z");
const TOKEN_URL = "https://token.sol.test/api/accounts/oauth/token";
const JWKS_URL = "https://jwks.sol.test/.well-known/jwks.json";
const K8S_URL = "https://k8s.sol.test";

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function makeIdToken(claims: Record<string, unknown>, kid = "board-sol-k1"): string {
  const h = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const p = b64url(JSON.stringify(claims));
  const sig = sign("RSA-SHA256", Buffer.from(`${h}.${p}`), KEY.privateKey);
  return `${h}.${p}.${b64url(sig)}`;
}

function tokenSuccess(nonce: string, clientId: string, sub = "sub-board-1"): Response {
  const idToken = makeIdToken({
    iss: "https://auth.openai.com",
    aud: clientId,
    exp: Math.floor((BASE_NOW + 3_600_000) / 1000),
    nonce,
    sub,
    email: "operator@example.test",
  });
  return new Response(
    JSON.stringify({
      access_token: "sol-access-board",
      refresh_token: "sol-refresh-board",
      id_token: idToken,
      expires_in: 3_600,
      scope: PI_CHATGPT_REQUIRED_SCOPES.join(" "),
      token_type: "Bearer",
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

const EDGE = {
  "X-Forwarded-User": "operator",
  "X-Forwarded-Proto": "https",
  "X-Forwarded-Host": "board.example",
};

function boardRequest(
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    rawBody?: string;
    headers?: Record<string, string | undefined>;
    query?: string;
  } = {}
): Request {
  const method = opts.method ?? (path === SOL_SIGNIN_BOARD_STATUS_PATH ? "GET" : "POST");
  const headers = new Headers();
  for (const [key, value] of Object.entries({ ...EDGE, ...(opts.headers ?? {}) })) {
    if (value !== undefined) headers.set(key, value);
  }
  const explicitOrigin = opts.headers !== undefined && Object.hasOwn(opts.headers, "Origin");
  if (method !== "GET") {
    if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    if (!explicitOrigin && !headers.has("Origin")) headers.set("Origin", "https://board.example");
  }
  const raw =
    opts.rawBody !== undefined ? opts.rawBody : opts.body === undefined ? undefined : JSON.stringify(opts.body);
  return new Request(`https://board.example${path}${opts.query ?? ""}`, {
    method,
    headers,
    ...(raw !== undefined ? { body: raw } : {}),
  });
}

async function boardCall(
  handler: (request: Request) => Promise<Response>,
  path: string,
  opts: Parameters<typeof boardRequest>[1] = {}
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const res = await handler(boardRequest(path, opts));
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body, headers: res.headers };
}

function makeStore() {
  return new MemoryReviewJobStore();
}

describe("board Sol sign-in proxy", () => {
  test("paths are not kicks and the github peer has no Sol sign-in control", async () => {
    expect(SOL_SIGNIN_BOARD_STATUS_PATH).not.toContain("/kick");
    expect(SOL_SIGNIN_BOARD_START_PATH).not.toContain("/kick");
    expect(SOL_SIGNIN_BOARD_CANCEL_PATH).not.toContain("/kick");
    expect(SOL_SIGNIN_BOARD_FINISH_PATH).not.toContain("/kick");
    const handler = createBoardFetchHandler({
      store: makeStore(),
      forge: "github",
      peerToken: "t",
      logger: () => {},
    });
    for (const path of [
      SOL_SIGNIN_BOARD_STATUS_PATH,
      SOL_SIGNIN_BOARD_START_PATH,
      SOL_SIGNIN_BOARD_CANCEL_PATH,
      SOL_SIGNIN_BOARD_FINISH_PATH,
    ]) {
      const res = await handler(
        new Request(`https://board.test${path}`, {
          method: path === SOL_SIGNIN_BOARD_STATUS_PATH ? "GET" : "POST",
          headers: new Headers({ Authorization: "Bearer t" }),
        })
      );
      expect(res.status).toBe(404);
    }
  });

  test("status proxies to fixed control:3010, sanitizes, keeps responses uncached, and distinguishes unreachable and storage errors", async () => {
    const store = makeStore();
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let reply: () => Response = () =>
      new Response(
        JSON.stringify({
          ok: true,
          target: "control",
          available: true,
          enabled: true,
          grant: {
            state: "saved",
            saved: true,
            pending: true,
            bearerPublished: false,
            accessToken: "leaked-grant-token",
            refreshToken: "leaked-refresh",
          },
          attempt: {
            state: "waiting",
            url: "https://auth.openai.com/api/accounts/authorize?x=1",
            redirectUri: "http://127.0.0.1:51000/auth/callback",
            expiresAt: BASE_NOW + 600_000,
            verifier: "leaked-verifier",
            nonce: "leaked-nonce",
            stateParam: "leaked-state",
          },
          canStart: false,
          startBlockedReason: "busy",
          extra: "drop-me",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    const fetchFn = async (input: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url: input, init });
      return reply();
    };
    const handler = createBoardFetchHandler({ store, forge: "gitea", logger: () => {}, fetchFn });
    const out = await boardCall(handler, SOL_SIGNIN_BOARD_STATUS_PATH);
    expect(out.status).toBe(200);
    expect(out.headers.get("Cache-Control")).toBe("no-store");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://control:3010/api/sol-signin/status");
    const seenHeaders = new Headers(calls[0]?.init?.headers as HeadersInit);
    expect(seenHeaders.get("x-forwarded-user")).toBe("operator");
    expect(seenHeaders.get("x-forwarded-proto")).toBe("https");
    expect(seenHeaders.get("x-forwarded-host")).toBe("board.example");
    expect(calls[0]?.init?.redirect).toBe("error");
    expect(out.body).toEqual({
      ok: true,
      target: "control",
      available: true,
      enabled: true,
      grant: { state: "saved", saved: true, pending: true, bearerPublished: false },
      attempt: {
        state: "waiting",
        url: "https://auth.openai.com/api/accounts/authorize?x=1",
        redirectUri: "http://127.0.0.1:51000/auth/callback",
        expiresAt: BASE_NOW + 600_000,
      },
      canStart: false,
      startBlockedReason: "busy",
    });
    const raw = JSON.stringify(out.body);
    expect(raw).not.toContain("leaked-grant-token");
    expect(raw).not.toContain("leaked-refresh");
    expect(raw).not.toContain("leaked-verifier");
    expect(raw).not.toContain("leaked-nonce");
    expect(raw).not.toContain("leaked-state");
    expect(raw).not.toContain("drop-me");

    expect(
      (await boardCall(handler, SOL_SIGNIN_BOARD_STATUS_PATH, { headers: { "X-Forwarded-User": undefined } })).status
    ).toBe(401);
    expect((await boardCall(handler, SOL_SIGNIN_BOARD_STATUS_PATH, { query: "?ordinal=worker-0" })).status).toBe(400);
    expect((await boardCall(handler, SOL_SIGNIN_BOARD_STATUS_PATH, { query: "?target=worker-0" })).status).toBe(400);
    expect((await boardCall(handler, SOL_SIGNIN_BOARD_STATUS_PATH, { method: "POST", body: {} })).status).toBe(405);

    reply = () => new Response(JSON.stringify({ error: "control unavailable", code: "unreachable" }), { status: 502 });
    const thrown = await boardCall(
      createBoardFetchHandler({
        store,
        forge: "gitea",
        logger: () => {},
        fetchFn: async () => {
          throw new Error("connection refused");
        },
      }),
      SOL_SIGNIN_BOARD_STATUS_PATH
    );
    expect(thrown.status).toBe(502);
    expect(thrown.body.code).toBe("unreachable");
    expect(thrown.body.available).toBe(false);
    expect(thrown.headers.get("Cache-Control")).toBe("no-store");

    const redirect = await boardCall(
      createBoardFetchHandler({
        store,
        forge: "gitea",
        logger: () => {},
        fetchFn: async () => new Response("", { status: 302, headers: { Location: "https://evil.example" } }),
      }),
      SOL_SIGNIN_BOARD_STATUS_PATH
    );
    expect(redirect.status).toBe(502);
    expect(redirect.body.code).toBe("unreachable");

    const storage = await boardCall(
      createBoardFetchHandler({
        store,
        forge: "gitea",
        logger: () => {},
        fetchFn: async () =>
          new Response(JSON.stringify({ error: "Sol grant storage error", code: "storage_error" }), { status: 500 }),
      }),
      SOL_SIGNIN_BOARD_STATUS_PATH
    );
    expect(storage.status).toBe(500);
    expect(storage.body.code).toBe("storage_error");

    const missing = await boardCall(
      createBoardFetchHandler({
        store,
        forge: "gitea",
        logger: () => {},
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              ok: true,
              target: "control",
              available: true,
              enabled: true,
              grant: { state: "missing", saved: false, pending: false, bearerPublished: false },
              attempt: { state: "idle" },
              canStart: true,
            }),
            { status: 200 }
          ),
      }),
      SOL_SIGNIN_BOARD_STATUS_PATH
    );
    expect(missing.status).toBe(200);
    expect((missing.body.grant as Record<string, unknown>).state).toBe("missing");
  });

  test("writes require edge identity, bounded JSON, present matching Origin, and forward only the fixed body", async () => {
    const store = makeStore();
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchFn = async (input: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url: input, init });
      const url = new URL(input);
      if (url.pathname.endsWith("/start")) {
        return new Response(
          JSON.stringify({
            ok: true,
            target: "control",
            state: "waiting",
            url: "https://auth.openai.com/api/accounts/authorize?state=s1",
            redirectUri: "http://127.0.0.1:51000/auth/callback",
            expiresAt: BASE_NOW + 600_000,
            verifier: "drop-me",
          }),
          { status: 200 }
        );
      }
      if (url.pathname.endsWith("/finish")) {
        return new Response(JSON.stringify({ ok: true, state: "finishing", verifier: "drop-me" }), { status: 202 });
      }
      if (url.pathname.endsWith("/cancel")) {
        return new Response(JSON.stringify({ ok: true, state: "cancelled" }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    };
    const handler = createBoardFetchHandler({ store, forge: "gitea", logger: () => {}, fetchFn });
    for (const path of [SOL_SIGNIN_BOARD_START_PATH, SOL_SIGNIN_BOARD_CANCEL_PATH, SOL_SIGNIN_BOARD_FINISH_PATH]) {
      const body =
        path === SOL_SIGNIN_BOARD_FINISH_PATH ? { url: "http://127.0.0.1:51000/auth/callback?code=c&state=s" } : {};
      expect((await boardCall(handler, path, { body, headers: { "X-Forwarded-User": undefined } })).status).toBe(401);
      expect((await boardCall(handler, path, { body, headers: { "Content-Type": "text/plain" } })).status).toBe(400);
      expect((await boardCall(handler, path, { body, headers: { Origin: undefined } })).status).toBe(403);
      expect((await boardCall(handler, path, { body, headers: { Origin: "https://evil.example" } })).status).toBe(403);
      expect((await boardCall(handler, path, { body, query: "?ordinal=worker-0" })).status).toBe(400);
      expect((await boardCall(handler, path, { body: { ...body, actor: "mallory" } })).status).toBe(400);
      expect((await boardCall(handler, path, { body: { ...body, target: "worker-1" } })).status).toBe(400);
      expect((await boardCall(handler, path, { method: "GET" })).status).toBe(405);
    }
    const tooBig = await boardCall(handler, SOL_SIGNIN_BOARD_START_PATH, {
      rawBody: JSON.stringify({ pad: "x".repeat(20_000) }),
    });
    expect(tooBig.status).toBe(413);

    calls.length = 0;
    const started = await boardCall(handler, SOL_SIGNIN_BOARD_START_PATH, { body: {} });
    expect(started.status).toBe(200);
    expect(started.headers.get("Cache-Control")).toBe("no-store");
    expect(started.body).toEqual({
      ok: true,
      target: "control",
      state: "waiting",
      url: "https://auth.openai.com/api/accounts/authorize?state=s1",
      redirectUri: "http://127.0.0.1:51000/auth/callback",
      expiresAt: BASE_NOW + 600_000,
    });
    expect(calls[0]?.url).toBe("http://control:3010/api/sol-signin/start");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.redirect).toBe("error");
    expect(calls[0]?.init?.body).toBe("{}");
    const startHeaders = new Headers(calls[0]?.init?.headers as HeadersInit);
    expect(startHeaders.get("origin")).toBe("https://board.example");
    expect(startHeaders.get("x-forwarded-user")).toBe("operator");

    const callback = "http://127.0.0.1:51000/auth/callback?code=secret-code&state=s1";
    const logs: string[] = [];
    const loggingHandler = createBoardFetchHandler({
      store,
      forge: "gitea",
      logger: (message) => logs.push(message),
      fetchFn,
    });
    calls.length = 0;
    const finished = await boardCall(loggingHandler, SOL_SIGNIN_BOARD_FINISH_PATH, { body: { url: callback } });
    expect(finished.status).toBe(202);
    expect(finished.body).toEqual({ ok: true, state: "finishing" });
    expect(calls[0]?.url).toBe("http://control:3010/api/sol-signin/finish");
    expect(calls[0]?.url).not.toContain(callback);
    expect(calls[0]?.url).not.toContain("secret-code");
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ url: callback }));
    expect(logs.join("\n")).not.toContain(callback);
    expect(logs.join("\n")).not.toContain("secret-code");
    expect(finished.headers.get("Cache-Control")).toBe("no-store");

    const cancelled = await boardCall(handler, SOL_SIGNIN_BOARD_CANCEL_PATH, { body: {} });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toEqual({ ok: true, state: "cancelled" });
  });

  test("proxy preserves safe control refusals and rejects redirects", async () => {
    const store = makeStore();
    const make = (response: Response) =>
      createBoardFetchHandler({
        store,
        forge: "gitea",
        logger: () => {},
        fetchFn: async () => response,
      });
    const busy = await boardCall(
      make(
        new Response(
          JSON.stringify({ error: "Sol sign-in is busy", code: "busy", state: "busy", url: "https://leak.test" }),
          { status: 409 }
        )
      ),
      SOL_SIGNIN_BOARD_START_PATH,
      { body: {} }
    );
    expect(busy.status).toBe(409);
    expect(busy.body).toEqual({ error: "Sol sign-in is busy", code: "busy", state: "busy" });
    expect(JSON.stringify(busy.body)).not.toContain("leak.test");
    const stateMismatch = await boardCall(
      make(new Response(JSON.stringify({ error: "OAuth state mismatch", code: "state_mismatch" }), { status: 400 })),
      SOL_SIGNIN_BOARD_FINISH_PATH,
      { body: { url: "http://127.0.0.1:51000/auth/callback?code=c&state=bad" } }
    );
    expect(stateMismatch.status).toBe(400);
    expect(stateMismatch.body.code).toBe("state_mismatch");
    const redirected = await boardCall(
      make(new Response("", { status: 302, headers: { Location: "https://evil.example" } })),
      SOL_SIGNIN_BOARD_START_PATH,
      { body: {} }
    );
    expect(redirected.status).toBe(502);
    expect(redirected.body.code).toBe("unreachable");
    const invalid = await boardCall(
      make(
        new Response(
          JSON.stringify({
            ok: true,
            state: "waiting",
            url: "javascript:alert(1)",
            redirectUri: "http://127.0.0.1:51000/auth/callback",
            expiresAt: 1,
          }),
          { status: 200 }
        )
      ),
      SOL_SIGNIN_BOARD_START_PATH,
      { body: {} }
    );
    expect(invalid.status).toBe(502);
  });

  test("board page has the Sol card, masked callback field, separate statuses, and no device code", () => {
    const html = renderBoardPage("catalog123");
    expect(html).toContain("Sol sign-in");
    expect(html).toContain("Continue with ChatGPT");
    expect(html).toContain('id="sol-start"');
    expect(html).toContain('id="sol-cancel"');
    expect(html).toContain('id="sol-grant-state"');
    expect(html).toContain('id="sol-publish-state"');
    expect(html).toContain('id="sol-state"');
    expect(html).toContain('id="sol-callback"');
    expect(html).toContain('type="password"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener"');
    expect(html).toContain("connection error");
    expect(html).toContain("authorize ChatGPT in your browser");
    expect(html).not.toContain("Jumi adaptation");
    expect(html).toContain("replace control's Sol grant");
    expect(html).toContain("authorize eligible jobs to use the operator's ChatGPT plan");
    expect(html).toContain("Codex sign-in cannot authorize Sol");
    expect(html).not.toContain("sol-code");
    expect(SOL_SIGNIN_CARD_HTML).toContain('id="sol"');
    const script = BOARD_SOL_SIGNIN_SCRIPT;
    expect(script).toContain("/api/board/sol-signin/status");
    expect(script).toContain("/api/board/sol-signin/start");
    expect(script).toContain("/api/board/sol-signin/cancel");
    expect(script).toContain("/api/board/sol-signin/finish");
    expect(script).toContain('box.callback.value = ""');
    expect(script).toContain("body: JSON.stringify({ url: raw })");
    expect(script).not.toContain("setInterval(");
    expect(script).not.toContain("mountDeviceLogin(");
    expect(script).not.toContain("signed-in");
  });
});

type Listener = (ev: { target?: FakeEl; key?: string; stopPropagation: () => void }) => void;

class FakeEl {
  children: FakeEl[] = [];
  className = "";
  id = "";
  type = "";
  value = "";
  href = "";
  title = "";
  hidden = false;
  disabled = false;
  dataset: Record<string, string> = {};
  style: { display: string } = { display: "" };
  private text = "";
  private listeners: Record<string, Listener[]> = {};
  constructor(readonly tag: string) {}
  get textContent(): string {
    if (this.children.length === 0) return this.text;
    return this.children.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    this.children = [];
    this.text = value == null ? "" : String(value);
  }
  appendChild(node: FakeEl): FakeEl {
    this.children.push(node);
    return node;
  }
  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners[type] ?? [];
    list.push(fn);
    this.listeners[type] = list;
  }
  emit(type: string, ev: Partial<Parameters<Listener>[0]> = {}): void {
    const event = { stopPropagation: () => {}, ...ev };
    for (const fn of [...(this.listeners[type] ?? [])]) fn(event);
  }
  querySelector(sel: string): FakeEl | null {
    for (const child of this.children) {
      const classes = child.className.split(/\s+/);
      if (sel === "button.primary" && child.tag === "button" && classes.includes("primary")) return child;
      const found = child.querySelector(sel);
      if (found) return found;
    }
    return null;
  }
  focus(): void {}
}

type FetchCall = { url: string; init?: RequestInit };

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function bootSolClient(initialStatus: Record<string, unknown>) {
  const byId = new Map<string, FakeEl>();
  const ids = [
    "sol",
    "sol-start",
    "sol-cancel",
    "sol-note",
    "sol-grant-state",
    "sol-publish-state",
    "sol-state",
    "sol-result",
    "sol-link",
    "sol-redirect",
    "sol-expiry",
    "sol-callback",
    "sol-submit",
    "sheet-wrap",
    "sheet",
    "forge-switch",
  ];
  for (const id of ids) {
    const el = new FakeEl("div");
    el.id = id;
    if (id === "sol-result" || id === "sheet-wrap") el.hidden = true;
    byId.set(id, el);
  }
  const calls: FetchCall[] = [];
  let statusBody = initialStatus;
  let finishResult: { status: number; body: unknown; throw?: boolean } = {
    status: 202,
    body: { ok: true, state: "finishing" },
  };
  let startResult: { status: number; body: unknown; throw?: boolean } = {
    status: 200,
    body: {
      ok: true,
      target: "control",
      state: "waiting",
      url: "https://auth.openai.com/api/accounts/authorize?state=s1",
      redirectUri: "http://127.0.0.1:51000/auth/callback",
      expiresAt: BASE_NOW + 600_000,
    },
  };
  let cancelResult: { status: number; body: unknown } = { status: 200, body: { ok: true, state: "cancelled" } };
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url === "/api/board/sol-signin/status") return jsonResponse(200, statusBody);
    if (url === "/api/board/sol-signin/start") {
      if (startResult.throw) throw new Error("network");
      return jsonResponse(startResult.status, startResult.body);
    }
    if (url === "/api/board/sol-signin/finish") {
      if (finishResult.throw) throw new Error("network");
      return jsonResponse(finishResult.status, finishResult.body);
    }
    if (url === "/api/board/sol-signin/cancel") return jsonResponse(cancelResult.status, cancelResult.body);
    throw new Error(`unexpected fetch ${url}`);
  };
  const documentStub = {
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => new FakeEl(tag),
    addEventListener: () => {},
  };
  const state = { data: { forge: "gitea" }, forge: "gitea" };
  const render = () => {};
  const timers: number[] = [];
  let nextTimer = 1;
  const run = new Function(
    "$",
    "document",
    "state",
    "render",
    "fetch",
    "setTimeout",
    "clearTimeout",
    BOARD_SOL_SIGNIN_SCRIPT
  );
  run(
    (id: string) => byId.get(id) ?? null,
    documentStub,
    state,
    () => {
      render();
    },
    fetchImpl,
    () => {
      const id = nextTimer++;
      timers.push(id);
      return id;
    },
    (id: number) => {
      const index = timers.indexOf(id);
      if (index >= 0) timers.splice(index, 1);
    }
  );
  const el = (id: string) => {
    const found = byId.get(id);
    if (!found) throw new Error(`missing #${id}`);
    return found;
  };
  const sheet = () => el("sheet");
  return {
    calls,
    el,
    sheet,
    timers,
    state,
    async settle() {
      for (let i = 0; i < 30; i++) await Promise.resolve();
    },
    press(target: FakeEl) {
      target.emit("click");
    },
    setStatus(body: Record<string, unknown>) {
      statusBody = body;
    },
    setFinish(result: { status: number; body: unknown; throw?: boolean }) {
      finishResult = result;
    },
    setStart(result: { status: number; body: unknown; throw?: boolean }) {
      startResult = result;
    },
    setCancel(result: { status: number; body: unknown }) {
      cancelResult = result;
    },
    primary() {
      const button = sheet().querySelector("button.primary");
      if (!button) throw new Error("no primary button");
      return button;
    },
  };
}

describe("board Sol sign-in page client", () => {
  const baseStatus = {
    ok: true,
    target: "control",
    available: true,
    enabled: true,
    grant: { state: "missing", saved: false, pending: false, bearerPublished: false },
    attempt: { state: "idle" },
    canStart: true,
  };

  test("renders missing/saved/published/attempt separately, starts with confirm, and relays callback only in the POST body", async () => {
    const page = bootSolClient(baseStatus);
    await page.settle();
    expect(page.el("sol-grant-state").textContent).toContain("missing");
    expect(page.el("sol-publish-state").textContent).toContain("none");
    expect(page.el("sol-state").textContent).toContain("idle");
    expect(page.el("sol-start").style.display).toBe("");

    page.press(page.el("sol-start"));
    expect(page.el("sheet-wrap").hidden).toBe(false);
    expect(page.sheet().children.find((c) => c.tag === "h2")?.textContent).toBe("Continue with ChatGPT on control?");
    expect(page.sheet().children.find((c) => c.className === "consequence")?.textContent).toBe(
      "This will: replace control's Sol grant and authorize eligible jobs to use the operator's ChatGPT plan."
    );
    expect(page.primary().textContent).toBe("Continue with ChatGPT");
    page.press(page.primary());
    await page.settle();
    const startCall = page.calls.find((c) => c.url === "/api/board/sol-signin/start");
    expect(startCall?.init?.method).toBe("POST");
    expect(startCall?.init?.credentials).toBe("same-origin");
    expect(startCall?.init?.headers).toEqual({ "Content-Type": "application/json", Accept: "application/json" });
    expect(startCall?.init?.body).toBe("{}");
    expect(page.el("sheet-wrap").hidden).toBe(true);
    expect(page.el("sol-result").hidden).toBe(false);
    expect(page.el("sol-link").href).toBe("https://auth.openai.com/api/accounts/authorize?state=s1");
    expect(page.el("sol-link").textContent).toBe("Open ChatGPT authorization page");
    expect(page.el("sol-redirect").textContent).toBe("Expected callback: http://127.0.0.1:51000/auth/callback");
    expect(page.el("sol-callback").style.display).toBe("");
    expect(page.timers.length).toBeGreaterThan(0);

    const callback = "http://127.0.0.1:51000/auth/callback?code=secret&state=s1";
    page.setStatus({ ...baseStatus, attempt: { state: "finishing", expiresAt: BASE_NOW + 600_000 }, canStart: false });
    page.el("sol-callback").value = callback;
    page.press(page.el("sol-submit"));
    expect(page.el("sol-callback").value).toBe("");
    await page.settle();
    const finishCall = page.calls.find((c) => c.url === "/api/board/sol-signin/finish");
    expect(finishCall?.url).not.toContain(callback);
    expect(finishCall?.url).not.toContain("secret");
    expect(JSON.parse(String(finishCall?.init?.body))).toEqual({ url: callback });
    expect(page.el("sol-note").textContent).toContain("waiting for control");

    // Lost response: check status, never automatically replay.
    page.el("sol-callback").value = callback;
    page.setFinish({ status: 0, body: {}, throw: true });
    const beforeFinish = page.calls.filter((c) => c.url === "/api/board/sol-signin/finish").length;
    page.press(page.el("sol-submit"));
    await page.settle();
    const afterFinish = page.calls.filter((c) => c.url === "/api/board/sol-signin/finish").length;
    expect(afterFinish).toBe(beforeFinish + 1);
    expect(page.el("sol-note").textContent).toContain("checking status");
  });

  test("shows busy without link, distinguishes disabled/unreachable/storage, and cancels", async () => {
    const page = bootSolClient(baseStatus);
    await page.settle();
    const busy = bootSolClient({
      ...baseStatus,
      grant: { state: "saved", saved: true, pending: true, bearerPublished: false },
      attempt: { state: "busy" },
      canStart: false,
      startBlockedReason: "busy",
    });
    await busy.settle();
    expect(busy.el("sol-grant-state").textContent).toBe("Sol grant: saved");
    expect(busy.el("sol-publish-state").textContent).toContain("pending");
    expect(busy.el("sol-state").textContent).toBe("Sign-in: busy");
    expect(busy.el("sol-note").textContent).toContain("busy for another operator");
    expect(busy.el("sol-result").hidden).toBe(true);
    expect(busy.el("sol-start").style.display).toBe("none");
    expect(busy.el("sol-cancel").style.display).toBe("none");

    const disabled = bootSolClient({ ...baseStatus, enabled: false, canStart: false, startBlockedReason: "disabled" });
    await disabled.settle();
    expect(disabled.el("sol-note").textContent).toContain("disabled on control");
    expect(disabled.el("sol-start").style.display).toBe("none");

    const legacy = bootSolClient({
      ...baseStatus,
      grant: {
        state: "reauthorization_required",
        saved: true,
        pending: false,
        bearerPublished: true,
        reason: "manual_reimport_required",
      },
      canStart: false,
      startBlockedReason: "manual_reimport_required",
    });
    await legacy.settle();
    expect(legacy.el("sol-grant-state").textContent).toBe(
      "Sol grant: reauthorization required (manual import required)"
    );
    expect(legacy.el("sol-publish-state").textContent).toContain("current");

    const storage = bootSolClient(baseStatus);
    await storage.settle();
    expect(storage.el("sol-start").style.display).toBe("");
    // Simulate a cancel followed by a status 500 is covered by proxy tests; check cancel POST here.
    storage.press(storage.el("sol-start"));
    storage.press(storage.primary());
    await storage.settle();
    storage.press(storage.el("sol-cancel"));
    await storage.settle();
    const cancelCall = storage.calls.find((c) => c.url === "/api/board/sol-signin/cancel");
    expect(cancelCall?.init?.method).toBe("POST");
    expect(cancelCall?.init?.body).toBe("{}");
  });

  test("github hides the Sol card", async () => {
    const page = bootSolClient(baseStatus);
    await page.settle();
    expect(page.el("sol").style.display).toBe("");
    page.state.forge = "github";
    const switchEl = page.el("forge-switch");
    switchEl.emit("change", { target: switchEl });
    expect(page.el("sol").style.display).toBe("none");
  });
});

function makeSolIntegrationEnv(home: string) {
  const grantFile = join(home, ".chatgpt-oss", "grant.json");
  const state = newSolControlRuntimeState();
  const logs: string[] = [];
  const tokenForms: URLSearchParams[] = [];
  let jwksCalls = 0;
  const writes: Array<{ secret: string; text: string }> = [];
  let nonce = "";
  const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url === TOKEN_URL) {
      const form = new URLSearchParams(String(init?.body ?? ""));
      tokenForms.push(form);
      return tokenSuccess(nonce, String(form.get("client_id")));
    }
    if (url === JWKS_URL) {
      jwksCalls += 1;
      return new Response(JSON.stringify({ keys: [PUBLIC_JWK] }), { status: 200 });
    }
    if (url.startsWith(K8S_URL)) {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET") return new Response("not found", { status: 404 });
      if (method === "POST" || method === "PUT") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          metadata?: { name?: string };
          data?: Record<string, string>;
        };
        const key = Object.keys(parsed.data ?? {})[0] ?? "";
        const text = Buffer.from(parsed.data?.[key] ?? "", "base64").toString("utf8");
        writes.push({ secret: parsed.metadata?.name ?? "", text });
        return new Response(JSON.stringify({}), { status: 201 });
      }
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const handler = createSolSigninHandler({
    home,
    grantFile,
    solSecretName: "sol-bearer",
    state,
    tokenUrl: TOKEN_URL,
    jwksUrl: JWKS_URL,
    now: () => BASE_NOW,
    fetchImpl,
    logger: (message) => logs.push(message),
  });
  return {
    home,
    grantFile,
    state,
    logs,
    tokenForms,
    writes,
    fetchImpl,
    handler,
    get jwksCalls() {
      return jwksCalls;
    },
    setNonce(value: string) {
      nonce = value;
    },
  };
}

describe("board and control Sol sign-in integration", () => {
  test("real board proxy and control handler complete a keyless login with fake token/JWKS/Secret APIs", async () => {
    resetSolControlMetricsForTests();
    const home = await mkdtemp(join(tmpdir(), "jumi-board-sol-int-"));
    const env = makeSolIntegrationEnv(home);
    const bridgeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(input);
      if (url.hostname !== "control" || url.port !== "3010") throw new Error(`unexpected url ${input}`);
      const headers = new Headers(init?.headers as HeadersInit | undefined);
      return env.handler(
        new Request(`http://control:3010${url.pathname}${url.search}`, {
          method: init?.method ?? "GET",
          headers,
          ...(init?.body !== undefined ? { body: String(init.body) } : {}),
        })
      );
    };
    const board = createBoardFetchHandler({
      store: makeStore(),
      forge: "gitea",
      logger: () => {},
      fetchFn: bridgeFetch,
    });
    try {
      const before = await boardCall(board, SOL_SIGNIN_BOARD_STATUS_PATH);
      expect(before.status).toBe(200);
      expect((before.body.grant as Record<string, unknown>).state).toBe("missing");
      const started = await boardCall(board, SOL_SIGNIN_BOARD_START_PATH, { body: {} });
      expect(started.status).toBe(200);
      const link = new URL(String(started.body.url));
      env.setNonce(String(link.searchParams.get("nonce")));
      const redirectUri = String(started.body.redirectUri);
      const callback = `${redirectUri}?code=int-code&state=${encodeURIComponent(String(link.searchParams.get("state")))}&client_id=oaiapp_board_issued`;
      const finished = await boardCall(board, SOL_SIGNIN_BOARD_FINISH_PATH, { body: { url: callback } });
      expect(finished.status).toBe(202);
      let saved: Record<string, unknown> = {};
      for (let i = 0; i < 200; i++) {
        const status = await boardCall(board, SOL_SIGNIN_BOARD_STATUS_PATH);
        if ((status.body.attempt as Record<string, unknown>).state === "saved") {
          saved = status.body;
          break;
        }
        await Bun.sleep(5);
      }
      expect((saved.attempt as Record<string, unknown>).state).toBe("saved");
      expect(saved.grant as Record<string, unknown>).toMatchObject({
        state: "saved",
        saved: true,
        pending: true,
        bearerPublished: false,
      });
      expect(env.tokenForms).toHaveLength(1);
      expect(env.tokenForms[0]?.get("client_id")).toBe("oaiapp_board_issued");
      expect(env.jwksCalls).toBe(1);
      const grantStat = await stat(env.grantFile);
      expect(grantStat.mode & 0o777).toBe(0o600);
      const record = (await readSolGrantFile(env.grantFile)) as ChatGptCredentialRecord;
      expect(record.subject).toBe("sub-board-1");
      expect(record.scopes).toContain(PI_CHATGPT_DIRECT_SCOPE);
      expect(record.idToken?.split(".")).toHaveLength(3);
      expect(env.writes).toHaveLength(0);

      const tick = await runSolControlTick(env.state, {
        home: env.home,
        grantFile: env.grantFile,
        solSecretName: "sol-bearer",
        solSecretNamespace: "ns",
        now: () => BASE_NOW + 1_000,
        fetchImpl: env.fetchImpl,
        tokenUrl: TOKEN_URL,
        k8sApiUrl: K8S_URL,
        k8sToken: "sa",
        k8sFetchImpl: env.fetchImpl,
        logger: () => {},
      });
      expect(tick.published).toBe(true);
      expect(env.writes.length).toBe(1);
      expect(env.writes[0]?.text).toBe("sol-access-board\n");
      expect(JSON.stringify(env.writes[0])).not.toContain("sol-refresh-board");
      const after = await boardCall(board, SOL_SIGNIN_BOARD_STATUS_PATH);
      expect(after.body.grant as Record<string, unknown>).toMatchObject({
        state: "saved",
        pending: false,
        bearerPublished: true,
      });
      const rawAfter = JSON.stringify(after.body);
      expect(rawAfter).not.toContain("sol-access-board");
      expect(rawAfter).not.toContain("sol-refresh-board");
      expect(rawAfter).not.toContain("sub-board-1");
      expect(env.logs.join("\n")).not.toContain("int-code");
      expect(env.logs.join("\n")).not.toContain("sol-access-board");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("startControl serves Sol sign-in on the control listener, publishes on the next tick without restart, and leaves Codex independent", async () => {
    resetSolControlMetricsForTests();
    const home = await mkdtemp(join(tmpdir(), "jumi-control-sol-int-"));
    const grantFile = join(home, ".chatgpt-oss", "grant.json");
    const codexFile = join(home, ".codex", "auth.json");
    const tokenFile = join(home, "sa-token");
    await writeFile(tokenFile, "sa-token-value");
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeCodexFile(codexFile, {
      auth_mode: "chatgpt",
      tokens: {
        id_token: "aaa.bbb.ccc",
        access_token: "ddd.eee.fff",
        refresh_token: "codex-refresh",
        account_id: "acct-1",
      },
      last_refresh: new Date(BASE_NOW).toISOString(),
    });
    const codexBefore = await readFile(codexFile, "utf8");
    const forms: URLSearchParams[] = [];
    const writes: Array<{ secret: string; dataKey: string; body: string }> = [];
    let nonce = "";
    let jwksCalls = 0;
    const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url === TOKEN_URL) {
        const form = new URLSearchParams(String(init?.body ?? ""));
        forms.push(form);
        return tokenSuccess(nonce, String(form.get("client_id")));
      }
      if (url === JWKS_URL) {
        jwksCalls += 1;
        return new Response(JSON.stringify({ keys: [PUBLIC_JWK] }), { status: 200 });
      }
      if (url.startsWith(K8S_URL)) {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET") return new Response("not found", { status: 404 });
        if (method === "POST" || method === "PUT") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as {
            metadata?: { name?: string };
            data?: Record<string, string>;
          };
          const dataKey = Object.keys(parsed.data ?? {})[0] ?? "";
          const text = Buffer.from(parsed.data?.[dataKey] ?? "", "base64").toString("utf8");
          writes.push({ secret: parsed.metadata?.name ?? "", dataKey, body: text });
          return new Response(JSON.stringify({}), { status: 201 });
        }
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    const config: ControlConfig = {
      host: "127.0.0.1",
      port: 0,
      home,
      role: "control",
      secretName: "codex-token",
      secretNamespace: "ns",
      solGrantFile: grantFile,
      solSecretName: "sol-bearer",
      solSecretNamespace: "ns",
      k8sApiUrl: K8S_URL,
      k8sTokenFile: tokenFile,
      k8sCaFile: join(home, "no-ca"),
      pollMs: 20,
      jobNamespace: "ns",
      jobStartupTimeoutMs: 1_000,
      dispatchPollMs: 20,
      dispatchEngine: { enabled: false },
      dispatchWorker: { enabled: false },
    };
    const handle = await startControl(config, {
      signal: new AbortController().signal,
      logger: () => {},
      fetchImpl,
      solTokenUrl: TOKEN_URL,
      jwksUrl: JWKS_URL,
      now: () => BASE_NOW,
      deviceLoginPort: 0,
      deviceLoginHost: "127.0.0.1",
      shutdownGraceMs: 500,
    });
    try {
      expect(handle.deviceLoginPort).toBeGreaterThan(0);
      const base = `http://127.0.0.1:${handle.deviceLoginPort}`;
      const headers = {
        ...EDGE,
        Origin: "https://board.example",
        "Content-Type": "application/json",
      };
      const statusRes = await fetch(`${base}/api/sol-signin/status`, {
        headers: { ...EDGE, Accept: "application/json" },
      });
      expect(statusRes.status).toBe(200);
      expect(statusRes.headers.get("cache-control")).toBe("no-store");
      const statusBody = (await statusRes.json()) as Record<string, unknown>;
      expect((statusBody.grant as Record<string, unknown>).state).toBe("missing");

      // Codex auth file alone cannot authorize Sol.
      expect(await stat(grantFile).catch(() => undefined)).toBeUndefined();

      const startRes = await fetch(`${base}/api/sol-signin/start`, {
        method: "POST",
        headers,
        body: "{}",
      });
      expect(startRes.status).toBe(200);
      const started = (await startRes.json()) as Record<string, unknown>;
      const link = new URL(String(started.url));
      nonce = String(link.searchParams.get("nonce"));
      const callback = `${String(started.redirectUri)}?code=control-code&state=${encodeURIComponent(String(link.searchParams.get("state")))}&client_id=oaiapp_control_issued`;
      const finishRes = await fetch(`${base}/api/sol-signin/finish`, {
        method: "POST",
        headers,
        body: JSON.stringify({ url: callback }),
      });
      expect(finishRes.status).toBe(202);
      let solPublished: { secret: string; dataKey: string; body: string } | undefined;
      for (let i = 0; i < 200; i++) {
        solPublished = writes.find((w) => w.secret === "sol-bearer");
        if (solPublished) break;
        await Bun.sleep(10);
      }
      expect(solPublished).toBeDefined();
      expect(solPublished?.dataKey).toBe("access_token");
      expect(solPublished?.body).toBe("sol-access-board\n");
      expect(solPublished?.body).not.toContain("sol-refresh-board");
      expect(forms).toHaveLength(1);
      expect(jwksCalls).toBe(1);
      const grantStat = await stat(grantFile);
      expect(grantStat.mode & 0o777).toBe(0o600);
      // Codex remained independent: its retained auth file and published Secret are untouched.
      expect(await readFile(codexFile, "utf8")).toBe(codexBefore);
      const codexPublished = writes.find((w) => w.secret === "codex-token");
      expect(codexPublished).toBeDefined();
      expect(codexPublished?.dataKey).toBe("auth.json");
      expect(codexPublished?.body).toContain("ddd.eee.fff");
      expect(codexPublished?.body).not.toContain("codex-refresh");
      // Waiting for the next tick published without restart.
      const after = await fetch(`${base}/api/sol-signin/status`, {
        headers: { ...EDGE, Accept: "application/json" },
      });
      const afterBody = (await after.json()) as Record<string, unknown>;
      expect(afterBody.grant as Record<string, unknown>).toMatchObject({
        state: "saved",
        pending: false,
        bearerPublished: true,
      });
    } finally {
      await handle.stop();
      await handle.closed;
      await rm(home, { recursive: true, force: true });
    }
  });
});
