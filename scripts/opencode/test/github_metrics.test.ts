import { afterEach, describe, expect, test } from "bun:test";
import { createControlFetchHandler } from "../src/control.ts";
import { renderEphemeralMetrics } from "../src/control_metrics.ts";
import { GithubAPI } from "../src/github_api.ts";
import {
  formatGithubRequestsLog,
  githubRouteTemplate,
  parseGithubRateLimitHeaders,
  recordGithubResponse,
  renderGithubMetrics,
  resetGithubMetricsForTests,
} from "../src/github_metrics.ts";

afterEach(() => {
  resetGithubMetricsForTests();
});

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("github route templates", () => {
  test("collapse owners, repos, ids, shas, branches, paths and queries", () => {
    const cases: Array<[string, string]> = [
      ["/repos/jumi-ai/jumi/pulls/1390", "/repos/{owner}/{repo}/pulls/{number}"],
      [
        "https://api.github.com/repos/jumi-ai/jumi/pulls/1390/files?per_page=50&page=2",
        "/repos/{owner}/{repo}/pulls/{number}/files",
      ],
      ["https://api.github.com/repos/jumi-ai/jumi/installation", "/repos/{owner}/{repo}/installation"],
      [
        "https://api.github.com/app/installations/456/access_tokens",
        "/app/installations/{installation_id}/access_tokens",
      ],
      ["https://api.github.com/app", "/app"],
      ["/repos/jumi-ai/jumi/issues/42/comments?per_page=50&page=1", "/repos/{owner}/{repo}/issues/{number}/comments"],
      [
        "/repos/jumi-ai/jumi/pulls/1390/reviews/77/events",
        "/repos/{owner}/{repo}/pulls/{number}/reviews/{review_id}/events",
      ],
      ["/repos/jumi-ai/jumi/pulls/comments/77", "/repos/{owner}/{repo}/pulls/comments/{comment_id}"],
      ["/repos/jumi-ai/jumi/statuses/abc123def456", "/repos/{owner}/{repo}/statuses/{sha}"],
      [
        "/repos/jumi-ai/jumi/commits/abc123def456/check-runs?filter=latest",
        "/repos/{owner}/{repo}/commits/{sha}/check-runs",
      ],
      ["/repos/jumi-ai/jumi/actions/runs/987/jobs?per_page=100", "/repos/{owner}/{repo}/actions/runs/{run_id}/jobs"],
      ["/repos/jumi-ai/jumi/actions/jobs/55/logs", "/repos/{owner}/{repo}/actions/jobs/{job_id}/logs"],
      ["/repos/jumi-ai/jumi/git/refs/heads/feature/secret-branch", "/repos/{owner}/{repo}/git/refs/{ref}"],
      ["/repos/jumi-ai/jumi/contents/src/secret-file.ts?ref=feature", "/repos/{owner}/{repo}/contents/{path}"],
      [
        "/repos/jumi-ai/jumi/branches/feature%2Fsecret/protection/required_status_checks",
        "/repos/{owner}/{repo}/branches/{branch}/protection/required_status_checks",
      ],
      ["/graphql", "/graphql"],
      ["/repos/jumi-ai/jumi/unknown-route/123", "/repos/{owner}/{repo}/unknown"],
      ["/some/other/url?token=secret", "/unknown"],
    ];
    for (const [input, expected] of cases) {
      const template = githubRouteTemplate(input);
      expect(template).toBe(expected);
      expect(template).not.toContain("jumi-ai");
      expect(template).not.toContain("1390");
      expect(template).not.toContain("secret");
      expect(template).not.toContain("ghs_");
    }
  });
});

describe("github rate-limit header parsing", () => {
  test("parses all headers and resource case-insensitively", () => {
    expect(
      parseGithubRateLimitHeaders(
        new Headers({
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "4999",
          "x-ratelimit-used": "1",
          "x-ratelimit-reset": "1766000000",
          "x-ratelimit-resource": "Core",
        })
      )
    ).toEqual({ resource: "core", remaining: 4999, used: 1, limit: 5000, resetSeconds: 1766000000 });
  });

  test("missing and invalid headers stay absent instead of throwing", () => {
    expect(parseGithubRateLimitHeaders(new Headers())).toEqual({});
    expect(parseGithubRateLimitHeaders(undefined)).toEqual({});
    expect(
      parseGithubRateLimitHeaders(
        new Headers({
          "x-ratelimit-remaining": "not-a-number",
          "x-ratelimit-used": "",
          "x-ratelimit-limit": "-1",
          "x-ratelimit-reset": "1.5",
        })
      )
    ).toEqual({});
    expect(parseGithubRateLimitHeaders(new Headers({ "x-ratelimit-remaining": "0" }))).toEqual({ remaining: 0 });
  });

  test("a response without rate-limit headers counts but records no gauge", () => {
    recordGithubResponse({
      component: "router",
      route: githubRouteTemplate("/repos/jumi-ai/jumi/pulls/1390"),
      method: "GET",
      status: 200,
      headers: new Headers(),
      installation: "jumi-ai",
    });
    const text = renderGithubMetrics();
    expect(text).toContain(
      'jumi_github_requests_total{component="router",route="/repos/{owner}/{repo}/pulls/{number}",method="GET",status="2xx"} 1'
    );
    expect(text).not.toContain("jumi_github_ratelimit_remaining{");
    expect(text).not.toContain("jumi_github_ratelimit_reset_seconds{");
  });

  test("ownerless header-bearing responses count but record no rate-limit gauge", () => {
    const headers = new Headers({
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "4999",
      "x-ratelimit-used": "1",
      "x-ratelimit-reset": "1766000000",
      "x-ratelimit-resource": "core",
    });
    recordGithubResponse({
      component: "router",
      route: githubRouteTemplate("/apps/jumi-ai"),
      method: "GET",
      status: 200,
      headers,
      installation: "jumi-ai",
    });
    recordGithubResponse({
      component: "router",
      route: githubRouteTemplate("/apps/jumi-ai"),
      method: "GET",
      status: 200,
      headers,
      installation: "unknown",
    });
    recordGithubResponse({
      component: "router",
      route: githubRouteTemplate("/graphql"),
      method: "POST",
      status: 200,
      headers: new Headers({
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-used": "5000",
        "x-ratelimit-reset": "1766003600",
        "x-ratelimit-resource": "graphql",
      }),
    });
    const text = renderGithubMetrics();
    expect(text).toContain(
      'jumi_github_requests_total{component="router",route="/apps/{slug}",method="GET",status="2xx"} 2'
    );
    expect(text).toContain(
      'jumi_github_requests_total{component="router",route="/graphql",method="POST",status="2xx"} 1'
    );
    expect(text).toContain('jumi_github_ratelimit_remaining{installation="jumi-ai",resource="core"} 4999');
    expect(text).not.toContain('installation="unknown"');
    expect(text).not.toContain('resource="graphql"');
    const line = formatGithubRequestsLog();
    expect(line).toContain("installation=jumi-ai");
    expect(line).toContain("remaining=4999");
    expect(line).not.toContain("unknown");
  });
});

describe("github request counter", () => {
  test("increments once per response including 403/429 and keeps the latest rate-limit reading", async () => {
    const originalFetch = globalThis.fetch;
    const responses = [
      jsonResponse(
        200,
        {
          id: 1,
          number: 7,
          title: "Issue",
          state: "open",
          html_url: "https://github.com/jumi-ai/jumi/issues/7",
          updated_at: "2026-01-01T00:00:00Z",
        },
        {
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "4999",
          "x-ratelimit-used": "1",
          "x-ratelimit-reset": "1766000000",
          "x-ratelimit-resource": "core",
        }
      ),
      jsonResponse(
        403,
        { message: "API rate limit exceeded" },
        {
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-used": "5000",
          "x-ratelimit-reset": "1766003600",
          "x-ratelimit-resource": "core",
        }
      ),
      jsonResponse(429, { message: "secondary rate limit" }),
    ];
    globalThis.fetch = (async () => {
      const next = responses.shift();
      if (!next) throw new Error("unexpected fetch");
      return next;
    }) as unknown as typeof fetch;
    try {
      const api = new GithubAPI({
        token: "ghs_secret_token",
        component: "worker",
        apiUrl: "https://api.github.com",
      });
      await api.getIssue("jumi-ai", "jumi", 7);
      await expect(api.getIssue("jumi-ai", "jumi", 7)).rejects.toThrow();
      await expect(api.getIssue("jumi-ai", "jumi", 7)).rejects.toThrow();
    } finally {
      globalThis.fetch = originalFetch;
    }

    const text = renderGithubMetrics();
    expect(text).toContain(
      'jumi_github_requests_total{component="worker",route="/repos/{owner}/{repo}/issues/{number}",method="GET",status="2xx"} 1'
    );
    expect(text).toContain(
      'jumi_github_requests_total{component="worker",route="/repos/{owner}/{repo}/issues/{number}",method="GET",status="4xx"} 2'
    );
    expect(text).toContain('jumi_github_ratelimit_remaining{installation="jumi-ai",resource="core"} 0');
    expect(text).toContain('jumi_github_ratelimit_used{installation="jumi-ai",resource="core"} 5000');
    expect(text).toContain('jumi_github_ratelimit_limit{installation="jumi-ai",resource="core"} 5000');
    expect(text).toContain('jumi_github_ratelimit_reset_seconds{installation="jumi-ai",resource="core"} 1766003600');
    expect(text).not.toContain("ghs_secret_token");
    expect(text).not.toContain("/repos/jumi-ai/jumi");
  });

  test("counts the job-logs REST redirect once and not the signed storage download", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; authorized: boolean }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      const authorized = Boolean((init?.headers as Record<string, string> | undefined)?.Authorization);
      requests.push({ url: href, authorized });
      if (href.includes("/actions/jobs/9/logs")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://pipelines.actions.githubusercontent.com/signed?exp=1" },
        });
      }
      if (new URL(href).hostname === "pipelines.actions.githubusercontent.com") {
        return new Response("##[error]boom\n", { status: 200 });
      }
      throw new Error(`unexpected fetch: ${href}`);
    }) as unknown as typeof fetch;
    try {
      const api = new GithubAPI({
        token: "ghs_secret_token",
        component: "job",
        apiUrl: "https://api.github.com",
      });
      await expect(api.getActionJobLogs("jumi-ai", "jumi", 9)).resolves.toBe("##[error]boom\n");
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(requests).toHaveLength(2);
    expect(requests[1]?.authorized).toBe(false);
    const text = renderGithubMetrics();
    expect(text).toContain(
      'jumi_github_requests_total{component="job",route="/repos/{owner}/{repo}/actions/jobs/{job_id}/logs",method="GET",status="3xx"} 1'
    );
    expect(text).not.toContain(
      'jumi_github_requests_total{component="job",route="/repos/{owner}/{repo}/actions/jobs/{job_id}/logs",method="GET",status="2xx"}'
    );
    expect(text).not.toContain("pipelines.actions.githubusercontent.com");
  });

  test("ownerless GET /apps/{slug} counts the route and records no unknown installation gauge", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      jsonResponse(
        200,
        { permissions: { contents: "read" } },
        {
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "4998",
          "x-ratelimit-used": "2",
          "x-ratelimit-reset": "1766000000",
          "x-ratelimit-resource": "core",
        }
      )) as unknown as typeof fetch;
    try {
      const api = new GithubAPI({
        token: "ghs_secret_token",
        component: "router",
        apiUrl: "https://api.github.com",
      });
      expect(await api.getAppPermissions("jumi-ai")).toEqual({ contents: "read" });
    } finally {
      globalThis.fetch = originalFetch;
    }
    const text = renderGithubMetrics();
    expect(text).toContain(
      'jumi_github_requests_total{component="router",route="/apps/{slug}",method="GET",status="2xx"} 1'
    );
    expect(text).not.toContain("jumi_github_ratelimit_remaining{");
    expect(text).not.toContain('installation="unknown"');
    expect(formatGithubRequestsLog()).not.toContain("unknown");
  });
});

describe("github metrics exposure", () => {
  test("one-shot summary line carries per-route counts and the last remaining value", () => {
    recordGithubResponse({
      component: "job",
      route: githubRouteTemplate("/repos/jumi-ai/jumi/pulls/1390"),
      method: "GET",
      status: 200,
      headers: new Headers({
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "4999",
        "x-ratelimit-used": "1",
        "x-ratelimit-reset": "1766000000",
        "x-ratelimit-resource": "core",
      }),
      installation: "jumi-ai",
    });
    recordGithubResponse({
      component: "job",
      route: githubRouteTemplate("/repos/jumi-ai/jumi/pulls/1390"),
      method: "GET",
      status: 403,
      headers: new Headers({
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-used": "5000",
        "x-ratelimit-reset": "1766003600",
        "x-ratelimit-resource": "core",
      }),
      installation: "jumi-ai",
    });
    const line = formatGithubRequestsLog();
    expect(line.split("\n")).toHaveLength(1);
    expect(line).toContain("event=github-requests");
    expect(line).toContain('"route":"/repos/{owner}/{repo}/pulls/{number}"');
    expect(line).toContain('"method":"GET"');
    expect(line).toContain('"count":2');
    expect(line).toContain("installation=jumi-ai");
    expect(line).toContain("resource=core");
    expect(line).toContain("remaining=0");
    expect(line).toContain("reset_seconds=1766003600");
    expect(line).not.toContain("1390");
    expect(line).not.toContain("/repos/jumi-ai/jumi");
  });

  test("standing worker and control /metrics include the GitHub metric families", async () => {
    recordGithubResponse({
      component: "worker",
      route: "/graphql",
      method: "POST",
      status: 200,
      installation: "jumi-ai",
    });
    expect(renderEphemeralMetrics()).toContain(
      'jumi_github_requests_total{component="worker",route="/graphql",method="POST",status="2xx"} 1'
    );
    const handler = createControlFetchHandler({});
    const response = await handler(new Request("https://control.test/metrics"));
    const body = await response.text();
    expect(body).toContain("jumi_github_requests_total");
    expect(body).toContain("jumi_github_ratelimit_remaining");
    expect(body).toContain("jumi_github_ratelimit_reset_seconds");
  });
});
