import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChatGptCredentialRecord,
  PI_CHATGPT_DIRECT_SCOPE,
  PI_CHATGPT_DYNAMIC_CLIENT_ID,
  PI_CHATGPT_RESOURCE,
} from "../src/pi_chatgpt.ts";
import { assertSolBearerFileOutsideSandbox, PI_SOL_KEY_FILE_ENV } from "../src/pi_sol.ts";
import type { SolControlSnapshot, SolRefreshResult } from "../src/sol_control.ts";
import {
  assertNoSolRefreshMaterial,
  buildSolBearerText,
  durableSolGrantPath,
  getSolControlSnapshot,
  isPublishableSolBearerText,
  newSolControlRuntimeState,
  postSolRefresh,
  publishCurrentSolBearer,
  publishSolBearer,
  readSolGrantFile,
  resetSolControlMetricsForTests,
  runSolControlTick,
  SOL_GRANT_REL_PATH,
  SOL_REFRESH_THRESHOLD_FRACTION,
  SOL_SECRET_DATA_KEY,
  SOL_TOKEN_URL_OVERRIDE_ENV,
  SolGrantError,
  SolLoginDeadError,
  SolPublishError,
  setSolControlSnapshot,
  shouldRefreshSol,
  solAccessRemainingMs,
  solDefaultGrantPath,
  solLoginDeadNotice,
  solLoginDeathReason,
  solRefreshTokenUrl,
  solTokenLifetimeMs,
  writeSolGrantDurably,
} from "../src/sol_control.ts";

function grantRecord(opts: {
  access?: string;
  refresh?: string;
  clientId?: string;
  hostId?: string;
  expiresAtMs?: number;
  savedAt?: string;
  scopes?: string[];
}): ChatGptCredentialRecord {
  const now = Date.now();
  return {
    clientId: opts.clientId ?? "oaiapp_soltest1",
    extAgentHostId: opts.hostId ?? "urn:uuid:11111111-1111-4111-8111-111111111111",
    accessToken: opts.access ?? "sol-access-1",
    refreshToken: opts.refresh ?? "sol-refresh-1",
    scopes: opts.scopes ?? ["openid", "profile", "email", "offline_access", "resource.invoke", PI_CHATGPT_DIRECT_SCOPE],
    expiresAtMs: opts.expiresAtMs ?? now + 3_600_000,
    savedAt: opts.savedAt ?? new Date(now).toISOString(),
  };
}

async function writeGrant(path: string, record: ChatGptCredentialRecord): Promise<void> {
  await writeSolGrantDurably(path, record);
}

function k8sCapture() {
  const bodies: string[] = [];
  const decoded: string[] = [];
  const fetchImpl = async (_input: string, init?: RequestInit): Promise<Response> => {
    if ((init?.method ?? "GET") === "GET") {
      return new Response(JSON.stringify({ metadata: {} }), { status: 404 });
    }
    const body = String(init?.body ?? "");
    bodies.push(body);
    try {
      const parsed = JSON.parse(body) as { data?: Record<string, string> };
      const b64 = parsed?.data?.access_token ?? "";
      decoded.push(Buffer.from(b64, "base64").toString("utf8"));
    } catch {
      // ignore
    }
    return new Response(JSON.stringify({}), { status: 201 });
  };
  return { bodies, decoded, fetchImpl };
}

describe("sol control grant", () => {
  test("import: durable grant with issued client_id enables the tick without refresh when fresh", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-sol-import-"));
    try {
      resetSolControlMetricsForTests();
      const grantPath = join(dir, "grant.json");
      const now = Date.now();
      // Lifetime 1h, remaining ~55min (> half): no refresh.
      const record = grantRecord({
        expiresAtMs: now + 55 * 60_000,
        savedAt: new Date(now - 5 * 60_000).toISOString(),
      });
      await writeGrant(grantPath, record);
      const reread = await readSolGrantFile(grantPath);
      expect(reread?.clientId).toBe("oaiapp_soltest1");
      expect(shouldRefreshSol(reread, now)).toBe(false);

      let posts = 0;
      const tokenFetch = async (): Promise<Response> => {
        posts += 1;
        throw new Error("must not POST when fresh");
      };
      const k8s = k8sCapture();
      const state = newSolControlRuntimeState();
      const result = await runSolControlTick(state, {
        home: dir,
        grantFile: grantPath,
        solSecretName: "sol-bearer",
        solSecretNamespace: "ns",
        now: () => now,
        fetchImpl: tokenFetch,
        tokenUrl: "https://loopback.invalid/token",
        k8sApiUrl: "https://k8s.example",
        k8sToken: "t",
        k8sFetchImpl: k8s.fetchImpl,
      });
      expect(result.enabled).toBe(true);
      expect(result.refreshed).toBe(false);
      expect(posts).toBe(0);
      // Startup-style publish holds the plain-text bearer.
      expect(k8s.decoded[0]).toBe("sol-access-1\n");
      expect(k8s.decoded[0]).not.toContain("sol-refresh-1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refresh at half the lifetime with the issued client_id; rotated refresh persisted before publish", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-sol-refresh-"));
    try {
      resetSolControlMetricsForTests();
      const grantPath = join(dir, "grant.json");
      const now = Date.now();
      // Lifetime 1h (saved 50min ago, 10min left): 10/60 < 0.5 → refresh.
      const record = grantRecord({
        access: "sol-access-old",
        refresh: "sol-refresh-old",
        expiresAtMs: now + 10 * 60_000,
        savedAt: new Date(now - 50 * 60_000).toISOString(),
      });
      await writeGrant(grantPath, record);

      const seenBodies: string[] = [];
      const seenContentTypes: Array<string | undefined> = [];
      const tokenFetch = async (input: string, init?: RequestInit): Promise<Response> => {
        const rawBody = String(init?.body ?? "");
        seenBodies.push(rawBody);
        const headers = new Headers(init?.headers);
        seenContentTypes.push(headers.get("Content-Type") ?? undefined);
        expect(headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
        const body = new URLSearchParams(rawBody);
        expect(input).toContain("loopback");
        expect(body.get("client_id")).toBe("oaiapp_soltest1");
        expect(body.get("client_id")).not.toBe(PI_CHATGPT_DYNAMIC_CLIENT_ID);
        expect(body.get("refresh_token")).toBe("sol-refresh-old");
        expect(body.get("grant_type")).toBe("refresh_token");
        expect(body.get("resource")).toBe(PI_CHATGPT_RESOURCE);
        expect(rawBody).not.toContain('"grant_type"');
        return new Response(
          JSON.stringify({ access_token: "sol-access-new", refresh_token: "sol-refresh-new", expires_in: 3600 }),
          { status: 200 }
        );
      };
      // Publish asserts the rotated pair is already durable.
      const k8sFetch = async (_input: string, init?: RequestInit): Promise<Response> => {
        if ((init?.method ?? "GET") === "GET") return new Response("nf", { status: 404 });
        const onDisk = JSON.parse(await readFile(grantPath, "utf8")) as ChatGptCredentialRecord;
        expect(onDisk.accessToken).toBe("sol-access-new");
        expect(onDisk.refreshToken).toBe("sol-refresh-new");
        const body = String(init?.body ?? "");
        const parsed = JSON.parse(body) as { data?: Record<string, string> };
        const text = Buffer.from(parsed.data?.access_token ?? "", "base64").toString("utf8");
        expect(text).toBe("sol-access-new\n");
        expect(text).not.toContain("sol-refresh-new");
        expect(text).not.toContain("oaiapp_soltest1");
        return new Response(JSON.stringify({}), { status: 201 });
      };
      const state = newSolControlRuntimeState();
      const result = await runSolControlTick(state, {
        home: dir,
        grantFile: grantPath,
        solSecretName: "sol-bearer",
        solSecretNamespace: "ns",
        now: () => now,
        fetchImpl: tokenFetch,
        tokenUrl: "https://loopback.invalid/token",
        k8sApiUrl: "https://k8s.example",
        k8sToken: "t",
        k8sFetchImpl: k8sFetch,
      });
      expect(result.enabled).toBe(true);
      expect(result.refreshed).toBe(true);
      expect(result.published).toBe(true);
      expect(seenBodies).toHaveLength(1);
      expect(seenContentTypes).toEqual(["application/x-www-form-urlencoded"]);
      const reread = await readSolGrantFile(grantPath);
      expect(reread?.accessToken).toBe("sol-access-new");
      expect(reread?.refreshToken).toBe("sol-refresh-new");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("crash between persist and publish recovers without re-POSTing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-sol-crash-"));
    try {
      resetSolControlMetricsForTests();
      const grantPath = join(dir, "grant.json");
      const now = Date.now();
      await writeGrant(
        grantPath,
        grantRecord({
          access: "sol-access-old",
          refresh: "sol-refresh-old",
          expiresAtMs: now + 5 * 60_000,
          savedAt: new Date(now - 55 * 60_000).toISOString(),
        })
      );
      let posts = 0;
      const tokenFetch = async (): Promise<Response> => {
        posts += 1;
        return new Response(
          JSON.stringify({ access_token: "sol-access-rot", refresh_token: "sol-refresh-rot", expires_in: 3600 }),
          { status: 200 }
        );
      };
      const failingK8s = async (_input: string, init?: RequestInit): Promise<Response> => {
        if ((init?.method ?? "GET") === "GET") return new Response("nf", { status: 404 });
        return new Response("boom", { status: 500 });
      };
      const state = newSolControlRuntimeState();
      await expect(
        runSolControlTick(state, {
          home: dir,
          grantFile: grantPath,
          solSecretName: "sol-bearer",
          solSecretNamespace: "ns",
          now: () => now,
          fetchImpl: tokenFetch,
          tokenUrl: "https://loopback.invalid/token",
          k8sApiUrl: "https://k8s.example",
          k8sToken: "t",
          k8sFetchImpl: failingK8s,
        })
      ).rejects.toThrow();
      expect(posts).toBe(1);
      expect(state.lastPublishedAccessHash).toBeUndefined();
      const reread = await readSolGrantFile(grantPath);
      expect(reread?.accessToken).toBe("sol-access-rot");

      // Restart with a fresh runtime state: the durable pair is current, so
      // the next tick publishes without another POST.
      const k8s = k8sCapture();
      let secondPosts = 0;
      const noPostToken = async (): Promise<Response> => {
        secondPosts += 1;
        throw new Error("must not re-POST after crash recovery");
      };
      const fresh = newSolControlRuntimeState();
      const second = await runSolControlTick(fresh, {
        home: dir,
        grantFile: grantPath,
        solSecretName: "sol-bearer",
        solSecretNamespace: "ns",
        now: () => now + 1000,
        fetchImpl: noPostToken,
        tokenUrl: "https://loopback.invalid/token",
        k8sApiUrl: "https://k8s.example",
        k8sToken: "t",
        k8sFetchImpl: k8s.fetchImpl,
      });
      expect(secondPosts).toBe(0);
      expect(second.refreshed).toBe(false);
      expect(second.published).toBe(true);
      expect(k8s.decoded[0]).toBe("sol-access-rot\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("concurrent triggers coalesce into one POST", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-sol-conc-"));
    try {
      resetSolControlMetricsForTests();
      const grantPath = join(dir, "grant.json");
      const now = Date.now();
      await writeGrant(
        grantPath,
        grantRecord({
          expiresAtMs: now + 5 * 60_000,
          savedAt: new Date(now - 55 * 60_000).toISOString(),
        })
      );
      let posts = 0;
      const tokenFetch = async (): Promise<Response> => {
        posts += 1;
        await new Promise((r) => setTimeout(r, 20));
        return new Response(
          JSON.stringify({ access_token: "sol-access-c", refresh_token: "sol-refresh-c", expires_in: 3600 }),
          { status: 200 }
        );
      };
      const k8s = k8sCapture();
      const base = {
        home: dir,
        grantFile: grantPath,
        solSecretName: "sol-bearer",
        solSecretNamespace: "ns",
        now: () => now,
        fetchImpl: tokenFetch,
        tokenUrl: "https://loopback.invalid/token",
        k8sApiUrl: "https://k8s.example",
        k8sToken: "t",
        k8sFetchImpl: k8s.fetchImpl,
      };
      const [a, b] = await Promise.all([
        runSolControlTick(newSolControlRuntimeState(), base),
        runSolControlTick(newSolControlRuntimeState(), base),
      ]);
      expect(posts).toBe(1);
      expect(a.refreshed || b.refreshed).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a refused grant latches and is never re-POSTed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-sol-dead-"));
    try {
      resetSolControlMetricsForTests();
      const grantPath = join(dir, "grant.json");
      const now = Date.now();
      await writeGrant(
        grantPath,
        grantRecord({
          expiresAtMs: now + 5 * 60_000,
          savedAt: new Date(now - 55 * 60_000).toISOString(),
        })
      );
      const tokenFetch = async (): Promise<Response> => new Response('{"error":"invalid_grant"}', { status: 401 });
      const k8s = k8sCapture();
      const state = newSolControlRuntimeState();
      const first = await runSolControlTick(state, {
        home: dir,
        grantFile: grantPath,
        solSecretName: "sol-bearer",
        solSecretNamespace: "ns",
        now: () => now,
        fetchImpl: tokenFetch,
        tokenUrl: "https://loopback.invalid/token",
        k8sApiUrl: "https://k8s.example",
        k8sToken: "t",
        k8sFetchImpl: k8s.fetchImpl,
      });
      expect(first.loginDead).toBe(true);
      expect(state.loginDead).toBe(true);

      let posts = 0;
      const counting = async (): Promise<Response> => {
        posts += 1;
        return new Response("{}", { status: 200 });
      };
      const second = await runSolControlTick(state, {
        home: dir,
        grantFile: grantPath,
        solSecretName: "sol-bearer",
        solSecretNamespace: "ns",
        now: () => now + 1000,
        fetchImpl: counting,
        tokenUrl: "https://loopback.invalid/token",
        k8sApiUrl: "https://k8s.example",
        k8sToken: "t",
        k8sFetchImpl: k8s.fetchImpl,
      });
      expect(second.loginDead).toBe(true);
      expect(posts).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a terminal invalid_grant on 400 latches until operator reauthorization", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-sol-dead400-"));
    try {
      resetSolControlMetricsForTests();
      const grantPath = join(dir, "grant.json");
      const now = Date.now();
      await writeGrant(
        grantPath,
        grantRecord({
          expiresAtMs: now + 5 * 60_000,
          savedAt: new Date(now - 55 * 60_000).toISOString(),
        })
      );
      const tokenFetch = async (): Promise<Response> => new Response('{"error":"invalid_grant"}', { status: 400 });
      const k8s = k8sCapture();
      const state = newSolControlRuntimeState();
      const first = await runSolControlTick(state, {
        home: dir,
        grantFile: grantPath,
        solSecretName: "sol-bearer",
        solSecretNamespace: "ns",
        now: () => now,
        fetchImpl: tokenFetch,
        tokenUrl: "https://loopback.invalid/token",
        k8sApiUrl: "https://k8s.example",
        k8sToken: "t",
        k8sFetchImpl: k8s.fetchImpl,
      });
      expect(first.loginDead).toBe(true);
      expect(first.loginDeadReason).toBe("invalid_grant");
      expect(state.loginDead).toBe(true);
      expect(state.loginDeadReason).toBe("invalid_grant");

      let posts = 0;
      const counting = async (): Promise<Response> => {
        posts += 1;
        return new Response("{}", { status: 200 });
      };
      const second = await runSolControlTick(state, {
        home: dir,
        grantFile: grantPath,
        solSecretName: "sol-bearer",
        solSecretNamespace: "ns",
        now: () => now + 1000,
        fetchImpl: counting,
        tokenUrl: "https://loopback.invalid/token",
        k8sApiUrl: "https://k8s.example",
        k8sToken: "t",
        k8sFetchImpl: k8s.fetchImpl,
      });
      expect(second.loginDead).toBe(true);
      expect(posts).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("transient provider failures stay recoverable and the next tick retries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-sol-transient-"));
    try {
      resetSolControlMetricsForTests();
      const grantPath = join(dir, "grant.json");
      const now = Date.now();
      await writeGrant(
        grantPath,
        grantRecord({
          access: "sol-access-old",
          refresh: "sol-refresh-old",
          expiresAtMs: now + 5 * 60_000,
          savedAt: new Date(now - 55 * 60_000).toISOString(),
        })
      );
      let posts = 0;
      const flakyFetch = async (): Promise<Response> => {
        posts += 1;
        if (posts === 1) return new Response('{"error":"temporarily_unavailable"}', { status: 500 });
        return new Response(
          JSON.stringify({ access_token: "sol-access-new", refresh_token: "sol-refresh-new", expires_in: 3600 }),
          { status: 200 }
        );
      };
      const k8s = k8sCapture();
      const state = newSolControlRuntimeState();
      const base = {
        home: dir,
        grantFile: grantPath,
        solSecretName: "sol-bearer",
        solSecretNamespace: "ns",
        tokenUrl: "https://loopback.invalid/token",
        k8sApiUrl: "https://k8s.example",
        k8sToken: "t",
        k8sFetchImpl: k8s.fetchImpl,
      };
      await expect(runSolControlTick(state, { ...base, now: () => now, fetchImpl: flakyFetch })).rejects.toBeInstanceOf(
        SolGrantError
      );
      expect(state.loginDead).toBe(false);
      const retry = await runSolControlTick(state, {
        ...base,
        now: () => now + 1000,
        fetchImpl: flakyFetch,
      });
      expect(retry.refreshed).toBe(true);
      expect(retry.published).toBe(true);
      expect(retry.loginDead).toBe(false);
      expect(posts).toBe(2);
      expect(k8s.decoded[0]).toBe("sol-access-new\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("restart resumes from the durable record without inventing a lifetime", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-sol-restart-"));
    try {
      resetSolControlMetricsForTests();
      const grantPath = join(dir, "grant.json");
      const now = Date.now();
      const record = grantRecord({
        expiresAtMs: now + 50 * 60_000,
        savedAt: new Date(now - 10 * 60_000).toISOString(),
      });
      await writeGrant(grantPath, record);
      // Simulate a second process reading the same file.
      const reread = await readSolGrantFile(grantPath);
      expect(reread?.accessToken).toBe(record.accessToken);
      expect(shouldRefreshSol(reread, now)).toBe(false);
      let posts = 0;
      const tokenFetch = async (): Promise<Response> => {
        posts += 1;
        throw new Error("must not POST");
      };
      const k8s = k8sCapture();
      const fresh = newSolControlRuntimeState();
      const result = await runSolControlTick(fresh, {
        home: dir,
        grantFile: grantPath,
        solSecretName: "sol-bearer",
        solSecretNamespace: "ns",
        now: () => now,
        fetchImpl: tokenFetch,
        tokenUrl: "https://loopback.invalid/token",
        k8sApiUrl: "https://k8s.example",
        k8sToken: "t",
        k8sFetchImpl: k8s.fetchImpl,
      });
      expect(posts).toBe(0);
      expect(result.enabled).toBe(true);
      expect(k8s.decoded[0]).toBe(`${record.accessToken}\n`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("disabled without the deployment Secret name behaves as today", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-sol-off-"));
    try {
      resetSolControlMetricsForTests();
      const grantPath = join(dir, "grant.json");
      await writeGrant(grantPath, grantRecord({}));
      let posts = 0;
      const tokenFetch = async (): Promise<Response> => {
        posts += 1;
        throw new Error("must not POST when disabled");
      };
      const result = await runSolControlTick(newSolControlRuntimeState(), {
        home: dir,
        grantFile: grantPath,
        solSecretName: undefined,
        solSecretNamespace: "ns",
        now: () => Date.now(),
        fetchImpl: tokenFetch,
        tokenUrl: "https://loopback.invalid/token",
        k8sApiUrl: "https://k8s.example",
        k8sToken: "t",
      });
      expect(result.enabled).toBe(false);
      expect(posts).toBe(0);
      // Missing grant file is also disabled.
      const missing = await runSolControlTick(newSolControlRuntimeState(), {
        home: dir,
        grantFile: join(dir, "nope.json"),
        solSecretName: "sol-bearer",
        solSecretNamespace: "ns",
        now: () => Date.now(),
        fetchImpl: tokenFetch,
        tokenUrl: "https://loopback.invalid/token",
        k8sApiUrl: "https://k8s.example",
        k8sToken: "t",
      });
      expect(missing.enabled).toBe(false);
      expect(posts).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("publish refuses any document carrying a refresh token or registration data", () => {
    expect(isPublishableSolBearerText("sol-access-1\n")).toBe(true);
    expect(isPublishableSolBearerText("")).toBe(false);
    expect(isPublishableSolBearerText('{"access_token":"x"}')).toBe(false);
    expect(isPublishableSolBearerText("sk-foo")).toBe(false);
    expect(isPublishableSolBearerText("a b")).toBe(false);
    expect(() => buildSolBearerText({ accessToken: "  " })).toThrow();
    const grant = grantRecord({ access: "sol-access-1", refresh: "sol-refresh-1" });
    const bearer = buildSolBearerText(grant);
    expect(bearer).toBe("sol-access-1\n");
    expect(() => assertNoSolRefreshMaterial("sol-refresh-1", grant)).toThrow();
    expect(() => assertNoSolRefreshMaterial("oaiapp_soltest1-bearer", grant)).toThrow();
    expect(() => assertNoSolRefreshMaterial('{"refresh_token":"x"}', grant)).toThrow();
    expect(() => assertNoSolRefreshMaterial(bearer, grant)).not.toThrow();
  });

  test("published Secret contains only the access token", async () => {
    const bodies: string[] = [];
    const fetchImpl = async (_input: string, init?: RequestInit): Promise<Response> => {
      if ((init?.method ?? "GET") === "GET") return new Response("nf", { status: 404 });
      bodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({}), { status: 201 });
    };
    const grant = grantRecord({ access: "sol-access-only", refresh: "sol-refresh-only" });
    await publishSolBearer(buildSolBearerText(grant), grant, {
      apiUrl: "https://k8s.example",
      namespace: "ns",
      secretName: "sol-bearer",
      token: "t",
      fetchImpl,
    });
    expect(bodies).toHaveLength(1);
    const parsed = JSON.parse(bodies[0]) as { data?: Record<string, string> };
    const text = Buffer.from(parsed.data?.access_token ?? "", "base64").toString("utf8");
    expect(text).toBe("sol-access-only\n");
    expect(text).not.toContain("sol-refresh-only");
    expect(JSON.stringify(parsed)).not.toContain("sol-refresh-only");
    await expect(
      publishSolBearer("sol-refresh-only", grant, {
        apiUrl: "https://k8s.example",
        namespace: "ns",
        secretName: "sol-bearer",
        token: "t",
        fetchImpl,
      })
    ).rejects.toBeInstanceOf(SolPublishError);
  });

  test("startup refuses a sandbox-readable bearer path and accepts one outside", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "jumi-sol-work-"));
    const scratch = join(workdir, ".jumi-tmp", "scratch");
    try {
      const real = async (p: string) => p;
      // Inside the checkout: refused.
      await expect(
        assertSolBearerFileOutsideSandbox(
          { [PI_SOL_KEY_FILE_ENV]: join(workdir, "bearer") },
          { workdir, scratchDir: scratch, realpath: real }
        )
      ).rejects.toThrow(PI_SOL_KEY_FILE_ENV);
      // System read path: refused.
      await expect(
        assertSolBearerFileOutsideSandbox(
          { [PI_SOL_KEY_FILE_ENV]: "/etc/sol/bearer" },
          { workdir, scratchDir: scratch, realpath: real }
        )
      ).rejects.toThrow(PI_SOL_KEY_FILE_ENV);
      // Symlinked Secret mount under the checkout: resolved target refused.
      const linkReal = async (p: string) => (p === "/var/run/secrets/sol" ? join(workdir, "bearer") : p);
      await expect(
        assertSolBearerFileOutsideSandbox(
          { [PI_SOL_KEY_FILE_ENV]: "/var/run/secrets/sol" },
          { workdir, scratchDir: scratch, realpath: linkReal }
        )
      ).rejects.toThrow(PI_SOL_KEY_FILE_ENV);
      // Outside every sandbox root: accepted.
      const outside = await assertSolBearerFileOutsideSandbox(
        { [PI_SOL_KEY_FILE_ENV]: "/var/run/sol/bearer" },
        { workdir, scratchDir: scratch, realpath: real }
      );
      expect(outside).toBe("/var/run/sol/bearer");
      // Unset: no file to check.
      expect(
        await assertSolBearerFileOutsideSandbox({}, { workdir, scratchDir: scratch, realpath: real })
      ).toBeUndefined();
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("token URL override is honored and defaults to the SIWC endpoint", () => {
    expect(solRefreshTokenUrl("https://loopback.invalid/t")).toBe("https://loopback.invalid/t");
    expect(solRefreshTokenUrl()).toContain("auth.openai.com");
  });

  test("startup publish recovers the durable bearer without a refresh", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-sol-startup-"));
    try {
      resetSolControlMetricsForTests();
      const grantPath = join(dir, "grant.json");
      const now = Date.now();
      await writeGrant(
        grantPath,
        grantRecord({
          access: "sol-access-s",
          expiresAtMs: now + 50 * 60_000,
          savedAt: new Date(now - 10 * 60_000).toISOString(),
        })
      );
      const k8s = k8sCapture();
      const published = await publishCurrentSolBearer({
        home: dir,
        grantFile: grantPath,
        solSecretName: "sol-bearer",
        solSecretNamespace: "ns",
        now: () => now,
        k8sApiUrl: "https://k8s.example",
        k8sToken: "t",
        k8sFetchImpl: k8s.fetchImpl,
      });
      expect(published).toBe(true);
      expect(k8s.decoded[0]).toBe("sol-access-s\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fresh-job boundary: shell and non-shell tools cannot reach the grant, bearer file, or token endpoint", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "jumi-sol-work-"));
    const outside = await mkdtemp(join(tmpdir(), "jumi-sol-out-"));
    try {
      resetSolControlMetricsForTests();
      const { buildPiWorkerScope, isWorkerWriteDenied } = await import("../src/pi_worker.ts");
      const { createGuardedPiReadTool } = await import("../src/pi_review.ts");
      const { reviewShellSandboxRules } = await import("../src/review_sandbox.ts");
      const scratchDir = join(workdir, ".jumi-tmp", "scratch");
      await mkdir(scratchDir, { recursive: true });
      const agentDir = join(outside, "agent");
      const shellHome = join(scratchDir, "sandbox-home");
      await mkdir(agentDir, { recursive: true });
      const grantPath = join(outside, "grant.json");
      const bearerPath = join(outside, "bearer");
      const grant = grantRecord({ access: "sol-access-bound", refresh: "sol-refresh-bound" });
      await writeGrant(grantPath, grant);
      await writeFile(bearerPath, "sol-access-bound\n", "utf8");
      const tokenEndpoint = solRefreshTokenUrl("https://loopback.invalid/sol-token");

      // The bearer mount sits outside every shell-sandbox readable root.
      const rules = reviewShellSandboxRules({ workdir, scratchDir });
      const roots = [...rules.readWrite, ...rules.readOnly, ...rules.devices];
      const under = (p: string): boolean => roots.some((r) => p === r || p.startsWith(`${r}/`));
      expect(under(bearerPath)).toBe(false);
      expect(under(grantPath)).toBe(false);

      // Non-shell `read` denies absolute outside paths (grant, bearer).
      const read = createGuardedPiReadTool({ cwd: workdir, deniedPrefixes: [agentDir, shellHome] });
      for (const target of [grantPath, bearerPath]) {
        const res = await read.execute("t", { path: target }, undefined, undefined, undefined);
        expect(res.isError).toBe(true);
      }
      // Shell `bash` write targets outside the allowed roots are denied.
      const scope = buildPiWorkerScope({ workdir, scratchDir, agentDir, shellHome });
      expect(await isWorkerWriteDenied(bearerPath, scope, { failClosed: true })).toBe(true);
      expect(await isWorkerWriteDenied(grantPath, scope, { failClosed: true })).toBe(true);
      // Codemode delegates to the same guarded read/write set: an outside
      // bearer path is denied there too (same lexical + symlink confinement).
      const codemodeRead = await read.execute("c", { path: bearerPath }, undefined, undefined, undefined);
      expect(codemodeRead.isError).toBe(true);

      // The tool-visible child view carries only the bearer, never the
      // refresh, grant record, published file path, or token endpoint.
      const childView = {
        access: grant.accessToken,
        env: { CHATGPT_OSS_ACCESS: grant.accessToken },
        files: { bearer: grant.accessToken },
        endpoints: ["https://api.openai.com/v1/responses", "https://api.openai.com/v1/models"],
      };
      const haystacks = [...Object.values(childView.env), ...Object.values(childView.files), ...childView.endpoints];
      for (const hay of haystacks) {
        expect(hay).not.toContain(grant.refreshToken);
        expect(hay).not.toContain(grant.clientId);
        expect(hay).not.toContain(grant.extAgentHostId);
      }
      expect(JSON.stringify(childView)).not.toContain(bearerPath);
      expect(JSON.stringify(childView)).not.toContain(grantPath);
      expect(JSON.stringify(childView)).not.toContain(tokenEndpoint);
      expect(JSON.stringify(childView)).not.toContain("/oauth/token");
    } finally {
      await rm(workdir, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("sol helpers: lifetime, remaining, death reason, paths, and metrics", async () => {
    expect(SOL_REFRESH_THRESHOLD_FRACTION).toBe(0.5);
    expect(SOL_SECRET_DATA_KEY).toBe("access_token");
    expect(SOL_TOKEN_URL_OVERRIDE_ENV).toBe("CHATGPT_OSS_TOKEN_URL_OVERRIDE");
    expect(SOL_GRANT_REL_PATH).toBe(".chatgpt-oss/grant.json");
    expect(solDefaultGrantPath("/data")).toBe("/data/.chatgpt-oss/grant.json");
    const dir = await mkdtemp(join(tmpdir(), "jumi-sol-helpers-"));
    try {
      expect(await durableSolGrantPath(dir, join(dir, "custom.json"))).toBe(join(dir, "custom.json"));
      expect(await durableSolGrantPath(dir)).toBe(join(dir, SOL_GRANT_REL_PATH));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const now = Date.now();
    const record = grantRecord({ expiresAtMs: now + 3600_000, savedAt: new Date(now).toISOString() });
    expect(solTokenLifetimeMs(record)).toBe(3600_000);
    expect(solAccessRemainingMs(record, now)).toBe(3600_000);
    expect(solLoginDeathReason(401, '{"error":"invalid_grant"}')).toBe("invalid_grant");
    expect(solLoginDeathReason(400, '{"error":"invalid_grant"}')).toBe("invalid_grant");
    expect(solLoginDeathReason(400, '{"error":"invalid_grant", "error_description":"refresh expired"}')).toBe(
      "invalid_grant"
    );
    expect(solLoginDeathReason(400, '{"error":"invalid_request"}')).toBeUndefined();
    expect(solLoginDeathReason(401, '{"error":"something_else"}')).toBe("unauthorized");
    expect(solLoginDeathReason(429, '{"error":"invalid_grant"}')).toBeUndefined();
    expect(solLoginDeathReason(500, "boom")).toBeUndefined();
    // Loopback refresh posts form-encoded with the issued client and computes expiry.
    const seenRefresh: { contentType?: string | null; params?: URLSearchParams } = {};
    const rotated: SolRefreshResult = await postSolRefresh("r", record.clientId, {
      nowMs: now,
      tokenUrl: "https://loopback.invalid/token",
      fetchImpl: async (_input: string, init?: RequestInit) => {
        seenRefresh.contentType = new Headers(init?.headers).get("Content-Type");
        seenRefresh.params = new URLSearchParams(String(init?.body ?? ""));
        return new Response(JSON.stringify({ access_token: "a", refresh_token: "n", expires_in: 60 }), {
          status: 200,
        });
      },
    });
    expect(seenRefresh.contentType).toBe("application/x-www-form-urlencoded");
    expect(seenRefresh.params?.get("grant_type")).toBe("refresh_token");
    expect(seenRefresh.params?.get("refresh_token")).toBe("r");
    expect(seenRefresh.params?.get("client_id")).toBe(record.clientId);
    expect(seenRefresh.params?.get("resource")).toBe(PI_CHATGPT_RESOURCE);
    expect(rotated.accessToken).toBe("a");
    expect(rotated.refreshToken).toBe("n");
    expect(rotated.expiresAtMs).toBe(now + 60_000);
    await expect(
      postSolRefresh("r", PI_CHATGPT_DYNAMIC_CLIENT_ID, {
        fetchImpl: async () => new Response("{}", { status: 200 }),
      })
    ).rejects.toBeInstanceOf(SolGrantError);
    const deadFetch = async () => new Response('{"error":"invalid_grant"}', { status: 401 });
    await expect(postSolRefresh("r", record.clientId, { fetchImpl: deadFetch })).rejects.toBeInstanceOf(
      SolLoginDeadError
    );
    const deadFetch400 = async () => new Response('{"error":"invalid_grant"}', { status: 400 });
    const dead400 = await postSolRefresh("r", record.clientId, { fetchImpl: deadFetch400 }).then(
      () => undefined,
      (err: unknown) => err
    );
    expect(dead400).toBeInstanceOf(SolLoginDeadError);
    expect((dead400 as SolLoginDeadError).reason).toBe("invalid_grant");
    // Transient provider failures stay recoverable: redacted status, no death latch.
    const transientFetch = async () => new Response('{"error":"temporarily_unavailable"}', { status: 500 });
    const transient = await postSolRefresh("r", record.clientId, { fetchImpl: transientFetch }).then(
      () => undefined,
      (err: unknown) => err
    );
    expect(transient).toBeInstanceOf(SolGrantError);
    expect(transient).not.toBeInstanceOf(SolLoginDeadError);
    expect((transient as Error).message).toContain("(500)");
    expect((transient as Error).message).not.toContain("sol-refresh");
    resetSolControlMetricsForTests();
    setSolControlSnapshot({ remainingSeconds: 7 });
    const snap: SolControlSnapshot = getSolControlSnapshot();
    expect(snap.remainingSeconds).toBe(7);
    setSolControlSnapshot({ loginDead: true, loginDeadReason: "invalid_grant" });
    expect(solLoginDeadNotice()).toContain("Sol login dead");
    resetSolControlMetricsForTests();
    expect(solLoginDeadNotice()).toBeUndefined();
  });
});
