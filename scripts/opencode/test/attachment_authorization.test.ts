import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GiteaAPI } from "../src/api.ts";
import { ATTACHMENTS_DIR, ATTACHMENTS_MANIFEST, sha256Hex, stageIssueAttachments } from "../src/attachments.ts";
import { GithubAPI } from "../src/github_api.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

interface RecordedRequest {
  url: string;
  method: string;
  hasAuthorization: boolean;
}

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;

function installFetch(handler: Handler): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers ?? undefined);
    requests.push({
      url: raw,
      method: init?.method ?? "GET",
      hasAuthorization: headers.has("authorization"),
    });
    return handler(new URL(raw), init);
  }) as unknown as typeof fetch;
  return requests;
}

function encoded(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function binaryResponse(text: string, status = 200): Response {
  return new Response(text, { status });
}

function jsonResponse(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

function redirectResponse(location: string, status = 302): Response {
  return new Response(null, { status, headers: { location } });
}

async function withWorkdir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "jumi-attachments-auth-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function giteaAsset(input: {
  id?: number;
  uuid: string;
  name: string;
  size: number;
  browser_download_url?: unknown;
}): Record<string, unknown> {
  const asset: Record<string, unknown> = {
    id: input.id ?? 1,
    uuid: input.uuid,
    name: input.name,
    size: input.size,
    created_at: "2026-01-01T00:00:00Z",
    download_count: 0,
  };
  if (input.browser_download_url !== undefined) asset.browser_download_url = input.browser_download_url;
  return asset;
}

interface GiteaServerConfig {
  assets?: (index: number) => Response | unknown[];
  comments?: (index: number) => Response | unknown[];
  commentAssets?: (commentId: number) => Response | unknown[];
  download?: (url: URL, init?: RequestInit) => Response | Promise<Response>;
}

function answer(result: Response | unknown[]): Response {
  return result instanceof Response ? result : jsonResponse(result);
}

function giteaHandler(config: GiteaServerConfig): Handler {
  return (url, init) => {
    const assets = /^\/api\/v1\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/assets$/.exec(url.pathname);
    if (assets) return answer(config.assets?.(Number(assets[1])) ?? []);
    const commentAssets = /^\/api\/v1\/repos\/[^/]+\/[^/]+\/issues\/comments\/(\d+)\/assets$/.exec(url.pathname);
    if (commentAssets) return answer(config.commentAssets?.(Number(commentAssets[1])) ?? []);
    const comments = /^\/api\/v1\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(url.pathname);
    if (comments) return answer(config.comments?.(Number(comments[1])) ?? []);
    if (config.download) return config.download(url, init);
    return new Response("not found", { status: 404 });
  };
}

function isGiteaApi(url: string): boolean {
  try {
    return new URL(url).pathname.startsWith("/api/v1/");
  } catch {
    return false;
  }
}

async function stagedFile(dir: string, name: string): Promise<Uint8Array> {
  return new Uint8Array(await readFile(join(dir, ATTACHMENTS_DIR, name)));
}

describe("attachment authorization through real adapters", () => {
  test("body-only links on the forge origin stay anonymous, including path and query matches and same-origin redirects", async () => {
    await withWorkdir(async (dir) => {
      const requests = installFetch(
        giteaHandler({
          assets: () => [],
          comments: () => [],
          download: (url) => {
            if (url.pathname === "/attachments/body-path") return binaryResponse("path-body");
            if (url.pathname === "/download" && url.searchParams.get("file") === "/attachments/body-query") {
              return binaryResponse("query-body");
            }
            if (url.pathname === "/attachments/body-redirect") {
              return redirectResponse("/attachments/body-redirect-target");
            }
            if (url.pathname === "/attachments/body-redirect-target") return binaryResponse("redirect-body");
            return new Response("not found", { status: 404 });
          },
        })
      );
      const body =
        "see https://forge.example.test/attachments/body-path and " +
        "https://forge.example.test/download?file=/attachments/body-query and " +
        "https://forge.example.test/attachments/body-redirect";
      const result = await stageIssueAttachments({
        api: new GiteaAPI("https://forge.example.test", "gitea-token"),
        owner: "o",
        repo: "r",
        indexes: [12],
        bodies: [body],
        worktree: dir,
        log: () => undefined,
      });
      const apiRequests = requests.filter((request) => isGiteaApi(request.url));
      const downloads = requests.filter((request) => !isGiteaApi(request.url));
      expect(apiRequests.length).toBeGreaterThan(0);
      expect(apiRequests.every((request) => request.hasAuthorization)).toBe(true);
      expect(downloads.map((request) => request.url)).toEqual([
        "https://forge.example.test/attachments/body-path",
        "https://forge.example.test/download?file=/attachments/body-query",
        "https://forge.example.test/attachments/body-redirect",
        "https://forge.example.test/attachments/body-redirect-target",
      ]);
      expect(downloads.every((request) => !request.hasAuthorization)).toBe(true);
      expect(result.stagedCount).toBe(3);
      expect(result.records.map((record) => record.name).sort()).toEqual(["body-path", "body-redirect", "download"]);
      const digestOf = (recordName: string) => result.records.find((record) => record.name === recordName)?.sha256;
      expect(digestOf("body-path")).toBe(sha256Hex(encoded("path-body")));
      expect(digestOf("body-redirect")).toBe(sha256Hex(encoded("redirect-body")));
      expect(digestOf("download")).toBe(sha256Hex(encoded("query-body")));
      expect(await stagedFile(dir, "body-path")).toEqual(encoded("path-body"));
      expect((await readdir(join(dir, ATTACHMENTS_DIR))).sort()).toEqual(["body-path", "body-redirect", "download"]);
    });
  });

  test("empty and failed lists keep body-only links anonymous", async () => {
    await withWorkdir(async (dir) => {
      const emptyRequests = installFetch(
        giteaHandler({
          assets: () => [],
          comments: () => [],
          download: () => binaryResponse("empty-list-body"),
        })
      );
      const emptyResult = await stageIssueAttachments({
        api: new GiteaAPI("https://forge.example.test", "gitea-token"),
        owner: "o",
        repo: "r",
        indexes: [12],
        bodies: ["https://forge.example.test/attachments/empty-list-body"],
        worktree: dir,
        log: () => undefined,
      });
      expect(emptyResult.stagedCount).toBe(1);
      const emptyDownloads = emptyRequests.filter((request) => !isGiteaApi(request.url));
      expect(emptyDownloads.map((request) => request.hasAuthorization)).toEqual([false]);
    });

    await withWorkdir(async (dir) => {
      const logs: string[] = [];
      const failedRequests = installFetch(
        giteaHandler({
          assets: () => new Response("boom", { status: 500 }),
          comments: () => new Response("boom", { status: 500 }),
          download: () => binaryResponse("failed-list-body"),
        })
      );
      const failedResult = await stageIssueAttachments({
        api: new GiteaAPI("https://forge.example.test", "gitea-token"),
        owner: "o",
        repo: "r",
        indexes: [12],
        bodies: ["https://forge.example.test/attachments/failed-list-body"],
        worktree: dir,
        log: (line) => logs.push(line),
      });
      expect(failedResult.stagedCount).toBe(1);
      expect(logs.some((line) => line.includes("attachments: list o/r#12 failed"))).toBe(true);
      const failedDownloads = failedRequests.filter((request) => !isGiteaApi(request.url));
      expect(failedDownloads.map((request) => request.hasAuthorization)).toEqual([false]);
    });
  });

  test("listed Gitea asset at the configured origin sends authorization with an explicit default port", async () => {
    const scenarios = [
      { configured: "https://forge.example.test:443", fetchUrl: "https://forge.example.test/attachments/listed" },
      { configured: "https://forge.example.test", fetchUrl: "https://forge.example.test:443/attachments/listed" },
    ];
    for (const scenario of scenarios) {
      await withWorkdir(async (dir) => {
        const requests = installFetch(
          giteaHandler({
            assets: () => [
              giteaAsset({
                id: 1,
                uuid: "listed-uuid",
                name: "listed.txt",
                size: 11,
                browser_download_url: scenario.fetchUrl,
              }),
            ],
            comments: () => [],
            download: () => binaryResponse("listed-data"),
          })
        );
        const result = await stageIssueAttachments({
          api: new GiteaAPI(scenario.configured, "gitea-token"),
          owner: "o",
          repo: "r",
          indexes: [12],
          bodies: [`verbatim ${scenario.fetchUrl} mention`],
          worktree: dir,
          log: () => undefined,
        });
        const downloads = requests.filter((request) => !isGiteaApi(request.url));
        expect(downloads.map((request) => request.url)).toEqual([scenario.fetchUrl]);
        expect(downloads[0]!.hasAuthorization).toBe(true);
        expect(result.stagedCount).toBe(1);
        expect(result.records.length).toBe(1);
        const record = result.records[0]!;
        expect(record.name).toBe("listed.txt");
        expect(record.url).toBe(scenario.fetchUrl);
        expect(record.sha256).toBe(sha256Hex(encoded("listed-data")));
        expect(await stagedFile(dir, "listed.txt")).toEqual(encoded("listed-data"));
        expect(await readdir(join(dir, ATTACHMENTS_DIR))).toEqual(["listed.txt"]);
      });
    }
  });

  test("a listed Gitea URL at a different scheme, host or effective port stays anonymous", async () => {
    await withWorkdir(async (dir) => {
      const assets = [
        giteaAsset({
          id: 1,
          uuid: "scheme",
          name: "scheme.txt",
          size: 3,
          browser_download_url: "http://forge.example.test/attachments/scheme",
        }),
        giteaAsset({
          id: 2,
          uuid: "host",
          name: "host.txt",
          size: 3,
          browser_download_url: "https://other.example.test/attachments/host",
        }),
        giteaAsset({
          id: 3,
          uuid: "port",
          name: "port.txt",
          size: 3,
          browser_download_url: "https://forge.example.test:8443/attachments/port",
        }),
      ];
      const requests = installFetch(
        giteaHandler({
          assets: () => assets,
          comments: () => [],
          download: () => binaryResponse("ok!"),
        })
      );
      const result = await stageIssueAttachments({
        api: new GiteaAPI("https://forge.example.test", "gitea-token"),
        owner: "o",
        repo: "r",
        indexes: [12],
        bodies: [],
        worktree: dir,
        log: () => undefined,
      });
      const downloads = requests.filter((request) => !isGiteaApi(request.url));
      expect(downloads.map((request) => request.url)).toEqual([
        "http://forge.example.test/attachments/scheme",
        "https://other.example.test/attachments/host",
        "https://forge.example.test:8443/attachments/port",
      ]);
      expect(downloads.every((request) => !request.hasAuthorization)).toBe(true);
      expect(result.stagedCount).toBe(3);
    });
  });

  test("a distinct body display URL stays separate from the listed fetch URL and a body-only fetch stays anonymous", async () => {
    await withWorkdir(async (dir) => {
      const listed = "https://forge.example.test/attachments/listed-file";
      const display = "https://forge.example.test/files/display-file";
      const bodyOnly = "https://forge.example.test/attachments/body-only";
      const requests = installFetch(
        giteaHandler({
          assets: () => [giteaAsset({ id: 1, uuid: "u1", name: "report.txt", size: 11, browser_download_url: listed })],
          comments: () => [],
          download: (url) => {
            if (url.href === listed) return binaryResponse("listed-data");
            if (url.href === bodyOnly) return binaryResponse("body-data");
            return new Response("not found", { status: 404 });
          },
        })
      );
      const result = await stageIssueAttachments({
        api: new GiteaAPI("https://forge.example.test", "gitea-token"),
        owner: "o",
        repo: "r",
        indexes: [12],
        bodies: [`report.txt preview ${display}`, `extra ${bodyOnly}`],
        worktree: dir,
        log: () => undefined,
      });
      const downloads = requests.filter((request) => !isGiteaApi(request.url));
      expect(downloads.map((request) => request.url)).toEqual([listed, bodyOnly]);
      expect(downloads.map((request) => request.hasAuthorization)).toEqual([true, false]);
      expect(downloads.some((request) => request.url === display)).toBe(false);
      const report = result.records.find((record) => record.name === "report.txt")!;
      expect(report.url).toBe(display);
      expect(report.sha256).toBe(sha256Hex(encoded("listed-data")));
      const bodyRecord = result.records.find((record) => record.name === "body-only")!;
      expect(bodyRecord.staged).toBe(true);
      expect(bodyRecord.sha256).toBe(sha256Hex(encoded("body-data")));
      expect(await stagedFile(dir, "report.txt")).toEqual(encoded("listed-data"));
      expect(await stagedFile(dir, "body-only")).toEqual(encoded("body-data"));
      expect((await readdir(join(dir, ATTACHMENTS_DIR))).sort()).toEqual(["body-only", "report.txt"]);
    });
  });

  test("an independently listed comment asset qualifies even when the issue list fails", async () => {
    await withWorkdir(async (dir) => {
      const listed = "https://forge.example.test/attachments/comment-asset";
      const requests = installFetch(
        giteaHandler({
          assets: () => new Response("boom", { status: 500 }),
          comments: () => [
            {
              id: 7,
              body: "see attached",
              user: { login: "alice" },
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
            },
          ],
          commentAssets: (commentId) =>
            commentId === 7
              ? [
                  giteaAsset({
                    id: 5,
                    uuid: "comment-uuid",
                    name: "comment.txt",
                    size: 12,
                    browser_download_url: listed,
                  }),
                ]
              : [],
          download: () => binaryResponse("comment-data"),
        })
      );
      const result = await stageIssueAttachments({
        api: new GiteaAPI("https://forge.example.test", "gitea-token"),
        owner: "o",
        repo: "r",
        indexes: [12],
        bodies: [],
        worktree: dir,
        log: () => undefined,
      });
      expect(requests.some((request) => request.url.includes("/issues/12/comments"))).toBe(true);
      expect(
        requests
          .filter((request) => request.url.includes("/issues/12/comments"))
          .every((request) => request.hasAuthorization)
      ).toBe(true);
      const downloads = requests.filter((request) => !isGiteaApi(request.url));
      expect(downloads.map((request) => request.url)).toEqual([listed]);
      expect(downloads[0]!.hasAuthorization).toBe(true);
      expect(result.stagedCount).toBe(1);
      expect(result.records[0]!.name).toBe("comment.txt");
      expect(result.records[0]!.sha256).toBe(sha256Hex(encoded("comment-data")));
    });
  });

  test("a later staging attempt resolves the listed evidence again", async () => {
    const listed = "https://forge.example.test/attachments/fresh";
    let listAsset = true;
    const requests = installFetch(
      giteaHandler({
        assets: () =>
          listAsset
            ? [giteaAsset({ id: 1, uuid: "fresh", name: "fresh.txt", size: 5, browser_download_url: listed })]
            : new Response("boom", { status: 500 }),
        comments: () => [],
        download: () => binaryResponse("fresh"),
      })
    );
    const api = new GiteaAPI("https://forge.example.test", "gitea-token");
    const first = await withWorkdir(async (dir) =>
      stageIssueAttachments({
        api,
        owner: "o",
        repo: "r",
        indexes: [12],
        bodies: [],
        worktree: dir,
        log: () => undefined,
      })
    );
    expect(first.stagedCount).toBe(1);
    listAsset = false;
    await withWorkdir(async (dir) => {
      const second = await stageIssueAttachments({
        api,
        owner: "o",
        repo: "r",
        indexes: [12],
        bodies: [listed],
        worktree: dir,
        log: () => undefined,
      });
      expect(second.stagedCount).toBe(1);
    });
    const downloads = requests.filter((request) => !isGiteaApi(request.url));
    expect(downloads.map((request) => request.url)).toEqual([listed, listed]);
    expect(downloads.map((request) => request.hasAuthorization)).toEqual([true, false]);
  });

  test("a missing or unusable browser_download_url grants no listed authority and leaves body links anonymous", async () => {
    await withWorkdir(async (dir) => {
      const bodyUrl = "https://forge.example.test/attachments/body-from-missing";
      const requests = installFetch(
        giteaHandler({
          assets: () => [
            giteaAsset({ id: 1, uuid: "missing", name: "missing.txt", size: 1 }),
            giteaAsset({
              id: 2,
              uuid: "unusable",
              name: "unusable.txt",
              size: 1,
              browser_download_url: "relative/not-a-url",
            }),
          ],
          comments: () => [],
          download: () => binaryResponse("body-data"),
        })
      );
      const result = await stageIssueAttachments({
        api: new GiteaAPI("https://forge.example.test", "gitea-token"),
        owner: "o",
        repo: "r",
        indexes: [12],
        bodies: [bodyUrl],
        worktree: dir,
        log: () => undefined,
      });
      const downloads = requests.filter((request) => !isGiteaApi(request.url));
      expect(downloads.map((request) => request.url)).toEqual([bodyUrl]);
      expect(downloads[0]!.hasAuthorization).toBe(false);
      expect(result.records.find((record) => record.name === "missing.txt")?.staged).toBe(false);
      expect(result.records.find((record) => record.name === "unusable.txt")?.staged).toBe(false);
      expect(result.records.find((record) => record.name === "body-from-missing")?.staged).toBe(true);
    });
  });

  test("redirect hops retain authorization only on the listed same-origin path and stay anonymous after a cross-origin hop", async () => {
    await withWorkdir(async (dir) => {
      const start = "https://forge.example.test/attachments/start";
      const same = "https://forge.example.test/attachments/same";
      const cross = "https://cdn.example.test/attachments/cross";
      const back = "https://forge.example.test/attachments/back";
      const requests = installFetch(
        giteaHandler({
          assets: () => [giteaAsset({ id: 1, uuid: "redir", name: "redir.txt", size: 9, browser_download_url: start })],
          comments: () => [],
          download: (url) => {
            if (url.href === start) return redirectResponse("/attachments/same");
            if (url.href === same) return redirectResponse(cross);
            if (url.href === cross) return redirectResponse(back);
            if (url.href === back) return binaryResponse("redirected");
            return new Response("not found", { status: 404 });
          },
        })
      );
      const result = await stageIssueAttachments({
        api: new GiteaAPI("https://forge.example.test", "gitea-token"),
        owner: "o",
        repo: "r",
        indexes: [12],
        bodies: [],
        worktree: dir,
        log: () => undefined,
      });
      const downloads = requests.filter((request) => !isGiteaApi(request.url));
      expect(downloads.map((request) => request.url)).toEqual([start, same, cross, back]);
      expect(downloads.map((request) => request.hasAuthorization)).toEqual([true, true, false, false]);
      expect(result.stagedCount).toBe(1);
      expect(result.records[0]!.sha256).toBe(sha256Hex(encoded("redirected")));
    });
  });

  test("GitHub downloader stays anonymous with unavailable installation auth and zero credential lookups", async () => {
    let lookups = 0;
    const requests = installFetch(() => binaryResponse("github-bytes"));
    const client = new GithubAPI({
      auth: {
        getInstallationToken: async () => {
          lookups += 1;
          throw new Error("installation auth unavailable");
        },
      },
      apiUrl: "https://api.github.com",
    });
    const first = await client.downloadAttachmentBytes("https://api.github.com/attachments/1");
    const second = await client.downloadAttachmentBytes("https://github.com/user-attachments/assets/abc");
    expect(first).toEqual(encoded("github-bytes"));
    expect(second).toEqual(encoded("github-bytes"));
    expect(lookups).toBe(0);
    expect(requests.map((request) => request.url)).toEqual([
      "https://api.github.com/attachments/1",
      "https://github.com/user-attachments/assets/abc",
    ]);
    expect(requests.every((request) => !request.hasAuthorization)).toBe(true);
  });

  test("GitHub staging keeps comment-listing API auth while attachment fetches stay anonymous and failures stay in the manifest", async () => {
    await withWorkdir(async (dir) => {
      const good = "https://github.com/user-attachments/assets/good";
      const missing = "https://github.com/user-attachments/assets/missing";
      const requests = installFetch((url) => {
        if (url.pathname.startsWith("/repos/o/r/issues/9/comments")) return jsonResponse([]);
        if (url.href === good) return binaryResponse("github-good");
        if (url.href === missing) return new Response("gone", { status: 404 });
        return new Response("not found", { status: 404 });
      });
      const result = await stageIssueAttachments({
        api: new GithubAPI({ token: "github_static_token_123", apiUrl: "https://api.github.com" }),
        owner: "o",
        repo: "r",
        indexes: [9],
        bodies: [`good ${good}`, `missing ${missing}`],
        worktree: dir,
        log: () => undefined,
      });
      const commentRequests = requests.filter((request) => request.url.includes("/repos/o/r/issues/9/comments"));
      expect(commentRequests.length).toBe(1);
      expect(commentRequests.every((request) => request.hasAuthorization)).toBe(true);
      const downloads = requests.filter((request) => !request.url.includes("/repos/o/r/issues/9/comments"));
      expect(downloads.map((request) => request.url)).toEqual([good, missing]);
      expect(downloads.every((request) => !request.hasAuthorization)).toBe(true);
      const goodRecord = result.records.find((record) => record.name === "good")!;
      expect(goodRecord.staged).toBe(true);
      expect(goodRecord.sha256).toBe(sha256Hex(encoded("github-good")));
      const missingRecord = result.records.find((record) => record.name === "missing")!;
      expect(missingRecord.staged).toBe(false);
      expect(missingRecord.reason).toContain("download failed");
      const manifest = await readFile(join(dir, ATTACHMENTS_MANIFEST), "utf8");
      expect(manifest).toContain("NOT STAGED: download failed");
      expect(await readdir(join(dir, ATTACHMENTS_DIR))).toEqual(["good"]);
    });
  });

  test("staging caps hold on both forges", async () => {
    await withWorkdir(async (dir) => {
      const requests = installFetch(
        giteaHandler({
          assets: () => [
            giteaAsset({
              id: 1,
              uuid: "big",
              name: "big.txt",
              size: 10,
              browser_download_url: "https://forge.example.test/attachments/big",
            }),
            giteaAsset({
              id: 2,
              uuid: "fits",
              name: "fits.txt",
              size: 4,
              browser_download_url: "https://forge.example.test/attachments/fits",
            }),
            giteaAsset({
              id: 3,
              uuid: "over-count",
              name: "over.txt",
              size: 1,
              browser_download_url: "https://forge.example.test/attachments/over",
            }),
          ],
          comments: () => [],
          download: (url) => {
            if (url.pathname === "/attachments/fits") return binaryResponse("1234");
            return binaryResponse("too-big");
          },
        })
      );
      const result = await stageIssueAttachments({
        api: new GiteaAPI("https://forge.example.test", "gitea-token"),
        owner: "o",
        repo: "r",
        indexes: [12],
        bodies: [],
        worktree: dir,
        maxFiles: 2,
        maxBytesPerFile: 4,
        maxTotalBytes: 10,
        log: () => undefined,
      });
      expect(requests.filter((request) => !isGiteaApi(request.url)).map((request) => request.url)).toEqual([
        "https://forge.example.test/attachments/fits",
      ]);
      expect(result.records.find((record) => record.name === "big.txt")?.reason).toContain("per-file cap");
      expect(result.records.find((record) => record.name === "fits.txt")?.staged).toBe(true);
      expect(result.records.find((record) => record.name === "over.txt")?.reason).toContain("count cap");
    });

    await withWorkdir(async (dir) => {
      const first = "https://github.com/user-attachments/assets/first";
      const second = "https://github.com/user-attachments/assets/second";
      const third = "https://github.com/user-attachments/assets/third";
      const requests = installFetch((url) => {
        if (url.pathname.startsWith("/repos/o/r/issues/9/comments")) return jsonResponse([]);
        if (url.href === first) return binaryResponse("1234");
        if (url.href === second) return binaryResponse("too-big");
        if (url.href === third) return binaryResponse("1");
        return new Response("not found", { status: 404 });
      });
      const result = await stageIssueAttachments({
        api: new GithubAPI({ token: "github_static_token_123", apiUrl: "https://api.github.com" }),
        owner: "o",
        repo: "r",
        indexes: [9],
        bodies: [first, second, third],
        worktree: dir,
        maxFiles: 2,
        maxBytesPerFile: 4,
        maxTotalBytes: 20,
        log: () => undefined,
      });
      expect(requests.filter((request) => !request.url.includes("/repos/")).map((request) => request.url)).toEqual([
        first,
        second,
      ]);
      expect(result.records.find((record) => record.name === "first")?.staged).toBe(true);
      expect(result.records.find((record) => record.name === "second")?.reason).toContain("per-file cap");
      expect(result.records.find((record) => record.name === "third")?.reason).toContain("count cap");
    });
  });

  test("errors stay scrubbed and bounded on both forges", async () => {
    await withWorkdir(async (dir) => {
      const token = "gitea_super_secret_token_value_123";
      const bodyUrl = "https://forge.example.test/attachments/private-body";
      const requests = installFetch(
        giteaHandler({
          assets: () => [],
          comments: () => [],
          download: () => new Response(`denied ${token} ${"x".repeat(400)}`, { status: 403 }),
        })
      );
      const result = await stageIssueAttachments({
        api: new GiteaAPI("https://forge.example.test", token),
        owner: "o",
        repo: "r",
        indexes: [12],
        bodies: [bodyUrl],
        worktree: dir,
        log: () => undefined,
      });
      expect(requests.filter((request) => !isGiteaApi(request.url)).every((request) => !request.hasAuthorization)).toBe(
        true
      );
      const record = result.records[0]!;
      expect(record.staged).toBe(false);
      expect(record.reason).toContain("download failed: Gitea attachment GET");
      expect(record.reason).toContain("→ 403:");
      expect(record.reason).not.toContain(token);
      const manifest = await readFile(join(dir, ATTACHMENTS_MANIFEST), "utf8");
      expect(manifest).toContain("NOT STAGED: download failed");
      expect(manifest).not.toContain(token);
    });

    await withWorkdir(async (dir) => {
      const token = "github_static_token_value_123";
      const bodyUrl = "https://github.com/user-attachments/assets/private-body";
      const requests = installFetch((url) => {
        if (url.pathname.startsWith("/repos/o/r/issues/9/comments")) return jsonResponse([]);
        return new Response(`echo ${token} ${"y".repeat(400)}`, { status: 403 });
      });
      const result = await stageIssueAttachments({
        api: new GithubAPI({ token, apiUrl: "https://api.github.com" }),
        owner: "o",
        repo: "r",
        indexes: [9],
        bodies: [bodyUrl],
        worktree: dir,
        log: () => undefined,
      });
      const downloads = requests.filter((request) => !request.url.includes("/repos/"));
      expect(downloads.map((request) => request.hasAuthorization)).toEqual([false]);
      const record = result.records[0]!;
      expect(record.staged).toBe(false);
      expect(record.reason).toContain("download failed: GitHub attachment GET");
      expect(record.reason).toContain("→ 403:");
      expect(record.reason).not.toContain(token);
      const manifest = await readFile(join(dir, ATTACHMENTS_MANIFEST), "utf8");
      expect(manifest).toContain("NOT STAGED: download failed");
      expect(manifest).not.toContain(token);
    });
  });
});
