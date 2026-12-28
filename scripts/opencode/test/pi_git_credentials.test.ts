import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { JUMI_REVIEW_CONTEXT } from "../src/ci.ts";
import { makeIssueApi } from "../src/forge_fake.ts";
import { GithubAPI } from "../src/github_api.ts";
import { readPiConflictLatestBase } from "../src/pi_conflict_catchup.ts";
import { checkPiConflictPreCommit } from "../src/pi_conflict_merge.ts";
import { createPiParentGitCredentials, type PiResolvedGitCredential } from "../src/pi_git_credentials.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../src/pi_opencode_go.ts";
import { PI_PARENT_GIT_EXPECTED_ORIGIN_ENV, runPiParentGit } from "../src/pi_parent_git.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import type { IssueApi, Pull } from "../src/ports.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeIssueJob, makeWorkerConfig } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { git } from "./harness/git.ts";
import { type LoopbackStep, makeLoopback } from "./harness/loopback.ts";
import { withTempDirs } from "./harness/temp.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const ISSUE = 12;
const BRANCH = "jumi/issue-12-fix-the-thing";

function goCatalog(): PiProfileCatalog {
  return {
    "pi-go-spark": {
      provider: PI_GO_PROVIDER_ID,
      model: PI_GO_MODEL_ID,
      effort: "high",
      endpoint: "https://opencode.ai/zen/go/v1",
      fundingPool: "go-pool",
      payer: "go-subscription",
      credentialRef: "env:EXAMPLE_GO_KEY",
      scopes: ["public"],
      sku: "contributor",
    },
  };
}

function piDeployment() {
  return { mode: "pi" as const, catalog: goCatalog(), allowlist: ["pi-go-spark"] };
}

function implementSteps(): LoopbackStep[] {
  return [
    { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
    { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
    { tool: "jumi_set_handoff", args: { notes: "edited app.txt" } },
  ];
}

describe("pi parent git credentials", () => {
  test("renews after a model run and shares the credential across adjacent transports", async () => {
    let now = 1_700_000_000_000;
    let calls = 0;
    const env: Record<string, string | undefined> = {
      GIT_AUTH_HOST: "github.example",
      GIT_AUTH_USERNAME: "checkout-user",
      GIT_AUTH_TOKEN: "checkout-token",
      GIT_AUTHOR_NAME: "jumi",
      GIT_AUTHOR_EMAIL: "jumi@localhost",
    };
    const credentials = createPiParentGitCredentials({
      env,
      nowMs: () => now,
      resolve: async () => {
        calls += 1;
        return {
          username: "x-access-token",
          token: `fresh-${calls}`,
          expiresAt: now + 60_000,
        };
      },
    });

    await credentials.ensureFresh();
    expect(calls).toBe(0);
    expect(env.GIT_AUTH_TOKEN).toBe("checkout-token");

    credentials.markModelRun();
    expect(env.GIT_AUTH_TOKEN).toBe("");
    expect(env.GIT_AUTHOR_NAME).toBe("jumi");
    const copiedEnv = { ...env };
    await credentials.ensureFresh(undefined, copiedEnv);
    await credentials.ensureFresh();
    expect(calls).toBe(1);
    expect(env.GIT_AUTH_TOKEN).toBe("fresh-1");
    expect(copiedEnv.GIT_AUTH_TOKEN).toBe("fresh-1");
    expect(copiedEnv.GIT_AUTH_USERNAME).toBe("x-access-token");
    expect(env.GIT_AUTH_USERNAME).toBe("x-access-token");
    expect(env.GIT_AUTHOR_EMAIL).toBe("jumi@localhost");

    now += 60_000;
    await credentials.ensureFresh();
    expect(calls).toBe(2);
    expect(env.GIT_AUTH_TOKEN).toBe("fresh-2");

    credentials.markModelRun();
    await credentials.ensureFresh();
    expect(calls).toBe(3);
  });

  test("stops before using a missing, blank, malformed, expired, error or thrown renewal", async () => {
    const badResults: unknown[] = [
      undefined,
      {},
      { username: "x-access-token", token: "" },
      { username: "x-access-token", token: "   " },
      { username: "x-access-token", token: "bad\ntoken" },
      { username: "x-access-token", token: "tok en" },
      { username: "x-access-token", token: 42 },
      { username: "x-access-token", token: "ghs", expiresAt: 1_000 },
      { username: "x-access-token", token: "ghs", expiresAt: Number.NaN },
      { token: "ghs" },
      { username: "   ", token: "ghs" },
      new Error("renewal boom"),
    ];
    for (const result of badResults) {
      const now = 1_700_000_000_000;
      const env: Record<string, string | undefined> = {
        GIT_AUTH_USERNAME: "checkout-user",
        GIT_AUTH_TOKEN: "checkout-token",
      };
      const credentials = createPiParentGitCredentials({
        env,
        nowMs: () => now,
        resolve: async () => result as PiResolvedGitCredential,
      });
      credentials.markModelRun();
      let thrown: unknown;
      try {
        await credentials.ensureFresh();
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeDefined();
      expect(env.GIT_AUTH_TOKEN).toBe("");
    }
    // A thrown error from the resolver also stops and leaves no checkout fallback.
    const env: Record<string, string | undefined> = { GIT_AUTH_TOKEN: "checkout-token" };
    const credentials = createPiParentGitCredentials({
      env,
      resolve: async () => {
        throw new Error("HTTP 500");
      },
    });
    credentials.markModelRun();
    await expect(credentials.ensureFresh()).rejects.toThrow("HTTP 500");
    expect(env.GIT_AUTH_TOKEN).toBe("");
  });

  test("rejects an expired token reported by the real GitHub App auth source", async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (url: RequestInfo | URL) => {
        if (String(url).includes("/graphql")) {
          return Response.json({ data: { viewer: { login: "jumi", databaseId: 1 } } });
        }
        return Response.json({});
      }) as unknown as typeof fetch;
      const api = new GithubAPI({
        auth: {
          getInstallationToken: async () => "ghs_cached",
          refreshInstallationToken: async () => "ghs_cached",
          refreshInstallationTokenInfo: async () => ({ token: "ghs_expired", expiresAt: Date.now() - 1_000 }),
        },
      });
      const creds = await api.resolveGitCredentials({ owner: OWNER, repo: REPO });
      expect(creds.expiresAt).toBeLessThan(Date.now());
      const env: Record<string, string | undefined> = {
        GIT_AUTH_USERNAME: "x-access-token",
        GIT_AUTH_TOKEN: "checkout-token",
      };
      const controller = createPiParentGitCredentials({ env, resolve: async () => creds });
      controller.markModelRun();
      await expect(controller.ensureFresh()).rejects.toThrow("expired");
      expect(env.GIT_AUTH_TOKEN).toBe("");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("transport subcommands renew a stale credential before spawn; ls-remote uses it", async () => {
    await withTempDirs(["jumi-pi-creds-transport-"], async (root) => {
      const bare = join(root!, "demo.git");
      await seedRemote(root!, bare, join(root!, "seed"));
      const baseEnv = (): Record<string, string | undefined> => ({
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/root",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTH_HOST: "github.com",
        GIT_AUTH_USERNAME: "x-access-token",
        GIT_AUTH_TOKEN: "checkout-token",
        [PI_PARENT_GIT_EXPECTED_ORIGIN_ENV]: bare,
      });
      const failures: Array<{ label: string; resolve: () => Promise<PiResolvedGitCredential> }> = [
        {
          label: "renewal failed",
          resolve: async () => {
            throw new Error("renewal failed");
          },
        },
        {
          label: "expired",
          resolve: async () => ({ username: "x-access-token", token: "ghs_expired", expiresAt: 1_000 }),
        },
      ];
      for (const failure of failures) {
        for (const args of [
          ["fetch", "origin"],
          ["ls-remote", "origin"],
          ["push", "origin", "HEAD:refs/heads/feature"],
        ]) {
          const env = baseEnv();
          const credentials = createPiParentGitCredentials({ env, resolve: failure.resolve });
          credentials.markModelRun();
          const spawnSpy = spyOn(Bun, "spawn");
          try {
            await expect(runPiParentGit(args, { cwd: root!, env, credentials })).rejects.toThrow(failure.label);
            expect(spawnSpy.mock.calls).toHaveLength(0);
          } finally {
            spawnSpy.mockRestore();
          }
          expect(env.GIT_AUTH_TOKEN).toBe("");
        }
      }
      const env = baseEnv();
      let calls = 0;
      const credentials = createPiParentGitCredentials({
        env,
        resolve: async () => {
          calls += 1;
          return { username: "x-access-token", token: "fresh-ls-remote", expiresAt: Date.now() + 60_000 };
        },
      });
      credentials.markModelRun();
      await withEnv({ JUMI_TEST_ALLOW_FILE_PROTOCOL: "1" }, async () => {
        const spawnSpy = spyOn(Bun, "spawn");
        try {
          const refs = await runPiParentGit(["ls-remote", "origin"], { cwd: root!, env, credentials });
          expect(refs).toContain("refs/heads/main");
          const lsRemoteCall = spawnSpy.mock.calls.find((call) => {
            const argv = call[0] as string[];
            return argv.includes("ls-remote");
          });
          expect(lsRemoteCall).toBeDefined();
          const spawnOpts = lsRemoteCall?.[1] as { env?: Record<string, string | undefined> } | undefined;
          expect(spawnOpts?.env?.GIT_AUTH_TOKEN).toBe("fresh-ls-remote");
          expect(spawnOpts?.env?.GIT_AUTH_USERNAME).toBe("x-access-token");
        } finally {
          spawnSpy.mockRestore();
        }
      });
      expect(calls).toBe(1);
    });
  });

  test("conflict base fetches propagate credential failures and local git skips renewal", async () => {
    await withTempDirs(["jumi-pi-creds-conflict-"], async (root) => {
      const env: Record<string, string | undefined> = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/root",
        GIT_AUTH_HOST: "github.com",
        GIT_AUTH_USERNAME: "x-access-token",
        GIT_AUTH_TOKEN: "checkout-token",
        [PI_PARENT_GIT_EXPECTED_ORIGIN_ENV]: "https://github.com/kirmanak/demo.git",
      };
      const controller = createPiParentGitCredentials({
        env,
        resolve: async () => {
          throw new Error("renewal failed");
        },
      });
      controller.markModelRun();
      await expect(
        readPiConflictLatestBase({ workdir: root!, env, defaultBranch: "main", credentials: controller })
      ).rejects.toThrow("renewal failed");
      await expect(
        checkPiConflictPreCommit({ workdir: root!, env, defaultBranch: "main", credentials: controller })
      ).rejects.toThrow("renewal failed");
      // A local command after model work never asks for a renewed credential.
      const version = await runPiParentGit(["version"], { cwd: root!, env, credentials: controller });
      expect(version).toContain("git version");
    });
  });
});

function startAuthenticatedGitServer(root: string, isValid: (token: string) => boolean) {
  const seen: string[] = [];
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname}${url.search}`);
      const auth = req.headers.get("authorization") ?? "";
      const match = /^Basic\s+(.+)$/i.exec(auth);
      const decoded = match ? Buffer.from(match[1] ?? "", "base64").toString("utf8") : "";
      const token = decoded.includes(":") ? decoded.slice(decoded.indexOf(":") + 1) : "";
      if (token) seen.push(token);
      if (!token || !isValid(token)) {
        return new Response("unauthorized", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="git"' },
        });
      }
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(await req.arrayBuffer());
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: root,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.replace(/^\?/, ""),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers.get("content-type") ?? "",
        REMOTE_USER: "jumi",
        REMOTE_ADDR: "127.0.0.1",
        SERVER_PROTOCOL: "HTTP/1.1",
        ...(req.headers.get("git-protocol") ? { GIT_PROTOCOL: req.headers.get("git-protocol") ?? "" } : {}),
        ...(body ? { CONTENT_LENGTH: String(body.byteLength) } : {}),
      };
      const proc = Bun.spawn(["git", "http-backend"], {
        env,
        stdin: body ? "pipe" : "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      if (body) {
        proc.stdin?.write(body);
        proc.stdin?.end();
      }
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).arrayBuffer(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code !== 0) throw new Error(`git http-backend failed (${code}): ${stderr}`);
      const bytes = new Uint8Array(stdout);
      let sep = -1;
      let sepLen = 0;
      for (let i = 0; i < bytes.length - 1; i += 1) {
        if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
          sep = i;
          sepLen = 4;
          break;
        }
        if (bytes[i] === 10 && bytes[i + 1] === 10) {
          sep = i;
          sepLen = 2;
          break;
        }
      }
      if (sep < 0) return new Response("bad gateway", { status: 502 });
      const headerText = new TextDecoder().decode(bytes.slice(0, sep));
      const bodyBytes = bytes.slice(sep + sepLen);
      let status = 200;
      const headers = new Headers();
      for (const line of headerText.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const colon = line.indexOf(":");
        if (colon < 0) continue;
        const key = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (key.toLowerCase() === "status") status = Number.parseInt(value, 10) || 200;
        else headers.set(key, value);
      }
      return new Response(bodyBytes, { status, headers });
    },
  });
  if (!server.port) throw new Error("git server did not bind");
  return { base: `http://127.0.0.1:${server.port}`, seen, requests, stop: () => server.stop(true) };
}

interface TokenManager {
  resolve: () => Promise<{
    username: string;
    token: string;
    embedTokenInUrl: true;
    authorName: string;
    authorEmail: string;
  }>;
  expire: () => void;
  apiRead: () => string;
  isValid: (token: string) => boolean;
  failRefresh: (fail: boolean) => void;
  refreshes: () => number;
}

function tokenManager(): TokenManager {
  let seq = 0;
  let current = "";
  const valid = new Set<string>();
  let failing = false;
  let refreshes = 0;
  return {
    resolve: async () => {
      if (failing) throw new Error("GitHub API POST /app/installations/1/access_tokens → 500: failed");
      refreshes += 1;
      current = `ghs_git_${seq++}`;
      valid.add(current);
      return {
        username: "x-access-token",
        token: current,
        embedTokenInUrl: true,
        authorName: "jumi",
        authorEmail: "jumi@localhost",
      };
    },
    expire: () => {
      valid.delete(current);
      current = "";
    },
    apiRead: () => {
      if (!current || !valid.has(current)) {
        current = `ghs_api_${seq++}`;
        valid.add(current);
      }
      return current;
    },
    isValid: (token) => valid.has(token),
    failRefresh: (fail) => {
      failing = fail;
    },
    refreshes: () => refreshes,
  };
}

async function seedRemote(root: string, bare: string, seed: string): Promise<void> {
  git(process.cwd(), ["init", "-q", seed]);
  git(seed, ["config", "user.email", "test@example.com"]);
  git(seed, ["config", "user.name", "test"]);
  await Bun.write(join(seed, "app.txt"), "broken\n");
  await Bun.write(join(seed, "notes.txt"), "plain\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "init"]);
  git(seed, ["branch", "-M", "main"]);
  await Bun.$`mkdir -p ${join(root, OWNER)}`.quiet();
  git(process.cwd(), ["clone", "-q", "--bare", seed, bare]);
  git(bare, ["config", "http.receivepack", "true"]);
}

async function runImplement(opts: {
  home: string;
  work: string;
  base: string;
  bare: string;
  tokens: TokenManager;
  onModel: () => void;
}) {
  const store = new MemoryReviewJobStore();
  await store.enqueueIssue(
    makeIssueJob({
      delivery: "delivery-1",
      cloneUrl: `${opts.base}/${OWNER}/${REPO}.git`,
      htmlUrl: `${opts.base}/${OWNER}/${REPO}/issues/${ISSUE}`,
    })
  );
  const created: Array<{ title: string; body: string; head: string; base: string }> = [];
  const notes: string[] = [];
  const bareSha = (branch: string): string | undefined => {
    try {
      return git(opts.bare, ["rev-parse", "--verify", `refs/heads/${branch}`]);
    } catch {
      return undefined;
    }
  };
  const repo = {
    name: REPO,
    full_name: `${OWNER}/${REPO}`,
    html_url: `${opts.base}/${OWNER}/${REPO}`,
    clone_url: `${opts.base}/${OWNER}/${REPO}.git`,
    default_branch: "main",
    owner: { login: OWNER },
    private: false,
    allowAutoMerge: true,
    allowMergeCommit: true,
  };
  const pull = (number: number): Pull => ({
    number,
    title: "Fix the thing",
    body: "Fixes #12",
    state: "open",
    html_url: `${opts.base}/${OWNER}/${REPO}/pull/${number}`,
    user: { login: "jumi" },
    head: {
      ref: BRANCH,
      sha: bareSha(BRANCH) ?? "a".repeat(40),
      repo: { full_name: `${OWNER}/${REPO}`, clone_url: `${opts.base}/${OWNER}/${REPO}.git` },
    },
    base: { ref: "main", sha: "basesha" },
    merged: false,
    created_at: "2026-05-23T00:00:00Z",
    updated_at: "2026-05-23T00:00:00Z",
    labels: [],
  });
  const api = makeIssueApi({
    getRepo: async () => {
      opts.tokens.apiRead();
      return repo as never;
    },
    getIssue: async () => {
      opts.tokens.apiRead();
      return {
        number: ISSUE,
        title: "Fix the thing",
        body: "Please implement this.",
        state: "open",
        html_url: `${opts.base}/${OWNER}/${REPO}/issues/${ISSUE}`,
        user: { login: "alice" },
        assignee: { login: "jumi" },
        assignees: [{ login: "jumi" }],
        updated_at: "2026-05-23T00:00:00Z",
        created_at: "2026-05-23T00:00:00Z",
        labels: ["jumi"],
      } as never;
    },
    getPR: async (_o, _r, n) => {
      opts.tokens.apiRead();
      return pull(n) as never;
    },
    createPullRequest: async (_o, _r, input) => {
      opts.tokens.apiRead();
      created.push(input as { title: string; body: string; head: string; base: string });
      return pull(21) as never;
    },
    listOpenPulls: async () => [],
    getBranchHeadSha: async (_o, _r, branch) => {
      opts.tokens.apiRead();
      const sha = bareSha(branch);
      if (!sha) throw new Error(`GitHub API GET /repos/${OWNER}/${REPO}/branches/${branch} → 404: Not Found`);
      return sha;
    },
    getBranch: async () => {
      opts.tokens.apiRead();
      return { protected: true, enableStatusCheck: true, requiredContexts: [JUMI_REVIEW_CONTEXT] } as never;
    },
    getRepoFile: async (_o, repoName, path) => {
      opts.tokens.apiRead();
      if (repoName === REPO && path === ".jumi.yml") {
        return { found: true as const, content: "verify:\n  run: sh check.sh\n" };
      }
      if (repoName === "jumi-config" || repoName === REPO) return { found: true as const, content: "{}\n" };
      return { found: false as const };
    },
    listIssueDependencies: async () => [],
    listIssueComments: async () => [],
    findStickyIssueComment: async () => undefined,
    createIssueComment: async (_o, _r, _n, body) => {
      notes.push(body);
      return { id: 55, body, user: { login: "jumi" }, created_at: "", updated_at: "" };
    },
    updateIssueComment: async (_o, _r, id, body) => {
      notes.push(body);
      return { id, body, user: { login: "jumi" }, created_at: "", updated_at: "" };
    },
    getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
    scheduleAutoMerge: async () => undefined,
    cancelAutoMerge: async () => false,
  });
  Object.assign(api, {
    listPulls: async () => [],
    listIssueTimeline: async () => [],
    resolveGitCredentials: async () => opts.tokens.resolve(),
  });
  const seams: PiJobSeams = {
    sandboxAvailable: true,
    sessionDepsFor: async () => {
      opts.onModel();
      const { runtime, model } = await makeLoopback("jumi-pi-git-cred", implementSteps());
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
    },
    verifyRunScript: async () => ({ status: "ok", exitCode: 0, output: "ok", durationMs: 1 }),
  };
  const config = makeWorkerConfig({
    workdir: opts.work,
    home: opts.home,
    harnessMode: "pi",
    forge: "github",
    giteaUrl: opts.base,
    giteaToken: "",
  });
  const logs: string[] = [];
  const tick = async (workerId: string) =>
    processWorkerTick(
      store,
      config,
      api as unknown as IssueApi,
      workerId,
      {
        implement: (async () => {
          throw new Error("must not spawn legacy");
        }) as never,
        followUp: (async () => {
          throw new Error("must not spawn legacy");
        }) as never,
        conflict: (async () => {
          throw new Error("must not spawn legacy");
        }) as never,
        piDeployment: piDeployment(),
        piSeams: seams,
      },
      (line) => logs.push(line)
    );
  const row = () => store.get(1);
  return { store, created, notes, logs, tick, row, bareSha };
}

describe("pi production checkout credential refresh", () => {
  test("expired checkout token: renewed credential pushes once and opens one linked PR", async () => {
    const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    try {
      await withTempDirs(
        ["jumi-pi-creds-home-", "jumi-pi-creds-work-", "jumi-pi-creds-root-", "jumi-pi-creds-seed-"],
        async (home, work, root, seed) => {
          const tokens = tokenManager();
          const server = startAuthenticatedGitServer(root!, (token) => tokens.isValid(token));
          const bare = join(root!, OWNER, `${REPO}.git`);
          try {
            await seedRemote(root!, bare, seed!);
            const h = await runImplement({
              home: home!,
              work: work!,
              base: server.base,
              bare,
              tokens,
              onModel: () => {
                // The checkout token expires during model/verify work; API
                // reads renew independently from the credential refresh.
                tokens.expire();
                tokens.apiRead();
              },
            });
            await h.tick("worker-1");
            const row = await h.row();
            expect(row?.state).toBe("succeeded");
            expect(h.created).toHaveLength(1);
            expect(h.created[0]?.head).toBe(BRANCH);
            expect(h.created[0]?.body).toContain("Fixes #12");
            expect(h.bareSha(BRANCH)).toBeTruthy();
            const pushes = server.seen.filter((token) => token.startsWith("ghs_git_"));
            expect(pushes.length).toBeGreaterThan(0);
            expect(server.requests.filter((r) => r.startsWith("POST ") && r.includes("git-receive-pack"))).toHaveLength(
              1
            );
            expect(tokens.refreshes()).toBeGreaterThanOrEqual(2);
          } finally {
            server.stop();
          }
        }
      );
    } finally {
      restore();
    }
  }, 30000);

  test("failed renewal stops before push/PR/attempt record; restored credentials retry same issue and generation", async () => {
    const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    try {
      await withTempDirs(
        ["jumi-pi-creds-home-", "jumi-pi-creds-work-", "jumi-pi-creds-root-", "jumi-pi-creds-seed-"],
        async (home, work, root, seed) => {
          const tokens = tokenManager();
          const server = startAuthenticatedGitServer(root!, (token) => tokens.isValid(token));
          const bare = join(root!, OWNER, `${REPO}.git`);
          try {
            await seedRemote(root!, bare, seed!);
            let failedOnce = false;
            const h = await runImplement({
              home: home!,
              work: work!,
              base: server.base,
              bare,
              tokens,
              onModel: () => {
                if (!failedOnce) {
                  failedOnce = true;
                  tokens.failRefresh(true);
                }
                tokens.expire();
                tokens.apiRead();
              },
            });
            await h.tick("worker-1");
            expect(h.bareSha(BRANCH)).toBeUndefined();
            expect(h.created).toHaveLength(0);
            const record = await h.store.firstPrPublications.get({
              forge: "github",
              owner: OWNER,
              repo: REPO,
              issueNumber: ISSUE,
            });
            expect(record).toBeUndefined();
            const failed = await h.row();
            expect(failed?.state).toBe("queued");
            expect(failed?.error ?? "").toContain("infra-retry:");
            // No push reached the remote (only clone/fetch advertising ran).
            expect(server.requests.filter((r) => r.includes("receive-pack"))).toEqual([]);

            tokens.failRefresh(false);
            for (const row of h.store.rows) row.leasedUntil = Date.now() - 1000;
            await h.tick("worker-1");
            const row = await h.row();
            expect(row?.state).toBe("succeeded");
            expect(h.created).toHaveLength(1);
            expect(h.bareSha(BRANCH)).toBeTruthy();
          } finally {
            server.stop();
          }
        }
      );
    } finally {
      restore();
    }
  }, 30000);
});
