import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertNoRefreshToken,
  buildTokenOnlyAuth,
  CODEX_REFRESH_THRESHOLD_FRACTION,
  CodexLoginDeadError,
  codexAccessExpiryMs,
  codexAccessRemainingMs,
  codexLoginDeadNotice,
  codexLoginDeathReason,
  codexTokenLifetimeMs,
  getCodexControlSnapshot,
  isPublishableCodexAuth,
  postCodexRefresh,
  readCodexAuthFile,
  renderCodexControlMetrics,
  resetCodexControlMetricsForTests,
  shouldRefreshCodex,
  writeCodexAuthDurably,
} from "../src/codex_control.ts";
import { probeAccessToken, probeIdToken, tokenOnlyAuth } from "../src/codex_token_probe.ts";
import {
  currentControlLoginDead,
  newControlRuntimeState,
  publishCurrentToken,
  runControlTick,
} from "../src/control.ts";

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function jwtWithClaims(claims: Record<string, unknown>): string {
  return `${b64url({ alg: "none" })}.${b64url(claims)}.sig`;
}

function fullAuth(opts: {
  accessExp: number;
  refresh?: string;
  lastRefresh?: string;
  accountId?: string;
  idToken?: string;
}): Record<string, unknown> {
  const access = jwtWithClaims({ exp: opts.accessExp, iat: opts.accessExp - 3600 });
  return {
    auth_mode: "chatgpt",
    tokens: {
      access_token: access,
      refresh_token: opts.refresh ?? "refresh-live",
      id_token: opts.idToken ?? probeIdToken(opts.accountId ?? "acc-1"),
      account_id: opts.accountId ?? "acc-1",
    },
    last_refresh: opts.lastRefresh ?? new Date((opts.accessExp - 3600) * 1000).toISOString(),
  };
}

describe("codex refresh threshold is a fraction", () => {
  test("fraction constant is not a hardcoded day count", () => {
    expect(CODEX_REFRESH_THRESHOLD_FRACTION).toBe(0.5);
  });

  test("far-expiry token does not refresh; near-expiry does", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const farExp = nowSec + 3600;
    const far = fullAuth({ accessExp: farExp });
    expect(shouldRefreshCodex(far, nowSec * 1000)).toBe(false);

    // Remaining 5min of a 1h lifetime: 5/60 < 0.5 → refresh.
    const nearExp = nowSec + 5 * 60;
    const near = fullAuth({ accessExp: nearExp });
    expect(shouldRefreshCodex(near, nowSec * 1000)).toBe(true);
  });

  test("short-lived token uses the same fraction", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    // 60s lifetime, 10s remaining: 10/60 < 0.5 → refresh.
    const exp = nowSec + 10;
    const auth = fullAuth({ accessExp: exp, lastRefresh: new Date((exp - 60) * 1000).toISOString() });
    expect(codexTokenLifetimeMs(auth)).toBe(60_000);
    expect(codexAccessRemainingMs(auth, nowSec * 1000)).toBe(10_000);
    expect(shouldRefreshCodex(auth, nowSec * 1000)).toBe(true);

    // Same 60s lifetime, 50s remaining: 50/60 > 0.5 → no refresh.
    const freshExp = nowSec + 50;
    const fresh = fullAuth({
      accessExp: freshExp,
      lastRefresh: new Date((freshExp - 60) * 1000).toISOString(),
    });
    expect(shouldRefreshCodex(fresh, nowSec * 1000)).toBe(false);
  });

  test("missing expiry refreshes; missing refresh token never posts", () => {
    const auth = {
      auth_mode: "chatgpt",
      tokens: { access_token: "not-a-jwt", refresh_token: "r", id_token: probeIdToken(), account_id: "a" },
      last_refresh: new Date().toISOString(),
    };
    expect(shouldRefreshCodex(auth, Date.now())).toBe(true);
    const noRefresh = fullAuth({ accessExp: Math.floor(Date.now() / 1000) + 10, refresh: "" });
    // Empty refresh means the token-only shape: control must never POST it.
    expect(shouldRefreshCodex(noRefresh, Date.now())).toBe(false);
  });
});

describe("codex rotation write", () => {
  test("writes the rotated pair durably and re-reads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-codex-rotate-"));
    try {
      const home = join(dir, "home");
      await mkdir(join(home, ".codex"), { recursive: true });
      const path = join(home, ".codex", "auth.json");
      const nowSec = Math.floor(Date.now() / 1000);
      await writeFile(path, JSON.stringify(fullAuth({ accessExp: nowSec + 3600 })), "utf8");

      const nextAccess = probeAccessToken(nowSec + 3600, "rotated");
      const next = {
        ...(await readCodexAuthFile(path)),
        tokens: {
          ...((await readCodexAuthFile(path)).tokens as Record<string, unknown>),
          access_token: nextAccess,
          refresh_token: "refresh-rotated",
        },
        last_refresh: new Date().toISOString(),
      };
      await writeCodexAuthDurably(path, next);
      const reread = await readCodexAuthFile(path);
      expect((reread.tokens as Record<string, unknown>).access_token).toBe(nextAccess);
      expect((reread.tokens as Record<string, unknown>).refresh_token).toBe("refresh-rotated");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("codex publish shape", () => {
  test("token-only doc passes the probe shape and carries no refresh", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const full = fullAuth({ accessExp: nowSec + 3600 });
    const doc = buildTokenOnlyAuth(full);
    expect(isPublishableCodexAuth(doc)).toBe(true);
    expect((doc.tokens as Record<string, unknown>).refresh_token).toBe("");
    expect(doc.auth_mode).toBe("chatgpt");
    assertNoRefreshToken(doc, "refresh-live");
    // The published JSON text itself must not contain the real refresh token.
    expect(JSON.stringify(doc)).not.toContain("refresh-live");
  });

  test("refuses documents that fail the shape", () => {
    expect(isPublishableCodexAuth(tokenOnlyAuth())).toBe(false); // no auth_mode
    const good = buildTokenOnlyAuth(fullAuth({ accessExp: Math.floor(Date.now() / 1000) + 3600 }));
    expect(isPublishableCodexAuth(good)).toBe(true);
    const missingKey = structuredClone(good) as Record<string, unknown>;
    delete (missingKey.tokens as Record<string, unknown>).refresh_token;
    expect(isPublishableCodexAuth(missingKey)).toBe(false);
    const withRefresh = structuredClone(good) as Record<string, unknown>;
    (withRefresh.tokens as Record<string, unknown>).refresh_token = "secret";
    expect(isPublishableCodexAuth(withRefresh)).toBe(false);
    expect(() => assertNoRefreshToken(withRefresh, "secret")).toThrow();
    const badId = structuredClone(good) as Record<string, unknown>;
    (badId.tokens as Record<string, unknown>).id_token = "only.two";
    expect(isPublishableCodexAuth(badId)).toBe(false);
    const noLast = structuredClone(good) as Record<string, unknown>;
    delete noLast.last_refresh;
    expect(isPublishableCodexAuth(noLast)).toBe(false);
  });

  test("no published document can contain a refresh token", async () => {
    const seen: string[] = [];
    const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
      if (String(input).includes("/oauth/token")) {
        return new Response(
          JSON.stringify({
            access_token: probeAccessToken(Math.floor(Date.now() / 1000) + 3600),
            refresh_token: "refresh-new",
            id_token: probeIdToken(),
          }),
          { status: 200 }
        );
      }
      if ((init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify({ metadata: { resourceVersion: "1" } }), { status: 200 });
      }
      const body = String(init?.body ?? "");
      seen.push(body);
      // Decode the Secret payload and prove the refresh key is empty.
      const parsed = JSON.parse(body) as { data?: Record<string, string> };
      const authJson = Buffer.from(parsed.data?.["auth.json"] ?? "", "base64").toString("utf8");
      expect(authJson).not.toContain("refresh-live");
      expect(authJson).not.toContain("refresh-new");
      expect(JSON.parse(authJson).tokens.refresh_token).toBe("");
      return new Response(JSON.stringify({ metadata: { resourceVersion: "1" } }), { status: 200 });
    };
    const dir = await mkdtemp(join(tmpdir(), "jumi-codex-pub-"));
    try {
      const home = join(dir, "home");
      await mkdir(join(home, ".codex"), { recursive: true });
      const nowSec = Math.floor(Date.now() / 1000);
      await writeFile(
        join(home, ".codex", "auth.json"),
        JSON.stringify(
          fullAuth({ accessExp: nowSec + 60, lastRefresh: new Date((nowSec - 3540) * 1000).toISOString() })
        ),
        "utf8"
      );
      resetCodexControlMetricsForTests();
      const state = newControlRuntimeState();
      const result = await runControlTick(state, {
        home,
        now: () => nowSec * 1000,
        fetchImpl,
        k8sApiUrl: "https://k8s.example",
        k8sNamespace: "ns",
        k8sSecretName: "codex-token",
        k8sToken: "sa-token",
        k8sFetchImpl: fetchImpl,
      });
      expect(result.refreshed).toBe(true);
      expect(result.published).toBe(true);
      expect(seen.length).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("codex publish retry and login death", () => {
  test("a failed publish is retried and then succeeds", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-codex-retry-"));
    try {
      const home = join(dir, "home");
      await mkdir(join(home, ".codex"), { recursive: true });
      const nowSec = Math.floor(Date.now() / 1000);
      await writeFile(
        join(home, ".codex", "auth.json"),
        JSON.stringify(fullAuth({ accessExp: nowSec + 3600 })),
        "utf8"
      );
      resetCodexControlMetricsForTests();
      let calls = 0;
      const k8sFetch: (input: string, init?: RequestInit) => Promise<Response> = async (input, init) => {
        calls += 1;
        if (String(input).includes("/oauth/token")) throw new Error("must not refresh on startup publish");
        if ((init?.method ?? "GET") === "GET") return new Response("not found", { status: 404 });
        if (calls === 2) return new Response("boom", { status: 500 });
        return new Response(JSON.stringify({}), { status: 201 });
      };
      // Startup publish fails once...
      await expect(
        publishCurrentToken({
          home,
          k8sApiUrl: "https://k8s.example",
          k8sNamespace: "ns",
          k8sSecretName: "s",
          k8sToken: "t",
          k8sFetchImpl: k8sFetch,
        })
      ).rejects.toThrow();
      // ...and the retry succeeds.
      await publishCurrentToken({
        home,
        k8sApiUrl: "https://k8s.example",
        k8sNamespace: "ns",
        k8sSecretName: "s",
        k8sToken: "t",
        k8sFetchImpl: k8sFetch,
      });
      expect(calls).toBeGreaterThanOrEqual(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a failed tick publish is retried on the next tick without a refresh", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-codex-tickretry-"));
    try {
      const home = join(dir, "home");
      await mkdir(join(home, ".codex"), { recursive: true });
      const nowSec = Math.floor(Date.now() / 1000);
      await writeFile(
        join(home, ".codex", "auth.json"),
        JSON.stringify(
          fullAuth({ accessExp: nowSec + 60, lastRefresh: new Date((nowSec - 3540) * 1000).toISOString() })
        ),
        "utf8"
      );
      resetCodexControlMetricsForTests();
      const state = newControlRuntimeState();
      const rotatedAccess = probeAccessToken(nowSec + 3600, "tick-retry");
      let writes = 0;
      const k8sFetch: (input: string, init?: RequestInit) => Promise<Response> = async (_input, init) => {
        if ((init?.method ?? "GET") === "GET") return new Response("not found", { status: 404 });
        writes += 1;
        if (writes === 1) return new Response("boom", { status: 500 });
        const body = String(init?.body ?? "");
        expect(body).not.toContain("refresh-live");
        return new Response(JSON.stringify({}), { status: 201 });
      };
      const refreshFetch = async (input: string, init?: RequestInit): Promise<Response> => {
        if (String(input).includes("/oauth/token")) {
          return new Response(
            JSON.stringify({ access_token: rotatedAccess, refresh_token: "refresh-new", id_token: probeIdToken() }),
            { status: 200 }
          );
        }
        return k8sFetch(input, init);
      };
      // First tick refreshes but the Secret write fails.
      await expect(
        runControlTick(state, {
          home,
          now: () => nowSec * 1000,
          fetchImpl: refreshFetch,
          k8sApiUrl: "https://k8s.example",
          k8sNamespace: "ns",
          k8sSecretName: "s",
          k8sToken: "t",
          k8sFetchImpl: refreshFetch,
        })
      ).rejects.toThrow();
      expect(writes).toBe(1);
      expect(state.lastPublishedAccessHash).toBeUndefined();
      // The rotated access token is durable even though the publish failed.
      const reread = await readCodexAuthFile(join(home, ".codex", "auth.json"));
      expect((reread.tokens as Record<string, unknown>).access_token).toBe(rotatedAccess);

      // Second tick: no refresh due, but the same access token is published.
      let posts = 0;
      const secondFetch = async (input: string, init?: RequestInit): Promise<Response> => {
        if (String(input).includes("/oauth/token")) {
          posts += 1;
          throw new Error("must not refresh when the rotated token is fresh");
        }
        return k8sFetch(input, init);
      };
      const second = await runControlTick(state, {
        home,
        now: () => nowSec * 1000 + 1000,
        fetchImpl: secondFetch,
        k8sApiUrl: "https://k8s.example",
        k8sNamespace: "ns",
        k8sSecretName: "s",
        k8sToken: "t",
        k8sFetchImpl: secondFetch,
      });
      expect(posts).toBe(0);
      expect(second.refreshed).toBe(false);
      expect(second.published).toBe(true);
      expect(writes).toBe(2);

      // Third tick: Secret already holds this access token, so no write.
      const third = await runControlTick(state, {
        home,
        now: () => nowSec * 1000 + 2000,
        fetchImpl: secondFetch,
        k8sApiUrl: "https://k8s.example",
        k8sNamespace: "ns",
        k8sSecretName: "s",
        k8sToken: "t",
        k8sFetchImpl: secondFetch,
      });
      expect(third.refreshed).toBe(false);
      expect(third.published).toBe(false);
      expect(writes).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refresh_token_reused and invalid_refresh_token are login death", async () => {
    expect(codexLoginDeathReason(401, '{"error":"refresh_token_reused"}')).toBe("refresh_token_reused");
    expect(codexLoginDeathReason(401, "invalid_refresh_token")).toBe("invalid_refresh_token");
    expect(codexLoginDeathReason(401, "refresh_token_invalidated")).toBe("refresh_token_invalidated");
    expect(codexLoginDeathReason(401, '{"error":"some_new_code"}')).toBe("unauthorized");
    expect(codexLoginDeathReason(401, "")).toBe("unauthorized");
    expect(codexLoginDeathReason(500, "refresh_token_reused")).toBeUndefined();

    for (const body of ['{"error":"refresh_token_reused"}', "invalid_refresh_token"]) {
      const fetchImpl = async (input: string): Promise<Response> => {
        if (String(input).includes("/oauth/token")) return new Response(body, { status: 401 });
        return new Response(JSON.stringify({}), { status: 200 });
      };
      const dir = await mkdtemp(join(tmpdir(), "jumi-codex-dead-"));
      try {
        const home = join(dir, "home");
        await mkdir(join(home, ".codex"), { recursive: true });
        const nowSec = Math.floor(Date.now() / 1000);
        await writeFile(
          join(home, ".codex", "auth.json"),
          JSON.stringify(
            fullAuth({ accessExp: nowSec + 60, lastRefresh: new Date((nowSec - 3540) * 1000).toISOString() })
          ),
          "utf8"
        );
        resetCodexControlMetricsForTests();
        const state = newControlRuntimeState();
        const first = await runControlTick(state, {
          home,
          now: () => nowSec * 1000,
          fetchImpl,
          k8sApiUrl: "https://k8s.example",
          k8sNamespace: "ns",
          k8sSecretName: "s",
          k8sToken: "t",
          k8sFetchImpl: fetchImpl,
        });
        expect(first.loginDead).toBe(true);
        expect(state.loginDead).toBe(true);
        // Second tick with the same grant does not POST again.
        let posts = 0;
        const counting = async (input: string): Promise<Response> => {
          if (String(input).includes("/oauth/token")) posts += 1;
          return fetchImpl(input);
        };
        const second = await runControlTick(state, {
          home,
          now: () => nowSec * 1000 + 1000,
          fetchImpl: counting,
          k8sApiUrl: "https://k8s.example",
          k8sNamespace: "ns",
          k8sSecretName: "s",
          k8sToken: "t",
          k8sFetchImpl: counting,
        });
        expect(second.loginDead).toBe(true);
        expect(posts).toBe(0);
        // Surfaced in metrics and on the board notice, without tokens.
        const metrics = renderCodexControlMetrics();
        expect(metrics).toContain("codex_login_dead");
        expect(metrics).not.toContain("refresh-live");
        const notice = codexLoginDeadNotice();
        expect(notice).toContain("Codex login dead");
        expect(notice).not.toContain("refresh-live");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  test("status read clears a stale login death only once the refresh token rotates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-codex-dead-status-"));
    try {
      const home = join(dir, "home");
      await mkdir(join(home, ".codex"), { recursive: true });
      const nowSec = Math.floor(Date.now() / 1000);
      await writeFile(
        join(home, ".codex", "auth.json"),
        JSON.stringify(
          fullAuth({ accessExp: nowSec + 60, lastRefresh: new Date((nowSec - 3540) * 1000).toISOString() })
        ),
        "utf8"
      );
      const fetchImpl = async (input: string): Promise<Response> => {
        if (String(input).includes("/oauth/token")) {
          return new Response('{"error":"refresh_token_reused"}', { status: 401 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      };
      resetCodexControlMetricsForTests();
      const state = newControlRuntimeState();
      const first = await runControlTick(state, {
        home,
        now: () => nowSec * 1000,
        fetchImpl,
        publish: false,
      });
      expect(first.loginDead).toBe(true);
      expect(state.loginDead).toBe(true);

      // Same grant still on disk: the status read keeps reporting the death
      // (credential presence is not health, and no token is leaked).
      const stillDead = await currentControlLoginDead(state, home);
      expect(stillDead).toEqual({ dead: true, reason: "refresh_token_reused" });
      expect(state.loginDead).toBe(true);

      // A new device login writes a different refresh token: the status read
      // clears the stale flag even though the device-login manager state
      // stays signed-in indefinitely.
      await writeFile(
        join(home, ".codex", "auth.json"),
        JSON.stringify(fullAuth({ accessExp: nowSec + 3600, refresh: "refresh-after-new-login" })),
        "utf8"
      );
      const cleared = await currentControlLoginDead(state, home);
      expect(cleared).toEqual({ dead: false });
      expect(state.loginDead).toBe(false);
      expect(state.loginDeadReason).toBeUndefined();
      expect(state.deadRefreshHash).toBeUndefined();
      expect(getCodexControlSnapshot().loginDead).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("postCodexRefresh throws CodexLoginDeadError without logging tokens", async () => {
    const fetchImpl = async () => new Response('{"error":"refresh_token_reused"}', { status: 401 });
    try {
      await postCodexRefresh("super-secret-refresh", { fetchImpl });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(CodexLoginDeadError);
      expect(String((err as Error).message)).not.toContain("super-secret-refresh");
    }
  });

  test("metrics export remaining, lifetime, and last refresh", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-codex-metrics-"));
    try {
      const home = join(dir, "home");
      await mkdir(join(home, ".codex"), { recursive: true });
      const nowSec = Math.floor(Date.now() / 1000);
      await writeFile(
        join(home, ".codex", "auth.json"),
        JSON.stringify(fullAuth({ accessExp: nowSec + 1800 })),
        "utf8"
      );
      resetCodexControlMetricsForTests();
      const before = getCodexControlSnapshot();
      expect(before.remainingSeconds).toBeUndefined();
      await runControlTick(newControlRuntimeState(), { home, now: () => nowSec * 1000, publish: false });
      const metrics = renderCodexControlMetrics();
      expect(metrics).toContain("codex_access_token_seconds_remaining");
      expect(metrics).toContain("codex_access_token_lifetime_seconds");
      expect(metrics).toContain("codex_last_refresh_timestamp_seconds");
      expect(codexAccessExpiryMs("bad")).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refresh updates the remaining and lifetime gauges to the new token", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-codex-refresh-gauges-"));
    try {
      const home = join(dir, "home");
      await mkdir(join(home, ".codex"), { recursive: true });
      const nowSec = Math.floor(Date.now() / 1000);
      const oldExp = nowSec + 60;
      await writeFile(
        join(home, ".codex", "auth.json"),
        JSON.stringify(fullAuth({ accessExp: oldExp, lastRefresh: "2020-01-01T00:00:00.000Z" })),
        "utf8"
      );
      resetCodexControlMetricsForTests();
      const beforeAuth = await readCodexAuthFile(join(home, ".codex", "auth.json"));
      const oldRemaining = Math.floor(codexAccessRemainingMs(beforeAuth, nowSec * 1000)! / 1000);
      const oldLifetime = Math.floor(codexTokenLifetimeMs(beforeAuth)! / 1000);
      expect(oldRemaining).toBe(60);
      expect(oldLifetime).not.toBe(864_000);

      const newExp = nowSec + 864_000;
      const newAccess = probeAccessToken(newExp, "refreshed");
      const fetchImpl = async (input: string): Promise<Response> => {
        if (String(input).includes("/oauth/token")) {
          return new Response(
            JSON.stringify({
              access_token: newAccess,
              refresh_token: "refresh-new",
              id_token: probeIdToken(),
            }),
            { status: 200 }
          );
        }
        throw new Error(`unexpected fetch to ${input}`);
      };
      const state = newControlRuntimeState();
      const result = await runControlTick(state, {
        home,
        now: () => nowSec * 1000,
        fetchImpl,
        publish: false,
      });
      expect(result.refreshed).toBe(true);

      const reread = await readCodexAuthFile(join(home, ".codex", "auth.json"));
      expect((reread.tokens as Record<string, unknown>).access_token).toBe(newAccess);
      const expectedRemaining = Math.floor(codexAccessRemainingMs(reread, nowSec * 1000)! / 1000);
      const expectedLifetime = Math.floor(codexTokenLifetimeMs(reread)! / 1000);
      expect(expectedRemaining).toBe(864_000);
      expect(expectedLifetime).toBe(864_000);

      const snap = getCodexControlSnapshot();
      expect(snap.lastRefreshTimestampSeconds).toBe(nowSec);
      expect(snap.remainingSeconds).toBe(expectedRemaining);
      expect(snap.lifetimeSeconds).toBe(expectedLifetime);
      expect(snap.remainingSeconds).not.toBe(oldRemaining);
      expect(snap.lifetimeSeconds).not.toBe(oldLifetime);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("startup publish re-reads the service-account token file on every call", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-codex-satoken-"));
    try {
      const home = join(dir, "home");
      await mkdir(join(home, ".codex"), { recursive: true });
      const nowSec = Math.floor(Date.now() / 1000);
      await writeFile(
        join(home, ".codex", "auth.json"),
        JSON.stringify(fullAuth({ accessExp: nowSec + 3600 })),
        "utf8"
      );
      const tokenFile = join(dir, "sa-token");
      await writeFile(tokenFile, "sa-v1\n", "utf8");
      const seen: string[] = [];
      const k8sFetch = async (_input: string, init?: RequestInit): Promise<Response> => {
        if ((init?.method ?? "GET") === "GET") return new Response("not found", { status: 404 });
        seen.push(String((init?.headers as Record<string, string>)?.Authorization ?? ""));
        return new Response(JSON.stringify({}), { status: 201 });
      };
      resetCodexControlMetricsForTests();
      await publishCurrentToken({
        home,
        k8sApiUrl: "https://k8s.example",
        k8sNamespace: "ns",
        k8sSecretName: "s",
        k8sTokenFile: tokenFile,
        k8sFetchImpl: k8sFetch,
      });
      await writeFile(tokenFile, "sa-v2\n", "utf8");
      await publishCurrentToken({
        home,
        k8sApiUrl: "https://k8s.example",
        k8sNamespace: "ns",
        k8sSecretName: "s",
        k8sTokenFile: tokenFile,
        k8sFetchImpl: k8sFetch,
      });
      expect(seen).toEqual(["Bearer sa-v1", "Bearer sa-v2"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("publish retries once with a re-read token after a 401 rotation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-codex-sarotate-"));
    try {
      const home = join(dir, "home");
      await mkdir(join(home, ".codex"), { recursive: true });
      const nowSec = Math.floor(Date.now() / 1000);
      await writeFile(
        join(home, ".codex", "auth.json"),
        JSON.stringify(fullAuth({ accessExp: nowSec + 3600 })),
        "utf8"
      );
      const tokenFile = join(dir, "sa-token");
      await writeFile(tokenFile, "sa-old\n", "utf8");
      const seen: string[] = [];
      const k8sFetch = async (_input: string, init?: RequestInit): Promise<Response> => {
        if ((init?.method ?? "GET") === "GET") return new Response("not found", { status: 404 });
        const auth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
        seen.push(auth);
        if (auth === "Bearer sa-old") {
          await writeFile(tokenFile, "sa-new\n", "utf8");
          return new Response("unauthorized", { status: 401 });
        }
        return new Response(JSON.stringify({}), { status: 201 });
      };
      resetCodexControlMetricsForTests();
      const ok = await publishCurrentToken({
        home,
        k8sApiUrl: "https://k8s.example",
        k8sNamespace: "ns",
        k8sSecretName: "s",
        k8sTokenFile: tokenFile,
        k8sFetchImpl: k8sFetch,
      });
      expect(ok).toBe(true);
      expect(seen).toEqual(["Bearer sa-old", "Bearer sa-new"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
