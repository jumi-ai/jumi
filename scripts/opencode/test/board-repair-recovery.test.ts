import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildBoardGroups, createBoardFetchHandler, PEER_FORGE, renderBoardPage } from "../src/board.ts";
import { BOARD_MCP_REPAIR_TOOL_NAME } from "../src/board_mcp.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { makeJob } from "./fixtures.ts";

const EDGE_HEADERS = { "X-Forwarded-User": "operator" };
const READ_TOKEN = "repair-read-token";
const KICK_TOKEN = "repair-kick-token";
const PEER_TOKEN = "repair-peer-secret";

function repairRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://board.test/api/board/repair-recovery", {
    method: "POST",
    headers: new Headers({ "Content-Type": "application/json", ...EDGE_HEADERS, ...headers }),
    body: JSON.stringify(body),
  });
}

function closedForge() {
  return {
    getPR: async (_o: string, _r: string, n: number) =>
      n === 7 ? { number: 7, state: "closed", merged: false } : { number: n, state: "open", merged: false },
    getIssue: async (_o: string, _r: string, n: number) =>
      n === 7 ? { number: 7, state: "closed" } : { number: n, state: "open" },
    getRepo: async () => ({ default_branch: "main" }),
    closePullRequest: async () => ({}),
    reopenPullRequest: async () => ({}),
  };
}

describe("board repair-recovery local snapshot (#1576)", () => {
  test("one lookup per distinct card, duplicate skipped, unreadable kept", async () => {
    const store = new MemoryReviewJobStore();
    // synchronize avoids recording an enqueue-time reopen that could share this test's millisecond with repairStart.
    await store.enqueue(
      makeJob({ delivery: "d-repair-review-7", action: "synchronize", prNumber: 7, headSha: "abc123" })
    );
    const leased = await store.lease("worker", 60_000);
    if (!leased) throw new Error("expected a review lease");
    await store.saveResult(leased.id, "worker", { kind: "error", error: "boom" });
    await store.markPublished(leased.id, "worker", { state: "failed", reason: "boom" });
    await store.sits.remember("kirmanak", "demo", 7, "repo-mutex");
    await store.sits.remember("kirmanak", "demo", 8, "repo-mutex");
    await store.sits.remember("kirmanak", "demo", 9, "repo-mutex");

    const prLookups: number[] = [];
    const issueLookups: number[] = [];
    const forgeApi = {
      getPR: async (_o: string, _r: string, number: number) => {
        prLookups.push(number);
        return number === 7 ? { number, state: "closed", merged: true } : { number, state: "open", merged: false };
      },
      getIssue: async (_o: string, _r: string, number: number) => {
        issueLookups.push(number);
        if (number === 8) throw new Error("forge down");
        return number === 9 ? { number, state: "closed" } : { number, state: "open" };
      },
      getRepo: async () => ({ default_branch: "main" }),
      closePullRequest: async () => ({}),
      reopenPullRequest: async () => ({}),
    };
    const handler = createBoardFetchHandler({
      store,
      forge: "gitea",
      forgeApi: forgeApi as never,
      getGrantNotice: () => undefined,
      logger: () => {},
    });

    const before = await buildBoardGroups(store, "gitea");
    const review = before.needs_kick.find((item) => item.number === 7 && item.kind === "review");
    expect(review?.kick).toBeDefined();
    expect(
      before.sitting
        .filter((item) => item.reason === "repo-mutex")
        .map((item) => item.number)
        .sort()
    ).toEqual([7, 8, 9]);
    const rowCount = store.rows.length;
    const kickLog = await store.listKickLog(100);

    const res = await handler(repairRequest({ forge: "gitea" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, checked: 3, suppressed: 2, skipped: 1 });
    expect(prLookups).toEqual([7]);
    expect(issueLookups.filter((number) => number === 8)).toHaveLength(1);
    expect(issueLookups.filter((number) => number === 9)).toHaveLength(1);
    expect(issueLookups).toHaveLength(2);

    const after = await buildBoardGroups(store, "gitea");
    expect(after.needs_kick).toHaveLength(0);
    expect(after.sitting.map((item) => ({ number: item.number, reason: item.reason }))).toEqual([
      { number: 8, reason: "repo-mutex" },
    ]);
    expect(store.rows).toHaveLength(rowCount);
    expect(store.rows.some((row) => row.state === "queued" || row.state === "leased")).toBe(false);
    expect(await store.listKickLog(100)).toEqual(kickLog);
  });
});

describe("board repair-recovery page control (#1293)", () => {
  test("button confirm, success and error paths", async () => {
    const html = renderBoardPage("catalog123");
    expect(html).toContain('id="repair-recovery"');
    expect(html).toContain("Clear closed");
    expect(html).toContain('id="repair-note"');
    // Confirm names the forge and says only confirmed-closed cards hide, queues nothing.
    expect(html).toContain("Clear closed on");
    expect(html).toContain("only hides cards whose issue or PR is confirmed closed");
    expect(html).toContain("queues nothing");
    // Success shows checked / suppressed / skipped and refreshes.
    expect(html).toContain("/api/board/repair-recovery");
    expect(html).toContain("checked ");
    expect(html).toContain("suppressed ");
    expect(html).toContain("skipped ");
    // Failure shows the error.
    expect(html).toContain("Clear closed did not land");
  });
});

describe("board repair-recovery peer hop (#1293)", () => {
  test("homelab github repair reaches peer with bearer and no forwarded identity", async () => {
    const peerStore = new MemoryReviewJobStore();
    const peerHandler = createBoardFetchHandler({
      store: peerStore,
      forge: "github",
      peerToken: PEER_TOKEN,
      forgeApi: closedForge() as never,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const seen: { url: string; auth: string | null; edge: string | null; body: unknown }[] = [];
    const delegating = (async (input: string, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers((init?.headers as Record<string, string> | undefined) ?? {});
      seen.push({
        url,
        auth: headers.get("authorization"),
        edge: headers.get("x-forwarded-user"),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      const req = new Request("https://peer.test/api/board/repair-recovery", {
        method: "POST",
        headers,
        body: init?.body as string,
      });
      return peerHandler(req);
    }) as unknown as typeof fetch;
    const logs: string[] = [];
    const homelab = createBoardFetchHandler({
      store: new MemoryReviewJobStore(),
      forge: "gitea",
      peerUrl: "https://peer.internal/api/board",
      peerToken: PEER_TOKEN,
      fetchFn: delegating,
      forgeApi: closedForge() as never,
      getGrantNotice: () => undefined,
      logger: (m: string) => {
        logs.push(m);
      },
    });
    const res = await homelab(repairRequest({ forge: "github" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, forge: "github" });
    expect(typeof body.checked).toBe("number");
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("https://peer.internal/api/board/repair-recovery");
    expect(seen[0].auth).toBe(`Bearer ${PEER_TOKEN}`);
    expect(seen[0].edge).toBeNull();
    // Body only names the forge; no snapshot is forwarded.
    expect(seen[0].body).toEqual({ forge: "github" });
    expect(
      logs.some(
        (l) => l.includes("recovery repair forward ok") && l.includes("actor=operator") && l.includes("forge=github")
      )
    ).toBe(true);
    for (const line of logs) expect(line).not.toContain(PEER_TOKEN);
  });

  test("peer timeout and response-cap handling are 503 peer unavailable", async () => {
    const timeoutHomelab = createBoardFetchHandler({
      store: new MemoryReviewJobStore(),
      forge: "gitea",
      peerUrl: "https://peer.internal/api/board",
      peerToken: PEER_TOKEN,
      fetchFn: (async () => {
        throw new Error("peer timed out");
      }) as unknown as typeof fetch,
      forgeApi: closedForge() as never,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const timeout = await timeoutHomelab(repairRequest({ forge: "github" }));
    expect(timeout.status).toBe(503);
    expect(((await timeout.json()) as Record<string, unknown>).error).toBe("peer unavailable");

    const huge = `{"ok":true,"forge":"github","checked":1,"suppressed":0,"skipped":0,"pad":"${"x".repeat(2_000_000)}"}`;
    const capHomelab = createBoardFetchHandler({
      store: new MemoryReviewJobStore(),
      forge: "gitea",
      peerUrl: "https://peer.internal/api/board",
      peerToken: PEER_TOKEN,
      fetchFn: (async () =>
        new Response(huge, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch,
      forgeApi: closedForge() as never,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const capped = await capHomelab(repairRequest({ forge: "github" }));
    expect(capped.status).toBe(503);
    expect(((await capped.json()) as Record<string, unknown>).error).toBe("peer unavailable");

    // Local-forge repairs never hit the hop.
    let hops = 0;
    const localOnly = createBoardFetchHandler({
      store: new MemoryReviewJobStore(),
      forge: "gitea",
      peerUrl: "https://peer.internal/api/board",
      peerToken: PEER_TOKEN,
      fetchFn: (async () => {
        hops += 1;
        throw new Error("must not forward local repairs");
      }) as unknown as typeof fetch,
      forgeApi: closedForge() as never,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const local = await localOnly(repairRequest({ forge: "gitea" }));
    expect(local.status).toBe(200);
    expect(hops).toBe(0);
  });
});

describe("board MCP repair_recovery tool (#1293)", () => {
  function mcpHandler(
    store: MemoryReviewJobStore,
    logs: string[],
    opts: { mcpKickToken?: string; peerToken?: string } = {}
  ) {
    return createBoardFetchHandler({
      store,
      getGrantNotice: () => undefined,
      logger: (m: string) => {
        logs.push(m);
      },
      forge: "gitea",
      mcpToken: READ_TOKEN,
      mcpKickToken: opts.mcpKickToken !== undefined ? opts.mcpKickToken : KICK_TOKEN,
      ...(opts.peerToken !== undefined ? { peerToken: opts.peerToken } : {}),
      forgeApi: closedForge() as never,
      mcpSecrets: [READ_TOKEN, KICK_TOKEN, PEER_TOKEN],
    });
  }

  async function listTools(handler: (req: Request) => Promise<Response>, token: string): Promise<string[]> {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      });
      const client = new Client({ name: "board-repair-test", version: "1.0.0" });
      await client.connect(transport);
      const listed = await client.listTools();
      await client.close();
      return listed.tools.map((t) => t.name).sort();
    } finally {
      server.stop(true);
    }
  }

  async function callRepair(
    handler: (req: Request) => Promise<Response>,
    token: string,
    args: Record<string, unknown> = {}
  ) {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      });
      const client = new Client({ name: "board-repair-test", version: "1.0.0" });
      await client.connect(transport);
      const result = await client.callTool({ name: BOARD_MCP_REPAIR_TOOL_NAME, arguments: args });
      await client.close();
      return result as { isError?: boolean; content?: Array<{ type: string; text: string }> };
    } finally {
      server.stop(true);
    }
  }

  test("repair tool constant", () => {
    expect(BOARD_MCP_REPAIR_TOOL_NAME).toBe("repair_recovery");
  });

  test("listed and callable only under kick bearer, refused under read bearer", async () => {
    const store = new MemoryReviewJobStore();
    const logs: string[] = [];
    const handler = mcpHandler(store, logs);
    expect(await listTools(handler, READ_TOKEN)).toEqual(["board", "issue_history", "runners"]);
    expect(await listTools(handler, KICK_TOKEN)).toEqual([
      "board",
      "issue_history",
      "kick",
      "repair_recovery",
      "runners",
    ]);

    const ok = await callRepair(handler, KICK_TOKEN, {});
    expect(ok.isError).not.toBe(true);
    const payload = JSON.parse(ok.content?.[0]?.text ?? "{}") as Record<string, unknown>;
    expect(payload).toMatchObject({ ok: true, forge: "gitea" });
    expect(typeof payload.checked).toBe("number");
    expect(typeof payload.suppressed).toBe("number");
    expect(typeof payload.skipped).toBe("number");
    expect(logs.some((l) => l.includes("tool=repair_recovery") && l.includes("result=ok"))).toBe(true);
    expect(logs.some((l) => l.includes(`actor=${"board-mcp"}`))).toBe(true);

    // Read bearer cannot call it: unlisted tool call is an error, never a repair.
    const refused = await callRepair(handler, READ_TOKEN, {});
    expect(refused.isError).toBe(true);
  });

  test("absent when bearers collide", async () => {
    const sameRead = mcpHandler(new MemoryReviewJobStore(), [], { mcpKickToken: READ_TOKEN });
    expect(await listTools(sameRead, READ_TOKEN)).toEqual(["board", "issue_history", "runners"]);

    const samePeer = mcpHandler(new MemoryReviewJobStore(), [], { peerToken: PEER_TOKEN, mcpKickToken: PEER_TOKEN });
    expect(await listTools(samePeer, READ_TOKEN)).toEqual(["board", "issue_history", "runners"]);
    expect(PEER_FORGE).toBe("github");
  });
});
