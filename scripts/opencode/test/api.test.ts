import { afterEach, describe, expect, test } from "bun:test";
import { GiteaAPI, toInlineComment, toPullReview } from "../src/api.ts";
import { stickyFailureDetail } from "../src/sticky_failure.ts";
import { makeUser } from "./fixtures.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("GiteaAPI", () => {
  test("sends auth headers, encodes repo paths, and paginates", async () => {
    const urls: string[] = [];
    const methods: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      urls.push(String(url));
      methods.push(init?.method ?? "GET");
      expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBe("token token-1");
      if (String(url).includes("page=1"))
        return Response.json(Array.from({ length: 50 }, () => ({ filename: "a.ts" })));
      if (String(url).includes("page=2")) return Response.json([]);
      return Response.json({ id: 1 });
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test/", "token-1");
    await api.getPRFiles("owner name", "repo/name", 7);

    expect(methods).toEqual(["GET", "GET"]);
    expect(urls[0]).toContain("/repos/owner%20name/repo%2Fname/pulls/7/files?limit=50&page=1");
    expect(urls[1]).toContain("&page=2");
  });

  test("getPRFiles preserves previous_filename on a Gitea rename payload with all three fields", async () => {
    globalThis.fetch = (async () =>
      Response.json([
        {
          filename: "renamed.yml",
          previous_filename: ".jumi.yml",
          status: "renamed",
          additions: 0,
          deletions: 0,
          changes: 0,
        },
        { filename: "dest.yml", status: "renamed", additions: 0, deletions: 0, changes: 0 },
        { filename: "src/app.ts", status: "modified", additions: 1, deletions: 1, changes: 2 },
        { filename: "blank.yml", previous_filename: " ", status: "renamed", additions: 0, deletions: 0, changes: 0 },
        { filename: "num.yml", previous_filename: 42, status: "renamed", additions: 0, deletions: 0, changes: 0 },
      ])) as unknown as typeof fetch;
    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    const files = await api.getPRFiles("owner", "repo", 7);
    expect(files[0]).toEqual(
      expect.objectContaining({ filename: "renamed.yml", previous_filename: ".jumi.yml", status: "renamed" })
    );
    expect(files[1]?.previous_filename).toBeUndefined();
    expect(files[1] && "previous_filename" in files[1]).toBe(false);
    // Ordinary edits keep the review-list shape and need no source path.
    expect(files[2]).toEqual(
      expect.objectContaining({ filename: "src/app.ts", status: "modified", additions: 1, deletions: 1, changes: 2 })
    );
    expect(files[3]?.previous_filename).toBeUndefined();
    expect(files[4]?.previous_filename).toBeUndefined();
  });

  test("creates and updates issue comments", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string | undefined });
      return Response.json({ id: 9, body: "ok", user: { login: "jumi" } });
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await api.createIssueComment("owner", "repo", 7, "new body");
    await api.updateIssueComment("owner", "repo", 9, "updated body");
    await api.createCommitStatus("owner", "repo", "sha/1", {
      state: "pending",
      context: "jumi/opencode-review",
      description: "running",
    });

    expect(requests[0]).toEqual({
      url: "https://gitea.example.test/api/v1/repos/owner/repo/issues/7/comments",
      method: "POST",
      body: JSON.stringify({ body: "new body" }),
    });
    expect(requests[1]).toEqual({
      url: "https://gitea.example.test/api/v1/repos/owner/repo/issues/comments/9",
      method: "PATCH",
      body: JSON.stringify({ body: "updated body" }),
    });
    expect(requests[2]).toEqual({
      url: "https://gitea.example.test/api/v1/repos/owner/repo/statuses/sha%2F1",
      method: "POST",
      body: JSON.stringify({ state: "pending", context: "jumi/opencode-review", description: "running" }),
    });
  });

  test("toPullReview maps the parent review commit_id", () => {
    expect(
      toPullReview({
        id: 9,
        commit_id: "headsha",
        state: "COMMENT",
        user: makeUser({ login: "jumi" }),
      }).commit_id
    ).toBe("headsha");
  });

  test("toPullReview maps Gitea's dismissed boolean while state stays REQUEST_CHANGES", () => {
    expect(
      toPullReview({
        id: 9,
        state: "REQUEST_CHANGES",
        dismissed: true,
        user: makeUser({ login: "jumi" }),
      })
    ).toMatchObject({ state: "REQUEST_CHANGES", dismissed: true });
    expect(
      toPullReview({
        id: 10,
        state: "REQUEST_CHANGES",
        user: makeUser({ login: "jumi" }),
      }).dismissed
    ).toBe(false);
  });

  test("toInlineComment prefers new_position then line then position", () => {
    const base = {
      id: 1,
      body: "a",
      user: makeUser({ login: "jumi" }),
      created_at: "",
      updated_at: "",
      path: "src/foo.ts",
    };
    expect(toInlineComment({ ...base, new_position: 9, line: 8, position: 7 }).new_position).toBe(9);
    expect(toInlineComment({ ...base, line: 8, position: 7 }).new_position).toBe(8);
    expect(toInlineComment({ ...base, position: 7 }).new_position).toBe(7);
    expect(toInlineComment({ ...base, resolver: makeUser({ login: "jumi" }) }).resolved).toBe(true);
    expect(toInlineComment({ ...base, resolved: true }).resolved).toBe(true);
    expect(toInlineComment(base).resolved).toBe(false);
  });

  test("creates a pull review with inline comments", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string | undefined });
      return Response.json({ id: 3 });
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await api.createPullReview("owner", "repo", 7, {
      commit_id: "abc",
      event: "COMMENT",
      comments: [{ path: "src/foo.ts", new_position: 12, body: "🔴 bug: null deref." }],
    });
    expect(requests[0]).toEqual({
      url: "https://gitea.example.test/api/v1/repos/owner/repo/pulls/7/reviews",
      method: "POST",
      body: JSON.stringify({
        commit_id: "abc",
        event: "COMMENT",
        comments: [{ path: "src/foo.ts", new_position: 12, body: "🔴 bug: null deref." }],
      }),
    });
  });

  test("submits a pending pull review as COMMENT", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string | undefined });
      return Response.json({ id: 99 });
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await api.submitPullReview("owner", "repo", 7, 99);
    expect(requests[0]).toEqual({
      url: "https://gitea.example.test/api/v1/repos/owner/repo/pulls/7/reviews/99",
      method: "POST",
      body: JSON.stringify({ event: "COMMENT" }),
    });
  });

  test("submits a pending pull review with a body marker", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string | undefined });
      return Response.json({ id: 99 });
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await api.submitPullReview("owner", "repo", 7, 99, "<!-- jumi-review:owner/repo#7 -->");
    expect(requests[0]).toEqual({
      url: "https://gitea.example.test/api/v1/repos/owner/repo/pulls/7/reviews/99",
      method: "POST",
      body: JSON.stringify({ body: "<!-- jumi-review:owner/repo#7 -->", event: "COMMENT" }),
    });
  });

  test("resolves, unresolves, and dismisses pull review comments", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string | undefined });
      return Response.json({ id: 9 });
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await api.resolvePullComment("owner", "repo", 11);
    await api.unresolvePullComment("owner", "repo", 11);
    await api.dismissPullReview("owner", "repo", 7, 9);
    expect(requests).toEqual([
      {
        url: "https://gitea.example.test/api/v1/repos/owner/repo/pulls/comments/11/resolve",
        method: "POST",
        body: JSON.stringify({}),
      },
      {
        url: "https://gitea.example.test/api/v1/repos/owner/repo/pulls/comments/11/unresolve",
        method: "POST",
        body: JSON.stringify({}),
      },
      {
        url: "https://gitea.example.test/api/v1/repos/owner/repo/pulls/7/reviews/9/dismissals",
        method: "POST",
        body: JSON.stringify({ message: "superseded", priors: false }),
      },
    ]);
  });

  test("closes a pull request with state closed", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string | undefined });
      return Response.json({
        id: 100,
        number: 127,
        title: "Fix",
        body: "Fixes #12",
        state: "closed",
        html_url: "https://gitea.example.test/owner/repo/pulls/127",
        user: { login: "jumi" },
        head: { ref: "jumi/issue-12-fix", sha: "abc", repo: { full_name: "owner/repo" }, repo_id: 10 },
        base: { ref: "main", sha: "def" },
        merged: false,
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
      });
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    const pull = await api.closePullRequest("owner", "repo", 127);
    expect(pull.state).toBe("closed");
    expect(pull.merged).toBe(false);
    expect(requests).toEqual([
      {
        url: "https://gitea.example.test/api/v1/repos/owner/repo/pulls/127",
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
        id: 100,
        number: 127,
        title: "Fix",
        body: "new body",
        state: "open",
        html_url: "https://gitea.example.test/owner/repo/pulls/127",
        user: { login: "jumi" },
        head: { ref: "jumi/issue-12-fix", sha: "abc", repo: { full_name: "owner/repo" }, repo_id: 10 },
        base: { ref: "main", sha: "def" },
        merged: false,
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
      });
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    const pull = await api.updatePullRequestBody("owner", "repo", 127, "new body");
    expect(pull.body).toBe("new body");
    expect(requests).toEqual([
      {
        url: "https://gitea.example.test/api/v1/repos/owner/repo/pulls/127",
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
        id: 100,
        number: 127,
        title: "New title",
        body: "body",
        state: "open",
        html_url: "https://gitea.example.test/owner/repo/pulls/127",
        user: { login: "jumi" },
        head: { ref: "jumi/issue-12-fix", sha: "abc", repo: { full_name: "owner/repo" }, repo_id: 10 },
        base: { ref: "main", sha: "def" },
        merged: false,
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
      });
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    const pull = await api.updatePullRequestTitle("owner", "repo", 127, "New title");
    expect(pull.title).toBe("New title");
    expect(requests).toEqual([
      {
        url: "https://gitea.example.test/api/v1/repos/owner/repo/pulls/127",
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

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await expect(
      api.findStickyIssueComment("owner", "repo", 7, "jumi", "<!-- jumi-review:owner/repo#7 -->")
    ).resolves.toEqual({ id: 2, body: "<!-- jumi-review:owner/repo#7 -->\nold" });
    expect(urls[0]).toContain("/issues/7/comments?limit=50&page=1");
  });

  test("findStickyIssueComment returns undefined when sticky is missing", async () => {
    globalThis.fetch = (async () =>
      Response.json([{ id: 1, body: "noise", user: { login: "tapio" } }])) as unknown as typeof fetch;
    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await expect(
      api.findStickyIssueComment("owner", "repo", 7, "jumi", "<!-- jumi-review:owner/repo#7 -->")
    ).resolves.toBeUndefined();
  });

  test("findStickyIssueComment matches the bot login case-insensitively", async () => {
    globalThis.fetch = (async () =>
      Response.json([
        { id: 1, body: "<!-- jumi-review:owner/repo#7 -->\nforeign", user: { login: "tapio" } },
        { id: 2, body: "<!-- jumi-review:owner/repo#7 -->\nold", user: { login: "Jumi" } },
      ])) as unknown as typeof fetch;
    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await expect(
      api.findStickyIssueComment("owner", "repo", 7, "JUMI", "<!-- jumi-review:owner/repo#7 -->")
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

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await api.listIssueComments("owner", "repo", 7);

    expect(urls[0]).toContain("/issues/7/comments?limit=50&page=1");
    expect(urls[1]).toContain("/issues/7/comments?limit=50&page=2");
  });

  test("lists issue dependencies and blocks with paging and cross-repo rows", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      if (String(url).includes("/dependencies")) {
        return Response.json([
          {
            number: 196,
            title: "one",
            body: "",
            state: "open",
            html_url: "https://gitea.example.test/owner/repo/issues/196",
            user: { login: "alice" },
            updated_at: "2026-05-23T00:00:00Z",
            created_at: "2026-05-23T00:00:00Z",
            repository: { full_name: "owner/other", name: "other", owner: "owner" },
          },
        ]);
      }
      if (String(url).includes("/blocks")) {
        return Response.json([
          {
            number: 206,
            title: "two",
            body: "",
            state: "open",
            html_url: "https://gitea.example.test/owner/repo/issues/206",
            user: { login: "alice" },
            updated_at: "2026-05-23T00:00:00Z",
            created_at: "2026-05-23T00:00:00Z",
          },
        ]);
      }
      return Response.json([]);
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    const deps = await api.listIssueDependencies("owner", "repo", 206);
    const blocks = await api.listIssueBlocks("owner", "repo", 196);
    expect(deps).toEqual([expect.objectContaining({ owner: "owner", repo: "other", number: 196, state: "open" })]);
    expect(blocks).toEqual([expect.objectContaining({ owner: "owner", repo: "repo", number: 206 })]);
    expect(urls[0]).toContain("/issues/206/dependencies?limit=50&page=1");
    expect(urls[1]).toContain("/issues/196/blocks?limit=50&page=1");
  });

  test("surfaces 404 on issue dependencies and blocks as unknown instead of empty", async () => {
    globalThis.fetch = (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch;
    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await expect(api.listIssueDependencies("owner", "repo", 206)).rejects.toThrow("404");
    await expect(api.listIssueBlocks("owner", "repo", 196)).rejects.toThrow("404");
  });

  test("lists one page of repo issues with assigned_by", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return Response.json([
        {
          number: 196,
          title: "one",
          body: "",
          state: "open",
          html_url: "https://gitea.example.test/owner/repo/issues/196",
          user: { login: "alice" },
          assignee: { login: "jumi" },
          updated_at: "2026-05-23T00:00:00Z",
          created_at: "2026-05-23T00:00:00Z",
        },
      ]);
    }) as unknown as typeof fetch;
    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    const issues = await api.listRepoIssues("owner", "repo", { state: "open", type: "issues", assignedBy: "jumi" });
    expect(issues).toEqual([expect.objectContaining({ owner: "owner", repo: "repo", number: 196 })]);
    expect(urls[0]).toContain("/issues?state=open&type=issues&assigned_by=jumi&limit=50&page=1");
  });

  test("creates an issue dependency", async () => {
    const requests: Array<{ url: string; method: string; body: string | undefined }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string | undefined });
      return Response.json({ number: 12 }, { status: 201 });
    }) as unknown as typeof fetch;
    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await api.createIssueDependency("owner", "repo", 12, { owner: "owner", repo: "repo", number: 196 });
    expect(requests[0]).toEqual({
      url: "https://gitea.example.test/api/v1/repos/owner/repo/issues/12/dependencies",
      method: "POST",
      body: JSON.stringify({ index: 196, owner: "owner", repo: "repo" }),
    });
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

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await api.listPullReviews("owner", "repo", 7);

    expect(urls[0]).toContain("/pulls/7/reviews?limit=50&page=1");
    expect(urls[1]).toContain("/pulls/7/reviews?limit=50&page=2");
  });

  test("listPullReviewComments does not request /pulls/{index}/comments", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return Response.json([]);
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await expect(api.listPullReviewComments("owner", "repo", 7)).resolves.toEqual([]);
    expect(urls.some((url) => /\/pulls\/7\/comments(?:\?|$)/.test(url))).toBe(false);
  });

  test("listPullReviewComments fetches comments per review id", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      urls.push(href);
      if (href.includes("/pulls/7/reviews?") && href.includes("page=1")) {
        return Response.json([{ id: 9 }, { id: 10 }]);
      }
      if (href.includes("/pulls/7/reviews/9/comments")) {
        return Response.json([{ id: 101, body: "a", path: "src/foo.ts", position: 12, commit_id: "oldsha" }]);
      }
      if (href.includes("/pulls/7/reviews/10/comments")) {
        return Response.json([{ id: 102, body: "b", path: "src/bar.ts", line: 40, position: 3, commit_id: "headsha" }]);
      }
      return Response.json([]);
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    const comments = await api.listPullReviewComments("owner", "repo", 7);
    expect(comments.map((comment) => comment.id)).toEqual([101, 102]);
    expect(comments.map((comment) => comment.new_position)).toEqual([12, 40]);
    expect(comments.map((comment) => comment.commit_id)).toEqual(["oldsha", "headsha"]);
    expect(comments.map((comment) => comment.pull_request_review_id)).toEqual([9, 10]);
    expect(urls.some((url) => url.includes("/pulls/7/reviews/9/comments?limit=50&page=1"))).toBe(true);
    expect(urls.some((url) => url.includes("/pulls/7/reviews/10/comments?limit=50&page=1"))).toBe(true);
    expect(urls.some((url) => /\/pulls\/7\/comments(?:\?|$)/.test(url))).toBe(false);
  });

  test("listPullReviewComments makes no nested GETs when reviews are empty", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return Response.json([]);
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await expect(api.listPullReviewComments("owner", "repo", 7)).resolves.toEqual([]);
    expect(urls).toEqual(["https://gitea.example.test/api/v1/repos/owner/repo/pulls/7/reviews?limit=50&page=1"]);
  });

  test("listPullReviewComments skips a review whose nested comments 404", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      if (href.includes("/pulls/7/reviews?") && href.includes("page=1")) {
        return Response.json([{ id: 9 }, { id: 10 }]);
      }
      if (href.includes("/pulls/7/reviews/9/comments")) {
        return new Response("not found", { status: 404 });
      }
      if (href.includes("/pulls/7/reviews/10/comments")) {
        return Response.json([{ id: 102, body: "kept" }]);
      }
      return Response.json([]);
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    const comments = await api.listPullReviewComments("owner", "repo", 7);
    expect(comments.map((comment) => comment.id)).toEqual([102]);
    expect(comments.map((comment) => comment.body)).toEqual(["kept"]);
  });

  test("listPullReviewComments reuses a pre-fetched multi-page review list exactly once", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      urls.push(href);
      if (href.includes("/pulls/7/reviews?")) {
        if (href.includes("page=1")) {
          return Response.json(Array.from({ length: 50 }, (_, i) => ({ id: i + 1 })));
        }
        if (href.includes("page=2")) {
          return Response.json([{ id: 51 }, { id: "oops" }, { id: 52 }]);
        }
        return Response.json([]);
      }
      const nested = href.match(/\/pulls\/7\/reviews\/(\d+)\/comments/);
      if (nested) {
        const reviewId = Number(nested[1]);
        return Response.json([{ id: reviewId * 10, body: `c${reviewId}` }]);
      }
      return Response.json([]);
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    const reviews = await api.listPullReviews("owner", "repo", 7);
    expect(reviews).toHaveLength(53);
    const reviewListUrls = () => urls.filter((url) => url.includes("/pulls/7/reviews?"));
    expect(reviewListUrls()).toHaveLength(2);

    const reused = await api.listPullReviewComments("owner", "repo", 7, reviews);
    // No additional review-list pages for the reused read.
    expect(reviewListUrls()).toHaveLength(2);
    // Numeric ids in order; the non-numeric id is skipped without a nested GET.
    expect(reused.map((comment) => comment.id)).toEqual([
      ...Array.from({ length: 50 }, (_, i) => (i + 1) * 10),
      510,
      520,
    ]);
    expect(reused.map((comment) => comment.pull_request_review_id)).toEqual([
      ...Array.from({ length: 50 }, (_, i) => i + 1),
      51,
      52,
    ]);
    expect(urls.some((url) => url.includes("/reviews/oops/"))).toBe(false);

    // The reused result equals a fresh read in order.
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      if (href.includes("/pulls/7/reviews?")) {
        if (href.includes("page=1")) {
          return Response.json(Array.from({ length: 50 }, (_, i) => ({ id: i + 1 })));
        }
        if (href.includes("page=2")) {
          return Response.json([{ id: 51 }, { id: "oops" }, { id: 52 }]);
        }
        return Response.json([]);
      }
      const nested = href.match(/\/pulls\/7\/reviews\/(\d+)\/comments/);
      if (nested) {
        const reviewId = Number(nested[1]);
        return Response.json([{ id: reviewId * 10, body: `c${reviewId}` }]);
      }
      return Response.json([]);
    }) as unknown as typeof fetch;
    const fresh = await api.listPullReviewComments("owner", "repo", 7);
    expect(fresh).toEqual(reused);
  });

  test("listPullReviewComments with pre-fetched reviews skips a nested 404", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      urls.push(href);
      if (href.includes("/pulls/7/reviews/9/comments")) {
        return new Response("not found", { status: 404 });
      }
      if (href.includes("/pulls/7/reviews/10/comments")) {
        return Response.json([{ id: 102, body: "kept" }]);
      }
      return Response.json([]);
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    const comments = await api.listPullReviewComments("owner", "repo", 7, [{ id: 9 }, { id: 10 }]);
    expect(comments.map((comment) => comment.id)).toEqual([102]);
    expect(urls.some((url) => url.includes("/pulls/7/reviews?"))).toBe(false);
  });

  test("listPullReviewComments with pre-fetched reviews propagates a non-404 error", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      if (href.includes("/pulls/7/reviews/9/comments")) {
        return new Response("boom", { status: 500 });
      }
      return Response.json([]);
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await expect(api.listPullReviewComments("owner", "repo", 7, [{ id: 9 }])).rejects.toThrow("→ 500");
  });

  test("lists commit statuses and action job logs", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      urls.push(href);
      if (href.includes("/actions/jobs/9/logs")) return new Response("##[error]boom\n", { status: 200 });
      if (href.includes("/actions/runs/3/jobs")) {
        return Response.json({ jobs: [{ id: 9, name: "build" }], total_count: 1 });
      }
      if (href.includes("/actions/runs")) return Response.json({ workflow_runs: [{ id: 3 }], total_count: 1 });
      if (href.includes("/commits/") && href.includes("/statuses")) {
        return Response.json([{ id: 1, context: "build", status: "failure" }]);
      }
      return Response.json({ id: 1 });
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await expect(api.listCommitStatuses("owner", "repo", "sha/1")).resolves.toEqual([
      { id: 1, context: "build", status: "failure" },
    ]);
    await expect(api.listCheckRuns("owner", "repo", "sha/1")).resolves.toEqual([]);
    await expect(api.listActionJobs("owner", "repo", { status: "failure" })).resolves.toEqual([
      { id: 9, name: "build" },
    ]);
    await expect(api.getActionJobLogs("owner", "repo", 9)).resolves.toBe("##[error]boom\n");
    expect(urls[0]).toContain("/commits/sha%2F1/statuses");
    expect(urls[1]).toContain("/actions/runs?limit=50&page=1");
    expect(urls[1]).not.toContain("status=");
    expect(urls[2]).toContain("/actions/runs/3/jobs?limit=50&page=1&status=failure");
    expect(urls[3]).toContain("/actions/jobs/9/logs");
  });

  test("finds a head's jobs in a repo with more jobs than one paged list holds", async () => {
    const sha = "ab7d072c232eaac78c475e5647d98a12ece5504c";
    // Observed on a live Gitea: /actions/jobs is oldest-first and ignores both order and head_sha.
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const { pathname, searchParams } = new URL(String(url));
      if (pathname.endsWith("/actions/jobs")) {
        const page = Number(searchParams.get("page"));
        return Response.json({
          total_count: 3823,
          jobs: Array.from({ length: 50 }, (_, i) => ({ id: (page - 1) * 50 + i + 1, name: "old", head_sha: "ffff" })),
        });
      }
      if (pathname.endsWith("/actions/runs")) {
        const match = searchParams.get("head_sha") === sha;
        return Response.json({ workflow_runs: match ? [{ id: 41224 }] : [], total_count: match ? 1 : 0 });
      }
      if (pathname.endsWith("/actions/runs/41224/jobs")) {
        return Response.json({ jobs: [{ id: 91889, name: "gate", head_sha: sha }], total_count: 1 });
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await expect(api.listActionJobs("owner", "repo", { headSha: sha })).resolves.toEqual([
      { id: 91889, name: "gate", head_sha: sha },
    ]);
    // Gitea matches head_sha case-sensitively.
    await expect(api.listActionJobs("owner", "repo", { headSha: sha.toUpperCase() })).resolves.toEqual([
      { id: 91889, name: "gate", head_sha: sha },
    ]);
  });

  test("listActionJobs lists every run of a head and drops jobs from another head", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      urls.push(href);
      if (href.includes("/actions/runs/1/jobs")) {
        return Response.json({ jobs: [{ id: 11, name: "build", head_sha: "abc/def" }], total_count: 1 });
      }
      if (href.includes("/actions/runs/2/jobs")) {
        return Response.json({
          jobs: [
            { id: 21, name: "test", head_sha: "abc/def" },
            { id: 22, name: "other", head_sha: "ffff" },
          ],
          total_count: 2,
        });
      }
      return Response.json({ workflow_runs: [{ id: 1 }, { id: 2 }], total_count: 2 });
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await expect(api.listActionJobs("owner", "repo", { headSha: "abc/def" })).resolves.toEqual([
      { id: 11, name: "build", head_sha: "abc/def" },
      { id: 21, name: "test", head_sha: "abc/def" },
    ]);
    expect(urls[0]).toContain("/actions/runs?limit=50&page=1&head_sha=abc%2Fdef");
  });

  test("a status filter reaches the jobs of a run that has not concluded", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      urls.push(href);
      if (href.includes("/actions/runs/3/jobs")) {
        return Response.json({ jobs: [{ id: 9, name: "build", head_sha: "abc" }], total_count: 1 });
      }
      return Response.json({ workflow_runs: [{ id: 3, status: "running" }], total_count: 1 });
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await expect(api.listActionJobs("owner", "repo", { status: "failure", headSha: "abc" })).resolves.toHaveLength(1);
    expect(urls[0]).not.toContain("status=");
    expect(urls[1]).toContain("status=failure");
  });

  test("a run whose jobs cannot be listed throws, even on 404", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      if (String(url).includes("/actions/runs/3/jobs")) return new Response("gone", { status: 404 });
      return Response.json({ workflow_runs: [{ id: 3 }], total_count: 1 });
    }) as unknown as typeof fetch;

    await expect(
      new GiteaAPI("https://gitea.example.test", "token-1").listActionJobs("owner", "repo", { headSha: "abc" })
    ).rejects.toThrow("404");
  });

  test("a disabled Actions unit is an empty job list, not an error", async () => {
    for (const status of [403, 404]) {
      globalThis.fetch = (async () => new Response("unit disabled", { status })) as unknown as typeof fetch;
      await expect(
        new GiteaAPI("https://gitea.example.test", "token-1").listActionJobs("owner", "repo")
      ).resolves.toEqual([]);
    }
  });

  test("an Actions list that might hide a job still throws", async () => {
    globalThis.fetch = (async () =>
      new Response("API rate limit exceeded", { status: 403 })) as unknown as typeof fetch;
    await expect(new GiteaAPI("https://gitea.example.test", "token-1").listActionJobs("owner", "repo")).rejects.toThrow(
      "403"
    );
    globalThis.fetch = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    await expect(new GiteaAPI("https://gitea.example.test", "token-1").listActionJobs("owner", "repo")).rejects.toThrow(
      "500"
    );
  });

  test("listActionJobs throws when total_count exceeds the runs returned", async () => {
    globalThis.fetch = (async () =>
      Response.json({
        workflow_runs: [{ id: 9 }],
        total_count: 51,
      })) as unknown as typeof fetch;

    await expect(new GiteaAPI("https://gitea.example.test", "token-1").listActionJobs("owner", "repo")).rejects.toThrow(
      /runs list is incomplete/
    );
  });

  test("listActionJobs throws when total_count exceeds the jobs of a run", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      if (String(url).includes("/actions/runs/9/jobs")) {
        return Response.json({ jobs: [{ id: 1, name: "build" }], total_count: 2 });
      }
      return Response.json({ workflow_runs: [{ id: 9 }], total_count: 1 });
    }) as unknown as typeof fetch;

    await expect(new GiteaAPI("https://gitea.example.test", "token-1").listActionJobs("owner", "repo")).rejects.toThrow(
      /jobs list is incomplete/
    );
  });

  test("listActionJobs throws when the page cap is still full", async () => {
    let pages = 0;
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      pages += 1;
      const page = Number(new URL(String(url)).searchParams.get("page"));
      return Response.json({
        total_count: 2001,
        workflow_runs: Array.from({ length: 50 }, (_, i) => ({ id: (page - 1) * 50 + i + 1 })),
      });
    }) as unknown as typeof fetch;

    await expect(new GiteaAPI("https://gitea.example.test", "token-1").listActionJobs("owner", "repo")).rejects.toThrow(
      /incomplete/
    );
    expect(pages).toBe(40);
  });

  test("listActionJobs returns every job when total_count fits in the page cap", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      if (!String(url).includes("/actions/runs/9/jobs")) {
        return Response.json({ workflow_runs: [{ id: 9 }], total_count: 1 });
      }
      const page = Number(new URL(String(url)).searchParams.get("page"));
      return Response.json({
        total_count: 2000,
        jobs: Array.from({ length: 50 }, (_, i) => ({ id: (page - 1) * 50 + i + 1, name: "build" })),
      });
    }) as unknown as typeof fetch;

    const jobs = await new GiteaAPI("https://gitea.example.test", "token-1").listActionJobs("owner", "repo");
    expect(jobs).toHaveLength(2000);
    expect(jobs[0]?.id).toBe(1);
    expect(jobs[1999]?.id).toBe(2000);
  });

  test("throws useful errors for non-2xx responses", async () => {
    globalThis.fetch = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;

    await expect(new GiteaAPI("https://gitea.example.test", "token-1").getPR("owner", "repo", 1)).rejects.toThrow(
      "500: nope"
    );
  });

  test("keeps the status, a short body, and scrubs the parent token", async () => {
    const token = "gitea_parent_secret_value";
    globalThis.fetch = (async () =>
      new Response(`denied ${token} ${"y".repeat(400)}`, { status: 502 })) as unknown as typeof fetch;

    const err = await new GiteaAPI(`https://gitea.example.test/${token}`, token).getPR("owner", "repo", 1).then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(err).toBeInstanceOf(Error);
    const message = err instanceof Error ? err.message : "";
    expect(message).toContain("Gitea API GET");
    expect(message).toContain("→ 502:");
    expect(message).toContain("denied");
    expect(message).toContain("https://gitea.example.test/***/api/v1/");
    expect(message).not.toContain(token);
    expect(message.endsWith("…")).toBe(true);
  });

  test("off-host attachment failure scrubs the parent token without sending it", async () => {
    const token = "gitea_parent_secret_value";
    let authorization: string | undefined = "unset";
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
      return new Response(`echo ${token}`, { status: 403 });
    }) as unknown as typeof fetch;

    const err = await new GiteaAPI("https://gitea.example.test", token)
      .downloadAttachmentBytes("https://files.example/a")
      .then(
        () => undefined,
        (caught: unknown) => caught
      );
    expect(authorization).toBeUndefined();
    expect(err).toBeInstanceOf(Error);
    const message = err instanceof Error ? err.message : "";
    expect(message).toContain("Gitea attachment GET");
    expect(message).toContain("→ 403:");
    expect(message).not.toContain(token);
  });

  test("same-host attachment is anonymous without a listed-asset decision", async () => {
    let authorization: string | undefined = "unset";
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
      return new Response(new Uint8Array([1, 2, 3]));
    }) as unknown as typeof fetch;

    const bytes = await new GiteaAPI("https://gitea.example.test", "token-1").downloadAttachmentBytes(
      "https://gitea.example.test/attachments/1"
    );
    expect(authorization).toBeUndefined();
    expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
  });

  test("listed Gitea attachment at the configured origin sends the parent token", async () => {
    let authorization: string | undefined;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
      return new Response(new Uint8Array([1, 2, 3]));
    }) as unknown as typeof fetch;

    const bytes = await new GiteaAPI("https://gitea.example.test:443", "token-1").downloadAttachmentBytes(
      "https://gitea.example.test/attachments/1",
      undefined,
      { listed: true }
    );
    expect(authorization).toBe("token token-1");
    expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
  });

  test("a base URL with a space still suppresses the sticky request string", async () => {
    const token = "gitea_parent_secret_value";
    globalThis.fetch = (async () => new Response(`leaked ${token}`, { status: 500 })) as unknown as typeof fetch;
    const err = await new GiteaAPI("https://gitea.example/proxy path", token).getPR("owner", "repo", 1).then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(stickyFailureDetail(err, [token])).toBe("forge API request failed");
    const message = err instanceof Error ? err.message : "";
    expect(message).toContain("→ 500:");
    expect(message).toContain("proxy path");
    expect(message).not.toContain(token);
  });

  test("maps Gitea JSON to host-agnostic Task and Pull refs", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      if (String(url).includes("/issues/12")) {
        return Response.json({
          id: 200,
          number: 12,
          title: "Fix the thing",
          body: "Please implement this.",
          state: "open",
          html_url: "https://gitea.example.test/owner/repo/issues/12",
          user: { id: 1, login: "alice", full_name: "Alice", email: "a@b.c", avatar_url: "https://x" },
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
        html_url: "https://gitea.example.test/owner/repo/pulls/7",
        user: { login: "alice" },
        head: {
          label: "alice:feature",
          ref: "feature",
          sha: "abc123",
          repo: { full_name: "owner/repo", clone_url: "https://gitea.example.test/owner/repo.git" },
          repo_id: 10,
        },
        base: { ref: "main", sha: "def456" },
        merged: false,
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
      });
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    const task = await api.getIssue("owner", "repo", 12);
    expect(task).toEqual({
      trackerRef: "12",
      number: 12,
      title: "Fix the thing",
      body: "Please implement this.",
      state: "open",
      html_url: "https://gitea.example.test/owner/repo/issues/12",
      user: { login: "alice" },
      assignee: { login: "jumi" },
      assignees: [{ login: "jumi" }],
      updated_at: "2026-05-23T00:00:00Z",
      created_at: "2026-05-23T00:00:00Z",
    });
    expect("avatar_url" in task.user).toBe(false);

    const pull = await api.getPR("owner", "repo", 7);
    expect(pull.forgeRef).toBe("7");
    expect(pull.number).toBe(7);
    expect(pull.head).toEqual({
      ref: "feature",
      sha: "abc123",
      repo: { full_name: "owner/repo", clone_url: "https://gitea.example.test/owner/repo.git" },
    });
    expect("label" in pull.head).toBe(false);
  });

  test("getIssue forwards a caller abort signal to fetch", async () => {
    let seen: AbortSignal | null | undefined;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      seen = init?.signal;
      return Response.json({
        number: 12,
        title: "Fix the thing",
        state: "closed",
        html_url: "https://gitea.example.test/owner/repo/issues/12",
        user: { login: "alice" },
      });
    }) as unknown as typeof fetch;

    const controller = new AbortController();
    const task = await new GiteaAPI("https://gitea.example.test", "token-1").getIssue(
      "owner",
      "repo",
      12,
      controller.signal
    );
    expect(task.number).toBe(12);
    expect(seen).toBe(controller.signal);
  });

  test("gets collaborator permission for write gating", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return Response.json({ permission: "write", role_name: "write", user: makeUser({ login: "alice" }) });
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    const info = await api.getCollaboratorPermission("owner", "repo", "alice");

    expect(info.permission).toBe("write");
    expect(urls[0]).toContain("/repos/owner/repo/collaborators/alice/permission");
  });
});

describe("GiteaAPI repository settings file", () => {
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

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await expect(api.getRepoFile("owner", "repo", ".jumi.yml", "main")).resolves.toEqual({
      found: true,
      content: "automerge: true\n",
    });
    expect(urls[0]).toContain("/repos/owner/repo/contents/.jumi.yml?ref=main");
  });

  test("treats a missing file and a directory as not found", async () => {
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      if (String(url).includes("ref=missing")) return new Response("not found", { status: 404 });
      return Response.json([{ type: "dir", name: ".jumi.yml" }]);
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await expect(api.getRepoFile("owner", "repo", ".jumi.yml", "missing")).resolves.toEqual({ found: false });
    await expect(api.getRepoFile("owner", "repo", ".jumi.yml", "main")).resolves.toEqual({ found: false });
  });
});

describe("GiteaAPI cancelAutoMerge", () => {
  test("resolves true on 204, false on 404, and throws on 403", async () => {
    const requests: Array<{ url: string; method: string }> = [];
    let mode: 204 | 404 | 403 = 204;
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method ?? "GET" });
      return new Response("", { status: mode });
    }) as unknown as typeof fetch;

    const api = new GiteaAPI("https://gitea.example.test", "token-1");
    await expect(api.cancelAutoMerge("owner", "repo", 7)).resolves.toBe(true);
    expect(requests[0]).toEqual({
      url: "https://gitea.example.test/api/v1/repos/owner/repo/pulls/7/merge",
      method: "DELETE",
    });

    mode = 404;
    await expect(api.cancelAutoMerge("owner", "repo", 7)).resolves.toBe(false);

    mode = 403;
    await expect(api.cancelAutoMerge("owner", "repo", 7)).rejects.toThrow("403");
  });
});

describe("GiteaAPI getBranchHeadSha (#1035)", () => {
  const api = () => new GiteaAPI("https://gitea.example.test/", "token-1");
  test("reads commit.id from /branches/{b}", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return Response.json({ name: "main", protected: true, commit: { id: " deadbeef " } });
    }) as unknown as typeof fetch;
    expect(await api().getBranchHeadSha("owner", "repo", "feat/x")).toBe("deadbeef");
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("/repos/owner/repo/branches/feat%2Fx");
  });

  test("throws on 404 and on a missing or empty id", async () => {
    globalThis.fetch = (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch;
    await expect(api().getBranchHeadSha("owner", "repo", "main")).rejects.toThrow("404");
    for (const body of [{ name: "main" }, { commit: {} }, { commit: { id: "" } }]) {
      globalThis.fetch = (async () => Response.json(body)) as unknown as typeof fetch;
      await expect(api().getBranchHeadSha("owner", "repo", "main")).rejects.toThrow("no head commit id");
    }
  });
});

describe("GiteaAPI listOpenPulls on PR-disabled repos (#1250)", () => {
  const api = () => new GiteaAPI("https://gitea.example.test", "token-1");
  const repoBody = {
    name: "repo",
    full_name: "owner/repo",
    html_url: "https://gitea.example.test/owner/repo",
    clone_url: "https://gitea.example.test/owner/repo.git",
    default_branch: "main",
    owner: { login: "owner" },
  };
  const pullBody = (n: number) => ({
    id: n,
    number: n,
    title: `PR ${n}`,
    body: "",
    state: "open",
    html_url: `https://gitea.example.test/owner/repo/pulls/${n}`,
    user: { login: "alice" },
    head: { ref: "feature", sha: "abc", repo: { full_name: "owner/repo" } },
    base: { ref: "main", sha: "def" },
    merged: false,
    created_at: "2026-05-23T00:00:00Z",
    updated_at: "2026-05-23T00:00:00Z",
  });

  test("page-1 404 with a readable repo returns []", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      urls.push(href);
      if (href.includes("/pulls?state=open")) return new Response('{"message":"not found"}', { status: 404 });
      if (href.endsWith("/repos/owner/repo")) return Response.json(repoBody);
      throw new Error(`unexpected fetch ${href}`);
    }) as unknown as typeof fetch;
    await expect(api().listOpenPulls("owner", "repo")).resolves.toEqual([]);
    expect(urls.filter((u) => u.includes("/pulls?state=open"))).toHaveLength(1);
    expect(urls.filter((u) => u.endsWith("/repos/owner/repo"))).toHaveLength(1);
  });

  test("page-1 404 with an unreadable repo rethrows the pulls error", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      urls.push(href);
      if (href.includes("/pulls?state=open")) return new Response('{"message":"pulls not found"}', { status: 404 });
      if (href.endsWith("/repos/owner/repo")) return new Response('{"message":"repo not found"}', { status: 404 });
      throw new Error(`unexpected fetch ${href}`);
    }) as unknown as typeof fetch;
    const err = await api()
      .listOpenPulls("owner", "repo")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("pulls not found");
    expect((err as Error).message).not.toContain("repo not found");
  });

  test.each([401, 403, 500])("pulls %i throws without a repo call", async (status) => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      urls.push(href);
      return new Response("boom", { status });
    }) as unknown as typeof fetch;
    await expect(api().listOpenPulls("owner", "repo")).rejects.toThrow(`→ ${status}`);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("/pulls?state=open");
  });

  test("success paginates with one request per page and no repo call", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      urls.push(href);
      if (href.includes("page=1")) return Response.json(Array.from({ length: 50 }, (_, i) => pullBody(i + 1)));
      if (href.includes("page=2")) return Response.json([]);
      throw new Error(`unexpected fetch ${href}`);
    }) as unknown as typeof fetch;
    const pulls = await api().listOpenPulls("owner", "repo");
    expect(pulls).toHaveLength(50);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("/pulls?state=open");
    expect(urls.every((u) => !u.endsWith("/repos/owner/repo"))).toBe(true);
  });

  test("a later-page 404 stays an error without a repo call", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const href = String(url);
      urls.push(href);
      if (href.includes("page=1")) return Response.json(Array.from({ length: 50 }, (_, i) => pullBody(i + 1)));
      if (href.includes("page=2")) return new Response('{"message":"not found"}', { status: 404 });
      throw new Error(`unexpected fetch ${href}`);
    }) as unknown as typeof fetch;
    await expect(api().listOpenPulls("owner", "repo")).rejects.toThrow("→ 404");
    expect(urls).toHaveLength(2);
    expect(urls.every((u) => !u.endsWith("/repos/owner/repo"))).toBe(true);
  });
});
