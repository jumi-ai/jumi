import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  BOARD_NEEDS_KICK_PAGE_SIZE,
  buildBoardGroups,
  createBoardFetchHandler,
  isBoardRepoInScope,
} from "../src/board.ts";
import { MemoryReviewJobStore, type ReviewJobRecord } from "../src/review_jobs.ts";
import { makeJob } from "./fixtures.ts";

const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const EDGE_HEADERS = { "X-Forwarded-User": "operator" };
const PEER_TOKEN = "peer-secret-token";
const MCP_TOKEN = "mcp-secret-token";

let nextId = 1;

function terminalReview(opts: { owner: string; repo: string; prNumber: number; headSha?: string }): ReviewJobRecord {
  const id = nextId++;
  const headSha = opts.headSha ?? `${HEAD_SHA.slice(0, 32)}${String(id).padStart(8, "0")}`;
  return {
    id,
    jobKey: `${opts.owner}/${opts.repo}#${opts.prNumber}:${headSha}:${id}`,
    kind: "review",
    owner: opts.owner,
    repo: opts.repo,
    prNumber: opts.prNumber,
    headSha,
    issueNumber: null,
    payload: null,
    delivery: `d-${id}`,
    state: "failed",
    attempt: 0,
    leasedBy: null,
    leasedUntil: null,
    resultMarkdown: null,
    resultReason: "boom",
    error: null,
    pendingStatusAt: null,
    publishedAt: null,
    prUpdatedAt: null,
    cancelRequested: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function boardRequest(path = "/api/board", headers: Record<string, string> = {}): Request {
  return new Request(`https://board.test${path}`, { method: "GET", headers: new Headers(headers) });
}

describe("board repository scope (#1093)", () => {
  test("restricted policy hides excluded terminal + duplicate sit, keeps in-scope and queued work, history intact", async () => {
    nextId = 1;
    const store = new MemoryReviewJobStore();
    const scope = { allowedOrgs: ["jumi-ai"], allowedRepos: [] as string[] };
    // Excluded terminal failure (old kirmanak coordinates) plus its duplicate sit.
    store.rows.push(terminalReview({ owner: "kirmanak", repo: "jumi", prNumber: 19 }));
    await store.sits.remember("kirmanak", "jumi", 19, "terminal-result");
    // In-scope failure with the same PR number stays actionable.
    store.rows.push(terminalReview({ owner: "jumi-ai", repo: "jumi", prNumber: 19 }));
    // Out-of-scope queued work stays visible under the existing rules.
    await store.enqueue(
      makeJob({ delivery: "d-queued", owner: "kirmanak", repo: "jumi", prNumber: 86, headSha: HEAD_SHA })
    );
    // An unrelated out-of-scope sit reason keeps its existing visibility.
    await store.sits.remember("kirmanak", "jumi", 77, "not-labeled");

    const beforeRows = store.rows.length;
    const groups = await buildBoardGroups(store, "github", scope);
    const all = [...groups.needs_kick, ...groups.sitting];
    expect(all.some((item) => item.owner === "kirmanak" && item.number === 19)).toBe(false);
    expect(groups.needs_kick.some((item) => item.owner === "jumi-ai" && item.number === 19)).toBe(true);
    expect(all.some((item) => item.owner === "kirmanak" && item.number === 77)).toBe(true);
    expect(groups.in_progress.some((item) => item.owner === "kirmanak" && item.number === 86)).toBe(true);
    // Read-only: no ledger or sit mutations.
    expect(store.rows.length).toBe(beforeRows);
    expect(await store.sits.get("kirmanak", "jumi", 19)).not.toBeNull();
    // History still returns the excluded failure under its stored coordinates.
    const history = await store.listRowsForNumber("kirmanak", "jumi", 19, 50);
    expect(history.some((row) => row.prNumber === 19 && row.owner === "kirmanak")).toBe(true);

    // HTTP board (peer bearer view) hides the excluded card.
    const handler = createBoardFetchHandler({
      store,
      getGrantNotice: () => undefined,
      logger: () => {},
      forge: "github",
      peerToken: PEER_TOKEN,
      scope,
    });
    const res = await handler(boardRequest("/api/board", { Authorization: `Bearer ${PEER_TOKEN}` }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    const needsKick = body.needs_kick as Record<string, unknown>[];
    const sitting = body.sitting as Record<string, unknown>[];
    const allPeer = [...needsKick, ...sitting];
    expect(allPeer.some((item) => item.owner === "kirmanak" && item.number === 19)).toBe(false);
    expect(needsKick.some((item) => item.owner === "jumi-ai" && item.number === 19)).toBe(true);

    // Homelab browser view with the same scope also hides it.
    const homelab = createBoardFetchHandler({
      store,
      getGrantNotice: () => undefined,
      logger: () => {},
      forge: "gitea",
      scope,
    });
    const homeRes = await homelab(boardRequest("/api/board", EDGE_HEADERS));
    expect(homeRes.status).toBe(200);
    const homeBody = (await homeRes.json()) as Record<string, unknown>;
    const allHome = [
      ...(homeBody.needs_kick as Record<string, unknown>[]),
      ...(homeBody.sitting as Record<string, unknown>[]),
    ];
    expect(allHome.some((item) => item.owner === "kirmanak" && item.number === 19)).toBe(false);

    // Board MCP hides the excluded terminal too (queued out-of-scope work stays).
    const mcpHandler = createBoardFetchHandler({
      store,
      getGrantNotice: () => undefined,
      logger: () => {},
      forge: "github",
      peerToken: PEER_TOKEN,
      mcpToken: MCP_TOKEN,
      mcpSecrets: [],
      scope,
    });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: mcpHandler });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${MCP_TOKEN}` } },
      });
      const client = new Client({ name: "board-scope-test", version: "1.0.0" });
      await client.connect(transport);
      const board = await client.callTool({ name: "board", arguments: {} });
      expect(board.isError).toBeFalsy();
      const first = (board.content as Array<{ type?: string; text?: string }>)[0];
      const payload = JSON.parse(first?.text ?? "") as {
        in_progress: Array<{ owner?: string; number?: number }>;
        needs_kick: Array<{ owner?: string; number?: number }>;
        sitting: Array<{ owner?: string; number?: number }>;
      };
      const allMcp = [...payload.needs_kick, ...payload.sitting];
      expect(allMcp.some((item) => item.owner === "kirmanak" && item.number === 19)).toBe(false);
      expect(payload.needs_kick.some((item) => item.owner === "jumi-ai" && item.number === 19)).toBe(true);
      expect(payload.in_progress.some((item) => item.owner === "kirmanak" && item.number === 86)).toBe(true);
      // Exact history lookup still returns the excluded failure.
      const history = await client.callTool({
        name: "issue_history",
        arguments: { owner: "kirmanak", repo: "jumi", number: 19 },
      });
      expect(history.isError).toBeFalsy();
      const historyText = (history.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(historyText).toContain("kirmanak");
      await client.close();
    } finally {
      server.stop(true);
    }
  });

  test("excluded cards do not consume the page: older in-scope failure stays visible", async () => {
    nextId = 1;
    const store = new MemoryReviewJobStore();
    const scope = { allowedOrgs: ["jumi-ai"], allowedRepos: [] as string[] };
    store.rows.push(terminalReview({ owner: "jumi-ai", repo: "jumi", prNumber: 7 }));
    for (let pr = 1000; pr < 1000 + BOARD_NEEDS_KICK_PAGE_SIZE + 10; pr += 1) {
      store.rows.push(terminalReview({ owner: "kirmanak", repo: "jumi", prNumber: pr }));
    }
    const groups = await buildBoardGroups(store, "github", scope);
    expect(groups.needs_kick.some((item) => item.owner === "jumi-ai" && item.number === 7)).toBe(true);
    expect(groups.needs_kick_overflow).toBeUndefined();
  });

  test("wildcard without repo list keeps the view; repo allowlist splits one owner", async () => {
    nextId = 1;
    const store = new MemoryReviewJobStore();
    store.rows.push(terminalReview({ owner: "kirmanak", repo: "jumi", prNumber: 19 }));
    store.rows.push(terminalReview({ owner: "jumi-ai", repo: "jumi", prNumber: 20 }));

    const wildcard = await buildBoardGroups(store, "github", { allowedOrgs: ["*"], allowedRepos: [] });
    expect(wildcard.needs_kick).toHaveLength(2);

    const unset = await buildBoardGroups(store, "github");
    expect(unset.needs_kick).toHaveLength(2);

    const repoList = await buildBoardGroups(store, "github", {
      allowedOrgs: ["jumi-ai", "kirmanak"],
      allowedRepos: ["jumi-ai/jumi"],
    });
    expect(repoList.needs_kick.some((item) => item.owner === "jumi-ai")).toBe(true);
    expect(repoList.needs_kick.some((item) => item.owner === "kirmanak")).toBe(false);

    expect(isBoardRepoInScope("jumi-ai", "jumi", { allowedOrgs: ["*"], allowedRepos: [] })).toBe(true);
    expect(
      isBoardRepoInScope("kirmanak", "jumi", { allowedOrgs: ["jumi-ai", "kirmanak"], allowedRepos: ["jumi-ai/jumi"] })
    ).toBe(false);
    expect(
      isBoardRepoInScope("jumi-ai", "jumi", { allowedOrgs: ["jumi-ai", "kirmanak"], allowedRepos: ["jumi-ai/jumi"] })
    ).toBe(true);
  });
});
