import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  checkRunState,
  GithubAPI,
  toCheckFromCheckRun,
  toGiteaReviewState,
  toGithubReviewEvent,
  toInlineComment,
  toLinkedIssue,
  toPullFile,
  toPullReview,
} from "../src/github_api.ts";
import { GITHUB_API_URL, GithubAppAuth } from "../src/github_auth.ts";
import { makeUser } from "./fixtures.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function api() {
  return new GithubAPI({ token: "token-1" });
}

describe("GithubAPI", () => {
  test("sends bearer auth headers, encodes repo paths, and paginates with per_page", async () => {
    const urls: string[] = [];
    const methods: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      urls.push(String(url));
      methods.push(init?.method ?? "GET");
      expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBe("Bearer token-1");
      expect((init?.headers as Record<string, string> | undefined)?.Accept).toBe("application/vnd.github+json");
      if (String(url).includes("page=1"))
        return Response.json(Array.from({ length: 50 }, () => ({ filename: "a.ts", status: "modified" })));
      if (String(url).includes("page=2")) return Response.json([]);
      return Response.json({ id: 1 });
    }) as unknown as typeof fetch;

    await api().getPRFiles("owner name", "repo/name", 7);

    expect(methods).toEqual(["GET", "GET"]);
    expect(urls[0]).toContain("/repos/owner%20name/repo%2Fname/pulls/7/files?per_page=50&page=1");
    expect(urls[1]).toContain("&page=2");
    expect(urls[0].startsWith(`${GITHUB_API_URL}/`)).toBe(true);
  });

  test("listPulls pages past 2,000 PRs at per_page=100 until a short page", async () => {
    const pullRow = (number: number) => ({
      number,
      title: `pr ${number}`,
      body: "",
      state: "closed",
      html_url: `https://github.com/owner/repo/pull/${number}`,
      user: { login: "jumi" },
      head: { ref: `jumi/issue-${number}-x`, sha: "abc123", repo: { full_name: "owner/repo" } },
      base: { ref: "main", sha: "def456" },
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
    // The old shared cap (40 pages x 50) threw incomplete at 2,000 rows.
    for (const total of [2005, 200]) {
      const urls: string[] = [];
      globalThis.fetch = (async (url: RequestInfo | URL) => {
        urls.push(String(url));
        const params = new URL(String(url)).searchParams;
        const perPage = Number(params.get("per_page") ?? "0");
        const page = Number(params.get("page") ?? "0");
        expect(perPage).toBe(100);
        const start = (page - 1) * perPage;
        const rows = Array.from({ length: Math.max(0, Math.min(perPage, total - start)) }, (_, i) =>
          pullRow(start + i + 1)
        );
        return Response.json(rows);
      }) as unknown as typeof fetch;

      const pulls = await api().listPulls("owner", "repo", { state: "all" });

      expect(pulls).toHaveLength(total);
      expect(pulls[0]?.number).toBe(1);
      expect(pulls[pulls.length - 1]?.number).toBe(total);
      expect(urls[0]).toContain("/repos/owner/repo/pulls?state=all&per_page=100&page=1");
      // An exactly-full final page (200 rows) still needs the short empty
      // page 3 to prove the history ended; 2,005 rows end on short page 21.
      const lastPage = total === 2005 ? 21 : 3;
      expect(urls).toHaveLength(lastPage);
      expect(urls[urls.length - 1]).toContain(`&page=${lastPage}`);
    }
  });

  test("listPulls propagates a rate-limit read instead of treating it as an empty history", async () => {
    let pages = 0;
    globalThis.fetch = (async () => {
      pages += 1;
      return new Response("API rate limit exceeded", {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" },
      });
    }) as unknown as typeof fetch;

    await expect(api().listPulls("owner", "repo")).rejects.toThrow(/→ 403/);
    expect(pages).toBe(1);
  });

  test("creates and updates issue comments and commit statuses", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string | undefined });
      return Response.json({
        id: 9,
        body: "ok",
        user: { login: "jumi" },
        state: "pending",
        context: "jumi/opencode-review",
      });
    }) as unknown as typeof fetch;

    await api().createIssueComment("owner", "repo", 7, "new body");
    await api().updateIssueComment("owner", "repo", 9, "updated body");
    await api().createCommitStatus("owner", "repo", "sha/1", {
      state: "pending",
      context: "jumi/opencode-review",
      description: "running",
    });

    expect(requests[0]).toEqual({
      url: `${GITHUB_API_URL}/repos/owner/repo/issues/7/comments`,
      method: "POST",
      body: JSON.stringify({ body: "new body" }),
    });
    expect(requests[1]).toEqual({
      url: `${GITHUB_API_URL}/repos/owner/repo/issues/comments/9`,
      method: "PATCH",
      body: JSON.stringify({ body: "updated body" }),
    });
    expect(requests[2]).toEqual({
      url: `${GITHUB_API_URL}/repos/owner/repo/statuses/sha%2F1`,
      method: "POST",
      body: JSON.stringify({ state: "pending", context: "jumi/opencode-review", description: "running" }),
    });

    await api().createCommitStatus("owner", "repo", "sha/1", {
      state: "warning",
      context: "jumi/opencode-review",
      description: "skipped",
    });
    expect(JSON.parse(requests[3]?.body ?? "{}")).toEqual({
      state: "failure",
      context: "jumi/opencode-review",
      description: "skipped",
    });
  });

  test("truncates GitHub status descriptions to 140 characters before the POST", async () => {
    const bodies: string[] = [];
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return Response.json({ state: "failure", context: "jumi/opencode-review" });
    }) as unknown as typeof fetch;

    const exact = "y".repeat(140);
    await api().createCommitStatus("owner", "repo", "sha", {
      state: "failure",
      context: "jumi/opencode-review",
      description: exact,
    });
    expect(JSON.parse(bodies[0] ?? "{}").description).toBe(exact);

    await api().createCommitStatus("owner", "repo", "sha", {
      state: "failure",
      context: "jumi/opencode-review",
      description: "x".repeat(255),
    });
    const ascii = JSON.parse(bodies[1] ?? "{}").description as string;
    expect(Array.from(ascii).length).toBe(140);
    expect(ascii.endsWith("…")).toBe(true);
    expect(ascii).not.toBe("x".repeat(255));

    await api().createCommitStatus("owner", "repo", "sha", {
      state: "failure",
      context: "jumi/opencode-review",
      description: "€".repeat(141),
    });
    const euros = JSON.parse(bodies[2] ?? "{}").description as string;
    expect(Array.from(euros).length).toBe(140);
    expect(euros.endsWith("…")).toBe(true);
    expect(euros.startsWith("€".repeat(100))).toBe(true);
    expect(new TextEncoder().encode(euros).byteLength).toBeGreaterThan(255);

    const stderr = `tool trace ${"z".repeat(400)}`;
    await api().createCommitStatus("owner", "repo", "sha", {
      state: "failure",
      context: "jumi/opencode-review",
      description: `Jumi review failed: opencode exited with code 143:\n${stderr}`,
    });
    const failure = JSON.parse(bodies[3] ?? "{}").description as string;
    expect(failure).not.toContain(stderr);
    expect(failure).not.toContain("tool trace");
    expect(failure).toContain("opencode exited with code 143");
    expect(Array.from(failure).length).toBeLessThanOrEqual(140);
  });

  test("toGithubReviewEvent maps Gitea APPROVED to GitHub APPROVE", () => {
    expect(toGithubReviewEvent("APPROVED")).toBe("APPROVE");
    expect(toGithubReviewEvent("REQUEST_CHANGES")).toBe("REQUEST_CHANGES");
    expect(toGithubReviewEvent("COMMENT")).toBe("COMMENT");
  });

  test("toGiteaReviewState maps GitHub review states onto the Gitea port bag", () => {
    expect(toGiteaReviewState("CHANGES_REQUESTED")).toBe("REQUEST_CHANGES");
    expect(toGiteaReviewState("COMMENTED")).toBe("COMMENT");
    expect(toGiteaReviewState("APPROVED")).toBe("APPROVED");
    expect(toGiteaReviewState("DISMISSED")).toBe("DISMISSED");
  });

  test("toPullReview maps DISMISSED state to dismissed boolean", () => {
    expect(
      toPullReview({
        id: 9,
        state: "DISMISSED",
        user: makeUser({ login: "jumi" }),
      })
    ).toMatchObject({ state: "DISMISSED", dismissed: true });
    expect(toPullReview({ id: 10, state: "CHANGES_REQUESTED", user: makeUser({ login: "jumi" }) })).toMatchObject({
      state: "REQUEST_CHANGES",
      dismissed: false,
    });
    expect(toPullReview({ id: 11, state: "COMMENTED", user: makeUser({ login: "jumi" }) }).state).toBe("COMMENT");
  });

  test("toInlineComment prefers line then original_line then position", () => {
    const base = {
      id: 1,
      body: "a",
      user: makeUser({ login: "jumi" }),
      created_at: "",
      updated_at: "",
      path: "src/foo.ts",
    };
    expect(toInlineComment({ ...base, line: 9, original_line: 8, position: 7 }).new_position).toBe(9);
    expect(toInlineComment({ ...base, original_line: 8, position: 7 }).new_position).toBe(8);
    expect(toInlineComment({ ...base, position: 7 }).new_position).toBe(7);
    expect(toInlineComment(base).resolved).toBe(false);
    expect(toInlineComment(base, true).resolved).toBe(true);
    expect(toInlineComment(base, true).resolver).toBeUndefined();
    expect(toInlineComment(base, true, "alice").resolver).toEqual({ login: "alice" });
  });

  test("toPullFile maps GitHub removed to deleted", () => {
    expect(toPullFile({ filename: "gone.ts", status: "removed", additions: 0, deletions: 3, changes: 3 }).status).toBe(
      "deleted"
    );
  });

  test("getPRFiles preserves a nonblank previous_filename verbatim and drops blank or non-string sources", async () => {
    globalThis.fetch = (async () =>
      Response.json([
        {
          filename: "new.yml",
          previous_filename: " old.yml ",
          status: "renamed",
          additions: 0,
          deletions: 0,
          changes: 0,
        },
        { filename: "dest.yml", status: "renamed", additions: 0, deletions: 0, changes: 0 },
        { filename: "src/app.ts", status: "modified", additions: 1, deletions: 1, changes: 2 },
        { filename: "blank.yml", previous_filename: "  ", status: "renamed", additions: 0, deletions: 0, changes: 0 },
        { filename: "num.yml", previous_filename: 42, status: "renamed", additions: 0, deletions: 0, changes: 0 },
      ])) as unknown as typeof fetch;
    const files = await api().getPRFiles("owner", "repo", 7);
    expect(files[0]).toEqual(
      expect.objectContaining({ filename: "new.yml", previous_filename: " old.yml ", status: "renamed" })
    );
    expect(files[1]?.previous_filename).toBeUndefined();
    expect(files[1] && "previous_filename" in files[1]).toBe(false);
    // Ordinary edits keep the review-list shape and need no source path.
    expect(files[2]).toEqual(
      expect.objectContaining({ filename: "src/app.ts", status: "modified", additions: 1, deletions: 1, changes: 2 })
    );
    expect(files[2] && "previous_filename" in files[2]).toBe(false);
    expect(files[3]?.previous_filename).toBeUndefined();
    expect(files[4]?.previous_filename).toBeUndefined();
  });

  test("creates a pull review mapping APPROVED to APPROVE and new_position to line", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      requests.push({ url: href, method: init?.method ?? "GET", body: init?.body as string | undefined });
      if (href.includes("/graphql")) return Response.json({ data: { viewer: { login: "jumi[bot]" } } });
      if (href.includes("/pulls/7") && (init?.method ?? "GET") === "GET") {
        return Response.json({
          number: 7,
          title: "Add feature",
          body: "PR body",
          state: "open",
          html_url: "https://github.com/owner/repo/pull/7",
          user: { login: "alice" },
          head: { ref: "feature", sha: "abc", repo: { full_name: "owner/repo" } },
          base: { ref: "main", sha: "def" },
          merged: false,
          created_at: "2026-05-23T00:00:00Z",
          updated_at: "2026-05-23T00:00:00Z",
        });
      }
      return Response.json({ id: 3 });
    }) as unknown as typeof fetch;

    await api().createPullReview("owner", "repo", 7, {
      commit_id: "abc",
      event: "APPROVED",
      comments: [{ path: "src/foo.ts", new_position: 12, body: "bug" }],
    });
    const review = requests.find((req) => req.url.endsWith("/pulls/7/reviews") && req.method === "POST");
    expect(review?.body).toBe(
      JSON.stringify({
        commit_id: "abc",
        event: "APPROVE",
        comments: [{ path: "src/foo.ts", body: "bug", line: 12 }],
      })
    );
  });

  test("forces COMMENT on self-authored PRs", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      requests.push({ url: href, method: init?.method ?? "GET", body: init?.body as string | undefined });
      if (href.includes("/graphql")) return Response.json({ data: { viewer: { login: "jumi[bot]" } } });
      if (href.includes("/pulls/7") && (init?.method ?? "GET") === "GET") {
        return Response.json({
          number: 7,
          title: "Self",
          body: "",
          state: "open",
          html_url: "https://github.com/owner/repo/pull/7",
          user: { login: "jumi[bot]" },
          head: { ref: "feature", sha: "abc", repo: { full_name: "owner/repo" } },
          base: { ref: "main", sha: "def" },
          merged: false,
          created_at: "2026-05-23T00:00:00Z",
          updated_at: "2026-05-23T00:00:00Z",
        });
      }
      return Response.json({ id: 3 });
    }) as unknown as typeof fetch;

    await api().createPullReview("owner", "repo", 7, { commit_id: "abc", event: "APPROVED" });
    const review = requests.find((req) => req.url.endsWith("/pulls/7/reviews") && req.method === "POST");
    expect(review?.body).toBe(JSON.stringify({ commit_id: "abc", body: "", event: "COMMENT" }));
  });

  test("defaults empty body for COMMENT and REQUEST_CHANGES", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      requests.push({ url: href, method: init?.method ?? "GET", body: init?.body as string | undefined });
      if (href.includes("/graphql")) return Response.json({ data: { viewer: { login: "jumi[bot]" } } });
      if (href.includes("/pulls/7") && (init?.method ?? "GET") === "GET") {
        return Response.json({
          number: 7,
          title: "Add feature",
          body: "PR body",
          state: "open",
          html_url: "https://github.com/owner/repo/pull/7",
          user: { login: "alice" },
          head: { ref: "feature", sha: "abc", repo: { full_name: "owner/repo" } },
          base: { ref: "main", sha: "def" },
          merged: false,
          created_at: "2026-05-23T00:00:00Z",
          updated_at: "2026-05-23T00:00:00Z",
        });
      }
      return Response.json({ id: 3 });
    }) as unknown as typeof fetch;

    await api().createPullReview("owner", "repo", 7, { commit_id: "abc", event: "COMMENT" });
    await api().createPullReview("owner", "repo", 7, {
      commit_id: "abc",
      event: "REQUEST_CHANGES",
      comments: [{ path: "src/foo.ts", new_position: 12, body: "bug" }],
    });
    const posts = requests.filter((req) => req.url.endsWith("/pulls/7/reviews") && req.method === "POST");
    expect(JSON.parse(posts[0]?.body ?? "{}")).toEqual({ commit_id: "abc", body: "", event: "COMMENT" });
    expect(JSON.parse(posts[1]?.body ?? "{}")).toEqual({
      commit_id: "abc",
      body: "",
      event: "REQUEST_CHANGES",
      comments: [{ path: "src/foo.ts", body: "bug", line: 12 }],
    });
  });

  test("remaps to COMMENT when viewer login is missing", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      requests.push({ url: href, method: init?.method ?? "GET", body: init?.body as string | undefined });
      if (href.includes("/graphql")) return Response.json({ data: { viewer: {} } });
      if (href.includes("/pulls/7") && (init?.method ?? "GET") === "GET") {
        return Response.json({
          number: 7,
          title: "Self",
          body: "",
          state: "open",
          html_url: "https://github.com/owner/repo/pull/7",
          user: { login: "jumi[bot]" },
          head: { ref: "feature", sha: "abc", repo: { full_name: "owner/repo" } },
          base: { ref: "main", sha: "def" },
          merged: false,
          created_at: "2026-05-23T00:00:00Z",
          updated_at: "2026-05-23T00:00:00Z",
        });
      }
      return Response.json({ id: 3 });
    }) as unknown as typeof fetch;

    await api().createPullReview("owner", "repo", 7, { commit_id: "abc", event: "APPROVED", body: "lgtm" });
    const review = requests.find((req) => req.url.endsWith("/pulls/7/reviews") && req.method === "POST");
    expect(review?.body).toBe(JSON.stringify({ commit_id: "abc", body: "lgtm", event: "COMMENT" }));
  });

  test("does not post APPROVE when viewer GraphQL fails", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      requests.push({ url: href, method: init?.method ?? "GET", body: init?.body as string | undefined });
      if (href.includes("/graphql")) return Response.json({ errors: [{ message: "unavailable" }] });
      if (href.includes("/pulls/7") && (init?.method ?? "GET") === "GET") {
        return Response.json({
          number: 7,
          title: "Self",
          body: "",
          state: "open",
          html_url: "https://github.com/owner/repo/pull/7",
          user: { login: "jumi[bot]" },
          head: { ref: "feature", sha: "abc", repo: { full_name: "owner/repo" } },
          base: { ref: "main", sha: "def" },
          merged: false,
          created_at: "2026-05-23T00:00:00Z",
          updated_at: "2026-05-23T00:00:00Z",
        });
      }
      return Response.json({ id: 3 });
    }) as unknown as typeof fetch;

    await expect(api().createPullReview("owner", "repo", 7, { commit_id: "abc", event: "APPROVED" })).rejects.toThrow(
      /unavailable/
    );
    expect(requests.some((req) => req.url.endsWith("/pulls/7/reviews") && req.method === "POST")).toBe(false);
  });

  test("batches closingIssuesReferences with aliases and omits unanswered PRs", async () => {
    const bodies: Array<{ query: string; variables: Record<string, unknown> }> = [];
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(init?.body as string) as { query: string; variables: Record<string, unknown> };
      bodies.push(parsed);
      const repository: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(parsed.variables)) {
        if (!key.startsWith("n")) continue;
        const alias = `p${key.slice(1)}`;
        repository[alias] =
          value === 1399
            ? null
            : { closingIssuesReferences: { nodes: value === 1397 ? [{ number: 1382 }, { number: 1382 }] : [] } };
      }
      return Response.json({ data: { repository } });
    }) as unknown as typeof fetch;

    const result = await api().listClosingIssuesForPulls("owner", "repo", [1397, 1398, 1399, 1397]);
    expect(result.get(1397)).toEqual([1382]);
    expect(result.get(1398)).toEqual([]);
    expect(result.has(1399)).toBe(false);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.query).toContain("p0: pullRequest(number: $n0)");
    expect(bodies[0]?.variables).toEqual({ owner: "owner", name: "repo", n0: 1397, n1: 1398, n2: 1399 });
  });

  test("chunks batched closing lookups at fifty PRs per GraphQL request", async () => {
    const sizes: number[] = [];
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(init?.body as string) as { variables: Record<string, unknown> };
      const numbers = Object.values(parsed.variables).filter((v) => typeof v === "number");
      sizes.push(numbers.length);
      const repository: Record<string, unknown> = {};
      numbers.forEach((_n, i) => {
        repository[`p${i}`] = { closingIssuesReferences: { nodes: [] } };
      });
      return Response.json({ data: { repository } });
    }) as unknown as typeof fetch;

    const numbers = Array.from({ length: 51 }, (_, i) => 2000 + i);
    const result = await api().listClosingIssuesForPulls("owner", "repo", numbers);
    expect(sizes).toEqual([50, 1]);
    expect(result.size).toBe(51);
  });

  test("treats a missing repository envelope as unanswered closing lookups", async () => {
    globalThis.fetch = (async (_url: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ data: {} })) as unknown as typeof fetch;

    const result = await api().listClosingIssuesForPulls("owner", "repo", [1397, 1398]);
    expect(result.size).toBe(0);
    expect(result.has(1397)).toBe(false);
  });

  test("submits a pending pull review as COMMENT", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string | undefined });
      return Response.json({ id: 99 });
    }) as unknown as typeof fetch;

    await api().submitPullReview("owner", "repo", 7, 99);
    expect(requests[0]).toEqual({
      url: `${GITHUB_API_URL}/repos/owner/repo/pulls/7/reviews/99/events`,
      method: "POST",
      body: JSON.stringify({ event: "COMMENT" }),
    });
  });

  test("resolves and unresolves via GraphQL thread id, not REST comment id", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      const body = init?.body as string | undefined;
      requests.push({ url: href, method: init?.method ?? "GET", body });
      if (href.includes("/pulls/comments/11")) {
        return Response.json({
          id: 11,
          pull_request_url: `${GITHUB_API_URL}/repos/owner/repo/pulls/7`,
        });
      }
      if (href.endsWith("/graphql") && body?.includes("reviewThreads")) {
        return Response.json({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false },
                  nodes: [{ id: "PRRT_kwDOthread", comments: { nodes: [{ databaseId: 11 }] } }],
                },
              },
            },
          },
        });
      }
      if (href.endsWith("/graphql"))
        return Response.json({ data: { resolveReviewThread: {}, unresolveReviewThread: {} } });
      return Response.json({ id: 9 });
    }) as unknown as typeof fetch;

    await api().resolvePullComment("owner", "repo", 11);
    await api().unresolvePullComment("owner", "repo", 11);
    await api().dismissPullReview("owner", "repo", 7, 9);

    const mutations = requests.filter((req) => req.url.endsWith("/graphql") && req.body?.includes("mutation"));
    expect(mutations).toHaveLength(2);
    expect(mutations[0]?.body).toContain("resolveReviewThread");
    expect(mutations[1]?.body).toContain("unresolveReviewThread");
    for (const mutation of mutations) {
      expect(JSON.parse(mutation.body ?? "{}").variables).toEqual({ id: "PRRT_kwDOthread" });
      expect(JSON.parse(mutation.body ?? "{}").variables.id).not.toBe(11);
    }
    expect(requests.some((req) => req.url.includes("/pulls/comments/11/resolve"))).toBe(false);
    expect(requests.at(-1)).toEqual({
      url: `${GITHUB_API_URL}/repos/owner/repo/pulls/7/reviews/9/dismissals`,
      method: "PUT",
      body: JSON.stringify({ message: "superseded" }),
    });
  });

  test("closes a pull request with state closed", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string | undefined });
      return Response.json({
        number: 127,
        title: "Fix",
        body: "Fixes #12",
        state: "closed",
        html_url: "https://github.com/owner/repo/pull/127",
        user: { login: "jumi" },
        head: { ref: "jumi/issue-12-fix", sha: "abc", repo: { full_name: "owner/repo" } },
        base: { ref: "main", sha: "def" },
        merged: false,
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
      });
    }) as unknown as typeof fetch;

    const pull = await api().closePullRequest("owner", "repo", 127);
    expect(pull.state).toBe("closed");
    expect(pull.merged).toBe(false);
    expect(requests).toEqual([
      {
        url: `${GITHUB_API_URL}/repos/owner/repo/pulls/127`,
        method: "PATCH",
        body: JSON.stringify({ state: "closed" }),
      },
    ]);
  });

  test("updates only the pull request body", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string | undefined });
      return Response.json({
        number: 127,
        title: "Fix",
        body: "new body",
        state: "open",
        html_url: "https://github.com/owner/repo/pull/127",
        user: { login: "jumi" },
        head: { ref: "jumi/issue-12-fix", sha: "abc", repo: { full_name: "owner/repo" } },
        base: { ref: "main", sha: "def" },
        merged: false,
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
      });
    }) as unknown as typeof fetch;

    const pull = await api().updatePullRequestBody("owner", "repo", 127, "new body");
    expect(pull.body).toBe("new body");
    expect(requests).toEqual([
      {
        url: `${GITHUB_API_URL}/repos/owner/repo/pulls/127`,
        method: "PATCH",
        body: JSON.stringify({ body: "new body" }),
      },
    ]);
  });

  test("updates only the pull request title", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string | undefined });
      return Response.json({
        number: 127,
        title: "New title",
        body: "body",
        state: "open",
        html_url: "https://github.com/owner/repo/pull/127",
        user: { login: "jumi" },
        head: { ref: "jumi/issue-12-fix", sha: "abc", repo: { full_name: "owner/repo" } },
        base: { ref: "main", sha: "def" },
        merged: false,
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
      });
    }) as unknown as typeof fetch;

    const pull = await api().updatePullRequestTitle!("owner", "repo", 127, "New title");
    expect(pull.title).toBe("New title");
    expect(requests).toEqual([
      {
        url: `${GITHUB_API_URL}/repos/owner/repo/pulls/127`,
        method: "PATCH",
        body: JSON.stringify({ title: "New title" }),
      },
    ]);
  });

  test("findStickyIssueComment returns the matching id and body", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return Response.json([
        { id: 1, body: "noise", user: { login: "tapio" } },
        { id: 2, body: "<!-- jumi-review:owner/repo#7 -->\nold", user: { login: "jumi" } },
        { id: 3, body: "more", user: { login: "someone" } },
      ]);
    }) as unknown as typeof fetch;

    await expect(
      api().findStickyIssueComment("owner", "repo", 7, "jumi", "<!-- jumi-review:owner/repo#7 -->")
    ).resolves.toEqual({ id: 2, body: "<!-- jumi-review:owner/repo#7 -->\nold" });
    expect(urls[0]).toContain("/issues/7/comments?per_page=50&page=1");
  });

  test("findStickyIssueComment returns undefined when sticky is missing", async () => {
    globalThis.fetch = (async () =>
      Response.json([{ id: 1, body: "noise", user: { login: "tapio" } }])) as unknown as typeof fetch;
    await expect(
      api().findStickyIssueComment("owner", "repo", 7, "jumi", "<!-- jumi-review:owner/repo#7 -->")
    ).resolves.toBeUndefined();
  });

  test("findStickyIssueComment matches the bot login case-insensitively", async () => {
    globalThis.fetch = (async () =>
      Response.json([
        { id: 1, body: "<!-- jumi-review:owner/repo#7 -->\nforeign", user: { login: "tapio" } },
        { id: 2, body: "<!-- jumi-review:owner/repo#7 -->\nold", user: { login: "Jumi" } },
      ])) as unknown as typeof fetch;
    await expect(
      api().findStickyIssueComment("owner", "repo", 7, "JUMI", "<!-- jumi-review:owner/repo#7 -->")
    ).resolves.toEqual({ id: 2, body: "<!-- jumi-review:owner/repo#7 -->\nold" });
  });

  test("lists issue comments with exact-50 paging", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      if (String(url).includes("page=1")) {
        return Response.json(Array.from({ length: 50 }, (_, i) => ({ id: i, body: "c" })));
      }
      return Response.json([]);
    }) as unknown as typeof fetch;

    await api().listIssueComments("owner", "repo", 7);

    expect(urls[0]).toContain("/issues/7/comments?per_page=50&page=1");
    expect(urls[1]).toContain("/issues/7/comments?per_page=50&page=2");
  });

  test("lists issue dependencies and blocks with paging and cross-repo rows", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      if (String(url).includes("/dependencies/blocked_by")) {
        return Response.json([
          {
            number: 196,
            title: "one",
            body: "",
            state: "open",
            html_url: "https://github.com/owner/other/issues/196",
            repository_url: "https://api.github.com/repos/owner/other",
            user: { login: "alice" },
            updated_at: "2026-05-23T00:00:00Z",
            created_at: "2026-05-23T00:00:00Z",
          },
        ]);
      }
      if (String(url).includes("/dependencies/blocking")) {
        return Response.json([
          {
            number: 206,
            title: "two",
            body: "",
            state: "open",
            html_url: "https://github.com/owner/repo/issues/206",
            user: { login: "alice" },
            updated_at: "2026-05-23T00:00:00Z",
            created_at: "2026-05-23T00:00:00Z",
          },
        ]);
      }
      return Response.json([]);
    }) as unknown as typeof fetch;

    const deps = await api().listIssueDependencies("owner", "repo", 206);
    const blocks = await api().listIssueBlocks("owner", "repo", 196);
    expect(deps).toEqual([expect.objectContaining({ owner: "owner", repo: "other", number: 196, state: "open" })]);
    expect(blocks).toEqual([expect.objectContaining({ owner: "owner", repo: "repo", number: 206 })]);
    expect(urls[0]).toContain("/issues/206/dependencies/blocked_by?per_page=50&page=1");
    expect(urls[1]).toContain("/issues/196/dependencies/blocking?per_page=50&page=1");
  });

  test("toLinkedIssue reads owner/repo from repository_url or html_url when nested repository is absent", () => {
    const issue = {
      number: 196,
      title: "one",
      body: "",
      state: "open" as const,
      html_url: "https://github.com/owner/other/issues/196",
      user: { login: "alice" },
      updated_at: "2026-05-23T00:00:00Z",
      created_at: "2026-05-23T00:00:00Z",
    };
    expect(
      toLinkedIssue({ ...issue, repository_url: "https://api.github.com/repos/owner/other" }, "owner", "repo")
    ).toEqual(expect.objectContaining({ owner: "owner", repo: "other", number: 196 }));
    expect(toLinkedIssue({ ...issue, html_url: "https://github.com/owner/other/pull/196" }, "owner", "repo")).toEqual(
      expect.objectContaining({ owner: "owner", repo: "other", number: 196 })
    );
    expect(toLinkedIssue({ ...issue, html_url: "https://github.com/owner/repo/issues/196" }, "owner", "repo")).toEqual(
      expect.objectContaining({ owner: "owner", repo: "repo", number: 196 })
    );
  });

  test("surfaces 404 on issue dependencies and blocks as unknown instead of empty", async () => {
    globalThis.fetch = (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch;
    await expect(api().listIssueDependencies("owner", "repo", 206)).rejects.toThrow("→ 404");
    await expect(api().listIssueBlocks("owner", "repo", 196)).rejects.toThrow("→ 404");
  });

  test("lists one page of repo issues with assignee", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return Response.json([
        {
          number: 196,
          title: "one",
          body: "",
          state: "open",
          html_url: "https://github.com/owner/repo/issues/196",
          user: { login: "alice" },
          assignee: { login: "jumi" },
          updated_at: "2026-05-23T00:00:00Z",
          created_at: "2026-05-23T00:00:00Z",
        },
        {
          number: 7,
          title: "pr",
          body: "",
          state: "open",
          html_url: "https://github.com/owner/repo/pull/7",
          user: { login: "alice" },
          updated_at: "2026-05-23T00:00:00Z",
          created_at: "2026-05-23T00:00:00Z",
          pull_request: { url: "https://api.github.com/repos/owner/repo/pulls/7" },
        },
      ]);
    }) as unknown as typeof fetch;
    const issues = await api().listRepoIssues("owner", "repo", { state: "open", type: "issues", assignedBy: "jumi" });
    expect(issues).toEqual([expect.objectContaining({ owner: "owner", repo: "repo", number: 196 })]);
    expect(urls[0]).toContain("/issues?state=open&assignee=jumi&per_page=50&page=1");
  });

  test("pages past assigned PRs until issue rows fill the cap", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      if (String(url).includes("page=1")) {
        return Response.json(
          Array.from({ length: 50 }, (_, i) => ({
            number: i + 1,
            title: "pr",
            body: "",
            state: "open",
            html_url: `https://github.com/owner/repo/pull/${i + 1}`,
            user: { login: "alice" },
            updated_at: "2026-05-23T00:00:00Z",
            created_at: "2026-05-23T00:00:00Z",
            pull_request: { url: `https://api.github.com/repos/owner/repo/pulls/${i + 1}` },
          }))
        );
      }
      return Response.json([
        {
          number: 196,
          title: "one",
          body: "",
          state: "open",
          html_url: "https://github.com/owner/repo/issues/196",
          user: { login: "alice" },
          assignee: { login: "jumi" },
          updated_at: "2026-05-23T00:00:00Z",
          created_at: "2026-05-23T00:00:00Z",
        },
      ]);
    }) as unknown as typeof fetch;
    const issues = await api().listRepoIssues("owner", "repo", { state: "open", type: "issues", assignedBy: "jumi" });
    expect(issues).toEqual([expect.objectContaining({ owner: "owner", repo: "repo", number: 196 })]);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("&page=2");
  });

  test("creates an issue dependency using the target issue global id", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string | undefined });
      if (String(url).includes("/issues/196")) return Response.json({ id: 555001, number: 196 }, { status: 200 });
      return Response.json({ number: 12 }, { status: 201 });
    }) as unknown as typeof fetch;
    await api().createIssueDependency("owner", "repo", 12, { owner: "owner", repo: "repo", number: 196 });
    expect(requests).toEqual([
      {
        url: `${GITHUB_API_URL}/repos/owner/repo/issues/196`,
        method: "GET",
        body: undefined,
      },
      {
        url: `${GITHUB_API_URL}/repos/owner/repo/issues/12/dependencies/blocked_by`,
        method: "POST",
        body: JSON.stringify({ issue_id: 555001 }),
      },
    ]);
  });

  test("lists pull reviews with exact-50 paging", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      if (String(url).includes("page=1")) {
        return Response.json(Array.from({ length: 50 }, (_, i) => ({ id: i })));
      }
      return Response.json([]);
    }) as unknown as typeof fetch;

    await api().listPullReviews("owner", "repo", 7);

    expect(urls[0]).toContain("/pulls/7/reviews?per_page=50&page=1");
    expect(urls[1]).toContain("/pulls/7/reviews?per_page=50&page=2");
  });

  test("listPullReviewComments uses REST /pulls/{index}/comments", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      urls.push(href);
      if (href.endsWith("/graphql")) {
        return Response.json({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      id: "PRRT_resolved",
                      isResolved: true,
                      resolvedBy: { login: "alice" },
                      comments: { nodes: [{ databaseId: 101 }] },
                    },
                    { id: "PRRT_open", isResolved: false, comments: { nodes: [{ databaseId: 102 }] } },
                    // An App resolver is not a User, so GitHub may answer null.
                    { id: "PRRT_app", isResolved: true, resolvedBy: null, comments: { nodes: [{ databaseId: 103 }] } },
                  ],
                },
              },
            },
          },
        });
      }
      return Response.json([
        { id: 101, body: "a", path: "src/foo.ts", line: 12, commit_id: "oldsha", pull_request_review_id: 9 },
        {
          id: 102,
          body: "b",
          path: "src/bar.ts",
          original_line: 40,
          position: 3,
          commit_id: "headsha",
          pull_request_review_id: 10,
        },
        { id: 103, body: "c", path: "src/baz.ts", line: 5, commit_id: "headsha", pull_request_review_id: 10 },
      ]);
    }) as unknown as typeof fetch;

    const comments = await api().listPullReviewComments("owner", "repo", 7);
    expect(comments.map((comment) => comment.id)).toEqual([101, 102, 103]);
    expect(comments.map((comment) => comment.new_position)).toEqual([12, 40, 5]);
    expect(comments.map((comment) => comment.commit_id)).toEqual(["oldsha", "headsha", "headsha"]);
    expect(comments.map((comment) => comment.pull_request_review_id)).toEqual([9, 10, 10]);
    expect(comments.map((comment) => comment.resolved)).toEqual([true, false, true]);
    expect(comments.map((comment) => comment.resolver?.login)).toEqual(["alice", undefined, undefined]);
    expect(urls[0]).toBe(`${GITHUB_API_URL}/repos/owner/repo/pulls/7/comments?per_page=50&page=1`);
    expect(urls[1]).toBe(`${GITHUB_API_URL}/graphql`);
  });

  test("lists commit statuses and flattens action jobs from recent runs; logs follow 302", async () => {
    const urls: string[] = [];
    const authed: boolean[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      urls.push(href);
      authed.push(Boolean((init?.headers as Record<string, string> | undefined)?.Authorization));
      if (new URL(href).hostname === "pipelines.actions.githubusercontent.com") {
        return new Response("##[error]boom\n", { status: 200 });
      }
      if (href.includes("/actions/jobs/9/logs")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://pipelines.actions.githubusercontent.com/signed?exp=1" },
        });
      }
      if (href.includes("/actions/runs/") && href.includes("/jobs")) {
        return Response.json({
          jobs: [{ id: 9, name: "build", status: "completed", conclusion: "failure", run_id: 44 }],
        });
      }
      if (href.includes("/actions/runs")) {
        return Response.json({ workflow_runs: [{ id: 44, head_branch: "main" }], total_count: 1 });
      }
      if (href.includes("/commits/") && href.includes("/statuses")) {
        return Response.json([{ id: 1, context: "build", state: "failure" }]);
      }
      return Response.json({ id: 1 });
    }) as unknown as typeof fetch;

    await expect(api().listCommitStatuses("owner", "repo", "sha/1")).resolves.toEqual([
      { id: 1, context: "build", state: "failure", status: "failure" },
    ]);
    await expect(api().listActionJobs("owner", "repo", { status: "failure" })).resolves.toEqual([
      { id: 9, name: "build", status: "completed", conclusion: "failure", head_branch: "main", run_id: 44 },
    ]);
    await expect(api().getActionJobLogs("owner", "repo", 9)).resolves.toBe("##[error]boom\n");
    expect(urls[0]).toContain("/commits/sha%2F1/statuses");
    expect(urls[1]).toContain("/actions/runs?per_page=50&page=1&status=failure");
    expect(urls[2]).toContain("/actions/runs/44/jobs?per_page=100");
    expect(urls[3]).toContain("/actions/jobs/9/logs");
    expect(urls[4]).toContain("pipelines.actions.githubusercontent.com/signed");
    expect(authed[3]).toBe(true);
    expect(authed[4]).toBe(false);
  });

  test("scopes workflow runs to head_sha when listing action jobs", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      if (String(url).includes("/actions/runs/") && String(url).includes("/jobs")) {
        return Response.json({ jobs: [{ id: 9, name: "build", status: "in_progress", run_id: 44 }] });
      }
      if (String(url).includes("/actions/runs")) {
        return Response.json({ workflow_runs: [{ id: 44, head_branch: "main" }], total_count: 1 });
      }
      return Response.json({ id: 1 });
    }) as unknown as typeof fetch;

    await expect(api().listActionJobs("owner", "repo", { headSha: "abc/def" })).resolves.toEqual([
      { id: 9, name: "build", status: "in_progress", head_branch: "main", run_id: 44 },
    ]);
    expect(urls[0]).toContain("/actions/runs?per_page=50&page=1&head_sha=abc%2Fdef");
  });

  test("a disabled Actions unit is an empty job list, not an error", async () => {
    for (const status of [403, 404]) {
      globalThis.fetch = (async () => new Response("unit disabled", { status })) as unknown as typeof fetch;
      await expect(api().listActionJobs("owner", "repo")).resolves.toEqual([]);
    }
  });

  test("an Actions list that might hide a job still throws", async () => {
    globalThis.fetch = (async () =>
      new Response("API rate limit exceeded", { status: 403 })) as unknown as typeof fetch;
    await expect(api().listActionJobs("owner", "repo")).rejects.toThrow("403");
    globalThis.fetch = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    await expect(api().listActionJobs("owner", "repo")).rejects.toThrow("500");
  });

  test("listActionJobs throws when workflow run total_count exceeds the page", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      if (String(url).includes("/actions/runs")) {
        return Response.json({ workflow_runs: [{ id: 44, head_branch: "main" }], total_count: 51 });
      }
      return Response.json({
        jobs: [{ id: 9, name: "build", status: "completed", conclusion: "success", run_id: 44 }],
      });
    }) as unknown as typeof fetch;

    await expect(api().listActionJobs("owner", "repo")).rejects.toThrow(/incomplete/);
    expect(urls.some((url) => url.includes("/jobs"))).toBe(false);
  });

  test("listActionJobs throws when a full run page has no total_count", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      if (String(url).includes("/actions/runs/") && String(url).includes("/jobs")) {
        return Response.json({ jobs: [{ id: 9, name: "build", status: "completed", conclusion: "success" }] });
      }
      if (String(url).includes("/actions/runs")) {
        return Response.json({
          workflow_runs: Array.from({ length: 50 }, (_, i) => ({ id: i + 1, head_branch: "main" })),
        });
      }
      return Response.json({ id: 1 });
    }) as unknown as typeof fetch;

    await expect(api().listActionJobs("owner", "repo")).rejects.toThrow(/incomplete/);
  });

  test("listActionJobs includes a second page of jobs", async () => {
    const jobUrls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      if (href.includes("/actions/runs/") && href.includes("/jobs")) {
        jobUrls.push(href);
        const page = Number(new URL(href).searchParams.get("page") ?? "1");
        if (page === 1) {
          return Response.json({
            total_count: 101,
            jobs: Array.from({ length: 100 }, (_, i) => ({
              id: i + 1,
              name: "build",
              status: "completed",
              conclusion: "success",
              run_id: 44,
            })),
          });
        }
        return Response.json({
          total_count: 101,
          jobs: [{ id: 101, name: "build", status: "completed", conclusion: "success", run_id: 44 }],
        });
      }
      if (href.includes("/actions/runs")) {
        return Response.json({ workflow_runs: [{ id: 44, head_branch: "main" }], total_count: 1 });
      }
      return Response.json({ id: 1 });
    }) as unknown as typeof fetch;

    await expect(api().listActionJobs("owner", "repo")).resolves.toHaveLength(101);
    expect(jobUrls).toHaveLength(2);
    expect(jobUrls[1]).toContain("page=2");
  });

  test("listActionJobs throws when job pages exceed the bound", async () => {
    let pages = 0;
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      if (href.includes("/actions/runs/") && href.includes("/jobs")) {
        pages += 1;
        const page = Number(new URL(href).searchParams.get("page") ?? "1");
        return Response.json({
          total_count: 5000,
          jobs: Array.from({ length: 100 }, (_, i) => ({
            id: (page - 1) * 100 + i + 1,
            name: "build",
            status: "completed",
            conclusion: "success",
            run_id: 44,
          })),
        });
      }
      if (href.includes("/actions/runs")) {
        return Response.json({ workflow_runs: [{ id: 44, head_branch: "main" }], total_count: 1 });
      }
      return Response.json({ id: 1 });
    }) as unknown as typeof fetch;

    await expect(api().listActionJobs("owner", "repo")).rejects.toThrow(/incomplete/);
    expect(pages).toBe(40);
  });

  test("listActionJobs includes a second page of runs", async () => {
    const runUrls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      if (href.includes("/actions/runs/") && href.includes("/jobs")) {
        return Response.json({
          jobs: [{ id: 9, name: "build", status: "completed", conclusion: "success", run_id: 44 }],
        });
      }
      if (href.includes("/actions/runs")) {
        runUrls.push(href);
        const page = Number(new URL(href).searchParams.get("page") ?? "1");
        if (page === 1) {
          return Response.json({
            total_count: 51,
            workflow_runs: Array.from({ length: 50 }, (_, i) => ({ id: i + 1, head_branch: "main" })),
          });
        }
        return Response.json({ total_count: 51, workflow_runs: [{ id: 51, head_branch: "main" }] });
      }
      return Response.json({ id: 1 });
    }) as unknown as typeof fetch;

    const jobs = await api().listActionJobs("owner", "repo");
    expect(jobs).toHaveLength(51);
    expect(runUrls).toHaveLength(2);
    expect(runUrls[1]).toContain("page=2");
  });

  test("listActionJobs throws when run pages exceed the bound", async () => {
    let pages = 0;
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      if (href.includes("/actions/runs/") && href.includes("/jobs")) {
        return Response.json({
          jobs: [{ id: 9, name: "build", status: "completed", conclusion: "success", run_id: 44 }],
        });
      }
      if (href.includes("/actions/runs")) {
        pages += 1;
        const page = Number(new URL(href).searchParams.get("page") ?? "1");
        return Response.json({
          total_count: 5000,
          workflow_runs: Array.from({ length: 50 }, (_, i) => ({ id: (page - 1) * 50 + i + 1 })),
        });
      }
      return Response.json({ id: 1 });
    }) as unknown as typeof fetch;

    await expect(api().listActionJobs("owner", "repo")).rejects.toThrow(/incomplete/);
    expect(pages).toBe(40);
  });

  test("listActionJobs keeps a job page that matches total_count", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      if (String(url).includes("/actions/runs/") && String(url).includes("/jobs")) {
        return Response.json({
          total_count: 100,
          jobs: Array.from({ length: 100 }, (_, i) => ({
            id: i + 1,
            name: "build",
            status: "completed",
            conclusion: "success",
            run_id: 44,
          })),
        });
      }
      if (String(url).includes("/actions/runs")) {
        return Response.json({ workflow_runs: [{ id: 44, head_branch: "main" }], total_count: 1 });
      }
      return Response.json({ id: 1 });
    }) as unknown as typeof fetch;

    await expect(api().listActionJobs("owner", "repo")).resolves.toHaveLength(100);
  });

  test("lists check-runs for a SHA and maps conclusions", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      if (String(url).includes("/check-runs")) {
        return Response.json({
          total_count: 2,
          check_runs: [
            {
              id: 4,
              name: "checks",
              status: "completed",
              conclusion: "failure",
              html_url: "https://github.com/owner/repo/actions/runs/9/job/4",
              output: { title: "Process completed with exit code 1." },
            },
            {
              id: 5,
              name: "image",
              status: "completed",
              conclusion: "skipped",
              html_url: "https://github.com/owner/repo/actions/runs/9/job/5",
            },
          ],
        });
      }
      return Response.json({ id: 1 });
    }) as unknown as typeof fetch;

    await expect(api().listCheckRuns("owner", "repo", "sha/1")).resolves.toEqual([
      {
        id: 4,
        context: "checks",
        state: "failure",
        status: "failure",
        description: "Process completed with exit code 1.",
        target_url: "https://github.com/owner/repo/actions/runs/9/job/4",
        created_at: undefined,
        updated_at: undefined,
        url: "https://github.com/owner/repo/actions/runs/9/job/4",
        jobId: 4,
      },
      {
        id: 5,
        context: "image",
        state: "success",
        status: "success",
        description: "skipped",
        target_url: "https://github.com/owner/repo/actions/runs/9/job/5",
        created_at: undefined,
        updated_at: undefined,
        url: "https://github.com/owner/repo/actions/runs/9/job/5",
        jobId: 5,
      },
    ]);
    expect(urls[0]).toContain("/commits/sha%2F1/check-runs?filter=latest&per_page=50&page=1");
  });

  test("falls back to Actions jobs by head SHA when check-runs are forbidden", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      urls.push(href);
      if (href.includes("/check-runs")) return new Response("nope", { status: 403 });
      if (href.includes("/actions/runs/") && href.includes("/jobs")) {
        return Response.json({
          jobs: [
            { id: 4, name: "checks", status: "completed", conclusion: "failure" },
            { id: 5, name: "image", status: "completed", conclusion: "skipped" },
          ],
        });
      }
      if (href.includes("/actions/runs")) {
        return Response.json({ workflow_runs: [{ id: 9, head_sha: "sha/1" }], total_count: 1 });
      }
      return Response.json({ id: 1 });
    }) as unknown as typeof fetch;

    await expect(api().listCheckRuns("owner", "repo", "sha/1")).resolves.toEqual([
      {
        id: 4,
        context: "checks",
        state: "failure",
        status: "failure",
        description: "failure",
        target_url: undefined,
        jobId: 4,
      },
      {
        id: 5,
        context: "image",
        state: "success",
        status: "success",
        description: "skipped",
        target_url: undefined,
        jobId: 5,
      },
    ]);
    expect(urls[0]).toContain("/check-runs");
    expect(urls[1]).toContain("/actions/runs?per_page=50&page=1&head_sha=sha%2F1");
    expect(urls[2]).toContain("/actions/runs/9/jobs?per_page=100&page=1");
  });

  test("listCheckRuns throws a check-run 500 instead of substituting action jobs", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      if (String(url).includes("/check-runs")) return new Response("boom", { status: 500 });
      return Response.json({ workflow_runs: [{ id: 9, head_sha: "sha/1" }], total_count: 1 });
    }) as unknown as typeof fetch;

    await expect(api().listCheckRuns("owner", "repo", "sha/1")).rejects.toThrow("500");
    expect(urls.some((url) => url.includes("/actions/runs"))).toBe(false);
  });

  test("listCheckRuns throws a check-run rate limit instead of substituting action jobs", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      if (String(url).includes("/check-runs")) return new Response("API rate limit exceeded", { status: 403 });
      return Response.json({
        jobs: [{ id: 4, name: "checks", status: "completed", conclusion: "failure" }],
      });
    }) as unknown as typeof fetch;

    await expect(api().listCheckRuns("owner", "repo", "sha/1")).rejects.toThrow(/rate limit/i);
    expect(urls.some((url) => url.includes("/actions/runs"))).toBe(false);
  });

  test("listCheckRuns throws when check-run total_count exceeds the fetched page", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      if (String(url).includes("/check-runs")) {
        return Response.json({
          total_count: 80,
          check_runs: [{ id: 4, name: "checks", status: "completed", conclusion: "success" }],
        });
      }
      return Response.json({ workflow_runs: [], total_count: 0 });
    }) as unknown as typeof fetch;

    await expect(api().listCheckRuns("owner", "repo", "sha/1")).rejects.toThrow(/incomplete/);
    expect(urls.some((url) => url.includes("/actions/runs"))).toBe(false);
  });

  test("listCheckRuns throws when check-run paging hits a full cap", async () => {
    let pages = 0;
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      if (href.includes("/check-runs")) {
        pages += 1;
        const page = Number(new URL(href).searchParams.get("page"));
        return Response.json({
          total_count: 2001,
          check_runs: Array.from({ length: 50 }, (_, i) => ({
            id: (page - 1) * 50 + i + 1,
            name: "checks",
            status: "completed",
            conclusion: "success",
          })),
        });
      }
      return Response.json({ workflow_runs: [], total_count: 0 });
    }) as unknown as typeof fetch;

    await expect(api().listCheckRuns("owner", "repo", "sha/1")).rejects.toThrow(/incomplete/);
    expect(pages).toBe(40);
  });

  test("listCheckRuns throws when the action-job fallback is a partial run list", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      if (href.includes("/check-runs")) return new Response("nope", { status: 403 });
      if (href.includes("/actions/runs/") && href.includes("/jobs")) {
        return Response.json({ jobs: [] });
      }
      if (href.includes("/actions/runs")) {
        const page = Number(new URL(href).searchParams.get("page") ?? "1");
        if (page === 1) {
          return Response.json({
            workflow_runs: Array.from({ length: 50 }, (_, i) => ({ id: i + 1, head_sha: "sha/1" })),
            total_count: 81,
          });
        }
        return Response.json({
          workflow_runs: Array.from({ length: 30 }, (_, i) => ({ id: 51 + i, head_sha: "sha/1" })),
          total_count: 81,
        });
      }
      return Response.json({ jobs: [] });
    }) as unknown as typeof fetch;

    await expect(api().listCheckRuns("owner", "repo", "sha/1")).rejects.toThrow(/incomplete/);
  });

  test("listCheckRuns fallback includes a second page of runs", async () => {
    const runUrls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      if (href.includes("/check-runs")) return new Response("nope", { status: 403 });
      if (href.includes("/actions/runs/") && href.includes("/jobs")) {
        return Response.json({
          jobs: [{ id: 4, name: "checks", status: "completed", conclusion: "success" }],
        });
      }
      if (href.includes("/actions/runs")) {
        runUrls.push(href);
        const page = Number(new URL(href).searchParams.get("page") ?? "1");
        if (page === 1) {
          return Response.json({
            workflow_runs: Array.from({ length: 50 }, (_, i) => ({ id: i + 1, head_sha: "sha/1" })),
            total_count: 51,
          });
        }
        return Response.json({ workflow_runs: [{ id: 51, head_sha: "sha/1" }], total_count: 51 });
      }
      return Response.json({ id: 1 });
    }) as unknown as typeof fetch;

    const checks = await api().listCheckRuns("owner", "repo", "sha/1");
    expect(checks).toHaveLength(51);
    expect(runUrls).toHaveLength(2);
    expect(runUrls[1]).toContain("page=2");
  });

  test("throws useful errors for non-2xx responses", async () => {
    globalThis.fetch = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;

    await expect(api().getPR("owner", "repo", 1)).rejects.toThrow("500: nope");
  });

  test("keeps the status, a short body, and scrubs the parent token", async () => {
    const token = "ghs_parent_secret_value";
    const encoded = encodeURIComponent(token);
    globalThis.fetch = (async () =>
      new Response(`denied ${token} ${encoded} ${"x".repeat(400)}`, { status: 401 })) as unknown as typeof fetch;

    const client = new GithubAPI({ token, apiUrl: `https://example.test/${token}` });
    const err = await client.getPR("owner", "repo", 1).then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(err).toBeInstanceOf(Error);
    const message = err instanceof Error ? err.message : "";
    expect(message).toContain("GitHub API GET");
    expect(message).toContain("→ 401:");
    expect(message).toContain("denied");
    expect(message).toContain("https://example.test/***");
    expect(message).not.toContain(token);
    expect(message).not.toContain(encoded);
    expect(message.endsWith("…")).toBe(true);
    const excerpt = message.split("→ 401: ")[1] ?? "";
    expect(Array.from(excerpt).length).toBeLessThanOrEqual(241);
  });

  test("off-host attachment failure scrubs the static token without sending it", async () => {
    const token = "plainparenttokenvalue123";
    const otherPat = `ghp_${"c".repeat(36)}`;
    let authorization: string | undefined = "unset";
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
      return new Response(`echo ${token} ${otherPat}`, { status: 403 });
    }) as unknown as typeof fetch;

    const client = new GithubAPI({ token, apiUrl: "https://api.github.com" });
    const err = await client.downloadAttachmentBytes("https://objects.example/file").then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(authorization).toBeUndefined();
    expect(err).toBeInstanceOf(Error);
    const message = err instanceof Error ? err.message : "";
    expect(message).toContain("GitHub attachment GET");
    expect(message).toContain("→ 403:");
    expect(message).not.toContain(token);
    expect(message).not.toContain(otherPat);
  });

  test("same-host attachment is anonymous even when listed", async () => {
    let authorization: string | undefined = "unset";
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
      return new Response(new Uint8Array([1]));
    }) as unknown as typeof fetch;

    const bytes = await new GithubAPI({ token: "token-1", apiUrl: "https://api.github.com" }).downloadAttachmentBytes(
      "https://api.github.com/attachments/1",
      undefined,
      { listed: true }
    );
    expect(authorization).toBeUndefined();
    expect(bytes).toEqual(new Uint8Array([1]));
  });

  test("maps GitHub JSON to host-agnostic Task and Pull refs", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      if (String(url).includes("/issues/12")) {
        return Response.json({
          id: 200,
          number: 12,
          title: "Fix the thing",
          body: "Please implement this.",
          state: "open",
          html_url: "https://github.com/owner/repo/issues/12",
          user: { id: 1, login: "alice", avatar_url: "https://x" },
          assignee: { login: "jumi" },
          assignees: [{ login: "jumi" }],
          updated_at: "2026-05-23T00:00:00Z",
          created_at: "2026-05-23T00:00:00Z",
        });
      }
      return Response.json({
        id: 100,
        number: 7,
        title: "Add feature",
        body: "PR body",
        state: "open",
        html_url: "https://github.com/owner/repo/pull/7",
        user: { login: "alice" },
        head: {
          label: "alice:feature",
          ref: "feature",
          sha: "abc123",
          repo: { full_name: "owner/repo", clone_url: "https://github.com/owner/repo.git" },
        },
        base: { ref: "main", sha: "def456" },
        merged: false,
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
      });
    }) as unknown as typeof fetch;

    const task = await api().getIssue("owner", "repo", 12);
    expect(task).toEqual({
      trackerRef: "12",
      number: 12,
      title: "Fix the thing",
      body: "Please implement this.",
      state: "open",
      html_url: "https://github.com/owner/repo/issues/12",
      user: { login: "alice" },
      assignee: { login: "jumi" },
      assignees: [{ login: "jumi" }],
      updated_at: "2026-05-23T00:00:00Z",
      created_at: "2026-05-23T00:00:00Z",
      is_pull: false,
    });
    expect("avatar_url" in task.user).toBe(false);

    const pull = await api().getPR("owner", "repo", 7);
    expect(pull.forgeRef).toBe("7");
    expect(pull.number).toBe(7);
    expect(pull.head).toEqual({
      ref: "feature",
      sha: "abc123",
      repo: { full_name: "owner/repo", clone_url: "https://github.com/owner/repo.git" },
    });
    expect("label" in pull.head).toBe(false);
  });

  test("uses GithubAppAuth token source when provided", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      urls.push(String(url));
      expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBe("Bearer ghs_from_auth");
      return Response.json({
        name: "repo",
        full_name: "owner/repo",
        html_url: "https://github.com/owner/repo",
        clone_url: "https://github.com/owner/repo.git",
        default_branch: "main",
        owner: { login: "owner" },
      });
    }) as unknown as typeof fetch;

    const client = new GithubAPI({
      auth: { getInstallationToken: async () => "ghs_from_auth" },
    });
    const repo = await client.getRepo("owner", "repo");
    expect(repo.full_name).toBe("owner/repo");
    expect(urls[0]).toBe(`${GITHUB_API_URL}/repos/owner/repo`);
  });

  test("REST and git credentials request the token for that owner/repo", async () => {
    const targets: unknown[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      if (String(url).includes("/graphql")) {
        return Response.json({ data: { viewer: { login: "kirmanak-jumi[bot]", databaseId: 7 } } });
      }
      return Response.json({
        name: "jumi",
        full_name: "kirmanak/jumi",
        html_url: "https://github.com/kirmanak/jumi",
        clone_url: "https://github.com/kirmanak/jumi.git",
        default_branch: "main",
        owner: { login: "kirmanak" },
      });
    }) as unknown as typeof fetch;

    const client = new GithubAPI({
      auth: {
        getInstallationToken: async (target) => {
          targets.push(target);
          return "ghs_from_auth";
        },
        refreshInstallationToken: async (target) => {
          targets.push({ refresh: true, ...target });
          return "ghs_fresh";
        },
      },
    });
    await client.getRepo("kirmanak", "jumi");
    const creds = await client.resolveGitCredentials({ owner: "kirmanak", repo: "jumi" });
    expect(targets).toEqual([
      { owner: "kirmanak", repo: "jumi" },
      { refresh: true, owner: "kirmanak", repo: "jumi" },
      { owner: "kirmanak", repo: "jumi" },
    ]);
    expect(creds.token).toBe("ghs_fresh");
  });

  test("gitIdentity uses viewer login and databaseId for the noreply email", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes("/graphql")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
        expect(body.query).toContain("databaseId");
        return Response.json({ data: { viewer: { login: "kirmanak-jumi[bot]", databaseId: 198765 } } });
      }
      return Response.json({});
    }) as unknown as typeof fetch;

    const identity = await api().gitIdentity();
    expect(identity).toEqual({
      name: "kirmanak-jumi[bot]",
      email: "198765+kirmanak-jumi[bot]@users.noreply.github.com",
    });
  });

  test("resolveGitCredentials refreshes the installation token and embeds x-access-token", async () => {
    let refreshes = 0;
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      if (String(url).includes("/graphql")) {
        return Response.json({ data: { viewer: { login: "kirmanak-jumi[bot]", databaseId: 42 } } });
      }
      return Response.json({});
    }) as unknown as typeof fetch;

    const client = new GithubAPI({
      auth: {
        getInstallationToken: async () => "ghs_cached",
        refreshInstallationToken: async () => {
          refreshes += 1;
          return "ghs_fresh";
        },
      },
    });
    const creds = await client.resolveGitCredentials();
    expect(refreshes).toBe(1);
    expect(creds).toEqual({
      username: "x-access-token",
      token: "ghs_fresh",
      embedTokenInUrl: true,
      authorName: "kirmanak-jumi[bot]",
      authorEmail: "42+kirmanak-jumi[bot]@users.noreply.github.com",
    });
  });

  test("getIssue forwards a caller abort signal to fetch", async () => {
    let seen: AbortSignal | null | undefined;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      seen = init?.signal;
      return Response.json({
        number: 7,
        title: "Fix the thing",
        state: "open",
        html_url: "https://github.com/owner/repo/issues/7",
        user: { login: "alice" },
      });
    }) as unknown as typeof fetch;

    const controller = new AbortController();
    const task = await api().getIssue("owner", "repo", 7, controller.signal);
    expect(task.number).toBe(7);
    expect(seen).toBe(controller.signal);
  });

  test("getIssue forwards a caller abort signal to a hanging App token mint and rejects on abort", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    let seen: AbortSignal | null | undefined;
    let started!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const client = new GithubAPI({
      auth: new GithubAppAuth({
        appId: "Iv1.0123456789abcdef",
        privateKey,
        installationId: "456",
        fetchImpl: (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            seen = init?.signal;
            started();
            if (init?.signal?.aborted) {
              reject(init.signal.reason);
              return;
            }
            init?.signal?.addEventListener("abort", () =>
              reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"))
            );
          }),
      }),
    });

    const controller = new AbortController();
    const pending = client.getIssue("owner", "repo", 7, controller.signal);
    await fetchStarted;
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    expect(seen).toBe(controller.signal);
  });

  test("gets collaborator permission for write gating", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return Response.json({ permission: "write", role_name: "write", user: { login: "alice" } });
    }) as unknown as typeof fetch;

    const client = new GithubAPI({ token: "ghs_test" });
    const info = await client.getCollaboratorPermission("owner", "repo", "alice");

    expect(info.permission).toBe("write");
    expect(urls[0]).toContain("/repos/owner/repo/collaborators/alice/permission");
  });
});

describe("checkRunState", () => {
  test("maps GitHub Actions conclusions", () => {
    expect(checkRunState("in_progress", null)).toBe("pending");
    expect(checkRunState("queued", null)).toBe("pending");
    expect(checkRunState("completed", "failure")).toBe("failure");
    expect(checkRunState("completed", "timed_out")).toBe("failure");
    expect(checkRunState("completed", "startup_failure")).toBe("failure");
    expect(checkRunState("completed", "action_required")).toBe("pending");
    expect(checkRunState("completed", "skipped")).toBe("success");
    expect(checkRunState("completed", "success")).toBe("success");
    expect(checkRunState("completed", "cancelled")).toBe("success");
    expect(toCheckFromCheckRun({ id: 4, name: "checks", status: "completed", conclusion: "failure" })).toMatchObject({
      context: "checks",
      status: "failure",
      jobId: 4,
    });
  });
});

describe("GithubAPI automerge gate", () => {
  const prJson = {
    number: 7,
    title: "Jumi",
    body: "",
    state: "open",
    html_url: "https://github.com/owner/repo/pull/7",
    user: { login: "jumi" },
    node_id: "PR_node_7",
    head: { ref: "jumi/issue-1-x", sha: "abc123" },
    base: { ref: "main", sha: "def456" },
    created_at: "2026-05-23T00:00:00Z",
    updated_at: "2026-05-23T00:00:00Z",
  };

  test("treats an already-enabled schedule as success (enabled-first wording)", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      if (String(url).includes("/pulls/7")) return Response.json(prJson);
      return Response.json({ errors: [{ message: "Auto-merge already enabled" }] });
    }) as unknown as typeof fetch;

    await api().scheduleAutoMerge("owner", "repo", 7, { mergeMethod: "MERGE" });
  });

  test("still throws other enable failures", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      if (String(url).includes("/pulls/7")) return Response.json(prJson);
      return Response.json({ errors: [{ message: "Auto merge is not allowed for this repository" }] });
    }) as unknown as typeof fetch;

    await expect(api().scheduleAutoMerge("owner", "repo", 7, { mergeMethod: "MERGE" })).rejects.toThrow(
      "not allowed for this repository"
    );
  });

  test("reads required checks from branch rules when classic protection 404s", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const target = String(url);
      if (target.includes("/protection/required_status_checks")) {
        return new Response("Branch not protected", { status: 404 });
      }
      if (target.includes("/rules/branches/")) {
        return Response.json([
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: [{ context: "jumi/opencode-review" }],
              strict_required_status_checks_policy: true,
            },
          },
        ]);
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const branch = await api().getBranch("owner", "repo", "main");
    expect(branch.enableStatusCheck).toBe(true);
    expect(branch.requiredContexts).toContain("jumi/opencode-review");
    expect(branch.strict).toBe(true);
  });

  test("ruleset strict policy with zero checks stays off", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const target = String(url);
      if (target.includes("/protection/required_status_checks")) {
        return new Response("Branch not protected", { status: 404 });
      }
      if (target.includes("/rules/branches/")) {
        return Response.json([
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: [],
              strict_required_status_checks_policy: true,
            },
          },
        ]);
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const branch = await api().getBranch("owner", "repo", "main");
    expect(branch.enableStatusCheck).toBe(false);
    expect(branch.requiredContexts).toEqual([]);
    expect(branch.strict).toBe(false);
  });

  test("classic protection strict flag passes through", async () => {
    for (const strict of [true, false]) {
      globalThis.fetch = (async () => Response.json({ strict, contexts: ["ci"] })) as unknown as typeof fetch;
      const branch = await api().getBranch("owner", "repo", "main");
      expect(branch.strict).toBe(strict);
      expect(branch.enableStatusCheck).toBe(true);
      expect(branch.requiredContexts).toEqual(["ci"]);
    }
  });

  test("reports no required checks when readable rules list none", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const target = String(url);
      if (target.includes("/protection/required_status_checks")) {
        return new Response("Branch not protected", { status: 404 });
      }
      if (target.includes("/rules/branches/")) {
        return Response.json([{ type: "pull_request", parameters: {} }]);
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const branch = await api().getBranch("owner", "repo", "main");
    expect(branch.enableStatusCheck).toBe(false);
    expect(branch.requiredContexts).toEqual([]);
  });

  test("reads required checks from branch rules when classic protection 403s without Administration", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const target = String(url);
      if (target.includes("/protection/required_status_checks")) {
        return new Response('{"message":"Resource not accessible by integration"}', { status: 403 });
      }
      if (target.includes("/rules/branches/")) {
        return Response.json([
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: [
                { context: "jumi/opencode-review" },
                { context: "checks" },
                { context: "image-build" },
                { context: "worker-image-build" },
              ],
            },
          },
        ]);
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const branch = await api().getBranch("owner", "repo", "main");
    expect(branch.enableStatusCheck).toBe(true);
    expect(branch.requiredContexts).toEqual(["jumi/opencode-review", "checks", "image-build", "worker-image-build"]);
    // No strict policy in the rules payload: strictness stays off, not unknown.
    expect(branch.strict).toBe(false);
  });

  test("throws when classic 403s and branch rules are unreadable", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const target = String(url);
      if (target.includes("/protection/required_status_checks")) {
        return new Response('{"message":"Resource not accessible by integration"}', { status: 403 });
      }
      return new Response("nope", { status: 403 });
    }) as unknown as typeof fetch;

    await expect(api().getBranch("owner", "repo", "main")).rejects.toThrow("→ 403");
  });

  test("throws when neither classic nor rules are readable", async () => {
    globalThis.fetch = (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;

    await expect(api().getBranch("owner", "repo", "main")).rejects.toThrow("→ 404");
  });
});

describe("GithubAPI repository settings file", () => {
  test("reads the settings file at a ref and decodes base64", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return Response.json({
        type: "file",
        name: ".jumi.yml",
        content: Buffer.from("automerge: true\n", "utf8").toString("base64"),
        encoding: "base64",
      });
    }) as unknown as typeof fetch;

    await expect(api().getRepoFile("owner", "repo", ".jumi.yml", "abc123")).resolves.toEqual({
      found: true,
      content: "automerge: true\n",
    });
    expect(urls[0]).toContain("/repos/owner/repo/contents/.jumi.yml?ref=abc123");
  });

  test("treats a missing file and a directory as not found", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      if (String(url).includes("ref=missing")) return new Response("not found", { status: 404 });
      return Response.json([{ type: "dir", name: ".jumi.yml" }]);
    }) as unknown as typeof fetch;

    await expect(api().getRepoFile("owner", "repo", ".jumi.yml", "missing")).resolves.toEqual({ found: false });
    await expect(api().getRepoFile("owner", "repo", ".jumi.yml", "abc123")).resolves.toEqual({ found: false });
  });
});

describe("GithubAPI cancelAutoMerge", () => {
  const prJson = {
    number: 7,
    title: "Jumi",
    body: "",
    state: "open",
    html_url: "https://github.com/owner/repo/pull/7",
    user: { login: "jumi" },
    node_id: "PR_node_7",
    head: { ref: "jumi/issue-1-x", sha: "abc123" },
    base: { ref: "main", sha: "def456" },
    created_at: "2026-05-23T00:00:00Z",
    updated_at: "2026-05-23T00:00:00Z",
  };

  test("disables auto-merge through the pull request node id", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string | undefined });
      if (String(url).includes("/pulls/7")) return Response.json(prJson);
      return Response.json({ data: { disablePullRequestAutoMerge: { pullRequest: { id: "PR_node_7" } } } });
    }) as unknown as typeof fetch;

    await expect(api().cancelAutoMerge("owner", "repo", 7)).resolves.toBe(true);
    const graphql = requests.find((request) => request.url.endsWith("/graphql"));
    expect(graphql?.method).toBe("POST");
    expect(graphql?.body).toContain("disablePullRequestAutoMerge");
    expect(graphql?.body).toContain("PR_node_7");
  });

  test("treats an already-disabled schedule as false", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      if (String(url).includes("/pulls/7")) return Response.json(prJson);
      return Response.json({ errors: [{ message: "Auto-merge is not enabled for this pull request" }] });
    }) as unknown as typeof fetch;

    await expect(api().cancelAutoMerge("owner", "repo", 7)).resolves.toBe(false);
  });
});

describe("GithubAPI getBranchHeadSha (#1035)", () => {
  test("reads commit.sha from /branches/{b} and never the protection endpoints", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return Response.json({ name: "main", commit: { sha: " abc123 " } });
    }) as unknown as typeof fetch;
    expect(await api().getBranchHeadSha("owner", "repo", "feat/x")).toBe("abc123");
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(/\/repos\/owner\/repo\/branches\/feat%2Fx$/);
  });

  test("throws on 404 and on a missing or empty sha", async () => {
    globalThis.fetch = (async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch;
    await expect(api().getBranchHeadSha("owner", "repo", "main")).rejects.toThrow("404");
    for (const body of [{ name: "main" }, { commit: {} }, { commit: { sha: "  " } }]) {
      globalThis.fetch = (async () => Response.json(body)) as unknown as typeof fetch;
      await expect(api().getBranchHeadSha("owner", "repo", "main")).rejects.toThrow("no head commit sha");
    }
  });
});
