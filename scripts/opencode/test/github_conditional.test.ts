import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GithubAPI } from "../src/github_api.ts";
import { GITHUB_CONDITIONAL_MAX_ENTRIES } from "../src/github_conditional_store.ts";
import { renderGithubMetrics, resetGithubMetricsForTests } from "../src/github_metrics.ts";
import { githubRateLimitResetAtMs, isGithubRateLimitError } from "../src/github_rate_limit.ts";
import { errorMessage } from "../src/util/error.ts";

const originalFetch = globalThis.fetch;
const BASE = "https://api.github.test";

type RecordedRequest = {
  url: string;
  method: string;
  headers: Record<string, string | undefined>;
};

function installFetch(handler: (request: RecordedRequest) => Response | Promise<Response>): {
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const request: RecordedRequest = {
      url: String(url),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    requests.push(request);
    return handler(request);
  }) as unknown as typeof fetch;
  return { requests };
}

function scriptedFetch(responses: Response[]): { requests: RecordedRequest[] } {
  return installFetch(() => {
    const next = responses.shift();
    if (!next) throw new Error("unexpected fetch");
    return next;
  });
}

function jsonResponse(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function repoPayload(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    full_name: `owner/${name}`,
    html_url: `https://github.com/owner/${name}`,
    clone_url: `https://github.com/owner/${name}.git`,
    default_branch: "main",
    owner: { login: "owner" },
    ...extra,
  };
}

function filePayload(text: string) {
  return {
    type: "file",
    encoding: "base64",
    content: Buffer.from(text, "utf8").toString("base64"),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  let caught: unknown;
  let rejected = false;
  try {
    await promise;
  } catch (err) {
    rejected = true;
    caught = err;
  }
  expect(rejected).toBe(true);
  return caught;
}

beforeEach(() => {
  resetGithubMetricsForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetGithubMetricsForTests();
});

describe("conditional GitHub reads", () => {
  test("second getRepo and getRepoFile send If-None-Match and a 304 replays the first value", async () => {
    const { requests } = installFetch((request) => {
      const etag = request.url.includes("/contents/") ? '"file-1"' : '"repo-1"';
      if (request.headers["If-None-Match"] === etag) return new Response(null, { status: 304 });
      return request.url.includes("/contents/")
        ? jsonResponse(filePayload("hello"), { ETag: etag })
        : jsonResponse(repoPayload("repo"), { ETag: etag });
    });
    const api = new GithubAPI({ token: "token-1", apiUrl: BASE });

    const firstRepo = await api.getRepo("owner", "repo");
    const secondRepo = await api.getRepo("owner", "repo");
    const firstFile = await api.getRepoFile("owner", "repo", ".jumi.yml", "main");
    const secondFile = await api.getRepoFile("owner", "repo", ".jumi.yml", "main");

    expect(firstRepo.default_branch).toBe("main");
    expect(secondRepo).toEqual(firstRepo);
    expect(firstFile).toEqual({ found: true, content: "hello" });
    expect(secondFile).toEqual(firstFile);
    expect(requests.map((request) => request.method)).toEqual(["GET", "GET", "GET", "GET"]);
    expect(requests.map((request) => request.url)).toEqual([
      `${BASE}/repos/owner/repo`,
      `${BASE}/repos/owner/repo`,
      `${BASE}/repos/owner/repo/contents/.jumi.yml?ref=main`,
      `${BASE}/repos/owner/repo/contents/.jumi.yml?ref=main`,
    ]);
    expect(requests.map((request) => request.headers["If-None-Match"])).toEqual([
      undefined,
      '"repo-1"',
      undefined,
      '"file-1"',
    ]);
  });

  test("a changed 200 with a new ETag returns the new content and the next read sends the new ETag", async () => {
    const { requests } = scriptedFetch([
      jsonResponse(filePayload("one"), { ETag: '"file-1"' }),
      jsonResponse(filePayload("two"), { ETag: '"file-2"' }),
      new Response(null, { status: 304 }),
    ]);
    const api = new GithubAPI({ token: "token-1", apiUrl: BASE });

    expect(await api.getRepoFile("owner", "repo", ".jumi.yml", "main")).toEqual({ found: true, content: "one" });
    expect(await api.getRepoFile("owner", "repo", ".jumi.yml", "main")).toEqual({ found: true, content: "two" });
    expect(await api.getRepoFile("owner", "repo", ".jumi.yml", "main")).toEqual({ found: true, content: "two" });
    expect(requests.map((request) => request.headers["If-None-Match"])).toEqual([undefined, '"file-1"', '"file-2"']);
  });

  test("a different ref, path, or repository sends no other entry's ETag", async () => {
    const { requests } = installFetch(() => jsonResponse(repoPayload("repo"), { ETag: '"shared-etag"' }));
    const api = new GithubAPI({ token: "token-1", apiUrl: BASE });

    await api.getRepoFile("owner", "repo", ".jumi.yml", "main");
    await api.getRepoFile("owner", "repo", ".jumi.yml", "feature");
    await api.getRepoFile("owner", "repo", "jumi-config.yml", "main");
    await api.getRepoFile("owner", "other", ".jumi.yml", "main");
    await api.getRepo("owner", "repo");
    await api.getRepo("owner", "other");

    expect(requests).toHaveLength(6);
    expect(requests.map((request) => request.headers["If-None-Match"])).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  test("remembered entries stay per GithubAPI instance", async () => {
    const { requests } = installFetch((request) => {
      if (request.headers["If-None-Match"] === '"repo-1"') return new Response(null, { status: 304 });
      return jsonResponse(repoPayload("repo"), { ETag: '"repo-1"' });
    });
    const first = new GithubAPI({ token: "token-1", apiUrl: BASE });
    const second = new GithubAPI({ token: "token-1", apiUrl: BASE });

    await first.getRepo("owner", "repo");
    await second.getRepo("owner", "repo");

    expect(requests.map((request) => request.headers["If-None-Match"])).toEqual([undefined, undefined]);
  });

  test("a rotated installation token starts fresh on the same client", async () => {
    let token = "token-a";
    const auth = { getInstallationToken: async () => token };
    const { requests } = installFetch((request) => {
      const isOld = request.headers.Authorization === "Bearer token-a";
      const etag = isOld ? '"a-1"' : '"b-1"';
      if (request.headers["If-None-Match"] === etag) return new Response(null, { status: 304 });
      return jsonResponse(repoPayload("repo", { default_branch: isOld ? "main" : "trunk" }), { ETag: etag });
    });
    const api = new GithubAPI({ auth, apiUrl: BASE });

    expect((await api.getRepo("owner", "repo")).default_branch).toBe("main");
    token = "token-b";
    expect((await api.getRepo("owner", "repo")).default_branch).toBe("trunk");
    token = "token-a";
    expect((await api.getRepo("owner", "repo")).default_branch).toBe("main");

    expect(requests.map((request) => request.headers.Authorization)).toEqual([
      "Bearer token-a",
      "Bearer token-b",
      "Bearer token-a",
    ]);
    expect(requests.map((request) => request.headers["If-None-Match"])).toEqual([undefined, undefined, '"a-1"']);
    const metrics = renderGithubMetrics();
    expect(metrics).not.toContain("token-a");
    expect(metrics).not.toContain("token-b");
  });

  test("after a remembered 200, 403 rate limit, 404 and 500 behave as without a remembered entry", async () => {
    const cases: Array<{ status: number; body: string; headers: Record<string, string> }> = [
      {
        status: 403,
        body: "API rate limit exceeded",
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": "1893456000",
          "x-ratelimit-resource": "core",
        },
      },
      { status: 404, body: "Not Found", headers: {} },
      { status: 500, body: "boom", headers: {} },
    ];
    for (const item of cases) {
      const errorResponse = () => new Response(item.body, { status: item.status, headers: item.headers });
      const { requests } = scriptedFetch([jsonResponse(repoPayload("repo"), { ETag: '"repo-1"' }), errorResponse()]);
      const rememberedApi = new GithubAPI({ token: "token-1", apiUrl: BASE });
      await rememberedApi.getRepo("owner", "repo");
      const rememberedError = await captureError(rememberedApi.getRepo("owner", "repo"));
      expect(requests[1]?.headers["If-None-Match"]).toBe('"repo-1"');

      scriptedFetch([errorResponse()]);
      const freshApi = new GithubAPI({ token: "token-1", apiUrl: BASE });
      const freshError = await captureError(freshApi.getRepo("owner", "repo"));

      expect(errorMessage(rememberedError)).toBe(errorMessage(freshError));
      expect(errorMessage(rememberedError)).toContain(`→ ${item.status}:`);
      expect(isGithubRateLimitError(rememberedError)).toBe(isGithubRateLimitError(freshError));
      expect(isGithubRateLimitError(rememberedError)).toBe(item.status === 403);
      expect(githubRateLimitResetAtMs(rememberedError)).toBe(githubRateLimitResetAtMs(freshError));
      if (item.status === 403) expect(githubRateLimitResetAtMs(rememberedError)).toBe(1893456000000);
    }
  });

  test("getRepoFile 404 after a remembered 200 stays {found:false}", async () => {
    const { requests } = scriptedFetch([
      jsonResponse(filePayload("hello"), { ETag: '"file-1"' }),
      new Response("Not Found", { status: 404 }),
    ]);
    const api = new GithubAPI({ token: "token-1", apiUrl: BASE });

    expect(await api.getRepoFile("owner", "repo", ".jumi.yml", "main")).toEqual({ found: true, content: "hello" });
    expect(await api.getRepoFile("owner", "repo", ".jumi.yml", "main")).toEqual({ found: false });
    expect(requests[1]?.headers["If-None-Match"]).toBe('"file-1"');
  });

  test("a 200 without an ETag is not remembered and removes an existing entry", async () => {
    const { requests } = scriptedFetch([
      jsonResponse(repoPayload("first")),
      jsonResponse(repoPayload("second"), { ETag: '"repo-2"' }),
      jsonResponse(repoPayload("third")),
      jsonResponse(repoPayload("fourth"), { ETag: '"repo-4"' }),
    ]);
    const api = new GithubAPI({ token: "token-1", apiUrl: BASE });

    expect((await api.getRepo("owner", "repo")).name).toBe("first");
    expect((await api.getRepo("owner", "repo")).name).toBe("second");
    expect((await api.getRepo("owner", "repo")).name).toBe("third");
    expect((await api.getRepo("owner", "repo")).name).toBe("fourth");
    expect(requests.map((request) => request.headers["If-None-Match"])).toEqual([
      undefined,
      undefined,
      '"repo-2"',
      undefined,
    ]);
  });

  test("a 304 to a request that sent no If-None-Match stays an error", async () => {
    scriptedFetch([new Response(null, { status: 304 })]);
    const repoApi = new GithubAPI({ token: "token-1", apiUrl: BASE });
    await expect(repoApi.getRepo("owner", "repo")).rejects.toThrow(/→ 304/);

    scriptedFetch([new Response(null, { status: 304 })]);
    const fileApi = new GithubAPI({ token: "token-1", apiUrl: BASE });
    await expect(fileApi.getRepoFile("owner", "repo", ".jumi.yml", "main")).rejects.toThrow(/→ 304/);
  });

  test("a 304 after its entry was replaced in flight replays the body for the ETag that was sent", async () => {
    const staleResponse = deferred<Response>();
    let targetCalls = 0;
    let firstRequestSeen!: () => void;
    const firstRequest = new Promise<void>((resolve) => {
      firstRequestSeen = resolve;
    });
    const { requests } = installFetch((request) => {
      targetCalls += 1;
      if (targetCalls === 1) return jsonResponse(repoPayload("v1", { default_branch: "v1" }), { ETag: '"v1"' });
      if (targetCalls === 2) {
        firstRequestSeen();
        return staleResponse.promise;
      }
      if (targetCalls === 3) return jsonResponse(repoPayload("v2", { default_branch: "v2" }), { ETag: '"v2"' });
      if (request.headers["If-None-Match"] === '"v2"') return new Response(null, { status: 304 });
      return jsonResponse(repoPayload("unexpected"), { ETag: '"unexpected"' });
    });
    const api = new GithubAPI({ token: "token-1", apiUrl: BASE });

    expect((await api.getRepo("owner", "repo")).default_branch).toBe("v1");
    const staleRead = api.getRepo("owner", "repo");
    await firstRequest;
    expect((await api.getRepo("owner", "repo")).default_branch).toBe("v2");
    staleResponse.resolve(new Response(null, { status: 304 }));
    expect((await staleRead).default_branch).toBe("v1");
    expect((await api.getRepo("owner", "repo")).default_branch).toBe("v2");
    expect(requests.map((request) => request.headers["If-None-Match"])).toEqual([undefined, '"v1"', '"v1"', '"v2"']);
  });

  test("a 304 after its entry was evicted in flight replays the body for the ETag that was sent", async () => {
    const staleResponse = deferred<Response>();
    let deferNextTarget = false;
    let targetRequested!: () => void;
    const targetFlight = new Promise<void>((resolve) => {
      targetRequested = resolve;
    });
    const { requests } = installFetch((request) => {
      if (request.url === `${BASE}/repos/owner/target`) {
        if (deferNextTarget) {
          deferNextTarget = false;
          targetRequested();
          return staleResponse.promise;
        }
        if (request.headers["If-None-Match"] === '"target-1"') return new Response(null, { status: 304 });
        return jsonResponse(repoPayload("target", { default_branch: "target-branch" }), { ETag: '"target-1"' });
      }
      const name = request.url.slice(`${BASE}/repos/owner/`.length);
      return jsonResponse(repoPayload(name), { ETag: `"${name}-1"` });
    });
    const api = new GithubAPI({ token: "token-1", apiUrl: BASE });

    await api.getRepo("owner", "target");
    for (let i = 0; i < GITHUB_CONDITIONAL_MAX_ENTRIES - 1; i += 1) {
      await api.getRepo("owner", `filler-${i}`);
    }
    deferNextTarget = true;
    const staleRead = api.getRepo("owner", "target");
    await targetFlight;
    // The lookup refreshed the target; enough new entries evict it mid-flight.
    for (let i = 0; i < GITHUB_CONDITIONAL_MAX_ENTRIES; i += 1) {
      await api.getRepo("owner", `evictor-${i}`);
    }
    staleResponse.resolve(new Response(null, { status: 304 }));
    const stale = await staleRead;
    expect(stale.name).toBe("target");
    expect(stale.default_branch).toBe("target-branch");

    await api.getRepo("owner", "target");
    const targetRequests = requests.filter((request) => request.url === `${BASE}/repos/owner/target`);
    expect(targetRequests.map((request) => request.headers["If-None-Match"])).toEqual([
      undefined,
      '"target-1"',
      undefined,
    ]);
  });

  test("the 201st distinct entry evicts the least recently used one", async () => {
    const { requests } = installFetch((request) => {
      const name = request.url.slice(`${BASE}/repos/owner/`.length);
      const etag = `"${name}-1"`;
      if (request.headers["If-None-Match"] === etag) return new Response(null, { status: 304 });
      return jsonResponse(repoPayload(name), { ETag: etag });
    });
    const api = new GithubAPI({ token: "token-1", apiUrl: BASE });

    for (let i = 1; i <= GITHUB_CONDITIONAL_MAX_ENTRIES; i += 1) {
      await api.getRepo("owner", `repo-${i}`);
    }
    expect((await api.getRepo("owner", "repo-1")).name).toBe("repo-1");
    await api.getRepo("owner", "repo-201");
    expect((await api.getRepo("owner", "repo-1")).name).toBe("repo-1");
    expect((await api.getRepo("owner", "repo-2")).name).toBe("repo-2");

    const headerFor = (name: string) =>
      requests
        .filter((request) => request.url === `${BASE}/repos/owner/${name}`)
        .map((request) => request.headers["If-None-Match"]);
    expect(headerFor("repo-1")).toEqual([undefined, '"repo-1-1"', '"repo-1-1"']);
    expect(headerFor("repo-2")).toEqual([undefined, undefined]);
    expect(headerFor("repo-201")).toEqual([undefined]);
  });

  test("mutating a returned value does not change the next read", async () => {
    scriptedFetch([
      jsonResponse(repoPayload("repo", { private: true }), { ETag: '"repo-1"' }),
      new Response(null, { status: 304 }),
      jsonResponse(filePayload("original"), { ETag: '"file-1"' }),
      new Response(null, { status: 304 }),
    ]);
    const api = new GithubAPI({ token: "token-1", apiUrl: BASE });

    const repo = await api.getRepo("owner", "repo");
    repo.default_branch = "mutated";
    repo.full_name = "mutated/repo";
    repo.owner.login = "mutated";
    const secondRepo = await api.getRepo("owner", "repo");
    expect(secondRepo.default_branch).toBe("main");
    expect(secondRepo.full_name).toBe("owner/repo");
    expect(secondRepo.owner.login).toBe("owner");

    const file = await api.getRepoFile("owner", "repo", ".jumi.yml", "main");
    file.found = false;
    file.content = "mutated";
    expect(await api.getRepoFile("owner", "repo", ".jumi.yml", "main")).toEqual({
      found: true,
      content: "original",
    });
  });

  test("a 304 counts once as 3xx and updates rate-limit gauges only from the headers it carries", async () => {
    scriptedFetch([
      jsonResponse(repoPayload("repo"), {
        ETag: '"repo-1"',
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "4999",
        "x-ratelimit-used": "1",
        "x-ratelimit-reset": "1766000000",
        "x-ratelimit-resource": "core",
      }),
      new Response(null, { status: 304 }),
      new Response(null, {
        status: 304,
        headers: { "x-ratelimit-remaining": "4998", "x-ratelimit-resource": "core" },
      }),
    ]);
    const api = new GithubAPI({ token: "ghs_secret_token", component: "router", apiUrl: BASE });

    await api.getRepo("owner", "repo");
    let text = renderGithubMetrics();
    expect(text).toContain(
      'jumi_github_requests_total{component="router",route="/repos/{owner}/{repo}",method="GET",status="2xx"} 1'
    );
    expect(text).toContain('jumi_github_ratelimit_remaining{installation="owner",resource="core"} 4999');
    expect(text).toContain('jumi_github_ratelimit_used{installation="owner",resource="core"} 1');
    expect(text).toContain('jumi_github_ratelimit_limit{installation="owner",resource="core"} 5000');
    expect(text).toContain('jumi_github_ratelimit_reset_seconds{installation="owner",resource="core"} 1766000000');

    await api.getRepo("owner", "repo");
    text = renderGithubMetrics();
    expect(text).toContain(
      'jumi_github_requests_total{component="router",route="/repos/{owner}/{repo}",method="GET",status="3xx"} 1'
    );
    expect(text).toContain('jumi_github_ratelimit_remaining{installation="owner",resource="core"} 4999');
    expect(text).toContain('jumi_github_ratelimit_used{installation="owner",resource="core"} 1');

    await api.getRepo("owner", "repo");
    text = renderGithubMetrics();
    expect(text).toContain(
      'jumi_github_requests_total{component="router",route="/repos/{owner}/{repo}",method="GET",status="3xx"} 2'
    );
    expect(text).toContain('jumi_github_ratelimit_remaining{installation="owner",resource="core"} 4998');
    expect(text).toContain('jumi_github_ratelimit_used{installation="owner",resource="core"} 1');
    expect(text).toContain('jumi_github_ratelimit_limit{installation="owner",resource="core"} 5000');
    expect(text).toContain('jumi_github_ratelimit_reset_seconds{installation="owner",resource="core"} 1766000000');
    expect(text).not.toContain("ghs_secret_token");
  });

  test("other GETs and all writes send no If-None-Match", async () => {
    const { requests } = installFetch((request) => {
      if (request.url === `${BASE}/repos/owner/repo` && request.method === "GET") {
        return jsonResponse(repoPayload("repo"), { ETag: '"repo-1"' });
      }
      if (request.method === "GET") return jsonResponse([], { ETag: '"comments-1"' });
      return jsonResponse(
        {
          id: 1,
          body: "ok",
          user: { login: "jumi" },
          state: "pending",
          context: "jumi/opencode-review",
        },
        { ETag: '"write-1"' }
      );
    });
    const api = new GithubAPI({ token: "token-1", apiUrl: BASE });

    await api.getRepo("owner", "repo");
    await api.listIssueComments("owner", "repo", 7);
    await api.listIssueComments("owner", "repo", 7);
    await api.createIssueComment("owner", "repo", 7, "new body");
    await api.createIssueComment("owner", "repo", 7, "new body");
    await api.updateIssueComment("owner", "repo", 9, "updated body");
    await api.createCommitStatus("owner", "repo", "abc", {
      state: "pending",
      context: "jumi/opencode-review",
      description: "running",
    });
    await api.addIssueLabel("owner", "repo", 7, "x");

    expect(requests.map((request) => request.method)).toEqual([
      "GET",
      "GET",
      "GET",
      "POST",
      "POST",
      "PATCH",
      "POST",
      "POST",
    ]);
    expect(requests.map((request) => request.headers["If-None-Match"])).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});
